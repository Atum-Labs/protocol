//go:debug panicnil=1

// Package panicnil_test runs in its own test binary because a //go:debug directive applies to the
// whole binary; keeping it here leaves the default panic(nil) behaviour covered elsewhere.
package panicnil_test

import (
	"errors"
	"testing"

	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard"
)

// Under panicnil=1, recover returns nil for panic(nil), so a nil recover value alone cannot tell
// a normal return from an aborted one.
func TestContain_ConvertsPanicNilIntoAnErrorUnderPanicNil(t *testing.T) {
	var err error
	func() {
		defer func() {
			if r := recover(); r != nil {
				t.Fatalf("Contain re-panicked with %v", r)
			}
		}()
		err = schemaguard.Contain(func() error { panic(nil) })
	}()
	if !errors.Is(err, schemaguard.ErrValidationAborted) {
		t.Fatalf("Contain = %v, want errors.Is ErrValidationAborted", err)
	}
}
