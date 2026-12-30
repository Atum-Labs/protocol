package paymentgateway

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

const presentationPath = "/v1/payments/prepare/presentation"

type postOp struct {
	OperationID string `yaml:"operationId"`
	Description string `yaml:"description"`
	Responses   map[string]struct {
		Description string `yaml:"description"`
	} `yaml:"responses"`
}

func loadPostOp(t *testing.T, path string) postOp {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]postOp `yaml:"paths"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	op, ok := doc.Paths[path]["post"]
	if !ok {
		t.Fatalf("no POST %s", path)
	}
	return op
}

// The holder is optional, defaulting to the source account; the credential count is the envelope's.
func TestPreparePresentationRequest_Members(t *testing.T) {
	s := mustSchema(t, loadSpecSchemas(t), "PreparePresentationRequest")
	if want := []string{"payment_request", "verifiable_credentials"}; !reflect.DeepEqual(s.Required, want) {
		t.Errorf("required = %v, want %v", s.Required, want)
	}
	if s.AdditionalProperties != false {
		t.Error("PreparePresentationRequest must refuse members it does not define")
	}
	if _, ok := s.Properties["holder_account"]; !ok {
		t.Error("no holder_account")
	}
	vcs := s.Properties["verifiable_credentials"]
	if vcs.MinItems == nil || *vcs.MinItems != 1 || vcs.MaxItems == nil || *vcs.MaxItems != 16 {
		t.Errorf("verifiable_credentials bounds = %v..%v, want 1..16", vcs.MinItems, vcs.MaxItems)
	}
}

// An ed25519 holder signs a 64-byte input rather than a 32-byte digest and carries `proofValue`
// rather than `jws`. Serving one later must only add to this response, because removing a member,
// making a required one optional, or adding a value to a published enum breaks clients.
func TestPresentationSigning_LeavesRoomForAnotherCryptosuite(t *testing.T) {
	schemas := loadSpecSchemas(t)
	s := mustSchema(t, schemas, "PresentationSigning")
	want := []string{"holder", "verification_method", "created", "cryptosuite", "challenge", "domain", "payment_request", "presentation"}
	if !reflect.DeepEqual(s.Required, want) {
		t.Errorf("required = %v, want %v", s.Required, want)
	}
	if _, ok := s.Properties["jws_prefix"]; !ok {
		t.Error("no jws_prefix")
	}
	if enum := s.Properties["cryptosuite"].Enum; len(enum) != 0 {
		t.Errorf("cryptosuite is an enum %v; a new suite would break clients", enum)
	}
	if !strings.Contains(strings.Join(strings.Fields(s.Description), " "), "a client that meets one it does not know must not sign") {
		t.Error("PresentationSigning does not tell a client to stop at a cryptosuite it does not know")
	}
	for _, name := range []string{"UnsignedPaymentRequestProof", "UnsignedPresentation"} {
		if got := mustSchema(t, schemas, name).Properties["signing_input"].Pattern; got != "^0x[0-9a-f]+$" {
			t.Errorf("%s.signing_input pattern = %q, want any length of hex", name, got)
		}
	}
}

// A client that meets a step it does not know must not submit, so the call is announced beside
// next_steps and never in it: a new step would stop the clients that present no credentials.
func TestPreparePaymentResponse_PointsAtThePresentationCallOutsideNextSteps(t *testing.T) {
	schemas := loadSpecSchemas(t)
	s := mustSchema(t, schemas, "PreparePaymentResponse")
	p, ok := s.Properties["presentation_endpoint"]
	if !ok {
		t.Fatal("no presentation_endpoint")
	}
	if !strings.Contains(p.Description, "`POST "+presentationPath+"`") {
		t.Errorf("presentation_endpoint does not name POST %s", presentationPath)
	}
	for _, r := range s.Required {
		if r == "presentation_endpoint" {
			t.Error("presentation_endpoint is required; a gateway that does not serve the call omits it")
		}
	}
	if want, got := []string{"sign_sender_auth", "submit"}, mustSchema(t, schemas, "PrepareNextStep").Enum; !reflect.DeepEqual(got, want) {
		t.Errorf("PrepareNextStep = %v, want %v", got, want)
	}
}

// A caller has to ask for a longer quote window when it prepares the request, before it sees the
// response that names the presentation call.
func TestPreparePayment_MentionsThePresentationCall(t *testing.T) {
	description := strings.Join(strings.Fields(loadPostOp(t, "/v1/payments/prepare").Description), " ")
	for _, part := range []string{"`presentation_endpoint`", "`POST " + presentationPath + "`", "`quote_deadline_seconds`"} {
		if !strings.Contains(description, part) {
			t.Errorf("POST /v1/payments/prepare does not mention %s", part)
		}
	}
}

// The refusals whose fix the public message does not give, and what to do about a request that was
// already submitted: the wrong advice there is a second payment, or a refusal that repeats for ever.
func TestPreparePresentation_SaysWhatToDoOnARefusal(t *testing.T) {
	op := loadPostOp(t, presentationPath)
	if op.OperationID != "preparePresentation" {
		t.Errorf("operationId = %q", op.OperationID)
	}
	requireText(t, "the operation", op.Description,
		"set `quote_deadline_seconds`",
		"what you trust if you cannot recompute them",
		"A gateway that does not know this call answers `404`",
		"It takes a payment request only, not a quote request or an award",
		"A direct deposit is not supported either",
		// A payment may exist.
		"was accepted, got an answer with a `payment_id`, or got no clear answer",
		"send that same body to `POST /v1/payments` again",
		"Do not add or remove its `proof`",
		"can create a second payment",
		// None does.
		"was refused with a `400`, `401`, `403` or `413` that carries no `payment_id`",
		"with the same `proof` signer as before, or none if there was none",
		"no payment exists",
	)
	requireText(t, "payment_request", mustSchema(t, loadSpecSchemas(t), "PreparePresentationRequest").Properties["payment_request"].Description,
		"A `proof` or `presentation` it already carries is ignored")
	requireText(t, "verifiable_credentials", mustSchema(t, loadSpecSchemas(t), "PreparePresentationRequest").Properties["verifiable_credentials"].Description,
		"for example `KnownToAtumVerifiableCredential`, one credential must have them all",
		"valid now, about the holder, and not also a `SenderComplianceCredential`")
	const paymentMayExist = "If you ever submitted this request, a payment may exist for its `request_id`: first read \"Once you have submitted the request\""
	requireText(t, "the 400", op.Responses["400"].Description,
		"`MALFORMED_REQUEST_BODY`", "`INVALID_SOURCE_ACCOUNT`",
		"such as `INVALID_REQUEST_ID` or `INVALID_FULFILLMENT_AMOUNT`",
		"`MISSING_SENDER_AUTH`: `sender_auth` is missing, or one of its signatures is still empty",
		"`QUOTE_DEADLINE_NOT_FUTURE`, `FULFILLMENT_DEADLINE_NOT_FUTURE`: that deadline has passed",
		"`FULFILLMENT_DEADLINE_ORDER`: `fulfillment_deadline` is not after `quote_deadline`",
		"content that cannot be put in the form that is signed",
		"`CREDENTIAL_NOT_USABLE`: no credential has every type this gateway requires, or one of a required type is about another account than the holder, is not valid now, or is also a `SenderComplianceCredential`",
		"Leave out any credential of a required type that is refused for one of these reasons, even if you also send a good one",
		"`SOURCE_ACCOUNT_NOT_SIGNER`: the holder is `source.account`",
		"EIP-7702",
		"`INVALID_REQUEST`: `holder_account` is not a valid address",
		"where this gateway accepts only `source.account` as the holder",
		paymentMayExist,
	)
	requireText(t, "the 401", op.Responses["401"].Description,
		"`UNAUTHENTICATED`", "`request_id`", "`message_prehash`", "has expired",
		"It is not about your credentials", "a later one is signed by another key: sign them all with the key of `source.account`", paymentMayExist)
	unsupported := op.Responses["501"].Description
	requireText(t, "the 501", unsupported,
		"`PREPARE_PRESENTATION_NOT_SUPPORTED`",
		"A well-formed direct deposit, one you fund yourself, always gets this answer, even if a deadline has passed",
		"your deposit is still in the escrow",
		"Do not prepare it again or sign a `sender_auth` for it because of this answer",
	)
	// The two older prepare calls once answered NOT_IMPLEMENTED. This one never has.
	if strings.Contains(unsupported, "NOT_IMPLEMENTED") {
		t.Error("the 501 offers a code this call never answers with")
	}
	if _, ok := op.Responses["503"]; ok {
		t.Error("the call documents a 503, but it depends on nothing that can be unavailable")
	}
}

// By default the key that signs these digests is the one that pays, so the text has to say how to
// check them first.
func TestPresentationSigning_WarnsAboutThePayingKey(t *testing.T) {
	requireText(t, "PresentationSigning", mustSchema(t, loadSpecSchemas(t), "PresentationSigning").Description,
		"By default the holder is `source.account`, whose key pays",
		"Do not sign with it unless you have recomputed both digests",
		"compute them from your own request and credentials",
		"signs only digests it computed itself",
	)
}

// The gateway tells requests apart by who signed their proof too, so a retry that adds one is a new
// payment. Each place that calls re-signing safe has to say so.
func TestResubmission_KeepsTheProofSigner(t *testing.T) {
	const rule = "A re-submission must keep the signer of the request's own `proof`"
	requireText(t, "POST /v1/payments", loadPostOp(t, "/v1/payments").Description, rule, "can create a second payment")
	requireText(t, "POST /v1/payments/quote-requests", loadPostOp(t, "/v1/payments/quote-requests").Description, rule, "can open a second batch")
	requireText(t, "a payment's idempotent_replay", mustSchema(t, loadSpecSchemas(t), "PaymentResponse").Properties["idempotent_replay"].Description, rule)
	requireText(t, "a batch's idempotent_replay", mustSchema(t, loadSpecSchemas(t), "QuoteRequestResponse").Properties["idempotent_replay"].Description, "`proof` keeps its signer")
}

// The answer the Go library's vector gives is one this schema describes, for a request it accepts.
func TestPreparedProofsVectorPassesThePublishedSchema(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var spec map[string]any
	if err := yaml.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	published := map[string]any{"components": spec["components"]}
	raw, err = os.ReadFile(filepath.Join("testdata", "prepared-proofs.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v map[string]any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	for schema, doc := range map[string]map[string]any{
		"PreparePresentationRequest": {
			"payment_request":        v["payment_request"],
			"holder_account":         v["holder_account"],
			"verifiable_credentials": v["verifiable_credentials"],
		},
		"PreparePresentationResponse": {"vp_signing": v["vp_signing"]},
	} {
		if errs := validationErrors(t, published, "#/components/schemas/"+schema, doc); len(errs) > 0 {
			t.Errorf("%s: %v", schema, errs)
		}
	}
}

// requireText fails for each of parts that text, its line breaks aside, does not contain.
func requireText(t *testing.T, where, text string, parts ...string) {
	t.Helper()
	flat := strings.Join(strings.Fields(text), " ")
	for _, part := range parts {
		if !strings.Contains(flat, part) {
			t.Errorf("%s does not say %q", where, part)
		}
	}
}
