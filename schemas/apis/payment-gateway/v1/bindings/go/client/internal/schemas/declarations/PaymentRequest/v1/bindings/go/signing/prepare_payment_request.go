package ldverification

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"

	lddataintegrity "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/common/ld-data-integrity/go"
)

// errNotPrepared: the value is not one PreparePaymentRequestProof returned.
var errNotPrepared = errors.New("PreparedPaymentRequest was not made by PreparePaymentRequestProof")

// PreparedPaymentRequest is a payment request and its proof, complete but for the signature. It
// lets the party that builds the proof be another than the one holding the key. Make one with
// PreparePaymentRequestProof.
//
// It can't be stored. To wait for the signature elsewhere, store the request, UnsignedProof and
// SigningInput, then set the proof's jws to what lddataintegrity.Secp256k1ProofJWS makes of the
// signature. That skips Assemble's signer check, so verify the finished request, and compare the
// signer VerifyPaymentRequest returns with the payer: it returns no error for another account.
type PreparedPaymentRequest struct {
	doc   map[string]any
	proof map[string]any
	hash  HashResult
}

// PreparePaymentRequestProof builds the proof SignPaymentRequest would sign for the same document
// and options, without a key. The payer signs SigningInput, and Assemble puts that signature in
// the proof.
//
// It is for a payer that can sign a raw 32-byte digest, such as a local key, a KMS or a custodian.
// A browser wallet can't: it signs the typed form instead, which SignPaymentRequestTypedWithSigner
// makes and Assemble refuses.
//
// The proof covers sender_auth, its signatures included, so doc must already carry them: a proof
// prepared before sender_auth is signed doesn't verify after. doc must not change until Assemble
// returns.
func PreparePaymentRequestProof(doc map[string]any, opts SignOptions) (*PreparedPaymentRequest, error) {
	return preparePaymentRequestProof(doc, opts, opts.Created.UTC().Format("2006-01-02T15:04:05.000Z07:00"))
}

// preparePaymentRequestProof is PreparePaymentRequestProof with proof.created forwarded verbatim.
// opts.Created is ignored.
func preparePaymentRequestProof(doc map[string]any, opts SignOptions, createdStr string) (*PreparedPaymentRequest, error) {
	if err := validateSignOptions(opts.VerificationMethod, opts.ProofPurpose); err != nil {
		return nil, err
	}

	// Build the doc with the canonical @context array. The caller-supplied
	// doc may carry its own @context; we replace it deterministically so
	// the signing input is reconstructable on the verifier side without
	// re-deriving the context list from the cryptosuite.
	docForHash := stripDocForHash(doc)
	docForHash["@context"] = []any{paymentRequestContextURL, secp256k1Recovery2020V2CtxURL}

	hash, err := HashPaymentRequest(docForHash, HashPaymentRequestOptions{
		Cryptosuite: ProofTypeSecp256k1Recovery2020,
		ProofOptions: HashableProofOptions{
			Type:               ProofTypeSecp256k1Recovery2020,
			Created:            createdStr,
			VerificationMethod: opts.VerificationMethod,
			ProofPurpose:       opts.ProofPurpose,
			Context:            secp256k1Recovery2020V2CtxURL,
		},
	})
	if err != nil {
		return nil, fmt.Errorf("sign: hash: %w", err)
	}

	return &PreparedPaymentRequest{
		doc: docForHash,
		proof: map[string]any{
			"type":               ProofTypeSecp256k1Recovery2020,
			"created":            createdStr,
			"verificationMethod": opts.VerificationMethod,
			"proofPurpose":       opts.ProofPurpose,
		},
		hash: hash,
	}, nil
}

// MarshalJSON always fails. The fields are unexported, so without it a stored value would be {}.
func (p PreparedPaymentRequest) MarshalJSON() ([]byte, error) {
	return nil, errors.New("PreparedPaymentRequest can't be stored: store the request, UnsignedProof and SigningInput instead")
}

// SigningInput is the 32-byte digest the payer signs: keccak256(proofHash || docHash). It is
// signed as is, without hashing it again or adding a message prefix.
func (p *PreparedPaymentRequest) SigningInput() []byte { return slices.Clone(p.hash.SigningInput) }

// UnsignedProof is the proof without jws, the one member the payer's signature adds. Set as the
// request's proof member once it has its jws, it completes the request without Assemble, provided
// the request has no @context of its own or carries the canonical one.
func (p *PreparedPaymentRequest) UnsignedProof() map[string]any { return maps.Clone(p.proof) }

// Assemble returns the signed payment request: the prepared one with proof.jws made from
// signature, the payer's 65-byte r || s || v over SigningInput, with v as 0 or 1 or as 27 or 28. A
// signature that the account verificationMethod names didn't make over SigningInput is refused with
// ErrProofSignerMismatch: one by another key, over another digest, or over a prefixed message.
func (p *PreparedPaymentRequest) Assemble(signature []byte) ([]byte, error) {
	if p.proof == nil {
		return nil, errNotPrepared
	}
	jws, err := lddataintegrity.Secp256k1ProofJWS(signature)
	if err != nil {
		return nil, fmt.Errorf("sign: %w", err)
	}
	// Recover from the JWS, as a verifier will: it carries the signature in its low-s form.
	_, written, err := lddataintegrity.ParseSecp256k1JWS(jws)
	if err != nil {
		return nil, fmt.Errorf("sign: %w", err)
	}
	signer, err := lddataintegrity.RecoverSecp256k1Signer(p.hash.SigningInput, written)
	if err != nil {
		return nil, fmt.Errorf("sign: %w", err)
	}
	if method := p.proof["verificationMethod"].(string); !verificationMethodNamesSecp256k1Signer(method, signer) {
		return nil, fmt.Errorf("sign: the signature must be the payer's over SigningInput, with no message prefix: "+
			"recovered %s, which verificationMethod %q does not name on eip155 or tron: %w", signer, method, ErrProofSignerMismatch)
	}
	return p.withJWS(jws)
}

// assemble is Assemble without the signer check, for the forms that sign another digest.
func (p *PreparedPaymentRequest) assemble(signature []byte) ([]byte, error) {
	jws, err := lddataintegrity.Secp256k1ProofJWS(signature)
	if err != nil {
		return nil, fmt.Errorf("sign: %w", err)
	}
	return p.withJWS(jws)
}

func (p *PreparedPaymentRequest) withJWS(jws string) ([]byte, error) {
	proof := maps.Clone(p.proof)
	proof["jws"] = jws
	out, err := json.Marshal(assembleSignedRequest(p.doc, proof))
	if err != nil {
		return nil, fmt.Errorf("sign: marshal: %w", err)
	}
	return out, nil
}
