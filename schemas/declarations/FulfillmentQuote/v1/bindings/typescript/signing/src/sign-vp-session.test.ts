import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { SigningKey, Wallet, getBytes } from "ethers";
import { sessionPresentationTypedDigest } from "@atum-labs/ld-data-integrity";
import type { VerifiableCredential } from "@atum-labs/schema-declarations/FulfillmentQuoteEnvelope/v1/bindings/typescript";

import { prepareVPHashes } from "./prepare-vp.js";
import { signSessionPresentationWithTypedDataSigner, signVPWithSigner, signVPWithTypedDataSigner } from "./sign-vp.js";
import { verifyVP, type VerifyVPOptions } from "./verify-vp.js";
import { W3C_VC_V1_CONTEXT_URL } from "./canonicalize.js";

// The typed form of the session presentation. Mirror of verify_vp_session_test.go.

const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const wallet = new Wallet(KEY);
const EOA_HOLDER = `did:pkh:eip155:1:${wallet.address.toLowerCase()}`;
const CHALLENGE = "req-fixture-1";
const DOMAIN = "did:web:settler.atum.network";
const CREATED = "2026-04-01T00:00:00.000Z";

function credentials(holder: string): VerifiableCredential[] {
  return [
    {
      "@context": [W3C_VC_V1_CONTEXT_URL, "https://schemas.atum.xyz/credentials/known-to-atum/v1"],
      id: "urn:uuid:5b5d7e0e-9d27-4f1f-a5db-3a52cfb24d2f",
      type: ["VerifiableCredential", "KnownToAtumVerifiableCredential"],
      issuer: "did:web:atumlabs.xyz",
      issuanceDate: "2026-01-01T00:00:00Z",
      credentialSubject: { id: holder, role: "psp" },
      proof: {
        type: "EcdsaSecp256k1RecoverySignature2020",
        created: "2026-01-01T00:00:00Z",
        verificationMethod: "did:web:atumlabs.xyz#key-1",
        proofPurpose: "assertionMethod",
      },
    } as unknown as VerifiableCredential,
  ];
}

function signOptions(holder: string, domain = DOMAIN) {
  return { holder, verificationMethod: `${holder}#blockchainAccountId`, challenge: CHALLENGE, domain, created: CREATED };
}

function verifyOptions(holder: string, extra: Partial<VerifyVPOptions> = {}): VerifyVPOptions {
  return {
    expectedChallenge: CHALLENGE,
    expectedDomain: DOMAIN,
    expectedHolder: holder,
    now: new Date("2026-04-01T00:00:30Z"),
    maxProofAgeMs: 60 * 60 * 1000,
    acceptSessionPresentationTypedProof: true,
    ...extra,
  };
}

function sessionSigned(holder: string) {
  return signSessionPresentationWithTypedDataSigner(credentials(holder), wallet, signOptions(holder));
}

function rawSigned(holder: string) {
  return signVPWithSigner(
    credentials(holder),
    {
      signDigest: (digest) => {
        const sig = new SigningKey(KEY).sign(digest);
        const out = new Uint8Array(65);
        out.set(getBytes(sig.r), 0);
        out.set(getBytes(sig.s), 32);
        out[64] = sig.yParity;
        return out;
      },
    },
    signOptions(holder)
  );
}

const PRE_CONTEXT_URL = "https://schemas.atum.network/declarations/PaymentRequestEnvelope/v1/context.jsonld";
const PRE_CONTEXT = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../../PaymentRequestEnvelope/v1/context.jsonld"), "utf-8")
) as Record<string, unknown>;

function preSignOptions(holder: string) {
  return {
    ...signOptions(holder),
    declarationType: "PaymentRequestEnvelope",
    envelopeContextUrl: PRE_CONTEXT_URL,
    extraEnvelopeContexts: { [PRE_CONTEXT_URL]: PRE_CONTEXT },
  };
}

// A PaymentRequestEnvelope signed in the session form, which no signer here produces: the envelope's
// hashes are read off the typed signer's request, then the session digest over them is signed raw.
async function preSignedInSessionForm(holder: string) {
  let hashes: { proofHash: string; docHash: string } | undefined;
  await signVPWithTypedDataSigner(
    credentials(holder),
    {
      getAddress: () => wallet.address,
      signTypedData: async (_d, _t, message) => {
        hashes = message as typeof hashes;
        throw new Error("captured");
      },
    },
    preSignOptions(holder)
  ).catch(() => undefined);
  if (!hashes) throw new Error("the typed signer was never asked");
  const digest = sessionPresentationTypedDigest(DOMAIN, CHALLENGE, holder, getBytes(hashes.proofHash), getBytes(hashes.docHash));
  return signVPWithSigner(credentials(holder), { signDigest: () => vZeroOne(new SigningKey(KEY).sign(digest)) }, preSignOptions(holder));
}

function preVerifyOptions(holder: string, extra: Partial<VerifyVPOptions> = {}): VerifyVPOptions {
  return verifyOptions(holder, {
    expectedDeclarationType: "PaymentRequestEnvelope",
    envelopeContextUrl: PRE_CONTEXT_URL,
    extraEnvelopeContexts: { [PRE_CONTEXT_URL]: PRE_CONTEXT },
    acceptPaymentRequestEnvelopeTypedProof: true,
    ...extra,
  });
}

function vZeroOne(sig: { r: string; s: string; yParity: number }): Uint8Array {
  const out = new Uint8Array(65);
  out.set(getBytes(sig.r), 0);
  out.set(getBytes(sig.s), 32);
  out[64] = sig.yParity;
  return out;
}

function fqeSignOptions(holder: string) {
  return { ...signOptions(holder), declarationType: "FulfillmentQuoteEnvelope" };
}

// A FulfillmentQuoteEnvelope signed in the session form, which no signer here produces: the session
// digest over the envelope's own hashes, signed raw.
async function fqeSignedInSessionForm(holder: string) {
  const { hashes, assemble } = await prepareVPHashes(credentials(holder), fqeSignOptions(holder));
  const digest = sessionPresentationTypedDigest(DOMAIN, CHALLENGE, holder, hashes.proofHash, hashes.docHash);
  return assemble(vZeroOne(new SigningKey(KEY).sign(digest)));
}

describe("session presentation, typed form", () => {
  it("verifies where accepted and reports the form", async () => {
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(EOA_HOLDER), wallet, signOptions(EOA_HOLDER));
    const res = await verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(EOA_HOLDER));
    expect(res.proofForm).toBe("session_typed");
    expect(res.signerAddress).toBe(wallet.address.toLowerCase());
  });

  it("is refused by a verifier that doesn't accept the form", async () => {
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(EOA_HOLDER), wallet, signOptions(EOA_HOLDER));
    await expect(
      verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(EOA_HOLDER, { acceptSessionPresentationTypedProof: false }))
    ).rejects.toThrow();
  });

  // The holder is always the key that signed. A presentation correctly signed in the session form,
  // naming another account as its holder, is refused at the verifier with the form accepted, as it is
  // with any option a JavaScript caller may still pass for a contract holder.
  it("refuses a well-formed session presentation that names another holder than its signer", async () => {
    const own = await signSessionPresentationWithTypedDataSigner(credentials(EOA_HOLDER), wallet, signOptions(EOA_HOLDER));
    await expect(verifyVP(own as unknown as Record<string, unknown>, verifyOptions(EOA_HOLDER))).resolves.toBeDefined();

    const OTHER_HOLDER = "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa";
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(OTHER_HOLDER), wallet, signOptions(OTHER_HOLDER));
    await expect(verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(OTHER_HOLDER))).rejects.toThrow(
      /VP signer\/holder mismatch/
    );
    const obsolete = { contractHolderSignature: () => true } as unknown as Partial<VerifyVPOptions>;
    await expect(verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(OTHER_HOLDER, obsolete))).rejects.toThrow(
      /VP signer\/holder mismatch/
    );
  });

  it("reports the raw form", async () => {
    const res = await verifyVP((await rawSigned(EOA_HOLDER)) as unknown as Record<string, unknown>, verifyOptions(EOA_HOLDER));
    expect(res.proofForm).toBe("raw");
  });

  it("binds the environment: typed data for another domain doesn't verify here", async () => {
    // Signed as if for did:web:other, but carrying this environment's proof.domain: a signer that
    // signed typed data for another environment.
    const forOther = await signSessionPresentationWithTypedDataSigner(
      credentials(EOA_HOLDER),
      {
        getAddress: () => wallet.address,
        signTypedData: (domain, types, message) => wallet.signTypedData(domain, types, { ...message, domain: "did:web:other" }),
      },
      signOptions(EOA_HOLDER)
    ).catch((e) => e);
    // signTypedProof refuses a signature that doesn't recover over the requested data, so the
    // signer side already catches it; the verifier side is pinned in Go.
    expect(forOther).toBeInstanceOf(Error);
  });

  it("takes the domain from the presentation: one signed for another environment verifies there", async () => {
    const other = "did:web:auth.other.example";
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(EOA_HOLDER), wallet, signOptions(EOA_HOLDER, other));
    const res = await verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(EOA_HOLDER, { expectedDomain: other }));
    expect(res.proofForm).toBe("session_typed");
  });

  it("is never taken by a declared envelope, though the verifier accepts it", async () => {
    // The raw control verifies, so the refusal is the form's.
    const raw = await signVPWithSigner(
      credentials(EOA_HOLDER),
      { signDigest: (digest) => vZeroOne(new SigningKey(KEY).sign(digest)) },
      preSignOptions(EOA_HOLDER)
    );
    await expect(verifyVP(raw as unknown as Record<string, unknown>, preVerifyOptions(EOA_HOLDER))).resolves.toBeDefined();
    const signed = await preSignedInSessionForm(EOA_HOLDER);
    await expect(verifyVP(signed as unknown as Record<string, unknown>, preVerifyOptions(EOA_HOLDER))).rejects.toThrow();
  });

  // A FulfillmentQuoteEnvelope neither: it takes the settler form, never the session form.
  it("is never taken by a FulfillmentQuoteEnvelope, though the verifier accepts it", async () => {
    const fqeVerify = verifyOptions(EOA_HOLDER, { expectedDeclarationType: "FulfillmentQuoteEnvelope" });
    // The raw control verifies, so the refusal is the form's.
    const raw = await signVPWithSigner(
      credentials(EOA_HOLDER),
      { signDigest: (digest) => vZeroOne(new SigningKey(KEY).sign(digest)) },
      fqeSignOptions(EOA_HOLDER)
    );
    await expect(verifyVP(raw as unknown as Record<string, unknown>, fqeVerify)).resolves.toBeDefined();
    const signed = await fqeSignedInSessionForm(EOA_HOLDER);
    await expect(verifyVP(signed as unknown as Record<string, unknown>, fqeVerify)).rejects.toThrow(
      /VP signer\/holder mismatch/
    );
  });

  // A secp256k1 key binds only an eip155 or a tron holder. A presentation it signs for a Solana
  // account is refused, in either form. The same presentations for its own account verify, so the
  // refusal is the namespace's.
  it("refuses a secp256k1 proof for a Solana holder, in the raw form and the session form", async () => {
    const SOLANA_HOLDER = "did:pkh:solana:devnet:4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS";
    for (const sign of [rawSigned, sessionSigned]) {
      const own = await sign(EOA_HOLDER);
      await expect(verifyVP(own as unknown as Record<string, unknown>, verifyOptions(EOA_HOLDER))).resolves.toBeDefined();
      const signed = await sign(SOLANA_HOLDER);
      await expect(verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(SOLANA_HOLDER))).rejects.toThrow(
        /namespace "solana" is not supported for secp256k1 VP holder binding/
      );
    }
  });

  // A session presentation's credentials pass the same issuer trust as any other presentation's.
  it("refuses a session presentation whose credential's issuer is not trusted", async () => {
    const signed = (await sessionSigned(EOA_HOLDER)) as unknown as Record<string, unknown>;
    const trusting = (issuer: string): Partial<VerifyVPOptions> => ({
      isIssuerTrusted: (did) => ({ allowed: did === issuer, enforced: true }),
    });
    const res = await verifyVP(signed, verifyOptions(EOA_HOLDER, trusting("did:web:atumlabs.xyz")));
    expect(res.proofForm).toBe("session_typed");
    await expect(verifyVP(signed, verifyOptions(EOA_HOLDER, trusting("did:web:issuer.other.example")))).rejects.toThrow(
      /issuer "did:web:atumlabs.xyz" not in trust anchors/
    );
  });

  it("refuses to sign a declared envelope", async () => {
    await expect(
      signSessionPresentationWithTypedDataSigner(credentials(EOA_HOLDER), wallet, {
        ...signOptions(EOA_HOLDER),
        declarationType: "PaymentRequestEnvelope",
      })
    ).rejects.toThrow(/declares no type/);
  });
});
