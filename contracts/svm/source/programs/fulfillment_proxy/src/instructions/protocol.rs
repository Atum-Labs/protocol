// SPDX-License-Identifier: MIT
use anchor_lang::prelude::*;
use anchor_lang::solana_program::bpf_loader_upgradeable;
use std::str::FromStr;

use crate::errors::ErrorCode;
use crate::events::{
    AuthorizedSettlerAdded, AuthorizedSettlerRemoved, DefaultAdminDelayUpdated,
    DefaultAdminTransferBegun, DefaultAdminTransferCanceled, DefaultAdminTransferred, Paused,
    PauserUpdated, ProtocolInitialized, SettlerAllowlistEnforcementSet, Unpaused,
};
use crate::state::ProtocolConfig;

// ============================================================================
// Initialize Protocol
// ============================================================================

#[event_cpi]
#[derive(Accounts)]
pub struct InitializeProtocol<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        init_if_needed,
        payer = authority,
        space = ProtocolConfig::SIZE,
        seeds = [ProtocolConfig::SEED],
        bump
    )]
    pub protocol_config: Account<'info, ProtocolConfig>,

    /// The fulfillment proxy program executable account.
    /// CHECK: Validated via constraint.
    // Not named `program`: `#[event_cpi]` appends an unchecked account with that name.
    #[account(
        executable,
        address = crate::ID
    )]
    pub fulfillment_proxy_program: UncheckedAccount<'info>,

    /// The program metadata account. For loader-v3 this is ProgramData PDA; for
    /// loader-v4 this is the executable program account itself.
    /// CHECK: Validated in `verify_upgrade_authority`.
    pub program_data: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,

    /// The proxy this deployment replaces.
    /// CHECK: Validated in `check_predecessor`.
    pub predecessor_proxy: UncheckedAccount<'info>,

    /// The predecessor's `protocol_config`.
    /// CHECK: Validated in `check_predecessor`.
    pub predecessor_config: UncheckedAccount<'info>,
}

/// Requires another executable program that owns an initialized proxy config. The escrow's config
/// shares the seed and discriminator, so the size tells the two apart.
fn check_predecessor(program: &AccountInfo, config: &AccountInfo) -> Result<()> {
    let (config_address, _) = Pubkey::find_program_address(&[ProtocolConfig::SEED], program.key);
    require!(
        program.key != &crate::ID
            && program.executable
            && config.key == &config_address
            && config.owner == program.key,
        ErrorCode::InvalidPredecessorProxy
    );
    let data = config.try_borrow_data()?;
    require!(
        [ProtocolConfig::PREDECESSOR_SIZE, ProtocolConfig::SIZE].contains(&data.len())
            && data.starts_with(ProtocolConfig::DISCRIMINATOR),
        ErrorCode::InvalidPredecessorProxy
    );
    Ok(())
}

pub fn initialize_protocol(
    ctx: Context<InitializeProtocol>,
    default_admin: Pubkey,
    pauser: Pubkey,
    default_admin_delay_seconds: u32,
) -> Result<()> {
    let config = &ctx.accounts.protocol_config;
    if config.predecessor_proxy != Pubkey::default() {
        return Err(ErrorCode::AlreadyInitialized.into());
    }

    verify_upgrade_authority(
        &ctx.accounts.fulfillment_proxy_program,
        &ctx.accounts.program_data,
        ctx.accounts.authority.key(),
    )?;

    for role in [default_admin, pauser] {
        require_keys_neq!(role, Pubkey::default(), ErrorCode::RoleAccountNotSet);
    }
    check_predecessor(
        &ctx.accounts.predecessor_proxy,
        &ctx.accounts.predecessor_config,
    )?;

    // Initialize config.
    let predecessor_proxy = ctx.accounts.predecessor_proxy.key();
    let config = &mut ctx.accounts.protocol_config;
    config.default_admin = default_admin;
    config.pauser = pauser;
    config.paused = false;
    config.default_admin_delay_seconds = default_admin_delay_seconds;
    config.pending_default_admin = None;
    config.pending_default_admin_accept_after_ts = None;
    // CORE-2116: settler allowlist ships dormant + empty; the admin provisions + enables it later.
    config.enforce_settler_allowlist = false;
    config.authorized_settlers = Vec::new();
    config.predecessor_proxy = predecessor_proxy;

    emit_cpi!(ProtocolInitialized {
        default_admin,
        pauser,
        default_admin_delay_seconds,
        predecessor_proxy,
    });

    Ok(())
}

fn verify_upgrade_authority(
    program: &AccountInfo,
    program_data: &AccountInfo,
    authority: Pubkey,
) -> Result<()> {
    let loader_v4_program_id = Pubkey::from_str("LoaderV411111111111111111111111111111111111")
        .map_err(|_| ErrorCode::Unauthorized)?;

    if program.owner == &bpf_loader_upgradeable::ID {
        let (expected_program_data, _) =
            Pubkey::find_program_address(&[program.key().as_ref()], &bpf_loader_upgradeable::ID);
        require!(
            program_data.key() == expected_program_data
                && program_data.owner == &bpf_loader_upgradeable::ID,
            ErrorCode::Unauthorized
        );

        let data = program_data.data.borrow();
        if data.len() < 45 {
            return Err(ErrorCode::Unauthorized.into());
        }

        let tag = u32::from_le_bytes(data[0..4].try_into().map_err(|_| ErrorCode::Unauthorized)?);
        if tag != 3 || data[12] != 1 {
            return Err(ErrorCode::Unauthorized.into());
        }

        let key_bytes: [u8; 32] = data[13..45]
            .try_into()
            .map_err(|_| ErrorCode::Unauthorized)?;
        let upgrade_authority = Pubkey::new_from_array(key_bytes);
        drop(data);

        require!(authority == upgrade_authority, ErrorCode::Unauthorized);
        return Ok(());
    }

    if program.owner == &loader_v4_program_id {
        require!(
            program_data.key() == program.key() && program_data.owner == &loader_v4_program_id,
            ErrorCode::Unauthorized
        );

        // Loader-v4 state layout:
        // slot (0..8), authority (8..40), status enum u64 (40..48).
        let data = program_data.data.borrow();
        if data.len() < 48 {
            return Err(ErrorCode::Unauthorized.into());
        }

        let status = u64::from_le_bytes(
            data[40..48]
                .try_into()
                .map_err(|_| ErrorCode::Unauthorized)?,
        );
        if status == 2 {
            return Err(ErrorCode::Unauthorized.into());
        }

        let key_bytes: [u8; 32] = data[8..40]
            .try_into()
            .map_err(|_| ErrorCode::Unauthorized)?;
        let upgrade_authority = Pubkey::new_from_array(key_bytes);
        drop(data);

        require!(authority == upgrade_authority, ErrorCode::Unauthorized);
        return Ok(());
    }

    Err(ErrorCode::Unauthorized.into())
}

// ============================================================================
// Pause Control
// ============================================================================

#[event_cpi]
#[derive(Accounts)]
pub struct PauseControl<'info> {
    /// The pauser or default_admin. Unpause takes default_admin only, through `SetRoleKey`.
    pub pauser: Signer<'info>,

    #[account(
        mut,
        seeds = [ProtocolConfig::SEED],
        bump,
        constraint = (protocol_config.pauser == pauser.key()
            || protocol_config.default_admin == pauser.key())
            @ ErrorCode::Unauthorized
    )]
    pub protocol_config: Account<'info, ProtocolConfig>,
}

pub fn pause(ctx: Context<PauseControl>) -> Result<()> {
    let config = &mut ctx.accounts.protocol_config;
    config.paused = true;

    emit_cpi!(Paused {
        by: ctx.accounts.pauser.key(),
    });

    Ok(())
}

pub fn unpause(ctx: Context<SetRoleKey>) -> Result<()> {
    let config = &mut ctx.accounts.protocol_config;
    config.paused = false;

    emit_cpi!(Unpaused {
        by: ctx.accounts.default_admin.key(),
    });

    Ok(())
}

// ============================================================================
// Role Key Updates
// ============================================================================

/// Shared context for role key updates, the settler allowlist and unpause - only default_admin can sign.
#[event_cpi]
#[derive(Accounts)]
pub struct SetRoleKey<'info> {
    pub default_admin: Signer<'info>,

    #[account(
        mut,
        seeds = [ProtocolConfig::SEED],
        bump,
        constraint = protocol_config.default_admin == default_admin.key()
            @ ErrorCode::Unauthorized
    )]
    pub protocol_config: Account<'info, ProtocolConfig>,
}

pub fn set_pauser(ctx: Context<SetRoleKey>, new_pauser: Pubkey) -> Result<()> {
    require_keys_neq!(new_pauser, Pubkey::default(), ErrorCode::RoleAccountNotSet);
    let config = &mut ctx.accounts.protocol_config;
    let old_pauser = config.pauser;
    config.pauser = new_pauser;

    emit_cpi!(PauserUpdated {
        old_pauser,
        new_pauser,
    });

    Ok(())
}

// ============================================================================
// Settler allowlist (CORE-2116)
// ============================================================================

/// Toggle whether strict_fulfill enforces the settler allowlist. Ships dormant (false); the admin
/// flips it on after the allowlist is provisioned, and can flip it back off for an instant rollback.
pub fn set_enforce_settler_allowlist(ctx: Context<SetRoleKey>, enforced: bool) -> Result<()> {
    let config = &mut ctx.accounts.protocol_config;
    // Removing the last settler while enforced stays possible, to withdraw a compromised one.
    require!(
        !enforced || !config.authorized_settlers.is_empty(),
        ErrorCode::AuthorizedSettlerListEmpty
    );
    config.enforce_settler_allowlist = enforced;

    emit_cpi!(SettlerAllowlistEnforcementSet { enforced });

    Ok(())
}

/// Add a settler to the strict_fulfill allowlist (idempotent; bounded by MAX_AUTHORIZED_SETTLERS).
pub fn add_authorized_settler(ctx: Context<SetRoleKey>, settler: Pubkey) -> Result<()> {
    require_keys_neq!(settler, Pubkey::default(), ErrorCode::RoleAccountNotSet);
    let config = &mut ctx.accounts.protocol_config;
    if config.authorized_settlers.contains(&settler) {
        return Ok(());
    }
    require!(
        config.authorized_settlers.len() < ProtocolConfig::MAX_AUTHORIZED_SETTLERS,
        ErrorCode::AuthorizedSettlerListFull
    );
    config.authorized_settlers.push(settler);

    emit_cpi!(AuthorizedSettlerAdded { settler });

    Ok(())
}

/// Remove a settler from the strict_fulfill allowlist (idempotent). Mirrors add_authorized_settler:
/// AuthorizedSettlerRemoved is emitted ONLY when a settler was actually removed, so an off-chain
/// indexer tracking the authoritative set never sees a phantom removal for a no-op call (parity with
/// EVM/Tron OZ RoleRevoked, which emits only on a real state change).
pub fn remove_authorized_settler(ctx: Context<SetRoleKey>, settler: Pubkey) -> Result<()> {
    let config = &mut ctx.accounts.protocol_config;
    let len_before = config.authorized_settlers.len();
    config.authorized_settlers.retain(|s| s != &settler);
    if config.authorized_settlers.len() != len_before {
        emit_cpi!(AuthorizedSettlerRemoved { settler });
    }

    Ok(())
}

// ============================================================================
// Begin Default Admin Transfer
// ============================================================================

#[event_cpi]
#[derive(Accounts)]
pub struct BeginDefaultAdminTransfer<'info> {
    pub default_admin: Signer<'info>,

    #[account(
        mut,
        seeds = [ProtocolConfig::SEED],
        bump,
        constraint = protocol_config.default_admin == default_admin.key()
            @ ErrorCode::Unauthorized
    )]
    pub protocol_config: Account<'info, ProtocolConfig>,
}

pub fn begin_default_admin_transfer(
    ctx: Context<BeginDefaultAdminTransfer>,
    new_admin: Pubkey,
) -> Result<()> {
    require_keys_neq!(new_admin, Pubkey::default(), ErrorCode::RoleAccountNotSet);
    let config = &mut ctx.accounts.protocol_config;
    let clock = Clock::get()?;

    let accept_after_ts = clock
        .unix_timestamp
        .checked_add(config.default_admin_delay_seconds as i64)
        .ok_or(ErrorCode::TimestampOverflow)?;

    config.pending_default_admin = Some(new_admin);
    config.pending_default_admin_accept_after_ts = Some(accept_after_ts);

    emit_cpi!(DefaultAdminTransferBegun {
        current_admin: config.default_admin,
        pending_admin: new_admin,
        accept_after_ts,
    });

    Ok(())
}

// ============================================================================
// Accept Default Admin Transfer
// ============================================================================

#[event_cpi]
#[derive(Accounts)]
pub struct AcceptDefaultAdminTransfer<'info> {
    pub pending_admin: Signer<'info>,

    #[account(
        mut,
        seeds = [ProtocolConfig::SEED],
        bump,
        constraint = protocol_config.pending_default_admin == Some(pending_admin.key())
            @ ErrorCode::Unauthorized
    )]
    pub protocol_config: Account<'info, ProtocolConfig>,
}

/// Accepts from `accept_after` until the window closes, both ends included.
fn check_admin_transfer_window(now: i64, accept_after: i64) -> Result<()> {
    require!(now >= accept_after, ErrorCode::AdminTransferNotReady);
    let expires_at = accept_after
        .checked_add(ProtocolConfig::DEFAULT_ADMIN_TRANSFER_WINDOW_SECONDS)
        .ok_or(ErrorCode::TimestampOverflow)?;
    require!(now <= expires_at, ErrorCode::AdminTransferExpired);
    Ok(())
}

pub fn accept_default_admin_transfer(ctx: Context<AcceptDefaultAdminTransfer>) -> Result<()> {
    let config = &mut ctx.accounts.protocol_config;
    let clock = Clock::get()?;

    let accept_after = config
        .pending_default_admin_accept_after_ts
        .ok_or(ErrorCode::Unauthorized)?;

    check_admin_transfer_window(clock.unix_timestamp, accept_after)?;

    let old_admin = config.default_admin;
    let new_admin = ctx.accounts.pending_admin.key();

    config.default_admin = new_admin;
    config.pending_default_admin = None;
    config.pending_default_admin_accept_after_ts = None;

    emit_cpi!(DefaultAdminTransferred {
        old_admin,
        new_admin
    });

    Ok(())
}

// ============================================================================
// Cancel Default Admin Transfer
// ============================================================================

/// Drops the pending nomination and returns the nominee, if any. The caller emits the event.
fn clear_pending_admin_transfer(config: &mut ProtocolConfig) -> Option<Pubkey> {
    config.pending_default_admin_accept_after_ts = None;
    config.pending_default_admin.take()
}

pub fn cancel_default_admin_transfer(ctx: Context<SetRoleKey>) -> Result<()> {
    let config = &mut ctx.accounts.protocol_config;
    let pending_admin =
        clear_pending_admin_transfer(config).ok_or(ErrorCode::NoPendingAdminTransfer)?;

    emit_cpi!(DefaultAdminTransferCanceled {
        current_admin: config.default_admin,
        pending_admin,
    });

    Ok(())
}

// ============================================================================
// Set Default Admin Delay
// ============================================================================

#[event_cpi]
#[derive(Accounts)]
pub struct SetDefaultAdminDelay<'info> {
    pub default_admin: Signer<'info>,

    #[account(
        mut,
        seeds = [ProtocolConfig::SEED],
        bump,
        constraint = protocol_config.default_admin == default_admin.key()
            @ ErrorCode::Unauthorized
    )]
    pub protocol_config: Account<'info, ProtocolConfig>,
}

pub fn set_default_admin_delay_seconds(
    ctx: Context<SetDefaultAdminDelay>,
    new_delay_seconds: u32,
) -> Result<()> {
    let config = &mut ctx.accounts.protocol_config;
    let old_delay_seconds = config.default_admin_delay_seconds;
    config.default_admin_delay_seconds = new_delay_seconds;

    // A nomination made under the shorter delay must not outlive the increase.
    if new_delay_seconds > old_delay_seconds {
        if let Some(pending_admin) = clear_pending_admin_transfer(config) {
            emit_cpi!(DefaultAdminTransferCanceled {
                current_admin: config.default_admin,
                pending_admin,
            });
        }
    }

    emit_cpi!(DefaultAdminDelayUpdated {
        old_delay_seconds,
        new_delay_seconds,
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admin_transfer_window_opens_at_accept_after_and_closes_seven_days_later() {
        let accept_after = 1_700_000_000;
        let last = accept_after + 604_800;
        assert!(check_admin_transfer_window(accept_after, accept_after).is_ok());
        assert!(check_admin_transfer_window(last, accept_after).is_ok());

        for (now, accept_after, expected) in [
            (
                accept_after - 1,
                accept_after,
                ErrorCode::AdminTransferNotReady,
            ),
            (last + 1, accept_after, ErrorCode::AdminTransferExpired),
            (i64::MAX, i64::MAX, ErrorCode::TimestampOverflow),
        ] {
            assert_eq!(
                check_admin_transfer_window(now, accept_after).unwrap_err(),
                expected.into()
            );
        }
    }
}
