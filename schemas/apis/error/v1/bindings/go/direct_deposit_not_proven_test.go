package atumerror

// A settler that cannot find an awarded direct deposit in escrow with the quoted amount and terms
// refuses the award before it reserves anything. The payer must hear that, and that it takes the
// deposit back, never the "outcome unknown, reconcile" that a rejected broadcast means.

import (
	"encoding/json"
	"strings"
	"testing"
)

const directDepositNotProven = "DIRECT_DEPOSIT_NOT_PROVEN"

func TestDirectDepositNotProven_IsACataloguedCode(t *testing.T) {
	if string(CodeDirectDepositNotProven) != directDepositNotProven {
		t.Fatalf("CodeDirectDepositNotProven = %q, want %q", CodeDirectDepositNotProven, directDepositNotProven)
	}
	e, ok := catalog.Entries[directDepositNotProven]
	if !ok {
		t.Fatalf("catalog has no entry for %s, so it would fall back to INTERNAL_ERROR", directDepositNotProven)
	}
	if e.DocsSlug != "direct-deposit-not-proven" {
		t.Errorf("docs_slug = %q, want %q", e.DocsSlug, "direct-deposit-not-proven")
	}
}

// The payment row exists when the settler refuses, so the request_id is spent: paying again
// needs a new identifier.
func TestDirectDepositNotProven_IsAPublic422ThatSpendsTheRequestID(t *testing.T) {
	const detail = "direct_deposit_refused: short"

	pub := New(CodeDirectDepositNotProven, detail, "req_direct_1", SchemaJsonDomainSETTLERAGENT, nil).ToErrorResponse()

	if pub.Code != directDepositNotProven {
		t.Errorf("public code = %q, want %s", pub.Code, directDepositNotProven)
	}
	if pub.HTTPStatus() != 422 {
		t.Errorf("http status = %d, want 422", pub.HTTPStatus())
	}
	if pub.RetryClassification != RetryWithNewIdentifier {
		t.Errorf("retry classification = %q, want %q", pub.RetryClassification, RetryWithNewIdentifier)
	}
	if pub.RequestIdReusable == nil || *pub.RequestIdReusable {
		t.Errorf("the payment exists, so request_id_reusable must be present and false, got %v", pub.RequestIdReusable)
	}
	body, err := json.Marshal(pub)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(body), detail) {
		t.Errorf("internal detail leaked into the wire body: %s", body)
	}
}

// The no-funds statement rests on the settlement provider's report, so it reads as reported; and
// the payer is told to take the deposit back, never to reconcile.
func TestDirectDepositNotProven_MessageSaysNoFundsMovedAndToTakeTheDepositBack(t *testing.T) {
	e := catalog.Entries[directDepositNotProven]
	msg := strings.ToLower(e.PublicMessage)
	reportedAt, claimAt := strings.Index(msg, "reported"), strings.Index(msg, "moved no funds")
	if reportedAt < 0 || claimAt < 0 || reportedAt > claimAt {
		t.Errorf("public_message must report that no funds moved, attributed to the provider: %q", e.PublicMessage)
	}
	if !strings.Contains(msg, "take back") {
		t.Errorf("public_message does not tell the payer to take the deposit back: %q", e.PublicMessage)
	}
	if strings.Contains(msg, "reconcile") {
		t.Errorf("public_message tells the payer to reconcile, which this code must not do: %q", e.PublicMessage)
	}
}
