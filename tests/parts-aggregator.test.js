/**
 * Parts search (parts-aggregator) regression tests — Dec 26, 2026 fix.
 *
 * Locks in Chris's hard rules for the public parts finder:
 *  1. Supplier-blind: no source names, no markup, no outbound shopping
 *     links, no street address in ANY public response.
 *  2. No fabricated quotes: only real in-house inventory is returned;
 *     unknown parts get an honest no-results + quote-request path.
 *  3. Exact SKU lookup returns that item alone.
 *  4. Prices are the Shopify selling price, never the compare-at price.
 *
 * Run: node --test tests/parts-aggregator.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Isolated DB: db.js copies the bundled snapshot into DATA_DIR on first boot.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agg-test-'));
process.env.DATA_DIR = tmpDir;

const { db } = require('../src/db');
const { searchUniversalPartsAggregator } = require('../src/vin-intake-aggregator');

const FORBIDDEN_PUBLIC_STRINGS = [
  'Car-Part', 'car-part.com', 'LKQ', 'Worldpac', 'PartsTech', "O'Reilly",
  'NAPA', 'AutoZone', 'eBay Motors', 'PartsGeek', 'partsgeek.com', 'Amazon',
  'markup_pct', 'reference_url', 'supplier_name', 'supplier_key',
  '5115 66th', 'ebay.com/sch', 'amazon.com/s', 'commercial_wholesale'
];

function assertSupplierBlind(result, label) {
  const blob = JSON.stringify(result);
  for (const bad of FORBIDDEN_PUBLIC_STRINGS) {
    assert.ok(!blob.includes(bad), `${label}: public response leaks "${bad}"`);
  }
  for (const opt of result.results || []) {
    assert.equal(opt.channel, 'in_house_oem', `${label}: non in-house result present`);
    assert.ok(!('source_cost_usd' in opt), `${label}: public result exposes source cost`);
  }
}

function insertFixture(row) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO inventory_items (
      sku, title, category, condition, oem_part_number, verified_vin,
      photos_json, price_we_pull, price_self_pull, compare_at_price,
      install_labor_hours, fitment_years, fitment_make, fitment_model,
      quantity, status, intake_source, security_mark_code, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, 1, 'active', 'vin_intake_pipeline', 'TEST', ?, ?)
  `).run(
    row.sku, row.title, row.category, row.condition, row.oem || '', row.vin,
    row.we_pull, row.self_pull, row.compare_at, row.labor,
    row.years, row.make, row.model, now, now
  );
}

// EA9E mirrors the live defect: price_we_pull polluted with the $1,650
// compare-at value while the real Shopify selling price is $500.
insertFixture({
  sku: 'ALD-10TOY-5-7L-8-CYL-3UR-EA9E',
  title: '2010 Toyota Tundra 5.7L 8-Cyl Engine Assembly',
  category: 'Engine Assembly', condition: 'Core – For Parts',
  oem: '19000-0S011', vin: '5TFHW5F12AX134337',
  we_pull: 1650, self_pull: 500, compare_at: 1650, labor: 10,
  years: '2010', make: 'Toyota', model: 'Tundra'
});
insertFixture({
  sku: 'ALD-04TOY-ENGINE-4-0L-6--CC0A',
  title: '2004 Toyota 4Runner 4.0L 6-Cyl Engine Assembly',
  category: 'Engine Assembly', condition: 'Used – Tested Good',
  oem: '', vin: 'JTEBU14R440045312',
  we_pull: 1125, self_pull: 1125, compare_at: 1406.25, labor: 9,
  years: '2004', make: 'Toyota', model: '4Runner'
});
insertFixture({
  sku: 'ALD-04TOY-TRANS-855B',
  title: '2004 Toyota 4Runner Automatic Transmission Assembly',
  category: 'Transmission Assembly', condition: 'Used – Tested Good',
  oem: '', vin: 'JTEBU14R440045312',
  we_pull: 562.50, self_pull: 562.50, compare_at: 703.13, labor: 6,
  years: '2004', make: 'Toyota', model: '4Runner'
});

test('OEM number lookup returns the real item at the SELLING price ($500, not $1,650 compare-at)', async () => {
  const res = await searchUniversalPartsAggregator({ part_query: '19000-0S011' });
  assert.ok(res.results.length >= 1, 'expected at least the EA9E result');
  assert.equal(res.results[0].sku, 'ALD-10TOY-5-7L-8-CYL-3UR-EA9E');
  assert.equal(res.results[0].match_type, 'exact_oem_part_number');
  assert.equal(res.results[0].retail_price_usd, 500);
  assertSupplierBlind(res, 'OEM search');
});

test('exact SKU lookup returns that item alone', async () => {
  const res = await searchUniversalPartsAggregator({ part_query: 'ALD-04TOY-ENGINE-4-0L-6--CC0A' });
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].sku, 'ALD-04TOY-ENGINE-4-0L-6--CC0A');
  assert.equal(res.results[0].match_type, 'exact_sku');
  assert.equal(res.results[0].retail_price_usd, 1125);
  assertSupplierBlind(res, 'SKU search');
});

test('nonsense query returns honest no-results with a quote-request path, never invented options', async () => {
  const res = await searchUniversalPartsAggregator({ part_query: 'zxqwobbleflux99' });
  assert.equal(res.results.length, 0);
  assert.equal(res.counts.total, 0);
  assert.equal(res.no_results, true);
  assert.equal(res.quote_request.available, true);
  assert.equal(res.quote_request.endpoint, '/api/inquiries');
  assertSupplierBlind(res, 'nonsense search');
});

test('keyword search returns only real in-house matches', async () => {
  const res = await searchUniversalPartsAggregator({ part_query: '4Runner transmission' });
  assert.ok(res.results.length >= 1, 'expected the 855B transmission');
  assert.ok(res.results.some((r) => r.sku === 'ALD-04TOY-TRANS-855B'));
  assert.equal(res.results[0].retail_price_usd, 562.50);
  assertSupplierBlind(res, 'keyword search');
});

test.after(() => {
  try { db.close(); } catch (_) {}
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
