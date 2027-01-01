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
  buildCardKingdomCatalogIndex,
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
const SHOPIFY_FETCH_TIMEOUT_MS = 3_500; // 3.5 seconds per store
const CK_FETCH_TIMEOUT_MS = 6_000; // 6 seconds for full Card Kingdom catalog
const SERPAPI_FETCH_TIMEOUT_MS = 8_000; // 8 seconds
const SOURCING_SOFT_DEADLINE_MS = 1_200; // 1.2s soft deadline for interim Buy Elsewhere deals
const STORE_FAILURE_THRESHOLD = 2;
const STORE_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes
const MP_SLUG_ID_MAX_ENTRIES = 500;
const DEFAULT_CACHE_MAX_ENTRIES = 100;
const SESSION_CACHE_KEY = 'hotSessionCache';
const SESSION_MAX_ENTRIES = 25;
const TCG_SIGNED_OUT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const SESSION_PERSIST_DEBOUNCE_MS = 25;
const CATALOG_PREWARM_ALARM = 'prewarm-catalogs';
const CATALOG_PREWARM_PERIOD_MINUTES = 10;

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

  serialize(maxEntries = SESSION_MAX_ENTRIES) {
    const now = Date.now();
    const entries = [];
    for (const [key, entry] of this.map.entries()) {
      if (!entry || now - entry.fetchedAt >= this.ttlMs) continue;
      entries.push([key, entry.fetchedAt, entry.data]);
    }
    if (entries.length > maxEntries) {
      return entries.slice(entries.length - maxEntries);
    }
    return entries;
  }

  hydrate(entries) {
    if (!Array.isArray(entries)) return;
    const now = Date.now();
    for (const row of entries) {
      if (!Array.isArray(row) || row.length < 3) continue;
      const [key, fetchedAt, data] = row;
      if (typeof fetchedAt !== 'number' || now - fetchedAt >= this.ttlMs) continue;
      if (this.map.has(key)) continue;
      while (this.map.size >= this.maxEntries) {
        const oldestKey = this.map.keys().next().value;
        if (oldestKey === undefined) break;
        this.map.delete(oldestKey);
      }
      this.map.set(key, { fetchedAt, data });
    }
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
  comparison: new Map(),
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

const mpSlugToSealedId = new Map(); // slug -> sealedMtgjsonId
const sourcingInflightState = new Map(); // cacheKey -> { collected, failedStores, ebayChecked }
const storeHealth = new Map(); // storeKey -> { failures: number, cooldownUntil: number }
const activeSidepanelPorts = new Set();

function recordMpSlugSealedId(slug, sealedMtgjsonId) {
  if (!slug || !sealedMtgjsonId) return;
  if (mpSlugToSealedId.has(slug)) {
    mpSlugToSealedId.delete(slug);
  }
  while (mpSlugToSealedId.size >= MP_SLUG_ID_MAX_ENTRIES) {
    const oldestKey = mpSlugToSealedId.keys().next().value;
    if (oldestKey === undefined) break;
    mpSlugToSealedId.delete(oldestKey);
  }
  mpSlugToSealedId.set(slug, sealedMtgjsonId);
}

function isStoreInCooldown(storeKey, forceRefresh = false) {
  if (forceRefresh || !storeKey) return false;
  const entry = storeHealth.get(storeKey);
  if (!entry) return false;
  if (entry.cooldownUntil && Date.now() < entry.cooldownUntil) {
    return true;
  }
  if (entry.cooldownUntil && Date.now() >= entry.cooldownUntil) {
    entry.cooldownUntil = 0;
  }
  return false;
}

function recordStoreOutcome(storeKey, ok) {
  if (!storeKey) return;
  if (ok) {
    if (storeHealth.delete(storeKey)) {
      scheduleSessionPersist();
    }
    return;
  }
  const prev = storeHealth.get(storeKey) || { failures: 0, cooldownUntil: 0 };
  const failures = prev.failures + 1;
  const cooldownUntil = failures >= STORE_FAILURE_THRESHOLD ? Date.now() + STORE_COOLDOWN_MS : 0;
  storeHealth.set(storeKey, { failures, cooldownUntil });
  scheduleSessionPersist();
}

let tcgSignedOutUntil = 0;
let sourcingSettingsCache = null;
let sessionHydrated = false;
let sessionHydrationPromise = null;
let sessionPersistTimer = null;
let sessionPersistPromise = null;
const lastNotifiedByWindow = new Map();

function urlIdentity(url) {
  return parseProductUrl(url).canonicalUrl || (url || '');
}

function hasSessionStorage() {
  return (
    typeof chrome !== 'undefined' &&
    typeof chrome?.storage?.session?.get === 'function' &&
    typeof chrome?.storage?.session?.set === 'function'
  );
}

async function ensureSessionHydrated() {
  if (sessionHydrated || !hasSessionStorage()) {
    sessionHydrated = true;
    return;
  }
  if (sessionHydrationPromise) {
    return sessionHydrationPromise;
  }
  sessionHydrationPromise = (async () => {
    try {
      const stored = await chrome.storage.session.get(SESSION_CACHE_KEY);
      const snap = stored?.[SESSION_CACHE_KEY];
      if (snap && typeof snap === 'object') {
        tcgCache.hydrate(snap.tcgCache);
        mpDepthCache.hydrate(snap.mpDepthCache);
        mpSalesCache.hydrate(snap.mpSalesCache);
        tcgListingsCache.hydrate(snap.tcgListingsCache);
        tcgSalesCache.hydrate(snap.tcgSalesCache);
        tcgInventoryCache.hydrate(snap.tcgInventoryCache);
        tcgHistoryCache.hydrate(snap.tcgHistoryCache);
        mpRawHistoryCache.hydrate(snap.mpRawHistoryCache);
        sourcingCache.hydrate(snap.sourcingCache);
        if (Array.isArray(snap.mpSlugToSealedId)) {
          for (const row of snap.mpSlugToSealedId) {
            if (Array.isArray(row) && row.length === 2 && row[0] && row[1]) {
              recordMpSlugSealedId(String(row[0]), String(row[1]));
            }
          }
        }
        if (Array.isArray(snap.storeHealth)) {
          const now = Date.now();
          for (const row of snap.storeHealth) {
            if (!Array.isArray(row) || row.length < 2) continue;
            const [key, entry] = row;
            if (!key || !entry || typeof entry !== 'object') continue;
            const cooldownUntil = Number(entry.cooldownUntil) || 0;
            const failures = Number(entry.failures) || 0;
            if (cooldownUntil > now || failures > 0) {
              storeHealth.set(String(key), { failures, cooldownUntil: cooldownUntil > now ? cooldownUntil : 0 });
            }
          }
        }
        if (
          snap.ebayTokenState &&
          typeof snap.ebayTokenState.accessToken === 'string' &&
          typeof snap.ebayTokenState.expiresAt === 'number' &&
          Date.now() < snap.ebayTokenState.expiresAt - 60_000
        ) {
          ebayTokenState = {
            clientId: snap.ebayTokenState.clientId || null,
            accessToken: snap.ebayTokenState.accessToken,
            expiresAt: snap.ebayTokenState.expiresAt,
          };
        }
        if (typeof snap.tcgSignedOutUntil === 'number' && Date.now() < snap.tcgSignedOutUntil) {
          tcgSignedOutUntil = snap.tcgSignedOutUntil;
        }
      }
    } catch {
      // Ignore session storage errors and proceed with cold memory caches
    } finally {
      sessionHydrated = true;
      sessionHydrationPromise = null;
    }
  })();
  return sessionHydrationPromise;
}

async function persistSessionNow() {
  if (!hasSessionStorage()) return;
  try {
    const now = Date.now();
    const healthEntries = [];
    for (const [k, v] of storeHealth.entries()) {
      if (v && (v.cooldownUntil > now || v.failures > 0)) {
        healthEntries.push([k, v]);
      }
    }
    const payload = {
      tcgCache: tcgCache.serialize(SESSION_MAX_ENTRIES),
      mpDepthCache: mpDepthCache.serialize(SESSION_MAX_ENTRIES),
      mpSalesCache: mpSalesCache.serialize(SESSION_MAX_ENTRIES),
      tcgListingsCache: tcgListingsCache.serialize(SESSION_MAX_ENTRIES),
      tcgSalesCache: tcgSalesCache.serialize(SESSION_MAX_ENTRIES),
      tcgInventoryCache: tcgInventoryCache.serialize(SESSION_MAX_ENTRIES),
      tcgHistoryCache: tcgHistoryCache.serialize(SESSION_MAX_ENTRIES),
      mpRawHistoryCache: mpRawHistoryCache.serialize(SESSION_MAX_ENTRIES),
      sourcingCache: sourcingCache.serialize(SESSION_MAX_ENTRIES),
      mpSlugToSealedId: Array.from(mpSlugToSealedId.entries()),
      storeHealth: healthEntries,
      ebayTokenState:
        ebayTokenState.accessToken && Date.now() < ebayTokenState.expiresAt - 60_000
          ? ebayTokenState
          : { clientId: null, accessToken: null, expiresAt: 0 },
      tcgSignedOutUntil: Date.now() < tcgSignedOutUntil ? tcgSignedOutUntil : 0,
    };
    await chrome.storage.session.set({ [SESSION_CACHE_KEY]: payload });
  } catch {
    // Ignore session storage quota/write errors
  }
}

function scheduleSessionPersist() {
  if (!hasSessionStorage()) return;
  if (sessionPersistTimer != null) return;
  sessionPersistTimer = setTimeout(() => {
    sessionPersistTimer = null;
    sessionPersistPromise = persistSessionNow().finally(() => {
      sessionPersistPromise = null;
    });
  }, SESSION_PERSIST_DEBOUNCE_MS);
  sessionPersistTimer.unref?.();
}

async function flushSessionPersistForTesting() {
  if (sessionPersistTimer != null) {
    clearTimeout(sessionPersistTimer);
    sessionPersistTimer = null;
    await persistSessionNow();
    return;
  }
  if (sessionPersistPromise) {
    await sessionPersistPromise;
  }
}

if (typeof chrome !== 'undefined' && chrome?.storage?.onChanged?.addListener) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes && SOURCING_SETTINGS_KEY in changes) {
      sourcingSettingsCache = null;
      sourcingCache.clear();
    }
  });
}

function configureSidePanel() {
  if (typeof chrome !== 'undefined' && chrome?.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}

function scheduleCatalogPrewarmAlarm() {
  if (typeof chrome !== 'undefined' && chrome?.alarms?.create) {
    try {
      chrome.alarms.create(CATALOG_PREWARM_ALARM, {
        periodInMinutes: CATALOG_PREWARM_PERIOD_MINUTES,
      });
    } catch {
      // Ignore environments where alarms API is unavailable
    }
  }
}

async function prewarmCatalogs({ force = false } = {}) {
  await Promise.allSettled([
    ensureManaPoolCatalog(force),
    ensureCardKingdomCatalog(force),
  ]);
}

if (typeof chrome !== 'undefined' && chrome?.alarms?.onAlarm?.addListener) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name === CATALOG_PREWARM_ALARM) {
      prewarmCatalogs({ force: false }).catch(() => {});
    }
  });
}

if (typeof chrome !== 'undefined' && chrome?.runtime?.onInstalled) {
  configureSidePanel();
  scheduleCatalogPrewarmAlarm();
  chrome.runtime.onInstalled.addListener(() => {
    configureSidePanel();
    scheduleCatalogPrewarmAlarm();
  });
  chrome.runtime.onStartup?.addListener(() => {
    configureSidePanel();
    scheduleCatalogPrewarmAlarm();
    prewarmCatalogs({ force: false }).catch(() => {});
  });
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

function startManaPoolCatalogFetch(forceRefresh = false) {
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

async function ensureManaPoolCatalog(forceRefresh = false) {
  await hydrateCatalogFromStorage();

  const hasItems = catalogState.items.length > 0;
  const isFresh = hasItems && Date.now() - catalogState.fetchedAt < MP_CACHE_TTL_MS;

  if (isFresh && !forceRefresh) {
    return catalogState;
  }

  if (hasItems && !forceRefresh) {
    // Stale-while-revalidate: serve cached catalog immediately and refresh asynchronously
    startManaPoolCatalogFetch(false).catch(() => {});
    return catalogState;
  }

  return startManaPoolCatalogFetch(forceRefresh);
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
    scheduleSessionPersist();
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
      scheduleSessionPersist();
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
      const { depth, sealedMtgjsonId, session } = parseManaPoolPageData(text);
      const sellerInventory = extractManaPoolSellerInventory(session, depth, sealedMtgjsonId);
      const payload = { depth, sealedMtgjsonId, sellerInventory };
      if (sealedMtgjsonId) {
        recordMpSlugSealedId(slug, sealedMtgjsonId);
      }
      if (depth || sealedMtgjsonId || sellerInventory) {
        mpDepthCache.set(slug, payload);
        scheduleSessionPersist();
      }
      return payload;
    } catch {
      return { depth: null, sealedMtgjsonId: null, sellerInventory: null };
    }
  });
}

async function fetchManaPoolDepthAndSales(slug, forceRefresh = false, options = {}) {
  if (!slug) return { depth: null, recentSales: null, sellerInventory: null, sealedMtgjsonId: null };
  const prefetchHistory = Boolean(options?.prefetchHistory);
  const knownSealedId = mpSlugToSealedId.get(slug) || null;
  const depthPromise = fetchManaPoolDepth(slug, forceRefresh);
  const parallelSalesPromise = knownSealedId
    ? fetchManaPoolRecentSales(knownSealedId, forceRefresh)
    : null;
  if (prefetchHistory && knownSealedId) {
    fetchManaPoolHistory(knownSealedId, '1M', forceRefresh).catch(() => null);
  }

  const { depth, sealedMtgjsonId, sellerInventory } = await depthPromise;
  let recentSales = null;
  if (sealedMtgjsonId) {
    if (prefetchHistory && sealedMtgjsonId !== knownSealedId) {
      fetchManaPoolHistory(sealedMtgjsonId, '1M', forceRefresh).catch(() => null);
    }
    if (parallelSalesPromise && sealedMtgjsonId === knownSealedId) {
      recentSales = await parallelSalesPromise;
    } else {
      recentSales = await fetchManaPoolRecentSales(sealedMtgjsonId, forceRefresh);
    }
  }
  return { depth, recentSales, sellerInventory, sealedMtgjsonId: sealedMtgjsonId || null };
}

function getCachedTcgplayerSellerInventory(productId, forceRefresh = false) {
  if (!productId || forceRefresh) return null;
  const manageUrl = buildTcgplayerManageUrl(productId);
  if (Date.now() < tcgSignedOutUntil) {
    return { status: 'signed_out', manageUrl };
  }
  const cached = tcgInventoryCache.get(productId);
  return cached !== undefined ? cached : null;
}

async function getTcgplayerSellerInventory(productId, forceRefresh = false) {
  await ensureSessionHydrated();
  return fetchTcgplayerSellerInventory(productId, forceRefresh);
}

async function fetchTcgplayerSellerInventory(productId, forceRefresh = false) {
  if (!productId) return null;
  const manageUrl = buildTcgplayerManageUrl(productId);
  if (forceRefresh) {
    if (tcgSignedOutUntil > 0) {
      tcgSignedOutUntil = 0;
      scheduleSessionPersist();
    }
  } else {
    if (Date.now() < tcgSignedOutUntil) {
      return { status: 'signed_out', manageUrl };
    }
    const cached = tcgInventoryCache.get(productId);
    if (cached !== undefined) return cached;
  }

  return dedupeInflight(inflightRequests.tcgInventory, productId, async () => {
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
        tcgSignedOutUntil = Date.now() + TCG_SIGNED_OUT_TTL_MS;
        tcgInventoryCache.set(productId, data);
        scheduleSessionPersist();
        return data;
      }

      if (!res.ok) {
        return { status: 'error', manageUrl };
      }

      const html = await res.text();
      const data = parseTcgplayerManageHtml(html, productId);
      if (data && data.status !== 'error') {
        if (data.status === 'signed_out') {
          tcgSignedOutUntil = Date.now() + TCG_SIGNED_OUT_TTL_MS;
        } else {
          tcgSignedOutUntil = 0;
        }
        tcgInventoryCache.set(productId, data);
        scheduleSessionPersist();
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
      scheduleSessionPersist();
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
      scheduleSessionPersist();
      return data;
    } catch {
      return null;
    }
  });
}

async function fetchTcgplayerDepth(productId, forceRefresh = false) {
  if (!productId) return { listings: null, listingsLoaded: false, latestSales: null };
  await ensureSessionHydrated();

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
      scheduleSessionPersist();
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
      scheduleSessionPersist();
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
  await ensureSessionHydrated();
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

function warmSourcingForProduct(productName, forceRefresh = false) {
  const cleanName = typeof productName === 'string' ? productName.trim() : '';
  if (!cleanName) return;
  getSourcingOffers({
    productName: cleanName,
    referenceLow: null,
    forceRefresh,
    runSerpApi: false,
  }).catch(() => {});
}

async function getComparisonInternal(parsed, forceRefresh = false, options = {}) {
  const includeTcgInventory = Boolean(options?.includeTcgInventory);
  const prefetchPhase2 = Boolean(options?.prefetchPhase2);

  if (parsed.site === 'tcgplayer') {
    let tcgError = null;
    let catalogError = null;
    let warmedSourcingName = null;

    const cachedInv = !includeTcgInventory
      ? getCachedTcgplayerSellerInventory(parsed.tcgplayerId, forceRefresh)
      : null;

    if (prefetchPhase2) {
      fetchTcgplayerHistory(parsed.tcgplayerId, '1M', forceRefresh).catch(() => null);
      if (parsed.tcgplayerId && !cachedInv && !includeTcgInventory) {
        fetchTcgplayerSellerInventory(parsed.tcgplayerId, forceRefresh).catch(() => null);
      }
    }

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
        if (prefetchPhase2 && mpData?.name && !warmedSourcingName) {
          warmedSourcingName = mpData.name;
          warmSourcingForProduct(mpData.name, forceRefresh);
        }
        const mpSlug = mpData?.url ? normalizeMpSlug(mpData.url) : null;
        const mpExtra = mpSlug
          ? await fetchManaPoolDepthAndSales(mpSlug, forceRefresh, { prefetchHistory: prefetchPhase2 })
          : { depth: null, recentSales: null, sellerInventory: null };
        return { catalog, mpData, mpExtra };
      });

    const tcgDetailsPromise = fetchTcgplayerDetails(parsed.tcgplayerId, forceRefresh)
      .then((data) => {
        if (prefetchPhase2 && data && data.sealed !== false && data.name && !warmedSourcingName) {
          warmedSourcingName = data.name;
          warmSourcingForProduct(data.name, forceRefresh);
        }
        return data;
      })
      .catch((err) => {
        tcgError = err?.message || 'Failed to fetch TCGplayer details';
        return null;
      });

    const tcgInvPromise = includeTcgInventory
      ? fetchTcgplayerSellerInventory(parsed.tcgplayerId, forceRefresh).catch(() => null)
      : Promise.resolve(cachedInv);

    const [tcgData, tcgDepthRes, tcgInvRes, mpBundle] = await Promise.all([
      tcgDetailsPromise,
      fetchTcgplayerDepth(parsed.tcgplayerId, forceRefresh).catch(() => null),
      tcgInvPromise,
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
        tcgInventoryPending: false,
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
      tcgInventoryPending: Boolean(!includeTcgInventory && parsed.tcgplayerId && !tcgInvRes),
      tcgError,
      fallbackUrls: {
        manapool: mpFallbackSearchUrl,
      },
      catalogAsOf: catalog.asOf,
      fetchedAt: Date.now(),
    };
  }

  // parsed.site === 'manapool'
  // Start __data.json (and recent sales / 1M history if slug->sealedMtgjsonId is known)
  // immediately in parallel with the Mana Pool catalog fetch.
  const initialMpExtraPromise = fetchManaPoolDepthAndSales(parsed.slug, forceRefresh, {
    prefetchHistory: prefetchPhase2,
  });

  const catalog = await ensureManaPoolCatalog(forceRefresh);
  const mpRaw = catalog.bySlug.get(parsed.slug) || null;

  if (!mpRaw) {
    const mpExtra = await initialMpExtraPromise;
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
      tcgInventoryPending: false,
      fallbackUrls: {
        tcgplayer: buildTcgSearchUrlFromSlug(parsed.slug),
      },
      catalogAsOf: catalog.asOf,
      fetchedAt: Date.now(),
    };
  }

  const mpData = normalizeManaPoolItem(mpRaw);
  const mpSlug = mpData?.url ? normalizeMpSlug(mpData.url) : parsed.slug;
  const cachedInv = !includeTcgInventory && mpData.tcgplayerId
    ? getCachedTcgplayerSellerInventory(mpData.tcgplayerId, forceRefresh)
    : null;

  if (prefetchPhase2) {
    if (mpData.name) {
      warmSourcingForProduct(mpData.name, forceRefresh);
    }
    if (mpData.tcgplayerId) {
      fetchTcgplayerHistory(mpData.tcgplayerId, '1M', forceRefresh).catch(() => null);
      if (!cachedInv && !includeTcgInventory) {
        fetchTcgplayerSellerInventory(mpData.tcgplayerId, forceRefresh).catch(() => null);
      }
    }
  }

  let tcgData = null;
  let tcgDepth = null;
  let tcgInv = cachedInv;
  let mpDepth = null;
  let mpSales = null;
  let mpInv = null;
  let mpSealedId = null;
  let tcgError = null;

  const mpExtraPromise =
    mpSlug === parsed.slug
      ? initialMpExtraPromise
      : mpSlug
        ? fetchManaPoolDepthAndSales(mpSlug, forceRefresh, { prefetchHistory: prefetchPhase2 })
        : Promise.resolve({ depth: null, recentSales: null, sellerInventory: null, sealedMtgjsonId: null });

  const tcgInvPromise = includeTcgInventory && mpData.tcgplayerId
    ? fetchTcgplayerSellerInventory(mpData.tcgplayerId, forceRefresh)
    : Promise.resolve(cachedInv);

  const [mpExtraRes, detailsRes, depthRes, tcgInvRes] = await Promise.allSettled([
    mpExtraPromise,
    mpData.tcgplayerId ? fetchTcgplayerDetails(mpData.tcgplayerId, forceRefresh) : Promise.resolve(null),
    mpData.tcgplayerId ? fetchTcgplayerDepth(mpData.tcgplayerId, forceRefresh) : Promise.resolve(null),
    tcgInvPromise,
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
    tcgInventoryPending: Boolean(!includeTcgInventory && mpData.tcgplayerId && !tcgInv),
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

async function getComparison(url, forceRefresh = false, options = {}) {
  await ensureSessionHydrated();
  const parsed = parseProductUrl(url);
  if (!parsed.site) {
    return { status: 'unsupported_page', url };
  }
  if (!forceRefresh && !options?.includeTcgInventory && parsed.canonicalUrl) {
    return dedupeInflight(inflightRequests.comparison, parsed.canonicalUrl, () =>
      getComparisonInternal(parsed, false, options)
    );
  }
  return getComparisonInternal(parsed, forceRefresh, options);
}

function safePostPortMessage(port, msg) {
  if (!port || typeof port.postMessage !== 'function') return false;
  try {
    port.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}

async function streamComparison(url, forceRefresh = false, { port, requestId = null, prefetchPhase2 = true } = {}) {
  await ensureSessionHydrated();
  const parsed = parseProductUrl(url);
  if (!parsed.site) {
    safePostPortMessage(port, {
      type: 'COMPARISON_STAGE',
      requestId,
      stage: 'complete',
      result: { status: 'unsupported_page', url },
    });
    return;
  }

  let aborted = false;
  let stage1Sent = false;
  let stage2Sent = false;

  const postStage = (stage, extra = {}) => {
    if (aborted) return false;
    return safePostPortMessage(port, {
      type: 'COMPARISON_STAGE',
      requestId,
      stage,
      ...extra,
    });
  };

  if (parsed.site === 'tcgplayer') {
    let tcgError = null;
    let catalogError = null;
    let warmedSourcingName = null;
    let mpData = null;
    let catalog = catalogState;
    let tcgData = null;
    let tcgDataResolved = false;

    const cachedInv = getCachedTcgplayerSellerInventory(parsed.tcgplayerId, forceRefresh);

    const buildTcgStage1 = () => ({
      status: mpData ? 'ok' : 'mp_missing',
      sourceSite: 'tcgplayer',
      productName: tcgData?.name || mpData?.name || `Product #${parsed.tcgplayerId}`,
      setCode: tcgData?.setCode || mpData?.setCode || null,
      setName: tcgData?.setName || null,
      tcgplayer: tcgData,
      manapool: mpData,
      manapoolDepth: null,
      manapoolSales: null,
      manapoolSealedId: null,
      tcgplayerDepth: null,
      sellerInventory: {
        tcgplayer: cachedInv,
        manapool: null,
      },
      depthPending: true,
      tcgInventoryPending: Boolean(parsed.tcgplayerId && !cachedInv),
      tcgError,
      fallbackUrls: {
        manapool: tcgData?.name
          ? `https://manapool.com/browse_sealed?search=${encodeURIComponent(tcgData.name)}`
          : 'https://manapool.com/browse_sealed',
      },
      catalogAsOf: catalog.asOf,
      fetchedAt: Date.now(),
    });

    if (prefetchPhase2) {
      fetchTcgplayerHistory(parsed.tcgplayerId, '1M', forceRefresh).catch(() => null);
    }

    const tcgDetailsPromise = fetchTcgplayerDetails(parsed.tcgplayerId, forceRefresh)
      .then((data) => {
        tcgData = data;
        tcgDataResolved = true;
        if (data && data.sealed === false) {
          postStage('complete', {
            result: {
              status: 'not_sealed',
              sourceSite: 'tcgplayer',
              tcgplayer: data,
              manapool: null,
              manapoolDepth: null,
              manapoolSales: null,
              tcgplayerDepth: null,
              sellerInventory: null,
              depthPending: false,
              tcgInventoryPending: false,
              fetchedAt: Date.now(),
            },
          });
          aborted = true;
          return data;
        }
        if (prefetchPhase2 && data && data.sealed !== false && data.name && !warmedSourcingName) {
          warmedSourcingName = data.name;
          warmSourcingForProduct(data.name, forceRefresh);
        }
        if (!stage2Sent && data) {
          stage1Sent = true;
          postStage(1, { result: buildTcgStage1() });
        }
        return data;
      })
      .catch((err) => {
        tcgDataResolved = true;
        tcgError = err?.message || 'Failed to fetch TCGplayer details';
        return null;
      });

    const tcgDepthPromise = fetchTcgplayerDepth(parsed.tcgplayerId, forceRefresh).catch(() => null);

    const mpBundlePromise = ensureManaPoolCatalog(forceRefresh)
      .catch((err) => {
        catalogError = err;
        return catalogState;
      })
      .then(async (cat) => {
        catalog = cat;
        const mpRaw = cat.byTcgId.get(parsed.tcgplayerId) || null;
        mpData = normalizeManaPoolItem(mpRaw);
        if (mpData && !aborted && !stage2Sent) {
          stage1Sent = true;
          postStage(1, { result: buildTcgStage1() });
        }
        if (prefetchPhase2 && mpData?.name && !warmedSourcingName) {
          warmedSourcingName = mpData.name;
          warmSourcingForProduct(mpData.name, forceRefresh);
        }
        const mpSlug = mpData?.url ? normalizeMpSlug(mpData.url) : null;
        const mpExtra = mpSlug
          ? await fetchManaPoolDepthAndSales(mpSlug, forceRefresh, { prefetchHistory: prefetchPhase2 })
          : { depth: null, recentSales: null, sellerInventory: null, sealedMtgjsonId: null };
        return { catalog: cat, mpData, mpExtra };
      });

    // Stage 3 runs in parallel so inventory hydrates as soon as ready
    let stage3Promise = null;
    if (parsed.tcgplayerId && !cachedInv) {
      stage3Promise = fetchTcgplayerSellerInventory(parsed.tcgplayerId, forceRefresh)
        .then((inv) => {
          if (!aborted && stage2Sent) {
            postStage(3, { tcgInventory: inv ?? null });
          }
          return inv ?? null;
        })
        .catch(() => {
          if (!aborted && stage2Sent) {
            postStage(3, { tcgInventory: null });
          }
          return null;
        });
    }

    const [, tcgDepthRes, mpBundle] = await Promise.all([
      tcgDetailsPromise,
      tcgDepthPromise,
      mpBundlePromise,
    ]);

    if (aborted) return;

    const { mpExtra } = mpBundle;
    const hasTcgDepth = Boolean(tcgDepthRes?.listingsLoaded || tcgDepthRes?.latestSales);
    const hasMpData = Boolean(mpData || mpExtra.depth || mpExtra.recentSales);

    if (!tcgData && !hasTcgDepth && !hasMpData) {
      postStage('error', { error: tcgError || catalogError?.message || 'Failed to load price data' });
      return;
    }

    const mpFallbackSearchUrl = tcgData?.name
      ? `https://manapool.com/browse_sealed?search=${encodeURIComponent(tcgData.name)}`
      : 'https://manapool.com/browse_sealed';

    const stage2Result = {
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
        tcgplayer: cachedInv,
        manapool: mpExtra.sellerInventory ?? null,
      },
      depthPending: false,
      tcgInventoryPending: Boolean(parsed.tcgplayerId && !cachedInv),
      tcgError,
      fallbackUrls: {
        manapool: mpFallbackSearchUrl,
      },
      catalogAsOf: catalog.asOf,
      fetchedAt: Date.now(),
    };

    stage2Sent = true;
    postStage(2, { result: stage2Result });

    if (stage3Promise) {
      const inv = await stage3Promise;
      if (!aborted) {
        postStage(3, { tcgInventory: inv });
      }
    }
    void stage1Sent;
    void tcgDataResolved;
    return;
  }

  // parsed.site === 'manapool'
  const initialMpExtraPromise = fetchManaPoolDepthAndSales(parsed.slug, forceRefresh, {
    prefetchHistory: prefetchPhase2,
  });

  const catalog = await ensureManaPoolCatalog(forceRefresh);
  const mpRaw = catalog.bySlug.get(parsed.slug) || null;

  if (!mpRaw) {
    const mpExtra = await initialMpExtraPromise;
    postStage('complete', {
      result: {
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
        depthPending: false,
        tcgInventoryPending: false,
        fallbackUrls: {
          tcgplayer: buildTcgSearchUrlFromSlug(parsed.slug),
        },
        catalogAsOf: catalog.asOf,
        fetchedAt: Date.now(),
      },
    });
    return;
  }

  const mpData = normalizeManaPoolItem(mpRaw);
  const mpSlug = mpData?.url ? normalizeMpSlug(mpData.url) : parsed.slug;
  const cachedInv = mpData.tcgplayerId
    ? getCachedTcgplayerSellerInventory(mpData.tcgplayerId, forceRefresh)
    : null;

  let tcgData = null;
  let tcgError = null;

  const buildMpStage1 = () => ({
    status: tcgData ? 'ok' : mpData.tcgplayerId ? 'ok' : 'tcg_missing',
    sourceSite: 'manapool',
    productName: tcgData?.name || mpData.name || parsed.slug,
    setCode: mpData.setCode || tcgData?.setCode || null,
    setName: tcgData?.setName || null,
    tcgplayer: tcgData,
    manapool: mpData,
    manapoolDepth: null,
    manapoolSales: null,
    manapoolSealedId: null,
    tcgplayerDepth: null,
    sellerInventory: {
      tcgplayer: cachedInv,
      manapool: null,
    },
    depthPending: true,
    tcgInventoryPending: Boolean(mpData.tcgplayerId && !cachedInv),
    tcgError,
    fallbackUrls: {
      tcgplayer: mpData.tcgplayerId
        ? `https://www.tcgplayer.com/product/${mpData.tcgplayerId}`
        : buildTcgSearchUrlFromSlug(parsed.slug),
    },
    catalogAsOf: catalog.asOf,
    fetchedAt: Date.now(),
  });

  // Emit Stage 1 immediately with cached Mana Pool catalog entry
  stage1Sent = true;
  postStage(1, { result: buildMpStage1() });

  if (prefetchPhase2) {
    if (mpData.name) {
      warmSourcingForProduct(mpData.name, forceRefresh);
    }
    if (mpData.tcgplayerId) {
      fetchTcgplayerHistory(mpData.tcgplayerId, '1M', forceRefresh).catch(() => null);
    }
  }

  let stage3Sent = false;
  let stage3Promise = null;
  if (mpData.tcgplayerId && !cachedInv) {
    stage3Promise = fetchTcgplayerSellerInventory(mpData.tcgplayerId, forceRefresh)
      .then((inv) => {
        if (!aborted && stage2Sent && !stage3Sent) {
          stage3Sent = true;
          postStage(3, { tcgInventory: inv ?? null });
        }
        return inv ?? null;
      })
      .catch(() => {
        if (!aborted && stage2Sent && !stage3Sent) {
          stage3Sent = true;
          postStage(3, { tcgInventory: null });
        }
        return null;
      });
  }

  const mpExtraPromise =
    mpSlug === parsed.slug
      ? initialMpExtraPromise
      : mpSlug
        ? fetchManaPoolDepthAndSales(mpSlug, forceRefresh, { prefetchHistory: prefetchPhase2 })
        : Promise.resolve({ depth: null, recentSales: null, sellerInventory: null, sealedMtgjsonId: null });

  const detailsPromise = mpData.tcgplayerId
    ? fetchTcgplayerDetails(mpData.tcgplayerId, forceRefresh)
        .then((data) => {
          tcgData = data;
          if (!stage2Sent && data) {
            postStage(1, { result: buildMpStage1() });
          }
          return data;
        })
        .catch((err) => {
          tcgError = err?.message || 'Failed to fetch TCGplayer details';
          return null;
        })
    : Promise.resolve(null);

  const depthPromise = mpData.tcgplayerId
    ? fetchTcgplayerDepth(mpData.tcgplayerId, forceRefresh).catch(() => null)
    : Promise.resolve(null);

  const [mpExtraRes, , depthRes] = await Promise.allSettled([
    mpExtraPromise,
    detailsPromise,
    depthPromise,
  ]);

  const mpDepth = mpExtraRes.status === 'fulfilled' ? (mpExtraRes.value?.depth ?? null) : null;
  const mpSales = mpExtraRes.status === 'fulfilled' ? (mpExtraRes.value?.recentSales ?? null) : null;
  const mpInv = mpExtraRes.status === 'fulfilled' ? (mpExtraRes.value?.sellerInventory ?? null) : null;
  const mpSealedId = mpExtraRes.status === 'fulfilled'
    ? (mpExtraRes.value?.sealedMtgjsonId ?? mpDepth?.sealedMtgjsonId ?? null)
    : null;
  const tcgDepth = depthRes.status === 'fulfilled' ? depthRes.value : null;

  const stage2Result = {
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
      tcgplayer: cachedInv,
      manapool: mpInv,
    },
    depthPending: false,
    tcgInventoryPending: Boolean(mpData.tcgplayerId && !cachedInv),
    tcgError,
    fallbackUrls: {
      tcgplayer: mpData.tcgplayerId
        ? `https://www.tcgplayer.com/product/${mpData.tcgplayerId}`
        : buildTcgSearchUrlFromSlug(parsed.slug),
    },
    catalogAsOf: catalog.asOf,
    fetchedAt: Date.now(),
  };

  stage2Sent = true;
  postStage(2, { result: stage2Result });

  if (stage3Promise) {
    const inv = await stage3Promise;
    if (!aborted && !stage3Sent) {
      stage3Sent = true;
      postStage(3, { tcgInventory: inv });
    }
  }
  void stage1Sent;
}

// Lightweight hover-to-prefetch: warms core details + depth ONLY.
// Strictly NEVER triggers sourcing (18 stores), SerpApi, seller inventory, or history.
async function prefetchProductCore(url) {
  await ensureSessionHydrated();
  const parsed = parseProductUrl(url);
  if (!parsed.site) {
    return { skipped: true };
  }

  if (parsed.site === 'tcgplayer') {
    const mpPromise = ensureManaPoolCatalog(false)
      .then(async (catalog) => {
        const mpRaw = catalog.byTcgId.get(parsed.tcgplayerId) || null;
        const mpData = normalizeManaPoolItem(mpRaw);
        const mpSlug = mpData?.url ? normalizeMpSlug(mpData.url) : null;
        if (mpSlug) {
          await fetchManaPoolDepthAndSales(mpSlug, false, { prefetchHistory: false }).catch(() => null);
        }
      })
      .catch(() => null);

    await Promise.allSettled([
      fetchTcgplayerDetails(parsed.tcgplayerId, false).catch(() => null),
      fetchTcgplayerDepth(parsed.tcgplayerId, false).catch(() => null),
      mpPromise,
    ]);
    return { prefetched: true, site: 'tcgplayer' };
  }

  // parsed.site === 'manapool'
  const mpExtraPromise = fetchManaPoolDepthAndSales(parsed.slug, false, {
    prefetchHistory: false,
  }).catch(() => null);

  const catPromise = ensureManaPoolCatalog(false)
    .then(async (catalog) => {
      const mpRaw = catalog.bySlug.get(parsed.slug) || null;
      const mpData = normalizeManaPoolItem(mpRaw);
      if (mpData?.tcgplayerId) {
        await Promise.allSettled([
          fetchTcgplayerDetails(mpData.tcgplayerId, false).catch(() => null),
          fetchTcgplayerDepth(mpData.tcgplayerId, false).catch(() => null),
        ]);
      }
    })
    .catch(() => null);

  await Promise.allSettled([mpExtraPromise, catPromise]);
  return { prefetched: true, site: 'manapool' };
}

let ebayTokenState = {
  clientId: null,
  accessToken: null,
  expiresAt: 0,
};

let ckCatalogState = {
  fetchedAt: 0,
  etag: null,
  meta: null,
  data: [],
  index: null,
};
let inflightCkCatalogPromise = null;

async function getSourcingSettings() {
  if (sourcingSettingsCache) {
    return sourcingSettingsCache;
  }
  try {
    const stored = await chrome.storage.local.get(SOURCING_SETTINGS_KEY);
    const savedObj = stored?.[SOURCING_SETTINGS_KEY];
    const resolved = {
      stores: mergeStoreSettings(savedObj?.stores),
      ebay: mergeEbaySettings(savedObj?.ebay),
      serpapi: mergeSerpApiSettings(savedObj?.serpapi),
      direct: mergeDirectPortalSettings(savedObj?.direct),
    };
    sourcingSettingsCache = resolved;
    return resolved;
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

  const nextSettings = {
    stores: nextStores,
    ebay: nextEbay,
    serpapi: nextSerpApi,
    direct: nextDirect,
  };
  await chrome.storage.local.set({
    [SOURCING_SETTINGS_KEY]: nextSettings,
    [SERPAPI_CACHE_KEY]: {},
  });
  sourcingSettingsCache = nextSettings;
  if (ebayTokenState.clientId && ebayTokenState.clientId !== nextEbay.clientId) {
    ebayTokenState = { clientId: null, accessToken: null, expiresAt: 0 };
  }
  sourcingCache.clear();
  scheduleSessionPersist();
  return nextSettings;
}

async function getEbayAccessToken(ebayConfig) {
  const { clientId, clientSecret } = ebayConfig || {};
  if (!clientId || !clientSecret) {
    throw new Error('Missing eBay credentials');
  }

  await ensureSessionHydrated();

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
  scheduleSessionPersist();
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

function startCardKingdomCatalogFetch(forceRefresh = false) {
  if (inflightCkCatalogPromise) {
    return inflightCkCatalogPromise;
  }

  inflightCkCatalogPromise = (async () => {
    try {
      const headers = { Accept: 'application/json' };
      if (!forceRefresh && ckCatalogState.etag) {
        headers['If-None-Match'] = ckCatalogState.etag;
      }
      const signal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(CK_FETCH_TIMEOUT_MS)
          : undefined;
      const res = await fetchWithTimeout(CK_SEALED_URL, {
        headers,
        ...(signal ? { signal } : {}),
      });
      if (res.status === 304 && ckCatalogState.data.length > 0) {
        ckCatalogState.fetchedAt = Date.now();
        await chrome.storage.local.set({
          [CK_CACHE_KEY]: {
            fetchedAt: ckCatalogState.fetchedAt,
            etag: ckCatalogState.etag,
            meta: ckCatalogState.meta,
            data: ckCatalogState.data,
          },
        });
        return ckCatalogState;
      }
      if (!res.ok) {
        return ckCatalogState;
      }
      const payload = await res.json();
      const data = Array.isArray(payload?.data) ? payload.data : [];
      if (data.length > 0) {
        const fetchedAt = Date.now();
        const etag = res.headers.get('etag') || null;
        const meta = payload?.meta || null;
        const index = buildCardKingdomCatalogIndex({ meta, data });
        ckCatalogState = { fetchedAt, etag, meta, data, index };
        await chrome.storage.local.set({
          [CK_CACHE_KEY]: { fetchedAt, etag, meta, data },
        });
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

async function ensureCardKingdomCatalog(forceRefresh = false) {
  if (ckCatalogState.data.length === 0) {
    try {
      const stored = await chrome.storage.local.get(CK_CACHE_KEY);
      const cached = stored?.[CK_CACHE_KEY];
      if (cached && Array.isArray(cached.data) && cached.data.length > 0) {
        const meta = cached.meta || null;
        ckCatalogState = {
          fetchedAt: cached.fetchedAt || 0,
          etag: cached.etag || null,
          meta,
          data: cached.data,
          index: buildCardKingdomCatalogIndex({ meta, data: cached.data }),
        };
      }
    } catch {
      // Ignore storage read error
    }
  }

  const hasData = ckCatalogState.data.length > 0;
  const isFresh = hasData && Date.now() - ckCatalogState.fetchedAt < CK_CACHE_TTL_MS;

  if (isFresh && !forceRefresh) {
    return ckCatalogState;
  }

  if (hasData && !forceRefresh) {
    // Stale-while-revalidate: serve cached CK catalog immediately and refresh asynchronously
    startCardKingdomCatalogFetch(false).catch(() => {});
    return ckCatalogState;
  }

  return startCardKingdomCatalogFetch(forceRefresh);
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
      recordStoreOutcome('direct:forgeandfire', false);
      return { offers: [], error: null, checked: true };
    }
    const html = await res.text();
    const offers = parseBigCommerceSearchHtml(
      html,
      'https://forgeandfiregaming.com',
      productName,
      portalConfig
    );
    recordStoreOutcome('direct:forgeandfire', true);
    return { offers, error: null, checked: true };
  } catch {
    recordStoreOutcome('direct:forgeandfire', false);
    // Degrade silently on network/Cloudflare errors
    return { offers: [], error: null, checked: true };
  }
}

async function appendSerpApiAndBuildSourcingResult({
  rawResult,
  cleanName,
  referenceLow,
  serpapi,
  runSerpApi,
  partial = false,
}) {
  const serpapiConfigured = Boolean(serpapi?.enabled && serpapi?.apiKey);
  let serpapiOffers = [];
  let serpapiScanned = false;
  let serpapiError = null;
  const failedStores = Array.isArray(rawResult.failedStores) ? rawResult.failedStores.slice() : [];

  if (serpapiConfigured && !partial) {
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
    partial,
    fetchedAt: rawResult.fetchedAt,
  };
}

async function getSourcingOffers({
  productName,
  referenceLow = null,
  forceRefresh = false,
  runSerpApi = false,
  softDeadlineMs = 0,
  onUpdate = null,
} = {}) {
  await ensureSessionHydrated();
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
      partial: false,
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
    const directCount = (directCk.enabled ? 1 : 0) + (directFf.enabled ? 1 : 0);
    const totalCheckedCount = enabledStores.length + directCount;
    let liveState = sourcingInflightState.get(cacheKey);
    if (!liveState) {
      liveState = {
        collected: [],
        failedStores: [],
        ebayChecked: false,
      };
      sourcingInflightState.set(cacheKey, liveState);
    }

    const completePromise = dedupeInflight(inflightRequests.sourcing, cacheKey, async () => {
      try {
        const shopifyPromises = enabledStores.map((store) => {
          const healthKey = `shopify:${store.domain}`;
          if (isStoreInCooldown(healthKey, forceRefresh)) {
            liveState.failedStores.push(store.name);
            return Promise.resolve({ offers: [], error: 'cooldown', skipped: true });
          }
          return fetchShopifyStoreOffers(store, cleanName)
            .then((res) => {
              if (Array.isArray(res?.offers)) {
                liveState.collected.push(...res.offers);
              }
              if (res?.error) {
                liveState.failedStores.push(store.name);
                recordStoreOutcome(healthKey, false);
              } else {
                recordStoreOutcome(healthKey, true);
              }
              return res;
            })
            .catch((err) => {
              liveState.failedStores.push(store.name);
              recordStoreOutcome(healthKey, false);
              return { offers: [], error: err?.message || 'Request failed' };
            });
        });

        const ebayPromise = fetchEbayOffers(ebay, cleanName).then((ebayRes) => {
          if (ebayRes?.checked) {
            liveState.ebayChecked = true;
            if (Array.isArray(ebayRes.offers)) {
              liveState.collected.push(...ebayRes.offers);
            }
            if (ebayRes.error) {
              liveState.failedStores.push('eBay');
            }
          }
          return ebayRes;
        });

        const ckPromise = fetchCardKingdomOffers(directCk, cleanName, forceRefresh).then((ckRes) => {
          if (ckRes?.checked && Array.isArray(ckRes.offers)) {
            liveState.collected.push(...ckRes.offers);
          }
          return ckRes;
        });

        const ffPromise = isStoreInCooldown('direct:forgeandfire', forceRefresh)
          ? Promise.resolve({ offers: [], error: null, checked: Boolean(directFf?.enabled) })
          : fetchForgeAndFireOffers(directFf, cleanName).then((ffRes) => {
              if (ffRes?.checked && Array.isArray(ffRes.offers)) {
                liveState.collected.push(...ffRes.offers);
              }
              return ffRes;
            });

        await Promise.allSettled([...shopifyPromises, ebayPromise, ckPromise, ffPromise]);

        const result = {
          offers: liveState.collected.slice(),
          checkedCount: totalCheckedCount,
          ebayChecked: liveState.ebayChecked,
          failedStores: liveState.failedStores.slice(),
          fetchedAt: Date.now(),
        };
        sourcingCache.set(cacheKey, result);
        scheduleSessionPersist();
        return result;
      } finally {
        sourcingInflightState.delete(cacheKey);
      }
    });

    const deadlineMs = Number(softDeadlineMs) > 0 ? Number(softDeadlineMs) : 0;
    if (deadlineMs > 0) {
      let timer = null;
      const timeoutToken = Symbol('soft_deadline');
      const raceResult = await Promise.race([
        completePromise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(timeoutToken), deadlineMs);
          timer.unref?.();
        }),
      ]);
      if (timer != null) clearTimeout(timer);

      if (raceResult === timeoutToken) {
        const interimRaw = {
          offers: liveState.collected.slice(),
          checkedCount: totalCheckedCount,
          ebayChecked: liveState.ebayChecked,
          failedStores: liveState.failedStores.slice(),
          fetchedAt: Date.now(),
        };
        if (typeof onUpdate === 'function') {
          completePromise
            .then(async (finalRaw) => {
              const finalResult = await appendSerpApiAndBuildSourcingResult({
                rawResult: finalRaw,
                cleanName,
                referenceLow,
                serpapi,
                runSerpApi,
                partial: false,
              });
              onUpdate(finalResult);
            })
            .catch(() => {});
        }
        return appendSerpApiAndBuildSourcingResult({
          rawResult: interimRaw,
          cleanName,
          referenceLow,
          serpapi,
          runSerpApi: false,
          partial: true,
        });
      }
      rawResult = raceResult;
    } else {
      rawResult = await completePromise;
    }
  }

  return appendSerpApiAndBuildSourcingResult({
    rawResult,
    cleanName,
    referenceLow,
    serpapi,
    runSerpApi,
    partial: false,
  });
}

function serpApiConfigSafe(cfg) {
  return mergeSerpApiSettings(cfg);
}

if (typeof chrome !== 'undefined' && chrome?.runtime?.onConnect) {
  chrome.runtime.onConnect.addListener((port) => {
    if (port?.name !== 'sidepanel') return;
    activeSidepanelPorts.add(port);
    port.onMessage?.addListener((message) => {
      if (message?.type !== 'STREAM_COMPARISON') return;
      streamComparison(message.url, Boolean(message.forceRefresh), {
        port,
        requestId: message.requestId ?? null,
        prefetchPhase2: message.prefetchPhase2 !== false,
      }).catch((err) => {
        safePostPortMessage(port, {
          type: 'COMPARISON_STAGE',
          requestId: message.requestId ?? null,
          stage: 'error',
          error: err?.message || 'Unexpected error',
        });
      });
    });
    port.onDisconnect?.addListener(() => {
      activeSidepanelPorts.delete(port);
    });
  });
}

if (typeof chrome !== 'undefined' && chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message) return false;

    if (message.type === 'PREFETCH_PRODUCT') {
      prefetchProductCore(message.url)
        .then((result) => sendResponse({ ok: true, result }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    if (message.type === 'GET_COMPARISON') {
      getComparison(message.url, Boolean(message.forceRefresh), {
        includeTcgInventory: Boolean(message.includeTcgInventory),
        prefetchPhase2: Boolean(message.prefetchPhase2),
      })
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Unexpected error' }));
      return true; // keep message channel open for async response
    }

    if (message.type === 'GET_SELLER_INVENTORY') {
      getTcgplayerSellerInventory(message.tcgplayerId ?? null, Boolean(message.forceRefresh))
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Unexpected error' }));
      return true;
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
      const requestId = message.requestId ?? null;
      const productName = message.productName || '';
      const softDeadlineMs =
        typeof message.softDeadlineMs === 'number' && message.softDeadlineMs > 0
          ? message.softDeadlineMs
          : 0;
      getSourcingOffers({
        productName,
        referenceLow: message.referenceLow ?? null,
        forceRefresh: Boolean(message.forceRefresh),
        runSerpApi: false,
        softDeadlineMs,
        onUpdate: (finalResult) => {
          chrome.runtime
            .sendMessage({
              type: 'SOURCING_UPDATE',
              requestId,
              productName,
              result: finalResult,
            })
            .catch(() => {
              // Side panel may have closed before slower stores settled
            });
        },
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
  const winKey = windowId ?? '__default__';
  lastNotifiedByWindow.set(winKey, urlIdentity(url));
  if (activeSidepanelPorts.size > 0 && parseProductUrl(url).site) {
    getComparison(url, false, { prefetchPhase2: true }).catch(() => null);
  }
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
      const nextUrl = changeInfo.url ?? tab.url ?? '';
      const winKey = tab.windowId ?? '__default__';
      if (!changeInfo.url && changeInfo.status === 'complete' && lastNotifiedByWindow.get(winKey) === urlIdentity(nextUrl)) {
        return;
      }
      notifyActiveTabChanged(nextUrl, tab.windowId ?? null);
    }
  });
}

function resetMemoryCachesOnlyForTesting() {
  if (sessionPersistTimer != null) {
    clearTimeout(sessionPersistTimer);
    sessionPersistTimer = null;
  }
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
    etag: null,
    meta: null,
    data: [],
    index: null,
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
  mpSlugToSealedId.clear();
  sourcingInflightState.clear();
  storeHealth.clear();
  activeSidepanelPorts.clear();
  ebayTokenState = { clientId: null, accessToken: null, expiresAt: 0 };
  tcgSignedOutUntil = 0;
  sourcingSettingsCache = null;
  sessionHydrated = false;
  sessionHydrationPromise = null;
  sessionPersistPromise = null;
  lastNotifiedByWindow.clear();
  inflightRequests.comparison.clear();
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

function resetCachesForTesting() {
  resetMemoryCachesOnlyForTesting();
  if (hasSessionStorage() && typeof chrome.storage.session.remove === 'function') {
    chrome.storage.session.remove(SESSION_CACHE_KEY)?.catch?.(() => {});
  }
}

async function flushBackgroundRefreshesForTesting() {
  await Promise.allSettled([
    inflightCatalogPromise || Promise.resolve(),
    inflightCkCatalogPromise || Promise.resolve(),
  ]);
}

export {
  TtlCache,
  SOURCING_SOFT_DEADLINE_MS,
  rebuildIndexes,
  ensureManaPoolCatalog,
  ensureCardKingdomCatalog,
  fetchTcgplayerDepth,
  getTcgplayerSellerInventory,
  getPriceHistory,
  getComparison,
  streamComparison,
  prewarmCatalogs,
  prefetchProductCore,
  getSourcingOffers,
  getSourcingSettings,
  saveSourcingSettings,
  resetCachesForTesting,
  resetMemoryCachesOnlyForTesting,
  flushSessionPersistForTesting,
  flushBackgroundRefreshesForTesting,
};
