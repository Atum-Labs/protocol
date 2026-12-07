// A credential member that canonicalization drops is covered by no signature.
// Mirror of the Go canonical's credential_members.go; the shared table
// conformance/fixtures/credential-member-refusals.json pins the verdicts.

import { fqLoader } from "./canonicalize.js";
import { expandForTypes, isAbsoluteIRI } from "./reserved-types.js";

// The reasons, in the order they are checked. The Go twin uses the same texts.
const EMPTY_VALUE = "a member is null or an empty list";
const UNDEFINED_MEMBER = "a member no context defines";
const RELATIVE_IRI = "an id or type that is not an absolute IRI";

// Under an Atum schemas host, which no supplied context may map a term into,
// so only the default vocabulary below produces it.
const UNDEFINED_VOCAB = "https://schemas.atum.xyz/ns/undefined#";

type Members = Record<string, unknown>;

const isObject = (v: unknown): v is Members => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Throws when a credential whose `@context` names one of `contexts` (caller-supplied, URL →
 * document) has a member that canonicalization would drop, so that a signature over the
 * credential does not cover it: a member no context defines or named like a keyword other than
 * `@context`, a null or an empty list, or an id or type that is not an absolute IRI. The
 * credential's `proof` member is not read. A credential that names no supplied context passes.
 * `label` prefixes the error.
 */
export async function checkCredentialMembersSigned(
  vc: unknown,
  contexts: Record<string, unknown> | undefined,
  label: string,
): Promise<void> {
  if (!isObject(vc)) throw new Error(`${label}: the credential is not a JSON object`);
  if (!contexts || !namesSuppliedContext(vc["@context"], contexts)) return;
  const doc: Members = {};
  for (const [k, v] of Object.entries(vc)) if (k !== "proof") doc[k] = v;
  const { empty, keyword } = scanMembers(doc);
  if (empty) throw memberUnsigned(label, EMPTY_VALUE);
  if (keyword) throw memberUnsigned(label, UNDEFINED_MEMBER);
  // A default vocabulary listed before the credential's own contexts gives a
  // member no context defines an IRI under UNDEFINED_VOCAB instead of dropping
  // it, while a context that sets its own vocabulary still takes precedence.
  const own = vc["@context"];
  doc["@context"] = [{ "@vocab": UNDEFINED_VOCAB }, ...(Array.isArray(own) ? own : [own])];
  // The loader deep-freezes what it overlays; the caller's documents stay theirs.
  const loader = fqLoader
    .withExtraContexts(structuredClone(contexts) as Parameters<typeof fqLoader.withExtraContexts>[0])
    .toJsonldLoader();
  let expanded: unknown[];
  try {
    expanded = await expandForTypes(doc, loader);
  } catch (e) {
    throw new Error(`${label}: the credential cannot be expanded: ${(e as Error).message}`, { cause: e });
  }
  if (usesUndefinedVocab(expanded)) throw memberUnsigned(label, UNDEFINED_MEMBER);
  if (hasRelativeIRI(expanded)) throw memberUnsigned(label, RELATIVE_IRI);
}

function memberUnsigned(label: string, problem: string): Error {
  return new Error(`${label}: credential member not signed: ${problem}, which no signature covers`);
}

function namesSuppliedContext(ctx: unknown, contexts: Record<string, unknown>): boolean {
  const urls = typeof ctx === "string" ? [ctx] : Array.isArray(ctx) ? ctx : [];
  return urls.some((u) => typeof u === "string" && Object.prototype.hasOwnProperty.call(contexts, u));
}

// scanMembers reports a null or an empty list anywhere outside an @context
// member, which JSON-LD expansion drops without a trace, and a member named
// like a keyword other than @context, which expansion drops or reads as
// structure.
function scanMembers(v: unknown): { empty: boolean; keyword: boolean } {
  let empty = false;
  let keyword = false;
  if (v === null) return { empty: true, keyword: false };
  if (Array.isArray(v)) {
    if (v.length === 0) empty = true;
    for (const e of v) {
      const r = scanMembers(e);
      empty ||= r.empty;
      keyword ||= r.keyword;
    }
  } else if (isObject(v)) {
    for (const [k, child] of Object.entries(v)) {
      if (k === "@context") continue;
      if (k.startsWith("@")) keyword = true;
      const r = scanMembers(child);
      empty ||= r.empty;
      keyword ||= r.keyword;
    }
  }
  return { empty, keyword };
}

function stringList(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.filter((e): e is string => typeof e === "string");
  return [];
}

// usesUndefinedVocab reports a property or a type under UNDEFINED_VOCAB.
function usesUndefinedVocab(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(usesUndefinedVocab);
  if (!isObject(v)) return false;
  return Object.entries(v).some(
    ([k, child]) =>
      k.startsWith(UNDEFINED_VOCAB) ||
      (k === "@type" && stringList(child).some((s) => s.startsWith(UNDEFINED_VOCAB))) ||
      usesUndefinedVocab(child),
  );
}

// hasRelativeIRI reports an @id or @type in expanded JSON-LD that is not an
// absolute IRI. Expansion keeps it; canonicalization drops the statement.
function hasRelativeIRI(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasRelativeIRI);
  if (!isObject(v)) return false;
  return Object.entries(v).some(([k, child]) =>
    k === "@id" || k === "@type" ? !allAbsoluteIRIs(child) : hasRelativeIRI(child),
  );
}

function allAbsoluteIRIs(v: unknown): boolean {
  if (typeof v === "string") return isAbsoluteIRI(v);
  if (Array.isArray(v)) return v.every((e) => typeof e === "string" && isAbsoluteIRI(e));
  return false;
}
