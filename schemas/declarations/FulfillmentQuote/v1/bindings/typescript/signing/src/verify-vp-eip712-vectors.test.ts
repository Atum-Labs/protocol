// verifyVP against the shared EthereumEip712Signature2021 session vectors
// (common/ld-data-integrity/conformance/eip712-session-vectors.json): the signed presentation
// verifies as its holder's session presentation, and every negative vector is refused for the
// reason its code names. Mirror of verify_vp_eip712_vectors_test.go.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Eip712ProofError, SignatureRecoveryError } from "@atum-labs/ld-data-integrity";

import { verifyVP, type VerifyVPOptions } from "./verify-vp.js";

type Json = Record<string, unknown>;

const v = JSON.parse(
  readFileSync(
    new URL("../../../../../../common/ld-data-integrity/conformance/eip712-session-vectors.json", import.meta.url),
    "utf-8"
  )
) as {
  keys: { holderAddress: string };
  presentation: { holder: string };
  proofOptions: { challenge: string; domain: string; created: string };
  expected: { signedPresentation: Json };
  refusals: { name: string; code: string; signedPresentation: Json }[];
};

function options(proof: { challenge: string; domain: string }): VerifyVPOptions {
  return {
    expectedChallenge: proof.challenge,
    expectedDomain: proof.domain,
    expectedHolder: v.presentation.holder,
    now: new Date(Date.parse(v.proofOptions.created) + 60_000),
    maxProofAgeMs: 5 * 60_000,
    requiredVCTypes: ["KnownToAtumVerifiableCredential"],
    acceptSessionPresentationTypedProof: true,
  };
}

async function classify(presentation: Json): Promise<string> {
  // Each row is verified expecting the challenge and domain it carries, so a row that changes one
  // is refused by its signature, not by the expected-value comparison.
  const proof = presentation.proof as { challenge: string; domain: string };
  try {
    await verifyVP(presentation, options(proof));
    return "";
  } catch (err) {
    if (err instanceof Eip712ProofError) return err.code;
    if (err instanceof SignatureRecoveryError) return "signature";
    if (err instanceof Error && /VP signer\/holder mismatch/.test(err.message)) return "signer";
    return `unclassified: ${String(err)}`;
  }
}

describe("verifyVP, shared EthereumEip712Signature2021 session vectors", () => {
  it("verifies the signed presentation as the holder's session presentation", async () => {
    const res = await verifyVP(v.expected.signedPresentation, options(v.proofOptions));
    expect(res.proofForm).toBe("session_typed");
    expect(res.cryptosuite).toBe("EthereumEip712Signature2021");
    expect(res.signerAddress).toBe(v.keys.holderAddress.toLowerCase());
    expect(res.attestedClaims).toHaveLength(1);
  });

  it("has refusal vectors", () => expect(v.refusals.length).toBeGreaterThan(0));

  for (const r of v.refusals) {
    it(`refuses ${r.name} (${r.code})`, async () => {
      expect(await classify(r.signedPresentation)).toBe(r.code);
    });
  }
});
