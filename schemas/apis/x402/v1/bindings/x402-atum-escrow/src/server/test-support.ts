/**
 * Test-only helpers for driving {@link AtumEscrowServerScheme} the way `x402ResourceServer`
 * does.
 *
 * A complete 402 takes TWO hooks: `enhancePaymentRequirements` builds each accept (`payTo` and
 * the `extra.atum` block), then `enrichPaymentRequiredResponse` declares the
 * `payment-identifier` extension on the response as a whole. A test that runs only the first
 * gets accepts a payer can read but no declaration telling it to name the purchase; one that
 * runs only the second gets a declaration and no corridor data. The second hook also binds the
 * accept to its page (`extra.atumResource`), `GET /paid` unless another URL is given. These helpers run both, in
 * x402's order, so tests exercise the same shape a real payer receives.
 *
 * {@link paymentRequiredFor} and {@link payerClient} build the two ends of a payment on the real
 * `@x402/core` classes, and {@link x402AtLeast} tells the supported releases apart.
 *
 * Also the shared ways to capture a thrown or rejected error, and to assert one is the
 * config error a merchant would catch.
 *
 * NOT exported from the package (`package.json#exports` lists only client/server/facilitator/
 * fetch) — internal test surface, excluded from the published `dist`.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { expect } from 'vitest';
import { x402Client } from '@x402/core/client';
import { x402ResourceServer } from '@x402/core/server';
import type {
  Network,
  PaymentRequired,
  PaymentRequirements,
  Price,
  SchemeNetworkClient,
} from '@x402/core/types';
import {
  AtumEscrowConfigError,
  type AtumEscrowConfigErrorCode,
  type AtumEscrowServerScheme,
} from './index';

/** The installed `@x402/core` version, read from disk: the package does not export its manifest. */
const X402_CORE_VERSION = ((): string => {
  let dir = dirname(createRequire(import.meta.url).resolve('@x402/core/client'));
  for (;;) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (manifest.name === '@x402/core' && manifest.version) return manifest.version;
    } catch {
      // No manifest here; look one directory up.
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error('cannot find the installed @x402/core manifest');
    dir = parent;
  }
})();

/**
 * Whether the installed `@x402/core` is 2.`minor` or later. Gate a test on this and not on the API
 * it needs, so that an API a later release removes fails the test instead of skipping it.
 */
export function x402AtLeast(minor: number): boolean {
  const [major, installed] = X402_CORE_VERSION.split('.').map(Number);
  return major! > 2 || (major === 2 && installed! >= minor);
}

/** The spend controls `x402Client` has from 2.23 on, typed here so tests compile on 2.17 too. */
export interface SpendControlledClient {
  setSpendControls(controls: {
    allowedAssets: true | { network: Network; asset: string; maxAmountPerPayment?: string }[];
  }): unknown;
}

/**
 * A payer that pays on `network` through `scheme`, in any token: from 2.23 on, `x402Client` refuses
 * every token until it is allowed. A test about the payer's spend controls builds its own client.
 *
 * @param select - which of a 402's options to pay; the first by default
 */
export function payerClient(
  scheme: SchemeNetworkClient,
  network: Network,
  select?: ConstructorParameters<typeof x402Client>[0],
): x402Client {
  const client = new x402Client(select);
  if (x402AtLeast(23)) {
    (client as unknown as SpendControlledClient).setSpendControls({ allowedAssets: true });
  }
  return client.register(network, scheme);
}

/** The route-level fields a merchant declares beside the price. */
export interface RouteFields {
  /** The route's own `extra`, merged over whatever the price resolved to, as core merges it. */
  extra?: Record<string, unknown>;
  payTo?: string;
  maxTimeoutSeconds?: number;
}

/**
 * The base requirement core hands `enhancePaymentRequirements` for a route: the scheme's own
 * `parsePrice` result, with the route's `extra` spread over the price's, exactly as core's
 * `buildPaymentRequirements` shapes it. The requirement hook only accepts a base its own
 * `parsePrice` priced, so a test wanting an accept goes through here instead of writing the base
 * by hand; a test that needs a malformed base alters this one afterwards.
 *
 * @param scheme - the server scheme that prices the route
 * @param price - the route's price, as a merchant declares it
 * @param network - the source network the route is offered on
 * @param route - the route's own `extra`, `payTo` and timeout
 * @returns the un-enhanced base requirement
 */
export async function pricedBase(
  scheme: AtumEscrowServerScheme,
  price: Price,
  network: Network,
  route: RouteFields = {},
): Promise<PaymentRequirements> {
  const parsed = await scheme.parsePrice(price, network);
  return {
    scheme: scheme.scheme,
    network,
    amount: parsed.amount,
    asset: parsed.asset,
    payTo: route.payTo ?? '',
    maxTimeoutSeconds: route.maxTimeoutSeconds ?? 60,
    extra: { ...parsed.extra, ...route.extra },
  };
}

/**
 * The requirement core builds for a route: {@link pricedBase} run through
 * `enhancePaymentRequirements`.
 */
export async function pricedRequirement(
  scheme: AtumEscrowServerScheme,
  price: Price,
  network: Network,
  route: RouteFields = {},
): Promise<PaymentRequirements> {
  return scheme.enhancePaymentRequirements(await pricedBase(scheme, price, network, route));
}

/**
 * Build a complete requirement by running both server hooks in x402's order.
 *
 * @param scheme - the server scheme under test
 * @param base - the base requirement, as {@link pricedBase} shapes it
 * @param url - the URL of the HTTP request the 402 answers
 * @returns the enriched requirement and the extensions the scheme declared on the 402
 */
export async function buildRequirement(
  scheme: AtumEscrowServerScheme,
  base: PaymentRequirements,
  url = 'https://example.test/paid',
): Promise<{ requirement: PaymentRequirements; extensions: Record<string, unknown> }> {
  const enhanced = await scheme.enhancePaymentRequirements(base);
  // Mirror the live shape: core hands the hook the live accepts array and the 402 it is
  // assembling, and reads back both the returned accepts and whatever the scheme declared.
  const paymentRequiredResponse = {
    x402Version: 2,
    resource: { url: 'https://example.test/paid' },
    accepts: [enhanced],
  } as unknown as Parameters<
    NonNullable<AtumEscrowServerScheme['enrichPaymentRequiredResponse']>
  >[0]['paymentRequiredResponse'];

  const accepts = await scheme.enrichPaymentRequiredResponse({
    requirements: [enhanced],
    resourceInfo: { url: 'https://example.test/paid' },
    paymentRequiredResponse,
    // An HTTP GET for `url`, so the accept is bound to its page as a live 402 would be.
    transportContext: httpRequest(url),
  } as Parameters<NonNullable<AtumEscrowServerScheme['enrichPaymentRequiredResponse']>>[0]);

  return {
    requirement: accepts[0]!,
    extensions: (paymentRequiredResponse.extensions ?? {}) as Record<string, unknown>,
  };
}

/**
 * The 402 the real resource server answers a GET for `url` with, offering one option.
 *
 * @param declaredExtensions - extensions the route declares itself
 * @returns the 402, and the server that built it
 */
export async function paymentRequiredFor(
  scheme: AtumEscrowServerScheme,
  network: Network,
  price: Price,
  url: string,
  declaredExtensions?: Record<string, unknown>,
): Promise<{ server: x402ResourceServer; paymentRequired: PaymentRequired }> {
  const server = new x402ResourceServer().register(network, scheme);
  const paymentRequired = await server.createPaymentRequiredResponse(
    [await pricedRequirement(scheme, price, network)],
    { url },
    undefined,
    declaredExtensions,
    httpRequest(url),
  );
  return { server, paymentRequired };
}

/** The request fields an Express handler exposes, as `@x402/express` reads them. */
export interface ExpressLikeRequest {
  method?: string;
  protocol?: string;
  host?: string;
  /** The full request target, including any mount prefix and the query string. */
  originalUrl: string;
  /** The mount-relative path Express reports as `req.path`. */
  path: string;
  /** The parsed query Express reports as `req.query`. */
  query: unknown;
}

/**
 * The transport context core builds from an `@x402/express` adapter: `getUrl()` joins
 * `req.protocol`, the Host header and `req.originalUrl`, `getPath()` is `req.path` and
 * `getQueryParams()` is `req.query`.
 */
export function expressTransport(req: ExpressLikeRequest) {
  const host = req.host ?? 'example.test';
  const adapter = {
    getHeader: (name: string) => (name.toLowerCase() === 'host' ? host : undefined),
    getMethod: () => req.method ?? 'GET',
    getPath: () => req.path,
    getUrl: () => `${req.protocol ?? 'http'}://${host}${req.originalUrl}`,
    getQueryParams: () => req.query,
  };
  return { request: { adapter, path: adapter.getPath(), method: adapter.getMethod() } };
}

/** An unmounted HTTP request for `url`, with each query value parsed as a single string. */
export function httpRequest(url: string, method = 'GET') {
  const parsed = new URL(url);
  return expressTransport({
    method,
    protocol: parsed.protocol.slice(0, -1),
    host: parsed.host,
    originalUrl: `${parsed.pathname}${parsed.search}`,
    path: parsed.pathname,
    query: Object.fromEntries(parsed.searchParams),
  });
}

/** Awaits `pending` and returns what it rejected with, or `undefined` if it resolved. */
export async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
  try {
    await pending;
  } catch (err) {
    return err;
  }
  return undefined;
}

/** Runs `build` and returns what it threw, or `undefined` if it returned normally. */
export function thrownBy(build: () => unknown): unknown {
  try {
    build();
  } catch (err) {
    return err;
  }
  return undefined;
}

/**
 * Asserts `err` is an {@link AtumEscrowConfigError} carrying `code` and, when given, naming
 * `network`. Returns the narrowed error so a caller can go on to assert its message.
 *
 * @param err - what the code under test threw or rejected with
 * @param code - the config error code it must carry
 * @param network - the network it must name; omit to leave `network` unchecked
 * @returns `err`, narrowed
 */
export function expectConfigError(
  err: unknown,
  code: AtumEscrowConfigErrorCode,
  network?: string,
): AtumEscrowConfigError {
  expect(err).toBeInstanceOf(AtumEscrowConfigError);
  expect(err).toBeInstanceOf(Error);
  const configError = err as AtumEscrowConfigError;
  expect(configError.name).toBe('AtumEscrowConfigError');
  expect(configError.code).toBe(code);
  if (network !== undefined) expect(configError.network).toBe(network);
  return configError;
}
