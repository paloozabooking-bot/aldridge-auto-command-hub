'use strict';

/**
 * Local tests for the Shopify -> eBay sync + manual-lane queue.
 * Runs against a throwaway DATA_DIR with NO eBay credentials and NO network:
 *
 *   node scripts/test-ebay-sync.js
 *
 * Covers: unconfigured-client safety, mapping store CRUD, change detection
 * (price / title / description / archive), the dry-run pass (revise + end),
 * manual-lane enqueue/merge/supersede/apply, and a pass-level check that a
 * manual-only SKU (OfferUp listing, no eBay mapping) still gets its changes
 * queued.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ebay-sync-test-'));
process.env.DATA_DIR = tmp;
delete process.env.EBAY_CLIENT_ID;
delete process.env.EBAY_CLIENT_SECRET;
delete process.env.EBAY_REFRESH_TOKEN;
process.env.EBAY_SYNC_DRY_RUN = '1';

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
}

const { db } = require('../src/db');
const ebayClient = require('../src/ebay-client');
const ebaySync = require('../src/ebay-sync');
const manualLane = require('../src/manual-lane');

/* ------------------------------ client safety ------------------------------ */
check('client unconfigured without env credentials', ebayClient.isConfigured() === false);
check('sync defaults to dry-run when unconfigured', ebaySync.isDryRun() === true);
(async () => {
  let threwConfigured = false;
  try {
    await ebayClient.getAccessToken();
  } catch (err) {
    threwConfigured = err.code === 'EBAY_NOT_CONFIGURED';
  }
  check('getAccessToken throws EBAY_NOT_CONFIGURED (safe no-op upstream)', threwConfigured);

  /* --------------------------- XML build / parse ---------------------------- */
  const { xmlEscape, extractTag, buildTradingEnvelope } = ebayClient._internals;
  const env = buildTradingEnvelope('ReviseItem', '<Item><ItemID>123</ItemID></Item>');
  check('trading envelope builds', env.includes('<ReviseItemRequest') && env.includes('<ItemID>123</ItemID>'));
  check('xml escape/extract roundtrip', extractTag(`<Title>${xmlEscape('A & B <Test>')}</Title>`, 'Title') === 'A & B <Test>');

  /* ------------------------------ fake catalog ------------------------------ */
  const now = new Date().toISOString();
  function insertItem({ sku, productId, title, price, description, grade = 'used_tested_oem', oem = '', hollander = '' }) {
    db.prepare(`
      INSERT INTO inventory_items (sku, title, category, condition, brand, oem_part_number, hollander_number,
        description, security_mark_code, price_we_pull, price_self_pull, condition_grade,
        shopify_product_id, channels_json, status, created_at, updated_at)
      VALUES (?, ?, 'Auto Parts', 'Used', 'TOYOTA OEM', ?, ?, ?, ?, ?, ?, ?, ?, '{}', 'active', ?, ?)
    `).run(sku, title, oem, hollander, description, `SEC-${sku.slice(-4)}`, price, price, grade, productId, now, now);
    return db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(sku);
  }

  const SKU_A = 'ALD-TEST-ENGINE-AAAA';
  const SKU_B = 'ALD-TEST-DOOR-BBBB';
  const SKU_C = 'ALD-TEST-SEAT-CCCC';
  const rowA = insertItem({ sku: SKU_A, productId: '9001', title: '2010 Toyota Tundra Part Out — 5.7L Engine Assembly OEM', price: 500, description: '<p>core</p>', grade: 'core_rebuildable', oem: '19000-0S011', hollander: '300-65257' });
  const rowB = insertItem({ sku: SKU_B, productId: '9002', title: '2013 Toyota 4Runner Part Out — Front Right Door Shell OEM', price: 270, description: '<p>door</p>' });
  insertItem({ sku: SKU_C, productId: '9003', title: '2004 Toyota 4Runner Part Out — Rear Bench Seat OEM', price: 131.25, description: '<p>seat</p>' });

  /* ---------------------------- change detection ---------------------------- */
  const stateA = ebaySync.desiredState(rowA, 'ACTIVE');
  check('ebay title strips "Part Out — " and fits 80 chars', stateA.title === '2010 Toyota Tundra 5.7L Engine Assembly OEM', stateA.title);
  check('core wording present for core item', stateA.description.includes('rebuildable core'));
  check('template carries OEM + Hollander + SKU + closing statement',
    stateA.description.includes('OEM Part Number: 19000-0S011') &&
    stateA.description.includes('Hollander Interchange: 300-65257') &&
    stateA.description.includes(`SKU: ${SKU_A}`) &&
    stateA.description.includes('3% of every sale goes to the ASPCA'));
  const noDiff = ebaySync.diffStates(stateA, ebaySync.desiredState(rowA, 'ACTIVE'));
  check('identical state -> empty diff', Object.keys(noDiff).length === 0);
  const priceDiff = ebaySync.diffStates(stateA, ebaySync.desiredState({ ...rowA, price_we_pull: 450 }, 'ACTIVE'));
  check('price change -> diff.price only', priceDiff.price === 450 && !priceDiff.title && !priceDiff.description);
  const titleDiff = ebaySync.diffStates(stateA, ebaySync.desiredState({ ...rowA, title: '2010 Toyota Tundra Part Out — 5.7L Engine Assembly OEM (Tow Pkg)' }, 'ACTIVE'));
  check('title change -> diff.title + diff.description', Boolean(titleDiff.title) && Boolean(titleDiff.description));
  const archDiff = ebaySync.diffStates(stateA, ebaySync.desiredState(rowA, 'ARCHIVED'));
  check('archive -> statusChanged=archived', archDiff.statusChanged === 'archived');

  /* ------------------------------ mapping store ----------------------------- */
  ebaySync.upsertMapping({ sku: SKU_A, ebayItemId: '111111111111', shopifyProductId: '9001', state: stateA, status: 'active' });
  ebaySync.upsertMapping({ sku: SKU_B, ebayItemId: '222222222222', shopifyProductId: '9002', state: ebaySync.desiredState(rowB, 'ACTIVE'), status: 'active' });
  check('mapping store roundtrip', ebaySync.getMapping(SKU_A)?.ebay_item_id === '111111111111' && ebaySync.listMappings().length === 2);

  /* --------------------------- manual-lane queue ---------------------------- */
  manualLane.upsertManualListing({ platform: 'offerup', sku: SKU_A, url: 'https://offerup.com/item/detail/test-a', listingStatus: 'live', state: stateA, hash: ebaySync.hashState(stateA) });
  manualLane.upsertManualListing({ platform: 'craigslist', sku: SKU_A, url: '', listingStatus: 'live', state: stateA, hash: ebaySync.hashState(stateA) });
  manualLane.upsertManualListing({ platform: 'offerup', sku: SKU_C, url: '', listingStatus: 'live', state: null, hash: '' });

  const q1 = manualLane.enqueueForChange({ sku: SKU_A, kind: 'revise', diff: { price: 450 } });
  check('revise enqueues on both manual lanes', q1.filter((r) => r.created).length === 2);
  const q2 = manualLane.enqueueForChange({ sku: SKU_A, kind: 'revise', diff: { price: 425, title: 'New Title' } });
  check('second revise merges, no duplicate tasks', q2.every((r) => !r.created) && manualLane.listOpenManualTasks().filter((t) => t.sku === SKU_A).length === 2);
  const merged = manualLane.listOpenManualTasks().find((t) => t.sku === SKU_A && t.platform === 'offerup');
  const mergedDetails = JSON.parse(merged.details_json);
  check('merged task carries newest values', mergedDetails.changes.price === 425 && mergedDetails.changes.title === 'New Title');
  const q3 = manualLane.enqueueForChange({ sku: SKU_A, kind: 'end', shopifyStatus: 'ARCHIVED' });
  const openA = manualLane.listOpenManualTasks().filter((t) => t.sku === SKU_A);
  check('delete supersedes open revise on both lanes', q3.filter((r) => r.created).length === 2 && openA.length === 2 && openA.every((t) => t.action === 'delete'));
  const applied = manualLane.markManualTaskApplied(openA[0].id);
  check('mark applied works and keeps history', applied.status === 'applied' && manualLane.listOpenManualTasks().filter((t) => t.sku === SKU_A).length === 1);
  const report = manualLane.renderManualQueueReport();
  const md = fs.readFileSync(path.join(tmp, 'manual-lane-queue.md'), 'utf8');
  check('queue report renders open work', report.open_count === 1 && md.includes(SKU_A) && md.includes('DELETE'));

  /* ------------------------------ dry-run pass ------------------------------ */
  // Reset SKU_A manual tasks so the pass-level assertions start clean.
  db.prepare('DELETE FROM manual_lane_tasks WHERE sku = ?').run(SKU_A);
  manualLane.upsertManualListing({ platform: 'offerup', sku: SKU_A, url: 'https://offerup.com/item/detail/test-a', listingStatus: 'live', state: stateA, hash: ebaySync.hashState(stateA) });
  // SKU_B price drops in Shopify; SKU_A's product is archived; SKU_C is
  // manual-only (OfferUp, no eBay mapping) with a null baseline.
  db.prepare('UPDATE inventory_items SET price_we_pull = 240 WHERE sku = ?').run(SKU_B);
  const fixture = { '9001': 'ARCHIVED', '9002': 'ACTIVE', '9003': 'ACTIVE' };
  fs.writeFileSync(path.join(tmp, 'statuses.json'), JSON.stringify(fixture));
  process.env.EBAY_SYNC_SHOPIFY_STATUS_FIXTURE = path.join(tmp, 'statuses.json');

  const pass1 = await ebaySync.runEbaySyncPass({ actor: 'test' });
  check('dry-run pass: would_revise=1 (SKU_B price)', pass1.would_revise === 1, JSON.stringify({ r: pass1.revised, wr: pass1.would_revise, e: pass1.ended, we: pass1.would_end }));
  check('dry-run pass: would_end=1 (SKU_A archived)', pass1.would_end === 1);
  check('dry-run pass: nothing actually revised/ended', pass1.revised === 0 && pass1.ended === 0);
  check('dry-run pass: mapping hash untouched (work stays pending)', ebaySync.getMapping(SKU_B).last_hash === ebaySync.hashState(ebaySync.desiredState(rowB, 'ACTIVE')));
  const passTasks = manualLane.listOpenManualTasks();
  const delA = passTasks.find((t) => t.sku === SKU_A && t.action === 'delete');
  check('dry-run pass: manual delete task queued for archived SKU_A', Boolean(delA) && delA.platform === 'offerup');
  const revB = passTasks.find((t) => t.sku === SKU_B && t.action === 'revise');
  check('pass: manual revise NOT queued for SKU_B (no manual listing)', !revB);

  // SKU_C manual-only: null baseline adopts silently on pass 1; a later
  // price change must enqueue a revise even with no eBay mapping.
  db.prepare('UPDATE inventory_items SET price_we_pull = 99 WHERE sku = ?').run(SKU_C);
  const pass2 = await ebaySync.runEbaySyncPass({ actor: 'test2' });
  const revC = manualLane.listOpenManualTasks().find((t) => t.sku === SKU_C && t.action === 'revise');
  check('manual-only SKU price change enqueues revise', Boolean(revC), `pass2 manual_enqueued=${pass2.manual_enqueued}`);
  const revCDetails = revC ? JSON.parse(revC.details_json) : {};
  check('manual-only revise carries the new price', revCDetails.changes?.price === 99);

  console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL TESTS PASSED');
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error('TEST CRASH:', err);
  process.exit(1);
});
