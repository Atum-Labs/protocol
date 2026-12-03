package biddecline

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"sync"
	"testing"
)

var hashPattern = regexp.MustCompile(`^0x[0-9a-f]{64}$`)

func hashOf(t *testing.T, doc map[string]any) (string, error) {
	t.Helper()
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	return ComputeBidDeclineHash(raw)
}

func baseDoc() map[string]any {
	doc := map[string]any{"@context": []any{ContextURL}}
	for k, v := range base() {
		doc[k] = v
	}
	return doc
}

func mustHashDoc(t *testing.T, doc map[string]any) string {
	t.Helper()
	h, err := hashOf(t, doc)
	if err != nil {
		t.Fatalf("ComputeBidDeclineHash: %v", err)
	}
	return h
}

func TestComputeBidDeclineHash_FormatAndDeterministic(t *testing.T) {
	h := mustHashDoc(t, baseDoc())
	if !hashPattern.MatchString(h) {
		t.Fatalf("content hash %q does not match %s", h, hashPattern)
	}
	if h != mustHashDoc(t, baseDoc()) {
		t.Fatal("content hash is not deterministic")
	}
}

// Tampering with or adding any declared field must change the hash, so no field can be altered under a signature.
func TestComputeBidDeclineHash_EveryFieldIsBound(t *testing.T) {
	want := mustHashDoc(t, baseDoc())
	tampered := map[string]string{
		"payment_id":        "0x00000000000000000000000000000000000000000000000000000000000000ff",
		"quote_request_id":  "qr-1",
		"reason_code":       "AUCTION_CLOSED",
		"message":           "other",
		"issued_at":         "2026-10-13T12:00:01.000Z",
		"min_source_amount": "10001",
	}
	for field, v := range tampered {
		doc := baseDoc()
		doc[field] = v
		if mustHashDoc(t, doc) == want {
			t.Errorf("changing %s did not change the content hash", field)
		}
	}
}

// Moving the identifier between payment_id and quote_request_id must change the hash.
func TestComputeBidDeclineHash_FieldsAreNotInterchangeable(t *testing.T) {
	a := baseDoc()
	a["payment_id"], a["quote_request_id"] = "id-1", ""
	b := baseDoc()
	b["payment_id"], b["quote_request_id"] = "", "id-1"
	if mustHashDoc(t, a) == mustHashDoc(t, b) {
		t.Fatal("moving the identifier between payment_id and quote_request_id left the hash unchanged")
	}
}

func TestComputeBidDeclineHash_WireContextDoesNotMatter(t *testing.T) {
	doc := baseDoc()
	doc["@context"] = []any{"https://www.w3.org/2018/credentials/v1", ContextURL, "https://w3id.org/security/suites/secp256k1recovery-2020/v2"}
	if mustHashDoc(t, doc) != mustHashDoc(t, baseDoc()) {
		t.Fatal("the wire @context changed the content hash")
	}
}

// The schema admits 1 to 78 digits, so both edges must hash.
func TestComputeBidDeclineHash_AcceptsMinSourceAmountBounds(t *testing.T) {
	for _, v := range []string{"1", strings.Repeat("9", 78)} {
		doc := baseDoc()
		doc["min_source_amount"] = v
		if _, err := hashOf(t, doc); err != nil {
			t.Errorf("min_source_amount %q: %v", v, err)
		}
	}
}

func TestComputeBidDeclineHash_RejectsMalformed(t *testing.T) {
	cases := map[string]func(map[string]any){
		"unknown key":                       func(d map[string]any) { d["reason"] = "DECLINE_REASON_DEADLINE_TOO_SHORT" },
		"proof block":                       func(d map[string]any) { d["proof"] = map[string]any{"type": "x"} },
		"missing field":                     func(d map[string]any) { delete(d, "message") },
		"missing required quote_request_id": func(d map[string]any) { delete(d, "quote_request_id") },
		"prefixed reason_code":              func(d map[string]any) { d["reason_code"] = "decline_reason_internal" },
		"empty reason_code":                 func(d map[string]any) { d["reason_code"] = "" },
		"null field":                        func(d map[string]any) { d["message"] = nil },
		"non-UTC issued_at":                 func(d map[string]any) { d["issued_at"] = "2026-10-13T12:00:00+00:00" },
		"context without declaration":       func(d map[string]any) { d["@context"] = []any{"https://example.com/other"} },
		"zero min_source_amount":            func(d map[string]any) { d["min_source_amount"] = "0" },
		"leading zero min_source_amount":    func(d map[string]any) { d["min_source_amount"] = "010" },
		"empty min_source_amount":           func(d map[string]any) { d["min_source_amount"] = "" },
		"numeric min_source_amount":         func(d map[string]any) { d["min_source_amount"] = 10001 },
		"79 digit min_source_amount":        func(d map[string]any) { d["min_source_amount"] = "1" + strings.Repeat("0", 78) },
	}
	for name, mutate := range cases {
		doc := baseDoc()
		mutate(doc)
		if _, err := hashOf(t, doc); !errors.Is(err, ErrMalformedBidDecline) {
			t.Errorf("%s: got %v, want ErrMalformedBidDecline", name, err)
		}
	}
	if _, err := ComputeBidDeclineHash([]byte("{")); !errors.Is(err, ErrMalformedBidDecline) {
		t.Errorf("truncated JSON: got %v, want ErrMalformedBidDecline", err)
	}
}

// The embedded loader is shared process-wide; hashing concurrently must not race.
func TestComputeBidDeclineHash_Concurrent(t *testing.T) {
	want := mustHashDoc(t, baseDoc())
	raw, _ := json.Marshal(baseDoc())
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if got, err := ComputeBidDeclineHash(raw); err != nil || got != want {
				t.Errorf("concurrent hash = %q, %v", got, err)
			}
		}()
	}
	wg.Wait()
}
