import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { Wallet, getBytes } from "ethers";
import bs58 from "bs58";

import { PAYMENT_REQUEST_CONTEXT_URL, SECP256K1_RECOVERY_CONTEXT_URL } from "./canonicalize.js";
import { hashPaymentRequest } from "./hash.js";
import { createDetachedJws } from "./jws.js";
import { signPaymentRequest } from "./sign.js";
import { verifyPaymentRequest } from "./verify.js";
import { tronAddressOf, verificationMethodNamesSecp256k1Signer } from "./tron.js";

const PINNED_CREATED = "2026-04-01T00:00:00.000Z";
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const OTHER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const wallet = new Wallet(KEY);

// Written out independently of tron.ts: 0x41 || address, then the first four bytes of a double
// SHA-256, in base58.
function tronAccount(address: string): string {
  const payload = Buffer.from("41" + address.slice(2), "hex");
  const sha = (b: Buffer) => createHash("sha256").update(b).digest();
  return bs58.encode(Buffer.concat([payload, sha(sha(payload)).subarray(0, 4)]));
}

const TRON = tronAccount(wallet.address);
const TRON_METHOD = `did:pkh:tron:shasta:${TRON}#blockchainAccountId`;

function tronDoc(): Record<string, unknown> {
  return {
    version: "1.0",
    request_id: "req-pr-tron-1",
    source: {
      asset_identifier: "tron:shasta/trc20:TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf",
      account: TRON,
    },
    destination: [{ asset_identifier: "eip155:1/erc20:0xbbb", account: "0x2" }],
    fulfillment_amount: "1000000",
    sender_auth: {
      message_scheme: "TRON",
      signed_messages: [{ message: "0xdead", signature: "0xbeef" }],
    },
  };
}

// The account with one letter in the other case that is still base58: a spelling of no one's
// account, since base58check is case-sensitive.
function inOtherCase(account: string): string {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  for (let i = 1; i < account.length; i++) {
    const c = account[i];
    const swapped = c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase();
    if (swapped !== c && alphabet.includes(swapped)) {
      return account.slice(0, i) + swapped + account.slice(i + 1);
    }
  }
  throw new Error(`${account} has no letter whose other case is base58`);
}

// A Tron document signed by the wallet with a proof naming `method`, built here rather than by
// signPaymentRequest, which refuses a method that does not name the signer.
async function signedNaming(method: string): Promise<Record<string, unknown>> {
  const proofOptions = {
    type: "EcdsaSecp256k1RecoverySignature2020" as const,
    created: PINNED_CREATED,
    verificationMethod: method,
    proofPurpose: "assertionMethod",
  };
  const hashes = await hashPaymentRequest(tronDoc(), {
    cryptosuite: "EcdsaSecp256k1RecoverySignature2020",
    proofOptions,
  });
  const signature = getBytes(wallet.signingKey.sign(hashes.signingInput).serialized);
  return {
    "@context": [PAYMENT_REQUEST_CONTEXT_URL, SECP256K1_RECOVERY_CONTEXT_URL],
    ...tronDoc(),
    proof: { ...proofOptions, jws: createDetachedJws(signature) },
  };
}

describe("tronAddressOf", () => {
  it("writes the key's address as its Tron account", () => {
    expect(tronAddressOf(wallet.address)).toBe(TRON);
    expect(tronAddressOf(wallet.address.toLowerCase())).toBe(TRON);
  });

  it("refuses anything but a 0x address", () => {
    expect(() => tronAddressOf(TRON)).toThrow(/is not a 0x address/);
  });
});

describe("verificationMethodNamesSecp256k1Signer", () => {
  it("names the signer on eip155 in any case, and on tron only in its exact spelling", () => {
    const address = wallet.address;
    expect(verificationMethodNamesSecp256k1Signer(`did:pkh:eip155:1:${address.toLowerCase()}`, address)).toBe(true);
    expect(verificationMethodNamesSecp256k1Signer(TRON_METHOD, address)).toBe(true);
    expect(verificationMethodNamesSecp256k1Signer(TRON_METHOD.toLowerCase(), address)).toBe(false);
    expect(verificationMethodNamesSecp256k1Signer(`did:pkh:tron:shasta:${address}`, address)).toBe(false);
    expect(verificationMethodNamesSecp256k1Signer(`did:pkh:solana:devnet:${TRON}`, address)).toBe(false);
  });

  it("names no other eip155 account, and no malformed one", () => {
    const address = wallet.address;
    const other = new Wallet(OTHER_KEY).address;
    expect(verificationMethodNamesSecp256k1Signer(`did:pkh:eip155:1:${other}`, address)).toBe(false);
    expect(verificationMethodNamesSecp256k1Signer(`did:pkh:eip155:1:${address.slice(0, -1)}`, address)).toBe(false);
  });
});

describe("an eip155 verificationMethod", () => {
  function evmDoc(): Record<string, unknown> {
    return {
      ...tronDoc(),
      source: { asset_identifier: "eip155:1/erc20:0xaaa", account: wallet.address },
      sender_auth: {
        message_scheme: "EVM_PERMIT2",
        signed_messages: [{ message: "0xdead", signature: "0xbeef" }],
      },
    };
  }

  it("refuses a method naming another account", async () => {
    const other = new Wallet(OTHER_KEY).address.toLowerCase();
    await expect(
      signPaymentRequest(evmDoc() as never, KEY, {
        verificationMethod: `did:pkh:eip155:1:${other}#blockchainAccountId`,
        created: PINNED_CREATED,
      })
    ).rejects.toThrow(`does not name the signer's account ${wallet.address} on eip155 or tron`);
  });
});

describe("a Tron verificationMethod", () => {
  it("signs and verifies, naming the Tron account", async () => {
    const signed = await signPaymentRequest(tronDoc() as never, KEY, {
      verificationMethod: TRON_METHOD,
      created: PINNED_CREATED,
    });
    expect(signed.proof.verificationMethod).toBe(TRON_METHOD);

    const res = await verifyPaymentRequest(JSON.stringify(signed));
    expect(res.cryptosuite).toBe("EcdsaSecp256k1RecoverySignature2020");
    expect(res.signerDID).toBe(`did:pkh:tron:shasta:${TRON}`);
    expect(res.signerAddress).toBe(wallet.address.toLowerCase());
  });

  it("refuses a document whose method was changed to another Tron account", async () => {
    const signed = await signPaymentRequest(tronDoc() as never, KEY, {
      verificationMethod: TRON_METHOD,
      created: PINNED_CREATED,
    });
    const other = tronAccount(new Wallet(OTHER_KEY).address);
    const altered = {
      ...signed,
      proof: { ...signed.proof, verificationMethod: `did:pkh:tron:shasta:${other}#blockchainAccountId` },
    };
    await expect(verifyPaymentRequest(JSON.stringify(altered))).rejects.toThrow(
      /signature recovers T\w+ but the document claims T\w+/
    );
  });

  it("refuses a method that does not name the signer", async () => {
    const other = tronAccount(new Wallet(OTHER_KEY).address);
    await expect(
      signPaymentRequest(tronDoc() as never, KEY, {
        verificationMethod: `did:pkh:tron:shasta:${other}#blockchainAccountId`,
        created: PINNED_CREATED,
      })
    ).rejects.toThrow(/does not name the signer's account/);
  });

  // The verifier compares a Tron account exactly and reads the namespace in any case, as Go's
  // verificationMethodNamesSecp256k1Signer does. The Go twin is
  // TestTypedProof_TronVerificationMethodSpelling.
  it("refuses a method naming the signer's Tron account in another letter case", async () => {
    await expect(verifyPaymentRequest(JSON.stringify(await signedNaming(TRON_METHOD)))).resolves.toMatchObject({
      signerDID: `did:pkh:tron:shasta:${TRON}`,
    });
    const cased = inOtherCase(TRON);
    await expect(
      verifyPaymentRequest(JSON.stringify(await signedNaming(`did:pkh:tron:shasta:${cased}#blockchainAccountId`)))
    ).rejects.toThrow(`signature recovers ${TRON} but the document claims ${cased}`);
  });

  it("verifies a method whose namespace is written TRON", async () => {
    const signed = await signPaymentRequest(tronDoc() as never, KEY, {
      verificationMethod: `did:pkh:TRON:shasta:${TRON}#blockchainAccountId`,
      created: PINNED_CREATED,
    });
    const res = await verifyPaymentRequest(JSON.stringify(signed));
    expect(res.signerAddress).toBe(wallet.address.toLowerCase());
  });

  it("refuses chainId beside it", async () => {
    await expect(
      signPaymentRequest(tronDoc() as never, KEY, {
        chainId: 1,
        verificationMethod: TRON_METHOD,
        created: PINNED_CREATED,
      })
    ).rejects.toThrow(/pass chainId or verificationMethod, not both/);
  });
});
