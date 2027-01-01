package lddataintegrity

import (
	"strings"
	"testing"
)

// A caller that signs elsewhere is given this prefix and appends the encoded signature, so it has to
// be what every JWS written here starts with, up to the signature.
func TestSecp256k1JWSPrefix_IsTheJWSWithoutItsSignature(t *testing.T) {
	jws, err := Secp256k1ProofJWS(proofSignature(27))
	if err != nil {
		t.Fatal(err)
	}
	prefix := Secp256k1JWSPrefix()
	encoded, ok := strings.CutPrefix(jws, prefix)
	if !ok || !strings.HasSuffix(prefix, "..") || strings.Contains(encoded, ".") {
		t.Errorf("prefix %q does not end where the signature of %q starts", prefix, jws)
	}
}
