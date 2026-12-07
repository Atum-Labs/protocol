// What the Go verifier refuses while decoding a presentation into the envelope schema's Go
// binding, so this verifier refuses the same presentations. A required member must be present
// under its exact name; a value is read under Go's case folding and must have the JSON type the
// binding gives it, where null leaves a string, list, object or time member empty, as in Go.
// A date must be one Go's time.Time reads (parseGoTime).

import { foldMemberName } from "@atum-labs/payment-request-sender-auth";

const HOLDER_PATTERN = /^did:pkh:[a-z][a-z0-9]*:[a-zA-Z0-9._:%-]+$/;
const VERSION_PATTERN = /^1\.[0-9]+$/;
const MAX_CREDENTIALS = 16;

type Members = Record<string, unknown>;

const isObject = (v: unknown): v is Members => v !== null && typeof v === "object" && !Array.isArray(v);
const goString = (v: unknown) => v === null || typeof v === "string";
const goStrings = (v: unknown) => v === null || (Array.isArray(v) && v.every(goString));
const goObject = (v: unknown) => v === null || isObject(v);
const goTime = goString;

// The form Go's time.Time reads from JSON (time.Parse with the RFC 3339 layout): a one- or two-digit
// hour, a period or comma before the fraction, and a zone offset of up to 24 hours and 60 minutes.
const GO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{1,2}):(\d{2}):(\d{2})(?:[.,](\d+))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** An instant to the millisecond, and whether the date names a later point within that millisecond. */
export interface GoTime {
  ms: number;
  withinMs: boolean;
}

/** Reads a date as Go's time.Time does from JSON, or undefined where Go refuses it. */
export function parseGoTime(s: string): GoTime | undefined {
  const m = GO_TIME.exec(s);
  if (m === null) return undefined;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  if (m[8] !== undefined && (Number(m[9]) > 24 || Number(m[10]) > 60)) return undefined;
  // Go keeps nine fraction digits and drops the rest.
  const fraction = (m[7] ?? "").slice(0, 9).padEnd(9, "0");
  const t = new Date(0);
  t.setUTCFullYear(year, month - 1, day);
  t.setUTCHours(hour, minute, second, Number(fraction.slice(0, 3)));
  const offsetMinutes = m[8] === undefined ? 0 : (m[8] === "-" ? -1 : 1) * (Number(m[9]) * 60 + Number(m[10]));
  return { ms: t.getTime() - offsetMinutes * 60_000, withinMs: /[1-9]/.test(fraction.slice(3)) };
}

// member finds a value the way Go's decoder fills a field: the exact name first, then a name
// equal under case folding. verifyVP has already refused two names that fold together.
export function member(obj: Members, name: string): { present: boolean; value: unknown } {
  if (Object.prototype.hasOwnProperty.call(obj, name)) return { present: true, value: obj[name] };
  const folded = foldMemberName(name);
  for (const key of Object.keys(obj)) {
    if (foldMemberName(key) === folded) return { present: true, value: obj[key] };
  }
  return { present: false, value: undefined };
}

function firstProblem(
  obj: Members,
  required: readonly string[],
  typed: Record<string, (v: unknown) => boolean>
): string | undefined {
  for (const name of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, name)) return `${name} is required`;
  }
  for (const [name, accepts] of Object.entries(typed)) {
    const { present, value } = member(obj, name);
    if (present && !accepts(value)) return `${name} has the wrong JSON type`;
  }
  return undefined;
}

function firstDateProblem(obj: Members, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = member(obj, name).value;
    if (typeof value === "string" && parseGoTime(value) === undefined) return `${name} is not an RFC 3339 date-time`;
  }
  return undefined;
}

/** Why Go would refuse this credential while decoding it, or undefined. A null credential decodes. */
export function credentialDecodeProblem(vc: unknown): string | undefined {
  if (vc === null) return undefined;
  if (!isObject(vc)) return "is not a JSON object";
  const problem = firstProblem(
    vc,
    ["@context", "credentialSubject", "id", "issuanceDate", "issuer", "proof", "type"],
    {
      "@context": goStrings,
      credentialStatus: goObject,
      credentialSubject: goObject,
      expirationDate: goTime,
      id: goString,
      issuanceDate: goTime,
      proof: goObject,
      type: goStrings,
    }
  );
  return problem ?? firstDateProblem(vc, ["issuanceDate", "expirationDate"]);
}

function proofDecodeProblem(proof: unknown): string | undefined {
  if (!isObject(proof)) return "is not a JSON object";
  const problem = firstProblem(
    proof,
    ["challenge", "created", "domain", "proofPurpose", "type", "verificationMethod"],
    {
      challenge: goString,
      created: goTime,
      domain: goString,
      jws: goString,
      proofPurpose: goString,
      proofValue: goString,
      type: goString,
      verificationMethod: goString,
    }
  );
  if (problem !== undefined) return problem;
  const dateProblem = firstDateProblem(proof, ["created"]);
  if (dateProblem !== undefined) return dateProblem;
  for (const name of ["challenge", "domain"]) {
    if (!member(proof, name).value) return `${name} is empty`;
  }
  return undefined;
}

/** Why Go would refuse this presentation while decoding it, or undefined. */
export function envelopeDecodeProblem(doc: unknown): string | undefined {
  if (!isObject(doc)) return "the envelope is not a JSON object";
  const problem = firstProblem(doc, ["@context", "holder", "proof", "type", "verifiableCredential"], {
    holder: goString,
    type: goStrings,
    version: goString,
  });
  if (problem !== undefined) return problem;

  const holder = member(doc, "holder").value;
  if (!HOLDER_PATTERN.test((holder as string | null) ?? "")) return "holder is not a did:pkh identifier";
  const version = member(doc, "version").value;
  if (typeof version === "string" && !VERSION_PATTERN.test(version)) return "version is not 1.<minor>";

  const proofProblem = proofDecodeProblem(member(doc, "proof").value);
  if (proofProblem !== undefined) return `proof ${proofProblem}`;

  const vcs = member(doc, "verifiableCredential").value;
  if (vcs === null) return undefined;
  if (!Array.isArray(vcs)) return "verifiableCredential has the wrong JSON type";
  if (vcs.length < 1) return "verifiableCredential is empty";
  if (vcs.length > MAX_CREDENTIALS) return `verifiableCredential holds more than ${MAX_CREDENTIALS} credentials`;
  for (let i = 0; i < vcs.length; i++) {
    const vcProblem = credentialDecodeProblem(vcs[i]);
    if (vcProblem !== undefined) return `verifiableCredential[${i}] ${vcProblem}`;
  }
  return undefined;
}
