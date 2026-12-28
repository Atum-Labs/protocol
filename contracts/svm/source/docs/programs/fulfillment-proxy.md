# Fulfillment Proxy

Token transfers with deadline enforcement and a per-quote marker.

**Program ID:** Use the proxy address for the target deployment. During the v2 cutover, the predecessor and successor run at separate addresses.

## Protocol Configuration

### initialize_protocol

Creates the global `ProtocolConfig` PDA. Only callable by program upgrade authority.

| Parameter                     | Type     | Description          |
| ----------------------------- | -------- | -------------------- |
| `default_admin`               | `Pubkey` | Admin role key       |
| `pauser`                      | `Pubkey` | Pause authority      |
| `default_admin_delay_seconds` | `u32`    | Admin transfer delay |

| Account                     | Type    | Mut | Description                                         |
| --------------------------- | ------- | --- | --------------------------------------------------- |
| `protocol_config`           | PDA     | Yes | Created config account                              |
| `authority`                 | Signer  | Yes | Program upgrade authority. Pays the rent, so it must be a System account that holds SOL |
| `fulfillment_proxy_program` | Program |     | Fulfillment proxy program (executable validation)   |
| `program_data`              | Account |     | Program data account (upgrade authority validation) |
| `system_program`            | Program |     | System program                                      |
| `predecessor_proxy`         | Program |     | Previous proxy on this cluster, set once at initialization |
| `predecessor_config`        | PDA     |     | The previous proxy's `protocol_config`              |

An unset role fails with `RoleAccountNotSet`, here and in every role setter. The predecessor must be
another executable program that owns an initialized proxy config, or the call fails with
`InvalidPredecessorProxy`.

### pause

Pauses fulfillment operations. Callable by the pauser or default_admin.

| Account           | Type   | Mut | Description                                                            |
| ----------------- | ------ | --- | ---------------------------------------------------------------------- |
| `protocol_config` | PDA    | Yes | Protocol config                                                        |
| `pauser`          | Signer |     | Must match `protocol_config.pauser` or `protocol_config.default_admin` |

### unpause

Resumes fulfillment operations. Only callable by default_admin. The pauser cannot unpause.

| Account           | Type   | Mut | Description                                |
| ----------------- | ------ | --- | ------------------------------------------ |
| `protocol_config` | PDA    | Yes | Protocol config                            |
| `default_admin`   | Signer |     | Must match `protocol_config.default_admin` |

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

Completes admin transfer after delay. Only callable by pending admin. Fails with
`AdminTransferNotReady` before the accept time and with `AdminTransferExpired` more than 7 days after it.

| Account           | Type   | Mut | Description                                        |
| ----------------- | ------ | --- | -------------------------------------------------- |
| `protocol_config` | PDA    | Yes | Protocol config                                    |
| `pending_admin`   | Signer |     | Must match `protocol_config.pending_default_admin` |

### cancel_default_admin_transfer

Drops the pending nomination and emits `DefaultAdminTransferCanceled`. Only callable by default_admin.
Fails with `NoPendingAdminTransfer` when nothing is pending.

| Account           | Type   | Mut | Description                                |
| ----------------- | ------ | --- | ------------------------------------------ |
| `protocol_config` | PDA    | Yes | Protocol config                            |
| `default_admin`   | Signer |     | Must match `protocol_config.default_admin` |

### set_default_admin_delay_seconds

Updates the delay for admin transfers. Only callable by default_admin. Raising it also drops a pending
nomination and emits `DefaultAdminTransferCanceled`. The deploy script sets 86400 (one day).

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

| Field                                 | Type            | Description               |
| ------------------------------------- | --------------- | ------------------------- |
| default_admin                         | Pubkey          | Full role management      |
| pauser                                | Pubkey          | Can pause, cannot unpause |
| paused                                | bool            | Protocol pause state      |
| default_admin_delay_seconds           | u32             | Admin transfer delay      |
| pending_default_admin                 | Option\<Pubkey> | Pending new admin         |
| pending_default_admin_accept_after_ts | Option\<i64>    | Accept timestamp          |

## fulfill

Transfers tokens from settler to recipient. No replay protection. The recipient must be credited
exactly `amount`, or the call fails with `NonExactTransfer` (a Token-2022 transfer fee would credit
less while the event reports `amount`). For a mint with a transfer hook program, the hook's
validation account, its extra accounts and the hook program go in `remaining_accounts`.

**Parameters:**

| Parameter    | Type       | Description                                 |
| ------------ | ---------- | ------------------------------------------- |
| `quote_hash` | `[u8; 32]` | Offchain quote hash (non-zero)              |
| `amount`     | `u64`      | Token amount (must be > 0)                  |

`to` must be a wallet. The default key, this program or the escrow, an account of either, a
token account or a mint fails with `InvalidRecipient`. `strict_fulfill_v2` applies the same check.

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
| `legacy_strict_fulfillment` | `UncheckedAccount` | Read-only quote-only marker derived under `protocol_config.predecessor_proxy` |
| `predecessor_strict_fulfillment` | `UncheckedAccount` | Read-only quote-and-settler marker derived under `protocol_config.predecessor_proxy` |

## Idempotency & Time Window

`strict_fulfill_v2` enforces **one fulfillment per quote and settler**: a `StrictFulfillment` marker
PDA seeded by `quote_hash` and the `settler` is set on that settler's first strict fulfillment of
the quote, so a later strict fulfillment of the same quote by the same settler, at any `issued_at`,
reverts with `AlreadyFulfilled`. The marker is never closed.

The marker is per settler on purpose. The `quote_hash` is public before the destination fulfill,
so a marker seeded by `quote_hash` alone could be set first by any account, which would permanently
block the assigned settler. On v2 itself, another signer can only write its own slot. The
predecessor's quote-only layout still permits a signer on its roster to write a marker shared by
all v2 settlers. The rollout restricts that roster and keeps each signer on the assigned proxy.
Strict fulfillment on v2 is **not unique per quote**: the escrow still releases a deposit once.
Do not rely on the marker as global evidence that a quote was fulfilled; match the fulfillment
event on the quote's terms. EVM and TVM still key their marker on `quote_hash` alone until their
own change lands.

The escrow releases only to the recipient the reserver named when it reserved the deposit
(`deposit.recipient`), so a second settler that also pays the quote is not released to. What the
global marker also did was stop one operator paying a quote twice from two keys, for example
across a key rotation mid-settlement; that guard is gone on Solana. CORE-2515 records the decision,
agreed with Gene, to move all three chains to per-settler markers, and its confirmation that
Veri-Fill does not depend on global uniqueness is still open.

### Quotes paid by the predecessor deployment

Deploy v2 at a fresh program address and initialize its config with the preceding proxy for the
cluster. The upgrade authority sets that address once. Builders derive two read-only accounts under
that predecessor program ID using `["strict_fulfilled", quote_hash]` and
`["strict_fulfilled", quote_hash, settler]`. The program constrains both addresses to those seeds.
A predecessor-owned marker with data in either layout makes v2 return `AlreadyFulfilled` before
transferring any tokens. Only predecessor-owned accounts with data count as markers.

The predecessor still serves its assigned payments during the cutover. Its deployed instruction
does not read the successor's marker, so assign each payment to exactly one proxy and preserve
that assignment across retries and rollback (CORE-4289). Veri-Fill must recognize both deployments
before v2 receives traffic (CORE-4290). Keep the predecessor allowlist enforced and assign only
new quotes to v2 after verifying the old signer roster. See [Before assigning v2 traffic](../../../deploy/README.md#before-assigning-v2-traffic).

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

`nonce` is 0 in `StrictFulfilled`, because the instruction takes none. `settler` comes last, so a
decoder that ignores trailing bytes reads this event and the v4 proxy's with one layout.

## strict_fulfill_v2 Guard Order

| Step | Check                                               | Error on failure                   |
| ---- | --------------------------------------------------- | ---------------------------------- |
| 1    | Settler on the allowlist, when enforcement is on    | `UnauthorizedSettler`              |
| 2    | `amount > 0`                                        | `AmountCannotBeZero`               |
| 3    | `quote_hash != 0`                                   | `QuoteHashCannotBeEmpty`           |
| 4    | `to` is a wallet that can spend the payment         | `InvalidRecipient`                 |
| 5    | Neither predecessor marker is owned and initialized | `AlreadyFulfilled`                 |
| 6    | This settler's marker is not set; set it            | `AlreadyFulfilled`                 |
| 7    | `now <= deadline`                                   | `DeadlineExpired`                  |
| 8    | `deadline >= issued_at`                             | `InconsistentTimestamps`           |
| 9    | `now >= issued_at`                                  | `FutureTransaction`                |
| 10   | `now <= issued_at + 128`                            | `ExpiredTransaction`               |
| 11   | `deadline <= issued_at + 128`                       | `DeadlineTooFarInFuture`           |
| 12   | Transfer tokens, check the exact credit             | `NonExactTransfer`; emits `StrictFulfilled` on success |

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
| `6019` | `InvalidPredecessorProxy` | The predecessor must be another program with an initialized proxy config |
| `6020` | `AdminTransferExpired` | Admin transfer expired - nominate the admin again |
| `6021` | `NoPendingAdminTransfer` | No admin transfer is pending |
| `6022` | `RoleAccountNotSet` | A required role or settler key was left unset |
| `6023` | `AuthorizedSettlerListEmpty` | Add a settler before enforcing the settler allowlist |
| `6024` | `InvalidRecipient` | The recipient must be a wallet, not a program account, token account or mint |

<!-- END GENERATED ERROR TABLE -->

### One code, several conditions

`AlreadyFulfilled` is raised two ways, and both mean the quote is paid by this settler or under the
predecessor: check the current settler-scoped marker and the two read-only markers under
`predecessor_proxy`. Check the quote-only and settler-scoped predecessor addresses.

`strict_fulfill_v2` has no replay bucket, so no nonce can raise it. `InvalidSlot` is declared and
raised by nothing. Both stay declared, and `DuplicateTransaction` still maps onto `AlreadyFulfilled`
in `utils/replay.rs`, so the codes after them do not move.

`InvalidData` and `CapacityExceeded` are reserved and raised by nothing. Their conditions moved to
`AmountCannotBeZero`, `InconsistentTimestamps`, `AuthorizedSettlerListFull` and `TimestampOverflow`.
They stay declared so the codes after them do not move.

## Events

Every event is emitted with Anchor's `emit_cpi!`: the program calls itself and the event is that inner
instruction's data, the tag `e445a52e51cb9a1d`, then the event discriminator and its Borsh body.
Nothing is written to the program log, which the runtime cuts at 10,000 bytes. A reader must match the
inner instruction's program id and skip failed transactions. Every instruction that emits an event
takes two more accounts at the end of its declared list, before any transfer hook accounts:
`event_authority` (PDA `[b"__event_authority"]`) and `program` (this program's id).

### ProtocolInitialized

| Field                         | Type     |
| ----------------------------- | -------- |
| `default_admin`               | `Pubkey` |
| `pauser`                      | `Pubkey` |
| `default_admin_delay_seconds` | `u32`    |
| `predecessor_proxy`           | `Pubkey` |

### Fulfilled (`fulfill` only)

| Field        | Type       |
| ------------ | ---------- |
| `quote_hash` | `[u8; 32]` |
| `to`         | `Pubkey`   |
| `token`      | `Pubkey`   |
| `amount`     | `u64`      |
| `settler`    | `Pubkey`   |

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
| `settler`    | `Pubkey`   |

`nonce` is always 0 from `strict_fulfill_v2`. It carried the caller's nonce from `strict_fulfill`.

For the escrow's replay algorithm, see [Replay Protection](../architecture/replay-protection.md).
