// Spike: the session presentation signed as an EthereumEip712Signature2021 proof. TypeScript twin
// of the Go lib's eip712_signature_2021_spike_test.go.
//
// Test-only prototype: nothing here ships. It recomputes every value Go pinned in
// conformance/eip712-session-vectors.json with ethers v6, verifies the presentation Go signed, and
// writes conformance/eip712-session-vp-ts.json (REGEN_EIP712_SESSION_SPIKE=1), which Go verifies.
// See docs/spikes/eip712-signature-2021.md for the spec pin and findings.
//
// The signed message is the presentation with proof set to the proof options (the proof minus
// proofValue and eip712). Types are rebuilt from the document and must equal proof.eip712.types
// exactly: EIP-712 encodes only the fields the types name, so embedded types are never trusted.

import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  computeAddress,
  getBytes,
  keccak256,
  SigningKey,
  toUtf8Bytes,
  TypedDataEncoder,
  verifyTypedData,
  type TypedDataField,
} from 'ethers';

import { recoverSecp256k1Signer } from './index.js';

const PROOF_TYPE = 'EthereumEip712Signature2021';
const PRIMARY_TYPE = 'VerifiablePresentation';
const DOMAIN = Object.freeze({
  name: 'Atum Session',
  version: '2',
  verifyingContract: '0x98Cb538818A5cc04C5a14B66d3DeB9d768221EdA',
});
const REGEN_ENV = 'REGEN_EIP712_SESSION_SPIKE';

const FIELD_NAME = /^@?[A-Za-z][A-Za-z0-9_]*$/;
const TYPE_NAME = /^[A-Z][A-Za-z0-9_]*$/;
const PROOF_VALUE = /^0x[0-9a-f]{130}$/;
const PKH_METHOD = /^did:pkh:eip155:[1-9][0-9]*:(0x[0-9a-fA-F]{40})#blockchainAccountId$/;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type JsonObject = { [k: string]: Json };
type Types = Record<string, TypedDataField[]>;

class SpikeError extends Error {
  constructor(
    readonly code: 'shape' | 'domain' | 'primaryType' | 'typesMismatch' | 'untypable' | 'signer',
    message: string,
  ) {
    super(`eip712 spike (${code}): ${message}`);
  }
}

const isObject = (v: unknown): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** JSON with object keys sorted, arrays in order: equality that ignores key order only. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isObject(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

const capitalize = (k: string): string => k[0].toUpperCase() + k.slice(1);

/**
 * The pinned types generation, mirror of Go's generateEIP712Types: the spec's algorithm plus
 * arrays of objects (<Name>[], every element the same struct types, structs nested inside an
 * element named <ParentType><CapitalCasedProperty>); numbers, null, empty, mixed and nested arrays
 * refused; field names restricted to FIELD_NAME, so UTF-16 order (JS sort) equals byte order.
 */
function generateTypes(doc: JsonObject, primaryType: string): Types {
  return struct(primaryType, doc, false);
}

function struct(name: string, obj: JsonObject, prefixChildren: boolean): Types {
  if (!TYPE_NAME.test(name) || name === 'EIP712Domain') {
    throw new SpikeError('untypable', `struct type name ${JSON.stringify(name)}`);
  }
  const prefix = prefixChildren ? name : '';
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (!FIELD_NAME.test(k))
      throw new SpikeError('untypable', `field name ${JSON.stringify(k)} in ${name}`);
  }
  keys.sort();
  const out: Types = {};
  const fields: TypedDataField[] = [];
  for (const k of keys) {
    const [type, nested] = fieldType(prefix, prefixChildren, k, obj[k]);
    merge(out, nested);
    fields.push({ name: k, type });
  }
  merge(out, { [name]: fields });
  return out;
}

function fieldType(prefix: string, inArray: boolean, key: string, v: Json): [string, Types] {
  if (typeof v === 'string') return ['string', {}];
  if (typeof v === 'boolean') return ['bool', {}];
  if (isObject(v)) {
    const name = prefix + capitalize(key);
    return [name, struct(name, v, inArray)];
  }
  if (Array.isArray(v)) {
    if (v.length === 0) throw new SpikeError('untypable', 'empty array');
    if (typeof v[0] === 'string' || typeof v[0] === 'boolean') {
      const elem = fieldType(prefix, inArray, key, v[0])[0];
      for (const e of v) {
        if (typeof e !== typeof v[0]) throw new SpikeError('untypable', 'mixed array');
      }
      return [`${elem}[]`, {}];
    }
    if (isObject(v[0])) {
      const name = prefix + capitalize(key);
      let first: Types | undefined;
      for (const e of v) {
        if (!isObject(e)) throw new SpikeError('untypable', 'mixed array');
        const got = struct(name, e, true);
        if (first === undefined) first = got;
        else if (canonical(first) !== canonical(got)) {
          throw new SpikeError('untypable', 'array of structs with differing shapes');
        }
      }
      return [`${name}[]`, first!];
    }
    throw new SpikeError('untypable', `array of ${typeof v[0]}`);
  }
  throw new SpikeError('untypable', `value ${JSON.stringify(v)}`);
}

function merge(dst: Types, src: Types): void {
  for (const [k, v] of Object.entries(src)) {
    if (k in dst)
      throw new SpikeError('untypable', `type name ${JSON.stringify(k)} generated twice`);
    dst[k] = v;
  }
}

function message(vp: JsonObject, proofOptions: JsonObject): JsonObject {
  return { ...clone(vp), proof: clone(proofOptions) };
}

function throwawayKey(label: string): SigningKey {
  return new SigningKey(keccak256(toUtf8Bytes(label)));
}

function signPresentation(vp: JsonObject, proofOptions: JsonObject, key: SigningKey) {
  const msg = message(vp, proofOptions);
  const types = generateTypes(msg, PRIMARY_TYPE);
  const digest = TypedDataEncoder.hash(DOMAIN, types, msg);
  const proofValue = key.sign(digest).serialized; // 0x || r || s || v, v in {27, 28}
  const signed: JsonObject = {
    ...clone(vp),
    proof: {
      ...clone(proofOptions),
      proofValue,
      eip712: {
        domain: { ...DOMAIN },
        types: clone(types) as unknown as Json,
        primaryType: PRIMARY_TYPE,
      },
    },
  };
  return { signed, types, digest, msg };
}

/** The strict verifier, mirror of Go's verifyEIP712SessionPresentation. Returns the signer. */
function verifyPresentation(vp: JsonObject): string {
  const proof = vp.proof;
  if (!isObject(proof)) throw new SpikeError('shape', 'no proof object');
  if (proof.type !== PROOF_TYPE) throw new SpikeError('shape', `proof.type ${String(proof.type)}`);
  const allowed = new Set([
    'type',
    'created',
    'verificationMethod',
    'proofPurpose',
    'challenge',
    'domain',
    'proofValue',
    'eip712',
  ]);
  for (const k of Object.keys(proof)) {
    if (!allowed.has(k))
      throw new SpikeError('shape', `unexpected proof member ${JSON.stringify(k)}`);
  }
  const meta = proof.eip712;
  if (!isObject(meta) || Object.keys(meta).length !== 3) {
    throw new SpikeError('shape', 'proof.eip712 must be {domain, types, primaryType}');
  }
  if (meta.primaryType !== PRIMARY_TYPE)
    throw new SpikeError('primaryType', String(meta.primaryType));
  if (canonical(meta.domain) !== canonical(DOMAIN))
    throw new SpikeError('domain', canonical(meta.domain));
  const embedded = meta.types;
  if (!isObject(embedded)) throw new SpikeError('shape', 'proof.eip712.types must be an object');
  for (const [name, fields] of Object.entries(embedded)) {
    if (
      !Array.isArray(fields) ||
      !fields.every(
        (f) =>
          isObject(f) &&
          Object.keys(f).length === 2 &&
          typeof f.name === 'string' &&
          typeof f.type === 'string',
      )
    ) {
      throw new SpikeError(
        'shape',
        `types[${JSON.stringify(name)}] has a member that is not {name, type}`,
      );
    }
  }

  const options = clone(proof);
  delete options.proofValue;
  delete options.eip712;
  const msg = message(vp, options);
  const rebuilt = generateTypes(msg, PRIMARY_TYPE);
  if (canonical(embedded) !== canonical(rebuilt)) {
    throw new SpikeError(
      'typesMismatch',
      'embedded types differ from the types rebuilt from the document',
    );
  }
  const digest = TypedDataEncoder.hash(DOMAIN, rebuilt, msg);

  const pv = proof.proofValue;
  if (typeof pv !== 'string' || !PROOF_VALUE.test(pv)) {
    throw new SpikeError('shape', 'proofValue must be 0x + 65 lowercase hex bytes');
  }
  const sig = getBytes(pv);
  if (sig[64] !== 27 && sig[64] !== 28) throw new SpikeError('shape', `proofValue v = ${sig[64]}`);
  const signer = recoverSecp256k1Signer(getBytes(digest), sig);
  const m = PKH_METHOD.exec(String(proof.verificationMethod));
  if (!m || m[1].toLowerCase() !== signer.toLowerCase()) {
    throw new SpikeError(
      'signer',
      `recovered ${signer}, verificationMethod ${String(proof.verificationMethod)}`,
    );
  }
  if (!String(proof.verificationMethod).startsWith(`${String(vp.holder)}#`)) {
    throw new SpikeError('signer', 'verificationMethod is not the holder');
  }
  return signer;
}

// ── vectors ──────────────────────────────────────────────────────────────────

interface Vectors {
  keys: { holderKeyLabel: string; holderAddress: string };
  domain: JsonObject;
  primaryType: string;
  presentation: JsonObject;
  proofOptions: JsonObject;
  expected: {
    types: Types;
    encodeType: string;
    domainSeparator: string;
    structHash: string;
    digest: string;
    proofValue: string;
    signedPresentation: JsonObject;
    signedPresentationBytes: number;
  };
  refusals: { name: string; narrowedDigest: string; signedPresentation: JsonObject }[];
}

interface TsVector {
  description: string;
  regenerate: string;
  digest: string;
  proofValue: string;
  turnkeyPayloadBytes: number;
  signedPresentationBytes: number;
  signedPresentation: JsonObject;
}

const VECTORS = new URL('../../conformance/eip712-session-vectors.json', import.meta.url);
const TS_VECTOR = new URL('../../conformance/eip712-session-vp-ts.json', import.meta.url);
const v = JSON.parse(readFileSync(VECTORS, 'utf-8')) as Vectors;
const key = throwawayKey(v.keys.holderKeyLabel);

/** What a Turnkey signer sends: JSON.stringify(TypedDataEncoder.getPayload(...)), as in km's helper. */
function turnkeyPayload(types: Types, msg: JsonObject): string {
  return JSON.stringify(TypedDataEncoder.getPayload(DOMAIN, types, msg));
}

if (process.env[REGEN_ENV] === '1') {
  const { signed, types, digest, msg } = signPresentation(v.presentation, v.proofOptions, key);
  const out: TsVector = {
    description:
      'The session presentation of eip712-session-vectors.json, signed by the TypeScript twin with ' +
      'ethers v6. The Go test verifies it and requires it to equal the Go-signed presentation. ' +
      'turnkeyPayloadBytes is the UTF-8 length of the PAYLOAD_ENCODING_EIP712 payload a Turnkey ' +
      'signer sends for it.',
    regenerate: `${REGEN_ENV}=1 pnpm test`,
    digest,
    proofValue: (signed.proof as JsonObject).proofValue as string,
    turnkeyPayloadBytes: Buffer.byteLength(turnkeyPayload(types, msg), 'utf8'),
    signedPresentationBytes: Buffer.byteLength(JSON.stringify(signed), 'utf8'),
    signedPresentation: signed,
  };
  writeFileSync(TS_VECTOR, `${JSON.stringify(out, null, 2)}\n`);
}

const ts = JSON.parse(readFileSync(TS_VECTOR, 'utf-8')) as TsVector;

describe('EthereumEip712Signature2021 session spike: Go and TypeScript vectors', () => {
  it('pins the domain and primary type Go pinned', () => {
    expect(v.domain).toEqual(DOMAIN);
    expect(v.primaryType).toBe(PRIMARY_TYPE);
    expect(computeAddress(key.publicKey)).toBe(v.keys.holderAddress);
  });

  it('rebuilds the same types, encodeType, domain separator, struct hash, digest and signature with ethers', () => {
    const msg = message(v.presentation, v.proofOptions);
    const types = generateTypes(msg, PRIMARY_TYPE);
    expect(canonical(types)).toBe(canonical(v.expected.types));
    const encoder = TypedDataEncoder.from(types);
    expect(encoder.primaryType).toBe(PRIMARY_TYPE);
    expect(encoder.encodeType(PRIMARY_TYPE)).toBe(v.expected.encodeType);
    expect(TypedDataEncoder.hashDomain(DOMAIN)).toBe(v.expected.domainSeparator);
    expect(encoder.hash(msg)).toBe(v.expected.structHash);

    const { signed, digest } = signPresentation(v.presentation, v.proofOptions, key);
    expect(digest).toBe(v.expected.digest);
    expect((signed.proof as JsonObject).proofValue).toBe(v.expected.proofValue);
    expect(canonical(signed)).toBe(canonical(v.expected.signedPresentation));
    expect(Buffer.byteLength(JSON.stringify(signed), 'utf8')).toBe(
      v.expected.signedPresentationBytes,
    );
  });

  it('verifies the Go-signed and the TypeScript-signed presentation, which are identical', () => {
    expect(verifyPresentation(v.expected.signedPresentation)).toBe(v.keys.holderAddress);
    expect(verifyPresentation(ts.signedPresentation)).toBe(v.keys.holderAddress);
    expect(ts.digest).toBe(v.expected.digest);
    expect(canonical(ts.signedPresentation)).toBe(canonical(v.expected.signedPresentation));
  });

  it('pins the Turnkey payload size of the presentation', () => {
    const msg = message(v.presentation, v.proofOptions);
    const payload = turnkeyPayload(generateTypes(msg, PRIMARY_TYPE), msg);
    expect(Buffer.byteLength(payload, 'utf8')).toBe(ts.turnkeyPayloadBytes);
    expect(JSON.parse(payload).primaryType).toBe(PRIMARY_TYPE);
  });
});

describe('EthereumEip712Signature2021 session spike: embedded types are never trusted', () => {
  it('has refusal vectors', () => expect(v.refusals.length).toBeGreaterThan(0));

  for (const r of v.refusals) {
    it(`refuses ${r.name}, which a verifier trusting the embedded types accepts`, () => {
      const proof = r.signedPresentation.proof as JsonObject;
      const meta = proof.eip712 as JsonObject;
      const options = clone(proof);
      delete options.proofValue;
      delete options.eip712;
      const msg = message(r.signedPresentation, options);
      // The attack is real: ethers hashes the full message under the narrowed types (it ignores
      // undeclared keys) and recovers the holder.
      const trusting = verifyTypedData(
        meta.domain as Record<string, string>,
        meta.types as unknown as Types,
        msg,
        proof.proofValue as string,
      );
      expect(trusting).toBe(v.keys.holderAddress);
      expect(
        TypedDataEncoder.hash(
          meta.domain as Record<string, string>,
          meta.types as unknown as Types,
          msg,
        ),
      ).toBe(r.narrowedDigest);
      expect(() => verifyPresentation(r.signedPresentation)).toThrow(
        expect.objectContaining({ code: 'typesMismatch' }),
      );
    });
  }
});

describe('EthereumEip712Signature2021 session spike: each rule refuses on its own', () => {
  const base = v.expected.signedPresentation;
  const mutate = (f: (vp: JsonObject, proof: JsonObject, meta: JsonObject) => void): JsonObject => {
    const vp = clone(base);
    const proof = vp.proof as JsonObject;
    f(vp, proof, proof.eip712 as JsonObject);
    return vp;
  };
  const cases: [string, JsonObject, SpikeError['code']][] = [
    [
      'domain version 1',
      mutate((_, __, m) => void ((m.domain as JsonObject).version = '1')),
      'domain',
    ],
    [
      'domain with a chainId',
      mutate((_, __, m) => void ((m.domain as JsonObject).chainId = '1')),
      'domain',
    ],
    [
      'another primary type',
      mutate((_, __, m) => void (m.primaryType = 'AtumSessionPresentation')),
      'primaryType',
    ],
    [
      'types as a URI',
      mutate((_, __, m) => void (m.types = 'https://example.org/types.json')),
      'shape',
    ],
    ['jws on the new type', mutate((_, p) => void (p.jws = 'x..y')), 'shape'],
    [
      'an added field the types do not name',
      mutate((vp) => void (vp.id = 'urn:uuid:added')),
      'typesMismatch',
    ],
    ['a changed challenge', mutate((_, p) => void (p.challenge = 'another')), 'signer'],
  ];
  for (const [name, vp, code] of cases) {
    it(`refuses ${name}`, () => {
      expect(() => verifyPresentation(vp)).toThrow(expect.objectContaining({ code }));
    });
  }

  it('generates the spec example types for the spec testNestedDocument', () => {
    const doc = {
      '@context': ['https://schema.org', 'https://w3id.org/security/v2'],
      '@type': 'Person',
      data: {
        name: { firstName: 'John', lastName: 'Doe' },
        job: { jobTitle: 'Professor', employer: 'University of Waterloo' },
      },
      telephone: '(425) 123-4567',
    };
    expect(generateTypes(doc, 'Document')).toEqual({
      Document: [
        { name: '@context', type: 'string[]' },
        { name: '@type', type: 'string' },
        { name: 'data', type: 'Data' },
        { name: 'telephone', type: 'string' },
      ],
      Data: [
        { name: 'job', type: 'Job' },
        { name: 'name', type: 'Name' },
      ],
      Job: [
        { name: 'employer', type: 'string' },
        { name: 'jobTitle', type: 'string' },
      ],
      Name: [
        { name: 'firstName', type: 'string' },
        { name: 'lastName', type: 'string' },
      ],
    });
  });
});
