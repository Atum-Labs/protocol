import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { Interface, ZeroAddress, ZeroHash, type InterfaceAbi } from 'ethers';
import { ESCROW_ABI } from './generated/abi';
import {
  DIRECT_DEPOSIT_AND_RESERVE_SELECTOR,
  buildDirectDepositAndReserveBatch,
  buildDirectDepositFundingBatch,
  encodeDirectDepositAndReserveCalldata,
  encodeReserveCalldata,
} from './direct-deposit-encoder';
import type { DepositWitness, DirectDepositAndReserveInput } from './direct-deposit-encoder';

// The atomic entry point directDepositAndReserve. Its inputs are those of the contract-bound vectors in
// conformance/direct-deposit-vectors.json, and its calldata is compared with the encoding of the
// compiler-emitted ABI (generated/abi.ts, which generated-abi.test.ts ties to the contract source).

const __dirname = dirname(fileURLToPath(import.meta.url));
const vectorsPath = resolve(__dirname, '../../../../conformance/direct-deposit-vectors.json');

interface Vectors {
  escrow: string;
  owner: string;
  token: string;
  nonce: string;
  amount: string;
  depositWitness: DepositWitness;
  depositId: string;
  fundingBatch: { to: string; data: string }[];
  reserve: {
    quoteHash: string;
    settler: string;
    sourceAmount: string;
    reserveSignature: string;
  };
}

const v = JSON.parse(readFileSync(vectorsPath, 'utf8')) as Vectors;

const atomicInput = (): DirectDepositAndReserveInput => ({
  deposit: {
    token: v.token,
    amount: v.amount,
    nonce: v.nonce,
    depositWitness: { ...v.depositWitness },
  },
  reserveWitness: {
    depositId: v.depositId,
    quoteHash: v.reserve.quoteHash,
    settler: v.reserve.settler,
    sourceAmount: v.reserve.sourceAmount,
  },
  reserveSignature: v.reserve.reserveSignature,
});

const compiler = new Interface(ESCROW_ABI as unknown as InterfaceAbi);
const lower = (s: string) => s.toLowerCase();

describe('directDepositAndReserve calldata', () => {
  it('pins the selector to the compiler-emitted ABI', () => {
    expect(compiler.getFunction('directDepositAndReserve')?.selector).toBe(
      DIRECT_DEPOSIT_AND_RESERVE_SELECTOR,
    );
  });

  it('encodes exactly what the compiler-emitted ABI encodes', () => {
    const input = atomicInput();
    const expected = compiler.encodeFunctionData('directDepositAndReserve', [
      {
        deposit: {
          token: input.deposit.token,
          amount: BigInt(input.deposit.amount),
          nonce: BigInt(input.deposit.nonce),
          depositWitness: input.deposit.depositWitness,
        },
        reserveWitness: {
          ...input.reserveWitness,
          sourceAmount: BigInt(input.reserveWitness.sourceAmount),
        },
        reserveSignature: input.reserveSignature,
      },
    ]);
    const data = encodeDirectDepositAndReserveCalldata(input);
    expect(lower(data)).toBe(lower(expected));
    expect(data.slice(0, 10)).toBe(DIRECT_DEPOSIT_AND_RESERVE_SELECTOR);
  });

  it('carries the same deposit and reservation as the two separate calls', () => {
    const data = encodeDirectDepositAndReserveCalldata(atomicInput());
    const [decoded] = compiler.decodeFunctionData('directDepositAndReserve', data);
    // The reserve() of the two-step flow, from the same account, for the same values.
    const reserve = compiler.decodeFunctionData(
      'reserve',
      encodeReserveCalldata({
        depositor: v.owner,
        token: v.token,
        amount: v.amount,
        depositWitness: { ...v.depositWitness },
        reserveWitness: atomicInput().reserveWitness,
        reserveSignature: v.reserve.reserveSignature,
      }),
    )[0];
    expect(decoded.deposit.token).toBe(reserve.token);
    expect(decoded.deposit.amount).toBe(reserve.amount);
    expect(decoded.deposit.nonce).toBe(BigInt(v.nonce));
    expect(decoded.deposit.depositWitness.toArray()).toEqual(reserve.depositWitness.toArray());
    expect(decoded.reserveWitness.toArray()).toEqual(reserve.reserveWitness.toArray());
    expect(decoded.reserveSignature).toBe(reserve.reserveSignature);
  });

  it('builds approve(0), approve(amount) and the atomic call', () => {
    const batch = buildDirectDepositAndReserveBatch(v.escrow, atomicInput());
    expect(batch).toHaveLength(3);
    // The two approves are byte-identical to the deposit-first funding batch's.
    expect(batch.slice(0, 2).map((c) => ({ to: lower(c.to), data: lower(c.data) }))).toEqual(
      v.fundingBatch.slice(0, 2).map((c) => ({ to: lower(c.to), data: lower(c.data) })),
    );
    expect(lower(batch[2].to)).toBe(lower(v.escrow));
    expect(batch[2].data).toBe(encodeDirectDepositAndReserveCalldata(atomicInput()));
    // And the deposit-first batch is unchanged by the new entry point.
    expect(buildDirectDepositFundingBatch(v.escrow, atomicInput().deposit)).toHaveLength(3);
  });
});

describe('directDepositAndReserve refuses inputs the escrow reverts on', () => {
  const patch = (
    f: (input: DirectDepositAndReserveInput) => void,
  ): DirectDepositAndReserveInput => {
    const input = atomicInput();
    f(input);
    return input;
  };

  it.each([
    ['a zero token', patch((i) => (i.deposit.token = ZeroAddress)), /token is the zero address/],
    ['a zero amount', patch((i) => (i.deposit.amount = '0')), /amount must be greater than zero/],
    [
      'a zero reserver',
      patch((i) => (i.deposit.depositWitness.reserver = ZeroAddress)),
      /reserver is the zero address/,
    ],
    [
      'an empty depositRequestHash',
      patch((i) => (i.deposit.depositWitness.depositRequestHash = ZeroHash)),
      /depositRequestHash is empty/,
    ],
    [
      'an empty quoteHash',
      patch((i) => (i.reserveWitness.quoteHash = ZeroHash)),
      /quoteHash is empty/,
    ],
    [
      'an empty depositId',
      patch((i) => (i.reserveWitness.depositId = ZeroHash)),
      /depositId is empty/,
    ],
    [
      'a zero settler',
      patch((i) => (i.reserveWitness.settler = ZeroAddress)),
      /settler is the zero address/,
    ],
    [
      'a zero charge',
      patch((i) => (i.reserveWitness.sourceAmount = '0')),
      /sourceAmount must be greater than zero/,
    ],
    [
      'a charge above the deposit',
      patch((i) => (i.reserveWitness.sourceAmount = (BigInt(v.amount) + 1n).toString())),
      /exceeds the deposited amount/,
    ],
    ['an empty signature', patch((i) => (i.reserveSignature = '0x')), /reserveSignature is empty/],
  ])('%s', (_name, input, message) => {
    expect(() => encodeDirectDepositAndReserveCalldata(input)).toThrow(message);
    expect(() => buildDirectDepositAndReserveBatch(v.escrow, input)).toThrow(message);
  });

  it('admits a charge equal to the deposit', () => {
    const input = patch((i) => (i.reserveWitness.sourceAmount = v.amount));
    expect(encodeDirectDepositAndReserveCalldata(input).slice(0, 10)).toBe(
      DIRECT_DEPOSIT_AND_RESERVE_SELECTOR,
    );
  });
});
