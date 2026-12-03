package ldverification

import (
	"encoding/json"
	"errors"
	"testing"
)

// TestCheckCredentialContexts_Documents: a supplied context must be the parsed
// document, an object with an @context member. The TS suite checks the same
// shapes.
func TestCheckCredentialContexts_Documents(t *testing.T) {
	const url = "https://partner.example/credentials/v1"
	for _, c := range []struct {
		name    string
		doc     any
		refused bool
	}{
		{"a parsed context document", map[string]any{"@context": map[string]any{"pt": url + "#"}}, false},
		{"an empty context", map[string]any{"@context": map[string]any{}}, false},
		{"no @context member", map[string]any{}, true},
		{"an array", []any{}, true},
		{"the URL instead of the document", url, true},
		{"nil", nil, true},
		{"a null context", map[string]any{"@context": nil}, false},
		// Go only: a document must be the decoded JSON object, as encoding/json gives it.
		{"a map of strings", map[string]string{"@context": "{}"}, true},
		{"raw JSON bytes", json.RawMessage(`{"@context":{}}`), true},
		{"a nil map", map[string]any(nil), true},
	} {
		t.Run(c.name, func(t *testing.T) {
			err := CheckCredentialContexts(map[string]any{url: c.doc})
			if c.refused != errors.Is(err, ErrCredentialContextRefused) || (!c.refused && err != nil) {
				t.Errorf("CheckCredentialContexts = %v, want refused %v", err, c.refused)
			}
		})
	}
	if err := CheckCredentialContexts(nil); err != nil {
		t.Errorf("CheckCredentialContexts(nil) = %v, want nil", err)
	}
}
