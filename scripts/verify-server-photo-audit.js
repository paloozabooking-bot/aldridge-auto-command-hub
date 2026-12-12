#!/usr/bin/env node
/**
 * Isolated End-to-End Verification for Server-Side Photo Audit Jobs (v36.1):
 *  (a) Async Remote Image Probe + Byte MD5 & 64-bit Perceptual dHash:
 *      - Broken remote Shopify CDN URL (HTTP 404) -> populates ctx.brokenPhotoUrls -> R7 BLOCK
 *      - Identical image bytes at two distinct Shopify CDN URLs -> exact MD5 -> R31 BLOCK
 *      - Re-encoded PNG vs JPEG copy of same visual image (different URLs & different MD5s) -> perceptual dHash (Hamming <= 4) -> R31 BLOCK
 *  (b) MD5-Cached Server-Side Gemini Vision Photo Audit:
 *      - Closes R6 (in_situ), R7 (wrong-part), visual R20 (bidirectional), R22/R28 (visual piece count),
 *        R26 (wide_vehicle), R29 (cover_only), plus R12/R21 (visible_defects)
 *      - Second run hits MD5 cache 100% -> 0 live Gemini API calls ($0 cost!)
 *  (c) Strict Read-Only Guardrail:
 *      - Zero edits to inventory_items (titles, prices, descriptions, statuses, VINs byte-for-byte identical)
 *      - All emitted batch_fix_tickets have dry_run: true and are ordered highest dollar first
 *      - 2004 4Runner VIN JTEBU14R040057212 untouched
 *
 * Uses an isolated temp DATA_DIR — NEVER touches repo data/command_hub.db!
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aldridge-photo-audit-'));
process.env.DATA_DIR = tmpDir;
process.env.PORT = '0';

const { db, updateSettings } = require('../src/db');
const {
  computePerceptualDHash,
  hammingDistanceHex64,
  DHASH_HAMMING_THRESHOLD
} = require('../src/photo-audit-engine');
const { server } = require('../src/server');

/** Generates distinct deterministic synthetic images with unique 9x8 block structures so distinct seeds never collide on dHash. */
function makePatternRgba(seed, width = 72, height = 64) {
  const data = Buffer.alloc(width * height * 4);
  let state = (seed * 2654435761 + 1013904223) >>> 0;
  const grid = new Uint8Array(9 * 8);
  for (let i = 0; i < grid.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    grid[i] = 20 + ((state >>> 24) % 215);
  }
  for (let y = 0; y < height; y++) {
    const gy = Math.min(7, Math.floor((y * 8) / height));
    for (let x = 0; x < width; x++) {
      const gx = Math.min(8, Math.floor((x * 9) / width));
      const v = grid[gy * 9 + gx];
      const idx = (y * width + x) * 4;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  return { width, height, data };
}

function encodePng(rgba) {
  const png = new PNG({ width: rgba.width, height: rgba.height });
  rgba.data.copy(png.data);
  return PNG.sync.write(png);
}

function encodeJpeg(rgba, quality = 82) {
  return Buffer.from(jpeg.encode({ data: rgba.data, width: rgba.width, height: rgba.height }, quality).data);
}

function seedAuditSku({ sku, title, price = 200, photos = [], desc = '', defect = 'Tested OEM part — verified donor VIN.', vin = '5TFHW5F12AX134337', qty = 1 }) {
  const now = new Date().toISOString();
  const baseDesc = desc || `Verified OEM ${title}. Packed Weight & Dimensions: 10 lbs • 14 x 10 x 8 in • Calculated Parcel Shipping. Giving Back: 3% of proceeds from every sale is donated directly to the ASPCA.`;
  db.prepare(`
    INSERT INTO inventory_items (
      sku, title, category, condition, condition_grade, brand,
      oem_part_number, hollander_number, interchange_number,
      fitment_years, fitment_make, fitment_model, fitment_engine,
      description, defect_disclosure, bin_location, photos_json,
      price_self_pull, price_we_pull, price_pull_install,
      install_labor_hours, pricing_labor_verified, quantity,
      weight_lbs, length_in, width_in, height_in, shipping_class,
      status, verified_vin, intake_session_id, intake_source, security_mark_code,
      created_at, updated_at
    ) VALUES (?, ?, 'Auto Parts', 'Used', 'used_tested_oem', 'OEM',
      '37110-0C020', '431-50111', '431-50111',
      '2010', 'Toyota', 'Tundra', '5.7L V8 3UR-FBE',
      ?, ?, 'RACK-B1', ?,
      ?, ?, ?, 1.5, 1, ?,
      10, 14, 10, 8, 'parcel_calculated',
      'active', ?, 'VIN-SES-PHOTO', 'vin_intake_pipeline', ?,
      ?, ?)
  `).run(
    sku, title, baseDesc, defect, JSON.stringify(photos),
    price * 0.8, price, price + 262.49, qty,
    vin, `SEC-${sku.slice(-4)}`, now, now
  );
}

async function run() {
  // First verify perceptual dHash unit invariant: PNG vs JPEG re-encode of SAME image has Hamming <= 4,
  // while two distinct patterns have Hamming > 4.
  const patSame = makePatternRgba(1);
  const patDiff = makePatternRgba(2);
  const samePng = encodePng(patSame);
  const sameJpg = encodeJpeg(patSame, 75);
  const diffJpg = encodeJpeg(patDiff, 85);
  const dSamePng = computePerceptualDHash(samePng, 'image/png');
  const dSameJpg = computePerceptualDHash(sameJpg, 'image/jpeg');
  const dDiffJpg = computePerceptualDHash(diffJpg, 'image/jpeg');
  assert.strictEqual(dSamePng.length, 16, 'dHash is 16-char hex');
  assert.ok(hammingDistanceHex64(dSamePng, dSameJpg) <= DHASH_HAMMING_THRESHOLD, `PNG vs recompressed JPEG dHash distance (${hammingDistanceHex64(dSamePng, dSameJpg)}) <= ${DHASH_HAMMING_THRESHOLD}`);
  assert.ok(hammingDistanceHex64(dSamePng, dDiffJpg) > DHASH_HAMMING_THRESHOLD, `Distinct images dHash distance (${hammingDistanceHex64(dSamePng, dDiffJpg)}) > ${DHASH_HAMMING_THRESHOLD}`);
  console.log(`  ✓ Perceptual dHash verified: PNG vs re-encoded JPEG Hamming=${hammingDistanceHex64(dSamePng, dSameJpg)} (<= ${DHASH_HAMMING_THRESHOLD}); distinct image Hamming=${hammingDistanceHex64(dSamePng, dDiffJpg)}`);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  console.log(`[Verify Server Photo Audit] Running isolated E2E on ${base}`);

  const realFetch = globalThis.fetch;

  try {
    db.prepare('DELETE FROM inventory_items').run();
    db.prepare('DELETE FROM item_review_audits').run();
    db.prepare('DELETE FROM photo_probe_cache').run();
    db.prepare('DELETE FROM photo_vision_audit_cache').run();

    // Build mock Shopify CDN image catalog
    const cdnImages = {
      'https://cdn.shopify.com/s/files/1/clean-part.jpg': { status: 200, ct: 'image/jpeg', buf: encodeJpeg(makePatternRgba(3)) },
      'https://cdn.shopify.com/s/files/1/broken-404.jpg': { status: 404, ct: 'text/html', buf: Buffer.from('Not Found') },
      // R31 exact byte MD5 reuse at TWO DIFFERENT Shopify CDN URLs
      'https://cdn.shopify.com/s/files/1/pedal-copy-a.jpg': { status: 200, ct: 'image/jpeg', buf: diffJpg },
      'https://cdn.shopify.com/s/files/1/pedal-copy-b.jpg': { status: 200, ct: 'image/jpeg', buf: diffJpg },
      // R31 perceptual dHash reuse (PNG vs JPEG recompression of same visual photo -> different MD5 & different URL!)
      'https://cdn.shopify.com/s/files/1/shifter-orig.png': { status: 200, ct: 'image/png', buf: samePng },
      'https://cdn.shopify.com/s/files/1/shifter-recomp.jpg': { status: 200, ct: 'image/jpeg', buf: sameJpg },
      // Vision test images (distinct patterns so they don't collide on R31)
      'https://cdn.shopify.com/s/files/1/in-situ-r6.jpg': { status: 200, ct: 'image/jpeg', buf: encodeJpeg(makePatternRgba(4)) },
      'https://cdn.shopify.com/s/files/1/wrong-part-r7.jpg': { status: 200, ct: 'image/jpeg', buf: encodeJpeg(makePatternRgba(5)) },
      'https://cdn.shopify.com/s/files/1/wide-shot-r26.jpg': { status: 200, ct: 'image/jpeg', buf: encodeJpeg(makePatternRgba(6)) },
      'https://cdn.shopify.com/s/files/1/cover-only-r29.jpg': { status: 200, ct: 'image/jpeg', buf: encodeJpeg(makePatternRgba(7)) },
      'https://cdn.shopify.com/s/files/1/two-pieces-r22-r28.jpg': { status: 200, ct: 'image/jpeg', buf: encodeJpeg(makePatternRgba(8)) },
      'https://cdn.shopify.com/s/files/1/photo2-mismatch-p1.jpg': { status: 200, ct: 'image/jpeg', buf: encodeJpeg(makePatternRgba(9)) },
      'https://cdn.shopify.com/s/files/1/photo2-real-not-stock.jpg': { status: 200, ct: 'image/jpeg', buf: encodeJpeg(makePatternRgba(10)) },
      'https://cdn.shopify.com/s/files/1/photo2-undisclosed-p1.jpg': { status: 200, ct: 'image/jpeg', buf: encodeJpeg(makePatternRgba(11)) },
      'https://cdn.shopify.com/s/files/1/photo2-actually-stock.jpg': { status: 200, ct: 'image/jpeg', buf: encodeJpeg(makePatternRgba(12)) }
    };

    // Seed 11 SKUs exercising EVERY single probe & Vision photo rule + 2004 4Runner VIN guardrail
    seedAuditSku({ sku: 'ALD-PHOTO-CLEAN-01', title: '2010 Toyota Tundra Alternator Assembly OEM', price: 950, photos: ['https://cdn.shopify.com/s/files/1/clean-part.jpg'] });
    seedAuditSku({ sku: 'ALD-PHOTO-R7-404', title: '2010 Toyota Tundra Starter Motor OEM', price: 850, photos: ['https://cdn.shopify.com/s/files/1/broken-404.jpg'] });
    seedAuditSku({ sku: 'ALD-PHOTO-R31-MD5A', title: '2010 Toyota Tundra Accelerator Pedal A OEM', price: 750, photos: ['https://cdn.shopify.com/s/files/1/pedal-copy-a.jpg'] });
    seedAuditSku({ sku: 'ALD-PHOTO-R31-MD5B', title: '2010 Toyota Tundra Accelerator Pedal B OEM', price: 740, photos: ['https://cdn.shopify.com/s/files/1/pedal-copy-b.jpg'] });
    seedAuditSku({ sku: 'ALD-PHOTO-R31-DHASHA', title: '2010 Toyota Tundra Floor Shifter A OEM', price: 650, photos: ['https://cdn.shopify.com/s/files/1/shifter-orig.png'] });
    seedAuditSku({ sku: 'ALD-PHOTO-R31-DHASHB', title: '2010 Toyota Tundra Floor Shifter B OEM', price: 640, photos: ['https://cdn.shopify.com/s/files/1/shifter-recomp.jpg'] });
    seedAuditSku({ sku: 'ALD-PHOTO-R6-INSITU', title: '2010 Toyota Tundra Power Steering Pump OEM', price: 550, photos: ['https://cdn.shopify.com/s/files/1/in-situ-r6.jpg'] });
    seedAuditSku({ sku: 'ALD-PHOTO-R7-WRONG', title: '2010 Toyota Tundra Left Side Mirror OEM', price: 500, photos: ['https://cdn.shopify.com/s/files/1/wrong-part-r7.jpg'] });
    seedAuditSku({ sku: 'ALD-PHOTO-R26-WIDE', title: '2010 Toyota Tundra Right Fender Flare OEM', price: 450, photos: ['https://cdn.shopify.com/s/files/1/wide-shot-r26.jpg'] });
    seedAuditSku({ sku: 'ALD-PHOTO-R29-COVER', title: '2010 Toyota Tundra Engine Bay Fuse Box OEM', price: 400, photos: ['https://cdn.shopify.com/s/files/1/cover-only-r29.jpg'] });
    seedAuditSku({ sku: 'ALD-PHOTO-R22-R28', title: '2010 Toyota Tundra Windshield Wiper Arm OEM', price: 350, qty: 1, photos: ['https://cdn.shopify.com/s/files/1/two-pieces-r22-r28.jpg'] });
    seedAuditSku({
      sku: 'ALD-PHOTO-R20-CLAIMS',
      title: '2010 Toyota Tundra Throttle Body OEM',
      price: 300,
      photos: ['https://cdn.shopify.com/s/files/1/photo2-mismatch-p1.jpg', 'https://cdn.shopify.com/s/files/1/photo2-real-not-stock.jpg'],
      desc: 'Verified OEM Throttle Body. Photo 2 is a stock reference illustration. Packed Weight & Dimensions: 10 lbs • 14 x 10 x 8 in • Calculated Parcel Shipping. Giving Back: 3% of proceeds from every sale is donated directly to the ASPCA.'
    });
    seedAuditSku({
      sku: 'ALD-PHOTO-R20-OMITS',
      title: '2004 Toyota 4Runner MAF Sensor OEM',
      price: 250,
      vin: 'JTEBU14R040057212', // Guardrail: must remain untouched!
      photos: ['https://cdn.shopify.com/s/files/1/photo2-undisclosed-p1.jpg', 'https://cdn.shopify.com/s/files/1/photo2-actually-stock.jpg']
    });

    // Snapshot inventory_items BEFORE running any audit jobs to prove strict 100% read-only behavior!
    const snapshotBefore = JSON.stringify(db.prepare('SELECT * FROM inventory_items ORDER BY id ASC').all());

    // Mock Shopify CDN + Gemini Vision REST API
    let geminiCallCount = 0;
    const visionResponsesByTitleFragment = [
      { match: 'Alternator Assembly', res: { photo_matches_title: true, wrong_part_reason: '', photo_frame_type: 'single_isolated_part', photo_piece_count: 1, is_cover_only: false, photo2_is_stock_illustration: null, visible_defects: [], confidence: 0.96, summary: 'Clean removed alternator close-up.' } },
      { match: 'Accelerator Pedal', res: { photo_matches_title: true, wrong_part_reason: '', photo_frame_type: 'single_isolated_part', photo_piece_count: 1, is_cover_only: false, photo2_is_stock_illustration: null, visible_defects: [], confidence: 0.95, summary: 'Removed pedal.' } },
      { match: 'Floor Shifter', res: { photo_matches_title: true, wrong_part_reason: '', photo_frame_type: 'single_isolated_part', photo_piece_count: 1, is_cover_only: false, photo2_is_stock_illustration: null, visible_defects: [], confidence: 0.95, summary: 'Removed shifter.' } },
      { match: 'Power Steering Pump', res: { photo_matches_title: true, wrong_part_reason: '', photo_frame_type: 'in_situ', photo_piece_count: 1, is_cover_only: false, photo2_is_stock_illustration: null, visible_defects: [], confidence: 0.92, summary: 'Pump still mounted in engine bay.' } },
      { match: 'Left Side Mirror', res: { photo_matches_title: false, wrong_part_reason: 'Photo shows an interior dome/map light instead of a side mirror', photo_frame_type: 'single_isolated_part', photo_piece_count: 1, is_cover_only: false, photo2_is_stock_illustration: null, visible_defects: [], confidence: 0.98, summary: 'Wrong part photographed.' } },
      { match: 'Right Fender Flare', res: { photo_matches_title: true, wrong_part_reason: '', photo_frame_type: 'wide_vehicle', photo_piece_count: 1, is_cover_only: false, photo2_is_stock_illustration: null, visible_defects: [], confidence: 0.93, summary: 'Wide exterior shot of entire muddy truck.' } },
      { match: 'Engine Bay Fuse Box', res: { photo_matches_title: true, wrong_part_reason: '', photo_frame_type: 'cover_only', photo_piece_count: 1, is_cover_only: true, photo2_is_stock_illustration: null, visible_defects: ['cracked housing'], confidence: 0.97, summary: 'Only plastic lid shown; fuses and relays underneath are hidden.' } },
      { match: 'Windshield Wiper Arm', res: { photo_matches_title: true, wrong_part_reason: '', photo_frame_type: 'single_isolated_part', photo_piece_count: 2, is_cover_only: false, photo2_is_stock_illustration: null, visible_defects: ['heavy rust'], confidence: 0.94, summary: 'Two wiper arms photographed together.' } },
      { match: 'Throttle Body', res: { photo_matches_title: true, wrong_part_reason: '', photo_frame_type: 'single_isolated_part', photo_piece_count: 1, is_cover_only: false, photo2_is_stock_illustration: false, visible_defects: [], confidence: 0.95, summary: 'Photo 2 is a real bench photo, not a stock illustration.' } },
      { match: 'MAF Sensor', res: { photo_matches_title: true, wrong_part_reason: '', photo_frame_type: 'single_isolated_part', photo_piece_count: 1, is_cover_only: false, photo2_is_stock_illustration: true, visible_defects: [], confidence: 0.95, summary: 'Photo 2 is a white-background catalog diagram/stock illustration.' } }
    ];

    updateSettings({ gemini_api_key: 'AIzaTestMockGeminiVisionKey12345' });
    globalThis.fetch = async (url, opts) => {
      const u = String(url || '');
      if (cdnImages[u]) {
        const img = cdnImages[u];
        return {
          ok: img.status >= 200 && img.status < 300,
          status: img.status,
          headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? img.ct : null) },
          arrayBuffer: async () => img.buf.buffer.slice(img.buf.byteOffset, img.buf.byteOffset + img.buf.byteLength)
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        geminiCallCount++;
        const body = JSON.parse(String(opts?.body || '{}'));
        const promptText = String(body?.contents?.[0]?.parts?.[0]?.text || '');
        const hit = visionResponsesByTitleFragment.find((v) => promptText.includes(v.match));
        const payload = hit ? hit.res : visionResponsesByTitleFragment[0].res;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }]
          }),
          text: async () => JSON.stringify(payload)
        };
      }
      return realFetch(url, opts);
    };

    // RUN #1: Full server-side photo audit (Job A probe + Job B Gemini Vision + read-only sweep)
    const run1Res = await realFetch(`${base}/api/review-workspace/photo-audit/run-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor: 'verify_script', skip_export_drift: true })
    });
    assert.strictEqual(run1Res.status, 200);
    const run1 = await run1Res.json();
    assert.strictEqual(run1.ok, true);
    assert.strictEqual(run1.read_only, true);

    // Verify Job (a) Probe & MD5/dHash results
    assert.strictEqual(run1.probe.broken_count, 1, 'Job (a) caught 1 broken remote Shopify CDN URL (HTTP 404)');
    assert.ok(run1.probe.broken_urls.includes('https://cdn.shopify.com/s/files/1/broken-404.jpg'));
    assert.strictEqual(run1.probe.r31_reused_clusters.length, 2, 'Job (a) caught BOTH R31 clusters (1 exact MD5 + 1 perceptual dHash)');
    assert.ok(run1.probe.r31_reused_clusters.some((c) => c.match_type === 'exact_md5'));
    assert.ok(run1.probe.r31_reused_clusters.some((c) => c.match_type === 'perceptual_dhash'));

    // Verify Job (b) Gemini Vision results
    assert.strictEqual(run1.vision.audited_live_gemini, 12, 'Job (b) audited 12 valid SKUs via Gemini Vision (skipped 1 broken 404)');
    assert.strictEqual(run1.vision.skipped_broken_photo, 1, 'Job (b) skipped the 1 broken 404 SKU');
    assert.strictEqual(geminiCallCount, 12);

    // Verify every single visual & probe rule fired accurately in the sweep report!
    const bySku = new Map(run1.sweep.flagged_skus.map((f) => [f.sku, f]));
    const rulesFor = (sku) => {
      const f = bySku.get(sku);
      return f ? new Set([...(f.block || []), ...(f.hold || []), ...(f.fix || [])]) : new Set();
    };

    assert.strictEqual(bySku.has('ALD-PHOTO-CLEAN-01'), false, 'Clean SKU passes all 31 rules with 0 flags');
    assert.ok(rulesFor('ALD-PHOTO-R7-404').has('R7'), 'Broken remote Shopify CDN URL triggers R7 BLOCK');
    assert.ok(rulesFor('ALD-PHOTO-R31-MD5A').has('R31'), 'Exact remote MD5 copy A triggers R31 BLOCK');
    assert.ok(rulesFor('ALD-PHOTO-R31-MD5B').has('R31'), 'Exact remote MD5 copy B triggers R31 BLOCK');
    assert.ok(rulesFor('ALD-PHOTO-R31-DHASHA').has('R31'), 'Perceptual dHash PNG triggers R31 BLOCK');
    assert.ok(rulesFor('ALD-PHOTO-R31-DHASHB').has('R31'), 'Perceptual dHash re-encoded JPEG triggers R31 BLOCK');
    assert.ok(rulesFor('ALD-PHOTO-R6-INSITU').has('R6'), 'Vision in_situ triggers R6 FIX');
    assert.ok(rulesFor('ALD-PHOTO-R7-WRONG').has('R7'), 'Vision photo_matches_title=false triggers R7 BLOCK');
    assert.ok(rulesFor('ALD-PHOTO-R26-WIDE').has('R26'), 'Vision wide_vehicle triggers R26 FIX');
    assert.ok(rulesFor('ALD-PHOTO-R29-COVER').has('R29'), 'Vision is_cover_only=true triggers R29 BLOCK');
    assert.ok(rulesFor('ALD-PHOTO-R29-COVER').has('R12'), 'Vision visible_defects (cracked housing) triggers R12 on Tested Working');
    assert.ok(rulesFor('ALD-PHOTO-R29-COVER').has('R21'), 'Vision visible_defects omitted from disclosure triggers R21');
    assert.ok(rulesFor('ALD-PHOTO-R22-R28').has('R22'), 'Vision photo_piece_count=2 vs Qty=1 triggers R22');
    assert.ok(rulesFor('ALD-PHOTO-R22-R28').has('R28'), 'Vision photo_piece_count=2 unstated triggers R28');
    assert.ok(rulesFor('ALD-PHOTO-R20-CLAIMS').has('R20'), 'Vision photo2_is_stock_illustration=false contradicts stock claim -> R20');
    assert.ok(rulesFor('ALD-PHOTO-R20-OMITS').has('R20'), 'Vision photo2_is_stock_illustration=true without disclosure -> R20');

    // Verify prioritized highest-dollar-first ordering & dry_run=true on ALL tickets
    const prices = run1.sweep.flagged_skus.map((f) => f.price_we_pull);
    for (let i = 1; i < prices.length; i++) {
      assert.ok(prices[i - 1] >= prices[i], 'flagged_skus sorted highest dollar first');
    }
    assert.ok(run1.sweep.batch_fix_tickets.length >= 6, 'Emits structured photo review batch tickets');
    for (const tk of run1.sweep.batch_fix_tickets) {
      assert.strictEqual(tk.dry_run, true, `Ticket ${tk.ticket_id} MUST default to dry_run: true`);
    }

    // Verify Tab 0B queue exposes cached photo_audit & blocks Approve on R7/R29/R31!
    const queueRes = await (await realFetch(`${base}/api/review-workspace/queue`)).json();
    const coverItem = queueRes.items.find((it) => it.sku === 'ALD-PHOTO-R29-COVER');
    assert.ok(coverItem?.photo_audit?.vision_audited === true, 'Tab 0B queue includes read-only photo_audit vision summary');
    assert.strictEqual(coverItem.universal_ruleset.can_approve, false, 'Tab 0B Approve gate blocks R29 cover-only SKU');

    // RUN #2: Re-run full photo audit -> prove 100% cache hit = 0 network probes & 0 Gemini calls ($0 cost!)
    const geminiCallsBeforeRun2 = geminiCallCount;
    const run2Res = await realFetch(`${base}/api/review-workspace/photo-audit/run-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor: 'verify_script_rerun', skip_export_drift: true })
    });
    assert.strictEqual(run2Res.status, 200);
    const run2 = await run2Res.json();
    assert.strictEqual(run2.probe.probed_network, 0, 'Re-run hits probe cache 100% (0 network fetches)');
    assert.strictEqual(run2.vision.audited_live_gemini, 0, 'Re-run hits MD5 Vision cache 100% (0 Gemini API calls, $0 cost!)');
    assert.strictEqual(run2.vision.cache_hits, 12, 'Re-run serves all 12 valid SKUs from MD5 Vision cache');
    assert.strictEqual(geminiCallCount, geminiCallsBeforeRun2, 'Confirmed zero outbound Gemini HTTP calls on re-run');

    // Verify /api/review-workspace/photo-audit/status & /api/health summary
    const statusJson = await (await realFetch(`${base}/api/review-workspace/photo-audit/status`)).json();
    assert.strictEqual(statusJson.ok, true);
    assert.strictEqual(statusJson.read_only, true);
    assert.strictEqual(statusJson.cache.probe_cache.broken_urls, 1);
    assert.strictEqual(statusJson.cache.vision_cache.cached_vision_audits, 12);

    const healthJson = await (await realFetch(`${base}/api/health`)).json();
    assert.strictEqual(healthJson.server_photo_audit_ready, true);
    assert.strictEqual(healthJson.photo_audit_summary.vision_cache.cached_vision_audits, 12);

    // STRICT READ-ONLY GUARDRAIL CHECK: inventory_items must be 100% byte-for-byte unchanged!
    const snapshotAfter = JSON.stringify(db.prepare('SELECT * FROM inventory_items ORDER BY id ASC').all());
    assert.strictEqual(snapshotAfter, snapshotBefore, 'STRICT GUARDRAIL: inventory_items MUST be 100% untouched (zero title/price/desc/status/VIN edits)');
    const r04 = db.prepare("SELECT verified_vin FROM inventory_items WHERE sku = 'ALD-PHOTO-R20-OMITS'").get();
    assert.strictEqual(r04.verified_vin, 'JTEBU14R040057212', '2004 4Runner VIN untouched');

    console.log('  ✓ Job (a) Remote Probe + MD5 + Perceptual dHash: caught HTTP 404 (R7), exact MD5 CDN reuse (R31), and PNG-vs-JPEG perceptual dHash reuse (R31)');
    console.log('  ✓ Job (b) MD5-Cached Gemini Vision: caught R6, R7 wrong-part, bidirectional R20, R22, R26, R28, R29, and visible_defects (R12/R21)');
    console.log('  ✓ Re-run MD5 Cache Check: 0 network fetches & 0 Gemini calls on re-run ($0 cost)');
    console.log('  ✓ Strict Read-Only Guardrail: inventory_items 100% byte-for-byte unchanged; all tickets dry_run=true; 2004 4Runner VIN untouched');
    console.log('\n✅ ALL SERVER-SIDE PHOTO AUDIT (PROBE + MD5/dHash + GEMINI VISION) CHECKS PASSED 100%!');
  } finally {
    globalThis.fetch = realFetch;
    server.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

run().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
