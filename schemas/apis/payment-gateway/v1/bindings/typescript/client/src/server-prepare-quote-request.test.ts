import {
  DEFAULT_FULFILLMENT_DEADLINE_SECONDS,
  DEFAULT_QUOTE_DEADLINE_SECONDS,
  PAYMENT_REQUEST_VERSION,
  PaymentGatewayClient,
} from './index';
import type { CreateQuoteRequest, PrepareQuoteRequestRequest } from './index';
import type { ApiRequestOptions } from './generated/core/ApiRequestOptions';
import { BaseHttpRequest } from './generated/core/BaseHttpRequest';
import { CancelablePromise } from './generated/core/CancelablePromise';
import {
  FIXTURE_DESTINATION_CHAIN,
  FIXTURE_SOURCE_CHAIN,
  fixtureDefaults,
  fixtureDefaultsBody,
} from './test-support/server-prepare-fixtures';

const SOURCE = `${FIXTURE_SOURCE_CHAIN}/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`;
const DESTINATION = `${FIXTURE_DESTINATION_CHAIN}/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831`;
const DEPOSITOR = '0x1111111111111111111111111111111111111111';
const RECIPIENT = '0x2222222222222222222222222222222222222222';
const NOW = Date.parse('2026-12-14T10:00:00.000Z');

/** The caller's terms, in the tokens' smallest units (both USDC, 6 decimals). */
const params = {
  requestId: 'qr-1',
  depositor: DEPOSITOR,
  sourceAsset: SOURCE,
  destinationAsset: DESTINATION,
  destinationAccount: RECIPIENT,
  fulfillmentAmount: '100000000',
  maxSourceAmount: '100500000',
  now: () => NOW,
};

/** A destination token with 18 decimals, so the two legs of a corridor differ in decimals. */
const DESTINATION_18 = `${FIXTURE_DESTINATION_CHAIN}/erc20:0xda10009cbd5d07dd0cecc66161fc93d7c9000da1`;

/** The captured `GET /v1/defaults` body for `chainId`, with {@link DESTINATION_18} on its chain. */
function defaultsBody(chainId: string): { tokens: { address: string; decimals: number }[] } {
  const body = fixtureDefaultsBody('v1', chainId) as {
    tokens: { address: string; decimals: number; symbol: string }[];
  };
  if (chainId === FIXTURE_DESTINATION_CHAIN) {
    body.tokens.push({ address: DESTINATION_18.split(':').pop()!, decimals: 18, symbol: 'DAI' });
  }
  return body;
}

/** `amount` in decimal format as the smallest units of `asset`, by the decimals its chain publishes. */
function toUnits(amount: string, asset: string): string {
  const [chainId, token] = asset.split('/');
  const address = token!.split(':')[1]!.toLowerCase();
  const { decimals } = defaultsBody(chainId!).tokens.find((t) => t.address === address)!;
  const [whole, fraction = ''] = amount.split('.');
  return BigInt(whole + fraction.padEnd(decimals, '0')).toString();
}

/**
 * A gateway that serves the captured `GET /v1/defaults` and builds the quote request a correct
 * gateway would from the prepare body, which `edit` may then change.
 */
async function quoteGateway(edit: (quoteRequest: Record<string, any>) => void = () => {}) {
  const { source, destination } = await fixtureDefaults('v1');
  const prepared: PrepareQuoteRequestRequest[] = [];
  class QuoteGateway extends BaseHttpRequest {
    request<T>(options: ApiRequestOptions): CancelablePromise<T> {
      return new CancelablePromise<T>((resolve, reject) => {
        const chainId = options.query?.chain_id as string | undefined;
        if (options.url === '/v1/defaults' && chainId !== undefined) {
          resolve(defaultsBody(chainId) as T);
        } else if (options.url === '/v1/payments/quote-requests/prepare') {
          const body = options.body as PrepareQuoteRequestRequest;
          prepared.push(body);
          const quote = NOW + body.quote_deadline_seconds! * 1000;
          const quoteRequest: Record<string, any> = {
            version: PAYMENT_REQUEST_VERSION,
            request_id: body.request_id,
            source: { asset_identifier: body.source_asset, account: body.source_account },
            destination: [
              { asset_identifier: body.destination_asset, account: body.destination_account },
            ],
            fulfillment_amount: toUnits(body.fulfillment_amount, body.destination_asset),
            ...(body.max_source_amount !== undefined
              ? { max_source_amount: toUnits(body.max_source_amount, body.source_asset) }
              : {}),
            quote_deadline: new Date(quote).toISOString(),
            fulfillment_deadline: new Date(
              quote + (body.fulfillment_deadline_seconds! - body.quote_deadline_seconds!) * 1000,
            ).toISOString(),
            escrow_contract_address: source.escrowContract,
            quote_selector: body.quote_selector ?? body.source_account,
            fulfillment_verifier: {
              account: source.fulfillmentVerifierAccount,
              endpoint: source.fulfillmentVerifierEndpoint,
            },
            fulfillment_proxy: destination.fulfillmentProxy,
            ...(body.settler_requirements
              ? { settler_requirements: body.settler_requirements }
              : {}),
          };
          edit(quoteRequest);
          resolve({
            quote_request: quoteRequest,
            request_hash: '0x' + 'ab'.repeat(32),
            next_steps: ['submit'],
            submit_endpoint: { method: 'POST', path: '/v1/payments/quote-requests' },
            funds_moved: false,
          } as T);
        } else {
          reject(new Error(`the quote gateway does not serve ${options.method} ${options.url}`));
        }
      });
    }
  }
  return {
    client: new PaymentGatewayClient({ BASE: 'https://gateway.invalid' }, QuoteGateway),
    prepared,
  };
}

describe('PaymentGatewayClient.prepareQuoteRequestOnServer', () => {
  it('sends the terms in decimal units with both windows, and returns the checked quote request', async () => {
    const { client, prepared } = await quoteGateway();
    const quoteRequest: CreateQuoteRequest = await client.prepareQuoteRequestOnServer(params);
    expect(prepared).toEqual([
      {
        request_id: 'qr-1',
        source_asset: SOURCE,
        source_account: DEPOSITOR,
        destination_asset: DESTINATION,
        destination_account: RECIPIENT,
        fulfillment_amount: '100',
        max_source_amount: '100.5',
        quote_deadline_seconds: DEFAULT_QUOTE_DEADLINE_SECONDS,
        fulfillment_deadline_seconds: DEFAULT_FULFILLMENT_DEADLINE_SECONDS,
      },
    ]);
    expect(quoteRequest).toMatchObject({
      request_id: 'qr-1',
      fulfillment_amount: '100000000',
      max_source_amount: '100500000',
      quote_selector: DEPOSITOR,
    });
  });

  it('sends each amount in its own token decimals when the two tokens differ', async () => {
    const { client, prepared } = await quoteGateway();
    const quoteRequest = await client.prepareQuoteRequestOnServer({
      ...params,
      destinationAsset: DESTINATION_18,
      fulfillmentAmount: '1500000000000000000',
      maxSourceAmount: '1520000',
    });
    expect(prepared[0]).toMatchObject({ fulfillment_amount: '1.5', max_source_amount: '1.52' });
    expect(quoteRequest).toMatchObject({
      fulfillment_amount: '1500000000000000000',
      max_source_amount: '1520000',
    });
  });

  it('refuses a quote request the gateway changed, naming the call, before it is posted', async () => {
    const other = '0x7777777777777777777777777777777777777777';
    const { client } = await quoteGateway((q) => (q.destination[0].account = other));
    const refusal = await client.prepareQuoteRequestOnServer(params).catch((e: unknown) => e);
    expect(refusal).toMatchObject({
      name: 'PreparedPaymentMismatchError',
      field: 'destination[0].account',
      requestId: 'qr-1',
      gatewayRequestId: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });

  it('sends no cap, selector or settler requirements it was not given, and accepts none back', async () => {
    const { client, prepared } = await quoteGateway();
    const { maxSourceAmount: _, ...uncapped } = params;
    const quoteRequest = await client.prepareQuoteRequestOnServer(uncapped);
    expect(prepared[0]).not.toHaveProperty('max_source_amount');
    expect(prepared[0]).not.toHaveProperty('quote_selector');
    expect(prepared[0]).not.toHaveProperty('settler_requirements');
    expect(quoteRequest).not.toHaveProperty('max_source_amount');
  });

  it('sends the selector and settler requirements it was given, and checks them back', async () => {
    const selector = '0x8888888888888888888888888888888888888888';
    const settlerRequirements = { blacklist: [`did:pkh:eip155:8453:${selector}`] };
    const { client, prepared } = await quoteGateway(
      (q) => (q.settler_requirements = { blacklist: [] }),
    );
    const refusal = await client
      .prepareQuoteRequestOnServer({ ...params, quoteSelector: selector, settlerRequirements })
      .catch((e: unknown) => e);
    expect(prepared[0]).toMatchObject({
      quote_selector: selector,
      settler_requirements: settlerRequirements,
    });
    expect(refusal).toMatchObject({ field: 'settler_requirements' });
  });

  it("refuses the gateway's own selector before preparing anything", async () => {
    const { source } = await fixtureDefaults('v1');
    const { client, prepared } = await quoteGateway();
    await expect(
      client.prepareQuoteRequestOnServer({ ...params, quoteSelector: source.quoteSelector }),
    ).rejects.toThrow(/the gateway's own selector/);
    expect(prepared).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a quote window that is not whole seconds', { quoteDeadlineSeconds: 2.5 }, /whole seconds/],
    [
      'a fulfillment window that is not whole seconds',
      { fulfillmentDeadlineSeconds: 300.5 },
      /whole seconds/,
    ],
    ['a decimal fulfillmentAmount', { fulfillmentAmount: '1.5' }, /fulfillmentAmount must be/],
    ['a request id outside the pattern', { requestId: 'order:42' }, /requestId/],
    ['a quoteSelector that is not a source account', { quoteSelector: 'nope' }, /./],
    ['a maxSourceAmount that is not a whole number', { maxSourceAmount: '1.5' }, /maxSourceAmount/],
  ])('refuses %s without a request', async (_, change, message) => {
    const { client, prepared } = await quoteGateway();
    await expect(
      client.prepareQuoteRequestOnServer({ ...params, ...change } as never),
    ).rejects.toThrow(message);
    expect(prepared).toEqual([]);
  });
});
