'use strict';

/**
 * ONE-TIME IMPORT — seed the Shopify -> platform listing mappings.
 *
 * Run once (and re-run freely as STATUS.md grows — output is deterministic
 * and imports are insert-or-ignore by SKU). It reads the proliferation
 * records and writes two seed files the service imports on first run:
 *
 *   data/ebay-listing-map-seed.json  — SKU -> eBay ItemID (+ last-synced
 *                                      state computed from the local DB,
 *                                      so the first sync pass only fires
 *                                      on REAL changes made after seeding)
 *   data/manual-lane-seed.json       — SKU -> OfferUp listing URL (where
 *                                      recorded) and Craigslist posting
 *                                      state, for the manual-lane queue
 *                                      (src/manual-lane.js)
 *
 * Sources (defaults, override with flags):
 *   --status  ~/workspace/media/posts/proliferation/STATUS.md
 *   --queue   ~/workspace/media/posts/proliferation/queue.json
 *   --dir     ~/workspace/media/posts/proliferation   (offerup-batch*.json)
 *
 * Usage:
 *   node scripts/seed-ebay-mapping.js [--apply]
 * Without --apply it only writes the seed JSON files. With --apply it also
 * inserts the rows into the local database tables immediately.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
function argValue(flag, fallback) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const PRO_DIR = argValue('--dir', path.join(os.homedir(), 'workspace/media/posts/proliferation'));
const STATUS_PATH = argValue('--status', path.join(PRO_DIR, 'STATUS.md'));
const QUEUE_PATH = argValue('--queue', path.join(PRO_DIR, 'queue.json'));
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data');

const statusText = fs.readFileSync(STATUS_PATH, 'utf8');
const queueRaw = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8'));
const queueItems = Array.isArray(queueRaw) ? queueRaw : queueRaw.items || [];

const bySuffix = new Map();
for (const it of queueItems) {
  const suffix = String(it.sku).split('-').pop();
  if (!bySuffix.has(suffix)) bySuffix.set(suffix, []);
  bySuffix.get(suffix).push(it);
}

/**
 * Resolve a recorded suffix to a full SKU. `prefer` is a substring filter
 * used only where the source record itself disambiguates (documented at
 * each call site). Returns null when genuinely ambiguous — never guesses.
 */
function resolveSuffix(suffix, price, prefer) {
  const sfx = String(suffix).toUpperCase();
  // Hyphenated suffixes (FRAME-500, CABFRAME-500) match on the SKU tail,
  // since the last '-'-segment alone ('500') is shared by both frames.
  let cands = sfx.includes('-')
    ? queueItems.filter((it) => it.sku.toUpperCase().endsWith(`-${sfx}`))
    : bySuffix.get(sfx) || [];
  if (prefer) {
    const filtered = cands.filter((c) => c.sku.includes(prefer));
    if (filtered.length === 1) return filtered[0].sku;
  }
  if (price != null && cands.length > 1) {
    const byPrice = cands.filter((c) => Math.abs(Number(c.price) - price) < 0.01);
    if (byPrice.length === 1) return byPrice[0].sku;
  }
  if (cands.length === 1) return cands[0].sku;
  return null;
}

const report = { ebay: 0, offerup: 0, craigslist: 0, unresolved: [], notes: [] };

/* ---------------------------------- eBay ---------------------------------- */
// Format A: "EA9E $500 https://www.ebay.com/itm/377762712926"
const ebayPairs = new Map(); // itemId -> { suffix, price }
for (const m of statusText.matchAll(/([A-Z0-9]{4,5})\s+\$([\d,]+\.?\d*)\s+https:\/\/www\.ebay\.com\/itm\/(\d+)/g)) {
  ebayPairs.set(m[3], { suffix: m[1], price: Number(m[2].replace(/,/g, '')) });
}
// Format B (later batch sections): "D07A 377763049486 | 3726 377763053897"
let inEbaySection = false;
for (const line of statusText.split('\n')) {
  if (line.startsWith('## ')) inEbaySection = /eBay/i.test(line);
  if (!inEbaySection) continue;
  for (const m of line.matchAll(/\b([A-Z0-9]{4})\s+(\d{12})\b/g)) {
    if (!ebayPairs.has(m[2])) ebayPairs.set(m[2], { suffix: m[1], price: null });
  }
}

/* --------------------------------- OfferUp --------------------------------- */
const offerupListings = new Map(); // sku -> { url }
// Batch 2 (and the Item #1 test): suffix + URL lines in STATUS.md.
for (const m of statusText.matchAll(/([A-Z0-9]{4,5})\s+\$[\d,]+\.?\d*\s+(https:\/\/offerup\.com\/item\/detail\/[a-f0-9-]+)/g)) {
  const sku = resolveSuffix(m[1], null, null);
  if (sku) offerupListings.set(sku, { url: m[2] });
  else report.unresolved.push(`offerup url line suffix ${m[1]}`);
}
// Batches 3-13: full SKUs in offerup-batchN.json (all posted live).
// Batch 14: PARTIAL — only 73F6 and E8ED posted; the other 8 were blocked
// by the free-post limit and are NOT live (STATUS.md, Dec 24 22:12).
const BATCH14_POSTED_SUFFIXES = new Set(['73F6', 'E8ED']);
for (const file of fs.readdirSync(PRO_DIR).filter((f) => /^offerup-batch\d+\.json$/.test(f)).sort()) {
  const batchNo = Number(file.match(/(\d+)/)[1]);
  const items = JSON.parse(fs.readFileSync(path.join(PRO_DIR, file), 'utf8'));
  for (const it of items) {
    if (batchNo === 14 && !BATCH14_POSTED_SUFFIXES.has(String(it.sku).split('-').pop())) continue;
    if (!offerupListings.has(it.sku)) offerupListings.set(it.sku, { url: '' });
  }
}
// Batch 1 (Dec 24, ~14:36): STATUS.md does not itemize it; the posting
// record lists Item #1 plus the four 2004 4Runner transmissions below.
// (The 3 part-out ads from batch 1 are not catalog SKUs and are excluded.)
for (const sku of [
  'ALD-10TOY-5-7L-8-CYL-3UR-EA9E',
  'ALD-04TOY-AUTOMATIC-TRAN-855B',
  'ALD-04TOY-AUTOMATIC-TRAN-228D',
  'ALD-04TOY-AUTOMATIC-TRAN-6466',
  'ALD-04TOY-AUTOMATIC-TRAN-FDF0'
]) {
  if (!offerupListings.has(sku)) offerupListings.set(sku, { url: '' });
}

/* -------------------------------- Craigslist ------------------------------- */
// Guest-flow postings from STATUS.md sections. Statuses: only Item #1 is
// confirmed live; D6FE was tapped by Chris; the rest were created and
// their publish state was never confirmed (links lapse after 30 min).
const clListings = new Map(); // sku -> { listing_status, external_ref }
function clAdd(suffix, listingStatus, prefer) {
  const sku = resolveSuffix(suffix, null, prefer || null);
  if (!sku) {
    report.unresolved.push(`craigslist suffix ${suffix}`);
    return;
  }
  if (!clListings.has(sku)) clListings.set(sku, { listing_status: listingStatus, external_ref: '' });
}
function clTokensFromListText(text) {
  return text
    .split(',')
    .map((s) => s.trim().split('.')[0].trim())
    .filter((t) => /^[A-Z0-9][A-Z0-9-]{3,}$/.test(t) && /\d/.test(t));
}
let clSection = null;
for (const line of statusText.split('\n')) {
  if (line.startsWith('## ')) {
    clSection = /Craigslist batch 1 remainder/i.test(line)
      ? 'created_unconfirmed'
      : /Craigslist batch [23]/i.test(line)
        ? 'created_unconfirmed'
        : /Craigslist PAUSED/i.test(line)
          ? 'unknown_maybe_created'
          : null;
    continue;
  }
  if (!clSection) continue;
  let tokens = [];
  if (clSection === 'unknown_maybe_created') {
    // The batch-4 set sits in a parenthetical inside the PAUSED note:
    // "(65B2, 4064, AD33, D808, FCD8, 0605, 83A5, 34FE)".
    const paren = line.match(/\(([^)]*\d{4}[^)]*)\)/);
    if (paren) tokens = clTokensFromListText(paren[1]);
  } else {
    // Body lines lead with the suffix list, then " — <commentary>".
    // Parentheticals are stripped first (one contains its own em dash).
    const head = line.replace(/\([^)]*\)/g, '').split('—')[0];
    tokens = clTokensFromListText(head);
  }
  for (const suffix of tokens) {
    // CL batch 1's "6466" is the $900 4Runner transmission (the batch's
    // composition is recorded in STATUS.md / the Dec 24 batch report).
    clAdd(suffix, clSection, suffix === '6466' ? 'AUTOMATIC-TRAN' : null);
  }
}
clAdd('EA9E', 'live');
if (clListings.has('ALD-10TOY-5-7L-8-CYL-3UR-EA9E')) {
  clListings.get('ALD-10TOY-5-7L-8-CYL-3UR-EA9E').external_ref = '8021095170';
}
clAdd('D6FE', 'tapped_unconfirmed');

/* ------------------------- Baselines from the local DB ---------------------- */
// Compute each SKU's last-synced state from the mirrored inventory row, so
// the first sync pass is a no-op for everything that hasn't changed since
// the listings were created. SKUs with no local row get a null baseline
// (the pass adopts the then-current state silently on first sight).
let db = null;
let ebaySync = null;
try {
  ({ db } = require('../src/db'));
  ebaySync = require('../src/ebay-sync');
} catch (err) {
  report.notes.push(`local DB unavailable (${err.message}); baselines left null`);
}
function baselineFor(sku) {
  if (!db || !ebaySync) return { state: null, hash: '' };
  const row = db.prepare('SELECT * FROM inventory_items WHERE UPPER(sku) = ?').get(sku);
  if (!row) return { state: null, hash: '' };
  const state = ebaySync.desiredState(row, 'ACTIVE');
  return { state, hash: ebaySync.hashState(state), shopify_product_id: String(row.shopify_product_id || '') };
}

/* --------------------------------- Emit seeds ------------------------------- */
const ebayEntries = [];
for (const [itemId, { suffix, price }] of ebayPairs) {
  const sku = resolveSuffix(suffix, price, null);
  if (!sku) {
    report.unresolved.push(`ebay suffix ${suffix} (item ${itemId})`);
    continue;
  }
  const base = baselineFor(sku);
  ebayEntries.push({
    sku,
    ebay_item_id: itemId,
    shopify_product_id: base.shopify_product_id || '',
    last_state: base.state,
    last_hash: base.hash,
    last_status: 'active'
  });
}
report.ebay = ebayEntries.length;

const manualEntries = [];
for (const [sku, { url }] of offerupListings) {
  const base = baselineFor(sku);
  manualEntries.push({
    platform: 'offerup',
    sku,
    url: url || '',
    external_ref: '',
    listing_status: 'live',
    last_state: base.state,
    last_hash: base.hash
  });
}
for (const [sku, info] of clListings) {
  const base = baselineFor(sku);
  manualEntries.push({
    platform: 'craigslist',
    sku,
    url: '',
    external_ref: info.external_ref || '',
    listing_status: info.listing_status,
    last_state: base.state,
    last_hash: base.hash
  });
}
report.offerup = [...offerupListings.keys()].length;
report.craigslist = clListings.size;

const generatedAt = new Date().toISOString();
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.writeFileSync(
  path.join(DATA_DIR, 'ebay-listing-map-seed.json'),
  JSON.stringify({ generated_at: generatedAt, source: 'scripts/seed-ebay-mapping.js (one-time import from proliferation STATUS.md)', entries: ebayEntries }, null, 2) + '\n'
);
fs.writeFileSync(
  path.join(DATA_DIR, 'manual-lane-seed.json'),
  JSON.stringify({ generated_at: generatedAt, source: 'scripts/seed-ebay-mapping.js (one-time import from proliferation STATUS.md + offerup-batch*.json)', entries: manualEntries }, null, 2) + '\n'
);
console.log(`Wrote ${ebayEntries.length} eBay mappings -> data/ebay-listing-map-seed.json`);
console.log(`Wrote ${manualEntries.length} manual-lane listings (${report.offerup} OfferUp, ${report.craigslist} Craigslist) -> data/manual-lane-seed.json`);
if (report.unresolved.length) console.log(`UNRESOLVED (skipped, never guessed): ${report.unresolved.join('; ')}`);
for (const n of report.notes) console.log(`NOTE: ${n}`);

if (APPLY) {
  const manualLane = require('../src/manual-lane');
  for (const e of ebayEntries) {
    ebaySync.upsertMapping({ sku: e.sku, ebayItemId: e.ebay_item_id, shopifyProductId: e.shopify_product_id, state: e.last_state, status: e.last_status });
  }
  for (const e of manualEntries) {
    manualLane.upsertManualListing({ platform: e.platform, sku: e.sku, url: e.url, externalRef: e.external_ref, listingStatus: e.listing_status, state: e.last_state, hash: e.last_hash });
  }
  manualLane.renderManualQueueReport();
  console.log('--apply: rows inserted into the local database tables.');
}
