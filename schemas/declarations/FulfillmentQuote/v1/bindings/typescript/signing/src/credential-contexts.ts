// The rule a caller-supplied credential context must meet before a signer or
// verifier overlays it on the strict no-network loader. Mirror of the Go
// canonical's credential_contexts.go, whose CheckCredentialContexts states it.
// The URL is read with plain string rules, not a URL parser, so both languages
// read it the same way; conformance/fixtures/credential-context-refusals.json
// and credential-context-document-refusals.json pin the verdicts.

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
  host = trimTrailingDots(host.toLowerCase());
  if (host === "") return "must name a host";
  for (const atum of ATUM_SCHEMAS_HOSTS) {
    if (host === atum || host.endsWith(`.${atum}`)) return "is in Atum's own context namespace";
  }
  if (isBundledContext(url)) return "is a bundled context and can't be replaced";
  return undefined;
}

// A loop, not /\.+$/, which backtracks quadratically on a long run of dots.
function trimTrailingDots(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === ".") end--;
  return s.slice(0, end);
}

function credentialContextDocumentProblem(doc: unknown): string | undefined {
  if (!isObject(doc) || !Object.prototype.hasOwnProperty.call(doc, "@context")) {
    return "must be a parsed context document: an object with an @context member";
  }
  return contextValueProblem(doc["@context"]);
}

type Members = Record<string, unknown>;

const isObject = (v: unknown): v is Members => v !== null && typeof v === "object" && !Array.isArray(v);
const sortedKeys = (obj: Members) => Object.keys(obj).sort();

// RESERVED_IRI_PREFIXES are the namespaces of the terms the verifiers read by
// name. Compared in ASCII lower case, so a spelling that would not even be the same
// IRI is refused too.
const RESERVED_IRI_PREFIXES = [
  "https://www.w3.org/2018/credentials",
  "https://www.w3.org/ns/credentials",
  "https://w3id.org/security",
  "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
];

function contextValueProblem(ctx: unknown): string | undefined {
  const entries = Array.isArray(ctx) ? ctx : [ctx];
  for (const entry of entries) {
    if (typeof entry === "string") continue;
    if (!isObject(entry)) return "must have an @context that is an object, a URL or a list of them";
    const why = contextObjectProblem(entry);
    if (why !== undefined) return why;
  }
  return undefined;
}

function contextObjectProblem(ctx: Members): string | undefined {
  for (const key of sortedKeys(ctx)) {
    if (key.startsWith("@")) {
      // @propagate is refused, whatever its value: a context that stops
      // propagating changes which contexts a credential's subject and proof
      // are read under, and jsonld.js and json-gold disagree on what it drops.
      if (!["@version", "@protected", "@language", "@direction"].includes(key)) {
        return `must not set ${key}`;
      }
      continue;
    }
    if (key === "" || key.includes(":")) {
      return `must not define the term ${JSON.stringify(key)}: a term name is not empty and has no colon`;
    }
    const why = termProblem(key, ctx[key], ctx);
    if (why !== undefined) return why;
  }
  return undefined;
}

function termProblem(term: string, def: unknown, terms: Members): string | undefined {
  if (typeof def === "string") return termIRIProblem(term, def, terms, true);
  if (!isObject(def)) return `must map the term ${JSON.stringify(term)} to an IRI or a term definition`;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(def, k);
  if (!has("@id") && !has("@reverse")) {
    return `must map the term ${JSON.stringify(term)} to an IRI with @id or @reverse`;
  }
  for (const key of sortedKeys(def)) {
    const why = termDefinitionMemberProblem(term, key, def[key], terms);
    if (why !== undefined) return why;
  }
  return undefined;
}

function termDefinitionMemberProblem(
  term: string,
  key: string,
  value: unknown,
  terms: Members
): string | undefined {
  const name = JSON.stringify(term);
  switch (key) {
    case "@id":
    case "@reverse":
      if (typeof value !== "string") return `must give the term ${name} a string ${key}`;
      return termIRIProblem(term, value, terms, key === "@id");
    case "@type":
      if (typeof value !== "string" || (value.startsWith("@") && value !== "@id")) {
        return `must give the term ${name} an @type that is an IRI or @id`;
      }
      return undefined;
    case "@container":
      for (const c of Array.isArray(value) ? value : [value]) {
        if (c !== "@set" && c !== "@list" && c !== "@language") {
          return `must give the term ${name} an @container of @set, @list or @language`;
        }
      }
      return undefined;
    case "@context":
      return contextValueProblem(value);
    case "@protected":
    case "@prefix":
      return typeof value === "boolean" ? undefined : `must give the term ${name} a boolean ${key}`;
    case "@language":
    case "@direction":
      return typeof value === "string" || value === null ? undefined : `must give the term ${name} a string ${key}`;
    default:
      return `must not set ${key} on the term ${name}`;
  }
}

function termIRIProblem(term: string, value: string, terms: Members, keywordAlias: boolean): string | undefined {
  const name = JSON.stringify(term);
  if (value.startsWith("@")) {
    if (keywordAlias && (value === "@id" || value === "@type")) return undefined;
    return `must not alias the term ${name} to ${value}: a term may alias only @id or @type`;
  }
  const iri = expandContextIRI(value, terms, 0);
  if (iri === undefined) {
    return `must map the term ${name} to an absolute IRI or a compact IRI whose prefix is a prefix term of the same context object`;
  }
  if (reservedIRI(iri)) return `must not map the term ${name} into a W3C, security, RDF or Atum namespace`;
  return undefined;
}

// expandContextIRI expands an IRI the way the context object's own terms
// define it: in full when the part after the first colon starts with //, else
// as a compact IRI whose prefix is a prefix term of the same object. A processor
// resolves any other prefix against whatever context is active when the term
// is used, which may be a later one, and reads a term without the JSON-LD 1.1
// prefix flag as an IRI scheme, so a term reference, a blank node, or any
// other prefix is not expanded.
function expandContextIRI(value: string, terms: Members, depth: number): string | undefined {
  const colon = value.indexOf(":");
  if (colon === -1 || depth > 8) return undefined;
  const prefix = value.slice(0, colon);
  const suffix = value.slice(colon + 1);
  if (prefix === "" || prefix === "_") return undefined;
  if (suffix.startsWith("//")) return value;
  if (!Object.prototype.hasOwnProperty.call(terms, prefix)) return undefined;
  const def = terms[prefix];
  const base = isObject(def) ? def["@id"] : def;
  if (typeof base !== "string" || base === "" || base.startsWith("@")) return undefined;
  const expanded = expandContextIRI(base, terms, depth + 1);
  if (expanded === undefined) return undefined;
  const flagged = isObject(def) ? def["@prefix"] === true : ":/?#[]@".includes(expanded.slice(-1));
  return flagged ? expanded + suffix : undefined;
}

function reservedIRI(iri: string): boolean {
  const lower = iri.replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (RESERVED_IRI_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  for (const scheme of ["https://", "http://"]) {
    if (!lower.startsWith(scheme)) continue;
    const rest = lower.slice(scheme.length);
    const end = rest.search(/[/?#]/);
    let host = end === -1 ? rest : rest.slice(0, end);
    const colon = host.indexOf(":");
    if (colon !== -1) host = host.slice(0, colon);
    host = trimTrailingDots(host);
    if (ATUM_SCHEMAS_HOSTS.some((atum) => host === atum || host.endsWith(`.${atum}`))) return true;
  }
  return false;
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
