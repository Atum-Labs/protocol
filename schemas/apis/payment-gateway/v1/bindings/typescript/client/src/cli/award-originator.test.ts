// The CLI's award originator: the raw key forms each chain's deposit signer accepts also sign the
// presentation, as the account the deposit is signed by.
import bs58 from 'bs58';
import { ethers } from 'ethers';
import nacl from 'tweetnacl';
import { didForAccount } from '../signing';
import { SIGN_AWARD_PRESENTATION } from '../award-originator-key';
import { tronBase58 } from '../test-support/quotes';
import {
  credentialFor,
  ENVELOPE_DOMAIN,
  verifyAwardPresentation,
} from '../test-support/credentials';
import { assertCliCanSignIdentity, cliAwardOriginator, readCliIdentity } from './award-originator';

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

  it.each(['5', '"x"', '[1]', '[[]]', 'null'])('refuses %s', (content) => {
    expect(() => read(content)).toThrow('c.json must hold a credential, or an array of them');
  });
});
