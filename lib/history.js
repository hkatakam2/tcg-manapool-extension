import { calcManaPoolSealedShipping } from './depth.js';

const DAY_MS = 86_400_000;
const MIN_TREND_SPAN_MS = 3 * DAY_MS;

function roundCents(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export const HISTORY_WINDOWS = Object.freeze({
  '1M': Object.freeze({ key: '1M', label: '1M', days: 30, tcgRange: 'month', bucketDays: 1 }),
  '3M': Object.freeze({ key: '3M', label: '3M', days: 90, tcgRange: 'quarter', bucketDays: 3 }),
  '6M': Object.freeze({ key: '6M', label: '6M', days: 180, tcgRange: 'semi-annual', bucketDays: 7 }),
  '1Y': Object.freeze({ key: '1Y', label: '1Y', days: 365, tcgRange: 'annual', bucketDays: 7 }),
});

export function getHistoryWindow(windowKey) {
  return HISTORY_WINDOWS[windowKey] || HISTORY_WINDOWS['1M'];
}

/**
 * Compute summary stats and trend percentage from chronologically sorted landed-price points.
 *
 * @param {Array<{ ts: number, date: string, price: number, lowPrice?: number, highPrice?: number, quantity?: number }>} points
 * @param {number} totalUnitsSold
 * @param {{ windowKey?: string, isTruncated?: boolean }} [options]
 */
export function computeHistoryStats(
  points,
  totalUnitsSold,
  { windowKey = '1M', isTruncated = false } = {}
) {
  const validPoints = Array.isArray(points)
    ? points
        .filter(
          (p) =>
            p &&
            Number.isFinite(p.ts) &&
            typeof p.price === 'number' &&
            Number.isFinite(p.price) &&
            p.price > 0
        )
        .sort((a, b) => a.ts - b.ts)
    : [];

  let minPrice = Infinity;
  let maxPrice = -Infinity;

  for (const p of validPoints) {
    const low =
      typeof p.lowPrice === 'number' && Number.isFinite(p.lowPrice) && p.lowPrice > 0
        ? p.lowPrice
        : p.price;
    const high =
      typeof p.highPrice === 'number' && Number.isFinite(p.highPrice) && p.highPrice > 0
        ? p.highPrice
        : p.price;
    if (low < minPrice) minPrice = low;
    if (high > maxPrice) maxPrice = high;
  }

  let changePct = null;
  if (validPoints.length >= 2) {
    const first = validPoints[0];
    const last = validPoints[validPoints.length - 1];
    if (last.ts - first.ts >= MIN_TREND_SPAN_MS) {
      let startAvg = first.price;
      let endAvg = last.price;
      if (validPoints.length >= 6) {
        const k = Math.min(3, Math.floor(validPoints.length / 3));
        startAvg =
          validPoints.slice(0, k).reduce((sum, p) => sum + p.price, 0) / k;
        endAvg =
          validPoints.slice(validPoints.length - k).reduce((sum, p) => sum + p.price, 0) / k;
      }
      if (startAvg > 0) {
        changePct = Math.round(((endAvg - startAvg) / startAvg) * 1000) / 10;
      }
    }
  }

  const normalizedUnits =
    typeof totalUnitsSold === 'number' && Number.isFinite(totalUnitsSold) && totalUnitsSold >= 0
      ? Math.round(totalUnitsSold)
      : 0;

  return {
    window: getHistoryWindow(windowKey).key,
    pointCount: validPoints.length,
    totalUnitsSold: normalizedUnits,
    isTruncated: Boolean(isTruncated),
    minPrice: Number.isFinite(minPrice) ? roundCents(minPrice) : null,
    maxPrice: Number.isFinite(maxPrice) ? roundCents(maxPrice) : null,
    latestPrice: validPoints.length > 0 ? roundCents(validPoints[validPoints.length - 1].price) : null,
    changePct,
    points: validPoints,
  };
}

function selectTcgplayerSku(results) {
  if (!Array.isArray(results) || results.length === 0) return null;
  const enUnopened = results.find(
    (r) =>
      r &&
      typeof r === 'object' &&
      r.language === 'English' &&
      r.condition === 'Unopened'
  );
  if (enUnopened) return enUnopened;
  const enAny = results.find(
    (r) => r && typeof r === 'object' && r.language === 'English'
  );
  if (enAny) return enAny;
  return results.find((r) => r && typeof r === 'object') || null;
}

/**
 * Normalize TCGplayer `infinite-api.tcgplayer.com/price/history/{id}/detailed` response.
 * Uses landed prices (with shipping) strictly — never falls back to item-only `marketPrice`.
 *
 * @param {any} raw
 * @param {string} [windowKey='1M']
 */
export function normalizeTcgplayerPriceHistory(raw, windowKey = '1M') {
  const sku = selectTcgplayerSku(raw?.result);
  if (!sku || !Array.isArray(sku.buckets)) {
    return null;
  }

  const points = [];
  let bucketUnitsSum = 0;

  for (const b of sku.buckets) {
    if (!b || typeof b !== 'object') continue;
    const qty = Number(b.quantitySold);
    const hasQty = Number.isFinite(qty) && qty > 0;
    if (hasQty) {
      bucketUnitsSum += Math.round(qty);
    }

    const lowShip = Number(b.lowSalePriceWithShipping);
    const highShip = Number(b.highSalePriceWithShipping);
    const hasLow = Number.isFinite(lowShip) && lowShip > 0;
    const hasHigh = Number.isFinite(highShip) && highShip > 0;

    if (!hasQty || (!hasLow && !hasHigh)) {
      continue;
    }

    const dateStr = typeof b.bucketStartDate === 'string' ? b.bucketStartDate.trim() : '';
    const ts = dateStr ? Date.parse(`${dateStr}T00:00:00Z`) : NaN;
    if (!Number.isFinite(ts)) continue;

    const lowPrice = roundCents(hasLow ? lowShip : highShip);
    const highPrice = roundCents(hasHigh ? highShip : lowShip);
    const price = roundCents((lowPrice + highPrice) / 2);

    points.push({
      ts,
      date: dateStr,
      price,
      lowPrice: Math.min(lowPrice, highPrice),
      highPrice: Math.max(lowPrice, highPrice),
      quantity: Math.round(qty),
    });
  }

  points.sort((a, b) => a.ts - b.ts);

  const rawTotal = Number(sku.totalQuantitySold);
  const totalUnitsSold =
    sku.totalQuantitySold != null &&
    sku.totalQuantitySold !== '' &&
    Number.isFinite(rawTotal) &&
    rawTotal >= 0
      ? Math.round(rawTotal)
      : bucketUnitsSum;

  if (points.length === 0 && totalUnitsSold === 0) {
    return null;
  }

  return computeHistoryStats(points, totalUnitsSold, {
    windowKey,
    isTruncated: false,
  });
}

/**
 * Normalize Mana Pool Supabase `views.recent_sales_sealed` rows into chronological landed-price buckets.
 * Filters to English (`EN`) and applies US sealed shipping rules.
 *
 * @param {any} rawRows
 * @param {string} [windowKey='1M']
 * @param {{ nowMs?: number, isTruncated?: boolean }} [options]
 */
export function normalizeManaPoolPriceHistory(
  rawRows,
  windowKey = '1M',
  { nowMs = Date.now(), isTruncated = false } = {}
) {
  const rows = Array.isArray(rawRows) ? rawRows : Array.isArray(rawRows?.data) ? rawRows.data : [];
  if (rows.length === 0) {
    return null;
  }

  const win = getHistoryWindow(windowKey);
  const minTs = nowMs - win.days * DAY_MS;
  const maxTs = nowMs + DAY_MS;
  const bucketMs = win.bucketDays * DAY_MS;

  const buckets = new Map();
  let totalUnitsSold = 0;

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.language_id && row.language_id !== 'EN') continue;
    if (typeof row.price !== 'number' || !Number.isFinite(row.price) || row.price <= 0) {
      continue;
    }
    const rawQty = row.quantity == null ? 1 : Number(row.quantity);
    if (!Number.isFinite(rawQty) || rawQty <= 0) continue;

    const ts = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN;
    if (!Number.isFinite(ts) || ts < minTs || ts > maxTs) continue;

    const quantity = Math.max(1, Math.round(rawQty));
    const itemPrice = roundCents(row.price / 100);
    const orderSubtotal = roundCents(itemPrice * quantity);
    const orderShipping = calcManaPoolSealedShipping(orderSubtotal, 'US');
    const landedPrice = roundCents(itemPrice + orderShipping / quantity);

    totalUnitsSold += quantity;

    const bucketTs = Math.floor(ts / bucketMs) * bucketMs;
    let bucket = buckets.get(bucketTs);
    if (!bucket) {
      bucket = {
        ts: bucketTs,
        date: new Date(bucketTs).toISOString().slice(0, 10),
        weightedSum: 0,
        quantity: 0,
        lowPrice: landedPrice,
        highPrice: landedPrice,
      };
      buckets.set(bucketTs, bucket);
    }

    bucket.weightedSum += landedPrice * quantity;
    bucket.quantity += quantity;
    if (landedPrice < bucket.lowPrice) bucket.lowPrice = landedPrice;
    if (landedPrice > bucket.highPrice) bucket.highPrice = landedPrice;
  }

  if (buckets.size === 0) {
    return null;
  }

  const points = [...buckets.values()]
    .sort((a, b) => a.ts - b.ts)
    .map((b) => ({
      ts: b.ts,
      date: b.date,
      price: roundCents(b.weightedSum / b.quantity),
      lowPrice: roundCents(b.lowPrice),
      highPrice: roundCents(b.highPrice),
      quantity: b.quantity,
    }));

  return computeHistoryStats(points, totalUnitsSold, {
    windowKey: win.key,
    isTruncated,
  });
}

const SHORT_MONTHS = Object.freeze([
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]);

/**
 * Format a timestamp as a compact UTC `Mon D` label (e.g. `Dec 18`, `Jan 1`).
 *
 * @param {number} ts
 */
export function formatShortChartDate(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function roundCoord(n) {
  return Math.round(n * 10) / 10;
}

function buildSeriesSvgData(points, mapX, mapY) {
  const count = points.length;
  if (count === 0) {
    return { polyline: '', dot: null, pointCount: 0, coords: [] };
  }
  const coords = points.map((p) => ({
    x: roundCoord(mapX(p.ts)),
    y: roundCoord(mapY(p.price)),
    ts: p.ts,
    date: typeof p.date === 'string' ? p.date : '',
    price: p.price,
    lowPrice: p.lowPrice ?? p.price,
    highPrice: p.highPrice ?? p.price,
    quantity: typeof p.quantity === 'number' && Number.isFinite(p.quantity) ? p.quantity : null,
  }));
  if (count === 1) {
    return {
      polyline: '',
      dot: { cx: coords[0].x, cy: coords[0].y },
      pointCount: 1,
      coords,
    };
  }
  const polyline = coords.map((c) => `${c.x},${c.y}`).join(' ');
  return { polyline, dot: null, pointCount: count, coords };
}

function buildDateTicks(minTs, maxTs) {
  if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) return [];
  if (minTs === maxTs) {
    return [{ ts: minTs, label: formatShortChartDate(minTs) }];
  }
  if (maxTs - minTs < 2 * DAY_MS) {
    return [
      { ts: minTs, label: formatShortChartDate(minTs) },
      { ts: maxTs, label: formatShortChartDate(maxTs) },
    ];
  }
  const midTs = Math.round((minTs + maxTs) / 2);
  return [
    { ts: minTs, label: formatShortChartDate(minTs) },
    { ts: midTs, label: formatShortChartDate(midTs) },
    { ts: maxTs, label: formatShortChartDate(maxTs) },
  ];
}

/**
 * Build an inline SVG sparkline model with shared X (time) and Y (price) axes.
 *
 * @param {{ tcg?: any, mp?: any, width?: number, height?: number, padX?: number, padY?: number }} params
 */
export function buildSparklineModel({
  tcg = null,
  mp = null,
  width = 344,
  height = 68,
  padX = 6,
  padY = 6,
} = {}) {
  const tcgPoints = Array.isArray(tcg?.points) ? tcg.points : [];
  const mpPoints = Array.isArray(mp?.points) ? mp.points : [];
  const allPoints = [...tcgPoints, ...mpPoints];

  if (allPoints.length === 0) {
    return {
      hasData: false,
      width,
      height,
      minPrice: null,
      maxPrice: null,
      minTs: null,
      maxTs: null,
      dateTicks: [],
      tcg: { polyline: '', dot: null, pointCount: 0, coords: [] },
      mp: { polyline: '', dot: null, pointCount: 0, coords: [] },
    };
  }

  let minTs = Infinity;
  let maxTs = -Infinity;
  let minPrice = Infinity;
  let maxPrice = -Infinity;

  for (const p of allPoints) {
    if (p.ts < minTs) minTs = p.ts;
    if (p.ts > maxTs) maxTs = p.ts;
    if (p.price < minPrice) minPrice = p.price;
    if (p.price > maxPrice) maxPrice = p.price;
  }

  const innerW = Math.max(1, width - padX * 2);
  const innerH = Math.max(1, height - padY * 2);
  const tsSpan = maxTs - minTs;
  const priceSpan = maxPrice - minPrice;

  const mapX = (ts) => (tsSpan <= 0 ? padX + innerW / 2 : padX + ((ts - minTs) / tsSpan) * innerW);
  const mapY = (price) =>
    priceSpan <= 0 ? padY + innerH / 2 : padY + (1 - (price - minPrice) / priceSpan) * innerH;

  return {
    hasData: true,
    width,
    height,
    minPrice: roundCents(minPrice),
    maxPrice: roundCents(maxPrice),
    minTs,
    maxTs,
    dateTicks: buildDateTicks(minTs, maxTs),
    tcg: buildSeriesSvgData(tcgPoints, mapX, mapY),
    mp: buildSeriesSvgData(mpPoints, mapX, mapY),
  };
}

function findNearestCoord(coords, targetX) {
  if (!Array.isArray(coords) || coords.length === 0) return null;
  let best = coords[0];
  let bestDist = Math.abs(best.x - targetX);
  for (let i = 1; i < coords.length; i += 1) {
    const dist = Math.abs(coords[i].x - targetX);
    if (dist < bestDist) {
      best = coords[i];
      bestDist = dist;
    }
  }
  return { coord: best, dist: bestDist };
}

/**
 * Resolve the nearest hover crosshair position and matched series points for a given SVG X coordinate.
 *
 * @param {any} model
 * @param {number} targetX
 * @param {{ snapThresholdPx?: number }} [options]
 */
export function resolveHistoryHover(model, targetX, { snapThresholdPx = 18 } = {}) {
  if (!model?.hasData || typeof targetX !== 'number' || !Number.isFinite(targetX)) {
    return null;
  }

  const tcgNearest = findNearestCoord(model.tcg?.coords, targetX);
  const mpNearest = findNearestCoord(model.mp?.coords, targetX);
  if (!tcgNearest && !mpNearest) return null;

  let anchor;
  let anchorSide;
  if (tcgNearest && mpNearest) {
    if (tcgNearest.dist <= mpNearest.dist) {
      anchor = tcgNearest.coord;
      anchorSide = 'tcg';
    } else {
      anchor = mpNearest.coord;
      anchorSide = 'mp';
    }
  } else if (tcgNearest) {
    anchor = tcgNearest.coord;
    anchorSide = 'tcg';
  } else {
    anchor = mpNearest.coord;
    anchorSide = 'mp';
  }

  const matchedTcg =
    tcgNearest &&
    (anchorSide === 'tcg' || Math.abs(tcgNearest.coord.x - anchor.x) <= snapThresholdPx)
      ? tcgNearest.coord
      : null;
  const matchedMp =
    mpNearest &&
    (anchorSide === 'mp' || Math.abs(mpNearest.coord.x - anchor.x) <= snapThresholdPx)
      ? mpNearest.coord
      : null;

  return {
    x: anchor.x,
    ts: anchor.ts,
    date: anchor.date,
    dateLabel: formatShortChartDate(anchor.ts),
    tcg: matchedTcg,
    mp: matchedMp,
  };
}

function formatCompactPrice(val) {
  if (Math.abs(val) >= 1000) {
    return `$${Math.round(val).toLocaleString('en-US')}`;
  }
  return `$${val.toFixed(2)}`;
}

/**
 * Format a compact price range for narrow 360px side-panel columns.
 * Drops decimals for `$1,000+` values.
 *
 * @param {number | null | undefined} minPrice
 * @param {number | null | undefined} maxPrice
 */
export function formatCompactRange(minPrice, maxPrice) {
  const hasMin = typeof minPrice === 'number' && Number.isFinite(minPrice);
  const hasMax = typeof maxPrice === 'number' && Number.isFinite(maxPrice);
  if (!hasMin && !hasMax) return '—';
  if (hasMin && !hasMax) return formatCompactPrice(minPrice);
  if (!hasMin && hasMax) return formatCompactPrice(maxPrice);
  if (roundCents(minPrice) === roundCents(maxPrice)) {
    return formatCompactPrice(minPrice);
  }
  return `${formatCompactPrice(minPrice)}–${formatCompactPrice(maxPrice)}`;
}
