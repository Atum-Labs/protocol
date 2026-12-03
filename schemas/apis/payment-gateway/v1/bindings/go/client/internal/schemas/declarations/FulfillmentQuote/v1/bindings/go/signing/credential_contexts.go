package ldverification

import (
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
)

// ErrCredentialContextRefused: a caller-supplied credential context breaks
// the rule CheckCredentialContexts states.
var ErrCredentialContextRefused = errors.New("credential context refused")

// atumSchemasHosts serve Atum's own contexts; URLs under them, or under a
// subdomain, are reserved.
var atumSchemasHosts = []string{"schemas.atum.xyz", "schemas.atum.network"}

// CheckCredentialContexts checks the JSON-LD contexts a caller supplies for a
// credential that is not Atum's, context URL → parsed context document, before
// a signer or verifier overlays them on the no-network loader. Each URL must be
// printable ASCII starting with https://, with a host and no backslash, user
// part, fragment or percent-encoded host; the host must not be schemas.atum.xyz,
// schemas.atum.network or a subdomain of either; and the URL must not be a
// context the loader already bundles. Each document must be an object with an
// @context member. A nil or empty map passes. Errors wrap
// ErrCredentialContextRefused.
//
// The URL is read with string rules, not url.Parse, so the TypeScript twin
// reads it the same way; conformance/fixtures/credential-context-refusals.json
// pins the verdicts.
func CheckCredentialContexts(contexts map[string]any) error {
	for _, url := range slices.Sorted(maps.Keys(contexts)) {
		why := credentialContextURLProblem(url)
		if why == "" {
			why = credentialContextDocumentProblem(contexts[url])
		}
		if why != "" {
			return fmt.Errorf("%w: %q %s", ErrCredentialContextRefused, url, why)
		}
	}
	return nil
}

func credentialContextURLProblem(url string) string {
	for i := 0; i < len(url); i++ {
		if url[i] < 0x21 || url[i] > 0x7e {
			return "must be printable ASCII with no spaces"
		}
	}
	if strings.ContainsAny(url, `\@#`) {
		return "must not contain a backslash, a user part or a fragment"
	}
	rest, ok := strings.CutPrefix(url, "https://")
	if !ok {
		return "must be an https URL"
	}
	authority := rest
	if i := strings.IndexAny(rest, "/?"); i >= 0 {
		authority = rest[:i]
	}
	if strings.Contains(authority, "%") {
		return "must not percent-encode its host"
	}
	var host string
	if strings.HasPrefix(authority, "[") {
		if i := strings.Index(authority, "]"); i >= 0 {
			host = authority[:i+1]
		}
	} else {
		host, _, _ = strings.Cut(authority, ":")
	}
	host = strings.TrimRight(strings.ToLower(host), ".")
	if host == "" {
		return "must name a host"
	}
	for _, atum := range atumSchemasHosts {
		if host == atum || strings.HasSuffix(host, "."+atum) {
			return "is in Atum's own context namespace"
		}
	}
	if _, err := fqLoader.LoadDocument(url); err == nil {
		return "is a bundled context and can't be replaced"
	}
	return ""
}

func credentialContextDocumentProblem(doc any) string {
	m, ok := doc.(map[string]any)
	if !ok {
		return "must be a parsed context document: an object with an @context member"
	}
	if _, ok := m["@context"]; !ok {
		return "must be a parsed context document: an object with an @context member"
	}
	return ""
}
