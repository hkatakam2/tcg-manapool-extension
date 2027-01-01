import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TtlCache,
  rebuildIndexes,
  ensureManaPoolCatalog,
  ensureCardKingdomCatalog,
  fetchTcgplayerDepth,
  getTcgplayerSellerInventory,
  getPriceHistory,
  getComparison,
  streamComparison,
  prewarmCatalogs,
  prefetchProductCore,
  getSourcingOffers,
  getSourcingSettings,
  saveSourcingSettings,
  resetCachesForTesting,
  resetMemoryCachesOnlyForTesting,
  flushSessionPersistForTesting,
  flushBackgroundRefreshesForTesting,
} from '../background.js';

function createMockChromeStorage() {
  const store = {};
  return {
    store,
    storage: {
      local: {
        async get(key) {
          return { [key]: store[key] };
        },
        async set(obj) {
          Object.assign(store, obj);
        },
      },
    },
  };
}

function makeJsonResponse(data, { status = 200, headers = {} } = {}) {
  return new Response(status === 304 ? null : JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

test('rebuildIndexes prefers English entries over non-English duplicates', () => {
  const enItem = {
    tcgplayer_product_id: 238746,
    url: 'https://manapool.com/sealed/afr/collector-booster-pack',
    language_id: 'EN',
    name: 'English Pack',
  };
  const jpItemAfter = {
    tcgplayer_product_id: 238746,
    url: 'https://manapool.com/sealed/afr/collector-booster-pack',
    language_id: 'JP',
    name: 'Japanese Pack',
  };
  const jpItemBefore = {
    tcgplayer_product_id: 111111,
    url: 'https://manapool.com/sealed/dmu/draft-box',
    language_id: 'JP',
    name: 'JP First',
  };
  const enItemAfter = {
    tcgplayer_product_id: 111111,
    url: 'https://manapool.com/sealed/dmu/draft-box',
    language_id: 'EN',
    name: 'EN Second',
  };

  const { byTcgId, bySlug } = rebuildIndexes([enItem, jpItemAfter, jpItemBefore, enItemAfter]);
  assert.equal(byTcgId.get(238746).name, 'English Pack');
  assert.equal(bySlug.get('afr/collector-booster-pack').name, 'English Pack');
  assert.equal(byTcgId.get(111111).name, 'EN Second');
  assert.equal(bySlug.get('dmu/draft-box').name, 'EN Second');
});

test('TtlCache expires entries past TTL and evicts oldest entry when full', async () => {
  const cache = new TtlCache(30, 2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('b'), 2);

  // Adding a 3rd entry evicts the oldest ('a')
  cache.set('c', 3);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('b'), 2);
  assert.equal(cache.get('c'), 3);

  await new Promise((r) => setTimeout(r, 45));
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.size, 1);
});

test('ensureManaPoolCatalog handles 304 Not Modified and persists to chrome.storage.local', async () => {
  resetCachesForTesting();
  const mockChrome = createMockChromeStorage();
  globalThis.chrome = mockChrome.storage ? { storage: mockChrome.storage } : {};

  let calls = 0;
  let lastIfNoneMatch = null;
  globalThis.fetch = async (_url, opts = {}) => {
    calls += 1;
    lastIfNoneMatch = opts.headers?.['If-None-Match'] ?? null;
    if (calls === 1) {
      return makeJsonResponse(
        {
          meta: { as_of: '2026-12-31T00:00:00Z' },
          data: [
            {
              tcgplayer_product_id: 238746,
              url: 'https://manapool.com/sealed/afr/collector-booster-pack',
              low_price: 3998,
              price_market: 4200,
              available_quantity: 5,
            },
          ],
        },
        { headers: { etag: '"etag-v1"' } }
      );
    }
    return new Response(null, { status: 304 });
  };

  const first = await ensureManaPoolCatalog(false);
  assert.equal(calls, 1);
  assert.equal(first.etag, '"etag-v1"');
  assert.equal(first.items.length, 1);
  assert.ok(mockChrome.store.mpSealedCatalog);

  // Expire cached timestamp to force a revalidation request with If-None-Match
  resetCachesForTesting();
  mockChrome.store.mpSealedCatalog.fetchedAt = 0;

  const second = await ensureManaPoolCatalog(false);
  await flushBackgroundRefreshesForTesting();
  assert.equal(calls, 2);
  assert.equal(lastIfNoneMatch, '"etag-v1"');
  assert.equal(second.items.length, 1);
  assert.ok(second.fetchedAt > 0);
  assert.ok(mockChrome.store.mpSealedCatalog.fetchedAt > 0);
});

test('fetchTcgplayerDepth caches listings and latestSales independently', async () => {
  resetCachesForTesting();
  let listingsCalls = 0;
  let salesCalls = 0;

  globalThis.fetch = async (url) => {
    if (String(url).includes('/listings')) {
      listingsCalls += 1;
      return makeJsonResponse({
        results: [
          {
            totalResults: 1,
            results: [{ price: 42, shippingPrice: 0, quantity: 3, listingType: 'standard' }],
          },
        ],
      });
    }
    if (String(url).includes('/latestsales')) {
      salesCalls += 1;
      if (salesCalls === 1) {
        return new Response('err', { status: 500 });
      }
      return makeJsonResponse({
        data: [{ purchasePrice: 43, shippingPrice: 0, quantity: 1, orderDate: '2026-12-30T00:00:00Z' }],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const first = await fetchTcgplayerDepth(238746, false);
  assert.equal(first.listingsLoaded, true);
  assert.equal(first.listings.lowestTotalPrice, 42);
  assert.equal(first.latestSales, null);
  assert.equal(listingsCalls, 1);
  assert.equal(salesCalls, 1);

  // Second call should reuse cached listings AND retry failed latestsales
  const second = await fetchTcgplayerDepth(238746, false);
  assert.equal(second.listingsLoaded, true);
  assert.equal(second.latestSales.lastSalePrice, 43);
  assert.equal(listingsCalls, 1);
  assert.equal(salesCalls, 2);
});

test('getComparison degrades gracefully when TCGplayer details returns HTTP 500', async () => {
  resetCachesForTesting();
  globalThis.chrome = { storage: createMockChromeStorage().storage };

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api/v1/prices/sealed')) {
      return makeJsonResponse({
        data: [
          {
            tcgplayer_product_id: 238746,
            url: 'https://manapool.com/sealed/afr/collector-booster-pack',
            name: 'AFR Collector Booster Pack',
            low_price: 3998,
            price_market: 4200,
            available_quantity: 5,
          },
        ],
      });
    }
    if (u.includes('/v2/product/238746/details')) {
      return new Response('Server error', { status: 500 });
    }
    if (u.includes('/v1/product/238746/listings')) {
      return makeJsonResponse({
        results: [
          {
            totalResults: 1,
            results: [{ price: 42, shippingPrice: 0, quantity: 3, listingType: 'standard' }],
          },
        ],
      });
    }
    if (u.includes('/v2/product/238746/latestsales')) {
      return makeJsonResponse({ data: [] });
    }
    if (u.includes('store.tcgplayer.com/admin/product/manage/')) {
      return new Response('Unauthorized', { status: 401 });
    }
    if (u.includes('/__data.json')) {
      return new Response('', { status: 404 });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const result = await getComparison('https://www.tcgplayer.com/product/238746/test', false);
  assert.equal(result.status, 'ok');
  assert.equal(result.tcgplayer, null);
  assert.match(result.tcgError, /HTTP 500/);
  assert.equal(result.manapool.lowPrice, 39.98);
  assert.equal(result.tcgplayerDepth.listings.lowestTotalPrice, 42);
  assert.equal(result.sellerInventory.tcgplayer, null);
  assert.equal(result.tcgInventoryPending, true);
  const tcgInv = await getTcgplayerSellerInventory(238746, false);
  assert.equal(tcgInv.status, 'signed_out');
});

test('getComparison still fetches Mana Pool sales when product is mp_not_in_export', async () => {
  resetCachesForTesting();
  globalThis.chrome = { storage: createMockChromeStorage().storage };

  const ndjson = JSON.stringify({
    type: 'data',
    nodes: [
      {
        type: 'data',
        data: [{ product: 1, listings: 2 }, { id: 3 }, [], '4278c6c0-f7ca-5c8b-abfc-5a4537315a22'],
      },
    ],
  });

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api/v1/prices/sealed')) {
      return makeJsonResponse({ data: [] });
    }
    if (u.includes('/sealed/afr/oos-bundle/__data.json')) {
      return new Response(ndjson, { status: 200 });
    }
    if (u.includes('recent_sales_sealed')) {
      return makeJsonResponse([
        { id: '1', created_at: '2026-12-29T00:00:00Z', price: 5000, quantity: 1, language_id: 'EN' },
      ]);
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const result = await getComparison('https://manapool.com/sealed/afr/oos-bundle', false);
  assert.equal(result.status, 'mp_not_in_export');
  assert.equal(result.manapoolDepth, null);
  assert.ok(result.manapoolSales);
  assert.equal(result.manapoolSales.count, 1);
  assert.equal(result.manapoolSales.lastSalePrice, 59.99);
  assert.equal(result.sellerInventory.tcgplayer, null);
  assert.equal(result.sellerInventory.manapool.status, 'signed_out');
});

test('getComparison populates sellerInventory for both TCGplayer and Mana Pool', async () => {
  resetCachesForTesting();
  globalThis.chrome = { storage: createMockChromeStorage().storage };

  const tcgManageHtml = `
    <html><body><script>
      var config = {
        'pricing-settings': {
          isStaged: false,
          searchResults: ${JSON.stringify([
            {
              ProductId: 238746,
              ConditionName: 'Unopened',
              Quantity: 11,
              PendingQuantity: 0,
              Price: 12.6,
              ShippingPrice: 0,
              SellerHasLowestPrice: false,
              IsCustomListing: false,
            },
          ])},
          returnUrl: '/admin/product/catalog'
        }
      };
    </script></body></html>
  `;
  const mpDataJson = JSON.stringify({
    type: 'data',
    nodes: [
      {
        type: 'data',
        data: [
          { session: 1, user: 2 },
          { access_token: 3, user: 2 },
          { id: 4, user_metadata: 5 },
          'synthetic-token',
          'seller-me',
          { is_seller: true },
        ],
      },
      {
        type: 'data',
        data: [
          { product: 1, listings: 2 },
          { id: 3 },
          [4],
          '4278c6c0-f7ca-5c8b-abfc-5a4537315a22',
          { priceCents: 5, quantityAvailable: 6, sellerId: 7, country: 8, product: 9 },
          1000,
          4,
          'seller-me',
          'US',
          { languageId: 10 },
          'EN',
        ],
      },
    ],
  });

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api/v1/prices/sealed')) {
      return makeJsonResponse({
        data: [
          {
            tcgplayer_product_id: 238746,
            url: 'https://manapool.com/sealed/afr/collector-booster-pack',
            name: 'AFR Collector Booster Pack',
            low_price: 1000,
            price_market: 1200,
            available_quantity: 4,
          },
        ],
      });
    }
    if (u.includes('/v2/product/238746/details')) {
      return makeJsonResponse({
        productId: 238746,
        productName: 'AFR Collector Booster Pack',
        sealed: true,
        lowestPrice: 12.6,
        lowestPriceWithShipping: 12.6,
        marketPrice: 13.0,
      });
    }
    if (u.includes('/v1/product/238746/listings')) {
      return makeJsonResponse({
        results: [
          {
            totalResults: 1,
            results: [{ price: 12.6, shippingPrice: 0, quantity: 11, listingType: 'standard' }],
          },
        ],
      });
    }
    if (u.includes('/v2/product/238746/latestsales')) {
      return makeJsonResponse({ data: [] });
    }
    if (u.includes('store.tcgplayer.com/admin/product/manage/238746')) {
      return new Response(tcgManageHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (u.includes('/sealed/afr/collector-booster-pack/__data.json')) {
      return new Response(mpDataJson, { status: 200 });
    }
    if (u.includes('recent_sales_sealed')) {
      return makeJsonResponse([]);
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const result = await getComparison('https://www.tcgplayer.com/product/238746/test', false);
  assert.equal(result.status, 'ok');
  assert.equal(result.sellerInventory.tcgplayer, null);
  assert.equal(result.tcgInventoryPending, true);
  assert.equal(result.sellerInventory.manapool.status, 'listed');
  assert.equal(result.sellerInventory.manapool.quantity, 4);
  assert.equal(result.sellerInventory.manapool.landedPrice, 19.99);
  assert.equal(result.manapoolSealedId, '4278c6c0-f7ca-5c8b-abfc-5a4537315a22');

  const tcgInv = await getTcgplayerSellerInventory(238746, false);
  assert.equal(tcgInv.status, 'listed');
  assert.equal(tcgInv.quantity, 11);
  assert.equal(tcgInv.landedPrice, 12.6);

  const cachedResult = await getComparison('https://www.tcgplayer.com/product/238746/test', false);
  assert.equal(cachedResult.tcgInventoryPending, false);
  assert.equal(cachedResult.sellerInventory.tcgplayer.quantity, 11);
});

test('getPriceHistory fetches in parallel, caches 1M, reuses 1Y MP rows for 3M/6M, and degrades gracefully', async () => {
  resetCachesForTesting();

  const calls = [];
  const now = Date.now();
  const iso = (daysAgo) => new Date(now - daysAgo * 86_400_000).toISOString();

  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('infinite-api.tcgplayer.com/price/history/238746/detailed')) {
      const isAnnual = u.includes('range=annual');
      if (isAnnual) {
        return makeJsonResponse({}, { status: 500 });
      }
      return makeJsonResponse({
        result: [
          {
            language: 'English',
            condition: 'Unopened',
            totalQuantitySold: '10',
            buckets: [
              {
                bucketStartDate: iso(20).slice(0, 10),
                quantitySold: '5',
                lowSalePriceWithShipping: '40.00',
                highSalePriceWithShipping: '42.00',
              },
              {
                bucketStartDate: iso(2).slice(0, 10),
                quantitySold: '5',
                lowSalePriceWithShipping: '44.00',
                highSalePriceWithShipping: '46.00',
              },
            ],
          },
        ],
      });
    }
    if (u.includes('recent_sales_sealed')) {
      return makeJsonResponse([
        { created_at: iso(2), price: 4000, quantity: 1, language_id: 'EN' },
        { created_at: iso(15), price: 3800, quantity: 1, language_id: 'EN' },
        { created_at: iso(60), price: 3500, quantity: 1, language_id: 'EN' },
        { created_at: iso(120), price: 3200, quantity: 1, language_id: 'EN' },
      ]);
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  // 1M fetch hits both APIs once
  const h1 = await getPriceHistory({
    tcgplayerId: 238746,
    sealedMtgjsonId: 'mp-id-1',
    windowKey: '1M',
  });
  assert.equal(calls.length, 2);
  assert.equal(h1.tcgplayer.totalUnitsSold, 10);
  assert.equal(h1.manapool.totalUnitsSold, 2);

  // Repeat 1M hits cache (0 new fetches)
  const h1Cached = await getPriceHistory({
    tcgplayerId: 238746,
    sealedMtgjsonId: 'mp-id-1',
    windowKey: '1M',
  });
  assert.equal(calls.length, 2);
  assert.equal(h1Cached.tcgplayer.totalUnitsSold, 10);

  // 3M fetches TCG quarter + MP 1Y
  const h3 = await getPriceHistory({
    tcgplayerId: 238746,
    sealedMtgjsonId: 'mp-id-1',
    windowKey: '3M',
  });
  assert.equal(calls.length, 4);
  assert.equal(h3.manapool.totalUnitsSold, 3);

  // 6M reuses cached MP 1Y rows (only 1 new fetch for TCG semi-annual)
  const h6 = await getPriceHistory({
    tcgplayerId: 238746,
    sealedMtgjsonId: 'mp-id-1',
    windowKey: '6M',
  });
  assert.equal(calls.length, 5);
  assert.equal(h6.manapool.totalUnitsSold, 4);

  // 1Y: TCG returns 500 -> graceful null, MP still succeeds from cache
  const h1y = await getPriceHistory({
    tcgplayerId: 238746,
    sealedMtgjsonId: 'mp-id-1',
    windowKey: '1Y',
  });
  assert.equal(calls.length, 6);
  assert.equal(h1y.tcgplayer, null);
  assert.equal(h1y.manapool.totalUnitsSold, 4);
});

test('getSourcingOffers fetches enabled Shopify stores in parallel, tolerates failures, caches, and invalidates on save', async () => {
  resetCachesForTesting();
  const mockChrome = createMockChromeStorage();
  globalThis.chrome = { storage: mockChrome.storage };

  await saveSourcingSettings({
    stores: [
      {
        id: 'kollect-korner',
        name: 'Kollect Korner',
        domain: 'kollectkorner.com',
        enabled: true,
        freeShipThreshold: 75,
        flatShipping: 9.99,
        currency: 'USD',
      },
      {
        id: 'boardtopia',
        name: 'Boardtopia',
        domain: 'boardtopiagames.com',
        enabled: true,
        freeShipThreshold: 150,
        flatShipping: 9.99,
        currency: 'USD',
      },
      {
        id: 'unplugged-gaming',
        name: 'Unplugged Gaming',
        domain: 'unpluggedgamestore.com',
        enabled: true,
        freeShipThreshold: 150,
        flatShipping: 9.99,
        currency: 'USD',
      },
    ],
    direct: {
      cardKingdom: { enabled: false },
      forgeAndFire: { enabled: false },
    },
  });

  let fetchCount = 0;
  globalThis.fetch = async (url) => {
    fetchCount += 1;
    const u = String(url);
    if (u.includes('kollectkorner.com')) {
      return makeJsonResponse({
        resources: {
          results: {
            products: [
              {
                title: 'MTG Foundations Play Booster Display',
                price: '124.99',
                available: true,
                url: '/products/foundations-play-box',
              },
              {
                title: 'MTG Foundations Collector Booster Box',
                price: '249.99',
                available: true,
                url: '/products/foundations-collector-box',
              },
            ],
          },
        },
      });
    }
    if (u.includes('boardtopiagames.com')) {
      return makeJsonResponse({
        resources: {
          results: {
            products: [
              {
                title: 'Foundations Play Booster Box',
                price: '139.99',
                available: true,
                url: '/products/fdn-play',
              },
            ],
          },
        },
      });
    }
    if (u.includes('unpluggedgamestore.com')) {
      return makeJsonResponse({}, { status: 503 });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const first = await getSourcingOffers({
    productName: 'Foundations - Play Booster Box',
    referenceLow: 142.0,
  });
  assert.equal(fetchCount, 3);
  assert.equal(first.checkedCount, 3);
  assert.deepEqual(first.failedStores, ['Unplugged Gaming']);
  assert.equal(first.totalMatches, 2);
  assert.equal(first.offers.length, 1); // only Kollect Korner beats $142.00
  assert.equal(first.offers[0].storeId, 'kollect-korner');
  assert.equal(first.offers[0].landedPrice, 124.99);
  assert.equal(first.offers[0].deltaVsMarket, -17.01);

  // Second call uses cache (0 new fetches)
  const cached = await getSourcingOffers({
    productName: 'Foundations - Play Booster Box',
    referenceLow: 140.0,
  });
  assert.equal(fetchCount, 3);
  assert.equal(cached.totalMatches, 2);
  assert.equal(cached.offers.length, 1);
  assert.equal(cached.offers[0].deltaVsMarket, -15.01);

  // Saving settings clears cache
  await saveSourcingSettings([
    {
      id: 'kollect-korner',
      name: 'Kollect Korner',
      domain: 'kollectkorner.com',
      enabled: true,
      freeShipThreshold: 75,
      flatShipping: 9.99,
      currency: 'USD',
    },
  ]);
  const afterSave = await getSourcingOffers({
    productName: 'Foundations - Play Booster Box',
    referenceLow: 142.0,
  });
  assert.equal(fetchCount, 4);
  assert.equal(afterSave.checkedCount, 1);
  assert.equal(afterSave.offers.length, 1);
});

test('getSourcingOffers mints/caches eBay OAuth token, drops untrusted sellers, and merges top 2 cheaper', async () => {
  resetCachesForTesting();
  const mockChrome = createMockChromeStorage();
  globalThis.chrome = { storage: mockChrome.storage };

  await saveSourcingSettings({
    stores: [
      {
        id: 'zulus-games',
        name: 'Zulus Games',
        domain: 'zulusgames.com',
        enabled: true,
        freeShipThreshold: 150,
        flatShipping: 9.99,
        currency: 'USD',
      },
    ],
    ebay: {
      enabled: true,
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      pastSellers: ['Amazing Plush'],
      minFeedbackPct: 99.5,
      minFeedbackScore: 1000,
      requireTopRated: true,
    },
  });

  let oauthCalls = 0;
  let browseCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.ebay.com/identity/v1/oauth2/token')) {
      oauthCalls += 1;
      return makeJsonResponse({ access_token: 'tok-123', expires_in: 7200 });
    }
    if (u.includes('api.ebay.com/buy/browse/v1/item_summary/search')) {
      browseCalls += 1;
      return makeJsonResponse({
        itemSummaries: [
          {
            // Sketchy cheap seller -> must be silently dropped
            title: 'MTG Foundations Play Booster Box',
            buyingOptions: ['FIXED_PRICE'],
            itemLocation: { country: 'US' },
            price: { value: '75.00', currency: 'USD' },
            shippingOptions: [{ shippingCostType: 'FREE' }],
            seller: { username: 'scammer99', feedbackPercentage: '88.0', feedbackScore: 5 },
            topRatedBuyingExperience: false,
            itemWebUrl: 'https://www.ebay.com/itm/bad',
          },
          {
            // Past trusted seller -> kept with star badge
            title: 'MTG Foundations Play Booster Display Box',
            buyingOptions: ['FIXED_PRICE'],
            itemLocation: { country: 'US' },
            price: { value: '131.50', currency: 'USD' },
            shippingOptions: [{ shippingCostType: 'FREE' }],
            seller: { username: 'Amazing Plush', feedbackPercentage: '99.1', feedbackScore: 300 },
            topRatedBuyingExperience: false,
            itemWebUrl: 'https://www.ebay.com/itm/good-past',
          },
          {
            // Verified Top-Rated seller -> kept but pricier than top 2
            title: 'MTG Foundations Play Booster Box',
            buyingOptions: ['FIXED_PRICE'],
            itemLocation: { country: 'US' },
            price: { value: '138.00', currency: 'USD' },
            shippingOptions: [{ shippingCostType: 'FREE' }],
            seller: { username: 'flipsidegaming', feedbackPercentage: '99.9', feedbackScore: 50000 },
            topRatedBuyingExperience: true,
            itemWebUrl: 'https://www.ebay.com/itm/good-trp',
          },
        ],
      });
    }
    if (u.includes('zulusgames.com')) {
      return makeJsonResponse({
        resources: {
          results: {
            products: [
              {
                title: 'MTG Foundations Play Booster Display',
                price: '124.99',
                available: true,
                url: '/products/foundations-play',
              },
            ],
          },
        },
      });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const res1 = await getSourcingOffers({
    productName: 'Foundations - Play Booster Box',
    referenceLow: 142.0,
  });
  assert.equal(oauthCalls, 1);
  assert.equal(browseCalls, 1);
  assert.equal(res1.ebayChecked, true);
  assert.equal(res1.totalMatches, 3); // scammer dropped!
  assert.equal(res1.offers.length, 2);
  assert.equal(res1.offers[0].storeName, 'eBay · Amazing Plush');
  assert.equal(res1.offers[0].trustTier, 'past_seller');
  assert.equal(res1.offers[0].trustBadge, '★');
  assert.equal(res1.offers[0].landedPrice, 131.5);
  assert.equal(res1.offers[1].storeId, 'zulus-games');
  assert.equal(res1.offers[1].landedPrice, 134.98);

  // Force refresh for a new product reuses cached OAuth token (oauthCalls stays 1)
  await getSourcingOffers({
    productName: 'Bloomburrow - Play Booster Box',
    referenceLow: 150.0,
    forceRefresh: true,
  });
  assert.equal(oauthCalls, 1);
  assert.equal(browseCalls, 2);
});

test('getSourcingOffers never calls SerpApi automatically, scans on demand, filters 3P, and reuses 45-min cache', async () => {
  resetCachesForTesting();
  const mockChrome = createMockChromeStorage();
  globalThis.chrome = { storage: mockChrome.storage };

  await saveSourcingSettings({
    stores: [
      {
        id: 'zulus-games',
        name: 'Zulus Games',
        domain: 'zulusgames.com',
        enabled: true,
        freeShipThreshold: 150,
        flatShipping: 9.99,
        currency: 'USD',
      },
    ],
    ebay: {
      enabled: false,
      clientId: '',
      clientSecret: '',
      pastSellers: ['Amazing Plush'],
      minFeedbackPct: 99.5,
      minFeedbackScore: 1000,
      requireTopRated: true,
    },
    serpapi: {
      enabled: true,
      apiKey: 'serp-test-key',
      trustedMerchants: ['Best Buy', 'Forge & Fire', 'Card Kingdom'],
    },
  });

  let serpCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('zulusgames.com')) {
      return makeJsonResponse({
        resources: {
          results: {
            products: [
              {
                title: 'MTG Foundations Play Booster Display',
                price: '124.99',
                available: true,
                url: '/products/foundations-play',
              },
            ],
          },
        },
      });
    }
    if (u.includes('serpapi.com/search.json')) {
      serpCalls += 1;
      return makeJsonResponse({
        shopping_results: [
          {
            // Unverified 3P Walmart -> must be dropped
            title: 'MTG Foundations Play Booster Box',
            source: 'Walmart',
            extracted_price: 99.99,
            delivery: 'Free delivery',
            link: 'https://www.walmart.com/ip/123',
          },
          {
            // Unknown merchant -> must be dropped
            title: 'MTG Foundations Play Booster Box',
            source: 'SketchyBoxDeals',
            extracted_price: 105.0,
            delivery: 'Free delivery',
            link: 'https://sketchyboxdeals.example/box',
          },
          {
            // Trusted 1P Best Buy -> kept!
            title: 'Magic: The Gathering Foundations Play Booster Box',
            source: 'Best Buy',
            extracted_price: 119.99,
            delivery: 'Free delivery',
            link: 'https://www.bestbuy.com/site/fdn/123.p',
          },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  // Auto-load (runSerpApi: false) spends 0 SerpApi credits
  const auto = await getSourcingOffers({
    productName: 'Foundations - Play Booster Box',
    referenceLow: 142.0,
    runSerpApi: false,
  });
  assert.equal(serpCalls, 0);
  assert.equal(auto.serpapiConfigured, true);
  assert.equal(auto.serpapiScanned, false);
  assert.equal(auto.offers.length, 1);
  assert.equal(auto.offers[0].storeId, 'zulus-games');

  // Explicit on-demand scan calls SerpApi once, drops 3P/untrusted, keeps Best Buy at #1
  const scanned = await getSourcingOffers({
    productName: 'Foundations - Play Booster Box',
    referenceLow: 142.0,
    runSerpApi: true,
  });
  assert.equal(serpCalls, 1);
  assert.equal(scanned.serpapiScanned, true);
  assert.equal(scanned.offers.length, 2);
  assert.equal(scanned.offers[0].storeName, 'Best Buy');
  assert.equal(scanned.offers[0].trustTier, 'verified_1p');
  assert.equal(scanned.offers[0].landedPrice, 119.99);
  assert.equal(scanned.offers[1].storeId, 'zulus-games');

  // Subsequent auto-load reuses persistent 45-min cache (0 new SerpApi calls)
  const autoCached = await getSourcingOffers({
    productName: 'Foundations - Play Booster Box',
    referenceLow: 142.0,
    forceRefresh: true,
    runSerpApi: false,
  });
  assert.equal(serpCalls, 1);
  assert.equal(autoCached.serpapiScanned, true);
  assert.equal(autoCached.offers[0].storeName, 'Best Buy');
});

test('getSourcingOffers fetches Card Kingdom catalog once (cached 15m), parses Forge & Fire, and degrades on Cloudflare', async () => {
  resetCachesForTesting();
  const mockChrome = createMockChromeStorage();
  globalThis.chrome = { storage: mockChrome.storage };

  await saveSourcingSettings({
    stores: [],
    ebay: { enabled: false, clientId: '', clientSecret: '', pastSellers: [], minFeedbackPct: 99.5, minFeedbackScore: 1000, requireTopRated: true },
    serpapi: { enabled: false, apiKey: '', trustedMerchants: [] },
    direct: {
      cardKingdom: { enabled: true, freeShipThreshold: 0, flatShipping: 9.99 },
      forgeAndFire: { enabled: true, freeShipThreshold: 0, flatShipping: 5.0 },
    },
  });

  let ckCalls = 0;
  let ffCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.cardkingdom.com/api/sealed_pricelist')) {
      ckCalls += 1;
      return makeJsonResponse({
        meta: { base_url: 'https://www.cardkingdom.com/' },
        data: [
          {
            id: 1,
            url: 'mtg-sealed/foundations-play-booster-box',
            name: 'Foundations Play Booster Box',
            edition: 'Foundations',
            price_retail: '125.00',
            qty_retail: 5,
          },
          {
            id: 2,
            url: 'mtg-sealed/bloomburrow-play-booster-box',
            name: 'Bloomburrow Play Booster Box',
            edition: 'Bloomburrow',
            price_retail: '130.00',
            qty_retail: 4,
          },
        ],
      });
    }
    if (u.includes('forgeandfiregaming.com/search.php')) {
      ffCalls += 1;
      if (ffCalls === 1) {
        return new Response(
          `<article class="card" data-name="Foundations Play Booster Display" data-product-price="124.99">
            <h4 class="card-title"><a href="/magic/fdn-play/">Foundations Play Booster Display</a></h4>
          </article>`,
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      // Second product simulates Cloudflare 403 challenge -> degrade silently
      return new Response('<html><title>Just a moment...</title></html>', { status: 403 });
    }
    // Any remaining enabled default Shopify stores return empty
    return makeJsonResponse({ resources: { results: { products: [] } } });
  };

  const fdn = await getSourcingOffers({
    productName: 'Foundations - Play Booster Box',
    referenceLow: 142.0,
    runSerpApi: false,
  });
  assert.equal(ckCalls, 1);
  assert.equal(ffCalls, 1);
  assert.equal(fdn.offers.length, 2);
  assert.equal(fdn.offers[0].storeName, 'Forge & Fire');
  assert.equal(fdn.offers[0].landedPrice, 129.99);
  assert.equal(fdn.offers[1].storeName, 'Card Kingdom');
  assert.equal(fdn.offers[1].landedPrice, 134.99);
  assert.equal(fdn.failedStores.length, 0);

  // Second product reuses Card Kingdom catalog cache (ckCalls stays 1) and ignores FF Cloudflare 403
  const blb = await getSourcingOffers({
    productName: 'Bloomburrow - Play Booster Box',
    referenceLow: 155.0,
    runSerpApi: false,
  });
  assert.equal(ckCalls, 1);
  assert.equal(ffCalls, 2);
  assert.equal(blb.offers.length, 1);
  assert.equal(blb.offers[0].storeName, 'Card Kingdom');
  assert.equal(blb.offers[0].landedPrice, 139.99);
  assert.equal(blb.failedStores.length, 0);
});

test('ensureCardKingdomCatalog supports SWR, ETag/304, and synchronous forceRefresh', async () => {
  resetCachesForTesting();
  const mockChrome = createMockChromeStorage();
  globalThis.chrome = { storage: mockChrome.storage };

  let calls = 0;
  let lastIfNoneMatch = null;
  globalThis.fetch = async (_url, opts = {}) => {
    calls += 1;
    lastIfNoneMatch = opts.headers?.['If-None-Match'] ?? null;
    if (calls === 1) {
      return makeJsonResponse(
        {
          meta: { base_url: 'https://www.cardkingdom.com/' },
          data: [{ id: 1, name: 'Play Booster Box', edition: 'Foundations', qty_retail: 5, price_retail: '129.99', url: 'catalog/fdn' }],
        },
        { headers: { etag: '"ck-v1"' } }
      );
    }
    if (calls === 2) {
      return new Response(null, { status: 304 });
    }
    return makeJsonResponse(
      {
        meta: { base_url: 'https://www.cardkingdom.com/' },
        data: [{ id: 1, name: 'Play Booster Box', edition: 'Foundations', qty_retail: 2, price_retail: '134.99', url: 'catalog/fdn' }],
      },
      { headers: { etag: '"ck-v2"' } }
    );
  };

  // Cold fetch populates catalog + etag + index (index is NOT persisted to storage)
  const first = await ensureCardKingdomCatalog(false);
  assert.equal(calls, 1);
  assert.equal(first.etag, '"ck-v1"');
  assert.ok(first.index?.byToken instanceof Map);
  assert.equal(mockChrome.store.ckSealedCatalog.index, undefined);

  // Expire cached timestamp and verify SWR returns stale immediately while revalidating with If-None-Match
  resetMemoryCachesOnlyForTesting();
  mockChrome.store.ckSealedCatalog.fetchedAt = 0;
  const stale = await ensureCardKingdomCatalog(false);
  assert.equal(stale.fetchedAt, 0);
  await flushBackgroundRefreshesForTesting();
  assert.equal(calls, 2);
  assert.equal(lastIfNoneMatch, '"ck-v1"');
  assert.ok(mockChrome.store.ckSealedCatalog.fetchedAt > 0);

  // forceRefresh=true awaits fresh data synchronously
  const forced = await ensureCardKingdomCatalog(true);
  assert.equal(calls, 3);
  assert.equal(forced.etag, '"ck-v2"');
  assert.equal(forced.data[0].price_retail, '134.99');
});

test('chrome.storage.session hydrates warm product caches and ebayTokenState across worker restart', async () => {
  const localStore = {};
  const sessionStore = {};
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) { return { [key]: localStore[key] }; },
        async set(obj) { Object.assign(localStore, obj); },
      },
      session: {
        async get(key) { return { [key]: sessionStore[key] }; },
        async set(obj) { Object.assign(sessionStore, obj); },
        async remove(key) { delete sessionStore[key]; },
      },
    },
  };
  resetCachesForTesting();

  localStore.sourcingSettings = {
    stores: [{ id: 's1', name: 'Test', domain: 'test.myshopify.com', enabled: true, freeShipThreshold: 150, flatShipping: 9.99, currency: 'USD' }],
    ebay: { enabled: true, clientId: 'cid', clientSecret: 'csec', minFeedbackPct: 99, minFeedbackScore: 100, requireTopRated: false, pastSellers: [] },
    serpapi: { enabled: false },
    direct: { cardKingdom: { enabled: false }, forgeAndFire: { enabled: false } },
  };
  localStore.mpSealedCatalog = {
    fetchedAt: Date.now(),
    asOf: '2026-12-31T00:00:00Z',
    etag: '"mp-v1"',
    items: [],
  };

  let oauthCalls = 0;
  let detailsCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.ebay.com/identity/v1/oauth2/token')) {
      oauthCalls += 1;
      return makeJsonResponse({ access_token: 'tok-abc', expires_in: 7200 });
    }
    if (u.includes('/details')) {
      detailsCalls += 1;
      return makeJsonResponse({ productId: 238746, productName: 'AFR Pack', sealed: true, lowestPrice: 40 });
    }
    if (u.includes('/listings')) {
      return makeJsonResponse({ results: [{ totalResults: 0, results: [] }] });
    }
    if (u.includes('store.tcgplayer.com')) {
      return new Response('<html>login</html>', { status: 401 });
    }
    return makeJsonResponse({ itemSummaries: [], resources: { results: { products: [] } } });
  };

  await getComparison('https://www.tcgplayer.com/product/238746', false);
  await getSourcingOffers({ productName: 'AFR Pack', referenceLow: 40 });
  await flushSessionPersistForTesting();

  assert.equal(detailsCalls, 1);
  assert.equal(oauthCalls, 1);

  // Simulate MV3 idle termination (wipe memory only, keep session storage)
  resetMemoryCachesOnlyForTesting();

  await getComparison('https://www.tcgplayer.com/product/238746', false);
  await getSourcingOffers({ productName: 'AFR Pack', referenceLow: 40 });

  assert.equal(detailsCalls, 1, 'should reuse hydrated tcgCache');
  assert.equal(oauthCalls, 1, 'should reuse hydrated ebayTokenState');
});

test('global TCGplayer signed-out short-circuit skips repeat login fetches and clears on forceRefresh', async () => {
  resetCachesForTesting();
  const mockChrome = createMockChromeStorage();
  mockChrome.store.mpSealedCatalog = { fetchedAt: Date.now(), items: [] };
  globalThis.chrome = { storage: mockChrome.storage };

  let storeCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('store.tcgplayer.com/admin/product/manage/')) {
      storeCalls += 1;
      return new Response('<html>login</html>', { status: 401 });
    }
    if (u.includes('/details')) {
      return makeJsonResponse({ productId: 1, productName: 'Box', sealed: true, lowestPrice: 100 });
    }
    return makeJsonResponse({ results: [{ totalResults: 0, results: [] }] });
  };

  await getTcgplayerSellerInventory(100001, false);
  await getTcgplayerSellerInventory(100002, false);
  await getTcgplayerSellerInventory(100003, false);
  assert.equal(storeCalls, 1, 'subsequent products should short-circuit while signed_out TTL is active');

  // Manual refresh clears the short-circuit
  await getTcgplayerSellerInventory(100003, true);
  assert.equal(storeCalls, 2);
});

test('getSourcingSettings caches in memory and invalidates on saveSourcingSettings', async () => {
  resetCachesForTesting();
  let getCalls = 0;
  const store = {
    sourcingSettings: {
      stores: [{ id: 's1', name: 'A', domain: 'a.myshopify.com', enabled: true, freeShipThreshold: 100, flatShipping: 5, currency: 'USD' }],
    },
  };
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) {
          getCalls += 1;
          return { [key]: store[key] };
        },
        async set(obj) {
          Object.assign(store, obj);
        },
      },
    },
  };

  const s1 = await getSourcingSettings();
  const s2 = await getSourcingSettings();
  assert.equal(getCalls, 1);
  assert.equal(s1.stores[0].domain, 'a.myshopify.com');
  assert.equal(s2.stores[0].domain, 'a.myshopify.com');

  await saveSourcingSettings({
    stores: [{ id: 's2', name: 'B', domain: 'b.myshopify.com', enabled: true, freeShipThreshold: 150, flatShipping: 8, currency: 'USD' }],
  });
  const s3 = await getSourcingSettings();
  assert.equal(getCalls, 1, 'saveSourcingSettings should update in-memory cache directly');
  assert.equal(s3.stores[0].domain, 'b.myshopify.com');
});

test('getComparison starts Mana Pool __data.json in parallel with catalog and parallelizes recent sales via slug->id map', async () => {
  resetCachesForTesting();
  const mockStore = createMockChromeStorage();
  const sessionStore = {};
  globalThis.chrome = {
    storage: {
      ...mockStore.storage,
      session: {
        async get(key) {
          if (typeof key === 'string') return { [key]: sessionStore[key] };
          return { ...sessionStore };
        },
        async set(obj) {
          Object.assign(sessionStore, obj);
        },
        async remove(key) {
          delete sessionStore[key];
        },
      },
    },
  };

  const ndjson = JSON.stringify({
    type: 'data',
    nodes: [
      {
        type: 'data',
        data: [{ product: 1, listings: 2 }, { id: 3 }, [], 'sealed-uuid-par-1'],
      },
    ],
  });

  const startTimes = {};
  let resolveCatalog;
  const catalogGate = new Promise((r) => { resolveCatalog = r; });

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api/v1/prices/sealed')) {
      startTimes.catalog = Date.now();
      await catalogGate;
      return makeJsonResponse({
        data: [
          {
            product_id: 'mp-1',
            tcgplayer_product_id: 238746,
            name: 'AFR Pack',
            url: 'https://manapool.com/sealed/afr/collector-booster-pack',
            low_price: 3998,
          },
        ],
      });
    }
    if (u.includes('/__data.json')) {
      startTimes.mpDepth = Date.now();
      // Once __data.json starts, unblock catalog to prove parallelism
      resolveCatalog();
      return new Response(ndjson, { status: 200 });
    }
    if (u.includes('recent_sales_sealed')) {
      startTimes.mpSales = Date.now();
      return makeJsonResponse([]);
    }
    if (u.includes('/details')) {
      return makeJsonResponse({ productId: 238746, productName: 'AFR Pack', sealed: true });
    }
    return makeJsonResponse({ results: [{ totalResults: 0, results: [] }], data: [] });
  };

  const first = await getComparison('https://manapool.com/sealed/afr/collector-booster-pack', false);
  assert.equal(first.status, 'ok');
  assert.ok(startTimes.mpDepth != null, '__data.json should have started before catalog resolved');
  await flushSessionPersistForTesting();

  // Simulate service worker restart: clear memory caches only and verify slug->id hydrates
  resetMemoryCachesOnlyForTesting();
  let salesStartedBeforeDepthEnded = false;
  let depthFinished = false;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api/v1/prices/sealed')) {
      return makeJsonResponse({
        data: [
          {
            product_id: 'mp-1',
            tcgplayer_product_id: 238746,
            name: 'AFR Pack',
            url: 'https://manapool.com/sealed/afr/collector-booster-pack',
            low_price: 3998,
          },
        ],
      });
    }
    if (u.includes('/__data.json')) {
      await new Promise((r) => setTimeout(r, 60));
      depthFinished = true;
      return new Response(ndjson, { status: 200 });
    }
    if (u.includes('recent_sales_sealed')) {
      salesStartedBeforeDepthEnded = !depthFinished;
      return makeJsonResponse([]);
    }
    if (u.includes('/details')) {
      return makeJsonResponse({ productId: 238746, productName: 'AFR Pack', sealed: true });
    }
    return makeJsonResponse({ results: [{ totalResults: 0, results: [] }], data: [] });
  };

  await getComparison('https://manapool.com/sealed/afr/collector-booster-pack', true);
  assert.equal(
    salesStartedBeforeDepthEnded,
    true,
    'recent_sales_sealed should launch in parallel with __data.json after slug->id is persisted'
  );
});

test('getComparison with prefetchPhase2 warms TCG/MP 1M history and sourcing without blocking', async () => {
  resetCachesForTesting();
  const mockStore = createMockChromeStorage();
  globalThis.chrome = { storage: mockStore.storage };

  await saveSourcingSettings({
    stores: [{ id: 's1', name: 'Shop', domain: 'shop.example', enabled: true, freeShipThreshold: 0, flatShipping: 0, currency: 'USD' }],
    direct: { cardKingdom: { enabled: false }, forgeAndFire: { enabled: false } },
    ebay: { enabled: false },
    serpapi: { enabled: false },
  });

  const seen = new Set();
  const ndjson = JSON.stringify({
    type: 'data',
    nodes: [{ type: 'data', data: [{ product: 1, listings: 2 }, { id: 3 }, [], 'sealed-uuid-pf2'] }],
  });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api/v1/prices/sealed')) {
      return makeJsonResponse({
        data: [
          {
            product_id: 'mp-1',
            tcgplayer_product_id: 238746,
            name: 'AFR Collector Pack',
            url: 'https://manapool.com/sealed/afr/collector-booster-pack',
            low_price: 3998,
          },
        ],
      });
    }
    if (u.includes('/__data.json')) return new Response(ndjson, { status: 200 });
    if (u.includes('infinite-api.tcgplayer.com/price/history/')) {
      seen.add('tcgHistory');
      return makeJsonResponse({ count: 0, result: [] });
    }
    if (u.includes('recent_sales_sealed') && u.includes('created_at=gte.')) {
      seen.add('mpHistory');
      return makeJsonResponse([]);
    }
    if (u.includes('shop.example/search/suggest.json')) {
      seen.add('sourcing');
      return makeJsonResponse({ resources: { results: { products: [] } } });
    }
    if (u.includes('store.tcgplayer.com')) {
      seen.add('tcgInventory');
      return new Response('<html>login</html>', { status: 401 });
    }
    if (u.includes('/details')) {
      return makeJsonResponse({ productId: 238746, productName: 'AFR Collector Pack', sealed: true });
    }
    return makeJsonResponse({ results: [{ totalResults: 0, results: [] }], data: [] });
  };

  await getComparison('https://www.tcgplayer.com/product/238746', false, { prefetchPhase2: true });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(seen.has('tcgHistory'), true);
  assert.equal(seen.has('mpHistory'), true);
  assert.equal(seen.has('sourcing'), true);
  assert.equal(seen.has('tcgInventory'), true);
});

test('getSourcingOffers supports soft deadline, shared liveState, onUpdate, and adaptive store cooldown', async () => {
  resetCachesForTesting();
  const mockStore = createMockChromeStorage();
  globalThis.chrome = { storage: mockStore.storage };

  await saveSourcingSettings({
    stores: [
      { id: 'fast', name: 'Fast Shop', domain: 'fast.example', enabled: true, freeShipThreshold: 0, flatShipping: 0, currency: 'USD' },
      { id: 'slow', name: 'Slow Winner', domain: 'slow.example', enabled: true, freeShipThreshold: 0, flatShipping: 0, currency: 'USD' },
      { id: 'bad', name: 'Bad Shop', domain: 'bad.example', enabled: true, freeShipThreshold: 0, flatShipping: 0, currency: 'USD' },
    ],
    direct: { cardKingdom: { enabled: false }, forgeAndFire: { enabled: false } },
    ebay: { enabled: false },
    serpapi: { enabled: false },
  });

  let badCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('fast.example')) {
      await new Promise((r) => setTimeout(r, 20));
      return makeJsonResponse({
        resources: { results: { products: [{ title: 'AFR Box', price: '35.00', available: true, url: '/p/fast' }] } },
      });
    }
    if (u.includes('slow.example')) {
      await new Promise((r) => setTimeout(r, 150));
      return makeJsonResponse({
        resources: { results: { products: [{ title: 'AFR Box', price: '28.00', available: true, url: '/p/slow' }] } },
      });
    }
    if (u.includes('bad.example')) {
      badCalls += 1;
      throw new Error('timeout');
    }
    return makeJsonResponse({});
  };

  // Start a warming call (no deadline) first, then join with a soft deadline to verify shared liveState
  const warmPromise = getSourcingOffers({ productName: 'AFR Box', referenceLow: 40 });
  let updatedResult = null;
  const interim = await getSourcingOffers({
    productName: 'AFR Box',
    referenceLow: 40,
    softDeadlineMs: 70,
    onUpdate: (res) => { updatedResult = res; },
  });

  assert.equal(interim.partial, true);
  assert.equal(interim.offers.length, 1);
  assert.equal(interim.offers[0].landedPrice, 35);

  await warmPromise;
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(updatedResult, 'onUpdate should fire when slower stores settle');
  assert.equal(updatedResult.partial, false);
  assert.equal(updatedResult.offers[0].landedPrice, 28);
  assert.equal(updatedResult.offers[1].landedPrice, 35);
  assert.equal(badCalls, 1);

  // Trigger a second failure on bad.example to cross STORE_FAILURE_THRESHOLD = 2
  await getSourcingOffers({ productName: 'AFR Box Two', referenceLow: 40 });
  assert.equal(badCalls, 2);

  // Third product should skip bad.example due to cooldown
  const third = await getSourcingOffers({ productName: 'AFR Box Three', referenceLow: 40 });
  assert.equal(badCalls, 2, 'bad.example should be skipped during cooldown');
  assert.equal(third.failedStores.includes('Bad Shop'), true);

  // forceRefresh bypasses cooldown
  await getSourcingOffers({ productName: 'AFR Box Three', referenceLow: 40, forceRefresh: true });
  assert.equal(badCalls, 3, 'forceRefresh should bypass store cooldown');
});

test('streamComparison emits Stage 1 -> Stage 2 -> Stage 3, handles not_sealed, and ignores disconnected ports', async () => {
  const mockStorage = createMockChromeStorage();
  globalThis.chrome = { storage: mockStorage.storage };
  resetCachesForTesting();

  const origFetch = globalThis.fetch;
  let sealedFlag = true;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('manapool.com/api/v1/prices/sealed')) {
      return makeJsonResponse({
        meta: { as_of: '2026-12-31T00:00:00Z' },
        data: [
          {
            product_id: 'mp-1',
            tcgplayer_product_id: 238746,
            set_code: 'AFR',
            name: 'AFR Collector Booster Pack',
            language_id: 'EN',
            low_price: 3998,
            price_market: 4200,
            available_quantity: 5,
            url: 'https://manapool.com/sealed/afr/collector-booster-pack',
          },
        ],
      });
    }
    if (u.includes('/details')) {
      return makeJsonResponse({
        productId: 238746,
        productName: 'AFR Collector Booster Pack',
        setCode: 'AFR',
        sealed: sealedFlag,
        lowestPriceWithShipping: 42.99,
      });
    }
    if (u.includes('/listings')) {
      return makeJsonResponse({
        results: [{ totalResults: 1, results: [{ price: 38.5, shippingPrice: 4.49, quantity: 3, verifiedSeller: true, condition: 'Unopened', printing: 'Normal', sellerName: 'S1' }] }],
      });
    }
    if (u.includes('/latestsales')) {
      return makeJsonResponse({ data: [{ purchasePrice: 42, shippingPrice: 0, quantity: 1, orderDate: '2026-12-30T00:00:00Z', condition: 'Unopened', variant: 'Normal', language: 'English' }] });
    }
    if (u.includes('__data.json')) {
      return new Response(JSON.stringify({ type: 'data', nodes: [{ type: 'data', data: [{ product: 1, listings: 2 }, { id: 'uuid-1', name: 'AFR Pack' }, []] }] }), { status: 200 });
    }
    if (u.includes('store.tcgplayer.com/admin/product/manage/')) {
      return new Response('<html><body>login</body></html>', { status: 200 });
    }
    return makeJsonResponse({});
  };

  try {
    // TCGplayer streaming
    const stages = [];
    const port = { postMessage(msg) { stages.push(msg); } };
    await streamComparison('https://www.tcgplayer.com/product/238746/afr-pack', false, {
      port,
      requestId: 7,
      prefetchPhase2: false,
    });
    assert.equal(stages.some((m) => m.stage === 1 && m.requestId === 7 && m.result?.depthPending === true), true);
    assert.equal(stages.some((m) => m.stage === 2 && m.requestId === 7 && m.result?.depthPending === false), true);
    assert.equal(stages.filter((m) => m.stage === 3 && m.requestId === 7).length, 1);

    // Mana Pool streaming
    const mpStages = [];
    await streamComparison('https://manapool.com/sealed/afr/collector-booster-pack', true, {
      port: { postMessage(msg) { mpStages.push(msg); } },
      requestId: 8,
      prefetchPhase2: false,
    });
    assert.equal(mpStages[0].stage, 1);
    assert.equal(mpStages[0].result.depthPending, true);
    assert.equal(mpStages.some((m) => m.stage === 2 && m.result?.depthPending === false), true);

    // Non-sealed product emits complete not_sealed
    sealedFlag = false;
    resetCachesForTesting();
    const nsStages = [];
    await streamComparison('https://www.tcgplayer.com/product/238746/single-card', true, {
      port: { postMessage(msg) { nsStages.push(msg); } },
      requestId: 9,
      prefetchPhase2: false,
    });
    assert.equal(nsStages.some((m) => m.stage === 'complete' && m.result?.status === 'not_sealed'), true);

    // Disconnected port never throws
    sealedFlag = true;
    await assert.doesNotReject(() =>
      streamComparison('https://www.tcgplayer.com/product/238746/afr-pack', false, {
        port: { postMessage() { throw new Error('Port closed'); } },
        requestId: 10,
        prefetchPhase2: false,
      })
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('prewarmCatalogs warms Mana Pool and Card Kingdom and uses ETag 304 on stale wakeup', async () => {
  const mockStorage = createMockChromeStorage();
  globalThis.chrome = { storage: mockStorage.storage };
  resetCachesForTesting();

  const origFetch = globalThis.fetch;
  let mp304 = 0;
  let ck304 = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const inm = init?.headers?.['If-None-Match'];
    if (u.includes('manapool.com/api/v1/prices/sealed')) {
      if (inm === '"mp-v1"') {
        mp304 += 1;
        return makeJsonResponse(null, { status: 304, headers: { etag: '"mp-v1"' } });
      }
      return makeJsonResponse({ meta: { as_of: '2026-12-31T00:00:00Z' }, data: [{ product_id: '1', tcgplayer_product_id: 238746, url: 'https://manapool.com/sealed/afr/pack', name: 'AFR Pack' }] }, { headers: { etag: '"mp-v1"' } });
    }
    if (u.includes('api.cardkingdom.com/api/sealed_pricelist')) {
      if (inm === '"ck-v1"') {
        ck304 += 1;
        return makeJsonResponse(null, { status: 304, headers: { etag: '"ck-v1"' } });
      }
      return makeJsonResponse({ meta: {}, data: [{ id: 1, name: 'AFR Pack', url: 'afr/pack', price_retail: '39.99', qty_retail: 2 }] }, { headers: { etag: '"ck-v1"' } });
    }
    return makeJsonResponse({});
  };

  try {
    await prewarmCatalogs();
    assert.ok(mockStorage.store.mpSealedCatalog?.etag === '"mp-v1"');
    assert.ok(mockStorage.store.ckSealedCatalog?.etag === '"ck-v1"');

    // Simulate TTL expiry + cold worker wakeup
    mockStorage.store.mpSealedCatalog.fetchedAt = 0;
    mockStorage.store.ckSealedCatalog.fetchedAt = 0;
    resetMemoryCachesOnlyForTesting();

    await prewarmCatalogs();
    assert.equal(mp304, 1);
    assert.equal(ck304, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('prefetchProductCore warms details and depth only and never calls sourcing, SerpApi, inventory, or history', async () => {
  const mockStorage = createMockChromeStorage();
  globalThis.chrome = { storage: mockStorage.storage };
  resetCachesForTesting();

  const origFetch = globalThis.fetch;
  const hitUrls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    hitUrls.push(u);
    if (u.includes('manapool.com/api/v1/prices/sealed')) {
      return makeJsonResponse({
        meta: { as_of: '2026-12-31T00:00:00Z' },
        data: [{ product_id: 'mp-1', tcgplayer_product_id: 238746, set_code: 'AFR', name: 'AFR Pack', language_id: 'EN', low_price: 3998, url: 'https://manapool.com/sealed/afr/collector-booster-pack' }],
      });
    }
    if (u.includes('/details')) {
      return makeJsonResponse({ results: [{ productId: 238746, productName: 'AFR Pack', setCode: 'AFR', sealed: true }] });
    }
    if (u.includes('/listings')) {
      return makeJsonResponse({ results: [{ totalResults: 0, results: [] }] });
    }
    if (u.includes('/latestsales')) {
      return makeJsonResponse({ data: [] });
    }
    if (u.includes('__data.json')) {
      return new Response(JSON.stringify({ type: 'data', nodes: [{ type: 'data', data: [{ product: 1, listings: 2 }, { id: 'uuid-1', name: 'AFR Pack' }, []] }] }), { status: 200 });
    }
    return makeJsonResponse({});
  };

  try {
    const res = await prefetchProductCore('https://www.tcgplayer.com/product/238746/afr-pack');
    assert.deepEqual(res, { prefetched: true, site: 'tcgplayer' });
    assert.equal(hitUrls.some((u) => u.includes('/details')), true);
    assert.equal(hitUrls.some((u) => u.includes('/listings')), true);
    assert.equal(hitUrls.some((u) => u.includes('__data.json')), true);
    assert.equal(hitUrls.some((u) => u.includes('serpapi.com')), false, 'must never call SerpApi');
    assert.equal(hitUrls.some((u) => u.includes('/search/suggest.json')), false, 'must never call sourcing stores');
    assert.equal(hitUrls.some((u) => u.includes('store.tcgplayer.com/admin/product/manage/')), false, 'must never call seller inventory');
    assert.equal(hitUrls.some((u) => u.includes('infinite-api.tcgplayer.com/price/history/')), false, 'must never call history');
  } finally {
    globalThis.fetch = origFetch;
  }
});







