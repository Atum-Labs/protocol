import { describe, it, expect } from 'vitest';
import { parseGoTime } from './envelope-decode.js';

// Instants Go's time.Time decodes these dates to, in milliseconds, and whether a later point
// within that millisecond is named; undefined where Go refuses the date.
const cases: [string, number | undefined, boolean?][] = [
  ['2026-04-01T00:00:00Z', 1775001600000, false],
  ['2026-04-01T09:30:00+09:30', 1775001600000, false],
  ['2026-03-31T19:00:00-05:00', 1775001600000, false],
  ['2026-04-01T1:02:03Z', 1775005323000, false],
  ['2026-04-01T00:00:00,25Z', 1775001600250, false],
  ['2026-04-01T00:00:00.0005Z', 1775001600000, true],
  ['2026-04-01T00:00:00.0000000009Z', 1775001600000, false],
  ['0000-01-01T00:00:00Z', -62167219200000, false],
  ['2026-02-29T00:00:00Z', undefined],
  ['2026-04-01T00:00:00+25:00', undefined],
];

describe('parseGoTime', () => {
  for (const [date, ms, withinMs] of cases) {
    it(`${date} reads as Go reads it`, () => {
      expect(parseGoTime(date)).toEqual(ms === undefined ? undefined : { ms, withinMs });
    });
  }
});
