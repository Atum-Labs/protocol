// The rule a caller-supplied credential context must meet before a signer or
// verifier overlays it on the strict no-network loader. Mirror of the Go
// canonical's credential_contexts.go. The URL is read with plain string rules,
// not a URL parser, so both languages read it the same way;
// conformance/fixtures/credential-context-refusals.json pins the verdicts.

import { fqLoader } from "./canonicalize.js";

// ATUM_SCHEMAS_HOSTS serve Atum's own contexts; URLs under them, or under a
// subdomain, are reserved.
const ATUM_SCHEMAS_HOSTS = ["schemas.atum.xyz", "schemas.atum.network"];

// checkCredentialContexts throws when a supplied context URL or document breaks
// the rule; label prefixes the error. Undefined or empty passes.
export function checkCredentialContexts(contexts: Record<string, unknown> | undefined, label: string): void {
  const problem = credentialContextsProblem(contexts);
  if (problem !== undefined) throw new Error(`${label}: ${problem}`);
}

// credentialContextsProblem is checkCredentialContexts' reason, or undefined
// when every supplied context passes.
export function credentialContextsProblem(contexts: Record<string, unknown> | undefined): string | undefined {
  if (contexts === undefined || contexts === null) return undefined;
  for (const url of Object.keys(contexts)) {
    const why = credentialContextURLProblem(url) ?? credentialContextDocumentProblem(contexts[url]);
    if (why !== undefined) return `credential context refused: ${JSON.stringify(url)} ${why}`;
  }
  return undefined;
}

function credentialContextURLProblem(url: string): string | undefined {
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return "must be printable ASCII with no spaces";
  }
  if (/[\\@#]/.test(url)) return "must not contain a backslash, a user part or a fragment";
  if (!url.startsWith("https://")) return "must be an https URL";
  const rest = url.slice("https://".length);
  const end = rest.search(/[/?]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  if (authority.includes("%")) return "must not percent-encode its host";
  let host: string;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    host = close === -1 ? "" : authority.slice(0, close + 1);
  } else {
    const colon = authority.indexOf(":");
    host = colon === -1 ? authority : authority.slice(0, colon);
  }
  host = host.toLowerCase().replace(/\.+$/, "");
  if (host === "") return "must name a host";
  for (const atum of ATUM_SCHEMAS_HOSTS) {
    if (host === atum || host.endsWith(`.${atum}`)) return "is in Atum's own context namespace";
  }
  if (isBundledContext(url)) return "is a bundled context and can't be replaced";
  return undefined;
}

function credentialContextDocumentProblem(doc: unknown): string | undefined {
  if (doc === null || typeof doc !== "object" || Array.isArray(doc) || !("@context" in doc)) {
    return "must be a parsed context document: an object with an @context member";
  }
  return undefined;
}

// isBundledContext reports whether the shared loader already holds url.
export function isBundledContext(url: string): boolean {
  try {
    fqLoader.load(url);
    return true;
  } catch {
    return false;
  }
}
