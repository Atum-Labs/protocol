// Checks a quote request POST /v1/payments/quote-requests/prepare built before it is posted: it must
// be the quote request the caller asked for, on the corridor GET /v1/defaults publishes. An award
// later signs a deposit that commits to it, so a term the caller never asked for must not get that
// far.

import { readDepositRequest } from '@atum-labs/payment-request-sender-auth';
import type { CreateQuoteRequest, PrepareQuoteRequestResponse } from './generated/types.gen';
import {
  PreparedPaymentMismatchError,
  checkDeadlineGap,
  checkQuoteDeadlineWindow,
  checkVersion,
  entries,
  instant,
  isObject,
  namespaceOf,
  requireAccount,
  requireAsset,
  requireEqual,
} from './prepared-payment';

/**
 * What {@link verifyPreparedQuoteRequest} checks a prepared quote request against: the caller's
 * terms, with the amounts in the tokens' smallest units, and the corridor members resolved from
 * `GET /v1/defaults` the way `prepareQuoteRequest` resolves them.
 */
export interface PreparedQuoteRequestExpectations {
  requestId: string;
  /** The source account that will sign the deposit at award. */
  depositor: string;
  sourceAsset: string;
  destinationAsset: string;
  destinationAccount: string;
  fulfillmentAmount: string;
  /** The cap asked for, or undefined for none: the quote request must then carry none. */
  maxSourceAmount?: string;
  /** The account that signs the award's reserve: the one asked for, or the depositor. */
  quoteSelector: string;
  /** As sent, or undefined when none was sent. */
  settlerRequirements?: CreateQuoteRequest['settler_requirements'];
  escrowContract: string;
  fulfillmentVerifier: { account: string; endpoint: string };
  fulfillmentProxy: string;
  quoteDeadlineSeconds: number;
  fulfillmentDeadlineSeconds: number;
  /** When the prepare request was sent, by the caller's clock. */
  sentAt: Date;
  /** When its response was received, by the caller's clock. */
  receivedAt: Date;
}

/**
 * Checks a POST /v1/payments/quote-requests/prepare response against the caller's terms and the
 * corridor `GET /v1/defaults` publishes, before the quote request is posted. Returns the quote
 * request to post, without the response's `request_hash`, which is not checked: compute it with
 * `computeRequestHash` from `@atum-labs/payment-gateway-client/signing` when you need it.
 */
export function verifyPreparedQuoteRequest(
  response: PrepareQuoteRequestResponse,
  expected: PreparedQuoteRequestExpectations,
): CreateQuoteRequest {
  checkEnvelope(response);
  checkMembers(response.quote_request as unknown as Record<string, unknown>);
  checkVersion(response.quote_request.version);
  checkTerms(response.quote_request, expected);
  checkCorridor(response.quote_request, expected);
  checkDeadlines(response.quote_request, expected);
  // Last, so a term checked above is refused under its own name.
  checkStrictRead(response.quote_request);
  return response.quote_request;
}

const SUBMIT_ENDPOINT = { method: 'POST', path: '/v1/payments/quote-requests' };

/**
 * The response around the quote request. A step this build does not know must not be skipped, so
 * any list of steps but `submit` alone is refused.
 */
function checkEnvelope(response: PrepareQuoteRequestResponse): void {
  if (!isObject(response)) {
    throw new PreparedPaymentMismatchError('response', 'an object', JSON.stringify(response));
  }
  requireEqual('next_steps', JSON.stringify(['submit']), JSON.stringify(response.next_steps));
  const endpoint = response.submit_endpoint as Partial<typeof SUBMIT_ENDPOINT> | undefined;
  requireEqual(
    'submit_endpoint',
    `${SUBMIT_ENDPOINT.method} ${SUBMIT_ENDPOINT.path}`,
    `${endpoint?.method} ${endpoint?.path}`,
  );
  requireEqual('funds_moved', 'false', JSON.stringify(response.funds_moved));
}

/** The quote request is the one the caller asked for: its id, accounts, assets and amounts. */
function checkTerms(request: CreateQuoteRequest, expected: PreparedQuoteRequestExpectations): void {
  requireEqual('request_id', expected.requestId, request.request_id);
  const source = namespaceOf(expected.sourceAsset);
  requireAccount('source.account', source, expected.depositor, request.source.account);
  requireAsset('source.asset_identifier', expected.sourceAsset, request.source.asset_identifier);
  requireEqual('destination', '1 entry', entries(request.destination));
  const [destination] = request.destination;
  requireAccount(
    'destination[0].account',
    namespaceOf(expected.destinationAsset),
    expected.destinationAccount,
    destination!.account,
  );
  requireAsset(
    'destination[0].asset_identifier',
    expected.destinationAsset,
    destination!.asset_identifier,
  );
  requireEqual('fulfillment_amount', expected.fulfillmentAmount, request.fulfillment_amount);
  // Absent means no cap, so a cap nobody asked for, or none where one was, is refused.
  requireEqual(
    'max_source_amount',
    expected.maxSourceAmount ?? 'absent',
    request.max_source_amount === undefined ? 'absent' : String(request.max_source_amount),
  );
}

/** The members the gateway's builder always emits, and those it emits only when asked to. */
const MEMBERS = {
  always: [
    'version',
    'request_id',
    'source',
    'destination',
    'fulfillment_amount',
    'quote_deadline',
    'fulfillment_deadline',
    'escrow_contract_address',
    'quote_selector',
    'fulfillment_proxy',
    'fulfillment_verifier',
  ],
  optional: ['max_source_amount', 'settler_requirements'],
};

/**
 * Every member of the quote request is one the gateway's builder emits. A member it does not emit,
 * such as one that decides who may bid, would be posted and later committed to at award, so it is
 * refused. Whether each optional member should be there is checked with its value.
 */
function checkMembers(request: Record<string, unknown>): void {
  const actual = isObject(request) ? Object.keys(request) : [];
  const known = new Set([...MEMBERS.always, ...MEMBERS.optional]);
  const unknown = actual.filter((k) => !known.has(k)).sort();
  const missing = MEMBERS.always.filter((k) => !actual.includes(k)).sort();
  if (unknown.length > 0 || missing.length > 0) {
    throw new PreparedPaymentMismatchError(
      'quote_request',
      `the members ${MEMBERS.always.join(',')}, and optionally ${MEMBERS.optional.join(',')}`,
      actual.sort().join(','),
      [
        unknown.length > 0 ? `not emitted by prepare: ${unknown.join(',')}` : '',
        missing.length > 0 ? `missing: ${missing.join(',')}` : '',
      ]
        .filter(Boolean)
        .join('; '),
    );
  }
}

/**
 * POST /v1/payments/quote-requests reads the quote request with the strict PaymentRequest reader
 * and refuses what it cannot read: a member not defined at any level, or a member of the wrong type.
 * The same reader runs here, so such a quote request is refused before it is posted.
 */
function checkStrictRead(request: CreateQuoteRequest): void {
  try {
    readDepositRequest(JSON.stringify(request));
  } catch (error) {
    throw new PreparedPaymentMismatchError(
      'quote_request',
      'a quote request the strict PaymentRequest reader admits',
      'one it refuses',
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** `value` as JSON with every object's keys sorted, or `absent`. */
function canonical(value: unknown): string {
  if (value === undefined) return 'absent';
  return JSON.stringify(value, (_, v: unknown) =>
    isObject(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}

/**
 * The corridor is the one the caller resolved from `GET /v1/defaults`: the escrow and the
 * fulfillment verifier from the source chain, the fulfillment proxy from the destination chain. The
 * quote selector is the caller's, not the gateway's, and `settler_requirements` is as sent.
 */
function checkCorridor(
  request: CreateQuoteRequest,
  expected: PreparedQuoteRequestExpectations,
): void {
  const source = namespaceOf(expected.sourceAsset);
  requireAccount('quote_selector', source, expected.quoteSelector, request.quote_selector!);
  requireAccount(
    'escrow_contract_address',
    source,
    expected.escrowContract,
    request.escrow_contract_address,
  );
  requireAccount(
    'fulfillment_verifier.account',
    source,
    expected.fulfillmentVerifier.account,
    request.fulfillment_verifier?.account,
  );
  requireEqual(
    'fulfillment_verifier.endpoint',
    expected.fulfillmentVerifier.endpoint,
    String(request.fulfillment_verifier?.endpoint),
  );
  requireAccount(
    'fulfillment_proxy',
    namespaceOf(expected.destinationAsset),
    expected.fulfillmentProxy,
    request.fulfillment_proxy!,
  );
  requireEqual(
    'settler_requirements',
    canonical(expected.settlerRequirements),
    canonical(request.settler_requirements),
  );
}

/**
 * The deadlines the gateway stamped are the windows asked for: the gap between them is the
 * requested gap, and the quote deadline is the requested window from when the request was sent.
 */
function checkDeadlines(
  request: CreateQuoteRequest,
  expected: PreparedQuoteRequestExpectations,
): void {
  const quote = instant('quote_deadline', request.quote_deadline);
  const fulfillment = instant('fulfillment_deadline', request.fulfillment_deadline);
  checkDeadlineGap(quote, fulfillment, expected);
  checkQuoteDeadlineWindow(quote, String(request.quote_deadline), expected);
}
