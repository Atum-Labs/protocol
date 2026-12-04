// Package schemaguard holds the checks every declaration validator runs around its JSON Schema
// library, so that validating a document always ends in nil or an error.
//
// It lives in the PaymentRequest bindings beside jsonmembers for the same reason: each
// declaration validator is its own module, and the six of them share one copy of each check.
//
// Callers bound the size of untrusted input before validating it: the checks here cost time and
// memory linear in the document, on top of the schema library's own decode.
package schemaguard

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/jsonmembers"
)

// ErrUnreadableNumber is wrapped by the refusal of a document holding a number the validators do
// not accept: one a float64 cannot hold, or one written too long or with too large an exponent.
var ErrUnreadableNumber = errors.New("not a number the validators accept")

// ErrValidationAborted is returned when validation stopped before it could reach a verdict.
var ErrValidationAborted = errors.New("document could not be validated")

const (
	// maxNameBytes and maxPathBytes keep a refusal readable and its size independent of the
	// document: member names are caller data.
	maxNameBytes = 64
	maxPathBytes = 512

	// maxNumberLength and maxExponent bound how a number is written, everywhere in a document,
	// including members whose content the schema leaves open (a signed message's payload, a
	// credential's subject, status and proof), where a 78-digit integer is refused too. The schema
	// library converts each number it checks to an exact fraction, whose cost grows with the exponent
	// and the digits, so a bounded number keeps validation cheap. A float64 spans about 1e-324 to
	// 1e308, so within the length bound no exponent beyond maxExponent names a non-zero value one can
	// hold.
	maxNumberLength = 64
	maxExponent     = 400
)

// RefuseUnreadableNumbers refuses a document holding a number that is longer than 64 characters,
// has an exponent beyond ±400, lies outside the range of a float64, or is non-zero yet rounds to
// zero, and names the path (for example "$.settler_requirements.whitelist[1]") of the first one.
//
// The schema library compares const, enum and uniqueItems values after decoding them into a
// float64, so it cannot judge a number outside that range; neither can the generated Go types.
//
// It reads what the schema library reads: the first JSON value, ignoring any bytes after it. If
// that value does not parse, it returns nil and the schema library reports the error; a value
// nested deeper than encoding/json's limit (jsonmembers.MaxJSONDepth) counts as one that does not
// parse, since the library's decode refuses it before any number inside reaches validation. Every
// member is checked, including a duplicate name the library would overwrite, which errs toward
// refusing.
func RefuseUnreadableNumbers(document []byte) error {
	dec := json.NewDecoder(bytes.NewReader(document))
	dec.UseNumber()

	// One frame per open container. The path is rendered once, for the first unreadable number,
	// so the walk costs the same per token at any depth. The walk reads to the end of the first
	// value, unless it nests past encoding/json's limit: a value that turns out not to parse is the
	// schema library's to report. The depth check is the walk's own because encoding/json v1's
	// Decoder.Token has no depth limit, so the stack would otherwise grow with every level.
	var stack []frame
	found := ""
	for {
		tok, err := dec.Token()
		if err != nil {
			return nil
		}
		if delim, ok := tok.(json.Delim); ok && (delim == '}' || delim == ']') {
			stack = stack[:len(stack)-1]
		} else {
			if n := len(stack); n > 0 {
				top := &stack[n-1]
				if top.object && top.expectName {
					top.name, _ = tok.(string)
					top.expectName = false
					continue
				}
				if top.object {
					top.expectName = true
				} else {
					top.index++
				}
			}
			switch v := tok.(type) {
			case json.Number:
				if found == "" {
					if !readable(string(v)) {
						found = renderPath(stack)
					}
				}
			case json.Delim:
				stack = append(stack, frame{object: v == '{', expectName: v == '{', index: -1})
				if len(stack) > jsonmembers.MaxJSONDepth {
					return nil
				}
			}
		}
		if len(stack) == 0 {
			if found != "" {
				return fmt.Errorf("number at %s: %w", found, ErrUnreadableNumber)
			}
			return nil
		}
	}
}

// readable reports whether a number token is one the validators accept.
func readable(token string) bool {
	if len(token) > maxNumberLength {
		return false
	}
	mantissa := token
	if i := strings.IndexAny(token, "eE"); i >= 0 {
		mantissa = token[:i]
		exponent, err := strconv.Atoi(strings.TrimPrefix(token[i+1:], "+"))
		if err != nil || exponent > maxExponent || exponent < -maxExponent {
			return false
		}
	}
	value, err := strconv.ParseFloat(token, 64)
	if err != nil {
		return false
	}
	// ParseFloat rounds a value below the smallest float64 to zero without an error.
	return value != 0 || strings.Trim(mantissa, "-+0.") == ""
}

type frame struct {
	name       string
	index      int
	object     bool
	expectName bool
}

// renderPath renders the path to the innermost open container, keeping the end of it when the
// whole path would exceed maxPathBytes.
func renderPath(stack []frame) string {
	var segments []string
	size := 0
	truncated := false
	for i := len(stack) - 1; i >= 0; i-- {
		var seg string
		if stack[i].object {
			seg = renderName(stack[i].name)
		} else {
			seg = "[" + strconv.Itoa(stack[i].index) + "]"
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

// renderName writes a plain identifier as ".name", matching jsonmembers, and any other name as a
// quoted string in brackets, so the path is unambiguous and carries no control characters. A long
// name is cut, with the marker outside the quotes so it cannot be read as part of the name.
func renderName(name string) string {
	if isIdentifier(name) && len(name) <= maxNameBytes {
		return "." + name
	}
	if len(name) > maxNameBytes {
		return "[" + strconv.Quote(name[:runeStartAtOrBefore(name, maxNameBytes)]) + "…]"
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

func runeStartAtOrBefore(s string, i int) int {
	for i > 0 && !utf8.RuneStart(s[i]) {
		i--
	}
	return i
}

// Contain runs f and returns its result. If f panics, Contain returns ErrValidationAborted
// instead. The panic value is dropped rather than reported, since it may
// quote the document.
//
// Completion is tracked directly rather than through recover's result, which is nil for
// panic(nil) when a program runs with GODEBUG=panicnil=1.
func Contain(f func() error) (err error) {
	returned := false
	defer func() {
		if !returned {
			recover()
			err = ErrValidationAborted
		}
	}()
	err = f()
	returned = true
	return err
}
