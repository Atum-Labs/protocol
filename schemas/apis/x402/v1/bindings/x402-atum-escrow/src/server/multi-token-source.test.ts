/**
 * A source network that accepts several tokens.
 *
 * A source may list more than one token under `assets`, sharing one escrow and the rest of the
 * source's settings. Each route then names which listed token it is paid in, through the price's
 * `extra.sourceAsset`, and is priced in that token's own decimals. Because the token decides both
 * the cap and what the payer signs, nothing about it is guessed: a route that names no token on a
 * multi-token source is refused rather than defaulted to the first, and every listed token must be
 * the same money as the destination and able to cover the default fulfillment before the scheme
 * constructs at all.
 *
 * A one-token list is the flat form spelled differently, so it must behave exactly like it.
 */
import { describe, it, expect } from 'vitest';
import { ethers } from 'ethers';
import { x402Client } from '@x402/core/client';
import { x402Facilitator } from '@x402/core/facilitator';
import { x402ResourceServer, type FacilitatorClient } from '@x402/core/server';
import type { Network, PaymentPayload, PaymentRequirements, Price } from '@x402/core/types';
import {
  AtumEscrowServerScheme,
  atumEscrowPrice,
  type AtumEscrowServerConfig,
  type AtumEscrowSource,
  type AtumEscrowSourceAsset,
} from './index';
import {
  allowAnyAsset,
  expectConfigError,
  httpRequest,
  pricedBase,
  pricedRequirement,
  rejectionOf,
  thrownBy,
} from './test-support';
import { AtumEscrowClientScheme, type TrustResolver, type TrustedRoles } from '../client';
import { AtumEscrowFacilitatorScheme, type PaymentSubmitter } from '../facilitator';
import { PAYMENT_IDENTIFIER } from '../payment-identifier';
import { maxSourceAmount } from '../source-cap';

const SOURCE_NETWORK: Network = 'eip155:8453';
const ESCROW = '0x938deF3968f2227dD44Dbd270C491F6CAC1F2e33';
const DEST_NETWORK = 'eip155:42161';
const DEST_ASSET = '0x52e52f345139e57b87d288c9ea794bb3fbe591c3';

/** The first listed token: a 6-decimal USDC. */
const TOKEN_1: AtumEscrowSourceAsset = {
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  symbol: 'USDC',
  decimals: 6,
};
/** A second token of the same money and the same decimals; USDC and USDT share a peg group. */
const TOKEN_2_6: AtumEscrowSourceAsset = {
  asset: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2',
  symbol: 'USDT',
  decimals: 6,
};
/** A second token of the same money in 18 decimals, so its cap differs from token 1's by 10^12. */
const TOKEN_2_18: AtumEscrowSourceAsset = {
  asset: '0x55d398326f99059fF775485246999027B3197955',
  symbol: 'USDT',
  decimals: 18,
};
/** A real token address no fixture here lists. */
const UNLISTED_TOKEN = '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85';
/** A token that is not the same money as the destination's USDC. */
const NOT_SAME_MONEY: AtumEscrowSourceAsset = {
  asset: '0x4200000000000000000000000000000000000006',
  symbol: 'WETH',
  decimals: 18,
};

const X = '5000000';

const BASE_CONFIG = {
  destination: {
    network: DEST_NETWORK,
    asset: DEST_ASSET,
    address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    symbol: 'USDC',
    decimals: 6,
  },
  fulfillmentAmount: '10000000',
  markupBps: 300,
  fulfillmentProxy: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
  reserver: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  releaser: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  fulfillmentVerifierEndpoint: 'https://verifier.example',
  quoteDeadlineSeconds: 20,
  fulfillmentDeadlineSeconds: 300,
};

/** A config whose single source on `SOURCE_NETWORK` is `source`, verbatim. */
function withSource(
  source: AtumEscrowSource,
  overrides: Partial<AtumEscrowServerConfig> = {},
): AtumEscrowServerConfig {
  return {
    ...BASE_CONFIG,
    ...overrides,
    sources: { [SOURCE_NETWORK]: source },
  };
}

/** A list-form source over `tokens`, sharing the one escrow. */
function listed(tokens: ReadonlyArray<AtumEscrowSourceAsset>): AtumEscrowSource {
  return { assets: tokens.map((t) => ({ ...t })), escrow: ESCROW };
}

const config6 = withSource(listed([TOKEN_1, TOKEN_2_6]));
const config18 = withSource(listed([TOKEN_1, TOKEN_2_18]));

/** `serverConfig` with no default price, so every route must name its own fulfillment. */
function withoutFulfillment(serverConfig: AtumEscrowServerConfig): AtumEscrowServerConfig {
  const { fulfillmentAmount: _omitted, ...rest } = serverConfig;
  return rest;
}

/** The source cap for fulfillment `x` paid in `token`, by the published arithmetic. */
function capOf(x: string, token: AtumEscrowSourceAsset, markupBps = BASE_CONFIG.markupBps): string {
  return maxSourceAmount({
    fulfillmentAmount: x,
    markupBps,
    sourceDecimals: token.decimals,
    destinationDecimals: BASE_CONFIG.destination.decimals,
  }).toString();
}

const EVM_ROLES: Omit<TrustedRoles, 'tokens'> = {
  escrowContract: ESCROW,
  quoteSelector: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  fulfillmentVerifierAccount: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  fulfillmentProxy: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
};
/** The payer and facilitator trust every token the fixtures list on the source chain. */
const TRUSTED_ROLES: Record<string, TrustedRoles> = {
  [SOURCE_NETWORK]: {
    ...EVM_ROLES,
    tokens: [TOKEN_1, TOKEN_2_6, TOKEN_2_18].map((t) => ({
      symbol: t.symbol,
      address: t.asset,
      decimals: t.decimals,
    })),
  },
  [DEST_NETWORK]: {
    ...EVM_ROLES,
    tokens: [{ symbol: 'USDC', address: DEST_ASSET, decimals: 6 }],
  },
};
const trust: TrustResolver = async (network) => {
  const roles = TRUSTED_ROLES[network];
  if (roles === undefined) throw new Error(`no trusted roles declared for ${network}`);
  return roles;
};

// Well-known anvil account #0 — a throwaway dev key, safe to commit.
const wallet = new ethers.Wallet(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);

const RESOURCE_URL = 'https://api.example.com/report';
const RESOURCE = { url: RESOURCE_URL, method: 'GET' } as never;
const HTTP_GET = httpRequest(RESOURCE_URL);
const PURCHASE_ID = 'pay_order_test_0001';
const SIGNED_AT = Date.parse('2026-07-08T12:00:00Z');
const VERIFIED_AT = Date.parse('2026-07-08T12:00:10Z');

const okSubmitter: PaymentSubmitter = {
  submit: async () => ({
    payment_id: 'pay_abc',
    status: 'completed',
    transactions: {
      deposit: { transaction_hash: '0x' + 'cd'.repeat(32), chain_id: SOURCE_NETWORK },
      fulfillment: { transaction_hash: '0x' + 'ab'.repeat(32), chain_id: DEST_NETWORK },
    },
  }),
};

function localFacilitator(): FacilitatorClient {
  const facilitator = new x402Facilitator().register(
    SOURCE_NETWORK,
    new AtumEscrowFacilitatorScheme({ submitter: okSubmitter, now: () => VERIFIED_AT, trust }),
  );
  return {
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => facilitator.settle(payload, requirements),
    getSupported: async () => facilitator.getSupported() as never,
  };
}

/** A resource server with ONE scheme instance registered, its facilitator's kinds loaded. */
async function initializedServer(
  serverConfig: AtumEscrowServerConfig,
): Promise<x402ResourceServer> {
  const server = new x402ResourceServer(localFacilitator()).register(
    SOURCE_NETWORK,
    new AtumEscrowServerScheme(serverConfig),
  );
  await server.initialize();
  return server;
}

function routeOptions(price: Price) {
  return [
    { scheme: 'atum-escrow', network: SOURCE_NETWORK, payTo: '', price, maxTimeoutSeconds: 60 },
  ];
}

/** The 402 a request for the route priced `price` receives. */
async function advertise(server: x402ResourceServer, price: Price) {
  return server.createPaymentRequiredResponse(
    await server.buildPaymentRequirementsFromOptions(routeOptions(price), undefined),
    RESOURCE,
    undefined,
    { [PAYMENT_IDENTIFIER]: { info: { required: true, id: PURCHASE_ID } } },
    HTTP_GET,
  );
}

const atumOf = (r: PaymentRequirements) => (r.extra as { atum: Record<string, unknown> }).atum;

/** The two-token variants: one whose second token shares token 1's decimals, one that does not. */
const VARIANTS: ReadonlyArray<
  [label: string, config: AtumEscrowServerConfig, second: AtumEscrowSourceAsset]
> = [
  ['a second token of equal decimals', config6, TOKEN_2_6],
  ['a second token of 18 decimals', config18, TOKEN_2_18],
];

describe('a multi-token source at construction', () => {
  for (const [label, serverConfig] of VARIANTS) {
    it(`constructs with ${label}`, () => {
      expect(thrownBy(() => new AtumEscrowServerScheme(serverConfig))).toBeUndefined();
    });
  }

  it('constructs with a one-token list', () => {
    expect(
      thrownBy(() => new AtumEscrowServerScheme(withSource(listed([TOKEN_1])))),
    ).toBeUndefined();
  });

  /** Asserts `err` is an INVALID_CONFIG whose message names the source network. */
  const expectInvalidSource = (err: unknown): void => {
    expect(expectConfigError(err, 'INVALID_CONFIG').message).toContain(SOURCE_NETWORK);
  };

  // The casts mark shapes the config type forbids on purpose: a merchant without type-checking can
  // still hand them over, so the scheme must refuse them at run time.
  const malformed: ReadonlyArray<[label: string, source: AtumEscrowSource]> = [
    [
      'both a flat asset and an assets list',
      { ...TOKEN_1, assets: [{ ...TOKEN_2_6 }], escrow: ESCROW } as unknown as AtumEscrowSource,
    ],
    ['neither a flat asset nor an assets list', { escrow: ESCROW } as AtumEscrowSource],
    ['an empty assets list', { assets: [], escrow: ESCROW }],
    ['a list naming the same token twice', listed([TOKEN_1, TOKEN_2_6, { ...TOKEN_2_6 }])],
    [
      'a list naming the same EVM token twice in different letter case',
      listed([TOKEN_1, TOKEN_2_6, { ...TOKEN_2_6, asset: TOKEN_2_6.asset.toLowerCase() }]),
    ],
    [
      'a listed token with no symbol',
      {
        assets: [{ ...TOKEN_1 }, { asset: TOKEN_2_6.asset, decimals: TOKEN_2_6.decimals }],
        escrow: ESCROW,
      } as AtumEscrowSource,
    ],
    [
      'a listed token with no decimals',
      {
        assets: [{ ...TOKEN_1 }, { asset: TOKEN_2_6.asset, symbol: TOKEN_2_6.symbol }],
        escrow: ESCROW,
      } as AtumEscrowSource,
    ],
    [
      'a listed token with an invalid address',
      listed([TOKEN_1, { ...TOKEN_2_6, asset: 'not-an-address' }]),
    ],
    // A flat field left beside the list is as ambiguous as the full flat form: one of the two
    // would silently win, so any one of them alone must be refused too.
    [
      'an assets list beside a flat asset alone',
      {
        asset: TOKEN_2_6.asset,
        assets: [{ ...TOKEN_1 }],
        escrow: ESCROW,
      } as unknown as AtumEscrowSource,
    ],
    [
      'an assets list beside a flat symbol alone',
      {
        symbol: TOKEN_2_6.symbol,
        assets: [{ ...TOKEN_1 }],
        escrow: ESCROW,
      } as unknown as AtumEscrowSource,
    ],
    [
      'an assets list beside a flat decimals alone',
      {
        decimals: TOKEN_2_6.decimals,
        assets: [{ ...TOKEN_1 }],
        escrow: ESCROW,
      } as unknown as AtumEscrowSource,
    ],
  ];
  it('has a case-only duplicate whose two spellings really differ', () => {
    // Guards the premise of the case-only duplicate case above.
    expect(TOKEN_2_6.asset.toLowerCase()).not.toBe(TOKEN_2_6.asset);
  });

  for (const [label, source] of malformed) {
    it(`refuses ${label} as INVALID_CONFIG naming the network`, () => {
      expectInvalidSource(thrownBy(() => new AtumEscrowServerScheme(withSource(source))));
    });
  }

  it('refuses a listed token that is not the same money as the destination as ASSETS_NOT_COMPARABLE naming the network', () => {
    // Second in the list, so a check that only reads the first token cannot pass this.
    const err = thrownBy(
      () => new AtumEscrowServerScheme(withSource(listed([TOKEN_1, NOT_SAME_MONEY]))),
    );
    expectConfigError(err, 'ASSETS_NOT_COMPARABLE', SOURCE_NETWORK);
  });

  it('refuses a listed token whose cap cannot cover the default fulfillment as CAP_BELOW_PRICE naming the network', () => {
    const coarse: AtumEscrowSourceAsset = { ...TOKEN_2_6, decimals: 2 };
    // Guards the premise: token 1 covers the default and only the second token floors below it.
    expect(capOf('1', TOKEN_1, 0)).toBe('1');
    expect(capOf('1', coarse, 0)).toBe('0');
    const err = thrownBy(
      () =>
        new AtumEscrowServerScheme(
          withSource(listed([TOKEN_1, coarse]), { markupBps: 0, fulfillmentAmount: '1' }),
        ),
    );
    expectConfigError(err, 'CAP_BELOW_PRICE', SOURCE_NETWORK);
  });
});

describe('a one-token list', () => {
  const flat = withSource({ ...TOKEN_1, escrow: ESCROW });
  const list = withSource(listed([TOKEN_1]));

  const prices: ReadonlyArray<[label: string, price: Price]> = [
    ['the default price', atumEscrowPrice(flat)],
    ['a per-route price', atumEscrowPrice(flat, { fulfillmentAmount: X })],
    [
      'a per-route price selecting the token',
      atumEscrowPrice(flat, { fulfillmentAmount: X, sourceAsset: TOKEN_1.asset }),
    ],
  ];
  for (const [label, price] of prices) {
    it(`prices and builds ${label} exactly as the flat form does`, async () => {
      const fromFlat = await new AtumEscrowServerScheme(flat).parsePrice(price, SOURCE_NETWORK);
      const fromList = await new AtumEscrowServerScheme(list).parsePrice(price, SOURCE_NETWORK);
      expect(fromList.asset).toBe(fromFlat.asset);
      expect(fromList.amount).toBe(fromFlat.amount);
      expect(fromList.extra).toEqual(fromFlat.extra);
      expect(fromList.asset).toBe(TOKEN_1.asset);

      const builtFlat = await pricedRequirement(
        new AtumEscrowServerScheme(flat),
        price,
        SOURCE_NETWORK,
      );
      const builtList = await pricedRequirement(
        new AtumEscrowServerScheme(list),
        price,
        SOURCE_NETWORK,
      );
      expect(builtList).toStrictEqual(builtFlat);
    });
  }
});

for (const [label, serverConfig, second] of VARIANTS) {
  describe(`selecting a source token on a two-token source, with ${label}`, () => {
    // Built per test, so a config the scheme refuses fails each test rather than the whole file.
    const scheme = () => new AtumEscrowServerScheme(serverConfig);

    for (const [name, token] of [
      ['the second token', second],
      ['the first token', TOKEN_1],
    ] as const) {
      it(`prices a route naming ${name} in that token, at its own decimals`, async () => {
        const { asset, amount } = await scheme().parsePrice(
          { asset: DEST_ASSET, amount: X, extra: { sourceAsset: token.asset } },
          SOURCE_NETWORK,
        );
        expect(asset).toBe(token.asset);
        expect(amount).toBe(capOf(X, token));
      });
    }

    it('matches the selector regardless of EVM letter case, answering in the configured spelling', async () => {
      const lower = second.asset.toLowerCase();
      // Guards the premise: an already-lowercase configured address would make this vacuous.
      expect(lower).not.toBe(second.asset);
      const { asset, amount } = await scheme().parsePrice(
        { asset: DEST_ASSET, amount: X, extra: { sourceAsset: lower } },
        SOURCE_NETWORK,
      );
      expect(asset).toBe(second.asset);
      expect(amount).toBe(capOf(X, second));
    });

    const unselected: ReadonlyArray<[label: string, price: () => Price]> = [
      ['the default price', () => atumEscrowPrice(serverConfig)],
      ['a per-route price', () => atumEscrowPrice(serverConfig, { fulfillmentAmount: X })],
    ];
    for (const [priceLabel, price] of unselected) {
      it(`refuses ${priceLabel} naming no source token as PRICE_CONFLICT naming the network, never defaulting to the first`, async () => {
        const err = await rejectionOf(scheme().parsePrice(price(), SOURCE_NETWORK));
        expectConfigError(err, 'PRICE_CONFLICT', SOURCE_NETWORK);
      });
    }

    it('refuses a selector naming a token the source does not list as SOURCE_NOT_CONFIGURED naming the network', async () => {
      const err = await rejectionOf(
        scheme().parsePrice(
          { asset: DEST_ASSET, amount: X, extra: { sourceAsset: UNLISTED_TOKEN } },
          SOURCE_NETWORK,
        ),
      );
      expectConfigError(err, 'SOURCE_NOT_CONFIGURED', SOURCE_NETWORK);
    });

    it('reports each listed token’s decimals, in any EVM letter case, and refuses an unlisted one', () => {
      const built = scheme();
      for (const token of [TOKEN_1, second]) {
        expect(built.getAssetDecimals(token.asset, SOURCE_NETWORK)).toBe(token.decimals);
        expect(built.getAssetDecimals(token.asset.toLowerCase(), SOURCE_NETWORK)).toBe(
          token.decimals,
        );
      }
      expect(() => built.getAssetDecimals(UNLISTED_TOKEN, SOURCE_NETWORK)).toThrow(Error);
      expect(() => built.getAssetDecimals(UNLISTED_TOKEN, SOURCE_NETWORK)).toThrow(UNLISTED_TOKEN);
    });

    it('rebuilds the second token’s requirement identically, on the same scheme and on a fresh one from an equal config', async () => {
      const price = atumEscrowPrice(serverConfig, {
        fulfillmentAmount: X,
        sourceAsset: second.asset,
      });
      const built = scheme();
      const first = await pricedRequirement(built, price, SOURCE_NETWORK);
      const again = await pricedRequirement(built, price, SOURCE_NETWORK);
      const fresh = await pricedRequirement(
        new AtumEscrowServerScheme(structuredClone(serverConfig)),
        price,
        SOURCE_NETWORK,
      );
      expect(first.asset).toBe(second.asset);
      expect(first.amount).toBe(capOf(X, second));
      expect(again).toStrictEqual(first);
      expect(fresh).toStrictEqual(first);
    });
  });
}

describe('a per-route price on a two-token source with no default fulfillment', () => {
  // One source atom at 2 decimals is worth 10^4 destination atoms at 6, and with no markup the cap
  // is the fulfillment floored to whole source atoms, so '1' floors to zero only in that token.
  const coarse: AtumEscrowSourceAsset = { ...TOKEN_2_6, decimals: 2 };
  const mixed = withoutFulfillment(withSource(listed([TOKEN_1, coarse]), { markupBps: 0 }));

  it('constructs, because no route has been priced yet', () => {
    expect(thrownBy(() => new AtumEscrowServerScheme(mixed))).toBeUndefined();
  });

  it('checks the cap against the selected token’s decimals', async () => {
    expect(capOf('1', TOKEN_1, 0)).toBe('1');
    expect(capOf('1', coarse, 0)).toBe('0');
    const scheme = new AtumEscrowServerScheme(mixed);

    const fine = await scheme.parsePrice(
      { asset: DEST_ASSET, amount: '1', extra: { sourceAsset: TOKEN_1.asset } },
      SOURCE_NETWORK,
    );
    expect(fine.asset).toBe(TOKEN_1.asset);
    expect(fine.amount).toBe('1');

    const err = await rejectionOf(
      scheme.parsePrice(
        { asset: DEST_ASSET, amount: '1', extra: { sourceAsset: coarse.asset } },
        SOURCE_NETWORK,
      ),
    );
    expectConfigError(err, 'CAP_BELOW_PRICE', SOURCE_NETWORK);
  });
});

for (const [label, serverConfig, second] of VARIANTS) {
  describe(`two routes in different tokens through the real resource server, with ${label}`, () => {
    it('publishes each route in its own token at its own cap, from one scheme instance and one escrow', async () => {
      const server = await initializedServer(serverConfig);
      const accepts = [];
      for (const token of [TOKEN_1, second]) {
        const [accept] = (
          await advertise(
            server,
            atumEscrowPrice(serverConfig, { fulfillmentAmount: X, sourceAsset: token.asset }),
          )
        ).accepts;
        expect(accept!.asset, token.asset).toBe(token.asset);
        expect(accept!.amount, token.asset).toBe(capOf(X, token));
        expect(accept!.payTo, token.asset).toBe(ESCROW);
        expect(atumOf(accept!).fulfillmentAmount, token.asset).toBe(X);
        expect(atumOf(accept!).escrow, token.asset).toBe(ESCROW);
        accepts.push(accept!);
      }
      const ratio = 10n ** BigInt(second.decimals - TOKEN_1.decimals);
      expect(BigInt(accepts[1]!.amount)).toBe(BigInt(accepts[0]!.amount) * ratio);
    });

    it('carries a payment for the second token’s route through match, verify and settle', async () => {
      const server = await initializedServer(serverConfig);
      const price = atumEscrowPrice(serverConfig, {
        fulfillmentAmount: X,
        sourceAsset: second.asset,
      });
      const advertised = await advertise(server, price);
      expect(advertised.accepts[0]!.asset).toBe(second.asset);
      expect(advertised.accepts[0]!.amount).toBe(capOf(X, second));

      const client = allowAnyAsset(new x402Client()).register(
        SOURCE_NETWORK,
        new AtumEscrowClientScheme({ signer: wallet, now: () => SIGNED_AT, trust }),
      );
      const payload = JSON.parse(
        JSON.stringify(await client.createPaymentPayload(advertised)),
      ) as PaymentPayload;
      const signed = (
        payload.payload as {
          paymentRequest: {
            fulfillment_amount: string;
            max_source_amount: string;
            source: { asset_identifier: string };
          };
        }
      ).paymentRequest;
      expect(signed.fulfillment_amount).toBe(X);
      expect(signed.max_source_amount).toBe(capOf(X, second));
      expect(signed.source.asset_identifier).toBe(`${SOURCE_NETWORK}/erc20:${second.asset}`);

      // The merchant keeps nothing between requests: the paid request rebuilds the route's 402.
      const rebuilt = await advertise(server, price);
      const match = server.findMatchingRequirements(
        rebuilt.accepts,
        payload,
      ) as PaymentRequirements;
      expect(match).toBeDefined();
      expect(match.asset).toBe(second.asset);

      const verified = await server.verifyPayment(payload, match);
      expect(verified.isValid, JSON.stringify(verified)).toBe(true);
      const settled = await server.settlePayment(payload, match);
      expect(settled.success, JSON.stringify(settled)).toBe(true);
    });
  });
}

/**
 * One route may offer every listed token at once: its 402 carries one accept per token, each
 * priced by its own selector, and the payer picks one. The paid request rebuilds the same list,
 * so the payment must match, verify and settle against the accept the payer picked, never the
 * first one listed.
 */
for (const [label, serverConfig, second] of VARIANTS) {
  describe(`one route offering both tokens through the real resource server, with ${label}`, () => {
    const options = () =>
      [TOKEN_1.asset, second.asset].map((sourceAsset) => ({
        scheme: 'atum-escrow',
        network: SOURCE_NETWORK,
        payTo: ESCROW,
        price: atumEscrowPrice(serverConfig, { fulfillmentAmount: X, sourceAsset }),
        maxTimeoutSeconds: 60,
      }));

    const advertiseBoth = async (server: x402ResourceServer) =>
      server.createPaymentRequiredResponse(
        await server.buildPaymentRequirementsFromOptions(options(), undefined),
        RESOURCE,
        undefined,
        { [PAYMENT_IDENTIFIER]: { info: { required: true, id: PURCHASE_ID } } },
        HTTP_GET,
      );

    it('publishes one accept per token, in the listed order, each at its own cap', async () => {
      const server = await initializedServer(serverConfig);
      const { accepts } = await advertiseBoth(server);
      expect(accepts).toHaveLength(2);
      for (const [i, token] of [TOKEN_1, second].entries()) {
        const accept = accepts[i]!;
        expect(accept.scheme, token.asset).toBe('atum-escrow');
        expect(accept.network, token.asset).toBe(SOURCE_NETWORK);
        expect(accept.asset, token.asset).toBe(token.asset);
        expect(accept.amount, token.asset).toBe(capOf(X, token));
        expect(atumOf(accept).fulfillmentAmount, token.asset).toBe(X);
        expect((accept.extra as { atumResource?: unknown }).atumResource, token.asset).toBe(
          'GET /report',
        );
      }
    });

    for (const [name, index, token] of [
      ['the second token', 1, second],
      ['the first token', 0, TOKEN_1],
    ] as const) {
      it(`carries a payer that picks ${name} through match, verify and settle in that token`, async () => {
        const server = await initializedServer(serverConfig);
        const advertised = await advertiseBoth(server);
        expect(advertised.accepts[index]!.asset).toBe(token.asset);

        const client = allowAnyAsset(
          new x402Client((_version, requirements) => requirements[index]!),
        ).register(
          SOURCE_NETWORK,
          new AtumEscrowClientScheme({ signer: wallet, now: () => SIGNED_AT, trust }),
        );
        const payload = JSON.parse(
          JSON.stringify(await client.createPaymentPayload(advertised)),
        ) as PaymentPayload;
        const signed = (
          payload.payload as {
            paymentRequest: {
              fulfillment_amount: string;
              max_source_amount: string;
              source: { asset_identifier: string };
            };
          }
        ).paymentRequest;
        expect(signed.fulfillment_amount).toBe(X);
        expect(signed.max_source_amount).toBe(capOf(X, token));
        expect(signed.source.asset_identifier).toBe(`${SOURCE_NETWORK}/erc20:${token.asset}`);

        // The merchant keeps nothing between requests: the paid request rebuilds the route's 402.
        const rebuilt = await advertiseBoth(server);
        const match = server.findMatchingRequirements(
          rebuilt.accepts,
          payload,
        ) as PaymentRequirements;
        expect(match).toBeDefined();
        expect(match.asset).toBe(token.asset);
        expect(match.amount).toBe(capOf(X, token));

        const verified = await server.verifyPayment(payload, match);
        expect(verified.isValid, JSON.stringify(verified)).toBe(true);
        const settled = await server.settlePayment(payload, match);
        expect(settled.success, JSON.stringify(settled)).toBe(true);
      });
    }
  });
}

/**
 * Where the two listed tokens have different decimals, a base priced in one and moved into the
 * other carries an amount that is not the other token's cap, and a base moved into an unlisted
 * token is no price this scheme set; the requirement hook refuses both.
 */
describe('enhancePaymentRequirements on a base moved to another token', () => {
  const scheme = () => new AtumEscrowServerScheme(config18);
  const base = (built: AtumEscrowServerScheme) =>
    pricedBase(
      built,
      atumEscrowPrice(config18, { fulfillmentAmount: X, sourceAsset: TOKEN_1.asset }),
      SOURCE_NETWORK,
    );

  it('refuses a base priced in the first token and moved to the second as INVALID_CONFIG', async () => {
    // Guards the premise: the two tokens' caps differ, so the moved amount is not token 2's cap.
    expect(capOf(X, TOKEN_1)).not.toBe(capOf(X, TOKEN_2_18));
    const built = scheme();
    const priced = await base(built);
    expect(priced.asset).toBe(TOKEN_1.asset);
    const err = await rejectionOf(
      built.enhancePaymentRequirements({ ...priced, asset: TOKEN_2_18.asset }),
    );
    expectConfigError(err, 'INVALID_CONFIG');
  });

  it('refuses a base moved to an unlisted token as INVALID_CONFIG', async () => {
    const built = scheme();
    const err = await rejectionOf(
      built.enhancePaymentRequirements({ ...(await base(built)), asset: UNLISTED_TOKEN }),
    );
    expectConfigError(err, 'INVALID_CONFIG');
  });
});

/**
 * Where the two listed tokens share decimals, their caps for one fulfillment are equal, so the
 * amount alone cannot tell a moved base from an honest one. The base's token must still be the
 * one its price selected: otherwise the payer would sign for a token the route was never priced
 * in. EVM addresses are case-insensitive, so a respelling of the selected token is not a move.
 */
describe('enhancePaymentRequirements on a base moved to another token of equal decimals', () => {
  const scheme = () => new AtumEscrowServerScheme(config6);
  const baseFor = (built: AtumEscrowServerScheme, token: AtumEscrowSourceAsset) =>
    pricedBase(
      built,
      atumEscrowPrice(config6, { fulfillmentAmount: X, sourceAsset: token.asset }),
      SOURCE_NETWORK,
    );

  it('has two tokens whose caps for the fulfillment are equal', () => {
    // Guards the premise: with equal caps, only the token itself can expose the move.
    expect(capOf(X, TOKEN_1)).toBe(capOf(X, TOKEN_2_6));
  });

  for (const [from, to] of [
    [TOKEN_1, TOKEN_2_6],
    [TOKEN_2_6, TOKEN_1],
  ] as const) {
    it(`refuses a base priced in ${from.symbol} and moved to ${to.symbol} as INVALID_CONFIG naming the network`, async () => {
      expect(capOf(X, from)).toBe(capOf(X, to));
      const built = scheme();
      const priced = await baseFor(built, from);
      expect(priced.asset).toBe(from.asset);
      expect(priced.amount).toBe(capOf(X, to));
      const err = await rejectionOf(
        built.enhancePaymentRequirements({ ...priced, asset: to.asset }),
      );
      expectConfigError(err, 'INVALID_CONFIG', SOURCE_NETWORK);
    });
  }

  for (const token of [TOKEN_1, TOKEN_2_6]) {
    it(`accepts a base for ${token.symbol} whose token is respelled in another EVM letter case`, async () => {
      const lower = token.asset.toLowerCase();
      // Guards the premise: an already-lowercase configured address would make this vacuous.
      expect(lower).not.toBe(token.asset);
      const built = scheme();
      const priced = await baseFor(built, token);
      const enhanced = await built.enhancePaymentRequirements({ ...priced, asset: lower });
      expect(atumOf(enhanced).fulfillmentAmount).toBe(X);
    });

    it(`accepts the unmoved base for ${token.symbol}`, async () => {
      const built = scheme();
      const enhanced = await built.enhancePaymentRequirements(await baseFor(built, token));
      expect(enhanced.asset).toBe(token.asset);
      expect(enhanced.amount).toBe(capOf(X, token));
      expect(atumOf(enhanced).fulfillmentAmount).toBe(X);
    });
  }
});

/**
 * `sources` is a plain object keyed by network, so every object already answers to the names it
 * inherits from `Object.prototype`. A lookup that reads `sources[network]` without an own-key check
 * would find a function (or the prototype itself) under those names and treat it as a source. Each
 * hook must refuse such a name exactly as it refuses any other unconfigured network, on both the
 * list form and the flat form, whose lookups could take different paths.
 */
describe('a network named after an inherited object property', () => {
  const INHERITED_NAMES = ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__'];
  const FORMS: ReadonlyArray<[label: string, config: AtumEscrowServerConfig]> = [
    ['a two-token list source', config6],
    ['a flat single-token source', withSource({ ...TOKEN_1, escrow: ESCROW })],
  ];

  for (const [formLabel, serverConfig] of FORMS) {
    // A price the scheme accepts on the configured network, so only the network name can fail it.
    const validPrice = () =>
      atumEscrowPrice(serverConfig, { fulfillmentAmount: X, sourceAsset: TOKEN_1.asset });

    for (const name of INHERITED_NAMES) {
      const network = name as Network;

      it(`parsePrice on ${formLabel} refuses "${name}" as SOURCE_NOT_CONFIGURED naming it`, async () => {
        const scheme = new AtumEscrowServerScheme(serverConfig);
        // Guards the premise: the same price is accepted on the configured network.
        await expect(scheme.parsePrice(validPrice(), SOURCE_NETWORK)).resolves.toBeDefined();
        const err = await rejectionOf(scheme.parsePrice(validPrice(), network));
        expectConfigError(err, 'SOURCE_NOT_CONFIGURED', name);
      });

      it(`enhancePaymentRequirements on ${formLabel} refuses a base moved to "${name}" as SOURCE_NOT_CONFIGURED naming it`, async () => {
        const scheme = new AtumEscrowServerScheme(serverConfig);
        const base = await pricedBase(scheme, validPrice(), SOURCE_NETWORK);
        const err = await rejectionOf(scheme.enhancePaymentRequirements({ ...base, network }));
        expectConfigError(err, 'SOURCE_NOT_CONFIGURED', name);
      });

      it(`getAssetDecimals on ${formLabel} refuses a configured token on "${name}"`, () => {
        const scheme = new AtumEscrowServerScheme(serverConfig);
        // Guards the premise: the token itself is known on the configured network.
        expect(scheme.getAssetDecimals(TOKEN_1.asset, SOURCE_NETWORK)).toBe(TOKEN_1.decimals);
        expect(() => scheme.getAssetDecimals(TOKEN_1.asset, network)).toThrow(Error);
      });
    }
  }
});

/**
 * Token addresses compare by their chain's rules. EVM hex is case-insensitive, but a Solana mint is
 * base58, where letter case is part of the value: two mints that differ only in the case of one
 * character are two different tokens. A Solana list source naming two such mints must keep them
 * apart at every step (construction, selection, decimals, the requirement hook); a case-folding
 * compare would merge them and price one in the other's decimals.
 */
describe('a Solana list source with two mints that differ only in letter case', () => {
  const SOLANA_NETWORK: Network = 'solana:localnet';
  // Both are valid base58 (k and K are both in the alphabet) and decode to 32 bytes.
  const MINT_A: AtumEscrowSourceAsset = {
    asset: 'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
    symbol: 'USDC',
    decimals: 6,
  };
  const MINT_B: AtumEscrowSourceAsset = {
    asset: 'CKtRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
    symbol: 'USDC',
    decimals: 9,
  };
  // A third spelling of the same letters, configured as neither mint.
  const MINT_C = 'CktruQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8';

  const solanaListed = (tokens: ReadonlyArray<AtumEscrowSourceAsset>): AtumEscrowServerConfig => ({
    ...BASE_CONFIG,
    reserver: 'GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq',
    releaser: 'LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY',
    sources: {
      [SOLANA_NETWORK]: {
        assets: tokens.map((t) => ({ ...t })),
        escrow: '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
        svmSignatureClusterId: 'localnet',
        svmSignatureDomainVersion: 5,
      },
    },
  });
  const both = solanaListed([MINT_A, MINT_B]);
  const onlyA = solanaListed([MINT_A]);

  it('has mints that differ only in letter case, with different decimals and caps', () => {
    // Guards the premise: a case-folding compare would treat these three spellings as one token.
    expect(MINT_A.asset).not.toBe(MINT_B.asset);
    expect(MINT_C).not.toBe(MINT_A.asset);
    expect(MINT_C).not.toBe(MINT_B.asset);
    expect(MINT_A.asset.toLowerCase()).toBe(MINT_B.asset.toLowerCase());
    expect(MINT_C.toLowerCase()).toBe(MINT_A.asset.toLowerCase());
    expect(MINT_A.decimals).not.toBe(MINT_B.decimals);
    expect(capOf(X, MINT_A)).not.toBe(capOf(X, MINT_B));
  });

  it('constructs, because the two mints are distinct tokens and not a duplicate', () => {
    expect(thrownBy(() => new AtumEscrowServerScheme(both))).toBeUndefined();
  });

  for (const [name, token] of [
    ['the first mint', MINT_A],
    ['the second mint', MINT_B],
  ] as const) {
    it(`prices a route selecting ${name} in exactly that mint, at its own decimals`, async () => {
      const { asset, amount } = await new AtumEscrowServerScheme(both).parsePrice(
        { asset: DEST_ASSET, amount: X, extra: { sourceAsset: token.asset } },
        SOLANA_NETWORK,
      );
      expect(asset).toBe(token.asset);
      expect(amount).toBe(capOf(X, token));
    });
  }

  it('refuses a selector that is a third casing of the mints as SOURCE_NOT_CONFIGURED naming the network', async () => {
    const err = await rejectionOf(
      new AtumEscrowServerScheme(both).parsePrice(
        { asset: DEST_ASSET, amount: X, extra: { sourceAsset: MINT_C } },
        SOLANA_NETWORK,
      ),
    );
    expectConfigError(err, 'SOURCE_NOT_CONFIGURED', SOLANA_NETWORK);
  });

  it('refuses, on a one-mint list, a selector differing from that mint only in case as SOURCE_NOT_CONFIGURED naming the network', async () => {
    const scheme = new AtumEscrowServerScheme(onlyA);
    // Guards the premise: the exact spelling is accepted, so only the case change can fail it.
    const exact = await scheme.parsePrice(
      { asset: DEST_ASSET, amount: X, extra: { sourceAsset: MINT_A.asset } },
      SOLANA_NETWORK,
    );
    expect(exact.asset).toBe(MINT_A.asset);
    const err = await rejectionOf(
      scheme.parsePrice(
        { asset: DEST_ASSET, amount: X, extra: { sourceAsset: MINT_B.asset } },
        SOLANA_NETWORK,
      ),
    );
    expectConfigError(err, 'SOURCE_NOT_CONFIGURED', SOLANA_NETWORK);
  });

  it('reports each mint’s own decimals', () => {
    const scheme = new AtumEscrowServerScheme(both);
    expect(scheme.getAssetDecimals(MINT_A.asset, SOLANA_NETWORK)).toBe(MINT_A.decimals);
    expect(scheme.getAssetDecimals(MINT_B.asset, SOLANA_NETWORK)).toBe(MINT_B.decimals);
  });

  it('refuses a base priced in the first mint and moved to the second as INVALID_CONFIG naming the network', async () => {
    const scheme = new AtumEscrowServerScheme(both);
    const priced = await pricedBase(
      scheme,
      atumEscrowPrice(both, { fulfillmentAmount: X, sourceAsset: MINT_A.asset }),
      SOLANA_NETWORK,
    );
    expect(priced.asset).toBe(MINT_A.asset);
    expect(priced.amount).toBe(capOf(X, MINT_A));
    // Guards the premise: the unmoved base is accepted, so only the move can fail it.
    await expect(scheme.enhancePaymentRequirements(priced)).resolves.toBeDefined();
    const err = await rejectionOf(
      scheme.enhancePaymentRequirements({ ...priced, asset: MINT_B.asset }),
    );
    expectConfigError(err, 'INVALID_CONFIG', SOLANA_NETWORK);
  });

  // The second mint is listed after the first, so a lookup that folded case would land on the
  // first mint's decimals and refuse this honest base as mispriced.
  it('accepts the unmoved base for the second mint, in that mint at its own cap', async () => {
    const scheme = new AtumEscrowServerScheme(both);
    const priced = await pricedBase(
      scheme,
      atumEscrowPrice(both, { fulfillmentAmount: X, sourceAsset: MINT_B.asset }),
      SOLANA_NETWORK,
    );
    const enhanced = await scheme.enhancePaymentRequirements(priced);
    expect(enhanced.asset).toBe(MINT_B.asset);
    expect(enhanced.amount).toBe(capOf(X, MINT_B));
    expect(atumOf(enhanced).fulfillmentAmount).toBe(X);
  });
});
