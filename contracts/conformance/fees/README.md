# Shared fee vectors

`vectors.json` is the one protocol-fee fixture that the EVM, Solana and Stellar escrow test suites
all assert against. Before it, the Stellar and Solana suites each carried a hand-copied 7 x 12 grid
and the EVM suite used its own cases, so nothing forced the three chains to agree on the same inputs.

Each case is `decimals`, `fee_percentage_6`, `min_fee_6`, `max_fee_6`, `amount` (all decimal
strings except `decimals`) and the expected result: `fee` (decimal string, null on a revert) and
`reverts` (true when the fee reaches the amount, `FeeExceedsDepositAmount`). 252 cases: 3 decimals
settings (6, 2, 7) x 7 configs x 12 amounts. The 7-decimal pass is the one Stellar tokens use.

## The formula

```
fee = ceil(amount * fee_percentage_6 / 1e8)
if min_fee_6 > 0: fee = max(fee, floor(min_fee_6 * 10^decimals / 1e6))
if max_fee_6 > 0: fee = min(fee, floor(max_fee_6 * 10^decimals / 1e6))
revert if fee >= amount
```

`regenerate_vectors.py` is the oracle: a transcription of `EscrowReserveLib.fee` in Python integers
that shares no code with any chain. Never copy a fee out of an implementation.

```
python3 contracts/conformance/fees/regenerate_vectors.py           # rewrite vectors.json
python3 contracts/conformance/fees/regenerate_vectors.py --check   # CI: fail if it differs
```

## Who reads it

| Chain | Test | Calls | Run |
|---|---|---|---|
| EVM | `contracts/evm/source/test/Escrow.feeVectors.t.sol` | `Escrow.determineFee` (asserts the `FeeExceedsDepositAmount` selector on reverts) | `forge test --match-contract EscrowFeeVectorsTest` in `contracts/evm/source` (needs `PERMIT2_ADDRESS` and `SALT`, as in CI) |
| Solana | `programs/escrow/src/utils/fees.rs`, `compute_fee_matches_the_shared_fee_vectors` | `compute_fee` | `cargo test -p escrow --lib fees` in `contracts/svm/source` |
| Stellar | `contracts/escrow/src/test_fees.rs`, `determine_fee_matches_the_shared_fee_vectors` | `fees::determine_fee` | `cargo test -p escrow test_fees` in `contracts/stellar/source` |

Rust reads it with `include_str!`; Solidity reads it with `vm.readFile` (the path is allowed in
`contracts/evm/source/foundry.toml`). CI path filters for the three lanes include
`contracts/conformance/**`, so an edit to the fixture alone runs all three suites.

## Changing it

A failing suite means that chain drifted from the others, or the formula changed on purpose. For a
deliberate change, edit `regenerate_vectors.py` (formula, configs or amounts), regenerate, review the
`vectors.json` diff, then change every chain until all three suites pass again. Add cases by editing
the script, never the JSON.

Out of scope: the Tron (TVM) escrow has its own suite and does not read this file yet; `reserve`'s
fee rescale on Solana (`rescale_reserved_fee`) is deliberately not `determineFee` parity.
