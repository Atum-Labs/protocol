package pgclient

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"testing"
	"time"

	"github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/PaymentRequest/v1/bindings/go/sender-auth/senderauth"
	"github.com/stretchr/testify/require"
)

// The shared build vectors are written by the TypeScript client
// (src/stellar-payment-request-vectors.test.ts) from preparePaymentRequest. Building the same inputs
// here must give the same unsigned bytes, signing them must give the same signature, and the Go
// verifier must accept both the TypeScript-signed request and the Go-signed one. The TypeScript suite
// verifies the same signed bytes with its verifier, so each SDK's build passes the other's verifier.

type stellarBuildInput struct {
	Depositor                  string  `json:"depositor"`
	FulfillmentAmount          string  `json:"fulfillmentAmount"`
	SourceAsset                string  `json:"sourceAsset"`
	DestinationAccount         string  `json:"destinationAccount"`
	DestinationAsset           string  `json:"destinationAsset"`
	MaxSourceAmount            string  `json:"maxSourceAmount"`
	RequestID                  string  `json:"requestId"`
	QuoteDeadlineSeconds       float64 `json:"quoteDeadlineSeconds"`
	FulfillmentDeadlineSeconds float64 `json:"fulfillmentDeadlineSeconds"`
	DeadlineSeconds            float64 `json:"deadlineSeconds"`
	NowMs                      int64   `json:"nowMs"`
	LedgerCloseTime            string  `json:"ledgerCloseTime"`
	DelegateEpoch              *string `json:"delegateEpoch"`
	DelegateReader             string  `json:"delegateReader"`
	Nonce                      *string `json:"nonce"`
	SourceDefaults             struct {
		EscrowContract              string `json:"escrowContract"`
		QuoteSelector               string `json:"quoteSelector"`
		FulfillmentVerifierAccount  string `json:"fulfillmentVerifierAccount"`
		FulfillmentVerifierEndpoint string `json:"fulfillmentVerifierEndpoint"`
		FulfillmentProxy            string `json:"fulfillmentProxy"`
		DepositRequestHashVersion   int    `json:"depositRequestHashVersion"`
		DepositRequestHashVersions  []int  `json:"depositRequestHashVersions"`
	} `json:"sourceDefaults"`
	DestinationFulfillmentProxy string               `json:"destinationFulfillmentProxy"`
	Executor                    *string              `json:"executor"`
	SettlerRequirements         *SettlerRequirements `json:"settlerRequirements"`
}

type stellarBuildVectors struct {
	Builds []struct {
		Name           string            `json:"name"`
		Input          stellarBuildInput `json:"input"`
		SignerSeedByte byte              `json:"signerSeedByte"`
		Expected       struct {
			EscrowContract string `json:"escrowContract"`
			Reserver       string `json:"reserver"`
			Releaser       string `json:"releaser"`
		} `json:"expected"`
		Unsigned string `json:"unsigned"`
		Signed   string `json:"signed"`
	} `json:"builds"`
	Refusals []struct {
		Name  string            `json:"name"`
		Input stellarBuildInput `json:"input"`
	} `json:"refusals"`
}

func loadStellarBuildVectors(t *testing.T) stellarBuildVectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "..", "..", "schemas", "declarations", "PaymentRequest", "v1", "conformance", "stellar-payment-request-build-vectors.json"))
	require.NoError(t, err)
	var doc stellarBuildVectors
	require.NoError(t, json.Unmarshal(raw, &doc))
	require.NotEmpty(t, doc.Builds)
	require.NotEmpty(t, doc.Refusals)
	return doc
}

func seconds(s float64) time.Duration { return time.Duration(s * float64(time.Second)) }

func paramsOf(t *testing.T, in stellarBuildInput) StellarPaymentRequestParams {
	t.Helper()
	closeTime, err := strconv.ParseUint(in.LedgerCloseTime, 10, 64)
	require.NoError(t, err)
	p := StellarPaymentRequestParams{
		Depositor:           in.Depositor,
		FulfillmentAmount:   in.FulfillmentAmount,
		SourceAsset:         in.SourceAsset,
		DestinationAccount:  in.DestinationAccount,
		DestinationAsset:    in.DestinationAsset,
		MaxSourceAmount:     in.MaxSourceAmount,
		RequestID:           in.RequestID,
		QuoteDeadline:       seconds(in.QuoteDeadlineSeconds),
		FulfillmentDeadline: seconds(in.FulfillmentDeadlineSeconds),
		Deadline:            seconds(in.DeadlineSeconds),
		Now:                 func() time.Time { return time.UnixMilli(in.NowMs) },
		SourceDefaults: ChainDefaults{
			EscrowContract:              in.SourceDefaults.EscrowContract,
			QuoteSelector:               in.SourceDefaults.QuoteSelector,
			FulfillmentVerifierAccount:  in.SourceDefaults.FulfillmentVerifierAccount,
			FulfillmentVerifierEndpoint: in.SourceDefaults.FulfillmentVerifierEndpoint,
			FulfillmentProxy:            in.SourceDefaults.FulfillmentProxy,
			DepositRequestHashVersion:   in.SourceDefaults.DepositRequestHashVersion,
			DepositRequestHashVersions:  in.SourceDefaults.DepositRequestHashVersions,
		},
		DestinationFulfillmentProxy: in.DestinationFulfillmentProxy,
		SettlerRequirements:         in.SettlerRequirements,
		StellarClockReader: func(context.Context, string) (uint64, error) {
			return closeTime, nil
		},
	}
	if in.Executor != nil {
		p.Executor = *in.Executor
	}
	if in.Nonce != nil {
		n, ok := new(big.Int).SetString(*in.Nonce, 10)
		require.True(t, ok)
		p.Nonce = n
	}
	if in.DelegateEpoch != nil {
		e, err := strconv.ParseUint(*in.DelegateEpoch, 10, 64)
		require.NoError(t, err)
		p.StellarDelegateEpoch = &e
	}
	if in.DelegateReader == "none" {
		p.StellarDelegateEpochReader = func(context.Context, StellarDelegateQuery) (uint64, bool, error) {
			return 0, false, nil
		}
	}
	return p
}

func TestStellarBuildMatchesTheTypeScriptBuildByteForByte(t *testing.T) {
	for _, v := range loadStellarBuildVectors(t).Builds {
		t.Run(v.Name, func(t *testing.T) {
			got, err := BuildStellarPaymentRequestJSON(context.Background(), paramsOf(t, v.Input))
			require.NoError(t, err)
			require.Equal(t, v.Unsigned, string(got))
		})
	}
}

func TestStellarBuildSignsToTheTypeScriptSignatureAndBothVerify(t *testing.T) {
	for _, v := range loadStellarBuildVectors(t).Builds {
		t.Run(v.Name, func(t *testing.T) {
			expect := senderauth.VerifyPaymentRequestExpectations{
				Expectations: senderauth.Expectations{
					EscrowContract: v.Expected.EscrowContract,
					Reserver:       v.Expected.Reserver,
					Releaser:       v.Expected.Releaser,
				},
				DepositRequestHashV2Mode: senderauth.DepositRequestHashV2Enforce,
			}

			// Built by TypeScript, verified by Go.
			_, err := senderauth.VerifyPaymentRequestJSON([]byte(v.Signed), expect)
			require.NoError(t, err)

			// Built and signed by Go, verified by Go.
			req, err := BuildStellarPaymentRequest(context.Background(), paramsOf(t, v.Input))
			require.NoError(t, err)
			signer, err := senderauth.LocalKeySigner("stellar:testnet", hex.EncodeToString(bytes.Repeat([]byte{v.SignerSeedByte}, 32)))
			require.NoError(t, err)
			require.NoError(t, SignSenderAuth(req, signer))
			signed, err := json.Marshal(req)
			require.NoError(t, err)
			result, err := senderauth.VerifyPaymentRequestJSON(signed, expect)
			require.NoError(t, err)
			require.Equal(t, v.Input.MaxSourceAmount, result.Results[0].Amount)

			// The Go signature and delegate are the TypeScript ones: ed25519 is deterministic, so equal
			// signatures over byte-identical unsigned requests are the same signed request.
			var tsSigned PaymentRequest
			require.NoError(t, json.Unmarshal([]byte(v.Signed), &tsSigned))
			require.Equal(t, tsSigned.SenderAuth.SignedMessages[0].Signature, req.SenderAuth.SignedMessages[0].Signature)
			require.Equal(t, tsSigned.SenderAuth.SignedMessages[0].Payload, req.SenderAuth.SignedMessages[0].Payload)
		})
	}
}

// A build with no usable delegate epoch is refused before anything is built or signed, as the
// TypeScript suite refuses the same vectors.
func TestStellarBuildRefusesTheSharedRefusals(t *testing.T) {
	for _, v := range loadStellarBuildVectors(t).Refusals {
		t.Run(v.Name, func(t *testing.T) {
			req, err := BuildStellarPaymentRequest(context.Background(), paramsOf(t, v.Input))
			require.Error(t, err)
			require.Nil(t, req)
			require.True(t, errors.Is(err, ErrStellarDelegateEpochRequired) || errors.Is(err, ErrNoStellarDelegate), "got %v", err)
		})
	}
}

func baseStellarParams(t *testing.T) StellarPaymentRequestParams {
	t.Helper()
	return paramsOf(t, loadStellarBuildVectors(t).Builds[0].Input)
}

func TestStellarBuildRefusesAMissingDelegateEpoch(t *testing.T) {
	p := baseStellarParams(t)
	p.StellarDelegateEpoch = nil
	_, err := BuildStellarPaymentRequestJSON(context.Background(), p)
	require.ErrorIs(t, err, ErrStellarDelegateEpochRequired)
}

func TestStellarBuildReadsTheEpochThroughAReader(t *testing.T) {
	p := baseStellarParams(t)
	want, err := BuildStellarPaymentRequestJSON(context.Background(), p)
	require.NoError(t, err)
	epoch := *p.StellarDelegateEpoch
	p.StellarDelegateEpoch = nil
	var asked StellarDelegateQuery
	p.StellarDelegateEpochReader = func(_ context.Context, q StellarDelegateQuery) (uint64, bool, error) {
		asked = q
		return epoch, true, nil
	}
	got, err := BuildStellarPaymentRequestJSON(context.Background(), p)
	require.NoError(t, err)
	require.Equal(t, string(want), string(got))
	require.Equal(t, p.SourceDefaults.EscrowContract, asked.Escrow)
	require.Equal(t, p.Depositor, asked.Depositor)
	require.Equal(t, DefaultStellarRPCURLs["testnet"], asked.RPCURL)
}

func TestStellarBuildRefusesAnUnusableDelegateRecord(t *testing.T) {
	p := baseStellarParams(t)
	p.StellarDelegateEpoch = nil
	issuedAt, err := p.StellarClockReader(context.Background(), "")
	require.NoError(t, err)
	record := StellarDelegateRecord{
		Epoch:             3,
		DelegateSigner:    p.Depositor,
		RemainingCapacity: big.NewInt(1),
		MaxTransferSize:   big.NewInt(1),
		Expiration:        issuedAt + 3600,
	}
	cases := map[string]func(r *StellarDelegateRecord, p *StellarPaymentRequestParams){
		"usable":      func(*StellarDelegateRecord, *StellarPaymentRequestParams) {},
		"expired":     func(r *StellarDelegateRecord, _ *StellarPaymentRequestParams) { r.Expiration = issuedAt },
		"no capacity": func(r *StellarDelegateRecord, _ *StellarPaymentRequestParams) { r.RemainingCapacity = big.NewInt(0) },
		"other signer": func(_ *StellarDelegateRecord, p *StellarPaymentRequestParams) {
			p.StellarSigningKey = p.SourceDefaults.QuoteSelector
		},
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			r, q := record, p
			mutate(&r, &q)
			q.StellarDelegateRecordReader = func(context.Context, StellarDelegateQuery) (*StellarDelegateRecord, error) { return &r, nil }
			_, err := BuildStellarPaymentRequestJSON(context.Background(), q)
			if name == "usable" {
				require.NoError(t, err)
				return
			}
			require.ErrorContains(t, err, "delegate")
		})
	}
}

func TestStellarBuildFallsBackToTheLocalClockWhenTheLedgerReadFails(t *testing.T) {
	p := baseStellarParams(t)
	p.StellarClockReader = func(context.Context, string) (uint64, error) { return 0, errors.New("down") }
	p.Now = time.Now
	before := uint64(time.Now().Unix()) - 45
	req, err := BuildStellarPaymentRequest(context.Background(), p)
	require.NoError(t, err)
	var prehash struct {
		IssuedAt string `json:"issued_at"`
	}
	require.NoError(t, json.Unmarshal([]byte(req.SenderAuth.SignedMessages[0].MessagePrehash), &prehash))
	issuedAt, err := strconv.ParseUint(prehash.IssuedAt, 10, 64)
	require.NoError(t, err)
	require.GreaterOrEqual(t, issuedAt, before)
	require.LessOrEqual(t, issuedAt, uint64(time.Now().Unix())-45)
}

func TestStellarBuildRefusesBadInputsBeforeAnyRead(t *testing.T) {
	cases := map[string]func(p *StellarPaymentRequestParams){
		"originator executor":   func(p *StellarPaymentRequestParams) { p.Executor = "originator" },
		"originator deposit":    func(p *StellarPaymentRequestParams) { p.Executor = map[string]interface{}{"deposit": "originator"} },
		"unpayable destination": func(p *StellarPaymentRequestParams) { p.DestinationAccount = "not-an-account" },
		"no cap":                func(p *StellarPaymentRequestParams) { p.MaxSourceAmount = "" },
		"non-canonical cap":     func(p *StellarPaymentRequestParams) { p.MaxSourceAmount = "0100" },
		"no request id":         func(p *StellarPaymentRequestParams) { p.RequestID = "" },
		"bad request id":        func(p *StellarPaymentRequestParams) { p.RequestID = "a b" },
		"quote after fulfill":   func(p *StellarPaymentRequestParams) { p.QuoteDeadline = p.FulfillmentDeadline },
		"evm source": func(p *StellarPaymentRequestParams) {
			p.SourceAsset = "eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
		},
		"deposit deadline before settlement": func(p *StellarPaymentRequestParams) { p.Deadline = time.Second },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			p := baseStellarParams(t)
			mutate(&p)
			reads := 0
			p.StellarClockReader = func(context.Context, string) (uint64, error) { reads++; return 2051222396, nil }
			_, err := BuildStellarPaymentRequestJSON(context.Background(), p)
			require.Error(t, err)
			if name != "deposit deadline before settlement" {
				require.Zero(t, reads, "refused before the ledger read")
			}
		})
	}
}

// PaymentRequestVersion is the canonical binding's Version, which this module does not import.
func TestPaymentRequestVersionIsTheCanonicalVersion(t *testing.T) {
	src, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "..", "declarations", "PaymentRequest", "v1", "bindings", "go", "version.go"))
	require.NoError(t, err)
	m := regexp.MustCompile(`const Version = "([^"]+)"`).FindSubmatch(src)
	require.NotNil(t, m)
	require.Equal(t, string(m[1]), PaymentRequestVersion)
}
