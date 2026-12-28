// The EthereumEip712Signature2021 profile, and the shared vectors in
// conformance/eip712-session-vectors.json. Mirror of the Go lib's eip712/eip712_test.go.
//
// This suite and the Go one each rebuild the whole vectors file from its inputs and require the
// result to equal the committed bytes, so the two languages generate it byte for byte. Either one
// rewrites it with REGEN_EIP712_SESSION_VECTORS=1.

import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  computeAddress,
  getBytes,
  hexlify,
  keccak256,
  SigningKey,
  toBeHex,
  toUtf8Bytes,
  TypedDataEncoder,
  verifyTypedData,
  Wallet,
} from "ethers";

import {
  buildSecp256k1JWS,
  CRYPTOSUITE_SECP256K1_RECOVERY_2020,
  DocumentLoader,
  EIP712_MAX_DEPTH,
  EIP712_MAX_FIELDS,
  EIP712_MAX_STRUCT_VALUES,
  EIP712_SIGNATURE_2021_SUITE_CONTEXT_URL,
  Eip712LimitError,
  Eip712ProofError,
  eip712DomainSeparator,
  eip712Digest,
  eip712EncodeType,
  eip712HashStruct,
  eip712Message,
  ETHEREUM_EIP712_SIGNATURE_2021,
  generateEip712Types,
  hashDocument,
  KNOWN_TO_ATUM_V2_CONTEXT_URL,
  parseEip712Types,
  parseSecp256k1JWS,
  recoverSecp256k1Signer,
  SECP256K1_RECOVERY_2020_V2_CTX_URL,
  SESSION_PRESENTATION_EIP712_DOMAIN,
  SESSION_PRESENTATION_EIP712_PRIMARY_TYPE,
  SignatureRecoveryError,
  signEip712Proof,
  verifyEip712Proof,
  W3C_VC_V1_CONTEXT_URL,
  type Eip712Types,
} from "./index.js";

type JsonObject = Record<string, unknown>;

const REGEN_ENV = "REGEN_EIP712_SESSION_VECTORS";
const HOLDER_KEY_LABEL =
  "EthereumEip712Signature2021 session vectors: throwaway holder key, holds nothing";
const ISSUER_KEY_LABEL =
  "EthereumEip712Signature2021 session vectors: throwaway issuer key, holds nothing";
const FQ_ENVELOPE_CTX =
  "https://schemas.atum.network/declarations/FulfillmentQuoteEnvelope/v1/context.jsonld";
const VECTORS = new URL("../../conformance/eip712-session-vectors.json", import.meta.url);
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

const DOMAIN = SESSION_PRESENTATION_EIP712_DOMAIN;
const PRIMARY = SESSION_PRESENTATION_EIP712_PRIMARY_TYPE;

const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Object keys sorted at every level, as Go's encoding/json writes a map. */
function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (isObject(v)) {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sortKeys(v[k])])
    );
  }
  return v;
}

const throwawayKey = (label: string): string => keccak256(toUtf8Bytes(label));

async function inputs(): Promise<{ vp: JsonObject; proofOptions: JsonObject }> {
  const holder = `did:pkh:eip155:1:${computeAddress(throwawayKey(HOLDER_KEY_LABEL)).toLowerCase()}`;
  const credential: JsonObject = {
    "@context": [W3C_VC_V1_CONTEXT_URL, KNOWN_TO_ATUM_V2_CONTEXT_URL],
    id: "urn:uuid:4f1c2b7e-8d3a-4e5f-9a6b-0c1d2e3f4a5b",
    type: ["VerifiableCredential", "KnownToAtumVerifiableCredential"],
    issuer: "did:web:issuer.example",
    issuanceDate: "2026-12-01T00:00:00Z",
    expirationDate: "2027-01-30T00:00:00Z",
    credentialSubject: { id: holder, role: "merchant" },
  };
  const vm = "did:web:issuer.example#key-1";
  const created = "2026-12-01T00:00:00Z";
  const hash = await hashDocument(
    credential,
    {
      cryptosuite: CRYPTOSUITE_SECP256K1_RECOVERY_2020,
      proofOptions: {
        type: CRYPTOSUITE_SECP256K1_RECOVERY_2020,
        created,
        verificationMethod: vm,
        proofPurpose: "assertionMethod",
        context: SECP256K1_RECOVERY_2020_V2_CTX_URL,
      },
    },
    new DocumentLoader()
  );
  const sig = new SigningKey(throwawayKey(ISSUER_KEY_LABEL)).sign(hash.signingInput);
  credential.proof = {
    "@context": SECP256K1_RECOVERY_2020_V2_CTX_URL,
    type: CRYPTOSUITE_SECP256K1_RECOVERY_2020,
    created,
    verificationMethod: vm,
    proofPurpose: "assertionMethod",
    jws: buildSecp256k1JWS(getBytes(sig.serialized)),
  };
  const vp: JsonObject = {
    "@context": [W3C_VC_V1_CONTEXT_URL, FQ_ENVELOPE_CTX, EIP712_SIGNATURE_2021_SUITE_CONTEXT_URL],
    type: ["VerifiablePresentation"],
    holder,
    verifiableCredential: [credential],
  };
  const proofOptions: JsonObject = {
    type: ETHEREUM_EIP712_SIGNATURE_2021,
    created: "2026-12-28T00:00:00Z",
    verificationMethod: `${holder}#blockchainAccountId`,
    proofPurpose: "authentication",
    challenge: "Q2hhbGxlbmdlLWZvci10aGUtc2Vzc2lvbi12ZWN0b3ItMDE",
    domain: "did:web:auth.example",
  };
  return { vp, proofOptions };
}

/** The malleable twin of a low-s proofValue: s replaced by N - s, v flipped. */
function highS(pv: string): string {
  const sig = getBytes(pv);
  const s = SECP256K1_N - BigInt(hexlify(sig.slice(32, 64)));
  const out = new Uint8Array(65);
  out.set(sig.slice(0, 32), 0);
  out.set(getBytes(toBeHex(s, 32)), 32);
  out[64] = 27 + 28 - sig[64];
  return hexlify(out);
}

/** Drops the types `primary` no longer reaches. */
function prune(types: Eip712Types, primary: string): void {
  const seen = new Set<string>();
  const walk = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const f of types[name] ?? []) {
      const base = f.type.replace(/\[\]$/, "");
      if (base in types) walk(base);
    }
  };
  walk(primary);
  for (const name of Object.keys(types)) if (!seen.has(name)) delete types[name];
}

interface Refusal {
  name: string;
  code: string;
  narrowedDigest?: string;
  signedPresentation: JsonObject;
}

/**
 * Signs over a narrowed type set: `field` dropped from `typeName`, unreachable types pruned. ethers
 * ignores the message keys the narrowed types no longer declare, so it hashes the full message to
 * the digest go-ethereum gives the trimmed one.
 */
function narrowed(
  vp: JsonObject,
  proofOptions: JsonObject,
  signed: JsonObject,
  holderKey: SigningKey,
  typeName: string,
  field: string
): Refusal {
  const message = eip712Message(vp, proofOptions);
  const narrow = clone(generateEip712Types(message, PRIMARY));
  narrow[typeName] = narrow[typeName].filter((f) => f.name !== field);
  prune(narrow, PRIMARY);
  const digest = TypedDataEncoder.hash({ ...DOMAIN }, narrow, message);
  const out = clone(signed);
  const proof = out.proof as JsonObject;
  proof.proofValue = holderKey.sign(digest).serialized;
  (proof.eip712 as JsonObject).types = narrow;
  return {
    name: `types narrowed: ${typeName} without ${field}`,
    code: "typesMismatch",
    narrowedDigest: digest,
    signedPresentation: out,
  };
}

function buildRefusals(
  vp: JsonObject,
  proofOptions: JsonObject,
  signed: JsonObject,
  holderKey: SigningKey
): Refusal[] {
  const mutate = (
    name: string,
    code: string,
    f: (vp: JsonObject, proof: JsonObject, meta: JsonObject) => void
  ): Refusal => {
    const out = clone(signed);
    const proof = out.proof as JsonObject;
    f(out, proof, proof.eip712 as JsonObject);
    return { name, code, signedPresentation: out };
  };
  const credential = (doc: JsonObject) => (doc.verifiableCredential as JsonObject[])[0];
  return [
    narrowed(vp, proofOptions, signed, holderKey, "Proof", "domain"),
    narrowed(vp, proofOptions, signed, holderKey, PRIMARY, "verifiableCredential"),
    mutate("a document field the types do not name", "typesMismatch", (doc) => {
      doc.id = "urn:uuid:added";
    }),
    mutate("a field renamed in the types", "typesMismatch", (_, __, m) => {
      ((m.types as JsonObject).Proof as JsonObject[])[2].name = "domayn";
    }),
    mutate("an extra type", "typesMismatch", (_, __, m) => {
      (m.types as JsonObject).Unused = [{ name: "x", type: "string" }];
    }),
    mutate("domain version 1", "domain", (_, __, m) => {
      (m.domain as JsonObject).version = "1";
    }),
    mutate("a domain with a chainId", "domain", (_, __, m) => {
      (m.domain as JsonObject).chainId = "1";
    }),
    mutate("another verifying contract", "domain", (_, __, m) => {
      (m.domain as JsonObject).verifyingContract = "0x1238944D14F50709Cc27101b2746FdEFCE08b37E";
    }),
    mutate("the verifying contract in lowercase", "domain", (_, __, m) => {
      const d = m.domain as JsonObject;
      d.verifyingContract = (d.verifyingContract as string).toLowerCase();
    }),
    mutate("the version 1 primary type", "primaryType", (_, __, m) => {
      m.primaryType = "AtumSessionPresentation";
    }),
    mutate("types given as a URI", "shape", (_, __, m) => {
      m.types = "https://example.org/types.json";
    }),
    mutate("a jws on the new type", "shape", (_, p) => {
      p.jws = "eyJhbGciOiJFUzI1NkstUiJ9..c2ln";
    }),
    mutate("no eip712", "shape", (_, p) => {
      delete p.eip712;
    }),
    mutate("the older eip712Domain member", "shape", (_, p, m) => {
      delete p.eip712;
      p.eip712Domain = m;
    }),
    mutate("a canonicalizationHash", "shape", (_, p) => {
      p.canonicalizationHash = `0x${"ab".repeat(32)}`;
    }),
    mutate("a proofValue with v = 1", "shape", (_, p) => {
      p.proofValue = `${(p.proofValue as string).slice(0, -2)}01`;
    }),
    mutate("a proofValue in uppercase hex", "shape", (_, p) => {
      p.proofValue = `0x${(p.proofValue as string).slice(2).toUpperCase()}`;
    }),
    mutate("a high-s proofValue", "signature", (_, p) => {
      p.proofValue = highS(p.proofValue as string);
    }),
    mutate("a changed challenge", "signer", (_, p) => {
      p.challenge = "another-challenge";
    }),
    mutate("a number in the document", "untypable", (doc) => {
      (credential(doc).credentialSubject as JsonObject).level = 1;
    }),
    mutate("a null in the document", "untypable", (doc) => {
      credential(doc).expirationDate = null;
    }),
    // A type named __proto__, as JSON text carries it. Assigning it would set the object's prototype
    // instead, so it is defined as an own member, the way JSON.parse makes it.
    mutate("a type named __proto__", "typesMismatch", (_, __, m) => {
      Object.defineProperty(m.types, "__proto__", {
        value: [{ name: "x", type: "string" }],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }),
    mutate("an extra member in eip712", "shape", (_, __, m) => {
      m.extra = "x";
    }),
    mutate("an extra key in a types entry", "shape", (_, __, m) => {
      ((m.types as JsonObject).Proof as JsonObject[])[0].extra = "x";
    }),
    // The resource limits. The presentation holds 5 struct values nested 3 deep, declaring 27 fields;
    // each row takes one measure one past its limit and leaves the embedded types as signed, so only
    // the limit can refuse it. The struct-value limit has two rows: 60 distinct objects (65 struct
    // values and 65 types), and 60 elements of one array of objects (65 struct values, 6 types, 29
    // fields), which only a count of every struct value refuses.
    mutate("struct values past the limit", "untypable", (doc) => {
      const subject = credential(doc).credentialSubject as JsonObject;
      for (let i = 0; i < EIP712_MAX_STRUCT_VALUES - 4; i++) subject[`s${String(i).padStart(2, "0")}`] = { v: "x" };
    }),
    mutate("struct values past the limit in one repeated array", "untypable", (doc) => {
      const subject = credential(doc).credentialSubject as JsonObject;
      subject.items = Array.from({ length: EIP712_MAX_STRUCT_VALUES - 4 }, () => ({ v: "x" }));
    }),
    mutate("structs nested past the limit", "untypable", (doc) => {
      let node = credential(doc).credentialSubject as JsonObject;
      for (let d = 4; d <= EIP712_MAX_DEPTH + 1; d++) {
        const next: JsonObject = { v: "x" };
        node[`d${d}`] = next;
        node = next;
      }
    }),
    mutate("fields past the limit", "untypable", (doc) => {
      const subject = credential(doc).credentialSubject as JsonObject;
      for (let i = 0; i < EIP712_MAX_FIELDS - 26; i++) subject[`f${String(i).padStart(3, "0")}`] = "x";
    }),
  ];
}

/** The whole vectors file, in the member order Go writes. */
async function buildVectors(): Promise<unknown> {
  const holderKey = new SigningKey(throwawayKey(HOLDER_KEY_LABEL));
  const { vp, proofOptions } = await inputs();
  const signed = await signEip712Proof(
    vp,
    proofOptions,
    DOMAIN,
    PRIMARY,
    new Wallet(throwawayKey(HOLDER_KEY_LABEL))
  );
  const message = eip712Message(vp, proofOptions);
  const types = generateEip712Types(message, PRIMARY);
  return {
    description:
      "A session presentation holding one Known-to-Atum v2 credential, signed as an " +
      'EthereumEip712Signature2021 proof under the "Atum Session" domain at version 2, primary type ' +
      "VerifiablePresentation. Every value is derived from the inputs (keys, presentation, proofOptions). " +
      "The Go and TypeScript suites each rebuild this whole file and require their output to equal it " +
      "byte for byte. Each refusal is a signed presentation every verifier must refuse, with the class " +
      "of the refusal as its code.",
    spec: sortKeys({
      url: "https://github.com/w3c-ccg/ethereum-eip712-signature-2021-spec/blob/35c7c6574ce5f75f469f2c5f212f16121fcad530/index.html",
      commit: "35c7c6574ce5f75f469f2c5f212f16121fcad530",
      date: "2022-11-08",
      profile: "schemas/declarations/common/ld-data-integrity/eip712-signature-2021.md",
    }),
    regenerate:
      `${REGEN_ENV}=1 go test -run TestSessionVectors ./eip712 (in the Go lib), or ` +
      `${REGEN_ENV}=1 pnpm test (in the TypeScript lib). Either writes the same bytes.`,
    keys: {
      derivation: "private key = keccak256(utf8(label)); throwaway keys that hold nothing",
      holderKeyLabel: HOLDER_KEY_LABEL,
      holderAddress: computeAddress(holderKey.publicKey),
      issuerKeyLabel: ISSUER_KEY_LABEL,
      issuerAddress: computeAddress(throwawayKey(ISSUER_KEY_LABEL)),
    },
    domain: sortKeys({ ...DOMAIN }),
    primaryType: PRIMARY,
    presentation: sortKeys(vp),
    proofOptions: sortKeys(proofOptions),
    expected: {
      types: sortKeys(types),
      encodeType: eip712EncodeType(types, PRIMARY),
      domainSeparator: hexlify(eip712DomainSeparator(DOMAIN)),
      structHash: hexlify(eip712HashStruct(types, PRIMARY, message)),
      digest: hexlify(eip712Digest(DOMAIN, types, PRIMARY, message)),
      proofValue: (signed.proof as JsonObject).proofValue,
      signedPresentation: sortKeys(signed),
      signedPresentationBytes: Buffer.byteLength(JSON.stringify(sortKeys(signed)), "utf8"),
    },
    refusals: buildRefusals(vp, proofOptions, signed, holderKey).map((r) => ({
      name: r.name,
      code: r.code,
      ...(r.narrowedDigest !== undefined ? { narrowedDigest: r.narrowedDigest } : {}),
      signedPresentation: sortKeys(r.signedPresentation),
    })),
  };
}

interface Vectors {
  keys: { holderAddress: string; issuerAddress: string };
  presentation: JsonObject;
  proofOptions: JsonObject;
  expected: { digest: string; signedPresentation: JsonObject };
  refusals: Refusal[];
}

const built = `${JSON.stringify(await buildVectors(), null, 2)}\n`;
if (process.env[REGEN_ENV] === "1") writeFileSync(VECTORS, built);
const committed = readFileSync(VECTORS, "utf-8");
const v = JSON.parse(committed) as Vectors;

function classify(document: JsonObject): string {
  try {
    const { signer } = verifyEip712Proof(document, DOMAIN, PRIMARY);
    return signer === v.keys.holderAddress ? "" : "signer";
  } catch (err) {
    if (err instanceof Eip712ProofError) return err.code;
    if (err instanceof SignatureRecoveryError) return "signature";
    throw err;
  }
}

describe("EthereumEip712Signature2021 session vectors", () => {
  it("are exactly what TypeScript generates from the inputs, byte for byte", () => {
    expect(built).toBe(committed);
  });

  it("verify as the holder's, over the pinned digest", () => {
    const got = verifyEip712Proof(v.expected.signedPresentation, DOMAIN, PRIMARY);
    expect(got.signer).toBe(v.keys.holderAddress);
    expect(hexlify(got.digest)).toBe(v.expected.digest);
  });

  it("carry a real credential: its issuer proof recovers the issuer key", async () => {
    const credential = clone((v.presentation.verifiableCredential as JsonObject[])[0]);
    const proof = credential.proof as JsonObject;
    delete credential.proof;
    const hash = await hashDocument(
      credential,
      {
        cryptosuite: CRYPTOSUITE_SECP256K1_RECOVERY_2020,
        proofOptions: {
          type: CRYPTOSUITE_SECP256K1_RECOVERY_2020,
          created: proof.created as string,
          verificationMethod: proof.verificationMethod as string,
          proofPurpose: "assertionMethod",
          context: SECP256K1_RECOVERY_2020_V2_CTX_URL,
        },
      },
      new DocumentLoader()
    );
    const { signature } = parseSecp256k1JWS(proof.jws as string);
    expect(recoverSecp256k1Signer(hash.signingInput, signature)).toBe(v.keys.issuerAddress);
  });

  it("has refusal vectors", () => expect(v.refusals.length).toBeGreaterThan(0));

  for (const r of v.refusals) {
    it(`refuses ${r.name} (${r.code})`, () => {
      expect(classify(r.signedPresentation)).toBe(r.code);
    });
  }

  // The attack is real: ethers recovers the holder from each narrowed vector when handed its
  // embedded types, and only the rebuilt-types check refuses it.
  it("narrowed vectors carry genuine signatures that a verifier trusting embedded types accepts", () => {
    const narrowedVectors = v.refusals.filter((r) => r.narrowedDigest !== undefined);
    expect(narrowedVectors).toHaveLength(2);
    for (const r of narrowedVectors) {
      const proof = r.signedPresentation.proof as JsonObject;
      const meta = proof.eip712 as JsonObject;
      const options = clone(proof);
      delete options.proofValue;
      delete options.eip712;
      const message = eip712Message(r.signedPresentation, options);
      const types = meta.types as Eip712Types;
      expect(TypedDataEncoder.hash(meta.domain as JsonObject, types, message)).toBe(r.narrowedDigest);
      expect(verifyTypedData(meta.domain as JsonObject, types, message, proof.proofValue as string)).toBe(
        v.keys.holderAddress
      );
    }
  });
});

describe("generateEip712Types", () => {
  const cases: Record<string, string> = {
    null: '{"a":null}',
    number: '{"a":1}',
    "empty array": '{"a":[]}',
    "empty object": '{"a":{}}',
    "empty object in an array": '{"a":[{}]}',
    "mixed array": '{"a":["x",true]}',
    "array of arrays": '{"a":[["x"]]}',
    "array of numbers": '{"a":[1]}',
    "array of nulls": '{"a":[null]}',
    "structs of differing shapes": '{"a":[{"x":"1"},{"y":"1"}]}',
    "struct then string": '{"a":[{"x":"1"},"y"]}',
    "object-valued @ keyword": '{"@context":{"x":"y"}}',
    "field name with a comma": '{"a,string b":"x"}',
    "field name with a space": '{"a b":"x"}',
    "field name with a quote": `{"a'b":"x"}`,
    "non-ASCII field name": '{"é":"x"}',
    "field name led by a digit": '{"1a":"x"}',
    "empty field name": '{"":"x"}',
    "colliding type names": '{"a":{"x":{"c":"1"}},"b":{"x":{"d":"1"}}}',
    "struct named EIP712Domain": '{"eIP712Domain":{"x":"1"}}',
    "number inside a struct array element": '{"a":[{"x":"1"},{"x":1}]}',
  };
  for (const [name, doc] of Object.entries(cases)) {
    it(`refuses ${name}`, () => {
      expect(() => generateEip712Types(JSON.parse(doc) as JsonObject, "Doc")).toThrow(
        expect.objectContaining({ code: "untypable" })
      );
    });
  }

  it("types booleans, boolean arrays and same-shaped struct arrays, naming structs inside elements after the element", () => {
    expect(
      generateEip712Types(
        JSON.parse(
          '{"flag":true,"flags":[true,false],"items":[{"meta":{"k":"v"},"n":"1"},{"meta":{"k":"w"},"n":"2"}],"meta":{"k":"v"}}'
        ) as JsonObject,
        "Doc"
      )
    ).toEqual({
      Doc: [
        { name: "flag", type: "bool" },
        { name: "flags", type: "bool[]" },
        { name: "items", type: "Items[]" },
        { name: "meta", type: "Meta" },
      ],
      Items: [
        { name: "meta", type: "ItemsMeta" },
        { name: "n", type: "string" },
      ],
      ItemsMeta: [{ name: "k", type: "string" }],
      Meta: [{ name: "k", type: "string" }],
    });
  });

  // The draft's own nested example (testNestedDocument) generates the types the draft prints.
  it("generates the draft's types for the draft's testNestedDocument", () => {
    const doc = {
      "@context": ["https://schema.org", "https://w3id.org/security/v2"],
      "@type": "Person",
      data: {
        name: { firstName: "John", lastName: "Doe" },
        job: { jobTitle: "Professor", employer: "University of Waterloo" },
      },
      telephone: "(425) 123-4567",
    };
    expect(generateEip712Types(doc, "Document")).toEqual({
      Document: [
        { name: "@context", type: "string[]" },
        { name: "@type", type: "string" },
        { name: "data", type: "Data" },
        { name: "telephone", type: "string" },
      ],
      Data: [
        { name: "job", type: "Job" },
        { name: "name", type: "Name" },
      ],
      Job: [
        { name: "employer", type: "string" },
        { name: "jobTitle", type: "string" },
      ],
      Name: [
        { name: "firstName", type: "string" },
        { name: "lastName", type: "string" },
      ],
    });
  });
});

// Documents at a resource limit and one past it, for each limit: a root with one-field struct members
// (struct values), a chain of distinctly named structs (depth), and a root with string members
// (fields). Mirror of the Go limitDocs.
function limitDocs(): Record<string, [JsonObject, JsonObject]> {
  const withStructs = (n: number): JsonObject =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${String(i).padStart(2, "0")}`, { v: "x" }]));
  const chain = (depth: number): JsonObject => {
    const doc: JsonObject = { v: "x" };
    let node = doc;
    for (let d = 2; d <= depth; d++) {
      const next: JsonObject = { v: "x" };
      node[`d${d}`] = next;
      node = next;
    }
    return doc;
  };
  const withFields = (n: number): JsonObject =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${String(i).padStart(3, "0")}`, "x"]));
  return {
    "struct values": [withStructs(EIP712_MAX_STRUCT_VALUES - 1), withStructs(EIP712_MAX_STRUCT_VALUES)],
    depth: [chain(EIP712_MAX_DEPTH), chain(EIP712_MAX_DEPTH + 1)],
    fields: [withFields(EIP712_MAX_FIELDS), withFields(EIP712_MAX_FIELDS + 1)],
  };
}

describe("resource limits", () => {
  // Each limit admits a document at the limit and refuses one past it as untypable. The root counts as
  // a struct value. Mirror of TestGenerateTypes_Limits.
  for (const [name, [at, past]] of Object.entries(limitDocs())) {
    it(`${name}: generates at the limit and refuses one past it`, () => {
      expect(() => generateEip712Types(at, "Root")).not.toThrow();
      expect(() => generateEip712Types(past, "Root")).toThrow(Eip712LimitError);
      expect(() => generateEip712Types(past, "Root")).toThrow(expect.objectContaining({ code: "untypable" }));
    });
  }

  // The field limit is checked as each struct is entered, before its members are read: a struct whose
  // fields take the declarations past the limit stops generation, so a member typing would refuse (a
  // number) is never reached. Mirror of TestGenerateTypes_StopsAtTheFieldLimit.
  it("stops at the field limit before reading the struct's members", () => {
    const strings = (n: number): JsonObject =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${String(i).padStart(3, "0")}`, "x"]));
    const root = { ...strings(EIP712_MAX_FIELDS + 1), zz: 1 };
    const nested = { n: strings(EIP712_MAX_FIELDS - 1), zz: 1 };
    for (const doc of [root, nested]) {
      expect(() => generateEip712Types(doc, "Root")).toThrow(Eip712LimitError);
    }
  });

  // Every element of an array of objects counts as a struct value, nested arrays included, while a
  // repeated element declares no fields of its own. Mirror of TestGenerateTypes_RepeatedArrayElements.
  it("counts every repeated array element as a struct value and its fields once", () => {
    const array = (n: number, elem: () => JsonObject) => Array.from({ length: n }, elem);
    const leaf = () => ({ v: "x" });
    const holding = (m: number) => () => ({ sub: array(m, leaf) });
    const tenFields = () => Object.fromEntries(Array.from({ length: 10 }, (_, f) => [`f${f}`, "x"]));
    const cases: [string, JsonObject, boolean][] = [
      ["63 identical objects", { items: array(EIP712_MAX_STRUCT_VALUES - 1, leaf) }, false],
      ["64 identical objects", { items: array(EIP712_MAX_STRUCT_VALUES, leaf) }, true],
      ["7 elements holding 8", { items: array(7, holding(8)) }, false],
      ["8 elements holding 7", { items: array(8, holding(7)) }, true],
      ["60 elements of 10 fields each, then a struct", { items: array(60, tenFields), tail: leaf() }, false],
    ];
    for (const [name, doc, limit] of cases) {
      if (limit) expect(() => generateEip712Types(doc, "Root"), name).toThrow(Eip712LimitError);
      else expect(() => generateEip712Types(doc, "Root"), name).not.toThrow();
    }
  });

  // A later element of an array of objects declares nothing new, so it is held to the first element's
  // field count: one with more members is refused as a different shape before its members are read,
  // here before a number among them is reached. Mirror of
  // TestGenerateTypes_LaterArrayElementHeldToTheFirst.
  it("holds a later array element to the first element's field count", () => {
    const doc = { items: [{ v: "x" }, { v: "x", n: 1 }] };
    expect(() => generateEip712Types(doc, "Root")).toThrow(/differing shapes/);
    expect(() => generateEip712Types(doc, "Root")).not.toThrow(Eip712LimitError);
  });

  // The embedded types are bounded the same way, before any entry is read. Mirror of
  // TestParseTypes_Limits.
  it("bounds the embedded types' entries and fields", () => {
    const entries = (n: number, fieldsEach: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          `T${String(i).padStart(2, "0")}`,
          Array.from({ length: fieldsEach }, (_, f) => ({ name: `f${f}`, type: "string" })),
        ])
      );
    expect(() => parseEip712Types(entries(EIP712_MAX_STRUCT_VALUES, 1))).not.toThrow();
    expect(() => parseEip712Types(entries(EIP712_MAX_STRUCT_VALUES + 1, 1))).toThrow(Eip712LimitError);
    const atFields = entries(EIP712_MAX_FIELDS / 4, 4);
    expect(() => parseEip712Types(atFields)).not.toThrow();
    (atFields.T00 as unknown[]).push({ name: "extra", type: "string" });
    expect(() => parseEip712Types(atFields)).toThrow(Eip712LimitError);
  });

  // Both embedded bounds are checked before any entry is read: past a bound, an entry that is not
  // {name, type} is never reached and the refusal is the limit; within the bounds, the same entry is
  // refused as malformed. Mirror of TestParseTypes_LimitsBeforeEntries.
  it("bounds the embedded types before reading any entry", () => {
    const entries = (n: number, fieldsEach: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          `T${String(i).padStart(2, "0")}`,
          Array.from({ length: fieldsEach }, (_, f) => ({ name: `f${f}`, type: "string" })),
        ])
      );
    const malformed = (types: Record<string, unknown>) => {
      (types.T00 as unknown[])[0] = { name: "f0" };
      return types;
    };
    // EIP712_MAX_FIELDS / 8 entries of 8 fields is at the field limit; one more field is past it, with
    // the entries still within theirs.
    const oneMore = (types: Record<string, unknown>) => {
      (types.T01 as unknown[]).push({ name: "extra", type: "string" });
      return types;
    };
    const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["entries", malformed(entries(EIP712_MAX_STRUCT_VALUES, 1)), malformed(entries(EIP712_MAX_STRUCT_VALUES + 1, 1))],
      ["fields", malformed(entries(EIP712_MAX_FIELDS / 8, 8)), malformed(oneMore(entries(EIP712_MAX_FIELDS / 8, 8)))],
    ];
    for (const [name, within, past] of cases) {
      expect(() => parseEip712Types(past), name).toThrow(Eip712LimitError);
      const err = (() => {
        try {
          parseEip712Types(within);
        } catch (e) {
          return e;
        }
        return undefined;
      })();
      expect(err, name).toBeInstanceOf(Eip712ProofError);
      expect(err, name).not.toBeInstanceOf(Eip712LimitError);
      expect((err as Eip712ProofError).code, name).toBe("shape");
    }
  });
});

describe("verifyEip712Proof", () => {
  // The proof type itself is checked: a proof of another type is refused before anything else is
  // read, though its other members are this profile's. Mirror of TestVerify_RefusesAnotherProofType.
  it("refuses a proof of another type", async () => {
    const { vp, proofOptions } = await inputs();
    const signed = await signEip712Proof(vp, proofOptions, DOMAIN, PRIMARY, new Wallet(throwawayKey(HOLDER_KEY_LABEL)));
    expect(() => verifyEip712Proof(signed, DOMAIN, PRIMARY)).not.toThrow();
    (signed.proof as JsonObject).type = "EcdsaSecp256k1RecoverySignature2020";
    expect(() => verifyEip712Proof(signed, DOMAIN, PRIMARY)).toThrow(expect.objectContaining({ code: "shape" }));
  });
});

describe("signEip712Proof", () => {
  it("refuses proof options that already carry signature material, another type, or a member the verifier refuses", async () => {
    const { vp, proofOptions } = await inputs();
    const wallet = new Wallet(throwawayKey(HOLDER_KEY_LABEL));
    let asked = false;
    const recording = {
      getAddress: () => wallet.address,
      signTypedData: (...args: Parameters<Wallet["signTypedData"]>) => {
        asked = true;
        return wallet.signTypedData(...args);
      },
    };
    for (const extra of [
      { proofValue: "0x00" },
      { eip712: {} },
      { type: "EcdsaSecp256k1RecoverySignature2020" },
      { jws: "eyJhbGciOiJFUzI1NksifQ..c2ln" },
      { canonicalizationHash: "0x00" },
      { eip712Domain: { domain: {} } },
      { nonce: "1" },
    ]) {
      await expect(
        signEip712Proof(vp, { ...proofOptions, ...extra }, DOMAIN, PRIMARY, recording),
        JSON.stringify(Object.keys(extra))
      ).rejects.toThrow(expect.objectContaining({ code: "shape" }));
    }
    expect(asked).toBe(false);
    // Every member the verifier accepts, and nothing else, signs and verifies.
    const signed = await signEip712Proof(vp, proofOptions, DOMAIN, PRIMARY, wallet);
    expect(verifyEip712Proof(signed, DOMAIN, PRIMARY).signer).toBe(wallet.address);
  });

  it("refuses a signer whose answer does not recover its own address", async () => {
    const { vp, proofOptions } = await inputs();
    const wallet = new Wallet(throwawayKey(HOLDER_KEY_LABEL));
    const other = new Wallet(throwawayKey(ISSUER_KEY_LABEL));
    await expect(
      signEip712Proof(vp, proofOptions, DOMAIN, PRIMARY, {
        getAddress: () => wallet.address,
        signTypedData: (d, t, m) => other.signTypedData(d, t, m),
      })
    ).rejects.toThrow(/recovers/);
  });
});
