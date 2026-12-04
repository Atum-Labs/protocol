//go:debug panicnil=1

// Package panicnil_test runs in its own test binary because a //go:debug directive applies to the
// whole binary; under panicnil=1, recover returns nil for panic(nil), which is the case a
// nil-recover check alone would mistake for a normal return.
package panicnil_test

import (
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
