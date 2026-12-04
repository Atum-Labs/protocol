package fulfillmentauthorization_test

import (
	"bytes"
	"context"
	"errors"
	"math/big"
	"testing"

	fulfillmentauthorization "github.com/atum-labs/protocol/schemas/declarations/FulfillmentAuthorization/v1/bindings/go"
	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard"
	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard/schemaguardtest"
)

// ValidateWithChain is a second entry point to the same validation, so it refuses an unreadable
// number exactly as Validate does. A nil checker must not be dereferenced on the way. The
// recording checker must see no call, which holds here because every probe document fails the
// schema before any rule or chain read runs; these documents cannot show the order of the number
// check relative to the chain read.

// errNoChain is what recordingChecker answers, so a call that slipped through cannot pass.
var errNoChain = errors.New("chain read during a document that should have been refused")

// recordingChecker records every chain read it is asked for.
type recordingChecker struct {
	calls []string
}

func (c *recordingChecker) HasCode(_ context.Context, _, _ string, _ *big.Int) (bool, error) {
	c.calls = append(c.calls, "HasCode")
	return false, errNoChain
}

func (c *recordingChecker) IsValidSignatureFrom(_ context.Context, _, _ string, _ [32]byte, _ []byte, _ string, _ *big.Int) (fulfillmentauthorization.ContractSignatureAnswer, error) {
	c.calls = append(c.calls, "IsValidSignatureFrom")
	return fulfillmentauthorization.ContractSignatureAnswer{}, errNoChain
}

// validateWithChainRecovering turns a panic into a failure of the one probe that caused it.
func validateWithChainRecovering(t *testing.T, document []byte, checker fulfillmentauthorization.SettlerSignatureChecker) (err error) {
	t.Helper()
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("ValidateWithChain panicked: %v\ndocument: %s", r, document)
		}
	}()
	return fulfillmentauthorization.ValidateWithChain(context.Background(), document, checker)
}

// expectChainRefusal asserts that ValidateWithChain refuses document as holding an unreadable
// number at want.
func expectChainRefusal(t *testing.T, document []byte, checker fulfillmentauthorization.SettlerSignatureChecker, want string) {
	t.Helper()
	err := validateWithChainRecovering(t, document, checker)
	if err == nil {
		t.Fatalf("ValidateWithChain accepted a document holding 1e400 at %s\ndocument: %s", want, document)
	}
	if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
		t.Fatalf("ValidateWithChain error does not wrap ErrUnreadableNumber: %v\ndocument: %s", err, document)
	}
	if got := schemaguardtest.RefusalPath(t, err); got != want {
		t.Fatalf("refusal path = %q, want %q\nerror: %v", got, want, err)
	}
}

// expectRefusalWithoutChainRead asserts the refusal through a recording checker and that the
// checker was never asked anything.
func expectRefusalWithoutChainRead(t *testing.T, document []byte, want string) {
	t.Helper()
	checker := &recordingChecker{}
	expectChainRefusal(t, document, checker, want)
	if len(checker.calls) != 0 {
		t.Fatalf("ValidateWithChain read the chain before refusing: calls %v\ndocument: %s", checker.calls, document)
	}
}

// loadProbes derives the probes from this module's schema.
func loadProbes(t *testing.T) []schemaguardtest.Probe {
	t.Helper()
	probes, err := schemaguardtest.Probes(readSchema(t))
	if err != nil {
		t.Fatalf("Probes(schema.json): %v", err)
	}
	return probes
}

// outsideAnyComparison is each object probe with its number made readable and an unreadable
// root member appended after it.
func outsideAnyComparison(document []byte) ([]byte, bool) {
	readable := bytes.ReplaceAll(document, []byte("1e400"), []byte("1"))
	return schemaguardtest.WithRootMember(readable, `"zzUnreadable":1e400`)
}

func TestValidateWithChainRefusesUnreadableNumberAtEveryComparison(t *testing.T) {
	probes := loadProbes(t)
	for _, p := range probes {
		t.Run(p.Keyword+p.Path, func(t *testing.T) {
			expectChainRefusal(t, p.Document, nil, p.NumberPath)
		})
	}
}

func TestValidateWithChainRefusesUnreadableNumberOutsideAnyComparison(t *testing.T) {
	probes := loadProbes(t)
	for _, p := range probes {
		document, ok := outsideAnyComparison(p.Document)
		if !ok {
			continue
		}
		t.Run(p.Keyword+p.Path, func(t *testing.T) {
			expectChainRefusal(t, document, nil, "$.zzUnreadable")
		})
	}
}

func TestValidateWithChainRefusesUnreadableNumberAtEveryComparisonWithoutChainRead(t *testing.T) {
	probes := loadProbes(t)
	for _, p := range probes {
		t.Run(p.Keyword+p.Path, func(t *testing.T) {
			expectRefusalWithoutChainRead(t, p.Document, p.NumberPath)
		})
	}
}

func TestValidateWithChainRefusesUnreadableNumberOutsideAnyComparisonWithoutChainRead(t *testing.T) {
	probes := loadProbes(t)
	for _, p := range probes {
		document, ok := outsideAnyComparison(p.Document)
		if !ok {
			continue
		}
		t.Run(p.Keyword+p.Path, func(t *testing.T) {
			expectRefusalWithoutChainRead(t, document, "$.zzUnreadable")
		})
	}
}
