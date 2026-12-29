const TEST_TCG_URL =
  'https://www.tcgplayer.com/product/238746/magic-adventures-in-the-forgotten-realms-adventures-in-the-forgotten-realms-collector-booster-pack?Language=English';
const TEST_MP_URL = 'https://manapool.com/sealed/afr/collector-booster-pack';

const state = {
  currentUrl: '',
  comparison: null,
  loading: false,
  error: null,
  requestSeq: 0,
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
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d ago`;
  const diffWk = Math.floor(diffDay / 7);
  if (diffWk < 8) return `${diffWk}w ago`;
  const diffMo = Math.floor(diffDay / 30);
  return `${diffMo}mo ago`;
}

async function getActiveTabUrl() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs?.[0]?.url || '';
}

async function loadForUrl(url, forceRefresh = false) {
  const seq = ++state.requestSeq;
  state.currentUrl = url || '';
  state.loading = true;
  state.error = null;
  if (forceRefresh) refreshBtn.classList.add('spinning');
  render();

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
  if (typeof minPrice !== 'number' || !Number.isFinite(minPrice)) return '—';
  if (maxPrice == null || !Number.isFinite(maxPrice)) {
    return `$${minPrice.toFixed(2)}+`;
  }
  return `$${minPrice.toFixed(2)}–${maxPrice.toFixed(2)}`;
}

function renderRecentSalesColumn(title, hasSales, metaText, rowsHtml) {
  return `
    <div class="sales-col">
      <div class="sales-col-header">
        <span class="price-col-label">${escapeHtml(title)}</span>
        <span class="sales-col-meta mono">${escapeHtml(metaText)}</span>
      </div>
      ${
        hasSales
          ? `<div class="sales-col-list">${rowsHtml}</div>`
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
      const shipSub =
        row.shippingPrice > 0 ? `+${fmtMoney(row.shippingPrice)} ship` : 'Free ship';
      return `
        <div class="sales-col-row">
          <div class="depth-left-stack">
            <span class="depth-price mono">${fmtMoney(row.landedPrice)}</span>
            <span class="depth-sub mono">${shipSub}</span>
          </div>
          <div class="depth-right-stack mono">
            <span class="depth-qty">×${row.quantity}</span>
            <span class="depth-sub">${formatShortDateAgo(row.orderDate)}</span>
          </div>
        </div>
      `;
    })
    .join('');

  const mpRowsHtml = mpRows
    .map((row) => {
      const lang = row.languageId && row.languageId !== 'EN' ? ` · ${escapeHtml(row.languageId)}` : '';
      return `
        <div class="sales-col-row">
          <div class="depth-left-stack">
            <span class="depth-price mono">${fmtMoney(row.price)}</span>
            <span class="depth-sub mono">Item${lang}</span>
          </div>
          <div class="depth-right-stack mono">
            <span class="depth-qty">×${row.quantity}</span>
            <span class="depth-sub">${formatShortDateAgo(row.orderDate)}</span>
          </div>
        </div>
      `;
    })
    .join('');

  const summaryTcg = hasTcg ? fmtMoney(tcgSales.avgLandedPrice) : '—';
  const summaryMp = hasMp ? fmtMoney(mpSales.avgPrice) : '—';
  const tcgMeta = hasTcg
    ? `Avg ${fmtMoney(tcgSales.avgLandedPrice)} · ${tcgSales.totalUnitsSold} sold`
    : 'No recent sales';
  const mpMeta = hasMp
    ? `Avg ${fmtMoney(mpSales.avgPrice)} · ${mpSales.totalUnitsSold} sold`
    : 'No recent sales';

  return `
    <details class="card depth-card" open>
      <summary class="depth-summary">
        <span class="section-title">Recent Sales</span>
        <span class="pill pill-muted mono">TCG ${summaryTcg} · MP ${summaryMp}</span>
      </summary>
      <div class="sales-compare-grid">
        ${renderRecentSalesColumn('TCGplayer', hasTcg, tcgMeta, tcgRowsHtml)}
        ${renderRecentSalesColumn('Mana Pool', hasMp, mpMeta, mpRowsHtml)}
      </div>
      <div class="depth-note">TCG: landed (item+ship) · MP: item ($0 buyer fee)</div>
    </details>
  `;
}

function renderDepthCell(band, maxQty) {
  if (!band) {
    return `<div class="depth-cell depth-cell-empty"><span class="depth-sub mono">—</span></div>`;
  }
  const isEmpty = !band.quantity || band.quantity <= 0;
  const pct = isEmpty ? 0 : Math.max(8, Math.round((band.quantity / maxQty) * 100));
  const rangeText = fmtCompactRange(band.minPrice, band.maxPrice);

  return `
    <div class="depth-cell${isEmpty ? ' depth-cell-empty' : ''}">
      ${isEmpty ? '' : `<div class="depth-bar" style="width: ${pct}%"></div>`}
      <div class="depth-cell-content">
        <div class="depth-cell-top mono">
          <span class="depth-qty">${isEmpty ? '0' : `×${band.quantity}`}</span>
          <span class="depth-cum-sm">${band.cumulativeQty}c</span>
        </div>
        <div class="depth-sub mono">${rangeText}</div>
      </div>
    </div>
  `;
}

function renderDualDepthCard(tcgListings, mpDepth) {
  const tcgBands = Array.isArray(tcgListings?.bands) ? tcgListings.bands : [];
  const mpBands = Array.isArray(mpDepth?.bands) ? mpDepth.bands : [];
  if (tcgBands.length === 0 && mpBands.length === 0) return '';

  const maxTcgQty = Math.max(1, ...tcgBands.map((b) => b.quantity || 0));
  const maxMpQty = Math.max(1, ...mpBands.map((b) => b.quantity || 0));
  const tcgQtyText = tcgListings
    ? tcgListings.isPartial
      ? `${tcgListings.totalQuantity}+`
      : `${tcgListings.totalQuantity}`
    : '—';
  const mpQtyText = mpDepth?.totalQuantity != null ? `${mpDepth.totalQuantity}` : '—';
  const bandLabels = ['At Low', '+1–5%', '+5–10%', '+10–20%', '+20%+'];

  return `
    <details class="card depth-card" open>
      <summary class="depth-summary">
        <span class="section-title">Market Depth</span>
        <span class="pill pill-muted mono">TCG ${tcgQtyText} · MP ${mpQtyText}</span>
      </summary>
      <div class="depth-compare-table">
        <div class="depth-compare-header">
          <span>Band</span>
          <span>TCGplayer</span>
          <span>Mana Pool</span>
        </div>
        ${bandLabels
          .map((fallbackLabel, idx) => {
            const tcgBand = tcgBands[idx] || null;
            const mpBand = mpBands[idx] || null;
            const label = tcgBand?.label || mpBand?.label || fallbackLabel;
            return `
              <div class="depth-compare-row">
                <div class="depth-band-col">${escapeHtml(label)}</div>
                ${renderDepthCell(tcgBand, maxTcgQty)}
                ${renderDepthCell(mpBand, maxMpQty)}
              </div>
            `;
          })
          .join('')}
      </div>
      <div class="depth-note">TCG: landed (item+ship) · MP: item ($0 buyer fee) · c = cumulative</div>
    </details>
  `;
}

function renderPricesCard(tcg, mp, mpDepth, tcgDepth) {
  const tcgListings = tcgDepth?.listings;
  const hasLoadedTcgListings = Boolean(tcgDepth?.listingsLoaded);
  const tcgLowestTotal = hasLoadedTcgListings
    ? (tcgListings?.lowestTotalPrice ?? null)
    : (tcg?.lowestPriceWithShipping ?? tcg?.lowestPrice ?? null);
  const tcgLowestBase = hasLoadedTcgListings
    ? (tcgListings?.lowestBasePrice ?? null)
    : (tcg?.lowestPrice ?? null);
  const tcgQtyText = tcgListings
    ? tcgListings.isPartial
      ? `${tcgListings.totalQuantity}+`
      : tcgListings.totalQuantity
    : hasLoadedTcgListings
      ? '0'
      : '—';
  const mpQtyText = mp?.availableQuantity ?? mpDepth?.totalQuantity ?? '—';

  const tcgListingsText =
    tcg?.listings != null && tcg?.sellers != null
      ? `${tcg.listings} / ${tcg.sellers}`
      : (tcg?.listings ?? '—');
  const mpListingsText = mpDepth
    ? `${mpDepth.totalListings} / ${mpDepth.sellerCount}`
    : '—';

  return `
    <section class="card">
      <div class="section-header">
        <span class="section-title">Prices</span>
      </div>
      <div class="price-compare-grid">
        <div class="price-headline-box">
          <div class="price-col-label">TCGplayer</div>
          <div class="market-price mono">${fmtMoney(tcgLowestTotal)}</div>
          <div class="market-sub">Lowest w/ ship</div>
        </div>
        <div class="price-headline-box">
          <div class="price-col-label">Mana Pool</div>
          <div class="market-price mono">${fmtMoney(mp?.lowPrice)}</div>
          <div class="market-sub">Lowest item · +ship</div>
        </div>
      </div>
      <div class="compare-table">
        <div class="compare-row compare-header">
          <span>Metric</span>
          <span>TCGplayer</span>
          <span>Mana Pool</span>
        </div>
        <div class="compare-row">
          <span>Lowest Item</span>
          <span class="mono">${fmtMoney(tcgLowestBase)}</span>
          <span class="mono">${fmtMoney(mp?.lowPrice)}</span>
        </div>
        <div class="compare-row">
          <span>Market</span>
          <span class="mono">${fmtMoney(tcg?.marketPrice)}</span>
          <span class="mono">${fmtMoney(mp?.marketPrice)}</span>
        </div>
        <div class="compare-row">
          <span>Listed Median</span>
          <span class="mono">${fmtMoney(tcg?.medianPrice)}</span>
          <span class="mono">${fmtMoney(mpDepth?.medianPrice)}</span>
        </div>
        <div class="compare-row">
          <span>Available Qty</span>
          <span class="mono">${tcgQtyText}</span>
          <span class="mono">${mpQtyText}</span>
        </div>
        <div class="compare-row">
          <span>Listings / Sellers</span>
          <span class="mono">${tcgListingsText}</span>
          <span class="mono">${mpListingsText}</span>
        </div>
        <div class="compare-row">
          <span>5th Unit Price</span>
          <span class="mono">${fmtMoney(tcgListings?.fifthUnitPrice)}</span>
          <span class="mono">${fmtMoney(mpDepth?.fifthUnitPrice)}</span>
        </div>
      </div>
    </section>
  `;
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
  }

  return `
    <section class="card">
      <div class="product-meta">
        ${c.setCode ? `<span class="pill pill-muted mono">${escapeHtml(c.setCode)}</span>` : ''}
        <span class="pill pill-muted">Sealed · EN</span>
      </div>
      <h1 class="product-title">${escapeHtml(c.productName || c.slug || 'Sealed Product')}</h1>
      ${
        counterpartUrl
          ? `<a class="btn-primary" href="${escapeHtml(counterpartUrl)}" target="_blank" rel="noopener noreferrer">${counterpartLabel}</a>`
          : ''
      }
    </section>

    ${notices.map((n) => `<div class="notice-box">${n}</div>`).join('')}

    ${renderPricesCard(tcg, mp, c.manapoolDepth, c.tcgplayerDepth)}
    ${renderRecentSalesCard(c.tcgplayerDepth?.latestSales, c.manapoolSales)}
    ${renderDualDepthCard(c.tcgplayerDepth?.listings, c.manapoolDepth)}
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
}

// Event wiring
refreshBtn.addEventListener('click', async () => {
  const url = (await getActiveTabUrl()) || state.currentUrl;
  loadForUrl(url, true);
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'ACTIVE_TAB_CHANGED' && message.url && message.url !== state.currentUrl) {
    loadForUrl(message.url, false);
  }
});

// Boot
(async function init() {
  const url = await getActiveTabUrl();
  await loadForUrl(url, false);
})();
