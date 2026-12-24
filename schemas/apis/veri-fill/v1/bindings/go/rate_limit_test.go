package verifill

import (
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/atum-labs/protocol/schemas/apis/veri-fill/v1/bindings/go/generated"
)

// Every route but /health can answer 429 RATE_LIMIT_EXCEEDED, from the service or from the edge in
// front of it, so every one of them declares it, with the shared ErrorResponse body and the optional
// Retry-After header. A route added without it would put an undeclared status on the wire.
// /health is exempt from every limit, so it must not declare one.
func TestEveryRouteButHealthDeclaresTheRateLimit(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	paths := regexp.MustCompile(`(?m)^  (/\S*):$`).FindAllStringSubmatch(string(raw), -1)
	if len(paths) < 7 {
		t.Fatalf("found %d routes in openapi.yaml, want at least 7; did the layout change?", len(paths))
	}
	want := []string{
		"        '429':\n          description: |\n            `RATE_LIMIT_EXCEEDED`.",
		"          headers:\n            Retry-After:\n              $ref: '#/components/headers/RetryAfterOptional'\n",
	}
	for _, p := range paths {
		route := specBlock(t, "  "+p[1]+":", "  /")
		if p[1] == "/health" {
			if strings.Contains(route, "'429':") {
				t.Errorf("/health declares a 429, but it is exempt from every limit")
			}
			continue
		}
		for _, w := range want {
			if !strings.Contains(route, w) {
				t.Errorf("%s lacks %q", p[1], w)
			}
		}
		_, after, ok := strings.Cut(route, "        '429':\n")
		if !ok {
			continue
		}
		body, _, _ := strings.Cut(after, "\n        '")
		if !strings.Contains(body, "$ref: '#/components/schemas/ErrorResponse'") {
			t.Errorf("%s: the 429 does not carry the shared ErrorResponse", p[1])
		}
	}
	header := specBlock(t, "    RetryAfterOptional:", "    ")
	for _, w := range []string{"        type: integer\n", "        minimum: 1\n"} {
		if !strings.Contains(header, w) {
			t.Errorf("RetryAfterOptional lacks %q", w)
		}
	}
}

// The generated client hands a 429 back as an ErrorResponse a caller can read the code from, on the
// two routes a settler retries until it gets a verdict.
func TestGeneratedClientReadsTheRateLimitBody(t *testing.T) {
	const body = `{"code":"RATE_LIMIT_EXCEEDED","message":"Too many requests.","request_id":"req_1"}`
	resp := func() *http.Response {
		return &http.Response{
			StatusCode: http.StatusTooManyRequests,
			Header:     http.Header{"Content-Type": {"application/json"}, "Retry-After": {"30"}},
			Body:       io.NopCloser(strings.NewReader(body)),
		}
	}
	refund, err := generated.ParseGenerateRefundSignatureHTTPResponse(resp())
	if err != nil {
		t.Fatal(err)
	}
	if refund.JSON429 == nil || refund.JSON429.Code != "RATE_LIMIT_EXCEEDED" {
		t.Errorf("refund: JSON429 = %+v, want the RATE_LIMIT_EXCEEDED body", refund.JSON429)
	}
	fulfillment, err := generated.ParseVerifyFulfillmentHTTPResponse(resp())
	if err != nil {
		t.Fatal(err)
	}
	if fulfillment.JSON429 == nil || fulfillment.JSON429.Code != "RATE_LIMIT_EXCEEDED" {
		t.Errorf("fulfillment: JSON429 = %+v, want the RATE_LIMIT_EXCEEDED body", fulfillment.JSON429)
	}
}

// specBlock is openapi.yaml from the line start to the next line that begins with next at the same
// indent, read as text.
func specBlock(t *testing.T, start, next string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.SplitAfter(string(raw), "\n")
	for i, line := range lines {
		if line != start+"\n" {
			continue
		}
		end := len(lines)
		for j := i + 1; j < len(lines); j++ {
			if strings.HasPrefix(lines[j], next) && !strings.HasPrefix(lines[j], next+" ") {
				end = j
				break
			}
		}
		return strings.Join(lines[i:end], "")
	}
	t.Fatalf("%q not found in openapi.yaml", start)
	return ""
}
