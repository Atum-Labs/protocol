package lddataintegrity

// Spike: the session presentation signed as an EthereumEip712Signature2021 proof.
//
// Test-only prototype. Nothing here ships: it pins the shape, the type-generation rule and the
// cross-language vectors that the production verifier and signer will be written against. See
// docs/spikes/eip712-signature-2021.md for the spec pin and the findings.
//
// Shape (pinned against w3c-ccg/ethereum-eip712-signature-2021-spec@35c7c65):
//
//	proof = { type: "EthereumEip712Signature2021", created, verificationMethod, proofPurpose,
//	          challenge, domain, proofValue: 0x<r||s||v, v in {27,28}>,
//	          eip712: { domain, types, primaryType } }
//
// The signed message is the presentation itself, with proof set to the proof options: the proof
// minus proofValue and minus eip712. eip712.types never names EIP712Domain (as in every example
// of the spec); the domain type follows from the domain's fields.
//
// Types are rebuilt from the document by one deterministic generator and must equal the embedded
// types exactly. Embedded types are never trusted: EIP-712 encodes only the fields the types name,
// so a narrowed type set leaves the dropped fields unsigned.

import (
	"crypto/ecdsa"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/signer/core/apitypes"
)

const (
	eip712SpikeProofType      = "EthereumEip712Signature2021"
	eip712SpikeSuiteContext   = "https://w3id.org/security/suites/eip712sig-2021/v1"
	eip712SpikePrimaryType    = "VerifiablePresentation"
	eip712SpikeDomainVersion  = "2"
	eip712SpikeFQEnvelopeCtx  = "https://schemas.atum.network/declarations/FulfillmentQuoteEnvelope/v1/context.jsonld"
	eip712SpikeHolderKeyLabel = "EthereumEip712Signature2021 session spike: throwaway holder key, holds nothing"
	eip712SpikeIssuerKeyLabel = "EthereumEip712Signature2021 session spike: throwaway issuer key, holds nothing"
	eip712SpikeRegenEnv       = "REGEN_EIP712_SESSION_SPIKE"
)

var (
	errEIP712Shape         = errors.New("eip712 spike: malformed proof")
	errEIP712Domain        = errors.New("eip712 spike: domain is not the pinned session domain")
	errEIP712PrimaryType   = errors.New("eip712 spike: primaryType is not the session primary type")
	errEIP712TypesMismatch = errors.New("eip712 spike: embedded types differ from the types rebuilt from the document")
	errEIP712Untypable     = errors.New("eip712 spike: document has a value the type generator refuses")
	errEIP712Signer        = errors.New("eip712 spike: signer is not the verification method's account")

	// A field name is an identifier, optionally led by "@" for a JSON-LD keyword such as @context.
	// Anything else could smuggle "," "(" or " " into encodeType, or a quote into a policy selector.
	eip712FieldNameRE = regexp.MustCompile(`^@?[A-Za-z][A-Za-z0-9_]*$`)
	// A generated struct type name must also satisfy go-ethereum's reference-type pattern.
	eip712TypeNameRE  = regexp.MustCompile(`^[A-Z][A-Za-z0-9_]*$`)
	eip712ProofValRE  = regexp.MustCompile(`^0x[0-9a-f]{130}$`)
	eip712PkhMethodRE = regexp.MustCompile(`^did:pkh:eip155:[1-9][0-9]*:(0x[0-9a-fA-F]{40})#blockchainAccountId$`)
)

type eip712Field struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

type eip712Types map[string][]eip712Field

func eip712SpikeDomain() map[string]any {
	return map[string]any{
		"name":              SessionPresentationDomainName,
		"version":           eip712SpikeDomainVersion,
		"verifyingContract": SessionPresentationVerifyingContract,
	}
}

// generateEIP712Types is the pinned types generation: the spec's algorithm (properties in RFC 8785
// order; string -> string, bool -> bool, string array -> string[], object -> struct named after the
// CapitalCased property, a repeated type name refused), with one extension and some narrowings:
//
//   - an array of objects, which the spec's algorithm cannot type, becomes <Name>[] where <Name> is
//     the CapitalCased property, and every element must generate exactly the same struct types.
//     Inside such an element, a nested struct is named <ParentType><CapitalCasedProperty>, so a
//     credential's proof (VerifiableCredentialProof) never collides with the presentation's Proof.
//     Outside arrays of objects the names are the spec's, so the spec's own examples still hold;
//   - numbers and null are refused (a session presentation carries neither), as are empty and
//     mixed arrays and arrays of arrays;
//   - field names must match eip712FieldNameRE. Restricting them to ASCII also makes RFC 8785's
//     UTF-16 code-unit order equal to byte order, so both languages sort identically.
func generateEIP712Types(doc map[string]any, primaryType string) (eip712Types, error) {
	return eip712Struct(primaryType, doc, false)
}

// eip712Struct generates the types of obj as struct name. prefixChildren is set inside an array
// element: the struct's own struct-typed fields are then named after it.
func eip712Struct(name string, obj map[string]any, prefixChildren bool) (eip712Types, error) {
	if !eip712TypeNameRE.MatchString(name) || name == "EIP712Domain" {
		return nil, fmt.Errorf("%w: struct type name %q", errEIP712Untypable, name)
	}
	prefix := ""
	if prefixChildren {
		prefix = name
	}
	keys := make([]string, 0, len(obj))
	for k := range obj {
		if !eip712FieldNameRE.MatchString(k) {
			return nil, fmt.Errorf("%w: field name %q in %s", errEIP712Untypable, k, name)
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)

	out := eip712Types{}
	fields := make([]eip712Field, 0, len(keys))
	for _, k := range keys {
		typ, nested, err := eip712FieldType(prefix, prefixChildren, k, obj[k])
		if err != nil {
			return nil, fmt.Errorf("%s.%s: %w", name, k, err)
		}
		if err := eip712Merge(out, nested); err != nil {
			return nil, err
		}
		fields = append(fields, eip712Field{Name: k, Type: typ})
	}
	if err := eip712Merge(out, eip712Types{name: fields}); err != nil {
		return nil, err
	}
	return out, nil
}

func eip712FieldType(prefix string, inArray bool, key string, v any) (string, eip712Types, error) {
	switch val := v.(type) {
	case string:
		return "string", nil, nil
	case bool:
		return "bool", nil, nil
	case map[string]any:
		name := prefix + strings.ToUpper(key[:1]) + key[1:]
		nested, err := eip712Struct(name, val, inArray)
		return name, nested, err
	case []any:
		if len(val) == 0 {
			return "", nil, fmt.Errorf("%w: empty array", errEIP712Untypable)
		}
		switch val[0].(type) {
		case string, bool:
			elem, _, _ := eip712FieldType(prefix, inArray, key, val[0])
			for _, e := range val {
				if t, _, err := eip712FieldType(prefix, inArray, key, e); err != nil || t != elem {
					return "", nil, fmt.Errorf("%w: mixed array", errEIP712Untypable)
				}
			}
			return elem + "[]", nil, nil
		case map[string]any:
			name := prefix + strings.ToUpper(key[:1]) + key[1:]
			var first eip712Types
			for i, e := range val {
				obj, ok := e.(map[string]any)
				if !ok {
					return "", nil, fmt.Errorf("%w: mixed array", errEIP712Untypable)
				}
				got, err := eip712Struct(name, obj, true)
				if err != nil {
					return "", nil, err
				}
				if i == 0 {
					first = got
				} else if !reflect.DeepEqual(first, got) {
					return "", nil, fmt.Errorf("%w: array of structs with differing shapes", errEIP712Untypable)
				}
			}
			return name + "[]", first, nil
		default:
			return "", nil, fmt.Errorf("%w: array of %T", errEIP712Untypable, val[0])
		}
	default:
		return "", nil, fmt.Errorf("%w: value of type %T", errEIP712Untypable, v)
	}
}

// eip712Prune drops the types primary no longer reaches, as a narrowing signer would (ethers
// refuses a type set with an unused type).
func eip712Prune(types eip712Types, primary string) {
	seen := map[string]bool{}
	var walk func(string)
	walk = func(name string) {
		if seen[name] {
			return
		}
		seen[name] = true
		for _, f := range types[name] {
			if _, ok := types[strings.TrimSuffix(f.Type, "[]")]; ok {
				walk(strings.TrimSuffix(f.Type, "[]"))
			}
		}
	}
	walk(primary)
	for name := range types {
		if !seen[name] {
			delete(types, name)
		}
	}
}

func eip712Merge(dst, src eip712Types) error {
	for k, v := range src {
		if _, dup := dst[k]; dup {
			return fmt.Errorf("%w: type name %q generated twice", errEIP712Untypable, k)
		}
		dst[k] = v
	}
	return nil
}

// eip712TypedData assembles go-ethereum's TypedData: the generated types plus the EIP712Domain
// type the domain's three fields imply.
func eip712TypedData(types eip712Types, message map[string]any) apitypes.TypedData {
	td := apitypes.TypedData{
		Types: apitypes.Types{
			"EIP712Domain": {
				{Name: "name", Type: "string"},
				{Name: "version", Type: "string"},
				{Name: "verifyingContract", Type: "address"},
			},
		},
		PrimaryType: eip712SpikePrimaryType,
		Domain: apitypes.TypedDataDomain{
			Name:              SessionPresentationDomainName,
			Version:           eip712SpikeDomainVersion,
			VerifyingContract: SessionPresentationVerifyingContract,
		},
		Message: message,
	}
	for name, fields := range types {
		for _, f := range fields {
			td.Types[name] = append(td.Types[name], apitypes.Type{Name: f.Name, Type: f.Type})
		}
	}
	return td
}

func eip712Digest(types eip712Types, message map[string]any) ([]byte, error) {
	digest, _, err := apitypes.TypedDataAndHash(eip712TypedData(types, message))
	return digest, err
}

// eip712Message is the signed message: the presentation with proof set to the proof options.
func eip712Message(vp map[string]any, proofOptions map[string]any) map[string]any {
	msg := eip712Clone(vp).(map[string]any)
	msg["proof"] = eip712Clone(proofOptions)
	return msg
}

func eip712SignPresentation(t *testing.T, vp, proofOptions map[string]any, priv *ecdsa.PrivateKey) (map[string]any, eip712Types, []byte) {
	t.Helper()
	msg := eip712Message(vp, proofOptions)
	types, err := generateEIP712Types(msg, eip712SpikePrimaryType)
	if err != nil {
		t.Fatalf("generate types: %v", err)
	}
	digest, err := eip712Digest(types, msg)
	if err != nil {
		t.Fatalf("digest: %v", err)
	}
	sig, err := crypto.Sign(digest, priv)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	sig[64] += 27
	proof := eip712Clone(proofOptions).(map[string]any)
	proof["proofValue"] = "0x" + hex.EncodeToString(sig)
	proof["eip712"] = map[string]any{
		"domain":      eip712SpikeDomain(),
		"types":       eip712TypesJSON(types),
		"primaryType": eip712SpikePrimaryType,
	}
	signed := eip712Clone(vp).(map[string]any)
	signed["proof"] = proof
	return signed, types, digest
}

// verifyEIP712SessionPresentation is the strict verifier: pinned shape, pinned domain and primary
// type, types rebuilt from the document and required to match, signer = verification method.
func verifyEIP712SessionPresentation(vp map[string]any) (common.Address, error) {
	proof, ok := vp["proof"].(map[string]any)
	if !ok {
		return common.Address{}, fmt.Errorf("%w: no proof object", errEIP712Shape)
	}
	if proof["type"] != eip712SpikeProofType {
		return common.Address{}, fmt.Errorf("%w: proof.type %v", errEIP712Shape, proof["type"])
	}
	allowed := map[string]bool{"type": true, "created": true, "verificationMethod": true, "proofPurpose": true,
		"challenge": true, "domain": true, "proofValue": true, "eip712": true}
	for k := range proof {
		if !allowed[k] {
			return common.Address{}, fmt.Errorf("%w: unexpected proof member %q", errEIP712Shape, k)
		}
	}
	meta, ok := proof["eip712"].(map[string]any)
	if !ok || len(meta) != 3 {
		return common.Address{}, fmt.Errorf("%w: proof.eip712 must be {domain, types, primaryType}", errEIP712Shape)
	}
	if meta["primaryType"] != eip712SpikePrimaryType {
		return common.Address{}, fmt.Errorf("%w: %v", errEIP712PrimaryType, meta["primaryType"])
	}
	if !reflect.DeepEqual(meta["domain"], eip712SpikeDomain()) {
		return common.Address{}, fmt.Errorf("%w: %v", errEIP712Domain, meta["domain"])
	}
	embedded, err := eip712TypesFromJSON(meta["types"])
	if err != nil {
		return common.Address{}, err
	}

	options := eip712Clone(proof).(map[string]any)
	delete(options, "proofValue")
	delete(options, "eip712")
	msg := eip712Message(vp, options)
	rebuilt, err := generateEIP712Types(msg, eip712SpikePrimaryType)
	if err != nil {
		return common.Address{}, err
	}
	if !reflect.DeepEqual(embedded, rebuilt) {
		return common.Address{}, errEIP712TypesMismatch
	}
	digest, err := eip712Digest(rebuilt, msg)
	if err != nil {
		return common.Address{}, fmt.Errorf("%w: %v", errEIP712Shape, err)
	}

	pv, _ := proof["proofValue"].(string)
	if !eip712ProofValRE.MatchString(pv) {
		return common.Address{}, fmt.Errorf("%w: proofValue must be 0x + 65 lowercase hex bytes", errEIP712Shape)
	}
	sig, _ := hex.DecodeString(pv[2:])
	if sig[64] != 27 && sig[64] != 28 {
		return common.Address{}, fmt.Errorf("%w: proofValue v = %d, want 27 or 28", errEIP712Shape, sig[64])
	}
	signer, err := RecoverSecp256k1Signer(digest, sig)
	if err != nil {
		return common.Address{}, err
	}
	vm, _ := proof["verificationMethod"].(string)
	m := eip712PkhMethodRE.FindStringSubmatch(vm)
	if m == nil || common.HexToAddress(m[1]) != signer {
		return common.Address{}, fmt.Errorf("%w: recovered %s, verificationMethod %q", errEIP712Signer, signer.Hex(), vm)
	}
	if holder, _ := vp["holder"].(string); !strings.HasPrefix(vm, holder+"#") {
		return common.Address{}, fmt.Errorf("%w: verificationMethod %q is not the holder %q", errEIP712Signer, vm, holder)
	}
	return signer, nil
}

func eip712TypesJSON(types eip712Types) map[string]any {
	out := map[string]any{}
	for name, fields := range types {
		list := make([]any, 0, len(fields))
		for _, f := range fields {
			list = append(list, map[string]any{"name": f.Name, "type": f.Type})
		}
		out[name] = list
	}
	return out
}

// eip712TypesFromJSON reads embedded types strictly: an object of arrays of {name, type}. A URI
// (the spec's other spelling) is refused: types are never fetched.
func eip712TypesFromJSON(v any) (eip712Types, error) {
	obj, ok := v.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("%w: proof.eip712.types must be an object, got %T", errEIP712Shape, v)
	}
	out := eip712Types{}
	for name, raw := range obj {
		list, ok := raw.([]any)
		if !ok {
			return nil, fmt.Errorf("%w: types[%q] is not an array", errEIP712Shape, name)
		}
		fields := make([]eip712Field, 0, len(list))
		for _, item := range list {
			f, ok := item.(map[string]any)
			n, nok := f["name"].(string)
			ty, tok := f["type"].(string)
			if !ok || !nok || !tok || len(f) != 2 {
				return nil, fmt.Errorf("%w: types[%q] has a member that is not {name, type}", errEIP712Shape, name)
			}
			fields = append(fields, eip712Field{Name: n, Type: ty})
		}
		out[name] = fields
	}
	return out, nil
}

func eip712Clone(v any) any {
	raw, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	var out any
	if err := json.Unmarshal(raw, &out); err != nil {
		panic(err)
	}
	return out
}

func eip712SpikeKey(t *testing.T, label string) *ecdsa.PrivateKey {
	t.Helper()
	priv, err := crypto.ToECDSA(crypto.Keccak256([]byte(label)))
	if err != nil {
		t.Fatalf("derive throwaway key: %v", err)
	}
	return priv
}

// ── vectors ──────────────────────────────────────────────────────────────────

type eip712SpikeVectors struct {
	Description  string         `json:"description"`
	Spec         map[string]any `json:"spec"`
	Regenerate   string         `json:"regenerate"`
	Keys         map[string]any `json:"keys"`
	Domain       map[string]any `json:"domain"`
	PrimaryType  string         `json:"primaryType"`
	Presentation map[string]any `json:"presentation"`
	ProofOptions map[string]any `json:"proofOptions"`
	Expected     struct {
		Types                   map[string]any `json:"types"`
		EncodeType              string         `json:"encodeType"`
		DomainSeparator         string         `json:"domainSeparator"`
		StructHash              string         `json:"structHash"`
		Digest                  string         `json:"digest"`
		ProofValue              string         `json:"proofValue"`
		SignedPresentation      map[string]any `json:"signedPresentation"`
		SignedPresentationBytes int            `json:"signedPresentationBytes"`
	} `json:"expected"`
	Refusals []eip712SpikeRefusal `json:"refusals"`
}

type eip712SpikeRefusal struct {
	Name               string         `json:"name"`
	NarrowedDigest     string         `json:"narrowedDigest"`
	SignedPresentation map[string]any `json:"signedPresentation"`
}

func eip712SpikeConformance(t *testing.T, name string) string {
	t.Helper()
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatalf("cwd: %v", err)
	}
	return filepath.Join(cwd, "..", "conformance", name)
}

func eip712ReadJSON(t *testing.T, path string, into any) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}
}

// eip712SpikeInputs builds the presentation the vectors pin: one Known-to-Atum v2 credential,
// issued here by a throwaway issuer key under EcdsaSecp256k1RecoverySignature2020 as the issuer
// signs it, held by a throwaway holder key.
func eip712SpikeInputs(t *testing.T) (vp, proofOptions map[string]any) {
	t.Helper()
	holderAddr := crypto.PubkeyToAddress(eip712SpikeKey(t, eip712SpikeHolderKeyLabel).PublicKey)
	holder := "did:pkh:eip155:1:" + strings.ToLower(holderAddr.Hex())
	issuer := eip712SpikeKey(t, eip712SpikeIssuerKeyLabel)

	credential := map[string]any{
		"@context":          []any{W3CVCV1ContextURL, KnownToAtumV2ContextURL},
		"id":                "urn:uuid:4f1c2b7e-8d3a-4e5f-9a6b-0c1d2e3f4a5b",
		"type":              []any{"VerifiableCredential", "KnownToAtumVerifiableCredential"},
		"issuer":            "did:web:issuer.example",
		"issuanceDate":      "2026-12-01T00:00:00Z",
		"expirationDate":    "2027-01-30T00:00:00Z",
		"credentialSubject": map[string]any{"id": holder, "role": "merchant"},
	}
	const vm, created = "did:web:issuer.example#key-1", "2026-12-01T00:00:00Z"
	hash, err := HashDocument(credential, HashOptions{
		Cryptosuite: CryptosuiteSecp256k1Recovery2020,
		ProofOptions: ProofOptions{
			Type:               CryptosuiteSecp256k1Recovery2020,
			Created:            created,
			VerificationMethod: vm,
			ProofPurpose:       "assertionMethod",
			Context:            Secp256k1Recovery2020V2CtxURL,
		},
	}, NewDocumentLoader(nil))
	if err != nil {
		t.Fatalf("hash credential: %v", err)
	}
	sig, err := crypto.Sign(hash.SigningInput, issuer)
	if err != nil {
		t.Fatalf("sign credential: %v", err)
	}
	sig[64] += 27
	jws, err := BuildSecp256k1JWS(sig)
	if err != nil {
		t.Fatalf("credential jws: %v", err)
	}
	credential["proof"] = map[string]any{
		"@context":           Secp256k1Recovery2020V2CtxURL,
		"type":               CryptosuiteSecp256k1Recovery2020,
		"created":            created,
		"verificationMethod": vm,
		"proofPurpose":       "assertionMethod",
		"jws":                jws,
	}

	vp = map[string]any{
		"@context":             []any{W3CVCV1ContextURL, eip712SpikeFQEnvelopeCtx, eip712SpikeSuiteContext},
		"type":                 []any{"VerifiablePresentation"},
		"holder":               holder,
		"verifiableCredential": []any{credential},
	}
	proofOptions = map[string]any{
		"type":               eip712SpikeProofType,
		"created":            "2026-12-28T00:00:00Z",
		"verificationMethod": holder + "#blockchainAccountId",
		"proofPurpose":       "authentication",
		"challenge":          "Q2hhbGxlbmdlLWZvci10aGUtc3Bpa2UtdmVjdG9yLTAx",
		"domain":             "did:web:auth.example",
	}
	return eip712Clone(vp).(map[string]any), eip712Clone(proofOptions).(map[string]any)
}

// eip712SpikeNarrowed signs a presentation over a narrowed type set: drop removes one field from
// one struct type, and the signature covers only what remains (as ethers, eth-sig-util and Turnkey
// sign: they ignore message keys the types do not declare). The embedded types are the narrowed
// set, so a verifier that trusts them recovers the holder.
func eip712SpikeNarrowed(t *testing.T, vp, proofOptions map[string]any, typeName, field string) eip712SpikeRefusal {
	t.Helper()
	priv := eip712SpikeKey(t, eip712SpikeHolderKeyLabel)
	signed, types, _ := eip712SignPresentation(t, vp, proofOptions, priv)

	narrowed := eip712Types{}
	for k, v := range types {
		narrowed[k] = append([]eip712Field(nil), v...)
	}
	kept := narrowed[typeName][:0]
	for _, f := range narrowed[typeName] {
		if f.Name != field {
			kept = append(kept, f)
		}
	}
	narrowed[typeName] = kept
	eip712Prune(narrowed, eip712SpikePrimaryType)

	// go-ethereum refuses message keys the types do not declare, so hash the message the narrowed
	// types describe. ethers and eth-sig-util give the same digest for the full message.
	msg := eip712Message(vp, proofOptions)
	trimmed := eip712Clone(msg).(map[string]any)
	switch typeName {
	case eip712SpikePrimaryType:
		delete(trimmed, field)
	case "Proof":
		delete(trimmed["proof"].(map[string]any), field)
	default:
		t.Fatalf("narrowing %s is not wired", typeName)
	}
	digest, err := eip712Digest(narrowed, trimmed)
	if err != nil {
		t.Fatalf("narrowed digest: %v", err)
	}
	sig, err := crypto.Sign(digest, priv)
	if err != nil {
		t.Fatalf("sign narrowed: %v", err)
	}
	sig[64] += 27
	proof := signed["proof"].(map[string]any)
	proof["proofValue"] = "0x" + hex.EncodeToString(sig)
	proof["eip712"].(map[string]any)["types"] = eip712TypesJSON(narrowed)
	return eip712SpikeRefusal{
		Name:               fmt.Sprintf("types narrowed: %s without %s", typeName, field),
		NarrowedDigest:     "0x" + hex.EncodeToString(digest),
		SignedPresentation: signed,
	}
}

func TestEIP712SessionSpike_Vectors(t *testing.T) {
	path := eip712SpikeConformance(t, "eip712-session-vectors.json")
	priv := eip712SpikeKey(t, eip712SpikeHolderKeyLabel)

	if os.Getenv(eip712SpikeRegenEnv) == "1" {
		vp, opts := eip712SpikeInputs(t)
		signed, types, digest := eip712SignPresentation(t, vp, opts, priv)
		td := eip712TypedData(types, eip712Message(vp, opts))
		ds, err := td.HashStruct("EIP712Domain", td.Domain.Map())
		if err != nil {
			t.Fatal(err)
		}
		sh, err := td.HashStruct(eip712SpikePrimaryType, td.Message)
		if err != nil {
			t.Fatal(err)
		}
		compact, _ := json.Marshal(signed)
		var v eip712SpikeVectors
		v.Description = "A session presentation (one Known-to-Atum v2 credential) signed as an " +
			"EthereumEip712Signature2021 proof under the session domain, version 2, primary type " +
			"VerifiablePresentation. Go writes this file; the TypeScript test recomputes every " +
			"expected value, verifies signedPresentation and writes eip712-session-vp-ts.json, " +
			"which the Go test verifies. Each refusal is signed over a narrowed type set and must " +
			"be refused because its embedded types differ from the types rebuilt from the document."
		v.Spec = map[string]any{
			"url":    "https://github.com/w3c-ccg/ethereum-eip712-signature-2021-spec/blob/35c7c6574ce5f75f469f2c5f212f16121fcad530/index.html",
			"commit": "35c7c6574ce5f75f469f2c5f212f16121fcad530",
			"date":   "2022-11-08",
		}
		v.Regenerate = eip712SpikeRegenEnv + "=1 go test -run TestEIP712SessionSpike_Vectors . (Go), then " +
			eip712SpikeRegenEnv + "=1 pnpm test (TypeScript)"
		v.Keys = map[string]any{
			"derivation":     "private key = keccak256(utf8(label)); throwaway keys that hold nothing",
			"holderKeyLabel": eip712SpikeHolderKeyLabel,
			"holderAddress":  crypto.PubkeyToAddress(priv.PublicKey).Hex(),
			"issuerKeyLabel": eip712SpikeIssuerKeyLabel,
			"issuerAddress":  crypto.PubkeyToAddress(eip712SpikeKey(t, eip712SpikeIssuerKeyLabel).PublicKey).Hex(),
		}
		v.Domain = eip712SpikeDomain()
		v.PrimaryType = eip712SpikePrimaryType
		v.Presentation = vp
		v.ProofOptions = opts
		v.Expected.Types = eip712TypesJSON(types)
		v.Expected.EncodeType = string(td.EncodeType(eip712SpikePrimaryType))
		v.Expected.DomainSeparator = "0x" + hex.EncodeToString(ds)
		v.Expected.StructHash = "0x" + hex.EncodeToString(sh)
		v.Expected.Digest = "0x" + hex.EncodeToString(digest)
		v.Expected.ProofValue = signed["proof"].(map[string]any)["proofValue"].(string)
		v.Expected.SignedPresentation = signed
		v.Expected.SignedPresentationBytes = len(compact)
		v.Refusals = []eip712SpikeRefusal{
			eip712SpikeNarrowed(t, vp, opts, "Proof", "domain"),
			eip712SpikeNarrowed(t, vp, opts, eip712SpikePrimaryType, "verifiableCredential"),
		}
		out, err := json.MarshalIndent(v, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Logf("wrote %s", path)
	}

	var v eip712SpikeVectors
	eip712ReadJSON(t, path, &v)
	vp, opts := eip712SpikeInputs(t)
	if !reflect.DeepEqual(vp, v.Presentation) || !reflect.DeepEqual(opts, v.ProofOptions) {
		t.Fatalf("the pinned inputs drifted from the vectors file; regenerate with %s=1", eip712SpikeRegenEnv)
	}
	if !reflect.DeepEqual(v.Domain, eip712SpikeDomain()) || v.PrimaryType != eip712SpikePrimaryType {
		t.Fatalf("domain or primary type drifted: %v %q", v.Domain, v.PrimaryType)
	}

	msg := eip712Message(v.Presentation, v.ProofOptions)
	types, err := generateEIP712Types(msg, eip712SpikePrimaryType)
	if err != nil {
		t.Fatalf("generate types: %v", err)
	}
	if !reflect.DeepEqual(eip712TypesJSON(types), v.Expected.Types) {
		t.Errorf("generated types differ from the vectors:\n got  %v\n want %v", eip712TypesJSON(types), v.Expected.Types)
	}
	td := eip712TypedData(types, msg)
	if got := string(td.EncodeType(eip712SpikePrimaryType)); got != v.Expected.EncodeType {
		t.Errorf("encodeType = %s\nwant %s", got, v.Expected.EncodeType)
	}
	ds, _ := td.HashStruct("EIP712Domain", td.Domain.Map())
	if got := "0x" + hex.EncodeToString(ds); got != v.Expected.DomainSeparator {
		t.Errorf("domain separator = %s, want %s", got, v.Expected.DomainSeparator)
	}
	sh, err := td.HashStruct(eip712SpikePrimaryType, td.Message)
	if err != nil {
		t.Fatalf("struct hash: %v", err)
	}
	if got := "0x" + hex.EncodeToString(sh); got != v.Expected.StructHash {
		t.Errorf("struct hash = %s, want %s", got, v.Expected.StructHash)
	}
	signed, _, digest := eip712SignPresentation(t, v.Presentation, v.ProofOptions, priv)
	if got := "0x" + hex.EncodeToString(digest); got != v.Expected.Digest {
		t.Errorf("digest = %s, want %s", got, v.Expected.Digest)
	}
	if got := signed["proof"].(map[string]any)["proofValue"]; got != v.Expected.ProofValue {
		t.Errorf("proofValue = %v, want %s", got, v.Expected.ProofValue)
	}
	if !reflect.DeepEqual(signed, v.Expected.SignedPresentation) {
		t.Errorf("signed presentation differs from the vectors")
	}

	// The credential is a real one: its issuer proof recovers the throwaway issuer key.
	cred := eip712Clone(v.Presentation["verifiableCredential"].([]any)[0]).(map[string]any)
	cproof := cred["proof"].(map[string]any)
	delete(cred, "proof")
	h, err := HashDocument(cred, HashOptions{
		Cryptosuite: CryptosuiteSecp256k1Recovery2020,
		ProofOptions: ProofOptions{
			Type: CryptosuiteSecp256k1Recovery2020, Created: cproof["created"].(string),
			VerificationMethod: cproof["verificationMethod"].(string), ProofPurpose: "assertionMethod",
			Context: Secp256k1Recovery2020V2CtxURL,
		},
	}, NewDocumentLoader(nil))
	if err != nil {
		t.Fatalf("hash credential: %v", err)
	}
	_, csig, err := ParseSecp256k1JWS(cproof["jws"].(string))
	if err != nil {
		t.Fatalf("credential jws: %v", err)
	}
	if issuer, err := RecoverSecp256k1Signer(h.SigningInput, csig); err != nil || issuer.Hex() != v.Keys["issuerAddress"] {
		t.Errorf("credential issuer proof recovers %s, %v; want %v", issuer.Hex(), err, v.Keys["issuerAddress"])
	}
}

// Go verifies its own signed presentation and the one TypeScript signed, and the two are the same
// bytes: same digest, same deterministic (RFC 6979) signature.
func TestEIP712SessionSpike_VerifiesGoAndTypeScript(t *testing.T) {
	var v eip712SpikeVectors
	eip712ReadJSON(t, eip712SpikeConformance(t, "eip712-session-vectors.json"), &v)
	var ts struct {
		Digest             string         `json:"digest"`
		SignedPresentation map[string]any `json:"signedPresentation"`
	}
	eip712ReadJSON(t, eip712SpikeConformance(t, "eip712-session-vp-ts.json"), &ts)

	want := common.HexToAddress(v.Keys["holderAddress"].(string))
	for name, vp := range map[string]map[string]any{"go": v.Expected.SignedPresentation, "ts": ts.SignedPresentation} {
		got, err := verifyEIP712SessionPresentation(vp)
		if err != nil {
			t.Errorf("%s presentation: %v", name, err)
			continue
		}
		if got != want {
			t.Errorf("%s presentation recovered %s, want %s", name, got.Hex(), want.Hex())
		}
	}
	if ts.Digest != v.Expected.Digest {
		t.Errorf("TypeScript digest %s, Go digest %s", ts.Digest, v.Expected.Digest)
	}
	if !reflect.DeepEqual(ts.SignedPresentation, v.Expected.SignedPresentation) {
		t.Errorf("the TypeScript and Go signed presentations differ")
	}
}

// A narrowed embedded type set carries a valid signature over the fields it still names, and is
// refused only because the rebuilt types differ.
func TestEIP712SessionSpike_RefusesNarrowedTypes(t *testing.T) {
	var v eip712SpikeVectors
	eip712ReadJSON(t, eip712SpikeConformance(t, "eip712-session-vectors.json"), &v)
	if len(v.Refusals) == 0 {
		t.Fatal("no refusal vectors")
	}
	want := common.HexToAddress(v.Keys["holderAddress"].(string))
	for _, r := range v.Refusals {
		t.Run(r.Name, func(t *testing.T) {
			proof := r.SignedPresentation["proof"].(map[string]any)
			sig, _ := hex.DecodeString(proof["proofValue"].(string)[2:])
			digest, _ := hex.DecodeString(r.NarrowedDigest[2:])
			// The signature is genuine: a verifier that hashed with the embedded types would accept it.
			if got, err := RecoverSecp256k1Signer(digest, sig); err != nil || got != want {
				t.Fatalf("narrowed signature recovers %s, %v; want the holder %s", got.Hex(), err, want.Hex())
			}
			if _, err := verifyEIP712SessionPresentation(r.SignedPresentation); !errors.Is(err, errEIP712TypesMismatch) {
				t.Fatalf("verify = %v, want %v", err, errEIP712TypesMismatch)
			}
		})
	}
}

// go-ethereum's TypedData refuses a message with more keys than its type declares, at every level,
// where ethers, eth-sig-util and Turnkey ignore the extra keys. So a narrowed type set fails in
// apitypes but hashes elsewhere: the strict type check, not a library quirk, is the guard.
func TestEIP712SessionSpike_ApitypesRefusesUndeclaredMessageKeys(t *testing.T) {
	var v eip712SpikeVectors
	eip712ReadJSON(t, eip712SpikeConformance(t, "eip712-session-vectors.json"), &v)
	r := v.Refusals[0]
	embedded, err := eip712TypesFromJSON(r.SignedPresentation["proof"].(map[string]any)["eip712"].(map[string]any)["types"])
	if err != nil {
		t.Fatal(err)
	}
	_, err = eip712Digest(embedded, eip712Message(v.Presentation, v.ProofOptions))
	if err == nil || !strings.Contains(err.Error(), "extra data") {
		t.Fatalf("apitypes with narrowed types and the full message = %v, want its extra-data refusal", err)
	}
}

// Every rule of the shape and the generator refuses on its own.
func TestEIP712SessionSpike_Refusals(t *testing.T) {
	var v eip712SpikeVectors
	eip712ReadJSON(t, eip712SpikeConformance(t, "eip712-session-vectors.json"), &v)
	base := v.Expected.SignedPresentation
	if _, err := verifyEIP712SessionPresentation(base); err != nil {
		t.Fatalf("base presentation: %v", err)
	}
	mutate := func(f func(vp, proof, meta map[string]any)) map[string]any {
		vp := eip712Clone(base).(map[string]any)
		proof := vp["proof"].(map[string]any)
		f(vp, proof, proof["eip712"].(map[string]any))
		return vp
	}
	for _, c := range []struct {
		name string
		vp   map[string]any
		want error
	}{
		{"domain version 1", mutate(func(_, _, m map[string]any) { m["domain"].(map[string]any)["version"] = "1" }), errEIP712Domain},
		{"domain with a chainId", mutate(func(_, _, m map[string]any) { m["domain"].(map[string]any)["chainId"] = "1" }), errEIP712Domain},
		{"another verifying contract", mutate(func(_, _, m map[string]any) {
			m["domain"].(map[string]any)["verifyingContract"] = "0x1238944D14F50709Cc27101b2746FdEFCE08b37E"
		}), errEIP712Domain},
		{"another primary type", mutate(func(_, _, m map[string]any) { m["primaryType"] = "AtumSessionPresentation" }), errEIP712PrimaryType},
		{"types as a URI", mutate(func(_, _, m map[string]any) { m["types"] = "https://example.org/types.json" }), errEIP712Shape},
		{"jws on the new type", mutate(func(_, p, _ map[string]any) { p["jws"] = "x..y" }), errEIP712Shape},
		{"eip712 absent", mutate(func(_, p, _ map[string]any) { delete(p, "eip712") }), errEIP712Shape},
		{"an added field the types do not name", mutate(func(vp, _, _ map[string]any) { vp["id"] = "urn:uuid:added" }), errEIP712TypesMismatch},
		{"a renamed field", mutate(func(_, _, m map[string]any) {
			m["types"].(map[string]any)["Proof"].([]any)[2].(map[string]any)["name"] = "domayn"
		}), errEIP712TypesMismatch},
		{"an extra type", mutate(func(_, _, m map[string]any) {
			m["types"].(map[string]any)["Unused"] = []any{map[string]any{"name": "x", "type": "string"}}
		}), errEIP712TypesMismatch},
		{"a changed challenge (signature no longer matches)", mutate(func(_, p, _ map[string]any) { p["challenge"] = "another" }), errEIP712Signer},
		{"a proofValue with v = 1", mutate(func(_, p, _ map[string]any) {
			pv := p["proofValue"].(string)
			p["proofValue"] = pv[:len(pv)-2] + "01"
		}), errEIP712Shape},
	} {
		t.Run(c.name, func(t *testing.T) {
			if _, err := verifyEIP712SessionPresentation(c.vp); !errors.Is(err, c.want) {
				t.Fatalf("verify = %v, want %v", err, c.want)
			}
		})
	}

	for name, doc := range map[string]string{
		"null":                        `{"a":null}`,
		"number":                      `{"a":1}`,
		"empty array":                 `{"a":[]}`,
		"mixed array":                 `{"a":["x",true]}`,
		"array of arrays":             `{"a":[["x"]]}`,
		"structs of differing shapes": `{"a":[{"x":"1"},{"y":"1"}]}`,
		"object-valued @ keyword":     `{"@context":{"x":"y"}}`,
		"field name with a comma":     `{"a,string b":"x"}`,
		"colliding type names":        `{"a":{"x":{"c":"1"}},"b":{"x":{"d":"1"}}}`,
	} {
		t.Run("generator refuses "+name, func(t *testing.T) {
			var obj map[string]any
			if err := json.Unmarshal([]byte(doc), &obj); err != nil {
				t.Fatal(err)
			}
			if _, err := generateEIP712Types(obj, "Doc"); !errors.Is(err, errEIP712Untypable) {
				t.Fatalf("generate = %v, want %v", err, errEIP712Untypable)
			}
		})
	}
}

// The spec's own nested example (testNestedDocument, no primaryType given) generates the types
// the spec prints, so the generator follows the spec wherever the spec defines an answer.
func TestEIP712SessionSpike_GeneratorMatchesSpecExample(t *testing.T) {
	var doc map[string]any
	if err := json.Unmarshal([]byte(`{"@context":["https://schema.org","https://w3id.org/security/v2"],"@type":"Person",
		"data":{"name":{"firstName":"John","lastName":"Doe"},"job":{"jobTitle":"Professor","employer":"University of Waterloo"}},
		"telephone":"(425) 123-4567"}`), &doc); err != nil {
		t.Fatal(err)
	}
	got, err := generateEIP712Types(doc, "Document")
	if err != nil {
		t.Fatal(err)
	}
	want := eip712Types{
		"Document": {{"@context", "string[]"}, {"@type", "string"}, {"data", "Data"}, {"telephone", "string"}},
		"Data":     {{"job", "Job"}, {"name", "Name"}},
		"Job":      {{"employer", "string"}, {"jobTitle", "string"}},
		"Name":     {{"firstName", "string"}, {"lastName", "string"}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("types = %v\nwant %v", got, want)
	}
}
