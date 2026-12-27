package lddataintegrity

import (
	"bytes"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// Shared session presentation vectors, computed with ethers v6 TypedDataEncoder (hashDomain, the
// struct encoder and hash) over the inputs below. The TS twin pins the same values.
const (
	vectorSessionDomain    = "did:web:auth.example"
	vectorSessionChallenge = "nonce-0001"
	vectorSessionHolder    = "did:pkh:eip155:1:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"

	vectorSessionDomainSeparator = "0x8cb2fa7ec3debe2c56ca0bb0e9db8cce7631d1aa51f52f865b0896c936862217"
	vectorSessionTypeHash        = "0x220409c3ba8a1a67f84f0a98974a76b87a9d7132cec1a4ccc4928e839cd03465"
	vectorSessionDigest          = "0x71c0ff1e7893f13b1e6c92a52dd4a919619847874c1bf5f1d8612cab620b3beb"
)

func vectorSessionHashes() ([32]byte, [32]byte) {
	var ph, dh [32]byte
	copy(ph[:], bytes.Repeat([]byte{0x11}, 32))
	copy(dh[:], bytes.Repeat([]byte{0x22}, 32))
	return ph, dh
}

func TestSessionPresentationDomain_SentinelDerivation(t *testing.T) {
	want := common.BytesToAddress(crypto.Keccak256([]byte("atum.session.v1"))[12:])
	if got := common.HexToAddress(SessionPresentationVerifyingContract); got != want {
		t.Fatalf("sentinel = %s, want %s", got.Hex(), want.Hex())
	}
	if SessionPresentationVerifyingContract != want.Hex() {
		t.Fatalf("sentinel constant %s is not the EIP-55 form %s", SessionPresentationVerifyingContract, want.Hex())
	}
}

func TestSessionPresentationDomain_Vectors(t *testing.T) {
	if got := "0x" + common.Bytes2Hex(SessionPresentationDomainSeparator()); got != vectorSessionDomainSeparator {
		t.Errorf("domain separator = %s, want %s", got, vectorSessionDomainSeparator)
	}
	if got := "0x" + common.Bytes2Hex(sessionPresentationTypeHash); got != vectorSessionTypeHash {
		t.Errorf("type hash = %s, want %s", got, vectorSessionTypeHash)
	}
	ph, dh := vectorSessionHashes()
	got := SessionPresentationTypedDigest(vectorSessionDomain, vectorSessionChallenge, vectorSessionHolder, ph, dh)
	if "0x"+common.Bytes2Hex(got[:]) != vectorSessionDigest {
		t.Errorf("digest = 0x%x, want %s", got, vectorSessionDigest)
	}
	// The TypedProofDigest form computes the same digest.
	viaForm, err := SessionPresentationTypedProofDigest(vectorSessionDomain, vectorSessionChallenge, vectorSessionHolder)(ph[:], dh[:])
	if err != nil || !bytes.Equal(viaForm, got[:]) {
		t.Errorf("TypedProofDigest form = %x, %v; want %x", viaForm, err, got)
	}
}

// Each plaintext field binds: changing any one of them changes the digest, so a policy that pins
// the domain or the holder pins what is signed.
func TestSessionPresentationDigest_EveryFieldBinds(t *testing.T) {
	ph, dh := vectorSessionHashes()
	base := SessionPresentationTypedDigest(vectorSessionDomain, vectorSessionChallenge, vectorSessionHolder, ph, dh)
	other := ph
	other[0] ^= 0xff
	for name, d := range map[string][32]byte{
		"domain":    SessionPresentationTypedDigest("did:web:auth.other", vectorSessionChallenge, vectorSessionHolder, ph, dh),
		"challenge": SessionPresentationTypedDigest(vectorSessionDomain, "nonce-0002", vectorSessionHolder, ph, dh),
		"holder":    SessionPresentationTypedDigest(vectorSessionDomain, vectorSessionChallenge, "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa", ph, dh),
		"proofHash": SessionPresentationTypedDigest(vectorSessionDomain, vectorSessionChallenge, vectorSessionHolder, other, dh),
		"docHash":   SessionPresentationTypedDigest(vectorSessionDomain, vectorSessionChallenge, vectorSessionHolder, ph, other),
	} {
		if d == base {
			t.Errorf("changing %s left the digest unchanged", name)
		}
	}
}

// The session form, the payment request forms, the settler form and the raw form are distinct
// digests of the same hashes, so a signature made for one never recovers its signer under another.
func TestSessionPresentationDigest_DistinctFromEveryOtherForm(t *testing.T) {
	ph, dh := vectorSessionHashes()
	session := SessionPresentationTypedDigest(vectorSessionDomain, vectorSessionChallenge, vectorSessionHolder, ph, dh)
	pr, _ := PaymentRequestProofTypedDigest(ph[:], dh[:])
	pre, _ := PaymentRequestEnvelopeProofTypedDigest(ph[:], dh[:])
	settler, _ := SettlerProofTypedDigest(ph[:], dh[:])
	raw := crypto.Keccak256(ph[:], dh[:])
	for name, other := range map[string][]byte{"PaymentRequestProof": pr, "PaymentRequestEnvelopeProof": pre, "SettlerProof": settler, "raw": raw} {
		if bytes.Equal(session[:], other) {
			t.Errorf("session digest equals the %s digest", name)
		}
	}
}

func TestSessionPresentationTypedProofDigest_RejectsBadLengths(t *testing.T) {
	form := SessionPresentationTypedProofDigest(vectorSessionDomain, vectorSessionChallenge, vectorSessionHolder)
	if _, err := form(make([]byte, 31), make([]byte, 32)); err == nil {
		t.Error("accepted a 31-byte proofHash")
	}
	if _, err := form(make([]byte, 32), make([]byte, 33)); err == nil {
		t.Error("accepted a 33-byte docHash")
	}
}

func TestRecoverSecp256k1ProofSignerForm_SaysWhichFormRecovered(t *testing.T) {
	priv, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	want := crypto.PubkeyToAddress(priv.PublicKey)
	matches := func(a common.Address) bool { return a == want }
	hr := proofHashResult()
	session := SessionPresentationTypedProofDigest(vectorSessionDomain, vectorSessionChallenge, vectorSessionHolder)
	sign := func(digest []byte) []byte {
		sig, err := crypto.Sign(digest, priv)
		if err != nil {
			t.Fatal(err)
		}
		return sig
	}
	sessionDigest, _ := session(hr.ProofHash, hr.DocHash)
	for _, tc := range []struct {
		name     string
		sig      []byte
		wantForm int
	}{
		{"raw", sign(hr.SigningInput), -1},
		{"session, listed second", sign(sessionDigest), 1},
	} {
		addr, form, err := RecoverSecp256k1ProofSignerForm(hr, tc.sig, matches, SettlerProofTypedDigest, session)
		if err != nil || addr != want || form != tc.wantForm {
			t.Errorf("%s: got %s form %d err %v; want %s form %d", tc.name, addr.Hex(), form, err, want.Hex(), tc.wantForm)
		}
	}
	// A session signature with the session form not listed recovers nobody that matches: the raw
	// signer comes back with form -1, as RecoverSecp256k1ProofSignerFrom returns it.
	if addr, form, err := RecoverSecp256k1ProofSignerForm(hr, sign(sessionDigest), matches, SettlerProofTypedDigest); err != nil || addr == want || form != -1 {
		t.Errorf("session signature without its form: got %s form %d err %v; want a non-matching raw signer, form -1", addr.Hex(), form, err)
	}
}
