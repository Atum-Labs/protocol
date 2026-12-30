// Package jweprofile validates the pinned JWE compact profile for encrypted settler
// fulfillment authorizations (buyer authorization protection).
package jweprofile

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
)

const (
	algECDHESA256KW = "ECDH-ES+A256KW"
	encA256GCM      = "A256GCM"
)

var requiredAtumHeaders = []string{"atum_payment_id", "atum_quote_hash", "atum_authorization_digest"}

// ValidateEncryptedSignatureProfile checks that jwe is JWE compact serialization using the
// pinned algorithms and carries the Atum private header parameters.
func ValidateEncryptedSignatureProfile(jwe string) error {
	if strings.TrimSpace(jwe) == "" {
		return fmt.Errorf("encrypted signature is empty")
	}
	parts := strings.Split(jwe, ".")
	if len(parts) != 5 {
		return fmt.Errorf("JWE compact serialization must have five segments, got %d", len(parts))
	}
	for i, part := range parts {
		if part == "" {
			return fmt.Errorf("JWE segment %d is empty", i)
		}
		if _, err := base64.RawURLEncoding.DecodeString(part); err != nil {
			return fmt.Errorf("JWE segment %d is not valid base64url: %w", i, err)
		}
	}
	protectedJSON, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return fmt.Errorf("JWE protected header: %w", err)
	}
	var header map[string]json.RawMessage
	if err := json.Unmarshal(protectedJSON, &header); err != nil {
		return fmt.Errorf("JWE protected header is not JSON: %w", err)
	}
	alg, err := headerString(header, "alg")
	if err != nil {
		return err
	}
	if alg != algECDHESA256KW {
		return fmt.Errorf("JWE alg must be %q, got %q", algECDHESA256KW, alg)
	}
	enc, err := headerString(header, "enc")
	if err != nil {
		return err
	}
	if enc != encA256GCM {
		return fmt.Errorf("JWE enc must be %q, got %q", encA256GCM, enc)
	}
	if err := validateEphemeralKey(header); err != nil {
		return err
	}
	if raw, ok := header["recipients"]; ok {
		var recipients []json.RawMessage
		if err := json.Unmarshal(raw, &recipients); err != nil {
			return fmt.Errorf("JWE recipients: %w", err)
		}
		if len(recipients) != 1 {
			return fmt.Errorf("JWE must have exactly one recipient, got %d", len(recipients))
		}
	}
	for _, name := range requiredAtumHeaders {
		value, err := headerString(header, name)
		if err != nil {
			return fmt.Errorf("JWE protected header missing %s: %w", name, err)
		}
		if value == "" {
			return fmt.Errorf("JWE protected header %s must be non-empty", name)
		}
	}
	return nil
}

func headerString(header map[string]json.RawMessage, key string) (string, error) {
	raw, ok := header[key]
	if !ok {
		return "", fmt.Errorf("missing %q", key)
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return "", fmt.Errorf("%q must be a string: %w", key, err)
	}
	return value, nil
}

func validateEphemeralKey(header map[string]json.RawMessage) error {
	raw, ok := header["epk"]
	if !ok {
		return fmt.Errorf("JWE protected header missing ephemeral public key (epk)")
	}
	var epk map[string]json.RawMessage
	if err := json.Unmarshal(raw, &epk); err != nil {
		return fmt.Errorf("JWE epk is not a JWK object: %w", err)
	}
	kty, err := headerString(epk, "kty")
	if err != nil {
		return fmt.Errorf("JWE epk: %w", err)
	}
	if kty != "OKP" {
		return fmt.Errorf("JWE epk kty must be OKP, got %q", kty)
	}
	crv, err := headerString(epk, "crv")
	if err != nil {
		return fmt.Errorf("JWE epk: %w", err)
	}
	if crv != "X25519" {
		return fmt.Errorf("JWE epk crv must be X25519, got %q", crv)
	}
	x, err := headerString(epk, "x")
	if err != nil {
		return fmt.Errorf("JWE epk: %w", err)
	}
	decoded, err := base64.RawURLEncoding.DecodeString(x)
	if err != nil {
		return fmt.Errorf("JWE epk x is not valid base64url: %w", err)
	}
	if len(decoded) != 32 {
		return fmt.Errorf("JWE epk x must decode to 32 bytes, got %d", len(decoded))
	}
	return nil
}