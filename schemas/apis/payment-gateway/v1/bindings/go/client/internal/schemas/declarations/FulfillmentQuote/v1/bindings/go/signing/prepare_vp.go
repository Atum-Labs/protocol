package ldverification

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"

	lddataintegrity "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/common/ld-data-integrity/go"
)

// errNotPrepared: the value is not one PrepareVP returned.
var errNotPrepared = errors.New("PreparedVP was not made by PrepareVP")

// PreparedVP is a holder's envelope complete but for the signature: the document, the proof
// options and the hashes the holder signs. It lets the party that builds the envelope be another
// than the one holding the key. Make one with PrepareVP.
//
// It can't be stored. To wait for the signature elsewhere, store UnsignedEnvelope and SigningInput,
// then set proof.jws to what lddataintegrity.Secp256k1ProofJWS makes of the signature. That skips
// Assemble's signer check, so verify the finished envelope with VerifyVP.
type PreparedVP struct {
	body  map[string]any
	vcs   []any
	proof map[string]any
	hash  HashResult
}

// PrepareVP builds the envelope SignVP would sign for the same credentials and options, without a
// key. The holder signs SigningInput, and Assemble puts that signature in the proof.
//
// It is for a holder that can sign a raw 32-byte digest, such as a local key, a KMS or a custodian.
// A browser wallet can't: it signs the typed form instead, which SignVPTypedWithSigner makes and
// Assemble refuses.
func PrepareVP(vcs []json.RawMessage, opts SignVPOptions) (*PreparedVP, error) {
	return prepareVP(vcs, opts, opts.Created.UTC().Format("2006-01-02T15:04:05.000Z07:00"))
}

// prepareVP is PrepareVP with proof.created forwarded verbatim. opts.Created is ignored.
func prepareVP(vcs []json.RawMessage, opts SignVPOptions, createdStr string) (*PreparedVP, error) {
	if err := validateSignVPOptions(opts); err != nil {
		return nil, err
	}

	// The declaration context URL defaults to FQE; PRE producers
	// override it via EnvelopeContextURL + ExtraEnvelopeContexts so the
	// originator envelope carries its own declaration context.
	envCtxURL := opts.EnvelopeContextURL
	if envCtxURL == "" {
		envCtxURL = fulfillmentQuoteEnvelopeContextURL
	}

	vpBody, vcsAny, err := buildVPBody(vcs, opts, []any{
		w3cVCV1ContextURL,
		envCtxURL,
		secp256k1Recovery2020V2CtxURL,
	})
	if err != nil {
		return nil, err
	}

	hash, err := HashQuote(vpBody, HashQuoteOptions{
		Cryptosuite:              ProofTypeSecp256k1Recovery2020,
		KeepVerifiableCredential: true,
		ProofOptions: HashableProofOptions{
			Type:               ProofTypeSecp256k1Recovery2020,
			Created:            createdStr,
			VerificationMethod: opts.VerificationMethod,
			ProofPurpose:       expectedVPProofPurpose,
			Challenge:          opts.Challenge,
			Domain:             opts.Domain,
			// Multi-context proof block. This is load-bearing:
			// the cryptosuite alone doesn't bind challenge and
			// domain; the envelope context provides those terms.
			Context: []any{envCtxURL, secp256k1Recovery2020V2CtxURL},
		},
		// Overlay the declaration context (PRE) for the sign-time
		// canonicalization. Nil/empty extras use the process-global
		// fqLoader (FQE-only default).
		Loader: loaderWithExtraEnvelopeContexts(opts.ExtraEnvelopeContexts),
	})
	if err != nil {
		return nil, fmt.Errorf("SignVP: hash: %w", err)
	}

	return &PreparedVP{
		body: vpBody,
		vcs:  vcsAny,
		proof: map[string]any{
			"type":               ProofTypeSecp256k1Recovery2020,
			"created":            createdStr,
			"verificationMethod": opts.VerificationMethod,
			"proofPurpose":       expectedVPProofPurpose,
			"challenge":          opts.Challenge,
			"domain":             opts.Domain,
		},
		hash: hash,
	}, nil
}

// MarshalJSON always fails. The fields are unexported, so without it a stored value would be {}.
func (p PreparedVP) MarshalJSON() ([]byte, error) {
	return nil, errors.New("PreparedVP can't be stored: store UnsignedEnvelope and SigningInput instead")
}

// SigningInput is the 32-byte digest the holder signs: keccak256(proofHash || docHash). It is
// signed as is, without hashing it again or adding a message prefix.
func (p *PreparedVP) SigningInput() []byte { return slices.Clone(p.hash.SigningInput) }

// UnsignedEnvelope is the envelope without proof.jws, the one member the holder's signature adds.
func (p *PreparedVP) UnsignedEnvelope() ([]byte, error) {
	if p.proof == nil {
		return nil, errNotPrepared
	}
	return p.marshal(p.proof)
}

// Assemble returns the signed envelope: the prepared one with proof.jws made from signature, the
// holder's 65-byte r || s || v over SigningInput, with v as 0 or 1 or as 27 or 28. A signature the
// holder didn't make over SigningInput is refused with ErrVPSignerHolderMismatch: one by another
// key, over another digest, or over a prefixed message.
func (p *PreparedVP) Assemble(signature []byte) ([]byte, error) {
	if p.proof == nil {
		return nil, errNotPrepared
	}
	jws, err := lddataintegrity.Secp256k1ProofJWS(signature)
	if err != nil {
		return nil, fmt.Errorf("SignVP: %w", err)
	}
	// Recover from the JWS, as a verifier will: it carries the signature in its low-s form.
	_, written, err := lddataintegrity.ParseSecp256k1JWS(jws)
	if err != nil {
		return nil, fmt.Errorf("SignVP: %w", err)
	}
	signer, err := lddataintegrity.RecoverSecp256k1Signer(p.hash.SigningInput, written)
	if err != nil {
		return nil, fmt.Errorf("SignVP: %w", err)
	}
	if err := signerMatchesHolderSecp256k1(signer, p.body["holder"].(string)); err != nil {
		return nil, fmt.Errorf("SignVP: the signature must be the holder's over SigningInput, with no message prefix: %w", err)
	}
	return p.withJWS(jws)
}

// assemble is Assemble without the signer check, for the forms that sign another digest.
func (p *PreparedVP) assemble(signature []byte) ([]byte, error) {
	jws, err := lddataintegrity.Secp256k1ProofJWS(signature)
	if err != nil {
		return nil, fmt.Errorf("SignVP: %w", err)
	}
	return p.withJWS(jws)
}

func (p *PreparedVP) withJWS(jws string) ([]byte, error) {
	proof := maps.Clone(p.proof)
	proof["jws"] = jws
	return p.marshal(proof)
}

func (p *PreparedVP) marshal(proof map[string]any) ([]byte, error) {
	out, err := json.Marshal(assembleSignedVP(p.body, p.vcs, proof))
	if err != nil {
		return nil, fmt.Errorf("SignVP: marshal: %w", err)
	}
	return out, nil
}
