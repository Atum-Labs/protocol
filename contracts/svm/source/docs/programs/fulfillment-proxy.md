# Fulfillment Proxy

Token transfers with deadline enforcement and a per-quote marker.

**Program ID:** `679cgQsBfvGLbeJutpRmJvEZtx5pWsXxwN6cGJggMjSx`

## Protocol Configuration

### initialize_protocol

Creates the global `ProtocolConfig` PDA. Only callable by program upgrade authority.

| Parameter                     | Type     | Description          |
| ----------------------------- | -------- | -------------------- |
| `default_admin`               | `Pubkey` | Admin role key       |
| `pauser`                      | `Pubkey` | Pause authority      |
| `default_admin_delay_seconds` | `u32`    | Admin transfer delay |

| Account           | Type    | Mut | Description                                         |
| ----------------- | ------- | --- | --------------------------------------------------- |
| `protocol_config` | PDA     | Yes | Created config account                              |
| `authority`       | Signer  | Yes | Program upgrade authority (pays for rent)           |
| `program`         | Program |     | Fulfillment proxy program (executable validation)   |
| `program_data`    | Account |     | Program data account (upgrade authority validation) |
| `system_program`  | Program |     | System program                                      |

### pause / unpause

Pauses or resumes fulfillment operations. Only callable by pauser role.

| Account           | Type   | Mut | Description                         |
| ----------------- | ------ | --- | ----------------------------------- |
| `protocol_config` | PDA    | Yes | Protocol config                     |
| `pauser`          | Signer |     | Must match `protocol_config.pauser` |

### set_pauser

Updates the pauser role key. Only callable by default_admin.

| Parameter    | Type     | Description      |
| ------------ | -------- | ---------------- |
| `new_pauser` | `Pubkey` | New role address |

| Account           | Type   | Mut | Description                                |
| ----------------- | ------ | --- | ------------------------------------------ |
| `protocol_config` | PDA    | Yes | Protocol config                            |
| `default_admin`   | Signer |     | Must match `protocol_config.default_admin` |

### begin_default_admin_transfer

Initiates two-step admin transfer with configurable delay.

| Parameter   | Type     | Description           |
| ----------- | -------- | --------------------- |
| `new_admin` | `Pubkey` | Pending admin address |

| Account           | Type   | Mut | Description     |
| ----------------- | ------ | --- | --------------- |
| `protocol_config` | PDA    | Yes | Protocol config |
| `default_admin`   | Signer |     | Current admin   |

### accept_default_admin_transfer

Completes admin transfer after delay. Only callable by pending admin.

| Account           | Type   | Mut | Description                                        |
| ----------------- | ------ | --- | -------------------------------------------------- |
| `protocol_config` | PDA    | Yes | Protocol config                                    |
| `pending_admin`   | Signer |     | Must match `protocol_config.pending_default_admin` |

### set_default_admin_delay_seconds

Updates the delay for admin transfers. Only callable by default_admin.

| Parameter           | Type  | Description          |
| ------------------- | ----- | -------------------- |
| `new_delay_seconds` | `u32` | New delay in seconds |

| Account           | Type   | Mut | Description                                |
| ----------------- | ------ | --- | ------------------------------------------ |
| `protocol_config` | PDA    | Yes | Protocol config                            |
| `default_admin`   | Signer |     | Must match `protocol_config.default_admin` |

## ProtocolConfig

Global protocol configuration PDA.

**PDA Seeds:** `[b"protocol_config"]`

| Field                                 | Type            | Description             |
| ------------------------------------- | --------------- | ----------------------- |
| default_admin                         | Pubkey          | Full role management    |
| pauser                                | Pubkey          | Pause/unpause authority |
| paused                                | bool            | Protocol pause state    |
| default_admin_delay_seconds           | u32             | Admin transfer delay    |
| pending_default_admin                 | Option\<Pubkey> | Pending new admin       |
| pending_default_admin_accept_after_ts | Option\<i64>    | Accept timestamp        |

## fulfill

Transfers tokens from settler to recipient. No replay protection. The recipient must be credited
exactly `amount`, or the call fails with `NonExactTransfer` (a Token-2022 transfer fee would credit
less while the event reports `amount`). For a mint with a transfer hook program, the hook's
validation account, its extra accounts and the hook program go in `remaining_accounts`.

**Parameters:**

| Parameter    | Type       | Description                                 |
| ------------ | ---------- | ------------------------------------------- |
| `quote_hash` | `[u8; 32]` | Offchain quote hash identifying the payment |
| `amount`     | `u64`      | Token amount (must be > 0)                  |

**Accounts:**

| Account                    | Type                      | Description                                     |
| -------------------------- | ------------------------- | ----------------------------------------------- |
| `protocol_config`          | `Account<ProtocolConfig>` | Pause gating (must be unpaused)                 |
| `settler`                  | `Signer`                  | Transfer authority (can be PDA)                 |
| `payer`                    | `Signer`, mut             | Pays for fees and account init                  |
| `from_ata`                 | `InterfaceAccount<Token>` | Settler's token account, mut                    |
| `to_ata`                   | `InterfaceAccount<Token>` | Recipient's token account, mut (init_if_needed) |
| `to`                       | `UncheckedAccount`        | Recipient address                               |
| `mint`                     | `InterfaceAccount<Mint>`  | Token mint                                      |
| `token_program`            | `Interface<Token>`        | SPL Token or Token-2022                         |
| `associated_token_program` | `Program`                 | Associated Token program                        |
| `system_program`           | `Program`                 | System program                                  |

## strict_fulfill_v2

Same transfer as `fulfill`, with a per-(quote, settler) idempotency marker and the authorization time
window. The exact-credit check and the transfer hook `remaining_accounts` apply the same way, and a
failed check also rolls back the marker.

It replaces `strict_fulfill`, which took a `nonce` and a `replay_bucket` account. `strict_fulfill`
is gone from the program, so a call built for the old layout fails instead of being read as this
one: the argument bytes and the account list both differ.

**Parameters:**

| Parameter    | Type       | Description                                             |
| ------------ | ---------- | ------------------------------------------------------- |
| `quote_hash` | `[u8; 32]` | Offchain quote hash identifying the payment             |
| `issued_at`  | `u64`      | Start of the time window                                |
| `amount`     | `u64`      | Token amount (must be > 0)                              |
| `deadline`   | `u64`      | Must satisfy `issued_at <= deadline <= issued_at + 128` |

**Accounts:**

| Account                    | Type                      | Description                                     |
| -------------------------- | ------------------------- | ----------------------------------------------- |
| `protocol_config`          | `Account<ProtocolConfig>` | Pause gating (must be unpaused)                 |
| `settler`                  | `Signer`                  | Transfer authority (can be PDA)                 |
| `payer`                    | `Signer`, mut             | Pays for fees and account init                  |
| `strict_fulfillment`       | `Account<StrictFulfillment>` | Per-(quote, settler) idempotency marker, seeds `["strict_fulfilled", quote_hash, settler]` (init_if_needed) |
| `from_ata`                 | `InterfaceAccount<Token>` | Settler's token account, mut                    |
| `to_ata`                   | `InterfaceAccount<Token>` | Recipient's token account, mut (init_if_needed) |
| `to`                       | `UncheckedAccount`        | Recipient address                               |
| `mint`                     | `InterfaceAccount<Mint>`  | Token mint                                      |
| `token_program`            | `Interface<Token>`        | SPL Token or Token-2022                         |
| `associated_token_program` | `Program`                 | Associated Token program                        |
| `system_program`           | `Program`                 | System program                                  |
| `legacy_strict_fulfillment` | `UncheckedAccount`       | Read-only. The marker address from before the settler joined the seeds, `["strict_fulfilled", quote_hash]`; must be empty |

## Idempotency & Time Window

`strict_fulfill_v2` enforces **one fulfillment per quote and settler**: a `StrictFulfillment` marker
PDA seeded by `quote_hash` and the `settler` is set on that settler's first strict fulfillment of
the quote, so a later strict fulfillment of the same quote by the same settler, at any `issued_at`,
reverts with `AlreadyFulfilled`. The marker is never closed.

The marker is per settler on purpose. The `quote_hash` is public before the destination fulfill,
so a marker seeded by `quote_hash` alone could be set first by any account, which would permanently
block the assigned settler. With the settler in the seeds, another account only marks its own slot.
The consequence is that a strict fulfillment is **not unique per quote**: two settlers that both
fulfill the same quote each pay from their own funds, and the escrow still releases a deposit once.
Do not rely on the marker as global evidence that a quote was fulfilled; match the fulfillment
event on the quote's terms. EVM and TVM still key their marker on `quote_hash` alone until their
own change lands.

The escrow releases only to the recipient the reserver named when it reserved the deposit
(`deposit.recipient`), so a second settler that also pays the quote is not released to. What the
global marker also did was stop one operator paying a quote twice from two keys, for example
across a key rotation mid-settlement; that guard is gone on Solana. CORE-2515 records the decision,
agreed with Gene, to move all three chains to per-settler markers, and its confirmation that
Veri-Fill does not depend on global uniqueness is still open.

### Quotes paid under the previous build

Before this change the marker was seeded by `quote_hash` alone, and every quote paid since has a
set marker at `["strict_fulfilled", quote_hash]`. The new build never reads or writes that address
for its own marker, so without a check a settler that lost track of a payment made before the
upgrade could re-plan it and pay it twice. `strict_fulfill_v2` therefore takes that
address as a read-only account and refuses the quote with `AlreadyFulfilled` unless the account is
empty. Nothing creates an account there any more, so it is empty for every new quote, and
prefunding it does not change that: only a program-owned account has data. The legacy check can
be dropped in a later upgrade. The old markers' rent (about 0.46 SOL on mainnet) stays locked, as
the program has no instruction to close them.

This check covers the address the program runs at. Solana derives both marker addresses from the
program id, so a proxy deployed at a new address sees empty markers for a quote paid on the old
proxy and would accept it again. The same holds the other way: a quote paid through
`strict_fulfill_v2` at the new address leaves its marker under the new program id, which the old
proxy's `strict_fulfill` never reads, so the old proxy would accept it again too. This program does
not close either gap. Closing the first would take a further read-only account derived under the old
program's id, which this change does not add; the second cannot be closed from this program at all,
because the old build is already deployed. Until then the settler must pin each payment to one proxy
and keep its retries on it (CORE-4289).

### No replay bucket

`strict_fulfill` used to also keep a `ReplayBucket` per settler and nonce. `strict_fulfill_v2` does
not. The bucket added nothing the marker does not already give: the marker is permanent and per
`(quote_hash, settler)`, the settler signs the transaction, the bucket was keyed per settler as
well, and the runtime refuses a resent transaction. The one thing the bucket added was refusing a
reused nonce across two different quotes from one settler, which is a constraint on the settler's
own numbering, not a protection. Each new bucket cost about 0.0014 SOL of rent that was never reclaimed.

What stays is the time window, from the shared `replay` crate's `check_time_window`
(`crates/replay/`), called through the wrapper in `utils/replay.rs` that maps `ReplayError` to
`ErrorCode`. It is the same set of checks, in the same order and with the same errors, that
`check_replay` runs before it reads a bitmap. The escrow's `deposit` still uses the bitmap: a
deposit's account is closed on release or refund, so it cannot remember that an authorization was
used. Buckets the previous build created stay on chain, unused.

`StrictFulfilled` keeps its layout. `nonce` is 0 in it, because the instruction takes none, so
decoders that read the event need no second layout.

## strict_fulfill_v2 Guard Order

| Step | Check                                               | Error on failure                   |
| ---- | --------------------------------------------------- | ---------------------------------- |
| 1    | Settler on the allowlist, when enforcement is on    | `UnauthorizedSettler`              |
| 2    | `amount > 0`                                        | `AmountCannotBeZero`               |
| 3    | `quote_hash != 0`                                   | `QuoteHashCannotBeEmpty`           |
| 4    | The legacy marker account is empty                  | `AlreadyFulfilled`                 |
| 5    | This settler's marker is not set; set it            | `AlreadyFulfilled`                 |
| 6    | `now <= deadline`                                   | `DeadlineExpired`                  |
| 7    | `deadline >= issued_at`                             | `InconsistentTimestamps`           |
| 8    | `now >= issued_at`                                  | `FutureTransaction`                |
| 9    | `now <= issued_at + 128`                            | `ExpiredTransaction`               |
| 10   | `deadline <= issued_at + 128`                       | `DeadlineTooFarInFuture`           |
| 11   | Transfer tokens, check the exact credit             | `NonExactTransfer`; emits `StrictFulfilled` on success |

## Error Codes

Written from the committed IDL by `pnpm run gen:error-tables` in
`contracts/svm/bindings/typescript/escrow-encoding`, and checked in CI.

<!-- BEGIN GENERATED ERROR TABLE -->

| Code | Name | Message |
| --- | --- | --- |
| `6000` | `Unauthorized` | Caller is not authorized for this operation |
| `6001` | `AlreadyInitialized` | Protocol already initialized |
| `6002` | `ProtocolPaused` | Protocol is paused |
| `6003` | `AdminTransferNotReady` | Admin transfer not ready - delay not elapsed |
| `6004` | `DeadlineExpired` | The authorization deadline has passed |
| `6005` | `DeadlineTooFarInFuture` | The authorization deadline is beyond the replay window |
| `6006` | `FutureTransaction` | The authorization is stamped in the future |
| `6007` | `ExpiredTransaction` | The authorization is older than the replay window, so nonce reuse can no longer be detected |
| `6008` | `InvalidSlot` | The nonce maps to a slot outside the replay bitmap |
| `6009` | `InvalidData` | Reserved, not raised |
| `6010` | `AlreadyFulfilled` | This quote has already been strictly fulfilled |
| `6011` | `CapacityExceeded` | Reserved, not raised |
| `6012` | `UnauthorizedSettler` | Settler is not authorized to strictly fulfill |
| `6013` | `QuoteHashCannotBeEmpty` | Quote hash must not be empty |
| `6014` | `AmountCannotBeZero` | The fulfillment amount must be greater than zero |
| `6015` | `InconsistentTimestamps` | The authorization's deadline is before its issued_at, or its replay horizon overflows |
| `6016` | `AuthorizedSettlerListFull` | The authorized settler list is full |
| `6017` | `TimestampOverflow` | A timestamp calculation overflowed |
| `6018` | `NonExactTransfer` | Recipient did not receive the exact fulfillment amount |

<!-- END GENERATED ERROR TABLE -->

### One code, several conditions

`AlreadyFulfilled` is raised two ways, and both mean the quote is paid by this settler or under the
previous build: this settler's strict-fulfillment marker is set, or the legacy marker for the quote
is set. Read this settler's marker account for the quote and the legacy marker account to tell
them apart.

`strict_fulfill_v2` has no replay bucket, so no nonce can raise it. `InvalidSlot` is declared and
raised by nothing. Both stay declared, and `DuplicateTransaction` still maps onto `AlreadyFulfilled`
in `utils/replay.rs`, so the codes after them do not move.

`InvalidData` and `CapacityExceeded` are reserved and raised by nothing. Their conditions moved to
`AmountCannotBeZero`, `InconsistentTimestamps`, `AuthorizedSettlerListFull` and `TimestampOverflow`.
They stay declared so the codes after them do not move.

## Events

### Fulfilled (`fulfill` only)

| Field        | Type       |
| ------------ | ---------- |
| `quote_hash` | `[u8; 32]` |
| `to`         | `Pubkey`   |
| `token`      | `Pubkey`   |
| `amount`     | `u64`      |

### StrictFulfilled (`strict_fulfill_v2` only; `strict_fulfill` emitted it too)

| Field        | Type       |
| ------------ | ---------- |
| `quote_hash` | `[u8; 32]` |
| `to`         | `Pubkey`   |
| `token`      | `Pubkey`   |
| `amount`     | `u64`      |
| `nonce`      | `u64`      |
| `issued_at`  | `u64`      |
| `deadline`   | `u64`      |

`nonce` is always 0 from `strict_fulfill_v2`. It carried the caller's nonce from `strict_fulfill`.

For the escrow's replay algorithm, see [Replay Protection](../architecture/replay-protection.md).
