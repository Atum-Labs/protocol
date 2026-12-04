package schemaguardtest

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard"
)

// CheckValidator runs the unreadable-number suite against validate, a declaration's Validate,
// using every probe Probes derives from schema, the schema validate compiles. Each part of the
// suite is a subtest, so one failing part does not hide the others.
func CheckValidator(t *testing.T, schema []byte, validate func([]byte) error) {
	t.Helper()
	probes, err := Probes(schema)
	if err != nil {
		t.Fatalf("Probes(schema): %v", err)
	}

	t.Run("ProbesCoverThisSchema", func(t *testing.T) {
		if len(probes) == 0 {
			t.Fatal("Probes(schema) found no const, enum or uniqueItems keyword to probe")
		}
	})

	// Every value comparison the schema makes is refused, naming the position of the number,
	// before the schema library sees a number it cannot convert.
	t.Run("ValidateRefusesUnreadableNumberAtEveryComparison", func(t *testing.T) {
		for _, p := range probes {
			t.Run(p.Keyword+p.Path, func(t *testing.T) {
				expectRefusal(t, validate, p.Document, p.NumberPath)
			})
		}
	})

	// Guards the probes themselves: a Hazardous probe that the library alone does not panic on
	// would make the refusal test above pass without exercising a real comparison.
	t.Run("HazardousProbesReachALibraryComparison", func(t *testing.T) {
		for _, p := range probes {
			if !p.Hazardous {
				continue
			}
			t.Run(p.Keyword+p.Path, func(t *testing.T) {
				panicked, err := LibraryPanics(schema, p.Document)
				if err != nil {
					t.Fatalf("LibraryPanics: %v", err)
				}
				if !panicked {
					t.Fatalf("the schema library did not panic on the Hazardous probe\ndocument: %s", p.Document)
				}
			})
		}
	})

	// A readable number in the same position, whole, fractional or the smallest subnormal, is
	// left to the schema: the refusal is about how the number reads, not its position.
	t.Run("ValidateLeavesReadableNumbersToTheSchema", func(t *testing.T) {
		for _, p := range probes {
			t.Run(p.Keyword+p.Path, func(t *testing.T) {
				for _, replacement := range []string{"1", "0.5", "4.9e-324"} {
					document := bytes.ReplaceAll(p.Document, []byte("1e400"), []byte(replacement))
					err := validateRecovering(t, validate, document)
					if errors.Is(err, schemaguard.ErrUnreadableNumber) {
						t.Fatalf("Validate refused readable %s as unreadable: %v\ndocument: %s", replacement, err, document)
					}
				}
			})
		}
	})

	// A non-zero number that rounds to zero is refused like one too large: a float64 cannot hold
	// its value either, and an exponent far beyond the range is refused without being evaluated.
	t.Run("ValidateRefusesNumbersThatRoundToZero", func(t *testing.T) {
		for _, p := range probes {
			t.Run(p.Keyword+p.Path, func(t *testing.T) {
				for _, replacement := range []string{"1e-999999", "1e-400"} {
					document := bytes.ReplaceAll(p.Document, []byte("1e400"), []byte(replacement))
					expectRefusal(t, validate, document, p.NumberPath)
				}
			})
		}
	})

	// The refusal covers numbers the schema never compares too, so it does not depend on the
	// schema declaring a comparison at that position.
	// A schema whose probes are all bare values gives this part nothing to append to, and it must
	// say so rather than pass having checked nothing.
	t.Run("ValidateRefusesUnreadableNumberOutsideAnyComparison", func(t *testing.T) {
		exercised := 0
		for _, p := range probes {
			readable := bytes.ReplaceAll(p.Document, []byte("1e400"), []byte("1"))
			document, ok := WithRootMember(readable, `"zzUnreadable":1e400`)
			if !ok {
				continue
			}
			exercised++
			t.Run(p.Keyword+p.Path, func(t *testing.T) {
				expectRefusal(t, validate, document, "$.zzUnreadable")
			})
		}
		if exercised == 0 {
			t.Fatal("no probe document was an object, so no unreadable number outside a comparison was checked")
		}
	})
}

// validateRecovering turns a panic into a test failure of the one probe that caused it, instead of
// a crash that hides every other probe's result. A flag set after the call, not the recovered
// value, tells a panic from a return: under GODEBUG panicnil=1, recover returns nil for panic(nil).
func validateRecovering(t *testing.T, validate func([]byte) error, document []byte) (err error) {
	t.Helper()
	returned := false
	defer func() {
		if !returned {
			r := recover()
			t.Fatalf("Validate panicked: %v\ndocument: %s", r, document)
		}
	}()
	err = validate(document)
	returned = true
	return err
}

// RefusalPath returns the path a refusal names: the text between the last "number at " and the
// ": " that follows it. It fails the test when err names no path in that form.
func RefusalPath(t *testing.T, err error) string {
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

// expectRefusal asserts that validate refuses document as holding an unreadable number at want.
func expectRefusal(t *testing.T, validate func([]byte) error, document []byte, want string) {
	t.Helper()
	err := validateRecovering(t, validate, document)
	if err == nil {
		t.Fatalf("Validate accepted a document holding 1e400 at %s\ndocument: %s", want, document)
	}
	if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
		t.Fatalf("Validate error does not wrap ErrUnreadableNumber: %v\ndocument: %s", err, document)
	}
	if got := RefusalPath(t, err); got != want {
		t.Fatalf("refusal path = %q, want %q\nerror: %v", got, want, err)
	}
}

// WithRootMember appends a member to a JSON object document, so it is the last number in document
// order. It reports false for a document that is not an object.
func WithRootMember(document []byte, member string) ([]byte, bool) {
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
