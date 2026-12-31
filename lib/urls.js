/**
 * Parse a TCGplayer or Mana Pool sealed product URL.
 * @param {string} urlString
 */
export function parseProductUrl(urlString) {
  if (!urlString || typeof urlString !== 'string') {
    return { site: null };
  }

  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return { site: null };
  }

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname;

  if (host === 'tcgplayer.com' || host.endsWith('.tcgplayer.com')) {
    const m = path.match(/^\/product\/(\d+)(?:\/|$)/i);
    if (m) {
      return {
        site: 'tcgplayer',
        tcgplayerId: Number(m[1]),
        canonicalUrl: `https://www.tcgplayer.com/product/${m[1]}`,
      };
    }
  }

  if (host === 'manapool.com' || host.endsWith('.manapool.com')) {
    const m = path.match(/^\/sealed\/([^/?#]+\/[^/?#]+)\/?$/i);
    if (m) {
      const slug = m[1].toLowerCase();
      return {
        site: 'manapool',
        slug,
        canonicalUrl: `https://manapool.com/sealed/${slug}`,
      };
    }
  }

  return { site: null };
}

/**
 * Extract lowercase `set/slug` from a Mana Pool sealed URL.
 * @param {string} url
 */
export function normalizeMpSlug(url) {
  const parsed = parseProductUrl(url);
  return parsed.site === 'manapool' ? parsed.slug : null;
}

/**
 * Build a human-readable fallback search URL for TCGplayer from a Mana Pool slug.
 * @param {string} slug e.g. "afr/collector-booster-pack"
 */
export function buildTcgSearchUrlFromSlug(slug) {
  if (!slug) return 'https://www.tcgplayer.com/';
  const query = slug.replace(/[/_-]+/g, ' ').trim();
  return `https://www.tcgplayer.com/search/magic/product?productLineName=magic&q=${encodeURIComponent(query)}&view=grid`;
}
