package atumerror

// An award of a direct deposit the escrow does not hold yet is refused before anything is written:
// the payer may not have funded it, or the deposit was mined a moment ago. The same award can be
// sent again once the deposit is there, so the request_id stays reusable.

import (
	"encoding/json"
	"strings"
	"testing"
)

const directDepositNotFound = "DIRECT_DEPOSIT_NOT_FOUND"

func TestDirectDepositNotFound_IsACataloguedCode(t *testing.T) {
	if string(CodeDirectDepositNotFound) != directDepositNotFound {
		t.Fatalf("CodeDirectDepositNotFound = %q, want %q", CodeDirectDepositNotFound, directDepositNotFound)
	}
	e, ok := catalog.Entries[directDepositNotFound]
	if !ok {
		t.Fatalf("catalog has no entry for %s, so it would fall back to INTERNAL_ERROR", directDepositNotFound)
	}
	if e.DocsSlug != "direct-deposit-not-found" {
		t.Errorf("docs_slug = %q, want %q", e.DocsSlug, "direct-deposit-not-found")
	}
}

func TestDirectDepositNotFound_IsAPublic409ThatKeepsTheRequestID(t *testing.T) {
	const detail = "deposit check: deposit_missing"

	pub := New(CodeDirectDepositNotFound, detail, "req_direct_1", SchemaJsonDomainPAYMENTGATEWAY, nil).ToErrorResponse()

	if pub.Code != directDepositNotFound {
		t.Errorf("public code = %q, want %s", pub.Code, directDepositNotFound)
	}
	if pub.HTTPStatus() != 409 {
		t.Errorf("http status = %d, want 409", pub.HTTPStatus())
	}
	if pub.RetryClassification != RetryAfterDelay {
		t.Errorf("retry classification = %q, want %q", pub.RetryClassification, RetryAfterDelay)
	}
	if pub.RequestIdReusable == nil || !*pub.RequestIdReusable {
		t.Errorf("nothing was written, so request_id_reusable must be present and true, got %v", pub.RequestIdReusable)
	}
	body, err := json.Marshal(pub)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(body), detail) {
		t.Errorf("internal detail leaked into the wire body: %s", body)
	}
}

// The payer is told that nothing happened and to fund the deposit only if it has not yet: a second deposit
// under the same deposit_nonce reverts. The refund is offered only for another amount, because a deposit of
// the right amount still pays this award once it is mined.
func TestDirectDepositNotFound_MessageOffersTheRefundOnlyForAnotherAmount(t *testing.T) {
	msg := catalog.Entries[directDepositNotFound].PublicMessage
	lower := strings.ToLower(msg)
	for _, want := range []string{
		"nothing was awarded or charged",
		"if you have not funded it yet, fund the deposit",
		"do not fund again",
	} {
		if !strings.Contains(lower, want) {
			t.Errorf("public_message does not say %q: %q", want, msg)
		}
	}

	const condition = "If you funded another amount, "
	before, advice, found := strings.Cut(msg, condition)
	if !found {
		t.Fatalf("public_message has no sentence starting %q: %q", condition, msg)
	}
	beforeLower := strings.ToLower(before)
	if strings.Contains(beforeLower, "refund") || strings.Contains(beforeLower, "back") {
		t.Errorf("public_message offers the refund before naming its condition: %q", msg)
	}
	const wantAdvice = "award an open quote with that source_amount, or take the deposit back with the " +
		"escrow's refundUnreserved. A new quote request needs a new deposit_nonce."
	if advice != wantAdvice {
		t.Errorf("after %q the message says %q, want %q", condition, advice, wantAdvice)
	}
}

// The README splits the guidance: fund and resend only when nothing was funded yet; a payer that funded
// another amount or took the deposit back must not fund again, since the escrow spends the nonce once.
func TestDirectDepositNotFound_READMENeverTellsAPayerThatFundedToFundAgain(t *testing.T) {
	const heading = "An award whose direct deposit is not in the escrow yet"
	lines, found := readmeSection(t, heading)
	if !found {
		t.Fatalf("README has no heading %q", heading)
	}
	section := strings.Join(lines, " ")
	for _, want := range []string{
		"**Not funded yet, or funded a moment ago:**",
		"**Already funded a different amount, or took the deposit back:** do not fund again.",
		"`NonceAlreadyUsed`",
		"`refundUnreserved`",
		"new `deposit_nonce`",
	} {
		if !strings.Contains(section, want) {
			t.Errorf("README section %q does not say %q: %q", heading, want, section)
		}
	}
}
