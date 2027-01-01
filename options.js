import { DEFAULT_SHOPIFY_STORES, normalizeStoreDomain } from './lib/sourcing.js';

let stores = [];

const listEl = document.getElementById('store-list');
const statusEl = document.getElementById('status');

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

function collectDraft() {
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

function render() {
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
      stores = collectDraft();
      stores.splice(idx, 1);
      render();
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

  stores = collectDraft();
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
  render();
});

document.getElementById('reset-btn').addEventListener('click', () => {
  stores = DEFAULT_SHOPIFY_STORES.map((s) => ({ ...s }));
  setStatus('Reset to default 11 stores — click Save settings to persist.', 'ok');
  render();
});

document.getElementById('save-btn').addEventListener('click', async () => {
  const draft = collectDraft();
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'SAVE_SOURCING_SETTINGS',
      stores: draft,
    });
    if (!response?.ok) {
      throw new Error(response?.error || 'Could not save settings');
    }
    stores = response.stores.map((s) => ({ ...s }));
    render();
    setStatus('Saved! Open or refresh a product page to see updated results.', 'ok');
  } catch (err) {
    setStatus(err?.message || 'Failed to save settings.', 'err');
  }
});

(async function init() {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_SOURCING_SETTINGS' });
    if (response?.ok && Array.isArray(response.stores)) {
      stores = response.stores.map((s) => ({ ...s }));
    } else {
      stores = DEFAULT_SHOPIFY_STORES.map((s) => ({ ...s }));
    }
  } catch {
    stores = DEFAULT_SHOPIFY_STORES.map((s) => ({ ...s }));
  }
  render();
})();
