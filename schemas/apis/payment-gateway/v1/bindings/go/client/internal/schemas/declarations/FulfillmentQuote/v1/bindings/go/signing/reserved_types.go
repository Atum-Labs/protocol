package ldverification

import (
	"encoding/json"
	"regexp"
	"strings"
	"sync"

	lddataintegrity "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/common/ld-data-integrity/go"

	"github.com/piprate/json-gold/ld"
)

// Reserved credential types are matched on what a credential's types
// MEAN, not on how they are spelled. JSON-LD gives one type many spellings:
// the known-to-atum context maps `KnownToAtumVerifiableCredential` to
// `kta:KnownToAtumVerifiableCredential`, so the full IRI
// `https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential`,
// the compact `kta:` form, a context term aliasing that IRI and a context
// term aliasing `@type` itself all give a credential the same type to every
// JSON-LD reader. Every spelling of a reserved type is matched.
//
// The matcher reads the whole credential, expanded with JSON-LD exactly as it
// sits in the presentation (the presentation's @context, then the
// credential's own, with the per-call loader), and classifies it on the
// types expansion gives it, wherever they were written. A credential is
// RESERVED, and so walks every per-VC check, when any of these holds:
//
//   - its `type` is empty;
//   - one of its `type` strings is a reserved name, or ends in one after its
//     last '#', '/' or ':' (the lexical net: an unknown prefix such as
//     `kta:KnownToAtumVerifiableCredential` without the known-to-atum
//     context still counts);
//   - the credential can't be expanded, or expansion doesn't give back the
//     one credential node it must;
//   - the expanded credential has a different number of types than its
//     `type` member declares, so a member other than `type` adds a type;
//   - any node in it carries a type that is an IRI a reserved name stands
//     for, under Atum's bundled credential contexts or under a context the
//     caller supplies: the credential itself, or any node nested in it, its
//     subject and an issuer object included. JSON-LD merges every node that
//     shares an @id, so a nested node naming the credential's own id gives
//     the credential its types;
//   - any type in it isn't an absolute IRI: an undefined short name on the
//     credential itself, or on a node nested in it (its subject, its status,
//     its proof, anything else). json-gold and jsonld.js canonicalize such a
//     type differently.
//
// Everything else is passed through. Contexts are named by URL only: the
// canonicalization admission check refuses a presentation whose @context, or
// any credential's, is an inline object, before the matcher runs. Expansion
// never fetches a context. Mirror of the TypeScript verifier's reserved-type
// matching; both must classify every credential the same way.
type reservedTypeMatcher struct {
	names  map[string]bool
	iris   map[string]bool
	reader *credentialReader
}

// credentialReader expands a presentation's credentials with JSON-LD exactly
// as they are signed: nested under the presentation's verifiableCredential
// member, so the presentation's @context applies and then the credential's
// own, with the per-call loader.
type credentialReader struct {
	loader       *lddataintegrity.DocumentLoader
	vpContext    any
	hasVPContext bool
}

// newCredentialReader reads the presentation's @context from envelopeJSON.
func newCredentialReader(envelopeJSON []byte, loader *lddataintegrity.DocumentLoader) *credentialReader {
	r := &credentialReader{loader: loader}
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(envelopeJSON, &envelope); err == nil {
		if raw, ok := envelope["@context"]; ok {
			var ctx any
			if err := json.Unmarshal(raw, &ctx); err == nil {
				r.vpContext, r.hasVPContext = ctx, true
			}
		}
	}
	return r
}

// newReservedTypeMatcher returns nil when there is no reserved set, which
// checks every credential. reader expands each credential as the
// presentation carries it. suppliedContexts are the URLs of the caller's
// ExtraCredentialContexts: each reserved name is expanded under each of them
// too, so a reserved name only a supplied context defines is matched by its
// IRI as well.
func newReservedTypeMatcher(reserved []string, reader *credentialReader, suppliedContexts []string) *reservedTypeMatcher {
	if len(reserved) == 0 {
		return nil
	}
	m := &reservedTypeMatcher{
		names:  make(map[string]bool, len(reserved)),
		iris:   map[string]bool{},
		reader: reader,
	}
	for _, name := range reserved {
		m.names[name] = true
		for _, iri := range reservedTypeIRIs(name) {
			m.iris[iri] = true
		}
		for _, url := range suppliedContexts {
			for _, iri := range nameIRIs(name, []any{lddataintegrity.W3CVCV1ContextURL, url}, reader.loader) {
				m.iris[iri] = true
			}
		}
	}
	return m
}

// reserved reports whether a credential with these declared types and this
// wire JSON must walk every per-VC check.
func (m *reservedTypeMatcher) reserved(types []string, rawVC json.RawMessage) bool {
	if len(types) == 0 {
		return true
	}
	for _, t := range types {
		if m.lexical(t) {
			return true
		}
	}
	node, ok := m.reader.expandCredential(rawVC)
	if !ok {
		return true
	}
	// A malformed @type gives no types, which the count refuses.
	expanded, _ := expandedTypeStrings(node)
	if len(expanded) != len(types) {
		return true
	}
	return !typesAllowPassThrough(node, m.iris)
}

func (m *reservedTypeMatcher) lexical(t string) bool {
	return m.names[t] || m.names[typeLocalName(t)]
}

// expandCredential expands the whole credential with JSON-LD, nested under
// the presentation's verifiableCredential member exactly as it is signed, so
// the presentation's context applies and then the credential's own. ok is
// false when expansion fails or the result isn't the single nested node it
// must be.
func (r *credentialReader) expandCredential(rawVC json.RawMessage) (map[string]any, bool) {
	var vc any
	if err := json.Unmarshal(rawVC, &vc); err != nil {
		return nil, false
	}
	doc := map[string]any{"verifiableCredential": []any{vc}}
	if r.hasVPContext {
		doc["@context"] = r.vpContext
	}
	out, err := expandForTypes(doc, r.loader)
	if err != nil {
		return nil, false
	}
	return nestedCredentialNode(out)
}

// nestedCredentialNode digs the one credential node out of the expanded
// presentation: the top node's single property, holding one value that is
// either the node itself or a @graph holding it.
func nestedCredentialNode(out []any) (map[string]any, bool) {
	if len(out) != 1 {
		return nil, false
	}
	top, ok := out[0].(map[string]any)
	if !ok {
		return nil, false
	}
	var values []any
	found := 0
	for k, v := range top {
		if strings.HasPrefix(k, "@") {
			continue
		}
		found++
		values, ok = v.([]any)
		if !ok {
			return nil, false
		}
	}
	if found != 1 || len(values) != 1 {
		return nil, false
	}
	elem, ok := values[0].(map[string]any)
	if !ok {
		return nil, false
	}
	if graph, isGraph := elem["@graph"]; isGraph {
		nodes, ok := graph.([]any)
		if !ok || len(nodes) != 1 {
			return nil, false
		}
		elem, ok = nodes[0].(map[string]any)
		if !ok {
			return nil, false
		}
	}
	return elem, true
}

func expandedTypeStrings(node map[string]any) ([]string, bool) {
	raw, ok := node["@type"]
	if !ok {
		return nil, true
	}
	list, ok := raw.([]any)
	if !ok {
		return nil, false
	}
	types := make([]string, 0, len(list))
	for _, v := range list {
		s, ok := v.(string)
		if !ok {
			return nil, false
		}
		types = append(types, s)
	}
	return types, true
}

// typesAllowPassThrough reports whether every node object in v, at any depth
// and v itself included, carries only absolute-IRI types, none of them in
// reserved. A value object (a literal, with @value) is skipped: its datatype
// can only come from a term definition, which JSON-LD requires to name an
// absolute IRI or @json, since a document can't carry an @type member of its
// own past the admission check.
func typesAllowPassThrough(v any, reserved map[string]bool) bool {
	switch t := v.(type) {
	case []any:
		for _, e := range t {
			if !typesAllowPassThrough(e, reserved) {
				return false
			}
		}
	case map[string]any:
		if _, isValue := t["@value"]; isValue {
			return true
		}
		for k, e := range t {
			if k == "@type" {
				types, ok := expandedTypeStrings(map[string]any{"@type": e})
				if !ok {
					return false
				}
				for _, typ := range types {
					if !isAbsoluteIRI(typ) || reserved[typ] {
						return false
					}
				}
				continue
			}
			if !typesAllowPassThrough(e, reserved) {
				return false
			}
		}
	}
	return true
}

// holderIssuedIRIs are the IRIs a holder-issued credential's types may expand
// to: VerifiableCredential's and each holder-issued type's, under the bundled
// contexts.
func holderIssuedIRIs(names []string) map[string]bool {
	allowed := map[string]bool{}
	for _, name := range append([]string{"VerifiableCredential"}, names...) {
		for _, iri := range reservedTypeIRIs(name) {
			allowed[iri] = true
		}
	}
	return allowed
}

// holderIssuedTypesOnly reports whether JSON-LD gives a credential that takes
// the holder-issued carve-out no type but VerifiableCredential and the
// holder-issued types, which allowed holds: on the credential node, and on any
// node sharing its @id, which JSON-LD merges into the credential. No node in
// it may carry an IRI in reserved that allowed doesn't hold either. A
// credential it can't read reports false, so it is refused.
func (r *credentialReader) holderIssuedTypesOnly(rawVC json.RawMessage, allowed, reserved map[string]bool) bool {
	node, ok := r.expandCredential(rawVC)
	if !ok {
		return false
	}
	id, _ := node["@id"].(string)
	return typesConfined(node, true, id, allowed, reserved)
}

// typesConfined walks v for holderIssuedTypesOnly. own marks the credential
// node; a node whose @id is the credential's id counts as the credential too.
func typesConfined(v any, own bool, id string, allowed, reserved map[string]bool) bool {
	switch t := v.(type) {
	case []any:
		for _, e := range t {
			if !typesConfined(e, false, id, allowed, reserved) {
				return false
			}
		}
	case map[string]any:
		if _, isValue := t["@value"]; isValue {
			return true
		}
		if nodeID, ok := t["@id"].(string); ok && id != "" && nodeID == id {
			own = true
		}
		for k, e := range t {
			if k == "@type" {
				types, ok := expandedTypeStrings(map[string]any{"@type": e})
				if !ok {
					return false
				}
				for _, typ := range types {
					if (own && !allowed[typ]) || (reserved[typ] && !allowed[typ]) {
						return false
					}
				}
				continue
			}
			if !typesConfined(e, false, id, allowed, reserved) {
				return false
			}
		}
	}
	return true
}

func expandForTypes(doc map[string]any, loader *lddataintegrity.DocumentLoader) ([]any, error) {
	opts := ld.NewJsonLdOptions("")
	opts.DocumentLoader = loader
	opts.ProcessingMode = ld.JsonLd_1_1
	return ld.NewJsonLdProcessor().Expand(doc, opts)
}

// absoluteIRI matches an IRI with a scheme. A blank node identifier ("_:")
// is not one: a scheme starts with a letter.
var absoluteIRI = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.\-]*:`)

func isAbsoluteIRI(s string) bool {
	return absoluteIRI.MatchString(s)
}

// typeLocalName is what follows a type's last '#', '/' or ':'.
func typeLocalName(s string) string {
	if i := strings.LastIndexAny(s, "#/:"); i >= 0 {
		return s[i+1:]
	}
	return s
}

// reservedTypeContexts are the contexts a reserved name is expanded under
// to find the IRIs it stands for: the W3C credentials context alone, and
// with each of Atum's bundled credential contexts. Only the bundled loader
// is used, so a caller-supplied context can never change what a reserved
// name means. Mirror of the TypeScript RESERVED_TYPE_CONTEXTS.
var reservedTypeContexts = [][]any{
	{lddataintegrity.W3CVCV1ContextURL},
	{lddataintegrity.W3CVCV1ContextURL, lddataintegrity.KnownToAtumV1ContextURL},
	{lddataintegrity.W3CVCV1ContextURL, lddataintegrity.KnownToAtumV2ContextURL},
	{lddataintegrity.W3CVCV1ContextURL, lddataintegrity.KYCV1ContextURL},
	{lddataintegrity.W3CVCV1ContextURL, lddataintegrity.SenderComplianceV1ContextURL},
}

var reservedTypeIRICache sync.Map // reserved name -> []string

// reservedTypeIRIs returns the absolute IRIs a reserved name expands to
// under reservedTypeContexts, plus the name itself when it already is one.
// The bundled contexts never change, so the result is cached.
func reservedTypeIRIs(name string) []string {
	if cached, ok := reservedTypeIRICache.Load(name); ok {
		return cached.([]string)
	}
	seen := map[string]bool{}
	var iris []string
	add := func(iri string) {
		if isAbsoluteIRI(iri) && !seen[iri] {
			seen[iri] = true
			iris = append(iris, iri)
		}
	}
	add(name)
	for _, ctx := range reservedTypeContexts {
		for _, iri := range nameIRIs(name, ctx, fqLoader) {
			add(iri)
		}
	}
	reservedTypeIRICache.Store(name, iris)
	return iris
}

// nameIRIs returns the absolute IRIs a type name expands to under ctx, with
// loader; nothing when expansion fails.
func nameIRIs(name string, ctx []any, loader *lddataintegrity.DocumentLoader) []string {
	out, err := expandForTypes(map[string]any{"@context": ctx, "@type": []any{name}}, loader)
	if err != nil || len(out) != 1 {
		return nil
	}
	node, ok := out[0].(map[string]any)
	if !ok {
		return nil
	}
	types, ok := expandedTypeStrings(node)
	if !ok {
		return nil
	}
	var iris []string
	for _, t := range types {
		if isAbsoluteIRI(t) {
			iris = append(iris, t)
		}
	}
	return iris
}
