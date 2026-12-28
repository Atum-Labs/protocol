// SPDX-License-Identifier: MIT
//! Message hash anchors shared with the Go and TypeScript encoders.
//!
//! The Go `v6_anchors_test.go` and the TypeScript `v6-anchors.test.ts` assert these same literals for
//! these same inputs, so an encoder that drifts from the program fails on its own side. The literals
//! were derived out of band with an independent keccak-256 from the documented layout.

mod hash_anchor_tests {
    use anchor_lang::prelude::Pubkey;
    use escrow::state::ProtocolConfig;
    use escrow::utils::signatures::{
        compute_deposit_hash, compute_destination_hash, compute_refund_hash, compute_release_hash,
        compute_reserve_hash,
    };

    /// `44DjKbs1uV3uq26HjJLY67EXuVvwCbBoSUC2tDBWbkrs`, the program id the encoders' fixture uses.
    const PROGRAM_ID_BYTES: [u8; 32] = [
        0x2d, 0x66, 0x32, 0x5a, 0x15, 0x9b, 0x21, 0x43, 0x3c, 0xa8, 0x18, 0xab, 0x4b, 0x70, 0x51,
        0x9d, 0x16, 0x6c, 0x8c, 0x96, 0x84, 0xdd, 0xd2, 0x18, 0x63, 0x71, 0x47, 0x89, 0x6c, 0x01,
        0x22, 0x38,
    ];
    const DEPOSIT_HASH: [u8; 32] = [0x11; 32];
    const QUOTE_HASH: [u8; 32] = [0x33; 32];

    const RECIPIENT: Pubkey = Pubkey::new_from_array([0x22; 32]);
    const AMOUNT: u64 = 90_000;
    const DESTINATION: &str = "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913@0xc0ffee254729296a45a3885639ac7e10f9d54979";

    /// The version the program stamps, and its anchor for each operation.
    const VERSION: u8 = 6;
    const DEPOSIT_ANCHOR: &str = "fb73a17bfcf4855a86663bf2abdbd983bcca1c1db180a7a67ba24267c927d974";
    const RESERVE_ANCHOR: &str = "cb149f5fd42403697dae16cf7882051eab27f33e5f076d4f564fdfd32314b840";
    const RELEASE_ANCHOR: &str = "26c751d285d2eafdeaa7a94f15e059f9c5b11fcd4b0f4d044836368e28ca1c89";
    const REFUND_ANCHOR: &str = "175666ca2dd6199ea42fb37be585734ed62190af3b707983d009067ce2c31778";

    /// The refund layout did not change at versions 3 to 6, so the program still reproduces the
    /// hashes of the versions deployed escrows stamp.
    const EARLIER_REFUND_ANCHORS: [(u8, &str); 2] = [
        (
            3,
            "749ed0f68c7e49b52dca8479aa0dfb9a61d355754fb6ed2ff432a2367175f594",
        ),
        (
            5,
            "584a935d3088e3f30b1a47a4ac453f9a15f190b0a069781f69804af5a0995123",
        ),
    ];

    fn test_cluster_config(version: u8) -> ProtocolConfig {
        let mut cluster_id = [0u8; 32];
        cluster_id[..4].copy_from_slice(b"test");
        ProtocolConfig {
            default_admin: Pubkey::default(),
            token_config_authority: Pubkey::default(),
            treasurer: Pubkey::default(),
            pauser: Pubkey::default(),
            paused: false,
            cluster_id,
            signature_domain_version: version,
            default_admin_delay_seconds: 0,
            pending_default_admin: None,
            pending_default_admin_accept_after_ts: None,
        }
    }

    fn hex32(bytes: [u8; 32]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn fixture_uses_the_declared_program_id_and_current_version() {
        assert_eq!(
            escrow::ID,
            Pubkey::new_from_array(PROGRAM_ID_BYTES),
            "the shared anchors were derived for a different program id than declare_id!"
        );
        assert_eq!(
            ProtocolConfig::CURRENT_SIGNATURE_DOMAIN_VERSION,
            VERSION,
            "no shared anchors at the current domain version; derive them out of band and add them \
             to the Rust, Go and TypeScript suites together"
        );
    }

    #[test]
    fn every_operation_matches_the_shared_encoder_anchor() {
        let cfg = test_cluster_config(VERSION);
        let deposit = compute_deposit_hash(
            &cfg,
            [0x44; 32],
            compute_destination_hash(DESTINATION),
            Pubkey::from_str_const("So11111111111111111111111111111111111111112"),
            Pubkey::from_str_const("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
            1_000_000,
            Pubkey::new_from_array([0x55; 32]),
            Pubkey::new_from_array([0x66; 32]),
            0x0000_0001_0000_0007,
            1_700_000_000,
            1_700_000_128,
        );
        let reserve = compute_reserve_hash(&cfg, RECIPIENT, DEPOSIT_HASH, QUOTE_HASH, AMOUNT);
        let release = compute_release_hash(&cfg, DEPOSIT_HASH, QUOTE_HASH, RECIPIENT, AMOUNT);
        let refund = compute_refund_hash(&cfg, DEPOSIT_HASH, QUOTE_HASH);
        for (operation, hash, anchor) in [
            ("deposit", deposit, DEPOSIT_ANCHOR),
            ("reserve", reserve, RESERVE_ANCHOR),
            ("release", release, RELEASE_ANCHOR),
            ("refund", refund, REFUND_ANCHOR),
        ] {
            assert_eq!(
                hex32(hash),
                anchor,
                "the program and the encoders disagree on the {operation} hash; re-derive out of \
                 band, never copy the computed value in"
            );
        }
    }

    #[test]
    fn refund_hash_matches_the_earlier_versions() {
        for (version, anchor) in EARLIER_REFUND_ANCHORS {
            let refund =
                compute_refund_hash(&test_cluster_config(version), DEPOSIT_HASH, QUOTE_HASH);
            assert_eq!(hex32(refund), anchor, "domain version {version}");
        }
    }
}
