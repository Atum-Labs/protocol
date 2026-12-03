package validation

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/jsonmembers"
)

// ErrInvalidDocument is what every refusal caused by the document unwraps to, so a caller can tell a
// document it must reject from a fault on its own side without matching error text.
var ErrInvalidDocument = errors.New("invalid document")

// refusal is a refusal with an exact message that still unwraps to ErrInvalidDocument (and to any
// cause it carries), so wrapping never changes the text a caller sees.
type refusal struct {
	message string
	causes  []error
}

func (r *refusal) Error() string   { return r.message }
func (r *refusal) Unwrap() []error { return r.causes }

func refuse(cause error, format string, args ...any) error {
	causes := []error{ErrInvalidDocument}
	if cause != nil {
		causes = append(causes, cause)
	}
	return &refusal{message: fmt.Sprintf(format, args...), causes: causes}
}

// Refused wraps a document refusal produced elsewhere (a schema violation, a recovered library
// panic) so it unwraps to ErrInvalidDocument with its text unchanged.
func Refused(err error) error {
	return &refusal{message: err.Error(), causes: []error{ErrInvalidDocument, err}}
}

// reservedField is the field go-jsonschema adds to the type of every open object that declares
// properties. It carries no json tag, so encoding/json binds a member of that name to it, in any
// spelling, which replaces the decoded remainder of the object.
const reservedField = "AdditionalProperties"

// MemberRules refuses the member names that encoding/json and a JSON Schema validator read
// differently. encoding/json binds a member to a declared field when the names match
// case-insensitively, while the schema validator matches names exactly, so a member spelled
// differently from a declared one escapes every rule the schema places on that member and is
// still decoded into it.
type MemberRules struct {
	root *node
}

// node is one schema position that can hold object members.
type node struct {
	properties map[string]*node // declared members, nil when the schema declares none
	open       bool             // additionalProperties is true or absent
	items      *node            // the element schema of an array
}

// NewMemberRules reads schema, resolving each $ref through refs (keyed by the $ref text). It refuses
// a schema with a keyword it does not understand where members can be declared, because a rule it
// cannot read would leave the members under it unchecked without saying so.
func NewMemberRules(schema []byte, refs map[string][]byte) (*MemberRules, error) {
	parsed := make(map[string]map[string]any, len(refs))
	for ref, raw := range refs {
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			return nil, fmt.Errorf("schema %s is not a JSON object: %w", ref, err)
		}
		parsed[ref] = doc
	}
	var root map[string]any
	if err := json.Unmarshal(schema, &root); err != nil {
		return nil, fmt.Errorf("schema is not a JSON object: %w", err)
	}
	n, err := build(root, "#", parsed)
	if err != nil {
		return nil, err
	}
	return &MemberRules{root: n}, nil
}

var leafKeywords = map[string]bool{
	"type": true, "required": true, "const": true, "enum": true, "pattern": true, "format": true,
	"minLength": true, "maxLength": true, "minimum": true, "maximum": true, "exclusiveMinimum": true,
	"exclusiveMaximum": true, "multipleOf": true, "minItems": true, "maxItems": true,
	"uniqueItems": true, "description": true, "title": true, "$comment": true, "$schema": true,
	"$id": true, "examples": true, "default": true,
}

func build(schema map[string]any, path string, refs map[string]map[string]any) (*node, error) {
	if ref, ok := schema["$ref"]; ok {
		target, ok := ref.(string)
		if !ok {
			return nil, fmt.Errorf("schema %s: $ref is not a string", path)
		}
		resolved, ok := refs[target]
		if !ok {
			return nil, fmt.Errorf("schema %s: $ref %q is not one this validator resolves", path, target)
		}
		for keyword := range schema {
			if keyword != "$ref" && !leafKeywords[keyword] {
				return nil, fmt.Errorf("schema %s: keyword %q beside $ref is not understood", path, keyword)
			}
		}
		return build(resolved, path+"/$ref", refs)
	}

	n := &node{open: true}
	for keyword, value := range schema {
		at := path + "/" + keyword
		switch {
		case leafKeywords[keyword]:
		case keyword == "properties":
			members, ok := value.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("schema %s: properties is not an object", at)
			}
			n.properties = make(map[string]*node, len(members))
			for name, sub := range members {
				child, ok := sub.(map[string]any)
				if !ok {
					return nil, fmt.Errorf("schema %s/%s: not an object schema", at, name)
				}
				built, err := build(child, at+"/"+name, refs)
				if err != nil {
					return nil, err
				}
				n.properties[name] = built
			}
		case keyword == "additionalProperties":
			allowed, ok := value.(bool)
			if !ok {
				return nil, fmt.Errorf("schema %s: additionalProperties as a schema is not understood", at)
			}
			n.open = allowed
		case keyword == "items":
			child, ok := value.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("schema %s: items that is not one object schema is not understood", at)
			}
			built, err := build(child, at, refs)
			if err != nil {
				return nil, err
			}
			n.items = built
		case keyword == "contains":
			child, ok := value.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("schema %s: contains is not an object schema", at)
			}
			// contains matches some element without naming which, so a member rule beneath it could
			// not be placed; only value keywords are allowed there.
			for inner := range child {
				if !leafKeywords[inner] || inner == "required" {
					return nil, fmt.Errorf("schema %s: keyword %q under contains is not understood", at, inner)
				}
			}
		default:
			return nil, fmt.Errorf("schema %s: keyword %q is not understood", at, keyword)
		}
	}
	return n, nil
}

// Check refuses a document that is not exactly one JSON value, whose root has two members that fold
// to one name, that holds a number beyond the range of a float64 (no decoder of these documents can
// hold one), or that spells a member differently from the name the schema declares for it.
// Members the schema does not declare in an open object are not inspected: they decode into maps,
// which match names exactly.
func (r *MemberRules) Check(document []byte) error {
	if path, err := jsonmembers.FirstAmbiguousMemberIn(document, nil); err != nil {
		return refuse(err, "%v", err)
	} else if path != "" {
		return refuse(nil, "ambiguous member %s: two members of one object fold to the same name", path)
	}

	dec := json.NewDecoder(bytes.NewReader(document))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return refuse(jsonmembers.ErrInvalidJSON, "%v: %v", jsonmembers.ErrInvalidJSON, err)
	}
	if err := checkNumbers(value, "$"); err != nil {
		return err
	}
	return checkMembers(r.root, value, "$")
}

func sortedNames(object map[string]any) []string {
	names := make([]string, 0, len(object))
	for name := range object {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func checkNumbers(value any, path string) error {
	switch v := value.(type) {
	case json.Number:
		// ParseFloat reports every value beyond the float64 range as an error.
		if _, err := strconv.ParseFloat(string(v), 64); err != nil {
			return refuse(nil, "number at %s is outside the range a float64 can hold", path)
		}
	case map[string]any:
		for _, name := range sortedNames(v) {
			if err := checkNumbers(v[name], path+"."+name); err != nil {
				return err
			}
		}
	case []any:
		for i, element := range v {
			if err := checkNumbers(element, fmt.Sprintf("%s[%d]", path, i)); err != nil {
				return err
			}
		}
	}
	return nil
}

// sameName is the relation under which encoding/json could bind one name to the other. It is the
// union of the scanner's fold and strings.EqualFold, so it errs toward refusing.
func sameName(a, b string) bool {
	return strings.EqualFold(a, b) || jsonmembers.FoldMemberName(a) == jsonmembers.FoldMemberName(b)
}

func checkMembers(n *node, value any, path string) error {
	if n == nil {
		return nil
	}
	switch v := value.(type) {
	case []any:
		for i, element := range v {
			if err := checkMembers(n.items, element, fmt.Sprintf("%s[%d]", path, i)); err != nil {
				return err
			}
		}
	case map[string]any:
		if n.properties == nil {
			return nil
		}
		declared := make([]string, 0, len(n.properties))
		for name := range n.properties {
			declared = append(declared, name)
		}
		sort.Strings(declared)
		for _, name := range sortedNames(v) {
			at := path + "." + name
			if child, ok := n.properties[name]; ok {
				if err := checkMembers(child, v[name], at); err != nil {
					return err
				}
				continue
			}
			for _, d := range declared {
				if sameName(name, d) {
					return refuse(nil, "member %s folds to the declared member %q but is spelled differently", at, d)
				}
			}
			if n.open && sameName(name, reservedField) {
				return refuse(nil, "member %s folds to %q, a field the decoded type reserves", at, reservedField)
			}
		}
	}
	return nil
}
