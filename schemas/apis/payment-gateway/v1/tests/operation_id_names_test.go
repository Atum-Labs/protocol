package paymentgateway

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// The TypeScript client names its hand-written wrappers that check a gateway answer `...OnServer`
// (preparePaymentOnServer, prepareQuoteRequestOnServer). An operationId becomes a generated method
// that checks nothing, and cannot be renamed once released, so none takes that suffix.
func TestOperationIDs_LeaveOnServerToCheckedWrappers(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]struct {
			OperationID string `yaml:"operationId"`
		} `yaml:"paths"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	for path, ops := range doc.Paths {
		for method, op := range ops {
			if strings.HasSuffix(op.OperationID, "OnServer") {
				t.Errorf("%s %s: operationId %s ends in OnServer", strings.ToUpper(method), path, op.OperationID)
			}
		}
	}
}
