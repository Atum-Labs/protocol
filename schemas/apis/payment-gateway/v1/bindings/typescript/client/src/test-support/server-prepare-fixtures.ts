// POST /v1/payments/prepare responses captured from a gateway, with the GET /v1/defaults bodies it
// served for both legs and when the request was sent and answered. Source eip155:8453, destination
// eip155:42161 with its own fulfillment proxy, depositor the Anvil account the CLI tests sign with.
import { PaymentGatewayClient } from '../index';
import { hashPermitWitnessTransferFrom } from '@atum-labs/evm-escrow-encoding';
import type { ChainDefaults, PreparePaymentResponse } from '../index';
import type { ApiRequestOptions } from '../generated/core/ApiRequestOptions';
import type { AxiosResponse } from 'axios';
import { BaseHttpRequest } from '../generated/core/BaseHttpRequest';
import { CancelablePromise } from '../generated/core/CancelablePromise';
import v1 from './server-prepare-v1.json';
import v2 from './server-prepare-v2.json';

/** The Anvil account 0 key, whose address is the fixtures' depositor. */
export const FIXTURE_DEPOSITOR_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

interface CapturedFixture {
  defaults: Record<string, unknown>;
  prepare: {
    request: Record<string, string | number>;
    sent_at: string;
    received_at: string;
    deposit_request_hash_v2_header: string;
    response_body: string;
  };
}

const FIXTURES: Record<'v1' | 'v2', CapturedFixture> = { v1, v2 };

export const FIXTURE_SOURCE_CHAIN = 'eip155:8453';
export const FIXTURE_DESTINATION_CHAIN = 'eip155:42161';

/** What a caller asked prepare for, in the smallest units the response carries. */
export interface FixtureTerms {
  requestId: string;
  depositor: string;
  sourceAsset: string;
  destinationAsset: string;
  destinationAccount: string;
  fulfillmentAmount: string;
  maxSourceAmount: string;
  quoteDeadlineSeconds: number;
  fulfillmentDeadlineSeconds: number;
}

export interface FixtureCase {
  /** The response body exactly as the gateway sent it. */
  responseBody: string;
  response: PreparePaymentResponse;
  /** The X-Atum-Deposit-Request-Hash-V2 response header. */
  depositRequestHashV2Header: string;
  terms: FixtureTerms;
  sourceDefaults: ChainDefaults;
  destinationDefaults: ChainDefaults;
  sentAt: Date;
  receivedAt: Date;
}

/** The defaults the client reads from the captured GET /v1/defaults bodies. */
export async function fixtureDefaults(
  version: 'v1' | 'v2',
): Promise<{ source: ChainDefaults; destination: ChainDefaults }> {
  const captured = FIXTURES[version].defaults;
  class CapturedDefaults extends BaseHttpRequest {
    request<T>(options: ApiRequestOptions): CancelablePromise<T> {
      const chain = String(options.query?.chain_id);
      return new CancelablePromise<T>((resolve, reject) =>
        chain in captured ? resolve(captured[chain] as T) : reject(new Error(`no ${chain}`)),
      );
    }
  }
  const client = new PaymentGatewayClient({ BASE: 'https://gateway.invalid' }, CapturedDefaults);
  return {
    source: await client.fetchChainDefaults(FIXTURE_SOURCE_CHAIN),
    destination: await client.fetchChainDefaults(FIXTURE_DESTINATION_CHAIN),
  };
}

/** A fixture with its response parsed and the caller's terms in smallest units. */
export async function fixtureCase(version: 'v1' | 'v2'): Promise<FixtureCase> {
  const { prepare } = FIXTURES[version];
  const response = JSON.parse(prepare.response_body) as PreparePaymentResponse;
  const defaults = await fixtureDefaults(version);
  return {
    responseBody: prepare.response_body,
    response,
    depositRequestHashV2Header: prepare.deposit_request_hash_v2_header,
    terms: {
      requestId: String(prepare.request.request_id),
      depositor: String(prepare.request.source_account),
      sourceAsset: String(prepare.request.source_asset),
      destinationAsset: String(prepare.request.destination_asset),
      destinationAccount: String(prepare.request.destination_account),
      // The captured request asked for 1 and 1.02 USDC (6 decimals) in decimal units.
      fulfillmentAmount: '1000000',
      maxSourceAmount: '1020000',
      quoteDeadlineSeconds: Number(prepare.request.quote_deadline_seconds),
      fulfillmentDeadlineSeconds: Number(prepare.request.fulfillment_deadline_seconds),
    },
    sourceDefaults: defaults.source,
    destinationDefaults: defaults.destination,
    sentAt: new Date(prepare.sent_at),
    receivedAt: new Date(prepare.received_at),
  };
}

/** One request the fixture gateway received. */
export interface RecordedCall {
  method: string;
  url: string;
  chainId?: string;
  headers: Record<string, string>;
  body?: unknown;
}

/**
 * A client whose gateway serves a fixture: GET /v1/defaults from the captured bodies, each passed
 * through `defaults` first, and POST /v1/payments/prepare from `prepare`, by default the captured
 * response, with `prepareHeaders`, by default the captured X-Atum-Deposit-Request-Hash-V2. Like
 * the axios transport, prepare's response passes through the client's response interceptors,
 * unless `interceptors` is false, as for a transport that does not run them.
 * POST /v1/payments accepts anything. Either may throw to fail its request. Every request is
 * recorded in `calls`, in order.
 */
export function fixtureGateway(
  version: 'v1' | 'v2',
  {
    prepare = () => JSON.parse(FIXTURES[version].prepare.response_body),
    defaults = (body) => body,
    prepareHeaders = {
      'x-atum-deposit-request-hash-v2': FIXTURES[version].prepare.deposit_request_hash_v2_header,
    },
    interceptors = true,
  }: {
    prepare?: (body: unknown) => unknown;
    defaults?: (body: Record<string, unknown>, chainId: string) => unknown;
    prepareHeaders?: Record<string, string>;
    interceptors?: boolean;
  } = {},
): { client: PaymentGatewayClient; calls: RecordedCall[] } {
  const captured = FIXTURES[version].defaults as Record<string, Record<string, unknown>>;
  const calls: RecordedCall[] = [];
  class FixtureGateway extends BaseHttpRequest {
    request<T>(options: ApiRequestOptions): CancelablePromise<T> {
      const chainId = options.query?.chain_id as string | undefined;
      calls.push({
        method: options.method,
        url: options.url,
        ...(chainId !== undefined ? { chainId } : {}),
        headers: { ...(options.headers as Record<string, string> | undefined) },
        ...(options.body !== undefined ? { body: options.body } : {}),
      });
      return new CancelablePromise<T>((resolve, reject) => {
        try {
          if (options.url === '/v1/defaults' && chainId !== undefined && chainId in captured) {
            resolve(defaults(structuredClone(captured[chainId]!), chainId) as T);
          } else if (options.url === '/v1/payments/prepare') {
            const response = {
              data: prepare(options.body),
              status: 200,
              statusText: 'OK',
              headers: { ...prepareHeaders },
              config: { headers: { ...(options.headers as Record<string, string> | undefined) } },
            } as unknown as AxiosResponse;
            const fns = interceptors ? this.config.interceptors.response._fns : [];
            const observed = fns.reduce<Promise<AxiosResponse>>(
              async (prior, fn) => fn(await prior),
              Promise.resolve(response),
            );
            observed.then((r) => resolve(r.data as T), reject);
          } else if (options.method === 'POST' && options.url === '/v1/payments') {
            resolve({ payment_id: 'fixture-payment', status: 'pending' } as T);
          } else {
            reject(
              new Error(`the fixture gateway does not serve ${options.method} ${options.url}`),
            );
          }
        } catch (error) {
          reject(error);
        }
      });
    }
  }
  return {
    client: new PaymentGatewayClient({ BASE: 'https://gateway.invalid' }, FixtureGateway),
    calls,
  };
}

/** The GET /v1/defaults body the fixture's gateway served for `chainId`. */
export function fixtureDefaultsBody(version: 'v1' | 'v2', chainId: string): unknown {
  return structuredClone(FIXTURES[version].defaults[chainId]);
}

/**
 * The v1 fixture's prepare response as its gateway would answer at `nowMs`: both deadlines and the
 * permit deadline stamped from that clock, and `message` the digest of the restamped permit. Only
 * v1, whose deposit commits neither deadline, stays valid after the restamp.
 */
export function freshPreparedResponse(nowMs: number): PreparePaymentResponse {
  const { prepare } = FIXTURES.v1;
  const response = JSON.parse(prepare.response_body) as PreparePaymentResponse;
  const request = response.payment_request;
  const at = (seconds: number) => new Date(nowMs + seconds * 1000).toISOString();
  request.quote_deadline = at(Number(prepare.request.quote_deadline_seconds));
  request.fulfillment_deadline = at(Number(prepare.request.fulfillment_deadline_seconds));
  const entry = request.sender_auth.signed_messages[0]!;
  const typedData = JSON.parse(entry.message_prehash!);
  typedData.message.deadline = String(Math.floor(Date.parse(request.fulfillment_deadline) / 1000));
  entry.message_prehash = JSON.stringify(typedData);
  entry.message = hashPermitWitnessTransferFrom(typedData);
  return response;
}
