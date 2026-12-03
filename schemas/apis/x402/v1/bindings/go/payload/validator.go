package payload

import (
	_ "embed"
	"fmt"
	"sync"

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

var (
	schemaValidator *gojsonschema.Schema
	memberRules     *validation.MemberRules
	schemaOnce      sync.Once
	schemaErr       error
)

func getValidator() (*gojsonschema.Schema, error) {
	schemaOnce.Do(func() {
		schemaValidator, schemaErr = gojsonschema.NewSchema(gojsonschema.NewBytesLoader(schemaJSON))
		if schemaErr != nil {
			schemaErr = fmt.Errorf("failed to load the payment payload schema: %w", schemaErr)
			return
		}
		// extensions carries other extensions' data, which a client echoes unchanged and this reader
		// never decodes into a field; only the extension this schema declares is read in full.
		memberRules, schemaErr = validation.NewMemberRules(schemaJSON, nil, "$.extensions")
		if schemaErr != nil {
			schemaErr = fmt.Errorf("failed to load the payment payload schema: %w", schemaErr)
		}
	})
	return schemaValidator, schemaErr
}

// Validate checks raw JSON against the full payment payload schema and returns nil only for a
// conforming document.
//
// Decoding into the generated types checks less than the schema does: a required member sent as
// JSON null decodes to its zero value without error, and const values are not compared. Call
// Validate on untrusted input before decoding it.
//
// Before the schema runs, Validate refuses input that is not exactly one JSON value (errors.Is(err,
// jsonmembers.ErrInvalidJSON)), and two members of one object whose names fold to one:
// encoding/json matches member names case-insensitively and keeps the last match, so such a
// document could pass the schema and decode to other values. The values of extensions this schema
// does not declare are data carried for others and are not scanned; the names of all extensions
// are. Then, in every object the schema declares members for, it refuses a member spelled
// differently from a declared name it folds to, which would escape the schema's rules for that name
// and still be decoded into it, and, in an open object, a member whose name folds to
// AdditionalProperties, a field of the generated type. The value of an "@context" member is not
// inspected, because JSON-LD contexts legitimately define terms that differ only in case.
//
// A number no decoder of these documents can hold is refused anywhere in the document: one beyond
// the range of a float64, one with an exponent beyond 400, or one longer than 64 characters.
//
// The payload schema types accepted.extra.atum only as an object; validate that member with
// extra.Validate.
//
// Format keywords follow gojsonschema's checkers, which differ from RFC 3339 at the edges:
// date-time also accepts a time or a date alone, and uri accepts an absolute URL that url.Parse
// accepts and that holds no backslash. A nil result does not guarantee that decoding succeeds: a
// number such as 20.0 satisfies an integer schema but not an int field, and the generated types
// keep only some members the schema leaves undeclared. Read those from the raw document when they
// matter.
//
// The whole document is decoded in memory; bound the size of untrusted input before calling. Every
// refusal caused by the document unwraps to ErrInvalidDocument. Safe for concurrent use; the schema
// is compiled once, on first call.
func Validate(jsonData []byte) (err error) {
	// A failure inside the schema library becomes a refusal, so validating untrusted input can never
	// take down the caller.
	defer func() {
		if recovered := recover(); recovered != nil {
			err = validation.Refused(fmt.Errorf("payment payload could not be validated: %v", recovered))
		}
	}()

	validator, err := getValidator()
	if err != nil {
		return err
	}
	if err := memberRules.Check(jsonData); err != nil {
		return err
	}

	result, err := validator.Validate(gojsonschema.NewBytesLoader(jsonData))
	if err != nil {
		return validation.Refused(fmt.Errorf("schema validation failed: %w", err))
	}
	if !result.Valid() {
		return validation.FormatErrors(result.Errors())
	}
	return nil
}
