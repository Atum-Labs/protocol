package ldverification

import (
	"crypto/ecdsa"
	"errors"
	"strings"
	"testing"

	lddataintegrity "github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// The typed form of the session presentation. These pin that a verifier that accepts the form
// verifies it, that one that doesn't refuses it, that it is taken only for an undeclared
// presentation, and that it binds the environment and the holder.

const (
	sessionChallenge = "req-fixture-1"
	sessionDomain    = "did:web:settler.atum.network"
	sessionCreated   = "2026-04-01T00:00:00.000Z"
	// Hardhat #0, the holder's key.
	sessionKeyHex = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
)

func sessionKey(t *testing.T) (*ecdsa.PrivateKey, common.Address) {
	t.Helper()
	priv, err := crypto.HexToECDSA(sessionKeyHex)
	if err != nil {
		t.Fatal(err)
	}
	return priv, crypto.PubkeyToAddress(priv.PublicKey)
}

func sessionSignOptions(holder string) SignVPOptions {
	return SignVPOptions{
		Holder:             holder,
		VerificationMethod: holder + "#blockchainAccountId",
		Challenge:          sessionChallenge,
		Domain:             sessionDomain,
	}
}

// signSession signs an undeclared presentation for holder with the session key, its 32-byte digest
// chosen by digestOf (the session form, the raw form, or a deliberately wrong one).
func signSession(t *testing.T, holder string, opts SignVPOptions, digestOf func(HashResult) ([]byte, error)) []byte {
	t.Helper()
	priv, _ := sessionKey(t)
	signer, err := lddataintegrity.NewECDSASigner(priv)
	if err != nil {
		t.Fatal(err)
	}
	signed, err := signVP(typedPRECredentials(t, holder), signer, opts, sessionCreated, digestOf)
	if err != nil {
		t.Fatalf("signVP: %v", err)
	}
	return signed
}

func sessionVerifyOptions(t *testing.T, holder string) VerifyVPOptions {
	t.Helper()
	opts := vpHappyOpts(t, holder)
	opts.AcceptSessionPresentationTypedProof = true
	return opts
}

func sessionDigestOf(holder string) func(HashResult) ([]byte, error) {
	return func(h HashResult) ([]byte, error) {
		return lddataintegrity.SessionPresentationTypedProofDigest(sessionDomain, sessionChallenge, holder)(h.ProofHash, h.DocHash)
	}
}

func rawDigestOf(h HashResult) ([]byte, error) { return h.SigningInput, nil }

func TestSessionTyped_VerifiesWhereAccepted(t *testing.T) {
	_, key := sessionKey(t)
	holder := "did:pkh:eip155:1:" + strings.ToLower(key.Hex())
	priv, _ := sessionKey(t)
	signer, _ := lddataintegrity.NewECDSASigner(priv)
	signed, err := SignSessionPresentationTypedWithCreatedString(typedPRECredentials(t, holder), signer, sessionSignOptions(holder), sessionCreated)
	if err != nil {
		t.Fatalf("SignSessionPresentationTypedWithCreatedString: %v", err)
	}
	res, err := VerifyVP(signed, sessionVerifyOptions(t, holder))
	if err != nil {
		t.Fatalf("VerifyVP: %v", err)
	}
	if res.ProofForm != ProofFormSessionTyped || res.SignerAddress != key {
		t.Errorf("ProofForm %q signer %s; want session_typed, %s", res.ProofForm, res.SignerAddress.Hex(), key.Hex())
	}
	// A verifier that doesn't accept the form refuses it.
	if _, err := VerifyVP(signed, vpHappyOpts(t, holder)); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Errorf("without AcceptSessionPresentationTypedProof: %v, want ErrVPSignerHolderMismatch", err)
	}
}

func TestSessionTyped_ReportsTheRawForm(t *testing.T) {
	_, key := sessionKey(t)
	holder := "did:pkh:eip155:1:" + strings.ToLower(key.Hex())
	res, err := VerifyVP(signSession(t, holder, sessionSignOptions(holder), rawDigestOf), sessionVerifyOptions(t, holder))
	if err != nil || res.ProofForm != ProofFormRaw {
		t.Fatalf("raw-signed session: form %q, %v; want raw", res.ProofForm, err)
	}
}

// The typed digest is rebuilt from the presentation's own domain: a signature over typed data for
// another environment does not verify here, though everything else about it is genuine.
func TestSessionTyped_BindsTheEnvironment(t *testing.T) {
	_, key := sessionKey(t)
	holder := "did:pkh:eip155:1:" + strings.ToLower(key.Hex())
	otherEnv := func(h HashResult) ([]byte, error) {
		return lddataintegrity.SessionPresentationTypedProofDigest("did:web:settler.other.network", sessionChallenge, holder)(h.ProofHash, h.DocHash)
	}
	if _, err := VerifyVP(signSession(t, holder, sessionSignOptions(holder), otherEnv), sessionVerifyOptions(t, holder)); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Fatalf("typed data for another environment: %v, want ErrVPSignerHolderMismatch", err)
	}
	otherHolder := func(h HashResult) ([]byte, error) {
		return lddataintegrity.SessionPresentationTypedProofDigest(sessionDomain, sessionChallenge, "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa")(h.ProofHash, h.DocHash)
	}
	if _, err := VerifyVP(signSession(t, holder, sessionSignOptions(holder), otherHolder), sessionVerifyOptions(t, holder)); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Fatalf("typed data naming another holder: %v, want ErrVPSignerHolderMismatch", err)
	}
}

// The other side of the same binding: the domain comes from the presentation, not from anything
// fixed in the verifier. A presentation signed for a second environment verifies at that
// environment.
func TestSessionTyped_VerifiesInAnyEnvironmentItIsFor(t *testing.T) {
	const otherDomain = "did:web:auth.other.example"
	_, key := sessionKey(t)
	holder := "did:pkh:eip155:1:" + strings.ToLower(key.Hex())
	sign := sessionSignOptions(holder)
	sign.Domain = otherDomain
	signed := signSession(t, holder, sign, func(h HashResult) ([]byte, error) {
		return lddataintegrity.SessionPresentationTypedProofDigest(otherDomain, sessionChallenge, holder)(h.ProofHash, h.DocHash)
	})
	opts := sessionVerifyOptions(t, holder)
	opts.ExpectedDomain = otherDomain
	res, err := VerifyVP(signed, opts)
	if err != nil || res.ProofForm != ProofFormSessionTyped {
		t.Errorf("%s at %s: form %q, %v; want session_typed", holder, otherDomain, res.ProofForm, err)
	}
}

// Only an undeclared presentation takes the session form: a PaymentRequestEnvelope signed that way
// is refused even by a verifier that accepts it.
func TestSessionTyped_NeverForADeclaredEnvelope(t *testing.T) {
	_, key := sessionKey(t)
	holder := "did:pkh:eip155:1:" + strings.ToLower(key.Hex())
	pre := typedPREOptions(t, holder)
	signed := signSession(t, holder, pre, func(h HashResult) ([]byte, error) {
		return lddataintegrity.SessionPresentationTypedProofDigest(pre.Domain, pre.Challenge, holder)(h.ProofHash, h.DocHash)
	})
	opts := vpHappyOptsPRE(t, holder)
	opts.AcceptSessionPresentationTypedProof = true
	opts.AcceptPaymentRequestEnvelopeTypedProof = true
	if _, err := VerifyVP(signed, opts); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Fatalf("session form on a PaymentRequestEnvelope: %v, want ErrVPSignerHolderMismatch", err)
	}
	// A FulfillmentQuoteEnvelope neither: it takes the settler form, never the session form. The raw
	// control verifies, so the refusal is the form's.
	fqe := sessionSignOptions(holder)
	fqe.DeclarationType = "FulfillmentQuoteEnvelope"
	fqeOpts := sessionVerifyOptions(t, holder)
	fqeOpts.ExpectedDeclarationType = "FulfillmentQuoteEnvelope"
	if _, err := VerifyVP(signSession(t, holder, fqe, rawDigestOf), fqeOpts); err != nil {
		t.Fatalf("raw FulfillmentQuoteEnvelope control: %v", err)
	}
	if _, err := VerifyVP(signSession(t, holder, fqe, sessionDigestOf(holder)), fqeOpts); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Fatalf("session form on a FulfillmentQuoteEnvelope: %v, want ErrVPSignerHolderMismatch", err)
	}
	// And the signer refuses to produce one.
	priv, _ := sessionKey(t)
	signer, _ := lddataintegrity.NewECDSASigner(priv)
	if _, err := SignSessionPresentationTyped(typedPRECredentials(t, holder), signer, pre); err == nil {
		t.Fatal("SignSessionPresentationTyped signed a declared envelope")
	}
}
