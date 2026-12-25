package paymentgateway

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// A re-sent create answers the batch's state now, so both create responses can carry every
// value the status endpoint can, and both say when they do.
func TestQuoteRequestCreateStatusMatchesStatusEndpoint(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Components struct {
			Schemas map[string]struct {
				Properties map[string]struct {
					Enum        []string `yaml:"enum"`
					Description string   `yaml:"description"`
				} `yaml:"properties"`
			} `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	statusOf := func(name string) ([]string, string) {
		schema, ok := doc.Components.Schemas[name]
		if !ok {
			t.Fatalf("no %s schema", name)
		}
		status, ok := schema.Properties["status"]
		if !ok {
			t.Fatalf("%s has no status property", name)
		}
		values := slices.Clone(status.Enum)
		slices.Sort(values)
		return values, strings.Join(strings.Fields(status.Description), " ")
	}

	want, _ := statusOf("QuoteRequestStatusResponse")
	if len(want) == 0 {
		t.Fatal("QuoteRequestStatusResponse.status has no enum")
	}
	for _, name := range []string{"QuoteRequestResponse", "QuoteRequestAccepted"} {
		got, desc := statusOf(name)
		if !slices.Equal(got, want) {
			t.Errorf("%s.status enum %v, want the status endpoint's %v", name, got, want)
		}
		if !strings.Contains(desc, "`idempotent_replay` `true`") || !strings.Contains(desc, "state now") {
			t.Errorf("%s.status does not say a replay answers the batch's state now: %q", name, desc)
		}
	}
}
