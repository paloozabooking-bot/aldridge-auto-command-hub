'use strict';

/**
 * Shopify -> eBay Change Propagation (Dec 24, 2026)
 *
 * Shopify is the single source of truth (see src/shopify-sync.js). This
 * module pushes Shopify-side changes out to the eBay listings that were
 * already created from this catalog, with NO browser tasks and NO agent
 * tokens per change:
 *
 *   - Shopify price changed        -> ReviseItem StartPrice
 *   - Shopify title changed        -> ReviseItem Title (+ description, which
 *                                     embeds the title)
 *   - Shopify description changed  -> ReviseItem Description (the eBay
 *                                     description is the standard template
 *                                     the listings were created with; any
 *                                     change to the template inputs — title,
 *                                     OEM number, Hollander, core status —
 *                                     or to the Shopify description itself
 *                                     re-sends it)
 *   - Shopify product ARCHIVED     -> EndItem (reason: NotAvailable)
 *   - ACTIVE product with NO mapping -> nothing. Creating a listing stays a
 *                                     deliberate step; this module NEVER
 *                                     auto-creates listings.
 *
 * Join key: the SKU. Every eBay listing carries its Shopify SKU in eBay's
 * "Custom label (SKU)" field; the mapping table below stores SKU -> eBay
 * ItemID plus the hash of the last state we pushed.
 *
 * The same change detection also feeds the MANUAL lanes (OfferUp and
 * Craigslist — no API exists for either on this account): every detected
 * change to a SKU with a manual-lane listing enqueues a persistent task
 * in src/manual-lane.js, rendered to data/manual-lane-queue.md, where it
 * stays open until a human marks it applied.
 *
 * Hooks: shopify-sync calls onMirrorSyncComplete() after every successful
 * full mirror sync, and onShopifyProductNotActive() from the products/update
 * webhook when a product leaves ACTIVE. A standalone scheduler (started from
 * server.js) also runs a pass every EBAY_SYNC_INTERVAL_MS as a backstop.
 *
 * Safety: credentials come from env only (see src/ebay-client.js). When they
 * are absent — or EBAY_SYNC_DRY_RUN=1 — the pass runs in dry-run mode: it
 * computes and logs every action it WOULD take and calls nothing on eBay.
 * EBAY_SYNC_DISABLED=1 turns the module fully off.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { db, logSync, getSettings } = require('./db');
const ebayClient = require('./ebay-client');
const manualLane = require('./manual-lane');

const CLOSING_STATEMENT =
  "Aldridge Auto Supply — All Your Automotive Needs. Every part is inspected and tested by our certified technicians before it lists. If we don't have it, we can get it — and we can install it too. 3% of every sale goes to the ASPCA.";

function isDisabled() {
  return String(process.env.EBAY_SYNC_DISABLED || '').trim() === '1';
}

function isDryRun() {
  if (String(process.env.EBAY_SYNC_DRY_RUN || '').trim() === '1') return true;
  // Default to dry-run ON whenever credentials are missing.
  if (!ebayClient.isConfigured()) return true;
  return String(process.env.EBAY_SYNC_DRY_RUN || '').trim() !== '0' && !ebayClient.isConfigured();
}

function dataDir() {
  return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data');
}

/* ------------------------- eBay-side representation ------------------------ */

/** The listing title the proliferation batches used: Shopify title with the " Part Out — " segment removed, capped at eBay's 80 chars. */
function toEbayTitle(shopifyTitle) {
  const clean = String(shopifyTitle || '')
    .replace(/\s+Part Out\s+—\s+/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.slice(0, 80);
}

function isCoreRow(row) {
  const grade = String(row?.condition_grade || '').toLowerCase();
  if (grade === 'core_rebuildable') return true;
  const desc = String(row?.description || '');
  return /CORE ONLY/i.test(desc) || /\bEngine Assembly Core\b/i.test(String(row?.title || ''));
}

/** The standard description template the live listings were created with. */
function buildEbayDescription(row) {
  const fullTitle = String(row?.title || '')
    .replace(/\s+Part Out\s+—\s+/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const parts = [`${fullTitle}.`, 'Used OEM part, inspected and graded honestly.'];
  if (isCoreRow(row)) parts.push('Sold strictly as a rebuildable core — for parts/rebuild, not a guaranteed running engine.');
  const oem = String(row?.oem_part_number || '').trim();
  if (oem) parts.push(`OEM Part Number: ${oem}.`);
  const hollander = String(row?.hollander_number || '').trim();
  if (hollander) parts.push(`Hollander Interchange: ${hollander}.`);
  parts.push(`SKU: ${String(row?.sku || '').trim().toUpperCase()}.`);
  parts.push(CLOSING_STATEMENT);
  return parts.join(' ');
}

function plainText(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The full desired eBay state for one mapped product. `shopifyStatus` is the
 * product's live Shopify status ('ACTIVE' | 'ARCHIVED' | 'DRAFT' | null when
 * the product no longer exists in Shopify).
 */
function desiredState(row, shopifyStatus) {
  const status = shopifyStatus === 'ACTIVE' ? 'active' : 'archived';
  return {
    title: toEbayTitle(row?.title),
    price: Number(row?.price_we_pull || 0),
    description: buildEbayDescription(row || {}),
    // Any edit to the Shopify description itself also triggers a description
    // revise, even when the template inputs did not change.
    descSource: crypto.createHash('sha256').update(plainText(row?.description)).digest('hex'),
    status
  };
}

function hashState(state) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ t: state.title, p: state.price, d: state.description, s: state.descSource, st: state.status }))
    .digest('hex');
}

/** Field-level diff between the last pushed state and the desired state. */
function diffStates(prev, next) {
  if (!prev) return { title: next.title, price: next.price, description: next.description, statusChanged: next.status };
  const diff = {};
  if (prev.title !== next.title) diff.title = next.title;
  if (Math.abs(Number(prev.price || 0) - Number(next.price || 0)) >= 0.005) diff.price = next.price;
  if (prev.description !== next.description || prev.descSource !== next.descSource) diff.description = next.description;
  if (prev.status !== next.status) diff.statusChanged = next.status;
  return diff;
}

/* ------------------------------ Mapping store ------------------------------ */

function ensureTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ebay_listing_map (
      sku TEXT PRIMARY KEY,
      ebay_item_id TEXT NOT NULL,
      shopify_product_id TEXT DEFAULT '',
      last_state_json TEXT DEFAULT '',
      last_hash TEXT DEFAULT '',
      last_status TEXT NOT NULL DEFAULT 'active',
      last_synced_at TEXT DEFAULT '',
      last_error TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

function getMapping(sku) {
  ensureTable();
  return db.prepare('SELECT * FROM ebay_listing_map WHERE sku = ?').get(String(sku || '').trim().toUpperCase()) || null;
}

function listMappings() {
  ensureTable();
  return db.prepare('SELECT * FROM ebay_listing_map ORDER BY sku').all();
}

function upsertMapping({ sku, ebayItemId, shopifyProductId = '', state = null, status = 'active' }) {
  ensureTable();
  const now = new Date().toISOString();
  const key = String(sku || '').trim().toUpperCase();
  const existing = getMapping(key);
  const stateJson = state ? JSON.stringify(state) : existing?.last_state_json || '';
  const hash = state ? hashState(state) : existing?.last_hash || '';
  db.prepare(`
    INSERT INTO ebay_listing_map (sku, ebay_item_id, shopify_product_id, last_state_json, last_hash, last_status, last_synced_at, last_error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)
    ON CONFLICT(sku) DO UPDATE SET
      ebay_item_id = excluded.ebay_item_id,
      shopify_product_id = excluded.shopify_product_id,
      last_state_json = excluded.last_state_json,
      last_hash = excluded.last_hash,
      last_status = excluded.last_status,
      last_synced_at = excluded.last_synced_at,
      last_error = '',
      updated_at = excluded.updated_at
  `).run(key, String(ebayItemId), String(shopifyProductId || ''), stateJson, hash, status, state ? now : existing?.last_synced_at || '', existing?.created_at || now, now);
  return getMapping(key);
}

function markSynced(sku, state) {
  return upsertMapping({ sku, ebayItemId: getMapping(sku)?.ebay_item_id, shopifyProductId: getMapping(sku)?.shopify_product_id || '', state, status: state.status });
}

function markEnded(sku, state) {
  const m = getMapping(sku);
  if (!m) return null;
  return upsertMapping({ sku, ebayItemId: m.ebay_item_id, shopifyProductId: m.shopify_product_id || '', state, status: 'ended' });
}

function recordError(sku, message) {
  ensureTable();
  db.prepare('UPDATE ebay_listing_map SET last_error = ?, updated_at = ? WHERE sku = ?').run(
    String(message || '').slice(0, 300),
    new Date().toISOString(),
    String(sku || '').trim().toUpperCase()
  );
}

/**
 * One-time import: if the mapping table is empty and the seed file written by
 * scripts/seed-ebay-mapping.js exists, load it. This is how the mapping
 * reaches a fresh database (e.g. Render) — commit the seed file, the service
 * imports it on its first pass.
 */
function importSeedIfEmpty() {
  ensureTable();
  const count = db.prepare('SELECT COUNT(*) AS n FROM ebay_listing_map').get().n;
  if (count > 0) return { imported: 0, reason: 'table_not_empty' };
  const seedPath = path.join(dataDir(), 'ebay-listing-map-seed.json');
  if (!fs.existsSync(seedPath)) return { imported: 0, reason: 'no_seed_file' };
  let seed;
  try {
    seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  } catch (err) {
    return { imported: 0, reason: `seed_parse_error: ${err.message}` };
  }
  let imported = 0;
  for (const e of seed.entries || []) {
    if (!e.sku || !e.ebay_item_id) continue;
    upsertMapping({
      sku: e.sku,
      ebayItemId: e.ebay_item_id,
      shopifyProductId: e.shopify_product_id || '',
      state: e.last_state || null,
      status: e.last_status || 'active'
    });
    imported++;
  }
  if (imported) {
    try { logSync('inbound', 'ebay', 'seed_import', '*', 'success', `Imported ${imported} SKU -> eBay item mappings from seed file.`); } catch (_) {}
    console.log(`[eBay Sync] imported ${imported} mappings from seed file`);
  }
  return { imported };
}

/* --------------------------- Shopify status lookup -------------------------- */

const STATUSES_QUERY = `
  query EbaySyncStatuses($ids: [ID!]!) {
    nodes(ids: $ids) { ... on Product { id status } }
  }
`;

/**
 * Live Shopify status for a set of product numeric IDs. Returns a Map of
 * numericId -> 'ACTIVE' | 'ARCHIVED' | 'DRAFT' (absent key = product gone).
 * Test/offline override: EBAY_SYNC_SHOPIFY_STATUS_FIXTURE=/path/statuses.json
 * holding { "<productNumericId>": "ACTIVE" | "ARCHIVED" | ... }.
 */
async function fetchShopifyStatuses(productNumericIds) {
  const fixturePath = String(process.env.EBAY_SYNC_SHOPIFY_STATUS_FIXTURE || '').trim();
  if (fixturePath) {
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    const out = new Map();
    for (const id of productNumericIds) {
      if (Object.prototype.hasOwnProperty.call(fixture, id)) out.set(id, String(fixture[id]).toUpperCase());
    }
    return { ok: true, mode: 'fixture', statuses: out };
  }
  const { resolveShopifyAccessToken, shopifyFetchWithRetry } = require('./exporters');
  const settings = getSettings();
  const auth = await resolveShopifyAccessToken(settings, {});
  if (!auth.shopDomain || !auth.token || auth.authMode === 'shpss_missing_client_id') {
    return { ok: false, mode: 'shopify_not_configured', statuses: new Map() };
  }
  const tokenRef = { token: auth.token };
  const statuses = new Map();
  const ids = [...new Set(productNumericIds.filter(Boolean))];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50).map((id) => `gid://shopify/Product/${id}`);
    const resp = await shopifyFetchWithRetry(
      `https://${auth.shopDomain}/admin/api/2025-01/graphql.json`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: STATUSES_QUERY, variables: { ids: chunk } })
      },
      { authMode: auth.authMode, settings, tokenRef }
    );
    if (!resp.ok) throw new Error(`Shopify status lookup failed (HTTP ${resp.status})`);
    const payload = await resp.json();
    for (const node of payload?.data?.nodes || []) {
      if (!node || !node.id) continue;
      const numeric = String(node.id).match(/(\d+)$/)?.[1];
      if (numeric) statuses.set(numeric, String(node.status || '').toUpperCase());
    }
  }
  return { ok: true, mode: 'live', statuses };
}

/* --------------------------------- Actions --------------------------------- */

async function endListingForSku(sku, { actor = 'ebay_sync', shopifyStatus = 'ARCHIVED' } = {}) {
  const mapping = getMapping(sku);
  if (!mapping || mapping.last_status === 'ended') return { action: 'noop' };
  const row = db.prepare('SELECT * FROM inventory_items WHERE UPPER(sku) = ?').get(mapping.sku) || { sku: mapping.sku, title: '', price_we_pull: 0, description: '' };
  const state = desiredState(row, shopifyStatus);
  if (isDryRun()) {
    console.log(`[eBay Sync][DRY-RUN] would END eBay item ${mapping.ebay_item_id} (${mapping.sku}) — Shopify product is ${shopifyStatus}`);
    try { logSync('outbound', 'ebay', 'end_listing', mapping.sku, 'dry_run', `DRY-RUN: would end eBay item ${mapping.ebay_item_id} (Shopify ${shopifyStatus}, actor ${actor}).`); } catch (_) {}
    return { action: 'would_end' };
  }
  await ebayClient.endItem(mapping.ebay_item_id, 'NotAvailable');
  markEnded(mapping.sku, state);
  try { logSync('outbound', 'ebay', 'end_listing', mapping.sku, 'success', `Ended eBay item ${mapping.ebay_item_id} (Shopify ${shopifyStatus}, actor ${actor}).`); } catch (_) {}
  console.log(`[eBay Sync] ended eBay item ${mapping.ebay_item_id} (${mapping.sku}) — Shopify ${shopifyStatus}`);
  return { action: 'ended' };
}

async function reviseListingForSku(sku, diff, state, { actor = 'ebay_sync' } = {}) {
  const mapping = getMapping(sku);
  if (!mapping) return { action: 'noop' };
  const fields = Object.keys(diff).filter((k) => k !== 'statusChanged');
  if (isDryRun()) {
    console.log(
      `[eBay Sync][DRY-RUN] would REVISE eBay item ${mapping.ebay_item_id} (${sku}): ${fields
        .map((f) => (f === 'price' ? `price -> $${Number(diff.price).toFixed(2)}` : f === 'title' ? `title -> "${diff.title}"` : 'description'))
        .join(', ')}`
    );
    try { logSync('outbound', 'ebay', 'revise_listing', sku, 'dry_run', `DRY-RUN: would revise ${fields.join(', ')} on eBay item ${mapping.ebay_item_id} (actor ${actor}).`); } catch (_) {}
    return { action: 'would_revise', fields };
  }
  await ebayClient.reviseItem({
    itemId: mapping.ebay_item_id,
    title: diff.title,
    price: diff.price,
    description: diff.description
  });
  markSynced(sku, state);
  try { logSync('outbound', 'ebay', 'revise_listing', sku, 'success', `Revised ${fields.join(', ')} on eBay item ${mapping.ebay_item_id} (actor ${actor}).`); } catch (_) {}
  console.log(`[eBay Sync] revised eBay item ${mapping.ebay_item_id} (${sku}): ${fields.join(', ')}`);
  return { action: 'revised', fields };
}

/* --------------------------------- Main pass -------------------------------- */

let passInFlight = null;

async function runEbaySyncPass({ actor = 'ebay_sync' } = {}) {
  if (isDisabled()) {
    console.log('[eBay Sync] disabled via EBAY_SYNC_DISABLED=1');
    return { ok: false, mode: 'disabled' };
  }
  if (passInFlight) return passInFlight;
  passInFlight = (async () => {
    const summary = {
      ok: true,
      actor,
      dry_run: isDryRun(),
      configured: ebayClient.isConfigured(),
      mapped: 0,
      unchanged: 0,
      would_revise: 0,
      revised: 0,
      would_end: 0,
      ended: 0,
      manual_enqueued: 0,
      skipped_no_row: 0,
      skipped_ended_reactivated: 0,
      errors: []
    };
    if (!summary.configured) {
      console.log('[eBay Sync] eBay credentials not configured — running in dry-run (inert). See SETUP.md.');
    }
    importSeedIfEmpty();
    manualLane.importManualSeedIfEmpty();
    const mappings = listMappings().filter((m) => m.last_status !== 'ended');
    const endedMappings = listMappings().filter((m) => m.last_status === 'ended');
    const ebayBySku = new Map(mappings.map((m) => [m.sku, m]));
    // Manual lanes (OfferUp / Craigslist) share the same change detection:
    // the work set is the union of eBay-mapped SKUs and SKUs with a live
    // manual-lane listing, so a SKU that only exists on OfferUp still gets
    // its changes queued (Chris: "I just can't forget to update").
    const manualBySku = new Map();
    for (const l of manualLane.listManualListings()) {
      if (l.listing_status === 'deleted') continue;
      if (!manualBySku.has(l.sku)) manualBySku.set(l.sku, []);
      manualBySku.get(l.sku).push(l);
    }
    const workSkus = [...new Set([...ebayBySku.keys(), ...manualBySku.keys()])];
    summary.mapped = mappings.length + endedMappings.length;
    if (!workSkus.length && !endedMappings.length) return summary;

    // Join to inventory rows (Shopify-owned state as mirrored by shopify-sync).
    const rowsBySku = new Map();
    const pidBySku = new Map();
    const productIds = [];
    for (const sku of [...workSkus, ...endedMappings.map((m) => m.sku)]) {
      const row = db.prepare('SELECT * FROM inventory_items WHERE UPPER(sku) = ?').get(sku) || null;
      rowsBySku.set(sku, row);
      const ebayMap = ebayBySku.get(sku) || endedMappings.find((m) => m.sku === sku);
      const pid = String(ebayMap?.shopify_product_id || row?.shopify_product_id || '');
      pidBySku.set(sku, pid);
      if (pid) productIds.push(pid);
    }

    let statusResult;
    try {
      statusResult = await fetchShopifyStatuses(productIds);
    } catch (err) {
      summary.ok = false;
      summary.errors.push({ error: String(err.message || err).slice(0, 240) });
      return summary;
    }
    if (!statusResult.ok) {
      console.log(`[eBay Sync] Shopify status lookup unavailable (${statusResult.mode}) — pass skipped, nothing changed.`);
      summary.ok = false;
      summary.mode = statusResult.mode;
      return summary;
    }

    for (const sku of workSkus) {
      const row = rowsBySku.get(sku);
      if (!row) {
        summary.skipped_no_row++;
        continue;
      }
      const m = ebayBySku.get(sku) || null;
      const manualListings = manualBySku.get(sku) || [];
      const pid = pidBySku.get(sku) || '';
      const shopifyStatus = pid ? statusResult.statuses.get(pid) || null : null;
      try {
        if (shopifyStatus !== 'ACTIVE') {
          // Shopify product archived / drafted / deleted.
          if (m) {
            const r = await endListingForSku(sku, { actor, shopifyStatus: shopifyStatus || 'MISSING' });
            if (r.action === 'would_end') summary.would_end++;
            else if (r.action === 'ended') summary.ended++;
          }
          if (manualListings.length) {
            const results = manualLane.enqueueForChange({ sku, kind: 'end', shopifyStatus: shopifyStatus || 'MISSING' });
            summary.manual_enqueued += results.filter((r) => r.created).length;
            manualLane.setManualBaseline(sku, desiredState(row, shopifyStatus || 'ARCHIVED'), '');
          }
          continue;
        }
        const state = desiredState(row, 'ACTIVE');
        const stateHash = hashState(state);
        let ebayDiff = null;
        if (m) {
          const prev = m.last_state_json ? JSON.parse(m.last_state_json) : null;
          const diff = diffStates(prev, state);
          const changedFields = Object.keys(diff).filter((k) => k !== 'statusChanged');
          if (!changedFields.length) {
            // Hash drift without a field diff (e.g. first pass after
            // seeding): adopt the current state silently rather than
            // revising blind.
            if (stateHash !== m.last_hash && !summary.dry_run) markSynced(sku, state);
            summary.unchanged++;
          } else {
            ebayDiff = diff;
            const r = await reviseListingForSku(sku, diff, state, { actor });
            if (r.action === 'would_revise') summary.would_revise++;
            else if (r.action === 'revised') summary.revised++;
          }
        }
        if (manualListings.length) {
          // Manual-lane baseline lives on the listings rows (shared per SKU).
          const baseJson = manualListings[0].last_state_json || '';
          if (!baseJson) {
            // First pass after seeding: adopt the current state as the
            // baseline — the listings were created from this data.
            manualLane.setManualBaseline(sku, state, stateHash);
          } else {
            const prevManual = JSON.parse(baseJson);
            const manualDiff = diffStates(prevManual, state);
            const manualChanged = Object.keys(manualDiff).filter((k) => k !== 'statusChanged');
            if (manualChanged.length) {
              const results = manualLane.enqueueForChange({ sku, kind: 'revise', diff: manualDiff });
              summary.manual_enqueued += results.filter((r) => r.created).length;
            }
            // The baseline advances once the change is QUEUED — the open
            // task itself is the persistent record of the work, so the
            // change can never be lost even though detection moves on.
            if (manualChanged.length || manualListings[0].last_hash !== stateHash) {
              manualLane.setManualBaseline(sku, state, stateHash);
            }
          }
        }
      } catch (err) {
        if (m) recordError(sku, err.message || String(err));
        summary.errors.push({ sku, error: String(err.message || err).slice(0, 200) });
      }
    }
    manualLane.renderManualQueueReport();

    // Shopify re-activated a product whose listing we already ended: never
    // auto-relist (creation is a deliberate step) — just report it.
    for (const m of endedMappings) {
      const row = rowsBySku.get(m.sku);
      if (!row) continue;
      const pid = String(m.shopify_product_id || row.shopify_product_id || '');
      if (pid && statusResult.statuses.get(pid) === 'ACTIVE') summary.skipped_ended_reactivated++;
    }

    try {
      logSync(
        'outbound', 'ebay', 'sync_pass', '*', summary.errors.length ? 'error' : 'success',
        `eBay sync pass (${actor}, dry_run=${summary.dry_run}): mapped=${summary.mapped} revised=${summary.revised} would_revise=${summary.would_revise} ended=${summary.ended} would_end=${summary.would_end} manual_enqueued=${summary.manual_enqueued} unchanged=${summary.unchanged} errors=${summary.errors.length}`
      );
    } catch (_) {}
    console.log(
      `[eBay Sync] pass (${actor}) dry_run=${summary.dry_run} mapped=${summary.mapped} revised=${summary.revised} would_revise=${summary.would_revise} ended=${summary.ended} would_end=${summary.would_end} manual_enqueued=${summary.manual_enqueued} unchanged=${summary.unchanged} errors=${summary.errors.length}`
    );
    return summary;
  })();
  try {
    return await passInFlight;
  } finally {
    passInFlight = null;
  }
}

/* ---------------------------------- Hooks ---------------------------------- */

/** Called by shopify-sync after every successful full mirror sync. */
function onMirrorSyncComplete(summary) {
  if (!summary || !summary.ok || isDisabled()) return;
  runEbaySyncPass({ actor: 'mirror_hook' }).catch((err) =>
    console.error('[eBay Sync] pass after mirror sync failed:', err.message || err)
  );
}

/** Called by shopify-sync's webhook resync when a product leaves ACTIVE. */
function onShopifyProductNotActive(productNumericId) {
  if (isDisabled()) return;
  const pid = String(productNumericId || '').match(/(\d+)$/)?.[1];
  if (!pid) return;
  const row = db.prepare('SELECT sku FROM inventory_items WHERE shopify_product_id = ?').get(pid);
  if (!row) return;
  // Manual lanes queue their delete task regardless of the eBay mapping.
  try {
    manualLane.enqueueForChange({ sku: row.sku, kind: 'end', shopifyStatus: 'ARCHIVED' });
  } catch (err) {
    console.error('[eBay Sync] webhook manual-lane enqueue failed:', err.message || err);
  }
  const mapping = getMapping(row.sku);
  if (!mapping || mapping.last_status === 'ended') return;
  endListingForSku(row.sku, { actor: 'webhook_hook', shopifyStatus: 'ARCHIVED' }).catch((err) =>
    console.error('[eBay Sync] webhook end-listing failed:', err.message || err)
  );
}

let schedulerStarted = false;
function startEbaySyncScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  if (isDisabled()) {
    console.log('[eBay Sync] disabled via EBAY_SYNC_DISABLED=1');
    return;
  }
  const initialDelayMs = Number(process.env.EBAY_SYNC_INITIAL_DELAY_MS || 90000);
  const intervalMs = Number(process.env.EBAY_SYNC_INTERVAL_MS || 15 * 60 * 1000);
  const run = (actor) => {
    runEbaySyncPass({ actor }).catch((err) => console.error('[eBay Sync] run failed:', err.message || err));
  };
  const initial = setTimeout(() => run('boot_sync'), initialDelayMs);
  if (typeof initial.unref === 'function') initial.unref();
  const interval = setInterval(() => run('interval_sync'), intervalMs);
  if (typeof interval.unref === 'function') interval.unref();
  console.log(
    `[eBay Sync] scheduler started (initial in ${Math.round(initialDelayMs / 1000)}s, then every ${Math.round(intervalMs / 60000)} min; dry_run=${isDryRun()}, configured=${ebayClient.isConfigured()})`
  );
}

module.exports = {
  CLOSING_STATEMENT,
  isDisabled,
  isDryRun,
  toEbayTitle,
  buildEbayDescription,
  desiredState,
  hashState,
  diffStates,
  ensureTable,
  getMapping,
  listMappings,
  upsertMapping,
  importSeedIfEmpty,
  fetchShopifyStatuses,
  endListingForSku,
  reviseListingForSku,
  runEbaySyncPass,
  onMirrorSyncComplete,
  onShopifyProductNotActive,
  startEbaySyncScheduler
};
