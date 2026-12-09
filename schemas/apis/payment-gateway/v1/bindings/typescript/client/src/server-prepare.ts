// What PaymentGatewayClient.preparePaymentOnServer needs besides the network: the checks on its
// inputs and the conversion of amounts to the decimal strings POST /v1/payments/prepare takes.

import { ethers } from 'ethers';
import type { BaseHttpRequest } from './generated/core/BaseHttpRequest';
import type { PreparedPaymentTerms } from './prepared-payment';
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
  /** How long the auction stays open, in whole seconds. Defaults to the local builder's. */
  quoteDeadlineSeconds?: number;
  /** Seconds by which the payout must be mined, whole. Defaults to the local builder's. */
  fulfillmentDeadlineSeconds?: number;
  /** The clock the quote deadline is checked by. Defaults to `Date.now`. */
  now?: () => number;
}

/** `http` with `name: value` added to every request's headers. */
export function withHeader(http: BaseHttpRequest, name: string, value: string): BaseHttpRequest {
  return {
    config: http.config,
    request: (options) =>
      http.request({ ...options, headers: { ...options.headers, [name]: value } }),
  } as BaseHttpRequest;
}

/** A fresh id for one gateway call's `X-Request-ID`: 128 random bits as 32 hex digits. */
export function newGatewayRequestId(): string {
  return ethers.hexlify(ethers.randomBytes(16)).slice(2);
}
