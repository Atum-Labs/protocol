import { ED25519_2020_CONTEXT_URL, SECP256K1_RECOVERY_CONTEXT_URL } from "./canonicalize.js";

// rejectCallerSuppliedVC throws when a caller passes a non-empty
// verifiableCredential to the base signer. The base signer covers quote
// terms only, so a VC here would never be signed. Failing loud stops it
// from being silently discarded. An absent or empty verifiableCredential
// is accepted, matching the empty slot the wire form reserves. Callers
// carrying credentials must use the VP signer.
export function rejectCallerSuppliedVC(quote: {
  verifiableCredential?: unknown;
}): void {
  const vc = quote.verifiableCredential;
  if (vc === undefined || vc === null) return;
  if (Array.isArray(vc) && vc.length === 0) return;
  throw new Error(
    "base signer does not carry verifiableCredential, use the VP signer for credentials"
  );
}

// The suite context that defines each proof type these signers produce. A
// credential's proof is read under the presentation's contexts, and each
// presentation names one suite, so a proof of the other suite is defined only
// when it names its own suite's context in its own @context, as every
// credential signed with these libraries does.
const PROOF_SUITE_CONTEXTS: Record<string, string> = {
  EcdsaSecp256k1RecoverySignature2020: SECP256K1_RECOVERY_CONTEXT_URL,
  Ed25519Signature2020: ED25519_2020_CONTEXT_URL,
};

function namesContext(context: unknown, url: string): boolean {
  if (typeof context === "string") return context === url;
  return Array.isArray(context) && context.includes(url);
}

// assertCredentialProofsDefined throws when a credential's proof is of the
// other suite than the presentation and does not name that suite's context in
// its own @context: its type would be a term no context of the presentation
// defines, so the holder's signature would not cover it the same way in every
// implementation. A proof of the presentation's own suite, or of a type
// neither suite defines, is left to the existing checks.
export function assertCredentialProofsDefined(
  verifiableCredentials: readonly unknown[],
  presentationSuiteContext: string,
): void {
  verifiableCredentials.forEach((vc, i) => {
    if (typeof vc !== "object" || vc === null) return;
    const raw = (vc as { proof?: unknown }).proof;
    const proofs = Array.isArray(raw) ? raw : [raw];
    for (const proof of proofs) {
      if (typeof proof !== "object" || proof === null) continue;
      const type = (proof as { type?: unknown }).type;
      const suite = typeof type === "string" ? PROOF_SUITE_CONTEXTS[type] : undefined;
      if (suite === undefined || suite === presentationSuiteContext) continue;
      if (namesContext((proof as { "@context"?: unknown })["@context"], suite)) continue;
      throw new Error(
        `verifiableCredential[${i}]: its ${type} proof must name ${suite} in its own @context, ` +
          `since this presentation is signed under ${presentationSuiteContext}`,
      );
    }
  });
}
