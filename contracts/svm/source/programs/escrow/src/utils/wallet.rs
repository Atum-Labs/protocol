// SPDX-License-Identifier: MIT
use anchor_lang::prelude::*;
use anchor_lang::solana_program::program_pack::Pack;
use anchor_spl::{token, token_2022};
use spl_token_2022::state::Multisig;

use crate::errors::ErrorCode;

/// Whether `account` is a token account or a mint. Everything a token program owns counts except a
/// multisig, which can own token accounts. Token-2022 never gives another account a multisig's length.
fn is_token_account_or_mint(account: &AccountInfo) -> bool {
    (account.owner == &token::ID || account.owner == &token_2022::ID)
        && account.data_len() != Multisig::LEN
}

/// Refuses a key that can never spend what it is paid: the default key, this program, an account of
/// this program (every deposit included), a token account or a mint.
pub fn check_payout_wallet(account: &AccountInfo) -> Result<()> {
    require_keys_neq!(
        account.key(),
        Pubkey::default(),
        ErrorCode::RoleAccountNotSet
    );
    require!(
        account.key() != crate::ID
            && account.owner != &crate::ID
            && !is_token_account_or_mint(account),
        ErrorCode::InvalidPayoutWallet
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(key: Pubkey, owner: Pubkey, len: usize) -> Result<()> {
        let (mut lamports, mut data) = (1, vec![0u8; len]);
        check_payout_wallet(&AccountInfo::new(
            &key,
            false,
            false,
            &mut lamports,
            &mut data,
            &owner,
            false,
            0,
        ))
    }

    #[test]
    fn only_accounts_that_can_spend_are_payout_wallets() {
        let key = Pubkey::new_unique();
        let system = anchor_lang::system_program::ID;
        assert!(check(key, system, 0).is_ok());
        assert!(check(key, Pubkey::new_unique(), 200).is_ok());
        assert_eq!(
            check(Pubkey::default(), system, 0).unwrap_err(),
            ErrorCode::RoleAccountNotSet.into()
        );
        for (key, owner) in [(key, crate::ID), (crate::ID, system)] {
            assert_eq!(
                check(key, owner, 0).unwrap_err(),
                ErrorCode::InvalidPayoutWallet.into()
            );
        }
        for token_program in [token::ID, token_2022::ID] {
            assert!(check(key, token_program, Multisig::LEN).is_ok(), "multisig");
            for len in [82, 165, 170, 0] {
                assert_eq!(
                    check(key, token_program, len).unwrap_err(),
                    ErrorCode::InvalidPayoutWallet.into()
                );
            }
        }
    }
}
