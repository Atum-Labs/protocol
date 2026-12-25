// What PaymentGatewayClient.preparePaymentOnServer needs besides the network: the checks on its
// inputs and the conversion of amounts to the decimal strings POST /v1/payments/prepare takes.

import { ethers } from 'ethers';
import type { AxiosResponse } from 'axios';
import type { ChainDefaults } from './chain-adapters';
import type { BaseHttpRequest } from './generated/core/BaseHttpRequest';
import { Interceptors, type OpenAPIConfig } from './generated/core/OpenAPI';
import type { PreparedPaymentTerms } from './prepared-payment';
import type { CreateQuoteRequest } from './generated/types.gen';
import { parseAssetIdentifier } from './asset-identifier';
import { sameAccount } from './award-quote';

/**
 * An amount in a token's smallest units written as a decimal string of whole tokens, with no
 * trailing zeros: 1020000 units of a 6-decimal token is `1.02`.
 */
export function unitsToDecimal(units: string, decimals: number): string {
  return ethers.formatUnits(BigInt(units), decimals).replace(/\.0$/, '');
}

/**
 * The decimals `/v1/defaults` lists for the asset's token, from the defaults of the asset's chain.
 * Prepare converts the decimal amounts back with the same list. A token it does not list, or
 * lists without usable decimals, is refused: nothing can be prepared for it.
 */
export function listedDecimals(defaults: unknown, assetIdentifier: string): number {
  const { namespace, tokenAddress } = parseAssetIdentifier(assetIdentifier);
  const tokens = (defaults as { tokens?: unknown } | null)?.tokens;
  const token = (Array.isArray(tokens) ? tokens : []).find(
    (t: { address?: unknown }) =>
      typeof t?.address === 'string' && sameAccount(namespace, t.address, tokenAddress),
  ) as { decimals?: unknown } | undefined;
  const decimals = token?.decimals;
  if (
    typeof decimals !== 'number' ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 36
  ) {
    throw new Error(`payment-gateway-client: the gateway lists no decimals for ${assetIdentifier}`);
  }
  return decimals;
}

/**
 * Refuses what server prepare cannot build, before any request: a source that is not EVM (the
 * client checks the prepared permit as EVM Permit2 typed data, and the gateway prepares EVM only)
 * and a window that is not whole seconds (the contract takes integers).
 */
export function assertServerPreparable(
  sourceAsset: string,
  windows: { quoteDeadlineSeconds: number; fulfillmentDeadlineSeconds: number },
): void {
  const { namespace } = parseAssetIdentifier(sourceAsset);
  if (namespace !== 'eip155') {
    throw new Error(
      `payment-gateway-client: server prepare prepares EVM Permit2 deposits only, and ` +
        `${sourceAsset} is on ${namespace}; build the request locally with preparePaymentRequest`,
    );
  }
  for (const [name, value] of Object.entries(windows)) {
    if (!Number.isInteger(value)) {
      throw new Error(`payment-gateway-client: ${name} must be whole seconds, got ${value}`);
    }
  }
}

/** What {@link PaymentGatewayClient.preparePaymentOnServer} asks the gateway to prepare. */
export interface ServerPreparePaymentParams extends Omit<
  PreparedPaymentTerms,
  'quoteDeadlineSeconds' | 'fulfillmentDeadlineSeconds'
> {
  /**
   * How long the auction stays open, in whole seconds. Defaults to the local builder's
   * (`DEFAULT_PAYMENT_QUOTE_DEADLINE_SECONDS`), not to the gateway's. Signing comes out of it,
   * so pass a larger value when the signer waits for a person to approve, and raise
   * `fulfillmentDeadlineSeconds` by the same amount.
   */
  quoteDeadlineSeconds?: number;
  /** Seconds by which the payout must be mined, whole. Defaults to the local builder's. */
  fulfillmentDeadlineSeconds?: number;
  /** The clock the quote deadline is checked by. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Corridor addresses to check the prepared request against instead of the gateway's
   * `GET /v1/defaults`, as `preparePaymentRequest` takes them, so a gateway that publishes and
   * prepares the wrong corridor is refused. A pinned side is not fetched, except that a source
   * pinned without a depositRequestHash version still reads the versions the gateway publishes.
   */
  resolvedDefaults?: {
    source?: ChainDefaults;
    destination?: Pick<ChainDefaults, 'fulfillmentProxy'>;
  };
}

/** What {@link PaymentGatewayClient.prepareQuoteRequestOnServer} asks the gateway to prepare. */
export interface ServerPrepareQuoteRequestParams {
  requestId: string;
  /** The source account that will sign the deposit at award. */
  depositor: string;
  sourceAsset: string;
  destinationAsset: string;
  destinationAccount: string;
  /** The amount to deliver, in the destination token's smallest units. */
  fulfillmentAmount: string;
  /** The most the source may pay, in the source token's smallest units. Omit it for no cap. */
  maxSourceAmount?: string;
  /** The account that signs the award's reserve. Defaults to `depositor`. */
  quoteSelector?: string;
  settlerRequirements?: CreateQuoteRequest['settler_requirements'];
  /** How long the auction stays open, in whole seconds. Defaults to `prepareQuoteRequest`'s. */
  quoteDeadlineSeconds?: number;
  /** Seconds by which the payout must be mined, whole. Defaults to `prepareQuoteRequest`'s. */
  fulfillmentDeadlineSeconds?: number;
  /** The clock the quote deadline is checked by. Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * A pinned source's defaults, with the depositRequestHash versions `fetchPublished` reads when the
 * pin names none, so a pin taken before the versions were published is not read as v1 only. The
 * prepared permit's commitment is still checked at whichever version it names.
 */
export async function pinnedSourceDefaults(
  pinned: ChainDefaults,
  fetchPublished: () => Promise<ChainDefaults>,
): Promise<ChainDefaults> {
  if (pinned.depositRequestHashVersions != null || pinned.depositRequestHashVersion != null) {
    return pinned;
  }
  const { depositRequestHashVersion, depositRequestHashVersions } = await fetchPublished();
  return { ...pinned, depositRequestHashVersion, depositRequestHashVersions };
}

/** `http` with `name: value` added to every request's headers. */
export function withHeader(http: BaseHttpRequest, name: string, value: string): BaseHttpRequest {
  return {
    config: http.config,
    request: (options) =>
      http.request({ ...options, headers: { ...options.headers, [name]: value } }),
  } as BaseHttpRequest;
}

/**
 * A transport like `http` that also hands `onResponse` each response it receives, so a caller can
 * read a header the generated services drop. It is a new instance of `http`'s class whose response
 * interceptors are `http`'s followed by the observer; `http` and its interceptors are unchanged. A
 * transport that does not run response interceptors never calls `onResponse`.
 */
export function withResponseObserver(
  http: BaseHttpRequest,
  onResponse: (response: AxiosResponse) => void,
): BaseHttpRequest {
  const response = new Interceptors<AxiosResponse>();
  for (const fn of http.config.interceptors.response._fns) response.use(fn);
  response.use((r) => {
    onResponse(r);
    return r;
  });
  const Transport = http.constructor as new (config: OpenAPIConfig) => BaseHttpRequest;
  return new Transport({
    ...http.config,
    interceptors: { request: http.config.interceptors.request, response },
  });
}

/** The string value of the response header `name`, in any letter case, or undefined. */
export function responseHeader(response: AxiosResponse, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(response.headers ?? {})) {
    if (key.toLowerCase() === wanted && typeof value === 'string') return value;
  }
  return undefined;
}

/** A fresh id for one gateway call's `X-Request-ID`: 128 random bits as 32 hex digits. */
export function newGatewayRequestId(): string {
  return ethers.hexlify(ethers.randomBytes(16)).slice(2);
}
