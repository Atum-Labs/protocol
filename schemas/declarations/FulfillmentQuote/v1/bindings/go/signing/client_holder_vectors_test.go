package ldverification

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The session presentations payment-gateway-client signs for a Tron holder and a Solana holder,
// as PaymentRequest/v1/conformance/client-holder-vectors.json freezes them (its holder-vectors.test.ts
// regenerates the file). Each must verify here as its holder's, bound to the vector's nonce and
// domain, as the authorization service verifies a session presentation.

type clientHolderVectors struct {
	Created string `json:"created"`
	Nonce   struct {
		Nonce          string `json:"nonce"`
		ExpectedDomain string `json:"expected_domain"`
	} `json:"nonce"`
	SessionPresentations []struct {
		Name         string          `json:"name"`
		Holder       string          `json:"holder"`
		Presentation json.RawMessage `json:"presentation"`
	} `json:"session_presentations"`
}

func readClientHolderVectors(t *testing.T) clientHolderVectors {
	t.Helper()
	path := filepath.Join("..", "..", "..", "..", "..", "PaymentRequest", "v1", "conformance", "client-holder-vectors.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var v clientHolderVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}
	if len(v.SessionPresentations) != 3 {
		t.Fatalf("want the tron and solana session presentations, and the solana one over a credential naming its suite at its top level, got %d", len(v.SessionPresentations))
	}
	return v
}

func clientHolderVPOptions(t *testing.T, v clientHolderVectors, holder string) VerifyVPOptions {
	t.Helper()
	created, err := time.Parse(time.RFC3339, v.Created)
	if err != nil {
		t.Fatalf("parse created: %v", err)
	}
	return VerifyVPOptions{
		ExpectedChallenge: v.Nonce.Nonce,
		ExpectedDomain:    v.Nonce.ExpectedDomain,
		ExpectedHolder:    holder,
		Now:               created.Add(30 * time.Second),
		MaxProofAge:       6 * time.Minute,
		MaxFutureSkew:     time.Minute,
		RequiredVCTypes:   []string{"KnownToAtumVerifiableCredential"},
	}
}

func TestClientHolderVectors_SessionPresentationsVerifyAsTheirHolder(t *testing.T) {
	v := readClientHolderVectors(t)
	want := map[string]struct{ suite, network string }{
		"tron session presentation":   {ProofTypeSecp256k1Recovery2020, "tron:shasta"},
		"solana session presentation": {ProofTypeEd25519Signature2020, "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"},
		solanaTopLevelSuiteVector:     {ProofTypeEd25519Signature2020, "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"},
	}
	for _, p := range v.SessionPresentations {
		t.Run(p.Name, func(t *testing.T) {
			w, ok := want[p.Name]
			if !ok {
				t.Fatalf("unexpected vector %q", p.Name)
			}
			res, err := VerifyVP(p.Presentation, clientHolderVPOptions(t, v, p.Holder))
			if err != nil {
				t.Fatalf("VerifyVP: %v", err)
			}
			if res.Holder != p.Holder {
				t.Errorf("Holder = %q, want %q", res.Holder, p.Holder)
			}
			if res.Cryptosuite != w.suite {
				t.Errorf("Cryptosuite = %q, want %q", res.Cryptosuite, w.suite)
			}
			// The verifier reports the network folded to lower case, as it compares chains.
			if !strings.EqualFold(res.DIDNetwork, w.network) {
				t.Errorf("DIDNetwork = %q, want %q", res.DIDNetwork, w.network)
			}
		})
	}
}

// A presentation answers only its own nonce and environment, and only as its own holder.
func TestClientHolderVectors_SessionPresentationsAreBound(t *testing.T) {
	v := readClientHolderVectors(t)
	for _, p := range v.SessionPresentations {
		t.Run(p.Name, func(t *testing.T) {
			other := clientHolderVPOptions(t, v, p.Holder)
			other.ExpectedChallenge = "another-nonce"
			if _, err := VerifyVP(p.Presentation, other); err == nil {
				t.Error("verified against another nonce")
			}
			other = clientHolderVPOptions(t, v, p.Holder)
			other.ExpectedDomain = "did:web:other.example"
			if _, err := VerifyVP(p.Presentation, other); err == nil {
				t.Error("verified against another domain")
			}
			for _, q := range v.SessionPresentations {
				if q.Holder == p.Holder {
					continue
				}
				if _, err := VerifyVP(p.Presentation, clientHolderVPOptions(t, v, q.Holder)); err == nil {
					t.Errorf("verified as %s", q.Holder)
				}
			}
		})
	}
}

// solanaTopLevelSuiteVector is the Solana session presentation whose credential names its proof's
// suite context at the credential's top level, the usual W3C shape, rather than on the proof.
const solanaTopLevelSuiteVector = "solana session presentation, its credential naming the suite at its top level"

// Every vector carries a credential with a secp256k1 issuer proof, as Atum's issuer signs it. The
// Solana presentations are signed under the ed25519 suite, so the credential names the proof's
// suite context: on its proof, as Atum's issuer writes it, or at its top level, which JSON-LD
// carries into the proof. Either is what lets the presentations verify above, so a TypeScript
// signer and these verifiers read that shape alike.
func TestClientHolderVectors_CredentialsCarryASecp256k1IssuerProof(t *testing.T) {
	v := readClientHolderVectors(t)
	for _, p := range v.SessionPresentations {
		t.Run(p.Name, func(t *testing.T) {
			var vp struct {
				VerifiableCredential []struct {
					Context []any          `json:"@context"`
					Proof   map[string]any `json:"proof"`
				} `json:"verifiableCredential"`
			}
			if err := json.Unmarshal(p.Presentation, &vp); err != nil || len(vp.VerifiableCredential) != 1 {
				t.Fatalf("want one credential: %v", err)
			}
			credential := vp.VerifiableCredential[0]
			proof := credential.Proof
			if proof["type"] != ProofTypeSecp256k1Recovery2020 {
				t.Fatalf("credential proof type = %v, want %s", proof["type"], ProofTypeSecp256k1Recovery2020)
			}
			switch {
			case p.Name == solanaTopLevelSuiteVector:
				if _, named := proof["@context"]; named || !namesContext(credential.Context, secp256k1Recovery2020V2CtxURL) {
					t.Fatalf("credential @context = %v, proof @context = %v; want %s at the top level and none on the proof",
						credential.Context, proof["@context"], secp256k1Recovery2020V2CtxURL)
				}
			case strings.HasPrefix(p.Name, "solana"):
				if proof["@context"] != secp256k1Recovery2020V2CtxURL {
					t.Fatalf("solana credential proof @context = %v, want %s", proof["@context"], secp256k1Recovery2020V2CtxURL)
				}
			}
		})
	}
}
