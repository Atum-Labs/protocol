package ldverification

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	lddataintegrity "github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// prepareFixture is a payer's signer and a payment request whose sender_auth it has signed.
func prepareFixture(t *testing.T) (lddataintegrity.Secp256k1Signer, map[string]any, SignOptions) {
	t.Helper()
	priv, err := crypto.HexToECDSA("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
	if err != nil {
		t.Fatal(err)
	}
	signer, err := lddataintegrity.NewECDSASigner(priv)
	if err != nil {
		t.Fatal(err)
	}
	address := strings.ToLower(crypto.PubkeyToAddress(priv.PublicKey).Hex())
	doc := map[string]any{
		"version":    "1.0",
		"request_id": "req-prepare-proof",
		"source": map[string]any{
			"asset_identifier": "eip155:1/erc20:0xA0b86a33E6441E13acB9c4A4948ee8C4605A6a5A",
			"account":          address,
		},
		"destination": []any{map[string]any{
			"asset_identifier": "eip155:1/erc20:0xbbb",
			"account":          "0x0000000000000000000000000000000000000002",
		}},
		"fulfillment_amount":      "1000000",
		"quote_deadline":          "2030-01-01T00:00:00Z",
		"fulfillment_deadline":    "2030-01-02T00:00:00Z",
		"escrow_contract_address": "0x0000000000000000000000000000000000000003",
		"fulfillment_verifier":    map[string]any{"account": "0x0000000000000000000000000000000000000004", "endpoint": "https://veri-fill.example.com"},
		"sender_auth": map[string]any{
			"message_scheme": "EVM_PERMIT2",
			"signed_messages": []any{map[string]any{
				"message":         "0x" + strings.Repeat("ab", 32),
				"message_prehash": "{}",
				"signature":       "0x" + strings.Repeat("11", 65),
			}},
		},
	}
	return signer, doc, SignOptions{
		VerificationMethod: "did:pkh:eip155:1:" + address + "#blockchainAccountId",
		ProofPurpose:       "assertionMethod",
		Created:            time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC),
	}
}

func TestPreparePaymentRequestProof_AssemblesWhatSignPaymentRequestProduces(t *testing.T) {
	signer, doc, opts := prepareFixture(t)
	want, err := SignPaymentRequestWithSigner(doc, signer, opts)
	if err != nil {
		t.Fatal(err)
	}

	prepared, err := PreparePaymentRequestProof(doc, opts)
	if err != nil {
		t.Fatalf("PreparePaymentRequestProof: %v", err)
	}
	sig, err := signer.SignDigest(prepared.SigningInput())
	if err != nil {
		t.Fatal(err)
	}
	got, err := prepared.Assemble(sig)
	if err != nil {
		t.Fatalf("Assemble: %v", err)
	}
	if string(got) != string(want) {
		t.Fatalf("assembled request differs from SignPaymentRequest's\n got=%s\nwant=%s", got, want)
	}
}

// The caller already holds the request, so it adds the proof to its own body, which names no
// @context, and writes proof.jws from its documented form: the header below, "..", and the
// unpadded base64url of r || s || v with v 27 or 28. The header is a literal on purpose.
func TestPreparedPaymentRequest_UnsignedProofCompletesTheCallersOwnBody(t *testing.T) {
	signer, doc, opts := prepareFixture(t)
	prepared, err := PreparePaymentRequestProof(doc, opts)
	if err != nil {
		t.Fatal(err)
	}
	proof := prepared.UnsignedProof()
	if _, has := proof["jws"]; has {
		t.Fatalf("the unsigned proof carries a jws: %v", proof)
	}
	sig, err := signer.SignDigest(prepared.SigningInput())
	if err != nil {
		t.Fatal(err)
	}
	sig[64] += 27
	proof["jws"] = "eyJhbGciOiJFUzI1NkstUiIsImI2NCI6ZmFsc2UsImNyaXQiOlsiYjY0Il19.." + base64.RawURLEncoding.EncodeToString(sig)
	doc["proof"] = proof
	body, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}

	got, err := RecoverSignerIdentity(body, "eip155:1")
	if err != nil {
		t.Fatalf("RecoverSignerIdentity: %v", err)
	}
	if want := doc["source"].(map[string]any)["account"].(string); !strings.EqualFold(got, want) {
		t.Fatalf("the body recovers to %s, want %s", got, want)
	}

	if again := prepared.UnsignedProof(); again["jws"] != nil {
		t.Fatal("writing to the returned proof changed the prepared one")
	}
}

// Why a proof can't be prepared along with the payment: its digest covers the sender_auth
// signature, which request_hash, the presentation's challenge, leaves out.
func TestPreparePaymentRequestProof_CoversTheSenderAuthSignature(t *testing.T) {
	digestAndHash := func(signature string) ([]byte, string) {
		_, doc, opts := prepareFixture(t)
		doc["sender_auth"].(map[string]any)["signed_messages"].([]any)[0].(map[string]any)["signature"] = signature
		prepared, err := PreparePaymentRequestProof(doc, opts)
		if err != nil {
			t.Fatal(err)
		}
		body, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		requestHash, err := ComputeRequestHash(body)
		if err != nil {
			t.Fatal(err)
		}
		return prepared.SigningInput(), requestHash
	}
	digest, hash := digestAndHash("0x" + strings.Repeat("11", 65))
	otherDigest, otherHash := digestAndHash("0x" + strings.Repeat("22", 65))
	if bytes.Equal(digest, otherDigest) {
		t.Error("another sender_auth signature gives the same proof digest")
	}
	if hash != otherHash {
		t.Errorf("request_hash depends on the sender_auth signature: %s, %s", hash, otherHash)
	}
}

func TestPreparedPaymentRequest_AssembleRefusesAMalformedSignature(t *testing.T) {
	_, doc, opts := prepareFixture(t)
	prepared, err := PreparePaymentRequestProof(doc, opts)
	if err != nil {
		t.Fatal(err)
	}
	if out, err := prepared.Assemble(make([]byte, 64)); !errors.Is(err, lddataintegrity.ErrMalformedProof) {
		t.Fatalf("got %s, %v; want ErrMalformedProof", out, err)
	}
}

// strangerSignature signs digest with a key that is not the fixture's.
func strangerSignature(t *testing.T, digest []byte) []byte {
	t.Helper()
	priv, err := crypto.HexToECDSA(strings.Repeat("42", 32))
	if err != nil {
		t.Fatal(err)
	}
	sig, err := crypto.Sign(digest, priv)
	if err != nil {
		t.Fatal(err)
	}
	return sig
}

func TestPreparedPaymentRequest_AssembleRefusesASignatureThePayerDidNotMakeOverSigningInput(t *testing.T) {
	signer, doc, opts := prepareFixture(t)
	prepared, err := PreparePaymentRequestProof(doc, opts)
	if err != nil {
		t.Fatal(err)
	}
	digest := prepared.SigningInput()
	prefixed, err := signer.SignDigest(crypto.Keccak256([]byte("\x19Ethereum Signed Message:\n32"), digest))
	if err != nil {
		t.Fatal(err)
	}
	for name, sig := range map[string][]byte{
		"another key":        strangerSignature(t, digest),
		"a prefixed message": prefixed,
	} {
		if out, err := prepared.Assemble(sig); !errors.Is(err, ErrProofSignerMismatch) {
			t.Errorf("%s: got %s, %v; want ErrProofSignerMismatch", name, out, err)
		}
	}
}

func TestPreparedPaymentRequest_AssembleChecksATronPayer(t *testing.T) {
	signer, doc, opts := prepareFixture(t)
	account := common.HexToAddress(doc["source"].(map[string]any)["account"].(string))
	opts.VerificationMethod = "did:pkh:tron:0x2b6653dc:" + evmHashToTronBase58(account) + "#blockchainAccountId"
	prepared, err := PreparePaymentRequestProof(doc, opts)
	if err != nil {
		t.Fatal(err)
	}
	sig, err := signer.SignDigest(prepared.SigningInput())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := prepared.Assemble(sig); err != nil {
		t.Errorf("the payer's signature: %v", err)
	}
	if _, err := prepared.Assemble(strangerSignature(t, prepared.SigningInput())); !errors.Is(err, ErrProofSignerMismatch) {
		t.Errorf("another key: %v, want ErrProofSignerMismatch", err)
	}
}

// Whoever waits for a remote signature may try to store the prepared value. Without an error it
// would store {} and find out when the signature arrives.
func TestPreparedPaymentRequest_RefusesToBeMarshaled(t *testing.T) {
	_, doc, opts := prepareFixture(t)
	prepared, err := PreparePaymentRequestProof(doc, opts)
	if err != nil {
		t.Fatal(err)
	}
	for name, v := range map[string]any{"pointer": prepared, "value": *prepared} {
		if out, err := json.Marshal(v); err == nil || !strings.Contains(err.Error(), "UnsignedProof") {
			t.Errorf("%s: got %s, %v; want an error naming what to store", name, out, err)
		}
	}
}

func TestPreparedPaymentRequest_ZeroValueReturnsAnError(t *testing.T) {
	var zero PreparedPaymentRequest
	if out, err := zero.Assemble(strangerSignature(t, make([]byte, 32))); !errors.Is(err, errNotPrepared) {
		t.Errorf("Assemble: got %s, %v; want errNotPrepared", out, err)
	}
}

// The digest covers the canonical @context, and a verifier hashes the one the request carries.
func TestPreparedPaymentRequest_UnsignedProofNeedsTheCanonicalContext(t *testing.T) {
	signer, doc, opts := prepareFixture(t)
	prepared, err := PreparePaymentRequestProof(doc, opts)
	if err != nil {
		t.Fatal(err)
	}
	sig, err := signer.SignDigest(prepared.SigningInput())
	if err != nil {
		t.Fatal(err)
	}
	proof := prepared.UnsignedProof()
	if proof["jws"], err = lddataintegrity.Secp256k1ProofJWS(sig); err != nil {
		t.Fatal(err)
	}
	doc["proof"] = proof
	for _, tc := range []struct {
		name     string
		context  any
		recovers bool
	}{
		{"the canonical context", []any{paymentRequestContextURL, secp256k1Recovery2020V2CtxURL}, true},
		{"only the suite context", secp256k1Recovery2020V2CtxURL, false},
	} {
		doc["@context"] = tc.context
		body, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		got, err := RecoverSignerIdentity(body, "eip155:1")
		payer := doc["source"].(map[string]any)["account"].(string)
		if recovers := err == nil && strings.EqualFold(got, payer); recovers != tc.recovers {
			t.Errorf("%s: recovered %s, %v; recovers the payer = %v, want %v", tc.name, got, err, recovers, tc.recovers)
		}
	}
}
