package paymentgateway

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// A quote names its settler with the object a payment uses, so integrators read one shape. It is
// optional: a settler may present nothing.
func TestQuoteSettlerIdentityDocs(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	type property struct {
		AllOf []struct {
			Ref string `yaml:"$ref"`
		} `yaml:"allOf"`
		Description string `yaml:"description"`
	}
	var doc struct {
		Components struct {
			Schemas map[string]struct {
				Required   []string            `yaml:"required"`
				Properties map[string]property `yaml:"properties"`
			} `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}

	for _, name := range []string{"Quote", "AwardedQuote"} {
		schema, ok := doc.Components.Schemas[name]
		if !ok {
			t.Fatalf("no %s schema", name)
		}
		field, ok := schema.Properties["settler_identity"]
		if !ok {
			t.Errorf("%s has no settler_identity property", name)
			continue
		}
		if len(field.AllOf) != 1 || field.AllOf[0].Ref != "#/components/schemas/SettlerIdentity" {
			t.Errorf("%s.settler_identity is not allOf [SettlerIdentity]: %+v", name, field)
		}
		if slices.Contains(schema.Required, "settler_identity") {
			t.Errorf("%s requires settler_identity, which a settler may not present", name)
		}
		if !strings.Contains(field.Description, "absent otherwise") {
			t.Errorf("%s.settler_identity does not say when it is absent: %q", name, field.Description)
		}
	}

	if _, ok := doc.Components.Schemas["QuoteRequestAccepted"].Properties["settler_identity"]; ok {
		t.Error("QuoteRequestAccepted carries no quotes and must not carry settler_identity")
	}
}
