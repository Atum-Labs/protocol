// Checking an identity envelope someone else built: the counterpart of buildEnvelope, for a
// merchant or any party a PaymentRequestEnvelope is presented to. And checking one credential in
// it against its issuer's published key.
//
// The types are declared here rather than re-exported: the upstream package's types reference
// @atum-labs/schema-declarations, whose raw .ts entry points fail the DTS build under a tsconfig
// rootDir (TS6059). envelope-verify.test.ts pins them against the upstream types in both
// directions.

import {
  PAYMENT_REQUEST_ENVELOPE_CONTEXT,
  PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL,
  PAYMENT_REQUEST_ENVELOPE_TYPE,
} from './pre-context.generated';

/* eslint-disable @typescript-eslint/no-require-imports -- a static import would create a type
   edge into @atum-labs/schema-declarations (TS6059); see the comment above. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const vpSigning: any = require('@atum-labs/ld-signing');

/** Inputs to {@link verifyEnvelope}. Every field is required unless noted. */
export interface VerifyEnvelopeOptions {
  /** The `proof.challenge` you expect: the `request_hash` of the request the envelope came with. */
  challenge: string;

  /** The `proof.domain` you expect: the environment's did:web identifier. */
  domain: string;

  /** The holder you expect, as a did:pkh identifier, e.g. `did:pkh:eip155:1:0xabc…`. */
  holder: string;

  /**
   * The JSON-LD contexts of credentials in the envelope that this library does not bundle, such
   * as a partner's own credential: context URL → the parsed context document. Optional; without
   * it, an envelope carrying such a credential is refused with an unknown JSON-LD context error.
   * The same rules as `BuildEnvelopeOptions.extraCredentialContexts` apply.
   */
  extraCredentialContexts?: Record<string, unknown>;

  /** The time the dates are checked against. Defaults to now; anything but a valid `Date` is refused. */
  now?: Date;

  /**
   * The oldest `proof.created` you accept, in milliseconds before `now`. Optional; without it the
   * proof's age is not checked. A proof created after `now` is always refused.
   */
  maxProofAgeMs?: number;
}

/** What {@link verifyEnvelope} returns. */
export interface VerifiedEnvelope {
  /** The holder whose key signed the envelope, as a did:pkh identifier. */
  holder: string;
  /** The holder proof's type: `EcdsaSecp256k1RecoverySignature2020` or `Ed25519Signature2020`. */
  cryptosuite: string;
  /**
   * Every credential in the envelope, as it arrived. Each is about the holder and within its
   * dates, and one under a context in `extraCredentialContexts` has every member covered by the
   * signatures; its own proof is not checked here: check it with {@link verifyVCProof}.
   */
  credentials: unknown[];
}

/**
 * Checks a PaymentRequestEnvelope: that it is one, that `holder`'s key signed it (secp256k1 for
 * an EVM or Tron holder, ed25519 for a Solana or Stellar holder), that it is bound to `challenge` and `domain`, and that every credential in it is
 * about the holder and within its dates. Throws on any failure.
 *
 * Every credential must be about the holder: an envelope carrying a credential about another
 * party, such as a `SenderComplianceCredential` the holder issued about a client it pays for, is
 * refused. A credential under a context in `extraCredentialContexts` is refused when
 * canonicalization would drop one of its members, so that no signature covers it: a member no
 * context defines, a null or an empty list, or an id or type that is not an absolute IRI.
 *
 * It does not check the credentials' own proofs or who issued them: run {@link verifyVCProof} on
 * each credential you rely on, and decide which issuers you trust.
 */
export async function verifyEnvelope(
  envelope: string | object,
  options: VerifyEnvelopeOptions,
): Promise<VerifiedEnvelope> {
  const { challenge, domain, holder, extraCredentialContexts, maxProofAgeMs } = options;
  if (!challenge) throw new Error('verifyEnvelope: challenge is required');
  if (!domain) throw new Error('verifyEnvelope: domain is required');
  if (!holder) throw new Error('verifyEnvelope: holder is required');
  vpSigning.checkCredentialContexts(extraCredentialContexts, 'verifyEnvelope');

  const result = await vpSigning.verifyVP(envelope, {
    expectedChallenge: challenge,
    expectedDomain: domain,
    expectedHolder: holder,
    expectedDeclarationType: PAYMENT_REQUEST_ENVELOPE_TYPE,
    envelopeContextUrl: PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL,
    extraEnvelopeContexts: {
      [PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL]: structuredClone(PAYMENT_REQUEST_ENVELOPE_CONTEXT),
    },
    // Cloned: the loader freezes what it is given, and these are the caller's objects.
    extraCredentialContexts: extraCredentialContexts && structuredClone(extraCredentialContexts),
    // Only an absent clock defaults, so an invalid one is refused rather than replaced.
    now: options.now === undefined ? new Date() : options.now,
    maxProofAgeMs,
  });
  for (const vc of result.attestedClaims as unknown[]) {
    await vpSigning.checkCredentialMembersSigned(vc, extraCredentialContexts, 'verifyEnvelope');
  }
  return {
    holder: result.holder,
    cryptosuite: result.cryptosuite,
    credentials: result.attestedClaims,
  };
}

/**
 * Returns the public keys an issuer DID publishes. Implement it over the DID documents you trust,
 * for example a did:web document you fetch and cache, or keys you pin.
 */
export interface IssuerKeyResolver {
  resolve(issuerDID: string): Promise<VerificationMethodSet>;
}

/** One public key from an issuer's DID document. */
export interface VerificationMethod {
  /** The key's DID URL, which a credential's `proof.verificationMethod` names, e.g. `did:web:issuer.example#key-1`. */
  id: string;
  /** `JsonWebKey2020`. */
  type: string;
  /**
   * The public key: `{ kty: 'EC', crv: 'secp256k1', x, y }` or `{ kty: 'OKP', crv: 'Ed25519', x }`,
   * base64url coordinates.
   */
  publicKeyJwk?: Record<string, unknown>;
}

/** The keys an issuer publishes. */
export type VerificationMethodSet = VerificationMethod[];

/** Options for {@link verifyVCProof}. */
export interface VerifyVCProofOptions {
  /**
   * The JSON-LD contexts of the credential that this library does not bundle: context URL → the
   * parsed context document. The same rules as `BuildEnvelopeOptions.extraCredentialContexts`
   * apply.
   */
  extraCredentialContexts?: Record<string, unknown>;
}

/** Why {@link verifyVCProof} refused a credential. */
export type VPVCProofErrorReason =
  | 'signatureInvalid'
  | 'issuerUnresolvable'
  | 'issuerKeyMismatch'
  | 'unsupportedProofType'
  | 'malformedQuote'
  | 'missingSignatureMaterial'
  | 'malformedSignatureMaterial'
  | 'ambiguousMember'
  | 'issuerNotHolder';

/** The error {@link verifyVCProof} throws when it refuses a proof or an issuer, with the reason. */
export interface VPVCProofError extends Error {
  reason: VPVCProofErrorReason;
}

/** Use with `instanceof` to tell a refused credential from any other error. */
export const VPVCProofError: {
  new (reason: VPVCProofErrorReason, message: string): VPVCProofError;
  prototype: VPVCProofError;
} = vpSigning.VPVCProofError;

/**
 * Checks a credential's proof against the key its issuer publishes, resolved through `resolver`.
 * Resolves when the signature verifies and throws otherwise: a {@link VPVCProofError}, whose
 * `reason` says why, for a refused proof or issuer, and another error for a credential that cannot
 * be read, such as one under a context you did not supply.
 *
 * The proof must name a key under the issuer's own DID (`<issuer>#…`), and a credential issued by
 * a did:pkh account is refused (`issuerNotHolder`). The signature covers only what
 * canonicalization keeps, so a credential under a context in `extraCredentialContexts` is refused
 * when it would drop one of its members: a member no context defines, a null or an empty list, or
 * an id or type that is not an absolute IRI. Who the issuer is, and whether you trust it, is yours
 * to decide.
 */
export async function verifyVCProof(
  vc: Record<string, unknown>,
  resolver: IssuerKeyResolver,
  options?: VerifyVCProofOptions,
): Promise<void> {
  await vpSigning.verifyVCProof(vc, resolver, options);
  // A resolver over pinned keys may answer with keys of another issuer too, so the key must be
  // the issuer's own. Both values are well formed once the proof has verified.
  const issuer = typeof vc.issuer === 'string' ? vc.issuer : (vc.issuer as { id: string }).id;
  const method = (vc.proof as { verificationMethod: string }).verificationMethod;
  if (!method.startsWith(`${issuer}#`)) {
    throw new VPVCProofError(
      'issuerKeyMismatch',
      `verifyVCProof: proof.verificationMethod ${JSON.stringify(method)} is not a key of issuer ${JSON.stringify(issuer)}`,
    );
  }
  await vpSigning.checkCredentialMembersSigned(
    vc,
    options?.extraCredentialContexts,
    'verifyVCProof',
  );
}
