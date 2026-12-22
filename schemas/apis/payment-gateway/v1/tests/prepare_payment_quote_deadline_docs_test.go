package paymentgateway

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// Signing comes out of the quote window, so settlers can be left with little of it. A settler
// that has to source the payout before it can bid declines a window too short for that, so the
// reader needs the decline code that signals it and the fix: a longer window.
func TestPreparePaymentQuoteDeadlineSecondsDocumentsTooShortDecline(t *testing.T) {
	const schema, property = "PreparePaymentRequest", "quote_deadline_seconds"
	found := openapiPropertyDescriptions(t, map[string]bool{schema: true}, property)
	desc, ok := found[schema]
	if !ok {
		t.Fatalf("found no %s property on openapi %s", property, schema)
	}
	if desc == "" {
		t.Fatalf("openapi %s.%s has an empty description", schema, property)
	}
	text := strings.Join(strings.Fields(desc), " ")

	sentences := splitSentences(text)
	named := false
	for i, sentence := range sentences {
		if !strings.Contains(sentence, "QUOTE_WINDOW_TOO_SHORT") {
			continue
		}
		named = true
		// The fix has to sit next to the code; "longer" elsewhere in the description could
		// be about some other field or bound.
		near := strings.ToLower(sentence)
		if i > 0 {
			near = strings.ToLower(sentences[i-1]) + " " + near
		}
		if !strings.Contains(near, "longer") {
			t.Errorf("sentence naming QUOTE_WINDOW_TOO_SHORT, and the one before it, do not say to pass a longer window: %q", sentence)
		}
		// "longer" can describe the cause ("may need longer than the default") rather than
		// the fix; the caller must be told to reissue with a larger value, in the decline's
		// own sentence or the one that follows it.
		after := strings.ToLower(sentence)
		if i+1 < len(sentences) {
			after += " " + strings.ToLower(sentences[i+1])
		}
		if !strings.Contains(after, "reissue") || !strings.Contains(after, "larger value") {
			t.Errorf("sentence naming QUOTE_WINDOW_TOO_SHORT, and the one after it, do not tell the caller to reissue with a larger value: %q", sentence)
		}
	}
	if !named {
		t.Errorf("openapi %s.%s description does not name QUOTE_WINDOW_TOO_SHORT: %q", schema, property, text)
	}
}

// Preparing again with the same members stamps the same window, so a caller whose signer was too
// slow has to be told to ask for a larger one.
func TestPreparePaymentQuoteDeadlineSecondsDocumentsLateSubmitRecovery(t *testing.T) {
	const schema, property = "PreparePaymentRequest", "quote_deadline_seconds"
	desc := openapiPropertyDescriptions(t, map[string]bool{schema: true}, property)[schema]
	sentences := splitSentences(strings.Join(strings.Fields(desc), " "))
	for i, sentence := range sentences {
		if !strings.Contains(sentence, "QUOTE_DEADLINE_NOT_FUTURE") {
			continue
		}
		near := sentence
		if i+1 < len(sentences) {
			near += " " + sentences[i+1]
		}
		if !strings.Contains(near, "larger value") {
			t.Errorf("sentence naming QUOTE_DEADLINE_NOT_FUTURE, and the one after it, do not say to prepare again with a larger value: %q", near)
		}
		return
	}
	t.Errorf("openapi %s.%s description does not name QUOTE_DEADLINE_NOT_FUTURE: %q", schema, property, desc)
}

// The schema's default does not apply when only a short fulfillment deadline is sent. Nothing but
// the description says so, and it has to name the same threshold as the fulfillment default.
func TestPreparePaymentQuoteDeadlineSecondsDocumentsShortFulfillmentException(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Components struct {
			Schemas map[string]struct {
				Properties map[string]struct {
					Description string `yaml:"description"`
					Default     int    `yaml:"default"`
				} `yaml:"properties"`
			} `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	props := doc.Components.Schemas["PreparePaymentRequest"].Properties
	text := strings.Join(strings.Fields(props["quote_deadline_seconds"].Description), " ")
	want := fmt.Sprintf("When you send only `fulfillment_deadline_seconds` and it is below %d, this defaults to 3",
		props["fulfillment_deadline_seconds"].Default)
	if !strings.Contains(text, want) {
		t.Errorf("quote_deadline_seconds description does not say %q: %q", want, text)
	}
}

// With the default window, a request submitted at once can still be unpaid when the submit call
// returns, so the field that sets the window has to say to expect `pending` and where to look next.
func TestPreparePaymentQuoteDeadlineSecondsDocumentsPendingAnswer(t *testing.T) {
	const schema, property = "PreparePaymentRequest", "quote_deadline_seconds"
	desc := openapiPropertyDescriptions(t, map[string]bool{schema: true}, property)[schema]
	sentences := splitSentences(strings.Join(strings.Fields(desc), " "))
	for i, sentence := range sentences {
		if !strings.Contains(sentence, "picked at the quote deadline") {
			continue
		}
		near := sentence
		if i+1 < len(sentences) {
			near += " " + sentences[i+1]
		}
		for _, want := range []string{"`pending`", "`GET /v1/payments/{paymentId}/status`"} {
			if !strings.Contains(near, want) {
				t.Errorf("sentence saying a settler is picked at the quote deadline, and the one after it, do not name %s: %q", want, near)
			}
		}
		return
	}
	t.Errorf("openapi %s.%s description does not say when a settler is picked: %q", schema, property, desc)
}

// A settler declines with QUOTE_WINDOW_TOO_LONG for two causes the caller cannot tell apart. Only a
// smaller quote window fixes both, so it has to come first, and the larger fulfillment deadline has
// to say which cause it is for.
func TestPreparePaymentFulfillmentDeadlineSecondsDocumentsTooLongRecovery(t *testing.T) {
	const schema, property = "PreparePaymentRequest", "fulfillment_deadline_seconds"
	desc := openapiPropertyDescriptions(t, map[string]bool{schema: true}, property)[schema]
	text := strings.Join(strings.Fields(desc), " ")
	_, recovery, ok := strings.Cut(text, "QUOTE_WINDOW_TOO_LONG")
	if !ok {
		t.Fatalf("openapi %s.%s description does not name QUOTE_WINDOW_TOO_LONG: %q", schema, property, text)
	}
	smaller := strings.Index(recovery, "smaller `quote_deadline_seconds`")
	larger := strings.Index(recovery, "larger value here")
	if smaller < 0 || larger < 0 || smaller > larger {
		t.Errorf("description does not suggest a smaller `quote_deadline_seconds` before a larger value here: %q", recovery)
	}
	for _, sentence := range splitSentences(recovery) {
		if strings.Contains(sentence, "larger value here") && !strings.Contains(sentence, "only when too little time is left") {
			t.Errorf("sentence suggesting a larger value here does not limit it to too little time being left: %q", sentence)
		}
	}
}
