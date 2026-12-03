package request

import (
	_ "embed"
	"fmt"
	"sync"

	"github.com/atum-labs/protocol/schemas/apis/x402/v1/bindings/go/internal/validation"
	"github.com/xeipuuv/gojsonschema"
)

// Both schemas are embedded so the validator works when this module is resolved on its own, with no
// surrounding repository on disk.
//
//go:embed schema.json
var schemaJSON []byte

// extraReference is how the request schema refers to the extra.atum schema.
const extraReference = "../extra/schema.json"

// extraSchemaJSON is the schema the request's extra member refers to. Registered under its own $id
// before the request schema compiles, it is where the reference resolves; without it gojsonschema
// would open the referenced path relative to the working directory.
//
//go:embed extra.schema.json
var extraSchemaJSON []byte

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

func compileSchema() (*gojsonschema.Schema, error) {
	loader := gojsonschema.NewSchemaLoader()
	if err := loader.AddSchemas(gojsonschema.NewBytesLoader(extraSchemaJSON)); err != nil {
		return nil, fmt.Errorf("failed to load the extra.atum schema the request refers to: %w", err)
	}
	schema, err := loader.Compile(gojsonschema.NewBytesLoader(schemaJSON))
	if err != nil {
		return nil, fmt.Errorf("failed to load the atum-escrow request schema: %w", err)
	}
	return schema, nil
}

func getValidator() (*gojsonschema.Schema, error) {
	schemaOnce.Do(func() {
		schemaValidator, schemaErr = compileSchema()
		if schemaErr != nil {
			return
		}
		refs := map[string][]byte{extraReference: extraSchemaJSON}
		memberRules, schemaErr = validation.NewMemberRules(schemaJSON, refs)
		if schemaErr != nil {
			schemaErr = fmt.Errorf("failed to load the atum-escrow request schema: %w", schemaErr)
		}
	})
	return schemaValidator, schemaErr
}

// Validate checks raw JSON against the full atum-escrow request schema, including the extra.atum
// schema its extra member refers to, and returns nil only for a conforming document.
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
// A number no decoder of these documents can hold is refused anywhere in the document: one beyond
// the range of a float64, one with an exponent beyond 400, or one longer than 64 characters.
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
			err = validation.Refused(fmt.Errorf("atum-escrow request could not be validated: %v", recovered))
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
