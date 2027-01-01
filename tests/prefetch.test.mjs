import test from 'node:test';
import assert from 'node:assert/strict';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadHoverPrefetchModule() {
  globalThis.__tcgMpHoverPrefetchDisableAuto = true;
  await import(`../content-prefetch.js?test=${Date.now()}-${Math.random()}`);
  const api = globalThis.__tcgMpHoverPrefetch;
  delete globalThis.__tcgMpHoverPrefetchDisableAuto;
  return api;
}

test('content-prefetch parses valid sealed product URLs and rejects non-product links', async () => {
  const { parseSealedProductUrl } = await loadHoverPrefetchModule();

  assert.deepEqual(
    parseSealedProductUrl('https://www.tcgplayer.com/product/238746/afr-pack?Language=English'),
    {
      site: 'tcgplayer',
      canonicalUrl: 'https://www.tcgplayer.com/product/238746',
      originalUrl: 'https://www.tcgplayer.com/product/238746/afr-pack?Language=English',
    }
  );
  assert.deepEqual(
    parseSealedProductUrl('https://manapool.com/sealed/AFR/Collector-Booster-Pack/'),
    {
      site: 'manapool',
      canonicalUrl: 'https://manapool.com/sealed/afr/collector-booster-pack',
      originalUrl: 'https://manapool.com/sealed/AFR/Collector-Booster-Pack/',
    }
  );

  assert.equal(parseSealedProductUrl('https://www.tcgplayer.com/search/magic/sealed'), null);
  assert.equal(parseSealedProductUrl('https://manapool.com/browse_sealed'), null);
  assert.equal(parseSealedProductUrl('https://example.com/product/123'), null);
  assert.equal(parseSealedProductUrl('not-a-url'), null);
});

test('content-prefetch debounces 120ms, cancels on fast pointerout, dedupes canonical URLs, and skips current page', async () => {
  const { createHoverPrefetchController } = await loadHoverPrefetchModule();
  const sent = [];

  const controller = createHoverPrefetchController({
    sendMessage: async (msg) => {
      sent.push(msg);
    },
    getCurrentUrl: () => 'https://www.tcgplayer.com/product/999999/current-item',
    debounceMs: 120,
    ttlMs: 60_000,
    maxEntries: 50,
  });

  // 1. Current page URL is skipped
  assert.equal(controller.onPointerOver('https://www.tcgplayer.com/product/999999/current-item?x=1'), false);

  // 2. Non-product URL is ignored
  assert.equal(controller.onPointerOver('https://www.tcgplayer.com/search/magic/sealed'), false);

  // 3. Fast pointerout before 120ms cancels prefetch
  assert.equal(controller.onPointerOver('https://www.tcgplayer.com/product/111111/fast-sweep'), true);
  assert.equal(controller.getPendingCount(), 1);
  await sleep(40);
  assert.equal(controller.onPointerOut('https://www.tcgplayer.com/product/111111/fast-sweep'), true);
  assert.equal(controller.getPendingCount(), 0);
  await sleep(140);
  assert.equal(sent.length, 0);

  // 4. Deliberate hover >120ms sends PREFETCH_PRODUCT with canonical URL
  assert.equal(controller.onPointerOver('https://www.tcgplayer.com/product/238746/afr-pack?Language=English'), true);
  await sleep(160);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    type: 'PREFETCH_PRODUCT',
    url: 'https://www.tcgplayer.com/product/238746',
  });

  // 5. Same canonical URL with different query string is deduplicated within TTL
  assert.equal(controller.onPointerOver('https://www.tcgplayer.com/product/238746/other-slug?foo=bar'), false);
  await sleep(150);
  assert.equal(sent.length, 1);

  controller.dispose();
});
