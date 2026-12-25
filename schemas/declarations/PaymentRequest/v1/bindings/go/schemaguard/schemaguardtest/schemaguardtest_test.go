package schemaguardtest_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard"
	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard/schemaguardtest"
)

// The raw token every probe document carries; it overflows float64, which is the condition
// the probes exist to exercise.
const overflowing = "1e400"

// lookup walks a document decoded with UseNumber to the value at a path rendered in the
// `$`, `.name`, `["quoted"]`, `[i]` grammar. It fails the test if the path does not resolve,
// so a probe whose Document does not reach its Path cannot pass silently.
func lookup(t *testing.T, document []byte, path string) any {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(document))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		t.Fatalf("Document %q is not valid JSON: %v", document, err)
	}
	if dec.More() {
		t.Fatalf("Document %q holds more than one JSON value", document)
	}
	if !strings.HasPrefix(path, "$") {
		t.Fatalf("path %q does not start at the root", path)
	}
	rest := path[1:]
	for rest != "" {
		switch {
		case rest[0] == '.':
			end := 1
			for end < len(rest) && rest[end] != '.' && rest[end] != '[' {
				end++
			}
			name := rest[1:end]
			rest = rest[end:]
			obj, ok := v.(map[string]any)
			if !ok {
				t.Fatalf("path %q: member %q applied to non-object %#v in %q", path, name, v, document)
			}
			if v, ok = obj[name]; !ok {
				t.Fatalf("path %q: member %q missing in %q", path, name, document)
			}
		case strings.HasPrefix(rest, `["`):
			quoted, err := strconv.QuotedPrefix(rest[1:])
			if err != nil {
				t.Fatalf("path %q: malformed quoted member: %v", path, err)
			}
			name, _ := strconv.Unquote(quoted)
			rest = rest[1+len(quoted):]
			if !strings.HasPrefix(rest, "]") {
				t.Fatalf("path %q: quoted member not closed", path)
			}
			rest = rest[1:]
			obj, ok := v.(map[string]any)
			if !ok {
				t.Fatalf("path %q: member %q applied to non-object %#v in %q", path, name, v, document)
			}
			if v, ok = obj[name]; !ok {
				t.Fatalf("path %q: member %q missing in %q", path, name, document)
			}
		case rest[0] == '[':
			end := strings.IndexByte(rest, ']')
			if end < 0 {
				t.Fatalf("path %q: index not closed", path)
			}
			i, err := strconv.Atoi(rest[1:end])
			if err != nil {
				t.Fatalf("path %q: bad index: %v", path, err)
			}
			rest = rest[end+1:]
			arr, ok := v.([]any)
			if !ok || i < 0 || i >= len(arr) {
				t.Fatalf("path %q: index %d not reachable in %q", path, i, document)
			}
			v = arr[i]
		default:
			t.Fatalf("path %q: unparseable segment at %q", path, rest)
		}
	}
	return v
}

func compact(t *testing.T, document []byte) string {
	t.Helper()
	var buf bytes.Buffer
	if err := json.Compact(&buf, document); err != nil {
		t.Fatalf("Document %q is not valid JSON: %v", document, err)
	}
	return buf.String()
}

// checkDocument pins that the probe document places the overflowing token exactly where the
// keyword reads it, and at NumberPath.
func checkDocument(t *testing.T, p schemaguardtest.Probe) {
	t.Helper()
	at := lookup(t, p.Document, p.Path)
	switch p.Keyword {
	case "const", "enum":
		if n, ok := at.(json.Number); !ok || string(n) != overflowing {
			t.Errorf("value at %s in %q = %#v, want raw number %s", p.Path, p.Document, at, overflowing)
		}
	case "uniqueItems":
		arr, ok := at.([]any)
		if !ok || len(arr) != 2 {
			t.Fatalf("value at %s in %q = %#v, want a two-element array", p.Path, p.Document, at)
		}
		for i, e := range arr {
			if n, ok := e.(json.Number); !ok || string(n) != overflowing {
				t.Errorf("element %d at %s in %q = %#v, want raw number %s", i, p.Path, p.Document, e, overflowing)
			}
		}
	default:
		t.Fatalf("unexpected Keyword %q", p.Keyword)
	}
	if n, ok := lookup(t, p.Document, p.NumberPath).(json.Number); !ok || string(n) != overflowing {
		t.Errorf("value at NumberPath %s in %q is not raw number %s", p.NumberPath, p.Document, overflowing)
	}
}

type wantProbe struct {
	path       string
	keyword    string
	numberPath string
	document   string // compacted
	hazardous  bool
}

func checkProbes(t *testing.T, schema string, want []wantProbe) {
	t.Helper()
	got, err := schemaguardtest.Probes([]byte(schema))
	if err != nil {
		t.Fatalf("Probes(%s) error = %v, want nil", schema, err)
	}
	if len(got) != len(want) {
		t.Fatalf("Probes(%s) returned %d probes %+v, want %d", schema, len(got), got, len(want))
	}
	for i, w := range want {
		g := got[i]
		if g.Path != w.path || g.Keyword != w.keyword || g.NumberPath != w.numberPath || g.Hazardous != w.hazardous {
			t.Errorf("probe %d = {Path:%q Keyword:%q NumberPath:%q Hazardous:%v}, want {Path:%q Keyword:%q NumberPath:%q Hazardous:%v}",
				i, g.Path, g.Keyword, g.NumberPath, g.Hazardous, w.path, w.keyword, w.numberPath, w.hazardous)
		}
		if c := compact(t, g.Document); c != w.document {
			t.Errorf("probe %d Document = %s, want %s", i, c, w.document)
		}
		checkDocument(t, g)
	}
}

func TestProbes_FollowsEveryApplicator(t *testing.T) {
	cases := []struct {
		name   string
		schema string
		want   []wantProbe
	}{
		{
			"const at the root",
			`{"const":1}`,
			[]wantProbe{{"$", "const", "$", `1e400`, true}},
		},
		{
			"properties descends to the member",
			`{"properties":{"amount":{"const":1}}}`,
			[]wantProbe{{"$.amount", "const", "$.amount", `{"amount":1e400}`, true}},
		},
		{
			"nested properties build every container on the way",
			`{"properties":{"a":{"properties":{"b":{"enum":[1,2]}}}}}`,
			[]wantProbe{{"$.a.b", "enum", "$.a.b", `{"a":{"b":1e400}}`, true}},
		},
		{
			"local ref into $defs stays at the same location",
			`{"properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"enum":[1,2]}}}`,
			[]wantProbe{{"$.a", "enum", "$.a", `{"a":1e400}`, true}},
		},
		{
			"local ref by JSON pointer into a nested subschema",
			`{"$defs":{"X":{"properties":{"y":{"const":1}}}},"properties":{"a":{"$ref":"#/$defs/X/properties/y"}}}`,
			[]wantProbe{{"$.a", "const", "$.a", `{"a":1e400}`, true}},
		},
		{
			"not stays at the same location",
			`{"not":{"const":1}}`,
			[]wantProbe{{"$", "const", "$", `1e400`, true}},
		},
		{
			"oneOf branch",
			`{"oneOf":[{"type":"number"},{"const":1}]}`,
			[]wantProbe{{"$", "const", "$", `1e400`, true}},
		},
		{
			"allOf branch",
			`{"allOf":[{"properties":{"a":{"const":1}}}]}`,
			[]wantProbe{{"$.a", "const", "$.a", `{"a":1e400}`, true}},
		},
		{
			"additionalProperties object schema descends to a synthetic member",
			`{"additionalProperties":{"const":1}}`,
			[]wantProbe{{"$.additionalProbe", "const", "$.additionalProbe", `{"additionalProbe":1e400}`, true}},
		},
		{
			"items single schema descends to the first element",
			`{"items":{"const":1}}`,
			[]wantProbe{{"$[0]", "const", "$[0]", `[1e400]`, true}},
		},
		{
			"contains descends to the first element",
			`{"properties":{"list":{"contains":{"enum":[1]}}}}`,
			[]wantProbe{{"$.list[0]", "enum", "$.list[0]", `{"list":[1e400]}`, true}},
		},
		{
			"uniqueItems at the root places two overflowing numbers",
			`{"uniqueItems":true}`,
			[]wantProbe{{"$", "uniqueItems", "$[0]", `[1e400,1e400]`, true}},
		},
		{
			"uniqueItems under a member is hazardous even with an array type",
			`{"properties":{"list":{"type":"array","uniqueItems":true}}}`,
			[]wantProbe{{"$.list", "uniqueItems", "$.list[0]", `{"list":[1e400,1e400]}`, true}},
		},
		{
			"uniqueItems on items of items",
			`{"items":{"uniqueItems":true}}`,
			[]wantProbe{{"$[0]", "uniqueItems", "$[0][0]", `[[1e400,1e400]]`, true}},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			checkProbes(t, c.schema, c.want)
		})
	}
}

func TestProbes_Hazardous(t *testing.T) {
	cases := []struct {
		name   string
		schema string
		want   []wantProbe
	}{
		{
			"const under type string is refused by the type check first",
			`{"type":"string","const":"x"}`,
			[]wantProbe{{"$", "const", "$", `1e400`, false}},
		},
		{
			"enum under type string",
			`{"properties":{"a":{"type":"string","enum":["x","y"]}}}`,
			[]wantProbe{{"$.a", "enum", "$.a", `{"a":1e400}`, false}},
		},
		{
			"const under a type list admitting numbers",
			`{"type":["string","number"],"const":"x"}`,
			[]wantProbe{{"$", "const", "$", `1e400`, true}},
		},
		{
			"const under type integer",
			`{"type":"integer","const":1}`,
			[]wantProbe{{"$", "const", "$", `1e400`, true}},
		},
		{
			"const under a type list excluding numbers",
			`{"type":["string","null"],"const":"x"}`,
			[]wantProbe{{"$", "const", "$", `1e400`, false}},
		},
		{
			"oneOf branches inherit the parent's string type at the same location",
			`{"type":"string","oneOf":[{"const":"x"},{"const":"y"}]}`,
			[]wantProbe{
				{"$", "const", "$", `1e400`, false},
				{"$", "const", "$", `1e400`, false},
			},
		},
		{
			"a type on the parent object does not protect a member",
			`{"type":"object","properties":{"a":{"const":1}}}`,
			[]wantProbe{{"$.a", "const", "$.a", `{"a":1e400}`, true}},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			checkProbes(t, c.schema, c.want)
		})
	}
}

func TestProbes_QuotesMemberNamesOutsideThePlainGrammar(t *testing.T) {
	long := strings.Repeat("a", 65)
	cases := []struct {
		name     string
		member   string
		path     string
		document string
	}{
		{"dot in name", "a.b", `$["a.b"]`, `{"a.b":1e400}`},
		{"leading digit", "1x", `$["1x"]`, `{"1x":1e400}`},
		{"space", "a b", `$["a b"]`, `{"a b":1e400}`},
		{"empty name", "", `$[""]`, `{"":1e400}`},
		{"bracket", "a[0]", `$["a[0]"]`, `{"a[0]":1e400}`},
		{"quote", `a"b`, `$["a\"b"]`, `{"a\"b":1e400}`},
		{"plain grammar with sigils and hyphen", "_@$a-1", `$._@$a-1`, `{"_@$a-1":1e400}`},
		{"exactly 64 bytes stays plain", long[:64], `$.` + long[:64], `{"` + long[:64] + `":1e400}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			key, err := json.Marshal(c.member)
			if err != nil {
				t.Fatal(err)
			}
			schema := fmt.Sprintf(`{"properties":{%s:{"const":1}}}`, key)
			checkProbes(t, schema, []wantProbe{{c.path, "const", c.path, c.document, true}})
		})
	}
}

// Paths share the renderer used for refusals, which shortens names over 64 bytes and marks the
// cut outside the quotes; the Document must still carry the full name so it reaches the keyword.
func TestProbes_ShortensLongMemberNamesInPathsOnly(t *testing.T) {
	long := strings.Repeat("a", 65)
	got, err := schemaguardtest.Probes([]byte(`{"properties":{"` + long + `":{"const":1}}}`))
	if err != nil {
		t.Fatalf("Probes error = %v, want nil", err)
	}
	if len(got) != 1 {
		t.Fatalf("Probes returned %+v, want one probe", got)
	}
	wantPath := `$["` + long[:64] + `"…]`
	if got[0].Path != wantPath || got[0].NumberPath != wantPath {
		t.Errorf("Path = %q, NumberPath = %q, want both %q", got[0].Path, got[0].NumberPath, wantPath)
	}
	if got[0].Keyword != "const" || !got[0].Hazardous {
		t.Errorf("Keyword = %q, Hazardous = %v, want const, true", got[0].Keyword, got[0].Hazardous)
	}
	if c := compact(t, got[0].Document); c != `{"`+long+`":1e400}` {
		t.Errorf("Document = %s, want the full member name holding 1e400", c)
	}
}

func TestProbes_OrdersMembersBySortedName(t *testing.T) {
	checkProbes(t, `{"properties":{"b":{"const":1},"a":{"enum":[1]},"c":{"const":2}}}`, []wantProbe{
		{"$.a", "enum", "$.a", `{"a":1e400}`, true},
		{"$.b", "const", "$.b", `{"b":1e400}`, true},
		{"$.c", "const", "$.c", `{"c":1e400}`, true},
	})
}

// Two calls on the same schema must agree element by element, so a test enumerating probes
// is reproducible rather than dependent on map iteration order.
func TestProbes_IsDeterministic(t *testing.T) {
	schema := []byte(`{
		"properties": {
			"z": {"const": 1},
			"m": {"items": {"enum": [1]}, "uniqueItems": true},
			"a": {"oneOf": [{"const": 1}, {"$ref": "#/$defs/D"}]},
			"q": {"additionalProperties": {"const": 1}}
		},
		"$defs": {"D": {"enum": [2]}}
	}`)
	first, err := schemaguardtest.Probes(schema)
	if err != nil {
		t.Fatalf("Probes error = %v", err)
	}
	if len(first) != 6 {
		t.Fatalf("Probes returned %d probes, want 6: %+v", len(first), first)
	}
	for i := 0; i < 20; i++ {
		again, err := schemaguardtest.Probes(schema)
		if err != nil {
			t.Fatalf("Probes error = %v", err)
		}
		if !reflect.DeepEqual(first, again) {
			t.Fatalf("Probes is not deterministic:\nfirst %+v\nagain %+v", first, again)
		}
	}
}

func TestProbes_AcceptsBooleanAdditionalProperties(t *testing.T) {
	for _, b := range []string{"true", "false"} {
		t.Run(b, func(t *testing.T) {
			checkProbes(t, `{"additionalProperties":`+b+`,"properties":{"a":{"const":1}}}`, []wantProbe{
				{"$.a", "const", "$.a", `{"a":1e400}`, true},
			})
		})
	}
}

func TestProbes_AcceptsAnnotationAndLeafKeywordsWithoutProbes(t *testing.T) {
	schema := `{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"$id": "https://example.com/s.json",
		"$defs": {"Unused": {"const": 1}},
		"type": "object",
		"description": "d",
		"title": "t",
		"examples": [{"a": "x"}],
		"deprecated": false,
		"required": ["a"],
		"additionalProperties": false,
		"properties": {
			"a": {"type": "string", "format": "uuid", "pattern": "^x", "minLength": 1, "maxLength": 9},
			"b": {"type": "array", "minItems": 1, "maxItems": 3},
			"c": {"type": "number", "minimum": 0, "maximum": 9, "exclusiveMinimum": -1, "exclusiveMaximum": 10, "multipleOf": 1}
		}
	}`
	got, err := schemaguardtest.Probes([]byte(schema))
	if err != nil {
		t.Fatalf("Probes error = %v, want nil", err)
	}
	if len(got) != 0 {
		t.Fatalf("Probes returned %+v, want none ($defs is read only through $ref)", got)
	}
}

// An unrecognised keyword may be an applicator the walk would skip, leaving hazards
// unenumerated; refusing it keeps the enumeration complete by construction.
func TestProbes_RefusesUnknownKeywords(t *testing.T) {
	cases := []struct {
		name    string
		schema  string
		keyword string
	}{
		{"if at the root", `{"if":{"const":1},"then":{}}`, "if"},
		{"patternProperties", `{"patternProperties":{"^a":{"const":1}}}`, "patternProperties"},
		{"dependentSchemas nested under a member", `{"properties":{"a":{"dependentSchemas":{"b":{}}}}}`, "dependentSchemas"},
		{"prefixItems", `{"prefixItems":[{"const":1}]}`, "prefixItems"},
		{"unknown inside a ref target", `{"properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"unevaluatedProperties":false}}}`, "unevaluatedProperties"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := schemaguardtest.Probes([]byte(c.schema))
			if err == nil {
				t.Fatalf("Probes(%s) = %+v, nil; want an error naming %q", c.schema, got, c.keyword)
			}
			if !strings.Contains(err.Error(), c.keyword) {
				t.Errorf("error %q does not name keyword %q", err.Error(), c.keyword)
			}
		})
	}
}

func TestProbes_RefusesUnresolvableShapes(t *testing.T) {
	cases := []struct {
		name   string
		schema string
	}{
		{"absolute remote ref", `{"$ref":"https://example.com/other.json"}`},
		{"relative file ref", `{"properties":{"a":{"$ref":"other.json#/$defs/A"}}}`},
		{"ref to a missing $defs entry", `{"properties":{"a":{"$ref":"#/$defs/Missing"}},"$defs":{"A":{}}}`},
		{"ref to a missing pointer target", `{"properties":{"a":{"$ref":"#/properties/nope"}}}`},
		{"items as an array", `{"items":[{"const":1}]}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := schemaguardtest.Probes([]byte(c.schema))
			if err == nil {
				t.Fatalf("Probes(%s) = %+v, nil; want an error", c.schema, got)
			}
		})
	}
}

func probesWithin(t *testing.T, schema string) []schemaguardtest.Probe {
	t.Helper()
	probes, err := probesResultWithin(t, schema)
	if err != nil {
		t.Fatalf("Probes(%s) error = %v, want nil", schema, err)
	}
	return probes
}

// probesResultWithin bounds a walk that might recurse without end, so a missing cycle guard
// fails the test instead of hanging the suite.
func probesResultWithin(t *testing.T, schema string) ([]schemaguardtest.Probe, error) {
	t.Helper()
	type result struct {
		probes []schemaguardtest.Probe
		err    error
	}
	done := make(chan result, 1)
	go func() {
		p, err := schemaguardtest.Probes([]byte(schema))
		done <- result{p, err}
	}()
	select {
	case r := <-done:
		return r.probes, r.err
	case <-time.After(5 * time.Second):
		t.Fatalf("Probes(%s) did not return within 5s; a $ref cycle is being expanded forever", schema)
		return nil, nil
	}
}

func TestProbes_RefCycleTerminates(t *testing.T) {
	t.Run("recursive structure reports the outermost expansion", func(t *testing.T) {
		got := probesWithin(t, `{"properties":{"r":{"$ref":"#/$defs/Node"}},"$defs":{"Node":{"const":1,"properties":{"next":{"$ref":"#/$defs/Node"}}}}}`)
		if len(got) != 1 || got[0].Path != "$.r" || got[0].Keyword != "const" {
			t.Fatalf("Probes = %+v, want exactly one const probe at $.r", got)
		}
	})
	t.Run("mutual recursion", func(t *testing.T) {
		got := probesWithin(t, `{"properties":{"r":{"$ref":"#/$defs/A"}},"$defs":{"A":{"enum":[1],"properties":{"b":{"$ref":"#/$defs/B"}}},"B":{"const":1,"properties":{"a":{"$ref":"#/$defs/A"}}}}}`)
		// Whether a node's own keywords precede its children is not part of the contract, so
		// compare as a set.
		seen := map[string]bool{}
		for _, p := range got {
			seen[p.Path+" "+p.Keyword] = true
		}
		want := map[string]bool{"$.r enum": true, "$.r.b const": true}
		if len(got) != len(want) || !reflect.DeepEqual(seen, want) {
			t.Fatalf("Probes = %+v, want exactly {$.r enum, $.r.b const}", got)
		}
	})
}

func TestLibraryPanics(t *testing.T) {
	cases := []struct {
		name     string
		schema   string
		document string
		want     bool
	}{
		{"const reached by an overflowing number", `{"const":1}`, `1e400`, true},
		{"enum reached by an overflowing number", `{"enum":[1,2]}`, `1e400`, true},
		{"uniqueItems with two overflowing numbers", `{"uniqueItems":true}`, `[1e400,1e400]`, true},
		{"const under a member", `{"properties":{"a":{"const":1}}}`, `{"a":1e400}`, true},
		{"const under a type admitting numbers", `{"type":["string","number"],"const":"x"}`, `1e400`, true},
		{"const with a readable matching document", `{"const":1}`, `1`, false},
		{"const with a readable non-matching document", `{"const":1}`, `2`, false},
		{"enum with a readable document", `{"enum":[1,2]}`, `3`, false},
		{"uniqueItems with readable numbers", `{"uniqueItems":true}`, `[1,1]`, false},
		{"const under type string refuses by type first", `{"type":"string","const":"x"}`, `1e400`, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := schemaguardtest.LibraryPanics([]byte(c.schema), []byte(c.document))
			if err != nil {
				t.Fatalf("LibraryPanics(%s, %s) error = %v, want nil", c.schema, c.document, err)
			}
			if got != c.want {
				t.Fatalf("LibraryPanics(%s, %s) = %v, want %v", c.schema, c.document, got, c.want)
			}
		})
	}
}

func TestLibraryPanics_ErrorsWhenTheSchemaDoesNotCompile(t *testing.T) {
	cases := []struct {
		name   string
		schema string
	}{
		{"truncated JSON", `{`},
		{"unknown primitive type", `{"type":"no-such-type"}`},
		{"type of the wrong JSON kind", `{"type":42}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := schemaguardtest.LibraryPanics([]byte(c.schema), []byte(`1`))
			if err == nil {
				t.Fatalf("LibraryPanics(%s) = %v, nil; want a compile error", c.schema, got)
			}
			if got {
				t.Errorf("LibraryPanics(%s) reported a panic alongside a compile error", c.schema)
			}
		})
	}
}

// Only a set uniqueItems makes the library compare elements; a cleared flag never reads them.
func TestProbes_UniqueItemsFalseEmitsNoProbe(t *testing.T) {
	for _, schema := range []string{
		`{"type":"array","uniqueItems":false}`,
		`{"properties":{"list":{"uniqueItems":false}}}`,
	} {
		t.Run(schema, func(t *testing.T) {
			got, err := schemaguardtest.Probes([]byte(schema))
			if err != nil {
				t.Fatalf("Probes(%s) error = %v, want nil", schema, err)
			}
			if len(got) != 0 {
				t.Fatalf("Probes(%s) = %+v, want no probes", schema, got)
			}
		})
	}
}

// An empty $ref is a reference to the current document by URI resolution, not a local
// fragment; accepting it would let the walk skip or misplace the subschema it names.
func TestProbes_RefusesEmptyRef(t *testing.T) {
	for _, schema := range []string{
		`{"$ref":""}`,
		`{"properties":{"a":{"$ref":""}}}`,
	} {
		t.Run(schema, func(t *testing.T) {
			got, err := schemaguardtest.Probes([]byte(schema))
			if err == nil {
				t.Fatalf("Probes(%s) = %+v, nil; want an error", schema, got)
			}
		})
	}
}

func TestProbes_TypeListWithIntegerAdmitsNumbers(t *testing.T) {
	t.Run("string and integer", func(t *testing.T) {
		checkProbes(t, `{"type":["string","integer"],"const":1}`, []wantProbe{
			{"$", "const", "$", `1e400`, true},
		})
	})
	t.Run("integer alone in a list", func(t *testing.T) {
		checkProbes(t, `{"type":["integer"],"enum":[1]}`, []wantProbe{
			{"$", "enum", "$", `1e400`, true},
		})
	})
}

// $defs member names may contain "/" and "~", which a JSON Pointer must escape as ~1 and ~0;
// resolving the escaped form is what reaches the intended subschema.
func TestProbes_DecodesJSONPointerEscapesInRef(t *testing.T) {
	cases := []struct {
		name   string
		schema string
		want   []wantProbe
	}{
		{
			"slash escaped as ~1",
			`{"$defs":{"a/b":{"const":1}},"properties":{"x":{"$ref":"#/$defs/a~1b"}}}`,
			[]wantProbe{{"$.x", "const", "$.x", `{"x":1e400}`, true}},
		},
		{
			"tilde escaped as ~0",
			`{"$defs":{"c~d":{"const":1}},"properties":{"y":{"$ref":"#/$defs/c~0d"}}}`,
			[]wantProbe{{"$.y", "const", "$.y", `{"y":1e400}`, true}},
		},
		{
			"both escapes in one schema",
			`{"$defs":{"a/b":{"enum":[1]},"c~d":{"const":1}},"properties":{"x":{"$ref":"#/$defs/a~1b"},"y":{"$ref":"#/$defs/c~0d"}}}`,
			[]wantProbe{
				{"$.x", "enum", "$.x", `{"x":1e400}`, true},
				{"$.y", "const", "$.y", `{"y":1e400}`, true},
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			checkProbes(t, c.schema, c.want)
		})
	}
}

// checkProbesUnordered is checkProbes for walks where the contract fixes which probes exist but
// not whether a node's own keywords are reported before or after its children's.
func checkProbesUnordered(t *testing.T, schema string, want []wantProbe) {
	t.Helper()
	got, err := schemaguardtest.Probes([]byte(schema))
	if err != nil {
		t.Fatalf("Probes(%s) error = %v, want nil", schema, err)
	}
	if len(got) != len(want) {
		t.Fatalf("Probes(%s) returned %d probes %+v, want %d", schema, len(got), got, len(want))
	}
	sort.SliceStable(got, func(i, j int) bool {
		return got[i].Path+" "+got[i].Keyword < got[j].Path+" "+got[j].Keyword
	})
	want = append([]wantProbe(nil), want...)
	sort.SliceStable(want, func(i, j int) bool {
		return want[i].path+" "+want[i].keyword < want[j].path+" "+want[j].keyword
	})
	for i, w := range want {
		g := got[i]
		if g.Path != w.path || g.Keyword != w.keyword || g.NumberPath != w.numberPath || g.Hazardous != w.hazardous {
			t.Errorf("probe {Path:%q Keyword:%q NumberPath:%q Hazardous:%v}, want {Path:%q Keyword:%q NumberPath:%q Hazardous:%v}",
				g.Path, g.Keyword, g.NumberPath, g.Hazardous, w.path, w.keyword, w.numberPath, w.hazardous)
		}
		if c := compact(t, g.Document); c != w.document {
			t.Errorf("probe at %s Document = %s, want %s", g.Path, c, w.document)
		}
		checkDocument(t, g)
	}
}

func refuses(t *testing.T, schema, keyword string) {
	t.Helper()
	got, err := schemaguardtest.Probes([]byte(schema))
	if err == nil {
		t.Fatalf("Probes(%s) = %+v, nil; want an error naming %q", schema, got, keyword)
	}
	if !strings.Contains(err.Error(), keyword) {
		t.Errorf("error %q does not name %q", err.Error(), keyword)
	}
}

// Under draft-07 semantics the library ignores every keyword beside a $ref, so a walk that
// honoured those siblings would predict checks the library never runs; only annotations are
// harmless beside a $ref.
func TestProbes_RefWithSiblings(t *testing.T) {
	refusals := []struct {
		name   string
		schema string
	}{
		{"a type beside a ref", `{"properties":{"a":{"type":"string","$ref":"#/$defs/S"}},"$defs":{"S":{"const":"x"}}}`},
		{"a const beside a ref", `{"properties":{"a":{"$ref":"#/$defs/S","const":1}},"$defs":{"S":{"const":1}}}`},
		{"a ref at the root beside $defs", `{"$ref":"#/$defs/S","$defs":{"S":{"const":1}}}`},
		{"properties beside a ref", `{"properties":{"a":{"$ref":"#/$defs/S","properties":{}}},"$defs":{"S":{}}}`},
	}
	for _, c := range refusals {
		t.Run(c.name, func(t *testing.T) {
			refuses(t, c.schema, "$ref")
		})
	}
	t.Run("description and deprecated beside a ref are followed", func(t *testing.T) {
		checkProbes(t, `{"properties":{"a":{"$ref":"#/$defs/S","description":"d","deprecated":true}},"$defs":{"S":{"const":1}}}`, []wantProbe{
			{"$.a", "const", "$.a", `{"a":1e400}`, true},
		})
	})
	t.Run("title and examples beside a ref are followed", func(t *testing.T) {
		checkProbes(t, `{"properties":{"a":{"$ref":"#/$defs/S","title":"t","examples":[1]}},"$defs":{"S":{"enum":[1]}}}`, []wantProbe{
			{"$.a", "enum", "$.a", `{"a":1e400}`, true},
		})
	})
	t.Run("a ref with annotations keeps the inherited string type", func(t *testing.T) {
		checkProbes(t, `{"properties":{"a":{"type":"string","allOf":[{"$ref":"#/$defs/S","title":"t"}]}},"$defs":{"S":{"const":"x"}}}`, []wantProbe{
			{"$.a", "const", "$.a", `{"a":1e400}`, false},
		})
	})
}

// The library stops at the first anyOf branch that validates, so later branches may never
// run; which ones do depends on the document, which a static walk cannot model.
func TestProbes_RefusesAnyOf(t *testing.T) {
	for _, schema := range []string{
		`{"anyOf":[{"const":1}]}`,
		`{"properties":{"a":{"anyOf":[{"enum":[1]}]}}}`,
		`{"properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"anyOf":[{"type":"string"}]}}}`,
	} {
		t.Run(schema, func(t *testing.T) {
			refuses(t, schema, "anyOf")
		})
	}
}

func TestProbes_IDOnlyAtTheRoot(t *testing.T) {
	t.Run("root $id accepted", func(t *testing.T) {
		checkProbes(t, `{"$id":"https://example.com/s.json","properties":{"a":{"const":1}}}`, []wantProbe{
			{"$.a", "const", "$.a", `{"a":1e400}`, true},
		})
	})
	for _, schema := range []string{
		`{"properties":{"a":{"$id":"https://example.com/a.json","const":1}}}`,
		`{"properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"$id":"a.json"}}}`,
		`{"items":{"$id":"https://example.com/i.json"}}`,
	} {
		t.Run(schema, func(t *testing.T) {
			refuses(t, schema, "$id")
		})
	}
}

func TestProbes_SchemaDialect(t *testing.T) {
	for _, dialect := range []string{
		"https://json-schema.org/draft/2020-12/schema",
		"https://json-schema.org/draft/2019-09/schema",
	} {
		t.Run("root "+dialect+" accepted", func(t *testing.T) {
			checkProbes(t, `{"$schema":"`+dialect+`","const":1}`, []wantProbe{
				{"$", "const", "$", `1e400`, true},
			})
		})
	}
	for _, schema := range []string{
		`{"$schema":"http://json-schema.org/draft-07/schema#","const":1}`,
		`{"$schema":"https://json-schema.org/draft/2020-12/schema#","const":1}`,
		`{"$schema":"","const":1}`,
		`{"properties":{"a":{"$schema":"https://json-schema.org/draft/2020-12/schema"}}}`,
		`{"$schema":"https://json-schema.org/draft/2020-12/schema","items":{"$schema":"https://json-schema.org/draft/2020-12/schema"}}`,
	} {
		t.Run(schema, func(t *testing.T) {
			refuses(t, schema, "$schema")
		})
	}
}

// When only a container type is admitted, the library compares a whole object or array against
// the constant; that comparison is not modelled, so the walk refuses rather than guess.
func TestProbes_RefusesConstOnContainerOnlyTypes(t *testing.T) {
	cases := []struct {
		schema  string
		keyword string
	}{
		{`{"type":"object","const":{}}`, "const"},
		{`{"type":"array","enum":[[1]]}`, "enum"},
		{`{"type":["array","string"],"enum":[[1],"x"]}`, "enum"},
		{`{"properties":{"a":{"type":["object","null"],"const":null}}}`, "const"},
	}
	for _, c := range cases {
		t.Run(c.schema, func(t *testing.T) {
			refuses(t, c.schema, c.keyword)
		})
	}
	t.Run("a container type alongside number is modelled", func(t *testing.T) {
		checkProbes(t, `{"type":["object","number"],"const":1}`, []wantProbe{
			{"$", "const", "$", `1e400`, true},
		})
	})
	t.Run("a container type alongside integer is modelled", func(t *testing.T) {
		checkProbes(t, `{"type":["array","integer"],"enum":[1]}`, []wantProbe{
			{"$", "enum", "$", `1e400`, true},
		})
	})
}

func TestProbes_EmptyTypeListRestrictsNothing(t *testing.T) {
	checkProbes(t, `{"type":[],"const":1}`, []wantProbe{
		{"$", "const", "$", `1e400`, true},
	})
}

// uniqueItems only runs on arrays, so a type that excludes arrays stops the overflowing
// elements before the comparison.
func TestProbes_UniqueItemsHazardFollowsArrayType(t *testing.T) {
	cases := []struct {
		name      string
		schema    string
		hazardous bool
	}{
		{"no type", `{"uniqueItems":true}`, true},
		{"array type", `{"type":"array","uniqueItems":true}`, true},
		{"type list admitting array", `{"type":["string","array"],"uniqueItems":true}`, true},
		{"empty type list", `{"type":[],"uniqueItems":true}`, true},
		{"string type", `{"type":"string","uniqueItems":true}`, false},
		{"number type", `{"type":["number"],"uniqueItems":true}`, false},
		{"object type", `{"type":"object","uniqueItems":true}`, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			checkProbes(t, c.schema, []wantProbe{{"$", "uniqueItems", "$[0]", `[1e400,1e400]`, c.hazardous}})
		})
	}
}

// A reference first reached under a type that refuses numbers yields a harmless probe; reached
// again inside its own expansion at a child position, where no type applies, it must be walked
// again because the same keywords are now hazardous there.
func TestProbes_RefCycleGuardIsPerHazardState(t *testing.T) {
	// The outer type admits arrays so the items child is reachable, yet excludes numbers so the
	// first expansion is harmless.
	schema := `{"properties":{"s":{"type":"array","allOf":[{"$ref":"#/$defs/X"}]}},"$defs":{"X":{"const":"x","items":{"$ref":"#/$defs/X"}}}}`
	got := probesWithin(t, schema)
	var sawRoot, sawChild bool
	for _, p := range got {
		switch {
		case p.Path == "$.s" && p.Keyword == "const":
			sawRoot = true
			if p.Hazardous {
				t.Errorf("probe at $.s under an array type is Hazardous, want false")
			}
		case p.Path == "$.s[0]" && p.Keyword == "const":
			sawChild = true
			if !p.Hazardous {
				t.Errorf("probe at $.s[0] is not Hazardous, want true")
			}
			if c := compact(t, p.Document); c != `{"s":[1e400]}` {
				t.Errorf("probe at $.s[0] Document = %s, want {\"s\":[1e400]}", c)
			}
		}
	}
	if !sawRoot || !sawChild {
		t.Fatalf("Probes = %+v, want const probes at both $.s and $.s[0]", got)
	}
	checkProbesUnordered(t, schema, []wantProbe{
		{"$.s", "const", "$.s", `{"s":1e400}`, false},
		{"$.s[0]", "const", "$.s[0]", `{"s":[1e400]}`, true},
	})
}

// The synthetic member must not collide with a declared property, or the declared property's
// own schema would apply there instead of additionalProperties.
func TestProbes_AdditionalProbeAvoidsDeclaredNames(t *testing.T) {
	cases := []struct {
		name   string
		schema string
		want   []wantProbe
	}{
		{
			"additionalProbe declared",
			`{"properties":{"additionalProbe":{"type":"string"}},"additionalProperties":{"const":1}}`,
			[]wantProbe{{"$.additionalProbe1", "const", "$.additionalProbe1", `{"additionalProbe1":1e400}`, true}},
		},
		{
			"additionalProbe and additionalProbe1 declared",
			`{"properties":{"additionalProbe":{"type":"string"},"additionalProbe1":{"type":"string"}},"additionalProperties":{"const":1}}`,
			[]wantProbe{{"$.additionalProbe2", "const", "$.additionalProbe2", `{"additionalProbe2":1e400}`, true}},
		},
		{
			"only additionalProbe1 declared keeps the base name",
			`{"properties":{"additionalProbe1":{"type":"string"}},"additionalProperties":{"const":1}}`,
			[]wantProbe{{"$.additionalProbe", "const", "$.additionalProbe", `{"additionalProbe":1e400}`, true}},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			checkProbes(t, c.schema, c.want)
		})
	}
}

// A parent type that admits the container excludes numbers only at its own location; the
// children it descends to start with no type restriction, while not stays at the parent's
// location.
func TestProbes_TypeDoesNotCarryToChildren(t *testing.T) {
	cases := []struct {
		name   string
		schema string
		want   []wantProbe
	}{
		{
			"items under an array type",
			`{"type":"array","items":{"const":1}}`,
			[]wantProbe{{"$[0]", "const", "$[0]", `[1e400]`, true}},
		},
		{
			"contains under an array type",
			`{"type":"array","contains":{"const":1}}`,
			[]wantProbe{{"$[0]", "const", "$[0]", `[1e400]`, true}},
		},
		{
			"additionalProperties under an object type",
			`{"type":"object","additionalProperties":{"const":1}}`,
			[]wantProbe{{"$.additionalProbe", "const", "$.additionalProbe", `{"additionalProbe":1e400}`, true}},
		},
		{
			"not under a string type stays at the same location",
			`{"type":"string","not":{"const":1}}`,
			[]wantProbe{{"$", "const", "$", `1e400`, false}},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			checkProbes(t, c.schema, c.want)
		})
	}
}

func TestProbes_ShortensLongNamesOnARuneBoundary(t *testing.T) {
	name := "a" + strings.Repeat("é", 40)
	got, err := schemaguardtest.Probes([]byte(`{"properties":{"` + name + `":{"const":1}}}`))
	if err != nil {
		t.Fatalf("Probes error = %v, want nil", err)
	}
	if len(got) != 1 {
		t.Fatalf("Probes returned %+v, want one probe", got)
	}
	want := `$["a` + strings.Repeat("é", 31) + `"…]`
	if got[0].Path != want || got[0].NumberPath != want {
		t.Errorf("Path = %q, NumberPath = %q, want both %q", got[0].Path, got[0].NumberPath, want)
	}
	if c := compact(t, got[0].Document); c != `{"`+name+`":1e400}` {
		t.Errorf("Document = %s, want the full member name holding 1e400", c)
	}
}

func deepSchema(depth int, name string) string {
	return strings.Repeat(`{"properties":{"`+name+`":`, depth) + `{"const":1}` + strings.Repeat(`}}`, depth)
}

// NumberPath must be the very string the refusal reports for the probe document, so a test can
// match a refusal to the probe that provoked it by equality rather than by a parallel renderer.
func TestProbes_NumberPathMatchesTheRefusal(t *testing.T) {
	cases := []struct {
		name   string
		schema string
	}{
		{"plain name", `{"properties":{"amount":{"const":1}}}`},
		{"dotted name", `{"properties":{"a.b":{"const":1}}}`},
		{"empty name", `{"properties":{"":{"const":1}}}`},
		{"name with a quote", `{"properties":{"a\"b":{"const":1}}}`},
		{"65-byte name", `{"properties":{"` + strings.Repeat("a", 65) + `":{"const":1}}}`},
		{"multi-byte long name", `{"properties":{"a` + strings.Repeat("é", 40) + `":{"enum":[1]}}}`},
		{"nested arrays", `{"items":{"items":{"const":1}}}`},
		{"uniqueItems", `{"properties":{"list":{"uniqueItems":true}}}`},
		{"nested uniqueItems", `{"items":{"properties":{"l":{"uniqueItems":true}}}}`},
		{"path longer than 512 bytes", deepSchema(60, strings.Repeat("q", 12))},
		{"long uniqueItems path", strings.Replace(deepSchema(60, strings.Repeat("q", 12)), `{"const":1}`, `{"uniqueItems":true}`, 1)},
		{"uniqueItems path capped just under the limit", strings.Replace(deepSchema(60, strings.Repeat("q", 9)), `{"const":1}`, `{"uniqueItems":true}`, 1)},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := schemaguardtest.Probes([]byte(c.schema))
			if err != nil {
				t.Fatalf("Probes error = %v, want nil", err)
			}
			if len(got) != 1 {
				t.Fatalf("Probes returned %d probes, want 1", len(got))
			}
			p := got[0]
			refusal := schemaguard.RefuseUnreadableNumbers(p.Document)
			if !errors.Is(refusal, schemaguard.ErrUnreadableNumber) {
				t.Fatalf("RefuseUnreadableNumbers(Document) = %v, want ErrUnreadableNumber", refusal)
			}
			msg := refusal.Error()
			const prefix = "number at "
			start := strings.Index(msg, prefix)
			end := strings.LastIndex(msg, ": ")
			if start < 0 || end < start+len(prefix) {
				t.Fatalf("refusal %q does not have the form %q<path>: ...", msg, prefix)
			}
			if path := msg[start+len(prefix) : end]; path != p.NumberPath {
				t.Errorf("refusal names %q, NumberPath = %q", path, p.NumberPath)
			}
		})
	}
}

// Path is capped like the refusal so a reported location stays bounded however deep the schema.
func TestProbes_CapsLongPaths(t *testing.T) {
	cases := []struct {
		name    string
		schema  string
		keyword string
	}{
		{"const", deepSchema(60, strings.Repeat("q", 12)), "const"},
		{"uniqueItems", strings.Replace(deepSchema(60, strings.Repeat("q", 12)), `{"const":1}`, `{"uniqueItems":true}`, 1), "uniqueItems"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := schemaguardtest.Probes([]byte(c.schema))
			if err != nil {
				t.Fatalf("Probes error = %v, want nil", err)
			}
			if len(got) != 1 || got[0].Keyword != c.keyword {
				t.Fatalf("Probes = %+v, want one %s probe", got, c.keyword)
			}
			for field, path := range map[string]string{"Path": got[0].Path, "NumberPath": got[0].NumberPath} {
				if !strings.HasPrefix(path, "$…") {
					t.Errorf("%s = %q, want it to start with $…", field, path)
				}
				if len(path) > 512+len("$…") {
					t.Errorf("%s is %d bytes, want at most %d", field, len(path), 512+len("$…"))
				}
			}
			if !strings.HasSuffix(got[0].Path, "."+strings.Repeat("q", 12)) {
				t.Errorf("Path = %q, want it to keep the trailing segments", got[0].Path)
			}
		})
	}
}

// Every type applying at the location must let an array through before uniqueItems compares
// elements, so a non-array type on a parent at the same location makes the probe harmless.
func TestProbes_UniqueItemsHazardInheritsTypesAtTheSameLocation(t *testing.T) {
	cases := []struct {
		name   string
		schema string
		want   []wantProbe
	}{
		{
			"oneOf branch under a string type",
			`{"type":"string","oneOf":[{"uniqueItems":true}]}`,
			[]wantProbe{{"$", "uniqueItems", "$[0]", `[1e400,1e400]`, false}},
		},
		{
			"not under a string type",
			`{"type":"string","not":{"uniqueItems":true}}`,
			[]wantProbe{{"$", "uniqueItems", "$[0]", `[1e400,1e400]`, false}},
		},
		{
			"allOf branch under an array type",
			`{"type":"array","allOf":[{"uniqueItems":true}]}`,
			[]wantProbe{{"$", "uniqueItems", "$[0]", `[1e400,1e400]`, true}},
		},
		{
			"ref target under an object type",
			`{"properties":{"a":{"type":"object","allOf":[{"$ref":"#/$defs/U"}]}},"$defs":{"U":{"uniqueItems":true}}}`,
			[]wantProbe{{"$.a", "uniqueItems", "$.a[0]", `{"a":[1e400,1e400]}`, false}},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			checkProbes(t, c.schema, c.want)
		})
	}
}

// The library checks the outer type first and refuses the value there, so an inner type at the
// same location that would admit it cannot make the inner keyword reachable again.
func TestProbes_InnerTypeCannotReadmitWhatAnOuterTypeRefused(t *testing.T) {
	cases := []struct {
		name   string
		schema string
		want   []wantProbe
	}{
		{
			"array type inside a string type",
			`{"type":"string","oneOf":[{"type":"array","uniqueItems":true}]}`,
			[]wantProbe{{"$", "uniqueItems", "$[0]", `[1e400,1e400]`, false}},
		},
		{
			"number type inside a string type",
			`{"type":"string","oneOf":[{"type":"number","const":1}]}`,
			[]wantProbe{{"$", "const", "$", `1e400`, false}},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			checkProbes(t, c.schema, c.want)
		})
	}
}

// The library resolves $ref through every string "$id"/"id" anywhere in the document, so an id
// below the root can redirect a reference to a schema the walk never visits.
func TestProbes_RefusesIDsBelowTheRoot(t *testing.T) {
	cases := []struct {
		name   string
		schema string
	}{
		{"unreached $defs entry claiming a pointer", `{"properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"type":"string"},"B":{"$id":"#/$defs/A","const":1}}}`},
		{"decoy inside examples beside the ref", `{"properties":{"a":{"$ref":"#/$defs/A","examples":[{"$id":"#/$defs/A","const":1}]}},"$defs":{"A":{"type":"string"}}}`},
		{"legacy id inside deprecated beside the ref", `{"properties":{"a":{"$ref":"#/$defs/A","deprecated":{"id":"#/$defs/A","const":1}}},"$defs":{"A":{"type":"string"}}}`},
		{"$id on a $defs entry reached by pointer", `{"properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"$id":"https://e.example/a.json","const":1}}}`},
		{"legacy id on a member schema", `{"properties":{"a":{"id":"https://e.example/a.json","const":1}}}`},
		{"decoy inside examples of an unreferenced schema", `{"examples":[{"nested":{"id":"x"}}],"const":1}`},
		// The library skips const and enum only where they are keywords, and scans data values
		// too, so no position below the root is exempt.
		{"id inside an enum value", `{"enum":[{"id":"x"}]}`},
		{"$id inside a const value", `{"const":{"$id":"x"}}`},
		{"id deep inside an enum value", `{"enum":[{"nested":[{"$id":"x"}]}]}`},
		{"decoy under a member named const", `{"properties":{"a":{"$ref":"#/$defs/A"},"const":{"$defs":{"X":{"$id":"#/$defs/A","const":1}}}},"$defs":{"A":{"type":"string"}}}`},
		{"decoy under a member named enum", `{"properties":{"a":{"$ref":"#/$defs/A"},"enum":{"examples":[{"$id":"#/$defs/A","const":1}]}},"$defs":{"A":{"type":"string"}}}`},
		{"decoy under a pattern named enum in an unreached $defs entry", `{"properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"type":"string"},"Z":{"patternProperties":{"enum":{"$id":"#/$defs/A","const":1}}}}}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			refuses(t, c.schema, "id")
		})
	}
}

// Member names "id"/"$id" whose values are schema objects are property declarations, not
// identifiers.
func TestProbes_AcceptsIDShapesThatAreNotIdentifiers(t *testing.T) {
	cases := []struct {
		name   string
		schema string
		want   []wantProbe
	}{
		{
			"properties named id and $id",
			`{"properties":{"id":{"type":"string"},"$id":{"const":1}}}`,
			[]wantProbe{{"$.$id", "const", "$.$id", `{"$id":1e400}`, true}},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			checkProbes(t, c.schema, c.want)
		})
	}
}

func TestProbes_RootIDWithAFragment(t *testing.T) {
	for _, schema := range []string{
		`{"$id":"https://e.example/s.json#frag","const":1}`,
		`{"$id":"https://e.example/s.json#","const":1}`,
	} {
		t.Run(schema, func(t *testing.T) {
			refuses(t, schema, "$id")
		})
	}
	t.Run("root $id without a fragment accepted", func(t *testing.T) {
		checkProbes(t, `{"$id":"https://e.example/s.json","const":1}`, []wantProbe{
			{"$", "const", "$", `1e400`, true},
		})
	})
}

// The library URL-decodes $ref before resolving it, so a percent sign would resolve to a
// different target than the one the walk reads literally.
func TestProbes_RefusesPercentInRef(t *testing.T) {
	cases := []struct {
		name   string
		schema string
	}{
		{"only the decoded target exists", `{"properties":{"a":{"$ref":"#/$defs/a%20b"}},"$defs":{"a b":{"const":1}}}`},
		// With the literal key present too, a missing-target check cannot fire, so only the
		// percent refusal stops the walk from reading the wrong schema.
		{"literal and decoded targets both exist", `{"properties":{"a":{"$ref":"#/$defs/a%20b"}},"$defs":{"a%20b":{"type":"string"},"a b":{"const":1}}}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := schemaguardtest.Probes([]byte(c.schema))
			if err == nil {
				t.Fatalf("Probes(%s) = %+v, nil; want an error", c.schema, got)
			}
		})
	}
}

// The library recurses without end on a reference cycle that stays at one instance location,
// whatever hazard state each pass carries, so such a schema is refused rather than walked.
func TestProbes_RefusesNonDescendingRefCycles(t *testing.T) {
	cases := []struct {
		name   string
		schema string
	}{
		{"self reference", `{"properties":{"r":{"$ref":"#/$defs/A"}},"$defs":{"A":{"$ref":"#/$defs/A"}}}`},
		{"mutual reference through allOf", `{"$defs":{"A":{"allOf":[{"$ref":"#/$defs/B"}]},"B":{"allOf":[{"$ref":"#/$defs/A"}]}},"properties":{"x":{"$ref":"#/$defs/A"}}}`},
		{"self reference through not", `{"properties":{"x":{"$ref":"#/$defs/A"}},"$defs":{"A":{"not":{"$ref":"#/$defs/A"}}}}`},
		{"same location reached in another hazard state", `{"properties":{"x":{"$ref":"#/$defs/A"}},"$defs":{"A":{"oneOf":[{"type":"string","allOf":[{"$ref":"#/$defs/A"}]}]}}}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := probesResultWithin(t, c.schema)
			if err == nil {
				t.Fatalf("Probes(%s) = %+v, nil; want an error", c.schema, got)
			}
		})
	}
	t.Run("descending recursion is still accepted", func(t *testing.T) {
		got := probesWithin(t, `{"properties":{"r":{"$ref":"#/$defs/N"}},"$defs":{"N":{"const":1,"properties":{"child":{"$ref":"#/$defs/N"}}}}}`)
		if len(got) != 1 || got[0].Path != "$.r" || got[0].Keyword != "const" || !got[0].Hazardous {
			t.Fatalf("Probes = %+v, want exactly one hazardous const probe at $.r", got)
		}
	})
}

// The library compares only non-empty enums, so an empty one never reads the value.
func TestProbes_EmptyEnumEmitsNoProbe(t *testing.T) {
	for _, schema := range []string{
		`{"enum":[]}`,
		`{"properties":{"a":{"enum":[]}}}`,
	} {
		t.Run(schema, func(t *testing.T) {
			got, err := schemaguardtest.Probes([]byte(schema))
			if err != nil {
				t.Fatalf("Probes(%s) error = %v, want nil", schema, err)
			}
			if len(got) != 0 {
				t.Fatalf("Probes(%s) = %+v, want no probes", schema, got)
			}
		})
	}
}

// The library descends into a member or element only when the value is the matching
// container, so a type on the parent's chain that excludes that container makes everything
// beneath it unreachable.
func TestProbes_ChildrenNeedTheirContainerAdmitted(t *testing.T) {
	cases := []struct {
		name   string
		schema string
		want   []wantProbe
	}{
		{
			"properties under a string type",
			`{"type":"string","properties":{"a":{"const":1}}}`,
			[]wantProbe{{"$.a", "const", "$.a", `{"a":1e400}`, false}},
		},
		{
			"items under a string type",
			`{"type":"string","items":{"const":1}}`,
			[]wantProbe{{"$[0]", "const", "$[0]", `[1e400]`, false}},
		},
		{
			"properties under an object type",
			`{"type":"object","properties":{"a":{"const":1}}}`,
			[]wantProbe{{"$.a", "const", "$.a", `{"a":1e400}`, true}},
		},
		{
			"properties under a type list admitting object",
			`{"type":["string","object"],"properties":{"a":{"const":1}}}`,
			[]wantProbe{{"$.a", "const", "$.a", `{"a":1e400}`, true}},
		},
		{
			"items under a type list excluding array",
			`{"type":["string","object"],"items":{"const":1}}`,
			[]wantProbe{{"$[0]", "const", "$[0]", `[1e400]`, false}},
		},
		{
			"contains under an object type",
			`{"type":"object","contains":{"const":1}}`,
			[]wantProbe{{"$[0]", "const", "$[0]", `[1e400]`, false}},
		},
		{
			"additionalProperties under an array type",
			`{"type":"array","additionalProperties":{"const":1}}`,
			[]wantProbe{{"$.additionalProbe", "const", "$.additionalProbe", `{"additionalProbe":1e400}`, false}},
		},
		{
			"everything beneath, two levels down",
			`{"type":"string","properties":{"a":{"properties":{"b":{"const":1}}}}}`,
			[]wantProbe{{"$.a.b", "const", "$.a.b", `{"a":{"b":1e400}}`, false}},
		},
		{
			"uniqueItems beneath an unreachable element",
			`{"type":"string","items":{"uniqueItems":true}}`,
			[]wantProbe{{"$[0]", "uniqueItems", "$[0][0]", `[[1e400,1e400]]`, false}},
		},
		{
			"an inner object type cannot re-admit what an outer string type refused",
			`{"type":"string","allOf":[{"type":"object","properties":{"a":{"const":1}}}]}`,
			[]wantProbe{{"$.a", "const", "$.a", `{"a":1e400}`, false}},
		},
		{
			"exclusion from a parent at the same location through allOf",
			`{"type":"string","allOf":[{"properties":{"a":{"const":1}}}]}`,
			[]wantProbe{{"$.a", "const", "$.a", `{"a":1e400}`, false}},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			checkProbes(t, c.schema, c.want)
		})
	}
}

// A capped uniqueItems path is rendered from its steps, not by appending to the capped Path:
// appending would overflow the cap by one segment and disagree with the refusal.
func TestProbes_CappedUniqueItemsNumberPathIsRenderedFromSteps(t *testing.T) {
	schema := strings.Replace(deepSchema(60, strings.Repeat("q", 9)), `{"const":1}`, `{"uniqueItems":true}`, 1)
	got, err := schemaguardtest.Probes([]byte(schema))
	if err != nil {
		t.Fatalf("Probes error = %v, want nil", err)
	}
	if len(got) != 1 || got[0].Keyword != "uniqueItems" {
		t.Fatalf("Probes = %+v, want one uniqueItems probe", got)
	}
	p := got[0]
	if body := len(p.Path) - len("$…"); !strings.HasPrefix(p.Path, "$…") || body < 510 || body > 512 {
		t.Fatalf("Path = %q (%d bytes after $…), want a capped path of 510 to 512 bytes", p.Path, body)
	}
	if p.NumberPath == p.Path+"[0]" {
		t.Errorf("NumberPath = Path+\"[0]\" = %q, which exceeds the cap; want it rendered from the steps", p.NumberPath)
	}
	if len(p.NumberPath)-len("$…") > 512 {
		t.Errorf("NumberPath is %d bytes after $…, want at most 512", len(p.NumberPath)-len("$…"))
	}
	if !strings.HasSuffix(p.NumberPath, "."+strings.Repeat("q", 9)+"[0]") {
		t.Errorf("NumberPath = %q, want it to end with the last member and [0]", p.NumberPath)
	}
}

// The library files the root and resolves "#..." references against the same key, but derives
// that key by parsing and printing the URL again at each step, which can drop parts (an empty
// "?", an omitted host) or fail to re-parse, so a local reference may land on another document.
// Refusing every id that does not read back unchanged is a conservative rule, not a claim that
// each refused id is unsafe: some, such as one containing a space, still resolve locally.
func TestProbes_RootIDMustRoundTripThroughURLParsing(t *testing.T) {
	refusals := []struct {
		name   string
		schema string
	}{
		{"empty query on a well-known dialect URI", `{"$id":"http://json-schema.org/draft-07/schema?","properties":{"type":{"type":"string"},"x":{"$ref":"#/properties/type"}}}`},
		{"query with a parameter", `{"$id":"https://e.example/s.json?a=b","const":1}`},
		{"empty query", `{"$id":"https://e.example/s.json?","const":1}`},
		{"space rewritten by parsing", `{"$id":"https://e.example/a b.json","const":1}`},
		{"root legacy id, which the library prefers over $id", `{"id":"https://e.example/s.json","const":1}`},
		// A scheme with a single slash and no host is filed under one key but resolves local
		// references against the three-slash form, which the library then loads.
		{"file scheme without a host", `{"$id":"file:/p/s.json","properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"const":1}}}`},
		{"http scheme without a host", `{"$id":"http:/x/s.json","properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"const":1}}}`},
		{"https scheme without a host", `{"$id":"https:/e.example/s.json","properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"const":1}}}`},
		{"unknown scheme without a host", `{"$id":"x:/p","properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"const":1}}}`},
	}
	for _, c := range refusals {
		t.Run(c.name, func(t *testing.T) {
			refuses(t, c.schema, "id")
		})
	}
	// Only an absolute http(s) URL with a host, nothing the parser would rewrite and nothing the
	// library's reference code resolves differently is accepted; every other shape is refused
	// rather than modelled.
	for _, id := range []string{
		"file:///p/s.json",
		"urn:x",
		"//host/p",
		"foo/bar.json",
		".//%41",
		"/.//a:b",
		"mailto:a@b",
		"",
		"https://u:p@e.example/s.json",
		"https:e.example",
		"ftp://e.example/s.json",
		"https:///p/s.json",
		"http:///p/s.json",
	} {
		t.Run(fmt.Sprintf("%q refused", id), func(t *testing.T) {
			key, err := json.Marshal(id)
			if err != nil {
				t.Fatal(err)
			}
			refuses(t, `{"$id":`+string(key)+`,"properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"const":1}}}`, "id")
		})
	}
	for _, id := range []string{
		"https://e.example/s.json",
		"http://e.example/s.json",
		"https://e.example:8443/a/b.json",
		"https://schemas.atum.network/declarations/PaymentRequest/v1/schema.json",
	} {
		t.Run(id+" accepted", func(t *testing.T) {
			checkProbes(t, `{"$id":"`+id+`","properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"const":1}}}`, []wantProbe{
				{"$.a", "const", "$.a", `{"a":1e400}`, true},
			})
		})
	}
	t.Run("absolute id accepted without a ref", func(t *testing.T) {
		checkProbes(t, `{"$id":"https://e.example/s.json","properties":{"a":{"const":1}}}`, []wantProbe{
			{"$.a", "const", "$.a", `{"a":1e400}`, true},
		})
	})
}

// A schema whose compilation panics inside the library is a schema that does not compile; the
// caller must get an error it can report, not a crashed binary or a claim that validation panicked.
func TestLibraryPanics_ReportsACompilePanicAsAnError(t *testing.T) {
	got, err := schemaguardtest.LibraryPanics([]byte(`{"$id":".//%41","properties":{"a":{"const":1}}}`), []byte(`{"a":1}`))
	if err == nil {
		t.Fatalf("LibraryPanics = %v, nil; want an error", got)
	}
	if got {
		t.Errorf("LibraryPanics reported a validation panic alongside a compile error")
	}
}

func refusalPath(t *testing.T, document []byte) string {
	t.Helper()
	refusal := schemaguard.RefuseUnreadableNumbers(document)
	if !errors.Is(refusal, schemaguard.ErrUnreadableNumber) {
		t.Fatalf("RefuseUnreadableNumbers(Document) = %v, want ErrUnreadableNumber", refusal)
	}
	msg := refusal.Error()
	const prefix = "number at "
	start := strings.Index(msg, prefix)
	end := strings.LastIndex(msg, ": ")
	if start < 0 || end < start+len(prefix) {
		t.Fatalf("refusal %q does not have the form %q<path>: ...", msg, prefix)
	}
	return msg[start+len(prefix) : end]
}

// The cap counts the bytes after "$": a path of exactly 512 such bytes is kept whole, and one
// segment more shortens it to "$…" plus the trailing segments that fit in 512 bytes.
func TestProbes_CapBoundary(t *testing.T) {
	segment := "." + strings.Repeat("q", 7)
	if len(segment) != 8 {
		t.Fatalf("segment is %d bytes, want 8", len(segment))
	}
	cases := []struct {
		name  string
		depth int
		want  string
	}{
		{"exactly 512 bytes is not shortened", 64, "$" + strings.Repeat(segment, 64)},
		{"520 bytes keeps the last 512", 65, "$…" + strings.Repeat(segment, 64)},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := schemaguardtest.Probes([]byte(deepSchema(c.depth, strings.Repeat("q", 7))))
			if err != nil {
				t.Fatalf("Probes error = %v, want nil", err)
			}
			if len(got) != 1 || got[0].Keyword != "const" {
				t.Fatalf("Probes = %+v, want one const probe", got)
			}
			p := got[0]
			if p.Path != c.want {
				t.Errorf("Path = %q (%d bytes), want %q (%d bytes)", p.Path, len(p.Path), c.want, len(c.want))
			}
			if p.NumberPath != c.want {
				t.Errorf("NumberPath = %q, want %q", p.NumberPath, c.want)
			}
			if r := refusalPath(t, p.Document); r != p.NumberPath {
				t.Errorf("refusal names %q, NumberPath = %q", r, p.NumberPath)
			}
		})
	}
}

// Shows the hazard the host-omitted refusal exists for: with "file:/<path>" the library resolves
// "#/$defs/A" against "file:///<path>" and reads that file instead of the schema it was given, so
// a probe built from the in-memory schema would predict a check the library never runs.
func TestLibraryPanics_HostOmittedRootIDLoadsAnotherDocument(t *testing.T) {
	dir := t.TempDir()
	external := filepath.Join(dir, "s.json")
	if !filepath.IsAbs(external) {
		t.Fatalf("temp path %q is not absolute", external)
	}
	if err := os.WriteFile(external, []byte(`{"properties":{"a":{"type":"string"}},"$defs":{"A":{"type":"string"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	schemaWithID := func(id string) []byte {
		key, err := json.Marshal(id)
		if err != nil {
			t.Fatal(err)
		}
		return []byte(`{"$id":` + string(key) + `,"properties":{"a":{"$ref":"#/$defs/A"}},"$defs":{"A":{"const":1}}}`)
	}
	document := []byte(`{"a":1e400}`)

	hostOmitted := schemaWithID("file:" + external)
	got, err := schemaguardtest.LibraryPanics(hostOmitted, document)
	if err != nil {
		t.Fatalf("LibraryPanics(host-omitted id) error = %v, want nil", err)
	}
	if got {
		t.Errorf("LibraryPanics(host-omitted id) = true, want false: the string type in the external file should refuse the number first")
	}
	if probes, err := schemaguardtest.Probes(hostOmitted); err == nil {
		t.Errorf("Probes(host-omitted id) = %+v, nil; want an error", probes)
	}

	withHost := schemaWithID("file://" + external)
	got, err = schemaguardtest.LibraryPanics(withHost, document)
	if err != nil {
		t.Fatalf("LibraryPanics(three-slash id) error = %v, want nil", err)
	}
	if !got {
		t.Errorf("LibraryPanics(three-slash id) = false, want true: the in-memory const should be reached")
	}
}
