/**
 * Public documentation URLs for integrators. The Payment Gateway API and product
 * changelog lives on the docs site; these feeds are the supported way to hear about
 * changes without watching this package's semver releases alone.
 */

/** Origin of the Atum documentation site. */
export const ATUM_DOCS_ORIGIN = 'https://docs.atum.xyz' as const;

/**
 * Changelog page (newest entry first). It links every RSS feed and explains which
 * feed to subscribe to.
 */
export const ATUM_DOCS_CHANGELOG_URL = `${ATUM_DOCS_ORIGIN}/changelog` as const;

/**
 * RSS feeds published from the changelog. Subscribe to **one** strategy:
 *
 * - `breaking` — breaking changes, deprecations, and advance notices you may need to act on.
 * - `updates` — other product changes that need no action from you.
 * - `all` — every entry on the changelog page.
 *
 * Do not subscribe to `breaking` and `updates` together (each entry is in exactly one).
 * Do not subscribe to `all` together with either split feed.
 */
export const ATUM_CHANGELOG_FEEDS = {
  all: `${ATUM_DOCS_CHANGELOG_URL}/rss.xml`,
  breaking: `${ATUM_DOCS_CHANGELOG_URL}/breaking/rss.xml`,
  updates: `${ATUM_DOCS_CHANGELOG_URL}/updates/rss.xml`,
} as const;

export type AtumChangelogFeed = keyof typeof ATUM_CHANGELOG_FEEDS;
