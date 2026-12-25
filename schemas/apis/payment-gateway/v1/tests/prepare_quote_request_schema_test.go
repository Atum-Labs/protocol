package paymentgateway

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// The quote-request prepare takes the same terms as the payment prepare, plus the two members
// only a quote request carries. Its own schema keeps the descriptions true to its route, so this
// keeps the member lists from drifting apart.
func TestPrepareQuoteRequestRequest_MembersMatchPreparePaymentRequest(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	type schema struct {
		Required             []string               `yaml:"required"`
		Properties           map[string]interface{} `yaml:"properties"`
		AdditionalProperties interface{}            `yaml:"additionalProperties"`
	}
	var doc struct {
		Paths map[string]map[string]struct {
			Responses map[string]struct {
				Description string `yaml:"description"`
			} `yaml:"responses"`
		} `yaml:"paths"`
		Components struct {
			Schemas map[string]schema `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	payment, ok := doc.Components.Schemas["PreparePaymentRequest"]
	if !ok {
		t.Fatal("no PreparePaymentRequest schema")
	}
	quote, ok := doc.Components.Schemas["PrepareQuoteRequestRequest"]
	if !ok {
		t.Fatal("no PrepareQuoteRequestRequest schema")
	}

	onlyQuote := map[string]bool{"quote_selector": true, "settler_requirements": true}
	// `amount` caps the source on the payment prepare only; this route leaves it out.
	onlyPayment := map[string]bool{"amount": true}
	want := []string{}
	for _, k := range keys(payment.Properties) {
		if !onlyPayment[k] {
			want = append(want, k)
		}
	}
	got := []string{}
	for _, k := range keys(quote.Properties) {
		if !onlyQuote[k] {
			got = append(got, k)
		}
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("members apart from %v: got %v, want PreparePaymentRequest's %v", keys(boolKeys(onlyQuote)), got, want)
	}
	// The quote window is the one default that differs: a payment is signed inside it, and a quote
	// request is not signed at all.
	quoteWindowDefaults := map[string]string{"PreparePaymentRequest": "30", "PrepareQuoteRequestRequest": "3"}
	for name, wantDefault := range quoteWindowDefaults {
		window, _ := doc.Components.Schemas[name].Properties["quote_deadline_seconds"].(map[string]interface{})
		if got := fmt.Sprint(window["default"]); got != wantDefault {
			t.Errorf("%s.quote_deadline_seconds.default: got %s, want %s", name, got, wantDefault)
		}
	}
	// Every other shared member has the same type and default on both routes.
	for _, k := range want {
		p, _ := payment.Properties[k].(map[string]interface{})
		q, _ := quote.Properties[k].(map[string]interface{})
		for _, attr := range []string{"type", "default", "nullable"} {
			if k == "quote_deadline_seconds" && attr == "default" {
				continue
			}
			if fmt.Sprint(p[attr]) != fmt.Sprint(q[attr]) {
				t.Errorf("%s.%s: got %v, want PreparePaymentRequest's %v", k, attr, q[attr], p[attr])
			}
		}
	}
	for k := range onlyQuote {
		if _, ok := quote.Properties[k]; !ok {
			t.Errorf("PrepareQuoteRequestRequest has no %s", k)
		}
	}
	// fulfillment_amount is optional on the payment prepare only because `amount` can stand in for
	// it; this route has no `amount`, so it requires fulfillment_amount.
	onlyQuoteRequired := map[string]bool{"fulfillment_amount": true}
	quoteRequired := []string{}
	for _, k := range quote.Required {
		if !onlyQuoteRequired[k] {
			quoteRequired = append(quoteRequired, k)
		}
	}
	sort.Strings(payment.Required)
	sort.Strings(quoteRequired)
	if strings.Join(quoteRequired, ",") != strings.Join(payment.Required, ",") {
		t.Errorf("required apart from %v: got %v, want %v", keys(boolKeys(onlyQuoteRequired)), quoteRequired, payment.Required)
	}
	if closed, ok := quote.AdditionalProperties.(bool); !ok || closed {
		t.Error("PrepareQuoteRequestRequest must refuse members it does not define")
	}

	op, ok := doc.Paths["/v1/payments/quote-requests/prepare"]["post"]
	if !ok {
		t.Fatal("no POST /v1/payments/quote-requests/prepare")
	}
	for _, code := range []string{"MISSING_QUOTE_SELECTOR", "QUOTE_SELECTOR_NOT_ALLOWED", "INVALID_QUOTE_SELECTOR"} {
		if !strings.Contains(op.Responses["400"].Description, code) {
			t.Errorf("the quote-request prepare 400 response does not name %s", code)
		}
	}
}

func keys(m map[string]interface{}) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func boolKeys(m map[string]bool) map[string]interface{} {
	out := make(map[string]interface{}, len(m))
	for k := range m {
		out[k] = nil
	}
	return out
}

// `amount` alone caps the source at the same number on POST /v1/payments/prepare, and would mean
// no cap here. This route leaves it out, so each member has one meaning on every route.
func TestPrepareQuoteRequestRequest_TakesFulfillmentAmountNotAmount(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Components struct {
			Schemas map[string]struct {
				Properties map[string]interface{} `yaml:"properties"`
			} `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	quote := doc.Components.Schemas["PrepareQuoteRequestRequest"]
	if _, ok := quote.Properties["amount"]; ok {
		t.Error("PrepareQuoteRequestRequest defines amount")
	}
}

// With no `amount` to stand in for it, the route refuses a body without fulfillment_amount, so the
// schema requires it and generated clients type it as required.
func TestPrepareQuoteRequestRequest_RequiresFulfillmentAmount(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Components struct {
			Schemas map[string]struct {
				Required []string `yaml:"required"`
			} `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	for _, k := range doc.Components.Schemas["PrepareQuoteRequestRequest"].Required {
		if k == "fulfillment_amount" {
			return
		}
	}
	t.Error("PrepareQuoteRequestRequest does not require fulfillment_amount")
}

// The route refuses a request_id outside 1 to 128 letters, digits, `.`, `_` and `-` with
// INVALID_REQUEST_ID, as POST /v1/payments/quote-requests does. The schema states the whole rule,
// so generated clients and validators catch it before sending.
func TestPrepareQuoteRequestRequest_RequestIDRule(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Components struct {
			Schemas map[string]struct {
				Properties map[string]map[string]interface{} `yaml:"properties"`
			} `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	id := doc.Components.Schemas["PrepareQuoteRequestRequest"].Properties["request_id"]
	for attr, want := range map[string]string{"minLength": "1", "maxLength": "128", "pattern": "^[a-zA-Z0-9._-]+$"} {
		if got := fmt.Sprint(id[attr]); got != want {
			t.Errorf("request_id.%s: got %s, want %s", attr, got, want)
		}
	}
	desc, _ := id["description"].(string)
	for _, part := range []string{"128", "letter", "digit", "`.`", "`_`", "`-`"} {
		if !strings.Contains(desc, part) {
			t.Errorf("request_id's description does not state %s", part)
		}
	}
}

// A misspelled list inside settler_requirements (white_list) must be refused, not dropped: the
// quote request would then filter no settler, and re-posting under the same request_id returns that
// unfiltered quote request. The route's promise to refuse undefined members holds at every level.
func TestPrepareQuoteRequestRequest_SettlerRequirementsRefusesUndefinedMembers(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]struct {
			Description string `yaml:"description"`
		} `yaml:"paths"`
		Components struct {
			Schemas map[string]struct {
				Properties map[string]map[string]interface{} `yaml:"properties"`
			} `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	sr := doc.Components.Schemas["PrepareQuoteRequestRequest"].Properties["settler_requirements"]
	if closed, ok := sr["additionalProperties"].(bool); !ok || closed {
		t.Error("PrepareQuoteRequestRequest.settler_requirements must refuse members it does not define")
	}
	desc := strings.Join(strings.Fields(doc.Paths["/v1/payments/quote-requests/prepare"]["post"].Description), " ")
	if !strings.Contains(desc, "at every level") {
		t.Error("the operation does not say undefined members are refused at every level")
	}
}

// INVALID_QUOTE_SELECTOR checks the selector as source_account is checked, so the field and the
// 400 text say which spellings pass: a caller with a mistyped address learns why it was refused.
func TestPrepareQuoteRequest_QuoteSelectorRuleIsWrittenDown(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]struct {
			Responses map[string]struct {
				Description string `yaml:"description"`
			} `yaml:"responses"`
		} `yaml:"paths"`
		Components struct {
			Schemas map[string]struct {
				Properties map[string]struct {
					Description string `yaml:"description"`
				} `yaml:"properties"`
			} `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	texts := map[string]string{
		"quote_selector description": doc.Components.Schemas["PrepareQuoteRequestRequest"].Properties["quote_selector"].Description,
		"400 description":            doc.Paths["/v1/payments/quote-requests/prepare"]["post"].Responses["400"].Description,
	}
	for where, text := range texts {
		flat := strings.Join(strings.Fields(text), " ")
		for _, part := range []string{"whitespace", "lowercase `0x`", "EIP-55 checksum"} {
			if !strings.Contains(flat, part) {
				t.Errorf("the %s does not say %q", where, part)
			}
		}
	}
}
