import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const args = process.argv.slice(2);
function getArg(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
}

const outPath = getArg('--out');
const comparePath = getArg('--compare');

function sleep(ms, signal = undefined) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function round(n, digits = 2) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function makeJsonResponse(data, { status = 200, headers = {} } = {}) {
  return new Response(status === 304 ? null : JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function createMockChrome() {
  const localStore = {};
  const sessionStore = {};
  const runtimeMessageListeners = [];
  const runtimeConnectListeners = [];
  const tabsUpdatedListeners = [];
  const tabsActivatedListeners = [];
  const sidepanelMessageListeners = [];
  const sidepanelUpdates = [];

  const chromeObj = {
    windows: { async getCurrent() { return { id: 1 }; } },
    tabs: {
      async query() { return [{ url: '', windowId: 1 }]; },
      async get(tabId) { return { id: tabId, url: '', windowId: 1, active: true }; },
      onActivated: { addListener(fn) { tabsActivatedListeners.push(fn); } },
      onUpdated: { addListener(fn) { tabsUpdatedListeners.push(fn); } },
    },
    storage: {
      local: {
        async get(key) {
          if (typeof key === 'string') return { [key]: localStore[key] };
          if (Array.isArray(key)) {
            const out = {};
            for (const k of key) out[k] = localStore[k];
            return out;
          }
          return { ...localStore };
        },
        async set(obj) {
          Object.assign(localStore, obj);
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
      onChanged: { addListener() {} },
    },
    runtime: {
      onMessage: {
        addListener(fn) {
          runtimeMessageListeners.push(fn);
        },
      },
      onConnect: {
        addListener(fn) {
          runtimeConnectListeners.push(fn);
        },
      },
      connect({ name } = {}) {
        const disconnectListeners = [];
        const port = {
          name: name || '',
          onDisconnect: {
            addListener(fn) { disconnectListeners.push(fn); },
          },
          onMessage: { addListener() {} },
          disconnect() {
            for (const fn of disconnectListeners) fn(port);
          },
        };
        for (const fn of runtimeConnectListeners) fn(port);
        return port;
      },
      sendMessage(msg) {
        if (msg?.type === 'SOURCING_UPDATE') {
          sidepanelUpdates.push(msg);
          for (const fn of sidepanelMessageListeners) fn(msg);
          return Promise.resolve();
        }
        if (msg?.type === 'ACTIVE_TAB_CHANGED') {
          return Promise.resolve();
        }
        return new Promise((resolve) => {
          let handled = false;
          for (const fn of runtimeMessageListeners) {
            const res = fn(msg, {}, (reply) => {
              handled = true;
              resolve(reply);
            });
            if (res === true) {
              handled = true;
              break;
            }
          }
          if (!handled) resolve(undefined);
        });
      },
    },
  };

  return {
    chrome: chromeObj,
    localStore,
    sessionStore,
    sidepanelUpdates,
    onSidepanelMessage(fn) { sidepanelMessageListeners.push(fn); },
    emitTabUpdated(tabId, changeInfo, tab) {
      for (const fn of tabsUpdatedListeners) fn(tabId, changeInfo, tab);
    },
    resetUpdates() { sidepanelUpdates.length = 0; },
    sendToBackground(msg) {
      return chromeObj.runtime.sendMessage(msg);
    },
  };
}

function buildManaPoolNdjson(sealedId = '4278c6c0-f7ca-5c8b-abfc-5a4537315a22') {
  return JSON.stringify({
    type: 'data',
    nodes: [
      {
        type: 'data',
        data: [
          { product: 1, listings: 2 },
          { id: 3, name: 4 },
          [5],
          sealedId,
          'Adventures in the Forgotten Realms Collector Booster Pack',
          { priceCents: 6, quantityAvailable: 7, sellerId: 8, country: 9, product: 10 },
          3998,
          3,
          'seller-1',
          'US',
          { languageId: 11, mtgjsonId: 3 },
          'EN',
        ],
      },
    ],
  });
}

function buildTcgManageHtml() {
  return `<html><body><script>
    var config = {
      'pricing-settings': {
        isStaged: false,
        searchResults: ${JSON.stringify([
          {
            ProductId: 238746,
            ConditionName: 'Unopened',
            Quantity: 11,
            PendingQuantity: 0,
            Price: 12.6,
            ShippingPrice: 0,
            SellerHasLowestPrice: false,
            IsCustomListing: false,
          },
        ])},
        returnUrl: '/admin/product/catalog'
      }
    };
  </script></body></html>`;
}

const SAMPLE_CATALOG = {
  meta: { as_of: '2026-12-31T00:00:00Z' },
  data: [
    {
      product_id: 'mp-prod-1',
      tcgplayer_product_id: 238746,
      set_code: 'AFR',
      name: 'AFR Collector Booster Pack',
      language_id: 'EN',
      low_price: 3998,
      price_market: 4200,
      available_quantity: 5,
      url: 'https://manapool.com/sealed/afr/collector-booster-pack',
    },
  ],
};

function makeFetchMock(latencies = {}, options = {}) {
  const counts = {};
  const timestamps = {};

  function bump(key) {
    counts[key] = (counts[key] || 0) + 1;
    if (!timestamps[key]) timestamps[key] = { start: performance.now(), end: null };
    return key;
  }

  function finish(key) {
    if (timestamps[key] && timestamps[key].end == null) {
      timestamps[key].end = performance.now();
    }
  }

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const signal = init?.signal;

    if (u.includes('api/v1/prices/sealed')) {
      const k = bump('catalog');
      await sleep(latencies.catalog ?? 50, signal);
      finish(k);
      return makeJsonResponse(SAMPLE_CATALOG);
    }
    if (u.includes('/__data.json')) {
      const k = bump('mpDepth');
      await sleep(latencies.mpDepth ?? 50, signal);
      finish(k);
      return new Response(buildManaPoolNdjson(), { status: 200 });
    }
    if (u.includes('/rest/v1/recent_sales_sealed')) {
      const isHistory = u.includes('created_at=gte.');
      const k = bump(isHistory ? 'mpHistory' : 'mpSales');
      await sleep((isHistory ? latencies.mpHistory : latencies.mpSales) ?? 50, signal);
      finish(k);
      const rows = [
        { id: 1, created_at: '2026-12-30T12:00:00Z', price: 41.5, quantity: 2, language_id: 'EN' },
      ];
      return makeJsonResponse(rows);
    }
    if (u.includes('/v2/product/') && u.includes('/details')) {
      const k = bump('tcgDetails');
      await sleep(latencies.tcgDetails ?? 50, signal);
      finish(k);
      return makeJsonResponse({
        productId: 238746,
        productName: 'AFR Collector Booster Pack',
        setName: 'Adventures in the Forgotten Realms',
        setCode: 'AFR',
        sealed: true,
        lowestPrice: 38,
        lowestPriceWithShipping: 42.99,
        marketPrice: 44,
        medianPrice: 43,
        listings: 10,
        sellers: 8,
      });
    }
    if (u.includes('/v1/product/') && u.includes('/listings')) {
      const k = bump('tcgListings');
      await sleep(latencies.tcgListings ?? 50, signal);
      finish(k);
      return makeJsonResponse({
        results: [
          {
            totalResults: 1,
            results: [{ price: 42, shippingPrice: 0, quantity: 3, listingType: 'standard' }],
          },
        ],
      });
    }
    if (u.includes('/v2/product/') && u.includes('/latestsales')) {
      const k = bump('tcgSales');
      await sleep(latencies.tcgSales ?? 50, signal);
      finish(k);
      return makeJsonResponse({ data: [] });
    }
    if (u.includes('store.tcgplayer.com/admin/product/manage/')) {
      const k = bump('tcgInventory');
      await sleep(latencies.tcgInventory ?? 50, signal);
      finish(k);
      return new Response(buildTcgManageHtml(), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (u.includes('infinite-api.tcgplayer.com/price/history/')) {
      const k = bump('tcgHistory');
      await sleep(latencies.tcgHistory ?? 50, signal);
      finish(k);
      return makeJsonResponse({
        count: 1,
        result: [{ buckets: [{ bucketStartDate: '2026-12-20', marketPrice: '41.00', quantitySold: '3' }] }],
      });
    }
    if (options.shopifyHandler) {
      return options.shopifyHandler(u, init, bump, finish);
    }
    if (u.includes('/search/suggest.json')) {
      const k = bump('shopify');
      await sleep(latencies.shopify ?? 50, signal);
      finish(k);
      return makeJsonResponse({
        resources: {
          results: {
            products: [
              {
                title: 'AFR Collector Booster Pack',
                price: '36.00',
                available: true,
                url: '/products/afr-collector-pack',
              },
            ],
          },
        },
      });
    }
    if (u.includes('cardkingdom') || u.includes('forgeandfire')) {
      return makeJsonResponse({ data: [] });
    }
    throw new Error(`Unexpected mock URL: ${u}`);
  };

  return { fetchImpl, counts, timestamps };
}

function createDomMockForSidepanel(initialUrl, chromeObj) {
  const elements = new Map();
  const makeClassList = () => {
    const s = new Set();
    return {
      add(...cls) { cls.forEach((c) => s.add(c)); },
      remove(...cls) { cls.forEach((c) => s.delete(c)); },
      toggle(c, force) { if (force) s.add(c); else s.delete(c); },
      contains(c) { return s.has(c); },
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) {
      let html = '';
      elements.set(id, {
        id,
        textContent: '',
        classList: makeClassList(),
        dataset: {},
        style: {},
        isConnected: true,
        get innerHTML() { return html; },
        set innerHTML(val) { html = String(val ?? ''); },
        setAttribute() {},
        getBoundingClientRect() { return { left: 0, top: 0, width: 344, height: 68 }; },
        addEventListener() {},
        dispatchEvent() {},
        querySelectorAll() { return []; },
        contains() { return false; },
      });
    }
    return elements.get(id);
  };

  chromeObj.tabs.query = async () => [{ url: initialUrl, windowId: 1 }];
  globalThis.document = { getElementById: getEl };
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  return { getEl };
}

async function runBenchmarks() {
  const results = {};
  const mockEnv = createMockChrome();
  globalThis.chrome = mockEnv.chrome;

  const bg = await import('../background.js');

  // -------------------------------------------------------------------------
  // 1. manaPoolColdLoad
  // -------------------------------------------------------------------------
  {
    bg.resetCachesForTesting();
    const { fetchImpl, counts } = makeFetchMock({
      catalog: 300,
      mpDepth: 250,
      mpSales: 180,
      tcgDetails: 180,
      tcgListings: 180,
      tcgSales: 180,
      tcgInventory: 900,
    });
    globalThis.fetch = fetchImpl;

    const t0 = performance.now();
    const res = await bg.getComparison('https://manapool.com/sealed/afr/collector-booster-pack', false);
    const ttfdMs = performance.now() - t0;

    results.manaPoolColdLoad = {
      ttfdMs: round(ttfdMs),
      status: res.status,
      hasDepth: Boolean(res.manapoolDepth),
      hasSales: Boolean(res.manapoolSales),
      totalCatalogCalls: counts.catalog || 0,
    };
  }

  // -------------------------------------------------------------------------
  // 2. manaPoolSalesParallel (revisit with forceRefresh after learning slug->id)
  // -------------------------------------------------------------------------
  {
    bg.resetCachesForTesting();
    const warmMock = makeFetchMock({
      catalog: 10,
      mpDepth: 10,
      mpSales: 10,
      tcgDetails: 10,
      tcgListings: 10,
      tcgSales: 10,
      tcgInventory: 10,
    });
    globalThis.fetch = warmMock.fetchImpl;
    await bg.getComparison('https://manapool.com/sealed/afr/collector-booster-pack', false);

    const refreshMock = makeFetchMock({
      catalog: 50,
      mpDepth: 250,
      mpSales: 200,
      tcgDetails: 80,
      tcgListings: 80,
      tcgSales: 80,
      tcgInventory: 50,
    });
    globalThis.fetch = refreshMock.fetchImpl;

    const t0 = performance.now();
    await bg.getComparison('https://manapool.com/sealed/afr/collector-booster-pack', true);
    const totalMs = performance.now() - t0;
    const mpStart = Math.min(
      refreshMock.timestamps.mpDepth?.start ?? Infinity,
      refreshMock.timestamps.mpSales?.start ?? Infinity
    );
    const mpEnd = Math.max(
      refreshMock.timestamps.mpDepth?.end ?? 0,
      refreshMock.timestamps.mpSales?.end ?? 0
    );
    const depthAndSalesMs = Number.isFinite(mpStart) && mpEnd > mpStart ? mpEnd - mpStart : 0;

    results.manaPoolSalesParallel = {
      depthAndSalesMs: round(depthAndSalesMs),
      totalMs: round(totalMs),
    };
  }

  // -------------------------------------------------------------------------
  // 3. tcgSlowInventory
  // -------------------------------------------------------------------------
  {
    bg.resetCachesForTesting();
    // Pre-warm catalog
    globalThis.fetch = makeFetchMock({ catalog: 10 }).fetchImpl;
    await bg.ensureManaPoolCatalog(false);

    const slowMock = makeFetchMock({
      catalog: 10,
      tcgDetails: 150,
      tcgListings: 180,
      tcgSales: 160,
      mpDepth: 220,
      mpSales: 150,
      tcgInventory: 1000,
    });
    globalThis.fetch = slowMock.fetchImpl;

    const t0 = performance.now();
    const res = await bg.getComparison('https://www.tcgplayer.com/product/238746/afr-collector-pack', false, {
      prefetchPhase2: true,
    });
    const ttfdMs = performance.now() - t0;

    let inv = res.sellerInventory?.tcgplayer || null;
    if (!inv && typeof bg.getTcgplayerSellerInventory === 'function') {
      inv = await bg.getTcgplayerSellerInventory(238746, false);
    }
    const inventoryReadyMs = performance.now() - t0;

    results.tcgSlowInventory = {
      ttfdMs: round(ttfdMs),
      inventoryReadyMs: round(inventoryReadyMs),
      invStatus: inv?.status || null,
      invQty: inv?.quantity ?? null,
    };
  }

  // -------------------------------------------------------------------------
  // 4. phase2EarlyStart (end-to-end sidepanel + background)
  // -------------------------------------------------------------------------
  {
    bg.resetCachesForTesting();
    globalThis.fetch = makeFetchMock({ catalog: 10 }).fetchImpl;
    await bg.ensureManaPoolCatalog(false);

    const phase2Mock = makeFetchMock({
      catalog: 10,
      tcgDetails: 180,
      tcgListings: 220,
      tcgSales: 200,
      mpDepth: 320,
      mpSales: 180,
      tcgInventory: 150,
      tcgHistory: 250,
      mpHistory: 200,
      shopify: 300,
    });
    globalThis.fetch = phase2Mock.fetchImpl;

    // Disable CK/FF for deterministic sourcing measurement
    await bg.saveSourcingSettings({
      stores: [{ id: 's1', name: 'Fast Shop', domain: 'fastshop.example', enabled: true, freeShipThreshold: 100, flatShipping: 5, currency: 'USD' }],
      direct: {
        cardKingdom: { enabled: false, freeShipThreshold: 0, flatShipping: 0 },
        forgeAndFire: { enabled: false, freeShipThreshold: 0, flatShipping: 0 },
      },
      ebay: { enabled: false },
      serpapi: { enabled: false },
    });

    const t0 = performance.now();
    let ttfdMs = 0;
    let historyReadyMs = 0;
    let sourcingReadyMs = 0;

    const origSend = mockEnv.chrome.runtime.sendMessage;
    const origSendWrapped = (msg) => {
      return origSend(msg).then((reply) => {
        const dt = performance.now() - t0;
        if (msg?.type === 'GET_COMPARISON' && ttfdMs === 0) ttfdMs = dt;
        if (msg?.type === 'GET_HISTORY' && historyReadyMs === 0) historyReadyMs = dt;
        if (msg?.type === 'GET_SOURCING' && sourcingReadyMs === 0) sourcingReadyMs = dt;
        return reply;
      });
    };
    mockEnv.chrome.runtime.sendMessage = origSendWrapped;

    createDomMockForSidepanel('https://www.tcgplayer.com/product/238746/afr-collector-pack', mockEnv.chrome);
    await import(`../sidepanel.js?bench=${Date.now()}`);

    // Wait for all three phases to finish
    const deadline = performance.now() + 3000;
    while ((ttfdMs === 0 || historyReadyMs === 0 || sourcingReadyMs === 0) && performance.now() < deadline) {
      await sleep(15);
    }
    mockEnv.chrome.runtime.sendMessage = origSend;

    results.phase2EarlyStart = {
      ttfdMs: round(ttfdMs),
      historyReadyMs: round(historyReadyMs),
      sourcingReadyMs: round(sourcingReadyMs),
    };
  }

  // -------------------------------------------------------------------------
  // 5. tabPrestart
  // -------------------------------------------------------------------------
  {
    bg.resetCachesForTesting();
    globalThis.fetch = makeFetchMock({ catalog: 10 }).fetchImpl;
    await bg.ensureManaPoolCatalog(false);

    const prestartMock = makeFetchMock({
      catalog: 10,
      tcgDetails: 300,
      tcgListings: 320,
      tcgSales: 300,
      mpDepth: 350,
      mpSales: 150,
      tcgInventory: 100,
    });
    globalThis.fetch = prestartMock.fetchImpl;

    const port = mockEnv.chrome.runtime.connect({ name: 'sidepanel' });
    const url = 'https://www.tcgplayer.com/product/238746/afr-collector-pack';
    mockEnv.emitTabUpdated(1, { url }, { active: true, url, windowId: 1 });
    await sleep(200); // simulate webpage loading

    const t0 = performance.now();
    await mockEnv.sendToBackground({ type: 'GET_COMPARISON', url, forceRefresh: false, prefetchPhase2: true });
    const panelWaitMs = performance.now() - t0;
    port.disconnect();

    results.tabPrestart = {
      panelWaitMs: round(panelWaitMs),
      tcgDetailsFetches: prestartMock.counts.tcgDetails || 0,
    };
  }

  // -------------------------------------------------------------------------
  // 6. sourcingSoftDeadlineAndHealth
  // -------------------------------------------------------------------------
  {
    bg.resetCachesForTesting();
    const stores = [];
    for (let i = 1; i <= 12; i += 1) {
      stores.push({
        id: `fast-${i}`,
        name: `Fast Store ${i}`,
        domain: `fast${i}.example`,
        enabled: true,
        freeShipThreshold: 0,
        flatShipping: 0,
        currency: 'USD',
      });
    }
    stores.push({
      id: 'slow-winner',
      name: 'Slow Winner',
      domain: 'slow-winner.example',
      enabled: true,
      freeShipThreshold: 0,
      flatShipping: 0,
      currency: 'USD',
    });
    stores.push({
      id: 'dead-hang',
      name: 'Dead Hang',
      domain: 'dead-hang.example',
      enabled: true,
      freeShipThreshold: 0,
      flatShipping: 0,
      currency: 'USD',
    });

    await bg.saveSourcingSettings({
      stores,
      direct: {
        cardKingdom: { enabled: false, freeShipThreshold: 0, flatShipping: 0 },
        forgeAndFire: { enabled: false, freeShipThreshold: 0, flatShipping: 0 },
      },
      ebay: { enabled: false },
      serpapi: { enabled: false },
    });

    const shopifyHandler = async (u, init) => {
      const signal = init?.signal;
      if (u.includes('dead-hang.example')) {
        await sleep(7000, signal);
        return makeJsonResponse({ resources: { results: { products: [] } } });
      }
      if (u.includes('slow-winner.example')) {
        await sleep(1500, signal);
        return makeJsonResponse({
          resources: {
            results: {
              products: [{ title: 'AFR Collector Booster Pack', price: '29.00', available: true, url: '/products/afr-slow' }],
            },
          },
        });
      }
      const match = u.match(/fast(\d+)\.example/);
      const idx = match ? Number(match[1]) : 1;
      await sleep(120 + idx * 10, signal);
      const products = idx === 3
        ? [{ title: 'AFR Collector Booster Pack', price: '34.00', available: true, url: '/products/afr-fast3' }]
        : idx === 7
          ? [{ title: 'AFR Collector Booster Pack', price: '37.00', available: true, url: '/products/afr-fast7' }]
          : [];
      return makeJsonResponse({ resources: { results: { products } } });
    };

    globalThis.fetch = makeFetchMock({}, { shopifyHandler }).fetchImpl;

    // Run 1: measure first deals vs full settle
    mockEnv.resetUpdates();
    let finalUpdatePromise = null;
    const t0 = performance.now();
    const firstReply = await mockEnv.sendToBackground({
      type: 'GET_SOURCING',
      requestId: 101,
      productName: 'AFR Collector Booster Pack',
      referenceLow: 40,
      forceRefresh: false,
      softDeadlineMs: 1200,
    });
    const firstDealsMs = performance.now() - t0;

    let fullSettleMs = firstDealsMs;
    let finalOffers = firstReply?.result?.offers || [];
    if (firstReply?.result?.partial) {
      finalUpdatePromise = new Promise((resolve) => {
        const listener = (msg) => {
          if (msg?.type === 'SOURCING_UPDATE' && msg.requestId === 101) {
            resolve(msg.result);
          }
        };
        mockEnv.onSidepanelMessage(listener);
        if (mockEnv.sidepanelUpdates.length > 0) {
          resolve(mockEnv.sidepanelUpdates[mockEnv.sidepanelUpdates.length - 1].result);
        }
      });
      const updated = await finalUpdatePromise;
      fullSettleMs = performance.now() - t0;
      finalOffers = updated?.offers || finalOffers;
    }

    // Run 2: record 2nd consecutive timeout on dead-hang store (using a second product)
    const r2 = await bg.getSourcingOffers({
      productName: 'AFR Collector Booster Pack Two',
      referenceLow: 40,
      forceRefresh: false,
    });
    void r2;

    // Run 3: measure full settle when dead-hang is now in cooldown
    const t3 = performance.now();
    const r3 = await bg.getSourcingOffers({
      productName: 'AFR Collector Booster Pack Three',
      referenceLow: 40,
      forceRefresh: false,
    });
    const secondPageAfterFailuresMs = performance.now() - t3;
    void r3;

    results.sourcingSoftDeadlineAndHealth = {
      firstDealsMs: round(firstDealsMs),
      fullSettleMs: round(fullSettleMs),
      secondPageAfterFailuresMs: round(secondPageAfterFailuresMs),
      topOfferPrice: finalOffers[0]?.landedPrice ?? null,
      secondOfferPrice: finalOffers[1]?.landedPrice ?? null,
    };
  }

  return results;
}

const results = await runBenchmarks();

if (outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
}

console.log('=== Issue #56 Benchmark Results ===');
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
        console.log(`  ${metric}: ${bv} -> ${av} (${sign}${round(diff, 2)}, ${sign}${pct}%)`);
      } else {
        console.log(`  ${metric}: ${bv} -> ${av}`);
      }
    }
  }
}

process.exit(0);
