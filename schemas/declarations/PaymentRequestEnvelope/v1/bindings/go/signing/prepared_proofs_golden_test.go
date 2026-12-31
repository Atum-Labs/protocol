package signing

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/stretchr/testify/require"

	prsigning "github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/signing"
	lddataintegrity "github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go"
)

type preparedProofsVector struct {
	ChainID               string            `json:"chain_id"`
	HolderAccount         string            `json:"holder_account"`
	Domain                string            `json:"domain"`
	Created               string            `json:"created"`
	PaymentRequest        json.RawMessage   `json:"payment_request"`
	VerifiableCredentials []json.RawMessage `json:"verifiable_credentials"`
	// VPSigning is the vp_signing of POST /v1/payments/prepare/presentation for the members above. This
	// pins the digests and documents this library prepares; the mapping to the answer is the test's.
	VPSigning json.RawMessage `json:"vp_signing"`
}

// The payment gateway client builds the same proofs, and its prepared-proofs.test.ts reads the same
// file, so a change to either implementation that the other doesn't follow fails one of the two. The
// file is in the payment gateway's testdata because the schemas module, which checks it against the
// published schema, has to pass its tests on its own. To rewrite vp_signing:
//
//	go test ./... -run TestPrepareProofs_MatchesTheVectorTheClientBuilds -update-golden
func TestPrepareProofs_MatchesTheVectorTheClientBuilds(t *testing.T) {
	path := filepath.Join("..", "..", "..", "..", "..", "..", "apis", "payment-gateway", "v1", "tests", "testdata", "prepared-proofs.json")
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	var v preparedProofsVector
	require.NoError(t, json.Unmarshal(raw, &v))

	got := vpSigning(t, v)
	if *updateGolden {
		v.VPSigning = got
		out, err := json.MarshalIndent(v, "", "  ")
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(path, append(out, '\n'), 0o644))
		return
	}
	require.JSONEq(t, string(v.VPSigning), string(got))
}

func vpSigning(t *testing.T, v preparedProofsVector) json.RawMessage {
	t.Helper()
	var request map[string]any
	require.NoError(t, json.Unmarshal(v.PaymentRequest, &request))
	created, err := time.Parse(time.RFC3339, v.Created)
	require.NoError(t, err)
	challenge, err := prsigning.ComputeRequestHash(v.PaymentRequest)
	require.NoError(t, err)
	opts := Options{
		PaymentRequestDoc: request,
		HolderVCs:         v.VerifiableCredentials,
		ChainID:           v.ChainID,
		HolderAddress:     v.HolderAccount,
		Challenge:         challenge,
		Domain:            v.Domain,
		Now:               created,
	}
	proofs, err := PrepareProofs(opts)
	require.NoError(t, err)
	unsignedEnvelope, err := proofs.Envelope.UnsignedEnvelope()
	require.NoError(t, err)
	unsignedProof := proofs.PaymentRequest.UnsignedProof()

	out, err := json.Marshal(map[string]any{
		"holder":              opts.HolderDID(),
		"verification_method": unsignedProof["verificationMethod"],
		"created":             unsignedProof["created"],
		"cryptosuite":         unsignedProof["type"],
		"challenge":           challenge,
		"domain":              v.Domain,
		"jws_prefix":          lddataintegrity.Secp256k1JWSPrefix(),
		"payment_request": map[string]any{
			"signing_input":  hexutil.Encode(proofs.PaymentRequest.SigningInput()),
			"unsigned_proof": unsignedProof,
		},
		"presentation": map[string]any{
			"signing_input":         hexutil.Encode(proofs.Envelope.SigningInput()),
			"unsigned_presentation": json.RawMessage(unsignedEnvelope),
		},
	})
	require.NoError(t, err)
	return out
}
