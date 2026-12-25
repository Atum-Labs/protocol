/**
 * One config whose source chains have different reserver, releaser and verifier endpoint.
 *
 * These belong to the source chain, and payers refuse a 402 that names another chain's. Each source
 * may therefore set its own, and one that does not uses the config's. The payments run through the
 * real `@x402/core` classes, from one scheme registered once, to a payer and a facilitator that
 * trust different addresses on each chain.
 */
import { describe, it, expect } from 'vitest';
import { ethers } from 'ethers';
import { x402Facilitator } from '@x402/core/facilitator';
import { x402ResourceServer, type FacilitatorClient } from '@x402/core/server';
import type { Network, PaymentPayload, PaymentRequirements } from '@x402/core/types';
import {
  AtumEscrowServerScheme,
  atumEscrowPrice,
  registerAtumEscrowScheme,
  type AtumEscrowServerConfig,
} from './index';
import { expectConfigError, httpRequest, payerClient, rejectionOf, thrownBy } from './test-support';
import {
  AtumEscrowClientScheme,
  AtumEscrowTrustError,
  type TrustResolver,
  type TrustedRoles,
} from '../client';
import { AtumEscrowFacilitatorScheme } from '../facilitator';
import { withPaymentIdentifier } from '../payment-identifier';

const BASE: Network = 'eip155:8453';
const OPTIMISM: Network = 'eip155:10';
const DEST: Network = 'eip155:42161';
const PROXY = '0x5FbDB2315678afecb367f032d93F642f64180aa3';

const BASE_ROLES = {
  reserver: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  releaser: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  fulfillmentVerifierEndpoint: 'https://verifier-base.example',
};
const OPTIMISM_ROLES = {
  reserver: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
  releaser: '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc',
  fulfillmentVerifierEndpoint: 'https://verifier-optimism.example',
};
const BASE_SOURCE = {
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  escrow: '0x938deF3968f2227dD44Dbd270C491F6CAC1F2e33',
  symbol: 'USDC',
  decimals: 6,
};
const OPTIMISM_SOURCE = {
  asset: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
  escrow: '0x976EA74026E726554dB657fA54763abd0C3a0aa9',
  symbol: 'USDC',
  decimals: 6,
};

/** Base uses the config's own values; `optimismRoles` are what the Optimism source sets itself. */
function configWith(optimismRoles: Partial<typeof OPTIMISM_ROLES>): AtumEscrowServerConfig {
  return {
    destination: {
      network: DEST,
      asset: '0x52e52f345139e57b87d288c9ea794bb3fbe591c3',
      address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      symbol: 'USDC',
      decimals: 6,
    },
    fulfillmentAmount: '10000000',
    markupBps: 300,
    fulfillmentProxy: PROXY,
    ...BASE_ROLES,
    quoteDeadlineSeconds: 20,
    fulfillmentDeadlineSeconds: 300,
    sources: { [BASE]: BASE_SOURCE, [OPTIMISM]: { ...OPTIMISM_SOURCE, ...optimismRoles } },
  };
}

/** What each chain's `GET /v1/defaults` would vouch for. */
const TRUSTED: Record<string, TrustedRoles> = {
  [BASE]: {
    escrowContract: BASE_SOURCE.escrow,
    quoteSelector: BASE_ROLES.reserver,
    fulfillmentVerifierAccount: BASE_ROLES.releaser,
    fulfillmentProxy: PROXY,
    tokens: [{ symbol: 'USDC', address: BASE_SOURCE.asset, decimals: 6 }],
  },
  [OPTIMISM]: {
    escrowContract: OPTIMISM_SOURCE.escrow,
    quoteSelector: OPTIMISM_ROLES.reserver,
    fulfillmentVerifierAccount: OPTIMISM_ROLES.releaser,
    fulfillmentProxy: PROXY,
    tokens: [{ symbol: 'USDC', address: OPTIMISM_SOURCE.asset, decimals: 6 }],
  },
  [DEST]: {
    escrowContract: BASE_SOURCE.escrow,
    quoteSelector: BASE_ROLES.reserver,
    fulfillmentVerifierAccount: BASE_ROLES.releaser,
    fulfillmentProxy: PROXY,
    tokens: [
      { symbol: 'USDC', address: '0x52e52f345139e57b87d288c9ea794bb3fbe591c3', decimals: 6 },
    ],
  },
};
const trust: TrustResolver = async (network) => TRUSTED[network]!;

// Well-known anvil account #0, a throwaway dev key.
const wallet = new ethers.Wallet(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);

/** One scheme registered once, behind a facilitator that serves both source chains. */
async function merchant(config: AtumEscrowServerConfig): Promise<x402ResourceServer> {
  const facilitator = new x402Facilitator().register(
    [BASE, OPTIMISM],
    new AtumEscrowFacilitatorScheme({
      submitter: { submit: async () => ({ payment_id: 'pay_abc', status: 'completed' }) as never },
      now: () => Date.parse('2026-07-08T12:00:10Z'),
      trust,
    }),
  );
  const client: FacilitatorClient = {
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => facilitator.settle(payload, requirements),
    getSupported: async () => facilitator.getSupported() as never,
  };
  const server = registerAtumEscrowScheme(new x402ResourceServer(client), config);
  await server.initialize();
  return server;
}

/** The 402 for a route that offers `network` only. */
async function offer(server: x402ResourceServer, config: AtumEscrowServerConfig, network: Network) {
  const url = 'https://api.example.com/report';
  return server.createPaymentRequiredResponse(
    await server.buildPaymentRequirementsFromOptions(
      [{ scheme: 'atum-escrow', network, payTo: '', price: atumEscrowPrice(config) }],
      undefined,
    ),
    { url },
    undefined,
    undefined,
    httpRequest(url),
  );
}

async function pay(
  required: Awaited<ReturnType<typeof offer>>,
  network: Network,
): Promise<PaymentPayload> {
  const scheme = new AtumEscrowClientScheme({
    signer: wallet,
    now: () => Date.parse('2026-07-08T12:00:00Z'),
    trust,
  });
  return payerClient(scheme, network).createPaymentPayload(
    withPaymentIdentifier(required, 'order-4711'),
  );
}

const atumOf = (r: PaymentRequirements) => (r.extra as { atum: Record<string, unknown> }).atum;

describe('source chains with their own role addresses in one config', () => {
  it.each([
    ['the config values for a source that sets none', BASE, BASE_ROLES],
    ["a source's own values", OPTIMISM, OPTIMISM_ROLES],
  ] as const)('publishes %s, and the payment verifies', async (_label, network, roles) => {
    const config = configWith(OPTIMISM_ROLES);
    const server = await merchant(config);
    const required = await offer(server, config, network);
    expect(atumOf(required.accepts[0]!)).toMatchObject(roles);

    const payment = await pay(required, network);
    const verified = await server.verifyPayment(payment, required.accepts[0]!);
    expect(verified.isValid, JSON.stringify(verified)).toBe(true);
  });

  it.each(['reserver', 'releaser', 'fulfillmentVerifierEndpoint'] as const)(
    'uses the config value for %s alone when the source leaves only that out',
    async (field) => {
      const { [field]: _omitted, ...rest } = OPTIMISM_ROLES;
      const config = configWith(rest);
      const required = await offer(await merchant(config), config, OPTIMISM);
      expect(atumOf(required.accepts[0]!)).toMatchObject({ ...rest, [field]: BASE_ROLES[field] });
    },
  );

  it.each([
    ['reserver', 'UNTRUSTED_RESERVER'],
    ['releaser', 'UNTRUSTED_RELEASER'],
  ] as const)("is refused by payers with another chain's %s", async (field, code) => {
    const { [field]: _omitted, ...rest } = OPTIMISM_ROLES;
    const config = configWith(rest);
    const required = await offer(await merchant(config), config, OPTIMISM);
    const err = await rejectionOf(pay(required, OPTIMISM));
    expect(err).toBeInstanceOf(AtumEscrowTrustError);
    expect((err as AtumEscrowTrustError).code).toBe(code);
  });

  it.each(['reserver', 'releaser', 'fulfillmentVerifierEndpoint'] as const)(
    'refuses a malformed %s on a source at construction, naming it',
    (field) => {
      const err = thrownBy(
        () => new AtumEscrowServerScheme(configWith({ ...OPTIMISM_ROLES, [field]: '' })),
      );
      expect(expectConfigError(err, 'INVALID_CONFIG').message).toContain(field);
    },
  );
});
