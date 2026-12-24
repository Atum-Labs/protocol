import { describe, expect, it } from 'vitest';

import { computeDepositHashV2 } from './deposit-encoder';
import { InvalidEscrowDomainError } from './errors';
import { newEscrowDomain } from './escrow-domain';
import { Pubkey } from './pubkey';
import { computeRefundHashV2 } from './refund-encoder';
import { computeReleaseHashV2, computeReleaseHashV3 } from './release-encoder';
import { computeReserveHashV3 } from './reserve-encoder';

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const toHex = (hash: Uint8Array) => Buffer.from(hash).toString('hex');
const filled = (byte: number) => new Uint8Array(32).fill(byte);
const pubkey = (byte: number) => new Pubkey(filled(byte));

const domain = (version: number) =>
  newEscrowDomain(
    'test',
    version,
    new Pubkey(bytes('2d66325a159b21433ca818ab4b70519d166c8c9684ddd218637147896c012238')),
  );
const depositHash = filled(0x11);
const recipient = pubkey(0x22);
const quoteHash = filled(0x33);
const AMOUNT = 90_000n;

/**
 * Every operation at the domain version the v5 escrow stamps. The program (`encoder_anchors.rs`) and
 * the Go encoder pin the same literals, derived with an independent keccak-256: on a mismatch
 * re-derive out of band, never paste the computed value in.
 */
describe('domain version 6 anchors', () => {
  it('reproduces the deposit anchor', () => {
    const params = {
      depositRequestHash: filled(0x44),
      depositor: new Pubkey(
        bytes('069b8857feab8184fb687f634618c035dac439dc1aeb3b5598a0f00000000001'),
      ),
      mint: new Pubkey(bytes('c6fa7af3bedbad3a3d65f36aabc97431b1bbe4c2d2f6e0e47ca60203452f5d61')),
      amount: 1_000_000n,
      reserver: pubkey(0x55),
      releaser: pubkey(0x66),
      nonce: 0x0000_0001_0000_0007n,
      issuedAt: 1_700_000_000n,
      deadline: 1_700_000_128n,
    };
    const destination =
      'eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913@0xc0ffee254729296a45a3885639ac7e10f9d54979';
    expect(toHex(computeDepositHashV2(params, destination, domain(6)))).toBe(
      'fb73a17bfcf4855a86663bf2abdbd983bcca1c1db180a7a67ba24267c927d974',
    );
  });

  it('reproduces the reserve anchor', () => {
    const got = computeReserveHashV3({ depositHash, recipient }, quoteHash, AMOUNT, domain(6));
    expect(toHex(got)).toBe('cb149f5fd42403697dae16cf7882051eab27f33e5f076d4f564fdfd32314b840');
  });

  it('reproduces the release anchor', () => {
    const got = computeReleaseHashV3({ depositHash }, quoteHash, recipient, AMOUNT, domain(6));
    expect(toHex(got)).toBe('26c751d285d2eafdeaa7a94f15e059f9c5b11fcd4b0f4d044836368e28ca1c89');
  });

  it('reproduces the refund anchor', () => {
    const got = computeRefundHashV2({ depositHash }, quoteHash, domain(6));
    expect(toHex(got)).toBe('175666ca2dd6199ea42fb37be585734ed62190af3b707983d009067ce2c31778');
  });
});

describe('the two release layouts', () => {
  const v2 = (version: number) => computeReleaseHashV2({ depositHash }, quoteHash, domain(version));
  const v3 = (version: number, to = recipient, amount = AMOUNT) =>
    computeReleaseHashV3({ depositHash }, quoteHash, to, amount, domain(version));

  it('binds the recipient and the amount from version 6', () => {
    expect(toHex(v3(6, pubkey(0x23)))).not.toBe(toHex(v3(6)));
    expect(toHex(v3(6, recipient, AMOUNT + 1n))).not.toBe(toHex(v3(6)));
  });

  // A signer that picks the wrong layout gets an error instead of a signature the program refuses.
  it.each([3, 4, 5, 6, 7])('hashes version %i with its own layout only', (version) => {
    const [own, other] = version >= 6 ? [v3, v2] : [v2, v3];
    expect(() => own(version)).not.toThrow();
    expect(() => other(version)).toThrow(InvalidEscrowDomainError);
  });
});
