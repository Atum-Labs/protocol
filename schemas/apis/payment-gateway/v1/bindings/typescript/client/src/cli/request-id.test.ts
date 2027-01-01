import { randomInt } from 'crypto';
import { generatedRequestId } from './request-id';

// The real randomInt, observed: a test can then pin what it returns.
jest.mock('crypto', () => {
  const actual = jest.requireActual<typeof import('crypto')>('crypto');
  return { ...actual, randomInt: jest.fn(actual.randomInt) };
});

describe('generatedRequestId', () => {
  it('is the prefix, the time in ms and seven base-36 characters', () => {
    const before = Date.now();
    const id = generatedRequestId('quote-gw-cli');

    const match = /^quote-gw-cli-(\d+)-([0-9a-z]{7})$/.exec(id);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThanOrEqual(before);
  });

  it('draws a fresh suffix each time', () => {
    const suffixes = new Set(
      Array.from({ length: 50 }, () => generatedRequestId('p').split('-').pop()),
    );

    expect(suffixes.size).toBeGreaterThan(45);
  });

  it('takes the suffix from crypto.randomInt over all 36^7 values, zero-padded', () => {
    const draw = randomInt as unknown as jest.Mock;
    draw.mockClear();
    draw
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(36 ** 7 - 1)
      .mockReturnValueOnce(35);

    expect(generatedRequestId('p').split('-').pop()).toBe('0000000');
    expect(generatedRequestId('p').split('-').pop()).toBe('zzzzzzz');
    expect(generatedRequestId('p').split('-').pop()).toBe('000000z');
    expect(draw.mock.calls).toEqual([[36 ** 7], [36 ** 7], [36 ** 7]]);
  });
});
