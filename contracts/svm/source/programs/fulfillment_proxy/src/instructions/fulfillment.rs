// SPDX-License-Identifier: MIT
use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token_interface::{Mint, TokenAccount, TokenInterface},
};

use crate::errors::ErrorCode;
use crate::events::{Fulfilled, StrictFulfilled};
use crate::state::{ProtocolConfig, StrictFulfillment};
use crate::utils::{recipient::check_recipient, replay::check_time_window, transfer};

/// `StrictFulfilled.nonce` for a `strict_fulfill_v2`. The instruction takes no nonce, so the event
/// reports 0 in that field. The field stays so the event keeps the layout every decoder reads.
pub const STRICT_FULFILLED_NONCE_UNUSED: u64 = 0;

// The recipient must be credited exactly `amount`, since the event reports it. A Token-2022 transfer
// fee would otherwise credit less while the event, and verification built on it, say full payment.
fn require_exact_credit(
    to_ata: &mut InterfaceAccount<TokenAccount>,
    balance_before: u64,
    amount: u64,
) -> Result<()> {
    to_ata.reload()?;
    let received = to_ata
        .amount
        .checked_sub(balance_before)
        .ok_or(ErrorCode::NonExactTransfer)?;
    require!(received == amount, ErrorCode::NonExactTransfer);
    Ok(())
}

pub fn fulfill<'a>(ctx: Context<'a, Fulfill<'a>>, quote_hash: [u8; 32], amount: u64) -> Result<()> {
    require!(amount > 0, ErrorCode::AmountCannotBeZero);
    // A zero hash matches no deposit, so the payment could never be claimed.
    require!(quote_hash != [0u8; 32], ErrorCode::QuoteHashCannotBeEmpty);
    check_recipient(&ctx.accounts.to)?;

    let to_balance_before = ctx.accounts.to_ata.amount;
    transfer::transfer_checked(
        ctx.accounts.token_program.to_account_info(),
        ctx.accounts.from_ata.to_account_info(),
        ctx.accounts.mint.to_account_info(),
        ctx.accounts.to_ata.to_account_info(),
        ctx.accounts.settler.to_account_info(),
        ctx.remaining_accounts,
        amount,
        ctx.accounts.mint.decimals,
        &[],
    )?;
    require_exact_credit(&mut ctx.accounts.to_ata, to_balance_before, amount)?;

    emit_cpi!(Fulfilled {
        quote_hash,
        to: ctx.accounts.to.key(),
        token: ctx.accounts.mint.key(),
        amount,
        settler: ctx.accounts.settler.key(),
    });

    Ok(())
}

pub fn strict_fulfill_v2<'a>(
    ctx: Context<'a, StrictFulfillV2<'a>>,
    quote_hash: [u8; 32],
    issued_at: u64,
    amount: u64,
    deadline: u64,
) -> Result<()> {
    // CORE-2116: settler-allowlist enforcement is toggled — dormant on a fresh redeploy
    // (permissionless, as before), enforced once the admin flips it on. When enforced, the signing
    // settler must be on this proxy's allowlist. Its own markers are settler-scoped. The
    // predecessor's quote-only marker still depends on the predecessor's restricted writer roster.
    // Evaluated BEFORE the amount/quote_hash guards so an unauthorized caller uniformly reverts with
    // UnauthorizedSettler regardless of the other args — matching EVM/Tron, which run the SETTLER_ROLE
    // check first (the pause guard already runs ahead of this via the account constraint).
    if ctx.accounts.protocol_config.enforce_settler_allowlist {
        require!(
            ctx.accounts
                .protocol_config
                .authorized_settlers
                .contains(&ctx.accounts.settler.key()),
            ErrorCode::UnauthorizedSettler
        );
    }

    require!(amount > 0, ErrorCode::AmountCannotBeZero);
    // CORE-2116: reject an empty quote hash so the zero-slot strict marker can't be consumed.
    require!(quote_hash != [0u8; 32], ErrorCode::QuoteHashCannotBeEmpty);
    check_recipient(&ctx.accounts.to)?;

    // A prior deployment may have used either marker layout. Checking both read-only accounts
    // before the transfer covers payments already made there. The predecessor does not read
    // this program's marker, so retries and rollback must still preserve each payment's proxy.
    let predecessor = ctx.accounts.protocol_config.predecessor_proxy;
    for marker in [
        &ctx.accounts.legacy_strict_fulfillment,
        &ctx.accounts.predecessor_strict_fulfillment,
    ] {
        require!(
            marker.owner != &predecessor || marker.data_is_empty(),
            ErrorCode::AlreadyFulfilled
        );
    }

    // Idempotency per settler: one strict fulfillment per (quote_hash, settler).
    // A different signer on this proxy can only write its own slot. The predecessor's quote-only
    // marker above has no signer in its seeds, so the cutover keeps the predecessor restricted.
    require!(
        !ctx.accounts.strict_fulfillment.fulfilled,
        ErrorCode::AlreadyFulfilled
    );
    ctx.accounts.strict_fulfillment.fulfilled = true;

    let clock = Clock::get()?;
    let now = clock.unix_timestamp.max(0) as u64;

    // Only the time rules. Nothing here needs a replay record: the marker above is permanent and
    // per (quote_hash, settler), the settler signs the transaction, and the runtime refuses a
    // resent one. The marker blocks a second payment of the same quote by this settler regardless
    // of timing. The window keeps the authorization time bounds unchanged.
    check_time_window(issued_at, deadline, now)?;

    let to_balance_before = ctx.accounts.to_ata.amount;
    transfer::transfer_checked(
        ctx.accounts.token_program.to_account_info(),
        ctx.accounts.from_ata.to_account_info(),
        ctx.accounts.mint.to_account_info(),
        ctx.accounts.to_ata.to_account_info(),
        ctx.accounts.settler.to_account_info(),
        ctx.remaining_accounts,
        amount,
        ctx.accounts.mint.decimals,
        &[],
    )?;
    require_exact_credit(&mut ctx.accounts.to_ata, to_balance_before, amount)?;

    emit_cpi!(StrictFulfilled {
        quote_hash,
        to: ctx.accounts.to.key(),
        token: ctx.accounts.mint.key(),
        amount,
        nonce: STRICT_FULFILLED_NONCE_UNUSED,
        issued_at,
        deadline,
        settler: ctx.accounts.settler.key(),
    });

    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct Fulfill<'info> {
    #[account(
        seeds = [ProtocolConfig::SEED],
        bump,
        constraint = !protocol_config.paused @ ErrorCode::ProtocolPaused
    )]
    pub protocol_config: Account<'info, ProtocolConfig>,

    pub settler: Signer<'info>,

    #[account(mut)]
    pub payer: Signer<'info>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = settler,
        associated_token::token_program = token_program,
    )]
    pub from_ata: InterfaceAccount<'info, TokenAccount>,

    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = to,
        associated_token::token_program = token_program,
    )]
    pub to_ata: InterfaceAccount<'info, TokenAccount>,

    /// CHECK: The recipient wallet, validated by `check_recipient`.
    pub to: UncheckedAccount<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(quote_hash: [u8; 32], issued_at: u64, amount: u64, deadline: u64)]
pub struct StrictFulfillV2<'info> {
    #[account(
        seeds = [ProtocolConfig::SEED],
        bump,
        constraint = !protocol_config.paused @ ErrorCode::ProtocolPaused
    )]
    pub protocol_config: Account<'info, ProtocolConfig>,

    pub settler: Signer<'info>,

    #[account(mut)]
    pub payer: Signer<'info>,

    #[account(
        init_if_needed,
        payer = payer,
        space = StrictFulfillment::LEN,
        seeds = [b"strict_fulfilled", quote_hash.as_ref(), settler.key().as_ref()],
        bump
    )]
    pub strict_fulfillment: Account<'info, StrictFulfillment>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = settler,
        associated_token::token_program = token_program,
    )]
    pub from_ata: InterfaceAccount<'info, TokenAccount>,

    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = to,
        associated_token::token_program = token_program,
    )]
    pub to_ata: InterfaceAccount<'info, TokenAccount>,

    /// CHECK: The recipient wallet, validated by `check_recipient`.
    pub to: UncheckedAccount<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,

    /// CHECK: Read-only quote-only marker, pinned by seeds under the configured predecessor.
    #[account(
        seeds = [b"strict_fulfilled", quote_hash.as_ref()],
        bump,
        seeds::program = protocol_config.predecessor_proxy.key()
    )]
    pub legacy_strict_fulfillment: UncheckedAccount<'info>,

    /// CHECK: Read-only quote-and-settler marker, pinned by seeds under the configured predecessor.
    #[account(
        seeds = [b"strict_fulfilled", quote_hash.as_ref(), settler.key().as_ref()],
        bump,
        seeds::program = protocol_config.predecessor_proxy.key()
    )]
    pub predecessor_strict_fulfillment: UncheckedAccount<'info>,
}
