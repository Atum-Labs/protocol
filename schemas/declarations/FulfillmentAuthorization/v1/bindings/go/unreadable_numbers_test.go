package fulfillmentauthorization_test

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"

	fulfillmentauthorization "github.com/atum-labs/protocol/schemas/declarations/FulfillmentAuthorization/v1/bindings/go"
	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard"
	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard/schemaguardtest"
)

// The declaration modules' copies of this file differ only in the package clause, the import of
// the module under test, and this line.
func validate(document []byte) error { return fulfillmentauthorization.Validate(document) }

// loadProbes reads the schema from this module's own directory only: the module is also tested
// on its own, where files outside it do not exist.
func loadProbes(t *testing.T) ([]byte, []schemaguardtest.Probe) {
	t.Helper()
	schema, err := os.ReadFile("schema.json")
	if err != nil {
		t.Fatalf("read schema.json: %v", err)
	}
	probes, err := schemaguardtest.Probes(schema)
	if err != nil {
		t.Fatalf("Probes(schema.json): %v", err)
	}
	return schema, probes
}

// validateRecovering turns a panic into a test failure of the one probe that caused it, instead of
// a crash that hides every other probe's result.
func validateRecovering(t *testing.T, document []byte) (err error) {
	t.Helper()
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("Validate panicked: %v\ndocument: %s", r, document)
		}
	}()
	return validate(document)
}

// refusalPath returns the path a refusal names: the text between the last "number at " and the
// ": " that follows it.
func refusalPath(t *testing.T, err error) string {
	t.Helper()
	text := err.Error()
	const marker = "number at "
	start := strings.LastIndex(text, marker)
	if start < 0 {
		t.Fatalf("refusal %q names no path (no %q)", text, marker)
	}
	rest := text[start+len(marker):]
	end := strings.Index(rest, ": ")
	if end < 0 {
		t.Fatalf("refusal %q has no %q after the path", text, ": ")
	}
	return rest[:end]
}

// expectRefusal asserts that Validate refuses document as holding an unreadable number at want.
func expectRefusal(t *testing.T, document []byte, want string) {
	t.Helper()
	err := validateRecovering(t, document)
	if err == nil {
		t.Fatalf("Validate accepted a document holding 1e400 at %s\ndocument: %s", want, document)
	}
	if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
		t.Fatalf("Validate error does not wrap ErrUnreadableNumber: %v\ndocument: %s", err, document)
	}
	if got := refusalPath(t, err); got != want {
		t.Fatalf("refusal path = %q, want %q\nerror: %v", got, want, err)
	}
}

// withRootMember appends a member to a JSON object document, so it is the last number in document
// order. It reports false for a document that is not an object.
func withRootMember(document []byte, member string) ([]byte, bool) {
	trimmed := bytes.TrimSpace(document)
	if len(trimmed) < 2 || trimmed[0] != '{' || trimmed[len(trimmed)-1] != '}' {
		return nil, false
	}
	body := bytes.TrimSpace(trimmed[1 : len(trimmed)-1])
	if len(body) == 0 {
		return []byte("{" + member + "}"), true
	}
	return []byte(fmt.Sprintf("{%s,%s}", body, member)), true
}

func TestProbesCoverThisSchema(t *testing.T) {
	_, probes := loadProbes(t)
	if len(probes) == 0 {
		t.Fatal("Probes(schema.json) found no const, enum or uniqueItems keyword to probe")
	}
}

// Every value comparison the schema makes is refused, naming the position of the number, before
// the schema library sees a number it cannot convert.
func TestValidateRefusesUnreadableNumberAtEveryComparison(t *testing.T) {
	_, probes := loadProbes(t)
	for _, p := range probes {
		t.Run(p.Keyword+p.Path, func(t *testing.T) {
			expectRefusal(t, p.Document, p.NumberPath)
		})
	}
}

// Guards the probes themselves: a Hazardous probe that the library alone does not panic on would
// make the refusal test above pass without exercising a real comparison.
func TestHazardousProbesReachALibraryComparison(t *testing.T) {
	schema, probes := loadProbes(t)
	for _, p := range probes {
		if !p.Hazardous {
			continue
		}
		t.Run(p.Keyword+p.Path, func(t *testing.T) {
			panicked, err := schemaguardtest.LibraryPanics(schema, p.Document)
			if err != nil {
				t.Fatalf("LibraryPanics: %v", err)
			}
			if !panicked {
				t.Fatalf("the schema library did not panic on the Hazardous probe\ndocument: %s", p.Document)
			}
		})
	}
}

// A readable number in the same position, whole, fractional or the smallest subnormal, is left to
// the schema: the refusal is about how the number reads, not its position.
func TestValidateLeavesReadableNumbersToTheSchema(t *testing.T) {
	_, probes := loadProbes(t)
	for _, p := range probes {
		t.Run(p.Keyword+p.Path, func(t *testing.T) {
			for _, replacement := range []string{"1", "0.5", "4.9e-324"} {
				document := bytes.ReplaceAll(p.Document, []byte("1e400"), []byte(replacement))
				err := validateRecovering(t, document)
				if errors.Is(err, schemaguard.ErrUnreadableNumber) {
					t.Fatalf("Validate refused readable %s as unreadable: %v\ndocument: %s", replacement, err, document)
				}
			}
		})
	}
}

// A non-zero number that rounds to zero is refused like one too large: a float64 cannot hold its
// value either, and an exponent far beyond the range is refused without being evaluated.
func TestValidateRefusesNumbersThatRoundToZero(t *testing.T) {
	_, probes := loadProbes(t)
	for _, p := range probes {
		t.Run(p.Keyword+p.Path, func(t *testing.T) {
			for _, replacement := range []string{"1e-999999", "1e-400"} {
				document := bytes.ReplaceAll(p.Document, []byte("1e400"), []byte(replacement))
				expectRefusal(t, document, p.NumberPath)
			}
		})
	}
}

// The refusal covers numbers the schema never compares too, so it does not depend on the schema
// declaring a comparison at that position.
func TestValidateRefusesUnreadableNumberOutsideAnyComparison(t *testing.T) {
	_, probes := loadProbes(t)
	for _, p := range probes {
		readable := bytes.ReplaceAll(p.Document, []byte("1e400"), []byte("1"))
		document, ok := withRootMember(readable, `"zzUnreadable":1e400`)
		if !ok {
			continue
		}
		t.Run(p.Keyword+p.Path, func(t *testing.T) {
			expectRefusal(t, document, "$.zzUnreadable")
		})
	}
}
