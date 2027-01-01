import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseManaPoolPageData } from '../lib/depth.js';
import { extractManaPoolSellerInventory } from '../lib/inventory.js';
import * as sourcing from '../lib/sourcing.js';

const args = process.argv.slice(2);
function getArg(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
}

const outPath = getArg('--out');
const comparePath = getArg('--compare');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function median(values) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round(n, digits = 2) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function makeJsonResponse(data, { status = 200, headers = {} } = {}) {
  return new Response(status === 304 ? null : JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

function createMockChromeStorage() {
  const localStore = {};
  const sessionStore = {};
  const storageChangedListeners = [];
  let localGetCount = 0;
  let localGetDelayMs = 0;

  return {
    localStore,
    sessionStore,
    resetCounts() {
      localGetCount = 0;
    },
    setLocalGetDelayMs(ms) {
      localGetDelayMs = ms;
    },
    getLocalGetCount() {
      return localGetCount;
    },
    storage: {
      local: {
        async get(key) {
          localGetCount += 1;
          if (localGetDelayMs > 0) await sleep(localGetDelayMs);
          if (typeof key === 'string') return { [key]: localStore[key] };
          if (Array.isArray(key)) {
            const out = {};
            for (const k of key) out[k] = localStore[k];
            return out;
          }
          return { ...localStore };
        },
        async set(obj) {
          const changes = {};
          for (const [k, v] of Object.entries(obj)) {
            changes[k] = { oldValue: localStore[k], newValue: v };
            localStore[k] = v;
          }
          for (const fn of storageChangedListeners) {
            fn(changes, 'local');
          }
        },
      },
      session: {
        async get(key) {
          if (typeof key === 'string') return { [key]: sessionStore[key] };
          if (Array.isArray(key)) {
            const out = {};
            for (const k of key) out[k] = sessionStore[k];
            return out;
          }
          return { ...sessionStore };
        },
        async set(obj) {
          Object.assign(sessionStore, obj);
        },
        async remove(key) {
          if (Array.isArray(key)) key.forEach((k) => delete sessionStore[k]);
          else delete sessionStore[key];
        },
      },
      onChanged: {
        addListener(fn) {
          storageChangedListeners.push(fn);
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Realistic synthetic fixtures
// ---------------------------------------------------------------------------

function buildRealisticManaPoolNdjson(listingCount = 60) {
  // Build flattened SvelteKit data array for product + listings node
  const pData = [];
  const rootObj = { product: 1, listings: 2 };
  pData.push(rootObj);
  pData.push({ id: 3, name: 4 });
  const listingIndices = [];
  pData.push(listingIndices);
  pData.push('mtgjson-sealed-uuid-afr-collector-pack');
  pData.push('Adventures in the Forgotten Realms Collector Booster Pack');

  const pad = 'Sealed MTG English factory sealed booster product listing metadata description '.repeat(6);
  for (let i = 0; i < listingCount; i += 1) {
    const objIdx = pData.length;
    listingIndices.push(objIdx);
    const priceIdx = objIdx + 1;
    const qtyIdx = objIdx + 2;
    const sellerIdx = objIdx + 3;
    const countryIdx = objIdx + 4;
    const prodIdx = objIdx + 5;
    const langIdx = objIdx + 6;
    const mtgjsonIdx = objIdx + 7;
    const notesIdx = objIdx + 8;

    pData.push({
      priceCents: priceIdx,
      quantityAvailable: qtyIdx,
      sellerId: sellerIdx,
      country: countryIdx,
      product: prodIdx,
      notes: notesIdx,
    });
    pData.push(3500 + i * 75);
    pData.push((i % 5) + 1);
    pData.push(i === 12 ? 'seller-user-123' : `seller-${i}`);
    pData.push(i % 10 === 0 ? 'CA' : 'US');
    pData.push({ languageId: langIdx, mtgjsonId: mtgjsonIdx });
    pData.push('EN');
    pData.push('mtgjson-sealed-uuid-afr-collector-pack');
    pData.push(`${pad} #${i}`);
  }

  // Session node
  const sData = [
    { user: 1, session: 2 },
    { id: 3, user_metadata: 4 },
    { user: 1 },
    'seller-user-123',
    { is_seller: 5 },
    true,
  ];

  const lines = [
    JSON.stringify({ type: 'data', nodes: [{ type: 'skip' }, { type: 'data', data: sData }] }),
    JSON.stringify({ type: 'data', nodes: [{ type: 'data', data: pData }] }),
  ];
  return lines.join('\n');
}

function buildRealisticCkCatalog(size = 2500) {
  const sets = [
    'Adventures in the Forgotten Realms',
    'Modern Horizons 2',
    'Modern Horizons 3',
    'Kamigawa Neon Dynasty',
    'Dominaria United',
    'Phyrexia All Will Be One',
    'March of the Machine',
    'Wilds of Eldraine',
    'Lost Caverns of Ixalan',
    'Murders at Karlov Manor',
    'Outlaws of Thunder Junction',
    'Bloomburrow',
    'Duskmourn House of Horror',
    'Foundations',
    'Innistrad Remastered',
    'Aetherdrift',
    'Tarkir Dragonstorm',
    'Final Fantasy',
    'Edge of Eternities',
    'Streets of New Capenna',
    'Crimson Vow',
    'Midnight Hunt',
    'Kaldheim',
    'Strixhaven School of Mages',
    'Commander Legends',
  ];
  const types = [
    'Collector Booster Box',
    'Collector Booster Pack',
    'Play Booster Box',
    'Play Booster Pack',
    'Set Booster Box',
    'Set Booster Pack',
    'Draft Booster Box',
    'Draft Booster Pack',
    'Bundle',
    'Gift Bundle',
    'Prerelease Pack',
    'Commander Deck',
    'Starter Kit',
    'Jumpstart Booster Box',
  ];
  const variants = ['', 'Display', 'Case', 'Japanese', 'Foil', 'Collectors Edition', 'Art Series', 'Theme'];
  const data = [];
  for (let i = 0; i < size; i += 1) {
    const edition = sets[i % sets.length];
    const type = types[Math.floor(i / sets.length) % types.length];
    const variant = variants[Math.floor(i / (sets.length * types.length)) % variants.length];
    const name = variant ? `${type} (${variant})` : type;
    const isInStock = i % 10 < 7; // ~70% in stock (~1,750/2,500)
    data.push({
      id: 10000 + i,
      name,
      edition,
      qty_retail: isInStock ? (i % 12) + 1 : 0,
      price_retail: (19.99 + (i % 250) * 1.25).toFixed(2),
      url: `catalog/magic-the-gathering-sealed-product-${10000 + i}`,
    });
  }
  return {
    meta: { base_url: 'https://www.cardkingdom.com/' },
    data,
  };
}

function makeSampleComparison(url, productName = 'Adventures in the Forgotten Realms Collector Booster Pack', tcgId = 238746) {
  const isMp = url.includes('manapool.com');
  return {
    status: 'ok',
    sourceSite: isMp ? 'manapool' : 'tcgplayer',
    productName,
    setCode: 'AFR',
    setName: 'Adventures in the Forgotten Realms',
    tcgplayer: {
      productId: tcgId,
      name: productName,
      setCode: 'AFR',
      setName: 'Adventures in the Forgotten Realms',
      sealed: true,
      lowestPrice: 38.0,
      lowestPriceWithShipping: 42.99,
      marketPrice: 44.0,
      medianPrice: 45.0,
      listings: 12,
      sellers: 10,
      url: `https://www.tcgplayer.com/product/${tcgId}`,
    },
    manapool: {
      productId: 'mp-1',
      tcgplayerId: tcgId,
      setCode: 'AFR',
      name: productName,
      languageId: 'EN',
      lowPrice: 39.98,
      marketPrice: 42.0,
      availableQuantity: 8,
      url: 'https://manapool.com/sealed/afr/collector-booster-pack',
    },
    manapoolDepth: {
      sealedMtgjsonId: 'mtgjson-1',
      totalListings: 3,
      sellerCount: 3,
      totalQuantity: 8,
      lowPrice: 39.98,
      lowestTotalPrice: 49.97,
      lowestTotalBasePrice: 39.98,
      lowestTotalShipping: 9.99,
      lowestTotalCountry: 'US',
      listings: [{ price: 39.98, shippingPrice: 9.99, landedPrice: 49.97, quantity: 3, sellerId: 's1', country: 'US' }],
      bands: [{ key: 'at_low', label: 'At Low', minPrice: 49.97, maxPrice: 50.47, quantity: 3, listingCount: 1, cumulativeQty: 3 }],
    },
    manapoolSales: { recentSales: [], avgLandedPrice: null, totalUnitsSold: 0 },
    manapoolSealedId: 'mtgjson-1',
    tcgplayerDepth: {
      listingsLoaded: true,
      listings: {
        lowestTotalPrice: 42.99,
        totalQuantity: 12,
        isPartial: false,
        topListings: [{ price: 38.0, shippingPrice: 4.99, landedPrice: 42.99, quantity: 2 }],
        bands: [{ key: 'at_low', label: 'At Low', minPrice: 42.99, maxPrice: 43.42, quantity: 2, listingCount: 1, cumulativeQty: 2 }],
      },
      latestSales: { recentSales: [], avgLandedPrice: null, totalUnitsSold: 0 },
    },
    sellerInventory: { tcgplayer: { status: 'signed_out', manageUrl: 'https://store.tcgplayer.com/' }, manapool: { status: 'signed_out', manageUrl: 'https://manapool.com/' } },
    tcgError: null,
    fallbackUrls: {},
    catalogAsOf: '2026-12-31T00:00:00Z',
    fetchedAt: Date.now(),
  };
}

function makeSampleHistory(pointCount = 30) {
  const baseTs = Date.UTC(2026, 11, 1);
  const tcgPoints = [];
  const mpPoints = [];
  for (let i = 0; i < pointCount; i += 1) {
    const ts = baseTs + i * 86_400_000;
    const date = new Date(ts).toISOString().slice(0, 10);
    tcgPoints.push({ date, ts, price: round(40 + Math.sin(i / 3) * 4, 2), quantity: (i % 4) + 1 });
    mpPoints.push({ date, ts, price: round(41 + Math.cos(i / 3) * 3.5, 2), quantity: (i % 3) + 1 });
  }
  return {
    window: '1M',
    tcgplayer: { window: '1M', points: tcgPoints, minPrice: 36, maxPrice: 44, changePct: 2.5, totalUnitsSold: 60, isTruncated: false },
    manapool: { window: '1M', points: mpPoints, minPrice: 37.5, maxPrice: 44.5, changePct: 1.2, totalUnitsSold: 42, isTruncated: false },
    fetchedAt: Date.now(),
  };
}

function makeSampleSourcing(productName) {
  return {
    productName,
    referenceLow: 42.99,
    offers: [],
    totalMatches: 0,
    checkedCount: 17,
    ebayChecked: false,
    serpapiConfigured: false,
    serpapiScanned: false,
    serpapiError: null,
    failedStores: [],
    fetchedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Mock DOM harness for sidepanel.js
// ---------------------------------------------------------------------------

function createSidepanelMockEnv({ sendMessageImpl, initialUrl }) {
  const elements = new Map();
  const counters = {
    getElementById: 0,
    getBoundingClientRect: 0,
    innerHtmlWrites: 0,
    setAttribute: 0,
    skeletonRenders: 0,
    sendMessageTotal: 0,
    getComparisonCalls: 0,
  };

  function makeClassList() {
    const set = new Set();
    return {
      add(...cls) { cls.forEach((c) => set.add(c)); },
      remove(...cls) { cls.forEach((c) => set.delete(c)); },
      toggle(c, force) {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      },
      contains(c) { return set.has(c); },
    };
  }

  function makeElement(id) {
    let html = '';
    const listeners = new Map();
    const el = {
      id,
      textContent: '',
      classList: makeClassList(),
      dataset: {},
      style: {},
      attrs: {},
      isConnected: true,
      get innerHTML() {
        return html;
      },
      set innerHTML(val) {
        html = String(val ?? '');
        counters.innerHtmlWrites += 1;
        if (id === 'content' && html.includes('class="skeleton"')) {
          counters.skeletonRenders += 1;
        }
      },
      setAttribute(name, val) {
        counters.setAttribute += 1;
        el.attrs[name] = String(val);
      },
      getAttribute(name) {
        return el.attrs[name] ?? null;
      },
      getBoundingClientRect() {
        counters.getBoundingClientRect += 1;
        return { left: 0, top: 0, width: 344, height: 68 };
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(type, event = {}) {
        const list = listeners.get(type) || [];
        for (const fn of list) fn(event);
      },
      querySelectorAll() {
        return [];
      },
      contains() {
        return false;
      },
    };
    return el;
  }

  function getEl(id) {
    let el = elements.get(id);
    if (!el) {
      el = makeElement(id);
      elements.set(id, el);
    }
    return el;
  }

  // Pre-seed known IDs from sidepanel.html & dynamic sections
  [
    'content',
    'site-pill',
    'refresh-btn',
    'footer',
    'footer-ship-note',
    'freshness-text',
    'history-card',
    'history-card-body',
    'history-sparkline-svg',
    'history-hover-layer',
    'history-crosshair',
    'history-dot-tcg',
    'history-dot-mp',
    'history-hover-tcg',
    'history-hover-mp',
    'prices-trend-row',
    'buy-elsewhere-badge',
    'buy-elsewhere-body',
    'scan-web-btn',
    'retry-btn',
  ].forEach(getEl);

  const mockDocument = {
    getElementById(id) {
      counters.getElementById += 1;
      return getEl(id);
    },
  };

  let messageListener = null;
  let activeUrl = initialUrl;

  const mockChrome = {
    windows: {
      async getCurrent() {
        return { id: 1 };
      },
    },
    tabs: {
      async query() {
        return [{ url: activeUrl, windowId: 1 }];
      },
    },
    runtime: {
      onMessage: {
        addListener(fn) {
          messageListener = fn;
        },
      },
      async sendMessage(msg) {
        counters.sendMessageTotal += 1;
        if (msg?.type === 'GET_COMPARISON') counters.getComparisonCalls += 1;
        return sendMessageImpl(msg);
      },
    },
  };

  let nextRafId = 1;
  const rafQueue = new Map();
  const mockRaf = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  const mockCancelRaf = (id) => {
    rafQueue.delete(id);
  };
  const flushRaf = () => {
    const batch = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of batch) cb(performance.now());
  };

  return {
    counters,
    elements,
    getEl,
    mockDocument,
    mockChrome,
    mockRaf,
    mockCancelRaf,
    flushRaf,
    setActiveUrl(u) {
      activeUrl = u;
    },
    emitTabChanged(url, windowId = 1) {
      if (messageListener) {
        messageListener({ type: 'ACTIVE_TAB_CHANGED', url, windowId });
      }
    },
    resetCounters() {
      Object.keys(counters).forEach((k) => { counters[k] = 0; });
    },
  };
}

let importCounter = 0;
async function mountFreshSidepanel(env) {
  globalThis.document = env.mockDocument;
  globalThis.chrome = env.mockChrome;
  globalThis.requestAnimationFrame = env.mockRaf;
  globalThis.cancelAnimationFrame = env.mockCancelRaf;
  importCounter += 1;
  await import(`../sidepanel.js?bench=${importCounter}-${Date.now()}`);
  // Let initial boot load settle
  await sleep(40);
}

// ---------------------------------------------------------------------------
// Benchmark runner
// ---------------------------------------------------------------------------

async function runBenchmarks() {
  const results = {};

  // ---- Benchmark 6: Mana Pool NDJSON parse (single-pass vs two-pass) ----
  {
    const ndjson = buildRealisticManaPoolNdjson(60);
    const lines = ndjson.split('\n');
    const ndjsonProductFirst = [lines[1], lines[0]].join('\n');
    const iters = 100;
    const singleTimings = [];
    const twoPassProductFirstTimings = [];
    const singleProductFirstTimings = [];
    let lastDepth = null;
    let lastInv = null;
    for (let i = 0; i < iters; i += 1) {
      const t0 = performance.now();
      const parsed = parseManaPoolPageData(ndjson);
      const inv = parsed.session !== undefined
        ? extractManaPoolSellerInventory(parsed.session, parsed.depth, parsed.sealedMtgjsonId)
        : extractManaPoolSellerInventory(ndjson, parsed.depth, parsed.sealedMtgjsonId);
      singleTimings.push(performance.now() - t0);
      lastDepth = parsed.depth;
      lastInv = inv;

      const t1 = performance.now();
      const p2 = parseManaPoolPageData(ndjsonProductFirst);
      extractManaPoolSellerInventory(ndjsonProductFirst, p2.depth, p2.sealedMtgjsonId);
      twoPassProductFirstTimings.push(performance.now() - t1);

      const t2 = performance.now();
      const p3 = parseManaPoolPageData(ndjsonProductFirst);
      extractManaPoolSellerInventory(p3.session, p3.depth, p3.sealedMtgjsonId);
      singleProductFirstTimings.push(performance.now() - t2);
    }
    const totalMs = singleTimings.reduce((a, b) => a + b, 0);
    results.ndjsonParse = {
      payloadBytes: Buffer.byteLength(ndjson, 'utf8'),
      iterations: iters,
      totalMs: round(totalMs),
      medianMs: round(median(singleTimings), 3),
      twoPassProductFirstTotalMs: round(twoPassProductFirstTimings.reduce((a, b) => a + b, 0)),
      singlePassProductFirstTotalMs: round(singleProductFirstTimings.reduce((a, b) => a + b, 0)),
      twoPassProductFirstMedianMs: round(median(twoPassProductFirstTimings), 3),
      singlePassProductFirstMedianMs: round(median(singleProductFirstTimings), 3),
      hasSessionFastPath: lastInv?.status === 'listed' && lastDepth?.totalListings === 60,
    };
  }

  // ---- Benchmark 5b: Card Kingdom catalog lookup (2,500 items, 50 lookups) ----
  {
    const ckRaw = buildRealisticCkCatalog(2500);
    const queries = [
      'Adventures in the Forgotten Realms Collector Booster Box',
      'Modern Horizons 2 Collector Booster Pack',
      'Modern Horizons 3 Play Booster Box',
      'Kamigawa Neon Dynasty Set Booster Box',
      'Dominaria United Bundle',
      'Phyrexia All Will Be One Gift Bundle',
      'March of the Machine Prerelease Pack',
      'Wilds of Eldraine Commander Deck',
      'Lost Caverns of Ixalan Starter Kit',
      'Murders at Karlov Manor Play Booster Pack',
    ];
    const lookupList = Array.from({ length: 50 }, (_, i) => queries[i % queries.length]);

    const hasIndexer = typeof sourcing.buildCardKingdomCatalogIndex === 'function';
    let indexBuildMs = 0;
    const payload = hasIndexer
      ? (() => {
          const t0 = performance.now();
          const index = sourcing.buildCardKingdomCatalogIndex(ckRaw);
          indexBuildMs = performance.now() - t0;
          return { ...ckRaw, index };
        })()
      : ckRaw;

    const timings = [];
    let totalMatches = 0;
    for (const q of lookupList) {
      const t0 = performance.now();
      const offers = sourcing.normalizeCardKingdomSealedCatalog(payload, q);
      timings.push(performance.now() - t0);
      totalMatches += offers.length;
    }
    const totalMs = timings.reduce((a, b) => a + b, 0);

    // Parity check when indexed
    let parityOk = true;
    if (hasIndexer) {
      for (const q of queries) {
        const linear = sourcing.normalizeCardKingdomSealedCatalog(ckRaw, q);
        const indexed = sourcing.normalizeCardKingdomSealedCatalog(payload, q);
        const linearIds = linear.map((x) => `${x.title}|${x.landedPrice}|${x.url}`).sort();
        const indexedIds = indexed.map((x) => `${x.title}|${x.landedPrice}|${x.url}`).sort();
        if (JSON.stringify(linearIds) !== JSON.stringify(indexedIds)) {
          parityOk = false;
          break;
        }
      }
    }

    results.ckLookup = {
      catalogSize: ckRaw.data.length,
      lookups: lookupList.length,
      indexed: hasIndexer,
      indexBuildMs: round(indexBuildMs),
      totalMs: round(totalMs),
      medianMs: round(median(timings), 3),
      totalMatches,
      parityOk,
    };
  }

  // ---- Load background.js for benchmarks 4, 5a, 7, 8a ----
  const bg = await import('../background.js');
  const mockChrome = createMockChromeStorage();
  globalThis.chrome = { storage: mockChrome.storage };

  // ---- Benchmark 8a: getSourcingSettings() (500 calls with 0.5ms storage latency) ----
  {
    bg.resetCachesForTesting();
    mockChrome.localStore.sourcingSettings = {
      stores: [],
      ebay: { enabled: false, clientId: '', clientSecret: '' },
      serpapi: { enabled: false, apiKey: '' },
      direct: { cardKingdom: { enabled: true }, forgeAndFire: { enabled: false } },
    };
    mockChrome.resetCounts();
    mockChrome.setLocalGetDelayMs(0.5);

    const t0 = performance.now();
    for (let i = 0; i < 500; i += 1) {
      await bg.getSourcingSettings();
    }
    const totalMs = performance.now() - t0;
    mockChrome.setLocalGetDelayMs(0);
    results.sourcingSettings = {
      calls: 500,
      storageGetCount: mockChrome.getLocalGetCount(),
      totalMs: round(totalMs),
    };
  }

  // ---- Benchmark 5a: SWR catalogs (MP & CK expired, 200ms network latency) ----
  {
    bg.resetCachesForTesting();
    mockChrome.localStore.mpSealedCatalog = {
      fetchedAt: 0,
      asOf: '2026-12-30T00:00:00Z',
      etag: '"mp-v1"',
      items: [{ tcgplayer_product_id: 238746, url: 'https://manapool.com/sealed/afr/collector-booster-pack', low_price: 3998, price_market: 4200, available_quantity: 5, name: 'AFR Collector Pack' }],
    };
    mockChrome.localStore.ckSealedCatalog = {
      fetchedAt: 0,
      etag: '"ck-v1"',
      meta: { base_url: 'https://www.cardkingdom.com/' },
      data: [{ id: 1, name: 'Collector Booster Pack', edition: 'Adventures in the Forgotten Realms', qty_retail: 5, price_retail: '39.99', url: 'catalog/afr' }],
    };
    mockChrome.localStore.sourcingSettings = {
      stores: [],
      ebay: { enabled: false },
      serpapi: { enabled: false },
      direct: { cardKingdom: { enabled: true }, forgeAndFire: { enabled: false } },
    };

    let ckIfNoneMatch = null;
    let mpFetchCount = 0;
    let ckFetchCount = 0;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('manapool.com/api/v1/prices/sealed')) {
        await sleep(200);
        mpFetchCount += 1;
        return new Response(null, { status: 304 });
      }
      if (u.includes('api.cardkingdom.com/api/sealed_pricelist')) {
        await sleep(200);
        ckFetchCount += 1;
        ckIfNoneMatch = opts.headers?.['If-None-Match'] ?? null;
        return new Response(null, { status: 304 });
      }
      return makeJsonResponse({});
    };

    const t0Mp = performance.now();
    await bg.ensureManaPoolCatalog(false);
    const mpSwrMs = performance.now() - t0Mp;

    const t0Ck = performance.now();
    if (typeof bg.ensureCardKingdomCatalog === 'function') {
      await bg.ensureCardKingdomCatalog(false);
    } else {
      await bg.getSourcingOffers({
        productName: 'Adventures in the Forgotten Realms Collector Booster Pack',
        referenceLow: 42.99,
        forceRefresh: false,
      });
    }
    const ckSwrMs = performance.now() - t0Ck;

    if (typeof bg.flushBackgroundRefreshesForTesting === 'function') {
      await bg.flushBackgroundRefreshesForTesting();
    } else {
      await sleep(250);
    }

    results.swrCatalogs = {
      mpExpiredReturnMs: round(mpSwrMs),
      ckExpiredReturnMs: round(ckSwrMs),
      mpFetchCount,
      ckFetchCount,
      ckSentIfNoneMatch: Boolean(ckIfNoneMatch),
    };
  }

  // ---- Benchmark 4: MV3 cold-start recovery (chrome.storage.session) ----
  {
    bg.resetCachesForTesting();
    for (const k of Object.keys(mockChrome.localStore)) delete mockChrome.localStore[k];
    for (const k of Object.keys(mockChrome.sessionStore)) delete mockChrome.sessionStore[k];

    mockChrome.localStore.sourcingSettings = {
      stores: [{ id: 's1', name: 'Test Store', domain: 'example-mtg.myshopify.com', enabled: true, freeShipThreshold: 150, flatShipping: 9.99, currency: 'USD' }],
      ebay: { enabled: true, clientId: 'cid', clientSecret: 'csec', minFeedbackPct: 99, minFeedbackScore: 100, requireTopRated: false, pastSellers: [] },
      serpapi: { enabled: false },
      direct: { cardKingdom: { enabled: false }, forgeAndFire: { enabled: false } },
    };
    mockChrome.localStore.mpSealedCatalog = {
      fetchedAt: Date.now(),
      asOf: '2026-12-31T00:00:00Z',
      etag: '"mp-v1"',
      items: [{ tcgplayer_product_id: 238746, url: 'https://manapool.com/sealed/afr/collector-booster-pack', low_price: 3998, price_market: 4200, available_quantity: 5, name: 'Adventures in the Forgotten Realms Collector Booster Pack' }],
    };

    const ndjson = buildRealisticManaPoolNdjson(10);
    let fetchCount = 0;
    let ebayOauthCount = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      fetchCount += 1;
      await sleep(50);
      if (u.includes('api.ebay.com/identity/v1/oauth2/token')) {
        ebayOauthCount += 1;
        return makeJsonResponse({ access_token: 'tok-123', expires_in: 7200 });
      }
      if (u.includes('api.ebay.com/buy/browse/v1/item_summary/search')) {
        return makeJsonResponse({ itemSummaries: [] });
      }
      if (u.includes('example-mtg.myshopify.com')) {
        return makeJsonResponse({ resources: { results: { products: [] } } });
      }
      if (u.includes('__data.json')) {
        return new Response(ndjson, { status: 200 });
      }
      if (u.includes('mp-search-api.tcgplayer.com/v2/product/') && u.includes('/details')) {
        return makeJsonResponse({ productId: 238746, productName: 'Adventures in the Forgotten Realms Collector Booster Pack', sealed: true, lowestPrice: 38, lowestPriceWithShipping: 42.99, marketPrice: 44 });
      }
      if (u.includes('/listings')) {
        return makeJsonResponse({ results: [{ totalResults: 1, results: [{ price: 38, shippingPrice: 4.99, quantity: 2, listingType: 'standard' }] }] });
      }
      if (u.includes('/latestsales')) {
        return makeJsonResponse({ data: [] });
      }
      if (u.includes('store.tcgplayer.com/admin/product/manage/')) {
        return new Response('<html>login</html>', { status: 401 });
      }
      if (u.includes('infinite-api.tcgplayer.com/price/history/')) {
        return makeJsonResponse({ result: [] });
      }
      if (u.includes('recent_sales_sealed')) {
        return makeJsonResponse([]);
      }
      return makeJsonResponse({});
    };

    const tcgUrl = 'https://www.tcgplayer.com/product/238746';
    await bg.getComparison(tcgUrl, false);
    await bg.getPriceHistory({ tcgplayerId: 238746, sealedMtgjsonId: 'mtgjson-sealed-uuid-afr-collector-pack', windowKey: '1M' });
    await bg.getSourcingOffers({ productName: 'Adventures in the Forgotten Realms Collector Booster Pack', referenceLow: 42.99 });

    if (typeof bg.flushSessionPersistForTesting === 'function') {
      await bg.flushSessionPersistForTesting();
    } else {
      await sleep(80);
    }

    // Simulate MV3 worker idle termination (memory wiped, storage.local & storage.session survive)
    if (typeof bg.resetMemoryCachesOnlyForTesting === 'function') {
      bg.resetMemoryCachesOnlyForTesting();
    } else {
      bg.resetCachesForTesting();
    }

    fetchCount = 0;
    ebayOauthCount = 0;
    const t0 = performance.now();
    await bg.getComparison(tcgUrl, false);
    await bg.getPriceHistory({ tcgplayerId: 238746, sealedMtgjsonId: 'mtgjson-sealed-uuid-afr-collector-pack', windowKey: '1M' });
    await bg.getSourcingOffers({ productName: 'Adventures in the Forgotten Realms Collector Booster Pack', referenceLow: 42.99 });
    const coldReloadMs = performance.now() - t0;

    results.mv3ColdStart = {
      fetchCount,
      ebayOauthCount,
      coldReloadMs: round(coldReloadMs),
    };
  }

  // ---- Benchmark 7: Global TCGplayer signed-out short-circuit (10 distinct products) ----
  {
    bg.resetCachesForTesting();
    mockChrome.localStore.mpSealedCatalog = {
      fetchedAt: Date.now(),
      asOf: '2026-12-31T00:00:00Z',
      etag: '"mp-v1"',
      items: [],
    };
    let storeFetchCount = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('store.tcgplayer.com/admin/product/manage/')) {
        storeFetchCount += 1;
        await sleep(60);
        return new Response('<html>login</html>', { status: 401 });
      }
      if (u.includes('/details')) {
        return makeJsonResponse({ productId: 1, productName: 'Test Box', sealed: true, lowestPrice: 100 });
      }
      if (u.includes('/listings')) {
        return makeJsonResponse({ results: [{ totalResults: 0, results: [] }] });
      }
      return makeJsonResponse({ data: [] });
    };

    const t0 = performance.now();
    for (let i = 0; i < 10; i += 1) {
      await bg.getComparison(`https://www.tcgplayer.com/product/${300000 + i}`, false);
    }
    const totalMs = performance.now() - t0;

    results.tcgSignedOut = {
      productsVisited: 10,
      storeFetchCount,
      totalMs: round(totalMs),
    };
  }

  // ---- Sidepanel benchmarks: 1 (Canonical URL dedupe), 2 (Delayed skeleton), 3 (In-panel LRU), 8b (applyHistoryHover) ----
  const urlA = 'https://www.tcgplayer.com/product/238746/afr-collector-booster-pack';
  const urlB = 'https://www.tcgplayer.com/product/999001/mh2-collector-booster-box';

  // Benchmark 1: Canonical URL dedupe
  {
    const env = createSidepanelMockEnv({
      initialUrl: urlA,
      sendMessageImpl: async (msg) => {
        await sleep(2);
        if (msg.type === 'GET_COMPARISON') return { ok: true, result: makeSampleComparison(msg.url) };
        if (msg.type === 'GET_HISTORY') return { ok: true, result: makeSampleHistory(30) };
        if (msg.type === 'GET_SOURCING') return { ok: true, result: makeSampleSourcing('Test') };
        return { ok: true };
      },
    });
    await mountFreshSidepanel(env);
    env.resetCounters();

    const cosmeticUrls = [
      `${urlA}?Language=English`,
      `${urlA}?Language=English&Condition=Unopened`,
      `${urlA}?utm_source=test`,
      `${urlA}#reviews`,
      `${urlA}/`,
      `${urlA}/?page=1`,
      `${urlA}?filter_ProductType=Sealed`,
      `${urlA}?tab=listings`,
      `${urlA}?sort=price#top`,
      `${urlA}`,
    ];
    for (const u of cosmeticUrls) {
      env.emitTabChanged(u, 1);
    }
    await sleep(60);

    results.canonicalDedupe = {
      cosmeticUpdates: cosmeticUrls.length,
      getComparisonCalls: env.counters.getComparisonCalls,
      skeletonRenders: env.counters.skeletonRenders,
    };
  }

  // Benchmark 2: Delayed loading skeleton (10 fast hits @ 5ms, 2 slow misses @ 150ms)
  {
    let ipcDelayMs = 5;
    const env = createSidepanelMockEnv({
      initialUrl: 'https://example.com/',
      sendMessageImpl: async (msg) => {
        await sleep(ipcDelayMs);
        if (msg.type === 'GET_COMPARISON') return { ok: true, result: makeSampleComparison(msg.url, `Product ${msg.url}`) };
        if (msg.type === 'GET_HISTORY') return { ok: true, result: makeSampleHistory(30) };
        if (msg.type === 'GET_SOURCING') return { ok: true, result: makeSampleSourcing('Test') };
        return { ok: true };
      },
    });
    await mountFreshSidepanel(env);

    // 10 fast cache hits (distinct product URLs so we specifically measure skeleton delay, not LRU)
    env.resetCounters();
    ipcDelayMs = 5;
    for (let i = 0; i < 10; i += 1) {
      env.emitTabChanged(`https://www.tcgplayer.com/product/${400000 + i}`, 1);
      await sleep(25);
    }
    const fastHitSkeletons = env.counters.skeletonRenders;

    // 2 slow network misses
    env.resetCounters();
    ipcDelayMs = 150;
    for (let i = 0; i < 2; i += 1) {
      env.emitTabChanged(`https://www.tcgplayer.com/product/${500000 + i}`, 1);
      await sleep(200);
    }
    const slowMissSkeletons = env.counters.skeletonRenders;

    results.delayedSkeleton = {
      fastHits: 10,
      fastHitSkeletons,
      slowMisses: 2,
      slowMissSkeletons,
    };
  }

  // Benchmark 3: In-panel LRU cache (20 tab switches A <-> B @ 3ms IPC)
  {
    const env = createSidepanelMockEnv({
      initialUrl: urlA,
      sendMessageImpl: async (msg) => {
        await sleep(3);
        if (msg.type === 'GET_COMPARISON') {
          const isB = msg.url.includes('999001');
          return { ok: true, result: makeSampleComparison(msg.url, isB ? 'MH2 Box' : 'AFR Pack', isB ? 999001 : 238746) };
        }
        if (msg.type === 'GET_HISTORY') return { ok: true, result: makeSampleHistory(30) };
        if (msg.type === 'GET_SOURCING') return { ok: true, result: makeSampleSourcing('Test') };
        return { ok: true };
      },
    });
    await mountFreshSidepanel(env);
    // Warm Tab B once
    env.emitTabChanged(urlB, 1);
    await sleep(40);

    env.resetCounters();
    const t0 = performance.now();
    for (let i = 0; i < 20; i += 1) {
      env.emitTabChanged(i % 2 === 0 ? urlA : urlB, 1);
      await sleep(10);
    }
    const totalMs = performance.now() - t0;

    results.panelLru = {
      switches: 20,
      sendMessageTotal: env.counters.sendMessageTotal,
      getComparisonCalls: env.counters.getComparisonCalls,
      totalMs: round(totalMs),
    };
  }

  // Benchmark 8b: applyHistoryHover (120 pointermove events sweeping 30 points, 4 events per frame)
  {
    const env = createSidepanelMockEnv({
      initialUrl: urlA,
      sendMessageImpl: async (msg) => {
        if (msg.type === 'GET_COMPARISON') return { ok: true, result: makeSampleComparison(msg.url) };
        if (msg.type === 'GET_HISTORY') return { ok: true, result: makeSampleHistory(30) };
        if (msg.type === 'GET_SOURCING') return { ok: true, result: makeSampleSourcing('Test') };
        return { ok: true };
      },
    });
    await mountFreshSidepanel(env);
    await sleep(40);

    const cardEl = env.getEl('history-card');
    const svgEl = env.getEl('history-sparkline-svg');
    env.resetCounters();

    const totalEvents = 120;
    for (let i = 0; i < totalEvents; i += 1) {
      const pointIdx = Math.floor(i / 4);
      const clientX = Math.min(344, Math.max(0, (pointIdx / 29) * 344));
      cardEl.dispatchEvent('pointermove', {
        clientX,
        target: {
          closest(sel) {
            return sel === '#history-sparkline-svg' ? svgEl : null;
          },
        },
      });
      if (i % 4 === 3) {
        env.flushRaf();
      }
    }
    env.flushRaf();

    results.historyHover = {
      events: totalEvents,
      getElementById: env.counters.getElementById,
      getBoundingClientRect: env.counters.getBoundingClientRect,
      innerHtmlWrites: env.counters.innerHtmlWrites,
      setAttribute: env.counters.setAttribute,
    };
  }

  return results;
}

const results = await runBenchmarks();

if (outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
}

console.log('=== Issue #55 Benchmark Results ===');
console.log(JSON.stringify(results, null, 2));

if (comparePath && fs.existsSync(comparePath)) {
  const base = JSON.parse(fs.readFileSync(comparePath, 'utf8'));
  console.log('\n=== Before vs After Comparison ===');
  for (const key of Object.keys(results)) {
    console.log(`\n[${key}]`);
    const bObj = base[key] || {};
    const aObj = results[key] || {};
    for (const metric of Object.keys(aObj)) {
      const bv = bObj[metric];
      const av = aObj[metric];
      if (typeof bv === 'number' && typeof av === 'number' && bv !== 0) {
        const diff = av - bv;
        const pct = ((diff / bv) * 100).toFixed(1);
        const sign = diff > 0 ? '+' : '';
        console.log(`  ${metric}: ${bv} -> ${av} (${sign}${round(diff, 3)}, ${sign}${pct}%)`);
      } else {
        console.log(`  ${metric}: ${bv} -> ${av}`);
      }
    }
  }
}

process.exit(0);
