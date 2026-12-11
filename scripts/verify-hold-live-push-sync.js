#!/usr/bin/env node
/**
 * Isolated End-to-End Verification for Deploy-Proof Safety Hold Persistence & Shopify Co-Master Sync:
 *  Phase 1 — Live Push & Sync Button:
 *   - Verifies saving a Hold in Tab 0B immediately flips inventory_items.status='hold',
 *     removes the SKU from public storefront (/api/bootstrap, /api/health, /parts/:sku,
 *     /api/orders, /api/cart/validate, and all marketplace feeds), and invokes Shopify archive.
 *   - Verifies POST /api/sync/shopify reconciles holds, logs to sync_logs, and returns clear status.
 *
 *  Phase 2 — Deploy-Proof Fresh-Container Simulation (Deploy #1, Deploy #2, Hold-Release Deploy #3):
 *   - Deploy #1: Wipes SQLite completely (0 inventory_items, 0 item_review_audits — exact mirror of
 *     Render Docker COPY data/command_hub.db), starts with 20 ACTIVE SKUs on mock Shopify (11 approved
 *     holds + 9 clean), runs autoSyncKeepItemsOnStartup(), and proves:
 *       * Public count drops 20 -> 9 (-11, exact mirror of 492 -> 481) with ZERO manual re-holding
 *       * All 11 are HTTP 410 on /parts/:sku, HTTP 409 on /api/orders, and visible in Tab 0B HOLD queue
 *       * Mock Shopify receives status='ARCHIVED', ALDRIDGE_SAFETY_HOLD tag, and inventory available=0
 *   - Deploy #2: Chris holds a brand-new 12th SKU (NOT in approved-safety-holds.json) in /review,
 *     then wipes SQLite completely again and runs autoSyncKeepItemsOnStartup(), proving ALL 12 holds
 *     (original 11 + new 12th) survive the deploy via Shopify ALDRIDGE_SAFETY_HOLD hydration!
 *   - Deploy #3: Chris inspects & releases one of the manifest SKUs (pushing ACTIVE + ALDRIDGE_HOLD_RELEASED),
 *     wipes SQLite completely again, and proves the release persists across deploys (not re-held).
 *   - Guardrail: 2004 4Runner VIN JTEBU14R040057212 is NEVER auto-patched.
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

const CLEAN_9_SKUS = [
  'Front Left Brake Caliper',
  'Alternator Assembly',
  'Starter Motor',
  'Radiator Cooling Fan Shroud',
  'Instrument Cluster Speedometer',
  'Left Headlight Lamp',
  'Right Headlight Lamp',
  'Throttle Body Assembly',
  'Power Steering Pump'
].map((partName, i) => ({
  sku: `ALD-10TOY-KEEP-CLEAN-0${i + 1}`,
  vin: '5TFHW5F12AX134337',
  year: '2010',
  make: 'Toyota',
  model: 'Tundra',
  title: `2010 Toyota Tundra ${partName} OEM`
}));

const { db, updateSettings } = require('../src/db');
const {
  isMarketplaceSafeItem,
  pushSingleItemToShopify,
  SHOPIFY_SAFETY_HOLD_TAG,
  SHOPIFY_HOLD_RELEASED_TAG
} = require('../src/exporters');
const { server, autoSyncKeepItemsOnStartup } = require('../src/server');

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

function createMockShopifyStore() {
  const productsById = new Map();
  const all20 = [...HELD_11_SKUS, ...CLEAN_9_SKUS];
  all20.forEach((p, idx) => {
    const pid = String(900001 + idx);
    const vid = String(800001 + idx);
    const iid = String(700001 + idx);
    productsById.set(pid, {
      id: pid,
      gid: `gid://shopify/Product/${pid}`,
      handle: p.sku.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      title: p.title,
      sku: p.sku,
      vin: p.vin,
      year: p.year,
      make: p.make,
      model: p.model,
      status: 'ACTIVE',
      tags: [`VIN:${p.vin}`, 'Genuine OEM', 'Single-Unit-In-Stock'],
      variantId: vid,
      inventoryItemId: iid,
      available: 1,
      price: '150.00',
      photoUrl: `https://cdn.shopify.com/s/files/1/part-${p.sku.toLowerCase()}.jpg`
    });
  });

  const makeResponse = (status, bodyObj) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => bodyObj,
    text: async () => JSON.stringify(bodyObj)
  });

  const toGraphqlNode = (p) => ({
    id: p.gid,
    handle: p.handle,
    title: p.title,
    descriptionHtml: `<p>Verified OEM ${p.title}. Giving Back: 3% of proceeds from every sale is donated directly to the ASPCA.</p>`,
    productType: 'Suspension & Chassis',
    vendor: p.make.toUpperCase(),
    status: p.status,
    tags: [...p.tags],
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-10T00:00:00Z',
    images: { nodes: [{ url: p.photoUrl, altText: p.title }] },
    variants: {
      nodes: [{
        id: `gid://shopify/ProductVariant/${p.variantId}`,
        sku: p.sku,
        price: p.price,
        inventoryQuantity: p.available,
        inventoryItem: {
          id: `gid://shopify/InventoryItem/${p.inventoryItemId}`,
          measurement: { weight: { value: 14, unit: 'POUNDS' } }
        }
      }]
    },
    metafields: {
      nodes: [
        { namespace: 'custom', key: 'donor_vin', value: p.vin },
        { namespace: 'custom', key: 'fitment_years', value: p.year },
        { namespace: 'custom', key: 'packed_dimensions', value: '16 x 12 x 8 in' }
      ]
    }
  });

  const handleShopifyFetch = async (urlStr, opts = {}) => {
    const method = String(opts.method || 'GET').toUpperCase();
    const bodyStr = typeof opts.body === 'string' ? opts.body : '';

    if (urlStr.includes('/webhooks.json')) {
      return makeResponse(200, {
        webhooks: [
          { id: 1, topic: 'orders/create', address: 'https://aldridgeautosupply.com/api/webhooks/shopify' },
          { id: 2, topic: 'orders/paid', address: 'https://aldridgeautosupply.com/api/webhooks/shopify' },
          { id: 3, topic: 'inventory_levels/update', address: 'https://aldridgeautosupply.com/api/webhooks/shopify' },
          { id: 4, topic: 'products/update', address: 'https://aldridgeautosupply.com/api/webhooks/shopify' }
        ]
      });
    }

    if (urlStr.includes('/graphql.json')) {
      const parsed = JSON.parse(bodyStr || '{}');
      const q = String(parsed.query || '');
      const vars = parsed.variables || {};

      if (q.includes('HydrateAllowlistProducts')) {
        const filterStr = String(vars.queryFilter || '');
        const wantHoldTag = filterStr.includes(SHOPIFY_SAFETY_HOLD_TAG);
        const nodes = [...productsById.values()]
          .filter((p) => {
            if (!filterStr) return true;
            if (p.status === 'ACTIVE') return true;
            if (wantHoldTag && p.tags.includes(SHOPIFY_SAFETY_HOLD_TAG)) return true;
            return false;
          })
          .map(toGraphqlNode);
        return makeResponse(200, {
          data: { products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } },
          extensions: { cost: { throttleStatus: { currentlyAvailable: 1000 } } }
        });
      }

      if (q.includes('FindBySku')) {
        const skuQuery = String(vars.q || '').replace(/^sku:/i, '').trim().toUpperCase();
        const nodes = [...productsById.values()]
          .filter((p) => p.sku.toUpperCase() === skuQuery)
          .map((p) => ({
            id: p.gid,
            status: p.status,
            title: p.title,
            tags: [...p.tags],
            variants: { nodes: [{ inventoryItem: { id: `gid://shopify/InventoryItem/${p.inventoryItemId}` } }] }
          }));
        return makeResponse(200, { data: { products: { nodes } } });
      }

      if (q.includes('ArchiveNonPartProduct') || q.includes('productUpdate')) {
        const gid = String(vars.product?.id || '');
        const pid = (gid.match(/(\d+)$/) || [])[1];
        const prod = productsById.get(pid);
        if (prod && vars.product?.status) {
          prod.status = String(vars.product.status).toUpperCase();
        }
        return makeResponse(200, {
          data: {
            productUpdate: {
              product: prod ? { id: prod.gid, title: prod.title, status: prod.status } : null,
              userErrors: []
            }
          }
        });
      }

      if (q.includes('TagSafetyHold') || q.includes('tagsAdd')) {
        const gid = String(vars.id || '');
        const pid = (gid.match(/(\d+)$/) || [])[1];
        const prod = productsById.get(pid);
        if (prod) {
          for (const t of vars.addTags || []) {
            if (!prod.tags.includes(t)) prod.tags.push(t);
          }
          for (const t of vars.removeTags || []) {
            prod.tags = prod.tags.filter((x) => x !== t);
          }
        }
        return makeResponse(200, {
          data: {
            tagsAdd: { node: prod ? { id: prod.gid } : null, userErrors: [] },
            tagsRemove: { node: prod ? { id: prod.gid } : null, userErrors: [] }
          }
        });
      }

      return makeResponse(200, { data: {} });
    }

    if (urlStr.includes('/inventory_levels.json')) {
      const m = urlStr.match(/inventory_item_ids=(\d+)/);
      const iid = m ? m[1] : '';
      const prod = [...productsById.values()].find((p) => p.inventoryItemId === iid);
      return makeResponse(200, {
        inventory_levels: prod ? [{ location_id: 555001, inventory_item_id: Number(iid), available: prod.available }] : []
      });
    }

    if (urlStr.includes('/inventory_levels/set.json') && method === 'POST') {
      const parsed = JSON.parse(bodyStr || '{}');
      const iid = String(parsed.inventory_item_id || '');
      const prod = [...productsById.values()].find((p) => p.inventoryItemId === iid);
      if (prod) prod.available = Number(parsed.available ?? 0);
      return makeResponse(200, { inventory_level: { inventory_item_id: Number(iid), available: prod?.available ?? 0 } });
    }

    if (urlStr.match(/\/products\/(\d+)\.json/) && method === 'PUT') {
      const pid = urlStr.match(/\/products\/(\d+)\.json/)[1];
      const parsed = JSON.parse(bodyStr || '{}');
      const prod = productsById.get(pid);
      if (prod && parsed.product) {
        if (parsed.product.status) prod.status = String(parsed.product.status).toUpperCase();
        if (typeof parsed.product.tags === 'string') {
          prod.tags = parsed.product.tags.split(',').map((t) => t.trim()).filter(Boolean);
        }
        if (prod.status === 'ACTIVE') prod.available = 1;
      }
      return makeResponse(200, {
        product: prod ? {
          id: Number(prod.id),
          status: prod.status.toLowerCase(),
          tags: prod.tags.join(', '),
          variants: [{ id: Number(prod.variantId), inventory_item_id: Number(prod.inventoryItemId) }]
        } : {}
      });
    }

    if (urlStr.includes('/metafields.json')) {
      return makeResponse(200, { metafields: [], metafield: { id: 1 } });
    }

    return makeResponse(200, { ok: true, products: [] });
  };

  return { productsById, handleShopifyFetch };
}

async function run() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  console.log(`[Verify Hold Live Push] Running isolated E2E on ${base}`);

  const realFetch = globalThis.fetch;

  try {
    // =========================================================================
    // PHASE 1: /review Hold Save + Sync Button (Local / No Shopify Creds Yet)
    // =========================================================================
    db.prepare('DELETE FROM inventory_items').run();
    db.prepare('DELETE FROM item_review_audits').run();

    HELD_11_SKUS.forEach((h, i) => seedSku(h, i + 1));
    CLEAN_9_SKUS.forEach((c, i) => seedSku(c, 20 + i));

    const healthBefore = await (await realFetch(`${base}/api/health`)).json();
    const bootBefore = await (await realFetch(`${base}/api/bootstrap`)).json();
    assert.strictEqual(healthBefore.active_skus, 20, 'Starts with 20 active SKUs in /api/health');
    assert.strictEqual(healthBefore.deploy_proof_hold_persistence, true, '/api/health reports deploy_proof_hold_persistence=true');
    assert.strictEqual(healthBefore.approved_safety_holds_manifest_count, 11, '/api/health reports 11 approved safety holds in manifest');
    assert.strictEqual(bootBefore.inventory.length, 20, 'Starts with 20 active SKUs in /api/bootstrap');

    const now = new Date().toISOString();
    for (const h of HELD_11_SKUS.slice(0, 10)) {
      db.prepare(`
        INSERT INTO item_review_audits (sku, review_status, review_notes, reviewed_by, reviewed_at, updated_at)
        VALUES (?, 'hold', 'Safety Hold (R18)', 'Chris Aldridge', ?, ?)
      `).run(h.sku, now, now);
    }

    const eleventh = HELD_11_SKUS[10];
    const saveHoldRes = await realFetch(`${base}/api/review-workspace/item/${encodeURIComponent(eleventh.sku)}`, {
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

    const syncRes = await realFetch(`${base}/api/sync/shopify`, {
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

    const healthAfter = await (await realFetch(`${base}/api/health`)).json();
    const bootAfter = await (await realFetch(`${base}/api/bootstrap`)).json();
    assert.strictEqual(healthAfter.active_skus, 9, '/api/health active_skus dropped by 11 (20 -> 9)');
    assert.strictEqual(healthAfter.held_skus_count, 11, '/api/health reports held_skus_count = 11');
    assert.strictEqual(bootAfter.inventory.length, 9, '/api/bootstrap inventory dropped by 11 (20 -> 9)');

    const publicSkuSet = new Set(bootAfter.inventory.map((x) => x.sku));
    for (const h of HELD_11_SKUS) {
      assert.strictEqual(publicSkuSet.has(h.sku), false, `${h.sku} must NOT appear in /api/bootstrap inventory`);
      const dbRow = db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(h.sku);
      assert.strictEqual(dbRow.status, 'hold', `${h.sku} DB status must be hold`);
      assert.strictEqual(isMarketplaceSafeItem(dbRow), false, `${h.sku} must be rejected by isMarketplaceSafeItem`);

      const partPageRes = await realFetch(`${base}/parts/${encodeURIComponent(h.sku)}`);
      assert.strictEqual(partPageRes.status, 410, `${h.sku} /parts/:sku must return HTTP 410 Gone`);
      const partHtml = await partPageRes.text();
      assert.ok(!/Add to Cart|Book Bay Install/i.test(partHtml), `${h.sku} /parts/:sku must have NO Add to Cart or Book Bay Install buttons`);

      const cartValRes = await (await realFetch(`${base}/api/cart/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ sku: h.sku, qty: 1 }] })
      })).json();
      assert.strictEqual(cartValRes.ok, false, `${h.sku} must fail /api/cart/validate`);
      assert.ok(cartValRes.unavailable_skus.includes(h.sku));

      const orderRes = await realFetch(`${base}/api/orders`, {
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

    const queueHold = await (await realFetch(`${base}/api/review-workspace/queue?review_status=hold`)).json();
    assert.strictEqual(queueHold.counts.hold, 11, 'Tab 0B HOLD queue retains all 11 held SKUs for Chris');
    console.log('  ✓ Phase 1 passed: /review Hold + POST /api/sync/shopify drops all 11 SKUs (20 -> 9), HTTP 410/409');

    // =========================================================================
    // PHASE 2: DEPLOY-PROOF PERSISTENCE ACROSS WIPED RENDER CONTAINER DEPLOYS!
    // =========================================================================
    const mockShopify = createMockShopifyStore();
    globalThis.fetch = async (url, opts) => {
      const u = String(url || '');
      if (u.includes('aldridgesales.myshopify.com')) {
        return mockShopify.handleShopifyFetch(u, opts);
      }
      return realFetch(url, opts);
    };
    updateSettings({
      shopify_domain: 'aldridgesales.myshopify.com',
      shopify_admin_token: 'shpat_test_mock_token_123456'
    });

    // --- DEPLOY #1: Completely empty SQLite DB (exact mirror of Docker COPY data/command_hub.db),
    //     while Shopify STILL has all 20 products ACTIVE (mirroring live Shopify right now!).
    db.prepare('DELETE FROM inventory_items').run();
    db.prepare('DELETE FROM item_review_audits').run();
    db.prepare('DELETE FROM vin_intake_sessions').run();
    db.prepare('DELETE FROM donor_vehicles').run();

    await autoSyncKeepItemsOnStartup();

    const healthD1 = await (await realFetch(`${base}/api/health`)).json();
    const bootD1 = await (await realFetch(`${base}/api/bootstrap`)).json();
    assert.strictEqual(healthD1.active_skus, 9, 'Deploy #1: public active_skus drops immediately to 9 (mirror of 492 -> 481) with ZERO manual re-holding');
    assert.strictEqual(healthD1.held_skus_count, 11, 'Deploy #1: held_skus_count = 11');
    assert.strictEqual(bootD1.inventory.length, 9, 'Deploy #1: /api/bootstrap shows only 9 clean active SKUs');

    // Verify ALL 11 were archived, stamped ALDRIDGE_SAFETY_HOLD, and zeroed to available=0 on Shopify!
    for (const h of HELD_11_SKUS) {
      const sp = [...mockShopify.productsById.values()].find((p) => p.sku === h.sku);
      assert.strictEqual(sp.status, 'ARCHIVED', `Deploy #1 Shopify: ${h.sku} must be ARCHIVED`);
      assert.ok(sp.tags.includes(SHOPIFY_SAFETY_HOLD_TAG), `Deploy #1 Shopify: ${h.sku} must carry durable tag ${SHOPIFY_SAFETY_HOLD_TAG}`);
      assert.strictEqual(sp.available, 0, `Deploy #1 Shopify: ${h.sku} inventory must be zeroed to 0`);
    }
    console.log('  ✓ Deploy #1 passed: fresh wiped DB hydrates 20 -> 9 active + 11 holds, archives/tags/zeroes all 11 on Shopify with zero manual re-holding');

    // --- FUTURE HOLD + DEPLOY #2: Chris holds a brand-new 12th SKU (NOT in approved-safety-holds.json!),
    //     then Render deploys a brand-new container (wiping SQLite completely again!).
    const twelfthSku = CLEAN_9_SKUS[0].sku;
    const hold12Res = await realFetch(`${base}/api/review-workspace/item/${encodeURIComponent(twelfthSku)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        review_status: 'hold',
        review_notes: 'Future safety hold discovered during /review',
        reviewed_by: 'Chris Aldridge'
      })
    });
    assert.strictEqual(hold12Res.status, 200);
    const sp12 = [...mockShopify.productsById.values()].find((p) => p.sku === twelfthSku);
    assert.strictEqual(sp12.status, 'ARCHIVED', 'New 12th hold immediately ARCHIVED on Shopify');
    assert.ok(sp12.tags.includes(SHOPIFY_SAFETY_HOLD_TAG), `New 12th hold immediately tagged ${SHOPIFY_SAFETY_HOLD_TAG} on Shopify`);
    assert.strictEqual(sp12.available, 0, 'New 12th hold inventory zeroed to 0 on Shopify');

    // Wipe SQLite completely again (simulate Deploy #2!)
    db.prepare('DELETE FROM inventory_items').run();
    db.prepare('DELETE FROM item_review_audits').run();
    db.prepare('DELETE FROM vin_intake_sessions').run();
    db.prepare('DELETE FROM donor_vehicles').run();

    await autoSyncKeepItemsOnStartup();

    const healthD2 = await (await realFetch(`${base}/api/health`)).json();
    const bootD2 = await (await realFetch(`${base}/api/bootstrap`)).json();
    const queueHoldD2 = await (await realFetch(`${base}/api/review-workspace/queue?review_status=hold`)).json();
    assert.strictEqual(healthD2.active_skus, 8, 'Deploy #2: public active_skus stays at 8 (all 12 holds survived container wipe!)');
    assert.strictEqual(healthD2.held_skus_count, 12, 'Deploy #2: held_skus_count = 12 (original 11 + future 12th!)');
    assert.strictEqual(bootD2.inventory.length, 8, 'Deploy #2: /api/bootstrap shows 8 active SKUs');
    assert.strictEqual(queueHoldD2.counts.hold, 12, 'Deploy #2: Tab 0B HOLD queue retains all 12 held SKUs');
    const page12 = await realFetch(`${base}/parts/${encodeURIComponent(twelfthSku)}`);
    assert.strictEqual(page12.status, 410, 'Deploy #2: future 12th hold still returns HTTP 410 after container wipe');
    console.log('  ✓ Deploy #2 passed: wiped container restores ALL 12 holds (11 manifest + 1 future /review hold) from Shopify ALDRIDGE_SAFETY_HOLD');

    // --- HOLD RELEASE + DEPLOY #3: Chris inspects & releases one manifest SKU -> ACTIVE + ALDRIDGE_HOLD_RELEASED
    //     on Shopify -> wipe SQLite again -> verify release persists (manifest does NOT re-hold it!).
    const releasedSku = HELD_11_SKUS[10].sku; // ALD-06DOD-WINDSHIELD-GLA-8BA0
    db.prepare("UPDATE inventory_items SET status = 'active' WHERE sku = ?").run(releasedSku);
    db.prepare("UPDATE item_review_audits SET review_status = 'approved', review_notes = 'Physical shop inspection passed — hold released by Chris' WHERE sku = ?").run(releasedSku);
    const releasedRow = db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(releasedSku);
    const pushReleaseRes = await pushSingleItemToShopify(
      { ...releasedRow, photos: JSON.parse(releasedRow.photos_json || '[]') },
      null,
      ''
    );
    assert.strictEqual(pushReleaseRes.pushed, true, 'Re-publishing released manifest SKU to Shopify succeeds');
    const spReleased = [...mockShopify.productsById.values()].find((p) => p.sku === releasedSku);
    assert.strictEqual(spReleased.status, 'ACTIVE', 'Released SKU is ACTIVE on Shopify');
    assert.ok(!spReleased.tags.includes(SHOPIFY_SAFETY_HOLD_TAG), 'Released SKU no longer carries ALDRIDGE_SAFETY_HOLD');
    assert.ok(spReleased.tags.includes(SHOPIFY_HOLD_RELEASED_TAG), 'Released manifest SKU carries ALDRIDGE_HOLD_RELEASED');

    // Wipe SQLite completely again (simulate Deploy #3!)
    db.prepare('DELETE FROM inventory_items').run();
    db.prepare('DELETE FROM item_review_audits').run();
    db.prepare('DELETE FROM vin_intake_sessions').run();
    db.prepare('DELETE FROM donor_vehicles').run();

    await autoSyncKeepItemsOnStartup();

    const healthD3 = await (await realFetch(`${base}/api/health`)).json();
    const bootD3 = await (await realFetch(`${base}/api/bootstrap`)).json();
    assert.strictEqual(healthD3.active_skus, 9, 'Deploy #3: released SKU stays active across fresh container deploy (8 -> 9)');
    assert.strictEqual(healthD3.held_skus_count, 11, 'Deploy #3: held_skus_count drops 12 -> 11 after release');
    assert.ok(bootD3.inventory.some((x) => x.sku === releasedSku), 'Deploy #3: released SKU is back on public storefront');
    console.log('  ✓ Deploy #3 passed: explicit hold release (ALDRIDGE_HOLD_RELEASED) persists across wiped container deploys');

    // Guardrail check: 2004 4Runner VIN JTEBU14R040057212 was NOT auto-patched across any deploy
    const r04 = db.prepare("SELECT verified_vin FROM inventory_items WHERE sku = 'ALD-04TOY-TIRE-D312'").get();
    assert.strictEqual(r04.verified_vin, 'JTEBU14R040057212', '2004 4Runner VIN must NOT be auto-patched');
    console.log('  ✓ Guardrail passed: 2004 4Runner VIN JTEBU14R040057212 untouched (no auto-patch)');

    console.log('\n✅ ALL DEPLOY-PROOF SAFETY-HOLD PERSISTENCE & SHOPIFY CO-MASTER SYNC CHECKS PASSED 100%!');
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
