import type { PaymentGatewayClient } from '../index';
import { ApiError } from '../generated/core/ApiError';

/** The gateway the client sends to, from `--gateway`, `GATEWAY_URL` or the default. */
export function gatewayLine(client: PaymentGatewayClient): string {
  return `Gateway: ${client.request.config.BASE || '(same origin)'}`;
}

/**
 * The gateway answered 404, to the call itself or to one an error wraps as its `cause`, as
 * `fetchChainDefaults` does: this gateway holds no such id or chain.
 */
export function isNotFound(error: unknown): boolean {
  const is404 = (e: unknown) => e instanceof ApiError && e.status === 404;
  return is404(error) || (error instanceof Error && is404(error.cause));
}
