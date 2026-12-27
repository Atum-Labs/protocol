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

import { getBytes, hexlify, TypedDataEncoder, type TypedDataField } from "ethers";

import { MalformedProofError } from "./errors.js";
import type { TypedProofDigest } from "./payment-request-proof.js";

export const SESSION_PRESENTATION_DOMAIN = Object.freeze({
  name: "Atum Session",
  version: "1",
  verifyingContract: "0x98Cb538818A5cc04C5a14B66d3DeB9d768221EdA",
});

/** The session presentation's primary type. */
export const SESSION_PRESENTATION_PRIMARY_TYPE = "AtumSessionPresentation";

/** The session presentation's typed struct. */
export const SESSION_PRESENTATION_TYPES: Record<string, TypedDataField[]> = Object.freeze({
  AtumSessionPresentation: [
    { name: "domain", type: "string" },
    { name: "challenge", type: "string" },
    { name: "holder", type: "string" },
    { name: "proofHash", type: "bytes32" },
    { name: "docHash", type: "bytes32" },
  ],
}) as Record<string, TypedDataField[]>;

/** What a key is asked to sign for a session presentation: eth_signTypedData_v4's request. */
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

/** The EIP-712 digest of AtumSessionPresentation{domain, challenge, holder, proofHash, docHash}. */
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

/** The session typed form as a TypedProofDigest, bound to one presentation's domain, challenge and holder. */
export function sessionPresentationTypedProofDigest(
  domain: string,
  challenge: string,
  holder: string
): TypedProofDigest {
  return (proofHash, docHash) => sessionPresentationTypedDigest(domain, challenge, holder, proofHash, docHash);
}

/** The EIP-712 domain separator of the session domain. */
export function sessionPresentationDomainSeparator(): Uint8Array {
  return getBytes(TypedDataEncoder.hashDomain({ ...SESSION_PRESENTATION_DOMAIN }));
}
