/**
 * Pins the non-200 answers of the x402-facilitator OpenAPI document. A client
 * generated from the document can only parse what the document declares, so every
 * status the facilitator sends must be listed, each with a schema except the edge's
 * bodiless 429, and the wire bodies below, taken from the facilitator's source,
 * must validate against the schema declared for their status. The /supported 400
 * body is the full serialised error body, so a schema that forbids any of its
 * members fails here. The description table pins the client-facing wording each
 * description must carry and the wording it must not.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { fileURLToPath } from "node:url";
import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";

const openapiPath = fileURLToPath(
  new URL("../../../facilitator/openapi.yaml", import.meta.url),
);

type Operation = "verify" | "settle" | "supported";

// strict:false because OpenAPI adds keywords (example, discriminator) JSON Schema does not know.
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);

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

/**
 * Description at a short path: "<op> <status>" is the response's own description;
 * "<op> <status> a.b" walks a.b through the response schema's nested `properties`.
 */
function desc(path: string): unknown {
  const [op, status, props] = path.split(" ") as [Operation, string, string | undefined];
  if (props === undefined) return operation(op).responses[status].description;
  let node = responseSchema(op, status);
  for (const name of props.split(".")) node = node.properties[name];
  return node.description;
}

/**
 * The units of `text` that claim, unconditionally, that an answer names no payment.
 *
 * A /settle 500 can name the payment the fault followed, so a unit asserting the
 * answer names none is a false blanket claim. A unit is a sentence or a clause cut
 * at . ! ? ; or : followed by whitespace or the end, so dotted member paths and
 * URLs stay whole. Any condition word in the unit makes the claim conditional or
 * attributive, so it is allowed: "When it names no payment, ...", "It names no
 * payment unless ...", "An answer that names no payment ...". The claim is matched
 * without a subject, so the subject's wording does not matter.
 *
 * This guards against the description being reworded back into a blanket claim
 * in one of the listed phrasings; it is not a parser for every way English can
 * say the same thing.
 */
function blanketNoPaymentClaims(text: string): string[] {
  const condition = /\b(?:when|if|unless|where)\b|\bthat names\b/i;
  const claim = new RegExp(
    [
      String.raw`\bnames no payment\b`,
      String.raw`\bnever names (?:a|any) payment\b`,
      String.raw`\b(?:does not|doesn't) name (?:a|any) payment\b`,
      String.raw`\bcarr(?:y|ies) no paymentId\b`,
      String.raw`\bno payment is named\b`,
    ].join("|"),
    "i",
  );
  return text
    .split(/[.!?;:](?=\s|$)/)
    .map((unit) => unit.replace(/\s+/g, " ").trim())
    .filter((unit) => claim.test(unit) && !condition.test(unit));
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
      // The two rows below prove only that the schema admits the shape: AtumExtension
      // has no required list, so a body missing paymentId or statusUrl would pass too.
      {
        name: "/settle 500 unexpected_settle_error naming the payment it followed",
        op: "settle",
        status: "500",
        body: {
          success: false,
          errorReason: "unexpected_settle_error",
          transaction: "",
          network: "",
          extensions: {
            atum: {
              paymentId: `0x${"ab".repeat(32)}`,
              statusUrl: `https://api.example.com/v1/payments/0x${"ab".repeat(32)}/status`,
            },
          },
        },
      },
      {
        name: "/settle 200 refusal relayed after the create, naming the payment",
        op: "settle",
        status: "200",
        body: {
          success: false,
          errorReason: "INSUFFICIENT_FUNDS",
          errorMessage: "the payer's balance does not cover the payment",
          payer: `0x${"cd".repeat(20)}`,
          transaction: "",
          network: "eip155:8453",
          extensions: {
            atum: {
              paymentId: `0x${"ef".repeat(32)}`,
              retryClassification: "RECONCILE_THEN_DECIDE",
            },
          },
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

  describe("descriptions carry the client-facing wording and not the retired wording", () => {
    const rows: Array<{
      name: string;
      path: string;
      includes: Array<string | RegExp>;
      excludes: Array<string | RegExp>;
    }> = [
      {
        name: "/settle 500 response",
        path: "settle 500",
        includes: [
          "Confirm the first attempt's outcome before the payer is asked to pay again",
          "payment-identifier",
          "GET /v1/payments/resolve",
          "paymentRequest.request_id",
          "does not by itself show that no payment will be made",
          // A fault after the network created the payment can point the client at it;
          // these phrases exist only in that paragraph of this description.
          "the answer can name that payment in extensions.atum.paymentId",
          "with a statusUrl to poll where one is configured, and no state",
          "An answer that names no payment says nothing about whether one was created",
        ],
        // A class-level ban rather than one exact phrase, so a reworded promise that
        // re-presenting recovers the payment is still caught. The blanket "names no
        // payment" claim is banned separately, by blanketNoPaymentClaims below.
        excludes: [/same idempotency key|re-present/i],
      },
      {
        name: "/verify 200 invalidReason",
        path: "verify 200 invalidReason",
        includes: [
          "invalid_network",
          "unsupported_network",
          "UNAUTHENTICATED",
          "invalid_version",
          "invalid_x402_version",
          "unexpected_settle_error",
          "x402 Go SDK (v2.24.0)",
        ],
        // A no-verdict code: it belongs to the fault schema and to /settle.
        excludes: ["AUTHORIZATION_UNAVAILABLE"],
      },
      {
        name: "/settle 200 errorReason",
        path: "settle 200 errorReason",
        includes: [
          "settlement_failed",
          "settlement_not_accepted",
          "AUTHORIZATION_UNAVAILABLE",
          "UNAUTHENTICATED",
          // The bare field name also appears in another reason's paragraph, so only
          // the local phrase proves the pending-settlement pointer is present.
          "names the payment in extensions.atum.paymentId",
          "rather than asking the payer to pay again",
          "also exports this string",
          "a departure from §9, which requires a non-empty one",
          // A refusal relayed after the payment was created can point at it; the
          // pending paragraph's pointer above cannot satisfy these.
          "the refusal can name that payment in extensions.atum.paymentId",
          "reconcile against it before the payer is asked to pay again",
          // AUTHORIZATION_UNAVAILABLE speaks for this attempt only: another attempt
          // for the same purchase may already have created the payment.
          "refused before this attempt committed anything",
          // Wherever an answer can name a payment, the description must also say what
          // an answer naming none means. Only settlement_not_accepted proves nothing
          // was created, and the caveat must reach AUTHORIZATION_UNAVAILABLE too;
          // these phrases exist only in that caveat sentence.
          "Except for settlement_not_accepted, a refusal that names no payment",
          "including AUTHORIZATION_UNAVAILABLE, does not show that none was created",
          "another attempt for the same purchase may have created one",
        ],
        excludes: [
          /same idempotency key|re-present/i,
          // The unscoped forms overclaim: one says nothing was committed at all, the
          // other makes the caveat cover settlement_not_accepted, which proves none.
          "refused before anything was committed",
          "A refusal that names no payment does not show that none was created",
        ],
      },
      {
        name: "/verify 200 extensions.atum.retryClassification",
        path: "verify 200 extensions.atum.retryClassification",
        includes: [/absent/i, "5xx", "/settle 400", "Absent from a 5xx", "may omit it"],
        excludes: ["every answer that is not a success"],
      },
      {
        name: "/settle 200 transaction",
        path: "settle 200 transaction",
        includes: [
          "settlement_pending",
          "Atum's facilitator leaves it empty",
          "whenever success is false, including on settlement_pending",
        ],
        excludes: [],
      },
      {
        name: "/supported 400 request_id_reusable",
        path: "supported 400 request_id_reusable",
        includes: [
          "still free",
          "True means no payment was created for it",
          "which a caller should read as false",
        ],
        excludes: [],
      },
    ];

    it.each(rows)("$name", ({ path, includes, excludes }) => {
      const description = desc(path);
      // A missing description would satisfy the excludes vacuously.
      expect(typeof description).toBe("string");
      expect((description as string).length).toBeGreaterThan(0);
      for (const phrase of includes) {
        if (typeof phrase === "string") expect(description).toContain(phrase);
        else expect(description).toMatch(phrase);
      }
      for (const phrase of excludes) {
        if (typeof phrase === "string") expect(description).not.toContain(phrase);
        else expect(description).not.toMatch(phrase);
      }
    });
  });

  describe("the /settle 500 description makes no blanket claim that it names no payment", () => {
    // The helper is a filter, so it is pinned against sentences of known verdict
    // first; a helper that banned nothing would pass the real description vacuously.
    const samples: Array<{ sentence: string; banned: boolean }> = [
      {
        sentence:
          "It names no payment, but on Atum's facilitator the payment the first attempt created can be found.",
        banned: true,
      },
      { sentence: "The 500 names no payment.", banned: true },
      { sentence: "It never names a payment.", banned: true },
      { sentence: "It does not name any payment.", banned: true },
      { sentence: "A 500 carries no paymentId.", banned: true },
      { sentence: "No payment is named.", banned: true },
      // "without" is an intensifier here, not a condition, so it must not excuse the claim.
      { sentence: "It names no payment, without exception.", banned: true },
      { sentence: "When the fault came before any create, it names no payment.", banned: false },
      { sentence: "It names no payment unless the fault followed a create.", banned: false },
      {
        sentence: "An answer that names no payment says nothing about whether one was created.",
        banned: false,
      },
    ];

    it.each(samples)("helper verdict is banned=$banned for $sentence", ({ sentence, banned }) => {
      const expected = banned ? [sentence.replace(/[.!?;:]$/, "")] : [];
      expect(blanketNoPaymentClaims(sentence)).toEqual(expected);
    });

    it("helper keeps the condition scoped to its own unit", () => {
      // A condition in one sentence must not excuse a blanket claim in the next.
      expect(
        blanketNoPaymentClaims("When it faults, it is not an outcome. It names no payment."),
      ).toEqual(["It names no payment"]);
    });

    // A condition in one clause must not excuse a blanket claim in another clause
    // of the same sentence, so ; and : cut units as sentence ends do.
    it.each([
      { text: "When it faults, nothing settles; it names no payment.", unit: "it names no payment" },
      { text: "When it faults, nothing settles: it names no payment.", unit: "it names no payment" },
      { text: "It names no payment; this holds when it faults.", unit: "It names no payment" },
      { text: "It names no payment: this holds when it faults.", unit: "It names no payment" },
    ])("helper cuts a clause at ; and : for $text", ({ text, unit }) => {
      expect(blanketNoPaymentClaims(text)).toEqual([unit]);
    });

    it("/settle 500 description contains no banned unit", () => {
      const description = desc("settle 500");
      expect(typeof description).toBe("string");
      expect((description as string).length).toBeGreaterThan(0);
      expect(blanketNoPaymentClaims(description as string)).toEqual([]);
    });
  });
});
