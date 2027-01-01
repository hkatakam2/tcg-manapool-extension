import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SHOPIFY_STORES,
  DEFAULT_CAD_TO_USD_RATE,
  normalizeStoreDomain,
  mergeStoreSettings,
  buildShopifySearchQuery,
  parseSealedProductSignature,
  matchesSealedProduct,
  estimateStoreShipping,
  normalizeShopifySuggestItem,
  sortAndAnnotateOffers,
  selectTopCheaperOffers,
} from '../lib/sourcing.js';

test('DEFAULT_SHOPIFY_STORES seeds all 11 confirmed Shopify portals', () => {
  assert.equal(DEFAULT_SHOPIFY_STORES.length, 11);
  const domains = DEFAULT_SHOPIFY_STORES.map((s) => s.domain);
  assert.ok(domains.includes('unpluggedgamestore.com'));
  assert.ok(domains.includes('hobbiesville.com'));
  assert.ok(domains.includes('boardtopiagames.com'));
  assert.ok(domains.includes('kollectkorner.com'));
  assert.ok(domains.includes('burbankcards.com'));
  const kollect = DEFAULT_SHOPIFY_STORES.find((s) => s.id === 'kollect-korner');
  assert.equal(kollect.freeShipThreshold, 75);
  const hobbiesville = DEFAULT_SHOPIFY_STORES.find((s) => s.id === 'hobbiesville');
  assert.equal(hobbiesville.currency, 'CAD');
});

test('normalizeStoreDomain strips protocol, www, paths, and rejects invalid values', () => {
  assert.equal(normalizeStoreDomain('https://www.ExampleLGS.com/collections/mtg?x=1'), 'examplelgs.com');
  assert.equal(normalizeStoreDomain('  ktgames.gg/  '), 'ktgames.gg');
  assert.equal(normalizeStoreDomain('not a domain'), null);
  assert.equal(normalizeStoreDomain('localhost'), null);
  assert.equal(normalizeStoreDomain(''), null);
});

test('mergeStoreSettings falls back to defaults and sanitizes saved/custom stores', () => {
  const defaults = mergeStoreSettings(null);
  assert.equal(defaults.length, 11);

  const custom = mergeStoreSettings([
    {
      id: 'kollect-korner',
      name: 'Kollect Korner',
      domain: 'https://www.kollectkorner.com/',
      enabled: false,
      freeShipThreshold: 100,
      flatShipping: 7.5,
      currency: 'USD',
    },
    {
      name: 'My Local Shop',
      domain: 'mylocalshop.com',
      freeShipThreshold: 120,
      flatShipping: 8.99,
    },
    // duplicate domain should be ignored
    {
      name: 'Duplicate Shop',
      domain: 'https://mylocalshop.com/shop',
    },
  ]);

  assert.equal(custom.length, 2);
  assert.equal(custom[0].domain, 'kollectkorner.com');
  assert.equal(custom[0].enabled, false);
  assert.equal(custom[0].freeShipThreshold, 100);
  assert.equal(custom[0].isCustom, false);
  assert.equal(custom[1].domain, 'mylocalshop.com');
  assert.equal(custom[1].isCustom, true);
});

test('buildShopifySearchQuery cleans MTG noise words and punctuation', () => {
  assert.equal(
    buildShopifySearchQuery('Magic: The Gathering - Foundations Play Booster Box'),
    'Foundations Play Booster Box'
  );
});

test('parseSealedProductSignature normalizes display to box and flags exclusions', () => {
  const sig = parseSealedProductSignature('MTG Foundations Play Booster Display (36 packs)');
  assert.equal(sig.productType, 'play_booster_box');
  assert.equal(sig.isCase, false);
  assert.equal(sig.isNonEnglish, false);
  assert.equal(sig.isExcluded, false);
  assert.ok(sig.coreTokens.includes('foundations'));

  assert.equal(parseSealedProductSignature('Foundations Play Booster Box - Japanese').isNonEnglish, true);
  assert.equal(parseSealedProductSignature('Foundations Play Booster Box Case (6ct)').isCase, true);
  assert.equal(parseSealedProductSignature('Foundations Empty Box (No Packs)').isExcluded, true);
});

test('matchesSealedProduct enforces exact product type, English, and excludes junk', () => {
  const target = 'Foundations - Play Booster Box';
  assert.equal(matchesSealedProduct(target, 'Magic: The Gathering Foundations Play Booster Display'), true);
  assert.equal(matchesSealedProduct(target, 'MTG Foundations Play Booster Box'), true);

  assert.equal(matchesSealedProduct(target, 'Foundations Collector Booster Box'), false);
  assert.equal(matchesSealedProduct(target, 'Foundations Play Booster Pack'), false);
  assert.equal(matchesSealedProduct(target, 'Foundations Bundle'), false);
  assert.equal(matchesSealedProduct(target, 'Foundations Play Booster Box Case'), false);
  assert.equal(matchesSealedProduct(target, 'Foundations Play Booster 6 Box Case'), false);

  assert.equal(matchesSealedProduct(target, 'Foundations Play Booster Box (Japanese)'), false);
  assert.equal(matchesSealedProduct(target, 'Foundations Play Booster Box Damaged'), false);
  assert.equal(matchesSealedProduct(target, 'Foundations Play Booster Mystery Repack'), false);
  assert.equal(matchesSealedProduct(target, 'Foundations Play Booster Sleeves'), false);

  assert.equal(matchesSealedProduct(target, 'Bloomburrow Play Booster Box'), false);

  assert.equal(
    matchesSealedProduct('Modern Horizons 3 - Bundle', 'MTG Modern Horizons 3 Gift Bundle'),
    false
  );
  assert.equal(
    matchesSealedProduct('Modern Horizons 3 - Bundle', 'MTG Modern Horizons 3 Bundle'),
    true
  );
});

test('estimateStoreShipping applies threshold rules', () => {
  const store = { freeShipThreshold: 150, flatShipping: 9.99 };
  assert.equal(estimateStoreShipping(129.99, store), 9.99);
  assert.equal(estimateStoreShipping(150, store), 0);
  assert.equal(estimateStoreShipping(175.5, store), 0);
});

test('normalizeShopifySuggestItem converts CAD, filters OOS, and builds full URLs', () => {
  const usdStore = DEFAULT_SHOPIFY_STORES.find((s) => s.id === 'kollect-korner');
  const usdOffer = normalizeShopifySuggestItem(
    {
      title: 'MTG Foundations Play Booster Display',
      price: '115.00',
      available: true,
      url: '/products/mtg-foundations-play-booster-display',
    },
    usdStore,
    'Foundations - Play Booster Box'
  );
  assert.equal(usdOffer.itemPrice, 115);
  assert.equal(usdOffer.shippingPrice, 0);
  assert.equal(usdOffer.landedPrice, 115);
  assert.equal(usdOffer.url, 'https://kollectkorner.com/products/mtg-foundations-play-booster-display');
  assert.equal(usdOffer.currencyNote, null);

  const cadStore = DEFAULT_SHOPIFY_STORES.find((s) => s.id === 'hobbiesville');
  const cadOffer = normalizeShopifySuggestItem(
    {
      title: 'Foundations Play Booster Box',
      price: '180.00',
      available: true,
      url: '/products/foundations-play-box',
    },
    cadStore,
    'Foundations - Play Booster Box'
  );
  const expectedUsd = Math.round(180 * DEFAULT_CAD_TO_USD_RATE * 100) / 100;
  assert.equal(cadOffer.itemPrice, expectedUsd);
  assert.equal(cadOffer.currencyNote, 'CAD→USD est.');
  assert.equal(cadOffer.originalPrice, 180);

  assert.equal(
    normalizeShopifySuggestItem(
      { title: 'Foundations Play Booster Box', price: '110.00', available: false, url: '/p/1' },
      usdStore,
      'Foundations - Play Booster Box'
    ),
    null
  );
});

test('sortAndAnnotateOffers and selectTopCheaperOffers keep only top 2 cheaper deals', () => {
  const sorted = sortAndAnnotateOffers(
    [
      { storeId: 'b', url: 'https://b.com/1', inStock: true, landedPrice: 149.99 },
      { storeId: 'c', url: 'https://c.com/1', inStock: true, landedPrice: 138.00 },
      { storeId: 'a', url: 'https://a.com/1', inStock: true, landedPrice: 124.99 },
      { storeId: 'a', url: 'https://a.com/1', inStock: true, landedPrice: 124.99 }, // dup
      { storeId: 'e', url: 'https://e.com/1', inStock: true, landedPrice: 131.50 },
      { storeId: 'oos', url: 'https://oos.com/1', inStock: false, landedPrice: 99.0 }, // oos
      { storeId: 'd', url: 'https://d.com/1', inStock: true, landedPrice: 142.0 }, // equal to ref
    ],
    142.0
  );

  assert.equal(sorted.length, 5);
  assert.deepEqual(
    sorted.map((o) => o.storeId),
    ['a', 'e', 'c', 'd', 'b']
  );

  const topTwo = selectTopCheaperOffers(sorted, 2);
  assert.equal(topTwo.length, 2);
  assert.deepEqual(
    topTwo.map((o) => o.storeId),
    ['a', 'e']
  );
  assert.equal(topTwo[0].deltaVsMarket, -17.01);
  assert.equal(topTwo[1].deltaVsMarket, -10.5);

  // None cheaper returns empty array
  assert.deepEqual(
    selectTopCheaperOffers(
      [{ storeId: 'b', deltaVsMarket: 0 }, { storeId: 'c', deltaVsMarket: 5.0 }, { storeId: 'd', deltaVsMarket: null }],
      2
    ),
    []
  );
});
