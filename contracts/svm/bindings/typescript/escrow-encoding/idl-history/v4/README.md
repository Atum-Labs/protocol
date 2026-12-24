# v4 Solana escrow IDL

The Anchor IDL of the v4 escrow program served on devnet and mainnet (ids in
`../../../../../deployments-v4.json`). Use it to decode what that program emitted and the
`deposit` instructions it accepted.

`escrow.json` is `src/generated/escrow.json` as of `8b6c1790`, byte for byte. It is a snapshot,
not build output, so `sync-idl` does not touch it. The localnet image (`contracts/svm/docker`) builds v4 from
that commit and fails when its IDL differs from this file other than in the program id.

## What differs from `src/generated`

The `deposit` instruction: the served program takes `destination: string`, the current
source takes `destination_hash: [u8; 32]` in the same position. Only the `DestinationEmpty` and
`DestinationTooLong` messages differ.

The permanent delegate pin: the current source's `allow_mint` takes `expected_permanent_delegate`,
`MintFeeConfig` gains `permanent_delegate` (96 bytes against 64), `MintAllowed` gains
`permanent_delegate`, and it adds `pin_mint_permanent_delegate`, `MintPermanentDelegatePinned` and
`PermanentDelegateChanged` (6053). A v4 `MintFeeConfig` or `MintAllowed` does not decode with
`src/generated`.

The events: `src/generated` appends `mint` to `Deposited`, `Reserved`, `Released` and `Refunded`, and
`surplus_token_account` to `Released`. It adds `DelegateCreated`, which `create_delegate` emits, and
every instruction that emits an event takes `event_authority` and `program`. The v4 payloads of those
four events are shorter, so decode them with this IDL.

The served programs were last deployed on 2026-09-16, before the source gained the checks below,
so they lack them, although this snapshot carries them: `InvalidDepositorAta`
(6049), `PermanentDelegateMintNotAllowed` (6050) and the `memo_program` account on `release` and
`refund`. `MintExtensionNotAllowed` (6051) and `HookAccountSignerNotAllowed` (6052) are in neither,
only the current source has them.

`scripts/check-deployed-events.mjs` decodes the escrow with this IDL by default, and
`event-values.test.ts` checks the `testdata/mainnet-v4-*.json` transactions against it.

## Fulfillment proxy: `fulfillment_proxy.json`

`fulfillment_proxy.json` is the proxy IDL before `strict_fulfill_v2`, which is also the proxy
that main served up to then. It describes `strict_fulfill` with a `nonce` argument and a
`replay_bucket` account. The deployed mainnet build predates
[#295](https://github.com/Atum-Labs/protocol-old/pull/295) and has 12 accounts in
`strict_fulfill`. This snapshot has 13, including `legacy_strict_fulfillment`.

| Program | Id | IDL |
|---|---|---|
| fulfillment_proxy | `CMxMPzpmeJPJbyUK4DDSDEhEYdCCAUt7w5cr5SWEHoNJ` | `fulfillment_proxy.json` |

`../../src/generated/fulfillment_proxy.json` now describes the build that replaces
`strict_fulfill` with `strict_fulfill_v2`, so it cannot decode a transaction the served program
produced. The event checker uses this snapshot by default to pair v4 instructions and events. The
`StrictFulfilled` event is 128 bytes here, and the newer build adds `settler` after them. For mainnet transaction building,
use the account list from the deployed build.

It is `src/generated/fulfillment_proxy.json` as of the commit before `strict_fulfill_v2`, byte
for byte. A snapshot, not build output: `sync-idl` does not touch it and it must never be
refreshed from a current build. Keep it while any served proxy still has `strict_fulfill`, including after `strict_fulfill_v2` is
deployed at a new address; delete it once none does.
