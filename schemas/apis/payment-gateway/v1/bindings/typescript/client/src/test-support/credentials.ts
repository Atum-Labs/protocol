// Originator credentials for tests, and the award presentation checked with the reference verifier.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AWARD_REQUEST_ENVELOPE_CONTEXT_URL,
  AWARD_REQUEST_ENVELOPE_TYPE,
} from '@atum-labs/award-hash';
import { AWARD_REQUEST_ENVELOPE_CONTEXT } from '../award-envelope-context.generated';
import {
  PAYMENT_REQUEST_ENVELOPE_CONTEXT,
  PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL,
  PAYMENT_REQUEST_ENVELOPE_TYPE,
} from '../pre-context.generated';

/* eslint-disable @typescript-eslint/no-require-imports -- the upstream package is loaded the way
   envelope-signing.ts loads it */
const { verifyVP } = require('@atum-labs/ld-signing');

export const ENVELOPE_DOMAIN = 'did:web:devnet.atum.network';

/**
 * A KnownToAtum credential about `holder`. Its proof is structural: the presentation check does
 * not verify the credential's own signature, and its type need not match the holder's key. When it
 * doesn't, the proof names its suite's context in its own @context, as an issuer's proof does, since
 * the holder's presentation is signed under the other suite; otherwise it is left as before.
 */
// Solana and Stellar holders sign their presentations under the ed25519 suite, EVM and Tron ones
// under secp256k1.
const signsEd25519 = (holder: string) => /^did:pkh:(solana|stellar):/.test(holder);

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
      ...(ed25519 !== signsEd25519(holder)
        ? {
            '@context': ed25519
              ? 'https://w3id.org/security/suites/ed25519-2020/v1'
              : 'https://w3id.org/security/suites/secp256k1recovery-2020/v2',
          }
        : {}),
      type: ed25519 ? 'Ed25519Signature2020' : 'EcdsaSecp256k1RecoverySignature2020',
      created: '2026-04-01T00:00:00.000Z',
      verificationMethod: `${holder}#blockchainAccountId`,
      proofPurpose: 'assertionMethod',
    },
  };
}

/**
 * Two credentials about `holder` that differ only in their ids, so a test can tell whether every
 * credential in a file reached a presentation, in order.
 */
export function twoCredentialsFor(holder: string): Record<string, unknown>[] {
  const second = credentialFor(holder);
  return [
    credentialFor(holder),
    {
      ...second,
      id: 'urn:uuid:1f1c1b3a-0000-4000-8000-00000000b0b0',
      // A proof of its own: two identical proofs are blank nodes canonicalization cannot tell apart.
      proof: { ...(second.proof as Record<string, unknown>), created: '2026-04-02T00:00:00.000Z' },
    },
  ];
}

/** The ids of the credentials a presentation carries, in order. */
export function presentedCredentialIds(presentation: unknown): unknown[] {
  const vcs = (presentation as { verifiableCredential?: unknown } | null)?.verifiableCredential;
  return (Array.isArray(vcs) ? vcs : [vcs]).map((vc) => (vc as { id?: unknown } | null)?.id);
}

export const TWO_CREDENTIAL_IDS = [
  'urn:uuid:1f1c1b3a-0000-4000-8000-00000000a0a0',
  'urn:uuid:1f1c1b3a-0000-4000-8000-00000000b0b0',
];

/**
 * A credential about `holder` under a JSON-LD context this package does not bundle, which a
 * presentation cannot carry: canonicalizing it fails with an unknown context.
 */
export function credentialUnderUnbundledContext(holder: string): Record<string, unknown> {
  const credential = credentialFor(holder);
  return {
    ...credential,
    '@context': [...(credential['@context'] as string[]), 'https://partner.example/credentials/v1'],
  };
}

/**
 * A credential as Atum ID issues it: the Known to Atum v2 context and a secp256k1 issuer proof,
 * whatever key the holder signs with.
 */
export function atumIdCredentialFor(holder: string): Record<string, unknown> {
  return {
    ...credentialFor(holder),
    '@context': [
      'https://www.w3.org/2018/credentials/v1',
      'https://schemas.atum.xyz/credentials/known-to-atum/v2',
    ],
  };
}

interface Expected {
  holder: string;
  challenge: string;
  declarationType?: string;
}

interface Declaration {
  type: string;
  contextUrl: string;
  context: Record<string, unknown>;
}

function verifyAs(
  presentation: unknown,
  expected: Expected,
  declaration: Declaration,
  known: Declaration[] = [declaration],
): Promise<unknown> {
  return verifyVP(presentation, {
    expectedChallenge: expected.challenge,
    expectedDomain: ENVELOPE_DOMAIN,
    expectedHolder: expected.holder,
    expectedDeclarationType: expected.declarationType ?? declaration.type,
    now: new Date(),
    maxProofAgeMs: 5 * 60 * 1000,
    maxFutureSkewMs: 30 * 1000,
    requiredVCTypes: ['KnownToAtumVerifiableCredential'],
    envelopeContextUrl: declaration.contextUrl,
    extraEnvelopeContexts: Object.fromEntries(known.map((d) => [d.contextUrl, d.context])),
  });
}

const AWARD_REQUEST_ENVELOPE: Declaration = {
  type: AWARD_REQUEST_ENVELOPE_TYPE,
  contextUrl: AWARD_REQUEST_ENVELOPE_CONTEXT_URL,
  context: AWARD_REQUEST_ENVELOPE_CONTEXT,
};

/** The award authority's envelope, which an originator's award presentation must never pass as. */
export const BID_AWARD_ENVELOPE: Declaration = {
  type: 'BidAwardEnvelope',
  contextUrl: 'https://schemas.atum.network/declarations/BidAwardEnvelope/v1/context.jsonld',
  context: JSON.parse(
    readFileSync(
      resolve(__dirname, '../../../../../../../../declarations/BidAwardEnvelope/v1/context.jsonld'),
      'utf8',
    ),
  ) as Record<string, unknown>,
};

// An award verifier that takes both kinds, as a settler does, knows both contexts.
const AWARD_KINDS = [AWARD_REQUEST_ENVELOPE, BID_AWARD_ENVELOPE];

/** Verifies an award presentation as an AwardRequestEnvelope for `holder` and `challenge`. */
export function verifyAwardPresentation(presentation: unknown, expected: Expected) {
  return verifyAs(presentation, expected, AWARD_REQUEST_ENVELOPE, AWARD_KINDS);
}

/** Verifies a presentation as the award authority's BidAwardEnvelope for `holder` and `challenge`. */
export function verifyAuthorityAwardPresentation(presentation: unknown, expected: Expected) {
  return verifyAs(presentation, expected, BID_AWARD_ENVELOPE, AWARD_KINDS);
}

/** Verifies a request's presentation as a PaymentRequestEnvelope for `holder` and `challenge`. */
export function verifyRequestPresentation(presentation: unknown, expected: Expected) {
  return verifyAs(presentation, expected, {
    type: PAYMENT_REQUEST_ENVELOPE_TYPE,
    contextUrl: PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL,
    context: PAYMENT_REQUEST_ENVELOPE_CONTEXT,
  });
}
