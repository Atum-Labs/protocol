package ldverification

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	lddataintegrity "github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go"
)

// Reserved and pass-through credentials (VerifyVPOptions.ReservedVCTypes).
//
// A presentation carries credentials to counterparties, who decide whom
// they trust as an issuer. Only reserved types (ReservedVCTypes together
// with RequiredVCTypes) are gated on the verifier's trusted issuers; any
// other credential is passed through untouched and returned in
// PassThroughClaims.

const (
	reservedTrustedIssuer = "did:web:atumlabs.test"
	thirdPartyIssuer      = "did:web:unlisted-issuer.example"
	// An absolute IRI, so the type resolves under any context. A short
	// name no loaded context defines can't be resolved and is checked,
	// not passed through (see TestVerifyVP_ReservedTypeSpellings_AreChecked).
	thirdPartyType = "https://example.org/credentials#PartnerAttestationCredential"
	// An issuer on no trust list, presenting credentials about the holder
	// that are valid by date, so only the issuer check can refuse them.
	impostorIssuer = "did:web:impersonator.example"
)

// assertCheckedNotPassedThrough asserts the envelope's
// verifiableCredential[1] is checked, not passed through: with only
// trustedIssuer trusted it is refused on its issuer, and trusting
// impostorIssuer too makes the same envelope verify with both credentials
// checked, so the refusal came from the issuer check on a checked
// credential. opts.IsIssuerTrusted is overwritten.
func assertCheckedNotPassedThrough(t *testing.T, envelope []byte, opts VerifyVPOptions, trustedIssuer string) {
	t.Helper()
	opts.IsIssuerTrusted = strictTrust(trustedIssuer)
	_, err := VerifyVP(envelope, opts)
	if !errors.Is(err, ErrVPIssuerNotTrusted) || !strings.Contains(err.Error(), "verifiableCredential[1]") {
		t.Fatalf("VerifyVP: want ErrVPIssuerNotTrusted on verifiableCredential[1], got %v", err)
	}
	opts.IsIssuerTrusted = func(d string) (bool, bool) { return d == trustedIssuer || d == impostorIssuer, true }
	res, err := VerifyVP(envelope, opts)
	if err != nil {
		t.Fatalf("VerifyVP with %s trusted too: %v", impostorIssuer, err)
	}
	if len(res.AttestedClaims) != 2 || len(res.PassThroughClaims) != 0 {
		t.Fatalf("got %d attested and %d passed through, want both credentials checked", len(res.AttestedClaims), len(res.PassThroughClaims))
	}
}

// assertPassedThrough asserts res attests exactly the envelope's
// verifiableCredential[0] and passes verifiableCredential[1] through,
// byte-identical to the wire.
func assertPassedThrough(t *testing.T, envelope []byte, res VPResult) {
	t.Helper()
	if len(res.AttestedClaims) != 1 || !bytes.Equal(res.AttestedClaims[0], wireVC(t, envelope, 0)) {
		t.Fatalf("AttestedClaims = %d entries, want exactly verifiableCredential[0]", len(res.AttestedClaims))
	}
	if len(res.PassThroughClaims) != 1 || !bytes.Equal(res.PassThroughClaims[0], wireVC(t, envelope, 1)) {
		t.Fatalf("PassThroughClaims = %d entries, want verifiableCredential[1] byte-identical:\n got %s\nwant %s",
			len(res.PassThroughClaims), res.PassThroughClaims, wireVC(t, envelope, 1))
	}
}

// guardResolver resolves only the trusted issuer and fails the test the
// moment any other issuer reaches it: a pass-through credential's issuer
// must never be resolved.
type guardResolver struct {
	t     *testing.T
	inner *mockResolver
}

func (r *guardResolver) Resolve(ctx context.Context, issuerDID string) (VerificationMethodSet, error) {
	if issuerDID != r.inner.issuerDID {
		r.t.Fatalf("issuer %q reached the resolver; a pass-through credential must never be resolved", issuerDID)
	}
	return r.inner.Resolve(ctx, issuerDID)
}

// thirdPartyVCForTest is a credential from an issuer that isn't trusted
// and can't be resolved, deliberately invalid by every per-VC check: it
// expired before the fixture clock, and its subject is another account.
// Its proof is a stub that no resolver could verify.
func thirdPartyVCForTest(t *testing.T, types []string) json.RawMessage {
	t.Helper()
	expired := mustTimeNoT("2026-02-01T00:00:00Z")
	vc := buildFixtureVC(
		thirdPartyIssuer,
		mustTimeNoT("2026-01-01T00:00:00Z"),
		&expired,
		types,
		"did:pkh:eip155:1:0xdeadbeef00000000000000000000000000000002",
		ProofTypeSecp256k1Recovery2020,
	)
	raw, err := json.Marshal(vc)
	if err != nil {
		t.Fatalf("marshal third-party VC: %v", err)
	}
	return raw
}

// wireVC returns verifiableCredential[i] exactly as it sits on the wire.
func wireVC(t *testing.T, envelope []byte, i int) json.RawMessage {
	t.Helper()
	var env struct {
		VerifiableCredential []json.RawMessage `json:"verifiableCredential"`
	}
	if err := json.Unmarshal(envelope, &env); err != nil {
		t.Fatalf("parse envelope: %v", err)
	}
	if i >= len(env.VerifiableCredential) {
		t.Fatalf("envelope carries %d credentials, want index %d", len(env.VerifiableCredential), i)
	}
	return env.VerifiableCredential[i]
}

// strictReservedOpts is happyOpts (RequiredVCTypes = KnownToAtum) with
// issuer trust strict on the one trusted issuer and VC-proof verification
// wired through a resolver that only knows that issuer.
func strictReservedOpts(t *testing.T, holderDID string, issuerPrivKey *mockResolver) VerifyVPOptions {
	opts := happyOpts(holderDID)
	opts.IsIssuerTrusted = strictTrust(reservedTrustedIssuer)
	opts.VerifyVCProofs = &guardResolver{t: t, inner: issuerPrivKey}
	opts.Context = context.Background()
	return opts
}

// A Known-to-Atum credential from the trusted issuer plus a third-party
// credential from an issuer that is neither trusted nor resolvable, and
// is expired and about another account: the presentation verifies under
// strict issuer trust with VC-proof verification wired. The third-party
// credential is returned byte-identical in PassThroughClaims, never in
// AttestedClaims, and records no issuer-trust observation.
func TestVerifyVP_UnreservedVC_PassedThroughUnchecked(t *testing.T) {
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)

	trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
	third := thirdPartyVCForTest(t, []string{"VerifiableCredential", thirdPartyType})
	envelope := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, third})

	resolver := &mockResolver{issuerDID: reservedTrustedIssuer, vmSet: issuerVMSet(t, issuerPriv, reservedTrustedIssuer)}
	res, err := VerifyVP(envelope, strictReservedOpts(t, holderDID, resolver))
	if err != nil {
		t.Fatalf("VerifyVP refused a presentation over an unreserved third-party credential: %v", err)
	}
	assertPassedThrough(t, envelope, res)
	if len(res.IssuerTrustObservations) != 0 {
		t.Fatalf("IssuerTrustObservations = %+v, want none: a pass-through credential's issuer isn't judged", res.IssuerTrustObservations)
	}
}

// The impersonator: a credential claiming the reserved type from an issuer
// outside the trust list is refused under strict, whatever else rides with
// it.
func TestVerifyVP_ReservedTypeFromUnknownIssuer_Refused(t *testing.T) {
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	impostorPriv := newSecpKey(t)

	forged := mintTrustedVCForSubject(t, impostorPriv, impostorIssuer, holderDID)
	envelope := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{forged})

	opts := happyOpts(holderDID)
	opts.IsIssuerTrusted = strictTrust(reservedTrustedIssuer)
	_, err := VerifyVP(envelope, opts)
	if !errors.Is(err, ErrVPIssuerNotTrusted) {
		t.Fatalf("VerifyVP: want ErrVPIssuerNotTrusted for a reserved credential from an unlisted issuer, got %v", err)
	}
}

// A pass-through credential never satisfies RequiredVCTypes: a presentation
// carrying only third-party credentials is refused for the missing type.
func TestVerifyVP_UnreservedVC_DoesNotSatisfyRequiredVCTypes(t *testing.T) {
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)

	third := thirdPartyVCForTest(t, []string{"VerifiableCredential", thirdPartyType})
	envelope := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{third})

	opts := happyOpts(holderDID)
	opts.IsIssuerTrusted = strictTrust(reservedTrustedIssuer)
	_, err := VerifyVP(envelope, opts)
	if !errors.Is(err, ErrVPMissingRequiredVCType) {
		t.Fatalf("VerifyVP: want ErrVPMissingRequiredVCType, got %v", err)
	}
}

// ReservedVCTypes adds to RequiredVCTypes: listing the third-party type
// makes that credential walk every check, so its expiry refuses the
// presentation even though the caller only requires Known-to-Atum.
func TestVerifyVP_ExplicitReservedType_IsChecked(t *testing.T) {
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)

	trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
	third := thirdPartyVCForTest(t, []string{"VerifiableCredential", thirdPartyType})
	envelope := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, third})

	resolver := &mockResolver{issuerDID: reservedTrustedIssuer, vmSet: issuerVMSet(t, issuerPriv, reservedTrustedIssuer)}
	opts := happyOpts(holderDID)
	opts.IsIssuerTrusted = strictTrust(reservedTrustedIssuer)
	opts.VerifyVCProofs = resolver
	opts.ReservedVCTypes = []string{thirdPartyType}
	_, err := VerifyVP(envelope, opts)
	if err == nil {
		t.Fatal("VerifyVP accepted a reserved-type credential that fails its checks")
	}
	if !strings.Contains(err.Error(), "verifiableCredential[1]") {
		t.Fatalf("want the error to name verifiableCredential[1], got %v", err)
	}
}

// With neither ReservedVCTypes nor RequiredVCTypes set there is no reserved
// set, and every credential walks every check: the expired third-party
// credential refuses the presentation.
func TestVerifyVP_NoReservedSet_ChecksEveryVC(t *testing.T) {
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)

	trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
	third := thirdPartyVCForTest(t, []string{"VerifiableCredential", thirdPartyType})
	envelope := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, third})

	opts := happyOpts(holderDID)
	opts.RequiredVCTypes = nil
	opts.IsIssuerTrusted = strictTrust(reservedTrustedIssuer)
	res, err := VerifyVP(envelope, opts)
	if err == nil {
		t.Fatalf("VerifyVP passed every credential through with no reserved set: %d attested, %d passed through",
			len(res.AttestedClaims), len(res.PassThroughClaims))
	}
	if !strings.Contains(err.Error(), "verifiableCredential[1]") {
		t.Fatalf("want the error to name verifiableCredential[1], got %v", err)
	}
}

// A third-party credential that declares the reserved type alongside its
// own is reserved, so it walks every check: a credential can't dodge the
// trust list by adding types.
func TestVerifyVP_VCDeclaringReservedTypeAmongOthers_IsChecked(t *testing.T) {
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)

	trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
	smuggled := thirdPartyVCForTest(t, []string{"VerifiableCredential", thirdPartyType, "KnownToAtumVerifiableCredential"})
	envelope := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, smuggled})

	opts := happyOpts(holderDID)
	opts.IsIssuerTrusted = strictTrust(reservedTrustedIssuer)
	_, err := VerifyVP(envelope, opts)
	if err == nil {
		t.Fatal("VerifyVP passed through a credential that declares a reserved type")
	}
	if !strings.Contains(err.Error(), "verifiableCredential[1]") {
		t.Fatalf("want the error to name verifiableCredential[1], got %v", err)
	}
}

// knownToAtumTypeIRI is the IRI the known-to-atum context maps
// KnownToAtumVerifiableCredential to.
const knownToAtumTypeIRI = "https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential"

// spelledVCForTest is a credential from issuer about subject, valid by date,
// with the given @context and types. Its proof is a stub: these tests don't
// wire VC-proof verification, so only the policy checks decide.
func spelledVCForTest(t *testing.T, issuer, subject string, ctx []any, types []string) json.RawMessage {
	t.Helper()
	vc := buildFixtureVC(issuer, mustTimeNoT("2026-01-01T00:00:00Z"), nil, types, subject, ProofTypeSecp256k1Recovery2020)
	vc["@context"] = ctx
	raw, err := json.Marshal(vc)
	if err != nil {
		t.Fatalf("marshal VC: %v", err)
	}
	return raw
}

// Every JSON-LD spelling of the reserved type, and a type nothing defines,
// is checked: from an issuer outside the trust list it refuses the
// presentation under strict trust. Trusting that issuer as well makes the
// same presentation verify with the credential in AttestedClaims, so the
// refusal came from the issuer check on a checked credential, not from
// anything else.
//
// An inline context object can't alias the IRI: canonicalization admits
// only context URLs and refuses the whole presentation first. A context
// that aliases it can only be one the caller supplies, covered by
// TestVerifyVP_SuppliedContextAliasingReservedType_IsChecked.
func TestVerifyVP_ReservedTypeSpellings_AreChecked(t *testing.T) {
	const (
		w3c    = "https://www.w3.org/2018/credentials/v1"
		ktaCtx = "https://schemas.atum.xyz/credentials/known-to-atum/v1"
	)
	cases := []struct {
		name  string
		ctx   []any
		types []string
	}{
		{"the full IRI", []any{w3c, ktaCtx}, []string{"VerifiableCredential", knownToAtumTypeIRI}},
		{"the kta: compact form", []any{w3c, ktaCtx}, []string{"VerifiableCredential", "kta:KnownToAtumVerifiableCredential"}},
		{"the kta: form without the known-to-atum context", []any{w3c}, []string{"VerifiableCredential", "kta:KnownToAtumVerifiableCredential"}},
		{"a short name no context defines", []any{w3c, ktaCtx}, []string{"VerifiableCredential", "PartnerAttestationCredential"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			holderPriv := newSecpKey(t)
			holderDID := holderDIDForKey(holderPriv)
			issuerPriv := newSecpKey(t)

			trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
			spelled := spelledVCForTest(t, impostorIssuer, holderDID, c.ctx, c.types)
			envelope := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, spelled})
			assertCheckedNotPassedThrough(t, envelope, happyOpts(holderDID), reservedTrustedIssuer)
		})
	}
}

// The reserved set is ReservedVCTypes together with RequiredVCTypes: listing
// another type in ReservedVCTypes keeps the required type reserved, so a
// Known-to-Atum credential from an issuer outside the trust list beside
// Atum's is still checked and refused.
func TestVerifyVP_ReservedVCTypesKeepsRequiredTypesReserved(t *testing.T) {
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)

	trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
	foreign := spelledVCForTest(t, impostorIssuer, holderDID,
		[]any{"https://www.w3.org/2018/credentials/v1", lddataintegrity.KnownToAtumV1ContextURL},
		[]string{"VerifiableCredential", "KnownToAtumVerifiableCredential"})
	envelope := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, foreign})

	opts := happyOpts(holderDID)
	opts.IsIssuerTrusted = strictTrust(reservedTrustedIssuer)
	opts.ReservedVCTypes = []string{thirdPartyType}
	_, err := VerifyVP(envelope, opts)
	if !errors.Is(err, ErrVPIssuerNotTrusted) || !strings.Contains(err.Error(), "verifiableCredential[1]") {
		t.Fatalf("VerifyVP: want ErrVPIssuerNotTrusted on verifiableCredential[1], got %v", err)
	}
}

// PassThroughClaims holds the credential exactly as it sits on the wire,
// whitespace included, never a re-marshal. The holder signature covers the
// canonical form, so the indented envelope still verifies.
func TestVerifyVP_PassThroughClaims_AreTheWireBytes(t *testing.T) {
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)

	trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
	third := thirdPartyVCForTest(t, []string{"VerifiableCredential", thirdPartyType})
	compact := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, third})
	var indented bytes.Buffer
	if err := json.Indent(&indented, compact, "", "    "); err != nil {
		t.Fatalf("indent envelope: %v", err)
	}
	envelope := indented.Bytes()

	resolver := &mockResolver{issuerDID: reservedTrustedIssuer, vmSet: issuerVMSet(t, issuerPriv, reservedTrustedIssuer)}
	res, err := VerifyVP(envelope, strictReservedOpts(t, holderDID, resolver))
	if err != nil {
		t.Fatalf("VerifyVP(indented): %v", err)
	}
	want := wireVC(t, envelope, 1)
	if !bytes.Contains(want, []byte("\n    ")) {
		t.Fatalf("the wire credential isn't indented, so this proves nothing: %s", want)
	}
	if len(res.PassThroughClaims) != 1 || !bytes.Equal(res.PassThroughClaims[0], want) {
		t.Fatalf("PassThroughClaims isn't the wire bytes:\n got %s\nwant %s", res.PassThroughClaims, want)
	}
}

// A pass-through credential's issuer isn't judged at all, so in audit mode
// it records no IssuerTrustObservation. A checked credential from the same
// kind of issuer does, which shows the audit path is live.
func TestVerifyVP_PassThroughVC_RecordsNoAuditObservation(t *testing.T) {
	audit := func(d string) (bool, bool) { return d == reservedTrustedIssuer, false }

	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)
	trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)

	third := thirdPartyVCForTest(t, []string{"VerifiableCredential", thirdPartyType})
	envelope := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, third})
	opts := happyOpts(holderDID)
	opts.IsIssuerTrusted = audit
	res, err := VerifyVP(envelope, opts)
	if err != nil {
		t.Fatalf("VerifyVP (audit, pass-through): %v", err)
	}
	if len(res.PassThroughClaims) != 1 || len(res.IssuerTrustObservations) != 0 {
		t.Fatalf("got %d passed through and observations %+v, want 1 and none", len(res.PassThroughClaims), res.IssuerTrustObservations)
	}

	foreign := spelledVCForTest(t, impostorIssuer, holderDID,
		[]any{"https://www.w3.org/2018/credentials/v1", lddataintegrity.KnownToAtumV1ContextURL},
		[]string{"VerifiableCredential", "KnownToAtumVerifiableCredential"})
	envelope = signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, foreign})
	res, err = VerifyVP(envelope, opts)
	if err != nil {
		t.Fatalf("VerifyVP (audit, checked): %v", err)
	}
	if len(res.IssuerTrustObservations) != 1 || res.IssuerTrustObservations[0].VCIndex != 1 || res.IssuerTrustObservations[0].IssuerDID != impostorIssuer {
		t.Fatalf("observations = %+v, want one for verifiableCredential[1] from %s", res.IssuerTrustObservations, impostorIssuer)
	}
}

const (
	partnerContextURL           = "https://partner.example/credentials/v1"
	partnerMembershipContextURL = "https://partner.example/membership/v1"
)

// partnerContext and partnerMembershipContext are the partner context
// documents the conformance fixtures use, read from the fixture files: the
// first defines a partner's own credential type and subject terms, the
// second a term standing for the Known-to-Atum type's IRI under another name.
func partnerContext(t *testing.T) map[string]any {
	return partnerContexts(t, partnerContextURL, "partner-credentials-v1-context.jsonld")
}

func partnerMembershipContext(t *testing.T) map[string]any {
	return partnerContexts(t, partnerMembershipContextURL, "partner-membership-v1-context.jsonld")
}

// partnerVCForTest is a credential under the partner's own context.
func partnerVCForTest(t *testing.T, issuer, subject, ctxURL, typ string, expires bool) json.RawMessage {
	t.Helper()
	vc := map[string]any{
		"@context":          []any{"https://www.w3.org/2018/credentials/v1", ctxURL},
		"id":                "urn:uuid:7f1e2d3c-4b5a-4c6d-8e9f-0a1b2c3d4e5f",
		"type":              []any{"VerifiableCredential", typ},
		"issuer":            issuer,
		"issuanceDate":      "2026-01-02T00:00:00Z",
		"credentialSubject": map[string]any{"id": subject, "riskScore": "low"},
		"proof": map[string]any{
			"type":               ProofTypeSecp256k1Recovery2020,
			"created":            "2026-01-02T00:00:00Z",
			"verificationMethod": issuer + "#key-1",
			"proofPurpose":       "assertionMethod",
		},
	}
	if expires {
		vc["expirationDate"] = "2026-02-01T00:00:00Z"
	}
	raw, err := json.Marshal(vc)
	if err != nil {
		t.Fatalf("marshal partner VC: %v", err)
	}
	return raw
}

func signVPWithContextsForTest(t *testing.T, holderPriv *ecdsa.PrivateKey, holderDID string, vcs []json.RawMessage, contexts map[string]any) []byte {
	t.Helper()
	envelope, err := SignVPWithCreatedString(vcs, holderPriv, SignVPOptions{
		Holder:                holderDID,
		VerificationMethod:    holderDID + "#blockchainAccountId",
		Challenge:             "req-fixture-1",
		Domain:                "did:web:settler.atum.network",
		ExtraEnvelopeContexts: contexts,
	}, "2026-05-20T00:00:00.000Z")
	if err != nil {
		t.Fatalf("SignVP: %v", err)
	}
	return envelope
}

// A partner credential under its own context, from an issuer that is
// neither trusted nor resolvable, expired and about another account, passes
// through when the caller supplies that context. Without it the loader
// can't read the credential and the whole presentation is refused: the
// loader never fetches a context.
func TestVerifyVP_PartnerCredentialWithSuppliedContext_PassesThrough(t *testing.T) {
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)

	trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
	partner := partnerVCForTest(t, thirdPartyIssuer, "did:pkh:eip155:1:0xdeadbeef00000000000000000000000000000002",
		partnerContextURL, "PartnerAttestationCredential", true)
	contexts := partnerContext(t)
	envelope := signVPWithContextsForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, partner}, contexts)

	resolver := &mockResolver{issuerDID: reservedTrustedIssuer, vmSet: issuerVMSet(t, issuerPriv, reservedTrustedIssuer)}
	opts := strictReservedOpts(t, holderDID, resolver)
	opts.ExtraCredentialContexts = contexts
	res, err := VerifyVP(envelope, opts)
	if err != nil {
		t.Fatalf("VerifyVP with the partner context supplied: %v", err)
	}
	assertPassedThrough(t, envelope, res)

	opts.ExtraCredentialContexts = nil
	if _, err := VerifyVP(envelope, opts); err == nil || !strings.Contains(err.Error(), partnerContextURL) {
		t.Fatalf("VerifyVP without the partner context: want a refusal naming %s, got %v", partnerContextURL, err)
	}
}

// A supplied context whose term stands for the Known-to-Atum type's IRI is
// refused before anything is verified, even under trust of every issuer.
func TestVerifyVP_SuppliedContextAliasingReservedType_IsRefused(t *testing.T) {
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)

	trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
	aliased := partnerVCForTest(t, impostorIssuer, holderDID, partnerMembershipContextURL, "PartnerMembershipCredential", false)
	contexts := partnerMembershipContext(t)
	envelope := signVPWithContextsForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, aliased}, contexts)

	opts := happyOpts(holderDID)
	opts.ExtraCredentialContexts = contexts
	opts.IsIssuerTrusted = func(string) (bool, bool) { return true, true }
	_, err := VerifyVP(envelope, opts)
	if !errors.Is(err, ErrCredentialContextRefused) || !errors.Is(err, ErrMalformedProof) {
		t.Fatalf("VerifyVP: want ErrCredentialContextRefused, got %v", err)
	}
}

// An expired Known-to-Atum credential whose expirationDate is written as
// "until", a term a supplied context maps to the W3C expiry: the context is
// refused before anything is verified. The control: the credential as issued
// is refused as expired.
func TestVerifyVP_SuppliedContextRenamingAW3CTerm_IsRefused(t *testing.T) {
	const untilContextURL = "https://partner.example/until/v1"
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)

	body := map[string]any{
		"@context":          []any{w3cVCV1ContextURL, lddataintegrity.KnownToAtumV1ContextURL},
		"id":                "urn:uuid:vc-expired-renamed",
		"type":              []any{"VerifiableCredential", "KnownToAtumVerifiableCredential"},
		"issuer":            reservedTrustedIssuer,
		"issuanceDate":      "2026-01-01T00:00:00Z",
		"expirationDate":    "2026-03-01T00:00:00Z",
		"credentialSubject": map[string]any{"id": holderDID, "role": "settler"},
	}
	signed, err := SignVCProofSecp256k1WithCreatedString(body, issuerPriv, reservedTrustedIssuer+"#issuer-key-1", "assertionMethod", "2026-01-01T00:00:00Z")
	if err != nil {
		t.Fatal(err)
	}
	issued, err := json.Marshal(signed)
	if err != nil {
		t.Fatal(err)
	}
	signed["@context"] = []any{w3cVCV1ContextURL, lddataintegrity.KnownToAtumV1ContextURL, untilContextURL}
	signed["until"] = signed["expirationDate"]
	delete(signed, "expirationDate")
	renamed, err := json.Marshal(signed)
	if err != nil {
		t.Fatal(err)
	}
	contexts := map[string]any{untilContextURL: map[string]any{"@context": map[string]any{
		"until": map[string]any{
			"@id":   "https://www.w3.org/2018/credentials#expirationDate",
			"@type": "http://www.w3.org/2001/XMLSchema#dateTime",
		},
	}}}
	resolver := &mockResolver{issuerDID: reservedTrustedIssuer, vmSet: issuerVMSet(t, issuerPriv, reservedTrustedIssuer)}

	opts := strictReservedOpts(t, holderDID, resolver)
	_, err = VerifyVP(signVPWithContextsForTest(t, holderPriv, holderDID, []json.RawMessage{issued}, nil), opts)
	if !errors.Is(err, ErrVPVCDateWindow) {
		t.Fatalf("control: VerifyVP of the credential as issued: want ErrVPVCDateWindow, got %v", err)
	}

	opts.ExtraCredentialContexts = contexts
	_, err = VerifyVP(signVPWithContextsForTest(t, holderPriv, holderDID, []json.RawMessage{renamed}, contexts), opts)
	if !errors.Is(err, ErrCredentialContextRefused) {
		t.Fatalf("VerifyVP of the renamed credential: want ErrCredentialContextRefused, got %v", err)
	}
}

// A supplied context may add a vocabulary, never replace one of Atum's: a
// bundled context URL in ExtraCredentialContexts or ExtraEnvelopeContexts, or
// an ExtraCredentialContexts key that is also an ExtraEnvelopeContexts key,
// is refused before anything is verified, naming the option.
func TestVerifyVP_ExtraContexts_CannotReplaceAContext(t *testing.T) {
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)
	trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
	envelope := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted})

	for name, c := range map[string]struct {
		mutate func(*VerifyVPOptions)
		option string
	}{
		"a bundled context as a credential context": {func(o *VerifyVPOptions) {
			o.ExtraCredentialContexts = map[string]any{lddataintegrity.KnownToAtumV1ContextURL: partnerMembershipContext(t)[partnerMembershipContextURL]}
		}, "ExtraCredentialContexts"},
		"an envelope context as a credential context": {func(o *VerifyVPOptions) {
			o.ExtraEnvelopeContexts = partnerContext(t)
			o.ExtraCredentialContexts = partnerContext(t)
		}, "ExtraCredentialContexts"},
		"a bundled context as an envelope context": {func(o *VerifyVPOptions) {
			o.ExtraEnvelopeContexts = map[string]any{lddataintegrity.W3CVCV1ContextURL: partnerContext(t)[partnerContextURL]}
		}, "ExtraEnvelopeContexts"},
	} {
		t.Run(name, func(t *testing.T) {
			opts := happyOpts(holderDID)
			c.mutate(&opts)
			_, err := VerifyVP(envelope, opts)
			if !errors.Is(err, ErrMalformedProof) || !strings.Contains(err.Error(), c.option+": ") {
				t.Fatalf("VerifyVP: want the %s refusal, got %v", c.option, err)
			}
		})
	}
	if _, err := VerifyVP(envelope, happyOpts(holderDID)); err != nil {
		t.Fatalf("the same presentation without the bad option must verify: %v", err)
	}
}

// impostorVCForTest is a credential from impostorIssuer about subject, valid
// by date, with mutate applied to its JSON object. Its proof is a stub:
// these tests don't wire VC-proof verification.
func impostorVCForTest(t *testing.T, subject string, types []string, mutate func(map[string]any)) json.RawMessage {
	t.Helper()
	vc := buildFixtureVC(impostorIssuer, mustTimeNoT("2026-01-01T00:00:00Z"), nil, types, subject, ProofTypeSecp256k1Recovery2020)
	if mutate != nil {
		mutate(vc)
	}
	raw, err := json.Marshal(vc)
	if err != nil {
		t.Fatalf("marshal VC: %v", err)
	}
	return raw
}

const partnerTypeAliasContextURL = "https://partner.example/type-alias/v1"

// A type written in a member other than `type` makes the credential
// reserved even when it is no reserved type: the partner type-alias context
// maps `vctype` to @type, so the credential has one more type than its
// `type` declares. The same credential without that member passes through.
func TestVerifyVP_TypeAddedByAnotherMember_IsChecked(t *testing.T) {
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)
	trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
	contexts := partnerContexts(t, partnerTypeAliasContextURL, "partner-type-alias-v1-context.jsonld")

	build := func(addType bool) json.RawMessage {
		return impostorVCForTest(t, holderDID, []string{"VerifiableCredential", thirdPartyType}, func(vc map[string]any) {
			vc["@context"] = []any{lddataintegrity.W3CVCV1ContextURL, partnerTypeAliasContextURL}
			if addType {
				vc["vctype"] = "https://example.org/credentials#AnotherPartnerCredential"
			}
		})
	}
	opts := happyOpts(holderDID)
	opts.ExtraCredentialContexts = contexts

	added := signVPWithContextsForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, build(true)}, contexts)
	assertCheckedNotPassedThrough(t, added, opts, reservedTrustedIssuer)

	plain := signVPWithContextsForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, build(false)}, contexts)
	opts.IsIssuerTrusted = strictTrust(reservedTrustedIssuer)
	res, err := VerifyVP(plain, opts)
	if err != nil {
		t.Fatalf("VerifyVP without the added type: %v", err)
	}
	assertPassedThrough(t, plain, res)
}

// A reserved name that only a supplied context defines is matched by the IRI
// that context gives it too. With PartnerAttestationCredential reserved and a
// supplied context mapping it to an IRI whose last segment is another name, a
// credential typed with that IRI is checked; without that context supplied
// nothing ties the IRI to the reserved name and the credential passes through.
func TestVerifyVP_ReservedNameOnlyASuppliedContextDefines_IsChecked(t *testing.T) {
	const (
		vocabularyURL = "https://partner.example/vocabulary/v1"
		reservedIRI   = "https://partner.example/vocabulary#PAC"
	)
	holderPriv := newSecpKey(t)
	holderDID := holderDIDForKey(holderPriv)
	issuerPriv := newSecpKey(t)
	trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
	typed := impostorVCForTest(t, holderDID, []string{"VerifiableCredential", reservedIRI}, nil)
	envelope := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, typed})

	opts := happyOpts(holderDID)
	opts.ReservedVCTypes = []string{"PartnerAttestationCredential"}
	opts.ExtraCredentialContexts = map[string]any{vocabularyURL: map[string]any{"@context": map[string]any{
		"@version":                     1.1,
		"PartnerAttestationCredential": reservedIRI,
	}}}
	assertCheckedNotPassedThrough(t, envelope, opts, reservedTrustedIssuer)

	opts.ExtraCredentialContexts = nil
	opts.IsIssuerTrusted = strictTrust(reservedTrustedIssuer)
	res, err := VerifyVP(envelope, opts)
	if err != nil {
		t.Fatalf("VerifyVP without the supplied context: %v", err)
	}
	assertPassedThrough(t, envelope, res)
}

// A type no context defines on a node nested in the credential makes it
// reserved, wherever the node sits: json-gold and jsonld.js canonicalize such
// a type differently. Every type the credential itself declares resolves, and
// the same credential without the nested type passes through.
func TestVerifyVP_NestedUndefinedType_IsChecked(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(vc map[string]any)
	}{
		{"the subject's type", func(vc map[string]any) { vc["credentialSubject"].(map[string]any)["type"] = "Merchant" }},
		{"the status entry's type", func(vc map[string]any) {
			vc["credentialStatus"] = map[string]any{"id": "https://example.org/status/1#0", "type": "StatusList2021Entry"}
		}},
		{"the proof's type", func(vc map[string]any) { vc["proof"].(map[string]any)["type"] = "DataIntegrityProof" }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			holderPriv := newSecpKey(t)
			holderDID := holderDIDForKey(holderPriv)
			issuerPriv := newSecpKey(t)
			trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)

			nested := impostorVCForTest(t, holderDID, []string{"VerifiableCredential", thirdPartyType}, c.mutate)
			envelope := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, nested})
			assertCheckedNotPassedThrough(t, envelope, happyOpts(holderDID), reservedTrustedIssuer)

			plain := impostorVCForTest(t, holderDID, []string{"VerifiableCredential", thirdPartyType}, nil)
			envelope = signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, plain})
			opts := happyOpts(holderDID)
			opts.IsIssuerTrusted = strictTrust(reservedTrustedIssuer)
			res, err := VerifyVP(envelope, opts)
			if err != nil {
				t.Fatalf("VerifyVP without the nested type: %v", err)
			}
			assertPassedThrough(t, envelope, res)
		})
	}
}

// A credential the matcher can't read under the presentation's context is
// reserved: one naming a context the loader doesn't hold, and one under a
// presentation context that doesn't define verifiableCredential, so
// expansion drops it. VerifyVP canonicalizes the presentation with the same
// loader before the matcher runs, so neither reaches the matcher through it;
// the matcher is called directly. A readable control passes through.
func TestReservedTypeMatcher_UnreadableCredential_IsReserved(t *testing.T) {
	const w3c = "https://www.w3.org/2018/credentials/v1"
	vc := func(ctx []any) json.RawMessage {
		raw, err := json.Marshal(map[string]any{
			"@context":          ctx,
			"id":                "urn:uuid:6c8e0a2b-4d6f-4a8c-9e0a-2b4d6f8a0c1e",
			"type":              []any{"VerifiableCredential", thirdPartyType},
			"issuer":            thirdPartyIssuer,
			"issuanceDate":      "2026-01-01T00:00:00Z",
			"credentialSubject": map[string]any{"id": "did:pkh:eip155:1:0xdeadbeef00000000000000000000000000000002"},
			"proof":             map[string]any{"type": ProofTypeSecp256k1Recovery2020, "created": "2026-01-01T00:00:00Z"},
		})
		if err != nil {
			t.Fatalf("marshal VC: %v", err)
		}
		return raw
	}
	types := []string{"VerifiableCredential", thirdPartyType}
	reserved := []string{"KnownToAtumVerifiableCredential"}
	// The cryptosuite context defines the stub proof's type, as it does in
	// every presentation SignVP produces.
	presentation := []byte(`{"@context":["` + w3c + `","` + lddataintegrity.Secp256k1Recovery2020V2CtxURL + `"]}`)

	m := newReservedTypeMatcher(reserved, newCredentialReader(presentation, fqLoader), nil)
	if m.reserved(types, vc([]any{w3c})) {
		t.Fatal("control: a readable third-party credential is reserved")
	}
	if !m.reserved(types, vc([]any{w3c, "https://unknown.example/credentials/v1"})) {
		t.Fatal("a credential naming a context the loader doesn't hold is not reserved")
	}
	m = newReservedTypeMatcher(reserved, newCredentialReader([]byte(`{"@context":[]}`), fqLoader), nil)
	if !m.reserved(types, vc([]any{w3c})) {
		t.Fatal("a credential expansion drops is not reserved")
	}
}

// Contexts are named by URL only. A presentation whose @context gains an
// inline context object, defining a type term the second credential declares
// or an alias of @type carrying the Known-to-Atum type's IRI, is refused
// while it is admitted for canonicalization, before its signature or any
// credential is checked, whatever is trusted. Mirrored in TypeScript; the
// shared admission vectors pin the rule itself for both languages.
func TestVerifyVP_InlinePresentationContext_Refused(t *testing.T) {
	cases := []struct {
		name    string
		context map[string]any
		types   []string
		extra   map[string]any
	}{
		{"an inline type term", map[string]any{"PartnerInlineCredential": "https://partner.example/inline#PartnerInlineCredential"},
			[]string{"VerifiableCredential", "PartnerInlineCredential"}, nil},
		{"an inline alias of @type", map[string]any{"kind": "@type"},
			[]string{"VerifiableCredential"}, map[string]any{"kind": knownToAtumTypeIRI}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			holderPriv := newSecpKey(t)
			holderDID := holderDIDForKey(holderPriv)
			issuerPriv := newSecpKey(t)
			trusted := mintTrustedVCForSubject(t, issuerPriv, reservedTrustedIssuer, holderDID)
			second := impostorVCForTest(t, holderDID, c.types, func(vc map[string]any) {
				for k, v := range c.extra {
					vc[k] = v
				}
			})
			signed := signSenderVPForTest(t, holderPriv, holderDID, []json.RawMessage{trusted, second})
			var envelope map[string]any
			if err := json.Unmarshal(signed, &envelope); err != nil {
				t.Fatalf("parse envelope: %v", err)
			}
			envelope["@context"] = append(envelope["@context"].([]any), c.context)
			mutated, err := json.Marshal(envelope)
			if err != nil {
				t.Fatalf("marshal envelope: %v", err)
			}

			opts := happyOpts(holderDID)
			opts.IsIssuerTrusted = func(string) (bool, bool) { return true, true }
			_, err = VerifyVP(mutated, opts)
			var admission *lddataintegrity.AdmissionError
			if !errors.As(err, &admission) || admission.Rule != lddataintegrity.RuleContextShape || admission.Path != "/@context" {
				t.Fatalf("VerifyVP: want the context-shape refusal at /@context, got %v", err)
			}
			if !errors.Is(err, ErrMalformedProof) {
				t.Fatalf("VerifyVP: want the refusal to match ErrMalformedProof, got %v", err)
			}
		})
	}
}

// typesAllowPassThrough reads every node object's types, at any depth, and
// only node objects': a literal's datatype is skipped, and a type that isn't a
// list of strings, which expanded JSON-LD never gives a node, is refused. A
// reserved IRI on any node refuses, as an undefined type does.
func TestTypesAllowPassThrough(t *testing.T) {
	const abs = "https://example.org/credentials#Thing"
	reserved := map[string]bool{knownToAtumTypeIRI: true}
	for name, c := range map[string]struct {
		v    any
		want bool
	}{
		"absolute types at every depth": {map[string]any{"@type": []any{abs},
			"p": []any{map[string]any{"@type": []any{abs}, "@graph": []any{map[string]any{"@type": []any{abs}}}}}}, true},
		"a relative type on the node itself": {map[string]any{"@type": []any{"Thing"}}, false},
		"a relative type nested in a graph":  {map[string]any{"p": []any{map[string]any{"@graph": []any{map[string]any{"@type": []any{"Thing"}}}}}}, false},
		"a reserved type on the node itself": {map[string]any{"@type": []any{abs, knownToAtumTypeIRI}}, false},
		"a reserved type on a nested node":   {map[string]any{"p": []any{map[string]any{"@id": "urn:x", "@type": []any{knownToAtumTypeIRI}}}}, false},
		"a literal's datatype is skipped":    {map[string]any{"p": []any{map[string]any{"@value": "x", "@type": "@json"}}}, true},
		"a type that isn't a list":           {map[string]any{"@type": abs}, false},
	} {
		if got := typesAllowPassThrough(c.v, reserved); got != c.want {
			t.Errorf("%s: typesAllowPassThrough = %v, want %v", name, got, c.want)
		}
	}
}
