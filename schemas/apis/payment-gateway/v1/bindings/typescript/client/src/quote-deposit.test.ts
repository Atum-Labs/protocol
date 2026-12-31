// A quote request the payer funds itself with directDeposit: prepareQuoteRequest's directDeposit,
// prepareQuoteDeposit before funding, and awardQuote after it, end to end against the
// contract-checked fake gateway with the real derivation, reserve builder and raw-key signers.
import { ethers } from 'ethers';

import { verifyReserveAuth } from '@atum-labs/payment-request-sender-auth';
import {
  deriveQuoteDirectDeposit,
  DirectDepositError,
  DirectDepositRuleError,
  InvalidAccountError,
  PaymentGatewayClient,
  createSenderSigner,
} from './index';
import type {
  AwardQuoteParams,
  ChainDefaults,
  CreateQuoteRequest,
  PrepareQuoteDepositParams,
} from './index';
import { startFakeGateway, type FakeGateway, type Responder } from './test-support/fake-gateway';
import { quoteFor, type QuoteOptions } from './test-support/quotes';

const evmAccount = (byte: string) => '0x' + byte.repeat(20);

const CHAIN = 'eip155:42161';
const depositorWallet = new ethers.Wallet(ethers.id('quote-deposit test depositor'));
const selectorWallet = new ethers.Wallet(ethers.id('quote-deposit test selector'));
/** A payer with no key: it can call directDeposit and sign nothing. */
const CONTRACT_DEPOSITOR = '0x5afe00000000000000000000000000000000c0de';
const GATEWAY_SELECTOR = evmAccount('3a');
const PUBLISHED_ESCROW = evmAccount('11');
const NAMED_ESCROW = evmAccount('12');
const SETTLER = evmAccount('55');
const SOURCE_PROXY = evmAccount('22');
const DESTINATION_PROXY = evmAccount('23');
const QUOTE_ID = '0x' + 'cd'.repeat(32);
const CAP = '100000';
const QUOTE_AMOUNT = '99000';
const NONCE = '4711';

const DEFAULTS = {
  escrow_contract: PUBLISHED_ESCROW,
  quote_selector: GATEWAY_SELECTOR,
  fulfillment_verifier: { account: evmAccount('44'), endpoint: 'https://verifier.example' },
  fulfillment_proxy: SOURCE_PROXY,
  deposit_request_hash_versions: [1, 2],
};

/** The defaults above in the form `resolvedDefaults` takes, with some members replaced. */
function resolved(overrides: Partial<ChainDefaults> = {}): ChainDefaults {
  return {
    escrowContract: PUBLISHED_ESCROW,
    quoteSelector: GATEWAY_SELECTOR,
    fulfillmentVerifierAccount: evmAccount('44'),
    fulfillmentVerifierEndpoint: 'https://verifier.example',
    fulfillmentProxy: SOURCE_PROXY,
    directDepositRequestHashVersion: 2,
    ...overrides,
  };
}

let gateway: FakeGateway;
let client: PaymentGatewayClient;
/** What /v1/defaults publishes for direct deposits; `undefined` leaves the field out. */
let published: number | null | undefined;
/** The `escrows` /v1/defaults publishes; `undefined` publishes none, as an older gateway does. */
let listedEscrows: string[] | undefined;

beforeEach(async () => {
  published = 2;
  listedEscrows = undefined;
  const defaults: Responder = (req) => ({
    body: {
      chain_id: req.query.chain_id,
      ...DEFAULTS,
      ...(req.query.chain_id === CHAIN ? {} : { fulfillment_proxy: DESTINATION_PROXY }),
      ...(published !== undefined ? { direct_deposit_request_hash_version: published } : {}),
      ...(listedEscrows ? { escrows: listedEscrows.map((e) => ({ escrow_contract: e })) } : {}),
    },
  });
  gateway = await startFakeGateway({
    responders: { 'GET /v1/defaults': defaults },
    allowInvalidResponses: true,
  });
  client = new PaymentGatewayClient({ BASE: gateway.url });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await gateway.close();
});

type QuoteRequestParams = Parameters<PaymentGatewayClient['prepareQuoteRequest']>[0];

function terms(overrides: Partial<QuoteRequestParams> = {}): QuoteRequestParams {
  return {
    depositor: depositorWallet.address,
    fulfillmentAmount: '98000',
    sourceAsset: `${CHAIN}/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831`,
    destinationAccount: evmAccount('77'),
    destinationAsset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    maxSourceAmount: CAP,
    quoteSelector: depositorWallet.address,
    requestId: 'qr-direct',
    directDeposit: { depositNonce: NONCE, fulfill: 'settler' },
    ...overrides,
  };
}

function quote(quoteRequest: CreateQuoteRequest, options: Partial<QuoteOptions> = {}) {
  return quoteFor(quoteRequest, {
    quoteId: QUOTE_ID,
    sourceAmount: QUOTE_AMOUNT,
    settlerAddress: SETTLER,
    ...options,
  });
}

function depositParams(
  quoteRequest: CreateQuoteRequest,
  overrides: Partial<PrepareQuoteDepositParams> = {},
): PrepareQuoteDepositParams {
  return { quoteRequestId: 'qr_test', quoteRequest, quote: quote(quoteRequest), ...overrides };
}

function awardParams(
  quoteRequest: CreateQuoteRequest,
  overrides: Partial<AwardQuoteParams> = {},
): AwardQuoteParams {
  return {
    requestId: 'award-direct',
    quoteRequestId: 'qr_test',
    quoteRequest,
    quote: quote(quoteRequest),
    selectorSigner: createSenderSigner(CHAIN, { privateKey: depositorWallet.privateKey }),
    ...overrides,
  };
}

const awards = () => gateway.received('POST', '/v1/payments/awards');

/** Runs both calls that check a direct deposit's quote, expecting each to refuse the same way. */
async function expectBothRefuse(
  quoteRequest: CreateQuoteRequest,
  overrides: Pick<Partial<PrepareQuoteDepositParams>, 'quote' | 'resolvedDefaults'>,
  message: string | RegExp,
): Promise<void> {
  const sign = jest.fn();
  await expect(client.prepareQuoteDeposit(depositParams(quoteRequest, overrides))).rejects.toThrow(
    message,
  );
  await expect(
    client.awardQuote(awardParams(quoteRequest, { ...overrides, selectorSigner: { sign } })),
  ).rejects.toThrow(message);
  expect(sign).not.toHaveBeenCalled();
  expect(awards()).toHaveLength(0);
}

describe('prepareQuoteRequest with directDeposit', () => {
  it('declares the deposit and passes the contract', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());

    expect(quoteRequest).toMatchObject({
      executor: { deposit: 'originator', reserve: 'settler', fulfill: 'settler' },
      deposit_nonce: NONCE,
      max_source_amount: CAP,
      quote_selector: depositorWallet.address,
      escrow_contract_address: PUBLISHED_ESCROW,
      fulfillment_proxy: DESTINATION_PROXY,
    });
    expect('sender_auth' in quoteRequest).toBe(false);
    await client.quoteRequests.createQuoteRequest({ requestBody: quoteRequest });
    expect(gateway.received('POST', '/v1/payments/quote-requests')[0].violation).toBeUndefined();
  });

  it('builds the body prepareDirectDepositRequest builds for the same terms, so both name one deposit', async () => {
    const now = Date.parse('2035-01-01T00:00:00.000Z');
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const windows = { quoteDeadlineSeconds: 3, fulfillmentDeadlineSeconds: 3600 };
    const quoteRequest = await client.prepareQuoteRequest(terms(windows));
    const { directDeposit, quoteSelector: _none, maxSourceAmount, ...shared } = terms();
    const payment = await client.prepareDirectDepositRequest({
      ...shared,
      ...windows,
      ...directDeposit!,
      maxSourceAmount: maxSourceAmount!,
      now: () => now,
      resolvedDefaults: { source: resolved({ quoteSelector: depositorWallet.address }) },
    });

    expect(quoteRequest).toEqual(payment.request);
    // The payment deposits its cap, so a quote at the cap is the one that names the same deposit.
    const atCap = quote(quoteRequest, { sourceAmount: CAP });
    const { deposit } = await client.prepareQuoteDeposit(
      depositParams(quoteRequest, { quote: atCap }),
    );
    expect(deposit).toEqual(payment.deposit);
  });

  it('leaves a Permit2 quote request without executor or deposit_nonce', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms({ directDeposit: undefined }));
    expect(Object.keys(quoteRequest)).toEqual([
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
  });

  it.each<[string, Partial<QuoteRequestParams>, string | RegExp]>([
    [
      'no quoteSelector',
      { quoteSelector: undefined },
      'quoteSelector is required with directDeposit',
    ],
    [
      'an empty quoteSelector',
      { quoteSelector: '' },
      'quoteSelector is required with directDeposit',
    ],
    [
      'a maxSourceAmount above uint256',
      { maxSourceAmount: (1n << 256n).toString() },
      'maxSourceAmount must fit in uint256',
    ],
    [
      'a Tron source',
      { sourceAsset: 'tron:mainnet/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' },
      'must be an ERC-20 on an EVM chain',
    ],
    ['a native source', { sourceAsset: 'eip155:1/slip44:60' }, 'must be an ERC-20 on an EVM chain'],
    [
      'a nonce above uint256',
      { directDeposit: { depositNonce: 1n << 256n, fulfill: 'settler' } },
      'depositNonce must be a decimal uint256',
    ],
    [
      'no nonce',
      { directDeposit: { fulfill: 'settler' } as QuoteRequestParams['directDeposit'] },
      'depositNonce must be a decimal uint256',
    ],
    ['a malformed depositor', { depositor: '0x1234' }, 'depositor "0x1234"'],
    ['a malformed quoteSelector', { quoteSelector: '0x1234' }, /not a valid|malformed|invalid/i],
    [
      'a fulfillmentAmount with a leading zero',
      { fulfillmentAmount: '0100' },
      'fulfillmentAmount must be a positive base-10 integer',
    ],
    [
      'an empty settler whitelist',
      { settlerRequirements: { whitelist: [] } },
      'settlerRequirements.whitelist must hold 1 to 100',
    ],
  ])('refuses %s before any request', async (_label, overrides, message) => {
    await expect(client.prepareQuoteRequest(terms(overrides))).rejects.toThrow(message);
    expect(gateway.requests).toHaveLength(0);
  });

  it.each<[string, Partial<QuoteRequestParams>, Partial<ChainDefaults>, RegExp]>([
    ['a malformed escrow', {}, { escrowContract: '0x1234' }, /the escrow "0x1234"/],
    ['a zero escrow', {}, { escrowContract: evmAccount('00') }, /escrow is not a nonzero address/],
    [
      'a malformed verifier',
      {},
      { fulfillmentVerifierAccount: '0x1234' },
      /the verifier account "0x1234"/,
    ],
    [
      'a verifier endpoint that is not a URL',
      {},
      { fulfillmentVerifierEndpoint: 'verifier.example' },
      /must be an absolute http\(s\) URL/,
    ],
    [
      'deadlines that stamp the same millisecond',
      { quoteDeadlineSeconds: 60, fulfillmentDeadlineSeconds: 60.0005 },
      {},
      /fulfillment deadline must be later than the quote deadline/,
    ],
    [
      'an executor leg it does not know',
      { directDeposit: { depositNonce: NONCE, fulfill: 'payer' as 'settler' } },
      {},
      /executor/,
    ],
    [
      'originator fulfill to a token without EIP-3009',
      {
        directDeposit: { depositNonce: NONCE, fulfill: 'originator' },
        destinationAsset: `eip155:8453/erc20:${evmAccount('78')}`,
      },
      {},
      /does not support EIP-3009/,
    ],
  ])('refuses %s', async (_label, overrides, source, message) => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-06T00:00:00.000Z'));
    await expect(
      client.prepareQuoteRequest(
        terms({ ...overrides, resolvedDefaults: { source: resolved(source) } }),
      ),
    ).rejects.toThrow(message);
  });

  it('refuses an account with a wrong EIP-55 checksum, with the typed error as its cause', async () => {
    const wrong = depositorWallet.address.replace(/[a-f]/, (c) => c.toUpperCase());
    await expect(client.prepareQuoteRequest(terms({ depositor: wrong }))).rejects.toMatchObject({
      cause: expect.any(InvalidAccountError),
    });
  });

  it('builds with no network call when both sides are resolved', async () => {
    const quoteRequest = await client.prepareQuoteRequest(
      terms({
        resolvedDefaults: {
          source: resolved(),
          destination: { fulfillmentProxy: evmAccount('24') },
        },
      }),
    );
    expect(quoteRequest.fulfillment_proxy).toBe(evmAccount('24'));
    expect(gateway.requests).toHaveLength(0);
  });

  it.each<[string, QuoteRequestParams['resolvedDefaults'], string, string]>([
    ['source', { source: resolved() }, 'eip155:8453', DESTINATION_PROXY],
    [
      'destination',
      { destination: { fulfillmentProxy: evmAccount('24') } },
      CHAIN,
      evmAccount('24'),
    ],
  ])(
    'fetches only the other side when just the %s is resolved',
    async (_label, resolvedDefaults, fetched, proxy) => {
      const quoteRequest = await client.prepareQuoteRequest(terms({ resolvedDefaults }));
      expect(quoteRequest.fulfillment_proxy).toBe(proxy);
      expect(quoteRequest.escrow_contract_address).toBe(PUBLISHED_ESCROW);
      expect(gateway.requests.map((r) => r.query.chain_id)).toEqual([fetched]);
    },
  );

  it('still defaults quote_selector to the depositor for a Permit2 quote request', async () => {
    const quoteRequest = await client.prepareQuoteRequest(
      terms({ directDeposit: undefined, quoteSelector: undefined }),
    );
    expect(quoteRequest.quote_selector).toBe(depositorWallet.address);
  });
});

describe('prepareQuoteDeposit', () => {
  it("returns what to fund: the quote's source_amount, the nonce and the selector as reserver", async () => {
    const quoteRequest = await client.prepareQuoteRequest(
      terms({ depositor: CONTRACT_DEPOSITOR, quoteSelector: selectorWallet.address }),
    );
    const prepared = await client.prepareQuoteDeposit(depositParams(quoteRequest));

    expect(prepared.depositRequestHashVersion).toBe(2);
    expect(prepared.deposit.input).toMatchObject({
      token: ethers.getAddress('0xaf88d065e77c8cC2239327C5EDb3A432268e5831'),
      amount: BigInt(QUOTE_AMOUNT),
      nonce: BigInt(NONCE),
      depositWitness: {
        reserver: selectorWallet.address,
        releaser: ethers.getAddress(evmAccount('44')),
      },
    });
    expect(awards()).toHaveLength(0);
  });

  it('gives another quote the same deposit only when its source_amount is the same', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    const other = (sourceAmount: string) =>
      quote(quoteRequest, {
        quoteId: '0x' + 'ab'.repeat(32),
        sourceAmount,
        settlerAddress: evmAccount('56'),
      });
    const first = await client.prepareQuoteDeposit(depositParams(quoteRequest));
    const samePrice = await client.prepareQuoteDeposit(
      depositParams(quoteRequest, { quote: other(QUOTE_AMOUNT) }),
    );
    expect(samePrice).toEqual(first);
    const cheaper = await client.prepareQuoteDeposit(
      depositParams(quoteRequest, { quote: other('98500') }),
    );
    expect(cheaper.deposit.input.amount).toBe(98500n);
    expect(cheaper.deposit.depositId).not.toBe(first.deposit.depositId);
  });

  it('returns no deposit once the award_deadline has passed', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    const expired = quote(quoteRequest, { awardWithinSeconds: -1 });
    // Nothing is funded yet, so the refusal has no deposit to talk about.
    await expect(
      client.prepareQuoteDeposit(depositParams(quoteRequest, { quote: expired })),
    ).rejects.toThrow(/award_deadline \S+ has passed$/);
  });

  it('returns no deposit for a quote already awarded, before or after its award_deadline', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    for (const awardWithinSeconds of [60, -1]) {
      const awarded = {
        ...quote(quoteRequest, { awardWithinSeconds }),
        awarded_payment_id: '0x' + 'ef'.repeat(32),
      };
      await expect(
        client.prepareQuoteDeposit(depositParams(quoteRequest, { quote: awarded })),
      ).rejects.toThrow('already awarded');
    }
  });

  it('returns no deposit from the fulfillment_deadline on, however late the quote expires', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    const lasting = quote(quoteRequest, { awardWithinSeconds: 86_400 });
    const deadline = Date.parse(quoteRequest.fulfillment_deadline);
    const at = (now: number) =>
      client.prepareQuoteDeposit(depositParams(quoteRequest, { quote: lasting, now: () => now }));
    await expect(at(deadline)).rejects.toThrow(/fulfillment_deadline .* has passed/);
    await expect(at(deadline - 1)).resolves.toMatchObject({ depositRequestHashVersion: 2 });
  });

  it('returns the deposit into the escrow the quote request names, listed in the defaults or not', async () => {
    const quoteRequest = await client.prepareQuoteRequest(
      terms({ resolvedDefaults: { source: resolved({ escrowContract: NAMED_ESCROW }) } }),
    );
    const expected = deriveQuoteDirectDeposit(
      JSON.stringify(quoteRequest),
      42161n,
      NAMED_ESCROW,
      QUOTE_AMOUNT,
    );
    for (const escrows of [undefined, [PUBLISHED_ESCROW]]) {
      listedEscrows = escrows;
      const { deposit } = await client.prepareQuoteDeposit(depositParams(quoteRequest));
      expect(deposit.depositId).toBe(expected.depositId);
    }
  });

  it('reads the clock it is given', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    await expect(
      client.prepareQuoteDeposit(
        depositParams(quoteRequest, { now: () => Date.now() + 3_600_000 }),
      ),
    ).rejects.toThrow(/award_deadline .* has passed/);
  });

  it.each<[string, number]>([
    ['award_deadline', 60],
    ['fulfillment_deadline', 86_400],
  ])(
    'returns no deposit when the %s passes while the defaults load',
    async (name, awardWithinSeconds) => {
      const quoteRequest = await client.prepareQuoteRequest(terms());
      const chosen = quote(quoteRequest, { awardWithinSeconds });
      const deadline = Date.parse(
        name === 'award_deadline'
          ? (chosen.fulfillment_quote.award_deadline as string)
          : quoteRequest.fulfillment_deadline,
      );
      const sent = gateway.requests.length;
      const now = () => (gateway.requests.length > sent ? deadline : deadline - 1);
      await expect(
        client.prepareQuoteDeposit(depositParams(quoteRequest, { quote: chosen, now })),
      ).rejects.toThrow(new RegExp(`${name} \\S+ has passed$`));
      expect(gateway.requests).toHaveLength(sent + 1);
    },
  );

  it('checks against resolvedDefaults with no network call', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    const sent = gateway.requests.length;
    await client.prepareQuoteDeposit(depositParams(quoteRequest, { resolvedDefaults: resolved() }));
    expect(gateway.requests).toHaveLength(sent);
    await expectBothRefuse(
      quoteRequest,
      { resolvedDefaults: resolved({ directDepositRequestHashVersion: undefined }) },
      'include directDepositRequestHashVersion',
    );
  });

  it('refuses a quote request that declares no direct deposit, awarded or not, before any request', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms({ directDeposit: undefined }));
    const sent = gateway.requests.length;
    const awarded = { ...quote(quoteRequest), awarded_payment_id: '0x' + 'ef'.repeat(32) };
    for (const chosen of [quote(quoteRequest), awarded]) {
      await expect(
        client.prepareQuoteDeposit(depositParams(quoteRequest, { quote: chosen })),
      ).rejects.toThrow('declares no direct deposit');
    }
    expect(gateway.requests).toHaveLength(sent);
  });

  it('a rebuilt quote request names another deposit, the stored body the same one', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    const funded = await client.prepareQuoteDeposit(depositParams(quoteRequest));
    const stored = JSON.parse(JSON.stringify(quoteRequest)) as CreateQuoteRequest;
    expect((await client.prepareQuoteDeposit(depositParams(stored))).deposit.depositId).toBe(
      funded.deposit.depositId,
    );

    const later = Date.now() + 5_000;
    jest.spyOn(Date, 'now').mockReturnValue(later);
    const rebuilt = await client.prepareQuoteRequest(terms());
    expect((await client.prepareQuoteDeposit(depositParams(rebuilt))).deposit.depositId).not.toBe(
      funded.deposit.depositId,
    );
  });
});

describe('awardQuote for a direct deposit', () => {
  it("sends the selector's reserve over the funded deposit and no sender_auth", async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    const { deposit } = await client.prepareQuoteDeposit(depositParams(quoteRequest));
    const { paymentId, request } = await client.awardQuote(awardParams(quoteRequest));

    const [posted] = awards();
    expect(posted.violation).toBeUndefined();
    expect(posted.body).toEqual(request);
    expect(Object.keys(posted.body as object).sort()).toEqual([
      'quote_id',
      'quote_request_id',
      'request_id',
      'reserve_auth',
    ]);
    expect(paymentId).toBe(deposit.depositId);
    const reserve = await verifyReserveAuth(request.reserve_auth!, {
      network: CHAIN,
      escrowContract: PUBLISHED_ESCROW,
      depositId: deposit.depositId,
      quoteHash: QUOTE_ID,
      settler: SETTLER,
      sourceAmount: QUOTE_AMOUNT,
      reserver: depositorWallet.address,
    });
    expect(reserve.reason).toBe('verified');
  });

  it('awards for a contract depositor, with the selector as the only signer', async () => {
    const quoteRequest = await client.prepareQuoteRequest(
      terms({ depositor: CONTRACT_DEPOSITOR, quoteSelector: selectorWallet.address }),
    );
    const { paymentId, request } = await client.awardQuote(
      awardParams(quoteRequest, {
        selectorSigner: createSenderSigner(CHAIN, { privateKey: selectorWallet.privateKey }),
      }),
    );
    expect('sender_auth' in request).toBe(false);
    const reserve = await verifyReserveAuth(request.reserve_auth!, {
      network: CHAIN,
      escrowContract: PUBLISHED_ESCROW,
      depositId: paymentId,
      quoteHash: QUOTE_ID,
      settler: SETTLER,
      sourceAmount: QUOTE_AMOUNT,
      reserver: selectorWallet.address,
    });
    expect(reserve.reason).toBe('verified');
  });

  it('never asks depositorSigner to sign when selectorSigner is passed', async () => {
    const quoteRequest = await client.prepareQuoteRequest(
      terms({ quoteSelector: selectorWallet.address }),
    );
    const sign = jest.fn();
    await client.awardQuote(
      awardParams(quoteRequest, {
        depositorSigner: { sign },
        selectorSigner: createSenderSigner(CHAIN, { privateKey: selectorWallet.privateKey }),
      }),
    );
    expect(sign).not.toHaveBeenCalled();
    expect(awards()).toHaveLength(1);
  });

  it('accepts depositorSigner for the reserve when the depositor is the selector', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    const signer = createSenderSigner(CHAIN, { privateKey: depositorWallet.privateKey });
    const bySelector = await client.awardQuote(awardParams(quoteRequest));
    const byDepositor = await client.awardQuote(
      awardParams(quoteRequest, { selectorSigner: undefined, depositorSigner: signer }),
    );
    expect(byDepositor.request).toEqual(bySelector.request);
  });

  it.each([
    ['the depositor is the selector', depositorWallet.address],
    ['another account is the selector', selectorWallet.address],
  ])('refuses without a signer for the reserve when %s', async (_label, quoteSelector) => {
    const quoteRequest = await client.prepareQuoteRequest(terms({ quoteSelector }));
    await expect(
      client.awardQuote(awardParams(quoteRequest, { selectorSigner: undefined })),
    ).rejects.toThrow('pass its signer as selectorSigner');
    expect(awards()).toHaveLength(0);
  });

  it('refuses to let depositorSigner sign the reserve of another selector', async () => {
    const quoteRequest = await client.prepareQuoteRequest(
      terms({ quoteSelector: selectorWallet.address }),
    );
    const sign = jest.fn();
    await expect(
      client.awardQuote(
        awardParams(quoteRequest, { selectorSigner: undefined, depositorSigner: { sign } }),
      ),
    ).rejects.toThrow(`names quote_selector ${selectorWallet.address}`);
    expect(sign).not.toHaveBeenCalled();
    expect(awards()).toHaveLength(0);
  });

  it.each([
    ['with its depositId', true],
    ['without a depositId', false],
  ])(
    'tells a payer that may have funded what to do when the quote has expired, %s',
    async (_label, passDepositId) => {
      const quoteRequest = await client.prepareQuoteRequest(terms());
      const { deposit } = await client.prepareQuoteDeposit(depositParams(quoteRequest));
      const expired = quote(quoteRequest, { awardWithinSeconds: -1 });
      const deadline = expired.fulfillment_quote.award_deadline as string;
      const sent = gateway.requests.length;
      const sign = jest.fn();

      await expect(
        client.awardQuote(
          awardParams(quoteRequest, {
            quote: expired,
            selectorSigner: { sign },
            ...(passDepositId ? { depositId: deposit.depositId } : {}),
          }),
        ),
      ).rejects.toThrow(
        new Error(
          `payment-gateway-client: the quote's award_deadline ${deadline} has passed. ` +
            'If you funded the deposit, do not fund again: read getQuoteRequestStatus, and if a ' +
            'quote carries awarded_payment_id, retry the award with that quote and the same ' +
            'requestId; if none does, award another open quote with the source_amount you funded, ' +
            "if the quote request's fulfillment_deadline has not passed, or take the deposit back " +
            'with refundUnreserved. A new quote request needs a new depositNonce',
        ),
      );
      expect(sign).not.toHaveBeenCalled();
      expect(gateway.requests).toHaveLength(sent);
    },
  );

  it('replays an awarded quote after its award_deadline', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    const expired = quote(quoteRequest, { awardWithinSeconds: -1 });
    await expect(client.awardQuote(awardParams(quoteRequest, { quote: expired }))).rejects.toThrow(
      'has passed',
    );
    await client.awardQuote(
      awardParams(quoteRequest, {
        quote: { ...expired, awarded_payment_id: '0x' + 'ef'.repeat(32) },
      }),
    );
    expect(awards()).toHaveLength(1);
  });

  it.each([1, undefined, 3])(
    'replays an awarded quote when the gateway publishes version %s by then',
    async (version) => {
      const quoteRequest = await client.prepareQuoteRequest(terms());
      const { deposit } = await client.prepareQuoteDeposit(depositParams(quoteRequest));
      published = version;
      const { paymentId } = await client.awardQuote(
        awardParams(quoteRequest, {
          quote: { ...quote(quoteRequest), awarded_payment_id: deposit.depositId },
        }),
      );
      expect(paymentId).toBe(deposit.depositId);
      expect(awards()).toHaveLength(1);
    },
  );

  it("replays an awarded quote when the gateway's selector is the quote's by then", async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    const { deposit } = await client.prepareQuoteDeposit(depositParams(quoteRequest));
    await client.awardQuote(
      awardParams(quoteRequest, {
        quote: { ...quote(quoteRequest), awarded_payment_id: deposit.depositId },
        resolvedDefaults: resolved({ quoteSelector: depositorWallet.address }),
      }),
    );
    expect(awards()).toHaveLength(1);
  });

  it.each([1, undefined, 3])(
    'tells a payer that may have funded not to fund again when the gateway publishes version %s',
    async (version) => {
      const quoteRequest = await client.prepareQuoteRequest(terms());
      published = version;
      // As getQuoteRequestStatus lists a quote that is not awarded.
      const unawarded = { ...quote(quoteRequest), awarded_payment_id: null };
      const award = client.awardQuote(awardParams(quoteRequest, { quote: unawarded }));
      await expect(award).rejects.toThrow('do not fund again: read getQuoteRequestStatus');
      // Another quote of the request would be refused the same way.
      await expect(award).rejects.toThrow(
        /if none does, take the deposit back with refundUnreserved$/,
      );
      await expect(award).rejects.not.toThrow('prepareDirectDepositRequest');
      await expect(client.prepareQuoteDeposit(depositParams(quoteRequest))).rejects.not.toThrow(
        'do not fund again',
      );
    },
  );

  it('uses the escrow named in resolvedDefaults for the body, the deposit and the reserve', async () => {
    listedEscrows = [PUBLISHED_ESCROW];
    const source = resolved({ escrowContract: NAMED_ESCROW });
    const quoteRequest = await client.prepareQuoteRequest(terms({ resolvedDefaults: { source } }));
    expect(quoteRequest.escrow_contract_address).toBe(NAMED_ESCROW);

    // Neither call is given the named escrow again: both take it from the quote request.
    const { deposit } = await client.prepareQuoteDeposit(depositParams(quoteRequest));
    const { paymentId, request } = await client.awardQuote(awardParams(quoteRequest));
    expect(deposit.depositId).toBe(
      deriveQuoteDirectDeposit(JSON.stringify(quoteRequest), 42161n, NAMED_ESCROW, QUOTE_AMOUNT)
        .depositId,
    );
    expect(paymentId).toBe(deposit.depositId);
    const { domain } = JSON.parse(request.reserve_auth!.message_prehash!) as {
      domain: { verifyingContract: string };
    };
    expect(domain.verifyingContract.toLowerCase()).toBe(NAMED_ESCROW);
  });

  it('refuses, before any request or signature, a quote that names another deposit than depositId', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    const { deposit } = await client.prepareQuoteDeposit(depositParams(quoteRequest));
    const cheaper = quote(quoteRequest, { quoteId: '0x' + 'ab'.repeat(32), sourceAmount: '98500' });
    const sent = gateway.requests.length;
    const sign = jest.fn();
    await expect(
      client.awardQuote(
        awardParams(quoteRequest, {
          quote: cheaper,
          depositId: deposit.depositId,
          selectorSigner: { sign },
        }),
      ),
    ).rejects.toThrow(
      `the quote's source_amount 98500 names deposit ${
        deriveQuoteDirectDeposit(JSON.stringify(quoteRequest), 42161n, PUBLISHED_ESCROW, '98500')
          .depositId
      }, not ${deposit.depositId}, the deposit you funded`,
    );
    expect(sign).not.toHaveBeenCalled();
    expect(gateway.requests).toHaveLength(sent);
  });

  it('awards the quote that names the depositId, in any hex case', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    const { deposit } = await client.prepareQuoteDeposit(depositParams(quoteRequest));
    const { paymentId } = await client.awardQuote(
      awardParams(quoteRequest, { depositId: deposit.depositId.toUpperCase().replace('0X', '0x') }),
    );
    expect(paymentId).toBe(deposit.depositId);
    expect(awards()).toHaveLength(1);
  });

  it('refuses depositId for a quote request that declares no direct deposit', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms({ directDeposit: undefined }));
    await expect(
      client.awardQuote(
        awardParams(quoteRequest, {
          depositId: '0x' + 'ef'.repeat(32),
          depositorSigner: createSenderSigner(CHAIN, { privateKey: depositorWallet.privateKey }),
        }),
      ),
    ).rejects.toThrow('depositId is for a direct deposit');
    expect(awards()).toHaveLength(0);
  });

  it('requires depositorSigner for a Permit2 quote request, before any request', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms({ directDeposit: undefined }));
    const sent = gateway.requests.length;
    const sign = jest.fn();
    await expect(
      client.awardQuote(awardParams(quoteRequest, { selectorSigner: { sign } })),
    ).rejects.toThrow('depositorSigner is required');
    expect(sign).not.toHaveBeenCalled();
    expect(gateway.requests).toHaveLength(sent);
  });
});

describe('a direct deposit with no maxSourceAmount', () => {
  it("opens, funds and awards at the quote's source_amount", async () => {
    const quoteRequest = await client.prepareQuoteRequest(
      terms({
        depositor: CONTRACT_DEPOSITOR,
        quoteSelector: selectorWallet.address,
        maxSourceAmount: undefined,
      }),
    );
    expect('max_source_amount' in quoteRequest).toBe(false);
    await client.quoteRequests.createQuoteRequest({ requestBody: quoteRequest });
    expect(gateway.received('POST', '/v1/payments/quote-requests')[0].violation).toBeUndefined();

    const { deposit } = await client.prepareQuoteDeposit(depositParams(quoteRequest));
    expect(deposit.input.amount).toBe(BigInt(QUOTE_AMOUNT));
    const { paymentId } = await client.awardQuote(
      awardParams(quoteRequest, {
        selectorSigner: createSenderSigner(CHAIN, { privateKey: selectorWallet.privateKey }),
      }),
    );
    expect(paymentId).toBe(deposit.depositId);
  });

  it('refuses a quote above uint256, which directDeposit cannot take', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms({ maxSourceAmount: undefined }));
    await expectBothRefuse(
      quoteRequest,
      { quote: quote(quoteRequest, { sourceAmount: (1n << 256n).toString() }) },
      'source_amount is not a decimal amount up to 2^256-1',
    );
  });
});

describe('refusals shared by prepareQuoteDeposit and awardQuote', () => {
  it("refuse the gateway's own selector, as prepareQuoteRequest does", async () => {
    await expect(
      client.prepareQuoteRequest(terms({ quoteSelector: GATEWAY_SELECTOR })),
    ).rejects.toThrow("is the gateway's own selector");
    const quoteRequest = {
      ...(await client.prepareQuoteRequest(terms({ quoteSelector: selectorWallet.address }))),
      quote_selector: GATEWAY_SELECTOR,
    };
    await expectBothRefuse(quoteRequest, {}, "is the gateway's own selector");
    await expect(client.prepareQuoteDeposit(depositParams(quoteRequest))).rejects.toThrow(
      'name the depositor or your own account',
    );
    await expect(client.awardQuote(awardParams(quoteRequest))).rejects.toThrow(
      'do not fund again: read getQuoteRequestStatus',
    );
  });

  it('refuse a quote above max_source_amount, and accept one at it', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    await expectBothRefuse(
      quoteRequest,
      { quote: quote(quoteRequest, { sourceAmount: '100001' }) },
      "source_amount 100001 is above the request's max_source_amount 100000",
    );
    const atCap = quote(quoteRequest, { sourceAmount: CAP });
    await client.prepareQuoteDeposit(depositParams(quoteRequest, { quote: atCap }));
    await client.awardQuote(awardParams(quoteRequest, { quote: atCap }));
  });

  it.each<[string, Partial<CreateQuoteRequest>]>([
    ['nonce', { deposit_nonce: '4712' }],
    ['deadline', { fulfillment_deadline: '2035-01-01T00:00:00.000Z' }],
    ['executor', { executor: { deposit: 'settler', reserve: 'settler', fulfill: 'settler' } }],
  ])('refuse a quote for a different quote request: another %s', async (_label, change) => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    await expectBothRefuse(
      quoteRequest,
      { quote: quote({ ...quoteRequest, ...change }) },
      'the quote is not for this quote request',
    );
  });

  it('refuse a settler the reserve could not name', async () => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    await expectBothRefuse(
      quoteRequest,
      { quote: quote(quoteRequest, { settlerAddress: '0x1234' }) },
      'reserve_auth: the settler is not a non-zero address on this chain',
    );
  });

  it('accepts a quote request reserved by the originator for prepareQuoteDeposit and awardQuote', async () => {
    const quoteRequest = JSON.parse(
      JSON.stringify({
        ...(await client.prepareQuoteRequest(terms())),
        executor: { deposit: 'originator', reserve: 'originator', fulfill: 'settler' },
      }),
    ) as CreateQuoteRequest;
    expect(quoteRequest.executor).toEqual({
      deposit: 'originator',
      reserve: 'originator',
      fulfill: 'settler',
    });
    const { deposit } = await client.prepareQuoteDeposit(depositParams(quoteRequest));
    expect(deposit.unreserved.reserver.toLowerCase()).toBe(depositorWallet.address.toLowerCase());
    const { paymentId, request } = await client.awardQuote(awardParams(quoteRequest));
    expect(paymentId).toBe(deposit.depositId);
    expect(request.reserve_auth).toBeDefined();
    expect('sender_auth' in request).toBe(false);
    expect(awards()).toHaveLength(1);
  });

  it.each<[string, Partial<CreateQuoteRequest>]>([
    ['a string executor', { executor: 'originator' }],
    ['no deposit_nonce', { deposit_nonce: undefined }],
    ['a zero max_source_amount', { max_source_amount: '0' }],
  ])('refuse a quote request with %s, which no gateway takes', async (_label, change) => {
    const quoteRequest = JSON.parse(
      JSON.stringify({ ...(await client.prepareQuoteRequest(terms())), ...change }),
    ) as CreateQuoteRequest;
    const params = depositParams(quoteRequest);
    await expect(client.prepareQuoteDeposit(params)).rejects.toBeInstanceOf(DirectDepositRuleError);
    await expect(client.awardQuote(awardParams(quoteRequest))).rejects.toBeInstanceOf(
      DirectDepositRuleError,
    );
    expect(awards()).toHaveLength(0);
  });

  it.each<[string, number | null | undefined, string]>([
    ['version 1', 1, 'gateway_version'],
    ['no version', undefined, 'version_unpublished'],
    ['a null version', null, 'version_unpublished'],
    ['a version this build does not know', 3, 'version_unknown'],
  ])('refuse a gateway that publishes %s, at every step', async (_label, version, reason) => {
    const quoteRequest = await client.prepareQuoteRequest(terms());
    published = version;
    const sign = jest.fn();
    for (const attempt of [
      () => client.prepareQuoteRequest(terms()),
      () => client.prepareQuoteDeposit(depositParams(quoteRequest)),
      () => client.awardQuote(awardParams(quoteRequest, { selectorSigner: { sign } })),
    ]) {
      const refusal = await attempt().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(refusal).toBeInstanceOf(DirectDepositError);
      expect((refusal as DirectDepositError).reason).toBe(reason);
    }
    expect(sign).not.toHaveBeenCalled();
    expect(awards()).toHaveLength(0);
  });

  it.each([1, undefined])(
    'a Permit2 quote request is unaffected by a published direct-deposit version of %s',
    async (version) => {
      published = version;
      const quoteRequest = await client.prepareQuoteRequest(terms({ directDeposit: undefined }));
      const { request } = await client.awardQuote(
        awardParams(quoteRequest, {
          selectorSigner: undefined,
          depositorSigner: createSenderSigner(CHAIN, { privateKey: depositorWallet.privateKey }),
        }),
      );
      expect(request.sender_auth!.signed_messages).toHaveLength(1);
    },
  );
});
