package atumerror

import "testing"

// A refusal answers with its catalog entry's public message and nothing else, so for a
// request the caller has to fix, the message is the only place that says what to change.
// These entries are the refusals a payment or quote request preparation request can get. Each row pins
// the whole answer: a change to any of it changes what a caller reads.
//
// Several codes are shared with other endpoints and services. A row for a shared code
// lists, in its comment, the refusals its message has to stay true for.
func TestPrepareRefusalEntries(t *testing.T) {
	reusable := true
	cases := []struct {
		key      string
		code     string
		status   int
		class    RetryClassification
		reusable *bool
		message  string
	}{
		{
			key: "INVALID_DEADLINE_SECONDS", code: "INVALID_DEADLINE_SECONDS", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "quote_deadline_seconds and fulfillment_deadline_seconds must be whole numbers of seconds from 1 to 2592000 (30 days).",
		},
		// Prepare only: both amount forms, neither, or half the pair.
		{
			key: "AMOUNT_FIELDS_CONFLICT", code: "AMOUNT_FIELDS_CONFLICT", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "Send either amount alone, or max_source_amount and fulfillment_amount together: not both forms, not neither, and not only one of the pair.",
		},
		// Prepare only: amount alone across two different tokens, which would assume a 1:1 price.
		// A well-formed request whose fix is the other form, so not AMOUNT_FIELDS_CONFLICT.
		{
			key: "AMOUNT_NEEDS_SAME_TOKEN", code: "AMOUNT_NEEDS_SAME_TOKEN", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "amount alone is accepted only when the source and destination are the same token, because it sets both to the same number. For two different tokens, send max_source_amount and fulfillment_amount instead.",
		},
		// Prepare only: its three amount fields are decimals of whole tokens, unlike
		// /v1/payments' fulfillment_amount. Empty, negative, zero, not a number, or more
		// decimal places than the token has (amount is converted into both tokens).
		{
			key: "INVALID_AMOUNT_DECIMAL", code: "INVALID_AMOUNT_DECIMAL", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "amount, max_source_amount and fulfillment_amount must be positive decimal numbers of whole tokens, such as 12.5, with no more decimal places than their token has. amount is converted into both tokens, so it must fit the decimal places of each.",
		},
		// Prepare only: a well-formed amount or fulfillment_amount that, converted to the
		// destination token's base units, is past 10^30, or past 64 bits on a Solana destination.
		// The fix is a smaller amount, not a different format, so it is not INVALID_AMOUNT_DECIMAL.
		{
			key: "INVALID_DELIVERED_AMOUNT", code: "INVALID_DELIVERED_AMOUNT", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "The amount to deliver is too large: amount, or fulfillment_amount, converted to the destination token's smallest unit must be at most 10^30, and fit in 64 bits for a Solana destination.",
		},
		// Prepare only: a max_source_amount that, converted to base units, does not fit the
		// uint256 Permit2 amount. Its format is INVALID_AMOUNT_DECIMAL's.
		{
			key: "INVALID_MAX_SOURCE_AMOUNT", code: "INVALID_MAX_SOURCE_AMOUNT", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "max_source_amount is too large: converted to the source token's smallest unit, it must be at most 2^256 - 1.",
		},
		// 501, the status the endpoint already answers for a chain it does not prepare for:
		// clients branch on it to fall back to building the request themselves. Payment
		// preparation only: the quote request preparation endpoint answers
		// PREPARE_QUOTE_REQUEST_UNAVAILABLE_FOR_CHAIN, whose fallback is a different endpoint.
		{
			key: "PREPARE_PAYMENT_UNAVAILABLE_FOR_CHAIN", code: "PREPARE_PAYMENT_UNAVAILABLE_FOR_CHAIN", status: 501,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "This gateway does not prepare requests for this source chain. Build and sign the PaymentRequest yourself and submit it to POST /v1/payments. If the chain ID in source_asset is wrong, GET /v1/defaults lists the chains this gateway serves.",
		},
		// 501, the status the quote request preparation endpoint already answers for a chain it
		// does not prepare for: the caller builds the quote request itself and posts it to
		// POST /v1/payments/quote-requests, not to POST /v1/payments.
		{
			key: "PREPARE_QUOTE_REQUEST_UNAVAILABLE_FOR_CHAIN", code: "PREPARE_QUOTE_REQUEST_UNAVAILABLE_FOR_CHAIN", status: 501,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "This gateway does not prepare quote requests for this source chain. Build the CreateQuoteRequest yourself and post it to POST /v1/payments/quote-requests. If the chain ID in source_asset is wrong, GET /v1/defaults lists the chains this gateway serves.",
		},
		// 501 from the presentation preparation endpoint, also for a direct deposit, which carries no
		// signature but may already be funded. The request it is sent is already signed or funded, so
		// unlike the two above the message must not send the caller back to build or sign the request
		// again: only the two proofs are left. The chain is one cause and not the only one, so neither
		// the code nor the message blames it alone.
		{
			key: "PREPARE_PRESENTATION_NOT_SUPPORTED", code: "PREPARE_PRESENTATION_NOT_SUPPORTED", status: 501,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "This gateway does not prepare presentations for this request. Keep the request as it is: build and sign its proof and its presentation yourself, add both, and submit it to POST /v1/payments.",
		},
		// Presentation preparation only: the holder is source.account, by default or by name, and that
		// account's own key did not sign sender_auth. The gateway cannot tell a contract account, a key
		// account and an EIP-7702 delegation apart, and each needs another fix, so the message gives all.
		{
			key: "SOURCE_ACCOUNT_NOT_SIGNER", code: "SOURCE_ACCOUNT_NOT_SIGNER", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "The holder is source.account, but that account's own key did not sign sender_auth. If it is a smart contract account, set holder_account to the account whose key will sign the proofs. If it has no code, sign sender_auth again with its key. If it has an EIP-7702 delegation that takes another signature format, keep the request as it is, and build and sign its proof and its presentation yourself.",
		},
		// Presentation preparation only: a well-formed credential that would be refused with the
		// presentation. Nothing is wrong with its format, so not MALFORMED_REQUEST_BODY.
		{
			key: "CREDENTIAL_NOT_USABLE", code: "CREDENTIAL_NOT_USABLE", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "No credential in verifiable_credentials has every type this gateway requires, or one of a required type is about another account than the holder, is not valid now, or is also a SenderComplianceCredential, which cannot be combined with another type. Leave out each refused credential, even beside a good one, and send one of the required type without these problems. If the key of the account it is about can sign, you can name that account as holder_account instead, where this gateway accepts one.",
		},
		// Prepare refusals whose entries this change keeps as they are.
		{
			key: "PAYLOAD_TOO_LARGE", code: "PAYLOAD_TOO_LARGE", status: 413,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "The request body is too large.",
		},
		{
			key: "INVALID_DESTINATION_ACCOUNT", code: "INVALID_DESTINATION_ACCOUNT", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "A destination account is not a payable address on its destination chain. It must parse for that chain, carry a valid EIP-55 checksum when mixed-case, have no surrounding whitespace, and not be the zero address.",
		},
		// veri-fill, which prepare reads the originator's account from, did not answer.
		{
			key: "FULFILLMENT_VERIFIER_UNAVAILABLE", code: "SERVICE_BUSY", status: 503,
			class: RetryAfterDelay, reusable: nil,
			message: "The service is temporarily busy.",
		},
		// Not a prepare refusal: INVALID_AMOUNT_DECIMAL above is one key away from it, and a
		// second "INVALID_AMOUNT" would replace this entry for every producer that returns it.
		{
			key: "INVALID_AMOUNT", code: "INVALID_REQUEST", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "An amount in this request is not valid. It must be a positive integer expressed in the chain's smallest unit.",
		},
		// Shared: a form body that cannot be read (POST /v1/auth/token), a JSON body that does
		// not parse or does not match the schema (pattern, enum, required members), a rule the
		// strict request reader refuses, a missing award member, and a body that cannot be
		// canonicalized. So the message names no format and keeps rules and required members.
		{
			key: "MALFORMED_REQUEST_BODY", code: "MALFORMED_REQUEST_BODY", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "The request body could not be read or does not match this endpoint's schema. Check its format, member names (including case), required members, and value types and rules.",
		},
		// Shared: payments, quote requests, awards, originator deposits and prepare all apply the
		// same character set and the 128-character cap of the PaymentRequest rules.
		{
			key: "INVALID_REQUEST_ID", code: "INVALID_REQUEST_ID", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "request_id must be 1 to 128 characters, each a letter, digit, underscore, hyphen or dot.",
		},
		// Shared: an identifier that is not CAIP-19 or whose chain does not parse (payments,
		// quotes, prepare), a token reference that is not an address (prepare), and a Solana
		// mint the wallet service cannot read.
		{
			key: "INVALID_SOURCE_ASSET", code: "INVALID_SOURCE_ASSET", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "The source asset is not a valid asset identifier. Use a CAIP-19 asset ID from the Supported assets page in the docs.",
		},
		// Shared: a source chain the deployment does not serve (payments, prepare). A chain
		// prepare does not build for gets PREPARE_PAYMENT_UNAVAILABLE_FOR_CHAIN instead.
		{
			key: "UNSUPPORTED_SOURCE_CHAIN", code: "UNSUPPORTED_SOURCE_CHAIN", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "The source chain is not supported in this environment. GET /v1/defaults lists the chains this gateway serves.",
		},
		// Shared: a well-formed token the registry does not list for its chain (payments, prepare).
		{
			key: "UNSUPPORTED_SOURCE_ASSET", code: "UNSUPPORTED_SOURCE_ASSET", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "The source token is not supported on its chain. See the Supported assets page in the docs.",
		},
		// Shared: a missing, empty or whitespace-padded account (payments, quotes, prepare), an
		// account that is not an address on the source chain or fails its EIP-55 checksum, and
		// an EVM account without a lowercase 0x prefix (prepare).
		{
			key: "INVALID_SOURCE_ACCOUNT", code: "INVALID_SOURCE_ACCOUNT", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "The source account is missing or is not a valid address on the source chain. Send it without surrounding whitespace; write an EVM address with a lowercase 0x prefix and, if it is mixed-case, a valid EIP-55 checksum.",
		},
		// Shared: a destination identifier that is not CAIP-19 or whose chain does not parse
		// (payments, quotes, counterparty authorization, prepare).
		{
			key: "INVALID_DESTINATION_ASSET", code: "INVALID_DESTINATION_ASSET", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "A destination asset is not a valid asset identifier. Use a CAIP-19 asset ID from the Supported assets page in the docs.",
		},
		// Shared: a destination chain the deployment does not serve (payments, prepare).
		{
			key: "UNSUPPORTED_DESTINATION_CHAIN", code: "UNSUPPORTED_DESTINATION_CHAIN", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "A destination chain is not supported in this environment. GET /v1/defaults lists the chains this gateway serves.",
		},
		// Shared: a well-formed token the registry does not list for its chain (payments,
		// counterparty authorization, prepare). Only that: the fix is to pick a listed token.
		{
			key: "UNSUPPORTED_DESTINATION_ASSET", code: "UNSUPPORTED_DESTINATION_ASSET", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "A destination token is not supported on its chain. See the Supported assets page in the docs.",
		},
		// The originator-fulfill rule of the PaymentRequest bindings
		// (ErrUnsupportedOriginatorDestination): a listed token can still fail it, and the fix is
		// a different token or a different executor, so it does not share
		// UNSUPPORTED_DESTINATION_ASSET.
		{
			key: "UNSUPPORTED_ORIGINATOR_FULFILL_DESTINATION", code: "UNSUPPORTED_ORIGINATOR_FULFILL_DESTINATION", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "executor gives the fulfill leg to the originator, so every destination token must implement EIP-3009 transferWithAuthorization, and this one does not. Choose a destination token that does, or leave fulfill to the settler.",
		},
		// Shared by payments and quote requests, whose fulfillment_amount is in base units:
		// digits only, above zero, at most 10^30, within 64 bits on a Solana destination. Prepare
		// takes whole tokens in the same field, so its refusals use INVALID_AMOUNT_DECIMAL and
		// INVALID_DELIVERED_AMOUNT.
		{
			key: "INVALID_FULFILLMENT_AMOUNT", code: "INVALID_FULFILLMENT_AMOUNT", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "fulfillment_amount must be a positive whole number in the destination token's smallest unit, at most 10^30, and must fit in 64 bits for a Solana destination.",
		},
		// Shared: payments and quote requests compare the two timestamps, prepare the two
		// *_deadline_seconds offsets, so the message names both pairs of fields.
		{
			key: "FULFILLMENT_DEADLINE_ORDER", code: "FULFILLMENT_DEADLINE_ORDER", status: 400,
			class: NotRetryableFixRequest, reusable: &reusable,
			message: "fulfillment_deadline must be later than quote_deadline. When preparing a payment, fulfillment_deadline_seconds must be greater than quote_deadline_seconds.",
		},
	}
	for _, tc := range cases {
		e, ok := catalog.Entries[tc.key]
		if !ok {
			t.Errorf("%s: no catalog entry, so the refusal falls back to INTERNAL_ERROR/500", tc.key)
			continue
		}
		if e.PublicCode != tc.code {
			t.Errorf("%s: public_code %q, want %q", tc.key, e.PublicCode, tc.code)
		}
		if e.HTTPStatus != tc.status {
			t.Errorf("%s: HTTP %d, want %d", tc.key, e.HTTPStatus, tc.status)
		}
		if e.RetryClassification != tc.class {
			t.Errorf("%s: retry_classification %q, want %q", tc.key, e.RetryClassification, tc.class)
		}
		switch {
		case tc.reusable == nil && e.RequestIdReusable != nil:
			t.Errorf("%s: request_id_reusable is %v, want it absent", tc.key, *e.RequestIdReusable)
		case tc.reusable != nil && (e.RequestIdReusable == nil || *e.RequestIdReusable != *tc.reusable):
			t.Errorf("%s: request_id_reusable is %v, want %v", tc.key, e.RequestIdReusable, *tc.reusable)
		}
		if e.PublicMessage != tc.message {
			t.Errorf("%s: public_message\n   got  %q\n   want %q", tc.key, e.PublicMessage, tc.message)
		}
	}
}
