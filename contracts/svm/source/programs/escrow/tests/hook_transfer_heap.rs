// SPDX-License-Identifier: MIT
//! Heap use of the escrow's transfer helper with long transfer hook lists. The program heap is
//! 32 KiB and never frees, so the counter below adds every allocation and ignores frees.
//! It leaves out Anchor's own allocations. Suite 12 proves the full `release` and `refund`.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::AccountMeta;
use escrow::utils::transfer::transfer_checked;
use spl_token_2022_interface::extension::transfer_hook::TransferHook;
use spl_token_2022_interface::extension::{
    BaseStateWithExtensionsMut, ExtensionType, StateWithExtensionsMut,
};
use spl_token_2022_interface::state::Mint;
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::hint::black_box;

// 32 KiB, less the 8 bytes the bump allocator keeps for its position.
const HEAP_LIMIT: usize = 32 * 1024 - 8;
const RELEASE_ACCOUNTS: usize = 16;

thread_local! {
    static METERING: Cell<bool> = const { Cell::new(false) };
    static USED: Cell<usize> = const { Cell::new(0) };
}

struct BumpMeter;

unsafe impl GlobalAlloc for BumpMeter {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if METERING.try_with(Cell::get).unwrap_or(false) {
            let align = layout.align();
            USED.with(|used| {
                used.set((used.get() + layout.size() + align - 1) & !(align - 1));
            });
        }
        System.alloc(layout)
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }
}

#[global_allocator]
static ALLOCATOR: BumpMeter = BumpMeter;

fn hooked_mint(hook: &Pubkey) -> Vec<u8> {
    let len =
        ExtensionType::try_calculate_account_len::<Mint>(&[ExtensionType::TransferHook]).unwrap();
    let mut data = vec![0u8; len];
    let mut state = StateWithExtensionsMut::<Mint>::unpack_uninitialized(&mut data).unwrap();
    state
        .init_extension::<TransferHook>(true)
        .unwrap()
        .program_id = Some(*hook).try_into().unwrap();
    state.base = Mint {
        decimals: 6,
        is_initialized: true,
        ..Default::default()
    };
    state.pack_base();
    state.init_account_type().unwrap();
    data
}

// The Execute discriminator, the TLV length, then 35 byte entries for fixed read-only accounts.
fn extra_account_list(extras: &[Pubkey]) -> Vec<u8> {
    let mut data = vec![105, 37, 101, 197, 75, 251, 102, 26];
    data.extend_from_slice(&((4 + extras.len() * 35) as u32).to_le_bytes());
    data.extend_from_slice(&(extras.len() as u32).to_le_bytes());
    for extra in extras {
        data.push(0);
        data.extend_from_slice(extra.as_ref());
        data.extend_from_slice(&[0, 0]);
    }
    data
}

// Runs `transfers` transfers against a hook listing `extras` accounts. `passed` of them are given.
fn heap_used(extras: usize, passed: usize, transfers: usize) -> Result<usize> {
    let owner = Pubkey::new_unique();
    let hook = Pubkey::new_unique();
    let mint = Pubkey::new_unique();
    let validation =
        Pubkey::find_program_address(&[b"extra-account-metas", mint.as_ref()], &hook).0;
    let listed: Vec<Pubkey> = (0..extras).map(|_| Pubkey::new_unique()).collect();
    let mut keys = vec![
        Pubkey::new_unique(),
        mint,
        Pubkey::new_unique(),
        Pubkey::new_unique(),
        spl_token_2022_interface::id(),
        validation,
        hook,
    ];
    keys.extend(&listed[..passed]);
    let mut lamports = vec![0u64; keys.len()];
    let mut datas: Vec<Vec<u8>> = vec![vec![]; keys.len()];
    datas[1] = hooked_mint(&hook);
    datas[5] = extra_account_list(&listed);
    let infos: Vec<AccountInfo> = keys
        .iter()
        .zip(lamports.iter_mut())
        .zip(datas.iter_mut())
        .map(|((key, lamports), data)| {
            AccountInfo::new(key, false, true, lamports, data, &owner, false)
        })
        .collect();

    USED.with(|used| used.set(0));
    METERING.with(|m| m.set(true));
    // The entrypoint's account list and its two shared cells per account.
    let accounts = RELEASE_ACCOUNTS + 2 + extras;
    let entry_list = Vec::<AccountInfo<'_>>::with_capacity(accounts);
    for _ in 0..accounts {
        black_box(Box::new([0u64; 4]));
        black_box(Box::new([0u64; 5]));
    }
    let mut result = Ok(());
    for _ in 0..transfers {
        result = transfer_checked(
            infos[4].clone(),
            infos[0].clone(),
            infos[1].clone(),
            infos[2].clone(),
            infos[3].clone(),
            &infos[5..],
            1,
            6,
            &[],
        );
        if result.is_err() {
            break;
        }
        // On chain the CPI helper copies the instruction. The host build does not.
        black_box(Vec::<AccountMeta>::with_capacity(4 + 2 + extras));
        black_box(Vec::<u8>::with_capacity(10));
    }
    METERING.with(|m| m.set(false));
    drop(entry_list);
    result.map(|()| USED.with(Cell::get))
}

#[test]
fn long_hook_lists_fit_the_heap() {
    // Net, fee and surplus in `release` with 8 extras, one transfer in `refund` with 15.
    for (extras, transfers) in [(0, 3), (8, 3), (15, 1)] {
        let used = heap_used(extras, extras, transfers).unwrap();
        println!("{extras} extras x {transfers} transfers: {used} of {HEAP_LIMIT} bytes");
        assert!(used < HEAP_LIMIT, "{extras} extras x {transfers} transfers");
    }
}

#[test]
fn a_listed_account_that_is_not_passed_fails() {
    assert!(heap_used(3, 2, 1).is_err());
}
