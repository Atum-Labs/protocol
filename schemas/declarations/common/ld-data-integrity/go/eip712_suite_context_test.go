package lddataintegrity

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/piprate/json-gold/ld"
)

// The EthereumEip712Signature2021 suite context is vendored byte for byte from the pinned spec
// commit, and the loader resolves it without a network call.
func TestEip712SuiteContextIsVendoredAndResolves(t *testing.T) {
	const want = "c00366a334cbc2bacbdec3f18d51306af6c0f6a24c34bc6b66b2705544077ae0"
	sum := sha256.Sum256(eip712Signature2021V1ContextBytes)
	if got := hex.EncodeToString(sum[:]); got != want {
		t.Fatalf("contexts/eip712sig-2021-v1.jsonld sha256 = %s, want %s (the pinned spec commit's contexts/v1/index.json)", got, want)
	}
	doc, err := NewDocumentLoader(nil).LoadDocument(Eip712Signature2021V1CtxURL)
	if err != nil {
		t.Fatalf("LoadDocument(%s): %v", Eip712Signature2021V1CtxURL, err)
	}
	ctx, _ := doc.Document.(map[string]any)["@context"].(map[string]any)
	if _, ok := ctx["EthereumEip712Signature2021"]; !ok {
		t.Fatalf("the resolved suite context does not define EthereumEip712Signature2021: %v", ctx)
	}
}

// The suite context's scoped context for the proof type defines `domain` but not `challenge`, so
// JSON-LD expansion of a session presentation's proof keeps the domain and drops the challenge.
// The EIP-712 signature covers the challenge directly, which is why no step that verifies one may
// read it through JSON-LD. If the vendored context ever starts defining it, this fails and the
// note in document_loader.go and the spec note have to change with it.
func TestEip712SuiteContextDropsTheChallenge(t *testing.T) {
	doc := map[string]any{
		"@context": []any{W3CVCV1ContextURL, Eip712Signature2021V1CtxURL},
		"type":     []any{"VerifiablePresentation"},
		"holder":   "did:pkh:eip155:1:0x0000000000000000000000000000000000000001",
		"proof": map[string]any{
			"type":               "EthereumEip712Signature2021",
			"created":            "2026-12-28T00:00:00Z",
			"verificationMethod": "did:pkh:eip155:1:0x0000000000000000000000000000000000000001#blockchainAccountId",
			"proofPurpose":       "authentication",
			"challenge":          "a-challenge",
			"domain":             "did:web:auth.example",
		},
	}
	opts := ld.NewJsonLdOptions("")
	opts.DocumentLoader = NewDocumentLoader(nil)
	expanded, err := ld.NewJsonLdProcessor().Expand(doc, opts)
	if err != nil {
		t.Fatalf("expand: %v", err)
	}
	proof := findExpandedProof(t, expanded)
	if _, ok := proof["https://w3id.org/security#domain"]; !ok {
		t.Fatalf("the expanded proof lost its domain, so the vendored context changed: %v", proof)
	}
	for k := range proof {
		if strings.Contains(strings.ToLower(k), "challenge") {
			t.Fatalf("the expanded proof keeps the challenge as %q, so the vendored context now defines it: %v", k, proof)
		}
	}
}

// findExpandedProof returns the node inside the presentation's proof graph.
func findExpandedProof(t *testing.T, expanded []any) map[string]any {
	t.Helper()
	if len(expanded) != 1 {
		t.Fatalf("expanded %d nodes, want 1", len(expanded))
	}
	vp, _ := expanded[0].(map[string]any)
	graphs, _ := vp["https://w3id.org/security#proof"].([]any)
	if len(graphs) != 1 {
		t.Fatalf("expanded presentation has %d proof graphs, want 1: %v", len(graphs), vp)
	}
	nodes, _ := graphs[0].(map[string]any)["@graph"].([]any)
	if len(nodes) != 1 {
		t.Fatalf("proof graph has %d nodes, want 1: %v", len(nodes), graphs[0])
	}
	proof, _ := nodes[0].(map[string]any)
	return proof
}
