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
// context the loader already bundles. A nil or empty map passes. Errors wrap
// ErrCredentialContextRefused.
//
// Each document must be an object with an @context member: an object, a URL or
// a list of them. A context may set only @version, @protected, @language and
// @direction, never @propagate, and define terms. A term maps to an IRI outside the
// W3C credentials, security and RDF namespaces and outside Atum's schemas hosts,
// written in full or as a compact IRI whose prefix is a prefix term of the same
// context object (one mapped to an IRI ending in :, /, ?, #, [, ] or @, or
// defined with "@prefix": true), or aliases @id or @type. An expanded term definition may set only @id, @reverse,
// @type (an IRI or @id), @container (@set, @list or @language), a scoped
// @context checked the same way, @protected, @prefix, @language and
// @direction. Anything else is refused, so a supplied context adds a
// partner's terms and never renames a W3C or Atum term.
//
// The URL is read with string rules, not url.Parse, so the TypeScript twin
// reads it the same way; conformance/fixtures/credential-context-refusals.json
// and credential-context-document-refusals.json pin the verdicts.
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
	ctx, ok := m["@context"]
	if !ok {
		return "must be a parsed context document: an object with an @context member"
	}
	return contextValueProblem(ctx)
}

// reservedIRIPrefixes are the namespaces of the terms the verifiers read by
// name. Compared in ASCII lower case, so a spelling that would not even be the
// same IRI is refused too.
var reservedIRIPrefixes = []string{
	"https://www.w3.org/2018/credentials",
	"https://www.w3.org/ns/credentials",
	"https://w3id.org/security",
	"http://www.w3.org/1999/02/22-rdf-syntax-ns#",
}

func contextValueProblem(ctx any) string {
	entries, isList := ctx.([]any)
	if !isList {
		entries = []any{ctx}
	}
	for _, entry := range entries {
		switch v := entry.(type) {
		case string:
		case map[string]any:
			if why := contextObjectProblem(v); why != "" {
				return why
			}
		default:
			return "must have an @context that is an object, a URL or a list of them"
		}
	}
	return ""
}

func contextObjectProblem(ctx map[string]any) string {
	for _, key := range slices.Sorted(maps.Keys(ctx)) {
		if strings.HasPrefix(key, "@") {
			// @propagate is refused, whatever its value: a context that stops
			// propagating changes which contexts a credential's subject and proof
			// are read under, and json-gold and jsonld.js disagree on what it drops.
			switch key {
			case "@version", "@protected", "@language", "@direction":
			default:
				return fmt.Sprintf("must not set %s", key)
			}
			continue
		}
		if key == "" || strings.Contains(key, ":") {
			return fmt.Sprintf("must not define the term %q: a term name is not empty and has no colon", key)
		}
		if why := termProblem(key, ctx[key], ctx); why != "" {
			return why
		}
	}
	return ""
}

func termProblem(term string, def any, terms map[string]any) string {
	switch d := def.(type) {
	case string:
		return termIRIProblem(term, d, terms, true)
	case map[string]any:
		_, hasID := d["@id"]
		_, hasReverse := d["@reverse"]
		if !hasID && !hasReverse {
			return fmt.Sprintf("must map the term %q to an IRI with @id or @reverse", term)
		}
		for _, key := range slices.Sorted(maps.Keys(d)) {
			if why := termDefinitionMemberProblem(term, key, d[key], terms); why != "" {
				return why
			}
		}
		return ""
	default:
		return fmt.Sprintf("must map the term %q to an IRI or a term definition", term)
	}
}

func termDefinitionMemberProblem(term, key string, value any, terms map[string]any) string {
	switch key {
	case "@id", "@reverse":
		iri, ok := value.(string)
		if !ok {
			return fmt.Sprintf("must give the term %q a string %s", term, key)
		}
		return termIRIProblem(term, iri, terms, key == "@id")
	case "@type":
		coercion, ok := value.(string)
		if !ok || (strings.HasPrefix(coercion, "@") && coercion != "@id") {
			return fmt.Sprintf("must give the term %q an @type that is an IRI or @id", term)
		}
	case "@container":
		containers, isList := value.([]any)
		if !isList {
			containers = []any{value}
		}
		for _, c := range containers {
			if c != "@set" && c != "@list" && c != "@language" {
				return fmt.Sprintf("must give the term %q an @container of @set, @list or @language", term)
			}
		}
	case "@context":
		return contextValueProblem(value)
	case "@protected", "@prefix":
		if _, ok := value.(bool); !ok {
			return fmt.Sprintf("must give the term %q a boolean %s", term, key)
		}
	case "@language", "@direction":
		if _, ok := value.(string); !ok && value != nil {
			return fmt.Sprintf("must give the term %q a string %s", term, key)
		}
	default:
		return fmt.Sprintf("must not set %s on the term %q", key, term)
	}
	return ""
}

func termIRIProblem(term, value string, terms map[string]any, keywordAlias bool) string {
	if strings.HasPrefix(value, "@") {
		if keywordAlias && (value == "@id" || value == "@type") {
			return ""
		}
		return fmt.Sprintf("must not alias the term %q to %s: a term may alias only @id or @type", term, value)
	}
	iri, ok := expandContextIRI(value, terms, 0)
	if !ok {
		return fmt.Sprintf("must map the term %q to an absolute IRI or a compact IRI whose prefix is a prefix term of the same context object", term)
	}
	if reservedIRI(iri) {
		return fmt.Sprintf("must not map the term %q into a W3C, security, RDF or Atum namespace", term)
	}
	return ""
}

// expandContextIRI expands an IRI the way the context object's own terms
// define it: in full when the part after the first colon starts with //, else
// as a compact IRI whose prefix is a prefix term of the same object. A processor
// resolves any other prefix against whatever context is active when the term
// is used, which may be a later one, and reads a term without the JSON-LD 1.1
// prefix flag as an IRI scheme, so a term reference, a blank node, or any
// other prefix is not expanded.
func expandContextIRI(value string, terms map[string]any, depth int) (string, bool) {
	prefix, suffix, ok := strings.Cut(value, ":")
	if !ok || prefix == "" || prefix == "_" || depth > 8 {
		return "", false
	}
	if strings.HasPrefix(suffix, "//") {
		return value, true
	}
	def, ok := terms[prefix]
	if !ok {
		return "", false
	}
	base, simple := def.(string)
	flagged := false
	if object, isObject := def.(map[string]any); isObject {
		base, _ = object["@id"].(string)
		flagged = object["@prefix"] == true
	}
	if base == "" || strings.HasPrefix(base, "@") {
		return "", false
	}
	expanded, ok := expandContextIRI(base, terms, depth+1)
	if !ok {
		return "", false
	}
	if simple {
		flagged = strings.ContainsRune(":/?#[]@", rune(expanded[len(expanded)-1]))
	}
	if !flagged {
		return "", false
	}
	return expanded + suffix, true
}

// asciiLower lowers A-Z only, as the TypeScript twin does, so both read a
// non-ASCII IRI the same way.
func asciiLower(s string) string {
	return strings.Map(func(r rune) rune {
		if 'A' <= r && r <= 'Z' {
			return r + ('a' - 'A')
		}
		return r
	}, s)
}

func reservedIRI(iri string) bool {
	lower := asciiLower(iri)
	for _, prefix := range reservedIRIPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	for _, scheme := range []string{"https://", "http://"} {
		rest, ok := strings.CutPrefix(lower, scheme)
		if !ok {
			continue
		}
		host := rest
		if i := strings.IndexAny(rest, "/?#"); i >= 0 {
			host = rest[:i]
		}
		host, _, _ = strings.Cut(host, ":")
		host = strings.TrimRight(host, ".")
		for _, atum := range atumSchemasHosts {
			if host == atum || strings.HasSuffix(host, "."+atum) {
				return true
			}
		}
	}
	return false
}
