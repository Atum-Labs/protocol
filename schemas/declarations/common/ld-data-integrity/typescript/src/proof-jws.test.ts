import { describe, expect, it } from "vitest";

import { MalformedProofError, parseSecp256k1JWS, secp256k1ProofJWS } from "./index.js";

function proofSignature(v: number, length = 65): Uint8Array {
  const signature = new Uint8Array(length).fill(0x11);
  signature[64] = v;
  return signature;
}

describe("secp256k1ProofJWS", () => {
  it.each([
    [0, 27],
    [1, 28],
    [27, 27],
    [28, 28],
  ])("writes v=%i as %i, and leaves the caller's signature alone", (given, written) => {
    const signature = proofSignature(given);
    expect(parseSecp256k1JWS(secp256k1ProofJWS(signature)).signature).toEqual(proofSignature(written));
    expect(signature[64]).toBe(given);
  });

  it.each([
    ["empty", new Uint8Array()],
    ["64 bytes", proofSignature(0, 64)],
    ["66 bytes", proofSignature(0, 66)],
    ["v=2", proofSignature(2)],
    ["v=26", proofSignature(26)],
    ["v=29", proofSignature(29)],
    ["a hex string", "0x" + "11".repeat(65)],
  ])("refuses %s", (_name, signature) => {
    expect(() => secp256k1ProofJWS(signature as Uint8Array)).toThrow(MalformedProofError);
  });
});
