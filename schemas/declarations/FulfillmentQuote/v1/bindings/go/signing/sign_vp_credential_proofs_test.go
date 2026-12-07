package ldverification

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/crypto"
)

// A presentation names one signature suite, so a credential whose proof is of
// the other suite must name that suite's context, in the proof's own @context,
// as every credential these libraries sign does, or in the credential's, which
// JSON-LD carries into its proof. Both presentation signers refuse one that
// names it in neither, before signing anything. The TypeScript twin is
// sign-vp-credential-proofs.test.ts.

func credentialProofsVC(t *testing.T, holder, proofType string, proofContext any) json.RawMessage {
	t.Helper()
	proof := map[string]any{
		"type":               proofType,
		"created":            "2026-04-01T00:00:00Z",
		"verificationMethod": "did:web:issuer.example#key-1",
		"proofPurpose":       "assertionMethod",
	}
	if proofContext != nil {
		proof["@context"] = proofContext
	}
	raw, err := json.Marshal(map[string]any{
		"@context":          []any{W3CVCV1ContextURL, "https://schemas.atum.xyz/credentials/known-to-atum/v2"},
		"id":                "urn:uuid:00000000-0000-4000-8000-0000000000c1",
		"type":              []any{"VerifiableCredential", "KnownToAtumVerifiableCredential"},
		"issuer":            "did:web:issuer.example",
		"issuanceDate":      "2026-04-01T00:00:00Z",
		"credentialSubject": map[string]any{"id": holder, "role": "psp"},
		"proof":             proof,
	})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestSignVP_CredentialProofOfTheOtherSuiteMustNameItsContext(t *testing.T) {
	edPriv := ed25519.NewKeyFromSeed(make([]byte, 32))
	solanaHolder := "did:pkh:solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS"
	secpPriv, err := crypto.HexToECDSA("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
	if err != nil {
		t.Fatal(err)
	}
	evmHolder := "did:pkh:eip155:1:" + strings.ToLower(crypto.PubkeyToAddress(secpPriv.PublicKey).Hex())
	const created = "2026-04-01T00:00:00.000Z"
	signEd := func(vcs ...json.RawMessage) error {
		_, err := SignVPEd25519WithCreatedString(vcs, edPriv, SignVPEd25519Options{
			Holder: solanaHolder, VerificationMethod: solanaHolder + "#blockchainAccountId",
			Challenge: "nonce", Domain: "did:web:auth.example",
		}, created)
		return err
	}
	signSecp := func(vcs ...json.RawMessage) error {
		_, err := SignVPWithCreatedString(vcs, secpPriv, SignVPOptions{
			Holder: evmHolder, VerificationMethod: evmHolder + "#blockchainAccountId",
			Challenge: "nonce", Domain: "did:web:auth.example",
		}, created)
		return err
	}
	refused := func(t *testing.T, err error, want string) {
		t.Helper()
		if !errors.Is(err, ErrVPVCUnsupportedProofType) {
			t.Fatalf("err = %v, want ErrVPVCUnsupportedProofType", err)
		}
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("err = %v, want it to contain %q", err, want)
		}
	}

	t.Run("the ed25519 signer refuses a secp256k1 proof with no context of its own", func(t *testing.T) {
		refused(t, signEd(credentialProofsVC(t, solanaHolder, ProofTypeSecp256k1Recovery2020, nil)),
			"verifiableCredential[0]: its EcdsaSecp256k1RecoverySignature2020 proof must name "+secp256k1Recovery2020V2CtxURL+
				" in its own @context or the credential's, since this presentation is signed under "+ed25519Signature2020V1CtxURL)
	})
	t.Run("the ed25519 signer refuses a secp256k1 proof whose context names another suite", func(t *testing.T) {
		refused(t, signEd(credentialProofsVC(t, solanaHolder, ProofTypeSecp256k1Recovery2020, ed25519Signature2020V1CtxURL)),
			"proof must name "+secp256k1Recovery2020V2CtxURL)
	})
	t.Run("the secp256k1 signer refuses an ed25519 proof with no context of its own", func(t *testing.T) {
		refused(t, signSecp(credentialProofsVC(t, evmHolder, ProofTypeEd25519Signature2020, nil)),
			"verifiableCredential[0]: its Ed25519Signature2020 proof must name "+ed25519Signature2020V1CtxURL+
				" in its own @context or the credential's, since this presentation is signed under "+secp256k1Recovery2020V2CtxURL)
	})
	t.Run("names the credential's position, and reads each proof of a proof set", func(t *testing.T) {
		var bad map[string]any
		if err := json.Unmarshal(credentialProofsVC(t, solanaHolder, ProofTypeSecp256k1Recovery2020, nil), &bad); err != nil {
			t.Fatal(err)
		}
		named := map[string]any{}
		for k, v := range bad["proof"].(map[string]any) {
			named[k] = v
		}
		named["@context"] = secp256k1Recovery2020V2CtxURL
		bad["proof"] = []any{named, bad["proof"]}
		rawBad, _ := json.Marshal(bad)
		refused(t, signEd(credentialProofsVC(t, solanaHolder, ProofTypeEd25519Signature2020, nil), rawBad), "verifiableCredential[1]:")
	})
	t.Run("signs a proof of the other suite that names its suite's context, as a string or in a list", func(t *testing.T) {
		for _, err := range []error{
			signEd(credentialProofsVC(t, solanaHolder, ProofTypeSecp256k1Recovery2020, secp256k1Recovery2020V2CtxURL)),
			signEd(credentialProofsVC(t, solanaHolder, ProofTypeSecp256k1Recovery2020, []any{secp256k1Recovery2020V2CtxURL})),
			signSecp(credentialProofsVC(t, evmHolder, ProofTypeEd25519Signature2020, ed25519Signature2020V1CtxURL)),
		} {
			if err != nil {
				t.Fatalf("refused: %v", err)
			}
		}
	})
	// The usual W3C shape: the credential names the suite at its top level and
	// its proof names none. Both libraries read the proof's type from the
	// credential's context, so they canonicalize it alike.
	topLevel := func(raw json.RawMessage, suite string) json.RawMessage {
		t.Helper()
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		m["@context"] = append(m["@context"].([]any), suite)
		out, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	t.Run("signs a proof of the other suite whose credential names that suite's context", func(t *testing.T) {
		for _, err := range []error{
			signEd(topLevel(credentialProofsVC(t, solanaHolder, ProofTypeSecp256k1Recovery2020, nil), secp256k1Recovery2020V2CtxURL)),
			signSecp(topLevel(credentialProofsVC(t, evmHolder, ProofTypeEd25519Signature2020, nil), ed25519Signature2020V1CtxURL)),
		} {
			if err != nil {
				t.Fatalf("refused: %v", err)
			}
		}
	})
	t.Run("refuses one whose credential names only the presentation's suite", func(t *testing.T) {
		refused(t, signEd(topLevel(credentialProofsVC(t, solanaHolder, ProofTypeSecp256k1Recovery2020, nil), ed25519Signature2020V1CtxURL)),
			"proof must name "+secp256k1Recovery2020V2CtxURL)
	})
	// A null @context on the proof drops the context it inherits from its
	// credential, and an inline one can redefine its terms, so the credential
	// naming the suite no longer settles what the proof's type means. Both
	// signers refuse such a proof before they read the credential's context.
	for _, tc := range []struct {
		name         string
		proofContext any
	}{
		{"null", json.RawMessage("null")},
		{"an inline object", map[string]any{}},
		{"a list holding an inline object", []any{map[string]any{}}},
	} {
		t.Run("refuses a proof whose @context is "+tc.name+", though its credential names the suite", func(t *testing.T) {
			refused(t, signEd(topLevel(credentialProofsVC(t, solanaHolder, ProofTypeSecp256k1Recovery2020, tc.proofContext), secp256k1Recovery2020V2CtxURL)),
				"verifiableCredential[0]: its EcdsaSecp256k1RecoverySignature2020 proof's @context must be a URL or a list of URLs, "+
					"since a null context drops the credential's and an inline one can redefine its terms")
			refused(t, signSecp(topLevel(credentialProofsVC(t, evmHolder, ProofTypeEd25519Signature2020, tc.proofContext), ed25519Signature2020V1CtxURL)),
				"verifiableCredential[0]: its Ed25519Signature2020 proof's @context must be a URL or a list of URLs")
		})
	}
	// A partner context with "@propagate": false stops the credential's
	// @context from reaching its proof, and json-gold and jsonld.js disagree
	// on what that drops, so a presentation the TypeScript signer makes of
	// this credential fails Go's holder signature check. The credential names
	// the suite, so this guard passes it; the partner context is what's
	// refused, by CheckCredentialContexts, before anything is verified.
	t.Run("a partner context that sets @propagate is refused before the presentation is verified", func(t *testing.T) {
		const partnerURL = "https://partner.example/credentials/v1"
		raw, err := json.Marshal(map[string]any{
			"@context":          []any{W3CVCV1ContextURL, partnerURL, secp256k1Recovery2020V2CtxURL},
			"id":                "urn:uuid:00000000-0000-4000-8000-0000000000c2",
			"type":              []any{"VerifiableCredential", "PartnerAttestationCredential"},
			"issuer":            "did:web:issuer.example",
			"issuanceDate":      "2026-04-01T00:00:00Z",
			"credentialSubject": map[string]any{"id": solanaHolder, "riskScore": "low"},
			"proof": map[string]any{
				"type":               ProofTypeSecp256k1Recovery2020,
				"created":            "2026-04-01T00:00:00Z",
				"verificationMethod": "did:web:issuer.example#key-1",
				"proofPurpose":       "assertionMethod",
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		contexts := map[string]any{partnerURL: map[string]any{"@context": map[string]any{
			"@propagate":                   false,
			"pt":                           partnerURL + "#",
			"PartnerAttestationCredential": "pt:PartnerAttestationCredential",
			"riskScore":                    "pt:riskScore",
		}}}
		signed, err := SignVPEd25519WithCreatedString([]json.RawMessage{raw}, edPriv, SignVPEd25519Options{
			Holder: solanaHolder, VerificationMethod: solanaHolder + "#blockchainAccountId",
			Challenge: "nonce", Domain: "did:web:auth.example", ExtraEnvelopeContexts: contexts,
		}, created)
		if err != nil {
			t.Fatalf("SignVPEd25519: %v", err)
		}
		_, err = VerifyVP(signed, VerifyVPOptions{
			ExpectedChallenge: "nonce", ExpectedDomain: "did:web:auth.example", ExpectedHolder: solanaHolder,
			Now: time.Date(2026, 4, 1, 0, 0, 30, 0, time.UTC), MaxProofAge: time.Hour, MaxFutureSkew: time.Hour,
			ExtraCredentialContexts: contexts,
		})
		if !errors.Is(err, ErrCredentialContextRefused) || !strings.Contains(err.Error(), `"`+partnerURL+`" must not set @propagate`) {
			t.Fatalf("VerifyVP = %v, want the partner context refused for setting @propagate", err)
		}
	})
	t.Run("signs a proof of the presentation's own suite with or without a context, as before", func(t *testing.T) {
		for _, err := range []error{
			signEd(credentialProofsVC(t, solanaHolder, ProofTypeEd25519Signature2020, nil)),
			signSecp(credentialProofsVC(t, evmHolder, ProofTypeSecp256k1Recovery2020, nil)),
			signSecp(credentialProofsVC(t, evmHolder, ProofTypeSecp256k1Recovery2020, secp256k1Recovery2020V2CtxURL)),
		} {
			if err != nil {
				t.Fatalf("refused: %v", err)
			}
		}
	})
}
