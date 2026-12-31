# Testing Guide

## Framework

| Component | Value                         |
| --------- | ----------------------------- |
| Framework | ts-mocha (Mocha + TypeScript) |
| Timeout   | 1,000,000ms                   |
| Runner    | `anchor test`                 |

## Test Files

| Suite                              | Description                        | Tests |
| ---------------------------------- | ---------------------------------- | ----- |
| `01_protocol_setup.ts`             | Protocol initialization            | 4     |
| `02_delegate_lifecycle.ts`         | Delegate create/revoke/renounce    | 18    |
| `03_deposit_lifecycle.ts`          | Deposit → reserve → release/refund | 11    |
| `04_post_deposit_flows.ts`         | Post-deposit state transitions     | 15    |
| `05_fulfillment_proxy_protocol.ts` | Fulfillment proxy protocol RBAC    | 10    |
| `06_fulfillment_proxy.ts`          | Fulfillment proxy integration      | 40    |
| `07_edge_cases.ts`                 | Edge case handling                 | 21    |
| `08_replay_protection.ts`          | Replay protection algorithm        | 11    |
| `09_pda_interactions.ts`           | PDA account interactions           | 9     |
| `10_protocol_fees.ts`              | Fee calculation + settlement       | 16    |
| `11_protocol_pause_rbac.ts`        | Pause + RBAC flows                 | 18    |
| `12_token2022_integration.ts`      | Token-2022 support                 | 30    |
| `13_signature_domain.ts`           | Signature-domain hardening         | 9     |
| `15_real_token_compat.ts`          | Real mainnet/devnet mints          | 35    |
| `16_signed_text_forms.ts`          | Signed text: bare, v1, v0 forms    | 11    |
| `18_event_cpi.ts`                  | Events as inner instructions       | 6     |
| `18_mint_config_script.ts`         | Allow a mint and set its fees      | 7     |
| `19_escrow_idl_check.ts`           | On-chain IDL check in admin script | 7     |
| `20_pda_init_check.ts`             | Admin scripts: pre-funded PDAs     | 4     |

## Running Tests

```bash
# Full suite
anchor test --validator legacy

# Skip build (faster)
anchor test --validator legacy --skip-build

# Specific file: edit Anchor.toml
[scripts]
test = "pnpm ts-mocha -p ./tsconfig.json -t 1000000 tests/**/06*.ts"
# Then: anchor test --validator legacy --skip-build
# Revert Anchor.toml when done

# Direct execution (without anchor test)
export ANCHOR_PROVIDER_URL=http://localhost:8899
export ANCHOR_WALLET=~/.config/solana/id.json
npx ts-mocha -p tsconfig.json -t 1000000 tests/08_replay_protection.ts
```

## Test Utilities (`tests/helpers.ts`)

| Function                              | Signature                                                                                                       | Description                                                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `createValidNonce`                    | `(): anchor.BN`                                                                                                 | Generates replay-safe nonce (slot < 235, bucket >= 0x10)             |
| `createStrictFulfillTimingArgs`       | `(options?: { issuedAt?: anchor.BN; ttlSecs?: number }): StrictFulfillTimingArgs`                                  | Builds strict timing args (`issuedAt`, `deadline`)                   |
| `createStrictFulfillArgs`             | `(paymentId: Uint8Array \| Buffer, amount: anchor.BN, timingArgs?: StrictFulfillTimingArgs): StrictFulfillArgs`  | Builds strict_fulfill_v2 method args in ABI order                    |
| `deriveReplayBucketSelectorFromNonce` | `(nonce: anchor.BN \| Uint8Array \| Buffer): Buffer`                                                            | Extracts selector bytes `nonce[4..8]`                                |
| `createMessage`                       | `(action: string, params: (Buffer \| Uint8Array)[], options?: EscrowMessageOptions): Promise<Buffer>`           | Creates escrow message hash using `ProtocolConfig` domain by default |
| `depositSigIx` / `reserveSigIx`       | `(signer: Keypair, hash: Buffer \| Uint8Array): TransactionInstruction`                                         | Ed25519 instruction over the escrow text for that label              |
| `releaseSigIx` / `refundSigIx`        | `(signer: Keypair, hash: Buffer \| Uint8Array): TransactionInstruction`                                         | Ed25519 instruction over the escrow text for that label              |
| `escrowSignedText`                    | `(label: string, hash: Buffer \| Uint8Array): Buffer`                                                           | `<label> <base64url-nopad(hash)>`                                    |
| `rawSigIx`                            | `(signer: Keypair, message: Buffer \| Uint8Array): TransactionInstruction`                                      | Ed25519 instruction over the message as given (negative tests)       |
| `createPaymentId`                     | `(): Buffer`                                                                                                    | Generates random 32-byte payment ID                                  |
| `ensureProtocolInitialized`           | `(program: Program<Escrow>, provider: AnchorProvider): Promise<PublicKey>`                                      | Initializes escrow protocol config (idempotent)                      |
| `ensureFulfillmentProxyInitialized`   | `(program: Program<FulfillmentProxy>, provider: AnchorProvider): Promise<PublicKey>`                            | Initializes fulfillment proxy protocol config (idempotent)           |
| `fetchEscrowProtocolConfig`           | `(protocolConfigAddress?: PublicKey)`                                                                           | Fetches escrow `ProtocolConfig` for client-side domain discovery     |
| `getProtocolConfigAddress`            | `(programId: PublicKey): PublicKey`                                                                             | Derives protocol config PDA                                          |
| `getMintFeeConfigAddress`             | `(mint: PublicKey): PublicKey`                                                                                  | Derives mint fee config PDA                                          |
| `buildTransferHookRemainingAccounts`  | `(extraAccountMetaList: PublicKey): AccountMeta[]`                                                              | Builds forwarded TransferHook remaining accounts                     |
| `findProgramEvent`                    | `(program, signature, eventName)`                                                                               | Decodes a named `emit_cpi!` event from a transaction                 |
| `computeExpectedFeeAtoms`             | `(amount: BN, config: MintFeeConfig): BN`                                                                       | Calculates expected fees for assertions                              |
| `setupToken2022MintAndFund`           | `(authority: Keypair, amount: BN): Promise<PublicKey>`                                                          | Creates Token-2022 mints for testing                                 |

### Role Keypairs

| Keypair            | Description                                 |
| ------------------ | ------------------------------------------- |
| `pauserKeypair`    | Keypair for pause tests, refused by unpause |
| `treasurerKeypair` | Keypair for fee settlement tests            |

## Test Coverage

### 1. Protocol Setup (4 tests)

| Test | Description                                                                                     |
| ---- | ----------------------------------------------------------------------------------------------- |
| 1.1  | Reject initialize_protocol by non-upgrade authority                                             |
| 1.1b | Reject unset roles, an unusable treasurer and an unknown cluster |
| 1.2  | Initialize ProtocolConfig with correct field values, `cluster_id`, and signature-domain version |
| 1.3  | Reject duplicate initialization (idempotency)                                                   |

### 2. Delegate Lifecycle (18 tests)

| Test    | Description                                                                                 |
| ------- | ------------------------------------------------------------------------------------------- |
| 2.1     | Create delegate with capacity, transfer size, expiration                                    |
| 2.2     | Authority revokes delegate (token::revoke + close)                                          |
| 2.3     | Delegate signer renounces (disable without close)                                           |
| 2.4     | Revoke clears SPL delegation                                                                |
| 2.4.b   | Reject revocation with non-canonical ATA                                                    |
| 2.5     | Reject duplicate delegate creation                                                          |
| 2.6     | Reject invalid delegate parameters (zero capacity, zero transfer size, transfer > capacity) |
| 2.7     | Reject non-authority revocation                                                             |
| 2.8     | Reject non-signer renouncement                                                              |
| 2.9     | Reject deposits to revoked delegate                                                         |
| 2.10    | Reject deposits to renounced (expired) delegate                                             |
| 2.11-12 | Pay-master flows for creation/revocation                                                    |
| 2.13    | Same signer across multiple mints                                                           |
| 2.14    | Revoke closes the record after the token account is closed (empty and prefunded address)    |
| 2.15    | Revoke leaves another delegate's approval in place                                          |
| 2.16    | Revoke closes the record after the token account is reassigned                              |

### 3. Deposit Lifecycle (11 tests)

| Test | Description                                            |
| ---- | ------------------------------------------------------ |
| 3.1  | Create deposit with signature verification             |
| 3.2  | Distinct payer for deposit                             |
| 3.3  | Atomic Deposit + Reserve + Release (ALT-compressed TX) |
| 3.4  | Reject deposit with expired delegate                   |
| 3.5  | Reject deposit with insufficient capacity              |
| 3.6  | Reject deposit exceeding max transfer size             |
| 3.7  | Reject deposit with invalid delegate signer            |
| 3.8  | Reject duplicate deposit (payment ID collision)        |
| 3.9  | Reject deposit with mismatched mint                    |
| 3.10 | Reject deposit with expired deadline                   |
| 3.11 | Reject deposit with deadline too far in future         |

### 4. Post-Deposit Flows (15 tests)

| Test | Description                                  |
| ---- | -------------------------------------------- |
| 4.1  | Reserve deposit                              |
| 4.2  | Reject already-reserved deposit              |
| 4.3  | Reject reserve with invalid reserver         |
| 4.4  | Reject reserve on released deposit           |
| 4.5  | Release reserved deposit and close accounts  |
| 4.6  | Reject release of unreserved deposit         |
| 4.7  | Refund deposit and close accounts            |
| 4.8  | Reject refund with invalid releaser          |
| 4.9  | Reject release with invalid releaser         |
| 4.10 | Reject actions on settled (refunded) deposit |
| 4.11 | Reject reserve on refunded deposit           |
| 4.12 | Release after delegate revoked               |
| 4.13 | Refund after delegate renounced              |
| 4.14 | Release after delegate renounced             |
| 4.15 | Refund after delegate revoked                |

### 5. Fulfillment Proxy Protocol (10 tests)

| Test | Description                                                     |
| ---- | --------------------------------------------------------------- |
| 5.1  | Reject initialize_protocol by non-upgrade authority             |
| 5.1b | Reject unset roles at initialization                            |
| 5.2  | Initialize fulfillment proxy ProtocolConfig                     |
| 5.2b | Reject unset roles in the setters                               |
| 5.3  | Reject duplicate initialization                                 |
| 5.4  | Pause by pauser or default_admin, unpause by default_admin only |
| 5.5  | Rotate pauser while paused (recovery)                           |
| 5.6  | Reject set_pauser by non-admin                                  |
| 5.7  | Reject set_default_admin_delay_seconds by non-admin             |
| 5.8  | Reject begin_default_admin_transfer by non-admin                |

### 6. Fulfillment Proxy (40 tests)

| Group           | Coverage focus                                                                   |
| --------------- | -------------------------------------------------------------------------------- |
| `6.1`-`6.4`     | Core fulfill/strict flows, deadline checks, account validation, payer behavior   |
| `6.5.*`         | Strict fulfillment suite (marker, temporal guards, event assertions)             |
| `6.6.1`-`6.6.6` | Non-strict compatibility + pause/admin controls, nomination cancel and delay raise |
| `6.7.*`         | Token-2022 TransferHook forwarding for `fulfill` and `strict_fulfill_v2`, hook lists of 15 accounts, a mint with `PermissionedBurn`, and a signing fee payer never reaching the hook as a signer |
| `6.8.*`         | Token-2022 TransferFee: short credit rejected, zero fee credits exactly          |
| `6.9.*`         | Refused recipients and a zero quote hash, for both fulfill instructions          |

#### 6.5 Strict Fulfillment Coverage (Required)

| Requirement                      | Expected assertion                                                                                                |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Strict success path              | `strict_fulfill_v2(payment_id, issued_at, amount, deadline)` succeeds with valid timing args                      |
| Same quote again                 | Second strict fulfillment of the same quote by the same settler fails with `AlreadyFulfilled`, at any `issued_at` |
| Distinct quotes                  | Two different quotes from one settler with identical timing args both succeed (no nonce to collide on)            |
| Future transaction rejection     | `now < issued_at` fails with `FutureTransaction`                                                                  |
| Expired transaction rejection    | `now > issued_at + 128` fails with `ExpiredTransaction`, `now > deadline` fails with `DeadlineExpired`            |
| Deadline window rejection        | `deadline < issued_at` fails with `InconsistentTimestamps`, `deadline > issued_at + 128` fails with `DeadlineTooFarInFuture` |
| Per-settler isolation            | A different settler can strict-fulfill the same quote (the marker is per settler)                                 |
| Strict event assertion           | `strict_fulfill_v2` emits `StrictFulfilled` with `nonce` 0 and the timing fields                                  |
| Non-strict event compatibility   | `fulfill` emits `Fulfilled` and does not emit `StrictFulfilled`                                                   |

### 7. Edge Cases (21 tests)

| Test | Description                                        |
| ---- | -------------------------------------------------- |
| 7.1  | Reject zero-amount deposit                         |
| 7.2  | Reject negative issued_at timestamp                |
| 7.3  | Reject release of refunded deposit                 |
| 7.4  | Reject refund of released deposit                  |
| 7.5  | Reject incorrect PDA seeds                         |
| 7.6  | Reject invalid signature verification              |
| 7.7  | Enforce recipient ATA owner                        |
| 7.8  | Reject mismatched mint in release                  |
| 7.9  | Reject double release                              |
| 7.10 | Reject double refund                               |
| 7.11 | Release full amount (no protocol fee)              |
| 7.12 | Reject release with mismatched recipient ATA owner |
| 7.13 | Reject refund with mismatched depositor ATA owner  |
| 7.14 | Reject release with incorrect escrow ATA           |
| 7.15 | Reject Ed25519 cross-instruction message index     |
| 7.16 | Release and close with extra tokens in escrow      |
| 7.17 | Refund and close with extra tokens in escrow       |
| 7.18 | Reject release with non-canonical recipient ATA    |
| 7.19 | Reject refund with non-canonical depositor ATA     |
| 7.20 | Reject release with non-canonical escrow ATA       |
| 7.21 | Reject refund with non-canonical escrow ATA        |

### 8. Replay Protection (11 tests)

| Test | Description                                            |
| ---- | ------------------------------------------------------ |
| 8.1  | Reject duplicate transaction                           |
| 8.2  | Different buckets for different high bits              |
| 8.3  | Same slot collision for different low bits             |
| 8.4  | Reject expired transaction                             |
| 8.5  | Reject future transaction                              |
| 8.6  | Reject invalid slot (>= 235)                           |
| 8.7  | Accept late arrivals (previous slice)                  |
| 8.8  | Clear bitmap after 2 slices                            |
| 8.9  | Reject the same nonce in the adjacent slice            |
| 8.10 | Authority-scoped bucket isolation                      |
| 8.11 | Reject replayed post-deposit signatures on new deposit |

### 9. PDA Interactions (9 tests)

| Test | Description                                               |
| ---- | --------------------------------------------------------- |
| 9.1  | PDA as depositor via CPI (constraint verification)        |
| 9.2  | PDA as settler via CPI (constraint verification)          |
| 9.3  | Distinct payer for fulfillment (pay-master)               |
| 9.4  | PDA recipients                                            |
| 9.5  | PDA authority flow (conceptual)                           |
| 9.6  | End-to-end PDA simulation                                 |
| 9.7  | Init recipient ATA with distinct payer (EOA)              |
| 9.8  | Init PDA recipient ATA with distinct payer                |
| 9.9  | Init authority ATA in create_delegate with distinct payer |

### 10. Protocol Fees (16 tests)

| Test  | Description                                      |
| ----- | ------------------------------------------------ |
| 10.1  | Percentage-only fee on release                   |
| 10.2  | Min-only (flat) fee on release                   |
| 10.3  | Percentage + min clamp                           |
| 10.4  | Percentage + max clamp                           |
| 10.5  | Percentage + min + max within bounds             |
| 10.6  | Fee snapshot is stable across config changes     |
| 10.7  | Extra tokens are returned to the depositor       |
| 10.8  | Refund charges no fee                            |
| 10.9  | Reject FeeExceedsAmount at deposit               |
| 10.10 | Atomic fallback for tiny amounts                 |
| 10.11 | Reject fee_percentage_6 of 100%                  |
| 10.11b | Reject fees with a remainder in atoms or above u64 atoms |
| 10.11c | Reject a mint with 39 decimals |
| 10.12 | Reject min_fee_6 > max_fee_6                     |
| 10.13 | Reject max_fee_6 > 0 without percentage          |
| 10.14 | Reject create_delegate when mint not allowlisted |

### 11. Protocol Pause + RBAC (18 tests)

| Test   | Description                                 |
| ------ | ------------------------------------------- |
| 11.1   | Pause by pauser or default_admin only       |
| 11.2   | Unpause by default_admin only               |
| 11.3   | Paused blocks create_delegate               |
| 11.4   | Paused blocks revoke_delegate               |
| 11.5   | Paused blocks renounce_delegate             |
| 11.6   | Paused blocks deposit                       |
| 11.7   | Paused blocks reserve                       |
| 11.8   | Paused blocks release                       |
| 11.9   | Paused blocks refund                        |
| 11.10  | Mint config allowed while paused            |
| 11.11  | Pauser rotation while paused                |
| 11.12  | Pauser rotation while unpaused              |
| 11.12b | Reject unset roles and a treasurer that cannot spend |
| 11.13  | Admin transfer while paused (delay=0)       |
| 11.13b | Reject premature admin transfer (delay > 0) |
| 11.13c | Cancel drops a pending admin nomination     |
| 11.13d | Raising the delay drops a pending nomination |
| 11.14  | Unauthorized role/config changes rejected   |

### 12. Token-2022 Integration (30 tests)

| Test  | Description                                                          |
| ----- | -------------------------------------------------------------------- |
| 12.1  | Token-2022 happy path (deposit → reserve → release)                  |
| 12.2  | TransferHook fails without remaining_accounts                        |
| 12.3  | TransferHook succeeds with remaining_accounts                        |
| 12.4  | Chargeable TransferFee mint rejected on allowMint                    |
| 12.5  | Zero TransferFee mint allowed, deposit and release are exact         |
| 12.6  | Scheduled TransferFee blocks deposit and setMintFeeConfig            |
| 12.7  | Deposits open before a fee is scheduled settle exactly               |
| 12.8  | Depositor ATA requiring memos gets the surplus and refund            |
| 12.9  | Frozen depositor ATA: payout lands, surplus to the treasury          |
| 12.10 | Reassigned classic depositor ATA does not block settlement           |
| 12.10b | Closed depositor ATA created only when tokens go to it              |
| 12.11 | Hooked mint with a permanent delegate releases and refunds           |
| 12.12 | Permanent delegate pinned, rotation stops deposits, re-pin           |
| 12.13 | NonTransferable mint rejected on allowMint                           |
| 12.14 | Hooked deposit refused when the hook names a signer                  |
| 12.15 | Re-allow pins the new delegate, cleared delegate allowed             |
| 12.16 | Permanent delegate seizure, plain and hooked mints                   |
| 12.17 | Revoke closes the record of a frozen account, classic and Token-2022 |
| 12.18 | Revoke refuses the token program that does not own the mint          |
| 12.19 | Revoke closes the record after the mint is closed                    |
| 12.20 | Release with fee and surplus, hook lists 8 fixed or derived accounts |
| 12.21 | Refund after the hook list grows to 15 accounts                      |
| 12.22 | Deposit when the hook list flags an account that does not sign       |
| 12.23 | Release when the recipient is the treasurer                          |
| 12.24 | Deposit and release when the hook lists the mint's fee config as writable |

### 13. Signature Domain (9 tests)

| Test | Description                                      |
| ---- | ------------------------------------------------ |
| 13.1 | Discover signing domain from `ProtocolConfig`    |
| 13.2 | Reject deposit signature with wrong `cluster_id` |
| 13.3 | Reject deposit signature with wrong `program_id` |
| 13.4 | Reject deposit signature with wrong version byte |
| 13.5 | Reject reserve signature with wrong `cluster_id` |
| 13.6 | Reject release signature with wrong version byte |
| 13.7 | Reject refund signature with wrong `program_id`  |
| 13.8 | Refuse a label that does not match the genesis hash |
| 13.9 | A release binds the stored recipient and amount |

### 16. Signed Text Forms (11 tests)

Instruction data is built with the shared `escrow-encoding` TypeScript builder.

| Test | Description                                                                     |
| ---- | ------------------------------------------------------------------------------- |
| 16.1 | Deposit, reserve and release with the bare, `v1` and `v0` forms                 |
| 16.2 | Deposit and refund with the bare, `v1` and `v0` forms                           |
| 16.3 | Reject the raw 32-byte hash on deposit, reserve, refund and release             |
| 16.4 | Reject text signed under another instruction's label                            |
| 16.5 | Accept an envelope whose instruction pubkey sits outside the message            |
| 16.6 | Reject an envelope that names another signer                                    |
| 16.7 | Report the deposit transaction size for each form                               |

### 18. Event CPI (6 tests)

| Test | Description                                                                          |
| ---- | ------------------------------------------------------------------------------------ |
| 18.1 | A release behind a truncated log still records `Released`, and every event before it carries its fields |
| 18.2 | A strict fulfillment behind a truncated log still records `StrictFulfilled`          |
| 18.3 | Only the program itself can run its event instruction                                |
| 18.4 | Missing or wrong event accounts never lose an event                                  |
| 18.5 | `initialize_protocol` refuses another program and its upgrade data                   |
| 18.6 | Every event the IDLs declare is an inner instruction, and none is a log line         |

### 15. Real Token Compatibility (35 tests)

Runs the escrow and fulfillment proxy against the real mint accounts Atum supports, one `describe`
per row of `tests/fixtures/real-mints/manifest.json`: mainnet USDC and USDT, devnet USDC, and
mainnet PYUSD, USDG, GBPA and OUSD (Token-2022, each with a permanent delegate).

| Test | Description                                                                                                                           |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 15.a | Loaded mint matches the manifest: owner, decimals, exact extension set, permanent delegate, no transfer hook, zero fees               |
| 15.b | `allowMint` with the manifest's delegate succeeds and pins it, or fails with the manifest's `expectAllowMint` error                    |
| 15.c | Allowed: nonzero fee + partial reserve + release (net, fee and surplus paths). Rejected: `createDelegate` fails with `MintNotAllowed` |
| 15.d | Allowed only: deposit → refund                                                                                                        |
| 15.e | Fulfillment proxy `fulfill` + `strictFulfill` (no escrow allowlist, so every row runs)                                                |

**How the fixtures work.** Each `<name>.json` is the live mint account in `solana account --output json`
shape, loaded at genesis by a `[[test.validator.account]]` block in `Anchor.toml`. The only bytes that
differ from the chain are `mint_authority` (bytes 0..36), rewritten to a key derived from
`sha256("atum-real-mint-fixture-authority")` so the suite can mint. Supply, freeze authority and every
extension are untouched. `rentEpoch` is written as 0 because JSON cannot carry mainnet's `u64::MAX`.
The suite needs no network, so it runs in CI with the rest of `anchor test`.

The local validator runs the mainnet Token-2022 program, not the one bundled with Solana (10.0.0 in
4.4.2). `Anchor.toml` loads it from `tests/fixtures/programs/mainnet_token_2022.so` and records its
slot and sha256. To refresh it, dump the program from mainnet, trim the trailing zeros and update both.

**Refreshing.** `pnpm fixtures:real-mints [--mainnet-rpc <url>] [--devnet-rpc <url>] [--only <name,...>]`
rewrites every fixture, or only the named rows. It fails, writing nothing for that row, when a mint is
missing or no longer matches its manifest row: owner, decimals, extension set, permanent delegate, a
transfer hook program being set, or a nonzero older or newer transfer fee. A failure means the issuer changed the mint, so review that change before
updating the manifest.

**Adding a token.** Add a manifest row with its `permanentDelegate` (null for none), run the refresh,
add the `[[test.validator.account]]` block to `Anchor.toml`, and allowlist the mint and its delegate in
`.gitleaks.toml` (with its row in the pre-publication audit). A row with a delegate also checks that
`allowMint` refuses it when the wrong key is expected.

**Expecting a rejection.** No current row expects one. A row whose `expectAllowMint` names an error code asserts that `allowMint` fails with it and that `createDelegate` then
fails with `MintNotAllowed`, and skips the release and refund flows.

Keep only JSON under `tests/fixtures/`: the unquoted `tests/**/*.ts` glob in `Anchor.toml` is
expanded by `sh`, so a `.ts` file there would replace the whole suite with that one file.

### 18. Mint Config Script (7 tests)

Runs `configureMint`, the function `scripts/configure-token.ts` sends its transactions with.

| Test | Description                                               |
| ---- | --------------------------------------------------------- |
| 18.1 | New mint allowed and given its fees in one transaction    |
| 18.2 | Re-allowed mint given its fees in one transaction         |
| 18.3 | Mint stays disallowed when its fees are refused           |
| 18.4 | Mint already allowed only gets its fees updated           |
| 18.5 | Permanent delegate pinned, and re-pinned after it changed |
| 18.6 | v4 escrow: mint allowed without a delegate argument |
| 18.7 | Pre-funded MintFeeConfig still takes the one transaction  |

### 19. Escrow IDL Check (10 tests)

19.1, 19.2, 19.6, 19.8 and 19.10 run `scripts/configure-token.ts` against the local validator, with a
chosen IDL served as the escrow's on-chain one. 19.10 also runs `scripts/read-state.ts`.

| Test | Description                                                                 |
| ---- | --------------------------------------------------------------------------- |
| 19.1 | `configure-token.ts` signs from the repo IDL when the definitions match |
| 19.2 | `configure-token.ts` stops before signing when the IDL differs              |
| 19.3 | The error names the one definition that differs                             |
| 19.4 | Another address, other docs and unrelated changes are accepted              |
| 19.5 | Only the escrow `deployments-v4.json` records is compared as v4 |
| 19.6 | The older IDL account is read when there is no metadata account |
| 19.7 | Metadata account: each compression is read, a bad header is refused |
| 19.8 | A metadata address that only holds lamports falls back to the older IDL account, whose erased authority reads as frozen |
| 19.9 | The IDL writer is named, the upgrade authority alone when none is delegated |
| 19.10 | `read-state.ts` decodes `MintFeeConfig` with the repo IDL only when the on-chain IDL matches |

## Writing New Tests

### File Naming

Follow pattern: `NN_description.ts` (NN = numeric order)

### Template

```typescript
import {
  anchor,
  escrowProgram,
  provider,
  expect,
  Keypair,
  PublicKey,
} from "./helpers";
import {
  createValidNonce,
  createMessage,
  depositSigIx,
  createPaymentId,
} from "./helpers";

describe("Feature Name", () => {
  const program = escrowProgram;

  before(async () => {
    // Setup
  });

  it("should do something", async () => {
    // Test implementation
  });

  it("should reject invalid input", async () => {
    try {
      // Invalid operation
      expect.fail("Should have thrown");
    } catch (err) {
      expect(err.error.errorCode.code).to.equal("ExpectedError");
    }
  });
});
```

## Related Documentation

- [Development Setup](setup.md)
- [Contributing Guidelines](contributing.md)
- [Replay Protection](../architecture/replay-protection.md)
