// SPDX-License-Identifier: MIT
use anchor_lang::prelude::*;
use anchor_lang::solana_program::program_pack::Pack;
use anchor_spl::{token, token_2022};
use spl_token_2022::state::Multisig;

use crate::errors::ErrorCode;

/// The escrow program. A payment to one of its accounts would join a deposit's balance.
pub const ESCROW_PROGRAM_ID: Pubkey = pubkey!("44DjKbs1uV3uq26HjJLY67EXuVvwCbBoSUC2tDBWbkrs");

/// Whether `account` is a token account or a mint. Everything a token program owns counts except a
/// multisig, which can own token accounts. Token-2022 never gives another account a multisig's length.
fn is_token_account_or_mint(account: &AccountInfo) -> bool {
    (account.owner == &token::ID || account.owner == &token_2022::ID)
        && account.data_len() != Multisig::LEN
}

/// Refuses a recipient that can never spend the payment: the default key, this program or the
/// escrow, an account of either, a token account or a mint.
pub fn check_recipient(to: &AccountInfo) -> Result<()> {
    require!(
        to.key() != Pubkey::default()
            && to.key() != crate::ID
            && to.key() != ESCROW_PROGRAM_ID
            && to.owner != &crate::ID
            && to.owner != &ESCROW_PROGRAM_ID
            && !is_token_account_or_mint(to),
        ErrorCode::InvalidRecipient
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(key: Pubkey, owner: Pubkey, len: usize) -> bool {
        let (mut lamports, mut data) = (1, vec![0u8; len]);
        check_recipient(&AccountInfo::new(
            &key,
            false,
            false,
            &mut lamports,
            &mut data,
            &owner,
            false,
            0,
        ))
        .is_ok()
    }

    #[test]
    fn only_accounts_that_can_spend_are_recipients() {
        let key = Pubkey::new_unique();
        let system = anchor_lang::system_program::ID;
        assert!(check(key, system, 0));
        assert!(check(key, Pubkey::new_unique(), 200));
        assert!(!check(Pubkey::default(), system, 0));
        assert!(!check(crate::ID, system, 0));
        assert!(!check(ESCROW_PROGRAM_ID, system, 0));
        assert!(!check(key, crate::ID, 9));
        assert!(!check(key, ESCROW_PROGRAM_ID, 0));
        for token_program in [token::ID, token_2022::ID] {
            assert!(check(key, token_program, Multisig::LEN), "multisig");
            for len in [82, 165, 170, 0] {
                assert!(!check(key, token_program, len));
            }
        }
    }

    #[test]
    fn escrow_program_id_matches_the_escrow_source() {
        let source = include_str!("../../../escrow/src/lib.rs");
        assert!(source.contains(&format!("declare_id!(\"{ESCROW_PROGRAM_ID}\")")));
    }
}
