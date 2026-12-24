package main

import (
	"errors"
	"net/http"
	"testing"
)

type noNetwork struct{}

func (noNetwork) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, errors.New("schema linting must not use the network")
}

func TestValidateJSONSchemaWorksOffline(t *testing.T) {
	original := http.DefaultTransport
	http.DefaultTransport = noNetwork{}
	t.Cleanup(func() { http.DefaultTransport = original })

	if err := validateJSONSchema([]byte(`{"type": "object", "required": ["id"]}`)); err != nil {
		t.Fatalf("valid schema: %v", err)
	}
	for name, schema := range map[string]string{
		"core":              `{"$id": 1}`,
		"applicator":        `{"properties": []}`,
		"validation":        `{"type": "not-a-type"}`,
		"meta-data":         `{"title": 1}`,
		"format-annotation": `{"format": 1}`,
		"content":           `{"contentEncoding": 1}`,
	} {
		t.Run(name, func(t *testing.T) {
			if err := validateJSONSchema([]byte(schema)); err == nil {
				t.Fatalf("validateJSONSchema(%s) = nil, want an error", schema)
			}
		})
	}
}
