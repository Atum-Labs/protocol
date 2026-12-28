package svm_escrow_encoding

import (
	"encoding/json"
	"fmt"
)

// EscrowReleaseParams contains the parameters needed to compute a release message hash.
type EscrowReleaseParams struct {
	// DepositHash is the 32-byte deposit hash returned by ComputeDepositHash.
	// This serves as the unique identifier for the payment.
	DepositHash [32]byte
}

// SolanaReleasePrehash represents the JSON structure of the message_prehash
// field for Solana escrow release operations.
//
// Example JSON:
//
//	{
//	  "deposit_hash": "0xeb7fa9a1815c8d3955626717d017ffd8c2d2d586fd1bd29d05ea7fe8968894de"
//	}
type SolanaReleasePrehash struct {
	// DepositHash is the hex-encoded 32-byte deposit hash (with 0x prefix).
	DepositHash string `json:"deposit_hash"`
}

// ToJSON serializes the prehash to JSON bytes.
func (p *SolanaReleasePrehash) ToJSON() ([]byte, error) {
	return json.Marshal(p)
}

// ComputeReleaseHash computes the release message hash under the frozen pre-quote-hash layout
// (signature_domain_version 1 and 2). The current program refuses it; use ComputeReleaseHashV2 for
// domain versions 3 to 5 and ComputeReleaseHashV3 from version 6.
//
// This hash must be signed by the releaser to authorize fund release.
//
// Hash formula (the program's layout at domain versions 1 and 2):
//
//	keccak256(
//	    "escrow" || version[1] || cluster_id[32] || program_id[32] ||
//	    "release" || deposit_hash[32]
//	)
func ComputeReleaseHash(params EscrowReleaseParams, domain EscrowDomain) ([32]byte, error) {
	var zero32 [32]byte
	if params.DepositHash == zero32 {
		return zero32, ErrZeroDepositHash
	}

	prefix, err := EscrowDomainPrefixBytes(domain)
	if err != nil {
		return zero32, err
	}

	parts := append(prefix,
		[]byte("release"),
		params.DepositHash[:],
	)

	return Keccak256(parts...), nil
}

// SolanaReleasePrehashV2 is the message_prehash for the V2 release operation, binding the
// offchain quote hash. Additive — the V1 SolanaReleasePrehash above is unchanged.
// quote_hash is appended LAST so a verifier can re-derive
// keccak256(... || "release" || deposit_hash || quote_hash).
type SolanaReleasePrehashV2 struct {
	// DepositHash is the hex-encoded 32-byte deposit hash (with 0x prefix).
	DepositHash string `json:"deposit_hash"`
	// QuoteHash is the hex-encoded 32-byte offchain quote hash (with 0x prefix).
	QuoteHash string `json:"quote_hash"`
}

// ToJSON serializes the V2 prehash to JSON bytes.
func (p *SolanaReleasePrehashV2) ToJSON() ([]byte, error) {
	return json.Marshal(p)
}

// ComputeReleaseHashV2 computes the V2 release message hash, binding the offchain quote hash
// appended LAST, so a release is anchored to the quote it settles. Additive —
// ComputeReleaseHash above is unchanged. The layout of domain versions 3 to 5. From version 6 the
// program also binds the recipient and the amount, so this refuses those versions: use
// ComputeReleaseHashV3.
//
//	keccak256(
//	    "escrow" || version[1] || cluster_id[32] || program_id[32] ||
//	    "release" || deposit_hash[32] || quote_hash[32]
//	)
//
// quote_hash is the value bound at reserve (stored on the deposit), so this does not enforce
// non-emptiness.
func ComputeReleaseHashV2(params EscrowReleaseParams, quoteHash [32]byte, domain EscrowDomain) ([32]byte, error) {
	var zero32 [32]byte
	if params.DepositHash == zero32 {
		return zero32, ErrZeroDepositHash
	}
	if domain.SignatureDomainVersion >= svmReleaseBindsPayoutVersion {
		return zero32, fmt.Errorf("%w: a release at signature_domain_version %d binds the recipient and amount", ErrInvalidEscrowDomain, domain.SignatureDomainVersion)
	}

	prefix, err := EscrowDomainPrefixBytes(domain)
	if err != nil {
		return zero32, err
	}

	parts := append(prefix,
		[]byte("release"),
		params.DepositHash[:],
		quoteHash[:],
	)

	return Keccak256(parts...), nil
}

// svmReleaseBindsPayoutVersion is the first domain version whose release binds the recipient and amount.
const svmReleaseBindsPayoutVersion = 6

// SolanaReleasePrehashV3 is the message_prehash for the V3 release operation, which also binds the
// recipient and the amount that the reserve stored on the deposit.
type SolanaReleasePrehashV3 struct {
	// DepositHash is the hex-encoded 32-byte deposit hash (with 0x prefix).
	DepositHash string `json:"deposit_hash"`
	// QuoteHash is the hex-encoded 32-byte offchain quote hash (with 0x prefix).
	QuoteHash string `json:"quote_hash"`
	// Recipient is the Base58-encoded Solana public key that the release pays.
	Recipient string `json:"recipient"`
	// Amount is the charged source amount, as a base-10 string in the token's smallest unit. A
	// string because a JSON number above 2^53 loses precision in most decoders.
	Amount string `json:"amount"`
}

// ToJSON serializes the V3 prehash to JSON bytes.
func (p *SolanaReleasePrehashV3) ToJSON() ([]byte, error) {
	return json.Marshal(p)
}

// ComputeReleaseHashV3 computes the release message hash from domain version 6, which binds the
// recipient and the amount stored on the deposit after the quote hash. The amount is a little-endian
// u64 (Rust source: `compute_release_hash`):
//
//	keccak256(
//	    "escrow" || version[1] || cluster_id[32] || program_id[32] ||
//	    "release" || deposit_hash[32] || quote_hash[32] || recipient[32] || amount[8 LE]
//	)
//
// amount is the deposit's stored amount after the reserve, which is the charged source amount and
// not the amount the depositor signed. Only a reserved deposit can be released, and a reserve
// refuses a zero recipient, quote hash and amount, so this refuses them too. It also refuses an earlier
// domain version, whose program would not accept this layout: use ComputeReleaseHashV2.
func ComputeReleaseHashV3(
	params EscrowReleaseParams,
	quoteHash [32]byte,
	recipient Pubkey,
	amount uint64,
	domain EscrowDomain,
) ([32]byte, error) {
	var zero32 [32]byte
	if params.DepositHash == zero32 {
		return zero32, ErrZeroDepositHash
	}
	if quoteHash == zero32 {
		return zero32, ErrZeroQuoteHash
	}
	if recipient.IsZero() {
		return zero32, ErrZeroRecipient
	}
	if amount == 0 {
		return zero32, ErrZeroSourceAmount
	}
	if domain.SignatureDomainVersion < svmReleaseBindsPayoutVersion {
		return zero32, fmt.Errorf("%w: a release at signature_domain_version %d does not bind the recipient and amount", ErrInvalidEscrowDomain, domain.SignatureDomainVersion)
	}

	prefix, err := EscrowDomainPrefixBytes(domain)
	if err != nil {
		return zero32, err
	}

	parts := append(prefix,
		[]byte("release"),
		params.DepositHash[:],
		quoteHash[:],
		recipient[:],
		EncodeU64LE(amount),
	)

	return Keccak256(parts...), nil
}
