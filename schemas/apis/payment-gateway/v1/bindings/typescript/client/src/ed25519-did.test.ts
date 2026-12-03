import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Address } from '@atum-labs/stellar-escrow-encoding';
import { parseEd25519Did } from './ed25519-did';

const key = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(3)).publicKey;
const SOLANA = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const solanaAccount = bs58.encode(key);
const stellarAccount = Address.account(key).toString();
const solanaDid = `did:pkh:${SOLANA}:${solanaAccount}`;

describe('parseEd25519Did', () => {
  it.each<[string, string, string]>([
    ['a Solana did:pkh', solanaDid, SOLANA],
    ['the blockchainAccountId fragment', `${solanaDid}#blockchainAccountId`, SOLANA],
    ['another fragment', `${solanaDid}#key-1`, SOLANA],
    ['an empty fragment', `${solanaDid}#`, SOLANA],
    [
      'an upper-case DID:PKH:SOLANA',
      `DID:PKH:SOLANA:${SOLANA.split(':')[1]}:${solanaAccount}`,
      SOLANA,
    ],
    ['a Stellar did:pkh', `did:pkh:stellar:pubnet:${stellarAccount}`, 'stellar:pubnet'],
    ['an upper-case STELLAR', `did:pkh:STELLAR:pubnet:${stellarAccount}`, 'stellar:pubnet'],
  ])('reads %s', (_label, value, chain) => {
    expect(parseEd25519Did(value)).toEqual({ chain, key });
  });

  it.each([
    ['a did:key', `did:key:z6Mk${solanaAccount}#key-1`],
    ['a did:web', 'did:web:example.com#key-1'],
    ['an EVM did:pkh', 'did:pkh:eip155:1:0x00000000000000000000000000000000000000aa'],
    ['a space in the fragment', `${solanaDid}#a b`],
    ['angle brackets in the fragment', `${solanaDid}#<x>`],
    ['an empty account', `did:pkh:${SOLANA}:`],
    ['an extra segment', `${solanaDid}:x`],
    ['an account that is not base58', `did:pkh:${SOLANA}:${'0'.repeat(44)}`],
    ['a base58 account that is not 32 bytes', `did:pkh:${SOLANA}:${'z'.repeat(44)}`],
    ['a 33-byte account', `did:pkh:${SOLANA}:${bs58.encode(new Uint8Array(33).fill(7))}`],
    ['a Stellar account that is not a G strkey', `did:pkh:stellar:pubnet:${solanaAccount}`],
    [
      'a Stellar contract id',
      `did:pkh:stellar:pubnet:${Address.contract(Buffer.from(key)).toString()}`,
    ],
    [
      'a Stellar account with a bad checksum',
      `did:pkh:stellar:pubnet:${stellarAccount.slice(0, -1)}${stellarAccount.endsWith('A') ? 'B' : 'A'}`,
    ],
    ['a reference that is not CAIP-2', `did:pkh:solana:a.b:${solanaAccount}`],
    ['a reference longer than CAIP-2 allows', `did:pkh:solana:${'a'.repeat(33)}:${solanaAccount}`],
    ['the Kelvin sign in did:pkh', `did:pKh:${SOLANA}:${solanaAccount}`],
    ['a namespace on the object prototype', `did:pkh:__proto__:x:${solanaAccount}`],
  ])('refuses %s', (_label, value) => {
    expect(parseEd25519Did(value)).toBeUndefined();
  });
});
