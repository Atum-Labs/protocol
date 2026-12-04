package request

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
	"unicode"

	"github.com/atum-labs/protocol/schemas/apis/x402/v1/bindings/go/internal/validation"
	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/jsonmembers"
	"github.com/xeipuuv/gojsonschema"
)

// The schema is embedded, so it has to compile with nothing but this module's own files on disk.
func TestEmbeddedSchemaCompiles(t *testing.T) {
	if len(schemaJSON) == 0 {
		t.Fatal("embedded request schema is empty")
	}
	if len(extraSchemaJSON) == 0 {
		t.Fatal("embedded extra schema is empty")
	}
	if _, err := compileSchema(); err != nil {
		t.Fatalf("embedded request schema failed to compile afresh: %v", err)
	}
	if _, err := getValidator(); err != nil {
		t.Fatalf("embedded request schema failed to compile: %v", err)
	}
}

// An empty object must fail validation, never schema loading — a loading failure means the embed is broken.
func TestValidateReportsValidationNotLoadFailure(t *testing.T) {
	err := Validate([]byte(`{}`))
	if err == nil {
		t.Fatal("expected an empty object to fail request validation")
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
	const want = "/apis/x402/v1/request/schema.json"
	if !strings.HasSuffix(doc.ID, want) {
		t.Fatalf("embedded schema $id is %q, want one ending %q", doc.ID, want)
	}
}

// The referenced schema is registered under its own $id, so the embedded copy must be the extra
// schema and not some other one.
func TestEmbeddedReferencedSchemaIsTheExtraSchema(t *testing.T) {
	var doc struct {
		ID string `json:"$id"`
	}
	if err := json.Unmarshal(extraSchemaJSON, &doc); err != nil {
		t.Fatalf("embedded extra schema is not valid JSON: %v", err)
	}
	const want = "/apis/x402/v1/extra/schema.json"
	if !strings.HasSuffix(doc.ID, want) {
		t.Fatalf("embedded extra schema $id is %q, want one ending %q", doc.ID, want)
	}
}

// Both packages validate the same extra object, so the request package's copy of the extra schema
// must be the extra package's embedded schema byte for byte; a drifted copy would let the two
// disagree on the same document.
func TestEmbeddedReferencedSchemaMatchesTheExtraPackage(t *testing.T) {
	want, err := os.ReadFile("../extra/schema.json")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(extraSchemaJSON, want) {
		t.Fatal("the request package's copy of the extra schema differs from the extra package's embedded schema")
	}
}

// compileSchema builds a new schema on every call, so a test can observe what compiling does.
func TestCompileSchemaCompilesAfresh(t *testing.T) {
	first, err := compileSchema()
	if err != nil {
		t.Fatal(err)
	}
	second, err := compileSchema()
	if err != nil {
		t.Fatal(err)
	}
	if first == second {
		t.Fatal("compileSchema returned the same schema twice, want a fresh compile per call")
	}
}

// The reference to the extra schema resolves to the embedded copy, never to a file. A file at the
// path the reference would resolve to on disk is planted with a schema that rejects everything and
// with one that accepts everything; with either in place the verdicts must stay the embedded ones.
func TestCompileSchemaNeverReadsTheReferencedSchemaFromDisk(t *testing.T) {
	valid := baseBytes(t)
	nullNetwork := func() []byte {
		doc := baseDoc(t)
		setMember(t, doc, []string{"extra", "destination"}, "network", nil)
		return marshal(t, doc)
	}()
	unlisted := func() []byte {
		doc := baseDoc(t)
		setMember(t, doc, []string{"extra"}, unlistedMember, nil)
		return marshal(t, doc)
	}()
	poisons := map[string]string{
		"reject-all file": `false`,
		"accept-all file": `{}`,
	}
	for name, poison := range poisons {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			t.Chdir(dir)
			if err := os.MkdirAll(filepath.Join(dir, "apis", "x402", "v1", "extra"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "apis", "x402", "v1", "extra", "schema.json"), []byte(poison), 0o644); err != nil {
				t.Fatal(err)
			}
			compiled, err := compileSchema()
			if err != nil {
				t.Fatalf("compileSchema with a planted file: %v", err)
			}
			if fields := violatedFields(t, compiled, valid); len(fields) != 0 {
				t.Fatalf("the example must validate, got violations at %v", fields)
			}
			if fields := violatedFields(t, compiled, nullNetwork); !containsString(fields, "extra.destination.network") {
				t.Fatalf("a null extra.destination.network must be refused at that field, got %v", fields)
			}
			if fields := violatedFields(t, compiled, unlisted); !containsString(fields, "extra") {
				t.Fatalf("an unlisted member in extra must be refused at extra, got %v", fields)
			}
		})
	}
}

// The $id alone can be right while the body is a sibling's; a sibling document must not pass.
func TestValidateRejectsTheSiblingDocuments(t *testing.T) {
	for _, sibling := range []string{"extra", "payload"} {
		t.Run(sibling, func(t *testing.T) {
			raw, err := os.ReadFile("../" + sibling + "/testdata/base.json")
			if err != nil {
				t.Fatal(err)
			}
			err = Validate(raw)
			if err == nil {
				t.Fatalf("expected the %s example to fail request validation", sibling)
			}
			// A root-level violation carries its description alone, with no field prefix.
			requireViolation(t, err, "source is required")
		})
	}
}

// The example has no folded-twin members, so the member refusal must not reject it.
func TestValidateAcceptsTheExample(t *testing.T) {
	raw := baseBytes(t)
	if path, err := jsonmembers.FirstAmbiguousMember(raw); err != nil || path != "" {
		t.Fatalf("the base document must be twin-free, got path %q, err %v", path, err)
	}
	if err := Validate(raw); err != nil {
		t.Fatalf("the example request must validate: %v", err)
	}
	if err := Validate(marshal(t, baseDoc(t))); err != nil {
		t.Fatalf("the re-encoded example request must validate: %v", err)
	}
}

// null is one well-formed JSON value, so it reaches the schema, whose root type refuses it.
func TestValidateRejectsNullDocument(t *testing.T) {
	err := Validate([]byte(`null`))
	if err == nil {
		t.Fatal("expected a null document to fail request validation")
	}
	requireViolation(t, err, "Invalid type. Expected: object, given: null")
}

// One violation is reported singular, with gojsonschema's dotted field path and description verbatim.
func TestValidateFormatsASingleViolation(t *testing.T) {
	doc := baseDoc(t)
	setMember(t, doc, []string{"source"}, "network", nil)
	err := Validate(marshal(t, doc))
	if err == nil {
		t.Fatal("expected a null source.network to fail request validation")
	}
	const want = "validation error: source.network: Invalid type. Expected: string, given: null"
	if err.Error() != want {
		t.Fatalf("error is %q, want %q", err.Error(), want)
	}
	requireInvalidDocument(t, err)
}

// Several violations are reported plural and each one appears, joined by "; ", so none is dropped.
func TestValidateFormatsSeveralViolations(t *testing.T) {
	doc := baseDoc(t)
	setMember(t, doc, []string{"source"}, "network", nil)
	setMember(t, doc, []string{"extra", "destination"}, "network", nil)
	err := Validate(marshal(t, doc))
	if err == nil {
		t.Fatal("expected two null members to fail request validation")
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
		"source.network: Invalid type. Expected: string, given: null",
		"extra.destination.network: Invalid type. Expected: string, given: null",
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
		"invalid JSON":            []byte(`{"source":}`),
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
	if got, want := len(sites.declared), 20; got != want {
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
	doc := append([]byte(`{"source":{},`), raw[1:]...)
	requireAmbiguous(t, Validate(doc), "$.source")
}

// The whole document is scanned for twins, so two unlisted members below the root that fold
// together are refused as ambiguous before the closed object's schema sees them.
func TestValidateRefusesFoldedUnlistedMembersInAClosedObject(t *testing.T) {
	doc := baseDoc(t)
	setMember(t, doc, []string{"extra", "destination"}, "foo", 1)
	setMember(t, doc, []string{"extra", "destination"}, "FOO", 2)
	requireAmbiguous(t, validateNoPanic(t, marshal(t, doc)), "$.extra.destination.foo")
}

// An exact repeat of a member name below the root is refused as ambiguous at its path.
func TestValidateRefusesAnExactDuplicateBelowTheRoot(t *testing.T) {
	cases := []struct {
		parent []string
		name   string
	}{
		{[]string{"extra", "destination"}, "network"},
		{[]string{"extra"}, "destination"},
	}
	for _, c := range cases {
		path := jsonPath(c.parent, c.name)
		t.Run(path, func(t *testing.T) {
			requireAmbiguous(t, validateNoPanic(t, withDuplicate(t, baseDoc(t), c.parent, c.name)), path)
		})
	}
}

// The member refusal runs before the schema, so a document with both a twin and a schema violation
// reports the twin.
func TestValidateReportsAmbiguityBeforeSchemaViolations(t *testing.T) {
	doc := baseDoc(t)
	setMember(t, doc, []string{"source"}, "network", nil)
	setMember(t, doc, nil, "EXTRA", doc["extra"])
	requireAmbiguous(t, Validate(marshal(t, doc)), "$.extra")
}

// The member rules run before the schema too, so a misspelled declared member or an out-of-range
// number is what a document that also violates the schema reports.
func TestValidateAppliesMemberRulesBeforeSchemaViolations(t *testing.T) {
	t.Run("folded spelling", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"source"}, "network", nil)
		delete(objectAt(t, doc, []string{"extra", "destination"}), "address")
		setMember(t, doc, []string{"extra", "destination"}, "ADDRESS", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8")
		requireFolded(t, validateNoPanic(t, marshal(t, doc)), "$.extra.destination.ADDRESS", "address")
	})
	t.Run("number beyond float64 range", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"source"}, "network", nil)
		setMember(t, doc, []string{"extra", "destination"}, "asset", json.Number("1e309"))
		requireNumber(t, validateNoPanic(t, marshal(t, doc)), "$.extra.destination.asset")
	})
}

// Every required member is checked by the schema's own walk, so a member added to the schema is
// covered without a hand-kept list. The floor stops a walker that finds nothing from passing.
func TestValidateRejectsNullInEveryRequiredMember(t *testing.T) {
	sites := walkEmbeddedSchema(t)
	// The request's own 5 plus the referenced extra schema's 12, under extra.
	if got, want := len(sites.required), 17; got != want {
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
	// The request carries no const today; the cases below cover any that is added.
	want := []string{}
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
// admits them as null.
func TestValidateAcceptsNullInEveryOpenObject(t *testing.T) {
	sites := walkEmbeddedSchema(t)
	got := make([]string, 0, len(sites.open))
	for _, o := range sites.open {
		got = append(got, o.display())
	}
	// Every object in the request schema, the referenced extra included, is closed today; the
	// cases below cover any that opens.
	want := []string{}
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
	got := make([]string, 0, len(sites.closed))
	for _, o := range sites.closed {
		got = append(got, o.display())
	}
	want := []string{"(root)", "extra", "extra.destination", "source"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("schema walk found closed objects %v, want %v", got, want)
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

// Optional is not nullable: a member that may be absent but whose schema refuses null (a type
// without null, a const, or an enum without null) refuses it when present.
func TestValidateRejectsNullInEveryNullRejectingOptionalMember(t *testing.T) {
	sites := walkEmbeddedSchema(t)
	got := make([]string, 0, len(sites.nullRejectingOptional))
	for _, m := range sites.nullRejectingOptional {
		got = append(got, m.String())
	}
	want := []string{
		"extra.depositRequestHashVersions",
		"extra.svmSignatureClusterId",
		"extra.svmSignatureDomainVersion",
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
	if got, want := len(sites.declared), 20; got != want {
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
	want := []string{}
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
		{"unique-items array", func(doc map[string]any) {
			setMember(t, doc, []string{"extra"}, "depositRequestHashVersions", []any{json.Number("1e400"), json.Number("1e400")})
		}, "$.extra.depositRequestHashVersions[0]"},
		{"integer position", func(doc map[string]any) {
			setMember(t, doc, []string{"extra"}, "quoteDeadlineSeconds", json.Number("1e309"))
		}, "$.extra.quoteDeadlineSeconds"},
		{"string position", func(doc map[string]any) {
			setMember(t, doc, []string{"source"}, "amount", json.Number("1e309"))
		}, "$.source.amount"},
		{"unlisted member of a closed object", func(doc map[string]any) {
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
	const want = "atum-escrow request could not be validated: injected fault"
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
	samples := map[string]any{
		"extra.depositRequestHashVersions": []any{json.Number("1")},
		"extra.svmSignatureClusterId":      "mainnet-beta",
		"extra.svmSignatureDomainVersion":  json.Number("1"),
	}
	v, ok := samples[member.String()]
	if !ok {
		t.Fatalf("base document has no %s and no sample value is defined for it", member)
	}
	return v
}

// bindsToDeclaredField reports whether decoding raw into the generated type fills the field of
// member: the type re-encodes the field under its declared name with a non-empty value.
func bindsToDeclaredField(raw []byte, member memberSite) bool {
	var decoded AtumEscrowRequest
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

// violatedFields validates doc with schema and returns the field of every violation.
func violatedFields(t *testing.T, schema *gojsonschema.Schema, doc []byte) []string {
	t.Helper()
	result, err := schema.Validate(gojsonschema.NewBytesLoader(doc))
	if err != nil {
		t.Fatalf("validating: %v", err)
	}
	fields := []string{}
	for _, e := range result.Errors() {
		fields = append(fields, e.Field())
	}
	return fields
}

func containsString(values []string, want string) bool {
	for _, v := range values {
		if v == want {
			return true
		}
	}
	return false
}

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

// extraSchemaRef is the reference the request schema makes to the extra schema.
const extraSchemaRef = "../extra/schema.json"

// walkEmbeddedSchema visits every schema reachable from the root through properties, items,
// contains and the reference to the extra schema, an array's items standing for element 0 of that
// array. It fails closed: a keyword it does not understand fails the test, so the "every" in each
// test above stays true as the schema grows.
func walkEmbeddedSchema(t *testing.T) schemaSites {
	t.Helper()
	var root map[string]any
	if err := json.Unmarshal(schemaJSON, &root); err != nil {
		t.Fatalf("embedded schema is not valid JSON: %v", err)
	}
	var extraRoot map[string]any
	if err := json.Unmarshal(extraSchemaJSON, &extraRoot); err != nil {
		t.Fatalf("embedded extra schema is not valid JSON: %v", err)
	}
	// resolve follows the one reference this schema is known to make, to the embedded extra schema.
	// Any other reference, or keywords beside it, fails the walk rather than going unvisited.
	resolve := func(child map[string]any, where string) map[string]any {
		raw, ok := child["$ref"]
		if !ok {
			return child
		}
		if raw != extraSchemaRef {
			t.Fatalf("schema walk does not understand $ref %v at %s", raw, where)
		}
		for kw := range child {
			if kw != "$ref" && !annotationKeywords[kw] {
				t.Fatalf("schema walk does not understand keyword %q beside $ref at %s", kw, where)
			}
		}
		return extraRoot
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
			child = resolve(child, where+"."+name)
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
			setMember(t, doc, []string{"extra"}, "quoteDeadlineSeconds", json.Number(c.number))
			err := validateNoPanic(t, marshal(t, doc))
			if c.long {
				requireLongNumber(t, err, "$.extra.quoteDeadlineSeconds")
				return
			}
			requireNumber(t, err, "$.extra.quoteDeadlineSeconds")
		})
	}
}

// A repeated member is refused by the twin scan, which runs before the number check, even when its
// first occurrence holds an unrepresentable number.
func TestValidateRefusesARepeatedMemberBeforeItsNumber(t *testing.T) {
	raw := withLeadingDuplicate(t, baseDoc(t), []string{"extra", "destination"}, "network", json.Number("1e-999999"))
	requireAmbiguous(t, validateNoPanic(t, raw), "$.extra.destination.network")
}

// Nothing is carried here, so the length and exponent bounds apply to every number.
func TestValidateBoundsEveryNumberByLengthAndExponent(t *testing.T) {
	t.Run("78-digit integer", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"extra"}, "quoteDeadlineSeconds", json.Number("100000000000000000000000000000000000000000000000000000000000000000000000000000"))
		requireLongNumber(t, validateNoPanic(t, marshal(t, doc)), "$.extra.quoteDeadlineSeconds")
	})
	t.Run("zero with an exponent of 500", func(t *testing.T) {
		doc := baseDoc(t)
		setMember(t, doc, []string{"extra"}, "quoteDeadlineSeconds", json.Number("0e500"))
		requireNumber(t, validateNoPanic(t, marshal(t, doc)), "$.extra.quoteDeadlineSeconds")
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
			var decoded AtumEscrowRequest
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
			c := &decodeComparison{t: t, refs: map[string][]byte{extraSchemaRef: extraSchemaJSON}, kept: map[string]bool{}, nested: map[string]bool{}, dropped: map[string]bool{}}
			c.compare(schema, decodeNumbers(t, raw), decodeNumbers(t, reencoded), nil)
			if name != "example with an unlisted member in every open object" {
				return
			}
			for label, got := range map[string]map[string]bool{"kept in place": c.kept, "kept under AdditionalProperties": c.nested, "dropped": c.dropped} {
				want := map[string][]string{
					"kept in place":                   {},
					"kept under AdditionalProperties": {},
					"dropped":                         {},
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
