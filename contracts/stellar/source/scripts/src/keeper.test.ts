import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Address, Keypair, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runDeploy } from './deploy-lib.js';
import { readDeployments, type DeploymentEntry } from './deployments.js';
import {
  deploySalt,
  deriveContractId,
  escrowDepositKey,
  proxyMarkerKey,
  type MarkerRef,
} from './ids.js';
import {
  DEFAULT_POLICY,
  LEDGERS_PER_DAY,
  RETENTION_MARGIN_LEDGERS,
  discover,
  evaluateAlerts,
  formatMetrics,
  importIds,
  newState,
  planExtensions,
  readState,
  trackedTargets,
  writeState,
  type KeeperState,
  type TtlSnapshot,
} from './keeper-lib.js';
import { keeperMain, parseKeeperArgs, type KeeperDeps } from './keeper.js';
import { NETWORKS } from './networks.js';
import { TxRunner } from './runner.js';
import { FakeChain, WASM_A, WASM_B } from './test-helpers.js';

const net = NETWORKS.testnet;
const deployer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const keeperAcct = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3));
const token = StrKey.encodeContract(Buffer.alloc(32, 9));
const escrowId = deriveContractId(net.passphrase, deployer.publicKey(), deploySalt('escrow', 'v1'));
const proxyId = deriveContractId(
  net.passphrase,
  deployer.publicKey(),
  deploySalt('fulfillment-proxy', 'v1'),
);
const MAX = 3_110_400;

const depA = 'aa'.repeat(32);
const depB = 'bb'.repeat(32);
const recipient = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey();
const markerA: MarkerRef = { quoteHash: 'cc'.repeat(32), to: recipient, token, amount: '1000' };
const markerNonStrict: MarkerRef = {
  quoteHash: 'dd'.repeat(32),
  to: recipient,
  token,
  amount: '7',
};

const sym = (s: string) => nativeToScVal(s, { type: 'symbol' });
const b32 = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));
const addr = (a: string) => new Address(a).toScVal();

function depositedEvent(chain: FakeChain, ledger: number, id: string) {
  chain.addEvent(
    escrowId,
    ledger,
    [sym('deposited'), b32(id), b32('11'.repeat(32)), addr(recipient)],
    xdr.ScVal.scvVoid(),
  );
}
function closedEvent(chain: FakeChain, ledger: number, id: string, name: 'released' | 'refunded') {
  chain.addEvent(escrowId, ledger, [sym(name), b32(id), addr(recipient)], xdr.ScVal.scvVoid());
}
function fulfilledEvent(chain: FakeChain, ledger: number, m: MarkerRef) {
  chain.addEvent(
    proxyId,
    ledger,
    [sym('fulfilled'), b32(m.quoteHash), addr(deployer.publicKey())],
    nativeToScVal(
      {
        amount: BigInt(m.amount),
        timestamp: 1n,
        to: new Address(m.to),
        token: new Address(m.token),
      },
      { type: { amount: ['symbol', 'i128'], timestamp: ['symbol', 'u64'] } },
    ),
  );
}

let dir: string;
let deploymentsFile: string;
let statePath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stellar-keeper-'));
  deploymentsFile = join(dir, 'deployments-testnet.json');
  statePath = join(dir, 'keeper-state.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A deployment on a fake chain, with the keeper's account funded */
async function deployed() {
  const chain = new FakeChain(net.passphrase, [deployer.publicKey(), keeperAcct.publicKey()]);
  const runner = new TxRunner({
    rpc: chain,
    networkPassphrase: net.passphrase,
    signer: { publicKey: deployer.publicKey(), keypair: deployer },
    dryRun: false,
    log: () => {},
  });
  await runDeploy(
    {
      network: net,
      deployer: deployer.publicKey(),
      escrowWasm: WASM_A,
      proxyWasm: WASM_B,
      admin: deployer.publicKey(),
      pauser: deployer.publicKey(),
      treasurer: deployer.publicKey(),
      tokenConfig: deployer.publicKey(),
      proxyAdmin: deployer.publicKey(),
      proxyPauser: deployer.publicKey(),
      adminDelaySecs: 1,
      proxyDelaySecs: 1,
      tokens: [
        { contract: token, decimals: 7, feePercentage6: 1_000_000, minFee6: 0n, maxFee6: 0n },
      ],
      saltTag: 'v1',
      deploymentsFile,
    },
    runner,
    chain,
    () => {},
  );
  chain.sent.length = 0;
  const entry = readDeployments(deploymentsFile)['stellar:testnet'] as DeploymentEntry;
  return { chain, entry };
}

function deps(chain: FakeChain, now: Date, over: Partial<KeeperDeps> = {}) {
  const logs: string[] = [];
  const sentMetrics: string[][] = [];
  let keyLoads = 0;
  const d: KeeperDeps = {
    env: {},
    log: (l) => logs.push(l),
    makeRpc: () => chain,
    readFile: (p) => readFileSync(p, 'utf8'),
    loadKey: () => {
      keyLoads++;
      return keeperAcct;
    },
    now: () => now,
    sendMetrics: async (lines) => {
      sentMetrics.push([...lines]);
    },
    ...over,
  };
  return { d, logs, sentMetrics, keyLoads: () => keyLoads };
}

const base = (cmd: string, ...extra: string[]) => [
  cmd,
  '--network',
  'testnet',
  '--state',
  statePath,
  '--deployments-file',
  deploymentsFile,
  ...extra,
];

/** This SDK's XDR values are plain tagged objects */
const typed = (k: xdr.LedgerKey) =>
  (k as unknown as { contractData: { key: xdr.ScVal; durability: { name: string } } }).contractData;

describe('ledger keys match the contracts', () => {
  // Produced by the contracts' own #[contracttype] encoding (a throwaway Rust test that printed
  // DataKey::ActiveDeposit([7; 32]) and DataKey::StrictFulfilled([9; 32], G..., C..., 12345)).
  it('ActiveDeposit(deposit_id)', () => {
    const key = escrowDepositKey(escrowId, '07'.repeat(32));
    expect(typed(key).key.toXDR('base64')).toBe(
      'AAAAEAAAAAEAAAACAAAADwAAAA1BY3RpdmVEZXBvc2l0AAAAAAAADQAAACAHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBw==',
    );
    expect(typed(key).durability.name).toBe('persistent');
  });

  it('StrictFulfilled(quote_hash, to, token, amount)', () => {
    const key = proxyMarkerKey(proxyId, {
      quoteHash: '09'.repeat(32),
      to: 'GDLGVDBBX2YB3DGYZOTOWK4IAAS7NM5XUFGHHQLTDMDHJSLPVMGV7TCE',
      token: 'CAWPJA4K5J4SMUMRKJP6HU6CW7VTJACYX7RX3ZPFVV56HMRIS6V6QW6R',
      amount: '12345',
    });
    expect(typed(key).key.toXDR('base64')).toBe(
      'AAAAEAAAAAEAAAAFAAAADwAAAA9TdHJpY3RGdWxmaWxsZWQAAAAADQAAACAJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQAAABIAAAAAAAAAANZqjCG+sB2M2Mum6yuIACX2s7ehTHPBcxsGdMlvqw1fAAAAEgAAAAEs9IOK6nkmUZFSX+PTwrfrNIBYv+N95eWte+OyKJer6AAAAAoAAAAAAAAAAAAAAAAAADA5',
    );
  });

  it('refuses a malformed id', () => {
    expect(() => escrowDepositKey(escrowId, 'AA'.repeat(32))).toThrow(/hex/);
    expect(() => escrowDepositKey(escrowId, 'aa')).toThrow(/hex/);
  });
});

describe('discovery', () => {
  const now = new Date('2026-12-13T00:00:00Z');

  it('tracks deposits and strict markers, drops closed deposits, and ignores a non-strict fulfill', async () => {
    const { chain } = await deployed();
    depositedEvent(chain, 1001, depA);
    depositedEvent(chain, 1002, depB);
    closedEvent(chain, 1003, depB, 'released');
    fulfilledEvent(chain, 1004, markerA);
    fulfilledEvent(chain, 1005, markerNonStrict);
    chain.seedEntry(proxyMarkerKey(proxyId, markerA), MAX); // only strict_fulfill writes an entry
    chain.latestLedger = 2000;
    const state = newState('stellar:testnet', escrowId, proxyId);
    const r = await discover(chain, chain, state, { firstScanFrom: 1000, now, log: () => {} });
    expect(state.deposits.map((d) => d.id)).toEqual([depA]);
    expect(state.markers.map((m) => m.quoteHash)).toEqual([markerA.quoteHash]);
    expect(state.scannedThroughLedger).toBe(2000);
    expect(r).toMatchObject({ newDeposits: 2, closedDeposits: 1, newMarkers: 1 });
    expect(state.gaps).toEqual([]);
  });

  it('pages past the per-request limit', async () => {
    const { chain } = await deployed();
    const ids = Array.from({ length: 450 }, (_, i) => i.toString(16).padStart(64, '0'));
    ids.forEach((id, i) => depositedEvent(chain, 1001 + i, id));
    chain.latestLedger = 3000;
    const state = newState('stellar:testnet', escrowId, proxyId);
    await discover(chain, chain, state, { firstScanFrom: 1000, now, log: () => {} });
    expect(state.deposits).toHaveLength(450);
    expect(chain.getEventsCalls).toBeGreaterThanOrEqual(3);
  });

  it('carries on from the last scanned ledger and does not re-add an id', async () => {
    const { chain } = await deployed();
    depositedEvent(chain, 1001, depA);
    chain.latestLedger = 1500;
    const state = newState('stellar:testnet', escrowId, proxyId);
    await discover(chain, chain, state, { firstScanFrom: 1000, now, log: () => {} });
    depositedEvent(chain, 1600, depB);
    chain.latestLedger = 1700;
    const r = await discover(chain, chain, state, { now, log: () => {} });
    expect(r.fromLedger).toBe(1501);
    expect(state.deposits.map((d) => d.id)).toEqual([depA, depB]);
  });

  it('records a gap when the events it needs are older than the node keeps, and the monitor flags it', async () => {
    const { chain } = await deployed();
    chain.latestLedger = 200_000;
    chain.oldestLedger = 100_000;
    const state = newState('stellar:testnet', escrowId, proxyId);
    state.scannedThroughLedger = 50_000;
    const r = await discover(chain, chain, state, { now, log: () => {} });
    expect(r.gap).toMatchObject({
      fromLedger: 50_001,
      toLedger: 100_000 + RETENTION_MARGIN_LEDGERS - 1,
    });
    const alerts = evaluateAlerts(
      { latestLedger: 200_000, entries: [] },
      { ...state, lastSuccessAt: now.toISOString() },
      now,
      DEFAULT_POLICY,
    );
    expect(alerts.map((a) => a.code)).toEqual(['discovery-gap']);
  });

  it('refuses a first scan without a starting ledger', async () => {
    const { chain } = await deployed();
    await expect(
      discover(chain, chain, newState('stellar:testnet', escrowId, proxyId), {
        now,
        log: () => {},
      }),
    ).rejects.toThrow(/--scan-from/);
  });
});

describe('planning and alerts', () => {
  const now = new Date('2026-12-13T00:00:00Z');
  const state = (over: Partial<KeeperState> = {}): KeeperState => ({
    ...newState('stellar:testnet', escrowId, proxyId),
    lastSuccessAt: now.toISOString(),
    ...over,
  });
  const live = (
    kind: 'deposit' | 'marker' | 'contract',
    days: number,
    label = `${kind} ${days}d`,
  ) => ({
    kind,
    label,
    key: escrowDepositKey(escrowId, depA),
    status: 'live' as const,
    remainingLedgers: days * LEDGERS_PER_DAY,
    liveUntilLedgerSeq: 1000 + days * LEDGERS_PER_DAY,
  });

  it('extends tracked entries under 150 days and archived ones, never contract entries', () => {
    const snap: TtlSnapshot = {
      latestLedger: 1000,
      entries: [
        live('deposit', 149),
        live('deposit', 151),
        live('marker', 10),
        live('contract', 1),
        {
          kind: 'deposit',
          label: 'gone',
          key: escrowDepositKey(escrowId, depB),
          status: 'archived',
          liveUntilLedgerSeq: 900,
        },
        {
          kind: 'marker',
          label: 'absent',
          key: escrowDepositKey(escrowId, depB),
          status: 'absent',
        },
      ],
    };
    expect(planExtensions(snap, DEFAULT_POLICY).map((e) => e.label)).toEqual([
      'deposit 149d',
      'marker 10d',
      'gone',
    ]);
  });

  it('is quiet when every entry is above the threshold and the keeper ran recently', () => {
    const snap = {
      latestLedger: 1000,
      entries: [live('deposit', 170), live('marker', 145), live('contract', 179)],
    };
    expect(evaluateAlerts(snap, state(), now, DEFAULT_POLICY)).toEqual([]);
  });

  it('fires when an entry is set below the threshold, naming the lowest', () => {
    const snap = {
      latestLedger: 1000,
      entries: [live('deposit', 170), live('marker', 139, 'marker X')],
    };
    const alerts = evaluateAlerts(snap, state(), now, DEFAULT_POLICY);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.code).toBe('ttl-below-threshold');
    expect(alerts[0]?.message).toMatch(/marker X/);
  });

  it('fires when the keeper has not succeeded for twice its interval, not before', () => {
    const at = (h: number) =>
      state({ lastSuccessAt: new Date(now.getTime() - h * 3600_000).toISOString() });
    const snap = { latestLedger: 1000, entries: [live('deposit', 170)] };
    expect(evaluateAlerts(snap, at(335), now, DEFAULT_POLICY)).toEqual([]);
    expect(evaluateAlerts(snap, at(337), now, DEFAULT_POLICY).map((a) => a.code)).toEqual([
      'keeper-stale',
    ]);
    expect(
      evaluateAlerts(snap, state({ lastSuccessAt: undefined }), now, DEFAULT_POLICY).map(
        (a) => a.code,
      ),
    ).toEqual(['keeper-never-succeeded']);
  });

  it('fires on an archived or an absent tracked entry', () => {
    const snap: TtlSnapshot = {
      latestLedger: 1000,
      entries: [
        {
          kind: 'deposit',
          label: 'd',
          key: escrowDepositKey(escrowId, depA),
          status: 'archived',
          liveUntilLedgerSeq: 999,
        },
        { kind: 'marker', label: 'm', key: escrowDepositKey(escrowId, depA), status: 'absent' },
      ],
    };
    expect(evaluateAlerts(snap, state(), now, DEFAULT_POLICY).map((a) => a.code)).toEqual([
      'entry-archived',
      'entry-absent',
    ]);
  });

  it('emits DogStatsD gauges with the minimum per kind', () => {
    const snap = {
      latestLedger: 1000,
      entries: [live('deposit', 170), live('deposit', 160), live('marker', 150)],
    };
    const lines = formatMetrics(snap, state(), [], now, 2, ['env:staging-testnet']);
    expect(lines).toContain(
      `atum.stellar.ttl_keeper.min_remaining_ledgers:${160 * LEDGERS_PER_DAY}|g|#env:staging-testnet,kind:deposit`,
    );
    expect(lines).toContain(
      'atum.stellar.ttl_keeper.tracked_entries:1|g|#env:staging-testnet,kind:marker',
    );
    expect(lines).toContain('atum.stellar.ttl_keeper.extended_entries:2|g|#env:staging-testnet');
    expect(lines).toContain(
      'atum.stellar.ttl_keeper.seconds_since_success:0|g|#env:staging-testnet',
    );
    expect(lines).toContain('atum.stellar.ttl_keeper.alerts:0|g|#env:staging-testnet');
  });
});

describe('keeper run', () => {
  const now = new Date('2026-12-13T00:00:00Z');

  /** A deposit and a marker 140 days from archival, found by discovery */
  async function withEntries() {
    const { chain, entry } = await deployed();
    chain.latestLedger = 2000;
    depositedEvent(chain, 1001, depA);
    fulfilledEvent(chain, 1002, markerA);
    chain.seedEntry(escrowDepositKey(escrowId, depA), 140 * LEDGERS_PER_DAY);
    chain.seedEntry(proxyMarkerKey(proxyId, markerA), 140 * LEDGERS_PER_DAY);
    chain.seedBalance(token, escrowId);
    return { chain, entry };
  }

  it('extends a tracked deposit and marker to the maximum, with the contracts, and records the run', async () => {
    const { chain } = await withEntries();
    const dKey = escrowDepositKey(escrowId, depA);
    const mKey = proxyMarkerKey(proxyId, markerA);
    const before = [chain.liveUntilOf(dKey), chain.liveUntilOf(mKey)];
    const { d, sentMetrics } = deps(chain, now);
    const out = await keeperMain(
      base('run', '--scan-from', '1000', '--secret-env', 'K', '--statsd', 'localhost:8125'),
      d,
    );
    const target = chain.latestLedger + MAX - 1;
    expect(before.every((b) => (b ?? 0) < target)).toBe(true);
    expect([chain.liveUntilOf(dKey), chain.liveUntilOf(mKey)]).toEqual([target, target]);
    // one batch of tracked entries, then code, instances and the token balance
    expect(chain.sent.map((s) => [s.kind, s.footprintKeys, s.source])).toEqual([
      ['extend', 2, keeperAcct.publicKey()],
      ['extend', 5, keeperAcct.publicKey()],
    ]);
    expect(out.alerts).toEqual([]);
    expect(out.extended).toBe(2);
    const state = readState(statePath);
    expect(state?.lastSuccessAt).toBe(now.toISOString());
    expect(state?.lastRun).toMatchObject({ ok: true, extended: 2 });
    expect(sentMetrics).toHaveLength(1);
  });

  it('leaves entries above the bump threshold alone', async () => {
    const { chain } = await withEntries();
    chain.seedEntry(escrowDepositKey(escrowId, depA), 170 * LEDGERS_PER_DAY);
    chain.seedEntry(proxyMarkerKey(proxyId, markerA), 170 * LEDGERS_PER_DAY);
    const { d } = deps(chain, now);
    const out = await keeperMain(base('run', '--scan-from', '1000', '--secret-env', 'K'), d);
    expect(out.extended).toBe(0);
    expect(chain.sent.map((s) => s.footprintKeys)).toEqual([5]);
  });

  it('restores an archived tracked deposit before extending it', async () => {
    const { chain } = await withEntries();
    const dKey = escrowDepositKey(escrowId, depA);
    chain.seedEntry(dKey, -10);
    const { d } = deps(chain, now);
    await keeperMain(base('run', '--scan-from', '1000', '--secret-env', 'K'), d);
    expect(chain.sent.map((s) => s.kind)).toEqual(['restore', 'extend', 'extend']);
    expect(chain.liveUntilOf(dKey)).toBe(chain.latestLedger + MAX - 1);
  });

  it('splits tracked entries into batches', async () => {
    const { chain } = await withEntries();
    const ids = Array.from({ length: 5 }, (_, i) => (i + 1).toString(16).padStart(64, '0'));
    ids.forEach((id, i) => {
      depositedEvent(chain, 1100 + i, id);
      chain.seedEntry(escrowDepositKey(escrowId, id), LEDGERS_PER_DAY);
    });
    const { d } = deps(chain, now);
    await keeperMain(
      base('run', '--scan-from', '1000', '--secret-env', 'K', '--batch-size', '3'),
      d,
    );
    expect(chain.sent.map((s) => s.footprintKeys)).toEqual([3, 3, 1, 5]);
  });

  it('a dry run submits nothing and writes no state', async () => {
    const { chain } = await withEntries();
    const { d, keyLoads } = deps(chain, now);
    await keeperMain(
      base('run', '--scan-from', '1000', '--dry-run', '--signer-address', keeperAcct.publicKey()),
      d,
    );
    expect(chain.sent).toEqual([]);
    expect(existsSync(statePath)).toBe(false);
    expect(keyLoads()).toBe(0);
  });

  it('records a failed run without moving lastSuccessAt', async () => {
    const { chain } = await withEntries();
    const { d } = deps(chain, now);
    await keeperMain(base('run', '--scan-from', '1000', '--secret-env', 'K'), d);
    chain.accounts.delete(keeperAcct.publicKey());
    const later = new Date(now.getTime() + 7 * 86_400_000);
    chain.seedEntry(escrowDepositKey(escrowId, depA), LEDGERS_PER_DAY);
    await expect(
      keeperMain(base('run', '--secret-env', 'K'), deps(chain, later).d),
    ).rejects.toThrow(/not found/);
    const state = readState(statePath);
    expect(state?.lastSuccessAt).toBe(now.toISOString());
    expect(state?.lastRun).toMatchObject({ ok: false, at: later.toISOString() });
  });

  it('refuses a state file written for another deployment', async () => {
    const { chain } = await withEntries();
    writeState(
      statePath,
      newState('stellar:testnet', StrKey.encodeContract(Buffer.alloc(32, 5)), proxyId),
    );
    await expect(keeperMain(base('run', '--secret-env', 'K'), deps(chain, now).d)).rejects.toThrow(
      /state file is for/,
    );
  });
});

describe('keeper check (the monitor)', () => {
  const now = new Date('2026-12-13T00:00:00Z');

  it('is read-only and fires when an entry is set below the threshold', async () => {
    const { chain } = await deployed();
    chain.latestLedger = 2000;
    const state = newState('stellar:testnet', escrowId, proxyId);
    importIds(state, { deposits: [depA], markers: [markerA] }, 1000);
    state.scannedThroughLedger = 2000;
    state.lastSuccessAt = now.toISOString();
    writeState(statePath, state);
    chain.seedEntry(escrowDepositKey(escrowId, depA), 170 * LEDGERS_PER_DAY);
    chain.seedEntry(proxyMarkerKey(proxyId, markerA), 30 * LEDGERS_PER_DAY);
    // contract entries well above any threshold
    chain.seedBalance(token, escrowId, MAX - 10);
    for (const t of trackedTargets(state)) expect(chain.liveUntilOf(t.key)).toBeDefined();
    const { d, keyLoads, logs } = deps(chain, now);
    const runner = new TxRunner({
      rpc: chain,
      networkPassphrase: net.passphrase,
      signer: { publicKey: deployer.publicKey(), keypair: deployer },
      dryRun: false,
      log: () => {},
    });
    const { runExtendTtl } = await import('./deploy-lib.js');
    await runExtendTtl(
      readDeployments(deploymentsFile)['stellar:testnet'] as DeploymentEntry,
      runner,
      chain,
      undefined,
    );
    chain.sent.length = 0;

    const out = await keeperMain(base('check'), d);
    expect(out.alerts.map((a) => a.code)).toEqual(['ttl-below-threshold']);
    expect(out.alerts[0]?.message).toMatch(/marker/);
    expect(chain.sent).toEqual([]);
    expect(keyLoads()).toBe(0);
    expect(logs.some((l) => l.startsWith('ALERT ttl-below-threshold'))).toBe(true);
    // check never writes the state file
    expect(readState(statePath)?.scannedThroughLedger).toBe(2000);
  });

  it('needs an existing state file', async () => {
    const { chain } = await deployed();
    await expect(keeperMain(base('check'), deps(chain, now).d)).rejects.toThrow(/does not exist/);
  });
});

describe('keeper import and restore', () => {
  const now = new Date('2026-12-13T00:00:00Z');

  it('imports ids from a file and clears gaps on request, without the network', async () => {
    const state = newState('stellar:testnet', escrowId, proxyId);
    state.gaps.push({ fromLedger: 1, toLedger: 9, detectedAt: now.toISOString() });
    writeState(statePath, state);
    const ids = join(dir, 'ids.json');
    writeFileSync(
      ids,
      JSON.stringify({ deposits: [depA, depA.toUpperCase()], markers: [markerA] }),
    );
    const chain = new FakeChain(net.passphrase);
    const { d } = deps(chain, now, {
      makeRpc: () => {
        throw new Error('no network expected');
      },
    });
    await keeperMain(base('import', '--ids-file', ids, '--clear-gaps'), d);
    const next = readState(statePath);
    expect(next?.deposits.map((x) => x.id)).toEqual([depA]);
    expect(next?.markers).toHaveLength(1);
    expect(next?.gaps).toEqual([]);
  });

  it('restores the named entries and extends them', async () => {
    const { chain } = await deployed();
    writeState(statePath, newState('stellar:testnet', escrowId, proxyId));
    const dKey = escrowDepositKey(escrowId, depA);
    const mKey = proxyMarkerKey(proxyId, markerA);
    chain.seedEntry(dKey, -5);
    chain.seedEntry(mKey, -5);
    const m = `${markerA.quoteHash}:${markerA.to}:${markerA.token}:${markerA.amount}`;
    await keeperMain(
      base('restore', '--deposit', depA, '--marker', m, '--secret-env', 'K'),
      deps(chain, now).d,
    );
    expect(chain.sent.map((s) => s.kind)).toEqual(['restore', 'extend']);
    expect(chain.liveUntilOf(dKey)).toBe(chain.latestLedger + MAX - 1);
    expect(chain.liveUntilOf(mKey)).toBe(chain.latestLedger + MAX - 1);
  });
});

describe('keeper arguments', () => {
  it('defaults to the ticket: bump under 150 days, every 7 days', () => {
    const a = parseKeeperArgs(['check', '--network', 'testnet', '--state', 's.json']);
    expect(a.policy).toEqual(DEFAULT_POLICY);
    expect(a.policy.bumpUnderLedgers).toBe(150 * LEDGERS_PER_DAY);
    expect(a.policy.intervalSecs).toBe(7 * 86_400);
  });

  it('refuses an alert threshold above the bump threshold, and a bump threshold at the maximum', () => {
    expect(() =>
      parseKeeperArgs([
        'check',
        '--network',
        'testnet',
        '--state',
        's',
        '--alert-under-days',
        '160',
      ]),
    ).toThrow(/alert-under-days/);
    expect(() =>
      parseKeeperArgs([
        'check',
        '--network',
        'testnet',
        '--state',
        's',
        '--bump-under-days',
        '180',
      ]),
    ).toThrow(/under 180/);
  });

  it('refuses --signer-address outside a dry run, and a restore with nothing to restore', () => {
    expect(() =>
      parseKeeperArgs([
        'run',
        '--network',
        'testnet',
        '--state',
        's',
        '--signer-address',
        keeperAcct.publicKey(),
      ]),
    ).toThrow(/dry-run/);
    expect(() => parseKeeperArgs(['restore', '--network', 'testnet', '--state', 's'])).toThrow(
      /--deposit or --marker/,
    );
  });

  it('refuses a mainnet run without the mainnet guards, before any key or socket', async () => {
    const chain = new FakeChain(NETWORKS.mainnet.passphrase);
    const { d, keyLoads } = deps(chain, new Date(), {
      makeRpc: () => {
        throw new Error('no socket expected');
      },
    });
    await expect(
      keeperMain(
        [
          'run',
          '--network',
          'mainnet',
          '--rpc-url',
          'https://rpc.example',
          '--state',
          statePath,
          '--secret-env',
          'K',
        ],
        d,
      ),
    ).rejects.toThrow(/refusing mainnet/);
    expect(keyLoads()).toBe(0);
  });
});
