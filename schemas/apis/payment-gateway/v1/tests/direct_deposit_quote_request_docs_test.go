package paymentgateway

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// CreateQuoteRequest is written by hand while PaymentRequest is generated, and the deposit id is
// derived from the same members of both. They must accept the same values, and stay optional.
func TestQuoteRequestDirectDepositFieldsMatchPaymentRequest(t *testing.T) {
	doc := readDirectDepositSpec(t)
	quote, payment := doc.schema(t, "CreateQuoteRequest"), doc.schema(t, "PaymentRequest")

	for _, field := range []string{"executor", "deposit_nonce"} {
		got, want := constraints(quote.Properties[field]), constraints(payment.Properties[field])
		if len(want) == 0 {
			t.Fatalf("PaymentRequest.%s declares no constraints", field)
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("CreateQuoteRequest.%s = %v, want PaymentRequest's %v", field, got, want)
		}
		if slices.Contains(quote.Required, field) {
			t.Errorf("CreateQuoteRequest requires %s, which only a direct deposit carries", field)
		}
	}
	if slices.Contains(quote.Required, "max_source_amount") {
		t.Error("CreateQuoteRequest requires max_source_amount, which is an optional cap")
	}
}

// A direct deposit departs from a Permit2 award in what the award carries, who may select and how
// the payer gets an unused deposit back. Each departure has to be readable before it is funded.
func TestDirectDepositAwardDocs(t *testing.T) {
	doc := readDirectDepositSpec(t)

	award := doc.schema(t, "AwardRequest")
	if slices.Contains(award.Required, "sender_auth") {
		t.Error("AwardRequest requires sender_auth, which a direct-deposit award must omit")
	}
	if desc := description(award.Properties["sender_auth"]); !strings.Contains(desc, "except for a direct deposit") ||
		!strings.Contains(desc, "must be omitted") {
		t.Errorf("AwardRequest.sender_auth does not say a direct deposit omits it: %q", desc)
	}
	selector := description(doc.schema(t, "CreateQuoteRequest").Properties["quote_selector"])
	if !strings.Contains(selector, "That holds for a direct deposit too") {
		t.Errorf("CreateQuoteRequest.quote_selector does not refuse the gateway's selector for a direct deposit: %q", selector)
	}

	op := doc.Paths["/v1/payments/awards"]["post"]
	if !strings.Contains(op.Responses["400"].Description, "`SENDER_AUTH_NOT_ALLOWED`") {
		t.Error("the award 400 response does not name SENDER_AUTH_NOT_ALLOWED")
	}
	if !strings.Contains(op.Description, "`refundUnreserved`") {
		t.Error("the award description does not say how a payer takes back a deposit it did not award")
	}
	if desc := strings.Join(strings.Fields(op.Responses["502"].Description), " "); !strings.Contains(desc, "a direct deposit you funded cannot pay another quote of this quote request: the payer takes it back with `refundUnreserved`") {
		t.Error("the award 502 response does not say what to do with the deposit of a failed payment")
	}
	for _, path := range []string{"/v1/payments/quote-requests", "/v1/payments/awards"} {
		if !strings.Contains(strings.Join(strings.Fields(doc.Paths[path]["post"].Description), " "), "nce the deposit is mined") {
			t.Errorf("%s does not say the deposit has to be mined before the award", path)
		}
	}
	// Whoever funds another amount names a deposit no award of this quote can pay with.
	if desc := strings.Join(strings.Fields(doc.Paths["/v1/payments/quote-requests"]["post"].Description), " "); !strings.Contains(desc, "exactly the quote's `source_amount`") {
		t.Error("the quote-request description does not say the deposit is exactly the quote's source_amount")
	}
	// A quote's deposit is derived at version 2 only, whatever the defaults publish for /v1/payments.
	if desc := strings.Join(strings.Fields(doc.Paths["/v1/payments/quote-requests"]["post"].Description), " "); !strings.Contains(desc, "commits this request at depositRequestHash version 2") ||
		strings.Contains(desc, "`direct_deposit_request_hash_version`") {
		t.Error("the quote-request description does not say the deposit commits depositRequestHash version 2")
	}
	if desc := strings.Join(strings.Fields(description(award.Properties["sender_auth"])), " "); !strings.Contains(desc, "commits the quote request at depositRequestHash version 2") {
		t.Error("AwardRequest.sender_auth does not say a direct deposit commits depositRequestHash version 2")
	}
	if desc := strings.Join(strings.Fields(op.Description), " "); !strings.Contains(desc, "award only a quote with that `source_amount`") {
		t.Error("the award description does not say which quotes a deposit can pay")
	}
	quote := doc.schema(t, "CreateQuoteRequest")
	for _, field := range []string{"max_source_amount", "executor"} {
		if desc := description(quote.Properties[field]); strings.Contains(desc, "Required for a direct deposit") || strings.Contains(desc, "`max_source_amount`") {
			t.Errorf("CreateQuoteRequest.%s makes max_source_amount part of a direct deposit: %q", field, desc)
		}
	}
	if _, ok := doc.Paths["/v1/payments/quote-requests"]["post"].Responses["501"]; !ok {
		t.Error("the quote-request endpoint documents no 501 for a gateway without direct deposits")
	}
}

type directDepositSpec struct {
	Paths map[string]map[string]struct {
		Description string `yaml:"description"`
		Responses   map[string]struct {
			Description string `yaml:"description"`
		} `yaml:"responses"`
	} `yaml:"paths"`
	Components struct {
		Schemas map[string]directDepositSchema `yaml:"schemas"`
	} `yaml:"components"`
}

type directDepositSchema struct {
	Required   []string                  `yaml:"required"`
	Properties map[string]map[string]any `yaml:"properties"`
}

func readDirectDepositSpec(t *testing.T) directDepositSpec {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc directDepositSpec
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

func (d directDepositSpec) schema(t *testing.T, name string) directDepositSchema {
	t.Helper()
	s, ok := d.Components.Schemas[name]
	if !ok {
		t.Fatalf("no %s schema", name)
	}
	return s
}

// constraints is a property without its prose: what a validator enforces.
func constraints(property map[string]any) map[string]any {
	out := map[string]any{}
	for key, value := range property {
		if key != "description" && key != "example" {
			out[key] = value
		}
	}
	return out
}

func description(property map[string]any) string {
	desc, _ := property["description"].(string)
	return strings.Join(strings.Fields(desc), " ")
}
