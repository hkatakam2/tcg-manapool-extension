import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTcgplayerManageUrl,
  buildManaPoolManageUrl,
  parseTcgplayerManageHtml,
  parseManaPoolSession,
  extractManaPoolSellerInventory,
  formatMarketDeltaCue,
} from '../lib/inventory.js';
import { parseManaPoolDepthPayload, parseManaPoolPageData } from '../lib/depth.js';

function makeTcgManageHtml(searchResults) {
  return `
    <html>
      <body>
        <script>
          var config = {
            'pricing-settings': {
              isStaged: false,
              searchResults: ${JSON.stringify(searchResults)},
              returnUrl: '/admin/product/catalog'
            }
          };
        </script>
      </body>
    </html>
  `;
}

function makeMpNdjson({ userId = null, isSeller = false, listings = [], sealedId = 'sealed-uuid-1' }) {
  const authNode = userId
    ? {
        type: 'data',
        data: [
          { session: 1, user: 2 },
          { access_token: 3, user: 2 },
          { id: 4, user_metadata: 5 },
          'synthetic-token',
          userId,
          { is_seller: isSeller },
        ],
      }
    : {
        type: 'data',
        data: [{ session: 1, user: 1 }, null],
      };

  const data = [{ product: 1, listings: 2 }, { id: 3 }];
  const listingRefs = [];
  const nextIdxStart = 4;
  data.push(sealedId);

  for (const l of listings) {
    const objIdx = data.length;
    listingRefs.push(objIdx);
    const priceIdx = objIdx + 1;
    const qtyIdx = objIdx + 2;
    const sellerIdx = objIdx + 3;
    const countryIdx = objIdx + 4;
    const prodIdx = objIdx + 5;
    const langIdx = objIdx + 6;
    data.push(
      {
        priceCents: priceIdx,
        quantityAvailable: qtyIdx,
        sellerId: sellerIdx,
        country: countryIdx,
        product: prodIdx,
      },
      l.priceCents,
      l.quantityAvailable,
      l.sellerId,
      l.country || 'US',
      { languageId: langIdx },
      l.languageId || 'EN'
    );
  }
  data[2] = listingRefs;
  // Restore sealedId ref cleanly at index 3
  data[3] = sealedId;
  // Actually push sealedId properly: rebuild cleanly without index clash
  const cleanData = [{ product: 1, listings: 2 }, { id: 3 }, [], sealedId];
  for (const l of listings) {
    const objIdx = cleanData.length;
    cleanData[2].push(objIdx);
    cleanData.push(
      {
        priceCents: objIdx + 1,
        quantityAvailable: objIdx + 2,
        sellerId: objIdx + 3,
        country: objIdx + 4,
        product: objIdx + 5,
      },
      l.priceCents,
      l.quantityAvailable,
      l.sellerId,
      l.country || 'US',
      { languageId: objIdx + 6 },
      l.languageId || 'EN'
    );
  }

  return JSON.stringify({
    type: 'data',
    nodes: [authNode, { type: 'data', data: cleanData }],
  });
}

test('build manage URLs handle valid ids and null fallbacks', () => {
  assert.equal(
    buildTcgplayerManageUrl(449720),
    'https://store.tcgplayer.com/admin/product/manage/449720'
  );
  assert.equal(
    buildTcgplayerManageUrl(null),
    'https://store.tcgplayer.com/admin/product/catalog'
  );
  assert.equal(
    buildManaPoolManageUrl('6528a5c4-e70b-5f52-82ed-277ae4a56187'),
    'https://manapool.com/seller/inventory/edit/sealed/6528a5c4-e70b-5f52-82ed-277ae4a56187'
  );
  assert.equal(buildManaPoolManageUrl(null), 'https://manapool.com/seller/inventory');
});

test('parseTcgplayerManageHtml parses Unopened listing and ignores ] inside descriptions', () => {
  const html = makeTcgManageHtml([
    {
      ProductId: 449720,
      ConditionName: 'Unopened',
      Quantity: 11,
      PendingQuantity: 2,
      Price: 12.6,
      ShippingPrice: 0,
      SellerHasLowestPrice: false,
      IsCustomListing: false,
      Description: 'Contains [20 cards] and [2 rares] inside pack',
    },
    {
      ProductId: 449720,
      ConditionName: 'Unopened',
      Quantity: 5,
      PendingQuantity: 0,
      Price: 11.0,
      ShippingPrice: 0,
      SellerHasLowestPrice: false,
      IsCustomListing: true,
      Description: 'Photo listing should be ignored',
    },
  ]);

  const res = parseTcgplayerManageHtml(html, 449720);
  assert.deepEqual(res, {
    status: 'listed',
    quantity: 11,
    pendingQuantity: 2,
    price: 12.6,
    shippingPrice: 0,
    landedPrice: 12.6,
    sellerHasLowestPrice: false,
    manageUrl: 'https://store.tcgplayer.com/admin/product/manage/449720',
  });
});

test('parseTcgplayerManageHtml returns not_listed for 0 quantity and signed_out for login HTML', () => {
  const zeroHtml = makeTcgManageHtml([
    {
      ProductId: 449720,
      ConditionName: 'Unopened',
      Quantity: 0,
      PendingQuantity: 0,
      Price: 12.6,
      ShippingPrice: 0,
      IsCustomListing: false,
    },
  ]);
  assert.equal(parseTcgplayerManageHtml(zeroHtml, 449720).status, 'not_listed');

  const loginHtml = '<html><head><title>Sign In</title></head><body><form action="/login"></form></body></html>';
  assert.equal(parseTcgplayerManageHtml(loginHtml, 449720).status, 'signed_out');
  assert.equal(parseTcgplayerManageHtml('', 449720).status, 'signed_out');
});

test('parseManaPoolSession and extractManaPoolSellerInventory match signed-in seller listings', () => {
  const sellerId = '11111111-2222-3333-4444-555555555555';
  const ndjson = makeMpNdjson({
    userId: sellerId,
    isSeller: true,
    sealedId: 'sealed-abc',
    listings: [
      { priceCents: 1200, quantityAvailable: 2, sellerId: 'other-seller' },
      { priceCents: 1400, quantityAvailable: 3, sellerId },
      { priceCents: 1250, quantityAvailable: 1, sellerId },
    ],
  });

  const session = parseManaPoolSession(ndjson);
  assert.deepEqual(session, { signedIn: true, userId: sellerId, isSeller: true });

  const depth = parseManaPoolDepthPayload(ndjson);
  const inv = extractManaPoolSellerInventory(ndjson, depth, 'sealed-abc');
  assert.deepEqual(inv, {
    status: 'listed',
    quantity: 4,
    price: 12.5,
    shippingPrice: 9.99,
    landedPrice: 22.49,
    country: 'US',
    manageUrl: 'https://manapool.com/seller/inventory/edit/sealed/sealed-abc',
  });
});

test('extractManaPoolSellerInventory handles not_listed and signed_out states', () => {
  const sellerId = '11111111-2222-3333-4444-555555555555';
  const notListedNdjson = makeMpNdjson({
    userId: sellerId,
    isSeller: true,
    sealedId: 'sealed-xyz',
    listings: [{ priceCents: 1200, quantityAvailable: 2, sellerId: 'other-seller' }],
  });
  const notListedDepth = parseManaPoolDepthPayload(notListedNdjson);
  assert.equal(
    extractManaPoolSellerInventory(notListedNdjson, notListedDepth, 'sealed-xyz').status,
    'not_listed'
  );

  const signedOutNdjson = makeMpNdjson({
    userId: null,
    sealedId: 'sealed-xyz',
    listings: [{ priceCents: 1200, quantityAvailable: 2, sellerId: 'other-seller' }],
  });
  const signedOutDepth = parseManaPoolDepthPayload(signedOutNdjson);
  assert.equal(
    extractManaPoolSellerInventory(signedOutNdjson, signedOutDepth, 'sealed-xyz').status,
    'signed_out'
  );
});

test('formatMarketDeltaCue returns At low, +$diff, or null appropriately', () => {
  assert.deepEqual(formatMarketDeltaCue(12.49, 12.49), {
    label: 'At low',
    tone: 'success',
    diff: 0,
  });
  assert.deepEqual(formatMarketDeltaCue(12.0, 12.49), {
    label: 'At low',
    tone: 'success',
    diff: 0,
  });
  assert.deepEqual(formatMarketDeltaCue(12.6, 12.49), {
    label: '+$0.11',
    tone: 'muted',
    diff: 0.11,
  });
  assert.equal(formatMarketDeltaCue(null, 12.49), null);
  assert.equal(formatMarketDeltaCue(12.49, null), null);
});

test('single-pass parseManaPoolPageData session matches two-pass parseManaPoolSession', () => {
  const sellerId = '11111111-2222-3333-4444-555555555555';
  const ndjson = makeMpNdjson({
    userId: sellerId,
    isSeller: true,
    sealedId: 'sealed-single-pass',
    listings: [
      { priceCents: 1500, quantityAvailable: 2, sellerId },
      { priceCents: 1400, quantityAvailable: 1, sellerId: 'other-seller' },
    ],
  });

  const parsed = parseManaPoolPageData(ndjson);
  assert.deepEqual(parsed.session, parseManaPoolSession(ndjson));
  assert.deepEqual(
    extractManaPoolSellerInventory(parsed.session, parsed.depth, parsed.sealedMtgjsonId),
    extractManaPoolSellerInventory(ndjson, parsed.depth, parsed.sealedMtgjsonId)
  );
});

