package signing

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	fqsigning "github.com/atum-labs/protocol/schemas/declarations/FulfillmentQuote/v1/bindings/go/signing"
	paymentrequestenvelope "github.com/atum-labs/protocol/schemas/declarations/PaymentRequestEnvelope/v1/bindings/go"
	"github.com/stretchr/testify/require"
)

// A partner's credential about this holder, signed under the partner's own context, from the
// FulfillmentQuote conformance fixtures the Go and TypeScript verifiers both check.
const partnerContextURL = "https://partner.example/credentials/v1"

var partnerFixtures = filepath.Join("..", "..", "..", "..", "..", "FulfillmentQuote", "v1", "conformance", "fixtures")

func partnerFixture(t *testing.T, name string) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(partnerFixtures, name))
	require.NoError(t, err)
	return raw
}

func partnerContexts(t *testing.T) map[string]any {
	t.Helper()
	var doc map[string]any
	require.NoError(t, json.Unmarshal(partnerFixture(t, "partner-credentials-v1-context.jsonld"), &doc))
	return map[string]any{partnerContextURL: doc}
}

func partnerOptions(t *testing.T) Options {
	t.Helper()
	opts := acceptanceOptions(t)
	opts.HolderVCs = append(opts.HolderVCs, partnerFixture(t, "secp256k1-go-vc-proof-partner.json"))
	opts.ExtraCredentialContexts = partnerContexts(t)
	return opts
}

func partnerVerifyOptions(t *testing.T, opts Options) fqsigning.VerifyVPOptions {
	t.Helper()
	v := verifyOptions(opts)
	v.ExtraEnvelopeContexts = partnerContexts(t)
	v.ExtraEnvelopeContexts[paymentrequestenvelope.ContextURL] = verifierOverlayContext()
	return v
}

func TestBuildEnvelope_PartnerCredentialIsAcceptedWithTheSameContext(t *testing.T) {
	opts := partnerOptions(t)
	envelope, err := BuildEnvelope(opts)
	require.NoError(t, err)

	var doc struct {
		VerifiableCredential []json.RawMessage `json:"verifiableCredential"`
	}
	require.NoError(t, json.Unmarshal(envelope, &doc))
	require.Len(t, doc.VerifiableCredential, 2)
	require.JSONEq(t, string(opts.HolderVCs[1]), string(doc.VerifiableCredential[1]))

	res, err := fqsigning.VerifyVP(envelope, partnerVerifyOptions(t, opts))
	require.NoError(t, err)
	require.Equal(t, opts.HolderDID(), res.Holder)
}

func TestBuildEnvelope_PartnerCredentialFailsWithoutItsContext(t *testing.T) {
	opts := partnerOptions(t)
	opts.ExtraCredentialContexts = nil
	_, err := BuildEnvelope(opts)
	require.ErrorContains(t, err, partnerContextURL)
}

func TestBuildEnvelope_PartnerClaimIsBoundIntoTheHolderSignature(t *testing.T) {
	opts := partnerOptions(t)
	envelope, err := BuildEnvelope(opts)
	require.NoError(t, err)

	var doc map[string]any
	require.NoError(t, json.Unmarshal(envelope, &doc))
	partner := doc["verifiableCredential"].([]any)[1].(map[string]any)
	partner["credentialSubject"].(map[string]any)["riskScore"] = "high"
	tampered, err := json.Marshal(doc)
	require.NoError(t, err)

	// A secp256k1 proof over other bytes recovers some other signer.
	_, err = fqsigning.VerifyVP(tampered, partnerVerifyOptions(t, opts))
	require.ErrorContains(t, err, "does not match")
}

func TestBuildEnvelope_UnusedPartnerContextChangesNothing(t *testing.T) {
	opts := acceptanceOptions(t)
	without, err := BuildEnvelope(opts)
	require.NoError(t, err)

	opts.ExtraCredentialContexts = partnerContexts(t)
	withUnused, err := BuildEnvelope(opts)
	require.NoError(t, err)
	require.Equal(t, string(without), string(withUnused))
}

func TestBuildEnvelope_LeavesTheCallersContextsAsTheyWere(t *testing.T) {
	opts := partnerOptions(t)
	before := partnerContexts(t)
	_, err := BuildEnvelope(opts)
	require.NoError(t, err)
	require.Equal(t, before, opts.ExtraCredentialContexts)
}

func TestBuildEnvelope_RefusesCredentialContexts(t *testing.T) {
	document := partnerContexts(t)[partnerContextURL]
	for _, tc := range []struct {
		name     string
		contexts map[string]any
	}{
		{"the PaymentRequestEnvelope context", map[string]any{paymentrequestenvelope.ContextURL: document}},
		{"a URL under schemas.atum.xyz", map[string]any{"https://schemas.atum.xyz/credentials/partner/v1": document}},
		{"a context this package bundles", map[string]any{"https://www.w3.org/2018/credentials/v1": document}},
		{"a URL that is not https", map[string]any{"http://partner.example/credentials/v1": document}},
		{"a context URL given where its document belongs", map[string]any{partnerContextURL: partnerContextURL}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			opts := partnerOptions(t)
			opts.ExtraCredentialContexts = tc.contexts
			_, err := BuildEnvelope(opts)
			require.ErrorIs(t, err, fqsigning.ErrCredentialContextRefused)
		})
	}
}
