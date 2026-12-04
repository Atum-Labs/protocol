// Package schemaguardtest derives, from a JSON Schema, one document per const, enum and uniqueItems
// keyword the walk reaches, with a number a float64 cannot hold at that keyword's position. A
// recursive $ref is walked once per hazard state, not at every depth the schema library would
// follow it to. A validator's tests feed every probe to Validate, so a comparison added to the
// schema later is covered without anyone listing it.
//
// The walk fails on any keyword it does not know, and on any shape whose effect on the schema
// library it does not model, so a schema that adopts one stops the tests instead of leaving its
// positions unprobed. A string "$id" or "id" member below the root is refused even inside data
// such as a "default" value, because the schema library registers it there as a reference target.
package schemaguardtest

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/xeipuuv/gojsonreference"
	"github.com/xeipuuv/gojsonschema"
)

// Probe is one document aimed at one value comparison in a schema.
type Probe struct {
	// Path is the instance path of the value the keyword constrains, rendered as
	// schemaguard.RefuseUnreadableNumbers renders paths, shortening included.
	Path string
	// Keyword is "const", "enum" or "uniqueItems".
	Keyword string
	// NumberPath is the path of the first out-of-range number in Document, rendered the same way.
	NumberPath string
	// Document holds 1e400 at Path, or [1e400,1e400] for uniqueItems, inside the fewest
	// containers that reach Path. Member names are written in full.
	Document []byte
	// Hazardous predicts that the schema library compares the number itself for this keyword:
	// nothing on the walk to this keyword restricts the value's type to exclude it. It speaks for
	// this keyword only. Another schema applying at the same Path, or a comparison on an ancestor,
	// can make the library compare the number even when Hazardous is false, so the only sound use
	// is the implication "Hazardous, therefore the library panics on Document".
	Hazardous bool
}

// annotations are keywords that hold no subschema and need no probe. The bounds are compared
// numerically by the library, but not through the conversion this package probes.
var annotations = map[string]bool{
	"$defs": true, "type": true, "description": true, "title": true,
	"examples": true, "deprecated": true, "format": true, "pattern": true, "required": true,
	"minLength": true, "maxLength": true, "minItems": true, "maxItems": true, "minimum": true,
	"maximum": true, "exclusiveMinimum": true, "exclusiveMaximum": true, "multipleOf": true,
	"minProperties": true, "maxProperties": true,
	"$comment": true, "readOnly": true, "writeOnly": true, "default": true,
}

// refSiblings are the keywords allowed beside "$ref". The library follows a $ref and ignores every
// keyword next to it, so anything that would constrain the value there is refused.
var refSiblings = map[string]bool{
	"description": true, "deprecated": true, "title": true, "examples": true,
	"$comment": true, "readOnly": true, "writeOnly": true, "default": true,
}

var supportedDrafts = map[string]bool{
	"https://json-schema.org/draft/2020-12/schema": true,
	"https://json-schema.org/draft/2019-09/schema": true,
}

// additionalMember is the member name a probe uses to reach an additionalProperties schema.
const additionalMember = "additionalProbe"

type step struct {
	name    string
	element bool
}

// admitted is what the schemas applying at one location still let through.
type admitted struct {
	numbers bool
	arrays  bool
	objects bool
}

var everything = admitted{numbers: true, arrays: true, objects: true}

// childOf is what a child location starts with: everything, unless the parent location already
// refuses the container the child lives in, in which case the library never reaches the child.
func childOf(reachable bool) admitted {
	if reachable {
		return everything
	}
	return admitted{}
}

type walker struct {
	root any
	// expanding holds each reference being expanded, per hazard state; expandingAt holds it per
	// instance depth, to tell a cycle that descends into the document from one that does not.
	expanding   map[string]bool
	expandingAt map[string]bool
	probes      []Probe
}

// Probes walks schema from its root and returns one Probe per const, enum and uniqueItems keyword
// it reaches, in a deterministic order. It returns an error for any keyword, or any use of one,
// whose effect on the schema library it does not model.
func Probes(schema []byte) ([]Probe, error) {
	dec := json.NewDecoder(bytes.NewReader(schema))
	dec.UseNumber()
	var root any
	if err := dec.Decode(&root); err != nil {
		return nil, fmt.Errorf("schema does not parse: %w", err)
	}
	if obj, ok := root.(map[string]any); ok {
		if draft, ok := obj["$schema"]; ok {
			if d, _ := draft.(string); !supportedDrafts[d] {
				return nil, fmt.Errorf("schema #: $schema %v is not a supported draft", draft)
			}
		}
	}
	if err := refuseIDs(root, "#", true); err != nil {
		return nil, err
	}
	w := &walker{root: root, expanding: map[string]bool{}, expandingAt: map[string]bool{}}
	if err := w.walk(root, "#", nil, everything); err != nil {
		return nil, err
	}
	return w.probes, nil
}

func (w *walker) walk(node any, at string, steps []step, allowed admitted) error {
	if _, ok := node.(bool); ok {
		return nil
	}
	schema, ok := node.(map[string]any)
	if !ok {
		return fmt.Errorf("schema %s: not a schema object", at)
	}
	isRoot := at == "#"
	for _, keyword := range []string{"$id", "$schema"} {
		if _, present := schema[keyword]; present && !isRoot {
			return fmt.Errorf("schema %s: keyword %q is only supported at the root", at, keyword)
		}
	}
	if ref, present := schema["$ref"]; present {
		for _, keyword := range sortedKeys(schema) {
			if keyword != "$ref" && !refSiblings[keyword] {
				return fmt.Errorf("schema %s: keyword %q beside $ref is ignored by the schema library", at, keyword)
			}
		}
		return w.followRef(ref, at+"/$ref", steps, allowed)
	}

	typ, typed := schema["type"]
	if typed {
		allowed.numbers = allowed.numbers && admits(typ, "number", "integer")
		allowed.arrays = allowed.arrays && admits(typ, "array")
		allowed.objects = allowed.objects && admits(typ, "object")
	}
	for _, keyword := range sortedKeys(schema) {
		value := schema[keyword]
		here := at + "/" + keyword
		var err error
		switch {
		case annotations[keyword], keyword == "$id" || keyword == "$schema":
		case keyword == "const" || keyword == "enum":
			if typed && !admits(typ, "number", "integer") && admits(typ, "object", "array") {
				return fmt.Errorf("schema %s: keyword %q on an object or array type is not supported", at, keyword)
			}
			if list, isList := value.([]any); keyword == "enum" && isList && len(list) == 0 {
				break
			}
			w.emit(steps, keyword, allowed.numbers)
		case keyword == "uniqueItems":
			if value == true {
				w.emit(steps, keyword, allowed.arrays)
			}
		case keyword == "not":
			err = w.walk(value, here, steps, allowed)
		case keyword == "oneOf" || keyword == "allOf":
			branches, ok := value.([]any)
			if !ok {
				return fmt.Errorf("schema %s: not an array of schemas", here)
			}
			for i, branch := range branches {
				if err = w.walk(branch, fmt.Sprintf("%s/%d", here, i), steps, allowed); err != nil {
					break
				}
			}
		case keyword == "properties":
			members, ok := value.(map[string]any)
			if !ok {
				return fmt.Errorf("schema %s: not an object of schemas", here)
			}
			for _, name := range sortedKeys(members) {
				if err = w.walk(members[name], here+"/"+escapePointer(name), with(steps, step{name: name}), childOf(allowed.objects)); err != nil {
					break
				}
			}
		case keyword == "additionalProperties":
			if _, isBool := value.(bool); !isBool {
				err = w.walk(value, here, with(steps, step{name: undeclaredMember(schema)}), childOf(allowed.objects))
			}
		case keyword == "items":
			if _, isArray := value.([]any); isArray {
				return fmt.Errorf("schema %s: items as an array of schemas is not supported", here)
			}
			err = w.walk(value, here, with(steps, step{element: true}), childOf(allowed.arrays))
		case keyword == "contains":
			err = w.walk(value, here, with(steps, step{element: true}), childOf(allowed.arrays))
		default:
			return fmt.Errorf("schema %s: keyword %q is not understood", at, keyword)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (w *walker) followRef(value any, at string, steps []step, allowed admitted) error {
	ref, ok := value.(string)
	if !ok || !strings.HasPrefix(ref, "#") {
		return fmt.Errorf("schema %s: only a reference within the schema is supported, got %v", at, value)
	}
	if strings.Contains(ref, "%") {
		return fmt.Errorf("schema %s: $ref %q is percent-encoded, which the schema library decodes and this walk does not", at, ref)
	}
	// Reaching a reference again at the same depth means no step into the document came between:
	// the schema library would recurse without end there.
	atDepth := fmt.Sprintf("%s|%d", ref, len(steps))
	if w.expandingAt[atDepth] {
		return fmt.Errorf("schema %s: $ref %q cycles without descending into the document", at, ref)
	}
	// A reference reached again deeper in the document is walked once more only when what the
	// location admits has changed, which bounds the walk while reaching every hazard state.
	key := fmt.Sprintf("%s|%t|%t|%t", ref, allowed.numbers, allowed.arrays, allowed.objects)
	if w.expanding[key] {
		return nil
	}
	target, err := w.resolve(ref)
	if err != nil {
		return fmt.Errorf("schema %s: %w", at, err)
	}
	w.expanding[key] = true
	w.expandingAt[atDepth] = true
	defer delete(w.expanding, key)
	defer delete(w.expandingAt, atDepth)
	return w.walk(target, ref, steps, allowed)
}

// refuseIDs refuses every string "$id" or "id" below the root, anywhere in the document. The schema
// library registers such ids as targets a $ref can resolve to; which ones it registers depends on
// where they sit, so every object is checked, data values included, rather than modelling that.
// Only the root's own "$id", without a fragment, leaves references resolving as JSON pointers.
func refuseIDs(node any, at string, isRoot bool) error {
	switch v := node.(type) {
	case map[string]any:
		for _, key := range []string{"$id", "id"} {
			id, isString := v[key].(string)
			if !isString {
				continue
			}
			if !isRoot || key == "id" {
				return fmt.Errorf("schema %s: %q identifies a subschema the schema library resolves references to; only the root's $id is supported", at, key)
			}
			if !stableRootID(id) {
				return fmt.Errorf("schema %s: root $id %q must be an absolute http or https URL with a host, without user info, query or fragment, written as it parses", at, id)
			}
		}
		for _, key := range sortedKeys(v) {
			if err := refuseIDs(v[key], at+"/"+escapePointer(key), false); err != nil {
				return err
			}
		}
	case []any:
		for i, e := range v {
			if err := refuseIDs(e, fmt.Sprintf("%s/%d", at, i), false); err != nil {
				return err
			}
		}
	}
	return nil
}

// stableRootID accepts a root $id only when it is an absolute http or https URL with a host, no
// user info, query or fragment, written as url.Parse prints it back, and the schema library resolves
// "#..." references against the same key it files the root under. That last check runs the
// library's own reference code (gojsonreference, from the "#" base its byte loader starts with),
// which parses and prints the URL again at every step, so a step it takes cannot be missed by a copy
// of it. Any failure there is a refusal, erring toward refusing.
func stableRootID(id string) bool {
	u, err := url.Parse(id)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.OmitHost ||
		u.Opaque != "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
		strings.ContainsAny(id, "?#") || u.String() != id {
		return false
	}
	start, err := gojsonreference.NewJsonReference("#")
	if err != nil {
		return false
	}
	idRef, err := gojsonreference.NewJsonReference(id)
	if err != nil {
		return false
	}
	key, err := start.Inherits(idRef)
	if err != nil {
		return false
	}
	pointer, err := gojsonreference.NewJsonReference("#/x")
	if err != nil {
		return false
	}
	target, err := key.Inherits(pointer)
	if err != nil {
		return false
	}
	return withoutFragment(key.GetUrl()) == withoutFragment(target.GetUrl())
}

func withoutFragment(u *url.URL) string {
	c := *u
	c.Fragment = ""
	return c.String()
}

// resolve follows a JSON Pointer fragment (RFC 6901) from the schema root.
func (w *walker) resolve(ref string) (any, error) {
	node := w.root
	pointer := strings.TrimPrefix(ref, "#")
	if pointer == "" {
		return node, nil
	}
	if !strings.HasPrefix(pointer, "/") {
		return nil, fmt.Errorf("reference %q is not a JSON pointer", ref)
	}
	for _, token := range strings.Split(pointer[1:], "/") {
		token = strings.ReplaceAll(strings.ReplaceAll(token, "~1", "/"), "~0", "~")
		switch n := node.(type) {
		case map[string]any:
			next, ok := n[token]
			if !ok {
				return nil, fmt.Errorf("reference %q has no target", ref)
			}
			node = next
		case []any:
			i, err := strconv.Atoi(token)
			if err != nil || i < 0 || i >= len(n) {
				return nil, fmt.Errorf("reference %q has no target", ref)
			}
			node = n[i]
		default:
			return nil, fmt.Errorf("reference %q has no target", ref)
		}
	}
	return node, nil
}

func (w *walker) emit(steps []step, keyword string, hazardous bool) {
	leaf := "1e400"
	numberSteps := steps
	if keyword == "uniqueItems" {
		leaf = "[1e400,1e400]"
		numberSteps = with(steps, step{element: true})
	}
	w.probes = append(w.probes, Probe{
		Path:       renderPath(steps),
		Keyword:    keyword,
		NumberPath: renderPath(numberSteps),
		Document:   []byte(wrap(steps, leaf)),
		Hazardous:  hazardous,
	})
}

// admits reports whether a "type" value lets any of kinds through. An empty list restricts nothing.
func admits(t any, kinds ...string) bool {
	switch v := t.(type) {
	case string:
		return contains(kinds, v)
	case []any:
		if len(v) == 0 {
			return true
		}
		for _, e := range v {
			if s, ok := e.(string); ok && contains(kinds, s) {
				return true
			}
		}
	}
	return false
}

func contains(list []string, s string) bool {
	for _, e := range list {
		if e == s {
			return true
		}
	}
	return false
}

// undeclaredMember names a member the schema's own properties do not declare, so a probe reaches
// additionalProperties rather than a declared property.
func undeclaredMember(schema map[string]any) string {
	declared, _ := schema["properties"].(map[string]any)
	name := additionalMember
	for i := 1; ; i++ {
		if _, taken := declared[name]; !taken {
			return name
		}
		name = additionalMember + strconv.Itoa(i)
	}
}

func sortedKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func with(steps []step, s step) []step {
	out := make([]step, len(steps), len(steps)+1)
	copy(out, steps)
	return append(out, s)
}

func wrap(steps []step, leaf string) string {
	doc := leaf
	for i := len(steps) - 1; i >= 0; i-- {
		if steps[i].element {
			doc = "[" + doc + "]"
			continue
		}
		name, _ := json.Marshal(steps[i].name)
		doc = "{" + string(name) + ":" + doc + "}"
	}
	return doc
}

func escapePointer(name string) string {
	return strings.ReplaceAll(strings.ReplaceAll(name, "~", "~0"), "/", "~1")
}

// The rendering below mirrors schemaguard.RefuseUnreadableNumbers, so a test can check that a
// refusal names the probe's position exactly.
const (
	maxNameBytes = 64
	maxPathBytes = 512
)

func renderPath(steps []step) string {
	var segments []string
	size := 0
	truncated := false
	for i := len(steps) - 1; i >= 0; i-- {
		seg := "[0]"
		if !steps[i].element {
			seg = renderName(steps[i].name)
		}
		if size+len(seg) > maxPathBytes {
			truncated = true
			break
		}
		segments = append(segments, seg)
		size += len(seg)
	}
	var b strings.Builder
	b.WriteString("$")
	if truncated {
		b.WriteString("…")
	}
	for i := len(segments) - 1; i >= 0; i-- {
		b.WriteString(segments[i])
	}
	return b.String()
}

func renderName(name string) string {
	if isIdentifier(name) && len(name) <= maxNameBytes {
		return "." + name
	}
	if len(name) > maxNameBytes {
		cut := maxNameBytes
		for cut > 0 && !utf8.RuneStart(name[cut]) {
			cut--
		}
		return "[" + strconv.Quote(name[:cut]) + "…]"
	}
	return "[" + strconv.Quote(name) + "]"
}

func isIdentifier(name string) bool {
	if name == "" {
		return false
	}
	for i, r := range name {
		switch {
		case r == '_' || r == '@' || r == '$',
			r >= 'a' && r <= 'z',
			r >= 'A' && r <= 'Z':
		case i > 0 && (r == '-' || r >= '0' && r <= '9'):
		default:
			return false
		}
	}
	return true
}

// LibraryPanics validates document against schema with the schema library alone, without the
// checks schemaguard adds, and reports whether validation panicked. It fails when the schema does
// not compile, including when compiling it panics.
func LibraryPanics(schema, document []byte) (panicked bool, err error) {
	compiled, err := compile(schema)
	if err != nil {
		return false, err
	}
	returned := false
	defer func() {
		if !returned {
			recover()
			panicked = true
		}
	}()
	_, _ = compiled.Validate(gojsonschema.NewBytesLoader(document))
	returned = true
	return false, nil
}

func compile(schema []byte) (compiled *gojsonschema.Schema, err error) {
	returned := false
	defer func() {
		if !returned {
			recover()
			compiled, err = nil, errors.New("schema does not compile: the schema library panicked")
		}
	}()
	compiled, err = gojsonschema.NewSchema(gojsonschema.NewBytesLoader(schema))
	returned = true
	if err != nil {
		return nil, fmt.Errorf("schema does not compile: %w", err)
	}
	return compiled, nil
}
