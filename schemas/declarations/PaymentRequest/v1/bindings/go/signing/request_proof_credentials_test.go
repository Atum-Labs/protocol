package ldverification

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

type requestProofCredentialsVectors struct {
	Request   map[string]any `json:"request"`
	Secp256k1 struct {
		SigningInput string         `json:"signing_input"`
		Proof        map[string]any `json:"proof"`
	} `json:"secp256k1"`
	Ed25519 struct {
		Proof map[string]any `json:"proof"`
	} `json:"ed25519"`
}

func readRequestProofCredentialsVectors(t *testing.T) requestProofCredentialsVectors {
	t.Helper()
	path := filepath.Join(conformanceFixturesDir(t), "..", "request-proof-credentials-vectors.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var v requestProofCredentialsVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}
	return v
}

// withProof is the request with its credentials and the given proof, as it reaches a verifier.
func (v requestProofCredentialsVectors) withProof(t *testing.T, proof map[string]any) []byte {
	t.Helper()
	doc := map[string]any{"proof": proof}
	for k, m := range v.Request {
		doc[k] = m
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// A request's proof leaves out presentation, verifiableCredential, originator_auth and
// sender_auth.verifiable_credential. The TS conformance.test.ts asserts the same vectors, so the
// two languages leave out the same members, signing and verifying.
func TestConformance_RequestProofLeavesCredentialsOut(t *testing.T) {
	v := readRequestProofCredentialsVectors(t)
	created := time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC)

	t.Run("secp256k1", func(t *testing.T) {
		prepared, err := PreparePaymentRequestProof(v.Request, SignOptions{
			VerificationMethod: v.Secp256k1.Proof["verificationMethod"].(string),
			ProofPurpose:       "assertionMethod",
			Created:            created,
		})
		if err != nil {
			t.Fatalf("PreparePaymentRequestProof: %v", err)
		}
		if got := "0x" + hex.EncodeToString(prepared.SigningInput()); got != v.Secp256k1.SigningInput {
			t.Errorf("signing input = %s, want %s", got, v.Secp256k1.SigningInput)
		}

		res, err := VerifyPaymentRequest(v.withProof(t, v.Secp256k1.Proof))
		if err != nil {
			t.Fatalf("VerifyPaymentRequest: %v", err)
		}
		const hardhatAccount0 = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
		if signer := mustSecp256k1Signer(t, res); !strings.EqualFold(signer.Hex(), hardhatAccount0) {
			t.Errorf("recovered %s, want %s", signer.Hex(), hardhatAccount0)
		}
	})

	t.Run("ed25519", func(t *testing.T) {
		raw, err := SignPaymentRequestEd25519(v.Request, ed25519.NewKeyFromSeed(make([]byte, ed25519.SeedSize)), SignEd25519Options{
			VerificationMethod: v.Ed25519.Proof["verificationMethod"].(string),
			ProofPurpose:       "assertionMethod",
			Created:            created,
		})
		if err != nil {
			t.Fatalf("SignPaymentRequestEd25519: %v", err)
		}
		var signed map[string]any
		if err := json.Unmarshal(raw, &signed); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(signed["proof"], v.Ed25519.Proof) {
			t.Errorf("proof = %v, want %v", signed["proof"], v.Ed25519.Proof)
		}

		if _, err := VerifyPaymentRequest(v.withProof(t, v.Ed25519.Proof)); err != nil {
			t.Fatalf("VerifyPaymentRequest: %v", err)
		}
	})
}
