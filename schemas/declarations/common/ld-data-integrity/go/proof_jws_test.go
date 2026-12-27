package lddataintegrity

import (
	"bytes"
	"errors"
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum/crypto"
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

// highSTwin is the other valid signature by the same key over the same digest: s negated, v flipped.
func highSTwin(signature []byte) []byte {
	twin := bytes.Clone(signature)
	new(big.Int).Sub(secp256k1N, new(big.Int).SetBytes(signature[32:64])).FillBytes(twin[32:64])
	twin[64] ^= 1
	return twin
}

// A cloud KMS or an HSM returns either twin, and the verifiers take only the low-s one.
func TestSecp256k1ProofJWS_WritesAHighSSignatureAsItsLowSTwin(t *testing.T) {
	priv, err := crypto.HexToECDSA("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
	if err != nil {
		t.Fatal(err)
	}
	seen := map[byte]bool{}
	for i := byte(0); i < 16; i++ {
		digest := crypto.Keccak256([]byte{i})
		low, err := crypto.Sign(digest, priv)
		if err != nil {
			t.Fatal(err)
		}
		seen[low[64]] = true
		want, err := Secp256k1ProofJWS(low)
		if err != nil {
			t.Fatal(err)
		}
		high := highSTwin(low)
		aligned := bytes.Clone(high)
		aligned[64] += 27
		for _, given := range [][]byte{high, aligned} {
			before := bytes.Clone(given)
			got, err := Secp256k1ProofJWS(given)
			if err != nil {
				t.Fatalf("v=%d: %v", given[64], err)
			}
			if got != want {
				t.Errorf("digest %d, v=%d: the high-s twin gives another JWS than the low-s signature", i, given[64])
			}
			if !bytes.Equal(given, before) {
				t.Errorf("v=%d: the caller's signature was changed", given[64])
			}
			_, signature, err := ParseSecp256k1JWS(got)
			if err != nil {
				t.Fatal(err)
			}
			if signer, err := RecoverSecp256k1Signer(digest, signature); err != nil || signer != crypto.PubkeyToAddress(priv.PublicKey) {
				t.Errorf("v=%d: recovered %s, %v", given[64], signer, err)
			}
		}
	}
	if !seen[0] || !seen[1] {
		t.Fatalf("the signatures cover recovery ids %v, want both", seen)
	}
}

func TestSecp256k1ProofJWS_BoundsRAndS(t *testing.T) {
	one := big.NewInt(1)
	signatureOf := func(r, s *big.Int) []byte {
		out := make([]byte, 65)
		r.FillBytes(out[:32])
		s.FillBytes(out[32:64])
		return out
	}
	aboveHalf := new(big.Int).Add(secp256k1HalfN, one)
	lastValid := new(big.Int).Sub(secp256k1N, one)
	for _, tc := range []struct {
		name     string
		r, s     *big.Int
		wantS    *big.Int
		wantWire byte
	}{
		{"s = N/2 is low", one, secp256k1HalfN, secp256k1HalfN, 27},
		{"s = N/2 + 1 is high", one, aboveHalf, secp256k1HalfN, 28},
		{"r and s = N - 1", lastValid, lastValid, one, 28},
	} {
		jws, err := Secp256k1ProofJWS(signatureOf(tc.r, tc.s))
		if err != nil {
			t.Errorf("%s: %v", tc.name, err)
			continue
		}
		_, got, err := ParseSecp256k1JWS(jws)
		if err != nil {
			t.Fatal(err)
		}
		want := signatureOf(tc.r, tc.wantS)
		want[64] = tc.wantWire
		if !bytes.Equal(got, want) {
			t.Errorf("%s: the JWS carries %x, want %x", tc.name, got, want)
		}
	}

	zero := new(big.Int)
	for name, signature := range map[string][]byte{
		"r = 0": signatureOf(zero, one), "s = 0": signatureOf(one, zero),
		"r = N": signatureOf(secp256k1N, one), "s = N": signatureOf(one, secp256k1N),
		"s above N": signatureOf(one, new(big.Int).Add(secp256k1N, one)),
	} {
		if jws, err := Secp256k1ProofJWS(signature); !errors.Is(err, ErrMalformedProof) {
			t.Errorf("%s: got %q, %v; want ErrMalformedProof", name, jws, err)
		}
	}
}
