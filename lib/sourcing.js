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
];

export const DEFAULT_QUICK_CHECK_PORTALS = [
  {
    id: 'forge-and-fire',
    name: 'Forge & Fire',
    urlTemplate: 'https://forgeandfiregaming.com/search.php?search_query={q}',
  },
  {
    id: 'amazon',
    name: 'Amazon',
    urlTemplate: 'https://www.amazon.com/s?k={q}',
  },
  {
    id: 'best-buy',
    name: 'Best Buy',
    urlTemplate: 'https://www.bestbuy.com/site/searchpage.jsp?st={q}',
  },
  {
    id: 'walmart',
    name: 'Walmart',
    urlTemplate: 'https://www.walmart.com/search?q={q}',
  },
  {
    id: 'card-kingdom',
    name: 'Card Kingdom',
    urlTemplate: 'https://www.cardkingdom.com/catalog/search?filter%5Bname%5D={q}',
  },
  {
    id: 'mercari',
    name: 'Mercari',
    urlTemplate: 'https://www.mercari.com/search/?keyword={q}',
  },
  {
    id: 'hills-wholesale',
    name: 'Hills Wholesale',
    urlTemplate: 'https://www.google.com/search?q=site:wholesalegaming.biz+{q}',
  },
];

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

export function buildQuickCheckLinks(
  productName,
  portals = DEFAULT_QUICK_CHECK_PORTALS
) {
  const rawQuery = buildShopifySearchQuery(productName) || String(productName || '').trim();
  const queryText = rawQuery ? `MTG ${rawQuery}` : 'MTG sealed';
  const encoded = encodeURIComponent(queryText);

  return (Array.isArray(portals) ? portals : [])
    .filter((p) => p && typeof p.urlTemplate === 'string' && p.name)
    .map((p) => ({
      id: p.id || p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      name: p.name,
      url: p.urlTemplate.replaceAll('{q}', encoded),
    }));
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
