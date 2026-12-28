// Checking the settler behind a quote: its signed presentation, as a quote request's quotes, a
// payment's status and a completed response carry it in settler_identity.

import type { GetPaymentStatusResponse } from './generated/types.gen';
import { verifyFulfillmentQuote } from './quote-verify';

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

// The settler's clock dates the presentation, so a fresh one can be dated slightly after `now`.
const MAX_FUTURE_SKEW_MS = 60 * 1000;

/** Options for {@link verifySettlerIdentity}. */
export interface VerifySettlerIdentityOptions {
  /** The settler domain of the network you are calling: see SETTLER_PRESENTATION_DOMAINS. */
  expectedDomain: string;
  /**
   * The moment the credentials' dates are checked against. Defaults to when the settler signed
   * the presentation, so a credential that expired after the quote still checks; pass the
   * current time to require that it is valid now, as you want before you award a quote. A
   * presentation dated more than a minute after it is not valid; up to a minute is allowed, for
   * clocks that differ.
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
  /** The presentation's holder signature verifies, bound to this quote and network. */
  valid: boolean;
  /** The settler's DID, the presentation's holder. Absent when it does not verify. */
  did?: string;
  /**
   * Whether the quote's signer was checked: true when the response carried `fulfillment_quote`,
   * it verified, `quote_id` is its hash and its signer is `did`; false when the response carried
   * no `fulfillment_quote`, so that `did` signed this quote is the gateway's statement. Absent
   * when the presentation does not verify.
   */
  quoteChecked?: boolean;
  /**
   * The settler's Known to Atum credentials: each names the settler as its subject and is within
   * its dates. Their own proofs are not checked here. One whose role is not in
   * `settler_identity.roles` is one the gateway does not vouch for, for example because it was
   * withdrawn, so check `roles` before you rely on it. A listed role means at least one
   * credential with that role checked, not that each one did.
   */
  knownToAtumCredentials?: unknown[];
  /**
   * The other credentials the settler presented, for you to check: issuer, proof, subject and
   * dates. Untouched: a presentation with a member no context defines, which its signature would
   * not cover, is not valid.
   */
  otherCredentials?: unknown[];
  /**
   * Those of `otherCredentials` that do not name the settler's account as their subject, whatever
   * chain they name it on: they name another account or no account, so nothing here ties them to
   * the settler. Do not count them in its favour. Empty when every one names the settler.
   */
  credentialsNotAboutSettler?: unknown[];
  /** Why it is not valid. Absent when it is. */
  reason?: string;
}

/**
 * Checks a settler's presentation, from a quote of a quote request (pass the quote itself) or from
 * a payment's status or completed response: the holder's signature verifies, it is bound to the
 * `quote_id` and to `expectedDomain`, and its holder is `settler_identity.did`. When
 * `fulfillment_quote` is there, as it always is on a quote of a quote request, it also
 * checks that quote: its signature verifies, `quote_id` is its hash, and its signer is the
 * presentation's holder (`quoteChecked: true`). Without it, that `did` signed this quote is the
 * gateway's statement (`quoteChecked: false`). It does not decide whom to trust, and it does not
 * verify the credentials' own proofs: check the issuers and proofs of the credentials it returns,
 * and the dates of `otherCredentials`. Those that do not name the settler's account are listed in
 * `credentialsNotAboutSettler`.
 * Never throws on a bad presentation; it answers `valid: false` with a `reason`.
 */
export async function verifySettlerIdentity(
  response: Pick<GetPaymentStatusResponse, 'quote_id' | 'settler_identity'> & {
    fulfillment_quote?: unknown;
  },
  options: VerifySettlerIdentityOptions,
): Promise<SettlerIdentityVerification> {
  const identity = response.settler_identity;
  if (!identity) {
    return { valid: false, reason: 'the response names no settler_identity' };
  }
  if (!response.quote_id) {
    return { valid: false, reason: 'the response names no quote_id to bind the presentation to' };
  }
  const presentation = identity.presentation as { proof?: { created?: string } } | null;
  if (!presentation || typeof presentation !== 'object') {
    return { valid: false, reason: 'the settler_identity names no presentation' };
  }
  const created = presentation.proof?.created ? new Date(presentation.proof.created) : undefined;
  const now = options.now ?? (created && !Number.isNaN(created.getTime()) ? created : new Date());
  let result: { holder: string; attestedClaims: unknown[]; passThroughClaims: unknown[] };
  try {
    result = await ldSigning.verifyVP(identity.presentation, {
      expectedChallenge: response.quote_id,
      expectedDomain: options.expectedDomain,
      expectedHolder: identity.did,
      now,
      maxFutureSkewMs: MAX_FUTURE_SKEW_MS,
      reservedVCTypes: [KNOWN_TO_ATUM_TYPE],
      extraCredentialContexts: options.extraCredentialContexts,
    });
  } catch (e) {
    return { valid: false, reason: `the settler's presentation does not verify: ${messageOf(e)}` };
  }
  // Canonicalization drops a member no context defines, so the holder's signature would not cover
  // it and it could have changed after signing: refuse rather than hand it back as signed.
  let undefinedMember: { condition: string; path?: string } | null;
  try {
    undefinedMember = await ldSigning.undefinedMemberOf(identity.presentation, {
      extraCredentialContexts: options.extraCredentialContexts,
    });
  } catch (e) {
    return { valid: false, reason: `the settler's presentation does not verify: ${messageOf(e)}` };
  }
  if (undefinedMember) {
    const where = undefinedMember.path ? ` at ${undefinedMember.path}` : '';
    return {
      valid: false,
      reason: `the settler's presentation has a member no context defines${where} (${undefinedMember.condition}), so its signature does not cover it`,
    };
  }
  const quoteChecked =
    response.fulfillment_quote !== undefined && response.fulfillment_quote !== null;
  if (quoteChecked) {
    const quote = await verifyFulfillmentQuote({
      quote_id: response.quote_id,
      fulfillment_quote: response.fulfillment_quote,
    } as Parameters<typeof verifyFulfillmentQuote>[0]);
    if (!quote.valid) {
      return { valid: false, reason: `the quote does not check: ${quote.reason}` };
    }
    // The quote's DID names the chain its signer chose; the holder names the source chain. The
    // same key signed both when they name the same account.
    if (!quote.signerDID || !ldSigning.sameAccountDID(quote.signerDID, result.holder)) {
      return {
        valid: false,
        reason: `the quote's signer ${quote.signerDID} is not the presentation holder ${result.holder}`,
      };
    }
  }
  return {
    valid: true,
    did: result.holder,
    quoteChecked,
    knownToAtumCredentials: result.attestedClaims,
    otherCredentials: result.passThroughClaims,
    credentialsNotAboutSettler: result.passThroughClaims.filter(
      (credential) => !isAbout(credential, result.holder),
    ),
  };
}

// verifyVP refuses a credential whose subject is a list, so there is one subject to compare.
function isAbout(credential: unknown, did: string): boolean {
  const id = (credential as { credentialSubject?: { id?: unknown } | null }).credentialSubject?.id;
  return typeof id === 'string' && ldSigning.sameAccountDID(id, did);
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
