package verifill

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
)

// tronZeroAddress is the base58check spelling of the 20 zero account bytes.
const tronZeroAddress = "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb"

func tronTestVerdict(chainID, fulfiller string) *FulfillmentVerdict {
	return &FulfillmentVerdict{
		Domain: "did:web:atum.network", PaymentId: "0x" + strings.Repeat("1", 64), ChainId: chainID,
		Outcome: FulfillmentVerdictOutcomeDelivered, BlockNumber: "67240249", BlockHash: "0x" + strings.Repeat("a", 64),
		FinalityPolicy: "confirmations:19", TransactionHash: "0x" + strings.Repeat("b", 64),
		Fulfiller: fulfiller, SignatureScheme: VerdictSignatureSchemeTip712Secp256k1,
	}
}

func tronTestDepositVerdict(chainID, escrow string) *DepositVerdict {
	return &DepositVerdict{
		Domain: "did:web:atum.network", PaymentId: "0x" + strings.Repeat("1", 64), ChainId: chainID,
		EscrowAddress: escrow, Outcome: DepositVerdictOutcomeHeld, BlockNumber: "7",
		BlockHash: "0x" + strings.Repeat("a", 64), FinalityPolicy: "confirmations:19",
		TransactionHash: "0x" + strings.Repeat("b", 64), SignatureScheme: VerdictSignatureSchemeTip712Secp256k1,
	}
}

func TestTronZeroAddressConstant(t *testing.T) {
	body := append([]byte{0x41}, make([]byte, 20)...)
	first := sha256.Sum256(body)
	second := sha256.Sum256(first[:])
	if got := base58Encode(append(body, second[0:4]...)); got != tronZeroAddress {
		t.Fatalf("the Tron zero address is %s, the test constant says %s", got, tronZeroAddress)
	}
}

func TestTronVerdictChainID(t *testing.T) {
	cases := []struct {
		chainID string
		want    uint64
		ok      bool
	}{
		{"tron:mainnet", 728126428, true},
		{"tron:shasta", 2494104990, true},
		{"tron:nile", 0, false},
		{"tron:Mainnet", 0, false},
		{"eip155:728126428", 0, false},
		{"tron:", 0, false},
		{"", 0, false},
	}
	for _, c := range cases {
		got, ok := TronVerdictChainID(c.chainID)
		if got != c.want || ok != c.ok {
			t.Errorf("%q: got (%d, %v), want (%d, %v)", c.chainID, got, ok, c.want, c.ok)
		}
	}
}

func TestTronVerdictTypedData(t *testing.T) {
	priv, err := secp256k1.GeneratePrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	fulfiller := tronAddressOf(priv)
	acct, err := decodeServedTronAddress(fulfiller)
	if err != nil {
		t.Fatal(err)
	}

	mainnet, err := VerdictTypedData(tronTestVerdict("tron:mainnet", fulfiller))
	if err != nil {
		t.Fatalf("VerdictTypedData: %v", err)
	}
	if mainnet.Domain.ChainId != "728126428" || mainnet.Domain.Name != verdictTypedDataName {
		t.Errorf("mainnet domain is %+v", mainnet.Domain)
	}
	// The signer input spells the address as the lowercase hex of its 20 account bytes.
	if got, want := mainnet.Message["fulfiller"], "0x"+hex.EncodeToString(acct); got != want {
		t.Errorf("message fulfiller is %v, want %s", got, want)
	}
	if got := mainnet.Message["chainId"]; got != "tron:mainnet" {
		t.Errorf("message chainId is %v, want the CAIP-2 string", got)
	}

	t.Run("shasta and mainnet domains differ", func(t *testing.T) {
		shasta, err := VerdictTypedData(tronTestVerdict("tron:shasta", fulfiller))
		if err != nil {
			t.Fatal(err)
		}
		if shasta.Domain.ChainId != "2494104990" {
			t.Errorf("shasta domain chainId is %s", shasta.Domain.ChainId)
		}
		m, _ := VerdictSigningDigest(tronTestVerdict("tron:mainnet", fulfiller))
		s, _ := VerdictSigningDigest(tronTestVerdict("tron:shasta", fulfiller))
		if hex.EncodeToString(m) == hex.EncodeToString(s) {
			t.Error("shasta and mainnet verdicts share a digest")
		}
		md, _ := DepositVerdictSigningDigest(tronTestDepositVerdict("tron:mainnet", fulfiller))
		sd, _ := DepositVerdictSigningDigest(tronTestDepositVerdict("tron:shasta", fulfiller))
		if hex.EncodeToString(md) == hex.EncodeToString(sd) {
			t.Error("shasta and mainnet deposit verdicts share a digest")
		}
	})

	t.Run("unknown cluster fails closed", func(t *testing.T) {
		if _, err := VerdictTypedData(tronTestVerdict("tron:nile", fulfiller)); err == nil {
			t.Error("typed data was built for an unknown Tron cluster")
		}
		if _, err := VerdictSigningDigest(tronTestVerdict("tron:nile", fulfiller)); err == nil {
			t.Error("a digest was derived for an unknown Tron cluster")
		}
		if _, err := DepositVerdictTypedData(tronTestDepositVerdict("tron:nile", fulfiller)); err == nil {
			t.Error("deposit typed data was built for an unknown Tron cluster")
		}
	})

	t.Run("explicit zero address is refused", func(t *testing.T) {
		v := tronTestVerdict("tron:mainnet", tronZeroAddress)
		if _, err := VerdictTypedData(v); err == nil {
			t.Error("typed data was built for the Tron zero fulfiller")
		}
		v.Signature = strings.Repeat("ab", 65)
		if err := ValidateVerdictMembers(v); err == nil {
			t.Error("a verdict with the Tron zero fulfiller validated")
		}
		d := tronTestDepositVerdict("tron:mainnet", tronZeroAddress)
		if _, err := DepositVerdictTypedData(d); err == nil {
			t.Error("typed data was built for the Tron zero escrow")
		}
		d.Signature = strings.Repeat("ab", 65)
		if err := ValidateDepositVerdictMembers(d); err == nil {
			t.Error("a deposit verdict with the Tron zero escrow validated")
		}
	})

	t.Run("empty fulfiller encodes as zero", func(t *testing.T) {
		v := tronTestVerdict("tron:mainnet", "")
		v.Outcome, v.TransactionHash = FulfillmentVerdictOutcomeNotDelivered, ""
		td, err := VerdictTypedData(v)
		if err != nil {
			t.Fatal(err)
		}
		if got := td.Message["fulfiller"]; got != "0x"+strings.Repeat("00", 20) {
			t.Errorf("empty fulfiller is %v in the message", got)
		}
	})

	t.Run("an EVM spelled address is refused on tron", func(t *testing.T) {
		if _, err := VerdictTypedData(tronTestVerdict("tron:mainnet", "0x"+hex.EncodeToString(acct))); err == nil {
			t.Error("typed data was built for a hex fulfiller on tron")
		}
	})
}

func TestTronDepositVerdictRoundTrip(t *testing.T) {
	priv, err := secp256k1.GeneratePrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	d := tronTestDepositVerdict("tron:shasta", "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t")
	digest, err := DepositVerdictSigningDigest(d)
	if err != nil {
		t.Fatal(err)
	}
	d.Signature = signSecp256k1(t, priv, digest)
	if err := ValidateDepositVerdictMembers(d); err != nil {
		t.Fatalf("ValidateDepositVerdictMembers: %v", err)
	}
	if err := VerifyDepositVerdictSignature(d, tronAddressOf(priv)); err != nil {
		t.Fatalf("a genuine Tron deposit signature was rejected: %v", err)
	}
	// The same signature under the other cluster's label must not verify.
	moved := *d
	moved.ChainId = "tron:mainnet"
	if err := VerifyDepositVerdictSignature(&moved, tronAddressOf(priv)); err == nil {
		t.Error("a shasta deposit verdict verified as a mainnet one")
	}
}

// The retired tip191 value is not a scheme this binding knows, so it fails closed everywhere.
func TestTip191SchemeIsUnrecognised(t *testing.T) {
	const tip191 = VerdictSignatureScheme("tip191-secp256k1")
	if _, ok := VerdictSignatureHexLen(tip191); ok {
		t.Error("tip191-secp256k1 has a signature length")
	}
	if _, err := verdictDigest(tip191, "x"); err == nil || !strings.Contains(err.Error(), "unrecognised") {
		t.Errorf("verdictDigest on tip191: %v", err)
	}
	priv, _ := secp256k1.GeneratePrivateKey()
	v := tronTestVerdict("tron:mainnet", tronAddressOf(priv))
	digest, err := VerdictSigningDigest(v)
	if err != nil {
		t.Fatal(err)
	}
	v.Signature = signSecp256k1(t, priv, digest)
	v.SignatureScheme = tip191
	if err := VerifyVerdictSignature(v, tronAddressOf(priv)); err == nil {
		t.Error("a verdict declaring tip191-secp256k1 verified")
	}
	if err := ValidateVerdictMembers(v); err == nil {
		t.Error("a verdict declaring tip191-secp256k1 validated")
	}
	if _, err := VerdictSigningDigest(v); err == nil {
		t.Error("a digest was derived for tip191-secp256k1")
	}
}
