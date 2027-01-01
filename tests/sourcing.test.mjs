import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SHOPIFY_STORES,
  DEFAULT_EBAY_CONFIG,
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
  normalizeSellerKey,
  mergeEbaySettings,
  evaluateEbaySellerTrust,
  normalizeEbayItem,
  DEFAULT_SERPAPI_CONFIG,
  mergeSerpApiSettings,
  parseSerpDeliveryCost,
  evaluateSerpMerchantTrust,
  normalizeSerpApiShoppingItem,
  DEFAULT_DIRECT_PORTALS,
  mergeDirectPortalSettings,
  normalizeCardKingdomSealedCatalog,
  buildCardKingdomCatalogIndex,
  parseBigCommerceSearchHtml,
} from '../lib/sourcing.js';

test('DEFAULT_SHOPIFY_STORES seeds all 15 confirmed 1st-party Shopify portals', () => {
  assert.equal(DEFAULT_SHOPIFY_STORES.length, 15);
  const domains = DEFAULT_SHOPIFY_STORES.map((s) => s.domain);
  assert.ok(domains.includes('unpluggedgamestore.com'));
  assert.ok(domains.includes('hobbiesville.com'));
  assert.ok(domains.includes('boardtopiagames.com'));
  assert.ok(domains.includes('kollectkorner.com'));
  assert.ok(domains.includes('burbankcards.com'));
  assert.ok(domains.includes('zulusgames.com'));
  assert.ok(domains.includes('collectorstore.com'));
  assert.ok(domains.includes('cashcardsunlimited.com'));
  assert.ok(domains.includes('sweetsandgeeks.com'));

  const kollect = DEFAULT_SHOPIFY_STORES.find((s) => s.id === 'kollect-korner');
  assert.equal(kollect.freeShipThreshold, 75);
  const ccu = DEFAULT_SHOPIFY_STORES.find((s) => s.id === 'cash-cards-unlimited');
  assert.equal(ccu.freeShipThreshold, 99);
  const collector = DEFAULT_SHOPIFY_STORES.find((s) => s.id === 'collector-store');
  assert.equal(collector.freeShipThreshold, 100);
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
  assert.equal(defaults.length, 15);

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
      { storeId: 'a', url: 'https://a.com/1', inStock: true, landedPrice: 124.99 },
      { storeId: 'e', url: 'https://e.com/1', inStock: true, landedPrice: 131.50 },
      { storeId: 'oos', url: 'https://oos.com/1', inStock: false, landedPrice: 99.0 },
      { storeId: 'd', url: 'https://d.com/1', inStock: true, landedPrice: 142.0 },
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

  assert.deepEqual(
    selectTopCheaperOffers(
      [{ storeId: 'b', deltaVsMarket: 0 }, { storeId: 'c', deltaVsMarket: 5.0 }, { storeId: 'd', deltaVsMarket: null }],
      2
    ),
    []
  );
});

test('normalizeSellerKey and mergeEbaySettings sanitize credentials and whitelist', () => {
  assert.equal(normalizeSellerKey('Amazing Plush'), 'amazingplush');
  assert.equal(normalizeSellerKey('amazing_plush!'), 'amazingplush');

  const defaults = mergeEbaySettings(null);
  assert.equal(defaults.minFeedbackPct, 99.5);
  assert.equal(defaults.minFeedbackScore, 1000);
  assert.equal(defaults.requireTopRated, true);
  assert.deepEqual(defaults.pastSellers, DEFAULT_EBAY_CONFIG.pastSellers);

  const custom = mergeEbaySettings({
    enabled: true,
    clientId: '  my-id  ',
    clientSecret: '  my-secret  ',
    pastSellers: ['Amazing Plush', 'amazing_plush', 'NewShop'],
    minFeedbackPct: 99.8,
    minFeedbackScore: 500,
    requireTopRated: false,
  });
  assert.equal(custom.clientId, 'my-id');
  assert.equal(custom.clientSecret, 'my-secret');
  assert.deepEqual(custom.pastSellers, ['Amazing Plush', 'NewShop']);
  assert.equal(custom.minFeedbackPct, 99.8);
  assert.equal(custom.minFeedbackScore, 500);
  assert.equal(custom.requireTopRated, false);
});

test('evaluateEbaySellerTrust enforces Past Seller whitelist or strict reputation gate', () => {
  // Past seller bypasses score/top-rated threshold
  const past = evaluateEbaySellerTrust(
    { username: 'amazing_plush', feedbackPercentage: '98.0', feedbackScore: 200 },
    { topRatedBuyingExperience: false }
  );
  assert.equal(past.trusted, true);
  assert.equal(past.tier, 'past_seller');
  assert.equal(past.badge, '★');

  // High-rep Top-Rated seller passes
  const verified = evaluateEbaySellerTrust(
    { username: 'flipsidegaming', feedbackPercentage: '99.8', feedbackScore: 15000 },
    { topRatedBuyingExperience: true }
  );
  assert.equal(verified.trusted, true);
  assert.equal(verified.tier, 'verified_ebay');
  assert.equal(verified.badge, '99.8%');

  // Low feedback % rejected
  assert.equal(
    evaluateEbaySellerTrust(
      { username: 'sketchyshop', feedbackPercentage: '97.2', feedbackScore: 5000 },
      { topRatedBuyingExperience: true }
    ).trusted,
    false
  );

  // Low feedback score rejected
  assert.equal(
    evaluateEbaySellerTrust(
      { username: 'brandnew', feedbackPercentage: '100', feedbackScore: 42 },
      { topRatedBuyingExperience: true }
    ).trusted,
    false
  );

  // Non-Top-Rated rejected when requireTopRated is true
  assert.equal(
    evaluateEbaySellerTrust(
      { username: 'nottrp', feedbackPercentage: '99.9', feedbackScore: 2500 },
      { topRatedBuyingExperience: false }
    ).trusted,
    false
  );
});

test('normalizeEbayItem filters auctions, non-US, untrusted sellers, and computes exact landed price', () => {
  const target = 'Foundations - Play Booster Box';

  // Valid verified eBay offer with paid shipping
  const ok = normalizeEbayItem(
    {
      title: 'MTG Foundations Play Booster Display Box Sealed',
      buyingOptions: ['FIXED_PRICE'],
      itemLocation: { country: 'US' },
      price: { value: '121.00', currency: 'USD' },
      shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { value: '9.50', currency: 'USD' } }],
      seller: { username: 'flipsidegaming', feedbackPercentage: '99.8', feedbackScore: 20000 },
      topRatedBuyingExperience: true,
      itemWebUrl: 'https://www.ebay.com/itm/123456',
    },
    target
  );
  assert.equal(ok.source, 'ebay');
  assert.equal(ok.storeName, 'eBay · flipsidegaming');
  assert.equal(ok.trustTier, 'verified_ebay');
  assert.equal(ok.trustBadge, '99.8%');
  assert.equal(ok.itemPrice, 121);
  assert.equal(ok.shippingPrice, 9.5);
  assert.equal(ok.landedPrice, 130.5);

  // Untrusted cheaper seller silently dropped
  assert.equal(
    normalizeEbayItem(
      {
        title: 'MTG Foundations Play Booster Box',
        buyingOptions: ['FIXED_PRICE'],
        itemLocation: { country: 'US' },
        price: { value: '89.99', currency: 'USD' },
        shippingOptions: [{ shippingCostType: 'FREE' }],
        seller: { username: 'fraudguy123', feedbackPercentage: '91.0', feedbackScore: 12 },
        topRatedBuyingExperience: false,
        itemWebUrl: 'https://www.ebay.com/itm/999',
      },
      target
    ),
    null
  );

  // Auction rejected
  assert.equal(
    normalizeEbayItem(
      {
        title: 'MTG Foundations Play Booster Box',
        buyingOptions: ['AUCTION'],
        itemLocation: { country: 'US' },
        price: { value: '100.00', currency: 'USD' },
        shippingOptions: [{ shippingCostType: 'FREE' }],
        seller: { username: 'Amazing Plush', feedbackPercentage: '100', feedbackScore: 5000 },
        topRatedBuyingExperience: true,
        itemWebUrl: 'https://www.ebay.com/itm/555',
      },
      target
    ),
    null
  );

  // Non-US rejected
  assert.equal(
    normalizeEbayItem(
      {
        title: 'MTG Foundations Play Booster Box',
        buyingOptions: ['FIXED_PRICE'],
        itemLocation: { country: 'CN' },
        price: { value: '100.00', currency: 'USD' },
        shippingOptions: [{ shippingCostType: 'FREE' }],
        seller: { username: 'Amazing Plush', feedbackPercentage: '100', feedbackScore: 5000 },
        topRatedBuyingExperience: true,
        itemWebUrl: 'https://www.ebay.com/itm/666',
      },
      target
    ),
    null
  );

  // Non-HTTP / javascript: URLs rejected
  for (const badUrl of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://ebay.com/itm/1', '/itm/1']) {
    assert.equal(
      normalizeEbayItem(
        {
          title: 'MTG Foundations Play Booster Box',
          buyingOptions: ['FIXED_PRICE'],
          itemLocation: { country: 'US' },
          price: { value: '100.00', currency: 'USD' },
          shippingOptions: [{ shippingCostType: 'FREE' }],
          seller: { username: 'Amazing Plush', feedbackPercentage: '100', feedbackScore: 5000 },
          topRatedBuyingExperience: true,
          itemWebUrl: badUrl,
        },
        target
      ),
      null
    );
  }
});

test('mergeSerpApiSettings and parseSerpDeliveryCost handle defaults and delivery text', () => {
  const defaults = mergeSerpApiSettings(null);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.apiKey, '');
  assert.ok(defaults.trustedMerchants.includes('Best Buy'));
  assert.ok(defaults.trustedMerchants.includes('Forge & Fire'));
  assert.ok(defaults.trustedMerchants.includes('Card Kingdom'));
  assert.equal(defaults.trustedMerchants.length, DEFAULT_SERPAPI_CONFIG.trustedMerchants.length);

  const custom = mergeSerpApiSettings({
    enabled: false,
    apiKey: '  abc123  ',
    trustedMerchants: ['Best Buy', 'bestbuy', 'GameStop'],
  });
  assert.equal(custom.enabled, false);
  assert.equal(custom.apiKey, 'abc123');
  assert.deepEqual(custom.trustedMerchants, ['Best Buy', 'GameStop']);

  assert.equal(parseSerpDeliveryCost('Free delivery'), 0);
  assert.equal(parseSerpDeliveryCost('+$7.99 shipping'), 7.99);
  assert.equal(parseSerpDeliveryCost('$12.50 delivery'), 12.5);
  assert.equal(parseSerpDeliveryCost(''), 0);
});

test('evaluateSerpMerchantTrust and normalizeSerpApiShoppingItem enforce 1P-only trust gate', () => {
  const target = 'Foundations - Play Booster Box';

  // Single-seller 1P stores accepted (including suffix variations)
  assert.equal(evaluateSerpMerchantTrust({ source: 'Best Buy' }).merchantName, 'Best Buy');
  assert.equal(evaluateSerpMerchantTrust({ source: 'Forge and Fire Gaming' }).merchantName, 'Forge & Fire');
  assert.equal(evaluateSerpMerchantTrust({ source: 'Cape Fear' }).merchantName, 'Cape Fear Games');

  // Unverified 3P marketplace on Amazon/Walmart silently dropped
  assert.equal(evaluateSerpMerchantTrust({ source: 'Amazon' }).trusted, false);
  assert.equal(evaluateSerpMerchantTrust({ source: 'Walmart', sold_by: 'BobCardsLLC' }).trusted, false);

  // Explicit 1P sold_by accepted
  assert.equal(evaluateSerpMerchantTrust({ source: 'Walmart', sold_by: 'Walmart.com' }).merchantName, 'Walmart.com');
  assert.equal(evaluateSerpMerchantTrust({ source: 'Amazon', sold_by: 'Amazon.com' }).merchantName, 'Amazon.com');

  // Valid normalized offer with paid delivery
  const ok = normalizeSerpApiShoppingItem(
    {
      title: 'MTG Foundations Play Booster Box',
      source: 'Card Kingdom',
      extracted_price: 120.0,
      delivery: '$9.99 delivery',
      link: 'https://www.cardkingdom.com/mtg/foundations/play-booster-box',
    },
    target
  );
  assert.equal(ok.source, 'serpapi');
  assert.equal(ok.storeName, 'Card Kingdom');
  assert.equal(ok.trustTier, 'verified_1p');
  assert.equal(ok.trustBadge, '✓');
  assert.equal(ok.shippingPrice, 9.99);
  assert.equal(ok.landedPrice, 129.99);

  // Second-hand / used rejected
  assert.equal(
    normalizeSerpApiShoppingItem(
      {
        title: 'MTG Foundations Play Booster Box',
        source: 'Best Buy',
        extracted_price: 99.0,
        second_hand_condition: 'Used',
        link: 'https://www.bestbuy.com/site/123',
      },
      target
    ),
    null
  );
});

test('mergeDirectPortalSettings and normalizeCardKingdomSealedCatalog handle live sealed API', () => {
  const defaults = mergeDirectPortalSettings(null);
  assert.equal(defaults.cardKingdom.enabled, true);
  assert.equal(defaults.cardKingdom.flatShipping, 9.99);
  assert.equal(defaults.forgeAndFire.enabled, true);
  assert.equal(defaults.forgeAndFire.flatShipping, 5.0);

  const custom = mergeDirectPortalSettings({
    cardKingdom: { enabled: false, flatShipping: 7.5 },
  });
  assert.equal(custom.cardKingdom.enabled, false);
  assert.equal(custom.cardKingdom.flatShipping, 7.5);
  assert.equal(custom.forgeAndFire.enabled, true);

  const payload = {
    meta: { base_url: 'https://www.cardkingdom.com/' },
    data: [
      {
        id: 1,
        url: 'mtg-sealed/foundations-play-booster-box',
        name: 'Foundations Play Booster Box',
        edition: 'Foundations',
        price_retail: '124.99',
        qty_retail: 6,
      },
      {
        id: 2,
        url: 'mtg-sealed/foundations-collector-booster-box',
        name: 'Foundations Collector Booster Box',
        edition: 'Foundations',
        price_retail: '240.00',
        qty_retail: 3,
      },
      {
        id: 3,
        url: 'mtg-sealed/foundations-play-booster-box-oos',
        name: 'Foundations Play Booster Box',
        edition: 'Foundations',
        price_retail: '99.99',
        qty_retail: 0, // out of stock -> skip
      },
    ],
  };

  const offers = normalizeCardKingdomSealedCatalog(payload, 'Foundations - Play Booster Box');
  assert.equal(offers.length, 1);
  assert.equal(offers[0].storeName, 'Card Kingdom');
  assert.equal(offers[0].trustTier, 'verified_1p');
  assert.equal(offers[0].trustBadge, '✓');
  assert.equal(offers[0].itemPrice, 124.99);
  assert.equal(offers[0].shippingPrice, 9.99);
  assert.equal(offers[0].landedPrice, 134.98);
  assert.equal(offers[0].url, 'https://www.cardkingdom.com/mtg-sealed/foundations-play-booster-box');
});

test('parseBigCommerceSearchHtml parses Forge & Fire cards, skips OOS, and degrades on Cloudflare', () => {
  const cfHtml = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>challenges.cloudflare.com</body></html>';
  assert.deepEqual(
    parseBigCommerceSearchHtml(cfHtml, 'https://forgeandfiregaming.com', 'Foundations - Play Booster Box'),
    []
  );

  const html = `
    <ul class="productGrid">
      <li>
        <article class="card" data-name="Foundations Play Booster Display" data-product-price="124.99">
          <h4 class="card-title"><a href="/magic-the-gathering/foundations-play-booster-display/">Foundations Play Booster Display</a></h4>
          <span class="price price--withoutTax">$124.99</span>
        </article>
      </li>
      <li>
        <article class="card" data-name="Foundations Play Booster Box" data-product-price="110.00">
          <h4 class="card-title"><a href="/magic/foundations-oos/">Foundations Play Booster Box</a></h4>
          <span class="badge">Out of stock</span>
        </article>
      </li>
      <li>
        <article class="card" data-name="Foundations Collector Booster Box" data-product-price="239.99">
          <h4 class="card-title"><a href="/magic/foundations-collector/">Foundations Collector Booster Box</a></h4>
        </article>
      </li>
    </ul>
  `;

  const offers = parseBigCommerceSearchHtml(
    html,
    'https://forgeandfiregaming.com',
    'Foundations - Play Booster Box',
    DEFAULT_DIRECT_PORTALS.forgeAndFire
  );
  assert.equal(offers.length, 1);
  assert.equal(offers[0].storeName, 'Forge & Fire');
  assert.equal(offers[0].itemPrice, 124.99);
  assert.equal(offers[0].shippingPrice, 5.0);
  assert.equal(offers[0].landedPrice, 129.99);
  assert.equal(offers[0].url, 'https://forgeandfiregaming.com/magic-the-gathering/foundations-play-booster-display/');
});

test('sortAndAnnotateOffers deduplicates direct and SerpApi entries for the same store keeping cheapest', () => {
  const deduped = sortAndAnnotateOffers(
    [
      { source: 'serpapi', storeId: 'serp:cardkingdom', storeName: 'Card Kingdom', inStock: true, landedPrice: 139.99, url: 'https://ck.com/serp' },
      { source: 'direct', storeId: 'direct:card-kingdom', storeName: 'Card Kingdom', inStock: true, landedPrice: 134.98, url: 'https://ck.com/direct' },
      { source: 'direct', storeId: 'direct:forge-and-fire', storeName: 'Forge & Fire', inStock: true, landedPrice: 129.99, url: 'https://ff.com/1' },
      { source: 'serpapi', storeId: 'serp:forgeandfire', storeName: 'Forge and Fire', inStock: true, landedPrice: 132.00, url: 'https://ff.com/2' },
    ],
    142.0
  );

  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].storeName, 'Forge & Fire');
  assert.equal(deduped[0].landedPrice, 129.99);
  assert.equal(deduped[1].storeName, 'Card Kingdom');
  assert.equal(deduped[1].landedPrice, 134.98);
});

test('buildCardKingdomCatalogIndex matches linear scan across diverse sealed product queries', () => {
  const payload = {
    meta: { base_url: 'https://www.cardkingdom.com/' },
    data: [
      { id: 1, name: 'Play Booster Box', edition: 'Foundations', qty_retail: 5, price_retail: '129.99', url: 'catalog/fdn-pbb' },
      { id: 2, name: 'Play Booster Box (Japanese)', edition: 'Foundations', qty_retail: 5, price_retail: '119.99', url: 'catalog/fdn-pbb-jp' },
      { id: 3, name: 'Collector Booster Pack', edition: 'Adventures in the Forgotten Realms', qty_retail: 3, price_retail: '39.99', url: 'catalog/afr-cbp' },
      { id: 4, name: 'Collector Booster Box Case', edition: 'Modern Horizons 3', qty_retail: 2, price_retail: '1999.99', url: 'catalog/mh3-case' },
      { id: 5, name: 'Collector Booster Display', edition: 'Modern Horizons 3', qty_retail: 4, price_retail: '349.99', url: 'catalog/mh3-cbd' },
      { id: 6, name: 'Bundle', edition: 'Bloomburrow', qty_retail: 0, price_retail: '49.99', url: 'catalog/blb-oos' },
      { id: 7, name: 'Gift Bundle', edition: 'Phyrexia All Will Be One', qty_retail: 2, price_retail: '89.99', url: 'catalog/one-gift' },
    ],
  };
  const indexedPayload = { ...payload, index: buildCardKingdomCatalogIndex(payload) };
  const queries = [
    'Foundations Play Booster Box',
    'Adventures in the Forgotten Realms Collector Booster Pack',
    'Modern Horizons 3 Collector Booster Box',
    'Bloomburrow Bundle',
    'Phyrexia All Will Be One Gift Bundle',
    'Nonexistent Set Draft Booster Box',
  ];

  for (const q of queries) {
    const linear = normalizeCardKingdomSealedCatalog(payload, q).map((o) => `${o.title}|${o.landedPrice}|${o.url}`).sort();
    const indexed = normalizeCardKingdomSealedCatalog(indexedPayload, q).map((o) => `${o.title}|${o.landedPrice}|${o.url}`).sort();
    assert.deepEqual(indexed, linear, `parity mismatch for "${q}"`);
  }
});



