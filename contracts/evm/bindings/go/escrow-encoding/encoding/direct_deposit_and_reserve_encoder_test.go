package encoding

import (
	"bytes"
	"math/big"
	"strings"
	"testing"

	contracts "github.com/atum-labs/protocol/contracts/evm/bindings/go/escrow-encoding/generated"

	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
)

// The atomic entry point directDepositAndReserve, over the inputs of the contract-bound direct deposit
// vectors. The TypeScript encoder has the same tests (direct-deposit-and-reserve-encoder.test.ts).

func (v directDepositVectors) atomicInput(t *testing.T) contracts.IEscrowDirectDepositAndReserveInput {
	r := v.reserveInput(t)
	return contracts.IEscrowDirectDepositAndReserveInput{
		Deposit:          v.directInput(t),
		ReserveWitness:   r.ReserveWitness,
		ReserveSignature: r.ReserveSignature,
	}
}

func TestDirectDepositAndReserveSelectorIsTheGeneratedABIs(t *testing.T) {
	escrow, err := contracts.IEscrowMetaData.GetAbi()
	if err != nil {
		t.Fatal(err)
	}
	method, ok := escrow.Methods["directDepositAndReserve"]
	if !ok {
		t.Fatal("the generated IEscrow binding has no directDepositAndReserve")
	}
	if !bytes.Equal(method.ID, DirectDepositAndReserveSelector[:]) {
		t.Fatalf("selector = %x, generated ABI = %x", DirectDepositAndReserveSelector, method.ID)
	}
}

func TestEncodeDirectDepositAndReserveCarriesBothHalves(t *testing.T) {
	v := loadDirectDepositVectors(t)
	data, err := EncodeDirectDepositAndReserve(v.atomicInput(t))
	if err != nil {
		t.Fatal(err)
	}
	escrow, err := contracts.IEscrowMetaData.GetAbi()
	if err != nil {
		t.Fatal(err)
	}
	args, err := escrow.Methods["directDepositAndReserve"].Inputs.Unpack(data[4:])
	if err != nil {
		t.Fatalf("unpack: %v", err)
	}
	if len(args) != 1 {
		t.Fatalf("unpacked %d arguments, want 1", len(args))
	}
	got := *abi.ConvertType(args[0], new(contracts.IEscrowDirectDepositAndReserveInput)).(*contracts.IEscrowDirectDepositAndReserveInput)
	want := v.atomicInput(t)
	if got.Deposit.Token != want.Deposit.Token || got.Deposit.Amount.Cmp(want.Deposit.Amount) != 0 ||
		got.Deposit.Nonce.Cmp(want.Deposit.Nonce) != 0 || got.Deposit.DepositWitness != want.Deposit.DepositWitness {
		t.Fatalf("deposit half = %+v, want %+v", got.Deposit, want.Deposit)
	}
	if got.ReserveWitness.DepositId != want.ReserveWitness.DepositId ||
		got.ReserveWitness.QuoteHash != want.ReserveWitness.QuoteHash ||
		got.ReserveWitness.Settler != want.ReserveWitness.Settler ||
		got.ReserveWitness.SourceAmount.Cmp(want.ReserveWitness.SourceAmount) != 0 {
		t.Fatalf("reserve witness = %+v, want %+v", got.ReserveWitness, want.ReserveWitness)
	}
	if !bytes.Equal(got.ReserveSignature, want.ReserveSignature) {
		t.Fatal("reserve signature changed in the encoding")
	}
	// The reserve witness names the vectors' deposit, which DirectDepositID derives.
	if got.ReserveWitness.DepositId != v.depositID(t) {
		t.Fatal("the vectors' reserve witness does not name the derived deposit id")
	}
}

func TestDirectDepositAndReserveBatch(t *testing.T) {
	v := loadDirectDepositVectors(t)
	batch, err := DirectDepositAndReserveBatch(v.Escrow, v.atomicInput(t))
	if err != nil {
		t.Fatal(err)
	}
	if len(batch) != 3 {
		t.Fatalf("batch has %d calls, want 3", len(batch))
	}
	// The two approves are byte-identical to the deposit-first funding batch's.
	funding, err := DirectDepositFundingBatch(v.Escrow, v.directInput(t))
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if batch[i].To != funding[i].To || !bytes.Equal(batch[i].Data, funding[i].Data) {
			t.Fatalf("call %d differs from the funding batch's", i)
		}
	}
	call, _ := EncodeDirectDepositAndReserve(v.atomicInput(t))
	if batch[2].To != v.Escrow || !bytes.Equal(batch[2].Data, call) {
		t.Fatal("third call is not escrow.directDepositAndReserve(input)")
	}
}

func TestEncodeDirectDepositAndReserveRejectsInputsTheEscrowReverts(t *testing.T) {
	v := loadDirectDepositVectors(t)
	mutate := map[string]struct {
		f    func(*contracts.IEscrowDirectDepositAndReserveInput)
		want string
	}{
		"zero token":  {func(i *contracts.IEscrowDirectDepositAndReserveInput) { i.Deposit.Token = common.Address{} }, "token is the zero address"},
		"zero amount": {func(i *contracts.IEscrowDirectDepositAndReserveInput) { i.Deposit.Amount = big.NewInt(0) }, "amount"},
		"zero reserver": {func(i *contracts.IEscrowDirectDepositAndReserveInput) {
			i.Deposit.DepositWitness.Reserver = common.Address{}
		}, "deposit witness"},
		"empty deposit id": {func(i *contracts.IEscrowDirectDepositAndReserveInput) { i.ReserveWitness.DepositId = [32]byte{} }, "depositId is empty"},
		"empty quote hash": {func(i *contracts.IEscrowDirectDepositAndReserveInput) { i.ReserveWitness.QuoteHash = [32]byte{} }, "quoteHash is empty"},
		"zero settler": {func(i *contracts.IEscrowDirectDepositAndReserveInput) {
			i.ReserveWitness.Settler = common.Address{}
		}, "settler is the zero address"},
		"zero charge": {func(i *contracts.IEscrowDirectDepositAndReserveInput) {
			i.ReserveWitness.SourceAmount = big.NewInt(0)
		}, "sourceAmount"},
		"charge above the deposit": {func(i *contracts.IEscrowDirectDepositAndReserveInput) {
			i.ReserveWitness.SourceAmount = new(big.Int).Add(i.Deposit.Amount, big.NewInt(1))
		}, "exceeds the deposited amount"},
		"empty signature": {func(i *contracts.IEscrowDirectDepositAndReserveInput) { i.ReserveSignature = nil }, "reserveSignature is empty"},
	}
	for name, m := range mutate {
		t.Run(name, func(t *testing.T) {
			input := v.atomicInput(t)
			m.f(&input)
			if _, err := EncodeDirectDepositAndReserve(input); err == nil || !strings.Contains(err.Error(), m.want) {
				t.Fatalf("EncodeDirectDepositAndReserve error = %v, want one containing %q", err, m.want)
			}
			if _, err := DirectDepositAndReserveBatch(v.Escrow, input); err == nil {
				t.Fatal("DirectDepositAndReserveBatch accepted it")
			}
		})
	}

	t.Run("a charge equal to the deposit is admitted", func(t *testing.T) {
		input := v.atomicInput(t)
		input.ReserveWitness.SourceAmount = new(big.Int).Set(input.Deposit.Amount)
		if _, err := EncodeDirectDepositAndReserve(input); err != nil {
			t.Fatal(err)
		}
	})
}
