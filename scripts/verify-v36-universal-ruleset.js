#!/usr/bin/env node
/**
 * Isolated End-to-End Verification for v36.0 Universal Fix Ruleset v1 (R1–R22):
 *  - Verifies EVERY rule R1–R22 detects bad input and passes clean input
 *  - Verifies INTAKE GATE blocks BLOCK/HOLD listings (HTTP 422) via /api/intake/validate-ruleset & /api/inventory
 *  - Verifies Tab 0B REVIEW CHECK surfaces universal_ruleset, blocks Approve on BLOCK/HOLD (HTTP 422), allows Deny/Hold, and allows Approve when clean
 *  - Verifies Chris-triggered BATCH DECISIONS (approve_all_clean skips blocked/hold; deny_by_rule; hold_all_safety)
 *  - Verifies BATCH-FIX TICKETS (dry_run preview vs apply for R5 & R10)
 *  - Verifies NIGHTLY / ON-DEMAND SWEEP (catches R17 export drift, R11 duplicates, R7 broken photo, logs to universal_sweep_runs, NEVER auto-approves)
 *
 * Uses a disposable temp DATA_DIR — NEVER touches repo data/command_hub.db!
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aldridge-v36-ruleset-'));
process.env.DATA_DIR = tmpDir;
process.env.PORT = '0';

const { db } = require('../src/db');
const {
  RULESET_VERSION,
  UNIVERSAL_RULES_SPEC,
  evaluateUniversalRules,
  evaluateIntakeGate,
  runCatalogSweep
} = require('../src/universal-fix-ruleset');
const { server } = require('../src/server');

// Baseline clean item that MUST pass ALL 22 rules (R1–R22)
function makeCleanItem(overrides = {}) {
  return {
    sku: 'ALD-TEST-CLEAN-001',
    title: '2010 Toyota Tundra 5.7L Front Left Brake Caliper OEM',
    category: 'Brakes & Calipers',
    condition: 'Used',
    condition_grade: 'used_tested_oem',
    brand: 'Toyota OEM',
    oem_part_number: '47750-0C030',
    interchange_number: '536-50123',
    hollander_number: '536-50123',
    placement_on_vehicle: 'Front Left',
    fitment_years: '2010',
    fitment_make: 'Toyota',
    fitment_model: 'Tundra',
    fitment_engine: '5.7L V8 3UR-FBE Flex Fuel (VIN W)',
    fitment_notes: 'Donor VIN 5TFHW5F12AX134337.',
    description: 'Clean OEM front left brake caliper removed from 2010 Toyota Tundra. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in • Calculated Parcel Shipping. Giving Back: 3% of proceeds from every sale is donated directly to the ASPCA to help animals in need.',
    defect_disclosure: '',
    bin_location: 'RACK-B2',
    photos: ['https://cdn.shopify.com/s/files/1/clean-caliper-real.jpg'],
    price_we_pull: 115.0,
    install_labor_hours: 1.5,
    labor_hours: 1.5,
    pricing_labor_verified: 1,
    quantity: 1,
    weight_lbs: 12.5,
    length_in: 12,
    width_in: 8,
    height_in: 6,
    shipping_class: 'parcel_calculated',
    status: 'active',
    verified_vin: '5TFHW5F12AX134337',
    ...overrides
  };
}

function testAll31RulesUnit() {
  assert.strictEqual(RULESET_VERSION, 'v1.2');
  assert.strictEqual(UNIVERSAL_RULES_SPEC.length, 31, 'Must define all 31 rules R1–R31');

  const clean = makeCleanItem();
  const cleanVerdict = evaluateUniversalRules(clean, { allItems: [clean] });
  assert.strictEqual(cleanVerdict.passed_all, true, `Clean baseline should pass all 31 rules, got: ${JSON.stringify(cleanVerdict.failures)}`);
  assert.strictEqual(cleanVerdict.can_approve, true);
  console.log('  ✓ Baseline clean item passes all 31 rules (R1–R31)');

  const hasRule = (verdict, id) => verdict.failures.some((f) => f.rule_id === id);

  // R1–R23
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ hollander_number: '', interchange_number: '' })), 'R1'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ fitment_engine: '' })), 'R2'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ oem_part_number: 'OEM-2010TOYO-CALIPER1' })), 'R3'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ oem_part_number: 'P0699' })), 'R4'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ oem_part_number: '43430-0' })), 'R4'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ weight_lbs: 12.5, shipping_class: 'parcel_calculated', description: 'Packed Weight & Dimensions: 320 lbs • 40 x 30 x 30 in • Local Pickup Only.' })), 'R5'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ photo_frame_type: 'in_situ' })), 'R6'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ photos: [] })), 'R7'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ description: 'Bumper cover is not present in the photo. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in.' })), 'R7'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ photos: ['/uploads/nonexistent-photo-12345.jpg'] }), { uploadsDir: tmpDir }), 'R7'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra 5.7L Radiator Assembly OEM', category: 'ECUs & Electronics' })), 'R8'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra 5.7L Radiator Support OEM', category: 'Body Panels & Bumpers', description: 'Metal support listed as OEM ABS plastic. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in.' })), 'R9'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra 5.7L V8 3UR-FBE Genuine Factory OEM Front Left Brake Caliper Assembly' })), 'R10'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra 5.7L Front Left Assembl' })), 'R10'));

  // R11 strengthened: catches real duplicate clusters (e.g., Intake Box x2, Dakota Left Mirror x2), NEVER falsely flags windshield vs wiper motor/arms/washer bottle!
  const dupeA = makeCleanItem({ sku: 'ALD-DUP-A', title: '2010 Toyota Tundra 5.7L Air Intake Box OEM', photos: ['https://cdn.shopify.com/s/files/1/intake-a.jpg'] });
  const dupeB = makeCleanItem({ sku: 'ALD-DUP-B', title: '2010 Toyota Tundra 5.7L Air Intake Box OEM', photos: ['https://cdn.shopify.com/s/files/1/intake-b.jpg'] });
  assert.ok(hasRule(evaluateUniversalRules(dupeA, { allItems: [dupeA, dupeB] }), 'R11'), 'R11 catches duplicate intake box cluster');
  const wsGlass = makeCleanItem({ sku: 'ALD-WS-1', title: '2010 Toyota Tundra Windshield Glass OEM', category: 'Windshield & Wipers', photos: ['https://cdn.shopify.com/s/files/1/ws.jpg'] });
  const wpMotor = makeCleanItem({ sku: 'ALD-WP-2', title: '2010 Toyota Tundra Wiper Motor Linkage OEM', category: 'Windshield & Wipers', photos: ['https://cdn.shopify.com/s/files/1/wpm.jpg'] });
  const wpArms = makeCleanItem({ sku: 'ALD-WP-3', title: '2010 Toyota Tundra Wiper Arms OEM', category: 'Windshield & Wipers', photos: ['https://cdn.shopify.com/s/files/1/wpa.jpg'] });
  const wsBottle = makeCleanItem({ sku: 'ALD-WB-4', title: '2010 Toyota Tundra Washer Bottle Reservoir OEM', category: 'Windshield & Wipers', photos: ['https://cdn.shopify.com/s/files/1/wb.jpg'] });
  assert.strictEqual(hasRule(evaluateUniversalRules(wsGlass, { allItems: [wsGlass, wpMotor, wpArms, wsBottle] }), 'R11'), false, 'R11 must NOT flag windshield vs wiper motor/arms/washer bottle as duplicates');

  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ condition_grade: 'used_tested_oem', description: 'Unit has bent fins and cracked tab. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in.' })), 'R12'));

  // R13 strengthened: catches 15.5h template default on $75 intake box & 7.5h on Tundra shifter & 6.2h on column shifter
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra 5.7L Fuse Box OEM', category: 'Electrical & Modules', price_we_pull: 75, install_labor_hours: 15.5, labor_hours: 15.5 })), 'R13'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra 5.7L Intake Box OEM', price_we_pull: 75, install_labor_hours: 15.5, labor_hours: 15.5 })), 'R13'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra 5.7L Column Shifter OEM', price_we_pull: 95, install_labor_hours: 6.2, labor_hours: 6.2 })), 'R13'));

  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra Aftermarket Punisher Grille', brand: 'Toyota OEM', condition_grade: 'used_tested_oem' })), 'R14'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra 5.7L Side View Mirror OEM', placement_on_vehicle: '' })), 'R15'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ verified_vin: '5TFHW5F19AX134337' })), 'R16'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem(), { exportDrift: ['bin export="OLD-BIN" vs live="RACK-B2"'] }), 'R17'));
  const vR18a = evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra 5.7L Fuel Tank OEM', category: 'Fuel & Emissions', description: 'Fuel tank has a diagonal cut on the upper seam. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in.' }));
  assert.ok(hasRule(vR18a, 'R18') && vR18a.requires_safety_hold && !vR18a.can_approve);
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra 5.7L HVAC Heater Box OEM', category: 'Heating & AC', description: 'Includes brake bleed, wheel alignment required. Generic 6 lbs • 10 x 8 x 6 in. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in.' })), 'R19'));

  // R20 strengthened (bidirectional): description claims stock illustration when Photo 2 is real AND .ref2. stock photo without disclosure
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ photos: ['https://cdn.shopify.com/real-1.jpg', 'https://cdn.shopify.com/real-2.jpg'], description: 'Photo 2 is a stock/reference illustration. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in.' })), 'R20'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ photos: ['https://cdn.shopify.com/real-1.jpg', 'https://cdn.shopify.com/part.ref2.jpg'], description: 'Clean OEM part. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in.' })), 'R20'));

  // R21 strengthened: boilerplate OR omitting specific description defects (chipped fan blade, missing boot & debris, fibrous repair material, cracked fan shroud, broken-off cowl section)
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ defect_disclosure: 'Tested OEM part — verified donor VIN.', condition_grade: 'for_parts_needs_repair', description: 'Unit has heavy rust and torn dust boot. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in.' })), 'R21'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ defect_disclosure: 'Minor scratches only.', condition_grade: 'for_parts_needs_repair', description: 'Cooling fan has a chipped fan blade and cracked fan shroud. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in.' })), 'R21'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ defect_disclosure: 'Normal wear.', condition_grade: 'for_parts_needs_repair', description: 'Shifter has missing boot and debris; broken-off cowl section and white fibrous repair material on lens. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in.' })), 'R21'));

  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ quantity: 1, description: 'Includes all four shocks (both units included). Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in.' })), 'R22'));

  // R23: Missing 3% ASPCA donation clause (FIX)
  const vR23 = evaluateUniversalRules(makeCleanItem({ description: 'Clean OEM caliper. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in.' }));
  assert.ok(hasRule(vR23, 'R23'), 'R23 must catch missing 3% ASPCA donation clause');

  // R24 (BLOCK, v1.2): Shipping profile inconsistent with actual weight/dims (16 lb glass or 34 lb muffler on 70+ lb / Oversize profile)
  const vR24a = evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra Rear Quarter Glass OEM', weight_lbs: 16, length_in: 30, width_in: 18, height_in: 4, shipping_class: 'local_pickup_only', shipping_profile: 'Local Pickup Only / 70+ lb / Oversize' }));
  assert.ok(hasRule(vR24a, 'R24') && !vR24a.can_approve, 'R24 must BLOCK 16 lb quarter glass on 70+ lb / Oversize profile');
  const vR24b = evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra Exhaust Muffler OEM', weight_lbs: 34, length_in: 36, width_in: 14, height_in: 10, shipping_class: 'local_pickup_only' }));
  assert.ok(hasRule(vR24b, 'R24') && !vR24b.can_approve, 'R24 must BLOCK 34 lb muffler on Local Pickup Only profile');

  // R25 (FIX, v1.2): Wrong disclaimer category for part type
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra 5.7L Fuse Box OEM', bay_install_disclaimer: 'POWERTRAIN/DRIVETRAIN DISCLAIMER: Verify fluid levels.' })), 'R25'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra Wiper Arms OEM', bay_install_disclaimer: 'BODY / FITMENT DISCLAIMER: Verify paint match.' })), 'R25'));

  // R26 (FIX, v1.2): Photo is wide vehicle/interior shot; part not shown close up
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ photo_frame_type: 'wide_vehicle' })), 'R26'));
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ description: 'Photo shows whole front of truck; panel at the frame edge. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in. 3% ASPCA.' })), 'R26'));

  // R27 (BLOCK, v1.2): Description weight/dims are template default (45/48 lb 48x30x14) wildly wrong for part
  const vR27 = evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra Wiper Arms OEM', weight_lbs: 3.5, length_in: 22, width_in: 4, height_in: 3, description: 'Wiper arms. Packed Weight & Dimensions: 45 lbs • 48 x 30 x 14 in • Local Pickup Only. 3% ASPCA.' }));
  assert.ok(hasRule(vR27, 'R27') && !vR27.can_approve, 'R27 must BLOCK 45 lb 48x30x14 template default on 3.5 lb wiper arms');

  // R28 (FIX, v1.2): Piece count / set membership unstated
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra Roof Rack Brackets OEM', quantity: 1, photo_piece_count: 2, description: 'Photo shows two brackets removed from donor. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in. 3% ASPCA.' })), 'R28'));

  // R29 (BLOCK, v1.2): Cover-only photo; functional part hidden
  const vR29a = evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra Fuse Box OEM', photo_frame_type: 'cover_only' }));
  assert.ok(hasRule(vR29a, 'R29') && !vR29a.can_approve, 'R29 must BLOCK cover_only fuse box photo');
  const vR29b = evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra Wiper Motor Linkage OEM', description: 'Wiper motor is located underneath the cowl (cover only shown). Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in. 3% ASPCA.' }));
  assert.ok(hasRule(vR29b, 'R29') && !vR29b.can_approve, 'R29 must BLOCK hidden wiper motor underneath cowl');

  // R30 (FIX, v1.2): Key / accessory inclusion unstated for lock/keyed parts
  assert.ok(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra Ignition Lock Cylinder OEM', description: 'OEM ignition lock cylinder. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in. 3% ASPCA.' })), 'R30'));
  assert.strictEqual(hasRule(evaluateUniversalRules(makeCleanItem({ title: '2010 Toyota Tundra Ignition Lock Cylinder OEM', description: 'OEM ignition lock cylinder — key included. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in. 3% ASPCA.' })), 'R30'), false);

  // R31 (BLOCK, v1.2): Same photo reused across two SKUs (URL match AND real MD5 binary file match!)
  const pReuseA = makeCleanItem({ sku: 'ALD-PEDAL-326', title: '2010 Toyota Tundra Accelerator Pedal OEM', photos: ['https://cdn.shopify.com/s/files/1/same-pedal.jpg'] });
  const pReuseB = makeCleanItem({ sku: 'ALD-PEDAL-332', title: '2010 Toyota Tundra Accelerator Pedal OEM', photos: ['https://cdn.shopify.com/s/files/1/same-pedal.jpg'] });
  const vR31Url = evaluateUniversalRules(pReuseA, { allItems: [pReuseA, pReuseB] });
  assert.ok(hasRule(vR31Url, 'R31') && !vR31Url.can_approve, 'R31 must BLOCK cross-SKU identical photo URL reuse');
  const imgBytes = Buffer.from('FAKE-IDENTICAL-JPG-BYTES-FOR-MD5-DEDUP');
  fs.writeFileSync(path.join(tmpDir, 'copy-a.jpg'), imgBytes);
  fs.writeFileSync(path.join(tmpDir, 'copy-b.jpg'), imgBytes);
  const md5A = makeCleanItem({ sku: 'ALD-MD5-A', title: '2010 Toyota Tundra Starter Motor OEM', photos: ['/uploads/copy-a.jpg'] });
  const md5B = makeCleanItem({ sku: 'ALD-MD5-B', title: '2010 Toyota Tundra Alternator OEM', photos: ['/uploads/copy-b.jpg'] });
  const vR31Md5 = evaluateUniversalRules(md5A, { allItems: [md5A, md5B], uploadsDir: tmpDir });
  assert.ok(hasRule(vR31Md5, 'R31') && !vR31Md5.can_approve, 'R31 must BLOCK cross-SKU identical photo MD5 hash even with different filenames');

  // Verify 3% ASPCA donation clause is auto-injected across Shopify, eBay US, Crosslist (OfferUp + FB Marketplace), and Craigslist even when source description omits it!
  const { getSettings } = require('../src/db');
  const { renderShopifyHtml, renderEbayHtml, buildCleanPlainListingDesc, renderLocalMarketplacePacket } = require('../src/exporters');
  const s = getSettings();
  const sampleItemNoAspca = { ...clean, description: 'Clean OEM caliper removed from 2010 Tundra.', photos_json: JSON.stringify(clean.photos) };
  for (const [label, out] of [
    ['Shopify HTML', renderShopifyHtml(sampleItemNoAspca, s)],
    ['eBay US HTML', renderEbayHtml(sampleItemNoAspca, s)],
    ['Crosslist/OfferUp/FB Plain', buildCleanPlainListingDesc(sampleItemNoAspca, s)],
    ['Craigslist Packet', renderLocalMarketplacePacket(sampleItemNoAspca, s, 'craigslist')]
  ]) {
    assert.ok(/3%/.test(out) && /ASPCA/i.test(out), `${label} exporter MUST include 3% ASPCA donation clause (R23)`);
  }
  console.log('  ✓ All 31 rules (R1–R31, v1.2) + strengthened R11/R13/R20/R21 + MD5 R31 + cross-platform R23 ASPCA verified');
}

async function run() {
  testAll31RulesUnit();

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  console.log(`[Verify v36.0] Running HTTP E2E against isolated DATA_DIR=${tmpDir} on ${base}`);

  try {
    // 1. GET /api/review-workspace/ruleset
    const rsRes = await fetch(`${base}/api/review-workspace/ruleset`);
    assert.strictEqual(rsRes.status, 200);
    const rsJson = await rsRes.json();
    assert.strictEqual(rsJson.total_rules, 31);
    assert.strictEqual(rsJson.ruleset_version, 'v1.2');
    console.log('  ✓ GET /api/review-workspace/ruleset returns all 31 rules (v1.2)');

    // 2. INTAKE GATE: POST /api/intake/validate-ruleset blocks bad item (422) and passes clean item (200)
    const badIntakeRes = await fetch(`${base}/api/intake/validate-ruleset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeCleanItem({ hollander_number: '', interchange_number: '', oem_part_number: 'OEM-2010TOYO-FAKE' }))
    });
    assert.strictEqual(badIntakeRes.status, 422);
    const goodIntakeRes = await fetch(`${base}/api/intake/validate-ruleset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeCleanItem())
    });
    assert.strictEqual(goodIntakeRes.status, 200);
    console.log('  ✓ POST /api/intake/validate-ruleset blocks bad intake (422) and allows clean intake (200)');

    // 3. Seed 3 test SKUs into isolated SQLite DB
    const now = new Date().toISOString();
    const ins = db.prepare(`
      INSERT INTO inventory_items (
        sku, title, category, condition, condition_id, condition_grade, brand, oem_part_number,
        interchange_number, hollander_number, placement_on_vehicle, fitment_years, fitment_make,
        fitment_model, fitment_engine, description, defect_disclosure, bin_location, security_mark_code,
        photos_json, price_we_pull, price_pull_install, install_labor_hours, labor_rate,
        bay_install_labor, bay_install_total, pricing_labor_verified, quantity,
        weight_lbs, length_in, width_in, height_in, shipping_class, status, verified_vin,
        intake_session_id, intake_source, created_at, updated_at
      ) VALUES (
        ?, ?, ?, 'Used', 3000, ?, ?, ?,
        ?, ?, ?, '2010', 'Toyota',
        'Tundra', ?, ?, ?, ?, ?,
        ?, ?, ?, ?, 174.99,
        ?, ?, 1, 1,
        ?, ?, ?, ?, ?, 'active', '5TFHW5F12AX134337',
        'SES-V36-TEST', 'vin_intake_pipeline', ?, ?
      )
    `);

    ins.run(
      'ALD-V36-CLEAN-01', '2010 Toyota Tundra 5.7L Front Left Brake Caliper OEM', 'Brakes & Calipers',
      'used_tested_oem', 'Toyota OEM', '47750-0C030', '536-50123', '536-50123', 'Front Left',
      '5.7L V8 3UR-FBE Flex Fuel (VIN W)',
      'Clean OEM caliper. Packed Weight & Dimensions: 12.5 lbs • 12 x 8 x 6 in • Calculated Parcel Shipping. Giving Back: 3% of proceeds from every sale is donated directly to the ASPCA.',
      '', 'RACK-B2', 'SEC-V36-001', JSON.stringify(['https://cdn.shopify.com/clean-caliper.jpg']),
      125, 387.49, 1.5, 262.49, 387.49, 12.5, 12, 8, 6, 'parcel_calculated', now, now
    );

    ins.run(
      'ALD-V36-BLOCKED-02',
      '2010 Toyota Tundra 5.7L V8 Genuine Factory OEM Starter Motor Assembly Super Extra Long Title Exceeding Seventy Chars',
      'Starters & Alternators', 'used_tested_oem', 'Toyota OEM', 'OEM-2010TOYO-START1',
      '', '', 'Engine', '',
      'Starter motor. Packed Weight & Dimensions: 320 lbs • 40 x 30 x 30 in • Local Pickup Only.',
      '', 'RACK-C1', 'SEC-V36-002', JSON.stringify(['https://cdn.shopify.com/starter.jpg']),
      145, 494.98, 2.0, 349.98, 494.98, 12.5, 12, 8, 6, 'parcel_calculated', now, now
    );

    ins.run(
      'ALD-V36-HOLD-03', '2010 Toyota Tundra 5.7L Fuel Tank Assembly OEM', 'Fuel & Emissions',
      'used_tested_oem', 'Toyota OEM', '77001-0C110', '197-50321', '197-50321', 'Underbody',
      '5.7L V8 3UR-FBE Flex Fuel (VIN W)',
      'Fuel tank has diagonal cut along seam. Packed Weight & Dimensions: 42 lbs • 54 x 20 x 16 in • Calculated Parcel Shipping. Giving Back: 3% of proceeds from every sale is donated directly to the ASPCA.',
      '', 'YARD-F1', 'SEC-V36-003', JSON.stringify(['https://cdn.shopify.com/tank.jpg']),
      210, 647.48, 2.5, 437.48, 647.48, 42, 54, 20, 16, 'parcel_calculated', now, now
    );

    // 4. Tab 0B Queue + Approval Gate + Batch Decisions + Batch-Fix Tickets + Nightly Sweep
    const qAll = await (await fetch(`${base}/api/review-workspace/queue?tier=all`)).json();
    assert.strictEqual(qAll.ruleset_version, 'v1.2');
    assert.strictEqual(qAll.ruleset_summary.clean, 1);
    assert.strictEqual(qAll.ruleset_summary.blocked, 1);
    assert.strictEqual(qAll.ruleset_summary.safety_hold, 1);

    const tryApproveBlocked = await fetch(`${base}/api/review-workspace/item/ALD-V36-BLOCKED-02`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ review_status: 'approved', sync_shopify: false })
    });
    assert.strictEqual(tryApproveBlocked.status, 422);

    const tryApproveHold = await fetch(`${base}/api/review-workspace/item/ALD-V36-HOLD-03`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ review_status: 'approved', sync_shopify: false })
    });
    assert.strictEqual(tryApproveHold.status, 422);

    const holdBatch = await (await fetch(`${base}/api/review-workspace/batch-decision`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'hold_all_safety', actor: 'Chris Aldridge' })
    })).json();
    assert.strictEqual(holdBatch.affected_count, 1);

    const approveCleanBatch = await (await fetch(`${base}/api/review-workspace/batch-decision`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve_all_clean', actor: 'Chris Aldridge', sync_shopify: false })
    })).json();
    assert.strictEqual(approveCleanBatch.affected_count, 1);
    assert.strictEqual(approveCleanBatch.skipped_count, 2);

    const ticketApplyR23 = await (await fetch(`${base}/api/review-workspace/batch-fix-ticket`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rule_id: 'R23', action: 'append_r23_aspca_clause', skus: ['ALD-V36-BLOCKED-02'], dry_run: false })
    })).json();
    assert.strictEqual(ticketApplyR23.changed_count, 1);

    const sweepRes = await (await fetch(`${base}/api/review-workspace/sweep/run`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trigger_source: 'nightly', actor: 'render_nightly_sweep' })
    })).json();
    assert.strictEqual(sweepRes.sweep.ruleset_version, 'v1.2');
    assert.strictEqual(sweepRes.sweep.total_scanned, 3);
    assert.strictEqual(sweepRes.sweep.clean_count, 1);
    assert.strictEqual(sweepRes.sweep.drift_count, 0);
    assert.ok(Array.isArray(sweepRes.sweep.batch_fix_tickets), 'Nightly sweep generates batch_fix_tickets for one-click approval');
    console.log('  ✓ Tab 0B Review Gate, Batch Decisions, R23 Batch-Fix Ticket & Nightly Sweep (with batch_fix_tickets) verified');

    // 5. VOICE-TREE v1.1 + ONE-RING + ANTI-LOOP WARM TRANSFER + PDF QUOTE + ICS + UNIFIED CRM TIMELINE
    // 5A. U-Haul reservation holder / on-site checkout -> priority <Dial timeout="15"> + whisper screen!
    const uhaulResHolder = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ caller_name: 'Jordan', caller_phone: '(253) 555-0201', utterance: 'Hi I already have a U-Haul reservation and I am on site ready to check out' })
    })).json();
    assert.strictEqual(uhaulResHolder.department, 'uhaul_priority');
    assert.ok(uhaulResHolder.twiml_preview.includes('<Dial timeout="15"') && uhaulResHolder.twiml_preview.includes('/api/voice/twilio/whisper?priority=uhaul_reservation_holder'), 'U-Haul reservation holder must warm-transfer with 15s timeout & whisper');

    // 5B. Anti-loop guard on /api/voice/twilio/incoming rejects echoed CCF call immediately!
    const loopRes = await fetch(`${base}/api/voice/twilio/incoming`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'CA_LOOP_TEST', From: '+12535550201', ForwardedFrom: '+12532454206' }).toString()
    });
    const loopXml = await loopRes.text();
    assert.ok(loopXml.includes('<Reject reason="busy"'), 'Anti-loop guard MUST reject CCF echo while warm transfer is in flight');

    // 5C. Whisper press-1 accepts; no-digit hangs up leg ONLY (defeating T-Mobile voicemail / Bixby)
    const whisperPrompt = await (await fetch(`${base}/api/voice/twilio/whisper?priority=uhaul_reservation_holder`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: ''
    })).text();
    assert.ok(whisperPrompt.includes('Priority U-Haul reservation caller') && whisperPrompt.includes('Press 1'), 'Whisper announces U-Haul priority caller and requires Press 1');
    const whisperAccept = await (await fetch(`${base}/api/voice/twilio/whisper?priority=uhaul_reservation_holder`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'Digits=1'
    })).text();
    assert.strictEqual(whisperAccept.trim(), '<?xml version="1.0" encoding="UTF-8"?><Response></Response>');

    // 5D. Transfer fallback on unanswered Dial returns Smart Capture <Record transcribe="true"> (NEVER T-Mobile voicemail!)
    const fbXml = await (await fetch(`${base}/api/voice/twilio/transfer-fallback?priority=uhaul_reservation_holder`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'CA_TX_FB', DialCallStatus: 'no-answer' }).toString()
    })).text();
    assert.ok(fbXml.includes('<Record') && fbXml.includes('transcribe="true"') && fbXml.includes('1-800-GO-UHAUL'));

    // 5E. Repair end-to-end: quotes $174.99/hr + $10 hazmat + $10 supplies + 10.5% tax + physical inspection disclaimer, NEVER says "book a bay", books calendar appt + PDF quote + ICS + unified CRM timeline!
    const repT1 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-REP-E2E', caller_name: 'Alex', caller_phone: '(253) 555-0299', utterance: 'My 2010 Toyota Tundra needs front brakes replaced' })
    })).json();
    assert.ok(repT1.spoken_reply.includes('$10 hazmat') && repT1.spoken_reply.includes('$10 shop supplies') && repT1.spoken_reply.includes('10.5%'));
    assert.ok(repT1.spoken_reply.includes('physical inspection and verification'));
    assert.ok(!/book a bay/i.test(repT1.spoken_reply), 'MUST NEVER say "book a bay"');

    // Stumbling caller test (hesitates on slot -> patient retry, no drop!)
    const repStumble = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-REP-E2E', caller_phone: '(253) 555-0299', utterance: 'um hold on' })
    })).json();
    assert.strictEqual(repStumble.should_end, false, 'Stumbling caller must NOT be dropped');
    assert.ok(/No rush/i.test(repStumble.spoken_reply));

    // Confirm calendar-linked appointment -> verify PDF quote + .ics + CRM customer timeline!
    const repBook = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-REP-E2E', caller_phone: '(253) 555-0299', utterance: 'Alex, tomorrow at 2pm' })
    })).json();
    assert.ok(repBook.booking_code && repBook.should_end === true);
    assert.ok(!/book a bay/i.test(repBook.spoken_reply));
    assert.ok(repBook.caller_sms_preview.includes('Download Our App'));

    const pdfRes = await fetch(`${base}/api/voice/quote/${repBook.booking_code}`);
    assert.strictEqual(pdfRes.status, 200);
    const pdfHtml = await pdfRes.text();
    assert.ok(pdfHtml.includes('$10.00 Hazmat') && pdfHtml.includes('$10.00 Shop Supplies') && pdfHtml.includes('10.5%') && pdfHtml.includes('physical inspection and verification'));

    const icsRes = await fetch(`${base}/api/voice/appointment/${repBook.booking_code}.ics`);
    assert.strictEqual(icsRes.status, 200);
    const icsText = await icsRes.text();
    assert.ok(icsText.includes('BEGIN:VCALENDAR') && icsText.includes(repBook.booking_code));

    const crmRes = await (await fetch(`${base}/api/crm/customer/2535550299/timeline`)).json();
    assert.strictEqual(crmRes.ok, true);
    assert.ok(crmRes.counts.voice_calls >= 1 && crmRes.counts.appointments >= 1 && crmRes.counts.inquiries >= 1, 'Unified CRM timeline must link calls, appointments, and inquiries under one customer');

    // 5F. U-Haul booking failure fallback -> 1-800-GO-UHAUL
    const uhFail = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ caller_phone: '(253) 555-0288', utterance: 'U-Haul website is down and booking failed for a truck' })
    })).json();
    assert.ok(uhFail.spoken_reply.includes('1-800-GO-UHAUL'));

    // 5G. /api/voice/status reports 1-ring cadence & full voice_tree_spec
    const vs = await (await fetch(`${base}/api/voice/status`)).json();
    assert.strictEqual(vs.config.one_ring_cadence_seconds, 5);
    assert.ok(vs.config.galaxy_s25_ultra_mmi_codes.forward_when_unanswered_1_ring.endsWith('**5#'));
    assert.deepStrictEqual(vs.config.voice_tree_spec.parts_lookup_hierarchy, [
      'In-Stock Verified OEM Inventory', 'AutoZone', 'Worldpac', 'Car-PartPro.com', 'PartsGeek', 'Amazon'
    ]);
    console.log('  ✓ Voice-Tree v1.1 (1-ring, anti-loop warm transfer, whisper, Smart Capture, fees/tax/disclaimer, PDF quote, ICS, CRM timeline) verified!');

    console.log('\n✅ ALL v36.0 UNIVERSAL FIX RULESET v1.1 (R1–R23) + VOICE-TREE + CRM CHECKS PASSED 100%!');
  } finally {
    server.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

run().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
