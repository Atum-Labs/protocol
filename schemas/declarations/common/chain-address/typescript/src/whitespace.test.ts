import { describe, expect, it } from 'vitest';
import { InvalidAccountError, parse } from './index';

const EVM_ACCOUNT = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

describe('surrounding whitespace', () => {
  it('answers an account holding a long run of whitespace in linear time', () => {
    // A regex trim anchored at the end retries from every position in the run, so this took
    // seconds; the account reaches it from a gateway response, which the caller does not control.
    const account = 'x' + '\t'.repeat(100_000) + 'x';
    const started = performance.now();

    expect(() => parse('eip155:1', account)).toThrow(InvalidAccountError);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it.each([
    ['a byte order mark', '﻿'],
    ['U+0085', '\u0085'],
    ['a no-break space', ' '],
    ['an ideographic space', '　'],
  ])('refuses %s on either side', (_, ch) => {
    for (const account of [ch + EVM_ACCOUNT, EVM_ACCOUNT + ch]) {
      expect(() => parse('eip155:1', account)).toThrow(
        expect.objectContaining({ reason: 'SURROUNDING_WHITESPACE' }),
      );
    }
  });

  it('calls an account of whitespace alone empty', () => {
    expect(() => parse('eip155:1', ' \t﻿\u0085')).toThrow(
      expect.objectContaining({ reason: 'EMPTY' }),
    );
  });

  it('accepts an account with none', () => {
    expect(parse('eip155:1', EVM_ACCOUNT).kind).toBe('');
  });
});
