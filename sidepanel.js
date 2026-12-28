import {
  DEFAULT_SETTINGS,
  calcTcgplayerNet,
  calcManaPoolNet,
  calcArbitrage,
} from './lib/fees.js';

const SETTINGS_KEY = 'userSettings';
const TEST_TCG_URL =
  'https://www.tcgplayer.com/product/238746/magic-adventures-in-the-forgotten-realms-adventures-in-the-forgotten-realms-collector-booster-pack?Language=English';
const TEST_MP_URL = 'https://manapool.com/sealed/afr/collector-booster-pack';

const state = {
  settings: { ...DEFAULT_SETTINGS },
  currentUrl: '',
  comparison: null,
  payoutBasis: 'market', // 'market' | 'lowest'
  customPrice: '',
  loading: false,
  error: null,
  requestSeq: 0,
};

const contentEl = document.getElementById('content');
const sitePillEl = document.getElementById('site-pill');
const refreshBtn = document.getElementById('refresh-btn');
const settingsBtn = document.getElementById('settings-btn');
const settingsPanel = document.getElementById('settings-panel');
const resetSettingsBtn = document.getElementById('reset-settings-btn');
const footerEl = document.getElementById('footer');
const freshnessEl = document.getElementById('freshness-text');

const tierSelect = document.getElementById('setting-tcg-tier');
const outboundShipInput = document.getElementById('setting-outbound-ship');
const mpBuyShipInput = document.getElementById('setting-mp-buy-ship');
const buyTaxInput = document.getElementById('setting-buy-tax');
const arbMinInput = document.getElementById('setting-arb-min');

function fmtMoney(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function fmtSignedMoney(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function fmtPct(ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return '—';
  const pct = ratio * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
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

async function loadSettings() {
  try {
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    if (stored?.[SETTINGS_KEY]) {
      state.settings = { ...DEFAULT_SETTINGS, ...stored[SETTINGS_KEY] };
    }
  } catch {
    state.settings = { ...DEFAULT_SETTINGS };
  }
  syncSettingsInputs();
}

function syncSettingsInputs() {
  tierSelect.value = String(state.settings.tcgCommissionRate);
  outboundShipInput.value = Number(state.settings.outboundShipping).toFixed(2);
  mpBuyShipInput.value = Number(state.settings.mpBuyShipping).toFixed(2);
  buyTaxInput.value = (Number(state.settings.buyTaxRate) * 100).toFixed(2);
  arbMinInput.value = Number(state.settings.arbMinProfit).toFixed(2);
}

async function saveSettingsFromInputs() {
  const tier = parseFloat(tierSelect.value);
  const outboundShipping = Math.max(0, parseFloat(outboundShipInput.value) || 0);
  const mpBuyShipping = Math.max(0, parseFloat(mpBuyShipInput.value) || 0);
  const buyTaxRate = Math.max(0, (parseFloat(buyTaxInput.value) || 0) / 100);
  const arbMinProfit = Math.max(0, parseFloat(arbMinInput.value) || 0);

  state.settings = {
    ...state.settings,
    tcgCommissionRate: Number.isFinite(tier) ? tier : DEFAULT_SETTINGS.tcgCommissionRate,
    outboundShipping,
    mpBuyShipping,
    buyTaxRate,
    arbMinProfit,
  };

  try {
    await chrome.storage.local.set({ [SETTINGS_KEY]: state.settings });
  } catch {
    // Ignore persistence failure
  }

  render();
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
    state.customPrice = '';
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
      <p>Navigate to any TCGplayer or Mana Pool MTG sealed product page to compare prices, seller payouts, and arbitrage spreads.</p>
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

  const customNum = parseFloat(state.customPrice);
  const useCustom = Number.isFinite(customNum) && customNum > 0;

  const tcgPriceForPayout = useCustom
    ? customNum
    : state.payoutBasis === 'lowest'
      ? tcg?.lowestPrice
      : tcg?.marketPrice ?? tcg?.lowestPrice;

  const mpPriceForPayout = useCustom
    ? customNum
    : state.payoutBasis === 'lowest'
      ? mp?.lowPrice
      : mp?.marketPrice ?? mp?.lowPrice;

  const tcgNet = tcgPriceForPayout != null ? calcTcgplayerNet(tcgPriceForPayout, state.settings) : null;
  const mpNet = mpPriceForPayout != null ? calcManaPoolNet(mpPriceForPayout, state.settings) : null;

  let payoutVerdictHtml = '';
  let winnerSite = null;
  if (tcgNet && mpNet) {
    const diff = mpNet.netAfterShipping - tcgNet.netAfterShipping;
    if (Math.abs(diff) < 0.01) {
      payoutVerdictHtml = `<div class="verdict">Essentially tied on net payout</div>`;
    } else if (diff > 0) {
      winnerSite = 'manapool';
      payoutVerdictHtml = `<div class="verdict verdict-success">List on Mana Pool: <span class="mono">${fmtSignedMoney(diff)}</span> more net</div>`;
    } else {
      winnerSite = 'tcgplayer';
      payoutVerdictHtml = `<div class="verdict verdict-success">List on TCGplayer: <span class="mono">${fmtSignedMoney(-diff)}</span> more net</div>`;
    }
  }

  // Arbitrage: buy lowest landed on one site, sell at market (fallback lowest) on the other
  const arb = calcArbitrage({
    tcgBuyLanded: tcg?.lowestPriceWithShipping ?? tcg?.lowestPrice ?? null,
    mpBuyItem: mp?.lowPrice ?? null,
    tcgSellPrice: tcg?.marketPrice ?? tcg?.lowestPrice ?? null,
    mpSellPrice: mp?.marketPrice ?? mp?.lowPrice ?? null,
    settings: state.settings,
  });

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

    <section class="card">
      <div class="section-header">
        <span class="section-title">Marketplace Snapshot</span>
      </div>
      <div class="market-grid">
        <div class="market-box">
          <div class="market-name">TCGplayer</div>
          <div class="market-price mono">${fmtMoney(tcg?.lowestPriceWithShipping ?? tcg?.lowestPrice)}</div>
          <div class="market-sub">Lowest w/ ship</div>
          <div class="kv-list">
            <div class="kv-row"><span>Item</span><span class="mono">${fmtMoney(tcg?.lowestPrice)}</span></div>
            <div class="kv-row"><span>Market</span><span class="mono">${fmtMoney(tcg?.marketPrice)}</span></div>
            <div class="kv-row"><span>Median</span><span class="mono">${fmtMoney(tcg?.medianPrice)}</span></div>
            <div class="kv-row"><span>Listings</span><span class="mono">${tcg?.listings ?? '—'}</span></div>
          </div>
        </div>
        <div class="market-box">
          <div class="market-name">Mana Pool</div>
          <div class="market-price mono">${fmtMoney(mp?.lowPrice)}</div>
          <div class="market-sub">Lowest item ($0 buyer fee)</div>
          <div class="kv-list">
            <div class="kv-row"><span>Market</span><span class="mono">${fmtMoney(mp?.marketPrice)}</span></div>
            <div class="kv-row"><span>Avail qty</span><span class="mono">${mp?.availableQuantity ?? '—'}</span></div>
            <div class="kv-row"><span>Buy ship</span><span class="mono">${fmtMoney(state.settings.mpBuyShipping)}</span></div>
            <div class="kv-row"><span>TCG ID</span><span class="mono">${tcg?.productId ?? mp?.tcgplayerId ?? '—'}</span></div>
          </div>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="section-header">
        <span class="section-title">Seller Net Payout</span>
      </div>
      <div class="segmented" role="group" aria-label="Payout price basis">
        <button type="button" data-basis="market" class="seg-btn ${state.payoutBasis === 'market' && !useCustom ? 'active' : ''}">At Market</button>
        <button type="button" data-basis="lowest" class="seg-btn ${state.payoutBasis === 'lowest' && !useCustom ? 'active' : ''}">At Lowest</button>
      </div>
      <div class="custom-price-row">
        <label for="custom-price-input">Or test custom price ($)</label>
        <input id="custom-price-input" class="mono" type="number" min="0" step="0.50" placeholder="e.g. 42.00" value="${escapeHtml(state.customPrice)}" />
      </div>
      ${payoutVerdictHtml}
      <div class="payout-table">
        ${renderPayoutRow('Mana Pool', mpNet, winnerSite === 'manapool')}
        ${renderPayoutRow('TCGplayer', tcgNet, winnerSite === 'tcgplayer')}
      </div>
    </section>

    <section class="card">
      <div class="section-header">
        <span class="section-title">Arbitrage Check</span>
        <span class="pill ${arb.isOpportunity ? 'pill-success' : 'pill-muted'}">
          ${arb.isOpportunity ? 'Opportunity' : 'No Arb'}
        </span>
      </div>
      ${renderArbRow(arb.buyMpSellTcg, 'Buy MP → Sell TCG (at Market)')}
      ${renderArbRow(arb.buyTcgSellMp, 'Buy TCG → Sell MP (at Market)')}
      <p class="hint">Includes ${fmtMoney(state.settings.outboundShipping)} outbound ship &amp; ${(state.settings.buyTaxRate * 100).toFixed(2)}% buy tax. Min alert: ${fmtMoney(state.settings.arbMinProfit)}.</p>
    </section>
  `;
}

function renderPayoutRow(label, net, isWinner) {
  if (!net) {
    return `
      <div class="payout-row">
        <div class="payout-top">
          <strong>${label}</strong>
          <span class="payout-net mono">—</span>
        </div>
        <div class="payout-detail">No price available</div>
      </div>
    `;
  }
  return `
    <div class="payout-row ${isWinner ? 'winner' : ''}">
      <div class="payout-top">
        <strong>${label}</strong>
        <span class="payout-net mono">${fmtMoney(net.netAfterShipping)}</span>
      </div>
      <div class="payout-detail mono">
        Gross ${fmtMoney(net.salePrice)} − Fees ${fmtMoney(net.totalFees)} − Ship ${fmtMoney(state.settings.outboundShipping)}
      </div>
    </div>
  `;
}

function renderArbRow(row, label) {
  if (!row) {
    return `
      <div class="arb-row">
        <div>
          <div class="arb-label">${label}</div>
          <div class="arb-sub">Missing price on one marketplace</div>
        </div>
        <div class="arb-profit mono profit-neg">—</div>
      </div>
    `;
  }
  return `
    <div class="arb-row ${row.isOpportunity ? 'arb-hit' : ''}">
      <div>
        <div class="arb-label">${label}</div>
        <div class="arb-sub mono">Buy ${fmtMoney(row.buyCost)} → Net ${fmtMoney(row.netProceeds)}</div>
      </div>
      <div class="arb-profit mono ${row.profit > 0 ? 'profit-pos' : 'profit-neg'}">
        <div>${fmtSignedMoney(row.profit)}</div>
        <div class="arb-sub">${fmtPct(row.roi)}</div>
      </div>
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

  contentEl.innerHTML = renderComparison(c);

  contentEl.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.payoutBasis = btn.dataset.basis;
      state.customPrice = '';
      render();
    });
  });

  const customInput = document.getElementById('custom-price-input');
  if (customInput) {
    customInput.addEventListener('input', (e) => {
      state.customPrice = e.target.value;
      const cursorPos = e.target.selectionStart;
      render();
      const nextInput = document.getElementById('custom-price-input');
      if (nextInput) {
        nextInput.focus();
        if (typeof cursorPos === 'number') {
          try {
            nextInput.setSelectionRange(cursorPos, cursorPos);
          } catch {
            // number input may not support setSelectionRange
          }
        }
      }
    });
  }
}

// Event wiring
refreshBtn.addEventListener('click', async () => {
  const url = (await getActiveTabUrl()) || state.currentUrl;
  loadForUrl(url, true);
});

settingsBtn.addEventListener('click', () => {
  const hidden = settingsPanel.classList.toggle('hidden');
  settingsBtn.setAttribute('aria-expanded', String(!hidden));
});

resetSettingsBtn.addEventListener('click', async () => {
  state.settings = { ...DEFAULT_SETTINGS };
  syncSettingsInputs();
  try {
    await chrome.storage.local.set({ [SETTINGS_KEY]: state.settings });
  } catch {
    // Ignore
  }
  render();
});

[tierSelect, outboundShipInput, mpBuyShipInput, buyTaxInput, arbMinInput].forEach((el) => {
  el.addEventListener('change', saveSettingsFromInputs);
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'ACTIVE_TAB_CHANGED' && message.url && message.url !== state.currentUrl) {
    loadForUrl(message.url, false);
  }
});

// Boot
(async function init() {
  await loadSettings();
  const url = await getActiveTabUrl();
  await loadForUrl(url, false);
})();
