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
    ["a null context", { "@context": null }, false],
  ])("%s", (_name, doc, refused) => {
    const check = () => checkCredentialContexts({ [url]: doc }, "test");
    if (refused) expect(check).toThrow(/^test: credential context refused: .* must be a parsed context document/);
    else expect(check).not.toThrow();
  });

  it("undefined and empty pass", () => {
    expect(() => checkCredentialContexts(undefined, "test")).not.toThrow();
    expect(() => checkCredentialContexts({}, "test")).not.toThrow();
  });
});
