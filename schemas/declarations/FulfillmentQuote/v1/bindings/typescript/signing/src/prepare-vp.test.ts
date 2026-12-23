import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SigningKey, Wallet, getBytes, hashMessage } from "ethers";
import { describe, expect, it } from "vitest";
import type { VerifiableCredential } from "@atum-labs/schema-declarations/FulfillmentQuoteEnvelope/v1/bindings/typescript";

import { W3C_VC_V1_CONTEXT_URL } from "./canonicalize.js";
import { prepareVP } from "./prepare-vp.js";
import { signVP, signVPWithTypedDataSigner } from "./sign-vp.js";
import { verifyVP } from "./verify-vp.js";

const PRE_CONTEXT_URL = "https://schemas.atum.network/declarations/PaymentRequestEnvelope/v1/context.jsonld";
const PRE_CONTEXT = JSON.parse(
  readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../../PaymentRequestEnvelope/v1/context.jsonld"),
    "utf-8"
  )
) as Record<string, unknown>;

const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const holder = `did:pkh:eip155:1:${new Wallet(KEY).address.toLowerCase()}`;

function credential(id: string, created: string): VerifiableCredential {
  return {
    "@context": [W3C_VC_V1_CONTEXT_URL, "https://schemas.atum.xyz/credentials/known-to-atum/v1"],
    id,
    type: ["VerifiableCredential", "KnownToAtumVerifiableCredential"],
    issuer: "did:web:atumlabs.xyz",
    issuanceDate: "2026-01-01T00:00:00Z",
    credentialSubject: { id: holder, role: "psp" },
    proof: {
      type: "EcdsaSecp256k1RecoverySignature2020",
      created,
      verificationMethod: "did:web:atumlabs.xyz#key-1",
      proofPurpose: "assertionMethod",
    },
  } as unknown as VerifiableCredential;
}

// Two credentials, so a split that dropped or reordered one would not go unnoticed.
const credentials = [
  credential("urn:uuid:5b5d7e0e-9d27-4f1f-a5db-3a52cfb24d2f", "2026-01-01T00:00:00Z"),
  credential("urn:uuid:6c6e8f1f-9d27-4f1f-a5db-3a52cfb24d2f", "2026-01-02T00:00:00Z"),
];

const options = {
  holder,
  verificationMethod: `${holder}#blockchainAccountId`,
  challenge: "0x" + "ab".repeat(32),
  domain: "did:web:devnet.atum.network",
  created: "2026-04-01T00:00:00.000Z",
  declarationType: "PaymentRequestEnvelope",
  envelopeContextUrl: PRE_CONTEXT_URL,
  extraEnvelopeContexts: { [PRE_CONTEXT_URL]: PRE_CONTEXT },
};

/** r || s || v, v 27 or 28: what a wallet or a custodian returns. */
function sign(digest: Uint8Array): Uint8Array {
  return getBytes(new SigningKey(KEY).sign(digest).serialized);
}

/** What Vue and MobX hand out for reactive state: a proxy at every level, which structuredClone refuses. */
function reactive<T extends object>(value: T): T {
  return new Proxy(value, {
    get(target, key, receiver) {
      const member: unknown = Reflect.get(target, key, receiver);
      return typeof member === "object" && member !== null ? reactive(member) : member;
    },
  });
}

describe("prepareVP", () => {
  it("assembles what signVP produces, for a signature made elsewhere", async () => {
    const prepared = await prepareVP(credentials, options);
    expect(prepared.assemble(sign(prepared.signingInput))).toEqual(await signVP(credentials, KEY, options));
  });

  it("is finished by adding proof.jws to the unsigned envelope", async () => {
    const { signingInput, unsigned, assemble } = await prepareVP(credentials, options);
    expect(unsigned.proof).not.toHaveProperty("jws");
    const signature = sign(signingInput);
    // The documented header, written out rather than taken from the library.
    const jws =
      "eyJhbGciOiJFUzI1NkstUiIsImI2NCI6ZmFsc2UsImNyaXQiOlsiYjY0Il19.." + Buffer.from(signature).toString("base64url");
    expect({ ...unsigned, proof: { ...unsigned.proof, jws } }).toEqual(assemble(signature));
  });

  // signVP is built on prepareVP, so comparing the two can't show that both lost something. These
  // compare with the inputs, and with the verifier, which shares no code with the signer's envelope.
  it("presents every credential, the holder and the replay bindings it was given", async () => {
    const { unsigned } = await prepareVP(credentials, options);
    expect(unsigned.verifiableCredential).toEqual(credentials);
    expect(unsigned.holder).toBe(holder);
    expect(unsigned.type).toEqual(["VerifiablePresentation", "PaymentRequestEnvelope"]);
    expect(unsigned.proof).toEqual({
      type: "EcdsaSecp256k1RecoverySignature2020",
      created: options.created,
      verificationMethod: options.verificationMethod,
      proofPurpose: "authentication",
      challenge: options.challenge,
      domain: options.domain,
    });
  });

  it("assembles an envelope the verifier accepts for the holder", async () => {
    const { signingInput, assemble } = await prepareVP(credentials, options);
    const verify = (envelope: unknown) =>
      verifyVP(JSON.stringify(envelope), {
        expectedChallenge: options.challenge,
        expectedDomain: options.domain,
        expectedHolder: holder,
        now: new Date("2026-04-01T00:00:30Z"),
        maxProofAgeMs: 60 * 60 * 1000,
        expectedDeclarationType: "PaymentRequestEnvelope",
        envelopeContextUrl: PRE_CONTEXT_URL,
        extraEnvelopeContexts: { [PRE_CONTEXT_URL]: PRE_CONTEXT },
      });
    const signed = assemble(sign(signingInput));
    await expect(verify(signed)).resolves.toBeDefined();
    await expect(verify({ ...signed, holder: holder.replace(/.$/, "0") })).rejects.toThrow();
  });

  it.each([
    ["another key", (digest: Uint8Array) => getBytes(new SigningKey("0x" + "42".repeat(32)).sign(digest).serialized)],
    ["a prefixed message", (digest: Uint8Array) => sign(getBytes(hashMessage(digest)))],
    ["another digest", () => sign(new Uint8Array(32).fill(7))],
  ])("refuses to assemble a signature from %s", async (_name, signature) => {
    const { signingInput, assemble } = await prepareVP(credentials, options);
    expect(() => assemble(signature(signingInput))).toThrow(/over signingInput.*signer\/holder mismatch/);
  });

  it("checks a Tron holder's account", async () => {
    const tron = "did:pkh:tron:0x2b6653dc:TYBNgWfhGuNzdLtjKtxXTfskAhTbMcqbaG";
    const { signingInput, assemble } = await prepareVP(credentials, {
      ...options,
      holder: tron,
      verificationMethod: `${tron}#blockchainAccountId`,
    });
    expect(assemble(sign(signingInput)).holder).toBe(tron);
    const stranger = new SigningKey("0x" + "42".repeat(32)).sign(signingInput);
    expect(() => assemble(getBytes(stranger.serialized))).toThrow(/signer\/holder mismatch/);
  });

  // The signature may take a while to come back, so nothing the caller does meanwhile may change
  // what it covers.
  it("keeps its own copy of the credentials", async () => {
    const want = structuredClone(await signVP(credentials, KEY, options));
    const mine = structuredClone(credentials);
    const { signingInput, unsigned, assemble } = await prepareVP(mine, options);
    mine[0].id = "urn:uuid:changed";
    mine.push(credential("urn:uuid:added", "2026-01-03T00:00:00Z"));
    expect(unsigned.verifiableCredential).toEqual(credentials);
    expect(assemble(sign(signingInput))).toEqual(want);
  });

  it("assembles the same envelope after the unsigned or an assembled one is edited", async () => {
    const want = structuredClone(await signVP(credentials, KEY, options));
    const { signingInput, unsigned, assemble } = await prepareVP(structuredClone(credentials), options);
    for (const returned of [unsigned, assemble(sign(signingInput))]) {
      (returned.verifiableCredential as VerifiableCredential[])[0].id = "urn:uuid:changed";
      expect(assemble(sign(signingInput))).toEqual(want);
    }
  });

  it.each([
    { name: "signVP", signWith: (vcs: VerifiableCredential[]) => signVP(vcs, KEY, options) },
    {
      name: "signVPWithTypedDataSigner",
      signWith: (vcs: VerifiableCredential[]) => signVPWithTypedDataSigner(vcs, new Wallet(KEY), options),
    },
  ])("$name signs credentials held in reactive state as it signs plain ones", async ({ signWith }) => {
    expect(await signWith(reactive(credentials))).toEqual(await signWith(credentials));
  });

  it("stamps the current time when created is left out", async () => {
    const before = Date.now();
    const { unsigned } = await prepareVP(credentials, { ...options, created: undefined });
    expect(Date.parse(unsigned.proof.created)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(unsigned.proof.created)).toBeLessThanOrEqual(Date.now());
  });

  it("refuses to prepare without what the proof binds", async () => {
    await expect(prepareVP([], options)).rejects.toThrow(/at least one credential/);
    for (const field of ["holder", "verificationMethod", "challenge", "domain"] as const) {
      await expect(prepareVP(credentials, { ...options, [field]: "" })).rejects.toThrow(field);
    }
  });

  // A credential's @context is caller input, so fetching it would let a credential make whoever
  // prepares the envelope call an address of its choosing.
  it("refuses a credential context it does not know, without fetching it", async () => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests++;
      response.setHeader("Content-Type", "application/ld+json");
      response.end('{"@context":{"score":"https://partner.example/score"}}');
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const remote = { ...credentials[0], "@context": [W3C_VC_V1_CONTEXT_URL, url] } as VerifiableCredential;
      await expect(prepareVP([remote], options)).rejects.toThrow(url);
      expect(requests).toBe(0);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });
});
