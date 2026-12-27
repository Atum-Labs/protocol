import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  deriveDirectDeposit,
  deriveQuoteDirectDeposit,
  DirectDepositError,
} from './direct-deposit.js';

// The Go-generated vectors (senderauth/direct_deposit_vectors_test.go), so the two derivations are
// pinned to the same bytes. The "known answer" row is the contract's own vector.
const VECTORS_PATH = resolve(
  __dirname,
  '../../../../conformance/direct-deposit-derivation-vectors.json',
);

interface Golden {
  name: string;
  request: string;
  chainId: string;
  escrow: string;
  version: 1 | 2;
  depositId: string;
  token: string;
  amount: string;
  nonce: string;
  depositRequestHash: string;
  destination: string;
  reserver: string;
  releaser: string;
  unreservedHash: string;
}
interface Refused {
  name: string;
  request: string;
  chainId: string;
  escrow: string;
  version: number;
  reason: string;
}
const vectors = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as {
  golden: Golden[];
  refused: Refused[];
};

describe('deriveDirectDeposit matches the Go derivation', () => {
  it('has golden and refused vectors', () => {
    expect(vectors.golden.length).toBeGreaterThan(0);
    expect(vectors.refused.length).toBeGreaterThan(0);
  });

  it.each(vectors.golden.map((v) => [v.name, v] as const))('derives %s', (_name, v) => {
    const got = deriveDirectDeposit(v.request, BigInt(v.chainId), v.escrow, v.version);
    expect(got.depositId).toBe(v.depositId);
    expect(got.input.token).toBe(v.token);
    expect(got.input.amount.toString()).toBe(v.amount);
    expect(got.input.nonce.toString()).toBe(v.nonce);
    expect(got.input.depositWitness).toEqual({
      depositRequestHash: v.depositRequestHash,
      destination: v.destination,
      reserver: v.reserver,
      releaser: v.releaser,
    });
    expect(got.unreservedHash).toBe(v.unreservedHash);
  });

  it.each(vectors.refused.map((v) => [v.name, v] as const))('refuses %s', (_name, v) => {
    let thrown: unknown;
    try {
      deriveDirectDeposit(v.request, BigInt(v.chainId), v.escrow, v.version as 1 | 2);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(DirectDepositError);
    expect((thrown as DirectDepositError).reason).toBe(v.reason);
  });
});

interface QuoteGolden {
  name: string;
  request: string;
  chainId: string;
  escrow: string;
  sourceAmount: string;
  depositId: string;
  amount: string;
  depositRequestHash: string;
  unreservedHash: string;
}
interface QuoteRefused {
  name: string;
  request: string;
  chainId: string;
  escrow: string;
  sourceAmount: string;
  reason: string;
  message: string;
}
const quoteVectors = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../../conformance/direct-deposit-quote-vectors.json'),
    'utf8',
  ),
) as { golden: QuoteGolden[]; refused: QuoteRefused[] };

describe('deriveQuoteDirectDeposit matches the Go derivation', () => {
  const refusalOf = (derive: () => unknown): DirectDepositError => {
    try {
      derive();
    } catch (err) {
      expect(err).toBeInstanceOf(DirectDepositError);
      return err as DirectDepositError;
    }
    throw new Error('derived a deposit, want a refusal');
  };

  it('has golden and refused vectors', () => {
    expect(quoteVectors.golden.length).toBeGreaterThan(0);
    expect(quoteVectors.refused.length).toBeGreaterThan(0);
  });

  it.each(quoteVectors.golden.map((v) => [v.name, v] as const))('derives %s', (_name, v) => {
    const got = deriveQuoteDirectDeposit(v.request, BigInt(v.chainId), v.escrow, v.sourceAmount);
    expect(got.depositId).toBe(v.depositId);
    expect(got.input.amount.toString()).toBe(v.amount);
    expect(got.input.depositWitness.depositRequestHash).toBe(v.depositRequestHash);
    expect(got.unreservedHash).toBe(v.unreservedHash);
  });

  it.each(quoteVectors.refused.map((v) => [v.name, v] as const))('refuses %s', (_name, v) => {
    const refusal = refusalOf(() =>
      deriveQuoteDirectDeposit(v.request, BigInt(v.chainId), v.escrow, v.sourceAmount),
    );
    expect(refusal.reason).toBe(v.reason);
    expect(refusal.message).toBe(v.message);
  });

  // The version and a missing max_source_amount are the two a quote's deposit does not take.
  it.each(
    vectors.refused
      .filter((v) => v.reason !== 'version' && v.reason !== 'max_source_amount')
      .map((v) => [v.name, v] as const),
  )('refuses %s, as deriveDirectDeposit does', (_name, v) => {
    const refusal = refusalOf(() =>
      deriveQuoteDirectDeposit(v.request, BigInt(v.chainId), v.escrow, '1'),
    );
    expect(refusal.reason).toBe(v.reason);
  });

  it.each([undefined, null, 99000])('refuses a source_amount of %s', (sourceAmount) => {
    const { request, chainId, escrow } = quoteVectors.golden[0];
    const refusal = refusalOf(() =>
      deriveQuoteDirectDeposit(request, BigInt(chainId), escrow, sourceAmount as unknown as string),
    );
    expect(refusal.reason).toBe('source_amount');
  });
});
