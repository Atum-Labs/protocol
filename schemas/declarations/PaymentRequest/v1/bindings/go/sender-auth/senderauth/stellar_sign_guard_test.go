package senderauth

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"testing"

	stellar "github.com/atum-labs/protocol/contracts/stellar/bindings/go/escrow-encoding/encoding"
	"github.com/stretchr/testify/require"
)

// The Stellar signer refuses, at the signing boundary, any 32 bytes that are not the deposit digest of
// their own message_prehash under the input's network and escrow (CORE-4280). These call the adapter
// and LocalKeySigner directly, with no entry point in front, as an integrator wiring their own
// signing would.

var stellarGuardKey = hex.EncodeToString(bytes.Repeat([]byte{0x77}, 32))

// stellarGuardInput is the fixture's deposit, unsigned, with its signing context.
func stellarGuardInput(t *testing.T) SignedMessageInput {
	t.Helper()
	signed, _, expected, _ := stellarFixture(t)
	signed.Signature = ""
	signed.Payload = nil
	require.Equal(t, "stellar:testnet", signed.Network)
	require.Equal(t, expected.EscrowContract, signed.EscrowContract)
	return signed
}

// stellarTxHash is the shape of a Stellar transaction hash on testnet: sha256 over the network id, the
// ENVELOPE_TYPE_TX discriminant and the transaction body. The body bytes are arbitrary; the point is
// that it is a 32-byte hash a requester could set as message, not a deposit digest.
func stellarTxHash() string {
	networkID := sha256.Sum256([]byte(stellar.PassphraseTestnet))
	payload := append(append(networkID[:], 0, 0, 0, 2), []byte("set_options: add signer GATTACKER... weight 255")...)
	h := sha256.Sum256(payload)
	return "0x" + hex.EncodeToString(h[:])
}

// withPrehashMember returns a copy of in whose message_prehash has member set to value, leaving
// message (the digest of the original) untouched.
func withPrehashMember(t *testing.T, in SignedMessageInput, member, value string) SignedMessageInput {
	t.Helper()
	var root map[string]any
	require.NoError(t, json.Unmarshal([]byte(*in.MessagePrehash), &root))
	require.Contains(t, root, member)
	require.NotEqual(t, value, root[member])
	root[member] = value
	raw, err := json.Marshal(root)
	require.NoError(t, err)
	prehash := string(raw)
	in.MessagePrehash = &prehash
	return in
}

func TestStellarSignSignsTheDepositDigest(t *testing.T) {
	in := stellarGuardInput(t)

	sigHex, err := stellarAdapter{}.Sign(in, stellarGuardKey)
	require.NoError(t, err)
	sig, err := hexToBytes(sigHex)
	require.NoError(t, err)
	msg, err := hexToBytes(in.Message)
	require.NoError(t, err)
	pub := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{0x77}, 32)).Public().(ed25519.PublicKey)
	require.True(t, ed25519.Verify(pub, msg, sig))

	// LocalKeySigner fills the network it is bound to, so the caller supplies only the escrow.
	signer, err := LocalKeySigner("stellar:testnet", stellarGuardKey)
	require.NoError(t, err)
	in.Network = ""
	out, err := signer.Sign(in)
	require.NoError(t, err)
	require.Equal(t, sigHex, out.Signature)
	require.NotEmpty(t, out.DelegateSigner)
}

func TestStellarSignRefusesBytesThatAreNotTheDepositDigest(t *testing.T) {
	base := stellarGuardInput(t)
	otherEscrow := stellarContract(0xc1)
	require.NotEqual(t, otherEscrow, base.EscrowContract)

	cases := []struct {
		name   string
		mutate func(SignedMessageInput) SignedMessageInput
		is     error
		text   string
	}{
		{"a transaction hash as message", func(in SignedMessageInput) SignedMessageInput {
			in.Message = stellarTxHash()
			return in
		}, ErrStellarNotADeposit, ""},
		{"any other 32 bytes", func(in SignedMessageInput) SignedMessageInput {
			in.Message = "0x" + hex.EncodeToString(bytes.Repeat([]byte{0xab}, 32))
			return in
		}, ErrStellarNotADeposit, ""},
		{"the digest under another network passphrase", func(in SignedMessageInput) SignedMessageInput {
			in.Network = "stellar:pubnet"
			return in
		}, ErrStellarNotADeposit, ""},
		{"the digest for another escrow", func(in SignedMessageInput) SignedMessageInput {
			in.EscrowContract = otherEscrow
			return in
		}, ErrStellarNotADeposit, ""},
		{"a tampered amount", func(in SignedMessageInput) SignedMessageInput {
			return withPrehashMember(t, in, "amount", "999999999")
		}, ErrStellarNotADeposit, ""},
		{"a tampered destination", func(in SignedMessageInput) SignedMessageInput {
			return withPrehashMember(t, in, "destination", "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913@0x000000000000000000000000000000000000dead")
		}, ErrStellarNotADeposit, ""},
		{"a tampered depositor", func(in SignedMessageInput) SignedMessageInput {
			return withPrehashMember(t, in, "depositor", stellarAccount(0x42))
		}, ErrStellarNotADeposit, ""},
		{"no network", func(in SignedMessageInput) SignedMessageInput {
			in.Network = ""
			return in
		}, ErrStellarSignContextMissing, ""},
		{"no escrow", func(in SignedMessageInput) SignedMessageInput {
			in.EscrowContract = ""
			return in
		}, ErrStellarSignContextMissing, ""},
		{"no prehash", func(in SignedMessageInput) SignedMessageInput {
			in.MessagePrehash = nil
			return in
		}, nil, "message_prehash"},
		{"a message that is not 32 bytes", func(in SignedMessageInput) SignedMessageInput {
			in.Message = "0x1234"
			return in
		}, nil, "32-byte deposit digest"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			in := tc.mutate(base)
			sig, err := stellarAdapter{}.Sign(in, stellarGuardKey)
			require.Error(t, err)
			require.Empty(t, sig, "nothing is signed")
			if tc.is != nil {
				require.ErrorIs(t, err, tc.is)
			} else {
				require.ErrorContains(t, err, tc.text)
			}
		})
	}
}

func TestStellarLocalKeySignerRefusesBytesThatAreNotTheDepositDigest(t *testing.T) {
	signer, err := LocalKeySigner("stellar:testnet", stellarGuardKey)
	require.NoError(t, err)

	in := stellarGuardInput(t)
	in.Network = ""
	in.Message = stellarTxHash()
	out, err := signer.Sign(in)
	require.ErrorIs(t, err, ErrStellarNotADeposit)
	require.Empty(t, out.Signature)
	require.Empty(t, out.DelegateSigner)

	// A message with no escrow named is not signed: the digest cannot be rebuilt.
	in = stellarGuardInput(t)
	in.EscrowContract = ""
	out, err = signer.Sign(in)
	require.ErrorIs(t, err, ErrStellarSignContextMissing)
	require.Empty(t, out.Signature)

	// A Stellar key bound to testnet is refused a message that names another network, even one whose
	// digest is consistent under that network.
	in = stellarGuardInput(t)
	in.Network = "stellar:pubnet"
	out, err = signer.Sign(in)
	require.ErrorContains(t, err, "the signer is for stellar:testnet")
	require.Empty(t, out.Signature)
}

// stellarReserveInput is a reserve record and its reserve digest under the fixture's escrow, as the
// TS buildReserveMessage emits them for the reserver to sign.
func stellarReserveInput(t *testing.T) SignedMessageInput {
	t.Helper()
	escrow := stellarContract(0xc0)
	domain, err := stellarDomainFor("stellar:testnet", escrow)
	require.NoError(t, err)
	settler, err := stellar.ParseAddress(stellarAccount(0x5e))
	require.NoError(t, err)
	depositID := [32]byte(bytes.Repeat([]byte{0xd2}, 32))
	quoteHash := [32]byte(bytes.Repeat([]byte{0x9a}, 32))
	digest, err := stellar.ComputeReserveHash(stellar.EscrowReserveParams{
		DepositID: depositID, QuoteHash: quoteHash, Settler: settler, SourceAmount: big.NewInt(1250000),
	}, domain)
	require.NoError(t, err)
	raw, err := json.Marshal(map[string]string{
		"deposit_id":    "0x" + hex.EncodeToString(depositID[:]),
		"quote_hash":    "0x" + hex.EncodeToString(quoteHash[:]),
		"settler":       settler.String(),
		"source_amount": "1250000",
	})
	require.NoError(t, err)
	prehash := string(raw)
	return SignedMessageInput{
		Message:        "0x" + hex.EncodeToString(digest[:]),
		MessagePrehash: &prehash,
		Network:        "stellar:testnet",
		EscrowContract: escrow,
	}
}

// The reserver's key signs the escrow's reserve digest through the same adapter, so the guard admits
// the reserve digest of its own record and refuses anything else under a reserve record.
func TestStellarSignAdmitsOnlyTheReserveDigestOfAReserveRecord(t *testing.T) {
	base := stellarReserveInput(t)
	sig, err := stellarAdapter{}.Sign(base, stellarGuardKey)
	require.NoError(t, err)
	require.NotEmpty(t, sig)

	cases := []struct {
		name   string
		mutate func(SignedMessageInput) SignedMessageInput
		is     error
	}{
		{"a transaction hash as message", func(in SignedMessageInput) SignedMessageInput {
			in.Message = stellarTxHash()
			return in
		}, ErrStellarNotAReserve},
		{"a tampered source_amount", func(in SignedMessageInput) SignedMessageInput {
			return withPrehashMember(t, in, "source_amount", "999999999")
		}, ErrStellarNotAReserve},
		{"a tampered settler", func(in SignedMessageInput) SignedMessageInput {
			return withPrehashMember(t, in, "settler", stellarAccount(0x42))
		}, ErrStellarNotAReserve},
		{"another escrow", func(in SignedMessageInput) SignedMessageInput {
			in.EscrowContract = stellarContract(0xc1)
			return in
		}, ErrStellarNotAReserve},
		{"another network passphrase", func(in SignedMessageInput) SignedMessageInput {
			in.Network = "stellar:pubnet"
			return in
		}, ErrStellarNotAReserve},
		{"a tampered deposit_id", func(in SignedMessageInput) SignedMessageInput {
			return withPrehashMember(t, in, "deposit_id", "0x"+hex.EncodeToString(bytes.Repeat([]byte{0xd3}, 32)))
		}, ErrStellarNotAReserve},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sig, err := stellarAdapter{}.Sign(tc.mutate(base), stellarGuardKey)
			require.ErrorIs(t, err, tc.is)
			require.Empty(t, sig)
		})
	}

	var root map[string]any
	require.NoError(t, json.Unmarshal([]byte(*base.MessagePrehash), &root))
	root["memo"] = "x"
	raw, err := json.Marshal(root)
	require.NoError(t, err)
	extra := string(raw)
	in := base
	in.MessagePrehash = &extra
	sig, err = stellarAdapter{}.Sign(in, stellarGuardKey)
	require.ErrorContains(t, err, "must carry exactly")
	require.Empty(t, sig)
}
