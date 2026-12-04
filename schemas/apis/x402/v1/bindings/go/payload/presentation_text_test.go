package payload

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// No published text may say a payment needs a presentation or that /verify verifies one: /verify
// checks its shape, and it is verified with the payment at /settle.
var verificationClaims = []string{
	"required for atum-escrow conformance",
	"re-verif",
	"identity binding",
	"equal source.account",
	"equals source.account",
	"enforces its presence",
	"required for full x402",
	"/verify verifies",
	"/verify checks the presentation",
	"facilitator verifies the presentation",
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
		"/verify verifies the presentation's credentials.",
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

// A presentation is verified with the payment at /settle, and only on a request its holder
// signed, so the text says so rather than leave a payer to attach one that cannot verify.
func TestPresentationTextSaysWhereItIsVerified(t *testing.T) {
	read := func(parts ...string) string {
		raw, err := os.ReadFile(filepath.Join(append([]string{"..", "..", ".."}, parts...)...))
		if err != nil {
			t.Fatal(err)
		}
		return strings.Join(strings.Fields(string(raw)), " ")
	}
	for doc, wants := range map[string][]string{
		"payload/README.md": {
			"`/verify` checks only its shape",
			"verified as on `POST /v1/payments`",
			"signed the payment request's own `proof`",
			"must contain `PaymentRequestEnvelope`",
		},
		"payload/schema.json": {
			"`/verify` checks only its shape",
			"signed the payment request's own `proof`",
			"'PaymentRequestEnvelope'",
		},
		"facilitator/openapi.yaml": {
			"checked only for its shape",
			"verified as on POST /v1/payments",
		},
	} {
		text := read(strings.Split(doc, "/")...)
		for _, want := range wants {
			if !strings.Contains(text, want) {
				t.Errorf("%s does not say %q", doc, want)
			}
		}
	}
}
