//go:debug panicnil=1

// Package panicnil_test runs in its own test binary because a //go:debug directive applies to the
// whole binary; under panicnil=1, recover returns nil for panic(nil), which is the case a
// nil-recover check alone would mistake for a normal return.
package panicnil_test

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/xeipuuv/gojsonschema"

	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard/schemaguardtest"
)

type panicsWithNil struct{}

func (panicsWithNil) IsFormat(any) bool {
	panic(nil)
}

func TestLibraryPanics_ReportsPanicNilUnderPanicNil(t *testing.T) {
	gojsonschema.FormatCheckers.Add("panics-with-nil", panicsWithNil{})
	got, err := schemaguardtest.LibraryPanics([]byte(`{"format":"panics-with-nil"}`), []byte(`"a"`))
	if err != nil {
		t.Fatalf("LibraryPanics error = %v, want nil", err)
	}
	if !got {
		t.Fatalf("LibraryPanics = false, want true for a validation that panicked with nil")
	}
}

// checkValidatorChild selects, in a re-run of this test binary, the CheckValidator run whose
// failure the parent asserts. CheckValidator takes a *testing.T, so a run that must fail can only
// be observed from outside the process that runs it. The re-run carries the same //go:debug
// setting, so panic(nil) still recovers as nil there.
const checkValidatorChild = "SCHEMAGUARDTEST_PANICNIL_CHECKVALIDATOR_CHILD"

// A validator that panics with nil has not returned, so the suite must report the panic. Checking
// the panic message, not just the failure, matters: a recover-value check would read the nil as a
// normal return of a nil error and fail only as "accepted", or pass where a nil error is expected.
func TestCheckValidator_ReportsPanicNilUnderPanicNil(t *testing.T) {
	if os.Getenv(checkValidatorChild) == "1" {
		schemaguardtest.CheckValidator(t, []byte(`{"properties":{"a":{"const":1}}}`), func([]byte) error {
			panic(nil)
		})
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestCheckValidator_ReportsPanicNilUnderPanicNil$", "-test.v")
	cmd.Env = append(os.Environ(), checkValidatorChild+"=1")
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		t.Fatalf("child run error = %v, want a non-zero exit\noutput:\n%s", err, out)
	}
	for _, part := range []string{
		"ValidateRefusesUnreadableNumberAtEveryComparison",
		"ValidateLeavesReadableNumbersToTheSchema",
		"ValidateRefusesNumbersThatRoundToZero",
		"ValidateRefusesUnreadableNumberOutsideAnyComparison",
	} {
		want := "--- FAIL: TestCheckValidator_ReportsPanicNilUnderPanicNil/" + part
		if !strings.Contains(string(out), want) {
			t.Errorf("child output does not contain %q\noutput:\n%s", want, out)
		}
	}
	if !strings.Contains(string(out), "Validate panicked") {
		t.Errorf("child output does not report the panic\noutput:\n%s", out)
	}
	if strings.Contains(string(out), "Validate accepted") {
		t.Errorf("child output reads panic(nil) as a return\noutput:\n%s", out)
	}
}
