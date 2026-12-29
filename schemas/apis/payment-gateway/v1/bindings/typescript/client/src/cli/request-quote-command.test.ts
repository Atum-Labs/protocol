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
  ENVELOPE_DOMAIN,
  verifyAwardPresentation,
  verifyRequestPresentation,
} from '../test-support/credentials';
import { EXIT_PENDING } from './payment-outcome';
import { runRequestQuote, type RequestQuoteCommandParams } from './request-quote-command';
import type { Terminal } from './terminal';

const depositor = new ethers.Wallet(ethers.id('request-quote-command test depositor'));
const HOLDER = didForAccount('eip155:42161', depositor.address);
const SOURCE_ASSET = 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const DEST_ASSET = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const RECEIVER = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';

let gateway: FakeGateway;
let served: AwardedQuote | undefined;
let keysRead: number;
let asked: string[];

beforeEach(async () => {
  served = undefined;
  keysRead = 0;
  asked = [];
  gateway = await startFakeGateway({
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
    },
  });
});

afterEach(async () => {
  await gateway.close();
});

/** A person at a terminal who picks the first quote and answers yes. */
function terminal(): Terminal {
  return {
    choose: scriptedChoose(['enter']),
    interactive: true,
    write: () => undefined,
    ask: async (question) => {
      asked.push(question);
      return 'y';
    },
  };
}

function requestQuote(extra: Partial<RequestQuoteCommandParams> = {}) {
  return runRequestQuote({
    client: new PaymentGatewayClient({ BASE: gateway.url }),
    terminal: terminal(),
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

const withCredential = {
  credential: 'credential.json',
  envelopeDomain: ENVELOPE_DOMAIN,
  readFile: () => JSON.stringify(credentialFor(HOLDER)),
};

type Award = {
  body: {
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

    const [opened] = gateway.received('POST', '/v1/payments/quote-requests');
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

    const [sent] = gateway.received('POST', '/v1/payments/awards') as Award[];
    expect(sent.violation).toBeUndefined();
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
    const opened = gateway.received('POST', '/v1/payments/quote-requests')[0].body as Record<
      string,
      unknown
    >;
    expect(opened.proof).toBeUndefined();
    expect(opened.presentation).toBeUndefined();
    const [sent] = gateway.received('POST', '/v1/payments/awards') as Award[];
    expect(sent.body.presentation).toBeUndefined();
  });

  it('refuses more credentials than a presentation carries before reading a key or calling the gateway', async () => {
    await expect(
      requestQuote({
        ...withCredential,
        readFile: () => JSON.stringify(Array.from({ length: 17 }, () => credentialFor(HOLDER))),
      }),
    ).rejects.toThrow('holds 17 credentials; a presentation carries at most 16');
    expect(keysRead).toBe(0);
    expect(gateway.requests).toHaveLength(0);
  });

  it('refuses a credential it cannot present before reading a key or calling the gateway', async () => {
    const credential = credentialFor(HOLDER);
    const partner = {
      ...credential,
      '@context': [
        ...(credential['@context'] as string[]),
        'https://partner.example/credentials/v1',
      ],
    };

    await expect(
      requestQuote({ ...withCredential, readFile: () => JSON.stringify(partner) }),
    ).rejects.toThrow('--credential: the credentials cannot be presented');
    expect(keysRead).toBe(0);
    expect(gateway.requests).toHaveLength(0);
  });

  it("refuses a key that is not the sender's before opening anything", async () => {
    const stranger = new ethers.Wallet(ethers.id('request-quote-command test stranger'));

    await expect(
      requestQuote({ ...withCredential, readPrivateKey: async () => stranger.privateKey }),
    ).rejects.toThrow();
    expect(gateway.received('POST', '/v1/payments/quote-requests')).toHaveLength(0);
  });
});
