// Cross-language conformance for the FulfillmentQuote/v1 LD signing
// libraries. Mirror of conformance_test.go in the Go ld-verification
// package — together they pin:
//
//  1. TS verifies Go-signed quotes under both cryptosuites.
//  2. Go verifies TS-signed quotes — covered by the Go conformance_test.go.
//  3. Ed25519 fixtures are byte-identical across languages (RFC 8032
//     determinism). Tested on both sides so neither generator can
//     drift without the other catching it.
//
// Fixtures live at schemas/declarations/FulfillmentQuote/v1/conformance/fixtures/
// — regenerated via the two language-specific generators (see the
// conformance/ README for the regen flow).

import { describe, it, expect } from "vitest";
import {
  KNOWN_TO_ATUM_V1_CONTEXT_URL,
  W3C_VC_V1_CONTEXT_URL,
  recoverSecp256k1Signer,
} from "@atum-labs/ld-data-integrity";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { verifyQuote } from "./verify.js";
import { computeQuoteHash } from "./quote-hash.js";
import { ContractSignatureUnavailableError, verifyVP, type VerifyVPOptions } from "./verify-vp.js";
import {
  verifyVCProof,
  VPVCProofError,
  type IssuerKeyResolver,
  type VerificationMethodSet,
} from "./verify-vc.js";
import { canonicalize, FULFILLMENT_QUOTE_ENVELOPE_CONTEXT_URL } from "./canonicalize.js";
import { checkCredentialContexts } from "./credential-contexts.js";
import { checkCredentialMembersSigned } from "./credential-members.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Walk up out of src/ to the package dir, then up to the
// FulfillmentQuote/v1 directory, then down into conformance/fixtures.
const fixturesDir = resolve(__dirname, "../../../../conformance/fixtures");

function readFixture(name: string): Buffer {
  return readFileSync(resolve(fixturesDir, name));
}

// PaymentRequestEnvelope (PRE) declarationType-set bindings, mirror
// of the two generators' PRE consts + the canonical PRE binding. PRE_CONTEXT is
// the canonical declaration context, overlaid (extraEnvelopeContexts) so the
// verifier's strict loader resolves the PRE URL.
const PRE_CONTEXT_URL =
  "https://schemas.atum.network/declarations/PaymentRequestEnvelope/v1/context.jsonld";
const PRE_ENVELOPE_TYPE = "PaymentRequestEnvelope";
const PRE_CONTEXT = JSON.parse(
  readFileSync(
    resolve(
      fixturesDir,
      "../../../../PaymentRequestEnvelope/v1/context.jsonld"
    ),
    "utf-8"
  )
) as Record<string, unknown>;

// Hardhat account #0 — the well-known test key both generators pin
// as the secp256k1 signer. A drift here means a generator picked up a
// different key by accident.
const HARDHAT_ACCOUNT_0 = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";

// RFC 8032 zero-seed ed25519 public key. The 32-byte all-zero seed
// produces a deterministic keypair whose pubkey hex is below; both
// generators derive their ed25519 signer from this seed for the same
// reasons (universal reproducibility, drift-resistance).
const RFC8032_ZERO_SEED_PUBKEY_HEX =
  "3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29";

// proof.created every signed fixture carries (conformance/README.md "Pinned
// inputs"); asserting it makes the contract "same signer AND same created".
// Midnight, so sub-second parsing is covered by the round-trip in verify.test.ts.
const FIXTURE_CREATED = "2026-04-01T00:00:00.000Z";

describe("conformance: TS verifies Go-signed", () => {
  it("secp256k1: recovers Hardhat account #0 from the Go-signed fixture", async () => {
    const signed = readFixture("secp256k1-go-signed.json");
    const result = await verifyQuote(signed.toString("utf-8"));
    expect(result.cryptosuite).toBe("EcdsaSecp256k1RecoverySignature2020");
    expect(result.signerAddress.toLowerCase()).toBe(HARDHAT_ACCOUNT_0);
    expect(result.created.toISOString()).toBe(FIXTURE_CREATED);
  });

  it("ed25519: recovers the RFC 8032 zero-seed pubkey from the Go-signed fixture", async () => {
    const signed = readFixture("ed25519-go-signed.json");
    const result = await verifyQuote(signed.toString("utf-8"));
    expect(result.cryptosuite).toBe("Ed25519Signature2020");
    expect(result.ed25519PublicKey).not.toBeNull();
    expect(Buffer.from(result.ed25519PublicKey!).toString("hex")).toBe(
      RFC8032_ZERO_SEED_PUBKEY_HEX
    );
    expect(result.didNetwork).toBe("devnet");
    expect(result.created.toISOString()).toBe(FIXTURE_CREATED);
  });
});

// Stronger pin than verify-each-other: the actual signed bytes must
// match between the Go and TS generators because ed25519 signatures are
// deterministic. A drift here means either the canonicalization, the
// hash composition, or the proof-block assembly has diverged silently
// in one of the two languages.
describe("conformance: ed25519 fixtures are byte-identical across languages", () => {
  it("ed25519-go-signed.json === ed25519-ts-signed.json", () => {
    const goSigned = readFixture("ed25519-go-signed.json");
    const tsSigned = readFixture("ed25519-ts-signed.json");
    expect(goSigned.equals(tsSigned)).toBe(true);
  });
});

// VP-side conformance — extends the FQ pattern above to the
// FulfillmentQuoteEnvelope shape: signVP on one side, verifyVP on the
// other, plus the deterministic-ed25519 byte-identity pin.

function vpHappyOpts(holder: string): VerifyVPOptions {
  return {
    expectedChallenge: "req-fixture-1",
    expectedDomain: "did:web:settler.atum.network",
    expectedHolder: holder,
    now: new Date("2026-04-01T00:00:30Z"),
    maxProofAgeMs: 60 * 60 * 1000,
    maxFutureSkewMs: 60 * 60 * 1000,
  };
}

describe("conformance: TS verifies Go-signed VP", () => {
  it("secp256k1: recovers Hardhat account #0 from the Go-signed VP fixture", async () => {
    const signed = readFixture("secp256k1-go-vp.json");
    const holder = `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`;
    const res = await verifyVP(signed.toString("utf-8"), vpHappyOpts(holder));
    expect(res.cryptosuite).toBe("EcdsaSecp256k1RecoverySignature2020");
    expect(res.holder).toBe(holder);
    expect(res.signerAddress.toLowerCase()).toBe(HARDHAT_ACCOUNT_0);
    expect(res.attestedClaims).toHaveLength(1);
  });

  it("ed25519: recovers the RFC 8032 zero-seed pubkey from the Go-signed VP fixture", async () => {
    const signed = readFixture("ed25519-go-vp.json");
    // pubBase58 derived from the all-zero 32-byte seed.
    const holder =
      "did:pkh:solana:devnet:4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS";
    const res = await verifyVP(signed.toString("utf-8"), vpHappyOpts(holder));
    expect(res.cryptosuite).toBe("Ed25519Signature2020");
    expect(res.holder).toBe(holder);
    expect(res.ed25519PublicKey).not.toBeNull();
    expect(Buffer.from(res.ed25519PublicKey!).toString("hex")).toBe(
      RFC8032_ZERO_SEED_PUBKEY_HEX
    );
    expect(res.didNetwork).toBe("solana:devnet");
  });
});

// The production-realistic multi-type VC shape
// (`type: ["VerifiableCredential", "KnownToAtumVerifiableCredential"]` with the
// known-to-atum/v1 context URL alongside W3C VC v1) verifies AND
// produces byte-identical canonical n-quads across json-gold and
// jsonld.js. The conformance fixtures now embed this shape directly,
// so the byte-identity test below
// (`ed25519-go-vp.json === ed25519-ts-vp.json`) covers the
// canonicalization half; this block additionally exercises the
// verifyVP happy path with requiredVCTypes including the alias to
// pin that the type-policy gate doesn't drop it.
describe("conformance: VP ed25519 with KnownToAtumVerifiableCredential", () => {
  it("verifies under requiredVCTypes including the KnownToAtumVerifiableCredential alias", async () => {
    const signed = readFixture("ed25519-go-vp.json");
    const holder =
      "did:pkh:solana:devnet:4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS";
    const opts: VerifyVPOptions = {
      ...vpHappyOpts(holder),
      requiredVCTypes: [
        "VerifiableCredential",
        "KnownToAtumVerifiableCredential",
      ],
    };
    const res = await verifyVP(signed.toString("utf-8"), opts);
    expect(res.cryptosuite).toBe("Ed25519Signature2020");
    expect(res.holder).toBe(holder);
    expect(res.attestedClaims).toHaveLength(1);
  });
});

// VP byte-identity pin — the load-bearing determinism check for the
// envelope path. Mirror of the FQ-side ed25519 pin above. Drift here
// means the multi-context proof block assembly, keepVerifiableCredential
// strip behavior, or the VC array canonicalization disagreed silently
// across languages.
describe("conformance: ed25519 VP fixtures are byte-identical across languages", () => {
  it("ed25519-go-vp.json === ed25519-ts-vp.json", () => {
    const goSigned = readFixture("ed25519-go-vp.json");
    const tsSigned = readFixture("ed25519-ts-vp.json");
    expect(goSigned.equals(tsSigned)).toBe(true);
  });
});

// Negative VP fixtures: the envelopes above with the credential's
// issuanceDate set to JSON null. Each language signs a pair, and both
// verifiers must refuse all four. Mirror of conformance_test.go's
// TestConformance_VPNullIssuanceDateRefused. The holder signature over each
// envelope is valid, so the refusal comes from the credential check: verifyVP
// reads the credential's issuanceDate only after the signature and the
// signer/holder binding have passed.
describe("conformance: VP with a null credential issuanceDate is refused", () => {
  const holderSecp = `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`;
  const holderEd =
    "did:pkh:solana:devnet:4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS";
  const fixtures: ReadonlyArray<readonly [string, string]> = [
    ["secp256k1-go-vp-null-issuance-date.json", holderSecp],
    ["secp256k1-ts-vp-null-issuance-date.json", holderSecp],
    ["ed25519-go-vp-null-issuance-date.json", holderEd],
    ["ed25519-ts-vp-null-issuance-date.json", holderEd],
  ];

  for (const [file, holder] of fixtures) {
    it(`${file}: verifyVP refuses the credential`, async () => {
      const text = readFixture(file).toString("utf-8");

      // The member must be on the wire and null. A generator that dropped it
      // would exercise the absent case instead. Here the check is
      // load-bearing: absent and null throw the same error.
      const vcs = (JSON.parse(text) as { verifiableCredential: Record<string, unknown>[] })
        .verifiableCredential;
      expect(vcs).toHaveLength(1);
      expect(Object.hasOwn(vcs[0], "issuanceDate")).toBe(true);
      expect(vcs[0].issuanceDate).toBeNull();

      await expect(verifyVP(text, vpHappyOpts(holder))).rejects.toThrow(
        /missing or non-string field "issuanceDate"/
      );
    });
  }

  it("ed25519-go-vp-null-issuance-date.json === ed25519-ts-vp-null-issuance-date.json", () => {
    const goSigned = readFixture("ed25519-go-vp-null-issuance-date.json");
    const tsSigned = readFixture("ed25519-ts-vp-null-issuance-date.json");
    expect(goSigned.equals(tsSigned)).toBe(true);
  });
});

// The issuer of the pinned Known-to-Atum credential every VP fixture carries,
// and the issuer on no trust list of the fixtures' checked credentials.
const PINNED_ISSUER = "did:web:atumlabs.xyz";
const IMPOSTOR = "did:web:impersonator.example";
const pinnedOnly = (d: string) => ({ allowed: d === PINNED_ISSUER, enforced: true });

// expectCheckedNotPassedThrough asserts the fixture's verifiableCredential[1]
// is checked, not passed through: with only PINNED_ISSUER trusted it is
// refused on its issuer, and trusting IMPOSTOR too makes the same fixture
// verify with both credentials checked. Mirror of Go
// assertCheckedNotPassedThrough.
async function expectCheckedNotPassedThrough(text: string, opts: VerifyVPOptions): Promise<void> {
  await expect(verifyVP(text, { ...opts, isIssuerTrusted: pinnedOnly })).rejects.toThrow(
    /verifiableCredential\[1\] issuer .* not in trust anchors/
  );
  const res = await verifyVP(text, {
    ...opts,
    isIssuerTrusted: (d: string) => ({ allowed: d === PINNED_ISSUER || d === IMPOSTOR, enforced: true }),
  });
  expect(res.attestedClaims).toHaveLength(2);
  expect(res.passThroughClaims).toHaveLength(0);
}

// expectPassedThrough asserts the fixture verifies with verifiableCredential[0]
// attested and verifiableCredential[1] passed through. Mirror of Go
// assertPassedThrough.
async function expectPassedThrough(text: string, opts: VerifyVPOptions): Promise<void> {
  const vcs = (JSON.parse(text) as { verifiableCredential: Record<string, unknown>[] }).verifiableCredential;
  expect(vcs).toHaveLength(2);
  const res = await verifyVP(text, opts);
  expect(res.attestedClaims).toEqual([vcs[0]]);
  expect(res.passThroughClaims).toEqual([vcs[1]]);
}

// Mirror of the Go canonical's TestConformance_VPPassThroughThirdPartyCredential.
// Each fixture carries the pinned Known-to-Atum credential followed by a
// third-party credential from an unlisted issuer that fails every per-VC
// check. With Known-to-Atum required (so reserved) and issuer trust strict on
// the pinned issuer, every fixture verifies and the third-party credential
// comes back in passThroughClaims; with no reserved set it is refused.
describe("conformance: an unreserved third-party credential is passed through", () => {
  const holderSecp = `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`;
  const holderEd =
    "did:pkh:solana:devnet:4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS";
  const fixtures: ReadonlyArray<readonly [string, string]> = [
    ["secp256k1-go-vp-pass-through.json", holderSecp],
    ["secp256k1-ts-vp-pass-through.json", holderSecp],
    ["ed25519-go-vp-pass-through.json", holderEd],
    ["ed25519-ts-vp-pass-through.json", holderEd],
  ];

  for (const [file, holder] of fixtures) {
    it(`${file}: verifies, with the third-party credential passed through`, async () => {
      const text = readFixture(file).toString("utf-8");
      const opts: VerifyVPOptions = {
        ...vpHappyOpts(holder),
        requiredVCTypes: ["KnownToAtumVerifiableCredential"],
        isIssuerTrusted: pinnedOnly,
      };
      await expectPassedThrough(text, opts);

      await expect(verifyVP(text, { ...opts, requiredVCTypes: undefined })).rejects.toThrow();
    });
  }

  it("ed25519-go-vp-pass-through.json === ed25519-ts-vp-pass-through.json", () => {
    const goSigned = readFixture("ed25519-go-vp-pass-through.json");
    const tsSigned = readFixture("ed25519-ts-vp-pass-through.json");
    expect(goSigned.equals(tsSigned)).toBe(true);
  });
});

// Mirror of the Go canonical's TestConformance_VPReservedTypeSpellingsAreChecked.
// Each fixture carries the pinned Known-to-Atum credential followed by a
// credential from an issuer on no trust list whose type is the reserved type
// in another JSON-LD spelling, a short name no context defines, no type at
// all, or whose nested status entry has a type no context defines. With
// Known-to-Atum required and issuer trust strict on the pinned issuer it is
// refused on that credential's issuer; trusting that issuer too makes it
// verify with both credentials checked, so it was checked, not passed
// through. A type no context defines, on the credential or nested in it,
// canonicalizes differently in jsonld.js and json-gold, so the Go-signed
// "undefined" and "nested-undefined" fixtures never verify here: their holder
// signature fails. They are refused either way.
describe("conformance: a reserved type in another spelling is checked", () => {
  const holder = `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`;
  const crossLanguageDivergent = new Set(["undefined", "nested-undefined"]);
  for (const spelling of ["iri", "compact", "compact-no-context", "undefined", "empty", "nested-undefined"]) {
    for (const signer of ["go", "ts"]) {
      const file = `secp256k1-${signer}-vp-reserved-${spelling}.json`;
      it(`${file}: checked, never passed through`, async () => {
        const text = readFixture(file).toString("utf-8");
        const base: VerifyVPOptions = {
          ...vpHappyOpts(holder),
          requiredVCTypes: ["KnownToAtumVerifiableCredential"],
        };
        if (crossLanguageDivergent.has(spelling) && signer === "go") {
          await expect(
            verifyVP(text, { ...base, isIssuerTrusted: () => ({ allowed: true, enforced: true }) })
          ).rejects.toThrow(/signer|holder|signature/i);
          return;
        }
        await expectCheckedNotPassedThrough(text, base);
      });
    }
  }
});

// Mirror of the Go canonical's TestConformance_VPPartnerContextCredentialPassesThrough
// and TestConformance_VPSuppliedContextAliasIsChecked. A partner credential
// under its own context passes through when the verifier is given that
// context, and the presentation is refused without it; a partner context term
// standing for the reserved type's IRI makes the credential reserved.
describe("conformance: partner credentials under their own contexts", () => {
  const holder = `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`;
  const contexts = (url: string, file: string): Record<string, unknown> => ({
    [url]: JSON.parse(readFixture(file).toString("utf-8")),
  });
  for (const signer of ["go", "ts"]) {
    const file = `secp256k1-${signer}-vp-partner-context.json`;
    it(`${file}: passes the partner credential through with its context, refused without it`, async () => {
      const text = readFixture(file).toString("utf-8");
      const opts: VerifyVPOptions = {
        ...vpHappyOpts(holder),
        requiredVCTypes: ["KnownToAtumVerifiableCredential"],
        isIssuerTrusted: pinnedOnly,
        extraCredentialContexts: contexts("https://partner.example/credentials/v1", "partner-credentials-v1-context.jsonld"),
      };
      await expectPassedThrough(text, opts);
      await expect(verifyVP(text, { ...opts, extraCredentialContexts: undefined })).rejects.toThrow();
    });
  }

  for (const signer of ["go", "ts"]) {
    const file = `secp256k1-${signer}-vp-partner-alias.json`;
    it(`${file}: a supplied term for the reserved type's IRI is refused`, async () => {
      const text = readFixture(file).toString("utf-8");
      const base: VerifyVPOptions = {
        ...vpHappyOpts(holder),
        requiredVCTypes: ["KnownToAtumVerifiableCredential"],
        extraCredentialContexts: contexts("https://partner.example/membership/v1", "partner-membership-v1-context.jsonld"),
      };
      await expect(verifyVP(text, base)).rejects.toThrow(/credential context refused/);
    });
  }
});

// Mirror of the Go canonical's TestConformance_VPMergedNodeTypeIsChecked. A
// credential whose declared types are all unreserved, but whose subject or
// issuer object names the credential's own id with the Known-to-Atum type:
// JSON-LD merges nodes sharing an @id, so the credential has that type and is
// checked, refused at verifiableCredential[1] once its holder signature
// verifies. It never passes through.
describe("conformance: a type a nested node merges into the credential is checked", () => {
  const holder = `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`;
  for (const name of ["subject-merge", "issuer-merge"]) {
    for (const signer of ["go", "ts"]) {
      const file = `secp256k1-${signer}-vp-reserved-${name}.json`;
      it(`${file}: checked, never passed through`, async () => {
        await expect(
          verifyVP(readFixture(file).toString("utf-8"), {
            ...vpHappyOpts(holder),
            requiredVCTypes: ["KnownToAtumVerifiableCredential"],
            isIssuerTrusted: pinnedOnly,
          })
        ).rejects.toThrow(/verifiableCredential\[1\]/);
      });
    }
  }
});

// Mirror of the Go canonical's TestConformance_VPSuppliedTypeAliasIsChecked.
// A partner context that aliases @type lets a credential declare only
// VerifiableCredential in `type` and the Known-to-Atum type's IRI in another
// member; JSON-LD gives it that type, so it is reserved and checked.
describe("conformance: a type written through a supplied alias of @type is checked", () => {
  const holder = `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`;
  for (const signer of ["go", "ts"]) {
    const file = `secp256k1-${signer}-vp-partner-type-alias.json`;
    it(`${file}: checked, never passed through`, async () => {
      await expectCheckedNotPassedThrough(readFixture(file).toString("utf-8"), {
        ...vpHappyOpts(holder),
        requiredVCTypes: ["KnownToAtumVerifiableCredential"],
        extraCredentialContexts: {
          "https://partner.example/type-alias/v1": JSON.parse(
            readFixture("partner-type-alias-v1-context.jsonld").toString("utf-8")
          ),
        },
      });
    });
  }
});

// PRE-side conformance — the declarationType-set path. The
// fixtures are PaymentRequestEnvelopes (type
// ["VerifiablePresentation","PaymentRequestEnvelope"], signed under the PRE
// declaration @context). They exercise the envelope-context-overlay seam
// (verifyVP.envelopeContextUrl + extraEnvelopeContexts) and the
// declaration-type binding (expectedDeclarationType) on the TS verifier.
function vpHappyOptsPRE(holder: string): VerifyVPOptions {
  return {
    ...vpHappyOpts(holder),
    expectedDeclarationType: PRE_ENVELOPE_TYPE,
    envelopeContextUrl: PRE_CONTEXT_URL,
    extraEnvelopeContexts: { [PRE_CONTEXT_URL]: PRE_CONTEXT },
  };
}

describe("conformance: TS verifies Go-signed PRE VP", () => {
  it("secp256k1: recovers Hardhat account #0 from the Go-signed PRE fixture", async () => {
    const signed = readFixture("secp256k1-go-pre-vp.json");
    const holder = `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`;
    const res = await verifyVP(
      signed.toString("utf-8"),
      vpHappyOptsPRE(holder)
    );
    expect(res.cryptosuite).toBe("EcdsaSecp256k1RecoverySignature2020");
    expect(res.holder).toBe(holder);
    expect(res.signerAddress.toLowerCase()).toBe(HARDHAT_ACCOUNT_0);
    expect(res.attestedClaims).toHaveLength(1);
  });

  // The typed holder proof a payer's wallet signs, by the Go signer: an EIP-712 signature over
  // PaymentRequestEnvelopeProof{proofHash, docHash}. Accepted where the verifier accepts that
  // form, refused where it doesn't.
  it("secp256k1 typed: recovers Hardhat account #0 where the typed form is accepted", async () => {
    const signed = readFixture("secp256k1-typed-go-pre-vp.json").toString("utf-8");
    const holder = `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`;
    const res = await verifyVP(signed, { ...vpHappyOptsPRE(holder), acceptPaymentRequestEnvelopeTypedProof: true });
    expect(res.signerAddress.toLowerCase()).toBe(HARDHAT_ACCOUNT_0);
    expect(res.attestedClaims).toHaveLength(1);
    expect(res.proofForm).toBe("payment_request_typed");
    await expect(verifyVP(signed, vpHappyOptsPRE(holder))).rejects.toThrow();
  });

  // The typed session presentation, by the Go signer: an EIP-712 signature by Hardhat #0 over
  // AtumSessionPresentation{domain, challenge, holder, proofHash, docHash}. Accepted where the
  // verifier accepts that form, refused where it doesn't.
  it("secp256k1 typed session: recovers Hardhat account #0 where the session form is accepted", async () => {
    const signed = readFixture("secp256k1-typed-go-session-vp.json").toString("utf-8");
    const holder = `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`;
    const res = await verifyVP(signed, { ...vpHappyOpts(holder), acceptSessionPresentationTypedProof: true });
    expect(res.signerAddress.toLowerCase()).toBe(HARDHAT_ACCOUNT_0);
    expect(res.proofForm).toBe("session_typed");
    expect(res.contractHolder).toBe(false);
    await expect(verifyVP(signed, vpHappyOpts(holder))).rejects.toThrow();
  });

  // The same, held by a contract wallet that accepts Hardhat #0's signatures (EIP-1271). The stand-in
  // contract recovers the digest it is offered, so it accepts only a signature over the session
  // typed digest.
  it("secp256k1 typed session, contract holder: accepted where the contract accepts the signature", async () => {
    const signed = readFixture("secp256k1-typed-go-session-vp-contract-holder.json").toString("utf-8");
    const contract = "0x000000000000000000000000000000000000c0de";
    const holder = `did:pkh:eip155:1:${contract}`;
    const asked: string[] = [];
    const contractHolderSignature = (chain: string, address: string, digest: Uint8Array, sig: Uint8Array) => {
      asked.push(`${chain}:${address}`);
      return recoverSecp256k1Signer(digest, sig).toLowerCase() === HARDHAT_ACCOUNT_0;
    };
    const res = await verifyVP(signed, {
      ...vpHappyOpts(holder),
      acceptSessionPresentationTypedProof: true,
      contractHolderSignature,
    });
    expect(res.contractHolder).toBe(true);
    expect(res.holder).toBe(holder);
    expect(res.signerAddress.toLowerCase()).toBe(HARDHAT_ACCOUNT_0);
    expect(asked).toEqual([`eip155:1:${contract}`]);
    await expect(verifyVP(signed, { ...vpHappyOpts(holder), acceptSessionPresentationTypedProof: true })).rejects.toThrow();
  });

  // The contract is the last thing asked: a presentation whose credentials fail issuer trust or the
  // required types is refused without a single ask, so a caller with no trusted credential for a
  // contract can't make the verifier spend a network call and a chain read on it. The contract
  // verifier here throws when asked, so asking it first would also turn the credential error into a
  // ContractSignatureUnavailableError, which reads as retryable.
  const credentialFailures: [string, Partial<VerifyVPOptions>, RegExp][] = [
    ["untrusted issuer", { isIssuerTrusted: () => ({ allowed: false, enforced: true }) }, /not in trust anchors/],
    ["required credential type missing", { requiredVCTypes: ["KYCCredential"] }, /no VC declared all requiredVCTypes/],
  ];
  for (const [name, weaken, want] of credentialFailures) {
    it(`secp256k1 typed session, contract holder: the contract is never asked before the credentials pass (${name})`, async () => {
      const signed = readFixture("secp256k1-typed-go-session-vp-contract-holder.json").toString("utf-8");
      const contract = "0x000000000000000000000000000000000000c0de";
      const holder = `did:pkh:eip155:1:${contract}`;
      const asked: string[] = [];
      const contractHolderSignature = (chain: string, address: string) => {
        asked.push(`${chain}:${address}`);
        throw new Error("node timeout");
      };
      const err = await verifyVP(signed, {
        ...vpHappyOpts(holder),
        acceptSessionPresentationTypedProof: true,
        contractHolderSignature,
        ...weaken,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ContractSignatureUnavailableError);
      expect((err as Error).message).toMatch(want);
      expect(asked).toEqual([]);
    });
  }

  it("ed25519: recovers the RFC 8032 zero-seed pubkey from the Go-signed PRE fixture", async () => {
    const signed = readFixture("ed25519-go-pre-vp.json");
    const holder =
      "did:pkh:solana:devnet:4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS";
    const res = await verifyVP(
      signed.toString("utf-8"),
      vpHappyOptsPRE(holder)
    );
    expect(res.cryptosuite).toBe("Ed25519Signature2020");
    expect(res.holder).toBe(holder);
    expect(Buffer.from(res.ed25519PublicKey!).toString("hex")).toBe(
      RFC8032_ZERO_SEED_PUBKEY_HEX
    );
    expect(res.didNetwork).toBe("solana:devnet");
  });

  // The security property the PRE seam exists for: a valid PRE signature must
  // still be REJECTED when the verifier expects a different declaration kind —
  // the type binding (covered by the rdf:type n-quad) is what stops a relabeled
  // envelope. The signature itself is valid; only the type assertion fails.
  it("rejects a PRE when expectedDeclarationType is the wrong kind", async () => {
    const signed = readFixture("secp256k1-go-pre-vp.json");
    const holder = `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`;

    // First prove the SAME fixture verifies cleanly (signature + bindings)
    // under the CORRECT type. The declaration-type gate runs before crypto
    // dispatch, so without this the rejection below could be a false positive
    // (a corrupt fixture would "reject" for the wrong reason). Pinning the
    // positive case makes the type mismatch the sole accept/reject differentiator
    // — i.e. the "signature itself is valid" claim above is now backed by a check.
    const ok = await verifyVP(signed.toString("utf-8"), vpHappyOptsPRE(holder));
    expect(ok.cryptosuite).toBe("EcdsaSecp256k1RecoverySignature2020");

    const opts: VerifyVPOptions = {
      ...vpHappyOptsPRE(holder),
      expectedDeclarationType: "FulfillmentQuoteEnvelope",
    };
    await expect(verifyVP(signed.toString("utf-8"), opts)).rejects.toThrow(
      /declaration-type binding/
    );
  });

  // The case above rejects via the includes-gate when
  // expectedDeclarationType mismatches. This proves the STRONGER property — the
  // declaration type is bound UNDER the holder signature (an rdf:type n-quad),
  // not merely includes-gate-checked. Relabel doc.type to FulfillmentQuoteEnvelope
  // AND set expectedDeclarationType to match, so the includes-gate PASSES — then
  // assert the rejection is a SIGNATURE failure (the recovered signer no longer
  // matches the holder because the tampered type changed the signed bytes), NOT
  // the type gate. The FQE context is added too, so the new type is one the envelope's
  // contexts define.
  it("rejects a relabeled PRE on signature mismatch even when the includes-gate passes", async () => {
    const doc = JSON.parse(
      readFixture("secp256k1-go-pre-vp.json").toString("utf-8")
    ) as Record<string, unknown>;
    const holder = `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`;

    doc["@context"] = [...(doc["@context"] as string[]), FULFILLMENT_QUOTE_ENVELOPE_CONTEXT_URL];
    doc.type = ["VerifiablePresentation", "FulfillmentQuoteEnvelope"];
    const opts: VerifyVPOptions = {
      ...vpHappyOptsPRE(holder),
      expectedDeclarationType: "FulfillmentQuoteEnvelope",
    };

    // Crypto rejection (recovered signer ≠ holder), not the includes-gate.
    await expect(verifyVP(JSON.stringify(doc), opts)).rejects.toThrow(
      /VP signer\/holder mismatch/
    );
  });

  // Every type name must be one the envelope's contexts define, on each cryptosuite, whether
  // or not the caller expects that name. The Go verifier runs the same cases.
  it.each([
    ["secp256k1", "secp256k1-go-pre-vp.json", `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}`],
    [
      "ed25519",
      "ed25519-go-pre-vp.json",
      "did:pkh:solana:devnet:4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS",
    ],
  ])("%s: refuses a PRE with a type appended that its contexts do not define", async (_s, fixture, holder) => {
    const doc = JSON.parse(readFixture(fixture).toString("utf-8")) as Record<string, unknown>;
    await expect(verifyVP(JSON.stringify(doc), vpHappyOptsPRE(holder))).resolves.toBeDefined();

    for (const [appended, expected] of [
      ["FulfillmentQuoteEnvelope", "FulfillmentQuoteEnvelope"],
      ["FulfillmentQuoteEnvelope", "PaymentRequestEnvelope"],
      ["Unknown", "PaymentRequestEnvelope"],
    ]) {
      const relabeled = { ...doc, type: [...(doc.type as string[]), appended] };
      await expect(
        verifyVP(JSON.stringify(relabeled), {
          ...vpHappyOptsPRE(holder),
          expectedDeclarationType: expected,
        }),
      ).rejects.toThrow(/names a type its @context does not define/);
    }
  });
});

// PRE byte-identity pin — strongest cross-language proof for the
// declarationType-set path. Mirror of the FQE VP pin: the PRE envelope's
// ed25519 signature is RFC 8032 deterministic, so the declaration @context
// overlay + the PaymentRequestEnvelope rdf:type n-quad MUST canonicalize
// identically under json-gold and jsonld.js.
describe("conformance: ed25519 PRE VP fixtures are byte-identical across languages", () => {
  it("ed25519-go-pre-vp.json === ed25519-ts-pre-vp.json", () => {
    const goSigned = readFixture("ed25519-go-pre-vp.json");
    const tsSigned = readFixture("ed25519-ts-pre-vp.json");
    expect(goSigned.equals(tsSigned)).toBe(true);
  });
});

// VC-proof side conformance. Mirror of conformance_test.go's
// VC-proof block. The JWK sidecar (vc-issuer-{secp256k1,ed25519}.jwk.json,
// emitted only by the Go generator) is loaded as the mock resolver's
// published key set — both languages pin the same issuer keys so a
// single source of truth on the sidecar is sufficient.

function jwkSidecarResolver(sidecarFile: string): IssuerKeyResolver {
  const body = readFixture(sidecarFile).toString("utf-8");
  const parsed = JSON.parse(body) as {
    $comment?: string;
    vmSet: Array<{
      id: string;
      type: string;
      publicKeyJwk: Record<string, unknown>;
    }>;
  };
  const vmSet: VerificationMethodSet = parsed.vmSet.map((entry) => ({
    id: entry.id,
    type: entry.type,
    publicKeyJwk: entry.publicKeyJwk,
  }));
  return {
    resolve: async (_issuerDID: string) => vmSet,
  };
}

// SCOPE NOTE: the predicate list includes the
// atum-specific bindings — `kta:KnownToAtumVerifiableCredential`
// (the @type alias retired here for cross-language byte-identity) and
// `kta:role` (the production-emitted claim field on credentialSubject).
// The previous fixture-only placeholder `knownToAtum: true` is gone;
// the fixture matches what the production issuer actually emits.
//
// The known-to-atum context also carries a defensive `knownToAtum` binding (xsd:boolean)
// to the known-to-atum context — exercised separately by the
// "knownToAtum field binding" describe block below — so the canonical
// example the reviewer flagged is closed for any future producer that
// does start emitting the field.
describe("conformance: TS verifies Go-signed VC proof", () => {
  it("secp256k1: VC signed by Go verifies against the JWK sidecar resolver", async () => {
    const signed = readFixture("secp256k1-go-vc-proof.json").toString("utf-8");
    const vc = JSON.parse(signed) as Record<string, unknown>;
    const resolver = jwkSidecarResolver("vc-issuer-secp256k1.jwk.json");
    await expect(verifyVCProof(vc, resolver)).resolves.toBeUndefined();
    await assertVCNquadsBindLoadBearingTerms(vc, "secp256k1-go-vc-proof");
  });

  it("ed25519: VC signed by Go verifies against the JWK sidecar resolver", async () => {
    const signed = readFixture("ed25519-go-vc-proof.json").toString("utf-8");
    const vc = JSON.parse(signed) as Record<string, unknown>;
    const resolver = jwkSidecarResolver("vc-issuer-ed25519.jwk.json");
    await expect(verifyVCProof(vc, resolver)).resolves.toBeUndefined();
    await assertVCNquadsBindLoadBearingTerms(vc, "ed25519-go-vc-proof");
  });
});

// assertVCNquadsBindLoadBearingTerms canonicalizes a VC body (proof
// stripped) via the exported canonicalize and asserts that the load-
// bearing predicates the verifier counts on appear in the canonical
// n-quads. Mirror of Go's assertVCNquadsBindLoadBearingTerms in
// conformance_test.go; both sides MUST agree on which predicates count
// as load-bearing or one language could silently un-attest a claim the
// other still attests.
//
// Adds the orthogonal property
// "the load-bearing predicates were in the signed bytes" on top of the
// existing "the signature verifies" assertion. The list extends to
// the atum-specific bindings:
// `kta:KnownToAtumVerifiableCredential` (@type alias for cross-language
// byte-identity) and `kta:role` (the production-emitted claim field).
async function assertVCNquadsBindLoadBearingTerms(
  vc: Record<string, unknown>,
  fixtureLabel: string
): Promise<void> {
  const stripped = { ...vc };
  delete (stripped as Record<string, unknown>)["proof"];
  const nquads = await canonicalize(stripped);
  // Vitest doesn't have a per-test t.Logf equivalent; print on
  // failure only via expect.fail context. Always log to aid the
  // reviewer reading test output (matches the Go side's t.Logf).
  // eslint-disable-next-line no-console
  console.log(`${fixtureLabel} canonical n-quads (proof stripped):\n${nquads}`);
  const requiredPredicates = [
    // W3C VC v1 — load-bearing for ANY VC's identity.
    "<https://www.w3.org/2018/credentials#credentialSubject>",
    "<https://www.w3.org/2018/credentials#issuer>",
    "<https://www.w3.org/2018/credentials#issuanceDate>",
    // atum-specific bindings the issuer emits.
    "<https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential>",
    "<https://schemas.atum.xyz/credentials/known-to-atum/v1#role>",
  ];
  for (const p of requiredPredicates) {
    expect(
      nquads,
      `${fixtureLabel} canonical n-quads missing required predicate ${p} — claim is in JSON but not in signed bytes:\n${nquads}`
    ).toContain(p);
  }
}

// Mirror of Go's TestKnownToAtumFieldBinding (conformance_test.go).
// Pins the defensive binding for the `knownToAtum` boolean field on the
// known-to-atum v1 context. Production credentials don't emit this
// field today (the fixture above carries `role: "settler"`, not
// `knownToAtum: true`); the field is bound defensively so a
// future issuer code change that DOES start emitting it won't have its
// claim silently dropped during URDNA2015 expansion.
//
// Both languages MUST agree on the binding — a Go-only or TS-only
// binding would produce different canonical n-quads cross-language
// and break ed25519 signature byte-identity. The synthetic VC body
// below matches the Go test's exactly; vary either and both must move
// together.
describe("knownToAtum field binding (defensive)", () => {
  it("kta:knownToAtum appears in canonical n-quads when a producer emits the field", async () => {
    const doc: Record<string, unknown> = {
      "@context": [
        W3C_VC_V1_CONTEXT_URL,
        KNOWN_TO_ATUM_V1_CONTEXT_URL,
      ],
      id: "urn:uuid:vc-knowntoatum-binding-test",
      type: ["VerifiableCredential", "KnownToAtumVerifiableCredential"],
      issuer: "did:web:atumlabs.xyz",
      issuanceDate: "2026-01-01T00:00:00Z",
      credentialSubject: {
        id: "did:pkh:eip155:1:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
        knownToAtum: true,
      },
    };
    const nquads = await canonicalize(doc);
    // eslint-disable-next-line no-console
    console.log(`synthetic knownToAtum VC canonical n-quads:\n${nquads}`);
    expect(
      nquads,
      `canonical n-quads missing kta:knownToAtum predicate — the defensive binding isn't taking effect, future producers that emit this field would have it silently dropped:\n${nquads}`
    ).toContain(
      "<https://schemas.atum.xyz/credentials/known-to-atum/v1#knownToAtum>"
    );
    // Boolean object — confirms @type: xsd:boolean in the binding
    // actually types the value. Without this, the field could bind but
    // with the wrong type, which would still drop or mis-canonicalize.
    expect(
      nquads,
      `canonical n-quads missing the xsd:boolean object for knownToAtum — the binding's @type isn't taking effect:\n${nquads}`
    ).toContain(`"true"^^<http://www.w3.org/2001/XMLSchema#boolean>`);
  });
});

// Byte-identity pin for the ed25519 VC-proof fixture. Same RFC 8032
// determinism contract as the FQ + VP halves above.
describe("conformance: ed25519 VC-proof fixtures are byte-identical across languages", () => {
  it("ed25519-go-vc-proof.json === ed25519-ts-vc-proof.json", () => {
    const goSigned = readFixture("ed25519-go-vc-proof.json");
    const tsSigned = readFixture("ed25519-ts-vc-proof.json");
    expect(goSigned.equals(tsSigned)).toBe(true);
  });
});

// Known-to-atum v2 credentials. Mirror of conformance_test.go's
// TestConformance_VerifyTSSignedKnownToAtumV2VCProofs. v2 adds the
// quoteAwarder and merchant roles, which v1 does not define; under v1 a
// credential's signature does not cover either role. Each fixture is a
// credential the issuer would emit under v2, signed in Go and verified here.
// Beyond verifying, each case checks that the role is in the signed bytes:
// changing the role, or naming the v1 context instead, must break the
// signature.
const KNOWN_TO_ATUM_V2_CONFORMANCE = [
  { name: "kta-v2-quote-awarder", role: "quoteAwarder", relabel: "merchant" },
  { name: "kta-v2-merchant", role: "merchant", relabel: "quoteAwarder" },
];
const KNOWN_TO_ATUM_V2_SUITES = [
  { suite: "secp256k1", sidecar: "vc-issuer-secp256k1.jwk.json" },
  { suite: "ed25519", sidecar: "vc-issuer-ed25519.jwk.json" },
];
const KTA_VOCABULARY = "https://schemas.atum.xyz/credentials/known-to-atum/v1#";

async function expectSignatureInvalid(
  change: string,
  vc: Record<string, unknown>,
  resolver: IssuerKeyResolver,
  extraCredentialContexts?: Record<string, unknown>,
): Promise<void> {
  let caught: unknown;
  try {
    await verifyVCProof(vc, resolver, { extraCredentialContexts });
  } catch (err) {
    caught = err;
  }
  expect(caught, `verifyVCProof accepted the credential with ${change}`).toBeInstanceOf(
    VPVCProofError,
  );
  expect((caught as VPVCProofError).reason, `with ${change}`).toBe("signatureInvalid");
}

describe("conformance: TS verifies Go-signed known-to-atum v2 credentials", () => {
  for (const c of KNOWN_TO_ATUM_V2_CONFORMANCE) {
    for (const s of KNOWN_TO_ATUM_V2_SUITES) {
      const fixture = `${s.suite}-go-vc-proof-${c.name}.json`;
      it(`${fixture}: verifies, and its signature covers the ${c.role} role`, async () => {
        const vc = JSON.parse(readFixture(fixture).toString("utf-8")) as Record<string, unknown>;
        const resolver = jwkSidecarResolver(s.sidecar);
        await expect(verifyVCProof(vc, resolver)).resolves.toBeUndefined();
        expect((vc.credentialSubject as Record<string, unknown>).role).toBe(c.role);
        await assertVCNquadsBindLoadBearingTerms(vc, fixture);

        const body = structuredClone(vc);
        delete body.proof;
        expect(await canonicalize(body)).toContain(
          `<${KTA_VOCABULARY}role> <${KTA_VOCABULARY}${c.role}> `,
        );

        const relabeled = structuredClone(vc);
        (relabeled.credentialSubject as Record<string, unknown>).role = c.relabel;
        await expectSignatureInvalid(`role ${c.relabel}`, relabeled, resolver);

        const underV1 = structuredClone(vc);
        underV1["@context"] = [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL];
        await expectSignatureInvalid("the v1 context", underV1, resolver);
      });
    }
  }

  it("ed25519 v2 fixtures are byte-identical across languages", () => {
    for (const c of KNOWN_TO_ATUM_V2_CONFORMANCE) {
      const goSigned = readFixture(`ed25519-go-vc-proof-${c.name}.json`);
      const tsSigned = readFixture(`ed25519-ts-vc-proof-${c.name}.json`);
      expect(goSigned.equals(tsSigned), `${c.name} ed25519 fixtures byte-diverged`).toBe(true);
    }
  });
});

// Mirror of conformance_test.go's TestConformance_PartnerVCProof and
// TestConformance_PartnerPREVP. A credential under a partner's own context,
// signed in each language with that context supplied: the other language
// verifies it with the context and refuses it without, and its signature
// covers riskScore, a term the partner context defines. The same credential,
// about the holder, inside a PaymentRequestEnvelope verifies with every
// credential checked.
const PARTNER_CONTEXT_URL = "https://partner.example/credentials/v1";
const partnerContexts = (): Record<string, unknown> => ({
  [PARTNER_CONTEXT_URL]: JSON.parse(readFixture("partner-credentials-v1-context.jsonld").toString("utf-8")),
});
const PARTNER_SUITES = [
  { suite: "secp256k1", sidecar: "vc-issuer-secp256k1.jwk.json", holder: `did:pkh:eip155:1:${HARDHAT_ACCOUNT_0}` },
  {
    suite: "ed25519",
    sidecar: "vc-issuer-ed25519.jwk.json",
    holder: "did:pkh:solana:devnet:4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS",
  },
];

describe("conformance: a partner credential signed under its own context", () => {
  for (const s of PARTNER_SUITES) {
    for (const signer of ["go", "ts"]) {
      const file = `${s.suite}-${signer}-vc-proof-partner.json`;
      it(`${file}: verifies with the partner context, refused without it, and covers riskScore`, async () => {
        const vc = JSON.parse(readFixture(file).toString("utf-8")) as Record<string, unknown>;
        const resolver = jwkSidecarResolver(s.sidecar);
        await expect(verifyVCProof(vc, resolver, { extraCredentialContexts: partnerContexts() })).resolves.toBeUndefined();
        await expect(verifyVCProof(vc, resolver)).rejects.toThrow(PARTNER_CONTEXT_URL);

        expect((vc.credentialSubject as Record<string, unknown>).riskScore).toBe("low");
        const flipped = structuredClone(vc);
        (flipped.credentialSubject as Record<string, unknown>).riskScore = "high";
        await expectSignatureInvalid("riskScore high", flipped, resolver, partnerContexts());
      });
    }
  }

  // Mirror of conformance_test.go's TestConformance_Ed25519ProofValueIsReadByItsExactName.
  it("an ed25519 proofValue under another letter case is no proofValue", async () => {
    for (const signer of ["go", "ts"]) {
      const vc = JSON.parse(readFixture(`ed25519-${signer}-vc-proof-partner.json`).toString("utf-8")) as Record<
        string,
        unknown
      >;
      const { proofValue, ...proof } = vc.proof as Record<string, unknown>;
      const renamed = { ...vc, proof: { ...proof, ProofValue: proofValue } };
      await expect(
        verifyVCProof(renamed, jwkSidecarResolver("vc-issuer-ed25519.jwk.json"), {
          extraCredentialContexts: partnerContexts(),
        })
      ).rejects.toThrow(/"proofValue" is missing/);
    }
  });

  it("ed25519 partner fixtures are byte-identical across languages", () => {
    for (const s of PARTNER_SUITES.filter((p) => p.suite === "ed25519")) {
      for (const kind of ["vc-proof-partner", "pre-vp-partner"]) {
        const goSigned = readFixture(`${s.suite}-go-${kind}.json`);
        const tsSigned = readFixture(`${s.suite}-ts-${kind}.json`);
        expect(goSigned.equals(tsSigned), `${s.suite} ${kind} fixtures byte-diverged`).toBe(true);
      }
    }
  });
});

describe("conformance: a PaymentRequestEnvelope carrying a partner credential", () => {
  for (const s of PARTNER_SUITES) {
    for (const signer of ["go", "ts"]) {
      const file = `${s.suite}-${signer}-pre-vp-partner.json`;
      it(`${file}: verifies with every credential checked, and only with the partner context`, async () => {
        const text = readFixture(file).toString("utf-8");
        const opts: VerifyVPOptions = { ...vpHappyOptsPRE(s.holder), extraCredentialContexts: partnerContexts() };
        const res = await verifyVP(text, opts);
        expect(res.holder).toBe(s.holder);
        expect(res.attestedClaims).toHaveLength(2);
        expect(res.passThroughClaims).toHaveLength(0);

        const partner = res.attestedClaims[1] as Record<string, unknown>;
        expect(partner.type).toEqual(["VerifiableCredential", "PartnerAttestationCredential"]);
        await expect(
          verifyVCProof(partner, jwkSidecarResolver(s.sidecar), { extraCredentialContexts: partnerContexts() })
        ).resolves.toBeUndefined();

        // A partner credential declaring a required type has its proof checked under the same
        // contexts.
        const checked = await verifyVP(text, {
          ...opts,
          requiredVCTypes: ["PartnerAttestationCredential"],
          verifyVCProofs: jwkSidecarResolver(s.sidecar),
        });
        expect(checked.vcProofsVerifiedCount).toBe(1);
        expect(checked.attestedClaims).toHaveLength(1);
        expect(checked.passThroughClaims).toHaveLength(1);

        // verifyVP refuses what checkCredentialContexts refuses.
        const httpURL = { "http://partner.example/credentials/v1": partnerContexts()[PARTNER_CONTEXT_URL] };
        await expect(verifyVP(text, { ...opts, extraCredentialContexts: httpURL })).rejects.toThrow(
          /credential context refused: .* must be an https URL/
        );

        await expect(verifyVP(text, { ...opts, extraCredentialContexts: undefined })).rejects.toThrow();
        await expect(verifyVP(text, { ...opts, expectedChallenge: "req-fixture-2" })).rejects.toThrow();
      });
    }
  }
});

// Mirror of conformance_test.go's TestConformance_CredentialContextDocumentRefusals: both
// languages give every row of the committed table its verdict. Each row's context is JSON text,
// the @context of a document supplied under a partner URL.
describe("conformance: credential context document refusals", () => {
  const table = JSON.parse(readFixture("credential-context-document-refusals.json").toString("utf-8")) as {
    contexts: { name: string; context: string; refused: boolean }[];
  };
  it("has rows", () => expect(table.contexts.length).toBeGreaterThan(0));
  for (const row of table.contexts) {
    it(`${row.name}: ${row.refused ? "refused" : "accepted"}`, () => {
      const document = { "@context": JSON.parse(row.context) as unknown };
      const check = () => checkCredentialContexts({ [PARTNER_CONTEXT_URL]: document }, "test");
      if (row.refused) expect(check).toThrow(/^test: credential context refused: /);
      else expect(check).not.toThrow();
    });
  }
});

// Mirror of credential_members_test.go's TestConformance_CredentialMemberRefusals: both languages
// give every row of the committed table its verdict and reason.
describe("conformance: credential member refusals", () => {
  const table = JSON.parse(readFixture("credential-member-refusals.json").toString("utf-8")) as {
    rows: { name: string; edits: { path: string[]; value: unknown }[]; refused: string | null }[];
  };
  it("has rows", () => expect(table.rows.length).toBeGreaterThan(0));
  for (const row of table.rows) {
    it(`${row.name}: ${row.refused ?? "accepted"}`, async () => {
      const vc = JSON.parse(readFixture("secp256k1-ts-vc-proof-partner.json").toString("utf-8")) as Record<string, unknown>;
      for (const edit of row.edits) {
        let node = vc;
        for (const key of edit.path.slice(0, -1)) node = node[key] as Record<string, unknown>;
        node[edit.path[edit.path.length - 1]] = edit.value;
      }
      const check = checkCredentialMembersSigned(vc, partnerContexts(), "test");
      if (row.refused === null) await expect(check).resolves.toBeUndefined();
      else await expect(check).rejects.toThrow(`test: credential member not signed: ${row.refused}, which no signature covers`);
    });
  }
});

// Mirror of conformance_test.go's TestConformance_CredentialContextRefusals:
// both languages give every row of the committed table its verdict.
describe("conformance: credential context refusals", () => {
  const table = JSON.parse(readFixture("credential-context-refusals.json").toString("utf-8")) as {
    urls: { url: string; refused: boolean; why: string }[];
  };
  const document = partnerContexts()[PARTNER_CONTEXT_URL];
  for (const row of table.urls) {
    it(`${JSON.stringify(row.url)}: ${row.refused ? "refused" : "accepted"} (${row.why})`, () => {
      const check = () => checkCredentialContexts({ [row.url]: document }, "test");
      if (row.refused) expect(check).toThrow(/^test: credential context refused: /);
      else expect(check).not.toThrow();
    });
  }
});

// TS leg of the content-addressed quote_hash parity contract. Asserts
// computeQuoteHash reproduces the committed golden for every signed fixture;
// the Go conformance_test.go (TestConformance_QuoteHashMatchesGolden) asserts
// the same golden from ComputeQuoteHash. Both matching this one committed
// file is what pins Go↔TS quote_hash parity. Rebaseline: see conformance/README.md.
describe("conformance: content-addressed quote_hash parity (Go↔TS golden)", () => {
  const golden = JSON.parse(
    readFileSync(resolve(fixturesDir, "..", "quote-hash-golden.json"), "utf-8")
  ) as Record<string, string>;

  for (const name of [
    "secp256k1-go-signed.json",
    "secp256k1-ts-signed.json",
    "ed25519-go-signed.json",
    "ed25519-ts-signed.json",
  ]) {
    it(`${name}: computeQuoteHash matches the committed golden`, async () => {
      const got = await computeQuoteHash(readFixture(name).toString("utf-8"));
      expect(got).toBe(golden[name]);
    });
  }
});

// Mirror of conformance_test.go's TestConformance_EnvelopeDecodeRefusals: the
// verifier refuses while decoding exactly the rows the committed table marks
// refused, a credential row's credential on its own too, and accepts exactly
// the rows marked accepted, as Go does.
describe("conformance: envelope decode refusals", () => {
  type Row = {
    name: string;
    at: "envelope" | "proof" | "credential" | "first credential";
    member: string;
    value?: unknown;
    absent?: boolean;
    rename?: string;
    whole?: unknown;
    copies?: number;
    refused: boolean;
    accepted?: boolean;
  };
  const table = JSON.parse(readFixture("envelope-decode-refusals.json").toString("utf-8")) as { rows: Row[] };
  const base = readFixture("secp256k1-ts-pre-vp-partner.json").toString("utf-8");
  const opts: VerifyVPOptions = { ...vpHappyOptsPRE(PARTNER_SUITES[0].holder), extraCredentialContexts: partnerContexts() };
  const issuerKeys = jwkSidecarResolver("vc-issuer-secp256k1.jwk.json");

  function apply(doc: Record<string, any>, row: Row): void {
    const vcs = doc.verifiableCredential as unknown[];
    if ("whole" in row) {
      vcs[1] = row.whole;
      return;
    }
    if (row.copies) {
      doc.verifiableCredential = Array.from({ length: row.copies }, () => vcs[1]);
      return;
    }
    const target = {
      envelope: doc,
      proof: doc.proof,
      credential: vcs[1] as Record<string, unknown>,
      "first credential": vcs[0] as Record<string, unknown>,
    }[row.at];
    if (row.absent) {
      delete target[row.member];
    } else if (row.rename) {
      const value = "value" in row ? row.value : target[row.member];
      delete target[row.member];
      target[row.rename] = value;
    } else {
      target[row.member] = row.value;
    }
  }

  it("has rows", () => expect(table.rows.length).toBeGreaterThan(0));
  for (const row of table.rows) {
    it(`${row.name}: ${row.refused ? "refused" : "decodes"}`, async () => {
      const doc = JSON.parse(base) as Record<string, any>;
      apply(doc, row);
      const message = await verifyVP(JSON.stringify(doc), opts).then(
        () => "",
        (e: unknown) => (e instanceof Error ? e.message : String(e))
      );
      expect(message.startsWith("verifyVP: malformed envelope: ")).toBe(row.refused);
      expect(message === "").toBe(row.accepted === true);
      if (row.at !== "credential") return;
      const vc = (doc.verifiableCredential as unknown[])[1] as Record<string, unknown>;
      const alone = await verifyVCProof(vc, issuerKeys, { extraCredentialContexts: partnerContexts() }).then(
        () => "",
        (e: unknown) => (e instanceof Error ? e.message : String(e))
      );
      expect(alone.startsWith("verifyVCProof: malformed credential: ")).toBe(row.refused);
    });
  }
});
