export const DEFAULT_CAD_TO_USD_RATE = 0.73;

export const DEFAULT_SHOPIFY_STORES = [
  {
    id: 'unplugged-gaming',
    name: 'Unplugged Gaming',
    domain: 'unpluggedgamestore.com',
    enabled: true,
    freeShipThreshold: 150,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'hobbiesville',
    name: 'Hobbiesville',
    domain: 'hobbiesville.com',
    enabled: true,
    freeShipThreshold: 175,
    flatShipping: 14.99,
    currency: 'CAD',
  },
  {
    id: 'larger-than-life',
    name: 'Larger Than Life',
    domain: 'largerthanlifetoys.com',
    enabled: true,
    freeShipThreshold: 150,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'leaping-panda',
    name: 'Leaping Panda',
    domain: 'leapingpandahobbies.com',
    enabled: true,
    freeShipThreshold: 150,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'impact-gaming',
    name: 'Impact Gaming',
    domain: 'impactgamingcenter.gg',
    enabled: true,
    freeShipThreshold: 150,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'boardtopia',
    name: 'Boardtopia',
    domain: 'boardtopiagames.com',
    enabled: true,
    freeShipThreshold: 150,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'kitchen-table-games',
    name: 'Kitchen Table Games',
    domain: 'ktgames.gg',
    enabled: true,
    freeShipThreshold: 150,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'cardboardia',
    name: 'Cardboardia',
    domain: 'cardboardanddie.com',
    enabled: true,
    freeShipThreshold: 150,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'kollect-korner',
    name: 'Kollect Korner',
    domain: 'kollectkorner.com',
    enabled: true,
    freeShipThreshold: 75,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'lazarus-games',
    name: 'Lazarus Games',
    domain: 'lazarus-games.com',
    enabled: true,
    freeShipThreshold: 150,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'burbank-cards',
    name: 'Burbank Cards',
    domain: 'burbankcards.com',
    enabled: true,
    freeShipThreshold: 150,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'zulus-games',
    name: 'Zulus Games',
    domain: 'zulusgames.com',
    enabled: true,
    freeShipThreshold: 150,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'collector-store',
    name: 'Collector Store',
    domain: 'collectorstore.com',
    enabled: true,
    freeShipThreshold: 100,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'cash-cards-unlimited',
    name: 'Cash Cards Unlimited',
    domain: 'cashcardsunlimited.com',
    enabled: true,
    freeShipThreshold: 99,
    flatShipping: 9.99,
    currency: 'USD',
  },
  {
    id: 'sweets-and-geeks',
    name: 'Sweets & Geeks',
    domain: 'sweetsandgeeks.com',
    enabled: true,
    freeShipThreshold: 150,
    flatShipping: 9.99,
    currency: 'USD',
  },
];

export const DEFAULT_EBAY_CONFIG = {
  enabled: true,
  clientId: '',
  clientSecret: '',
  pastSellers: ['Amazing Plush', 'Collectibemadness', 'MattsToy'],
  minFeedbackPct: 99.5,
  minFeedbackScore: 1000,
  requireTopRated: true,
};

export const DEFAULT_SERPAPI_CONFIG = {
  enabled: true,
  apiKey: '',
  trustedMerchants: [
    'Best Buy',
    'GameStop',
    'Forge & Fire',
    'Card Kingdom',
    'Cape Fear Games',
    'Evike',
    'Top Deck Games',
    'Target',
    'Miniature Market',
    'Game Nerdz',
  ],
};

const STOP_WORDS = new Set([
  'magic',
  'the',
  'gathering',
  'mtg',
  'universes',
  'beyond',
  'sealed',
  'new',
  'factory',
  'english',
  'eng',
  'en',
  'edition',
  'preorder',
  'pre',
  'order',
  'collector',
  'play',
  'set',
  'draft',
  'jumpstart',
  'booster',
  'boosters',
  'box',
  'boxes',
  'display',
  'pack',
  'packs',
  'bundle',
  'gift',
  'prerelease',
  'commander',
  'deck',
  'decks',
  'starter',
  'kit',
  'case',
  'limit',
  'and',
  'of',
  'for',
  'in',
  'with',
  'a',
  'an',
  'tcg',
  'ccg',
  'wizards',
  'coast',
  'wotc',
]);

const NON_ENGLISH_RE =
  /\b(japanese|jpn|jp|german|french|italian|spanish|korean|chinese|portuguese|russian|s-chinese|t-chinese|korean)\b/i;

const EXCLUDED_RE =
  /\b(empty\s*box|no\s*packs|opened|open\s*box|damaged|repack|mystery|sleeve|sleeves|playmat|deck\s*box|binder|portfolio|single|singles|art\s*card|token|dice|spindown|code\s*card|proxy)\b/i;

const CASE_RE = /\bcase\b|\b(?:4|6|8|12)\s*(?:ct|count|box|boxes)\b/i;

function roundCents(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function normalizeStoreDomain(input) {
  if (typeof input !== 'string') return null;
  let cleaned = input.trim().toLowerCase();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/^https?:\/\//, '');
  cleaned = cleaned.split('/')[0].split('?')[0].split('#')[0];
  cleaned = cleaned.replace(/^www\./, '').replace(/:\d+$/, '').trim();
  if (!cleaned || !cleaned.includes('.') || /\s/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function sanitizeNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? roundCents(n) : fallback;
}

function cloneDefaultStores() {
  return DEFAULT_SHOPIFY_STORES.map((store) => ({ ...store }));
}

export function mergeStoreSettings(savedStores) {
  if (!Array.isArray(savedStores) || savedStores.length === 0) {
    return cloneDefaultStores();
  }

  const defaultIds = new Set(DEFAULT_SHOPIFY_STORES.map((s) => s.id));
  const seenDomains = new Set();
  const result = [];

  for (const raw of savedStores) {
    if (!raw || typeof raw !== 'object') continue;
    const domain = normalizeStoreDomain(raw.domain);
    if (!domain || seenDomains.has(domain)) continue;
    seenDomains.add(domain);

    const id =
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim()
        : domain.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const name =
      typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : domain;
    const currency =
      String(raw.currency || 'USD').toUpperCase() === 'CAD' ? 'CAD' : 'USD';

    result.push({
      id,
      name,
      domain,
      enabled: raw.enabled !== false,
      freeShipThreshold: sanitizeNumber(raw.freeShipThreshold, 150),
      flatShipping: sanitizeNumber(raw.flatShipping, 9.99),
      currency,
      isCustom: raw.isCustom === true || !defaultIds.has(id),
    });
  }

  return result.length > 0 ? result : cloneDefaultStores();
}

export function buildShopifySearchQuery(productName) {
  if (typeof productName !== 'string') return '';
  let cleaned = productName
    .replace(/\bmagic\s*:?\s*the\s*gathering\b/gi, ' ')
    .replace(/\bmtg\b/gi, ' ')
    .replace(/\buniverses\s+beyond\b/gi, ' ')
    .replace(/[()[\]{}:–—\-/,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length > 80) {
    cleaned = cleaned.slice(0, 80).replace(/\s+\S*$/, '').trim();
  }
  return cleaned;
}

function detectProductType(normalized) {
  if (/\bcollector\b/.test(normalized) && /\bpack\b/.test(normalized)) {
    return 'collector_booster_pack';
  }
  if (/\bcollector\b/.test(normalized) && /\bbox\b/.test(normalized)) {
    return 'collector_booster_box';
  }
  if (/\bplay\b/.test(normalized) && /\bpack\b/.test(normalized)) {
    return 'play_booster_pack';
  }
  if (/\bplay\b/.test(normalized) && /\bbox\b/.test(normalized)) {
    return 'play_booster_box';
  }
  if (/\bset\b/.test(normalized) && /\bpack\b/.test(normalized)) {
    return 'set_booster_pack';
  }
  if (/\bset\b/.test(normalized) && /\bbox\b/.test(normalized)) {
    return 'set_booster_box';
  }
  if (/\bdraft\b/.test(normalized) && /\bpack\b/.test(normalized)) {
    return 'draft_booster_pack';
  }
  if (/\bdraft\b/.test(normalized) && /\bbox\b/.test(normalized)) {
    return 'draft_booster_box';
  }
  if (/\bjumpstart\b/.test(normalized) && /\bpack\b/.test(normalized)) {
    return 'jumpstart_booster_pack';
  }
  if (/\bjumpstart\b/.test(normalized) && /\bbox\b/.test(normalized)) {
    return 'jumpstart_booster_box';
  }
  if (/\bgift\b/.test(normalized) && /\bbundle\b/.test(normalized)) {
    return 'gift_bundle';
  }
  if (/\bbundle\b/.test(normalized)) {
    return 'bundle';
  }
  if (/\bprerelease\b/.test(normalized)) {
    return 'prerelease_pack';
  }
  if (
    /\bcommander\b/.test(normalized) &&
    /\bdeck\b/.test(normalized) &&
    /\b(?:set\s+of\s+\d|decks|bundle|\d\s*deck)\b/.test(normalized)
  ) {
    return 'commander_deck_set';
  }
  if (/\bcommander\b/.test(normalized) && /\bdeck\b/.test(normalized)) {
    return 'commander_deck';
  }
  if (/\bstarter\s+kit\b/.test(normalized)) {
    return 'starter_kit';
  }
  if (/\bbooster\b/.test(normalized) && /\bbox\b/.test(normalized)) {
    return 'booster_box';
  }
  if (/\bbooster\b/.test(normalized) && /\bpack\b/.test(normalized)) {
    return 'booster_pack';
  }
  return 'other';
}

export function parseSealedProductSignature(title) {
  const raw = typeof title === 'string' ? title : '';
  const normalized = raw
    .toLowerCase()
    .replace(/\bdisplays\b/g, 'boxes')
    .replace(/\bdisplay\b/g, 'box')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const productType = detectProductType(normalized);
  const isCase = CASE_RE.test(raw);
  const isNonEnglish = NON_ENGLISH_RE.test(raw);
  const isExcluded = EXCLUDED_RE.test(raw);

  const coreSet = new Set();
  for (const token of normalized.split(' ')) {
    if (!token || STOP_WORDS.has(token)) continue;
    if (/^\d+$/.test(token) && Number(token) > 30) continue; // skip noisy pack counts
    coreSet.add(token);
  }

  return {
    normalized,
    productType,
    isCase,
    isNonEnglish,
    isExcluded,
    coreTokens: Array.from(coreSet),
  };
}

export function matchesSealedProduct(targetName, candidateTitle) {
  if (!targetName || !candidateTitle) return false;
  const target = parseSealedProductSignature(targetName);
  const candidate = parseSealedProductSignature(candidateTitle);

  if (candidate.isExcluded) return false;
  if (candidate.isNonEnglish && !target.isNonEnglish) return false;
  if (target.isCase !== candidate.isCase) return false;

  if (target.productType !== 'other' && candidate.productType !== 'other') {
    if (target.productType !== candidate.productType) {
      const targetIsGenericBox =
        target.productType === 'booster_box' &&
        candidate.productType.endsWith('_booster_box');
      if (!targetIsGenericBox) {
        return false;
      }
    }
  } else if (target.productType !== 'other' && candidate.productType === 'other') {
    return false;
  }

  if (target.coreTokens.length === 0) return false;

  const candidateTokenSet = new Set(candidate.coreTokens);
  let matched = 0;
  for (const token of target.coreTokens) {
    if (candidateTokenSet.has(token)) matched += 1;
  }

  if (target.coreTokens.length <= 2) {
    return matched === target.coreTokens.length;
  }

  const recall = matched / target.coreTokens.length;
  return matched >= 2 && recall >= 0.75;
}

export function estimateStoreShipping(itemPriceUsd, store) {
  const price = Number(itemPriceUsd);
  const threshold = Number(store?.freeShipThreshold);
  const flat = Number(store?.flatShipping);
  if (Number.isFinite(threshold) && threshold > 0 && Number.isFinite(price) && price >= threshold) {
    return 0;
  }
  return Number.isFinite(flat) && flat > 0 ? roundCents(flat) : 0;
}

export function normalizeShopifySuggestItem(
  item,
  store,
  targetName,
  { cadToUsdRate = DEFAULT_CAD_TO_USD_RATE } = {}
) {
  if (!item || typeof item !== 'object' || !store?.domain) return null;
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  if (!title || !matchesSealedProduct(targetName, title)) return null;
  if (item.available === false) return null;

  const rawPrice = Number(String(item.price ?? '').replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) return null;

  const isCad = String(store.currency || 'USD').toUpperCase() === 'CAD';
  const itemPrice = isCad ? roundCents(rawPrice * cadToUsdRate) : roundCents(rawPrice);
  const shippingPrice = estimateStoreShipping(itemPrice, store);
  const landedPrice = roundCents(itemPrice + shippingPrice);

  let url = '';
  if (typeof item.url === 'string' && item.url.trim()) {
    const rawUrl = item.url.trim();
    if (/^https?:\/\//i.test(rawUrl)) {
      url = rawUrl;
    } else {
      url = `https://${store.domain}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
    }
  } else {
    url = `https://${store.domain}`;
  }

  return {
    source: 'shopify',
    storeId: store.id,
    storeName: store.name,
    domain: store.domain,
    title,
    itemPrice,
    shippingPrice,
    landedPrice,
    currency: isCad ? 'CAD' : 'USD',
    originalPrice: isCad ? roundCents(rawPrice) : null,
    currencyNote: isCad ? 'CAD→USD est.' : null,
    inStock: true,
    url,
    deltaVsMarket: null,
  };
}

export function sortAndAnnotateOffers(offers, referenceLow = null) {
  const ref = Number(referenceLow);
  const hasRef = Number.isFinite(ref) && ref > 0;
  const seen = new Set();
  const clean = [];

  for (const offer of Array.isArray(offers) ? offers : []) {
    if (!offer || !offer.inStock) continue;
    const landed = Number(offer.landedPrice);
    if (!Number.isFinite(landed) || landed <= 0) continue;
    const key = `${offer.storeId || offer.domain || ''}|${offer.url || offer.title || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);

    clean.push({
      ...offer,
      landedPrice: roundCents(landed),
      deltaVsMarket: hasRef ? roundCents(landed - ref) : null,
    });
  }

  clean.sort((a, b) => a.landedPrice - b.landedPrice);
  return clean;
}

export function selectTopCheaperOffers(offers, limit = 2) {
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 2;
  return (Array.isArray(offers) ? offers : [])
    .filter((o) => o && typeof o.deltaVsMarket === 'number' && Number.isFinite(o.deltaVsMarket) && o.deltaVsMarket < 0)
    .slice(0, cap);
}

export function normalizeSellerKey(name) {
  if (typeof name !== 'string') return '';
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function mergeEbaySettings(savedEbay) {
  const raw = savedEbay && typeof savedEbay === 'object' ? savedEbay : {};

  let pastSellers = DEFAULT_EBAY_CONFIG.pastSellers.slice();
  if (Array.isArray(raw.pastSellers)) {
    const seen = new Set();
    const cleaned = [];
    for (const entry of raw.pastSellers) {
      const name = typeof entry === 'string' ? entry.trim() : '';
      const key = normalizeSellerKey(name);
      if (!name || !key || seen.has(key)) continue;
      seen.add(key);
      cleaned.push(name);
    }
    pastSellers = cleaned;
  }

  const pctNum = Number(raw.minFeedbackPct);
  const minFeedbackPct =
    Number.isFinite(pctNum) && pctNum >= 0 && pctNum <= 100
      ? Math.round(pctNum * 10) / 10
      : DEFAULT_EBAY_CONFIG.minFeedbackPct;

  const scoreNum = Number(raw.minFeedbackScore);
  const minFeedbackScore =
    Number.isFinite(scoreNum) && scoreNum >= 0
      ? Math.floor(scoreNum)
      : DEFAULT_EBAY_CONFIG.minFeedbackScore;

  return {
    enabled: raw.enabled !== false,
    clientId: typeof raw.clientId === 'string' ? raw.clientId.trim() : '',
    clientSecret: typeof raw.clientSecret === 'string' ? raw.clientSecret.trim() : '',
    pastSellers,
    minFeedbackPct,
    minFeedbackScore,
    requireTopRated:
      raw.requireTopRated === undefined
        ? DEFAULT_EBAY_CONFIG.requireTopRated
        : Boolean(raw.requireTopRated),
  };
}

export function evaluateEbaySellerTrust(seller, item, ebayConfig = DEFAULT_EBAY_CONFIG) {
  const username = typeof seller?.username === 'string' ? seller.username.trim() : '';
  if (!username) {
    return { trusted: false, reason: 'missing_seller' };
  }

  const config = mergeEbaySettings(ebayConfig);
  const sellerKey = normalizeSellerKey(username);
  const feedbackPctRaw = Number(seller?.feedbackPercentage);
  const feedbackScoreRaw = Number(seller?.feedbackScore);
  const feedbackPct = Number.isFinite(feedbackPctRaw) ? feedbackPctRaw : null;
  const feedbackScore = Number.isFinite(feedbackScoreRaw) ? feedbackScoreRaw : null;

  const pastKeys = new Set(config.pastSellers.map((s) => normalizeSellerKey(s)).filter(Boolean));
  if (sellerKey && pastKeys.has(sellerKey)) {
    return {
      trusted: true,
      tier: 'past_seller',
      badge: '★',
      sellerName: username,
      feedbackPct,
      feedbackScore,
    };
  }

  if (
    feedbackPct === null ||
    feedbackScore === null ||
    feedbackPct < config.minFeedbackPct ||
    feedbackScore < config.minFeedbackScore
  ) {
    return { trusted: false, reason: 'below_threshold' };
  }

  if (config.requireTopRated && item?.topRatedBuyingExperience !== true) {
    return { trusted: false, reason: 'not_top_rated' };
  }

  return {
    trusted: true,
    tier: 'verified_ebay',
    badge: `${feedbackPct.toFixed(1)}%`,
    sellerName: username,
    feedbackPct,
    feedbackScore,
  };
}

export function normalizeEbayItem(item, targetName, ebayConfig = DEFAULT_EBAY_CONFIG) {
  if (!item || typeof item !== 'object') return null;

  const buyingOptions = Array.isArray(item.buyingOptions) ? item.buyingOptions : [];
  if (!buyingOptions.includes('FIXED_PRICE')) return null;

  const country = item.itemLocation?.country;
  if (country && String(country).toUpperCase() !== 'US') return null;

  const currency = String(item.price?.currency || 'USD').toUpperCase();
  if (currency !== 'USD') return null;

  const title = typeof item.title === 'string' ? item.title.trim() : '';
  if (!title || !matchesSealedProduct(targetName, title)) return null;

  const trust = evaluateEbaySellerTrust(item.seller, item, ebayConfig);
  if (!trust.trusted) return null;

  const itemPrice = Number(item.price?.value);
  if (!Number.isFinite(itemPrice) || itemPrice <= 0) return null;

  let shippingPrice = null;
  const shipOpt = Array.isArray(item.shippingOptions) ? item.shippingOptions[0] : null;
  if (shipOpt) {
    const costType = String(shipOpt.shippingCostType || '').toUpperCase();
    if (costType === 'FREE') {
      shippingPrice = 0;
    } else if (shipOpt.shippingCost?.value !== undefined && shipOpt.shippingCost?.value !== '') {
      const parsedShip = Number(shipOpt.shippingCost.value);
      if (Number.isFinite(parsedShip) && parsedShip >= 0) {
        shippingPrice = parsedShip;
      }
    }
  }
  if (shippingPrice === null) return null;

  const url = typeof item.itemWebUrl === 'string' ? item.itemWebUrl.trim() : '';
  if (!url) return null;

  const roundedItem = roundCents(itemPrice);
  const roundedShip = roundCents(shippingPrice);

  return {
    source: 'ebay',
    storeId: `ebay:${normalizeSellerKey(trust.sellerName)}`,
    storeName: `eBay · ${trust.sellerName}`,
    domain: 'ebay.com',
    sellerName: trust.sellerName,
    trustTier: trust.tier,
    trustBadge: trust.badge,
    feedbackPct: trust.feedbackPct,
    feedbackScore: trust.feedbackScore,
    title,
    itemPrice: roundedItem,
    shippingPrice: roundedShip,
    landedPrice: roundCents(roundedItem + roundedShip),
    currency: 'USD',
    originalPrice: null,
    currencyNote: null,
    inStock: true,
    url,
    deltaVsMarket: null,
  };
}

export function mergeSerpApiSettings(savedSerpApi) {
  const raw = savedSerpApi && typeof savedSerpApi === 'object' ? savedSerpApi : {};

  let trustedMerchants = DEFAULT_SERPAPI_CONFIG.trustedMerchants.slice();
  if (Array.isArray(raw.trustedMerchants)) {
    const seen = new Set();
    const cleaned = [];
    for (const entry of raw.trustedMerchants) {
      const name = typeof entry === 'string' ? entry.trim() : '';
      const key = normalizeSellerKey(name);
      if (!name || !key || seen.has(key)) continue;
      seen.add(key);
      cleaned.push(name);
    }
    trustedMerchants = cleaned;
  }

  return {
    enabled: raw.enabled !== false,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
    trustedMerchants,
  };
}

export function parseSerpDeliveryCost(deliveryText) {
  if (typeof deliveryText !== 'string') return 0;
  const text = deliveryText.trim();
  if (!text || /\bfree\b/i.test(text)) return 0;
  const match = /\$\s*([0-9]+(?:\.[0-9]{1,2})?)/.exec(text);
  if (!match) return 0;
  const amount = Number(match[1]);
  return Number.isFinite(amount) && amount >= 0 ? roundCents(amount) : 0;
}

function canonicalMerchantKey(name) {
  if (typeof name !== 'string') return '';
  return normalizeSellerKey(name.replace(/&/g, ' and '));
}

export function evaluateSerpMerchantTrust(item, serpConfig = DEFAULT_SERPAPI_CONFIG) {
  const rawSource = typeof item?.source === 'string' ? item.source.trim() : '';
  if (!rawSource) {
    return { trusted: false, reason: 'missing_source' };
  }

  const config = mergeSerpApiSettings(serpConfig);
  const sourceKey = canonicalMerchantKey(rawSource);
  if (!sourceKey) {
    return { trusted: false, reason: 'missing_source' };
  }

  // Open marketplaces require explicit 1st-party sold_by verification.
  if (sourceKey.startsWith('amazon') || sourceKey.startsWith('walmart')) {
    const soldByKey = normalizeSellerKey(item?.sold_by || item?.seller || '');
    if (soldByKey === 'amazon' || soldByKey === 'amazoncom') {
      return { trusted: true, tier: 'verified_1p', badge: '✓', merchantName: 'Amazon.com' };
    }
    if (soldByKey === 'walmart' || soldByKey === 'walmartcom') {
      return { trusted: true, tier: 'verified_1p', badge: '✓', merchantName: 'Walmart.com' };
    }
    return { trusted: false, reason: 'unverified_3p_marketplace' };
  }

  for (const merchant of config.trustedMerchants) {
    const merchantKey = canonicalMerchantKey(merchant);
    if (!merchantKey) continue;
    if (sourceKey === merchantKey || sourceKey.includes(merchantKey)) {
      return { trusted: true, tier: 'verified_1p', badge: '✓', merchantName: merchant };
    }
    // Handle common variations like "Cape Fear" matching "Cape Fear Games".
    if (merchantKey.endsWith('games') && sourceKey === merchantKey.slice(0, -5)) {
      return { trusted: true, tier: 'verified_1p', badge: '✓', merchantName: merchant };
    }
  }

  return { trusted: false, reason: 'untrusted_merchant' };
}

export function normalizeSerpApiShoppingItem(item, targetName, serpConfig = DEFAULT_SERPAPI_CONFIG) {
  if (!item || typeof item !== 'object') return null;
  if (item.second_hand_condition) return null;

  const title = typeof item.title === 'string' ? item.title.trim() : '';
  if (!title || !matchesSealedProduct(targetName, title)) return null;

  const trust = evaluateSerpMerchantTrust(item, serpConfig);
  if (!trust.trusted) return null;

  const rawPrice =
    item.extracted_price !== undefined && item.extracted_price !== null
      ? Number(item.extracted_price)
      : Number(String(item.price ?? '').replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) return null;

  const url = String(item.link || item.product_link || '').trim();
  if (!/^https?:\/\//i.test(url)) return null;

  const itemPrice = roundCents(rawPrice);
  const shippingPrice = parseSerpDeliveryCost(item.delivery || item.shipping || '');

  return {
    source: 'serpapi',
    storeId: `serp:${normalizeSellerKey(trust.merchantName)}`,
    storeName: trust.merchantName,
    domain: '',
    trustTier: trust.tier,
    trustBadge: trust.badge,
    title,
    itemPrice,
    shippingPrice,
    landedPrice: roundCents(itemPrice + shippingPrice),
    currency: 'USD',
    originalPrice: null,
    currencyNote: null,
    inStock: true,
    url,
    deltaVsMarket: null,
  };
}


