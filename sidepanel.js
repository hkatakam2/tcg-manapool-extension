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
} from './lib/history.js';
import {
  DEFAULT_SHOPIFY_STORES,
  buildQuickCheckLinks,
  normalizeStoreDomain,
} from './lib/sourcing.js';

const HISTORY_WINDOW_KEYS = ['1M', '3M', '6M', '1Y'];

const TEST_TCG_URL =
  'https://www.tcgplayer.com/product/238746/magic-adventures-in-the-forgotten-realms-adventures-in-the-forgotten-realms-collector-booster-pack?Language=English';
const TEST_MP_URL = 'https://manapool.com/sealed/afr/collector-booster-pack';

const state = {
  currentUrl: '',
  windowId: null,
  comparison: null,
  loading: false,
  error: null,
  requestSeq: 0,
  historySeq: 0,
  historyByWindow: {},
  historyLoading: {},
  selectedHistoryWindow: '1M',
  activeMode: 'seller',
  sourcingSeq: 0,
  sourcing: null,
  sourcingLoading: false,
  sourcingError: null,
  storesDrawerOpen: false,
  sourcingStores: null,
  storesSaving: false,
  storesError: null,
};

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

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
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
  state.historyLoading[windowKey] = true;
  updateHistoryUi();

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_HISTORY',
      tcgplayerId,
      sealedMtgjsonId,
      windowKey,
      forceRefresh,
    });

    if (seq !== state.historySeq) return;
    if (!response?.ok) return;

    state.historyByWindow[windowKey] = response.result;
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

async function loadSourcing(forceRefresh = false) {
  const c = state.comparison;
  if (!c || c.status === 'unsupported_page' || c.status === 'not_sealed') return;
  const productName = c.productName || c.slug || '';
  if (!productName) return;

  if (!forceRefresh && state.sourcing && state.sourcing.productName === productName) {
    return;
  }

  const seq = ++state.sourcingSeq;
  state.sourcingLoading = true;
  state.sourcingError = null;
  render();

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_SOURCING',
      productName,
      referenceLow: getReferenceLow(c),
      forceRefresh,
    });
    if (seq !== state.sourcingSeq) return;
    if (!response?.ok) {
      throw new Error(response?.error || 'Failed to load sourcing offers');
    }
    state.sourcing = response.result;
  } catch (err) {
    if (seq !== state.sourcingSeq) return;
    state.sourcingError = err?.message || 'Unexpected error';
  } finally {
    if (seq === state.sourcingSeq) {
      state.sourcingLoading = false;
      refreshBtn.classList.remove('spinning');
      render();
    }
  }
}

async function loadSourcingSettings() {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_SOURCING_SETTINGS' });
    if (response?.ok && Array.isArray(response.stores)) {
      state.sourcingStores = response.stores.map((s) => ({ ...s }));
      return;
    }
  } catch {
    // Fallback to defaults if message fails
  }
  state.sourcingStores = DEFAULT_SHOPIFY_STORES.map((s) => ({ ...s }));
}

async function persistSourcingSettings(stores) {
  state.storesSaving = true;
  state.storesError = null;
  render();

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'SAVE_SOURCING_SETTINGS',
      stores,
    });
    if (!response?.ok) {
      throw new Error(response?.error || 'Could not save store settings');
    }
    state.sourcingStores = response.stores.map((s) => ({ ...s }));
    state.sourcing = null;
    state.storesDrawerOpen = false;
    state.storesSaving = false;
    await loadSourcing(true);
  } catch (err) {
    state.storesSaving = false;
    state.storesError = err?.message || 'Could not save store settings';
    render();
  }
}

async function loadForUrl(url, forceRefresh = false) {
  const seq = ++state.requestSeq;
  state.historySeq += 1;
  state.sourcingSeq += 1;
  state.currentUrl = url || '';
  state.loading = true;
  state.error = null;
  state.historyByWindow = {};
  state.historyLoading = {};
  state.selectedHistoryWindow = '1M';
  state.sourcing = null;
  state.sourcingLoading = false;
  state.sourcingError = null;
  state.storesDrawerOpen = false;
  if (forceRefresh) refreshBtn.classList.add('spinning');
  render();

  let loadedComparison = null;
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_COMPARISON',
      url: state.currentUrl,
      forceRefresh,
    });

    if (seq !== state.requestSeq) return;

    if (!response?.ok) {
      throw new Error(response?.error || 'Failed to load comparison data');
    }

    state.comparison = response.result;
    loadedComparison = response.result;
  } catch (err) {
    if (seq !== state.requestSeq) return;
    state.error = err?.message || 'Unexpected error';
  } finally {
    if (seq === state.requestSeq) {
      state.loading = false;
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
    loadHistory('1M', forceRefresh);
    if (state.activeMode === 'sourcing') {
      loadSourcing(forceRefresh);
    }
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
  const manageUrl = inv?.manageUrl || null;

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
  const model = buildSparklineModel({ tcg, mp, width: 324, height: 40, padX: 4, padY: 5 });
  if (!model.hasData) {
    return `<div class="history-empty">No landed sales recorded in this timeframe.</div>`;
  }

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

  return `
    <div class="history-chart-wrap">
      <div class="history-axis-labels mono">
        <span>${escapeHtml(maxLabel)}</span>
        ${sameBounds ? '' : `<span>${escapeHtml(minLabel)}</span>`}
      </div>
      <svg class="history-sparkline" viewBox="0 0 ${model.width} ${model.height}" preserveAspectRatio="none" role="img" aria-label="Price history sparkline">
        <line class="spark-grid" x1="0" y1="5" x2="${model.width}" y2="5" />
        <line class="spark-grid" x1="0" y1="${model.height - 5}" x2="${model.width}" y2="${model.height - 5}" />
        ${tcgShape}
        ${mpShape}
      </svg>
    </div>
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
  const winKey = state.selectedHistoryWindow;
  const data = state.historyByWindow[winKey] || null;
  const isLoading = Boolean(state.historyLoading[winKey]);

  if (isLoading && !data) {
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

function renderModeBar() {
  const isSeller = state.activeMode !== 'sourcing';
  return `
    <div id="mode-bar" class="mode-bar" role="tablist" aria-label="Extension view mode">
      <button type="button" class="mode-tab${isSeller ? ' active' : ''}" data-mode="seller" role="tab" aria-selected="${isSeller}">
        Seller
      </button>
      <button type="button" class="mode-tab${!isSeller ? ' active' : ''}" data-mode="sourcing" role="tab" aria-selected="${!isSeller}">
        Buy / Source
      </button>
    </div>
  `;
}

function renderDeltaPill(delta) {
  if (typeof delta !== 'number' || !Number.isFinite(delta)) return '';
  if (Math.abs(delta) < 0.005) {
    return '<span class="source-delta source-delta-even mono">At low</span>';
  }
  const sign = delta > 0 ? '+' : '-';
  const cls = delta < 0 ? 'source-delta-save' : 'source-delta-high';
  return `<span class="source-delta ${cls} mono">${sign}${fmtMoney(Math.abs(delta)).replace('-', '')}</span>`;
}

function renderStoresDrawer() {
  if (!state.storesDrawerOpen) return '';
  const stores = Array.isArray(state.sourcingStores) && state.sourcingStores.length > 0
    ? state.sourcingStores
    : DEFAULT_SHOPIFY_STORES;

  const rowsHtml = stores
    .map((store, idx) => {
      const domainLabel = escapeHtml(store.domain);
      const currBadge =
        store.currency === 'CAD'
          ? '<span class="source-currency-pill">CAD</span>'
          : '';
      return `
        <div class="store-cfg-row" data-store-idx="${idx}">
          <label class="store-cfg-toggle" title="${domainLabel}">
            <input type="checkbox" class="store-enabled-input" data-idx="${idx}" ${store.enabled !== false ? 'checked' : ''} />
            <span class="store-cfg-name">${escapeHtml(store.name)}</span>
            ${currBadge}
          </label>
          <div class="store-cfg-nums">
            <label class="store-num-field" title="Free shipping threshold ($)">
              <span>≥$</span>
              <input type="number" min="0" step="1" class="store-threshold-input mono" data-idx="${idx}" value="${escapeHtml(store.freeShipThreshold)}" />
            </label>
            <label class="store-num-field" title="Flat shipping below threshold ($)">
              <span>+$</span>
              <input type="number" min="0" step="0.01" class="store-ship-input mono" data-idx="${idx}" value="${escapeHtml(store.flatShipping)}" />
            </label>
            ${
              store.isCustom
                ? `<button type="button" class="store-remove-btn" data-idx="${idx}" title="Remove store" aria-label="Remove ${escapeHtml(store.name)}">×</button>`
                : ''
            }
          </div>
        </div>
      `;
    })
    .join('');

  return `
    <div id="stores-drawer" class="stores-drawer">
      <div class="stores-drawer-hdr">
        <span>Trusted Shopify Stores</span>
        <span class="stores-drawer-hint">Free ship ≥ / Flat ship</span>
      </div>
      ${state.storesError ? `<div class="stores-error">${escapeHtml(state.storesError)}</div>` : ''}
      <div class="stores-cfg-list">
        ${rowsHtml}
      </div>
      <div class="store-add-form">
        <div class="store-add-title">Add Shopify Store</div>
        <div class="store-add-grid">
          <input id="add-store-name" type="text" placeholder="Store name" class="store-add-input" />
          <input id="add-store-domain" type="text" placeholder="domain.com" class="store-add-input mono" />
          <input id="add-store-threshold" type="number" min="0" step="1" value="150" placeholder="Free ≥" class="store-add-input mono" title="Free shipping threshold ($)" />
          <input id="add-store-ship" type="number" min="0" step="0.01" value="9.99" placeholder="Ship $" class="store-add-input mono" title="Flat shipping ($)" />
        </div>
        <button id="add-store-btn" type="button" class="btn-mini">+ Add store</button>
      </div>
      <div class="stores-drawer-actions">
        <button id="reset-stores-btn" type="button" class="btn-mini btn-mini-ghost">Reset defaults</button>
        <div class="stores-drawer-right">
          <button id="cancel-stores-btn" type="button" class="btn-mini btn-mini-ghost">Close</button>
          <button id="save-stores-btn" type="button" class="btn-mini btn-mini-primary" ${state.storesSaving ? 'disabled' : ''}>
            ${state.storesSaving ? 'Saving…' : 'Save & Recheck'}
          </button>
        </div>
      </div>
    </div>
  `;
}

function renderSourcingBody(c) {
  const productName = c.productName || c.slug || 'Sealed Product';
  const refLow = getReferenceLow(c);
  const sourcing = state.sourcing;
  const offers = Array.isArray(sourcing?.offers) ? sourcing.offers : [];
  const checkedCount = sourcing?.checkedCount ?? DEFAULT_SHOPIFY_STORES.length;
  const failedStores = Array.isArray(sourcing?.failedStores) ? sourcing.failedStores : [];
  const quickLinks =
    Array.isArray(sourcing?.quickLinks) && sourcing.quickLinks.length > 0
      ? sourcing.quickLinks
      : buildQuickCheckLinks(productName);

  let statusText = 'Ready';
  if (state.sourcingLoading) {
    statusText = 'Checking…';
  } else if (sourcing) {
    const dealWord = offers.length === 1 ? 'offer' : 'offers';
    statusText = `${checkedCount} stores · ${offers.length} ${dealWord}`;
  }

  let listHtml = '';
  if (state.sourcingLoading && !sourcing) {
    listHtml = `
      <div class="source-loading">
        <div class="skeleton"></div>
        <div class="skeleton" style="width: 82%"></div>
        <div class="skeleton" style="width: 68%"></div>
      </div>
    `;
  } else if (state.sourcingError) {
    listHtml = `
      <div class="source-empty">
        <strong>Could not check stores.</strong> ${escapeHtml(state.sourcingError)}
        <div><button id="retry-sourcing-btn" type="button" class="btn-mini">Retry</button></div>
      </div>
    `;
  } else if (offers.length === 0) {
    listHtml = `
      <div class="source-empty">
        <strong>No in-stock matches found</strong> across ${checkedCount} trusted Shopify stores.
        <span class="source-empty-sub">Strict filter hides singles, opened boxes, wrong variants, and non-English listings.</span>
      </div>
    `;
  } else {
    listHtml = `
      <div class="source-list">
        ${offers
          .map((offer) => {
            const shipSub = formatShippingSubText(offer.itemPrice, offer.shippingPrice, {
              fallback: 'Est. incl. ship',
            });
            const cadPill = offer.currencyNote
              ? `<span class="source-currency-pill" title="${escapeHtml(offer.originalPrice ? `Listed at CA$${offer.originalPrice.toFixed(2)}` : 'Converted from CAD')}">${escapeHtml(offer.currencyNote)}</span>`
              : '';
            return `
              <div class="source-row">
                <div class="source-row-top">
                  <div class="source-store-wrap">
                    <span class="source-store-name">${escapeHtml(offer.storeName)}</span>
                    ${cadPill}
                  </div>
                  <div class="source-price-wrap">
                    <span class="source-landed mono">${fmtMoney(offer.landedPrice)}</span>
                    ${renderDeltaPill(offer.deltaVsMarket)}
                  </div>
                </div>
                <div class="source-row-bot">
                  <span class="source-title" title="${escapeHtml(offer.title)}">${escapeHtml(offer.title)}</span>
                  <div class="source-meta-right">
                    <span class="source-ship mono">${escapeHtml(shipSub)}</span>
                    <a class="source-buy-link" href="${escapeHtml(offer.url)}" target="_blank" rel="noopener noreferrer">Buy ↗</a>
                  </div>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  }

  const failedNote =
    !state.sourcingLoading && failedStores.length > 0
      ? `<div class="source-failed-note">Skipped (${failedStores.length}): ${escapeHtml(failedStores.slice(0, 3).join(', '))}${failedStores.length > 3 ? '…' : ''}</div>`
      : '';

  const quickLinksHtml = quickLinks
    .map(
      (link) =>
        `<a class="quick-portal-pill" href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.name)} ↗</a>`
    )
    .join('');

  return `
    <div class="ledger">
      ${renderModeBar()}
      <section class="ledger-product-bar">
        <div class="product-bar-main">
          ${c.setCode ? `<span class="pill pill-muted mono product-set">${escapeHtml(c.setCode)}</span>` : ''}
          <h1 class="product-title" title="${escapeHtml(productName)}">${escapeHtml(productName)}</h1>
        </div>
        ${
          refLow != null
            ? `<span class="pill pill-muted mono ref-low-pill" title="Lowest listed total price on TCGplayer or Mana Pool">Ref ${fmtMoney(refLow)}</span>`
            : ''
        }
      </section>

      <section class="ledger-section">
        <div class="ledger-sec-hdr source-sec-hdr">
          <div class="source-hdr-left">
            <span class="section-title">Trusted Portals</span>
            <span class="source-status mono">${escapeHtml(statusText)}</span>
          </div>
          <button id="toggle-stores-btn" type="button" class="btn-mini btn-stores${state.storesDrawerOpen ? ' active' : ''}" aria-expanded="${state.storesDrawerOpen}">
            ⚙ Stores
          </button>
        </div>
        ${renderStoresDrawer()}
        ${listHtml}
        ${failedNote}
      </section>

      <section class="ledger-section">
        <div class="ledger-sec-hdr">
          <span class="section-title">Quick-Check Portals</span>
          <span class="source-status">1-click search</span>
        </div>
        <div class="quick-portals-grid">
          ${quickLinksHtml}
        </div>
      </section>
    </div>
  `;
}

function wireModeEvents() {
  const modeBar = document.getElementById('mode-bar');
  if (!modeBar || modeBar.dataset.bound) return;
  modeBar.dataset.bound = '1';
  modeBar.addEventListener('click', (event) => {
    const tab = event.target.closest('.mode-tab');
    if (!tab) return;
    const nextMode = tab.dataset.mode;
    if (nextMode !== 'seller' && nextMode !== 'sourcing') return;
    if (state.activeMode === nextMode) return;
    state.activeMode = nextMode;
    state.storesDrawerOpen = false;
    render();
    if (nextMode === 'sourcing') {
      loadSourcing(false);
    }
  });
}

function collectStoreDraftFromDom() {
  const base = Array.isArray(state.sourcingStores) && state.sourcingStores.length > 0
    ? state.sourcingStores
    : DEFAULT_SHOPIFY_STORES;
  const rows = document.querySelectorAll('.store-cfg-row');
  return Array.from(rows).map((row) => {
    const idx = Number(row.dataset.storeIdx);
    const original = base[idx] || {};
    const enabled = row.querySelector('.store-enabled-input')?.checked !== false;
    const thresholdRaw = Number(row.querySelector('.store-threshold-input')?.value);
    const shipRaw = Number(row.querySelector('.store-ship-input')?.value);
    return {
      ...original,
      enabled,
      freeShipThreshold: Number.isFinite(thresholdRaw) && thresholdRaw >= 0 ? thresholdRaw : original.freeShipThreshold,
      flatShipping: Number.isFinite(shipRaw) && shipRaw >= 0 ? shipRaw : original.flatShipping,
    };
  });
}

function wireSourcingEvents() {
  document.getElementById('retry-sourcing-btn')?.addEventListener('click', () => {
    loadSourcing(true);
  });

  document.getElementById('toggle-stores-btn')?.addEventListener('click', async () => {
    state.storesDrawerOpen = !state.storesDrawerOpen;
    state.storesError = null;
    if (state.storesDrawerOpen && !state.sourcingStores) {
      await loadSourcingSettings();
    }
    render();
  });

  document.getElementById('cancel-stores-btn')?.addEventListener('click', () => {
    state.storesDrawerOpen = false;
    state.storesError = null;
    render();
  });

  document.getElementById('reset-stores-btn')?.addEventListener('click', () => {
    state.sourcingStores = DEFAULT_SHOPIFY_STORES.map((s) => ({ ...s }));
    state.storesError = null;
    render();
  });

  document.getElementById('save-stores-btn')?.addEventListener('click', () => {
    const draft = collectStoreDraftFromDom();
    persistSourcingSettings(draft);
  });

  document.querySelectorAll('.store-remove-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      const draft = collectStoreDraftFromDom();
      draft.splice(idx, 1);
      state.sourcingStores = draft;
      render();
    });
  });

  document.getElementById('add-store-btn')?.addEventListener('click', () => {
    const nameInput = document.getElementById('add-store-name');
    const domainInput = document.getElementById('add-store-domain');
    const thresholdInput = document.getElementById('add-store-threshold');
    const shipInput = document.getElementById('add-store-ship');

    const domain = normalizeStoreDomain(domainInput?.value || '');
    if (!domain) {
      state.storesError = 'Enter a valid Shopify domain (e.g. mylgs.com).';
      render();
      return;
    }

    const draft = collectStoreDraftFromDom();
    if (draft.some((s) => normalizeStoreDomain(s.domain) === domain)) {
      state.storesError = `${domain} is already in your list.`;
      render();
      return;
    }

    const name = (nameInput?.value || '').trim() || domain;
    const freeShipThreshold = Number(thresholdInput?.value);
    const flatShipping = Number(shipInput?.value);

    draft.push({
      id: domain.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
      name,
      domain,
      enabled: true,
      freeShipThreshold: Number.isFinite(freeShipThreshold) && freeShipThreshold >= 0 ? freeShipThreshold : 150,
      flatShipping: Number.isFinite(flatShipping) && flatShipping >= 0 ? flatShipping : 9.99,
      currency: 'USD',
      isCustom: true,
    });
    state.sourcingStores = draft;
    state.storesError = null;
    render();
  });
}

function renderComparison(c) {
  const tcg = c.tcgplayer;
  const mp = c.manapool;
  const isFromTcg = c.sourceSite === 'tcgplayer';
  const counterpartUrl = isFromTcg
    ? mp?.url || c.fallbackUrls?.manapool
    : tcg?.url || c.fallbackUrls?.tcgplayer;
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

  return `
    <div class="ledger">
      ${renderModeBar()}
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

      ${notices.map((n) => `<div class="notice-box ledger-notice">${n}</div>`).join('')}

      ${renderPricesCard(tcg, mp, c.manapoolDepth, c.tcgplayerDepth)}
      ${renderMyInventoryCard(c)}
      ${renderDualDepthCard(c.tcgplayerDepth?.listings, c.manapoolDepth)}
      ${renderRecentSalesCard(c.tcgplayerDepth?.latestSales, c.manapoolSales)}
      ${renderHistoryCard()}
    </div>
  `;
}

function render() {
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

  if (state.activeMode === 'sourcing') {
    contentEl.innerHTML = renderSourcingBody(c);
    wireModeEvents();
    wireSourcingEvents();
    return;
  }

  contentEl.innerHTML = renderComparison(c);
  wireModeEvents();
  wireHistoryEvents();
}

// Event wiring
refreshBtn.addEventListener('click', async () => {
  if (state.activeMode === 'sourcing' && state.comparison && state.comparison.status !== 'unsupported_page' && state.comparison.status !== 'not_sealed') {
    refreshBtn.classList.add('spinning');
    loadSourcing(true);
    return;
  }
  const url = (await getActiveTabUrl()) || state.currentUrl;
  loadForUrl(url, true);
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'ACTIVE_TAB_CHANGED') return;
  if (state.windowId != null && message.windowId != null && message.windowId !== state.windowId) {
    return;
  }
  const nextUrl = message.url || '';
  if (nextUrl !== state.currentUrl) {
    loadForUrl(nextUrl, false);
  }
});

// Boot
(async function init() {
  try {
    state.windowId = (await chrome.windows?.getCurrent?.())?.id ?? null;
  } catch {
    state.windowId = null;
  }
  const url = await getActiveTabUrl();
  await loadForUrl(url, false);
})();
