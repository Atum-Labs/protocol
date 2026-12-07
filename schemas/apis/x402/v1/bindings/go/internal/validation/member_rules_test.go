package validation

import (
	"errors"
	"strings"
	"testing"
	"time"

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
// Without a carried member the whole document is scanned for twins, so none of these holds one.
func TestCheckAccepts(t *testing.T) {
	cases := map[string]string{
		"every declared member spelled exactly":              `{"kind":"a","list":[{"mask":1}],"rows":[{}],"open":{"x":1},"implicit":{"x":1},"closed":{"x":1},"bag":{},"ref":{"deep":{"desk":1}},"tags":["a"]}`,
		"contents of an undeclared member of an open object": `{"open":{"y":{"Kind":1,"AdditionalProperties":3,"x":{"X":1}}}}`,
		"an object whose schema declares no properties":      `{"bag":{"Kind":1,"AdditionalProperties":3}}`,
		"array elements whose schema declares no properties": `{"rows":[{"Kind":1,"additionalProperties":3}]}`,
		"twins inside an @context value":                     `{"open":{"@context":{"term":1,"TERM":2}}}`,
		"the reserved name in a closed object":               `{"closed":{"AdditionalProperties":1}}`,
		"the largest finite float64":                         `{"kind":1.7976931348623157e308,"bag":{"n":-1.7976931348623157e308}}`,
		"zero":                                               `{"bag":{"a":0,"b":0.0,"c":-0}}`,
		"the smallest positive float64":                      `{"bag":{"n":5e-324}}`,
		"a small number that does not round to zero":         `{"bag":{"n":1e-300}}`,
		"zero with an exponent of 400":                       `{"bag":{"n":0e400}}`,
		"zero with an exponent of -400":                      `{"bag":{"n":0e-400}}`,
		"a 64-character number":                              `{"bag":{"n":1000000000000000000000000000000000000000000000000000000000000000}}`,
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
	long := func(path string) string {
		return "number at " + path + " has more than 64 characters"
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
		{"exponent beyond 400", `{"bag":{"n":1e-999999}}`, number("$.bag.n")},
		{"zero with an exponent beyond 400", `{"bag":{"n":0e-999999}}`, number("$.bag.n")},
		{"zero with an exponent of 401", `{"bag":{"n":0e401}}`, number("$.bag.n")},
		{"zero with an exponent of -401", `{"bag":{"n":0e-401}}`, number("$.bag.n")},
		// Numbers are reported in document order, not in sorted member order.
		{"first out-of-range number in document order within an object", `{"bag":{"z":1e309,"a":1e309}}`, number("$.bag.z")},
		{"first out-of-range number in document order across members", `{"open":{"y":1e309},"bag":{"n":1e309}}`, number("$.open.y")},
		// Literals before the number must not shift the member or element the path names.
		{"out-of-range number after a literal member", `{"zz":{"t":true,"n":1e999}}`, number("$.zz.n")},
		{"out-of-range number after literal elements", `{"zz":[null,false,1e999]}`, number("$.zz[2]")},
		{"first long number in document order", `{"bag":{"z":10000000000000000000000000000000000000000000000000000000000000000,"a":1e309}}`, long("$.bag.z")},
		// The twin scan runs first, so a repeated member holding an out-of-range number is ambiguous.
		{"repeated member holding an out-of-range number", `{"bag":{"a":1e-999999,"a":1}}`, ambiguous("$.bag.a")},
		{"non-zero number that rounds to zero", `{"bag":{"n":1e-330}}`, number("$.bag.n")},
		{"negative number that rounds to zero", `{"bag":{"n":-1e-400}}`, number("$.bag.n")},
		{"65-character number", `{"bag":{"n":10000000000000000000000000000000000000000000000000000000000000000}}`, long("$.bag.n")},
		{"65-character number that would also overflow", `{"bag":{"n":1000000000000000000000000000000000000000000000000000000000000e999}}`, long("$.bag.n")},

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
		{"twin of a declared member below the root", `{"open":{"x":1,"X":2}}`, ambiguous("$.open.X")},
		{"exact duplicate below the root", `{"open":{"x":1,"x":2}}`, ambiguous("$.open.x")},
		{"twin of undeclared members of an open object", `{"open":{"foo":1,"FOO":2}}`, ambiguous("$.open.FOO")},
		{"twin inside an undeclared member", `{"open":{"y":{"Kind":1,"KIND":2}}}`, ambiguous("$.open.y.KIND")},
		{"twin in an object without declared properties", `{"bag":{"Kind":1,"KIND":2}}`, ambiguous("$.bag.KIND")},
		{"twin in an array element", `{"rows":[{},{"Kind":1,"KIND":2}]}`, ambiguous("$.rows[1].KIND")},
		{"exact duplicate behind a reference", `{"ref":{"deep":{"desk":1,"desk":2}}}`, ambiguous("$.ref.deep.desk")},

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
		{"byte order within an object", `{"open":{"additionalproperties":1,"X":1}}`, folded("$.open.X", "x")},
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

// carriedSchema has a root member, ext, whose value is carried for others: only the names of its
// members and the values of the ones it declares are read.
const carriedSchema = `{
	"type": "object",
	"properties": {
		"kind": {"type": "object", "properties": {"k": {}}},
		"plain": {"type": "string"},
		"ext": {"type": "object", "properties": {"pid": {"type": "object", "properties": {"info": {}}}}}
	}
}`

func newCarriedRules(t *testing.T) *MemberRules {
	t.Helper()
	rules, err := NewMemberRules([]byte(carriedSchema), nil, "$.ext")
	if err != nil {
		t.Fatalf("NewMemberRules: %v", err)
	}
	return rules
}

// What a carried member holds for others is not read, so twins there pass; so do twins inside a
// root member the schema does not declare.
func TestCheckWithACarriedMemberAccepts(t *testing.T) {
	cases := map[string]string{
		"declared members spelled exactly":                               `{"kind":{"k":1},"plain":"a","ext":{"pid":{"info":1}}}`,
		"twins inside an undeclared member of the carried one":           `{"ext":{"foo":{"a":1,"A":2}}}`,
		"exact duplicate inside an undeclared member of the carried one": `{"ext":{"foo":{"a":1,"a":2}}}`,
		"a carried member whose value is not an object":                  `{"ext":[{"a":1,"A":2}]}`,
		"twins inside an @context value":                                 `{"kind":{"@context":{"term":1,"TERM":2}}}`,
	}
	rules := newCarriedRules(t)
	for name, doc := range cases {
		t.Run(name, func(t *testing.T) {
			if err := rules.Check([]byte(doc)); err != nil {
				t.Fatalf("Check(%s) = %v, want nil", doc, err)
			}
		})
	}
}

// Root member names, the full values of declared root members, the names inside the carried
// member and the values of the members it declares are all read, so twins there are refused, with
// the path rooted at the document.
func TestCheckWithACarriedMemberRefuses(t *testing.T) {
	ambiguous := func(path string) string {
		return "ambiguous member " + path + ": two members of one object fold to the same name"
	}
	cases := []struct {
		name string
		doc  string
		want string
	}{
		{"twin of the carried member's name", `{"ext":{},"EXT":{}}`, ambiguous("$.EXT")},
		{"repeated carried member", `{"ext":{},"ext":{}}`, ambiguous("$.ext")},
		{"twin among the carried member's names", `{"ext":{"foo":1,"FOO":2}}`, ambiguous("$.ext.FOO")},
		{"exact duplicate among the carried member's names", `{"ext":{"foo":1,"foo":2}}`, ambiguous("$.ext.foo")},
		{"repeated declared member of the carried one", `{"ext":{"pid":{},"pid":{}}}`, ambiguous("$.ext.pid")},
		{"twin inside a declared member of the carried one", `{"ext":{"pid":{"info":1,"INFO":2}}}`, ambiguous("$.ext.pid.INFO")},
		{"duplicate deep inside a declared member of the carried one", `{"ext":{"pid":{"x":{"a":1,"a":2}}}}`, ambiguous("$.ext.pid.x.a")},
		{"twin inside a declared root member", `{"kind":{"a":1,"A":2}}`, ambiguous("$.kind.A")},
		{"duplicate in an array inside a declared root member", `{"kind":{"k":[{"a":1,"a":2}]}}`, ambiguous("$.kind.k[0].a")},
		{"twin inside a declared root member without properties", `{"plain":{"a":1,"A":2}}`, ambiguous("$.plain.A")},
		{"twin of undeclared root members", `{"other":1,"OTHER":2}`, ambiguous("$.OTHER")},
		{"twin inside an undeclared root member", `{"other":{"a":1,"A":2}}`, ambiguous("$.other.A")},
		{"exact duplicate inside an undeclared root member", `{"other":{"a":1,"a":2}}`, ambiguous("$.other.a")},
		{"the document scan before the carried member's", `{"ext":{"foo":1,"FOO":2},"kind":{"a":1,"A":2}}`, ambiguous("$.kind.A")},
	}
	rules := newCarriedRules(t)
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
	t.Run("invalid JSON inside the carried member", func(t *testing.T) {
		err := rules.Check([]byte(`{"ext":{"foo":}}`))
		if !errors.Is(err, jsonmembers.ErrInvalidJSON) || !errors.Is(err, ErrInvalidDocument) {
			t.Fatalf("error %v is not both jsonmembers.ErrInvalidJSON and ErrInvalidDocument", err)
		}
	})
}

// A carried entry must name a root member the schema declares with properties, written "$.<name>".
func TestNewMemberRulesRefusesAnInvalidCarriedMember(t *testing.T) {
	for _, carried := range []string{"ext", "$.ext.pid", "$.missing", "$.plain", "$", "$."} {
		t.Run(carried, func(t *testing.T) {
			_, err := NewMemberRules([]byte(carriedSchema), nil, carried)
			requireSchemaError(t, err, "")
		})
	}
}

// A reference chain that returns to a schema already being read is refused, naming the cycle,
// instead of recursing forever. The timeout turns a regression into a failure, not a hang.
func TestNewMemberRulesRefusesAReferenceCycle(t *testing.T) {
	root := `{"type": "object", "properties": {"r": {"$ref": "a.json"}}}`
	cases := map[string]map[string][]byte{
		"two schemas": {
			"a.json": []byte(`{"type": "object", "properties": {"b": {"$ref": "b.json"}}}`),
			"b.json": []byte(`{"type": "object", "properties": {"a": {"$ref": "a.json"}}}`),
		},
		"self reference": {
			"a.json": []byte(`{"type": "object", "properties": {"self": {"$ref": "a.json"}}}`),
		},
		"through array elements": {
			"a.json": []byte(`{"type": "array", "items": {"$ref": "a.json"}}`),
		},
	}
	for name, refs := range cases {
		t.Run(name, func(t *testing.T) {
			done := make(chan error, 1)
			go func() {
				_, err := NewMemberRules([]byte(root), refs)
				done <- err
			}()
			select {
			case err := <-done:
				requireSchemaError(t, err, "a.json")
			case <-time.After(10 * time.Second):
				t.Fatal("NewMemberRules did not return for a reference cycle")
			}
		})
	}
}

// The twin scan leaves the values of the carried member's undeclared members unread, but every
// number token is still checked in document order, so a repeated member there cannot hide an
// out-of-range number behind a later in-range one.
func TestCheckWithACarriedMemberChecksEveryNumberToken(t *testing.T) {
	cases := []struct {
		name string
		doc  string
		want string
	}{
		{"out of range before an in-range repeat", `{"ext":{"foo":{"a":1e-999999,"a":1}}}`, "number at $.ext.foo.a is outside the range a float64 can hold"},
		{"overflow before an in-range repeat", `{"ext":{"foo":{"a":1e500,"a":1}}}`, "number at $.ext.foo.a is outside the range a float64 can hold"},
	}
	rules := newCarriedRules(t)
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

// Two members referring to the same schema are not a cycle: the schema is accepted and its
// declared members are enforced under each of them.
func TestNewMemberRulesAcceptsASharedReference(t *testing.T) {
	schema := `{"type": "object", "properties": {"a": {"$ref": "x.json"}, "b": {"$ref": "x.json"}}}`
	rules, err := NewMemberRules([]byte(schema), map[string][]byte{"x.json": []byte(referencedSchema)})
	if err != nil {
		t.Fatalf("NewMemberRules: %v", err)
	}
	if err := rules.Check([]byte(`{"a":{"deep":{"desk":1}},"b":{"deep":{"desk":1}}}`)); err != nil {
		t.Fatalf("exact spellings under both members must pass: %v", err)
	}
	for _, member := range []string{"a", "b"} {
		t.Run(member, func(t *testing.T) {
			err := rules.Check([]byte(`{"` + member + `":{"DEEP":{}}}`))
			want := "member $." + member + ".DEEP folds to the declared member \"deep\" but is spelled differently"
			if err == nil || err.Error() != want {
				t.Fatalf("Check = %v, want %q", err, want)
			}
			if !errors.Is(err, ErrInvalidDocument) {
				t.Fatalf("error %v is not ErrInvalidDocument", err)
			}
		})
	}
}

// Inside the value of a member the carried object does not declare, numbers are only refused when a
// float64 cannot hold them (overflow, or a non-zero value that rounds to zero); the length and
// exponent bounds do not apply there. They still apply in the carried member's declared members,
// in undeclared root members, and everywhere when nothing is carried.
func TestCheckBoundsNumbersInUndeclaredCarriedDataByRangeOnly(t *testing.T) {
	outside := func(path string) string {
		return "number at " + path + " is outside the range a float64 can hold"
	}
	long := func(path string) string {
		return "number at " + path + " has more than 64 characters"
	}
	carried := newCarriedRules(t)
	plain := newRules(t)
	cases := []struct {
		name  string
		rules *MemberRules
		doc   string
		want  string
	}{
		{"78-digit integer in undeclared carried data", carried, `{"ext":{"foo":{"amount":100000000000000000000000000000000000000000000000000000000000000000000000000000}}}`, ""},
		{"78-digit integer as the undeclared carried member", carried, `{"ext":{"foo":100000000000000000000000000000000000000000000000000000000000000000000000000000}}`, ""},
		{"78-digit integer deep in an array of undeclared carried data", carried, `{"ext":{"foo":{"list":[1,2,3,100000000000000000000000000000000000000000000000000000000000000000000000000000]}}}`, ""},
		{"zero with an exponent of 500 in undeclared carried data", carried, `{"ext":{"foo":{"n":0e500}}}`, ""},
		{"underflow in undeclared carried data", carried, `{"ext":{"foo":{"n":1e-999999}}}`, outside("$.ext.foo.n")},
		{"overflow in undeclared carried data", carried, `{"ext":{"foo":{"n":1e500}}}`, outside("$.ext.foo.n")},
		{"long mantissa that overflows in undeclared carried data", carried, `{"ext":{"foo":{"list":[0,1000000000000000000000000000000000000000000000000000000000000000000000e300]}}}`, outside("$.ext.foo.list[1]")},

		{"78-digit integer in a declared carried member", carried, `{"ext":{"pid":{"a":100000000000000000000000000000000000000000000000000000000000000000000000000000}}}`, long("$.ext.pid.a")},
		{"zero with an exponent of 500 in a declared carried member", carried, `{"ext":{"pid":{"a":0e500}}}`, outside("$.ext.pid.a")},
		{"78-digit integer in an undeclared root member", carried, `{"other":{"a":100000000000000000000000000000000000000000000000000000000000000000000000000000}}`, long("$.other.a")},
		{"zero with an exponent of 500 in an undeclared root member", carried, `{"other":{"a":0e500}}`, outside("$.other.a")},
		{"78-digit integer in a declared root member", carried, `{"kind":{"k":100000000000000000000000000000000000000000000000000000000000000000000000000000}}`, long("$.kind.k")},

		{"78-digit integer with nothing carried", plain, `{"bag":{"n":100000000000000000000000000000000000000000000000000000000000000000000000000000}}`, long("$.bag.n")},
		{"zero with an exponent of 500 with nothing carried", plain, `{"open":{"y":0e500}}`, outside("$.open.y")},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := c.rules.Check([]byte(c.doc))
			if c.want == "" {
				if err != nil {
					t.Fatalf("Check(%s) = %v, want nil", c.doc, err)
				}
				return
			}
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

// Inside undeclared carried data the exponent is bounded at 9999 in magnitude; within that bound
// the verdict is exactly whether a float64 can hold the value. Every mantissa here stays within the
// 800-digit bound, so the exponent bound and the range check are what decide. With at most 800
// digits no non-zero value whose exponent reaches 10000 in magnitude is in range, so only a zero
// mantissa isolates the exponent bound from the range check; both report the range message.
func TestCheckBoundsExponentsInUndeclaredCarriedData(t *testing.T) {
	zeros := strings.Repeat("0", 800)
	outside := "number at $.ext.foo.n is outside the range a float64 can hold"
	cases := []struct {
		name   string
		number string
		want   string
	}{
		{"800-digit tiny mantissa with a huge positive exponent", "0." + zeros[:798] + "1e1000000000", outside},
		{"800-digit huge mantissa with a huge negative exponent", "1" + zeros[:799] + "e-1000000000", outside},
		{"800-digit tiny mantissa with an exponent of 10000", "0." + zeros[:798] + "1e10000", outside},
		{"800-digit huge mantissa with an exponent of -10000", "1" + zeros[:799] + "e-10000", outside},
		{"800-digit tiny mantissa with an exponent of 9999", "0." + zeros[:798] + "1e9999", outside},
		{"800-digit huge mantissa with an exponent of -9999", "1" + zeros[:799] + "e-9999", outside},
		{"exponent of 10000", "1e10000", outside},
		// Zero is in range at any exponent, so only the exponent bound can refuse these.
		{"zero with an exponent of 10000", "0e10000", outside},
		{"zero with an exponent of -10000", "0e-10000", outside},
		{"zero with an exponent of 9999", "0e9999", ""},
		{"zero with an exponent of -9999", "0e-9999", ""},
		{"zero with an exponent of 500", "0e500", ""},
		{"78-digit integer", "100000000000000000000000000000000000000000000000000000000000000000000000000000", ""},
	}
	rules := newCarriedRules(t)
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := rules.Check([]byte(`{"ext":{"foo":{"n":` + c.number + `}}}`))
			if c.want == "" {
				if err != nil {
					t.Fatalf("Check = %v, want nil", err)
				}
				return
			}
			if err == nil || err.Error() != c.want {
				t.Fatalf("Check = %v, want %q", err, c.want)
			}
			if !errors.Is(err, ErrInvalidDocument) {
				t.Fatalf("error %v is not ErrInvalidDocument", err)
			}
		})
	}
}

// Inside undeclared carried data a mantissa (the token before any exponent) holds at most 800
// decimal digits, counting leading zeros and digits on both sides of the point but not the sign or
// the point. The bound keeps the range verdict within what a float64 parser resolves exactly, and
// it is checked before the exponent bound and the range check. Outside carried data the 64-character
// bound still refuses first.
func TestCheckBoundsDigitsInUndeclaredCarriedData(t *testing.T) {
	zeros := strings.Repeat("0", 801)
	digits := "number at $.ext.foo.n has more than 800 digits"
	outside := "number at $.ext.foo.n is outside the range a float64 can hold"
	cases := []struct {
		name   string
		number string
		want   string
	}{
		{"800-digit integer mantissa scaled to 1", "1" + zeros[:799] + "e-799", ""},
		{"negative 800-digit mantissa scaled to -1", "-1" + zeros[:799] + "e-799", ""},
		{"800 digits around a point", "1." + zeros[:799], ""},
		{"800-digit fractional mantissa scaled to 1e201", "0." + zeros[:798] + "1e1000", ""},
		{"800-digit mantissa scaled to 1e308", "1" + zeros[:799] + "e-491", ""},
		{"800-digit mantissa scaled to 1e-323", "0." + zeros[:798] + "1e476", ""},
		{"800-digit mantissa scaled to 1e309", "1" + zeros[:799] + "e-490", outside},
		{"800-digit mantissa scaled to 1e-324", "0." + zeros[:798] + "1e475", outside},

		{"801-digit integer mantissa scaled to 1", "1" + zeros[:800] + "e-800", digits},
		{"negative 801-digit integer mantissa scaled to -1", "-1" + zeros[:800] + "e-800", digits},
		{"801 digits around a point", "1." + zeros[:800], digits},
		{"801-digit mantissa of leading zeros scaled to 1", "0." + zeros[:799] + "1e800", digits},
		{"801 zero digits", "0." + zeros[:800], digits},
		{"801-digit mantissa with an upper-case exponent marker", "1" + zeros[:800] + "E-800", digits},
		// The digit bound is checked first, so it names a number other rules would also refuse.
		{"801-digit mantissa with an exponent of -10000", "1" + zeros[:800] + "e-10000", digits},
		{"801-digit mantissa that overflows", "1" + zeros[:800] + "e300", digits},
		{"801-digit mantissa that underflows", "0." + zeros[:799] + "1e-300", digits},
	}
	rules := newCarriedRules(t)
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := rules.Check([]byte(`{"ext":{"foo":{"n":` + c.number + `}}}`))
			if c.want == "" {
				if err != nil {
					t.Fatalf("Check = %v, want nil", err)
				}
				return
			}
			if err == nil || err.Error() != c.want {
				t.Fatalf("Check = %v, want %q", err, c.want)
			}
			if !errors.Is(err, ErrInvalidDocument) {
				t.Fatalf("error %v is not ErrInvalidDocument", err)
			}
		})
	}
	t.Run("801-digit integer outside carried data", func(t *testing.T) {
		for _, doc := range []struct{ doc, path string }{
			{`{"ext":{"pid":{"a":1` + zeros[:800] + `}}}`, "$.ext.pid.a"},
			{`{"other":{"a":1` + zeros[:800] + `}}`, "$.other.a"},
		} {
			err := rules.Check([]byte(doc.doc))
			want := "number at " + doc.path + " has more than 64 characters"
			if err == nil || err.Error() != want {
				t.Fatalf("Check at %s = %v, want %q", doc.path, err, want)
			}
			if !errors.Is(err, ErrInvalidDocument) {
				t.Fatalf("error %v is not ErrInvalidDocument", err)
			}
		}
	})
}

// A member of the carried object whose name folds to a declared one is not undeclared carried
// data: the strict number bounds apply under it.
func TestCheckTreatsAFoldedDeclaredNameInCarriedDataAsDeclared(t *testing.T) {
	rules := newCarriedRules(t)
	for _, name := range []string{"PID", "Pid", "pId"} {
		t.Run(name, func(t *testing.T) {
			err := rules.Check([]byte(`{"ext":{"` + name + `":{"a":100000000000000000000000000000000000000000000000000000000000000000000000000000}}}`))
			if err == nil {
				t.Fatalf("a folded declared name carrying a 78-digit number was accepted")
			}
			if !errors.Is(err, ErrInvalidDocument) {
				t.Fatalf("error %v is not ErrInvalidDocument", err)
			}
			// The number check runs before the declared-name rule, so only a name classified as
			// declared yields the strict length refusal here.
			want := "number at $.ext." + name + ".a has more than 64 characters"
			if err.Error() != want {
				t.Fatalf("error is %q, want %q", err.Error(), want)
			}
		})
	}
}

// The work is linear in the document: deep nesting holding many numbers is checked quickly. The
// timer turns a regression into a failure rather than a hang.
func TestCheckIsFastOnDeepNestingWithManyNumbers(t *testing.T) {
	const depth, count = 5000, 200000
	doc := strings.Repeat("[", depth) + strings.Repeat("1,", count) + "1" + strings.Repeat("]", depth)
	rules := newRules(t)
	done := make(chan error, 1)
	go func() { done <- rules.Check([]byte(doc)) }()
	select {
	case err := <-done:
		if err != nil && !errors.Is(err, ErrInvalidDocument) {
			t.Fatalf("Check = %v, want nil or a refusal", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("Check did not finish within 10 seconds")
	}
}
