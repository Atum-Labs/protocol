// The direct-deposit awards this SDK builds, frozen in
// PaymentRequest/v1/conformance/direct-deposit-award-vectors.json for the Go derivation and reserve
// verifier to check. This suite fails when the SDK builds anything else; REGEN_VECTORS=1 rewrites
// the file.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ethers } from 'ethers';

import { verifyReserveAuth } from '@atum-labs/payment-request-sender-auth';
import type { ReserveAuthExpectations } from '@atum-labs/payment-request-sender-auth';
import { PaymentGatewayClient, createSenderSigner } from './index';
import type { AwardedQuote, AwardRequest, ChainDefaults, CreateQuoteRequest } from './index';
import { startFakeGateway } from './test-support/fake-gateway';
import { signedQuoteFor } from './test-support/quotes';

const VECTORS_PATH = resolve(
  __dirname,
  '../../../../../../../declarations/PaymentRequest/v1/conformance/direct-deposit-award-vectors.json',
);

const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const CHAIN = 'eip155:1';
const evmAccount = (byte: string) => '0x' + byte.repeat(20);
const depositor = new ethers.Wallet(ethers.id('direct-deposit-award depositor'));
const selector = new ethers.Wallet(ethers.id('direct-deposit-award selector'));
const CONTRACT_DEPOSITOR = '0x5afe00000000000000000000000000000000c0de';

const DEFAULTS: ChainDefaults = {
  escrowContract: evmAccount('e5'),
  quoteSelector: evmAccount('3a'),
  fulfillmentVerifierAccount: evmAccount('44'),
  fulfillmentVerifierEndpoint: 'https://verifier.example',
  fulfillmentProxy: evmAccount('22'),
  directDepositRequestHashVersion: 2,
};

interface DirectDepositAwardVector {
  name: string;
  quoteRequest: CreateQuoteRequest;
  quote: AwardedQuote;
  /** What the payer passes to directDeposit. */
  deposit: {
    token: string;
    amount: string;
    nonce: string;
    depositRequestHash: string;
    destination: string;
    reserver: string;
    releaser: string;
  };
  award: AwardRequest;
  paymentId: string;
  reserveExpected: ReserveAuthExpectations;
}

interface DirectDepositAwardVectors {
  _comment: string;
  vectors: DirectDepositAwardVector[];
}

const COMMENT =
  'Awards of a direct deposit built by payment-gateway-client: the quote request, the ' +
  "settler's signed quote, the deposit prepareQuoteDeposit returns, the award body, which carries " +
  'no sender_auth, the payment id and the reserve witness a verifier expects. The depositor row ' +
  'selects its own quote, below its max_source_amount; the contract-depositor row names another ' +
  'account as quote_selector and an escrow of its own, and no max_source_amount. Read by the sender-auth Go suite. Regenerate: REGEN_VECTORS=1 pnpm ' +
  '--filter @atum-labs/payment-gateway-client exec jest src/direct-deposit-award-vectors.test.ts';

async function buildVector(
  client: PaymentGatewayClient,
  row: {
    name: string;
    account: string;
    reserver: ethers.Wallet;
    escrow: string;
    nonce: string;
    maxSourceAmount?: string;
  },
): Promise<DirectDepositAwardVector> {
  const source = { ...DEFAULTS, escrowContract: row.escrow };
  const quoteRequest = await client.prepareQuoteRequest({
    depositor: row.account,
    fulfillmentAmount: '98000000',
    sourceAsset: `${CHAIN}/erc20:0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`,
    destinationAccount: evmAccount('77'),
    destinationAsset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    maxSourceAmount: row.maxSourceAmount,
    requestId: `qr-direct-${row.name}`,
    quoteSelector: row.reserver.address,
    fulfillmentDeadlineSeconds: 3600,
    directDeposit: { depositNonce: row.nonce, fulfill: 'settler' },
    resolvedDefaults: { source, destination: { fulfillmentProxy: DEFAULTS.fulfillmentProxy } },
  });
  const quote = await signedQuoteFor(quoteRequest, { sourceAmount: '99000000' });
  const chosen = {
    quoteRequestId: `qr_direct_${row.name.replace(/-/g, '_')}`,
    quoteRequest,
    quote,
    resolvedDefaults: source,
  };
  const { deposit } = await client.prepareQuoteDeposit(chosen);
  const { request, paymentId } = await client.awardQuote({
    ...chosen,
    requestId: `award-direct-${row.name}`,
    selectorSigner: createSenderSigner(CHAIN, { privateKey: row.reserver.privateKey }),
  });

  const fq = quote.fulfillment_quote as { settler_address: string; source_amount: string };
  const reserveExpected: ReserveAuthExpectations = {
    network: CHAIN,
    escrowContract: row.escrow,
    depositId: deposit.depositId,
    quoteHash: quote.quote_id,
    settler: fq.settler_address,
    sourceAmount: fq.source_amount,
    reserver: row.reserver.address,
  };
  const verdict = await verifyReserveAuth(request.reserve_auth!, reserveExpected);
  if (verdict.reason !== 'verified') {
    throw new Error(`${row.name}: the SDK's own reserve does not verify: ${verdict.detail}`);
  }
  const { token, amount, nonce, depositWitness } = deposit.input;
  return {
    name: row.name,
    quoteRequest,
    quote,
    deposit: {
      token,
      amount: amount.toString(),
      nonce: nonce.toString(),
      depositRequestHash: depositWitness.depositRequestHash,
      destination: depositWitness.destination,
      reserver: depositWitness.reserver,
      releaser: depositWitness.releaser,
    },
    award: request,
    paymentId,
    reserveExpected,
  };
}

async function buildVectors(): Promise<DirectDepositAwardVectors> {
  const gateway = await startFakeGateway();
  try {
    const client = new PaymentGatewayClient({ BASE: gateway.url });
    const vectors = [
      await buildVector(client, {
        name: 'depositor',
        account: depositor.address,
        reserver: depositor,
        escrow: DEFAULTS.escrowContract,
        nonce: '1780272000001',
        maxSourceAmount: '100000000',
      }),
      await buildVector(client, {
        name: 'contract-depositor',
        account: CONTRACT_DEPOSITOR,
        reserver: selector,
        escrow: evmAccount('e6'),
        nonce: ((1n << 256n) - 1n).toString(),
      }),
    ];
    // Through JSON, so absent members compare as the file holds them.
    return JSON.parse(JSON.stringify({ _comment: COMMENT, vectors })) as DirectDepositAwardVectors;
  } finally {
    await gateway.close();
  }
}

describe('direct-deposit award vectors', () => {
  let built: DirectDepositAwardVectors;

  beforeAll(async () => {
    // Only Date is faked: the fake gateway still needs real timers and I/O.
    jest.useFakeTimers({
      now: NOW,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    built = await buildVectors();
    if (process.env.REGEN_VECTORS === '1') {
      writeFileSync(VECTORS_PATH, JSON.stringify(built, null, 2) + '\n');
    }
  });

  afterAll(() => {
    jest.useRealTimers();
  });

  it('the committed file is what the SDK builds today', () => {
    const committed = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as DirectDepositAwardVectors;
    expect(committed).toEqual(built);
  });

  it('no award carries sender_auth, and each pays with the deposit it was prepared for', () => {
    for (const v of built.vectors) {
      expect('sender_auth' in v.award).toBe(false);
      expect(v.paymentId).toBe(v.reserveExpected.depositId);
      expect(v.deposit.amount).toBe(v.reserveExpected.sourceAmount);
    }
  });
});
