// The originator's identity on an award: a holder-signed AwardRequestEnvelope, bound to one award by
// its challenge. awardQuote computes the challenge from the award it signs and hands it to the
// originator, so the presentation can only be for that award.
//
// Lives in the /signing entry because it loads the JSON-LD stack; the main entry imports only its
// types.

import {
  AWARD_REQUEST_ENVELOPE_CONTEXT_URL,
  AWARD_REQUEST_ENVELOPE_TYPE,
} from '@atum-labs/award-hash';
import { AWARD_REQUEST_ENVELOPE_CONTEXT } from './award-envelope-context.generated';
import { SIGN_AWARD_PRESENTATION } from './award-originator-key';
import {
  assertHolderOptions,
  signHolderEnvelope,
  type BuildEnvelopeOptions,
  type EnvelopeDeclaration,
  type HolderSigner,
  type SignedPaymentRequestEnvelope,
} from './envelope-signing';

export {
  /** The AwardRequestEnvelope declaration context IRI. Bound into the presentation. */
  AWARD_REQUEST_ENVELOPE_CONTEXT_URL,
  /** The declaration term bound into the holder signature. */
  AWARD_REQUEST_ENVELOPE_TYPE,
};

/** A holder-signed AwardRequestEnvelope. It has the shape of a PaymentRequestEnvelope. */
export type SignedAwardRequestEnvelope = SignedPaymentRequestEnvelope;

/**
 * Signs the originator's presentation for an award. Make one with
 * {@link createAwardOriginator} and pass it to `awardQuote` as `originator`.
 */
export interface AwardOriginator {
  /**
   * Builds the presentation once without signing it, so credentials it cannot present fail before
   * anything is signed. `awardQuote` awaits it before the depositor signs. Runs once per originator.
   */
  check(): Promise<void>;
  /**
   * Signs the presentation with `challenge`, the award hash, as its `proof.challenge`.
   * `awardQuote` calls it once the deposit and the reserve are signed.
   */
  readonly [SIGN_AWARD_PRESENTATION]: (challenge: string) => Promise<SignedAwardRequestEnvelope>;
}

/**
 * Inputs to {@link createAwardOriginator}: those of `buildEnvelope` but the challenge and
 * `created`, which are set per award, and `extraCredentialContexts`: an award presentation
 * carries only credentials under contexts this package bundles.
 */
export type AwardOriginatorOptions = Omit<
  BuildEnvelopeOptions,
  'challenge' | 'created' | 'extraCredentialContexts'
>;

const AWARD_REQUEST_ENVELOPE: EnvelopeDeclaration = {
  type: AWARD_REQUEST_ENVELOPE_TYPE,
  contextUrl: AWARD_REQUEST_ENVELOPE_CONTEXT_URL,
  context: AWARD_REQUEST_ENVELOPE_CONTEXT,
};

/**
 * The originator that signs an award's presentation: its credentials, its signer and the
 * environment's domain. Refused here: a missing input, `extraCredentialContexts`, a holder that does not match the envelope
 * schema's `did:pkh` pattern, a signer whose key type the holder's chain does not use, and, with an
 * ed25519 signer, a `verificationMethod` that is not a well-formed Solana or Stellar `did:pkh` or
 * that names another chain or key than the holder's. Credentials the presentation cannot carry are
 * refused by `check`, which `awardQuote` awaits before the deposit is signed. That the signer holds the holder's key is not
 * checked: a verifier refuses the presentation if not.
 */
export function createAwardOriginator(options: AwardOriginatorOptions): AwardOriginator {
  for (const key of ['challenge', 'created']) {
    if (key in (options as object)) {
      throw new Error(
        `createAwardOriginator: ${key} is not an input: awardQuote sets it for the award it signs`,
      );
    }
  }
  if ('extraCredentialContexts' in (options as object)) {
    throw new Error(
      'createAwardOriginator: extraCredentialContexts is not an input: an award presentation ' +
        'carries only credentials under contexts this package bundles',
    );
  }
  const ed25519 = assertHolderOptions('createAwardOriginator', options);
  const { holderVCs, signer, holder, verificationMethod, domain } = options;
  // Copied, so a caller that later edits its credentials does not change what is presented.
  let credentials: unknown[];
  try {
    credentials = structuredClone([...holderVCs]);
  } catch (e) {
    throw new Error(
      `createAwardOriginator: holderVCs must be JSON credentials: ${(e as Error).message}`,
      { cause: e },
    );
  }
  const sign = (envelopeSigner: HolderSigner, challenge: string) =>
    signHolderEnvelope(
      AWARD_REQUEST_ENVELOPE,
      {
        holderVCs: credentials,
        signer: envelopeSigner,
        holder,
        verificationMethod,
        domain,
        challenge,
      },
      ed25519,
    );

  let checked: Promise<void> | undefined;
  return {
    check: () => (checked ??= dryRun(sign, ed25519)),
    [SIGN_AWARD_PRESENTATION]: async (challenge: string) => {
      if (typeof challenge !== 'string' || !AWARD_HASH.test(challenge)) {
        throw new Error(
          'createAwardOriginator: challenge must be an award hash, 0x and 64 lowercase hex digits',
        );
      }
      return sign(signer, challenge);
    },
  };
}

const AWARD_HASH = /^0x[0-9a-f]{64}$/;

/**
 * Canonicalizes the presentation as signing does, under a placeholder challenge, and stops at the
 * signer: a stand-in that throws once it is handed the bytes to sign. The real signer is never
 * called, so no wallet or KMS prompt is spent on it.
 */
export async function dryRun(
  sign: (signer: HolderSigner, challenge: string) => Promise<unknown>,
  ed25519: boolean,
  failure = "payment-gateway-client: the originator's credentials cannot be presented",
): Promise<void> {
  const reached = new Error('reached the signer');
  const stop = (): never => {
    throw reached;
  };
  const standIn: HolderSigner = ed25519
    ? { keyType: 'ed25519', signMessage: stop }
    : { signDigest: stop };
  try {
    await sign(standIn, '0x' + '00'.repeat(32));
  } catch (e) {
    if (e === reached) return;
    throw new Error(`${failure}: ${(e as Error).message}`, { cause: e });
  }
}
