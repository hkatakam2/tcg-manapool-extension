import {
  MP_CA_TO_US_FREE_SHIPPING_THRESHOLD,
  MP_US_FREE_SHIPPING_THRESHOLD,
  MP_US_SEALED_SHIPPING,
  buildDepthBandsForRanges,
  calcManaPoolSealedTotal,
} from './lib/depth.js';
import { formatMarketDeltaCue } from './lib/inventory.js';
import {
  buildSparklineModel,
  formatCompactRange,
  formatShortChartDate,
  resolveHistoryHover,
} from './lib/history.js';
import { escapeHtml, safeHttpUrl } from './lib/format.js';
import { parseProductUrl } from './lib/urls.js';

const HISTORY_WINDOW_KEYS = ['1M', '3M', '6M', '1Y'];
const SKELETON_DELAY_MS = 90;
const SOURCING_SOFT_DEADLINE_MS = 1200;
const PANEL_CACHE_MAX_ENTRIES = 25;
const PANEL_CACHE_TTL_MS = 2 * 60 * 1000;

const TEST_TCG_URL =
  'https://www.tcgplayer.com/product/238746/magic-adventures-in-the-forgotten-realms-adventures-in-the-forgotten-realms-collector-booster-pack?Language=English';
const TEST_MP_URL = 'https://manapool.com/sealed/afr/collector-booster-pack';

const panelCache = new Map(); // canonicalUrl -> { comparison, historyByWindow, sourcing, selectedHistoryWindow, fetchedAt }

function getCanonicalUrl(url) {
  return parseProductUrl(url).canonicalUrl || null;
}

function getUrlIdentity(url) {
  return getCanonicalUrl(url) || (url || '');
}

function readPanelCache(canonicalUrl) {
  if (!canonicalUrl) return null;
  const entry = panelCache.get(canonicalUrl);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAt >= PANEL_CACHE_TTL_MS) {
    panelCache.delete(canonicalUrl);
    return null;
  }
  // Refresh LRU order
  panelCache.delete(canonicalUrl);
  panelCache.set(canonicalUrl, entry);
  return entry;
}

function writePanelCache(canonicalUrl, entry) {
  if (!canonicalUrl || !entry) return;
  if (panelCache.has(canonicalUrl)) {
    panelCache.delete(canonicalUrl);
  }
  while (panelCache.size >= PANEL_CACHE_MAX_ENTRIES) {
    const oldestKey = panelCache.keys().next().value;
    if (oldestKey === undefined) break;
    panelCache.delete(oldestKey);
  }
  panelCache.set(canonicalUrl, entry);
}

function syncCurrentToPanelCache() {
  const canonicalUrl = getCanonicalUrl(state.currentUrl);
  if (!canonicalUrl || !state.comparison || state.comparison.depthPending) return;
  writePanelCache(canonicalUrl, {
    comparison: state.comparison,
    historyByWindow: { ...state.historyByWindow },
    sourcing: state.sourcing,
    selectedHistoryWindow: state.selectedHistoryWindow,
    fetchedAt: state.comparison.fetchedAt || Date.now(),
  });
}

const state = {
  currentUrl: '',
  windowId: null,
  comparison: null,
  loading: false,
  pendingLoad: false,
  skeletonTimer: null,
  error: null,
  requestSeq: 0,
  inventorySeq: 0,
  historySeq: 0,
  historyByWindow: {},
  historyLoading: {},
  historyInflight: {},
  selectedHistoryWindow: '1M',
  sourcingSeq: 0,
  sourcing: null,
  sourcingLoading: false,
  sourcingError: null,
  serpapiScanning: false,
  currentSparklineModel: null,
  historyStartedForSeq: -1,
  sourcingStartedForSeq: -1,
  renderedForSeq: -1,
};

let sidepanelPort = null;
let hoverDomRefs = null;
let lastHoverKey = null;
let hoverRafId = null;
let pendingHoverClientX = null;

function invalidateHoverCache() {
  if (hoverRafId != null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(hoverRafId);
  }
  hoverRafId = null;
  pendingHoverClientX = null;
  hoverDomRefs = null;
  lastHoverKey = null;
}

function clearSkeletonTimer() {
  if (state.skeletonTimer != null) {
    clearTimeout(state.skeletonTimer);
    state.skeletonTimer = null;
  }
}

const contentEl = document.getElementById('content');
const sitePillEl = document.getElementById('site-pill');
const refreshBtn = document.getElementById('refresh-btn');
const footerEl = document.getElementById('footer');
const footerShipNoteEl = document.getElementById('footer-ship-note');
const freshnessEl = document.getElementById('freshness-text');

function fmtMoney(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatShippingSubText(basePrice, shippingPrice, { country = 'US', fallback = 'Incl. ship' } = {}) {
  const countryPrefix = country && country !== 'US' ? `${country} ` : '';
  if (typeof shippingPrice === 'number' && Number.isFinite(shippingPrice)) {
    if (shippingPrice <= 0) return 'Free ship';
    if (typeof basePrice === 'number' && Number.isFinite(basePrice) && basePrice > 0) {
      return `${fmtMoney(basePrice)} + ${fmtMoney(shippingPrice)} ${countryPrefix}ship`;
    }
    return `Incl. ${fmtMoney(shippingPrice)} ${countryPrefix}ship`;
  }
  return fallback;
}

function timeAgo(timestamp) {
  if (!timestamp) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  return `${diffHr}h ago`;
}

function formatShortDateAgo(isoString) {
  if (!isoString) return '—';
  const ts = Date.parse(isoString);
  if (Number.isNaN(ts)) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d`;
  const diffWk = Math.floor(diffDay / 7);
  if (diffWk < 8) return `${diffWk}w`;
  const diffMo = Math.floor(diffDay / 30);
  return `${diffMo}mo`;
}

async function getActiveTabUrl() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs?.[0]?.url || '';
}

function prefetchHistoryWindow(windowKey, { tcgplayerId, sealedMtgjsonId, seq = state.historySeq, forceRefresh = false } = {}) {
  if (!HISTORY_WINDOW_KEYS.includes(windowKey)) return null;
  if (!tcgplayerId && !sealedMtgjsonId) return null;
  if (seq !== state.historySeq) return null;
  if (!forceRefresh && state.historyByWindow[windowKey]) return null;

  const inflightKey = `${seq}:${windowKey}`;
  if (!forceRefresh && state.historyInflight[inflightKey]) {
    return state.historyInflight[inflightKey];
  }

  const promise = chrome.runtime
    .sendMessage({
      type: 'GET_HISTORY',
      tcgplayerId,
      sealedMtgjsonId,
      windowKey,
      forceRefresh,
    })
    .then((response) => {
      if (seq !== state.historySeq || !response?.ok) return null;
      state.historyByWindow[windowKey] = response.result;
      syncCurrentToPanelCache();
      if (state.selectedHistoryWindow === windowKey) {
        updateHistoryUi();
      }
      return response.result;
    })
    .catch(() => null)
    .finally(() => {
      if (state.historyInflight[inflightKey] === promise) {
        delete state.historyInflight[inflightKey];
      }
    });

  state.historyInflight[inflightKey] = promise;
  return promise;
}

async function loadHistory(windowKey = '1M', forceRefresh = false) {
  const c = state.comparison;
  if (!c || c.status === 'unsupported_page' || c.status === 'not_sealed') return;

  const tcgplayerId = c.tcgplayer?.productId ?? c.manapool?.tcgplayerId ?? null;
  const sealedMtgjsonId = c.manapoolSealedId ?? c.manapoolDepth?.sealedMtgjsonId ?? null;
  if (!tcgplayerId && !sealedMtgjsonId) return;

  if (!forceRefresh && state.historyByWindow[windowKey]) {
    return;
  }

  const seq = state.historySeq;
  const inflightKey = `${seq}:${windowKey}`;
  state.historyLoading[windowKey] = true;
  updateHistoryUi();

  try {
    let result = null;
    if (!forceRefresh && state.historyInflight[inflightKey]) {
      result = await state.historyInflight[inflightKey];
    } else {
      const promise = chrome.runtime
        .sendMessage({
          type: 'GET_HISTORY',
          tcgplayerId,
          sealedMtgjsonId,
          windowKey,
          forceRefresh,
        })
        .then((response) => {
          if (seq !== state.historySeq || !response?.ok) return null;
          state.historyByWindow[windowKey] = response.result;
          syncCurrentToPanelCache();
          return response.result;
        })
        .catch(() => null)
        .finally(() => {
          if (state.historyInflight[inflightKey] === promise) {
            delete state.historyInflight[inflightKey];
          }
        });
      state.historyInflight[inflightKey] = promise;
      result = await promise;
    }

    if (seq !== state.historySeq) return;
    if (result && windowKey === '1M' && !state.historyByWindow['1Y']) {
      prefetchHistoryWindow('1Y', { tcgplayerId, sealedMtgjsonId, seq });
    }
  } catch {
    if (seq !== state.historySeq) return;
  } finally {
    if (seq === state.historySeq) {
      state.historyLoading[windowKey] = false;
      updateHistoryUi();
    }
  }
}

function getReferenceLow(c) {
  if (!c) return null;
  const candidates = [];
  const tcgListingLow = c.tcgplayerDepth?.listings?.verifiedFloor;
  const tcgSummaryLow = c.tcgplayer?.lowestPriceWithShipping;
  const mpListingLow = c.manapoolDepth?.lowestTotal;
  const mpSummaryLow = c.manapool?.lowPrice != null
    ? calcManaPoolSealedTotal(c.manapool.lowPrice, 'US')
    : null;

  for (const val of [tcgListingLow, tcgSummaryLow, mpListingLow, mpSummaryLow]) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      candidates.push(val);
    }
  }
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

function offersSignature(offers) {
  if (!Array.isArray(offers)) return '';
  return offers
    .slice(0, 2)
    .map((o) =>
      [o?.storeName || '', o?.title || '', o?.landedPrice ?? '', o?.url || '', o?.deltaVsMarket ?? ''].join('|')
    )
    .join('||');
}

function updateMyInventoryUi() {
  const slotEl = document.getElementById('my-inventory-slot');
  if (slotEl && state.comparison) {
    slotEl.innerHTML = renderMyInventoryCard(state.comparison);
  }
}

async function loadTcgSellerInventory(tcgplayerId, forceRefresh = false) {
  if (!tcgplayerId) return;
  const seq = state.inventorySeq;
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_SELLER_INVENTORY',
      tcgplayerId,
      forceRefresh,
    });
    if (seq !== state.inventorySeq || !state.comparison) return;
    if (!response?.ok) return;
    if (!state.comparison.sellerInventory) {
      state.comparison.sellerInventory = { tcgplayer: null, manapool: null };
    }
    state.comparison.sellerInventory.tcgplayer = response.result || null;
    state.comparison.tcgInventoryPending = false;
    syncCurrentToPanelCache();
    updateMyInventoryUi();
  } catch {
    if (seq !== state.inventorySeq) return;
  }
}

async function loadSourcing(forceRefresh = false) {
  const c = state.comparison;
  if (!c || c.status === 'unsupported_page' || c.status === 'not_sealed') return;
  const productName = c.productName || c.slug || '';
  if (!productName) return;

  if (!forceRefresh && state.sourcing && state.sourcing.productName === productName && !state.sourcing.partial) {
    return;
  }

  const seq = ++state.sourcingSeq;
  state.sourcingLoading = true;
  state.sourcingError = null;
  updateBuyElsewhereUi();

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_SOURCING',
      requestId: seq,
      productName,
      referenceLow: getReferenceLow(c),
      forceRefresh,
      softDeadlineMs: SOURCING_SOFT_DEADLINE_MS,
    });
    if (seq !== state.sourcingSeq) return;
    if (!response?.ok) {
      throw new Error(response?.error || 'Failed to load sourcing offers');
    }
    state.sourcing = response.result;
    syncCurrentToPanelCache();
  } catch (err) {
    if (seq !== state.sourcingSeq) return;
    state.sourcingError = err?.message || 'Unexpected error';
  } finally {
    if (seq === state.sourcingSeq) {
      state.sourcingLoading = false;
      updateBuyElsewhereUi();
    }
  }
}

async function triggerSerpApiScan() {
  const c = state.comparison;
  if (!c || c.status === 'unsupported_page' || c.status === 'not_sealed') return;
  const productName = c.productName || c.slug || '';
  if (!productName || state.serpapiScanning) return;

  const seq = ++state.sourcingSeq;
  state.serpapiScanning = true;
  updateBuyElsewhereUi();

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'SCAN_SERPAPI',
      productName,
      referenceLow: getReferenceLow(c),
    });
    if (seq !== state.sourcingSeq) return;
    if (response?.ok && response.result) {
      state.sourcing = response.result;
      syncCurrentToPanelCache();
    }
  } catch {
    // Keep existing Shopify/eBay results intact on scan error
  } finally {
    if (seq === state.sourcingSeq) {
      state.serpapiScanning = false;
      updateBuyElsewhereUi();
    }
  }
}

function renderPendingPlaceholder(title, heightClass = '') {
  return `
    <section class="ledger-section pending-section ${heightClass}">
      <div class="ledger-sec-hdr">
        <span class="section-title">${escapeHtml(title)}</span>
        <span class="pill pill-muted">Loading…</span>
      </div>
      <div class="pending-slot-body"></div>
    </section>
  `;
}

function buildProductBarInner(c) {
  const tcg = c.tcgplayer;
  const mp = c.manapool;
  const isFromTcg = c.sourceSite === 'tcgplayer';
  const counterpartUrl = safeHttpUrl(
    isFromTcg
      ? mp?.url || c.fallbackUrls?.manapool
      : tcg?.url || c.fallbackUrls?.tcgplayer
  );
  const counterpartLabel = isFromTcg
    ? mp?.url
      ? 'Open on Mana Pool ↗'
      : 'Search on Mana Pool ↗'
    : tcg?.url
      ? 'Open on TCGplayer ↗'
      : 'Search on TCGplayer ↗';
  const counterpartShortLabel = isFromTcg
    ? mp?.url
      ? 'MP ↗'
      : 'Search MP ↗'
    : tcg?.url
      ? 'TCG ↗'
      : 'Search TCG ↗';
  const productTitle = c.productName || c.slug || 'Sealed Product';
  return `
    <section class="ledger-product-bar">
      <div class="product-bar-main">
        ${c.setCode ? `<span class="pill pill-muted mono product-set">${escapeHtml(c.setCode)}</span>` : ''}
        <h1 class="product-title" title="${escapeHtml(productTitle)}">${escapeHtml(productTitle)}</h1>
      </div>
      ${
        counterpartUrl
          ? `<a class="btn-compact" href="${escapeHtml(counterpartUrl)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(counterpartLabel)}">${counterpartShortLabel}</a>`
          : ''
      }
    </section>
  `;
}

function buildNoticesInner(c) {
  const notices = [];
  if (c.status === 'mp_missing') {
    notices.push('Not currently listed in-stock in Mana Pool’s sealed export.');
  } else if (c.status === 'mp_not_in_export') {
    notices.push('Not found in Mana Pool’s in-stock sealed export (may be out of stock or newly added).');
  } else if (c.status === 'tcg_missing') {
    notices.push(
      c.tcgError
        ? `TCGplayer lookup failed: ${escapeHtml(c.tcgError)}`
        : 'No linked TCGplayer product ID in Mana Pool’s sealed export.'
    );
  } else if (c.tcgError) {
    notices.push(`TCGplayer summary unavailable: ${escapeHtml(c.tcgError)}`);
  }
  return notices.map((n) => `<div class="notice-box ledger-notice">${n}</div>`).join('');
}

function patchComparisonSlots(c) {
  updateSitePill();
  updateFooter();
  const productBarSlot = document.getElementById('product-bar-slot');
  const noticesSlot = document.getElementById('notices-slot');
  const pricesSlot = document.getElementById('prices-slot');
  const depthSlot = document.getElementById('depth-slot');
  const salesSlot = document.getElementById('recent-sales-slot');
  const invSlot = document.getElementById('my-inventory-slot');

  if (!productBarSlot || !pricesSlot || !depthSlot || !salesSlot) {
    render();
    return;
  }

  productBarSlot.innerHTML = buildProductBarInner(c);
  if (noticesSlot) noticesSlot.innerHTML = buildNoticesInner(c);
  pricesSlot.innerHTML = renderPricesCard(c.tcgplayer, c.manapool, c.manapoolDepth, c.tcgplayerDepth);
  if (invSlot) invSlot.innerHTML = renderMyInventoryCard(c);
  depthSlot.innerHTML = c.depthPending
    ? renderPendingPlaceholder('Market Depth', 'pending-depth')
    : renderDualDepthCard(c.tcgplayerDepth?.listings, c.manapoolDepth);
  salesSlot.innerHTML = c.depthPending
    ? renderPendingPlaceholder('Recent Sales', 'pending-sales')
    : renderRecentSalesCard(c.tcgplayerDepth?.latestSales, c.manapoolSales);
}

function maybeStartPhase2(seq, forceRefresh = false) {
  const c = state.comparison;
  if (!c || seq !== state.requestSeq) return;
  if (c.status === 'unsupported_page' || c.status === 'not_sealed') return;

  const tcgId = c.tcgplayer?.productId ?? c.manapool?.tcgplayerId ?? null;
  const sealedId = c.manapoolSealedId ?? c.manapoolDepth?.sealedMtgjsonId ?? null;
  if (state.historyStartedForSeq !== seq && (tcgId || sealedId) && (!c.depthPending || sealedId)) {
    state.historyStartedForSeq = seq;
    loadHistory('1M', forceRefresh);
  }
  const productName = c.productName || c.slug || '';
  if (state.sourcingStartedForSeq !== seq && productName) {
    state.sourcingStartedForSeq = seq;
    loadSourcing(forceRefresh);
  }
}

function handleComparisonStage(message) {
  if (!message || message.type !== 'COMPARISON_STAGE') return;
  const seq = message.requestId;
  if (seq !== state.requestSeq) return;

  if (message.stage === 'error') {
    clearSkeletonTimer();
    state.pendingLoad = false;
    state.loading = false;
    state.error = message.error || 'Failed to load comparison data';
    refreshBtn.classList.remove('spinning');
    render();
    return;
  }

  if (message.stage === 3) {
    if (!state.comparison) return;
    if (!state.comparison.sellerInventory) {
      state.comparison.sellerInventory = { tcgplayer: null, manapool: null };
    }
    state.comparison.sellerInventory.tcgplayer = message.tcgInventory ?? null;
    state.comparison.tcgInventoryPending = false;
    syncCurrentToPanelCache();
    updateMyInventoryUi();
    return;
  }

  const next = message.result;
  if (!next) return;

  // Preserve any Stage 3 inventory that may have arrived early
  if (
    state.comparison?.sellerInventory?.tcgplayer &&
    !next.sellerInventory?.tcgplayer
  ) {
    next.sellerInventory = {
      ...(next.sellerInventory || {}),
      tcgplayer: state.comparison.sellerInventory.tcgplayer,
    };
    next.tcgInventoryPending = false;
  }

  const prevStatus = state.comparison?.status;
  state.comparison = next;
  clearSkeletonTimer();
  state.pendingLoad = false;
  state.loading = false;
  state.error = null;

  if (message.stage === 2 || message.stage === 'complete') {
    refreshBtn.classList.remove('spinning');
    syncCurrentToPanelCache();
  }

  const isSpecial = next.status === 'unsupported_page' || next.status === 'not_sealed';
  const wasSpecial = prevStatus === 'unsupported_page' || prevStatus === 'not_sealed';
  if (state.renderedForSeq !== seq || isSpecial || wasSpecial) {
    state.renderedForSeq = seq;
    render();
  } else {
    patchComparisonSlots(next);
  }

  maybeStartPhase2(seq, Boolean(state.currentForceRefresh));
}

function ensureSidepanelPort() {
  if (sidepanelPort) return sidepanelPort;
  if (typeof chrome === 'undefined' || typeof chrome?.runtime?.connect !== 'function') {
    return null;
  }
  try {
    const port = chrome.runtime.connect({ name: 'sidepanel' });
    if (!port || typeof port.postMessage !== 'function' || !port.onMessage?.addListener) {
      return null;
    }
    port.onMessage.addListener((msg) => {
      if (msg?.type === 'COMPARISON_STAGE') {
        handleComparisonStage(msg);
      }
    });
    port.onDisconnect?.addListener(() => {
      if (sidepanelPort === port) {
        sidepanelPort = null;
      }
    });
    sidepanelPort = port;
    return port;
  } catch {
    return null;
  }
}

async function loadForUrl(url, forceRefresh = false) {
  const seq = ++state.requestSeq;
  state.inventorySeq += 1;
  state.historySeq += 1;
  state.sourcingSeq += 1;
  state.historyStartedForSeq = -1;
  state.sourcingStartedForSeq = -1;
  state.renderedForSeq = -1;
  state.currentForceRefresh = forceRefresh;
  clearSkeletonTimer();
  invalidateHoverCache();
  state.currentUrl = url || '';
  const canonicalUrl = getCanonicalUrl(state.currentUrl);

  if (forceRefresh && canonicalUrl) {
    panelCache.delete(canonicalUrl);
  }

  if (!forceRefresh && canonicalUrl) {
    const cached = readPanelCache(canonicalUrl);
    if (cached) {
      state.pendingLoad = false;
      state.loading = false;
      state.error = null;
      state.comparison = cached.comparison;
      state.historyByWindow = { ...cached.historyByWindow };
      state.historyLoading = {};
      state.historyInflight = {};
      state.selectedHistoryWindow = cached.selectedHistoryWindow || '1M';
      state.sourcing = cached.sourcing || null;
      state.sourcingLoading = false;
      state.sourcingError = null;
      state.serpapiScanning = false;
      state.currentSparklineModel = null;
      state.renderedForSeq = seq;
      refreshBtn.classList.remove('spinning');
      render();

      if (
        cached.comparison &&
        cached.comparison.status !== 'unsupported_page' &&
        cached.comparison.status !== 'not_sealed'
      ) {
        const tcgId = cached.comparison.tcgplayer?.productId ?? cached.comparison.manapool?.tcgplayerId ?? null;
        if (cached.comparison.tcgInventoryPending && tcgId) {
          loadTcgSellerInventory(tcgId, false);
        }
        if (!state.historyByWindow['1M']) {
          state.historyStartedForSeq = seq;
          loadHistory('1M', false);
        }
        if (!state.sourcing) {
          state.sourcingStartedForSeq = seq;
          loadSourcing(false);
        }
      }
      return;
    }
  }

  state.pendingLoad = true;
  state.loading = false;
  state.error = null;
  state.historyByWindow = {};
  state.historyLoading = {};
  state.historyInflight = {};
  state.selectedHistoryWindow = '1M';
  state.sourcing = null;
  state.sourcingLoading = false;
  state.sourcingError = null;
  state.serpapiScanning = false;
  state.currentSparklineModel = null;
  if (forceRefresh) refreshBtn.classList.add('spinning');

  state.skeletonTimer = setTimeout(() => {
    state.skeletonTimer = null;
    if (seq === state.requestSeq && state.pendingLoad) {
      state.loading = true;
      render();
    }
  }, SKELETON_DELAY_MS);
  state.skeletonTimer.unref?.();

  // Prefer progressive streaming over chrome.runtime.Port when available
  const port = ensureSidepanelPort();
  if (port) {
    try {
      port.postMessage({
        type: 'STREAM_COMPARISON',
        requestId: seq,
        url: state.currentUrl,
        forceRefresh,
        prefetchPhase2: true,
      });
      return;
    } catch {
      sidepanelPort = null;
      // Fall through to GET_COMPARISON request/response
    }
  }

  let loadedComparison = null;
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_COMPARISON',
      url: state.currentUrl,
      forceRefresh,
      prefetchPhase2: true,
    });

    if (seq !== state.requestSeq) return;

    if (!response?.ok) {
      throw new Error(response?.error || 'Failed to load comparison data');
    }

    state.comparison = response.result;
    loadedComparison = response.result;
    syncCurrentToPanelCache();
  } catch (err) {
    if (seq !== state.requestSeq) return;
    state.error = err?.message || 'Unexpected error';
  } finally {
    if (seq === state.requestSeq) {
      clearSkeletonTimer();
      state.pendingLoad = false;
      state.loading = false;
      state.renderedForSeq = seq;
      refreshBtn.classList.remove('spinning');
      render();
    }
  }

  if (
    seq === state.requestSeq &&
    loadedComparison &&
    loadedComparison.status !== 'unsupported_page' &&
    loadedComparison.status !== 'not_sealed'
  ) {
    const tcgId = loadedComparison.tcgplayer?.productId ?? loadedComparison.manapool?.tcgplayerId ?? null;
    if (loadedComparison.tcgInventoryPending && tcgId) {
      loadTcgSellerInventory(tcgId, forceRefresh);
    }
    state.historyStartedForSeq = seq;
    state.sourcingStartedForSeq = seq;
    loadHistory('1M', forceRefresh);
    loadSourcing(forceRefresh);
  }
}

function updateSitePill() {
  const site = state.comparison?.sourceSite;
  if (!site) {
    sitePillEl.classList.add('hidden');
    return;
  }
  sitePillEl.classList.remove('hidden');
  sitePillEl.textContent = site === 'tcgplayer' ? 'On TCGplayer' : 'On Mana Pool';
}

function updateFooter() {
  const c = state.comparison;
  if (!c || c.status === 'unsupported_page') {
    footerEl.classList.add('hidden');
    return;
  }
  footerEl.classList.remove('hidden');
  if (footerShipNoteEl) {
    footerShipNoteEl.textContent = `All incl. ship · MP free ≥$${MP_US_FREE_SHIPPING_THRESHOLD}`;
  }
  const parts = [];
  if (c.fetchedAt) parts.push(`${timeAgo(c.fetchedAt)}`);
  if (c.catalogAsOf) {
    const asOfMs = Date.parse(c.catalogAsOf);
    if (!Number.isNaN(asOfMs)) parts.push(`MP ${timeAgo(asOfMs)}`);
  }
  freshnessEl.textContent = parts.join(' · ') || 'Ready';
}

function renderUnsupported() {
  return `
    <div class="card empty-state">
      <h2>Open a sealed product page</h2>
      <p>Navigate to any TCGplayer or Mana Pool MTG sealed product page to see prices on the other marketplace.</p>
      <div class="sample-links">
        <a class="btn-secondary" href="${TEST_TCG_URL}" target="_blank" rel="noopener noreferrer">
          Test on TCGplayer (AFR Collector Pack) ↗
        </a>
        <a class="btn-secondary" href="${TEST_MP_URL}" target="_blank" rel="noopener noreferrer">
          Test on Mana Pool (AFR Collector Pack) ↗
        </a>
      </div>
    </div>
  `;
}

function renderLoading() {
  return `
    <div class="card">
      <div class="skeleton" style="width: 72%"></div>
      <div class="skeleton" style="width: 45%"></div>
    </div>
    <div class="card">
      <div class="skeleton skeleton-lg"></div>
    </div>
  `;
}

function renderError() {
  return `
    <div class="error-box">
      <div><strong>Could not load price data.</strong> ${escapeHtml(state.error)}</div>
      <button id="retry-btn" class="btn-secondary" type="button">Retry</button>
    </div>
  `;
}

function renderNotSealed(c) {
  return `
    <div class="card empty-state">
      <span class="pill pill-warning">Sealed-Only Mode</span>
      <h2>${escapeHtml(c.tcgplayer?.name || 'Single / Non-Sealed Product')}</h2>
      <p>This extension currently compares MTG sealed products only. Open a Booster Box, Pack, Bundle, or Commander Deck to compare.</p>
    </div>
  `;
}

function fmtCompactRange(minPrice, maxPrice) {
  if (minPrice == null && typeof maxPrice === 'number' && Number.isFinite(maxPrice)) {
    return `<$${(maxPrice + 0.01).toFixed(2)}`;
  }
  if (typeof minPrice !== 'number' || !Number.isFinite(minPrice)) return '—';
  if (maxPrice == null || !Number.isFinite(maxPrice)) {
    return `$${minPrice.toFixed(2)}+`;
  }
  return `$${minPrice.toFixed(2)}–${maxPrice.toFixed(2)}`;
}

function renderRecentSalesColumn(extraClass, hasSales, rowsHtml) {
  return `
    <div class="sales-col${extraClass ? ` ${extraClass}` : ''}">
      ${
        hasSales
          ? `<div class="sales-col-subhead">
              <span>Price</span>
              <span>Qty</span>
              <span>Age</span>
            </div>
            <div class="sales-col-list">${rowsHtml}</div>`
          : `<div class="sales-col-empty">No recent sales</div>`
      }
    </div>
  `;
}

function renderRecentSalesCard(tcgSales, mpSales) {
  const tcgRows = Array.isArray(tcgSales?.recentSales) ? tcgSales.recentSales : [];
  const mpRows = Array.isArray(mpSales?.recentSales) ? mpSales.recentSales : [];
  const hasTcg = tcgRows.length > 0;
  const hasMp = mpRows.length > 0;

  if (!hasTcg && !hasMp) {
    return `
      <section class="ledger-section">
        <div class="ledger-sec-hdr">
          <span class="section-title">Recent Sales</span>
          <span class="pill pill-muted">Unavailable</span>
        </div>
        <div class="sales-empty">No recent sales data available for TCGplayer or Mana Pool.</div>
      </section>
    `;
  }

  const tcgRowsHtml = tcgRows
    .map((row) => {
      const shipTooltip =
        row.shippingPrice > 0
          ? `Item ${fmtMoney(row.purchasePrice)} + ${fmtMoney(row.shippingPrice)} ship = ${fmtMoney(row.landedPrice)}`
          : `Item ${fmtMoney(row.landedPrice)} (Free shipping)`;
      return `
        <div class="sales-col-row mono" title="${escapeHtml(shipTooltip)}">
          <span class="sales-price">${fmtMoney(row.landedPrice)}</span>
          <span class="sales-qty">${row.quantity}</span>
          <span class="sales-age">${formatShortDateAgo(row.orderDate)}</span>
        </div>
      `;
    })
    .join('');

  const mpRowsHtml = mpRows
    .map((row) => {
      const mpTooltip =
        row.orderShipping > 0
          ? row.quantity > 1
            ? `Item ${fmtMoney(row.price)} + ${fmtMoney(row.shippingPerUnit)}/ea (${fmtMoney(row.orderShipping)} order ship) = ${fmtMoney(row.landedPrice)}`
            : `Item ${fmtMoney(row.price)} + ${fmtMoney(row.orderShipping)} ship = ${fmtMoney(row.landedPrice)}`
          : `Item ${fmtMoney(row.price)} (Free shipping ≥$${MP_US_FREE_SHIPPING_THRESHOLD})`;
      return `
        <div class="sales-col-row mono" title="${escapeHtml(mpTooltip)}">
          <span class="sales-price">${fmtMoney(row.landedPrice)}</span>
          <span class="sales-qty">${row.quantity}</span>
          <span class="sales-age">${formatShortDateAgo(row.orderDate)}</span>
        </div>
      `;
    })
    .join('');

  const summaryTcg = hasTcg ? fmtMoney(tcgSales.avgLandedPrice) : '—';
  const summaryMp = hasMp ? fmtMoney(mpSales.avgLandedPrice) : '—';
  const tcgUnits = hasTcg ? (tcgSales.totalUnitsSold ?? 0) : 0;
  const mpUnits = hasMp ? (mpSales.totalUnitsSold ?? 0) : 0;

  return `
    <section class="ledger-section">
      <div class="ledger-sec-hdr">
        <span class="section-title">Recent Sales</span>
        <span class="pill pill-muted mono">Avg ${summaryTcg} (${tcgUnits}) · ${summaryMp} (${mpUnits})</span>
      </div>
      <div class="sales-split">
        ${renderRecentSalesColumn('col-divider', hasTcg, tcgRowsHtml)}
        ${renderRecentSalesColumn('', hasMp, mpRowsHtml)}
      </div>
    </section>
  `;
}

function renderDepthCell(band, maxQty, { side, rangeText = '', label = '' }) {
  const isTcg = side === 'tcg';
  const classes = `depth-cell ${isTcg ? 'col-divider depth-cell-tcg' : 'depth-cell-mp'}`;
  const isEmpty = !band || !band.quantity || band.quantity <= 0;
  const pct = isEmpty ? 0 : Math.max(8, Math.round((band.quantity / maxQty) * 100));
  const qtyHtml = band
    ? `<span class="depth-qty mono"><strong>${isEmpty ? '0' : band.quantity}</strong> <span class="depth-cum-sm">(${band.cumulativeQty})</span></span>`
    : `<span class="depth-cum-sm mono">—</span>`;
  const sideLabelHtml = isTcg
    ? `<span class="depth-sub mono">${escapeHtml(rangeText)}</span>`
    : `<span class="depth-band-label">${escapeHtml(label)}</span>`;

  return `
    <div class="${classes}${isEmpty ? ' depth-cell-empty' : ''}">
      ${isEmpty ? '' : `<div class="depth-bar" style="width: ${pct}%"></div>`}
      ${isTcg ? `${sideLabelHtml}${qtyHtml}` : `${qtyHtml}${sideLabelHtml}`}
    </div>
  `;
}

function renderDualDepthCard(tcgListings, mpDepth) {
  const tcgBands = Array.isArray(tcgListings?.bands) ? tcgListings.bands : [];
  const hasTcg = tcgBands.length > 0;

  let displayTcgBands = [];
  let displayMpBands = [];

  if (hasTcg) {
    const mpAligned = Array.isArray(mpDepth?.listings)
      ? buildDepthBandsForRanges(mpDepth.listings, 'landedPrice', tcgBands)
      : [];
    if (mpAligned[0]?.key === 'below_low') {
      displayTcgBands = [
        {
          key: 'below_low',
          label: '< Low',
          minPrice: mpAligned[0].minPrice,
          maxPrice: mpAligned[0].maxPrice,
          quantity: 0,
          listingCount: 0,
          cumulativeQty: 0,
        },
        ...tcgBands,
      ];
    } else {
      displayTcgBands = tcgBands;
    }
    displayMpBands = mpAligned;
  } else {
    displayMpBands = Array.isArray(mpDepth?.bands) ? mpDepth.bands : [];
  }

  if (displayTcgBands.length === 0 && displayMpBands.length === 0) return '';

  const maxQty = Math.max(
    1,
    ...displayTcgBands.map((b) => b.quantity || 0),
    ...displayMpBands.map((b) => b.quantity || 0)
  );
  const tcgQtyText = tcgListings
    ? tcgListings.isPartial
      ? `${tcgListings.totalQuantity}+`
      : `${tcgListings.totalQuantity}`
    : '—';
  const mpQtyText = mpDepth?.totalQuantity != null ? `${mpDepth.totalQuantity}` : '—';
  const rowCount = Math.max(displayTcgBands.length, displayMpBands.length);
  const footerNote = hasTcg
    ? `TCG bands · both incl. ship (MP: +${fmtMoney(MP_US_SEALED_SHIPPING)} &lt;$${MP_US_FREE_SHIPPING_THRESHOLD}, free ≥$${MP_US_FREE_SHIPPING_THRESHOLD}) · (n) = cum.`
    : `MP bands (TCG unavailable) · incl. ship (+${fmtMoney(MP_US_SEALED_SHIPPING)} &lt;$${MP_US_FREE_SHIPPING_THRESHOLD}, free ≥$${MP_US_FREE_SHIPPING_THRESHOLD}) · (n) = cum.`;

  const rowsHtml = Array.from({ length: rowCount }, (_, idx) => {
    const tcgBand = displayTcgBands[idx] || null;
    const mpBand = displayMpBands[idx] || null;
    const refBand = tcgBand || mpBand;
    const label = refBand?.label || '—';
    const rangeText = fmtCompactRange(refBand?.minPrice, refBand?.maxPrice);
    const isBelowLow = refBand?.key === 'below_low';

    return `
      <div class="depth-compare-row${isBelowLow ? ' depth-row-below' : ''}" title="${escapeHtml(`${label}: ${rangeText}`)}">
        ${renderDepthCell(tcgBand, maxQty, { side: 'tcg', rangeText })}
        ${renderDepthCell(mpBand, maxQty, { side: 'mp', label })}
      </div>
    `;
  }).join('');

  return `
    <section class="ledger-section" title="${escapeHtml(footerNote)}">
      <div class="ledger-sec-hdr">
        <span class="section-title">Market Depth</span>
        <span class="pill pill-muted mono">TCG ${tcgQtyText} · MP ${mpQtyText}</span>
      </div>
      <div class="depth-compare-table">
        <div class="depth-compare-header">
          <span class="col-divider"><span>Price</span><span>TCG</span></span>
          <span><span>MP</span><span>Band</span></span>
        </div>
        ${rowsHtml}
      </div>
    </section>
  `;
}

function renderPricesCard(tcg, mp, mpDepth, tcgDepth) {
  const tcgListings = tcgDepth?.listings;
  const hasLoadedTcgListings = Boolean(tcgDepth?.listingsLoaded);
  let tcgLowestTotal = null;
  let tcgSubText = '—';
  let tcgTitle = 'No TCGplayer total price available';
  if (hasLoadedTcgListings) {
    tcgLowestTotal = tcgListings?.lowestTotalPrice ?? null;
    if (tcgLowestTotal != null) {
      const top = tcgListings?.topListings?.[0] || null;
      tcgSubText = top
        ? formatShippingSubText(top.price, top.shippingPrice, { fallback: 'Incl. ship' })
        : 'Incl. ship';
      if (top && typeof top.shippingPrice === 'number' && top.shippingPrice > 0 && typeof top.price === 'number') {
        tcgTitle = `Item ${fmtMoney(top.price)} + ${fmtMoney(top.shippingPrice)} ship = ${fmtMoney(tcgLowestTotal)}`;
      } else if (top && top.shippingPrice === 0) {
        tcgTitle = `Item ${fmtMoney(top.price ?? tcgLowestTotal)} (Free shipping)`;
      } else {
        tcgTitle = 'Lowest total price including shipping';
      }
    }
  } else if (tcg?.lowestPriceWithShipping != null) {
    tcgLowestTotal = tcg.lowestPriceWithShipping;
    tcgSubText = 'Incl. ship';
    tcgTitle = 'Lowest total price including shipping';
  } else if (tcg?.lowestPrice != null) {
    tcgLowestTotal = tcg.lowestPrice;
    tcgSubText = 'Item only (excl. ship)';
    tcgTitle = 'Item price only (excluding shipping)';
  }
  const tcgQtyText = tcgListings
    ? tcgListings.isPartial
      ? `${tcgListings.totalQuantity}+`
      : tcgListings.totalQuantity
    : hasLoadedTcgListings
      ? '0'
      : '—';

  const mpFallback =
    typeof mp?.lowPrice === 'number' && Number.isFinite(mp.lowPrice) && mp.lowPrice > 0
      ? calcManaPoolSealedTotal(mp.lowPrice, 'US')
      : null;
  const hasMpDepthLow = mpDepth?.lowestTotalPrice != null;
  const mpLowestTotal = hasMpDepthLow
    ? mpDepth.lowestTotalPrice
    : (mpFallback?.landedPrice ?? null);
  const mpLowestShip = hasMpDepthLow
    ? (mpDepth.lowestTotalShipping ?? 0)
    : (mpFallback?.shippingPrice ?? 0);
  const mpLowestBase = hasMpDepthLow
    ? (mpDepth.lowestTotalBasePrice ?? null)
    : (mpFallback?.basePrice ?? null);
  const mpLowestCountry = hasMpDepthLow
    ? (mpDepth.lowestTotalCountry || 'US')
    : (mpFallback?.country || 'US');
  const mpThreshold =
    mpLowestCountry === 'CA' ? MP_CA_TO_US_FREE_SHIPPING_THRESHOLD : MP_US_FREE_SHIPPING_THRESHOLD;
  const mpTitle =
    mpLowestTotal == null
      ? 'No Mana Pool total price available'
      : mpLowestShip > 0
        ? `Item ${fmtMoney(mpLowestBase)} + ${fmtMoney(mpLowestShip)} ship = ${fmtMoney(mpLowestTotal)} (free ≥$${mpThreshold})`
        : `Item ${fmtMoney(mpLowestBase)} (Free shipping ≥$${mpThreshold})`;
  const mpSubText =
    mpLowestTotal == null
      ? '—'
      : formatShippingSubText(mpLowestBase, mpLowestShip, {
          country: mpLowestCountry,
          fallback: 'Incl. ship',
        });
  const mpQtyText = mp?.availableQuantity ?? mpDepth?.totalQuantity ?? '—';

  return `
    <section class="ledger-section prices-section">
      <div class="prices-split">
        <div class="price-col col-divider">
          <div class="price-col-head">
            <span class="price-col-label">TCGplayer</span>
            <span class="price-basis">Total</span>
          </div>
          <div class="price-main mono" title="${escapeHtml(tcgTitle)}">${fmtMoney(tcgLowestTotal)}</div>
          <div class="price-sub">${escapeHtml(tcgSubText)}</div>
        </div>
        <div class="price-col">
          <div class="price-col-head">
            <span class="price-col-label">Mana Pool</span>
            <span class="price-basis">Total</span>
          </div>
          <div class="price-main mono" title="${escapeHtml(mpTitle)}">${fmtMoney(mpLowestTotal)}</div>
          <div class="price-sub">${escapeHtml(mpSubText)}</div>
        </div>
      </div>
      <div class="prices-meta-split">
        <div class="prices-meta-col col-divider">
          <span>Mkt <strong class="mono">${fmtMoney(tcg?.marketPrice)}</strong></span>
          <span>Qty <strong class="mono">${tcgQtyText}</strong></span>
        </div>
        <div class="prices-meta-col">
          <span>Mkt <strong class="mono">${fmtMoney(mp?.marketPrice)}</strong></span>
          <span>Qty <strong class="mono">${mpQtyText}</strong></span>
        </div>
      </div>
      <div id="prices-trend-row" class="prices-trend-split">
        ${renderPricesTrendInner()}
      </div>
    </section>
  `;
}

function formatTrendPct(changePct) {
  if (typeof changePct !== 'number' || !Number.isFinite(changePct)) {
    return { text: '—', cls: 'trend-flat' };
  }
  const sign = changePct > 0 ? '+' : '';
  const rounded = Math.abs(changePct) >= 10 ? Math.round(changePct) : Number(changePct.toFixed(1));
  const cls = changePct > 0 ? 'trend-up' : changePct < 0 ? 'trend-down' : 'trend-flat';
  return { text: `${sign}${rounded}%`, cls };
}

function formatVelocity(stats, suffix = '/mo') {
  if (!stats || typeof stats.totalUnitsSold !== 'number' || !Number.isFinite(stats.totalUnitsSold)) {
    return '—';
  }
  const units = stats.totalUnitsSold;
  return `${units}${stats.isTruncated ? '+' : ''}${suffix}`;
}

function renderTrendCell(stats, isLoading, label, extraClass = '') {
  const cls = `prices-trend-col${extraClass ? ` ${extraClass}` : ''}`;
  if (isLoading && !stats) {
    return `<div class="${cls}"><span class="trend-label">30d</span><span class="trend-muted mono">…</span></div>`;
  }
  if (!stats) {
    return `<div class="${cls}" title="No 30-day landed sales history for ${escapeHtml(label)}"><span class="trend-label">30d</span><span class="trend-muted mono">—</span></div>`;
  }
  const trend = formatTrendPct(stats.changePct);
  const vel = formatVelocity(stats, '/mo');
  const title = `30d ${label} (incl. ship): ${trend.text} trend · ${stats.totalUnitsSold}${stats.isTruncated ? '+' : ''} units sold`;
  return `
    <div class="${cls}" title="${escapeHtml(title)}">
      <span class="trend-label">30d</span>
      <span class="trend-values mono">
        <strong class="${trend.cls}">${trend.text}</strong>
        <span class="trend-sep">·</span>
        <span class="trend-vel">${vel}</span>
      </span>
    </div>
  `;
}

function renderPricesTrendInner() {
  const h1m = state.historyByWindow['1M'] || null;
  const isLoading = Boolean(state.historyLoading['1M']);
  return `
    ${renderTrendCell(h1m?.tcgplayer ?? null, isLoading, 'TCGplayer', 'col-divider')}
    ${renderTrendCell(h1m?.manapool ?? null, isLoading, 'Mana Pool', '')}
  `;
}

function getDisplayedMarketLows(tcg, mp, mpDepth, tcgDepth) {
  const tcgListings = tcgDepth?.listings;
  const hasLoadedTcgListings = Boolean(tcgDepth?.listingsLoaded);
  const tcgLowestTotal = hasLoadedTcgListings
    ? (tcgListings?.lowestTotalPrice ?? null)
    : (tcg?.lowestPriceWithShipping ?? tcg?.lowestPrice ?? null);

  const mpFallback =
    typeof mp?.lowPrice === 'number' && Number.isFinite(mp.lowPrice) && mp.lowPrice > 0
      ? calcManaPoolSealedTotal(mp.lowPrice, 'US')
      : null;
  const mpLowestTotal =
    mpDepth?.lowestTotalPrice != null
      ? mpDepth.lowestTotalPrice
      : (mpFallback?.landedPrice ?? null);

  return { tcgLowestTotal, mpLowestTotal };
}

function renderMyInventoryColumn(inv, marketLow, extraClass) {
  const cls = `inv-col${extraClass ? ` ${extraClass}` : ''}`;
  const manageUrl = safeHttpUrl(inv?.manageUrl);

  if (!inv) {
    return `<div class="${cls}"><div class="inv-state-row"><span class="inv-state-text">—</span></div></div>`;
  }

  if (inv.status === 'signed_out') {
    return `
      <div class="${cls}">
        <div class="inv-state-row">
          <span class="inv-state-text">Signed out</span>
          ${
            manageUrl
              ? `<a class="inv-link inv-link-signin" href="${escapeHtml(manageUrl)}" target="_blank" rel="noopener noreferrer">Sign in ↗</a>`
              : ''
          }
        </div>
      </div>
    `;
  }

  if (inv.status === 'not_listed') {
    return `
      <div class="${cls}">
        <div class="inv-state-row">
          <span class="inv-state-text">Not listed</span>
          ${
            manageUrl
              ? `<a class="inv-link" href="${escapeHtml(manageUrl)}" target="_blank" rel="noopener noreferrer">Sell ↗</a>`
              : ''
          }
        </div>
      </div>
    `;
  }

  if (inv.status === 'listed') {
    const qty = Number.isFinite(inv.quantity) ? inv.quantity : 0;
    const price = inv.landedPrice ?? inv.price ?? null;
    const cue = formatMarketDeltaCue(inv.landedPrice, marketLow);
    const cueHtml = cue
      ? `<span class="pill ${cue.tone === 'success' ? 'pill-success' : 'pill-muted'} mono inv-cue">${escapeHtml(cue.label)}</span>`
      : '';
    const subText = formatShippingSubText(inv.price, inv.shippingPrice, { fallback: 'Free ship' });
    const tooltip =
      inv.shippingPrice > 0 && typeof inv.price === 'number'
        ? `${qty} listed · ${fmtMoney(inv.price)} + ${fmtMoney(inv.shippingPrice)} ship = ${fmtMoney(price)}`
        : `${qty} listed · ${fmtMoney(price)} (Free shipping)`;

    return `
      <div class="${cls}" title="${escapeHtml(tooltip)}">
        <div class="inv-top">
          <div class="inv-main">
            <span class="inv-price mono">${fmtMoney(price)}</span>
            <span class="inv-qty mono">${qty}<span class="inv-qty-unit">u</span></span>
          </div>
          ${cueHtml}
        </div>
        <div class="inv-bottom">
          <span class="inv-sub">${escapeHtml(subText)}</span>
          ${
            manageUrl
              ? `<a class="inv-link" href="${escapeHtml(manageUrl)}" target="_blank" rel="noopener noreferrer">Edit ↗</a>`
              : ''
          }
        </div>
      </div>
    `;
  }

  return `
    <div class="${cls}">
      <div class="inv-state-row">
        <span class="inv-state-text">—</span>
        ${
          manageUrl
            ? `<a class="inv-link" href="${escapeHtml(manageUrl)}" target="_blank" rel="noopener noreferrer">Manage ↗</a>`
            : ''
        }
      </div>
    </div>
  `;
}

function renderMyInventoryCard(c) {
  const sellerInv = c.sellerInventory;
  if (!sellerInv || (!sellerInv.tcgplayer && !sellerInv.manapool)) {
    return '';
  }

  const tcgInv = sellerInv.tcgplayer || null;
  const mpInv = sellerInv.manapool || null;
  const { tcgLowestTotal, mpLowestTotal } = getDisplayedMarketLows(
    c.tcgplayer,
    c.manapool,
    c.manapoolDepth,
    c.tcgplayerDepth
  );

  const tcgUnits = tcgInv?.status === 'listed' ? tcgInv.quantity : 0;
  const mpUnits = mpInv?.status === 'listed' ? mpInv.quantity : 0;
  const bothSignedOut = tcgInv?.status === 'signed_out' && mpInv?.status === 'signed_out';
  const summaryText = bothSignedOut
    ? 'Sign in'
    : tcgUnits === 0 && mpUnits === 0
      ? 'Not listed'
      : `TCG ${tcgUnits} · MP ${mpUnits}`;

  return `
    <section class="ledger-section">
      <div class="ledger-sec-hdr">
        <span class="section-title">My Inventory</span>
        <span class="pill pill-muted mono">${summaryText}</span>
      </div>
      <div class="inv-split">
        ${renderMyInventoryColumn(tcgInv, tcgLowestTotal, 'col-divider')}
        ${renderMyInventoryColumn(mpInv, mpLowestTotal, '')}
      </div>
    </section>
  `;
}

function renderHistorySparklineSvg(tcg, mp) {
  const model = buildSparklineModel({ tcg, mp, width: 344, height: 68, padX: 6, padY: 6 });
  if (!model.hasData) {
    state.currentSparklineModel = null;
    return `<div class="history-empty">No landed sales recorded in this timeframe.</div>`;
  }
  state.currentSparklineModel = model;

  const maxLabel = formatCompactRange(model.maxPrice, model.maxPrice);
  const minLabel = formatCompactRange(model.minPrice, model.minPrice);
  const sameBounds = model.minPrice === model.maxPrice;

  const tcgShape =
    model.tcg.polyline
      ? `<polyline class="spark-line spark-tcg" points="${model.tcg.polyline}" />`
      : model.tcg.dot
        ? `<circle class="spark-dot spark-tcg-dot" cx="${model.tcg.dot.cx}" cy="${model.tcg.dot.cy}" r="2.4" />`
        : '';

  const mpShape =
    model.mp.polyline
      ? `<polyline class="spark-line spark-mp" points="${model.mp.polyline}" />`
      : model.mp.dot
        ? `<circle class="spark-dot spark-mp-dot" cx="${model.mp.dot.cx}" cy="${model.mp.dot.cy}" r="2.4" />`
        : '';

  const ticks = Array.isArray(model.dateTicks) ? model.dateTicks : [];
  const ticksHtml =
    ticks.length > 0
      ? `<div class="history-date-ticks mono${ticks.length === 1 ? ' single' : ''}">${ticks
          .map((t) => `<span>${escapeHtml(t.label)}</span>`)
          .join('')}</div>`
      : '';

  return `
    <div id="history-hover-bar" class="history-hover-bar mono">
      <div id="history-hover-tcg" class="history-hover-col col-divider"><span>Hover chart</span></div>
      <div id="history-hover-mp" class="history-hover-col"><span>Date · price · qty</span></div>
    </div>
    <div class="history-chart-wrap">
      <div class="history-axis-labels mono">
        <span>${escapeHtml(maxLabel)}</span>
        ${sameBounds ? '' : `<span>${escapeHtml(minLabel)}</span>`}
      </div>
      <svg id="history-sparkline-svg" class="history-sparkline" viewBox="0 0 ${model.width} ${model.height}" role="img" aria-label="Price history sparkline">
        <line class="spark-grid" x1="0" y1="6" x2="${model.width}" y2="6" />
        <line class="spark-grid" x1="0" y1="${model.height - 6}" x2="${model.width}" y2="${model.height - 6}" />
        ${tcgShape}
        ${mpShape}
        <g id="history-hover-layer" class="spark-hover-layer hidden">
          <line id="history-crosshair" class="spark-crosshair" x1="0" y1="0" x2="0" y2="${model.height}" />
          <circle id="history-dot-tcg" class="spark-active-dot spark-tcg-dot hidden" r="3" />
          <circle id="history-dot-mp" class="spark-active-dot spark-mp-dot hidden" r="3" />
        </g>
      </svg>
    </div>
    ${ticksHtml}
  `;
}

function renderHistoryStatsCol(stats, label, extraClass = '') {
  const cls = `history-stat-strip-col mono${extraClass ? ` ${extraClass}` : ''}`;
  if (!stats) {
    return `<div class="${cls}" title="No ${escapeHtml(label)} history in this timeframe"><span class="trend-flat">—</span></div>`;
  }
  const trend = formatTrendPct(stats.changePct);
  const rangeText = formatCompactRange(stats.minPrice, stats.maxPrice);
  const soldText = `${stats.totalUnitsSold}${stats.isTruncated ? '+' : ''}u`;
  const title = `${label} (${stats.window}): Change ${trend.text} · Range ${rangeText} · ${stats.totalUnitsSold}${stats.isTruncated ? '+' : ''} units sold`;
  return `
    <div class="${cls}" title="${escapeHtml(title)}">
      <strong class="${trend.cls}">${trend.text}</strong>
      <span class="history-stat-range">${escapeHtml(rangeText)}</span>
      <strong class="history-stat-sold">${escapeHtml(soldText)}</strong>
    </div>
  `;
}

function renderHistoryBodyInner() {
  invalidateHoverCache();
  const winKey = state.selectedHistoryWindow;
  const data = state.historyByWindow[winKey] || null;
  const isLoading = Boolean(state.historyLoading[winKey]);

  if (isLoading && !data) {
    state.currentSparklineModel = null;
    return `
      <div class="history-loading">
        <div class="skeleton history-skeleton"></div>
      </div>
    `;
  }

  const tcg = data?.tcgplayer ?? null;
  const mp = data?.manapool ?? null;
  return `
    ${renderHistorySparklineSvg(tcg, mp)}
    <div class="history-stat-strip">
      ${renderHistoryStatsCol(tcg, 'TCGplayer', 'col-divider')}
      ${renderHistoryStatsCol(mp, 'Mana Pool', '')}
    </div>
  `;
}

function renderHistoryCard() {
  const winKey = state.selectedHistoryWindow;
  const pillsHtml = HISTORY_WINDOW_KEYS.map((key) => {
    const active = key === winKey;
    return `<button type="button" class="history-pill${active ? ' active' : ''}" data-window="${key}" aria-pressed="${active}">${key}</button>`;
  }).join('');

  return `
    <section id="history-card" class="ledger-section history-section">
      <div class="ledger-sec-hdr history-sec-hdr">
        <span class="section-title">History</span>
        <div class="history-pills" role="group" aria-label="Price history timeframe">
          ${pillsHtml}
        </div>
        <div class="history-legend" title="TCGplayer solid blue · Mana Pool dashed purple">
          <span class="legend-item"><span class="legend-swatch swatch-tcg"></span>T</span>
          <span class="legend-item"><span class="legend-swatch swatch-mp"></span>M</span>
        </div>
      </div>
      <div id="history-card-body">
        ${renderHistoryBodyInner()}
      </div>
    </section>
  `;
}

function formatHoverColHtml(point, cls) {
  if (!point) {
    return `<span class="hover-empty">No sale</span>`;
  }
  const dateLabel = formatShortChartDate(point.ts) || point.date;
  const qtyText = point.quantity != null && point.quantity > 0 ? ` (${point.quantity}u)` : '';
  return `<strong class="hover-date">${escapeHtml(dateLabel)}</strong><span class="${cls}">${fmtMoney(point.price)}${qtyText}</span>`;
}

function getHoverDomRefs() {
  if (hoverDomRefs && hoverDomRefs.svg && hoverDomRefs.svg.isConnected !== false) {
    return hoverDomRefs;
  }
  const svg = document.getElementById('history-sparkline-svg');
  if (!svg) return null;
  hoverDomRefs = {
    svg,
    rect: svg.getBoundingClientRect(),
    layer: document.getElementById('history-hover-layer'),
    crosshair: document.getElementById('history-crosshair'),
    tcgDot: document.getElementById('history-dot-tcg'),
    mpDot: document.getElementById('history-dot-mp'),
    tcgCol: document.getElementById('history-hover-tcg'),
    mpCol: document.getElementById('history-hover-mp'),
  };
  return hoverDomRefs;
}

function clearHistoryHover() {
  if (hoverRafId != null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(hoverRafId);
  }
  hoverRafId = null;
  pendingHoverClientX = null;
  if (lastHoverKey === null) return;
  lastHoverKey = null;

  const refs = hoverDomRefs || getHoverDomRefs();
  if (!refs) return;
  if (refs.layer) refs.layer.classList.add('hidden');
  if (refs.tcgDot) refs.tcgDot.classList.add('hidden');
  if (refs.mpDot) refs.mpDot.classList.add('hidden');
  if (refs.tcgCol) refs.tcgCol.innerHTML = '<span>Hover chart</span>';
  if (refs.mpCol) refs.mpCol.innerHTML = '<span>Date · price · qty</span>';
}

function flushHistoryHover() {
  const model = state.currentSparklineModel;
  const clientX = pendingHoverClientX;
  if (!model?.hasData || clientX == null) return;

  const refs = getHoverDomRefs();
  if (!refs?.svg) return;

  const rect = refs.rect;
  if (!rect || rect.width <= 0) return;

  const svgX = ((clientX - rect.left) / rect.width) * model.width;
  const hover = resolveHistoryHover(model, svgX);
  if (!hover) {
    clearHistoryHover();
    return;
  }

  const hoverKey = `${hover.x}|${hover.tcg?.ts ?? ''}|${hover.mp?.ts ?? ''}`;
  if (hoverKey === lastHoverKey) {
    return;
  }
  lastHoverKey = hoverKey;

  if (refs.crosshair) {
    refs.crosshair.setAttribute('x1', String(hover.x));
    refs.crosshair.setAttribute('x2', String(hover.x));
  }
  if (refs.tcgDot) {
    if (hover.tcg) {
      refs.tcgDot.setAttribute('cx', String(hover.tcg.x));
      refs.tcgDot.setAttribute('cy', String(hover.tcg.y));
      refs.tcgDot.classList.remove('hidden');
    } else {
      refs.tcgDot.classList.add('hidden');
    }
  }
  if (refs.mpDot) {
    if (hover.mp) {
      refs.mpDot.setAttribute('cx', String(hover.mp.x));
      refs.mpDot.setAttribute('cy', String(hover.mp.y));
      refs.mpDot.classList.remove('hidden');
    } else {
      refs.mpDot.classList.add('hidden');
    }
  }
  if (refs.layer) refs.layer.classList.remove('hidden');
  if (refs.tcgCol) refs.tcgCol.innerHTML = formatHoverColHtml(hover.tcg, 'hover-tcg');
  if (refs.mpCol) refs.mpCol.innerHTML = formatHoverColHtml(hover.mp, 'hover-mp');
}

function applyHistoryHover(event) {
  pendingHoverClientX = event.clientX;
  if (typeof requestAnimationFrame !== 'function') {
    flushHistoryHover();
    return;
  }
  if (hoverRafId != null) return;
  hoverRafId = requestAnimationFrame(() => {
    hoverRafId = null;
    flushHistoryHover();
  });
}

function wireHistoryEvents() {
  const cardEl = document.getElementById('history-card');
  if (cardEl && !cardEl.dataset.bound) {
    cardEl.dataset.bound = '1';
    cardEl.addEventListener('click', (event) => {
      const btn = event.target.closest('.history-pill');
      if (!btn) return;
      const winKey = btn.dataset.window;
      if (!HISTORY_WINDOW_KEYS.includes(winKey)) return;
      state.selectedHistoryWindow = winKey;
      updateHistoryUi();
      if (!state.historyByWindow[winKey]) {
        loadHistory(winKey, false);
      }
    });
    const handlePillHover = (event) => {
      const btn = event.target?.closest?.('.history-pill');
      if (!btn) return;
      const winKey = btn.dataset?.window;
      if (!HISTORY_WINDOW_KEYS.includes(winKey) || winKey === '1M') return;
      if (state.historyByWindow[winKey]) return;
      const c = state.comparison;
      if (!c || c.status === 'unsupported_page' || c.status === 'not_sealed') return;
      const tcgplayerId = c.tcgplayer?.productId ?? c.manapool?.tcgplayerId ?? null;
      const sealedMtgjsonId = c.manapoolSealedId ?? c.manapoolDepth?.sealedMtgjsonId ?? null;
      prefetchHistoryWindow(winKey, { tcgplayerId, sealedMtgjsonId, seq: state.historySeq });
    };
    cardEl.addEventListener('pointerenter', handlePillHover);
    cardEl.addEventListener('mouseover', handlePillHover);
    cardEl.addEventListener('pointermove', (event) => {
      const svg = event.target.closest('#history-sparkline-svg');
      if (!svg) return;
      applyHistoryHover(event);
    });
    cardEl.addEventListener('pointerout', (event) => {
      const svg = event.target.closest('#history-sparkline-svg');
      if (!svg) return;
      if (svg.contains(event.relatedTarget)) return;
      clearHistoryHover();
    });
    cardEl.addEventListener('pointerleave', () => {
      clearHistoryHover();
    });
  }
}

function updateHistoryUi() {
  const trendRow = document.getElementById('prices-trend-row');
  if (trendRow) {
    trendRow.innerHTML = renderPricesTrendInner();
  }
  const cardEl = document.getElementById('history-card');
  if (cardEl) {
    cardEl.querySelectorAll('.history-pill').forEach((btn) => {
      const active = btn.dataset.window === state.selectedHistoryWindow;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }
  const bodyEl = document.getElementById('history-card-body');
  if (bodyEl) {
    bodyEl.innerHTML = renderHistoryBodyInner();
  }
}

function renderBuyElsewhereBadge() {
  if (state.sourcingLoading && !state.sourcing) {
    return '<span class="buy-status mono">Checking…</span>';
  }

  let webCtrl = '';
  if (state.sourcing?.serpapiConfigured) {
    if (state.serpapiScanning) {
      webCtrl = '<span class="buy-status mono">Scanning…</span>';
    } else if (state.sourcing.serpapiScanned) {
      webCtrl = '<span class="buy-web-done mono" title="1st-party web scan cached for 45 min">Web ✓</span>';
    } else {
      webCtrl = '<button id="scan-web-btn" type="button" class="buy-scan-btn" title="Run on-demand 1st-party web scan via SerpApi (cached 45 min)">Scan web</button>';
    }
  }

  const offers = Array.isArray(state.sourcing?.offers) ? state.sourcing.offers : [];
  let statusPill = '<span class="pill pill-muted">No deals</span>';
  if (offers.length > 0 && typeof offers[0].deltaVsMarket === 'number') {
    const bestSave = Math.abs(offers[0].deltaVsMarket);
    statusPill = `<span class="pill pill-success mono buy-best-pill">Best -${fmtMoney(bestSave)}</span>`;
  } else if (state.sourcing?.partial) {
    statusPill = '<span class="buy-status mono">Checking…</span>';
  } else if (state.sourcingError) {
    statusPill = '<span class="pill pill-muted">Unavailable</span>';
  }

  return webCtrl ? `<span class="buy-hdr-right">${webCtrl}${statusPill}</span>` : statusPill;
}

function renderBuyElsewhereBodyInner() {
  if (state.sourcingLoading && !state.sourcing) {
    return `
      <div class="buy-loading">
        <div class="skeleton buy-skeleton"></div>
      </div>
    `;
  }

  if (state.sourcingError) {
    return '<div class="buy-empty-row"><span>Could not check trusted stores</span><span class="mono">—</span></div>';
  }

  const offers = Array.isArray(state.sourcing?.offers) ? state.sourcing.offers : [];
  const checkedCount = state.sourcing?.checkedCount ?? 0;
  const ebayChecked = Boolean(state.sourcing?.ebayChecked);
  const serpapiScanned = Boolean(state.sourcing?.serpapiScanned);

  if (offers.length === 0) {
    const extras = [];
    if (ebayChecked) extras.push('eBay');
    if (serpapiScanned) extras.push('web');
    const scope = extras.length > 0 ? ` · ${extras.join(' & ')}` : '';
    const label = checkedCount > 0
      ? `None cheaper across ${checkedCount} trusted stores${scope}`
      : `None cheaper across trusted stores${scope}`;
    return `<div class="buy-empty-row"><span>${escapeHtml(label)}</span><span class="mono">—</span></div>`;
  }

  return offers
    .slice(0, 2)
    .map((offer) => {
      const shipLabel =
        typeof offer.shippingPrice === 'number' && offer.shippingPrice > 0
          ? `+$${Math.round(offer.shippingPrice)}`
          : 'Free';
      const saveText =
        typeof offer.deltaVsMarket === 'number'
          ? `-${fmtMoney(Math.abs(offer.deltaVsMarket))}`
          : '';
      const cadTag = offer.currencyNote
        ? `<span class="buy-cad-tag" title="${escapeHtml(offer.originalPrice ? `CA$${offer.originalPrice.toFixed(2)} est. USD` : 'CAD→USD est.')}">CAD</span>`
        : '';
      const trustTag =
        offer.trustTier === 'past_seller'
          ? '<span class="buy-trust-star" title="Past trusted eBay seller">★</span>'
          : offer.trustTier === 'verified_ebay' && offer.trustBadge
            ? `<span class="buy-trust-pct mono" title="Verified Top-Rated eBay seller (${escapeHtml(offer.feedbackScore ?? '')} feedback)">${escapeHtml(offer.trustBadge)}</span>`
            : offer.trustTier === 'verified_1p'
              ? '<span class="buy-trust-check" title="Verified 1st-party merchant">✓</span>'
              : '';
      const safeOfferUrl = safeHttpUrl(offer.url);
      const tooltip = `${offer.title} · ${offer.storeName} · ${fmtMoney(offer.itemPrice)} + ${offer.shippingPrice > 0 ? fmtMoney(offer.shippingPrice) : '$0.00'} ship = ${fmtMoney(offer.landedPrice)}`;
      return `
        <div class="buy-row" title="${escapeHtml(tooltip)}">
          <div class="buy-store-cell">
            <span class="buy-store-name">${escapeHtml(offer.storeName)}</span>
            ${trustTag}
            ${cadTag}
          </div>
          <div class="buy-metrics mono">
            <span class="buy-ship">${escapeHtml(shipLabel)}</span>
            <strong class="buy-price">${fmtMoney(offer.landedPrice)}</strong>
            <span class="buy-save">${escapeHtml(saveText)}</span>
            ${safeOfferUrl ? `<a class="buy-link" href="${escapeHtml(safeOfferUrl)}" target="_blank" rel="noopener noreferrer">Buy ↗</a>` : ''}
          </div>
        </div>
      `;
    })
    .join('');
}

function renderBuyElsewhereCard() {
  return `
    <section id="buy-elsewhere-card" class="ledger-section buy-elsewhere-section">
      <div class="ledger-sec-hdr">
        <span class="section-title">Buy Elsewhere</span>
        <span id="buy-elsewhere-badge">${renderBuyElsewhereBadge()}</span>
      </div>
      <div id="buy-elsewhere-body" class="buy-list">
        ${renderBuyElsewhereBodyInner()}
      </div>
    </section>
  `;
}

function wireScanWebButton() {
  document.getElementById('scan-web-btn')?.addEventListener('click', () => {
    triggerSerpApiScan();
  });
}

function updateBuyElsewhereUi() {
  const badgeEl = document.getElementById('buy-elsewhere-badge');
  if (badgeEl) {
    badgeEl.innerHTML = renderBuyElsewhereBadge();
    wireScanWebButton();
  }
  const bodyEl = document.getElementById('buy-elsewhere-body');
  if (bodyEl) {
    bodyEl.innerHTML = renderBuyElsewhereBodyInner();
  }
}

function renderComparison(c) {
  const depthHtml = c.depthPending
    ? renderPendingPlaceholder('Market Depth', 'pending-depth')
    : renderDualDepthCard(c.tcgplayerDepth?.listings, c.manapoolDepth);
  const salesHtml = c.depthPending
    ? renderPendingPlaceholder('Recent Sales', 'pending-sales')
    : renderRecentSalesCard(c.tcgplayerDepth?.latestSales, c.manapoolSales);

  return `
    <div class="ledger">
      <div id="product-bar-slot">${buildProductBarInner(c)}</div>
      <div id="notices-slot">${buildNoticesInner(c)}</div>
      <div id="prices-slot">${renderPricesCard(c.tcgplayer, c.manapool, c.manapoolDepth, c.tcgplayerDepth)}</div>
      <div id="my-inventory-slot">${renderMyInventoryCard(c)}</div>
      <div id="depth-slot">${depthHtml}</div>
      <div id="recent-sales-slot">${salesHtml}</div>
      ${renderHistoryCard()}
      ${renderBuyElsewhereCard()}
    </div>
  `;
}

function render() {
  invalidateHoverCache();
  updateSitePill();
  updateFooter();

  if (state.loading) {
    contentEl.innerHTML = renderLoading();
    return;
  }

  if (state.error) {
    contentEl.innerHTML = renderError();
    document.getElementById('retry-btn')?.addEventListener('click', () => {
      loadForUrl(state.currentUrl, true);
    });
    return;
  }

  const c = state.comparison;
  if (!c || c.status === 'unsupported_page') {
    contentEl.innerHTML = renderUnsupported();
    return;
  }

  if (c.status === 'not_sealed') {
    contentEl.innerHTML = renderNotSealed(c);
    return;
  }

  contentEl.innerHTML = renderComparison(c);
  wireHistoryEvents();
  wireScanWebButton();
}

// Event wiring
refreshBtn.addEventListener('click', async () => {
  const url = (await getActiveTabUrl()) || state.currentUrl;
  loadForUrl(url, true);
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'SOURCING_UPDATE') {
    if (message.requestId != null && message.requestId !== state.sourcingSeq) {
      return;
    }
    if (!message.result) return;
    const prevOffers = state.sourcing?.offers || [];
    const nextOffers = message.result.offers || [];
    const prevWasPartial = Boolean(state.sourcing?.partial);
    const sigChanged = offersSignature(prevOffers) !== offersSignature(nextOffers);
    state.sourcing = message.result;
    syncCurrentToPanelCache();
    if (sigChanged || (prevWasPartial && nextOffers.length === 0)) {
      updateBuyElsewhereUi();
    }
    return;
  }

  if (message?.type !== 'ACTIVE_TAB_CHANGED') return;
  if (state.windowId != null && message.windowId != null && message.windowId !== state.windowId) {
    return;
  }
  const nextUrl = message.url || '';
  if (getUrlIdentity(nextUrl) === getUrlIdentity(state.currentUrl)) {
    state.currentUrl = nextUrl;
    return;
  }
  loadForUrl(nextUrl, false);
});

// Boot
(async function init() {
  ensureSidepanelPort();
  try {
    state.windowId = (await chrome.windows?.getCurrent?.())?.id ?? null;
  } catch {
    state.windowId = null;
  }
  const url = await getActiveTabUrl();
  await loadForUrl(url, false);
})();
