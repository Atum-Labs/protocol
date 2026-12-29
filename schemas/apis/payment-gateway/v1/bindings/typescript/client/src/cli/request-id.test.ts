import { generatedRequestId } from './request-id';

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
});
