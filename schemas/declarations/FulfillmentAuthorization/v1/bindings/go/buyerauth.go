package fulfillmentauthorization

import (
	"encoding/json"
	"fmt"
	"strings"

	generated "github.com/atum-labs/protocol/schemas/declarations/FulfillmentAuthorization/v1/bindings/go/generated"
	"github.com/atum-labs/protocol/schemas/declarations/FulfillmentAuthorization/v1/bindings/go/jweprofile"
	pr "github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go"
	paymentrequest "github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/generated"
)

// validateBuyerAuthorizationForm enforces how the settler's signature is carried: plaintext
// signature for settler fulfill, encrypted_signature for originator fulfill.
func validateBuyerAuthorizationForm(
	authorization generated.SignedMessage,
	rawMembers map[string]json.RawMessage,
	paymentRequest *paymentrequest.SchemaJson,
) error {
	originatorFulfill := pr.FulfillsAsOriginator(paymentRequest.Executor)
	encrypted := encryptedSignatureValue(authorization, rawMembers)
	hasPlaintext := signatureString(authorization.Signature) != ""

	if originatorFulfill {
		if encrypted == "" {
			return fmt.Errorf("fulfillment authorization: originator fulfill requires encrypted_signature")
		}
		if hasPlaintext {
			return fmt.Errorf("fulfillment authorization: originator fulfill must not carry plaintext signature")
		}
		return jweprofile.ValidateEncryptedSignatureProfile(encrypted)
	}
	if encrypted != "" {
		return fmt.Errorf("fulfillment authorization: encrypted_signature is only for originator fulfill")
	}
	if !hasPlaintext {
		return fmt.Errorf("fulfillment authorization: authorization requires signature")
	}
	return nil
}

func signatureString(signature *string) string {
	if signature == nil {
		return ""
	}
	return strings.TrimSpace(*signature)
}

func encryptedSignatureValue(authorization generated.SignedMessage, rawMembers map[string]json.RawMessage) string {
	if authorization.EncryptedSignature != nil && *authorization.EncryptedSignature != "" {
		return *authorization.EncryptedSignature
	}
	if raw, ok := rawMembers["encrypted_signature"]; ok {
		var value string
		if err := json.Unmarshal(raw, &value); err == nil {
			return value
		}
	}
	return ""
}