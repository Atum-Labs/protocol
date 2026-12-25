// gen-conformance-fixtures generates the Go-signed halves of the cross-
// language conformance fixture set:
//
//	FQ side:
//	  - secp256k1-go-signed.json
//	  - ed25519-go-signed.json
//	  - ed25519-go-signed-text.json (TextProof)
//
//	VP side:
//	  - secp256k1-go-vp.json
//	  - ed25519-go-vp.json
//	  - ed25519-go-vp-text.json, ed25519-go-pre-vp-text.json (TextProof)
//	  - secp256k1-go-vp-null-issuance-date.json  (negative: VerifyVP must refuse)
//	  - ed25519-go-vp-null-issuance-date.json    (negative: VerifyVP must refuse)
//	  - {secp256k1,ed25519}-go-vp-pass-through.json (a third-party VC a reserved set passes through)
//	  - secp256k1-go-vp-reserved-{iri,compact,compact-no-context,undefined,empty,nested-undefined}.json
//	    (a reserved type in another spelling, a type nothing defines, no type,
//	    or a nested type nothing defines: checked)
//	  - secp256k1-go-vp-reserved-{subject,issuer}-merge.json (a subject or
//	    issuer object naming the credential's own id with the reserved type:
//	    checked)
//	  - secp256k1-go-vp-partner-context.json (a partner credential under its own
//	    context, which passes through when the verifier is given that context)
//	  - secp256k1-go-vp-partner-alias.json (a partner context term standing for the
//	    reserved type's IRI: checked)
//	  - secp256k1-go-vp-partner-type-alias.json (a partner context aliasing @type,
//	    with the reserved type's IRI in the aliased member: checked)
//
//	VC-proof side:
//	  - secp256k1-go-vc-proof.json
//	  - ed25519-go-vc-proof.json
//	  - {secp256k1,ed25519}-go-vc-proof-kta-v2-{quote-awarder,merchant}.json
//	  - {secp256k1,ed25519}-go-vc-proof-partner.json (a credential under a
//	    partner's own context, signed with that context supplied)
//
//	Partner PaymentRequestEnvelope side:
//	  - {secp256k1,ed25519}-go-pre-vp-partner.json (a PaymentRequestEnvelope
//	    carrying the pinned credential and a signed partner credential)
//	  - vc-issuer-secp256k1.jwk.json  (JWK sidecar — single file, shared by both sides)
//	  - vc-issuer-ed25519.jwk.json
//
// All under schemas/declarations/FulfillmentQuote/v1/conformance/fixtures.
//
// Pinned inputs (see ../../README.md for rationale):
//   - secp256k1 private key: Hardhat account #0
//   - ed25519 seed: 32 bytes of 0x00 (RFC 8032 test vector)
//   - created: 2026-04-01T00:00:00.000Z
//   - FQ document: the FulfillmentQuote fixture used by sign_test.go
//   - VP fixture: minimal envelope with one VerifiableCredential issued by
//     a pinned issuer DID; challenge=req-fixture-1, domain=did:web:settler.atum.network
//
// Run via `make -C schemas/declarations/FulfillmentQuote/v1/bindings/go/signing gen-conformance-fixtures`
// (or directly with `go run ./cmd/gen-conformance-fixtures` from the package dir).
package main

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	ldverification "github.com/atum-labs/protocol/schemas/declarations/FulfillmentQuote/v1/bindings/go/signing"
	lddataintegrity "github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go"

	"github.com/ethereum/go-ethereum/crypto"
	"github.com/mr-tron/base58"
)

const (
	// Hardhat account #0 — well-known test key. Used here only to pin
	// a deterministic signing identity for the fixture; not appropriate
	// for any production purpose.
	hardhatPrivKeyHex = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"

	pinnedCreated = "2026-04-01T00:00:00.000Z"

	// VP-side pinned bindings. challenge / domain are the fields
	// VerifyVP asserts against; pinning them in the generator makes the
	// conformance fixture verify with a known options struct on either
	// side.
	pinnedVPChallenge = "req-fixture-1"
	pinnedVPDomain    = "did:web:settler.atum.network"

	// Pinned VC issuance — also frozen so the embedded VC's date window
	// stays inside any reasonable Now the conformance test pins.
	pinnedVCIssuer       = "did:web:atumlabs.xyz"
	pinnedVCIssuanceDate = "2026-01-01T00:00:00Z"
	pinnedVCID           = "urn:uuid:5b5d7e0e-9d27-4f1f-a5db-3a52cfb24d2f"
	// The known-to-atum v2 fixtures carry an expirationDate, 60 days after
	// issuance. VerifyVCProof checks the signature and not the dates, so the
	// fixtures keep verifying after it passes.
	pinnedVCExpirationDate = "2026-03-02T00:00:00Z"

	// PaymentRequestEnvelope (PRE) bindings for the declarationType-set
	// conformance fixtures. MUST match the TS generator's PRE_CONTEXT_URL /
	// PRE_ENVELOPE_TYPE AND the canonical PRE binding consts
	// (PaymentRequestEnvelope/v1/bindings/{go,typescript}/version) — drift
	// breaks the PRE ed25519 byte-identity invariant.
	preContextURL   = "https://schemas.atum.network/declarations/PaymentRequestEnvelope/v1/context.jsonld"
	preEnvelopeType = "PaymentRequestEnvelope"
)

func main() {
	outDir, err := resolveOutDir()
	if err != nil {
		die("resolve out dir: %v", err)
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		die("mkdir: %v", err)
	}

	if err := genSecp256k1(outDir); err != nil {
		die("secp256k1: %v", err)
	}
	for _, text := range []bool{false, true} {
		if err := genEd25519(outDir, text); err != nil {
			die("ed25519: %v", err)
		}
		if err := genEd25519VP(outDir, "ed25519-go-vp"+textSuffix(text)+".json", pinnedVCIssuanceDate, vpExtras{text: text}); err != nil {
			die("ed25519 VP: %v", err)
		}
		if err := genEd25519PREVP(outDir, text); err != nil {
			die("ed25519 PRE VP: %v", err)
		}
	}
	if err := genSecp256k1VP(outDir, "secp256k1-go-vp.json", pinnedVCIssuanceDate, vpExtras{}); err != nil {
		die("secp256k1 VP: %v", err)
	}
	// Negative fixtures: the same envelopes with the credential's
	// issuanceDate set to JSON null. The holder signature verifies; the
	// verifiers on both sides must refuse the credential.
	if err := genSecp256k1VP(outDir, "secp256k1-go-vp-null-issuance-date.json", nil, vpExtras{}); err != nil {
		die("secp256k1 VP, null issuanceDate: %v", err)
	}
	if err := genEd25519VP(outDir, "ed25519-go-vp-null-issuance-date.json", nil, vpExtras{}); err != nil {
		die("ed25519 VP, null issuanceDate: %v", err)
	}
	// Pass-through fixtures: the pinned Known-to-Atum credential plus a
	// third-party credential from an unlisted issuer that a verifier with
	// a reserved set must pass through unchecked.
	if err := genSecp256k1VP(outDir, "secp256k1-go-vp-pass-through.json", pinnedVCIssuanceDate,
		vpExtras{vcs: thirdPartyVCs(ldverification.ProofTypeSecp256k1Recovery2020)}); err != nil {
		die("secp256k1 VP, pass-through: %v", err)
	}
	if err := genEd25519VP(outDir, "ed25519-go-vp-pass-through.json", pinnedVCIssuanceDate,
		vpExtras{vcs: thirdPartyVCs(ldverification.ProofTypeEd25519Signature2020)}); err != nil {
		die("ed25519 VP, pass-through: %v", err)
	}
	for _, sp := range reservedSpellings {
		if err := genSecp256k1VP(outDir, "secp256k1-go-vp-reserved-"+sp.name+".json", pinnedVCIssuanceDate,
			vpExtras{vcs: spelledVCs(sp.context, sp.types, sp.extra)}); err != nil {
			die("secp256k1 VP, reserved spelling %s: %v", sp.name, err)
		}
	}
	for _, pf := range partnerFixtures {
		extras, err := partnerExtras(outDir, pf)
		if err != nil {
			die("secp256k1 VP, %s: %v", pf.name, err)
		}
		if err := genSecp256k1VP(outDir, "secp256k1-go-vp-"+pf.name+".json", pinnedVCIssuanceDate, extras); err != nil {
			die("secp256k1 VP, %s: %v", pf.name, err)
		}
	}
	if err := genSecp256k1PREVP(outDir); err != nil {
		die("secp256k1 PRE VP: %v", err)
	}
	if err := genSecp256k1TypedPREVP(outDir); err != nil {
		die("secp256k1 typed PRE VP: %v", err)
	}
	if err := genSecp256k1TypedSessionVP(outDir, "", "secp256k1-typed-go-session-vp.json"); err != nil {
		die("secp256k1 typed session VP: %v", err)
	}
	if err := genSecp256k1TypedSessionVP(outDir, sessionContractHolder, "secp256k1-typed-go-session-vp-contract-holder.json"); err != nil {
		die("secp256k1 typed session VP, contract holder: %v", err)
	}
	if err := genVCProofSecp256k1(outDir, buildPinnedVCBody(), "secp256k1-go-vc-proof.json"); err != nil {
		die("secp256k1 VC proof: %v", err)
	}
	if err := genVCProofEd25519(outDir, buildPinnedVCBody(), "ed25519-go-vc-proof.json"); err != nil {
		die("ed25519 VC proof: %v", err)
	}
	for _, f := range knownToAtumV2Fixtures {
		if err := genKnownToAtumV2VCProofs(outDir, f); err != nil {
			die("known-to-atum v2 %s VC proofs: %v", f.role, err)
		}
	}
	for _, suite := range []string{ldverification.ProofTypeSecp256k1Recovery2020, ldverification.ProofTypeEd25519Signature2020} {
		if err := genPartnerFixtures(outDir, suite); err != nil {
			die("partner %s: %v", suite, err)
		}
	}
	if err := genJWKSidecars(outDir); err != nil {
		die("JWK sidecars: %v", err)
	}
	fmt.Printf("wrote %d files to %s\n", written, outDir)
}

func genSecp256k1(outDir string) error {
	keyBytes, err := hex.DecodeString(hardhatPrivKeyHex)
	if err != nil {
		return fmt.Errorf("decode privkey: %w", err)
	}
	priv, err := crypto.ToECDSA(keyBytes)
	if err != nil {
		return fmt.Errorf("ToECDSA: %w", err)
	}
	address := strings.ToLower(crypto.PubkeyToAddress(priv.PublicKey).Hex())

	doc := map[string]any{
		"version":              "1.0",
		"source_amount":        "1000000",
		"award_deadline":       "2030-01-01T00:00:00Z",
		"source":               map[string]any{"id": "eip155:1/erc20:0xaaa", "account": "eip155:1:0x1"},
		"destination":          map[string]any{"id": "eip155:1/erc20:0xbbb", "account": "eip155:1:0x2"},
		"settler_address":      address,
		"payment_request_json": `{"request_id":"req-1"}`,
	}

	// SignWithCreatedString rather than Sign so the timestamp string is
	// pinned verbatim — Sign would format from time.Time and might
	// re-encode the offset differently than the TS Date.toISOString()
	// output, defeating the determinism guarantee for ed25519 below.
	signed, err := ldverification.SignWithCreatedString(doc, priv, ldverification.SignOptions{
		VerificationMethod: "did:pkh:eip155:1:" + address + "#blockchainAccountId",
		ProofPurpose:       "assertionMethod",
	}, pinnedCreated)
	if err != nil {
		return fmt.Errorf("sign: %w", err)
	}

	return writeFile(outDir, "secp256k1-go-signed.json", append(signed, '\n'))
}

// textSuffix names the TextProof variant of an ed25519 fixture.
func textSuffix(text bool) string {
	if text {
		return "-text"
	}
	return ""
}

// genEd25519 signs the raw SigningInput, or its text form when text is set.
func genEd25519(outDir string, text bool) error {
	// 32 zero bytes as the seed → deterministic keypair. This is the
	// canonical "all-zero" RFC 8032 test vector; the only thing it has
	// going for it is universal reproducibility across languages and
	// libraries, which is exactly what we need to pin cross-language
	// byte-equality of the resulting ed25519 signature.
	var seed [32]byte
	priv := ed25519.NewKeyFromSeed(seed[:])
	pub := priv.Public().(ed25519.PublicKey)
	pubBase58 := base58.Encode(pub)

	doc := map[string]any{
		"version":        "1.0",
		"source_amount":  "1000000",
		"award_deadline": "2030-01-01T00:00:00Z",
		"source": map[string]any{
			"id":      "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1/spl:4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
			"account": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:" + pubBase58,
		},
		"destination": map[string]any{
			"id":      "eip155:1/erc20:0xbbb",
			"account": "eip155:1:0x2",
		},
		"settler_address":      pubBase58,
		"payment_request_json": `{"request_id":"req-sol-1"}`,
	}

	signed, err := ldverification.SignEd25519WithCreatedString(doc, priv, ldverification.SignEd25519Options{
		VerificationMethod: "did:pkh:solana:devnet:" + pubBase58 + "#blockchainAccountId",
		ProofPurpose:       "assertionMethod",
		TextProof:          text,
	}, pinnedCreated)
	if err != nil {
		return fmt.Errorf("sign: %w", err)
	}

	return writeFile(outDir, "ed25519-go-signed"+textSuffix(text)+".json", append(signed, '\n'))
}

// vpExtras is what a VP fixture carries after the pinned Known-to-Atum
// credential: further credentials built for the fixture's holder, the
// contexts the envelope is canonicalized with, and whether the holder signs
// the text form. The zero value adds nothing.
// MUST mirror the TS generator's genSecp256k1VP / genEd25519VP options.
type vpExtras struct {
	vcs      func(holder string) ([]json.RawMessage, error)
	contexts map[string]any
	text     bool
}

// envelopeVCs is the pinned credential followed by the extras' credentials.
func (e vpExtras) envelopeVCs(holder, cryptosuite string, issuanceDate any) ([]json.RawMessage, error) {
	vcs, err := pinnedVCsFor(holder, cryptosuite, issuanceDate)
	if err != nil {
		return nil, err
	}
	if e.vcs == nil {
		return vcs, nil
	}
	more, err := e.vcs(holder)
	if err != nil {
		return nil, err
	}
	return append(vcs, more...), nil
}

// genSecp256k1VP signs a FulfillmentQuoteEnvelope (VP wrapping VCs) under
// the EcdsaSecp256k1RecoverySignature2020 cryptosuite. Same Hardhat key
// as genSecp256k1 — holder DID = did:pkh:eip155:1:<address> — so the
// settler identity that signed the inner FQ matches the VP holder (this
// is the consistency invariant VerifyVP enforces). issuanceDate is the
// pinned credential's issuanceDate (nil writes JSON null).
func genSecp256k1VP(outDir, name string, issuanceDate any, extras vpExtras) error {
	priv, holder, err := hardhatHolder()
	if err != nil {
		return err
	}
	vcs, err := extras.envelopeVCs(holder, ldverification.ProofTypeSecp256k1Recovery2020, issuanceDate)
	if err != nil {
		return err
	}
	signed, err := ldverification.SignVPWithCreatedString(vcs, priv, ldverification.SignVPOptions{
		Holder:                holder,
		VerificationMethod:    holder + "#blockchainAccountId",
		Challenge:             pinnedVPChallenge,
		Domain:                pinnedVPDomain,
		ExtraEnvelopeContexts: extras.contexts,
	}, pinnedCreated)
	if err != nil {
		return fmt.Errorf("SignVP: %w", err)
	}
	return writeFile(outDir, name, append(signed, '\n'))
}

// genEd25519VP signs a FulfillmentQuoteEnvelope under Ed25519Signature2020.
// Same RFC 8032 zero-seed key as genEd25519; holder is the Solana-style
// did:pkh from the base58 pubkey. RFC 8032 deterministic — the
// TS-generated counterpart MUST byte-match (pinned by the cross-language
// byte-identity test on both sides). issuanceDate is the pinned
// credential's issuanceDate (nil writes JSON null).
func genEd25519VP(outDir, name string, issuanceDate any, extras vpExtras) error {
	priv, holder := zeroSeedHolder()
	vcs, err := extras.envelopeVCs(holder, ldverification.ProofTypeEd25519Signature2020, issuanceDate)
	if err != nil {
		return err
	}
	signed, err := ldverification.SignVPEd25519WithCreatedString(vcs, priv, ldverification.SignVPEd25519Options{
		Holder:                holder,
		VerificationMethod:    holder + "#blockchainAccountId",
		Challenge:             pinnedVPChallenge,
		Domain:                pinnedVPDomain,
		ExtraEnvelopeContexts: extras.contexts,
		TextProof:             extras.text,
	}, pinnedCreated)
	if err != nil {
		return fmt.Errorf("SignVPEd25519: %w", err)
	}
	return writeFile(outDir, name, append(signed, '\n'))
}

// hardhatHolder is the secp256k1 VP signer: Hardhat account #0 and its
// did:pkh holder DID.
func hardhatHolder() (*ecdsa.PrivateKey, string, error) {
	keyBytes, err := hex.DecodeString(hardhatPrivKeyHex)
	if err != nil {
		return nil, "", fmt.Errorf("decode privkey: %w", err)
	}
	priv, err := crypto.ToECDSA(keyBytes)
	if err != nil {
		return nil, "", fmt.Errorf("ToECDSA: %w", err)
	}
	return priv, "did:pkh:eip155:1:" + strings.ToLower(crypto.PubkeyToAddress(priv.PublicKey).Hex()), nil
}

// zeroSeedHolder is the ed25519 VP signer: the RFC 8032 zero-seed key and
// its Solana-style did:pkh holder DID.
func zeroSeedHolder() (ed25519.PrivateKey, string) {
	var seed [32]byte
	priv := ed25519.NewKeyFromSeed(seed[:])
	return priv, "did:pkh:solana:devnet:" + base58.Encode(priv.Public().(ed25519.PublicKey))
}

// loadPREContext reads the canonical PaymentRequestEnvelope declaration
// context from the schema source and parses it for the ExtraEnvelopeContexts
// overlay. Path is relative to the FQ fixtures dir:
// fixtures → conformance → v1 → FulfillmentQuote → declarations →
// PaymentRequestEnvelope/v1/context.jsonld. Loading the canonical file (rather
// than embedding a copy) keeps the conformance overlay identical to what the
// the PRE builder + TS pre-builder use.
func loadPREContext(outDir string) (map[string]any, error) {
	path := filepath.Join(outDir, "..", "..", "..", "..", "PaymentRequestEnvelope", "v1", "context.jsonld")
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read PRE context %s: %w", path, err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("parse PRE context: %w", err)
	}
	return parsed, nil
}

// genSecp256k1PREVP signs a PaymentRequestEnvelope (the originator-side holder
// VP) under EcdsaSecp256k1RecoverySignature2020. Same shape as
// genSecp256k1VP but threads the declarationType-set seam —
// DeclarationType=PaymentRequestEnvelope, EnvelopeContextURL=PRE URL, and
// ExtraEnvelopeContexts overlaying the canonical PRE context. The TS verifier
// reads this with expectedDeclarationType + extraEnvelopeContexts and MUST
// accept it.
func genSecp256k1PREVP(outDir string) error {
	keyBytes, err := hex.DecodeString(hardhatPrivKeyHex)
	if err != nil {
		return fmt.Errorf("decode privkey: %w", err)
	}
	priv, err := crypto.ToECDSA(keyBytes)
	if err != nil {
		return fmt.Errorf("ToECDSA: %w", err)
	}
	address := strings.ToLower(crypto.PubkeyToAddress(priv.PublicKey).Hex())
	holder := "did:pkh:eip155:1:" + address

	vcs, err := pinnedVCsFor(holder, ldverification.ProofTypeSecp256k1Recovery2020, pinnedVCIssuanceDate)
	if err != nil {
		return err
	}

	preCtx, err := loadPREContext(outDir)
	if err != nil {
		return err
	}

	signed, err := ldverification.SignVPWithCreatedString(vcs, priv, ldverification.SignVPOptions{
		Holder:                holder,
		VerificationMethod:    holder + "#blockchainAccountId",
		Challenge:             pinnedVPChallenge,
		Domain:                pinnedVPDomain,
		DeclarationType:       preEnvelopeType,
		EnvelopeContextURL:    preContextURL,
		ExtraEnvelopeContexts: map[string]any{preContextURL: preCtx},
	}, pinnedCreated)
	if err != nil {
		return fmt.Errorf("SignVP (PRE): %w", err)
	}

	return writeFile(outDir, "secp256k1-go-pre-vp.json", append(signed, '\n'))
}

// genSecp256k1TypedPREVP signs the same PaymentRequestEnvelope as genSecp256k1PREVP, in the typed
// form a payer's wallet produces: the holder signature is over the EIP-712 digest of
// PaymentRequestEnvelopeProof{proofHash, docHash}. The TS verifier MUST accept it when told to
// accept that form, and refuse it otherwise.
func genSecp256k1TypedPREVP(outDir string) error {
	keyBytes, err := hex.DecodeString(hardhatPrivKeyHex)
	if err != nil {
		return fmt.Errorf("decode privkey: %w", err)
	}
	priv, err := crypto.ToECDSA(keyBytes)
	if err != nil {
		return fmt.Errorf("ToECDSA: %w", err)
	}
	signer, err := lddataintegrity.NewECDSASigner(priv)
	if err != nil {
		return err
	}
	address := strings.ToLower(crypto.PubkeyToAddress(priv.PublicKey).Hex())
	holder := "did:pkh:eip155:1:" + address

	vcs, err := pinnedVCsFor(holder, ldverification.ProofTypeSecp256k1Recovery2020, pinnedVCIssuanceDate)
	if err != nil {
		return err
	}
	preCtx, err := loadPREContext(outDir)
	if err != nil {
		return err
	}
	signed, err := ldverification.SignVPTypedWithSignerAndCreatedString(vcs, signer, ldverification.SignVPOptions{
		Holder:                holder,
		VerificationMethod:    holder + "#blockchainAccountId",
		Challenge:             pinnedVPChallenge,
		Domain:                pinnedVPDomain,
		DeclarationType:       preEnvelopeType,
		EnvelopeContextURL:    preContextURL,
		ExtraEnvelopeContexts: map[string]any{preContextURL: preCtx},
	}, pinnedCreated)
	if err != nil {
		return fmt.Errorf("SignVPTyped (PRE): %w", err)
	}
	return writeFile(outDir, "secp256k1-typed-go-pre-vp.json", append(signed, '\n'))
}

// sessionContractHolder is the contract wallet the contract-holder session fixture names as its
// holder. No key derives to it: the conformance tests stand in for it with a verifier that accepts
// a signature by Hardhat #0, as an EIP-1271 wallet whose authorised key that is would.
const sessionContractHolder = "did:pkh:eip155:1:0x000000000000000000000000000000000000c0de"

// genSecp256k1TypedSessionVP signs an undeclared session presentation in the typed form a key
// behind a typed-data policy signs: an EIP-712 signature by Hardhat #0 over
// AtumSessionPresentation{domain, challenge, holder, proofHash, docHash}. The holder is Hardhat #0's
// own account, or contractHolder when set. The TS verifier MUST accept it where it accepts that form
// (and, for the contract holder, where its contract verifier accepts Hardhat #0's signature), and
// refuse it otherwise.
func genSecp256k1TypedSessionVP(outDir, contractHolder, fileName string) error {
	keyBytes, err := hex.DecodeString(hardhatPrivKeyHex)
	if err != nil {
		return fmt.Errorf("decode privkey: %w", err)
	}
	priv, err := crypto.ToECDSA(keyBytes)
	if err != nil {
		return fmt.Errorf("ToECDSA: %w", err)
	}
	signer, err := lddataintegrity.NewECDSASigner(priv)
	if err != nil {
		return err
	}
	holder := "did:pkh:eip155:1:" + strings.ToLower(crypto.PubkeyToAddress(priv.PublicKey).Hex())
	if contractHolder != "" {
		holder = contractHolder
	}
	vcs, err := pinnedVCsFor(holder, ldverification.ProofTypeSecp256k1Recovery2020, pinnedVCIssuanceDate)
	if err != nil {
		return err
	}
	signed, err := ldverification.SignSessionPresentationTypedWithCreatedString(vcs, signer, ldverification.SignVPOptions{
		Holder:             holder,
		VerificationMethod: holder + "#blockchainAccountId",
		Challenge:          pinnedVPChallenge,
		Domain:             pinnedVPDomain,
	}, pinnedCreated)
	if err != nil {
		return fmt.Errorf("SignSessionPresentationTyped: %w", err)
	}
	return writeFile(outDir, fileName, append(signed, '\n'))
}

// genEd25519PREVP signs a PaymentRequestEnvelope under Ed25519Signature2020.
// RFC 8032 deterministic — the TS-generated counterpart MUST byte-match
// (pinned by TestConformance_Ed25519PREVPFixturesAreByteIdentical on both
// sides), which is the strongest proof the declarationType-set canonical form
// agrees across languages.
func genEd25519PREVP(outDir string, text bool) error {
	var seed [32]byte
	priv := ed25519.NewKeyFromSeed(seed[:])
	pub := priv.Public().(ed25519.PublicKey)
	pubBase58 := base58.Encode(pub)
	holder := "did:pkh:solana:devnet:" + pubBase58

	vcs, err := pinnedVCsFor(holder, ldverification.ProofTypeEd25519Signature2020, pinnedVCIssuanceDate)
	if err != nil {
		return err
	}

	preCtx, err := loadPREContext(outDir)
	if err != nil {
		return err
	}

	signed, err := ldverification.SignVPEd25519WithCreatedString(vcs, priv, ldverification.SignVPEd25519Options{
		Holder:                holder,
		VerificationMethod:    holder + "#blockchainAccountId",
		Challenge:             pinnedVPChallenge,
		Domain:                pinnedVPDomain,
		DeclarationType:       preEnvelopeType,
		EnvelopeContextURL:    preContextURL,
		ExtraEnvelopeContexts: map[string]any{preContextURL: preCtx},
		TextProof:             text,
	}, pinnedCreated)
	if err != nil {
		return fmt.Errorf("SignVPEd25519 (PRE): %w", err)
	}

	return writeFile(outDir, "ed25519-go-pre-vp"+textSuffix(text)+".json", append(signed, '\n'))
}

// genVCProofSecp256k1 signs vcBody under
// EcdsaSecp256k1RecoverySignature2020 with the pinned Hardhat key and
// writes it to outDir/name. Cross-language fixture: the TS verifier
// reads the file and verifies it via verifyVCProof + a mock resolver
// returning the JWK sidecar at vc-issuer-secp256k1.jwk.json.
//
// The issuer DID is `did:web:atumlabs.xyz` — same fixed value the
// existing VP fixtures embed (pinnedVCIssuer). The verificationMethod
// URL is `<issuerDID>#key-1`; the resolver MUST advertise that URL.
//
// Cross-language byte equality is NOT asserted for the secp256k1
// fixtures. The signature is deterministic today: go-ethereum's
// crypto.Sign and ethers' SigningKey.sign both derive the nonce per
// RFC 6979, so each file regenerates byte-identically and matches its
// TS counterpart. ECDSA promises no such equality across
// implementations, though, so each language generates its own and the
// other side verifies it and checks the recovered signer (see
// conformance/README.md, "Determinism invariants").
func genVCProofSecp256k1(outDir string, vcBody map[string]any, name string) error {
	keyBytes, err := hex.DecodeString(hardhatPrivKeyHex)
	if err != nil {
		return fmt.Errorf("decode privkey: %w", err)
	}
	priv, err := crypto.ToECDSA(keyBytes)
	if err != nil {
		return fmt.Errorf("ToECDSA: %w", err)
	}

	signed, err := ldverification.SignVCProofSecp256k1WithCreatedString(
		vcBody,
		priv,
		pinnedVCIssuer+"#key-1",
		"assertionMethod",
		pinnedVCIssuanceDate,
	)
	if err != nil {
		return fmt.Errorf("SignVCProofSecp256k1: %w", err)
	}
	return writeFixture(outDir, name, signed)
}

// genVCProofEd25519 signs vcBody under Ed25519Signature2020 with the
// RFC 8032 zero-seed key and writes it to outDir/name. Ed25519 IS
// deterministic — the TS counterpart MUST byte-match the relevant
// portions (proof.proofValue in particular).
func genVCProofEd25519(outDir string, vcBody map[string]any, name string) error {
	var seed [32]byte
	priv := ed25519.NewKeyFromSeed(seed[:])

	signed, err := ldverification.SignVCProofEd25519WithCreatedString(
		vcBody,
		priv,
		pinnedVCIssuer+"#key-1",
		"assertionMethod",
		pinnedVCIssuanceDate,
	)
	if err != nil {
		return fmt.Errorf("SignVCProofEd25519: %w", err)
	}
	return writeFixture(outDir, name, signed)
}

// buildPinnedVCBody returns the unsigned VC the two VC-proof generators
// share. Includes the known-to-atum context URL so the
// `KnownToAtumVerifiableCredential` type alias binds to a stable IRI in both
// json-gold and jsonld.js — this retired the cross-language
// divergence on unmapped type IRIs.
func buildPinnedVCBody() map[string]any {
	return map[string]any{
		"@context": []any{
			"https://www.w3.org/2018/credentials/v1",
			"https://schemas.atum.xyz/credentials/known-to-atum/v1",
		},
		"id":           "urn:uuid:vc-1737-conformance",
		"type":         []any{"VerifiableCredential", "KnownToAtumVerifiableCredential"},
		"issuer":       pinnedVCIssuer,
		"issuanceDate": pinnedVCIssuanceDate,
		"credentialSubject": map[string]any{
			"id":   "did:pkh:eip155:1:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
			"role": "settler",
		},
	}
}

// knownToAtumV2Fixtures are the credentials issued under the
// known-to-atum v2 context: one per role v2 adds. Each is signed under
// both cryptosuites, in each language, and verified by the other language.
// MUST match the TS generator's KNOWN_TO_ATUM_V2_FIXTURES.
var knownToAtumV2Fixtures = []knownToAtumV2Fixture{
	{name: "kta-v2-quote-awarder", role: "quoteAwarder"},
	{name: "kta-v2-merchant", role: "merchant"},
}

type knownToAtumV2Fixture struct {
	// name is the fixture file suffix, as in
	// secp256k1-go-vc-proof-<name>.json.
	name string
	role string
}

// genKnownToAtumV2VCProofs mints the two signed credentials for one
// known-to-atum v2 role, one per cryptosuite, through the v1 VC-proof
// generators, so they share the pinned keys, issuer and dates.
func genKnownToAtumV2VCProofs(outDir string, f knownToAtumV2Fixture) error {
	secpName := "secp256k1-go-vc-proof-" + f.name + ".json"
	if err := genVCProofSecp256k1(outDir, buildKnownToAtumV2VCBody(f.name, f.role), secpName); err != nil {
		return err
	}
	edName := "ed25519-go-vc-proof-" + f.name + ".json"
	return genVCProofEd25519(outDir, buildKnownToAtumV2VCBody(f.name, f.role), edName)
}

// buildKnownToAtumV2VCBody is the unsigned credential for a known-to-atum
// v2 role: the shape the issuer emits, with an expirationDate as every
// credential carries. MUST mirror the TS generator's
// buildKnownToAtumV2VCBody.
func buildKnownToAtumV2VCBody(name, role string) map[string]any {
	return map[string]any{
		"@context": []any{
			"https://www.w3.org/2018/credentials/v1",
			"https://schemas.atum.xyz/credentials/known-to-atum/v2",
		},
		"id":             "urn:uuid:vc-" + name + "-conformance",
		"type":           []any{"VerifiableCredential", "KnownToAtumVerifiableCredential"},
		"issuer":         pinnedVCIssuer,
		"issuanceDate":   pinnedVCIssuanceDate,
		"expirationDate": pinnedVCExpirationDate,
		"credentialSubject": map[string]any{
			"id":   "did:pkh:eip155:1:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
			"role": role,
		},
	}
}

func writeFixture(outDir, name string, signed map[string]any) error {
	body, err := json.Marshal(signed)
	if err != nil {
		return fmt.Errorf("marshal %s: %w", name, err)
	}
	return writeFile(outDir, name, append(body, '\n'))
}

// written counts the files the run writes, the JWK sidecars included. Every
// write goes through writeFile, so the summary line counts what the run
// actually wrote.
var written int

func writeFile(outDir, name string, body []byte) error {
	if err := os.WriteFile(filepath.Join(outDir, name), body, 0o644); err != nil {
		return fmt.Errorf("write %s: %w", name, err)
	}
	written++
	return nil
}

// genJWKSidecars writes the issuer-key JWK files the conformance tests
// load as the mock resolver's published key set. Single source of truth:
// one file per cryptosuite, shared by Go and TS verifiers (the keys
// themselves are pinned constants on both sides, so emitting the JWKs
// from the Go side is sufficient — the TS side reads the same files).
//
// Shape mirrors the DID document's verificationMethod[] entries the
// production did:web resolver returns: id + type + publicKeyJwk. The
// `vmSet` wrapper makes the loader plumbing trivial on either verifier
// side (read the file, parse, hand the slice to a mock resolver).
func genJWKSidecars(outDir string) error {
	// secp256k1 JWK from Hardhat account #0.
	keyBytes, err := hex.DecodeString(hardhatPrivKeyHex)
	if err != nil {
		return fmt.Errorf("decode privkey: %w", err)
	}
	priv, err := crypto.ToECDSA(keyBytes)
	if err != nil {
		return fmt.Errorf("ToECDSA: %w", err)
	}
	uncompressed := crypto.FromECDSAPub(&priv.PublicKey)
	if len(uncompressed) != 65 {
		return fmt.Errorf("expected 65-byte uncompressed pubkey, got %d", len(uncompressed))
	}
	x := uncompressed[1:33]
	y := uncompressed[33:65]

	secpSidecar := map[string]any{
		"$comment": "Conformance fixture — issuer JWK for the secp256k1-{go,ts}-vc-proof.json fixtures. Mirrors the publicKeyJwk entry the production did:web resolver returns for the pinned Hardhat issuer key.",
		"vmSet": []any{
			map[string]any{
				"id":   pinnedVCIssuer + "#key-1",
				"type": "JsonWebKey2020",
				"publicKeyJwk": map[string]any{
					"kty": "EC",
					"crv": "secp256k1",
					"x":   b64UrlNoPad(x),
					"y":   b64UrlNoPad(y),
				},
			},
		},
	}
	secpBytes, err := json.MarshalIndent(secpSidecar, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal secp sidecar: %w", err)
	}
	if err := writeFile(outDir, "vc-issuer-secp256k1.jwk.json", append(secpBytes, '\n')); err != nil {
		return err
	}

	// ed25519 JWK from the RFC 8032 zero-seed key.
	var seed [32]byte
	edPriv := ed25519.NewKeyFromSeed(seed[:])
	edPub := edPriv.Public().(ed25519.PublicKey)

	edSidecar := map[string]any{
		"$comment": "Conformance fixture — issuer JWK for the ed25519-{go,ts}-vc-proof.json fixtures. Pinned to the RFC 8032 zero-seed pubkey (deterministic across languages).",
		"vmSet": []any{
			map[string]any{
				"id":   pinnedVCIssuer + "#key-1",
				"type": "JsonWebKey2020",
				"publicKeyJwk": map[string]any{
					"kty": "OKP",
					"crv": "Ed25519",
					"x":   b64UrlNoPad(edPub),
				},
			},
		},
	}
	edBytes, err := json.MarshalIndent(edSidecar, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal ed25519 sidecar: %w", err)
	}
	return writeFile(outDir, "vc-issuer-ed25519.jwk.json", append(edBytes, '\n'))
}

func b64UrlNoPad(b []byte) string {
	return strings.TrimRight(base64.RawURLEncoding.EncodeToString(b), "=")
}

// pinnedVCsFor returns the canonical single-VC slice every VP fixture
// embeds. The VC's stub proof.type matches the outer VP cryptosuite so
// the VP's @context covers the term resolution during canonicalization.
// VerifyVP runs policy checks but does NOT crypto-verify the embedded
// VC — so the stub doesn't need a real signature here.
//
// The TS generator MUST produce a byte-identical VC slice (the
// ed25519-deterministic invariant only fires when both halves match).
//
// The type array declares the production-realistic shape
// (W3C `VerifiableCredential` + the Atum-specific `KnownToAtumVerifiableCredential`
// alias). The known-to-atum context URL in the @context array binds the
// alias to a stable IRI on both json-gold and jsonld.js, so both
// libraries emit the same canonical n-quad. Earlier, this fixture
// stripped to single-type form to dodge the cross-language divergence;
// that workaround is now removed.
//
// issuanceDate is the VC's issuanceDate member: pinnedVCIssuanceDate for
// the fixtures that verify, nil (JSON null) for the negative fixtures. The
// stub proof's created stays pinnedVCIssuanceDate either way.
func pinnedVCsFor(holder, cryptosuite string, issuanceDate any) ([]json.RawMessage, error) {
	vc := map[string]any{
		"@context": []any{
			ldverification.W3CVCV1ContextURL,
			"https://schemas.atum.xyz/credentials/known-to-atum/v1",
		},
		"id":           pinnedVCID,
		"type":         []any{"VerifiableCredential", "KnownToAtumVerifiableCredential"},
		"issuer":       pinnedVCIssuer,
		"issuanceDate": issuanceDate,
		"credentialSubject": map[string]any{
			"id":   holder,
			"role": "settler",
		},
		"proof": map[string]any{
			"type":               cryptosuite,
			"created":            pinnedVCIssuanceDate,
			"verificationMethod": pinnedVCIssuer + "#key-1",
			"proofPurpose":       "assertionMethod",
		},
	}
	raw, err := json.Marshal(vc)
	if err != nil {
		return nil, fmt.Errorf("marshal VC: %w", err)
	}
	return []json.RawMessage{raw}, nil
}

// The third-party credential in the pass-through fixtures. Its issuer is on
// no trust list and resolves nowhere, it expired before the conformance
// clock, and its subject is another account, so it fails every per-VC
// check; its type is an absolute IRI so both JSON-LD libraries expand it
// the same way. A verifier whose reserved set excludes that type must pass
// it through unchecked. MUST exactly mirror the TS generator's
// pinnedThirdPartyVC.
const (
	pinnedThirdPartyVCID      = "urn:uuid:8d3f6a2c-1b4e-4f7a-9c2d-5e6f7a8b9c0d"
	pinnedThirdPartyIssuer    = "did:web:unlisted-issuer.example"
	pinnedThirdPartyType      = "https://example.org/credentials#PartnerAttestationCredential"
	pinnedThirdPartySubject   = "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa"
	pinnedThirdPartyIssued    = "2026-01-02T00:00:00Z"
	pinnedThirdPartyExpiresAt = "2026-02-01T00:00:00Z"
)

func pinnedThirdPartyVC(cryptosuite string) (json.RawMessage, error) {
	vc := map[string]any{
		"@context": []any{
			ldverification.W3CVCV1ContextURL,
			"https://schemas.atum.xyz/credentials/known-to-atum/v1",
		},
		"id":             pinnedThirdPartyVCID,
		"type":           []any{"VerifiableCredential", pinnedThirdPartyType},
		"issuer":         pinnedThirdPartyIssuer,
		"issuanceDate":   pinnedThirdPartyIssued,
		"expirationDate": pinnedThirdPartyExpiresAt,
		"credentialSubject": map[string]any{
			"id":   pinnedThirdPartySubject,
			"role": "partner",
		},
		"proof": map[string]any{
			"type":               cryptosuite,
			"created":            pinnedThirdPartyIssued,
			"verificationMethod": pinnedThirdPartyIssuer + "#key-1",
			"proofPurpose":       "assertionMethod",
		},
	}
	return json.Marshal(vc)
}

// thirdPartyVCs adds the third-party credential to a pass-through fixture.
func thirdPartyVCs(cryptosuite string) func(string) ([]json.RawMessage, error) {
	return func(string) ([]json.RawMessage, error) {
		third, err := pinnedThirdPartyVC(cryptosuite)
		if err != nil {
			return nil, fmt.Errorf("marshal third-party VC: %w", err)
		}
		return []json.RawMessage{third}, nil
	}
}

// reservedSpellings are the reserved-type spelling fixtures: the pinned
// Known-to-Atum credential followed by a credential from an issuer on no
// trust list whose type is the reserved type in another JSON-LD spelling, a
// short name no context defines, no type at all, or whose nested status
// entry has a type no context defines; or whose subject or issuer object
// names the credential's own id with the reserved type. Its dates are valid
// and, but for the subject-merge fixture, its subject is the holder. It must
// be checked rather than passed through. extra holds members set on the
// credential, replacing any the base shape has. MUST exactly mirror the TS
// generator's RESERVED_SPELLINGS.
var reservedSpellings = []struct {
	name    string
	context []any
	types   []any
	extra   map[string]any
}{
	{"iri", []any{ldverification.W3CVCV1ContextURL, "https://schemas.atum.xyz/credentials/known-to-atum/v1"},
		[]any{"VerifiableCredential", "https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential"}, nil},
	{"compact", []any{ldverification.W3CVCV1ContextURL, "https://schemas.atum.xyz/credentials/known-to-atum/v1"},
		[]any{"VerifiableCredential", "kta:KnownToAtumVerifiableCredential"}, nil},
	{"compact-no-context", []any{ldverification.W3CVCV1ContextURL},
		[]any{"VerifiableCredential", "kta:KnownToAtumVerifiableCredential"}, nil},
	{"undefined", []any{ldverification.W3CVCV1ContextURL, "https://schemas.atum.xyz/credentials/known-to-atum/v1"},
		[]any{"VerifiableCredential", "PartnerAttestationCredential"}, nil},
	{"empty", []any{ldverification.W3CVCV1ContextURL, "https://schemas.atum.xyz/credentials/known-to-atum/v1"},
		[]any{}, nil},
	// Every type the credential declares resolves; its status entry's type
	// is a short name no context defines.
	{"nested-undefined", []any{ldverification.W3CVCV1ContextURL, "https://schemas.atum.xyz/credentials/known-to-atum/v1"},
		[]any{"VerifiableCredential", pinnedThirdPartyType},
		map[string]any{"credentialStatus": map[string]any{"id": "https://example.org/status/1#0", "type": "StatusList2021Entry"}}},
	// Every type the credential declares resolves and none is reserved; a
	// nested node naming the credential's own id carries the Known-to-Atum
	// type, which JSON-LD merges into the credential.
	{"subject-merge", []any{ldverification.W3CVCV1ContextURL, "https://schemas.atum.xyz/credentials/known-to-atum/v1"},
		[]any{"VerifiableCredential", pinnedThirdPartyType},
		map[string]any{"credentialSubject": map[string]any{"id": pinnedSpelledVCID, "type": "https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential"}}},
	{"issuer-merge", []any{ldverification.W3CVCV1ContextURL, "https://schemas.atum.xyz/credentials/known-to-atum/v1"},
		[]any{"VerifiableCredential", pinnedThirdPartyType},
		map[string]any{"issuer": map[string]any{"id": pinnedSpelledVCID, "type": "https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential"}}},
}

const (
	pinnedSpelledVCID     = "urn:uuid:3c6b9e1a-7d2f-4b8e-9a1c-2e4f6a8b0c1d"
	pinnedSpelledVCIssuer = "did:web:impersonator.example"
)

// spelledVCs adds the spelled credential, with the extra members, to a
// reserved-spelling fixture.
func spelledVCs(context, types []any, extra map[string]any) func(string) ([]json.RawMessage, error) {
	return func(holder string) ([]json.RawMessage, error) {
		vc := map[string]any{
			"@context":     context,
			"id":           pinnedSpelledVCID,
			"type":         types,
			"issuer":       pinnedSpelledVCIssuer,
			"issuanceDate": pinnedVCIssuanceDate,
			"credentialSubject": map[string]any{
				"id":   holder,
				"role": "settler",
			},
			"proof": map[string]any{
				"type":               ldverification.ProofTypeSecp256k1Recovery2020,
				"created":            pinnedVCIssuanceDate,
				"verificationMethod": pinnedSpelledVCIssuer + "#key-1",
				"proofPurpose":       "assertionMethod",
			},
		}
		for k, v := range extra {
			vc[k] = v
		}
		spelled, err := json.Marshal(vc)
		if err != nil {
			return nil, fmt.Errorf("marshal spelled VC: %w", err)
		}
		return []json.RawMessage{spelled}, nil
	}
}

// The partner-context fixtures carry a credential under a partner's own
// JSON-LD context, which a verifier reads only when the caller supplies it
// (VerifyVPOptions.ExtraCredentialContexts). The context documents are the
// two *-context.jsonld files beside the fixtures, read by both generators and
// both conformance suites. MUST exactly mirror the TS generator.
const (
	partnerContextURL            = "https://partner.example/credentials/v1"
	partnerContextFile           = "partner-credentials-v1-context.jsonld"
	partnerMembershipContextURL  = "https://partner.example/membership/v1"
	partnerMembershipContextFile = "partner-membership-v1-context.jsonld"
	partnerTypeAliasContextURL   = "https://partner.example/type-alias/v1"
	partnerTypeAliasContextFile  = "partner-type-alias-v1-context.jsonld"
)

// partnerAttestationVC is a partner credential under its own context, from
// an issuer on no trust list, expired before the conformance clock and about
// another account: a verifier with that context supplied passes it through.
func partnerAttestationVC(string) map[string]any {
	return map[string]any{
		"@context":       []any{ldverification.W3CVCV1ContextURL, partnerContextURL},
		"id":             "urn:uuid:7f1e2d3c-4b5a-4c6d-8e9f-0a1b2c3d4e5f",
		"type":           []any{"VerifiableCredential", "PartnerAttestationCredential"},
		"issuer":         pinnedThirdPartyIssuer,
		"issuanceDate":   pinnedThirdPartyIssued,
		"expirationDate": pinnedThirdPartyExpiresAt,
		"credentialSubject": map[string]any{
			"id":        pinnedThirdPartySubject,
			"riskScore": "low",
		},
		"proof": map[string]any{
			"type":               ldverification.ProofTypeSecp256k1Recovery2020,
			"created":            pinnedThirdPartyIssued,
			"verificationMethod": pinnedThirdPartyIssuer + "#key-1",
			"proofPurpose":       "assertionMethod",
		},
	}
}

// partnerMembershipVC is typed with the partner membership context's term
// for the reserved type's IRI, from an issuer on no trust list, about the
// holder and valid by date: only the issuer check can refuse it.
func partnerMembershipVC(holder string) map[string]any {
	return map[string]any{
		"@context":          []any{ldverification.W3CVCV1ContextURL, partnerMembershipContextURL},
		"id":                "urn:uuid:2b4d6f8a-1c3e-4a5b-9d7f-6e8c0a2b4d6f",
		"type":              []any{"VerifiableCredential", "PartnerMembershipCredential"},
		"issuer":            pinnedSpelledVCIssuer,
		"issuanceDate":      pinnedVCIssuanceDate,
		"credentialSubject": map[string]any{"id": holder},
		"proof": map[string]any{
			"type":               ldverification.ProofTypeSecp256k1Recovery2020,
			"created":            pinnedVCIssuanceDate,
			"verificationMethod": pinnedSpelledVCIssuer + "#key-1",
			"proofPurpose":       "assertionMethod",
		},
	}
}

// partnerTypeAliasVC declares only VerifiableCredential in `type`, and the
// Known-to-Atum type's IRI in a member the partner type-alias context maps to
// @type. From an issuer on no trust list, about the holder and valid by date:
// only the issuer check can refuse it.
func partnerTypeAliasVC(holder string) map[string]any {
	return map[string]any{
		"@context":          []any{ldverification.W3CVCV1ContextURL, partnerTypeAliasContextURL},
		"id":                "urn:uuid:4e6a8c0b-2d4f-4b6a-8c0e-1f3a5c7e9b2d",
		"type":              []any{"VerifiableCredential"},
		"vctype":            "https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential",
		"issuer":            pinnedSpelledVCIssuer,
		"issuanceDate":      pinnedVCIssuanceDate,
		"credentialSubject": map[string]any{"id": holder},
		"proof": map[string]any{
			"type":               ldverification.ProofTypeSecp256k1Recovery2020,
			"created":            pinnedVCIssuanceDate,
			"verificationMethod": pinnedSpelledVCIssuer + "#key-1",
			"proofPurpose":       "assertionMethod",
		},
	}
}

// partnerFixtures are the partner-context fixtures, each written as
// secp256k1-go-vp-<name>.json. MUST exactly mirror the TS generator's
// PARTNER_FIXTURES.
var partnerFixtures = []partnerFixture{
	{"partner-context", partnerContextURL, partnerContextFile, partnerAttestationVC},
	{"partner-alias", partnerMembershipContextURL, partnerMembershipContextFile, partnerMembershipVC},
	{"partner-type-alias", partnerTypeAliasContextURL, partnerTypeAliasContextFile, partnerTypeAliasVC},
}

type partnerFixture struct {
	name, contextURL, contextFile string
	build                         func(holder string) map[string]any
}

// partnerExtras adds pf's credential to the envelope, canonicalized with the
// partner context read from pf.contextFile.
func partnerExtras(outDir string, pf partnerFixture) (vpExtras, error) {
	raw, err := os.ReadFile(filepath.Join(outDir, pf.contextFile))
	if err != nil {
		return vpExtras{}, fmt.Errorf("read %s: %w", pf.contextFile, err)
	}
	var partnerCtx any
	if err := json.Unmarshal(raw, &partnerCtx); err != nil {
		return vpExtras{}, fmt.Errorf("parse %s: %w", pf.contextFile, err)
	}
	return vpExtras{
		vcs: func(holder string) ([]json.RawMessage, error) {
			partner, err := json.Marshal(pf.build(holder))
			if err != nil {
				return nil, fmt.Errorf("marshal partner VC: %w", err)
			}
			return []json.RawMessage{partner}, nil
		},
		contexts: map[string]any{pf.contextURL: partnerCtx},
	}, nil
}

// resolveOutDir walks up from the binary's current working directory to
// locate the `schemas/declarations/FulfillmentQuote/v1/conformance/fixtures`
// dir. Walking rather than hardcoding so the generator works whether it's
// invoked from the package, from the repo root via go run, or from a
// Makefile target.
func resolveOutDir() (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	const rel = "schemas/declarations/FulfillmentQuote/v1/conformance/fixtures"
	for dir := cwd; dir != "/" && dir != "."; dir = filepath.Dir(dir) {
		if info, err := os.Stat(filepath.Join(dir, rel)); err == nil && info.IsDir() {
			return filepath.Join(dir, rel), nil
		}
	}
	return "", fmt.Errorf("could not locate %s relative to cwd %s", rel, cwd)
}

func die(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}

// The partner fixtures: a credential under a partner's own context, signed by
// the pinned issuer key with that context supplied, alone and inside a
// PaymentRequestEnvelope. Its subject is the holder and it is valid at the
// conformance clock, so a verifier with no reserved set checks it and accepts
// it. riskScore is a term the partner context defines, so the signatures
// cover it. MUST exactly mirror the TS generator's genPartnerFixtures.
const (
	pinnedPartnerVCID             = "urn:uuid:vc-partner-conformance"
	pinnedPartnerVCExpirationDate = "2027-01-01T00:00:00Z"
)

func buildPartnerVCBody(subject string) map[string]any {
	return map[string]any{
		"@context":       []any{ldverification.W3CVCV1ContextURL, partnerContextURL},
		"id":             pinnedPartnerVCID,
		"type":           []any{"VerifiableCredential", "PartnerAttestationCredential"},
		"issuer":         pinnedVCIssuer,
		"issuanceDate":   pinnedVCIssuanceDate,
		"expirationDate": pinnedPartnerVCExpirationDate,
		"credentialSubject": map[string]any{
			"id":        subject,
			"riskScore": "low",
		},
	}
}

// genPartnerFixtures writes <suite>-go-vc-proof-partner.json, the credential
// about the secp256k1 holder, and <suite>-go-pre-vp-partner.json, the suite's
// holder presenting a credential about itself.
func genPartnerFixtures(outDir, suite string) error {
	raw, err := os.ReadFile(filepath.Join(outDir, partnerContextFile))
	if err != nil {
		return fmt.Errorf("read %s: %w", partnerContextFile, err)
	}
	var partnerCtx any
	if err := json.Unmarshal(raw, &partnerCtx); err != nil {
		return fmt.Errorf("parse %s: %w", partnerContextFile, err)
	}
	contexts := map[string]any{partnerContextURL: partnerCtx}
	preCtx, err := loadPREContext(outDir)
	if err != nil {
		return err
	}
	secpPriv, secpHolder, err := hardhatHolder()
	if err != nil {
		return err
	}
	edPriv, edHolder := zeroSeedHolder()
	opts := ldverification.SignVCProofOptions{
		VerificationMethod:      pinnedVCIssuer + "#key-1",
		ProofPurpose:            "assertionMethod",
		Created:                 pinnedVCIssuanceDate,
		ExtraCredentialContexts: contexts,
	}
	signVC := func(subject string) (map[string]any, error) {
		if suite == ldverification.ProofTypeSecp256k1Recovery2020 {
			return ldverification.SignVCProofSecp256k1WithOptions(buildPartnerVCBody(subject), secpPriv, opts)
		}
		return ldverification.SignVCProofEd25519WithOptions(buildPartnerVCBody(subject), edPriv, opts)
	}
	prefix := "secp256k1"
	holder := secpHolder
	if suite == ldverification.ProofTypeEd25519Signature2020 {
		prefix, holder = "ed25519", edHolder
	}

	alone, err := signVC(secpHolder)
	if err != nil {
		return err
	}
	if err := writeFixture(outDir, prefix+"-go-vc-proof-partner.json", alone); err != nil {
		return err
	}

	presented, err := signVC(holder)
	if err != nil {
		return err
	}
	partnerVC, err := json.Marshal(presented)
	if err != nil {
		return fmt.Errorf("marshal partner VC: %w", err)
	}
	vcs, err := pinnedVCsFor(holder, suite, pinnedVCIssuanceDate)
	if err != nil {
		return err
	}
	vcs = append(vcs, partnerVC)
	envelopeContexts := map[string]any{preContextURL: preCtx, partnerContextURL: partnerCtx}
	var signed []byte
	if suite == ldverification.ProofTypeSecp256k1Recovery2020 {
		signed, err = ldverification.SignVPWithCreatedString(vcs, secpPriv, ldverification.SignVPOptions{
			Holder:                holder,
			VerificationMethod:    holder + "#blockchainAccountId",
			Challenge:             pinnedVPChallenge,
			Domain:                pinnedVPDomain,
			DeclarationType:       preEnvelopeType,
			EnvelopeContextURL:    preContextURL,
			ExtraEnvelopeContexts: envelopeContexts,
		}, pinnedCreated)
	} else {
		signed, err = ldverification.SignVPEd25519WithCreatedString(vcs, edPriv, ldverification.SignVPEd25519Options{
			Holder:                holder,
			VerificationMethod:    holder + "#blockchainAccountId",
			Challenge:             pinnedVPChallenge,
			Domain:                pinnedVPDomain,
			DeclarationType:       preEnvelopeType,
			EnvelopeContextURL:    preContextURL,
			ExtraEnvelopeContexts: envelopeContexts,
		}, pinnedCreated)
	}
	if err != nil {
		return fmt.Errorf("sign partner PRE: %w", err)
	}
	return writeFile(outDir, prefix+"-go-pre-vp-partner.json", append(signed, '\n'))
}
