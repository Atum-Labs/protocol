// Checks a request POST /v1/payments/prepare built before anything signs it: the request must be the
// payment the caller asked for, on the corridor the gateway publishes in GET /v1/defaults, and the
// permit must authorize exactly that transfer.

import { PERMIT2_CONTRACT_ADDRESS } from '@atum-labs/evm-escrow-encoding';
import {
  depositRequestHashVersionsOf,
  deterministicPermitNonce,
  verifyRequestCommitment,
} from '@atum-labs/payment-request-sender-auth';
import { VERSION as PAYMENT_REQUEST_VERSION } from '@atum-labs/schema-declarations/PaymentRequest/v1/bindings/typescript/version';
import { parseAssetIdentifier } from './asset-identifier';
import { sameAccount } from './award-quote';
import type { ChainDefaults } from './chain-adapters';
import type {
  PaymentRequest,
  PrepareNextStep,
  PreparePaymentResponse,
} from './generated/types.gen';

/** What the caller asked prepare for, with the amounts in the tokens' smallest units. */
export interface PreparedPaymentTerms {
  requestId: string;
  /** The source account that signs the permit. */
  depositor: string;
  sourceAsset: string;
  destinationAsset: string;
  destinationAccount: string;
  fulfillmentAmount: string;
  maxSourceAmount: string;
  quoteDeadlineSeconds: number;
  fulfillmentDeadlineSeconds: number;
}

/** What {@link verifyPreparedPayment} checks a prepared request against, besides the terms. */
export interface PreparedPaymentExpectations extends PreparedPaymentTerms {
  /** GET /v1/defaults for the source chain. */
  sourceDefaults: ChainDefaults;
  /** GET /v1/defaults for the destination chain; only its fulfillment proxy is checked. */
  destinationDefaults: Pick<ChainDefaults, 'fulfillmentProxy'>;
  /** When the prepare request was sent, by the caller's clock. */
  sentAt: Date;
  /** When its response was received, by the caller's clock. */
  receivedAt: Date;
}

/**
 * A prepared request that passed {@link verifyPreparedPayment}, ready to sign. It omits the
 * response's `request_hash`, which is not checked against the request: derive an identity
 * envelope's challenge with `computeRequestHash` from `@atum-labs/payment-gateway-client/signing`.
 */
export interface VerifiedPreparedPayment {
  paymentRequest: PaymentRequest;
  nextSteps: PrepareNextStep[];
  submitEndpoint: PreparePaymentResponse['submit_endpoint'];
  /**
   * Where the gateway prepares the identity proofs for this request, once its `sender_auth` is
   * signed: `PaymentsService.preparePresentation` calls it. Absent where the gateway does not, or
   * where it names an endpoint this version does not know.
   * `signDeclaration` and `buildEnvelopeForAccount` from `@atumlabs/payment-gateway-client/signing`
   * build the same proofs without it.
   */
  presentationEndpoint?: NonNullable<PreparePaymentResponse['presentation_endpoint']>;
  /** The depositRequestHash version the permit's witness commits to. */
  depositRequestHashVersion: 1 | 2;
  /**
   * The `X-Atum-Deposit-Request-Hash-V2` header the gateway sent with the prepared request, for
   * `serverPreparedPaymentShadow`. Diagnostic only and not checked. `null` when the response came
   * without it; absent when the response was not seen, on a transport that does not run response
   * interceptors.
   */
  depositRequestHashV2?: string | null;
}

/**
 * Thrown when a prepared payment or quote request is not the one the caller asked for, or not on
 * the corridor the gateway publishes. Nothing was signed or posted. `field` names what differs.
 */
export class PreparedPaymentMismatchError extends Error {
  override readonly name = 'PreparedPaymentMismatchError';
  /** The payment's request id, when the request was prepared by this client. */
  requestId?: string;
  /** The `X-Request-ID` the prepare call was sent with: the id the gateway logged it under. */
  gatewayRequestId?: string;

  constructor(
    readonly field: string,
    readonly expected: string,
    readonly actual: string,
    detail?: string,
  ) {
    super(
      `the prepared request does not match: ${field} is ${JSON.stringify(actual)}, expected ` +
        `${JSON.stringify(expected)}${detail ? ` (${detail})` : ''}`,
    );
  }

  /** Names the prepare call this request came from, so a report can be matched to its log line. */
  identify(requestId: string, gatewayRequestId: string): this {
    this.requestId = requestId;
    this.gatewayRequestId = gatewayRequestId;
    this.message += ` [request_id ${requestId}, X-Request-ID ${gatewayRequestId}]`;
    return this;
  }
}

/** Refuses unless `actual` is `expected`. */
export function requireEqual(
  field: string,
  expected: string,
  actual: string,
  detail?: string,
): void {
  if (actual !== expected) throw new PreparedPaymentMismatchError(field, expected, actual, detail);
}

/** The steps a prepared request needs, in order: sign it, then submit it. */
const NEXT_STEPS = ['sign_sender_auth', 'submit'];

/**
 * The response around the request. A step this build does not know must not be skipped, so any
 * other list of steps is refused.
 */
function checkEnvelope(response: PreparePaymentResponse): void {
  if (!isObject(response)) {
    throw new PreparedPaymentMismatchError('response', 'an object', JSON.stringify(response));
  }
  requireEqual('next_steps', JSON.stringify(NEXT_STEPS), JSON.stringify(response.next_steps));
  requireEndpoint('submit_endpoint', SUBMIT_ENDPOINT, response.submit_endpoint);
  requireEqual('funds_moved', 'false', JSON.stringify(response.funds_moved));
  if (typeof response.request_hash !== 'string' || !REQUEST_HASH.test(response.request_hash)) {
    throw new PreparedPaymentMismatchError(
      'request_hash',
      '0x and 64 lowercase hex digits',
      String(response.request_hash),
    );
  }
}

interface Endpoint {
  method: string;
  path: string;
}

const SUBMIT_ENDPOINT: Endpoint = { method: 'POST', path: '/v1/payments' };
const PRESENTATION_ENDPOINT: Endpoint = {
  method: 'POST',
  path: '/v1/payments/prepare/presentation',
};

/** Whether `actual` is the presentation endpoint this version calls. */
function isPresentationEndpoint(actual: unknown): boolean {
  const { method, path } = objectOr(actual);
  return method === PRESENTATION_ENDPOINT.method && path === PRESENTATION_ENDPOINT.path;
}

/** Refuses unless `actual` is `expected`: the signed request is sent there. */
export function requireEndpoint(field: string, expected: Endpoint, actual: unknown): void {
  const { method, path } = objectOr(actual);
  requireEqual(field, `${expected.method} ${expected.path}`, `${method} ${path}`);
}

const REQUEST_HASH = /^0x[0-9a-f]{64}$/;

/** How many entries `list` has, worded for a mismatch: `1 entry`, `2 entries`, `not a list`. */
export function entries(list: unknown): string {
  if (!Array.isArray(list)) return 'not a list';
  return list.length === 1 ? '1 entry' : `${list.length} entries`;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `value` if it is an object, else an empty one, so a missing member reads as undefined. */
function objectOr(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

/** The JSON object `text` holds, or undefined. */
function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The members a prepared request carries, object by object; it carries no others. */
const MEMBERS = {
  request: [
    'version',
    'request_id',
    'source',
    'destination',
    'fulfillment_amount',
    'max_source_amount',
    'quote_deadline',
    'fulfillment_deadline',
    'escrow_contract_address',
    'quote_selector',
    'fulfillment_proxy',
    'fulfillment_verifier',
    'sender_auth',
  ],
  asset: ['asset_identifier', 'account'],
  verifier: ['account', 'endpoint'],
  senderAuth: ['message_scheme', 'signed_messages'],
  signedMessage: ['message', 'message_prehash', 'signature'],
};

/** Refuses unless `value` is an object with exactly `members`. */
export function requireMembers(
  field: string,
  members: string[],
  value: unknown,
  detail?: string,
): void {
  const actual = isObject(value) ? Object.keys(value).sort() : [];
  const expected = [...members].sort();
  requireEqual(field, expected.join(','), actual.join(','), detail);
}

/**
 * Every member of the request is one the gateway's builder emits. The deposit's commitment does
 * not cover every member (who may bid, for one), so a member it does not emit is refused rather
 * than signed and submitted.
 */
function checkMembers(request: Record<string, unknown>): void {
  // A request on a newer minor than this build can carry members this build does not know.
  const minor = /^\d+\.(\d+)$/.exec(String(request?.version))?.[1];
  const detail =
    minor !== undefined && Number(minor) > Number(PAYMENT_REQUEST_VERSION.split('.')[1])
      ? `the request is version ${String(request?.version)}, newer than this build's ` +
        `${PAYMENT_REQUEST_VERSION}: upgrade @atumlabs/payment-gateway-client`
      : undefined;
  requireMembers('payment_request', MEMBERS.request, request, detail);
  requireMembers('payment_request.source', MEMBERS.asset, request.source, detail);
  const destination = Array.isArray(request.destination) ? request.destination : [];
  destination.forEach((entry, i) =>
    requireMembers(`payment_request.destination[${i}]`, MEMBERS.asset, entry, detail),
  );
  requireMembers(
    'payment_request.fulfillment_verifier',
    MEMBERS.verifier,
    request.fulfillment_verifier,
    detail,
  );
  requireMembers('payment_request.sender_auth', MEMBERS.senderAuth, request.sender_auth, detail);
  const senderAuth = request.sender_auth as { signed_messages?: unknown };
  const messages = Array.isArray(senderAuth.signed_messages) ? senderAuth.signed_messages : [];
  messages.forEach((entry, i) =>
    requireMembers(
      `payment_request.sender_auth.signed_messages[${i}]`,
      MEMBERS.signedMessage,
      entry,
      detail,
    ),
  );
}

/**
 * The request's version is this build's major, at any minor. A minor adds members, and a member
 * this build does not know is refused by {@link checkMembers}, which runs first; neither
 * depositRequestHash version hashes `version`. So a gateway on a higher minor that emits nothing
 * new still prepares requests this build signs.
 */
export function checkVersion(version: unknown): void {
  const [major] = PAYMENT_REQUEST_VERSION.split('.');
  const match = typeof version === 'string' ? /^(\d+)\.(\d+)$/.exec(version) : null;
  if (!match || match[1] !== major) {
    throw new PreparedPaymentMismatchError('version', `${major}.x`, String(version));
  }
}

/** The request is the payment the caller asked for: its id, accounts, assets and amounts. */
function checkTerms(request: PaymentRequest, terms: PreparedPaymentTerms): void {
  requireEqual('request_id', terms.requestId, request.request_id);
  requireAccount(
    'source.account',
    namespaceOf(terms.sourceAsset),
    terms.depositor,
    request.source.account,
  );
  requireAsset('source.asset_identifier', terms.sourceAsset, request.source.asset_identifier);
  requireEqual('destination', '1 entry', entries(request.destination));
  const [destination] = request.destination;
  requireAccount(
    'destination[0].account',
    namespaceOf(terms.destinationAsset),
    terms.destinationAccount,
    destination!.account,
  );
  requireAsset(
    'destination[0].asset_identifier',
    terms.destinationAsset,
    destination!.asset_identifier,
  );
  requireEqual('fulfillment_amount', terms.fulfillmentAmount, request.fulfillment_amount);
  requireEqual('max_source_amount', terms.maxSourceAmount, String(request.max_source_amount));
}

/**
 * The corridor is the one the gateway publishes, each member from its own leg: the escrow, the quote
 * selector and the fulfillment verifier from the source chain, the fulfillment proxy from the
 * destination chain.
 */
function checkCorridor(
  request: PaymentRequest,
  source: ChainDefaults,
  destination: Pick<ChainDefaults, 'fulfillmentProxy'>,
): void {
  requireAddress('escrow_contract_address', source.escrowContract, request.escrow_contract_address);
  requireAddress('quote_selector', source.quoteSelector, request.quote_selector);
  requireAddress(
    'fulfillment_verifier.account',
    source.fulfillmentVerifierAccount,
    request.fulfillment_verifier.account,
  );
  requireEqual(
    'fulfillment_verifier.endpoint',
    source.fulfillmentVerifierEndpoint,
    request.fulfillment_verifier.endpoint,
  );
  requireAddress('fulfillment_proxy', destination.fulfillmentProxy, request.fulfillment_proxy);
}

/** One unsigned EVM Permit2 message: the permit the depositor signs. Returns its typed data. */
function checkSenderAuth(request: PaymentRequest): string {
  const { message_scheme: scheme, signed_messages: messages } = request.sender_auth;
  requireEqual('sender_auth.message_scheme', 'EVM_PERMIT2', String(scheme));
  requireEqual('sender_auth.signed_messages', '1 entry', entries(messages));
  const [message] = messages;
  requireEqual('sender_auth.signed_messages[0].signature', '', message!.signature);
  if (typeof message!.message_prehash !== 'string') {
    throw new PreparedPaymentMismatchError(
      'sender_auth.signed_messages[0].message_prehash',
      'the EIP-712 typed data',
      String(message!.message_prehash),
    );
  }
  return message!.message_prehash;
}

/**
 * The depositRequestHash version the permit commits to, checked over `posted`, the request text that
 * will be submitted: the digest is the EIP-712 hash of the typed data, and the witness commits to
 * this request's destination and depositRequestHash, v1 or v2.
 */
function committedVersion(posted: string): 1 | 2 {
  let result;
  try {
    result = verifyRequestCommitment(posted, undefined, { depositRequestHashV2Mode: 'enforce' });
  } catch (error) {
    throw new PreparedPaymentMismatchError(
      'sender_auth',
      'a permit that commits to this request',
      'a permit that does not',
      error instanceof Error ? error.message : String(error),
    );
  }
  if (result.outcome !== 'verified') {
    throw new PreparedPaymentMismatchError(
      'sender_auth',
      'a permit that commits to this request',
      result.outcome,
      result.detail,
    );
  }
  return result.depositRequestHashVersion === 'v2' ? 2 : 1;
}

/** Refuses unless the two EVM addresses are the same, in any letter case. */
function requireAddress(field: string, expected: string, actual: unknown): void {
  if (typeof actual !== 'string' || actual.toLowerCase() !== expected.toLowerCase()) {
    throw new PreparedPaymentMismatchError(field, expected, String(actual));
  }
}

/** The namespace of an asset identifier's chain, `eip155` in `eip155:8453/erc20:0x...`. */
export function namespaceOf(assetIdentifier: string): string {
  return assetIdentifier.slice(0, assetIdentifier.indexOf(':')).toLowerCase();
}

/** Refuses unless the two accounts of a chain in `namespace` are the same: EVM hex in any case. */
export function requireAccount(
  field: string,
  namespace: string,
  expected: string,
  actual: string,
): void {
  if (typeof actual !== 'string' || !sameAccount(namespace, expected, actual)) {
    throw new PreparedPaymentMismatchError(field, expected, String(actual));
  }
}

/**
 * Refuses unless the two asset identifiers name the same chain, exactly, and the same token, EVM
 * hex in any case. An identifier that does not parse matches only itself.
 */
export function requireAsset(field: string, expected: string, actual: string): void {
  let same: boolean;
  try {
    const e = parseAssetIdentifier(expected);
    const a = parseAssetIdentifier(actual);
    same =
      e.chainId === a.chainId &&
      e.assetNamespace === a.assetNamespace &&
      sameAccount(e.namespace, e.tokenAddress, a.tokenAddress);
  } catch {
    same = expected === actual;
  }
  if (!same) throw new PreparedPaymentMismatchError(field, expected, String(actual));
}

/** The token address of an `eip155` asset identifier, `<chain>/erc20:<address>`. */
function tokenOf(assetIdentifier: string): string {
  return assetIdentifier.slice(assetIdentifier.indexOf('/') + 1).replace(/^erc20:/, '');
}

/**
 * The permit's typed data authorizes exactly this transfer: on the source chain's Permit2, the
 * source token up to the spend cap, to the escrow, reserved by the quote selector and released by
 * the fulfillment verifier, under the nonce the request id and depositor derive.
 */
function checkPermit(typedDataText: string, expected: PreparedPaymentExpectations): void {
  const typedData = parseObject(typedDataText);
  if (!typedData) {
    throw new PreparedPaymentMismatchError('permit', 'EIP-712 typed data', typedDataText);
  }
  const domain = objectOr(typedData.domain);
  const message = objectOr(typedData.message);
  const permitted = objectOr(message.permitted);
  const witness = objectOr(message.witness);
  const source = expected.sourceDefaults;

  const chainId = expected.sourceAsset.slice(0, expected.sourceAsset.indexOf('/')).split(':')[1]!;
  let signedChainId: string;
  try {
    signedChainId = BigInt(String(domain.chainId)).toString();
  } catch {
    signedChainId = String(domain.chainId);
  }
  requireEqual('permit.domain.chainId', chainId, signedChainId);
  requireAddress(
    'permit.domain.verifyingContract',
    source.permit2Contract ?? PERMIT2_CONTRACT_ADDRESS,
    domain.verifyingContract,
  );
  requireAddress('permit.message.permitted.token', tokenOf(expected.sourceAsset), permitted.token);
  requireEqual(
    'permit.message.permitted.amount',
    expected.maxSourceAmount,
    String(permitted.amount),
  );
  requireAddress('permit.message.spender', source.escrowContract, message.spender);
  requireAddress('permit.message.witness.reserver', source.quoteSelector, witness.reserver);
  requireAddress(
    'permit.message.witness.releaser',
    source.fulfillmentVerifierAccount,
    witness.releaser,
  );
  requireEqual(
    'permit.message.nonce',
    deterministicPermitNonce({
      requestId: expected.requestId,
      depositor: expected.depositor,
    }).toString(),
    String(message.nonce),
  );
}

/** How far the quote deadline may sit from the requested window, by the caller's clock. */
export const QUOTE_DEADLINE_SLACK_MS = 120_000;
/** How far past the fulfillment deadline's second the permit may stay valid. */
const PERMIT_DEADLINE_SLACK_SECONDS = 60;

/** An RFC 3339 UTC time as whole seconds and milliseconds, any number of fraction digits. */
export function instant(field: string, value: unknown): { seconds: number; ms: number } {
  const match =
    typeof value === 'string'
      ? /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/.exec(value)
      : null;
  const whole = match ? Date.parse(`${match[1]}Z`) : NaN;
  if (!match || Number.isNaN(whole)) {
    throw new PreparedPaymentMismatchError(field, 'an RFC 3339 UTC time', String(value));
  }
  const fraction = Number(`0.${match[2] ?? '0'}`);
  return { seconds: whole / 1000, ms: whole + Math.floor(fraction * 1000) };
}

/** The windows a prepare call asked for, and when it was sent and answered, by the caller's clock. */
export interface DeadlineWindows {
  quoteDeadlineSeconds: number;
  fulfillmentDeadlineSeconds: number;
  sentAt: Date;
  receivedAt: Date;
}

/** The gap between the two deadlines is the requested gap, to the second. */
export function checkDeadlineGap(
  quote: { ms: number },
  fulfillment: { ms: number },
  expected: DeadlineWindows,
): void {
  const gap = (expected.fulfillmentDeadlineSeconds - expected.quoteDeadlineSeconds) * 1000;
  if (Math.abs(fulfillment.ms - quote.ms - gap) > 1000) {
    throw new PreparedPaymentMismatchError(
      'fulfillment_deadline',
      `${gap / 1000} s after quote_deadline`,
      `${(fulfillment.ms - quote.ms) / 1000} s after it`,
    );
  }
}

/**
 * The quote deadline is the requested window from when the request was sent, by the caller's
 * clock, give or take two minutes for the two clocks.
 */
export function checkQuoteDeadlineWindow(
  quote: { ms: number },
  stamped: string,
  expected: DeadlineWindows,
): void {
  const window = expected.quoteDeadlineSeconds * 1000;
  const earliest = expected.sentAt.getTime() + window - QUOTE_DEADLINE_SLACK_MS;
  const latest = expected.receivedAt.getTime() + window + QUOTE_DEADLINE_SLACK_MS;
  if (quote.ms < earliest || quote.ms > latest) {
    throw new PreparedPaymentMismatchError(
      'quote_deadline',
      `${new Date(earliest).toISOString()} to ${new Date(latest).toISOString()}`,
      stamped,
      'check the clock of the machine running this client',
    );
  }
}

/**
 * The deadlines the gateway stamped are the windows asked for: the gap between them is the
 * requested gap, the permit stays valid from the fulfillment deadline's second to a minute past it,
 * and the quote deadline is the requested window from when the request was sent, by the caller's
 * clock, give or take two minutes for the two clocks.
 */
function checkDeadlines(
  request: PaymentRequest,
  typedDataText: string,
  expected: PreparedPaymentExpectations,
): void {
  const quote = instant('quote_deadline', request.quote_deadline);
  const fulfillment = instant('fulfillment_deadline', request.fulfillment_deadline);

  checkDeadlineGap(quote, fulfillment, expected);

  const message = objectOr(parseObject(typedDataText)?.message);
  const deadline = Number(message.deadline);
  if (
    !Number.isInteger(deadline) ||
    deadline < fulfillment.seconds ||
    deadline > fulfillment.seconds + PERMIT_DEADLINE_SLACK_SECONDS
  ) {
    throw new PreparedPaymentMismatchError(
      'permit.message.deadline',
      `${fulfillment.seconds} to ${fulfillment.seconds + PERMIT_DEADLINE_SLACK_SECONDS}`,
      String(message.deadline),
    );
  }

  checkQuoteDeadlineWindow(quote, String(request.quote_deadline), expected);
}

/** The depositRequestHash version a deposit from a chain with these defaults signs. */
function versionToSign(defaults: ChainDefaults): 1 | 2 {
  return depositRequestHashVersionsOf(defaults).includes(2) ? 2 : 1;
}

/**
 * Checks a POST /v1/payments/prepare response against the caller's terms and the gateway's
 * published defaults, before anything is signed.
 */
export function verifyPreparedPayment(
  response: PreparePaymentResponse,
  expected: PreparedPaymentExpectations,
): VerifiedPreparedPayment {
  checkEnvelope(response);
  checkMembers(response.payment_request as unknown as Record<string, unknown>);
  checkVersion(response.payment_request.version);
  checkTerms(response.payment_request, expected);
  checkCorridor(response.payment_request, expected.sourceDefaults, expected.destinationDefaults);
  const typedData = checkSenderAuth(response.payment_request);
  checkPermit(typedData, expected);
  checkDeadlines(response.payment_request, typedData, expected);
  const version = committedVersion(JSON.stringify(response.payment_request));
  const wanted = versionToSign(expected.sourceDefaults);
  if (version !== wanted) {
    throw new PreparedPaymentMismatchError(
      'depositRequestHashVersion',
      String(wanted),
      String(version),
    );
  }
  return {
    paymentRequest: response.payment_request,
    nextSteps: response.next_steps,
    submitEndpoint: response.submit_endpoint,
    ...(isPresentationEndpoint(response.presentation_endpoint) && {
      presentationEndpoint: response.presentation_endpoint,
    }),
    depositRequestHashVersion: version,
  };
}
