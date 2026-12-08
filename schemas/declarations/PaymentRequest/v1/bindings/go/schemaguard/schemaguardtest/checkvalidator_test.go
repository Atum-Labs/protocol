package schemaguardtest_test

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard/schemaguardtest"
)

// checkValidatorChild selects, in a re-run of this test binary, the CheckValidator run whose
// failure the parent asserts. CheckValidator takes a *testing.T, so a run that must fail can only
// be observed from outside the process that runs it.
const checkValidatorChild = "SCHEMAGUARDTEST_CHECKVALIDATOR_CHILD"

// A schema whose only probe is a bare value leaves no object to append an unreadable member to;
// the suite must fail on it instead of passing with that part checking nothing.
func TestCheckValidator_FailsWhenNoProbeDocumentIsAnObject(t *testing.T) {
	if os.Getenv(checkValidatorChild) == "bare-const" {
		schemaguardtest.CheckValidator(t, []byte(`{"const": 1}`), func([]byte) error {
			return errors.New("unreadable number at $: refused")
		})
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestCheckValidator_FailsWhenNoProbeDocumentIsAnObject$", "-test.v")
	cmd.Env = append(os.Environ(), checkValidatorChild+"=bare-const")
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		t.Fatalf("child run error = %v, want a non-zero exit\noutput:\n%s", err, out)
	}
	for _, want := range []string{
		"--- FAIL: TestCheckValidator_FailsWhenNoProbeDocumentIsAnObject/ValidateRefusesUnreadableNumberOutsideAnyComparison",
		"no probe document was an object",
	} {
		if !strings.Contains(string(out), want) {
			t.Errorf("child output does not contain %q\noutput:\n%s", want, out)
		}
	}
}
