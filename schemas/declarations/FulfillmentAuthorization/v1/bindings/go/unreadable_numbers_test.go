package fulfillmentauthorization_test

import (
	"os"
	"testing"

	fulfillmentauthorization "github.com/atum-labs/protocol/schemas/declarations/FulfillmentAuthorization/v1/bindings/go"
	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard/schemaguardtest"
)

// readSchema reads the schema from this module's own directory only: the module is also tested on
// its own, where files outside it do not exist.
func readSchema(t *testing.T) []byte {
	t.Helper()
	schema, err := os.ReadFile("schema.json")
	if err != nil {
		t.Fatalf("read schema.json: %v", err)
	}
	return schema
}

// Validate takes options; the suite checks it with none, the way a caller without a chain reader
// would call it.
func TestValidateRefusesUnreadableNumbers(t *testing.T) {
	validate := func(document []byte) error { return fulfillmentauthorization.Validate(document) }
	schemaguardtest.CheckValidator(t, readSchema(t), validate)
}
