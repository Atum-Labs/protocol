import { describe, it, expect } from "vitest";

import { checkCredentialContexts } from "./credential-contexts.js";

// Mirror of credential_contexts_test.go's TestCheckCredentialContexts_Documents:
// a supplied context must be the parsed document, an object with an @context
// member. The URL rules are pinned by the shared table in conformance.test.ts.
describe("checkCredentialContexts: context documents", () => {
  const url = "https://partner.example/credentials/v1";
  it.each([
    ["a parsed context document", { "@context": { pt: `${url}#` } }, false],
    ["an empty context", { "@context": {} }, false],
    ["no @context member", {}, true],
    ["an array", [], true],
    ["the URL instead of the document", url, true],
    ["null", null, true],
  ])("%s", (_name, doc, refused) => {
    const check = () => checkCredentialContexts({ [url]: doc }, "test");
    if (refused) expect(check).toThrow(/^test: credential context refused: .* must be a parsed context document/);
    else expect(check).not.toThrow();
  });

  it("reads a host with a long run of dots quickly", () => {
    const host = `a${".".repeat(200_000)}b`;
    const contexts = { [`https://${host}/v1`]: { "@context": { note: `https://${host}/vocab#note` } } };
    const started = Date.now();
    expect(() => checkCredentialContexts(contexts, "test")).not.toThrow();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("undefined and empty pass", () => {
    expect(() => checkCredentialContexts(undefined, "test")).not.toThrow();
    expect(() => checkCredentialContexts({}, "test")).not.toThrow();
  });
});

// Mirror of credential_contexts_test.go's TestCheckCredentialContexts_RefusesPropagate:
// a supplied context that sets @propagate is refused, false or true, at its top
// level or in a scoped context. With @propagate false, jsonld.js and json-gold read
// a credential's proof and subject under different contexts.
describe("checkCredentialContexts: @propagate", () => {
  const url = "https://partner.example/credentials/v1";
  it.each([
    ["@propagate false", { "@propagate": false, pt: `${url}#`, riskScore: "pt:riskScore" }],
    ["@propagate true", { "@propagate": true, pt: `${url}#`, riskScore: "pt:riskScore" }],
    [
      "@propagate false in a scoped context",
      { Card: { "@id": `${url}#Card`, "@context": { "@propagate": false, last4: `${url}#last4` } } },
    ],
  ])("refuses %s", (_name, context) => {
    expect(() => checkCredentialContexts({ [url]: { "@context": context } }, "test")).toThrow(
      new Error(`test: credential context refused: "${url}" must not set @propagate`),
    );
  });
});
