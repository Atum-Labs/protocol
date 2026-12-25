// awardQuote and prepareQuoteRequest's quote_selector, end to end against the contract-checked fake
// gateway, on every source chain family, with the real chain adapters and raw-key signers.
import bs58 from 'bs58';
import { ethers } from 'ethers';
import nacl from 'tweetnacl';

import {
  deriveDepositRequestHash,
  verifyPaymentRequestJSON,
  verifyReserveAuth,
} from '@atum-labs/payment-request-sender-auth';
import {
  ESCROW_LABEL_DEPOSIT,
  ESCROW_LABEL_RESERVE,
  escrowMessage,
  type EscrowLabel,
  type EscrowMessageForm,
} from '@atum-labs/solana-escrow-encoding';
import { normalizeAddress } from '@atum-labs/tvm-escrow-encoding';
import { PaymentGatewayClient, createSenderSigner, getErrorResponse } from './index';
import type { AwardQuoteParams, AwardRequest, CreateQuoteRequest, SenderSigner } from './index';
import { readAwardInputs, signAward } from './award-quote';
import type { ChainDefaults } from './chain-adapters';
import {
  AWARD_REQUEST_ENVELOPE_CONTEXT_URL,
  AWARD_REQUEST_ENVELOPE_TYPE,
  computeAwardHash,
} from '@atum-labs/award-hash';
import {
  buildEnvelope,
  createAwardOriginator,
  didForAccount,
  ed25519SignerFromSecretKey,
  PAYMENT_REQUEST_ENVELOPE_TYPE,
  signerFromEthersWallet,
  verificationMethodForAccount,
} from './signing';
import type { AwardOriginator, AwardOriginatorOptions } from './signing';
import { SIGN_AWARD_PRESENTATION } from './award-originator-key';
import { signHolderEnvelope } from './envelope-signing';
import { startFakeGateway, type FakeGateway, type Responder } from './test-support/fake-gateway';
import { quoteFor as settlerQuote, tronBase58 } from './test-support/quotes';
import {
  atumIdCredentialFor,
  BID_AWARD_ENVELOPE,
  credentialFor,
  ENVELOPE_DOMAIN,
  verifyAuthorityAwardPresentation,
  verifyAwardPresentation,
} from './test-support/credentials';

const depositorWallet = new ethers.Wallet(ethers.id('award-quote test depositor'));
const selectorWallet = new ethers.Wallet(ethers.id('award-quote test selector'));
const solanaDepositorSeed = ethers.id('award-quote test solana depositor').slice(2);
const solanaSelectorSeed = ethers.id('award-quote test solana selector').slice(2);
const solanaDepositor = nacl.sign.keyPair.fromSeed(Buffer.from(solanaDepositorSeed, 'hex'));
const solanaSelector = nacl.sign.keyPair.fromSeed(Buffer.from(solanaSelectorSeed, 'hex'));

const evmAccount = (byte: string) => '0x' + byte.repeat(20);
const solanaAccount = (byte: number) => bs58.encode(Buffer.alloc(32, byte));

interface Chain {
  name: 'eip155' | 'tron' | 'solana';
  chainId: string;
  sourceAsset: string;
  depositor: string;
  depositorKey: string;
  selector: string;
  selectorKey: string;
  /** The gateway's own selector, as /v1/defaults lists it. */
  gatewaySelector: string;
  settler: string;
  defaults: Record<string, unknown>;
}

const CHAINS: Chain[] = [
  {
    name: 'eip155',
    chainId: 'eip155:42161',
    sourceAsset: 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    depositor: depositorWallet.address,
    depositorKey: depositorWallet.privateKey,
    selector: selectorWallet.address,
    selectorKey: selectorWallet.privateKey,
    gatewaySelector: evmAccount('3a'),
    settler: evmAccount('55'),
    defaults: {
      escrow_contract: evmAccount('11'),
      quote_selector: evmAccount('3a'),
      fulfillment_verifier: { account: evmAccount('44'), endpoint: 'https://verifier.example' },
      fulfillment_proxy: evmAccount('22'),
    },
  },
  {
    name: 'tron',
    chainId: 'tron:shasta',
    sourceAsset: 'tron:shasta/trc20:TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs',
    depositor: tronBase58(depositorWallet.address),
    depositorKey: depositorWallet.privateKey,
    selector: tronBase58(selectorWallet.address),
    selectorKey: selectorWallet.privateKey,
    gatewaySelector: tronBase58(evmAccount('33')),
    settler: tronBase58(evmAccount('55')),
    defaults: {
      escrow_contract: tronBase58(evmAccount('11')),
      quote_selector: tronBase58(evmAccount('33')),
      fulfillment_verifier: {
        account: tronBase58(evmAccount('44')),
        endpoint: 'https://verifier.example',
      },
      fulfillment_proxy: tronBase58(evmAccount('22')),
    },
  },
  {
    name: 'solana',
    chainId: 'solana:devnet',
    sourceAsset: `solana:devnet/spl:${solanaAccount(0x66)}`,
    depositor: bs58.encode(solanaDepositor.publicKey),
    depositorKey: solanaDepositorSeed,
    selector: bs58.encode(solanaSelector.publicKey),
    selectorKey: solanaSelectorSeed,
    gatewaySelector: solanaAccount(0x33),
    settler: solanaAccount(0x55),
    defaults: {
      escrow_contract: solanaAccount(0x11),
      quote_selector: solanaAccount(0x33),
      fulfillment_verifier: { account: solanaAccount(0x44), endpoint: 'https://verifier.example' },
      fulfillment_proxy: solanaAccount(0x22),
      svm_signature_cluster_id: 'devnet',
      svm_signature_domain_version: 5,
    },
  },
];

const DESTINATION_ASSET = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const DESTINATION_ACCOUNT = evmAccount('77');
const CAP = '100000';
const QUOTE_AMOUNT = '99000';
const QUOTE_ID = '0x' + 'cd'.repeat(32);
const ISSUED_AT = BigInt(Math.floor(Date.now() / 1000));

function defaultsResponder(versions: number[]): Responder {
  return (req) => {
    const chainId = req.query.chain_id;
    const chain = CHAINS.find((c) => c.chainId === chainId);
    return {
      body: {
        chain_id: chainId,
        ...(chain?.defaults ?? CHAINS[0].defaults),
        deposit_request_hash_versions: versions,
      },
    };
  };
}

let gateway: FakeGateway;
let client: PaymentGatewayClient;

async function startGateway(
  responders: Record<string, Responder> = {},
  options: { allowInvalidResponses?: boolean; versions?: number[] } = {},
): Promise<void> {
  gateway = await startFakeGateway({
    responders: {
      'GET /v1/defaults': defaultsResponder(options.versions ?? [1, 2]),
      ...responders,
    },
    allowInvalidResponses: options.allowInvalidResponses,
  });
  client = new PaymentGatewayClient({ BASE: gateway.url });
}

afterEach(async () => {
  await gateway?.close();
});

function quoteRequestFor(chain: Chain, quoteSelector?: string): Promise<CreateQuoteRequest> {
  return client.prepareQuoteRequest({
    depositor: chain.depositor,
    fulfillmentAmount: '98000',
    sourceAsset: chain.sourceAsset,
    destinationAccount: DESTINATION_ACCOUNT,
    destinationAsset: DESTINATION_ASSET,
    maxSourceAmount: CAP,
    requestId: `qr-${chain.name}`,
    ...(quoteSelector !== undefined ? { quoteSelector } : {}),
  });
}

function quoteFor(
  chain: Chain,
  quoteRequest: CreateQuoteRequest,
  fields: Record<string, unknown> = {},
) {
  return settlerQuote(quoteRequest, {
    quoteId: QUOTE_ID,
    sourceAmount: QUOTE_AMOUNT,
    settlerAddress: chain.settler,
    fields,
  });
}

function signer(chain: Chain, key: string): SenderSigner {
  return createSenderSigner(chain.chainId, { privateKey: key });
}

function awardParams(
  chain: Chain,
  quoteRequest: CreateQuoteRequest,
  overrides: Partial<AwardQuoteParams> = {},
): AwardQuoteParams {
  return {
    requestId: `award-${chain.name}`,
    quoteRequestId: 'qr_test',
    quoteRequest,
    quote: quoteFor(chain, quoteRequest),
    depositorSigner: signer(chain, chain.depositorKey),
    // The reader is used only for a cluster with an RPC URL, and solana:devnet has no default one.
    solanaRpcUrl: 'http://solana-rpc.test',
    solanaClockReader: async () => ISSUED_AT,
    ...overrides,
  };
}

/** The award's sender_auth verified as the gateway verifies it: for the quote's amount. */
function verifyDeposit(
  chain: Chain,
  quoteRequest: CreateQuoteRequest,
  senderAuth: unknown,
  reserver: string,
) {
  return verifyPaymentRequestJSON(JSON.stringify({ ...quoteRequest, sender_auth: senderAuth }), {
    quoteSourceAmount: QUOTE_AMOUNT,
    escrowContract: quoteRequest.escrow_contract_address,
    reserver,
    releaser: quoteRequest.fulfillment_verifier.account,
    depositRequestHashV2Mode: 'enforce',
    ...(chain.name === 'solana'
      ? { svmSignatureClusterId: 'devnet', svmSignatureDomainVersion: 5 }
      : {}),
  });
}

function reserveExpectations(chain: Chain, quoteRequest: CreateQuoteRequest, depositId: string) {
  return {
    network: chain.chainId,
    escrowContract: quoteRequest.escrow_contract_address,
    depositId,
    quoteHash: QUOTE_ID,
    settler: chain.settler,
    sourceAmount: QUOTE_AMOUNT,
    ...(chain.name === 'solana'
      ? { svmSignatureClusterId: 'devnet', svmSignatureDomainVersion: 5 }
      : {}),
  };
}

describe('prepareQuoteRequest quote_selector', () => {
  beforeEach(() => startGateway());

  it.each(CHAINS)('$name: defaults to source.account', async (chain) => {
    const quoteRequest = await quoteRequestFor(chain);
    expect(quoteRequest.quote_selector).toBe(
      chain.name === 'tron' ? normalizeAddress(chain.depositor) : chain.depositor,
    );
  });

  it.each(CHAINS)('$name: sends a named selector, Tron in hex', async (chain) => {
    const quoteRequest = await quoteRequestFor(chain, chain.selector);
    expect(quoteRequest.quote_selector).toBe(
      chain.name === 'tron' ? normalizeAddress(chain.selector) : chain.selector,
    );
  });

  it.each(CHAINS)("$name: refuses the gateway's own selector", async (chain) => {
    const gatewaySelector =
      chain.name === 'eip155'
        ? chain.gatewaySelector.toUpperCase().replace('0X', '0x')
        : chain.gatewaySelector;
    await expect(quoteRequestFor(chain, gatewaySelector)).rejects.toThrow(
      "is the gateway's own selector",
    );
  });

  it('refuses a malformed selector before fetching defaults', async () => {
    await expect(quoteRequestFor(CHAINS[0], 'not-an-address')).rejects.toThrow();
    expect(gateway.received('GET', '/v1/defaults')).toHaveLength(0);
  });
});

describe('awardQuote', () => {
  describe.each(CHAINS)('$name', (chain) => {
    beforeEach(() => startGateway());

    it("signs the deposit for the quote's source_amount naming the selector, and the reserve over the derived payment id", async () => {
      const quoteRequest = await quoteRequestFor(chain);
      const { paymentId, request, response } = await client.awardQuote(
        awardParams(chain, quoteRequest),
      );

      const [posted] = gateway.received('POST', '/v1/payments/awards');
      expect(posted.violation).toBeUndefined();
      expect(posted.body).toEqual(request);
      expect(Object.keys(request).sort()).toEqual(
        ['quote_id', 'quote_request_id', 'request_id', 'reserve_auth', 'sender_auth'].sort(),
      );
      expect(request).toMatchObject({
        request_id: `award-${chain.name}`,
        quote_request_id: 'qr_test',
        quote_id: QUOTE_ID,
      });
      expect(response.payment_id).toBe('0xpayment');

      const deposit = verifyDeposit(
        chain,
        quoteRequest,
        request.sender_auth,
        quoteRequest.quote_selector!,
      );
      expect(deposit.results[0].permit.amount).toBe(QUOTE_AMOUNT);
      const signed = request.sender_auth!.signed_messages[0];
      if (chain.name === 'eip155') {
        const nonce = (JSON.parse(signed.message_prehash!) as { message: { nonce: string } })
          .message.nonce;
        expect(paymentId).toBe(
          ethers.keccak256(
            ethers.AbiCoder.defaultAbiCoder().encode(
              ['address', 'bytes', 'uint256'],
              [chain.depositor, signed.signature, nonce],
            ),
          ),
        );
      }
      if (chain.name === 'solana') {
        expect(paymentId).toBe(signed.message.toLowerCase());
      }
      const reserve = await verifyReserveAuth(request.reserve_auth!, {
        ...reserveExpectations(chain, quoteRequest, paymentId),
        reserver: chain.depositor,
      });
      expect(reserve.reason).toBe('verified');
    });

    it('has a named selector sign the reserve and the depositor the deposit', async () => {
      const quoteRequest = await quoteRequestFor(chain, chain.selector);
      const { paymentId, request } = await client.awardQuote(
        awardParams(chain, quoteRequest, { selectorSigner: signer(chain, chain.selectorKey) }),
      );

      const deposit = verifyDeposit(
        chain,
        quoteRequest,
        request.sender_auth,
        quoteRequest.quote_selector!,
      );
      const canonical = (a: string) =>
        chain.name === 'tron' ? normalizeAddress(a) : a.toLowerCase();
      expect(canonical(deposit.recoveredAccount)).toBe(canonical(chain.depositor));
      const expectations = reserveExpectations(chain, quoteRequest, paymentId);
      const bySelector = await verifyReserveAuth(request.reserve_auth!, {
        ...expectations,
        reserver: chain.selector,
      });
      expect(bySelector.reason).toBe('verified');
      const byDepositor = await verifyReserveAuth(request.reserve_auth!, {
        ...expectations,
        reserver: chain.depositor,
      });
      expect(byDepositor.reason).not.toBe('verified');
    });

    it.each([
      ['absent', null],
      ['empty', ''],
      ['blank', '  '],
    ])(
      'refuses a quote request whose quote_selector is %s, before signing or posting',
      async (_label, value) => {
        const { quote_selector: _named, ...rest } = await quoteRequestFor(chain);
        const quoteRequest = (
          value === null ? rest : { ...rest, quote_selector: value }
        ) as CreateQuoteRequest;
        const sign = jest.fn();
        await expect(
          client.awardQuote(awardParams(chain, quoteRequest, { depositorSigner: { sign } })),
        ).rejects.toThrow('the quote request names no quote_selector');
        expect(sign).not.toHaveBeenCalled();
        expect(gateway.received('POST', '/v1/payments/awards')).toHaveLength(0);
      },
    );

    it('refuses a named selector without its signer, before signing', async () => {
      const quoteRequest = await quoteRequestFor(chain, chain.selector);
      const sign = jest.fn();
      await expect(
        client.awardQuote(awardParams(chain, quoteRequest, { depositorSigner: { sign } })),
      ).rejects.toThrow('pass its signer as selectorSigner');
      expect(sign).not.toHaveBeenCalled();
    });
  });

  describe.each(CHAINS.filter((chain) => chain.name !== 'solana'))('$name signers', (chain) => {
    beforeEach(() => startGateway());

    const pinned = (key: string, pinnedAddress: string) =>
      createSenderSigner(chain.chainId, { privateKey: key, pinnedAddress });
    const awards = () => gateway.received('POST', '/v1/payments/awards');

    it.each<[string, () => Partial<AwardQuoteParams>, string]>([
      [
        'depositor',
        () => ({
          depositorSigner: pinned(chain.selectorKey, chain.depositor),
          selectorSigner: pinned(chain.selectorKey, chain.selector),
        }),
        chain.depositor,
      ],
      [
        'selector',
        () => ({
          depositorSigner: pinned(chain.depositorKey, chain.depositor),
          selectorSigner: pinned(chain.depositorKey, chain.selector),
        }),
        chain.selector,
      ],
    ])(
      'sends no award when the pinned %s signer has another key',
      async (_who, signers, account) => {
        const quoteRequest = await quoteRequestFor(chain, chain.selector);
        const award = async () => client.awardQuote(awardParams(chain, quoteRequest, signers()));

        await expect(award()).rejects.toThrow(account);
        expect(awards()).toHaveLength(0);
      },
    );

    // A Turnkey signer checks its pin only here, when it is asked to sign.
    it.each(['depositorSigner', 'selectorSigner'] as const)(
      'sends no award when the %s refuses to sign',
      async (role) => {
        const quoteRequest = await quoteRequestFor(chain, chain.selector);
        const sign = jest.fn().mockRejectedValue(new Error('address mismatch'));
        const award = client.awardQuote(
          awardParams(chain, quoteRequest, {
            depositorSigner: pinned(chain.depositorKey, chain.depositor),
            selectorSigner: pinned(chain.selectorKey, chain.selector),
            [role]: { sign },
          }),
        );

        await expect(award).rejects.toThrow('address mismatch');
        expect(sign).toHaveBeenCalledTimes(1);
        expect(awards()).toHaveLength(0);
      },
    );

    it('sends one award that verifies when both signers are pinned to their own accounts', async () => {
      const quoteRequest = await quoteRequestFor(chain, chain.selector);
      const { paymentId, request } = await client.awardQuote(
        awardParams(chain, quoteRequest, {
          depositorSigner: pinned(chain.depositorKey, chain.depositor),
          selectorSigner: pinned(chain.selectorKey, chain.selector),
        }),
      );

      expect(awards()).toHaveLength(1);
      expect(awards()[0].violation).toBeUndefined();
      const deposit = verifyDeposit(
        chain,
        quoteRequest,
        request.sender_auth,
        quoteRequest.quote_selector!,
      );
      expect(deposit.results[0].permit.amount).toBe(QUOTE_AMOUNT);
      const reserve = await verifyReserveAuth(request.reserve_auth!, {
        ...reserveExpectations(chain, quoteRequest, paymentId),
        reserver: chain.selector,
      });
      expect(reserve.reason).toBe('verified');
    });

    // A contract account's owner signs with a key that does not derive the account.
    it('sends an award whose unpinned signers have other keys than the accounts they sign for', async () => {
      const quoteRequest = await quoteRequestFor(chain, chain.selector);
      const { request } = await client.awardQuote(
        awardParams(chain, quoteRequest, {
          depositorSigner: signer(chain, chain.selectorKey),
          selectorSigner: signer(chain, chain.depositorKey),
        }),
      );

      expect(awards()).toHaveLength(1);
      expect(awards()[0].violation).toBeUndefined();
      expect(awards()[0].body).toEqual(request);
    });
  });

  describe.each(CHAINS.filter((chain) => chain.name !== 'solana'))('$name retry', (chain) => {
    beforeEach(() => startGateway());

    it('signs the same deposit and payment id for the same award key', async () => {
      const quoteRequest = await quoteRequestFor(chain);
      const first = await client.awardQuote(awardParams(chain, quoteRequest));
      const again = await client.awardQuote(awardParams(chain, quoteRequest));
      expect(again.request).toEqual(first.request);
      expect(again.paymentId).toBe(first.paymentId);

      const other = await client.awardQuote(
        awardParams(chain, quoteRequest, { requestId: 'award-other' }),
      );
      expect(other.paymentId).not.toBe(first.paymentId);
    });
  });

  describe('solana retry', () => {
    const chain = CHAINS.find((c) => c.name === 'solana')!;
    beforeEach(() => startGateway());

    it('keeps the nonce and request id but signs a new deposit at a later issued_at', async () => {
      const quoteRequest = await quoteRequestFor(chain);
      const deposit = (request: AwardRequest) =>
        JSON.parse(request.sender_auth!.signed_messages[0].message_prehash!) as {
          nonce: string;
          issued_at: string;
        };
      const first = await client.awardQuote(awardParams(chain, quoteRequest));
      const later = await client.awardQuote(
        awardParams(chain, quoteRequest, { solanaClockReader: async () => ISSUED_AT + 5n }),
      );

      expect(deposit(later.request).nonce).toBe(deposit(first.request).nonce);
      expect(
        BigInt(deposit(later.request).issued_at) - BigInt(deposit(first.request).issued_at),
      ).toBe(5n);
      expect(later.paymentId).not.toBe(first.paymentId);
      expect(later.request.request_id).toBe(first.request.request_id);
    });
  });

  describe('refusals before signing', () => {
    const chain = CHAINS[0];
    beforeEach(() => startGateway());

    it.each<[string, (q: CreateQuoteRequest) => Partial<AwardQuoteParams>, string | RegExp]>([
      [
        'a quote for another quote request',
        (q) => ({
          quote: quoteFor(chain, q, {
            payment_request_json: JSON.stringify({ ...q, fulfillment_amount: '1' }),
          }),
        }),
        'the quote is not for this quote request',
      ],
      [
        'a quote naming another source account',
        (q) => ({
          quote: quoteFor(chain, q, {
            source: { id: q.source.asset_identifier, account: evmAccount('99') },
          }),
        }),
        "the quote's source.account is not the quote request's",
      ],
      [
        'a quote past its award_deadline',
        (q) => ({
          quote: quoteFor(chain, q, { award_deadline: '2020-01-01T00:00:00Z' }),
        }),
        // The whole message: the payer of a signed deposit has funded nothing.
        /^payment-gateway-client: the quote's award_deadline 2020-01-01T00:00:00Z has passed$/,
      ],
      [
        'a quote above the cap',
        (q) => ({ quote: quoteFor(chain, q, { source_amount: '100001' }) }),
        "is above the request's max_source_amount",
      ],
      [
        'a malformed quote_id',
        (q) => ({ quote: { ...quoteFor(chain, q), quote_id: '0x1234' } }),
        'quote_id is not a 0x-prefixed 32-byte lower-case hex value',
      ],
      [
        'an upper-case quote_id',
        (q) => ({ quote: { ...quoteFor(chain, q), quote_id: '0x' + 'CD'.repeat(32) } }),
        'quote_id is not a 0x-prefixed 32-byte lower-case hex value',
      ],
      [
        'an award request_id outside the pattern',
        () => ({ requestId: 'award#1' }),
        'does not match',
      ],
      ['an empty award request_id', () => ({ requestId: '' }), 'requestId is required'],
      ['an empty quoteRequestId', () => ({ quoteRequestId: '' }), 'quoteRequestId is required'],
      [
        'a quote with no fulfillment_quote',
        () => ({ quote: { quote_id: QUOTE_ID, fulfillment_quote: null as never } }),
        'the quote has no fulfillment_quote object',
      ],
      [
        'an award_deadline that is not a timestamp',
        (q) => ({ quote: quoteFor(chain, q, { award_deadline: 'soon' }) }),
        "the quote's award_deadline is not a timestamp",
      ],
      ...['', '0', '0x10', ' 5', '1e6'].map(
        (amount): [string, (q: CreateQuoteRequest) => Partial<AwardQuoteParams>, string] => [
          `a source_amount of ${JSON.stringify(amount)}`,
          (q) => ({ quote: quoteFor(chain, q, { source_amount: amount }) }),
          "the quote's source_amount is not a decimal integer above zero",
        ],
      ),
      [
        'a quote with no settler_address',
        (q) => ({ quote: quoteFor(chain, q, { settler_address: '' }) }),
        'the quote has no settler_address',
      ],
      [
        'a settler_address that is not an address on the source chain',
        (q) => ({ quote: quoteFor(chain, q, { settler_address: '0x1234' }) }),
        'reserve_auth: the settler is not a non-zero address on this chain',
      ],
      [
        'a fulfillment_deadline that is not a timestamp',
        (q) => {
          const quoteRequest = { ...q, fulfillment_deadline: '2026-13-45T25:61:00Z' };
          return { quoteRequest, quote: quoteFor(chain, quoteRequest) };
        },
        'fulfillment_deadline is not a valid date and time',
      ],
    ])('%s', async (_label, override, message) => {
      const quoteRequest = await quoteRequestFor(chain);
      const sign = jest.fn();
      await expect(
        client.awardQuote({
          ...awardParams(chain, quoteRequest, { depositorSigner: { sign } }),
          ...override(quoteRequest),
        }),
      ).rejects.toThrow(message);
      expect(sign).not.toHaveBeenCalled();
      expect(gateway.received('POST', '/v1/payments/awards')).toHaveLength(0);
    });
  });

  it("signs a permit for the quote's amount when the quote request sets no cap", async () => {
    const chain = CHAINS[0];
    await startGateway();
    const quoteRequest = await client.prepareQuoteRequest({
      depositor: chain.depositor,
      fulfillmentAmount: '98000',
      sourceAsset: chain.sourceAsset,
      destinationAccount: DESTINATION_ACCOUNT,
      destinationAsset: DESTINATION_ASSET,
      requestId: 'qr-no-cap',
    });
    expect(quoteRequest.max_source_amount).toBeUndefined();

    const { request } = await client.awardQuote(awardParams(chain, quoteRequest));

    const deposit = verifyDeposit(chain, quoteRequest, request.sender_auth, chain.depositor);
    expect(deposit.results[0].permit.amount).toBe(QUOTE_AMOUNT);
  });

  it('re-sends an awarded quote after its award_deadline, for the gateway to replay', async () => {
    const chain = CHAINS[0];
    await startGateway();
    const quoteRequest = await quoteRequestFor(chain);
    const listed = {
      ...quoteFor(chain, quoteRequest, {
        award_deadline: new Date(Date.now() - 60_000).toISOString(),
      }),
      awarded_payment_id: '0x' + '77'.repeat(32),
    };

    const { request } = await client.awardQuote(
      awardParams(chain, quoteRequest, { quote: listed }),
    );

    expect(request.quote_id).toBe(QUOTE_ID);
    expect(gateway.received('POST', '/v1/payments/awards')).toHaveLength(1);
  });

  // Guards of signAward that awardQuote's own checks reach first.
  it.each<[string, number, (q: CreateQuoteRequest) => CreateQuoteRequest, string]>([
    ['a Solana deposit whose issued_at was not resolved', 2, (q) => q, 'issued_at resolved'],
    [
      'a fulfillment_deadline that is not a timestamp',
      0,
      (q) => ({ ...q, fulfillment_deadline: 'soon' }),
      "the quote request's fulfillment_deadline is not a timestamp",
    ],
  ])('signAward refuses %s, before signing', async (_label, chainIndex, change, message) => {
    const chain = CHAINS[chainIndex];
    await startGateway();
    const quoteRequest = await quoteRequestFor(chain);
    const sign = jest.fn();
    const depositorSigner = { sign };
    const params = awardParams(chain, quoteRequest, { depositorSigner });

    await expect(
      signAward({
        ...params,
        depositorSigner,
        quoteRequest: change(quoteRequest),
        inputs: readAwardInputs({ ...params, now: Date.now() }),
        chainDefaults: {} as ChainDefaults,
        depositRequestHashVersion: 2,
      }),
    ).rejects.toThrow(message);
    expect(sign).not.toHaveBeenCalled();
  });

  it('commits the quote request body with depositRequestHash v2 when the gateway lists it', async () => {
    const chain = CHAINS[0];
    await startGateway({}, { versions: [1, 2] });
    const quoteRequest = await quoteRequestFor(chain);
    const { request } = await client.awardQuote(awardParams(chain, quoteRequest));

    expect(() =>
      verifyDeposit(
        chain,
        { ...quoteRequest, fulfillment_amount: '97000' },
        request.sender_auth,
        quoteRequest.quote_selector!,
      ),
    ).toThrow('request_hash_mismatch');
  });

  it('signs v1 when the gateway lists only v1', async () => {
    const chain = CHAINS[0];
    await startGateway({}, { versions: [1] });
    const quoteRequest = await quoteRequestFor(chain);
    const { request } = await client.awardQuote(awardParams(chain, quoteRequest));

    const deposit = verifyDeposit(
      chain,
      quoteRequest,
      request.sender_auth,
      quoteRequest.quote_selector!,
    );
    expect(deposit.results[0].permit.amount).toBe(QUOTE_AMOUNT);
    const prehash = JSON.parse(request.sender_auth!.signed_messages[0].message_prehash!);
    expect(prehash.message.witness.depositRequestHash).toBe(
      deriveDepositRequestHash(quoteRequest.request_id),
    );
  });

  it('sends wait=true and surfaces idempotent_replay', async () => {
    const chain = CHAINS[0];
    await startGateway({
      'POST /v1/payments/awards': () => ({
        body: { payment_id: '0xpayment', status: 'completed', idempotent_replay: true },
      }),
    });
    const quoteRequest = await quoteRequestFor(chain);
    const { response } = await client.awardQuote(awardParams(chain, quoteRequest, { wait: true }));

    expect(gateway.received('POST', '/v1/payments/awards')[0].query.wait).toBe('true');
    expect(response.idempotent_replay).toBe(true);
  });

  it("hands a refusal to the caller as an ApiError with the gateway's code", async () => {
    const chain = CHAINS[0];
    await startGateway(
      {
        'POST /v1/payments/awards': () => ({
          status: 409,
          body: {
            code: 'QUOTE_REQUEST_ALREADY_AWARDED',
            message: 'a quote of this quote request has already been awarded',
          },
        }),
      },
      { allowInvalidResponses: true },
    );
    const quoteRequest = await quoteRequestFor(chain);
    const error = await client
      .awardQuote(awardParams(chain, quoteRequest))
      .catch((e: unknown) => e);

    expect(getErrorResponse(error)?.code).toBe('QUOTE_REQUEST_ALREADY_AWARDED');
  });
});

describe('awardQuote with an originator', () => {
  beforeEach(() => startGateway());

  /** The depositor as the originator: its own credential, signed with its own key. */
  function originatorFor(chain: Chain, overrides: Partial<AwardOriginatorOptions> = {}) {
    const holder = didForAccount(chain.chainId, chain.depositor);
    const solana = chain.name === 'solana';
    return createAwardOriginator({
      holderVCs: [credentialFor(holder, solana)],
      signer: solana
        ? ed25519SignerFromSecretKey(solanaDepositor.secretKey)
        : signerFromEthersWallet(depositorWallet),
      holder,
      verificationMethod: verificationMethodForAccount(chain.chainId, chain.depositor),
      domain: ENVELOPE_DOMAIN,
      ...overrides,
    });
  }

  const challengeOf = (request: AwardRequest) =>
    (request.presentation as { proof: { challenge: string } }).proof.challenge;

  it.each(CHAINS)('$name: sends no presentation without an originator', async (chain) => {
    const quoteRequest = await quoteRequestFor(chain);
    const { request } = await client.awardQuote(awardParams(chain, quoteRequest));

    const [posted] = gateway.received('POST', '/v1/payments/awards');
    expect(posted.body).toEqual(request);
    expect(Object.keys(posted.body as object)).not.toContain('presentation');
  });

  it("an originator's only public method is check; awardQuote signs through its own key", () => {
    expect(Reflect.ownKeys(originatorFor(CHAINS[0]))).toEqual(['check', SIGN_AWARD_PRESENTATION]);
  });

  it.each(CHAINS)(
    '$name: presents the credentials, bound to the award by its hash',
    async (chain) => {
      const quoteRequest = await quoteRequestFor(chain);
      const { paymentId, request } = await client.awardQuote(
        awardParams(chain, quoteRequest, { originator: originatorFor(chain) }),
      );

      const [posted] = gateway.received('POST', '/v1/payments/awards');
      expect(posted.violation).toBeUndefined();
      expect(posted.body).toEqual(request);
      // The preimage spelled out, so a change of field order fails here, not only at a verifier.
      const challenge = ethers.keccak256(
        ethers.toUtf8Bytes(['atum:award_hash:v1', paymentId, QUOTE_ID, chain.settler].join('\n')),
      );
      expect(challengeOf(request)).toBe(challenge);
      await expect(
        verifyAwardPresentation(request.presentation, {
          holder: didForAccount(chain.chainId, chain.depositor),
          challenge,
        }),
      ).resolves.toBeDefined();
    },
  );

  it('signs a presentation that cannot pass as a payment envelope', async () => {
    const chain = CHAINS[0];
    const quoteRequest = await quoteRequestFor(chain);
    const { request } = await client.awardQuote(
      awardParams(chain, quoteRequest, { originator: originatorFor(chain) }),
    );

    await expect(
      verifyAwardPresentation(request.presentation, {
        holder: didForAccount(chain.chainId, chain.depositor),
        challenge: challengeOf(request),
        declarationType: PAYMENT_REQUEST_ENVELOPE_TYPE,
      }),
    ).rejects.toThrow();
  });

  const AWARD_REQUEST = {
    type: AWARD_REQUEST_ENVELOPE_TYPE,
    contextUrl: AWARD_REQUEST_ENVELOPE_CONTEXT_URL,
  };
  /** The presentation with `type` appended after signing. */
  const appended = (presentation: unknown, type: string) => {
    const copy = structuredClone(presentation) as { type: string[] };
    copy.type.push(type);
    return copy;
  };
  /** The presentation relabelled from one kind to the other, its type and its context. */
  const relabelled = (
    presentation: unknown,
    from: { type: string; contextUrl: string },
    to: { type: string; contextUrl: string },
  ) => {
    const copy = structuredClone(presentation) as { type: string[]; '@context': string[] };
    copy.type = copy.type.map((t) => (t === from.type ? to.type : t));
    copy['@context'] = copy['@context'].map((c) => (c === from.contextUrl ? to.contextUrl : c));
    return copy;
  };
  const SIGNATURE_REFUSED = /signer\/holder mismatch|signature verification failed/;

  it.each(CHAINS)(
    "$name: signs a presentation that cannot pass as the award authority's",
    async (chain) => {
      const quoteRequest = await quoteRequestFor(chain);
      const { request } = await client.awardQuote(
        awardParams(chain, quoteRequest, { originator: originatorFor(chain) }),
      );
      const expected = {
        holder: didForAccount(chain.chainId, chain.depositor),
        challenge: challengeOf(request),
      };

      await expect(
        verifyAwardPresentation(request.presentation, {
          ...expected,
          declarationType: BID_AWARD_ENVELOPE.type,
        }),
      ).rejects.toThrow(/declaration-type binding/);
      await expect(
        verifyAuthorityAwardPresentation(
          appended(request.presentation, BID_AWARD_ENVELOPE.type),
          expected,
        ),
      ).rejects.toThrow(/names a type its @context does not define/);
      await expect(
        verifyAuthorityAwardPresentation(
          relabelled(request.presentation, AWARD_REQUEST, BID_AWARD_ENVELOPE),
          expected,
        ),
      ).rejects.toThrow(SIGNATURE_REFUSED);
    },
  );

  it.each(CHAINS)(
    "$name: the award authority's envelope cannot pass as an originator's award presentation",
    async (chain) => {
      const solana = chain.name === 'solana';
      const holder = didForAccount(chain.chainId, chain.depositor);
      const challenge = computeAwardHash('0x' + '5a'.repeat(32), QUOTE_ID, chain.settler);
      const authorityEnvelope = await signHolderEnvelope(
        BID_AWARD_ENVELOPE,
        {
          holderVCs: [credentialFor(holder, solana)],
          signer: solana
            ? ed25519SignerFromSecretKey(solanaDepositor.secretKey)
            : signerFromEthersWallet(depositorWallet),
          holder,
          verificationMethod: verificationMethodForAccount(chain.chainId, chain.depositor),
          domain: ENVELOPE_DOMAIN,
          challenge,
        },
        solana,
      );
      const expected = { holder, challenge };

      await expect(
        verifyAuthorityAwardPresentation(authorityEnvelope, expected),
      ).resolves.toBeDefined();
      await expect(verifyAwardPresentation(authorityEnvelope, expected)).rejects.toThrow(
        /declaration-type binding/,
      );
      await expect(
        verifyAwardPresentation(appended(authorityEnvelope, AWARD_REQUEST.type), expected),
      ).rejects.toThrow(/names a type its @context does not define/);
      await expect(
        verifyAwardPresentation(
          relabelled(authorityEnvelope, BID_AWARD_ENVELOPE, AWARD_REQUEST),
          expected,
        ),
      ).rejects.toThrow(SIGNATURE_REFUSED);
    },
  );

  it('a Solana holder presents a credential as Atum ID issues it, with a secp256k1 proof', async () => {
    const chain = CHAINS.find((c) => c.name === 'solana')!;
    const holder = didForAccount(chain.chainId, chain.depositor);
    const quoteRequest = await quoteRequestFor(chain);
    const { paymentId, request } = await client.awardQuote(
      awardParams(chain, quoteRequest, {
        originator: originatorFor(chain, { holderVCs: [atumIdCredentialFor(holder)] }),
      }),
    );

    await expect(
      verifyAwardPresentation(request.presentation, {
        holder,
        challenge: computeAwardHash(paymentId, QUOTE_ID, chain.settler),
      }),
    ).resolves.toBeDefined();
  });

  it('a payment envelope cannot pass as an award presentation', async () => {
    const chain = CHAINS[0];
    const holder = didForAccount(chain.chainId, chain.depositor);
    const challenge = '0x' + '5a'.repeat(32);
    const paymentEnvelope = await buildEnvelope({
      holderVCs: [credentialFor(holder)],
      signer: signerFromEthersWallet(depositorWallet),
      holder,
      verificationMethod: verificationMethodForAccount(chain.chainId, chain.depositor),
      domain: ENVELOPE_DOMAIN,
      challenge,
    });

    await expect(verifyAwardPresentation(paymentEnvelope, { holder, challenge })).rejects.toThrow();
    await expect(
      verifyAwardPresentation(paymentEnvelope, {
        holder,
        challenge,
        declarationType: PAYMENT_REQUEST_ENVELOPE_TYPE,
      }),
    ).rejects.toThrow();
  });

  it('a holder other than source.account presents only its own credential', async () => {
    const chain = CHAINS[0];
    const psp = new ethers.Wallet(ethers.id('award-quote test psp'));
    const holder = didForAccount(chain.chainId, psp.address);
    const quoteRequest = await quoteRequestFor(chain);
    const { paymentId, request } = await client.awardQuote(
      awardParams(chain, quoteRequest, {
        originator: createAwardOriginator({
          holderVCs: [credentialFor(holder)],
          signer: signerFromEthersWallet(psp),
          holder,
          verificationMethod: verificationMethodForAccount(chain.chainId, psp.address),
          domain: ENVELOPE_DOMAIN,
        }),
      }),
    );

    const presentation = request.presentation as {
      holder: string;
      verifiableCredential: unknown[];
    };
    expect(presentation.holder).toBe(holder);
    expect(presentation.verifiableCredential).toHaveLength(1);
    await expect(
      verifyAwardPresentation(presentation, {
        holder,
        challenge: computeAwardHash(paymentId, QUOTE_ID, chain.settler),
      }),
    ).resolves.toBeDefined();
  });

  it("hashes the quote's settler_address as the quote spells it", async () => {
    const chain = CHAINS[0];
    const settler = ethers.getAddress('0x' + 'ab'.repeat(20));
    expect(settler).not.toBe(settler.toLowerCase());
    const quoteRequest = await quoteRequestFor(chain);
    const quote = settlerQuote(quoteRequest, {
      quoteId: QUOTE_ID,
      sourceAmount: QUOTE_AMOUNT,
      settlerAddress: settler,
    });
    const { paymentId, request } = await client.awardQuote(
      awardParams(chain, quoteRequest, { quote, originator: originatorFor(chain) }),
    );

    expect(challengeOf(request)).toBe(computeAwardHash(paymentId, QUOTE_ID, settler));
    expect(challengeOf(request)).not.toBe(
      computeAwardHash(paymentId, QUOTE_ID, settler.toLowerCase()),
    );
  });

  it.each<[string, unknown]>([
    ['an object without its signing key', {}],
    [
      'an object with check and signAwardPresentation',
      { check: async () => undefined, signAwardPresentation: async () => ({}) },
    ],
    ['an object without check', { [SIGN_AWARD_PRESENTATION]: async () => ({}) }],
    ['null', null],
  ])('refuses %s as the originator before the depositor signs', async (_label, originator) => {
    const chain = CHAINS[0];
    const quoteRequest = await quoteRequestFor(chain);
    const sign = jest.fn();
    await expect(
      client.awardQuote(
        awardParams(chain, quoteRequest, {
          depositorSigner: { sign },
          originator: originator as AwardOriginator,
        }),
      ),
    ).rejects.toThrow('originator must be made with createAwardOriginator');
    expect(sign).not.toHaveBeenCalled();
    expect(gateway.received('POST', '/v1/payments/awards')).toHaveLength(0);
  });

  it('refuses a presentation bound to another challenge, and sends nothing', async () => {
    const chain = CHAINS[0];
    const quoteRequest = await quoteRequestFor(chain);
    const real = originatorFor(chain);
    const originator: AwardOriginator = {
      check: real.check,
      [SIGN_AWARD_PRESENTATION]: () => real[SIGN_AWARD_PRESENTATION]('0x' + '00'.repeat(32)),
    };

    await expect(
      client.awardQuote(awardParams(chain, quoteRequest, { originator })),
    ).rejects.toThrow("the originator's presentation is not bound to this award");
    expect(gateway.received('POST', '/v1/payments/awards')).toHaveLength(0);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a challenge', { challenge: '0x01' }, 'challenge is not an input'],
    ['a created time', { created: '2026-04-01T00:00:00.000Z' }, 'created is not an input'],
    [
      'partner credential contexts',
      { extraCredentialContexts: { 'https://partner.example/credentials/v1': { '@context': {} } } },
      'extraCredentialContexts is not an input',
    ],
    [
      'a holder that is not a did:pkh',
      { holder: 'did:web:example.com' },
      'holder must be a did:pkh',
    ],
  ])('createAwardOriginator refuses %s', (_label, overrides, message) => {
    const create = () => originatorFor(CHAINS[0], overrides as Partial<AwardOriginatorOptions>);
    expect(create).toThrow(/^createAwardOriginator: /);
    expect(create).toThrow(message);
  });

  it('presents the credentials as they were when the originator was made', async () => {
    const chain = CHAINS[0];
    const holder = didForAccount(chain.chainId, chain.depositor);
    const credential = credentialFor(holder);
    const holderVCs = [credential];
    const originator = originatorFor(chain, { holderVCs });
    holderVCs.push({});
    (credential.credentialSubject as { role: string }).role = 'settler';

    const presentation = await originator[SIGN_AWARD_PRESENTATION]('0x' + '01'.repeat(32));

    expect(presentation.verifiableCredential).toEqual([credentialFor(holder)]);
  });

  it.each([
    ['a challenge in upper case', '0x' + 'AB'.repeat(32)],
    ['a challenge that is not a hash', 'anything\nat all'],
  ])('the originator refuses to sign %s', async (_label, challenge) => {
    await expect(originatorFor(CHAINS[0])[SIGN_AWARD_PRESENTATION](challenge)).rejects.toThrow(
      'challenge must be an award hash',
    );
  });

  it('refuses a credential naming a context this package does not bundle before the depositor signs', async () => {
    const chain = CHAINS[0];
    const quoteRequest = await quoteRequestFor(chain);
    const sign = jest.fn();
    const credential = {
      ...credentialFor(didForAccount(chain.chainId, chain.depositor)),
      '@context': ['https://www.w3.org/2018/credentials/v1', 'https://issuer.example/kyc/v1'],
    };
    const originator = originatorFor(chain, { holderVCs: [credential] });

    await expect(
      client.awardQuote(
        awardParams(chain, quoteRequest, { depositorSigner: { sign }, originator }),
      ),
    ).rejects.toThrow("the originator's credentials cannot be presented");
    expect(sign).not.toHaveBeenCalled();
    expect(gateway.received('POST', '/v1/payments/awards')).toHaveLength(0);
  });

  it('checks the credentials once per originator', () => {
    const originator = originatorFor(CHAINS[0]);
    expect(originator.check()).toBe(originator.check());
  });

  it("checks the credentials without the originator's signer", async () => {
    const chain = CHAINS[0];
    const quoteRequest = await quoteRequestFor(chain);
    const real = signerFromEthersWallet(depositorWallet);
    const signDigest = jest.fn((digest: Uint8Array) => real.signDigest(digest));
    const originator = originatorFor(chain, { signer: { signDigest } });

    await client.awardQuote(awardParams(chain, quoteRequest, { originator }));
    await client.awardQuote(awardParams(chain, quoteRequest, { originator, requestId: 'again' }));

    expect(signDigest).toHaveBeenCalledTimes(2);
  });
});

describe('awardQuote on a text escrow', () => {
  const chain = CHAINS.find((c) => c.name === 'solana')!;
  const escrow = chain.defaults.escrow_contract as string;
  const textDefaults: Responder = (req) => ({
    body: {
      chain_id: req.query.chain_id,
      ...chain.defaults,
      // The chain's domain is v4; only the escrows entry says this escrow is v5 and signs text.
      svm_signature_domain_version: 4,
      escrows: [
        { escrow_contract: escrow, svm_signature_domain_version: 5, svm_message: 'escrow-text-v1' },
      ],
      deposit_request_hash_versions: [1, 2],
    },
  });
  beforeEach(() => startGateway({ 'GET /v1/defaults': textDefaults }));

  it("signs the deposit and the reserve as text under the escrow's own domain version", async () => {
    const quoteRequest = await quoteRequestFor(chain);
    const { paymentId, request } = await client.awardQuote(awardParams(chain, quoteRequest));

    const deposit = (svmMessageScheme: string) =>
      verifyPaymentRequestJSON(
        JSON.stringify({ ...quoteRequest, sender_auth: request.sender_auth }),
        {
          quoteSourceAmount: QUOTE_AMOUNT,
          escrowContract: quoteRequest.escrow_contract_address,
          reserver: quoteRequest.quote_selector!,
          releaser: quoteRequest.fulfillment_verifier.account,
          depositRequestHashV2Mode: 'enforce',
          svmSignatureClusterId: 'devnet',
          svmSignatureDomainVersion: 5,
          svmMessageScheme,
        },
      );
    expect(deposit('escrow-text-v1').results[0].permit.amount).toBe(QUOTE_AMOUNT);
    expect(() => deposit('')).toThrow();

    const reserve = (svmMessageScheme: string) =>
      verifyReserveAuth(request.reserve_auth!, {
        ...reserveExpectations(chain, quoteRequest, paymentId),
        reserver: chain.depositor,
        svmMessageScheme,
      });
    expect((await reserve('escrow-text-v1')).reason).toBe('verified');
    expect((await reserve('')).reason).not.toBe('verified');
  });

  // A custom signer written before svmMessageScheme existed signs the raw hash, which the text
  // escrow refuses on chain after the award. awardQuote refuses it before sending.
  const rawOnly = (base: SenderSigner): SenderSigner => ({
    ...base,
    sign: (m) => base.sign({ ...m, svmMessageScheme: '' }),
  });

  // The escrow checks the deposit against the payer's delegate key, which need not be the payer's
  // own: the deposit check must use the key the signer disclosed.
  it('accepts a deposit signed by a delegate key other than the depositor', async () => {
    const quoteRequest = await quoteRequestFor(chain);
    const { request } = await client.awardQuote(
      awardParams(chain, quoteRequest, {
        depositorSigner: signer(chain, chain.selectorKey),
        selectorSigner: signer(chain, chain.depositorKey),
      }),
    );
    expect(request.sender_auth!.signed_messages[0].payload).toEqual({
      delegate_signer: chain.selector,
    });
  });

  it('refuses a depositor signer that signs the raw hash for a text escrow', async () => {
    const quoteRequest = await quoteRequestFor(chain);
    const depositorSigner = rawOnly(signer(chain, chain.depositorKey));
    await expect(
      client.awardQuote(awardParams(chain, quoteRequest, { depositorSigner })),
    ).rejects.toThrow(/depositorSigner did not sign the deposit .*escrow-text-v1/);
  });

  // A Ledger signs the escrow text only inside a v0 off-chain message envelope.
  const formSigner = (label: EscrowLabel, form: EscrowMessageForm): SenderSigner => ({
    sign: async (m) => {
      const hash = Buffer.from(m.message.replace(/^0x/, ''), 'hex');
      const message = escrowMessage(form, label, hash, solanaDepositor.publicKey);
      const signature = nacl.sign.detached(message, solanaDepositor.secretKey);
      return {
        signature: '0x' + Buffer.from(signature).toString('hex'),
        delegateSigner: bs58.encode(solanaDepositor.publicKey),
      };
    },
  });

  it('refuses a deposit and a reserve both signed as v0 off-chain messages', async () => {
    const quoteRequest = await quoteRequestFor(chain);
    await expect(
      client.awardQuote(
        awardParams(chain, quoteRequest, {
          depositorSigner: formSigner(ESCROW_LABEL_DEPOSIT, 'v0'),
          selectorSigner: formSigner(ESCROW_LABEL_RESERVE, 'v0'),
        }),
      ),
    ).rejects.toThrow(/both signed as v0 off-chain messages/);
    expect(gateway.received('POST', '/v1/payments/awards')).toHaveLength(0);
  });

  it.each([
    ['v0', 'v1'],
    ['v0', 'bare'],
    ['v1', 'v0'],
    ['bare', 'v0'],
  ] as Array<[EscrowMessageForm, EscrowMessageForm]>)(
    'sends a %s deposit with a %s reserve, which fit one transaction',
    async (depositForm, reserveForm) => {
      const quoteRequest = await quoteRequestFor(chain);
      await client.awardQuote(
        awardParams(chain, quoteRequest, {
          depositorSigner: formSigner(ESCROW_LABEL_DEPOSIT, depositForm),
          selectorSigner: formSigner(ESCROW_LABEL_RESERVE, reserveForm),
        }),
      );
      expect(gateway.received('POST', '/v1/payments/awards')).toHaveLength(1);
    },
  );

  it('refuses a selector signer that signs the raw hash for a text escrow', async () => {
    const quoteRequest = await quoteRequestFor(chain);
    const selectorSigner = rawOnly(signer(chain, chain.depositorKey));
    await expect(
      client.awardQuote(awardParams(chain, quoteRequest, { selectorSigner })),
    ).rejects.toThrow(/selectorSigner did not sign the reserve .*escrow-text-v1/);
  });
});
