package atumerror

// A settler that refuses an award for lack of destination liquidity does so before
// signing or broadcasting any deposit. The payer must hear that the provider reported
// declining before any deposit and that a new quote is the way forward, never the
// "outcome unknown, reconcile" that a rejected broadcast means.

import (
	"bufio"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

const destinationLiquidityRefused = "DESTINATION_LIQUIDITY_REFUSED"

func TestDestinationLiquidityRefused_IsACataloguedInternalCode(t *testing.T) {
	if string(CodeDestinationLiquidityRefused) != destinationLiquidityRefused {
		t.Fatalf("CodeDestinationLiquidityRefused = %q, want %q", CodeDestinationLiquidityRefused, destinationLiquidityRefused)
	}
	if _, ok := catalog.Entries[destinationLiquidityRefused]; !ok {
		t.Fatalf("catalog has no entry for %s, so it would fall back to INTERNAL_ERROR", destinationLiquidityRefused)
	}
}

// The payment row already exists when the settler refuses, so the request_id is
// spent. The award was made off chain but no deposit followed it, so a new
// identifier against a new quote is the way forward.
func TestDestinationLiquidityRefused_IsAPublicQuoteNotHonoredThatSpendsTheRequestID(t *testing.T) {
	const detail = "settler destination balance 12.5 below required 100 on eip155:42161"

	pub := New(CodeDestinationLiquidityRefused, detail, "req_liquidity_1", SchemaJsonDomainSETTLERAGENT, nil).ToErrorResponse()

	if pub.Code != "QUOTE_NOT_HONORED" {
		t.Errorf("public code = %q, want QUOTE_NOT_HONORED", pub.Code)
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
	if strings.Contains(pub.Message, detail) {
		t.Errorf("internal detail leaked into the public message: %q", pub.Message)
	}
	body, err := json.Marshal(pub)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(body), detail) {
		t.Errorf("internal detail leaked into the wire body: %s", body)
	}
}

func TestDestinationLiquidityRefused_DocsSlugIsQuoteNotHonored(t *testing.T) {
	e, ok := catalog.Entries[destinationLiquidityRefused]
	if !ok {
		t.Fatalf("catalog has no entry for %s", destinationLiquidityRefused)
	}
	if e.DocsSlug != "quote-not-honored" {
		t.Errorf("docs_slug = %q, want %q", e.DocsSlug, "quote-not-honored")
	}
}

// QUOTE_NOT_HONORED carries no factual guarantee, so its message may only relay
// what the settlement provider reported rather than assert that funds did not
// move; and unlike BROADCAST_REJECTED it must not send the payer to reconcile.
func TestDestinationLiquidityRefused_MessageRelaysTheProviderReportAndNothingToReconcile(t *testing.T) {
	e, ok := catalog.Entries[destinationLiquidityRefused]
	if !ok {
		t.Fatalf("catalog has no entry for %s", destinationLiquidityRefused)
	}
	msg := strings.ToLower(e.PublicMessage)
	const attribution, claim = "reported", "before making any deposit"
	reportedAt := strings.Index(msg, attribution)
	claimAt := strings.Index(msg, claim)
	if reportedAt < 0 {
		t.Errorf("public_message does not attribute its statement to a report (no %q): %q", attribution, e.PublicMessage)
	}
	if claimAt < 0 {
		t.Errorf("public_message does not say the refusal came %q: %q", claim, e.PublicMessage)
	}
	if reportedAt >= 0 && claimAt >= 0 && reportedAt > claimAt {
		t.Errorf("%q must precede %q so the no-deposit statement reads as reported, not asserted: %q", attribution, claim, e.PublicMessage)
	}
	if strings.Contains(msg, "no funds") {
		t.Errorf("public_message states as fact that no funds moved, a guarantee this code does not carry: %q", e.PublicMessage)
	}
	if strings.Contains(msg, "reconcile") {
		t.Errorf("public_message tells the payer to reconcile, which this code must not do: %q", e.PublicMessage)
	}
	broadcast, ok := catalog.Entries[string(CodeBroadcastRejected)]
	if !ok {
		t.Fatalf("catalog has no entry for %s to compare against", CodeBroadcastRejected)
	}
	if e.PublicMessage == broadcast.PublicMessage {
		t.Errorf("public_message is identical to BROADCAST_REJECTED's: %q", e.PublicMessage)
	}
}

// A settlement provider can decline an award for a payment the payer funded itself.
// Nothing reserved that deposit, so only the payer can take it back, and the message
// must say so.
func TestDestinationLiquidityRefused_MessageTellsThePayerToTakeBackItsDeposit(t *testing.T) {
	e, ok := catalog.Entries[destinationLiquidityRefused]
	if !ok {
		t.Fatalf("catalog has no entry for %s", destinationLiquidityRefused)
	}
	if !strings.Contains(strings.ToLower(e.PublicMessage), "take back any deposit you made") {
		t.Errorf("public_message does not tell the payer to take back its deposit: %q", e.PublicMessage)
	}
}

// The README tells a payer that funded the escrow itself to take the deposit back
// before it pays again, as for DIRECT_DEPOSIT_NOT_PROVEN.
func TestDestinationLiquidityRefused_READMETakesTheDepositBackBeforeANewRequest(t *testing.T) {
	const heading = "A settlement provider that declines an award"
	lines, found := readmeSection(t, heading)
	if !found {
		t.Fatalf("README has no heading %q", heading)
	}
	section := strings.Join(lines, " ")
	for _, want := range []string{"funded the escrow itself", "takes back the deposit", "`DIRECT_DEPOSIT_NOT_PROVEN`"} {
		if !strings.Contains(section, want) {
			t.Errorf("README section %q does not say %q: %q", heading, want, section)
		}
	}
	takeBack, retry := strings.Index(section, "takes back the deposit"), strings.Index(section, "new `request_id`")
	if takeBack < 0 || retry < 0 || takeBack > retry {
		t.Errorf("README section %q must tell the payer to take the deposit back before paying again: %q", heading, section)
	}
}

// readmeSection returns the trimmed lines between the heading whose text is
// exactly heading and the next heading of any level, and whether it was found.
func readmeSection(t *testing.T, heading string) ([]string, bool) {
	t.Helper()
	f, err := os.Open("../../README.md")
	if err != nil {
		t.Fatalf("open README: %v", err)
	}
	defer f.Close()

	var (
		inSection, found bool
		lines            []string
	)
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if strings.HasPrefix(line, "#") {
			if inSection {
				break
			}
			if strings.TrimSpace(strings.TrimLeft(line, "#")) == heading {
				inSection, found = true, true
			}
			continue
		}
		if inSection {
			lines = append(lines, line)
		}
	}
	if err := sc.Err(); err != nil {
		t.Fatalf("read README: %v", err)
	}
	return lines, found
}

// QUOTE_NOT_HONORED's "nothing moved" rests on the settlement provider's own
// report. The guarantee table lists only codes whose claim is a guarantee, so this
// code must not be listed there.
func TestQuoteNotHonored_IsNotListedInTheFactualGuaranteeTable(t *testing.T) {
	const heading = "Codes that carry a factual guarantee"
	lines, found := readmeSection(t, heading)
	if !found {
		t.Fatalf("README has no heading %q", heading)
	}

	var rows []string
	for _, line := range lines {
		if strings.HasPrefix(line, "|") {
			rows = append(rows, line)
			continue
		}
		if len(rows) > 0 {
			// Only the first table under the heading is the guarantee table.
			break
		}
	}
	if len(rows) < 3 {
		t.Fatalf("section %q has no table with body rows: %q", heading, rows)
	}

	var sawServicePaused bool
	for _, row := range rows[2:] {
		cells := strings.Split(strings.Trim(row, "|"), "|")
		switch strings.TrimSpace(cells[0]) {
		case "`QUOTE_NOT_HONORED`":
			t.Errorf("the %q table lists `QUOTE_NOT_HONORED`, whose guarantee is only the provider's report: %q", heading, row)
		case "`SERVICE_PAUSED`":
			sawServicePaused = true
		}
	}
	// Without a known row the absence check above could pass on the wrong table.
	if !sawServicePaused {
		t.Errorf("the %q table has no `SERVICE_PAUSED` row, so it is not the guarantee table; rows: %q", heading, rows)
	}
}
