package eip712

import (
	"bytes"
	"crypto/ecdsa"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	lddataintegrity "github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/crypto/secp256k1"
)

// The shared vectors: conformance/eip712-session-vectors.json. This test and its TypeScript twin
// (eip712-signature-2021.test.ts) each rebuild the whole file from its inputs and require the
// result to equal the committed bytes, so Go and TypeScript generate it byte for byte. Either one
// rewrites it with REGEN_EIP712_SESSION_VECTORS=1.

const (
	regenEnv       = "REGEN_EIP712_SESSION_VECTORS"
	holderKeyLabel = "EthereumEip712Signature2021 session vectors: throwaway holder key, holds nothing"
	issuerKeyLabel = "EthereumEip712Signature2021 session vectors: throwaway issuer key, holds nothing"
	fqEnvelopeCtx  = "https://schemas.atum.network/declarations/FulfillmentQuoteEnvelope/v1/context.jsonld"
)

// vectors is the file's layout. Field order is the file's member order; the TypeScript twin writes
// the same order.
type vectors struct {
	Description  string         `json:"description"`
	Spec         map[string]any `json:"spec"`
	Regenerate   string         `json:"regenerate"`
	Keys         vectorKeys     `json:"keys"`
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
	Refusals []refusal `json:"refusals"`
}

type vectorKeys struct {
	Derivation     string `json:"derivation"`
	HolderKeyLabel string `json:"holderKeyLabel"`
	HolderAddress  string `json:"holderAddress"`
	IssuerKeyLabel string `json:"issuerKeyLabel"`
	IssuerAddress  string `json:"issuerAddress"`
}

// refusal is one negative vector: a signed presentation every verifier must refuse, and the class
// of the refusal.
type refusal struct {
	Name               string         `json:"name"`
	Code               string         `json:"code"`
	NarrowedDigest     string         `json:"narrowedDigest,omitempty"`
	SignedPresentation map[string]any `json:"signedPresentation"`
}

// The refusal classes the two suites share.
const (
	codeShape         = "shape"         // ErrMalformedProof, and none of the classes below
	codeDomain        = "domain"        // ErrDomain
	codePrimaryType   = "primaryType"   // ErrPrimaryType
	codeTypesMismatch = "typesMismatch" // ErrTypesMismatch
	codeUntypable     = "untypable"     // ErrUntypable
	codeSignature     = "signature"     // lddataintegrity.ErrSignatureRecovery
	codeSigner        = "signer"        // verifies, but recovers an address other than the holder's
)

func vectorsPath(t *testing.T) string {
	t.Helper()
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Join(cwd, "..", "..", "conformance", "eip712-session-vectors.json")
}

func throwawayKey(t *testing.T, label string) *ecdsa.PrivateKey {
	t.Helper()
	priv, err := crypto.ToECDSA(crypto.Keccak256([]byte(label)))
	if err != nil {
		t.Fatal(err)
	}
	return priv
}

func signWith(priv *ecdsa.PrivateKey) func([]byte) ([]byte, error) {
	return func(digest []byte) ([]byte, error) { return crypto.Sign(digest, priv) }
}

func mustClone(t *testing.T, v map[string]any) map[string]any {
	t.Helper()
	out, err := cloneObject(v)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// inputs builds the presentation the vectors pin: one Known-to-Atum v2 credential (role
// merchant), issued here by the throwaway issuer key under EcdsaSecp256k1RecoverySignature2020 as
// an issuer signs one, held by the throwaway holder key.
func inputs(t *testing.T) (vp, proofOptions map[string]any) {
	t.Helper()
	holderAddr := crypto.PubkeyToAddress(throwawayKey(t, holderKeyLabel).PublicKey)
	holder := "did:pkh:eip155:1:" + strings.ToLower(holderAddr.Hex())

	credential := map[string]any{
		"@context":          []any{lddataintegrity.W3CVCV1ContextURL, lddataintegrity.KnownToAtumV2ContextURL},
		"id":                "urn:uuid:4f1c2b7e-8d3a-4e5f-9a6b-0c1d2e3f4a5b",
		"type":              []any{"VerifiableCredential", "KnownToAtumVerifiableCredential"},
		"issuer":            "did:web:issuer.example",
		"issuanceDate":      "2026-12-01T00:00:00Z",
		"expirationDate":    "2027-01-30T00:00:00Z",
		"credentialSubject": map[string]any{"id": holder, "role": "merchant"},
	}
	const vm, created = "did:web:issuer.example#key-1", "2026-12-01T00:00:00Z"
	hash, err := lddataintegrity.HashDocument(credential, lddataintegrity.HashOptions{
		Cryptosuite: lddataintegrity.CryptosuiteSecp256k1Recovery2020,
		ProofOptions: lddataintegrity.ProofOptions{
			Type:               lddataintegrity.CryptosuiteSecp256k1Recovery2020,
			Created:            created,
			VerificationMethod: vm,
			ProofPurpose:       "assertionMethod",
			Context:            lddataintegrity.Secp256k1Recovery2020V2CtxURL,
		},
	}, lddataintegrity.NewDocumentLoader(nil))
	if err != nil {
		t.Fatalf("hash credential: %v", err)
	}
	sig, err := crypto.Sign(hash.SigningInput, throwawayKey(t, issuerKeyLabel))
	if err != nil {
		t.Fatal(err)
	}
	sig[64] += 27
	jws, err := lddataintegrity.BuildSecp256k1JWS(sig)
	if err != nil {
		t.Fatal(err)
	}
	credential["proof"] = map[string]any{
		"@context":           lddataintegrity.Secp256k1Recovery2020V2CtxURL,
		"type":               lddataintegrity.CryptosuiteSecp256k1Recovery2020,
		"created":            created,
		"verificationMethod": vm,
		"proofPurpose":       "assertionMethod",
		"jws":                jws,
	}
	vp = map[string]any{
		"@context":             []any{lddataintegrity.W3CVCV1ContextURL, fqEnvelopeCtx, SuiteContextURL},
		"type":                 []any{"VerifiablePresentation"},
		"holder":               holder,
		"verifiableCredential": []any{credential},
	}
	proofOptions = map[string]any{
		"type":               ProofType,
		"created":            "2026-12-28T00:00:00Z",
		"verificationMethod": holder + "#blockchainAccountId",
		"proofPurpose":       SessionProofPurpose,
		"challenge":          "Q2hhbGxlbmdlLWZvci10aGUtc2Vzc2lvbi12ZWN0b3ItMDE",
		"domain":             "did:web:auth.example",
	}
	return mustClone(t, vp), mustClone(t, proofOptions)
}

// buildVectors computes the whole vectors file from its inputs.
func buildVectors(t *testing.T) vectors {
	t.Helper()
	holderKey := throwawayKey(t, holderKeyLabel)
	vp, opts := inputs(t)
	signed, err := Sign(vp, opts, SessionDomain, SessionPrimaryType, signWith(holderKey))
	if err != nil {
		t.Fatalf("Sign: %v", err)
	}
	msg, err := Message(vp, opts)
	if err != nil {
		t.Fatal(err)
	}
	types, err := GenerateTypes(msg, SessionPrimaryType)
	if err != nil {
		t.Fatal(err)
	}
	ds, err := DomainSeparator(SessionDomain)
	if err != nil {
		t.Fatal(err)
	}
	sh, err := HashStruct(types, SessionPrimaryType, msg)
	if err != nil {
		t.Fatal(err)
	}
	digest, err := Digest(SessionDomain, types, SessionPrimaryType, msg)
	if err != nil {
		t.Fatal(err)
	}
	compact, err := json.Marshal(signed)
	if err != nil {
		t.Fatal(err)
	}

	var v vectors
	v.Description = "A session presentation holding one Known-to-Atum v2 credential, signed as an " +
		"EthereumEip712Signature2021 proof under the \"Atum Session\" domain at version 2, primary type " +
		"VerifiablePresentation. Every value is derived from the inputs (keys, presentation, proofOptions). " +
		"The Go and TypeScript suites each rebuild this whole file and require their output to equal it " +
		"byte for byte. Each refusal is a signed presentation every verifier must refuse, with the class " +
		"of the refusal as its code."
	v.Spec = map[string]any{
		"url":     "https://github.com/w3c-ccg/ethereum-eip712-signature-2021-spec/blob/35c7c6574ce5f75f469f2c5f212f16121fcad530/index.html",
		"commit":  "35c7c6574ce5f75f469f2c5f212f16121fcad530",
		"date":    "2022-11-08",
		"profile": "schemas/declarations/common/ld-data-integrity/eip712-signature-2021.md",
	}
	v.Regenerate = regenEnv + "=1 go test -run TestSessionVectors ./eip712 (in the Go lib), or " +
		regenEnv + "=1 pnpm test (in the TypeScript lib). Either writes the same bytes."
	v.Keys = vectorKeys{
		Derivation:     "private key = keccak256(utf8(label)); throwaway keys that hold nothing",
		HolderKeyLabel: holderKeyLabel,
		HolderAddress:  crypto.PubkeyToAddress(holderKey.PublicKey).Hex(),
		IssuerKeyLabel: issuerKeyLabel,
		IssuerAddress:  crypto.PubkeyToAddress(throwawayKey(t, issuerKeyLabel).PublicKey).Hex(),
	}
	v.Domain = SessionDomain.JSON()
	v.PrimaryType = SessionPrimaryType
	v.Presentation = vp
	v.ProofOptions = opts
	v.Expected.Types = TypesJSON(types)
	v.Expected.EncodeType = EncodeType(types, SessionPrimaryType)
	v.Expected.DomainSeparator = "0x" + hex.EncodeToString(ds)
	v.Expected.StructHash = "0x" + hex.EncodeToString(sh)
	v.Expected.Digest = "0x" + hex.EncodeToString(digest)
	v.Expected.ProofValue = signed["proof"].(map[string]any)["proofValue"].(string)
	v.Expected.SignedPresentation = signed
	v.Expected.SignedPresentationBytes = len(compact)
	v.Refusals = buildRefusals(t, vp, opts, signed, holderKey)
	return v
}

// buildRefusals derives each negative vector from the signed presentation. The TypeScript twin
// derives the same ones, in the same order.
func buildRefusals(t *testing.T, vp, opts, signed map[string]any, holderKey *ecdsa.PrivateKey) []refusal {
	t.Helper()
	mutate := func(name, code string, f func(vp, proof, meta map[string]any)) refusal {
		out := mustClone(t, signed)
		proof := out["proof"].(map[string]any)
		meta, _ := proof["eip712"].(map[string]any)
		f(out, proof, meta)
		return refusal{Name: name, Code: code, SignedPresentation: out}
	}
	setV := func(proof map[string]any, v byte) {
		pv := proof["proofValue"].(string)
		proof["proofValue"] = pv[:len(pv)-2] + hex.EncodeToString([]byte{v})
	}
	return []refusal{
		narrowed(t, vp, opts, signed, holderKey, "Proof", "domain"),
		narrowed(t, vp, opts, signed, holderKey, SessionPrimaryType, "verifiableCredential"),
		mutate("a document field the types do not name", codeTypesMismatch, func(vp, _, _ map[string]any) {
			vp["id"] = "urn:uuid:added"
		}),
		mutate("a field renamed in the types", codeTypesMismatch, func(_, _, m map[string]any) {
			m["types"].(map[string]any)["Proof"].([]any)[2].(map[string]any)["name"] = "domayn"
		}),
		mutate("an extra type", codeTypesMismatch, func(_, _, m map[string]any) {
			m["types"].(map[string]any)["Unused"] = []any{map[string]any{"name": "x", "type": "string"}}
		}),
		mutate("domain version 1", codeDomain, func(_, _, m map[string]any) {
			m["domain"].(map[string]any)["version"] = "1"
		}),
		mutate("a domain with a chainId", codeDomain, func(_, _, m map[string]any) {
			m["domain"].(map[string]any)["chainId"] = "1"
		}),
		mutate("another verifying contract", codeDomain, func(_, _, m map[string]any) {
			m["domain"].(map[string]any)["verifyingContract"] = "0x1238944D14F50709Cc27101b2746FdEFCE08b37E"
		}),
		mutate("the verifying contract in lowercase", codeDomain, func(_, _, m map[string]any) {
			d := m["domain"].(map[string]any)
			d["verifyingContract"] = strings.ToLower(d["verifyingContract"].(string))
		}),
		mutate("the version 1 primary type", codePrimaryType, func(_, _, m map[string]any) {
			m["primaryType"] = "AtumSessionPresentation"
		}),
		mutate("types given as a URI", codeShape, func(_, _, m map[string]any) {
			m["types"] = "https://example.org/types.json"
		}),
		mutate("a jws on the new type", codeShape, func(_, p, _ map[string]any) {
			p["jws"] = "eyJhbGciOiJFUzI1NkstUiJ9..c2ln"
		}),
		mutate("no eip712", codeShape, func(_, p, _ map[string]any) {
			delete(p, "eip712")
		}),
		mutate("the older eip712Domain member", codeShape, func(_, p, m map[string]any) {
			delete(p, "eip712")
			p["eip712Domain"] = m
		}),
		mutate("a canonicalizationHash", codeShape, func(_, p, _ map[string]any) {
			p["canonicalizationHash"] = "0x" + strings.Repeat("ab", 32)
		}),
		mutate("a proofValue with v = 1", codeShape, func(_, p, _ map[string]any) {
			setV(p, 1)
		}),
		mutate("a proofValue in uppercase hex", codeShape, func(_, p, _ map[string]any) {
			p["proofValue"] = "0x" + strings.ToUpper(p["proofValue"].(string)[2:])
		}),
		mutate("a high-s proofValue", codeSignature, func(_, p, _ map[string]any) {
			p["proofValue"] = highS(t, p["proofValue"].(string))
		}),
		mutate("a changed challenge", codeSigner, func(_, p, _ map[string]any) {
			p["challenge"] = "another-challenge"
		}),
		mutate("a number in the document", codeUntypable, func(vp, _, _ map[string]any) {
			vp["verifiableCredential"].([]any)[0].(map[string]any)["credentialSubject"].(map[string]any)["level"] = 1
		}),
		mutate("a null in the document", codeUntypable, func(vp, _, _ map[string]any) {
			vp["verifiableCredential"].([]any)[0].(map[string]any)["expirationDate"] = nil
		}),
		// A type named __proto__: an object that keeps it as a key holds it as an entry like any other,
		// so it is an extra type.
		mutate("a type named __proto__", codeTypesMismatch, func(_, _, m map[string]any) {
			m["types"].(map[string]any)["__proto__"] = []any{map[string]any{"name": "x", "type": "string"}}
		}),
		mutate("an extra member in eip712", codeShape, func(_, _, m map[string]any) {
			m["extra"] = "x"
		}),
		mutate("an extra key in a types entry", codeShape, func(_, _, m map[string]any) {
			m["types"].(map[string]any)["Proof"].([]any)[0].(map[string]any)["extra"] = "x"
		}),
		// The resource limits. The presentation holds 5 struct values nested 3 deep, declaring 27
		// fields; each row takes one measure one past its limit and leaves the embedded types as
		// signed, so only the limit can refuse it. The struct-value limit has two rows: 60 distinct
		// objects (65 struct values and 65 types), and 60 elements of one array of objects (65 struct
		// values, 6 types, 29 fields), which only a count of every struct value refuses.
		mutate("struct values past the limit", codeUntypable, func(vp, _, _ map[string]any) {
			subject := vp["verifiableCredential"].([]any)[0].(map[string]any)["credentialSubject"].(map[string]any)
			for i := 0; i < MaxStructValues-4; i++ {
				subject[fmt.Sprintf("s%02d", i)] = map[string]any{"v": "x"}
			}
		}),
		mutate("struct values past the limit in one repeated array", codeUntypable, func(vp, _, _ map[string]any) {
			subject := vp["verifiableCredential"].([]any)[0].(map[string]any)["credentialSubject"].(map[string]any)
			items := make([]any, MaxStructValues-4)
			for i := range items {
				items[i] = map[string]any{"v": "x"}
			}
			subject["items"] = items
		}),
		mutate("structs nested past the limit", codeUntypable, func(vp, _, _ map[string]any) {
			node := vp["verifiableCredential"].([]any)[0].(map[string]any)["credentialSubject"].(map[string]any)
			for d := 4; d <= MaxDepth+1; d++ {
				next := map[string]any{"v": "x"}
				node[fmt.Sprintf("d%d", d)] = next
				node = next
			}
		}),
		mutate("fields past the limit", codeUntypable, func(vp, _, _ map[string]any) {
			subject := vp["verifiableCredential"].([]any)[0].(map[string]any)["credentialSubject"].(map[string]any)
			for i := 0; i < MaxFields-26; i++ {
				subject[fmt.Sprintf("f%03d", i)] = "x"
			}
		}),
	}
}

// highS returns the malleable twin of a low-s proofValue: s replaced by N - s, v flipped.
func highS(t *testing.T, pv string) string {
	t.Helper()
	sig, err := hex.DecodeString(pv[2:])
	if err != nil {
		t.Fatal(err)
	}
	s := new(big.Int).SetBytes(sig[32:64])
	s.Sub(secp256k1.S256().Params().N, s)
	out := append([]byte(nil), sig[:32]...)
	out = append(out, common.LeftPadBytes(s.Bytes(), 32)...)
	out = append(out, 27+28-sig[64])
	return "0x" + hex.EncodeToString(out)
}

// narrowed signs the presentation over a narrowed type set: field is dropped from typeName and the
// types nothing reaches any more are pruned, as a narrowing signer must (ethers refuses an unused
// type). The signature is genuine over what the narrowed types name, and the embedded types are the
// narrowed set, so a verifier that trusts them recovers the holder.
func narrowed(t *testing.T, vp, opts, signed map[string]any, holderKey *ecdsa.PrivateKey, typeName, field string) refusal {
	t.Helper()
	msg, err := Message(vp, opts)
	if err != nil {
		t.Fatal(err)
	}
	types, err := GenerateTypes(msg, SessionPrimaryType)
	if err != nil {
		t.Fatal(err)
	}
	narrow := Types{}
	for k, fields := range types {
		for _, f := range fields {
			if k == typeName && f.Name == field {
				continue
			}
			narrow[k] = append(narrow[k], f)
		}
	}
	prune(narrow, SessionPrimaryType)
	// go-ethereum refuses message keys the types do not declare, so hash the message the narrowed
	// types describe. ethers, eth-sig-util and Turnkey ignore undeclared keys and hash the full
	// message to the same digest.
	switch typeName {
	case SessionPrimaryType:
		delete(msg, field)
	case "Proof":
		delete(msg["proof"].(map[string]any), field)
	default:
		t.Fatalf("narrowing %s is not wired", typeName)
	}
	digest, err := Digest(SessionDomain, narrow, SessionPrimaryType, msg)
	if err != nil {
		t.Fatalf("narrowed digest: %v", err)
	}
	sig, err := crypto.Sign(digest, holderKey)
	if err != nil {
		t.Fatal(err)
	}
	sig[64] += 27
	out := mustClone(t, signed)
	proof := out["proof"].(map[string]any)
	proof["proofValue"] = "0x" + hex.EncodeToString(sig)
	proof["eip712"].(map[string]any)["types"] = TypesJSON(narrow)
	return refusal{
		Name:               "types narrowed: " + typeName + " without " + field,
		Code:               codeTypesMismatch,
		NarrowedDigest:     "0x" + hex.EncodeToString(digest),
		SignedPresentation: out,
	}
}

// prune drops the types primary no longer reaches.
func prune(types Types, primary string) {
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

func readVectors(t *testing.T) (vectors, []byte) {
	t.Helper()
	raw, err := os.ReadFile(vectorsPath(t))
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v, raw
}

// The committed vectors are exactly what Go generates from the inputs.
func TestSessionVectors(t *testing.T) {
	v := buildVectors(t)
	out, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	out = append(out, '\n')
	if os.Getenv(regenEnv) == "1" {
		if err := os.WriteFile(vectorsPath(t), out, 0o644); err != nil {
			t.Fatal(err)
		}
		t.Logf("wrote %s", vectorsPath(t))
	}
	_, committed := readVectors(t)
	if !bytes.Equal(out, committed) {
		t.Fatalf("conformance/eip712-session-vectors.json is not what Go generates from its inputs; regenerate with %s=1", regenEnv)
	}
	if v.Expected.EncodeType != "VerifiablePresentation(string[] @context,string holder,Proof proof,string[] type,VerifiableCredential[] verifiableCredential)"+
		"Proof(string challenge,string created,string domain,string proofPurpose,string type,string verificationMethod)"+
		"VerifiableCredential(string[] @context,VerifiableCredentialCredentialSubject credentialSubject,string expirationDate,string id,string issuanceDate,string issuer,VerifiableCredentialProof proof,string[] type)"+
		"VerifiableCredentialCredentialSubject(string id,string role)"+
		"VerifiableCredentialProof(string @context,string created,string jws,string proofPurpose,string type,string verificationMethod)" {
		t.Errorf("encodeType = %s", v.Expected.EncodeType)
	}
}

// The signed presentation verifies as the holder's, and its credential is a real one: its issuer
// proof recovers the issuer key.
func TestSessionVectors_Verify(t *testing.T) {
	v, _ := readVectors(t)
	got, err := Verify(v.Expected.SignedPresentation, SessionDomain, SessionPrimaryType)
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	if got.Signer != common.HexToAddress(v.Keys.HolderAddress) {
		t.Fatalf("signer %s, want the holder %s", got.Signer.Hex(), v.Keys.HolderAddress)
	}
	if "0x"+hex.EncodeToString(got.Digest) != v.Expected.Digest {
		t.Fatalf("digest 0x%x, want %s", got.Digest, v.Expected.Digest)
	}

	cred := mustClone(t, v.Presentation["verifiableCredential"].([]any)[0].(map[string]any))
	cproof := cred["proof"].(map[string]any)
	delete(cred, "proof")
	h, err := lddataintegrity.HashDocument(cred, lddataintegrity.HashOptions{
		Cryptosuite: lddataintegrity.CryptosuiteSecp256k1Recovery2020,
		ProofOptions: lddataintegrity.ProofOptions{
			Type: lddataintegrity.CryptosuiteSecp256k1Recovery2020, Created: cproof["created"].(string),
			VerificationMethod: cproof["verificationMethod"].(string), ProofPurpose: "assertionMethod",
			Context: lddataintegrity.Secp256k1Recovery2020V2CtxURL,
		},
	}, lddataintegrity.NewDocumentLoader(nil))
	if err != nil {
		t.Fatal(err)
	}
	_, csig, err := lddataintegrity.ParseSecp256k1JWS(cproof["jws"].(string))
	if err != nil {
		t.Fatal(err)
	}
	if issuer, err := lddataintegrity.RecoverSecp256k1Signer(h.SigningInput, csig); err != nil || issuer.Hex() != v.Keys.IssuerAddress {
		t.Fatalf("credential issuer proof recovers %s, %v; want %s", issuer.Hex(), err, v.Keys.IssuerAddress)
	}
}

// classify maps a Verify outcome to the shared refusal code.
func classify(got Verified, err error, holder common.Address) string {
	switch {
	case err == nil && got.Signer == holder:
		return ""
	case err == nil:
		return codeSigner
	case errors.Is(err, ErrTypesMismatch):
		return codeTypesMismatch
	case errors.Is(err, ErrDomain):
		return codeDomain
	case errors.Is(err, ErrPrimaryType):
		return codePrimaryType
	case errors.Is(err, ErrUntypable):
		return codeUntypable
	case errors.Is(err, lddataintegrity.ErrSignatureRecovery):
		return codeSignature
	case errors.Is(err, ErrMalformedProof):
		return codeShape
	default:
		return "unclassified: " + err.Error()
	}
}

// Every negative vector is refused, for the reason its code names.
func TestSessionVectors_Refusals(t *testing.T) {
	v, _ := readVectors(t)
	if len(v.Refusals) == 0 {
		t.Fatal("no refusal vectors")
	}
	holder := common.HexToAddress(v.Keys.HolderAddress)
	for _, r := range v.Refusals {
		t.Run(r.Name, func(t *testing.T) {
			got, err := Verify(r.SignedPresentation, SessionDomain, SessionPrimaryType)
			if c := classify(got, err, holder); c != r.Code {
				t.Fatalf("Verify = %q (%v), want %q", c, err, r.Code)
			}
		})
	}
}

// The narrowed-types attack is real: each narrowed vector carries a genuine signature by the holder
// over the digest of its narrowed types, so a verifier that trusted the embedded types would accept
// it. Only the rebuilt-types check refuses it.
func TestSessionVectors_NarrowedSignaturesAreGenuine(t *testing.T) {
	v, _ := readVectors(t)
	holder := common.HexToAddress(v.Keys.HolderAddress)
	var n int
	for _, r := range v.Refusals {
		if r.NarrowedDigest == "" {
			continue
		}
		n++
		proof := r.SignedPresentation["proof"].(map[string]any)
		sig, _ := hex.DecodeString(proof["proofValue"].(string)[2:])
		digest, _ := hex.DecodeString(r.NarrowedDigest[2:])
		if got, err := lddataintegrity.RecoverSecp256k1Signer(digest, sig); err != nil || got != holder {
			t.Errorf("%s: recovers %s, %v; want the holder", r.Name, got.Hex(), err)
		}
	}
	if n != 2 {
		t.Fatalf("%d narrowed vectors, want 2 (Proof without domain, VerifiablePresentation without verifiableCredential)", n)
	}
}

// go-ethereum's apitypes refuses a message with more keys than its type declares, where ethers,
// eth-sig-util and Turnkey drop them. So a narrowed type set fails in apitypes and hashes elsewhere:
// the rebuilt-types check, not a library quirk, has to be the guard.
func TestApitypesRefusesUndeclaredMessageKeys(t *testing.T) {
	v, _ := readVectors(t)
	r := v.Refusals[0]
	embedded, err := ParseTypes(r.SignedPresentation["proof"].(map[string]any)["eip712"].(map[string]any)["types"])
	if err != nil {
		t.Fatal(err)
	}
	msg, err := Message(v.Presentation, v.ProofOptions)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Digest(SessionDomain, embedded, SessionPrimaryType, msg); err == nil || !strings.Contains(err.Error(), "extra data") {
		t.Fatalf("apitypes with narrowed types and the full message = %v, want its extra-data refusal", err)
	}
}

// Each generation rule refuses on its own.
func TestGenerateTypes_Refusals(t *testing.T) {
	for name, doc := range map[string]string{
		"null":                        `{"a":null}`,
		"number":                      `{"a":1}`,
		"empty array":                 `{"a":[]}`,
		"empty object":                `{"a":{}}`,
		"empty object in an array":    `{"a":[{}]}`,
		"mixed array":                 `{"a":["x",true]}`,
		"array of arrays":             `{"a":[["x"]]}`,
		"array of numbers":            `{"a":[1]}`,
		"array of nulls":              `{"a":[null]}`,
		"structs of differing shapes": `{"a":[{"x":"1"},{"y":"1"}]}`,
		"struct then string":          `{"a":[{"x":"1"},"y"]}`,
		"object-valued @ keyword":     `{"@context":{"x":"y"}}`,
		"field name with a comma":     `{"a,string b":"x"}`,
		"field name with a space":     `{"a b":"x"}`,
		"field name with a quote":     `{"a'b":"x"}`,
		"non-ASCII field name":        `{"é":"x"}`,
		"field name led by a digit":   `{"1a":"x"}`,
		"empty field name":            `{"":"x"}`,
		"colliding type names":        `{"a":{"x":{"c":"1"}},"b":{"x":{"d":"1"}}}`,
		"struct named EIP712Domain":   `{"eIP712Domain":{"x":"1"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			var obj map[string]any
			if err := json.Unmarshal([]byte(doc), &obj); err != nil {
				t.Fatal(err)
			}
			if _, err := GenerateTypes(obj, "Doc"); !errors.Is(err, ErrUntypable) {
				t.Fatalf("GenerateTypes = %v, want ErrUntypable", err)
			}
		})
	}
	// A refusal anywhere in a struct array's element refuses the whole document.
	var nested map[string]any
	if err := json.Unmarshal([]byte(`{"a":[{"x":"1"},{"x":1}]}`), &nested); err != nil {
		t.Fatal(err)
	}
	if _, err := GenerateTypes(nested, "Doc"); !errors.Is(err, ErrUntypable) {
		t.Fatalf("number inside a struct array element: %v, want ErrUntypable", err)
	}
}

// What the generator accepts: booleans and boolean arrays, and struct arrays whose elements share a
// shape, with structs nested in their elements named after the element type.
func TestGenerateTypes_Shapes(t *testing.T) {
	var doc map[string]any
	if err := json.Unmarshal([]byte(`{"flag":true,"flags":[true,false],"items":[{"meta":{"k":"v"},"n":"1"},{"meta":{"k":"w"},"n":"2"}],"meta":{"k":"v"}}`), &doc); err != nil {
		t.Fatal(err)
	}
	got, err := GenerateTypes(doc, "Doc")
	if err != nil {
		t.Fatal(err)
	}
	want := Types{
		"Doc":       {{"flag", "bool"}, {"flags", "bool[]"}, {"items", "Items[]"}, {"meta", "Meta"}},
		"Items":     {{"meta", "ItemsMeta"}, {"n", "string"}},
		"ItemsMeta": {{"k", "string"}},
		"Meta":      {{"k", "string"}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("types = %v\nwant %v", got, want)
	}
}

// The draft's own nested example (testNestedDocument) generates the types the draft prints: where
// the draft defines an answer, the generator gives it.
func TestGenerateTypes_MatchesTheDraftsExample(t *testing.T) {
	var doc map[string]any
	if err := json.Unmarshal([]byte(`{"@context":["https://schema.org","https://w3id.org/security/v2"],"@type":"Person",
		"data":{"name":{"firstName":"John","lastName":"Doe"},"job":{"jobTitle":"Professor","employer":"University of Waterloo"}},
		"telephone":"(425) 123-4567"}`), &doc); err != nil {
		t.Fatal(err)
	}
	got, err := GenerateTypes(doc, "Document")
	if err != nil {
		t.Fatal(err)
	}
	want := Types{
		"Document": {{"@context", "string[]"}, {"@type", "string"}, {"data", "Data"}, {"telephone", "string"}},
		"Data":     {{"job", "Job"}, {"name", "Name"}},
		"Job":      {{"employer", "string"}, {"jobTitle", "string"}},
		"Name":     {{"firstName", "string"}, {"lastName", "string"}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("types = %v\nwant %v", got, want)
	}
}

// limitDocs are documents at a resource limit and one past it, for each limit: a root with the
// given number of one-field struct members (struct values), a chain of distinctly named structs
// (depth), and a root with the given number of string members (fields).
func limitDocs() map[string][2]map[string]any {
	withStructs := func(n int) map[string]any {
		doc := map[string]any{}
		for i := 0; i < n; i++ {
			doc[fmt.Sprintf("s%02d", i)] = map[string]any{"v": "x"}
		}
		return doc
	}
	chain := func(depth int) map[string]any {
		doc := map[string]any{"v": "x"}
		node := doc
		for d := 2; d <= depth; d++ {
			next := map[string]any{"v": "x"}
			node[fmt.Sprintf("d%d", d)] = next
			node = next
		}
		return doc
	}
	withFields := func(n int) map[string]any {
		doc := map[string]any{}
		for i := 0; i < n; i++ {
			doc[fmt.Sprintf("f%03d", i)] = "x"
		}
		return doc
	}
	return map[string][2]map[string]any{
		"struct values": {withStructs(MaxStructValues - 1), withStructs(MaxStructValues)},
		"depth":         {chain(MaxDepth), chain(MaxDepth + 1)},
		"fields":        {withFields(MaxFields), withFields(MaxFields + 1)},
	}
}

// Each resource limit admits a document at the limit and refuses one past it with ErrLimit, which
// is ErrUntypable to every caller. The root counts as a struct value, so MaxStructValues-1 members
// make MaxStructValues.
func TestGenerateTypes_Limits(t *testing.T) {
	for name, docs := range limitDocs() {
		if _, err := GenerateTypes(docs[0], "Root"); err != nil {
			t.Errorf("%s at the limit: %v", name, err)
		}
		if _, err := GenerateTypes(docs[1], "Root"); !errors.Is(err, ErrLimit) || !errors.Is(err, ErrUntypable) {
			t.Errorf("%s past the limit: %v, want ErrLimit", name, err)
		}
	}
}

// The field limit is checked as each struct is entered, before its members are read: a struct
// whose fields take the declarations past MaxFields stops generation, so a member typing would
// refuse (a number) is never reached. A check made after generation would refuse these as untypable
// numbers instead.
func TestGenerateTypes_StopsAtTheFieldLimit(t *testing.T) {
	root := map[string]any{"zz": 1}
	for i := 0; i < MaxFields+1; i++ {
		root[fmt.Sprintf("f%03d", i)] = "x"
	}
	nested := map[string]any{"zz": 1}
	inner := map[string]any{}
	for i := 0; i < MaxFields-1; i++ {
		inner[fmt.Sprintf("f%03d", i)] = "x"
	}
	nested["n"] = inner
	for name, doc := range map[string]map[string]any{
		"the root past the limit":        root,
		"a nested struct past the limit": nested,
	} {
		if _, err := GenerateTypes(doc, "Root"); !errors.Is(err, ErrLimit) {
			t.Errorf("%s, with a number after it: %v, want ErrLimit", name, err)
		}
	}
}

// Every element of an array of objects counts as a struct value, nested arrays included, while a
// repeated element declares no fields of its own. A root array of 63 identical objects is 64 struct
// values and 64 is 65; seven elements each holding eight is 1 + 7 + 56 = 64 and eight each holding
// seven is 1 + 8 + 56 = 65; and 60 elements of ten fields each followed by a struct (600 field
// occurrences, 13 fields declared) is within the field limit, the struct after them included.
func TestGenerateTypes_RepeatedArrayElements(t *testing.T) {
	array := func(n int, elem func() map[string]any) []any {
		out := make([]any, n)
		for i := range out {
			out[i] = elem()
		}
		return out
	}
	leaf := func() map[string]any { return map[string]any{"v": "x"} }
	holding := func(m int) func() map[string]any {
		return func() map[string]any { return map[string]any{"sub": array(m, leaf)} }
	}
	tenFields := func() map[string]any {
		obj := map[string]any{}
		for f := 0; f < 10; f++ {
			obj[fmt.Sprintf("f%d", f)] = "x"
		}
		return obj
	}
	for name, tc := range map[string]struct {
		doc   map[string]any
		limit bool
	}{
		"63 identical objects":                         {map[string]any{"items": array(MaxStructValues-1, leaf)}, false},
		"64 identical objects":                         {map[string]any{"items": array(MaxStructValues, leaf)}, true},
		"7 elements holding 8":                         {map[string]any{"items": array(7, holding(8))}, false},
		"8 elements holding 7":                         {map[string]any{"items": array(8, holding(7))}, true},
		"60 elements of 10 fields each, then a struct": {map[string]any{"items": array(60, tenFields), "tail": leaf()}, false},
	} {
		_, err := GenerateTypes(tc.doc, "Root")
		if tc.limit && !errors.Is(err, ErrLimit) {
			t.Errorf("%s: %v, want ErrLimit", name, err)
		}
		if !tc.limit && err != nil {
			t.Errorf("%s: %v, want it typed", name, err)
		}
	}
}

// A later element of an array of objects declares nothing new, so it is held to the first element's
// field count: one with more members is refused as a different shape before its members are read,
// here before a number among them is reached.
func TestGenerateTypes_LaterArrayElementHeldToTheFirst(t *testing.T) {
	doc := map[string]any{"items": []any{
		map[string]any{"v": "x"},
		map[string]any{"v": "x", "n": 1},
	}}
	_, err := GenerateTypes(doc, "Root")
	if !errors.Is(err, ErrUntypable) || errors.Is(err, ErrLimit) || !strings.Contains(err.Error(), "differing shapes") {
		t.Fatalf("a later element with more members: %v, want the differing shapes refusal", err)
	}
}

// The embedded types are bounded the same way, before any entry is read.
func TestParseTypes_Limits(t *testing.T) {
	entries := func(n, fieldsEach int) map[string]any {
		out := map[string]any{}
		for i := 0; i < n; i++ {
			fields := []any{}
			for f := 0; f < fieldsEach; f++ {
				fields = append(fields, map[string]any{"name": fmt.Sprintf("f%d", f), "type": "string"})
			}
			out[fmt.Sprintf("T%02d", i)] = fields
		}
		return out
	}
	for name, tc := range map[string]struct{ at, past map[string]any }{
		"entries": {entries(MaxStructValues, 1), entries(MaxStructValues+1, 1)},
		"fields":  {entries(MaxFields/4, 4), entries(MaxFields/4, 4)},
	} {
		if name == "fields" {
			tc.past["T00"] = append(tc.past["T00"].([]any), map[string]any{"name": "extra", "type": "string"})
		}
		if _, err := ParseTypes(tc.at); err != nil {
			t.Errorf("%s at the limit: %v", name, err)
		}
		if _, err := ParseTypes(tc.past); !errors.Is(err, ErrLimit) {
			t.Errorf("%s past the limit: %v, want ErrLimit", name, err)
		}
	}
}

// Both embedded bounds are checked before any entry is read: past a bound, an entry that is not
// {name, type} is never reached and the refusal is the limit; within the bounds, the same entry is
// refused as malformed.
func TestParseTypes_LimitsBeforeEntries(t *testing.T) {
	entries := func(n, fieldsEach int) map[string]any {
		out := map[string]any{}
		for i := 0; i < n; i++ {
			fields := []any{}
			for f := 0; f < fieldsEach; f++ {
				fields = append(fields, map[string]any{"name": fmt.Sprintf("f%d", f), "type": "string"})
			}
			out[fmt.Sprintf("T%02d", i)] = fields
		}
		return out
	}
	malformed := func(types map[string]any) map[string]any {
		fields := types["T00"].([]any)
		fields[0] = map[string]any{"name": "f0"}
		return types
	}
	// MaxFields/8 entries of 8 fields is at the field limit; one more field is past it, with the
	// entries still within theirs.
	oneMore := func(types map[string]any) map[string]any {
		types["T01"] = append(types["T01"].([]any), map[string]any{"name": "extra", "type": "string"})
		return types
	}
	for name, tc := range map[string]struct{ within, past map[string]any }{
		"entries": {malformed(entries(MaxStructValues, 1)), malformed(entries(MaxStructValues+1, 1))},
		"fields":  {malformed(entries(MaxFields/8, 8)), malformed(oneMore(entries(MaxFields/8, 8)))},
	} {
		if _, err := ParseTypes(tc.past); !errors.Is(err, ErrLimit) {
			t.Errorf("%s past the limit, with a malformed field: %v, want ErrLimit", name, err)
		}
		if _, err := ParseTypes(tc.within); !errors.Is(err, ErrMalformedProof) || errors.Is(err, ErrLimit) {
			t.Errorf("%s within the limit, with a malformed field: %v, want the shape refusal", name, err)
		}
	}
}

// The cost of verifying a proof within the resource limits: the shared vector's presentation, and
// documents at the struct-value and field limits, each signed and verified as a proof under the
// session domain. Run with go test -bench Verify ./eip712.
func BenchmarkVerify(b *testing.B) {
	key, err := crypto.ToECDSA(crypto.Keccak256([]byte(holderKeyLabel)))
	if err != nil {
		b.Fatal(err)
	}
	// The signed message adds the proof options (one struct value, one field on the root and three
	// in the proof), so each document stops that much short of its limit.
	opts := map[string]any{"type": ProofType, "created": "2026-12-28T00:00:00Z", "proofPurpose": "authentication"}
	atStructs, atFields := map[string]any{}, map[string]any{}
	for i := 0; i < MaxStructValues-2; i++ {
		atStructs[fmt.Sprintf("s%02d", i)] = map[string]any{"v": "x"}
	}
	for i := 0; i < MaxFields-4; i++ {
		atFields[fmt.Sprintf("f%03d", i)] = "x"
	}
	docs := map[string]map[string]any{
		"struct values at the limit": atStructs,
		"depth at the limit":         limitDocs()["depth"][0],
		"fields at the limit":        atFields,
	}
	var v vectors
	raw, err := os.ReadFile(filepath.Join("..", "..", "conformance", "eip712-session-vectors.json"))
	if err != nil {
		b.Fatal(err)
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		b.Fatal(err)
	}
	docs["session presentation"] = v.Presentation
	for name, doc := range docs {
		primary := "Root"
		if name == "session presentation" {
			primary = SessionPrimaryType
		}
		signed, err := Sign(doc, opts, SessionDomain, primary, signWith(key))
		if err != nil {
			b.Fatalf("%s: Sign: %v", name, err)
		}
		b.Run(name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				if _, err := Verify(signed, SessionDomain, primary); err != nil {
					b.Fatalf("Verify: %v", err)
				}
			}
		})
	}
}

// Verify checks the proof type itself: a proof of another type is refused before anything else is
// read, though its other members are this profile's.
func TestVerify_RefusesAnotherProofType(t *testing.T) {
	vp, opts := inputs(t)
	key := throwawayKey(t, holderKeyLabel)
	signed, err := Sign(vp, opts, SessionDomain, SessionPrimaryType, signWith(key))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Verify(signed, SessionDomain, SessionPrimaryType); err != nil {
		t.Fatalf("control: %v", err)
	}
	signed["proof"].(map[string]any)["type"] = "EcdsaSecp256k1RecoverySignature2020"
	if _, err := Verify(signed, SessionDomain, SessionPrimaryType); !errors.Is(err, ErrMalformedProof) {
		t.Fatalf("another proof type: %v, want ErrMalformedProof", err)
	}
}

// Sign refuses proof options that already carry signature material or another type, and a signer
// that answers anything but a 65-byte signature with v as 0 or 1.
func TestSign_Refusals(t *testing.T) {
	vp, opts := inputs(t)
	key := throwawayKey(t, holderKeyLabel)
	for name, o := range map[string]map[string]any{
		"proofValue":           {"proofValue": "0x00"},
		"eip712":               {"eip712": map[string]any{}},
		"type":                 {"type": "EcdsaSecp256k1RecoverySignature2020"},
		"jws":                  {"jws": "eyJhbGciOiJFUzI1NksifQ..c2ln"},
		"canonicalizationHash": {"canonicalizationHash": "0x00"},
		"eip712Domain":         {"eip712Domain": map[string]any{"domain": map[string]any{}}},
		"an undefined member":  {"nonce": "1"},
	} {
		bad := mustClone(t, opts)
		for k, val := range o {
			bad[k] = val
		}
		asked := false
		sign := func(d []byte) ([]byte, error) {
			asked = true
			return signWith(key)(d)
		}
		if _, err := Sign(vp, bad, SessionDomain, SessionPrimaryType, sign); !errors.Is(err, ErrMalformedProof) || asked {
			t.Errorf("proof options with %s: %v, signer asked %v; want ErrMalformedProof before the signer is asked", name, err, asked)
		}
	}
	// Every member Verify accepts, and nothing else, signs and verifies.
	signed, err := Sign(vp, opts, SessionDomain, SessionPrimaryType, signWith(key))
	if err != nil {
		t.Fatalf("Sign with the profile's members: %v", err)
	}
	for k := range signed["proof"].(map[string]any) {
		if !proofMembers[k] {
			t.Errorf("signed proof carries %q, which Verify refuses", k)
		}
	}
	if _, err := Verify(signed, SessionDomain, SessionPrimaryType); err != nil {
		t.Fatalf("Verify(Sign(...)): %v", err)
	}
	for name, answer := range map[string]func([]byte) ([]byte, error){
		"v already 27": func(d []byte) ([]byte, error) {
			sig, err := crypto.Sign(d, key)
			sig[64] += 27
			return sig, err
		},
		"64 bytes": func(d []byte) ([]byte, error) {
			sig, err := crypto.Sign(d, key)
			return sig[:64], err
		},
	} {
		if _, err := Sign(vp, opts, SessionDomain, SessionPrimaryType, answer); err == nil {
			t.Errorf("signer answering %s: signed", name)
		}
	}
}
