package paymentgateway

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// The quote-request prepare tells callers how to retry the post that follows it. Quote-create
// refuses a request_id reused with other source asset, destination or amounts with 409
// IDEMPOTENCY_TERMS_MISMATCH, which is never retried with the same id, and returns the quote
// request already created when only the deadlines, quote_selector or settler_requirements changed.
func TestPrepareQuoteRequest_RetryAdviceMatchesQuoteCreate(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]struct {
			Description string `yaml:"description"`
		} `yaml:"paths"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	desc := strings.Join(strings.Fields(doc.Paths["/v1/payments/quote-requests/prepare"]["post"].Description), " ")
	for _, part := range []string{"`409` `IDEMPOTENCY_TERMS_MISMATCH`", "new `request_id`"} {
		if !strings.Contains(desc, part) {
			t.Errorf("the retry advice does not name %s", part)
		}
	}
	// The sentence that says a post gets back the quote request already created must say what
	// that covers: changes the terms comparison ignores, not "whatever else changed".
	if strings.Contains(desc, "whatever else changed") {
		t.Error("the retry advice says the same request_id returns the quote request whatever else changed")
	}
	idx := strings.Index(desc, "without the change")
	if idx < 0 {
		t.Fatal("the retry advice does not say which changes get back the quote request already created")
	}
	sentence := desc[strings.LastIndex(desc[:idx], ". ")+1 : idx]
	for _, member := range []string{"`quote_selector`", "`settler_requirements`", "deadlines"} {
		if !strings.Contains(sentence, member) {
			t.Errorf("the sentence about getting the quote request back does not name %s", member)
		}
	}
}
