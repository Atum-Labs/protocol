// The EthereumEip712Signature2021 proof as Atum profiles it. Mirror of the Go lib's eip712 package.
//
// The suite is the W3C CCG draft "Ethereum EIP712 Signature 2021", pinned at commit
// 35c7c6574ce5f75f469f2c5f212f16121fcad530 of github.com/w3c-ccg/ethereum-eip712-signature-2021-spec.
// The proof signs the JSON document itself as EIP-712 typed data, so a wallet or a policy engine
// reads the document's real fields instead of an opaque digest. The normative profile is
// schemas/declarations/common/ld-data-integrity/eip712-signature-2021.md.
//
//   - The signed message is the document with `proof` set to the proof options: the proof minus
//     `proofValue` and minus `eip712`.
//   - The digest is keccak256(0x1901 || domainSeparator || hashStruct(primaryType, message)), what
//     eth_signTypedData_v4 signs, computed with ethers' TypedDataEncoder.
//   - `proof.eip712` carries `{domain, types, primaryType}`. `types` is an embedded object, never a
//     URI, and never names EIP712Domain.
//   - A verifier never trusts the embedded types: EIP-712 encodes only the fields the types name,
//     so a narrowed type set leaves the fields it drops unsigned while the signature still
//     verifies. verifyEip712Proof rebuilds the types from the document, refuses any difference, and
//     hashes with the rebuilt set.

import { getBytes, hexlify, TypedDataEncoder, type TypedDataField } from "ethers";

import { EIP712_SIGNATURE_2021_V1_CTX_URL } from "./documentLoader.js";
import { MalformedProofError } from "./errors.js";
import { signTypedProof, type TypedDataSigner } from "./payment-request-proof.js";
import { recoverSecp256k1Signer } from "./recovery.js";

/** The proof's `type`. */
export const ETHEREUM_EIP712_SIGNATURE_2021 = "EthereumEip712Signature2021";

/** The suite context a document signed with this proof names in its @context. */
export const EIP712_SIGNATURE_2021_SUITE_CONTEXT_URL = EIP712_SIGNATURE_2021_V1_CTX_URL;

/** A chainless EIP-712 domain: name, version and verifying contract, nothing else. */
export interface Eip712Domain {
  name: string;
  version: string;
  verifyingContract: string;
}

/**
 * The session presentation's EIP-712 domain as an EthereumEip712Signature2021 proof: "Atum Session"
 * at version 2, the same codeless sentinel verifying contract as the version 1 typed form (the last
 * 20 bytes of keccak256("atum.session.v1")), and no chainId, so the digest is the same on every
 * chain. The version differs from version 1, so a version 1 signature never verifies as this form.
 */
export const SESSION_PRESENTATION_EIP712_DOMAIN: Readonly<Eip712Domain> = Object.freeze({
  name: "Atum Session",
  version: "2",
  verifyingContract: "0x98Cb538818A5cc04C5a14B66d3DeB9d768221EdA",
});

/** The session presentation's primary type as an EthereumEip712Signature2021 proof. */
export const SESSION_PRESENTATION_EIP712_PRIMARY_TYPE = "VerifiablePresentation";

/** Struct type name → fields, in order. Never holds EIP712Domain. */
export type Eip712Types = Record<string, TypedDataField[]>;

/** The class of an Eip712ProofError. Mirror of the Go lib's sentinels. */
export type Eip712ErrorCode = "shape" | "domain" | "primaryType" | "typesMismatch" | "untypable";

/**
 * An EthereumEip712Signature2021 proof that is not of the pinned shape: `shape` (Go
 * ErrMalformedProof), `domain` (ErrDomain), `primaryType` (ErrPrimaryType), `typesMismatch`
 * (ErrTypesMismatch) or `untypable` (ErrUntypable).
 */
export class Eip712ProofError extends MalformedProofError {
  constructor(
    readonly code: Eip712ErrorCode,
    message: string
  ) {
    super(`EthereumEip712Signature2021 (${code}): ${message}`);
    this.name = "Eip712ProofError";
  }
}

// A field name is an identifier, led by "@" at most, for a JSON-LD keyword such as @context.
// Anything else could put ",", "(" or " " into encodeType, or a quote into a policy selector. ASCII
// names also make RFC 8785's UTF-16 code-unit order the byte order, so JS sort() orders fields as
// Go does.
const FIELD_NAME = /^@?[A-Za-z][A-Za-z0-9_]*$/;
const TYPE_NAME = /^[A-Z][A-Za-z0-9_]*$/;
const PROOF_VALUE = /^0x[0-9a-f]{130}$/;

type JsonObject = Record<string, unknown>;

const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** JSON with object keys sorted and arrays in order: equality that ignores key order only. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObject(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

function cloneObject(v: JsonObject): JsonObject {
  return JSON.parse(JSON.stringify(v)) as JsonObject;
}

function jsonKind(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

const capitalize = (key: string): string => key[0].toUpperCase() + key.slice(1);

/**
 * The EIP-712 types of `doc` as the struct `primaryType`, by the rules this profile pins. Mirror of
 * the Go lib's GenerateTypes:
 *
 * - fields in RFC 8785 order (byte order, since names are ASCII);
 * - a string is `string`, a boolean `bool`, an array of strings `string[]`, an array of booleans
 *   `bool[]`, and an object a struct named after its property, its first letter capitalised;
 * - an array of objects is `<Name>[]`, `<Name>` the property's capitalised name, and every element
 *   must generate exactly the same types;
 * - inside an element of an array of objects, a nested struct is named `<Parent><Property>`;
 * - a type name generated twice, a number, null, an empty object, an empty array, a mixed array, an
 *   array of arrays, and a field name outside `^@?[A-Za-z][A-Za-z0-9_]*$` are refused (`untypable`).
 */
export function generateEip712Types(doc: JsonObject, primaryType: string): Eip712Types {
  return generateStruct(primaryType, doc, false);
}

function generateStruct(name: string, obj: JsonObject, inArray: boolean): Eip712Types {
  if (!TYPE_NAME.test(name) || name === "EIP712Domain") {
    throw new Eip712ProofError("untypable", `struct type name ${JSON.stringify(name)}`);
  }
  const prefix = inArray ? name : "";
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (!FIELD_NAME.test(k)) {
      throw new Eip712ProofError("untypable", `field name ${JSON.stringify(k)} in ${name}`);
    }
  }
  keys.sort();
  const out: Eip712Types = {};
  const fields: TypedDataField[] = [];
  for (const k of keys) {
    const [type, nested] = fieldType(prefix, inArray, k, obj[k]);
    merge(out, nested);
    fields.push({ name: k, type });
  }
  merge(out, { [name]: fields });
  return out;
}

function fieldType(prefix: string, inArray: boolean, key: string, v: unknown): [string, Eip712Types] {
  if (typeof v === "string") return ["string", {}];
  if (typeof v === "boolean") return ["bool", {}];
  if (isObject(v)) {
    if (Object.keys(v).length === 0) throw new Eip712ProofError("untypable", "empty object");
    const name = prefix + capitalize(key);
    return [name, generateStruct(name, v, inArray)];
  }
  if (Array.isArray(v)) {
    if (v.length === 0) throw new Eip712ProofError("untypable", "empty array");
    const first = v[0];
    if (typeof first === "string" || typeof first === "boolean") {
      for (const e of v) {
        if (typeof e !== typeof first) throw new Eip712ProofError("untypable", "mixed array");
      }
      return [typeof first === "boolean" ? "bool[]" : "string[]", {}];
    }
    if (isObject(first)) {
      const name = prefix + capitalize(key);
      let shape: Eip712Types | undefined;
      for (const e of v) {
        if (!isObject(e)) throw new Eip712ProofError("untypable", "mixed array");
        if (Object.keys(e).length === 0) throw new Eip712ProofError("untypable", "empty object");
        const got = generateStruct(name, e, true);
        if (shape === undefined) shape = got;
        else if (canonical(shape) !== canonical(got)) {
          throw new Eip712ProofError("untypable", "array of structs with differing shapes");
        }
      }
      return [`${name}[]`, shape as Eip712Types];
    }
    throw new Eip712ProofError("untypable", `array of ${jsonKind(first)}`);
  }
  throw new Eip712ProofError("untypable", `a ${jsonKind(v)} value`);
}

function merge(dst: Eip712Types, src: Eip712Types): void {
  for (const [k, v] of Object.entries(src)) {
    if (k in dst) {
      throw new Eip712ProofError("untypable", `type name ${JSON.stringify(k)} generated twice`);
    }
    dst[k] = v;
  }
}

function encoderFor(types: Eip712Types, primaryType: string): TypedDataEncoder {
  let encoder: TypedDataEncoder;
  try {
    encoder = TypedDataEncoder.from(types);
  } catch (err) {
    throw new Eip712ProofError("shape", `types: ${String(err)}`);
  }
  if (encoder.primaryType !== primaryType) {
    throw new Eip712ProofError(
      "shape",
      `types describe primary type ${encoder.primaryType}, not ${primaryType}`
    );
  }
  return encoder;
}

/** encodeType(primaryType) under `types`. */
export function eip712EncodeType(types: Eip712Types, primaryType: string): string {
  return encoderFor(types, primaryType).encodeType(primaryType);
}

/** hashStruct(EIP712Domain, domain). */
export function eip712DomainSeparator(domain: Eip712Domain): Uint8Array {
  return getBytes(TypedDataEncoder.hashDomain({ ...domain }));
}

/** hashStruct(primaryType, message) under `types`. */
export function eip712HashStruct(
  types: Eip712Types,
  primaryType: string,
  message: JsonObject
): Uint8Array {
  return getBytes(encoderFor(types, primaryType).hash(message));
}

/** What eth_signTypedData_v4 signs for (domain, types, message). */
export function eip712Digest(
  domain: Eip712Domain,
  types: Eip712Types,
  primaryType: string,
  message: JsonObject
): Uint8Array {
  encoderFor(types, primaryType);
  return getBytes(TypedDataEncoder.hash({ ...domain }, types, message));
}

/** The proof options of `proof`: a deep copy without `proofValue` and `eip712`. */
export function eip712ProofOptions(proof: JsonObject): JsonObject {
  const options = cloneObject(proof);
  delete options.proofValue;
  delete options.eip712;
  return options;
}

/** The signed message: a deep copy of `document` with `proof` set to a deep copy of `proofOptions`. */
export function eip712Message(document: JsonObject, proofOptions: JsonObject): JsonObject {
  return { ...cloneObject(document), proof: cloneObject(proofOptions) };
}

/**
 * Signs `document` with `proofOptions` as an EthereumEip712Signature2021 proof under `domain` and
 * `primaryType`, and returns the signed document: a copy whose `proof` is `proofOptions` with
 * `proofValue` (0x, r || s || v, v 27 or 28) and `eip712` added. `signer` is asked for
 * eth_signTypedData_v4 over the generated types, and its answer must recover its own address. A proof
 * option verifyEip712Proof refuses (a jws, a canonicalizationHash, the older eip712Domain, any member
 * outside the profile) is refused before the signer is asked. Mirror of the Go lib's eip712.Sign.
 */
export async function signEip712Proof(
  document: JsonObject,
  proofOptions: JsonObject,
  domain: Eip712Domain,
  primaryType: string,
  signer: TypedDataSigner
): Promise<JsonObject> {
  if ("proofValue" in proofOptions || "eip712" in proofOptions) {
    throw new Eip712ProofError("shape", "proof options must not carry proofValue or eip712");
  }
  if (proofOptions.type !== ETHEREUM_EIP712_SIGNATURE_2021) {
    throw new Eip712ProofError(
      "shape",
      `proof options type is ${JSON.stringify(proofOptions.type)}, want ${ETHEREUM_EIP712_SIGNATURE_2021}`
    );
  }
  // Only the members verifyEip712Proof accepts, so this never produces a proof its verifier refuses.
  for (const k of Object.keys(proofOptions)) {
    if (!PROOF_MEMBERS.has(k)) {
      throw new Eip712ProofError("shape", `proof option ${JSON.stringify(k)} is not part of this profile`);
    }
  }
  const message = eip712Message(document, proofOptions);
  const types = generateEip712Types(message, primaryType);
  encoderFor(types, primaryType);
  const { signature } = await signTypedProof(signer, {
    domain: { ...domain },
    types: cloneTypes(types),
    primaryType,
    message,
  });
  return {
    ...message,
    proof: {
      ...(message.proof as JsonObject),
      proofValue: hexlify(signature),
      eip712: { domain: { ...domain }, types: cloneTypes(types), primaryType },
    },
  };
}

function cloneTypes(types: Eip712Types): Eip712Types {
  return Object.fromEntries(Object.entries(types).map(([k, v]) => [k, v.map((f) => ({ ...f }))]));
}

/**
 * Reads `proof.eip712.types` strictly: an object whose every member is an array of exactly
 * `{name, type}` strings. A URI, the draft's other spelling, is refused.
 */
export function parseEip712Types(v: unknown): Eip712Types {
  if (!isObject(v)) {
    throw new Eip712ProofError("shape", `proof.eip712.types must be an object, got a ${jsonKind(v)}`);
  }
  // No prototype, so a type named __proto__ is an entry like any other and reaches the comparison.
  const out = Object.create(null) as Eip712Types;
  for (const [name, fields] of Object.entries(v)) {
    if (
      !Array.isArray(fields) ||
      !fields.every(
        (f) =>
          isObject(f) &&
          Object.keys(f).length === 2 &&
          typeof f.name === "string" &&
          typeof f.type === "string"
      )
    ) {
      throw new Eip712ProofError(
        "shape",
        `proof.eip712.types[${JSON.stringify(name)}] has a member that is not {name, type}`
      );
    }
    out[name] = (fields as { name: string; type: string }[]).map((f) => ({
      name: f.name,
      type: f.type,
    }));
  }
  return out;
}

const PROOF_MEMBERS = new Set([
  "type",
  "created",
  "verificationMethod",
  "proofPurpose",
  "challenge",
  "domain",
  "proofValue",
  "eip712",
]);

/** What verifyEip712Proof establishes about a proof. */
export interface Eip712Verified {
  /** The checksummed address the signature recovers. Not bound to anyone: the caller compares it. */
  signer: string;
  /** The EIP-712 digest the signature is over, computed with the rebuilt types. */
  digest: Uint8Array;
}

/**
 * Checks `document.proof` as an EthereumEip712Signature2021 proof under `domain` and `primaryType`
 * and returns the signer. Mirror of the Go lib's eip712.Verify, refusing the same proofs:
 *
 * - a proof that is not an object, whose type is not EthereumEip712Signature2021, that carries a
 *   member outside type, created, verificationMethod, proofPurpose, challenge, domain, proofValue
 *   and eip712, or that lacks proofValue or eip712 (`shape`);
 * - eip712 that is not exactly {domain, types, primaryType}, or types that are not an object of
 *   {name, type} arrays (`shape`);
 * - another primaryType (`primaryType`), and another domain, a chainId or salt included (`domain`);
 * - embedded types that differ from the types rebuilt from the signed message (`typesMismatch`),
 *   or a document that cannot be typed (`untypable`);
 * - a proofValue that is not 0x and 130 lowercase hex digits, or whose v is not 27 or 28 (`shape`);
 * - a signature that does not recover, a high-s one included (SignatureRecoveryError).
 */
export function verifyEip712Proof(
  document: JsonObject,
  domain: Eip712Domain,
  primaryType: string
): Eip712Verified {
  const proof = document.proof;
  if (!isObject(proof)) throw new Eip712ProofError("shape", "proof must be an object");
  if (proof.type !== ETHEREUM_EIP712_SIGNATURE_2021) {
    throw new Eip712ProofError(
      "shape",
      `proof.type is ${JSON.stringify(proof.type)}, want ${ETHEREUM_EIP712_SIGNATURE_2021}`
    );
  }
  for (const k of Object.keys(proof)) {
    if (!PROOF_MEMBERS.has(k)) {
      throw new Eip712ProofError("shape", `proof member ${JSON.stringify(k)} is not part of this profile`);
    }
  }
  const meta = proof.eip712;
  if (!isObject(meta)) throw new Eip712ProofError("shape", "proof.eip712 is required and must be an object");
  const metaKeys = Object.keys(meta);
  if (
    metaKeys.length !== 3 ||
    !metaKeys.every((k) => k === "domain" || k === "types" || k === "primaryType")
  ) {
    throw new Eip712ProofError("shape", "proof.eip712 must be exactly {domain, types, primaryType}");
  }
  if (meta.primaryType !== primaryType) {
    throw new Eip712ProofError("primaryType", `${JSON.stringify(meta.primaryType)}, want ${primaryType}`);
  }
  if (canonical(meta.domain) !== canonical({ ...domain })) {
    throw new Eip712ProofError("domain", canonical(meta.domain));
  }
  const embedded = parseEip712Types(meta.types);
  const pv = proof.proofValue;
  if (typeof pv !== "string" || !PROOF_VALUE.test(pv)) {
    throw new Eip712ProofError("shape", "proofValue must be 0x and 130 lowercase hex digits");
  }
  const signature = getBytes(pv);
  if (signature[64] !== 27 && signature[64] !== 28) {
    throw new Eip712ProofError("shape", `proofValue v = ${signature[64]}, want 27 or 28`);
  }

  const message = eip712Message(document, eip712ProofOptions(proof));
  const rebuilt = generateEip712Types(message, primaryType);
  if (canonical(embedded) !== canonical(rebuilt)) {
    throw new Eip712ProofError(
      "typesMismatch",
      "eip712.types differ from the types rebuilt from the document"
    );
  }
  const digest = eip712Digest(domain, rebuilt, primaryType, message);
  const signer = recoverSecp256k1Signer(digest, signature);
  return { signer, digest };
}
