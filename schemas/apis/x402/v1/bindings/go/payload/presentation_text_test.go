package payload

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// No published text may say a payment needs a presentation or that the facilitator verifies one.
var verificationClaims = []string{
	"required for atum-escrow conformance",
	"re-verif",
	"identity binding",
	"equal source.account",
	"equals source.account",
	"enforces its presence",
	"required for full x402",
	"verifies the presentation",
	"verify the presentation",
	"must carry a presentation",
	"presentation is required",
}

func verificationClaimsIn(text string) []string {
	normalized := strings.ToLower(strings.Join(strings.Fields(text), " "))
	var found []string
	for _, claim := range verificationClaims {
		if strings.Contains(normalized, claim) {
			found = append(found, claim)
		}
	}
	return found
}

func assertNoVerificationClaim(t *testing.T, where, text string) {
	t.Helper()
	for _, claim := range verificationClaimsIn(text) {
		t.Errorf("%s says %q", where, claim)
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

func TestVerificationClaimsAreCaught(t *testing.T) {
	for _, text := range []string{
		"The facilitator verifies the presentation before it settles.",
		"A payment must carry a presentation.",
		"The presentation is\n  REQUIRED.",
	} {
		if len(verificationClaimsIn(text)) == 0 {
			t.Errorf("%q passes the check", text)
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

// A presentation whose domain names another environment does not verify there, so the schema
// gives the value for each public one.
func TestPresentationDomainNamesEachEnvironment(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "payload", "schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	var schema map[string]any
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	props := func(node any, name string) map[string]any {
		return node.(map[string]any)["properties"].(map[string]any)[name].(map[string]any)
	}
	presentation := props(props(props(schema, "payload"), "paymentRequest"), "presentation")
	desc := props(props(presentation, "proof"), "domain")["description"].(string)
	for _, want := range []string{"did:web:atum.network on Mainnet", "did:web:testnet.atum.network on Testnet"} {
		if !strings.Contains(desc, want) {
			t.Errorf("proof.domain does not say %q: %q", want, desc)
		}
	}
}
