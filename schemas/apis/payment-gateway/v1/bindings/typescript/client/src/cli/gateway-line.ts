import type { PaymentGatewayClient } from '../index';
import { ApiError } from '../generated/core/ApiError';
import { hosts } from '../hosts.generated';

const ATUM_ORIGINS = [hosts.paymentGateway.mainnet, hosts.paymentGateway.testnet].map(
  (url) => new URL(url).origin,
);

/** The gateway the client sends to, from `--gateway`, `GATEWAY_URL` or the default. */
export function gatewayLine(client: PaymentGatewayClient): string {
  const base = client.request.config.BASE;
  return `Gateway: ${base ? printableGateway(base) : '(same origin)'}`;
}

/**
 * Whether a gateway URL carries a login or a query, either of which can hold a secret, or cannot be
 * read at all. Such a URL is never printed as given.
 */
export function gatewayHoldsSecret(url: string): boolean {
  try {
    const parsed = new URL(url);
    return Boolean(parsed.username || parsed.password || parsed.search);
  } catch {
    return true;
  }
}

/** The gateway URL as it may be printed: a login becomes `<login>` and a query `<query>`. */
export function printableGateway(url: string): string {
  if (!gatewayHoldsSecret(url)) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return '(a gateway URL that is not printed)';
  }
  const login = parsed.username || parsed.password ? '<login>@' : '';
  return `${parsed.protocol}//${login}${parsed.host}${parsed.pathname}${parsed.search ? '?<query>' : ''}`;
}

/**
 * The gateway an award is about to go to, marked when it is not an Atum one: the pay line names the
 * escrow but not the fulfillment verifier, which also comes from the gateway. Shows the URL's
 * origin, because `https://<Atum host>@other.example` sends to `other.example`.
 */
export function confirmGatewayLine(client: PaymentGatewayClient): string {
  const origin = originOf(client.request.config.BASE);
  if (origin !== undefined && ATUM_ORIGINS.includes(origin)) return `Gateway: ${origin}`;
  const line = origin === undefined ? gatewayLine(client) : `Gateway: ${origin}`;
  return `${line}   ⚠ not an Atum gateway; it also chooses who can release the deposit`;
}

/** `undefined` for text that is no URL, and for a scheme without an origin, as in `host:8080`. */
function originOf(url: string): string | undefined {
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}

/**
 * The gateway answered 404, to the call itself or to one an error wraps as its `cause`, as
 * `fetchChainDefaults` does: this gateway holds no such id or chain.
 */
export function isNotFound(error: unknown): boolean {
  const is404 = (e: unknown) => e instanceof ApiError && e.status === 404;
  return is404(error) || (error instanceof Error && is404(error.cause));
}
