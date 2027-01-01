// The `X-Atum-Sdk-Version` header: which release of this client built a request. Optional and
// informational. The gateway logs it so a change can be sized against the callers it reaches; it
// never requires it and never changes how it answers on it, so a gateway that ignores it answers
// exactly as before.

import type { AxiosRequestConfig } from 'axios';
import { Interceptors, type OpenAPIConfig } from './generated/core/OpenAPI';
import { PACKAGE_VERSION } from './version';

/** The request header that carries {@link SDK_VERSION}. */
export const SDK_VERSION_HEADER = 'X-Atum-Sdk-Version';

/**
 * The version this client sends in {@link SDK_VERSION_HEADER}: the package version, injected from
 * `package.json` at build time (see src/version.ts and tsup.config.ts), never a literal.
 */
export const SDK_VERSION: string = PACKAGE_VERSION;

/**
 * The caller's request interceptors, then one that adds `X-Atum-Sdk-Version: <SDK_VERSION>` to
 * every request unless the request already carries that header under any casing (from `HEADERS`
 * in the client config): a value the caller sets is theirs and is sent as given. The header is
 * added once, as one key, so it reaches the gateway once.
 *
 * Fresh chain, as in withRequestTimeout, so the caller's `Interceptors` object is not mutated.
 */
export function withSdkVersionHeader(config: Partial<OpenAPIConfig>): Partial<OpenAPIConfig> {
  const request = new Interceptors<AxiosRequestConfig>();
  for (const fn of config.interceptors?.request?._fns ?? []) request.use(fn);
  request.use((requestConfig) => {
    const headers = (requestConfig.headers ?? {}) as Record<string, unknown>;
    const lower = SDK_VERSION_HEADER.toLowerCase();
    if (Object.keys(headers).some((name) => name.toLowerCase() === lower)) return requestConfig;
    requestConfig.headers = { ...headers, [SDK_VERSION_HEADER]: SDK_VERSION } as never;
    return requestConfig;
  });
  return {
    ...config,
    interceptors: { request, response: config.interceptors?.response ?? new Interceptors() },
  };
}
