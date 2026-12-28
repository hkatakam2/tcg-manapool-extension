export const DEFAULT_SETTINGS = Object.freeze({
  tcgCommissionRate: 0.1075, // Level 1-4 default; Pro is 0.0925
  tcgCommissionCap: 75,
  tcgProcRate: 0.025,
  tcgProcFixed: 0.30,
  mpCommissionRate: 0.05,
  mpCommissionCap: 50,
  mpProcRate: 0.029,
  mpProcFixed: 0.30,
  outboundShipping: 6.00,
  mpBuyShipping: 0.00,
  buyTaxRate: 0.00,
  arbMinProfit: 3.00,
});

function roundCents(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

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

/**
 * Calculate seller net payout on TCGplayer.
 * @param {number} salePrice
 * @param {Partial<typeof DEFAULT_SETTINGS>} userSettings
 */
export function calcTcgplayerNet(salePrice, userSettings = {}) {
  const s = { ...DEFAULT_SETTINGS, ...userSettings };
  const price = Math.max(0, Number(salePrice) || 0);
  const commission = roundCents(Math.min(price * s.tcgCommissionRate, s.tcgCommissionCap));
  const processing = roundCents(price * s.tcgProcRate + s.tcgProcFixed);
  const totalFees = roundCents(commission + processing);
  const netBeforeShipping = roundCents(price - totalFees);
  const netAfterShipping = roundCents(netBeforeShipping - s.outboundShipping);
  return {
    salePrice: roundCents(price),
    commission,
    processing,
    totalFees,
    netBeforeShipping,
    netAfterShipping,
  };
}

/**
 * Calculate seller net payout on Mana Pool (sealed products carry $0 buyer fee).
 * @param {number} salePrice
 * @param {Partial<typeof DEFAULT_SETTINGS>} userSettings
 */
export function calcManaPoolNet(salePrice, userSettings = {}) {
  const s = { ...DEFAULT_SETTINGS, ...userSettings };
  const price = Math.max(0, Number(salePrice) || 0);
  const commission = roundCents(Math.min(price * s.mpCommissionRate, s.mpCommissionCap));
  const processing = roundCents(price * s.mpProcRate + s.mpProcFixed);
  const totalFees = roundCents(commission + processing);
  const netBeforeShipping = roundCents(price - totalFees);
  const netAfterShipping = roundCents(netBeforeShipping - s.outboundShipping);
  return {
    salePrice: roundCents(price),
    commission,
    processing,
    totalFees,
    netBeforeShipping,
    netAfterShipping,
  };
}

/**
 * Calculate cross-marketplace arbitrage opportunities in both directions.
 * @param {{
 *   tcgBuyLanded: number | null | undefined,
 *   mpBuyItem: number | null | undefined,
 *   tcgSellPrice: number | null | undefined,
 *   mpSellPrice: number | null | undefined,
 *   settings?: Partial<typeof DEFAULT_SETTINGS>
 * }} params
 */
export function calcArbitrage({ tcgBuyLanded, mpBuyItem, tcgSellPrice, mpSellPrice, settings = {} }) {
  const s = { ...DEFAULT_SETTINGS, ...settings };

  let buyMpSellTcg = null;
  if (isPositiveNumber(mpBuyItem) && isPositiveNumber(tcgSellPrice)) {
    const buyCost = roundCents((mpBuyItem + s.mpBuyShipping) * (1 + s.buyTaxRate));
    const sell = calcTcgplayerNet(tcgSellPrice, s);
    const profit = roundCents(sell.netAfterShipping - buyCost);
    const roi = buyCost > 0 ? profit / buyCost : 0;
    buyMpSellTcg = {
      direction: 'buy_mp_sell_tcg',
      label: 'Buy MP → Sell TCG',
      buyCost,
      sellPrice: sell.salePrice,
      netProceeds: sell.netAfterShipping,
      profit,
      roi,
      isOpportunity: profit >= s.arbMinProfit,
    };
  }

  let buyTcgSellMp = null;
  if (isPositiveNumber(tcgBuyLanded) && isPositiveNumber(mpSellPrice)) {
    const buyCost = roundCents(tcgBuyLanded * (1 + s.buyTaxRate));
    const sell = calcManaPoolNet(mpSellPrice, s);
    const profit = roundCents(sell.netAfterShipping - buyCost);
    const roi = buyCost > 0 ? profit / buyCost : 0;
    buyTcgSellMp = {
      direction: 'buy_tcg_sell_mp',
      label: 'Buy TCG → Sell MP',
      buyCost,
      sellPrice: sell.salePrice,
      netProceeds: sell.netAfterShipping,
      profit,
      roi,
      isOpportunity: profit >= s.arbMinProfit,
    };
  }

  let best = null;
  if (buyMpSellTcg && buyTcgSellMp) {
    best = buyMpSellTcg.profit >= buyTcgSellMp.profit ? buyMpSellTcg : buyTcgSellMp;
  } else {
    best = buyMpSellTcg || buyTcgSellMp || null;
  }

  return {
    buyMpSellTcg,
    buyTcgSellMp,
    best,
    isOpportunity: Boolean(best && best.isOpportunity),
  };
}

function isPositiveNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}
