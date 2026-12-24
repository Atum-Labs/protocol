package svm_escrow_encoding

import (
	"encoding/hex"
	"errors"
	"testing"
)

const v6Destination = "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913@0xc0ffee254729296a45a3885639ac7e10f9d54979"

func v6Domain(t *testing.T, version uint8) EscrowDomain {
	t.Helper()
	domain, err := NewEscrowDomain("test", version, pubkeyFromHex(t, "2d66325a159b21433ca818ab4b70519d166c8c9684ddd218637147896c012238"))
	if err != nil {
		t.Fatalf("domain: %v", err)
	}
	return domain
}

// TestVersion6Anchors pins every operation at the domain version the v5 escrow stamps. The program
// reproduces the same literals in contracts/svm/source/programs/escrow/tests/encoder_anchors.rs and the
// TypeScript encoder pins them too. They were derived with an independent keccak-256: on a mismatch
// re-derive out of band, never paste the computed value in.
func TestVersion6Anchors(t *testing.T) {
	domain := v6Domain(t, 6)
	depositHash, quoteHash, recipient := v2Fill(0x11), v2Fill(0x33), createFilledPubkey(0x22)
	for _, c := range []struct {
		name, want string
		got        func() ([32]byte, error)
	}{
		{"deposit", "fb73a17bfcf4855a86663bf2abdbd983bcca1c1db180a7a67ba24267c927d974", func() ([32]byte, error) {
			return ComputeDepositHashV2(EscrowDepositParams{
				DepositRequestHash: v2Fill(0x44),
				Depositor:          pubkeyFromHex(t, "069b8857feab8184fb687f634618c035dac439dc1aeb3b5598a0f00000000001"),
				Mint:               pubkeyFromHex(t, "c6fa7af3bedbad3a3d65f36aabc97431b1bbe4c2d2f6e0e47ca60203452f5d61"),
				Amount:             1_000_000,
				Reserver:           createFilledPubkey(0x55),
				Releaser:           createFilledPubkey(0x66),
				Nonce:              0x0000_0001_0000_0007,
				IssuedAt:           1_700_000_000,
				Deadline:           1_700_000_128,
			}, v6Destination, domain)
		}},
		{"reserve", "cb149f5fd42403697dae16cf7882051eab27f33e5f076d4f564fdfd32314b840", func() ([32]byte, error) {
			return ComputeReserveHashV3(EscrowReserveParams{DepositHash: depositHash, Recipient: recipient}, quoteHash, 90_000, domain)
		}},
		{"release", "26c751d285d2eafdeaa7a94f15e059f9c5b11fcd4b0f4d044836368e28ca1c89", func() ([32]byte, error) {
			return ComputeReleaseHashV3(EscrowReleaseParams{DepositHash: depositHash}, quoteHash, recipient, 90_000, domain)
		}},
		{"refund", "175666ca2dd6199ea42fb37be585734ed62190af3b707983d009067ce2c31778", func() ([32]byte, error) {
			return ComputeRefundHashV2(EscrowRefundParams{DepositHash: depositHash}, quoteHash, domain)
		}},
	} {
		got, err := c.got()
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if hex.EncodeToString(got[:]) != c.want {
			t.Errorf("%s anchor mismatch:\n got  %x\n want %s", c.name, got, c.want)
		}
	}
}

func TestComputeReleaseHashV3_BindsRecipientAndAmount(t *testing.T) {
	domain := v6Domain(t, 6)
	seen := map[[32]byte]string{}
	for _, c := range []struct {
		name      string
		recipient Pubkey
		amount    uint64
	}{
		{"base", createFilledPubkey(0x22), 90_000},
		{"other recipient", createFilledPubkey(0x23), 90_000},
		{"other amount", createFilledPubkey(0x22), 90_001},
	} {
		got, err := ComputeReleaseHashV3(EscrowReleaseParams{DepositHash: v2Fill(0x11)}, v2Fill(0x33), c.recipient, c.amount, domain)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if other, dup := seen[got]; dup {
			t.Errorf("%s hashes the same as %s", c.name, other)
		}
		seen[got] = c.name
	}
}

// Each release layout belongs to its own domain versions, so a signer that picks the wrong one gets an
// error here instead of a signature the program refuses.
func TestReleaseHash_RefusesTheOtherLayoutsVersions(t *testing.T) {
	params := EscrowReleaseParams{DepositHash: v2Fill(0x11)}
	for version := uint8(3); version <= 7; version++ {
		domain := v6Domain(t, version)
		_, v2Err := ComputeReleaseHashV2(params, v2Fill(0x33), domain)
		_, v3Err := ComputeReleaseHashV3(params, v2Fill(0x33), createFilledPubkey(0x22), 90_000, domain)
		accepted, refused := v2Err, v3Err
		if version >= 6 {
			accepted, refused = v3Err, v2Err
		}
		if accepted != nil {
			t.Errorf("version %d: its own layout returned %v", version, accepted)
		}
		if !errors.Is(refused, ErrInvalidEscrowDomain) {
			t.Errorf("version %d: the other layout returned %v, want ErrInvalidEscrowDomain", version, refused)
		}
	}
}
