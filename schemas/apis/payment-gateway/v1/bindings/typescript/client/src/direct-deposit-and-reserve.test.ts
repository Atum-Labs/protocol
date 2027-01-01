// A deposit the payer reserves itself, in one call, for a quote it chose: prepareQuoteRequest with
// directDeposit.reserve 'originator', prepareQuoteDepositAndReserve, then the award. Exercises the
// real derivation, reserve message, verifier and escrow encoder.
import { readFileSync } from 'fs';
import { join } from 'path';
import { ethers } from 'ethers';
import {
  deriveDirectDeposit,
  deriveQuoteDirectDeposit,
  verifyReserveAuth,
} from '@atum-labs/payment-request-sender-auth';
import {
  DIRECT_DEPOSIT_AND_RESERVE_SELECTOR,
  encodeDirectDepositAndReserveCalldata,
} from '@atum-labs/evm-escrow-encoding';
import { buildDirectDepositAward, PaymentGatewayClient } from './index';
import type {
  ChainDefaults,
  CreateQuoteRequest,
  DirectDepositAndReserveInput,
  PrepareQuoteDepositAndReserveParams,
} from './index';
import { signDirectDepositAndReserve } from './direct-deposit-and-reserve';
import { createSenderSigner } from './signers';
import { quoteFor } from './test-support/quotes';

const payer = new ethers.Wallet(ethers.id('deposit-and-reserve test payer'));
const other = new ethers.Wallet(ethers.id('deposit-and-reserve test other'));
const account = (byte: string) => '0x' + byte.repeat(20);

const CHAIN = 'eip155:42161';
const CHAIN_ID = 42161n;
const MAXIMUM = '103000';
const PRICE = '101500';
const SETTLER = account('55');
const QUOTE_ID = '0x' + 'c4'.repeat(32);

const defaults: ChainDefaults = {
  escrowContract: account('11'),
  fulfillmentProxy: account('22'),
  quoteSelector: account('3a'),
  fulfillmentVerifierAccount: account('44'),
  fulfillmentVerifierEndpoint: 'https://verifier.example',
  directDepositRequestHashVersion: 2,
};

class NoFetchClient extends PaymentGatewayClient {
  async fetchChainDefaults(): Promise<ChainDefaults> {
    throw new Error('fetchChainDefaults must not be called on the offline path');
  }
}
const client = new NoFetchClient();

type QuoteRequestParams = Parameters<PaymentGatewayClient['prepareQuoteRequest']>[0];

function open(
  overrides: Partial<QuoteRequestParams> = {},
  source: ChainDefaults = defaults,
): Promise<CreateQuoteRequest> {
  return client.prepareQuoteRequest({
    depositor: payer.address,
    fulfillmentAmount: '100000',
    sourceAsset: `${CHAIN}/erc20:${account('66')}`,
    destinationAccount: account('77'),
    destinationAsset: `eip155:8453/erc20:${account('88')}`,
    maxSourceAmount: MAXIMUM,
    quoteSelector: payer.address,
    requestId: 'qr-deposit-and-reserve',
    directDeposit: { depositNonce: '7', fulfill: 'settler', reserve: 'originator' },
    resolvedDefaults: { source, destination: defaults },
    ...overrides,
  });
}

function atomicParams(
  quoteRequest: CreateQuoteRequest,
  sourceAmount = PRICE,
  overrides: Partial<PrepareQuoteDepositAndReserveParams> = {},
): PrepareQuoteDepositAndReserveParams {
  return {
    quoteRequestId: 'qr_test',
    quoteRequest,
    quote: quoteFor(quoteRequest, { quoteId: QUOTE_ID, sourceAmount, settlerAddress: SETTLER }),
    resolvedDefaults: defaults,
    selectorSigner: createSenderSigner(CHAIN, { privateKey: payer.privateKey }),
    ...overrides,
  };
}

const approvalOf = (data: string) =>
  new ethers.Interface(['function approve(address spender, uint256 amount)']).decodeFunctionData(
    'approve',
    data,
  );

describe("prepareQuoteRequest with directDeposit.reserve 'originator'", () => {
  it('declares a deposit the payer reserves, with the selector as reserver', async () => {
    const quoteRequest = await open();
    expect(quoteRequest).toMatchObject({
      executor: { deposit: 'originator', reserve: 'originator', fulfill: 'settler' },
      deposit_nonce: '7',
      max_source_amount: MAXIMUM,
      quote_selector: payer.address,
    });
    expect('sender_auth' in quoteRequest).toBe(false);
  });

  it.each(['settler', 'originator'] as const)(
    "leaves a request with no reserve, or 'settler', as it was, with fulfill '%s'",
    async (fulfill) => {
      // An originator fulfill needs a destination token with EIP-3009.
      const destinationAsset = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
      jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2035-01-01T00:00:00.000Z'));
      const omitted = await open({
        destinationAsset,
        directDeposit: { depositNonce: '7', fulfill },
      });
      const named = await open({
        destinationAsset,
        directDeposit: { depositNonce: '7', fulfill, reserve: 'settler' },
      });
      jest.restoreAllMocks();
      expect(omitted.executor).toEqual({ deposit: 'originator', reserve: 'settler', fulfill });
      expect(named).toEqual(omitted);
    },
  );

  it.each([
    [
      'an originator fulfill',
      { depositNonce: '7', fulfill: 'originator', reserve: 'originator' },
      /reserve 'originator' needs fulfill 'settler'/,
    ],
    [
      'an unknown reserve',
      { depositNonce: '7', fulfill: 'settler', reserve: 'gateway' },
      /reserve must be 'settler' or 'originator'/,
    ],
  ])('refuses %s', async (_name, directDeposit, message) => {
    await expect(open({ directDeposit: directDeposit as never })).rejects.toThrow(message);
  });

  it("refuses the gateway's own selector, which would sign no reserve", async () => {
    await expect(open({ quoteSelector: defaults.quoteSelector })).rejects.toThrow(/selector/);
  });

  it('refuses a gateway that derives at depositRequestHash version 1, or names none', async () => {
    await expect(
      open({}, { ...defaults, directDepositRequestHashVersion: 1 }),
    ).rejects.toMatchObject({ reason: 'gateway_version' });
    await expect(
      open({}, { ...defaults, directDepositRequestHashVersion: undefined }),
    ).rejects.toMatchObject({ reason: 'version_unpublished' });
  });
});

describe('prepareQuoteDepositAndReserve', () => {
  it("approves, deposits and reserves exactly the quote's source_amount, below the maximum", async () => {
    const quoteRequest = await open();
    const out = await client.prepareQuoteDepositAndReserve(atomicParams(quoteRequest));

    const escrow = quoteRequest.escrow_contract_address;
    const json = JSON.stringify(quoteRequest);
    const gateway = deriveQuoteDirectDeposit(json, CHAIN_ID, escrow, PRICE);
    expect(out.deposit).toEqual(gateway);
    expect(out.input.reserveWitness).toEqual({
      depositId: gateway.depositId,
      quoteHash: QUOTE_ID,
      settler: SETTLER,
      sourceAmount: PRICE,
    });
    expect(out.input.deposit.amount).toBe(PRICE);
    expect(out.calls).toHaveLength(3);
    expect(approvalOf(out.calls[0].data).amount).toBe(0n);
    expect(approvalOf(out.calls[1].data).amount).toBe(BigInt(PRICE));
    expect(out.calls[2]).toEqual({ to: escrow, data: out.calldata });
    expect(out.calldata).toBe(encodeDirectDepositAndReserveCalldata(out.input));
    expect(out.calldata.slice(0, 10)).toBe(DIRECT_DEPOSIT_AND_RESERVE_SELECTOR);
    // A deposit of the maximum is another deposit, which no award of this quote names.
    expect(deriveDirectDeposit(json, CHAIN_ID, escrow, 2).depositId).not.toBe(
      out.deposit.depositId,
    );

    const verified = await verifyReserveAuth(out.reserveAuth, {
      network: CHAIN,
      escrowContract: escrow,
      depositId: gateway.depositId,
      quoteHash: QUOTE_ID,
      settler: SETTLER,
      sourceAmount: PRICE,
      reserver: payer.address,
    });
    expect(verified.reason).toBe('verified');
  });

  it('works with no maxSourceAmount, and for a quote at the maximum', async () => {
    const unlimited = await client.prepareQuoteDepositAndReserve(
      atomicParams(await open({ maxSourceAmount: undefined })),
    );
    expect(unlimited.deposit.input.amount).toBe(BigInt(PRICE));
    const atMaximum = await client.prepareQuoteDepositAndReserve(
      atomicParams(await open(), MAXIMUM),
    );
    expect(atMaximum.deposit.input.amount).toBe(BigInt(MAXIMUM));
  });

  // The Go client's suite (direct_deposit_reserve_test.go) asserts the same id for these terms.
  it('names the deposit the Go client names', async () => {
    const quoteRequest = {
      version: '1.0',
      request_id: '3f0c7a52-9d1e-4b8a-a6f2-5c9e1d7b4a03',
      source: {
        asset_identifier: 'eip155:31337/erc20:0x00000000000000000000000000000000000070Ce',
        account: '0x00000000000000000000000000000000000A11cE',
      },
      destination: [
        {
          asset_identifier: 'eip155:8453/erc20:0x0000000000000000000000000000000000000008',
          account: '0x0000000000000000000000000000000000000007',
        },
      ],
      fulfillment_amount: '750000',
      max_source_amount: '800000',
      quote_deadline: '2030-01-01T00:00:00Z',
      fulfillment_deadline: '2030-01-01T00:10:00Z',
      executor: { deposit: 'originator', reserve: 'originator', fulfill: 'settler' },
      deposit_nonce: '7',
      escrow_contract_address: ethers.getAddress('0x' + 'e5c0'.padStart(40, '0')),
      quote_selector: '0x00000000000000000000000000000000000A11cE',
      fulfillment_verifier: {
        account: '0x83743f550bcdb5bE905766E2E3CB9a86c6823cC9',
        endpoint: 'https://veri-fill.example.com',
      },
    } as CreateQuoteRequest;
    const out = await client.prepareQuoteDepositAndReserve(
      atomicParams(quoteRequest, '760000', {
        now: () => Date.parse('2026-01-01T00:00:00Z'),
        selectorSigner: createSenderSigner('eip155:31337', { privateKey: payer.privateKey }),
      }),
    );
    expect(out.deposit.depositId).toBe(
      '0x747ec961ee0724b86026cbc5a716c4d218078b11fb7c9ecda4e88ba9f4f2fe4c',
    );
  });

  it('does not refuse a signature it cannot recover to the selector (ERC-1271 accounts)', async () => {
    const selectorSigner = createSenderSigner(CHAIN, { privateKey: other.privateKey });
    const out = await client.prepareQuoteDepositAndReserve(
      atomicParams(await open(), PRICE, { selectorSigner }),
    );
    expect(out.calls).toHaveLength(3);
  });

  it.each<[string, string, Partial<PrepareQuoteDepositAndReserveParams>, RegExp]>([
    [
      'a quote above max_source_amount',
      '103001',
      {},
      /source_amount 103001 is above the request's max_source_amount 103000/,
    ],
    ['a zero source_amount', '0', {}, /source_amount/],
    [
      'a gateway that derives at depositRequestHash version 1',
      PRICE,
      { resolvedDefaults: { ...defaults, directDepositRequestHashVersion: 1 } },
      /commits depositRequestHash version 2, but the gateway derives .* at version 1/,
    ],
    [
      'a quote whose award_deadline has passed',
      PRICE,
      { now: () => Date.now() + 61_000 },
      /award_deadline/,
    ],
  ])('refuses %s before signing', async (_name, amount, overrides, message) => {
    const sign = jest.fn();
    await expect(
      client.prepareQuoteDepositAndReserve(
        atomicParams(await open(), amount, { ...overrides, selectorSigner: { sign } as never }),
      ),
    ).rejects.toThrow(message);
    expect(sign).not.toHaveBeenCalled();
  });

  it('refuses a request the settler reserves, before signing', async () => {
    const sign = jest.fn();
    const quoteRequest = await open({ directDeposit: { depositNonce: '7', fulfill: 'settler' } });
    await expect(
      client.prepareQuoteDepositAndReserve(
        atomicParams(quoteRequest, PRICE, { selectorSigner: { sign } as never }),
      ),
    ).rejects.toThrow(/reserve 'originator': the settler reserves this deposit/);
    expect(sign).not.toHaveBeenCalled();
  });

  it('returns no calls when the quote expired while the selector signed', async () => {
    const real = createSenderSigner(CHAIN, { privateKey: payer.privateKey });
    let clock = Date.now();
    const selectorSigner = {
      sign: (input: never) => {
        clock += 61_000;
        return real.sign(input);
      },
    };
    await expect(
      client.prepareQuoteDepositAndReserve(
        atomicParams(await open(), PRICE, {
          now: () => clock,
          selectorSigner: selectorSigner as never,
        }),
      ),
    ).rejects.toThrow(/award_deadline/);
  });
});

// The ids the gateway derives for a quote, from the vectors every implementation shares.
describe('the shared quote deposit vectors', () => {
  const { golden } = JSON.parse(
    readFileSync(
      join(
        __dirname,
        '../../../../../../../declarations/PaymentRequest/v1/conformance/direct-deposit-quote-vectors.json',
      ),
      'utf8',
    ),
  ) as { golden: Record<string, string>[] };

  it.each(golden.map((g) => [g.name, g] as const))('%s', async (_name, g) => {
    const deposit = deriveQuoteDirectDeposit(
      g.request,
      BigInt(g.chainId),
      g.escrow,
      g.sourceAmount,
    );
    const out: { input: DirectDepositAndReserveInput; calls: { data: string }[] } =
      await signDirectDepositAndReserve(
        deposit,
        {
          network: `eip155:${g.chainId}`,
          escrowContract: g.escrow,
          depositId: deposit.depositId,
          quoteHash: QUOTE_ID,
          settler: SETTLER,
          sourceAmount: g.amount,
        },
        createSenderSigner(`eip155:${g.chainId}`, { privateKey: payer.privateKey }),
      );
    expect(out.input.reserveWitness.depositId).toBe(g.depositId);
    expect(out.input.reserveWitness.sourceAmount).toBe(g.amount);
    expect(out.input.deposit.amount).toBe(g.amount);
    expect(approvalOf(out.calls[1].data).amount).toBe(BigInt(g.amount));
  });
});

describe('the award of a deposit the payer reserved', () => {
  it('carries the reserve already signed and no sender_auth, as awardQuote builds it', async () => {
    const quoteRequest = await open();
    const params = atomicParams(quoteRequest);
    const { reserveAuth, deposit } = await client.prepareQuoteDepositAndReserve(params);
    const award = buildDirectDepositAward({
      requestId: 'award-1',
      quoteRequestId: 'qr_test',
      quoteId: QUOTE_ID,
      reserveAuth,
    });
    expect(award).toEqual({
      request_id: 'award-1',
      quote_request_id: 'qr_test',
      quote_id: QUOTE_ID,
      reserve_auth: reserveAuth,
    });

    const sent = jest
      .spyOn(client.quoteRequests, 'awardQuote')
      .mockResolvedValue({ payment_id: deposit.depositId } as never);
    const awarded = await client.awardQuote({ ...params, requestId: 'award-1' });
    sent.mockRestore();
    expect(awarded.paymentId).toBe(deposit.depositId);
    expect(awarded.request).toEqual(award);
  });

  // `refundUnreserved` reverts on a reserved deposit, and no other quote can use it.
  it.each<[string, Partial<Parameters<PaymentGatewayClient['awardQuote']>[0]>, RegExp]>([
    ['its quote expired', { now: () => Date.now() + 86_400_000 }, /award_deadline .* has passed/],
    ['its quote names another deposit', { depositId: '0x' + 'ab'.repeat(32) }, /names deposit/],
    [
      'the gateway publishes version 1',
      { resolvedDefaults: { ...defaults, directDepositRequestHashVersion: 1 } },
      /at version 1/,
    ],
    [
      "the selector is the gateway's own",
      { resolvedDefaults: { ...defaults, quoteSelector: payer.address } },
      /the gateway's own selector/,
    ],
  ])('does not send the payer to refundUnreserved when %s', async (_case, overrides, reason) => {
    const sign = jest.fn();
    const error = await client
      .awardQuote({
        ...atomicParams(await open()),
        requestId: 'award-1',
        ...overrides,
        selectorSigner: { sign } as never,
      })
      .then(
        () => undefined,
        (e: Error) => e,
      );
    expect(error?.message).toMatch(reason);
    expect(error?.message).toContain('do not fund again: read getQuoteRequestStatus');
    expect(error?.message).toContain("only a refund signed by the request's fulfillment_verifier");
    expect(error?.message).not.toMatch(/refundUnreserved|another open quote/);
    expect(sign).not.toHaveBeenCalled();
  });
});
