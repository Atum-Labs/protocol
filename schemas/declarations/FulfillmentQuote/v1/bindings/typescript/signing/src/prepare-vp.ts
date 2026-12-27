// The presentation signer without the key: prepareVP builds and hashes the envelope signVP would
// sign, whoever holds the holder's key signs the digest, and assemble writes proof.jws. sign-vp.ts
// is built on it, so the two can't drift. Mirror of the Go half's prepare_vp.go.

import {
  MalformedProofError,
  parseSecp256k1JWS,
  recoverSecp256k1Signer,
  secp256k1ProofJWS,
} from "@atum-labs/ld-data-integrity";
import {
  assertDeclarationContextSupplied,
  FULFILLMENT_QUOTE_ENVELOPE_CONTEXT_URL,
  SECP256K1_RECOVERY_CONTEXT_URL,
  W3C_VC_V1_CONTEXT_URL,
} from "./canonicalize.js";
import { hashQuote, type HashResult } from "./hash.js";
import { assertCredentialProofsDefined } from "./sign-guards.js";
import type { SignedFulfillmentQuoteEnvelope, SignVPOptions } from "./sign-vp.js";
import { matchesSecp256k1DID } from "./verify-vp.js";
import type { VerifiableCredential } from "@atum-labs/schema-declarations/FulfillmentQuoteEnvelope/v1/bindings/typescript";

export interface VPProofOptions {
  type: "EcdsaSecp256k1RecoverySignature2020";
  created: string;
  verificationMethod: string;
  proofPurpose: "authentication";
  challenge: string;
  domain: string;
}

/** A holder's envelope complete but for the signature. */
export interface PreparedVP {
  /**
   * The 32-byte digest the holder signs: keccak256(proofHash || docHash). It is signed as is,
   * without hashing it again or adding a message prefix.
   */
  signingInput: Uint8Array;
  /**
   * The envelope without `proof.jws`, the one member the holder's signature adds. Finishing it
   * without `assemble` skips the signer check, so verify the result with verifyVP.
   */
  unsigned: Omit<SignedFulfillmentQuoteEnvelope, "proof"> & { proof: VPProofOptions };
  /**
   * The signed envelope, from the holder's 65-byte `r || s || v` over `signingInput`, with v as 0
   * or 1 or as 27 or 28. A signature the holder didn't make over `signingInput` is refused: one by
   * another key, over another digest, or over a prefixed message.
   */
  assemble(signature: Uint8Array): SignedFulfillmentQuoteEnvelope;
}

/**
 * Builds the envelope signVP would sign for the same credentials and options, without a key.
 *
 * It is for a holder that can sign a raw 32-byte digest, such as a local key, a KMS or a custodian.
 * A browser wallet can't: it signs the typed form instead, with signVPWithTypedDataSigner, and
 * `assemble` refuses that form.
 */
export async function prepareVP(
  verifiableCredentials: VerifiableCredential[],
  options: SignVPOptions
): Promise<PreparedVP> {
  const { holder } = options;
  const { hashes, unsigned, assemble } = await prepareVPHashes(verifiableCredentials, options);
  return {
    signingInput: Uint8Array.from(hashes.signingInput),
    unsigned,
    assemble: (signature) => {
      // Recover from the JWS, as a verifier will: it carries the signature in its low-s form.
      const written = parseSecp256k1JWS(secp256k1ProofJWS(signature)).signature;
      const signer = recoverSecp256k1Signer(hashes.signingInput, written);
      if (!matchesSecp256k1DID(signer, holder)) {
        throw new MalformedProofError(
          `prepareVP: the signature must be the holder's over signingInput, with no message prefix: ` +
            `recovered ${signer}, holder ${holder} (VP signer/holder mismatch)`
        );
      }
      return assemble(signature);
    },
  };
}

// prepareVPHashes also gives the two hashes, which the typed forms sign another digest of. That is
// why its assemble doesn't check the signer.
export async function prepareVPHashes(
  verifiableCredentials: VerifiableCredential[],
  options: SignVPOptions
): Promise<Omit<PreparedVP, "signingInput"> & { hashes: HashResult }> {
  // A copy, because the signature may take a while: a credential edited before it comes back would
  // no longer be the one it covers. Each document returned below gets its own copy too. Copied as
  // JSON, because structuredClone throws on a proxy, which is how Vue and MobX hold their state.
  const credentials = JSON.parse(JSON.stringify(verifiableCredentials)) as VerifiableCredential[];
  if (credentials.length === 0) {
    throw new Error(
      "signVP: verifiableCredentials must contain at least one credential"
    );
  }
  if (!options.holder) {
    throw new Error("SignVPOptions.holder is required");
  }
  if (!options.verificationMethod) {
    throw new Error("SignVPOptions.verificationMethod is required");
  }
  if (!options.challenge) {
    throw new Error("SignVPOptions.challenge is required");
  }
  if (!options.domain) {
    throw new Error("SignVPOptions.domain is required");
  }
  assertCredentialProofsDefined(credentials, SECP256K1_RECOVERY_CONTEXT_URL);

  const proofOptions: VPProofOptions = {
    type: "EcdsaSecp256k1RecoverySignature2020",
    created: options.created ?? new Date().toISOString(),
    verificationMethod: options.verificationMethod,
    proofPurpose: "authentication",
    challenge: options.challenge,
    domain: options.domain,
  };

  // The declaration context written into both the body and the
  // proof. Defaults to the FQE URL (settler side); a PRE producer overrides
  // it (with extraEnvelopeContexts supplying the parsed PRE context so the
  // URL resolves on the loader).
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
      SECP256K1_RECOVERY_CONTEXT_URL,
    ],
    type: options.declarationType
      ? ["VerifiablePresentation", options.declarationType]
      : ["VerifiablePresentation"],
    holder: options.holder,
    verifiableCredential: credentials,
  };

  const hashes = await hashQuote(vpBody as Record<string, unknown>, {
    cryptosuite: "EcdsaSecp256k1RecoverySignature2020",
    proofOptions,
    keepVerifiableCredential: true,
    extraEnvelopeContexts: options.extraEnvelopeContexts,
    // The cryptosuite context alone doesn't define challenge / domain;
    // without the envelope context those replay-binding fields would
    // be silently dropped from the canonical proof n-quads, defeating
    // the whole point of the VP wrapper. Order is envelope-first so
    // its @protected definitions win over the cryptosuite's overlapping
    // (and identically-valued) entries for created / verificationMethod /
    // proofPurpose.
    proofContext: [envelopeContextUrl, SECP256K1_RECOVERY_CONTEXT_URL],
  });

  return {
    hashes,
    unsigned: { ...structuredClone(vpBody), proof: { ...proofOptions } },
    assemble: (signature) => ({
      ...structuredClone(vpBody),
      proof: { ...proofOptions, jws: secp256k1ProofJWS(signature) },
    }),
  };
}
