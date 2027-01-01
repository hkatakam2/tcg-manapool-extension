import {
  parseProductUrl,
  normalizeMpSlug,
  buildTcgSearchUrlFromSlug,
} from './lib/urls.js';
import {
  parseManaPoolPageData,
  normalizeManaPoolRecentSales,
  normalizeTcgplayerListings,
  normalizeTcgplayerLatestSales,
} from './lib/depth.js';
import {
  buildTcgplayerManageUrl,
  parseTcgplayerManageHtml,
  extractManaPoolSellerInventory,
} from './lib/inventory.js';
import {
  HISTORY_WINDOWS,
  normalizeTcgplayerPriceHistory,
  normalizeManaPoolPriceHistory,
} from './lib/history.js';
import {
  DEFAULT_SHOPIFY_STORES,
  DEFAULT_EBAY_CONFIG,
  DEFAULT_SERPAPI_CONFIG,
  DEFAULT_DIRECT_PORTALS,
  mergeStoreSettings,
  mergeEbaySettings,
  mergeSerpApiSettings,
  mergeDirectPortalSettings,
  buildShopifySearchQuery,
  normalizeShopifySuggestItem,
  normalizeEbayItem,
  normalizeSerpApiShoppingItem,
  normalizeCardKingdomSealedCatalog,
  parseBigCommerceSearchHtml,
  sortAndAnnotateOffers,
  selectTopCheaperOffers,
} from './lib/sourcing.js';

const MP_SEALED_URL = 'https://manapool.com/api/v1/prices/sealed';
const MP_SUPABASE_URL = 'https://sb-api.manapool.com';
const MP_SUPABASE_ANON_KEY = 'sb_publishable_mwzveHhY-M-t19HCwYC1lw_pRUJyYZP';
const MP_CACHE_KEY = 'mpSealedCatalog';
const SOURCING_SETTINGS_KEY = 'sourcingSettings';
const SERPAPI_CACHE_KEY = 'serpapiOfferCache';
const CK_SEALED_URL = 'https://api.cardkingdom.com/api/sealed_pricelist';
const CK_CACHE_KEY = 'ckSealedCatalog';
const MP_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const CK_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const TCG_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEPTH_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const TCG_INVENTORY_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes
const HISTORY_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const SOURCING_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const SERPAPI_CACHE_TTL_MS = 45 * 60 * 1000; // 45 minutes
const SERPAPI_MAX_CACHE_ENTRIES = 50;
const FETCH_TIMEOUT_MS = 10_000; // 10 seconds
const SHOPIFY_FETCH_TIMEOUT_MS = 6_000; // 6 seconds
const SERPAPI_FETCH_TIMEOUT_MS = 8_000; // 8 seconds
const DEFAULT_CACHE_MAX_ENTRIES = 100;

class TtlCache {
  constructor(ttlMs, maxEntries = DEFAULT_CACHE_MAX_ENTRIES) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.fetchedAt >= this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    return entry.data;
  }

  has(key) {
    return this.get(key) !== undefined;
  }

  set(key, data) {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    while (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
    this.map.set(key, { fetchedAt: Date.now(), data });
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

async function fetchWithTimeout(url, options = {}) {
  const signal =
    options.signal ??
    (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
      : undefined);
  return fetch(url, signal ? { ...options, signal } : options);
}

function dedupeInflight(inflightMap, key, fn) {
  const existing = inflightMap.get(key);
  if (existing) return existing;
  const promise = Promise.resolve()
    .then(fn)
    .finally(() => {
      inflightMap.delete(key);
    });
  inflightMap.set(key, promise);
  return promise;
}

// In-memory indexes & caches (rebuilt lazily when the service worker wakes up)
let catalogState = {
  fetchedAt: 0,
  asOf: null,
  etag: null,
  items: [],
  byTcgId: new Map(),
  bySlug: new Map(),
};

let inflightCatalogPromise = null;
const tcgCache = new TtlCache(TCG_CACHE_TTL_MS); // productId -> normalized details
const mpDepthCache = new TtlCache(DEPTH_CACHE_TTL_MS); // slug -> { depth, sealedMtgjsonId, sellerInventory }
const mpSalesCache = new TtlCache(DEPTH_CACHE_TTL_MS); // sealedMtgjsonId -> normalized sales
const tcgListingsCache = new TtlCache(DEPTH_CACHE_TTL_MS); // productId -> normalized listings (or null if empty)
const tcgSalesCache = new TtlCache(DEPTH_CACHE_TTL_MS); // productId -> normalized latest sales
const tcgInventoryCache = new TtlCache(TCG_INVENTORY_CACHE_TTL_MS); // productId -> seller inventory state
const tcgHistoryCache = new TtlCache(HISTORY_CACHE_TTL_MS); // `${productId}:${windowKey}` -> normalized history
const mpRawHistoryCache = new TtlCache(HISTORY_CACHE_TTL_MS); // `${sealedMtgjsonId}:1M|1Y` -> { rows, isTruncated }
const sourcingCache = new TtlCache(SOURCING_CACHE_TTL_MS); // `${normName}|${storeSig}` -> raw sourcing result

const inflightRequests = {
  tcgDetails: new Map(),
  tcgListings: new Map(),
  tcgSales: new Map(),
  tcgInventory: new Map(),
  tcgHistory: new Map(),
  mpDepth: new Map(),
  mpSales: new Map(),
  mpHistory: new Map(),
  sourcing: new Map(),
};

function configureSidePanel() {
  if (typeof chrome !== 'undefined' && chrome?.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}

if (typeof chrome !== 'undefined' && chrome?.runtime?.onInstalled) {
  configureSidePanel();
  chrome.runtime.onInstalled.addListener(configureSidePanel);
  chrome.runtime.onStartup?.addListener(configureSidePanel);
}

function isEnglishItem(item) {
  return !item?.language_id || item.language_id === 'EN';
}

function rebuildIndexes(items) {
  const byTcgId = new Map();
  const bySlug = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const isEn = isEnglishItem(item);
    if (item.tcgplayer_product_id != null) {
      const id = Number(item.tcgplayer_product_id);
      const existing = byTcgId.get(id);
      if (!existing || (isEn && !isEnglishItem(existing))) {
        byTcgId.set(id, item);
      }
    }
    const slug = normalizeMpSlug(item.url);
    if (slug) {
      const existing = bySlug.get(slug);
      if (!existing || (isEn && !isEnglishItem(existing))) {
        bySlug.set(slug, item);
      }
    }
  }
  return { byTcgId, bySlug };
}

async function hydrateCatalogFromStorage() {
  if (catalogState.items.length > 0) return;
  try {
    const stored = await chrome.storage.local.get(MP_CACHE_KEY);
    const cached = stored?.[MP_CACHE_KEY];
    if (cached && Array.isArray(cached.items) && cached.items.length > 0) {
      const { byTcgId, bySlug } = rebuildIndexes(cached.items);
      catalogState = {
        fetchedAt: cached.fetchedAt || 0,
        asOf: cached.asOf || null,
        etag: cached.etag || null,
        items: cached.items,
        byTcgId,
        bySlug,
      };
    }
  } catch {
    // Ignore storage read errors and fetch fresh
  }
}

async function ensureManaPoolCatalog(forceRefresh = false) {
  await hydrateCatalogFromStorage();

  const isFresh =
    catalogState.items.length > 0 &&
    Date.now() - catalogState.fetchedAt < MP_CACHE_TTL_MS;

  if (isFresh && !forceRefresh) {
    return catalogState;
  }

  if (inflightCatalogPromise) {
    return inflightCatalogPromise;
  }

  inflightCatalogPromise = (async () => {
    try {
      const headers = { Accept: 'application/json' };
      if (!forceRefresh && catalogState.etag) {
        headers['If-None-Match'] = catalogState.etag;
      }

      const res = await fetchWithTimeout(MP_SEALED_URL, { headers });

      if (res.status === 304 && catalogState.items.length > 0) {
        catalogState.fetchedAt = Date.now();
        await chrome.storage.local.set({
          [MP_CACHE_KEY]: {
            fetchedAt: catalogState.fetchedAt,
            asOf: catalogState.asOf,
            etag: catalogState.etag,
            items: catalogState.items,
          },
        });
        return catalogState;
      }

      if (!res.ok) {
        throw new Error(`Mana Pool API returned HTTP ${res.status}`);
      }

      const payload = await res.json();
      const items = Array.isArray(payload?.data) ? payload.data : [];
      const etag = res.headers.get('etag') || null;
      const asOf = payload?.meta?.as_of || res.headers.get('x-data-as-of') || null;
      const fetchedAt = Date.now();
      const { byTcgId, bySlug } = rebuildIndexes(items);

      catalogState = { fetchedAt, asOf, etag, items, byTcgId, bySlug };

      await chrome.storage.local.set({
        [MP_CACHE_KEY]: { fetchedAt, asOf, etag, items },
      });

      return catalogState;
    } catch (err) {
      // Fall back to stale cached data if available
      if (catalogState.items.length > 0) {
        return catalogState;
      }
      throw err;
    } finally {
      inflightCatalogPromise = null;
    }
  })();

  return inflightCatalogPromise;
}

function normalizeManaPoolItem(item) {
  if (!item) return null;
  return {
    productId: item.product_id || null,
    tcgplayerId: item.tcgplayer_product_id != null ? Number(item.tcgplayer_product_id) : null,
    setCode: item.set_code || null,
    name: item.name || null,
    languageId: item.language_id || 'EN',
    lowPrice: typeof item.low_price === 'number' ? item.low_price / 100 : null,
    marketPrice: typeof item.price_market === 'number' ? item.price_market / 100 : null,
    availableQuantity:
      typeof item.available_quantity === 'number' ? item.available_quantity : null,
    url: item.url || null,
  };
}

function normalizeTcgplayerDetails(d) {
  if (!d) return null;
  const id = d.productId != null ? Math.round(Number(d.productId)) : null;
  return {
    productId: id,
    name: d.productName || null,
    setName: d.setName || null,
    setCode: d.setCode || null,
    sealed: d.sealed !== false,
    lowestPrice: typeof d.lowestPrice === 'number' ? d.lowestPrice : null,
    lowestPriceWithShipping:
      typeof d.lowestPriceWithShipping === 'number' ? d.lowestPriceWithShipping : null,
    marketPrice: typeof d.marketPrice === 'number' ? d.marketPrice : null,
    medianPrice: typeof d.medianPrice === 'number' ? d.medianPrice : null,
    listings: typeof d.listings === 'number' ? Math.round(d.listings) : null,
    sellers: typeof d.sellers === 'number' ? Math.round(d.sellers) : null,
    url: id ? `https://www.tcgplayer.com/product/${id}` : null,
  };
}

async function fetchTcgplayerDetails(productId, forceRefresh = false) {
  if (!forceRefresh) {
    const cached = tcgCache.get(productId);
    if (cached !== undefined) return cached;
  }

  return dedupeInflight(inflightRequests.tcgDetails, productId, async () => {
    const url = `https://mp-search-api.tcgplayer.com/v2/product/${productId}/details`;
    const res = await fetchWithTimeout(url, {
      headers: { Accept: 'application/json' },
    });

    if (!res.ok) {
      throw new Error(`TCGplayer API returned HTTP ${res.status}`);
    }

    const raw = await res.json();
    const normalized = normalizeTcgplayerDetails(raw);
    tcgCache.set(productId, normalized);
    return normalized;
  });
}

async function fetchManaPoolRecentSales(sealedMtgjsonId, forceRefresh = false) {
  if (!sealedMtgjsonId) return null;
  if (!forceRefresh) {
    const cached = mpSalesCache.get(sealedMtgjsonId);
    if (cached !== undefined) return cached;
  }

  return dedupeInflight(inflightRequests.mpSales, sealedMtgjsonId, async () => {
    try {
      const url =
        `${MP_SUPABASE_URL}/rest/v1/recent_sales_sealed` +
        `?select=id,created_at,price,quantity,language_id` +
        `&sealed_mtgjson_id=eq.${encodeURIComponent(sealedMtgjsonId)}` +
        `&order=created_at.desc&limit=20`;
      const res = await fetchWithTimeout(url, {
        headers: {
          apikey: MP_SUPABASE_ANON_KEY,
          'Accept-Profile': 'views',
          Accept: 'application/json',
        },
      });
      if (!res.ok) {
        return null;
      }
      const normalized = normalizeManaPoolRecentSales(await res.json());
      mpSalesCache.set(sealedMtgjsonId, normalized);
      return normalized;
    } catch {
      return null;
    }
  });
}

async function fetchManaPoolDepth(slug, forceRefresh = false) {
  if (!slug) return { depth: null, sealedMtgjsonId: null, sellerInventory: null };
  if (!forceRefresh) {
    const cached = mpDepthCache.get(slug);
    if (cached !== undefined) return cached;
  }

  return dedupeInflight(inflightRequests.mpDepth, slug, async () => {
    try {
      const url = `https://manapool.com/sealed/${slug}/__data.json`;
      const res = await fetchWithTimeout(url, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        return { depth: null, sealedMtgjsonId: null, sellerInventory: null };
      }
      const text = await res.text();
      const { depth, sealedMtgjsonId } = parseManaPoolPageData(text);
      const sellerInventory = extractManaPoolSellerInventory(text, depth, sealedMtgjsonId);
      const payload = { depth, sealedMtgjsonId, sellerInventory };
      if (depth || sealedMtgjsonId || sellerInventory) {
        mpDepthCache.set(slug, payload);
      }
      return payload;
    } catch {
      return { depth: null, sealedMtgjsonId: null, sellerInventory: null };
    }
  });
}

async function fetchManaPoolDepthAndSales(slug, forceRefresh = false) {
  if (!slug) return { depth: null, recentSales: null, sellerInventory: null, sealedMtgjsonId: null };
  const { depth, sealedMtgjsonId, sellerInventory } = await fetchManaPoolDepth(slug, forceRefresh);
  const recentSales = sealedMtgjsonId
    ? await fetchManaPoolRecentSales(sealedMtgjsonId, forceRefresh)
    : null;
  return { depth, recentSales, sellerInventory, sealedMtgjsonId: sealedMtgjsonId || null };
}

async function fetchTcgplayerSellerInventory(productId, forceRefresh = false) {
  if (!productId) return null;
  if (!forceRefresh) {
    const cached = tcgInventoryCache.get(productId);
    if (cached !== undefined) return cached;
  }

  return dedupeInflight(inflightRequests.tcgInventory, productId, async () => {
    const manageUrl = buildTcgplayerManageUrl(productId);
    try {
      const res = await fetchWithTimeout(manageUrl, {
        credentials: 'include',
        redirect: 'follow',
      });

      if (
        res.status === 401 ||
        res.status === 403 ||
        /\/(?:login|signin|account\/logon)/i.test(res.url || '')
      ) {
        const data = { status: 'signed_out', manageUrl };
        tcgInventoryCache.set(productId, data);
        return data;
      }

      if (!res.ok) {
        return { status: 'error', manageUrl };
      }

      const html = await res.text();
      const data = parseTcgplayerManageHtml(html, productId);
      if (data && data.status !== 'error') {
        tcgInventoryCache.set(productId, data);
      }
      return data;
    } catch {
      return { status: 'error', manageUrl };
    }
  });
}

async function fetchTcgplayerListings(productId, forceRefresh = false) {
  if (!forceRefresh && tcgListingsCache.has(productId)) {
    return { loaded: true, data: tcgListingsCache.get(productId) };
  }

  return dedupeInflight(inflightRequests.tcgListings, productId, async () => {
    try {
      const res = await fetchWithTimeout(
        `https://mp-search-api.tcgplayer.com/v1/product/${productId}/listings`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            filters: { term: { sellerStatus: 'Live', channelId: 0, listingType: 'standard' } },
            from: 0,
            size: 50,
            sort: { field: 'price+shipping', order: 'asc' },
          }),
        }
      );
      if (!res.ok) return { loaded: false, data: null };
      const data = normalizeTcgplayerListings(await res.json());
      tcgListingsCache.set(productId, data);
      return { loaded: true, data };
    } catch {
      return { loaded: false, data: null };
    }
  });
}

async function fetchTcgplayerLatestSales(productId, forceRefresh = false) {
  if (!forceRefresh && tcgSalesCache.has(productId)) {
    return tcgSalesCache.get(productId);
  }

  return dedupeInflight(inflightRequests.tcgSales, productId, async () => {
    try {
      const res = await fetchWithTimeout(
        `https://mpapi.tcgplayer.com/v2/product/${productId}/latestsales`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            listingType: 'ListingWithoutPhotos',
            offset: 0,
            limit: 20,
          }),
        }
      );
      if (!res.ok) return null;
      const data = normalizeTcgplayerLatestSales(await res.json());
      tcgSalesCache.set(productId, data);
      return data;
    } catch {
      return null;
    }
  });
}

async function fetchTcgplayerDepth(productId, forceRefresh = false) {
  if (!productId) return { listings: null, listingsLoaded: false, latestSales: null };

  const [listingsRes, salesRes] = await Promise.allSettled([
    fetchTcgplayerListings(productId, forceRefresh),
    fetchTcgplayerLatestSales(productId, forceRefresh),
  ]);

  const listingsPayload = listingsRes.status === 'fulfilled' ? listingsRes.value : null;
  const listingsLoaded = Boolean(listingsPayload?.loaded);
  const listings = listingsPayload?.data ?? null;
  const latestSales = salesRes.status === 'fulfilled' ? salesRes.value : null;
  return { listings, listingsLoaded, latestSales };
}

function resolveHistoryWindowKey(windowKey) {
  return Object.prototype.hasOwnProperty.call(HISTORY_WINDOWS, windowKey) ? windowKey : '1M';
}

async function fetchTcgplayerHistory(productId, windowKey = '1M', forceRefresh = false) {
  if (!productId) return null;
  const winKey = resolveHistoryWindowKey(windowKey);
  const win = HISTORY_WINDOWS[winKey];
  const cacheKey = `${productId}:${winKey}`;

  if (!forceRefresh && tcgHistoryCache.has(cacheKey)) {
    return tcgHistoryCache.get(cacheKey);
  }

  return dedupeInflight(inflightRequests.tcgHistory, cacheKey, async () => {
    try {
      const url = `https://infinite-api.tcgplayer.com/price/history/${productId}/detailed?range=${encodeURIComponent(win.tcgRange)}`;
      const res = await fetchWithTimeout(url, {
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return null;
      const data = normalizeTcgplayerPriceHistory(await res.json(), winKey);
      tcgHistoryCache.set(cacheKey, data);
      return data;
    } catch {
      return null;
    }
  });
}

async function fetchManaPoolHistory(sealedMtgjsonId, windowKey = '1M', forceRefresh = false) {
  if (!sealedMtgjsonId) return null;
  const winKey = resolveHistoryWindowKey(windowKey);
  const isMonth = winKey === '1M';
  const yearCacheKey = `${sealedMtgjsonId}:1Y`;
  const monthCacheKey = `${sealedMtgjsonId}:1M`;

  if (!forceRefresh) {
    const cachedYear = mpRawHistoryCache.get(yearCacheKey);
    if (cachedYear) {
      return normalizeManaPoolPriceHistory(cachedYear.rows, winKey, {
        isTruncated: cachedYear.isTruncated,
      });
    }
    if (isMonth) {
      const cachedMonth = mpRawHistoryCache.get(monthCacheKey);
      if (cachedMonth) {
        return normalizeManaPoolPriceHistory(cachedMonth.rows, winKey, {
          isTruncated: cachedMonth.isTruncated,
        });
      }
    }
  }

  const fetchCacheKey = isMonth ? monthCacheKey : yearCacheKey;
  const days = isMonth ? 30 : 365;
  const limit = isMonth ? 500 : 1000;

  return dedupeInflight(inflightRequests.mpHistory, fetchCacheKey, async () => {
    try {
      const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
      const url =
        `${MP_SUPABASE_URL}/rest/v1/recent_sales_sealed` +
        `?select=id,created_at,price,quantity,language_id` +
        `&sealed_mtgjson_id=eq.${encodeURIComponent(sealedMtgjsonId)}` +
        `&created_at=gte.${encodeURIComponent(sinceIso)}` +
        `&order=created_at.desc&limit=${limit}`;
      const res = await fetchWithTimeout(url, {
        headers: {
          apikey: MP_SUPABASE_ANON_KEY,
          'Accept-Profile': 'views',
          Accept: 'application/json',
        },
      });
      if (!res.ok) return null;
      const rows = await res.json();
      if (!Array.isArray(rows)) return null;
      const isTruncated = rows.length >= limit;
      mpRawHistoryCache.set(fetchCacheKey, { rows, isTruncated });
      return normalizeManaPoolPriceHistory(rows, winKey, { isTruncated });
    } catch {
      return null;
    }
  });
}

async function getPriceHistory({
  tcgplayerId = null,
  sealedMtgjsonId = null,
  windowKey = '1M',
  forceRefresh = false,
} = {}) {
  const winKey = resolveHistoryWindowKey(windowKey);
  const [tcgRes, mpRes] = await Promise.allSettled([
    tcgplayerId ? fetchTcgplayerHistory(tcgplayerId, winKey, forceRefresh) : Promise.resolve(null),
    sealedMtgjsonId
      ? fetchManaPoolHistory(sealedMtgjsonId, winKey, forceRefresh)
      : Promise.resolve(null),
  ]);

  return {
    window: winKey,
    tcgplayer: tcgRes.status === 'fulfilled' ? tcgRes.value : null,
    manapool: mpRes.status === 'fulfilled' ? mpRes.value : null,
    fetchedAt: Date.now(),
  };
}

async function getComparison(url, forceRefresh = false) {
  const parsed = parseProductUrl(url);
  if (!parsed.site) {
    return { status: 'unsupported_page', url };
  }

  if (parsed.site === 'tcgplayer') {
    let tcgError = null;
    let catalogError = null;

    // Kick off Mana Pool depth & sales immediately once catalog resolves,
    // without waiting for TCGplayer API calls to finish.
    const mpBundlePromise = ensureManaPoolCatalog(forceRefresh)
      .catch((err) => {
        catalogError = err;
        return catalogState;
      })
      .then(async (catalog) => {
        const mpRaw = catalog.byTcgId.get(parsed.tcgplayerId) || null;
        const mpData = normalizeManaPoolItem(mpRaw);
        const mpSlug = mpData?.url ? normalizeMpSlug(mpData.url) : null;
        const mpExtra = mpSlug
          ? await fetchManaPoolDepthAndSales(mpSlug, forceRefresh)
          : { depth: null, recentSales: null, sellerInventory: null };
        return { catalog, mpData, mpExtra };
      });

    const [tcgData, tcgDepthRes, tcgInvRes, mpBundle] = await Promise.all([
      fetchTcgplayerDetails(parsed.tcgplayerId, forceRefresh).catch((err) => {
        tcgError = err?.message || 'Failed to fetch TCGplayer details';
        return null;
      }),
      fetchTcgplayerDepth(parsed.tcgplayerId, forceRefresh).catch(() => null),
      fetchTcgplayerSellerInventory(parsed.tcgplayerId, forceRefresh).catch(() => null),
      mpBundlePromise,
    ]);

    const { catalog, mpData, mpExtra } = mpBundle;
    const hasTcgDepth = Boolean(tcgDepthRes?.listingsLoaded || tcgDepthRes?.latestSales);
    const hasMpData = Boolean(mpData || mpExtra.depth || mpExtra.recentSales);

    if (!tcgData && !hasTcgDepth && !hasMpData) {
      throw new Error(tcgError || catalogError?.message || 'Failed to load price data');
    }

    if (tcgData && tcgData.sealed === false) {
      return {
        status: 'not_sealed',
        sourceSite: 'tcgplayer',
        tcgplayer: tcgData,
        manapool: null,
        manapoolDepth: null,
        manapoolSales: null,
        tcgplayerDepth: null,
        sellerInventory: null,
        fetchedAt: Date.now(),
      };
    }

    const mpFallbackSearchUrl = tcgData?.name
      ? `https://manapool.com/browse_sealed?search=${encodeURIComponent(tcgData.name)}`
      : 'https://manapool.com/browse_sealed';

    return {
      status: mpData ? 'ok' : 'mp_missing',
      sourceSite: 'tcgplayer',
      productName: tcgData?.name || mpData?.name || `Product #${parsed.tcgplayerId}`,
      setCode: tcgData?.setCode || mpData?.setCode || null,
      setName: tcgData?.setName || null,
      tcgplayer: tcgData,
      manapool: mpData,
      manapoolDepth: mpExtra.depth,
      manapoolSales: mpExtra.recentSales,
      manapoolSealedId: mpExtra.sealedMtgjsonId ?? mpExtra.depth?.sealedMtgjsonId ?? null,
      tcgplayerDepth: tcgDepthRes,
      sellerInventory: {
        tcgplayer: tcgInvRes,
        manapool: mpExtra.sellerInventory ?? null,
      },
      tcgError,
      fallbackUrls: {
        manapool: mpFallbackSearchUrl,
      },
      catalogAsOf: catalog.asOf,
      fetchedAt: Date.now(),
    };
  }

  // parsed.site === 'manapool'
  const catalog = await ensureManaPoolCatalog(forceRefresh);
  const mpRaw = catalog.bySlug.get(parsed.slug) || null;

  if (!mpRaw) {
    const mpExtra = await fetchManaPoolDepthAndSales(parsed.slug, forceRefresh);
    return {
      status: 'mp_not_in_export',
      sourceSite: 'manapool',
      slug: parsed.slug,
      manapool: { url: parsed.canonicalUrl },
      manapoolDepth: mpExtra.depth,
      manapoolSales: mpExtra.recentSales,
      manapoolSealedId: mpExtra.sealedMtgjsonId ?? mpExtra.depth?.sealedMtgjsonId ?? null,
      tcgplayer: null,
      tcgplayerDepth: null,
      sellerInventory: {
        tcgplayer: null,
        manapool: mpExtra.sellerInventory ?? null,
      },
      fallbackUrls: {
        tcgplayer: buildTcgSearchUrlFromSlug(parsed.slug),
      },
      catalogAsOf: catalog.asOf,
      fetchedAt: Date.now(),
    };
  }

  const mpData = normalizeManaPoolItem(mpRaw);
  const mpSlug = mpData?.url ? normalizeMpSlug(mpData.url) : parsed.slug;
  let tcgData = null;
  let tcgDepth = null;
  let tcgInv = null;
  let mpDepth = null;
  let mpSales = null;
  let mpInv = null;
  let mpSealedId = null;
  let tcgError = null;

  const [mpExtraRes, detailsRes, depthRes, tcgInvRes] = await Promise.allSettled([
    mpSlug
      ? fetchManaPoolDepthAndSales(mpSlug, forceRefresh)
      : Promise.resolve({ depth: null, recentSales: null, sellerInventory: null, sealedMtgjsonId: null }),
    mpData.tcgplayerId ? fetchTcgplayerDetails(mpData.tcgplayerId, forceRefresh) : Promise.resolve(null),
    mpData.tcgplayerId ? fetchTcgplayerDepth(mpData.tcgplayerId, forceRefresh) : Promise.resolve(null),
    mpData.tcgplayerId ? fetchTcgplayerSellerInventory(mpData.tcgplayerId, forceRefresh) : Promise.resolve(null),
  ]);

  if (mpExtraRes.status === 'fulfilled') {
    mpDepth = mpExtraRes.value?.depth ?? null;
    mpSales = mpExtraRes.value?.recentSales ?? null;
    mpInv = mpExtraRes.value?.sellerInventory ?? null;
    mpSealedId = mpExtraRes.value?.sealedMtgjsonId ?? mpDepth?.sealedMtgjsonId ?? null;
  }

  if (detailsRes.status === 'fulfilled') {
    tcgData = detailsRes.value;
  } else {
    tcgError = detailsRes.reason?.message || 'Failed to fetch TCGplayer details';
  }

  if (depthRes.status === 'fulfilled') {
    tcgDepth = depthRes.value;
  }

  if (tcgInvRes.status === 'fulfilled') {
    tcgInv = tcgInvRes.value;
  }

  return {
    status: tcgData ? 'ok' : 'tcg_missing',
    sourceSite: 'manapool',
    productName: tcgData?.name || mpData.name || parsed.slug,
    setCode: mpData.setCode || tcgData?.setCode || null,
    setName: tcgData?.setName || null,
    tcgplayer: tcgData,
    manapool: mpData,
    manapoolDepth: mpDepth,
    manapoolSales: mpSales,
    manapoolSealedId: mpSealedId,
    tcgplayerDepth: tcgDepth,
    sellerInventory: {
      tcgplayer: tcgInv,
      manapool: mpInv,
    },
    tcgError,
    fallbackUrls: {
      tcgplayer: mpData.tcgplayerId
        ? `https://www.tcgplayer.com/product/${mpData.tcgplayerId}`
        : buildTcgSearchUrlFromSlug(parsed.slug),
    },
    catalogAsOf: catalog.asOf,
    fetchedAt: Date.now(),
  };
}

let ebayTokenState = {
  clientId: null,
  accessToken: null,
  expiresAt: 0,
};

let ckCatalogState = {
  fetchedAt: 0,
  meta: null,
  data: [],
};
let inflightCkCatalogPromise = null;

async function getSourcingSettings() {
  try {
    const stored = await chrome.storage.local.get(SOURCING_SETTINGS_KEY);
    const savedObj = stored?.[SOURCING_SETTINGS_KEY];
    return {
      stores: mergeStoreSettings(savedObj?.stores),
      ebay: mergeEbaySettings(savedObj?.ebay),
      serpapi: mergeSerpApiSettings(savedObj?.serpapi),
      direct: mergeDirectPortalSettings(savedObj?.direct),
    };
  } catch {
    return {
      stores: mergeStoreSettings(DEFAULT_SHOPIFY_STORES),
      ebay: mergeEbaySettings(DEFAULT_EBAY_CONFIG),
      serpapi: mergeSerpApiSettings(DEFAULT_SERPAPI_CONFIG),
      direct: mergeDirectPortalSettings(DEFAULT_DIRECT_PORTALS),
    };
  }
}

async function saveSourcingSettings(payload) {
  let nextStores;
  let nextEbay;
  let nextSerpApi;
  let nextDirect;

  const existing = await getSourcingSettings();
  if (Array.isArray(payload)) {
    nextStores = mergeStoreSettings(payload);
    nextEbay = existing.ebay;
    nextSerpApi = existing.serpapi;
    nextDirect = existing.direct;
  } else {
    nextStores = mergeStoreSettings(payload?.stores ?? existing.stores);
    nextEbay = mergeEbaySettings(payload?.ebay ?? existing.ebay);
    nextSerpApi = mergeSerpApiSettings(payload?.serpapi ?? existing.serpapi);
    nextDirect = mergeDirectPortalSettings(payload?.direct ?? existing.direct);
  }

  await chrome.storage.local.set({
    [SOURCING_SETTINGS_KEY]: {
      stores: nextStores,
      ebay: nextEbay,
      serpapi: nextSerpApi,
      direct: nextDirect,
    },
    [SERPAPI_CACHE_KEY]: {},
  });
  if (ebayTokenState.clientId && ebayTokenState.clientId !== nextEbay.clientId) {
    ebayTokenState = { clientId: null, accessToken: null, expiresAt: 0 };
  }
  sourcingCache.clear();
  return { stores: nextStores, ebay: nextEbay, serpapi: nextSerpApi, direct: nextDirect };
}

async function getEbayAccessToken(ebayConfig) {
  const { clientId, clientSecret } = ebayConfig || {};
  if (!clientId || !clientSecret) {
    throw new Error('Missing eBay credentials');
  }

  if (
    ebayTokenState.clientId === clientId &&
    ebayTokenState.accessToken &&
    Date.now() < ebayTokenState.expiresAt - 60_000
  ) {
    return ebayTokenState.accessToken;
  }

  const basicAuth = btoa(`${clientId}:${clientSecret}`);
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(SHOPIFY_FETCH_TIMEOUT_MS)
      : undefined;

  const res = await fetchWithTimeout('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=https%3A%2F%2Fapi.ebay.com%2Foauth%2Fapi_scope',
    ...(signal ? { signal } : {}),
  });

  if (!res.ok) {
    throw new Error(`eBay OAuth HTTP ${res.status}`);
  }

  const data = await res.json();
  const accessToken = typeof data?.access_token === 'string' ? data.access_token : '';
  const expiresInSec = Number(data?.expires_in) || 7200;
  if (!accessToken) {
    throw new Error('eBay OAuth missing access_token');
  }

  ebayTokenState = {
    clientId,
    accessToken,
    expiresAt: Date.now() + expiresInSec * 1000,
  };
  return accessToken;
}

async function fetchEbayOffers(ebayConfig, productName) {
  if (!ebayConfig?.enabled || !ebayConfig?.clientId || !ebayConfig?.clientSecret) {
    return { offers: [], error: null, checked: false };
  }

  const query = buildShopifySearchQuery(productName);
  if (!query) {
    return { offers: [], error: null, checked: false };
  }

  try {
    const token = await getEbayAccessToken(ebayConfig);
    const url =
      'https://api.ebay.com/buy/browse/v1/item_summary/search' +
      `?q=${encodeURIComponent(query)}` +
      '&filter=buyingOptions:{FIXED_PRICE},itemLocationCountry:US,priceCurrency:USD' +
      '&sort=price&limit=25';

    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(SHOPIFY_FETCH_TIMEOUT_MS)
        : undefined;

    const res = await fetchWithTimeout(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
        Accept: 'application/json',
      },
      ...(signal ? { signal } : {}),
    });

    if (!res.ok) {
      return { offers: [], error: `HTTP ${res.status}`, checked: true };
    }

    const payload = await res.json();
    const summaries = Array.isArray(payload?.itemSummaries) ? payload.itemSummaries : [];
    const offers = [];
    for (const item of summaries) {
      const normalized = normalizeEbayItem(item, productName, ebayConfig);
      if (normalized) offers.push(normalized);
    }

    return { offers, error: null, checked: true };
  } catch (err) {
    return { offers: [], error: err?.message || 'eBay request failed', checked: true };
  }
}

async function fetchShopifyStoreOffers(store, productName) {
  const query = buildShopifySearchQuery(productName);
  if (!query) {
    return { offers: [], error: null };
  }

  const url =
    `https://${store.domain}/search/suggest.json` +
    `?q=${encodeURIComponent(query)}` +
    `&resources[type]=product&resources[limit]=8&resources[options][unavailable_products]=hide`;

  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(SHOPIFY_FETCH_TIMEOUT_MS)
      : undefined;

  try {
    const res = await fetchWithTimeout(url, {
      headers: { Accept: 'application/json' },
      ...(signal ? { signal } : {}),
    });

    if (!res.ok) {
      return { offers: [], error: `HTTP ${res.status}` };
    }

    const payload = await res.json();
    const products = payload?.resources?.results?.products;
    if (!Array.isArray(products)) {
      return { offers: [], error: null };
    }

    const offers = [];
    for (const item of products) {
      const normalized = normalizeShopifySuggestItem(item, store, productName);
      if (normalized) offers.push(normalized);
    }

    return { offers, error: null };
  } catch (err) {
    return { offers: [], error: err?.message || 'Request failed' };
  }
}

function buildSerpCacheKey(productName, serpConfig) {
  const merchants = Array.isArray(serpConfig?.trustedMerchants)
    ? serpConfig.trustedMerchants.map((s) => String(s).trim().toLowerCase()).sort().join(';')
    : '';
  return `${String(productName || '').trim().toLowerCase()}|${merchants}`;
}

async function getCachedSerpApiOffers(cacheKey) {
  try {
    const stored = await chrome.storage.local.get(SERPAPI_CACHE_KEY);
    const map = stored?.[SERPAPI_CACHE_KEY];
    const entry = map && typeof map === 'object' ? map[cacheKey] : null;
    if (!entry || !Array.isArray(entry.offers) || !entry.fetchedAt) return null;
    if (Date.now() - entry.fetchedAt >= SERPAPI_CACHE_TTL_MS) return null;
    return entry;
  } catch {
    return null;
  }
}

async function setCachedSerpApiOffers(cacheKey, offers) {
  try {
    const stored = await chrome.storage.local.get(SERPAPI_CACHE_KEY);
    const existing = stored?.[SERPAPI_CACHE_KEY];
    const now = Date.now();
    const next = {};
    if (existing && typeof existing === 'object') {
      for (const [k, v] of Object.entries(existing)) {
        if (v && typeof v === 'object' && v.fetchedAt && now - v.fetchedAt < SERPAPI_CACHE_TTL_MS) {
          next[k] = v;
        }
      }
    }
    delete next[cacheKey];
    const keys = Object.keys(next);
    while (keys.length >= SERPAPI_MAX_CACHE_ENTRIES) {
      const oldest = keys.shift();
      if (oldest) delete next[oldest];
    }
    next[cacheKey] = { offers, fetchedAt: now };
    await chrome.storage.local.set({ [SERPAPI_CACHE_KEY]: next });
  } catch {
    // Ignore storage write errors
  }
}

async function fetchSerpApiOffers(serpConfig, productName) {
  if (!serpConfig?.enabled || !serpConfig?.apiKey) {
    return { offers: [], error: null };
  }

  const query = buildShopifySearchQuery(productName);
  if (!query) {
    return { offers: [], error: null };
  }

  const url =
    'https://serpapi.com/search.json' +
    `?engine=google_shopping&q=${encodeURIComponent(query)}` +
    `&gl=us&hl=en&num=20&api_key=${encodeURIComponent(serpConfig.apiKey)}`;

  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(SERPAPI_FETCH_TIMEOUT_MS)
      : undefined;

  try {
    const res = await fetchWithTimeout(url, {
      headers: { Accept: 'application/json' },
      ...(signal ? { signal } : {}),
    });

    if (!res.ok) {
      return { offers: [], error: `SerpApi HTTP ${res.status}` };
    }

    const payload = await res.json();
    const results = Array.isArray(payload?.shopping_results) ? payload.shopping_results : [];
    const offers = [];
    for (const item of results) {
      const normalized = normalizeSerpApiShoppingItem(item, productName, serpConfig);
      if (normalized) offers.push(normalized);
    }

    return { offers, error: null };
  } catch (err) {
    return { offers: [], error: err?.message || 'SerpApi request failed' };
  }
}

async function ensureCardKingdomCatalog(forceRefresh = false) {
  if (ckCatalogState.data.length === 0) {
    try {
      const stored = await chrome.storage.local.get(CK_CACHE_KEY);
      const cached = stored?.[CK_CACHE_KEY];
      if (cached && Array.isArray(cached.data) && cached.data.length > 0) {
        ckCatalogState = {
          fetchedAt: cached.fetchedAt || 0,
          meta: cached.meta || null,
          data: cached.data,
        };
      }
    } catch {
      // Ignore storage read error
    }
  }

  const isFresh =
    ckCatalogState.data.length > 0 &&
    Date.now() - ckCatalogState.fetchedAt < CK_CACHE_TTL_MS;

  if (isFresh && !forceRefresh) {
    return ckCatalogState;
  }

  if (inflightCkCatalogPromise) {
    return inflightCkCatalogPromise;
  }

  inflightCkCatalogPromise = (async () => {
    try {
      const signal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(SHOPIFY_FETCH_TIMEOUT_MS)
          : undefined;
      const res = await fetchWithTimeout(CK_SEALED_URL, {
        headers: { Accept: 'application/json' },
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        return ckCatalogState;
      }
      const payload = await res.json();
      const data = Array.isArray(payload?.data) ? payload.data : [];
      if (data.length > 0) {
        const fetchedAt = Date.now();
        ckCatalogState = {
          fetchedAt,
          meta: payload?.meta || null,
          data,
        };
        await chrome.storage.local.set({ [CK_CACHE_KEY]: ckCatalogState });
      }
      return ckCatalogState;
    } catch {
      return ckCatalogState;
    } finally {
      inflightCkCatalogPromise = null;
    }
  })();

  return inflightCkCatalogPromise;
}

async function fetchCardKingdomOffers(portalConfig, productName, forceRefresh = false) {
  if (!portalConfig?.enabled) {
    return { offers: [], error: null, checked: false };
  }
  try {
    const catalog = await ensureCardKingdomCatalog(forceRefresh);
    const offers = normalizeCardKingdomSealedCatalog(catalog, productName, portalConfig);
    return { offers, error: null, checked: true };
  } catch {
    return { offers: [], error: null, checked: true };
  }
}

async function fetchForgeAndFireOffers(portalConfig, productName) {
  if (!portalConfig?.enabled) {
    return { offers: [], error: null, checked: false };
  }
  const query = buildShopifySearchQuery(productName);
  if (!query) {
    return { offers: [], error: null, checked: false };
  }
  const url = `https://forgeandfiregaming.com/search.php?search_query=${encodeURIComponent(query)}`;
  try {
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(SHOPIFY_FETCH_TIMEOUT_MS)
        : undefined;
    const res = await fetchWithTimeout(url, {
      credentials: 'include',
      headers: { Accept: 'text/html,application/xhtml+xml' },
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      return { offers: [], error: null, checked: true };
    }
    const html = await res.text();
    const offers = parseBigCommerceSearchHtml(
      html,
      'https://forgeandfiregaming.com',
      productName,
      portalConfig
    );
    return { offers, error: null, checked: true };
  } catch {
    // Degrade silently on network/Cloudflare errors
    return { offers: [], error: null, checked: true };
  }
}

async function getSourcingOffers({
  productName,
  referenceLow = null,
  forceRefresh = false,
  runSerpApi = false,
} = {}) {
  const cleanName = typeof productName === 'string' ? productName.trim() : '';
  if (!cleanName) {
    return {
      productName: '',
      referenceLow: null,
      offers: [],
      totalMatches: 0,
      checkedCount: 0,
      ebayChecked: false,
      serpapiConfigured: false,
      serpapiScanned: false,
      serpapiError: null,
      failedStores: [],
      fetchedAt: Date.now(),
    };
  }

  const { stores, ebay, serpapi, direct } = await getSourcingSettings();
  const enabledStores = stores.filter((s) => s.enabled !== false);
  const storeSig = enabledStores
    .map((s) => `${s.domain}:${s.freeShipThreshold}:${s.flatShipping}:${s.currency}`)
    .sort()
    .join(',');
  const ebayReady = Boolean(ebay?.enabled && ebay?.clientId && ebay?.clientSecret);
  const ebaySig = ebayReady
    ? `ebay:1:${ebay.minFeedbackPct}:${ebay.minFeedbackScore}:${ebay.requireTopRated}:${(ebay.pastSellers || []).join(';')}`
    : 'ebay:0';
  const directCk = direct?.cardKingdom || DEFAULT_DIRECT_PORTALS.cardKingdom;
  const directFf = direct?.forgeAndFire || DEFAULT_DIRECT_PORTALS.forgeAndFire;
  const directSig = `ck:${directCk.enabled ? 1 : 0}:${directCk.freeShipThreshold}:${directCk.flatShipping}|ff:${directFf.enabled ? 1 : 0}:${directFf.freeShipThreshold}:${directFf.flatShipping}`;
  const cacheKey = `${cleanName.toLowerCase()}|${storeSig}|${ebaySig}|${directSig}`;

  let rawResult = forceRefresh ? undefined : sourcingCache.get(cacheKey);
  if (!rawResult) {
    rawResult = await dedupeInflight(inflightRequests.sourcing, cacheKey, async () => {
      const [shopifySettled, ebayRes, ckRes, ffRes] = await Promise.all([
        Promise.allSettled(enabledStores.map((store) => fetchShopifyStoreOffers(store, cleanName))),
        fetchEbayOffers(ebay, cleanName),
        fetchCardKingdomOffers(directCk, cleanName, forceRefresh),
        fetchForgeAndFireOffers(directFf, cleanName),
      ]);

      const collected = [];
      const failedStores = [];
      shopifySettled.forEach((entry, idx) => {
        const store = enabledStores[idx];
        if (entry.status === 'fulfilled') {
          if (Array.isArray(entry.value?.offers)) {
            collected.push(...entry.value.offers);
          }
          if (entry.value?.error) {
            failedStores.push(store.name);
          }
        } else {
          failedStores.push(store.name);
        }
      });

      if (ebayRes?.checked) {
        if (Array.isArray(ebayRes.offers)) {
          collected.push(...ebayRes.offers);
        }
        if (ebayRes.error) {
          failedStores.push('eBay');
        }
      }

      if (ckRes?.checked && Array.isArray(ckRes.offers)) {
        collected.push(...ckRes.offers);
      }

      if (ffRes?.checked && Array.isArray(ffRes.offers)) {
        collected.push(...ffRes.offers);
      }

      const directCount = (directCk.enabled ? 1 : 0) + (directFf.enabled ? 1 : 0);
      const result = {
        offers: collected,
        checkedCount: enabledStores.length + directCount,
        ebayChecked: Boolean(ebayRes?.checked),
        failedStores,
        fetchedAt: Date.now(),
      };
      sourcingCache.set(cacheKey, result);
      return result;
    });
  }

  const serpapiConfigured = Boolean(serpapi?.enabled && serpapi?.apiKey);
  let serpapiOffers = [];
  let serpapiScanned = false;
  let serpapiError = null;
  let failedStores = Array.isArray(rawResult.failedStores) ? rawResult.failedStores.slice() : [];

  if (serpapiConfigured) {
    const serpKey = buildSerpCacheKey(cleanName, serpapi);
    if (runSerpApi) {
      const serpRes = await fetchSerpApiOffers(serpApiConfigSafe(serpapi), cleanName);
      if (serpRes.error) {
        serpapiError = serpRes.error;
        failedStores.push('SerpApi');
      } else {
        serpapiOffers = serpRes.offers;
        serpapiScanned = true;
        await setCachedSerpApiOffers(serpKey, serpapiOffers);
      }
    } else {
      const cachedSerp = await getCachedSerpApiOffers(serpKey);
      if (cachedSerp) {
        serpapiOffers = cachedSerp.offers;
        serpapiScanned = true;
      }
    }
  }

  const mergedOffers = serpapiOffers.length > 0
    ? [...rawResult.offers, ...serpapiOffers]
    : rawResult.offers;
  const annotated = sortAndAnnotateOffers(mergedOffers, referenceLow);

  return {
    productName: cleanName,
    referenceLow:
      Number.isFinite(Number(referenceLow)) && Number(referenceLow) > 0
        ? Number(referenceLow)
        : null,
    offers: selectTopCheaperOffers(annotated, 2),
    totalMatches: annotated.length,
    checkedCount: rawResult.checkedCount,
    ebayChecked: Boolean(rawResult.ebayChecked),
    serpapiConfigured,
    serpapiScanned,
    serpapiError,
    failedStores,
    fetchedAt: rawResult.fetchedAt,
  };
}

function serpApiConfigSafe(cfg) {
  return mergeSerpApiSettings(cfg);
}

if (typeof chrome !== 'undefined' && chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message) return false;

    if (message.type === 'GET_COMPARISON') {
      getComparison(message.url, Boolean(message.forceRefresh))
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Unexpected error' }));
      return true; // keep message channel open for async response
    }

    if (message.type === 'GET_HISTORY') {
      getPriceHistory({
        tcgplayerId: message.tcgplayerId ?? null,
        sealedMtgjsonId: message.sealedMtgjsonId ?? null,
        windowKey: message.windowKey || '1M',
        forceRefresh: Boolean(message.forceRefresh),
      })
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Unexpected error' }));
      return true;
    }

    if (message.type === 'GET_SOURCING') {
      getSourcingOffers({
        productName: message.productName || '',
        referenceLow: message.referenceLow ?? null,
        forceRefresh: Boolean(message.forceRefresh),
        runSerpApi: false,
      })
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Unexpected error' }));
      return true;
    }

    if (message.type === 'SCAN_SERPAPI') {
      getSourcingOffers({
        productName: message.productName || '',
        referenceLow: message.referenceLow ?? null,
        forceRefresh: false,
        runSerpApi: true,
      })
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Unexpected error' }));
      return true;
    }

    if (message.type === 'GET_SOURCING_SETTINGS') {
      getSourcingSettings()
        .then(({ stores, ebay, serpapi, direct }) =>
          sendResponse({ ok: true, stores, ebay, serpapi, direct })
        )
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Unexpected error' }));
      return true;
    }

    if (message.type === 'SAVE_SOURCING_SETTINGS') {
      const payload =
        message.ebay !== undefined || message.serpapi !== undefined || message.direct !== undefined
          ? { stores: message.stores, ebay: message.ebay, serpapi: message.serpapi, direct: message.direct }
          : message.stores;
      saveSourcingSettings(payload)
        .then(({ stores, ebay, serpapi, direct }) =>
          sendResponse({ ok: true, stores, ebay, serpapi, direct })
        )
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Unexpected error' }));
      return true;
    }

    return false;
  });
}

function notifyActiveTabChanged(url, windowId = null) {
  chrome.runtime
    .sendMessage({ type: 'ACTIVE_TAB_CHANGED', url: url || '', windowId: windowId ?? null })
    .catch(() => {
      // Side panel may be closed; ignore missing receiver error
    });
}

if (typeof chrome !== 'undefined' && chrome?.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener(async ({ tabId }) => {
    try {
      const tab = await chrome.tabs.get(tabId);
      notifyActiveTabChanged(tab?.url || '', tab?.windowId ?? null);
    } catch {
      // Tab may have closed before query completed
    }
  });
}

if (typeof chrome !== 'undefined' && chrome?.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (!tab?.active) return;
    if (changeInfo.url || changeInfo.status === 'complete') {
      notifyActiveTabChanged(changeInfo.url ?? tab.url ?? '', tab.windowId ?? null);
    }
  });
}

function resetCachesForTesting() {
  catalogState = {
    fetchedAt: 0,
    asOf: null,
    etag: null,
    items: [],
    byTcgId: new Map(),
    bySlug: new Map(),
  };
  inflightCatalogPromise = null;
  ckCatalogState = {
    fetchedAt: 0,
    meta: null,
    data: [],
  };
  inflightCkCatalogPromise = null;
  tcgCache.clear();
  mpDepthCache.clear();
  mpSalesCache.clear();
  tcgListingsCache.clear();
  tcgSalesCache.clear();
  tcgInventoryCache.clear();
  tcgHistoryCache.clear();
  mpRawHistoryCache.clear();
  sourcingCache.clear();
  ebayTokenState = { clientId: null, accessToken: null, expiresAt: 0 };
  inflightRequests.tcgDetails.clear();
  inflightRequests.tcgListings.clear();
  inflightRequests.tcgSales.clear();
  inflightRequests.tcgInventory.clear();
  inflightRequests.tcgHistory.clear();
  inflightRequests.mpDepth.clear();
  inflightRequests.mpSales.clear();
  inflightRequests.mpHistory.clear();
  inflightRequests.sourcing.clear();
}

export {
  TtlCache,
  rebuildIndexes,
  ensureManaPoolCatalog,
  fetchTcgplayerDepth,
  getPriceHistory,
  getComparison,
  getSourcingOffers,
  getSourcingSettings,
  saveSourcingSettings,
  resetCachesForTesting,
};
