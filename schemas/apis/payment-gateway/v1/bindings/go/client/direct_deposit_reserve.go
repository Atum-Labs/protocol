package pgclient

import (
	"errors"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum/common"

	encoding "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/contracts/evm/bindings/go/escrow-encoding/encoding"
	contracts "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/contracts/evm/bindings/go/escrow-encoding/generated"
	senderauth "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/PaymentRequest/v1/bindings/go/sender-auth/senderauth"
)

// DirectDeposit is the deposit an originator-executed PaymentRequest names: its id, the
// directDeposit input, and the stored tuple. Aliased so a caller can hold one without importing
// the vendored package.
type DirectDeposit = senderauth.DirectDeposit

// EscrowCall is one call of an escrow batch: a target and its calldata, sent with zero value.
type EscrowCall = encoding.Call

// DeriveQuoteDirectDeposit derives the deposit that pays a chosen quote: exactly the quote's
// source_amount, at depositRequestHash version 2, the only version a quote's deposit commits. It
// takes the quote request bytes exactly as submitted, the source chain id, the escrow the request
// names and the quote's source_amount, and refuses one above the request's max_source_amount when
// that is set. It is senderauth.DeriveQuoteDirectDeposit, the derivation the gateway names the
// payment with.
func DeriveQuoteDirectDeposit(request []byte, chainID *big.Int, escrow common.Address, sourceAmount string) (DirectDeposit, error) {
	return senderauth.DeriveQuoteDirectDeposit(request, chainID, escrow, sourceAmount)
}

// DirectDepositReservation is the chosen quote and the reserver's signature over its reserve
// witness {depositId, quoteHash, settler, sourceAmount}: the EIP-712 Reserve message, signed by
// the deposit witness's reserver (the request's quote_selector).
type DirectDepositReservation struct {
	// QuoteHash is the chosen quote's quote_id.
	QuoteHash common.Hash
	// Settler is the chosen quote's settler on the source chain.
	Settler common.Address
	// SourceAmount is the chosen quote's source_amount, which is also the whole deposit.
	SourceAmount *big.Int
	// Signature is the reserver's signature. It is not recovered here: a smart-account reserver
	// signs through ERC-1271, which only the escrow can check.
	Signature []byte
}

// DirectDepositAndReserveCalls returns the batch the depositor sends to deposit and reserve in
// one transaction (escrow directDepositAndReserve), in order:
//
//	token.approve(escrow, 0), token.approve(escrow, amount), escrow.directDepositAndReserve(input)
//
// deposit is the one DeriveQuoteDirectDeposit gives for the quote, for a quote request with
// executor {deposit: originator, reserve: originator, fulfill: settler}, on the same escrow; the
// reserve witness names deposit.ID. The approval, the deposit and the reserve are the same amount,
// so the escrow returns nothing: a deposit of any other amount than the reservation's SourceAmount
// is refused, because the gateway would look for another deposit. Inputs the escrow would revert on
// are refused too, before anything is sent.
//
// Two things it cannot see from a DirectDeposit, so the caller must hold to them: the executor of the
// request (the gateway refuses the award of a deposit reserved here for a request the settler
// reserves), and the escrow the deposit was derived for (another one reverts with
// ReserveDepositIdMismatch).
func DirectDepositAndReserveCalls(escrow common.Address, deposit DirectDeposit, reservation DirectDepositReservation) ([]EscrowCall, error) {
	if deposit.ID == (common.Hash{}) {
		return nil, errors.New("pgclient: the direct deposit has no id: derive it with DeriveQuoteDirectDeposit")
	}
	if escrow == (common.Address{}) {
		return nil, errors.New("pgclient: escrow is the zero address")
	}
	if reservation.SourceAmount == nil || deposit.Input.Amount == nil || reservation.SourceAmount.Cmp(deposit.Input.Amount) != 0 {
		return nil, fmt.Errorf("pgclient: the deposit is %v but the quote's source_amount is %v: derive the deposit for this quote with DeriveQuoteDirectDeposit",
			deposit.Input.Amount, reservation.SourceAmount)
	}
	calls, err := encoding.DirectDepositAndReserveBatch(escrow, contracts.IEscrowDirectDepositAndReserveInput{
		Deposit: deposit.Input,
		ReserveWitness: contracts.IEscrowReserveWitness{
			DepositId:    deposit.ID,
			QuoteHash:    reservation.QuoteHash,
			Settler:      reservation.Settler,
			SourceAmount: reservation.SourceAmount,
		},
		ReserveSignature: reservation.Signature,
	})
	if err != nil {
		return nil, fmt.Errorf("pgclient: directDepositAndReserve: %w", err)
	}
	return calls, nil
}
