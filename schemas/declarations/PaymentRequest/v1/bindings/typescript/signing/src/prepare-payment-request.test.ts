import { SigningKey, Wallet, getBytes, hashMessage } from "ethers";
import { describe, expect, it } from "vitest";
import type { PaymentRequest } from "@atum-labs/schema-declarations/PaymentRequest/v1/bindings/typescript";

import { PAYMENT_REQUEST_CONTEXT_URL, SECP256K1_RECOVERY_CONTEXT_URL } from "./canonicalize.js";
import { preparePaymentRequestProof } from "./prepare-payment-request.js";
import { computeRequestHash } from "./request-hash.js";
import { signPaymentRequest } from "./sign.js";
import { tronAddressOf } from "./tron.js";
import { verifyPaymentRequest } from "./verify.js";

const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const account = new Wallet(KEY).address.toLowerCase();
const options = {
  verificationMethod: `did:pkh:eip155:1:${account}#blockchainAccountId`,
  created: "2026-04-01T00:00:00.000Z",
};

function request(senderSignature = "0x" + "11".repeat(65)): PaymentRequest {
  return {
    version: "1.0",
    request_id: "req-prepare-proof",
    source: { asset_identifier: "eip155:1/erc20:0xA0b86a33E6441E13acB9c4A4948ee8C4605A6a5A", account },
    destination: [{ asset_identifier: "eip155:1/erc20:0xbbb", account: "0x0000000000000000000000000000000000000002" }],
    fulfillment_amount: "1000000",
    quote_deadline: "2030-01-01T00:00:00Z",
    fulfillment_deadline: "2030-01-02T00:00:00Z",
    escrow_contract_address: "0x0000000000000000000000000000000000000003",
    fulfillment_verifier: { account: "0x0000000000000000000000000000000000000004", endpoint: "https://veri-fill.example.com" },
    sender_auth: {
      message_scheme: "EVM_PERMIT2",
      signed_messages: [{ message: "0x" + "ab".repeat(32), message_prehash: "{}", signature: senderSignature }],
    },
  } as unknown as PaymentRequest;
}

/** r || s || v, v 27 or 28: what a wallet or a custodian returns. */
function sign(digest: Uint8Array): Uint8Array {
  return getBytes(new SigningKey(KEY).sign(digest).serialized);
}

describe("preparePaymentRequestProof", () => {
  it("assembles what signPaymentRequest produces, for a signature made elsewhere", async () => {
    const prepared = await preparePaymentRequestProof(request(), options);
    expect(prepared.assemble(sign(prepared.signingInput))).toEqual(await signPaymentRequest(request(), KEY, options));
  });

  it("gives a proof that completes the caller's own request once it has its jws", async () => {
    const { signingInput, unsignedProof } = await preparePaymentRequestProof(request(), options);
    expect(unsignedProof).not.toHaveProperty("jws");
    // The documented header, written out rather than taken from the library.
    const jws =
      "eyJhbGciOiJFUzI1NkstUiIsImI2NCI6ZmFsc2UsImNyaXQiOlsiYjY0Il19.." +
      Buffer.from(sign(signingInput)).toString("base64url");
    const signed = { ...request(), proof: { ...unsignedProof, jws } } as unknown as Record<string, unknown>;
    expect((await verifyPaymentRequest(signed)).signerAddress.toLowerCase()).toBe(account);
  });

  // The digest covers the canonical @context, and a verifier hashes the one the request carries.
  it("gives a proof that completes a request with the canonical @context, not another", async () => {
    const { signingInput, unsignedProof, assemble } = await preparePaymentRequestProof(request(), options);
    const { jws } = assemble(sign(signingInput)).proof as { jws: string };
    const withContext = (context: unknown) =>
      ({ "@context": context, ...request(), proof: { ...unsignedProof, jws } }) as unknown as Record<string, unknown>;
    const canonical = withContext([PAYMENT_REQUEST_CONTEXT_URL, SECP256K1_RECOVERY_CONTEXT_URL]);
    expect((await verifyPaymentRequest(canonical)).signerAddress.toLowerCase()).toBe(account);
    await expect(verifyPaymentRequest(withContext(SECP256K1_RECOVERY_CONTEXT_URL))).rejects.toThrow();
  });

  it("covers the sender_auth signature, which request_hash leaves out", async () => {
    const [first, second] = [request(), request("0x" + "22".repeat(65))];
    const digests = await Promise.all(
      [first, second].map(async (r) => (await preparePaymentRequestProof(r, options)).signingInput)
    );
    expect(digests[0]).not.toEqual(digests[1]);
    expect(await computeRequestHash(first)).toBe(await computeRequestHash(second));
  });

  it.each([
    ["another key", (digest: Uint8Array) => getBytes(new SigningKey("0x" + "42".repeat(32)).sign(digest).serialized)],
    ["a prefixed message", (digest: Uint8Array) => sign(getBytes(hashMessage(digest)))],
    ["another digest", () => sign(new Uint8Array(32).fill(7))],
  ])("refuses to assemble a signature from %s", async (_name, signature) => {
    const { signingInput, assemble } = await preparePaymentRequestProof(request(), options);
    expect(() => assemble(signature(signingInput))).toThrow(/over signingInput.*verificationMethod/);
  });

  it("checks a Tron payer's account", async () => {
    const { signingInput, assemble } = await preparePaymentRequestProof(request(), {
      ...options,
      verificationMethod: `did:pkh:tron:0x2b6653dc:${tronAddressOf(account)}#blockchainAccountId`,
    });
    expect(assemble(sign(signingInput)).proof).toHaveProperty("jws");
    const stranger = new SigningKey("0x" + "42".repeat(32)).sign(signingInput);
    expect(() => assemble(getBytes(stranger.serialized))).toThrow(/verificationMethod/);
  });

  it("refuses to prepare without a verificationMethod", async () => {
    await expect(preparePaymentRequestProof(request(), { ...options, verificationMethod: "" })).rejects.toThrow(
      /verificationMethod/
    );
  });
});
