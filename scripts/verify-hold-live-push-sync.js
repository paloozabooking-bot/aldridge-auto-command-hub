#!/usr/bin/env node
/**
 * Isolated End-to-End Verification for Safety Hold Live-Push & Shopify Co-Master Sync:
 *  - Verifies saving a Hold in Tab 0B immediately flips inventory_items.status='hold',
 *    removes the SKU from public storefront (/api/bootstrap, /api/health, /parts/:sku,
 *    /api/orders, /api/cart/validate, and all marketplace feeds), and invokes Shopify archive.
 *  - Verifies reconciling all 11 approved safety-hold SKUs drops public count by exactly 11
 *    (mirroring 492 -> 481) while keeping all 11 visible in Tab 0B HOLD queue.
 *  - Verifies POST /api/sync/shopify reconciles holds, logs to sync_logs, and returns clear status.
 *  - Verifies 2004 4Runner VIN JTEBU14R040057212 is NOT auto-patched.
 *
 * Uses an isolated temp DATA_DIR — NEVER touches repo data/command_hub.db!
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aldridge-hold-sync-'));
process.env.DATA_DIR = tmpDir;
process.env.PORT = '0';

const HELD_11_SKUS = [
  { sku: 'ALD-13TOY-FUEL-TANK-ASSE-BF34', vin: 'JTEBU5JR5D5117391', year: '2013', make: 'Toyota', model: '4Runner', title: '2013 Toyota 4Runner Fuel Tank Assembly OEM' },
  { sku: 'ALD-10TOY-FRONT-RIGHT-PA-4F75', vin: '5TFHW5F12AX134337', year: '2010', make: 'Toyota', model: 'Tundra', title: '2010 Toyota Tundra Front Right Control Arm OEM' },
  { sku: 'ALD-10TOY-TRAILER-HITCH--F424', vin: '5TFHW5F12AX134337', year: '2010', make: 'Toyota', model: 'Tundra', title: '2010 Toyota Tundra Trailer Hitch Receiver OEM' },
  { sku: 'ALD-13TOY-FRONT-RIGHT-PA-8FDB', vin: 'JTEBU5JR5D5117391', year: '2013', make: 'Toyota', model: '4Runner', title: '2013 Toyota 4Runner Front Right Lower Control Arm OEM' },
  { sku: 'ALD-10TOY-FRONT-CORE-SUP-12BA', vin: '5TFHW5F12AX134337', year: '2010', make: 'Toyota', model: 'Tundra', title: '2010 Toyota Tundra Front Core Support OEM' },
  { sku: 'ALD-10TOY-FRONT-SUBFRAME-E795', vin: '5TFHW5F12AX134337', year: '2010', make: 'Toyota', model: 'Tundra', title: '2010 Toyota Tundra Front Subframe Crossmember OEM' },
  { sku: 'ALD-13TOY-TRANSMISSION-C-98FE', vin: 'JTEBU5JR5D5117391', year: '2013', make: 'Toyota', model: '4Runner', title: '2013 Toyota 4Runner Transmission Crossmember OEM' },
  { sku: 'ALD-13TOY-BODY-WIRING-HA-FEB3', vin: 'JTEBU5JR5D5117391', year: '2013', make: 'Toyota', model: '4Runner', title: '2013 Toyota 4Runner Body Wiring Harness OEM' },
  { sku: 'ALD-04TOY-REAR-LOWER-CON-915C', vin: 'JTEBU14R040057212', year: '2004', make: 'Toyota', model: '4Runner', title: '2004 Toyota 4Runner Rear Lower Control Arm OEM' },
  { sku: 'ALD-04TOY-TIRE-D312', vin: 'JTEBU14R040057212', year: '2004', make: 'Toyota', model: '4Runner', title: '2004 Toyota 4Runner Spare Wheel Tire OEM' },
  { sku: 'ALD-06DOD-WINDSHIELD-GLA-8BA0', vin: '1D7HE48K56S679400', year: '2006', make: 'Dodge', model: 'Dakota', title: '2006 Dodge Dakota Windshield Glass OEM' }
];

const { db } = require('../src/db');
const { isMarketplaceSafeItem } = require('../src/exporters');
const { server } = require('../src/server');

function seedSku({ sku, vin, year, make, model, title, mpn = '' }, idx = 1) {
  const now = new Date().toISOString();
  const partNum = mpn || `47750-0C${String(100 + idx).slice(-3)}`;
  const photoUrl = `https://cdn.shopify.com/s/files/1/part-${sku.toLowerCase()}.jpg`;
  db.prepare(`
    INSERT INTO inventory_items (
      sku, title, category, condition, condition_grade, brand,
      oem_part_number, hollander_number, interchange_number,
      fitment_years, fitment_make, fitment_model, fitment_engine,
      description, bin_location, photos_json,
      price_self_pull, price_we_pull, price_pull_install,
      install_labor_hours, pricing_labor_verified, quantity,
      weight_lbs, length_in, width_in, height_in, shipping_class,
      status, verified_vin, intake_session_id, intake_source, security_mark_code,
      created_at, updated_at
    ) VALUES (?, ?, 'Suspension & Chassis', 'Used', 'used_tested_oem', 'OEM',
      ?, '536-50123', '536-50123',
      ?, ?, ?, '5.7L V8 3UR-FBE',
      'Verified OEM part. Packed Weight & Dimensions: 14 lbs • 16 x 12 x 8 in • Calculated Parcel Shipping. Giving Back: 3% of proceeds from every sale is donated directly to the ASPCA.',
      'RACK-A1', ?,
      120, 150, 325, 1.5, 1, 1,
      14, 16, 12, 8, 'parcel_calculated',
      'active', ?, 'VIN-SES-TEST', 'vin_intake_pipeline', ?,
      ?, ?)
  `).run(sku, title, partNum, year, make, model, JSON.stringify([photoUrl]), vin, `SEC-TEST${String(idx).padStart(2, '0')}`, now, now);
}

async function run() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  console.log(`[Verify Hold Live Push] Running isolated E2E on ${base}`);

  try {
    // Clear any seeded non-allowlist demo items so our counts are exact (20 -> 9, drop of 11)
    db.prepare('DELETE FROM inventory_items').run();
    db.prepare('DELETE FROM item_review_audits').run();

    // Seed 11 soon-to-be-held SKUs + 9 normal distinct active SKUs = 20 total active SKUs
    HELD_11_SKUS.forEach((h, i) => seedSku(h, i + 1));
    const cleanParts = [
      'Front Left Brake Caliper', 'Alternator Assembly', 'Starter Motor',
      'Radiator Cooling Fan Shroud', 'Instrument Cluster Speedometer', 'Left Headlight Lamp',
      'Right Headlight Lamp', 'Throttle Body Assembly', 'Power Steering Pump'
    ];
    cleanParts.forEach((partName, i) => {
      seedSku({
        sku: `ALD-10TOY-KEEP-CLEAN-0${i + 1}`,
        vin: '5TFHW5F12AX134337',
        year: '2010',
        make: 'Toyota',
        model: 'Tundra',
        title: `2010 Toyota Tundra ${partName} OEM`
      }, 20 + i);
    });

    const healthBefore = await (await fetch(`${base}/api/health`)).json();
    const bootBefore = await (await fetch(`${base}/api/bootstrap`)).json();
    assert.strictEqual(healthBefore.active_skus, 20, 'Starts with 20 active SKUs in /api/health');
    assert.strictEqual(bootBefore.inventory.length, 20, 'Starts with 20 active SKUs in /api/bootstrap');

    // Simulate pre-fix live state: 10 SKUs already saved as review_status='hold' in item_review_audits while inventory_items.status='active'
    const now = new Date().toISOString();
    for (const h of HELD_11_SKUS.slice(0, 10)) {
      db.prepare(`
        INSERT INTO item_review_audits (sku, review_status, review_notes, reviewed_by, reviewed_at, updated_at)
        VALUES (?, 'hold', 'Safety Hold (R18)', 'Chris Aldridge', ?, ?)
      `).run(h.sku, now, now);
    }

    // Save the 11th SKU via PUT /api/review-workspace/item/:sku with review_status='hold'
    const eleventh = HELD_11_SKUS[10];
    const saveHoldRes = await fetch(`${base}/api/review-workspace/item/${encodeURIComponent(eleventh.sku)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        review_status: 'hold',
        review_notes: 'Safety hold — windshield glass inspection required',
        reviewed_by: 'Chris Aldridge'
      })
    });
    assert.strictEqual(saveHoldRes.status, 200);
    const saveHoldJson = await saveHoldRes.json();
    assert.strictEqual(saveHoldJson.item.status, 'hold', 'Saving Hold immediately flips inventory_items.status to hold');
    assert.strictEqual(saveHoldJson.live_sync_report.shopify_action, 'archived_hold');
    assert.ok(!String(saveHoldJson.live_sync_report.shopify_detail?.reason || '').includes('denied/local'), 'Must NEVER return misleading denied/local text');

    // Click "Sync Co-Master w/ Shopify" -> POST /api/sync/shopify (reconciles all 11 holds + writes sync_logs)
    const syncRes = await fetch(`${base}/api/sync/shopify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.strictEqual(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.strictEqual(syncJson.ok, true);
    assert.strictEqual(syncJson.holds_reconciled.total_hold_skus, 11, 'Sync reconciles all 11 held SKUs');
    assert.strictEqual(syncJson.holds_reconciled.updated_to_hold_count, 10, 'Reconciles the 10 pre-existing active->hold SKUs');
    assert.ok(syncJson.message && syncJson.message.includes('11 held SKU'), 'Returns human confirmation message');

    const syncLogEntry = db.prepare("SELECT * FROM sync_logs WHERE action = 'reconcile_held_items' ORDER BY id DESC LIMIT 1").get();
    assert.ok(syncLogEntry, 'Sync Activity Log records reconcile_held_items entry');

    // Verify public count dropped by EXACTLY 11 (20 -> 9, exact mirror of 492 -> 481)
    const healthAfter = await (await fetch(`${base}/api/health`)).json();
    const bootAfter = await (await fetch(`${base}/api/bootstrap`)).json();
    assert.strictEqual(healthAfter.active_skus, 9, '/api/health active_skus dropped by 11 (20 -> 9)');
    assert.strictEqual(healthAfter.held_skus_count, 11, '/api/health reports held_skus_count = 11');
    assert.strictEqual(bootAfter.inventory.length, 9, '/api/bootstrap inventory dropped by 11 (20 -> 9)');

    // Verify EVERY SINGLE ONE of the 11 held SKUs is unbuyable everywhere!
    const publicSkuSet = new Set(bootAfter.inventory.map((x) => x.sku));
    for (const h of HELD_11_SKUS) {
      assert.strictEqual(publicSkuSet.has(h.sku), false, `${h.sku} must NOT appear in /api/bootstrap inventory`);

      const dbRow = db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(h.sku);
      assert.strictEqual(dbRow.status, 'hold', `${h.sku} DB status must be hold`);
      assert.strictEqual(isMarketplaceSafeItem(dbRow), false, `${h.sku} must be rejected by isMarketplaceSafeItem`);

      const partPageRes = await fetch(`${base}/parts/${encodeURIComponent(h.sku)}`);
      assert.strictEqual(partPageRes.status, 410, `${h.sku} /parts/:sku must return HTTP 410 Gone`);
      const partHtml = await partPageRes.text();
      assert.ok(!/Add to Cart|Book Bay Install/i.test(partHtml), `${h.sku} /parts/:sku must have NO Add to Cart or Book Bay Install buttons`);

      const cartValRes = await (await fetch(`${base}/api/cart/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ sku: h.sku, qty: 1 }] })
      })).json();
      assert.strictEqual(cartValRes.ok, false, `${h.sku} must fail /api/cart/validate`);
      assert.ok(cartValRes.unavailable_skus.includes(h.sku));

      const orderRes = await fetch(`${base}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customer_name: 'Test Buyer',
          customer_email: 'buyer@test.local',
          customer_phone: '(253) 555-0199',
          policy_accepted: true,
          fulfillment_mode: 'local_pickup_we_pull',
          items: [{ sku: h.sku, qty: 1 }]
        })
      });
      assert.strictEqual(orderRes.status, 409, `${h.sku} direct order checkout must be blocked with HTTP 409`);
    }

    // Verify all 11 remain visible in Tab 0B HOLD queue for Chris
    const queueHold = await (await fetch(`${base}/api/review-workspace/queue?review_status=hold`)).json();
    assert.strictEqual(queueHold.counts.hold, 11, 'Tab 0B HOLD queue retains all 11 held SKUs for Chris');

    // Verify guardrail: 2004 4Runner VIN JTEBU14R040057212 was NOT auto-patched
    const r04 = db.prepare("SELECT verified_vin FROM inventory_items WHERE sku = 'ALD-04TOY-TIRE-D312'").get();
    assert.strictEqual(r04.verified_vin, 'JTEBU14R040057212', '2004 4Runner VIN must NOT be auto-patched');

    console.log('  ✓ All 11 safety-hold SKUs dropped from public storefront (20 -> 9, -11), HTTP 410 on /parts/:sku, HTTP 409 on /api/orders, excluded from Shopify/eBay/feeds');
    console.log('  ✓ POST /api/sync/shopify reconciled holds, returned clear status message, and wrote sync_logs');
    console.log('  ✓ 2004 4Runner VIN JTEBU14R040057212 untouched (no auto-patch)');
    console.log('\n✅ ALL LIVE-PUSH SAFETY-HOLD & SHOPIFY SYNC VERIFICATION CHECKS PASSED 100%!');
  } finally {
    server.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

run().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
