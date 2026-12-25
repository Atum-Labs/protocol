package senderauth

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// reserveAuthVectors is the shared fixture at PaymentRequest/v1/conformance/reserve-auth-vectors.json.
type reserveAuthVectors struct {
	Comment string            `json:"_comment"`
	Signers map[string]string `json:"signers"`
	Vectors []struct {
		Name    string `json:"name"`
		Comment string `json:"_comment"`
		Input   struct {
			Auth     ReserveAuth             `json:"auth"`
			Expected ReserveAuthExpectations `json:"expected"`
		} `json:"input"`
		Offline bool              `json:"offline"`
		Chain   *fakeChain        `json:"chain"`
		Result  ReserveAuthResult `json:"result"`
		Calls   []checkerCall     `json:"calls"`
	} `json:"vectors"`
}

func readReserveAuthVectors(t *testing.T) reserveAuthVectors {
	t.Helper()
	raw, err := os.ReadFile(conformancePath("reserve-auth-vectors.json"))
	require.NoError(t, err)
	var v reserveAuthVectors
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	require.NoError(t, dec.Decode(&v))
	require.NotEmpty(t, v.Vectors)
	return v
}

// The shared vectors the TypeScript suite also asserts. Mirrors TS reserve-auth.test.ts.
func TestReserveAuthVectors(t *testing.T) {
	v := readReserveAuthVectors(t)
	names := map[string]bool{}
	ran := 0
	for _, c := range v.Vectors {
		require.False(t, names[c.Name], "%s names two vectors", c.Name)
		names[c.Name] = true
		t.Run(c.Name, func(t *testing.T) {
			ran++
			var checker DepositorSignatureChecker
			fake := &fakeChecker{}
			if c.Chain != nil {
				fake.chain = *c.Chain
			}
			if !c.Offline {
				checker = fake
			}
			got := VerifyReserveAuth(context.Background(), c.Input.Auth, c.Input.Expected, checker)
			assert.Equal(t, c.Result, got, "Go and TypeScript must return the same result")
			want := c.Calls
			if want == nil {
				want = []checkerCall{}
			}
			if fake.calls == nil {
				fake.calls = []checkerCall{}
			}
			assert.Equal(t, want, fake.calls, "the checker calls, in order")
		})
	}
	if flag.Lookup("test.run").Value.String() == "" {
		require.Equal(t, len(v.Vectors), ran, "every vector ran")
	}
}

// Every field of the reserve witness has a refusal of its own on every chain, from the prehash and
// from the expectations.
func TestReserveAuthVectorsCoverEveryFieldPerChain(t *testing.T) {
	v := readReserveAuthVectors(t)
	names := map[string]ReserveAuthReason{}
	for _, c := range v.Vectors {
		names[c.Name] = c.Result.Reason
	}
	for _, chain := range []string{"evm", "tron"} {
		for field, reason := range map[string]ReserveAuthReason{
			"depositId": ReserveReasonDepositIDMismatch, "quoteHash": ReserveReasonQuoteHashMismatch,
			"settler": ReserveReasonSettlerMismatch, "sourceAmount": ReserveReasonSourceAmountMismatch,
		} {
			assert.Equal(t, reason, names[chain+"-prehash-"+field+"-tampered"], "%s %s prehash", chain, field)
			assert.Equal(t, reason, names[chain+"-expected-"+field+"-differs"], "%s %s expected", chain, field)
		}
		assert.Equal(t, ReserveReasonMessageMismatch, names[chain+"-message-for-another-settler"], chain)
		assert.Equal(t, ReserveReasonSignerMismatch, names[chain+"-signed-by-another-key"], chain)
	}
	for field, reason := range map[string]ReserveAuthReason{
		"depositId": ReserveReasonDepositIDMismatch, "quoteHash": ReserveReasonQuoteHashMismatch,
		"settler": ReserveReasonSettlerMismatch, "sourceAmount": ReserveReasonSourceAmountMismatch,
	} {
		assert.Equal(t, reason, names["solana-record-"+field+"-tampered"], "solana %s record", field)
		assert.Equal(t, reason, names["solana-expected-"+field+"-differs"], "solana %s expected", field)
	}
	assert.Equal(t, ReserveReasonMessageMismatch, names["solana-message-for-another-settler"])
	assert.Equal(t, ReserveReasonSignerMismatch, names["solana-signed-by-another-key"])
	for field, reason := range map[string]ReserveAuthReason{
		"depositId": ReserveReasonDepositIDMismatch, "quoteHash": ReserveReasonQuoteHashMismatch,
		"settler": ReserveReasonSettlerMismatch, "sourceAmount": ReserveReasonSourceAmountMismatch,
	} {
		assert.Equal(t, reason, names["stellar-record-"+field+"-tampered"], "stellar %s record", field)
		assert.Equal(t, reason, names["stellar-expected-"+field+"-differs"], "stellar %s expected", field)
	}
	assert.Equal(t, ReserveReasonMessageMismatch, names["stellar-message-for-another-settler"])
	assert.Equal(t, ReserveReasonSignerMismatch, names["stellar-signed-by-another-key"])
	// The rows that hold the off-chain check to the escrow's strict ed25519 rule, its key and amount bounds,
	// and a C... reserver to a refusal of the signature that the verifier's own values come before.
	for name, reason := range map[string]ReserveAuthReason{
		"stellar-non-canonical-s":                        ReserveReasonSignerMismatch,
		"stellar-small-order-reserver":                   ReserveReasonSignerMismatch,
		"stellar-small-order-r":                          ReserveReasonSignerMismatch,
		"stellar-reserver-contract-rejected":             ReserveReasonContractSignatureRejected,
		"stellar-reserver-contract-message-mismatch":     ReserveReasonMessageMismatch,
		"stellar-reserver-contract-prehash-mismatch":     ReserveReasonSourceAmountMismatch,
		"stellar-reserver-contract-short-signature":      ReserveReasonContractSignatureRejected,
		"stellar-reserver-contract-amount-misconfigured": ReserveReasonVerifierMisconfigured,
		"stellar-reserver-zero-contract-misconfigured":   ReserveReasonVerifierMisconfigured,
		"stellar-source-amount-i128-max-verified":        ReserveReasonVerified,
		"stellar-source-amount-over-i128-misconfigured":  ReserveReasonVerifierMisconfigured,
		"stellar-pubnet-verified":                        ReserveReasonVerified,
		"stellar-reserver-lowercase-misconfigured":       ReserveReasonVerifierMisconfigured,
		"stellar-settler-bad-checksum-misconfigured":     ReserveReasonVerifierMisconfigured,
		"stellar-record-amount-leading-zero":             ReserveReasonSourceAmountMismatch,
	} {
		assert.Equal(t, reason, names[name], name)
	}
}

// Each verified Stellar row signs one of the contract's reserve cases, which the Rust, Go and TS
// encoders pin. Mirrors the TS "anchors the verified Stellar vectors to the contract's reserve cases".
func TestReserveAuthStellarAnchorsAreTheContractVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "..", "..", "..", "contracts", "stellar", "conformance", "vectors.json"))
	require.NoError(t, err)
	type contractCase struct {
		Name       string            `json:"name"`
		Network    string            `json:"network"`
		ContractID string            `json:"contractId"`
		Input      map[string]string `json:"input"`
		Digest     string            `json:"digest"`
	}
	var fixture struct {
		Cases []contractCase `json:"cases"`
	}
	require.NoError(t, json.Unmarshal(raw, &fixture))
	networks := map[string]string{"testnet": "stellar:testnet", "public": "stellar:pubnet"}
	vectors := readReserveAuthVectors(t).Vectors
	rows := map[string]int{}
	for i, c := range vectors {
		rows[c.Name] = i
	}
	for row, name := range map[string]string{
		"stellar-verified":                        "reserve/base",
		"stellar-contract-settler-verified":       "reserve/settler-is-contract",
		"stellar-source-amount-i128-max-verified": "reserve/max-source-amount-i128",
		"stellar-pubnet-verified":                 "reserve/change-network",
	} {
		t.Run(row, func(t *testing.T) {
			i := slices.IndexFunc(fixture.Cases, func(c contractCase) bool { return c.Name == name })
			require.GreaterOrEqual(t, i, 0, "%s is not in the contract fixture", name)
			anchor := fixture.Cases[i]
			j, ok := rows[row]
			require.True(t, ok, "%s is not in the fixture", row)
			require.Contains(t, networks, anchor.Network)
			e := vectors[j].Input.Expected
			assert.Equal(t, "0x"+anchor.Digest, vectors[j].Input.Auth.Message)
			assert.Equal(t, networks[anchor.Network], e.Network)
			assert.Equal(t, anchor.ContractID, e.EscrowContract)
			assert.Equal(t, "0x"+anchor.Input["depositId"], e.DepositID)
			assert.Equal(t, "0x"+anchor.Input["quoteHash"], e.QuoteHash)
			assert.Equal(t, anchor.Input["settler"], e.Settler)
			assert.Equal(t, anchor.Input["sourceAmount"], e.SourceAmount)
		})
	}
}

// The Solana vectors sign the frozen V5 reserve anchor that the encoders and the program pin
// (contracts/svm/bindings/go/escrow-encoding/encoding/v3_sourceamount_test.go).
func TestReserveAuthSolanaAnchorIsTheFrozenV5Hash(t *testing.T) {
	for _, c := range readReserveAuthVectors(t).Vectors {
		if c.Name == "solana-verified" {
			assert.Equal(t, "0xd9f194eb2cdbbb060453ee08633a736adbbdb5efd7bf680de0997b18b145daf4", c.Input.Auth.Message)
			return
		}
	}
	t.Fatal("solana-verified is not in the fixture")
}

// The EVM anchor is the reserve the Foundry test runs through the real escrow.
func TestReserveAuthEVMAnchorIsTheContractBoundVector(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "..", "..", "..", "contracts", "evm", "conformance", "direct-deposit-vectors.json"))
	require.NoError(t, err)
	var dd struct {
		ChainID   int64  `json:"chainID"`
		Escrow    string `json:"escrow"`
		DepositID string `json:"depositId"`
		Reserve   struct {
			QuoteHash        string `json:"quoteHash"`
			Settler          string `json:"settler"`
			SourceAmount     string `json:"sourceAmount"`
			ReserveSignature string `json:"reserveSignature"`
		} `json:"reserve"`
	}
	require.NoError(t, json.Unmarshal(raw, &dd))
	v := readReserveAuthVectors(t)
	for _, c := range v.Vectors {
		if c.Name != "evm-eoa-verified" {
			continue
		}
		e := c.Input.Expected
		assert.Equal(t, "eip155:31337", e.Network)
		assert.Equal(t, int64(31337), dd.ChainID)
		assert.True(t, strings.EqualFold(dd.Escrow, e.EscrowContract))
		assert.Equal(t, dd.DepositID, e.DepositID)
		assert.Equal(t, dd.Reserve.QuoteHash, e.QuoteHash)
		assert.True(t, strings.EqualFold(dd.Reserve.Settler, e.Settler))
		assert.Equal(t, dd.Reserve.SourceAmount, e.SourceAmount)
		assert.Equal(t, dd.Reserve.ReserveSignature, c.Input.Auth.Signature)
		return
	}
	t.Fatal("evm-eoa-verified is not in the fixture")
}

// The two length cases the fixture leaves to the suites, on evm-contract-magic-verified: a signature
// exactly the depositor rule's bound is passed through whole, one a byte longer is refused before
// any chain read. Mirrors the TS "the signature length bound".
func TestReserveAuthSignatureLengthBound(t *testing.T) {
	bound := readDepositorSignatureVectors(t).SignatureMaxLength
	v := readReserveAuthVectors(t)
	i := -1
	for j, c := range v.Vectors {
		if c.Name == "evm-contract-magic-verified" {
			i = j
		}
	}
	require.GreaterOrEqual(t, i, 0)
	base := v.Vectors[i]
	atBound := "0x" + strings.Repeat("ab", (bound-2)/2)

	fake := &fakeChecker{chain: *base.Chain}
	auth := base.Input.Auth
	auth.Signature = atBound
	got := VerifyReserveAuth(context.Background(), auth, base.Input.Expected, fake)
	assert.Equal(t, ReserveReasonVerified, got.Reason)
	require.Len(t, fake.calls, 2)
	assert.Equal(t, atBound, fake.calls[1].Signature)

	fake = &fakeChecker{chain: *base.Chain}
	auth.Signature = atBound + "ab"
	got = VerifyReserveAuth(context.Background(), auth, base.Input.Expected, fake)
	assert.Equal(t, ReserveAuthResult{Path: PathNone, Reason: ReserveReasonMalformed, Detail: "the signature is longer than 65536 characters"}, got)
	assert.Empty(t, fake.calls)
}
