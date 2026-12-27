package ldverification

import (
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	lddataintegrity "github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// The typed form of the session presentation, and contract wallets as its holder. These pin that
// a verifier that accepts the form verifies it, that one that doesn't refuses it, that it is taken
// only for an undeclared presentation, that it binds the environment, and that a contract holder
// is asked about the session typed digest and nothing else.

const (
	sessionChallenge = "req-fixture-1"
	sessionDomain    = "did:web:settler.atum.network"
	sessionCreated   = "2026-04-01T00:00:00.000Z"
	// Hardhat #0, the holder's key in the EOA cases and the contract's authorised key in the others.
	sessionKeyHex = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
	// A contract wallet: no key derives to it.
	sessionContract = "0x000000000000000000000000000000000000c0de"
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
	if res.ProofForm != ProofFormSessionTyped || res.ContractHolder || res.SignerAddress != key {
		t.Errorf("ProofForm %q ContractHolder %v signer %s; want session_typed, false, %s", res.ProofForm, res.ContractHolder, res.SignerAddress.Hex(), key.Hex())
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
// environment, for an EOA holder and for a contract holder alike.
func TestSessionTyped_VerifiesInAnyEnvironmentItIsFor(t *testing.T) {
	const otherDomain = "did:web:auth.other.example"
	_, key := sessionKey(t)
	eoa := "did:pkh:eip155:1:" + strings.ToLower(key.Hex())
	contractHolder, _, contractOpts := contractHolderCase(t)
	for _, tc := range []struct {
		holder string
		opts   VerifyVPOptions
	}{
		{eoa, sessionVerifyOptions(t, eoa)},
		{contractHolder, contractOpts},
	} {
		sign := sessionSignOptions(tc.holder)
		sign.Domain = otherDomain
		signed := signSession(t, tc.holder, sign, func(h HashResult) ([]byte, error) {
			return lddataintegrity.SessionPresentationTypedProofDigest(otherDomain, sessionChallenge, tc.holder)(h.ProofHash, h.DocHash)
		})
		tc.opts.ExpectedDomain = otherDomain
		res, err := VerifyVP(signed, tc.opts)
		if err != nil || res.ProofForm != ProofFormSessionTyped {
			t.Errorf("%s at %s: form %q, %v; want session_typed", tc.holder, otherDomain, res.ProofForm, err)
		}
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

// ecrecoverContract stands in for a contract wallet that accepts signatures by one key, as an
// EIP-1271 module whose isValidSignature checks its authorised key does. Like one built on
// ecrecover, it refuses a v of 0 or 1. It records every digest and signature it is asked about.
type ecrecoverContract struct {
	chain, address string
	key            common.Address
	answerErr      error
	asked          [][32]byte
	sigs           [][]byte
}

func (c *ecrecoverContract) VerifyContractSignature(_ context.Context, chain, contract string, digest [32]byte, sig []byte) (bool, error) {
	c.asked = append(c.asked, digest)
	c.sigs = append(c.sigs, slices.Clone(sig))
	if c.answerErr != nil {
		return false, c.answerErr
	}
	if chain != c.chain || !strings.EqualFold(contract, c.address) || len(sig) != 65 || (sig[64] != 27 && sig[64] != 28) {
		return false, nil
	}
	recovered, err := lddataintegrity.RecoverSecp256k1Signer(digest[:], sig)
	return err == nil && recovered == c.key, nil
}

func contractHolderCase(t *testing.T) (string, *ecrecoverContract, VerifyVPOptions) {
	t.Helper()
	_, key := sessionKey(t)
	holder := "did:pkh:eip155:1:" + sessionContract
	contract := &ecrecoverContract{chain: "eip155:1", address: sessionContract, key: key}
	opts := sessionVerifyOptions(t, holder)
	opts.ContractHolderSignature = contract
	return holder, contract, opts
}

func TestContractHolder_VerifiesWhenTheContractAccepts(t *testing.T) {
	holder, contract, opts := contractHolderCase(t)
	signed := signSession(t, holder, sessionSignOptions(holder), sessionDigestOf(holder))
	res, err := VerifyVP(signed, opts)
	if err != nil {
		t.Fatalf("VerifyVP: %v", err)
	}
	if !res.ContractHolder || res.ProofForm != ProofFormSessionTyped || res.SignerAddress != contract.key || res.Holder != holder {
		t.Errorf("result %+v; want a session-typed contract holder %s signed by %s", res, holder, contract.key.Hex())
	}
	if len(contract.asked) != 1 {
		t.Fatalf("contract asked %d times, want 1", len(contract.asked))
	}
}

// The contract is offered the session typed digest and nothing else: a presentation signed over the
// raw digest (or another typed form) asks it about the session digest, which that signature doesn't
// recover to the key, so it is refused. Offering it the raw digest would let any digest the key
// signs sign the holder in.
func TestContractHolder_OnlyEverAskedAboutTheSessionDigest(t *testing.T) {
	holder, contract, opts := contractHolderCase(t)
	for name, digestOf := range map[string]func(HashResult) ([]byte, error){
		"raw": rawDigestOf,
		"SettlerProof": func(h HashResult) ([]byte, error) {
			return lddataintegrity.SettlerProofTypedDigest(h.ProofHash, h.DocHash)
		},
		"session": sessionDigestOf(holder),
	} {
		contract.asked = nil
		signed := signSession(t, holder, sessionSignOptions(holder), digestOf)
		_, err := VerifyVP(signed, opts)
		if len(contract.asked) != 1 {
			t.Fatalf("%s: contract asked %d times, want 1", name, len(contract.asked))
		}
		sig := jwsSignature(t, signed)
		recovered, recErr := lddataintegrity.RecoverSecp256k1Signer(contract.asked[0][:], sig)
		askedAboutTheSignedDigest := recErr == nil && recovered == contract.key
		if name == "session" {
			if err != nil || !askedAboutTheSignedDigest {
				t.Errorf("session-signed: err %v, asked about the signed digest %v; want accepted, true", err, askedAboutTheSignedDigest)
			}
			continue
		}
		if !errors.Is(err, ErrVPSignerHolderMismatch) || askedAboutTheSignedDigest {
			t.Errorf("%s-signed: err %v, asked about the signed digest %v; want ErrVPSignerHolderMismatch, false", name, err, askedAboutTheSignedDigest)
		}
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

func TestContractHolder_RefusedWithoutTheHook(t *testing.T) {
	holder, _, opts := contractHolderCase(t)
	signed := signSession(t, holder, sessionSignOptions(holder), sessionDigestOf(holder))
	opts.ContractHolderSignature = nil
	if _, err := VerifyVP(signed, opts); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Errorf("no hook: %v, want ErrVPSignerHolderMismatch", err)
	}
}

// A contract verifier without AcceptSessionPresentationTypedProof would never be asked, so every
// contract holder would be refused as a mismatch and the caller would find out only from refused
// sign-ins. VerifyVP refuses that configuration instead, for every presentation: an EOA's that
// verifies without the contract verifier too, and without asking anything.
func TestContractHolder_AVerifierWithoutTheOptionIsMisconfigured(t *testing.T) {
	holder, contract, opts := contractHolderCase(t)
	opts.AcceptSessionPresentationTypedProof = false
	_, key := sessionKey(t)
	eoa := "did:pkh:eip155:1:" + strings.ToLower(key.Hex())
	eoaSigned := signSession(t, eoa, sessionSignOptions(eoa), rawDigestOf)
	eoaOpts := vpHappyOpts(t, eoa)
	if _, err := VerifyVP(eoaSigned, eoaOpts); err != nil {
		t.Fatalf("EOA control without a contract verifier: %v", err)
	}
	eoaOpts.ContractHolderSignature = contract
	for name, tc := range map[string]struct {
		signed []byte
		opts   VerifyVPOptions
	}{
		"contract holder": {signSession(t, holder, sessionSignOptions(holder), sessionDigestOf(holder)), opts},
		"EOA holder":      {eoaSigned, eoaOpts},
	} {
		_, err := VerifyVP(tc.signed, tc.opts)
		if !errors.Is(err, ErrMalformedProof) || errors.Is(err, ErrVPSignerHolderMismatch) ||
			!strings.Contains(err.Error(), "ContractHolderSignature is set without AcceptSessionPresentationTypedProof") {
			t.Errorf("%s: %v; want the configuration refused", name, err)
		}
	}
	if len(contract.asked) != 0 {
		t.Errorf("contract asked %d times, want 0", len(contract.asked))
	}
}

func TestContractHolder_RefusedWhenTheContractSaysNo(t *testing.T) {
	holder, contract, opts := contractHolderCase(t)
	contract.key = common.HexToAddress("0x00000000000000000000000000000000000000bb")
	signed := signSession(t, holder, sessionSignOptions(holder), sessionDigestOf(holder))
	if _, err := VerifyVP(signed, opts); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Fatalf("contract refused: %v, want ErrVPSignerHolderMismatch", err)
	}
}

func TestContractHolder_UnavailableIsNotInvalid(t *testing.T) {
	holder, contract, opts := contractHolderCase(t)
	contract.answerErr = errors.New("node timeout")
	signed := signSession(t, holder, sessionSignOptions(holder), sessionDigestOf(holder))
	_, err := VerifyVP(signed, opts)
	if !errors.Is(err, ErrVPContractSignatureUnavailable) {
		t.Fatalf("contract unavailable: %v, want ErrVPContractSignatureUnavailable", err)
	}
	if errors.Is(err, ErrMalformedProof) {
		t.Errorf("an unavailable contract reads as a malformed proof: %v", err)
	}
}

// The contract is the last thing asked: a presentation whose credentials fail issuer trust, their
// own proof or the required types is refused without a single ask, so a caller with no trusted
// credential for a contract can't make the verifier spend a network call and a chain read on it.
// The contract verifier here fails when asked, so asking it first would also turn the credential
// error into ErrVPContractSignatureUnavailable, which reads as retryable.
func TestContractHolder_NeverAskedBeforeTheCredentialsPass(t *testing.T) {
	for name, tc := range map[string]struct {
		weaken func(*VerifyVPOptions)
		want   error
	}{
		"untrusted issuer": {
			weaken: func(o *VerifyVPOptions) {
				o.IsIssuerTrusted = func(string) (bool, bool) { return false, true }
			},
			want: ErrVPIssuerNotTrusted,
		},
		"credential proof unverifiable": {
			weaken: func(o *VerifyVPOptions) { o.VerifyVCProofs = unresolvableIssuer{} },
			want:   ErrMalformedProof,
		},
		"required credential type missing": {
			weaken: func(o *VerifyVPOptions) { o.RequiredVCTypes = []string{"KYCCredential"} },
			want:   ErrVPMissingRequiredVCType,
		},
	} {
		holder, contract, opts := contractHolderCase(t)
		contract.answerErr = errors.New("node timeout")
		tc.weaken(&opts)
		signed := signSession(t, holder, sessionSignOptions(holder), sessionDigestOf(holder))
		_, err := VerifyVP(signed, opts)
		if !errors.Is(err, tc.want) || errors.Is(err, ErrVPContractSignatureUnavailable) {
			t.Errorf("%s: %v, want %v and not ErrVPContractSignatureUnavailable", name, err, tc.want)
		}
		if len(contract.asked) != 0 {
			t.Errorf("%s: contract asked %d times before the credentials passed, want 0", name, len(contract.asked))
		}
	}
}

// unresolvableIssuer stands in for a DID resolver that can't find the issuer's keys, so no credential
// proof verifies.
type unresolvableIssuer struct{}

func (unresolvableIssuer) Resolve(context.Context, string) (VerificationMethodSet, error) {
	return VerificationMethodSet{}, errors.New("issuer did document not found")
}

// A declared envelope never reaches the hook, whatever its holder.
func TestContractHolder_NeverForADeclaredEnvelope(t *testing.T) {
	_, contract, _ := contractHolderCase(t)
	holder := "did:pkh:eip155:1:" + sessionContract
	pre := typedPREOptions(t, holder)
	signed := signSession(t, holder, pre, func(h HashResult) ([]byte, error) {
		return lddataintegrity.SessionPresentationTypedProofDigest(pre.Domain, pre.Challenge, holder)(h.ProofHash, h.DocHash)
	})
	opts := vpHappyOptsPRE(t, holder)
	opts.AcceptSessionPresentationTypedProof = true
	opts.ContractHolderSignature = contract
	if _, err := VerifyVP(signed, opts); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Fatalf("declared envelope with a contract holder: %v, want ErrVPSignerHolderMismatch", err)
	}
	if len(contract.asked) != 0 {
		t.Errorf("hook consulted %d times for a declared envelope, want 0", len(contract.asked))
	}
}

// The contract is offered v as 27 or 28, whichever v the proof carries: an ecrecover-based
// isValidSignature refuses a v of 0 or 1, though the verifier accepts the same signature with it.
func TestContractHolder_OfferedVAs27Or28(t *testing.T) {
	holder, contract, opts := contractHolderCase(t)
	signed := signSession(t, holder, sessionSignOptions(holder), sessionDigestOf(holder))
	want := jwsSignature(t, signed)[64]
	if want != 27 && want != 28 {
		t.Fatalf("SignVP wrote v = %d, want 27 or 28", want)
	}
	for _, v := range []byte{want, want - 27} {
		contract.sigs = nil
		res, err := VerifyVP(withRecoveryByte(t, signed, v), opts)
		if err != nil || !res.ContractHolder {
			t.Errorf("proof v = %d: %v, want a verified contract holder", v, err)
			continue
		}
		if len(contract.sigs) != 1 || contract.sigs[0][64] != want {
			t.Errorf("proof v = %d: contract offered %v, want one signature with v = %d", v, contract.sigs, want)
		}
	}
}

// withRecoveryByte returns the presentation with its JWS signature's v set to v.
func withRecoveryByte(t *testing.T, signed []byte, v byte) []byte {
	t.Helper()
	var env map[string]any
	if err := json.Unmarshal(signed, &env); err != nil {
		t.Fatal(err)
	}
	sig := jwsSignature(t, signed)
	sig[64] = v
	jws, err := lddataintegrity.BuildSecp256k1JWS(sig)
	if err != nil {
		t.Fatal(err)
	}
	env["proof"].(map[string]any)["jws"] = jws
	out, err := json.Marshal(env)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// contractHolderVector is one row of contract-holder-vectors.json.
type contractHolderVector struct {
	Name    string `json:"name"`
	Holder  string `json:"holder"`
	Asked   bool   `json:"asked"`
	Chain   string `json:"chain"`
	Refused string `json:"refused"`
}

// acceptAll is a contract verifier that accepts every signature and records what it was asked.
type acceptAll struct{ asked []string }

func (a *acceptAll) VerifyContractSignature(_ context.Context, chain, contract string, _ [32]byte, _ []byte) (bool, error) {
	a.asked = append(a.asked, chain+" "+contract)
	return true, nil
}

// A contract verifier is asked only about a did:pkh:eip155:<chain id>:0x<address> holder, the
// chain id a decimal with no leading zero. Any other holder, an eip155 account written another way
// or an account on another chain, gets exactly the error it gets with no contract verifier, and the
// verifier, which would accept anything, is never asked. The rows are shared with the TypeScript
// suite.
func TestContractHolder_AskedOnlyAboutAnEip155ContractHolder(t *testing.T) {
	var table struct {
		Rows []contractHolderVector `json:"rows"`
	}
	if err := json.Unmarshal(readFixture(t, "contract-holder-vectors.json"), &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Rows) == 0 {
		t.Fatal("contract-holder-vectors.json has no rows")
	}
	refusals := map[string]error{
		"signer_holder_mismatch": ErrVPSignerHolderMismatch,
		"unsupported_namespace":  ErrUnsupportedProofType,
	}
	for _, row := range table.Rows {
		t.Run(row.Name, func(t *testing.T) {
			signed := signSession(t, row.Holder, sessionSignOptions(row.Holder), sessionDigestOf(row.Holder))
			contract := &acceptAll{}
			opts := sessionVerifyOptions(t, row.Holder)
			opts.ContractHolderSignature = contract
			res, err := VerifyVP(signed, opts)
			if row.Asked {
				_, contractAddress, _ := strings.Cut(strings.TrimPrefix(row.Holder, "did:pkh:"+row.Chain), ":")
				if err != nil || !res.ContractHolder {
					t.Fatalf("%v, want a verified contract holder", err)
				}
				if want := []string{row.Chain + " " + contractAddress}; !slices.Equal(contract.asked, want) {
					t.Fatalf("asked %v, want %v", contract.asked, want)
				}
				return
			}
			want, ok := refusals[row.Refused]
			if !ok {
				t.Fatalf("unknown refusal %q", row.Refused)
			}
			if !errors.Is(err, want) {
				t.Errorf("%v, want %v", err, want)
			}
			_, without := VerifyVP(signed, sessionVerifyOptions(t, row.Holder))
			if err == nil || without == nil || err.Error() != without.Error() {
				t.Errorf("with a contract verifier: %v; without one: %v; want the same refusal", err, without)
			}
			if len(contract.asked) != 0 {
				t.Errorf("contract verifier asked %v, want never", contract.asked)
			}
		})
	}
}
