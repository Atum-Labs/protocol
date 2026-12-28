package ldverification

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	lddataintegrity "github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go"
	"github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go/eip712"
)

// VerifyVP against the shared EthereumEip712Signature2021 session vectors
// (common/ld-data-integrity/conformance/eip712-session-vectors.json): the signed presentation
// verifies as its holder's session presentation, and every negative vector is refused for the
// reason its code names. The TypeScript verifyVP suite runs the same rows.

type eip712SessionVectors struct {
	Keys struct {
		HolderAddress string `json:"holderAddress"`
	} `json:"keys"`
	ProofOptions struct {
		Challenge string `json:"challenge"`
		Domain    string `json:"domain"`
		Created   string `json:"created"`
	} `json:"proofOptions"`
	Presentation struct {
		Holder string `json:"holder"`
	} `json:"presentation"`
	Expected struct {
		SignedPresentation json.RawMessage `json:"signedPresentation"`
	} `json:"expected"`
	Refusals []struct {
		Name               string          `json:"name"`
		Code               string          `json:"code"`
		SignedPresentation json.RawMessage `json:"signedPresentation"`
	} `json:"refusals"`
}

func readEip712SessionVectors(t *testing.T) (eip712SessionVectors, VerifyVPOptions) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "common", "ld-data-integrity", "conformance", "eip712-session-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v eip712SessionVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	created, err := time.Parse(time.RFC3339, v.ProofOptions.Created)
	if err != nil {
		t.Fatal(err)
	}
	return v, VerifyVPOptions{
		ExpectedChallenge:                   v.ProofOptions.Challenge,
		ExpectedDomain:                      v.ProofOptions.Domain,
		ExpectedHolder:                      v.Presentation.Holder,
		Now:                                 created.Add(time.Minute),
		MaxProofAge:                         5 * time.Minute,
		RequiredVCTypes:                     []string{"KnownToAtumVerifiableCredential"},
		AcceptSessionPresentationTypedProof: true,
	}
}

func TestEip712SessionVectors_VerifyVP(t *testing.T) {
	v, opts := readEip712SessionVectors(t)
	res, err := VerifyVP(v.Expected.SignedPresentation, opts)
	if err != nil {
		t.Fatalf("VerifyVP: %v", err)
	}
	if res.ProofForm != ProofFormSessionTyped || res.Cryptosuite != ProofTypeEthereumEip712Signature2021 ||
		!strings.EqualFold(res.SignerAddress.Hex(), v.Keys.HolderAddress) || len(res.AttestedClaims) != 1 {
		t.Fatalf("result %+v; want session_typed, %s, signer %s, one attested credential", res, ProofTypeEthereumEip712Signature2021, v.Keys.HolderAddress)
	}
}

// classifyVPRefusal maps a VerifyVP refusal to the shared refusal code.
func classifyVPRefusal(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, ErrVPSignerHolderMismatch):
		return "signer"
	case errors.Is(err, eip712.ErrTypesMismatch):
		return "typesMismatch"
	case errors.Is(err, eip712.ErrDomain):
		return "domain"
	case errors.Is(err, eip712.ErrPrimaryType):
		return "primaryType"
	case errors.Is(err, eip712.ErrUntypable):
		return "untypable"
	case errors.Is(err, lddataintegrity.ErrSignatureRecovery):
		return "signature"
	case errors.Is(err, eip712.ErrMalformedProof):
		return "shape"
	default:
		return "unclassified: " + err.Error()
	}
}

func TestEip712SessionVectors_VerifyVPRefusals(t *testing.T) {
	v, opts := readEip712SessionVectors(t)
	if len(v.Refusals) == 0 {
		t.Fatal("no refusal vectors")
	}
	for _, r := range v.Refusals {
		t.Run(r.Name, func(t *testing.T) {
			// Each row is verified expecting the challenge and domain it carries, so a row that
			// changes one is refused by its signature, not by the expected-value comparison.
			var row struct {
				Proof struct {
					Challenge string `json:"challenge"`
					Domain    string `json:"domain"`
				} `json:"proof"`
			}
			if err := json.Unmarshal(r.SignedPresentation, &row); err != nil {
				t.Fatal(err)
			}
			opts := opts
			opts.ExpectedChallenge, opts.ExpectedDomain = row.Proof.Challenge, row.Proof.Domain
			_, err := VerifyVP(r.SignedPresentation, opts)
			if got := classifyVPRefusal(err); got != r.Code {
				t.Fatalf("VerifyVP = %q (%v), want %q", got, err, r.Code)
			}
			// Shape-class refusals are malformed proofs to every caller of this package.
			if r.Code != "signature" && !errors.Is(err, ErrMalformedProof) {
				t.Errorf("%v does not wrap ErrMalformedProof", err)
			}
		})
	}
}
