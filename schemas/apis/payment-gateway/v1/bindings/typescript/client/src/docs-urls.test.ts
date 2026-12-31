import { ATUM_CHANGELOG_FEEDS, ATUM_DOCS_CHANGELOG_URL, ATUM_DOCS_ORIGIN } from './docs-urls';

describe('docs-urls', () => {
  it('points at the docs changelog and its RSS feeds', () => {
    expect(ATUM_DOCS_ORIGIN).toBe('https://docs.atum.xyz');
    expect(ATUM_DOCS_CHANGELOG_URL).toBe('https://docs.atum.xyz/changelog');
    expect(ATUM_CHANGELOG_FEEDS).toEqual({
      all: 'https://docs.atum.xyz/changelog/rss.xml',
      breaking: 'https://docs.atum.xyz/changelog/breaking/rss.xml',
      updates: 'https://docs.atum.xyz/changelog/updates/rss.xml',
    });
  });
});
