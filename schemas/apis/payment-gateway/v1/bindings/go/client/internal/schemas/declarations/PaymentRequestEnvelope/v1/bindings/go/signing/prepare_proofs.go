package signing

import (
	"fmt"

	fqsigning "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/FulfillmentQuote/v1/bindings/go/signing"
	prsigning "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/PaymentRequest/v1/bindings/go/signing"
)

// PreparedProofs are the two proofs a payment request carries for its holder, complete but for
// the holder's signatures: one signature over each SigningInput.
type PreparedProofs struct {
	PaymentRequest *prsigning.PreparedPaymentRequest
	Envelope       *fqsigning.PreparedVP
}

// PrepareProofs builds what SignInnerPaymentRequest and BuildEnvelope would sign for the same
// options, without the holder's key. It reads every option but Signer. The holder must be able to
// sign a raw 32-byte digest, which a browser wallet can't.
//
// opts.PaymentRequestDoc must already carry the sender_auth signatures, which its proof covers.
func PrepareProofs(opts Options) (*PreparedProofs, error) {
	if err := requirePaymentRequestDoc(opts); err != nil {
		return nil, err
	}
	if err := validateEnvelopeOptions(opts); err != nil {
		return nil, err
	}
	envelopeCtx, err := envelopeContextFor()
	if err != nil {
		return nil, err
	}
	request, err := prsigning.PreparePaymentRequestProof(opts.PaymentRequestDoc, innerSignOptions(opts))
	if err != nil {
		return nil, fmt.Errorf("pre: prepare PaymentRequest proof: %w", err)
	}
	envelope, err := fqsigning.PrepareVP(opts.HolderVCs, envelopeSignOptions(opts, envelopeCtx))
	if err != nil {
		return nil, fmt.Errorf("pre: prepare PaymentRequestEnvelope: %w", err)
	}
	return &PreparedProofs{PaymentRequest: request, Envelope: envelope}, nil
}
