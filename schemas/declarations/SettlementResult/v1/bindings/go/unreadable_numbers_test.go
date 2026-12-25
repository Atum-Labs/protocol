package settlementresult_test

import (
	"os"
	"testing"

	"github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go/schemaguard/schemaguardtest"
	settlementresult "github.com/atum-labs/protocol/schemas/declarations/SettlementResult/v1/bindings/go"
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

func TestValidateRefusesUnreadableNumbers(t *testing.T) {
	schemaguardtest.CheckValidator(t, readSchema(t), settlementresult.Validate)
}
