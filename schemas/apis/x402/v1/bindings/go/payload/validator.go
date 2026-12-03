package payload

import (
	_ "embed"
	"fmt"
	"sync"

	"github.com/atum-labs/protocol/schemas/apis/x402/v1/bindings/go/internal/validation"
	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/jsonmembers"
	"github.com/xeipuuv/gojsonschema"
)

// schemaJSON is embedded so the validator works when this module is resolved on its own, with no
// surrounding repository on disk.
//
//go:embed schema.json
var schemaJSON []byte

var (
	schemaValidator *gojsonschema.Schema
	schemaOnce      sync.Once
	schemaErr       error
)

func getValidator() (*gojsonschema.Schema, error) {
	schemaOnce.Do(func() {
		schemaValidator, schemaErr = gojsonschema.NewSchema(gojsonschema.NewBytesLoader(schemaJSON))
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
// jsonmembers.ErrInvalidJSON)), and a document in which two members of one object differ only in
// letter case or repeat a name. encoding/json matches member names case-insensitively and keeps the
// last match, so such a document could pass the schema and decode to other values than the ones it
// checked. This applies inside objects the schema leaves open too. The value of an "@context"
// member is not inspected, because JSON-LD contexts legitimately define terms that differ only in
// case.
//
// The payload schema types accepted.extra.atum only as an object; validate that member with
// extra.Validate.
//
// The whole document is decoded in memory; bound the size of untrusted input before calling. Safe
// for concurrent use; the schema is compiled once, on first call.
func Validate(jsonData []byte) error {
	if path, err := jsonmembers.FirstAmbiguousMember(jsonData); err != nil {
		return fmt.Errorf("payment payload: %w", err)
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
