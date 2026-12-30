package fulfillmentauthorization

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	fqsigning "github.com/atum-labs/protocol/schemas/declarations/FulfillmentQuote/v1/bindings/go/signing"
	"github.com/ethereum/go-ethereum/crypto"
)

// Rebinds EIP-3009 nonces to the embedded quote hash after payment_request_json changes.
// REGEN_FA_FIXTURE_NONCES=1 go test -run TestRegenFixtureNonces -count=1
var plaintextSignatureFixtures = []string{
	"signature-not-from.json",
	"recovery-id-zero.json",
	"contract-signature.json",
	"short-signature.json",
	"empty-signature.json",
	"eoa-settler-signed.json",
}

var plaintextNonceOnlyFixtures = []string{
	"signature-not-from.json",
	"recovery-id-zero.json",
	"contract-signature.json",
	"short-signature.json",
	"empty-signature.json",
}

// REGEN_SIGNATURE_NOT_FROM=1 go test -run TestRegenSignatureNotFromFixture -count=1
func TestRegenSignatureNotFromFixture(t *testing.T) {
	if os.Getenv("REGEN_SIGNATURE_NOT_FROM") == "" {
		t.Skip("set REGEN_SIGNATURE_NOT_FROM=1 to rewrite signature-not-from.json")
	}
	path := filepath.Join("..", "..", "conformance", "fixtures", "signature-not-from.json")
	regenFixtureNonceWithKey(t, path, ownerKey)
}

// REGEN_FA_PLAINTEXT_FIXTURE_NONCES=1 go test -run TestRegenPlaintextFixtureNonces -count=1
func TestRegenPlaintextFixtureNonces(t *testing.T) {
	if os.Getenv("REGEN_FA_PLAINTEXT_FIXTURE_NONCES") == "" {
		t.Skip("set REGEN_FA_PLAINTEXT_FIXTURE_NONCES=1 to rewrite plaintext-signature fixtures")
	}
	dir := filepath.Join("..", "..", "conformance", "fixtures")
	for _, name := range plaintextNonceOnlyFixtures {
		regenFixtureNonceDigestOnly(t, filepath.Join(dir, name))
	}
	regenFixtureNonce(t, filepath.Join(dir, "eoa-settler-signed.json"))
}

func TestRegenFixtureNonces(t *testing.T) {
	if os.Getenv("REGEN_FA_FIXTURE_NONCES") == "" {
		t.Skip("set REGEN_FA_FIXTURE_NONCES=1 to rewrite conformance fixtures")
	}
	dir := filepath.Join("..", "..", "conformance", "fixtures")
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		switch entry.Name() {
		case "vectors.json", "chain-vectors.json",
			"nonce-not-quote-hash.json", "tampered-nonce.json",
			"document-ambiguous-member.json", "prehash-ambiguous-member.json":
			continue
		}
		for _, skip := range plaintextSignatureFixtures {
			if entry.Name() == skip {
				goto nextEntry
			}
		}
		regenFixtureNonce(t, filepath.Join(dir, entry.Name()))
	nextEntry:
	}
}

func regenFixtureNonceDigestOnly(t *testing.T, path string) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	quoteJSON, ok := doc["fulfillment_quote_json"].(string)
	if !ok || quoteJSON == "" {
		return
	}
	quoteHash, err := fqsigning.ComputeQuoteHash([]byte(quoteJSON))
	if err != nil {
		t.Fatalf("%s: quote hash: %v", filepath.Base(path), err)
	}
	authorization, ok := doc["authorization"].(map[string]any)
	if !ok || authorization["message_prehash"] == nil {
		return
	}
	typed := typedData(t, doc)
	message(typed)["nonce"] = quoteHash
	prehash, err := json.Marshal(typed)
	if err != nil {
		t.Fatal(err)
	}
	authorization["message_prehash"] = string(prehash)
	decoded, err := decodeEIP3009(string(prehash))
	if err != nil {
		return
	}
	authorization["message"] = hexutilEncode(decoded.digest)
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("updated digest only %s", filepath.Base(path))
}

func regenFixtureNonce(t *testing.T, path string) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	quoteJSON, ok := doc["fulfillment_quote_json"].(string)
	if !ok || quoteJSON == "" {
		return
	}
	quoteHash, err := fqsigning.ComputeQuoteHash([]byte(quoteJSON))
	if err != nil {
		t.Fatalf("%s: quote hash: %v", filepath.Base(path), err)
	}
	authorization, ok := doc["authorization"].(map[string]any)
	if !ok || authorization["message_prehash"] == nil {
		return
	}
	typed := typedData(t, doc)
	message(typed)["nonce"] = quoteHash
	resign(t, doc, typed)
	if _, encrypted := authorization["encrypted_signature"]; encrypted {
		delete(authorization, "signature")
	}
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("updated %s", filepath.Base(path))
}

func regenFixtureNonceWithKey(t *testing.T, path, hexKey string) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	quoteJSON, ok := doc["fulfillment_quote_json"].(string)
	if !ok || quoteJSON == "" {
		return
	}
	quoteHash, err := fqsigning.ComputeQuoteHash([]byte(quoteJSON))
	if err != nil {
		t.Fatalf("%s: quote hash: %v", filepath.Base(path), err)
	}
	authorization, ok := doc["authorization"].(map[string]any)
	if !ok || authorization["message_prehash"] == nil {
		return
	}
	typed := typedData(t, doc)
	message(typed)["nonce"] = quoteHash
	prehash, err := json.Marshal(typed)
	if err != nil {
		t.Fatal(err)
	}
	authorization["message_prehash"] = string(prehash)
	decoded, err := decodeEIP3009(string(prehash))
	if err != nil {
		t.Fatal(err)
	}
	digest := decoded.digest
	key, err := crypto.HexToECDSA(hexKey)
	if err != nil {
		t.Fatal(err)
	}
	sig, err := crypto.Sign(digest, key)
	if err != nil {
		t.Fatal(err)
	}
	sig[64] += 27
	authorization["message"] = hexutilEncode(digest)
	authorization["signature"] = hexutilEncode(sig)
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("updated %s with custom key", filepath.Base(path))
}