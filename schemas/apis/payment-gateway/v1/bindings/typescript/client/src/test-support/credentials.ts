// Originator credentials for tests, and the award presentation checked with the verifier the
// gateway and the settler run.
import { BID_AWARD_ENVELOPE_CONTEXT_URL, BID_AWARD_ENVELOPE_TYPE } from '@atum-labs/award-hash';
import { BID_AWARD_ENVELOPE_CONTEXT } from '../award-envelope-context.generated';

/* eslint-disable @typescript-eslint/no-require-imports -- the upstream package is loaded the way
   envelope-signing.ts loads it */
const { verifyVP } = require('@atum-labs/ld-signing');

export const ENVELOPE_DOMAIN = 'did:web:devnet.atum.network';

/**
 * A KnownToAtum credential about `holder`. Its proof is structural: the presentation check does
 * not verify the credential's own signature, but its type must be the presentation's cryptosuite.
 */
export function credentialFor(holder: string, ed25519 = false): Record<string, unknown> {
  return {
    '@context': [
      'https://www.w3.org/2018/credentials/v1',
      'https://schemas.atum.xyz/credentials/known-to-atum/v1',
    ],
    id: 'urn:uuid:1f1c1b3a-0000-4000-8000-00000000a0a0',
    type: ['VerifiableCredential', 'KnownToAtumVerifiableCredential'],
    issuer: 'did:web:devnet.atum.network',
    issuanceDate: '2026-04-01T00:00:00.000Z',
    credentialSubject: { id: holder, role: 'psp' },
    proof: {
      type: ed25519 ? 'Ed25519Signature2020' : 'EcdsaSecp256k1RecoverySignature2020',
      created: '2026-04-01T00:00:00.000Z',
      verificationMethod: `${holder}#blockchainAccountId`,
      proofPurpose: 'assertionMethod',
    },
  };
}

/** Verifies an award presentation as a BidAwardEnvelope for `holder` and `challenge`. */
export function verifyAwardPresentation(
  presentation: unknown,
  expected: { holder: string; challenge: string; declarationType?: string },
): Promise<unknown> {
  return verifyVP(presentation, {
    expectedChallenge: expected.challenge,
    expectedDomain: ENVELOPE_DOMAIN,
    expectedHolder: expected.holder,
    expectedDeclarationType: expected.declarationType ?? BID_AWARD_ENVELOPE_TYPE,
    now: new Date(),
    maxProofAgeMs: 5 * 60 * 1000,
    maxFutureSkewMs: 30 * 1000,
    requiredVCTypes: ['KnownToAtumVerifiableCredential'],
    envelopeContextUrl: BID_AWARD_ENVELOPE_CONTEXT_URL,
    extraEnvelopeContexts: { [BID_AWARD_ENVELOPE_CONTEXT_URL]: BID_AWARD_ENVELOPE_CONTEXT },
  });
}
