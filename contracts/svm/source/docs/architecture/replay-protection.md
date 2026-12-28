# Replay Protection

Bitmap-based replay protection for escrow deposits. Uses compact nonce-derived coordinates to
minimize storage while supporting high throughput. The fulfillment proxy's `strict_fulfill_v2` does
not use a bitmap: a permanent per-(quote, settler) marker refuses a repeat, and only the time
window below applies to it (see [Fulfillment Proxy](../programs/fulfillment-proxy.md)).

## Shared Crate: `crates/replay/`

The escrow uses the `replay` workspace crate's algorithm, and the fulfillment proxy uses its time
checks. The crate
is a pure Rust library (no Anchor dependency) exporting:

| Export                          | Description                                        |
| ------------------------------- | -------------------------------------------------- |
| `check_replay(bitmaps, ...)`    | Core atomic check-and-mark algorithm               |
| `check_time_window(...)`        | The time checks of `check_replay`, with no bitmap  |
| `is_used(bitmaps, ...)`         | Read-only slot check                               |
| `ReplayError`                   | Plain Rust error enum (not Anchor `#[error_code]`) |
| `derive_replay_bucket_selector` | Nonce bytes [4..8] extractor                       |
| `decode_replay_slot`            | Slot validator (`< 235`)                           |
| `REPLAY_HORIZON_SECS`           | 128                                                |
| `REPLAY_SLICE_SECS`             | 256                                                |
| `REPLAY_SLOTS`                  | 235                                                |

Each program wraps the crate with a `map_err` to convert `ReplayError` → its own `ErrorCode`.
The fulfillment proxy maps `DuplicateTransaction` → `AlreadyFulfilled` for semantic clarity, though
its `strict_fulfill_v2` never raises it.

**File paths:**

- Algorithm: `crates/replay/src/check.rs`
- Error enum: `crates/replay/src/errors.rs`
- Escrow wrapper: `programs/escrow/src/utils/replay.rs`
- Fulfillment proxy wrapper: `programs/fulfillment_proxy/src/utils/replay.rs`

## Constants

| Constant              | Value | Description                |
| --------------------- | ----- | -------------------------- |
| `REPLAY_HORIZON_SECS` | 128   | Validity window in seconds |
| `REPLAY_SLICE_SECS`   | 256   | Length of one time slice, at least twice the validity window |
| `REPLAY_SLOTS`        | 235   | Usable slots per bitmap    |

## Nonce Structure (64-bit)

| Bits  | Purpose         | Description                                 |
| ----- | --------------- | ------------------------------------------- |
| 0-7   | Slot            | `slot = nonce & 0xFF`, must be `< 235`      |
| 32-63 | Bucket selector | Upper 4 bytes derive the escrow's `ReplayBucket` PDA |
| 8-31  | Free            | Available for client-side semantics         |

## Bucket Derivation

```
Escrow: [b"replay", authority, nonce[4..8]]
```

The seeds hold the depositor and not the delegate signer or the mint. All delegate signers of one
depositor therefore share the same slots across all mints. Once a deposit has used a bucket and slot,
any other deposit from that depositor with the same bucket and slot fails with `DuplicateTransaction`
until the slot is reusable, 256 to 512 seconds later (see "Reuse and capacity"). Sign again with a new
nonce. Signers of the same depositor can avoid this by using separate buckets.

The fulfillment proxy has no bucket. `strict_fulfill_v2` keeps a permanent per-(quote, settler)
marker instead; see [Fulfillment Proxy](../programs/fulfillment-proxy.md).

## Bitmap Structure

```rust
#[account]
pub struct ReplayBucket {
    pub bitmaps: [[u64; 4]; 2],  // 8 (discriminator) + 64 = 72 bytes
}
```

Each 256-bit bitmap layout:

| Location           | Purpose                     |
| ------------------ | --------------------------- |
| Bits 0-234         | Replay flags (usable slots) |
| Word 3, bits 43-62 | 20-bit epoch                |
| Word 3, bit 63     | Sentinel (init marker)      |

## Time Slicing

| Calculation | Formula                      | Purpose                       |
| ----------- | ---------------------------- | ----------------------------- |
| Parity      | `(issued_at >> 8) & 1`       | Selects bitmap (0 or 1)       |
| Epoch       | `(issued_at >> 8) & 0xFFFFF` | 20-bit epoch for age tracking |

## Algorithm: check_replay

1. **Deadline/temporal validation**: Reject if `now > deadline`, `deadline < issued_at`,
   `now < issued_at` (FutureTransaction), or `now > issued_at + 128` (ExpiredTransaction)
2. **Slot selection**: `slot = nonce & 0xFF`; reject if `slot >= 235` (InvalidSlot)
3. **Parity/epoch**: Compute from `issued_at`; select appropriate bitmap
4. **Adjacent-slice test**: Reject (DuplicateTransaction) if the slot is set in the other bitmap and
   that bitmap's epoch is the slice just before or just after this one (see below)
5. **Epoch handling**: Wipe bitmap if uninitialized or epoch diff >= 2
6. **Replay test**: Map slot to `(word_idx, bit_idx)`; reject if bit set (DuplicateTransaction); set
   bit

### Adjacent slices

An authorization is valid for up to 128 seconds after `issued_at`, so one issued in a slice can
still be live when another is issued in the next slice. Each slice has its own parity bitmap, so
the same nonce used in two adjacent slices would pass the own-bitmap test twice. Step 4 closes
that: a nonce set in the slice before or after is a duplicate, in either submission order. A
rejected call changes no state.

### Why a slice is twice the validity window

A nonce has to stay recorded until every authorization signed while the first was still valid has
expired. If A is issued at `t` and B, with the same nonce, at any time up to `t + 128`, B can be
submitted until `t + 256`. So A's record has to last for two validity windows.

Two bitmaps hold two slices. With slices as short as the validity window, 128 seconds, that span
covers three slices, and an unrelated deposit in the third slice wipes the bitmap that holds A
while B is still valid. B would then be accepted. With 256-second slices, the span from A's issue
to B's last valid second always ends before the third slice starts, so the bitmap holding A is
never wiped while B could be submitted. `REPLAY_SLICE_SECS >= 2 * REPLAY_HORIZON_SECS` is checked
at compile time, and a randomized test in the crate asserts that no two overlapping authorizations
are both accepted for one slot.

Carrying the old bitmap's bits forward into the other bitmap before a wipe was considered and
rejected: in a bucket with traffic in every slice the carried bits are carried again at every
rotation, so they never clear and the bucket fills with slots that can never be reused.

### Reuse and capacity

A nonce can be used again once its earlier use is two or more slices away, which is 256 to 512
seconds. The bitmap records the slice of an earlier use, not its exact `issued_at` or deadline, so
a repeat in the next slice is refused even if the earlier authorization has already expired; a
client that rebuilds an authorization with the same nonce must wait until its `issued_at` is two
or more slices later.

This means a slot is reusable 256 to 512 seconds after its last use, not 128 to 256. An issuer
that hands out slots sequentially and wraps around gets 235 slots per 256 to 512 seconds per
bucket, and has to open more buckets to sustain more than about 0.9 authorizations a second.
For hash-derived nonces, two distinct requests from one depositor collide if they land on the same
bucket and slot within that window.

This does not make one logical request unique across rebuilt authorizations: a client that signs
a fresh authorization with the same nonce every two or more slices is accepted each time. That
needs a marker that outlives bitmap rotation, tracked separately.

### Upgrading from 128-second slices

Epochs stored in existing buckets are in 128-second units. After the upgrade the first write to
each bucket reads its stored epoch as stale and wipes it. An authorization that landed within its
128 seconds before the upgrade is then no longer remembered, so pause deposits and strict
fulfillments, wait at least 256 seconds for everything signed before the pause to expire, and then
upgrade.

## Error Conditions

| ReplayError              | Condition                    |
| ------------------------ | ---------------------------- |
| `DeadlineExpired`        | `now > deadline`             |
| `InconsistentTimestamps` | `deadline < issued_at`, or `issued_at + 128` overflows |
| `FutureTransaction`      | `now < issued_at`            |
| `ExpiredTransaction`     | `now > issued_at + 128`      |
| `DeadlineTooFarInFuture` | `deadline > issued_at + 128` |
| `InvalidSlot`            | `(nonce & 0xFF) >= 235`      |
| `DuplicateTransaction`   | Bit already set in bitmap    |

## Post-Deposit Protection

Escrow signatures are domain-separated using the on-chain values in `ProtocolConfig`:

`keccak(b"escrow", [signature_domain_version], cluster_id, program_id, action, payload...)`

Post-deposit signatures include the `deposit_hash` payload to bind them to a specific deposit
instance:

| Action  | Payload                                              |
| ------- | ---------------------------------------------------- |
| Reserve | `recipient, deposit_hash, quote_hash, source_amount` |
| Release | `deposit_hash, quote_hash, recipient, amount`        |
| Refund  | `deposit_hash, quote_hash`                           |

Upon settlement (`release` or `refund`), the `DepositInfo` and `escrow_ata` accounts are closed.

## Client Integration

### Nonce Generation (TypeScript)

```typescript
export function createValidNonce(): anchor.BN {
  const nonceBuffer = randomBytes(8);
  nonceBuffer[0] = nonceBuffer[0] % 235; // Ensure valid slot
  if (nonceBuffer[7] < 0x10) {
    nonceBuffer[7] = 0x10 + (nonceBuffer[7] % 0xf0);
  }
  return new anchor.BN(nonceBuffer, "le");
}
```

### Replay Bucket PDA (Escrow)

```typescript
const [replayBucket] = PublicKey.findProgramAddressSync(
  [
    Buffer.from("replay"),
    authority.toBuffer(),
    nonce.toBuffer("le", 8).slice(4),
  ],
  escrowProgramId
);
```

## Client Guidance

| Topic               | Requirement                                                             |
| ------------------- | ----------------------------------------------------------------------- |
| Slot constraint     | Ensure `slot < 235` (avoid `0xEB`..`0xFF` in lowest byte)               |
| Bucket distribution | Use upper nonce bytes (`nonce[4..8]`) to spread replay bucket usage     |
| Timing              | Set `issued_at` to signing time; land within `issued_at + 128`          |
| Deadline            | Must satisfy: `issued_at <= deadline <= issued_at + 128`                |
| Domain discovery    | Fetch `cluster_id` and `signature_domain_version` from `ProtocolConfig` |
| Ed25519 ordering    | Verification instruction must immediately precede program instruction   |

## Nonce Management Strategy

Nonces for `deposit` (escrow) are tracked externally by an **issuing server**. `strict_fulfill_v2`
(fulfillment proxy) takes no nonce. The on-chain programs do not assign or track nonce sequences — they only
validate uniqueness within the replay bitmap.

### Issuing Server Responsibilities

| Concern          | Strategy                                                                          |
| ---------------- | --------------------------------------------------------------------------------- |
| Nonce assignment | Increment slot sequentially per bucket per actor, skipping invalid slots (>= 235) |
| Bucket selection | Encode bucket selector in `nonce[4..8]`, from a bounded set                       |
| Capacity scaling | Dynamically open new buckets when throughput demands exceed 235 slots per 256-512s |
| Cost management  | Fewer buckets = fewer on-chain `ReplayBucket` accounts = lower rent costs         |
| Actor scoping    | Maintain separate nonce counters per authority                                    |

### Bucket Allocation

Each unique `nonce[4..8]` value maps to a distinct `ReplayBucket` PDA (72 bytes, about 0.0005 SOL of
rent as of December 2026). The `payer` of the first deposit in a bucket pays that rent. No instruction
closes a bucket, so the rent never comes back.

The Go and TypeScript nonce generators in `contracts/svm/bindings` pick a random bucket out of 256 for
every nonce, so a busy depositor ends up with up to 256 buckets, about 0.13 SOL of rent in total. They
hold 60,160 slots per 256-512s.

A client that generates its own nonces can choose another policy, for example fewer buckets to pay
less rent:

- **Low traffic**: Use a single bucket (e.g., `nonce[4..8] = [0,0,0,0]`) — 235 slots per 256-512s
- **Medium traffic**: Open 2-4 buckets — up to 940 slots per 256-512s
- **High traffic**: Dynamically assign new bucket selectors as needed

When a bucket's slots are exhausted within a window, the server issues nonces for the next bucket.
A bitmap is wiped by the first later deposit that maps to it 2 or more slices on. The account itself stays
on chain.

## Security Summary

### Escrow Deposits

| Threat                 | Mitigation               |
| ---------------------- | ------------------------ |
| Replay within window   | Bitmap bit check         |
| Replay after window    | Temporal expiry check    |
| Cross-authority replay | Authority-scoped buckets |

### Fulfillment Proxy (`strict_fulfill_v2`)

| Threat                         | Mitigation                                                          |
| ------------------------------ | ------------------------------------------------------------------- |
| Same settler, same quote again | Permanent marker `["strict_fulfilled", quote_hash, settler]`        |
| Resent transaction             | Refused by the runtime; the settler signs                           |
| Future/stale/off-window tx     | Temporal guards + horizon checks (`check_time_window`)              |
| Different settlers             | Intentionally allowed (redundancy)                                  |

## Storage Costs

| Program           | Size     | Notes                              |
| ----------------- | -------- | ---------------------------------- |
| Escrow            | 72 bytes | One PDA per authority/bucket combo, never closed |
| Fulfillment Proxy | none     | `strict_fulfill_v2` creates no replay account; buckets from `strict_fulfill` stay on chain, unused |

## Test Coverage

See `tests/08_replay_protection.ts` for escrow replay coverage, and
`tests/06_fulfillment_proxy.ts` (`6.5.*`) for strict fulfillment marker behavior, temporal guards,
per-settler isolation, and strict/non-strict event assertions.
