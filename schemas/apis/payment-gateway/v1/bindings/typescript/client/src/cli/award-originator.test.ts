// The CLI's award originator: the raw key forms each chain's deposit signer accepts also sign the
// presentation, as the account the deposit is signed by.
import bs58 from 'bs58';
import { ethers } from 'ethers';
import nacl from 'tweetnacl';
import { computeRequestHash, didForAccount, verifyDeclaration } from '../signing';
import { SIGN_AWARD_PRESENTATION } from '../award-originator-key';
import { tronBase58 } from '../test-support/quotes';
import {
  credentialFor,
  credentialUnderUnbundledContext,
  ENVELOPE_DOMAIN,
  verifyAwardPresentation,
  verifyRequestPresentation,
} from '../test-support/credentials';
import type { CreateQuoteRequest, PaymentRequest } from '../index';
import {
  assertCliCanSignIdentity,
  assertCliIdentityPresentable,
  cliAwardOriginator,
  presentOnRequest,
  readCliIdentity,
} from './award-originator';

const CHALLENGE = '0x' + '5a'.repeat(32);
const wallet = new ethers.Wallet(ethers.id('award-originator test key'));
const seedHex = ethers.id('award-originator test solana key').slice(2);
const solana = nacl.sign.keyPair.fromSeed(Buffer.from(seedHex, 'hex'));

describe('cliAwardOriginator', () => {
  it.each<[string, string, string, string, boolean]>([
    ['an EVM key', 'eip155:42161', wallet.address, wallet.privateKey, false],
    ['an EVM key without 0x', 'eip155:42161', wallet.address, wallet.privateKey.slice(2), false],
    ['a Tron key', 'tron:shasta', tronBase58(wallet.address), wallet.privateKey.slice(2), false],
    ['a Solana hex seed', 'solana:devnet', bs58.encode(solana.publicKey), seedHex, true],
    [
      'a Solana hex seed with 0x',
      'solana:devnet',
      bs58.encode(solana.publicKey),
      `0x${seedHex}`,
      true,
    ],
    [
      'a Solana base58 secret key',
      'solana:devnet',
      bs58.encode(solana.publicKey),
      bs58.encode(solana.secretKey),
      true,
    ],
  ])('signs with %s as the account it names', async (_label, chainId, account, key, ed25519) => {
    const holder = didForAccount(chainId, account);
    const originator = cliAwardOriginator(chainId, chainId.split(':')[0], account, key, {
      credentials: [credentialFor(holder, ed25519)],
      domain: ENVELOPE_DOMAIN,
    });

    const presentation = await originator[SIGN_AWARD_PRESENTATION](CHALLENGE);

    await expect(
      verifyAwardPresentation(presentation, { holder, challenge: CHALLENGE }),
    ).resolves.toBeDefined();
  });
});

describe('assertCliCanSignIdentity', () => {
  it.each(['eip155', 'tron', 'solana'])('accepts a raw %s key', (namespace) => {
    expect(() => assertCliCanSignIdentity(namespace, 'raw')).not.toThrow();
  });

  it('refuses a Turnkey signer', () => {
    expect(() => assertCliCanSignIdentity('eip155', 'turnkey')).toThrow('needs --provider raw');
  });

  it('refuses a Stellar source', () => {
    expect(() => assertCliCanSignIdentity('stellar', 'raw')).toThrow(
      '--credential is not available for a stellar source in this CLI',
    );
  });

  it('points a request command at the SDK calls that sign a request', () => {
    expect(() => assertCliCanSignIdentity('eip155', 'turnkey', 'request')).toThrow(
      'signDeclaration and buildEnvelopeForAccount',
    );
    expect(() => assertCliCanSignIdentity('stellar', 'raw', 'request')).toThrow(
      'signDeclaration and buildEnvelopeForAccount',
    );
  });
});

describe('assertCliIdentityPresentable', () => {
  const account = wallet.address;
  const holder = didForAccount('eip155:42161', account);

  it.each<[string, string, string, boolean]>([
    ['an EVM', 'eip155:42161', account, false],
    ['a Solana', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', bs58.encode(solana.publicKey), true],
  ])(
    'accepts credentials %s holder can present, signing nothing',
    async (_l, chainId, acct, ed) => {
      await expect(
        assertCliIdentityPresentable(
          {
            credentials: [credentialFor(didForAccount(chainId, acct), ed)],
            domain: ENVELOPE_DOMAIN,
          },
          chainId,
          acct,
        ),
      ).resolves.toBeUndefined();
    },
  );

  it('refuses a Tron sender spelled in hex, and accepts its base58 address', async () => {
    const tronAccount = tronBase58(wallet.address);
    const identity = {
      credentials: [credentialFor(didForAccount('tron:shasta', tronAccount))],
      domain: ENVELOPE_DOMAIN,
    };

    await expect(
      assertCliIdentityPresentable(identity, 'tron:shasta', '41' + wallet.address.slice(2)),
    ).rejects.toThrow('needs the Tron sender as its base58 address (T...)');
    await expect(
      assertCliIdentityPresentable(identity, 'tron:shasta', wallet.address),
    ).rejects.toThrow('needs the Tron sender as its base58 address (T...)');
    await expect(
      assertCliIdentityPresentable(identity, 'tron:shasta', tronAccount),
    ).resolves.toBeUndefined();
  });

  it('refuses a credential under a context this package does not bundle', async () => {
    const partner = credentialUnderUnbundledContext(holder);

    await expect(
      assertCliIdentityPresentable(
        { credentials: [partner], domain: ENVELOPE_DOMAIN },
        'eip155:42161',
        account,
      ),
    ).rejects.toThrow('--credential: the credentials cannot be presented');
  });

  it('refuses a credential about another subject, alone or among its own, naming only its index', async () => {
    const stranger = didForAccount(
      'eip155:42161',
      new ethers.Wallet(ethers.id('a stranger')).address,
    );
    const present = (credentials: unknown[]) =>
      assertCliIdentityPresentable(
        { credentials, domain: ENVELOPE_DOMAIN },
        'eip155:42161',
        account,
      );

    await expect(present([credentialFor(stranger)])).rejects.toThrow(
      '--credential: credential 0 is not about',
    );
    await expect(present([credentialFor(holder), credentialFor(stranger)])).rejects.toThrow(
      '--credential: credential 1 is not about',
    );
    // On another chain the same address is another holder, as the verifier reads it.
    await expect(present([credentialFor(didForAccount('eip155:8453', account))])).rejects.toThrow(
      'credential 0 is not about',
    );
    // The refusal names the index, never what the credential says.
    await expect(present([credentialFor(stranger)])).rejects.not.toThrow(stranger);
  });

  it.each<[string, (c: Record<string, unknown>) => Record<string, unknown>]>([
    ['no credentialSubject', ({ credentialSubject: _s, ...rest }) => rest],
    ['a subject without an id', (c) => ({ ...c, credentialSubject: { role: 'psp' } })],
    ['a subject named by @id only', (c) => ({ ...c, credentialSubject: { '@id': holder } })],
    [
      'an array of subjects, each the holder',
      (c) => ({ ...c, credentialSubject: [{ id: holder }, { id: holder }] }),
    ],
  ])('refuses a credential with %s', async (_l, reshape) => {
    await expect(
      assertCliIdentityPresentable(
        { credentials: [reshape(credentialFor(holder))], domain: ENVELOPE_DOMAIN },
        'eip155:42161',
        account,
      ),
    ).rejects.toThrow(`--credential: credential 0 is not about ${holder}`);
  });

  it('accepts an EVM holder in another letter case, and refuses a base58 one', async () => {
    await expect(
      assertCliIdentityPresentable(
        { credentials: [credentialFor(holder.toLowerCase())], domain: ENVELOPE_DOMAIN },
        'eip155:42161',
        account,
      ),
    ).resolves.toBeUndefined();

    const solanaAccount = bs58.encode(solana.publicKey);
    const chainId = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
    // The same account with one letter of its base58 address in the other case: another key.
    const swapped = didForAccount(
      chainId,
      solanaAccount.replace(/[a-z]/, (c) => c.toUpperCase()),
    );
    expect(swapped).not.toBe(didForAccount(chainId, solanaAccount));
    await expect(
      assertCliIdentityPresentable(
        { credentials: [credentialFor(swapped, true)], domain: ENVELOPE_DOMAIN },
        chainId,
        solanaAccount,
      ),
    ).rejects.toThrow('credential 0 is not about');
  });
});

// send-payment and request-quote: the request is signed as a document by its source account, and
// presents that account's credentials bound to it, as the gateway checks them.
describe('presentOnRequest', () => {
  const SOLANA = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';

  function requestFrom(account: string, sourceAsset: string, kind: 'payment' | 'quote') {
    const base = {
      version: '1.0',
      request_id: `req-cli-identity-${kind}`,
      source: { account, asset_identifier: sourceAsset },
      destination: [
        {
          account: '0x0000000000000000000000000000000000000002',
          asset_identifier: 'eip155:1/erc20:0xbbb',
        },
      ],
      fulfillment_amount: '1000000',
      quote_deadline: '2030-01-01T00:00:00Z',
      fulfillment_deadline: '2030-01-02T00:00:00Z',
      escrow_contract_address: '0x0000000000000000000000000000000000000003',
      fulfillment_verifier: {
        account: '0x0000000000000000000000000000000000000004',
        endpoint: 'https://veri-fill.example.com',
      },
    };
    return kind === 'payment'
      ? ({
          ...base,
          sender_auth: {
            message_scheme: 'EIP712',
            signed_messages: [
              { message: '0xdeadbeef', message_prehash: '{}', signature: '0xfeed' },
            ],
          },
        } as unknown as PaymentRequest)
      : ({ ...base, quote_selector: account } as unknown as CreateQuoteRequest);
  }

  it.each<[string, string, string, string, 'payment' | 'quote', boolean]>([
    ['an EVM payment request', 'eip155:42161', wallet.address, wallet.privateKey, 'payment', false],
    [
      'an EVM quote request',
      'eip155:42161',
      wallet.address,
      wallet.privateKey.slice(2),
      'quote',
      false,
    ],
    [
      'a Tron payment request',
      'tron:shasta',
      tronBase58(wallet.address),
      wallet.privateKey.slice(2),
      'payment',
      false,
    ],
    ['a Solana quote request', SOLANA, bs58.encode(solana.publicKey), seedHex, 'quote', true],
  ])(
    'signs %s as its source account and presents its credentials bound to it',
    async (_label, chainId, account, key, kind, ed25519) => {
      const holder = didForAccount(chainId, account);
      const asset = {
        eip155: `${chainId}/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831`,
        tron: `${chainId}/trc20:TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs`,
        solana: `${chainId}/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`,
      }[chainId.split(':')[0]]!;

      const presented = await presentOnRequest(requestFrom(account, asset, kind), key, {
        credentials: [credentialFor(holder, ed25519)],
        domain: ENVELOPE_DOMAIN,
      });

      // The document's signer is the source account, as the gateway reads it.
      const { signer } = await verifyDeclaration(presented);
      if (signer.kind === 'recovered-secp256k1') {
        expect(signer.address.toLowerCase()).toBe(wallet.address.toLowerCase());
        expect(signer.did.toLowerCase()).toBe(holder.toLowerCase());
      } else {
        expect(bs58.encode(signer.publicKey)).toBe(account);
        expect(signer.did).toBe(holder);
      }
      // The presentation is that account's, for this request and this environment.
      await expect(
        verifyRequestPresentation(presented.presentation, {
          holder,
          challenge: await computeRequestHash(presented),
        }),
      ).resolves.toBeDefined();
    },
  );

  it('replaces the proof and presentation a request already carries', async () => {
    const holder = didForAccount('eip155:42161', wallet.address);
    const identity = { credentials: [credentialFor(holder)], domain: ENVELOPE_DOMAIN };
    const asset = 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
    const first = await presentOnRequest(
      requestFrom(wallet.address, asset, 'quote'),
      wallet.privateKey,
      identity,
    );
    const changed = { ...first, fulfillment_amount: '2000000' };

    const again = await presentOnRequest(changed, wallet.privateKey, identity);

    await expect(verifyDeclaration(again)).resolves.toBeDefined();
    await expect(
      verifyRequestPresentation(again.presentation, {
        holder,
        challenge: await computeRequestHash(again),
      }),
    ).resolves.toBeDefined();
    expect(again.presentation.proof).not.toEqual(first.presentation.proof);
  });

  it('judges whose credentials a presentation may carry as the verifier does', async () => {
    const holder = didForAccount('eip155:42161', wallet.address);
    const asset = 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
    const stranger = didForAccount(
      'eip155:42161',
      new ethers.Wallet(ethers.id('a stranger')).address,
    );
    const verdicts = async (subject: unknown) => {
      const identity = {
        credentials: [{ ...credentialFor(holder), credentialSubject: subject }],
        domain: ENVELOPE_DOMAIN,
      };
      const cli = await assertCliIdentityPresentable(identity, 'eip155:42161', wallet.address).then(
        () => 'accepted',
        () => 'refused',
      );
      const presented = await presentOnRequest(
        requestFrom(wallet.address, asset, 'quote'),
        wallet.privateKey,
        identity,
      );
      const verifier = await verifyRequestPresentation(presented.presentation, {
        holder,
        challenge: await computeRequestHash(presented),
      }).then(
        () => 'accepted',
        () => 'refused',
      );
      return { cli, verifier };
    };

    const both = (verdict: string) => ({ cli: verdict, verifier: verdict });
    expect(await verdicts({ id: holder.toLowerCase(), role: 'psp' })).toEqual(both('accepted'));
    expect(await verdicts({ id: stranger, role: 'psp' })).toEqual(both('refused'));
    expect(await verdicts({ role: 'psp' })).toEqual(both('refused'));
    expect(await verdicts([{ id: holder, role: 'psp' }])).toEqual(both('refused'));
  });

  it('refuses a Stellar source before signing anything', async () => {
    const request = requestFrom(
      'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H',
      'stellar:testnet/sep41:CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      'payment',
    );

    await expect(
      presentOnRequest(request, seedHex, { credentials: [{}], domain: ENVELOPE_DOMAIN }),
    ).rejects.toThrow('--credential is not available for a stellar source in this CLI');
  });
});

describe('readCliIdentity', () => {
  const read = (content: string) => readCliIdentity('c.json', ENVELOPE_DOMAIN, () => content);

  it('is absent without the flags', () => {
    expect(readCliIdentity(undefined, undefined, () => '')).toBeUndefined();
  });

  it('reads one credential, or an array of them', () => {
    expect(read('{"id":"a"}')).toEqual({ credentials: [{ id: 'a' }], domain: ENVELOPE_DOMAIN });
    expect(read('[{"id":"a"},{"id":"b"}]')?.credentials).toHaveLength(2);
  });

  it('refuses more credentials than a presentation carries', () => {
    expect(read(JSON.stringify(Array.from({ length: 16 }, () => ({}))))?.credentials).toHaveLength(
      16,
    );
    expect(() => read(JSON.stringify(Array.from({ length: 17 }, () => ({}))))).toThrow(
      'c.json holds 17 credentials; a presentation carries at most 16',
    );
  });

  it.each(['5', '"x"', '[1]', '[[]]', 'null'])('refuses %s', (content) => {
    expect(() => read(content)).toThrow('c.json must hold a credential, or an array of them');
  });
});
