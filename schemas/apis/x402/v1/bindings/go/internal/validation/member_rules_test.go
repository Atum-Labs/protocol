package validation

import (
	"errors"
	"strings"
	"testing"

	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/jsonmembers"
)

// memberSchema exercises every rule: declared members at the root, in array elements, in open,
// implicitly open and closed objects, behind a reference, and objects whose schema declares no
// properties.
const memberSchema = `{
	"type": "object",
	"properties": {
		"kind": {"type": "string"},
		"list": {"type": "array", "items": {"type": "object", "properties": {"mask": {}}}},
		"rows": {"type": "array", "items": {"type": "object"}},
		"open": {"type": "object", "additionalProperties": true, "properties": {"x": {}}},
		"implicit": {"type": "object", "properties": {"x": {}}},
		"closed": {"type": "object", "additionalProperties": false, "properties": {"x": {}}},
		"bag": {"type": "object"},
		"ref": {"$ref": "r.json"},
		"tags": {"type": "array", "contains": {"const": "a"}, "items": {"type": "string"}}
	}
}`

const referencedSchema = `{
	"type": "object",
	"properties": {
		"deep": {"type": "object", "properties": {"desk": {}}}
	}
}`

func newRules(t *testing.T) *MemberRules {
	t.Helper()
	rules, err := NewMemberRules([]byte(memberSchema), map[string][]byte{"r.json": []byte(referencedSchema)})
	if err != nil {
		t.Fatalf("NewMemberRules: %v", err)
	}
	return rules
}

func TestErrInvalidDocumentIsASentinel(t *testing.T) {
	if ErrInvalidDocument == nil {
		t.Fatal("ErrInvalidDocument is nil")
	}
}

// Members the rules do not reach, and documents with every declared member spelled exactly, pass.
func TestCheckAccepts(t *testing.T) {
	cases := map[string]string{
		"every declared member spelled exactly":              `{"kind":"a","list":[{"mask":1}],"rows":[{}],"open":{"x":1},"implicit":{"x":1},"closed":{"x":1},"bag":{},"ref":{"deep":{"desk":1}},"tags":["a"]}`,
		"case-distinct undeclared members of an open object": `{"open":{"foo":1,"FOO":2}}`,
		"contents of an undeclared member of an open object": `{"open":{"y":{"Kind":1,"KIND":2,"AdditionalProperties":3,"x":{"X":1}}}}`,
		"an object whose schema declares no properties":      `{"bag":{"Kind":1,"KIND":2,"AdditionalProperties":3}}`,
		"array elements whose schema declares no properties": `{"rows":[{"Kind":1,"KIND":2,"additionalProperties":3}]}`,
		"the reserved name in a closed object":               `{"closed":{"AdditionalProperties":1}}`,
		"the largest finite float64":                         `{"kind":1.7976931348623157e308,"bag":{"n":-1.7976931348623157e308}}`,
		"an empty document object":                           `{}`,
	}
	rules := newRules(t)
	for name, doc := range cases {
		t.Run(name, func(t *testing.T) {
			if err := rules.Check([]byte(doc)); err != nil {
				t.Fatalf("Check(%s) = %v, want nil", doc, err)
			}
		})
	}
}

// A document that is not exactly one JSON value is refused as invalid JSON, and as an invalid
// document.
func TestCheckRefusesWhatIsNotExactlyOneJSONValue(t *testing.T) {
	cases := map[string]string{
		"empty input":       ``,
		"truncated":         `{"kind":`,
		"two documents":     `{} {}`,
		"trailing garbage":  `{"kind":"a"} x`,
		"invalid UTF-8":     "{\"\xff\":1}",
		"not JSON":          `kind`,
		"unterminated name": `{"kind`,
	}
	rules := newRules(t)
	for name, doc := range cases {
		t.Run(name, func(t *testing.T) {
			err := rules.Check([]byte(doc))
			if !errors.Is(err, jsonmembers.ErrInvalidJSON) {
				t.Fatalf("error %v is not jsonmembers.ErrInvalidJSON", err)
			}
			if !errors.Is(err, ErrInvalidDocument) {
				t.Fatalf("error %v is not ErrInvalidDocument", err)
			}
		})
	}
}

// Each refusal has an exact message, and every one unwraps to ErrInvalidDocument.
func TestCheckRefuses(t *testing.T) {
	ambiguous := func(path string) string {
		return "ambiguous member " + path + ": two members of one object fold to the same name"
	}
	number := func(path string) string {
		return "number at " + path + " is outside the range a float64 can hold"
	}
	folded := func(path, declared string) string {
		return "member " + path + " folds to the declared member \"" + declared + "\" but is spelled differently"
	}
	reserved := func(path string) string {
		return "member " + path + " folds to \"AdditionalProperties\", a field the decoded type reserves"
	}
	cases := []struct {
		name string
		doc  string
		want string
	}{
		{"root twin", `{"kind":"a","KIND":"b"}`, ambiguous("$.KIND")},
		{"root exact duplicate", `{"kind":"a","kind":"b"}`, ambiguous("$.kind")},
		{"root twin with the Kelvin sign", `{"kind":"a","Kind":"b"}`, ambiguous("$.Kind")},
		{"root twin of an undeclared member", `{"foo":1,"Foo":2}`, ambiguous("$.Foo")},
		{"ambiguity before an out-of-range number", `{"kind":1e309,"KIND":1}`, ambiguous("$.KIND")},

		{"number at a declared member", `{"kind":1e309}`, number("$.kind")},
		{"negative number in an undeclared object", `{"bag":{"q":[1,-1e400]}}`, number("$.bag.q[1]")},
		{"number inside an undeclared member of an open object", `{"open":{"y":{"z":1e309}}}`, number("$.open.y.z")},
		{"number in an array element", `{"list":[{"mask":[1e309]}]}`, number("$.list[0].mask[0]")},
		{"number before a folded spelling", `{"KIND":1e309}`, number("$.KIND")},

		{"title case at the root", `{"Kind":"a"}`, folded("$.Kind", "kind")},
		{"Kelvin sign at the root", `{"Kind":"a"}`, folded("$.Kind", "kind")},
		{"long s in an array element", `{"list":[{"maſk":1}]}`, folded("$.list[0].maſk", "mask")},
		{"Kelvin sign in an array element", `{"list":[{"masK":1}]}`, folded("$.list[0].masK", "mask")},
		{"second array element", `{"list":[{"mask":1},{"MASK":1}]}`, folded("$.list[1].MASK", "mask")},
		{"member of a referenced schema", `{"ref":{"DEEP":{}}}`, folded("$.ref.DEEP", "deep")},
		{"nested member of a referenced schema", `{"ref":{"deep":{"deſk":1}}}`, folded("$.ref.deep.deſk", "desk")},
		{"Kelvin sign in a referenced schema", `{"ref":{"deep":{"desK":1}}}`, folded("$.ref.deep.desK", "desk")},
		{"closed object", `{"closed":{"X":1}}`, folded("$.closed.X", "x")},
		{"implicitly open object", `{"implicit":{"X":1}}`, folded("$.implicit.X", "x")},
		{"twin of a declared member below the root", `{"open":{"x":1,"X":2}}`, folded("$.open.X", "x")},

		{"reserved name in an open object", `{"open":{"AdditionalProperties":1}}`, reserved("$.open.AdditionalProperties")},
		{"reserved name in lower case", `{"open":{"additionalproperties":1}}`, reserved("$.open.additionalproperties")},
		{"reserved name in upper case", `{"open":{"ADDITIONALPROPERTIES":1}}`, reserved("$.open.ADDITIONALPROPERTIES")},
		{"reserved name in camel case", `{"open":{"additionalProperties":1}}`, reserved("$.open.additionalProperties")},
		{"reserved name with the long s", `{"open":{"additionalPropertieſ":1}}`, reserved("$.open.additionalPropertieſ")},
		{"reserved name in an implicitly open object", `{"implicit":{"additionalProperties":1}}`, reserved("$.implicit.additionalProperties")},
		{"reserved name at the root", `{"AdditionalProperties":1}`, reserved("$.AdditionalProperties")},
		{"reserved name in an array element", `{"list":[{"additionalProperties":1}]}`, reserved("$.list[0].additionalProperties")},
		{"reserved name in a referenced schema", `{"ref":{"AdditionalProperties":1}}`, reserved("$.ref.AdditionalProperties")},

		// Depth-first, member names in byte order, array elements in index order: "list" sorts
		// before "oPEN", so its element is reported though "oPEN" is shallower and written first.
		{"depth-first in byte order", `{"oPEN":{},"list":[{"MASK":1}]}`, folded("$.list[0].MASK", "mask")},
		{"byte order, not document order", `{"open":{"X":1},"Kind":1}`, folded("$.Kind", "kind")},
		{"byte order within an object", `{"open":{"x":1,"additionalproperties":1,"X":1}}`, folded("$.open.X", "x")},
		{"byte order puts the reserved name first", `{"open":{"additionalproperties":1,"y":1}}`, reserved("$.open.additionalproperties")},
	}
	rules := newRules(t)
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := rules.Check([]byte(c.doc))
			if err == nil {
				t.Fatalf("Check(%s) = nil, want %q", c.doc, c.want)
			}
			if err.Error() != c.want {
				t.Fatalf("Check(%s) = %q, want %q", c.doc, err.Error(), c.want)
			}
			if !errors.Is(err, ErrInvalidDocument) {
				t.Fatalf("error %v is not ErrInvalidDocument", err)
			}
		})
	}
}

// Value and annotation keywords beside a reference declare no members, so they are accepted.
func TestNewMemberRulesAcceptsLeafKeywordsBesideAReference(t *testing.T) {
	schema := `{"type": "object", "properties": {"r": {"$ref": "r.json", "description": "d", "$comment": "c"}}}`
	if _, err := NewMemberRules([]byte(schema), map[string][]byte{"r.json": []byte(referencedSchema)}); err != nil {
		t.Fatalf("NewMemberRules: %v", err)
	}
}

// A schema using only handled keywords, a reference included, is accepted.
func TestNewMemberRulesAcceptsHandledKeywords(t *testing.T) {
	schema := `{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"$id": "file://example/schema.json",
		"$comment": "c",
		"title": "t",
		"description": "d",
		"examples": [{}],
		"default": {},
		"type": "object",
		"required": ["s"],
		"additionalProperties": false,
		"properties": {
			"s": {"type": "string", "pattern": "^a", "format": "uri", "minLength": 1, "maxLength": 9, "enum": ["a"]},
			"n": {"type": "integer", "minimum": 0, "maximum": 9, "exclusiveMinimum": -1, "exclusiveMaximum": 10, "multipleOf": 1, "const": 1},
			"l": {"type": "array", "minItems": 1, "maxItems": 3, "uniqueItems": true, "contains": {"const": "a"}, "items": {"type": "string"}},
			"r": {"$ref": "r.json"}
		}
	}`
	if _, err := NewMemberRules([]byte(schema), map[string][]byte{"r.json": []byte(referencedSchema)}); err != nil {
		t.Fatalf("NewMemberRules: %v", err)
	}
}

// A keyword the rules do not handle could hide members from them, so the schema is refused rather
// than walked partly. The error names the keyword and where it is, and is not a document refusal.
func TestNewMemberRulesRefusesUnhandledKeywords(t *testing.T) {
	keywords := map[string]string{
		"allOf":                 `[{}]`,
		"anyOf":                 `[{}]`,
		"oneOf":                 `[{}]`,
		"not":                   `{}`,
		"if":                    `{}`,
		"then":                  `{}`,
		"else":                  `{}`,
		"patternProperties":     `{"^x": {}}`,
		"propertyNames":         `{}`,
		"dependentSchemas":      `{"a": {}}`,
		"dependentRequired":     `{"a": ["b"]}`,
		"prefixItems":           `[{}]`,
		"$defs":                 `{"x": {}}`,
		"unevaluatedProperties": `false`,
	}
	positions := map[string]func(kw, value string) string{
		"root": func(kw, value string) string {
			return `{"type": "object", "` + kw + `": ` + value + `}`
		},
		"member": func(kw, value string) string {
			return `{"type": "object", "properties": {"inner": {"type": "object", "` + kw + `": ` + value + `}}}`
		},
		"array element": func(kw, value string) string {
			return `{"type": "object", "properties": {"inner": {"type": "array", "items": {"type": "object", "` + kw + `": ` + value + `}}}}`
		},
	}
	for kw, value := range keywords {
		for position, build := range positions {
			t.Run(kw+"/"+position, func(t *testing.T) {
				_, err := NewMemberRules([]byte(build(kw, value)), nil)
				requireSchemaError(t, err, kw)
				if position != "root" && !strings.Contains(err.Error(), "inner") {
					t.Fatalf("error %q does not name the position of %s", err.Error(), kw)
				}
			})
		}
	}
}

func TestNewMemberRulesRefusesUnhandledShapes(t *testing.T) {
	cases := []struct {
		name    string
		schema  string
		refs    map[string][]byte
		mention string
	}{
		{"additionalProperties as a schema", `{"type": "object", "additionalProperties": {"type": "string"}}`, nil, "additionalProperties"},
		{"additionalProperties as a schema below the root", `{"type": "object", "properties": {"inner": {"type": "object", "additionalProperties": {}}}}`, nil, "additionalProperties"},
		{"unknown reference", `{"type": "object", "properties": {"r": {"$ref": "other.json"}}}`, map[string][]byte{"r.json": []byte(referencedSchema)}, "other.json"},
		{"reference with no refs", `{"type": "object", "properties": {"r": {"$ref": "r.json"}}}`, nil, "r.json"},
		{"items as an array", `{"type": "object", "properties": {"l": {"type": "array", "items": [{}]}}}`, nil, "items"},
		{"items as a boolean", `{"type": "object", "properties": {"l": {"type": "array", "items": true}}}`, nil, "items"},
		{"contains with properties", `{"type": "object", "properties": {"l": {"type": "array", "contains": {"type": "object", "properties": {"a": {}}}}}}`, nil, "contains"},
		{"contains with items", `{"type": "object", "properties": {"l": {"type": "array", "contains": {"type": "array", "items": {}}}}}`, nil, "contains"},
		{"contains with a reference", `{"type": "object", "properties": {"l": {"type": "array", "contains": {"$ref": "r.json"}}}}`, map[string][]byte{"r.json": []byte(referencedSchema)}, "contains"},
		{"contains with required", `{"type": "object", "properties": {"l": {"type": "array", "contains": {"type": "object", "required": ["a"]}}}}`, nil, "contains"},
		{"contains with additionalProperties", `{"type": "object", "properties": {"l": {"type": "array", "contains": {"type": "object", "additionalProperties": false}}}}`, nil, "contains"},
		{"unhandled keyword in a referenced schema", `{"type": "object", "properties": {"r": {"$ref": "r.json"}}}`, map[string][]byte{"r.json": []byte(`{"type": "object", "allOf": [{}]}`)}, "allOf"},
		// Beside a reference only value and annotation keywords are handled: a structural keyword
		// there would declare members the referenced schema does not, which the rules would miss.
		{"properties beside a reference", `{"type": "object", "properties": {"r": {"$ref": "r.json", "properties": {"extra": {}}}}}`, map[string][]byte{"r.json": []byte(referencedSchema)}, "properties"},
		{"items beside a reference", `{"type": "object", "properties": {"r": {"$ref": "r.json", "items": {"type": "object"}}}}`, map[string][]byte{"r.json": []byte(referencedSchema)}, "items"},
		{"additionalProperties beside a reference", `{"type": "object", "properties": {"r": {"$ref": "r.json", "additionalProperties": false}}}`, map[string][]byte{"r.json": []byte(referencedSchema)}, "additionalProperties"},
		{"contains beside a reference", `{"type": "object", "properties": {"r": {"$ref": "r.json", "contains": {"const": "a"}}}}`, map[string][]byte{"r.json": []byte(referencedSchema)}, "contains"},
		{"allOf beside a reference", `{"type": "object", "properties": {"r": {"$ref": "r.json", "allOf": [{}]}}}`, map[string][]byte{"r.json": []byte(referencedSchema)}, "allOf"},
		{"schema that is not JSON", `{"type": `, nil, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := NewMemberRules([]byte(c.schema), c.refs)
			requireSchemaError(t, err, c.mention)
		})
	}
}

func requireSchemaError(t *testing.T, err error, mention string) {
	t.Helper()
	if err == nil {
		t.Fatal("NewMemberRules accepted the schema, want an error")
	}
	if errors.Is(err, ErrInvalidDocument) {
		t.Fatalf("schema error %v unwraps to ErrInvalidDocument, which is for refused documents", err)
	}
	if mention != "" && !strings.Contains(err.Error(), mention) {
		t.Fatalf("error %q does not name %q", err.Error(), mention)
	}
}
