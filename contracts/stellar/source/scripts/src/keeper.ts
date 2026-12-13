#!/usr/bin/env tsx
/**
 * TTL keeper for Stellar deposit and marker entries (CORE-5303). See keeper-lib.ts for what it keeps
 * alive and why, and contracts/stellar/deploy/TTL-KEEPER-RUNBOOK.md for operating and restoring.
 *
 *   run      discover new ids, extend tracked entries under the bump threshold, extend code, instances
 *            and token balances, write the state file, emit metrics, exit 3 if an alert fires
 *   check    read-only monitor: discover in memory, read every TTL, emit metrics, exit 3 if an alert fires
 *   import   merge deposit ids and markers from a JSON file into the state file (no network)
 *   restore  RestoreFootprint the named entries, then extend them
 */
import { createSocket } from 'node:dgram';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { StrKey, rpc, type Keypair } from '@stellar/stellar-sdk';
import { UsageError } from './args.js';
import { runExtendTtl } from './deploy-lib.js';
import { readDeployments, upsertDeployment, type DeploymentEntry } from './deployments.js';
import { escrowDepositKey, proxyMarkerKey } from './ids.js';
import {
  DEFAULT_POLICY,
  LEDGERS_PER_DAY,
  contractTargets,
  discover,
  evaluateAlerts,
  extendEntries,
  formatMetrics,
  importIds,
  newState,
  parseMarker,
  planExtensions,
  readState,
  readTtls,
  restoreEntries,
  trackedTargets,
  writeState,
  type Alert,
  type EventSource,
  type ImportFile,
  type KeeperPolicy,
  type KeeperState,
} from './keeper-lib.js';
import { loadKeypair } from './keys.js';
import {
  NetworkGuardError,
  assertMainnetKeySource,
  assertNetworkAllowed,
  assertRpcMatchesNetwork,
  resolveNetwork,
  type NetworkConfig,
} from './networks.js';
import { TxRunner, type Signer, type SorobanRpc } from './runner.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DEPLOY_DIR = resolve(HERE, '../../../deploy');

/** Exit code when the run itself succeeded but an alert condition holds. */
export const EXIT_ALERT = 3;

export const KEEPER_USAGE = `usage: keeper.ts <run|check|import|restore> --network <testnet|mainnet|local> --state <path> [options]

  --state <path>              the keeper's id list and run record (JSON); created by the first run
  --rpc-url <url>             Soroban RPC (testnet defaults to the SDF public endpoint; mainnet has no default)
  --deployments-file <path>   default contracts/stellar/deploy/deployments-<network>.json
  --scan-from <ledger>        first run only: the ledger to start reading events from (the deployment's)
  --bump-under-days <n>       extend an entry with fewer days left (default 150, CORE-5303)
  --alert-under-days <n>      alert when the lowest entry has fewer days left (default 140)
  --interval-hours <n>        the schedule; alert when no success for twice this (default 168)
  --batch-size <n>            entries per ExtendFootprintTtl transaction (default 25)
  --statsd <host:port>        also send the metrics to a DogStatsD agent over UDP
  --tag <k:v>                 metric tag (repeatable), e.g. env:staging-testnet
  --dry-run                   run/restore: simulate and print every transaction; submit nothing, write nothing
  --secret-env <NAME>         env var holding the keeper account's S... secret (refused on mainnet)
  --keychain-item <service>   macOS Keychain item holding the keeper account's secret
  --signer-address <G...>     dry-run only: simulate as this account without a secret
  --ids-file <path>           import: {"deposits": ["<hex>"], "markers": [{"quoteHash","to","token","amount"}]}
  --clear-gaps                import: mark recorded discovery gaps as resolved by this import
  --deposit <hex>             restore: a deposit id (repeatable)
  --marker <q:to:token:amt>   restore: a marker (repeatable)
  --environment <name>        mainnet only: staging-mainnet | production-mainnet
  --i-know-this-is-mainnet    mainnet only, together with ATUM_STELLAR_MAINNET_ALLOWLIST
`;

export type KeeperCommand = 'run' | 'check' | 'import' | 'restore';

export interface KeeperArgs {
  readonly command: KeeperCommand;
  readonly network: NetworkConfig;
  readonly rpcUrl: string;
  readonly statePath: string;
  readonly deploymentsFile?: string;
  readonly scanFrom?: number;
  readonly policy: KeeperPolicy;
  readonly statsd?: { host: string; port: number };
  readonly tags: readonly string[];
  readonly dryRun: boolean;
  readonly secretEnv?: string;
  readonly keychainItem?: string;
  readonly signerAddress?: string;
  readonly idsFile?: string;
  readonly clearGaps: boolean;
  readonly deposits: readonly string[];
  readonly markers: readonly string[];
  readonly environment?: string;
  readonly iKnowThisIsMainnet: boolean;
}

function posInt(raw: string | undefined, name: string, dflt: number): number {
  if (raw === undefined) return dflt;
  if (!/^\d+$/.test(raw) || Number(raw) === 0 || !Number.isSafeInteger(Number(raw))) {
    throw new UsageError(`${name} must be a positive integer`);
  }
  return Number(raw);
}

export function parseKeeperArgs(argv: readonly string[]): KeeperArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        network: { type: 'string' },
        'rpc-url': { type: 'string' },
        state: { type: 'string' },
        'deployments-file': { type: 'string' },
        'scan-from': { type: 'string' },
        'bump-under-days': { type: 'string' },
        'alert-under-days': { type: 'string' },
        'interval-hours': { type: 'string' },
        'batch-size': { type: 'string' },
        statsd: { type: 'string' },
        tag: { type: 'string', multiple: true },
        'dry-run': { type: 'boolean' },
        'secret-env': { type: 'string' },
        'keychain-item': { type: 'string' },
        'signer-address': { type: 'string' },
        'ids-file': { type: 'string' },
        'clear-gaps': { type: 'boolean' },
        deposit: { type: 'string', multiple: true },
        marker: { type: 'string', multiple: true },
        environment: { type: 'string' },
        'i-know-this-is-mainnet': { type: 'boolean' },
      },
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const { values, positionals } = parsed;
  const command = positionals[0];
  if (positionals.length !== 1 || !['run', 'check', 'import', 'restore'].includes(command ?? '')) {
    throw new UsageError('expected one command: run | check | import | restore');
  }
  const network = resolveNetwork(values.network);
  const rpcUrl = values['rpc-url'] ?? network.defaultRpcUrl;
  if (rpcUrl === undefined)
    throw new UsageError(`--rpc-url is required for --network ${network.name}`);
  if (!/^https?:\/\//.test(rpcUrl)) throw new UsageError('--rpc-url must be an http(s) URL');
  if (values.state === undefined) throw new UsageError('--state <path> is required');

  const bumpDays = posInt(
    values['bump-under-days'],
    '--bump-under-days',
    DEFAULT_POLICY.bumpUnderLedgers / LEDGERS_PER_DAY,
  );
  const alertDays = posInt(
    values['alert-under-days'],
    '--alert-under-days',
    DEFAULT_POLICY.alertUnderLedgers / LEDGERS_PER_DAY,
  );
  if (bumpDays >= 180)
    throw new UsageError('--bump-under-days must be under 180 (the maximum TTL)');
  if (alertDays > bumpDays) {
    throw new UsageError(
      '--alert-under-days above --bump-under-days would alert on entries the keeper has not yet had cause to extend',
    );
  }
  const policy: KeeperPolicy = {
    bumpUnderLedgers: bumpDays * LEDGERS_PER_DAY,
    alertUnderLedgers: alertDays * LEDGERS_PER_DAY,
    intervalSecs:
      posInt(values['interval-hours'], '--interval-hours', DEFAULT_POLICY.intervalSecs / 3600) *
      3600,
    batchSize: posInt(values['batch-size'], '--batch-size', DEFAULT_POLICY.batchSize),
  };

  let statsd: KeeperArgs['statsd'];
  if (values.statsd !== undefined) {
    const m = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(values.statsd);
    if (m === null) throw new UsageError('--statsd must be host:port');
    statsd = { host: m[1] as string, port: Number(m[2]) };
  }
  const dryRun = values['dry-run'] ?? false;
  const signerAddress = values['signer-address'];
  if (signerAddress !== undefined) {
    if (!StrKey.isValidEd25519PublicKey(signerAddress))
      throw new UsageError('--signer-address must be a G... account');
    if (!dryRun) throw new UsageError('--signer-address is only valid with --dry-run');
  }
  if (values['secret-env'] !== undefined && values['keychain-item'] !== undefined) {
    throw new UsageError('pass only one of --secret-env and --keychain-item');
  }
  if (command === 'import' && values['ids-file'] === undefined)
    throw new UsageError('import needs --ids-file');
  const deposits = (values.deposit ?? []).map((d) => d.toLowerCase());
  const markers = values.marker ?? [];
  if (command === 'restore' && deposits.length + markers.length === 0) {
    throw new UsageError('restore needs at least one --deposit or --marker');
  }
  for (const d of deposits)
    if (!/^[0-9a-f]{64}$/.test(d))
      throw new UsageError(`--deposit ${d}: expected 64 hex characters`);
  for (const m of markers) {
    try {
      parseMarker(m);
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
  }
  return {
    command: command as KeeperCommand,
    network,
    rpcUrl,
    statePath: values.state,
    deploymentsFile: values['deployments-file'],
    scanFrom:
      values['scan-from'] === undefined ? undefined : posInt(values['scan-from'], '--scan-from', 1),
    policy,
    statsd,
    tags: values.tag ?? [],
    dryRun,
    secretEnv: values['secret-env'],
    keychainItem: values['keychain-item'],
    signerAddress,
    idsFile: values['ids-file'],
    clearGaps: values['clear-gaps'] ?? false,
    deposits,
    markers,
    environment: values.environment,
    iKnowThisIsMainnet: values['i-know-this-is-mainnet'] ?? false,
  };
}

export type KeeperRpc = SorobanRpc & EventSource;

export interface KeeperDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: (line: string) => void;
  readonly makeRpc: (url: string, allowHttp: boolean) => KeeperRpc;
  readonly readFile: (path: string) => string;
  readonly loadKey: (a: KeeperArgs, env: Readonly<Record<string, string | undefined>>) => Keypair;
  readonly now: () => Date;
  readonly sendMetrics: (
    lines: readonly string[],
    target: { host: string; port: number },
  ) => Promise<void>;
}

export const realKeeperDeps = (): KeeperDeps => ({
  env: process.env,
  log: (l) => console.log(l),
  makeRpc: (url, allowHttp) => new rpc.Server(url, { allowHttp }) as unknown as KeeperRpc,
  readFile: (p) => readFileSync(p, 'utf8'),
  loadKey: (a, env) => loadKeypair({ secretEnv: a.secretEnv, keychainItem: a.keychainItem }, env),
  now: () => new Date(),
  sendMetrics: (lines, { host, port }) =>
    new Promise((ok, fail) => {
      const sock = createSocket('udp4');
      sock.send(Buffer.from(lines.join('\n')), port, host, (err) => {
        sock.close();
        if (err) fail(err);
        else ok();
      });
    }),
});

export interface KeeperOutcome {
  readonly alerts: readonly Alert[];
  readonly extended: number;
  readonly metrics: readonly string[];
}

function deploymentOf(args: KeeperArgs): { entry: DeploymentEntry; file: string } {
  const file =
    args.deploymentsFile ?? resolve(DEFAULT_DEPLOY_DIR, `deployments-${args.network.name}.json`);
  const entry = readDeployments(file)[args.network.caip2];
  if (entry === undefined) throw new UsageError(`${file} has no ${args.network.caip2} entry`);
  return { entry, file };
}

function checkStateMatches(state: KeeperState, entry: DeploymentEntry, caip2: string): void {
  if (
    state.network !== caip2 ||
    state.escrow !== entry.contracts.Escrow ||
    state.proxy !== entry.contracts.FulfillmentProxy
  ) {
    throw new UsageError(
      `state file is for ${state.network} escrow ${state.escrow} proxy ${state.proxy}, ` +
        `but the deployments entry is ${caip2} escrow ${entry.contracts.Escrow} proxy ${entry.contracts.FulfillmentProxy}`,
    );
  }
}

async function emit(
  args: KeeperArgs,
  deps: KeeperDeps,
  outcome: KeeperOutcome,
): Promise<KeeperOutcome> {
  for (const m of outcome.metrics) deps.log(`metric ${m}`);
  for (const a of outcome.alerts) deps.log(`ALERT ${a.code}: ${a.message}`);
  if (args.statsd !== undefined) await deps.sendMetrics(outcome.metrics, args.statsd);
  return outcome;
}

export async function keeperMain(
  argv: readonly string[],
  deps: KeeperDeps,
): Promise<KeeperOutcome> {
  const args = parseKeeperArgs(argv);
  const now = deps.now();

  if (args.command === 'import') {
    const state = readState(args.statePath);
    if (state === undefined)
      throw new UsageError(`${args.statePath} does not exist; run the keeper once first`);
    const ids = JSON.parse(deps.readFile(args.idsFile as string)) as ImportFile;
    const added = importIds(state, ids, state.scannedThroughLedger ?? 0);
    if (args.clearGaps) {
      deps.log(`cleared ${state.gaps.length} discovery gap(s)`);
      state.gaps = [];
    }
    writeState(args.statePath, state);
    deps.log(`imported ${added.deposits} new deposit(s) and ${added.markers} new marker(s)`);
    return { alerts: [], extended: 0, metrics: [] };
  }

  const mutating = args.command === 'run' || args.command === 'restore';
  if (mutating) {
    assertNetworkAllowed({
      network: args.network,
      iKnowThisIsMainnet: args.iKnowThisIsMainnet,
      environment: args.environment,
      env: deps.env,
    });
    assertMainnetKeySource(args.network, {
      keychainItem: args.keychainItem,
      deployerAddress: args.signerAddress,
    });
  }

  const { entry, file: deploymentsFile } = deploymentOf(args);
  const server = deps.makeRpc(args.rpcUrl, args.network.name === 'local');
  assertRpcMatchesNetwork(args.network, (await server.getNetwork()).passphrase);

  const loaded = readState(args.statePath);
  if (loaded === undefined && args.command !== 'run') {
    throw new UsageError(`${args.statePath} does not exist; the first keeper run creates it`);
  }
  const state =
    loaded ??
    newState(args.network.caip2, entry.contracts.Escrow, entry.contracts.FulfillmentProxy);
  checkStateMatches(state, entry, args.network.caip2);

  if (args.command === 'check') {
    await discover(server, server, state, { firstScanFrom: args.scanFrom, now, log: deps.log });
    const snap = await readTtls(server, [...trackedTargets(state), ...contractTargets(entry)]);
    const alerts = evaluateAlerts(snap, state, now, args.policy);
    return emit(args, deps, {
      alerts,
      extended: 0,
      metrics: formatMetrics(snap, state, alerts, now, 0, args.tags),
    });
  }

  let signer: Signer;
  if (args.signerAddress !== undefined) signer = { publicKey: args.signerAddress };
  else {
    const keypair = deps.loadKey(args, deps.env);
    signer = { publicKey: keypair.publicKey(), keypair };
  }
  const runner = new TxRunner({
    rpc: server,
    networkPassphrase: args.network.passphrase,
    signer,
    dryRun: args.dryRun,
    log: deps.log,
  });
  deps.log(
    `keeper ${args.command} on ${args.network.caip2} as ${signer.publicKey}${args.dryRun ? ', DRY RUN' : ''}`,
  );

  if (args.command === 'restore') {
    const keys = [
      ...args.deposits.map((d) => escrowDepositKey(state.escrow, d)),
      ...args.markers.map((m) => proxyMarkerKey(state.proxy, parseMarker(m))),
    ];
    await restoreEntries(runner, keys);
    const extended = await extendEntries(runner, server, keys, args.policy.batchSize);
    return { alerts: [], extended, metrics: [] };
  }

  // run
  let extended = 0;
  try {
    await discover(server, server, state, { firstScanFrom: args.scanFrom, now, log: deps.log });
    const before = await readTtls(server, trackedTargets(state));
    const due = planExtensions(before, args.policy);
    deps.log(
      `${before.entries.length} tracked entr${before.entries.length === 1 ? 'y' : 'ies'}, ${due.length} under ` +
        `${args.policy.bumpUnderLedgers} ledgers or archived`,
    );
    extended = await extendEntries(
      runner,
      server,
      due.map((e) => e.key),
      args.policy.batchSize,
    );
    // Code, instances and the escrow's token balances: every run, which is well inside 30 days
    const next = await runExtendTtl(entry, runner, server, undefined);
    if (!args.dryRun) upsertDeployment(deploymentsFile, args.network.caip2, next);
  } catch (e) {
    state.lastRun = {
      at: now.toISOString(),
      ledger: state.scannedThroughLedger ?? 0,
      extended,
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
    if (!args.dryRun) writeState(args.statePath, state);
    throw e;
  }
  if (!args.dryRun) {
    state.lastRun = {
      at: now.toISOString(),
      ledger: state.scannedThroughLedger ?? 0,
      extended,
      ok: true,
    };
    state.lastSuccessAt = now.toISOString();
    writeState(args.statePath, state);
  }
  const after = await readTtls(server, [...trackedTargets(state), ...contractTargets(entry)]);
  const alerts = evaluateAlerts(after, state, now, args.policy);
  return emit(args, deps, {
    alerts,
    extended,
    metrics: formatMetrics(after, state, alerts, now, extended, args.tags),
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  keeperMain(process.argv.slice(2), realKeeperDeps())
    .then((o) => {
      if (o.alerts.length > 0) process.exitCode = EXIT_ALERT;
    })
    .catch((e: unknown) => {
      console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
      if (e instanceof UsageError) console.error(KEEPER_USAGE);
      process.exitCode = e instanceof UsageError || e instanceof NetworkGuardError ? 2 : 1;
    });
}
