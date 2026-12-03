// Checking who settled a payment: the winning settler's signed presentation, as a payment's
// status or completed response carries it in settler_identity.

import type { GetPaymentStatusResponse } from './generated/types.gen';

/* eslint-disable @typescript-eslint/no-require-imports -- a static import would create a type
   edge into @atum-labs/schema-declarations, whose raw .ts entry points fail the DTS build with
   TS6059. See declaration-signing.ts. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ldSigning: any = require('@atum-labs/ld-signing');

/** The domain a settler's presentation is bound to, by network. */
export const SETTLER_PRESENTATION_DOMAINS = Object.freeze({
  mainnet: 'did:web:settler.atum.network',
  testnet: 'did:web:settler.testnet.atum.network',
});

const KNOWN_TO_ATUM_TYPE = 'KnownToAtumVerifiableCredential';

/** Options for {@link verifySettlerIdentity}. */
export interface VerifySettlerIdentityOptions {
  /** The settler domain of the network the payment ran on: see SETTLER_PRESENTATION_DOMAINS. */
  expectedDomain: string;
  /**
   * The moment the credentials' dates are checked against. Defaults to when the settler signed
   * the presentation, so a credential that expired after the quote still checks; pass the
   * current time to require that it is valid now.
   */
  now?: Date;
  /**
   * The JSON-LD contexts of other credentials you expect the settler to present, as documents you
   * hold (URL to parsed context). A context is never fetched.
   */
  extraCredentialContexts?: Record<string, unknown>;
}

/** What {@link verifySettlerIdentity} found. */
export interface SettlerIdentityVerification {
  /** The presentation's holder signature verifies, bound to this payment's quote and network. */
  valid: boolean;
  /** The settler's DID, the presentation's holder. Absent when it does not verify. */
  did?: string;
  /** The settler's Known to Atum credentials. Their own proofs are not checked here. */
  knownToAtumCredentials?: unknown[];
  /** The other credentials the settler presented, untouched, for you to check. */
  otherCredentials?: unknown[];
  /** Why it is not valid. Absent when it is. */
  reason?: string;
}

/**
 * Checks the winning settler's presentation from a payment's status or completed response: the
 * holder's signature verifies, it is bound to the payment's `quote_id` and to `expectedDomain`,
 * and its holder is `settler_identity.did`. It does not decide whom to trust, and it does not
 * verify the credentials' own proofs: check the issuers and proofs of the credentials it returns.
 * Never throws on a bad presentation; it answers `valid: false` with a `reason`.
 */
export async function verifySettlerIdentity(
  response: Pick<GetPaymentStatusResponse, 'quote_id' | 'settler_identity'>,
  options: VerifySettlerIdentityOptions,
): Promise<SettlerIdentityVerification> {
  const identity = response.settler_identity;
  if (!identity) {
    return { valid: false, reason: 'the response names no settler_identity' };
  }
  if (!response.quote_id) {
    return { valid: false, reason: 'the response names no quote_id to bind the presentation to' };
  }
  const presentation = identity.presentation as { proof?: { created?: string } };
  const created = presentation.proof?.created ? new Date(presentation.proof.created) : undefined;
  const now = options.now ?? (created && !Number.isNaN(created.getTime()) ? created : new Date());
  let result: { holder: string; attestedClaims: unknown[]; passThroughClaims: unknown[] };
  try {
    result = await ldSigning.verifyVP(identity.presentation, {
      expectedChallenge: response.quote_id,
      expectedDomain: options.expectedDomain,
      expectedHolder: identity.did,
      now,
      reservedVCTypes: [KNOWN_TO_ATUM_TYPE],
      extraCredentialContexts: options.extraCredentialContexts,
    });
  } catch (e) {
    return { valid: false, reason: `the settler's presentation does not verify: ${messageOf(e)}` };
  }
  return {
    valid: true,
    did: result.holder,
    knownToAtumCredentials: result.attestedClaims,
    otherCredentials: result.passThroughClaims,
  };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
