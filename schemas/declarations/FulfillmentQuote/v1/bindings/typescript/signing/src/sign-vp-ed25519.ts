// W3C Data Integrity signer for a FulfillmentQuoteEnvelope under the
// Ed25519Signature2020 cryptosuite. Sibling to sign-vp.ts (which handles
// EcdsaSecp256k1RecoverySignature2020): doc/proof canonicalization is
// identical (hashQuote with keepVerifiableCredential: true), only the
// hash and signature primitives differ.

import nacl from "tweetnacl";

import { ed25519ProofMessage, encodeEd25519ProofValue } from "@atum-labs/ld-data-integrity";

import {
  assertDeclarationContextSupplied,
  ED25519_2020_CONTEXT_URL,
  FULFILLMENT_QUOTE_ENVELOPE_CONTEXT_URL,
  W3C_VC_V1_CONTEXT_URL,
} from "./canonicalize.js";
import { hashQuote } from "./hash.js";
import { assertCredentialProofsDefined } from "./sign-guards.js";
import type {
  FulfillmentQuoteEnvelope,
  VerifiableCredential,
} from "@atum-labs/schema-declarations/FulfillmentQuoteEnvelope/v1/bindings/typescript";

interface VPEd25519ProofOptions {
  type: "Ed25519Signature2020";
  created: string;
  verificationMethod: string;
  proofPurpose: "authentication";
  challenge: string;
  domain: string;
}

interface VPEd25519DataIntegrityProof extends VPEd25519ProofOptions {
  // Multibase z-base58btc-encoded 64-byte ed25519 signature. Matches
  // the FQ ed25519 signer's encoding; verifier and Go twin agree on
  // this prefix.
  proofValue: string;
}

export interface SignedFulfillmentQuoteEnvelopeEd25519
  extends Omit<
    FulfillmentQuoteEnvelope,
    "proof" | "verifiableCredential" | "@context" | "type"
  > {
  "@context": string[];
  type: string[];
  verifiableCredential: VerifiableCredential[];
  proof: VPEd25519DataIntegrityProof;
}

export interface SignVPEd25519Options {
  // did:pkh URI of the entity presenting the credentials. MUST match
  // the recovered signer of the inner FulfillmentQuote.
  holder: string;
  // Full DID URL identifying the signing key, embedded into
  // proof.verificationMethod. Solana callers pass
  // did:pkh:solana:NETWORK:base58pubkey#blockchainAccountId.
  verificationMethod: string;
  // Replay binding to the bid: verifier requires this to equal the
  // bid's request_id.
  challenge: string;
  // Replay binding to the verifier service identifier.
  domain: string;
  // ISO 8601 timestamp; defaults to now.
  created?: string;
  // Declaration-type binding — see the secp256k1 signVP's
  // SignVPOptions.declarationType. When set, appended to the signed `type`
  // array (covered by the holder signature via the rdf:type n-quad). Mirror
  // of the Go SignVPEd25519Options.DeclarationType; keep the two in lock-step.
  declarationType?: string;
  // Overrides the declaration context URL in the envelope body +
  // proof. Empty uses the FulfillmentQuoteEnvelope URL; a PRE producer passes
  // the PaymentRequestEnvelope URL. Mirror of signVP / Go EnvelopeContextURL.
  envelopeContextUrl?: string;
  // Per-call loader overlay (URL → parsed context) for a non-FQE
  // declaration context; REQUIRED when envelopeContextUrl is a URL the shared
  // loader doesn't know. Mirror of Go ExtraEnvelopeContexts.
  extraEnvelopeContexts?: Record<string, unknown>;
  // Signs ed25519ProofMessage(signingInput) instead of the raw signingInput.
  // Verifiers accept both. Default false.
  textProof?: boolean;
}

// Signs the 64-byte Ed25519 signature over `message`. A holder whose key sits in a KMS, an HSM
// or a wallet implements this over its own signing call, so the key never enters this process.
export interface VPEd25519MessageSigner {
  signMessage(message: Uint8Array): Promise<Uint8Array> | Uint8Array;
}

// signVPEd25519 builds a W3C VerifiablePresentation around the supplied
// VCs, canonicalizes doc + proof options, hashes each with SHA-256, and
// signs proofHash || docHash with ed25519. Returns the envelope with a
// multibase z-base58btc proofValue.
//
// secretKey is the 64-byte ed25519 secret key (Solana Keypair.secretKey
// form). A 32-byte seed alone is rejected. Retained for existing callers and
// implemented over the signer path, so both emit identical bytes.
export async function signVPEd25519(
  verifiableCredentials: VerifiableCredential[],
  secretKey: Uint8Array,
  options: SignVPEd25519Options
): Promise<SignedFulfillmentQuoteEnvelopeEd25519> {
  if (secretKey.length !== 64) {
    throw new Error(
      `Ed25519 secretKey must be 64 bytes (got ${secretKey.length}); pass the full Solana Keypair secret`
    );
  }
  assertEd25519PublicHalf(secretKey);
  return signVPEd25519WithSigner(
    verifiableCredentials,
    { signMessage: (message) => nacl.sign.detached(message, secretKey) },
    options
  );
}

// nacl signs with the seed and the stored public half without checking that they belong together,
// so a mismatched key would sign a proof no verifier accepts.
export function assertEd25519PublicHalf(secretKey: Uint8Array): void {
  const derived = nacl.sign.keyPair.fromSeed(secretKey.subarray(0, 32)).publicKey;
  if (!nacl.verify(derived, secretKey.subarray(32))) {
    throw new Error("Ed25519 secretKey: its last 32 bytes are not the public key of its seed");
  }
}

// signVPEd25519WithSigner is signVPEd25519 with the signature produced by
// `signer`, which is handed the exact bytes the proof covers: the raw
// signingInput, or its ed25519ProofMessage text when `textProof` is set.
export async function signVPEd25519WithSigner(
  verifiableCredentials: VerifiableCredential[],
  signer: VPEd25519MessageSigner,
  options: SignVPEd25519Options
): Promise<SignedFulfillmentQuoteEnvelopeEd25519> {
  if (verifiableCredentials.length === 0) {
    throw new Error(
      "signVPEd25519: verifiableCredentials must contain at least one credential"
    );
  }
  if (!signer || typeof signer.signMessage !== "function") {
    throw new Error("signVPEd25519WithSigner: signer must implement signMessage");
  }
  if (!options.holder) {
    throw new Error("SignVPEd25519Options.holder is required");
  }
  if (!options.verificationMethod) {
    throw new Error("SignVPEd25519Options.verificationMethod is required");
  }
  if (!options.challenge) {
    throw new Error("SignVPEd25519Options.challenge is required");
  }
  if (!options.domain) {
    throw new Error("SignVPEd25519Options.domain is required");
  }
  assertCredentialProofsDefined(verifiableCredentials, ED25519_2020_CONTEXT_URL);

  const proofOptions: VPEd25519ProofOptions = {
    type: "Ed25519Signature2020",
    created: options.created ?? new Date().toISOString(),
    verificationMethod: options.verificationMethod,
    proofPurpose: "authentication",
    challenge: options.challenge,
    domain: options.domain,
  };

  // Declaration context for both body + proof; defaults to FQE,
  // overridden by a PRE producer (with extraEnvelopeContexts supplying the
  // parsed PRE context so the URL resolves on the loader).
  const envelopeContextUrl =
    options.envelopeContextUrl ?? FULFILLMENT_QUOTE_ENVELOPE_CONTEXT_URL;

  // Fail loudly rather than silently mint an unbound VP when a non-FQE
  // declaration type is requested without its declaration context.
  assertDeclarationContextSupplied(
    options.declarationType,
    envelopeContextUrl,
    options.extraEnvelopeContexts,
  );

  const vpBody = {
    "@context": [
      W3C_VC_V1_CONTEXT_URL,
      envelopeContextUrl,
      ED25519_2020_CONTEXT_URL,
    ],
    type: options.declarationType
      ? ["VerifiablePresentation", options.declarationType]
      : ["VerifiablePresentation"],
    holder: options.holder,
    verifiableCredential: verifiableCredentials,
  };

  const { signingInput } = await hashQuote(vpBody as Record<string, unknown>, {
    cryptosuite: "Ed25519Signature2020",
    proofOptions,
    keepVerifiableCredential: true,
    extraEnvelopeContexts: options.extraEnvelopeContexts,
    // See sign-vp.ts for the rationale: cryptosuite alone doesn't bind
    // challenge / domain; envelope context provides those terms.
    proofContext: [envelopeContextUrl, ED25519_2020_CONTEXT_URL],
  });

  const signature = await signer.signMessage(
    options.textProof === true ? ed25519ProofMessage(signingInput) : signingInput
  );
  // By tag, not instanceof: a signer in another realm returns its own Uint8Array (or a Buffer).
  const tag = Object.prototype.toString.call(signature).slice(8, -1);
  if (!ArrayBuffer.isView(signature) || tag !== "Uint8Array" || signature.length !== 64) {
    throw new Error(
      `expected 64-byte ed25519 signature as a Uint8Array, got ${tag === "Uint8Array" ? `${signature.length} bytes` : tag}`
    );
  }
  const proofValue = encodeEd25519ProofValue(signature);

  return {
    ...vpBody,
    proof: { ...proofOptions, proofValue },
  };
}
