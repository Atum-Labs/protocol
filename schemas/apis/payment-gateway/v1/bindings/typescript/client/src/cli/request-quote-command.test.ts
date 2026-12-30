// request-quote, run in-process: the paths the built-command tests cannot reach, since those have
// no terminal. With --credential at a terminal, the quote request and the award it makes in the
// same run both present the originator's credential, signed with the one key read.
import { ethers } from 'ethers';
import { computeAwardHash } from '@atum-labs/award-hash';
import { computePaymentIdV2 } from '@atum-labs/evm-escrow-encoding';
import { PaymentGatewayClient } from '../index';
import type { AwardedQuote, CreateQuoteRequest } from '../index';
import { computeRequestHash, didForAccount, verifyDeclaration } from '../signing';
import { startFakeGateway, type FakeGateway } from '../test-support/fake-gateway';
import { signedQuoteFor } from '../test-support/quotes';
import { scriptedChoose } from '../test-support/terminal';
import {
  credentialFor,
  credentialUnderUnbundledContext,
  ENVELOPE_DOMAIN,
  presentedCredentialIds,
  TWO_CREDENTIAL_IDS,
  twoCredentialsFor,
  verifyAwardPresentation,
  verifyRequestPresentation,
} from '../test-support/credentials';
import type { SelectorKey } from './quote-selector';
import type { Responder } from '../test-support/fake-gateway';
import { EXIT_PENDING } from './payment-outcome';
import { runRequestQuote, type RequestQuoteCommandParams } from './request-quote-command';
import type { Terminal } from './terminal';

const depositor = new ethers.Wallet(ethers.id('request-quote-command test depositor'));
const HOLDER = didForAccount('eip155:42161', depositor.address);
const SOURCE_ASSET = 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const DEST_ASSET = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const RECEIVER = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';

let gateway: FakeGateway | undefined;
let served: AwardedQuote | undefined;
let keysRead: number;
let asked: string[];
let lines: string[];

beforeEach(async () => {
  served = undefined;
  keysRead = 0;
  asked = [];
  lines = [];
  await start();
});

async function start(extra: Record<string, Responder> = {}, lax = false) {
  await gateway?.close();
  gateway = undefined;
  gateway = await startFakeGateway({
    allowInvalidResponses: lax,
    responders: {
      // Quotes signed for the body it received, as settlers answer the quote request.
      'POST /v1/payments/quote-requests': async (req) => {
        const body = req.body as CreateQuoteRequest;
        served = await signedQuoteFor(body, { sourceAmount: '99000' });
        return {
          body: {
            quote_request_id: 'qr_test',
            status: 'ready',
            idempotent_replay: false,
            quote_deadline: body.quote_deadline,
            fulfillment_deadline: body.fulfillment_deadline,
            quotes: [served],
          },
        };
      },
      'GET /v1/payments/quote-requests/{quoteRequestId}': () => ({
        body: { quote_request_id: 'qr_test', status: 'ready', quotes: served ? [served] : [] },
      }),
      ...extra,
    },
  });
}

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

/** A person at a terminal who presses `keys` (the first quote by default) and answers `answer`. */
function terminal(keys: SelectorKey[] = ['enter'], answer = 'y'): Terminal {
  return {
    choose: scriptedChoose(keys),
    interactive: true,
    write: (line) => lines.push(line),
    ask: async (question) => {
      asked.push(question);
      return answer;
    },
  };
}

function requestQuote(
  extra: Partial<RequestQuoteCommandParams> = {},
  keys?: SelectorKey[],
  answer?: string,
) {
  return runRequestQuote({
    client: new PaymentGatewayClient({ BASE: gateway!.url }),
    terminal: terminal(keys, answer),
    sender: depositor.address,
    amount: '98000',
    sourceAsset: SOURCE_ASSET,
    receiver: RECEIVER,
    destinationAsset: DEST_ASSET,
    maxSourceAmount: '100000',
    requestId: 'request-quote-command-test',
    readPrivateKey: async () => {
      keysRead++;
      return depositor.privateKey;
    },
    writeOut: () => undefined,
    ...extra,
  });
}

// Two credentials, so a run that dropped one would show.
const withCredential = {
  credential: 'credential.json',
  envelopeDomain: ENVELOPE_DOMAIN,
  readFile: () => JSON.stringify(twoCredentialsFor(HOLDER)),
};

type Award = {
  body: {
    request_id: string;
    presentation?: unknown;
    sender_auth: { signed_messages: { signature: string; message_prehash: string }[] };
  };
  violation?: string;
};

describe('request-quote --credential at a terminal', () => {
  it('presents the credential on the quote request and on the award it makes, reading the key once', async () => {
    const code = await requestQuote(withCredential);

    expect(code).toBe(EXIT_PENDING);
    expect(keysRead).toBe(1);
    expect(asked).toHaveLength(1);

    const [opened] = gateway!.received('POST', '/v1/payments/quote-requests');
    expect(opened.violation).toBeUndefined();
    const { signer } = await verifyDeclaration(opened.body as never);
    expect(signer.kind === 'recovered-secp256k1' && signer.address.toLowerCase()).toBe(
      depositor.address.toLowerCase(),
    );
    await expect(
      verifyRequestPresentation((opened.body as { presentation: unknown }).presentation, {
        holder: HOLDER,
        challenge: await computeRequestHash(opened.body as never),
      }),
    ).resolves.toBeDefined();
    // Every credential in the file, in order, on the quote request and on the award.
    expect(presentedCredentialIds((opened.body as { presentation: unknown }).presentation)).toEqual(
      TWO_CREDENTIAL_IDS,
    );

    const [sent] = gateway!.received('POST', '/v1/payments/awards') as Award[];
    expect(sent.violation).toBeUndefined();
    expect(presentedCredentialIds(sent.body.presentation)).toEqual(TWO_CREDENTIAL_IDS);
    // The award keeps its own key, not the quote request's --request-id.
    expect(sent.body.request_id).toBe(`award-${served!.quote_id.slice(2).toLowerCase()}`);
    const deposit = sent.body.sender_auth.signed_messages[0];
    const nonce = (JSON.parse(deposit.message_prehash) as { message: { nonce: string } }).message
      .nonce;
    await expect(
      verifyAwardPresentation(sent.body.presentation, {
        holder: HOLDER,
        challenge: computeAwardHash(
          computePaymentIdV2(depositor.address, deposit.signature, nonce),
          served!.quote_id,
          (served!.fulfillment_quote as { settler_address: string }).settler_address,
        ),
      }),
    ).resolves.toBeDefined();
  });

  it('without --credential, opens unsigned and awards without a presentation', async () => {
    const code = await requestQuote();

    expect(code).toBe(EXIT_PENDING);
    const opened = gateway!.received('POST', '/v1/payments/quote-requests')[0].body as Record<
      string,
      unknown
    >;
    expect(opened.proof).toBeUndefined();
    expect(opened.presentation).toBeUndefined();
    const [sent] = gateway!.received('POST', '/v1/payments/awards') as Award[];
    expect(sent.body.presentation).toBeUndefined();
    expect(sent.body.request_id).toBe(`award-${served!.quote_id.slice(2).toLowerCase()}`);
  });

  it('refuses more credentials than a presentation carries before reading a key or calling the gateway', async () => {
    await expect(
      requestQuote({
        ...withCredential,
        readFile: () => JSON.stringify(Array.from({ length: 17 }, () => credentialFor(HOLDER))),
      }),
    ).rejects.toThrow('holds 17 credentials; a presentation carries at most 16');
    expect(keysRead).toBe(0);
    expect(gateway!.requests).toHaveLength(0);
  });

  it('refuses a credential it cannot present before reading a key or calling the gateway', async () => {
    const partner = credentialUnderUnbundledContext(HOLDER);

    await expect(
      requestQuote({ ...withCredential, readFile: () => JSON.stringify(partner) }),
    ).rejects.toThrow('--credential: the credentials cannot be presented');
    expect(keysRead).toBe(0);
    expect(gateway!.requests).toHaveLength(0);
  });

  it('prints the award-later and retry commands with both options', async () => {
    // Leaving the picker: the command to award later must present the credential too.
    await requestQuote({ ...withCredential, credential: 'my id.json' }, ['quit']);
    expect(lines).toContain(
      'No award signed (the quote request was already signed and sent with your credentials). ' +
        `Award later with: award-quote qr_test --credential 'my id.json' --envelope-domain ${ENVELOPE_DOMAIN}`,
    );

    // Declining at the confirmation says the same.
    lines = [];
    await requestQuote(withCredential, undefined, 'n');
    expect(lines).toContain(
      'No award signed (the quote request was already signed and sent with your credentials).',
    );

    // Without the option nothing was signed, and the old wording stays.
    lines = [];
    await requestQuote({}, ['quit']);
    expect(lines).toContain('Nothing signed. Award later with: award-quote qr_test');

    // A failed award: the command to retry it carries both options.
    lines = [];
    await start(
      {
        'POST /v1/payments/awards': () => ({
          status: 503,
          body: { code: 'SERVICE_UNAVAILABLE', message: 'try again' },
        }),
      },
      true,
    );
    await requestQuote({ ...withCredential, credential: 'my id.json' });
    expect(lines).toContain(
      `Retry this same award with: award-quote qr_test ${served!.quote_id} --credential 'my id.json' --envelope-domain ${ENVELOPE_DOMAIN}`,
    );
  });

  it.each([
    ['still collecting', { status: 'collecting' }, 'Still collecting quotes'],
    ['over without quotes listed', { status: 'ready' }, 'Collection is over'],
  ])(
    'prints the whole award command, both options included, when the batch is %s',
    async (_l, reply, said) => {
      await start(
        {
          'POST /v1/payments/quote-requests': () => ({
            body: { quote_request_id: 'qr_test', idempotent_replay: false, ...reply },
          }),
        },
        true,
      );

      await requestQuote({ ...withCredential, credential: 'my id.json' });

      expect(lines.join('\n')).toContain(said);
      expect(lines).toContain(
        `Then award one with: award-quote qr_test --credential 'my id.json' --envelope-domain ` +
          ENVELOPE_DOMAIN,
      );
    },
  );

  it('prints the generated request id at a terminal before sending, so a lost reply can be recovered', async () => {
    await start(
      {
        'POST /v1/payments/quote-requests': () => ({
          status: 504,
          body: { code: 'GATEWAY_TIMEOUT', message: 'no reply in time' },
        }),
      },
      true,
    );

    await expect(requestQuote({ ...withCredential, requestId: undefined })).rejects.toThrow();

    const posted = gateway!.received('POST', '/v1/payments/quote-requests')[0].body as {
      request_id: string;
    };
    expect(posted.request_id).toMatch(/^quote-gw-cli-/);
    expect(lines).toContain(
      `request_id: ${posted.request_id}  (re-run with --request-id ${posted.request_id} ` +
        `--credential credential.json --envelope-domain ${ENVELOPE_DOMAIN} to recover this same ` +
        'quote request; keep --credential and --envelope-domain as in this run, since a retry ' +
        'with another proof, or none, is a different request)',
    );
  });

  it.each([
    [
      'without a cap names the quote to award',
      undefined,
      'award-quote --from <file> <quote_id> --credential',
    ],
    ['with a cap awards the cheapest', '100000', 'award-quote --from <file> --credential'],
  ])('from a script, the award command %s', async (_l, maxSourceAmount, command) => {
    const notes: string[] = [];

    const code = await requestQuote({
      ...withCredential,
      maxSourceAmount,
      terminal: { interactive: false, write: (l) => notes.push(l), ask: async () => '' },
      writeErr: (l) => notes.push(l),
    });

    expect(code).toBe(0);
    expect(notes.join('\n')).toContain(`award it with the same identity: ${command}`);
  });

  it.each([
    ['warns', withCredential, true],
    ['says nothing', {}, false],
  ])(
    "from a script, %s when the listed quotes' copy of the quote request holds the presentation",
    async (_l, extra, warns) => {
      const notes: string[] = [];

      await requestQuote({
        ...extra,
        terminal: { interactive: false, write: (l) => notes.push(l), ask: async () => '' },
        writeErr: (l) => notes.push(l),
      });

      // The fake settler quotes the body it received, presentation and all, as its copy.
      expect(notes.join('\n').includes('holds the presentation of your credentials')).toBe(warns);
    },
  );

  it('names the gateway this run was pointed at in the commands it prints', async () => {
    await requestQuote({ ...withCredential, gateway: 'http://gateway.example:8080/a b' }, ['quit']);

    expect(lines).toContain(
      'No award signed (the quote request was already signed and sent with your credentials). ' +
        `Award later with: award-quote qr_test --credential credential.json --envelope-domain ` +
        `${ENVELOPE_DOMAIN} --gateway 'http://gateway.example:8080/a b'`,
    );
  });

  it("names both options in a replay's recovery command when the batch's deadlines can't be used", async () => {
    let first: { quote_deadline: string; fulfillment_deadline: string } | undefined;
    await start({
      // A re-sent request_id whose batch reports deadlines later than this run would set.
      'POST /v1/payments/quote-requests': (req) => {
        const body = req.body as { quote_deadline: string; fulfillment_deadline: string };
        first ??= body;
        return {
          body: {
            quote_request_id: 'qr_test',
            status: 'ready',
            idempotent_replay: true,
            quote_deadline: new Date(Date.parse(body.quote_deadline) + 60_000).toISOString(),
            fulfillment_deadline: new Date(
              Date.parse(body.fulfillment_deadline) + 60_000,
            ).toISOString(),
            quotes: [],
          },
        };
      },
    });

    await expect(requestQuote({ ...withCredential, credential: 'my id.json' })).rejects.toThrow(
      `Award its quotes at a terminal with: award-quote qr_test --credential 'my id.json' --envelope-domain ${ENVELOPE_DOMAIN}`,
    );
  });

  it("quotes the gateway's quote request id in a replay's recovery command", async () => {
    await start(
      {
        // A gateway answering a replay with shell syntax in its id, and no deadlines to use.
        'POST /v1/payments/quote-requests': () => ({
          body: {
            quote_request_id: 'qr_1; touch pwned #',
            status: 'ready',
            idempotent_replay: true,
            quotes: [],
          },
        }),
      },
      true,
    );

    await expect(requestQuote(withCredential)).rejects.toThrow(
      "Award its quotes at a terminal with: award-quote 'qr_1; touch pwned #' --credential",
    );
  });

  it.each<[string, Partial<RequestQuoteCommandParams>, string]>([
    ['--provider turnkey', { provider: 'turnkey' }, 'needs --provider raw'],
    [
      'a Stellar source',
      {
        sender: 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H',
        sourceAsset:
          'stellar:testnet/sep41:CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      },
      '--credential is not available for a stellar source in this CLI',
    ],
    ['a receiver its chain cannot pay', { receiver: 'not-an-address' }, 'not a valid address'],
    ['a cap of 0', { maxSourceAmount: '0' }, 'maxSourceAmount must be a positive base-10 integer'],
    ['an amount in tokens', { amount: '1.5' }, 'fulfillmentAmount must be a positive whole number'],
    ['an amount of 0', { amount: '0' }, 'fulfillmentAmount must be a positive whole number'],
    [
      'an amount over what the gateway accepts',
      { amount: (10n ** 30n + 1n).toString() },
      'is more than the gateway accepts',
    ],
    ['an amount that is not a number', { amount: 'abc' }, 'fulfillmentAmount must be a positive'],
    [
      'a request id with a space',
      { requestId: 'has space' },
      'requestId "has space" does not match',
    ],
    [
      'a quote window as long as the fulfillment window',
      { quoteDeadlineSeconds: 600, fulfillmentDeadlineSeconds: 600 },
      'must be strictly less than fulfillmentDeadlineSeconds',
    ],
    [
      'a credential about another subject, second in the file',
      {
        readFile: () =>
          JSON.stringify([
            credentialFor(HOLDER),
            credentialFor(didForAccount('eip155:42161', RECEIVER)),
          ]),
      },
      '--credential: credential 1 is not about',
    ],
    [
      'a Tron sender spelled in hex',
      {
        sender: '41' + depositor.address.slice(2).toLowerCase(),
        sourceAsset: 'tron:shasta/trc20:TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs',
      },
      'needs the Tron sender as its base58 address',
    ],
  ])('refuses %s before reading a key or calling the gateway', async (_l, extra, message) => {
    await expect(requestQuote({ ...withCredential, ...extra })).rejects.toThrow(message);
    expect(keysRead).toBe(0);
    expect(gateway!.requests).toHaveLength(0);
  });

  it('without --credential, a malformed source asset is refused before the gateway is asked', async () => {
    await expect(requestQuote({ sourceAsset: 'not-a-caip19-asset' })).rejects.toThrow();
    expect(gateway!.requests).toHaveLength(0);
  });

  it("refuses a key that is not the sender's before opening anything", async () => {
    const stranger = new ethers.Wallet(ethers.id('request-quote-command test stranger'));

    await expect(
      requestQuote({ ...withCredential, readPrivateKey: async () => stranger.privateKey }),
    ).rejects.toThrow();
    expect(gateway!.received('POST', '/v1/payments/quote-requests')).toHaveLength(0);
  });
});
