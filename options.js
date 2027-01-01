import {
  DEFAULT_SHOPIFY_STORES,
  DEFAULT_EBAY_CONFIG,
  DEFAULT_SERPAPI_CONFIG,
  normalizeStoreDomain,
  mergeEbaySettings,
  mergeSerpApiSettings,
} from './lib/sourcing.js';

let stores = [];
let ebay = { ...DEFAULT_EBAY_CONFIG, pastSellers: DEFAULT_EBAY_CONFIG.pastSellers.slice() };
let serpapi = {
  ...DEFAULT_SERPAPI_CONFIG,
  trustedMerchants: DEFAULT_SERPAPI_CONFIG.trustedMerchants.slice(),
};

const listEl = document.getElementById('store-list');
const statusEl = document.getElementById('status');

const ebayEnabledEl = document.getElementById('ebay-enabled');
const ebayClientIdEl = document.getElementById('ebay-client-id');
const ebayClientSecretEl = document.getElementById('ebay-client-secret');
const ebayPastSellersEl = document.getElementById('ebay-past-sellers');
const ebayMinPctEl = document.getElementById('ebay-min-pct');
const ebayMinScoreEl = document.getElementById('ebay-min-score');
const ebayTopRatedEl = document.getElementById('ebay-top-rated');

const serpEnabledEl = document.getElementById('serp-enabled');
const serpApiKeyEl = document.getElementById('serp-api-key');
const serpMerchantsEl = document.getElementById('serp-merchants');

function setStatus(message, kind = 'ok') {
  if (!message) {
    statusEl.className = 'status';
    statusEl.textContent = '';
    return;
  }
  statusEl.className = `status ${kind}`;
  statusEl.textContent = message;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderEbayForm() {
  ebayEnabledEl.checked = ebay.enabled !== false;
  ebayClientIdEl.value = ebay.clientId || '';
  ebayClientSecretEl.value = ebay.clientSecret || '';
  ebayPastSellersEl.value = (ebay.pastSellers || []).join(', ');
  ebayMinPctEl.value = ebay.minFeedbackPct;
  ebayMinScoreEl.value = ebay.minFeedbackScore;
  ebayTopRatedEl.checked = ebay.requireTopRated !== false;
}

function renderSerpApiForm() {
  serpEnabledEl.checked = serpapi.enabled !== false;
  serpApiKeyEl.value = serpapi.apiKey || '';
  serpMerchantsEl.value = (serpapi.trustedMerchants || []).join(', ');
}

function collectEbayDraft() {
  const pastSellers = ebayPastSellersEl.value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return mergeEbaySettings({
    enabled: ebayEnabledEl.checked,
    clientId: ebayClientIdEl.value,
    clientSecret: ebayClientSecretEl.value,
    pastSellers,
    minFeedbackPct: Number(ebayMinPctEl.value),
    minFeedbackScore: Number(ebayMinScoreEl.value),
    requireTopRated: ebayTopRatedEl.checked,
  });
}

function collectSerpApiDraft() {
  const trustedMerchants = serpMerchantsEl.value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return mergeSerpApiSettings({
    enabled: serpEnabledEl.checked,
    apiKey: serpApiKeyEl.value,
    trustedMerchants,
  });
}

function collectStoreDraft() {
  return Array.from(listEl.querySelectorAll('.store-row')).map((row) => {
    const idx = Number(row.dataset.idx);
    const base = stores[idx] || {};
    const enabled = row.querySelector('.enabled-input')?.checked !== false;
    const threshold = Number(row.querySelector('.threshold-input')?.value);
    const flat = Number(row.querySelector('.ship-input')?.value);
    return {
      ...base,
      enabled,
      freeShipThreshold: Number.isFinite(threshold) && threshold >= 0 ? threshold : base.freeShipThreshold,
      flatShipping: Number.isFinite(flat) && flat >= 0 ? flat : base.flatShipping,
    };
  });
}

function renderStores() {
  listEl.innerHTML = stores
    .map(
      (store, idx) => `
      <div class="store-row" data-idx="${idx}">
        <label class="store-toggle">
          <input type="checkbox" class="enabled-input" ${store.enabled !== false ? 'checked' : ''} />
          <span>${escapeHtml(store.name)}</span>
          ${store.currency === 'CAD' ? '<span class="cad-badge">CAD</span>' : ''}
        </label>
        <span class="store-domain" title="${escapeHtml(store.domain)}">${escapeHtml(store.domain)}</span>
        <label class="num-wrap" title="Free shipping threshold ($)">
          <span>≥$</span>
          <input type="number" class="threshold-input" min="0" step="1" value="${escapeHtml(store.freeShipThreshold)}" />
        </label>
        <label class="num-wrap" title="Flat shipping below threshold ($)">
          <span>+$</span>
          <input type="number" class="ship-input" min="0" step="0.01" value="${escapeHtml(store.flatShipping)}" />
        </label>
        ${
          store.isCustom
            ? `<button type="button" class="btn-remove" data-idx="${idx}" title="Remove store" aria-label="Remove ${escapeHtml(store.name)}">×</button>`
            : '<span></span>'
        }
      </div>
    `
    )
    .join('');

  listEl.querySelectorAll('.btn-remove').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      stores = collectStoreDraft();
      stores.splice(idx, 1);
      renderStores();
    });
  });
}

document.getElementById('add-btn').addEventListener('click', () => {
  const nameInput = document.getElementById('add-name');
  const domainInput = document.getElementById('add-domain');
  const thresholdInput = document.getElementById('add-threshold');
  const shipInput = document.getElementById('add-ship');

  const domain = normalizeStoreDomain(domainInput.value);
  if (!domain) {
    setStatus('Enter a valid Shopify domain (e.g. mylgs.com).', 'err');
    return;
  }

  stores = collectStoreDraft();
  if (stores.some((s) => normalizeStoreDomain(s.domain) === domain)) {
    setStatus(`${domain} is already in your list.`, 'err');
    return;
  }

  const freeShipThreshold = Number(thresholdInput.value);
  const flatShipping = Number(shipInput.value);
  stores.push({
    id: domain.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
    name: nameInput.value.trim() || domain,
    domain,
    enabled: true,
    freeShipThreshold: Number.isFinite(freeShipThreshold) && freeShipThreshold >= 0 ? freeShipThreshold : 150,
    flatShipping: Number.isFinite(flatShipping) && flatShipping >= 0 ? flatShipping : 9.99,
    currency: 'USD',
    isCustom: true,
  });

  nameInput.value = '';
  domainInput.value = '';
  setStatus('Store added — click Save settings to persist.', 'ok');
  renderStores();
});

document.getElementById('reset-btn').addEventListener('click', () => {
  stores = DEFAULT_SHOPIFY_STORES.map((s) => ({ ...s }));
  const currentEbay = collectEbayDraft();
  ebay = {
    ...DEFAULT_EBAY_CONFIG,
    pastSellers: DEFAULT_EBAY_CONFIG.pastSellers.slice(),
    clientId: currentEbay.clientId,
    clientSecret: currentEbay.clientSecret,
  };
  const currentSerp = collectSerpApiDraft();
  serpapi = {
    ...DEFAULT_SERPAPI_CONFIG,
    trustedMerchants: DEFAULT_SERPAPI_CONFIG.trustedMerchants.slice(),
    apiKey: currentSerp.apiKey,
  };
  renderEbayForm();
  renderSerpApiForm();
  renderStores();
  setStatus('Reset stores and trust rules to defaults (kept API keys) — click Save settings to persist.', 'ok');
});

document.getElementById('save-btn').addEventListener('click', async () => {
  const storeDraft = collectStoreDraft();
  const ebayDraft = collectEbayDraft();
  const serpDraft = collectSerpApiDraft();
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'SAVE_SOURCING_SETTINGS',
      stores: storeDraft,
      ebay: ebayDraft,
      serpapi: serpDraft,
    });
    if (!response?.ok) {
      throw new Error(response?.error || 'Could not save settings');
    }
    stores = response.stores.map((s) => ({ ...s }));
    ebay = mergeEbaySettings(response.ebay);
    serpapi = mergeSerpApiSettings(response.serpapi);
    renderEbayForm();
    renderSerpApiForm();
    renderStores();
    setStatus('Saved! Open or refresh a product page to see updated Buy Elsewhere results.', 'ok');
  } catch (err) {
    setStatus(err?.message || 'Failed to save settings.', 'err');
  }
});

(async function init() {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_SOURCING_SETTINGS' });
    if (response?.ok) {
      if (Array.isArray(response.stores)) {
        stores = response.stores.map((s) => ({ ...s }));
      } else {
        stores = DEFAULT_SHOPIFY_STORES.map((s) => ({ ...s }));
      }
      ebay = mergeEbaySettings(response.ebay);
      serpapi = mergeSerpApiSettings(response.serpapi);
    } else {
      stores = DEFAULT_SHOPIFY_STORES.map((s) => ({ ...s }));
    }
  } catch {
    stores = DEFAULT_SHOPIFY_STORES.map((s) => ({ ...s }));
  }
  renderEbayForm();
  renderSerpApiForm();
  renderStores();
})();
