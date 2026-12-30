package jweprofile

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
)

// testJWE builds a minimal JWE compact string that satisfies ValidateEncryptedSignatureProfile.
func testJWE(t *testing.T, mutate func(map[string]any)) string {
	t.Helper()
	header := map[string]any{
		"alg": algECDHESA256KW,
		"enc": encA256GCM,
		"epk": map[string]any{
			"kty": "OKP",
			"crv": "X25519",
			"x":   base64.RawURLEncoding.EncodeToString(bytes32(1)),
		},
		"atum_payment_id":            "pay-test",
		"atum_quote_hash":            "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		"atum_authorization_digest":  "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
	}
	if mutate != nil {
		mutate(header)
	}
	raw, err := json.Marshal(header)
	if err != nil {
		t.Fatal(err)
	}
	parts := []string{
		base64.RawURLEncoding.EncodeToString(raw),
		base64.RawURLEncoding.EncodeToString([]byte{0x01, 0x02}),
		base64.RawURLEncoding.EncodeToString(bytes32(2)[:12]), // 12-byte IV for A256GCM
		base64.RawURLEncoding.EncodeToString([]byte{0x03}),
		base64.RawURLEncoding.EncodeToString(bytes32(3)[:16]),
	}
	return strings.Join(parts, ".")
}

func bytes32(seed byte) []byte {
	out := make([]byte, 32)
	for i := range out {
		out[i] = seed
	}
	return out
}

func TestValidateEncryptedSignatureProfile_AcceptsPinnedProfile(t *testing.T) {
	if err := ValidateEncryptedSignatureProfile(testJWE(t, nil)); err != nil {
		t.Fatal(err)
	}
}

func TestValidateEncryptedSignatureProfile_RejectsWrongAlg(t *testing.T) {
	jwe := testJWE(t, func(h map[string]any) { h["alg"] = "RSA-OAEP" })
	if err := ValidateEncryptedSignatureProfile(jwe); err == nil || !strings.Contains(err.Error(), "alg") {
		t.Fatalf("want alg refusal, got %v", err)
	}
}

func TestValidateEncryptedSignatureProfile_RejectsMultipleRecipients(t *testing.T) {
	jwe := testJWE(t, func(h map[string]any) {
		h["recipients"] = []map[string]any{{}, {}}
	})
	if err := ValidateEncryptedSignatureProfile(jwe); err == nil || !strings.Contains(err.Error(), "one recipient") {
		t.Fatalf("want recipient refusal, got %v", err)
	}
}