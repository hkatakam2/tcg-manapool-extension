import test from 'node:test';
import assert from 'node:assert/strict';
import { roundCents, escapeHtml, safeHttpUrl } from '../lib/format.js';

test('roundCents rounds floating-point values to 2 decimal places', () => {
  assert.equal(roundCents(1.005), 1.01);
  assert.equal(roundCents(12.344), 12.34);
  assert.equal(roundCents(12.345), 12.35);
  assert.equal(roundCents('9.999'), 10);
  assert.equal(roundCents(0), 0);
});

test('escapeHtml escapes &, <, >, double quotes, and single quotes', () => {
  assert.equal(
    escapeHtml(`<a href="x" title='y'>&</a>`),
    '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;'
  );
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
});

test('safeHttpUrl allows trimmed http/https URLs and rejects unsafe or invalid values', () => {
  assert.equal(safeHttpUrl('https://www.ebay.com/itm/123'), 'https://www.ebay.com/itm/123');
  assert.equal(safeHttpUrl('  http://example.com/item?a=1  '), 'http://example.com/item?a=1');

  assert.equal(safeHttpUrl('javascript:alert(1)'), '');
  assert.equal(safeHttpUrl('JAVASCRIPT:alert(1)'), '');
  assert.equal(safeHttpUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(safeHttpUrl('file:///etc/passwd'), '');
  assert.equal(safeHttpUrl('/relative/path'), '');
  assert.equal(safeHttpUrl('not a url'), '');
  assert.equal(safeHttpUrl(''), '');
  assert.equal(safeHttpUrl(null), '');
  assert.equal(safeHttpUrl(undefined), '');
});
