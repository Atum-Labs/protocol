import { describe, expect, it } from "vitest";
import { getAddress, getBytes, hexlify, keccak256, toUtf8Bytes, Wallet } from "ethers";

import { recoverSecp256k1ProofSignerForm, signTypedProof } from "./payment-request-proof.js";
import { settlerProofTypedDigest } from "./settler-identity.js";
import {
  SESSION_PRESENTATION_DOMAIN,
  sessionPresentationDomainSeparator,
  sessionPresentationTypedData,
  sessionPresentationTypedDigest,
  sessionPresentationTypedProofDigest,
} from "./session-presentation-proof.js";

// Pinned in session_presentation_proof_test.go too: computed with ethers v6 TypedDataEncoder.
const DOMAIN = "did:web:auth.example";
const CHALLENGE = "nonce-0001";
const HOLDER = "did:pkh:eip155:1:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const VECTOR_DOMAIN_SEPARATOR = "0x8cb2fa7ec3debe2c56ca0bb0e9db8cce7631d1aa51f52f865b0896c936862217";
const VECTOR_DIGEST = "0x71c0ff1e7893f13b1e6c92a52dd4a919619847874c1bf5f1d8612cab620b3beb";

const proofHash = new Uint8Array(32).fill(0x11);
const docHash = new Uint8Array(32).fill(0x22);

describe("session presentation typed form", () => {
  it("derives the sentinel from atum.session.v1", () => {
    const want = getAddress("0x" + keccak256(toUtf8Bytes("atum.session.v1")).slice(-40));
    expect(SESSION_PRESENTATION_DOMAIN.verifyingContract).toBe(want);
  });

  it("matches the shared vectors", () => {
    expect(hexlify(sessionPresentationDomainSeparator())).toBe(VECTOR_DOMAIN_SEPARATOR);
    expect(hexlify(sessionPresentationTypedDigest(DOMAIN, CHALLENGE, HOLDER, proofHash, docHash))).toBe(VECTOR_DIGEST);
    expect(hexlify(sessionPresentationTypedProofDigest(DOMAIN, CHALLENGE, HOLDER)(proofHash, docHash))).toBe(VECTOR_DIGEST);
  });

  it("puts every field a policy pins in the message, in plaintext", () => {
    const td = sessionPresentationTypedData(DOMAIN, CHALLENGE, HOLDER, proofHash, docHash);
    expect(td.primaryType).toBe("AtumSessionPresentation");
    expect(td.domain).toEqual({ name: "Atum Session", version: "1", verifyingContract: SESSION_PRESENTATION_DOMAIN.verifyingContract });
    expect(td.message.domain).toBe(DOMAIN);
    expect(td.message.challenge).toBe(CHALLENGE);
    expect(td.message.holder).toBe(HOLDER);
  });

  it("binds every field", () => {
    const base = hexlify(sessionPresentationTypedDigest(DOMAIN, CHALLENGE, HOLDER, proofHash, docHash));
    const other = new Uint8Array(32).fill(0x33);
    for (const d of [
      sessionPresentationTypedDigest("did:web:auth.other", CHALLENGE, HOLDER, proofHash, docHash),
      sessionPresentationTypedDigest(DOMAIN, "nonce-0002", HOLDER, proofHash, docHash),
      sessionPresentationTypedDigest(DOMAIN, CHALLENGE, "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa", proofHash, docHash),
      sessionPresentationTypedDigest(DOMAIN, CHALLENGE, HOLDER, other, docHash),
      sessionPresentationTypedDigest(DOMAIN, CHALLENGE, HOLDER, proofHash, other),
    ]) {
      expect(hexlify(d)).not.toBe(base);
    }
  });

  it("refuses hashes that are not 32 bytes", () => {
    expect(() => sessionPresentationTypedDigest(DOMAIN, CHALLENGE, HOLDER, new Uint8Array(31), docHash)).toThrow();
    expect(() => sessionPresentationTypedDigest(DOMAIN, CHALLENGE, HOLDER, proofHash, new Uint8Array(33))).toThrow();
  });

  it("is signed by ethers' signTypedData and recovered as the session form", async () => {
    const wallet = Wallet.createRandom();
    const td = sessionPresentationTypedData(DOMAIN, CHALLENGE, HOLDER, proofHash, docHash);
    const { address, signature } = await signTypedProof(wallet, td);
    expect(address).toBe(wallet.address);
    const hashes = { signingInput: getBytes(keccak256(new Uint8Array([...proofHash, ...docHash]))), proofHash, docHash };
    const matches = (a: string) => a.toLowerCase() === wallet.address.toLowerCase();
    const got = recoverSecp256k1ProofSignerForm(hashes, signature, matches, [
      settlerProofTypedDigest,
      sessionPresentationTypedProofDigest(DOMAIN, CHALLENGE, HOLDER),
    ]);
    expect(got.form).toBe(1);
    expect(got.signer.toLowerCase()).toBe(wallet.address.toLowerCase());
    // Not listed: nobody matching recovers.
    expect(recoverSecp256k1ProofSignerForm(hashes, signature, matches, [settlerProofTypedDigest]).form).toBe(-1);
  });
});
