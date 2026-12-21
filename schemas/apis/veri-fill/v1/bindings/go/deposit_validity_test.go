package verifill

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// The generated DepositValidityReason constants carry the strings the spec lists, each under its own
// name: x-enum-varnames pairs names with values by position, so a reordered list would swap them.
func TestDepositValidityReasonConstantsMatchTheSpec(t *testing.T) {
	pairs := [][2]string{
		{string(DepositValidityReasonVerified), "verified"},
		{string(DepositValidityReasonDepositMissing), "deposit_missing"},
		{string(DepositValidityReasonDepositMismatch), "deposit_mismatch"},
		{string(DepositValidityReasonDepositUnverifiable), "deposit_unverifiable"},
		{string(DepositValidityReasonUnsupportedChain), "unsupported_chain"},
		{string(DepositValidityReasonMalformed), "malformed"},
	}
	var want []string
	for _, pair := range pairs {
		if pair[0] != pair[1] {
			t.Errorf("generated constant %q, want %q", pair[0], pair[1])
		}
		want = append(want, pair[1])
	}
	if spec := specEnum(t, "DepositValidityReason"); !slices.Equal(spec, slices.Sorted(slices.Values(want))) {
		t.Errorf("DepositValidityReason: the spec lists %v, the constants cover %v", spec, want)
	}
}

// The route answers the payment gateway alone, as its two signature siblings do, and takes exactly the
// four members, both 32-byte values in 0x hex: a loosened block here changes who may read the chain
// through this service, or what it reads.
func TestDepositValidityRouteIsGatewayOnlyWithFourMembers(t *testing.T) {
	route := specBlock(t, "  /v1/deposit-validity:", "  /")
	for _, want := range []string{
		"      operationId: checkDepositValidity\n",
		"        - Deposits\n",
		"      security:\n        - paymentGatewayIdToken: []\n",
		"        '401':\n",
		"        '403':\n",
	} {
		if !strings.Contains(route, want) {
			t.Errorf("/v1/deposit-validity lacks %q", want)
		}
	}
	request := specBlock(t, "    DepositValidityRequest:", "    ")
	if !strings.Contains(request, "      required:\n        - chain_id\n        - escrow\n        - deposit_id\n        - deposit_hash\n      properties:") {
		t.Errorf("DepositValidityRequest does not require exactly chain_id, escrow, deposit_id and deposit_hash")
	}
	if got := propertyKeys(request); !slices.Equal(got, []string{"chain_id", "escrow", "deposit_id", "deposit_hash"}) {
		t.Errorf("DepositValidityRequest has properties %v, want exactly chain_id, escrow, deposit_id and deposit_hash", got)
	}
	if n := strings.Count(request, "          pattern: '^0x[0-9a-fA-F]{64}$'\n"); n != 2 {
		t.Errorf("DepositValidityRequest has %d 32-byte hex patterns, want 2 (deposit_id, deposit_hash)", n)
	}
}

// A zero id or hash is refused before any read: an empty slot reads as zero, so a zero hash would
// otherwise come back verified for every unfunded id.
func TestDepositValiditySpecRefusesAZeroIDOrHash(t *testing.T) {
	route := specBlock(t, "  /v1/deposit-validity:", "  /")
	if !strings.Contains(route, "A zero `deposit_id` or\n        `deposit_hash` is answered with `malformed` and the chain is not read") {
		t.Errorf("/v1/deposit-validity does not say that a zero deposit_id or deposit_hash is malformed")
	}
	reason := specBlock(t, "    DepositValidityReason:", "    ")
	if !strings.Contains(reason, "`malformed`: a member cannot be read as its type, or `deposit_id` or `deposit_hash` is\n        zero.") {
		t.Errorf("DepositValidityReason's malformed does not cover a zero deposit_id or deposit_hash")
	}
}

// propertyKeys lists the member names directly under a schema block's properties, in order.
func propertyKeys(block string) []string {
	_, props, ok := strings.Cut(block, "      properties:\n")
	if !ok {
		return nil
	}
	var keys []string
	for _, line := range strings.SplitAfter(props, "\n") {
		if strings.HasPrefix(line, "        ") && !strings.HasPrefix(line, "         ") && strings.HasSuffix(line, ":\n") {
			keys = append(keys, strings.TrimSuffix(strings.TrimSpace(line), ":"))
		}
	}
	return keys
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

// The token's description names exactly the routes whose security block asks for it, so its "every
// other route takes no credentials" stays true as routes are added.
func TestPaymentGatewayIdTokenDescriptionNamesEveryGatedRoute(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var gated []string
	route := ""
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(line, "  /") && strings.HasSuffix(line, ":") {
			route = strings.TrimSuffix(strings.TrimSpace(line), ":")
		}
		if route != "" && line == "        - paymentGatewayIdToken: []" {
			gated = append(gated, route)
		}
		if line == "components:" {
			break
		}
	}
	if len(gated) == 0 {
		t.Fatal("no route asks for paymentGatewayIdToken")
	}
	scheme := strings.Join(strings.Fields(specBlock(t, "    paymentGatewayIdToken:", "    ")), " ")
	named := strings.Count(scheme, "`POST /v1/")
	if named != len(gated) {
		t.Errorf("the description names %d routes, %d ask for the token: %v", named, len(gated), gated)
	}
	for _, path := range gated {
		if !strings.Contains(scheme, "`POST "+path+"`") {
			t.Errorf("%s asks for paymentGatewayIdToken, but the scheme's description does not name it", path)
		}
	}
}
