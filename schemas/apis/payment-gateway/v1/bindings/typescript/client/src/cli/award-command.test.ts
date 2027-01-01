// award-quote in-process: from a script with --from, and at a terminal with ids, against the
// contract-checked fake gateway with settler-signed quotes.
import { ethers } from 'ethers';
import { PaymentGatewayClient } from '../index';
import type { AwardedQuote, CreateQuoteRequest } from '../index';
import { startFakeGateway, type FakeGateway, type Responder } from '../test-support/fake-gateway';
import { signedQuoteFor, tronBase58 } from '../test-support/quotes';
import { contractsProblem, runAwardQuote, SCRIPT_NEEDS_FROM } from './award-command';
import { EXIT_ERROR, EXIT_PENDING } from './payment-outcome';
import type { SelectorKey } from './quote-selector';
import { AnswerCancelled, type Terminal } from './terminal';
import * as turnkeyEnv from './turnkey-env';
import { scriptedChoose } from '../test-support/terminal';
import { computeAwardHash } from '@atum-labs/award-hash';
import { computePaymentIdV2 } from '@atum-labs/evm-escrow-encoding';
import { computePaymentId as computeTronPaymentId } from '@atum-labs/tvm-escrow-encoding';
import { didForAccount } from '../signing';
import {
  credentialFor,
  credentialUnderUnbundledContext,
  ENVELOPE_DOMAIN,
  verifyAwardPresentation,
} from '../test-support/credentials';

const depositor = new ethers.Wallet(ethers.id('award-command test depositor'));
const SOURCE_ASSET = 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const DEST_ASSET = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const RECEIVER = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const STRANGER = '0x' + '66'.repeat(20);
const FILE = 'quotes.json';
const QUOTE_ID = '0x' + 'cd'.repeat(32);

let gateway: FakeGateway;
let client: PaymentGatewayClient;
/** What the gateway lists for qr_test. */
let listed: { quotes: AwardedQuote[]; payments?: { quote_id: string; payment_id: string }[] };
let lines: string[];
let asked: string[];
let keysRead: number;

async function start(responders: Record<string, Responder> = {}, servesErrors = false) {
  gateway = await startFakeGateway({
    allowInvalidResponses: servesErrors,
    responders: {
      'GET /v1/payments/quote-requests/{quoteRequestId}': () => ({
        body: {
          quote_request_id: 'qr_test',
          status: listed.payments ? 'awarded' : 'ready',
          ...listed,
        },
      }),
      ...responders,
    },
  });
  client = new PaymentGatewayClient({ BASE: gateway.url });
}

beforeEach(() => {
  listed = { quotes: [] };
  lines = [];
  asked = [];
  keysRead = 0;
  screens = [];
});

afterEach(async () => {
  await gateway?.close();
});

/** What the person saw when the selector opened, one entry per selector. */
let screens: string[][];

function terminal(
  interactive: boolean,
  answers: (string | Error)[] = [],
  keys?: SelectorKey[],
): Terminal {
  return {
    ...(keys ? { choose: scriptedChoose(keys, screens) } : {}),
    interactive,
    write: (line) => lines.push(line),
    ask: async (question) => {
      asked.push(question);
      const answer = answers.shift();
      if (answer === undefined) throw new Error(`unexpected question: ${question}`);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

function quoteRequest(
  receiver = RECEIVER,
  requestId = 'award-command-test',
  /** `null`: no cap. */
  cap: string | null = '100000',
  terms: Partial<Parameters<PaymentGatewayClient['prepareQuoteRequest']>[0]> = {},
) {
  return client.prepareQuoteRequest({
    depositor: depositor.address,
    fulfillmentAmount: '98000',
    sourceAsset: SOURCE_ASSET,
    destinationAccount: receiver,
    destinationAsset: DEST_ASSET,
    maxSourceAmount: cap ?? undefined,
    requestId,
    ...terms,
  });
}

/** A quote request whose payer funds the escrow itself, before the award. */
const directQuoteRequest = () =>
  quoteRequest(RECEIVER, 'award-command-test', '100000', {
    quoteSelector: depositor.address,
    directDeposit: { depositNonce: '4711', fulfill: 'settler' },
  });

/** A gateway that takes direct deposits for quote requests. */
const DIRECT_DEFAULTS: Record<string, Responder> = {
  'GET /v1/defaults': (req) => ({
    body: {
      chain_id: req.query.chain_id,
      quote_selector: STRANGER,
      escrow_contract: '0x' + '11'.repeat(20),
      fulfillment_proxy: '0x' + '22'.repeat(20),
      fulfillment_verifier: {
        account: '0x' + '44'.repeat(20),
        endpoint: 'https://verifier.example',
      },
      direct_deposit_request_hash_version: 2,
    },
  }),
};

const DIRECT_DEPOSIT_ADVICE =
  'If you funded the deposit, do not fund again. Run `quote-status qr_test`: if no quote was ' +
  'awarded, award another open quote with the source_amount you funded, if the quote ' +
  "request's fulfillment_deadline has not passed, or take the deposit back with the escrow's " +
  'refundUnreserved. A new quote request needs a new deposit_nonce.';

const RESERVED_DEPOSIT_ADVICE =
  'If you deposited and reserved, do not fund again. Run `quote-status qr_test`: if no quote was ' +
  'awarded, the deposit stays reserved for the quote you chose, and only a refund signed by the ' +
  "request's fulfillment_verifier returns it: contact the gateway's operator with the deposit id. " +
  'A new quote request needs a new deposit_nonce.';

/** The direct quote request of a payer that also reserves its deposit. */
const reservedQuoteRequest = async (): Promise<CreateQuoteRequest> => ({
  ...(await directQuoteRequest()),
  executor: { deposit: 'originator', reserve: 'originator', fulfill: 'settler' },
});

/** What request-quote printed from a script, holding the body it sent. */
function requestQuoteOutput(body: CreateQuoteRequest): string {
  return JSON.stringify({ quote_request_id: 'qr_test', status: 'ready', quote_request: body });
}

function award(
  args: string[],
  options: {
    from?: string;
    file?: string;
    interactive?: boolean;
    answers?: (string | Error)[];
    keys?: SelectorKey[];
    provider?: string;
    credential?: string;
    credentialFile?: string;
    envelopeDomain?: string;
    requestId?: string;
    gateway?: string;
  } = {},
) {
  return runAwardQuote({
    client,
    terminal: terminal(options.interactive ?? false, options.answers, options.keys),
    args,
    from: options.from,
    requestId: options.requestId,
    gateway: options.gateway,
    provider: options.provider,
    credential: options.credential,
    envelopeDomain: options.envelopeDomain,
    readFile: (path) =>
      path === options.credential ? (options.credentialFile ?? '') : (options.file ?? ''),
    writeOut: () => undefined,
    readPrivateKey: async () => {
      keysRead++;
      return depositor.privateKey;
    },
  });
}

const awards = () =>
  gateway.received('POST', '/v1/payments/awards') as Array<{
    body: { quote_id: string };
    violation?: string;
  }>;

describe('award-quote from a script', () => {
  it('refuses bare ids before reading anything', async () => {
    await start();

    const code = await award(['qr_test', '0x' + 'cd'.repeat(32)]);

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain(SCRIPT_NEEDS_FROM);
    expect(gateway.requests).toHaveLength(0);
  });

  it('--from awards the cheapest quote that can be awarded, committing the body request-quote sent', async () => {
    await start();
    const body = await quoteRequest();
    const cheap = await signedQuoteFor(body, { sourceAmount: '99000' });
    const dear = await signedQuoteFor(body, { sourceAmount: '99500' });
    const expired = await signedQuoteFor(body, { sourceAmount: '98000', awardWithinSeconds: -5 });
    // Its amount was changed after the settler signed, so quote_id is no longer its hash.
    const forged = {
      ...cheap,
      quote_id: '0x' + 'ab'.repeat(32),
      fulfillment_quote: { ...cheap.fulfillment_quote, source_amount: '98500' },
    };
    listed = { quotes: [dear, expired, forged, cheap] };

    const code = await award([], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_PENDING);
    expect(awards()).toHaveLength(1);
    expect(awards()[0].violation).toBeUndefined();
    expect(awards()[0].body.quote_id).toBe(cheap.quote_id);
    expect(Object.keys(awards()[0].body)).not.toContain('presentation');
    expect(lines).toContain(
      `Chose quote ${cheap.quote_id}, the cheapest of 2 that can be awarded.`,
    );
    expect(asked).toEqual([]);
  });

  it('--from with no quote_id refuses a quote request with no max_source_amount, before a key is read', async () => {
    await start();
    const body = await quoteRequest(RECEIVER, 'no-cap', null);
    expect(body.max_source_amount).toBeUndefined();
    listed = { quotes: [await signedQuoteFor(body, { sourceAmount: '99000' })] };

    const code = await award([], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain(
      'with no quote_id, --from from a script needs a quote request with max_source_amount',
    );
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
  });

  it('with no max_source_amount, still awards a named quote, and lets a person at a terminal pick', async () => {
    await start();
    const body = await quoteRequest(RECEIVER, 'no-cap', null);
    expect(body.max_source_amount).toBeUndefined();
    const quote = await signedQuoteFor(body, { sourceAmount: '99000' });
    listed = { quotes: [quote] };

    const named = await award([quote.quote_id], { from: FILE, file: requestQuoteOutput(body) });
    const picked = await award([], {
      from: FILE,
      file: requestQuoteOutput(body),
      interactive: true,
      answers: ['y'],
      keys: ['enter'],
    });

    expect([named, picked]).toEqual([EXIT_PENDING, EXIT_PENDING]);
    expect(awards()).toHaveLength(2);
  });

  it('--from with a quote_id awards that quote', async () => {
    await start();
    const body = await quoteRequest();
    const cheap = await signedQuoteFor(body, { sourceAmount: '99000' });
    const dear = await signedQuoteFor(body, { sourceAmount: '99500' });
    listed = { quotes: [dear, cheap] };

    const code = await award([dear.quote_id], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_PENDING);
    expect(awards()[0].body.quote_id).toBe(dear.quote_id);
  });

  // Anyone can open a quote request naming your account; --from pays only the one you opened.
  it('--from refuses the quotes of a quote request someone else opened for the same account, before reading a key', async () => {
    await start();
    const mine = await quoteRequest();
    const theirs = await quoteRequest(STRANGER, 'someone-else');
    const quote = await signedQuoteFor(theirs, { sourceAmount: '99000' });
    listed = { quotes: [quote] };

    const cheapest = await award([], { from: FILE, file: requestQuoteOutput(mine) });
    const named = await award([quote.quote_id], { from: FILE, file: requestQuoteOutput(mine) });

    expect([cheapest, named]).toEqual([EXIT_ERROR, EXIT_ERROR]);
    expect(lines.join('\n')).toContain('no quote of qr_test can be awarded');
    expect(lines.join('\n')).toContain(
      `quote ${quote.quote_id} cannot be awarded: the quote is not for this quote request`,
    );
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
  });

  it('--from re-awards the awarded quote, which the gateway answers as a replay', async () => {
    await start();
    const body = await quoteRequest();
    const cheap = await signedQuoteFor(body, { sourceAmount: '99000' });
    const dear = await signedQuoteFor(body, { sourceAmount: '99500' });
    listed = {
      quotes: [cheap, dear],
      payments: [{ quote_id: dear.quote_id, payment_id: '0xpayment' }],
    };

    const code = await award([], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_PENDING);
    expect(awards()[0].body.quote_id).toBe(dear.quote_id);
  });

  it("--from re-awards the awarded quote after its award_deadline, so the gateway's replay is reached", async () => {
    await start();
    const body = await quoteRequest();
    const expired = await signedQuoteFor(body, { sourceAmount: '99000', awardWithinSeconds: -5 });
    listed = {
      quotes: [expired],
      payments: [{ quote_id: expired.quote_id, payment_id: '0xpayment' }],
    };

    const code = await award([], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_PENDING);
    expect(awards()).toHaveLength(1);
    expect(awards()[0].body.quote_id).toBe(expired.quote_id);
  });

  it.each<[string, (body: CreateQuoteRequest) => Parameters<typeof award>, string]>([
    [
      'two ids with --from',
      (body) => [['qr_test', QUOTE_ID], { from: FILE, file: requestQuoteOutput(body) }],
      'with --from, pass at most the quote_id',
    ],
    [
      'no ids at a terminal',
      () => [[], { interactive: true }],
      'pass <quote_request_id> [quote_id], or --from <request-quote output>',
    ],
    [
      'three ids at a terminal',
      () => [['qr_test', QUOTE_ID, QUOTE_ID], { interactive: true }],
      'pass <quote_request_id> [quote_id], or --from <request-quote output>',
    ],
    [
      'a malformed quote_id with --from',
      (body) => [['0x12'], { from: FILE, file: requestQuoteOutput(body) }],
      '<quoteId> must be a 0x-prefixed 32-byte hex value, got 0x12',
    ],
  ])('refuses %s before reading anything', async (_name, args, message) => {
    await start();
    const body = await quoteRequest();
    const before = gateway.requests.length;

    const code = await award(...args(body));

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain(message);
    expect(gateway.requests).toHaveLength(before);
    expect(keysRead).toBe(0);
  });

  it.each([
    ['not JSON', 'cannot read quotes.json'],
    ['{"quote_request_id":"qr_test","status":"ready"}', 'quotes.json is not request-quote output'],
  ])('--from refuses a file that is %s', async (file, message) => {
    await start();

    const code = await award([], { from: FILE, file });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain(message);
    expect(gateway.requests).toHaveLength(0);
  });

  it('a failed send after --from says how to retry with the same file and quote', async () => {
    await start(
      {
        'POST /v1/payments/awards': () => ({
          status: 503,
          body: { code: 'SERVICE_UNAVAILABLE', message: 'try again' },
        }),
      },
      true,
    );
    const body = await quoteRequest();
    const cheap = await signedQuoteFor(body, { sourceAmount: '99000' });
    listed = { quotes: [cheap] };

    const code = await award([], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_ERROR);
    expect(lines).toContain(
      `Retry this same award with: award-quote --from ${FILE} ${cheap.quote_id}`,
    );

    lines = [];
    await award([], { from: "my quotes/it's.json", file: requestQuoteOutput(body) });
    expect(lines).toContain(
      `Retry this same award with: award-quote --from 'my quotes/it'\\''s.json' ${cheap.quote_id}`,
    );

    lines = [];
    await award([], {
      from: FILE,
      file: requestQuoteOutput(body),
      credential: 'my id.json',
      credentialFile: JSON.stringify(
        credentialFor(didForAccount('eip155:42161', depositor.address)),
      ),
      envelopeDomain: ENVELOPE_DOMAIN,
    });
    expect(lines).toContain(
      `Retry this same award with: award-quote --from ${FILE} ${cheap.quote_id} ` +
        `--credential 'my id.json' --envelope-domain ${ENVELOPE_DOMAIN}`,
    );
  });
});

describe('award-quote --credential', () => {
  const HOLDER = didForAccount('eip155:42161', depositor.address);
  const CREDENTIAL = 'credential.json';

  it("sends a presentation of the credential, signed by source.account's key and bound to the award", async () => {
    await start();
    const body = await quoteRequest();
    const quote = await signedQuoteFor(body, { sourceAmount: '99000' });
    listed = { quotes: [quote] };

    const code = await award([quote.quote_id], {
      from: FILE,
      file: requestQuoteOutput(body),
      credential: CREDENTIAL,
      credentialFile: JSON.stringify(credentialFor(HOLDER)),
      envelopeDomain: ENVELOPE_DOMAIN,
    });

    expect(code).toBe(EXIT_PENDING);
    const [sent] = gateway.received('POST', '/v1/payments/awards') as Array<{
      body: {
        presentation: unknown;
        sender_auth: { signed_messages: { signature: string; message_prehash: string }[] };
      };
      violation?: string;
    }>;
    expect(sent.violation).toBeUndefined();
    const deposit = sent.body.sender_auth.signed_messages[0];
    const nonce = (JSON.parse(deposit.message_prehash) as { message: { nonce: string } }).message
      .nonce;
    const paymentId = computePaymentIdV2(depositor.address, deposit.signature, nonce);
    await expect(
      verifyAwardPresentation(sent.body.presentation, {
        holder: HOLDER,
        challenge: computeAwardHash(
          paymentId,
          quote.quote_id,
          (quote.fulfillment_quote as { settler_address: string }).settler_address,
        ),
      }),
    ).resolves.toBeDefined();
  });

  it.each<
    [string, { credential?: string; envelopeDomain?: string; credentialFile?: string }, string]
  >([
    [
      '--credential without --envelope-domain',
      { credential: CREDENTIAL },
      '--credential needs --envelope-domain',
    ],
    [
      '--envelope-domain without --credential',
      { envelopeDomain: ENVELOPE_DOMAIN },
      '--envelope-domain needs --credential',
    ],
    [
      'a credential file that is not JSON',
      { credential: CREDENTIAL, credentialFile: 'not json', envelopeDomain: ENVELOPE_DOMAIN },
      `cannot read ${CREDENTIAL}`,
    ],
    [
      'an empty credential array',
      { credential: CREDENTIAL, credentialFile: '[]', envelopeDomain: ENVELOPE_DOMAIN },
      `${CREDENTIAL} must hold a credential, or an array of them`,
    ],
  ])('refuses %s before anything is sent', async (_label, flags, message) => {
    await start();
    const body = await quoteRequest();
    const preparing = gateway.requests.length;

    const code = await award([], { from: FILE, file: requestQuoteOutput(body), ...flags });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain(message);
    expect(keysRead).toBe(0);
    expect(gateway.requests).toHaveLength(preparing);
  });

  it('a Tron source presents the credential as its own account', async () => {
    const tronAccount = tronBase58(depositor.address);
    const tronHolder = didForAccount('tron:shasta', tronAccount);
    const tron = (hex: string) => tronBase58('0x' + hex.repeat(20));
    await start({
      'GET /v1/defaults': (req) => ({
        body: {
          chain_id: req.query.chain_id,
          quote_selector: tron('33'),
          escrow_contract: tron('11'),
          fulfillment_proxy: tron('22'),
          fulfillment_verifier: { account: tron('44'), endpoint: 'https://verifier.example' },
        },
      }),
    });
    const body = await client.prepareQuoteRequest({
      depositor: tronAccount,
      fulfillmentAmount: '98000',
      sourceAsset: 'tron:shasta/trc20:TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs',
      destinationAccount: RECEIVER,
      destinationAsset: DEST_ASSET,
      maxSourceAmount: '100000',
      requestId: 'award-command-tron',
    });
    const quote = await signedQuoteFor(body, { sourceAmount: '99000' });
    listed = { quotes: [quote] };

    const code = await award([quote.quote_id], {
      from: FILE,
      file: requestQuoteOutput(body),
      credential: CREDENTIAL,
      credentialFile: JSON.stringify(credentialFor(tronHolder)),
      envelopeDomain: ENVELOPE_DOMAIN,
    });

    expect(code).toBe(EXIT_PENDING);
    const [sent] = gateway.received('POST', '/v1/payments/awards') as Array<{
      body: {
        presentation: unknown;
        sender_auth: { signed_messages: { signature: string; message_prehash: string }[] };
      };
    }>;
    const deposit = sent.body.sender_auth.signed_messages[0];
    const nonce = (JSON.parse(deposit.message_prehash) as { message: { nonce: string } }).message
      .nonce;
    await expect(
      verifyAwardPresentation(sent.body.presentation, {
        holder: tronHolder,
        challenge: computeAwardHash(
          computeTronPaymentId(tronAccount, deposit.signature, nonce),
          quote.quote_id,
          (quote.fulfillment_quote as { settler_address: string }).settler_address,
        ),
      }),
    ).resolves.toBeDefined();
  });

  it('refuses a Stellar source before a key is read', async () => {
    await start();
    const stellar = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
    const body = {
      ...(await quoteRequest()),
      source: {
        asset_identifier:
          'stellar:testnet/sep41:CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
        account: stellar,
      },
      quote_selector: stellar,
    } as CreateQuoteRequest;
    listed = { quotes: [await signedQuoteFor(body, { sourceAmount: '99000' })] };

    const code = await award([], {
      from: FILE,
      file: requestQuoteOutput(body),
      credential: CREDENTIAL,
      credentialFile: JSON.stringify(credentialFor(HOLDER)),
      envelopeDomain: ENVELOPE_DOMAIN,
    });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain('--credential is not available for a stellar source');
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
  });

  it('refuses a credential it cannot present before the award is signed or sent', async () => {
    await start();
    const body = await quoteRequest();
    listed = { quotes: [await signedQuoteFor(body, { sourceAmount: '99000' })] };
    const sentBefore = gateway.requests.length;

    const code = await award([], {
      from: FILE,
      file: requestQuoteOutput(body),
      credential: CREDENTIAL,
      credentialFile: JSON.stringify({
        ...credentialFor(HOLDER),
        '@context': ['https://www.w3.org/2018/credentials/v1', 'https://issuer.example/kyc/v1'],
      }),
      envelopeDomain: ENVELOPE_DOMAIN,
    });

    expect(code).toBe(EXIT_ERROR);
    // With --from the saved quote request names the source, so nothing reaches the gateway.
    expect(gateway.requests).toHaveLength(sentBefore);
    // Refused by the dry run before the key is read, not only before the award is sent.
    expect(lines.join('\n')).toContain('--credential: the credentials cannot be presented');
    expect(keysRead).toBe(0);
    expect(lines.join('\n')).not.toContain('Retry this same award');
    expect(awards()).toHaveLength(0);
  });

  it("refuses another subject's credential before the gateway is asked or a key is read", async () => {
    await start();
    const body = await quoteRequest();
    listed = { quotes: [await signedQuoteFor(body, { sourceAmount: '99000' })] };
    const sentBefore = gateway.requests.length;

    const code = await award([], {
      from: FILE,
      file: requestQuoteOutput(body),
      credential: CREDENTIAL,
      credentialFile: JSON.stringify([
        credentialFor(HOLDER),
        credentialFor(didForAccount('eip155:42161', STRANGER)),
      ]),
      envelopeDomain: ENVELOPE_DOMAIN,
    });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain('--credential: credential 1 is not about');
    expect(gateway.requests).toHaveLength(sentBefore);
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
  });

  it.each<[string, () => unknown, string]>([
    [
      'a credential it cannot present',
      () => credentialUnderUnbundledContext(HOLDER),
      '--credential: the credentials cannot be presented',
    ],
    [
      "another subject's credential",
      () => credentialFor(didForAccount('eip155:42161', STRANGER)),
      '--credential: credential 0 is not about',
    ],
  ])(
    'an award by id refuses %s once the batch is read, before anything else is asked',
    async (_l, credentialOf, message) => {
      await start();
      const body = await quoteRequest();
      listed = { quotes: [await signedQuoteFor(body, { sourceAmount: '99000' })] };
      const sentBefore = gateway.requests.length;

      const code = await award(['qr_test'], {
        interactive: true,
        keys: ['enter'],
        credential: CREDENTIAL,
        credentialFile: JSON.stringify(credentialOf()),
        envelopeDomain: ENVELOPE_DOMAIN,
      });

      expect(code).toBe(EXIT_ERROR);
      expect(lines.join('\n')).toContain(message);
      // The batch alone: no defaults or token reads, and no picker or question.
      expect(gateway.requests.slice(sentBefore).map((r) => `${r.method} ${r.path}`)).toEqual([
        'GET /v1/payments/quote-requests/qr_test',
      ]);
      expect(screens).toHaveLength(0);
      expect(asked).toHaveLength(0);
      expect(keysRead).toBe(0);
    },
  );

  it.each([
    ['by id', ['qr_test'], { interactive: true }],
    ['with --from', [], { from: FILE }],
  ])(
    'refuses a --request-id the gateway cannot read, %s, before reading anything',
    async (_l, args, extra) => {
      await start();
      const body = await quoteRequest();
      listed = { quotes: [await signedQuoteFor(body, { sourceAmount: '99000' })] };
      const sentBefore = gateway.requests.length;

      const code = await award(args, {
        ...extra,
        file: requestQuoteOutput(body),
        requestId: 'award with spaces',
      });

      expect(code).toBe(EXIT_ERROR);
      expect(lines.join('\n')).toContain('requestId "award with spaces" does not match');
      expect(gateway.requests).toHaveLength(sentBefore);
      expect(asked).toHaveLength(0);
      expect(keysRead).toBe(0);
    },
  );

  it('refuses --provider turnkey for an award by id before asking the gateway for the batch', async () => {
    await start();
    const sentBefore = gateway.requests.length;

    const code = await award(['qr_test'], {
      interactive: true,
      provider: 'turnkey',
      credential: CREDENTIAL,
      credentialFile: JSON.stringify(credentialFor(HOLDER)),
      envelopeDomain: ENVELOPE_DOMAIN,
    });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain('needs --provider raw');
    expect(keysRead).toBe(0);
    expect(gateway.requests).toHaveLength(sentBefore);
  });

  it('refuses --provider turnkey before the Turnkey config or a key is read', async () => {
    const loadTurnkeyConfig = jest.spyOn(turnkeyEnv, 'loadTurnkeyConfigFromEnv');
    await start();
    const body = await quoteRequest();
    listed = { quotes: [await signedQuoteFor(body, { sourceAmount: '99000' })] };

    const code = await award([], {
      from: FILE,
      file: requestQuoteOutput(body),
      provider: 'turnkey',
      credential: CREDENTIAL,
      credentialFile: JSON.stringify(credentialFor(HOLDER)),
      envelopeDomain: ENVELOPE_DOMAIN,
    });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain('--credential signs the presentation with PRIVATE_KEY');
    expect(loadTurnkeyConfig).not.toHaveBeenCalled();
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
    loadTurnkeyConfig.mockRestore();
  });
});

describe('award-quote --from at a terminal', () => {
  it.each([
    ['y', EXIT_PENDING, 1, 1],
    ['n', EXIT_ERROR, 0, 0],
  ])(
    'lets the person pick, asks before paying, and %s exits %i',
    async (answer, exitCode, keys, sent) => {
      await start();
      const body = await quoteRequest();
      const cheap = await signedQuoteFor(body, { sourceAmount: '99000' });
      const dear = await signedQuoteFor(body, { sourceAmount: '99500' });
      listed = { quotes: [dear, cheap] };

      const code = await award([], {
        from: FILE,
        file: requestQuoteOutput(body),
        interactive: true,
        answers: [answer],
        keys: ['down', 'enter'],
      });

      expect(code).toBe(exitCode);
      expect(screens).toHaveLength(1);
      expect(lines.join('\n')).not.toContain('Chose quote');
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain(`to ${RECEIVER}, refundable if not delivered by `);
      expect(keysRead).toBe(keys);
      expect(awards()).toHaveLength(sent);
      if (sent) expect(awards()[0].body.quote_id).toBe(dear.quote_id);
    },
  );

  it('with a quote_id, goes straight to the pay line', async () => {
    await start();
    const body = await quoteRequest();
    const quote = await signedQuoteFor(body, { sourceAmount: '99000' });
    listed = { quotes: [quote] };

    const code = await award([quote.quote_id], {
      from: FILE,
      file: requestQuoteOutput(body),
      interactive: true,
      answers: ['y'],
      keys: [],
    });

    expect(code).toBe(EXIT_PENDING);
    expect(screens).toHaveLength(0);
  });
});

describe('award-quote <quote_request_id> at a terminal', () => {
  it('lets the person pick a quote, cheapest first, then asks before paying', async () => {
    await start();
    const body = await quoteRequest();
    const cheap = await signedQuoteFor(body, { sourceAmount: '99000' });
    const dear = await signedQuoteFor(body, { sourceAmount: '99500' });
    listed = { quotes: [dear, cheap] };

    const code = await award(['qr_test'], { interactive: true, answers: ['y'], keys: ['enter'] });

    expect(code).toBe(EXIT_PENDING);
    expect(lines).toContain(
      `2 quotes (qr_test) for 98000 units of 0x8335…2913 on eip155:8453 to ${RECEIVER}`,
    );
    expect(screens[0][1]).toMatch(/^ {2}▶ +99000 units/);
    expect(asked[0]).toContain(`to ${RECEIVER}, refundable if not delivered by `);
    expect(awards()[0].body.quote_id).toBe(cheap.quote_id);
  });

  it('asks for a number where the terminal cannot read keys one at a time', async () => {
    await start();
    const body = await quoteRequest();
    const cheap = await signedQuoteFor(body, { sourceAmount: '99000' });
    const dear = await signedQuoteFor(body, { sourceAmount: '99500' });
    listed = { quotes: [dear, cheap] };

    const code = await award(['qr_test'], { interactive: true, answers: ['2', 'y'] });

    expect(code).toBe(EXIT_PENDING);
    expect(asked[0]).toBe('Award which? [Enter = 1, q = quit] ');
    expect(awards()[0].body.quote_id).toBe(dear.quote_id);
  });

  it('q exits 1 and signs nothing', async () => {
    await start();
    const body = await quoteRequest();
    listed = { quotes: [await signedQuoteFor(body, { sourceAmount: '99000' })] };

    const code = await award(['qr_test'], { interactive: true, keys: ['quit'] });

    expect(code).toBe(EXIT_ERROR);
    expect(lines).toContain('Nothing signed.');
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
  });

  it('re-awards the awarded quote without a pick, for the gateway to replay', async () => {
    await start();
    const body = await quoteRequest();
    const cheap = await signedQuoteFor(body, { sourceAmount: '99000' });
    const dear = await signedQuoteFor(body, { sourceAmount: '99500' });
    listed = {
      quotes: [cheap, dear],
      payments: [{ quote_id: dear.quote_id, payment_id: '0xpayment' }],
    };

    const code = await award(['qr_test'], { interactive: true, answers: ['y'], keys: [] });

    expect(code).toBe(EXIT_PENDING);
    expect(screens).toHaveLength(0);
    expect(awards()[0].body.quote_id).toBe(dear.quote_id);
  });
});

describe('award-quote at a terminal', () => {
  it("awards by ids from the quote's copy of the request once the person confirms the receiver and refund time", async () => {
    await start();
    const body = await quoteRequest();
    const quote = await signedQuoteFor(body, { sourceAmount: '99000' });
    listed = { quotes: [quote] };

    const code = await award(['qr_test', quote.quote_id], { interactive: true, answers: ['y'] });

    expect(code).toBe(EXIT_PENDING);
    expect(asked[0]).toContain(
      `to ${RECEIVER}, refundable if not delivered by ${body.fulfillment_deadline} (in `,
    );
    expect(awards()[0].body.quote_id).toBe(quote.quote_id);
  });

  it('declining exits 1 and signs nothing', async () => {
    await start();
    const body = await quoteRequest();
    const quote = await signedQuoteFor(body, { sourceAmount: '99000' });
    listed = { quotes: [quote] };

    const code = await award(['qr_test', quote.quote_id], { interactive: true, answers: ['n'] });

    expect(code).toBe(EXIT_ERROR);
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
  });

  it('refuses a quote that carries no readable quote request', async () => {
    await start();
    const body = await quoteRequest();
    const quote = await signedQuoteFor(body, {
      sourceAmount: '99000',
      fields: { payment_request_json: 'not json' },
    });
    listed = { quotes: [quote] };

    const code = await award(['qr_test', quote.quote_id], { interactive: true });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain('no readable payment_request_json');
    expect(asked).toEqual([]);
  });

  it.each<[string, (body: CreateQuoteRequest) => CreateQuoteRequest, string]>([
    [
      'an escrow',
      (body) => ({ ...body, escrow_contract_address: STRANGER }),
      `its escrow_contract_address is ${STRANGER}`,
    ],
    [
      'a verifier account',
      (body) => ({
        ...body,
        fulfillment_verifier: { ...body.fulfillment_verifier, account: STRANGER },
      }),
      `its fulfillment_verifier.account is ${STRANGER}`,
    ],
    [
      'a verifier endpoint',
      (body) => ({
        ...body,
        fulfillment_verifier: { ...body.fulfillment_verifier, endpoint: 'https://other.test' },
      }),
      'its fulfillment_verifier.endpoint is https://other.test',
    ],
    [
      'a fulfillment proxy',
      (body) => ({ ...body, fulfillment_proxy: STRANGER }),
      `its fulfillment_proxy is ${STRANGER}, the gateway's on eip155:8453 is`,
    ],
  ])(
    "refuses a quote request naming %s other than the gateway's, before showing any quote",
    async (_name, change, message) => {
      await start();
      const quote = await signedQuoteFor(change(await quoteRequest()), { sourceAmount: '99000' });
      listed = { quotes: [quote] };

      const code = await award(['qr_test'], { interactive: true, keys: ['enter'] });

      expect(code).toBe(EXIT_ERROR);
      expect(lines.join('\n')).toContain('quote request qr_test cannot be awarded here: its ');
      expect(lines.join('\n')).toContain(message);
      expect(screens).toHaveLength(0);
      expect(asked).toEqual([]);
      expect(keysRead).toBe(0);
      expect(awards()).toHaveLength(0);
    },
  );
});

describe('award-quote when no quote can be awarded', () => {
  const corridorError = {
    code: 'NO_SETTLER_FOR_CORRIDOR',
    message:
      'No settlement provider currently serves this source and destination pair. This request_id is spent, so a new attempt needs a new one, and it will not succeed until a provider covers the pair.',
    domain: 'PAYMENT_GATEWAY',
    docs_url: 'https://docs.atum.xyz/errors#no-settler-for-corridor',
    retry_classification: 'NOT_RETRYABLE_FIX_REQUEST',
    request_id_reusable: false,
  };

  it('says to open a new quote request when every quote is past its award_deadline', async () => {
    await start();
    const body = await quoteRequest();
    const first = await signedQuoteFor(body, { sourceAmount: '99000', awardWithinSeconds: -5 });
    const second = await signedQuoteFor(body, { sourceAmount: '99500', awardWithinSeconds: -1 });
    listed = { quotes: [first, second] };

    const code = await award([], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_ERROR);
    const said = lines.join('\n');
    // The gateway still reads `ready`: the advice follows the quotes' own deadlines.
    expect(said).toContain('no quote of qr_test can be awarded (status ready, 2 quotes)');
    expect(said).toContain("the quote's award_deadline");
    expect(said.endsWith('\nOpen a new quote request.')).toBe(true);
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
  });

  it('tells the payer of a direct deposit what to do with it when every quote has expired', async () => {
    await start(DIRECT_DEFAULTS);
    const body = await directQuoteRequest();
    const expired = await signedQuoteFor(body, { sourceAmount: '99000', awardWithinSeconds: -5 });
    listed = { quotes: [expired] };

    const code = await award([], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_ERROR);
    const said = lines.join('\n');
    expect(said).toMatch(/award_deadline \S+ has passed\n/);
    expect(said.endsWith(`\n${DIRECT_DEPOSIT_ADVICE}`)).toBe(true);
    expect(said).not.toContain('Open a new quote request');
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
  });

  it('tells the payer of a direct deposit what to do with it when the named quote has expired', async () => {
    await start(DIRECT_DEFAULTS);
    const body = await directQuoteRequest();
    const expired = await signedQuoteFor(body, { sourceAmount: '99000', awardWithinSeconds: -5 });
    const deadline = expired.fulfillment_quote.award_deadline as string;
    listed = { quotes: [expired] };

    const code = await award([expired.quote_id], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_ERROR);
    // The whole advice, once.
    expect(lines.join('\n')).toContain(
      `quote ${expired.quote_id} cannot be awarded: the quote's award_deadline ${deadline} has ` +
        `passed. ${DIRECT_DEPOSIT_ADVICE}`,
    );
    expect(lines.join('\n').match(/do not fund again/g)).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('Open a new quote request');
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
  });

  it('gives no such advice while a quote is left out for another reason', async () => {
    await start();
    const body = await quoteRequest();
    const expired = await signedQuoteFor(body, { sourceAmount: '99000', awardWithinSeconds: -5 });
    const live = await signedQuoteFor(body, { sourceAmount: '99000' });
    // Its amount was changed after the settler signed, so quote_id is no longer its hash.
    const forged = {
      ...live,
      quote_id: '0x' + 'ab'.repeat(32),
      fulfillment_quote: { ...live.fulfillment_quote, source_amount: '98500' },
    };
    listed = { quotes: [expired, forged] };

    const code = await award([], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain(
      'no quote of qr_test can be awarded (status ready, 2 quotes)',
    );
    expect(lines.join('\n')).not.toContain('Open a new quote request');
  });

  it('names the chosen gateway in the command that lists the quotes when the named one is missing', async () => {
    await start();
    const body = await quoteRequest();
    listed = { quotes: [await signedQuoteFor(body, { sourceAmount: '99000' })] };

    const code = await award(['qr_test', QUOTE_ID], {
      interactive: true,
      gateway: 'http://gateway.example:8080',
    });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain(
      '`quote-status qr_test --gateway http://gateway.example:8080` lists them.',
    );
  });

  it.each<[string, (body: CreateQuoteRequest) => Parameters<typeof award>]>([
    ['by ids at a terminal', () => [['qr_test'], { interactive: true }]],
    ['--from from a script', (body) => [[], { from: FILE, file: requestQuoteOutput(body) }]],
  ])("shows the quote request's error when it holds no quotes, %s", async (_case, args) => {
    await start({
      'GET /v1/payments/quote-requests/{quoteRequestId}': () => ({
        body: { quote_request_id: 'qr_test', status: 'ready', quotes: [], error: corridorError },
      }),
    });
    const body = await quoteRequest();

    const code = await award(...args(body));

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain(
      'no quote of qr_test can be awarded (status ready, 0 quotes): ' +
        `NO_SETTLER_FOR_CORRIDOR. ${corridorError.message}`,
    );
    expect(lines.join('\n')).not.toContain('Open a new quote request');
  });

  it("shows the quote request's error when the quote it names is not there", async () => {
    await start({
      'GET /v1/payments/quote-requests/{quoteRequestId}': () => ({
        body: { quote_request_id: 'qr_test', status: 'ready', quotes: [], error: corridorError },
      }),
    });
    const named = '0x' + 'cd'.repeat(32);

    const code = await award(['qr_test', named], { interactive: true });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain(
      `quote request qr_test holds no quote ${named} (status ready, 0 quotes): ` +
        `NO_SETTLER_FOR_CORRIDOR. ${corridorError.message}`,
    );
  });

  it('says to open a new quote request for a named quote past its award_deadline', async () => {
    await start();
    const body = await quoteRequest();
    const expired = await signedQuoteFor(body, { sourceAmount: '99000', awardWithinSeconds: -5 });
    listed = { quotes: [expired] };

    const code = await award([expired.quote_id], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toMatch(
      new RegExp(
        `quote ${expired.quote_id} cannot be awarded: the quote's award_deadline \\S+ has passed\\. ` +
          'Open a new quote request\\.$',
        'm',
      ),
    );
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
  });

  it('gives no such advice for a named quote refused for another reason', async () => {
    await start();
    const body = await quoteRequest();
    const live = await signedQuoteFor(body, { sourceAmount: '99000' });
    const forged = {
      ...live,
      quote_id: '0x' + 'ab'.repeat(32),
      fulfillment_quote: { ...live.fulfillment_quote, source_amount: '98500' },
    };
    listed = { quotes: [forged] };

    const code = await award([forged.quote_id], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain(`quote ${forged.quote_id} cannot be awarded: `);
    expect(lines.join('\n')).not.toContain('Open a new quote request');
  });

  it('gives no such advice for the awarded quote past its award_deadline, refused for another reason', async () => {
    await start();
    const body = await quoteRequest();
    const live = await signedQuoteFor(body, { sourceAmount: '99000', awardWithinSeconds: -5 });
    const forged = {
      ...live,
      quote_id: '0x' + 'ab'.repeat(32),
      fulfillment_quote: { ...live.fulfillment_quote, source_amount: '98500' },
    };
    listed = {
      quotes: [forged],
      payments: [{ quote_id: forged.quote_id, payment_id: '0xpayment' }],
    };

    const code = await award([forged.quote_id], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain(`quote ${forged.quote_id} cannot be awarded: `);
    expect(lines.join('\n')).not.toContain('Open a new quote request');
    expect(awards()).toHaveLength(0);
  });

  it('a question cancelled at the numbered picker says nothing was signed', async () => {
    await start();
    const body = await quoteRequest();
    listed = { quotes: [await signedQuoteFor(body, { sourceAmount: '99000' })] };

    const code = await award(['qr_test'], { interactive: true, answers: [new AnswerCancelled()] });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.join('\n')).toContain('cancelled before an answer');
    expect(lines).toContain('Nothing signed.');
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
  });

  it.each<[string, () => Promise<CreateQuoteRequest>, string]>([
    ['to open a new quote request', () => quoteRequest(), 'Open a new quote request.'],
    ['what to do with a direct deposit', directQuoteRequest, DIRECT_DEPOSIT_ADVICE],
    ['what to do with a reserved deposit', reservedQuoteRequest, RESERVED_DEPOSIT_ADVICE],
  ])('says %s when every quote expires while the person picks', async (_case, request, advice) => {
    await start(DIRECT_DEFAULTS);
    const body = await request();
    listed = {
      quotes: [await signedQuoteFor(body, { sourceAmount: '99000', awardWithinSeconds: 1 })],
    };
    const person = terminal(true);
    person.choose = async (selector) => selector.tick(Date.now() + 2_000);

    const code = await runAwardQuote({
      client,
      terminal: person,
      args: ['qr_test'],
      writeOut: () => undefined,
      readPrivateKey: async () => {
        keysRead++;
        return depositor.privateKey;
      },
    });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.slice(-2)).toEqual(['All quotes expired. Nothing signed.', advice]);
    expect(keysRead).toBe(0);
    expect(awards()).toHaveLength(0);
  });
});

describe('award-quote names the gateway under a 404', () => {
  const notFound = (code: string, message: string) => () => ({
    status: 404,
    body: { code, message, request_id: 'req_test' },
  });

  it('when the gateway holds no such quote request', async () => {
    await start(
      {
        'GET /v1/payments/quote-requests/{quoteRequestId}': notFound(
          'NOT_FOUND',
          'Quote-request not found, or not owned by the caller.',
        ),
      },
      true,
    );

    const code = await award(['qr_test'], { interactive: true });

    expect(code).toBe(EXIT_ERROR);
    expect(lines).toEqual([
      '\n❌ Error: NOT_FOUND: Quote-request not found, or not owned by the caller.',
      `Gateway: ${gateway.url}`,
    ]);
  });

  it('when the award answers 404', async () => {
    await start(
      {
        'POST /v1/payments/awards': notFound(
          'QUOTE_NOT_FOUND',
          'The quote request holds no quote with this quote_id.',
        ),
      },
      true,
    );
    const body = await quoteRequest();
    listed = { quotes: [await signedQuoteFor(body, { sourceAmount: '99000' })] };

    const code = await award([], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_ERROR);
    expect(lines).toContain(`Gateway: ${gateway.url}`);
  });

  it('not under a 409', async () => {
    await start(
      {
        'POST /v1/payments/awards': () => ({
          status: 409,
          body: { code: 'QUOTE_REQUEST_ALREADY_AWARDED', message: 'Already awarded.' },
        }),
      },
      true,
    );
    const body = await quoteRequest();
    listed = { quotes: [await signedQuoteFor(body, { sourceAmount: '99000' })] };

    const code = await award([], { from: FILE, file: requestQuoteOutput(body) });

    expect(code).toBe(EXIT_ERROR);
    expect(lines.some((line) => line.startsWith('Gateway:'))).toBe(false);
  });
});

describe('contractsProblem on Tron, where /v1/defaults lists base58', () => {
  const TRON_SOURCE = 'tron:shasta/trc20:TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs';
  const evm = (byte: string) => '0x' + byte.repeat(20);

  beforeEach(() =>
    start({
      'GET /v1/defaults': (req) => ({
        body: {
          chain_id: req.query.chain_id,
          escrow_contract: tronBase58(evm('11')),
          quote_selector: tronBase58(evm('33')),
          fulfillment_proxy: tronBase58(evm('22')),
          fulfillment_verifier: {
            account: tronBase58(evm('44')),
            endpoint: 'https://verifier.test',
          },
        },
      }),
    }),
  );

  it('accepts the quote request request-quote opens, and the escrow in either form', async () => {
    const body = await client.prepareQuoteRequest({
      depositor: tronBase58(depositor.address),
      fulfillmentAmount: '98000',
      sourceAsset: TRON_SOURCE,
      destinationAccount: RECEIVER,
      destinationAsset: DEST_ASSET,
      requestId: 'tron-contracts',
    });
    const defaults = await client.fetchChainDefaults('tron:shasta');
    const destination = await client.fetchChainDefaults('eip155:8453');
    const toTron = {
      ...body,
      destination: [{ asset_identifier: TRON_SOURCE, account: tronBase58(evm('77')) }],
    };

    expect(body.fulfillment_verifier.account).toBe(evm('44'));
    expect(contractsProblem(body, defaults, destination)).toBeUndefined();
    expect(
      contractsProblem({ ...body, escrow_contract_address: evm('11') }, defaults, destination),
    ).toBeUndefined();
    expect(contractsProblem({ ...toTron, fulfillment_proxy: evm('22') }, defaults, defaults)).toBe(
      undefined,
    );
    expect(
      contractsProblem(
        { ...body, escrow_contract_address: tronBase58(STRANGER) },
        defaults,
        destination,
      ),
    ).toContain(`its escrow_contract_address is ${tronBase58(STRANGER)}`);
  });
});
