#!/usr/bin/env node
/**
 * Isolated End-to-End Verification for Permanent "Delete SKU" in /review:
 *  - Verifies /review UI serves the permanent "Delete SKU" button (with confirm prompt) and auto-advance to next unreviewed SKU.
 *  - Verifies DELETE /api/review-workspace/item/:sku requires confirmation, permanently deletes from
 *    inventory_items AND item_review_audits, records a tombstone, and removes the SKU from Shopify
 *    (both productDelete path AND archived+ALDRIDGE_PERMANENTLY_DELETED fallback path) + all storefront/feed endpoints.
 *  - Verifies deploy-proof persistence: wipes SQLite completely (simulating an ephemeral Render deploy),
 *    runs autoSyncKeepItemsOnStartup(), and proves deleted SKUs NEVER reappear!
 *
 * Uses an isolated temp DATA_DIR — NEVER touches repo data/command_hub.db!
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aldridge-delete-sku-'));
process.env.DATA_DIR = tmpDir;
process.env.PORT = '0';

const { db, updateSettings } = require('../src/db');
const { SHOPIFY_PERMANENTLY_DELETED_TAG, SHOPIFY_SAFETY_HOLD_TAG } = require('../src/exporters');
const { server, autoSyncKeepItemsOnStartup } = require('../src/server');

const TEST_SKUS = [
  { sku: 'ALD-10TOY-DEL-HARD-01', title: '2010 Toyota Tundra Alternator Assembly OEM', price: 320, vin: '5TFHW5F12AX134337', blockDelete: false },
  { sku: 'ALD-10TOY-DEL-FALLBACK-02', title: '2010 Toyota Tundra Starter Motor OEM', price: 240, vin: '5TFHW5F12AX134337', blockDelete: true },
  { sku: 'ALD-10TOY-KEEP-ACTIVE-03', title: '2010 Toyota Tundra Throttle Body OEM', price: 190, vin: '5TFHW5F12AX134337', blockDelete: false },
  { sku: 'ALD-10TOY-KEEP-ACTIVE-04', title: '2010 Toyota Tundra Power Steering Pump OEM', price: 175, vin: '5TFHW5F12AX134337', blockDelete: false }
];

function createMockShopifyStore() {
  const productsById = new Map();
  TEST_SKUS.forEach((p, idx) => {
    const pid = String(950001 + idx);
    const vid = String(850001 + idx);
    const iid = String(750001 + idx);
    productsById.set(pid, {
      id: pid,
      gid: `gid://shopify/Product/${pid}`,
      handle: p.sku.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      title: p.title,
      sku: p.sku,
      vin: p.vin,
      year: '2010',
      make: 'Toyota',
      model: 'Tundra',
      status: 'ACTIVE',
      tags: [`VIN:${p.vin}`, 'Genuine OEM', 'Single-Unit-In-Stock', SHOPIFY_SAFETY_HOLD_TAG],
      variantId: vid,
      inventoryItemId: iid,
      available: 1,
      price: p.price.toFixed(2),
      blockDelete: p.blockDelete,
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
    productType: 'Auto Parts',
    vendor: 'TOYOTA',
    status: p.status,
    tags: [...p.tags],
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-12T00:00:00Z',
    images: { nodes: [{ url: p.photoUrl, altText: p.title }] },
    variants: {
      nodes: [{
        id: `gid://shopify/ProductVariant/${p.variantId}`,
        sku: p.sku,
        price: p.price,
        inventoryQuantity: p.available,
        inventoryItem: {
          id: `gid://shopify/InventoryItem/${p.inventoryItemId}`,
          measurement: { weight: { value: 12, unit: 'POUNDS' } }
        }
      }]
    },
    metafields: {
      nodes: [
        { namespace: 'custom', key: 'donor_vin', value: p.vin },
        { namespace: 'custom', key: 'fitment_years', value: '2010' },
        { namespace: 'custom', key: 'oem_part_number', value: '27060-0S020' },
        { namespace: 'custom', key: 'packed_dimensions', value: '14 x 10 x 8 in' }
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
        // Deliberately include ALL remaining Shopify products (even archived) so we prove the hydration filter skips ALDRIDGE_PERMANENTLY_DELETED!
        const nodes = [...productsById.values()].map(toGraphqlNode);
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

      if (q.includes('productUpdate')) {
        const gid = String(vars.product?.id || '');
        const pid = (gid.match(/(\d+)$/) || [])[1];
        const prod = productsById.get(pid);
        if (prod && vars.product?.status) {
          prod.status = String(vars.product.status).toUpperCase();
        }
        return makeResponse(200, {
          data: {
            productUpdate: {
              product: prod ? { id: prod.gid, status: prod.status } : null,
              userErrors: []
            }
          }
        });
      }

      if (q.includes('tagsAdd')) {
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

      if (q.includes('productDelete')) {
        const gid = String(vars.input?.id || '');
        const pid = (gid.match(/(\d+)$/) || [])[1];
        const prod = productsById.get(pid);
        if (!prod) {
          return makeResponse(200, { data: { productDelete: { deletedProductId: null, userErrors: [{ field: ['id'], message: 'Not found' }] } } });
        }
        if (prod.blockDelete) {
          return makeResponse(200, {
            data: {
              productDelete: {
                deletedProductId: null,
                userErrors: [{ field: ['id'], message: 'Cannot delete product with existing order history' }]
              }
            }
          });
        }
        productsById.delete(pid);
        return makeResponse(200, {
          data: { productDelete: { deletedProductId: gid, userErrors: [] } }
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

    return makeResponse(200, { ok: true, products: [] });
  };

  return { productsById, handleShopifyFetch };
}

function seedLocalSkus(mockStore) {
  const now = new Date().toISOString();
  db.prepare('DELETE FROM inventory_items').run();
  db.prepare('DELETE FROM item_review_audits').run();
  db.prepare('DELETE FROM deleted_skus_tombstones').run();

  let i = 1;
  for (const p of mockStore.productsById.values()) {
    // Strip the mock hold tag on KEEP items so all 4 start cleanly active
    p.tags = p.tags.filter((t) => t !== SHOPIFY_SAFETY_HOLD_TAG);
    db.prepare(`
      INSERT INTO inventory_items (
        sku, title, category, condition, condition_grade, brand,
        oem_part_number, hollander_number, interchange_number,
        fitment_years, fitment_make, fitment_model, fitment_engine,
        description, defect_disclosure, bin_location, photos_json,
        price_self_pull, price_we_pull, price_pull_install,
        install_labor_hours, pricing_labor_verified, quantity,
        weight_lbs, length_in, width_in, height_in, shipping_class,
        shopify_product_id, shopify_variant_id, shopify_inventory_item_id,
        status, verified_vin, intake_session_id, intake_source, security_mark_code,
        created_at, updated_at
      ) VALUES (?, ?, 'Auto Parts', 'Used', 'used_tested_oem', 'OEM',
        '27060-0S020', '400-52012', '400-52012',
        '2010', 'Toyota', 'Tundra', '5.7L V8 3UR-FBE',
        'Verified OEM part. Packed Weight & Dimensions: 12 lbs • 14 x 10 x 8 in • Calculated Parcel Shipping. Giving Back: 3% of proceeds from every sale is donated directly to the ASPCA.',
        '', 'RACK-A1', ?,
        ?, ?, ?, 1.5, 1, 1,
        12, 14, 10, 8, 'parcel_calculated',
        ?, ?, ?,
        'active', ?, 'VIN-SES-DEL', 'vin_intake_pipeline', ?,
        ?, ?)
    `).run(
      p.sku, p.title, JSON.stringify([p.photoUrl]),
      Number(p.price) * 0.8, Number(p.price), Number(p.price) + 262.49,
      p.id, p.variantId, p.inventoryItemId,
      p.vin, `SEC-DEL0${i++}`, now, now
    );
  }

  // Give SKU 1 & SKU 2 existing item_review_audits rows to prove both tables get permanently cleared!
  for (const sku of ['ALD-10TOY-DEL-HARD-01', 'ALD-10TOY-DEL-FALLBACK-02']) {
    db.prepare(`
      INSERT INTO item_review_audits (sku, review_status, review_notes, reviewed_by, reviewed_at, updated_at)
      VALUES (?, 'needs_fix', 'Duplicate / junk listing to delete', 'Chris Aldridge', ?, ?)
    `).run(sku, now, now);
  }
}

async function run() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  console.log(`[Verify Permanent Delete SKU] Running isolated E2E on ${base}`);

  const realFetch = globalThis.fetch;

  try {
    // 1. Verify /review UI script exposes the Delete SKU button, confirmation prompt, and next-unreviewed auto-advance
    const uiJs = await (await realFetch(`${base}/review-workspace.js`)).text();
    assert.ok(uiJs.includes('id="btn-rw-delete-sku"'), 'UI renders permanent Delete SKU button in action bar');
    assert.ok(uiJs.includes('window.deleteRwCurrentItem'), 'UI exposes window.deleteRwCurrentItem');
    assert.ok(uiJs.includes('window.confirm('), 'UI prompts for explicit confirmation before deleting');
    assert.ok(uiJs.includes("method: 'DELETE'"), 'UI sends HTTP DELETE to /api/review-workspace/item/:sku');
    assert.ok(uiJs.includes('findNextUnreviewedSkuAfter'), 'UI automatically advances to the next unreviewed item');

    const mockStore = createMockShopifyStore();
    seedLocalSkus(mockStore);

    globalThis.fetch = async (url, opts) => {
      const u = String(url || '');
      if (u.includes('aldridgesales.myshopify.com')) {
        return mockStore.handleShopifyFetch(u, opts);
      }
      return realFetch(url, opts);
    };
    updateSettings({
      shopify_domain: 'aldridgesales.myshopify.com',
      shopify_admin_token: 'shpat_mock_delete_test_123'
    });

    const healthStart = await (await realFetch(`${base}/api/health`)).json();
    assert.strictEqual(healthStart.active_skus, 4, 'Starts with 4 active SKUs');

    // 2. Verify confirm: false is rejected with HTTP 400
    const denyRes = await realFetch(`${base}/api/review-workspace/item/ALD-10TOY-DEL-HARD-01`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: false })
    });
    assert.strictEqual(denyRes.status, 400, 'DELETE with confirm: false is rejected');

    // 3. Permanently delete SKU #1 (hard Shopify productDelete succeeds)
    const del1Res = await realFetch(`${base}/api/review-workspace/item/ALD-10TOY-DEL-HARD-01`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, deleted_by: 'Chris Aldridge', reason: 'Duplicate listing' })
    });
    assert.strictEqual(del1Res.status, 200);
    const del1 = await del1Res.json();
    assert.strictEqual(del1.ok, true);
    assert.strictEqual(del1.deleted, true);
    assert.strictEqual(del1.deleted_inventory_rows, 1);
    assert.strictEqual(del1.deleted_audit_rows, 1);
    assert.strictEqual(del1.shopify_delete.shopify_action, 'deleted', 'Shopify productDelete permanently removed SKU #1');
    assert.strictEqual(mockStore.productsById.has('950001'), false, 'SKU #1 gone from mock Shopify store');

    // 4. Permanently delete SKU #2 (Shopify refuses productDelete -> archives, zeroes qty, stamps ALDRIDGE_PERMANENTLY_DELETED!)
    const del2Res = await realFetch(`${base}/api/review-workspace/item/ALD-10TOY-DEL-FALLBACK-02`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, deleted_by: 'Chris Aldridge', reason: 'Scrapped part' })
    });
    assert.strictEqual(del2Res.status, 200);
    const del2 = await del2Res.json();
    assert.strictEqual(del2.ok, true);
    assert.strictEqual(del2.deleted, true);
    assert.strictEqual(del2.shopify_delete.shopify_action, 'archived_and_tagged_deleted', 'Fallback archived & stamped ALDRIDGE_PERMANENTLY_DELETED on Shopify');
    const sp2 = mockStore.productsById.get('950002');
    assert.strictEqual(sp2.status, 'ARCHIVED', 'SKU #2 ARCHIVED on Shopify');
    assert.strictEqual(sp2.available, 0, 'SKU #2 inventory zeroed to 0 on Shopify');
    assert.ok(sp2.tags.includes(SHOPIFY_PERMANENTLY_DELETED_TAG), 'SKU #2 stamped ALDRIDGE_PERMANENTLY_DELETED');
    assert.ok(!sp2.tags.includes(SHOPIFY_SAFETY_HOLD_TAG), 'SKU #2 cleared ALDRIDGE_SAFETY_HOLD');

    // 5. Verify BOTH deleted SKUs are 100% gone from SQLite tables, storefront, /parts/:sku (410), /api/orders (409), /review queue, AND ALL marketplace feeds!
    for (const delSku of ['ALD-10TOY-DEL-HARD-01', 'ALD-10TOY-DEL-FALLBACK-02']) {
      assert.strictEqual(db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(delSku), undefined, `${delSku} deleted from inventory_items`);
      assert.strictEqual(db.prepare('SELECT * FROM item_review_audits WHERE sku = ?').get(delSku), undefined, `${delSku} deleted from item_review_audits`);
      assert.ok(db.prepare('SELECT * FROM deleted_skus_tombstones WHERE sku = ?').get(delSku), `${delSku} recorded in deleted_skus_tombstones`);

      const partPage = await realFetch(`${base}/parts/${encodeURIComponent(delSku)}`);
      assert.strictEqual(partPage.status, 410, `${delSku} /parts/:sku returns HTTP 410 Gone`);

      const cartRes = await (await realFetch(`${base}/api/cart/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ sku: delSku, qty: 1 }] })
      })).json();
      assert.strictEqual(cartRes.ok, false, `${delSku} fails /api/cart/validate`);

      const orderRes = await realFetch(`${base}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customer_name: 'Buyer',
          customer_email: 'b@test.local',
          customer_phone: '(253) 555-0199',
          policy_accepted: true,
          fulfillment_mode: 'local_pickup_we_pull',
          items: [{ sku: delSku, qty: 1 }]
        })
      });
      assert.strictEqual(orderRes.status, 409, `${delSku} blocked on /api/orders (HTTP 409)`);
    }

    const healthAfter = await (await realFetch(`${base}/api/health`)).json();
    const bootAfter = await (await realFetch(`${base}/api/bootstrap`)).json();
    const queueAfter = await (await realFetch(`${base}/api/review-workspace/queue`)).json();
    assert.strictEqual(healthAfter.active_skus, 2, '/api/health active_skus dropped 4 -> 2');
    assert.strictEqual(bootAfter.inventory.length, 2, '/api/bootstrap dropped 4 -> 2');
    assert.strictEqual(queueAfter.items.length, 2, '/review queue dropped 4 -> 2');

    // Verify all major export feeds exclude both deleted SKUs
    for (const feedPath of [
      '/api/export/shopify.csv',
      '/api/export/ebay.csv',
      '/api/export/crosslist.csv',
      '/api/export/craigslist.csv',
      '/api/export/google-merchant.xml'
    ]) {
      const text = await (await realFetch(`${base}${feedPath}`)).text();
      assert.ok(!text.includes('ALD-10TOY-DEL-HARD-01'), `${feedPath} must NOT contain deleted SKU #1`);
      assert.ok(!text.includes('ALD-10TOY-DEL-FALLBACK-02'), `${feedPath} must NOT contain deleted SKU #2`);
    }

    // 6. SIMULATE FRESH EPHEMERAL RENDER DEPLOY (wipe ALL SQLite tables completely!)
    db.prepare('DELETE FROM inventory_items').run();
    db.prepare('DELETE FROM item_review_audits').run();
    db.prepare('DELETE FROM deleted_skus_tombstones').run();
    db.prepare('DELETE FROM vin_intake_sessions').run();
    db.prepare('DELETE FROM donor_vehicles').run();

    await autoSyncKeepItemsOnStartup();

    const healthPostDeploy = await (await realFetch(`${base}/api/health`)).json();
    const bootPostDeploy = await (await realFetch(`${base}/api/bootstrap`)).json();
    const queuePostDeploy = await (await realFetch(`${base}/api/review-workspace/queue`)).json();
    assert.strictEqual(healthPostDeploy.active_skus, 2, 'Post-deploy: ONLY 2 remaining active SKUs hydrated (both deleted SKUs stayed permanently gone!)');
    assert.strictEqual(bootPostDeploy.inventory.length, 2, 'Post-deploy: /api/bootstrap has 2 SKUs');
    assert.strictEqual(queuePostDeploy.items.length, 2, 'Post-deploy: /review queue has 2 SKUs');
    assert.strictEqual(db.prepare("SELECT * FROM inventory_items WHERE sku = 'ALD-10TOY-DEL-HARD-01'").get(), undefined, 'Post-deploy: SKU #1 NEVER re-hydrated');
    assert.strictEqual(db.prepare("SELECT * FROM inventory_items WHERE sku = 'ALD-10TOY-DEL-FALLBACK-02'").get(), undefined, 'Post-deploy: SKU #2 (archived + ALDRIDGE_PERMANENTLY_DELETED) NEVER re-hydrated');

    console.log('  ✓ UI action bar button, confirmation prompt, DELETE API call & next-unreviewed auto-advance verified');
    console.log('  ✓ Permanent SQLite deletion (inventory_items + item_review_audits) + tombstone + HTTP 410/409 + all 5 feeds clean');
    console.log('  ✓ Shopify productDelete AND archived+ALDRIDGE_PERMANENTLY_DELETED fallback both verified');
    console.log('  ✓ Deploy-proof persistence verified: wiped ephemeral Render DB stays at 2/4 SKUs after cold-start hydration');
    console.log('\n✅ ALL PERMANENT DELETE SKU CHECKS PASSED 100%!');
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
