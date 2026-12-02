import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  BID_AWARD_ENVELOPE_CONTEXT_URL,
  BID_AWARD_ENVELOPE_TYPE,
} from "./envelope.js";

// v1/ is four levels up from src/: src -> signing -> typescript -> bindings -> v1.
const v1 = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const readJSON = (name: string) =>
  JSON.parse(readFileSync(resolve(v1, name), "utf8"));

describe("BidAwardEnvelope constants", () => {
  it("the context URL is the one the schema requires", () => {
    const schema = readJSON("schema.json");
    const required = schema.properties["@context"].allOf.map(
      (rule: { contains: { const: string } }) => rule.contains.const,
    );
    expect(required).toContain(BID_AWARD_ENVELOPE_CONTEXT_URL);
    expect(schema.$id).toBe(
      BID_AWARD_ENVELOPE_CONTEXT_URL.replace("context.jsonld", "schema.json"),
    );
  });

  it("the type is a term the context maps to an rdf:type", () => {
    const term = readJSON("context.jsonld")["@context"][BID_AWARD_ENVELOPE_TYPE];
    expect(term).toEqual({ "@id": `atum:${BID_AWARD_ENVELOPE_TYPE}`, "@type": "@id" });
  });
});
