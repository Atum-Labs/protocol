// Package eip712 implements the EthereumEip712Signature2021 proof as Atum profiles it.
//
// The suite is the W3C CCG draft "Ethereum EIP712 Signature 2021", pinned at commit
// 35c7c6574ce5f75f469f2c5f212f16121fcad530 of github.com/w3c-ccg/ethereum-eip712-signature-2021-spec.
// The proof signs the JSON document itself as EIP-712 typed data, so a wallet or a policy engine
// reads the document's real fields instead of an opaque digest. The normative profile, including
// the rules this package pins where the draft is silent, is
// schemas/declarations/common/ld-data-integrity/eip712-signature-2021.md.
//
// In short:
//
//   - the signed message is the document with `proof` set to the proof options: the proof minus
//     `proofValue` and minus `eip712`;
//   - the digest is keccak256(0x1901 || domainSeparator || hashStruct(primaryType, message)), what
//     eth_signTypedData_v4 signs. It is computed with go-ethereum's signer/core/apitypes;
//   - `proof.eip712` carries `{domain, types, primaryType}`. `types` is an embedded object, never a
//     URI, and never names EIP712Domain;
//   - a verifier never trusts the embedded types. EIP-712 encodes only the fields the types name,
//     so a narrowed type set leaves the fields it drops unsigned while the signature still
//     verifies. Verify rebuilds the types from the document with GenerateTypes, refuses any
//     difference, and hashes with the rebuilt set.
//
// This package is a sub-package so that only the modules that sign or verify this suite take on
// apitypes' dependencies.
package eip712

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"reflect"
	"regexp"
	"sort"
	"strings"

	lddataintegrity "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/common/ld-data-integrity/go"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/signer/core/apitypes"
)

// ProofType is the proof's `type`.
const ProofType = "EthereumEip712Signature2021"

// SuiteContextURL is the suite context a document signed with this proof names in its @context.
// The shared document loader resolves it from a vendored copy.
const SuiteContextURL = lddataintegrity.Eip712Signature2021V1CtxURL

// The session presentation, signed as this proof: the VerifiablePresentation a holder exchanges
// for a session token. Its domain is the "Atum Session" domain at version 2, with the same codeless
// sentinel verifying contract as the version 1 typed form and no chainId, so the digest is the same
// on every chain. The version differs from version 1, so a version 1 signature never verifies as
// this form.
const (
	SessionDomainName        = lddataintegrity.SessionPresentationDomainName
	SessionDomainVersion     = "2"
	SessionVerifyingContract = lddataintegrity.SessionPresentationVerifyingContract
	SessionPrimaryType       = "VerifiablePresentation"
	SessionProofPurpose      = "authentication"
)

// SessionDomain is the session presentation's EIP-712 domain.
var SessionDomain = Domain{Name: SessionDomainName, Version: SessionDomainVersion, VerifyingContract: SessionVerifyingContract}

// Domain is a chainless EIP-712 domain: name, version and verifying contract, nothing else.
type Domain struct {
	Name              string
	Version           string
	VerifyingContract string
}

// JSON returns the domain as `proof.eip712.domain` carries it.
func (d Domain) JSON() map[string]any {
	return map[string]any{"name": d.Name, "version": d.Version, "verifyingContract": d.VerifyingContract}
}

// Field is one member of a struct type.
type Field struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

// Types maps each struct type name to its fields, in order. It never holds EIP712Domain.
type Types map[string][]Field

var (
	// ErrMalformedProof: the proof is not an EthereumEip712Signature2021 proof of the pinned shape.
	// Every error below wraps it, and it wraps lddataintegrity.ErrMalformedProof.
	ErrMalformedProof = fmt.Errorf("%w: EthereumEip712Signature2021", lddataintegrity.ErrMalformedProof)
	// ErrDomain: proof.eip712.domain is not the domain the verifier pins.
	ErrDomain = fmt.Errorf("%w: eip712.domain is not the pinned domain", ErrMalformedProof)
	// ErrPrimaryType: proof.eip712.primaryType is not the primary type the verifier pins.
	ErrPrimaryType = fmt.Errorf("%w: eip712.primaryType is not the pinned primary type", ErrMalformedProof)
	// ErrTypesMismatch: proof.eip712.types differs from the types rebuilt from the document.
	ErrTypesMismatch = fmt.Errorf("%w: eip712.types differ from the types rebuilt from the document", ErrMalformedProof)
	// ErrUntypable: the document holds a value or a name the type generation refuses.
	ErrUntypable = fmt.Errorf("%w: the document cannot be typed", ErrMalformedProof)
	// ErrLimit: the document, or the proof's embedded types, is beyond the profile's resource limits
	// (MaxStructValues, MaxDepth, MaxFields). It wraps ErrUntypable.
	ErrLimit = fmt.Errorf("%w: beyond the profile's limits", ErrUntypable)
)

// The profile's resource limits. The cost of hashing a typed message grows with the number of
// struct values times the number of types, and with the fields the types declare, so each is
// bounded; a document beyond any of them is refused before it is hashed, by the signer and by the
// verifier alike. A session presentation with one Known-to-Atum credential has 5 struct values and
// 5 types, nested 3 deep, declaring 27 fields.
const (
	// MaxStructValues bounds the objects in a typed message, the primary struct and every element
	// of an array of objects included. Every struct type is generated from at least one of them, so
	// it bounds the types too, and the embedded types may hold no more entries.
	MaxStructValues = 64
	// MaxDepth bounds how deeply structs nest: the primary struct is at depth 1, and a struct-typed
	// field or an element of an array of structs is one level deeper than the struct holding it.
	MaxDepth = 8
	// MaxFields bounds the fields the types declare, all types together, generated or embedded.
	MaxFields = 256
)

var (
	// A field name is an identifier, led by "@" at most, for a JSON-LD keyword such as @context.
	// Anything else could put ",", "(" or " " into encodeType, or a quote into a policy selector.
	// ASCII names also make RFC 8785's UTF-16 code-unit order the byte order, so Go and TypeScript
	// sort fields the same way.
	fieldNameRE = regexp.MustCompile(`^@?[A-Za-z][A-Za-z0-9_]*$`)
	// A generated struct type name, which go-ethereum's reference-type pattern also accepts.
	typeNameRE   = regexp.MustCompile(`^[A-Z][A-Za-z0-9_]*$`)
	proofValueRE = regexp.MustCompile(`^0x[0-9a-f]{130}$`)
)

// GenerateTypes returns the EIP-712 types of doc as the struct primaryType, by the rules this
// profile pins:
//
//   - fields in RFC 8785 order (byte order, since names are ASCII);
//   - a string is `string`, a boolean `bool`, an array of strings `string[]`, an array of booleans
//     `bool[]`, and an object a struct named after its property, its first letter capitalised;
//   - an array of objects, which the draft's algorithm cannot type, is `<Name>[]`, `<Name>` the
//     property's capitalised name, and every element must generate exactly the same types;
//   - inside an element of an array of objects, a nested struct is named `<Parent><Property>`, so a
//     credential's proof (VerifiableCredentialProof) never collides with the presentation's
//     (Proof). Outside such arrays the names are the draft's;
//   - a type name generated twice, a number, null, an empty object, an empty array, a mixed array,
//     an array of arrays, and a field name outside `^@?[A-Za-z][A-Za-z0-9_]*$` are refused
//     (ErrUntypable);
//   - more than MaxStructValues struct values, structs nested deeper than MaxDepth, or types
//     declaring more than MaxFields fields are refused (ErrLimit).
//
// The limits are checked as each struct value is entered, before its members are read: a struct
// value past MaxStructValues or MaxDepth stops generation, and so does a struct whose fields take
// the fields declared so far past MaxFields. The first element of an array of objects declares its
// struct's fields; every later element must declare the same ones, so it is held to the first
// element's count and declares nothing new, though it still counts as a struct value. Nothing is
// hashed here.
func GenerateTypes(doc map[string]any, primaryType string) (Types, error) {
	g := generator{fieldLimit: MaxFields}
	return g.generateStruct(primaryType, doc, false, 1)
}

// generator counts what GenerateTypes has typed: the struct values, against MaxStructValues, and
// the fields declared, against fieldLimit. fieldLimit is MaxFields, except while a later element
// of an array of objects is typed (repeat set): the element may then declare no more fields than
// the first element did, since it must declare the same ones.
type generator struct {
	structValues int
	fields       int
	fieldLimit   int
	repeat       bool
}

// generateStruct types obj as the struct name, at the given depth. inArray is set inside an element
// of an array of objects: the struct's own struct-typed fields are then named after it.
func (g *generator) generateStruct(name string, obj map[string]any, inArray bool, depth int) (Types, error) {
	g.structValues++
	if g.structValues > MaxStructValues {
		return nil, fmt.Errorf("%w: more than %d struct values", ErrLimit, MaxStructValues)
	}
	if depth > MaxDepth {
		return nil, fmt.Errorf("%w: structs nested more than %d deep", ErrLimit, MaxDepth)
	}
	g.fields += len(obj)
	if g.fields > g.fieldLimit {
		if g.repeat {
			return nil, fmt.Errorf("%w: array of structs with differing shapes", ErrUntypable)
		}
		return nil, fmt.Errorf("%w: the types declare more than %d fields", ErrLimit, MaxFields)
	}
	if !typeNameRE.MatchString(name) || name == "EIP712Domain" {
		return nil, fmt.Errorf("%w: struct type name %q", ErrUntypable, name)
	}
	prefix := ""
	if inArray {
		prefix = name
	}
	keys := make([]string, 0, len(obj))
	for k := range obj {
		if !fieldNameRE.MatchString(k) {
			return nil, fmt.Errorf("%w: field name %q in %s", ErrUntypable, k, name)
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)

	out := Types{}
	fields := make([]Field, 0, len(keys))
	for _, k := range keys {
		typ, nested, err := g.fieldType(prefix, inArray, depth, k, obj[k])
		if err != nil {
			return nil, fmt.Errorf("%s.%s: %w", name, k, err)
		}
		if err := merge(out, nested); err != nil {
			return nil, err
		}
		fields = append(fields, Field{Name: k, Type: typ})
	}
	if err := merge(out, Types{name: fields}); err != nil {
		return nil, err
	}
	return out, nil
}

func (g *generator) fieldType(prefix string, inArray bool, depth int, key string, v any) (string, Types, error) {
	switch val := v.(type) {
	case string:
		return "string", nil, nil
	case bool:
		return "bool", nil, nil
	case map[string]any:
		if len(val) == 0 {
			return "", nil, fmt.Errorf("%w: empty object", ErrUntypable)
		}
		name := prefix + capitalize(key)
		nested, err := g.generateStruct(name, val, inArray, depth+1)
		return name, nested, err
	case []any:
		if len(val) == 0 {
			return "", nil, fmt.Errorf("%w: empty array", ErrUntypable)
		}
		switch val[0].(type) {
		case string, bool:
			elem := reflect.TypeOf(val[0])
			for _, e := range val {
				if reflect.TypeOf(e) != elem {
					return "", nil, fmt.Errorf("%w: mixed array", ErrUntypable)
				}
			}
			if elem.Kind() == reflect.Bool {
				return "bool[]", nil, nil
			}
			return "string[]", nil, nil
		case map[string]any:
			name := prefix + capitalize(key)
			var first Types
			start := g.fields
			firstFields := 0
			for i, e := range val {
				obj, ok := e.(map[string]any)
				if !ok {
					return "", nil, fmt.Errorf("%w: mixed array", ErrUntypable)
				}
				if len(obj) == 0 {
					return "", nil, fmt.Errorf("%w: empty object", ErrUntypable)
				}
				if i == 0 {
					got, err := g.generateStruct(name, obj, true, depth+1)
					if err != nil {
						return "", nil, err
					}
					first, firstFields = got, g.fields-start
					continue
				}
				// A later element declares nothing new: it is held to the first element's count, and
				// what it counts is set aside once it is typed.
				fields, limit, repeat := g.fields, g.fieldLimit, g.repeat
				g.fields, g.fieldLimit, g.repeat = 0, firstFields, true
				got, err := g.generateStruct(name, obj, true, depth+1)
				g.fields, g.fieldLimit, g.repeat = fields, limit, repeat
				if err != nil {
					return "", nil, err
				}
				if !reflect.DeepEqual(first, got) {
					return "", nil, fmt.Errorf("%w: array of structs with differing shapes", ErrUntypable)
				}
			}
			return name + "[]", first, nil
		default:
			return "", nil, fmt.Errorf("%w: array of %s", ErrUntypable, jsonKind(val[0]))
		}
	default:
		return "", nil, fmt.Errorf("%w: a %s value", ErrUntypable, jsonKind(v))
	}
}

func capitalize(key string) string {
	// fieldNameRE has already admitted key, so its first letter is ASCII; an "@" keyword is never
	// an object here (the struct name would fail typeNameRE).
	return strings.ToUpper(key[:1]) + key[1:]
}

func jsonKind(v any) string {
	switch v.(type) {
	case nil:
		return "null"
	case float64, json.Number:
		return "number"
	case []any:
		return "array"
	default:
		return fmt.Sprintf("%T", v)
	}
}

func merge(dst, src Types) error {
	for k, v := range src {
		if _, dup := dst[k]; dup {
			return fmt.Errorf("%w: type name %q generated twice", ErrUntypable, k)
		}
		dst[k] = v
	}
	return nil
}

// typedData assembles go-ethereum's TypedData: types plus the EIP712Domain type a chainless
// domain's three fields imply.
func typedData(d Domain, types Types, primaryType string, message map[string]any) apitypes.TypedData {
	td := apitypes.TypedData{
		Types: apitypes.Types{
			"EIP712Domain": {
				{Name: "name", Type: "string"},
				{Name: "version", Type: "string"},
				{Name: "verifyingContract", Type: "address"},
			},
		},
		PrimaryType: primaryType,
		Domain:      apitypes.TypedDataDomain{Name: d.Name, Version: d.Version, VerifyingContract: d.VerifyingContract},
		Message:     message,
	}
	for name, fields := range types {
		for _, f := range fields {
			td.Types[name] = append(td.Types[name], apitypes.Type{Name: f.Name, Type: f.Type})
		}
	}
	return td
}

// EncodeType returns encodeType(primaryType) under types: the primary struct's signature followed
// by every struct it references, sorted by name.
func EncodeType(types Types, primaryType string) string {
	td := typedData(Domain{}, types, primaryType, nil)
	return string(td.EncodeType(primaryType))
}

// DomainSeparator returns hashStruct(EIP712Domain, d).
func DomainSeparator(d Domain) ([]byte, error) {
	td := typedData(d, nil, "", nil)
	sep, err := td.HashStruct("EIP712Domain", td.Domain.Map())
	if err != nil {
		return nil, fmt.Errorf("%w: domain: %v", ErrMalformedProof, err)
	}
	return sep, nil
}

// HashStruct returns hashStruct(primaryType, message) under types.
func HashStruct(types Types, primaryType string, message map[string]any) ([]byte, error) {
	// The struct hash does not depend on the domain, but apitypes refuses to encode anything under
	// an empty one, so any non-empty domain does.
	td := typedData(SessionDomain, types, primaryType, message)
	h, err := td.HashStruct(primaryType, message)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrMalformedProof, err)
	}
	return h, nil
}

// Digest returns keccak256(0x1901 || domainSeparator || hashStruct(primaryType, message)): what
// eth_signTypedData_v4 signs for (d, types, message).
func Digest(d Domain, types Types, primaryType string, message map[string]any) ([]byte, error) {
	digest, _, err := apitypes.TypedDataAndHash(typedData(d, types, primaryType, message))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrMalformedProof, err)
	}
	return digest, nil
}

// ProofOptions returns the proof options of proof: a deep copy without `proofValue` and `eip712`.
func ProofOptions(proof map[string]any) (map[string]any, error) {
	options, err := cloneObject(proof)
	if err != nil {
		return nil, err
	}
	delete(options, "proofValue")
	delete(options, "eip712")
	return options, nil
}

// Message returns the signed message: a deep copy of document with `proof` set to a deep copy of
// proofOptions.
func Message(document, proofOptions map[string]any) (map[string]any, error) {
	msg, err := cloneObject(document)
	if err != nil {
		return nil, err
	}
	options, err := cloneObject(proofOptions)
	if err != nil {
		return nil, err
	}
	msg["proof"] = options
	return msg, nil
}

// TypesJSON returns types as `proof.eip712.types` carries them.
func TypesJSON(types Types) map[string]any {
	out := make(map[string]any, len(types))
	for name, fields := range types {
		list := make([]any, 0, len(fields))
		for _, f := range fields {
			list = append(list, map[string]any{"name": f.Name, "type": f.Type})
		}
		out[name] = list
	}
	return out
}

// ParseTypes reads `proof.eip712.types` strictly: an object whose every member is an array of
// exactly `{name, type}` strings. A URI, the draft's other spelling, is refused: types are never
// fetched. More than MaxStructValues entries, or more than MaxFields fields declared, is refused
// (ErrLimit) before any entry is read.
func ParseTypes(v any) (Types, error) {
	obj, ok := v.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("%w: proof.eip712.types must be an object, got a %s", ErrMalformedProof, jsonKind(v))
	}
	// Bounded before any entry is read: no document within the limits generates more.
	if len(obj) > MaxStructValues {
		return nil, fmt.Errorf("%w: proof.eip712.types holds %d entries, more than %d", ErrLimit, len(obj), MaxStructValues)
	}
	declared := 0
	for _, raw := range obj {
		if list, ok := raw.([]any); ok {
			declared += len(list)
		}
	}
	if declared > MaxFields {
		return nil, fmt.Errorf("%w: proof.eip712.types declares %d fields, more than %d", ErrLimit, declared, MaxFields)
	}
	out := make(Types, len(obj))
	for name, raw := range obj {
		list, ok := raw.([]any)
		if !ok {
			return nil, fmt.Errorf("%w: proof.eip712.types[%q] is not an array", ErrMalformedProof, name)
		}
		fields := make([]Field, 0, len(list))
		for _, item := range list {
			f, ok := item.(map[string]any)
			n, nok := f["name"].(string)
			ty, tok := f["type"].(string)
			if !ok || !nok || !tok || len(f) != 2 {
				return nil, fmt.Errorf("%w: proof.eip712.types[%q] has a member that is not {name, type}", ErrMalformedProof, name)
			}
			fields = append(fields, Field{Name: n, Type: ty})
		}
		out[name] = fields
	}
	return out, nil
}

// Sign signs document with proofOptions as an EthereumEip712Signature2021 proof under d and
// primaryType, and returns the signed document: a copy of document whose `proof` is proofOptions
// with `proofValue` and `eip712` added. proofOptions must not hold either of them. signDigest
// signs the 32-byte digest and returns the 65-byte r || s || v, v as 0 or 1 (it must not add 27);
// proofValue carries v as 27 or 28. A proof option Verify refuses (a jws, a canonicalizationHash,
// the older eip712Domain, any member outside the profile) is refused before signDigest is asked.
func Sign(document, proofOptions map[string]any, d Domain, primaryType string, signDigest func(digest []byte) ([]byte, error)) (map[string]any, error) {
	if _, ok := proofOptions["proofValue"]; ok {
		return nil, fmt.Errorf("%w: proof options must not carry proofValue", ErrMalformedProof)
	}
	if _, ok := proofOptions["eip712"]; ok {
		return nil, fmt.Errorf("%w: proof options must not carry eip712", ErrMalformedProof)
	}
	if proofOptions["type"] != ProofType {
		return nil, fmt.Errorf("%w: proof options type is %v, want %s", ErrMalformedProof, proofOptions["type"], ProofType)
	}
	// Only the members Verify accepts, so Sign never produces a proof its verifier refuses.
	for k := range proofOptions {
		if !proofMembers[k] {
			return nil, fmt.Errorf("%w: proof option %q is not part of this profile", ErrMalformedProof, k)
		}
	}
	msg, err := Message(document, proofOptions)
	if err != nil {
		return nil, err
	}
	types, err := GenerateTypes(msg, primaryType)
	if err != nil {
		return nil, err
	}
	digest, err := Digest(d, types, primaryType, msg)
	if err != nil {
		return nil, err
	}
	sig, err := signDigest(digest)
	if err != nil {
		return nil, fmt.Errorf("eip712: sign: %w", err)
	}
	if len(sig) != 65 {
		return nil, fmt.Errorf("eip712: signer returned a %d-byte signature, want 65 (r || s || v)", len(sig))
	}
	if sig[64] > 1 {
		return nil, fmt.Errorf("eip712: signer returned v = %d, want 0 or 1 (it must not add 27)", sig[64])
	}
	wire := common.CopyBytes(sig)
	wire[64] += 27
	proof := msg["proof"].(map[string]any)
	proof["proofValue"] = "0x" + hex.EncodeToString(wire)
	proof["eip712"] = map[string]any{
		"domain":      d.JSON(),
		"types":       TypesJSON(types),
		"primaryType": primaryType,
	}
	return msg, nil
}

// proofMembers are the members an EthereumEip712Signature2021 proof may carry in this profile.
// canonicalizationHash and the older eip712Domain are not among them.
var proofMembers = map[string]bool{
	"type": true, "created": true, "verificationMethod": true, "proofPurpose": true,
	"challenge": true, "domain": true, "proofValue": true, "eip712": true,
}

// Verified is what Verify establishes about a proof.
type Verified struct {
	// Signer is the address the signature recovers. Verify does not bind it to anyone: the caller
	// compares it with the holder or the verification method.
	Signer common.Address
	// Digest is the EIP-712 digest the signature is over, computed with the rebuilt types.
	Digest []byte
}

// Verify checks document's `proof` as an EthereumEip712Signature2021 proof under domain d and
// primaryType, and returns the signer. It refuses:
//
//   - a proof that is not an object, whose type is not ProofType, that carries a member outside
//     type, created, verificationMethod, proofPurpose, challenge, domain, proofValue and eip712
//     (a `jws`, a `canonicalizationHash`, the older `eip712Domain`), or that lacks proofValue or
//     eip712 (ErrMalformedProof);
//   - eip712 that is not exactly {domain, types, primaryType}, or types that are not an object of
//     {name, type} arrays (ErrMalformedProof);
//   - a primaryType other than primaryType (ErrPrimaryType), and a domain other than d, a chainId
//     or salt included (ErrDomain);
//   - embedded types that differ in any way from the types GenerateTypes rebuilds from the signed
//     message (ErrTypesMismatch), or a document it cannot type (ErrUntypable);
//   - embedded types, or a document, beyond the profile's resource limits (ErrLimit, which wraps
//     ErrUntypable), before anything is hashed;
//   - a proofValue that is not 0x and 130 lowercase hex digits, or whose v is not 27 or 28
//     (ErrMalformedProof);
//   - a signature that does not recover, a high-s one included (lddataintegrity.ErrSignatureRecovery).
//
// The digest is always computed with the rebuilt types, never the embedded ones.
func Verify(document map[string]any, d Domain, primaryType string) (Verified, error) {
	proof, ok := document["proof"].(map[string]any)
	if !ok {
		return Verified{}, fmt.Errorf("%w: proof must be an object", ErrMalformedProof)
	}
	if proof["type"] != ProofType {
		return Verified{}, fmt.Errorf("%w: proof.type is %v, want %s", ErrMalformedProof, proof["type"], ProofType)
	}
	for k := range proof {
		if !proofMembers[k] {
			return Verified{}, fmt.Errorf("%w: proof member %q is not part of this profile", ErrMalformedProof, k)
		}
	}
	meta, ok := proof["eip712"].(map[string]any)
	if !ok {
		return Verified{}, fmt.Errorf("%w: proof.eip712 is required and must be an object", ErrMalformedProof)
	}
	for k := range meta {
		if k != "domain" && k != "types" && k != "primaryType" {
			return Verified{}, fmt.Errorf("%w: proof.eip712 member %q; it must be exactly {domain, types, primaryType}", ErrMalformedProof, k)
		}
	}
	if len(meta) != 3 {
		return Verified{}, fmt.Errorf("%w: proof.eip712 must be exactly {domain, types, primaryType}", ErrMalformedProof)
	}
	if meta["primaryType"] != primaryType {
		return Verified{}, fmt.Errorf("%w: %v, want %s", ErrPrimaryType, meta["primaryType"], primaryType)
	}
	if !reflect.DeepEqual(meta["domain"], d.JSON()) {
		return Verified{}, fmt.Errorf("%w: %v", ErrDomain, meta["domain"])
	}
	embedded, err := ParseTypes(meta["types"])
	if err != nil {
		return Verified{}, err
	}
	pv, ok := proof["proofValue"].(string)
	if !ok || !proofValueRE.MatchString(pv) {
		return Verified{}, fmt.Errorf("%w: proofValue must be 0x and 130 lowercase hex digits", ErrMalformedProof)
	}
	sig, _ := hex.DecodeString(pv[2:])
	if sig[64] != 27 && sig[64] != 28 {
		return Verified{}, fmt.Errorf("%w: proofValue v = %d, want 27 or 28", ErrMalformedProof, sig[64])
	}

	options, err := ProofOptions(proof)
	if err != nil {
		return Verified{}, err
	}
	msg, err := Message(document, options)
	if err != nil {
		return Verified{}, err
	}
	rebuilt, err := GenerateTypes(msg, primaryType)
	if err != nil {
		return Verified{}, err
	}
	if !reflect.DeepEqual(embedded, rebuilt) {
		return Verified{}, ErrTypesMismatch
	}
	digest, err := Digest(d, rebuilt, primaryType, msg)
	if err != nil {
		return Verified{}, err
	}
	signer, err := lddataintegrity.RecoverSecp256k1Signer(digest, sig)
	if err != nil {
		return Verified{}, err
	}
	return Verified{Signer: signer, Digest: digest}, nil
}

// cloneObject deep-copies a JSON object through encoding/json, so the copy holds only the types
// json.Unmarshal produces and shares nothing with the original.
func cloneObject(v map[string]any) (map[string]any, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, fmt.Errorf("%w: not a JSON object: %v", ErrMalformedProof, err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("%w: not a JSON object: %v", ErrMalformedProof, err)
	}
	return out, nil
}
