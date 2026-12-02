// The originator's identity on an award: a holder-signed BidAwardEnvelope, bound to one award by
// its challenge. awardQuote computes the challenge from the award it signs and hands it to the
// originator, so the presentation can only be for that award.
//
// Lives in the /signing entry because it loads the JSON-LD stack; the main entry imports only its
// types.

import { BID_AWARD_ENVELOPE_CONTEXT_URL, BID_AWARD_ENVELOPE_TYPE } from '@atum-labs/award-hash';
import { BID_AWARD_ENVELOPE_CONTEXT } from './award-envelope-context.generated';
import {
  assertHolderOptions,
  signHolderEnvelope,
  type BuildEnvelopeOptions,
  type EnvelopeDeclaration,
  type SignedPaymentRequestEnvelope,
} from './envelope-signing';

export {
  /** The BidAwardEnvelope declaration context IRI. Bound into the presentation. */
  BID_AWARD_ENVELOPE_CONTEXT_URL,
  /** The declaration term bound into the holder signature. */
  BID_AWARD_ENVELOPE_TYPE,
};

/** A holder-signed BidAwardEnvelope. It has the shape of a PaymentRequestEnvelope. */
export type SignedBidAwardEnvelope = SignedPaymentRequestEnvelope;

/**
 * Signs the originator's presentation for an award. Make one with
 * {@link createAwardOriginator} and pass it to `awardQuote` as `originator`.
 */
export interface AwardOriginator {
  /**
   * Signs the presentation with `challenge` as its `proof.challenge`. `awardQuote` calls it once
   * the deposit is signed, with the award hash of that award.
   */
  signAwardPresentation(challenge: string): Promise<SignedBidAwardEnvelope>;
}

/**
 * Inputs to {@link createAwardOriginator}: those of `buildEnvelope` but the challenge and
 * `created`, which are set per award.
 */
export type AwardOriginatorOptions = Omit<BuildEnvelopeOptions, 'challenge' | 'created'>;

const BID_AWARD_ENVELOPE: EnvelopeDeclaration = {
  type: BID_AWARD_ENVELOPE_TYPE,
  contextUrl: BID_AWARD_ENVELOPE_CONTEXT_URL,
  context: BID_AWARD_ENVELOPE_CONTEXT,
};

/**
 * The originator that signs an award's presentation: its credentials, its signer and the
 * environment's domain. They are checked here, so a missing input, or a signer whose key type the
 * holder's chain does not use, fails before `awardQuote` signs the deposit. That the signer holds
 * the holder's key is not checked: a verifier refuses the presentation if not.
 */
export function createAwardOriginator(options: AwardOriginatorOptions): AwardOriginator {
  for (const key of ['challenge', 'created']) {
    if (key in (options as object)) {
      throw new Error(
        `createAwardOriginator: ${key} is not an input: awardQuote sets it for the award it signs`,
      );
    }
  }
  const ed25519 = assertHolderOptions('createAwardOriginator', options);
  const { holderVCs, signer, holder, verificationMethod, domain } = options;
  // Copied, so a caller that later edits its array does not change what is presented.
  const credentials = [...holderVCs];
  return {
    signAwardPresentation: (challenge) =>
      signHolderEnvelope(
        BID_AWARD_ENVELOPE,
        { holderVCs: credentials, signer, holder, verificationMethod, domain, challenge },
        ed25519,
      ),
  };
}
