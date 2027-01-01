package pgclient

import (
	"bytes"
	"encoding/json"
	"math/big"
	"os"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/stretchr/testify/require"

	encoding "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/contracts/evm/bindings/go/escrow-encoding/encoding"
	contracts "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/contracts/evm/bindings/go/escrow-encoding/generated"
)

var (
	reserveTestChainID   = big.NewInt(31337)
	reserveTestEscrow    = common.HexToAddress("0x000000000000000000000000000000000000e5c0")
	reserveTestSettler   = common.HexToAddress("0x00000000000000000000000000000000000000a5")
	reserveTestQuoteHash = common.HexToHash("0xc4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4")
)

// originatorReservedRequest is an originator-executed request the originator also reserves: the
// executor the PaymentRequest rules admit, with the depositor as quote_selector.
func originatorReservedRequest(t *testing.T) []byte {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"version":    "1.0",
		"request_id": "3f0c7a52-9d1e-4b8a-a6f2-5c9e1d7b4a03",
		"source": map[string]any{
			"asset_identifier": "eip155:31337/erc20:0x00000000000000000000000000000000000070Ce",
			"account":          "0x00000000000000000000000000000000000A11cE",
		},
		"destination": []any{map[string]any{
			"asset_identifier": "eip155:8453/erc20:0x0000000000000000000000000000000000000008",
			"account":          "0x0000000000000000000000000000000000000007",
		}},
		"fulfillment_amount":      "750000",
		"max_source_amount":       "800000",
		"quote_deadline":          "2030-01-01T00:00:00Z",
		"fulfillment_deadline":    "2030-01-01T00:10:00Z",
		"executor":                map[string]any{"deposit": "originator", "reserve": "originator", "fulfill": "settler"},
		"deposit_nonce":           "7",
		"escrow_contract_address": reserveTestEscrow.Hex(),
		"quote_selector":          "0x00000000000000000000000000000000000A11cE",
		"fulfillment_verifier": map[string]any{
			"account":  "0x83743f550bcdb5bE905766E2E3CB9a86c6823cC9",
			"endpoint": "https://veri-fill.example.com",
		},
	})
	require.NoError(t, err)
	return raw
}

func reservation() DirectDepositReservation {
	return DirectDepositReservation{
		QuoteHash:    reserveTestQuoteHash,
		Settler:      reserveTestSettler,
		SourceAmount: big.NewInt(760000),
		Signature:    bytes.Repeat([]byte{0x11}, 65),
	}
}

func deriveTestDeposit(t *testing.T) DirectDeposit {
	t.Helper()
	deposit, err := DeriveQuoteDirectDeposit(originatorReservedRequest(t), reserveTestChainID, reserveTestEscrow, "760000")
	require.NoError(t, err)
	return deposit
}

func TestDirectDepositAndReserveCalls(t *testing.T) {
	deposit := deriveTestDeposit(t)
	// The TypeScript client's suite (direct-deposit-and-reserve.test.ts) asserts the same id.
	require.Equal(t, "0x747ec961ee0724b86026cbc5a716c4d218078b11fb7c9ecda4e88ba9f4f2fe4c", deposit.ID.Hex())
	require.Equal(t, "760000", deposit.Input.Amount.String(), "the quote's source_amount, not max_source_amount")
	require.Equal(t, common.HexToAddress("0x00000000000000000000000000000000000A11cE"), deposit.Input.DepositWitness.Reserver,
		"the reserver is the request's quote_selector")

	calls, err := DirectDepositAndReserveCalls(reserveTestEscrow, deposit, reservation())
	require.NoError(t, err)
	require.Len(t, calls, 3)

	r := reservation()
	want, err := encoding.EncodeDirectDepositAndReserve(contracts.IEscrowDirectDepositAndReserveInput{
		Deposit: deposit.Input,
		ReserveWitness: contracts.IEscrowReserveWitness{
			DepositId: deposit.ID, QuoteHash: r.QuoteHash, Settler: r.Settler, SourceAmount: r.SourceAmount,
		},
		ReserveSignature: r.Signature,
	})
	require.NoError(t, err)
	require.Equal(t, reserveTestEscrow, calls[2].To)
	require.Equal(t, want, calls[2].Data, "the reserve witness names the derived deposit id")
	require.Equal(t, encoding.DirectDepositAndReserveSelector[:], calls[2].Data[:4])
	require.Equal(t, deposit.Input.Token, calls[0].To)
	require.Equal(t, deposit.Input.Token, calls[1].To)
}

// The ids the gateway derives for a quote, from the vectors every implementation shares: the batch
// approves, deposits and reserves that quote's source_amount under that id.
func TestDirectDepositAndReserveCallsMatchTheQuoteVectors(t *testing.T) {
	raw, err := os.ReadFile("../../../../../../declarations/PaymentRequest/v1/conformance/direct-deposit-quote-vectors.json")
	require.NoError(t, err)
	var file struct {
		Golden []struct{ Name, Request, ChainID, Escrow, SourceAmount, DepositID, Amount string }
	}
	require.NoError(t, json.Unmarshal(raw, &file))
	require.NotEmpty(t, file.Golden)
	for _, g := range file.Golden {
		t.Run(g.Name, func(t *testing.T) {
			chainID, ok := new(big.Int).SetString(g.ChainID, 10)
			require.True(t, ok)
			amount, ok := new(big.Int).SetString(g.Amount, 10)
			require.True(t, ok)
			escrow := common.HexToAddress(g.Escrow)
			deposit, err := DeriveQuoteDirectDeposit([]byte(g.Request), chainID, escrow, g.SourceAmount)
			require.NoError(t, err)
			r := reservation()
			r.SourceAmount = amount
			calls, err := DirectDepositAndReserveCalls(escrow, deposit, r)
			require.NoError(t, err)
			word := common.BigToHash(amount).Bytes()
			require.Equal(t, word, calls[1].Data[len(calls[1].Data)-32:], "the approval")
			require.Equal(t, 2, bytes.Count(calls[2].Data, word), "the deposit and the reserve")
			require.True(t, bytes.Contains(calls[2].Data, common.HexToHash(g.DepositID).Bytes()), "the reserve names the vector's id")
		})
	}
}

func TestDeriveQuoteDirectDepositRefusesAQuoteAboveTheMaximum(t *testing.T) {
	_, err := DeriveQuoteDirectDeposit(originatorReservedRequest(t), reserveTestChainID, reserveTestEscrow, "800001")
	require.ErrorContains(t, err, "source_amount 800001 is above the request's max_source_amount 800000")
}

func TestDirectDepositAndReserveCallsRefusals(t *testing.T) {
	deposit := deriveTestDeposit(t)

	t.Run("an underived deposit", func(t *testing.T) {
		_, err := DirectDepositAndReserveCalls(reserveTestEscrow, DirectDeposit{}, reservation())
		require.ErrorContains(t, err, "has no id")
	})
	t.Run("a zero escrow", func(t *testing.T) {
		_, err := DirectDepositAndReserveCalls(common.Address{}, deposit, reservation())
		require.ErrorContains(t, err, "escrow is the zero address")
	})
	cases := map[string]struct {
		edit func(*DirectDepositReservation)
		want string
	}{
		"a charge above the deposit": {func(r *DirectDepositReservation) {
			r.SourceAmount = new(big.Int).Add(deposit.Input.Amount, big.NewInt(1))
		}, "the deposit is 760000 but the quote's source_amount is 760001"},
		"a charge below the deposit": {func(r *DirectDepositReservation) {
			r.SourceAmount = new(big.Int).Sub(deposit.Input.Amount, big.NewInt(1))
		}, "the deposit is 760000 but the quote's source_amount is 759999"},
		"a zero settler": {func(r *DirectDepositReservation) { r.Settler = common.Address{} }, "settler is the zero address"},
		"an empty quote": {func(r *DirectDepositReservation) { r.QuoteHash = common.Hash{} }, "quoteHash is empty"},
		"no signature":   {func(r *DirectDepositReservation) { r.Signature = nil }, "reserveSignature is empty"},
		"no charge":      {func(r *DirectDepositReservation) { r.SourceAmount = nil }, "source_amount is <nil>"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			r := reservation()
			c.edit(&r)
			_, err := DirectDepositAndReserveCalls(reserveTestEscrow, deposit, r)
			require.ErrorContains(t, err, c.want)
		})
	}
}

func TestDeriveQuoteDirectDepositRefusesOriginatorReserveWithOriginatorFulfill(t *testing.T) {
	var doc map[string]any
	require.NoError(t, json.Unmarshal(originatorReservedRequest(t), &doc))
	doc["executor"] = map[string]any{"deposit": "originator", "reserve": "originator", "fulfill": "originator"}
	raw, err := json.Marshal(doc)
	require.NoError(t, err)
	_, err = DeriveQuoteDirectDeposit(raw, reserveTestChainID, reserveTestEscrow, "760000")
	require.Error(t, err)
}
