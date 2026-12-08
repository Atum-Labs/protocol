package senderauth

import (
	"encoding/hex"
	"math/big"
	"slices"
	"strings"

	stellar "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/contracts/stellar/bindings/go/escrow-encoding/encoding"
)

// stellarReserveMembers is every member the Stellar reserve record may carry.
var stellarReserveMembers = []string{"deposit_id", "quote_hash", "settler", "source_amount"}

// verifyStellarReserveAuth is VerifyReserveAuth on Stellar: the reserve digest is rebuilt from the
// expectations with the escrow's domain, message must be it, and the reserver's ed25519 signature
// must verify over it the strict way, as the escrow's check does. The reserver is a raw key, so no
// chain is read. Mirrors the TS `verifyStellarReserveAuth`.
func verifyStellarReserveAuth(auth ReserveAuth, expected ReserveAuthExpectations) ReserveAuthResult {
	if _, err := stellarNetworkString(expected.Network); err != nil {
		return reserveVerdict(PathNone, ReserveReasonUnsupportedChain, "the Stellar network is not one the verifier knows")
	}
	misconfigured := func(detail string) ReserveAuthResult {
		return reserveVerdict(PathNone, ReserveReasonVerifierMisconfigured, detail)
	}
	domain, detail := stellarEscrowDomain(expected.Network, expected.EscrowContract)
	if detail != "" {
		return misconfigured(detail)
	}
	depositID, ok := readExpectedHash(expected.DepositID)
	if !ok {
		return misconfigured("the expected depositId is not a non-zero 0x-prefixed 32-byte hex value")
	}
	quoteHash, ok := readExpectedHash(expected.QuoteHash)
	if !ok {
		return misconfigured("the expected quoteHash is not a non-zero 0x-prefixed 32-byte hex value")
	}
	settler, err := stellar.ParseAddress(expected.Settler)
	if err != nil {
		return misconfigured("the expected settler is not a Stellar G... or C... address")
	}
	if settler.Key == [32]byte{} {
		return misconfigured("the expected settler is the zero address")
	}
	if settler == stellar.NewContractAddress(domain.ContractID) {
		return misconfigured("the expected settler cannot be the escrow itself")
	}
	reserver, err := stellar.PubkeyFromStrkey(expected.Reserver)
	// A C... reserver is read here and refused as a contract's signature after the digest check.
	reserverIsContract := false
	if err != nil || reserver.IsZero() {
		if !isStellarContract(expected.Reserver) {
			return misconfigured("the expected reserver is not a non-zero Stellar G... public key")
		}
		reserverIsContract = true
	}
	if !positiveUintPattern.MatchString(expected.SourceAmount) {
		return misconfigured("the expected sourceAmount is not a positive decimal integer string")
	}
	amount, _ := new(big.Int).SetString(expected.SourceAmount, 10)
	if amount.Cmp(maxI128) > 0 {
		return misconfigured("the expected sourceAmount exceeds i128")
	}

	if !digestPattern.MatchString(auth.Message) {
		return reserveVerdict(PathNone, ReserveReasonMalformed, "the message is not a 0x-prefixed 32-byte hex digest")
	}
	if !hexBytesPattern.MatchString(auth.Signature) {
		return reserveVerdict(PathNone, ReserveReasonMalformed, "the signature is not 0x-prefixed hex")
	}
	if len(auth.Signature) > maxDepositorSignatureLength {
		return reserveVerdict(PathNone, ReserveReasonMalformed, "the signature is longer than 65536 characters")
	}
	if reason, detail := matchStellarReservePrehash(auth.MessagePrehash, depositID, quoteHash, settler, amount); reason != "" {
		return reserveVerdict(PathNone, reason, detail)
	}

	digest, err := stellar.ComputeReserveHash(stellar.EscrowReserveParams{
		DepositID: depositID, QuoteHash: quoteHash, Settler: settler, SourceAmount: amount,
	}, domain)
	if err != nil {
		return misconfigured("the reserve digest cannot be built: " + err.Error())
	}
	if !strings.EqualFold(auth.Message[2:], hex.EncodeToString(digest[:])) {
		return reserveVerdict(PathNone, ReserveReasonMessageMismatch, "the message is not the digest of the expected reserve witness")
	}
	if reserverIsContract {
		return reserveVerdict(PathContract, ReserveReasonContractSignatureRejected, "the reserver is a Stellar C... contract, and a Stellar reserve is signed by a G... key")
	}
	if !ed25519SigPattern.MatchString(auth.Signature) {
		return reserveVerdict(PathEOA, ReserveReasonSignerMismatch, "the signature is not a 64-byte hex ed25519 signature")
	}
	signature, _ := hex.DecodeString(auth.Signature[2:])
	if !verifyEd25519Strict(reserver.Bytes(), digest[:], signature) {
		return reserveVerdict(PathEOA, ReserveReasonSignerMismatch, "the ed25519 signature does not verify against the reserver")
	}
	return reserveVerdict(PathEOA, ReserveReasonVerified, "the signature verifies against the reserver")
}

// isStellarContract reports whether s is a C... strkey whose contract id is not zero.
func isStellarContract(s string) bool {
	address, err := stellar.ParseAddress(s)
	return err == nil && address.Type == stellar.ContractAddress && address.Key != [32]byte{}
}

// matchStellarReservePrehash compares the reserve record with the expectations, or returns why it
// differs. The record is required: the settler builds the deposit from its quote_hash and
// source_amount.
func matchStellarReservePrehash(prehash string, depositID, quoteHash [32]byte, settler stellar.Address, amount *big.Int) (ReserveAuthReason, string) {
	if isJSONBlank(prehash) {
		return ReserveReasonMalformed, "message_prehash is required on this chain"
	}
	if len(prehash) > maxReservePrehashLength {
		return ReserveReasonMalformed, "message_prehash is longer than 4096 bytes"
	}
	root, outcome, detail := readPrehash(&prehash)
	if outcome != "" {
		return ReserveReasonMalformed, detail
	}
	if memberSpelledTwice(root) {
		return ReserveReasonMalformed, "message_prehash spells one member two ways"
	}
	for name := range root {
		if !slices.Contains(stellarReserveMembers, name) {
			return ReserveReasonMalformed, "message_prehash carries a member the reserve record does not define"
		}
	}
	if v, ok := root["deposit_id"].(string); !ok || !sameHash(v, depositID) {
		return ReserveReasonDepositIDMismatch, "deposit_id is not the expected depositId"
	}
	if v, ok := root["quote_hash"].(string); !ok || !sameHash(v, quoteHash) {
		return ReserveReasonQuoteHashMismatch, "quote_hash is not the expected quoteHash"
	}
	if v, ok := root["settler"].(string); !ok || v != settler.String() {
		return ReserveReasonSettlerMismatch, "settler is not the expected settler"
	}
	if v, ok := root["source_amount"].(string); !ok || v != amount.String() {
		return ReserveReasonSourceAmountMismatch, "source_amount is not the expected sourceAmount"
	}
	return "", ""
}
