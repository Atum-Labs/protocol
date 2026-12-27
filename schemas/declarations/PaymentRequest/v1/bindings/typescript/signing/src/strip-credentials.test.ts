// The proof covers the payment, not the credentials that travel with it. Mirror of
// nested_vc_canonicalize_test.go.

import { Wallet } from "ethers";
import nacl from "tweetnacl";
import { describe, expect, it } from "vitest";
import type { PaymentRequest } from "@atum-labs/schema-declarations/PaymentRequest/v1/bindings/typescript";

import { signPaymentRequest } from "./sign.js";
import { signPaymentRequestEd25519 } from "./sign-ed25519.js";
import { verifyPaymentRequest } from "./verify.js";

const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const account = new Wallet(KEY).address.toLowerCase();
const holder = `did:pkh:eip155:1:${account}`;
const CREATED = "2026-04-01T00:00:00.000Z";

type Doc = Record<string, unknown>;

function request(): Doc {
  return {
    version: "1.0",
    request_id: "req-strip-credentials",
    source: { asset_identifier: "eip155:1/erc20:0xA0b86a33E6441E13acB9c4A4948ee8C4605A6a5A", account },
    destination: [{ asset_identifier: "eip155:1/erc20:0xbbb", account: "0x0000000000000000000000000000000000000002" }],
    fulfillment_amount: "1000000",
    quote_deadline: "2030-01-01T00:00:00Z",
    fulfillment_deadline: "2030-01-02T00:00:00Z",
    escrow_contract_address: "0x0000000000000000000000000000000000000003",
    fulfillment_verifier: { account: "0x0000000000000000000000000000000000000004", endpoint: "https://veri-fill.example.com" },
    sender_auth: {
      message_scheme: "EVM_PERMIT2",
      signed_messages: [{ message: "0x" + "ab".repeat(32), message_prehash: "{}", signature: "0x" + "11".repeat(65) }],
    },
  };
}

// The nested @context is what a real credential carries, and what the request's own context refuses
// to be combined with.
const credential = {
  "@context": [
    "https://www.w3.org/2018/credentials/v1",
    "https://schemas.atum.xyz/credentials/known-to-atum/v1",
  ],
  id: "urn:uuid:7a3e9c01-2b5d-4f8a-9e7c-1d4a8c2b3f5e",
  type: ["VerifiableCredential", "KnownToAtumVerifiableCredential"],
  issuer: "did:web:issuer.example",
  issuanceDate: "2026-01-01T00:00:00Z",
  credentialSubject: { id: holder, role: "originator" },
};
const credentialAuth = {
  signature: "0xsig",
  verification_method_id: "did:web:issuer.example#key-1",
  verifiable_credential: credential,
};
const presentation = {
  "@context": [
    "https://www.w3.org/2018/credentials/v1",
    "https://schemas.atum.network/declarations/PaymentRequestEnvelope/v1/context.jsonld",
  ],
  type: ["VerifiablePresentation", "PaymentRequestEnvelope"],
  holder,
  verifiableCredential: [credential],
};

/** Each member the proof leaves out, put on a request. */
const members: [string, (doc: Doc) => Doc][] = [
  ["presentation", (doc) => ({ ...doc, presentation })],
  ["verifiableCredential", (doc) => ({ ...doc, verifiableCredential: [credential] })],
  ["originator_auth", (doc) => ({ ...doc, originator_auth: credentialAuth })],
  [
    "sender_auth.verifiable_credential",
    (doc) => ({ ...doc, sender_auth: { ...(doc.sender_auth as Doc), verifiable_credential: credentialAuth } }),
  ],
];

const signSecp256k1 = async (doc: Doc) =>
  (await signPaymentRequest(doc as unknown as PaymentRequest, KEY, { created: CREATED })) as unknown as Doc;

const signEd25519 = async (doc: Doc) =>
  (await signPaymentRequestEd25519(
    doc as unknown as PaymentRequest,
    nacl.sign.keyPair.fromSeed(new Uint8Array(32)).secretKey,
    {
      verificationMethod: "did:pkh:solana:devnet:4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS#blockchainAccountId",
      created: CREATED,
    }
  )) as unknown as Doc;

describe("verifying a request with credentials attached after signing", () => {
  it.each(members)("leaves %s out", async (_name, attach) => {
    const signed = attach(await signSecp256k1(request()));
    expect((await verifyPaymentRequest(signed)).signerAddress).toBe(account);
  });

  // Unlike request_hash, the proof covers the transfer authorization's signatures.
  it("still refuses a changed sender_auth signature", async () => {
    const signed = await signSecp256k1(request());
    const senderAuth = structuredClone(signed.sender_auth) as { signed_messages: { signature: string }[] };
    senderAuth.signed_messages[0].signature = "0x" + "22".repeat(65);
    await expect(verifyPaymentRequest({ ...signed, sender_auth: senderAuth })).rejects.toThrow(/altered/);
  });
});

describe("signing a request that already carries credentials", () => {
  const all = (doc: Doc) => members.reduce((d, [, attach]) => attach(d), doc);

  it.each([
    ["secp256k1", signSecp256k1],
    ["ed25519", signEd25519],
  ])("%s: gives the proof of the request without them, and keeps them", async (_name, sign) => {
    const signed = await sign(all(request()));
    expect(signed).toEqual(all(await sign(request())));
    await expect(verifyPaymentRequest(signed)).resolves.toBeDefined();
  });
});
