/**
 * The payer's own spend controls, which `x402Client` applies from `@x402/core` 2.23 on.
 *
 * The scheme names no default assets, so the client refuses every token until the payer allows it,
 * and then holds each payment to the limit the payer set. Every refusal must come before anything
 * is signed: the signature is what lets the escrow take the funds. The controls are `@x402/core`'s
 * own code; these tests pin the behaviour the README tells payers to rely on.
 */
import { describe, it, expect, vi } from 'vitest';
import { ethers } from 'ethers';
import { x402Client } from '@x402/core/client';
import type { PaymentRequired } from '@x402/core/types';
import { AtumEscrowServerScheme, atumEscrowPrice, type AtumEscrowServerConfig } from '../server';
import {
  paymentRequiredFor,
  rejectionOf,
  x402AtLeast,
  type SpendControlledClient,
} from '../server/test-support';
import { withPaymentIdentifier } from '../payment-identifier';
import { AtumEscrowClientScheme, type TrustedRoles } from './index';

const SOURCE_NETWORK = 'eip155:8453';
const SOURCE_ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const OTHER_ASSET = '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2';
const DEST_NETWORK = 'eip155:42161';
const DEST_ASSET = '0x52e52f345139e57b87d288c9ea794bb3fbe591c3';

const ROLES: Omit<TrustedRoles, 'tokens'> = {
  escrowContract: '0x938deF3968f2227dD44Dbd270C491F6CAC1F2e33',
  quoteSelector: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  fulfillmentVerifierAccount: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  fulfillmentProxy: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
};

const serverConfig: AtumEscrowServerConfig = {
  destination: {
    network: DEST_NETWORK,
    asset: DEST_ASSET,
    address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    symbol: 'USDC',
    decimals: 6,
  },
  fulfillmentAmount: '10000000',
  markupBps: 300,
  fulfillmentProxy: ROLES.fulfillmentProxy,
  reserver: ROLES.quoteSelector,
  releaser: ROLES.fulfillmentVerifierAccount,
  fulfillmentVerifierEndpoint: 'https://verifier.example',
  quoteDeadlineSeconds: 20,
  fulfillmentDeadlineSeconds: 300,
  sources: {
    [SOURCE_NETWORK]: {
      asset: SOURCE_ASSET,
      escrow: ROLES.escrowContract,
      symbol: 'USDC',
      decimals: 6,
    },
  },
};

/** What the 402 asks the payer to authorize: 10 USDC to the merchant plus the 3% markup. */
const AMOUNT = 10_300_000n;

async function offer(): Promise<PaymentRequired> {
  const { paymentRequired } = await paymentRequiredFor(
    new AtumEscrowServerScheme(serverConfig),
    SOURCE_NETWORK,
    atumEscrowPrice(serverConfig),
    'https://api.example.com/report',
  );
  expect(paymentRequired.accepts[0]!.amount).toBe(AMOUNT.toString());
  return withPaymentIdentifier(paymentRequired, 'order-4711');
}

type AllowedAssets = Parameters<SpendControlledClient['setSpendControls']>[0]['allowedAssets'];

/** A payer on an untouched `x402Client`, or on one that allows `allowedAssets`. */
function payer(allowedAssets?: AllowedAssets) {
  // Well-known anvil account #0, a throwaway dev key.
  const wallet = new ethers.Wallet(
    '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  );
  const sign = vi.spyOn(wallet, 'signTypedData');
  const client = new x402Client().register(
    SOURCE_NETWORK,
    new AtumEscrowClientScheme({
      signer: wallet,
      now: () => Date.parse('2026-07-08T12:00:00Z'),
      trust: async (network) => ({
        ...ROLES,
        tokens: [
          {
            symbol: 'USDC',
            address: network === SOURCE_NETWORK ? SOURCE_ASSET : DEST_ASSET,
            decimals: 6,
          },
        ],
      }),
    }),
  );
  if (allowedAssets !== undefined) {
    (client as unknown as SpendControlledClient).setSpendControls({ allowedAssets });
  }
  return { client, sign };
}

const allow = (asset: string, maxAmountPerPayment?: bigint): AllowedAssets => [
  {
    network: SOURCE_NETWORK,
    asset,
    ...(maxAmountPerPayment === undefined
      ? {}
      : { maxAmountPerPayment: maxAmountPerPayment.toString() }),
  },
];

describe.runIf(x402AtLeast(23))("the payer's spend controls", () => {
  it.each([
    ['on a client with no controls set', undefined],
    ['when only another token is allowed', allow(OTHER_ASSET)],
  ] as const)(
    'signs nothing for a token the payer has not allowed, %s',
    async (_label, allowedAssets) => {
      const { client, sign } = payer(allowedAssets);
      const err = await rejectionOf(client.createPaymentPayload(await offer()));
      expect(String(err)).toContain(
        'only default assets or entries in spendControls.allowedAssets are allowed',
      );
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it('pays with a token the payer allowed', async () => {
    const { client, sign } = payer(allow(SOURCE_ASSET));
    const payment = await client.createPaymentPayload(await offer());
    expect(payment.accepted.asset).toBe(SOURCE_ASSET);
    expect(sign).toHaveBeenCalled();
  });

  it("signs nothing above the payer's cap", async () => {
    const { client, sign } = payer(allow(SOURCE_ASSET, AMOUNT - 1n));
    const err = await rejectionOf(client.createPaymentPayload(await offer()));
    expect(String(err)).toContain('maxAmountPerPayment');
    expect(sign).not.toHaveBeenCalled();
  });

  it("pays at exactly the payer's cap", async () => {
    const { client, sign } = payer(allow(SOURCE_ASSET, AMOUNT));
    const payment = await client.createPaymentPayload(await offer());
    expect(payment.accepted.amount).toBe(AMOUNT.toString());
    expect(sign).toHaveBeenCalled();
  });
});

describe("the payer's own limits in a policy", () => {
  /** The policy the README gives payers on releases that have no spend controls. */
  function limited(limits: { network: string; asset: string; max: bigint }[]) {
    const { client, sign } = payer(x402AtLeast(23) ? true : undefined);
    client.registerPolicy((_version, options) =>
      options.filter((option) =>
        limits.some(
          (limit) =>
            limit.network === option.network &&
            limit.asset.toLowerCase() === option.asset.toLowerCase() &&
            BigInt(option.amount) <= limit.max,
        ),
      ),
    );
    return { client, sign };
  }

  it.each([
    ['above the limit', { network: SOURCE_NETWORK, asset: SOURCE_ASSET, max: AMOUNT - 1n }],
    ['in a token not listed', { network: SOURCE_NETWORK, asset: OTHER_ASSET, max: AMOUNT }],
    ['on a network not listed', { network: DEST_NETWORK, asset: SOURCE_ASSET, max: AMOUNT }],
  ])('sign nothing for a payment %s', async (_label, limit) => {
    const { client, sign } = limited([limit]);
    const err = await rejectionOf(client.createPaymentPayload(await offer()));
    expect(String(err)).toContain('filtered out by policies');
    expect(sign).not.toHaveBeenCalled();
  });

  it('pay at exactly the limit', async () => {
    const { client, sign } = limited([
      { network: SOURCE_NETWORK, asset: SOURCE_ASSET.toLowerCase(), max: AMOUNT },
    ]);
    const payment = await client.createPaymentPayload(await offer());
    expect(payment.accepted.amount).toBe(AMOUNT.toString());
    expect(sign).toHaveBeenCalled();
  });
});
