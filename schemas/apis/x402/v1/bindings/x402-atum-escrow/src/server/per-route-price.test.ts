/**
 * A route priced at its own fulfillment.
 *
 * One scheme instance serves every route on a source network, but routes need not cost the same:
 * a route may price itself at any amount of the destination token, and the payer is asked for that
 * route's own cap — its fulfillment plus the corridor markup, converted into source atoms and
 * rounded down. The configured `fulfillmentAmount` becomes only the default price, and may be left
 * out entirely when every route names its own.
 *
 * Because the per-route amount decides what the merchant is paid, everything that could make it
 * ambiguous is refused when the route is priced: a price in another unit, a non-canonical amount
 * string, unknown keys, or a route-level `extra` trying to restate the fulfillment. And because
 * core rebuilds the 402 on the paid request and matches the payer's echo against it, the
 * per-route block must be a pure function of the route's price and the config, with no state the
 * wire cannot carry.
 *
 * Driven both directly and through the real `@x402/core` resource server, whose
 * `buildPaymentRequirementsFromOptions` is what calls `parsePrice` and `enhancePaymentRequirements`
 * for a live route.
 */
import { describe, it, expect } from 'vitest';
import { ethers } from 'ethers';
import { x402Client } from '@x402/core/client';
import { x402Facilitator } from '@x402/core/facilitator';
import { x402ResourceServer, type FacilitatorClient } from '@x402/core/server';
import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  Price,
  SchemeNetworkServer,
} from '@x402/core/types';
import {
  AtumEscrowServerScheme,
  atumEscrowPrice,
  type AtumEscrowServerConfig,
  type AtumEscrowSourceAsset,
  type AtumEscrowSourceEscrow,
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
const SOURCE_ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const DEST_NETWORK = 'eip155:42161';
const DEST_ASSET = '0x52e52f345139e57b87d288c9ea794bb3fbe591c3';
/** A USDC contract on another chain: a real token address this corridor does not configure. */
const UNCONFIGURED_TOKEN = '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85';

/**
 * A config whose every source names a single token, so a test reads that token's fields straight
 * off the fixture; still assignable to the config type, which also admits a source listing several.
 */
type SingleTokenConfig = Omit<AtumEscrowServerConfig, 'sources'> & {
  sources: Record<string, AtumEscrowSourceEscrow & AtumEscrowSourceAsset>;
};

// Narrowed to always carry the default fulfillment, so tests can read it as the corridor's amount.
const config: SingleTokenConfig & { fulfillmentAmount: string } = {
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
  sources: {
    [SOURCE_NETWORK]: {
      asset: SOURCE_ASSET,
      escrow: '0x938deF3968f2227dD44Dbd270C491F6CAC1F2e33',
      symbol: 'USDC',
      decimals: 6,
    },
  },
};

/** `config` with no default price, so every route must name its own fulfillment. */
function withoutFulfillment<C extends AtumEscrowServerConfig>(
  base: C,
): Omit<C, 'fulfillmentAmount'> {
  const { fulfillmentAmount: _omitted, ...rest } = base;
  return rest;
}
const noAmountConfig = withoutFulfillment(config);

/** Two per-route fulfillments, distinct from each other and from the configured default. */
const X1 = '5000000';
const X2 = '25000000';

/** The source cap for fulfillment `x` on `serverConfig`'s source, by the published arithmetic. */
function capOf(x: string, serverConfig: SingleTokenConfig = config): string {
  return maxSourceAmount({
    fulfillmentAmount: x,
    markupBps: serverConfig.markupBps,
    sourceDecimals: serverConfig.sources[SOURCE_NETWORK]!.decimals,
    destinationDecimals: serverConfig.destination.decimals,
  }).toString();
}

const EVM_ROLES: Omit<TrustedRoles, 'tokens'> = {
  escrowContract: '0x938deF3968f2227dD44Dbd270C491F6CAC1F2e33',
  quoteSelector: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  fulfillmentVerifierAccount: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  fulfillmentProxy: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
};
const TRUSTED_ROLES: Record<string, TrustedRoles> = {
  [SOURCE_NETWORK]: {
    ...EVM_ROLES,
    tokens: [{ symbol: 'USDC', address: SOURCE_ASSET, decimals: 6 }],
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
  serverConfig: AtumEscrowServerConfig = config,
): Promise<x402ResourceServer> {
  const server = new x402ResourceServer(localFacilitator()).register(
    SOURCE_NETWORK,
    new AtumEscrowServerScheme(serverConfig),
  );
  await server.initialize();
  return server;
}

function routeOptions(price: Price, extra?: Record<string, unknown>) {
  return [
    {
      scheme: 'atum-escrow',
      network: SOURCE_NETWORK,
      payTo: '',
      price,
      maxTimeoutSeconds: 60,
      ...(extra === undefined ? {} : { extra }),
    },
  ];
}

/** The 402 a request for the route priced `price` receives. */
async function advertise(
  server: x402ResourceServer,
  price: Price,
  extra?: Record<string, unknown>,
) {
  return server.createPaymentRequiredResponse(
    await server.buildPaymentRequirementsFromOptions(routeOptions(price, extra), undefined),
    RESOURCE,
    undefined,
    { [PAYMENT_IDENTIFIER]: { info: { required: true, id: PURCHASE_ID } } },
    HTTP_GET,
  );
}

const atumOf = (r: PaymentRequirements) => (r.extra as { atum: Record<string, unknown> }).atum;

for (const [label, serverConfig] of [
  ['with a default fulfillment configured', config],
  ['with no default fulfillment configured', noAmountConfig],
] as const) {
  describe(`a per-route price, ${label}`, () => {
    it('prices a route at its own fulfillment as that fulfillment’s source cap', async () => {
      const scheme = new AtumEscrowServerScheme(serverConfig);
      for (const x of [X1, X2]) {
        const { asset, amount } = await scheme.parsePrice(
          { asset: DEST_ASSET, amount: x },
          SOURCE_NETWORK,
        );
        expect(asset, x).toBe(SOURCE_ASSET);
        expect(amount, x).toBe(capOf(x));
      }
    });

    it('publishes each route’s own cap and fulfillment from one scheme instance', async () => {
      // Guards the premise: equal caps or fulfillments would let a single shared price pass.
      expect(capOf(X1)).not.toBe(capOf(X2));

      const server = await initializedServer(serverConfig);
      const [first] = (await advertise(server, { asset: DEST_ASSET, amount: X1 })).accepts;
      const [second] = (await advertise(server, { asset: DEST_ASSET, amount: X2 })).accepts;

      expect(first!.amount).toBe(capOf(X1));
      expect(atumOf(first!).fulfillmentAmount).toBe(X1);
      expect(second!.amount).toBe(capOf(X2));
      expect(atumOf(second!).fulfillmentAmount).toBe(X2);
      expect(first!.amount).not.toBe(second!.amount);
      expect(atumOf(first!).fulfillmentAmount).not.toBe(atumOf(second!).fulfillmentAmount);
    });

    it('publishes the same per-route 402 when the route is priced with atumEscrowPrice', async () => {
      const server = await initializedServer(serverConfig);
      for (const x of [X1, X2]) {
        const [accept] = (
          await advertise(server, atumEscrowPrice(serverConfig, { fulfillmentAmount: x }))
        ).accepts;
        expect(accept!.amount, x).toBe(capOf(x));
        expect(atumOf(accept!).fulfillmentAmount, x).toBe(x);
      }
    });
  });
}

describe('atumEscrowPrice with per-route options', () => {
  it('returns exactly the destination asset and the configured fulfillment by default', () => {
    expect(atumEscrowPrice(config)).toStrictEqual({
      asset: DEST_ASSET,
      amount: config.fulfillmentAmount,
    });
  });

  it('returns exactly the destination asset and the route’s fulfillment when one is given', () => {
    expect(atumEscrowPrice(config, { fulfillmentAmount: X1 })).toStrictEqual({
      asset: DEST_ASSET,
      amount: X1,
    });
  });

  it('names the source token in extra when the route selects one', () => {
    expect(atumEscrowPrice(config, { sourceAsset: SOURCE_ASSET })).toStrictEqual({
      asset: DEST_ASSET,
      amount: config.fulfillmentAmount,
      extra: { sourceAsset: SOURCE_ASSET },
    });
  });

  it('builds a per-route price from a config with no default fulfillment', () => {
    expect(atumEscrowPrice(noAmountConfig, { fulfillmentAmount: X2 })).toStrictEqual({
      asset: DEST_ASSET,
      amount: X2,
    });
  });

  it('refuses, synchronously, to price a route when neither the config nor the route names a fulfillment', () => {
    const err = thrownBy(() => atumEscrowPrice(noAmountConfig));
    expectConfigError(err, 'INVALID_CONFIG');
  });

  it('still publishes the configured fulfillment for a route priced with the default', async () => {
    const server = await initializedServer();
    const [accept] = (await advertise(server, atumEscrowPrice(config))).accepts;
    expect(accept!.amount).toBe(capOf(config.fulfillmentAmount));
    expect(atumOf(accept!).fulfillmentAmount).toBe(config.fulfillmentAmount);
  });
});

describe('a config without a default fulfillment', () => {
  it('constructs', () => {
    expect(thrownBy(() => new AtumEscrowServerScheme(noAmountConfig))).toBeUndefined();
  });

  const money: ReadonlyArray<[label: string, price: Price]> = [
    ['a dollar Money string', '$0.10'],
    ['a bare Money string', '10'],
    ['a Money number', 0.1],
    ['a large Money number', 10000000],
  ];
  for (const [label, price] of money) {
    it(`refuses ${label} as PRICE_CONFLICT naming the network`, async () => {
      const err = await rejectionOf(
        new AtumEscrowServerScheme(noAmountConfig).parsePrice(price, SOURCE_NETWORK),
      );
      expectConfigError(err, 'PRICE_CONFLICT', SOURCE_NETWORK);
    });
  }
});

describe('a per-route price that cannot be read unambiguously', () => {
  const scheme = new AtumEscrowServerScheme(config);

  const refused: ReadonlyArray<[label: string, price: unknown]> = [
    ['the source asset at a per-route amount', { asset: SOURCE_ASSET, amount: X1 }],
    ['an unconfigured token at a per-route amount', { asset: UNCONFIGURED_TOKEN, amount: X1 }],
    ['an empty amount', { asset: DEST_ASSET, amount: '' }],
    ['a negative amount', { asset: DEST_ASSET, amount: '-1' }],
    ['a fractional amount', { asset: DEST_ASSET, amount: '1.5' }],
    ['an exponent amount', { asset: DEST_ASSET, amount: '1e6' }],
    ['an amount with leading whitespace', { asset: DEST_ASSET, amount: ' 100' }],
    ['an amount with a leading zero', { asset: DEST_ASSET, amount: '0100' }],
    ['a number amount', { asset: DEST_ASSET, amount: 5000000 }],
    ['a bigint amount', { asset: DEST_ASSET, amount: 5000000n }],
    ['a price with an unknown key', { asset: DEST_ASSET, amount: X1, decimals: 6 }],
    [
      'a price restating the fulfillment under its own key',
      { asset: DEST_ASSET, amount: X1, fulfillmentAmount: X1 },
    ],
    ['an empty extra', { asset: DEST_ASSET, amount: X1, extra: {} }],
    ['an extra with an unknown key', { asset: DEST_ASSET, amount: X1, extra: { foo: 1 } }],
    [
      'an extra with a source selector and an unknown key',
      { asset: DEST_ASSET, amount: X1, extra: { sourceAsset: SOURCE_ASSET, foo: 1 } },
    ],
    ['an empty source selector', { asset: DEST_ASSET, amount: X1, extra: { sourceAsset: '' } }],
    ['a non-string source selector', { asset: DEST_ASSET, amount: X1, extra: { sourceAsset: 5 } }],
    ['a null extra', { asset: DEST_ASSET, amount: X1, extra: null }],
  ];

  for (const [label, price] of refused) {
    it(`refuses ${label} as PRICE_CONFLICT naming the network`, async () => {
      const err = await rejectionOf(scheme.parsePrice(price as Price, SOURCE_NETWORK));
      expectConfigError(err, 'PRICE_CONFLICT', SOURCE_NETWORK);
    });
  }

  it('accepts an amount spelled exactly as the configured fulfillment, even with a leading zero, and refuses any other leading-zero amount', async () => {
    const zeroPadded: AtumEscrowServerConfig = { ...config, fulfillmentAmount: '010000000' };
    const padded = new AtumEscrowServerScheme(zeroPadded);

    const { asset, amount } = await padded.parsePrice(atumEscrowPrice(zeroPadded), SOURCE_NETWORK);
    expect(asset).toBe(SOURCE_ASSET);
    expect(amount).toBe(capOf('010000000'));

    const err = await rejectionOf(
      padded.parsePrice({ asset: DEST_ASSET, amount: '05000000' }, SOURCE_NETWORK),
    );
    expectConfigError(err, 'PRICE_CONFLICT', SOURCE_NETWORK);
  });
});

describe('a per-route price that selects its source token', () => {
  const scheme = new AtumEscrowServerScheme(config);

  it('prices a route naming the configured source token as that route’s cap', async () => {
    const { asset, amount } = await scheme.parsePrice(
      { asset: DEST_ASSET, amount: X1, extra: { sourceAsset: SOURCE_ASSET } },
      SOURCE_NETWORK,
    );
    expect(asset).toBe(SOURCE_ASSET);
    expect(amount).toBe(capOf(X1));
  });

  it('prices a route built with atumEscrowPrice naming the source token', async () => {
    const { asset, amount } = await scheme.parsePrice(
      atumEscrowPrice(config, { fulfillmentAmount: X1, sourceAsset: SOURCE_ASSET }),
      SOURCE_NETWORK,
    );
    expect(asset).toBe(SOURCE_ASSET);
    expect(amount).toBe(capOf(X1));
  });

  it('matches an EVM source token regardless of letter case, answering in the configured form', async () => {
    const lower = SOURCE_ASSET.toLowerCase();
    // Guards the premise: an already-lowercase configured address would make this vacuous.
    expect(lower).not.toBe(SOURCE_ASSET);
    const { asset, amount } = await scheme.parsePrice(
      { asset: DEST_ASSET, amount: X1, extra: { sourceAsset: lower } },
      SOURCE_NETWORK,
    );
    expect(asset).toBe(SOURCE_ASSET);
    expect(amount).toBe(capOf(X1));
  });

  it('refuses a source token the network does not configure as SOURCE_NOT_CONFIGURED naming the network', async () => {
    const err = await rejectionOf(
      scheme.parsePrice(
        { asset: DEST_ASSET, amount: X1, extra: { sourceAsset: UNCONFIGURED_TOKEN } },
        SOURCE_NETWORK,
      ),
    );
    expectConfigError(err, 'SOURCE_NOT_CONFIGURED', SOURCE_NETWORK);
  });
});

/**
 * A source token with fewer decimals than the destination's rounds small fulfillments down to a
 * cap worth less than the fulfillment. With no default price there is nothing to check at boot,
 * so the coverage check moves to the moment each route is priced.
 */
describe('a per-route price whose cap cannot cover it', () => {
  // One source atom at 2 decimals is worth 10^4 destination atoms at 6, and with no markup the
  // cap is exactly the fulfillment floored to whole source atoms.
  const coarse = withoutFulfillment({
    ...config,
    markupBps: 0,
    sources: {
      [SOURCE_NETWORK]: { ...config.sources[SOURCE_NETWORK]!, symbol: 'USDC', decimals: 2 },
    },
  });

  it('constructs, because no route has been priced yet', () => {
    expect(thrownBy(() => new AtumEscrowServerScheme(coarse))).toBeUndefined();
  });

  it('refuses a route whose cap floors below its fulfillment as CAP_BELOW_PRICE naming the source', async () => {
    // Guards the premise: the cap must really floor below the fulfillment.
    expect(capOf('1', coarse)).toBe('0');
    const err = await rejectionOf(
      new AtumEscrowServerScheme(coarse).parsePrice(
        { asset: DEST_ASSET, amount: '1' },
        SOURCE_NETWORK,
      ),
    );
    expectConfigError(err, 'CAP_BELOW_PRICE', SOURCE_NETWORK);
  });

  it('prices a route whose cap exactly covers its fulfillment', async () => {
    expect(capOf('10000', coarse)).toBe('1');
    const { asset, amount } = await new AtumEscrowServerScheme(coarse).parsePrice(
      { asset: DEST_ASSET, amount: '10000' },
      SOURCE_NETWORK,
    );
    expect(asset).toBe(SOURCE_ASSET);
    expect(amount).toBe('1');
  });

  it('refuses to build that route through the real resource server', async () => {
    const server = await initializedServer(coarse);
    const err = await rejectionOf(
      server.buildPaymentRequirementsFromOptions(
        routeOptions({ asset: DEST_ASSET, amount: '1' }),
        undefined,
      ),
    );
    expectConfigError(err, 'CAP_BELOW_PRICE', SOURCE_NETWORK);
  });
});

describe('a per-route 402 on the wire', () => {
  it('carries no extra key a default-priced 402 does not, and survives a JSON round trip unchanged', async () => {
    const server = await initializedServer();

    const defaultBuilt = await server.buildPaymentRequirementsFromOptions(
      routeOptions(atumEscrowPrice(config)),
      undefined,
    );
    const perRouteBuilt = await server.buildPaymentRequirementsFromOptions(
      routeOptions({ asset: DEST_ASSET, amount: X1 }),
      undefined,
    );
    // Reflect.ownKeys includes symbol and non-enumerable keys, which a JSON round trip drops and a
    // later rebuild could not reproduce.
    expect(Reflect.ownKeys(perRouteBuilt[0]!.extra)).toEqual(
      Reflect.ownKeys(defaultBuilt[0]!.extra),
    );

    const [accept] = (await advertise(server, { asset: DEST_ASSET, amount: X1 })).accepts;
    const keys = Reflect.ownKeys(accept!.extra);
    expect(keys).toHaveLength(2);
    expect(new Set(keys)).toEqual(new Set(['atum', 'atumResource']));
    expect(JSON.parse(JSON.stringify(accept))).toStrictEqual(accept);
  });

  it('ignores a route-level extra that tries to restate the fulfillment', async () => {
    const server = await initializedServer();
    const [accept] = (
      await advertise(
        server,
        { asset: DEST_ASSET, amount: X1 },
        { atum: { fulfillmentAmount: '1' }, fulfillmentAmount: '1' },
      )
    ).accepts;
    expect(atumOf(accept!).fulfillmentAmount).toBe(X1);
    expect(accept!.amount).toBe(capOf(X1));
  });
});

/**
 * Called on its own, the requirement hook has only the base requirement to go on. Its amount alone
 * cannot name the fulfillment: wherever the source token has fewer decimals than the destination,
 * many fulfillments floor to the same cap, so a base that merely carries the configured cap may be
 * a different route's price. The hook therefore builds only a base its own `parsePrice` priced, as
 * core shapes it, and refuses anything else rather than publish a block whose fulfillment is a
 * guess.
 */
describe('enhancePaymentRequirements without a priced route', () => {
  const handMade: PaymentRequirements = {
    scheme: 'atum-escrow',
    network: SOURCE_NETWORK,
    asset: SOURCE_ASSET,
    amount: capOf(config.fulfillmentAmount),
    payTo: '',
    maxTimeoutSeconds: 60,
    extra: {},
  };

  /** Asserts `err` is the refusal of a base `parsePrice` did not price, naming its network. */
  const expectUnpriced = (err: unknown): void => {
    expect(expectConfigError(err, 'INVALID_CONFIG', SOURCE_NETWORK).message).toContain(
      'parsePrice',
    );
  };

  it('builds the configured fulfillment for exactly its cap from a base core shaped from parsePrice', async () => {
    const scheme = new AtumEscrowServerScheme(config);
    const enhanced = await pricedRequirement(scheme, atumEscrowPrice(config), SOURCE_NETWORK);
    expect(enhanced.amount).toBe(capOf(config.fulfillmentAmount));
    expect(atumOf(enhanced).fulfillmentAmount).toBe(config.fulfillmentAmount);
  });

  it('refuses a hand-made base at exactly the configured cap as INVALID_CONFIG naming the network and parsePrice', async () => {
    const err = await rejectionOf(
      new AtumEscrowServerScheme(config).enhancePaymentRequirements(handMade),
    );
    expectUnpriced(err);
  });

  it('refuses a hand-made base carrying a real atum block as INVALID_CONFIG naming the network and parsePrice', async () => {
    const scheme = new AtumEscrowServerScheme(config);
    const real = await pricedRequirement(scheme, atumEscrowPrice(config), SOURCE_NETWORK);
    const err = await rejectionOf(
      scheme.enhancePaymentRequirements({ ...handMade, extra: { atum: atumOf(real) } }),
    );
    expectUnpriced(err);
  });

  it('refuses a base built from a copy of the parsePrice result as INVALID_CONFIG naming the network and parsePrice', async () => {
    const scheme = new AtumEscrowServerScheme(config);
    // A copy keeps every field a reader can see and drops what parsePrice handed over beside them.
    const copy = { ...(await scheme.parsePrice(atumEscrowPrice(config), SOURCE_NETWORK)) };
    // Guards the premise: the copy still names the configured cap in the configured token.
    expect(copy.asset).toBe(SOURCE_ASSET);
    expect(copy.amount).toBe(capOf(config.fulfillmentAmount));
    const err = await rejectionOf(
      scheme.enhancePaymentRequirements({
        scheme: 'atum-escrow',
        network: SOURCE_NETWORK,
        amount: copy.amount,
        asset: copy.asset,
        payTo: '',
        maxTimeoutSeconds: 60,
        extra: { ...copy.extra },
      }),
    );
    expectUnpriced(err);
  });

  it('refuses a priced base whose amount is moved one atom off its cap as INVALID_CONFIG', async () => {
    const scheme = new AtumEscrowServerScheme(config);
    for (const price of [atumEscrowPrice(config), { asset: DEST_ASSET, amount: X1 }]) {
      const base = await pricedBase(scheme, price, SOURCE_NETWORK);
      const cap = BigInt(base.amount);
      for (const amount of [(cap + 1n).toString(), (cap - 1n).toString()]) {
        const err = await rejectionOf(scheme.enhancePaymentRequirements({ ...base, amount }));
        expectConfigError(err, 'INVALID_CONFIG');
      }
    }
  });

  it('refuses a hand-made base when the config has no default fulfillment, as INVALID_CONFIG naming the network and parsePrice', async () => {
    const err = await rejectionOf(
      new AtumEscrowServerScheme(noAmountConfig).enhancePaymentRequirements(handMade),
    );
    expectUnpriced(err);
  });

  it('builds a base core shaped from parsePrice with a route-level extra, for the default and for a per-route price', async () => {
    const scheme = new AtumEscrowServerScheme(config);
    const priced: ReadonlyArray<[price: Price, fulfillment: string]> = [
      [atumEscrowPrice(config), config.fulfillmentAmount],
      [{ asset: DEST_ASSET, amount: X1 }, X1],
    ];
    for (const [price, fulfillment] of priced) {
      const enhanced = await pricedRequirement(scheme, price, SOURCE_NETWORK, {
        extra: { note: 'route' },
      });
      expect(enhanced.amount, fulfillment).toBe(capOf(fulfillment));
      expect(atumOf(enhanced).fulfillmentAmount, fulfillment).toBe(fulfillment);
      expect((enhanced.extra as Record<string, unknown>).note, fulfillment).toBe('route');
    }
  });
});

/**
 * A source token with fewer decimals than the destination's floors many fulfillments to one cap,
 * so a base that reaches the requirement hook without what `parsePrice` handed over is ambiguous:
 * the hook must refuse it rather than publish the default fulfillment for a route priced at
 * another. A scheme wrapper that copies the parse result is the realistic way to lose it.
 */
describe('a per-route price whose cap equals the default cap', () => {
  const DEST_ASSET_18 = '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d';
  const fine: SingleTokenConfig & { fulfillmentAmount: string } = {
    ...config,
    destination: { ...config.destination, asset: DEST_ASSET_18, decimals: 18 },
    fulfillmentAmount: '10000000000000000000',
    markupBps: 300,
  };
  const X = '10000000000000000001';

  /** A scheme that delegates to `inner` but hands core a copy of each parse result. */
  function copyingWrapper(inner: AtumEscrowServerScheme): SchemeNetworkServer {
    // Not a returned literal: the 2.17 type has no payment flow fields, and would refuse them there.
    const wrapper = {
      scheme: inner.scheme,
      defaultAssetTransferMethod: inner.defaultAssetTransferMethod,
      paymentFlows: inner.paymentFlows,
      parsePrice: async (price: Price, network: Network) => ({
        ...(await inner.parsePrice(price, network)),
      }),
      enhancePaymentRequirements: (requirements: PaymentRequirements) =>
        inner.enhancePaymentRequirements(requirements),
    };
    return wrapper;
  }

  async function serverFor(scheme: SchemeNetworkServer): Promise<x402ResourceServer> {
    const server = new x402ResourceServer(localFacilitator()).register(SOURCE_NETWORK, scheme);
    await server.initialize();
    return server;
  }

  it('shares its cap with the default fulfillment', () => {
    // Guards the premise: distinct caps would let the amount alone tell the two routes apart.
    expect(X).not.toBe(fine.fulfillmentAmount);
    expect(capOf(X, fine)).toBe(capOf(fine.fulfillmentAmount, fine));
  });

  it('publishes the route’s own fulfillment through the scheme itself', async () => {
    const server = await serverFor(new AtumEscrowServerScheme(fine));
    const [accept] = await server.buildPaymentRequirementsFromOptions(
      routeOptions({ asset: DEST_ASSET_18, amount: X }),
      undefined,
    );
    expect(accept!.amount).toBe(capOf(X, fine));
    expect(atumOf(accept!).fulfillmentAmount).toBe(X);
  });

  it('refuses to build the route through a wrapper that copies the parse result, as INVALID_CONFIG', async () => {
    const server = await serverFor(copyingWrapper(new AtumEscrowServerScheme(fine)));
    const err = await rejectionOf(
      server.buildPaymentRequirementsFromOptions(
        routeOptions({ asset: DEST_ASSET_18, amount: X }),
        undefined,
      ),
    );
    expectConfigError(err, 'INVALID_CONFIG', SOURCE_NETWORK);
  });
});

describe('a per-route 402 is reproducible', () => {
  it('rebuilds the same 402 on the same server and on a fresh one from an equal config', async () => {
    const price = { asset: DEST_ASSET, amount: X1 };
    const server = await initializedServer();
    const first = await advertise(server, price);
    const second = await advertise(server, price);
    const fresh = await advertise(await initializedServer({ ...config }), price);

    expect(first.accepts[0]!.amount).toBe(capOf(X1));
    expect(second.accepts).toStrictEqual(first.accepts);
    expect(fresh.accepts).toStrictEqual(first.accepts);
  });

  it('carries a payment for a per-route 402 through match, verify and settle', async () => {
    const server = await initializedServer(noAmountConfig);
    const price = { asset: DEST_ASSET, amount: X2 };
    const advertised = await advertise(server, price);
    expect(advertised.accepts[0]!.amount).toBe(capOf(X2));

    const client = allowAnyAsset(new x402Client()).register(
      SOURCE_NETWORK,
      new AtumEscrowClientScheme({ signer: wallet, now: () => SIGNED_AT, trust }),
    );
    const payload = JSON.parse(
      JSON.stringify(await client.createPaymentPayload(advertised)),
    ) as PaymentPayload;
    const signed = (payload.payload as { paymentRequest: { fulfillment_amount: string } })
      .paymentRequest;
    expect(signed.fulfillment_amount).toBe(X2);

    // The merchant keeps nothing between requests: the paid request rebuilds the route's 402.
    const rebuilt = await advertise(server, price);
    const match = server.findMatchingRequirements(rebuilt.accepts, payload) as PaymentRequirements;
    expect(match).toBeDefined();

    const verified = await server.verifyPayment(payload, match);
    expect(verified.isValid, JSON.stringify(verified)).toBe(true);
    const settled = await server.settlePayment(payload, match);
    expect(settled.success, JSON.stringify(settled)).toBe(true);
  });
});

/**
 * The hook can only tie the base amount back to a fulfillment through the token that amount is
 * denominated in, so the token must be the configured source one: a priced base moved into some
 * other token is a different price, even at the same number of atoms.
 */
describe('enhancePaymentRequirements on a requirement in another token', () => {
  const scheme = new AtumEscrowServerScheme(config);
  const base = () => pricedBase(scheme, atumEscrowPrice(config), SOURCE_NETWORK);

  it('refuses the configured cap in a token the network does not configure as INVALID_CONFIG naming the network', async () => {
    const err = await rejectionOf(
      scheme.enhancePaymentRequirements({ ...(await base()), asset: UNCONFIGURED_TOKEN }),
    );
    expectConfigError(err, 'INVALID_CONFIG', SOURCE_NETWORK);
  });

  it('accepts the configured source token spelled in another letter case', async () => {
    const lower = SOURCE_ASSET.toLowerCase();
    // Guards the premise: an already-lowercase configured address would make this vacuous.
    expect(lower).not.toBe(SOURCE_ASSET);
    const priced = await base();
    // Guards the premise: the alteration below is what changes the spelling.
    expect(priced.asset).toBe(SOURCE_ASSET);
    const enhanced = await scheme.enhancePaymentRequirements({ ...priced, asset: lower });
    expect(atumOf(enhanced).fulfillmentAmount).toBe(config.fulfillmentAmount);
  });
});

/**
 * Core rebuilds the 402 on the paid request and matches the payer's echo against it, so a built
 * requirement must hold nothing a JSON round trip drops. Each layer is compared with a fixed key
 * list rather than with another requirement built the same way, which would share any defect.
 */
describe('a built requirement carries no hidden state', () => {
  const expectNoSymbols = (requirement: PaymentRequirements): void => {
    expect(Object.getOwnPropertySymbols(requirement)).toEqual([]);
    expect(Object.getOwnPropertySymbols(requirement.extra)).toEqual([]);
  };

  const priced: ReadonlyArray<[label: string, price: Price, fulfillment: string]> = [
    ['a per-route price', { asset: DEST_ASSET, amount: X1 }, X1],
    ['atumEscrowPrice with the default', atumEscrowPrice(config), config.fulfillmentAmount],
  ];

  for (const [label, price, fulfillment] of priced) {
    it(`builds ${label} through the resource server with only the atum key in extra`, async () => {
      const server = await initializedServer();
      const [fromOptions] = await server.buildPaymentRequirementsFromOptions(
        routeOptions(price),
        undefined,
      );
      const [direct] = await server.buildPaymentRequirements({
        scheme: 'atum-escrow',
        network: SOURCE_NETWORK,
        payTo: '',
        price,
        maxTimeoutSeconds: 60,
      });
      for (const requirement of [fromOptions!, direct!]) {
        expect(Reflect.ownKeys(requirement.extra)).toEqual(['atum']);
        expectNoSymbols(requirement);
        expect(atumOf(requirement).fulfillmentAmount).toBe(fulfillment);
      }
    });

    it(`builds ${label} with a route-level extra holding only atum and the route's own keys`, async () => {
      const server = await initializedServer();
      const [requirement] = await server.buildPaymentRequirementsFromOptions(
        routeOptions(price, { note: 'route' }),
        undefined,
      );
      expectNoSymbols(requirement!);
      // Key order follows core's merge, which is not part of the contract; the key set is.
      expect(Reflect.ownKeys(requirement!.extra).map(String).sort()).toEqual(['atum', 'note']);
      expect(atumOf(requirement!).fulfillmentAmount).toBe(fulfillment);
    });

    it(`builds ${label} through parsePrice then enhancePaymentRequirements by hand with no hidden state`, async () => {
      const scheme = new AtumEscrowServerScheme(config);
      const parsed = await scheme.parsePrice(price, SOURCE_NETWORK);
      const base: PaymentRequirements = {
        scheme: 'atum-escrow',
        network: SOURCE_NETWORK,
        asset: parsed.asset,
        amount: parsed.amount,
        payTo: '',
        maxTimeoutSeconds: 300,
        extra: { ...parsed.extra },
      };
      const requirement = await scheme.enhancePaymentRequirements(base);
      expect(Reflect.ownKeys(requirement.extra)).toEqual(['atum']);
      expectNoSymbols(requirement);
      expect(atumOf(requirement).fulfillmentAmount).toBe(fulfillment);
    });

    it(`parses ${label} to exactly the source asset and the cap, with nothing else`, async () => {
      const parsed = await new AtumEscrowServerScheme(config).parsePrice(price, SOURCE_NETWORK);
      expect(Object.keys(parsed).sort()).toEqual(['amount', 'asset']);
      expect(JSON.stringify(parsed)).toBe(
        JSON.stringify({ asset: SOURCE_ASSET, amount: capOf(fulfillment) }),
      );
    });
  }
});

/**
 * Zero pays the merchant nothing while still opening an escrow, so a route cannot price itself at
 * zero; only a config that deliberately defaults to zero may publish it, through its own default.
 */
describe('a per-route price of zero', () => {
  for (const [label, serverConfig] of [
    ['with a default fulfillment configured', config],
    ['with no default fulfillment configured', noAmountConfig],
  ] as const) {
    it(`refuses a zero amount as PRICE_CONFLICT naming the network, ${label}`, async () => {
      const err = await rejectionOf(
        new AtumEscrowServerScheme(serverConfig).parsePrice(
          { asset: DEST_ASSET, amount: '0' },
          SOURCE_NETWORK,
        ),
      );
      expectConfigError(err, 'PRICE_CONFLICT', SOURCE_NETWORK);
    });
  }

  it('prices a config whose default fulfillment is zero at that default', async () => {
    const zeroDefault: AtumEscrowServerConfig = { ...config, fulfillmentAmount: '0' };
    const scheme = new AtumEscrowServerScheme(zeroDefault);
    const { asset, amount } = await scheme.parsePrice(atumEscrowPrice(zeroDefault), SOURCE_NETWORK);
    expect(asset).toBe(SOURCE_ASSET);
    expect(amount).toBe(capOf('0'));
  });
});

/**
 * `atumEscrowPrice` runs where the merchant declares its routes, so an option that could never
 * price a route is refused there, at boot, rather than on the first request for it.
 */
describe('atumEscrowPrice validating its options', () => {
  const badAmounts: ReadonlyArray<[label: string, amount: unknown]> = [
    ['an empty amount', ''],
    ['zero', '0'],
    ['a leading zero', '01'],
    ['a fractional amount', '1.5'],
    ['a negative amount', '-1'],
    ['an exponent amount', '1e6'],
    ['leading whitespace', ' 1'],
    ['a number', 5000000],
  ];
  for (const [label, amount] of badAmounts) {
    it(`throws INVALID_CONFIG, synchronously, for a fulfillmentAmount option that is ${label}`, () => {
      const err = thrownBy(() => atumEscrowPrice(config, { fulfillmentAmount: amount as string }));
      expectConfigError(err, 'INVALID_CONFIG');
    });
  }

  const badSources: ReadonlyArray<[label: string, sourceAsset: unknown]> = [
    ['an empty string', ''],
    ['a number', 5],
  ];
  for (const [label, sourceAsset] of badSources) {
    it(`throws INVALID_CONFIG, synchronously, for a sourceAsset option that is ${label}`, () => {
      const err = thrownBy(() =>
        atumEscrowPrice(config, { fulfillmentAmount: X1, sourceAsset: sourceAsset as string }),
      );
      expectConfigError(err, 'INVALID_CONFIG');
    });
  }

  it('returns a config default spelled with a leading zero verbatim when called without options', () => {
    const zeroPadded: AtumEscrowServerConfig = { ...config, fulfillmentAmount: '010000000' };
    expect(atumEscrowPrice(zeroPadded)).toStrictEqual({ asset: DEST_ASSET, amount: '010000000' });
  });

  it('returns both valid options unchanged', () => {
    expect(
      atumEscrowPrice(config, { fulfillmentAmount: X2, sourceAsset: SOURCE_ASSET }),
    ).toStrictEqual({
      asset: DEST_ASSET,
      amount: X2,
      extra: { sourceAsset: SOURCE_ASSET },
    });
  });
});
