package pgclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	fqsigning "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/FulfillmentQuote/v1/bindings/go/signing"
	fqe "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/FulfillmentQuoteEnvelope/v1/bindings/go/generated"
	paymentrequestenvelope "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/PaymentRequestEnvelope/v1/bindings/go"
)

// VerifyEnvelopeOptions are the inputs to VerifyEnvelope. Every field is required unless
// documented otherwise.
type VerifyEnvelopeOptions struct {
	// Challenge is the proof.challenge you expect: the request_hash of the request the envelope
	// came with.
	Challenge string

	// Domain is the proof.domain you expect: the environment's did:web identifier.
	Domain string

	// Holder is the holder you expect, as a did:pkh identifier, e.g. did:pkh:eip155:1:0xabc….
	Holder string

	// ExtraCredentialContexts holds the JSON-LD contexts of credentials in the envelope that this
	// package does not bundle, such as a partner's own credential: context URL → the parsed
	// context document. Optional; without it, an envelope carrying such a credential is refused.
	// The same rules as EnvelopeOptions.ExtraCredentialContexts apply.
	ExtraCredentialContexts map[string]any

	// Now is the time the dates are checked against. Optional; the zero value means time.Now().
	Now time.Time

	// MaxProofAge is the oldest proof.created you accept, before Now. Optional; zero does not
	// check the proof's age. A proof created after Now is always refused.
	MaxProofAge time.Duration
}

// VerifiedEnvelope is what VerifyEnvelope returns.
type VerifiedEnvelope struct {
	// Holder is the holder whose key signed the envelope, as a did:pkh identifier.
	Holder string

	// Cryptosuite is the holder proof's type: EcdsaSecp256k1RecoverySignature2020 or
	// Ed25519Signature2020.
	Cryptosuite string

	// Credentials is every credential in the envelope, as it arrived. Each is about the holder
	// and within its dates, and one under a context in ExtraCredentialContexts has every member
	// covered by the signatures; its own proof is not checked here: check it with VerifyVCProof.
	Credentials []json.RawMessage
}

// VerifyEnvelope checks a PaymentRequestEnvelope: that it is one, that Holder's key signed it
// (secp256k1 for an EVM or Tron holder, ed25519 for a Solana or Stellar holder), that it is bound to Challenge and Domain, and that every credential in it
// is about the holder and within its dates. It returns an error on any failure.
//
// Every credential must be about the holder: an envelope carrying a credential about another
// party, such as a SenderComplianceCredential the holder issued about a client it pays for, is
// refused. A credential under a context in ExtraCredentialContexts is refused when canonicalization
// would drop one of its members, so that no signature covers it (ErrCredentialMemberUnsigned): a
// member no context defines, a null or an empty list, or an id or type that is not an absolute IRI.
//
// It does not check the credentials' own proofs or who issued them: run VerifyVCProof on each
// credential you rely on, and decide which issuers you trust.
func VerifyEnvelope(envelope []byte, opts VerifyEnvelopeOptions) (VerifiedEnvelope, error) {
	if opts.Challenge == "" {
		return VerifiedEnvelope{}, errors.New("pgclient: VerifyEnvelope: Challenge is required")
	}
	if opts.Domain == "" {
		return VerifiedEnvelope{}, errors.New("pgclient: VerifyEnvelope: Domain is required")
	}
	if opts.Holder == "" {
		return VerifiedEnvelope{}, errors.New("pgclient: VerifyEnvelope: Holder is required")
	}
	if err := fqsigning.CheckCredentialContexts(opts.ExtraCredentialContexts); err != nil {
		return VerifiedEnvelope{}, fmt.Errorf("pgclient: VerifyEnvelope: %w", err)
	}
	envelopeCtx, err := paymentrequestenvelope.ParsedContext()
	if err != nil {
		return VerifiedEnvelope{}, fmt.Errorf("pgclient: VerifyEnvelope: %w", err)
	}
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}

	res, err := fqsigning.VerifyVP(envelope, fqsigning.VerifyVPOptions{
		ExpectedChallenge:       opts.Challenge,
		ExpectedDomain:          opts.Domain,
		ExpectedHolder:          opts.Holder,
		ExpectedDeclarationType: paymentrequestenvelope.EnvelopeType,
		ExtraEnvelopeContexts:   map[string]any{paymentrequestenvelope.ContextURL: envelopeCtx},
		ExtraCredentialContexts: opts.ExtraCredentialContexts,
		Now:                     now,
		MaxProofAge:             opts.MaxProofAge,
	})
	if err != nil {
		return VerifiedEnvelope{}, fmt.Errorf("pgclient: VerifyEnvelope: %w", err)
	}
	for _, vc := range res.AttestedClaims {
		if err := fqsigning.CheckCredentialMembersSigned(vc, opts.ExtraCredentialContexts); err != nil {
			return VerifiedEnvelope{}, fmt.Errorf("pgclient: VerifyEnvelope: %w", err)
		}
	}
	return VerifiedEnvelope{
		Holder:      res.Holder,
		Cryptosuite: res.Cryptosuite,
		Credentials: res.AttestedClaims,
	}, nil
}

// IssuerKeyResolver returns the public keys an issuer DID publishes. Implement it over the DID
// documents you trust, for example a did:web document you fetch and cache, or keys you pin.
type IssuerKeyResolver = fqsigning.IssuerKeyResolver

// VerificationMethod is one public key from an issuer's DID document.
type VerificationMethod = fqsigning.VerificationMethod

// VerificationMethodSet is the keys an issuer publishes.
type VerificationMethodSet = fqsigning.VerificationMethodSet

// VerifyVCProofOptions are the options for VerifyVCProof.
type VerifyVCProofOptions struct {
	// ExtraCredentialContexts holds the JSON-LD contexts of the credential that this package does
	// not bundle: context URL → the parsed context document. The same rules as
	// EnvelopeOptions.ExtraCredentialContexts apply.
	ExtraCredentialContexts map[string]any
}

// Why VerifyVCProof refused a credential. Match them with errors.Is.
var (
	// ErrVCSignatureInvalid: the proof does not verify against the issuer's key.
	ErrVCSignatureInvalid = fqsigning.ErrVPVCSignatureInvalid
	// ErrVCIssuerUnresolvable: the resolver returned an error or no keys.
	ErrVCIssuerUnresolvable = fqsigning.ErrVPVCIssuerUnresolvable
	// ErrVCIssuerKeyMismatch: the key the proof names is not one the issuer publishes, or is not
	// under the issuer's DID.
	ErrVCIssuerKeyMismatch = fqsigning.ErrVPVCIssuerKeyMismatch
	// ErrVCIssuerNotHolder: the credential is issued by a did:pkh account, which publishes no keys.
	ErrVCIssuerNotHolder = fqsigning.ErrVPVCIssuerNotHolder
	// ErrVCUnsupportedProofType: the proof type is neither EcdsaSecp256k1RecoverySignature2020
	// nor Ed25519Signature2020.
	ErrVCUnsupportedProofType = fqsigning.ErrVPVCUnsupportedProofType
	// ErrVCMalformed: the credential can't be read as one to check, such as a credential with an
	// empty issuer or an issuer that is neither a string nor an object with an id.
	ErrVCMalformed = fqsigning.ErrMalformedQuote
	// ErrCredentialContextRefused: a supplied context breaks the rules
	// EnvelopeOptions.ExtraCredentialContexts documents. BuildEnvelope and VerifyEnvelope wrap it too.
	ErrCredentialContextRefused = fqsigning.ErrCredentialContextRefused
	// ErrCredentialMemberUnsigned: a credential under a context in ExtraCredentialContexts has a
	// member no signature covers. VerifyVCProof and VerifyEnvelope wrap it.
	ErrCredentialMemberUnsigned = fqsigning.ErrCredentialMemberUnsigned
)

// VerifyVCProof checks a credential's proof against the key its issuer publishes, resolved
// through resolver. It returns nil when the signature verifies.
//
// The proof must name a key under the issuer's own DID ("<issuer>#…"), and a credential issued
// by a did:pkh account is refused (ErrVCIssuerNotHolder). The signature covers only what
// canonicalization keeps, so a credential under a context in ExtraCredentialContexts is refused
// when it would drop one of its members (ErrCredentialMemberUnsigned): a member no context
// defines, a null or an empty list, or an id or type that is not an absolute IRI. Who the issuer
// is, and whether you trust it, is yours to decide.
func VerifyVCProof(ctx context.Context, rawVC json.RawMessage, resolver IssuerKeyResolver, opts VerifyVCProofOptions) error {
	var vc fqe.VerifiableCredential
	if err := json.Unmarshal(rawVC, &vc); err != nil {
		return fmt.Errorf("pgclient: VerifyVCProof: the credential is not a W3C credential: %w", err)
	}
	// The library would ask the resolver for the keys of an empty issuer.
	if issuer, ok := vc.Issuer.(string); ok && issuer == "" {
		return fmt.Errorf("pgclient: VerifyVCProof: the credential's issuer is empty: %w", ErrVCMalformed)
	}
	if err := fqsigning.VerifyVCProof(vc, rawVC, resolver, fqsigning.VerifyVCProofOptions{
		Context:                 ctx,
		ExtraCredentialContexts: opts.ExtraCredentialContexts,
	}); err != nil {
		return err
	}
	// A resolver over pinned keys may answer with keys of another issuer too, so the key must be
	// the issuer's own. Both values are well formed once the proof has verified.
	issuer, _ := vc.Issuer.(string)
	if object, ok := vc.Issuer.(map[string]any); ok {
		issuer, _ = object["id"].(string)
	}
	var proof struct {
		Proof map[string]any `json:"proof"`
	}
	if err := json.Unmarshal(rawVC, &proof); err != nil {
		return fmt.Errorf("pgclient: VerifyVCProof: %w", err)
	}
	method, _ := proof.Proof["verificationMethod"].(string)
	if !strings.HasPrefix(method, issuer+"#") {
		return fmt.Errorf("pgclient: VerifyVCProof: proof.verificationMethod %q is not a key of issuer %q: %w",
			method, issuer, ErrVCIssuerKeyMismatch)
	}
	if err := fqsigning.CheckCredentialMembersSigned(rawVC, opts.ExtraCredentialContexts); err != nil {
		return fmt.Errorf("pgclient: VerifyVCProof: %w", err)
	}
	return nil
}
