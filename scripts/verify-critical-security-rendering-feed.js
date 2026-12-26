'use strict';

/**
 * Isolated E2E verification for Aldridge Auto Supply Critical Security, Rendering & Feed Fixes
 * (Defects #1, #2, #3, #4, #5, #8, #13).
 *
 * Uses a disposable DATA_DIR in /tmp so the repository's data/command_hub.db is NEVER touched.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aldridge-fix-verify-'));
process.env.DATA_DIR = tmpDir;
process.env.CANONICAL_DOMAIN = 'https://aldridgeautosupply.com';
process.env.PUBLIC_PWA_URL = 'https://aldridgeautosupply.com';
// Prevent background Shopify/eBay/sweep network calls during isolated test
process.env.SHOPIFY_SYNC_DISABLED = '1';
process.env.EBAY_SYNC_DISABLED = '1';

const { server } = require('../src/server');
const { db } = require('../src/db');

async function main() {
  const now = new Date().toISOString();

  // Seed verified donors + locked VIN intake sessions (real allowlist VINs only)
  const insertDonor = db.prepare(`
    INSERT INTO donor_vehicles (
      org_id, stock_number, vin, year, make, model, trim, engine, transmission, drivetrain,
      exterior_color, paint_code, mileage, yard_row, status, notes, created_at
    ) VALUES (1, ?, ?, ?, ?, ?, '', ?, 'Automatic', '4WD', 'White', '', 120000, ?, 'active', '', ?)
  `);
  const d1 = Number(insertDonor.run('DON-2010-TOY', '5TFHW5F12AX134337', 2010, 'Toyota', 'Tundra', '5.7L V8 3UR-FBE', 'Yard Row B', now).lastInsertRowid);
  const d2 = Number(insertDonor.run('DON-2013-TOY', 'JTEBU5JR5D5117391', 2013, 'Toyota', '4Runner', '4.0L V6 1GR-FE', 'Yard Row B', now).lastInsertRowid);

  // Seed customer with sensitive auth fields + appointment APT-8421 + inquiry INQ-3019 + sync_logs
  db.prepare('DELETE FROM appointments').run();
  db.prepare('DELETE FROM inquiries').run();
  db.prepare('DELETE FROM crm_customers').run();
  const custId = Number(
    db.prepare(`
      INSERT INTO crm_customers (
        org_id, name, email, phone, source_pillar, tags_json, vehicles_json, referral_code,
        password_hash, portal_magic_token, portal_magic_expires_at, created_at, updated_at
      ) VALUES (1, 'Marcus Vance', 'mvance@example.com', '(253) 555-0148', 'parts', '[]', '[]', 'REF-TEST01',
        'scrypt$fakehash123456', 'magic_tok_secret_xyz', '2027-01-01T00:00:00Z', ?, ?)
    `).run(now, now).lastInsertRowid
  );
  db.prepare(`
    INSERT INTO appointments (
      org_id, booking_code, customer_id, customer_name, customer_email, customer_phone,
      appointment_type, service_category, vehicle_vin, vehicle_ymm, preferred_date, preferred_time,
      booking_mode, status, assigned_bay, customer_notes, created_at
    ) VALUES (1, 'APT-8421', ?, 'Marcus Vance', 'mvance@example.com', '(253) 555-0148',
      'we_pull_and_install', 'We Pull + Shop Install', '1FTEW1EP9KFB10200', '2019 Ford F-150',
      '2026-11-14', '12:30 PM', 'staff_approval', 'pending_approval', 'Bay 2', 'Test note', ?)
  `).run(custId, now);
  db.prepare(`
    INSERT INTO inquiries (
      ticket_number, customer_name, customer_email, customer_phone,
      pillar, subject, message, related_sku, vehicle_vin, status, created_at
    ) VALUES ('INQ-3019', 'Elena Rostova', 'elena.r@example.com', '(253) 555-0192',
      'parts', 'VIN Fitment Quote', 'Fitment question', 'ALD-RAD-TACOMA-35L', '3TMCZ5AN4JM123456', 'open', ?)
  `).run(now);
  db.prepare(`
    INSERT INTO sync_logs (direction, platform, action, sku, status, details, created_at)
    VALUES ('outbound', 'shopify', 'test_sync', 'ALD-10TOY-5-7L-8-CYL-3UR-EA9E', 'success', 'Internal sync detail', ?)
  `).run(now);

  // Clean inventory_items and seed realistic Shopify-mirrored test records
  db.prepare('DELETE FROM inventory_items').run();

  const insertItem = db.prepare(`
    INSERT INTO inventory_items (
      org_id, sku, title, category, condition, condition_id, brand,
      oem_part_number, hollander_number, placement_on_vehicle, donor_vehicle_id,
      fitment_years, fitment_make, fitment_model, fitment_engine, fitment_notes,
      description, defect_disclosure, bin_location, security_mark_code, security_mark_verified,
      photos_json, pull_status, allow_self_pull, price_self_pull, allow_we_pull, price_we_pull,
      compare_at_price, allow_pull_install, price_pull_install, install_labor_hours, cost_basis,
      quantity, weight_lbs, length_in, width_in, height_in, shipping_class, fulfillment_type,
      part_condition, condition_grade, handling_fee, handling_days, status,
      verified_vin, intake_session_id, intake_source, created_at, updated_at
    ) VALUES (
      1, ?, ?, ?, 'Used', 3000, 'TOYOTA OEM',
      ?, ?, 'Engine Bay', ?,
      ?, 'Toyota', ?, ?, ?,
      ?, ?, ?, ?, 1,
      ?, 'pulled_shelved', 0, ?, 1, ?,
      ?, 0, 0, 0, ?,
      1, ?, ?, ?, ?, ?, ?,
      ?, ?, 10.0, 3, 'active',
      ?, 'VIN-TEST-001', 'vin_intake_pipeline', ?, ?
    )
  `);

  const ea9eHtml = `<div style="font-family:Arial,sans-serif;">
    <p>Rebuildable OEM Engine Assembly Core removed from a 2010 Toyota Tundra 5.7L V8 3UR-FBE (VIN 5TFHW5F12AX134337).</p>
    <table>
      <tr><td><strong>Condition</strong></td><td>Core – For Parts</td></tr>
      <tr><td><strong>Placement &amp; Bin</strong></td><td>Engine Bay &bull; Bin 4RUNNER-04-BAYB</td></tr>
      <tr><td><strong>Shelf / Bin Location</strong></td><td>Shop Bay 1</td></tr>
    </table>
    <script>window.__xss=1</script>
    <p onmouseover="alert(1)">3% of every sale goes to the ASPCA.</p>
  </div>`;

  // Item 1: EA9E — $500 selling price, $1,650 compare_at_price, Local_Pickup_Only, 2 real CDN photos
  insertItem.run(
    'ALD-10TOY-5-7L-8-CYL-3UR-EA9E',
    '2010 TOYOTA Tundra 5.7L 8-Cyl 3UR-FBE Engine Assembly Core OEM',
    'Engines & Engine Parts',
    '19000-0S011', '300-65257', d1,
    '2007-2021', 'Tundra', '5.7L V8 3UR-FBE', 'Toyota Tundra 2007-2021; Toyota Sequoia 2008-2022',
    ea9eHtml, 'Sold as rebuildable core.', 'Shop Bay 1', 'SEC-EA9E01',
    JSON.stringify([
      'https://cdn.shopify.com/s/files/1/0779/2571/2103/files/ea9e-1.jpg',
      'https://cdn.shopify.com/s/files/1/0779/2571/2103/files/ea9e-2.jpg'
    ]),
    500.00, 500.00, 1650.00, 225.00,
    575, 48, 32, 34, 'local_pickup_only', 'Local_Pickup_Only',
    'Core – For Parts', 'core_rebuildable',
    '5TFHW5F12AX134337', now, now
  );

  // Item 2: Parcel item — $75 selling price, $94 compare_at_price (1.25x), Parcel_Calculated, 12 lbs
  const shockHtml = `<div style="border:1px solid #e2e8f0;"><p>2013 Toyota 4Runner Rear Shock Absorber OEM. Bin: 4RUNNER-13-BAYB</p></div>`;
  insertItem.run(
    'ALD-13TOY-REAR-SHOCK-ABS-EAAD',
    '2013 Toyota 4Runner Rear Shock Absorber OEM',
    'Suspension & Steering',
    '48530-35220', '', d2,
    '2010-2024', '4Runner', '4.0L V6 1GR-FE', 'Toyota 4Runner 2010-2024',
    shockHtml, 'Surface wear consistent with mileage.', '4RUNNER-13-BAYB', 'SEC-EAAD02',
    JSON.stringify(['https://cdn.shopify.com/s/files/1/0779/2571/2103/files/eaad-1.jpg']),
    75.00, 75.00, 94.00, 28.50,
    12, 24, 6, 6, 'parcel_calculated', 'Parcel_Calculated',
    'Used OEM', 'used_tested_oem',
    'JTEBU5JR5D5117391', now, now
  );

  // Item 3: Legitimate "Storage Bin" part name — ensure legitimate word "Storage Bin" survives while warehouse BAY-B is stripped
  const consoleHtml = `<div><p>2010 Toyota Tundra 5.7L Center Console Storage Bin OEM. Clean interior.</p></div>`;
  insertItem.run(
    'ALD-10TOY-CENTER-CONSOLE-9110',
    '2010 Toyota Tundra 5.7L Center Console Storage Bin OEM',
    'Interior Parts & Accessories',
    '58811-0C050', '', d1,
    '2007-2013', 'Tundra', '5.7L V8 3UR-FBE', 'Toyota Tundra 2007-2013',
    consoleHtml, 'Normal wear.', 'BAY-B', 'SEC-911003',
    JSON.stringify(['https://cdn.shopify.com/s/files/1/0779/2571/2103/files/9110-1.jpg']),
    60.00, 60.00, 75.00, 15.00,
    6, 16, 12, 10, 'parcel_calculated', 'Parcel_Calculated',
    'Used OEM', 'used_tested_oem',
    '5TFHW5F12AX134337', now, now
  );

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  console.log(`[Verify Fixes] Running against isolated server ${base}`);

  try {
    // ── DEFECT #1: /review HTML & auth gate check ──
    const reviewHtmlRes = await fetch(`${base}/review`);
    assert.strictEqual(reviewHtmlRes.status, 200, '/review serves SPA shell');
    const reviewHtml = await reviewHtmlRes.text();
    assert.ok(
      /<section[^>]*id="view-staff"[^>]*\bhidden\b/i.test(reviewHtml),
      'Defect #1: #view-staff must have hidden attribute in HTML before auth'
    );
    assert.ok(reviewHtml.includes('/app.js?v=36.1') && reviewHtml.includes('/storefront-menu.js?v=36.1'), 'Cache-busting v36.1 wired in index.html');
    const authStatusUnauth = await (await fetch(`${base}/api/employee/auth/status`)).json();
    assert.strictEqual(authStatusUnauth.authenticated, false, 'Unauthenticated auth status is false');
    console.log('  ✓ Defect #1 (server/HTML): /review serves #view-staff hidden + unauthenticated status=false');

    // ── DEFECT #2: /api/bootstrap blocks unauthenticated GET 200; /api/public/bootstrap strictly sanitized ──
    const bootUnauthRes = await fetch(`${base}/api/bootstrap`);
    assert.strictEqual(bootUnauthRes.status, 401, 'Defect #2: Unauthenticated GET /api/bootstrap MUST return 401 (blocked)');

    const pubBootRes = await fetch(`${base}/api/public/bootstrap`);
    assert.strictEqual(pubBootRes.status, 200, 'Public storefront bootstrap /api/public/bootstrap returns 200');
    const pubBootText = await pubBootRes.text();
    const pubBoot = JSON.parse(pubBootText);
    assert.strictEqual(pubBoot.authenticated, false);
    assert.strictEqual(pubBoot.inventory.length, 3, 'Public bootstrap returns 3 active items');
    for (const forbidden of [
      'password_hash',
      'portal_magic_token',
      'portal_magic_expires_at',
      'scrypt$fakehash123456',
      'magic_tok_secret_xyz',
      'mvance@example.com',
      'elena.r@example.com',
      '(253) 555-0148',
      '(253) 555-0192',
      'APT-8421',
      'INQ-3019',
      'syncLogs',
      'cost_basis',
      'bin_location',
      '4RUNNER-04-BAYB',
      '4RUNNER-13-BAYB',
      'BAY-B',
      'Shop Bay 1',
      'shopify_admin_token',
      'gemini_api_key',
      'twilio_auth_token',
      'Yard Row B'
    ]) {
      assert.ok(!pubBootText.includes(forbidden), `Defect #2: /api/public/bootstrap must NOT leak "${forbidden}"`);
    }
    assert.strictEqual(pubBoot.customers, undefined, 'No customers key in public bootstrap');
    assert.strictEqual(pubBoot.appointments, undefined, 'No appointments key in public bootstrap');
    assert.strictEqual(pubBoot.inquiries, undefined, 'No inquiries key in public bootstrap');
    assert.strictEqual(pubBoot.syncLogs, undefined, 'No syncLogs key in public bootstrap');

    // Verify authenticated staff login unlocks /api/bootstrap (200) and STILL strips password_hash & portal_magic_token
    const loginRes = await fetch(`${base}/api/employee/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'Owner/Admin', staff_name: 'Chris Aldridge', pin: '98467' })
    });
    assert.strictEqual(loginRes.status, 200, 'Valid staff PIN login succeeds');
    const loginJson = await loginRes.json();
    assert.ok(loginJson.token, 'Staff login issues signed token');
    const cookieHdr = (loginRes.headers.get('set-cookie') || '').split(';')[0];

    const bootAuthRes = await fetch(`${base}/api/bootstrap`, { headers: { Cookie: cookieHdr } });
    assert.strictEqual(bootAuthRes.status, 200, 'Authenticated GET /api/bootstrap returns 200');
    const bootAuth = await bootAuthRes.json();
    assert.strictEqual(bootAuth.authenticated, true);
    assert.strictEqual(bootAuth.appointments.length, 1);
    assert.strictEqual(bootAuth.inquiries.length, 1);
    assert.strictEqual(bootAuth.customers.length, 1);
    assert.strictEqual(bootAuth.customers[0].password_hash, undefined, 'Even authenticated /api/bootstrap strips password_hash');
    assert.strictEqual(bootAuth.customers[0].portal_magic_token, undefined, 'Even authenticated /api/bootstrap strips portal_magic_token');
    assert.strictEqual(bootAuth.customers[0].portal_magic_expires_at, undefined, 'Even authenticated /api/bootstrap strips portal_magic_expires_at');
    assert.strictEqual(bootAuth.customers[0].has_portal_password, true);
    console.log('  ✓ Defect #2: /api/bootstrap returns 401 unauthenticated, 200 authenticated (creds stripped); /api/public/bootstrap 100% clean');

    // ── DEFECT #3: /parts/<SKU> HTML rendering + <img> tags ──
    const ea9ePageRes = await fetch(`${base}/parts/ALD-10TOY-5-7L-8-CYL-3UR-EA9E`);
    assert.strictEqual(ea9ePageRes.status, 200);
    const ea9ePage = await ea9ePageRes.text();
    assert.ok(!/&lt;(?:div|table|tr|td|p|strong)\b/i.test(ea9ePage), 'Defect #3: No double-escaped HTML tags on /parts/EA9E');
    assert.ok(ea9ePage.includes('<img src="https://cdn.shopify.com/s/files/1/0779/2571/2103/files/ea9e-1.jpg"'), 'Defect #3: Primary <img> renders on /parts/EA9E');
    assert.ok(ea9ePage.includes('<img src="https://cdn.shopify.com/s/files/1/0779/2571/2103/files/ea9e-2.jpg"'), 'Defect #3: Secondary gallery <img> renders on /parts/EA9E');
    assert.ok(!ea9ePage.includes('window.__xss'), 'Defect #3: <script> stripped from part description HTML');
    assert.ok(!/onmouseover=/i.test(ea9ePage), 'Defect #3: inline event handler stripped from part description HTML');
    assert.ok(!ea9ePage.includes('4RUNNER-04-BAYB') && !ea9ePage.includes('Shop Bay 1'), 'Defect #8: Warehouse bin codes stripped from /parts/EA9E');
    // Check JSON-LD Product block has real images and plain-text description
    const ldMatch = ea9ePage.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/i);
    assert.ok(ldMatch, 'JSON-LD script present on /parts/EA9E');
    const ldJson = JSON.parse(ldMatch[1]);
    const prodNode = ldJson['@graph'].find((n) => n['@type'] === 'Product');
    assert.ok(prodNode.image.includes('https://cdn.shopify.com/s/files/1/0779/2571/2103/files/ea9e-1.jpg'), 'JSON-LD Product.image uses real photo');
    assert.ok(!/<div|<table|<p>/i.test(prodNode.description), 'JSON-LD Product.description is clean plain text');
    console.log('  ✓ Defect #3: /parts/<SKU> renders real <img> gallery, unescaped sanitized HTML, and clean JSON-LD');

    // ── DEFECT #8: /api/inventory & /api/inventory/item/:sku & Part Modal strip bin_location ──
    const invText = await (await fetch(`${base}/api/inventory`)).text();
    const inv = JSON.parse(invText);
    assert.strictEqual(inv.length, 3);
    for (const row of inv) {
      assert.strictEqual('bin_location' in row, false, `Defect #8: /api/inventory must strip bin_location on ${row.sku}`);
      assert.strictEqual('cost_basis' in row, false, `Defect #2/#8: /api/inventory must strip cost_basis on ${row.sku}`);
      if (row.donor) assert.strictEqual('yard_row' in row.donor, false, 'Donor yard_row stripped from /api/inventory');
    }
    for (const code of ['4RUNNER-04-BAYB', '4RUNNER-13-BAYB', 'BAY-B', 'Shop Bay 1']) {
      assert.ok(!invText.includes(code), `Defect #8: /api/inventory must not contain "${code}"`);
    }
    const singleItemRes = await (await fetch(`${base}/api/inventory/item/ALD-13TOY-REAR-SHOCK-ABS-EAAD`)).json();
    assert.strictEqual('bin_location' in singleItemRes.item, false, 'Defect #8: /api/inventory/item/:sku strips bin_location');
    assert.strictEqual('cost_basis' in singleItemRes.item, false, 'Defect #8: /api/inventory/item/:sku strips cost_basis');
    const appJsSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.ok(!appJsSrc.includes('Shelf / Bin Location'), 'Defect #8: Part Detail Modal removed Shelf / Bin Location row');
    console.log('  ✓ Defect #8: bin_location & bay codes stripped across /api/inventory, /api/inventory/item/:sku, /api/public/bootstrap, /parts/<SKU>, and Part Modal');

    // ── DEFECTS #4, #5, #13: /api/feeds/google-merchant.xml ──
    const gmcRes = await fetch(`${base}/api/feeds/google-merchant.xml`);
    assert.strictEqual(gmcRes.status, 200);
    const gmcXml = await gmcRes.text();
    const itemBlocks = gmcXml.match(/<item>[\s\S]*?<\/item>/g) || [];
    assert.strictEqual(itemBlocks.length, 3, 'GMC XML emits all 3 active items');

    const bySku = {};
    for (const blk of itemBlocks) {
      const id = (blk.match(/<g:id>([^<]+)<\/g:id>/) || [])[1];
      const price = (blk.match(/<g:price>([^<]+)<\/g:price>/) || [])[1];
      const salePrice = (blk.match(/<g:sale_price>([^<]+)<\/g:sale_price>/) || [])[1] || null;
      const link = (blk.match(/<g:link>([^<]+)<\/g:link>/) || [])[1];
      const shipBlock = (blk.match(/<g:shipping>[\s\S]*?<\/g:shipping>/) || [])[0] || '';
      const shipPrice = (shipBlock.match(/<g:price>([^<]+)<\/g:price>/) || [])[1] || null;
      const shipService = (shipBlock.match(/<g:service>([^<]+)<\/g:service>/) || [])[1] || null;
      const shipCountry = (shipBlock.match(/<g:country>([^<]+)<\/g:country>/) || [])[1] || null;
      const desc = (blk.match(/<g:description>([\s\S]*?)<\/g:description>/) || [])[1] || '';
      bySku[id] = { price, salePrice, link, shipBlock, shipPrice, shipService, shipCountry, desc };

      // Defect #5: every item must have <g:shipping>
      assert.ok(shipBlock.length > 0 && shipCountry === 'US' && shipService && shipPrice, `Defect #5: ${id} must have complete <g:shipping>`);
      // Defect #13: canonical /parts/<SKU> link
      assert.strictEqual(link, `https://aldridgeautosupply.com/parts/${encodeURIComponent(id)}`, `Defect #13: ${id} <g:link> must be canonical /parts/<SKU>`);
      assert.ok(!link.includes('?sku='), `Defect #13: ${id} <g:link> must not use /?sku=`);
      // Defect #4: no compare_at_price inflation
      assert.strictEqual(salePrice, null, `Defect #4: ${id} must not emit inflated list/sale_price pair`);
      // Defect #8: no warehouse bin codes in GMC description
      assert.ok(!/4RUNNER-04-BAYB|4RUNNER-13-BAYB|BAY-B|Shop Bay 1/i.test(desc), `Defect #8: ${id} GMC description free of bin codes`);
    }

    // Exact price & shipping ground-truth checks
    assert.strictEqual(bySku['ALD-10TOY-5-7L-8-CYL-3UR-EA9E'].price, '500.00 USD', 'Defect #4: EA9E GMC <g:price> = 500.00 USD (not 1650.00)');
    assert.strictEqual(bySku['ALD-10TOY-5-7L-8-CYL-3UR-EA9E'].shipPrice, '0.00 USD', 'Defect #5: EA9E local pickup shipping = 0.00 USD');
    assert.strictEqual(bySku['ALD-13TOY-REAR-SHOCK-ABS-EAAD'].price, '75.00 USD', 'Defect #4: EAAD GMC <g:price> = 75.00 USD (not 94.00)');
    // Checkout formula for 12 lb parcel: max(12.95, 8.50 + 12*0.92 = 19.54) + 10.00 handling = 29.54 USD
    assert.strictEqual(bySku['ALD-13TOY-REAR-SHOCK-ABS-EAAD'].shipPrice, '29.54 USD', 'Defect #5: EAAD parcel shipping matches checkout formula (29.54 USD)');
    // Verify legitimate "Storage Bin" product name was NOT mangled
    assert.ok(bySku['ALD-10TOY-CENTER-CONSOLE-9110'].desc.includes('Storage Bin'), 'Legitimate "Storage Bin" title text preserved');
    console.log('  ✓ Defects #4, #5, #13: GMC XML prices match ground truth, <g:shipping> populated on 100% of items, canonical /parts/<SKU> <g:link> emitted');

    // Health sw_version check
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.strictEqual(health.sw_version, 'v36.1', 'Health reports synchronized sw_version v36.1');
    console.log('  ✓ Health sw_version synchronized (v36.1)');
    console.log('\nALL 7 DEFECT FIXES VERIFIED CLEANLY!');
  } finally {
    server.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
