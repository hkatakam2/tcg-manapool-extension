import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseProductUrl,
  normalizeMpSlug,
  buildTcgSearchUrlFromSlug,
} from '../lib/urls.js';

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
