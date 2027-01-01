import test from 'node:test';
import assert from 'node:assert/strict';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeSampleComparison(url, productName = 'AFR Collector Pack', tcgId = 238746) {
  return {
    status: 'ok',
    sourceSite: url.includes('manapool.com') ? 'manapool' : 'tcgplayer',
    productName,
    setCode: 'AFR',
    tcgplayer: { productId: tcgId, name: productName, lowestPrice: 38, lowestPriceWithShipping: 42.99, marketPrice: 44, url: `https://www.tcgplayer.com/product/${tcgId}` },
    manapool: { productId: 'mp-1', tcgplayerId: tcgId, setCode: 'AFR', name: productName, lowPrice: 39.98, marketPrice: 42, availableQuantity: 5, url: 'https://manapool.com/sealed/afr/collector-booster-pack' },
    manapoolDepth: null,
    manapoolSales: null,
    manapoolSealedId: 'mtgjson-1',
    tcgplayerDepth: { listingsLoaded: true, listings: null, latestSales: null },
    sellerInventory: { tcgplayer: { status: 'signed_out' }, manapool: { status: 'signed_out' } },
    tcgError: null,
    fallbackUrls: {},
    catalogAsOf: '2026-12-31T00:00:00Z',
    fetchedAt: Date.now(),
  };
}

function makeSampleHistory() {
  const baseTs = Date.UTC(2026, 11, 1);
  const points = Array.from({ length: 10 }, (_, i) => {
    const ts = baseTs + i * 86_400_000;
    return { date: new Date(ts).toISOString().slice(0, 10), ts, price: 40 + i, quantity: 2 };
  });
  return {
    window: '1M',
    tcgplayer: { window: '1M', points, minPrice: 40, maxPrice: 49, changePct: 10, totalUnitsSold: 20, isTruncated: false },
    manapool: { window: '1M', points, minPrice: 40, maxPrice: 49, changePct: 10, totalUnitsSold: 20, isTruncated: false },
    fetchedAt: Date.now(),
  };
}

function createSidepanelMock({ initialUrl, sendMessage }) {
  const elements = new Map();
  const counters = { getElementById: 0, getBoundingClientRect: 0, innerHtmlWrites: 0, setAttribute: 0, skeletons: 0, sendMessage: 0, getComparison: 0 };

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
          counters.innerHtmlWrites += 1;
          if (id === 'content' && html.includes('class="skeleton"')) counters.skeletons += 1;
        },
        setAttribute() { counters.setAttribute += 1; },
        getBoundingClientRect() {
          counters.getBoundingClientRect += 1;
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

  let onMessageListener = null;
  let activeUrl = initialUrl;
  let nextRaf = 1;
  const rafMap = new Map();

  globalThis.document = {
    getElementById(id) {
      counters.getElementById += 1;
      return getEl(id);
    },
  };
  globalThis.chrome = {
    windows: { async getCurrent() { return { id: 1 }; } },
    tabs: { async query() { return [{ url: activeUrl, windowId: 1 }]; } },
    runtime: {
      onMessage: { addListener(fn) { onMessageListener = fn; } },
      async sendMessage(msg) {
        counters.sendMessage += 1;
        if (msg?.type === 'GET_COMPARISON') counters.getComparison += 1;
        return sendMessage(msg);
      },
    },
  };
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRaf++;
    rafMap.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => rafMap.delete(id);

  return {
    counters,
    getEl,
    setActiveUrl(u) { activeUrl = u; },
    emitTabChanged(url) { onMessageListener?.({ type: 'ACTIVE_TAB_CHANGED', url, windowId: 1 }); },
    emitMessage(msg) { onMessageListener?.(msg); },
    flushRaf() {
      const batch = Array.from(rafMap.values());
      rafMap.clear();
      batch.forEach((cb) => cb(Date.now()));
    },
    resetCounters() { Object.keys(counters).forEach((k) => { counters[k] = 0; }); },
  };
}

let mountSeq = 0;
async function mountSidepanel(mock) {
  mountSeq += 1;
  await import(`../sidepanel.js?test=${mountSeq}-${Date.now()}`);
  await sleep(30);
  return mock;
}

test('sidepanel dedupes cosmetic URL changes and serves A->B->A from in-panel LRU', async () => {
  const urlA = 'https://www.tcgplayer.com/product/238746/afr-pack';
  const urlB = 'https://www.tcgplayer.com/product/999001/mh2-box';

  const mock = createSidepanelMock({
    initialUrl: urlA,
    sendMessage: async (msg) => {
      await sleep(5);
      if (msg.type === 'GET_COMPARISON') return { ok: true, result: makeSampleComparison(msg.url) };
      if (msg.type === 'GET_HISTORY') return { ok: true, result: makeSampleHistory() };
      if (msg.type === 'GET_SOURCING') return { ok: true, result: { productName: 'AFR Collector Pack', offers: [], checkedCount: 1 } };
      return { ok: true };
    },
  });
  await mountSidepanel(mock);
  mock.resetCounters();

  // Cosmetic URL updates on same product do not reload or flash skeleton
  mock.emitTabChanged(`${urlA}?Language=English`);
  mock.emitTabChanged(`${urlA}#reviews`);
  mock.emitTabChanged(`${urlA}/`);
  await sleep(20);
  assert.equal(mock.counters.getComparison, 0);
  assert.equal(mock.counters.skeletons, 0);

  // Switch to B (fast cache hit -> 0 skeleton flashes)
  mock.emitTabChanged(urlB);
  await sleep(25);
  assert.equal(mock.counters.getComparison, 1);
  assert.equal(mock.counters.skeletons, 0);

  // Switch back to A (in-panel LRU hit -> 0 IPC calls)
  mock.resetCounters();
  mock.emitTabChanged(urlA);
  await sleep(15);
  assert.equal(mock.counters.sendMessage, 0);
  assert.equal(mock.counters.skeletons, 0);

  // Manual Refresh bypasses LRU and fetches fresh
  mock.setActiveUrl(urlA);
  mock.getEl('refresh-btn').dispatchEvent('click');
  await sleep(25);
  assert.equal(mock.counters.getComparison, 1);
});

test('sidepanel delays skeleton for slow loads and batches history hover with rAF + cached refs', async () => {
  const urlA = 'https://www.tcgplayer.com/product/238746/afr-pack';
  let delayMs = 0;

  const mock = createSidepanelMock({
    initialUrl: urlA,
    sendMessage: async (msg) => {
      if (delayMs > 0) await sleep(delayMs);
      if (msg.type === 'GET_COMPARISON') return { ok: true, result: makeSampleComparison(msg.url) };
      if (msg.type === 'GET_HISTORY') return { ok: true, result: makeSampleHistory() };
      if (msg.type === 'GET_SOURCING') return { ok: true, result: { productName: 'AFR Collector Pack', offers: [], checkedCount: 1 } };
      return { ok: true };
    },
  });
  await mountSidepanel(mock);
  await sleep(20);

  // Hover batching: 8 pointermove events on same point within one frame -> 1 DOM update
  const cardEl = mock.getEl('history-card');
  const svgEl = mock.getEl('history-sparkline-svg');
  mock.resetCounters();
  for (let i = 0; i < 8; i += 1) {
    cardEl.dispatchEvent('pointermove', {
      clientX: 100,
      target: { closest: (sel) => (sel === '#history-sparkline-svg' ? svgEl : null) },
    });
  }
  mock.flushRaf();
  assert.equal(mock.counters.getBoundingClientRect, 1);
  assert.equal(mock.counters.innerHtmlWrites, 2); // tcg + mp hover cols once

  // Moving slightly on the same snapped point skips redundant DOM writes
  mock.counters.innerHtmlWrites = 0;
  cardEl.dispatchEvent('pointermove', {
    clientX: 100,
    target: { closest: (sel) => (sel === '#history-sparkline-svg' ? svgEl : null) },
  });
  mock.flushRaf();
  assert.equal(mock.counters.innerHtmlWrites, 0);

  // Slow miss (>90ms) shows loading skeleton
  delayMs = 150;
  mock.resetCounters();
  mock.emitTabChanged('https://www.tcgplayer.com/product/888888/slow-box');
  await sleep(120);
  assert.equal(mock.counters.skeletons, 1);
  await sleep(80);
});

test('sidepanel updates #my-inventory-slot asynchronously and applies SOURCING_UPDATE only when top 2 change', async () => {
  const url = 'https://www.tcgplayer.com/product/238746/afr-pack';
  let lastSourcingRequestId = null;

  const mock = createSidepanelMock({
    initialUrl: url,
    sendMessage: async (msg) => {
      if (msg.type === 'GET_COMPARISON') {
        const comp = makeSampleComparison(msg.url);
        comp.sellerInventory = { tcgplayer: null, manapool: { status: 'signed_out' } };
        comp.tcgInventoryPending = true;
        return { ok: true, result: comp };
      }
      if (msg.type === 'GET_SELLER_INVENTORY') {
        await sleep(30);
        return {
          ok: true,
          result: { status: 'listed', quantity: 7, landedPrice: 39.5, manageUrl: 'https://store.tcgplayer.com/admin/product/manage/238746' },
        };
      }
      if (msg.type === 'GET_HISTORY') {
        return { ok: true, result: makeSampleHistory() };
      }
      if (msg.type === 'GET_SOURCING') {
        lastSourcingRequestId = msg.requestId;
        return {
          ok: true,
          result: {
            productName: 'AFR Collector Pack',
            partial: true,
            checkedCount: 3,
            offers: [
              { storeName: 'Fast Shop', title: 'AFR Collector Pack', landedPrice: 35, itemPrice: 35, shippingPrice: 0, deltaVsMarket: -5, url: 'https://fast.example/p/1' },
            ],
          },
        };
      }
      return { ok: true };
    },
  });

  await mountSidepanel(mock);
  await sleep(60);

  // Decoupled inventory slot should now contain qty 7
  const invSlot = mock.getEl('my-inventory-slot');
  assert.match(invSlot.innerHTML, /TCG 7/);

  // Same top-2 signature -> skip redundant buy-elsewhere DOM writes
  mock.resetCounters();
  mock.emitMessage({
    type: 'SOURCING_UPDATE',
    requestId: lastSourcingRequestId,
    productName: 'AFR Collector Pack',
    result: {
      productName: 'AFR Collector Pack',
      partial: false,
      checkedCount: 3,
      offers: [
        { storeName: 'Fast Shop', title: 'AFR Collector Pack', landedPrice: 35, itemPrice: 35, shippingPrice: 0, deltaVsMarket: -5, url: 'https://fast.example/p/1' },
      ],
    },
  });
  assert.equal(mock.counters.innerHtmlWrites, 0, 'unchanged top 2 should skip DOM write');

  // New better offer arrives -> updates buy-elsewhere badge and body
  mock.emitMessage({
    type: 'SOURCING_UPDATE',
    requestId: lastSourcingRequestId,
    productName: 'AFR Collector Pack',
    result: {
      productName: 'AFR Collector Pack',
      partial: false,
      checkedCount: 3,
      offers: [
        { storeName: 'Slow Winner', title: 'AFR Collector Pack', landedPrice: 28, itemPrice: 28, shippingPrice: 0, deltaVsMarket: -12, url: 'https://slow.example/p/1' },
        { storeName: 'Fast Shop', title: 'AFR Collector Pack', landedPrice: 35, itemPrice: 35, shippingPrice: 0, deltaVsMarket: -5, url: 'https://fast.example/p/1' },
      ],
    },
  });
  assert.equal(mock.counters.innerHtmlWrites > 0, true, 'changed top 2 should re-render Buy Elsewhere');
  assert.match(mock.getEl('buy-elsewhere-body').innerHTML, /Slow Winner/);
});

test('sidepanel streams Stage 1 -> Stage 2 -> Stage 3 over Port and ignores stale requestId', async () => {
  const url = 'https://www.tcgplayer.com/product/238746/afr-pack';
  let bgPortMessageHandler = null;
  let spPortMessageHandler = null;
  const postedToBg = [];
  const historyCalls = [];

  const mock = createSidepanelMock({
    initialUrl: url,
    sendMessage: async (msg) => {
      if (msg.type === 'GET_HISTORY') {
        historyCalls.push(msg.windowKey);
        await sleep(10);
        return { ok: true, result: { ...makeSampleHistory(), window: msg.windowKey } };
      }
      if (msg.type === 'GET_SOURCING') {
        return { ok: true, result: { productName: 'AFR Collector Pack', offers: [], checkedCount: 1 } };
      }
      return { ok: true };
    },
  });

  // Add mock runtime.connect supporting bidirectional port streaming
  globalThis.chrome.runtime.connect = () => ({
    name: 'sidepanel',
    postMessage(msg) {
      postedToBg.push(msg);
      bgPortMessageHandler?.(msg);
    },
    onMessage: { addListener(fn) { spPortMessageHandler = fn; } },
    onDisconnect: { addListener() {} },
  });
  void bgPortMessageHandler;

  await mountSidepanel(mock);
  await sleep(15);

  assert.equal(postedToBg.length, 1);
  assert.equal(postedToBg[0].type, 'STREAM_COMPARISON');
  const reqId = postedToBg[0].requestId;

  // Stale requestId must be ignored
  spPortMessageHandler({
    type: 'COMPARISON_STAGE',
    requestId: reqId + 99,
    stage: 1,
    result: { ...makeSampleComparison(url, 'STALE PRODUCT'), depthPending: true },
  });
  assert.equal(mock.getEl('content').innerHTML.includes('STALE PRODUCT'), false);

  // Stage 1: paints product bar + pending placeholders, clears skeleton
  spPortMessageHandler({
    type: 'COMPARISON_STAGE',
    requestId: reqId,
    stage: 1,
    result: { ...makeSampleComparison(url, 'AFR Collector Pack'), depthPending: true, tcgInventoryPending: true },
  });
  assert.equal(mock.counters.skeletons, 0);
  assert.match(mock.getEl('content').innerHTML, /AFR Collector Pack/);
  assert.match(mock.getEl('content').innerHTML, /pending-depth/);

  // Stage 2: patches depth & sales slots in place without clobbering #history-card
  const prevHistoryCard = mock.getEl('history-card').innerHTML;
  spPortMessageHandler({
    type: 'COMPARISON_STAGE',
    requestId: reqId,
    stage: 2,
    result: {
      ...makeSampleComparison(url, 'AFR Collector Pack'),
      depthPending: false,
      tcgInventoryPending: true,
      manapoolDepth: {
        totalQuantity: 5,
        lowestTotal: 42.99,
        bands: [{ key: 'b0', label: 'Low', minPrice: 40, maxPrice: 45, quantity: 5, listingCount: 2, cumulativeQty: 5 }],
        listings: [],
        sealedMtgjsonId: 'mtgjson-1',
      },
    },
  });
  await sleep(30);
  assert.equal(mock.getEl('history-card').innerHTML, prevHistoryCard);
  assert.match(mock.getEl('depth-slot').innerHTML, /depth-compare-table/);

  // Stage 3: updates #my-inventory-slot
  spPortMessageHandler({
    type: 'COMPARISON_STAGE',
    requestId: reqId,
    stage: 3,
    tcgInventory: { status: 'listed', quantity: 7, pendingQuantity: 0, price: 41.25, shippingPrice: 0, sellerHasLowestPrice: true },
  });
  assert.match(mock.getEl('my-inventory-slot').innerHTML, /41\.25/);

  // After 1M finishes, 1Y is auto-prefetched in the background
  await sleep(30);
  assert.equal(historyCalls.includes('1M'), true);
  assert.equal(historyCalls.includes('1Y'), true);
});

test('sidepanel pill hover prefetches 3M and deduplicates concurrent click request', async () => {
  const url = 'https://www.tcgplayer.com/product/238746/afr-pack';
  const historyCalls = [];

  const mock = createSidepanelMock({
    initialUrl: url,
    sendMessage: async (msg) => {
      if (msg.type === 'GET_COMPARISON') return { ok: true, result: makeSampleComparison(msg.url) };
      if (msg.type === 'GET_HISTORY') {
        historyCalls.push(msg.windowKey);
        await sleep(35);
        return { ok: true, result: { ...makeSampleHistory(), window: msg.windowKey } };
      }
      if (msg.type === 'GET_SOURCING') return { ok: true, result: { productName: 'AFR Collector Pack', offers: [], checkedCount: 1 } };
      return { ok: true };
    },
  });

  await mountSidepanel(mock);
  await sleep(110); // wait for 1M + auto 1Y prefetch

  const callsBeforeHover = historyCalls.filter((w) => w === '3M').length;
  assert.equal(callsBeforeHover, 0);

  const pill3m = { dataset: { window: '3M' } };
  const target = { closest: (sel) => (sel === '.history-pill' ? pill3m : null) };
  mock.getEl('history-card').dispatchEvent('pointerenter', { target });
  mock.getEl('history-card').dispatchEvent('click', { target });
  await sleep(60);

  const calls3M = historyCalls.filter((w) => w === '3M').length;
  assert.equal(calls3M, 1, 'hover + click on 3M must share a single inflight GET_HISTORY request');
});


