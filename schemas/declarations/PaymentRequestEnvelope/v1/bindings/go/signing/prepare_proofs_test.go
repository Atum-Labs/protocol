package signing

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	fqsigning "github.com/atum-labs/protocol/schemas/declarations/FulfillmentQuote/v1/bindings/go/signing"
	prsigning "github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/signing"
	lddataintegrity "github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go"
	"github.com/stretchr/testify/require"
)

func TestPrepareProofs_AssembleWhatTheSignersProduce(t *testing.T) {
	opts := partnerOptions(t)
	wantEnvelope, err := BuildEnvelope(opts)
	require.NoError(t, err)
	wantRequest, err := SignInnerPaymentRequest(opts)
	require.NoError(t, err)

	signer := opts.Signer
	opts.Signer = nil // The point of preparing: the key is somewhere else.
	proofs, err := PrepareProofs(opts)
	require.NoError(t, err)

	requestSignature, err := signer.SignDigest(proofs.PaymentRequest.SigningInput())
	require.NoError(t, err)
	request, err := proofs.PaymentRequest.Assemble(requestSignature)
	require.NoError(t, err)
	require.Equal(t, string(wantRequest), string(request))

	envelopeSignature, err := signer.SignDigest(proofs.Envelope.SigningInput())
	require.NoError(t, err)
	envelope, err := proofs.Envelope.Assemble(envelopeSignature)
	require.NoError(t, err)
	require.Equal(t, string(wantEnvelope), string(envelope))
}

// The holder signs two digests, so returning the signatures in the wrong order is an easy mistake.
func TestPrepareProofs_AssembleRefusesSwappedSignatures(t *testing.T) {
	opts := partnerOptions(t)
	proofs, err := PrepareProofs(opts)
	require.NoError(t, err)
	requestSignature, err := opts.Signer.SignDigest(proofs.PaymentRequest.SigningInput())
	require.NoError(t, err)
	envelopeSignature, err := opts.Signer.SignDigest(proofs.Envelope.SigningInput())
	require.NoError(t, err)

	_, err = proofs.PaymentRequest.Assemble(envelopeSignature)
	require.ErrorIs(t, err, prsigning.ErrProofSignerMismatch)
	_, err = proofs.Envelope.Assemble(requestSignature)
	require.ErrorIs(t, err, fqsigning.ErrVPSignerHolderMismatch)
}

func TestPreparedProofs_RefusesToBeMarshaled(t *testing.T) {
	proofs, err := PrepareProofs(partnerOptions(t))
	require.NoError(t, err)
	_, err = json.Marshal(proofs)
	require.ErrorContains(t, err, "can't be stored")
}

func TestPrepareProofs_Rejects(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*Options)
		want   string
	}{
		{"no payment request", func(o *Options) { o.PaymentRequestDoc = nil }, "PaymentRequestDoc"},
		{"no credentials", func(o *Options) { o.HolderVCs = nil }, "HolderVCs"},
		{"no challenge", func(o *Options) { o.Challenge = "" }, "Challenge"},
		{"no domain", func(o *Options) { o.Domain = "" }, "Domain"},
		{"no chain", func(o *Options) { o.ChainID = "" }, "ChainID"},
		{"no holder address", func(o *Options) { o.HolderAddress = "" }, "HolderAddress"},
		{"no created instant", func(o *Options) { o.Now = time.Time{} }, "Now"},
		{"a credential context that is not allowed", func(o *Options) {
			o.ExtraCredentialContexts = map[string]any{"http://partner.example/v1": map[string]any{}}
		}, "https"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			opts := testOptions(t)
			opts.Signer = nil
			tc.mutate(&opts)
			_, err := PrepareProofs(opts)
			require.ErrorContains(t, err, tc.want, "the error must name the input at fault")
		})
	}
}

// A credential's @context is caller input. Fetching it would let a credential make whoever
// prepares the proofs call an address of its choosing.
func TestPrepareProofs_RefusesACredentialContextItDoesNotKnowWithoutFetchingIt(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "application/ld+json")
		_, _ = w.Write([]byte(`{"@context":{"score":"https://partner.example/score"}}`))
	}))
	t.Cleanup(server.Close)

	opts := testOptions(t)
	opts.Signer = nil
	opts.HolderVCs = []json.RawMessage{json.RawMessage(`{
		"@context": ["https://www.w3.org/2018/credentials/v1", "` + server.URL + `/v1"],
		"type": ["VerifiableCredential"],
		"issuer": "did:web:devnet.atum.network",
		"credentialSubject": {"id": "` + opts.HolderDID() + `", "score": "low"}
	}`)}

	_, err := PrepareProofs(opts)
	require.ErrorIs(t, err, lddataintegrity.ErrUnknownContext)
	require.Zero(t, requests.Load(), "the credential's context was fetched")
}

func TestSignInnerPaymentRequest_NamesTheMissingDocumentBeforeTheMissingSigner(t *testing.T) {
	opts := testOptions(t)
	opts.PaymentRequestDoc, opts.Signer = nil, nil
	_, err := SignInnerPaymentRequest(opts)
	require.EqualError(t, err, "pre: PaymentRequestDoc required")
	opts = testOptions(t)
	opts.Signer, opts.ChainID = nil, ""
	_, err = SignInnerPaymentRequest(opts)
	require.EqualError(t, err, "pre: Signer required")
}
