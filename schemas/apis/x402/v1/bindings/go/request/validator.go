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
		memberRules, schemaErr = validation.NewMemberRules(schemaJSON, map[string][]byte{extraReference: extraSchemaJSON})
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
// jsonmembers.ErrInvalidJSON)) and two root members whose names fold to one. Then, in every object
// the schema declares members for, it refuses a member spelled differently from a declared name it
// folds to: encoding/json matches member names case-insensitively, so such a member would escape
// the schema's rules for that name and still be decoded into it. In an open object it also refuses
// a member whose name folds to AdditionalProperties, a field of the generated type. Members the
// schema does not declare in an open object are not inspected, since they decode into maps that
// match names exactly.
//
// A number beyond the range of a float64 is refused anywhere in the document: no decoder of these
// documents can hold it.
//
// Format keywords follow gojsonschema: date-time is checked as time.RFC3339 and uri as an absolute
// URL that url.Parse accepts. A nil result does not guarantee that decoding succeeds: a number such
// as 20.0 satisfies an integer schema but not an int field.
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
