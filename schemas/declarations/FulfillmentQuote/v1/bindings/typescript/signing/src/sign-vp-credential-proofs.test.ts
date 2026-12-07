// A presentation names one signature suite, so a credential whose proof is of
// the other suite must name that suite's context, in the proof's own @context,
// as every credential signed with these libraries does, or in the credential's,
// which JSON-LD carries into its proof. Both presentation signers refuse one
// that names it in neither before signing anything. The Go twin is
// sign_vp_credential_proofs_test.go.
import { describe, it, expect } from "vitest";
import { Wallet } from "ethers";
import nacl from "tweetnacl";
import bs58 from "bs58";

import { signVP } from "./sign-vp.js";
import { signVPEd25519 } from "./sign-vp-ed25519.js";
import { ED25519_2020_CONTEXT_URL, SECP256K1_RECOVERY_CONTEXT_URL } from "./canonicalize.js";
import type { VerifiableCredential } from "@atum-labs/schema-declarations/FulfillmentQuoteEnvelope/v1/bindings/typescript";

const CREATED = "2026-04-01T00:00:00Z";
const secpType = "EcdsaSecp256k1RecoverySignature2020";
const edType = "Ed25519Signature2020";

const wallet = new Wallet("0x" + "11".repeat(32));
const evmHolder = `did:pkh:eip155:1:${wallet.address.toLowerCase()}`;
const keypair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
const solanaHolder = `did:pkh:solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:${bs58.encode(keypair.publicKey)}`;

function credential(
  holder: string,
  proofType: string,
  proofContext?: unknown,
): VerifiableCredential {
  const proof: Record<string, unknown> = {
    type: proofType,
    created: CREATED,
    verificationMethod: "did:web:issuer.example#key-1",
    proofPurpose: "assertionMethod",
  };
  if (proofContext !== undefined) proof["@context"] = proofContext;
  return {
    "@context": [
      "https://www.w3.org/2018/credentials/v1",
      "https://schemas.atum.xyz/credentials/known-to-atum/v2",
    ],
    id: "urn:uuid:00000000-0000-4000-8000-0000000000c1",
    type: ["VerifiableCredential", "KnownToAtumVerifiableCredential"],
    issuer: "did:web:issuer.example",
    issuanceDate: CREATED,
    credentialSubject: { id: holder, role: "psp" },
    proof,
  } as unknown as VerifiableCredential;
}

const common = {
  challenge: "nonce",
  domain: "did:web:auth.example",
  created: "2026-04-01T00:00:00.000Z",
};
const signEd = (vc: VerifiableCredential) =>
  signVPEd25519([vc], keypair.secretKey, {
    ...common,
    holder: solanaHolder,
    verificationMethod: `${solanaHolder}#blockchainAccountId`,
  });
const signSecp = (vc: VerifiableCredential) =>
  signVP([vc], wallet.privateKey, {
    ...common,
    holder: evmHolder,
    verificationMethod: `${evmHolder}#blockchainAccountId`,
  });

describe("a credential proof of the other suite must name its suite's context", () => {
  it("the ed25519 signer refuses a secp256k1 proof with no context of its own", async () => {
    await expect(signEd(credential(solanaHolder, secpType))).rejects.toThrow(
      `verifiableCredential[0]: its ${secpType} proof must name ${SECP256K1_RECOVERY_CONTEXT_URL} in its own @context or the credential's, since this presentation is signed under ${ED25519_2020_CONTEXT_URL}`,
    );
  });

  it("the ed25519 signer refuses a secp256k1 proof whose context names another suite", async () => {
    await expect(
      signEd(credential(solanaHolder, secpType, ED25519_2020_CONTEXT_URL)),
    ).rejects.toThrow(`its ${secpType} proof must name ${SECP256K1_RECOVERY_CONTEXT_URL}`);
  });

  it("the secp256k1 signer refuses an ed25519 proof with no context of its own", async () => {
    await expect(signSecp(credential(evmHolder, edType))).rejects.toThrow(
      `verifiableCredential[0]: its ${edType} proof must name ${ED25519_2020_CONTEXT_URL} in its own @context or the credential's, since this presentation is signed under ${SECP256K1_RECOVERY_CONTEXT_URL}`,
    );
  });

  it("names the credential's position, and reads each proof of a proof set", async () => {
    const ok = credential(solanaHolder, edType);
    const bad = credential(solanaHolder, secpType) as unknown as Record<string, unknown>;
    bad.proof = [
      { ...(bad.proof as object), "@context": SECP256K1_RECOVERY_CONTEXT_URL },
      bad.proof,
    ];
    await expect(
      signVPEd25519([ok, bad as unknown as VerifiableCredential], keypair.secretKey, {
        ...common,
        holder: solanaHolder,
        verificationMethod: `${solanaHolder}#blockchainAccountId`,
      }),
    ).rejects.toThrow("verifiableCredential[1]:");
  });

  it("signs a proof of the other suite that names its suite's context, as a string or in a list", async () => {
    await expect(
      signEd(credential(solanaHolder, secpType, SECP256K1_RECOVERY_CONTEXT_URL)),
    ).resolves.toBeDefined();
    await expect(
      signEd(credential(solanaHolder, secpType, [SECP256K1_RECOVERY_CONTEXT_URL])),
    ).resolves.toBeDefined();
    await expect(
      signSecp(credential(evmHolder, edType, ED25519_2020_CONTEXT_URL)),
    ).resolves.toBeDefined();
  });

  // The usual W3C shape: the credential names the suite at its top level and
  // its proof names none. Both libraries read the proof's type from the
  // credential's context, so they canonicalize it alike.
  const namingAtTop = (vc: VerifiableCredential, suite: string): VerifiableCredential => {
    const raw = vc as unknown as { "@context": string[] };
    return { ...raw, "@context": [...raw["@context"], suite] } as unknown as VerifiableCredential;
  };

  it("signs a proof of the other suite whose credential names that suite's context", async () => {
    await expect(
      signEd(namingAtTop(credential(solanaHolder, secpType), SECP256K1_RECOVERY_CONTEXT_URL)),
    ).resolves.toBeDefined();
    await expect(
      signSecp(namingAtTop(credential(evmHolder, edType), ED25519_2020_CONTEXT_URL)),
    ).resolves.toBeDefined();
  });

  it("refuses one whose credential names only the presentation's suite", async () => {
    await expect(
      signEd(namingAtTop(credential(solanaHolder, secpType), ED25519_2020_CONTEXT_URL)),
    ).rejects.toThrow(`its ${secpType} proof must name ${SECP256K1_RECOVERY_CONTEXT_URL}`);
  });

  // A null @context on the proof drops the context it inherits from its
  // credential, and an inline one can redefine its terms, so the credential
  // naming the suite no longer settles what the proof's type means. Both
  // signers refuse such a proof before they read the credential's context.
  it.each([
    ["null", null],
    ["an inline object", {}],
    ["a list holding an inline object", [{}]],
  ])("refuses a proof whose @context is %s, though its credential names the suite", async (_name, proofContext) => {
    await expect(
      signEd(namingAtTop(credential(solanaHolder, secpType, proofContext), SECP256K1_RECOVERY_CONTEXT_URL)),
    ).rejects.toThrow(
      `verifiableCredential[0]: its ${secpType} proof's @context must be a URL or a list of URLs, ` +
        "since a null context drops the credential's and an inline one can redefine its terms",
    );
    await expect(
      signSecp(namingAtTop(credential(evmHolder, edType, proofContext), ED25519_2020_CONTEXT_URL)),
    ).rejects.toThrow(`verifiableCredential[0]: its ${edType} proof's @context must be a URL or a list of URLs`);
  });

  it("signs a proof of the presentation's own suite with or without a context, as before", async () => {
    await expect(signEd(credential(solanaHolder, edType))).resolves.toBeDefined();
    await expect(signSecp(credential(evmHolder, secpType))).resolves.toBeDefined();
    await expect(
      signSecp(credential(evmHolder, secpType, SECP256K1_RECOVERY_CONTEXT_URL)),
    ).resolves.toBeDefined();
  });
});
