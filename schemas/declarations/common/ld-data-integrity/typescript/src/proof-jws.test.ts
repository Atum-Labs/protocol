import { SigningKey, computeAddress, getBytes, keccak256, toBeHex } from "ethers";
import { describe, expect, it } from "vitest";

import { MalformedProofError, parseSecp256k1JWS, recoverSecp256k1Signer, secp256k1ProofJWS } from "./index.js";

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

const word = (value: bigint): Uint8Array => getBytes(toBeHex(value, 32));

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

  // A cloud KMS or an HSM returns either twin, and the verifiers take only the low-s one.
  it("writes a high-s signature as its low-s twin", () => {
    const key = new SigningKey("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
    const seen = new Set<number>();
    for (let i = 0; i < 16; i++) {
      const digest = getBytes(keccak256(Uint8Array.of(i)));
      const signature = key.sign(digest);
      seen.add(signature.yParity);
      const low = getBytes(signature.serialized);
      const want = secp256k1ProofJWS(low);
      for (const offset of [0, 27]) {
        const high = Uint8Array.from(low);
        high.set(word(N - BigInt(signature.s)), 32);
        high[64] = (1 - signature.yParity) + offset;
        const before = Uint8Array.from(high);
        expect(secp256k1ProofJWS(high)).toBe(want);
        expect(high).toEqual(before);
      }
      expect(recoverSecp256k1Signer(digest, parseSecp256k1JWS(want).signature)).toBe(computeAddress(key.publicKey));
    }
    expect(seen).toEqual(new Set([0, 1]));
  });

  const signatureOf = (r: bigint, s: bigint, v = 0): Uint8Array => Uint8Array.of(...word(r), ...word(s), v);

  it.each([
    ["s = N/2 is low", 1n, N / 2n, N / 2n, 27],
    ["s = N/2 + 1 is high", 1n, N / 2n + 1n, N / 2n, 28],
    ["r and s = N - 1", N - 1n, N - 1n, 1n, 28],
  ])("accepts %s", (_name, r, s, wantS, wantV) => {
    expect(parseSecp256k1JWS(secp256k1ProofJWS(signatureOf(r, s))).signature).toEqual(signatureOf(r, wantS, wantV));
  });

  it.each([
    ["r = 0", 0n, 1n],
    ["s = 0", 1n, 0n],
    ["r = N", N, 1n],
    ["s = N", 1n, N],
    ["s above N", 1n, N + 1n],
  ])("refuses %s", (_name, r, s) => {
    expect(() => secp256k1ProofJWS(signatureOf(r, s))).toThrow(MalformedProofError);
  });
});
