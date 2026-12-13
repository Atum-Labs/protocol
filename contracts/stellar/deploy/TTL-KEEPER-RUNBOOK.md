---
title: Stellar TTL keeper — a deposit or marker entry is near archival or archived
summary: Keep the escrow's open deposit entries and the proxy's strict-fulfill markers alive past 180 days, read the keeper's alerts, and restore an entry that archived.
status: draft
owner: unassigned # decision pending on CORE-5303: who runs the keeper and answers its alerts
severity: P3
severity_note: P2 if an archived deposit blocks a customer's release or refund
tickets: [CORE-5303]
# alerts: none yet. The Datadog monitor on the keeper's metrics is not wired (follow-up to CORE-5303);
# until then the alert codes below come from `keeper check` output and its exit code 3.
environments: [staging-testnet, production-testnet, staging-mainnet, production-mainnet]
components: [stellar-escrow, stellar-fulfillment-proxy, stellar-ttl-keeper]
last_verified:
  date: 2026-12-13
  against: main
  method: desk-check # commands checked against keeper.ts and its unit tests; never run against a network
related:
  - file: README.md
    relation: parent
---

# Stellar TTL keeper — a deposit or marker entry is near archival or archived

Soroban archives a persistent entry when its TTL runs out; the network maximum is 3,110,400 ledgers, about 180
days. The keeper (`contracts/stellar/source/scripts/src/keeper.ts`) extends every open deposit
(`ActiveDeposit(id)`) and every strict-fulfill marker (`StrictFulfilled(quote_hash, to, token, amount)`)
before that, and in the same run the code, instances and escrow token balances (`deploy.ts extend-ttl`). An
archived entry is **not lost**: its state is kept and `RestoreFootprint` brings it back. Code and instance
TTL on their own are the `extend-ttl` section of [README.md](./README.md).

Shape: the template's, with the alert table keyed on the keeper's own alert codes, since no monitor pages yet.

## Does this match my incident?

| Alert code (`ALERT <code>:` in keeper output) | What it means |
| --- | --- |
| `ttl-below-threshold` | the lowest live entry has under `--alert-under-days` (default 140) left; the keeper should have extended it |
| `entry-archived` | a tracked entry's `liveUntilLedgerSeq` is behind the newest ledger |
| `entry-absent` | the RPC does not return a tracked entry and no `released`/`refunded` event removed it |
| `keeper-stale` / `keeper-never-succeeded` | no successful `keeper run` for over twice `--interval-hours` (default 168) |
| `discovery-gap` | events for a ledger range were older than the RPC keeps (about 7 days), so ids from it may be missing |

Metrics (DogStatsD, `--statsd host:port`): `atum.stellar.ttl_keeper.min_remaining_ledgers` (by `kind`),
`archived_entries`, `absent_entries`, `tracked_entries`, `extended_entries`, `discovery_gaps`,
`seconds_since_success`, `alerts`. Symptom without an alert: a release, refund or `strict_fulfill`
simulation for one deposit returns a restore preamble or fails on a missing entry.

## Resolving the placeholders

Run every command from `contracts/stellar/source/scripts` in the protocol repo.

- `<network>`: `testnet` or `mainnet`. `<rpc-url>`: the lane's Soroban RPC; testnet has a default.
- `<state-file>`: the keeper's state JSON (tracked ids, last scanned ledger, last run). Where it lives per lane
  is not decided yet (CORE-5303 follow-up); never point two keepers at copies of one file.
- `<deployments-file>`: `contracts/stellar/deploy/deployments-<network>.json` (the default when omitted).
- `<deposit-id>`: 64 lowercase hex, the escrow's deposit digest (the `deposited` event's second topic).
- `<marker>`: `<quote_hash hex>:<to G...>:<token C...>:<amount>`, as `keeper check` prints it.
- `<signer>`: `--keychain-item <item>` on mainnet (env secrets are refused there), or `--secret-env <VAR>`
  off mainnet. The keeper account only pays fees; no role is needed.

## Customer impact

```bash
# READ-ONLY
pnpm run keeper check --network <network> --rpc-url <rpc-url> --state <state-file>
```

Each `entry-archived` or `entry-absent` line under `deposit ...` is one deposit whose release or refund needs
a restore first; the funds stay in the escrow. One under `marker ...` delays a `strict_fulfill` retry for
that tuple until restored; it does not allow a second fulfil. `ttl-below-threshold`, `keeper-stale` and
`discovery-gap` alone have no customer impact yet: fix within days, not hours.

## Diagnose

1. **What does the keeper see now?** The `check` above (exit 0 healthy, 3 alerts). It reads events and
   TTLs, never signs, never writes the state file.
2. **Did the last run fail?** `lastRun` in the state file holds `at`, `ok` and `error`.

   ```bash
   # READ-ONLY
   jq '{lastRun, lastSuccessAt, scannedThroughLedger, gaps}' <state-file>
   ```

3. **Is an absent deposit just closed?** Look the id up in veri-fill or the settler before restoring. An
   absent entry is never proof there was no deposit.

## Remediate

Pick one. Every mutating option below signs and pays fees.

### Option 1 — run the keeper now

**When:** `ttl-below-threshold`, `keeper-stale`, `keeper-never-succeeded`, or an archived tracked entry.

```bash
# READ-ONLY
pnpm run keeper run --network <network> --rpc-url <rpc-url> --state <state-file> --dry-run --signer-address <G...>
```

The dry run prints every transaction and its `minResourceFee`, submits nothing and writes nothing.

**Human-only:** signs with the keeper key.

```bash
# MUTATES: extends tracked entries, code, instances and balances on <network>; writes <state-file> and the deployments file
pnpm run keeper run --network <network> --rpc-url <rpc-url> --state <state-file> <signer>
```

Archived entries in a batch are restored by the runner before the extension (it follows the simulation's
restore preamble). **Verify:** the `check` again exits 0 and `min_remaining_ledgers` is near 3,110,399.
**Rollback:** none needed; a TTL extension changes no contract state.

### Option 2 — restore named entries

**When:** an id is archived but not tracked, or a release or refund is blocked on one deposit.

**Human-only:** signs with the keeper key.

```bash
# MUTATES: RestoreFootprint then ExtendFootprintTtl on the named entries on <network>
pnpm run keeper restore --network <network> --rpc-url <rpc-url> --state <state-file> --deposit <deposit-id> --marker <marker> <signer>
```

Repeat `--deposit` and `--marker` as needed; at least one is required. Add `--dry-run --signer-address <G...>`
first to see the fee. **Verify:** the blocked release or refund simulates without a restore preamble.
**Rollback:** none needed.

### Option 3 — close a discovery gap

**When:** `discovery-gap`. Ids made in the gap are not tracked and will archive unseen.

Build `<ids-file>` as `{"deposits": ["<deposit-id>", ...], "markers": [{"quoteHash": "...", "to": "G...",
"token": "C...", "amount": "..."}]}` from veri-fill's or the settler's records for those ledgers.

```bash
# MUTATES: <state-file> only (no network call)
pnpm run keeper import --network <network> --state <state-file> --ids-file <ids-file> --clear-gaps
```

Then Option 1. **Verify:** `check` shows no `discovery-gap` and the imported ids as tracked.
**Rollback:** restore the state file from its previous copy.

## Do not

- Do not read `entry-absent` as "no deposit"; an archived entry can read as absent.
- Do not sign a mainnet run with an environment secret; the keeper refuses it, as `deploy.ts` does.
- Do not redeploy to "fix" an archived entry: a new deployment does not carry the old deposits.
- Do not delete or hand-edit `gaps` without importing the ids from that range.

## Fee budget

The keeper's account pays rent for every extension. Size it from a dry run's `minResourceFee` lines times the
runs per period. The amount to fund and who tops it up are not decided (CORE-5303).

## History

| Date | Ticket | What |
| --- | --- | --- |
| — | CORE-5303 | Written with the keeper; not fired yet and not walked through on testnet. |
