// The session EIP-712 domain, for the presentation a holder signs to sign in: the
// VerifiablePresentation an authorization service exchanges for a session token. Mirror of the Go
// lib's session_presentation_proof.go.
//
// An EcdsaSecp256k1RecoverySignature2020 proof signs keccak256(proofHash || docHash), a raw 32-byte
// digest. A key behind a policy engine that can read typed data but not a raw digest (a custodial
// or MPC wallet, a browser wallet) signs the typed form instead: the same proof, whose signature is
// over the EIP-712 digest of AtumSessionPresentation{domain, challenge, holder, proofHash, docHash}.
// proofHash and docHash are the two hashes the raw form combines, so the typed form binds exactly
// what the raw form binds. domain, challenge and holder repeat, in plaintext, three values those
// hashes already cover: they are there so a policy can pin the environment and the holder a key may
// sign in for, which it cannot read through a hash. A verifier rebuilds them from the presentation
// it verifies, never from anything the signer supplies.
//
// Like the other Atum domains it carries no chainId, and its verifying contract is a sentinel with
// no code: the last 20 bytes of keccak256("atum.session.v1").
//
// DEPRECATED: this is the version 1 typed form. A session presentation's typed form is now an
// EthereumEip712Signature2021 proof under the same domain at version 2 (eip712-signature-2021.ts:
// SESSION_PRESENTATION_EIP712_DOMAIN, SESSION_PRESENTATION_EIP712_PRIMARY_TYPE), and no verifier in
// these libraries accepts the version 1 form any more. Everything exported here is removed in the
// next major version.

import { getBytes, hexlify, TypedDataEncoder, type TypedDataField } from "ethers";

import { MalformedProofError } from "./errors.js";
import type { TypedProofDigest } from "./payment-request-proof.js";

/** @deprecated The version 1 typed form; use SESSION_PRESENTATION_EIP712_DOMAIN. */
export const SESSION_PRESENTATION_DOMAIN = Object.freeze({
  name: "Atum Session",
  version: "1",
  verifyingContract: "0x98Cb538818A5cc04C5a14B66d3DeB9d768221EdA",
});

/** @deprecated The version 1 typed form's struct; use SESSION_PRESENTATION_EIP712_PRIMARY_TYPE. */
export const SESSION_PRESENTATION_PRIMARY_TYPE = "AtumSessionPresentation";

/** @deprecated The version 1 typed form's struct. */
export const SESSION_PRESENTATION_TYPES: Record<string, TypedDataField[]> = Object.freeze({
  AtumSessionPresentation: [
    { name: "domain", type: "string" },
    { name: "challenge", type: "string" },
    { name: "holder", type: "string" },
    { name: "proofHash", type: "bytes32" },
    { name: "docHash", type: "bytes32" },
  ],
}) as Record<string, TypedDataField[]>;

/** @deprecated What a key was asked to sign for the version 1 typed form. */
export interface SessionPresentationTypedData {
  domain: { name: string; version: string; verifyingContract: string };
  types: Record<string, TypedDataField[]>;
  primaryType: typeof SESSION_PRESENTATION_PRIMARY_TYPE;
  message: { domain: string; challenge: string; holder: string; proofHash: string; docHash: string };
}

function bytes32(value: Uint8Array, field: string): string {
  if (!(value instanceof Uint8Array) || value.length !== 32) {
    throw new MalformedProofError(
      `${SESSION_PRESENTATION_PRIMARY_TYPE}: ${field} must be 32 bytes, got ${value?.length}`
    );
  }
  return hexlify(value);
}

/**
 * The typed data a key signs for a session presentation. domain is the proof's domain, challenge
 * its challenge (the nonce the presentation answers) and holder the presentation's holder DID,
 * each exactly as the presentation carries it.
 *
 * @deprecated The version 1 typed form, which no verifier accepts any more; the typed form is an
 * EthereumEip712Signature2021 proof (signEip712Proof).
 */
export function sessionPresentationTypedData(
  domain: string,
  challenge: string,
  holder: string,
  proofHash: Uint8Array,
  docHash: Uint8Array
): SessionPresentationTypedData {
  return {
    domain: { ...SESSION_PRESENTATION_DOMAIN },
    types: Object.fromEntries(
      Object.entries(SESSION_PRESENTATION_TYPES).map(([k, v]) => [k, v.map((f) => ({ ...f }))])
    ),
    primaryType: SESSION_PRESENTATION_PRIMARY_TYPE,
    message: {
      domain,
      challenge,
      holder,
      proofHash: bytes32(proofHash, "proofHash"),
      docHash: bytes32(docHash, "docHash"),
    },
  };
}

/**
 * The EIP-712 digest of AtumSessionPresentation{domain, challenge, holder, proofHash, docHash}.
 *
 * @deprecated The version 1 typed form, which no verifier accepts any more.
 */
export function sessionPresentationTypedDigest(
  domain: string,
  challenge: string,
  holder: string,
  proofHash: Uint8Array,
  docHash: Uint8Array
): Uint8Array {
  const request = sessionPresentationTypedData(domain, challenge, holder, proofHash, docHash);
  return getBytes(TypedDataEncoder.hash(request.domain, request.types, request.message));
}

/**
 * The session typed form as a TypedProofDigest, bound to one presentation's domain, challenge and holder.
 *
 * @deprecated No verifier tries the version 1 typed form any more, and nothing may try it by trial
 * recovery: the typed form is an EthereumEip712Signature2021 proof, selected by its proof type.
 */
export function sessionPresentationTypedProofDigest(
  domain: string,
  challenge: string,
  holder: string
): TypedProofDigest {
  return (proofHash, docHash) => sessionPresentationTypedDigest(domain, challenge, holder, proofHash, docHash);
}

/**
 * The EIP-712 domain separator of the version 1 session domain.
 *
 * @deprecated Use eip712DomainSeparator(SESSION_PRESENTATION_EIP712_DOMAIN).
 */
export function sessionPresentationDomainSeparator(): Uint8Array {
  return getBytes(TypedDataEncoder.hashDomain({ ...SESSION_PRESENTATION_DOMAIN }));
}
