'use strict';

/**
 * Manual-Lane Change Queue — OfferUp + Craigslist (Dec 24, 2026)
 *
 * OfferUp and Craigslist have NO usable API for this account:
 *   - OfferUp publishes no public developer API, and its terms prohibit
 *     third-party posting tools outside its own channels. (The "sync"
 *     tools that exist for OfferUp are browser automation, and OfferUp's
 *     own Shopify sync is only inside the paid OfferUp for Business
 *     "Storefronts" program.) So OfferUp changes are worked by hand.
 *   - Craigslist guest postings are managed through the links in the
 *     sales-Gmail emails; there is no account API at all.
 *
 * Chris's requirement (Dec 24, 2026): "on Craigslist I just can't forget
 * to update." So every Shopify change that touches a SKU with a listing
 * on a manual lane ENQUEUES a persistent task here. A task stays OPEN
 * until a human explicitly marks it applied — it is never silently
 * dropped, auto-expired, or overwritten by a later sync pass. The queue
 * is rendered to data/manual-lane-queue.md (+ .json) after every change
 * so the open work is always visible in one readable file, and it is
 * worked off in batches (see scripts/manual-lane-queue.js).
 *
 * This module is local bookkeeping only: it makes NO external calls, so
 * tasks are enqueued for real even while the eBay lane is in dry-run.
 */

const fs = require('fs');
const path = require('path');
const { db, logSync } = require('./db');

const PLATFORMS = ['offerup', 'craigslist'];

function dataDir() {
  return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data');
}

function ensureTables() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS manual_lane_listings (
      platform TEXT NOT NULL,
      sku TEXT NOT NULL,
      url TEXT DEFAULT '',
      external_ref TEXT DEFAULT '',
      listing_status TEXT NOT NULL DEFAULT 'live',
      last_state_json TEXT DEFAULT '',
      last_hash TEXT DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (platform, sku)
    );
    CREATE TABLE IF NOT EXISTS manual_lane_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      sku TEXT NOT NULL,
      action TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      applied_at TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_manual_tasks_open ON manual_lane_tasks (status, platform, sku);
  `);
}

/* ------------------------------ Listings map ------------------------------- */

function upsertManualListing({ platform, sku, url = '', externalRef = '', listingStatus = 'live', state = null, hash = '' }) {
  ensureTables();
  const now = new Date().toISOString();
  const key = String(sku || '').trim().toUpperCase();
  db.prepare(`
    INSERT INTO manual_lane_listings (platform, sku, url, external_ref, listing_status, last_state_json, last_hash, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform, sku) DO UPDATE SET
      url = CASE WHEN excluded.url != '' THEN excluded.url ELSE manual_lane_listings.url END,
      external_ref = CASE WHEN excluded.external_ref != '' THEN excluded.external_ref ELSE manual_lane_listings.external_ref END,
      listing_status = excluded.listing_status,
      last_state_json = CASE WHEN excluded.last_state_json != '' THEN excluded.last_state_json ELSE manual_lane_listings.last_state_json END,
      last_hash = CASE WHEN excluded.last_hash != '' THEN excluded.last_hash ELSE manual_lane_listings.last_hash END,
      updated_at = excluded.updated_at
  `).run(platform, key, url || '', externalRef || '', listingStatus, state ? JSON.stringify(state) : '', hash || '', now);
  return getManualListing(platform, key);
}

function getManualListing(platform, sku) {
  ensureTables();
  return db.prepare('SELECT * FROM manual_lane_listings WHERE platform = ? AND sku = ?').get(platform, String(sku || '').trim().toUpperCase()) || null;
}

function getManualListingsForSku(sku) {
  ensureTables();
  return db.prepare('SELECT * FROM manual_lane_listings WHERE sku = ? ORDER BY platform').all(String(sku || '').trim().toUpperCase());
}

function listManualListings() {
  ensureTables();
  return db.prepare('SELECT * FROM manual_lane_listings ORDER BY platform, sku').all();
}

function setManualBaseline(sku, state, hash) {
  ensureTables();
  db.prepare('UPDATE manual_lane_listings SET last_state_json = ?, last_hash = ?, updated_at = ? WHERE sku = ?').run(
    state ? JSON.stringify(state) : '',
    hash || '',
    new Date().toISOString(),
    String(sku || '').trim().toUpperCase()
  );
}

/**
 * One-time import of data/manual-lane-seed.json (written by
 * scripts/seed-ebay-mapping.js from the proliferation records) when the
 * listings table is empty — same pattern as the eBay mapping seed.
 */
function importManualSeedIfEmpty() {
  ensureTables();
  const count = db.prepare('SELECT COUNT(*) AS n FROM manual_lane_listings').get().n;
  if (count > 0) return { imported: 0, reason: 'table_not_empty' };
  const seedPath = path.join(dataDir(), 'manual-lane-seed.json');
  if (!fs.existsSync(seedPath)) return { imported: 0, reason: 'no_seed_file' };
  let seed;
  try {
    seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  } catch (err) {
    return { imported: 0, reason: `seed_parse_error: ${err.message}` };
  }
  let imported = 0;
  for (const e of seed.entries || []) {
    if (!e.sku || !PLATFORMS.includes(e.platform)) continue;
    upsertManualListing({
      platform: e.platform,
      sku: e.sku,
      url: e.url || '',
      externalRef: e.external_ref || '',
      listingStatus: e.listing_status || 'live',
      state: e.last_state || null,
      hash: e.last_hash || ''
    });
    imported++;
  }
  if (imported) console.log(`[Manual Lane] imported ${imported} manual-lane listings from seed file`);
  return { imported };
}

/* --------------------------------- Tasks ----------------------------------- */

function parseDetails(task) {
  try {
    return JSON.parse(task.details_json || '{}');
  } catch (_) {
    return {};
  }
}

/**
 * Enqueue (or merge into) an open task for one platform + SKU.
 * Merge rules, so the queue never stacks duplicates and never loses work:
 *   - A 'delete' task supersedes any open 'revise' task for the same
 *     platform + SKU (the revise is dismissed, noted as superseded).
 *   - A 'revise' arriving while a 'delete' is open is dropped (the
 *     listing is going away; the delete already covers it).
 *   - A second 'revise' merges its changed fields into the open task
 *     (newest values win; the original "from" values are kept so the
 *     human sees the full span of the change).
 */
function enqueueManualTask({ platform, sku, action, details = {} }) {
  ensureTables();
  const key = String(sku || '').trim().toUpperCase();
  const now = new Date().toISOString();
  const open = db
    .prepare("SELECT * FROM manual_lane_tasks WHERE platform = ? AND sku = ? AND status = 'open' ORDER BY id")
    .all(platform, key);

  if (action === 'delete') {
    const existingDelete = open.find((t) => t.action === 'delete');
    for (const t of open) {
      if (t.action === 'revise') {
        db.prepare("UPDATE manual_lane_tasks SET status = 'dismissed', updated_at = ? WHERE id = ?").run(now, t.id);
        const d = parseDetails(t);
        d.dismissed_reason = 'superseded_by_delete';
        db.prepare('UPDATE manual_lane_tasks SET details_json = ? WHERE id = ?').run(JSON.stringify(d), t.id);
      }
    }
    if (existingDelete) return { task: existingDelete, created: false };
    const info = db.prepare('INSERT INTO manual_lane_tasks (platform, sku, action, details_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, \'open\', ?, ?)').run(
      platform, key, 'delete', JSON.stringify(details), now, now
    );
    return { task: db.prepare('SELECT * FROM manual_lane_tasks WHERE id = ?').get(Number(info.lastInsertRowid)), created: true };
  }

  // action === 'revise'
  if (open.some((t) => t.action === 'delete')) return { task: null, created: false, dropped: 'delete_already_open' };
  const existingRevise = open.find((t) => t.action === 'revise');
  if (existingRevise) {
    const merged = parseDetails(existingRevise);
    merged.changes = { ...(merged.changes || {}), ...(details.changes || {}) };
    if (details.listing_url) merged.listing_url = details.listing_url;
    if (details.note) merged.note = details.note;
    db.prepare('UPDATE manual_lane_tasks SET details_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(merged), now, existingRevise.id);
    return { task: db.prepare('SELECT * FROM manual_lane_tasks WHERE id = ?').get(existingRevise.id), created: false, merged: true };
  }
  const info = db.prepare('INSERT INTO manual_lane_tasks (platform, sku, action, details_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, \'open\', ?, ?)').run(
    platform, key, 'revise', JSON.stringify(details), now, now
  );
  return { task: db.prepare('SELECT * FROM manual_lane_tasks WHERE id = ?').get(Number(info.lastInsertRowid)), created: true };
}

/**
 * Enqueue the manual-lane consequences of one detected Shopify change.
 * `kind` is 'revise' (with `diff` + `state`) or 'end' (Shopify archived).
 * Returns the per-platform results. Listings whose status already reads
 * 'deleted' are skipped.
 */
function enqueueForChange({ sku, kind, diff = null, shopifyStatus = '' }) {
  const listings = getManualListingsForSku(sku).filter((l) => l.listing_status !== 'deleted');
  const results = [];
  for (const listing of listings) {
    if (kind === 'end') {
      const r = enqueueManualTask({
        platform: listing.platform,
        sku,
        action: 'delete',
        details: {
          reason: `Shopify product ${shopifyStatus || 'ARCHIVED'}`,
          listing_url: listing.url || '',
          listing_status: listing.listing_status,
          external_ref: listing.external_ref || '',
          note:
            listing.platform === 'craigslist'
              ? 'Delete via the manage link in the sales-Gmail email for this posting (verify the posting is actually live first if its status is unconfirmed).'
              : 'Delete the post in the OfferUp app/site (Seller Hub > Selling). Deleting does NOT consume a post slot.'
        }
      });
      results.push({ platform: listing.platform, ...r });
    } else {
      const changes = {};
      if (diff && diff.price !== undefined) changes.price = diff.price;
      if (diff && diff.title !== undefined) changes.title = diff.title;
      if (diff && diff.description !== undefined) changes.description = 'Re-send the standard description (title/OEM/Hollander/core wording changed).';
      if (!Object.keys(changes).length) continue;
      const r = enqueueManualTask({
        platform: listing.platform,
        sku,
        action: 'revise',
        details: {
          changes,
          listing_url: listing.url || '',
          listing_status: listing.listing_status,
          external_ref: listing.external_ref || '',
          note:
            listing.platform === 'craigslist'
              ? 'Edit via the manage link in the sales-Gmail email for this posting, or delete + repost if the link expired.'
              : 'Edit the existing post in place — edits do NOT consume a free post slot.'
        }
      });
      results.push({ platform: listing.platform, ...r });
    }
  }
  if (results.some((r) => r.created)) {
    try {
      logSync('outbound', 'manual_lane', 'enqueue', String(sku).toUpperCase(), 'success',
        `Queued ${kind} task(s) for ${String(sku).toUpperCase()} on: ${results.filter((r) => r.created).map((r) => r.platform).join(', ')}`);
    } catch (_) {}
  }
  renderManualQueueReport();
  return results;
}

function listOpenManualTasks() {
  ensureTables();
  return db.prepare("SELECT * FROM manual_lane_tasks WHERE status = 'open' ORDER BY platform, created_at, id").all();
}

function listAllManualTasks(limit = 200) {
  ensureTables();
  return db.prepare('SELECT * FROM manual_lane_tasks ORDER BY id DESC LIMIT ?').all(limit);
}

/** Mark a task applied (the human did the work on the platform). Never deletes the row — history stays. */
function markManualTaskApplied(id) {
  ensureTables();
  const now = new Date().toISOString();
  const task = db.prepare('SELECT * FROM manual_lane_tasks WHERE id = ?').get(Number(id));
  if (!task) return null;
  db.prepare("UPDATE manual_lane_tasks SET status = 'applied', applied_at = ?, updated_at = ? WHERE id = ?").run(now, now, task.id);
  // A completed delete means the listing is gone — reflect that on the map.
  if (task.action === 'delete') {
    db.prepare("UPDATE manual_lane_listings SET listing_status = 'deleted', updated_at = ? WHERE platform = ? AND sku = ?").run(now, task.platform, task.sku);
  }
  renderManualQueueReport();
  return db.prepare('SELECT * FROM manual_lane_tasks WHERE id = ?').get(task.id);
}

function dismissManualTask(id, reason = '') {
  ensureTables();
  const now = new Date().toISOString();
  const task = db.prepare('SELECT * FROM manual_lane_tasks WHERE id = ?').get(Number(id));
  if (!task) return null;
  const d = parseDetails(task);
  if (reason) d.dismissed_reason = reason;
  db.prepare("UPDATE manual_lane_tasks SET status = 'dismissed', details_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(d), now, task.id);
  renderManualQueueReport();
  return db.prepare('SELECT * FROM manual_lane_tasks WHERE id = ?').get(task.id);
}

/* ------------------------------ Visible report ------------------------------ */

function describeChanges(details) {
  const c = details.changes || {};
  const bits = [];
  if (c.price !== undefined) bits.push(`price -> $${Number(c.price).toFixed(2)}`);
  if (c.title !== undefined) bits.push(`title -> "${c.title}"`);
  if (c.description !== undefined) bits.push('description updated');
  if (details.reason) bits.push(details.reason);
  return bits.join('; ') || 'see details';
}

/**
 * Regenerate data/manual-lane-queue.md + data/manual-lane-queue.json.
 * This file is the visible, never-silently-dropped queue Chris asked for:
 * if it's non-empty, there is manual-lane work waiting.
 */
function renderManualQueueReport() {
  ensureTables();
  const open = listOpenManualTasks();
  const dir = dataDir();
  const generatedAt = new Date().toISOString();
  const byPlatform = { offerup: [], craigslist: [] };
  for (const t of open) {
    if (byPlatform[t.platform]) byPlatform[t.platform].push(t);
  }
  const json = {
    generated_at: generatedAt,
    open_count: open.length,
    tasks: open.map((t) => ({ id: t.id, platform: t.platform, sku: t.sku, action: t.action, details: parseDetails(t), created_at: t.created_at }))
  };
  try {
    fs.writeFileSync(path.join(dir, 'manual-lane-queue.json'), JSON.stringify(json, null, 2) + '\n');
  } catch (_) {}
  const lines = [
    '# Manual-Lane Change Queue — OfferUp + Craigslist',
    '',
    `Generated: ${generatedAt}`,
    `Open tasks: ${open.length}`,
    '',
    'These platforms have no API for this account, so Shopify changes queue up here',
    'and are worked off BY HAND in batches. A task stays open until it is marked',
    'applied (scripts/manual-lane-queue.js done <id>). Nothing here expires or',
    'disappears on its own.',
    ''
  ];
  for (const platform of PLATFORMS) {
    const tasks = byPlatform[platform];
    lines.push(`## ${platform === 'offerup' ? 'OfferUp' : 'Craigslist'} — ${tasks.length} open`);
    lines.push('');
    if (!tasks.length) lines.push('(none)', '');
    for (const t of tasks) {
      const d = parseDetails(t);
      lines.push(`- [#${t.id}] ${t.action.toUpperCase()} — ${t.sku} — ${describeChanges(d)}`);
      if (d.listing_url) lines.push(`  Listing: ${d.listing_url}`);
      else lines.push('  Listing: (URL not recorded — find it by the SKU in the listing description)');
      if (d.listing_status && d.listing_status !== 'live') lines.push(`  Listing status note: ${d.listing_status}`);
      if (d.note) lines.push(`  Note: ${d.note}`);
      lines.push(`  Queued: ${t.created_at}`);
    }
    lines.push('');
  }
  try {
    fs.writeFileSync(path.join(dir, 'manual-lane-queue.md'), lines.join('\n'));
  } catch (_) {}
  return { open_count: open.length, path: path.join(dir, 'manual-lane-queue.md') };
}

module.exports = {
  PLATFORMS,
  ensureTables,
  upsertManualListing,
  getManualListing,
  getManualListingsForSku,
  listManualListings,
  setManualBaseline,
  importManualSeedIfEmpty,
  enqueueManualTask,
  enqueueForChange,
  listOpenManualTasks,
  listAllManualTasks,
  markManualTaskApplied,
  dismissManualTask,
  renderManualQueueReport
};
