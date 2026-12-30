/**
 * The checks the request builders make on their inputs before any network read, kept apart so a
 * caller can make them earlier: the CLI runs them before it asks for a key, so a bad argument
 * never costs the user a secret.
 */

import { validate as validateChainAccount } from '@atum-labs/chain-address';
import { REQUEST_ID_PATTERN } from '@atum-labs/payment-request-sender-auth';
import { assetChainId } from './asset-identifier';
import { $PreparePaymentRequest } from './generated/schemas.gen';
import {
  describeValue,
  isCanonicalPositiveInteger,
  resolveMaxSourceAmount,
} from './max-source-amount';

// The same value as the package's DEFAULT_FULFILLMENT_DEADLINE_SECONDS: the API description's default.
const DEFAULT_FULFILLMENT_DEADLINE_SECONDS =
  $PreparePaymentRequest.properties.fulfillment_deadline_seconds.default;

/**
 * Refuses a receiver its destination chain cannot pay, before anything is signed or submitted.
 *
 * Applies the gateway's ingress rules for account format, so a caller finds out here rather
 * than through a 400. Whether a given settler can pay the account is decided server side.
 */
export function assertPayableAccount(assetIdentifier: string, account: string): void {
  validateChainAccount(assetChainId(assetIdentifier), account);
}

/** The quote and fulfillment windows in seconds, with defaults applied and validated. */
export interface DeadlineWindows {
  quoteDeadlineSeconds: number;
  fulfillmentDeadlineSeconds: number;
}

/**
 * Resolve the quote/fulfillment windows (applying defaults) and validate them. Shared by
 * preparePaymentRequest and prepareQuoteRequest, each of which passes its own default quote
 * window, and by prepareDirectDepositRequest, which requires both windows beforehand so no
 * default applies. Builders call it before any network read so a bad value fails fast, and turn
 * the windows into timestamps later with {@link stampDeadlines}.
 */
export function resolveDeadlineWindows(
  params: { quoteDeadlineSeconds?: number; fulfillmentDeadlineSeconds?: number },
  defaultQuoteSeconds: number,
): DeadlineWindows {
  const quoteDeadlineSeconds = params.quoteDeadlineSeconds ?? defaultQuoteSeconds;
  const fulfillmentDeadlineSeconds =
    params.fulfillmentDeadlineSeconds ?? DEFAULT_FULFILLMENT_DEADLINE_SECONDS;
  if (!Number.isFinite(quoteDeadlineSeconds) || !Number.isFinite(fulfillmentDeadlineSeconds)) {
    throw new Error(
      'quoteDeadlineSeconds and fulfillmentDeadlineSeconds must be finite numbers of seconds.',
    );
  }
  if (quoteDeadlineSeconds <= 0 || fulfillmentDeadlineSeconds <= 0) {
    throw new Error(
      'quoteDeadlineSeconds and fulfillmentDeadlineSeconds must be positive numbers of seconds.',
    );
  }
  if (quoteDeadlineSeconds >= fulfillmentDeadlineSeconds) {
    const fulfillmentSource =
      params.fulfillmentDeadlineSeconds === undefined ? ', the default' : '';
    throw new Error(
      `quoteDeadlineSeconds (${quoteDeadlineSeconds}) must be strictly less than ` +
        `fulfillmentDeadlineSeconds (${fulfillmentDeadlineSeconds}${fulfillmentSource}). The ` +
        `gateway rejects a quote_deadline that is not before fulfillment_deadline. When you ` +
        `raise quoteDeadlineSeconds, raise fulfillmentDeadlineSeconds by the same amount.`,
    );
  }
  return { quoteDeadlineSeconds, fulfillmentDeadlineSeconds };
}

/**
 * Refuses a missing request id, with the builder's reason appended to the message, and an id the
 * gateway cannot read. The strict reader that computes
 * depositRequestHash v2, and that the gateway reads payment and quote requests with, takes only
 * {@link REQUEST_ID_PATTERN}, so an id outside it is refused here rather than after a build.
 */
export function assertRequestId(
  requestId: string | undefined,
  why: string,
): asserts requestId is string {
  if (!requestId) {
    throw new Error(`payment-gateway-client: requestId is required${why}`);
  }
  if (!REQUEST_ID_PATTERN.test(requestId)) {
    throw new Error(
      `payment-gateway-client: requestId ${JSON.stringify(requestId)} does not match ${REQUEST_ID_PATTERN.source}: ` +
        "use 1 to 128 ASCII letters, digits, '.', '_' or '-'",
    );
  }
}

// The largest amounts the gateway accepts, as the API description states them.
const MAX_FULFILLMENT_AMOUNT = 10n ** 30n;
const MAX_SOLANA_FULFILLMENT_AMOUNT = 2n ** 64n - 1n;
const MAX_SOURCE_AMOUNT = 2n ** 256n - 1n;

/**
 * Refuses an amount above what the gateway accepts: a fulfillment amount over 10^30, or over 2^64 - 1
 * for a Solana destination, and a cap over 2^256 - 1. Amounts that are no whole number are left to
 * the checks that name them.
 */
function assertAmountBounds(params: RequestInputs): void {
  if (isCanonicalPositiveInteger(params.fulfillmentAmount)) {
    const solana = assetChainId(params.destinationAsset).startsWith('solana:');
    const max = solana ? MAX_SOLANA_FULFILLMENT_AMOUNT : MAX_FULFILLMENT_AMOUNT;
    if (BigInt(params.fulfillmentAmount) > max) {
      throw new Error(
        `payment-gateway-client: fulfillmentAmount ${params.fulfillmentAmount} is more than the ` +
          `gateway accepts (${solana ? '2^64 - 1 for a Solana destination' : '10^30'})`,
      );
    }
  }
  if (
    isCanonicalPositiveInteger(params.maxSourceAmount) &&
    BigInt(params.maxSourceAmount) > MAX_SOURCE_AMOUNT
  ) {
    throw new Error(
      `payment-gateway-client: maxSourceAmount ${params.maxSourceAmount} is more than the gateway ` +
        'accepts (2^256 - 1)',
    );
  }
}

/** Refuses a fulfillment amount that is not a positive whole number of the token's smallest units. */
export function assertFulfillmentAmount(fulfillmentAmount: unknown): void {
  if (!isCanonicalPositiveInteger(fulfillmentAmount)) {
    throw new Error(
      `payment-gateway-client: fulfillmentAmount must be a positive whole number of the ` +
        `destination token's smallest units, got ${describeValue(fulfillmentAmount)}`,
    );
  }
}

/** The inputs of a quote request or payment request that need no network to check. */
export interface RequestInputs {
  sourceAsset: string;
  destinationAsset: string;
  destinationAccount: string;
  requestId: string;
  maxSourceAmount?: string;
  fulfillmentAmount?: string;
  quoteDeadlineSeconds?: number;
  fulfillmentDeadlineSeconds?: number;
}

/**
 * What `prepareQuoteRequest` refuses before its first network read (the receiver, the request id,
 * the cap and the deadline windows), with both asset identifiers and the fulfillment amount, which
 * the gateway refuses unless it is a positive whole number of the token's smallest units.
 *
 * @param defaultQuoteSeconds - the builder's default quote window, `DEFAULT_QUOTE_DEADLINE_SECONDS`
 */
export function checkQuoteRequestInputs(params: RequestInputs, defaultQuoteSeconds: number): void {
  assetChainId(params.sourceAsset);
  assertPayableAccount(params.destinationAsset, params.destinationAccount);
  assertRequestId(params.requestId, ' -- it is the idempotency key');
  resolveMaxSourceAmount(params.maxSourceAmount, 'optional');
  resolveDeadlineWindows(params, defaultQuoteSeconds);
  assertFulfillmentAmount(params.fulfillmentAmount);
  assertAmountBounds(params);
}

/**
 * What `preparePaymentRequest` and `preparePaymentOnServer` refuse before their first network read:
 * the receiver, the deadline windows, the cap, both asset identifiers, the request id and the
 * fulfillment amount (which the gateway refuses unless it is a positive whole number).
 *
 * @param defaultQuoteSeconds - `DEFAULT_PAYMENT_QUOTE_DEADLINE_SECONDS`
 */
export function checkPaymentRequestInputs(
  params: RequestInputs,
  defaultQuoteSeconds: number,
): void {
  assertPayableAccount(params.destinationAsset, params.destinationAccount);
  resolveDeadlineWindows(params, defaultQuoteSeconds);
  resolveMaxSourceAmount(params.maxSourceAmount, 'required', {
    sourceAsset: params.sourceAsset,
    destinationAsset: params.destinationAsset,
  });
  assetChainId(params.sourceAsset);
  assetChainId(params.destinationAsset);
  assertRequestId(params.requestId, ' -- it is the idempotency key');
  assertFulfillmentAmount(params.fulfillmentAmount);
  assertAmountBounds(params);
}
