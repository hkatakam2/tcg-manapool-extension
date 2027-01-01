import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeHistoryStats,
  normalizeTcgplayerPriceHistory,
  normalizeManaPoolPriceHistory,
  buildSparklineModel,
  formatCompactRange,
  formatShortChartDate,
  resolveHistoryHover,
} from '../lib/history.js';

test('normalizeTcgplayerPriceHistory prefers English Unopened SKU, excludes zero-sale buckets, and uses landed prices', () => {
  const raw = {
    count: 2,
    result: [
      {
        skuId: '1',
        language: 'Japanese',
        condition: 'Unopened',
        totalQuantitySold: '99',
        buckets: [
          {
            bucketStartDate: '2026-12-20',
            marketPrice: '20.00',
            quantitySold: '5',
            lowSalePriceWithShipping: '22.00',
            highSalePriceWithShipping: '24.00',
          },
        ],
      },
      {
        skuId: '2',
        language: 'English',
        condition: 'Unopened',
        totalQuantitySold: '12',
        buckets: [
          // Newest first, includes zero-sale and zero-shipping buckets that must be skipped
          {
            bucketStartDate: '2026-12-30',
            marketPrice: '50.00',
            quantitySold: '0',
            lowSalePriceWithShipping: '0',
            highSalePriceWithShipping: '0',
          },
          {
            bucketStartDate: '2026-12-29',
            marketPrice: '40.00',
            quantitySold: '2',
            lowSalePriceWithShipping: '0',
            highSalePriceWithShipping: '0',
          },
          {
            bucketStartDate: '2026-12-28',
            marketPrice: '39.00',
            quantitySold: '4',
            lowSalePriceWithShipping: '44.00',
            highSalePriceWithShipping: '46.00',
          },
          {
            bucketStartDate: '2026-12-20',
            marketPrice: '35.00',
            quantitySold: '6',
            lowSalePriceWithShipping: '40.00',
            highSalePriceWithShipping: '40.00',
          },
        ],
      },
    ],
  };

  const hist = normalizeTcgplayerPriceHistory(raw, '1M');
  assert.ok(hist);
  assert.equal(hist.window, '1M');
  assert.equal(hist.pointCount, 2);
  assert.equal(hist.totalUnitsSold, 12);
  assert.equal(hist.isTruncated, false);
  // Sorted ascending
  assert.equal(hist.points[0].date, '2026-12-20');
  assert.equal(hist.points[0].price, 40);
  assert.equal(hist.points[1].date, '2026-12-28');
  assert.equal(hist.points[1].price, 45);
  assert.equal(hist.minPrice, 40);
  assert.equal(hist.maxPrice, 46);
  assert.equal(hist.changePct, 12.5);
});

test('normalizeTcgplayerPriceHistory returns null on empty/invalid input', () => {
  assert.equal(normalizeTcgplayerPriceHistory(null, '1M'), null);
  assert.equal(normalizeTcgplayerPriceHistory({ result: [] }, '1M'), null);
  assert.equal(
    normalizeTcgplayerPriceHistory(
      {
        result: [
          {
            language: 'English',
            condition: 'Unopened',
            totalQuantitySold: '0',
            buckets: [
              {
                bucketStartDate: '2026-12-30',
                marketPrice: '42.00',
                quantitySold: '0',
                lowSalePriceWithShipping: '0',
                highSalePriceWithShipping: '0',
              },
            ],
          },
        ],
      },
      '1M'
    ),
    null
  );
});

test('computeHistoryStats returns null changePct when fewer than 2 points or span < 3 days', () => {
  const day = 86_400_000;
  const single = computeHistoryStats([{ ts: 100 * day, date: '2026-04-11', price: 50, quantity: 1 }], 1);
  assert.equal(single.changePct, null);
  assert.equal(single.minPrice, 50);
  assert.equal(single.maxPrice, 50);

  const shortSpan = computeHistoryStats(
    [
      { ts: 100 * day, date: '2026-04-11', price: 50, quantity: 1 },
      { ts: 101 * day, date: '2026-04-12', price: 75, quantity: 1 },
    ],
    2
  );
  assert.equal(shortSpan.changePct, null);
});

test('computeHistoryStats averages first and last buckets when >= 6 points', () => {
  const day = 86_400_000;
  // 6 points: first 2 avg = (100 + 100)/2 = 100; last 2 avg = (110 + 130)/2 = 120 -> +20%
  const points = [0, 2, 4, 6, 8, 10].map((d, i) => ({
    ts: d * day,
    date: `2026-01-${String(d + 1).padStart(2, '0')}`,
    price: [100, 100, 105, 108, 110, 130][i],
    quantity: 1,
  }));
  const stats = computeHistoryStats(points, 6);
  assert.equal(stats.changePct, 20);
});

test('normalizeManaPoolPriceHistory filters EN, applies US shipping rules, buckets by window, and respects cutoff', () => {
  const nowMs = Date.parse('2026-12-31T12:00:00Z');
  const rows = [
    // Under $60 subtotal (1 x $40.00 = $40.00 -> +$9.99 = $49.99 landed)
    { created_at: '2026-12-20T00:00:00Z', price: 4000, quantity: 1, language_id: 'EN' },
    // Multi-unit order crossing $60 threshold (2 x $40.00 = $80.00 -> free ship = $40.00/ea)
    { created_at: '2026-12-28T00:00:00Z', price: 4000, quantity: 2, language_id: 'EN' },
    // Non-EN must be excluded
    { created_at: '2026-12-29T00:00:00Z', price: 2000, quantity: 5, language_id: 'JP' },
    // Older than 30d must be excluded in 1M, included in 3M
    { created_at: '2026-11-10T00:00:00Z', price: 3500, quantity: 1, language_id: 'EN' },
  ];

  const m1 = normalizeManaPoolPriceHistory(rows, '1M', { nowMs, isTruncated: true });
  assert.ok(m1);
  assert.equal(m1.window, '1M');
  assert.equal(m1.isTruncated, true);
  assert.equal(m1.totalUnitsSold, 3);
  assert.equal(m1.pointCount, 2);
  assert.equal(m1.points[0].price, 49.99);
  assert.equal(m1.points[1].price, 40);
  assert.equal(m1.minPrice, 40);
  assert.equal(m1.maxPrice, 49.99);
  assert.equal(m1.changePct, -20);

  const m3 = normalizeManaPoolPriceHistory(rows, '3M', { nowMs, isTruncated: false });
  assert.ok(m3);
  assert.equal(m3.totalUnitsSold, 4);
  assert.equal(m3.pointCount, 3);
});

test('buildSparklineModel shares axes across asymmetric series and handles single-point and flat-line cases', () => {
  const empty = buildSparklineModel({ tcg: null, mp: null });
  assert.equal(empty.hasData, false);

  const dual = buildSparklineModel({
    tcg: {
      points: [
        { ts: 1000, price: 40 },
        { ts: 3000, price: 60 },
      ],
    },
    mp: {
      points: [{ ts: 2000, price: 50 }],
    },
    width: 100,
    height: 50,
    padX: 10,
    padY: 5,
  });
  assert.equal(dual.hasData, true);
  assert.equal(dual.minPrice, 40);
  assert.equal(dual.maxPrice, 60);
  assert.equal(dual.tcg.pointCount, 2);
  assert.equal(dual.tcg.polyline, '10,45 90,5');
  assert.equal(dual.mp.pointCount, 1);
  assert.equal(dual.mp.polyline, '');
  assert.deepEqual(dual.mp.dot, { cx: 50, cy: 25 });

  const flat = buildSparklineModel({
    tcg: {
      points: [
        { ts: 1000, price: 42 },
        { ts: 2000, price: 42 },
      ],
    },
    width: 100,
    height: 50,
    padX: 10,
    padY: 5,
  });
  assert.equal(flat.tcg.polyline, '10,25 90,25');
});

test('formatCompactRange formats standard and $1,000+ ranges compactly', () => {
  assert.equal(formatCompactRange(null, null), '—');
  assert.equal(formatCompactRange(42.5, 42.5), '$42.50');
  assert.equal(formatCompactRange(38.5, 45.38), '$38.50–$45.38');
  assert.equal(formatCompactRange(1050.2, 1290.8), '$1,050–$1,291');
});

test('formatShortChartDate formats UTC timestamps cleanly', () => {
  assert.equal(formatShortChartDate(Date.parse('2026-12-18T00:00:00Z')), 'Dec 18');
  assert.equal(formatShortChartDate(Date.parse('2027-01-01T23:59:59Z')), 'Jan 1');
  assert.equal(formatShortChartDate(NaN), '');
  assert.equal(formatShortChartDate(null), '');
});

test('buildSparklineModel builds 1, 2, or 3 dateTicks and retains point coords', () => {
  const day = 86_400_000;
  const d0 = Date.parse('2026-12-01T00:00:00Z');

  const single = buildSparklineModel({
    tcg: { points: [{ ts: d0, date: '2026-12-01', price: 42, quantity: 3 }] },
  });
  assert.equal(single.dateTicks.length, 1);
  assert.equal(single.dateTicks[0].label, 'Dec 1');
  assert.equal(single.tcg.coords.length, 1);
  assert.equal(single.tcg.coords[0].quantity, 3);

  const shortSpan = buildSparklineModel({
    tcg: {
      points: [
        { ts: d0, date: '2026-12-01', price: 42, quantity: 1 },
        { ts: d0 + day, date: '2026-12-02', price: 44, quantity: 2 },
      ],
    },
  });
  assert.deepEqual(
    shortSpan.dateTicks.map((t) => t.label),
    ['Dec 1', 'Dec 2']
  );

  const normal = buildSparklineModel({
    tcg: {
      points: [
        { ts: d0, date: '2026-12-01', price: 40, quantity: 5 },
        { ts: d0 + 30 * day, date: '2026-12-31', price: 46, quantity: 4 },
      ],
    },
  });
  assert.equal(normal.dateTicks.length, 3);
  assert.equal(normal.dateTicks[0].label, 'Dec 1');
  assert.equal(normal.dateTicks[1].label, 'Dec 16');
  assert.equal(normal.dateTicks[2].label, 'Dec 31');
});

test('resolveHistoryHover snaps to aligned pair, single series when far apart, and returns null when empty', () => {
  const empty = buildSparklineModel({ tcg: null, mp: null });
  assert.equal(resolveHistoryHover(empty, 100), null);

  const day = 86_400_000;
  const d0 = Date.parse('2026-12-01T00:00:00Z');
  const model = buildSparklineModel({
    tcg: {
      points: [
        { ts: d0, date: '2026-12-01', price: 40, quantity: 5 },
        { ts: d0 + 10 * day, date: '2026-12-11', price: 44, quantity: 3 },
        { ts: d0 + 20 * day, date: '2026-12-21', price: 42, quantity: 4 },
      ],
    },
    mp: {
      points: [
        { ts: d0 + 10 * day, date: '2026-12-11', price: 47, quantity: 2 },
        { ts: d0 + 20 * day, date: '2026-12-21', price: 46, quantity: 1 },
      ],
    },
    width: 344,
    height: 68,
    padX: 6,
    padY: 6,
  });

  // Hovering near middle date (aligned TCG + MP)
  const both = resolveHistoryHover(model, model.tcg.coords[1].x);
  assert.ok(both);
  assert.equal(both.dateLabel, 'Dec 11');
  assert.equal(both.tcg?.price, 44);
  assert.equal(both.tcg?.quantity, 3);
  assert.equal(both.mp?.price, 47);
  assert.equal(both.mp?.quantity, 2);

  // Hovering near first date (TCG only; MP is far away > 18px)
  const tcgOnly = resolveHistoryHover(model, model.tcg.coords[0].x);
  assert.ok(tcgOnly);
  assert.equal(tcgOnly.dateLabel, 'Dec 1');
  assert.equal(tcgOnly.tcg?.price, 40);
  assert.equal(tcgOnly.mp, null);

  // Hovering explicitly on MP-only coordinate with a distant TCG point
  const sparseModel = buildSparklineModel({
    tcg: { points: [{ ts: d0, date: '2026-12-01', price: 40, quantity: 2 }] },
    mp: { points: [{ ts: d0 + 20 * day, date: '2026-12-21', price: 45, quantity: 1 }] },
    width: 344,
    height: 68,
    padX: 6,
    padY: 6,
  });
  const mpOnly = resolveHistoryHover(sparseModel, sparseModel.mp.coords[0].x);
  assert.ok(mpOnly);
  assert.equal(mpOnly.dateLabel, 'Dec 21');
  assert.equal(mpOnly.tcg, null);
  assert.equal(mpOnly.mp?.price, 45);
});
