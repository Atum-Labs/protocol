// The payment request signer without the key: preparePaymentRequestProof builds and hashes the
// proof signPaymentRequest would sign, whoever holds the payer's key signs the digest, and assemble
// writes proof.jws. sign.ts is built on it, so the two can't drift. Mirror of the Go half's
// prepare_payment_request.go.

import {
  MalformedProofError,
  parseSecp256k1JWS,
  recoverSecp256k1Signer,
  secp256k1ProofJWS,
} from "@atum-labs/ld-data-integrity";
import {
  PAYMENT_REQUEST_CONTEXT_URL,
  SECP256K1_RECOVERY_CONTEXT_URL,
} from "./canonicalize.js";
import { hashPaymentRequest, type HashResult } from "./hash.js";
import type { SignedPaymentRequest } from "./sign.js";
import { stripCredentials } from "./strip-credentials.js";
import { verificationMethodNamesSecp256k1Signer } from "./tron.js";
import type { PaymentRequest } from "@atum-labs/schema-declarations/PaymentRequest/v1/bindings/typescript";

export interface ProofOptions {
  type: "EcdsaSecp256k1RecoverySignature2020";
  created: string;
  verificationMethod: string;
  proofPurpose: string;
}

export interface PreparePaymentRequestProofOptions {
  /** The DID URL naming the key that will sign, e.g. did:pkh:eip155:1:0x...#blockchainAccountId. */
  verificationMethod: string;
  /** ISO 8601 UTC time for proof.created. Defaults to now. */
  created?: string;
}

/** A payment request's proof complete but for the signature. */
export interface PreparedPaymentRequest {
  /**
   * The 32-byte digest the payer signs: keccak256(proofHash || docHash). It is signed as is,
   * without hashing it again or adding a message prefix.
   */
  signingInput: Uint8Array;
  /**
   * The proof without `jws`, the one member the payer's signature adds. Set as the request's
   * `proof` once it has its `jws`, it completes the request without `assemble`, provided
   * the request has no `@context` of its own or carries the canonical one. That skips the signer
   * check, so verify the result with verifyPaymentRequest.
   */
  unsignedProof: ProofOptions;
  /**
   * The signed payment request, from the payer's 65-byte `r || s || v` over `signingInput`, with v
   * as 0 or 1 or as 27 or 28. A signature that the account `verificationMethod` names didn't make
   * over `signingInput` is refused: one by another key, over another digest, or over a prefixed
   * message.
   */
  assemble(signature: Uint8Array): SignedPaymentRequest;
}

/**
 * Builds the proof signPaymentRequest would sign for the same request, without a key.
 *
 * It is for a payer that can sign a raw 32-byte digest, such as a local key, a KMS or a custodian.
 * A browser wallet can't: it signs the typed form instead, with
 * signPaymentRequestWithTypedDataSigner, and `assemble` refuses that form.
 *
 * The proof covers `sender_auth`, its signatures included, so `request` must already carry them: a
 * proof prepared before `sender_auth` is signed doesn't verify after. `request` must not change
 * until `assemble` returns.
 */
export async function preparePaymentRequestProof(
  request: PaymentRequest,
  options: PreparePaymentRequestProofOptions
): Promise<PreparedPaymentRequest> {
  if (!options.verificationMethod) {
    throw new Error("preparePaymentRequestProof: verificationMethod is required");
  }
  const { verificationMethod } = options;
  const { hashes, unsignedProof, assemble } = await prepareProofHashes(request, options);
  return {
    signingInput: Uint8Array.from(hashes.signingInput),
    unsignedProof,
    assemble: (signature) => {
      // Recover from the JWS, as a verifier will: it carries the signature in its low-s form.
      const written = parseSecp256k1JWS(secp256k1ProofJWS(signature)).signature;
      const signer = recoverSecp256k1Signer(hashes.signingInput, written);
      if (!verificationMethodNamesSecp256k1Signer(verificationMethod, signer)) {
        throw new MalformedProofError(
          `preparePaymentRequestProof: the signature must be the payer's over signingInput, with no message prefix: ` +
            `recovered ${signer}, which verificationMethod ${JSON.stringify(verificationMethod)} does not name on eip155 or tron`
        );
      }
      return assemble(signature);
    },
  };
}

// prepareProofHashes also gives the two hashes, which the typed form signs another digest of. That
// is why its assemble doesn't check the signer.
export async function prepareProofHashes(
  request: PaymentRequest,
  options: PreparePaymentRequestProofOptions
): Promise<Omit<PreparedPaymentRequest, "signingInput"> & { hashes: HashResult }> {
  const proofOptions: ProofOptions = {
    type: "EcdsaSecp256k1RecoverySignature2020",
    created: options.created ?? new Date().toISOString(),
    verificationMethod: options.verificationMethod,
    proofPurpose: "assertionMethod",
  };

  // Strip any pre-existing @context / proof BEFORE hashing, so re-signing an already-signed
  // request hashes the same bytes as signing the bare one and the canonical @context always
  // applies. hashPaymentRequest injects its context only when the document has none, so a
  // caller-supplied @context would otherwise participate in the hash while the emitted document
  // declares the canonical one, and the proof would not verify. The Go half replaces @context
  // deterministically for the same reason.
  const { proof: _staleProof, "@context": _staleCtx, ...bareRequest } =
    request as PaymentRequest & { "@context"?: unknown };
  void _staleProof;
  void _staleCtx;

  // The proof doesn't cover the credentials the request may carry; the signed request keeps them.
  const hashes = await hashPaymentRequest(stripCredentials(bareRequest as Record<string, unknown>), {
    cryptosuite: "EcdsaSecp256k1RecoverySignature2020",
    proofOptions,
  });

  return {
    hashes,
    unsignedProof: { ...proofOptions },
    assemble: (signature) => ({
      "@context": [PAYMENT_REQUEST_CONTEXT_URL, SECP256K1_RECOVERY_CONTEXT_URL],
      ...(bareRequest as Omit<PaymentRequest, "proof">),
      proof: { ...proofOptions, jws: secp256k1ProofJWS(signature) },
    }),
  };
}
