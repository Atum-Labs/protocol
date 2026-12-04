/**
 * Pins the non-200 answers of the x402-facilitator OpenAPI document. A client
 * generated from the document can only parse what the document declares, so every
 * status the facilitator sends must be listed with a schema, and the wire bodies
 * below, taken from the facilitator's source, must validate against the schema
 * declared for their status. The /supported 400 body is the full serialised error
 * body, so a schema that forbids any of its members fails here.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";

const openapiPath = fileURLToPath(
  new URL("../../../facilitator/openapi.yaml", import.meta.url),
);

const facilitatorDir = fileURLToPath(new URL("../../../facilitator/", import.meta.url));
const committedTypesPath = join(facilitatorDir, "bindings/typescript/src/types.ts");
const workspaceRootManifest = fileURLToPath(
  new URL("../../../../../../../package.json", import.meta.url),
);

type Operation = "verify" | "settle" | "supported";

let api: any;

beforeAll(async () => {
  api = await SwaggerParser.dereference(openapiPath);
});

function operation(op: Operation): any {
  return op === "supported" ? api.paths["/supported"].get : api.paths[`/${op}`].post;
}

function responseSchema(op: Operation, status: string): any {
  return operation(op).responses[status].content["application/json"].schema;
}

function statusSet(op: Operation): string[] {
  return Object.keys(operation(op).responses ?? {}).sort();
}

describe("x402-facilitator OpenAPI error responses", () => {
  describe("declared status sets are exact", () => {
    it("POST /verify declares exactly 200, 400, 429, 500 and 503", () => {
      expect(statusSet("verify")).toEqual(["200", "400", "429", "500", "503"]);
    });

    it("POST /settle declares exactly 200, 400, 429 and 500", () => {
      expect(statusSet("settle")).toEqual(["200", "400", "429", "500"]);
    });

    it("GET /supported declares exactly 200, 400 and 429", () => {
      expect(statusSet("supported")).toEqual(["200", "400", "429"]);
    });
  });

  it("every declared response except 429 carries an application/json schema", () => {
    const missing: string[] = [];
    for (const op of ["verify", "settle", "supported"] as const) {
      for (const [status, response] of Object.entries<any>(operation(op).responses ?? {})) {
        if (status === "429") continue;
        if (!response?.content?.["application/json"]?.schema) missing.push(`${op} ${status}`);
      }
    }
    expect(missing).toEqual([]);
  });

  // The rate-limit answer comes from the edge in front of the facilitator, whose
  // body is not part of this contract, so declaring a schema would promise a shape
  // nobody guarantees.
  describe("the edge rate-limit 429 declares no body", () => {
    for (const op of ["verify", "settle", "supported"] as const) {
      it(`${op} 429 has a non-empty description and no content`, () => {
        const response = operation(op).responses["429"];
        expect(typeof response.description).toBe("string");
        expect(response.description.length).toBeGreaterThan(0);
        expect(response).not.toHaveProperty("content");
      });

      it(`${op} 429 description says it may carry no body`, () => {
        expect(operation(op).responses["429"].description).toContain("may carry no body");
      });
    }

    it("each operation's 429 is the shared EdgeRateLimited response in the raw document", async () => {
      const raw: any = await SwaggerParser.parse(openapiPath);
      const refs = {
        verify: raw.paths["/verify"].post.responses["429"]?.$ref,
        settle: raw.paths["/settle"].post.responses["429"]?.$ref,
        supported: raw.paths["/supported"].get.responses["429"]?.$ref,
      };
      expect(refs).toEqual({
        verify: "#/components/responses/EdgeRateLimited",
        settle: "#/components/responses/EdgeRateLimited",
        supported: "#/components/responses/EdgeRateLimited",
      });
    });
  });

  describe("wire bodies validate against the schema declared for their status", () => {
    const cases: Array<{ name: string; op: Operation; status: string; body: unknown }> = [
      {
        name: "/verify 400 invalid_payload",
        op: "verify",
        status: "400",
        body: {
          isValid: false,
          invalidReason: "invalid_payload",
          invalidMessage: "the request body could not be read in full",
          extensions: { atum: { retryClassification: "NOT_RETRYABLE_FIX_REQUEST" } },
        },
      },
      {
        name: "/verify 400 invalid_payment_requirements",
        op: "verify",
        status: "400",
        body: {
          isValid: false,
          invalidReason: "invalid_payment_requirements",
          invalidMessage: "the request is not a well-formed x402 facilitator request",
          extensions: { atum: { retryClassification: "NOT_RETRYABLE_FIX_REQUEST" } },
        },
      },
      {
        name: "/verify 400 invalid_x402_version",
        op: "verify",
        status: "400",
        body: {
          isValid: false,
          invalidReason: "invalid_x402_version",
          invalidMessage: "the request is not a well-formed x402 facilitator request",
          extensions: { atum: { retryClassification: "NOT_RETRYABLE_FIX_REQUEST" } },
        },
      },
      {
        name: "/verify 500 unexpected_verify_error",
        op: "verify",
        status: "500",
        body: { invalidReason: "unexpected_verify_error" },
      },
      {
        name: "/verify 503 AUTHORIZATION_UNAVAILABLE",
        op: "verify",
        status: "503",
        body: {
          invalidReason: "AUTHORIZATION_UNAVAILABLE",
          invalidMessage:
            "the originator could not be checked: the edge's authorization was unavailable; retry",
        },
      },
      {
        name: "/settle 400 invalid_payload",
        op: "settle",
        status: "400",
        body: {
          success: false,
          errorReason: "invalid_payload",
          errorMessage: "the request body could not be read in full",
          transaction: "",
          network: "",
        },
      },
      {
        name: "/settle 500 unexpected_settle_error",
        op: "settle",
        status: "500",
        body: {
          success: false,
          errorReason: "unexpected_settle_error",
          transaction: "",
          network: "",
        },
      },
      {
        name: "/supported 400 INVALID_REQUEST",
        op: "supported",
        status: "400",
        body: {
          code: "INVALID_REQUEST",
          message: "The request was malformed or missing required fields.",
          request_id: "req_0123456789",
          docs_url: "https://docs.atum.xyz/errors#invalid-request",
          domain: "PAYMENT_GATEWAY",
          retry_classification: "NOT_RETRYABLE_FIX_REQUEST",
          request_id_reusable: true,
        },
      },
    ];

    it.each(cases)("$name", ({ op, status, body }) => {
      // strict:false because OpenAPI adds keywords (example, discriminator) JSON Schema does not know.
      const ajv = new Ajv2020({ strict: false, allErrors: true });
      addFormats(ajv);
      const validate = ajv.compile(responseSchema(op, status));
      const valid = validate(body);
      expect(validate.errors ?? []).toEqual([]);
      expect(valid).toBe(true);
    });
  });

  describe("/verify fault responses state no verdict", () => {
    for (const status of ["500", "503"]) {
      it(`/verify ${status} schema does not declare isValid as a property`, () => {
        expect(Object.keys(responseSchema("verify", status).properties ?? {})).not.toContain(
          "isValid",
        );
      });

      it(`/verify ${status} schema does not require isValid`, () => {
        expect(responseSchema("verify", status).required ?? []).not.toContain("isValid");
      });

      it(`/verify ${status} schema requires invalidReason`, () => {
        expect(responseSchema("verify", status).required ?? []).toContain("invalidReason");
      });
    }
  });

  describe("/verify verdict responses keep the verdict shape", () => {
    for (const status of ["200", "400"]) {
      it(`/verify ${status} schema requires isValid`, () => {
        expect(responseSchema("verify", status).required ?? []).toContain("isValid");
      });
    }
  });

  it("/verify 200 schema declares an invalidMessage property", () => {
    expect(Object.keys(responseSchema("verify", "200").properties ?? {})).toContain(
      "invalidMessage",
    );
  });

  it("/settle 200 schema declares an errorMessage property", () => {
    expect(Object.keys(responseSchema("settle", "200").properties ?? {})).toContain(
      "errorMessage",
    );
  });

  describe("/settle error responses are settlement-shaped", () => {
    for (const status of ["400", "500"]) {
      it(`/settle ${status} schema requires success, transaction and network`, () => {
        expect(responseSchema("settle", status).required ?? []).toEqual(
          expect.arrayContaining(["success", "transaction", "network"]),
        );
      });
    }
  });

  it("/supported 400 schema requires code and message", () => {
    expect(responseSchema("supported", "400").required ?? []).toEqual(
      expect.arrayContaining(["code", "message"]),
    );
  });

  describe("reason-code descriptions name the codes clients will see", () => {
    it("invalidReason description names invalid_network, unsupported_network and UNAUTHENTICATED", () => {
      const description: string =
        responseSchema("verify", "200").properties.invalidReason.description ?? "";
      expect(description).toContain("invalid_network");
      expect(description).toContain("unsupported_network");
      expect(description).toContain("UNAUTHENTICATED");
    });

    it("errorReason description names settlement_failed, settlement_not_accepted and AUTHORIZATION_UNAVAILABLE", () => {
      const description: string =
        responseSchema("settle", "200").properties.errorReason.description ?? "";
      expect(description).toContain("settlement_failed");
      expect(description).toContain("settlement_not_accepted");
      expect(description).toContain("AUTHORIZATION_UNAVAILABLE");
    });
  });

  it("retryClassification description does not claim to cover every non-success answer", () => {
    const schema = responseSchema("verify", "200").properties.extensions.properties.atum.properties
      .retryClassification;
    expect(typeof schema.description).toBe("string");
    expect(schema.description).not.toContain("every answer that is not a success");
  });

  describe("generated TypeScript client matches the document", () => {
    // Runs the pinned CLI exactly as the repo does (same cwd, same relative input) so
    // any difference is drift between the committed bindings and the document, not
    // between two ways of invoking the generator. Output goes to the OS temp dir so
    // the test never writes into the repository.
    it("committed types.ts is byte-identical to the pinned openapi-typescript CLI output", () => {
      const requireFromRoot = createRequire(workspaceRootManifest);
      const pkgJsonPath = requireFromRoot.resolve("openapi-typescript/package.json");
      const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      expect(pkg.version).toBe("7.9.1");
      const cliPath = join(dirname(pkgJsonPath), pkg.bin["openapi-typescript"]);
      const outDir = mkdtempSync(join(tmpdir(), "x402-facilitator-types-"));
      try {
        const outFile = join(outDir, "types.ts");
        execFileSync(process.execPath, [cliPath, "openapi.yaml", "-o", outFile], {
          cwd: facilitatorDir,
          stdio: "pipe",
        });
        const generated = readFileSync(outFile);
        const committed = readFileSync(committedTypesPath);
        expect(committed.equals(generated)).toBe(true);
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    }, 60_000);

    // Parity alone would pass if both the document and the bindings were stale
    // together, so the bindings must also carry every declared status.
    const expectedStatuses: Record<Operation, string[]> = {
      verify: ["200", "400", "500", "503"],
      settle: ["200", "400", "500"],
      supported: ["200", "400"],
    };

    function operationBlock(source: string, op: Operation): string {
      const opsStart = source.indexOf("export interface operations {");
      expect(opsStart).toBeGreaterThanOrEqual(0);
      const ops = source.slice(opsStart);
      const start = ops.indexOf(`\n    ${op}: {`);
      expect(start).toBeGreaterThanOrEqual(0);
      const rest = ops.slice(start + 1);
      const next = rest.search(/\n {4}[A-Za-z_$][\w$]*: \{|\n\}/);
      return next === -1 ? rest : rest.slice(0, next);
    }

    for (const op of ["verify", "settle", "supported"] as const) {
      it(`committed types.ts declares responses ${expectedStatuses[op].join(", ")} for ${op}`, () => {
        const block = operationBlock(readFileSync(committedTypesPath, "utf8"), op);
        const statuses = [...block.matchAll(/^ {12}(\d{3}): \{/gm)].map((m) => m[1]).sort();
        expect(statuses).toEqual(expectedStatuses[op]);
      });
    }
  });

  it("retryClassification description says where the member is absent: 5xx and /settle 400", () => {
    const description: string =
      responseSchema("verify", "200").properties.extensions.properties.atum.properties
        .retryClassification.description ?? "";
    expect(description.toLowerCase()).toContain("absent");
    expect(description).toContain("5xx");
    expect(description).toContain("/settle 400");
  });

  it("invalidReason description names the SDK's invalid_version beside the spec's invalid_x402_version", () => {
    const description: string =
      responseSchema("verify", "200").properties.invalidReason.description ?? "";
    expect(description).toContain("invalid_version");
    expect(description).toContain("invalid_x402_version");
  });

  it("invalidReason description names unexpected_settle_error among codes the SDK has no constant for", () => {
    const description: string =
      responseSchema("verify", "200").properties.invalidReason.description ?? "";
    expect(description).toContain("unexpected_settle_error");
  });

  describe("/verify fault schemas reject a verdict", () => {
    const cases: Array<{ name: string; status: string; body: unknown }> = [
      {
        name: "/verify 500 rejects a body carrying isValid",
        status: "500",
        body: { isValid: false, invalidReason: "unexpected_verify_error" },
      },
      {
        name: "/verify 503 rejects a body carrying isValid",
        status: "503",
        body: { isValid: false, invalidReason: "AUTHORIZATION_UNAVAILABLE" },
      },
    ];

    it.each(cases)("$name", ({ status, body }) => {
      const ajv = new Ajv2020({ strict: false, allErrors: true });
      addFormats(ajv);
      const validate = ajv.compile(responseSchema("verify", status));
      expect(validate(body)).toBe(false);
    });
  });

  // A downstream bundler inlines exactly two component entries from the scheme
  // siblings and refuses any other external reference, so each sibling path is
  // legal only at its own component, and nowhere else in the raw document.
  it("raw document's only external $refs are AtumEscrowExtra and AtumEscrowPayload to their scheme siblings", async () => {
    const raw = await SwaggerParser.parse(openapiPath);
    const allowedExternal: Record<string, string> = {
      "components/schemas/AtumEscrowExtra": "../extra/schema.json",
      "components/schemas/AtumEscrowPayload": "../payload/schema.json",
    };
    const refs: Array<{ at: string; ref: string }> = [];
    const walk = (node: unknown, path: string[]): void => {
      if (Array.isArray(node)) {
        node.forEach((item, i) => walk(item, [...path, String(i)]));
      } else if (node !== null && typeof node === "object") {
        for (const [key, value] of Object.entries(node)) {
          if (key === "$ref" && typeof value === "string") refs.push({ at: path.join("/"), ref: value });
          else walk(value, [...path, key]);
        }
      }
    };
    walk(raw, []);
    expect(refs.length).toBeGreaterThan(0);
    const offending = refs.filter(
      ({ at, ref }) => !ref.startsWith("#/") && allowedExternal[at] !== ref,
    );
    expect(offending).toEqual([]);
  });

  describe("descriptions state the client-facing rules", () => {
    it("/settle 500 description says to confirm the first attempt's outcome before asking the payer again, naming payment-identifier", () => {
      const description: string = operation("settle").responses["500"].description ?? "";
      expect(description).toContain(
        "Confirm the first attempt's outcome before the payer is asked to pay again",
      );
      expect(description).toContain("payment-identifier");
    });

    // A class-level ban rather than one exact phrase, so a reworded promise that
    // re-presenting recovers the payment is still caught.
    it("/settle 500 description mentions neither the same idempotency key nor re-presenting", () => {
      const description: string = operation("settle").responses["500"].description ?? "";
      // A missing description would satisfy the negative check vacuously.
      expect(description.length).toBeGreaterThan(0);
      expect(description).not.toMatch(/same idempotency key|re-present/i);
    });

    it("retryClassification description says it is absent from a 5xx and that a response may omit it", () => {
      const description: string =
        responseSchema("verify", "200").properties.extensions.properties.atum.properties
          .retryClassification.description ?? "";
      expect(description).toContain("Absent from a 5xx");
      expect(description).toContain("may omit it");
    });

    it("errorReason description names UNAUTHENTICATED", () => {
      const description: string =
        responseSchema("settle", "200").properties.errorReason.description ?? "";
      expect(description).toContain("UNAUTHENTICATED");
    });

    it("SettleResponse transaction description names settlement_pending", () => {
      const description: string =
        responseSchema("settle", "200").properties.transaction.description ?? "";
      expect(description).toContain("settlement_pending");
    });
  });

  describe("descriptions give the client a safe next step", () => {
    it("/settle 500 description does not tell the client to hold off asking the payer for a new payment", () => {
      const description: string = operation("settle").responses["500"].description ?? "";
      // A missing description would satisfy the negative check vacuously.
      expect(description.length).toBeGreaterThan(0);
      expect(description).not.toContain("Do not ask the payer for a new payment until");
    });

    // The bare field name also appears in another reason's paragraph, so only the
    // local phrase proves the pending-settlement pointer is present.
    it("errorReason description says the pending answer names the payment in extensions.atum.paymentId rather than asking the payer to pay again", () => {
      const description: string =
        responseSchema("settle", "200").properties.errorReason.description ?? "";
      expect(description).toContain("names the payment in extensions.atum.paymentId");
      expect(description).toContain("rather than asking the payer to pay again");
    });

    it("errorReason description mentions neither the same idempotency key nor re-presenting", () => {
      const description: string =
        responseSchema("settle", "200").properties.errorReason.description ?? "";
      // A missing description would satisfy the negative check vacuously.
      expect(description.length).toBeGreaterThan(0);
      expect(description).not.toMatch(/same idempotency key|re-present/i);
    });

    it("errorReason description notes the SDK also exports the settlement_failed string", () => {
      const description: string =
        responseSchema("settle", "200").properties.errorReason.description ?? "";
      expect(description).toContain("also exports this string");
    });

    // SDK identifiers are an implementation detail of one client library; the
    // published contract names wire strings only.
    it("no description in the document names an SDK Err* identifier", () => {
      const descriptions: Array<{ at: string; text: string }> = [];
      const seen = new Set<object>();
      const walk = (node: unknown, path: string[]): void => {
        if (node === null || typeof node !== "object" || seen.has(node)) return;
        seen.add(node);
        for (const [key, value] of Object.entries(node)) {
          if (key === "description" && typeof value === "string") {
            descriptions.push({ at: path.join("/"), text: value });
          } else {
            walk(value, [...path, key]);
          }
        }
      };
      walk(api, []);
      expect(descriptions.length).toBeGreaterThan(0);
      const offending = descriptions
        .filter(({ text }) => /\bErr[A-Z][A-Za-z]*/.test(text))
        .map(({ at, text }) => ({ at, match: text.match(/\bErr[A-Z][A-Za-z]*/)![0] }));
      expect(offending).toEqual([]);
    });

    it("invalidReason description does not list AUTHORIZATION_UNAVAILABLE, a no-verdict code", () => {
      const description: string =
        responseSchema("verify", "200").properties.invalidReason.description ?? "";
      // A missing description would satisfy the negative check vacuously.
      expect(description.length).toBeGreaterThan(0);
      expect(description).not.toContain("AUTHORIZATION_UNAVAILABLE");
    });

    it("request_id_reusable description says the id is still free", () => {
      const description: string =
        responseSchema("supported", "400").properties.request_id_reusable.description ?? "";
      expect(description).toContain("still free");
    });

    it("request_id_reusable description does not promise the request can be sent again unchanged", () => {
      const description: string =
        responseSchema("supported", "400").properties.request_id_reusable.description ?? "";
      // A missing description would satisfy the negative check vacuously.
      expect(description.length).toBeGreaterThan(0);
      expect(description).not.toContain("sent again unchanged");
    });
  });

  describe("descriptions pin the polarity of their claims", () => {
    it("request_id_reusable description says true means no payment was created and absence reads as false", () => {
      const description: string =
        responseSchema("supported", "400").properties.request_id_reusable.description ?? "";
      expect(description).toContain("True means no payment was created for it");
      expect(description).toContain("which a caller should read as false");
    });

    it("SettleResponse transaction description says Atum's facilitator leaves it empty whenever success is false, including on settlement_pending", () => {
      const description: string =
        responseSchema("settle", "200").properties.transaction.description ?? "";
      expect(description).toContain("Atum's facilitator leaves it empty");
      expect(description).toContain("whenever success is false, including on settlement_pending");
    });
  });

  describe("descriptions name the recovery lookup, the departure and the SDK version", () => {
    it("/settle 500 description names GET /v1/payments/resolve keyed by paymentRequest.request_id", () => {
      const description: string = operation("settle").responses["500"].description ?? "";
      expect(description).toContain("GET /v1/payments/resolve");
      expect(description).toContain("paymentRequest.request_id");
    });

    it("/settle 500 description says the lookup does not by itself show that no payment will be made", () => {
      const description: string = operation("settle").responses["500"].description ?? "";
      expect(description).toContain("does not by itself show that no payment will be made");
    });

    it("errorReason description labels the pending answer's empty transaction a departure from §9", () => {
      const description: string =
        responseSchema("settle", "200").properties.errorReason.description ?? "";
      expect(description).toContain("a departure from §9, which requires a non-empty one");
    });

    it("invalidReason description names the x402 Go SDK version it was checked against", () => {
      const description: string =
        responseSchema("verify", "200").properties.invalidReason.description ?? "";
      expect(description).toContain("x402 Go SDK (v2.24.0)");
    });
  });
});
