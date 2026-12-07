package extra

import (
	_ "embed"

	"github.com/atum-labs/protocol/schemas/apis/x402/v1/bindings/go/internal/validation"
	"github.com/xeipuuv/gojsonschema"
)

// schemaJSON is embedded so the validator works when this module is resolved on its own, with no
// surrounding repository on disk.
//
//go:embed schema.json
var schemaJSON []byte

// ErrInvalidDocument is what every refusal caused by the document unwraps to: input that is not
// exactly one JSON value, a refused member name or number, a schema violation. A failure to load
// the embedded schema does not unwrap to it.
var ErrInvalidDocument = validation.ErrInvalidDocument

// ErrValidatorFault is what an error unwraps to when the validator could not judge the document:
// its embedded schema failed to load, or something failed inside it. It never unwraps to
// ErrInvalidDocument, so a caller can answer it as its own fault rather than the sender's.
var ErrValidatorFault = validation.ErrValidatorFault

// validator is what Validate delegates to.
var validator = validation.NewValidator("extra.atum", func() (*gojsonschema.Schema, error) {
	return gojsonschema.NewSchema(gojsonschema.NewBytesLoader(schemaJSON))
}, func() (*validation.MemberRules, error) {
	return validation.NewMemberRules(schemaJSON, nil)
})

func getValidator() (*gojsonschema.Schema, error) {
	return validator.Schema()
}

// Validate checks raw JSON against the full extra.atum schema and returns nil only for a conforming
// document.
//
// Decoding into the generated types checks less than the schema does: a required member sent as
// JSON null decodes to its zero value without error. Call Validate on untrusted input before
// decoding it.
//
// Before the schema runs, Validate refuses input that is not exactly one JSON value (errors.Is(err,
// jsonmembers.ErrInvalidJSON)), and two members of one object whose names fold to one:
// encoding/json matches member names case-insensitively and keeps the last match, so such a
// document could pass the schema and decode to other values. Then, in every object the schema
// declares members for, it refuses a member spelled differently from a declared name it folds to,
// which would escape the schema's rules for that name and still be decoded into it.
//
// A number beyond the range of a float64, or a non-zero one that rounds to zero, is refused, and so
// is one with an exponent beyond 400 or longer than 64 characters: a limit these validators set,
// not one of JSON.
//
// Format keywords follow gojsonschema's checkers, which differ from RFC 3339 at the edges:
// date-time also accepts a time or a date alone, and uri accepts an absolute URL that url.Parse
// accepts and that holds no backslash. A nil result does not guarantee that decoding succeeds: a
// number such as 20.0 satisfies an integer schema but not an int field, and the generated types
// keep only some members the schema leaves undeclared. Read those from the raw document when they
// matter.
//
// The whole document is decoded in memory; bound the size of untrusted input before calling. Every
// refusal caused by the document unwraps to ErrInvalidDocument; an error the validator causes (its
// schema failed to load, or something failed inside it) unwraps to ErrValidatorFault instead, and
// Validate never panics. Safe for concurrent use; the schema is compiled once, on first call.
func Validate(jsonData []byte) error {
	return validator.Validate(jsonData)
}
