package ldverification

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	lddataintegrity "github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// prepareFixture is a holder's signer and what it presents in a PaymentRequestEnvelope: two
// credentials, so a split that dropped or reordered one would not go unnoticed.
func prepareFixture(t *testing.T) (lddataintegrity.Secp256k1Signer, []json.RawMessage, SignVPOptions) {
	t.Helper()
	priv, err := crypto.HexToECDSA("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
	if err != nil {
		t.Fatal(err)
	}
	signer, err := lddataintegrity.NewECDSASigner(priv)
	if err != nil {
		t.Fatal(err)
	}
	holder := "did:pkh:eip155:1:" + strings.ToLower(crypto.PubkeyToAddress(priv.PublicKey).Hex())
	first := typedPRECredentials(t, holder)[0]
	// Its proof differs too: canonicalization refuses two identical proof nodes.
	second := json.RawMessage(strings.NewReplacer(
		"urn:uuid:5b5d7e0e", "urn:uuid:6c6e8f1f", `"created":"2026-01-01`, `"created":"2026-01-02`,
	).Replace(string(first)))
	opts := typedPREOptions(t, holder)
	opts.Created = time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC)
	return signer, []json.RawMessage{first, second}, opts
}

func TestPrepareVP_AssemblesWhatSignVPProduces(t *testing.T) {
	signer, vcs, opts := prepareFixture(t)
	want, err := SignVPWithSigner(vcs, signer, opts)
	if err != nil {
		t.Fatal(err)
	}

	prepared, err := PrepareVP(vcs, opts)
	if err != nil {
		t.Fatalf("PrepareVP: %v", err)
	}
	sig, err := signer.SignDigest(prepared.SigningInput())
	if err != nil {
		t.Fatal(err)
	}
	got, err := prepared.Assemble(sig)
	if err != nil {
		t.Fatalf("Assemble: %v", err)
	}
	if string(got) != string(want) {
		t.Fatalf("assembled envelope differs from SignVP's\n got=%s\nwant=%s", got, want)
	}
}

// A caller without this package finishes the envelope from the documented proof.jws form alone:
// the header below, "..", and the unpadded base64url of r || s || v with v 27 or 28. The literal
// header is the point, so it isn't taken from BuildSecp256k1JWS.
func TestPreparedVP_UnsignedEnvelopeIsFinishedByAddingTheJWS(t *testing.T) {
	signer, vcs, opts := prepareFixture(t)
	prepared, err := PrepareVP(vcs, opts)
	if err != nil {
		t.Fatal(err)
	}
	sig, err := signer.SignDigest(prepared.SigningInput())
	if err != nil {
		t.Fatal(err)
	}
	want, err := prepared.Assemble(sig)
	if err != nil {
		t.Fatal(err)
	}

	unsigned, err := prepared.UnsignedEnvelope()
	if err != nil {
		t.Fatalf("UnsignedEnvelope: %v", err)
	}
	var envelope map[string]any
	if err := json.Unmarshal(unsigned, &envelope); err != nil {
		t.Fatal(err)
	}
	proof := envelope["proof"].(map[string]any)
	if _, has := proof["jws"]; has {
		t.Fatalf("the unsigned envelope carries a jws: %s", unsigned)
	}
	sig[64] += 27
	proof["jws"] = "eyJhbGciOiJFUzI1NkstUiIsImI2NCI6ZmFsc2UsImNyaXQiOlsiYjY0Il19.." + base64.RawURLEncoding.EncodeToString(sig)
	got, err := json.Marshal(envelope)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(want) {
		t.Fatalf("the envelope finished by hand differs from Assemble's\n got=%s\nwant=%s", got, want)
	}
}

func TestPreparedVP_AssembleRefusesAMalformedSignature(t *testing.T) {
	_, vcs, opts := prepareFixture(t)
	prepared, err := PrepareVP(vcs, opts)
	if err != nil {
		t.Fatal(err)
	}
	if out, err := prepared.Assemble(make([]byte, 64)); !errors.Is(err, lddataintegrity.ErrMalformedProof) {
		t.Fatalf("got %s, %v; want ErrMalformedProof", out, err)
	}
}

// SignVP is built on PrepareVP, so comparing the two can't show that both lost something. This
// compares with the inputs, and with the verifier.
func TestPrepareVP_PresentsItsInputsAndVerifiesForTheHolder(t *testing.T) {
	signer, vcs, opts := prepareFixture(t)
	prepared, err := PrepareVP(vcs, opts)
	if err != nil {
		t.Fatal(err)
	}
	sig, err := signer.SignDigest(prepared.SigningInput())
	if err != nil {
		t.Fatal(err)
	}
	signed, err := prepared.Assemble(sig)
	if err != nil {
		t.Fatal(err)
	}

	var envelope struct {
		VerifiableCredential []json.RawMessage `json:"verifiableCredential"`
	}
	if err := json.Unmarshal(signed, &envelope); err != nil {
		t.Fatal(err)
	}
	if len(envelope.VerifiableCredential) != len(vcs) {
		t.Fatalf("presents %d credentials, want %d", len(envelope.VerifiableCredential), len(vcs))
	}
	for i := range vcs {
		if !jsonEqual(t, envelope.VerifiableCredential[i], vcs[i]) {
			t.Fatalf("credential %d is %s, want %s", i, envelope.VerifiableCredential[i], vcs[i])
		}
	}

	res, err := VerifyVP(signed, vpHappyOptsPRE(t, opts.Holder))
	if err != nil {
		t.Fatalf("VerifyVP: %v", err)
	}
	if !strings.HasSuffix(opts.Holder, strings.ToLower(res.SignerAddress.Hex())) {
		t.Fatalf("recovered %s, want %s", res.SignerAddress.Hex(), opts.Holder)
	}
}

// strangerSignature signs digest with a key that is not the fixture's.
func strangerSignature(t *testing.T, digest []byte) []byte {
	t.Helper()
	priv, err := crypto.HexToECDSA(strings.Repeat("42", 32))
	if err != nil {
		t.Fatal(err)
	}
	sig, err := crypto.Sign(digest, priv)
	if err != nil {
		t.Fatal(err)
	}
	return sig
}

func TestPreparedVP_AssembleRefusesASignatureTheHolderDidNotMakeOverSigningInput(t *testing.T) {
	signer, vcs, opts := prepareFixture(t)
	prepared, err := PrepareVP(vcs, opts)
	if err != nil {
		t.Fatal(err)
	}
	digest := prepared.SigningInput()
	prefixed, err := signer.SignDigest(crypto.Keccak256([]byte("\x19Ethereum Signed Message:\n32"), digest))
	if err != nil {
		t.Fatal(err)
	}
	for name, sig := range map[string][]byte{
		"another key":        strangerSignature(t, digest),
		"a prefixed message": prefixed,
	} {
		if out, err := prepared.Assemble(sig); !errors.Is(err, ErrVPSignerHolderMismatch) {
			t.Errorf("%s: got %s, %v; want ErrVPSignerHolderMismatch", name, out, err)
		}
	}
}

func TestPreparedVP_AssembleChecksATronHolder(t *testing.T) {
	signer, vcs, opts := prepareFixture(t)
	evm := opts.Holder[strings.LastIndex(opts.Holder, ":")+1:]
	opts.Holder = "did:pkh:tron:0x2b6653dc:" + evmHashToTronBase58(common.HexToAddress(evm))
	opts.VerificationMethod = opts.Holder + "#blockchainAccountId"
	prepared, err := PrepareVP(vcs, opts)
	if err != nil {
		t.Fatal(err)
	}
	sig, err := signer.SignDigest(prepared.SigningInput())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := prepared.Assemble(sig); err != nil {
		t.Errorf("the holder's signature: %v", err)
	}
	if _, err := prepared.Assemble(strangerSignature(t, prepared.SigningInput())); !errors.Is(err, ErrVPSignerHolderMismatch) {
		t.Errorf("another key: %v, want ErrVPSignerHolderMismatch", err)
	}
}

// Whoever waits for a remote signature may try to store the prepared value. Without an error it
// would store {} and find out when the signature arrives.
func TestPreparedVP_RefusesToBeMarshaled(t *testing.T) {
	_, vcs, opts := prepareFixture(t)
	prepared, err := PrepareVP(vcs, opts)
	if err != nil {
		t.Fatal(err)
	}
	for name, v := range map[string]any{"pointer": prepared, "value": *prepared} {
		if out, err := json.Marshal(v); err == nil || !strings.Contains(err.Error(), "UnsignedEnvelope") {
			t.Errorf("%s: got %s, %v; want an error naming what to store", name, out, err)
		}
	}
}

func TestPreparedVP_ZeroValueReturnsErrors(t *testing.T) {
	var zero PreparedVP
	if out, err := zero.Assemble(strangerSignature(t, make([]byte, 32))); !errors.Is(err, errNotPrepared) {
		t.Errorf("Assemble: got %s, %v; want errNotPrepared", out, err)
	}
	if out, err := zero.UnsignedEnvelope(); !errors.Is(err, errNotPrepared) {
		t.Errorf("UnsignedEnvelope: got %s, %v; want errNotPrepared", out, err)
	}
}
