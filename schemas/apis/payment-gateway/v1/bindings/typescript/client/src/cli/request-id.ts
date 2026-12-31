import { randomInt } from 'crypto';

/**
 * The request id a command generates when `--request-id` is not given: `<prefix>-<ms>-<7 base-36
 * characters>`. The suffix comes from a cryptographic source, since the request id seeds the
 * deposit nonce.
 *
 * @param prefix - e.g. `pmt-gw-cli`
 */
export function generatedRequestId(prefix: string): string {
  const suffix = randomInt(36 ** 7)
    .toString(36)
    .padStart(7, '0');
  return `${prefix}-${Date.now()}-${suffix}`;
}
