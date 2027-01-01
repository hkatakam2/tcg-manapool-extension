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
    {
      product_id: 'mp-prod-2',
      tcgplayer_product_id: 555002,
      set_code: 'MH2',
      name: 'MH2 Set Booster Box',
      language_id: 'EN',
      low_price: 22999,
      price_market: 23500,
      available_quantity: 8,
      url: 'https://manapool.com/sealed/mh2/set-booster-box',
    },
  ],
};

const SAMPLE_CK_CATALOG = {
  meta: { created_at: '2026-12-31T00:00:00Z' },
  data: [
    {
      id: 9001,
      name: 'AFR Collector Booster Pack',
      edition: 'Adventures in the Forgotten Realms',
      url: 'adventures-in-the-forgotten-realms/afr-collector-booster-pack',
      price_retail: '34.99',
      qty_retail: 4,
    },
  ],
};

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
          'AFR Collector Booster Pack',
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

function buildTcgManageHtml(productId = 238746) {
  return `<html><body><script>
    var config = {
      'pricing-settings': {
        isStaged: false,
        searchResults: ${JSON.stringify([
          {
            ProductId: productId,
            ConditionName: 'Unopened',
            Quantity: 11,
            PendingQuantity: 0,
            Price: 41.5,
            ShippingPrice: 0,
            SellerHasLowestPrice: true,
            IsCustomListing: false,
          },
        ])},
        returnUrl: '/admin/product/catalog'
      }
    };
  </script></body></html>`;
}

function buildTcgHistoryPayload(range = 'month') {
  const days = range === 'annual' ? 120 : range === 'semi-annual' ? 90 : range === 'quarter' ? 45 : 20;
  const now = Date.UTC(2026, 11, 31);
  const result = [];
  for (let i = 0; i < days; i += 1) {
    const dt = new Date(now - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10);
    result.push({
      bucketStartDate: dt,
      variants: [
        {
          condition: 'Unopened',
          marketPrice: String(38 + (i % 7)),
          lowSalePrice: String(36 + (i % 5)),
          highSalePrice: String(44 + (i % 5)),
          quantity: '3',
        },
      ],
    });
  }
  return { count: result.length, result };
}

function buildMpHistoryRows(days = 30) {
  const now = Date.UTC(2026, 11, 31);
  const rows = [];
  const count = Math.min(days, 60);
  for (let i = 0; i < count; i += 1) {
    const ts = new Date(now - i * Math.floor((days / count) * 86_400_000)).toISOString();
    rows.push({
      id: `sale-${days}-${i}`,
      created_at: ts,
      price: 3900 + (i % 6) * 100,
      quantity: 1 + (i % 2),
      language_id: 'EN',
    });
  }
  return rows;
}

function makeFetchMock(latencies = {}, options = {}) {
  const counts = {};
  const timestamps = [];
  let mpEtag = '"mp-etag-v1"';
  let ckEtag = '"ck-etag-v1"';

  function bump(key) {
    counts[key] = (counts[key] || 0) + 1;
    const rec = { key, start: performance.now(), end: null, status: null };
    timestamps.push(rec);
    return rec;
  }

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const signal = init?.signal;
    const headers = init?.headers || {};

    if (u.includes('serpapi.com')) {
      const rec = bump('serpapi');
      await sleep(latencies.serpapi ?? 10, signal);
      rec.status = 200;
      rec.end = performance.now();
      return makeJsonResponse({ shopping_results: [] });
    }

    if (u.includes('manapool.com/api/v1/prices/sealed')) {
      const rec = bump('mpCatalog');
      const inm = headers['If-None-Match'] || headers['if-none-match'];
      if (inm && inm === mpEtag && !options.disable304) {
        bump('mpCatalog304');
        await sleep(latencies.mpCatalog304 ?? 40, signal);
        rec.status = 304;
        rec.end = performance.now();
        return makeJsonResponse(null, { status: 304, headers: { etag: mpEtag } });
      }
      await sleep(latencies.mpCatalog ?? 250, signal);
      rec.status = 200;
      rec.end = performance.now();
      return makeJsonResponse(SAMPLE_CATALOG, { headers: { etag: mpEtag } });
    }

    if (u.includes('api.cardkingdom.com/api/sealed_pricelist')) {
      const rec = bump('ckCatalog');
      const inm = headers['If-None-Match'] || headers['if-none-match'];
      if (inm && inm === ckEtag && !options.disable304) {
        bump('ckCatalog304');
        await sleep(latencies.ckCatalog304 ?? 40, signal);
        rec.status = 304;
        rec.end = performance.now();
        return makeJsonResponse(null, { status: 304, headers: { etag: ckEtag } });
      }
      await sleep(latencies.ckCatalog ?? 300, signal);
      rec.status = 200;
      rec.end = performance.now();
      return makeJsonResponse(SAMPLE_CK_CATALOG, { headers: { etag: ckEtag } });
    }

    if (u.includes('mp-search-api.tcgplayer.com/v2/product/') && u.endsWith('/details')) {
      const rec = bump('tcgDetails');
      await sleep(latencies.tcgDetails ?? 110, signal);
      const idMatch = u.match(/product\/(\d+)\/details/);
      const productId = idMatch ? Number(idMatch[1]) : 238746;
      rec.status = 200;
      rec.end = performance.now();
      return makeJsonResponse({
        results: [
          {
            productId,
            productName: productId === 555002 ? 'MH2 Set Booster Box' : 'AFR Collector Booster Pack',
            setName: productId === 555002 ? 'Modern Horizons 2' : 'Adventures in the Forgotten Realms',
            setCode: productId === 555002 ? 'MH2' : 'AFR',
            sealed: true,
            lowestPrice: productId === 555002 ? 225 : 38.5,
            lowestPriceWithShipping: productId === 555002 ? 231.99 : 42.99,
            marketPrice: productId === 555002 ? 234 : 44.0,
            listings: 42,
            sellers: 28,
          },
        ],
      });
    }

    if (u.includes('mp-search-api.tcgplayer.com/v1/product/') && u.endsWith('/listings')) {
      const rec = bump('tcgListings');
      await sleep(latencies.tcgDepth ?? 380, signal);
      rec.status = 200;
      rec.end = performance.now();
      return makeJsonResponse({
        results: [
          {
            totalResults: 2,
            results: [
              { price: 38.5, shippingPrice: 4.49, quantity: 3, verifiedSeller: true, condition: 'Unopened', printing: 'Normal', sellerName: 'AlphaStore', sellerSales: '5000+', directProduct: false, goldSeller: true },
              { price: 41.0, shippingPrice: 0, quantity: 6, verifiedSeller: true, condition: 'Unopened', printing: 'Normal', sellerName: 'BetaGames', sellerSales: '2500+', directProduct: true, goldSeller: false },
            ],
          },
        ],
      });
    }

    if (u.includes('mpapi.tcgplayer.com/v2/product/') && u.endsWith('/latestsales')) {
      const rec = bump('tcgSales');
      await sleep(latencies.tcgSales ?? 260, signal);
      rec.status = 200;
      rec.end = performance.now();
      return makeJsonResponse({
        data: [
          { purchasePrice: 42.5, shippingPrice: 0, quantity: 2, orderDate: '2026-12-30T15:00:00Z', condition: 'Unopened', variant: 'Normal', language: 'English' },
          { purchasePrice: 41.99, shippingPrice: 0, quantity: 1, orderDate: '2026-12-29T12:00:00Z', condition: 'Unopened', variant: 'Normal', language: 'English' },
        ],
      });
    }

    if (u.includes('manapool.com/sealed/') && u.endsWith('/__data.json')) {
      const rec = bump('mpDepth');
      await sleep(latencies.mpDepth ?? 450, signal);
      rec.status = 200;
      rec.end = performance.now();
      const sealedId = u.includes('mh2') ? 'mh2-sealed-uuid-2' : '4278c6c0-f7ca-5c8b-abfc-5a4537315a22';
      return new Response(buildManaPoolNdjson(sealedId), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (u.includes('sb-api.manapool.com/rest/v1/recent_sales_sealed')) {
      const isHistory = u.includes('created_at=gte.');
      const key = isHistory ? 'mpHistory' : 'mpSales';
      const rec = bump(key);
      if (isHistory) {
        await sleep(latencies.mpHistory ?? 220, signal);
        rec.status = 200;
        rec.end = performance.now();
        const isYear = u.includes('limit=1000');
        return makeJsonResponse(buildMpHistoryRows(isYear ? 365 : 30));
      }
      await sleep(latencies.mpSales ?? 180, signal);
      rec.status = 200;
      rec.end = performance.now();
      return makeJsonResponse(buildMpHistoryRows(14).slice(0, 5));
    }

    if (u.includes('store.tcgplayer.com/admin/product/manage/')) {
      const rec = bump('tcgInventory');
      await sleep(latencies.tcgInventory ?? 600, signal);
      const idMatch = u.match(/manage\/(\d+)/);
      const productId = idMatch ? Number(idMatch[1]) : 238746;
      rec.status = 200;
      rec.end = performance.now();
      return new Response(buildTcgManageHtml(productId), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }

    if (u.includes('infinite-api.tcgplayer.com/price/history/')) {
      const rec = bump('tcgHistory');
      const rangeMatch = u.match(/range=([^&]+)/);
      const range = rangeMatch ? decodeURIComponent(rangeMatch[1]) : 'month';
      await sleep(latencies.tcgHistory ?? 220, signal);
      rec.status = 200;
      rec.end = performance.now();
      return makeJsonResponse(buildTcgHistoryPayload(range));
    }

    if (u.includes('/search/suggest.json') || u.includes('forgeandfiregaming.com')) {
      const rec = bump('sourcing');
      await sleep(latencies.sourcing ?? 30, signal);
      rec.status = 200;
      rec.end = performance.now();
      if (u.includes('forgeandfiregaming.com')) {
        return new Response('<html><body></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
      }
      return makeJsonResponse({ resources: { results: { products: [] } } });
    }

    return makeJsonResponse({});
  };

  return { fetchImpl, counts, timestamps };
}

function createConnectedMockEnv(initialUrl = '') {
  const localStore = {};
  const sessionStore = {};
  const runtimeMessageListeners = [];
  const runtimeConnectListeners = [];
  const onInstalledListeners = [];
  const onStartupListeners = [];
  const alarmListeners = [];
  const createdAlarms = [];
  const sidepanelMessageListeners = [];
  let activeUrl = initialUrl;

  const elements = new Map();
  const domEvents = [];
  const rafMap = new Map();
  let nextRaf = 1;

  function makeClassList() {
    const set = new Set();
    return {
      add(...cls) { cls.forEach((c) => set.add(c)); },
      remove(...cls) { cls.forEach((c) => set.delete(c)); },
      toggle(c, force) { if (force) set.add(c); else set.delete(c); },
      contains(c) { return set.has(c); },
    };
  }

  function getEl(id) {
    if (!elements.has(id)) {
      let html = '';
      const listeners = new Map();
      const el = {
        id,
        textContent: '',
        classList: makeClassList(),
        dataset: {},
        style: {},
        isConnected: true,
        get innerHTML() { return html; },
        set innerHTML(val) {
          html = String(val ?? '');
          domEvents.push({ ts: performance.now(), id, html });
        },
        setAttribute() {},
        getBoundingClientRect() {
          return { left: 0, top: 0, width: 344, height: 68 };
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatchEvent(type, ev = {}) {
          for (const fn of listeners.get(type) || []) fn(ev);
        },
        querySelectorAll() { return []; },
        contains() { return false; },
      };
      elements.set(id, el);
    }
    return elements.get(id);
  }

  function makePortPair(name) {
    const bgOnMessage = [];
    const bgOnDisconnect = [];
    const spOnMessage = [];
    const spOnDisconnect = [];
    let closed = false;

    const bgPort = {
      name,
      postMessage(msg) {
        if (closed) throw new Error('Port disconnected');
        queueMicrotask(() => {
          for (const fn of spOnMessage) fn(msg, spPort);
        });
      },
      onMessage: { addListener(fn) { bgOnMessage.push(fn); } },
      onDisconnect: { addListener(fn) { bgOnDisconnect.push(fn); } },
      disconnect() {
        if (closed) return;
        closed = true;
        for (const fn of bgOnDisconnect) fn(bgPort);
        for (const fn of spOnDisconnect) fn(spPort);
      },
    };

    const spPort = {
      name,
      postMessage(msg) {
        if (closed) throw new Error('Port disconnected');
        queueMicrotask(() => {
          for (const fn of bgOnMessage) fn(msg, bgPort);
        });
      },
      onMessage: { addListener(fn) { spOnMessage.push(fn); } },
      onDisconnect: { addListener(fn) { spOnDisconnect.push(fn); } },
      disconnect() {
        bgPort.disconnect();
      },
    };

    return { bgPort, spPort };
  }

  const chromeObj = {
    sidePanel: { async setPanelBehavior() {} },
    windows: { async getCurrent() { return { id: 1 }; } },
    tabs: {
      async query() { return [{ url: activeUrl, windowId: 1 }]; },
      async get(tabId) { return { id: tabId, url: activeUrl, windowId: 1, active: true }; },
      onActivated: { addListener() {} },
      onUpdated: { addListener() {} },
    },
    alarms: {
      create(name, info) { createdAlarms.push({ name, info }); },
      onAlarm: { addListener(fn) { alarmListeners.push(fn); } },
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
        async set(obj) { Object.assign(localStore, obj); },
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
        async set(obj) { Object.assign(sessionStore, obj); },
        async remove(key) {
          if (Array.isArray(key)) key.forEach((k) => delete sessionStore[k]);
          else delete sessionStore[key];
        },
      },
      onChanged: { addListener() {} },
    },
    runtime: {
      onInstalled: { addListener(fn) { onInstalledListeners.push(fn); } },
      onStartup: { addListener(fn) { onStartupListeners.push(fn); } },
      onConnect: { addListener(fn) { runtimeConnectListeners.push(fn); } },
      onMessage: {
        addListener(fn) {
          // Separate background vs sidepanel listeners by checking if called from background or sidepanel
          if (currentRegistrationTarget === 'sidepanel') {
            sidepanelMessageListeners.push(fn);
          } else {
            runtimeMessageListeners.push(fn);
          }
        },
      },
      connect({ name } = {}) {
        const { bgPort, spPort } = makePortPair(name || '');
        for (const fn of runtimeConnectListeners) fn(bgPort);
        return spPort;
      },
      sendMessage(msg) {
        if (msg?.type === 'SOURCING_UPDATE' || msg?.type === 'ACTIVE_TAB_CHANGED') {
          for (const fn of sidepanelMessageListeners) fn(msg);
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

  let currentRegistrationTarget = 'background';

  globalThis.chrome = chromeObj;
  globalThis.document = {
    getElementById(id) { return getEl(id); },
  };
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRaf++;
    rafMap.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => rafMap.delete(id);

  return {
    chrome: chromeObj,
    localStore,
    sessionStore,
    domEvents,
    elements,
    createdAlarms,
    getEl,
    setActiveUrl(u) { activeUrl = u; },
    setRegistrationTarget(t) { currentRegistrationTarget = t; },
    clearDomEvents() { domEvents.length = 0; },
    emitStartup() { for (const fn of onStartupListeners) fn(); },
    emitInstalled() { for (const fn of onInstalledListeners) fn(); },
    emitAlarm(name) { for (const fn of alarmListeners) fn({ name }); },
    emitTabChanged(url) {
      activeUrl = url;
      for (const fn of sidepanelMessageListeners) {
        fn({ type: 'ACTIVE_TAB_CHANGED', url, windowId: 1 });
      }
    },
    clickHistoryPill(winKey) {
      getEl('history-card').dispatchEvent('click', {
        target: {
          closest(sel) {
            return sel === '.history-pill' ? { dataset: { window: winKey } } : null;
          },
        },
      });
    },
    hoverHistoryPill(winKey) {
      const btn = { dataset: { window: winKey } };
      const target = {
        closest(sel) {
          return sel === '.history-pill' ? btn : null;
        },
      };
      getEl('history-card').dispatchEvent('pointerenter', { target });
      getEl('history-card').dispatchEvent('mouseover', { target });
    },
    sendToBackground(msg) {
      return chromeObj.runtime.sendMessage(msg);
    },
  };
}

let importCounter = 0;
async function loadFreshBackground(env) {
  importCounter += 1;
  env.setRegistrationTarget('background');
  const bg = await import(`../background.js?bench=${importCounter}-${Date.now()}`);
  bg.resetCachesForTesting();
  return bg;
}

async function mountFreshSidepanel(env) {
  importCounter += 1;
  env.setRegistrationTarget('sidepanel');
  await import(`../sidepanel.js?bench=${importCounter}-${Date.now()}`);
}

function measureStageTimestamps(domEvents, t0, { productSnippet, depthSnippet, salesSnippet, invSnippet, historySnippet }) {
  let stage1FirstPaintMs = null;
  let stage2DepthSalesMs = null;
  let stage3InventoryMs = null;
  let stage3HistoryMs = null;
  let skeletonFlashes = 0;

  let contentHtml = '';
  let depthHtml = '';
  let salesHtml = '';
  let invHtml = '';
  let historyHtml = '';

  for (const ev of domEvents) {
    if (ev.id === 'content') {
      contentHtml = ev.html;
      if (ev.html.includes('class="skeleton"')) {
        skeletonFlashes += 1;
        continue;
      }
      if (stage1FirstPaintMs == null && ev.html.includes(productSnippet)) {
        stage1FirstPaintMs = ev.ts - t0;
      }
      if (ev.html.includes(depthSnippet) && ev.html.includes(salesSnippet) && stage2DepthSalesMs == null) {
        stage2DepthSalesMs = ev.ts - t0;
      }
      if (ev.html.includes(invSnippet) && stage3InventoryMs == null) {
        stage3InventoryMs = ev.ts - t0;
      }
      if (ev.html.includes(historySnippet) && stage3HistoryMs == null) {
        stage3HistoryMs = ev.ts - t0;
      }
    } else if (ev.id === 'depth-slot') {
      depthHtml = ev.html;
    } else if (ev.id === 'recent-sales-slot') {
      salesHtml = ev.html;
    } else if (ev.id === 'my-inventory-slot') {
      invHtml = ev.html;
      if (stage3InventoryMs == null && ev.html.includes(invSnippet)) {
        stage3InventoryMs = ev.ts - t0;
      }
    } else if (ev.id === 'history-card' || ev.id === 'history-card-body') {
      historyHtml = ev.html;
      if (stage3HistoryMs == null && ev.html.includes(historySnippet)) {
        stage3HistoryMs = ev.ts - t0;
      }
    }

    const combinedDepth = depthHtml || contentHtml;
    const combinedSales = salesHtml || contentHtml;
    if (stage2DepthSalesMs == null && combinedDepth.includes(depthSnippet) && combinedSales.includes(salesSnippet)) {
      stage2DepthSalesMs = ev.ts - t0;
    }
    void invHtml;
    void historyHtml;
  }

  const stage3InventoryAndHistoryMs =
    stage3InventoryMs != null && stage3HistoryMs != null
      ? Math.max(stage3InventoryMs, stage3HistoryMs)
      : stage3InventoryMs ?? stage3HistoryMs;

  const fullReadyMs = Math.max(
    stage1FirstPaintMs ?? 0,
    stage2DepthSalesMs ?? 0,
    stage3InventoryAndHistoryMs ?? 0
  );

  return {
    stage1FirstPaintMs: stage1FirstPaintMs != null ? round(stage1FirstPaintMs) : null,
    stage2DepthSalesMs: stage2DepthSalesMs != null ? round(stage2DepthSalesMs) : null,
    stage3InventoryAndHistoryMs: stage3InventoryAndHistoryMs != null ? round(stage3InventoryAndHistoryMs) : null,
    fullReadyMs: round(fullReadyMs),
    skeletonFlashes,
  };
}

async function runBenchmarks() {
  const results = {};

  // -------------------------------------------------------------------------
  // Benchmark 1: Progressive streaming over chrome.runtime.Port
  // -------------------------------------------------------------------------
  {
    const runSide = async (url, label) => {
      const env = createConnectedMockEnv(url);
      const mockFetch = makeFetchMock({
        mpCatalog: 0,
        tcgDetails: 110,
        tcgDepth: 380,
        tcgSales: 260,
        mpDepth: 450,
        mpSales: 180,
        tcgInventory: 600,
        tcgHistory: 220,
        mpHistory: 220,
        sourcing: 30,
      });
      globalThis.fetch = mockFetch.fetchImpl;
      const bg = await loadFreshBackground(env);
      await bg.ensureManaPoolCatalog(false);

      env.clearDomEvents();
      const t0 = performance.now();
      await mountFreshSidepanel(env);
      await sleep(850);

      const m = measureStageTimestamps(env.domEvents, t0, {
        productSnippet: 'AFR Collector Booster Pack',
        depthSnippet: 'depth-compare-table',
        salesSnippet: 'sales-split',
        invSnippet: '11',
        historySnippet: 'history-sparkline-svg',
      });

      return {
        label,
        ...m,
        serpapiCalls: mockFetch.counts.serpapi || 0,
      };
    };

    const tcg = await runSide('https://www.tcgplayer.com/product/238746/afr-collector-booster-pack', 'tcgplayer');
    const mp = await runSide('https://manapool.com/sealed/afr/collector-booster-pack', 'manapool');

    results.progressiveStreaming = {
      tcgStage1FirstPaintMs: tcg.stage1FirstPaintMs,
      tcgStage2DepthSalesMs: tcg.stage2DepthSalesMs,
      tcgStage3InventoryAndHistoryMs: tcg.stage3InventoryAndHistoryMs,
      tcgFullReadyMs: tcg.fullReadyMs,
      tcgSkeletonFlashes: tcg.skeletonFlashes,
      mpStage1FirstPaintMs: mp.stage1FirstPaintMs,
      mpStage2DepthSalesMs: mp.stage2DepthSalesMs,
      mpStage3InventoryAndHistoryMs: mp.stage3InventoryAndHistoryMs,
      mpFullReadyMs: mp.fullReadyMs,
      mpSkeletonFlashes: mp.skeletonFlashes,
      serpapiCalls: tcg.serpapiCalls + mp.serpapiCalls,
    };
  }

  // -------------------------------------------------------------------------
  // Benchmark 2: Background catalog pre-warming (onStartup + alarms ETag 304)
  // -------------------------------------------------------------------------
  {
    const env = createConnectedMockEnv('');
    const mockFetch = makeFetchMock({
      mpCatalog: 250,
      mpCatalog304: 40,
      ckCatalog: 300,
      ckCatalog304: 40,
    });
    globalThis.fetch = mockFetch.fetchImpl;
    const bg = await loadFreshBackground(env);

    // Simulate cold startup
    env.emitStartup();
    await sleep(360);

    const tMp = performance.now();
    await bg.ensureManaPoolCatalog(false);
    const firstNavManaPoolCatalogMs = performance.now() - tMp;

    const tCk = performance.now();
    await bg.ensureCardKingdomCatalog(false);
    const firstNavCardKingdomCatalogMs = performance.now() - tCk;

    // Simulate TTL expiry by backdating stored catalogs and waking a cold worker before emitting alarm
    if (env.localStore.mpSealedCatalog) env.localStore.mpSealedCatalog.fetchedAt = 0;
    if (env.localStore.ckSealedCatalog) env.localStore.ckSealedCatalog.fetchedAt = 0;
    bg.resetMemoryCachesOnlyForTesting();
    const before304 = (mockFetch.counts.mpCatalog304 || 0) + (mockFetch.counts.ckCatalog304 || 0);
    env.emitAlarm('prewarm-catalogs');
    await sleep(150);
    const after304 = (mockFetch.counts.mpCatalog304 || 0) + (mockFetch.counts.ckCatalog304 || 0);

    results.catalogPrewarm = {
      firstNavManaPoolCatalogMs: round(firstNavManaPoolCatalogMs),
      firstNavCardKingdomCatalogMs: round(firstNavCardKingdomCatalogMs),
      alarmCreatedCount: env.createdAlarms.length,
      alarmRefreshStatus304Count: after304 - before304,
      serpapiCalls: mockFetch.counts.serpapi || 0,
    };
  }

  // -------------------------------------------------------------------------
  // Benchmark 3: History 1Y background prefetch + hover prefetch
  // -------------------------------------------------------------------------
  {
    const url = 'https://www.tcgplayer.com/product/238746/afr-collector-booster-pack';
    const env = createConnectedMockEnv(url);
    const mockFetch = makeFetchMock({
      mpCatalog: 0,
      tcgDetails: 50,
      tcgDepth: 60,
      tcgSales: 60,
      mpDepth: 60,
      mpSales: 60,
      tcgInventory: 60,
      tcgHistory: 220,
      mpHistory: 220,
      sourcing: 30,
    });
    globalThis.fetch = mockFetch.fetchImpl;
    const bg = await loadFreshBackground(env);
    await bg.ensureManaPoolCatalog(false);

    await mountFreshSidepanel(env);
    await sleep(850);

    const mpHistBeforeSwitches = mockFetch.counts.mpHistory || 0;

    // Helper: click pill and measure wall-clock time until history-card-body renders the sparkline without loading state
    const clickAndMeasureHistorySwitch = async (winKey) => {
      const start = performance.now();
      env.clickHistoryPill(winKey);
      await sleep(0);
      const deadline = start + 1000;
      while (performance.now() < deadline) {
        const body = env.getEl('history-card-body').innerHTML || '';
        const isLoaded = body.includes('history-sparkline-svg') && !body.includes('Loading');
        if (isLoaded) {
          return round(performance.now() - start);
        }
        await sleep(5);
      }
      return round(performance.now() - start);
    };

    // Click 1Y pill directly (instant if 1Y was prefetched after 1M)
    const switchTo1YMs = await clickAndMeasureHistorySwitch('1Y');

    // Hover 3M pill for 120ms then click
    env.hoverHistoryPill('3M');
    await sleep(120);
    const switchTo3MAfterHoverMs = await clickAndMeasureHistorySwitch('3M');

    // Hover 6M pill for 120ms then click
    env.hoverHistoryPill('6M');
    await sleep(120);
    const switchTo6MAfterHoverMs = await clickAndMeasureHistorySwitch('6M');

    // Wait a moment for any stray calls
    await sleep(50);
    const mpHistAfterSwitches = mockFetch.counts.mpHistory || 0;

    results.history1YPrefetch = {
      switchTo1YMs: switchTo1YMs === 0 ? 0 : round(switchTo1YMs),
      switchTo3MAfterHoverMs,
      switchTo6MAfterHoverMs,
      mpHistoryNetworkCallsBeforeSwitch: mpHistBeforeSwitches,
      mpHistoryNetworkCallsAfterSwitch: mpHistAfterSwitches,
      mpHistoryExtraCallsDuringSwitch: mpHistAfterSwitches - mpHistBeforeSwitches,
      serpapiCalls: mockFetch.counts.serpapi || 0,
    };
  }

  // -------------------------------------------------------------------------
  // Benchmark 4: Hover-to-prefetch on browse/search pages
  // -------------------------------------------------------------------------
  {
    const env = createConnectedMockEnv('https://www.tcgplayer.com/search/magic/sealed');
    const mockFetch = makeFetchMock({
      mpCatalog: 0,
      tcgDetails: 110,
      tcgDepth: 380,
      tcgSales: 260,
      mpDepth: 450,
      mpSales: 180,
      tcgInventory: 600,
      sourcing: 30,
    });
    globalThis.fetch = mockFetch.fetchImpl;
    const bg = await loadFreshBackground(env);
    await bg.ensureManaPoolCatalog(false);

    const contentScriptPath = path.resolve(process.cwd(), 'content-prefetch.js');
    const hasContentScript = fs.existsSync(contentScriptPath);

    let sweepPrefetchCalls = 0;
    let sourcingCallsDuringHover = 0;
    let serpapiCallsDuringHover = 0;
    let tcgInventoryCallsDuringHover = 0;

    if (hasContentScript) {
      globalThis.__tcgMpHoverPrefetchDisableAuto = true;
      await import(`../content-prefetch.js?bench=${Date.now()}`);
      const factory = globalThis.__tcgMpHoverPrefetch?.createHoverPrefetchController;
      if (typeof factory === 'function') {
        const controller = factory({
          sendMessage: (msg) => env.sendToBackground(msg),
          getCurrentUrl: () => 'https://www.tcgplayer.com/search/magic/sealed',
          debounceMs: 120,
        });

        // Sub-test A: Fast mouse sweep across 10 sealed links (40ms hover each)
        const baseDetails = mockFetch.counts.tcgDetails || 0;
        for (let i = 0; i < 10; i += 1) {
          const href = i % 2 === 0
            ? `https://www.tcgplayer.com/product/${100000 + i}/sealed-box-${i}`
            : `https://manapool.com/sealed/afr/sealed-item-${i}`;
          controller.onPointerOver(href);
          await sleep(40);
          controller.onPointerOut(href);
        }
        await sleep(160);
        sweepPrefetchCalls = (mockFetch.counts.tcgDetails || 0) - baseDetails;

        // Sub-test B: Deliberate hover on target product link (150ms hover + 350ms settle)
        const targetHref = 'https://www.tcgplayer.com/product/238746/afr-collector-booster-pack';
        const sBefore = mockFetch.counts.sourcing || 0;
        const serpBefore = mockFetch.counts.serpapi || 0;
        const invBefore = mockFetch.counts.tcgInventory || 0;

        controller.onPointerOver(targetHref);
        await sleep(150);
        await sleep(400); // allow background core+depth fetches to finish

        sourcingCallsDuringHover = (mockFetch.counts.sourcing || 0) - sBefore;
        serpapiCallsDuringHover = (mockFetch.counts.serpapi || 0) - serpBefore;
        tcgInventoryCallsDuringHover = (mockFetch.counts.tcgInventory || 0) - invBefore;

        controller.dispose?.();
      }
      delete globalThis.__tcgMpHoverPrefetchDisableAuto;
    }

    // Measure navigation/click to full comparison
    const tClick = performance.now();
    await bg.getComparison('https://www.tcgplayer.com/product/238746/afr-collector-booster-pack', false, {
      includeTcgInventory: false,
      prefetchPhase2: false,
    });
    const clickToFullComparisonMs = performance.now() - tClick;

    results.hoverPrefetch = {
      contentScriptPresent: hasContentScript,
      sweepPrefetchCalls,
      clickToFullComparisonMs: round(clickToFullComparisonMs),
      sourcingCallsDuringHover,
      serpapiCallsDuringHover,
      tcgInventoryCallsDuringHover,
    };
  }

  return results;
}

const results = await runBenchmarks();

if (outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
}

console.log('=== Issue #57 Benchmark Results ===');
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
