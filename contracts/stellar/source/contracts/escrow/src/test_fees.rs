// SPDX-License-Identifier: MIT
//! Fee parity with the EVM `determineFee`.
//!
//! The cases and their expected fees are `contracts/conformance/fees/vectors.json`, the one fixture
//! the EVM (`Escrow.feeVectors.t.sol`), Solana (`cross_vm_fee_parity_tests`) and Stellar suites all
//! read. It is produced by `contracts/conformance/fees/regenerate_vectors.py`, which shares no code
//! with the contract; never derive an expected value from the function under test.

use crate::errors::Error;
use crate::fees::{determine_fee, validate_fee_config};
use crate::types::TokenConfig;
use serde_json::Value;
use std::format;

fn cfg(pct: u32, min6: u64, max6: u64, decimals: u32) -> TokenConfig {
    TokenConfig {
        fee_percentage_6: pct,
        max_fee_6: max6,
        min_fee_6: min6,
        token_decimals: decimals,
    }
}

fn num<T: std::str::FromStr>(v: &Value, key: &str) -> T
where
    T::Err: std::fmt::Debug,
{
    v[key]
        .as_str()
        .unwrap_or_else(|| panic!("missing string field {key} in {v}"))
        .parse()
        .unwrap()
}

#[test]
fn determine_fee_matches_the_shared_fee_vectors() {
    let file: Value =
        serde_json::from_str(include_str!("../../../../../conformance/fees/vectors.json"))
            .expect("fee vectors.json parses");
    let cases = file["cases"].as_array().expect("cases array");
    let mut compared = 0;
    for case in cases {
        let (pct, min6, max6): (u32, u64, u64) = (
            num(case, "fee_percentage_6"),
            num(case, "min_fee_6"),
            num(case, "max_fee_6"),
        );
        let decimals = case["decimals"].as_u64().unwrap() as u32;
        let amount: i128 = num(case, "amount");
        let actual = determine_fee(amount, &cfg(pct, min6, max6, decimals));
        let ctx = format!("decimals={decimals} amount={amount} pct={pct} min6={min6} max6={max6}");
        if case["reverts"].as_bool().unwrap() {
            assert_eq!(actual, Err(Error::FeeExceedsDepositAmount), "{ctx}");
        } else {
            assert_eq!(actual, Ok(num::<i128>(case, "fee")), "{ctx}");
        }
        compared += 1;
    }
    assert_eq!(compared, file["case_count"].as_u64().unwrap());
    assert_eq!(compared, 252);
}

#[test]
fn ceiling_not_truncation() {
    // 0.02% of 100.000001 USDC: the product is not a multiple of 1e8
    assert_eq!(
        determine_fee(100_000_001, &cfg(20_000, 0, 0, 6)),
        Ok(20_001)
    );
}

#[test]
fn a_fee_equal_to_the_amount_is_rejected() {
    assert_eq!(
        determine_fee(1, &cfg(100_000_000, 0, 0, 6)),
        Err(Error::FeeExceedsDepositAmount)
    );
    // 10 ppm of one atom ceils to one atom, which equals the amount
    assert_eq!(
        determine_fee(1, &cfg(10, 0, 0, 6)),
        Err(Error::FeeExceedsDepositAmount)
    );
    assert_eq!(determine_fee(2, &cfg(10, 0, 0, 6)), Ok(1));
}

#[test]
fn a_fee_one_atom_below_the_amount_is_accepted() {
    // min_fee_6 is 1_000_000 on purpose: at 0 decimals a value of 1 would truncate to no floor
    assert_eq!(determine_fee(2, &cfg(0, 1_000_000, 0, 0)), Ok(1));
}

#[test]
fn zero_amount_is_free_as_on_evm_and_negative_is_refused() {
    assert_eq!(determine_fee(0, &cfg(20_000, 0, 0, 7)), Ok(0));
    assert_eq!(
        determine_fee(-1, &cfg(20_000, 0, 0, 7)),
        Err(Error::InvalidAmount)
    );
}

#[test]
fn an_amount_beyond_the_u128_product_fails_closed() {
    assert_eq!(
        determine_fee(i128::MAX, &cfg(100_000_000, 0, 0, 7)),
        Err(Error::FeeArithmeticFailed)
    );
}

#[test]
fn config_validation_matches_set_token_fee_config() {
    // Unrepresentable bounds at low decimals: 5_000 * 10^2 / 1e6 = 0 atoms
    assert_eq!(
        validate_fee_config(20_000, 0, 5_000, 2),
        Err(Error::MaxFeeNotRepresentable)
    );
    assert_eq!(validate_fee_config(20_000, 0, 5_000, 6), Ok(()));
    assert_eq!(
        validate_fee_config(0, 1, 0, 0),
        Err(Error::MinFeeNotRepresentable)
    );
    assert_eq!(validate_fee_config(0, 1_000_000, 0, 0), Ok(()));
    // The production shape: 0.02% with a $250 cap
    assert_eq!(validate_fee_config(20_000, 0, 250_000_000, 7), Ok(()));
    assert_eq!(
        validate_fee_config(100_000_001, 0, 0, 7),
        Err(Error::FeePercentageExceedsMaximum)
    );
    assert_eq!(
        validate_fee_config(20_000, 2_000_000, 1_000_000, 7),
        Err(Error::MinFeeCannotBeGreaterThanMaxFee)
    );
    assert_eq!(
        validate_fee_config(0, 0, 1_000_000, 7),
        Err(Error::FeePercentageCannotBeZeroWhenMaxFeeIsSet)
    );
    // min above max is fine when one side is unset
    assert_eq!(validate_fee_config(20_000, 2_000_000, 0, 7), Ok(()));
}
