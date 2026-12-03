package payload

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The facilitator does not check the presentation, so no published text may say it does or
// that a payment needs one.
var verificationClaims = []string{
	"required for atum-escrow conformance",
	"re-verif",
	"identity binding",
	"equal source.account",
	"equals source.account",
	"enforces its presence",
	"required for full x402",
}

func assertNoVerificationClaim(t *testing.T, where, text string) {
	t.Helper()
	normalized := strings.ToLower(strings.Join(strings.Fields(text), " "))
	for _, claim := range verificationClaims {
		if strings.Contains(normalized, claim) {
			t.Errorf("%s says %q", where, claim)
		}
	}
}

func collectDescriptions(node any, out *[]string) {
	switch n := node.(type) {
	case map[string]any:
		for k, v := range n {
			if s, ok := v.(string); ok && k == "description" {
				*out = append(*out, s)
				continue
			}
			collectDescriptions(v, out)
		}
	case []any:
		for _, v := range n {
			collectDescriptions(v, out)
		}
	}
}

func TestPresentationTextMakesNoVerificationClaim(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "payload", "schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	var schema map[string]any
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	assertNoVerificationClaim(t, "payload schema description", schema["description"].(string))

	paymentRequest := schema["properties"].(map[string]any)["payload"].(map[string]any)["properties"].(map[string]any)["paymentRequest"].(map[string]any)
	presentation, ok := paymentRequest["properties"].(map[string]any)["presentation"]
	if !ok {
		t.Fatal("paymentRequest has no presentation")
	}
	var descriptions []string
	collectDescriptions(presentation, &descriptions)
	for _, d := range descriptions {
		assertNoVerificationClaim(t, "presentation schema", d)
	}
	if required, ok := paymentRequest["required"].([]any); ok {
		for _, r := range required {
			if r == "presentation" {
				t.Error("paymentRequest requires presentation")
			}
		}
	}

	for _, doc := range []string{
		filepath.Join("..", "..", "..", "payload", "README.md"),
		filepath.Join("..", "..", "..", "facilitator", "openapi.yaml"),
		filepath.Join("..", "..", "x402-atum-escrow", "README.md"),
	} {
		text, err := os.ReadFile(doc)
		if err != nil {
			t.Fatal(err)
		}
		assertNoVerificationClaim(t, doc, string(text))
	}
}
