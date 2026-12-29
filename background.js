import {
  parseProductUrl,
  normalizeMpSlug,
  buildTcgSearchUrlFromSlug,
} from './lib/fees.js';
import {
  parseManaPoolDepthPayload,
  normalizeTcgplayerListings,
  normalizeTcgplayerLatestSales,
} from './lib/depth.js';

const MP_SEALED_URL = 'https://manapool.com/api/v1/prices/sealed';
const MP_CACHE_KEY = 'mpSealedCatalog';
const MP_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const TCG_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEPTH_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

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
const tcgCache = new Map(); // productId -> { fetchedAt, data }
const mpDepthCache = new Map(); // slug -> { fetchedAt, data }
const tcgDepthCache = new Map(); // productId -> { fetchedAt, data }

function configureSidePanel() {
  if (chrome?.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}

configureSidePanel();
chrome.runtime.onInstalled.addListener(configureSidePanel);
chrome.runtime.onStartup.addListener(configureSidePanel);

function rebuildIndexes(items) {
  const byTcgId = new Map();
  const bySlug = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.tcgplayer_product_id != null) {
      byTcgId.set(Number(item.tcgplayer_product_id), item);
    }
    const slug = normalizeMpSlug(item.url);
    if (slug) {
      bySlug.set(slug, item);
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

      const res = await fetch(MP_SEALED_URL, { headers });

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
  const cached = tcgCache.get(productId);
  if (cached && !forceRefresh && Date.now() - cached.fetchedAt < TCG_CACHE_TTL_MS) {
    return cached.data;
  }

  const url = `https://mp-search-api.tcgplayer.com/v2/product/${productId}/details`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
  });

  if (!res.ok) {
    throw new Error(`TCGplayer API returned HTTP ${res.status}`);
  }

  const raw = await res.json();
  const normalized = normalizeTcgplayerDetails(raw);
  tcgCache.set(productId, { fetchedAt: Date.now(), data: normalized });
  return normalized;
}

async function fetchManaPoolDepth(slug, forceRefresh = false) {
  if (!slug) return null;
  const cached = mpDepthCache.get(slug);
  if (cached && !forceRefresh && Date.now() - cached.fetchedAt < DEPTH_CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const url = `https://manapool.com/sealed/${slug}/__data.json`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      return null;
    }
    const text = await res.text();
    const parsed = parseManaPoolDepthPayload(text);
    if (parsed) {
      mpDepthCache.set(slug, { fetchedAt: Date.now(), data: parsed });
    }
    return parsed;
  } catch {
    return null;
  }
}

async function fetchTcgplayerDepth(productId, forceRefresh = false) {
  if (!productId) return { listings: null, listingsLoaded: false, latestSales: null };
  const cached = tcgDepthCache.get(productId);
  if (cached && !forceRefresh && Date.now() - cached.fetchedAt < DEPTH_CACHE_TTL_MS) {
    return cached.data;
  }

  const listingsPromise = fetch(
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
  ).then(async (res) => {
    if (!res.ok) return { loaded: false, data: null };
    return { loaded: true, data: normalizeTcgplayerListings(await res.json()) };
  });

  const salesPromise = fetch(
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
        limit: 10,
      }),
    }
  ).then(async (res) => {
    if (!res.ok) return null;
    return normalizeTcgplayerLatestSales(await res.json());
  });

  const [listingsRes, salesRes] = await Promise.allSettled([listingsPromise, salesPromise]);
  const listingsPayload = listingsRes.status === 'fulfilled' ? listingsRes.value : null;
  const listingsLoaded = Boolean(listingsPayload?.loaded);
  const listings = listingsPayload?.data ?? null;
  const latestSales = salesRes.status === 'fulfilled' ? salesRes.value : null;
  const data = { listings, listingsLoaded, latestSales };

  if (listingsLoaded || latestSales) {
    tcgDepthCache.set(productId, { fetchedAt: Date.now(), data });
  }

  return data;
}

async function getComparison(url, forceRefresh = false) {
  const parsed = parseProductUrl(url);
  if (!parsed.site) {
    return { status: 'unsupported_page', url };
  }

  if (parsed.site === 'tcgplayer') {
    const [tcgData, tcgDepthRes, catalog] = await Promise.all([
      fetchTcgplayerDetails(parsed.tcgplayerId, forceRefresh),
      fetchTcgplayerDepth(parsed.tcgplayerId, forceRefresh).catch(() => null),
      ensureManaPoolCatalog(forceRefresh).catch(() => catalogState),
    ]);

    if (tcgData && tcgData.sealed === false) {
      return {
        status: 'not_sealed',
        sourceSite: 'tcgplayer',
        tcgplayer: tcgData,
        manapool: null,
        manapoolDepth: null,
        tcgplayerDepth: null,
        fetchedAt: Date.now(),
      };
    }

    const mpRaw = catalog.byTcgId.get(parsed.tcgplayerId) || null;
    const mpData = normalizeManaPoolItem(mpRaw);
    const mpSlug = mpData?.url ? normalizeMpSlug(mpData.url) : null;
    const manapoolDepth = mpSlug ? await fetchManaPoolDepth(mpSlug, forceRefresh) : null;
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
      manapoolDepth,
      tcgplayerDepth: tcgDepthRes,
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
    return {
      status: 'mp_not_in_export',
      sourceSite: 'manapool',
      slug: parsed.slug,
      manapool: { url: parsed.canonicalUrl },
      manapoolDepth: null,
      tcgplayer: null,
      tcgplayerDepth: null,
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
  let mpDepth = null;
  let tcgError = null;

  const [mpDepthRes, detailsRes, depthRes] = await Promise.allSettled([
    mpSlug ? fetchManaPoolDepth(mpSlug, forceRefresh) : Promise.resolve(null),
    mpData.tcgplayerId ? fetchTcgplayerDetails(mpData.tcgplayerId, forceRefresh) : Promise.resolve(null),
    mpData.tcgplayerId ? fetchTcgplayerDepth(mpData.tcgplayerId, forceRefresh) : Promise.resolve(null),
  ]);

  if (mpDepthRes.status === 'fulfilled') {
    mpDepth = mpDepthRes.value;
  }

  if (detailsRes.status === 'fulfilled') {
    tcgData = detailsRes.value;
  } else {
    tcgError = detailsRes.reason?.message || 'Failed to fetch TCGplayer details';
  }

  if (depthRes.status === 'fulfilled') {
    tcgDepth = depthRes.value;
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
    tcgplayerDepth: tcgDepth,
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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== 'GET_COMPARISON') {
    return false;
  }

  getComparison(message.url, Boolean(message.forceRefresh))
    .then((result) => sendResponse({ ok: true, result }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || 'Unexpected error' }));

  return true; // keep message channel open for async response
});

function notifyActiveTabChanged(url) {
  chrome.runtime
    .sendMessage({ type: 'ACTIVE_TAB_CHANGED', url: url || '' })
    .catch(() => {
      // Side panel may be closed; ignore missing receiver error
    });
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.url) notifyActiveTabChanged(tab.url);
  } catch {
    // Tab may have closed before query completed
  }
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (!tab?.active) return;
  if (changeInfo.url || changeInfo.status === 'complete') {
    notifyActiveTabChanged(changeInfo.url || tab.url || '');
  }
});
