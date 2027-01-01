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
  historyExpanded: false,
};

const contentEl = document.getElementById('content');
const sitePillEl = document.getElementById('site-pill');
const refreshBtn = document.getElementById('refresh-btn');
const footerEl = document.getElementById('footer');
const freshnessEl = document.getElementById('freshness-text');

function fmtMoney(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  return `${sign}$${Math.abs(value).toFixed(2)}`;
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

async function loadForUrl(url, forceRefresh = false) {
  const seq = ++state.requestSeq;
  state.historySeq += 1;
  state.currentUrl = url || '';
  state.loading = true;
  state.error = null;
  state.historyByWindow = {};
  state.historyLoading = {};
  state.selectedHistoryWindow = '1M';
  state.historyExpanded = false;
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
  const parts = [];
  if (c.fetchedAt) parts.push(`Checked ${timeAgo(c.fetchedAt)}`);
  if (c.catalogAsOf) {
    const asOfMs = Date.parse(c.catalogAsOf);
    if (!Number.isNaN(asOfMs)) parts.push(`MP export ${timeAgo(asOfMs)}`);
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
      <details class="card depth-card" open>
        <summary class="depth-summary">
          <span class="section-title">Recent Sales</span>
          <span class="pill pill-muted">Unavailable</span>
        </summary>
        <div class="sales-empty">No recent sales data available for TCGplayer or Mana Pool.</div>
      </details>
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
    <details class="card depth-card" open>
      <summary class="depth-summary">
        <span class="section-title">Recent Sales</span>
        <span class="pill pill-muted mono">Avg ${summaryTcg} (${tcgUnits}) · ${summaryMp} (${mpUnits})</span>
      </summary>
      <div class="sales-split">
        ${renderRecentSalesColumn('col-divider', hasTcg, tcgRowsHtml)}
        ${renderRecentSalesColumn('', hasMp, mpRowsHtml)}
      </div>
      <div class="depth-note">Both incl. ship (MP: +${fmtMoney(MP_US_SEALED_SHIPPING)} &lt;$${MP_US_FREE_SHIPPING_THRESHOLD}, free ≥$${MP_US_FREE_SHIPPING_THRESHOLD})</div>
    </details>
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
    <details class="card depth-card" open>
      <summary class="depth-summary">
        <span class="section-title">Market Depth</span>
        <span class="pill pill-muted mono">TCG ${tcgQtyText} · MP ${mpQtyText}</span>
      </summary>
      <div class="depth-compare-table">
        <div class="depth-compare-header">
          <span class="col-divider"><span>Price</span><span>TCGplayer</span></span>
          <span><span>Mana Pool</span><span>Band</span></span>
        </div>
        ${rowsHtml}
      </div>
      <div class="depth-note">${footerNote}</div>
    </details>
  `;
}

function renderPricesCard(tcg, mp, mpDepth, tcgDepth) {
  const tcgListings = tcgDepth?.listings;
  const hasLoadedTcgListings = Boolean(tcgDepth?.listingsLoaded);
  let tcgLowestTotal = null;
  let tcgSubText = '—';
  if (hasLoadedTcgListings) {
    tcgLowestTotal = tcgListings?.lowestTotalPrice ?? null;
    if (tcgLowestTotal != null) {
      tcgSubText =
        tcgListings?.topListings?.[0]?.shippingPrice === 0 ? 'Free shipping' : 'Incl. shipping';
    }
  } else if (tcg?.lowestPriceWithShipping != null) {
    tcgLowestTotal = tcg.lowestPriceWithShipping;
    tcgSubText = 'Incl. shipping';
  } else if (tcg?.lowestPrice != null) {
    tcgLowestTotal = tcg.lowestPrice;
    tcgSubText = 'Item only (excl. ship)';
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
        ? `Item ${fmtMoney(mpLowestBase)} + ${fmtMoney(mpLowestShip)} ship = ${fmtMoney(mpLowestTotal)}`
        : `Item ${fmtMoney(mpLowestBase)} (Free shipping ≥$${mpThreshold})`;
  const mpSubText =
    mpLowestTotal == null
      ? '—'
      : mpLowestShip > 0
        ? `+${fmtMoney(mpLowestShip)} ${mpLowestCountry === 'CA' ? 'CA ' : ''}ship (&lt;$${mpThreshold})`
        : `Free ship (≥$${mpThreshold})`;
  const mpQtyText = mp?.availableQuantity ?? mpDepth?.totalQuantity ?? '—';

  return `
    <section class="card prices-card">
      <div class="prices-split">
        <div class="price-col col-divider">
          <div class="price-col-head">
            <span class="price-col-label">TCGplayer</span>
            <span class="price-basis">Total</span>
          </div>
          <div class="price-main mono" title="Lowest total price including shipping">${fmtMoney(tcgLowestTotal)}</div>
          <div class="price-sub">${tcgSubText}</div>
        </div>
        <div class="price-col">
          <div class="price-col-head">
            <span class="price-col-label">Mana Pool</span>
            <span class="price-basis">Total</span>
          </div>
          <div class="price-main mono" title="${escapeHtml(mpTitle)}">${fmtMoney(mpLowestTotal)}</div>
          <div class="price-sub">${mpSubText}</div>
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
    const subText =
      inv.shippingPrice > 0 && typeof inv.price === 'number'
        ? `${fmtMoney(inv.price)} + ${fmtMoney(inv.shippingPrice)} ship`
        : 'Free ship';
    const tooltip =
      inv.shippingPrice > 0 && typeof inv.price === 'number'
        ? `${qty} listed · ${fmtMoney(inv.price)} + ${fmtMoney(inv.shippingPrice)} ship = ${fmtMoney(price)}`
        : `${qty} listed · ${fmtMoney(price)} (Free shipping)`;

    return `
      <div class="${cls}" title="${escapeHtml(tooltip)}">
        <div class="inv-top">
          <div class="inv-main">
            <span class="inv-qty mono">${qty}<span class="inv-qty-unit">u</span></span>
            <span class="inv-price mono">${fmtMoney(price)}</span>
          </div>
          ${cueHtml}
        </div>
        <div class="inv-bottom">
          <span class="inv-sub">${subText}</span>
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
    <section class="card inv-card">
      <div class="inv-header">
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
  const model = buildSparklineModel({ tcg, mp, width: 324, height: 52, padX: 4, padY: 6 });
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
        ? `<circle class="spark-dot spark-tcg-dot" cx="${model.tcg.dot.cx}" cy="${model.tcg.dot.cy}" r="2.6" />`
        : '';

  const mpShape =
    model.mp.polyline
      ? `<polyline class="spark-line spark-mp" points="${model.mp.polyline}" />`
      : model.mp.dot
        ? `<circle class="spark-dot spark-mp-dot" cx="${model.mp.dot.cx}" cy="${model.mp.dot.cy}" r="2.6" />`
        : '';

  return `
    <div class="history-chart-wrap">
      <div class="history-axis-labels mono">
        <span>${escapeHtml(maxLabel)}</span>
        ${sameBounds ? '' : `<span>${escapeHtml(minLabel)}</span>`}
      </div>
      <svg class="history-sparkline" viewBox="0 0 ${model.width} ${model.height}" preserveAspectRatio="none" role="img" aria-label="Price history sparkline">
        <line class="spark-grid" x1="0" y1="6" x2="${model.width}" y2="6" />
        <line class="spark-grid" x1="0" y1="${model.height - 6}" x2="${model.width}" y2="${model.height - 6}" />
        ${tcgShape}
        ${mpShape}
      </svg>
    </div>
  `;
}

function renderHistoryStatsCol(stats, extraClass = '') {
  const cls = `history-stat-col${extraClass ? ` ${extraClass}` : ''}`;
  if (!stats) {
    return `
      <div class="${cls}">
        <div class="history-stat-row"><span>Change</span><span class="mono trend-flat">—</span></div>
        <div class="history-stat-row"><span>Range</span><span class="mono trend-flat">—</span></div>
        <div class="history-stat-row"><span>Sold</span><span class="mono trend-flat">—</span></div>
      </div>
    `;
  }
  const trend = formatTrendPct(stats.changePct);
  const rangeText = formatCompactRange(stats.minPrice, stats.maxPrice);
  const soldText = `${stats.totalUnitsSold}${stats.isTruncated ? '+' : ''}`;
  return `
    <div class="${cls}">
      <div class="history-stat-row"><span>Change</span><strong class="mono ${trend.cls}">${trend.text}</strong></div>
      <div class="history-stat-row"><span>Range</span><strong class="mono">${escapeHtml(rangeText)}</strong></div>
      <div class="history-stat-row"><span>Sold</span><strong class="mono">${escapeHtml(soldText)}</strong></div>
    </div>
  `;
}

function renderHistoryBodyInner() {
  const winKey = state.selectedHistoryWindow;
  const data = state.historyByWindow[winKey] || null;
  const isLoading = Boolean(state.historyLoading[winKey]);

  const pillsHtml = HISTORY_WINDOW_KEYS.map((key) => {
    const active = key === winKey;
    return `<button type="button" class="history-pill${active ? ' active' : ''}" data-window="${key}" aria-pressed="${active}">${key}</button>`;
  }).join('');

  let bodyHtml;
  if (isLoading && !data) {
    bodyHtml = `
      <div class="history-loading">
        <div class="skeleton history-skeleton"></div>
      </div>
    `;
  } else {
    const tcg = data?.tcgplayer ?? null;
    const mp = data?.manapool ?? null;
    bodyHtml = `
      ${renderHistorySparklineSvg(tcg, mp)}
      <div class="history-stats-split">
        ${renderHistoryStatsCol(tcg, 'col-divider')}
        ${renderHistoryStatsCol(mp, '')}
      </div>
    `;
  }

  return `
    <div class="history-controls">
      <div class="history-pills" role="group" aria-label="Price history timeframe">
        ${pillsHtml}
      </div>
      <div class="history-legend">
        <span class="legend-item"><span class="legend-swatch swatch-tcg"></span>TCG</span>
        <span class="legend-item"><span class="legend-swatch swatch-mp"></span>MP</span>
      </div>
    </div>
    ${bodyHtml}
    <div class="depth-note">Both incl. ship (TCG w/ ship · MP US sealed shipping)</div>
  `;
}

function renderHistoryCard() {
  const pillText = state.historyExpanded ? state.selectedHistoryWindow : '1M–1Y';
  return `
    <details id="history-card" class="card depth-card history-card"${state.historyExpanded ? ' open' : ''}>
      <summary class="depth-summary">
        <span class="section-title">Price History</span>
        <span id="history-summary-pill" class="pill pill-muted mono">${pillText}</span>
      </summary>
      <div id="history-card-body">
        ${renderHistoryBodyInner()}
      </div>
    </details>
  `;
}

function wireHistoryEvents() {
  const detailsEl = document.getElementById('history-card');
  if (detailsEl && !detailsEl.dataset.bound) {
    detailsEl.dataset.bound = '1';
    detailsEl.addEventListener('toggle', () => {
      state.historyExpanded = detailsEl.open;
      const pill = document.getElementById('history-summary-pill');
      if (pill) {
        pill.textContent = state.historyExpanded ? state.selectedHistoryWindow : '1M–1Y';
      }
      if (detailsEl.open && !state.historyByWindow[state.selectedHistoryWindow]) {
        loadHistory(state.selectedHistoryWindow, false);
      }
    });
  }

  const bodyEl = document.getElementById('history-card-body');
  if (bodyEl && !bodyEl.dataset.bound) {
    bodyEl.dataset.bound = '1';
    bodyEl.addEventListener('click', (event) => {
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
  const pill = document.getElementById('history-summary-pill');
  if (pill) {
    pill.textContent = state.historyExpanded ? state.selectedHistoryWindow : '1M–1Y';
  }
  const bodyEl = document.getElementById('history-card-body');
  if (bodyEl) {
    bodyEl.innerHTML = renderHistoryBodyInner();
  }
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
    <section class="card product-bar">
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

    ${notices.map((n) => `<div class="notice-box">${n}</div>`).join('')}

    ${renderPricesCard(tcg, mp, c.manapoolDepth, c.tcgplayerDepth)}
    ${renderMyInventoryCard(c)}
    ${renderRecentSalesCard(c.tcgplayerDepth?.latestSales, c.manapoolSales)}
    ${renderDualDepthCard(c.tcgplayerDepth?.listings, c.manapoolDepth)}
    ${renderHistoryCard()}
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

  contentEl.innerHTML = renderComparison(c);
  wireHistoryEvents();
}

// Event wiring
refreshBtn.addEventListener('click', async () => {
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
