package paymentgateway

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/xeipuuv/gojsonschema"
	"gopkg.in/yaml.v3"
)

type specSchema struct {
	Ref                  string                `yaml:"$ref"`
	Type                 string                `yaml:"type"`
	Description          string                `yaml:"description"`
	Required             []string              `yaml:"required"`
	Properties           map[string]specSchema `yaml:"properties"`
	Items                *specSchema           `yaml:"items"`
	MinItems             *int                  `yaml:"minItems"`
	MaxItems             *int                  `yaml:"maxItems"`
	Enum                 []string              `yaml:"enum"`
	OneOf                []any                 `yaml:"oneOf"`
	GoType               string                `yaml:"x-go-type"`
	Pattern              string                `yaml:"pattern"`
	AdditionalProperties any                   `yaml:"additionalProperties"`
	Example              any                   `yaml:"example"`
}

func loadSpecSchemas(t *testing.T) map[string]specSchema {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Components struct {
			Schemas map[string]specSchema `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	return doc.Components.Schemas
}

func loadDeclaration(t *testing.T) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "declarations", "PaymentRequest", "v1", "schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	var decl map[string]any
	if err := json.Unmarshal(raw, &decl); err != nil {
		t.Fatal(err)
	}
	return decl
}

func mustSchema(t *testing.T, schemas map[string]specSchema, name string) specSchema {
	t.Helper()
	s, ok := schemas[name]
	if !ok {
		t.Fatalf("no %s schema", name)
	}
	return s
}

func TestPresentationOnPaymentRequestBodies(t *testing.T) {
	schemas := loadSpecSchemas(t)
	for _, name := range []string{"PaymentRequest", "SubmitPaymentRequest", "CreateQuoteRequest"} {
		s := mustSchema(t, schemas, name)
		p, ok := s.Properties["presentation"]
		if !ok {
			t.Errorf("%s has no presentation", name)
			continue
		}
		if p.Ref != "#/components/schemas/PaymentRequestEnvelope" {
			t.Errorf("%s.presentation is %q, want a $ref to PaymentRequestEnvelope", name, p.Ref)
		}
		for _, r := range s.Required {
			if r == "presentation" {
				t.Errorf("%s requires presentation; the gateway accepts a request without one", name)
			}
		}
	}
}

// The gateway checks a request against the declaration, so the published shape must not
// require more than it does.
func TestPaymentRequestEnvelopeMatchesDeclaration(t *testing.T) {
	schemas := loadSpecSchemas(t)
	env := mustSchema(t, schemas, "PaymentRequestEnvelope")
	defs := loadDeclaration(t)["$defs"].(map[string]any)
	declEnv := defs["PaymentRequestEnvelope"].(map[string]any)

	var declRequired []string
	for _, r := range declEnv["required"].([]any) {
		declRequired = append(declRequired, r.(string))
	}
	if !reflect.DeepEqual(env.Required, declRequired) {
		t.Errorf("required = %v, declaration has %v", env.Required, declRequired)
	}

	ctx := env.Properties["@context"]
	if ctx.Items == nil || ctx.Items.Type != "string" {
		t.Errorf("@context items are not strings: %+v", ctx.Items)
	}

	vcs := env.Properties["verifiableCredential"]
	if vcs.MinItems == nil || *vcs.MinItems != 1 || vcs.MaxItems == nil || *vcs.MaxItems != 16 {
		t.Errorf("verifiableCredential bounds = %v..%v, want 1..16", vcs.MinItems, vcs.MaxItems)
	}
	if vcs.Items == nil || vcs.Items.Ref != "#/components/schemas/VerifiableCredential" {
		t.Errorf("verifiableCredential items do not reference VerifiableCredential: %+v", vcs.Items)
	}

	if env.Properties["proof"].Ref != "#/components/schemas/VPDataIntegrityProof" {
		t.Errorf("proof is not a $ref to VPDataIntegrityProof")
	}
	proof := mustSchema(t, schemas, "VPDataIntegrityProof")
	if !reflect.DeepEqual(proof.Properties["proofPurpose"].Enum, []string{"authentication"}) {
		t.Errorf("proofPurpose enum = %v, want [authentication]", proof.Properties["proofPurpose"].Enum)
	}
	if len(proof.OneOf) != 0 {
		t.Error("VPDataIntegrityProof publishes a oneOf; the jws/proofValue rule is stated in text")
	}
	for _, field := range []string{"jws", "proofValue"} {
		if !strings.Contains(proof.Properties[field].Description, "Exactly one of jws / proofValue") {
			t.Errorf("VPDataIntegrityProof.%s does not state the exactly-one rule", field)
		}
	}
}

func TestPaymentRequestEnvelopeExampleValidates(t *testing.T) {
	env := mustSchema(t, loadSpecSchemas(t), "PaymentRequestEnvelope")
	if env.Example == nil {
		t.Fatal("PaymentRequestEnvelope has no example")
	}
	example, err := json.Marshal(env.Example)
	if err != nil {
		t.Fatal(err)
	}

	decl := loadDeclaration(t)
	schema, err := gojsonschema.NewSchema(gojsonschema.NewGoLoader(map[string]any{
		"$defs": decl["$defs"],
		"$ref":  "#/$defs/PaymentRequestEnvelope",
	}))
	if err != nil {
		t.Fatal(err)
	}
	result, err := schema.Validate(gojsonschema.NewBytesLoader(example))
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range result.Errors() {
		t.Errorf("example: %s", e)
	}
}

func deepCopy(t *testing.T, v any) map[string]any {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func validationErrors(t *testing.T, root map[string]any, ref string, doc any) []string {
	t.Helper()
	root = deepCopy(t, root)
	root["$ref"] = ref
	schema, err := gojsonschema.NewSchema(gojsonschema.NewGoLoader(root))
	if err != nil {
		t.Fatal(err)
	}
	result, err := schema.Validate(gojsonschema.NewGoLoader(doc))
	if err != nil {
		t.Fatal(err)
	}
	var errs []string
	for _, e := range result.Errors() {
		errs = append(errs, e.String())
	}
	return errs
}

// Production accepts any presentation the declaration accepts, so the published schema must too.
func TestDeclarationValidPresentationsPassThePublishedSchema(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var spec map[string]any
	if err := yaml.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	components, ok := spec["components"].(map[string]any)
	if !ok {
		t.Fatal("openapi.yaml has no components")
	}
	published := map[string]any{"components": components}
	declaration := map[string]any{"$defs": loadDeclaration(t)["$defs"]}

	schemas := components["schemas"].(map[string]any)
	base := deepCopy(t, schemas["PaymentRequestEnvelope"].(map[string]any)["example"])

	var declExample map[string]any
	rawExample, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "declarations", "PaymentRequestEnvelope", "v1", "example.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(rawExample, &declExample); err != nil {
		t.Fatal(err)
	}
	delete(declExample, "$comment")

	variant := func(edit func(p map[string]any)) map[string]any {
		p := deepCopy(t, base)
		edit(p)
		return p
	}
	proof := func(p map[string]any) map[string]any { return p["proof"].(map[string]any) }
	solanaHolder := "did:pkh:solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV"

	cases := map[string]map[string]any{
		"published example":   base,
		"declaration example": declExample,
		"no version":          variant(func(p map[string]any) { delete(p, "version") }),
		"version 1.7":         variant(func(p map[string]any) { p["version"] = "1.7" }),
		"one context":         variant(func(p map[string]any) { p["@context"] = []any{"https://www.w3.org/2018/credentials/v1"} }),
		"extra presentation type": variant(func(p map[string]any) {
			p["type"] = []any{"VerifiablePresentation", "PaymentRequestEnvelope"}
		}),
		"16 credentials": variant(func(p map[string]any) {
			vcs := p["verifiableCredential"].([]any)
			for len(vcs) < 16 {
				vcs = append(vcs, vcs[0])
			}
			p["verifiableCredential"] = vcs
		}),
		"ed25519 holder with proofValue": variant(func(p map[string]any) {
			p["holder"] = solanaHolder
			pr := proof(p)
			delete(pr, "jws")
			pr["type"] = "Ed25519Signature2020"
			pr["verificationMethod"] = solanaHolder + "#blockchainAccountId"
			pr["proofValue"] = "z3FXQjecWufY46yg5abdVZsXqLhxhueuSoZgNSARiKBk9czhSePTFehP8c3PGfb6a22gkfUKods5D2UAUL5n2Brbx"
		}),
		"one-character challenge and domain": variant(func(p map[string]any) {
			proof(p)["challenge"] = "x"
			proof(p)["domain"] = "x"
		}),
		"created with fractional seconds and offset": variant(func(p map[string]any) {
			proof(p)["created"] = "2026-12-03T10:15:30.123+01:00"
		}),
		"unknown proof type": variant(func(p map[string]any) { proof(p)["type"] = "JsonWebSignature2020" }),
		"extra members": variant(func(p map[string]any) {
			p["id"] = "urn:uuid:0b6f4c1e-8a2d-4f3b-9c7e-5d1a2b3c4d5e"
			proof(p)["nonce"] = "n-1"
		}),
	}
	for name, doc := range cases {
		t.Run(name, func(t *testing.T) {
			if errs := validationErrors(t, declaration, "#/$defs/PaymentRequestEnvelope", doc); len(errs) > 0 {
				t.Fatalf("not a declaration-valid presentation, so it proves nothing: %v", errs)
			}
			if errs := validationErrors(t, published, "#/components/schemas/PaymentRequestEnvelope", doc); len(errs) > 0 {
				t.Errorf("the declaration accepts it but the published schema refuses it: %v", errs)
			}
		})
	}

	t.Run("the published schema still refuses what the declaration refuses", func(t *testing.T) {
		doc := variant(func(p map[string]any) { p["verifiableCredential"] = []any{} })
		if len(validationErrors(t, published, "#/components/schemas/PaymentRequestEnvelope", doc)) == 0 {
			t.Error("an empty credential list passes the published schema: it is not being applied")
		}
	})
}

func TestSenderAuthCredentialHasNoTextBesideItsRef(t *testing.T) {
	vc := mustSchema(t, loadSpecSchemas(t), "SenderAuth").Properties["verifiable_credential"]
	if vc.Ref != "#/components/schemas/VerifiableCredentialAuth" {
		t.Fatalf("SenderAuth.verifiable_credential is %q, want a $ref to VerifiableCredentialAuth", vc.Ref)
	}
	if vc.Description != "" {
		t.Errorf("SenderAuth.verifiable_credential has text beside its $ref, which OpenAPI 3.0.3 ignores: %q", vc.Description)
	}
}

// A presentation is a signed document. Decoding it into typed fields and encoding it again
// can re-spell proof.created and break the signature, so the Go binding keeps it raw.
func TestPaymentRequestEnvelopeIsRawInGo(t *testing.T) {
	schemas := loadSpecSchemas(t)
	for _, name := range []string{"PaymentRequestEnvelope", "VPDataIntegrityProof"} {
		if got := mustSchema(t, schemas, name).GoType; got != "json.RawMessage" {
			t.Errorf("%s x-go-type = %q, want json.RawMessage", name, got)
		}
	}
}

func TestVerifiableCredentialAuthNamesPresentation(t *testing.T) {
	desc := strings.Join(strings.Fields(mustSchema(t, loadSpecSchemas(t), "VerifiableCredentialAuth").Description), " ")
	if !strings.Contains(desc, "On POST /v1/payments, /v1/payments/authorizations and /v1/payments/quote-requests it is the request's `presentation`, and on POST /v1/payments/awards the award's `presentation`") {
		t.Errorf("the deprecation notice does not name presentation as the replacement on every route: %q", desc)
	}
	for _, stale := range []string{"nothing here to move them to", "does not describe that envelope"} {
		if strings.Contains(desc, stale) {
			t.Errorf("the deprecation notice still says there is no replacement (%q): %q", stale, desc)
		}
	}
}

// A presentation whose domain names another environment does not verify there, so the
// reference gives the value for each public one.
func TestPresentationDomainNamesEachEnvironment(t *testing.T) {
	proof := mustSchema(t, loadSpecSchemas(t), "VPDataIntegrityProof")
	desc := strings.Join(strings.Fields(proof.Properties["domain"].Description), " ")
	for _, want := range []string{"`did:web:atum.network` on Mainnet", "`did:web:testnet.atum.network` on Testnet"} {
		if !strings.Contains(desc, want) {
			t.Errorf("proof.domain does not say %q: %q", want, desc)
		}
	}
}

// The gateway checks that the signed `type` names the declaration, so a presentation built
// from the reference alone must carry the term.
func TestPaymentRequestEnvelopeTypeNamesTheDeclaration(t *testing.T) {
	env := mustSchema(t, loadSpecSchemas(t), "PaymentRequestEnvelope")
	if desc := env.Properties["type"].Description; !strings.Contains(desc, "`PaymentRequestEnvelope`") {
		t.Errorf("type does not say it must contain PaymentRequestEnvelope: %q", desc)
	}
	types, _ := env.Example.(map[string]any)["type"].([]any)
	for _, want := range []string{"VerifiablePresentation", "PaymentRequestEnvelope"} {
		found := false
		for _, got := range types {
			found = found || got == want
		}
		if !found {
			t.Errorf("the example's type %v lacks %q", types, want)
		}
	}
}

// The holder is checked against the account that signed the request's own proof, which may
// not be the account paying.
func TestPresentationHolderIsTheRequestSigner(t *testing.T) {
	env := mustSchema(t, loadSpecSchemas(t), "PaymentRequestEnvelope")
	const signer = "signed the request's own `proof`"
	for where, text := range map[string]string{
		"description": env.Description,
		"holder":      env.Properties["holder"].Description,
	} {
		if !strings.Contains(strings.Join(strings.Fields(text), " "), signer) {
			t.Errorf("%s does not say the holder %s: %q", where, signer, text)
		}
	}
	if strings.Contains(env.Description, "about the payer") {
		t.Errorf("description calls the credentials the payer's: %q", env.Description)
	}
}
