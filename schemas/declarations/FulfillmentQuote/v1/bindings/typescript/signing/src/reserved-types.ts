// Reserved credential types are matched on what a credential's types MEAN,
// not on how they are spelled. Mirror of the Go canonical's
// reservedTypeMatcher (reserved_types.go); both verifiers must classify
// every credential the same way.
//
// JSON-LD gives one type many spellings: the known-to-atum context maps
// `KnownToAtumVerifiableCredential` to `kta:KnownToAtumVerifiableCredential`,
// so the full IRI, the compact `kta:` form, a context term aliasing that IRI
// and a context term aliasing `@type` itself all give a credential the same
// type to every JSON-LD reader. Every spelling of a reserved type is matched.
//
// The matcher reads the whole credential, expanded with JSON-LD exactly as it
// sits in the presentation (the presentation's @context, then the
// credential's own, with the per-call loader), and classifies it on the types
// expansion gives it, wherever they were written. A credential is RESERVED,
// and so walks every per-VC check, when any of these holds:
//
//   - it isn't a credential Go decodes (see goDecodes);
//   - its `type` is empty;
//   - one of its `type` strings is a reserved name, or ends in one after its
//     last '#', '/' or ':' (the lexical net);
//   - the credential can't be expanded, or expansion doesn't give back the
//     one credential node it must;
//   - the expanded credential has a different number of types than its
//     `type` member declares, so a member other than `type` adds a type;
//   - any node in it carries a type that is an IRI a reserved name stands
//     for, under Atum's bundled credential contexts or under a context the
//     caller supplies: the credential itself, or any node nested in it, its
//     subject and an issuer object included. JSON-LD merges every node that
//     shares an @id, so a nested node naming the credential's own id gives
//     the credential its types;
//   - any type in it isn't an absolute IRI: an undefined short name on the
//     credential itself, or on a node nested in it (its subject, its status,
//     its proof, anything else). jsonld.js and json-gold canonicalize such a
//     type differently.
//
// Everything else is passed through. Contexts are named by URL only: the
// canonicalization admission check refuses a presentation whose @context, or
// any credential's, is an inline object, before the matcher runs. Expansion
// never fetches a context.

import jsonld from "jsonld";
import type { JsonLdDocument } from "jsonld";

import {
  W3C_VC_V1_CONTEXT_URL,
  KNOWN_TO_ATUM_V1_CONTEXT_URL,
  KNOWN_TO_ATUM_V2_CONTEXT_URL,
  KYC_V1_CONTEXT_URL,
  SENDER_COMPLIANCE_V1_CONTEXT_URL,
} from "@atum-labs/ld-data-integrity";

import { fqLoader } from "./canonicalize.js";

type JsonldLoader = ReturnType<typeof fqLoader.toJsonldLoader>;

// The contexts a reserved name is expanded under to find the IRIs it stands
// for. Only the bundled loader is used, so a caller-supplied context can
// never change what a reserved name means. Mirror of Go reservedTypeContexts.
const RESERVED_TYPE_CONTEXTS: string[][] = [
  [W3C_VC_V1_CONTEXT_URL],
  [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V1_CONTEXT_URL],
  [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V2_CONTEXT_URL],
  [W3C_VC_V1_CONTEXT_URL, KYC_V1_CONTEXT_URL],
  [W3C_VC_V1_CONTEXT_URL, SENDER_COMPLIANCE_V1_CONTEXT_URL],
];

// An IRI with a scheme. A blank node identifier ("_:") is not one: a scheme
// starts with a letter.
const ABSOLUTE_IRI = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export function isAbsoluteIRI(s: string): boolean {
  return ABSOLUTE_IRI.test(s);
}

// typeLocalName is what follows a type's last '#', '/' or ':'.
export function typeLocalName(s: string): string {
  const i = Math.max(s.lastIndexOf("#"), s.lastIndexOf("/"), s.lastIndexOf(":"));
  return i >= 0 ? s.slice(i + 1) : s;
}

export async function expandForTypes(doc: Record<string, unknown>, loader: JsonldLoader): Promise<unknown[]> {
  // base: null keeps a relative type relative, as json-gold's empty base
  // does in Go, so an undefined short name is unresolved on both sides.
  return (await jsonld.expand(doc as JsonLdDocument, {
    documentLoader: loader,
    base: null,
    processingMode: "json-ld-1.1",
  } as unknown as Parameters<typeof jsonld.expand>[1])) as unknown[];
}

function expandedTypeStrings(node: Record<string, unknown>): string[] | null {
  if (!("@type" in node)) return [];
  const raw = node["@type"];
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string") return null;
    out.push(v);
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// nestedCredentialNode digs the one credential node out of the expanded
// probe. Mirror of the Go canonical's nestedCredentialNode.
function nestedCredentialNode(out: unknown[]): Record<string, unknown> | null {
  if (out.length !== 1 || !isPlainObject(out[0])) return null;
  const top = out[0];
  const keys = Object.keys(top).filter((k) => !k.startsWith("@"));
  if (keys.length !== 1) return null;
  const values = top[keys[0]];
  if (!Array.isArray(values) || values.length !== 1 || !isPlainObject(values[0])) return null;
  let elem: Record<string, unknown> = values[0];
  if ("@graph" in elem) {
    const nodes = elem["@graph"];
    if (!Array.isArray(nodes) || nodes.length !== 1 || !isPlainObject(nodes[0])) return null;
    elem = nodes[0];
  }
  return elem;
}

// typesAllowPassThrough reports whether every node object in v, at any depth
// and v itself included, carries only absolute-IRI types, none of them in
// reserved. A value object (a literal, with @value) is skipped: its datatype
// can only come from a term definition, which JSON-LD requires to name an
// absolute IRI or @json. Mirror of the Go canonical's typesAllowPassThrough.
export function typesAllowPassThrough(v: unknown, reserved: ReadonlySet<string>): boolean {
  if (Array.isArray(v)) return v.every((e) => typesAllowPassThrough(e, reserved));
  if (!isPlainObject(v)) return true;
  if ("@value" in v) return true;
  for (const [k, e] of Object.entries(v)) {
    if (k === "@type") {
      const types = expandedTypeStrings({ "@type": e });
      if (!types || !types.every((t) => isAbsoluteIRI(t) && !reserved.has(t))) return false;
      continue;
    }
    if (!typesAllowPassThrough(e, reserved)) return false;
  }
  return true;
}

// nameIRIs returns the absolute IRIs a type name expands to under ctx, with
// loader; nothing when expansion fails. Mirror of the Go canonical's
// nameIRIs.
async function nameIRIs(name: string, ctx: string[], loader: JsonldLoader): Promise<string[]> {
  let out: unknown[];
  try {
    out = await expandForTypes({ "@context": ctx, "@type": [name] }, loader);
  } catch {
    return [];
  }
  if (out.length !== 1 || !isPlainObject(out[0])) return [];
  return (expandedTypeStrings(out[0]) ?? []).filter(isAbsoluteIRI);
}

const reservedTypeIRICache = new Map<string, string[]>();

// reservedTypeIRIs returns the absolute IRIs a reserved name expands to
// under RESERVED_TYPE_CONTEXTS, plus the name itself when it already is one.
async function reservedTypeIRIs(name: string): Promise<string[]> {
  const cached = reservedTypeIRICache.get(name);
  if (cached) return cached;
  const iris: string[] = [];
  const add = (iri: string) => {
    if (isAbsoluteIRI(iri) && !iris.includes(iri)) iris.push(iri);
  };
  add(name);
  const loader = fqLoader.toJsonldLoader();
  for (const ctx of RESERVED_TYPE_CONTEXTS) {
    (await nameIRIs(name, ctx, loader)).forEach(add);
  }
  reservedTypeIRICache.set(name, iris);
  return iris;
}

// RFC_3339 is the date-time form Go's time.Time decodes: uppercase T and Z,
// an optional fraction of a second after a period or a comma, and a numeric
// offset otherwise.
const RFC_3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:[.,]\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

// isGoTime reports whether Go's time.Time decodes v: an RFC 3339 date-time
// string with its date a real one, the hour up to 23, minutes and seconds up
// to 59, and an offset of at most 24 hours and 60 minutes, the ranges Go's
// decoder admits.
function isGoTime(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const m = RFC_3339.exec(v);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  const offsetOK = m[7] === undefined || (Number(m[7]) <= 24 && Number(m[8]) <= 60);
  return (
    month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth && hour <= 23 && minute <= 59 && second <= 59 && offsetOK
  );
}

const isStringArray = (v: unknown): boolean => Array.isArray(v) && v.every((e) => typeof e === "string");
const nullOr = (v: unknown, ok: (v: unknown) => boolean): boolean => v === null || ok(v);

// GO_REQUIRED_MEMBERS are the members Go's VerifiableCredential binding
// refuses a credential without.
const GO_REQUIRED_MEMBERS = ["@context", "credentialSubject", "id", "issuanceDate", "issuer", "proof", "type"];

// goDecodes reports whether Go's VerifyVP decodes vc as a credential: it
// carries every member Go requires, each of a type Go decodes it into, and
// the optional expirationDate and credentialStatus are of theirs when
// present. Go accepts null for any of them; `type` is checked on its own by
// the caller, since only a list of types can pass through. Go refuses the whole presentation
// over a credential it can't decode, so such a credential is never passed
// through here. Mirror of the generated Go VerifiableCredential binding.
function goDecodes(vc: Record<string, unknown>): boolean {
  if (!GO_REQUIRED_MEMBERS.every((k) => k in vc)) return false;
  return (
    nullOr(vc["@context"], isStringArray) &&
    nullOr(vc.credentialSubject, isPlainObject) &&
    nullOr(vc.id, (v) => typeof v === "string") &&
    nullOr(vc.issuanceDate, isGoTime) &&
    nullOr(vc.proof, isPlainObject) &&
    (!("expirationDate" in vc) || nullOr(vc.expirationDate, isGoTime)) &&
    (!("credentialStatus" in vc) || nullOr(vc.credentialStatus, isPlainObject))
  );
}

export interface ReservedTypeMatcher {
  reserved(vc: unknown): Promise<boolean>;
}

// newReservedTypeMatcher returns null when there is no reserved set, which
// checks every credential. presentationContext is the presentation's
// @context (undefined when it has none). suppliedContexts are the URLs of the
// caller's extraCredentialContexts: each reserved name is expanded under each
// of them too, so a reserved name only a supplied context defines is matched
// by its IRI as well.
export async function newReservedTypeMatcher(
  reservedNames: string[],
  presentationContext: unknown,
  loader: JsonldLoader,
  suppliedContexts: string[] = []
): Promise<ReservedTypeMatcher | null> {
  if (reservedNames.length === 0) return null;
  const names = new Set(reservedNames);
  const iris = new Set<string>();
  for (const name of reservedNames) {
    for (const iri of await reservedTypeIRIs(name)) iris.add(iri);
    for (const url of suppliedContexts) {
      for (const iri of await nameIRIs(name, [W3C_VC_V1_CONTEXT_URL, url], loader)) iris.add(iri);
    }
  }
  const lexical = (t: string) => names.has(t) || names.has(typeLocalName(t));

  return {
    async reserved(vc: unknown): Promise<boolean> {
      // Only a credential Go decodes can pass through: a plain object whose
      // `type` is an array of strings and whose other members are what Go's
      // binding requires (see goDecodes). Go refuses the whole presentation
      // over any other, so here it walks every check instead.
      if (!isPlainObject(vc) || !goDecodes(vc)) return true;
      const types = vc.type;
      if (!Array.isArray(types) || !types.every((t) => typeof t === "string")) return true;
      const declared = types as string[];
      if (declared.length === 0) return true;
      if (declared.some(lexical)) return true;

      const doc: Record<string, unknown> = { verifiableCredential: [vc] };
      if (presentationContext !== undefined) doc["@context"] = presentationContext;
      let out: unknown[];
      try {
        out = await expandForTypes(doc, loader);
      } catch {
        return true;
      }
      const node = nestedCredentialNode(out);
      if (!node) return true;
      const expanded = expandedTypeStrings(node);
      if (!expanded || expanded.length !== declared.length) return true;
      return !typesAllowPassThrough(node, iris);
    },
  };
}
