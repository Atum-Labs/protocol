package schemaguardtest_test

import (
	"reflect"
	"strings"
	"testing"

	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard/schemaguardtest"
)

// keywordBase is accepted by the walk today and yields one probe of each kind, so a keyword added
// to it can be checked against probes at the root, inside a member and on an array.
const keywordBase = `{
	"type": "object",
	"properties": {
		"a": {"const": 1},
		"b": {"type": "string", "enum": ["x"]},
		"c": {"type": "array", "uniqueItems": true}
	}
}`

// withKeyword returns keywordBase with keyword set to value on the schema at member, or on the
// root when member is empty. It builds the variant by text so the base and the variant differ in
// that one keyword only.
func withKeyword(t *testing.T, member, keyword, value string) string {
	t.Helper()
	entry := `"` + keyword + `": ` + value + `, `
	if member == "" {
		return strings.Replace(keywordBase, `"type": "object",`, `"type": "object", `+entry, 1)
	}
	anchor := `"` + member + `": {`
	if !strings.Contains(keywordBase, anchor) {
		t.Fatalf("keywordBase has no member %q", member)
	}
	return strings.Replace(keywordBase, anchor, anchor+entry, 1)
}

func probesOf(t *testing.T, schema string) []schemaguardtest.Probe {
	t.Helper()
	got, err := schemaguardtest.Probes([]byte(schema))
	if err != nil {
		t.Fatalf("Probes(%s) error = %v, want nil", schema, err)
	}
	return got
}

// Keywords that hold no subschema change nothing the library compares a number with, so a schema
// that adopts one must keep its exact probes rather than stop the tests. The default value is
// written to look like a schema, because it is data the library never applies and a walk that
// descended into it would invent probes.
func TestProbes_AcceptsHarmlessKeywordsWithoutChangingProbes(t *testing.T) {
	want := probesOf(t, keywordBase)
	if len(want) != 3 {
		t.Fatalf("keywordBase yields %d probes %+v, want 3; the comparison below would be vacuous", len(want), want)
	}
	keywords := []struct {
		keyword string
		value   string
	}{
		{"$comment", `"a note for maintainers"`},
		{"readOnly", `true`},
		{"writeOnly", `true`},
		{"default", `{"const": 2, "enum": [3], "uniqueItems": true, "properties": {"x": {"const": 4}}}`},
		{"minProperties", `1`},
		{"maxProperties", `5`},
	}
	places := []struct {
		name   string
		member string
	}{
		{"at the root", ""},
		{"on a member holding const", "a"},
		{"on a member holding enum", "b"},
		{"on a member holding uniqueItems", "c"},
	}
	for _, k := range keywords {
		t.Run(k.keyword, func(t *testing.T) {
			for _, place := range places {
				t.Run(place.name, func(t *testing.T) {
					schema := withKeyword(t, place.member, k.keyword, k.value)
					got := probesOf(t, schema)
					if !reflect.DeepEqual(got, want) {
						t.Fatalf("Probes(%s) = %+v, want the probes without %q: %+v", schema, got, k.keyword, want)
					}
				})
			}
		})
	}
}

// Each of these holds a subschema the library applies in a way the walk does not model, so
// accepting one would leave its positions unprobed. Widening the harmless list must not let any
// of them through, at the root or nested under a member.
func TestProbes_StillRefusesUnmodelledApplicators(t *testing.T) {
	cases := []struct {
		keyword string
		value   string
	}{
		{"if", `{"const": 1}`},
		{"then", `{"const": 1}`},
		{"else", `{"const": 1}`},
		{"patternProperties", `{"^z": {"const": 1}}`},
		{"propertyNames", `{"const": "z"}`},
		{"dependencies", `{"z": {"const": 1}}`},
		{"dependentSchemas", `{"z": {"const": 1}}`},
		{"additionalItems", `{"const": 1}`},
		{"anyOf", `[{"const": 1}]`},
	}
	for _, c := range cases {
		t.Run(c.keyword, func(t *testing.T) {
			for _, member := range []string{"", "a"} {
				schema := withKeyword(t, member, c.keyword, c.value)
				got, err := schemaguardtest.Probes([]byte(schema))
				if err == nil {
					t.Fatalf("Probes(%s) = %+v, nil; want an error naming %q", schema, got, c.keyword)
				}
				if !strings.Contains(err.Error(), `"`+c.keyword+`"`) {
					t.Errorf("error %q does not name keyword %q", err.Error(), c.keyword)
				}
			}
		})
	}
}

// refBase reaches a const and an enum only through $ref, so a sibling added beside either $ref
// is the only difference between the base and its variant.
const refBase = `{
	"properties": {
		"a": {"$ref": "#/$defs/A"},
		"b": {"$ref": "#/$defs/B"}
	},
	"$defs": {"A": {"const": 1}, "B": {"enum": [1]}}
}`

// withRefSibling returns refBase with keyword set to value beside the $ref of member.
func withRefSibling(t *testing.T, member, keyword, value string) string {
	t.Helper()
	anchor := `"` + member + `": {`
	if !strings.Contains(refBase, anchor) {
		t.Fatalf("refBase has no member %q", member)
	}
	return strings.Replace(refBase, anchor, anchor+`"`+keyword+`": `+value+`, `, 1)
}

// The library follows a $ref and ignores the keywords beside it. A keyword that holds no
// subschema and constrains nothing is as harmless there as anywhere, so it must leave the probes
// of the referenced schema exactly as they are.
func TestProbes_AcceptsHarmlessKeywordsBesideRef(t *testing.T) {
	want := probesOf(t, refBase)
	if len(want) != 2 {
		t.Fatalf("refBase yields %d probes %+v, want 2; the comparison below would be vacuous", len(want), want)
	}
	keywords := []struct {
		keyword string
		value   string
	}{
		{"$comment", `"a note for maintainers"`},
		{"readOnly", `true`},
		{"writeOnly", `true`},
		{"default", `{"const": 2, "enum": [3], "uniqueItems": true, "properties": {"x": {"const": 4}}}`},
	}
	for _, k := range keywords {
		t.Run(k.keyword, func(t *testing.T) {
			for _, member := range []string{"a", "b"} {
				schema := withRefSibling(t, member, k.keyword, k.value)
				got := probesOf(t, schema)
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("Probes(%s) = %+v, want the probes without %q: %+v", schema, got, k.keyword, want)
				}
			}
		})
	}
}

// A bound beside a $ref reads as a constraint the library never applies, so accepting it would let
// a schema author believe a check runs that does not; the walk must keep refusing it there even
// though the same bound is harmless elsewhere.
func TestProbes_RefusesConstrainingKeywordsBesideRef(t *testing.T) {
	for _, keyword := range []string{"minProperties", "maxProperties"} {
		t.Run(keyword, func(t *testing.T) {
			for _, member := range []string{"a", "b"} {
				schema := withRefSibling(t, member, keyword, `1`)
				got, err := schemaguardtest.Probes([]byte(schema))
				if err == nil {
					t.Fatalf("Probes(%s) = %+v, nil; want an error naming %q", schema, got, keyword)
				}
				if !strings.Contains(err.Error(), `"`+keyword+`"`) {
					t.Errorf("error %q does not name keyword %q", err.Error(), keyword)
				}
			}
		})
	}
}
