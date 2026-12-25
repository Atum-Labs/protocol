import { describe, it, expect } from "vitest";

import { checkCredentialMembersSigned } from "./credential-members.js";

// Mirror of credential_members_test.go's unit tests; the verdicts are pinned by the shared table
// in conformance.test.ts.
describe("checkCredentialMembersSigned", () => {
  const url = "https://partner.example/credentials/v1";
  const contexts = () => ({ [url]: { "@context": { pt: `${url}#`, riskScore: "pt:riskScore" } } });

  it("passes without supplied contexts", async () => {
    const vc = { "@context": ["https://www.w3.org/2018/credentials/v1", url], note: null };
    await expect(checkCredentialMembersSigned(vc, undefined, "test")).resolves.toBeUndefined();
  });

  it.each([[[]], ["vc"], [null], [7]])("refuses %j, which is not an object", async (vc) => {
    await expect(checkCredentialMembersSigned(vc, contexts(), "test")).rejects.toThrow(
      "test: the credential is not a JSON object",
    );
  });

  it("leaves the caller's contexts unfrozen", async () => {
    const supplied = contexts();
    const vc = { "@context": ["https://www.w3.org/2018/credentials/v1", url], credentialSubject: { riskScore: "low" } };
    await checkCredentialMembersSigned(vc, supplied, "test");
    expect(Object.isFrozen(supplied[url])).toBe(false);
  });
});
