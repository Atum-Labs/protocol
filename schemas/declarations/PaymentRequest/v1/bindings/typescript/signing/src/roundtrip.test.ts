import { describe, it, expect } from "vitest";
import { Wallet } from "ethers";
import nacl from "tweetnacl";
import bs58 from "bs58";

import { signPaymentRequest } from "./sign.js";
import { signPaymentRequestEd25519, signPaymentRequestEd25519WithSigner } from "./sign-ed25519.js";
import { verifyPaymentRequest } from "./verify.js";

const PINNED_CREATED = "2026-04-01T00:00:00.000Z";

function secpDoc(senderAddr: string): Record<string, unknown> {
  return {
    version: "1.0",
    request_id: "req-pr-1",
    source: {
      asset_identifier: "eip155:1/erc20:0xA0b86a33E6441E13acB9c4A4948ee8C4605A6a5A",
      account: senderAddr,
    },
    destination: [
      { asset_identifier: "eip155:1/erc20:0xbbb", account: "0x2" },
    ],
    fulfillment_amount: "1000000",
    sender_auth: {
      message_scheme: "EVM_PERMIT2",
      signed_messages: [{ message: "0xdead", signature: "0xbeef" }],
    },
  };
}

function ed25519Doc(senderAddr: string): Record<string, unknown> {
  return {
    version: "1.0",
    request_id: "req-pr-sol-1",
    source: {
      asset_identifier:
        "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/spltoken:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      account: senderAddr,
    },
    destination: [{ asset_identifier: "eip155:1/erc20:0xbbb", account: "0x2" }],
    fulfillment_amount: "1000000",
    sender_auth: {
      message_scheme: "SOLANA",
      signed_messages: [{ message: "0xdead", signature: "0xbeef" }],
    },
  };
}

describe("signPaymentRequest (secp256k1) → verifyPaymentRequest roundtrip", () => {
  it("recovers the signer address", async () => {
    const wallet = Wallet.createRandom();
    const signed = await signPaymentRequest(
      secpDoc(wallet.address.toLowerCase()) as never,
      wallet.privateKey,
      { chainId: 1, created: PINNED_CREATED }
    );

    const res = await verifyPaymentRequest(JSON.stringify(signed));
    expect(res.cryptosuite).toBe("EcdsaSecp256k1RecoverySignature2020");
    expect(res.signerAddress).toBe(wallet.address.toLowerCase());
    expect(res.created.toISOString()).toBe(PINNED_CREATED);
  });

  it("rejects a tampered document (recovers a different address)", async () => {
    const wallet = Wallet.createRandom();
    const expected = wallet.address.toLowerCase();
    const signed = await signPaymentRequest(
      secpDoc(expected) as never,
      wallet.privateKey,
      { chainId: 1, created: PINNED_CREATED }
    );

    const tampered = { ...signed, fulfillment_amount: "999999999" };

    // CONTRACT CHANGE. This used to assert only that recovery yields a DIFFERENT signer:
    // recovery cannot fail, so a tampered document verified "successfully" and it was the
    // caller's job to compare the recovered address against the one the document claims.
    // verifyPaymentRequest now performs that binding itself and refuses the mismatch, because
    // the result carried the claimed DID next to the recovered address with nothing marking
    // which was which — and the DID is the field a caller naturally trusts.
    await expect(verifyPaymentRequest(JSON.stringify(tampered))).rejects.toThrow(
      /has been altered since it was signed/
    );
  });

  it("still recovers the honest signer when nothing was tampered with", async () => {
    // The other half of the contract change: binding must not reject legitimate documents.
    const wallet = Wallet.createRandom();
    const expected = wallet.address.toLowerCase();
    const signed = await signPaymentRequest(secpDoc(expected) as never, wallet.privateKey, {
      chainId: 1,
      created: PINNED_CREATED,
    });
    const res = await verifyPaymentRequest(JSON.stringify(signed));
    expect(res.signerAddress).toBe(expected);
  });

  it("rejects an unsupported cryptosuite", async () => {
    const wallet = Wallet.createRandom();
    const signed = await signPaymentRequest(
      secpDoc(wallet.address.toLowerCase()) as never,
      wallet.privateKey,
      { chainId: 1, created: PINNED_CREATED }
    );
    const mutated = {
      ...signed,
      proof: { ...signed.proof, type: "BbsBlsSignature2020" },
    };
    await expect(verifyPaymentRequest(JSON.stringify(mutated))).rejects.toThrow();
  });

  it("rejects a non-assertionMethod proofPurpose", async () => {
    const wallet = Wallet.createRandom();
    const signed = await signPaymentRequest(
      secpDoc(wallet.address.toLowerCase()) as never,
      wallet.privateKey,
      { chainId: 1, created: PINNED_CREATED }
    );
    const mutated = {
      ...signed,
      proof: { ...signed.proof, proofPurpose: "authentication" },
    };
    await expect(verifyPaymentRequest(JSON.stringify(mutated))).rejects.toThrow();
  });
});

describe("signPaymentRequestEd25519 → verifyPaymentRequest roundtrip", () => {
  it("recovers the ed25519 public key", async () => {
    const seed = nacl.randomBytes(32);
    const kp = nacl.sign.keyPair.fromSeed(seed);
    const pubBase58 = bs58.encode(kp.publicKey);

    const signed = await signPaymentRequestEd25519(
      ed25519Doc(pubBase58) as never,
      kp.secretKey,
      {
        verificationMethod: `did:pkh:solana:devnet:${pubBase58}#blockchainAccountId`,
        created: PINNED_CREATED,
      }
    );

    const res = await verifyPaymentRequest(JSON.stringify(signed));
    expect(res.cryptosuite).toBe("Ed25519Signature2020");
    expect(res.ed25519PublicKey).not.toBeNull();
    expect(bs58.encode(res.ed25519PublicKey as Uint8Array)).toBe(pubBase58);
    expect(res.didNetwork).toBe("devnet");
  });

  it("signs through a signer byte for byte as with the secret key", async () => {
    const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(3));
    const pubBase58 = bs58.encode(kp.publicKey);
    const opts = {
      verificationMethod: `did:pkh:solana:devnet:${pubBase58}#blockchainAccountId`,
      created: PINNED_CREATED,
    };
    const withKey = await signPaymentRequestEd25519(ed25519Doc(pubBase58) as never, kp.secretKey, opts);
    const withSigner = await signPaymentRequestEd25519WithSigner(
      ed25519Doc(pubBase58) as never,
      { signMessage: async (message) => nacl.sign.detached(message, kp.secretKey) },
      opts
    );
    expect(withSigner).toEqual(withKey);
  });

  it("refuses a secret key whose public half is not its seed's", async () => {
    const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(3));
    const other = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9)).publicKey;
    const mismatched = Uint8Array.from([...kp.secretKey.subarray(0, 32), ...other]);
    const pubBase58 = bs58.encode(kp.publicKey);
    await expect(
      signPaymentRequestEd25519(ed25519Doc(pubBase58) as never, mismatched, {
        verificationMethod: `did:pkh:solana:devnet:${pubBase58}#blockchainAccountId`,
        created: PINNED_CREATED,
      })
    ).rejects.toThrow(/not the public key of its seed/);
  });

  it("hands the signer the text form with textProof", async () => {
    const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(4));
    const pubBase58 = bs58.encode(kp.publicKey);
    const seen: Uint8Array[] = [];
    const signed = await signPaymentRequestEd25519WithSigner(
      ed25519Doc(pubBase58) as never,
      {
        signMessage: (message) => {
          seen.push(message);
          return nacl.sign.detached(message, kp.secretKey);
        },
      },
      { verificationMethod: `did:pkh:solana:devnet:${pubBase58}#blockchainAccountId`, textProof: true }
    );
    expect(new TextDecoder().decode(seen[0])).toMatch(/^atum ld-proof v1 /);
    await expect(verifyPaymentRequest(JSON.stringify(signed))).resolves.toBeDefined();
  });

  // A KMS or wallet signer often returns a Node Buffer, which may be a view into a shared pool.
  it.each<[string, (signature: Uint8Array) => Uint8Array]>([
    ["a Buffer from hex", (sig) => Buffer.from(Buffer.from(sig).toString("hex"), "hex")],
    ["a view into a larger buffer", (sig) => {
      const pool = new Uint8Array(200);
      pool.set(sig, 7);
      return pool.subarray(7, 71);
    }],
  ])("accepts a signature returned as %s", async (_label, wrap) => {
    const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(5));
    const pubBase58 = bs58.encode(kp.publicKey);
    const signed = await signPaymentRequestEd25519WithSigner(
      ed25519Doc(pubBase58) as never,
      { signMessage: (message) => wrap(nacl.sign.detached(message, kp.secretKey)) },
      { verificationMethod: `did:pkh:solana:devnet:${pubBase58}#blockchainAccountId` }
    );
    const res = await verifyPaymentRequest(JSON.stringify(signed));
    expect(bs58.encode(res.ed25519PublicKey as Uint8Array)).toBe(pubBase58);
  });

  it.each<[string, unknown, RegExp]>([
    ["a signer without signMessage", {}, /must implement signMessage/],
    ["a signer that returns other than 64 bytes", { signMessage: () => new Uint8Array(65) }, /64-byte ed25519 signature/],
    ["a signer that returns a plain array", { signMessage: () => Array(64).fill(0) }, /got Array/],
    ["a signer that returns a Uint16Array of 64 bytes", { signMessage: () => new Uint16Array(32) }, /got Uint16Array/],
    ["a signer that returns a fake-tagged object", { signMessage: () => ({ [Symbol.toStringTag]: "Uint8Array", length: 64 }) }, /64-byte ed25519 signature as a Uint8Array/],
  ])("signPaymentRequestEd25519WithSigner refuses %s", async (_label, signer, message) => {
    await expect(
      signPaymentRequestEd25519WithSigner(ed25519Doc("x") as never, signer as never, {
        verificationMethod: "did:pkh:solana:devnet:x#blockchainAccountId",
      })
    ).rejects.toThrow(message);
  });

  it("rejects a tampered proofValue", async () => {
    const seed = nacl.randomBytes(32);
    const kp = nacl.sign.keyPair.fromSeed(seed);
    const pubBase58 = bs58.encode(kp.publicKey);

    const signed = await signPaymentRequestEd25519(
      ed25519Doc(pubBase58) as never,
      kp.secretKey,
      {
        verificationMethod: `did:pkh:solana:devnet:${pubBase58}#blockchainAccountId`,
        created: PINNED_CREATED,
      }
    );
    const pv = signed.proof.proofValue;
    const mutated = {
      ...signed,
      proof: { ...signed.proof, proofValue: pv.slice(0, -3) + "111" },
    };
    await expect(verifyPaymentRequest(JSON.stringify(mutated))).rejects.toThrow();
  });

  it("rejects a non-z multibase prefix", async () => {
    const seed = nacl.randomBytes(32);
    const kp = nacl.sign.keyPair.fromSeed(seed);
    const pubBase58 = bs58.encode(kp.publicKey);

    const signed = await signPaymentRequestEd25519(
      ed25519Doc(pubBase58) as never,
      kp.secretKey,
      {
        verificationMethod: `did:pkh:solana:devnet:${pubBase58}#blockchainAccountId`,
        created: PINNED_CREATED,
      }
    );
    const mutated = {
      ...signed,
      proof: { ...signed.proof, proofValue: "m" + signed.proof.proofValue.slice(1) },
    };
    await expect(verifyPaymentRequest(JSON.stringify(mutated))).rejects.toThrow();
  });
});
