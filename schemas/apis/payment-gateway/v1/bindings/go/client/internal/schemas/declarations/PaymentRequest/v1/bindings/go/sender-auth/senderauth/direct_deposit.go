package senderauth

import (
	"encoding/json"
	"fmt"
	"math/big"
	"regexp"
	"strings"

	evmencoding "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/contracts/evm/bindings/go/escrow-encoding/encoding"
	evmcontracts "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/contracts/evm/bindings/go/escrow-encoding/generated"
	"github.com/ethereum/go-ethereum/common"
)

// DirectDepositHashVersion names the depositRequestHash an originator-executed deposit's witness
// commits. The payer picks it when it funds the deposit, and the escrow treats the hash as opaque,
// so every reader of the deposit has to be told which one it is: there is no default.
type DirectDepositHashVersion int

const (
	// DirectDepositHashV1 is keccak256(request_id).
	DirectDepositHashV1 DirectDepositHashVersion = 1
	// DirectDepositHashV2 commits the payment terms (ReadDepositRequest).
	DirectDepositHashV2 DirectDepositHashVersion = 2
)

// DirectDeposit is the deposit an originator-executed PaymentRequest names: what the payer passed
// to directDeposit, the id the escrow stored it under, and the tuple it stored.
type DirectDeposit struct {
	// ID is the deposit id, the escrow's key for the deposit and the payment's id.
	ID common.Hash
	// Input is what the payer passes to directDeposit. Calling it with these values is what makes
	// the deposit land under ID.
	Input evmcontracts.IEscrowDirectDepositInput
	// Unreserved is the tuple directDeposit stored, and UnreservedHash its hash: what
	// getDepositHash(ID) returns until reserve() rewrites it.
	Unreserved     evmencoding.ActiveDeposit
	UnreservedHash common.Hash
}

// The reasons a DirectDepositError reports: a bounded set, for metric tags.
const (
	DirectDepositReasonRequest             = "request"
	DirectDepositReasonExecutor            = "executor"
	DirectDepositReasonDepositNonce        = "deposit_nonce"
	DirectDepositReasonVersion             = "version"
	DirectDepositReasonSenderAuth          = "sender_auth"
	DirectDepositReasonSource              = "source"
	DirectDepositReasonEscrow              = "escrow"
	DirectDepositReasonQuoteSelector       = "quote_selector"
	DirectDepositReasonFulfillmentVerifier = "fulfillment_verifier"
	DirectDepositReasonMaxSourceAmount     = "max_source_amount"
	DirectDepositReasonSourceAmount        = "source_amount"
)

// DirectDepositError is a request DeriveDirectDeposit or DeriveQuoteDirectDeposit cannot name a
// deposit from. Reason is one of the DirectDepositReason constants; Detail says what is wrong, for
// logs.
type DirectDepositError struct {
	Reason string
	Detail string
}

func (e *DirectDepositError) Error() string {
	return "direct deposit: " + e.Reason + ": " + e.Detail
}

func refuseDirectDeposit(reason, detail string) (DirectDeposit, error) {
	return DirectDeposit{}, &DirectDepositError{Reason: reason, Detail: detail}
}

var (
	// evmTokenAsset is a CAIP-19 ERC-20 on an EVM chain, the only source directDeposit pulls.
	evmTokenAsset = regexp.MustCompile(`^eip155:([0-9]+)/erc20:(0x[0-9a-fA-F]{40})$`)
)

// DeriveDirectDeposit derives the deposit an originator-executed PaymentRequest names, from the
// request exactly as received, the source chain id and escrow the deposit was made on, and the
// depositRequestHash version its witness commits. Every reader of the deposit derives it here, so none
// of them re-implements the preimage.
//
// The amount is the request's max_source_amount: the payer funds a payment before any quote exists.
// For a quote request, funded once a quote is chosen, use DeriveQuoteDirectDeposit.
func DeriveDirectDeposit(request []byte, chainID *big.Int, escrow common.Address, version DirectDepositHashVersion) (DirectDeposit, error) {
	return deriveDirectDeposit(request, chainID, escrow, version, func(maxSourceAmount *string) (string, *DirectDepositError) {
		if maxSourceAmount == nil || *maxSourceAmount == "0" {
			return "", &DirectDepositError{Reason: DirectDepositReasonMaxSourceAmount, Detail: "max_source_amount is missing or zero"}
		}
		return *maxSourceAmount, nil
	})
}

// DeriveQuoteDirectDeposit derives the deposit that pays a chosen quote of an originator-executed
// quote request: exactly the quote's source_amount, at depositRequestHash version 2.
// max_source_amount is optional, and a sourceAmount above it is refused. Otherwise as
// DeriveDirectDeposit.
func DeriveQuoteDirectDeposit(request []byte, chainID *big.Int, escrow common.Address, sourceAmount string) (DirectDeposit, error) {
	return deriveDirectDeposit(request, chainID, escrow, DirectDepositHashV2, func(maxSourceAmount *string) (string, *DirectDepositError) {
		amount, problem := readAmount(sourceAmount, "source_amount")
		if problem != "" {
			return "", &DirectDepositError{Reason: DirectDepositReasonSourceAmount, Detail: problem}
		}
		if amount == "0" {
			return "", &DirectDepositError{Reason: DirectDepositReasonSourceAmount, Detail: "source_amount is zero"}
		}
		if maxSourceAmount != nil {
			quoted, _ := new(big.Int).SetString(amount, 10)
			limit, _ := new(big.Int).SetString(*maxSourceAmount, 10)
			if quoted.Cmp(limit) > 0 {
				return "", &DirectDepositError{Reason: DirectDepositReasonSourceAmount, Detail: fmt.Sprintf("source_amount %s is above the request's max_source_amount %s", amount, *maxSourceAmount)}
			}
		}
		return amount, nil
	})
}

// deriveDirectDeposit is the derivation both entry points share. amountOf picks the deposited
// amount, given the request's max_source_amount as the reader bounded it, without leading zeros.
func deriveDirectDeposit(request []byte, chainID *big.Int, escrow common.Address, version DirectDepositHashVersion, amountOf func(maxSourceAmount *string) (string, *DirectDepositError)) (DirectDeposit, error) {
	if version != DirectDepositHashV1 && version != DirectDepositHashV2 {
		return refuseDirectDeposit(DirectDepositReasonVersion, fmt.Sprintf("unknown depositRequestHash version %d", version))
	}
	read, err := ReadDepositRequest(request)
	if err != nil {
		return refuseDirectDeposit(DirectDepositReasonRequest, err.Error())
	}
	terms := read.Terms
	if terms.Executor.Deposit != ExecutorOriginator {
		return refuseDirectDeposit(DirectDepositReasonExecutor, "the deposit leg is not originator-executed")
	}
	// The legs the Validate rules allow: the settler submits reserve(), or the originator deposits
	// and reserves in one transaction and the settler fulfills. An id for any other request would
	// name a deposit payment-gw refuses.
	if terms.Executor.Reserve != ExecutorSettler && (terms.Executor.Reserve != ExecutorOriginator || terms.Executor.Fulfill != ExecutorSettler) {
		return refuseDirectDeposit(DirectDepositReasonExecutor, "an originator-executed deposit is reserved by the settler, or reserved by the originator and fulfilled by the settler")
	}
	// The reader refused a case twin of any root member, so an exact-name lookup sees the one
	// sender_auth there is. null counts as present: the settler refuses it too.
	var root map[string]json.RawMessage
	if err := json.Unmarshal(request, &root); err != nil {
		return refuseDirectDeposit(DirectDepositReasonRequest, "the payment request is not a JSON object")
	}
	if _, present := root["sender_auth"]; present {
		return refuseDirectDeposit(DirectDepositReasonSenderAuth, "an originator-executed deposit carries no sender_auth")
	}
	if read.DepositNonce == nil {
		return refuseDirectDeposit(DirectDepositReasonDepositNonce, "deposit_nonce is missing")
	}
	nonceText, problem := readAmount(*read.DepositNonce, "deposit_nonce")
	if problem != "" {
		return refuseDirectDeposit(DirectDepositReasonDepositNonce, problem)
	}
	nonce, _ := new(big.Int).SetString(nonceText, 10)
	source := evmTokenAsset.FindStringSubmatch(terms.SourceAssetIdentifier)
	if source == nil {
		return refuseDirectDeposit(DirectDepositReasonSource, "source.asset_identifier is not an ERC-20 on an EVM chain")
	}
	if source[1] != chainID.String() {
		return refuseDirectDeposit(DirectDepositReasonSource, fmt.Sprintf("the source is on chain %s, not %s", source[1], chainID))
	}
	if !hexAddressPattern.MatchString(terms.SourceAccount) {
		return refuseDirectDeposit(DirectDepositReasonSource, "source.account is not an address")
	}
	if escrow == (common.Address{}) {
		return refuseDirectDeposit(DirectDepositReasonEscrow, "the escrow is the zero address")
	}
	if !strings.EqualFold(terms.EscrowContractAddress, escrow.Hex()) {
		return refuseDirectDeposit(DirectDepositReasonEscrow, "escrow_contract_address is not the escrow the deposit was made on")
	}
	// The escrow refuses a zero reserver or releaser, as the Validate rules do.
	if terms.QuoteSelector == nil || !hexAddressPattern.MatchString(*terms.QuoteSelector) {
		return refuseDirectDeposit(DirectDepositReasonQuoteSelector, "quote_selector is not an address")
	}
	if common.HexToAddress(*terms.QuoteSelector) == (common.Address{}) {
		return refuseDirectDeposit(DirectDepositReasonQuoteSelector, "quote_selector is the zero address")
	}
	if !hexAddressPattern.MatchString(terms.FulfillmentVerifierAccount) {
		return refuseDirectDeposit(DirectDepositReasonFulfillmentVerifier, "fulfillment_verifier.account is not an address")
	}
	if common.HexToAddress(terms.FulfillmentVerifierAccount) == (common.Address{}) {
		return refuseDirectDeposit(DirectDepositReasonFulfillmentVerifier, "fulfillment_verifier.account is the zero address")
	}
	amountText, refusal := amountOf(terms.MaxSourceAmount)
	if refusal != nil {
		return DirectDeposit{}, refusal
	}
	amount, _ := new(big.Int).SetString(amountText, 10)
	token := common.HexToAddress(source[2])
	hash := read.DepositRequestHashV2
	if version == DirectDepositHashV1 {
		hash = read.DepositRequestHashV1
	}
	input := evmcontracts.IEscrowDirectDepositInput{
		Token:  token,
		Amount: amount,
		Nonce:  nonce,
		DepositWitness: evmcontracts.IEscrowDepositWitness{
			DepositRequestHash: hash,
			Destination:        terms.Destination,
			Reserver:           common.HexToAddress(*terms.QuoteSelector),
			Releaser:           common.HexToAddress(terms.FulfillmentVerifierAccount),
		},
	}
	owner := common.HexToAddress(terms.SourceAccount)
	id, err := evmencoding.DirectDepositID(chainID, escrow, owner, token, nonce, input.DepositWitness, amount)
	if err != nil {
		return refuseDirectDeposit(DirectDepositReasonRequest, err.Error())
	}
	unreserved, err := evmencoding.UnreservedActiveDeposit(owner, token, amount, input.DepositWitness)
	if err != nil {
		return refuseDirectDeposit(DirectDepositReasonRequest, err.Error())
	}
	unreservedHash, err := unreserved.Hash()
	if err != nil {
		return refuseDirectDeposit(DirectDepositReasonRequest, err.Error())
	}
	return DirectDeposit{ID: id, Input: input, Unreserved: unreserved, UnreservedHash: unreservedHash}, nil
}
