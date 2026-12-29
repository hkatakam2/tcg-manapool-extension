import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDepthBands,
  unflattenSvelteKitData,
  parseManaPoolDepthPayload,
  parseManaPoolSealedId,
  normalizeManaPoolRecentSales,
  normalizeTcgplayerListings,
  normalizeTcgplayerLatestSales,
} from '../lib/depth.js';

test('unflattenSvelteKitData resolves nested objects, arrays, Date, Promise, and sentinels', () => {
  const data = [
    { name: 1, releaseDate: 2, pending: 3, missing: -1, items: 4 },
    'AFR Collector Booster Pack',
    ['Date', '2021-07-23T00:00:00.000Z'],
    ['Promise', 5],
    [6, 7],
    'ignored',
    'a',
    'b',
  ];

  const result = unflattenSvelteKitData(data);
  assert.equal(result.name, 'AFR Collector Booster Pack');
  assert.equal(result.releaseDate, '2021-07-23T00:00:00.000Z');
  assert.equal(result.pending, null);
  assert.equal(result.missing, null);
  assert.deepEqual(result.items, ['a', 'b']);
});

test('unflattenSvelteKitData handles circular references and invalid input', () => {
  assert.equal(unflattenSvelteKitData(null), null);
  assert.equal(unflattenSvelteKitData([]), null);

  const cyclic = [{ self: 0, label: 1 }, 'root'];
  const out = unflattenSvelteKitData(cyclic);
  assert.equal(out.label, 'root');
  assert.equal(out.self, out);
});

test('parseManaPoolDepthPayload parses NDJSON SvelteKit stream, filters EN, sorts, and computes depth', () => {
  const line0 = JSON.stringify({
    type: 'data',
    nodes: [
      { type: 'data', data: [{ session: -1 }] },
      null,
      {
        type: 'data',
        data: [
          { listings: 1 },
          [2, 5, 8, 11, 14, 17, 20],
          // listing 0: EN $40.00 x 3, seller A
          { priceCents: 3, quantityAvailable: 4, sellerId: 21, country: 22, product: 23 },
          4000,
          3,
          // listing 1: JP $35.00 x 2 (should be filtered out because EN exists)
          { priceCents: 6, quantityAvailable: 7, sellerId: 24, country: 25, product: 26 },
          3500,
          2,
          // listing 2: EN $39.98 x 2, seller A (same seller as listing 0)
          { priceCents: 9, quantityAvailable: 10, sellerId: 21, country: 22, product: 23 },
          3998,
          2,
          // listing 3: EN $41.50 x 1, seller B
          { priceCents: 12, quantityAvailable: 13, sellerId: 27, country: 28, product: 23 },
          4150,
          1,
          // listing 4: EN $42.00 x 4, seller C
          { priceCents: 15, quantityAvailable: 16, sellerId: 29, country: 22, product: 23 },
          4200,
          4,
          // listing 5: EN $43.00 x 2, seller D
          { priceCents: 18, quantityAvailable: 19, sellerId: 30, country: 22, product: 23 },
          4300,
          2,
          // listing 6: EN $44.00 x 1, seller E (beyond top 5)
          { priceCents: 31, quantityAvailable: 32, sellerId: 33, country: 22, product: 23 },
          'seller-a',
          'US',
          { languageId: 34 },
          'seller-jp',
          'JP',
          { languageId: 35 },
          'seller-b',
          'CA',
          'seller-c',
          'seller-d',
          4400,
          1,
          'seller-e',
          'EN',
          'JP',
        ],
      },
    ],
  });
  const line1 = JSON.stringify({ type: 'chunk', id: 1, data: [['Map']] });

  const parsed = parseManaPoolDepthPayload(`${line0}\n${line1}\n`);
  assert.ok(parsed);
  assert.equal(parsed.totalListings, 6);
  assert.equal(parsed.sellerCount, 5); // seller-a appears twice
  assert.equal(parsed.totalQuantity, 13);
  assert.equal(parsed.lowPrice, 39.98);
  assert.equal(parsed.medianPrice, 41.75); // middle of [39.98, 40, 41.5, 42, 43, 44]
  assert.equal(parsed.fifthUnitPrice, 40); // qty 2 at 39.98 + qty 3 at 40.00 => 5
  assert.equal(parsed.topListings.length, 5);
  assert.equal(parsed.bands.length, 5);
  assert.equal(parsed.topListings[0].price, 39.98);
  assert.equal(parsed.topListings[0].cumulativeQty, 2);
  assert.equal(parsed.topListings[1].price, 40);
  assert.equal(parsed.topListings[1].cumulativeQty, 5);
  assert.equal(parsed.topListings[2].country, 'CA');
});

test('parseManaPoolDepthPayload enforces EN-only listings and handles bad input', () => {
  assert.equal(parseManaPoolDepthPayload(''), null);
  assert.equal(parseManaPoolDepthPayload('not-json'), null);
  assert.equal(parseManaPoolDepthPayload(JSON.stringify({ type: 'data', nodes: [] })), null);

  const jpOnly = JSON.stringify({
    type: 'data',
    nodes: [
      {
        type: 'data',
        data: [
          { listings: 1 },
          [2],
          { priceCents: 3, quantityAvailable: 4, sellerId: 5, country: 6, product: 7 },
          5500,
          2,
          's1',
          'JP',
          { languageId: 8 },
          'JP',
        ],
      },
    ],
  });
  assert.equal(parseManaPoolDepthPayload(jpOnly), null);
});

test('normalizeTcgplayerListings sorts by landed price, computes verifiedFloor and fifthUnitPrice', () => {
  const raw = {
    results: [
      {
        totalResults: 13,
        results: [
          {
            price: 40,
            shippingPrice: 3.99,
            quantity: 3,
            sellerName: 'Shop C',
            sellerRating: 99.9,
            goldSeller: true,
            verifiedSeller: false,
            directSeller: false,
          },
          {
            price: 41.95,
            shippingPrice: 1.0,
            quantity: 2,
            sellerName: 'Shop B',
            sellerRating: 100,
            goldSeller: false,
            verifiedSeller: false,
            directSeller: false,
          },
          {
            price: 42.93,
            shippingPrice: 0,
            quantity: 1,
            sellerName: 'Shop A',
            sellerRating: 100,
            goldSeller: true,
            verifiedSeller: true,
            directSeller: true,
          },
        ],
      },
    ],
  };

  const out = normalizeTcgplayerListings(raw);
  assert.ok(out);
  assert.equal(out.totalListings, 13);
  assert.equal(out.topDepthQty, 6);
  assert.equal(out.topListings[0].landedPrice, 42.93);
  assert.equal(out.topListings[0].cumulativeQty, 1);
  assert.equal(out.topListings[1].landedPrice, 42.95);
  assert.equal(out.topListings[1].cumulativeQty, 3);
  assert.equal(out.topListings[2].landedPrice, 43.99);
  assert.equal(out.topListings[2].cumulativeQty, 6);
  assert.equal(out.verifiedFloor, 42.93);
  assert.equal(out.fifthUnitPrice, 43.99);
  assert.equal(out.fetchedListings, 3);
  assert.equal(out.totalQuantity, 6);
  assert.equal(out.isPartial, true);
  assert.equal(out.lowPrice, 42.93);
  assert.equal(out.lowestBasePrice, 40);
  assert.equal(out.lowestTotalPrice, 42.93);
  assert.equal(out.bands.length, 5);
  assert.equal(out.bands[0].quantity, 3); // 42.93 x1 + 42.95 x2 <= 43.36
  assert.equal(out.bands[1].quantity, 3); // 43.99 x3 in (43.37..45.08)
  assert.equal(out.bands[4].cumulativeQty, 6);

  assert.equal(normalizeTcgplayerListings(null), null);
  assert.equal(normalizeTcgplayerListings({ results: [{ results: [] }] }), null);
});

test('buildDepthBands groups sorted listings into exact percentage bands with empty bands and cumulative totals', () => {
  assert.deepEqual(buildDepthBands([], 'price'), []);
  assert.deepEqual(buildDepthBands([{ price: 0, quantity: 1 }], 'price'), []);

  // low = 40.00 -> c1 = 40.40, c5 = 42.00, c10 = 44.00, c20 = 48.00
  const listings = [
    { price: 40.0, quantity: 2 },   // At Low
    { price: 40.4, quantity: 1 },   // At Low (exact c1 boundary)
    { price: 42.0, quantity: 3 },   // +1-5% (exact c5 boundary)
    { price: 45.0, quantity: 4 },   // +10-20% (leaves +5-10% empty)
    { price: 48.0, quantity: 1 },   // +10-20% (exact c20 boundary)
    { price: 48.01, quantity: 5 },  // +20%+
  ];

  const bands = buildDepthBands(listings, 'price');
  assert.equal(bands.length, 5);
  assert.deepEqual(
    bands.map((b) => ({ label: b.label, qty: b.quantity, lst: b.listingCount, cum: b.cumulativeQty })),
    [
      { label: 'At Low', qty: 3, lst: 2, cum: 3 },
      { label: '+1–5%', qty: 3, lst: 1, cum: 6 },
      { label: '+5–10%', qty: 0, lst: 0, cum: 6 },
      { label: '+10–20%', qty: 5, lst: 2, cum: 11 },
      { label: '+20%+', qty: 5, lst: 1, cum: 16 },
    ]
  );
  assert.equal(bands[0].minPrice, 40);
  assert.equal(bands[0].maxPrice, 40.4);
  assert.equal(bands[4].minPrice, 48.01);
  assert.equal(bands[4].maxPrice, null);
});

test('normalizeTcgplayerLatestSales caps recentSales and stats window at 10', () => {
  const raw = {
    data: [
      { purchasePrice: 42.93, shippingPrice: 0, quantity: 2, orderDate: '2026-12-28T18:55:36Z' },
      { purchasePrice: 40.0, shippingPrice: 3.99, quantity: 1, orderDate: '2026-12-27T17:00:00Z' },
      { purchasePrice: 41.0, shippingPrice: 0, quantity: 1, orderDate: '2026-12-26T17:00:00Z' },
      { purchasePrice: 42.0, shippingPrice: 0, quantity: 1, orderDate: '2026-12-25T17:00:00Z' },
      { purchasePrice: 43.0, shippingPrice: 0, quantity: 1, orderDate: '2026-12-24T17:00:00Z' },
      { purchasePrice: 44.0, shippingPrice: 0, quantity: 1, orderDate: '2026-12-23T17:00:00Z' },
      { purchasePrice: 45.0, shippingPrice: 0, quantity: 1, orderDate: '2026-12-22T17:00:00Z' },
      { purchasePrice: 46.0, shippingPrice: 0, quantity: 1, orderDate: '2026-12-21T17:00:00Z' },
      { purchasePrice: 47.0, shippingPrice: 0, quantity: 1, orderDate: '2026-12-20T17:00:00Z' },
      { purchasePrice: 48.0, shippingPrice: 0, quantity: 1, orderDate: '2026-12-19T17:00:00Z' },
      // Outliers beyond the 10-row cap must not affect summary stats
      { purchasePrice: 99.0, shippingPrice: 0, quantity: 5, orderDate: '2026-12-18T17:00:00Z' },
      { purchasePrice: 10.0, shippingPrice: 0, quantity: 5, orderDate: '2026-12-17T17:00:00Z' },
    ],
  };

  const out = normalizeTcgplayerLatestSales(raw);
  assert.ok(out);
  assert.equal(out.count, 10);
  assert.equal(out.totalUnitsSold, 11);
  assert.equal(out.lastSalePrice, 42.93);
  assert.equal(out.minLandedPrice, 41);
  assert.equal(out.maxLandedPrice, 48);
  // (42.93*2 + 43.99 + 41 + 42 + 43 + 44 + 45 + 46 + 47 + 48) / 11 = 485.85 / 11 = 44.1682 -> 44.17
  assert.equal(out.avgLandedPrice, 44.17);
  assert.equal(out.recentSales.length, 10);

  assert.equal(normalizeTcgplayerLatestSales({ data: [] }), null);
  assert.equal(normalizeTcgplayerLatestSales(null), null);
});

test('normalizeTcgplayerListings excludes custom/photo listings and returns null when all are photos', () => {
  const mixed = {
    results: [
      {
        totalResults: 5,
        results: [
          {
            price: 31.99,
            shippingPrice: 0,
            quantity: 1,
            listingType: 'custom',
            customData: { images: [] },
          },
          {
            price: 34.5,
            shippingPrice: 4.99,
            quantity: 1,
            listingType: 'standard',
            customData: { images: ['https://tcgplayer-cdn.tcgplayer.com/photo.jpg'] },
          },
          {
            price: 40.0,
            shippingPrice: 3.99,
            quantity: 3,
            listingType: 'standard',
            customData: { images: [] },
          },
          {
            price: 42.93,
            shippingPrice: 0,
            quantity: 1,
            listingType: 'standard',
            customData: { images: [] },
          },
        ],
      },
    ],
  };

  const out = normalizeTcgplayerListings(mixed);
  assert.ok(out);
  assert.equal(out.totalListings, 3); // 5 - 2 dropped photo listings
  assert.equal(out.fetchedListings, 2);
  assert.equal(out.totalQuantity, 4);
  assert.equal(out.lowPrice, 42.93);
  assert.equal(out.lowestTotalPrice, 42.93);
  assert.equal(out.lowestBasePrice, 40);
  assert.equal(out.topListings.length, 2);
  assert.equal(out.bands[0].minPrice, 42.93);

  const allPhotos = {
    results: [
      {
        totalResults: 2,
        results: [
          { price: 31.99, shippingPrice: 0, quantity: 1, listingType: 'custom' },
          {
            price: 34.5,
            shippingPrice: 0,
            quantity: 1,
            customData: { images: ['https://tcgplayer-cdn.tcgplayer.com/photo.jpg'] },
          },
        ],
      },
    ],
  };
  assert.equal(normalizeTcgplayerListings(allPhotos), null);
});

test('normalizeTcgplayerLatestSales excludes photo sales and returns null when all are photos', () => {
  const mixed = {
    data: [
      {
        purchasePrice: 33.0,
        shippingPrice: 0,
        quantity: 1,
        listingType: 'ListingWithPhotos',
        customListingId: '0',
        orderDate: '2026-12-28T19:00:00Z',
      },
      {
        purchasePrice: 35.0,
        shippingPrice: 2.0,
        quantity: 1,
        listingType: 'ListingWithoutPhotos',
        customListingId: 'eMldzzp2CHM1',
        orderDate: '2026-12-28T18:00:00Z',
      },
      {
        purchasePrice: 42.0,
        shippingPrice: 0,
        quantity: 2,
        listingType: 'ListingWithoutPhotos',
        customListingId: '0',
        orderDate: '2026-12-27T18:00:00Z',
      },
      {
        purchasePrice: 40.0,
        shippingPrice: 4.0,
        quantity: 1,
        listingType: 'ListingWithoutPhotos',
        customListingId: '0',
        orderDate: '2026-12-26T18:00:00Z',
      },
    ],
  };

  const out = normalizeTcgplayerLatestSales(mixed);
  assert.ok(out);
  assert.equal(out.count, 2);
  assert.equal(out.totalUnitsSold, 3);
  assert.equal(out.minLandedPrice, 42);
  assert.equal(out.maxLandedPrice, 44);
  // (42*2 + 44) / 3 = 128 / 3 = 42.6667 -> 42.67
  assert.equal(out.avgLandedPrice, 42.67);

  const allPhotos = {
    data: [
      {
        purchasePrice: 33.0,
        shippingPrice: 0,
        quantity: 1,
        listingType: 'ListingWithPhotos',
        customListingId: 'abc123',
        orderDate: '2026-12-28T19:00:00Z',
      },
    ],
  };
  assert.equal(normalizeTcgplayerLatestSales(allPhotos), null);
});

test('parseManaPoolSealedId extracts product.id and falls back to listing mtgjsonId', () => {
  assert.equal(parseManaPoolSealedId(''), null);
  assert.equal(parseManaPoolSealedId('not-json'), null);
  assert.equal(parseManaPoolSealedId(JSON.stringify({ type: 'data', nodes: [] })), null);

  const withProductOnly = JSON.stringify({
    type: 'data',
    nodes: [
      {
        type: 'data',
        data: [{ product: 1, listings: 2 }, { id: 3 }, [], '4278c6c0-f7ca-5c8b-abfc-5a4537315a22'],
      },
    ],
  });
  assert.equal(
    parseManaPoolSealedId(withProductOnly),
    '4278c6c0-f7ca-5c8b-abfc-5a4537315a22'
  );

  const fallbackListing = JSON.stringify({
    type: 'data',
    nodes: [
      {
        type: 'data',
        data: [
          { listings: 1 },
          [2],
          { priceCents: 3, quantityAvailable: 4, sellerId: 5, country: 6, product: 7 },
          599,
          2,
          's1',
          'US',
          { languageId: 8, mtgjsonId: 9 },
          'EN',
          'd5512a78-bb11-5566-a634-7c9e4fa91396',
        ],
      },
    ],
  });
  assert.equal(
    parseManaPoolSealedId(fallbackListing),
    'd5512a78-bb11-5566-a634-7c9e4fa91396'
  );

  const parsedDepth = parseManaPoolDepthPayload(fallbackListing);
  assert.ok(parsedDepth);
  assert.equal(parsedDepth.sealedMtgjsonId, 'd5512a78-bb11-5566-a634-7c9e4fa91396');
});

test('normalizeManaPoolRecentSales converts cents and caps recentSales and stats window at 10', () => {
  const raw = [
    { id: '1', created_at: '2026-12-29T00:00:00+00:00', price: 3998, quantity: 1, language_id: 'EN' },
    { id: '2', created_at: '2026-12-26T00:00:00+00:00', price: 3998, quantity: 4, language_id: 'EN' },
    { id: '3', created_at: '2026-12-25T00:00:00+00:00', price: 4350, quantity: 1, language_id: 'EN' },
    { id: '4', created_at: '2026-12-20T00:00:00+00:00', price: 3998, quantity: 1, language_id: 'EN' },
    { id: '5', created_at: '2026-12-15T00:00:00+00:00', price: 3099, quantity: 1, language_id: 'EN' },
    { id: '6', created_at: '2026-12-10T00:00:00+00:00', price: 3500, quantity: 2, language_id: 'EN' },
    { id: '7', created_at: '2026-12-09T00:00:00+00:00', price: 4000, quantity: 1, language_id: 'EN' },
    { id: '8', created_at: '2026-12-08T00:00:00+00:00', price: 4100, quantity: 1, language_id: 'EN' },
    { id: '9', created_at: '2026-12-07T00:00:00+00:00', price: 4200, quantity: 1, language_id: 'EN' },
    { id: '10', created_at: '2026-12-06T00:00:00+00:00', price: 3900, quantity: 1, language_id: 'EN' },
    // Outliers beyond the 10-row cap must not affect summary stats
    { id: '11', created_at: '2026-12-05T00:00:00+00:00', price: 9900, quantity: 5, language_id: 'EN' },
    { id: '12', created_at: '2026-12-04T00:00:00+00:00', price: 1000, quantity: 5, language_id: 'EN' },
  ];

  const out = normalizeManaPoolRecentSales(raw);
  assert.ok(out);
  assert.equal(out.count, 10);
  assert.equal(out.totalUnitsSold, 14);
  assert.equal(out.lastSalePrice, 39.98);
  assert.equal(out.lastSaleDate, '2026-12-29T00:00:00+00:00');
  assert.equal(out.minPrice, 30.99);
  assert.equal(out.maxPrice, 43.5);
  // (39.98*6 + 43.50 + 30.99 + 35.00*2 + 40 + 41 + 42 + 39) / 14 = 546.37 / 14 = 39.0264 -> 39.03
  assert.equal(out.avgPrice, 39.03);
  assert.equal(out.recentSales.length, 10);
  assert.equal(out.recentSales[0].price, 39.98);
  assert.equal(out.recentSales[0].languageId, 'EN');
});

test('normalizeManaPoolRecentSales enforces EN-only and handles invalid inputs', () => {
  const mixedLang = [
    { created_at: '2026-12-20T00:00:00+00:00', price: 500, quantity: 2, language_id: 'JP' },
    { created_at: '2026-12-19T00:00:00+00:00', price: 600, quantity: 1, language_id: 'EN' },
  ];
  const enOnly = normalizeManaPoolRecentSales(mixedLang);
  assert.ok(enOnly);
  assert.equal(enOnly.count, 1);
  assert.equal(enOnly.avgPrice, 6);

  const jpOnly = [
    { created_at: '2026-12-20T00:00:00+00:00', price: 525, quantity: 2, language_id: 'JP' },
  ];
  assert.equal(normalizeManaPoolRecentSales(jpOnly), null);

  const withInvalid = [
    null,
    { created_at: '2026-12-20T00:00:00+00:00', price: 0, quantity: 1, language_id: 'EN' },
    { created_at: '2026-12-20T00:00:00+00:00', price: -500, quantity: 1, language_id: 'EN' },
    { created_at: '2026-12-20T00:00:00+00:00', price: 599, quantity: 0, language_id: 'EN' },
    { created_at: '2026-12-20T00:00:00+00:00', price: '599', quantity: 1, language_id: 'EN' },
  ];
  assert.equal(normalizeManaPoolRecentSales(withInvalid), null);
  assert.equal(normalizeManaPoolRecentSales([]), null);
  assert.equal(normalizeManaPoolRecentSales(null), null);
});

