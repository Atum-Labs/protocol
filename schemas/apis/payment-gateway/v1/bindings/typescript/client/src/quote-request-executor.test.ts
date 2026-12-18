// prepareQuoteRequest with `executor`: a quote request awarded with a Permit2 deposit that names who
// performs each leg, as preparePaymentRequest does. Exercises the REAL shared validator and the
// award's depositRequestHash v2 commitment.
import { ethers } from 'ethers';

import { verifyPaymentRequestJSON } from '@atum-labs/payment-request-sender-auth';
import {
  PaymentGatewayClient,
  PaymentRequestError,
  UnsupportedDestinationAssetError,
  createSenderSigner,
} from './index';
import type { CreateQuoteRequest } from './index';
import type { ChainDefaults } from './chain-adapters';
import { startFakeGateway, type FakeGateway } from './test-support/fake-gateway';
import { quoteFor } from './test-support/quotes';

const evmAccount = (byte: string) => '0x' + byte.repeat(20);

const SOURCE_ASSET = 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
/** USDC on Base, which implements EIP-3009. */
const EIP3009_DESTINATION = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
/** A Base token that is not on the EIP-3009 list. */
const OTHER_DESTINATION = `eip155:8453/erc20:${evmAccount('88')}`;
const ORIGINATOR_PROXY = evmAccount('99');
const ORIGINATOR_FULFILL = {
  deposit: 'settler' as const,
  reserve: 'settler' as const,
  fulfill: 'originator' as const,
};
const NOW_MS = Date.parse('2035-01-01T00:00:00.000Z');

const depositorWallet = new ethers.Wallet(ethers.id('quote-request-executor depositor'));

const sourceDefaults: ChainDefaults = {
  escrowContract: evmAccount('11'),
  fulfillmentProxy: evmAccount('22'),
  quoteSelector: evmAccount('33'),
  fulfillmentVerifierAccount: evmAccount('44'),
  fulfillmentVerifierEndpoint: 'https://verifier.example',
};

/** A client whose fetch throws: proves a refusal comes before any network call. */
class NoFetchClient extends PaymentGatewayClient {
  async fetchChainDefaults(): Promise<ChainDefaults> {
    throw new Error('fetchChainDefaults must not be called');
  }
}

function params() {
  return {
    depositor: depositorWallet.address,
    fulfillmentAmount: '98000',
    sourceAsset: SOURCE_ASSET,
    destinationAccount: evmAccount('77'),
    destinationAsset: EIP3009_DESTINATION,
    maxSourceAmount: '100000',
    requestId: 'qr-originator-fulfill',
  };
}

function offline() {
  return {
    resolvedDefaults: {
      source: sourceDefaults,
      destination: { fulfillmentProxy: ORIGINATOR_PROXY },
    },
  };
}

const prepare = (extra: Record<string, unknown> = {}): Promise<CreateQuoteRequest> =>
  new NoFetchClient().prepareQuoteRequest({ ...params(), ...offline(), ...extra });

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('prepareQuoteRequest executor', () => {
  it('puts an originator fulfill on the quote request as given, with the named proxy', async () => {
    const quoteRequest = await prepare({ executor: ORIGINATOR_FULFILL });

    expect(quoteRequest.executor).toEqual(ORIGINATOR_FULFILL);
    expect(quoteRequest.fulfillment_proxy).toBe(ORIGINATOR_PROXY);
    expect(quoteRequest).not.toHaveProperty('deposit_nonce');
  });

  it('leaves an ordinary quote request unchanged', async () => {
    const ordinary = await prepare();
    const { executor, ...rest } = await prepare({ executor: ORIGINATOR_FULFILL });

    // The keys a quote request carried before executor existed, in order: none added.
    expect(Object.keys(ordinary)).toEqual([
      'version',
      'request_id',
      'source',
      'destination',
      'fulfillment_amount',
      'max_source_amount',
      'quote_deadline',
      'fulfillment_deadline',
      'escrow_contract_address',
      'quote_selector',
      'fulfillment_verifier',
      'fulfillment_proxy',
    ]);
    expect(executor).toEqual(ORIGINATOR_FULFILL);
    expect(JSON.stringify(rest)).toBe(JSON.stringify(ordinary));
  });

  it('refuses an originator fulfill to a destination without EIP-3009', async () => {
    const attempt = prepare({ executor: ORIGINATOR_FULFILL, destinationAsset: OTHER_DESTINATION });

    await expect(attempt).rejects.toBeInstanceOf(UnsupportedDestinationAssetError);
    await expect(attempt).rejects.toBeInstanceOf(PaymentRequestError);
  });

  it.each([
    ['the string form', 'originator' as const],
    ['the split form', { ...ORIGINATOR_FULFILL, deposit: 'originator' as const }],
  ])(
    'refuses %s of an originator deposit before any network call, pointing at directDeposit',
    async (_label, executor) => {
      await expect(
        new NoFetchClient().prepareQuoteRequest({ ...params(), executor }),
      ).rejects.toThrow(/originator-executed deposit use directDeposit/);
    },
  );

  it.each([
    ['an originator fulfill', { ...ORIGINATOR_FULFILL, reserve: 'originator' }],
    ['a settler fulfill', { ...ORIGINATOR_FULFILL, fulfill: 'settler', reserve: 'originator' }],
    ['no reserve', { deposit: 'settler', fulfill: 'originator' }],
  ])('refuses %s without a settler reserve before any network call', async (_label, executor) => {
    await expect(
      new NoFetchClient().prepareQuoteRequest({
        ...params(),
        executor: executor as CreateQuoteRequest['executor'],
      }),
    ).rejects.toThrow(/prepareQuoteRequest with executor needs reserve 'settler'/);
  });

  it('refuses an originator deposit and reserve as an originator deposit, pointing at directDeposit', async () => {
    await expect(
      new NoFetchClient().prepareQuoteRequest({
        ...params(),
        executor: { deposit: 'originator', reserve: 'originator', fulfill: 'settler' },
      }),
    ).rejects.toThrow(/originator-executed deposit use directDeposit/);
  });

  it('refuses executor together with directDeposit before any network call', async () => {
    await expect(
      new NoFetchClient().prepareQuoteRequest({
        ...params(),
        quoteSelector: evmAccount('66'),
        executor: ORIGINATOR_FULFILL,
        directDeposit: { depositNonce: '7', fulfill: 'originator' },
      }),
    ).rejects.toThrow(/executor or directDeposit, not both/);
  });
});

describe('awardQuote on a quote request with an originator fulfill', () => {
  let gateway: FakeGateway;

  afterEach(async () => {
    await gateway?.close();
  });

  it('awards it with a Permit2 deposit whose depositRequestHash v2 commits the executor', async () => {
    jest.restoreAllMocks();
    gateway = await startFakeGateway({
      responders: {
        'GET /v1/defaults': (req) => ({
          body: {
            chain_id: req.query.chain_id,
            escrow_contract: sourceDefaults.escrowContract,
            quote_selector: sourceDefaults.quoteSelector,
            fulfillment_verifier: {
              account: sourceDefaults.fulfillmentVerifierAccount,
              endpoint: sourceDefaults.fulfillmentVerifierEndpoint,
            },
            fulfillment_proxy: sourceDefaults.fulfillmentProxy,
            deposit_request_hash_versions: [1, 2],
          },
        }),
      },
    });
    const client = new PaymentGatewayClient({ BASE: gateway.url });
    const quoteRequest = await client.prepareQuoteRequest({
      ...params(),
      executor: ORIGINATOR_FULFILL,
      resolvedDefaults: { destination: { fulfillmentProxy: ORIGINATOR_PROXY } },
    });
    const sourceAmount = '99000';

    const { request } = await client.awardQuote({
      requestId: 'award-originator-fulfill',
      quoteRequestId: 'qr_test',
      quoteRequest,
      quote: quoteFor(quoteRequest, { sourceAmount, settlerAddress: evmAccount('55') }),
      depositorSigner: createSenderSigner('eip155:42161', {
        privateKey: depositorWallet.privateKey,
      }),
    });

    const verify = (body: Record<string, unknown>) =>
      verifyPaymentRequestJSON(JSON.stringify({ ...body, sender_auth: request.sender_auth }), {
        quoteSourceAmount: sourceAmount,
        escrowContract: quoteRequest.escrow_contract_address,
        reserver: quoteRequest.quote_selector!,
        releaser: quoteRequest.fulfillment_verifier.account,
        depositRequestHashV2Mode: 'enforce',
      });
    const { executor: _executor, ...relabelled } = quoteRequest;

    expect(request.sender_auth).toBeDefined();
    expect(() => verify(quoteRequest)).not.toThrow();
    expect(() => verify(relabelled)).toThrow('request_hash_mismatch');
  });
});
