package validation

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	root    *node
	carried []carriedMember // root members carried for others: only their declared members are read
}

// carriedMember is a root member whose own members are partly data the reader passes on unread, such
// as extension data a client echoes unchanged. Its member names and its declared members' values are
// scanned for twins; the values of the members it does not declare are not.
type carriedMember struct {
	name     string
	declared []string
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
//
// Each carried entry, written "$.<name>", names a root member the schema declares with properties
// whose undeclared members are data carried for others. Without carried entries the whole document is
// scanned for members that fold to one name.
func NewMemberRules(schema []byte, refs map[string][]byte, carried ...string) (*MemberRules, error) {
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
	n, err := build(root, "#", parsed, map[string]bool{})
	if err != nil {
		return nil, err
	}
	rules := &MemberRules{root: n}
	if len(carried) == 0 {
		return rules, nil
	}

	for _, entry := range carried {
		name, ok := strings.CutPrefix(entry, "$.")
		if !ok || name == "" || strings.ContainsAny(name, ".[") {
			return nil, fmt.Errorf("carried member %q is not a root member written as $.<name>", entry)
		}
		member, declared := n.properties[name]
		if !declared || member.properties == nil {
			return nil, fmt.Errorf("carried member %q is not a root member the schema declares with properties", entry)
		}
		rules.carried = append(rules.carried, carriedMember{name: name, declared: sortedKeys(member.properties)})
	}
	return rules, nil
}

func sortedKeys(m map[string]*node) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

var leafKeywords = map[string]bool{
	"type": true, "required": true, "const": true, "enum": true, "pattern": true, "format": true,
	"minLength": true, "maxLength": true, "minimum": true, "maximum": true, "exclusiveMinimum": true,
	"exclusiveMaximum": true, "multipleOf": true, "minItems": true, "maxItems": true,
	"uniqueItems": true, "description": true, "title": true, "$comment": true, "$schema": true,
	"$id": true, "examples": true, "default": true,
}

// build reads one schema position. building holds the references being resolved on the current path,
// so a reference that leads back to one of them is refused instead of followed forever.
func build(schema map[string]any, path string, refs map[string]map[string]any, building map[string]bool) (*node, error) {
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
		if building[target] {
			return nil, fmt.Errorf("schema %s: $ref %q leads back to itself", path, target)
		}
		building[target] = true
		defer delete(building, target)
		return build(resolved, path+"/$ref", refs, building)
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
				built, err := build(child, at+"/"+name, refs, building)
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
			built, err := build(child, at, refs, building)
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

// Check refuses a document that is not exactly one JSON value, that holds two members of one object
// whose names fold to one (outside data carried for others), that holds a number beyond the limits
// these validators set, or that spells a member differently from the name the schema declares for
// it.
// The declared-name rule applies only where the schema declares members.
func (r *MemberRules) Check(document []byte) error {
	if err := r.checkTwins(document); err != nil {
		return err
	}
	if err := r.checkNumberTokens(document); err != nil {
		return err
	}

	dec := json.NewDecoder(bytes.NewReader(document))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return refuse(jsonmembers.ErrInvalidJSON, "%v: %v", jsonmembers.ErrInvalidJSON, err)
	}
	return checkMembers(r.root, value, "$")
}

func ambiguous(path string, err error) error {
	if err != nil {
		return refuse(err, "%v", err)
	}
	if path != "" {
		return refuse(nil, "ambiguous member %s: two members of one object fold to the same name", path)
	}
	return nil
}

func (r *MemberRules) checkTwins(document []byte) error {
	if len(r.carried) == 0 {
		return ambiguous(jsonmembers.FirstAmbiguousMember(document))
	}
	var root map[string]json.RawMessage
	if err := json.Unmarshal(document, &root); err != nil {
		// Not one JSON object: the full scan refuses invalid input, and has nothing to exempt.
		return ambiguous(jsonmembers.FirstAmbiguousMember(document))
	}
	read := make([]string, 0, len(root))
	for name := range root {
		if !r.isCarried(name) {
			read = append(read, name)
		}
	}
	if err := ambiguous(jsonmembers.FirstAmbiguousMemberIn(document, read)); err != nil {
		return err
	}
	for _, c := range r.carried {
		raw, ok := root[c.name]
		if !ok || !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) {
			continue
		}
		path, err := jsonmembers.FirstAmbiguousMemberIn(raw, c.declared)
		if path != "" {
			path = "$." + c.name + strings.TrimPrefix(path, "$")
		}
		if err := ambiguous(path, err); err != nil {
			return err
		}
	}
	return nil
}

// isCarriedData reports whether member, inside the root member carried, is one the schema does not
// declare: data carried for others, which this reader does not scan for twins and holds only to the
// looser number bounds checkNumber applies there.
func (r *MemberRules) isCarriedData(carried, member string) bool {
	for _, c := range r.carried {
		if c.name != carried {
			continue
		}
		for _, d := range c.declared {
			if sameName(d, member) {
				return false
			}
		}
		return true
	}
	return false
}

func (r *MemberRules) isCarried(name string) bool {
	for _, c := range r.carried {
		if c.name == name {
			return true
		}
	}
	return false
}

func sortedNames(object map[string]any) []string {
	names := make([]string, 0, len(object))
	for name := range object {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// checkNumberTokens checks every number in the document in the order it appears. It reads tokens,
// not a decoded value, because decoding keeps only the last of a repeated member and so would hide
// the numbers before it.
func (r *MemberRules) checkNumberTokens(document []byte) error {
	type frame struct {
		object    bool
		key       string
		expectKey bool
		index     int
	}
	var stack []*frame
	pathOf := func() string {
		var b strings.Builder
		b.WriteString("$")
		for _, f := range stack {
			if f.object {
				b.WriteString("." + f.key)
			} else {
				b.WriteString("[" + strconv.Itoa(f.index) + "]")
			}
		}
		return b.String()
	}
	valueDone := func() {
		if len(stack) == 0 {
			return
		}
		top := stack[len(stack)-1]
		if top.object {
			top.expectKey = true
		} else {
			top.index++
		}
	}

	dec := json.NewDecoder(bytes.NewReader(document))
	dec.UseNumber()
	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return refuse(jsonmembers.ErrInvalidJSON, "%v: %v", jsonmembers.ErrInvalidJSON, err)
		}
		switch t := tok.(type) {
		case json.Delim:
			switch t {
			case '{':
				stack = append(stack, &frame{object: true, expectKey: true})
			case '[':
				stack = append(stack, &frame{})
			default:
				stack = stack[:len(stack)-1]
				valueDone()
			}
		case string:
			if len(stack) > 0 && stack[len(stack)-1].object && stack[len(stack)-1].expectKey {
				stack[len(stack)-1].key = t
				stack[len(stack)-1].expectKey = false
				continue
			}
			valueDone()
		case json.Number:
			carriedData := len(stack) >= 2 && stack[0].object && stack[1].object &&
				r.isCarriedData(stack[0].key, stack[1].key)
			if err := checkNumber(string(t), pathOf, carriedData); err != nil {
				return err
			}
			valueDone()
		default:
			valueDone()
		}
	}
}

// maxNumberLength bounds the text of one number: a limit these validators set, not one of JSON. The
// numbers in these documents are versions, counts and small integers.
const maxNumberLength = 64

// maxExponent bounds a number's exponent, a limit these validators set. Within the length bound no
// float64 needs an exponent beyond this magnitude.
const maxExponent = 400

// maxCarriedExponent bounds a number's exponent in data carried for others. strconv.ParseFloat
// stops reading an exponent once it passes 99999, which with a long mantissa makes its range verdict
// wrong; within this bound it reads the exponent exactly.
const maxCarriedExponent = 9999

// maxCarriedDigits bounds the digits of a number's mantissa in data carried for others, counting
// leading zeros and the digits after the point. strconv.ParseFloat keeps at most this many digits
// when it cannot decide a value on its fast path, and beyond them it can return a wrong value without
// an error, so the range verdict would be wrong.
const maxCarriedDigits = 800

// checkNumber refuses a number beyond the range of a float64, or a non-zero one that rounds to
// zero. Outside data carried for others it also applies the length and exponent bounds; inside it,
// only the looser digit and exponent bounds within which the range verdict is exact: a third-party
// extension may legitimately carry, say, a 256-bit integer as a JSON number.
func checkNumber(token string, path func() string, carriedData bool) error {
	if !carriedData && len(token) > maxNumberLength {
		return refuse(nil, "number at %s has more than %d characters", path(), maxNumberLength)
	}
	outside := func() error {
		return refuse(nil, "number at %s is outside the range a float64 can hold", path())
	}
	mantissa := token
	exponentAt := strings.IndexAny(token, "eE")
	if exponentAt >= 0 {
		mantissa = token[:exponentAt]
	}
	if carriedData && countDigits(mantissa) > maxCarriedDigits {
		return refuse(nil, "number at %s has more than %d digits", path(), maxCarriedDigits)
	}
	if i := exponentAt; i >= 0 {
		bound := maxExponent
		if carriedData {
			bound = maxCarriedExponent
		}
		exponent, err := strconv.Atoi(strings.TrimPrefix(token[i+1:], "+"))
		if err != nil || exponent > bound || exponent < -bound {
			return outside()
		}
	}
	value, err := strconv.ParseFloat(token, 64)
	if err != nil {
		return outside()
	}
	// ParseFloat rounds a value below the smallest float64 to zero without an error.
	if value == 0 && strings.Trim(mantissa, "-+0.") != "" {
		return outside()
	}
	return nil
}

func countDigits(s string) int {
	n := 0
	for i := 0; i < len(s); i++ {
		if '0' <= s[i] && s[i] <= '9' {
			n++
		}
	}
	return n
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
