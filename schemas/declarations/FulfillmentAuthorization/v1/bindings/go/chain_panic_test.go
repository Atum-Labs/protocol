package fulfillmentauthorization

import (
	"context"
	"math/big"
	"testing"
)

// chainPanic is a value only this test creates, so a recovered value equal to it can only be the
// checker's own panic, passed through unchanged.
type chainPanic struct{ method string }

// panickingChain is a contract-wallet chain whose chosen method panics instead of answering.
type panickingChain struct {
	*fakeChain
	panicIn string
	value   *chainPanic
}

func (p *panickingChain) HasCode(ctx context.Context, network, account string, block *big.Int) (bool, error) {
	if p.panicIn == "HasCode" {
		panic(p.value)
	}
	return p.fakeChain.HasCode(ctx, network, account, block)
}

func (p *panickingChain) IsValidSignatureFrom(ctx context.Context, network, account string, digest [32]byte, signature []byte, caller string, block *big.Int) (ContractSignatureAnswer, error) {
	if p.panicIn == "IsValidSignatureFrom" {
		panic(p.value)
	}
	return p.fakeChain.IsValidSignatureFrom(ctx, network, account, digest, signature, caller, block)
}

// Only the schema library's call is contained. The checker is the caller's own code, so a panic in
// it is the caller's to see: ValidateWithChain neither turns it into an error nor replaces it.
func TestValidateWithChainLetsACheckerPanicPropagate(t *testing.T) {
	for _, method := range []string{"HasCode", "IsValidSignatureFrom"} {
		t.Run(method, func(t *testing.T) {
			sentinel := &chainPanic{method: method}
			chain := &panickingChain{fakeChain: contractChain(t), panicIn: method, value: sentinel}
			document := ownerSigned(t)

			var (
				recovered any
				err       error
			)
			func() {
				defer func() { recovered = recover() }()
				err = ValidateWithChain(context.Background(), document, chain)
			}()

			if recovered == nil {
				t.Fatalf("ValidateWithChain returned instead of propagating the checker's panic: err = %v", err)
			}
			if got, ok := recovered.(*chainPanic); !ok || got != sentinel {
				t.Fatalf("recovered %#v (%T), want the checker's own panic value %#v", recovered, recovered, sentinel)
			}
			if err != nil {
				t.Fatalf("ValidateWithChain returned an error alongside the panic: %v", err)
			}
		})
	}
}
