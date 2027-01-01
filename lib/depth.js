import { roundCents } from './format.js';

export const MAX_RECENT_SALES = 10;

function calcListedMedian(sortedPrices) {
  if (!Array.isArray(sortedPrices) || sortedPrices.length === 0) {
    return null;
  }
  const mid = Math.floor(sortedPrices.length / 2);
  if (sortedPrices.length % 2 === 1) {
    return roundCents(sortedPrices[mid]);
  }
  return roundCents((sortedPrices[mid - 1] + sortedPrices[mid]) / 2);
}

export const MP_US_FREE_SHIPPING_THRESHOLD = 60;
export const MP_US_SEALED_SHIPPING = 9.99;
export const MP_CA_TO_US_FREE_SHIPPING_THRESHOLD = 200;
export const MP_CA_TO_US_SEALED_SHIPPING = 19.99;

export const DEPTH_BAND_LABELS = Object.freeze([
  'At Low',
  '+1–5%',
  '+5–10%',
  '+10–20%',
  '+20%+',
]);

/**
 * Calculate Mana Pool sealed shipping cost for a package subtotal and origin country.
 * Rules from https://manapool.com/shipping-rates:
 * - US domestic: < $60 -> $9.99; >= $60 -> $0.00
 * - Canada to US: < $200 -> $19.99; >= $200 -> $0.00
 *
 * @param {number} itemSubtotal
 * @param {string} [country='US']
 * @returns {number}
 */
export function calcManaPoolSealedShipping(itemSubtotal, country = 'US') {
  const subtotal = Number(itemSubtotal);
  if (!Number.isFinite(subtotal) || subtotal <= 0) {
    return 0;
  }
  const origin =
    typeof country === 'string' && country.trim() ? country.trim().toUpperCase() : 'US';
  if (origin === 'CA') {
    return subtotal < MP_CA_TO_US_FREE_SHIPPING_THRESHOLD ? MP_CA_TO_US_SEALED_SHIPPING : 0;
  }
  return subtotal < MP_US_FREE_SHIPPING_THRESHOLD ? MP_US_SEALED_SHIPPING : 0;
}

/**
 * Calculate Mana Pool sealed single-item total (landed) price including shipping.
 *
 * @param {number} itemPrice
 * @param {string} [country='US']
 * @returns {{ basePrice: number, shippingPrice: number, landedPrice: number, country: string } | null}
 */
export function calcManaPoolSealedTotal(itemPrice, country = 'US') {
  if (typeof itemPrice !== 'number' || !Number.isFinite(itemPrice) || itemPrice <= 0) {
    return null;
  }
  const origin =
    typeof country === 'string' && country.trim() ? country.trim().toUpperCase() : 'US';
  const basePrice = roundCents(itemPrice);
  const shippingPrice = calcManaPoolSealedShipping(basePrice, origin);
  return {
    basePrice,
    shippingPrice,
    landedPrice: roundCents(basePrice + shippingPrice),
    country: origin,
  };
}

/**
 * Group sorted listings into 5 readable percentage bands relative to the lowest price.
 *
 * @param {Array<Record<string, any>>} sortedListings
 * @param {string} priceField
 */
export function buildDepthBands(sortedListings, priceField) {
  if (!Array.isArray(sortedListings) || sortedListings.length === 0) {
    return [];
  }

  const low = Number(sortedListings[0]?.[priceField]);
  if (!Number.isFinite(low) || low <= 0) {
    return [];
  }

  const c1 = roundCents(low * 1.01);
  const c5 = roundCents(low * 1.05);
  const c10 = roundCents(low * 1.10);
  const c20 = roundCents(low * 1.20);

  const bands = [
    { key: 'at_low', label: DEPTH_BAND_LABELS[0], minPrice: low, maxPrice: c1, quantity: 0, listingCount: 0, cumulativeQty: 0 },
    { key: 'plus_5', label: DEPTH_BAND_LABELS[1], minPrice: roundCents(c1 + 0.01), maxPrice: c5, quantity: 0, listingCount: 0, cumulativeQty: 0 },
    { key: 'plus_10', label: DEPTH_BAND_LABELS[2], minPrice: roundCents(c5 + 0.01), maxPrice: c10, quantity: 0, listingCount: 0, cumulativeQty: 0 },
    { key: 'plus_20', label: DEPTH_BAND_LABELS[3], minPrice: roundCents(c10 + 0.01), maxPrice: c20, quantity: 0, listingCount: 0, cumulativeQty: 0 },
    { key: 'over_20', label: DEPTH_BAND_LABELS[4], minPrice: roundCents(c20 + 0.01), maxPrice: null, quantity: 0, listingCount: 0, cumulativeQty: 0 },
  ];

  for (const item of sortedListings) {
    const price = Number(item?.[priceField]);
    const qty = Math.round(Number(item?.quantity) || 0);
    if (!Number.isFinite(price) || qty <= 0) continue;

    for (const band of bands) {
      if (band.maxPrice === null || price <= band.maxPrice) {
        band.quantity += qty;
        band.listingCount += 1;
        break;
      }
    }
  }

  let running = 0;
  return bands.map(({ key, label, minPrice, maxPrice, quantity, listingCount }) => {
    running += quantity;
    return {
      key,
      label,
      minPrice,
      maxPrice,
      quantity,
      listingCount,
      cumulativeQty: running,
    };
  });
}

/**
 * Bucket listings into an external set of reference price bands (e.g., TCGplayer's).
 * Prepends a `< Low` band when any listing is priced strictly below the first reference band's minPrice.
 *
 * @param {Array<Record<string, any>>} listings
 * @param {string} priceField
 * @param {Array<{ key: string, label: string, minPrice: number, maxPrice: number | null }>} referenceBands
 */
export function buildDepthBandsForRanges(listings, priceField, referenceBands) {
  if (!Array.isArray(referenceBands) || referenceBands.length === 0) {
    return [];
  }

  const refLow = Number(referenceBands[0]?.minPrice);
  if (!Number.isFinite(refLow) || refLow <= 0) {
    return [];
  }

  const belowBand = {
    key: 'below_low',
    label: '< Low',
    minPrice: null,
    maxPrice: roundCents(refLow - 0.01),
    quantity: 0,
    listingCount: 0,
    cumulativeQty: 0,
  };

  const bands = referenceBands.map(({ key, label, minPrice, maxPrice }) => ({
    key,
    label,
    minPrice,
    maxPrice,
    quantity: 0,
    listingCount: 0,
    cumulativeQty: 0,
  }));

  for (const item of Array.isArray(listings) ? listings : []) {
    const rawPrice = Number(item?.[priceField]);
    const qty = Math.round(Number(item?.quantity) || 0);
    if (!Number.isFinite(rawPrice) || rawPrice <= 0 || qty <= 0) continue;

    const price = roundCents(rawPrice);
    if (price < refLow) {
      belowBand.quantity += qty;
      belowBand.listingCount += 1;
      continue;
    }

    for (const band of bands) {
      if (band.maxPrice === null || price <= band.maxPrice) {
        band.quantity += qty;
        band.listingCount += 1;
        break;
      }
    }
  }

  const allBands = belowBand.quantity > 0 ? [belowBand, ...bands] : bands;

  let running = 0;
  return allBands.map(({ key, label, minPrice, maxPrice, quantity, listingCount }) => {
    running += quantity;
    return {
      key,
      label,
      minPrice,
      maxPrice,
      quantity,
      listingCount,
      cumulativeQty: running,
    };
  });
}

/**
 * Unflatten a SvelteKit devalue-encoded `data` array starting from index 0.
 * Handles negative integer sentinels, Date/Promise tuples, nested arrays,
 * plain objects, and circular references via Map memoization.
 *
 * @param {unknown[]} dataArray
 * @returns {any}
 */
export function unflattenSvelteKitData(dataArray) {
  if (!Array.isArray(dataArray) || dataArray.length === 0) {
    return null;
  }

  const memo = new Map();

  function resolve(value) {
    if (typeof value === 'number' && Number.isInteger(value)) {
      if (value < 0 || value >= dataArray.length) {
        return null;
      }
      if (memo.has(value)) {
        return memo.get(value);
      }

      const raw = dataArray[value];
      if (raw === null || raw === undefined || typeof raw !== 'object') {
        return raw;
      }

      if (Array.isArray(raw)) {
        if (raw.length >= 2 && raw[0] === 'Date') {
          return raw[1];
        }
        if (raw.length >= 1 && raw[0] === 'Promise') {
          return null;
        }
        const out = [];
        memo.set(value, out);
        for (let i = 0; i < raw.length; i += 1) {
          out.push(resolve(raw[i]));
        }
        return out;
      }

      const out = {};
      memo.set(value, out);
      for (const [k, v] of Object.entries(raw)) {
        out[k] = resolve(v);
      }
      return out;
    }

    return value;
  }

  return resolve(0);
}

function extractManaPoolNodes(ndjsonText) {
  if (typeof ndjsonText !== 'string' || !ndjsonText.trim()) {
    return { productRoot: null, sessionRoot: null };
  }

  const lines = ndjsonText.split(/\r?\n/);
  let productDataArray = null;
  let sessionDataArray = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || obj.type !== 'data' || !Array.isArray(obj.nodes)) {
      continue;
    }

    for (const node of obj.nodes) {
      if (
        !node ||
        typeof node !== 'object' ||
        node.type !== 'data' ||
        !Array.isArray(node.data) ||
        !node.data[0] ||
        typeof node.data[0] !== 'object' ||
        Array.isArray(node.data[0])
      ) {
        continue;
      }

      const rootObj = node.data[0];
      if (!productDataArray && ('listings' in rootObj || 'product' in rootObj)) {
        productDataArray = node.data;
      }
      if (!sessionDataArray && ('user' in rootObj || 'session' in rootObj)) {
        sessionDataArray = node.data;
      }
      if (productDataArray && sessionDataArray) {
        break;
      }
    }

    if (productDataArray && sessionDataArray) break;
  }

  return {
    productRoot: productDataArray ? unflattenSvelteKitData(productDataArray) : null,
    sessionRoot: sessionDataArray ? unflattenSvelteKitData(sessionDataArray) : null,
  };
}

function extractManaPoolRoot(ndjsonText) {
  return extractManaPoolNodes(ndjsonText).productRoot;
}

function extractManaPoolSessionFromRoot(sessionRoot) {
  if (!sessionRoot) {
    return { signedIn: false, userId: null, isSeller: false };
  }
  const user = sessionRoot?.user || sessionRoot?.session?.user || null;
  const userId = typeof user?.id === 'string' && user.id.trim() ? user.id.trim() : null;
  if (userId) {
    return {
      signedIn: true,
      userId,
      isSeller: Boolean(user?.user_metadata?.is_seller),
    };
  }
  return { signedIn: false, userId: null, isSeller: false };
}

function getSealedMtgjsonIdFromRoot(root) {
  if (typeof root?.product?.id === 'string' && root.product.id.trim()) {
    return root.product.id.trim();
  }
  const listings = Array.isArray(root?.listings) ? root.listings : [];
  for (const l of listings) {
    if (typeof l?.product?.mtgjsonId === 'string' && l.product.mtgjsonId.trim()) {
      return l.product.mtgjsonId.trim();
    }
  }
  return null;
}

/**
 * Extract the MTGJSON sealed product UUID from Mana Pool's SvelteKit `__data.json` payload.
 *
 * @param {string} ndjsonText
 * @returns {string | null}
 */
export function parseManaPoolSealedId(ndjsonText) {
  const root = extractManaPoolRoot(ndjsonText);
  return root ? getSealedMtgjsonIdFromRoot(root) : null;
}

function buildManaPoolDepthFromRoot(root, sealedMtgjsonId) {
  const rawListings = Array.isArray(root?.listings) ? root.listings : [];
  if (rawListings.length === 0) {
    return null;
  }

  const validRaw = rawListings.filter(
    (l) =>
      l &&
      typeof l === 'object' &&
      typeof l.priceCents === 'number' &&
      Number.isFinite(l.priceCents) &&
      l.priceCents > 0 &&
      typeof l.quantityAvailable === 'number' &&
      Number.isFinite(l.quantityAvailable) &&
      l.quantityAvailable > 0
  );

  if (validRaw.length === 0) {
    return null;
  }

  const enRaw = validRaw.filter(
    (l) => !l.product?.languageId || l.product.languageId === 'EN'
  );
  if (enRaw.length === 0) {
    return null;
  }

  const listings = enRaw
    .map((l) => {
      const country =
        typeof l.country === 'string' && l.country.trim() ? l.country.trim().toUpperCase() : 'US';
      const price = roundCents(l.priceCents / 100);
      const shippingPrice = calcManaPoolSealedShipping(price, country);
      const landedPrice = roundCents(price + shippingPrice);
      return {
        price,
        shippingPrice,
        landedPrice,
        quantity: Math.round(l.quantityAvailable),
        sellerId: l.sellerId || null,
        country,
        languageId: l.product?.languageId || 'EN',
      };
    })
    .sort((a, b) => a.landedPrice - b.landedPrice || a.price - b.price);

  const totalListings = listings.length;
  const sellerIds = new Set(listings.map((l) => l.sellerId).filter(Boolean));
  const sellerCount = sellerIds.size > 0 ? sellerIds.size : totalListings;

  let totalQuantity = 0;
  let fifthUnitPrice = null;
  let lowestBasePrice = Infinity;
  const topListings = [];

  for (const item of listings) {
    totalQuantity += item.quantity;
    if (item.price < lowestBasePrice) {
      lowestBasePrice = item.price;
    }
    if (fifthUnitPrice === null && totalQuantity >= 5) {
      fifthUnitPrice = item.landedPrice;
    }
    if (topListings.length < 5) {
      topListings.push({
        ...item,
        cumulativeQty: totalQuantity,
      });
    }
  }

  const lowestTotalPrice = listings[0]?.landedPrice ?? null;
  const lowestTotalBasePrice = listings[0]?.price ?? null;
  const lowestTotalShipping = listings[0]?.shippingPrice ?? null;
  const lowestTotalCountry = listings[0]?.country ?? 'US';

  return {
    sealedMtgjsonId,
    totalListings,
    sellerCount,
    totalQuantity,
    lowPrice: lowestTotalPrice,
    lowestBasePrice: Number.isFinite(lowestBasePrice) ? lowestBasePrice : null,
    lowestTotalPrice,
    lowestTotalBasePrice,
    lowestTotalShipping,
    lowestTotalCountry,
    medianPrice: calcListedMedian(listings.map((l) => l.landedPrice)),
    fifthUnitPrice,
    topListings,
    listings: listings.map(({ price, shippingPrice, landedPrice, quantity, sellerId, country }) => ({
      price,
      shippingPrice,
      landedPrice,
      quantity,
      sellerId,
      country,
    })),
    bands: buildDepthBands(listings, 'landedPrice'),
  };
}

/**
 * Parse Mana Pool's SvelteKit `__data.json` NDJSON payload once and return both
 * the depth breakdown (if listings exist) and the MTGJSON sealed product UUID.
 *
 * @param {string} ndjsonText
 * @returns {{ depth: ReturnType<typeof parseManaPoolDepthPayload>, sealedMtgjsonId: string | null }}
 */
export function parseManaPoolPageData(ndjsonText) {
  const { productRoot, sessionRoot } = extractManaPoolNodes(ndjsonText);
  const session = extractManaPoolSessionFromRoot(sessionRoot);
  if (!productRoot) {
    return { depth: null, sealedMtgjsonId: null, session };
  }
  const sealedMtgjsonId = getSealedMtgjsonIdFromRoot(productRoot);
  const depth = buildManaPoolDepthFromRoot(productRoot, sealedMtgjsonId);
  return { depth, sealedMtgjsonId, session };
}

/**
 * Parse NDJSON payload from Mana Pool's SvelteKit `__data.json` endpoint for a sealed product.
 *
 * @param {string} ndjsonText
 */
export function parseManaPoolDepthPayload(ndjsonText) {
  return parseManaPoolPageData(ndjsonText).depth;
}

function isPhotoListing(row) {
  if (typeof row.listingType === 'string' && row.listingType.toLowerCase() !== 'standard') {
    return true;
  }
  if (Array.isArray(row.customData?.images) && row.customData.images.length > 0) {
    return true;
  }
  return false;
}

function isPhotoSale(row) {
  if (typeof row.listingType === 'string') {
    const normalized = row.listingType.toLowerCase();
    if (normalized === 'listingwithphotos' || normalized === 'custom') {
      return true;
    }
  }
  if (row.customListingId != null) {
    const id = String(row.customListingId).trim();
    if (id !== '' && id !== '0') {
      return true;
    }
  }
  return false;
}

/**
 * Normalize TCGplayer `v1/product/{id}/listings` response.
 *
 * @param {any} raw
 */
export function normalizeTcgplayerListings(raw) {
  const bucket = raw?.results?.[0];
  const rows = Array.isArray(bucket?.results) ? bucket.results : [];
  if (rows.length === 0) {
    return null;
  }

  let droppedPhotoCount = 0;

  const listings = rows
    .filter((row) => {
      if (!row || typeof row !== 'object') return false;
      if (isPhotoListing(row)) {
        droppedPhotoCount += 1;
        return false;
      }
      return (
        typeof row.price === 'number' &&
        Number.isFinite(row.price) &&
        row.price > 0 &&
        typeof row.quantity === 'number' &&
        Number.isFinite(row.quantity) &&
        row.quantity > 0
      );
    })
    .map((row) => {
      const price = roundCents(row.price);
      const shippingPrice = roundCents(
        typeof row.shippingPrice === 'number' && Number.isFinite(row.shippingPrice)
          ? row.shippingPrice
          : 0
      );
      return {
        price,
        shippingPrice,
        landedPrice: roundCents(price + shippingPrice),
        quantity: Math.round(Number(row.quantity) || 0),
        sellerName: row.sellerName || null,
        sellerRating: typeof row.sellerRating === 'number' ? row.sellerRating : null,
        goldSeller: Boolean(row.goldSeller),
        verifiedSeller: Boolean(row.verifiedSeller),
        directSeller: Boolean(row.directSeller),
      };
    })
    .filter((row) => row.quantity > 0)
    .sort((a, b) => a.landedPrice - b.landedPrice || a.price - b.price);

  if (listings.length === 0) {
    return null;
  }

  const totalListings =
    typeof bucket?.totalResults === 'number' && Number.isFinite(bucket.totalResults)
      ? Math.max(listings.length, Math.round(bucket.totalResults) - droppedPhotoCount)
      : listings.length;

  let topDepthQty = 0;
  let verifiedFloor = null;
  let fifthUnitPrice = null;
  let lowestBasePrice = Infinity;
  const topListings = [];

  for (const row of listings) {
    topDepthQty += row.quantity;
    if (row.price < lowestBasePrice) {
      lowestBasePrice = row.price;
    }
    if (verifiedFloor === null && (row.goldSeller || row.verifiedSeller)) {
      verifiedFloor = row.landedPrice;
    }
    if (fifthUnitPrice === null && topDepthQty >= 5) {
      fifthUnitPrice = row.landedPrice;
    }
    if (topListings.length < 5) {
      topListings.push({
        ...row,
        cumulativeQty: topDepthQty,
      });
    }
  }

  const lowestTotalPrice = listings[0]?.landedPrice ?? null;

  return {
    totalListings,
    fetchedListings: listings.length,
    totalQuantity: topDepthQty,
    topDepthQty,
    isPartial: totalListings > listings.length,
    lowPrice: lowestTotalPrice,
    lowestBasePrice: Number.isFinite(lowestBasePrice) ? lowestBasePrice : null,
    lowestTotalPrice,
    verifiedFloor,
    fifthUnitPrice,
    topListings,
    bands: buildDepthBands(listings, 'landedPrice'),
  };
}

/**
 * Normalize TCGplayer `v2/product/{id}/latestsales` response.
 *
 * @param {any} raw
 */
export function normalizeTcgplayerLatestSales(raw) {
  const rows = Array.isArray(raw?.data) ? raw.data : [];
  if (rows.length === 0) {
    return null;
  }

  const sales = rows
    .filter(
      (row) =>
        row &&
        typeof row === 'object' &&
        !isPhotoSale(row) &&
        typeof row.purchasePrice === 'number' &&
        Number.isFinite(row.purchasePrice)
    )
    .map((row) => {
      const purchasePrice = roundCents(row.purchasePrice);
      const shippingPrice = roundCents(
        typeof row.shippingPrice === 'number' && Number.isFinite(row.shippingPrice)
          ? row.shippingPrice
          : 0
      );
      return {
        purchasePrice,
        shippingPrice,
        landedPrice: roundCents(purchasePrice + shippingPrice),
        quantity: Math.max(1, Math.round(Number(row.quantity) || 1)),
        orderDate: row.orderDate || null,
      };
    })
    .slice(0, MAX_RECENT_SALES);

  if (sales.length === 0) {
    return null;
  }

  let totalUnitsSold = 0;
  let weightedSum = 0;
  let minLandedPrice = Infinity;
  let maxLandedPrice = -Infinity;

  for (const s of sales) {
    totalUnitsSold += s.quantity;
    weightedSum += s.landedPrice * s.quantity;
    if (s.landedPrice < minLandedPrice) minLandedPrice = s.landedPrice;
    if (s.landedPrice > maxLandedPrice) maxLandedPrice = s.landedPrice;
  }

  return {
    count: sales.length,
    totalUnitsSold,
    lastSalePrice: sales[0]?.landedPrice ?? null,
    lastSaleDate: sales[0]?.orderDate ?? null,
    avgLandedPrice: totalUnitsSold > 0 ? roundCents(weightedSum / totalUnitsSold) : null,
    minLandedPrice: Number.isFinite(minLandedPrice) ? minLandedPrice : null,
    maxLandedPrice: Number.isFinite(maxLandedPrice) ? maxLandedPrice : null,
    recentSales: sales,
  };
}

/**
 * Normalize Mana Pool Supabase `views.recent_sales_sealed` response.
 *
 * @param {any} raw
 */
export function normalizeManaPoolRecentSales(raw) {
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
  if (rows.length === 0) {
    return null;
  }

  const validRows = rows.filter((row) => {
    if (!row || typeof row !== 'object') return false;
    if (typeof row.price !== 'number' || !Number.isFinite(row.price) || row.price <= 0) {
      return false;
    }
    const rawQty = row.quantity == null ? 1 : Number(row.quantity);
    return Number.isFinite(rawQty) && rawQty > 0;
  });

  if (validRows.length === 0) {
    return null;
  }

  const enRows = validRows.filter((row) => !row.language_id || row.language_id === 'EN');
  if (enRows.length === 0) {
    return null;
  }

  const sales = enRows
    .map((row) => {
      const price = roundCents(row.price / 100);
      const quantity = Math.max(1, Math.round(row.quantity == null ? 1 : Number(row.quantity)));
      const orderSubtotal = roundCents(price * quantity);
      const orderShipping = calcManaPoolSealedShipping(orderSubtotal, 'US');
      const shippingPerUnit = roundCents(orderShipping / quantity);
      const landedPrice = roundCents(price + orderShipping / quantity);
      return {
        price,
        orderSubtotal,
        orderShipping,
        shippingPerUnit,
        landedPrice,
        quantity,
        orderDate: row.created_at || null,
        languageId: row.language_id || 'EN',
      };
    })
    .slice(0, MAX_RECENT_SALES);

  let totalUnitsSold = 0;
  let weightedSum = 0;
  let minLandedPrice = Infinity;
  let maxLandedPrice = -Infinity;

  for (const s of sales) {
    totalUnitsSold += s.quantity;
    weightedSum += s.price * s.quantity + s.orderShipping;
    if (s.landedPrice < minLandedPrice) minLandedPrice = s.landedPrice;
    if (s.landedPrice > maxLandedPrice) maxLandedPrice = s.landedPrice;
  }

  return {
    count: sales.length,
    totalUnitsSold,
    lastSalePrice: sales[0]?.landedPrice ?? null,
    lastSaleDate: sales[0]?.orderDate ?? null,
    avgLandedPrice: totalUnitsSold > 0 ? roundCents(weightedSum / totalUnitsSold) : null,
    minLandedPrice: Number.isFinite(minLandedPrice) ? minLandedPrice : null,
    maxLandedPrice: Number.isFinite(maxLandedPrice) ? maxLandedPrice : null,
    recentSales: sales,
  };
}

