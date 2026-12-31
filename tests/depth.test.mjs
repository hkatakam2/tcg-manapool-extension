import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDepthBands,
  buildDepthBandsForRanges,
  calcManaPoolSealedShipping,
  calcManaPoolSealedTotal,
  unflattenSvelteKitData,
  parseManaPoolDepthPayload,
  parseManaPoolPageData,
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
  // US < $60 adds $9.99; CA ($41.50) adds $19.99 = $61.49 and sorts last!
  // Sorted landed: [49.97 x2, 49.99 x3, 51.99 x4, 52.99 x2, 53.99 x1, 61.49 x1]
  assert.equal(parsed.lowPrice, 49.97);
  assert.equal(parsed.lowestBasePrice, 39.98);
  assert.equal(parsed.lowestTotalPrice, 49.97);
  assert.equal(parsed.lowestTotalBasePrice, 39.98);
  assert.equal(parsed.lowestTotalShipping, 9.99);
  assert.equal(parsed.lowestTotalCountry, 'US');
  assert.equal(parsed.medianPrice, 52.49); // middle of [49.97, 49.99, 51.99, 52.99, 53.99, 61.49]
  assert.equal(parsed.fifthUnitPrice, 49.99); // qty 2 at 49.97 + qty 3 at 49.99 => 5
  assert.equal(parsed.topListings.length, 5);
  assert.equal(parsed.bands.length, 5);
  assert.equal(parsed.topListings[0].price, 39.98);
  assert.equal(parsed.topListings[0].shippingPrice, 9.99);
  assert.equal(parsed.topListings[0].landedPrice, 49.97);
  assert.equal(parsed.topListings[0].cumulativeQty, 2);
  assert.equal(parsed.topListings[1].price, 40);
  assert.equal(parsed.topListings[1].landedPrice, 49.99);
  assert.equal(parsed.topListings[1].cumulativeQty, 5);
  assert.equal(parsed.topListings[4].country, 'US');
  assert.equal(parsed.topListings[4].landedPrice, 53.99);
});

test('calcManaPoolSealedShipping and calcManaPoolSealedTotal apply US and CA rules', () => {
  // US domestic: < $60 -> $9.99; >= $60 -> $0
  assert.equal(calcManaPoolSealedShipping(59.99, 'US'), 9.99);
  assert.equal(calcManaPoolSealedShipping(60, 'US'), 0);
  assert.equal(calcManaPoolSealedShipping(120, 'us'), 0);
  assert.equal(calcManaPoolSealedShipping(40), 9.99);

  // CA to US: < $200 -> $19.99; >= $200 -> $0
  assert.equal(calcManaPoolSealedShipping(199.99, 'CA'), 19.99);
  assert.equal(calcManaPoolSealedShipping(200, 'CA'), 0);
  assert.equal(calcManaPoolSealedShipping(250, 'ca'), 0);

  // Invalid / zero / negative
  assert.equal(calcManaPoolSealedShipping(0, 'US'), 0);
  assert.equal(calcManaPoolSealedShipping(-10, 'US'), 0);
  assert.equal(calcManaPoolSealedShipping(NaN, 'US'), 0);

  assert.deepEqual(calcManaPoolSealedTotal(40, 'US'), {
    basePrice: 40,
    shippingPrice: 9.99,
    landedPrice: 49.99,
    country: 'US',
  });
  assert.deepEqual(calcManaPoolSealedTotal(60, 'US'), {
    basePrice: 60,
    shippingPrice: 0,
    landedPrice: 60,
    country: 'US',
  });
  assert.deepEqual(calcManaPoolSealedTotal(100, 'CA'), {
    basePrice: 100,
    shippingPrice: 19.99,
    landedPrice: 119.99,
    country: 'CA',
  });
  assert.equal(calcManaPoolSealedTotal(0, 'US'), null);
  assert.equal(calcManaPoolSealedTotal(null, 'US'), null);
});

test('parseManaPoolDepthPayload handles $60 threshold crossover where higher base wins on total price', () => {
  const payload = JSON.stringify({
    type: 'data',
    nodes: [
      {
        type: 'data',
        data: [
          { listings: 1 },
          [2, 5],
          // $55.00 US -> $64.99 landed
          { priceCents: 3, quantityAvailable: 4, sellerId: 8, country: 9, product: 10 },
          5500,
          2,
          // $60.00 US -> $60.00 landed (free shipping!)
          { priceCents: 6, quantityAvailable: 7, sellerId: 11, country: 9, product: 10 },
          6000,
          3,
          's1',
          'US',
          { languageId: 12 },
          's2',
          'EN',
        ],
      },
    ],
  });

  const parsed = parseManaPoolDepthPayload(payload);
  assert.ok(parsed);
  assert.equal(parsed.lowestBasePrice, 55);
  assert.equal(parsed.lowestTotalPrice, 60);
  assert.equal(parsed.lowestTotalBasePrice, 60);
  assert.equal(parsed.lowestTotalShipping, 0);
  assert.equal(parsed.lowestTotalCountry, 'US');
  assert.equal(parsed.topListings[0].price, 60);
  assert.equal(parsed.topListings[0].landedPrice, 60);
  assert.equal(parsed.topListings[1].price, 55);
  assert.equal(parsed.topListings[1].landedPrice, 64.99);
  assert.equal(parsed.bands[0].minPrice, 60);
  assert.equal(parsed.bands[0].quantity, 3);
  assert.equal(parsed.bands[2].quantity, 2); // 64.99 is +8.3% above 60.00 -> +5-10% band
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

test('normalizeManaPoolRecentSales converts cents, applies US sealed shipping, and caps recentSales and stats window at 10', () => {
  const raw = [
    // qty 1 @ $39.98 (< $60) -> +$9.99 ship = $49.97/ea
    { id: '1', created_at: '2026-12-29T00:00:00+00:00', price: 3998, quantity: 1, language_id: 'EN' },
    // qty 4 @ $39.98 ($159.92 >= $60) -> $0 ship = $39.98/ea
    { id: '2', created_at: '2026-12-26T00:00:00+00:00', price: 3998, quantity: 4, language_id: 'EN' },
    // qty 1 @ $43.50 (< $60) -> +$9.99 ship = $53.49/ea
    { id: '3', created_at: '2026-12-25T00:00:00+00:00', price: 4350, quantity: 1, language_id: 'EN' },
    // qty 1 @ $39.98 (< $60) -> +$9.99 ship = $49.97/ea
    { id: '4', created_at: '2026-12-20T00:00:00+00:00', price: 3998, quantity: 1, language_id: 'EN' },
    // qty 1 @ $30.99 (< $60) -> +$9.99 ship = $40.98/ea
    { id: '5', created_at: '2026-12-15T00:00:00+00:00', price: 3099, quantity: 1, language_id: 'EN' },
    // qty 2 @ $25.00 ($50.00 < $60) -> $9.99 order ship ($5.00/ea rounded) = $30.00/ea
    { id: '6', created_at: '2026-12-10T00:00:00+00:00', price: 2500, quantity: 2, language_id: 'EN' },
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
  assert.equal(out.lastSalePrice, 49.97);
  assert.equal(out.lastSaleDate, '2026-12-29T00:00:00+00:00');
  assert.equal(out.minLandedPrice, 30);
  assert.equal(out.maxLandedPrice, 53.49);
  // Item total: 39.98*6 + 43.50 + 30.99 + 50.00 + 40 + 41 + 42 + 39 = 526.37
  // Shipping total: 9.99 * 9 orders = 89.91
  // Weighted avg: (526.37 + 89.91) / 14 = 616.28 / 14 = 44.02
  assert.equal(out.avgLandedPrice, 44.02);
  assert.equal(out.recentSales.length, 10);
  assert.equal(out.recentSales[0].price, 39.98);
  assert.equal(out.recentSales[0].orderShipping, 9.99);
  assert.equal(out.recentSales[0].shippingPerUnit, 9.99);
  assert.equal(out.recentSales[0].landedPrice, 49.97);
  assert.equal(out.recentSales[0].languageId, 'EN');
  // Multi-unit order hitting >= $60 gets free shipping
  assert.equal(out.recentSales[1].orderSubtotal, 159.92);
  assert.equal(out.recentSales[1].orderShipping, 0);
  assert.equal(out.recentSales[1].shippingPerUnit, 0);
  assert.equal(out.recentSales[1].landedPrice, 39.98);
});

test('normalizeManaPoolRecentSales enforces EN-only and handles invalid inputs', () => {
  const mixedLang = [
    { created_at: '2026-12-20T00:00:00+00:00', price: 500, quantity: 2, language_id: 'JP' },
    { created_at: '2026-12-19T00:00:00+00:00', price: 600, quantity: 1, language_id: 'EN' },
  ];
  const enOnly = normalizeManaPoolRecentSales(mixedLang);
  assert.ok(enOnly);
  assert.equal(enOnly.count, 1);
  assert.equal(enOnly.avgLandedPrice, 15.99); // $6.00 + $9.99 ship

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

test('parseManaPoolDepthPayload retains compact listings with landedPrice for external re-bucketing', () => {
  const payload = JSON.stringify({
    type: 'data',
    nodes: [
      {
        type: 'data',
        data: [
          { listings: 1 },
          [2, 5, 8],
          { priceCents: 3, quantityAvailable: 4, sellerId: 11, country: 12, product: 13 }, 18500, 3,
          { priceCents: 6, quantityAvailable: 7, sellerId: 14, country: 12, product: 13 }, 19500, 2,
          { priceCents: 9, quantityAvailable: 10, sellerId: 15, country: 12, product: 13 }, 5500, 1,
          's1', 'US', { languageId: 16 }, 's2', 's3', 'EN',
        ],
      },
    ],
  });

  const parsed = parseManaPoolDepthPayload(payload);
  assert.ok(parsed);
  assert.deepEqual(parsed.listings, [
    { price: 55, shippingPrice: 9.99, landedPrice: 64.99, quantity: 1, sellerId: 's3', country: 'US' },
    { price: 185, shippingPrice: 0, landedPrice: 185, quantity: 3, sellerId: 's1', country: 'US' },
    { price: 195, shippingPrice: 0, landedPrice: 195, quantity: 2, sellerId: 's2', country: 'US' },
  ]);
  assert.equal(parsed.bands.length, 5);
});

test('buildDepthBandsForRanges buckets into TCG bands and prepends < Low when cheaper listings exist', () => {
  const tcgBands = buildDepthBands(
    [
      { landedPrice: 200.0, quantity: 2 },
      { landedPrice: 201.5, quantity: 3 },
      { landedPrice: 208.0, quantity: 4 },
      { landedPrice: 215.0, quantity: 5 },
      { landedPrice: 235.0, quantity: 6 },
      { landedPrice: 260.0, quantity: 10 },
    ],
    'landedPrice'
  );

  const mpListings = [
    { landedPrice: 185.0, quantity: 3 }, // < Low
    { landedPrice: 195.0, quantity: 2 }, // < Low
    { landedPrice: 201.0, quantity: 4 }, // At Low (200.00..202.00)
    { landedPrice: 212.0, quantity: 2 }, // +5-10% (210.01..220.00)
    { landedPrice: 230.0, quantity: 5 }, // +10-20% (220.01..240.00)
  ];

  const aligned = buildDepthBandsForRanges(mpListings, 'landedPrice', tcgBands);
  assert.equal(aligned.length, 6);
  assert.deepEqual(
    aligned.map((b) => ({
      key: b.key,
      label: b.label,
      min: b.minPrice,
      max: b.maxPrice,
      qty: b.quantity,
      lst: b.listingCount,
      cum: b.cumulativeQty,
    })),
    [
      { key: 'below_low', label: '< Low', min: null, max: 199.99, qty: 5, lst: 2, cum: 5 },
      { key: 'at_low', label: 'At Low', min: 200, max: 202, qty: 4, lst: 1, cum: 9 },
      { key: 'plus_5', label: '+1–5%', min: 202.01, max: 210, qty: 0, lst: 0, cum: 9 },
      { key: 'plus_10', label: '+5–10%', min: 210.01, max: 220, qty: 2, lst: 1, cum: 11 },
      { key: 'plus_20', label: '+10–20%', min: 220.01, max: 240, qty: 5, lst: 1, cum: 16 },
      { key: 'over_20', label: '+20%+', min: 240.01, max: null, qty: 0, lst: 0, cum: 16 },
    ]
  );
});

test('buildDepthBandsForRanges omits < Low when no listing is below reference floor and handles boundaries', () => {
  const refBands = buildDepthBands([{ landedPrice: 100, quantity: 1 }], 'landedPrice');
  const listings = [
    { landedPrice: 100.0, quantity: 2 },   // Exact refLow -> At Low (not < Low)
    { landedPrice: 101.0, quantity: 1 },   // Exact c1 maxPrice -> At Low
    { landedPrice: 105.0, quantity: 3 },   // Exact c5 maxPrice -> +1-5%
    { landedPrice: 120.01, quantity: 4 },  // Over c20 -> +20%+
    { landedPrice: 0, quantity: 10 },      // Invalid price -> ignored
    { landedPrice: 50, quantity: 0 },      // Zero qty -> ignored
  ];

  const aligned = buildDepthBandsForRanges(listings, 'landedPrice', refBands);
  assert.equal(aligned.length, 5);
  assert.equal(aligned[0].key, 'at_low');
  assert.equal(aligned[0].quantity, 3);
  assert.equal(aligned[1].quantity, 3);
  assert.equal(aligned[2].quantity, 0);
  assert.equal(aligned[3].quantity, 0);
  assert.equal(aligned[4].quantity, 4);
  assert.equal(aligned[4].cumulativeQty, 10);

  // Edge cases
  assert.deepEqual(buildDepthBandsForRanges(listings, 'landedPrice', []), []);
  assert.deepEqual(buildDepthBandsForRanges(listings, 'landedPrice', [{ minPrice: 0, maxPrice: 10 }]), []);
  const emptyAligned = buildDepthBandsForRanges([], 'landedPrice', refBands);
  assert.equal(emptyAligned.length, 5);
  assert.equal(emptyAligned[4].cumulativeQty, 0);
});

test('normalizeTcgplayerListings filters out malformed price <= 0 rows so depth bands still render', () => {
  const raw = {
    results: [
      {
        totalResults: 4,
        results: [
          { price: 0, shippingPrice: 0, quantity: 1, listingType: 'standard' },
          { price: -5, shippingPrice: 0, quantity: 1, listingType: 'standard' },
          { price: 42.0, shippingPrice: 0, quantity: 5, listingType: 'standard' },
          { price: 45.0, shippingPrice: 0, quantity: 3, listingType: 'standard' },
        ],
      },
    ],
  };

  const out = normalizeTcgplayerListings(raw);
  assert.ok(out);
  assert.equal(out.fetchedListings, 2);
  assert.equal(out.lowestTotalPrice, 42);
  assert.equal(out.totalQuantity, 8);
  assert.equal(out.bands.length, 5);
  assert.equal(out.bands[0].quantity, 5);
});

test('parseManaPoolPageData returns both depth and sealedMtgjsonId in one pass', () => {
  const productOnly = JSON.stringify({
    type: 'data',
    nodes: [
      {
        type: 'data',
        data: [{ product: 1, listings: 2 }, { id: 3 }, [], '4278c6c0-f7ca-5c8b-abfc-5a4537315a22'],
      },
    ],
  });
  const parsedEmpty = parseManaPoolPageData(productOnly);
  assert.equal(parsedEmpty.depth, null);
  assert.equal(parsedEmpty.sealedMtgjsonId, '4278c6c0-f7ca-5c8b-abfc-5a4537315a22');

  const withListing = JSON.stringify({
    type: 'data',
    nodes: [
      {
        type: 'data',
        data: [
          { product: 1, listings: 2 },
          { id: 3 },
          [4],
          '4278c6c0-f7ca-5c8b-abfc-5a4537315a22',
          { priceCents: 5, quantityAvailable: 6, sellerId: 7, country: 8, product: 9 },
          3998,
          2,
          's1',
          'US',
          { languageId: 10 },
          'EN',
        ],
      },
    ],
  });
  const parsedFull = parseManaPoolPageData(withListing);
  assert.ok(parsedFull.depth);
  assert.equal(parsedFull.sealedMtgjsonId, '4278c6c0-f7ca-5c8b-abfc-5a4537315a22');
  assert.equal(parsedFull.depth.lowestTotalPrice, 49.97);
  assert.equal(parsedFull.depth.listings[0].sellerId, 's1');
  assert.equal(parsedFull.depth.listings[0].country, 'US');
});



