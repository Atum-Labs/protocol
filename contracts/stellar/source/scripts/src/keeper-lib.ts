/**
 * TTL keeper for the escrow's live-deposit entries and the proxy's `strict_fulfill` markers (CORE-5303).
 *
 * WHY. A persistent entry is extended to at most the network's maximum TTL (about 180 days) at a time,
 * and it is archived when that runs out. Deposits have no on-chain expiry and markers are never
 * cleared, so something must extend them again before then. An archived entry keeps its state and is
 * restored with RestoreFootprint: the failure is "blocked until restored", not "funds lost".
 *
 * THE ID LIST. A chain cannot be asked for "every deposit id", so the keeper keeps its own list in a
 * state file. It grows it from the escrow's `deposited` events and the proxy's `fulfilled` events, and
 * shrinks it on `released` and `refunded`. Soroban RPC keeps about seven days of events, so a scan that
 * starts after the node's oldest ledger has dropped events: that range is recorded as a gap and alerts
 * until someone imports the ids for it (from veri-fill or the settler) and clears it.
 *
 * WHAT IS EXTENDED. ExtendFootprintTtl is permissionless and takes any entry as a read-only footprint,
 * so the keeper extends deposit and marker entries directly rather than calling `extend_deposit_ttl`
 * per deposit. Code, instances and the escrow's token balances are extended by the existing
 * `runExtendTtl` on the same run, which must happen at least every 30 days (a Stellar Asset Contract
 * extends a balance to only 30 days).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { xdr } from '@stellar/stellar-sdk';
import {
  Operation,
  SorobanDataBuilder,
  nativeToScVal,
  scValToNative,
  type rpc,
} from '@stellar/stellar-sdk';
import {
  contractCodeKey,
  contractInstanceKey,
  escrowDepositKey,
  proxyMarkerKey,
  tokenBalanceKey,
  type MarkerRef,
} from './ids.js';
import type { DeploymentEntry } from './deployments.js';
import type { SorobanRpc, TxRunner } from './runner.js';
import { readMaxEntryTtl } from './ttl.js';

/** About one day of ledgers at the 5 s close time, as the contracts' own DAY_IN_LEDGERS. */
export const LEDGERS_PER_DAY = 17_280;

export interface KeeperPolicy {
  /** Extend an entry when fewer ledgers than this remain. CORE-5303 proposes 150 days. */
  readonly bumpUnderLedgers: number;
  /** Alert when the lowest remaining TTL across tracked entries is under this. Not set by the ticket. */
  readonly alertUnderLedgers: number;
  /** How often the keeper is scheduled. CORE-5303 proposes 7 days; it alerts at twice this. */
  readonly intervalSecs: number;
  /** Entries per ExtendFootprintTtl transaction. Bounded by the network's footprint limit. */
  readonly batchSize: number;
}

export const DEFAULT_POLICY: KeeperPolicy = {
  bumpUnderLedgers: 150 * LEDGERS_PER_DAY,
  alertUnderLedgers: 140 * LEDGERS_PER_DAY,
  intervalSecs: 7 * 24 * 60 * 60,
  batchSize: 25,
};

/** How far after the node's oldest ledger a scan starts, because that ledger slides (veri-fill uses the same). */
export const RETENTION_MARGIN_LEDGERS = 200;
/** The widest ledger range one getEvents listing covers. */
export const SCAN_CHUNK_LEDGERS = 10_000;
export const EVENTS_PAGE_LIMIT = 200;
/** getLedgerEntries accepts at most 200 keys per call. */
const READ_BATCH = 100;

export interface TrackedDeposit {
  /** 64 lowercase hex characters: the deposit id, which is the deposit digest */
  readonly id: string;
  readonly firstSeenLedger: number;
}

export interface TrackedMarker extends MarkerRef {
  readonly firstSeenLedger: number;
}

export interface DiscoveryGap {
  readonly fromLedger: number;
  readonly toLedger: number;
  readonly detectedAt: string;
}

export interface KeeperState {
  readonly version: 1;
  /** CAIP-2 id, e.g. stellar:testnet */
  readonly network: string;
  readonly escrow: string;
  readonly proxy: string;
  /** Last ledger whose events were read; undefined before the first scan */
  scannedThroughLedger?: number;
  deposits: TrackedDeposit[];
  markers: TrackedMarker[];
  gaps: DiscoveryGap[];
  lastRun?: { at: string; ledger: number; extended: number; ok: boolean; error?: string };
  lastSuccessAt?: string;
}

export function newState(network: string, escrow: string, proxy: string): KeeperState {
  return { version: 1, network, escrow, proxy, deposits: [], markers: [], gaps: [] };
}

export function readState(path: string): KeeperState | undefined {
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<KeeperState>;
  if (parsed.version !== 1 || !Array.isArray(parsed.deposits) || !Array.isArray(parsed.markers)) {
    throw new Error(`${path}: not a version 1 keeper state file`);
  }
  return { gaps: [], ...parsed } as KeeperState;
}

/** Atomic: temp file then rename, so a run killed mid-write leaves the previous list intact. */
export function writeState(path: string, state: KeeperState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o644 });
  renameSync(tmp, path);
}

export function markerId(m: MarkerRef): string {
  return `${m.quoteHash}:${m.to}:${m.token}:${m.amount}`;
}

/** Parse `<quoteHash>:<to>:<token>:<amount>` as `markerId` writes it. */
export function parseMarker(raw: string): MarkerRef {
  const parts = raw.split(':');
  if (parts.length !== 4) throw new Error(`marker "${raw}": expected quoteHash:to:token:amount`);
  const [quoteHash = '', to = '', token = '', amount = ''] = parts;
  const m = { quoteHash: quoteHash.toLowerCase(), to, token, amount };
  return m;
}

// ---------------------------------------------------------------- import

export interface ImportFile {
  readonly deposits?: readonly string[];
  readonly markers?: readonly MarkerRef[];
}

/** Merge ids from veri-fill, the settler or a gap investigation. Returns how many were new. */
export function importIds(
  state: KeeperState,
  ids: ImportFile,
  atLedger: number,
): { deposits: number; markers: number } {
  const haveD = new Set(state.deposits.map((d) => d.id));
  const haveM = new Set(state.markers.map(markerId));
  let deposits = 0;
  let markers = 0;
  for (const raw of ids.deposits ?? []) {
    const id = raw.toLowerCase();
    escrowDepositKey(state.escrow, id); // validates
    if (!haveD.has(id)) {
      state.deposits.push({ id, firstSeenLedger: atLedger });
      haveD.add(id);
      deposits++;
    }
  }
  for (const m of ids.markers ?? []) {
    const ref = {
      quoteHash: m.quoteHash.toLowerCase(),
      to: m.to,
      token: m.token,
      amount: m.amount,
    };
    proxyMarkerKey(state.proxy, ref); // validates
    if (!haveM.has(markerId(ref))) {
      state.markers.push({ ...ref, firstSeenLedger: atLedger });
      haveM.add(markerId(ref));
      markers++;
    }
  }
  return { deposits, markers };
}

// ---------------------------------------------------------------- discovery

/** The event surface of rpc.Server the keeper needs; a fake implements it in tests. */
export interface EventSource {
  getHealth(): Promise<{ latestLedger: number; oldestLedger: number }>;
  getEvents(req: rpc.Api.GetEventsRequest): Promise<rpc.Api.GetEventsResponse>;
}

const sym = (s: string) => nativeToScVal(s, { type: 'symbol' }).toXDR('base64');

/** Topic patterns: soroban-sdk snake-cases the event struct name as the first topic (events.rs). */
export function discoveryFilters(escrow: string, proxy: string): rpc.Api.EventFilter[] {
  return [
    {
      type: 'contract',
      contractIds: [escrow],
      topics: [
        // Deposited: deposit_id, quote_hash, depositor
        [sym('deposited'), '*', '*', '*'],
        // Released: deposit_id, settler; Refunded: deposit_id, depositor
        [sym('released'), '*', '*'],
        [sym('refunded'), '*', '*'],
      ],
    },
    // Fulfilled: quote_hash, settler; to, token and amount are in the data map
    { type: 'contract', contractIds: [proxy], topics: [[sym('fulfilled'), '*', '*']] },
  ];
}

export interface DiscoveryResult {
  readonly fromLedger: number;
  readonly throughLedger: number;
  readonly newDeposits: number;
  readonly closedDeposits: number;
  readonly newMarkers: number;
  readonly gap?: DiscoveryGap;
}

async function listRange(
  src: EventSource,
  filters: rpc.Api.EventFilter[],
  from: number,
  through: number,
): Promise<rpc.Api.EventResponse[]> {
  const out: rpc.Api.EventResponse[] = [];
  for (let s = from; s <= through; s += SCAN_CHUNK_LEDGERS) {
    const e = Math.min(s + SCAN_CHUNK_LEDGERS - 1, through);
    // endLedger is exclusive
    let page = await src.getEvents({
      filters,
      startLedger: s,
      endLedger: e + 1,
      limit: EVENTS_PAGE_LIMIT,
    });
    for (;;) {
      const inRange = page.events.filter((ev) => ev.ledger <= e);
      out.push(...inRange);
      if (page.events.length < EVENTS_PAGE_LIMIT || inRange.length < page.events.length) break;
      page = await src.getEvents({ filters, cursor: page.cursor, limit: EVENTS_PAGE_LIMIT });
    }
  }
  return out;
}

function hex32(v: xdr.ScVal | undefined, what: string): string {
  const b = v === undefined ? undefined : (scValToNative(v) as unknown);
  if (!(b instanceof Uint8Array) || b.length !== 32) throw new Error(`${what} is not 32 bytes`);
  return Buffer.from(b).toString('hex');
}

/**
 * Read events from just after the last scanned ledger to the node's newest one, and update the list.
 * `firstScanFrom` is required on a state that was never scanned. Mutates `state`.
 */
export async function discover(
  src: EventSource,
  entries: Pick<SorobanRpc, 'getLedgerEntries'>,
  state: KeeperState,
  opts: { firstScanFrom?: number; now: Date; log: (l: string) => void },
): Promise<DiscoveryResult> {
  const health = await src.getHealth();
  const wanted =
    state.scannedThroughLedger !== undefined ? state.scannedThroughLedger + 1 : opts.firstScanFrom;
  if (wanted === undefined) {
    throw new Error(
      'this state file was never scanned: pass --scan-from <ledger> (the deployment ledger)',
    );
  }
  const earliest = health.oldestLedger + RETENTION_MARGIN_LEDGERS;
  let gap: DiscoveryGap | undefined;
  let from = wanted;
  if (wanted < earliest) {
    gap = { fromLedger: wanted, toLedger: earliest - 1, detectedAt: opts.now.toISOString() };
    state.gaps.push(gap);
    from = earliest;
    opts.log(
      `DISCOVERY GAP: ledgers ${gap.fromLedger}..${gap.toLedger} are older than the node's retention; ` +
        'deposits and markers made there are not in the list until imported',
    );
  }
  const through = health.latestLedger;
  if (from > through) {
    return {
      fromLedger: from,
      throughLedger: through,
      newDeposits: 0,
      closedDeposits: 0,
      newMarkers: 0,
      gap,
    };
  }

  const events = await listRange(src, discoveryFilters(state.escrow, state.proxy), from, through);
  const deposits = new Map(state.deposits.map((d) => [d.id, d]));
  let newDeposits = 0;
  let closedDeposits = 0;
  const candidates = new Map<string, TrackedMarker>();
  for (const ev of events) {
    const contract = ev.contractId?.contractId();
    const name = scValToNative(ev.topic[0] as xdr.ScVal) as string;
    if (contract === state.escrow && name === 'deposited') {
      const id = hex32(ev.topic[1], 'deposited deposit_id');
      if (!deposits.has(id)) {
        deposits.set(id, { id, firstSeenLedger: ev.ledger });
        newDeposits++;
      }
    } else if (contract === state.escrow && (name === 'released' || name === 'refunded')) {
      if (deposits.delete(hex32(ev.topic[1], `${name} deposit_id`))) closedDeposits++;
    } else if (contract === state.proxy && name === 'fulfilled') {
      const data = scValToNative(ev.value) as { to: string; token: string; amount: bigint };
      const m: TrackedMarker = {
        quoteHash: hex32(ev.topic[1], 'fulfilled quote_hash'),
        to: data.to,
        token: data.token,
        amount: data.amount.toString(),
        firstSeenLedger: ev.ledger,
      };
      candidates.set(markerId(m), m);
    }
  }

  // `fulfill` and `strict_fulfill` emit the same event; only `strict_fulfill` writes a marker, so a
  // candidate is tracked only if its entry exists.
  const known = new Set(state.markers.map(markerId));
  const fresh = [...candidates.values()].filter((m) => !known.has(markerId(m)));
  let newMarkers = 0;
  for (let i = 0; i < fresh.length; i += READ_BATCH) {
    const batch = fresh.slice(i, i + READ_BATCH);
    const keys = batch.map((m) => proxyMarkerKey(state.proxy, m));
    const found = new Set(
      (await entries.getLedgerEntries(...keys)).entries.map((e) => e.key.toXDR('base64')),
    );
    batch.forEach((m, j) => {
      if (found.has((keys[j] as xdr.LedgerKey).toXDR('base64'))) {
        state.markers.push(m);
        newMarkers++;
      }
    });
  }
  state.deposits = [...deposits.values()];
  state.scannedThroughLedger = through;
  opts.log(
    `scanned ledgers ${from}..${through}: ${events.length} event(s), +${newDeposits} deposit(s), ` +
      `-${closedDeposits} closed, +${newMarkers} marker(s); tracking ${state.deposits.length} deposit(s), ${state.markers.length} marker(s)`,
  );
  return { fromLedger: from, throughLedger: through, newDeposits, closedDeposits, newMarkers, gap };
}

// ---------------------------------------------------------------- TTL reads

export type EntryKind = 'deposit' | 'marker' | 'contract';
export type EntryStatus = 'live' | 'archived' | 'absent';

export interface EntryTtl {
  readonly kind: EntryKind;
  readonly label: string;
  readonly key: xdr.LedgerKey;
  readonly status: EntryStatus;
  readonly liveUntilLedgerSeq?: number;
  /** Ledgers left before archival; undefined unless live */
  readonly remainingLedgers?: number;
}

export interface TtlSnapshot {
  readonly latestLedger: number;
  readonly entries: readonly EntryTtl[];
}

interface Target {
  readonly kind: EntryKind;
  readonly label: string;
  readonly key: xdr.LedgerKey;
}

/** Code, instances and the escrow's balance in every recorded token, from the deployments entry. */
export function contractTargets(entry: DeploymentEntry): Target[] {
  return [
    {
      kind: 'contract',
      label: 'escrow code',
      key: contractCodeKey(Buffer.from(entry.wasm.Escrow.hash, 'hex')),
    },
    {
      kind: 'contract',
      label: 'proxy code',
      key: contractCodeKey(Buffer.from(entry.wasm.FulfillmentProxy.hash, 'hex')),
    },
    {
      kind: 'contract',
      label: 'escrow instance',
      key: contractInstanceKey(entry.contracts.Escrow),
    },
    {
      kind: 'contract',
      label: 'proxy instance',
      key: contractInstanceKey(entry.contracts.FulfillmentProxy),
    },
    ...entry.tokens.map((t) => ({
      kind: 'contract' as const,
      label: `escrow balance in ${t.contract}`,
      key: tokenBalanceKey(t.contract, entry.contracts.Escrow),
    })),
  ];
}

export function trackedTargets(state: KeeperState): Target[] {
  return [
    ...state.deposits.map((d) => ({
      kind: 'deposit' as const,
      label: `deposit ${d.id}`,
      key: escrowDepositKey(state.escrow, d.id),
    })),
    ...state.markers.map((m) => ({
      kind: 'marker' as const,
      label: `marker ${markerId(m)}`,
      key: proxyMarkerKey(state.proxy, m),
    })),
  ];
}

/**
 * An entry the RPC returns with `liveUntilLedgerSeq` below the newest ledger is archived. One it does
 * not return is absent: removed, never written (a deposit closed since the last scan), or archived and
 * no longer served. Absent is never read as "no deposit".
 */
export async function readTtls(
  rpcClient: Pick<SorobanRpc, 'getLedgerEntries'>,
  targets: readonly Target[],
): Promise<TtlSnapshot> {
  const entries: EntryTtl[] = [];
  let latestLedger = 0;
  for (let i = 0; i < targets.length; i += READ_BATCH) {
    const batch = targets.slice(i, i + READ_BATCH);
    const res = await rpcClient.getLedgerEntries(...batch.map((t) => t.key));
    latestLedger = Math.max(latestLedger, res.latestLedger);
    const byKey = new Map(res.entries.map((e) => [e.key.toXDR('base64'), e.liveUntilLedgerSeq]));
    for (const t of batch) {
      const k = t.key.toXDR('base64');
      if (!byKey.has(k)) {
        entries.push({ ...t, status: 'absent' });
        continue;
      }
      const live = byKey.get(k) ?? 0;
      entries.push(
        live < res.latestLedger
          ? { ...t, status: 'archived', liveUntilLedgerSeq: live }
          : {
              ...t,
              status: 'live',
              liveUntilLedgerSeq: live,
              remainingLedgers: live - res.latestLedger,
            },
      );
    }
  }
  return { latestLedger, entries };
}

/** Tracked entries to extend: live ones under the bump threshold, and archived ones (restored first). */
export function planExtensions(snapshot: TtlSnapshot, policy: KeeperPolicy): EntryTtl[] {
  return snapshot.entries.filter(
    (e) =>
      e.kind !== 'contract' &&
      (e.status === 'archived' ||
        (e.status === 'live' && (e.remainingLedgers ?? 0) < policy.bumpUnderLedgers)),
  );
}

// ---------------------------------------------------------------- alerts

export type AlertCode =
  | 'ttl-below-threshold'
  | 'entry-archived'
  | 'entry-absent'
  | 'keeper-stale'
  | 'keeper-never-succeeded'
  | 'discovery-gap';

export interface Alert {
  readonly code: AlertCode;
  readonly message: string;
}

/** Pure: the conditions the monitor pages on. No alert means healthy. */
export function evaluateAlerts(
  snapshot: TtlSnapshot,
  state: KeeperState,
  now: Date,
  policy: KeeperPolicy,
): Alert[] {
  const alerts: Alert[] = [];
  const live = snapshot.entries.filter((e) => e.status === 'live');
  const lowest = live.reduce<EntryTtl | undefined>(
    (lo, e) =>
      lo === undefined || (e.remainingLedgers ?? 0) < (lo.remainingLedgers ?? 0) ? e : lo,
    undefined,
  );
  if (lowest !== undefined && (lowest.remainingLedgers ?? 0) < policy.alertUnderLedgers) {
    alerts.push({
      code: 'ttl-below-threshold',
      message:
        `${lowest.label} has ${lowest.remainingLedgers} ledgers (about ${((lowest.remainingLedgers ?? 0) / LEDGERS_PER_DAY).toFixed(1)} days) ` +
        `before archival, under the ${policy.alertUnderLedgers}-ledger threshold (liveUntilLedgerSeq ${lowest.liveUntilLedgerSeq})`,
    });
  }
  for (const e of snapshot.entries.filter((x) => x.status === 'archived')) {
    alerts.push({
      code: 'entry-archived',
      message: `${e.label} is archived (liveUntilLedgerSeq ${e.liveUntilLedgerSeq}); restore it`,
    });
  }
  for (const e of snapshot.entries.filter((x) => x.status === 'absent')) {
    alerts.push({
      code: 'entry-absent',
      message: `${e.label} is not returned by the RPC and no released or refunded event removed it: archived, or the list is wrong`,
    });
  }
  if (state.lastSuccessAt === undefined) {
    alerts.push({
      code: 'keeper-never-succeeded',
      message: 'the keeper has no successful run recorded',
    });
  } else {
    const ageSecs = (now.getTime() - Date.parse(state.lastSuccessAt)) / 1000;
    if (ageSecs > 2 * policy.intervalSecs) {
      alerts.push({
        code: 'keeper-stale',
        message: `last successful keeper run was ${(ageSecs / 3600).toFixed(1)} h ago, over twice the ${policy.intervalSecs / 3600} h interval`,
      });
    }
  }
  for (const g of state.gaps) {
    alerts.push({
      code: 'discovery-gap',
      message: `ledgers ${g.fromLedger}..${g.toLedger} were never scanned (detected ${g.detectedAt}); import their ids and clear the gap`,
    });
  }
  return alerts;
}

// ---------------------------------------------------------------- metrics

export const METRIC_PREFIX = 'atum.stellar.ttl_keeper';

/** DogStatsD lines. Gauges only, so a re-sent line is harmless. */
export function formatMetrics(
  snapshot: TtlSnapshot,
  state: KeeperState,
  alerts: readonly Alert[],
  now: Date,
  extended: number,
  tags: readonly string[],
): string[] {
  const t = (extra: string[] = []) => {
    const all = [...tags, ...extra];
    return all.length > 0 ? `|#${all.join(',')}` : '';
  };
  const lines: string[] = [];
  for (const kind of ['deposit', 'marker', 'contract'] as const) {
    const of = snapshot.entries.filter((e) => e.kind === kind);
    const live = of.filter((e) => e.status === 'live').map((e) => e.remainingLedgers ?? 0);
    lines.push(`${METRIC_PREFIX}.tracked_entries:${of.length}|g${t([`kind:${kind}`])}`);
    if (live.length > 0)
      lines.push(
        `${METRIC_PREFIX}.min_remaining_ledgers:${Math.min(...live)}|g${t([`kind:${kind}`])}`,
      );
    lines.push(
      `${METRIC_PREFIX}.archived_entries:${of.filter((e) => e.status === 'archived').length}|g${t([`kind:${kind}`])}`,
    );
    lines.push(
      `${METRIC_PREFIX}.absent_entries:${of.filter((e) => e.status === 'absent').length}|g${t([`kind:${kind}`])}`,
    );
  }
  lines.push(`${METRIC_PREFIX}.extended_entries:${extended}|g${t()}`);
  lines.push(`${METRIC_PREFIX}.discovery_gaps:${state.gaps.length}|g${t()}`);
  if (state.lastSuccessAt !== undefined) {
    const age = Math.max(0, Math.round((now.getTime() - Date.parse(state.lastSuccessAt)) / 1000));
    lines.push(`${METRIC_PREFIX}.seconds_since_success:${age}|g${t()}`);
  }
  lines.push(`${METRIC_PREFIX}.alerts:${alerts.length}|g${t()}`);
  return lines;
}

// ---------------------------------------------------------------- mutations

/** Extend `keys` to `extendTo` ledgers ahead, in batches. Archived ones are restored by the runner first. */
export async function extendEntries(
  runner: TxRunner,
  rpcClient: SorobanRpc,
  keys: readonly xdr.LedgerKey[],
  batchSize: number,
): Promise<number> {
  if (keys.length === 0) return 0;
  const max = await readMaxEntryTtl(rpcClient);
  const extendTo = max - 1;
  const batches = Math.ceil(keys.length / batchSize);
  for (let b = 0; b < batches; b++) {
    const batch = keys.slice(b * batchSize, (b + 1) * batchSize);
    await runner.execute(
      `extend TTL of ${batch.length} tracked entr${batch.length === 1 ? 'y' : 'ies'} (batch ${b + 1}/${batches})`,
      Operation.extendFootprintTtl({ extendTo }),
      new SorobanDataBuilder().setReadOnly([...batch]).build(),
    );
  }
  return keys.length;
}

/** RestoreFootprint on archived entries; they come back with the network's minimum TTL, so extend after. */
export async function restoreEntries(
  runner: TxRunner,
  keys: readonly xdr.LedgerKey[],
): Promise<void> {
  if (keys.length === 0) return;
  await runner.execute(
    `restore ${keys.length} archived entr${keys.length === 1 ? 'y' : 'ies'}`,
    Operation.restoreFootprint({}),
    new SorobanDataBuilder().setReadWrite([...keys]).build(),
  );
}
