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

function renderMpDepthCard(mpDepth) {
  const rows = mpDepth?.topListings;
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const maxQty = Math.max(1, ...rows.map((r) => r.quantity || 0));

  return `
    <details class="card depth-card" open>
      <summary class="depth-summary">
        <span class="section-title">Market Depth</span>
        <span class="pill pill-muted mono">Top ${rows.length} of ${mpDepth.totalListings}</span>
      </summary>
      <div class="depth-list">
        ${rows
          .map((row) => {
            const pct = Math.max(8, Math.round(((row.quantity || 0) / maxQty) * 100));
            const countryBadge =
              row.country && row.country !== 'US'
                ? `<span class="badge-country">${escapeHtml(row.country)}</span>`
                : '';
            return `
              <div class="depth-row">
                <div class="depth-bar" style="width: ${pct}%"></div>
                <div class="depth-main">
                  <div class="depth-left">
                    <span class="depth-price mono">${fmtMoney(row.price)}</span>
                    ${countryBadge}
                  </div>
                  <div class="depth-right mono">
                    <span class="depth-qty">×${row.quantity}</span>
                    <span class="depth-cum">${row.cumulativeQty} cum</span>
                  </div>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
      <div class="depth-note">Item prices · $0 buyer fee · shipping varies by seller</div>
    </details>
  `;
}

function renderTcgDepthCard(listings) {
  const rows = listings?.topListings;
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const maxQty = Math.max(1, ...rows.map((r) => r.quantity || 0));

  return `
    <details class="card depth-card" open>
      <summary class="depth-summary">
        <span class="section-title">Market Depth</span>
        <span class="pill pill-muted mono">Top ${rows.length} of ${listings.totalListings}</span>
      </summary>
      <div class="depth-list">
        ${rows
          .map((row) => {
            const pct = Math.max(8, Math.round(((row.quantity || 0) / maxQty) * 100));
            const shipSub =
              row.shippingPrice > 0
                ? `${fmtMoney(row.price)} + ${fmtMoney(row.shippingPrice)}`
                : 'Free ship';
            const trustTag =
              row.goldSeller || row.verifiedSeller
                ? `<span class="badge-trust" title="${row.goldSeller ? 'Gold Seller' : 'Verified Seller'}">★</span>`
                : '';
            const directTag = row.directSeller
              ? `<span class="badge-direct">Direct</span>`
              : '';
            return `
              <div class="depth-row">
                <div class="depth-bar" style="width: ${pct}%"></div>
                <div class="depth-main">
                  <div class="depth-left-stack">
                    <div class="depth-left">
                      <span class="depth-price mono">${fmtMoney(row.landedPrice)}</span>
                      ${trustTag}
                      ${directTag}
                    </div>
                    <span class="depth-sub mono">${shipSub}</span>
                  </div>
                  <div class="depth-right mono">
                    <span class="depth-qty">×${row.quantity}</span>
                    <span class="depth-cum">${row.cumulativeQty} cum</span>
                  </div>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </details>
  `;
}

function renderTcgSalesCard(latestSales) {
  const rows = latestSales?.recentSales;
  if (!Array.isArray(rows) || rows.length === 0) return '';

  return `
    <details class="card depth-card" open>
      <summary class="depth-summary">
        <span class="section-title">Recent Sales</span>
        <span class="pill pill-muted mono">Avg ${fmtMoney(latestSales.avgLandedPrice)} · ${latestSales.totalUnitsSold} sold</span>
      </summary>
      <div class="depth-list">
        ${rows
          .map((row) => {
            const shipSub =
              row.shippingPrice > 0 ? `+${fmtMoney(row.shippingPrice)} ship` : 'Free ship';
            return `
              <div class="sales-row">
                <div class="depth-left-stack">
                  <span class="depth-price mono">${fmtMoney(row.landedPrice)}</span>
                  <span class="depth-sub mono">${shipSub}</span>
                </div>
                <div class="depth-right mono">
                  <span class="depth-qty">×${row.quantity}</span>
                  <span class="depth-cum">${formatShortDateAgo(row.orderDate)}</span>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </details>
  `;
}

function renderOtherPortalCard(isFromTcg, tcg, mp, mpDepth, tcgDepth) {
  if (isFromTcg) {
    if (!mp) return '';
    const listingsLabel = mpDepth
      ? `${mpDepth.totalListings} · ${mpDepth.sellerCount} ${mpDepth.sellerCount === 1 ? 'seller' : 'sellers'}`
      : null;

    return `
      <section class="card">
        <div class="section-header">
          <span class="section-title">Mana Pool Prices</span>
        </div>
        <div class="market-price mono">${fmtMoney(mp.lowPrice)}</div>
        <div class="market-sub">Lowest item ($0 buyer fee)</div>
        <div class="kv-list">
          <div class="kv-row"><span>Market</span><span class="mono">${fmtMoney(mp.marketPrice)}</span></div>
          <div class="kv-row"><span>Available Qty</span><span class="mono">${mp.availableQuantity ?? '—'}</span></div>
          ${listingsLabel ? `<div class="kv-row"><span>Listings / Sellers</span><span class="mono">${listingsLabel}</span></div>` : ''}
          ${mpDepth?.fifthUnitPrice != null ? `<div class="kv-row"><span>5th Unit Price</span><span class="mono">${fmtMoney(mpDepth.fifthUnitPrice)}</span></div>` : ''}
        </div>
      </section>
      ${renderMpDepthCard(mpDepth)}
    `;
  }

  if (!tcg) return '';
  const listingsText =
    tcg.listings != null && tcg.sellers != null
      ? `${tcg.listings} · ${tcg.sellers} ${tcg.sellers === 1 ? 'seller' : 'sellers'}`
      : (tcg.listings ?? '—');
  const verifiedFloor = tcgDepth?.listings?.verifiedFloor;
  const fifthUnitPrice = tcgDepth?.listings?.fifthUnitPrice;

  return `
    <section class="card">
      <div class="section-header">
        <span class="section-title">TCGplayer Prices</span>
      </div>
      <div class="market-price mono">${fmtMoney(tcg.lowestPriceWithShipping ?? tcg.lowestPrice)}</div>
      <div class="market-sub">Lowest w/ shipping</div>
      <div class="kv-list">
        <div class="kv-row"><span>Lowest Item</span><span class="mono">${fmtMoney(tcg.lowestPrice)}</span></div>
        <div class="kv-row"><span>Market</span><span class="mono">${fmtMoney(tcg.marketPrice)}</span></div>
        <div class="kv-row"><span>Median</span><span class="mono">${fmtMoney(tcg.medianPrice)}</span></div>
        <div class="kv-row"><span>Listings / Sellers</span><span class="mono">${listingsText}</span></div>
        ${verifiedFloor != null ? `<div class="kv-row"><span>Gold/Verified Floor</span><span class="mono">${fmtMoney(verifiedFloor)}</span></div>` : ''}
        ${fifthUnitPrice != null ? `<div class="kv-row"><span>5th Unit Landed</span><span class="mono">${fmtMoney(fifthUnitPrice)}</span></div>` : ''}
      </div>
    </section>
    ${renderTcgDepthCard(tcgDepth?.listings)}
    ${renderTcgSalesCard(tcgDepth?.latestSales)}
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

    ${renderOtherPortalCard(isFromTcg, tcg, mp, c.manapoolDepth, c.tcgplayerDepth)}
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
