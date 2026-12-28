package lddataintegrity

import (
	"fmt"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// The session EIP-712 domain, for the presentation a holder signs to sign in: the
// VerifiablePresentation an authorization service exchanges for a session token.
//
// Deprecated: this is the version 1 typed form. A session presentation's typed form is now an
// EthereumEip712Signature2021 proof under the same domain at version 2 (package eip712, with
// SessionDomain and SessionPrimaryType), and no verifier in this module accepts the version 1 form
// any more. The name and verifying contract below are shared with version 2 and are not
// deprecated; everything else in this file is, and is removed in the next major version.
//
// An EcdsaSecp256k1RecoverySignature2020 proof signs keccak256(proofHash || docHash), a raw
// 32-byte digest. A key behind a policy engine that can read typed data but not a raw digest (a
// custodial or MPC wallet, a browser wallet) signs the typed form instead: the same proof, whose
// signature is over the EIP-712 digest of AtumSessionPresentation{domain, challenge, holder,
// proofHash, docHash}. proofHash and docHash are the two hashes the raw form combines, so the typed
// form binds exactly what the raw form binds. domain, challenge and holder repeat, in plaintext,
// three values those hashes already cover: they are there so a policy can pin the environment and
// the holder a key may sign in for, which it cannot read through a hash. A verifier rebuilds them
// from the presentation it verifies, never from anything the signer supplies, so they can never
// differ from what is checked.
//
// Nothing else changes on the wire: proof.type, the proof options and the detached JWS are the raw
// form's, and a verifier tells the forms apart by which digest recovers the signer.
//
// Like the other Atum domains it carries no chainId, so the digest is the same on every chain, and
// its verifying contract is a sentinel with no code: the last 20 bytes of
// keccak256("atum.session.v1").
const (
	SessionPresentationDomainName        = "Atum Session"
	SessionPresentationVerifyingContract = "0x98Cb538818A5cc04C5a14B66d3DeB9d768221EdA"

	// SessionPresentationDomainVersion is the version 1 typed form's domain version.
	//
	// Deprecated: the typed form is an EthereumEip712Signature2021 proof at version 2
	// (eip712.SessionDomainVersion).
	SessionPresentationDomainVersion = "1"

	// SessionPresentationPrimaryType is the version 1 typed form's struct.
	//
	// Deprecated: the typed form's primary type is eip712.SessionPrimaryType.
	SessionPresentationPrimaryType = "AtumSessionPresentation"
)

var (
	sessionPresentationTypeHash = crypto.Keccak256([]byte(
		"AtumSessionPresentation(string domain,string challenge,string holder,bytes32 proofHash,bytes32 docHash)"))

	sessionPresentationDomainSeparator = crypto.Keccak256(
		eip712DomainTypeHash,
		crypto.Keccak256([]byte(SessionPresentationDomainName)),
		crypto.Keccak256([]byte(SessionPresentationDomainVersion)),
		common.LeftPadBytes(common.HexToAddress(SessionPresentationVerifyingContract).Bytes(), 32),
	)
)

// SessionPresentationDomainSeparator returns the EIP-712 domain separator of the version 1 session
// domain.
//
// Deprecated: use eip712.DomainSeparator(eip712.SessionDomain).
func SessionPresentationDomainSeparator() []byte {
	return common.CopyBytes(sessionPresentationDomainSeparator)
}

// SessionPresentationTypedDigest returns the EIP-712 digest of AtumSessionPresentation{domain,
// challenge, holder, proofHash, docHash} under the session domain: what a holder's key signs to
// sign in with the typed form. domain is the proof's domain, challenge its challenge (the nonce the
// presentation answers) and holder the presentation's holder DID, each exactly as the presentation
// carries it.
//
// Deprecated: no verifier in this module accepts the version 1 typed form. A session presentation's
// typed form is an EthereumEip712Signature2021 proof (package eip712).
func SessionPresentationTypedDigest(domain, challenge, holder string, proofHash, docHash [32]byte) [32]byte {
	structHash := crypto.Keccak256(
		sessionPresentationTypeHash,
		crypto.Keccak256([]byte(domain)),
		crypto.Keccak256([]byte(challenge)),
		crypto.Keccak256([]byte(holder)),
		proofHash[:],
		docHash[:],
	)
	var out [32]byte
	copy(out[:], crypto.Keccak256([]byte{0x19, 0x01}, sessionPresentationDomainSeparator, structHash))
	return out
}

// SessionPresentationTypedProofDigest returns the session typed form as a TypedProofDigest, bound to
// one presentation's domain, challenge and holder, for RecoverSecp256k1ProofSignerFrom.
//
// Deprecated: no verifier in this module tries the version 1 typed form any more, and nothing may
// try it by trial recovery. A session presentation's typed form is an EthereumEip712Signature2021
// proof (package eip712), selected by its proof type.
func SessionPresentationTypedProofDigest(domain, challenge, holder string) TypedProofDigest {
	return func(proofHash, docHash []byte) ([]byte, error) {
		ph, dh, err := hashPair(SessionPresentationPrimaryType, proofHash, docHash)
		if err != nil {
			return nil, err
		}
		digest := SessionPresentationTypedDigest(domain, challenge, holder, ph, dh)
		return digest[:], nil
	}
}

func hashPair(primaryType string, proofHash, docHash []byte) ([32]byte, [32]byte, error) {
	var ph, dh [32]byte
	if len(proofHash) != 32 || len(docHash) != 32 {
		return ph, dh, fmt.Errorf("%w: %s hashes must be 32 bytes, got proofHash=%d docHash=%d",
			ErrMalformedProof, primaryType, len(proofHash), len(docHash))
	}
	copy(ph[:], proofHash)
	copy(dh[:], docHash)
	return ph, dh, nil
}
