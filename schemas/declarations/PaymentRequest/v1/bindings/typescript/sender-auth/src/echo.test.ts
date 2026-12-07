import { describe, it, expect } from 'vitest';
import { echo } from './commitment-rules.js';

const MAX = 512;
const SMALL_FLOOR_MS = 0.0002; // 0.2 us
const MAX_RATIO = 20;
const whole = (text: string) => {
  const codePoints = Array.from(text);
  return codePoints.length <= MAX ? text : codePoints.slice(0, MAX).join('') + '...';
};

// echo cuts to 512 code points exactly as a whole-string split would, lone surrogates included,
// and reads no further than the cut.
describe('echo', () => {
  it('matches a whole-string cut', () => {
    const lone = String.fromCharCode(0xd800);
    for (const text of [
      '',
      'short',
      'a'.repeat(MAX),
      'a'.repeat(MAX + 1),
      'é'.repeat(MAX + 1),
      '😀'.repeat(MAX + 7),
      lone.repeat(MAX + 1),
      'a'.repeat(MAX - 1) + lone + '😀' + 'tail',
    ]) {
      expect(echo(text)).toBe(whole(text));
    }
  });

  it('stays cheap on a huge value', () => {
    const huge = '😀'.repeat(4 << 20);
    const small = '😀'.repeat(2 * MAX);
    // Cost per call relative to a value 4096 times smaller, not against the wall clock: a slow or busy
    // runner slows both sides, a linear echo slows only the huge one. Each side is the best of several
    // batches, so one descheduled slice cannot fail the test. The huge side runs few calls per batch,
    // so a linear echo fails in seconds rather than grinding through the whole measurement.
    const perCall = (text: string, calls: number) => {
      let fastest = Infinity;
      for (let batch = 0; batch < 8; batch++) {
        const started = performance.now();
        for (let i = 0; i < calls; i++) echo(text);
        fastest = Math.min(fastest, (performance.now() - started) / calls);
      }
      return fastest;
    };
    // Run each once before measuring. The first read of `huge` costs about 1 ms even with echo already hot,
    // because V8 flattens the repeat() cons string then; keeping that out of the batches keeps it off the ratio.
    echo(small);
    echo(huge);
    const smallCost = perCall(small, 200);
    const hugeCost = perCall(huge, 3);
    // A constant-time echo ratios near 1 (under 3 on a heavily loaded machine); a linear one is far higher
    // (about 4096 for a character walk, still above 150 for a native indexOf pre-scan). 20 sits between the two.
    // The floor keeps a timer-resolution reading of the small side from shrinking the bound.
    expect(hugeCost).toBeLessThan(Math.max(smallCost, SMALL_FLOOR_MS) * MAX_RATIO);
    expect(echo(huge)).toBe(whole(huge.slice(0, 2 * (MAX + 1))));
  });
});
