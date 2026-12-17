import { recoverAddress } from 'ethers';
import { assertServerPreparable, listedDecimals, unitsToDecimal } from './server-prepare';
import { fixtureCase, fixtureGateway } from './test-support/server-prepare-fixtures';
import type { FixtureCase } from './test-support/server-prepare-fixtures';
import {
  FIXTURE_DEPOSITOR_KEY,
  FIXTURE_DESTINATION_CHAIN,
  FIXTURE_SOURCE_CHAIN,
} from './test-support/server-prepare-fixtures';
import {
  ApiError,
  DEFAULT_FULFILLMENT_DEADLINE_SECONDS,
  DEFAULT_PAYMENT_QUOTE_DEADLINE_SECONDS,
  GatewayTimeoutError,
  serverPreparedPaymentShadow,
  signPaymentRequest,
  submitPaymentShadow,
} from './index';
import { createSenderSigner } from './signers';

describe('unitsToDecimal', () => {
  it.each<[string, number, string]>([
    ['1020000', 6, '1.02'],
    ['1000000', 6, '1'],
    ['1', 6, '0.000001'],
    ['100150', 6, '0.10015'],
    ['1500000000000000000', 18, '1.5'],
    ['1', 18, '0.000000000000000001'],
    ['42', 0, '42'],
  ])('writes %s units with %i decimals as %s', (units, decimals, expected) => {
    expect(unitsToDecimal(units, decimals)).toBe(expected);
  });
});

describe('listedDecimals', () => {
  const asset = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  const usdc = {
    symbol: 'USDC',
    address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    decimals: 6,
  };

  it('reads the decimals of the listed token, matching EVM hex in any case', () => {
    expect(listedDecimals({ tokens: [usdc] }, asset)).toBe(6);
  });

  it.each<[string, unknown]>([
    ['no token list', {}],
    ['an empty token list', { tokens: [] }],
    ['another token', { tokens: [{ ...usdc, address: '0x' + '1'.repeat(40) }] }],
    ['decimals that are not an integer', { tokens: [{ ...usdc, decimals: 6.5 }] }],
    ['decimals as a string', { tokens: [{ ...usdc, decimals: '6' }] }],
    ['decimals above 36', { tokens: [{ ...usdc, decimals: 37 }] }],
  ])('refuses %s', (_, defaults) => {
    expect(() => listedDecimals(defaults, asset)).toThrow(
      `the gateway lists no decimals for ${asset}`,
    );
  });
});

describe('assertServerPreparable', () => {
  const evm = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  const windows = { quoteDeadlineSeconds: 3, fulfillmentDeadlineSeconds: 300 };

  it('accepts an EVM source with whole-second windows', () => {
    expect(() => assertServerPreparable(evm, windows)).not.toThrow();
  });

  it.each([
    'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    'tron:0x2b6653dc/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  ])('refuses a source that is not EVM: %s', (source) => {
    expect(() => assertServerPreparable(source, windows)).toThrow(
      /prepares EVM Permit2 deposits only/,
    );
  });

  it.each([
    { quoteDeadlineSeconds: 2.5, fulfillmentDeadlineSeconds: 300 },
    { quoteDeadlineSeconds: 3, fulfillmentDeadlineSeconds: 300.5 },
  ])('refuses a window that is not whole seconds: %p', (w) => {
    expect(() => assertServerPreparable(evm, w)).toThrow(/whole seconds/);
  });
});

describe('PaymentGatewayClient.preparePaymentOnServer', () => {
  /** The fixture's terms as the method takes them, with its clock at the capture's send time. */
  const paramsOf = (f: FixtureCase) => ({ ...f.terms, now: () => f.sentAt.getTime() });

  it('refuses a source that is not EVM without a request', async () => {
    const f = await fixtureCase('v1');
    const { client, calls } = fixtureGateway('v1');
    await expect(
      client.preparePaymentOnServer({
        ...paramsOf(f),
        sourceAsset:
          'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        depositor: '7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV',
      }),
    ).rejects.toThrow(/prepares EVM Permit2 deposits only/);
    expect(calls).toEqual([]);
  });

  it.each(['v1', 'v2'] as const)(
    'prepares the %s fixture with decimal amounts and both windows, and returns it checked',
    async (version) => {
      const f = await fixtureCase(version);
      const { client, calls } = fixtureGateway(version);

      const prepared = await client.preparePaymentOnServer(paramsOf(f));

      expect(prepared.paymentRequest).toEqual(f.response.payment_request);
      // @ts-expect-error request_hash is not checked against the request, so it is not returned
      expect(prepared.requestHash).toBeUndefined();
      expect(prepared.depositRequestHashVersion).toBe(version === 'v2' ? 2 : 1);
      const prepare = calls.filter((c) => c.url === '/v1/payments/prepare');
      expect(prepare.map((c) => c.body)).toEqual([
        {
          request_id: f.terms.requestId,
          source_asset: f.terms.sourceAsset,
          source_account: f.terms.depositor,
          destination_asset: f.terms.destinationAsset,
          destination_account: f.terms.destinationAccount,
          max_source_amount: '1.02',
          fulfillment_amount: '1',
          quote_deadline_seconds: 30,
          fulfillment_deadline_seconds: 600,
        },
      ]);
    },
  );

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a fulfillment amount in decimal', { fulfillmentAmount: '1.5' }, /fulfillmentAmount/],
    ['a zero fulfillment amount', { fulfillmentAmount: '0' }, /fulfillmentAmount/],
    ['a fulfillment amount with a leading zero', { fulfillmentAmount: '01' }, /fulfillmentAmount/],
    ['no spend cap', { maxSourceAmount: undefined }, /max_source_amount|maxSourceAmount/],
    ['a request id the gateway cannot read', { requestId: 'a b' }, /requestId/],
    ['a fractional window', { quoteDeadlineSeconds: 2.5 }, /whole seconds/],
  ])('refuses %s without a request', async (_, change, message) => {
    const f = await fixtureCase('v1');
    const { client, calls } = fixtureGateway('v1');
    await expect(
      client.preparePaymentOnServer({ ...paramsOf(f), ...change } as never),
    ).rejects.toThrow(message);
    expect(calls).toEqual([]);
  });

  it('names the request id and the X-Request-ID it sent when the check refuses the response', async () => {
    const f = await fixtureCase('v2');
    const { client, calls } = fixtureGateway('v2', {
      prepare: () => {
        const response = structuredClone(f.response);
        response.payment_request.escrow_contract_address = '0x' + '9'.repeat(40);
        return response;
      },
    });

    const refusal = await client.preparePaymentOnServer(paramsOf(f)).catch((e: unknown) => e);

    const [prepare] = calls.filter((c) => c.url === '/v1/payments/prepare');
    const sent = prepare!.headers['X-Request-ID'];
    expect(sent).toMatch(/^[0-9a-f]{32}$/);
    expect(refusal).toEqual(
      expect.objectContaining({
        name: 'PreparedPaymentMismatchError',
        field: 'escrow_contract_address',
        expected: f.sourceDefaults.escrowContract,
        actual: '0x' + '9'.repeat(40),
        requestId: f.terms.requestId,
        gatewayRequestId: sent,
      }),
    );
    expect((refusal as Error).message).toContain(f.terms.requestId);
    expect((refusal as Error).message).toContain(sent);
  });

  it('sends the default windows when none are given', async () => {
    const f = await fixtureCase('v1');
    const { client, calls } = fixtureGateway('v1');
    const { quoteDeadlineSeconds: _q, fulfillmentDeadlineSeconds: _f, ...params } = paramsOf(f);

    // The fixture was prepared with other windows, so its deadlines are refused; only the
    // request matters here.
    await client.preparePaymentOnServer(params).catch(() => undefined);

    const [prepare] = calls.filter((c) => c.url === '/v1/payments/prepare');
    expect(prepare!.body).toEqual(
      expect.objectContaining({
        quote_deadline_seconds: DEFAULT_PAYMENT_QUOTE_DEADLINE_SECONDS,
        fulfillment_deadline_seconds: DEFAULT_FULFILLMENT_DEADLINE_SECONDS,
      }),
    );
  });

  it("reads both tokens' decimals, then both corridors, then prepares", async () => {
    const f = await fixtureCase('v1');
    const { client, calls } = fixtureGateway('v1');
    const reads: string[] = [];
    const getDefaults = client.chainDefaults.getDefaults.bind(client.chainDefaults);
    jest.spyOn(client.chainDefaults, 'getDefaults').mockImplementation((data) => {
      reads.push(`defaults ${data?.chainId}`);
      return getDefaults(data);
    });
    const fetchChainDefaults = client.fetchChainDefaults.bind(client);
    jest.spyOn(client, 'fetchChainDefaults').mockImplementation((chainId) => {
      reads.push(`corridor ${chainId}`);
      return fetchChainDefaults(chainId);
    });

    await client.preparePaymentOnServer(paramsOf(f));

    expect(calls.map((c) => c.url)).toEqual([
      '/v1/defaults',
      '/v1/defaults',
      '/v1/defaults',
      '/v1/defaults',
      '/v1/payments/prepare',
    ]);
    // fetchChainDefaults reads through getDefaults too, so each corridor read logs both.
    expect(reads).toEqual([
      `defaults ${FIXTURE_SOURCE_CHAIN}`,
      `defaults ${FIXTURE_DESTINATION_CHAIN}`,
      `corridor ${FIXTURE_SOURCE_CHAIN}`,
      `defaults ${FIXTURE_SOURCE_CHAIN}`,
      `corridor ${FIXTURE_DESTINATION_CHAIN}`,
      `defaults ${FIXTURE_DESTINATION_CHAIN}`,
    ]);
  });

  describe('resolvedDefaults', () => {
    const otherAddress = '0x' + '5'.repeat(40);

    it('checks the prepared corridor against a pinned source, not what the gateway publishes', async () => {
      const f = await fixtureCase('v1');
      const { client } = fixtureGateway('v1');

      await expect(
        client.preparePaymentOnServer({
          ...paramsOf(f),
          resolvedDefaults: { source: { ...f.sourceDefaults, escrowContract: otherAddress } },
        }),
      ).rejects.toThrow(expect.objectContaining({ field: 'escrow_contract_address' }));
    });

    it("checks the prepared fulfillment proxy against a pinned destination's", async () => {
      const f = await fixtureCase('v1');
      const { client } = fixtureGateway('v1');

      await expect(
        client.preparePaymentOnServer({
          ...paramsOf(f),
          resolvedDefaults: { destination: { fulfillmentProxy: otherAddress } },
        }),
      ).rejects.toThrow(expect.objectContaining({ field: 'fulfillment_proxy' }));
    });

    it('reads the depositRequestHash versions from the gateway when the pinned source has none', async () => {
      const f = await fixtureCase('v2');
      const { client } = fixtureGateway('v2');
      const pinned = {
        ...f.sourceDefaults,
        depositRequestHashVersion: undefined,
        depositRequestHashVersions: undefined,
      };

      const prepared = await client.preparePaymentOnServer({
        ...paramsOf(f),
        resolvedDefaults: { source: pinned },
      });

      expect(prepared.depositRequestHashVersion).toBe(2);
    });

    it('reads neither corridor from the gateway when both sides are pinned with versions', async () => {
      const f = await fixtureCase('v2');
      const { client } = fixtureGateway('v2');
      const fetchChainDefaults = jest.spyOn(client, 'fetchChainDefaults');

      await client.preparePaymentOnServer({
        ...paramsOf(f),
        resolvedDefaults: { source: f.sourceDefaults, destination: f.destinationDefaults },
      });

      expect(fetchChainDefaults).not.toHaveBeenCalled();
    });
  });

  it.each(['source', 'destination'] as const)(
    'refuses a %s token the gateway lists no decimals for, before preparing',
    async (leg) => {
      const f = await fixtureCase('v1');
      const chain = leg === 'source' ? FIXTURE_SOURCE_CHAIN : FIXTURE_DESTINATION_CHAIN;
      const { client, calls } = fixtureGateway('v1', {
        defaults: (body, chainId) => (chainId === chain ? { ...body, tokens: [] } : body),
      });
      const asset = leg === 'source' ? f.terms.sourceAsset : f.terms.destinationAsset;

      await expect(client.preparePaymentOnServer(paramsOf(f))).rejects.toThrow(
        `the gateway lists no decimals for ${asset}`,
      );
      expect(calls.filter((c) => c.url === '/v1/payments/prepare')).toEqual([]);
    },
  );

  it.each<[string, () => unknown]>([
    [
      'a 501',
      () =>
        new ApiError(
          { method: 'POST', url: '/v1/payments/prepare' },
          {
            url: '/v1/payments/prepare',
            ok: false,
            status: 501,
            statusText: 'Not Implemented',
            body: { code: 'NOT_IMPLEMENTED', message: 'prepare is not enabled' },
          },
          'Not available on this gateway for the source chain',
        ),
    ],
    [
      'a 429',
      () =>
        new ApiError(
          { method: 'POST', url: '/v1/payments/prepare' },
          {
            url: '/v1/payments/prepare',
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            body: { code: 'RATE_LIMITED', message: 'slow down' },
          },
          'Generic Error',
        ),
    ],
    ['a timeout', () => new GatewayTimeoutError('https://gateway.invalid', 30_000)],
  ])('lets %s from prepare through as it is', async (_, error) => {
    const f = await fixtureCase('v1');
    const thrown = error();
    const { client } = fixtureGateway('v1', {
      prepare: () => {
        throw thrown;
      },
    });
    await expect(client.preparePaymentOnServer(paramsOf(f))).rejects.toBe(thrown);
  });

  it.each(['v1', 'v2'] as const)(
    'submits the %s request it prepared, signed, with the prepare producer and the v2',
    async (version) => {
      const f = await fixtureCase(version);
      const { client, calls } = fixtureGateway(version);
      const signer = createSenderSigner(FIXTURE_SOURCE_CHAIN, {
        provider: 'raw',
        privateKey: FIXTURE_DEPOSITOR_KEY,
      });

      const prepared = await client.preparePaymentOnServer(paramsOf(f));
      const signed = await signPaymentRequest(prepared.paymentRequest, signer);
      await client.payments.submitPayment({
        requestBody: signed,
        ...submitPaymentShadow(serverPreparedPaymentShadow(prepared)),
      });

      const [submit] = calls.filter((c) => c.method === 'POST' && c.url === '/v1/payments');
      const unsigned = structuredClone(submit!.body) as typeof signed;
      const [entry] = unsigned.sender_auth.signed_messages;
      expect(recoverAddress(entry!.message, entry!.signature)).toBe(f.terms.depositor);
      unsigned.sender_auth.signed_messages[0]!.signature = '';
      expect(unsigned).toEqual(f.response.payment_request);
      expect(submit!.headers).toEqual(
        expect.objectContaining({
          'X-Atum-Producer': 'prepare',
          'X-Atum-Deposit-Request-Hash-V2': f.depositRequestHashV2Header,
        }),
      );
    },
  );

  it("echoes the gateway's X-Atum-Deposit-Request-Hash-V2 rather than recomputing it", async () => {
    const f = await fixtureCase('v2');
    const sent = '0x' + 'cd'.repeat(32);
    const { client, calls } = fixtureGateway('v2', {
      prepareHeaders: { 'x-atum-deposit-request-hash-v2': sent },
    });

    const prepared = await client.preparePaymentOnServer(paramsOf(f));
    await client.payments.submitPayment({
      requestBody: prepared.paymentRequest,
      ...submitPaymentShadow(serverPreparedPaymentShadow(prepared)),
    });

    const [submit] = calls.filter((c) => c.method === 'POST' && c.url === '/v1/payments');
    expect(submit!.headers).toEqual(
      expect.objectContaining({
        'X-Atum-Producer': 'prepare',
        'X-Atum-Deposit-Request-Hash-V2': sent,
      }),
    );
  });

  it('sends the prepare producer alone when the gateway sent no v2 header', async () => {
    const f = await fixtureCase('v2');
    const { client, calls } = fixtureGateway('v2', { prepareHeaders: {} });

    const prepared = await client.preparePaymentOnServer(paramsOf(f));
    await client.payments.submitPayment({
      requestBody: prepared.paymentRequest,
      ...submitPaymentShadow(serverPreparedPaymentShadow(prepared)),
    });

    expect(prepared.depositRequestHashV2).toBeNull();
    const [submit] = calls.filter((c) => c.method === 'POST' && c.url === '/v1/payments');
    expect(submit!.headers['X-Atum-Producer']).toBe('prepare');
    // The generated service lists the header unset; the transport sends only defined values.
    expect(submit!.headers['X-Atum-Deposit-Request-Hash-V2']).toBeUndefined();
  });

  it('sends no shadow when the transport never showed it the prepare response', async () => {
    const f = await fixtureCase('v2');
    const { client, calls } = fixtureGateway('v2', { interceptors: false });

    const prepared = await client.preparePaymentOnServer(paramsOf(f));
    await client.payments.submitPayment({
      requestBody: prepared.paymentRequest,
      ...submitPaymentShadow(serverPreparedPaymentShadow(prepared)),
    });

    expect(prepared).not.toHaveProperty('depositRequestHashV2');
    const [submit] = calls.filter((c) => c.method === 'POST' && c.url === '/v1/payments');
    // Neither `prepare` without a v2, which reads as a refusal, nor the SDK's own `sdk-ts`.
    expect(submit!.headers['X-Atum-Producer']).toBeUndefined();
    expect(submit!.headers['X-Atum-Deposit-Request-Hash-V2']).toBeUndefined();
  });

  it("leaves the client's own response interceptors as they were", async () => {
    const f = await fixtureCase('v2');
    const { client } = fixtureGateway('v2');
    const { interceptors } = client.request.config;
    const before = interceptors.response._fns;

    await client.preparePaymentOnServer(paramsOf(f));

    expect(interceptors.response._fns).toBe(before);
  });
});
