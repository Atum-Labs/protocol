package payload

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode"

	"github.com/atum-labs/protocol/schemas/apis/x402/v1/bindings/go/internal/validation"
	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/jsonmembers"
)

// The schema is embedded, so it has to compile with nothing but this module's own files on disk.
func TestEmbeddedSchemaCompiles(t *testing.T) {
	if len(schemaJSON) == 0 {
		t.Fatal("embedded payload schema is empty")
	}
	if _, err := getValidator(); err != nil {
		t.Fatalf("embedded payload schema failed to compile: %v", err)
	}
}

// An empty object must fail validation, never schema loading — a loading failure means the embed is broken.
func TestValidateReportsValidationNotLoadFailure(t *testing.T) {
	err := Validate([]byte(`{}`))
	if err == nil {
		t.Fatal("expected an empty object to fail payload validation")
	}
	if strings.Contains(err.Error(), "failed to load") {
		t.Fatalf("schema could not be loaded: %v", err)
	}
}

// A mis-wired copy step would embed a different schema, which every other assertion here accepts.
func TestEmbeddedSchemaIsThisSchema(t *testing.T) {
	var doc struct {
		ID string `json:"$id"`
	}
	if err := json.Unmarshal(schemaJSON, &doc); err != nil {
		t.Fatalf("embedded schema is not valid JSON: %v", err)
	}
	// Suffix, not the whole IRI: the suffix identifies the schema regardless of host.
	const want = "/apis/x402/v1/payload/schema.json"
	if !strings.HasSuffix(doc.ID, want) {
		t.Fatalf("embedded schema $id is %q, want one ending %q", doc.ID, want)
	}
}

// The $id alone can be right while the body is the sibling's; a sibling document must not pass.
func TestValidateRejectsTheExtraDocument(t *testing.T) {
	raw, err := os.ReadFile("../extra/testdata/base.json")
	if err != nil {
		t.Fatal(err)
	}
	err = Validate(raw)
	if err == nil {
		t.Fatal("expected the extra example to fail payload validation")
	}
	// A root-level violation carries its description alone, with no field prefix.
	requireViolation(t, err, "x402Version is required")
}

// The example has no folded-twin members, so the member refusal must not reject it.
func TestValidateAcceptsTheExample(t *testing.T) {
	raw := baseBytes(t)
	if path, err := jsonmembers.FirstAmbiguousMember(raw); err != nil || path != "" {
		t.Fatalf("the base document must be twin-free, got path %q, err %v", path, err)
	}
	if err := Validate(raw); err != nil {
		t.Fatalf("the example payload must validate: %v", err)
	}
	if err := Validate(marshal(t, baseDoc(t))); err != nil {
		t.Fatalf("the re-encoded example payload must validate: %v", err)
	}
}

// null is one well-formed JSON value, so it reaches the schema, whose root type refuses it.
func TestValidateRejectsNullDocument(t *testing.T) {
	err := Validate([]byte(`null`))
	if err == nil {
		t.Fatal("expected a null document to fail payload validation")
	}
	requireViolation(t, err, "Invalid type. Expected: object, given: null")
}

// One violation is reported singular, with gojsonschema's dotted field path and description verbatim.
func TestValidateFormatsASingleViolation(t *testing.T) {
	doc := baseDoc(t)
	setMember(t, doc, []string{"payload", "paymentRequest"}, "request_id", nil)
	err := Validate(marshal(t, doc))
	if err == nil {
		t.Fatal("expected a null request_id to fail payload validation")
	}
	const want = "validation error: payload.paymentRequest.request_id: Invalid type. Expected: string, given: null"
	if err.Error() != want {
		t.Fatalf("error is %q, want %q", err.Error(), want)
	}
	requireInvalidDocument(t, err)
}

// Several violations are reported plural and each one appears, joined by "; ", so none is dropped.
func TestValidateFormatsSeveralViolations(t *testing.T) {
	doc := baseDoc(t)
	setMember(t, doc, []string{"payload", "paymentRequest"}, "request_id", nil)
	setMember(t, doc, []string{"payload", "paymentRequest", "destination", "0"}, "account", nil)
	err := Validate(marshal(t, doc))
	if err == nil {
		t.Fatal("expected two null members to fail payload validation")
	}
	requireInvalidDocument(t, err)
	msg := err.Error()
	const prefix = "validation errors: "
	if !strings.HasPrefix(msg, prefix) {
		t.Fatalf("error %q does not start with %q", msg, prefix)
	}
	parts := strings.Split(strings.TrimPrefix(msg, prefix), "; ")
	if len(parts) != 2 {
		t.Fatalf("error %q carries %d violations, want 2", msg, len(parts))
	}
	for _, want := range []string{
		"payload.paymentRequest.request_id: Invalid type. Expected: string, given: null",
		"payload.paymentRequest.destination.0.account: Invalid type. Expected: string, given: null",
	} {
		found := false
		for _, p := range parts {
			if p == want {
				found = true
			}
		}
		if !found {
			t.Fatalf("error %q lacks the violation %q", msg, want)
		}
	}
}

// Anything but exactly one JSON value is refused before the schema runs, as invalid JSON.
func TestValidateRefusesWhatIsNotExactlyOneJSONValue(t *testing.T) {
	raw := baseBytes(t)
	cases := map[string][]byte{
		"trailing garbage":        append(append([]byte{}, raw...), []byte(" x")...),
		"two documents":           append(append([]byte{}, raw...), raw...),
		"empty input":             {},
		"truncated document":      raw[:len(raw)/2],
		"invalid JSON":            []byte(`{"x402Version":}`),
		"two top-level scalars":   []byte(`1 2`),
		"invalid UTF-8 in a name": []byte("{\"\xff\":1}"),
	}
	for name, doc := range cases {
		t.Run(name, func(t *testing.T) {
			err := Validate(doc)
			if !errors.Is(err, jsonmembers.ErrInvalidJSON) {
				t.Fatalf("error %v is not jsonmembers.ErrInvalidJSON", err)
			}
			requireInvalidDocument(t, err)
		})
	}
}

// Readers disagree on which of two folded-equal members wins, so every declared member, at every
// level the schema reaches, refuses a twin that differs from it only in letter case as ambiguous.
func TestValidateRefusesACaseTwinOfEveryDeclaredMember(t *testing.T) {
	sites := walkEmbeddedSchema(t)
	if got, want := len(sites.declared), 44; got != want {
		t.Fatalf("schema walk found %d declared members, want %d: %v", got, want, sites.declared)
	}
	for _, member := range sites.declared {
		t.Run(member.String(), func(t *testing.T) {
			twin := caseTwin(t, member.name)
			doc := baseDoc(t)
			parent := objectAt(t, doc, member.parent)
			value, present := parent[member.name]
			if !present {
				value = nil
				parent[member.name] = value
			}
			parent[twin] = value
			raw := marshal(t, doc)
			// json.Marshal sorts member names, so the later of the pair in byte order is the one
			// the scan meets second and reports.
			want := jsonPath(member.parent, max(member.name, twin))
			if got, err := jsonmembers.FirstAmbiguousMember(raw); err != nil || got != want {
				t.Fatalf("test document: scan reports %q (err %v), want %q", got, err, want)
			}
			requireAmbiguous(t, validateNoPanic(t, raw), want)
		})
	}
}

// An exact repeat of a member name is the degenerate fold and is refused the same way.
func TestValidateRefusesAnExactDuplicateMember(t *testing.T) {
	raw := marshal(t, baseDoc(t))
	doc := append([]byte(`{"x402Version":2,`), raw[1:]...)
	requireAmbiguous(t, Validate(doc), "$.x402Version")
}

// An exact repeat of a member name below the root is refused at every object this scheme reads:
// the requirement echo, the signed request and its identity binding, and the payment-identifier
// extension.
func TestValidateRefusesAnExactDuplicateBelowTheRoot(t *testing.T) {
	cases := []struct {
		parent []string
		name   string
	}{
		{[]string{"accepted"}, "scheme"},
		{[]string{"accepted", "extra", "atum"}, "escrow"},
		{[]string{"payload", "paymentRequest"}, "version"},
		{[]string{"payload", "paymentRequest", "source"}, "account"},
		{[]string{"payload", "paymentRequest", "sender_auth"}, "message_scheme"},
		{[]string{"payload", "paymentRequest", "presentation"}, "holder"},
		{[]string{"payload", "paymentRequest", "presentation", "verifiableCredential", "0"}, "issuer"},
		{[]string{"extensions"}, "payment-identifier"},
		{[]string{"extensions", "payment-identifier"}, "info"},
		{[]string{"extensions", "payment-identifier", "info"}, "id"},
	}
	for _, c := range cases {
		path := jsonPath(c.parent, c.name)
		t.Run(path, func(t *testing.T) {
			requireAmbiguous(t, validateNoPanic(t, withDuplicate(t, baseDoc(t), c.parent, c.name)), path)
		})
	}
}

// Extension names are read to find the payment-identifier, so two extension names that fold
// together are refused.
func TestValidateRefusesFoldedExtensionNames(t *testing.T) {
	doc := baseDoc(t)
	setMember(t, doc, []string{"extensions"}, "foo", map[string]any{})
	setMember(t, doc, []string{"extensions"}, "FOO", map[string]any{})
	requireAmbiguous(t, validateNoPanic(t, marshal(t, doc)), "$.extensions.foo")
}

// A third-party extension's value is carried through unread, so twins and exact duplicates inside
// it are accepted.
func TestValidateAcceptsTwinsInsideAThirdPartyExtension(t *testing.T) {
	t.Run("case twins", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"extensions"}, "foo", map[string]any{"bar": 1, "BAR": 2})
		if err := validateNoPanic(t, marshal(t, doc)); err != nil {
			t.Fatalf("twins inside a third-party extension must validate: %v", err)
		}
	})
	t.Run("exact duplicate", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"extensions"}, "foo", map[string]any{"bar": 1})
		raw := withDuplicate(t, doc, []string{"extensions", "foo"}, "bar")
		if err := validateNoPanic(t, raw); err != nil {
			t.Fatalf("an exact duplicate inside a third-party extension must validate: %v", err)
		}
	})
}

// Only the extensions member is carried for others; the value of every other root member, declared
// or not, is scanned, so twins and exact duplicates inside an undeclared root member are refused.
func TestValidateRefusesTwinsInsideAnUndeclaredRootMember(t *testing.T) {
	t.Run("case twins", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, nil, unlistedMember, map[string]any{"bar": 1, "BAR": 2})
		requireAmbiguous(t, validateNoPanic(t, marshal(t, doc)), "$.unlistedMember.bar")
	})
	t.Run("exact duplicate", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, nil, unlistedMember, map[string]any{"bar": 1})
		requireAmbiguous(t, validateNoPanic(t, withDuplicate(t, doc, []string{unlistedMember}, "bar")), "$.unlistedMember.bar")
	})
}

// Every number token is checked in document order, so a repeated member inside a third-party
// extension, which the twin scan leaves unread, cannot hide an unrepresentable number behind a
// later in-range one.
func TestValidateRefusesANumberHiddenByARepeatedMember(t *testing.T) {
	t.Run("out of range", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"extensions"}, "other", map[string]any{"a": json.Number("1")})
		raw := withLeadingDuplicate(t, doc, []string{"extensions", "other"}, "a", json.Number("1e-999999"))
		requireNumber(t, validateNoPanic(t, raw), "$.extensions.other.a")
	})
	t.Run("overflow", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"extensions"}, "other", map[string]any{"a": json.Number("1")})
		raw := withLeadingDuplicate(t, doc, []string{"extensions", "other"}, "a", json.Number("1e500"))
		requireNumber(t, validateNoPanic(t, raw), "$.extensions.other.a")
	})
	// Inside an undeclared root member the repeat is itself refused, and the twin scan runs first.
	t.Run("undeclared root member", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, nil, unlistedMember, map[string]any{"a": json.Number("1")})
		raw := withLeadingDuplicate(t, doc, []string{unlistedMember}, "a", json.Number("10000000000000000000000000000000000000000000000000000000000000000"))
		requireAmbiguous(t, validateNoPanic(t, raw), "$.unlistedMember.a")
	})
}

// A JSON-LD context may define terms that differ only in letter case, so the value of an
// "@context" member is not scanned for twins. presentation is open and declares no "@context", so
// the schema accepts any context there.
func TestValidateAcceptsCaseDistinctTermsInsideAJSONLDContext(t *testing.T) {
	terms := func() map[string]any {
		return map[string]any{"amount": "https://example.com/terms#amount", "Amount": "https://example.com/terms#Amount"}
	}
	cases := map[string]any{
		"object context":                  terms(),
		"array context holding an object": []any{"https://www.w3.org/2018/credentials/v1", terms()},
	}
	for name, context := range cases {
		t.Run(name, func(t *testing.T) {
			doc := baseDoc(t)
			setMember(t, doc, []string{"payload", "paymentRequest", "presentation"}, "@context", context)
			if err := Validate(marshal(t, doc)); err != nil {
				t.Fatalf("case-distinct terms inside @context must validate: %v", err)
			}
		})
	}
}

// The "@context" exemption covers that member's value only: the same pair of terms placed directly
// in the enclosing object is refused.
func TestValidateRefusesCaseDistinctTermsOutsideAJSONLDContext(t *testing.T) {
	doc := baseDoc(t)
	setMember(t, doc, []string{"payload", "paymentRequest", "presentation"}, "amount", "https://example.com/terms#amount")
	setMember(t, doc, []string{"payload", "paymentRequest", "presentation"}, "Amount", "https://example.com/terms#Amount")
	requireAmbiguous(t, validateNoPanic(t, marshal(t, doc)), "$.payload.paymentRequest.presentation.amount")
}

// The member refusal runs before the schema, so a document with both a twin and a schema violation
// reports the twin.
func TestValidateReportsAmbiguityBeforeSchemaViolations(t *testing.T) {
	doc := baseDoc(t)
	setMember(t, doc, []string{"payload", "paymentRequest"}, "request_id", nil)
	setMember(t, doc, nil, "X402VERSION", json.Number("2"))
	requireAmbiguous(t, Validate(marshal(t, doc)), "$.x402Version")
}

// The member rules run before the schema too, so a misspelled declared member or an out-of-range
// number is what a document that also violates the schema reports.
func TestValidateAppliesMemberRulesBeforeSchemaViolations(t *testing.T) {
	t.Run("folded spelling", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"payload", "paymentRequest"}, "request_id", nil)
		delete(objectAt(t, doc, []string{"accepted"}), "scheme")
		setMember(t, doc, []string{"accepted"}, "SCHEME", "atum-escrow")
		requireFolded(t, validateNoPanic(t, marshal(t, doc)), "$.accepted.SCHEME", "scheme")
	})
	t.Run("number beyond float64 range", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"payload", "paymentRequest"}, "request_id", nil)
		setMember(t, doc, nil, "x402Version", json.Number("1e309"))
		requireNumber(t, validateNoPanic(t, marshal(t, doc)), "$.x402Version")
	})
}

// Every required member is checked by the schema's own walk, so a member added to the schema is
// covered without a hand-kept list. The floor stops a walker that finds nothing from passing.
func TestValidateRejectsNullInEveryRequiredMember(t *testing.T) {
	sites := walkEmbeddedSchema(t)
	if got, want := len(sites.required), 37; got != want {
		t.Fatalf("schema walk found %d required members, want %d: %v", got, want, sites.required)
	}
	for _, member := range sites.required {
		t.Run(member.String(), func(t *testing.T) {
			doc := baseDoc(t)
			setMember(t, doc, member.parent, member.name, nil)
			requireValidationError(t, Validate(marshal(t, doc)), member.String())
		})
	}
}

// A const accepts exactly one value; any other value of the same JSON type is refused.
func TestValidateRejectsAnyOtherValueAtEveryConst(t *testing.T) {
	sites := walkEmbeddedSchema(t)
	got := make([]string, 0, len(sites.consts))
	for _, c := range sites.consts {
		got = append(got, c.String())
	}
	want := []string{
		"accepted.scheme",
		"payload.paymentRequest.presentation.proof.proofPurpose",
		"payload.paymentRequest.presentation.type (contains)",
		"x402Version",
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("schema walk found const sites %v, want %v", got, want)
	}
	for _, c := range sites.consts {
		t.Run(c.String(), func(t *testing.T) {
			doc := baseDoc(t)
			replacement := differentValueOfSameType(t, c.value)
			if c.contains {
				replacement = []any{replacement}
			}
			setMember(t, doc, c.parent, c.name, replacement)
			requireValidationError(t, Validate(marshal(t, doc)), c.path())
		})
	}
}

// An object that admits unlisted members, whether it says so or leaves additionalProperties out,
// admits them as null, so a pass-through field carried as null does not fail the whole payload.
func TestValidateAcceptsNullInEveryOpenObject(t *testing.T) {
	sites := walkEmbeddedSchema(t)
	got := make([]string, 0, len(sites.open))
	for _, o := range sites.open {
		got = append(got, o.display())
	}
	want := []string{
		"(root)",
		"accepted",
		"accepted.extra",
		"accepted.extra.atum",
		"extensions",
		"extensions.payment-identifier",
		"extensions.payment-identifier.info",
		"payload.paymentRequest",
		"payload.paymentRequest.destination.0",
		"payload.paymentRequest.presentation",
		"payload.paymentRequest.presentation.proof",
		"payload.paymentRequest.presentation.verifiableCredential.0",
		"payload.paymentRequest.sender_auth",
		"payload.paymentRequest.sender_auth.signed_messages.0",
		"payload.paymentRequest.source",
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("schema walk found open objects %v, want %v", got, want)
	}
	for _, obj := range sites.open {
		t.Run(obj.display(), func(t *testing.T) {
			if _, listed := obj.properties[unlistedMember]; listed {
				t.Fatalf("%q is a listed property of %s, so it does not probe additionalProperties", unlistedMember, obj.display())
			}
			doc := baseDoc(t)
			setMember(t, doc, obj.path, unlistedMember, nil)
			if err := Validate(marshal(t, doc)); err != nil {
				t.Fatalf("null unlisted member in %s must validate: %v", obj.display(), err)
			}
		})
	}
}

// A closed object refuses an unlisted member even when its value is null.
func TestValidateRejectsNullInEveryClosedObject(t *testing.T) {
	sites := walkEmbeddedSchema(t)
	if got, want := len(sites.closed), 1; got != want {
		t.Fatalf("schema walk found %d closed objects, want %d: %v", got, want, sites.closed)
	}
	for _, obj := range sites.closed {
		t.Run(obj.display(), func(t *testing.T) {
			doc := baseDoc(t)
			setMember(t, doc, obj.path, unlistedMember, nil)
			err := Validate(marshal(t, doc))
			if err == nil {
				t.Fatalf("null unlisted member in %s must fail validation", obj.display())
			}
			want := "Additional property " + unlistedMember + " is not allowed"
			// A root-level violation carries its description alone, with no field prefix.
			if len(obj.path) > 0 {
				want = strings.Join(obj.path, ".") + ": " + want
			}
			requireViolation(t, err, want)
		})
	}
}

// message_prehash has an empty schema: any value, null included, is accepted.
func TestValidateAcceptsNullMessagePrehash(t *testing.T) {
	doc := baseDoc(t)
	setMember(t, doc, []string{"payload", "paymentRequest", "sender_auth", "signed_messages", "0"}, "message_prehash", nil)
	if err := Validate(marshal(t, doc)); err != nil {
		t.Fatalf("null message_prehash must validate: %v", err)
	}
}

// Optional is not nullable: a member that may be absent but whose schema refuses null (a type
// without null, a const, or an enum without null) refuses it when present.
func TestValidateRejectsNullInEveryNullRejectingOptionalMember(t *testing.T) {
	sites := walkEmbeddedSchema(t)
	got := make([]string, 0, len(sites.nullRejectingOptional))
	for _, m := range sites.nullRejectingOptional {
		got = append(got, m.String())
	}
	want := []string{
		"extensions",
		"extensions.payment-identifier",
		"extensions.payment-identifier.info",
		"extensions.payment-identifier.info.id",
		"extensions.payment-identifier.info.required",
		"payload.paymentRequest.presentation",
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("schema walk found null-rejecting optional members %v, want %v", got, want)
	}
	for _, member := range sites.nullRejectingOptional {
		t.Run(member.String(), func(t *testing.T) {
			doc := baseDoc(t)
			setMember(t, doc, member.parent, member.name, nil)
			requireValidationError(t, Validate(marshal(t, doc)), member.String())
		})
	}
}

// The package's sentinel is the shared one, so a caller matches every refusal from any of these
// packages with one errors.Is.
func TestErrInvalidDocumentIsTheSharedSentinel(t *testing.T) {
	if ErrInvalidDocument == nil {
		t.Fatal("ErrInvalidDocument is nil")
	}
	if ErrInvalidDocument != validation.ErrInvalidDocument {
		t.Fatal("ErrInvalidDocument is not validation.ErrInvalidDocument")
	}
}

// encoding/json binds a member to a field by a case-insensitive match, so a declared member spelled
// another way reaches the decoded type under the declared name. Every declared member, present
// alone in a spelling that folds to its name, is refused at that spelling, and every spelling the
// generated type binds to the field is among those refused. The declared spelling itself is never
// refused.
func TestValidateRefusesALoneFoldedSpellingOfEveryDeclaredMember(t *testing.T) {
	sites := walkEmbeddedSchema(t)
	if got, want := len(sites.declared), 44; got != want {
		t.Fatalf("schema walk found %d declared members, want %d: %v", got, want, sites.declared)
	}
	bound := 0
	for _, member := range sites.declared {
		value := memberValue(t, member)
		t.Run(member.String()+"/declared spelling", func(t *testing.T) {
			doc := baseDoc(t)
			setMember(t, doc, member.parent, member.name, value)
			if err := validateNoPanic(t, marshal(t, doc)); err != nil {
				t.Fatalf("the declared spelling must validate: %v", err)
			}
		})
		for _, sp := range foldedSpellings(t, member.name) {
			t.Run(member.String()+"/"+sp.label, func(t *testing.T) {
				doc := baseDoc(t)
				parent := objectAt(t, doc, member.parent)
				delete(parent, member.name)
				parent[sp.name] = value
				raw := marshal(t, doc)
				err := validateNoPanic(t, raw)
				if bindsToDeclaredField(raw, member) {
					bound++
					if err == nil {
						t.Fatalf("%q binds to the field of %s in the generated type, yet Validate accepted it", sp.name, member)
					}
				}
				requireFolded(t, err, jsonPath(member.parent, sp.name), member.name)
			})
		}
	}
	if bound == 0 {
		t.Fatal("no folded spelling bound to a field of the generated type, so the differential checked nothing")
	}
}

// The decoded type of an open object carries a catch-all field named AdditionalProperties, which
// encoding/json fills from a member of that name in any letter case. Such a member is refused in
// every open object that declares properties; a closed object's schema refuses it as unlisted.
func TestValidateRefusesTheReservedAdditionalPropertiesName(t *testing.T) {
	sites := walkEmbeddedSchema(t)
	var withProperties []objectSite
	got := []string{}
	for _, o := range sites.open {
		if len(o.properties) > 0 {
			withProperties = append(withProperties, o)
			got = append(got, o.display())
		}
	}
	want := []string{
		"(root)",
		"accepted",
		"accepted.extra",
		"extensions",
		"extensions.payment-identifier",
		"extensions.payment-identifier.info",
		"payload.paymentRequest",
		"payload.paymentRequest.destination.0",
		"payload.paymentRequest.presentation",
		"payload.paymentRequest.presentation.proof",
		"payload.paymentRequest.sender_auth",
		"payload.paymentRequest.sender_auth.signed_messages.0",
		"payload.paymentRequest.source",
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("schema walk found open objects with properties %v, want %v", got, want)
	}
	spellings := []string{"AdditionalProperties", "additionalProperties", "additionalproperties", "ADDITIONALPROPERTIES", "additionalpropertieſ"}
	for _, obj := range withProperties {
		for _, name := range spellings {
			t.Run(obj.display()+"/"+name, func(t *testing.T) {
				doc := baseDoc(t)
				setMember(t, doc, obj.path, name, nil)
				requireReserved(t, validateNoPanic(t, marshal(t, doc)), jsonPath(obj.path, name))
			})
		}
	}
	for _, obj := range sites.closed {
		t.Run(obj.display()+"/closed", func(t *testing.T) {
			doc := baseDoc(t)
			setMember(t, doc, obj.path, "AdditionalProperties", nil)
			want := "Additional property AdditionalProperties is not allowed"
			if len(obj.path) > 0 {
				want = strings.Join(obj.path, ".") + ": " + want
			}
			requireViolation(t, validateNoPanic(t, marshal(t, doc)), want)
		})
	}
}

// A number beyond float64 range cannot be held by the decoded types, so it is refused wherever it
// appears, before the schema runs.
func TestValidateRefusesANumberBeyondFloat64Range(t *testing.T) {
	cases := []struct {
		name string
		edit func(doc map[string]any)
		path string
	}{
		{"const position", func(doc map[string]any) {
			setMember(t, doc, nil, "x402Version", json.Number("1e309"))
		}, "$.x402Version"},
		{"enum position", func(doc map[string]any) {
			setMember(t, doc, []string{"payload", "paymentRequest", "sender_auth"}, "message_scheme", json.Number("1e309"))
		}, "$.payload.paymentRequest.sender_auth.message_scheme"},
		{"unique-items array", func(doc map[string]any) {
			setMember(t, doc, []string{"accepted", "extra", "atum"}, "depositRequestHashVersions", []any{json.Number("1e400"), json.Number("1e400")})
		}, "$.accepted.extra.atum.depositRequestHashVersions[0]"},
		{"undeclared extension data", func(doc map[string]any) {
			setMember(t, doc, []string{"extensions"}, "foo", map[string]any{"bar": []any{json.Number("-1e309")}})
		}, "$.extensions.foo.bar[0]"},
		{"unlisted root member", func(doc map[string]any) {
			setMember(t, doc, nil, unlistedMember, json.Number("-1e309"))
		}, "$.unlistedMember"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			doc := baseDoc(t)
			c.edit(doc)
			requireNumber(t, validateNoPanic(t, marshal(t, doc)), c.path)
		})
	}
}

// The package's fault sentinel is the shared one.
func TestErrValidatorFaultIsTheSharedSentinel(t *testing.T) {
	if ErrValidatorFault == nil {
		t.Fatal("ErrValidatorFault is nil")
	}
	if ErrValidatorFault != validation.ErrValidatorFault {
		t.Fatal("ErrValidatorFault is not validation.ErrValidatorFault")
	}
}

// A panic inside the validator is reported as a fault naming this document type, never as a
// refused document, and Validate does not panic.
func TestValidateReportsAPanicAsAValidatorFault(t *testing.T) {
	previous := validator.BeforeSchema
	t.Cleanup(func() { validator.BeforeSchema = previous })
	validator.BeforeSchema = func() { panic("injected fault") }

	err := validateNoPanic(t, baseBytes(t))
	const want = "payment payload could not be validated: injected fault"
	if err == nil {
		t.Fatalf("expected %q, got nil", want)
	}
	if err.Error() != want {
		t.Fatalf("error is %q, want %q", err.Error(), want)
	}
	if !errors.Is(err, ErrValidatorFault) {
		t.Fatalf("error %v does not unwrap to ErrValidatorFault", err)
	}
	if errors.Is(err, ErrInvalidDocument) {
		t.Fatalf("fault %v also unwraps to ErrInvalidDocument", err)
	}
}

// With the hook unset again, the same document validates: the fault came from the hook alone.
func TestValidateWithoutTheHookAcceptsTheExample(t *testing.T) {
	if validator.BeforeSchema != nil {
		t.Fatal("validator.BeforeSchema is set outside a test that sets it")
	}
	if err := validateNoPanic(t, baseBytes(t)); err != nil {
		t.Fatalf("the example must validate: %v", err)
	}
}

// validateNoPanic calls Validate and turns a panic into a test failure naming it.
func validateNoPanic(t *testing.T, doc []byte) error {
	t.Helper()
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("Validate panicked: %v", r)
		}
	}()
	return Validate(doc)
}

// requireInvalidDocument asserts that a refusal unwraps to the shared sentinel.
func requireInvalidDocument(t *testing.T, err error) {
	t.Helper()
	if !errors.Is(err, ErrInvalidDocument) || !errors.Is(err, validation.ErrInvalidDocument) {
		t.Fatalf("error %v does not unwrap to ErrInvalidDocument", err)
	}
	// Every error is exactly one of a refusal and a fault.
	if errors.Is(err, ErrValidatorFault) || errors.Is(err, validation.ErrValidatorFault) {
		t.Fatalf("refusal %v also unwraps to ErrValidatorFault", err)
	}
}

func requireExact(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected %q, got nil", want)
	}
	if err.Error() != want {
		t.Fatalf("error is %q, want %q", err.Error(), want)
	}
	requireInvalidDocument(t, err)
}

func requireFolded(t *testing.T, err error, path, declared string) {
	t.Helper()
	requireExact(t, err, "member "+path+" folds to the declared member \""+declared+"\" but is spelled differently")
}

func requireReserved(t *testing.T, err error, path string) {
	t.Helper()
	requireExact(t, err, "member "+path+" folds to \"AdditionalProperties\", a field the decoded type reserves")
}

func requireNumber(t *testing.T, err error, path string) {
	t.Helper()
	requireExact(t, err, "number at "+path+" is outside the range a float64 can hold")
}

type spelling struct {
	label string
	name  string
}

// foldedSpellings returns the spellings of name that fold to it but differ from it: upper, lower
// and title case, and the Kelvin sign for k and the long s for s where the name has those letters.
func foldedSpellings(t *testing.T, name string) []spelling {
	t.Helper()
	runes := []rune(name)
	title := string(unicode.ToUpper(runes[0])) + string(runes[1:])
	candidates := []spelling{
		{"upper", strings.ToUpper(name)},
		{"lower", strings.ToLower(name)},
		{"title", title},
		{"kelvin sign", strings.NewReplacer("k", "K", "K", "K").Replace(name)},
		{"long s", strings.NewReplacer("s", "ſ", "S", "ſ").Replace(name)},
	}
	seen := map[string]bool{name: true}
	var out []spelling
	for _, c := range candidates {
		if seen[c.name] {
			continue
		}
		seen[c.name] = true
		if !strings.EqualFold(c.name, name) || jsonmembers.FoldMemberName(c.name) != jsonmembers.FoldMemberName(name) {
			t.Fatalf("spelling %q does not fold to %q", c.name, name)
		}
		out = append(out, c)
	}
	return out
}

// memberValue is the base document's value of member, or a schema-valid sample when the base
// leaves the member out.
func memberValue(t *testing.T, member memberSite) any {
	t.Helper()
	if v, ok := objectAt(t, baseDoc(t), member.parent)[member.name]; ok {
		return v
	}
	samples := map[string]any{}
	v, ok := samples[member.String()]
	if !ok {
		t.Fatalf("base document has no %s and no sample value is defined for it", member)
	}
	return v
}

// bindsToDeclaredField reports whether decoding raw into the generated type fills the field of
// member: the type re-encodes the field under its declared name with a non-empty value.
func bindsToDeclaredField(raw []byte, member memberSite) bool {
	var decoded SchemaJson
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return false
	}
	out, err := json.Marshal(decoded)
	if err != nil {
		return false
	}
	var node any
	if err := json.Unmarshal(out, &node); err != nil {
		return false
	}
	for _, seg := range append(clone(member.parent), member.name) {
		switch n := node.(type) {
		case map[string]any:
			next, ok := n[seg]
			if !ok {
				return false
			}
			node = next
		case []any:
			idx, err := strconv.Atoi(seg)
			if err != nil || idx < 0 || idx >= len(n) {
				return false
			}
			node = n[idx]
		default:
			return false
		}
	}
	switch v := node.(type) {
	case nil:
		return false
	case string:
		return v != ""
	case float64:
		return v != 0
	case bool:
		return v
	case map[string]any:
		return len(v) > 0
	case []any:
		return len(v) > 0
	}
	return true
}

// withDuplicate encodes doc with the member name of the object at parent written twice, which no
// Go map can hold, by encoding a marker member beside it and renaming the marker.
func withDuplicate(t *testing.T, doc map[string]any, parent []string, name string) []byte {
	t.Helper()
	obj := objectAt(t, doc, parent)
	value, ok := obj[name]
	if !ok {
		t.Fatalf("base document has no %s", strings.Join(append(clone(parent), name), "."))
	}
	const marker = "duplicate-member-marker"
	obj[marker] = value
	raw := marshal(t, doc)
	delete(obj, marker)
	quotedMarker := []byte(`"` + marker + `"`)
	if bytes.Count(raw, quotedMarker) != 1 {
		t.Fatalf("marker member appears %d times", bytes.Count(raw, quotedMarker))
	}
	quotedName, err := json.Marshal(name)
	if err != nil {
		t.Fatal(err)
	}
	return bytes.Replace(raw, quotedMarker, quotedName, 1)
}

func requireLongNumber(t *testing.T, err error, path string) {
	t.Helper()
	requireExact(t, err, "number at "+path+" has more than 64 characters")
}

// withLeadingDuplicate encodes doc with the member name of the object at parent written twice, the
// first occurrence holding leading and the second the value already there. The leading copy is
// encoded under a marker that sorts before every member name, then renamed.
func withLeadingDuplicate(t *testing.T, doc map[string]any, parent []string, name string, leading any) []byte {
	t.Helper()
	obj := objectAt(t, doc, parent)
	if _, ok := obj[name]; !ok {
		t.Fatalf("document has no %s", strings.Join(append(clone(parent), name), "."))
	}
	const marker = "!leading-duplicate-marker"
	for existing := range obj {
		if existing != marker && existing <= marker {
			t.Fatalf("member %q sorts before the marker", existing)
		}
	}
	obj[marker] = leading
	raw := marshal(t, doc)
	delete(obj, marker)
	quotedMarker := []byte(`"` + marker + `"`)
	if bytes.Count(raw, quotedMarker) != 1 {
		t.Fatalf("marker member appears %d times", bytes.Count(raw, quotedMarker))
	}
	quotedName, err := json.Marshal(name)
	if err != nil {
		t.Fatal(err)
	}
	return bytes.Replace(raw, quotedMarker, quotedName, 1)
}

// unlistedMember is a member name no schema object here lists, so adding it exercises additionalProperties.
const unlistedMember = "unlistedMember"

// requireAmbiguous asserts the member refusal's exact message for path.
func requireAmbiguous(t *testing.T, err error, path string) {
	t.Helper()
	want := "ambiguous member " + path + ": two members of one object fold to the same name"
	if err == nil {
		t.Fatalf("expected %q, got nil", want)
	}
	if err.Error() != want {
		t.Fatalf("error is %q, want %q", err.Error(), want)
	}
	requireInvalidDocument(t, err)
}

// requireValidationError asserts that one of the reported violations is at field.
func requireValidationError(t *testing.T, err error, field string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected a validation error at %s, got nil", field)
	}
	for _, v := range violations(t, err) {
		if strings.HasPrefix(v, field+": ") {
			return
		}
	}
	t.Fatalf("error %q does not name the field %s", err.Error(), field)
}

// requireViolation asserts that one of the reported violations is exactly want.
func requireViolation(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected the violation %q, got nil", want)
	}
	for _, v := range violations(t, err) {
		if v == want {
			return
		}
	}
	t.Fatalf("error %q lacks the violation %q", err.Error(), want)
}

// violations splits a validation error into its violations. No violation may carry a "(root)"
// prefix: a root-level violation is reported by its description alone.
func violations(t *testing.T, err error) []string {
	t.Helper()
	requireInvalidDocument(t, err)
	msg := err.Error()
	var rest string
	switch {
	case strings.HasPrefix(msg, "validation error: "):
		rest = strings.TrimPrefix(msg, "validation error: ")
	case strings.HasPrefix(msg, "validation errors: "):
		rest = strings.TrimPrefix(msg, "validation errors: ")
	default:
		t.Fatalf("error %q is not a validation error", msg)
	}
	parts := strings.Split(rest, "; ")
	for _, v := range parts {
		if strings.HasPrefix(v, "(root)") {
			t.Fatalf("error %q reports a root-level violation with a %q prefix", msg, "(root)")
		}
	}
	return parts
}

func baseBytes(t *testing.T) []byte {
	t.Helper()
	raw, err := os.ReadFile("testdata/base.json")
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// baseDoc decodes numbers as json.Number so a re-marshalled document keeps every integer's spelling.
func baseDoc(t *testing.T) map[string]any {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(baseBytes(t)))
	dec.UseNumber()
	var doc map[string]any
	if err := dec.Decode(&doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

func marshal(t *testing.T, doc any) []byte {
	t.Helper()
	out, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// objectAt returns the object at path. Every object and array on path must already exist in the
// document, otherwise the case would not reach the member it claims to test. A segment of digits
// is an array index: the walker refuses a property named with digits only.
func objectAt(t *testing.T, doc map[string]any, path []string) map[string]any {
	t.Helper()
	var node any = doc
	for i, seg := range path {
		switch n := node.(type) {
		case map[string]any:
			next, ok := n[seg]
			if !ok {
				t.Fatalf("base document has no %s", strings.Join(path[:i+1], "."))
			}
			node = next
		case []any:
			idx, err := strconv.Atoi(seg)
			if err != nil || idx < 0 || idx >= len(n) {
				t.Fatalf("base document has no element %s", strings.Join(path[:i+1], "."))
			}
			node = n[idx]
		default:
			t.Fatalf("base document %s is neither an object nor an array", strings.Join(path[:i], "."))
		}
	}
	obj, ok := node.(map[string]any)
	if !ok {
		t.Fatalf("base document %s is not an object", strings.Join(path, "."))
	}
	return obj
}

func setMember(t *testing.T, doc map[string]any, parent []string, name string, value any) {
	t.Helper()
	objectAt(t, doc, parent)[name] = value
}

// jsonPath spells a member's location the way the member scan reports it: "$", ".name" for an
// object member and "[i]" for an array element.
func jsonPath(parent []string, name string) string {
	var b strings.Builder
	b.WriteString("$")
	for _, seg := range parent {
		if isIndex(seg) {
			b.WriteString("[" + seg + "]")
		} else {
			b.WriteString("." + seg)
		}
	}
	b.WriteString("." + name)
	return b.String()
}

func isIndex(seg string) bool {
	if seg == "" {
		return false
	}
	for _, r := range seg {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// caseTwin returns name with its letter case changed, so the two differ but fold to one name.
func caseTwin(t *testing.T, name string) string {
	t.Helper()
	twin := strings.ToUpper(name)
	if twin == name {
		twin = strings.ToLower(name)
	}
	if twin == name || jsonmembers.FoldMemberName(twin) != jsonmembers.FoldMemberName(name) {
		t.Fatalf("no case twin for member name %q", name)
	}
	return twin
}

func differentValueOfSameType(t *testing.T, v any) any {
	t.Helper()
	switch c := v.(type) {
	case string:
		return c + "-other"
	case float64:
		return c + 1
	case bool:
		return !c
	default:
		t.Fatalf("no different-value rule for const %v (%T)", v, v)
		return nil
	}
}

type memberSite struct {
	parent []string
	name   string
}

func (m memberSite) String() string {
	return strings.Join(append(append([]string{}, m.parent...), m.name), ".")
}

type constSite struct {
	memberSite
	value    any
	contains bool
}

func (c constSite) path() string { return c.memberSite.String() }

func (c constSite) String() string {
	if c.contains {
		return c.path() + " (contains)"
	}
	return c.path()
}

type objectSite struct {
	path       []string
	properties map[string]any
}

func (o objectSite) display() string {
	if len(o.path) == 0 {
		return "(root)"
	}
	return strings.Join(o.path, ".")
}

type schemaSites struct {
	declared              []memberSite
	required              []memberSite
	consts                []constSite
	open                  []objectSite
	closed                []objectSite
	nullRejectingOptional []memberSite
}

// annotationKeywords carry no assertion and no subschema.
var annotationKeywords = map[string]bool{
	"description": true, "title": true, "$comment": true, "$schema": true, "$id": true,
	"examples": true, "default": true,
}

// leafKeywords assert on the instance without holding a subschema.
var leafKeywords = map[string]bool{
	"type": true, "required": true, "const": true, "enum": true, "pattern": true, "format": true,
	"minLength": true, "maxLength": true, "minimum": true, "maximum": true,
	"exclusiveMinimum": true, "exclusiveMaximum": true, "multipleOf": true,
	"minItems": true, "maxItems": true, "uniqueItems": true,
	"minProperties": true, "maxProperties": true,
}

// walkedKeywords hold subschemas the walker descends into. additionalProperties is accepted only
// as a boolean; a schema-valued one fails the walk.
var walkedKeywords = map[string]bool{
	"properties": true, "items": true, "contains": true, "additionalProperties": true,
}

// walkEmbeddedSchema visits every schema reachable from the root through properties, items and
// contains, an array's items standing for element 0 of that array. It fails closed: a keyword it
// does not understand fails the test, so the "every" in each test above stays true as the schema
// grows.
func walkEmbeddedSchema(t *testing.T) schemaSites {
	t.Helper()
	var root map[string]any
	if err := json.Unmarshal(schemaJSON, &root); err != nil {
		t.Fatalf("embedded schema is not valid JSON: %v", err)
	}
	var sites schemaSites
	var visit func(schema map[string]any, path []string, underContains bool)
	visit = func(schema map[string]any, path []string, underContains bool) {
		where := "(root)"
		if len(path) > 0 {
			where = strings.Join(path, ".")
		}
		for kw := range schema {
			if !annotationKeywords[kw] && !leafKeywords[kw] && !walkedKeywords[kw] {
				t.Fatalf("schema walk does not understand keyword %q at %s", kw, where)
			}
		}
		if underContains {
			// Element 0 need not be the element a contains matches, so a structural subschema
			// there cannot be mapped onto the base document.
			for _, kw := range []string{"properties", "items", "contains", "required", "additionalProperties"} {
				if _, ok := schema[kw]; ok {
					t.Fatalf("schema walk does not understand keyword %q under contains at %s", kw, where)
				}
			}
			return
		}

		props := map[string]any{}
		if raw, ok := schema["properties"]; ok {
			p, ok := raw.(map[string]any)
			if !ok {
				t.Fatalf("properties at %s is not an object", where)
			}
			props = p
		}
		isObject := typeIncludes(t, schema, "object", where)
		if len(props) > 0 && !isObject {
			t.Fatalf("schema at %s has properties but is not typed object", where)
		}
		if _, ok := schema["required"]; ok && !isObject {
			t.Fatalf("schema at %s has required but is not typed object", where)
		}

		required := map[string]bool{}
		if raw, ok := schema["required"]; ok {
			req, ok := raw.([]any)
			if !ok {
				t.Fatalf("required at %s is not an array", where)
			}
			for _, r := range req {
				name, ok := r.(string)
				if !ok {
					t.Fatalf("required entry %v at %s is not a string", r, where)
				}
				required[name] = true
				sites.required = append(sites.required, memberSite{parent: clone(path), name: name})
			}
		}

		if isObject {
			open := true
			if raw, ok := schema["additionalProperties"]; ok {
				ap, ok := raw.(bool)
				if !ok {
					t.Fatalf("schema walk does not understand a schema-valued additionalProperties at %s", where)
				}
				open = ap
			}
			site := objectSite{path: clone(path), properties: props}
			if open {
				sites.open = append(sites.open, site)
			} else {
				sites.closed = append(sites.closed, site)
			}
		} else if _, ok := schema["additionalProperties"]; ok {
			t.Fatalf("schema at %s has additionalProperties but is not typed object", where)
		}

		names := make([]string, 0, len(props))
		for name := range props {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names {
			if isIndex(name) {
				t.Fatalf("property %q at %s would be read as an array index", name, where)
			}
			child, ok := props[name].(map[string]any)
			if !ok {
				t.Fatalf("property %s at %s is not a schema object", name, where)
			}
			member := memberSite{parent: clone(path), name: name}
			sites.declared = append(sites.declared, member)
			if c, ok := child["const"]; ok {
				sites.consts = append(sites.consts, constSite{memberSite: member, value: c})
			}
			if contains, ok := child["contains"].(map[string]any); ok {
				if c, ok := contains["const"]; ok {
					sites.consts = append(sites.consts, constSite{memberSite: member, value: c, contains: true})
				}
			}
			if !required[name] && rejectsNull(t, child, where+"."+name) {
				sites.nullRejectingOptional = append(sites.nullRejectingOptional, member)
			}
			visit(child, append(clone(path), name), false)
		}

		if raw, ok := schema["items"]; ok {
			items, ok := raw.(map[string]any)
			if !ok {
				t.Fatalf("schema walk does not understand a non-object items at %s", where)
			}
			visit(items, append(clone(path), "0"), false)
		}
		if raw, ok := schema["contains"]; ok {
			contains, ok := raw.(map[string]any)
			if !ok {
				t.Fatalf("schema walk does not understand a non-object contains at %s", where)
			}
			visit(contains, path, true)
		}
	}
	visit(root, nil, false)
	sortSites(&sites)
	return sites
}

// typeIncludes reports whether the schema's type keyword names want, as a string or in a list.
func typeIncludes(t *testing.T, schema map[string]any, want, where string) bool {
	t.Helper()
	raw, ok := schema["type"]
	if !ok {
		return false
	}
	switch ty := raw.(type) {
	case string:
		return ty == want
	case []any:
		for _, e := range ty {
			s, ok := e.(string)
			if !ok {
				t.Fatalf("type entry %v at %s is not a string", e, where)
			}
			if s == want {
				return true
			}
		}
		return false
	default:
		t.Fatalf("type at %s is neither a string nor a list", where)
		return false
	}
}

// rejectsNull reports whether the schema refuses a null instance through type, const or enum.
func rejectsNull(t *testing.T, schema map[string]any, where string) bool {
	t.Helper()
	if _, ok := schema["type"]; ok && !typeIncludes(t, schema, "null", where) {
		return true
	}
	if c, ok := schema["const"]; ok && c != nil {
		return true
	}
	if raw, ok := schema["enum"]; ok {
		values, ok := raw.([]any)
		if !ok {
			t.Fatalf("enum at %s is not an array", where)
		}
		for _, v := range values {
			if v == nil {
				return false
			}
		}
		return true
	}
	return false
}

func clone(path []string) []string {
	return append([]string{}, path...)
}

func sortSites(s *schemaSites) {
	byMember := func(m []memberSite) {
		sort.Slice(m, func(i, j int) bool { return m[i].String() < m[j].String() })
	}
	byObject := func(o []objectSite) {
		sort.Slice(o, func(i, j int) bool { return o[i].display() < o[j].display() })
	}
	byMember(s.declared)
	byMember(s.required)
	byMember(s.nullRejectingOptional)
	byObject(s.open)
	byObject(s.closed)
	sort.Slice(s.consts, func(i, j int) bool { return s.consts[i].String() < s.consts[j].String() })
}

// A number token longer than 64 characters, an exponent beyond 400 in magnitude, and a non-zero
// number that rounds to zero are refused at a typed position before the schema runs.
func TestValidateRefusesUnrepresentableNumberTokens(t *testing.T) {
	cases := []struct {
		name   string
		number string
		long   bool
	}{
		{"token longer than 64 characters", "10000000000000000000000000000000000000000000000000000000000000000", true},
		{"exponent beyond 400 in magnitude", "1e-999999", false},
		{"zero with an exponent beyond 400", "0e-999999", false},
		{"non-zero number that rounds to zero", "1e-330", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			doc := baseDoc(t)
			setMember(t, doc, []string{"accepted"}, "maxTimeoutSeconds", json.Number(c.number))
			err := validateNoPanic(t, marshal(t, doc))
			if c.long {
				requireLongNumber(t, err, "$.accepted.maxTimeoutSeconds")
				return
			}
			requireNumber(t, err, "$.accepted.maxTimeoutSeconds")
		})
	}
}

// A third-party extension is carried for others, so its numbers are only refused when a float64
// cannot hold them; the length and exponent bounds apply to the payment-identifier extension and to
// undeclared root members as everywhere else.
func TestValidateBoundsThirdPartyExtensionNumbersByRangeOnly(t *testing.T) {
	const digits78 = "100000000000000000000000000000000000000000000000000000000000000000000000000000"
	t.Run("accepted in a third-party extension", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"extensions"}, "other-ext", map[string]any{
			"amount": json.Number(digits78),
			"scale":  json.Number("0e500"),
			"list":   []any{json.Number("1"), json.Number("2"), json.Number("3"), json.Number(digits78)},
		})
		if err := validateNoPanic(t, marshal(t, doc)); err != nil {
			t.Fatalf("a long integer and a large exponent on zero in a third-party extension must validate: %v", err)
		}
	})
	refused := []struct {
		name   string
		number string
		path   string
	}{
		{"underflow", "1e-999999", "$.extensions.other-ext.amount"},
		{"overflow", "1e500", "$.extensions.other-ext.amount"},
		{"long mantissa that overflows", "1000000000000000000000000000000000000000000000000000000000000000000000e300", "$.extensions.other-ext.amount"},
	}
	for _, c := range refused {
		t.Run(c.name+" in a third-party extension", func(t *testing.T) {
			doc := baseDoc(t)
			setMember(t, doc, []string{"extensions"}, "other-ext", map[string]any{"amount": json.Number(c.number)})
			requireNumber(t, validateNoPanic(t, marshal(t, doc)), c.path)
		})
	}
	t.Run("long integer in the payment-identifier extension", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"extensions", "payment-identifier", "info"}, "n", json.Number(digits78))
		requireLongNumber(t, validateNoPanic(t, marshal(t, doc)), "$.extensions.payment-identifier.info.n")
	})
	t.Run("large exponent on zero in the payment-identifier extension", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"extensions", "payment-identifier", "info"}, "n", json.Number("0e500"))
		requireNumber(t, validateNoPanic(t, marshal(t, doc)), "$.extensions.payment-identifier.info.n")
	})
	t.Run("long integer in an undeclared root member", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, nil, unlistedMember, json.Number(digits78))
		requireLongNumber(t, validateNoPanic(t, marshal(t, doc)), "$.unlistedMember")
	})
	t.Run("large exponent on zero in an undeclared root member", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, nil, unlistedMember, json.Number("0e500"))
		requireNumber(t, validateNoPanic(t, marshal(t, doc)), "$.unlistedMember")
	})
}

// What a document Validate accepts decodes to: the example, and the example with an unlisted
// member added to every open object, are decoded into the generated type and re-encoded with
// encoding/json. Every member the schema declares comes back with the value the schema checked,
// and is absent exactly where it was absent. For undeclared members of an open object the
// generated types behave in one of three ways, pinned here per position: they keep the member in
// place (an object the type holds as a map), they keep it under an "AdditionalProperties" member
// (a catch-all field, which encoding/json encodes under the field's name), or they drop it.
func TestDecodedTypeCarriesTheMembersTheSchemaChecked(t *testing.T) {
	documents := map[string]func(t *testing.T) []byte{
		"example": baseBytes,
		// Every optional declared member set, so a broken json tag on an optional field fails.
		"example with every optional declared member set": func(t *testing.T) []byte {
			sites := walkEmbeddedSchema(t)
			required := map[string]bool{}
			for _, m := range sites.required {
				required[m.String()] = true
			}
			doc := baseDoc(t)
			optional := 0
			for _, m := range sites.declared {
				if !required[m.String()] {
					setMember(t, doc, m.parent, m.name, memberValue(t, m))
					optional++
				}
			}
			if optional == 0 {
				t.Fatal("the schema walk found no optional declared member")
			}
			return marshal(t, doc)
		},
		"example with an unlisted member in every open object": func(t *testing.T) []byte {
			doc := baseDoc(t)
			for _, obj := range walkEmbeddedSchema(t).open {
				setMember(t, doc, obj.path, unlistedMember, "unlisted value")
			}
			return marshal(t, doc)
		},
	}
	for name, build := range documents {
		t.Run(name, func(t *testing.T) {
			raw := build(t)
			if err := validateNoPanic(t, raw); err != nil {
				t.Fatalf("the document must validate: %v", err)
			}
			var decoded SchemaJson
			if err := json.Unmarshal(raw, &decoded); err != nil {
				t.Fatalf("decoding into the generated type: %v", err)
			}
			reencoded, err := json.Marshal(decoded)
			if err != nil {
				t.Fatalf("re-encoding the generated type: %v", err)
			}
			var schema map[string]any
			if err := json.Unmarshal(schemaJSON, &schema); err != nil {
				t.Fatal(err)
			}
			c := &decodeComparison{t: t, refs: nil, kept: map[string]bool{}, nested: map[string]bool{}, dropped: map[string]bool{}}
			c.compare(schema, decodeNumbers(t, raw), decodeNumbers(t, reencoded), nil)
			if name != "example with an unlisted member in every open object" {
				return
			}
			for label, got := range map[string]map[string]bool{"kept in place": c.kept, "kept under AdditionalProperties": c.nested, "dropped": c.dropped} {
				want := map[string][]string{
					"kept in place":                   {"accepted.extra.atum", "payload.paymentRequest.presentation.verifiableCredential.0"},
					"kept under AdditionalProperties": {"(root)", "accepted", "payload.paymentRequest", "payload.paymentRequest.destination.0", "payload.paymentRequest.presentation", "payload.paymentRequest.presentation.proof", "payload.paymentRequest.sender_auth", "payload.paymentRequest.sender_auth.signed_messages.0", "payload.paymentRequest.source"},
					"dropped":                         {"accepted.extra", "extensions", "extensions.payment-identifier", "extensions.payment-identifier.info"},
				}[label]
				if strings.Join(sortedSet(got), ",") != strings.Join(want, ",") {
					t.Errorf("undeclared members %s at %v, want %v", label, sortedSet(got), want)
				}
			}
		})
	}
}

type decodeComparison struct {
	t                     *testing.T
	refs                  map[string][]byte
	kept, nested, dropped map[string]bool
}

func (c *decodeComparison) compare(schema map[string]any, original, reencoded any, path []string) {
	c.t.Helper()
	where := "(root)"
	if len(path) > 0 {
		where = strings.Join(path, ".")
	}
	if ref, ok := schema["$ref"].(string); ok {
		target, ok := c.refs[ref]
		if !ok {
			c.t.Fatalf("no schema for $ref %q at %s", ref, where)
		}
		var resolved map[string]any
		if err := json.Unmarshal(target, &resolved); err != nil {
			c.t.Fatal(err)
		}
		schema = resolved
	}
	// A value with no object schema (an empty schema, for one) is compared whole.
	if ty, _ := schema["type"].(string); ty != "object" {
		if _, isArray := original.([]any); !isArray || ty != "array" {
			if !reflect.DeepEqual(original, reencoded) {
				c.t.Fatalf("%s re-encoded as %v (%T), want %v (%T)", where, reencoded, reencoded, original, original)
			}
			return
		}
	}
	switch o := original.(type) {
	case map[string]any:
		r, ok := reencoded.(map[string]any)
		if !ok {
			c.t.Fatalf("%s re-encoded as %T, want an object", where, reencoded)
		}
		props, _ := schema["properties"].(map[string]any)
		for name, sub := range props {
			ov, inOriginal := o[name]
			rv, inReencoded := r[name]
			if inOriginal != inReencoded {
				c.t.Fatalf("declared member %s.%s present %v in the document but %v after decoding", where, name, inOriginal, inReencoded)
			}
			if inOriginal {
				subSchema, _ := sub.(map[string]any)
				c.compare(subSchema, ov, rv, append(clone(path), name))
			}
		}
		catchAll, _ := r["AdditionalProperties"].(map[string]any)
		for name, ov := range o {
			if _, declared := props[name]; declared {
				continue
			}
			if rv, ok := r[name]; ok {
				if !reflect.DeepEqual(ov, rv) {
					c.t.Fatalf("undeclared member %s.%s re-encoded as %v, want %v", where, name, rv, ov)
				}
				c.kept[where] = true
				continue
			}
			if rv, ok := catchAll[name]; ok {
				if !reflect.DeepEqual(ov, rv) {
					c.t.Fatalf("undeclared member %s.%s kept as %v, want %v", where, name, rv, ov)
				}
				c.nested[where] = true
				continue
			}
			c.dropped[where] = true
		}
		for name := range r {
			_, declared := props[name]
			_, inOriginal := o[name]
			if !declared && !inOriginal && name != "AdditionalProperties" {
				c.t.Fatalf("decoding added member %s.%s", where, name)
			}
		}
	case []any:
		r, ok := reencoded.([]any)
		if !ok || len(r) != len(o) {
			c.t.Fatalf("%s re-encoded as %v, want %d elements", where, reencoded, len(o))
		}
		items, _ := schema["items"].(map[string]any)
		for i := range o {
			c.compare(items, o[i], r[i], append(clone(path), strconv.Itoa(i)))
		}
	default:
		if !reflect.DeepEqual(original, reencoded) {
			c.t.Fatalf("%s re-encoded as %v (%T), want %v (%T)", where, reencoded, reencoded, original, original)
		}
	}
}

func decodeNumbers(t *testing.T, raw []byte) any {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

func sortedSet(set map[string]bool) []string {
	out := []string{}
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// Inside a third-party extension the exponent is bounded at 9999 in magnitude; within that bound
// the verdict is exactly whether a float64 can hold the value. Every mantissa here stays within the
// 800-digit bound, so the exponent bound and the range check are what decide. With at most 800
// digits no non-zero value whose exponent reaches 10000 in magnitude is in range, so only a zero
// mantissa isolates the exponent bound from the range check; both report the range message.
func TestValidateBoundsThirdPartyExtensionExponents(t *testing.T) {
	zeros := strings.Repeat("0", 800)
	cases := []struct {
		name   string
		number string
		ok     bool
	}{
		{"800-digit tiny mantissa with a huge positive exponent", "0." + zeros[:798] + "1e1000000000", false},
		{"800-digit huge mantissa with a huge negative exponent", "1" + zeros[:799] + "e-1000000000", false},
		{"800-digit tiny mantissa with an exponent of 10000", "0." + zeros[:798] + "1e10000", false},
		{"800-digit huge mantissa with an exponent of -10000", "1" + zeros[:799] + "e-10000", false},
		{"800-digit tiny mantissa with an exponent of 9999", "0." + zeros[:798] + "1e9999", false},
		{"800-digit huge mantissa with an exponent of -9999", "1" + zeros[:799] + "e-9999", false},
		{"exponent of 10000", "1e10000", false},
		// Zero is in range at any exponent, so only the exponent bound can refuse these.
		{"zero with an exponent of 10000", "0e10000", false},
		{"zero with an exponent of -10000", "0e-10000", false},
		{"zero with an exponent of 9999", "0e9999", true},
		{"zero with an exponent of -9999", "0e-9999", true},
		{"zero with an exponent of 500", "0e500", true},
		{"78-digit integer", "100000000000000000000000000000000000000000000000000000000000000000000000000000", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			doc := baseDoc(t)
			setMember(t, doc, []string{"extensions"}, "other-ext", map[string]any{"amount": json.Number(c.number)})
			err := validateNoPanic(t, marshal(t, doc))
			if c.ok {
				if err != nil {
					t.Fatalf("Validate = %v, want nil", err)
				}
				return
			}
			requireNumber(t, err, "$.extensions.other-ext.amount")
		})
	}
}

func requireDigits(t *testing.T, err error, path string) {
	t.Helper()
	requireExact(t, err, "number at "+path+" has more than 800 digits")
}

// Inside a third-party extension a mantissa (the token before any exponent) holds at most 800
// decimal digits, counting leading zeros and digits on both sides of the point but not the sign or
// the point. The bound keeps the range verdict within what a float64 parser resolves exactly, and
// it is checked before the exponent bound and the range check. In the payment-identifier extension
// and in undeclared root members the 64-character bound still refuses first.
func TestValidateBoundsThirdPartyExtensionDigits(t *testing.T) {
	const path = "$.extensions.other-ext.amount"
	zeros := strings.Repeat("0", 801)
	cases := []struct {
		name    string
		number  string
		require func(t *testing.T, err error, path string)
	}{
		{"800-digit integer mantissa scaled to 1", "1" + zeros[:799] + "e-799", nil},
		{"negative 800-digit mantissa scaled to -1", "-1" + zeros[:799] + "e-799", nil},
		{"800 digits around a point", "1." + zeros[:799], nil},
		{"800-digit fractional mantissa scaled to 1e201", "0." + zeros[:798] + "1e1000", nil},
		{"800-digit mantissa scaled to 1e308", "1" + zeros[:799] + "e-491", nil},
		{"800-digit mantissa scaled to 1e-323", "0." + zeros[:798] + "1e476", nil},
		{"800-digit mantissa scaled to 1e309", "1" + zeros[:799] + "e-490", requireNumber},
		{"800-digit mantissa scaled to 1e-324", "0." + zeros[:798] + "1e475", requireNumber},

		{"801-digit integer mantissa scaled to 1", "1" + zeros[:800] + "e-800", requireDigits},
		{"negative 801-digit integer mantissa scaled to -1", "-1" + zeros[:800] + "e-800", requireDigits},
		{"801 digits around a point", "1." + zeros[:800], requireDigits},
		{"801-digit mantissa of leading zeros scaled to 1", "0." + zeros[:799] + "1e800", requireDigits},
		{"801 zero digits", "0." + zeros[:800], requireDigits},
		{"801-digit mantissa with an upper-case exponent marker", "1" + zeros[:800] + "E-800", requireDigits},
		// The digit bound is checked first, so it names a number other rules would also refuse.
		{"801-digit mantissa with an exponent of -10000", "1" + zeros[:800] + "e-10000", requireDigits},
		{"801-digit mantissa that overflows", "1" + zeros[:800] + "e300", requireDigits},
		{"801-digit mantissa that underflows", "0." + zeros[:799] + "1e-300", requireDigits},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			doc := baseDoc(t)
			setMember(t, doc, []string{"extensions"}, "other-ext", map[string]any{"amount": json.Number(c.number)})
			err := validateNoPanic(t, marshal(t, doc))
			if c.require == nil {
				if err != nil {
					t.Fatalf("Validate = %v, want nil", err)
				}
				return
			}
			c.require(t, err, path)
		})
	}
	t.Run("801-digit integer in the payment-identifier extension", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"extensions", "payment-identifier", "info"}, "n", json.Number("1"+zeros[:800]))
		requireLongNumber(t, validateNoPanic(t, marshal(t, doc)), "$.extensions.payment-identifier.info.n")
	})
	t.Run("801-digit integer in an undeclared root member", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, nil, unlistedMember, json.Number("1"+zeros[:800]))
		requireLongNumber(t, validateNoPanic(t, marshal(t, doc)), "$.unlistedMember")
	})
}

// An extension name that folds to the declared payment-identifier is not third-party data, so the
// strict number bounds apply under it.
func TestValidateTreatsAFoldedPaymentIdentifierAsDeclared(t *testing.T) {
	doc := baseDoc(t)
	extensions := objectAt(t, doc, []string{"extensions"})
	delete(extensions, "payment-identifier")
	extensions["Payment-Identifier"] = map[string]any{"info": map[string]any{"n": json.Number("100000000000000000000000000000000000000000000000000000000000000000000000000000")}}
	err := validateNoPanic(t, marshal(t, doc))
	if err == nil {
		t.Fatal("a folded payment-identifier carrying a 78-digit number was accepted")
	}
	// The number check runs before the declared-name rule, so only a name classified as declared
	// yields the strict length refusal here.
	requireLongNumber(t, err, "$.extensions.Payment-Identifier.info.n")
}

// The work is linear in the document: deep nesting holding many numbers is judged quickly. The
// timer turns a regression into a failure rather than a hang.
func TestValidateIsFastOnDeepNestingWithManyNumbers(t *testing.T) {
	const depth, count = 5000, 200000
	doc := strings.Repeat("[", depth) + strings.Repeat("1,", count) + "1" + strings.Repeat("]", depth)
	done := make(chan error, 1)
	go func() { done <- Validate([]byte(doc)) }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("an array document was accepted")
		}
		requireInvalidDocument(t, err)
	case <-time.After(10 * time.Second):
		t.Fatal("Validate did not finish within 10 seconds")
	}
}
