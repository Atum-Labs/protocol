// W3C Data Integrity signer for a FulfillmentQuoteEnvelope under the
// EcdsaSecp256k1RecoverySignature2020 cryptosuite. Co-located with the
// FulfillmentQuote signer because the LD canonicalization, hash
// construction (hashQuote), and detached-JWS primitives are shared
// infrastructure — a new envelope-only package would be ~95% copy of
// what already exists.
//
// VP semantics diverge from FQ in three places:
//   1. @context is a VC-v1 + envelope + cryptosuite triple, not a
//      schema + cryptosuite pair.
//   2. The signed body MUST retain its verifiableCredential array
//      (the array IS the payload being attested); hashQuote is invoked
//      with keepVerifiableCredential: true.
//   3. proof.proofPurpose is "authentication" and the proof block carries
//      challenge + domain fields that bind the VP to a specific request
//      and verifier service (replay defense per W3C VC §5.6).
//
// LAYERED THREAT MODEL (the contract this signer pins):
//
// The VP holder's signature binds WHO is presenting WHICH VCs — by
// IDENTITY (id / issuer / issuanceDate / type:VerifiableCredential +
// inner proof block). It does NOT bind the VC's claim VALUES
// (credentialSubject.* beyond `id`, custom VC types like
// `KnownToAtumVerifiableCredential`, or any term not in the active
// JSON-LD context). With `safe: false` in canonicalize.ts, jsonld
// silently drops unmapped terms; this is intentional and a property of
// the layered W3C VC model — the VC ISSUER's signature is what binds
// claim values, and per-VC issuer-proof verification at the verifier
// layer is the gate that re-verifies them. The VP holder doesn't
// re-sign claims they didn't originate.
//
// Once the issuer's published credential context is vendored into
// LOCAL_CONTEXTS, claim terms WILL resolve and the VP signature
// WILL also cover them — at that point the test in sign-vp.test.ts
// pinning "claim mutations do NOT change the VP signature" inverts
// (becomes "claim mutations DO change the VP signature") and the
// inversion is the operational signal that the context vendoring
// landed correctly.

import { SigningKey, getBytes } from "ethers";
import {
  checkCanonicalizable,
  EIP712_SIGNATURE_2021_SUITE_CONTEXT_URL,
  ETHEREUM_EIP712_SIGNATURE_2021,
  PAYMENT_REQUEST_ENVELOPE_TYPE,
  paymentRequestEnvelopeProofTypedData,
  SESSION_PRESENTATION_EIP712_DOMAIN,
  SESSION_PRESENTATION_EIP712_PRIMARY_TYPE,
  signEip712Proof,
  signTypedProof,
  type Eip712Types,
  type TypedDataSigner,
} from "@atum-labs/ld-data-integrity";
import { FULFILLMENT_QUOTE_ENVELOPE_CONTEXT_URL, W3C_VC_V1_CONTEXT_URL } from "./canonicalize.js";
import type { HashResult } from "./hash.js";
import { prepareVPHashes, type VPProofOptions } from "./prepare-vp.js";
import { SESSION_VERIFICATION_METHOD_FRAGMENT } from "./verify-vp.js";
import type {
  FulfillmentQuoteEnvelope,
  VerifiableCredential,
} from "@atum-labs/schema-declarations/FulfillmentQuoteEnvelope/v1/bindings/typescript";

interface VPDataIntegrityProofWithJws extends VPProofOptions {
  jws: string;
}

// SignedFulfillmentQuoteEnvelope relaxes the schema's tuple-typed
// verifiableCredential ([VC, ...VC[]]) to a plain array for ergonomic
// construction; the runtime guard in signVP enforces length >= 1.
export interface SignedFulfillmentQuoteEnvelope
  extends Omit<
    FulfillmentQuoteEnvelope,
    "proof" | "verifiableCredential" | "@context" | "type"
  > {
  "@context": string[];
  type: string[];
  verifiableCredential: VerifiableCredential[];
  proof: VPDataIntegrityProofWithJws;
}

/**
 * A session presentation signed as an EthereumEip712Signature2021 proof: the presentation itself is
 * the EIP-712 message, and the proof carries the signature as proofValue and the domain, types and
 * primary type as eip712.
 */
export interface SignedEip712SessionPresentation {
  "@context": string[];
  type: string[];
  holder: string;
  verifiableCredential: VerifiableCredential[];
  proof: {
    type: typeof ETHEREUM_EIP712_SIGNATURE_2021;
    created: string;
    verificationMethod: string;
    proofPurpose: "authentication";
    challenge: string;
    domain: string;
    /** 0x and 130 lowercase hex digits: r || s || v, v 27 or 28. */
    proofValue: string;
    eip712: {
      domain: { name: string; version: string; verifyingContract: string };
      types: Eip712Types;
      primaryType: typeof SESSION_PRESENTATION_EIP712_PRIMARY_TYPE;
    };
  };
}

export interface SignVPOptions {
  // did:pkh URI of the entity presenting the credentials. MUST match
  // the recovered signer of the inner FulfillmentQuote — verifier
  // asserts this equality after recovering both signatures.
  holder: string;
  // Full DID URL identifying the signing key, embedded into
  // proof.verificationMethod (e.g. did:pkh:eip155:1:0x..#blockchainAccountId).
  verificationMethod: string;
  // Replay binding to the bid: verifier requires this to equal the
  // bid's request_id.
  challenge: string;
  // Replay binding to the verifier service identifier (e.g.
  // did:web:settler.atum.network).
  domain: string;
  // ISO 8601 timestamp; defaults to now. Surface knob primarily for
  // fixture pinning and deterministic tests.
  created?: string;
  // When set, appended to the signed envelope's `type` array (e.g.
  // "FulfillmentQuoteEnvelope"). The declaration term is
  // type-mapped in the declaration context (@type:@id), so it emits an
  // rdf:type n-quad and is COVERED BY THE SIGNATURE — binding the envelope
  // kind into the proof so a verifier can reject a relabeled envelope.
  // Empty preserves the earlier wire shape exactly. Mirror of the Go
  // SignVPOptions.DeclarationType field; the two signers MUST stay in
  // lock-step or the cross-language VP conformance suite breaks.
  declarationType?: string;
  // Overrides the declaration context URL written into the
  // envelope's top-level @context AND the proof block. Empty uses the
  // FulfillmentQuoteEnvelope URL (the default — settler side). A
  // PaymentRequestEnvelope (PRE) producer passes the PRE context URL so
  // the originator-side envelope carries its own declaration context.
  // Mirror of Go SignVPOptions.EnvelopeContextURL.
  envelopeContextUrl?: string;
  // Overlays additional context URL → parsed-content pairs onto
  // the loader for the sign-time canonicalization. REQUIRED when
  // envelopeContextUrl is a non-FQE URL the shared loader doesn't know (the
  // PRE URL) — without it canonicalization fails closed at sign time.
  // Omitted for the default FQE path. Mirror of Go
  // SignVPOptions.ExtraEnvelopeContexts.
  extraEnvelopeContexts?: Record<string, unknown>;
}

// signVP builds a W3C VerifiablePresentation around the supplied VCs,
// canonicalizes the document + proof options under the FulfillmentQuote
// envelope cryptosuite, and signs the resulting keccak256(proofHash ||
// docHash) digest with secp256k1. Returns the wire-shape envelope with
// a detached ES256K-R JWS in proof.jws.
//
// Holder/key relationship: the caller is responsible for ensuring the
// privateKey corresponds to options.holder and options.verificationMethod
// — signVP does NOT derive these. The verifier checks consistency.
/**
 * Signs a 32-byte digest with the holder's secp256k1 key.
 *
 * The envelope signer takes this rather than a private key so a holder whose key sits in a KMS,
 * an HSM, or a custodial provider can sign without the key entering this process. A hex key
 * would also force raw key material into a string that cannot be zeroized and is copied on
 * assignment. Mirrors the Go half's lddataintegrity.Secp256k1Signer.
 *
 * Returns 65 bytes of `r || s || v` with **v ∈ {0, 1}** — the raw recovery id. The +27
 * alignment the W3C suite expects is applied once here, and a signature whose v is already 27
 * or 28 is REFUSED: applying it twice recovers a different address, producing an envelope that
 * verifies as somebody else.
 */
export interface VPDigestSigner {
  signDigest(digest: Uint8Array): Promise<Uint8Array> | Uint8Array;
}

export async function signVP(
  verifiableCredentials: VerifiableCredential[],
  privateKey: string,
  options: SignVPOptions
): Promise<SignedFulfillmentQuoteEnvelope> {
  // Retained for existing callers and implemented over the signer path, so both emit identical
  // bytes. Prefer signVPWithSigner.
  return signVPWithSigner(
    verifiableCredentials,
    { signDigest: (digest) => {
        const sig = new SigningKey(privateKey).sign(digest);
        const out = new Uint8Array(65);
        out.set(getBytes(sig.r), 0);
        out.set(getBytes(sig.s), 32);
        out[64] = sig.yParity;
        return out;
      } },
    options
  );
}

/**
 * Signs a VerifiablePresentation envelope with an injected signer, so the key never reaches
 * this library.
 */
export async function signVPWithSigner(
  verifiableCredentials: VerifiableCredential[],
  signer: VPDigestSigner,
  options: SignVPOptions
): Promise<SignedFulfillmentQuoteEnvelope> {
  if (!signer || typeof signer.signDigest !== "function") {
    throw new Error("signVPWithSigner: signer must implement signDigest");
  }
  return signVPWith(verifiableCredentials, options, async (hashes) =>
    normalizeVPRecoveryByte(await signer.signDigest(hashes.signingInput))
  );
}

/**
 * Signs a PaymentRequestEnvelope's holder proof in the typed form a payer's wallet produces: the
 * signer is asked for an EIP-712 signature over PaymentRequestEnvelopeProof{proofHash, docHash}
 * (`paymentRequestEnvelopeProofTypedData`), the two hashes whose keccak256(proofHash || docHash)
 * the raw form signs, so the challenge, domain, holder and credentials are bound exactly as they
 * are there. The proof options and the wire shape are the raw form's. verifyVP accepts it under
 * `acceptPaymentRequestEnvelopeTypedProof`.
 *
 * Only a PaymentRequestEnvelope is signed this way, so `options.declarationType` must name it.
 * Pass a browser wallet as an ethers `JsonRpcSigner` (eth_signTypedData_v4), or anything with the
 * same `getAddress` and `signTypedData`; its address must be the holder's. Mirrors the Go half's
 * SignVPTypedWithSigner.
 */
export async function signVPWithTypedDataSigner(
  verifiableCredentials: VerifiableCredential[],
  signer: TypedDataSigner,
  options: SignVPOptions
): Promise<SignedFulfillmentQuoteEnvelope> {
  if (!signer || typeof signer.signTypedData !== "function" || typeof signer.getAddress !== "function") {
    throw new Error("signVPWithTypedDataSigner: signer must implement getAddress and signTypedData");
  }
  if (options.declarationType !== PAYMENT_REQUEST_ENVELOPE_TYPE) {
    throw new Error(
      `signVPWithTypedDataSigner: the typed holder proof is a ${PAYMENT_REQUEST_ENVELOPE_TYPE}'s; declarationType is ${JSON.stringify(options.declarationType)}`
    );
  }
  return signVPWith(verifiableCredentials, options, async (hashes) => {
    const { signature } = await signTypedProof(
      signer,
      paymentRequestEnvelopeProofTypedData(hashes.proofHash, hashes.docHash)
    );
    return signature;
  });
}

/**
 * Signs a session presentation, the undeclared VerifiablePresentation an authorization service
 * exchanges for a session token, in the typed form a key behind a typed-data policy signs: an
 * EthereumEip712Signature2021 proof. The presentation itself is the EIP-712 message, under the
 * "Atum Session" domain at version 2 and the VerifiablePresentation primary type, so a wallet or a
 * policy engine reads the holder, the proof's domain and challenge, and the credentials themselves.
 * The signer is asked for eth_signTypedData_v4 over the types generated from the presentation; the
 * proof carries its answer as proofValue and the domain, types and primary type as eip712. The
 * presentation's @context is exactly the W3C credentials, FulfillmentQuoteEnvelope and suite
 * contexts, so `options.envelopeContextUrl` must be unset or FulfillmentQuoteEnvelope's. verifyVP
 * accepts it under `acceptSessionPresentationTypedProof`.
 *
 * The signer must be the holder's key: verifyVP binds the recovered signer to the holder, and
 * `options.verificationMethod` must be `options.holder` followed by `#blockchainAccountId`. Its answer
 * must recover its own address. Every credential must have the same shape, since an EIP-712 array
 * holds one struct type: a set mixing shapes is refused before the signer is asked
 * (`Eip712ProofError`, code `untypable`). In practice the presentation carries the Known to Atum
 * credential alone. A presentation the canonicalization admission check refuses (an `@id` or other
 * JSON-LD keyword as a member, a blank-node label, nesting past the depth budget) is refused too,
 * before the signer is asked (`AdmissionError`), since verifyVP refuses it. A session presentation declares no type, so
 * `options.declarationType` must be unset, and `options.extraEnvelopeContexts` is not read: no
 * JSON-LD processing is involved in this signature. Mirrors the Go half's
 * SignSessionPresentationTyped, byte for byte.
 */
export async function signSessionPresentationWithTypedDataSigner(
  verifiableCredentials: VerifiableCredential[],
  signer: TypedDataSigner,
  options: SignVPOptions
): Promise<SignedEip712SessionPresentation> {
  if (!signer || typeof signer.signTypedData !== "function" || typeof signer.getAddress !== "function") {
    throw new Error("signSessionPresentationWithTypedDataSigner: signer must implement getAddress and signTypedData");
  }
  if (options.declarationType !== undefined && options.declarationType !== "") {
    throw new Error(
      `signSessionPresentationWithTypedDataSigner: a session presentation declares no type; declarationType is ${JSON.stringify(options.declarationType)}`
    );
  }
  // A copy, because the signature may take a while: a credential edited before it comes back would
  // no longer be the one it covers. Copied as JSON, as prepareVP copies it.
  const credentials = JSON.parse(JSON.stringify(verifiableCredentials)) as VerifiableCredential[];
  if (credentials.length === 0) {
    throw new Error("signVP: verifiableCredentials must contain at least one credential");
  }
  for (const field of ["holder", "verificationMethod", "challenge", "domain"] as const) {
    if (!options[field]) throw new Error(`SignVPOptions.${field} is required`);
  }
  // verifyVP requires the holder's own verification method, exactly.
  const wantVerificationMethod = `${options.holder}${SESSION_VERIFICATION_METHOD_FRAGMENT}`;
  if (options.verificationMethod !== wantVerificationMethod) {
    throw new Error(
      `signSessionPresentationWithTypedDataSigner: a session presentation's verificationMethod is the holder's ${JSON.stringify(wantVerificationMethod)}; verificationMethod is ${JSON.stringify(options.verificationMethod)}`
    );
  }
  // A session presentation's @context is fixed (verifyVP refuses any other), so the only envelope
  // context it takes is FulfillmentQuoteEnvelope's.
  if (options.envelopeContextUrl !== undefined && options.envelopeContextUrl !== FULFILLMENT_QUOTE_ENVELOPE_CONTEXT_URL) {
    throw new Error(
      `signSessionPresentationWithTypedDataSigner: a session presentation's envelope context is ${FULFILLMENT_QUOTE_ENVELOPE_CONTEXT_URL}; envelopeContextUrl is ${JSON.stringify(options.envelopeContextUrl)}`
    );
  }
  const body = {
    "@context": [W3C_VC_V1_CONTEXT_URL, FULFILLMENT_QUOTE_ENVELOPE_CONTEXT_URL, EIP712_SIGNATURE_2021_SUITE_CONTEXT_URL],
    type: ["VerifiablePresentation"],
    holder: options.holder,
    verifiableCredential: credentials,
  };
  // verifyVP runs the canonicalization admission check on the presentation without its proof, which
  // is exactly body: refuse here what it would refuse, before the signer is asked.
  checkCanonicalizable(body);
  const signed = await signEip712Proof(
    body as unknown as Record<string, unknown>,
    {
      type: ETHEREUM_EIP712_SIGNATURE_2021,
      created: options.created ?? new Date().toISOString(),
      verificationMethod: options.verificationMethod,
      proofPurpose: "authentication",
      challenge: options.challenge,
      domain: options.domain,
    },
    SESSION_PRESENTATION_EIP712_DOMAIN,
    SESSION_PRESENTATION_EIP712_PRIMARY_TYPE,
    signer
  );
  return signed as unknown as SignedEip712SessionPresentation;
}

// signVPWith is the core every form shares: it prepares the envelope, and `signature` returns the
// 65-byte r || s || v, v 27 or 28, over whichever digest of its hashes the form signs.
async function signVPWith(
  verifiableCredentials: VerifiableCredential[],
  options: SignVPOptions,
  signature: (hashes: HashResult) => Promise<Uint8Array>
): Promise<SignedFulfillmentQuoteEnvelope> {
  const { hashes, assemble } = await prepareVPHashes(verifiableCredentials, options);
  return assemble(await signature(hashes));
}

// normalizeVPRecoveryByte enforces the VPDigestSigner contract and applies the W3C
// secp256k1recovery alignment exactly once. Fails closed on a v that is already 27 or 28: a
// signer that pre-applied it would otherwise have it applied twice, and the envelope would
// recover a DIFFERENT holder — one that verifies as somebody else. The Go half rejects the
// same condition.
function normalizeVPRecoveryByte(raw: Uint8Array): Uint8Array {
  if (!(raw instanceof Uint8Array)) {
    throw new Error("signVP: signer returned a non-Uint8Array signature");
  }
  if (raw.length !== 65) {
    throw new Error(`signVP: signer returned ${raw.length} bytes, want 65 (r || s || v)`);
  }
  if (raw[64] > 1) {
    throw new Error(
      `signVP: signer returned v=${raw[64]}, want 0 or 1 (must not pre-apply the +27 alignment)`
    );
  }
  const out = Uint8Array.from(raw);
  out[64] = raw[64] + 27;
  return out;
}
