package pgclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	generated "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/PaymentRequest/v1/bindings/go/generated"
	"github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/PaymentRequest/v1/bindings/go/sender-auth/senderauth"
	chainaddress "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/common/chain-address/go"
)

// PaymentRequestVersion is the PaymentRequest version this package emits: the canonical Version of
// schemas/declarations/PaymentRequest/v1/bindings/go, which the TypeScript client emits as
// PAYMENT_REQUEST_VERSION. A test fails when the two differ.
const PaymentRequestVersion = "1.3"

// DefaultQuoteDeadline and DefaultFulfillmentDeadline are the windows BuildStellarPaymentRequest
// uses when the caller gives none: the API description's defaults for quote_deadline_seconds and
// fulfillment_deadline_seconds, as the TypeScript client's DEFAULT_PAYMENT_QUOTE_DEADLINE_SECONDS
// and DEFAULT_FULFILLMENT_DEADLINE_SECONDS.
const (
	DefaultQuoteDeadline       = 3 * time.Second
	DefaultFulfillmentDeadline = 300 * time.Second
)

// The Stellar timing constants, each the TypeScript client's of the same name.
const (
	// StellarClockRPCTimeout bounds the latest-ledger read; past it the local clock is used.
	StellarClockRPCTimeout = 2 * time.Second
	// StellarIssuedAtFallbackSkew back-dates the local clock when the latest-ledger read fails.
	StellarIssuedAtFallbackSkew = 45 * time.Second
	// StellarDelegateRPCTimeout is the timeout handed to a delegate reader.
	StellarDelegateRPCTimeout = 5 * time.Second
)

// DefaultStellarRPCURLs is the public Soroban RPC per CAIP-2 reference. Only the test network has an
// open endpoint; the public network's is run by providers, so it, and a standalone network, need
// StellarPaymentRequestParams.StellarRPCURL.
var DefaultStellarRPCURLs = map[string]string{
	"testnet": "https://soroban-testnet.stellar.org",
}

// ErrStellarDelegateEpochRequired is the refusal of a Stellar build with no delegate epoch and no
// reader for it. The deposit digest commits to the epoch of the payer's delegate record, so it is
// never guessed and nothing is built or signed without it. errors.Is matches it.
var ErrStellarDelegateEpochRequired = errors.New("pgclient: a Stellar deposit needs the payer's delegate epoch: pass StellarDelegateEpoch (from the escrow's get_delegate, or what create_delegate returned), or a StellarDelegateEpochReader or StellarDelegateRecordReader")

// ErrNoStellarDelegate is the refusal of a Stellar build whose reader found no delegate record for
// the payer and token. errors.Is matches it.
var ErrNoStellarDelegate = errors.New("pgclient: the payer has no Stellar delegate registered")

// ChainDefaults are one chain's gateway defaults (GET /v1/defaults), as the TypeScript client's
// ChainDefaults. The source chain's escrow, quote selector and fulfillment verifier are signed into
// the deposit, so they must be the source chain's.
type ChainDefaults struct {
	EscrowContract              string
	QuoteSelector               string
	FulfillmentVerifierAccount  string
	FulfillmentVerifierEndpoint string
	FulfillmentProxy            string
	// DepositRequestHashVersion and DepositRequestHashVersions say which depositRequestHash the
	// deposit signs: v2 when DepositRequestHashVersions lists 2 (or, when it is nil,
	// DepositRequestHashVersion is 2), v1 otherwise.
	DepositRequestHashVersion  int
	DepositRequestHashVersions []int
}

// SettlerRequirements is the optional settler allow and deny list of a PaymentRequest.
type SettlerRequirements = generated.SchemaJsonSettlerRequirements

// StellarDelegateQuery is what a delegate reader is asked for.
type StellarDelegateQuery struct {
	RPCURL string
	// Escrow is the escrow's C... contract id, from the source chain's defaults.
	Escrow string
	// Depositor is the payer's G... or C... account.
	Depositor string
	// Token is the SEP-41 token's C... contract id.
	Token   string
	Timeout time.Duration
}

// StellarDelegateRecord is the escrow's Delegate record for a (depositor, token), as get_delegate
// returns it.
type StellarDelegateRecord struct {
	// Epoch is 1 for the first record of the pair and +1 for each re-creation.
	Epoch uint64
	// DelegateSigner is the G... strkey of the key whose signature the escrow accepts.
	DelegateSigner    string
	RemainingCapacity *big.Int
	MaxTransferSize   *big.Int
	// Expiration is ledger time in Unix seconds; the delegate is usable while the ledger is below it.
	Expiration uint64
}

// StellarLedgerCloseTimeReader reads the latest closed ledger's close time (Unix seconds).
type StellarLedgerCloseTimeReader func(ctx context.Context, rpcURL string) (uint64, error)

// StellarDelegateEpochReader reads the delegate record's epoch; found is false when no live record
// exists for the pair. A reader that cannot answer returns an error; it must not guess.
type StellarDelegateEpochReader func(ctx context.Context, query StellarDelegateQuery) (epoch uint64, found bool, err error)

// StellarDelegateRecordReader reads the whole delegate record, nil when none exists for the pair. It
// lets the build refuse a record the escrow would reject at deposit.
type StellarDelegateRecordReader func(ctx context.Context, query StellarDelegateQuery) (*StellarDelegateRecord, error)

// StellarPaymentRequestParams are the inputs of BuildStellarPaymentRequest, each the TypeScript
// preparePaymentRequest parameter of the same name. The gateway defaults are the caller's to supply:
// this package has no gateway HTTP client, so there is no /v1/defaults fetch.
type StellarPaymentRequestParams struct {
	// Depositor is the payer's source-chain account.
	Depositor string
	// FulfillmentAmount is what the beneficiary receives, in the destination token's atomic units.
	FulfillmentAmount string
	// SourceAsset is the CAIP-19 source asset, stellar:<network>/sep41:<C... token>.
	SourceAsset string
	// DestinationAccount is the beneficiary's account on the destination chain.
	DestinationAccount string
	// DestinationAsset is the CAIP-19 destination asset.
	DestinationAsset string
	// MaxSourceAmount is the most the payer authorizes the escrow to take, in the source token's
	// atomic units. Required.
	MaxSourceAmount string
	// RequestID is the idempotency key that seeds the deterministic deposit nonce: one per logical
	// payment, reused on retry.
	RequestID           string
	SettlerRequirements *SettlerRequirements
	// QuoteDeadline and FulfillmentDeadline are the windows from now; zero means the default.
	QuoteDeadline       time.Duration
	FulfillmentDeadline time.Duration
	// Deadline is the deposit's validity from now; zero means one second past fulfillment_deadline.
	// It must not end before fulfillment_deadline.
	Deadline time.Duration
	// Now is the clock the deadlines are stamped from; nil means time.Now. It is read after the
	// chain reads, so their latency does not shorten the quote window.
	Now func() time.Time
	// Nonce overrides the deposit nonce, which is otherwise DeterministicStellarNonce(RequestID,
	// Depositor).
	Nonce *big.Int
	// SourceDefaults are the source chain's gateway defaults.
	SourceDefaults ChainDefaults
	// DestinationFulfillmentProxy is the destination chain's fulfillment proxy. Required.
	DestinationFulfillmentProxy string
	// Executor is "settler", or the split {deposit, reserve, fulfill} object; nil leaves it off the
	// request. An originator-executed deposit is refused: it carries no sender_auth.
	Executor interface{}
	// StellarRPCURL overrides DefaultStellarRPCURLs for the source network.
	StellarRPCURL string
	// StellarClockReader replaces the default latest-ledger read.
	StellarClockReader StellarLedgerCloseTimeReader
	// StellarDelegateEpoch is the payer's delegate epoch, from 1 to 2^64-1. When set, no reader runs.
	StellarDelegateEpoch *uint64
	// StellarDelegateEpochReader reads the epoch when StellarDelegateEpoch is nil.
	StellarDelegateEpochReader StellarDelegateEpochReader
	// StellarDelegateRecordReader reads the whole record when neither of the above is set, and the
	// record is checked (expiry, capacity, signer) before anything is built.
	StellarDelegateRecordReader StellarDelegateRecordReader
	// StellarSigningKey, when set, is the G... key that will sign; a read record registering another
	// key is refused.
	StellarSigningKey string
}

// BuildStellarPaymentRequest builds a signing-ready PaymentRequest paying from a Stellar source: the
// body with the corridor's defaults and both deadlines, and sender_auth carrying the escrow's deposit
// digest (message) and its eleven-member prehash with an empty signature. Sign it with
// SignSenderAuth. It is the Go counterpart of the TypeScript client's preparePaymentRequest for a
// Stellar source, with the same checks in the same order; BuildStellarPaymentRequestJSON returns the
// same request as the bytes the TypeScript client serializes.
//
// issued_at is the latest closed ledger's close time (the escrow requires issued_at at or before
// ledger time), read with StellarClockReader or the network's default Soroban RPC, and the local
// clock less StellarIssuedAtFallbackSkew when that read fails. The delegate epoch is supplied or
// read, never defaulted: with neither, ErrStellarDelegateEpochRequired is returned before anything is
// built. Other source chains are refused.
func BuildStellarPaymentRequest(ctx context.Context, p StellarPaymentRequestParams) (*PaymentRequest, error) {
	body, err := BuildStellarPaymentRequestJSON(ctx, p)
	if err != nil {
		return nil, err
	}
	var req PaymentRequest
	if err := json.Unmarshal(body, &req); err != nil {
		return nil, fmt.Errorf("pgclient: reading the built request: %w", err)
	}
	return &req, nil
}

// BuildStellarPaymentRequestJSON is BuildStellarPaymentRequest returning the request as JSON, with
// members in the order the TypeScript client emits them and deadlines in its millisecond RFC 3339
// form, so the same inputs give the same bytes in both languages. A split executor's members are
// emitted in alphabetical order.
func BuildStellarPaymentRequestJSON(ctx context.Context, p StellarPaymentRequestParams) ([]byte, error) {
	if isOriginatorDeposit(p.Executor) {
		return nil, errors.New("pgclient: BuildStellarPaymentRequest builds an escrow deposit the payer signs; an originator-executed deposit carries no sender_auth")
	}
	destination, err := parseAssetIdentifier(p.DestinationAsset)
	if err != nil {
		return nil, err
	}
	if _, err := chainaddress.Validate(destination.chainID, p.DestinationAccount); err != nil {
		return nil, fmt.Errorf("pgclient: destination account: %w", err)
	}
	quoteWindow, fulfillmentWindow, err := deadlineWindows(p.QuoteDeadline, p.FulfillmentDeadline)
	if err != nil {
		return nil, err
	}
	if !canonicalPositiveInteger.MatchString(p.MaxSourceAmount) {
		if p.MaxSourceAmount == "" {
			return nil, fmt.Errorf("pgclient: MaxSourceAmount is required to pay from %s to %s: it is the most the payer authorizes the escrow to take, in the source token's smallest units", p.SourceAsset, p.DestinationAsset)
		}
		return nil, fmt.Errorf("pgclient: MaxSourceAmount must be a positive base-10 integer in the source token's smallest units, got %q", p.MaxSourceAmount)
	}
	source, err := parseAssetIdentifier(p.SourceAsset)
	if err != nil {
		return nil, err
	}
	if p.RequestID == "" {
		return nil, errors.New("pgclient: RequestID is required: it is the idempotency key that seeds the deterministic deposit nonce; supply a stable id per logical payment and reuse it on retry")
	}
	if !requestIDPattern.MatchString(p.RequestID) {
		return nil, fmt.Errorf("pgclient: RequestID %q does not match %s: use 1 to 128 ASCII letters, digits, '.', '_' or '-'", p.RequestID, requestIDPattern.String())
	}
	if source.namespace != "stellar" {
		return nil, fmt.Errorf("pgclient: BuildStellarPaymentRequest builds a Stellar deposit; the source %s is on %s", p.SourceAsset, source.chainID)
	}
	if p.DestinationFulfillmentProxy == "" {
		return nil, errors.New("pgclient: DestinationFulfillmentProxy is required: the destination chain's fulfillment proxy, from its /v1/defaults")
	}
	hashVersion, err := depositRequestHashVersionToSign(p.SourceDefaults)
	if err != nil {
		return nil, err
	}

	issuedAt := resolveStellarIssuedAt(ctx, source, p)
	epoch, record, err := resolveStellarDelegate(ctx, source, p)
	if err != nil {
		return nil, err
	}
	if record != nil {
		if err := assertStellarDelegateUsable(*record, p.Depositor, issuedAt, p.StellarSigningKey); err != nil {
			return nil, err
		}
	}

	// Read only now, after the chain reads, as in TypeScript. Its clock has millisecond resolution.
	nowFn := p.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn().UTC().Truncate(time.Millisecond)
	quoteDeadline := now.Add(quoteWindow)
	fulfillmentDeadline := now.Add(fulfillmentWindow)
	var depositDeadline uint64
	if p.Deadline != 0 {
		depositDeadline = uint64(ceilSeconds(now.UnixMilli())) + uint64(math.Ceil(p.Deadline.Seconds()))
		if int64(depositDeadline)*1000 < fulfillmentDeadline.UnixMilli() {
			return nil, fmt.Errorf("pgclient: Deadline (%s) expires the deposit before settlement (FulfillmentDeadline): pass a Deadline at least as long as FulfillmentDeadline, or leave it zero to derive it from fulfillment_deadline", p.Deadline)
		}
	} else {
		depositDeadline = uint64(floorSeconds(fulfillmentDeadline.UnixMilli())) + 1
	}

	nonce := p.Nonce
	if nonce == nil {
		n, err := senderauth.DeterministicStellarNonce(p.RequestID, p.Depositor)
		if err != nil {
			return nil, err
		}
		nonce = new(big.Int).SetUint64(n)
	}

	body := requestBody{
		Version:               PaymentRequestVersion,
		RequestID:             p.RequestID,
		Source:                ownedAsset{AssetIdentifier: source.normalized, Account: p.Depositor},
		Destination:           []ownedAsset{{AssetIdentifier: destination.normalized, Account: p.DestinationAccount}},
		FulfillmentAmount:     p.FulfillmentAmount,
		MaxSourceAmount:       p.MaxSourceAmount,
		QuoteDeadline:         isoMillis(quoteDeadline),
		FulfillmentDeadline:   isoMillis(fulfillmentDeadline),
		EscrowContractAddress: p.SourceDefaults.EscrowContract,
		QuoteSelector:         p.SourceDefaults.QuoteSelector,
		FulfillmentVerifier: fulfillmentVerifier{
			Account:  p.SourceDefaults.FulfillmentVerifierAccount,
			Endpoint: p.SourceDefaults.FulfillmentVerifierEndpoint,
		},
		FulfillmentProxy:    p.DestinationFulfillmentProxy,
		Executor:            p.Executor,
		SettlerRequirements: p.SettlerRequirements,
	}
	// The body is final before the deposit is built: v2 hashes its terms, so the deposit signs
	// exactly this body and sender_auth is the only member added after.
	unsigned, err := marshalOrdered(body)
	if err != nil {
		return nil, err
	}
	adapter, err := senderauth.GetChainAdapter(source.chainID)
	if err != nil {
		return nil, err
	}
	auth, err := adapter.BuildAuthMessage(senderauth.BuildParams{
		SourceAsset:     source.normalized,
		Depositor:       p.Depositor,
		MaxSourceAmount: p.MaxSourceAmount,
		SourceDefaults: senderauth.ChainDefaults{
			EscrowContract:              p.SourceDefaults.EscrowContract,
			QuoteSelector:               p.SourceDefaults.QuoteSelector,
			FulfillmentVerifierAccount:  p.SourceDefaults.FulfillmentVerifierAccount,
			FulfillmentVerifierEndpoint: p.SourceDefaults.FulfillmentVerifierEndpoint,
			FulfillmentProxy:            p.SourceDefaults.FulfillmentProxy,
		},
		PaymentRequestJSON:        unsigned,
		DepositRequestHashVersion: hashVersion,
		Deadline:                  new(big.Int).SetUint64(depositDeadline),
		Nonce:                     nonce,
		IssuedAt:                  &issuedAt,
		DelegateEpoch:             &epoch,
	})
	if err != nil {
		return nil, err
	}
	body.SenderAuth = &senderAuthBody{
		MessageScheme: string(auth.MessageScheme),
		SignedMessages: []signedMessageBody{{
			Message:        auth.MessageHash,
			MessagePrehash: auth.MessagePrehash,
			Signature:      "",
		}},
	}
	return marshalOrdered(body)
}

// The request in the TypeScript client's member order. encoding/json emits struct fields in
// declaration order, so this order is the wire order.
type requestBody struct {
	Version               string               `json:"version"`
	RequestID             string               `json:"request_id"`
	Source                ownedAsset           `json:"source"`
	Destination           []ownedAsset         `json:"destination"`
	FulfillmentAmount     string               `json:"fulfillment_amount"`
	MaxSourceAmount       string               `json:"max_source_amount"`
	QuoteDeadline         string               `json:"quote_deadline"`
	FulfillmentDeadline   string               `json:"fulfillment_deadline"`
	EscrowContractAddress string               `json:"escrow_contract_address"`
	QuoteSelector         string               `json:"quote_selector"`
	FulfillmentVerifier   fulfillmentVerifier  `json:"fulfillment_verifier"`
	FulfillmentProxy      string               `json:"fulfillment_proxy"`
	Executor              interface{}          `json:"executor,omitempty"`
	SettlerRequirements   *SettlerRequirements `json:"settler_requirements,omitempty"`
	SenderAuth            *senderAuthBody      `json:"sender_auth,omitempty"`
}

type ownedAsset struct {
	AssetIdentifier string `json:"asset_identifier"`
	Account         string `json:"account"`
}

type fulfillmentVerifier struct {
	Account  string `json:"account"`
	Endpoint string `json:"endpoint"`
}

type senderAuthBody struct {
	MessageScheme  string              `json:"message_scheme"`
	SignedMessages []signedMessageBody `json:"signed_messages"`
}

type signedMessageBody struct {
	Message        string `json:"message"`
	MessagePrehash string `json:"message_prehash"`
	Signature      string `json:"signature"`
}

// marshalOrdered serializes as JSON.stringify does: no HTML escaping and no trailing newline.
func marshalOrdered(v interface{}) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// isoMillis is JavaScript's Date.prototype.toISOString.
func isoMillis(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func floorSeconds(ms int64) int64 {
	if ms >= 0 {
		return ms / 1000
	}
	return -((-ms + 999) / 1000)
}

func ceilSeconds(ms int64) int64 { return -floorSeconds(-ms) }

func isOriginatorDeposit(executor interface{}) bool {
	switch e := executor.(type) {
	case string:
		return e == "originator"
	case map[string]interface{}:
		return e["deposit"] == "originator"
	case map[string]string:
		return e["deposit"] == "originator"
	}
	return false
}

func deadlineWindows(quote, fulfillment time.Duration) (time.Duration, time.Duration, error) {
	fulfillmentSource := ""
	if quote == 0 {
		quote = DefaultQuoteDeadline
	}
	if fulfillment == 0 {
		fulfillment = DefaultFulfillmentDeadline
		fulfillmentSource = ", the default"
	}
	if quote < 0 || fulfillment < 0 {
		return 0, 0, errors.New("pgclient: QuoteDeadline and FulfillmentDeadline must be positive")
	}
	if quote >= fulfillment {
		return 0, 0, fmt.Errorf("pgclient: QuoteDeadline (%s) must be strictly less than FulfillmentDeadline (%s%s): the gateway rejects a quote_deadline that is not before fulfillment_deadline; when you raise QuoteDeadline, raise FulfillmentDeadline by the same amount", quote, fulfillment, fulfillmentSource)
	}
	return quote, fulfillment, nil
}

// depositRequestHashVersionToSign is the TypeScript client's function of the same name over
// depositRequestHashVersionsOf: v2 when the gateway lists it, v1 otherwise.
func depositRequestHashVersionToSign(d ChainDefaults) (int, error) {
	published := d.DepositRequestHashVersions
	if published == nil {
		if d.DepositRequestHashVersion == 2 {
			return 2, nil
		}
		return 1, nil
	}
	if len(published) == 0 {
		return 0, errors.New("pgclient: DepositRequestHashVersions must be a non-empty list of positive integers")
	}
	has := map[int]bool{}
	for _, v := range published {
		if v < 1 {
			return 0, fmt.Errorf("pgclient: DepositRequestHashVersions must be a non-empty list of positive integers, not %v", published)
		}
		has[v] = true
	}
	switch {
	case has[2]:
		return 2, nil
	case has[1]:
		return 1, nil
	}
	return 0, fmt.Errorf("pgclient: the gateway accepts depositRequestHash versions %v for this chain, none of which this build signs", published)
}

func resolveStellarRPCURL(source parsedAsset, override string) string {
	if override != "" {
		return override
	}
	return DefaultStellarRPCURLs[source.reference]
}

// resolveStellarIssuedAt is the TypeScript resolveStellarIssuedAt: the latest closed ledger's close
// time, or the local clock less StellarIssuedAtFallbackSkew when no RPC is known or the read fails.
func resolveStellarIssuedAt(ctx context.Context, source parsedAsset, p StellarPaymentRequestParams) uint64 {
	if rpcURL := resolveStellarRPCURL(source, p.StellarRPCURL); rpcURL != "" {
		reader := p.StellarClockReader
		if reader == nil {
			reader = ReadLatestLedgerCloseTime
		}
		readCtx, cancel := context.WithTimeout(ctx, StellarClockRPCTimeout)
		closeTime, err := reader(readCtx, rpcURL)
		cancel()
		if err == nil {
			return closeTime
		}
	}
	return uint64(time.Now().Unix() - int64(StellarIssuedAtFallbackSkew/time.Second))
}

// ReadLatestLedgerCloseTime is the default StellarLedgerCloseTimeReader: Soroban RPC getLatestLedger,
// whose closeTime is the close time in seconds.
func ReadLatestLedgerCloseTime(ctx context.Context, rpcURL string) (uint64, error) {
	payload := []byte(`{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}`)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, rpcURL, bytes.NewReader(payload))
	if err != nil {
		return 0, err
	}
	req.Header.Set("content-type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return 0, fmt.Errorf("pgclient: Stellar RPC %s returned HTTP %d", rpcURL, res.StatusCode)
	}
	var body struct {
		Result struct {
			CloseTime json.RawMessage `json:"closeTime"`
		} `json:"result"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		return 0, err
	}
	text := strings.Trim(string(body.Result.CloseTime), `"`)
	seconds, err := strconv.ParseUint(text, 10, 64)
	if err != nil || seconds == 0 {
		return 0, errors.New("pgclient: Stellar getLatestLedger closeTime is missing or not a positive integer")
	}
	return seconds, nil
}

// resolveStellarDelegate is the TypeScript resolveStellarDelegate: the caller's epoch (no read), else
// the epoch reader (no record), else the record reader. Unlike TypeScript there is no built-in
// record read over the RPC, so with none of the three the build is refused.
func resolveStellarDelegate(ctx context.Context, source parsedAsset, p StellarPaymentRequestParams) (uint64, *StellarDelegateRecord, error) {
	if p.StellarDelegateEpoch != nil {
		if *p.StellarDelegateEpoch == 0 {
			return 0, nil, fmt.Errorf("%w: StellarDelegateEpoch must be an integer from 1 to 2^64-1", ErrStellarDelegateEpochRequired)
		}
		return *p.StellarDelegateEpoch, nil, nil
	}
	if p.StellarDelegateEpochReader == nil && p.StellarDelegateRecordReader == nil {
		return 0, nil, ErrStellarDelegateEpochRequired
	}
	rpcURL := resolveStellarRPCURL(source, p.StellarRPCURL)
	if rpcURL == "" {
		return 0, nil, fmt.Errorf("pgclient: no Soroban RPC is known for %s: pass StellarRPCURL, or StellarDelegateEpoch", source.chainID)
	}
	query := StellarDelegateQuery{
		RPCURL:    rpcURL,
		Escrow:    p.SourceDefaults.EscrowContract,
		Depositor: p.Depositor,
		Token:     source.tokenAddress,
		Timeout:   StellarDelegateRPCTimeout,
	}
	noDelegate := fmt.Errorf("%w: %s has no delegate registered for token %s at escrow %s: the payer must call create_delegate (and approve the escrow on the token) before a deposit can be signed", ErrNoStellarDelegate, p.Depositor, source.tokenAddress, query.Escrow)
	if p.StellarDelegateEpochReader != nil {
		epoch, found, err := p.StellarDelegateEpochReader(ctx, query)
		if err != nil {
			return 0, nil, err
		}
		if !found {
			return 0, nil, noDelegate
		}
		if epoch == 0 {
			return 0, nil, errors.New("pgclient: the delegate epoch read from the escrow must be an integer from 1 to 2^64-1")
		}
		return epoch, nil, nil
	}
	record, err := p.StellarDelegateRecordReader(ctx, query)
	if err != nil {
		return 0, nil, err
	}
	if record == nil {
		return 0, nil, noDelegate
	}
	if record.Epoch == 0 {
		return 0, nil, errors.New("pgclient: the delegate epoch read from the escrow must be an integer from 1 to 2^64-1")
	}
	return record.Epoch, record, nil
}

// assertStellarDelegateUsable is the TypeScript function of the same name: it refuses a record the
// escrow would not accept a deposit under, before the payer signs.
func assertStellarDelegateUsable(record StellarDelegateRecord, depositor string, issuedAt uint64, signerKey string) error {
	if record.Expiration <= issuedAt {
		return fmt.Errorf("pgclient: the Stellar delegate for %s expired at %d (issued_at is %d): the payer must create a new delegate before a deposit can be signed", depositor, record.Expiration, issuedAt)
	}
	if record.RemainingCapacity == nil || record.RemainingCapacity.Sign() <= 0 {
		return fmt.Errorf("pgclient: the Stellar delegate for %s has no capacity left (renounced or spent): the payer must create a new delegate before a deposit can be signed", depositor)
	}
	if signerKey != "" && signerKey != record.DelegateSigner {
		return fmt.Errorf("pgclient: the key signing is %s, but the delegate registered for %s is %s: the escrow would refuse the deposit", signerKey, depositor, record.DelegateSigner)
	}
	return nil
}

var (
	canonicalPositiveInteger = regexp.MustCompile(`^[1-9][0-9]*$`)
	requestIDPattern         = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)

	assetNamespacePattern  = regexp.MustCompile(`^[a-z0-9]+$`)
	chainReferencePattern  = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)
	assetTypePattern       = regexp.MustCompile(`^[a-z0-9-]{3,8}$`)
	assetReferencePattern  = regexp.MustCompile(`^[-.%a-zA-Z0-9]{1,128}$`)
	tokenIDPattern         = regexp.MustCompile(`^[-.%a-zA-Z0-9]{1,78}$`)
	evmAddressPattern      = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	eip155ReferencePattern = regexp.MustCompile(`^[0-9]+$`)
)

type parsedAsset struct {
	chainID, namespace, reference, tokenAddress, normalized string
}

// parseAssetIdentifier is the TypeScript client's parseAssetIdentifier: it checks a CAIP-19 asset
// and normalizes it (lower-case namespace, asset type, and Tron reference), as the request carries it.
func parseAssetIdentifier(value string) (parsedAsset, error) {
	shapeErr := fmt.Errorf("pgclient: invalid asset identifier %q: expected CAIP-19 \"<chain>/<type>:<address>\", e.g. eip155:421614/erc20:<address>", value)
	tokenErr := fmt.Errorf("pgclient: invalid token address in asset %q", value)
	chainPart, assetPart, ok := strings.Cut(value, "/")
	if !ok {
		return parsedAsset{}, shapeErr
	}
	segments := strings.Split(chainPart, ":")
	if len(segments) != 2 {
		return parsedAsset{}, shapeErr
	}
	namespace := strings.ToLower(segments[0])
	reference := segments[1]
	if namespace == "tron" {
		reference = strings.ToLower(reference)
	}
	if !assetNamespacePattern.MatchString(namespace) || !chainReferencePattern.MatchString(reference) {
		return parsedAsset{}, shapeErr
	}
	if namespace == "eip155" && !eip155ReferencePattern.MatchString(reference) {
		return parsedAsset{}, fmt.Errorf("pgclient: invalid eip155 chain id %q in asset %q: an eip155 chain id is decimal", reference, value)
	}
	assetType, rest, ok := strings.Cut(assetPart, ":")
	if !ok {
		return parsedAsset{}, tokenErr
	}
	assetType = strings.ToLower(assetType)
	token, tokenID, hasTokenID := strings.Cut(rest, "/")
	if !assetTypePattern.MatchString(assetType) || !assetReferencePattern.MatchString(token) || (hasTokenID && !tokenIDPattern.MatchString(tokenID)) {
		return parsedAsset{}, tokenErr
	}
	if assetType == "slip44" {
		return parsedAsset{}, fmt.Errorf("pgclient: asset %q is a native asset (slip44) and has no contract to deposit", value)
	}
	if namespace == "eip155" {
		if !evmAddressPattern.MatchString(token) {
			return parsedAsset{}, tokenErr
		}
		hexPart := token[2:]
		mixed := hexPart != strings.ToLower(hexPart) && hexPart != strings.ToUpper(hexPart)
		if mixed && common.HexToAddress(token).Hex() != token {
			return parsedAsset{}, fmt.Errorf("pgclient: token address %q has an invalid checksum", token)
		}
	}
	chainID := namespace + ":" + reference
	normalized := chainID + "/" + assetType + ":" + token
	if hasTokenID {
		normalized += "/" + tokenID
	}
	return parsedAsset{chainID: chainID, namespace: namespace, reference: reference, tokenAddress: token, normalized: normalized}, nil
}
