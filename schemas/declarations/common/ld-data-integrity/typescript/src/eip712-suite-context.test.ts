// The EthereumEip712Signature2021 suite context: vendored byte for byte, resolved without a network
// call, and silent about `challenge`. Mirror of the Go lib's eip712_suite_context_test.go.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import jsonld from "jsonld";
import { describe, expect, it } from "vitest";

import {
  DocumentLoader,
  EIP712_SIGNATURE_2021_V1_CTX_URL,
  W3C_VC_V1_CONTEXT_URL,
} from "./index.js";

describe("EthereumEip712Signature2021 suite context", () => {
  it("is the pinned spec commit's contexts/v1/index.json, byte for byte", () => {
    const file = new URL("../../go/contexts/eip712sig-2021-v1.jsonld", import.meta.url);
    expect(createHash("sha256").update(readFileSync(file)).digest("hex")).toBe(
      "c00366a334cbc2bacbdec3f18d51306af6c0f6a24c34bc6b66b2705544077ae0"
    );
  });

  it("resolves through the loader and defines the proof type", () => {
    const doc = new DocumentLoader().load(EIP712_SIGNATURE_2021_V1_CTX_URL) as {
      "@context": Record<string, unknown>;
    };
    expect(doc["@context"]).toHaveProperty("EthereumEip712Signature2021");
  });

  // The proof type's scoped context defines `domain` but not `challenge`, so JSON-LD expansion of a
  // session presentation's proof keeps the domain and drops the challenge. The EIP-712 signature
  // covers the challenge directly; nothing that verifies one may read it through JSON-LD.
  it("keeps the proof's domain and drops its challenge on expansion", async () => {
    const expanded = (await jsonld.expand(
      {
        "@context": [W3C_VC_V1_CONTEXT_URL, EIP712_SIGNATURE_2021_V1_CTX_URL],
        type: ["VerifiablePresentation"],
        holder: "did:pkh:eip155:1:0x0000000000000000000000000000000000000001",
        proof: {
          type: "EthereumEip712Signature2021",
          created: "2026-12-28T00:00:00Z",
          verificationMethod:
            "did:pkh:eip155:1:0x0000000000000000000000000000000000000001#blockchainAccountId",
          proofPurpose: "authentication",
          challenge: "a-challenge",
          domain: "did:web:auth.example",
        },
      },
      { documentLoader: new DocumentLoader().toJsonldLoader() }
    )) as Record<string, unknown>[];
    expect(expanded).toHaveLength(1);
    const graphs = expanded[0]["https://w3id.org/security#proof"] as { "@graph": unknown[] }[];
    expect(graphs).toHaveLength(1);
    expect(graphs[0]["@graph"]).toHaveLength(1);
    const proof = graphs[0]["@graph"][0] as Record<string, unknown>;
    expect(proof).toHaveProperty(["https://w3id.org/security#domain"]);
    expect(Object.keys(proof).filter((k) => k.toLowerCase().includes("challenge"))).toEqual([]);
  });
});
