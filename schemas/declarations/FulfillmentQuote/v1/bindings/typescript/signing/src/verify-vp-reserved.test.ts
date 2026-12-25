// Reserved and pass-through credentials (VerifyVPOptions.reservedVCTypes).
// Mirror of the Go canonical's verify_vp_reserved_test.go.
//
// A presentation carries credentials to counterparties, who decide whom
// they trust as an issuer. Only reserved types (reservedVCTypes together
// with requiredVCTypes) are gated on the verifier's trusted issuers; any
// other credential is passed through untouched and returned in
// passThroughClaims.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { SigningKey, Wallet } from "ethers";

import {
  KNOWN_TO_ATUM_V1_CONTEXT_URL,
  SECP256K1_RECOVERY_2020_V2_CTX_URL,
  W3C_VC_V1_CONTEXT_URL,
} from "@atum-labs/ld-data-integrity";

import { signVCProofSecp256k1 } from "./sign-vc.js";
import { signVP } from "./sign-vp.js";
import type { IssuerKeyResolver, VerificationMethodSet } from "./verify-vc.js";
import { fqLoader } from "./canonicalize.js";
import { newReservedTypeMatcher, typesAllowPassThrough } from "./reserved-types.js";
import { verifyVP, type VPResult, type VerifyVPOptions } from "./verify-vp.js";
import type { VerifiableCredential } from "@atum-labs/schema-declarations/FulfillmentQuoteEnvelope/v1/bindings/typescript";

const FIXTURE_NOW = new Date("2026-05-20T00:00:30.000Z");
const FIXTURE_CREATED = "2026-05-20T00:00:00.000Z";
const FIXTURE_CHALLENGE = "req-fixture-1";
const FIXTURE_DOMAIN = "did:web:settler.atum.network";

const TRUSTED_ISSUER = "did:web:atumlabs.test";
const THIRD_PARTY_ISSUER = "did:web:unlisted-issuer.example";
// An absolute IRI, so the type resolves under any context. A short name no
// loaded context defines can't be resolved and is checked, not passed
// through (see the spelling cases below).
const THIRD_PARTY_TYPE = "https://example.org/credentials#PartnerAttestationCredential";
const KTA_TYPE_IRI = "https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential";
// An issuer on no trust list, presenting credentials about the holder that
// are valid by date, so only the issuer check can refuse them.
const IMPOSTOR = "did:web:impersonator.example";
const KTA = "KnownToAtumVerifiableCredential";

// expectCheckedNotPassedThrough asserts the presentation's
// verifiableCredential[1] is checked, not passed through: with only
// TRUSTED_ISSUER trusted it is refused on its issuer, and trusting IMPOSTOR
// too makes the same presentation verify with both credentials checked, so
// the refusal came from the issuer check on a checked credential. Mirror of
// Go assertCheckedNotPassedThrough.
async function expectCheckedNotPassedThrough(signed: Record<string, unknown>, opts: VerifyVPOptions): Promise<void> {
  await expect(
    verifyVP(signed, { ...opts, isIssuerTrusted: (d: string) => ({ allowed: d === TRUSTED_ISSUER, enforced: true }) })
  ).rejects.toThrow(/verifiableCredential\[1\] issuer .* not in trust anchors/);
  const res = await verifyVP(signed, {
    ...opts,
    isIssuerTrusted: (d: string) => ({ allowed: d === TRUSTED_ISSUER || d === IMPOSTOR, enforced: true }),
  });
  expect(res.attestedClaims).toHaveLength(2);
  expect(res.passThroughClaims).toHaveLength(0);
}

// expectPassedThrough asserts res attests exactly verifiableCredential[0]
// and passes verifiableCredential[1] through. Mirror of Go
// assertPassedThrough.
function expectPassedThrough(signed: Record<string, unknown>, res: VPResult): void {
  const wire = signed.verifiableCredential as unknown[];
  expect(res.attestedClaims).toEqual([wire[0]]);
  expect(res.passThroughClaims).toEqual([wire[1]]);
}

function credentialId(seed: string): string {
  const b = createHash("sha256").update(seed).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString("hex");
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// A Known-to-Atum credential about `subject`, signed by `issuerKey` under
// `issuer`, with the resolver-side key set for that issuer.
async function signedKnownToAtumVC(
  issuerKey: string,
  issuer: string,
  subject: string
): Promise<{ vc: Record<string, unknown>; vmSet: VerificationMethodSet }> {
  const body: Record<string, unknown> = {
    "@context": [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL],
    id: credentialId(`kta:${issuer}:${subject}`),
    type: ["VerifiableCredential", KTA],
    issuer,
    issuanceDate: "2026-01-01T00:00:00Z",
    credentialSubject: { id: subject, role: "settler" },
  };
  const vc = await signVCProofSecp256k1(body, issuerKey, {
    verificationMethod: `${issuer}#issuer-key-1`,
    proofPurpose: "assertionMethod",
    created: "2026-01-01T00:00:00Z",
  });
  const pub = new SigningKey(issuerKey).publicKey.slice(4); // drop 0x04
  const vmSet: VerificationMethodSet = [
    {
      id: `${issuer}#issuer-key-1`,
      type: "JsonWebKey2020",
      publicKeyJwk: {
        kty: "EC",
        crv: "secp256k1",
        x: Buffer.from(pub.slice(0, 64), "hex").toString("base64url"),
        y: Buffer.from(pub.slice(64), "hex").toString("base64url"),
      },
    },
  ];
  return { vc, vmSet };
}

// A credential from an issuer that isn't trusted and can't be resolved,
// deliberately invalid by every per-VC check: it expired before the fixture
// clock, and its subject is another account. Its proof is a stub no resolver
// could verify.
function thirdPartyVC(types: string[]): Record<string, unknown> {
  const id = credentialId(`third:${types.join(",")}`);
  return {
    "@context": [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL],
    id,
    type: types,
    issuer: THIRD_PARTY_ISSUER,
    issuanceDate: "2026-01-01T00:00:00Z",
    expirationDate: "2026-02-01T00:00:00Z",
    credentialSubject: { id: "did:pkh:eip155:1:0xdeadbeef00000000000000000000000000000002", role: "partner" },
    proof: {
      type: "EcdsaSecp256k1RecoverySignature2020",
      created: "2026-01-01T00:00:00Z",
      verificationMethod: `${THIRD_PARTY_ISSUER}#key-1`,
      proofPurpose: "assertionMethod",
      jws: `stub-signature-of:${id}`,
    },
  };
}

// A credential from `issuer` about `subject`, valid by date, with the given
// @context and types. Its proof is a stub: the spelling cases don't supply
// verifyVCProofs, so only the policy checks decide.
function spelledVC(issuer: string, subject: string, context: unknown[], types: string[]): Record<string, unknown> {
  const id = credentialId(`spelled:${issuer}:${JSON.stringify(context)}:${types.join(",")}`);
  return {
    "@context": context,
    id,
    type: types,
    issuer,
    issuanceDate: "2026-01-01T00:00:00Z",
    credentialSubject: { id: subject, role: "settler" },
    proof: {
      type: "EcdsaSecp256k1RecoverySignature2020",
      created: "2026-01-01T00:00:00Z",
      verificationMethod: `${issuer}#key-1`,
      proofPurpose: "assertionMethod",
      jws: `stub-signature-of:${id}`,
    },
  };
}

// Resolves only the trusted issuer and fails the test the moment any other
// issuer reaches it: a pass-through credential's issuer must never be
// resolved.
class GuardResolver implements IssuerKeyResolver {
  constructor(private readonly vmSet: VerificationMethodSet) {}
  async resolve(issuerDID: string): Promise<VerificationMethodSet> {
    if (issuerDID !== TRUSTED_ISSUER) {
      throw new Error(`issuer ${issuerDID} reached the resolver; a pass-through credential must never be resolved`);
    }
    return this.vmSet;
  }
}

async function signPresentation(wallet: { privateKey: string }, holder: string, vcs: Record<string, unknown>[]) {
  const signed = await signVP(vcs as unknown as VerifiableCredential[], wallet.privateKey, {
    holder,
    verificationMethod: `${holder}#blockchainAccountId`,
    challenge: FIXTURE_CHALLENGE,
    domain: FIXTURE_DOMAIN,
    created: FIXTURE_CREATED,
  });
  return signed as unknown as Record<string, unknown>;
}

function strictOpts(holder: string, extra: Partial<VerifyVPOptions> = {}): VerifyVPOptions {
  return {
    expectedChallenge: FIXTURE_CHALLENGE,
    expectedDomain: FIXTURE_DOMAIN,
    expectedHolder: holder,
    now: FIXTURE_NOW,
    maxProofAgeMs: 5 * 60 * 1000,
    maxFutureSkewMs: 30 * 1000,
    requiredVCTypes: [KTA],
    isIssuerTrusted: (d: string) => ({ allowed: d === TRUSTED_ISSUER, enforced: true }),
    ...extra,
  };
}

function newHolder() {
  const wallet = Wallet.createRandom();
  return { wallet, holder: `did:pkh:eip155:1:${wallet.address.toLowerCase()}` };
}

const ISSUER_KEY = Wallet.createRandom().privateKey;

describe("verifyVP: reserved and pass-through credentials", () => {
  it("passes an unreserved third-party credential through unchecked, under strict trust with VC proofs wired", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta, vmSet } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const third = thirdPartyVC(["VerifiableCredential", THIRD_PARTY_TYPE]);
    const signed = await signPresentation(wallet, holder, [kta, third]);

    const res = await verifyVP(signed, strictOpts(holder, { verifyVCProofs: new GuardResolver(vmSet) }));
    expectPassedThrough(signed, res);
    expect(res.vcProofsVerifiedCount).toBe(1);
  });

  it("refuses a reserved credential from an issuer outside the trust list (the impersonator)", async () => {
    const { wallet, holder } = newHolder();
    const { vc: forged } = await signedKnownToAtumVC(Wallet.createRandom().privateKey, IMPOSTOR, holder);
    const signed = await signPresentation(wallet, holder, [forged]);
    await expect(verifyVP(signed, strictOpts(holder))).rejects.toThrow(/not in trust anchors|issuer.*not trusted/i);
  });

  it("does not let a pass-through credential satisfy requiredVCTypes", async () => {
    const { wallet, holder } = newHolder();
    const signed = await signPresentation(wallet, holder, [thirdPartyVC(["VerifiableCredential", THIRD_PARTY_TYPE])]);
    await expect(verifyVP(signed, strictOpts(holder))).rejects.toThrow(/no VC declared all requiredVCTypes/);
  });

  it("checks a credential whose type is listed in reservedVCTypes, even when only Known-to-Atum is required", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta, vmSet } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const third = thirdPartyVC(["VerifiableCredential", THIRD_PARTY_TYPE]);
    const signed = await signPresentation(wallet, holder, [kta, third]);
    await expect(
      verifyVP(signed, strictOpts(holder, { reservedVCTypes: [THIRD_PARTY_TYPE], verifyVCProofs: new GuardResolver(vmSet) }))
    ).rejects.toThrow(/verifiableCredential\[1\]/);
  });

  it("checks every credential when neither reservedVCTypes nor requiredVCTypes is set", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const third = thirdPartyVC(["VerifiableCredential", THIRD_PARTY_TYPE]);
    const signed = await signPresentation(wallet, holder, [kta, third]);
    await expect(verifyVP(signed, strictOpts(holder, { requiredVCTypes: undefined }))).rejects.toThrow(
      /verifiableCredential\[1\]/
    );
  });

  it("checks a third-party credential that declares a reserved type among its own", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const smuggled = thirdPartyVC(["VerifiableCredential", THIRD_PARTY_TYPE, KTA]);
    const signed = await signPresentation(wallet, holder, [kta, smuggled]);
    await expect(verifyVP(signed, strictOpts(holder))).rejects.toThrow(/verifiableCredential\[1\]/);
  });

  // The reserved set is reservedVCTypes together with requiredVCTypes:
  // listing another type keeps the required type reserved, so a Known-to-Atum
  // credential from an issuer outside the trust list beside Atum's is still
  // checked and refused. Mirror of Go
  // TestVerifyVP_ReservedVCTypesKeepsRequiredTypesReserved.
  it("keeps the required type reserved when reservedVCTypes lists another", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const foreign = spelledVC(IMPOSTOR, holder, [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL], [
      "VerifiableCredential",
      KTA,
    ]);
    const signed = await signPresentation(wallet, holder, [kta, foreign]);
    await expect(verifyVP(signed, strictOpts(holder, { reservedVCTypes: [THIRD_PARTY_TYPE] }))).rejects.toThrow(
      /verifiableCredential\[1\] issuer .* not in trust anchors/
    );
  });

  // passThroughClaims returns the credential the envelope carried, the same
  // object, never a copy or a re-parse.
  it("returns the very credential object it passed through", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta, vmSet } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const signed = await signPresentation(wallet, holder, [kta, thirdPartyVC(["VerifiableCredential", THIRD_PARTY_TYPE])]);
    const res = await verifyVP(signed, strictOpts(holder, { verifyVCProofs: new GuardResolver(vmSet) }));
    expect(res.passThroughClaims).toHaveLength(1);
    expect(res.passThroughClaims[0]).toBe((signed.verifiableCredential as unknown[])[1]);
  });

  // Only a plain object whose `type` is an array of strings can pass through.
  // Go refuses any other shape while decoding the envelope; here it walks
  // every check, so a bare-string reserved type from an untrusted issuer is
  // refused on its issuer, and a non-object entry on its missing subject.
  it("refuses a credential whose type is a bare string, as Go refuses it", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const bare = { ...spelledVC(IMPOSTOR, holder, [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL], []), type: KTA };
    const signed = await signPresentation(wallet, holder, [kta, bare]);
    await expect(verifyVP(signed, strictOpts(holder))).rejects.toThrow(
      /malformed envelope: verifiableCredential\[1\] type has the wrong JSON type/
    );
  });

  it("checks an entry that isn't a credential object", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const signed = await signPresentation(wallet, holder, [kta, "urn:example:junk" as unknown as Record<string, unknown>]);
    await expect(verifyVP(signed, strictOpts(holder))).rejects.toThrow(/verifiableCredential\[1\]/);
  });

  // Every JSON-LD spelling of the reserved type, and a type nothing defines,
  // is checked: from an issuer outside the trust list it refuses the
  // presentation under strict trust. Trusting that issuer as well makes the
  // same presentation verify with the credential in attestedClaims, so the
  // refusal came from the issuer check on a checked credential. Mirror of Go
  // TestVerifyVP_ReservedTypeSpellings_AreChecked.
  const spellings: [string, unknown[], string[]][] = [
    ["the full IRI", [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL], ["VerifiableCredential", KTA_TYPE_IRI]],
    [
      "the kta: compact form",
      [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL],
      ["VerifiableCredential", "kta:KnownToAtumVerifiableCredential"],
    ],
    [
      "the kta: form without the known-to-atum context",
      [W3C_VC_V1_CONTEXT_URL],
      ["VerifiableCredential", "kta:KnownToAtumVerifiableCredential"],
    ],
    [
      "a short name no context defines",
      [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL],
      ["VerifiableCredential", "PartnerAttestationCredential"],
    ],
  ];
  for (const [name, context, types] of spellings) {
    it(`checks a reserved type spelled as ${name}`, async () => {
      const { wallet, holder } = newHolder();
      const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
      const spelled = spelledVC(IMPOSTOR, holder, context, types);
      const signed = await signPresentation(wallet, holder, [kta, spelled]);
      await expectCheckedNotPassedThrough(signed, strictOpts(holder));
    });
  }
});

// Partner credentials under their own contexts (extraCredentialContexts).
// Mirror of the Go canonical's partner-context tests.
// The partner context documents the conformance fixtures use, read from the
// fixture files: the first defines a partner's own credential type and
// subject terms, the second a term standing for the Known-to-Atum type's IRI
// under another name.
const PARTNER_CONTEXT_URL = "https://partner.example/credentials/v1";
const PARTNER_MEMBERSHIP_CONTEXT_URL = "https://partner.example/membership/v1";
const FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../conformance/fixtures");
const readContext = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(resolve(FIXTURES_DIR, file), "utf-8")) as Record<string, unknown>;
const PARTNER_CONTEXT = readContext("partner-credentials-v1-context.jsonld");
const PARTNER_MEMBERSHIP_CONTEXT = readContext("partner-membership-v1-context.jsonld");

function partnerVC(issuer: string, subject: string, ctxURL: string, type: string, expires: boolean): Record<string, unknown> {
  const vc: Record<string, unknown> = {
    "@context": [W3C_VC_V1_CONTEXT_URL, ctxURL],
    id: "urn:uuid:7f1e2d3c-4b5a-4c6d-8e9f-0a1b2c3d4e5f",
    type: ["VerifiableCredential", type],
    issuer,
    issuanceDate: "2026-01-02T00:00:00Z",
    credentialSubject: { id: subject, riskScore: "low" },
    proof: {
      type: "EcdsaSecp256k1RecoverySignature2020",
      created: "2026-01-02T00:00:00Z",
      verificationMethod: `${issuer}#key-1`,
      proofPurpose: "assertionMethod",
    },
  };
  if (expires) vc.expirationDate = "2026-02-01T00:00:00Z";
  return vc;
}

async function signWithContexts(
  wallet: { privateKey: string },
  holder: string,
  vcs: Record<string, unknown>[],
  contexts: Record<string, unknown>
) {
  const signed = await signVP(vcs as unknown as VerifiableCredential[], wallet.privateKey, {
    holder,
    verificationMethod: `${holder}#blockchainAccountId`,
    challenge: FIXTURE_CHALLENGE,
    domain: FIXTURE_DOMAIN,
    created: FIXTURE_CREATED,
    extraEnvelopeContexts: contexts,
  });
  return signed as unknown as Record<string, unknown>;
}

describe("verifyVP: partner credentials under their own contexts", () => {
  it("passes a partner credential through with its context supplied, and refuses the presentation without it", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta, vmSet } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const partner = partnerVC(
      THIRD_PARTY_ISSUER,
      "did:pkh:eip155:1:0xdeadbeef00000000000000000000000000000002",
      PARTNER_CONTEXT_URL,
      "PartnerAttestationCredential",
      true
    );
    const contexts = { [PARTNER_CONTEXT_URL]: PARTNER_CONTEXT };
    const signed = await signWithContexts(wallet, holder, [kta, partner], contexts);

    const opts = strictOpts(holder, { verifyVCProofs: new GuardResolver(vmSet), extraCredentialContexts: contexts });
    expectPassedThrough(signed, await verifyVP(signed, opts));

    await expect(verifyVP(signed, { ...opts, extraCredentialContexts: undefined })).rejects.toThrow();
  });

  // Mirror of Go's TestVerifyVP_SuppliedContextAliasingReservedType_IsRefused.
  it("refuses a supplied context that aliases the reserved type's IRI, under trust of every issuer", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const aliased = partnerVC(IMPOSTOR, holder, PARTNER_MEMBERSHIP_CONTEXT_URL, "PartnerMembershipCredential", false);
    const contexts = { [PARTNER_MEMBERSHIP_CONTEXT_URL]: PARTNER_MEMBERSHIP_CONTEXT };
    const signed = await signWithContexts(wallet, holder, [kta, aliased], contexts);

    const opts = strictOpts(holder, {
      extraCredentialContexts: contexts,
      isIssuerTrusted: () => ({ allowed: true, enforced: true }),
    });
    await expect(verifyVP(signed, opts)).rejects.toThrow(
      /extraCredentialContexts: credential context refused: .* must not map the term "PartnerMembershipCredential" into a W3C, security, RDF or Atum namespace/
    );
  });

  // Mirror of Go's TestVerifyVP_SuppliedContextRenamingAW3CTerm_IsRefused: an expired
  // Known-to-Atum credential whose expirationDate is written as "until", a term a supplied
  // context maps to the W3C expiry: the context is refused before anything is verified. The
  // control: the credential as issued is refused as expired.
  it("refuses a supplied context that renames the W3C expiry of an expired credential", async () => {
    const untilContextURL = "https://partner.example/until/v1";
    const { wallet, holder } = newHolder();
    const body: Record<string, unknown> = {
      "@context": [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL],
      id: "urn:uuid:vc-expired-renamed",
      type: ["VerifiableCredential", KTA],
      issuer: TRUSTED_ISSUER,
      issuanceDate: "2026-01-01T00:00:00Z",
      expirationDate: "2026-03-01T00:00:00Z",
      credentialSubject: { id: holder, role: "settler" },
    };
    const issued = await signVCProofSecp256k1(body, ISSUER_KEY, {
      verificationMethod: `${TRUSTED_ISSUER}#issuer-key-1`,
      proofPurpose: "assertionMethod",
      created: "2026-01-01T00:00:00Z",
    });
    const { expirationDate, ...rest } = issued as Record<string, unknown>;
    const renamed = {
      ...rest,
      "@context": [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL, untilContextURL],
      until: expirationDate,
    };
    const contexts = {
      [untilContextURL]: {
        "@context": {
          until: {
            "@id": "https://www.w3.org/2018/credentials#expirationDate",
            "@type": "http://www.w3.org/2001/XMLSchema#dateTime",
          },
        },
      },
    };
    const { vmSet } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const opts = strictOpts(holder, { verifyVCProofs: { resolve: async () => vmSet } });

    await expect(verifyVP(await signPresentation(wallet, holder, [issued]), opts)).rejects.toThrow(/expired/);
    const signed = await signWithContexts(wallet, holder, [renamed], contexts);
    await expect(verifyVP(signed, { ...opts, extraCredentialContexts: contexts })).rejects.toThrow(
      /extraCredentialContexts: credential context refused: .* must not map the term "until" into a W3C, security, RDF or Atum namespace/
    );
  });

  it("refuses a supplied context that would replace a bundled or envelope context, in either option", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const signed = await signPresentation(wallet, holder, [kta]);
    await expect(
      verifyVP(signed, strictOpts(holder, { extraCredentialContexts: { [W3C_VC_V1_CONTEXT_URL]: PARTNER_CONTEXT } }))
    ).rejects.toThrow(/extraCredentialContexts: .* is a bundled context/);
    await expect(
      verifyVP(
        signed,
        strictOpts(holder, {
          extraEnvelopeContexts: { [PARTNER_CONTEXT_URL]: PARTNER_CONTEXT },
          extraCredentialContexts: { [PARTNER_CONTEXT_URL]: PARTNER_CONTEXT },
        })
      )
    ).rejects.toThrow(/extraCredentialContexts: .* is also an extraEnvelopeContexts key/);
    await expect(
      verifyVP(signed, strictOpts(holder, { extraEnvelopeContexts: { [W3C_VC_V1_CONTEXT_URL]: PARTNER_CONTEXT } }))
    ).rejects.toThrow(/extraEnvelopeContexts: .* is a bundled context/);
    await expect(verifyVP(signed, strictOpts(holder))).resolves.toBeDefined();
  });
});


// Mirror of the Go canonical's matcher-branch tests: each credential below
// is checked because of exactly one rule, and a control shows the same
// credential without that one feature passes through.
describe("verifyVP: every type a credential carries is matched", () => {
  const PARTNER_TYPE_ALIAS_CONTEXT_URL = "https://partner.example/type-alias/v1";
  const PARTNER_TYPE_ALIAS_CONTEXT = readContext("partner-type-alias-v1-context.jsonld");
  const pinnedOnly = (holder: string, extra: Partial<VerifyVPOptions> = {}) =>
    strictOpts(holder, { isIssuerTrusted: (d: string) => ({ allowed: d === TRUSTED_ISSUER, enforced: true }), ...extra });

  it("checks a credential a member other than `type` gives another type, and passes it through without that member", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const contexts = { [PARTNER_TYPE_ALIAS_CONTEXT_URL]: PARTNER_TYPE_ALIAS_CONTEXT };
    const build = (addType: boolean) => ({
      ...spelledVC(IMPOSTOR, holder, [W3C_VC_V1_CONTEXT_URL, PARTNER_TYPE_ALIAS_CONTEXT_URL], [
        "VerifiableCredential",
        THIRD_PARTY_TYPE,
      ]),
      ...(addType ? { vctype: "https://example.org/credentials#AnotherPartnerCredential" } : {}),
    });

    const added = await signWithContexts(wallet, holder, [kta, build(true)], contexts);
    await expectCheckedNotPassedThrough(added, strictOpts(holder, { extraCredentialContexts: contexts }));

    const plain = await signWithContexts(wallet, holder, [kta, build(false)], contexts);
    expectPassedThrough(plain, await verifyVP(plain, pinnedOnly(holder, { extraCredentialContexts: contexts })));
  });

  it("checks a credential typed with the IRI only a supplied context gives a reserved name", async () => {
    const reservedIRI = "https://partner.example/vocabulary#PAC";
    const { wallet, holder } = newHolder();
    const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const typed = spelledVC(IMPOSTOR, holder, [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL], [
      "VerifiableCredential",
      reservedIRI,
    ]);
    const signed = await signPresentation(wallet, holder, [kta, typed]);
    const vocabulary = {
      "https://partner.example/vocabulary/v1": {
        "@context": { "@version": 1.1, PartnerAttestationCredential: reservedIRI },
      },
    };
    await expectCheckedNotPassedThrough(
      signed,
      strictOpts(holder, { reservedVCTypes: ["PartnerAttestationCredential"], extraCredentialContexts: vocabulary })
    );
    expectPassedThrough(
      signed,
      await verifyVP(signed, pinnedOnly(holder, { reservedVCTypes: ["PartnerAttestationCredential"] }))
    );
  });

  const nested: [string, (vc: Record<string, unknown>) => void][] = [
    ["the subject's type", (vc) => ((vc.credentialSubject as Record<string, unknown>).type = "Merchant")],
    [
      "the status entry's type",
      (vc) => (vc.credentialStatus = { id: "https://example.org/status/1#0", type: "StatusList2021Entry" }),
    ],
    ["the proof's type", (vc) => ((vc.proof as Record<string, unknown>).type = "DataIntegrityProof")],
  ];
  for (const [name, mutate] of nested) {
    it(`checks a credential whose nested ${name} no context defines, and passes it through without it`, async () => {
      const { wallet, holder } = newHolder();
      const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
      const build = (withNested: boolean) => {
        const vc = spelledVC(IMPOSTOR, holder, [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL], [
          "VerifiableCredential",
          THIRD_PARTY_TYPE,
        ]);
        if (withNested) mutate(vc);
        return vc;
      };
      await expectCheckedNotPassedThrough(await signPresentation(wallet, holder, [kta, build(true)]), strictOpts(holder));
      const plain = await signPresentation(wallet, holder, [kta, build(false)]);
      expectPassedThrough(plain, await verifyVP(plain, pinnedOnly(holder)));
    });
  }

  // Contexts are named by URL only. Mirror of Go
  // TestVerifyVP_InlinePresentationContext_Refused.
  const inline: [string, Record<string, unknown>, string[], Record<string, unknown>][] = [
    [
      "an inline type term",
      { PartnerInlineCredential: "https://partner.example/inline#PartnerInlineCredential" },
      ["VerifiableCredential", "PartnerInlineCredential"],
      {},
    ],
    ["an inline alias of @type", { kind: "@type" }, ["VerifiableCredential"], { kind: KTA_TYPE_IRI }],
  ];
  for (const [name, context, types, extra] of inline) {
    it(`refuses a presentation whose @context carries ${name}, before anything is checked`, async () => {
      const { wallet, holder } = newHolder();
      const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
      const second = { ...spelledVC(IMPOSTOR, holder, [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL], types), ...extra };
      const signed = await signPresentation(wallet, holder, [kta, second]);
      const mutated = { ...signed, "@context": [...(signed["@context"] as unknown[]), context] };
      await expect(
        verifyVP(mutated, strictOpts(holder, { isIssuerTrusted: () => ({ allowed: true, enforced: true }) }))
      ).rejects.toThrow(/context-shape at "\/@context"/);
    });
  }
});

// A credential the matcher can't read under the presentation's context is
// reserved. verifyVP canonicalizes the presentation with the same loader
// before the matcher runs, so neither case reaches the matcher through it;
// the matcher is called directly. Mirror of Go
// TestReservedTypeMatcher_UnreadableCredential_IsReserved.
describe("newReservedTypeMatcher: an unreadable credential", () => {
  const vc = (context: string[]) => ({
    "@context": context,
    id: "urn:uuid:6c8e0a2b-4d6f-4a8c-9e0a-2b4d6f8a0c1e",
    type: ["VerifiableCredential", THIRD_PARTY_TYPE],
    issuer: THIRD_PARTY_ISSUER,
    issuanceDate: "2026-01-01T00:00:00Z",
    credentialSubject: { id: "did:pkh:eip155:1:0xdeadbeef00000000000000000000000000000002" },
    proof: { type: "EcdsaSecp256k1RecoverySignature2020", created: "2026-01-01T00:00:00Z" },
  });
  const loader = fqLoader.toJsonldLoader();

  it("is reserved when it names a context the loader doesn't hold, or expansion drops it", async () => {
    // The cryptosuite context defines the stub proof's type, as it does in
    // every presentation signVP produces.
    let m = await newReservedTypeMatcher([KTA], [W3C_VC_V1_CONTEXT_URL, SECP256K1_RECOVERY_2020_V2_CTX_URL], loader);
    expect(await m!.reserved(vc([W3C_VC_V1_CONTEXT_URL]))).toBe(false);
    expect(await m!.reserved(vc([W3C_VC_V1_CONTEXT_URL, "https://unknown.example/credentials/v1"]))).toBe(true);
    m = await newReservedTypeMatcher([KTA], [], loader);
    expect(await m!.reserved(vc([W3C_VC_V1_CONTEXT_URL]))).toBe(true);
  });
});

// Mirror of Go TestTypesAllowPassThrough.
describe("typesAllowPassThrough", () => {
  const abs = "https://example.org/credentials#Thing";
  const reserved = new Set([KTA_TYPE_IRI]);
  const cases: [string, unknown, boolean][] = [
    [
      "absolute types at every depth",
      { "@type": [abs], p: [{ "@type": [abs], "@graph": [{ "@type": [abs] }] }] },
      true,
    ],
    ["a relative type on the node itself", { "@type": ["Thing"] }, false],
    ["a relative type nested in a graph", { p: [{ "@graph": [{ "@type": ["Thing"] }] }] }, false],
    ["a reserved type on the node itself", { "@type": [abs, KTA_TYPE_IRI] }, false],
    ["a reserved type on a nested node", { p: [{ "@id": "urn:x", "@type": [KTA_TYPE_IRI] }] }, false],
    ["a literal's datatype is skipped", { p: [{ "@value": "x", "@type": "@json" }] }, true],
    ["a type that isn't a list", { "@type": abs }, false],
  ];
  for (const [name, v, want] of cases) {
    it(name, () => expect(typesAllowPassThrough(v, reserved)).toBe(want));
  }
});

// Go refuses a whole presentation over a credential its binding can't decode,
// so TypeScript never passes such a credential through: it is checked, and
// refused here on its unlisted issuer or its subject. Each case changes one
// member of a credential that otherwise passes through, as the control shows.
describe("verifyVP: a credential Go can't decode is never passed through", () => {
  const cases: [string, (vc: Record<string, unknown>) => void][] = [
    ["without an id", (vc) => delete vc.id],
    ["without a proof", (vc) => delete vc.proof],
    ["with a date-only issuanceDate", (vc) => (vc.issuanceDate = "2026-01-01")],
    ["with a lowercase t in its issuanceDate", (vc) => (vc.issuanceDate = "2026-01-01t00:00:00Z")],
    ["with an issuanceDate on the 31st of April", (vc) => (vc.issuanceDate = "2026-04-31T00:00:00Z")],
    ["with an issuanceDate offset by 25 hours", (vc) => (vc.issuanceDate = "2026-01-01T00:00:00+25:00")],
    ["with a comma and no fraction in its issuanceDate", (vc) => (vc.issuanceDate = "2026-01-01T00:00:00,Z")],
    ["with a date-only expirationDate", (vc) => (vc.expirationDate = "2026-12-31")],
    ["whose @context is a single URL", (vc) => (vc["@context"] = W3C_VC_V1_CONTEXT_URL)],
    ["whose credentialSubject is a string", (vc) => (vc.credentialSubject = "did:web:subject.example")],
    ["whose credentialStatus is a string", (vc) => (vc.credentialStatus = "https://example.org/status/1#0")],
  ];
  const build = (holder: string) =>
    spelledVC(IMPOSTOR, holder, [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL], ["VerifiableCredential", THIRD_PARTY_TYPE]);

  it("control: the well-formed credential passes through", async () => {
    const { wallet, holder } = newHolder();
    const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
    const signed = await signPresentation(wallet, holder, [kta, build(holder)]);
    expectPassedThrough(signed, await verifyVP(signed, strictOpts(holder)));
  });

  // Dates at the edges of what Go's time.Time decodes: a long fraction, an
  // offset of 24 hours and 60 minutes, and a comma before the fraction.
  const edges: [string, Record<string, unknown>][] = [
    ["a long fraction and the largest offset", { issuanceDate: "2026-01-01T00:00:00.123456789123+24:60", proof: null }],
    ["a comma before the fraction", { issuanceDate: "2026-01-01T00:00:00,5Z", expirationDate: "2026-12-31T23:59:59,123+05:30" }],
  ];
  for (const [name, dates] of edges) {
    it(`passes through a credential whose dates Go decodes: ${name}`, async () => {
      const { wallet, holder } = newHolder();
      const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
      const signed = await signPresentation(wallet, holder, [kta, { ...build(holder), ...dates }]);
      expectPassedThrough(signed, await verifyVP(signed, strictOpts(holder)));
    });
  }

  for (const [name, mutate] of cases) {
    it(`checks a credential ${name}`, async () => {
      const { wallet, holder } = newHolder();
      const { vc: kta } = await signedKnownToAtumVC(ISSUER_KEY, TRUSTED_ISSUER, holder);
      const vc = build(holder);
      mutate(vc);
      const signed = await signPresentation(wallet, holder, [kta, vc]);
      await expect(verifyVP(signed, strictOpts(holder))).rejects.toThrow(/verifiableCredential\[1\]/);
    });
  }
});
