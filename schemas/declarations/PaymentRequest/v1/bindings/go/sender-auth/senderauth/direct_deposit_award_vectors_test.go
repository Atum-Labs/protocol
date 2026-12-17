package senderauth

import (
	"bytes"
	"context"
	"encoding/json"
	"math/big"
	"os"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// directDepositAwardVector is one row of conformance/direct-deposit-award-vectors.json: an award of
// a direct deposit the TypeScript SDK built, and the deposit it told the payer to fund.
type directDepositAwardVector struct {
	Name         string          `json:"name"`
	QuoteRequest json.RawMessage `json:"quoteRequest"`
	Quote        struct {
		QuoteID          string          `json:"quote_id"`
		AwardedPaymentID *string         `json:"awarded_payment_id"`
		FulfillmentQuote json.RawMessage `json:"fulfillment_quote"`
	} `json:"quote"`
	Deposit struct {
		Token              string `json:"token"`
		Amount             string `json:"amount"`
		Nonce              string `json:"nonce"`
		DepositRequestHash string `json:"depositRequestHash"`
		Destination        string `json:"destination"`
		Reserver           string `json:"reserver"`
		Releaser           string `json:"releaser"`
	} `json:"deposit"`
	Award           map[string]json.RawMessage `json:"award"`
	PaymentID       string                     `json:"paymentId"`
	ReserveExpected ReserveAuthExpectations    `json:"reserveExpected"`
}

func readDirectDepositAwardVectors(t *testing.T) []directDepositAwardVector {
	t.Helper()
	raw, err := os.ReadFile(conformancePath("direct-deposit-award-vectors.json"))
	require.NoError(t, err)
	var file struct {
		Comment string                     `json:"_comment"`
		Vectors []directDepositAwardVector `json:"vectors"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	require.NoError(t, dec.Decode(&file))
	require.NotEmpty(t, file.Vectors)
	return file.Vectors
}

// The deposit the SDK has the payer fund is the one this derivation names for the same quote request
// and the quote's source_amount, on the escrow that quote request names.
func TestDirectDepositAwardVectors_DepositIsTheDerivedOne(t *testing.T) {
	for _, v := range readDirectDepositAwardVectors(t) {
		t.Run(v.Name, func(t *testing.T) {
			var quoteRequest struct {
				EscrowContractAddress string `json:"escrow_contract_address"`
			}
			require.NoError(t, json.Unmarshal(v.QuoteRequest, &quoteRequest))
			require.Equal(t, v.ReserveExpected.EscrowContract, quoteRequest.EscrowContractAddress)
			_, reference, _ := strings.Cut(v.ReserveExpected.Network, ":")
			chainID, ok := new(big.Int).SetString(reference, 10)
			require.True(t, ok)

			got, err := DeriveQuoteDirectDeposit(v.QuoteRequest, chainID, common.HexToAddress(quoteRequest.EscrowContractAddress), v.ReserveExpected.SourceAmount)
			require.NoError(t, err)
			assert.Equal(t, v.PaymentID, got.ID.Hex())
			assert.Equal(t, v.Deposit.Token, got.Input.Token.Hex())
			assert.Equal(t, v.ReserveExpected.SourceAmount, v.Deposit.Amount)
			assert.Equal(t, v.Deposit.Amount, got.Input.Amount.String())
			assert.Equal(t, v.Deposit.Nonce, got.Input.Nonce.String())
			witness := got.Input.DepositWitness
			assert.Equal(t, v.Deposit.DepositRequestHash, hexutil.Encode(witness.DepositRequestHash[:]))
			assert.Equal(t, v.Deposit.Destination, witness.Destination)
			assert.Equal(t, v.Deposit.Reserver, witness.Reserver.Hex())
			assert.Equal(t, v.Deposit.Releaser, witness.Releaser.Hex())
		})
	}
}

// The award carries no sender_auth, names the quote that binds the quote request, and its reserve
// verifies for the account the deposit names as reserver.
func TestDirectDepositAwardVectors_ReserveVerifies(t *testing.T) {
	for _, v := range readDirectDepositAwardVectors(t) {
		t.Run(v.Name, func(t *testing.T) {
			require.NotContains(t, v.Award, "sender_auth")
			_, err := VerifyQuoteRequestBinding(v.Quote.FulfillmentQuote, v.QuoteRequest)
			require.NoError(t, err)

			var auth ReserveAuth
			require.NoError(t, json.Unmarshal(v.Award["reserve_auth"], &auth))
			require.Equal(t, v.PaymentID, v.ReserveExpected.DepositID)
			require.Equal(t, v.Quote.QuoteID, v.ReserveExpected.QuoteHash)
			require.Equal(t, v.Deposit.Reserver, v.ReserveExpected.Reserver)
			got := VerifyReserveAuth(context.Background(), auth, v.ReserveExpected, &fakeChecker{})
			require.Equal(t, ReserveReasonVerified, got.Reason, got.Detail)

			another := v.ReserveExpected
			another.DepositID = hexutil.Encode(bytes.Repeat([]byte{1}, 32))
			assert.False(t, VerifyReserveAuth(context.Background(), auth, another, &fakeChecker{}).Valid)
		})
	}
}
