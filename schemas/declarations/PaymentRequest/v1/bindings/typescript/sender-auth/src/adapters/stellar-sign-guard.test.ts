import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import nacl from 'tweetnacl';
import { Address } from '@atum-labs/stellar-escrow-encoding';
import { STELLAR_SIGN_CONTEXT_MISSING, stellarAdapter } from './stellar.js';
import { localKeySigner } from '../signer.js';
import { buildReserveMessage } from '../reserve-message.js';
import type { SignedMessageInput } from '../types.js';

// CORE-4280: the Stellar signer refuses, at the signing boundary, any 32 bytes that are not the escrow
// digest of their own message_prehash under the input's network and escrow. These call the adapter
// and localKeySigner directly, with no entry point in front, as an integrator wiring their own signing
// would. Mirrors stellar_sign_guard_test.go.

const fill = (byte: number) => new Uint8Array(32).fill(byte);
const account = (byte: number) => Address.account(fill(byte)).toString();
const contract = (byte: number) => Address.contract(fill(byte)).toString();

const SEED = Buffer.from(fill(0x77)).toString('hex');
const ESCROW = contract(0xc0);
const DEFAULTS = {
  escrowContract: ESCROW,
  quoteSelector: account(0x55),
  fulfillmentVerifierAccount: account(0x66),
  fulfillmentVerifierEndpoint: 'https://verifier.example',
  fulfillmentProxy: contract(0xf1),
};
const DELEGATE = Address.account(nacl.sign.keyPair.fromSeed(fill(0x77)).publicKey).toString();

async function deposit(): Promise<SignedMessageInput> {
  const built = await stellarAdapter.buildAuthMessage({
    sourceAsset: `stellar:testnet/sep41:${contract(0xe1)}`,
    depositor: DELEGATE,
    maxSourceAmount: '1000000',
    requestId: 'req_sign_guard',
    destinationAsset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    destinationAccount: '0xC0FFEE254729296a45a3885639AC7E10F9d54979',
    sourceDefaults: DEFAULTS,
    nonce: 5n,
    issuedAt: 1700000000n,
    delegateEpoch: 1n,
    deadline: 1700000128n,
  });
  return {
    message: built.messageHash,
    message_prehash: built.messagePrehash,
    signature: '',
    network: 'stellar:testnet',
    escrowContract: ESCROW,
  };
}

function reserve(): SignedMessageInput {
  const built = buildReserveMessage({
    network: 'stellar:testnet',
    escrowContract: ESCROW,
    depositId: '0x' + 'd2'.repeat(32),
    quoteHash: '0x' + '9a'.repeat(32),
    settler: account(0x5e),
    sourceAmount: '1250000',
  });
  return { ...built, signature: '', network: 'stellar:testnet', escrowContract: ESCROW };
}

// The shape of a Stellar transaction hash on testnet: sha256 over the network id, the ENVELOPE_TYPE_TX
// discriminant and the transaction body. The body bytes are arbitrary: it is a 32-byte hash a
// requester could set as message, not an escrow digest.
function txHash(): string {
  const networkId = createHash('sha256').update('Test SDF Network ; September 2015').digest();
  const body = Buffer.from('set_options: add signer GATTACKER... weight 255');
  return (
    '0x' +
    createHash('sha256')
      .update(Buffer.concat([networkId, Buffer.from([0, 0, 0, 2]), body]))
      .digest('hex')
  );
}

function withMember(input: SignedMessageInput, member: string, value: string): SignedMessageInput {
  const root = JSON.parse(input.message_prehash as string);
  expect(Object.hasOwn(root, member)).toBe(true);
  expect(root[member]).not.toBe(value);
  return { ...input, message_prehash: JSON.stringify({ ...root, [member]: value }) };
}

const NOT_A_DEPOSIT = /refusing to sign bytes that are not the deposit/;
const NOT_A_RESERVE = /refusing to sign bytes that are not the reserve/;

describe('the Stellar signer refuses bytes that are not the escrow digest of their prehash', () => {
  it('signs the deposit digest, through the adapter and through localKeySigner', async () => {
    const input = await deposit();
    const signature = await stellarAdapter.sign(input, SEED);
    expect(
      nacl.sign.detached.verify(
        Buffer.from(input.message.slice(2), 'hex'),
        Buffer.from(signature.slice(2), 'hex'),
        nacl.sign.keyPair.fromSeed(fill(0x77)).publicKey,
      ),
    ).toBe(true);
    // localKeySigner fills the network it is bound to, so the caller supplies only the escrow.
    const { network: _omit, ...withoutNetwork } = input;
    const out = await localKeySigner('stellar:testnet', SEED).sign(withoutNetwork);
    expect(out.signature).toBe(signature);
    expect(out.delegateSigner).toBe(DELEGATE);
  });

  const refusals: [string, (i: SignedMessageInput) => SignedMessageInput, RegExp | string][] = [
    ['a transaction hash as message', (i) => ({ ...i, message: txHash() }), NOT_A_DEPOSIT],
    ['any other 32 bytes', (i) => ({ ...i, message: '0x' + 'ab'.repeat(32) }), NOT_A_DEPOSIT],
    [
      'the digest under another network passphrase',
      (i) => ({ ...i, network: 'stellar:pubnet' }),
      NOT_A_DEPOSIT,
    ],
    [
      'the digest for another escrow',
      (i) => ({ ...i, escrowContract: contract(0xc1) }),
      NOT_A_DEPOSIT,
    ],
    ['a tampered amount', (i) => withMember(i, 'amount', '999999999'), NOT_A_DEPOSIT],
    [
      'a tampered destination',
      (i) =>
        withMember(
          i,
          'destination',
          'eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913@0x000000000000000000000000000000000000dead',
        ),
      NOT_A_DEPOSIT,
    ],
    ['a tampered depositor', (i) => withMember(i, 'depositor', account(0x42)), NOT_A_DEPOSIT],
    ['no network', (i) => ({ ...i, network: undefined }), STELLAR_SIGN_CONTEXT_MISSING],
    ['no escrow', (i) => ({ ...i, escrowContract: undefined }), STELLAR_SIGN_CONTEXT_MISSING],
    ['no prehash', (i) => ({ ...i, message_prehash: undefined }), /message_prehash/],
    [
      'a message that is not 32 bytes',
      (i) => ({ ...i, message: '0x1234' }),
      /32-byte deposit digest/,
    ],
  ];
  for (const [name, mutate, error] of refusals) {
    it(`refuses ${name}, signing nothing`, async () => {
      const input = mutate(await deposit());
      await expect(stellarAdapter.sign(input, SEED)).rejects.toThrow(error);
    });
  }

  it('refuses through localKeySigner too, and refuses a message for another network', async () => {
    const signer = localKeySigner('stellar:testnet', SEED);
    const input = await deposit();
    await expect(signer.sign({ ...input, network: undefined, message: txHash() })).rejects.toThrow(
      NOT_A_DEPOSIT,
    );
    await expect(signer.sign({ ...input, escrowContract: undefined })).rejects.toThrow(
      STELLAR_SIGN_CONTEXT_MISSING,
    );
    await expect(signer.sign({ ...input, network: 'stellar:pubnet' })).rejects.toThrow(
      /the signer is for stellar:testnet/,
    );
  });

  // The reserver's key signs the escrow's reserve digest through the same adapter.
  it('signs the reserve digest of a reserve record', async () => {
    await expect(stellarAdapter.sign(reserve(), SEED)).resolves.toMatch(/^0x[0-9a-f]{128}$/);
  });

  const reserveRefusals: [string, (i: SignedMessageInput) => SignedMessageInput, RegExp][] = [
    ['a transaction hash as message', (i) => ({ ...i, message: txHash() }), NOT_A_RESERVE],
    ['a tampered source_amount', (i) => withMember(i, 'source_amount', '999999999'), NOT_A_RESERVE],
    ['a tampered settler', (i) => withMember(i, 'settler', account(0x42)), NOT_A_RESERVE],
    ['another escrow', (i) => ({ ...i, escrowContract: contract(0xc1) }), NOT_A_RESERVE],
    ['another network passphrase', (i) => ({ ...i, network: 'stellar:pubnet' }), NOT_A_RESERVE],
    [
      'an extra member',
      (i) => ({
        ...i,
        message_prehash: JSON.stringify({ ...JSON.parse(i.message_prehash as string), memo: 'x' }),
      }),
      /must carry exactly/,
    ],
  ];
  for (const [name, mutate, error] of reserveRefusals) {
    it(`refuses a reserve record with ${name}, signing nothing`, async () => {
      await expect(stellarAdapter.sign(mutate(reserve()), SEED)).rejects.toThrow(error);
    });
  }
});
