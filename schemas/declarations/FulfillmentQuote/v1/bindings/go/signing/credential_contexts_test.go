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

// TestCheckCredentialContexts_RefusesPropagate: a supplied context that sets
// @propagate is refused, false or true, at its top level or in a scoped
// context. With @propagate false, json-gold and jsonld.js read a credential's
// proof and subject under different contexts. The TS suite checks the same
// shapes.
func TestCheckCredentialContexts_RefusesPropagate(t *testing.T) {
	const url = "https://partner.example/credentials/v1"
	for _, c := range []struct {
		name string
		ctx  map[string]any
	}{
		{"@propagate false", map[string]any{"@propagate": false, "pt": url + "#", "riskScore": "pt:riskScore"}},
		{"@propagate true", map[string]any{"@propagate": true, "pt": url + "#", "riskScore": "pt:riskScore"}},
		{"@propagate false in a scoped context", map[string]any{"Card": map[string]any{
			"@id":      url + "#Card",
			"@context": map[string]any{"@propagate": false, "last4": url + "#last4"},
		}}},
	} {
		t.Run(c.name, func(t *testing.T) {
			err := CheckCredentialContexts(map[string]any{url: map[string]any{"@context": c.ctx}})
			want := `credential context refused: "` + url + `" must not set @propagate`
			if !errors.Is(err, ErrCredentialContextRefused) || err.Error() != want {
				t.Errorf("CheckCredentialContexts = %v, want %q", err, want)
			}
		})
	}
}
