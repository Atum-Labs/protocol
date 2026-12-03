// What the Go verifier refuses while decoding a presentation into the envelope schema's Go
// binding, so this verifier refuses the same presentations. A required member must be present
// under its exact name; a value is read under Go's case folding and must have the JSON type the
// binding gives it, where null leaves a string, list, object or time member empty, as in Go.
// Date formats are not checked here; checkVCDateWindow parses dates.

import { foldMemberName } from "@atum-labs/payment-request-sender-auth";

const HOLDER_PATTERN = /^did:pkh:[a-z][a-z0-9]*:[a-zA-Z0-9._:%-]+$/;
const VERSION_PATTERN = /^1\.[0-9]+$/;
const MAX_CREDENTIALS = 16;

type Members = Record<string, unknown>;

const isObject = (v: unknown): v is Members => v !== null && typeof v === "object" && !Array.isArray(v);
const goString = (v: unknown) => v === null || typeof v === "string";
const goStrings = (v: unknown) => v === null || (Array.isArray(v) && v.every(goString));
const goObject = (v: unknown) => v === null || isObject(v);
// Go's time.Time reads a JSON string or null; the string's format is parsed later.
const goTime = goString;

// member finds a value the way Go's decoder fills a field: the exact name first, then a name
// equal under case folding. verifyVP has already refused two names that fold together.
function member(obj: Members, name: string): { present: boolean; value: unknown } {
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

/** Why Go would refuse this credential while decoding it, or undefined. A null credential decodes. */
export function credentialDecodeProblem(vc: unknown): string | undefined {
  if (vc === null) return undefined;
  if (!isObject(vc)) return "is not a JSON object";
  return firstProblem(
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
