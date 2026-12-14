import { PAYMENT_REQUEST_VERSION } from './index';
import {
  verifyPreparedQuoteRequest,
  type PreparedQuoteRequestExpectations,
} from './prepared-quote-request';
import type { PrepareQuoteRequestResponse } from './generated/types.gen';
import captured from './test-support/quote-prepare-captured.json';

const SOURCE = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const DESTINATION = 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const DEPOSITOR = '0x1111111111111111111111111111111111111111';
const RECIPIENT = '0x2222222222222222222222222222222222222222';
const SENT_AT = new Date('2026-12-14T10:00:00.000Z');

/** What the caller asked for and the corridor it resolved, as the client holds them. */
function expectations(): PreparedQuoteRequestExpectations {
  return {
    requestId: 'qr-1',
    depositor: DEPOSITOR,
    sourceAsset: SOURCE,
    destinationAsset: DESTINATION,
    destinationAccount: RECIPIENT,
    fulfillmentAmount: '100000000',
    maxSourceAmount: '100500000',
    quoteSelector: DEPOSITOR,
    settlerRequirements: {
      whitelist: ['did:pkh:eip155:8453:0x3333333333333333333333333333333333333333'],
    },
    escrowContract: '0x4444444444444444444444444444444444444444',
    fulfillmentVerifier: {
      account: '0x5555555555555555555555555555555555555555',
      endpoint: 'https://verifier.example.com',
    },
    fulfillmentProxy: '0x6666666666666666666666666666666666666666',
    quoteDeadlineSeconds: 3,
    fulfillmentDeadlineSeconds: 300,
    sentAt: SENT_AT,
    receivedAt: new Date(SENT_AT.getTime() + 200),
  };
}

/** A response the gateway would send for {@link expectations}. */
function response(): PrepareQuoteRequestResponse {
  const e = expectations();
  return {
    quote_request: {
      version: PAYMENT_REQUEST_VERSION,
      request_id: e.requestId,
      source: { asset_identifier: SOURCE, account: DEPOSITOR },
      destination: [{ asset_identifier: DESTINATION, account: RECIPIENT }],
      fulfillment_amount: e.fulfillmentAmount,
      max_source_amount: e.maxSourceAmount,
      quote_deadline: '2026-12-14T10:00:03.100Z',
      fulfillment_deadline: '2026-12-14T10:05:00.100Z',
      escrow_contract_address: e.escrowContract,
      quote_selector: DEPOSITOR,
      fulfillment_verifier: e.fulfillmentVerifier,
      fulfillment_proxy: e.fulfillmentProxy,
      settler_requirements: e.settlerRequirements,
    },
    request_hash: '0x' + 'ab'.repeat(32),
    next_steps: ['submit'],
    submit_endpoint: { method: 'POST', path: '/v1/payments/quote-requests' },
    funds_moved: false,
  };
}

type Mutable = Record<string, any>;

/** The error verifyPreparedQuoteRequest throws for a copy of the response after `mutate`. */
function refusalOf(
  mutate: (r: Mutable) => void,
  overrides: Partial<PreparedQuoteRequestExpectations> = {},
): unknown {
  const r = structuredClone(response()) as Mutable;
  mutate(r);
  try {
    verifyPreparedQuoteRequest(r as PrepareQuoteRequestResponse, {
      ...expectations(),
      ...overrides,
    });
  } catch (error) {
    return error;
  }
  throw new Error('the mutated response was accepted');
}

/** A mismatch naming `field`. */
const mismatch = (field: string) =>
  expect.objectContaining({ name: 'PreparedPaymentMismatchError', field });

describe('verifyPreparedQuoteRequest', () => {
  it('returns the quote request of a response that matches, without request_hash', () => {
    const r = response();
    expect(verifyPreparedQuoteRequest(r, expectations())).toEqual(r.quote_request);
  });

  describe('refuses an envelope that is not a quote request ready to post', () => {
    it.each<[string, string, (r: Mutable) => void]>([
      ['a signing step', 'next_steps', (r) => (r.next_steps = ['sign_sender_auth', 'submit'])],
      ['an unknown step', 'next_steps', (r) => (r.next_steps = ['submit', 'confirm'])],
      ['another endpoint', 'submit_endpoint', (r) => (r.submit_endpoint.path = '/v1/payments')],
      ['funds moved', 'funds_moved', (r) => (r.funds_moved = true)],
    ])('%s', (_, field, mutate) => {
      expect(refusalOf(mutate)).toEqual(mismatch(field));
    });
  });

  describe('refuses a quote request that is not the one asked for', () => {
    const other = '0x7777777777777777777777777777777777777777';
    it.each<[string, (r: Mutable) => void]>([
      ['request_id', (r) => (r.quote_request.request_id = 'qr-2')],
      ['source.account', (r) => (r.quote_request.source.account = other)],
      [
        'source.asset_identifier',
        (r) => (r.quote_request.source.asset_identifier = `eip155:8453/erc20:${other}`),
      ],
      ['destination', (r) => r.quote_request.destination.push(r.quote_request.destination[0])],
      ['destination[0].account', (r) => (r.quote_request.destination[0].account = other)],
      [
        'destination[0].asset_identifier',
        (r) => (r.quote_request.destination[0].asset_identifier = `eip155:10/erc20:${other}`),
      ],
      ['fulfillment_amount', (r) => (r.quote_request.fulfillment_amount = '100000001')],
      ['max_source_amount', (r) => (r.quote_request.max_source_amount = '200000000')],
      ['max_source_amount', (r) => delete r.quote_request.max_source_amount],
    ])('%s', (field, mutate) => {
      expect(refusalOf(mutate)).toEqual(mismatch(field));
    });

    it('max_source_amount when none was asked for', () => {
      expect(refusalOf(() => {}, { maxSourceAmount: undefined })).toEqual(
        mismatch('max_source_amount'),
      );
    });

    it('accepts no max_source_amount when none was asked for', () => {
      const r = response();
      delete r.quote_request.max_source_amount;
      expect(() =>
        verifyPreparedQuoteRequest(r, { ...expectations(), maxSourceAmount: undefined }),
      ).not.toThrow();
    });

    it('accepts accounts and token addresses in another letter case', () => {
      const r = response();
      r.quote_request.source.account = DEPOSITOR.toUpperCase().replace('0X', '0x');
      r.quote_request.destination[0]!.asset_identifier = DESTINATION.toLowerCase();
      expect(() => verifyPreparedQuoteRequest(r, expectations())).not.toThrow();
    });
  });

  describe('refuses a quote request off the corridor or with terms not sent', () => {
    const other = '0x7777777777777777777777777777777777777777';
    it.each<[string, (r: Mutable) => void]>([
      ['quote_selector', (r) => (r.quote_request.quote_selector = other)],
      ['escrow_contract_address', (r) => (r.quote_request.escrow_contract_address = other)],
      [
        'fulfillment_verifier.account',
        (r) => (r.quote_request.fulfillment_verifier.account = other),
      ],
      [
        'fulfillment_verifier.endpoint',
        (r) => (r.quote_request.fulfillment_verifier.endpoint = 'https://other.example.com'),
      ],
      ['fulfillment_proxy', (r) => (r.quote_request.fulfillment_proxy = other)],
      [
        'settler_requirements',
        (r) => (r.quote_request.settler_requirements.whitelist = [`did:pkh:eip155:8453:${other}`]),
      ],
      ['settler_requirements', (r) => delete r.quote_request.settler_requirements],
      ['quote_request', (r) => (r.quote_request.settler_auth_required = { required: true })],
      ['version', (r) => (r.quote_request.version = '2.0')],
    ])('%s', (field, mutate) => {
      expect(refusalOf(mutate)).toEqual(mismatch(field));
    });

    it('settler_requirements when none was sent', () => {
      expect(refusalOf(() => {}, { settlerRequirements: undefined })).toEqual(
        mismatch('settler_requirements'),
      );
    });
  });

  // POST /v1/payments/quote-requests reads the quote request strictly, so one it would refuse is
  // refused here, before it is posted.
  describe('refuses a quote request the strict reader refuses', () => {
    it.each<[string, (r: Mutable) => void]>([
      ['a member inside source', (r) => (r.quote_request.source.memo = 'x')],
      ['a member inside destination[0]', (r) => (r.quote_request.destination[0].memo = 'x')],
      [
        'a member inside fulfillment_verifier',
        (r) => (r.quote_request.fulfillment_verifier.memo = 'x'),
      ],
      ['a number max_source_amount', (r) => (r.quote_request.max_source_amount = 100500000)],
      [
        'an array fulfillment_verifier.endpoint',
        (r) => (r.quote_request.fulfillment_verifier.endpoint = ['https://verifier.example.com']),
      ],
      ['no escrow_contract_address', (r) => delete r.quote_request.escrow_contract_address],
    ])('%s', (_, mutate) => {
      expect(refusalOf(mutate)).toEqual(mismatch('quote_request'));
    });
  });

  describe('refuses deadlines that are not the windows asked for', () => {
    it.each<[string, string, (r: Mutable) => void]>([
      [
        'a fulfillment deadline a minute off the requested gap',
        'fulfillment_deadline',
        (r) => (r.quote_request.fulfillment_deadline = '2026-12-14T10:06:00.100Z'),
      ],
      [
        'a quote deadline an hour ahead',
        'quote_deadline',
        (r) => {
          r.quote_request.quote_deadline = '2026-12-14T11:00:03.100Z';
          r.quote_request.fulfillment_deadline = '2026-12-14T11:05:00.100Z';
        },
      ],
      [
        'a quote deadline already past',
        'quote_deadline',
        (r) => {
          r.quote_request.quote_deadline = '2026-12-14T09:50:03.100Z';
          r.quote_request.fulfillment_deadline = '2026-12-14T09:55:00.100Z';
        },
      ],
      [
        'a quote deadline that is not a time',
        'quote_deadline',
        (r) => (r.quote_request.quote_deadline = 'soon'),
      ],
    ])('%s', (_, field, mutate) => {
      expect(refusalOf(mutate)).toEqual(mismatch(field));
    });

    it('accepts a gateway clock a minute ahead of the caller', () => {
      const r = response();
      r.quote_request.quote_deadline = '2026-12-14T10:01:03.100Z';
      r.quote_request.fulfillment_deadline = '2026-12-14T10:06:00.100Z';
      expect(() => verifyPreparedQuoteRequest(r, expectations())).not.toThrow();
    });
  });

  it('accepts the quote request the gateway handler built for the captured request', () => {
    const { request } = captured;
    const corridor = {
      // The corridor of the handler tests' gateway, for eip155:8453.
      escrowContract: '0x1111111111111111111111111111111111111111',
      fulfillmentVerifier: {
        account: '0x4444444444444444444444444444444444444444',
        endpoint: 'http://verifill:8088',
      },
      fulfillmentProxy: '0x2222222222222222222222222222222222222222',
    };
    const response = JSON.parse(captured.response_body) as PrepareQuoteRequestResponse;
    expect(
      verifyPreparedQuoteRequest(response, {
        requestId: request.request_id,
        depositor: request.source_account,
        sourceAsset: request.source_asset,
        destinationAsset: request.destination_asset,
        destinationAccount: request.destination_account,
        // 1.5 and 1.52 USDC, 6 decimals.
        fulfillmentAmount: '1500000',
        maxSourceAmount: '1520000',
        quoteSelector: request.source_account,
        settlerRequirements: request.settler_requirements,
        ...corridor,
        quoteDeadlineSeconds: request.quote_deadline_seconds,
        fulfillmentDeadlineSeconds: request.fulfillment_deadline_seconds,
        sentAt: new Date(captured.sent_at),
        receivedAt: new Date(captured.received_at),
      }),
    ).toEqual(response.quote_request);
  });
});
