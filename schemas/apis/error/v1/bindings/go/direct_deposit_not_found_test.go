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

// The refund is offered only once waiting cannot help, because a deposit that is not mined yet still
// pays this award, and only if no quote was awarded, because that award may hold the deposit.
func TestDirectDepositNotFound_MessageSaysWhenToTakeTheDepositBack(t *testing.T) {
	const want = "The escrow holds no deposit for this award yet. Nothing was awarded or charged. If you have not " +
		"funded it, fund the quote's exact source_amount. Do not fund twice: send the award again once your deposit " +
		"is mined. If this persists, check the quote request's status: if no quote was awarded, take the deposit back " +
		"with refundUnreserved, or, if you funded another amount, award an open quote with that source_amount. If you " +
		"took it back, open a new quote request with a new deposit_nonce."
	if got := catalog.Entries[directDepositNotFound].PublicMessage; got != want {
		t.Errorf("public_message = %q, want %q", got, want)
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
