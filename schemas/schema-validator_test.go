package main

import (
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A TypeScript compiler config is JSONC, not JSON: tsc accepts comments in it, and the
// publishable SDKs under apis/*/v1/bindings/ rely on that to explain their configs. The
// walker must not reject it as invalid JSON.
func TestValidateJSONFileSkipsTSConfig(t *testing.T) {
	jsonc := "// why this config exists\n{\n  // and why this key\n  \"extends\": \"./tsconfig.json\"\n}\n"
	for _, name := range []string{"tsconfig.json", "tsconfig.test.json"} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), name)
			if err := os.WriteFile(path, []byte(jsonc), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := validateJSONFile(path); err != nil {
				t.Fatalf("validateJSONFile(%s) = %v, want nil", name, err)
			}
		})
	}
}

// The tsconfig exemption is by file name, so it must not leak to other JSON: a schema or
// fixture with a comment in it is still broken.
func TestValidateJSONFileStillRejectsCommentsElsewhere(t *testing.T) {
	for _, name := range []string{"schema.json", "tsconfig-shapes.schema.json", "not-a-tsconfig.json"} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), name)
			if err := os.WriteFile(path, []byte("// nope\n{}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := validateJSONFile(path); err == nil {
				t.Fatalf("validateJSONFile(%s) = nil, want an invalid-JSON error", name)
			}
		})
	}
}

// refuseNetwork makes every HTTP request in the test fail the way an overloaded server does.
func refuseNetwork(t *testing.T) {
	t.Helper()
	original := http.DefaultTransport
	http.DefaultTransport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		t.Errorf("unexpected request to %s", r.URL)
		return &http.Response{
			Status:     "403 Forbidden",
			StatusCode: http.StatusForbidden,
			Body:       io.NopCloser(strings.NewReader("")),
			Request:    r,
		}, nil
	})
	t.Cleanup(func() { http.DefaultTransport = original })
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Fetching the metaschema for every file made lint fail whenever json-schema.org refused a request.
func TestValidateJSONSchemaNeedsNoNetwork(t *testing.T) {
	refuseNetwork(t)
	schema := `{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}`
	if err := validateJSONSchema([]byte(schema)); err != nil {
		t.Fatalf("validateJSONSchema() = %v, want nil", err)
	}
}

// Each case breaks a keyword that a different vocabulary file constrains, so a file that is missing
// or not applied lets its case through.
func TestValidateJSONSchemaRefusesABadKeywordFromEachVocabulary(t *testing.T) {
	refuseNetwork(t)
	for vocabulary, schema := range map[string]string{
		"core":              `{"$comment":5}`,
		"applicator":        `{"properties":5}`,
		"validation":        `{"type":5}`,
		"meta-data":         `{"title":5}`,
		"format-annotation": `{"format":5}`,
		"content":           `{"contentEncoding":5}`,
	} {
		t.Run(vocabulary, func(t *testing.T) {
			if err := validateJSONSchema([]byte(schema)); err == nil {
				t.Fatalf("validateJSONSchema(%s) = nil, want an error", schema)
			}
		})
	}
}
