package paymentgateway

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// The typed data in message_prehash lists, in types.EIP712Domain, the domain members its hash
// covers; the domain object may carry other members as empty strings. Signing libraries read
// that shape differently: one refuses EIP712Domain in types and the empty members, another
// derives a different domain type when EIP712Domain is missing. So the description gives one
// rule that holds for any library (hash a copy that keeps the declared members, check that hash
// is `message`, and only then sign), and must not tell every reader to drop EIP712Domain.
func TestPreparePaymentResponse_SaysHowToCheckAndSignTheTypedData(t *testing.T) {
	desc := mustSchema(t, loadSpecSchemas(t), "PreparePaymentResponse").Description
	text := strings.Join(strings.Fields(desc), " ")
	checkSigningRule(t, "PreparePaymentResponse", text)
}

// The operation and next_steps send the reader to text the reference shows: the response
// description, not the hidden text beside payment_request's $ref.
func TestPreparePayment_PointsAtTheSigningRule(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]struct {
			Description string `yaml:"description"`
		} `yaml:"paths"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	op := strings.Join(strings.Fields(doc.Paths["/v1/payments/prepare"]["post"].Description), " ")
	if !strings.Contains(op, "`PreparePaymentResponse`") {
		t.Errorf("the prepare operation does not point at PreparePaymentResponse for how to check and sign: %q", op)
	}
	if strings.Contains(op, "ready for signing") {
		t.Errorf("the prepare operation still calls the typed data ready for signing: %q", op)
	}
	// The operation leaves room for source chains that are not EVM, so the typed data it promises
	// is scoped to an EVM source.
	for _, sentence := range splitSentences(op) {
		if strings.Contains(sentence, "EIP-712") && !strings.Contains(sentence, "EVM") {
			t.Errorf("the prepare operation promises EIP-712 typed data without scoping it to an EVM source: %q", sentence)
		}
	}
	steps := mustSchema(t, loadSpecSchemas(t), "PreparePaymentResponse").Properties["next_steps"].Description
	if strings.Contains(steps, "as `payment_request` describes") {
		t.Errorf("next_steps defers to text beside payment_request's $ref: %q", steps)
	}
}

func checkSigningRule(t *testing.T, where, text string) {
	t.Helper()
	for _, part := range []string{
		"`types.EIP712Domain`",
		"`message` is its EIP-712 hash",
		"if one is not, do not sign",
		"each entry's `message_prehash` and `message` exactly as returned",
	} {
		if !strings.Contains(text, part) {
			t.Errorf("%s does not say %q", where, part)
		}
	}
	// SenderAuthMessageScheme lists schemes that are not EVM, so the typed-data rule is keyed to
	// the scheme the response carries, not to what today's gateways happen to prepare.
	var saysTypedData bool
	for _, sentence := range splitSentences(text) {
		if strings.Contains(sentence, "is EIP-712 typed data") {
			saysTypedData = true
			if !strings.Contains(sentence, "`EVM_PERMIT2`") {
				t.Errorf("%s says `message_prehash` is EIP-712 typed data without scoping it to `EVM_PERMIT2`: %q", where, sentence)
			}
		}
	}
	if !saysTypedData {
		t.Errorf("%s does not say when `message_prehash` is EIP-712 typed data", where)
	}
	// Typed data that names another chain or spender hashes to its own `message` just as well, so
	// the hash check alone protects nothing. The text names each field and what to compare it
	// with, from GET /v1/defaults and the caller's own request, not from this same response.
	for _, part := range []string{
		"not against the copies in `payment_request`",
		"`domain.name` is `Permit2`",
		"`domain.chainId`",
		"`domain.verifyingContract` is `permit2_contract`",
		"`message.permitted`",
		"`message.spender` is `escrow_contract`",
		"`message.deadline` is `fulfillment_deadline` in whole Unix seconds",
		"`message.witness.reserver` is `quote_selector`",
		"`message.witness.releaser` is `fulfillment_verifier.account`",
		"`message.witness.destination`",
		"`message.witness.depositRequestHash`",
		"`deposit_request_hash_versions`",
		"in any letter case",
		"proves only that `message` is the hash of this typed data",
	} {
		if !strings.Contains(text, part) {
			t.Errorf("%s does not name the check %q", where, part)
		}
	}
	// request_hash allows adding the request's proof and an identity presentation, so "only the
	// signature" is about each signed-message entry, not the whole request.
	for _, sentence := range splitSentences(text) {
		if strings.Contains(sentence, "only `signature` filled in") || strings.Contains(sentence, "only its `signature` filled in") {
			if !strings.Contains(sentence, "each entry's") {
				t.Errorf("%s says only the signature may be filled in without scoping it to each entry: %q", where, sentence)
			}
		}
	}
	// The copy the hash is computed over is what the digest check needs too, so it is described
	// before either way of signing, not only under signing the typed data.
	keep, sign := strings.Index(text, "keeps only the `domain` members"), strings.Index(text, "Then sign `message`")
	if keep < 0 || sign < 0 || keep > sign {
		t.Errorf("%s does not describe the copy to hash (at %d) before saying to sign (at %d)", where, keep, sign)
	}
	// Leaving EIP712Domain out is right only for a library that refuses it.
	for _, sentence := range splitSentences(text) {
		if strings.Contains(sentence, "`EIP712Domain` left out") && !strings.Contains(sentence, "refuses `EIP712Domain`") {
			t.Errorf("%s tells readers to leave EIP712Domain out without scoping it to a library that refuses it: %q", where, sentence)
		}
	}
	// A wallet's eth_signTypedData_v4 hashes the domain from types.EIP712Domain, so given the copy
	// without it, it signs a different digest. Its own typed-data recovery still returns the
	// signer, so only recovering from `message` catches that.
	var namesWalletForm bool
	for _, sentence := range splitSentences(text) {
		if strings.Contains(sentence, "`eth_signTypedData_v4`") && strings.Contains(sentence, "`EIP712Domain` kept") {
			namesWalletForm = true
		}
	}
	if !namesWalletForm {
		t.Errorf("%s does not say a wallet's eth_signTypedData_v4 needs the copy with EIP712Domain kept in types", where)
	}
	if !strings.Contains(text, "recover from `message`, not from the typed data") {
		t.Errorf("%s does not say to recover the signer from `message` rather than from the typed data", where)
	}
	// A signer with a random nonce (a cloud KMS key, an MPC custodian) gives a different, equally
	// valid signature over the same digest, so the text promises the digest, not the bytes.
	if !strings.Contains(text, "a signature over the same digest") || strings.Contains(text, "gives it the same signature") {
		t.Errorf("%s does not say signing the typed data gives a signature over the same digest", where)
	}
	// Permit2 recovers with ecrecover only when the signer has no code; otherwise it calls
	// isValidSignature, which an EIP-7702 delegate may refuse for a bare signature. So the
	// recover check proves the signature only for an account with no code on the source chain.
	for _, sentence := range splitSentences(text) {
		if strings.Contains(sentence, "recovered from `message`") && !strings.Contains(sentence, "no code") {
			t.Errorf("%s offers the recover check without scoping it to an account with no code: %q", where, sentence)
		}
	}
	// An EOA has no code either, so "no code there yet cannot sign" would contradict that scope.
	if strings.Contains(text, "An account with no code there yet cannot sign") {
		t.Errorf("%s says an account with no code cannot sign, which an EOA can", where)
	}
}

// How to check and sign a prepared request has to be where readers of the API reference see it.
// OpenAPI 3.0.3 ignores a description written beside a $ref, and the reference UI shows only the
// referenced schema's own text there, so the instructions live on PreparePaymentResponse itself.
func TestPreparePaymentResponse_PaymentRequestHasNoTextBesideItsRef(t *testing.T) {
	pr := mustSchema(t, loadSpecSchemas(t), "PreparePaymentResponse").Properties["payment_request"]
	if pr.Ref != "#/components/schemas/PaymentRequest" {
		t.Fatalf("PreparePaymentResponse.payment_request is %q, want a $ref to PaymentRequest", pr.Ref)
	}
	if pr.Description != "" {
		t.Errorf("PreparePaymentResponse.payment_request has text beside its $ref, which OpenAPI 3.0.3 ignores: %q", pr.Description)
	}
}
