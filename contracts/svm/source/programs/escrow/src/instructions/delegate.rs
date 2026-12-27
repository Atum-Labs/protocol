// SPDX-License-Identifier: MIT
use crate::errors::ErrorCode;
use crate::events::{DelegateCreated, DelegateRenounced, DelegateRevoked};
use crate::state::{EscrowDelegate, MintFeeConfig, ProtocolConfig};
use crate::utils::mint::{approval_is_revocable, check_escrowable_mint, check_pinned_delegate};
use anchor_lang::{prelude::*, Ids};
use anchor_spl::{
    associated_token::AssociatedToken,
    token_interface::{self as token, ApproveChecked, Mint, TokenAccount, TokenInterface},
};

#[event_cpi]
#[derive(Accounts)]
pub struct CreateDelegate<'info> {
    /// Protocol configuration - required for pause check
    #[account(
        seeds = [ProtocolConfig::SEED],
        bump,
        constraint = !protocol_config.paused @ ErrorCode::ProtocolPaused
    )]
    pub protocol_config: Account<'info, ProtocolConfig>,
    pub authority: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    /// Mint fee configuration - must exist for allowlist
    /// CHECK: Seeds, owner, and non-empty data ensure the allowlist entry exists. Read in the handler.
    #[account(
        seeds = [MintFeeConfig::SEED, mint.key().as_ref()],
        bump,
        constraint = mint_fee_config.owner == &crate::ID @ ErrorCode::MintNotAllowed,
        constraint = !mint_fee_config.data_is_empty() @ ErrorCode::MintNotAllowed
    )]
    pub mint_fee_config: UncheckedAccount<'info>,
    #[account(
        init,
        payer = payer,
        space = EscrowDelegate::LEN,
        seeds = [b"escrow_delegate", authority.key().as_ref(), mint.key().as_ref()],
        bump
    )]
    pub escrow_delegate: Account<'info, EscrowDelegate>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = authority,
        associated_token::token_program = token_program,
    )]
    pub authority_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct RevokeDelegate<'info> {
    /// Protocol configuration - required for pause check
    #[account(
        seeds = [ProtocolConfig::SEED],
        bump,
        constraint = !protocol_config.paused @ ErrorCode::ProtocolPaused
    )]
    pub protocol_config: Account<'info, ProtocolConfig>,
    #[account(
        mut,
        close = payer,
        seeds = [
            b"escrow_delegate",
            escrow_delegate.authority.as_ref(),
            escrow_delegate.allowed_mint.as_ref(),
        ],
        bump,
        has_one = allowed_mint
    )]
    pub escrow_delegate: Account<'info, EscrowDelegate>,
    #[account(address = escrow_delegate.authority)]
    pub authority: Signer<'info>,
    /// The delegate's mint, which fixes the token program unless the issuer closed it
    /// CHECK: Address and owner only, so a closed mint cannot block closing the record
    #[account(
        constraint = allowed_mint.owner == token_program.key
            || !TokenInterface::ids().contains(allowed_mint.owner)
            @ anchor_lang::error::ErrorCode::ConstraintMintTokenProgram
    )]
    pub allowed_mint: UncheckedAccount<'info>,
    /// The authority's token account where delegation was approved
    /// CHECK: Address only, so a frozen, closed or reassigned account cannot block closing the record
    #[account(
        mut,
        seeds = [
            authority.key().as_ref(),
            token_program.key().as_ref(),
            escrow_delegate.allowed_mint.as_ref(),
        ],
        bump,
        seeds::program = anchor_spl::associated_token::ID
    )]
    pub authority_ata: UncheckedAccount<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct RenounceDelegate<'info> {
    /// Protocol configuration - required for pause check
    #[account(
        seeds = [ProtocolConfig::SEED],
        bump,
        constraint = !protocol_config.paused @ ErrorCode::ProtocolPaused
    )]
    pub protocol_config: Account<'info, ProtocolConfig>,
    #[account(
        mut,
        seeds = [
            b"escrow_delegate",
            escrow_delegate.authority.as_ref(),
            escrow_delegate.allowed_mint.as_ref(),
        ],
        bump
    )]
    pub escrow_delegate: Account<'info, EscrowDelegate>,
    pub delegate_signer: Signer<'info>,
}

// Handlers

pub fn create_delegate(
    ctx: Context<CreateDelegate>,
    delegate_signer: Pubkey,
    remaining_capacity: u64,
    max_transfer_size: u64,
    expiration: u64,
) -> Result<()> {
    // Basic input validation
    require!(remaining_capacity > 0, ErrorCode::DelegateLimitsInvalid);
    require!(max_transfer_size > 0, ErrorCode::DelegateLimitsInvalid);
    require!(
        max_transfer_size <= remaining_capacity,
        ErrorCode::DelegateLimitsInvalid
    );
    require!(
        delegate_signer != Pubkey::default(),
        ErrorCode::InvalidPublicKey
    );

    // Only check expiration after basic validation succeeds
    let now = Clock::get()?.unix_timestamp as u64;
    require!(expiration > now, ErrorCode::Expired);

    // The mint rules `deposit` applies, so no one pays for a record that no deposit could use.
    let live_delegate = check_escrowable_mint(&ctx.accounts.mint.to_account_info())?;
    let mint_fee_config =
        MintFeeConfig::try_deserialize(&mut &ctx.accounts.mint_fee_config.try_borrow_data()?[..])
            .map_err(|_| ErrorCode::MintNotAllowed)?;
    check_pinned_delegate(live_delegate, &mint_fee_config.permanent_delegate)?;

    let delegate = &mut ctx.accounts.escrow_delegate;
    delegate.authority = ctx.accounts.authority.key();
    delegate.delegate_signer = delegate_signer;
    delegate.max_transfer_size = max_transfer_size;
    delegate.remaining_capacity = remaining_capacity;
    delegate.expiration = expiration;
    delegate.allowed_mint = ctx.accounts.mint.key();

    // Delegate SPL tokens to Delegation PDA
    let decimals = ctx.accounts.mint.decimals;
    token::approve_checked(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            ApproveChecked {
                to: ctx.accounts.authority_ata.to_account_info(),
                delegate: ctx.accounts.escrow_delegate.to_account_info(),
                authority: ctx.accounts.authority.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
            },
        ),
        remaining_capacity,
        decimals,
    )?;

    emit_cpi!(DelegateCreated {
        authority: ctx.accounts.authority.key(),
        delegate: ctx.accounts.escrow_delegate.key(),
        delegate_signer,
        mint: ctx.accounts.mint.key(),
        remaining_capacity,
        max_transfer_size,
        expiration,
    });

    Ok(())
}

pub fn revoke_delegate(ctx: Context<RevokeDelegate>) -> Result<()> {
    let delegate = &ctx.accounts.escrow_delegate;

    // A failed CPI would keep the record open, so revoke only an approval the token program will clear.
    // Closing the record is what stops deposits. A leftover approval has no effect without it.
    if approval_is_revocable(
        &ctx.accounts.authority_ata,
        &delegate.authority,
        &delegate.key(),
    )? {
        token::revoke(CpiContext::new(
            ctx.accounts.token_program.key(),
            token::Revoke {
                source: ctx.accounts.authority_ata.to_account_info(),
                authority: ctx.accounts.authority.to_account_info(),
            },
        ))?;
    }

    emit_cpi!(DelegateRevoked {
        authority: delegate.authority,
        delegate: delegate.key(),
        delegate_signer: delegate.delegate_signer
    });

    Ok(())
}

pub fn renounce_delegate(ctx: Context<RenounceDelegate>) -> Result<()> {
    let d = &mut ctx.accounts.escrow_delegate;
    require_keys_eq!(
        ctx.accounts.delegate_signer.key(),
        d.delegate_signer,
        ErrorCode::Unauthorized
    );
    d.remaining_capacity = 0;
    d.expiration = Clock::get()?.unix_timestamp as u64;

    emit_cpi!(DelegateRenounced {
        authority: d.authority,
        delegate: d.key(),
        delegate_signer: d.delegate_signer
    });
    Ok(())
}
