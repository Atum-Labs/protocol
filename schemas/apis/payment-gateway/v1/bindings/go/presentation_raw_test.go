package paymentgateway

import (
	"encoding/json"
	"testing"
)

// The proofs cover the request, the credentials and the proof options byte for byte. A typed
// struct drops members it does not know and writes `created` back in another spelling, so these
// members must reach a server, and leave it, as the raw JSON they were. The generator ignores
// x-go-type beside allOf without a word, so this reads the types it wrote and not the spec.
func TestPresentationDocumentsAreRawJSON(t *testing.T) {
	const doc = `{"unknown_member":1,"created":"2026-12-03T10:15:30.000Z"}`

	var request PreparePresentationRequest
	in := `{"payment_request":` + doc + `,"verifiable_credentials":[` + doc + `]}`
	if err := json.Unmarshal([]byte(in), &request); err != nil {
		t.Fatal(err)
	}
	if got, _ := json.Marshal(request.PaymentRequest); string(got) != doc {
		t.Errorf("payment_request became %s", got)
	}
	if got, _ := json.Marshal(request.VerifiableCredentials[0]); string(got) != doc {
		t.Errorf("a credential became %s", got)
	}

	var signing PresentationSigning
	in = `{"payment_request":{"unsigned_proof":` + doc + `},"presentation":{"unsigned_presentation":` + doc + `}}`
	if err := json.Unmarshal([]byte(in), &signing); err != nil {
		t.Fatal(err)
	}
	if got, _ := json.Marshal(signing.PaymentRequest.UnsignedProof); string(got) != doc {
		t.Errorf("unsigned_proof became %s", got)
	}
	if got, _ := json.Marshal(signing.Presentation.UnsignedPresentation); string(got) != doc {
		t.Errorf("unsigned_presentation became %s", got)
	}
}
