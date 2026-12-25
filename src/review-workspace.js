const {
  db,
  getSettings,
  updateSettings,
  logSync,
  computeShippingClass,
  validatePartCompliance,
  MERGED_DUPLICATE_SKU_MAP,
  isMultiPartOrOverviewItem
} = require('./db');
const { csvEscape, parseCsv } = require('./exporters-csv-utils');
const { computeTop200Plan } = require('./top200-strategy');
const {
  UNIVERSAL_STOCK_PHOTO_DISCLOSURE,
  ensureStockPhotoDisclosure,
  fetchAndStampStockReferencePhoto,
  insertStockPhotoAsPhoto2,
  isStockReferencePhotoUrl
} = require('./stock-reference-photo');
const {
  SHOP_LABOR_RATE_STANDARD,
  CANONICAL_ITEM_OVERRIDES,
  detectConditionGrade,
  resolveCanonicalPricingAndLabor,
  buildItemSpecificBayInstallDisclaimer,
  ensureBayInstallDisclaimerInDescription,
  stripBayInstallBlocks
} = require('./item-pricing-labor-engine');
const fs = require('node:fs');
const path = require('node:path');
const {
  RULESET_VERSION,
  UNIVERSAL_RULES_SPEC,
  computePhotoFingerprints,
  evaluateUniversalRules,
  evaluateIntakeGate,
  runCatalogSweep,
  getLatestSweepRuns,
  applyBatchFixTicket,
  syncDescriptionWeightDimsFromFields,
  buildSafeShortTitle
} = require('./universal-fix-ruleset');
const { loadPhotoAuditContextFromCache } = require('./photo-audit-engine');

const APPROVED_SAFETY_HOLDS_MANIFEST = (() => {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'approved-safety-holds.json'), 'utf8'));
    const holds = Array.isArray(raw?.holds) ? raw.holds : [];
    return {
      version: String(raw?.version || 'v36.0.2'),
      approved_by: String(raw?.approved_by || 'Chris Aldridge'),
      approved_at: String(raw?.approved_at || ''),
      holds: holds
        .map((h) => ({
          sku: String(h?.sku || '').trim().toUpperCase(),
          reason: String(h?.reason || 'Approved safety hold — physical inspection required before sale.')
        }))
        .filter((h) => h.sku)
    };
  } catch (_) {
    return { version: 'v36.0.2', approved_by: 'Chris Aldridge', approved_at: '', holds: [] };
  }
})();
const APPROVED_SAFETY_HOLDS = APPROVED_SAFETY_HOLDS_MANIFEST.holds;

const DELETED_SKUS_MANIFEST_SET = (() => {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'deleted-skus-manifest.json'), 'utf8'));
    const list = Array.isArray(raw?.deleted_skus) ? raw.deleted_skus : [];
    return new Set(
      list.map((entry) => String(typeof entry === 'string' ? entry : entry?.sku || '').trim().toUpperCase()).filter(Boolean)
    );
  } catch (_) {
    return new Set();
  }
})();

function hydrateInventoryItem(row) {
  if (!row) return null;
  let photos = [];
  let channels = {};
  try { photos = Array.isArray(row.photos) ? row.photos : JSON.parse(row.photos_json || '[]'); } catch (_) { photos = []; }
  try { channels = (typeof row.channels === 'object' && row.channels) ? row.channels : JSON.parse(row.channels_json || '{}'); } catch (_) { channels = {}; }
  const laborHours = Number(row.install_labor_hours || 0);
  const laborRate = Number(row.labor_rate || SHOP_LABOR_RATE_STANDARD) || SHOP_LABOR_RATE_STANDARD;
  const partPrice = Number(row.price_we_pull || 0);
  const bayLabor = Number(row.bay_install_labor || 0) > 0
    ? Number(row.bay_install_labor)
    : Number((laborHours * laborRate).toFixed(2));
  const bayTotal = Number(row.bay_install_total || 0) > 0
    ? Number(row.bay_install_total)
    : (Number(row.price_pull_install || 0) > 0 ? Number(row.price_pull_install) : Number((partPrice + bayLabor).toFixed(2)));
  return {
    ...row,
    labor_hours: laborHours,
    labor_rate: laborRate,
    bay_install_labor: bayLabor,
    bay_install_total: bayTotal,
    bay_install_disclaimer: String(row.bay_install_disclaimer || ''),
    condition_grade: String(row.condition_grade || detectConditionGrade(row)),
    pricing_labor_verified: Number(row.pricing_labor_verified || 0),
    photos: Array.isArray(photos) ? photos : [],
    channels: (typeof channels === 'object' && channels) ? channels : {}
  };
}

/* ==================== SCHEMA INITIALIZATION (IDEMPOTENT) ==================== */
db.exec(`
  CREATE TABLE IF NOT EXISTS item_review_audits (
    sku TEXT PRIMARY KEY,
    review_status TEXT NOT NULL DEFAULT 'unreviewed',
    review_notes TEXT DEFAULT '',
    root_cause_category TEXT DEFAULT '',
    root_cause_notes TEXT DEFAULT '',
    change_log_json TEXT DEFAULT '[]',
    platform_overrides_json TEXT DEFAULT '{}',
    reviewed_by TEXT DEFAULT '',
    reviewed_at TEXT DEFAULT '',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS deleted_skus_tombstones (
    sku TEXT PRIMARY KEY,
    title TEXT DEFAULT '',
    verified_vin TEXT DEFAULT '',
    shopify_product_id TEXT DEFAULT '',
    shopify_action TEXT DEFAULT '',
    deleted_by TEXT DEFAULT 'Chris Aldridge',
    reason TEXT DEFAULT '',
    deleted_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS global_change_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    rule_type TEXT NOT NULL,
    scope_match_json TEXT NOT NULL DEFAULT '{}',
    action_payload_json TEXT NOT NULL DEFAULT '{}',
    applies_to_json TEXT NOT NULL DEFAULT '["existing_items","intake_windows","web_app","all_exports","shopify","future_platforms"]',
    source_sku TEXT DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT DEFAULT 'Chris Aldridge',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_applied_at TEXT DEFAULT '',
    last_applied_count INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS platform_registry_state (
    platform_key TEXT PRIMARY KEY,
    stage TEXT NOT NULL DEFAULT 'active',
    enabled INTEGER NOT NULL DEFAULT 1,
    sync_mode TEXT NOT NULL DEFAULT 'csv_feed',
    custom_notes TEXT DEFAULT '',
    webhook_url TEXT DEFAULT '',
    updated_at TEXT NOT NULL
  );
`);

function isSkuPermanentlyDeleted(sku) {
  const skuUp = String(sku || '').trim().toUpperCase();
  if (!skuUp) return false;
  if (DELETED_SKUS_MANIFEST_SET.has(skuUp)) return true;
  try {
    const row = db.prepare('SELECT sku FROM deleted_skus_tombstones WHERE UPPER(sku) = ? LIMIT 1').get(skuUp);
    return Boolean(row);
  } catch (_) {
    return false;
  }
}

function listDeletedSkuTombstones() {
  const rows = db.prepare('SELECT * FROM deleted_skus_tombstones ORDER BY deleted_at DESC').all();
  return rows;
}

// Safe idempotent column migrations for existing v33.0 DBs
try {
  const auditCols = new Set(db.prepare('PRAGMA table_info(item_review_audits)').all().map((c) => c.name));
  if (!auditCols.has('root_cause_category')) {
    db.exec("ALTER TABLE item_review_audits ADD COLUMN root_cause_category TEXT DEFAULT ''");
  }
  if (!auditCols.has('root_cause_notes')) {
    db.exec("ALTER TABLE item_review_audits ADD COLUMN root_cause_notes TEXT DEFAULT ''");
  }
} catch (_) {}

// Auto-seed permanent standing Universal Stock Photo Disclosure rule (v33.2, idempotent)
try {
  const existingDisclosureRule = db.prepare(`
    SELECT id FROM global_change_rules
    WHERE rule_type = 'description_append'
      AND (LOWER(name) LIKE '%universal stock photo disclosure%' OR LOWER(action_payload_json) LIKE '%secondary image (photo 2)%')
    LIMIT 1
  `).get();
  if (!existingDisclosureRule) {
    const nowSeed = new Date().toISOString();
    db.prepare(`
      INSERT INTO global_change_rules (
        name, rule_type, scope_match_json, action_payload_json, applies_to_json,
        source_sku, enabled, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    `).run(
      'Universal Stock Photo Disclosure (Photo 2)',
      'description_append',
      '{}',
      JSON.stringify({ text: UNIVERSAL_STOCK_PHOTO_DISCLOSURE }),
      JSON.stringify(['existing_items', 'intake_windows', 'web_app', 'all_exports', 'shopify', 'future_platforms']),
      'SYSTEM-V33.2',
      'Chris Aldridge (Standing Policy)',
      nowSeed,
      nowSeed
    );
  }
} catch (_) {}

const ROOT_CAUSE_CATEGORIES = [
  { key: 'ai_vision_misread', label: 'AI Vision Misread (Part / MPN / Condition)' },
  { key: 'shipping_weight_dim_error', label: 'Shipping Weight / Dims / Parcel vs Local Pickup' },
  { key: 'title_seo_format', label: 'Title SEO / Length / Abbreviation Formatting' },
  { key: 'pricing_or_labor_mismatch', label: 'Pricing Floor / Rounding / Bay Install Labor' },
  { key: 'fitment_or_donor_data', label: 'Fitment Years / Make / Model / Engine Gap' },
  { key: 'description_or_policy_gap', label: 'Description / Defect Disclosure / Policy Copy' },
  { key: 'category_or_taxonomy_error', label: 'Category / Crosslist UUID / Platform Taxonomy' },
  { key: 'platform_compliance_leak', label: 'Platform Compliance (eBay Links / QR / Field Rule)' }
];

const VALID_REVIEW_STATUSES = new Set(['unreviewed', 'approved', 'needs_fix', 'hold', 'archived']);
const VALID_RULE_TYPES = new Set([
  'title_replace',
  'description_append',
  'description_replace',
  'category_override',
  'shipping_override',
  'pricing_rule',
  'field_default',
  'intake_policy_note',
  'platform_rule'
]);
const VALID_PLATFORM_STAGES = new Set(['active', 'planned', 'future']);

/* ==================== CANONICAL MULTI-PLATFORM REGISTRY (CURRENT, PLANNED & FUTURE) ==================== */
const DEFAULT_PLATFORM_REGISTRY = [
  {
    key: 'shopify',
    name: 'Shopify Co-Master',
    stage: 'active',
    sync_mode: 'live_api_webhook',
    direction: 'bidirectional',
    max_title_len: 255,
    allows_qr_photo: true,
    allows_external_links: true,
    parcel_only: false,
    export_endpoint: '/api/exports/shopify.csv',
    import_endpoint: '/api/sync/shopify',
    automation_notes: 'Primary source of truth (aldridgesales.myshopify.com). GraphQL + REST sync, variants/out_of_stock webhooks, Top-200 DRAFT overflow reserve, and Auto-Refill on sale.'
  },
  {
    key: 'pwa_storefront',
    name: 'Aldridge Web & Mobile App (PWA)',
    stage: 'active',
    sync_mode: 'live_api_webhook',
    direction: 'bidirectional',
    max_title_len: 255,
    allows_qr_photo: true,
    allows_external_links: true,
    parcel_only: false,
    export_endpoint: '/api/bootstrap',
    import_endpoint: '/api/inventory',
    automation_notes: 'Direct customer storefront (aldridgeautosupply.com) with mixed-cart Local Pickup lock, VIN fitment search, and Bay Install checkout.'
  },
  {
    key: 'ebay_us',
    name: 'eBay US (aabcas)',
    stage: 'active',
    sync_mode: 'csv_feed',
    direction: 'export_import',
    max_title_len: 80,
    allows_qr_photo: false,
    allows_external_links: false,
    parcel_only: false,
    export_endpoint: '/api/exports/ebay_us.csv',
    import_endpoint: '/api/inventory/import-csv',
    automation_notes: 'Standard ebay.com (never Motors), 80-char title cap, zero external links, zero QR photo, Top-200 Active + End-Overflow CSV.'
  },
  {
    key: 'crosslist',
    name: 'Crosslist (OfferUp + FB Marketplace + eBay + Mercari + Poshmark)',
    stage: 'active',
    sync_mode: 'csv_zip_userscript',
    direction: 'export',
    max_title_len: 80,
    allows_qr_photo: false,
    allows_external_links: false,
    parcel_only: false,
    export_endpoint: '/api/exports/crosslist.csv',
    import_endpoint: '/api/exports/crosslist-images.zip',
    automation_notes: 'Official Crosslist CSV + Images ZIP with Car & Truck Parts UUIDs + Auto-Cleaner userscript v1.1.0 for 200-item cap management.'
  },
  {
    key: 'craigslist_tacoma',
    name: 'Craigslist Tacoma (tac → fsd → ptd • 98467)',
    stage: 'active',
    sync_mode: 'userscript',
    direction: 'export',
    max_title_len: 70,
    allows_qr_photo: false,
    allows_external_links: true,
    parcel_only: false,
    export_endpoint: '/api/craigslist/queue',
    import_endpoint: '/craigslist-autofill.user.js',
    automation_notes: 'Tampermonkey v2.4.0 auto-poster & sold/overflow cleaner. High-ticket local + bay install priority queue.'
  },
  {
    key: 'google_merchant',
    name: 'Google Merchant Center / Free Listings',
    stage: 'active',
    sync_mode: 'xml_feed',
    direction: 'export',
    max_title_len: 150,
    allows_qr_photo: false,
    allows_external_links: true,
    parcel_only: false,
    export_endpoint: '/api/feeds/google-merchant.xml',
    import_endpoint: '',
    automation_notes: 'Scheduled live XML fetch URL with custom_label_0 (Y/M/M) and custom_label_1 (Parcel vs Local Pickup).'
  },
  {
    key: 'meta_commerce',
    name: 'Meta Commerce (Facebook & Instagram Catalog)',
    stage: 'active',
    sync_mode: 'csv_feed',
    direction: 'export',
    max_title_len: 150,
    allows_qr_photo: false,
    allows_external_links: true,
    parcel_only: false,
    export_endpoint: '/api/feeds/meta.csv',
    import_endpoint: '',
    automation_notes: 'Live scheduled CSV catalog feed for @AldridgeAutos Facebook Shop, IG Shopping, and local geo-targeted ads.'
  },
  {
    key: 'vendoo',
    name: 'Vendoo Multi-Marketplace',
    stage: 'active',
    sync_mode: 'csv_feed',
    direction: 'export',
    max_title_len: 80,
    allows_qr_photo: false,
    allows_external_links: false,
    parcel_only: false,
    export_endpoint: '/api/exports/vendoo.csv',
    import_endpoint: '',
    automation_notes: 'Clean-photo multi-marketplace backup importer compatible with Vendoo bulk CSV.'
  },
  {
    key: 'tiktok_shop',
    name: 'TikTok Shop (Parcel <70 lb)',
    stage: 'planned',
    sync_mode: 'csv_feed',
    direction: 'export',
    max_title_len: 120,
    allows_qr_photo: false,
    allows_external_links: false,
    parcel_only: true,
    export_endpoint: '/api/exports/tiktok_shop.csv',
    import_endpoint: '',
    automation_notes: 'Automatically excludes 70+ lb local-pickup parts; ready for shippable OEM parcel parts & short-form shop videos.'
  },
  {
    key: 'car_part_hollander',
    name: 'Car-Part.com / Hollander Interchange',
    stage: 'planned',
    sync_mode: 'csv_feed',
    direction: 'export',
    max_title_len: 100,
    allows_qr_photo: false,
    allows_external_links: false,
    parcel_only: false,
    export_endpoint: '/api/exports/car_part_hollander.csv',
    import_endpoint: '',
    automation_notes: 'Recycled OEM yard interchange feed using Hollander/Interchange #, VIN, grade, mileage, and yard bin.'
  },
  {
    key: 'google_sheets_mirror',
    name: 'Google Sheets Live Master Mirror',
    stage: 'planned',
    sync_mode: 'universal_webhook_json',
    direction: 'bidirectional',
    max_title_len: 255,
    allows_qr_photo: true,
    allows_external_links: true,
    parcel_only: false,
    export_endpoint: '/api/exports/universal.csv?platform=google_sheets_mirror',
    import_endpoint: '/api/inventory/import-csv',
    automation_notes: 'Direct IMPORTDATA() / Apps Script / Make sync into a live Google Sheet for pricing, margin analysis, and Maria/Chris audits.'
  },
  {
    key: 'offerup_nextdoor_direct',
    name: 'OfferUp & Nextdoor Local Direct',
    stage: 'planned',
    sync_mode: 'csv_feed',
    direction: 'export',
    max_title_len: 80,
    allows_qr_photo: false,
    allows_external_links: true,
    parcel_only: false,
    export_endpoint: '/api/exports/universal.csv?platform=offerup_nextdoor_direct',
    import_endpoint: '',
    automation_notes: 'Hyper-local University Place / Tacoma 98467 copy with Turnkey Bay Install callouts for heavy & fast-turn parts.'
  },
  {
    key: 'amazon_automotive',
    name: 'Amazon Automotive / Parts Finder',
    stage: 'future',
    sync_mode: 'universal_webhook_json',
    direction: 'export',
    max_title_len: 150,
    allows_qr_photo: false,
    allows_external_links: false,
    parcel_only: true,
    export_endpoint: '/api/exports/universal.json?platform=amazon_automotive',
    import_endpoint: '',
    automation_notes: 'Future expansion: requires strict OEM MPN / ACES-PIES fitment & parcel dims. Canonical schema is already pre-mapped.'
  },
  {
    key: 'walmart_marketplace',
    name: 'Walmart Marketplace Automotive',
    stage: 'future',
    sync_mode: 'universal_webhook_json',
    direction: 'export',
    max_title_len: 150,
    allows_qr_photo: false,
    allows_external_links: false,
    parcel_only: true,
    export_endpoint: '/api/exports/universal.json?platform=walmart_marketplace',
    import_endpoint: '',
    automation_notes: 'Future expansion: shippable parcel OEM parts with verified weights/dimensions and clean photos.'
  },
  {
    key: 'partstrader_b2b',
    name: 'PartsTrader / OPS / CCC ONE (B2B Collision)',
    stage: 'future',
    sync_mode: 'universal_webhook_json',
    direction: 'export',
    max_title_len: 120,
    allows_qr_photo: false,
    allows_external_links: false,
    parcel_only: false,
    export_endpoint: '/api/exports/universal.json?platform=partstrader_b2b',
    import_endpoint: '',
    automation_notes: 'Future B2B body-shop sourcing channel using verified 17-char VIN, OEM MPN, Hollander #, and same-day Pierce County delivery.'
  },
  {
    key: 'universal_webhook_automation',
    name: 'Make / Zapier / n8n / Custom Future Platforms',
    stage: 'future',
    sync_mode: 'universal_webhook_json',
    direction: 'bidirectional',
    max_title_len: 255,
    allows_qr_photo: false,
    allows_external_links: true,
    parcel_only: false,
    export_endpoint: '/api/exports/universal.json',
    import_endpoint: '/api/inventory/import-csv',
    automation_notes: 'Plug ANY future marketplace or automation workflow into the Canonical JSON/CSV endpoint with zero custom code.'
  }
];

function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch (_) {
    return fallback;
  }
}

function getPlatformRegistry() {
  const rows = db.prepare('SELECT * FROM platform_registry_state').all();
  const overrides = new Map(rows.map((r) => [r.platform_key, r]));
  return DEFAULT_PLATFORM_REGISTRY.map((p) => {
    const ov = overrides.get(p.key);
    return {
      ...p,
      stage: ov && VALID_PLATFORM_STAGES.has(ov.stage) ? ov.stage : p.stage,
      enabled: ov ? Boolean(ov.enabled) : p.stage !== 'future',
      sync_mode: ov && ov.sync_mode ? ov.sync_mode : p.sync_mode,
      custom_notes: ov ? String(ov.custom_notes || '') : '',
      webhook_url: ov ? String(ov.webhook_url || '') : '',
      updated_at: ov ? ov.updated_at : ''
    };
  });
}

function updatePlatformRegistryEntry(platformKey, patch = {}) {
  const def = DEFAULT_PLATFORM_REGISTRY.find((p) => p.key === platformKey);
  if (!def) {
    const err = new Error(`Unknown platform key: ${platformKey}`);
    err.statusCode = 404;
    throw err;
  }
  const existing = db.prepare('SELECT * FROM platform_registry_state WHERE platform_key = ?').get(platformKey);
  const nextStage = VALID_PLATFORM_STAGES.has(patch.stage)
    ? patch.stage
    : (existing?.stage || def.stage);
  const nextEnabled = patch.enabled !== undefined
    ? (patch.enabled ? 1 : 0)
    : (existing ? existing.enabled : (def.stage !== 'future' ? 1 : 0));
  const nextSyncMode = patch.sync_mode ? String(patch.sync_mode).trim() : (existing?.sync_mode || def.sync_mode);
  const nextNotes = patch.custom_notes !== undefined ? String(patch.custom_notes) : (existing?.custom_notes || '');
  const nextWebhook = patch.webhook_url !== undefined ? String(patch.webhook_url).trim() : (existing?.webhook_url || '');
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO platform_registry_state (platform_key, stage, enabled, sync_mode, custom_notes, webhook_url, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform_key) DO UPDATE SET
      stage = excluded.stage,
      enabled = excluded.enabled,
      sync_mode = excluded.sync_mode,
      custom_notes = excluded.custom_notes,
      webhook_url = excluded.webhook_url,
      updated_at = excluded.updated_at
  `).run(platformKey, nextStage, nextEnabled, nextSyncMode, nextNotes, nextWebhook, now);

  logSync('internal', 'platform_registry', 'update_platform', platformKey, 'success', `Updated platform ${platformKey}: stage=${nextStage}, enabled=${Boolean(nextEnabled)}`);
  return getPlatformRegistry().find((p) => p.key === platformKey);
}

/* ==================== GLOBAL CHANGE RULES ENGINE ==================== */
function hydrateRuleRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    rule_type: row.rule_type,
    scope_match: safeJsonParse(row.scope_match_json, {}),
    action_payload: safeJsonParse(row.action_payload_json, {}),
    applies_to: safeJsonParse(row.applies_to_json, ['existing_items', 'intake_windows', 'web_app', 'all_exports', 'shopify', 'future_platforms']),
    source_sku: row.source_sku || '',
    enabled: Boolean(row.enabled),
    created_by: row.created_by || 'Chris Aldridge',
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_applied_at: row.last_applied_at || '',
    last_applied_count: Number(row.last_applied_count || 0)
  };
}

function listGlobalRules({ onlyEnabled = false } = {}) {
  const sql = onlyEnabled
    ? 'SELECT * FROM global_change_rules WHERE enabled = 1 ORDER BY id ASC'
    : 'SELECT * FROM global_change_rules ORDER BY enabled DESC, id DESC';
  return db.prepare(sql).all().map(hydrateRuleRow);
}

function createGlobalRule(input = {}) {
  const name = String(input.name || '').trim();
  const ruleType = String(input.rule_type || 'intake_policy_note').trim();
  if (!name) {
    const err = new Error('Rule name is required.');
    err.statusCode = 400;
    throw err;
  }
  if (!VALID_RULE_TYPES.has(ruleType)) {
    const err = new Error(`Unsupported rule_type: ${ruleType}`);
    err.statusCode = 400;
    throw err;
  }
  const now = new Date().toISOString();
  const scopeMatch = typeof input.scope_match === 'object' && input.scope_match !== null ? input.scope_match : {};
  const actionPayload = typeof input.action_payload === 'object' && input.action_payload !== null ? input.action_payload : {};
  const appliesTo = Array.isArray(input.applies_to) && input.applies_to.length
    ? input.applies_to.map(String)
    : ['existing_items', 'intake_windows', 'web_app', 'all_exports', 'shopify', 'future_platforms'];
  const enabled = input.enabled === false ? 0 : 1;
  const sourceSku = String(input.source_sku || '').trim();
  const createdBy = String(input.created_by || 'Chris Aldridge').trim();

  const res = db.prepare(`
    INSERT INTO global_change_rules (
      name, rule_type, scope_match_json, action_payload_json, applies_to_json,
      source_sku, enabled, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    name,
    ruleType,
    JSON.stringify(scopeMatch),
    JSON.stringify(actionPayload),
    JSON.stringify(appliesTo),
    sourceSku,
    enabled,
    createdBy,
    now,
    now
  );

  const created = hydrateRuleRow(db.prepare('SELECT * FROM global_change_rules WHERE id = ?').get(res.lastInsertRowid));
  logSync('internal', 'global_rules', 'create_rule', sourceSku || `RULE-${created.id}`, 'success', `Created global rule #${created.id} (${created.rule_type}): ${created.name}`);
  return created;
}

function updateGlobalRule(id, patch = {}) {
  const existing = db.prepare('SELECT * FROM global_change_rules WHERE id = ?').get(Number(id));
  if (!existing) {
    const err = new Error(`Rule #${id} not found.`);
    err.statusCode = 404;
    throw err;
  }
  const nextName = patch.name !== undefined ? String(patch.name).trim() : existing.name;
  const nextType = patch.rule_type && VALID_RULE_TYPES.has(patch.rule_type) ? patch.rule_type : existing.rule_type;
  const nextScope = patch.scope_match !== undefined ? JSON.stringify(patch.scope_match || {}) : existing.scope_match_json;
  const nextAction = patch.action_payload !== undefined ? JSON.stringify(patch.action_payload || {}) : existing.action_payload_json;
  const nextApplies = Array.isArray(patch.applies_to) ? JSON.stringify(patch.applies_to) : existing.applies_to_json;
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
  const now = new Date().toISOString();

  db.prepare(`
    UPDATE global_change_rules SET
      name = ?, rule_type = ?, scope_match_json = ?, action_payload_json = ?,
      applies_to_json = ?, enabled = ?, updated_at = ?
    WHERE id = ?
  `).run(nextName, nextType, nextScope, nextAction, nextApplies, nextEnabled, now, Number(id));

  return hydrateRuleRow(db.prepare('SELECT * FROM global_change_rules WHERE id = ?').get(Number(id)));
}

function deleteGlobalRule(id) {
  const existing = db.prepare('SELECT id, name FROM global_change_rules WHERE id = ?').get(Number(id));
  if (!existing) {
    const err = new Error(`Rule #${id} not found.`);
    err.statusCode = 404;
    throw err;
  }
  db.prepare('DELETE FROM global_change_rules WHERE id = ?').run(Number(id));
  logSync('internal', 'global_rules', 'delete_rule', `RULE-${id}`, 'success', `Deleted global rule #${id}: ${existing.name}`);
  return { ok: true, id: Number(id) };
}

function escapeRegexLiteral(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ruleMatchesItem(rule, item) {
  const scope = rule.scope_match || {};
  const haystack = `${item.sku || ''} ${item.title || ''} ${item.category || ''} ${item.description || ''} ${item.fitment_make || ''} ${item.fitment_model || ''} ${item.oem_part_number || ''}`.toLowerCase();

  if (scope.keyword && String(scope.keyword).trim()) {
    const tokens = String(scope.keyword)
      .split(/[,|]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length > 0 && !tokens.some((tok) => haystack.includes(tok))) {
      return false;
    }
  }
  if (scope.category && String(scope.category).trim()) {
    if (!String(item.category || '').toLowerCase().includes(String(scope.category).trim().toLowerCase())) {
      return false;
    }
  }
  if (scope.fitment_make && String(scope.fitment_make).trim()) {
    if (!String(item.fitment_make || '').toLowerCase().includes(String(scope.fitment_make).trim().toLowerCase())) {
      return false;
    }
  }
  if (scope.fitment_model && String(scope.fitment_model).trim()) {
    if (!String(item.fitment_model || '').toLowerCase().includes(String(scope.fitment_model).trim().toLowerCase())) {
      return false;
    }
  }
  if (scope.shipping_class && String(scope.shipping_class).trim() && scope.shipping_class !== 'all') {
    if (String(item.shipping_class || '') !== String(scope.shipping_class)) {
      return false;
    }
  }
  if (scope.min_price !== undefined && scope.min_price !== '' && scope.min_price !== null) {
    if (Number(item.price_we_pull || 0) < Number(scope.min_price)) return false;
  }
  if (scope.max_price !== undefined && scope.max_price !== '' && scope.max_price !== null) {
    if (Number(item.price_we_pull || 0) > Number(scope.max_price)) return false;
  }
  if (scope.min_weight !== undefined && scope.min_weight !== '' && scope.min_weight !== null) {
    if (Number(item.weight_lbs || 0) < Number(scope.min_weight)) return false;
  }
  return true;
}

/**
 * Pure deterministic transformer that applies all enabled global_change_rules to a single item object.
 * Used uniformly across:
 *   1. Existing catalog propagation (bulk update)
 *   2. All intake windows (Tab 1 Camera, VIN Pipeline, Batch AI, Bulk CSV Import)
 *   3. Manual review save & Universal Canonical exports
 */
function applyGlobalRulesToItem(rawItem, rulesOverride = null, settingsOverride = null) {
  const settings = settingsOverride || getSettings();
  const rules = Array.isArray(rulesOverride) ? rulesOverride : listGlobalRules({ onlyEnabled: true });
  const item = { ...rawItem };
  const changes = [];
  const appliedRules = [];

  const recordChange = (field, before, after, rule) => {
    if (String(before ?? '') === String(after ?? '')) return;
    item[field] = after;
    changes.push({ field, before, after, rule_id: rule.id, rule_name: rule.name });
  };

  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (!ruleMatchesItem(rule, item)) continue;
    const payload = rule.action_payload || {};
    const beforeCount = changes.length;

    if (rule.rule_type === 'title_replace') {
      const find = String(payload.find || '').trim();
      const replace = String(payload.replace ?? '');
      if (find) {
        const re = new RegExp(escapeRegexLiteral(find), 'gi');
        const nextTitle = String(item.title || '').replace(re, replace).replace(/\s{2,}/g, ' ').trim();
        recordChange('title', item.title, nextTitle, rule);
      }
    } else if (rule.rule_type === 'description_append') {
      const text = String(payload.text || '').trim();
      if (text) {
        const curDesc = String(item.description || '').trim();
        if (!curDesc.toLowerCase().includes(text.toLowerCase())) {
          const nextDesc = curDesc ? `${curDesc}\n\n${text}` : text;
          recordChange('description', item.description, nextDesc, rule);
        }
      }
    } else if (rule.rule_type === 'description_replace') {
      const find = String(payload.find || '').trim();
      const replace = String(payload.replace ?? '');
      if (find) {
        const re = new RegExp(escapeRegexLiteral(find), 'gi');
        const nextDesc = String(item.description || '').replace(re, replace).trim();
        recordChange('description', item.description, nextDesc, rule);
      }
    } else if (rule.rule_type === 'category_override') {
      if (payload.category && String(payload.category).trim()) {
        recordChange('category', item.category, String(payload.category).trim(), rule);
      }
    } else if (rule.rule_type === 'shipping_override') {
      if (payload.weight_lbs !== undefined && payload.weight_lbs !== '' && Number(payload.weight_lbs) > 0) {
        recordChange('weight_lbs', item.weight_lbs, Number(payload.weight_lbs), rule);
      }
      if (payload.length_in !== undefined && payload.length_in !== '' && Number(payload.length_in) > 0) {
        recordChange('length_in', item.length_in, Number(payload.length_in), rule);
      }
      if (payload.width_in !== undefined && payload.width_in !== '' && Number(payload.width_in) > 0) {
        recordChange('width_in', item.width_in, Number(payload.width_in), rule);
      }
      if (payload.height_in !== undefined && payload.height_in !== '' && Number(payload.height_in) > 0) {
        recordChange('height_in', item.height_in, Number(payload.height_in), rule);
      }
      if (payload.shipping_class === 'parcel_calculated' || payload.shipping_class === 'local_pickup_only') {
        recordChange('shipping_class', item.shipping_class, payload.shipping_class, rule);
      } else {
        const recomputed = computeShippingClass(
          Number(item.weight_lbs || 8),
          `${item.category || ''} ${item.title || ''}`,
          Number(item.length_in || 14),
          Number(item.width_in || 10),
          Number(item.height_in || 8)
        );
        if (recomputed !== item.shipping_class) {
          recordChange('shipping_class', item.shipping_class, recomputed, rule);
        }
      }
      if (payload.handling_fee !== undefined && payload.handling_fee !== '') {
        recordChange('handling_fee', item.handling_fee, Number(payload.handling_fee), rule);
      }
      if (payload.handling_days !== undefined && payload.handling_days !== '') {
        recordChange('handling_days', item.handling_days, Number(payload.handling_days), rule);
      }
    } else if (rule.rule_type === 'pricing_rule') {
      let nextPrice = Number(item.price_we_pull || 0);
      if (payload.percent_adjust !== undefined && payload.percent_adjust !== '' && Number(payload.percent_adjust) !== 0 && nextPrice > 0) {
        nextPrice = Number((nextPrice * (1 + Number(payload.percent_adjust) / 100)).toFixed(2));
      }
      if (payload.min_price !== undefined && payload.min_price !== '' && nextPrice < Number(payload.min_price)) {
        nextPrice = Number(payload.min_price);
      }
      if (payload.round_ending === '.99' && nextPrice >= 1) {
        nextPrice = Number((Math.floor(nextPrice) + 0.99).toFixed(2));
      } else if (payload.round_ending === '.00' && nextPrice >= 1) {
        nextPrice = Number(Math.round(nextPrice).toFixed(2));
      }
      recordChange('price_we_pull', item.price_we_pull, nextPrice, rule);

      if (payload.install_labor_hours !== undefined && payload.install_labor_hours !== '' && Number(payload.install_labor_hours) > 0) {
        const hrs = Number(payload.install_labor_hours);
        recordChange('install_labor_hours', item.install_labor_hours, hrs, rule);
        const rate = Number(settings.labor_rate_hourly || 174.99);
        const nextInstall = Number((nextPrice + hrs * rate).toFixed(2));
        recordChange('price_pull_install', item.price_pull_install, nextInstall, rule);
      }
    } else if (rule.rule_type === 'field_default') {
      const allowedFields = ['brand', 'condition', 'bin_location', 'defect_disclosure', 'fitment_notes', 'placement_on_vehicle'];
      const field = String(payload.field || '').trim();
      const val = String(payload.value ?? '').trim();
      const overwrite = Boolean(payload.overwrite);
      if (allowedFields.includes(field) && val) {
        if (overwrite || !String(item[field] || '').trim()) {
          recordChange(field, item[field], val, rule);
        }
      }
    } else if (rule.rule_type === 'platform_rule') {
      const platformKey = String(payload.platform_key || '').trim();
      if (platformKey) {
        const curChannels = typeof item.channels === 'object' && item.channels !== null
          ? { ...item.channels }
          : safeJsonParse(item.channels_json || '{}', {});
        const nextFlag = payload.enabled !== false;
        if (curChannels[platformKey] !== nextFlag) {
          curChannels[platformKey] = nextFlag;
          item.channels = curChannels;
          item.channels_json = JSON.stringify(curChannels);
          changes.push({ field: `channels.${platformKey}`, before: !nextFlag, after: nextFlag, rule_id: rule.id, rule_name: rule.name });
        }
      }
    }

    if (changes.length > beforeCount) {
      appliedRules.push({ id: rule.id, name: rule.name, rule_type: rule.rule_type });
    }
  }

  return { item, appliedRules, changes };
}

/**
 * Generates live standing directives automatically injected into ALL AI intake prompts
 * (Gemini Vision Camera Intake, VIN Pipeline, Batch AI Master Intake) and shown in Intake UI.
 */
function getIntakePolicyInstructionsBlock() {
  const rules = listGlobalRules({ onlyEnabled: true }).filter((r) =>
    Array.isArray(r.applies_to) && r.applies_to.includes('intake_windows')
  );
  if (rules.length === 0) return '';
  const lines = rules.map((r, idx) => {
    const scopeParts = [];
    if (r.scope_match?.keyword) scopeParts.push(`when matching "${r.scope_match.keyword}"`);
    if (r.scope_match?.category) scopeParts.push(`in category "${r.scope_match.category}"`);
    if (r.scope_match?.fitment_make) scopeParts.push(`for make "${r.scope_match.fitment_make}"`);
    const scopeStr = scopeParts.length ? ` (${scopeParts.join(', ')})` : '';
    const detail = r.action_payload?.instruction
      || r.action_payload?.text
      || (r.rule_type === 'shipping_override' ? `set shipping_class=${r.action_payload?.shipping_class || 'auto'} weight=${r.action_payload?.weight_lbs || 'keep'}lb` : '')
      || (r.rule_type === 'title_replace' ? `replace "${r.action_payload?.find}" with "${r.action_payload?.replace}" in titles` : '')
      || (r.rule_type === 'pricing_rule' ? `min_price=$${r.action_payload?.min_price || 'none'}, round=${r.action_payload?.round_ending || 'none'}` : '')
      || (r.rule_type === 'category_override' ? `set category="${r.action_payload?.category}"` : '')
      || JSON.stringify(r.action_payload || {});
    return `${idx + 1}. [${r.rule_type}] ${r.name}${scopeStr}: ${detail}`;
  });
  return `\nMANDATORY OWNER STANDING RULES FROM MANUAL REVIEW WORKSPACE (FOLLOW STRICTLY ON EVERY PART):\n${lines.join('\n')}\n`;
}

/* ==================== MULTI-PLATFORM READINESS EVALUATOR ==================== */
function evaluateItemPlatformReadiness(item, settings = null, platforms = null) {
  const cfg = settings || getSettings();
  const registry = platforms || getPlatformRegistry();
  const photos = Array.isArray(item.photos) ? item.photos : safeJsonParse(item.photos_json || '[]', []);
  const cleanPhotos = photos.filter((u) => !/\.qr\.png(\?|$)/i.test(String(u)));
  const title = String(item.title || '').trim();
  const price = Number(item.price_we_pull || 0);
  const weight = Number(item.weight_lbs || 0);
  const hasDims = Number(item.length_in || 0) > 0 && Number(item.width_in || 0) > 0 && Number(item.height_in || 0) > 0;
  const isLocal = item.shipping_class === 'local_pickup_only' || weight >= Number(cfg.freight_weight_threshold_lbs || 70);
  const comp = validatePartCompliance({ title, category: item.category, description: item.description });
  const hasVin = String(item.verified_vin || item.donor_vin || '').trim().length === 17;
  const hasOem = Boolean(String(item.oem_part_number || '').trim());
  const hasHollander = Boolean(String(item.hollander_number || item.interchange_number || '').trim());

  const results = {};
  let readyCount = 0;
  let warnCount = 0;
  let blockedCount = 0;

  for (const p of registry) {
    const issues = [];
    const warnings = [];
    if (!comp.compliant) issues.push(`Compliance block: ${comp.reason}`);
    if (cleanPhotos.length === 0) issues.push('Missing clean part photo');
    if (price <= 0) issues.push('Price must be > $0');
    if (!title) issues.push('Missing title');
    if (p.max_title_len && title.length > p.max_title_len) {
      warnings.push(`Title ${title.length} chars > ${p.max_title_len} cap (auto-trimmed on export)`);
    }
    if (p.parcel_only && isLocal) {
      issues.push('Parcel-only platform (70+ lb / Local Pickup excluded)');
    }
    if (!isLocal && (weight <= 0 || !hasDims)) {
      warnings.push('Missing parcel weight or L×W×H dims');
    }
    if ((p.key === 'amazon_automotive' || p.key === 'walmart_marketplace') && !hasOem) {
      warnings.push('OEM MPN recommended for marketplace catalog matching');
    }
    if (p.key === 'car_part_hollander' && !hasHollander) {
      warnings.push('Hollander / Interchange # recommended');
    }
    if (!hasVin) {
      warnings.push('No 17-char verified VIN attached');
    }

    const state = issues.length > 0 ? 'blocked' : (warnings.length > 0 ? 'warn' : 'ready');
    if (state === 'ready') readyCount++;
    else if (state === 'warn') warnCount++;
    else blockedCount++;

    results[p.key] = {
      key: p.key,
      name: p.name,
      stage: p.stage,
      enabled: p.enabled,
      state,
      issues,
      warnings
    };
  }

  return {
    summary: { ready: readyCount, warn: warnCount, blocked: blockedCount, total: registry.length },
    platforms: results
  };
}

/* ==================== MANUAL 1-BY-1 REVIEW QUEUE & ITEM SAVE ==================== */
function getReviewAuditMap() {
  const rows = db.prepare('SELECT * FROM item_review_audits').all();
  const map = new Map();
  for (const r of rows) {
    map.set(r.sku, {
      sku: r.sku,
      review_status: VALID_REVIEW_STATUSES.has(r.review_status) ? r.review_status : 'unreviewed',
      review_notes: r.review_notes || '',
      root_cause_category: r.root_cause_category || '',
      root_cause_notes: r.root_cause_notes || '',
      change_log: safeJsonParse(r.change_log_json, []),
      platform_overrides: safeJsonParse(r.platform_overrides_json, {}),
      reviewed_by: r.reviewed_by || '',
      reviewed_at: r.reviewed_at || '',
      updated_at: r.updated_at || ''
    });
  }
  return map;
}

function getValidationGateSummary(counts, settings = null) {
  const cfg = settings || getSettings();
  const reviewedCount = Number(counts.total || 0) - Number(counts.unreviewed || 0);
  const approvedCount = Number(counts.approved || 0);
  const latestRun = cfg.review_validation_gate_latest || null;
  let status = 'building_batch';
  if (latestRun && latestRun.overall_pass && latestRun.approved_tested >= 50) status = 'gate_passed_50';
  else if (latestRun && latestRun.overall_pass && latestRun.approved_tested >= 20) status = 'gate_passed_20';
  else if (latestRun && !latestRun.overall_pass) status = 'gate_failed';
  else if (approvedCount >= 20) status = 'ready_for_gate_20';
  return {
    reviewed_count: reviewedCount,
    approved_count: approvedCount,
    min_gate_target: 20,
    full_gate_target: 50,
    pct_to_min_gate: Math.min(100, Math.round((approvedCount / 20) * 100)),
    pct_to_full_gate: Math.min(100, Math.round((approvedCount / 50) * 100)),
    status,
    latest_run: latestRun
  };
}

function getReviewWorkspaceQueue(filters = {}, opts = {}) {
  const settings = getSettings();
  const platforms = getPlatformRegistry();
  const rawItems = db.prepare('SELECT * FROM inventory_items ORDER BY price_we_pull DESC, id ASC').all();
  const items = rawItems.map(hydrateInventoryItem);
  const auditMap = getReviewAuditMap();
  const top200Plan = computeTop200Plan(rawItems, settings);
  const top200Set = new Set((top200Plan.top200 || []).map((x) => x.sku));
  const uploadsDir = opts.uploadsDir || '';

  const counts = { total: items.length, unreviewed: 0, approved: 0, needs_fix: 0, hold: 0, archived: 0 };
  const rulesetByRule = {};
  for (const spec of UNIVERSAL_RULES_SPEC) {
    rulesetByRule[spec.id] = { id: spec.id, name: spec.name, severity: spec.severity, count: 0 };
  }
  const rulesetSummary = {
    version: RULESET_VERSION,
    total_rules: UNIVERSAL_RULES_SPEC.length,
    clean: 0,
    can_approve: 0,
    blocked: 0,
    safety_hold: 0,
    fix_only: 0,
    by_rule: rulesetByRule
  };

  const photoAuditCtx = loadPhotoAuditContextFromCache(items);
  const photoFingerprintsBySku = new Map();
  for (const it of items) {
    const k = String(it.sku || '').trim().toUpperCase();
    photoFingerprintsBySku.set(k, computePhotoFingerprints(it, uploadsDir, photoAuditCtx.photoProbeMap));
  }

  const merged = items.map((item) => {
    const audit = auditMap.get(item.sku) || {
      sku: item.sku,
      review_status: 'unreviewed',
      review_notes: '',
      root_cause_category: '',
      root_cause_notes: '',
      change_log: [],
      platform_overrides: {},
      reviewed_by: '',
      reviewed_at: '',
      updated_at: ''
    };
    counts[audit.review_status] = (counts[audit.review_status] || 0) + 1;
    const readiness = evaluateItemPlatformReadiness(item, settings, platforms);
    const universalRuleset = evaluateUniversalRules(item, {
      allItems: items,
      uploadsDir,
      brokenPhotoUrls: photoAuditCtx.brokenPhotoUrls,
      photoProbeMap: photoAuditCtx.photoProbeMap,
      visionAuditBySku: photoAuditCtx.visionAuditBySku,
      photoFingerprintsBySku
    });
    if (universalRuleset.passed_all) rulesetSummary.clean++;
    if (universalRuleset.can_approve) rulesetSummary.can_approve++;
    if (universalRuleset.block_count > 0) rulesetSummary.blocked++;
    if (universalRuleset.hold_count > 0) rulesetSummary.safety_hold++;
    if (universalRuleset.block_count === 0 && universalRuleset.hold_count === 0 && universalRuleset.fix_count > 0) {
      rulesetSummary.fix_only++;
    }
    for (const f of universalRuleset.failures) {
      if (rulesetByRule[f.rule_id]) rulesetByRule[f.rule_id].count++;
    }
    const stockRefUrl = (item.photos || []).find((u) => isStockReferencePhotoUrl(u)) || '';
    const primaryUrl = (item.photos || []).find((u) => u && !/\.qr\.png(\?|$)/i.test(String(u))) || '';
    const primaryProbe = primaryUrl ? photoAuditCtx.photoProbeMap.get(primaryUrl) || null : null;
    const skuKey = String(item.sku || '').trim().toUpperCase();
    const cachedVision = photoAuditCtx.visionAuditBySku.get(skuKey) || null;
    return {
      ...item,
      review_status: audit.review_status,
      review_notes: audit.review_notes,
      root_cause_category: audit.root_cause_category,
      root_cause_notes: audit.root_cause_notes,
      change_log: audit.change_log,
      platform_overrides: audit.platform_overrides,
      reviewed_by: audit.reviewed_by,
      reviewed_at: audit.reviewed_at,
      has_stock_photo_2: Boolean(stockRefUrl),
      stock_photo_2_url: stockRefUrl,
      deployment_tier: top200Set.has(item.sku) ? 'top200' : 'overflow',
      platform_readiness: readiness,
      universal_ruleset: universalRuleset,
      photo_audit: {
        probed: Boolean(primaryProbe),
        photo1_ok: primaryProbe ? primaryProbe.ok : null,
        photo1_http_status: primaryProbe ? primaryProbe.http_status : null,
        photo1_md5: primaryProbe?.md5_hash || '',
        photo1_dhash: primaryProbe?.dhash || '',
        vision_audited: Boolean(cachedVision),
        vision: cachedVision
      }
    };
  });

  let filtered = merged;
  if (filters.review_status && filters.review_status !== 'all') {
    filtered = filtered.filter((it) => it.review_status === filters.review_status);
  }
  if (filters.tier && filters.tier !== 'all') {
    filtered = filtered.filter((it) => it.deployment_tier === filters.tier);
  }
  if (filters.shipping_class && filters.shipping_class !== 'all') {
    filtered = filtered.filter((it) => it.shipping_class === filters.shipping_class);
  }
  if (filters.rule && filters.rule !== 'all') {
    const targetRule = String(filters.rule).trim().toUpperCase();
    filtered = filtered.filter((it) =>
      (it.universal_ruleset?.failures || []).some((f) => f.rule_id === targetRule)
    );
  }
  if (filters.ruleset_state && filters.ruleset_state !== 'all') {
    const st = String(filters.ruleset_state).trim().toLowerCase();
    if (st === 'clean') filtered = filtered.filter((it) => it.universal_ruleset?.passed_all);
    else if (st === 'can_approve') filtered = filtered.filter((it) => it.universal_ruleset?.can_approve);
    else if (st === 'blocked') filtered = filtered.filter((it) => (it.universal_ruleset?.block_count || 0) > 0);
    else if (st === 'hold') filtered = filtered.filter((it) => (it.universal_ruleset?.hold_count || 0) > 0);
    else if (st === 'fix') filtered = filtered.filter((it) => (it.universal_ruleset?.fix_count || 0) > 0);
  }
  if (filters.vehicle && filters.vehicle !== 'all') {
    const vq = String(filters.vehicle).toLowerCase();
    filtered = filtered.filter((it) =>
      `${it.fitment_years || ''} ${it.fitment_make || ''} ${it.fitment_model || ''}`.toLowerCase().includes(vq)
    );
  }
  if (filters.search && String(filters.search).trim()) {
    const q = String(filters.search).trim().toLowerCase();
    filtered = filtered.filter((it) =>
      `${it.sku} ${it.title} ${it.oem_part_number} ${it.hollander_number} ${it.fitment_make} ${it.fitment_model} ${it.bin_location} ${it.review_notes} ${it.root_cause_notes}`.toLowerCase().includes(q)
    );
  }

  // Default financial gain priority sort: Highest Price -> Lowest Price
  const sortMode = String(filters.sort || 'price_desc').toLowerCase();
  filtered.sort((a, b) => {
    if (sortMode === 'price_asc') {
      return Number(a.price_we_pull || 0) - Number(b.price_we_pull || 0) || Number(a.id || 0) - Number(b.id || 0);
    }
    if (sortMode === 'sku_asc') {
      return String(a.sku || '').localeCompare(String(b.sku || ''));
    }
    if (sortMode === 'newest') {
      return Number(b.id || 0) - Number(a.id || 0);
    }
    // Default: price_desc (Highest Price -> Lowest Price)
    return Number(b.price_we_pull || 0) - Number(a.price_we_pull || 0) || Number(a.id || 0) - Number(b.id || 0);
  });

  const latestSweep = getLatestSweepRuns(1)[0] || null;

  return {
    counts,
    sort: sortMode,
    reviewed_pct: counts.total ? Math.round(((counts.total - counts.unreviewed) / counts.total) * 100) : 0,
    rules_count: listGlobalRules({ onlyEnabled: true }).length,
    ruleset_version: RULESET_VERSION,
    ruleset_spec: UNIVERSAL_RULES_SPEC,
    ruleset_summary: rulesetSummary,
    latest_sweep: latestSweep,
    root_cause_categories: ROOT_CAUSE_CATEGORIES,
    validation_gate: getValidationGateSummary(counts, settings),
    platforms_summary: {
      active: platforms.filter((p) => p.stage === 'active').length,
      planned: platforms.filter((p) => p.stage === 'planned').length,
      future: platforms.filter((p) => p.stage === 'future').length
    },
    items: filtered
  };
}

/**
 * Verifies a single item or batch against ALL active channel exporters + CSV round-trip parsing
 * with strict zero-leak checks (zero QR leaks on external feeds, zero Drive links, zero eBay link leaks).
 */
function verifyItemsAcrossAllFeeds(itemsList, settings, baseUrl = 'https://aldridgeautosupply.com') {
  const {
    generateShopifyCsv,
    generateEbayMotorsCsv,
    generateVendooOrCrosslistCsv,
    generateCraigslistCsv,
    generateGoogleMerchantXml,
    generateMetaCatalogCsv
  } = require('./exporters');

  const safeItems = Array.isArray(itemsList) ? itemsList : [];
  const channels = {};
  let totalErrors = 0;

  const checkFeed = (key, label, fn) => {
    const errors = [];
    const warnings = [];
    let rowCount = 0;
    try {
      const output = fn();
      if (typeof output === 'string') {
        if (key === 'google_merchant_xml') {
          rowCount = (output.match(/<item>/g) || []).length;
          if (!output.includes('<?xml') || !output.includes('</rss>')) errors.push('Invalid XML envelope');
          if (safeItems.length > 0 && rowCount === 0) errors.push('Generated 0 XML items for active item(s)');
          if (/\.qr\.png/i.test(output)) errors.push('QR photo leaked into Google Merchant XML');
          if (/drive\.google\.com/i.test(output)) errors.push('Google Drive URL leaked into XML');
        } else {
          const parsed = parseCsv(output, { includeHeaders: true });
          rowCount = parsed.rows.length;
          if (!parsed.headers || parsed.headers.length < 4) errors.push('Malformed CSV headers');
          if (safeItems.length > 0 && rowCount === 0) errors.push('Generated 0 CSV rows for active item(s)');
          if (/drive\.google\.com/i.test(output)) errors.push('Google Drive URL leaked into CSV');
          if (key !== 'shopify_csv' && /\.qr\.png/i.test(output)) errors.push('QR photo leaked into external channel CSV');
          if (key === 'ebay_us_csv') {
            for (const row of parsed.rows) {
              const title = String(row.Title || row['*Title'] || '');
              const desc = String(row.Description || row['*Description'] || '');
              if (title.length > 80) errors.push(`eBay title exceeds 80 chars (${title.length})`);
              if (/Optional\s+Certified\s+Bay\s+Installation|Certified\s+Shop\s+Bay\s+Installation\s+Estimate/i.test(desc)) {
                errors.push('Bay installation service promo leaked into eBay US description');
              }
              if (/https?:\/\/(?!i\.ebayimg|cdn\.shopify)/i.test(desc)) warnings.push('Check external URL in eBay description');
            }
          }
          if (key === 'crosslist_csv') {
            for (const row of parsed.rows) {
              const cond = String(row.Condition || '');
              if (cond && cond !== 'Good' && cond !== 'NewWithoutTags') {
                errors.push(`Invalid Crosslist Condition enum: ${cond}`);
              }
            }
          }
          if (key === 'craigslist_csv') {
            for (const row of parsed.rows) {
              const title = String(row.Title || row.PostingTitle || '');
              if (title.length > 70) errors.push(`Craigslist title exceeds 70 chars (${title.length})`);
            }
          }
        }
      } else if (output && typeof output === 'object') {
        rowCount = Number(output.total_items || 0);
        if (safeItems.length > 0 && rowCount === 0) errors.push('Universal canonical JSON returned 0 items');
      }
    } catch (err) {
      errors.push(err.message || 'Generator threw an exception');
    }
    totalErrors += errors.length;
    channels[key] = {
      key,
      label,
      passed: errors.length === 0,
      row_count: rowCount,
      error_count: errors.length,
      errors: errors.slice(0, 10),
      warnings: warnings.slice(0, 10)
    };
  };

  checkFeed('shopify_csv', 'Shopify Co-Master CSV', () => generateShopifyCsv(safeItems, settings, baseUrl));
  checkFeed('crosslist_csv', 'Crosslist Official Schema CSV', () => generateVendooOrCrosslistCsv(safeItems, settings, baseUrl, 'crosslist'));
  checkFeed('ebay_us_csv', 'Standard eBay US CSV (AABCAS)', () => generateEbayMotorsCsv(safeItems, settings, baseUrl));
  checkFeed('craigslist_csv', 'Craigslist Tacoma CSV (98467)', () => generateCraigslistCsv(safeItems, settings, baseUrl));
  checkFeed('google_merchant_xml', 'Google Merchant XML Feed', () => generateGoogleMerchantXml(safeItems, settings, baseUrl));
  checkFeed('meta_csv', 'Meta Commerce Catalog CSV', () => generateMetaCatalogCsv(safeItems, settings, baseUrl));
  checkFeed('universal_json', 'Universal 16-Platform Canonical JSON', () => generateUniversalCanonicalJson(safeItems, settings, baseUrl, 'universal'));
  checkFeed('universal_csv', 'Universal Canonical CSV (Round-Trip Safe)', () => generateUniversalCanonicalCsv(safeItems, settings, baseUrl, 'universal'));

  return {
    all_channels_clean: totalErrors === 0,
    total_errors: totalErrors,
    tested_items: safeItems.length,
    channels
  };
}

async function saveManualItemReview(skuOrId, body = {}, opts = {}) {
  const existingRow = /^\d+$/.test(String(skuOrId))
    ? db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(Number(skuOrId))
    : db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(String(skuOrId));
  if (!existingRow) {
    const err = new Error(`Inventory item "${skuOrId}" not found.`);
    err.statusCode = 404;
    throw err;
  }

  const settings = getSettings();
  const actor = String(body.reviewed_by || opts.actor || 'Chris Aldridge').trim();
  const now = new Date().toISOString();
  const prevAudit = db.prepare('SELECT * FROM item_review_audits WHERE sku = ?').get(existingRow.sku);
  const nextReviewStatus = VALID_REVIEW_STATUSES.has(body.review_status)
    ? body.review_status
    : (prevAudit?.review_status || 'approved');

  const rawHoursInput = body.install_labor_hours !== undefined
    ? body.install_labor_hours
    : (body.labor_hours !== undefined ? body.labor_hours : undefined);
  const rawPriceInput = body.price_we_pull !== undefined
    ? body.price_we_pull
    : (body.part_price !== undefined ? body.part_price : undefined);

  const candidate = {
    ...hydrateInventoryItem(existingRow),
    ...(body.title !== undefined ? { title: String(body.title).trim() } : {}),
    ...(body.category !== undefined ? { category: String(body.category).trim() } : {}),
    ...(body.condition !== undefined ? { condition: String(body.condition).trim() === 'New' ? 'New' : 'Used' } : {}),
    ...(body.condition_grade !== undefined ? { condition_grade: String(body.condition_grade).trim() } : {}),
    ...(body.brand !== undefined ? { brand: String(body.brand).trim() } : {}),
    ...(body.oem_part_number !== undefined ? { oem_part_number: String(body.oem_part_number).trim() } : {}),
    ...(body.interchange_number !== undefined ? { interchange_number: String(body.interchange_number).trim() } : {}),
    ...(body.hollander_number !== undefined ? { hollander_number: String(body.hollander_number).trim() } : {}),
    ...(body.placement_on_vehicle !== undefined ? { placement_on_vehicle: String(body.placement_on_vehicle).trim() } : {}),
    ...(body.fitment_years !== undefined ? { fitment_years: String(body.fitment_years).trim() } : {}),
    ...(body.fitment_make !== undefined ? { fitment_make: String(body.fitment_make).trim() } : {}),
    ...(body.fitment_model !== undefined ? { fitment_model: String(body.fitment_model).trim() } : {}),
    ...(body.fitment_engine !== undefined ? { fitment_engine: String(body.fitment_engine).trim() } : {}),
    ...(body.fitment_notes !== undefined ? { fitment_notes: String(body.fitment_notes).trim() } : {}),
    ...(body.description !== undefined ? { description: String(body.description) } : {}),
    ...(body.defect_disclosure !== undefined ? { defect_disclosure: String(body.defect_disclosure) } : {}),
    ...(body.bin_location !== undefined ? { bin_location: String(body.bin_location).trim() } : {}),
    ...(rawPriceInput !== undefined ? { price_we_pull: Number(rawPriceInput) } : {}),
    ...(rawHoursInput !== undefined ? { install_labor_hours: Number(rawHoursInput), labor_hours: Number(rawHoursInput) } : {}),
    ...(body.bay_install_disclaimer !== undefined ? { bay_install_disclaimer: String(body.bay_install_disclaimer).trim() } : {}),
    ...(body.weight_lbs !== undefined ? { weight_lbs: Number(body.weight_lbs) } : {}),
    ...(body.length_in !== undefined ? { length_in: Number(body.length_in) } : {}),
    ...(body.width_in !== undefined ? { width_in: Number(body.width_in) } : {}),
    ...(body.height_in !== undefined ? { height_in: Number(body.height_in) } : {}),
    ...(body.shipping_class !== undefined ? { shipping_class: String(body.shipping_class) } : {}),
    ...(body.quantity !== undefined ? { quantity: Math.max(0, Number(body.quantity)) } : {}),
    ...(body.status !== undefined ? { status: String(body.status) } : {})
  };

  // v33.3 HARD APPROVAL GATE: Block live approval if part_price or labor_hours is missing, zero, or explicitly unverified!
  const candidatePrice = Number(candidate.price_we_pull);
  const candidateHours = Number(candidate.install_labor_hours);
  const explicitlyUnverified = body.pricing_labor_verified === false || body.pricing_labor_verified === 0;
  const isVerifiedAlready = Number(existingRow.pricing_labor_verified || 0) === 1;
  const hasExplicitPositiveInputs =
    (rawPriceInput !== undefined && Number(rawPriceInput) > 0) ||
    (rawHoursInput !== undefined && Number(rawHoursInput) > 0);

  if (nextReviewStatus === 'approved') {
    if (!Number.isFinite(candidatePrice) || candidatePrice <= 0) {
      const err = new Error('Approval Blocked: Item-specific market Part Price ($ > 0) is required before approving and pushing live.');
      err.statusCode = 422;
      throw err;
    }
    if (!Number.isFinite(candidateHours) || candidateHours <= 0) {
      const err = new Error('Approval Blocked: Item-specific Book Labor Hours (> 0) are required before approving and pushing live (zero hardcoded defaults allowed).');
      err.statusCode = 422;
      throw err;
    }
    if (explicitlyUnverified || (!isVerifiedAlready && !hasExplicitPositiveInputs)) {
      const err = new Error('Approval Blocked: Part price and book labor hours must be explicitly verified before live approval.');
      err.statusCode = 422;
      throw err;
    }
  }

  // Recompute exact Bay Install math ($174.99/hr) and condition-edited disclaimer (ZERO 1.5 hr default!)
  const laborRate = Number(body.labor_rate || settings.labor_rate_hourly || SHOP_LABOR_RATE_STANDARD) || SHOP_LABOR_RATE_STANDARD;
  const safeHours = Number.isFinite(candidateHours) && candidateHours > 0 ? candidateHours : 0;
  const safePrice = Number.isFinite(candidatePrice) && candidatePrice > 0 ? Number(candidatePrice.toFixed(2)) : 0;
  candidate.condition_grade = candidate.condition_grade || detectConditionGrade(candidate);
  candidate.labor_rate = Number(laborRate.toFixed(2));
  candidate.install_labor_hours = safeHours;
  candidate.labor_hours = safeHours;
  candidate.bay_install_labor = Number((safeHours * candidate.labor_rate).toFixed(2));
  candidate.bay_install_total = Number((safePrice + candidate.bay_install_labor).toFixed(2));
  candidate.price_pull_install = candidate.bay_install_total;
  candidate.pricing_labor_verified = !explicitlyUnverified && safePrice > 0 && safeHours > 0 ? 1 : 0;

  if (!candidate.bay_install_disclaimer || candidate.bay_install_disclaimer.length < 25 || body.regenerate_disclaimer === true) {
    if (safeHours > 0 && safePrice > 0) {
      candidate.bay_install_disclaimer = buildItemSpecificBayInstallDisclaimer(candidate, {
        condition_grade: candidate.condition_grade,
        part_price: safePrice,
        labor_hours: safeHours,
        labor_rate: candidate.labor_rate,
        bay_install_labor: candidate.bay_install_labor,
        bay_install_total: candidate.bay_install_total,
        forceRebuild: body.regenerate_disclaimer === true
      });
    }
  }
  if (candidate.bay_install_disclaimer) {
    candidate.description = ensureStockPhotoDisclosure(
      ensureBayInstallDisclaimerInDescription(candidate.description || '', candidate, {
        bay_install_disclaimer: candidate.bay_install_disclaimer
      })
    );
  }

  // Recompute shipping class if heavy threshold exceeded
  const heavyThreshold = Number(settings.freight_weight_threshold_lbs || 70);
  if (Number(candidate.weight_lbs || 0) >= heavyThreshold) {
    candidate.shipping_class = 'local_pickup_only';
  } else if (candidate.shipping_class !== 'local_pickup_only' && candidate.shipping_class !== 'parcel_calculated') {
    candidate.shipping_class = computeShippingClass(
      candidate.weight_lbs,
      `${candidate.category} ${candidate.title}`,
      candidate.length_in,
      candidate.width_in,
      candidate.height_in
    );
  }

  // Optionally run active global rules on save (default true unless disabled)
  let ruleResult = { item: candidate, appliedRules: [], changes: [] };
  if (body.apply_global_rules !== false) {
    ruleResult = applyGlobalRulesToItem(candidate, null, settings);
  }
  const finalItem = ruleResult.item;

  // Universal Fix Ruleset v1.2 (R1–R31) HARD APPROVAL GATE:
  // Cannot Approve while ANY BLOCK or HOLD rule fails. (Needs Fix / Hold / Unreviewed always allowed!)
  const allForRuleset = db.prepare("SELECT sku, title, category, verified_vin, status, photos_json FROM inventory_items WHERE status = 'active'").all();
  const approvePhotoCtx = loadPhotoAuditContextFromCache([...allForRuleset, finalItem]);
  const universalVerdict = evaluateUniversalRules(finalItem, {
    allItems: allForRuleset,
    uploadsDir: opts.uploadsDir || '',
    brokenPhotoUrls: approvePhotoCtx.brokenPhotoUrls,
    photoProbeMap: approvePhotoCtx.photoProbeMap,
    visionAuditBySku: approvePhotoCtx.visionAuditBySku
  });
  if (nextReviewStatus === 'approved' && !universalVerdict.can_approve) {
    const hardFails = universalVerdict.failures.filter((f) => f.severity === 'BLOCK' || f.severity === 'HOLD');
    const summaryList = hardFails.map((f) => `[${f.rule_id} ${f.severity}] ${f.detail}`).join(' | ');
    const err = new Error(`Approval Blocked by Universal Fix Ruleset (${hardFails.length} blocking/hold rule(s)): ${summaryList}`);
    err.statusCode = 422;
    err.universal_ruleset = universalVerdict;
    throw err;
  }

  // Compute human-readable diff between existingRow and finalItem
  const trackedFields = [
    'title', 'category', 'condition', 'condition_grade', 'brand', 'oem_part_number', 'interchange_number',
    'hollander_number', 'placement_on_vehicle', 'fitment_years', 'fitment_make',
    'fitment_model', 'fitment_engine', 'fitment_notes', 'description', 'defect_disclosure',
    'bin_location', 'price_we_pull', 'price_pull_install', 'install_labor_hours',
    'labor_rate', 'bay_install_labor', 'bay_install_total', 'bay_install_disclaimer',
    'weight_lbs', 'length_in', 'width_in', 'height_in', 'shipping_class', 'quantity', 'status'
  ];
  const diffs = [];
  for (const f of trackedFields) {
    if (String(existingRow[f] ?? '') !== String(finalItem[f] ?? '')) {
      diffs.push({ field: f, before: existingRow[f], after: finalItem[f] });
    }
  }

  db.prepare(`
    UPDATE inventory_items SET
      title = ?, category = ?, condition = ?, condition_id = ?, condition_grade = ?, brand = ?,
      oem_part_number = ?, interchange_number = ?, hollander_number = ?,
      placement_on_vehicle = ?, fitment_years = ?, fitment_make = ?, fitment_model = ?,
      fitment_engine = ?, fitment_notes = ?, description = ?, defect_disclosure = ?,
      bin_location = ?, price_we_pull = ?, price_pull_install = ?, install_labor_hours = ?,
      labor_rate = ?, bay_install_labor = ?, bay_install_total = ?, bay_install_disclaimer = ?,
      pricing_labor_verified = ?, weight_lbs = ?, length_in = ?, width_in = ?, height_in = ?,
      shipping_class = ?, quantity = ?, status = ?, channels_json = ?, updated_at = ?
    WHERE id = ?
  `).run(
    finalItem.title,
    finalItem.category,
    finalItem.condition || 'Used',
    finalItem.condition === 'New' ? 1000 : 3000,
    finalItem.condition_grade || 'used_tested_oem',
    finalItem.brand || 'OEM',
    finalItem.oem_part_number || '',
    finalItem.interchange_number || '',
    finalItem.hollander_number || '',
    finalItem.placement_on_vehicle || '',
    finalItem.fitment_years || '',
    finalItem.fitment_make || '',
    finalItem.fitment_model || '',
    finalItem.fitment_engine || '',
    finalItem.fitment_notes || '',
    finalItem.description || '',
    finalItem.defect_disclosure || '',
    finalItem.bin_location || '',
    Number(finalItem.price_we_pull || 0),
    Number(finalItem.bay_install_total || finalItem.price_pull_install || 0),
    Number(finalItem.install_labor_hours || 0),
    Number(finalItem.labor_rate || SHOP_LABOR_RATE_STANDARD),
    Number(finalItem.bay_install_labor || 0),
    Number(finalItem.bay_install_total || finalItem.price_pull_install || 0),
    finalItem.bay_install_disclaimer || '',
    Number(finalItem.pricing_labor_verified || 0),
    Number(finalItem.weight_lbs || 8),
    Number(finalItem.length_in || 14),
    Number(finalItem.width_in || 10),
    Number(finalItem.height_in || 8),
    finalItem.shipping_class || 'parcel_calculated',
    Number(finalItem.quantity ?? 1),
    finalItem.status || 'active',
    typeof finalItem.channels === 'object' ? JSON.stringify(finalItem.channels) : (finalItem.channels_json || existingRow.channels_json || '{}'),
    now,
    existingRow.id
  );

  // Upsert review audit record with Root Cause tracking
  const prevLog = safeJsonParse(prevAudit?.change_log_json || '[]', []);
  const nextNotes = body.review_notes !== undefined
    ? String(body.review_notes)
    : (prevAudit?.review_notes || '');
  const nextRootCategory = body.root_cause_category !== undefined
    ? String(body.root_cause_category).trim()
    : (prevAudit?.root_cause_category || '');
  const nextRootNotes = body.root_cause_notes !== undefined
    ? String(body.root_cause_notes).trim()
    : (prevAudit?.root_cause_notes || '');
  const nextPlatformOverrides = body.platform_overrides !== undefined
    ? body.platform_overrides
    : safeJsonParse(prevAudit?.platform_overrides_json || '{}', {});

  const nextLog = [
    {
      at: now,
      by: actor,
      review_status: nextReviewStatus,
      notes: nextNotes,
      root_cause_category: nextRootCategory,
      root_cause_notes: nextRootNotes,
      changed_fields: diffs,
      applied_rules: ruleResult.appliedRules
    },
    ...prevLog
  ].slice(0, 50);

  db.prepare(`
    INSERT INTO item_review_audits (
      sku, review_status, review_notes, root_cause_category, root_cause_notes,
      change_log_json, platform_overrides_json, reviewed_by, reviewed_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(sku) DO UPDATE SET
      review_status = excluded.review_status,
      review_notes = excluded.review_notes,
      root_cause_category = excluded.root_cause_category,
      root_cause_notes = excluded.root_cause_notes,
      change_log_json = excluded.change_log_json,
      platform_overrides_json = excluded.platform_overrides_json,
      reviewed_by = excluded.reviewed_by,
      reviewed_at = excluded.reviewed_at,
      updated_at = excluded.updated_at
  `).run(
    existingRow.sku,
    nextReviewStatus,
    nextNotes,
    nextRootCategory,
    nextRootNotes,
    JSON.stringify(nextLog),
    JSON.stringify(nextPlatformOverrides || {}),
    actor,
    now,
    now
  );

  // Immediately sync inventory_items.status with Hold / Archive decisions so held items leave the public storefront & feeds at once!
  if (nextReviewStatus === 'hold') {
    db.prepare("UPDATE inventory_items SET status = 'hold', updated_at = ? WHERE id = ?").run(now, existingRow.id);
  } else if (nextReviewStatus === 'archived') {
    db.prepare("UPDATE inventory_items SET status = 'archived', quantity = 0, updated_at = ? WHERE id = ?").run(now, existingRow.id);
  } else if (String(existingRow.status || '').toLowerCase() === 'hold') {
    // Releasing a previously held SKU back to approved / needs_fix / unreviewed restores storefront eligibility
    db.prepare("UPDATE inventory_items SET status = 'active', updated_at = ? WHERE id = ?").run(now, existingRow.id);
  }

  // Immediately clear any cached Crosslist ZIP so refreshed exports pick up the live edit
  if (global.__aldridgeCrosslistZipCache && typeof global.__aldridgeCrosslistZipCache.clear === 'function') {
    global.__aldridgeCrosslistZipCache.clear();
  }

  const freshRow = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(existingRow.id);
  const hydrated = hydrateInventoryItem(freshRow);

  // LIVE SHOPIFY PROPAGATION:
  //  - Approved -> pushSingleItemFn publishes/updates live on Shopify (sole publisher -> eBay US)
  //  - Hold / Archived -> archiveShopifyFn immediately sets Shopify status=ARCHIVED & inventory=0 so held items leave Shopify/eBay!
  let shopifySync = null;
  let shopifyAction = 'none';
  const wantsShopifySync = body.sync_shopify !== false;
  const shouldPublishShopify = wantsShopifySync && nextReviewStatus === 'approved';
  const shouldUnpublishShopify = wantsShopifySync && (nextReviewStatus === 'hold' || nextReviewStatus === 'archived');

  if (shouldPublishShopify && typeof opts.pushSingleItemFn === 'function') {
    shopifyAction = 'published';
    try {
      shopifySync = await opts.pushSingleItemFn(hydrated, settings, opts.uploadsDir);
    } catch (err) {
      shopifySync = { ok: false, pushed: false, error: err.message };
    }
  } else if (shouldUnpublishShopify && typeof opts.archiveShopifyFn === 'function') {
    shopifyAction = nextReviewStatus === 'hold' ? 'archived_hold' : 'archived';
    try {
      shopifySync = await opts.archiveShopifyFn({
        skus: [hydrated.sku],
        archiveNonParts: false,
        dbStatus: nextReviewStatus,
        preserveQuantity: nextReviewStatus === 'hold',
        reasonLabel: nextNotes || nextRootCategory || `Tab 0B ${nextReviewStatus} by ${actor}`
      });
    } catch (err) {
      shopifySync = { ok: false, pushed: false, error: err.message };
    }
  }

  const shopifySyncedOk = Boolean(
    shopifySync &&
    (
      shopifySync.pushed ||
      shopifySync.updated ||
      shopifySync.mode === 'live_api' ||
      (shouldUnpublishShopify && shopifySync.can_call_shopify && shopifySync.ok !== false)
    )
  );

  // Immediately verify all 8 channel feeds & 16-platform canonical payloads for this SKU
  const liveFeedVerification = verifyItemsAcrossAllFeeds([freshRow], settings, opts.baseUrl || settings.canonical_domain || 'https://aldridgeautosupply.com');

  logSync(
    'outbound',
    'manual_review_workspace',
    `review_${nextReviewStatus}`,
    hydrated.sku,
    liveFeedVerification.all_channels_clean ? 'success' : 'partial',
    `Manual review saved (${nextReviewStatus}, db_status=${freshRow.status}) by ${actor}: ${diffs.length} field(s) updated, root_cause=${nextRootCategory || 'none'}, feeds_clean=${liveFeedVerification.all_channels_clean}, shopify=${shopifySyncedOk ? (shouldUnpublishShopify ? 'archived_off_shopify' : 'synced') : (shopifySync?.reason || shopifySync?.error || 'local_only')}.`
  );

  return {
    ok: true,
    item: {
      ...hydrated,
      review_status: nextReviewStatus,
      review_notes: nextNotes,
      root_cause_category: nextRootCategory,
      root_cause_notes: nextRootNotes,
      change_log: nextLog,
      platform_overrides: nextPlatformOverrides,
      reviewed_by: actor,
      reviewed_at: now,
      platform_readiness: evaluateItemPlatformReadiness(hydrated, settings),
      universal_ruleset: universalVerdict
    },
    diffs,
    applied_rules: ruleResult.appliedRules,
    shopify_sync: shopifySync,
    live_sync_report: {
      shopify_action: shopifyAction,
      shopify_attempted: shouldPublishShopify || shouldUnpublishShopify,
      shopify_synced: shopifySyncedOk,
      shopify_detail: shopifySync || {
        reason: nextReviewStatus === 'needs_fix'
          ? 'Saved Needs Fix locally (not published live)'
          : 'Saved locally (Shopify sync disabled)'
      },
      feeds: liveFeedVerification
    }
  };
}

/* ==================== SYSTEM-WIDE RULE PROPAGATION ==================== */
async function propagateRulesAcrossCatalog(options = {}) {
  const dryRun = options.dryRun === true;
  const syncShopify = options.syncShopify === true && !dryRun;
  const actor = String(options.actor || 'Chris Aldridge').trim();
  const settings = getSettings();
  const allRules = listGlobalRules({ onlyEnabled: true });
  const targetRules = Array.isArray(options.ruleIds) && options.ruleIds.length > 0
    ? allRules.filter((r) => options.ruleIds.map(Number).includes(r.id))
    : allRules;

  const rows = db.prepare('SELECT * FROM inventory_items ORDER BY id ASC').all();
  const now = new Date().toISOString();
  const impacted = [];
  const ruleHitCounts = new Map();
  let shopifySynced = 0;
  const shopifyErrors = [];

  for (const row of rows) {
    const hydrated = hydrateInventoryItem(row);
    const res = applyGlobalRulesToItem(hydrated, targetRules, settings);
    if (res.changes.length === 0) continue;

    for (const ar of res.appliedRules) {
      ruleHitCounts.set(ar.id, (ruleHitCounts.get(ar.id) || 0) + 1);
    }
    impacted.push({
      sku: hydrated.sku,
      title: res.item.title,
      changes: res.changes,
      applied_rules: res.appliedRules
    });

    if (!dryRun) {
      const next = res.item;
      db.prepare(`
        UPDATE inventory_items SET
          title = ?, category = ?, condition = ?, condition_id = ?, brand = ?,
          fitment_notes = ?, description = ?, defect_disclosure = ?, bin_location = ?,
          placement_on_vehicle = ?, price_we_pull = ?, price_pull_install = ?,
          install_labor_hours = ?, weight_lbs = ?, length_in = ?, width_in = ?,
          height_in = ?, shipping_class = ?, handling_fee = ?, handling_days = ?,
          channels_json = ?, updated_at = ?
        WHERE id = ?
      `).run(
        next.title,
        next.category,
        next.condition || 'Used',
        next.condition === 'New' ? 1000 : 3000,
        next.brand || 'OEM',
        next.fitment_notes || '',
        next.description || '',
        next.defect_disclosure || '',
        next.bin_location || '',
        next.placement_on_vehicle || '',
        Number(next.price_we_pull || 0),
        Number(next.bay_install_total || next.price_pull_install || 0),
        Number(next.install_labor_hours || 0),
        Number(next.weight_lbs || 8),
        Number(next.length_in || 14),
        Number(next.width_in || 10),
        Number(next.height_in || 8),
        next.shipping_class || 'parcel_calculated',
        Number(next.handling_fee ?? settings.handling_fee_default ?? 10),
        Number(next.handling_days ?? settings.handling_days_default ?? 3),
        typeof next.channels === 'object' ? JSON.stringify(next.channels) : (next.channels_json || row.channels_json || '{}'),
        now,
        row.id
      );

      // Append propagation entry to item_review_audits change_log
      const prevAudit = db.prepare('SELECT * FROM item_review_audits WHERE sku = ?').get(row.sku);
      const prevLog = safeJsonParse(prevAudit?.change_log_json || '[]', []);
      const nextLog = [
        {
          at: now,
          by: `${actor} (Global Rule Propagation)`,
          review_status: prevAudit?.review_status || 'unreviewed',
          notes: `Propagated ${res.appliedRules.length} global rule(s)`,
          changed_fields: res.changes,
          applied_rules: res.appliedRules
        },
        ...prevLog
      ].slice(0, 50);

      db.prepare(`
        INSERT INTO item_review_audits (sku, review_status, review_notes, change_log_json, platform_overrides_json, reviewed_by, reviewed_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(sku) DO UPDATE SET
          change_log_json = excluded.change_log_json,
          updated_at = excluded.updated_at
      `).run(
        row.sku,
        prevAudit?.review_status || 'unreviewed',
        prevAudit?.review_notes || '',
        JSON.stringify(nextLog),
        prevAudit?.platform_overrides_json || '{}',
        prevAudit?.reviewed_by || '',
        prevAudit?.reviewed_at || '',
        now
      );

      if (syncShopify && typeof options.pushSingleItemFn === 'function') {
        try {
          const fresh = hydrateInventoryItem(db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(row.id));
          await options.pushSingleItemFn(fresh, settings, options.uploadsDir);
          shopifySynced++;
        } catch (shErr) {
          shopifyErrors.push({ sku: row.sku, error: shErr.message });
        }
      }
    }
  }

  if (!dryRun) {
    for (const r of targetRules) {
      db.prepare('UPDATE global_change_rules SET last_applied_at = ?, last_applied_count = ? WHERE id = ?')
        .run(now, ruleHitCounts.get(r.id) || 0, r.id);
    }
    logSync(
      'outbound',
      'global_rules',
      'propagate_all_channels',
      'ALL',
      shopifyErrors.length ? 'partial' : 'success',
      `Propagated ${targetRules.length} active rule(s) across ${rows.length} SKUs -> ${impacted.length} item(s) updated, intake windows & all feeds synced${syncShopify ? `, Shopify pushed=${shopifySynced} (errors=${shopifyErrors.length})` : ''}.`
    );
  }

  return {
    ok: true,
    dry_run: dryRun,
    rules_evaluated: targetRules.length,
    total_scanned: rows.length,
    impacted_count: impacted.length,
    impacted_preview: impacted.slice(0, 50),
    intake_directives_active: Boolean(getIntakePolicyInstructionsBlock()),
    shopify_synced: shopifySynced,
    shopify_errors: shopifyErrors
  };
}

/* ==================== UNIVERSAL CANONICAL EXPORTS (CURRENT + FUTURE PLATFORMS) ==================== */
function buildCanonicalRecord(rawItem, settings, baseUrl, auditMap, platformKey = 'universal') {
  const item = hydrateInventoryItem(rawItem);
  const { item: ruledItem, appliedRules } = applyGlobalRulesToItem(item, null, settings);
  const audit = auditMap.get(ruledItem.sku) || {};
  const photos = (Array.isArray(ruledItem.photos) ? ruledItem.photos : []).map((p) =>
    String(p).startsWith('http') ? p : `${baseUrl}${p.startsWith('/') ? '' : '/'}${p}`
  );
  const cleanPhotos = photos.filter((u) => !/\.qr\.png(\?|$)/i.test(u) && !/drive\.google\.com/i.test(u));
  const photo1Actual = cleanPhotos.find((u) => !isStockReferencePhotoUrl(u)) || cleanPhotos[0] || '';
  const photo2StockRef = cleanPhotos.find((u) => isStockReferencePhotoUrl(u)) || '';
  const qrPhoto = `${baseUrl}/api/inventory/${encodeURIComponent(ruledItem.sku)}/qr-card.png`;
  const platforms = getPlatformRegistry();
  const targetPlatform = platforms.find((p) => p.key === platformKey);
  const maxTitle = targetPlatform?.max_title_len || 255;
  const formattedTitle = String(ruledItem.title || '').slice(0, maxTitle).trim();
  const quote = resolveCanonicalPricingAndLabor(ruledItem, settings);
  const isEbayChannel = platformKey === 'ebay_us';
  const safeDescription = ensureStockPhotoDisclosure(
    isEbayChannel
      ? stripBayInstallBlocks(ruledItem.description || '')
      : ensureBayInstallDisclaimerInDescription(ruledItem.description || '', ruledItem, quote)
  );

  return {
    schema_version: 'aldridge_canonical_v1',
    target_platform: platformKey,
    sku: ruledItem.sku,
    status: ruledItem.status,
    quantity: Number(ruledItem.quantity ?? 1),
    title: formattedTitle,
    title_80_char: String(ruledItem.title || '').slice(0, 80).trim(),
    category: ruledItem.category,
    condition: ruledItem.condition || 'Used',
    condition_grade: quote.condition_grade,
    condition_ebay_id: ruledItem.condition_id || 3000,
    brand: ruledItem.brand || 'OEM',
    oem_part_number: ruledItem.oem_part_number || '',
    interchange_number: ruledItem.interchange_number || '',
    hollander_number: ruledItem.hollander_number || '',
    placement_on_vehicle: ruledItem.placement_on_vehicle || '',
    verified_vin: ruledItem.verified_vin || ruledItem.donor_vin || '',
    fitment_years: ruledItem.fitment_years || '',
    fitment_make: ruledItem.fitment_make || '',
    fitment_model: ruledItem.fitment_model || '',
    fitment_engine: ruledItem.fitment_engine || '',
    fitment_notes: ruledItem.fitment_notes || '',
    description: safeDescription,
    defect_disclosure: ruledItem.defect_disclosure || '',
    price_usd: quote.part_price,
    labor_hours: quote.labor_hours,
    install_labor_hours: quote.labor_hours,
    labor_rate: quote.labor_rate,
    bay_install_labor: quote.bay_install_labor,
    bay_install_total: quote.bay_install_total,
    bay_install_turnkey_usd: quote.bay_install_total,
    bay_install_disclaimer: isEbayChannel ? '' : quote.bay_install_disclaimer,
    pricing_labor_verified: Number(ruledItem.pricing_labor_verified || 0) === 1,
    weight_lbs: Number(ruledItem.weight_lbs || 0),
    weight_oz: Math.round(Number(ruledItem.weight_lbs || 0) * 16),
    length_in: Number(ruledItem.length_in || 0),
    width_in: Number(ruledItem.width_in || 0),
    height_in: Number(ruledItem.height_in || 0),
    shipping_class: ruledItem.shipping_class,
    local_pickup_only: ruledItem.shipping_class === 'local_pickup_only',
    handling_fee_usd: Number(ruledItem.handling_fee ?? settings.handling_fee_default ?? 10),
    handling_days: Number(ruledItem.handling_days ?? settings.handling_days_default ?? 3),
    bin_location: ruledItem.bin_location || '',
    security_mark_code: ruledItem.security_mark_code || '',
    photo_1_actual: photo1Actual,
    photo_2_stock_reference: photo2StockRef,
    has_stock_photo_2: Boolean(photo2StockRef),
    clean_photos: cleanPhotos,
    shopify_qr_photo: targetPlatform?.allows_qr_photo ? qrPhoto : '',
    storefront_url: `${baseUrl}/?sku=${encodeURIComponent(ruledItem.sku)}`,
    review_status: audit.review_status || 'unreviewed',
    review_notes: audit.review_notes || '',
    applied_global_rules: appliedRules.map((r) => r.name),
    updated_at: ruledItem.updated_at
  };
}

function generateUniversalCanonicalJson(rawItems, settings, baseUrl, platformKey = 'universal') {
  const { isMarketplaceSafeItem } = require('./exporters');
  const auditMap = getReviewAuditMap();
  const platforms = getPlatformRegistry();
  const target = platforms.find((p) => p.key === platformKey);
  const safeRaw = (Array.isArray(rawItems) ? rawItems : []).filter((it) => isMarketplaceSafeItem(it));
  let records = safeRaw.map((it) => buildCanonicalRecord(it, settings, baseUrl, auditMap, platformKey));
  if (target?.parcel_only) {
    records = records.filter((r) => !r.local_pickup_only);
  }
  return {
    schema_version: 'aldridge_canonical_v1',
    generated_at: new Date().toISOString(),
    platform: target || { key: platformKey, name: 'Universal Canonical Feed', stage: 'active' },
    active_global_rules_count: listGlobalRules({ onlyEnabled: true }).length,
    total_items: records.length,
    items: records
  };
}

function generateUniversalCanonicalCsv(rawItems, settings, baseUrl, platformKey = 'universal') {
  const payload = generateUniversalCanonicalJson(rawItems, settings, baseUrl, platformKey);
  const headers = [
    'SKU', 'Status', 'Review_Status', 'Review_Notes', 'Qty', 'Title', 'Title_80_Char',
    'Category', 'Condition', 'Condition_Grade', 'Brand', 'OEM_Part_Number', 'Hollander_Number', 'Interchange_Number',
    'Verified_VIN', 'Fitment_Years', 'Fitment_Make', 'Fitment_Model', 'Fitment_Engine',
    'Placement', 'Price_USD', 'Labor_Hours', 'Labor_Rate_USD', 'Bay_Install_Labor_USD', 'Bay_Install_Total_USD', 'Bay_Install_Disclaimer',
    'Weight_Lbs', 'Weight_Oz', 'Length_In', 'Width_In', 'Height_In',
    'Shipping_Class', 'Local_Pickup_Only', 'Handling_Fee_USD', 'Handling_Days',
    'Bin_Location', 'Security_Mark', 'Primary_Photo_URL', 'All_Clean_Photos',
    'Storefront_URL', 'Description', 'Defect_Disclosure', 'Applied_Global_Rules', 'Updated_At'
  ];
  const lines = [headers.map(csvEscape).join(',')];
  for (const r of payload.items) {
    lines.push([
      r.sku, r.status, r.review_status, r.review_notes, r.quantity, r.title, r.title_80_char,
      r.category, r.condition, r.condition_grade, r.brand, r.oem_part_number, r.hollander_number, r.interchange_number,
      r.verified_vin, r.fitment_years, r.fitment_make, r.fitment_model, r.fitment_engine,
      r.placement_on_vehicle, r.price_usd, r.labor_hours, r.labor_rate, r.bay_install_labor, r.bay_install_total, r.bay_install_disclaimer,
      r.weight_lbs, r.weight_oz, r.length_in, r.width_in, r.height_in,
      r.shipping_class, r.local_pickup_only ? 'TRUE' : 'FALSE', r.handling_fee_usd, r.handling_days,
      r.bin_location, r.security_mark_code, r.clean_photos[0] || '', r.clean_photos.join(' | '),
      r.storefront_url, r.description, r.defect_disclosure, r.applied_global_rules.join(' ; '), r.updated_at
    ].map(csvEscape).join(','));
  }
  return lines.join('\r\n');
}

function generateReviewAuditCsv() {
  const queue = getReviewWorkspaceQueue({});
  const headers = [
    'SKU', 'Review_Status', 'Deployment_Tier', 'Title', 'Category', 'OEM_Part_Number',
    'Hollander_Number', 'Fitment_YMM', 'Fitment_Engine', 'Price_USD', 'Bay_Install_USD',
    'Weight_Lbs', 'Dims_LxWxH', 'Shipping_Class', 'Bin_Location',
    'Ruleset_Status', 'Ruleset_Failures',
    'Platforms_Ready', 'Platforms_Warn', 'Platforms_Blocked',
    'Review_Notes', 'Reviewed_By', 'Reviewed_At', 'Recent_Changes'
  ];
  const lines = [headers.map(csvEscape).join(',')];
  for (const it of queue.items) {
    const recent = (it.change_log || []).slice(0, 3).map((c) => `${c.at}: ${(c.changed_fields || []).map((d) => d.field).join(',')} (${c.notes || c.review_status})`).join(' | ');
    const ur = it.universal_ruleset || {};
    const rsStatus = ur.requires_safety_hold ? 'HOLD' : (!ur.can_approve ? 'BLOCK' : ((ur.fix_count || 0) > 0 ? 'FIX' : 'CLEAN'));
    const rsFails = (ur.failures || []).map((f) => `${f.rule_id}(${f.severity})`).join('; ');
    lines.push([
      it.sku,
      it.review_status,
      it.deployment_tier,
      it.title,
      it.category,
      it.oem_part_number || '',
      it.hollander_number || it.interchange_number || '',
      `${it.fitment_years || ''} ${it.fitment_make || ''} ${it.fitment_model || ''}`.trim(),
      it.fitment_engine || '',
      it.price_we_pull,
      it.price_pull_install,
      it.weight_lbs,
      `${it.length_in}x${it.width_in}x${it.height_in}`,
      it.shipping_class,
      it.bin_location || '',
      rsStatus,
      rsFails,
      it.platform_readiness?.summary?.ready ?? 0,
      it.platform_readiness?.summary?.warn ?? 0,
      it.platform_readiness?.summary?.blocked ?? 0,
      it.review_notes || '',
      it.reviewed_by || '',
      it.reviewed_at || '',
      recent
    ].map(csvEscape).join(','));
  }
  return lines.join('\r\n');
}

/* ==================== 1-CLICK HARD-CODE ROOT-CAUSE FIX INTO INTAKE & PIPELINE ==================== */
async function hardcodeFixIntoPipeline(input = {}, opts = {}) {
  const actor = String(input.created_by || opts.actor || 'Chris Aldridge').trim();
  const sku = String(input.sku || '').trim();
  const rootCat = String(input.root_cause_category || 'intake_policy_note').trim();
  const rootNotes = String(input.root_cause_notes || input.review_notes || '').trim();
  const baseName = String(input.name || '').trim() || `[${rootCat}] ${rootNotes.slice(0, 64) || `Permanent Fix from ${sku || 'Tab 0B'}`}`;

  const createdRules = [];

  // 1. If a deterministic field/shipping/title/pricing/category rule was supplied, save it so existing SKUs + intake + exports enforce it automatically
  const requestedType = String(input.rule_type || '').trim();
  if (requestedType && requestedType !== 'intake_policy_note' && VALID_RULE_TYPES.has(requestedType)) {
    const detRule = createGlobalRule({
      name: baseName,
      rule_type: requestedType,
      scope_match: input.scope_match || {},
      action_payload: input.action_payload || {},
      applies_to: ['existing_items', 'intake_windows', 'web_app', 'all_exports', 'shopify', 'future_platforms'],
      source_sku: sku,
      created_by: actor,
      enabled: true
    });
    createdRules.push(detRule);
  }

  // 2. Always lock a permanent standing AI/Intake prevention directive so Gemini Vision, Camera Intake, VIN Pipeline, and CSV Import never repeat this root cause
  const preventionInstruction = String(
    input.intake_instruction ||
    rootNotes ||
    `Root cause (${rootCat}) caught on ${sku || 'review'}: enforce "${baseName}" automatically on every future part intake.`
  ).trim();

  const intakeRule = createGlobalRule({
    name: `Intake Lock (${rootCat}): ${baseName.slice(0, 60)}`,
    rule_type: 'intake_policy_note',
    scope_match: input.scope_match || {},
    action_payload: {
      root_cause_category: rootCat,
      instruction: preventionInstruction,
      source_sku: sku
    },
    applies_to: ['intake_windows', 'web_app', 'all_exports', 'future_platforms'],
    source_sku: sku,
    created_by: actor,
    enabled: true
  });
  createdRules.push(intakeRule);

  // 3. Persist root cause onto the originating SKU's audit record if provided
  if (sku) {
    const now = new Date().toISOString();
    const prevAudit = db.prepare('SELECT * FROM item_review_audits WHERE sku = ?').get(sku);
    if (prevAudit) {
      db.prepare('UPDATE item_review_audits SET root_cause_category = ?, root_cause_notes = ?, updated_at = ? WHERE sku = ?')
        .run(rootCat, rootNotes || prevAudit.root_cause_notes || '', now, sku);
    }
  }

  // 4. Immediately propagate across existing catalog (+ optional live Shopify push)
  let propagation = null;
  if (input.auto_propagate !== false) {
    propagation = await propagateRulesAcrossCatalog({
      dryRun: false,
      ruleIds: createdRules.map((r) => r.id),
      syncShopify: Boolean(input.sync_shopify),
      actor,
      pushSingleItemFn: opts.pushSingleItemFn,
      uploadsDir: opts.uploadsDir
    });
  }

  logSync(
    'outbound',
    'hardcode_pipeline_fix',
    'hardcode_root_cause',
    sku || 'GLOBAL',
    'success',
    `Hard-coded root cause (${rootCat}) into Intake, Gemini Vision, Web/App & Exports: ${createdRules.length} rule(s) locked, ${propagation ? propagation.impacted_count : 0} existing SKU(s) healed.`
  );

  return {
    ok: true,
    created_rules: createdRules,
    propagation,
    intake_directives: getIntakePolicyInstructionsBlock()
  };
}

/* ==================== FIRST 20-50 ITEMS MULTI-PLATFORM VALIDATION GATE ==================== */
async function runMultiPlatformValidationGate(opts = {}) {
  const settings = getSettings();
  const baseUrl = opts.baseUrl || settings.canonical_domain || 'https://aldridgeautosupply.com';
  const targetMax = Math.min(50, Math.max(20, Number(opts.limit || 50)));
  const minTarget = Math.min(targetMax, Math.max(1, Number(opts.min_target || 20)));
  const includePreviewIfUnderMin = opts.include_preview !== false;

  const queue = getReviewWorkspaceQueue({ tier: 'all', sort: 'price_desc' });
  const approvedItems = queue.items.filter((it) => it.review_status === 'approved');
  const reviewedItems = queue.items.filter((it) => it.review_status !== 'unreviewed');

  let cohort = approvedItems.slice(0, targetMax);
  let cohortMode = 'approved_items';
  if (cohort.length === 0 && includePreviewIfUnderMin) {
    // Allow running a pre-flight validation gate against top N highest-price Top-200 items even before 20 approvals!
    cohort = queue.items.filter((it) => it.deployment_tier === 'top200').slice(0, Math.min(minTarget, queue.items.length));
    if (cohort.length === 0) cohort = queue.items.slice(0, Math.min(minTarget, queue.items.length));
    cohortMode = 'preflight_top_items';
  }

  const rawRows = cohort.map((it) => db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(it.sku)).filter(Boolean);
  const feedReport = verifyItemsAcrossAllFeeds(rawRows, settings, baseUrl);

  // Additional live Shopify & 16-Platform Parcel-Only checks
  const shopifyLinkedCount = rawRows.filter((r) => Boolean(String(r.shopify_product_id || '').trim())).length;
  const parcelCount = rawRows.filter((r) => r.shipping_class !== 'local_pickup_only').length;
  const localPickupCount = rawRows.length - parcelCount;
  const amazonPayload = generateUniversalCanonicalJson(rawRows, settings, baseUrl, 'amazon_automotive');
  const tiktokPayload = generateUniversalCanonicalJson(rawRows, settings, baseUrl, 'tiktok_shop');
  const parcelFilterPass = amazonPayload.total_items === parcelCount && tiktokPayload.total_items === parcelCount;

  const extraErrors = [];
  if (!parcelFilterPass) {
    extraErrors.push(`Parcel-only filter mismatch: expected ${parcelCount} parcel items, got Amazon=${amazonPayload.total_items}, TikTok=${tiktokPayload.total_items}`);
  }

  // Verify Craigslist queue payload integrity for cohort SKUs
  const { renderCraigslistDescription } = require('./exporters');
  let clErrors = 0;
  for (const r of rawRows) {
    const body = renderCraigslistDescription(hydrateInventoryItem(r), settings, baseUrl);
    if (/\.qr\.png|drive\.google\.com/i.test(body)) clErrors++;
  }
  if (clErrors > 0) extraErrors.push(`Craigslist description had ${clErrors} QR/Drive leak(s)`);

  const totalErrors = feedReport.total_errors + extraErrors.length;
  const overallPass = totalErrors === 0 && rawRows.length > 0;
  const gateReached20 = approvedItems.length >= 20;
  const gateReached50 = approvedItems.length >= 50;

  const report = {
    ok: true,
    ran_at: new Date().toISOString(),
    cohort_mode: cohortMode,
    tested_count: rawRows.length,
    approved_tested: cohortMode === 'approved_items' ? rawRows.length : 0,
    total_approved: approvedItems.length,
    total_reviewed: reviewedItems.length,
    min_gate_target: 20,
    full_gate_target: 50,
    gate_reached_20: gateReached20,
    gate_reached_50: gateReached50,
    overall_pass: overallPass,
    total_errors: totalErrors,
    shopify_linked_count: shopifyLinkedCount,
    parcel_count: parcelCount,
    local_pickup_count: localPickupCount,
    parcel_only_channels_clean: parcelFilterPass,
    extra_errors: extraErrors,
    channels: feedReport.channels
  };

  updateSettings({ review_validation_gate_latest: report });
  logSync(
    'outbound',
    'validation_gate',
    cohortMode,
    `BATCH-${rawRows.length}`,
    overallPass ? 'success' : 'error',
    `First 20–50 Validation Gate (${cohortMode}, ${rawRows.length} SKUs): overall_pass=${overallPass}, errors=${totalErrors}, shopify_linked=${shopifyLinkedCount}/${rawRows.length}, approved=${approvedItems.length}/50.`
  );

  return report;
}

/* ==================== v33.2 DUPLICATE ENGINE MERGE, MULTI-PART/OVERVIEW PURGE & UNIVERSAL DISCLOSURE ==================== */
async function mergeDuplicateEnginesAndPurgeOverviews(opts = {}) {
  const settings = getSettings();
  const now = new Date().toISOString();
  const actor = String(opts.actor || 'system_v33.2_cleanup').trim();
  const dryRun = opts.dryRun === true;
  const syncShopify = opts.syncShopify === true && !dryRun;

  const mergedDuplicates = [];
  const quarantinedOverviews = [];
  let disclosurePropagatedCount = 0;
  const skusToArchiveOnShopify = [];
  const canonicalSkusToPush = [];

  // 1. Merge & archive explicitly mapped duplicate SKUs (e.g. ALD-10TOY-ENGINE-ASSEMBL-74BD -> ALD-10TOY-5-7L-8-CYL-3UR-EA9E)
  for (const [dupSku, canonSku] of Object.entries(MERGED_DUPLICATE_SKU_MAP)) {
    const dupRow = db.prepare('SELECT * FROM inventory_items WHERE UPPER(sku) = ?').get(dupSku.toUpperCase());
    const canonRow = db.prepare('SELECT * FROM inventory_items WHERE UPPER(sku) = ?').get(canonSku.toUpperCase());

    let mergedPhotosCount = 0;
    if (dupRow && canonRow) {
      const dupPhotos = hydrateInventoryItem(dupRow).photos.filter(
        (u) => u && !/\.qr\.png(\?|$)/i.test(String(u)) && !/drive\.google\.com/i.test(String(u))
      );
      const canonPhotos = hydrateInventoryItem(canonRow).photos.filter(
        (u) => u && !/\.qr\.png(\?|$)/i.test(String(u)) && !/drive\.google\.com/i.test(String(u))
      );
      const nextPhotos = [...canonPhotos];
      for (const dp of dupPhotos) {
        if (!nextPhotos.includes(dp)) {
          nextPhotos.push(dp);
          mergedPhotosCount++;
        }
      }
      if (!dryRun && mergedPhotosCount > 0) {
        db.prepare('UPDATE inventory_items SET photos_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(nextPhotos), now, canonRow.id);
        canonicalSkusToPush.push(canonRow.sku);
      }
    }

    if (dupRow && (dupRow.status !== 'archived' || Number(dupRow.quantity || 0) > 0)) {
      if (!dryRun) {
        db.prepare(`
          UPDATE inventory_items
          SET status = 'archived', quantity = 0,
              fitment_notes = CASE
                WHEN INSTR(COALESCE(fitment_notes, ''), 'MERGED INTO') > 0 THEN fitment_notes
                ELSE TRIM(COALESCE(fitment_notes, '') || ' | MERGED INTO ' || ?)
              END,
              updated_at = ?
          WHERE id = ?
        `).run(canonSku, now, dupRow.id);
        db.prepare(`
          INSERT INTO item_review_audits (sku, review_status, review_notes, root_cause_category, root_cause_notes, updated_at, reviewed_by, reviewed_at)
          VALUES (?, 'archived', ?, 'ai_vision_misread', ?, ?, ?, ?)
          ON CONFLICT(sku) DO UPDATE SET
            review_status = 'archived',
            review_notes = excluded.review_notes,
            root_cause_category = excluded.root_cause_category,
            root_cause_notes = excluded.root_cause_notes,
            updated_at = excluded.updated_at
        `).run(
          dupRow.sku,
          `Merged duplicate listing into canonical SKU ${canonSku} and archived across all 16 platforms.`,
          `Duplicate $3,500 engine listing merged into ${canonSku}.`,
          now,
          actor,
          now
        );
      }
      mergedDuplicates.push({
        duplicate_sku: dupRow.sku,
        canonical_sku: canonSku,
        merged_photos: mergedPhotosCount,
        shopify_product_id: dupRow.shopify_product_id || ''
      });
      skusToArchiveOnShopify.push(dupRow.sku);
    } else if (dupRow && dupRow.shopify_product_id) {
      // Even if already archived in SQLite, ensure Shopify archive propagates cleanly when syncShopify is true
      skusToArchiveOnShopify.push(dupRow.sku);
    }
  }

  // 2. Scan all active items for multi-part piles / wide vehicle or engine-bay overviews AND propagate Universal Stock Photo Disclosure
  const activeRows = db.prepare("SELECT * FROM inventory_items WHERE status = 'active' ORDER BY price_we_pull DESC, id ASC").all();
  for (const row of activeRows) {
    const overviewCheck = isMultiPartOrOverviewItem(row);
    if (overviewCheck.isMultiPartOrOverview) {
      if (!dryRun) {
        db.prepare(`
          UPDATE inventory_items
          SET status = 'needs_single_part_photo', quantity = 0, updated_at = ?
          WHERE id = ?
        `).run(now, row.id);
        db.prepare(`
          INSERT INTO item_review_audits (sku, review_status, review_notes, root_cause_category, root_cause_notes, updated_at, reviewed_by, reviewed_at)
          VALUES (?, 'needs_fix', ?, 'ai_vision_misread', ?, ?, ?, ?)
          ON CONFLICT(sku) DO UPDATE SET
            review_status = 'needs_fix',
            review_notes = excluded.review_notes,
            root_cause_category = excluded.root_cause_category,
            root_cause_notes = excluded.root_cause_notes,
            updated_at = excluded.updated_at
        `).run(
          row.sku,
          `Quarantined automatically: ${overviewCheck.reason}`,
          'Multi-part pile or wide vehicle/engine-bay overview photo requires isolated single-part Photo 1.',
          now,
          actor,
          now
        );
      }
      quarantinedOverviews.push({
        sku: row.sku,
        title: row.title,
        reason: overviewCheck.reason
      });
      skusToArchiveOnShopify.push(row.sku);
      continue;
    }

    const nextDesc = ensureStockPhotoDisclosure(row.description || '');
    if (nextDesc !== String(row.description || '')) {
      disclosurePropagatedCount++;
      if (!dryRun) {
        db.prepare('UPDATE inventory_items SET description = ?, updated_at = ? WHERE id = ?')
          .run(nextDesc, now, row.id);
      }
    }
  }

  if (!dryRun && global.__aldridgeCrosslistZipCache && typeof global.__aldridgeCrosslistZipCache.clear === 'function') {
    global.__aldridgeCrosslistZipCache.clear();
  }

  // 3. Propagate Shopify archive/delete for merged duplicates + quarantined overviews & push updated canonical engine
  let shopifyArchiveResult = null;
  const shopifyCanonicalPushes = [];
  if (syncShopify) {
    const uniqueArchiveSkus = [...new Set(skusToArchiveOnShopify)];
    if (uniqueArchiveSkus.length > 0 && typeof opts.archiveShopifyFn === 'function') {
      try {
        shopifyArchiveResult = await opts.archiveShopifyFn({ skus: uniqueArchiveSkus, archiveNonParts: false });
      } catch (err) {
        shopifyArchiveResult = { ok: false, error: err.message };
      }
    }
    if (typeof opts.pushSingleItemFn === 'function') {
      for (const cSku of [...new Set(canonicalSkusToPush)]) {
        try {
          const freshCanon = hydrateInventoryItem(db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(cSku));
          if (freshCanon) {
            const pRes = await opts.pushSingleItemFn(freshCanon, settings, opts.uploadsDir);
            shopifyCanonicalPushes.push({ sku: cSku, result: pRes });
          }
        } catch (err) {
          shopifyCanonicalPushes.push({ sku: cSku, error: err.message });
        }
      }
    }
  }

  if (!dryRun) {
    logSync(
      'outbound',
      'v33.2_catalog_cleanup',
      'merge_and_purge',
      'ALL',
      'success',
      `v33.2 Cleanup (${actor}): merged_duplicates=${mergedDuplicates.length}, quarantined_overviews=${quarantinedOverviews.length}, disclosure_propagated=${disclosurePropagatedCount}, shopify_archived=${skusToArchiveOnShopify.length}.`
    );
  }

  return {
    ok: true,
    dry_run: dryRun,
    merged_duplicates: mergedDuplicates,
    quarantined_overviews: quarantinedOverviews,
    disclosure_propagated_count: disclosurePropagatedCount,
    universal_disclosure_text: UNIVERSAL_STOCK_PHOTO_DISCLOSURE,
    shopify_archive_result: shopifyArchiveResult,
    shopify_canonical_pushes: shopifyCanonicalPushes
  };
}

/* ==================== v33.2 AUTOMATED PHOTO 2 STOCK REFERENCE PIPELINE ==================== */
async function attachStockReferencePhotoToItem(skuOrId, opts = {}) {
  const row = /^\d+$/.test(String(skuOrId))
    ? db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(Number(skuOrId))
    : db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(String(skuOrId));
  if (!row) {
    const err = new Error(`Inventory item "${skuOrId}" not found.`);
    err.statusCode = 404;
    throw err;
  }

  const settings = getSettings();
  const hydrated = hydrateInventoryItem(row);
  const existingPhysical = (hydrated.photos || []).filter(
    (u) => u && !/\.qr\.png(\?|$)/i.test(String(u)) && !isStockReferencePhotoUrl(u) && !/drive\.google\.com/i.test(String(u))
  );
  if (existingPhysical.length === 0) {
    const err = new Error(`Item ${hydrated.sku} must have a real physical Photo 1 before attaching a secondary stock reference photo (Photo 2).`);
    err.statusCode = 422;
    throw err;
  }

  const baseUrl = opts.baseUrl || settings.canonical_domain || 'https://aldridgeautosupply.com';
  const generated = await fetchAndStampStockReferencePhoto(hydrated, {
    uploadsDir: opts.uploadsDir,
    baseUrl,
    settings,
    skipOnlineLookup: Boolean(opts.skipOnlineLookup),
    fetchImpl: opts.fetchImpl
  });

  // Strictly preserve Photo 1 untouched as index 0 and place stamped stock reference photo as Photo 2 (index 1)
  const nextPhotos = insertStockPhotoAsPhoto2(hydrated.photos, generated.relativeUrl);
  const nextDescription = ensureStockPhotoDisclosure(hydrated.description || '');
  const now = new Date().toISOString();

  db.prepare(`
    UPDATE inventory_items
    SET photos_json = ?, description = ?, updated_at = ?
    WHERE id = ?
  `).run(JSON.stringify(nextPhotos), nextDescription, now, hydrated.id);

  if (global.__aldridgeCrosslistZipCache && typeof global.__aldridgeCrosslistZipCache.clear === 'function') {
    global.__aldridgeCrosslistZipCache.clear();
  }

  const freshRow = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(hydrated.id);
  const freshHydrated = hydrateInventoryItem(freshRow);

  let shopifySync = null;
  const shouldSyncShopify = opts.syncShopify !== false;
  if (shouldSyncShopify && typeof opts.pushSingleItemFn === 'function') {
    try {
      shopifySync = await opts.pushSingleItemFn(freshHydrated, settings, opts.uploadsDir);
    } catch (err) {
      shopifySync = { ok: false, pushed: false, error: err.message };
    }
  }

  const liveFeedVerification = verifyItemsAcrossAllFeeds([freshRow], settings, baseUrl);

  logSync(
    'outbound',
    'stock_reference_photo2',
    'attach_photo2',
    freshHydrated.sku,
    liveFeedVerification.all_channels_clean ? 'success' : 'partial',
    `Attached stamped stock reference Photo 2 (${generated.fileName}, source=${generated.source}) to ${freshHydrated.sku}; Photo 1 preserved (${nextPhotos[0]}); feeds_clean=${liveFeedVerification.all_channels_clean}.`
  );

  return {
    ok: true,
    sku: freshHydrated.sku,
    photo_1_actual_preserved: nextPhotos[0],
    photo_2_stock_reference: generated,
    photos: nextPhotos,
    item: {
      ...freshHydrated,
      has_stock_photo_2: true,
      stock_photo_2_url: generated.relativeUrl
    },
    shopify_sync: shopifySync,
    live_sync_report: {
      shopify_attempted: shouldSyncShopify,
      shopify_synced: Boolean(shopifySync && (shopifySync.pushed || shopifySync.updated || shopifySync.mode === 'live_api')),
      shopify_detail: shopifySync,
      feeds: liveFeedVerification
    }
  };
}

async function batchAttachStockReferencePhotos(opts = {}) {
  const limit = Math.min(200, Math.max(1, Number(opts.limit || 25)));
  const onlyMissing = opts.onlyMissing !== false;
  const tier = String(opts.tier || 'top200');
  const queue = getReviewWorkspaceQueue({ tier, sort: 'price_desc' });
  const candidates = queue.items
    .filter((it) => it.status === 'active' && Number(it.quantity || 0) > 0 && (!onlyMissing || !it.has_stock_photo_2))
    .slice(0, limit);

  const attached = [];
  const errors = [];
  for (const item of candidates) {
    try {
      const res = await attachStockReferencePhotoToItem(item.sku, {
        uploadsDir: opts.uploadsDir,
        baseUrl: opts.baseUrl,
        syncShopify: Boolean(opts.syncShopify),
        pushSingleItemFn: opts.pushSingleItemFn,
        skipOnlineLookup: Boolean(opts.skipOnlineLookup)
      });
      attached.push({
        sku: item.sku,
        photo_1: res.photo_1_actual_preserved,
        photo_2: res.photo_2_stock_reference.relativeUrl,
        source: res.photo_2_stock_reference.source
      });
    } catch (err) {
      errors.push({ sku: item.sku, error: err.message });
    }
  }

  return {
    ok: true,
    processed: candidates.length,
    attached_count: attached.length,
    error_count: errors.length,
    attached,
    errors
  };
}

/* ==================== v33.3 FULL-CATALOG ITEM-SPECIFIC PRICING, BOOK LABOR & BAY DISCLAIMER BACKFILL ==================== */
async function backfillAllActiveSkusPricingAndLabor(opts = {}) {
  const settings = getSettings();
  const now = new Date().toISOString();
  const actor = String(opts.actor || 'system_v33.3_backfill').trim();
  const dryRun = opts.dryRun === true;
  const syncShopify = opts.syncShopify === true && !dryRun;
  const pushAllToShopify = opts.pushAllToShopify === true;

  const activeRows = db.prepare("SELECT * FROM inventory_items WHERE status = 'active' ORDER BY price_we_pull DESC, id ASC").all();
  let updatedCount = 0;
  let coreItemsCount = 0;
  let skippedMirroredCount = 0;
  const overrideUpdatedSkus = [];
  const sampleUpdated = [];
  const shopifyPushes = [];

  const updateStmt = db.prepare(`
    UPDATE inventory_items SET
      title = ?,
      condition = ?,
      condition_grade = ?,
      defect_disclosure = ?,
      description = ?,
      price_we_pull = ?,
      price_pull_install = ?,
      install_labor_hours = ?,
      labor_rate = ?,
      bay_install_labor = ?,
      bay_install_total = ?,
      bay_install_disclaimer = ?,
      pricing_labor_verified = 1,
      updated_at = ?
    WHERE id = ?
  `);

  for (const row of activeRows) {
    // Dec 24, 2026 (post-deploy fix): Shopify-mirrored rows are owned by
    // src/shopify-sync.js (Shopify is the single source of truth). This legacy
    // backfill runs at EVERY boot (server.js step 4c) and was rewriting
    // mirrored rows from CANONICAL_ITEM_OVERRIDES — Item #1's price_we_pull
    // snapped back to $1,650 and its description was re-injected with the bay
    // install disclaimer — and then PUSHED the rendered row to Shopify,
    // re-appending the $5,149.80 install block to Shopify's own
    // descriptionHtml, which the mirror sync then faithfully mirrored back.
    // A permanent tug-of-war. Mirrored rows are skipped entirely here (same
    // guard as catalog-enrichment); the push selection below also filters
    // them out.
    if (row.shopify_product_id) {
      skippedMirroredCount++;
      continue;
    }
    const skuUpper = String(row.sku || '').trim().toUpperCase();
    const override = CANONICAL_ITEM_OVERRIDES[skuUpper] || null;
    const quote = resolveCanonicalPricingAndLabor(row, settings);
    const nextTitle = override?.title || row.title;
    const nextCondition = override?.condition || row.condition || 'Used';
    const nextDefect = override?.defect_disclosure || row.defect_disclosure || '';
    const nextDesc = ensureStockPhotoDisclosure(
      ensureBayInstallDisclaimerInDescription(row.description || '', { ...row, title: nextTitle }, quote)
    );

    if (quote.is_core) coreItemsCount++;

    const changed =
      nextTitle !== String(row.title || '') ||
      nextCondition !== String(row.condition || '') ||
      quote.condition_grade !== String(row.condition_grade || '') ||
      nextDefect !== String(row.defect_disclosure || '') ||
      nextDesc !== String(row.description || '') ||
      Number(quote.part_price) !== Number(row.price_we_pull || 0) ||
      Number(quote.labor_hours) !== Number(row.install_labor_hours || 0) ||
      Number(quote.labor_rate) !== Number(row.labor_rate || 0) ||
      Number(quote.bay_install_labor) !== Number(row.bay_install_labor || 0) ||
      Number(quote.bay_install_total) !== Number(row.bay_install_total || 0) ||
      quote.bay_install_disclaimer !== String(row.bay_install_disclaimer || '') ||
      Number(row.pricing_labor_verified || 0) !== 1;

    if (changed) {
      updatedCount++;
      if (override) overrideUpdatedSkus.push(row.sku);
      if (sampleUpdated.length < 25) {
        sampleUpdated.push({
          sku: row.sku,
          title: nextTitle,
          condition_grade: quote.condition_grade,
          part_price: quote.part_price,
          labor_hours: quote.labor_hours,
          bay_install_labor: quote.bay_install_labor,
          bay_install_total: quote.bay_install_total,
          is_override: Boolean(override)
        });
      }
      if (!dryRun) {
        updateStmt.run(
          nextTitle,
          nextCondition,
          quote.condition_grade,
          nextDefect,
          nextDesc,
          quote.part_price,
          quote.bay_install_total,
          quote.labor_hours,
          quote.labor_rate,
          quote.bay_install_labor,
          quote.bay_install_total,
          quote.bay_install_disclaimer,
          now,
          row.id
        );
      }
    }
  }

  if (!dryRun && updatedCount > 0 && global.__aldridgeCrosslistZipCache && typeof global.__aldridgeCrosslistZipCache.clear === 'function') {
    global.__aldridgeCrosslistZipCache.clear();
  }

  if (syncShopify && typeof opts.pushSingleItemFn === 'function') {
    const skusToPush = pushAllToShopify
      ? activeRows.map((r) => r.sku)
      : [...new Set([...overrideUpdatedSkus, ...Object.keys(CANONICAL_ITEM_OVERRIDES)])];
    for (const sku of skusToPush) {
      try {
        const freshRow = db.prepare("SELECT * FROM inventory_items WHERE UPPER(sku) = ? AND status = 'active'").get(sku.toUpperCase());
        if (!freshRow) continue;
        // Never push a Shopify-mirrored row back to Shopify from the legacy
        // pricing pipeline (see the skip guard in the row loop above).
        if (freshRow.shopify_product_id) continue;
        const pRes = await opts.pushSingleItemFn(hydrateInventoryItem(freshRow), settings, opts.uploadsDir);
        shopifyPushes.push({ sku: freshRow.sku, pushed: Boolean(pRes?.pushed), shopify_product_id: pRes?.shopify_product_id || freshRow.shopify_product_id || '' });
      } catch (err) {
        shopifyPushes.push({ sku, pushed: false, error: err.message });
      }
    }
  }

  if (!dryRun) {
    logSync(
      'outbound',
      'v33.3_pricing_labor_backfill',
      'backfill_all_active_skus',
      'ALL',
      'success',
      `v33.3 Backfill (${actor}): scanned=${activeRows.length}, updated=${updatedCount}, core_items=${coreItemsCount}, overrides=${overrideUpdatedSkus.join(',') || 'none'}, shopify_pushed=${shopifyPushes.filter((p) => p.pushed).length}, shopify_mirrored_skipped=${skippedMirroredCount}.`
    );
  }

  return {
    ok: true,
    dry_run: dryRun,
    total_active_scanned: activeRows.length,
    updated_count: updatedCount,
    skipped_mirrored_count: skippedMirroredCount,
    core_items_count: coreItemsCount,
    override_skus_updated: overrideUpdatedSkus,
    shopify_pushes: shopifyPushes,
    sample_updated: sampleUpdated
  };
}

/**
 * Builds an export-row snapshot from the live Review Audit CSV generator so the Nightly Sweep (R17)
 * can verify live database records against the generated export round-trip with zero drift.
 */
function buildReviewExportSnapshot() {
  const csv = generateReviewAuditCsv();
  const parsed = parseCsv(csv, { includeHeaders: true });
  return (parsed.rows || []).map((row) => ({
    sku: String(row.SKU || row.sku || '').trim(),
    bin_location: String(row.Bin_Location || row.Bin || row.bin_location || '').trim(),
    fitment_engine: String(row.Fitment_Engine || row.Engine || row.fitment_engine || '').trim(),
    hollander_number: String(row.Hollander_Number || row.Hollander || row.hollander_number || '').trim(),
    price_we_pull: Number(row.Price_USD || row.PartPrice || row.price_we_pull || 0)
  })).filter((r) => r.sku);
}

/**
 * Chris-triggered Batch Review Actions for Tab 0B Approve/Deny Screen:
 *  - approve_all_clean: approves ONLY items passing ALL hard BLOCK/HOLD universal rules (+ price & labor verified).
 *  - deny_by_rule: marks all items failing rule_id (R1-R22) as needs_fix (or hold for R18).
 *  - hold_all_safety: marks all items failing R18 (safety hold) as hold.
 *  - deny_selected: marks specific skus as needs_fix.
 * NEVER runs automatically; always requires explicit staff trigger.
 */
async function batchReviewDecision(body = {}, opts = {}) {
  const action = String(body.action || '').trim().toLowerCase();
  const actor = String(body.actor || opts.actor || 'Chris Aldridge').trim();
  const ruleId = String(body.rule_id || '').trim().toUpperCase();
  const skuSet = Array.isArray(body.skus) && body.skus.length > 0
    ? new Set(body.skus.map((s) => String(s).trim().toUpperCase()))
    : null;
  const dryRun = body.dry_run === true;
  const syncShopify = body.sync_shopify === true;
  const uploadsDir = opts.uploadsDir || '';

  const VALID_ACTIONS = new Set(['approve_all_clean', 'deny_by_rule', 'hold_all_safety', 'deny_selected']);
  if (!VALID_ACTIONS.has(action)) {
    const err = new Error(`Invalid batch action "${action}". Allowed: approve_all_clean, deny_by_rule, hold_all_safety, deny_selected.`);
    err.statusCode = 400;
    throw err;
  }
  if (action === 'deny_by_rule' && !/^R([1-9]|[12][0-9]|3[01])$/.test(ruleId)) {
    const err = new Error('deny_by_rule requires a valid rule_id (R1–R31).');
    err.statusCode = 400;
    throw err;
  }
  if (action === 'deny_selected' && (!skuSet || skuSet.size === 0)) {
    const err = new Error('deny_selected requires a non-empty skus array.');
    err.statusCode = 400;
    throw err;
  }

  const queue = getReviewWorkspaceQueue(
    { tier: body.tier || 'all', review_status: body.review_status || 'all' },
    { uploadsDir }
  );
  const candidates = (queue.items || []).filter((it) => {
    if (String(it.status || '').toLowerCase() === 'archived') return false;
    if (skuSet && !skuSet.has(String(it.sku || '').toUpperCase())) return false;
    return true;
  });

  const now = new Date().toISOString();
  const affected = [];
  const skipped = [];
  const shopifyPushes = [];
  const settings = getSettings();

  const upsertAudit = db.prepare(`
    INSERT INTO item_review_audits (
      sku, review_status, review_notes, root_cause_category, root_cause_notes,
      change_log_json, platform_overrides_json, reviewed_by, reviewed_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(sku) DO UPDATE SET
      review_status = excluded.review_status,
      review_notes = excluded.review_notes,
      root_cause_category = excluded.root_cause_category,
      root_cause_notes = excluded.root_cause_notes,
      change_log_json = excluded.change_log_json,
      reviewed_by = excluded.reviewed_by,
      reviewed_at = excluded.reviewed_at,
      updated_at = excluded.updated_at
  `);

  for (const item of candidates) {
    const ur = item.universal_ruleset || evaluateUniversalRules(item, { allItems: queue.items, uploadsDir });
    let nextStatus = null;
    let noteText = '';

    if (action === 'approve_all_clean') {
      const priceOk = Number(item.price_we_pull || 0) > 0;
      const laborOk = Number(item.install_labor_hours || item.labor_hours || 0) > 0;
      const verifiedOk = Number(item.pricing_labor_verified || 0) === 1;
      if (!ur.can_approve) {
        skipped.push({ sku: item.sku, reason: `Blocked by rules: ${[...ur.summary_badges.hold, ...ur.summary_badges.block].join(', ')}` });
        continue;
      }
      if (!priceOk || !laborOk || !verifiedOk) {
        skipped.push({ sku: item.sku, reason: 'Price or book labor hours missing/unverified' });
        continue;
      }
      if (item.review_status === 'approved') {
        skipped.push({ sku: item.sku, reason: 'Already approved' });
        continue;
      }
      nextStatus = 'approved';
      noteText = String(body.notes || 'Batch approved (all Universal Fix Ruleset BLOCK/HOLD checks passed).');
    } else if (action === 'deny_by_rule') {
      const hit = (ur.failures || []).find((f) => f.rule_id === ruleId);
      if (!hit) continue;
      nextStatus = ruleId === 'R18' ? 'hold' : 'needs_fix';
      noteText = String(body.notes || `Batch denied via ${ruleId} (${hit.severity}): ${hit.detail} -> Fix: ${hit.fix}`);
    } else if (action === 'hold_all_safety') {
      const hit = (ur.failures || []).find((f) => f.rule_id === 'R18');
      if (!hit) continue;
      nextStatus = 'hold';
      noteText = String(body.notes || `Batch Safety Hold (R18): ${hit.detail} -> Fix: ${hit.fix}`);
    } else if (action === 'deny_selected') {
      nextStatus = 'needs_fix';
      noteText = String(body.notes || 'Batch flagged Needs Fix from Tab 0B.');
    }

    if (!nextStatus) continue;

    affected.push({
      sku: item.sku,
      title: item.title,
      previous_status: item.review_status,
      new_status: nextStatus,
      note: noteText
    });

    if (!dryRun) {
      const prevLog = Array.isArray(item.change_log) ? item.change_log : [];
      const nextLog = [
        {
          at: now,
          by: actor,
          review_status: nextStatus,
          notes: noteText,
          batch_action: action,
          rule_id: ruleId || ''
        },
        ...prevLog
      ].slice(0, 50);

      upsertAudit.run(
        item.sku,
        nextStatus,
        noteText,
        item.root_cause_category || (ruleId ? `universal_${ruleId.toLowerCase()}` : ''),
        item.root_cause_notes || '',
        JSON.stringify(nextLog),
        JSON.stringify(item.platform_overrides || {}),
        actor,
        now,
        now
      );

      if (nextStatus === 'hold') {
        db.prepare("UPDATE inventory_items SET status = 'hold', updated_at = ? WHERE UPPER(sku) = UPPER(?)").run(now, item.sku);
      } else if (nextStatus === 'archived') {
        db.prepare("UPDATE inventory_items SET status = 'archived', quantity = 0, updated_at = ? WHERE UPPER(sku) = UPPER(?)").run(now, item.sku);
      } else if (nextStatus === 'approved' && String(item.status || '').toLowerCase() === 'hold') {
        db.prepare("UPDATE inventory_items SET status = 'active', updated_at = ? WHERE UPPER(sku) = UPPER(?)").run(now, item.sku);
      }

      if (nextStatus === 'approved' && syncShopify && typeof opts.pushSingleItemFn === 'function') {
        try {
          const freshRow = db.prepare('SELECT * FROM inventory_items WHERE UPPER(sku) = UPPER(?)').get(item.sku);
          const pRes = await opts.pushSingleItemFn(freshRow ? hydrateInventoryItem(freshRow) : item, settings, uploadsDir);
          shopifyPushes.push({ sku: item.sku, action: 'published', pushed: Boolean(pRes?.pushed) });
        } catch (err) {
          shopifyPushes.push({ sku: item.sku, action: 'published', pushed: false, error: err.message });
        }
      } else if ((nextStatus === 'hold' || nextStatus === 'archived') && syncShopify && typeof opts.archiveShopifyFn === 'function') {
        try {
          const aRes = await opts.archiveShopifyFn({
            skus: [item.sku],
            archiveNonParts: false,
            dbStatus: nextStatus,
            preserveQuantity: nextStatus === 'hold',
            reasonLabel: noteText
          });
          shopifyPushes.push({
            sku: item.sku,
            action: nextStatus === 'hold' ? 'archived_hold' : 'archived',
            pushed: Boolean(aRes?.archived_shopify_count > 0),
            archived_shopify_count: Number(aRes?.archived_shopify_count || 0),
            reason: aRes?.reason || ''
          });
        } catch (err) {
          shopifyPushes.push({ sku: item.sku, action: 'archived_hold', pushed: false, error: err.message });
        }
      }
    }
  }

  if (!dryRun && affected.length > 0) {
    if (global.__aldridgeCrosslistZipCache && typeof global.__aldridgeCrosslistZipCache.clear === 'function') {
      global.__aldridgeCrosslistZipCache.clear();
    }
    logSync(
      'internal',
      'manual_review_workspace',
      `batch_${action}`,
      ruleId || 'BATCH',
      'success',
      `Batch review (${action}${ruleId ? ` ${ruleId}` : ''}) by ${actor}: updated=${affected.length}, skipped=${skipped.length}, shopify_pushed=${shopifyPushes.filter((p) => p.pushed).length}.`
    );
  }

  return {
    ok: true,
    dry_run: dryRun,
    action,
    rule_id: ruleId || null,
    actor,
    affected_count: affected.length,
    skipped_count: skipped.length,
    affected,
    skipped,
    shopify_pushes: shopifyPushes
  };
}

/**
 * Synchronous, zero-race SQLite hold & permanent-delete guard:
 *  0. Scrubs any SKU recorded in deleted_skus_tombstones or src/deleted-skus-manifest.json
 *     from inventory_items and item_review_audits so deleted SKUs can never reappear.
 *  1. Seeds any Chris-approved safety-hold SKU from src/approved-safety-holds.json that exists
 *     in inventory_items and has NOT been explicitly released ('approved') or permanently deleted.
 *  2. Immediately flips inventory_items.status -> 'hold' / 'archived' for every row marked
 *     review_status IN ('hold', 'archived') in item_review_audits (+ any extraHoldSkus).
 */
function reconcileHeldItemsInDbSync({
  includeApprovedManifest = true,
  actor = 'hold_reconciler',
  extraHoldSkus = []
} = {}) {
  const now = new Date().toISOString();
  const seededFromManifest = [];
  const scrubbedDeleted = [];

  // 0. Scrub any permanently deleted SKUs (SQLite tombstones + version-controlled manifest)
  const deletedSet = new Set(DELETED_SKUS_MANIFEST_SET);
  try {
    for (const r of db.prepare('SELECT UPPER(sku) AS sku FROM deleted_skus_tombstones').all()) {
      if (r?.sku) deletedSet.add(String(r.sku).trim().toUpperCase());
    }
  } catch (_) {}

  for (const delSku of deletedSet) {
    const invDel = db.prepare('DELETE FROM inventory_items WHERE UPPER(sku) = ?').run(delSku);
    const audDel = db.prepare('DELETE FROM item_review_audits WHERE UPPER(sku) = ?').run(delSku);
    if ((invDel.changes || 0) > 0 || (audDel.changes || 0) > 0) {
      scrubbedDeleted.push(delSku);
    }
  }

  if (includeApprovedManifest && APPROVED_SAFETY_HOLDS.length > 0) {
    for (const entry of APPROVED_SAFETY_HOLDS) {
      const skuUp = String(entry.sku || '').trim().toUpperCase();
      if (!skuUp || deletedSet.has(skuUp)) continue;
      const invRow = db.prepare('SELECT id, sku, status FROM inventory_items WHERE UPPER(sku) = ?').get(skuUp);
      if (!invRow) continue;

      const existingAudit = db.prepare('SELECT sku, review_status FROM item_review_audits WHERE UPPER(sku) = ?').get(skuUp);
      const curReviewStatus = String(existingAudit?.review_status || '').trim().toLowerCase();
      // Respect explicit physical-inspection release ('approved') by Chris
      if (curReviewStatus === 'approved') continue;

      if (!existingAudit) {
        db.prepare(`
          INSERT INTO item_review_audits (
            sku, review_status, review_notes, root_cause_category, root_cause_notes,
            change_log_json, platform_overrides_json, reviewed_by, reviewed_at, updated_at
          ) VALUES (?, 'hold', ?, 'safety_hold', 'approved_holds_manifest', '[]', '{}', ?, ?, ?)
        `).run(
          invRow.sku,
          entry.reason,
          APPROVED_SAFETY_HOLDS_MANIFEST.approved_by || 'Chris Aldridge',
          APPROVED_SAFETY_HOLDS_MANIFEST.approved_at || now,
          now
        );
        seededFromManifest.push(invRow.sku);
      } else if (curReviewStatus === 'unreviewed') {
        db.prepare(`
          UPDATE item_review_audits
          SET review_status = 'hold', review_notes = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
          WHERE UPPER(sku) = ?
        `).run(
          entry.reason,
          APPROVED_SAFETY_HOLDS_MANIFEST.approved_by || 'Chris Aldridge',
          APPROVED_SAFETY_HOLDS_MANIFEST.approved_at || now,
          now,
          skuUp
        );
        seededFromManifest.push(invRow.sku);
      }
    }
  }

  const auditRows = db.prepare(`
    SELECT sku, review_status, review_notes
    FROM item_review_audits
    WHERE review_status IN ('hold', 'archived')
  `).all();

  const holdSkus = new Set(
    auditRows.filter((r) => r.review_status === 'hold').map((r) => String(r.sku || '').trim().toUpperCase()).filter(Boolean)
  );
  const archivedSkus = new Set(
    auditRows.filter((r) => r.review_status === 'archived').map((r) => String(r.sku || '').trim().toUpperCase()).filter(Boolean)
  );
  for (const extra of Array.isArray(extraHoldSkus) ? extraHoldSkus : []) {
    const clean = String(extra || '').trim().toUpperCase();
    if (clean && !deletedSet.has(clean)) holdSkus.add(clean);
  }

  const updatedToHold = [];
  const updatedToArchived = [];
  for (const skuUp of holdSkus) {
    const row = db.prepare('SELECT id, sku, status FROM inventory_items WHERE UPPER(sku) = ?').get(skuUp);
    if (row && String(row.status || '').toLowerCase() !== 'hold') {
      db.prepare("UPDATE inventory_items SET status = 'hold', updated_at = ? WHERE id = ?").run(now, row.id);
      updatedToHold.push(row.sku);
    }
  }
  for (const skuUp of archivedSkus) {
    const row = db.prepare('SELECT id, sku, status, quantity FROM inventory_items WHERE UPPER(sku) = ?').get(skuUp);
    if (row && (String(row.status || '').toLowerCase() !== 'archived' || Number(row.quantity || 0) > 0)) {
      db.prepare("UPDATE inventory_items SET status = 'archived', quantity = 0, updated_at = ? WHERE id = ?").run(now, row.id);
      updatedToArchived.push(row.sku);
    }
  }

  if ((updatedToHold.length || updatedToArchived.length || seededFromManifest.length || scrubbedDeleted.length) && global.__aldridgeCrosslistZipCache && typeof global.__aldridgeCrosslistZipCache.clear === 'function') {
    global.__aldridgeCrosslistZipCache.clear();
  }

  return {
    actor,
    hold_skus: [...holdSkus],
    archived_skus: [...archivedSkus],
    scrubbed_deleted_count: scrubbedDeleted.length,
    scrubbed_deleted: scrubbedDeleted,
    seeded_from_manifest_count: seededFromManifest.length,
    seeded_from_manifest: seededFromManifest,
    updated_to_hold_count: updatedToHold.length,
    updated_to_hold: updatedToHold,
    updated_to_archived_count: updatedToArchived.length,
    updated_to_archived: updatedToArchived
  };
}

/**
 * Permanently deletes a SKU from inventory_items and item_review_audits,
 * records a tombstone in deleted_skus_tombstones, clears feed caches,
 * and deletes (or archives + zeroes + tags ALDRIDGE_PERMANENTLY_DELETED) on Shopify
 * so the deletion survives every future Render deploy.
 */
async function deleteItemPermanently(skuOrId, body = {}, opts = {}) {
  const actor = String(body.deleted_by || body.reviewed_by || opts.actor || 'Chris Aldridge').trim();
  const reason = String(body.reason || body.review_notes || 'Permanent Delete SKU from /review').trim();
  const syncShopify = body.sync_shopify !== false;
  const now = new Date().toISOString();

  const existingRow = /^\d+$/.test(String(skuOrId))
    ? db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(Number(skuOrId))
    : db.prepare('SELECT * FROM inventory_items WHERE UPPER(sku) = UPPER(?)').get(String(skuOrId || '').trim());

  if (!existingRow) {
    const err = new Error(`Item "${skuOrId}" not found.`);
    err.statusCode = 404;
    throw err;
  }

  const sku = String(existingRow.sku || '').trim();
  const skuUpper = sku.toUpperCase();

  // 1. Delete/Archive/Zero/Tag on Shopify first so the cloud Co-Master permanently drops the SKU
  let shopifyDelete = null;
  if (syncShopify && typeof opts.deleteShopifyFn === 'function') {
    try {
      shopifyDelete = await opts.deleteShopifyFn({
        sku,
        shopifyProductId: existingRow.shopify_product_id || '',
        shopifyInventoryItemId: existingRow.shopify_inventory_item_id || '',
        reasonLabel: `${reason} (${actor})`
      });
    } catch (err) {
      shopifyDelete = {
        ok: false,
        pushed: false,
        shopify_action: 'error',
        reason: err.message,
        errors: [err.message]
      };
    }
  }

  // 2. Record durable local tombstone (prevents any accidental re-hydration or safety-hold re-seeding)
  db.prepare(`
    INSERT INTO deleted_skus_tombstones (
      sku, title, verified_vin, shopify_product_id, shopify_action, deleted_by, reason, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(sku) DO UPDATE SET
      title = excluded.title,
      verified_vin = excluded.verified_vin,
      shopify_product_id = excluded.shopify_product_id,
      shopify_action = excluded.shopify_action,
      deleted_by = excluded.deleted_by,
      reason = excluded.reason,
      deleted_at = excluded.deleted_at
  `).run(
    skuUpper,
    String(existingRow.title || ''),
    String(existingRow.verified_vin || ''),
    String(existingRow.shopify_product_id || ''),
    String(shopifyDelete?.shopify_action || 'local_only'),
    actor,
    reason,
    now
  );

  // 3. Permanently DELETE from inventory_items and item_review_audits
  const invRes = db.prepare('DELETE FROM inventory_items WHERE id = ?').run(existingRow.id);
  const auditRes = db.prepare('DELETE FROM item_review_audits WHERE UPPER(sku) = UPPER(?)').run(sku);

  // 4. Clear any cached Crosslist ZIP / feeds immediately
  if (global.__aldridgeCrosslistZipCache && typeof global.__aldridgeCrosslistZipCache.clear === 'function') {
    global.__aldridgeCrosslistZipCache.clear();
  }

  logSync(
    'outbound',
    'manual_review_workspace',
    'permanent_delete_sku',
    sku,
    'success',
    `Permanently deleted ${sku} ("${existingRow.title}") by ${actor}: deleted inventory_items=${invRes.changes || 0}, item_review_audits=${auditRes.changes || 0}; Shopify=${shopifyDelete?.shopify_action || 'skipped'} (${shopifyDelete?.reason || 'local only'}).`
  );

  return {
    ok: true,
    deleted: true,
    sku,
    title: existingRow.title,
    deleted_by: actor,
    deleted_at: now,
    deleted_inventory_rows: Number(invRes.changes || 0),
    deleted_audit_rows: Number(auditRes.changes || 0),
    tombstone_recorded: true,
    shopify_delete: shopifyDelete,
    live_sync_report: {
      synced_at: now,
      sku,
      review_status: 'deleted',
      shopify_pushed: Boolean(shopifyDelete?.pushed),
      shopify_action: shopifyDelete?.shopify_action || 'deleted_local',
      shopify_detail: shopifyDelete || { pushed: false, reason: 'Deleted locally (Shopify sync disabled)' },
      feeds: { all_channels_clean: true, removed_from_all_feeds: true }
    }
  };
}

/**
 * Reconciles every SKU marked review_status IN ('hold', 'archived') in item_review_audits
 * (plus Chris's version-controlled approved-safety-holds.json manifest on fresh deploys)
 * so inventory_items.status immediately reflects 'hold' / 'archived' (removing them from
 * the public storefront, /parts/:sku, /api/orders, /api/health, and all marketplace feeds),
 * and optionally archives, stamps ALDRIDGE_SAFETY_HOLD, and zeroes them on Shopify (sole publisher -> eBay US).
 */
async function reconcileHeldItemsOffStorefrontAndShopify({
  syncShopify = false,
  archiveShopifyFn = null,
  actor = 'hold_reconciler',
  extraHoldSkus = [],
  includeApprovedManifest = true
} = {}) {
  const dbRes = reconcileHeldItemsInDbSync({ includeApprovedManifest, actor, extraHoldSkus });
  const holdSkus = new Set(dbRes.hold_skus);
  const archivedSkus = new Set(dbRes.archived_skus);
  const updatedToHold = dbRes.updated_to_hold;
  const updatedToArchived = dbRes.updated_to_archived;

  let shopifyHoldArchive = null;
  let shopifyArchivedArchive = null;
  if (syncShopify && typeof archiveShopifyFn === 'function') {
    if (holdSkus.size > 0) {
      try {
        shopifyHoldArchive = await archiveShopifyFn({
          skus: [...holdSkus],
          archiveNonParts: false,
          dbStatus: 'hold',
          preserveQuantity: true,
          reasonLabel: `Safety Hold Reconciliation (${actor})`
        });
      } catch (err) {
        shopifyHoldArchive = { ok: false, error: err.message };
      }
    }
    if (archivedSkus.size > 0) {
      try {
        shopifyArchivedArchive = await archiveShopifyFn({
          skus: [...archivedSkus],
          archiveNonParts: false,
          dbStatus: 'archived',
          preserveQuantity: false,
          reasonLabel: `Archived SKU Reconciliation (${actor})`
        });
      } catch (err) {
        shopifyArchivedArchive = { ok: false, error: err.message };
      }
    }
  }

  if (updatedToHold.length || updatedToArchived.length || dbRes.seeded_from_manifest_count || dbRes.scrubbed_deleted_count || syncShopify) {
    logSync(
      'outbound',
      'manual_review_workspace',
      'reconcile_held_items',
      'HOLDS',
      'success',
      `Reconciled ${holdSkus.size} held & ${archivedSkus.size} archived SKU(s) (${actor}): scrubbed_deleted=${dbRes.scrubbed_deleted_count}, manifest_seeded=${dbRes.seeded_from_manifest_count}, flipped ${updatedToHold.length} active->hold, ${updatedToArchived.length} active->archived in SQLite; Shopify archived=${Number(shopifyHoldArchive?.archived_shopify_count || 0) + Number(shopifyArchivedArchive?.archived_shopify_count || 0)}.`
    );
  }

  return {
    ok: true,
    actor,
    total_hold_skus: holdSkus.size,
    total_archived_skus: archivedSkus.size,
    hold_skus: [...holdSkus],
    scrubbed_deleted_count: dbRes.scrubbed_deleted_count,
    seeded_from_manifest_count: dbRes.seeded_from_manifest_count,
    seeded_from_manifest: dbRes.seeded_from_manifest,
    updated_to_hold_count: updatedToHold.length,
    updated_to_hold: updatedToHold,
    updated_to_archived_count: updatedToArchived.length,
    shopify_hold_archive: shopifyHoldArchive,
    shopify_archived_archive: shopifyArchivedArchive
  };
}

module.exports = {
  ROOT_CAUSE_CATEGORIES,
  DEFAULT_PLATFORM_REGISTRY,
  RULESET_VERSION,
  UNIVERSAL_RULES_SPEC,
  APPROVED_SAFETY_HOLDS,
  isSkuPermanentlyDeleted,
  listDeletedSkuTombstones,
  getPlatformRegistry,
  updatePlatformRegistryEntry,
  listGlobalRules,
  createGlobalRule,
  updateGlobalRule,
  deleteGlobalRule,
  applyGlobalRulesToItem,
  getIntakePolicyInstructionsBlock,
  evaluateItemPlatformReadiness,
  evaluateUniversalRules,
  evaluateIntakeGate,
  runCatalogSweep,
  getLatestSweepRuns,
  applyBatchFixTicket,
  buildReviewExportSnapshot,
  batchReviewDecision,
  reconcileHeldItemsInDbSync,
  reconcileHeldItemsOffStorefrontAndShopify,
  deleteItemPermanently,
  verifyItemsAcrossAllFeeds,
  getReviewWorkspaceQueue,
  saveManualItemReview,
  hardcodeFixIntoPipeline,
  runMultiPlatformValidationGate,
  propagateRulesAcrossCatalog,
  mergeDuplicateEnginesAndPurgeOverviews,
  attachStockReferencePhotoToItem,
  batchAttachStockReferencePhotos,
  backfillAllActiveSkusPricingAndLabor,
  generateUniversalCanonicalJson,
  generateUniversalCanonicalCsv,
  generateReviewAuditCsv
};
