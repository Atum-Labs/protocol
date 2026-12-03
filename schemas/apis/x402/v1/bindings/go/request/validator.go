package request

import (
	_ "embed"
	"fmt"
	"sync"

	"github.com/atum-labs/protocol/schemas/apis/x402/v1/bindings/go/internal/validation"
	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/jsonmembers"
	"github.com/xeipuuv/gojsonschema"
)

// Both schemas are embedded so the validator works when this module is resolved on its own, with no
// surrounding repository on disk.
//
//go:embed schema.json
var schemaJSON []byte

// extraSchemaJSON is the schema the request's extra member refers to. Registered under its own $id
// before the request schema compiles, it is where the reference resolves; without it gojsonschema
// would open the referenced path relative to the working directory.
//
//go:embed extra.schema.json
var extraSchemaJSON []byte

var (
	schemaValidator *gojsonschema.Schema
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
// jsonmembers.ErrInvalidJSON)), and a document in which two members of one object differ only in
// letter case or repeat a name. encoding/json matches member names case-insensitively and keeps the
// last match, so such a document could pass the schema and decode to other values than the ones it
// checked. The value of an "@context" member is not inspected, because JSON-LD contexts
// legitimately define terms that differ only in case.
//
// The whole document is decoded in memory; bound the size of untrusted input before calling. Safe
// for concurrent use; the schema is compiled once, on first call.
func Validate(jsonData []byte) error {
	if path, err := jsonmembers.FirstAmbiguousMember(jsonData); err != nil {
		return fmt.Errorf("atum-escrow request: %w", err)
	} else if path != "" {
		return fmt.Errorf("ambiguous member %s: two members of one object fold to the same name", path)
	}

	validator, err := getValidator()
	if err != nil {
		return err
	}

	result, err := validator.Validate(gojsonschema.NewBytesLoader(jsonData))
	if err != nil {
		return fmt.Errorf("schema validation failed: %w", err)
	}
	if !result.Valid() {
		return validation.FormatErrors(result.Errors())
	}
	return nil
}
