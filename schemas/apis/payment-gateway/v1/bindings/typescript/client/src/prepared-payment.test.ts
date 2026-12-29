import { TypedDataEncoder } from 'ethers';
import * as senderAuth from '@atum-labs/payment-request-sender-auth';
import { PERMIT2_CONTRACT_ADDRESS } from '@atum-labs/evm-escrow-encoding';
import { PAYMENT_REQUEST_VERSION } from './index';
import { PreparedPaymentMismatchError, verifyPreparedPayment } from './prepared-payment';
import {
  fixtureCase,
  fixtureDefaults,
  type FixtureCase,
} from './test-support/server-prepare-fixtures';

/** The verifier's expectations for a fixture, as the caller holds them. */
function expectationsOf(f: FixtureCase) {
  return {
    ...f.terms,
    sourceDefaults: f.sourceDefaults,
    destinationDefaults: f.destinationDefaults,
    sentAt: f.sentAt,
    receivedAt: f.receivedAt,
  };
}

type Mutable = Record<string, any>;

/** The error verifyPreparedPayment throws for a copy of the fixture's response after `mutate`. */
function refusalOf(
  f: FixtureCase,
  mutate: (response: Mutable) => void,
  overrides: Partial<ReturnType<typeof expectationsOf>> = {},
): unknown {
  const response = structuredClone(f.response) as Mutable;
  mutate(response);
  try {
    verifyPreparedPayment(response as FixtureCase['response'], {
      ...expectationsOf(f),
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

/**
 * Rewrites the permit's EIP-712 typed data in `message_prehash`. With `rehash`, `message` becomes
 * the digest of the rewritten typed data, so only the edited term differs.
 */
function withTypedData(r: Mutable, edit: (typedData: Mutable) => void, rehash = false): void {
  const entry = r.payment_request.sender_auth.signed_messages[0];
  const typedData = JSON.parse(entry.message_prehash);
  edit(typedData);
  entry.message_prehash = JSON.stringify(typedData);
  if (rehash) {
    const { EIP712Domain: _, ...types } = typedData.types;
    const { name, chainId, verifyingContract } = typedData.domain;
    entry.message = TypedDataEncoder.hash(
      { name, chainId, verifyingContract },
      types,
      typedData.message,
    );
  }
}

describe('verifyPreparedPayment', () => {
  it('accepts a prepared depositRequestHash v2 request and reports v2', async () => {
    const f = await fixtureCase('v2');

    const verified = verifyPreparedPayment(f.response, expectationsOf(f));

    expect(verified.depositRequestHashVersion).toBe(2);
    expect(verified.paymentRequest).toEqual(f.response.payment_request);
  });

  it('accepts a prepared depositRequestHash v1 request where the defaults list only v1', async () => {
    const f = await fixtureCase('v1');

    expect(verifyPreparedPayment(f.response, expectationsOf(f)).depositRequestHashVersion).toBe(1);
  });

  it('refuses a v1 deposit where the defaults list v2, and a v2 deposit where they do not', async () => {
    const v1 = await fixtureCase('v1');
    const v2 = await fixtureCase('v2');
    const v2Defaults = await fixtureDefaults('v2');
    const v1Defaults = await fixtureDefaults('v1');

    expect(() =>
      verifyPreparedPayment(v1.response, {
        ...expectationsOf(v1),
        sourceDefaults: v2Defaults.source,
        destinationDefaults: v2Defaults.destination,
      }),
    ).toThrow(
      expect.objectContaining({
        name: PreparedPaymentMismatchError.name,
        field: 'depositRequestHashVersion',
        expected: '2',
        actual: '1',
      }),
    );
    expect(() =>
      verifyPreparedPayment(v2.response, {
        ...expectationsOf(v2),
        sourceDefaults: v1Defaults.source,
        destinationDefaults: v1Defaults.destination,
      }),
    ).toThrow(
      expect.objectContaining({ field: 'depositRequestHashVersion', expected: '1', actual: '2' }),
    );
  });

  it.each([
    ['an unknown step', ['sign_sender_auth', 'attest', 'submit']],
    ['no steps', []],
    ['no submit', ['sign_sender_auth']],
    ['the steps out of order', ['submit', 'sign_sender_auth']],
  ])('refuses next_steps with %s', async (_, steps) => {
    const f = await fixtureCase('v2');
    expect(refusalOf(f, (r) => (r.next_steps = steps))).toEqual(mismatch('next_steps'));
  });

  it.each<[string, string, (r: Mutable) => void]>([
    ['another submit method', 'submit_endpoint', (r) => (r.submit_endpoint.method = 'PUT')],
    ['another submit path', 'submit_endpoint', (r) => (r.submit_endpoint.path = '/v1/x')],
    ['funds already moved', 'funds_moved', (r) => (r.funds_moved = true)],
    [
      'an uppercase request_hash',
      'request_hash',
      (r) => (r.request_hash = r.request_hash.toUpperCase()),
    ],
    ['a short request_hash', 'request_hash', (r) => (r.request_hash = r.request_hash.slice(0, 40))],
    ['no request_hash', 'request_hash', (r) => delete r.request_hash],
    ['no next_steps', 'next_steps', (r) => delete r.next_steps],
    ['no submit_endpoint', 'submit_endpoint', (r) => delete r.submit_endpoint],
    ['no funds_moved', 'funds_moved', (r) => delete r.funds_moved],
    ['no payment_request', 'payment_request', (r) => delete r.payment_request],
  ])('refuses a response with %s', async (_, field, mutate) => {
    const f = await fixtureCase('v2');
    expect(refusalOf(f, mutate)).toEqual(mismatch(field));
  });

  // A member the gateway does not emit could change who may bid or what the payment carries, and
  // the deposit's commitment does not cover every member, so anything else is refused.
  it.each<[string, string, (r: Mutable) => void]>([
    ...[
      'settler_requirements',
      'settler_auth_required',
      'executor',
      'originator_auth',
      'presentation',
      'proof',
      'verifiableCredential',
    ].map((m): [string, string, (r: Mutable) => void] => [
      m,
      'payment_request',
      (r) => (r.payment_request[m] = m === 'settler_auth_required' ? true : {}),
    ]),
    ['source.extra', 'payment_request.source', (r) => (r.payment_request.source.extra = 'x')],
    [
      'destination[0].extra',
      'payment_request.destination[0]',
      (r) => (r.payment_request.destination[0].extra = 'x'),
    ],
    [
      'fulfillment_verifier.extra',
      'payment_request.fulfillment_verifier',
      (r) => (r.payment_request.fulfillment_verifier.extra = 'x'),
    ],
    [
      'sender_auth.extra',
      'payment_request.sender_auth',
      (r) => (r.payment_request.sender_auth.extra = 'x'),
    ],
    [
      'signed_messages[0].payload',
      'payment_request.sender_auth.signed_messages[0]',
      (r) => (r.payment_request.sender_auth.signed_messages[0].payload = 'x'),
    ],
  ])('refuses a request carrying %s', async (_, field, mutate) => {
    const f = await fixtureCase('v2');
    expect(refusalOf(f, mutate)).toEqual(mismatch(field));
  });

  describe('version', () => {
    const [major, minor] = PAYMENT_REQUEST_VERSION.split('.').map(Number) as [number, number];

    // Neither depositRequestHash version hashes `version`, so either fixture's deposit still
    // commits to the request with it changed.
    it.each(['v1', 'v2'] as const)(
      "accepts this build's version, a lower minor and a higher one on the %s fixture",
      async (fixture) => {
        const f = await fixtureCase(fixture);
        for (const version of [
          PAYMENT_REQUEST_VERSION,
          `${major}.${minor - 1}`,
          `${major}.${minor + 1}`,
        ]) {
          const response = structuredClone(f.response);
          response.payment_request.version = version;
          expect(() => verifyPreparedPayment(response, expectationsOf(f))).not.toThrow();
        }
      },
    );

    it('names the upgrade when a higher minor carries a member this build does not know', async () => {
      const f = await fixtureCase('v2');

      const refusal = refusalOf(f, (r) => {
        r.payment_request.version = `${major}.${minor + 1}`;
        r.payment_request.surcharge = {};
      });

      expect(refusal).toEqual(
        expect.objectContaining({
          field: 'payment_request',
          message: expect.stringContaining('upgrade @atumlabs/payment-gateway-client'),
        }),
      );
    });

    it.each([
      ['another major', `${major + 1}.0`],
      ['no minor', `${major}`],
    ])('refuses %s', async (_, version) => {
      const f = await fixtureCase('v1');
      expect(refusalOf(f, (r) => (r.payment_request.version = version))).toEqual(
        mismatch('version'),
      );
    });
  });

  it.each<[string, string, (r: Mutable) => void]>([
    ['request_id', 'request_id', (r) => (r.payment_request.request_id = 'another-request')],
    [
      'source.account',
      'source.account',
      (r) => (r.payment_request.source.account = '0x' + '9'.repeat(40)),
    ],
    [
      'source.asset_identifier',
      'source.asset_identifier',
      (r) => (r.payment_request.source.asset_identifier = 'eip155:8453/erc20:0x' + '9'.repeat(40)),
    ],
    [
      'source.asset_identifier chain',
      'source.asset_identifier',
      (r) =>
        (r.payment_request.source.asset_identifier =
          r.payment_request.source.asset_identifier.replace('eip155:8453', 'eip155:1')),
    ],
    [
      'destination[0].account',
      'destination[0].account',
      (r) => (r.payment_request.destination[0].account = '0x' + '9'.repeat(40)),
    ],
    [
      'destination[0].asset_identifier',
      'destination[0].asset_identifier',
      (r) =>
        (r.payment_request.destination[0].asset_identifier =
          'eip155:42161/erc20:0x' + '9'.repeat(40)),
    ],
    ['no destination', 'destination', (r) => (r.payment_request.destination = [])],
    [
      'two destinations',
      'destination',
      (r) => r.payment_request.destination.push({ ...r.payment_request.destination[0] }),
    ],
    [
      'fulfillment_amount',
      'fulfillment_amount',
      (r) => (r.payment_request.fulfillment_amount = '999999'),
    ],
    [
      'fulfillment_amount written otherwise',
      'fulfillment_amount',
      (r) => (r.payment_request.fulfillment_amount = '01000000'),
    ],
    [
      'max_source_amount',
      'max_source_amount',
      (r) => (r.payment_request.max_source_amount = '1020001'),
    ],
  ])('refuses a request whose %s is not the one asked for', async (_, field, mutate) => {
    const f = await fixtureCase('v2');
    expect(refusalOf(f, mutate)).toEqual(mismatch(field));
  });

  describe('corridor defaults', () => {
    const other = '0x' + '9'.repeat(40);

    it.each<[string, (r: Mutable) => void]>([
      ['escrow_contract_address', (r) => (r.payment_request.escrow_contract_address = other)],
      ['quote_selector', (r) => (r.payment_request.quote_selector = other)],
      [
        'fulfillment_verifier.account',
        (r) => (r.payment_request.fulfillment_verifier.account = other),
      ],
      [
        'fulfillment_verifier.endpoint',
        (r) => (r.payment_request.fulfillment_verifier.endpoint = 'https://verifier.invalid'),
      ],
      ['fulfillment_proxy', (r) => (r.payment_request.fulfillment_proxy = other)],
    ])('refuses a request whose %s is not the published one', async (field, mutate) => {
      const f = await fixtureCase('v1');
      expect(refusalOf(f, mutate)).toEqual(mismatch(field));
    });

    // Each member is read from one leg's defaults: changing it on that leg refuses the request,
    // changing it on the other leg does not.
    it.each<[keyof FixtureCase['sourceDefaults'], string, 'source' | 'destination']>([
      ['escrowContract', 'escrow_contract_address', 'source'],
      ['quoteSelector', 'quote_selector', 'source'],
      ['fulfillmentVerifierAccount', 'fulfillment_verifier.account', 'source'],
      ['fulfillmentVerifierEndpoint', 'fulfillment_verifier.endpoint', 'source'],
      ['fulfillmentProxy', 'fulfillment_proxy', 'destination'],
    ])("reads %s (%s) from the %s chain's defaults", async (member, field, leg) => {
      const f = await fixtureCase('v1');
      const changed = (defaults: FixtureCase['sourceDefaults']) => ({
        ...defaults,
        [member]: other,
      });
      const own = leg === 'source' ? 'sourceDefaults' : 'destinationDefaults';
      const theOther = leg === 'source' ? 'destinationDefaults' : 'sourceDefaults';

      expect(refusalOf(f, () => {}, { [own]: changed(f[own]) })).toEqual(mismatch(field));
      expect(() =>
        verifyPreparedPayment(f.response, {
          ...expectationsOf(f),
          [theOther]: changed(f[theOther]),
        }),
      ).not.toThrow();
    });
  });

  it.each<[string, string, (r: Mutable) => void]>([
    [
      'a signature already filled in',
      'sender_auth.signed_messages[0].signature',
      (r) => (r.payment_request.sender_auth.signed_messages[0].signature = '0x' + 'ab'.repeat(65)),
    ],
    [
      'no signed message',
      'sender_auth.signed_messages',
      (r) => (r.payment_request.sender_auth.signed_messages = []),
    ],
    [
      'two signed messages',
      'sender_auth.signed_messages',
      (r) =>
        r.payment_request.sender_auth.signed_messages.push({
          ...r.payment_request.sender_auth.signed_messages[0],
        }),
    ],
    [
      'another scheme',
      'sender_auth.message_scheme',
      (r) => (r.payment_request.sender_auth.message_scheme = 'EVM_EIP3009'),
    ],
  ])('refuses a sender_auth with %s', async (_, field, mutate) => {
    const f = await fixtureCase('v2');
    expect(refusalOf(f, mutate)).toEqual(mismatch(field));
  });

  it.each<[string, (r: Mutable) => void]>([
    [
      'a digest that is not the hash of the typed data',
      (r) => (r.payment_request.sender_auth.signed_messages[0].message = '0x' + '11'.repeat(32)),
    ],
    [
      'a witness that pays another destination',
      (r) =>
        withTypedData(r, (td) => {
          td.message.witness.destination = td.message.witness.destination.replace(/.$/, '0');
        }),
    ],
  ])('refuses a permit with %s', async (_, mutate) => {
    for (const version of ['v1', 'v2'] as const) {
      const f = await fixtureCase(version);
      expect(refusalOf(f, mutate)).toEqual(mismatch('sender_auth'));
    }
  });

  describe('permit terms', () => {
    const other = '0x' + '9'.repeat(40);

    it.each<[string, (td: Mutable) => void]>([
      ['domain.chainId', (td) => (td.domain.chainId = '0x1')],
      ['domain.verifyingContract', (td) => (td.domain.verifyingContract = other)],
      ['message.permitted.token', (td) => (td.message.permitted.token = other)],
      ['message.permitted.amount', (td) => (td.message.permitted.amount = '1020001')],
      ['message.spender', (td) => (td.message.spender = other)],
      ['message.witness.reserver', (td) => (td.message.witness.reserver = other)],
      ['message.witness.releaser', (td) => (td.message.witness.releaser = other)],
      ['message.nonce', (td) => (td.message.nonce = '1')],
    ])('refuses a permit whose %s is not the expected one', async (term, edit) => {
      for (const version of ['v1', 'v2'] as const) {
        const f = await fixtureCase(version);
        expect(refusalOf(f, (r) => withTypedData(r, edit, true))).toEqual(
          mismatch(`permit.${term}`),
        );
      }
    });

    it('takes the Permit2 contract the source chain publishes, else the canonical one', async () => {
      const f = await fixtureCase('v1');
      const published = { ...f.sourceDefaults, permit2Contract: other };

      expect(refusalOf(f, () => {}, { sourceDefaults: published })).toEqual(
        mismatch('permit.domain.verifyingContract'),
      );
      const response = structuredClone(f.response) as Mutable;
      withTypedData(response, (td) => (td.domain.verifyingContract = other), true);
      expect(() =>
        verifyPreparedPayment(response as FixtureCase['response'], {
          ...expectationsOf(f),
          sourceDefaults: published,
        }),
      ).not.toThrow();
      expect(
        JSON.parse(f.response.payment_request.sender_auth.signed_messages[0]!.message_prehash!)
          .domain.verifyingContract,
      ).toBe(PERMIT2_CONTRACT_ADDRESS);
    });
  });

  // The deadlines are in the depositRequestHash v2 preimage, so these use the v1 fixture.
  describe('deadlines', () => {
    const seconds = (iso: string) => Date.parse(iso.replace(/\.\d+Z$/, 'Z')) / 1000;
    const shifted = (iso: string, by: number) =>
      new Date(Date.parse(iso) + by * 1000).toISOString().replace(/\.\d+Z$/, '') +
      iso.slice(iso.lastIndexOf('.'));
    /** Moves the fulfillment deadline by `by` seconds and signs the permit deadline `permitAt` past its second. */
    const fulfillment = (r: Mutable, by: number, permitAt = 0) => {
      r.payment_request.fulfillment_deadline = shifted(r.payment_request.fulfillment_deadline, by);
      withTypedData(
        r,
        (td) =>
          (td.message.deadline = String(
            seconds(r.payment_request.fulfillment_deadline) + permitAt,
          )),
        true,
      );
    };
    const accepts = async (mutate: (r: Mutable) => void, overrides = {}) => {
      const f = await fixtureCase('v1');
      const response = structuredClone(f.response) as Mutable;
      mutate(response);
      expect(() =>
        verifyPreparedPayment(response as FixtureCase['response'], {
          ...expectationsOf(f),
          ...overrides,
        }),
      ).not.toThrow();
    };
    const refuses = async (field: string, mutate: (r: Mutable) => void, overrides = {}) => {
      const f = await fixtureCase('v1');
      expect(refusalOf(f, mutate, overrides)).toEqual(mismatch(field));
    };

    it("accepts a permit deadline from the fulfillment deadline's second to 60 s past it", async () => {
      await accepts((r) => fulfillment(r, 0, 0));
      await accepts((r) => fulfillment(r, 0, 60));
      await refuses('permit.message.deadline', (r) => fulfillment(r, 0, -1));
      await refuses('permit.message.deadline', (r) => fulfillment(r, 0, 61));
    });

    it("reads the fulfillment deadline's second however many fraction digits it has", async () => {
      const at = (fraction: string) => (r: Mutable) => {
        r.payment_request.fulfillment_deadline = r.payment_request.fulfillment_deadline.replace(
          /\.\d+Z$/,
          fraction,
        );
        fulfillment(r, 0, 0);
      };
      await accepts(at('.999999999Z'));
      await accepts(at('Z'));
    });

    it('accepts the requested gap between the two deadlines to within a second', async () => {
      await accepts((r) => fulfillment(r, 1));
      await accepts((r) => fulfillment(r, -1));
      await refuses('fulfillment_deadline', (r) => fulfillment(r, 2));
      await refuses('fulfillment_deadline', (r) => fulfillment(r, -2));
    });

    it("accepts a quote deadline within two minutes of the requested window, by the caller's clock", async () => {
      const f = await fixtureCase('v1');
      const quote = Date.parse(f.response.payment_request.quote_deadline);
      const window = f.terms.quoteDeadlineSeconds * 1000;
      const at = (ms: number) => new Date(ms);
      // Two seconds between sending and receiving, so reading either bound off the wrong one shows.
      const earliest = quote - window + 120_000;
      await accepts(() => {}, { sentAt: at(earliest), receivedAt: at(earliest + 2000) });
      await refuses('quote_deadline', () => {}, {
        sentAt: at(earliest + 1),
        receivedAt: at(earliest + 2001),
      });
      const latest = quote - window - 120_000;
      await accepts(() => {}, { sentAt: at(latest - 2000), receivedAt: at(latest) });
      await refuses('quote_deadline', () => {}, {
        sentAt: at(latest - 2001),
        receivedAt: at(latest - 1),
      });
    });
  });

  it('matches EVM addresses in any letter case, and chains exactly', async () => {
    for (const version of ['v1', 'v2'] as const) {
      const f = await fixtureCase(version);
      const lower = {
        ...expectationsOf(f),
        depositor: f.terms.depositor.toLowerCase(),
        destinationAccount: f.terms.destinationAccount.toUpperCase().replace(/^0X/, '0x'),
        sourceAsset: f.terms.sourceAsset.toLowerCase(),
        destinationAsset: f.terms.destinationAsset.toLowerCase(),
      };
      expect(() => verifyPreparedPayment(f.response, lower)).not.toThrow();
    }
  });

  // Base58 is case-sensitive: an account or token that differs only in case is another one.
  it.each<[string, string, (asset: string, account: string) => [string, string]]>([
    ['account', 'destination[0].account', (asset, account) => [asset, account.toLowerCase()]],
    [
      'token',
      'destination[0].asset_identifier',
      (asset, account) => [asset.replace(/token:.*/, (t) => t.toLowerCase()), account],
    ],
  ])('compares a Solana destination %s exactly', async (_, field, expect_) => {
    const f = await fixtureCase('v1');
    const asset =
      'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const account = '7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV';
    const [destinationAsset, destinationAccount] = expect_(asset, account);
    const refusal = refusalOf(
      f,
      (r) => (r.payment_request.destination = [{ asset_identifier: asset, account }]),
      { destinationAsset, destinationAccount },
    );
    expect(refusal).toEqual(mismatch(field));
  });

  it.each<[string, string, (r: Mutable) => void]>([
    ['destination is null', 'destination', (r) => (r.payment_request.destination = null)],
    ['destination is an object', 'destination', (r) => (r.payment_request.destination = {})],
    [
      'signed_messages is null',
      'sender_auth.signed_messages',
      (r) => (r.payment_request.sender_auth.signed_messages = null),
    ],
    [
      'signed_messages is a string',
      'sender_auth.signed_messages',
      (r) => (r.payment_request.sender_auth.signed_messages = 'x'),
    ],
  ])('refuses a request whose %s', async (_, field, mutate) => {
    const f = await fixtureCase('v2');
    expect(refusalOf(f, mutate)).toEqual(mismatch(field));
  });

  const PRESENTATION_ENDPOINT = { method: 'POST', path: '/v1/payments/prepare/presentation' };

  it('passes on where the gateway prepares the identity proofs', async () => {
    const f = await fixtureCase('v2');
    const response = {
      ...f.response,
      presentation_endpoint: PRESENTATION_ENDPOINT,
    } as FixtureCase['response'];

    expect(verifyPreparedPayment(response, expectationsOf(f)).presentationEndpoint).toEqual(
      PRESENTATION_ENDPOINT,
    );
  });

  it('leaves the presentation endpoint out when the gateway does', async () => {
    const f = await fixtureCase('v2');

    expect(verifyPreparedPayment(f.response, expectationsOf(f))).not.toHaveProperty(
      'presentationEndpoint',
    );
  });

  // The call is optional, so an endpoint this version does not know costs the caller only that call,
  // not the prepared payment.
  it.each([
    ['another path', { method: 'POST', path: '/v1/payments/prepare/presentations' }],
    [
      'another host',
      { method: 'POST', path: 'https://example.com/v1/payments/prepare/presentation' },
    ],
    ['another method', { method: 'GET', path: '/v1/payments/prepare/presentation' }],
    ['no path', { method: 'POST' }],
    ['null', null],
  ])('leaves out a presentation endpoint with %s', async (_name, endpoint) => {
    const f = await fixtureCase('v2');
    const response = { ...f.response, presentation_endpoint: endpoint } as never;

    const verified = verifyPreparedPayment(response, expectationsOf(f));

    expect(verified.paymentRequest).toEqual(f.response.payment_request);
    expect(verified).not.toHaveProperty('presentationEndpoint');
  });

  it.each([null, 'prepared', []])('refuses a response that is %p', async (response) => {
    const f = await fixtureCase('v2');
    expect(() => verifyPreparedPayment(response as never, expectationsOf(f))).toThrow(
      expect.objectContaining({ name: 'PreparedPaymentMismatchError', field: 'response' }),
    );
  });

  describe('permit structure', () => {
    it.each<[string, (td: Mutable) => void]>([
      ['another domain name', (td) => (td.domain.name = 'Permit3')],
      ['another primary type', (td) => (td.primaryType = 'TokenPermissions')],
      ['witness members in another order', (td) => td.types.DepositWitness.reverse()],
      [
        'an extra witness member',
        (td) => {
          td.types.DepositWitness.push({ name: 'memo', type: 'string' });
          td.message.witness.memo = 'x';
        },
      ],
      [
        'a domain version',
        (td) => {
          td.types.EIP712Domain.push({ name: 'version', type: 'string' });
          td.domain.version = '1';
        },
      ],
    ])('refuses a permit with %s', async (_, edit) => {
      for (const version of ['v1', 'v2'] as const) {
        const f = await fixtureCase(version);
        expect(refusalOf(f, (r) => withTypedData(r, edit, true))).toEqual(mismatch('sender_auth'));
      }
    });
  });

  it.each<[string, string, (r: Mutable) => void]>([
    [
      'a prehash that is not text',
      'sender_auth.signed_messages[0].message_prehash',
      (r) => (r.payment_request.sender_auth.signed_messages[0].message_prehash = null),
    ],
    [
      'a prehash that is not JSON',
      'permit',
      (r) => (r.payment_request.sender_auth.signed_messages[0].message_prehash = 'permit'),
    ],
    [
      'a quote deadline that is not a UTC time',
      'quote_deadline',
      (r) => (r.payment_request.quote_deadline = 'tomorrow'),
    ],
    [
      'a fulfillment deadline with an offset',
      'fulfillment_deadline',
      (r) =>
        (r.payment_request.fulfillment_deadline = r.payment_request.fulfillment_deadline.replace(
          /Z$/,
          '+00:00',
        )),
    ],
  ])('refuses %s', async (_, field, mutate) => {
    const f = await fixtureCase('v1');
    expect(refusalOf(f, mutate)).toEqual(mismatch(field));
  });

  it('refuses a request the strict reader refuses, even where a v1 match would pass', async () => {
    // The defaults list only v1, so a reader that fell back to v1 on a strict refusal would accept it.
    const f = await fixtureCase('v1');

    const refusal = refusalOf(f, (r) => {
      r.payment_request.max_source_amount = Number(r.payment_request.max_source_amount);
    });

    expect(refusal).toEqual(
      expect.objectContaining({
        field: 'sender_auth',
        message: expect.stringContaining('request_malformed'),
      }),
    );
  });

  it('refuses a commitment check that returns anything but verified', async () => {
    const f = await fixtureCase('v2');
    const spy = jest
      .spyOn(senderAuth, 'verifyRequestCommitment')
      .mockReturnValueOnce({ outcome: 'destination_mismatch', detail: 'stubbed' } as never);
    try {
      expect(refusalOf(f, () => {})).toEqual(mismatch('sender_auth'));
    } finally {
      spy.mockRestore();
    }
  });
});
