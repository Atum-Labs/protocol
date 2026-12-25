/**
 * atum-escrow server mechanism — the resource-server (merchant) side.
 *
 * Implements the x402 SchemeNetworkServer for the `atum-escrow` scheme:
 *   - parsePrice turns the merchant's receive-side amount into the source-side cap:
 *     fulfillmentAmount plus markup, converted into the atomic units of the source token the
 *     payer will fund.
 *   - enhancePaymentRequirements points `payTo` at the source escrow (funds lock in
 *     escrow, not with the merchant) and attaches the `extra.atum` block — the
 *     receive-side destination, contract/role addresses, and deadline budgets the
 *     client needs to build the payment locally, with no gateway round-trip.
 *   - enrichPaymentRequiredResponse declares the standard `payment-identifier`
 *     extension, so a payer knows it must name the purchase it is paying for, and adds
 *     `extra.atumResource`, the page the payment is bound to.
 *
 * The merchant's receive-side and the corridor addresses are configuration, not
 * derived from the price string, so the scheme is constructed with them.
 */

import { z } from 'zod';
import { publishedDepositRequestHashVersions } from '@atum-labs/payment-request-sender-auth';
import type {
  SchemeNetworkServer,
  Price,
  Network,
  AssetAmount,
  PaymentRequirements,
  SchemePaymentRequiredContext,
} from '@x402/core/types';
import { caipEqual, formatZodError } from '../internal';
import { DEFAULT_PEG_GROUPS, comparable } from '../peg';
import { MAX_TOKEN_DECIMALS, maxSourceAmount } from '../source-cap';
import type { AtumEscrowExtra } from '../contract';
import {
  PAYMENT_IDENTIFIER,
  declarePaymentIdentifier,
  type PaymentIdentifierExtension,
} from '../payment-identifier';
import {
  ATUM_RESOURCE_EXTRA_KEY,
  ATUM_RESOURCE_MAX_LENGTH,
  atumEscrowCanonicalQuery,
  atumEscrowResource,
  hasAtumResource,
  isValidAtumResource,
} from '../request-id';

const ATUM_ESCROW_SCHEME = 'atum-escrow';

/** The HTTP request fields core passes in `transportContext.request`, when the 402 is for HTTP. */
interface HttpRequestLike {
  method?: unknown;
  path?: unknown;
  adapter?: { getUrl?: unknown; getQueryParams?: unknown; getHeader?: unknown };
}

/** The part of `url` after `://` plus the Host header, so a `?` in the Host is not read as a query. */
function afterHost(adapter: { getHeader?: unknown }, url: string): string {
  const host =
    typeof adapter.getHeader === 'function'
      ? (adapter.getHeader as (name: string) => unknown).call(adapter, 'host')
      : undefined;
  if (typeof host !== 'string' || host === '') return url;
  // Cut only right after the scheme; any other layout keeps the whole URL, which fails closed.
  const at = url.indexOf('://');
  return at >= 0 && url.startsWith(host, at + 3) ? url.slice(at + 3 + host.length) : url;
}

/**
 * The page a 402 is for, as published in `extra.atumResource`. Over HTTP it is the path core
 * routed on plus the canonical form of the parsed query; otherwise it is `resourceInfo.url`.
 */
function resourceOf(context: SchemePaymentRequiredContext): string {
  const request = (context.transportContext as { request?: HttpRequestLike } | undefined)?.request;
  const adapter = request?.adapter;
  let resource: string;
  if (
    typeof request?.method === 'string' &&
    typeof request.path === 'string' &&
    adapter !== null &&
    typeof adapter === 'object'
  ) {
    if (typeof adapter.getQueryParams !== 'function') {
      throw new Error(
        'atum-escrow: cannot bind the 402 to its page: the HTTP adapter has no getQueryParams',
      );
    }
    const query = atumEscrowCanonicalQuery((adapter.getQueryParams as () => unknown).call(adapter));
    // getUrl() is steerable by headers, so it is only used to refuse, never to build the page.
    const url =
      typeof adapter.getUrl === 'function' ? (adapter.getUrl as () => unknown).call(adapter) : '';
    if (query === '' && typeof url === 'string' && /\?[^#]*[^&#]/.test(afterHost(adapter, url))) {
      throw new Error(
        'atum-escrow: cannot bind the 402 to its page: the URL has a query but none was parsed',
      );
    }
    resource = atumEscrowResource(request.method, request.path, query);
  } else {
    resource = context.resourceInfo?.url ?? '';
  }
  if (!isValidAtumResource(resource)) {
    throw new Error(
      `atum-escrow: cannot bind the 402 to its page: the resource must be 1 to ${ATUM_RESOURCE_MAX_LENGTH} UTF-8 bytes`,
    );
  }
  return resource;
}

/**
 * A token the payer may fund with on a source chain.
 *
 * @public
 */
export interface AtumEscrowSourceAsset {
  /** Source token contract the payer funds with, on this network. */
  asset: string;
  /** Ticker of the source token, compared with the destination's to establish they are the same money. */
  symbol: string;
  /** Decimals of the source token: the unit its atomic amounts are counted in. */
  decimals: number;
}

/**
 * What every token on a source chain shares: they lock in the same escrow, under the same
 * signature domain and depositRequestHash versions, all of which belong to the escrow contract.
 *
 * @public
 */
export interface AtumEscrowSourceEscrow {
  /** Source-chain escrow contract; funds lock here, and it is the x402 `payTo` for this option. */
  escrow: string;
  /** This chain's reserver role address. Defaults to the config's {@link AtumEscrowServerConfig.reserver}. */
  reserver?: string;
  /** This chain's releaser role address. Defaults to the config's {@link AtumEscrowServerConfig.releaser}. */
  releaser?: string;
  /**
   * This chain's fulfillment-verifier endpoint. Defaults to the config's
   * {@link AtumEscrowServerConfig.fulfillmentVerifierEndpoint}.
   */
  fulfillmentVerifierEndpoint?: string;
  /**
   * Solana source only: cluster name for the V3 escrow signature domain. Lives on the
   * source (not the merchant top level) because it is a property of the source chain's
   * escrow — a merchant accepting from several chains has a different domain per source.
   */
  svmSignatureClusterId?: string;
  /** Solana source only: escrow signature-domain version. */
  svmSignatureDomainVersion?: number;
  /**
   * The depositRequestHash versions a payer may sign for this source, published as
   * `extra.atum.depositRequestHashVersions`: 1 is keccak256 of the request_id, 2 is the hash of the
   * payment terms. Absent publishes nothing, which payers read as `[1]`. Set it only once every payer
   * you serve and your facilitator run a release that knows the field: an older client or facilitator
   * refuses a requirement carrying it, even `[1]`. List what the payment gateway's `GET /v1/defaults`
   * lists for this source chain, exactly as it lists them.
   * {@link depositRequestHashVersionsFromDefaults} derives it. Unset it before rolling a client or
   * facilitator back.
   */
  depositRequestHashVersions?: number[];
}

/**
 * One source chain the merchant accepts payment from: its escrow, and either one token (`asset`,
 * `symbol`, `decimals`) or a list of them (`assets`), never both. Each 402 offers exactly one token;
 * a route on a source listing several names which with `extra.sourceAsset` (see
 * {@link atumEscrowPrice}).
 *
 * @public
 */
export type AtumEscrowSource = AtumEscrowSourceEscrow &
  (
    | (AtumEscrowSourceAsset & { assets?: undefined })
    | {
        /** The tokens the payer may fund with on this network, each with its own decimals. */
        assets: ReadonlyArray<AtumEscrowSourceAsset>;
        asset?: undefined;
        symbol?: undefined;
        decimals?: undefined;
      }
  );

/**
 * Corridor configuration for {@link AtumEscrowServerScheme}. The merchant's
 * receive-side and the corridor's contract/role addresses are supplied here
 * rather than derived from the route price.
 *
 * @public
 */
export interface AtumEscrowServerConfig {
  /**
   * Where the merchant receives: CAIP-2 chain, token contract and receive address, plus the
   * token's ticker and decimals. Only the chain, token and address reach the 402.
   */
  destination: {
    network: string;
    asset: string;
    address: string;
    symbol: string;
    decimals: number;
  };
  /**
   * Default amount the merchant receives, in atomic units of the destination token: what
   * {@link atumEscrowPrice} prices a route at when the route names no amount of its own. A route
   * priced with its own amount receives that amount instead. Omit it to require every route to
   * name its amount.
   */
  fulfillmentAmount?: string;
  /** Markup added over the fulfillment to derive each source cap, in basis points (e.g. `300` = 3%). */
  markupBps: number;
  /** Destination-chain fulfillment proxy contract. */
  fulfillmentProxy: string;
  /**
   * Atum reserver role address (an escrow-deposit witness; equals the source `quote_selector`). Like
   * the releaser and the verifier endpoint below, it belongs to the source chain: a source whose
   * chain has another value sets its own.
   */
  reserver: string;
  /** Atum releaser role address (an escrow-deposit witness; equals the source `fulfillment_verifier` account). */
  releaser: string;
  /** Source-chain fulfillment-verifier endpoint the client carries into the request. */
  fulfillmentVerifierEndpoint: string;
  /**
   * Recommended quote-deadline budget in seconds, counted from when the payer builds the payment.
   * Bidding closes at the quote deadline, so the payment must reach the network with time left to
   * bid. Before it does, it is signed, sent to you, verified, and settled once your route handler
   * has responded. About 3 seconds covers that for a handler that answers in a few hundred
   * milliseconds; add your handler's typical run time on top. The payer's clock skew also comes
   * out of this budget, and only you can widen it.
   */
  quoteDeadlineSeconds: number;
  /** Recommended fulfillment-deadline budget in seconds, counted from when the payer builds the payment. */
  fulfillmentDeadlineSeconds: number;
  /** Source options the merchant accepts, keyed by CAIP-2 source network. */
  sources: Record<string, AtumEscrowSource>;
  /**
   * Groups of token symbols treated as the same money. Replaces the default, which is the same
   * `DEFAULT_PEG_GROUPS` the payer client uses when its payer sets none; match the groups your
   * payers use, or a corridor this server accepts is one they refuse.
   */
  pegGroups?: ReadonlyArray<ReadonlyArray<string>>;
  /**
   * Wall-clock source, in epoch milliseconds. Defaults to `Date.now`.
   *
   * @deprecated Nothing in a requirement is derived from it, so supplying it has no effect.
   * Every field of `extra.atum` must be reproducible by a later rebuild — the resource server
   * rebuilds the block on the paid request and x402 compares it against the payer's echo — and
   * a clock reading is not. Retained only so a merchant already passing it still compiles;
   * expect it to be removed in a later major version.
   */
  now?: () => number;
}

// EVM 0x-hex, base58 (Solana/Tron) OR a Stellar strkey (`G…` account, `C…` contract) — the scheme is
// any-source to any-destination, so addresses take their chain's form. This is the wire schema's
// chainAddress. The address pattern is the only gate here: the network is checked for its CAIP-2
// shape and nothing more, so an address in the wrong chain's form is caught when the chain's
// adapter and the trust source see it, not at construction.
const CHAIN_ADDRESS = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}|[GC][A-Z2-7]{55})$/;
/** The longest a Stellar deposit's deadline can lie after its issue time (the escrow's own bound). */
const STELLAR_MAX_FULFILLMENT_DEADLINE_SECS = 86_400;
const CAIP2 = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;
const AMOUNT = /^[0-9]+$/;
/**
 * A route's own amount: published verbatim as `extra.atum.fulfillmentAmount`, so canonical, and
 * positive, so a mistyped price cannot make a route free.
 */
const ROUTE_AMOUNT = /^[1-9][0-9]*$/;
const SYMBOL = z.string().min(1);
const DECIMALS = z.number().int().min(0).max(MAX_TOKEN_DECIMALS);
const SOURCE_ASSET = z.object({
  asset: z.string().regex(CHAIN_ADDRESS),
  symbol: SYMBOL,
  decimals: DECIMALS,
});

/**
 * Runtime validation of the corridor config: a misconfigured merchant fails loudly
 * at construction rather than emitting a malformed 402. Config is operator input,
 * not a wire type, so it has no JSON Schema — Zod is the right tool here. Parsing ends by writing
 * every source in the list form, so the rest of the scheme reads one shape. The type checks below
 * hold the schema to {@link AtumEscrowServerConfig} both ways: every value the interface's types
 * admit is one the schema accepts and keeps, and the parsed output is itself a valid config. Value
 * rules (patterns, ranges, the relationship checks) are runtime-only.
 */
const ConfigSchema = z
  .object({
    destination: z.object({
      network: z.string().regex(CAIP2),
      asset: z.string().regex(CHAIN_ADDRESS),
      address: z.string().regex(CHAIN_ADDRESS),
      symbol: SYMBOL,
      decimals: DECIMALS,
    }),
    fulfillmentAmount: z.string().regex(AMOUNT).optional(),
    markupBps: z.number().int().min(0),
    fulfillmentProxy: z.string().regex(CHAIN_ADDRESS),
    reserver: z.string().regex(CHAIN_ADDRESS),
    releaser: z.string().regex(CHAIN_ADDRESS),
    fulfillmentVerifierEndpoint: z.url(),
    quoteDeadlineSeconds: z.number().int().positive(),
    fulfillmentDeadlineSeconds: z.number().int().positive(),
    sources: z.record(
      z.string().regex(CAIP2),
      z.object({
        // One token flat, or several in `assets`; which of the two is a relationship check below.
        asset: z.string().regex(CHAIN_ADDRESS).optional(),
        symbol: SYMBOL.optional(),
        decimals: DECIMALS.optional(),
        assets: z.array(SOURCE_ASSET).readonly().optional(),
        escrow: z.string().regex(CHAIN_ADDRESS),
        reserver: z.string().regex(CHAIN_ADDRESS).optional(),
        releaser: z.string().regex(CHAIN_ADDRESS).optional(),
        fulfillmentVerifierEndpoint: z.url().optional(),
        // Solana sources only: the escrow signature-domain (V3). Absent for EVM/Tron.
        svmSignatureClusterId: z.string().optional(),
        svmSignatureDomainVersion: z.number().int().min(1).max(255).optional(),
        // As extra.atum's schema: at least one version, each a positive integer, none repeated.
        depositRequestHashVersions: z
          .array(z.number().int().min(1))
          .nonempty()
          .refine((versions) => new Set(versions).size === versions.length, {
            error: 'depositRequestHashVersions must not repeat a version',
          })
          .optional(),
      }),
    ),
    pegGroups: z.array(z.array(SYMBOL).readonly()).readonly().optional(),
  })
  // Relationship checks the per-field shapes above cannot express — caught at construction
  // (boot) so a misconfigured merchant fails fast with an actionable error, instead of
  // booting, serving 402s, and having every payment fail downstream.
  .refine((c) => c.quoteDeadlineSeconds < c.fulfillmentDeadlineSeconds, {
    error: 'quoteDeadlineSeconds must be strictly less than fulfillmentDeadlineSeconds',
    path: ['quoteDeadlineSeconds'],
  })
  .superRefine((c, ctx) => {
    // A solana: source must carry its escrow signature-domain (cluster id + version), or it
    // serves 402s every client rejects with "Solana source requires svm_signature_cluster_id…".
    // The fields are optional on the shape (EVM/Tron omit them), so this solana-only
    // requirement is a relationship check, not a per-field one.
    for (const [network, source] of Object.entries(c.sources)) {
      const flat = [source.asset, source.symbol, source.decimals].filter((f) => f !== undefined);
      if (source.assets !== undefined && flat.length > 0) {
        ctx.addIssue({
          code: 'custom',
          message: `source ${network} sets both asset and assets; list every token in assets`,
          path: ['sources', network],
        });
      } else if (source.assets === undefined && flat.length < 3) {
        ctx.addIssue({
          code: 'custom',
          message: `source ${network} needs asset, symbol and decimals, or an assets list`,
          path: ['sources', network],
        });
      } else if (source.assets !== undefined) {
        if (source.assets.length === 0) {
          ctx.addIssue({
            code: 'custom',
            message: `source ${network} lists no assets`,
            path: ['sources', network, 'assets'],
          });
        }
        // A token listed twice would offer one money under two entries that could disagree on
        // its symbol or decimals, and a route's selector could not say which it means.
        source.assets.forEach((token, i) => {
          if (source.assets!.slice(0, i).some((t) => caipEqual(network, t.asset, token.asset))) {
            ctx.addIssue({
              code: 'custom',
              message: `source ${network} lists token ${token.asset} more than once`,
              path: ['sources', network, 'assets', i],
            });
          }
        });
      }
      if (
        network.split(':')[0] === 'solana' &&
        (source.svmSignatureClusterId === undefined ||
          source.svmSignatureDomainVersion === undefined)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `Solana source ${network} requires svmSignatureClusterId and svmSignatureDomainVersion`,
          path: ['sources', network],
        });
      }
      // A Stellar deposit's deadline is the fulfillment deadline, and the escrow accepts only
      // `deadline - issued_at` of at most a day, so no payer can sign one for a longer budget.
      // The bound is the day itself: `issued_at` trails the ledger a little, so a budget just
      // under a day can still be refused by the payer's client when it builds the deposit.
      if (
        network.split(':')[0] === 'stellar' &&
        c.fulfillmentDeadlineSeconds > STELLAR_MAX_FULFILLMENT_DEADLINE_SECS
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `fulfillmentDeadlineSeconds must be at most ${STELLAR_MAX_FULFILLMENT_DEADLINE_SECS} (a day) for Stellar source ${network}: the escrow refuses a deposit whose deadline is further than a day from its issue time`,
          path: ['fulfillmentDeadlineSeconds'],
        });
      }
    }
  })
  .transform((c) => ({
    ...c,
    sources: Object.fromEntries(
      Object.entries(c.sources).map(([network, { asset, symbol, decimals, assets, ...escrow }]) => [
        network,
        {
          ...escrow,
          // The relationship check above admits the flat form only with all three fields present.
          assets: assets?.map((token) => ({ ...token })) ?? [
            { asset: asset!, symbol: symbol!, decimals: decimals! },
          ],
        },
      ]),
    ),
  }));

type ParsedConfig = z.output<typeof ConfigSchema>;
type ParsedSource = ParsedConfig['sources'][string];
/**
 * Fails to compile when the parsed config is not itself a valid {@link AtumEscrowServerConfig}:
 * for instance a required field the interface declares, at any depth, that the schema does not
 * produce.
 */
type OutputFitsInterface = ParsedConfig extends AtumEscrowServerConfig ? true : never;
const outputFitsInterface: OutputFitsInterface = true;
void outputFitsInterface;
/**
 * Fails to compile when a field both declare has an interface type the schema's input refuses.
 * Structural, so it cannot see a field only the interface declares; the next check does that.
 */
type ConfigAcceptsInterface =
  AtumEscrowServerConfig extends z.input<typeof ConfigSchema> ? true : never;
const configAcceptsInterface: ConfigAcceptsInterface = true;
void configAcceptsInterface;
/**
 * Fails to compile when the interface declares a top-level field the schema does not read, which
 * parsing would strip. `now` is a function, not wire data, and is captured beside the schema.
 */
type FieldsTheSchemaDrops = Exclude<
  keyof AtumEscrowServerConfig,
  keyof z.input<typeof ConfigSchema> | 'now'
>;
const noFieldDropped: [FieldsTheSchemaDrops] extends [never] ? true : never = true;
void noFieldDropped;

/**
 * Why the server refused its config or a route. `INVALID_CONFIG` is a malformed config field (the
 * message names its path), a malformed {@link atumEscrowPrice} option, or a requirement this scheme
 * did not price; `ASSETS_NOT_COMPARABLE` is a source token that is not the same money as the
 * destination; `CAP_BELOW_PRICE` is a source token whose cap, rounded down to a whole atomic unit,
 * is worth less than the fulfillment (the configured default, or a route's own amount), so every
 * fill would lose money and no settler would take it; `PRICE_CONFLICT`
 * is a route price that is not an atomic amount of the destination token, or one that names no
 * source token on a source offering several; `SOURCE_NOT_CONFIGURED` is a route on a network, or
 * naming a source token, the config does not offer.
 *
 * @public
 */
export type AtumEscrowConfigErrorCode =
  | 'INVALID_CONFIG'
  | 'ASSETS_NOT_COMPARABLE'
  | 'CAP_BELOW_PRICE'
  | 'PRICE_CONFLICT'
  | 'SOURCE_NOT_CONFIGURED';

/**
 * Thrown by {@link AtumEscrowServerScheme} and {@link atumEscrowPrice} for a config or route that
 * cannot serve payers. `INVALID_CONFIG`, `ASSETS_NOT_COMPARABLE` and `CAP_BELOW_PRICE` are thrown at
 * construction, so the merchant fails at boot, and `atumEscrowPrice` throws `INVALID_CONFIG` where
 * the route table is built. `PRICE_CONFLICT` and `SOURCE_NOT_CONFIGURED` are thrown when a route is
 * priced, and so are `CAP_BELOW_PRICE` for a route's own amount and `INVALID_CONFIG` for a
 * requirement this scheme did not price: x402 never prices a route at boot, so such a route fails
 * on its first request (an HTTP adapter answers it with an error status) while the rest of the
 * server keeps serving.
 *
 * @public
 */
export class AtumEscrowConfigError extends Error {
  readonly code: AtumEscrowConfigErrorCode;
  /** The network at fault: the source for `ASSETS_NOT_COMPARABLE` and `CAP_BELOW_PRICE`, the
   * priced network for `PRICE_CONFLICT` and `SOURCE_NOT_CONFIGURED`, the requirement's network for
   * an `INVALID_CONFIG` from `enhancePaymentRequirements`, and the chain for one from
   * {@link depositRequestHashVersionsFromDefaults}. Absent for a malformed config or
   * {@link atumEscrowPrice} option. */
  readonly network?: string;

  constructor(init: { code: AtumEscrowConfigErrorCode; message: string; network?: string }) {
    super(init.message);
    this.name = 'AtumEscrowConfigError';
    this.code = init.code;
    this.network = init.network;
  }
}

/**
 * The {@link AtumEscrowSource.depositRequestHashVersions} for a source, from its chain's entry in
 * the payment gateway's `GET /v1/defaults` (what `PaymentGatewayClient.fetchChainDefaults` returns):
 * the versions the gateway lists, exactly as it lists them, or `undefined`, which publishes nothing,
 * while it lists only version 1.
 *
 * @example
 * ```ts
 * const defaults = await gateway.fetchChainDefaults(network);
 * const source = { ...base, depositRequestHashVersions: depositRequestHashVersionsFromDefaults(network, defaults) };
 * ```
 *
 * @throws {AtumEscrowConfigError} `INVALID_CONFIG` when the gateway lists no version this build
 *   signs for the chain, so every payment would be refused, or a list that is not one.
 * @public
 */
export function depositRequestHashVersionsFromDefaults(
  network: string,
  defaults: {
    depositRequestHashVersion?: number | null;
    depositRequestHashVersions?: readonly number[] | null;
  },
): number[] | undefined {
  try {
    return publishedDepositRequestHashVersions(defaults);
  } catch (err) {
    throw new AtumEscrowConfigError({
      code: 'INVALID_CONFIG',
      message: `the payment gateway's depositRequestHash versions for ${network} cannot be published: ${(err as Error).message}`,
      network,
    });
  }
}

/**
 * The route price for a corridor: exactly what the merchant receives, as the destination token
 * and its atomic amount — the config's default `fulfillmentAmount`, or the route's own.
 *
 * @example
 * ```ts
 * const routes = {
 *   "GET /article": { accepts: { scheme: "atum-escrow", network, payTo, price: atumEscrowPrice(config) } },
 *   "GET /report": { accepts: { scheme: "atum-escrow", network, payTo, price: atumEscrowPrice(config, { fulfillmentAmount: "25000000" }) } },
 * };
 * ```
 *
 * @param config - the scheme's config; only the destination token and the default amount are read
 * @param options.fulfillmentAmount - this route's receive amount, in atomic units of the
 *   destination token, in place of the config's default
 * @param options.sourceAsset - the source token this route is paid in, when the route should
 *   name it
 * @throws {@link AtumEscrowConfigError} `INVALID_CONFIG` when neither the config nor the options
 *   name an amount, or an option is malformed: so a route table built at boot fails there rather
 *   than on the route's first request
 * @public
 */
export function atumEscrowPrice(
  config: { destination: { asset: string }; fulfillmentAmount?: string },
  options?: { fulfillmentAmount?: string; sourceAsset?: string },
): AssetAmount {
  const routeAmount: unknown = options?.fulfillmentAmount;
  if (
    routeAmount !== undefined &&
    (typeof routeAmount !== 'string' || !ROUTE_AMOUNT.test(routeAmount))
  ) {
    throw new AtumEscrowConfigError({
      code: 'INVALID_CONFIG',
      message: `atum-escrow: fulfillmentAmount must be a positive integer in the destination token's atomic units, with no leading zeros; got ${describePrice(routeAmount)}`,
    });
  }
  const sourceAsset: unknown = options?.sourceAsset;
  if (sourceAsset !== undefined && (typeof sourceAsset !== 'string' || sourceAsset === '')) {
    throw new AtumEscrowConfigError({
      code: 'INVALID_CONFIG',
      message: `atum-escrow: sourceAsset must name a source token; got ${describePrice(sourceAsset)}`,
    });
  }
  const amount = options?.fulfillmentAmount ?? config.fulfillmentAmount;
  if (amount === undefined) {
    throw new AtumEscrowConfigError({
      code: 'INVALID_CONFIG',
      message:
        'atum-escrow: the route names no fulfillmentAmount and the config has no default to price it at',
    });
  }
  const price: AssetAmount = { asset: config.destination.asset, amount };
  if (options?.sourceAsset !== undefined) price.extra = { sourceAsset: options.sourceAsset };
  return price;
}

/**
 * Where {@link AtumEscrowServerScheme.parsePrice} leaves the route's fulfillment and source token
 * for {@link AtumEscrowServerScheme.enhancePaymentRequirements}. x402 hands the second hook only
 * what it merged into the requirement's `extra`, and merges the route's own `extra` over it; a
 * symbol key is one no route config can name, and one JSON never carries.
 */
const PRICED_FULFILLMENT = Symbol('atum-escrow priced fulfillment');

/** What a route was priced at: the merchant's fulfillment, and the source token the payer funds. */
interface PricedRoute {
  fulfillmentAmount: string;
  sourceAsset: string;
}

function isPricedRoute(value: unknown): value is PricedRoute {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as PricedRoute).fulfillmentAmount === 'string' &&
    typeof (value as PricedRoute).sourceAsset === 'string'
  );
}

/**
 * A route price as text for an error message. A price that cannot be serialized (a bigint, a
 * cycle) still has to produce the PRICE_CONFLICT error rather than a bare TypeError.
 */
function describePrice(price: unknown): string {
  try {
    return (
      JSON.stringify(price, (_key, value: unknown) =>
        typeof value === 'bigint' ? `${value}n` : value,
      ) ?? String(price)
    );
  } catch {
    return String(price);
  }
}

/** The parts of the config the cap arithmetic reads. */
type CapTerms = Pick<ParsedConfig, 'markupBps'> & {
  destination: Pick<ParsedConfig['destination'], 'decimals' | 'symbol'>;
};

/** The source cap for a fulfillment paid in one source token, in that token's atomic units. */
function capFor(config: CapTerms, fulfillmentAmount: string, token: AtumEscrowSourceAsset): bigint {
  return maxSourceAmount({
    fulfillmentAmount,
    markupBps: config.markupBps,
    sourceDecimals: token.decimals,
    destinationDecimals: config.destination.decimals,
  });
}

/**
 * The cap for a fulfillment, refused when rounding it down to a whole source unit leaves it worth
 * less than the fulfillment: with fewer source than destination decimals it can land below the
 * price itself, and a cap no settler can fill fails every payment.
 */
function coveringCap(
  config: CapTerms,
  fulfillmentAmount: string,
  token: AtumEscrowSourceAsset,
  network: string,
): bigint {
  const cap = capFor(config, fulfillmentAmount, token);
  const { destination } = config;
  if (
    cap * 10n ** BigInt(destination.decimals) <
    BigInt(fulfillmentAmount) * 10n ** BigInt(token.decimals)
  ) {
    throw new AtumEscrowConfigError({
      code: 'CAP_BELOW_PRICE',
      network,
      message: `atum-escrow: the cap for source ${network} rounds to ${cap} atomic units of ${token.symbol} (${token.asset}), worth less than the fulfillment of ${fulfillmentAmount} atomic units of ${destination.symbol}`,
    });
  }
  return cap;
}

/**
 * The resource-server (merchant) side of the `atum-escrow` x402 scheme.
 *
 * Register one instance per corridor into an `x402ResourceServer`; it produces the
 * scheme-specific parts of the `402`: the source-side spend cap (the route's receive
 * amount plus a markup, in the selected source token's units), `payTo` pointing at
 * the source escrow, and the `extra.atum` block the client reads to build the
 * payment locally.
 *
 * @example
 * ```ts
 * import { x402ResourceServer } from "@x402/core/server";
 * import { AtumEscrowServerScheme } from "@atumlabs/x402-atum-escrow/server";
 *
 * const scheme = new AtumEscrowServerScheme({
 *   destination: {
 *     network: "eip155:42161",
 *     asset: "0x…USDC",
 *     address: "0x…merchant",
 *     symbol: "USDC",
 *     decimals: 6,
 *   },
 *   fulfillmentAmount: "10000000",
 *   markupBps: 300,
 *   fulfillmentProxy: "0x…proxy",
 *   reserver: "0x…reserver",
 *   releaser: "0x…releaser",
 *   fulfillmentVerifierEndpoint: "https://…verifier",
 *   quoteDeadlineSeconds: 3,
 *   fulfillmentDeadlineSeconds: 300,
 *   sources: {
 *     "eip155:8453": { asset: "0x…baseUSDC", escrow: "0x…escrow", symbol: "USDC", decimals: 6 },
 *   },
 * });
 *
 * const server = new x402ResourceServer(facilitatorClient);
 * server.register("eip155:8453", scheme);
 * ```
 *
 * @public
 */
export class AtumEscrowServerScheme implements SchemeNetworkServer {
  readonly scheme = ATUM_ESCROW_SCHEME;
  /** The payment flow entry a route uses; `atum-escrow` has a single way to transfer the asset. */
  readonly defaultAssetTransferMethod = 'default';
  /** Verify the payment, run the route handler, then settle once. No other x402 flow is offered. */
  readonly paymentFlows = {
    default: { supported: ['authorization'], default: 'authorization' },
  } as const;

  private readonly config: ParsedConfig;
  private readonly now: () => number;

  /**
   * @param config - the corridor this scheme instance serves (receive-side,
   *   markup, contract/role addresses, and the accepted source options)
   * @throws {@link AtumEscrowConfigError} `INVALID_CONFIG` if the config is malformed (invalid
   *   address, non-positive deadline, missing token decimals, …), `ASSETS_NOT_COMPARABLE` if a
   *   source token is not the same money as the destination token, or `CAP_BELOW_PRICE` if a
   *   source token's cap would be worth less than the configured default `fulfillmentAmount`
   */
  constructor(config: AtumEscrowServerConfig) {
    const result = ConfigSchema.safeParse(config);
    if (!result.success) {
      throw new AtumEscrowConfigError({
        code: 'INVALID_CONFIG',
        message: `invalid atum-escrow server config: ${formatZodError(result.error)}`,
      });
    }
    const pegGroups = result.data.pegGroups ?? DEFAULT_PEG_GROUPS;
    const destination = result.data.destination;
    const sources = Object.entries(result.data.sources);
    for (const [network, { assets }] of sources) {
      for (const token of assets) {
        if (!comparable(token.symbol, destination.symbol, pegGroups)) {
          throw new AtumEscrowConfigError({
            code: 'ASSETS_NOT_COMPARABLE',
            network,
            message: `atum-escrow: source ${token.symbol} (${token.asset}) on ${network} is not the same money as destination ${destination.symbol} on ${destination.network}, so payers would refuse to price it`,
          });
        }
      }
    }
    // A default fulfillment is checked at boot; a route's own amount is checked when it is priced.
    const fulfillmentAmount = result.data.fulfillmentAmount;
    if (fulfillmentAmount !== undefined) {
      for (const [network, { assets }] of sources) {
        for (const token of assets) coveringCap(result.data, fulfillmentAmount, token, network);
      }
    }
    this.config = result.data;
    // `now` is a function, not wire data, so it is captured here rather than through
    // ConfigSchema (which would strip it).
    this.now = config.now ?? (() => Date.now());
  }

  /** Resolve the configured source option for a network, or throw if none is offered. */
  private sourceFor(network: string): {
    source: ParsedSource;
    tokens: readonly AtumEscrowSourceAsset[];
  } {
    // An own-key check: a plain object answers inherited names such as `constructor` too.
    const source = Object.hasOwn(this.config.sources, network)
      ? this.config.sources[network]
      : undefined;
    if (source === undefined) {
      throw new AtumEscrowConfigError({
        code: 'SOURCE_NOT_CONFIGURED',
        network,
        message: `atum-escrow: no source option configured for network ${network}`,
      });
    }
    return { source, tokens: source.assets };
  }

  /**
   * The source token a route is paid in: the one it names, or the only one its source offers. A
   * source offering several is never defaulted, since the order of a config list would then
   * decide what payers are charged in.
   */
  private tokenFor(
    network: string,
    tokens: readonly AtumEscrowSourceAsset[],
    sourceAsset: string | undefined,
  ): AtumEscrowSourceAsset {
    if (sourceAsset !== undefined) {
      const named = tokens.find((token) => caipEqual(network, token.asset, sourceAsset));
      if (named === undefined) {
        throw new AtumEscrowConfigError({
          code: 'SOURCE_NOT_CONFIGURED',
          network,
          message: `atum-escrow: source token ${sourceAsset} is not configured for network ${network}`,
        });
      }
      return named;
    }
    if (tokens.length === 1) return tokens[0]!;
    throw new AtumEscrowConfigError({
      code: 'PRICE_CONFLICT',
      network,
      message: `atum-escrow: the source for ${network} offers ${tokens.length} tokens (${tokens.map((t) => t.asset).join(', ')}); the route price must name one as extra.sourceAsset, as atumEscrowPrice(config, { sourceAsset }) does`,
    });
  }

  /**
   * Convert the route's receive amount into the source-side spend cap.
   *
   * @remarks
   * The route price is what the merchant receives: an atomic amount of the destination token,
   * which {@link atumEscrowPrice} builds. A dollar price is refused: converting it would assume
   * the destination token's value. So is a price in any other token, a non-canonical amount, and
   * any field this scheme does not read, rather than silently ignoring it. The price may name the
   * source token it is paid in as `extra.sourceAsset`.
   *
   * The source cap is the fulfillment plus markup, converted from destination to source atomic
   * units and rounded down — the same arithmetic the payer's client bounds the cap with, so a
   * markup within the payer's allowance passes whenever the decimals declared here match the
   * ones the payer's trust source reports.
   *
   * @param price - the route price, as {@link atumEscrowPrice} builds it
   * @param network - the CAIP-2 source network the cap is quoted for
   * @returns the source asset and the atomic spend-cap amount
   * @throws {@link AtumEscrowConfigError} `SOURCE_NOT_CONFIGURED` if no source option is
   *   configured for `network` or the price names a source token it does not offer,
   *   `PRICE_CONFLICT` if `price` is not an atomic amount of the destination token or names no
   *   source token on a source offering several, or `CAP_BELOW_PRICE` if the rounded cap is worth
   *   less than the route's fulfillment
   */
  async parsePrice(price: Price, network: Network): Promise<AssetAmount> {
    const { tokens } = this.sourceFor(network);
    const route = this.routePrice(price);
    if (route === undefined) {
      const { destination } = this.config;
      throw new AtumEscrowConfigError({
        code: 'PRICE_CONFLICT',
        network,
        message: `atum-escrow: the route price for ${network} must be an atomic amount of ${destination.asset} on ${destination.network}, as atumEscrowPrice builds it; got ${describePrice(price)}`,
      });
    }
    const token = this.tokenFor(network, tokens, route.sourceAsset);
    const cap = coveringCap(this.config, route.fulfillmentAmount, token, network);
    const parsed: AssetAmount = { asset: token.asset, amount: cap.toString() };
    // Not enumerable, so the result compares and serializes as the bare asset and amount; x402
    // reads `parsed.extra` by name and spreads it, which copies the symbol key inside.
    Object.defineProperty(parsed, 'extra', {
      value: {
        [PRICED_FULFILLMENT]: {
          fulfillmentAmount: route.fulfillmentAmount,
          sourceAsset: token.asset,
        } satisfies PricedRoute,
      },
      enumerable: false,
    });
    return parsed;
  }

  /**
   * The fulfillment and source token a route price names, or `undefined` when it is not a price
   * this scheme can honour. Core reads only a price's `asset` and `amount`, so any other field
   * would be dropped silently, and is refused instead; the scheme itself reads `extra.sourceAsset`.
   * The amount is published verbatim, so it must be canonical — except the configured default,
   * which {@link atumEscrowPrice} restates exactly as the merchant wrote it.
   */
  private routePrice(
    price: Price,
  ): { fulfillmentAmount: string; sourceAsset?: string } | undefined {
    if (typeof price !== 'object' || price === null) return undefined;
    if (
      !Object.keys(price).every((key) => key === 'asset' || key === 'amount' || key === 'extra')
    ) {
      return undefined;
    }
    const { destination, fulfillmentAmount } = this.config;
    if (
      typeof price.asset !== 'string' ||
      !caipEqual(destination.network, price.asset, destination.asset)
    ) {
      return undefined;
    }
    const amount: unknown = price.amount;
    if (
      typeof amount !== 'string' ||
      !(ROUTE_AMOUNT.test(amount) || amount === fulfillmentAmount)
    ) {
      return undefined;
    }
    const extra: unknown = price.extra;
    if (extra === undefined) return { fulfillmentAmount: amount };
    if (typeof extra !== 'object' || extra === null) return undefined;
    const keys = Object.keys(extra);
    const sourceAsset: unknown = (extra as { sourceAsset?: unknown }).sourceAsset;
    if (
      keys.length !== 1 ||
      keys[0] !== 'sourceAsset' ||
      typeof sourceAsset !== 'string' ||
      sourceAsset === ''
    ) {
      return undefined;
    }
    return { fulfillmentAmount: amount, sourceAsset };
  }

  /**
   * The decimals of a configured token, so `@x402/core` reads this scheme's amounts (a settlement
   * override, the paywall's display amount) in the token's own units instead of assuming 6.
   *
   * @param asset - a configured source or destination token address
   * @param network - the CAIP-2 network that token is configured on
   * @returns the decimals declared for that token
   * @throws if no configured token matches, rather than guessing a unit
   */
  getAssetDecimals(asset: string, network: string): number {
    const token = Object.hasOwn(this.config.sources, network)
      ? this.config.sources[network]?.assets.find((t) => caipEqual(network, t.asset, asset))
      : undefined;
    if (token !== undefined) return token.decimals;
    // Core asks only about a requirement this scheme priced, whose asset is always a configured
    // source; the destination is answered for callers that use this method directly.
    const destination = this.config.destination;
    if (destination.network === network && caipEqual(network, destination.asset, asset)) {
      return destination.decimals;
    }
    throw new Error(`atum-escrow: no configured token ${asset} on network ${network}`);
  }

  /**
   * Point `payTo` at the source escrow and attach the `extra.atum` block.
   *
   * @remarks
   * The base requirement already carries `network`, `asset`, and `amount` (from
   * {@link AtumEscrowServerScheme.parsePrice}); this sets `payTo` to the escrow — funds
   * lock in escrow, not with the merchant — and adds the corridor data the payer needs to
   * build and sign the payment locally, with no gateway round-trip.
   *
   * The fulfillment is the one {@link AtumEscrowServerScheme.parsePrice} priced the route at, so
   * the requirement must be built from that call as `x402ResourceServer` builds it; its `amount`
   * must be that fulfillment's cap, so the published fulfillment and cap cannot disagree. Everything else
   * in the block is configuration, so a rebuild of the same route reproduces it exactly. The
   * inbound `extra` is spread rather than replaced, so a route-level `extra` supplied by the
   * merchant survives into the 402.
   *
   * @param paymentRequirements - the base requirement to enhance
   * @returns the requirement with `payTo` set and `extra.atum` attached
   * @throws {@link AtumEscrowConfigError} `SOURCE_NOT_CONFIGURED` if no source option is
   *   configured for the requirement's network, or `INVALID_CONFIG` if it was not priced by
   *   this scheme's `parsePrice`, or its asset and amount are not that price's source token and cap
   */
  async enhancePaymentRequirements(
    paymentRequirements: PaymentRequirements,
  ): Promise<PaymentRequirements> {
    const network = paymentRequirements.network;
    const { source, tokens } = this.sourceFor(network);
    if (hasAtumResource(paymentRequirements)) {
      throw new AtumEscrowConfigError({
        code: 'INVALID_CONFIG',
        network,
        message: `atum-escrow: a route may not set extra.${ATUM_RESOURCE_EXTRA_KEY}; the scheme binds each 402 to the requested page`,
      });
    }

    const { [PRICED_FULFILLMENT]: priced, ...routeExtra } = (paymentRequirements.extra ??
      {}) as Record<string | symbol, unknown>;
    // No default stands in for a missing price: with fewer source than destination decimals two
    // fulfillments can share a cap, so the cap check below could not tell a substituted
    // fulfillment from the route's own.
    if (!isPricedRoute(priced)) {
      throw new AtumEscrowConfigError({
        code: 'INVALID_CONFIG',
        network,
        message: `atum-escrow: this ${network} requirement was not priced by this scheme's parsePrice, or its extra was copied without the price parsePrice attached; build requirements through x402ResourceServer, which carries it`,
      });
    }
    const { fulfillmentAmount } = priced;
    // The token is the one the route's price selected, not merely one the source lists: two
    // listed tokens of equal decimals share a cap, so the cap check alone would let one stand in
    // for the other.
    const token = tokens.find((t) => caipEqual(network, t.asset, priced.sourceAsset));
    if (token === undefined || !caipEqual(network, token.asset, paymentRequirements.asset)) {
      throw new AtumEscrowConfigError({
        code: 'INVALID_CONFIG',
        network,
        message: `atum-escrow: the requirement asks for ${paymentRequirements.asset} on ${network}, but its route was priced in ${priced.sourceAsset}`,
      });
    }
    const cap = capFor(this.config, fulfillmentAmount, token).toString();
    if (paymentRequirements.amount !== cap) {
      throw new AtumEscrowConfigError({
        code: 'INVALID_CONFIG',
        network,
        message: `atum-escrow: the requirement asks ${paymentRequirements.amount} of ${paymentRequirements.asset} on ${network}, but a fulfillment of ${fulfillmentAmount} is capped at ${cap} of ${token.asset}`,
      });
    }

    const atum: AtumEscrowExtra = {
      destination: {
        network: this.config.destination.network,
        asset: this.config.destination.asset,
        address: this.config.destination.address,
      },
      fulfillmentAmount,
      escrow: source.escrow,
      fulfillmentProxy: this.config.fulfillmentProxy,
      reserver: source.reserver ?? this.config.reserver,
      releaser: source.releaser ?? this.config.releaser,
      fulfillmentVerifierEndpoint:
        source.fulfillmentVerifierEndpoint ?? this.config.fulfillmentVerifierEndpoint,
      quoteDeadlineSeconds: this.config.quoteDeadlineSeconds,
      fulfillmentDeadlineSeconds: this.config.fulfillmentDeadlineSeconds,
    };

    // A Solana source carries its escrow signature-domain, which the payer needs to compose the
    // V3 deposit signature. Both values are properties of the deployed escrow, so a rebuild
    // reproduces them byte-for-byte. EVM/Tron sources emit neither.
    //
    // The deposit's issue time is deliberately NOT here. It anchors the escrow's replay window
    // against the Solana cluster clock, which the merchant does not read and cannot speak for,
    // and every field of this block has to be reproducible: the payer echoes the requirement it
    // was quoted, the resource server rebuilds the block on the paid request, and x402 requires
    // the two to agree. A clock reading cannot satisfy that. The payer stamps it at signing time.
    if (
      source.svmSignatureClusterId !== undefined &&
      source.svmSignatureDomainVersion !== undefined
    ) {
      atum.svmSignatureClusterId = source.svmSignatureClusterId;
      atum.svmSignatureDomainVersion = source.svmSignatureDomainVersion;
    }
    // Published only when configured, so a merchant whose facilitator predates the field keeps
    // serving requirements it accepts. Configuration, so a rebuild reproduces it.
    if (source.depositRequestHashVersions !== undefined) {
      atum.depositRequestHashVersions = [...source.depositRequestHashVersions] as [
        number,
        ...number[],
      ];
    }

    return {
      ...paymentRequirements,
      payTo: source.escrow,
      extra: { ...routeExtra, atum },
    };
  }

  /**
   * Advertise that this resource needs a purchase identifier.
   *
   * @remarks
   * The identifier travels in the standard `payment-identifier` extension, which lives on the
   * `402` response as a whole rather than on an individual accept — so it is declared here,
   * the only scheme hook x402 gives access to the response being assembled.
   *
   * Declaring the extension is what tells a payer — including one that knows nothing about
   * this scheme — that a payment without an identifier will be refused, and what shape the
   * identifier has to take. `required` is always `true`: the scheme derives the payment's
   * `request_id` from the identifier, and without one a re-attempt of a purchase cannot be
   * recognised as the same purchase, so there is no safe payment to accept.
   *
   * A resource server that already tracks the purchase may name it itself, so an `id` it declared
   * is preserved — the framework treats a declared value as authoritative, a payer may add to it
   * but not overwrite it, and discarding it here would break that. `required` is merged
   * field-by-field rather than left alone with the rest of the declaration, because it is not the
   * resource server's to choose: a declaration of `required: false` would publish a `402`
   * advertising an optional identifier while the client and the facilitator still refuse a payment
   * without one, so the `402` would simply be untrue.
   *
   * The hook also binds each atum-escrow accept to the page being paid for, by adding
   * `extra.atumResource` (see {@link atumEscrowResource}): the payer and the facilitator both fold it
   * into `request_id`, so a payment for one page cannot be replayed against another. Over HTTP it is
   * the routed path and the canonical parsed query of the live request, never the route's
   * configured `resource`; an adapter without `getQueryParams` is refused. Elsewhere it is
   * `resourceInfo.url`. x402 enforces an additive-only mutation policy on `extra` after this hook
   * (`assertAcceptsAdditiveExtraAfterSchemeEnrich`), so `extra.atum` is left exactly as
   * {@link AtumEscrowServerScheme.enhancePaymentRequirements} built it and only the new key is added.
   *
   * @param context - the 402 being assembled
   * @returns the accepts list, with `extra.atumResource` added to the accept this call is for
   * @throws if no resource can be determined for the page
   */
  async enrichPaymentRequiredResponse(
    context: SchemePaymentRequiredContext,
  ): Promise<PaymentRequirements[]> {
    const declarations = (context.paymentRequiredResponse.extensions ??= {});
    const declared = declarations[PAYMENT_IDENTIFIER] as PaymentIdentifierExtension | undefined;
    const ours = declarePaymentIdentifier(true);
    declarations[PAYMENT_IDENTIFIER] = declared
      ? { ...declared, info: { ...declared.info, required: true } }
      : ours;

    // Core calls this once per accept in order, so the first atum-escrow accept still lacking the
    // key is this call's.
    const target = context.requirements.findIndex(
      (r) => r.scheme === ATUM_ESCROW_SCHEME && !hasAtumResource(r),
    );
    if (target === -1) return context.requirements;
    const resource = resourceOf(context);
    return context.requirements.map((r, i) =>
      i === target ? { ...r, extra: { ...r.extra, [ATUM_RESOURCE_EXTRA_KEY]: resource } } : r,
    );
  }
}

export { registerAtumEscrowScheme, type AtumEscrowServerRegistrar } from './register';

// The same object the payer client exports, so a merchant extending the default groups starts
// from exactly what its payers enforce.
export { DEFAULT_PEG_GROUPS } from '../peg';
