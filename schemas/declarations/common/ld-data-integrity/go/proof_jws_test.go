package lddataintegrity

import (
	"bytes"
	"errors"
	"testing"
)

// proofSignature is r || s || v with r and s filled in and the given v.
func proofSignature(v byte) []byte {
	return append(bytes.Repeat([]byte{0x11}, 64), v)
}

func TestSecp256k1ProofJWS_WritesTheSameRecoveryIDFromEitherForm(t *testing.T) {
	for _, tc := range []struct{ given, written byte }{{0, 27}, {1, 28}, {27, 27}, {28, 28}} {
		signature := proofSignature(tc.given)
		jws, err := Secp256k1ProofJWS(signature)
		if err != nil {
			t.Fatalf("v=%d: %v", tc.given, err)
		}
		_, got, err := ParseSecp256k1JWS(jws)
		if err != nil {
			t.Fatalf("v=%d: parse: %v", tc.given, err)
		}
		if !bytes.Equal(got, proofSignature(tc.written)) {
			t.Errorf("v=%d: the JWS carries %x, want v=%d", tc.given, got, tc.written)
		}
		if signature[64] != tc.given {
			t.Errorf("v=%d: the caller's signature was changed to v=%d", tc.given, signature[64])
		}
	}
}

func TestSecp256k1ProofJWS_RefusesWhatNoVerifierRecovers(t *testing.T) {
	for name, signature := range map[string][]byte{
		"empty": nil, "64 bytes": proofSignature(0)[:64], "66 bytes": append(proofSignature(0), 0),
		"v=2": proofSignature(2), "v=26": proofSignature(26), "v=29": proofSignature(29),
	} {
		if jws, err := Secp256k1ProofJWS(signature); !errors.Is(err, ErrMalformedProof) {
			t.Errorf("%s: got %q, %v; want ErrMalformedProof", name, jws, err)
		}
	}
}
