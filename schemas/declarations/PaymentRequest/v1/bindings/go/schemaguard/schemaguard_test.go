package schemaguard_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"

	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard"
)

func TestRefuseUnreadableNumbers_AcceptsReadableNumbers(t *testing.T) {
	cases := []struct {
		name     string
		document string
	}{
		{"zero", `0`},
		{"negative zero", `-0`},
		{"largest finite float64", `1.7976931348623157e308`},
		{"most negative finite float64", `-1.7976931348623157e308`},
		{"zero with a fraction", `0.0`},
		{"zero mantissa with an exponent", `0e5`},
		{"zero mantissa at the largest allowed exponent", `0e400`},
		{"zero mantissa at the smallest allowed exponent", `0e-400`},
		{"smallest subnormal", `4.9e-324`},
		{"integer wider than int64", `123456789012345678901234567890`},
		{"number of exactly 64 characters", `1.` + strings.Repeat("0", 62)},
		{"numbers in an array", `[1, -2.5, 3e10]`},
		{"numbers nested in objects and arrays", `{"a":{"b":[{"c":[1.7976931348623157e308, 4.9e-324]}]},"d":-0}`},
		{"string that looks like an overflowing number", `"1e400"`},
		{"member holding a string that looks like an overflowing number", `{"amount":"1e400"}`},
		{"document with no numbers", `{"a":["x",true,null]}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if err := schemaguard.RefuseUnreadableNumbers([]byte(c.document)); err != nil {
				t.Fatalf("RefuseUnreadableNumbers(%q) = %v, want nil", c.document, err)
			}
		})
	}
}

func TestRefuseUnreadableNumbers_RefusesNumbersBeyondFloat64(t *testing.T) {
	cases := []struct {
		name     string
		document string
		path     string
	}{
		{"whole document", `1e400`, `$`},
		{"negative whole document", `-1e400`, `$`},
		{"upper-case exponent", `1E400`, `$`},
		{"explicit positive exponent", `1e+400`, `$`},
		{"just above the largest finite float64", `1.8e308`, `$`},
		{"object member value", `{"amount":1e400}`, `$.amount`},
		{"array element", `{"a":[1,2,1e400]}`, `$.a[2]`},
		{"root array element", `[0,-1e400]`, `$[1]`},
		{"member of an object inside an array", `[{"k":1},{"k":-1e400}]`, `$[1].k`},
		{"deeply nested", `{"a":{"b":[{"c":[[{"d":1.8e308}]]}]}}`, `$.a.b[0].c[0][0].d`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := schemaguard.RefuseUnreadableNumbers([]byte(c.document))
			if err == nil {
				t.Fatalf("RefuseUnreadableNumbers(%q) = nil, want an error", c.document)
			}
			if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
				t.Fatalf("RefuseUnreadableNumbers(%q) = %v, want errors.Is ErrUnreadableNumber", c.document, err)
			}
			if !strings.Contains(err.Error(), c.path) {
				t.Errorf("error %q does not name path %q", err.Error(), c.path)
			}
		})
	}
}

// Beyond float64 range, a number is refused when its literal is longer than 64 characters, its
// exponent is outside [-400, 400] or is not an integer, or a non-zero mantissa rounds to zero.
// Rows marked "only" are caught by that one rule and no other, so each rule is pinned on its own;
// unmarked rows are caught by more than one rule.
func TestRefuseUnreadableNumbers_RefusesNumbersOutsideTheReadableForm(t *testing.T) {
	cases := []struct {
		name     string
		document string
		path     string
	}{
		{"integer of 65 characters", `1` + strings.Repeat("0", 64), `$`},                                // only: length
		{"member holding an integer of 65 characters", `{"n":-` + strings.Repeat("9", 64) + `}`, `$.n`}, // only: length
		{"overflowing number of 65 characters", `1` + strings.Repeat("0", 60) + `e400`, `$`},
		{"exponent just above the bound", `1e401`, `$`},
		{"exponent just below the bound", `1e-401`, `$`},
		{"upper-case exponent with a sign above the bound", `1E+401`, `$`},
		{"far negative exponent", `1e-999999`, `$`},
		{"zero mantissa with an exponent just above the bound", `0e401`, `$`},                    // only: exponent
		{"zero mantissa with an upper-case signed exponent just above the bound", `0E+401`, `$`}, // only: exponent
		{"zero mantissa with an exponent far above the bound", `0e999999`, `$`},                  // only: exponent
		{"zero mantissa with an exponent just below the bound", `0e-401`, `$`},                   // only: exponent
		{"zero mantissa with an exponent wider than int64", `0e99999999999999999999`, `$`},       // only: exponent
		{"non-zero value rounding to zero", `1e-400`, `$`},                                       // only: rounds to zero
		{"negative non-zero value rounding to zero", `-1e-400`, `$`},                             // only: rounds to zero
		{"non-zero value rounding to zero inside the exponent bound", `1e-324`, `$`},             // only: rounds to zero
		{"non-zero fraction rounding to zero", `0.0001e-322`, `$`},                               // only: rounds to zero
		{"array element rounding to zero", `{"a":[4.9e-324,1e-324]}`, `$.a[1]`},                  // only: rounds to zero
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := schemaguard.RefuseUnreadableNumbers([]byte(c.document))
			if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
				t.Fatalf("RefuseUnreadableNumbers(%q) = %v, want errors.Is ErrUnreadableNumber", c.document, err)
			}
			if !strings.Contains(err.Error(), c.path) {
				t.Errorf("error %q does not name path %q", err.Error(), c.path)
			}
		})
	}
}

// A far exponent is refused from its literal, without the work of converting it, so a document
// full of them stays cheap to check.
func TestRefuseUnreadableNumbers_RefusesFarExponentsCheaply(t *testing.T) {
	elements := strings.TrimSuffix(strings.Repeat("1e-999999,", 500), ",")
	document := []byte(`{"a":[` + elements + `]}`)
	var err error
	allocated := allocatedBy(func() { err = schemaguard.RefuseUnreadableNumbers(document) })
	if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
		t.Fatalf("RefuseUnreadableNumbers = %v, want errors.Is ErrUnreadableNumber", err)
	}
	if !strings.Contains(err.Error(), `$.a[0]`) {
		t.Errorf("error %q does not name path $.a[0]", err.Error())
	}
	if allocated >= 1<<20 {
		t.Errorf("allocated %d bytes, want under 1 MiB", allocated)
	}
}

// The reported path must identify the first offending number in document order, so a caller
// can point at one location rather than an arbitrary or last match.
func TestRefuseUnreadableNumbers_NamesTheFirstUnreadableNumber(t *testing.T) {
	document := []byte(`{"x":{"y":1e400},"z":1e400}`)
	err := schemaguard.RefuseUnreadableNumbers(document)
	if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
		t.Fatalf("RefuseUnreadableNumbers = %v, want errors.Is ErrUnreadableNumber", err)
	}
	if !strings.Contains(err.Error(), "$.x.y") {
		t.Errorf("error %q does not name the first path $.x.y", err.Error())
	}
	if strings.Contains(err.Error(), "$.z") {
		t.Errorf("error %q names the later path $.z", err.Error())
	}
}

// Only the first JSON value is read, matching how the schema library reads a document; when that
// value does not parse, the schema library reports it, so this check stays silent rather than
// competing with that diagnosis.
func TestRefuseUnreadableNumbers_LeavesAnUnparsableFirstValueToTheValidator(t *testing.T) {
	cases := []struct {
		name     string
		document string
	}{
		{"empty input", ``},
		{"truncated object", `{"a":`},
		{"not json", `not json`},
		{"truncated object holding an unreadable number", `{"a":1e400`},
		{"two readable values", `{} {}`},
		{"unreadable number only after the first value", `{"a":1} 1e400`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if err := schemaguard.RefuseUnreadableNumbers([]byte(c.document)); err != nil {
				t.Fatalf("RefuseUnreadableNumbers(%q) = %v, want nil", c.document, err)
			}
		})
	}
}

func TestRefuseUnreadableNumbers_RefusesAnUnreadableFirstValueWhateverFollows(t *testing.T) {
	cases := []struct {
		name     string
		document string
		path     string
	}{
		{"unreadable number followed by garbage", `1e400 x`, `$`},
		{"unreadable member followed by a second value", `{"a":1e400} {"b":1}`, `$.a`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := schemaguard.RefuseUnreadableNumbers([]byte(c.document))
			if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
				t.Fatalf("RefuseUnreadableNumbers(%q) = %v, want errors.Is ErrUnreadableNumber", c.document, err)
			}
			if !strings.Contains(err.Error(), c.path) {
				t.Errorf("error %q does not name path %q", err.Error(), c.path)
			}
		})
	}
}

func TestRefuseUnreadableNumbers_DoesNotModifyItsInput(t *testing.T) {
	cases := []struct {
		name     string
		document string
	}{
		{"readable", `{"a":[1, 2.5e10, -0]}`},
		{"unreadable", `{"a":[1, 1e400], "b": -1.8e308}`},
		{"malformed", `{"a": 1e400`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			input := []byte(c.document)
			want := bytes.Clone(input)
			_ = schemaguard.RefuseUnreadableNumbers(input)
			if !bytes.Equal(input, want) {
				t.Fatalf("input changed: got %q, want %q", input, want)
			}
		})
	}
}

func nestedObjects(depth int, key, innermost string) []byte {
	var b strings.Builder
	for range depth {
		b.WriteString(`{"` + key + `":`)
	}
	b.WriteString(innermost)
	b.WriteString(strings.Repeat("}", depth))
	return []byte(b.String())
}

func TestRefuseUnreadableNumbers_RendersMemberNamesInThePath(t *testing.T) {
	cases := []struct {
		name     string
		document string
		path     string
		notPath  string
	}{
		{"identifier-like name with a leading at sign", `{"@context":[1e400]}`, `$.@context[0]`, ""},
		{"name with a hyphen and a dollar sign", `{"a-b$":1e400}`, `$.a-b$`, ""},
		{"name with an underscore", `{"_a1":1e400}`, `$._a1`, ""},
		{"name containing a dot is quoted", `{"a.b":1e400}`, `$["a.b"]`, `$.a.b`},
		{"empty name is quoted", `{"":1e400}`, `$[""]`, ""},
		{"name starting with a digit is quoted", `{"1a":1e400}`, `$["1a"]`, `$.1a`},
		{"name containing a space is quoted", `{"a b":1e400}`, `$["a b"]`, `$.a b`},
		{"name containing a bracket is quoted", `{"a[0]":1e400}`, `$["a[0]"]`, `$.a[0]`},
		{"quoted name followed by an identifier-like name", `{"a.b":{"c":1e400}}`, `$["a.b"].c`, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := schemaguard.RefuseUnreadableNumbers([]byte(c.document))
			if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
				t.Fatalf("RefuseUnreadableNumbers(%q) = %v, want errors.Is ErrUnreadableNumber", c.document, err)
			}
			if !strings.Contains(err.Error(), c.path) {
				t.Errorf("error %q does not name path %q", err.Error(), c.path)
			}
			if c.notPath != "" && strings.Contains(err.Error(), c.notPath) {
				t.Errorf("error %q renders the name unquoted as %q", err.Error(), c.notPath)
			}
		})
	}
}

// Member names come from the document, so the rendered path must be safe to place in a single
// log line: no control characters, and a bounded length whatever the document holds.
func TestRefuseUnreadableNumbers_KeepsThePathPrintableAndBounded(t *testing.T) {
	t.Run("escaped control characters in a name are not emitted raw", func(t *testing.T) {
		for _, document := range []string{
			`{"x\n[INFO] fake":1e400}`,
			`{"x\r\t\u0000\u001b[31m\u007f\u0085":1e400}`,
		} {
			err := schemaguard.RefuseUnreadableNumbers([]byte(document))
			if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
				t.Fatalf("RefuseUnreadableNumbers(%q) = %v, want errors.Is ErrUnreadableNumber", document, err)
			}
			if strings.IndexByte(err.Error(), '\n') >= 0 {
				t.Errorf("error %q contains a newline", err.Error())
			}
			for _, r := range err.Error() {
				if unicode.IsControl(r) {
					t.Errorf("error %q contains control character %U", err.Error(), r)
				}
			}
		}
	})
	t.Run("a long member name is shortened", func(t *testing.T) {
		document := `{"` + strings.Repeat("a", 10_000) + `":1e400}`
		err := schemaguard.RefuseUnreadableNumbers([]byte(document))
		if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
			t.Fatalf("RefuseUnreadableNumbers = %v, want errors.Is ErrUnreadableNumber", err)
		}
		if n := len(err.Error()); n >= 512 {
			t.Errorf("error is %d bytes, want fewer than 512", n)
		}
	})
	t.Run("a long quoted member name is shortened", func(t *testing.T) {
		document := `{"` + strings.Repeat("a.", 5_000) + `":1e400}`
		err := schemaguard.RefuseUnreadableNumbers([]byte(document))
		if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
			t.Fatalf("RefuseUnreadableNumbers = %v, want errors.Is ErrUnreadableNumber", err)
		}
		if n := len(err.Error()); n >= 512 {
			t.Errorf("error is %d bytes, want fewer than 512", n)
		}
	})
	t.Run("a deep path is bounded", func(t *testing.T) {
		document := nestedObjects(9_999, strings.Repeat("k", 95), `1e400`)
		err := schemaguard.RefuseUnreadableNumbers(document)
		if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
			t.Fatalf("RefuseUnreadableNumbers = %v, want errors.Is ErrUnreadableNumber", err)
		}
		if n := len(err.Error()); n > 1024 {
			t.Errorf("error is %d bytes, want at most 1024", n)
		}
	})
}

// A name over 64 bytes is cut to its first 64 bytes, backed off to a rune boundary so the text
// stays valid UTF-8, and always bracket-quoted. The ellipsis sits after the closing quote, where
// no quoted name can put it, so a shortened name is told apart from a real name ending in "…".
func TestRefuseUnreadableNumbers_ShortensLongMemberNames(t *testing.T) {
	cases := []struct {
		name     string
		member   string
		path     string
		notPaths []string
	}{
		{
			"identifier-like name over 64 bytes is shortened and quoted",
			"b" + strings.Repeat("a", 9_999),
			`$["b` + strings.Repeat("a", 63) + `"…]`,
			[]string{`$.b`, `$["b` + strings.Repeat("a", 64)},
		},
		{
			"name of 65 bytes is shortened",
			strings.Repeat("a", 65),
			`$["` + strings.Repeat("a", 64) + `"…]`,
			[]string{`$.a`, strings.Repeat("a", 65)},
		},
		{
			"multi-byte name cut on a rune boundary that falls at 64 bytes",
			strings.Repeat("é", 100),
			`$["` + strings.Repeat("é", 32) + `"…]`,
			[]string{strings.Repeat("é", 33)},
		},
		{
			"multi-byte name cut back to the rune boundary before 64 bytes",
			"a" + strings.Repeat("é", 100),
			`$["a` + strings.Repeat("é", 31) + `"…]`,
			[]string{"a" + strings.Repeat("é", 32)},
		},
		{
			"name of 64 bytes ending in an ellipsis is quoted whole, not marked as shortened",
			strings.Repeat("a", 61) + "…",
			`$["` + strings.Repeat("a", 61) + `…"]`,
			[]string{`"…]`},
		},
		{
			"name of exactly 64 bytes is neither shortened nor quoted",
			strings.Repeat("a", 64),
			`$.` + strings.Repeat("a", 64),
			[]string{`…`, `$["`},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			document := `{"` + c.member + `":1e400}`
			err := schemaguard.RefuseUnreadableNumbers([]byte(document))
			if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
				t.Fatalf("RefuseUnreadableNumbers = %v, want errors.Is ErrUnreadableNumber", err)
			}
			if !utf8.ValidString(err.Error()) {
				t.Errorf("error %q is not valid UTF-8", err.Error())
			}
			if !strings.Contains(err.Error(), c.path) {
				t.Errorf("error %q does not name path %q", err.Error(), c.path)
			}
			for _, notPath := range c.notPaths {
				if strings.Contains(err.Error(), notPath) {
					t.Errorf("error %q contains %q", err.Error(), notPath)
				}
			}
		})
	}
}

func allocatedBy(f func()) uint64 {
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	f()
	runtime.ReadMemStats(&after)
	return after.TotalAlloc - before.TotalAlloc
}

// decodeLikeTheSchemaLibrary decodes a document the way the schema library does before
// validating, so its allocation is the reference cost the guard is compared against.
func decodeLikeTheSchemaLibrary(document []byte) error {
	d := json.NewDecoder(bytes.NewReader(document))
	d.UseNumber()
	var v any
	return d.Decode(&v)
}

// The guard runs in front of the schema library's own decode, so its allocation must stay linear
// and within a small factor of that decode rather than adding a cost of a different order.
func TestRefuseUnreadableNumbers_AllocatesNoMoreThanTheSchemaLibraryDecode(t *testing.T) {
	key := strings.Repeat("a", 95)
	ones := "[" + strings.TrimSuffix(strings.Repeat("1,", 200_000), ",") + "]"
	cases := []struct {
		name       string
		document   []byte
		unreadable bool
	}{
		{"deeply nested objects with long names", nestedObjects(9_999, key, `1`), false},
		{"deeply nested objects ending in an unreadable number", nestedObjects(9_999, key, `1e400`), true},
		{"deeply nested arrays", []byte(strings.Repeat("[", 9_999) + "1" + strings.Repeat("]", 9_999)), false},
		{"nested objects around a wide array", nestedObjects(2_000, key, ones), false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			decodeLikeTheSchemaLibrary(c.document)
			baseline := allocatedBy(func() { decodeLikeTheSchemaLibrary(c.document) })

			var err error
			_ = schemaguard.RefuseUnreadableNumbers(c.document)
			guard := allocatedBy(func() { err = schemaguard.RefuseUnreadableNumbers(c.document) })

			if c.unreadable {
				if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
					t.Fatalf("RefuseUnreadableNumbers = %v, want errors.Is ErrUnreadableNumber", err)
				}
			} else if err != nil {
				t.Fatalf("RefuseUnreadableNumbers = %v, want nil", err)
			}
			if limit := 2*baseline + 65_536; guard > limit {
				t.Errorf("guard allocated %d bytes, schema decode %d; want at most %d", guard, baseline, limit)
			}
		})
	}
}

// encoding/json refuses nesting deeper than this, in both of its implementations.
const decoderDepthLimit = 10_000

func nestedArrays(depth int, innermost string) []byte {
	return []byte(strings.Repeat("[", depth) + innermost + strings.Repeat("]", depth))
}

// depthLimitDocuments nest one level past the decoder's limit. Each must be refused by the
// schema library's decode, and each must get the same answer from the guard under both
// encoding/json implementations, including the ones hiding an unreadable number innermost.
func depthLimitDocuments() []struct {
	name     string
	document []byte
} {
	return []struct {
		name     string
		document []byte
	}{
		{"arrays one level past the limit", nestedArrays(decoderDepthLimit+1, `1`)},
		{"arrays one level past the limit around an unreadable number", nestedArrays(decoderDepthLimit+1, `1e400`)},
		{"objects one level past the limit", nestedObjects(decoderDepthLimit+1, "a", `1`)},
		{"objects one level past the limit around an unreadable number", nestedObjects(decoderDepthLimit+1, "a", `1e400`)},
		{"arrays far past the limit", nestedArrays(100_000, `1`)},
		{"arrays far past the limit around an unreadable number", nestedArrays(100_000, `1e400`)},
	}
}

// Returning nil beyond the limit is safe only because the schema library's own decode rejects
// these documents, so no unreadable number inside them can reach validation. If a toolchain
// raises the limit this precondition fails, and the guard's cut-off has to move with it.
func TestDecodeLikeTheSchemaLibrary_FailsBeyondTheDecoderDepthLimit(t *testing.T) {
	for _, c := range depthLimitDocuments() {
		t.Run(c.name, func(t *testing.T) {
			if err := decodeLikeTheSchemaLibrary(c.document); err == nil {
				t.Fatalf("schema library decode succeeded, want a nesting depth error")
			}
		})
	}
}

// The guard leaves documents the decoder cannot read to the schema library, as it does with any
// unparsable input, so its answer does not depend on how far one implementation walks first.
//
// Under encoding/json v2 the decoder's own token reader already fails past the limit, so this
// only exercises the guard's cut under encoding/json v1 (Go 1.26's default, or
// GOEXPERIMENT=nojsonv2 on later toolchains). Keep a v1 run in CI when the toolchain moves.
func TestRefuseUnreadableNumbers_ReturnsBeyondTheDecoderDepthLimit(t *testing.T) {
	for _, c := range depthLimitDocuments() {
		t.Run(c.name, func(t *testing.T) {
			if err := schemaguard.RefuseUnreadableNumbers(c.document); err != nil {
				t.Fatalf("RefuseUnreadableNumbers = %v, want nil", err)
			}
		})
	}
}

// The cut-off must not reach documents the schema library still decodes: at exactly the limit an
// unreadable number is still refused.
func TestRefuseUnreadableNumbers_RefusesAtTheDecoderDepthLimit(t *testing.T) {
	cases := []struct {
		name     string
		document []byte
	}{
		{"arrays at the limit", nestedArrays(decoderDepthLimit, `1e400`)},
		{"objects at the limit", nestedObjects(decoderDepthLimit, "a", `1e400`)},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if err := decodeLikeTheSchemaLibrary(c.document); err != nil {
				t.Fatalf("schema library decode = %v, want success at the depth limit", err)
			}
			err := schemaguard.RefuseUnreadableNumbers(c.document)
			if !errors.Is(err, schemaguard.ErrUnreadableNumber) {
				t.Fatalf("RefuseUnreadableNumbers = %v, want errors.Is ErrUnreadableNumber", err)
			}
		})
	}
}

// Past the limit the guard has no reason to track further levels, so a document of nothing but
// opening brackets must cost a bounded amount however long it is, not memory per level.
//
// Under encoding/json v2 the decoder's own token reader already fails past the limit, so this
// only exercises the guard's cut under encoding/json v1 (Go 1.26's default, or
// GOEXPERIMENT=nojsonv2 on later toolchains). Keep a v1 run in CI when the toolchain moves.
func TestRefuseUnreadableNumbers_BoundsAllocationBeyondTheDecoderDepthLimit(t *testing.T) {
	const absoluteLimit = 4 << 20
	measure := func(size int) uint64 {
		document := bytes.Repeat([]byte("["), size)
		if err := schemaguard.RefuseUnreadableNumbers(document); err != nil {
			t.Fatalf("RefuseUnreadableNumbers(%d opening brackets) = %v, want nil", size, err)
		}
		allocated := allocatedBy(func() { _ = schemaguard.RefuseUnreadableNumbers(document) })
		if allocated > absoluteLimit {
			t.Errorf("guard allocated %d bytes on %d opening brackets; want at most %d", allocated, size, absoluteLimit)
		}
		return allocated
	}
	small := measure(128 << 10)
	large := measure(512 << 10)
	if limit := small + 65_536; large > limit {
		t.Errorf("guard allocated %d bytes on 128 KiB and %d on 512 KiB; want at most %d on 512 KiB", small, large, limit)
	}
}

// A fixed allocation constant depends on which encoding/json implementation the toolchain ships,
// so linearity is checked by scaling instead: doubling the depth should roughly double the
// allocation (about 2x), whereas building a path string per level would quadruple it (about 4x).
// The additive slack keeps a guard that allocates almost nothing from failing on noise.
func TestRefuseUnreadableNumbers_AllocationGrowsLinearlyWithDepth(t *testing.T) {
	const depth = 2_000
	key := strings.Repeat("a", 95)
	shapes := []struct {
		name  string
		build func(depth int) []byte
	}{
		{"nested arrays", func(depth int) []byte {
			return []byte(strings.Repeat("[", depth) + "1" + strings.Repeat("]", depth))
		}},
		{"nested objects with long names", func(depth int) []byte {
			return nestedObjects(depth, key, `1`)
		}},
	}
	for _, shape := range shapes {
		t.Run(shape.name, func(t *testing.T) {
			measure := func(document []byte) uint64 {
				if err := schemaguard.RefuseUnreadableNumbers(document); err != nil {
					t.Fatalf("RefuseUnreadableNumbers = %v, want nil", err)
				}
				return allocatedBy(func() { _ = schemaguard.RefuseUnreadableNumbers(document) })
			}
			single := measure(shape.build(depth))
			double := measure(shape.build(2 * depth))
			if limit := 3*single + 65_536; double > limit {
				t.Errorf("allocated %d bytes at depth %d and %d at depth %d; want at most %d",
					single, depth, double, 2*depth, limit)
			}
		})
	}
}

var errSentinel = errors.New("sentinel from the validated function")

func TestContain_ReturnsWhatTheFunctionReturns(t *testing.T) {
	t.Run("nil stays nil", func(t *testing.T) {
		if err := schemaguard.Contain(func() error { return nil }); err != nil {
			t.Fatalf("Contain = %v, want nil", err)
		}
	})
	t.Run("returned error is passed through unchanged", func(t *testing.T) {
		err := schemaguard.Contain(func() error { return errSentinel })
		if err != errSentinel {
			t.Fatalf("Contain = %v, want the identical error value", err)
		}
		if errors.Is(err, schemaguard.ErrValidationAborted) {
			t.Errorf("a returned error must not be reported as an aborted validation")
		}
	})
	t.Run("wrapped error keeps its identity and chain", func(t *testing.T) {
		wrapped := fmt.Errorf("context: %w", errSentinel)
		err := schemaguard.Contain(func() error { return wrapped })
		if err != wrapped {
			t.Fatalf("Contain = %v, want the identical error value", err)
		}
		if !errors.Is(err, errSentinel) {
			t.Errorf("errors.Is(%v, errSentinel) = false", err)
		}
	})
}

func TestContain_ConvertsAPanicIntoAnError(t *testing.T) {
	cases := []struct {
		name string
		f    func() error
	}{
		{"string value", func() error { panic("secret-member-value-7731") }},
		{"error value", func() error { panic(fmt.Errorf("secret-member-value-7731")) }},
		{"nil value", func() error { panic(nil) }},
		{"nil map write", func() error {
			var m map[string]int
			m["k"] = 1
			return nil
		}},
		{"nil pointer dereference", func() error {
			var p *struct{ v int }
			return fmt.Errorf("%d", p.v)
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var err error
			func() {
				defer func() {
					if r := recover(); r != nil {
						t.Fatalf("Contain re-panicked with %v", r)
					}
				}()
				err = schemaguard.Contain(c.f)
			}()
			if err == nil {
				t.Fatal("Contain = nil, want an error")
			}
			if !errors.Is(err, schemaguard.ErrValidationAborted) {
				t.Fatalf("Contain = %v, want errors.Is ErrValidationAborted", err)
			}
		})
	}
}

// The panic value can carry document content, so it must not reach the caller's error text.
func TestContain_OmitsThePanicValueFromTheError(t *testing.T) {
	const marker = "secret-member-value-7731"
	cases := []struct {
		name string
		f    func() error
	}{
		{"string value", func() error { panic(marker) }},
		{"error value", func() error { panic(fmt.Errorf("%s", marker)) }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := schemaguard.Contain(c.f)
			if err == nil {
				t.Fatal("Contain = nil, want an error")
			}
			if strings.Contains(err.Error(), marker) {
				t.Errorf("error %q includes the panic value", err.Error())
			}
		})
	}
}

func TestSentinelsAreDistinct(t *testing.T) {
	if schemaguard.ErrUnreadableNumber == nil || schemaguard.ErrValidationAborted == nil {
		t.Fatal("both sentinels must be non-nil")
	}
	if errors.Is(schemaguard.ErrUnreadableNumber, schemaguard.ErrValidationAborted) {
		t.Error("ErrUnreadableNumber must not match ErrValidationAborted")
	}
	if errors.Is(schemaguard.ErrValidationAborted, schemaguard.ErrUnreadableNumber) {
		t.Error("ErrValidationAborted must not match ErrUnreadableNumber")
	}
}
