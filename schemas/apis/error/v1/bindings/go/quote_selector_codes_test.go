package atumerror

import (
	"strings"
	"testing"
)

// A quote request must name the account that signs the award's reserve, so neither refusal may
// point the caller at leaving quote_selector out.
func TestCatalog_QuoteSelectorCodes(t *testing.T) {
	want := map[Code]string{
		CodeMissingQuoteSelector:    "MISSING_QUOTE_SELECTOR",
		CodeQuoteSelectorNotAllowed: "QUOTE_SELECTOR_NOT_ALLOWED",
		CodeInvalidQuoteSelector:    "INVALID_QUOTE_SELECTOR",
	}
	for code, publicCode := range want {
		e, ok := catalog.Entries[string(code)]
		if !ok {
			t.Errorf("%s: no catalog entry", code)
			continue
		}
		if e.PublicCode != publicCode || e.HTTPStatus != 400 {
			t.Errorf("%s: got %s %d, want %s 400", code, e.PublicCode, e.HTTPStatus, publicCode)
		}
		if e.RetryClassification != NotRetryableFixRequest {
			t.Errorf("%s: retry_classification %q, want %q", code, e.RetryClassification, NotRetryableFixRequest)
		}
		if e.RequestIdReusable == nil || !*e.RequestIdReusable {
			t.Errorf("%s: a refused quote request stores nothing, so request_id_reusable must be true", code)
		}
		msg := strings.ToLower(e.PublicMessage)
		if strings.Contains(msg, "omit") {
			t.Errorf("%s: message %q tells the caller to omit quote_selector", code, e.PublicMessage)
		}
		// Only the quote-request prepare returns INVALID_QUOTE_SELECTOR, and its body names the
		// account source_account; quote-create's body nests it as source.account.
		usual := "source.account"
		if code == CodeInvalidQuoteSelector {
			usual = "source_account"
		}
		if !strings.Contains(msg, usual) {
			t.Errorf("%s: message %q does not name %s as the usual selector", code, e.PublicMessage, usual)
		}
	}
}

func TestCatalog_ReserverMismatchNamesNoFallback(t *testing.T) {
	e := catalog.Entries[string(CodeReserverMismatch)]
	if strings.Contains(strings.ToLower(e.PublicMessage), "source account") {
		t.Errorf("message %q still describes a source account fallback", e.PublicMessage)
	}
}

// INVALID_QUOTE_SELECTOR checks the selector as INVALID_SOURCE_ACCOUNT checks the source account, so
// its message says which spellings pass.
func TestCatalog_InvalidQuoteSelectorStatesTheRule(t *testing.T) {
	msg := catalog.Entries[string(CodeInvalidQuoteSelector)].PublicMessage
	for _, part := range []string{"whitespace", "lowercase 0x", "EIP-55 checksum"} {
		if !strings.Contains(msg, part) {
			t.Errorf("message %q does not say %q", msg, part)
		}
	}
}
