package ldverification

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/piprate/json-gold/ld"
)

// ErrCredentialMemberUnsigned: a credential under a caller-supplied context has
// a member that canonicalization drops, so no signature covers it.
var ErrCredentialMemberUnsigned = errors.New("credential member not signed")

// The reasons CheckCredentialMembersSigned gives, in the order it checks them.
// The TypeScript twin uses the same texts.
const (
	memberProblemEmptyValue      = "a member is null or an empty list"
	memberProblemUndefinedMember = "a member no context defines"
	memberProblemRelativeIRI     = "an id or type that is not an absolute IRI"
)

// CheckCredentialMembersSigned refuses a credential whose @context names one of
// contexts (a caller-supplied context, URL → document) when canonicalization
// would drop one of its members, so that a signature over the credential does
// not cover it: a member no context defines or named like a keyword other than
// @context, a null or an empty list, or an id or type that is not an absolute
// IRI. The credential's proof member is not read. A
// credential that names no supplied context passes: Atum's bundled contexts
// are not checked here. Errors wrap ErrCredentialMemberUnsigned, or report a
// credential that cannot be read.
func CheckCredentialMembersSigned(rawVC json.RawMessage, contexts map[string]any) error {
	var vc map[string]any
	if err := json.Unmarshal(rawVC, &vc); err != nil || vc == nil {
		return errors.New("the credential is not a JSON object")
	}
	if !namesSuppliedContext(vc["@context"], contexts) {
		return nil
	}
	doc := make(map[string]any, len(vc))
	for k, v := range vc {
		if k != "proof" {
			doc[k] = v
		}
	}
	empty, keyword := scanMembers(doc)
	if empty {
		return memberUnsigned(memberProblemEmptyValue)
	}
	if keyword {
		return memberUnsigned(memberProblemUndefinedMember)
	}
	// A default vocabulary listed before the credential's own contexts gives a
	// member no context defines an IRI under undefinedVocab instead of dropping
	// it, while a context that sets its own vocabulary still takes precedence.
	doc["@context"] = append([]any{map[string]any{"@vocab": undefinedVocab}}, contextList(vc["@context"])...)
	opts := ld.NewJsonLdOptions("")
	opts.DocumentLoader = loaderWithExtraEnvelopeContexts(contexts)
	opts.ProcessingMode = ld.JsonLd_1_1
	expanded, err := ld.NewJsonLdProcessor().Expand(doc, opts)
	if err != nil {
		return fmt.Errorf("the credential cannot be expanded: %w", err)
	}
	if usesUndefinedVocab(expanded) {
		return memberUnsigned(memberProblemUndefinedMember)
	}
	if hasRelativeIRI(expanded) {
		return memberUnsigned(memberProblemRelativeIRI)
	}
	return nil
}

// undefinedVocab is under an Atum schemas host, which no supplied context may
// map a term into, so only the default vocabulary above produces it.
const undefinedVocab = "https://schemas.atum.xyz/ns/undefined#"

func contextList(ctx any) []any {
	if list, ok := ctx.([]any); ok {
		return list
	}
	return []any{ctx}
}

// usesUndefinedVocab reports a property or a type under undefinedVocab.
func usesUndefinedVocab(v any) bool {
	switch t := v.(type) {
	case map[string]any:
		for k, child := range t {
			if strings.HasPrefix(k, undefinedVocab) {
				return true
			}
			if k == "@type" && slices.ContainsFunc(stringList(child), func(s string) bool {
				return strings.HasPrefix(s, undefinedVocab)
			}) {
				return true
			}
			if usesUndefinedVocab(child) {
				return true
			}
		}
	case []any:
		return slices.ContainsFunc(t, usesUndefinedVocab)
	}
	return false
}

func stringList(v any) []string {
	switch t := v.(type) {
	case string:
		return []string{t}
	case []any:
		out := make([]string, 0, len(t))
		for _, e := range t {
			if s, ok := e.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

func memberUnsigned(problem string) error {
	return fmt.Errorf("%w: %s, which no signature covers", ErrCredentialMemberUnsigned, problem)
}

// namesSuppliedContext reports whether a credential's @context, a URL or a
// list of them, names a key of contexts.
func namesSuppliedContext(ctx any, contexts map[string]any) bool {
	var urls []any
	switch t := ctx.(type) {
	case string:
		urls = []any{t}
	case []any:
		urls = t
	}
	return slices.ContainsFunc(urls, func(u any) bool {
		s, ok := u.(string)
		_, supplied := contexts[s]
		return ok && supplied
	})
}

// scanMembers reports a null or an empty list anywhere outside an @context
// member, which JSON-LD expansion drops without a trace, and a member named
// like a keyword other than @context, which expansion drops or reads as
// structure.
func scanMembers(v any) (empty, keyword bool) {
	switch t := v.(type) {
	case nil:
		return true, false
	case map[string]any:
		for k, child := range t {
			if k == "@context" {
				continue
			}
			if strings.HasPrefix(k, "@") {
				keyword = true
			}
			e, kw := scanMembers(child)
			empty, keyword = empty || e, keyword || kw
		}
	case []any:
		if len(t) == 0 {
			empty = true
		}
		for _, e := range t {
			ce, kw := scanMembers(e)
			empty, keyword = empty || ce, keyword || kw
		}
	}
	return empty, keyword
}

// hasRelativeIRI reports an @id or @type in expanded JSON-LD that is not an
// absolute IRI. Expansion keeps it; canonicalization drops the statement.
func hasRelativeIRI(v any) bool {
	switch t := v.(type) {
	case map[string]any:
		for k, child := range t {
			if k == "@id" || k == "@type" {
				if !allAbsoluteIRIs(child) {
					return true
				}
				continue
			}
			if hasRelativeIRI(child) {
				return true
			}
		}
	case []any:
		return slices.ContainsFunc(t, hasRelativeIRI)
	}
	return false
}

func allAbsoluteIRIs(v any) bool {
	switch t := v.(type) {
	case string:
		return isAbsoluteIRI(t)
	case []any:
		for _, e := range t {
			s, ok := e.(string)
			if !ok || !isAbsoluteIRI(s) {
				return false
			}
		}
		return true
	}
	return false
}
