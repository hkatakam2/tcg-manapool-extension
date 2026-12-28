import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS,
  parseProductUrl,
  normalizeMpSlug,
  buildTcgSearchUrlFromSlug,
  calcTcgplayerNet,
  calcManaPoolNet,
  calcArbitrage,
} from '../lib/fees.js';

test('parseProductUrl parses TCGplayer product URLs', () => {
  const url =
    'https://www.tcgplayer.com/product/238746/magic-adventures-in-the-forgotten-realms-collector-booster-pack?Language=English';
  const parsed = parseProductUrl(url);
  assert.equal(parsed.site, 'tcgplayer');
  assert.equal(parsed.tcgplayerId, 238746);
  assert.equal(parsed.canonicalUrl, 'https://www.tcgplayer.com/product/238746');
});

test('parseProductUrl parses Mana Pool sealed URLs', () => {
  const url = 'https://manapool.com/sealed/AFR/Collector-Booster-Pack?ref=test';
  const parsed = parseProductUrl(url);
  assert.equal(parsed.site, 'manapool');
  assert.equal(parsed.slug, 'afr/collector-booster-pack');
  assert.equal(parsed.canonicalUrl, 'https://manapool.com/sealed/afr/collector-booster-pack');
  assert.equal(normalizeMpSlug(url), 'afr/collector-booster-pack');
});

test('parseProductUrl rejects unsupported URLs', () => {
  assert.equal(parseProductUrl('https://www.tcgplayer.com/search/magic/product').site, null);
  assert.equal(parseProductUrl('https://manapool.com/card/afr/123').site, null);
  assert.equal(parseProductUrl('not-a-url').site, null);
});

test('buildTcgSearchUrlFromSlug encodes search terms', () => {
  const url = buildTcgSearchUrlFromSlug('afr/collector-booster-pack');
  assert.ok(url.includes('afr%20collector%20booster%20pack'));
});

test('calcTcgplayerNet computes fees and respects $75 commission cap', () => {
  const low = calcTcgplayerNet(40, { outboundShipping: 6 });
  // commission: 4.30, processing: 1.00 + 0.30 = 1.30, totalFees: 5.60
  assert.equal(low.commission, 4.3);
  assert.equal(low.processing, 1.3);
  assert.equal(low.totalFees, 5.6);
  assert.equal(low.netAfterShipping, 28.4);

  const high = calcTcgplayerNet(1000, { outboundShipping: 0 });
  assert.equal(high.commission, DEFAULT_SETTINGS.tcgCommissionCap); // capped at $75
  assert.equal(high.processing, 25.3);
  assert.equal(high.netBeforeShipping, 899.7);
});

test('calcManaPoolNet computes fees and respects $50 commission cap', () => {
  const low = calcManaPoolNet(40, { outboundShipping: 6 });
  // commission: 2.00, processing: 1.16 + 0.30 = 1.46, totalFees: 3.46
  assert.equal(low.commission, 2);
  assert.equal(low.processing, 1.46);
  assert.equal(low.totalFees, 3.46);
  assert.equal(low.netAfterShipping, 30.54);

  const high = calcManaPoolNet(1500, { outboundShipping: 0 });
  assert.equal(high.commission, DEFAULT_SETTINGS.mpCommissionCap); // capped at $50
  assert.equal(high.processing, 43.8);
  assert.equal(high.netBeforeShipping, 1406.2);
});

test('calcArbitrage flags profitable Buy MP -> Sell TCG opportunity', () => {
  const arb = calcArbitrage({
    tcgBuyLanded: 55,
    mpBuyItem: 40,
    tcgSellPrice: 60,
    mpSellPrice: 45,
    settings: { outboundShipping: 6, mpBuyShipping: 0, buyTaxRate: 0, arbMinProfit: 3 },
  });
  // Buy MP = 40. Sell TCG 60 -> fees: 6.45 + 1.80 = 8.25 -> net after ship = 45.75 -> profit = 5.75
  assert.equal(arb.buyMpSellTcg.profit, 5.75);
  assert.equal(arb.buyMpSellTcg.isOpportunity, true);
  assert.equal(arb.best.direction, 'buy_mp_sell_tcg');
  assert.equal(arb.isOpportunity, true);
});

test('calcArbitrage flags profitable Buy TCG -> Sell MP opportunity', () => {
  const arb = calcArbitrage({
    tcgBuyLanded: 35,
    mpBuyItem: 50,
    tcgSellPrice: 40,
    mpSellPrice: 55,
    settings: { outboundShipping: 6, mpBuyShipping: 0, buyTaxRate: 0, arbMinProfit: 3 },
  });
  // Buy TCG = 35. Sell MP 55 -> fees: 2.75 + 1.90 = 4.65 -> net after ship = 44.35 -> profit = 9.35
  assert.equal(arb.buyTcgSellMp.profit, 9.35);
  assert.equal(arb.buyTcgSellMp.isOpportunity, true);
  assert.equal(arb.best.direction, 'buy_tcg_sell_mp');
  assert.equal(arb.isOpportunity, true);
});
