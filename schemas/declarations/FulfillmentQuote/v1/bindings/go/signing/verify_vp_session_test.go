package ldverification

import (
	"crypto/ecdsa"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	lddataintegrity "github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go"
	"github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go/eip712"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// The typed form of the session presentation, an EthereumEip712Signature2021 proof. These pin that
// the form is selected by its proof type and never by trial, that a verifier that accepts it
// verifies it and one that doesn't refuses it as an unsupported proof type, that it is taken only
// for an undeclared presentation, that it binds the environment and the holder, that the holder
// namespace and issuer trust rules still apply to it, and that the version 1 typed form is accepted
// under neither type.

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

func sessionEOA(t *testing.T) string {
	t.Helper()
	_, key := sessionKey(t)
	return "did:pkh:eip155:1:" + strings.ToLower(key.Hex())
}

func sessionSigner(t *testing.T) lddataintegrity.Secp256k1Signer {
	t.Helper()
	priv, _ := sessionKey(t)
	signer, err := lddataintegrity.NewECDSASigner(priv)
	if err != nil {
		t.Fatal(err)
	}
	return signer
}

func sessionSignOptions(holder string) SignVPOptions {
	return SignVPOptions{
		Holder:             holder,
		VerificationMethod: holder + "#blockchainAccountId",
		Challenge:          sessionChallenge,
		Domain:             sessionDomain,
	}
}

// signTypedSession signs an undeclared presentation for holder with the session key in the typed
// form, an EthereumEip712Signature2021 proof.
func signTypedSession(t *testing.T, holder string, opts SignVPOptions) []byte {
	t.Helper()
	signed, err := SignSessionPresentationTypedWithCreatedString(typedPRECredentials(t, holder), sessionSigner(t), opts, sessionCreated)
	if err != nil {
		t.Fatalf("SignSessionPresentationTypedWithCreatedString: %v", err)
	}
	return signed
}

// signSession signs an undeclared presentation for holder with the session key under
// EcdsaSecp256k1RecoverySignature2020, its 32-byte digest chosen by digestOf (the raw form, or a
// form no verifier may accept any more).
func signSession(t *testing.T, holder string, opts SignVPOptions, digestOf func(HashResult) ([]byte, error)) []byte {
	t.Helper()
	signed, err := signVP(typedPRECredentials(t, holder), sessionSigner(t), opts, sessionCreated, digestOf)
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

// v1SessionDigestOf is the version 1 typed form: AtumSessionPresentation{domain, challenge, holder,
// proofHash, docHash} under the "Atum Session" domain at version 1. No verifier accepts it.
func v1SessionDigestOf(holder string) func(HashResult) ([]byte, error) {
	return func(h HashResult) ([]byte, error) {
		//nolint:staticcheck // SA1019: the version 1 form is built here to prove it is refused.
		return lddataintegrity.SessionPresentationTypedProofDigest(sessionDomain, sessionChallenge, holder)(h.ProofHash, h.DocHash)
	}
}

func rawDigestOf(h HashResult) ([]byte, error) { return h.SigningInput, nil }

// editSession applies f to the decoded presentation and returns it re-encoded. Nothing is re-signed.
func editSession(t *testing.T, signed []byte, f func(vp, proof map[string]any)) []byte {
	t.Helper()
	var vp map[string]any
	if err := json.Unmarshal(signed, &vp); err != nil {
		t.Fatal(err)
	}
	f(vp, vp["proof"].(map[string]any))
	out, err := json.Marshal(vp)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// resignSession re-signs an edited presentation's EthereumEip712Signature2021 proof with the
// session key, so only the edit is under test.
func resignSession(t *testing.T, signed []byte, f func(vp, proof map[string]any)) []byte {
	t.Helper()
	edited := editSession(t, signed, f)
	var vp map[string]any
	if err := json.Unmarshal(edited, &vp); err != nil {
		t.Fatal(err)
	}
	proof := vp["proof"].(map[string]any)
	options, err := eip712.ProofOptions(proof)
	if err != nil {
		t.Fatal(err)
	}
	delete(vp, "proof")
	resigned, err := eip712.Sign(vp, options, eip712.SessionDomain, eip712.SessionPrimaryType, sessionSigner(t).SignDigest)
	if err != nil {
		t.Fatalf("eip712.Sign: %v", err)
	}
	out, err := json.Marshal(resigned)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func proofValueSignature(t *testing.T, signed []byte) []byte {
	t.Helper()
	var env struct {
		Proof struct {
			ProofValue string `json:"proofValue"`
		} `json:"proof"`
	}
	if err := json.Unmarshal(signed, &env); err != nil {
		t.Fatal(err)
	}
	sig, err := hex.DecodeString(strings.TrimPrefix(env.Proof.ProofValue, "0x"))
	if err != nil || len(sig) != 65 {
		t.Fatalf("proofValue %q: %v", env.Proof.ProofValue, err)
	}
	return sig
}

func TestSessionTyped_VerifiesWhereAccepted(t *testing.T) {
	holder := sessionEOA(t)
	_, key := sessionKey(t)
	signed := signTypedSession(t, holder, sessionSignOptions(holder))
	res, err := VerifyVP(signed, sessionVerifyOptions(t, holder))
	if err != nil {
		t.Fatalf("VerifyVP: %v", err)
	}
	if res.ProofForm != ProofFormSessionTyped || res.Cryptosuite != ProofTypeEthereumEip712Signature2021 || res.SignerAddress != key {
		t.Errorf("ProofForm %q Cryptosuite %q signer %s; want session_typed, %s, %s",
			res.ProofForm, res.Cryptosuite, res.SignerAddress.Hex(), ProofTypeEthereumEip712Signature2021, key.Hex())
	}
	// A verifier that doesn't accept the form refuses it as an unsupported proof type: it has a
	// type of its own, so no other path is tried.
	if _, err := VerifyVP(signed, vpHappyOpts(t, holder)); !errors.Is(err, ErrUnsupportedProofType) {
		t.Errorf("without AcceptSessionPresentationTypedProof: %v, want ErrUnsupportedProofType", err)
	}
}

// The wire shape: the presentation names the suite context, the proof carries proofValue and
// eip712 and no jws, and eip712 holds the version 2 session domain.
func TestSessionTyped_WireShape(t *testing.T) {
	holder := sessionEOA(t)
	var vp struct {
		Context []string       `json:"@context"`
		Proof   map[string]any `json:"proof"`
	}
	if err := json.Unmarshal(signTypedSession(t, holder, sessionSignOptions(holder)), &vp); err != nil {
		t.Fatal(err)
	}
	if want := []string{W3CVCV1ContextURL, fulfillmentQuoteEnvelopeContextURL, lddataintegrity.Eip712Signature2021V1CtxURL}; !slices.Equal(vp.Context, want) {
		t.Errorf("@context %v, want %v", vp.Context, want)
	}
	if vp.Proof["type"] != ProofTypeEthereumEip712Signature2021 || vp.Proof["jws"] != nil {
		t.Errorf("proof %v; want type %s and no jws", vp.Proof, ProofTypeEthereumEip712Signature2021)
	}
	meta, _ := vp.Proof["eip712"].(map[string]any)
	domain, _ := meta["domain"].(map[string]any)
	if meta["primaryType"] != "VerifiablePresentation" || domain["name"] != "Atum Session" || domain["version"] != "2" ||
		domain["verifyingContract"] != "0x98Cb538818A5cc04C5a14B66d3DeB9d768221EdA" || len(domain) != 3 {
		t.Errorf("eip712 %v; want the version 2 session domain and VerifiablePresentation", meta)
	}
}

// The raw form is unchanged: a presentation signed over keccak256(proofHash || docHash) verifies
// as before, with or without the typed form accepted.
func TestSessionTyped_RawFormUnchanged(t *testing.T) {
	holder := sessionEOA(t)
	signed := signSession(t, holder, sessionSignOptions(holder), rawDigestOf)
	for name, opts := range map[string]VerifyVPOptions{"typed accepted": sessionVerifyOptions(t, holder), "typed off": vpHappyOpts(t, holder)} {
		res, err := VerifyVP(signed, opts)
		if err != nil || res.ProofForm != ProofFormRaw || res.Cryptosuite != ProofTypeSecp256k1Recovery2020 {
			t.Errorf("%s: form %q cryptosuite %q, %v; want raw, %s", name, res.ProofForm, res.Cryptosuite, err, ProofTypeSecp256k1Recovery2020)
		}
	}
}

// The version 1 typed form is accepted nowhere. Signed as before, an
// EcdsaSecp256k1RecoverySignature2020 proof over the AtumSessionPresentation digest, it is refused
// even where the typed form is accepted: nothing tries that digest any more. Its signature carried
// under the new type is refused too, as is a raw signature.
func TestSessionTyped_TheVersion1FormIsRefused(t *testing.T) {
	holder := sessionEOA(t)
	opts := sessionVerifyOptions(t, holder)
	v1 := signSession(t, holder, sessionSignOptions(holder), v1SessionDigestOf(holder))
	if _, err := VerifyVP(v1, opts); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Fatalf("version 1 typed form: %v, want ErrVPSignerHolderMismatch", err)
	}
	typed := signTypedSession(t, holder, sessionSignOptions(holder))
	for name, other := range map[string][]byte{
		"a version 1 typed signature": v1,
		"a raw signature":             signSession(t, holder, sessionSignOptions(holder), rawDigestOf),
	} {
		sig := jwsSignature(t, other)
		carried := editSession(t, typed, func(_, p map[string]any) { p["proofValue"] = "0x" + hex.EncodeToString(sig) })
		if _, err := VerifyVP(carried, opts); !errors.Is(err, ErrVPSignerHolderMismatch) {
			t.Errorf("%s under %s: %v, want ErrVPSignerHolderMismatch", name, ProofTypeEthereumEip712Signature2021, err)
		}
	}
}

// No trial in the other direction either: the EIP-712 signature carried in a raw-labelled proof
// (EcdsaSecp256k1RecoverySignature2020, jws) is refused, since that type means the raw digest only.
func TestSessionTyped_NoTrialUnderTheRawType(t *testing.T) {
	holder := sessionEOA(t)
	sig := proofValueSignature(t, signTypedSession(t, holder, sessionSignOptions(holder)))
	jws, err := lddataintegrity.BuildSecp256k1JWS(sig)
	if err != nil {
		t.Fatal(err)
	}
	raw := signSession(t, holder, sessionSignOptions(holder), rawDigestOf)
	relabelled := editSession(t, raw, func(_, p map[string]any) { p["jws"] = jws })
	if _, err := VerifyVP(relabelled, sessionVerifyOptions(t, holder)); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Fatalf("EIP-712 signature under the raw type: %v, want ErrVPSignerHolderMismatch", err)
	}
}

// The environment and the challenge are members of the signed message: a presentation whose
// proof.domain or proof.challenge was changed after signing no longer recovers the holder, though
// the verifier expects the new values.
func TestSessionTyped_BindsTheEnvironmentAndTheChallenge(t *testing.T) {
	holder := sessionEOA(t)
	signed := signTypedSession(t, holder, sessionSignOptions(holder))
	otherEnv := editSession(t, signed, func(_, p map[string]any) { p["domain"] = "did:web:settler.other.network" })
	opts := sessionVerifyOptions(t, holder)
	opts.ExpectedDomain = "did:web:settler.other.network"
	if _, err := VerifyVP(otherEnv, opts); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Errorf("proof.domain changed after signing: %v, want ErrVPSignerHolderMismatch", err)
	}
	otherChallenge := editSession(t, signed, func(_, p map[string]any) { p["challenge"] = "req-fixture-2" })
	opts = sessionVerifyOptions(t, holder)
	opts.ExpectedChallenge = "req-fixture-2"
	if _, err := VerifyVP(otherChallenge, opts); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Errorf("proof.challenge changed after signing: %v, want ErrVPSignerHolderMismatch", err)
	}
}

// The other side of the same binding: the domain comes from the presentation, not from anything
// fixed in the verifier. A presentation signed for a second environment verifies at that
// environment.
func TestSessionTyped_VerifiesInAnyEnvironmentItIsFor(t *testing.T) {
	const otherDomain = "did:web:auth.other.example"
	holder := sessionEOA(t)
	sign := sessionSignOptions(holder)
	sign.Domain = otherDomain
	opts := sessionVerifyOptions(t, holder)
	opts.ExpectedDomain = otherDomain
	res, err := VerifyVP(signTypedSession(t, holder, sign), opts)
	if err != nil || res.ProofForm != ProofFormSessionTyped {
		t.Errorf("%s at %s: form %q, %v; want session_typed", holder, otherDomain, res.ProofForm, err)
	}
}

// A secp256k1 key binds only an eip155 or a tron holder. A presentation it signs for a Solana
// account is refused as an unsupported holder, in the raw form and in the typed form alike. The
// same presentations for the key's own eip155 account verify, so the refusal is the namespace's.
func TestSessionTyped_RefusesASolanaHolder(t *testing.T) {
	eoa := sessionEOA(t)
	const solana = "did:pkh:solana:devnet:4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS"
	for form, sign := range map[string]func(holder string) []byte{
		"raw":   func(h string) []byte { return signSession(t, h, sessionSignOptions(h), rawDigestOf) },
		"typed": func(h string) []byte { return signTypedSession(t, h, sessionSignOptions(h)) },
	} {
		if _, err := VerifyVP(sign(eoa), sessionVerifyOptions(t, eoa)); err != nil {
			t.Fatalf("%s-signed eip155 control: %v", form, err)
		}
		_, err := VerifyVP(sign(solana), sessionVerifyOptions(t, solana))
		if !errors.Is(err, ErrUnsupportedProofType) || !strings.Contains(err.Error(), `namespace "solana" is not supported for secp256k1 VP holder binding`) {
			t.Errorf("%s-signed for a Solana holder: %v, want the namespace refused with ErrUnsupportedProofType", form, err)
		}
	}
}

// A session presentation's credentials pass the same issuer trust as any other presentation's: one
// in the typed form whose credential's issuer is outside the trust anchors is refused, beside a
// control where the same presentation verifies with that issuer trusted.
func TestSessionTyped_RefusesAnUntrustedIssuer(t *testing.T) {
	holder := sessionEOA(t)
	signed := signTypedSession(t, holder, sessionSignOptions(holder))
	trusting := func(issuer string) IsIssuerTrustedFunc {
		return func(did string) (bool, bool) { return did == issuer, true }
	}
	opts := sessionVerifyOptions(t, holder)
	opts.IsIssuerTrusted = trusting("did:web:atumlabs.xyz")
	res, err := VerifyVP(signed, opts)
	if err != nil || res.ProofForm != ProofFormSessionTyped {
		t.Fatalf("trusted issuer control: form %q, %v; want session_typed", res.ProofForm, err)
	}
	opts.IsIssuerTrusted = trusting("did:web:issuer.other.example")
	if _, err := VerifyVP(signed, opts); !errors.Is(err, ErrVPIssuerNotTrusted) {
		t.Fatalf("untrusted issuer: %v, want ErrVPIssuerNotTrusted", err)
	}
}

// The credential checks run on the typed form as on the raw form. Each case carries a genuine
// signature over the edited presentation, so only the credential check can refuse it: an expired
// credential, and a credential issued to another subject. (An untrusted issuer is
// TestSessionTyped_RefusesAnUntrustedIssuer.)
func TestSessionTyped_CredentialChecksApply(t *testing.T) {
	holder := sessionEOA(t)
	signed := signTypedSession(t, holder, sessionSignOptions(holder))
	opts := sessionVerifyOptions(t, holder)
	credential := func(vp map[string]any) map[string]any {
		return vp["verifiableCredential"].([]any)[0].(map[string]any)
	}
	for name, tc := range map[string]struct {
		edit func(vp, proof map[string]any)
		want error
	}{
		"an expired credential": {
			edit: func(vp, _ map[string]any) { credential(vp)["expirationDate"] = "2026-02-01T00:00:00Z" },
			want: ErrVPVCDateWindow,
		},
		"a credential issued to another subject": {
			edit: func(vp, _ map[string]any) {
				credential(vp)["credentialSubject"].(map[string]any)["id"] = "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa"
			},
			want: ErrVPSubjectHolderMismatch,
		},
	} {
		if _, err := VerifyVP(resignSession(t, signed, tc.edit), opts); !errors.Is(err, tc.want) {
			t.Errorf("%s: %v, want %v", name, err, tc.want)
		}
	}
}

// Every member of the presentation is signed: a credential member edited after signing changes
// the rebuilt types or the digest, and one added to the presentation is a type mismatch.
func TestSessionTyped_SignsEveryMember(t *testing.T) {
	holder := sessionEOA(t)
	signed := signTypedSession(t, holder, sessionSignOptions(holder))
	roleChanged := editSession(t, signed, func(vp, _ map[string]any) {
		vp["verifiableCredential"].([]any)[0].(map[string]any)["credentialSubject"].(map[string]any)["role"] = "settler"
	})
	if _, err := VerifyVP(roleChanged, sessionVerifyOptions(t, holder)); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Errorf("credential role changed after signing: %v, want ErrVPSignerHolderMismatch", err)
	}
	added := editSession(t, signed, func(vp, _ map[string]any) { vp["id"] = "urn:uuid:added" })
	_, err := VerifyVP(added, sessionVerifyOptions(t, holder))
	if !errors.Is(err, eip712.ErrTypesMismatch) || !errors.Is(err, ErrMalformedProof) {
		t.Errorf("member added after signing: %v, want eip712.ErrTypesMismatch wrapped in ErrMalformedProof", err)
	}
}

// The proof names the holder's key, exactly: the holder's DID and #blockchainAccountId. A genuine
// signature whose verificationMethod names another DID, or another fragment of the holder's, is
// refused, so the signer label a consumer reads never names anyone else.
func TestSessionTyped_VerificationMethodIsTheHolders(t *testing.T) {
	holder := sessionEOA(t)
	signed := signTypedSession(t, holder, sessionSignOptions(holder))
	for name, vm := range map[string]string{
		"another DID":        "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa#blockchainAccountId",
		"another fragment":   holder + "#key-1",
		"an empty fragment":  holder + "#",
		"no fragment at all": holder,
	} {
		edited := resignSession(t, signed, func(_, p map[string]any) { p["verificationMethod"] = vm })
		if _, err := VerifyVP(edited, sessionVerifyOptions(t, holder)); !errors.Is(err, ErrVPVerificationMethodMismatch) {
			t.Errorf("verificationMethod with %s: %v, want ErrVPVerificationMethodMismatch", name, err)
		}
	}
}

// The signer refuses a verificationMethod VerifyVP would refuse, before it asks the key.
func TestSignSessionPresentationTyped_VerificationMethodMustBeTheHolders(t *testing.T) {
	holder := sessionEOA(t)
	for name, vm := range map[string]string{
		"another DID":      "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa#blockchainAccountId",
		"another fragment": holder + "#key-1",
	} {
		sign := sessionSignOptions(holder)
		sign.VerificationMethod = vm
		signer := &recordingSigner{Secp256k1Signer: sessionSigner(t)}
		if _, err := SignSessionPresentationTypedWithCreatedString(typedPRECredentials(t, holder), signer, sign, sessionCreated); err == nil || signer.asked {
			t.Errorf("verificationMethod with %s: err %v, key asked %v; want an error before the key is asked", name, err, signer.asked)
		}
	}
}

// Only an undeclared presentation takes the typed form: a PaymentRequestEnvelope or a
// FulfillmentQuoteEnvelope carrying a genuine EthereumEip712Signature2021 proof is refused as an
// unsupported proof type, even by a verifier that accepts every typed form. The signer refuses to
// produce one.
func TestSessionTyped_NeverForADeclaredEnvelope(t *testing.T) {
	holder := sessionEOA(t)
	signed := signTypedSession(t, holder, sessionSignOptions(holder))
	pre := resignSession(t, signed, func(vp, _ map[string]any) {
		vp["@context"] = []any{W3CVCV1ContextURL, typedPREContextURL, lddataintegrity.Eip712Signature2021V1CtxURL}
		vp["type"] = []any{"VerifiablePresentation", lddataintegrity.PaymentRequestEnvelopeType}
	})
	preOpts := vpHappyOptsPRE(t, holder)
	preOpts.AcceptSessionPresentationTypedProof = true
	preOpts.AcceptPaymentRequestEnvelopeTypedProof = true
	if _, err := VerifyVP(pre, preOpts); !errors.Is(err, ErrUnsupportedProofType) {
		t.Errorf("typed form on a PaymentRequestEnvelope: %v, want ErrUnsupportedProofType", err)
	}
	fqeSigned := resignSession(t, signed, func(vp, _ map[string]any) {
		vp["type"] = []any{"VerifiablePresentation", "FulfillmentQuoteEnvelope"}
	})
	fqeOpts := sessionVerifyOptions(t, holder)
	fqeOpts.ExpectedDeclarationType = "FulfillmentQuoteEnvelope"
	if _, err := VerifyVP(fqeSigned, fqeOpts); !errors.Is(err, ErrUnsupportedProofType) {
		t.Errorf("typed form on a FulfillmentQuoteEnvelope: %v, want ErrUnsupportedProofType", err)
	}
	if _, err := SignSessionPresentationTyped(typedPRECredentials(t, holder), sessionSigner(t), typedPREOptions(t, holder)); err == nil {
		t.Error("SignSessionPresentationTyped signed a declared envelope")
	}
}

// recordingSigner is the session key that records whether it was asked to sign.
type recordingSigner struct {
	lddataintegrity.Secp256k1Signer
	asked bool
}

func (r *recordingSigner) SignDigest(digest []byte) ([]byte, error) {
	r.asked = true
	return r.Secp256k1Signer.SignDigest(digest)
}

// The typed form's @context is exactly the session presentation's. Each case carries a genuine
// signature over the edited presentation, so only the context check can refuse it.
func TestSessionTyped_ContextIsTheSessionContext(t *testing.T) {
	holder := sessionEOA(t)
	signed := signTypedSession(t, holder, sessionSignOptions(holder))
	opts := sessionVerifyOptions(t, holder)
	if _, err := VerifyVP(resignSession(t, signed, func(_, _ map[string]any) {}), opts); err != nil {
		t.Fatalf("re-signed unchanged: %v", err)
	}
	suite := lddataintegrity.Eip712Signature2021V1CtxURL
	for name, ctx := range map[string][]any{
		"suite context dropped":    {W3CVCV1ContextURL, fulfillmentQuoteEnvelopeContextURL},
		"unknown context appended": {W3CVCV1ContextURL, fulfillmentQuoteEnvelopeContextURL, suite, "https://unregistered.example/ctx.jsonld"},
		"suite context only":       {suite},
		"reordered":                {fulfillmentQuoteEnvelopeContextURL, W3CVCV1ContextURL, suite},
	} {
		edited := resignSession(t, signed, func(vp, _ map[string]any) { vp["@context"] = ctx })
		if _, err := VerifyVP(edited, opts); !errors.Is(err, ErrMalformedQuote) {
			t.Errorf("%s: %v, want ErrMalformedQuote", name, err)
		}
	}
}

// The typed form is admitted as the raw form is: a presentation the canonicalization admission
// check refuses is refused. The @id and blank-node cases carry a genuine signature over the edited
// presentation. Nesting past the admission depth budget is past the profile's struct depth limit
// too, so no signer produces it; it carries the original signature, and admission, which runs
// before the proof is read, refuses it as not canonicalizable rather than the type generation as
// past its limit.
func TestSessionTyped_AdmissionAppliesToTheTypedForm(t *testing.T) {
	holder := sessionEOA(t)
	signed := signTypedSession(t, holder, sessionSignOptions(holder))
	opts := sessionVerifyOptions(t, holder)
	// 40 levels, past the admission depth budget.
	deep := map[string]any{"leaf": "x"}
	for i := 0; i < 40; i++ {
		deep = map[string]any{"n" + string(rune('a'+i%26)) + string(rune('a'+i/26)): deep}
	}
	for name, edited := range map[string][]byte{
		"an @id member":                 resignSession(t, signed, func(vp, _ map[string]any) { vp["@id"] = "urn:uuid:1" }),
		"nesting past the depth budget": editSession(t, signed, func(vp, _ map[string]any) { vp["note"] = deep }),
		"a blank-node label":            resignSession(t, signed, func(vp, _ map[string]any) { vp["note"] = "_:b0" }),
	} {
		_, err := VerifyVP(edited, opts)
		if !errors.Is(err, lddataintegrity.ErrNotCanonicalizable) || !errors.Is(err, ErrMalformedQuote) {
			t.Errorf("%s: %v, want lddataintegrity.ErrNotCanonicalizable wrapped in ErrMalformedQuote", name, err)
		}
	}
}

// Every @context URL a typed presentation names, its credentials' included, must be one the
// verifier's loader resolves, as canonicalization requires of the raw form. Credential proofs are not
// checked here (VerifyVCProofs is unset), so nothing else would load the credentials' contexts. Each
// typed case carries a genuine signature over the edited presentation; the raw form of the same edit
// is refused by its canonicalization, before its signature is read.
func TestSessionTyped_CredentialContextsMustResolve(t *testing.T) {
	const unknown = "https://unregistered.example/ctx.jsonld"
	holder := sessionEOA(t)
	opts := sessionVerifyOptions(t, holder)
	typed := signTypedSession(t, holder, sessionSignOptions(holder))
	raw := signSession(t, holder, sessionSignOptions(holder), rawDigestOf)
	for name, edit := range map[string]func(vp, proof map[string]any){
		"a credential @context URL": func(vp, _ map[string]any) {
			vc := vp["verifiableCredential"].([]any)[0].(map[string]any)
			vc["@context"] = append(vc["@context"].([]any), unknown)
		},
		"a credential proof @context URL": func(vp, _ map[string]any) {
			vc := vp["verifiableCredential"].([]any)[0].(map[string]any)
			vc["proof"].(map[string]any)["@context"] = unknown
		},
	} {
		_, err := VerifyVP(resignSession(t, typed, edit), opts)
		if !errors.Is(err, lddataintegrity.ErrUnknownContext) || !errors.Is(err, ErrMalformedQuote) {
			t.Errorf("typed, unknown %s: %v, want lddataintegrity.ErrUnknownContext wrapped in ErrMalformedQuote", name, err)
		}
		_, err = VerifyVP(editSession(t, raw, edit), opts)
		if !errors.Is(err, lddataintegrity.ErrUnknownContext) || !errors.Is(err, ErrMalformedQuote) {
			t.Errorf("raw, unknown %s: %v, want lddataintegrity.ErrUnknownContext wrapped in ErrMalformedQuote", name, err)
		}
	}
	// The same URL, supplied by the caller, resolves.
	supplied := opts
	supplied.ExtraCredentialContexts = map[string]any{unknown: map[string]any{"@context": map[string]any{"@version": 1.1}}}
	added := resignSession(t, typed, func(vp, _ map[string]any) {
		vc := vp["verifiableCredential"].([]any)[0].(map[string]any)
		vc["@context"] = append(vc["@context"].([]any), unknown)
	})
	if _, err := VerifyVP(added, supplied); err != nil {
		t.Fatalf("typed, credential @context URL the caller supplies: %v", err)
	}
}

// A session presentation declares no type: the signer refuses a DeclarationType, the only option
// set apart from the session ones, before it asks the key.
func TestSignSessionPresentationTyped_RefusesADeclarationType(t *testing.T) {
	holder := sessionEOA(t)
	sign := sessionSignOptions(holder)
	sign.DeclarationType = lddataintegrity.PaymentRequestEnvelopeType
	signer := &recordingSigner{Secp256k1Signer: sessionSigner(t)}
	_, err := SignSessionPresentationTypedWithCreatedString(typedPRECredentials(t, holder), signer, sign, sessionCreated)
	if err == nil || !strings.Contains(err.Error(), "declares no type") || signer.asked {
		t.Fatalf("DeclarationType set: err %v, key asked %v; want the declaration refused before the key is asked", err, signer.asked)
	}
}

// The signer requires the holder, the verificationMethod, the challenge and the domain, and refuses
// an empty one, by name, before it asks the key.
func TestSignSessionPresentationTyped_RequiresTheSessionOptions(t *testing.T) {
	holder := sessionEOA(t)
	for field, clear := range map[string]func(*SignVPOptions){
		"Holder":             func(o *SignVPOptions) { o.Holder = "" },
		"VerificationMethod": func(o *SignVPOptions) { o.VerificationMethod = "" },
		"Challenge":          func(o *SignVPOptions) { o.Challenge = "" },
		"Domain":             func(o *SignVPOptions) { o.Domain = "" },
	} {
		sign := sessionSignOptions(holder)
		clear(&sign)
		signer := &recordingSigner{Secp256k1Signer: sessionSigner(t)}
		_, err := SignSessionPresentationTypedWithCreatedString(typedPRECredentials(t, holder), signer, sign, sessionCreated)
		if err == nil || !strings.Contains(err.Error(), field+" required") || signer.asked {
			t.Errorf("%s empty: err %v, key asked %v; want %q before the key is asked", field, err, signer.asked, field+" required")
		}
	}
}

// The signers run the admission check VerifyVP runs: a credential the check refuses, though the
// EIP-712 type generation types it, is refused before the key is asked.
func TestSignSessionPresentationTyped_RunsTheAdmissionCheck(t *testing.T) {
	holder := sessionEOA(t)
	for name, change := range map[string]func(subject map[string]any){
		"an @id member":      func(subject map[string]any) { subject["@id"] = "urn:uuid:1" },
		"a blank-node label": func(subject map[string]any) { subject["role"] = "_:b0" },
	} {
		var vc map[string]any
		if err := json.Unmarshal(typedPRECredentials(t, holder)[0], &vc); err != nil {
			t.Fatal(err)
		}
		change(vc["credentialSubject"].(map[string]any))
		raw, err := json.Marshal(vc)
		if err != nil {
			t.Fatal(err)
		}
		signer := &recordingSigner{Secp256k1Signer: sessionSigner(t)}
		_, err = SignSessionPresentationTypedWithCreatedString([]json.RawMessage{raw}, signer, sessionSignOptions(holder), sessionCreated)
		if !errors.Is(err, lddataintegrity.ErrNotCanonicalizable) || signer.asked {
			t.Errorf("credential with %s: err %v, key asked %v; want lddataintegrity.ErrNotCanonicalizable before the key is asked", name, err, signer.asked)
		}
	}
}

// A session presentation's @context is fixed, so the signer refuses another envelope context before
// it asks the key, and takes FulfillmentQuoteEnvelope's when it is named.
func TestSignSessionPresentationTyped_RefusesAnotherEnvelopeContext(t *testing.T) {
	holder := sessionEOA(t)
	sign := sessionSignOptions(holder)
	sign.EnvelopeContextURL = typedPREContextURL
	signer := &recordingSigner{Secp256k1Signer: sessionSigner(t)}
	if _, err := SignSessionPresentationTypedWithCreatedString(typedPRECredentials(t, holder), signer, sign, sessionCreated); err == nil || signer.asked {
		t.Fatalf("another envelope context: err %v, key asked %v; want an error before the key is asked", err, signer.asked)
	}
	sign.EnvelopeContextURL = fulfillmentQuoteEnvelopeContextURL
	if _, err := SignSessionPresentationTypedWithCreatedString(typedPRECredentials(t, holder), sessionSigner(t), sign, sessionCreated); err != nil {
		t.Fatalf("FulfillmentQuoteEnvelope's context named: %v", err)
	}
}

// Every credential in a typed session presentation has the same shape, since an EIP-712 array holds
// one struct type: a set mixing shapes is refused as untypable before the key is asked, and a
// presentation carrying one is refused by the verifier for the same reason.
func TestSessionTyped_CredentialsOfOneShape(t *testing.T) {
	holder := sessionEOA(t)
	vcs := typedPRECredentials(t, holder)
	var other map[string]any
	if err := json.Unmarshal(vcs[0], &other); err != nil {
		t.Fatal(err)
	}
	other["credentialSubject"].(map[string]any)["verificationLevel"] = "basic"
	otherRaw, err := json.Marshal(other)
	if err != nil {
		t.Fatal(err)
	}
	mixed := append(append([]json.RawMessage{}, vcs...), otherRaw)
	signer := &recordingSigner{Secp256k1Signer: sessionSigner(t)}
	_, err = SignSessionPresentationTypedWithCreatedString(mixed, signer, sessionSignOptions(holder), sessionCreated)
	if !errors.Is(err, eip712.ErrUntypable) || signer.asked {
		t.Fatalf("credentials of two shapes: err %v, key asked %v; want eip712.ErrUntypable before the key is asked", err, signer.asked)
	}
	signed := signTypedSession(t, holder, sessionSignOptions(holder))
	carried := editSession(t, signed, func(vp, _ map[string]any) {
		vp["verifiableCredential"] = append(vp["verifiableCredential"].([]any), other)
	})
	if _, err := VerifyVP(carried, sessionVerifyOptions(t, holder)); !errors.Is(err, eip712.ErrUntypable) {
		t.Fatalf("presentation carrying credentials of two shapes: %v, want eip712.ErrUntypable", err)
	}
}

// Verify refuses the new type on a quote: it is a presentation proof only.
func TestSessionTyped_NotAQuoteProof(t *testing.T) {
	holder := sessionEOA(t)
	var vp map[string]any
	if err := json.Unmarshal(signTypedSession(t, holder, sessionSignOptions(holder)), &vp); err != nil {
		t.Fatal(err)
	}
	quote := readFixture(t, "secp256k1-go-signed.json")
	var q map[string]any
	if err := json.Unmarshal(quote, &q); err != nil {
		t.Fatal(err)
	}
	proof := vp["proof"].(map[string]any)
	proof["proofPurpose"] = "assertionMethod"
	q["proof"] = proof
	relabelled, err := json.Marshal(q)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Verify(relabelled); !errors.Is(err, ErrUnsupportedProofType) {
		t.Fatalf("Verify on a quote with an %s proof: %v, want ErrUnsupportedProofType", ProofTypeEthereumEip712Signature2021, err)
	}
}

func jwsSignature(t *testing.T, signed []byte) []byte {
	t.Helper()
	var env struct {
		Proof struct {
			Jws string `json:"jws"`
		} `json:"proof"`
	}
	if err := json.Unmarshal(signed, &env); err != nil {
		t.Fatal(err)
	}
	_, sig, err := ParseDetachedJWS(env.Proof.Jws)
	if err != nil {
		t.Fatal(err)
	}
	return sig
}
