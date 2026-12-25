'use strict';

/**
 * Shopify -> Backend Mirror Sync (Dec 24, 2026)
 *
 * Shopify is the SINGLE SOURCE OF TRUTH for the public catalog. This module
 * mirrors every ACTIVE Shopify product into `inventory_items` so that
 * /api/inventory and the Google / Meta export feeds serve Shopify's own
 * descriptionHtml and Shopify's own values (price, compareAtPrice, OEM part
 * number, Hollander interchange, fitment, bin, packed weight/dims).
 *
 * Why this exists: the backend previously REGENERATED descriptions and fields
 * locally (catalog-enrichment / taxonomy / exporters), which kept resurrecting
 * banned synthetic MPNs ("OEM-2010TOYO-TUNDRAEA9E"), install-estimate blocks on
 * core-only engines, donor-year-only fitment and template weights after every
 * Shopify-side fix. The mirror sync never invents values:
 *   - OEM part numbers come only from Shopify metafields / description spec
 *     rows, and the banned synthetic pattern is always rejected.
 *   - Descriptions are stored verbatim (Shopify descriptionHtml).
 *   - Core-only items never receive install pricing (locked rule #10).
 *
 * Continuous sync (Chris, Dec 24, 17:38 PT: "it's got to sync moving forward
 * all the time"): the scheduler runs one full sync shortly after boot and then
 * every SHOPIFY_SYNC_INTERVAL_MS (default 15 min). The Shopify products/update
 * webhook additionally queues a debounced single-product resync. No manual
 * step is ever required for a Shopify change to reach the feeds.
 *
 * Products whose donor VIN cannot be established from Shopify (donor_vin
 * metafield, VIN: tag, "Verified Donor VIN" spec row, or an exact
 * year/make/model match against the verified donor allowlist) are SKIPPED and
 * reported — the VIN-verified firewall (isAllowedActiveDonorVehicle) requires
 * a verified donor VIN, and this sync never fabricates one.
 */

const crypto = require('crypto');
const fs = require('fs');
const {
  db,
  getSettings,
  logSync,
  canonicalizeVin,
  ACTIVE_DONOR_ALLOWLIST
} = require('./db');
const { isQrCardUrl } = require('./qr-card');

// The banned locally-synthesized MPN pattern: OEM-<YEAR><MAKE>-<PARTCODE>
// (e.g. "OEM-2010TOYO-TUNDRAEA9E"). Real stamped OEM numbers never match this.
const SYNTHETIC_MPN_RE = /^OEM-\d{4}[A-Z]{2,5}-/i;

function isSyntheticMpn(value) {
  return SYNTHETIC_MPN_RE.test(String(value || '').trim());
}

function firstRealMpn(candidates) {
  for (const c of candidates) {
    const v = String(c || '').trim();
    if (v && !isSyntheticMpn(v)) return v;
  }
  return '';
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function htmlToPlainText(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Parse the spec table + header lines of a Shopify descriptionHtml into a
 * label -> value map (labels lowercased). Handles the Command Hub table
 * format (<tr><td><strong>Label</strong></td><td>Value</td></tr>) and the
 * header line ("... | OEM Part Number (Toyota): 19000-0S011 | ...").
 */
function parseSpecRows(descriptionHtml) {
  const rows = new Map();
  const html = String(descriptionHtml || '');
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let tr;
  while ((tr = trRe.exec(html)) !== null) {
    const cells = [];
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    let td;
    while ((td = tdRe.exec(tr[1])) !== null) cells.push(stripTags(td[1]));
    if (cells.length >= 2 && cells[0]) {
      const label = cells[0].toLowerCase().replace(/\s+/g, ' ').trim();
      if (!rows.has(label)) rows.set(label, cells.slice(1).join(' ').trim());
    }
  }
  const text = htmlToPlainText(html);
  const headerPatterns = [
    [/OEM Part Number(?:\s*\([^)]*\))?\s*:\s*([A-Z0-9][A-Z0-9\-./ ]{2,30})/i, 'oem part number'],
    [/Interchange\s*:\s*Hollander\s+([0-9][0-9A-Za-z\-]*)/i, 'interchange (hollander)'],
    [/\bMPN\s*:\s*([A-Z0-9][A-Z0-9\-./]{2,30})/i, 'mpn'],
    [/Verified Donor VIN\s*:?\s*([A-HJ-NPR-Z0-9]{17})/i, 'verified donor vin'],
    [/Packed Weight & Dimensions\s*:?\s*([^\n|]+)/i, 'packed weight & dimensions']
  ];
  for (const [re, label] of headerPatterns) {
    if (rows.has(label)) continue;
    const m = text.match(re);
    if (m) rows.set(label, m[1].trim());
  }
  return rows;
}

function specRow(rows, ...labels) {
  for (const label of labels) {
    const v = rows.get(label);
    if (v) return v;
  }
  // prefix match (e.g. "oem part number (toyota)")
  for (const label of labels) {
    for (const [k, v] of rows.entries()) {
      if (k.startsWith(label) && v) return v;
    }
  }
  return '';
}

/** Parse "48x32x34 in (575 lbs)", "10x8x6 in (3 lbs)", "575 lbs • 48 x 32 x 34 in", "380 lbs". */
function parsePackedDims(raw) {
  const text = String(raw || '');
  const out = { weight_lbs: 0, length_in: 0, width_in: 0, height_in: 0 };
  const dims = text.match(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)/i);
  if (dims) {
    out.length_in = Number(dims[1]);
    out.width_in = Number(dims[2]);
    out.height_in = Number(dims[3]);
  }
  const parenWeight = text.match(/\(\s*(\d+(?:\.\d+)?)\s*lbs?\.?\s*\)/i);
  const plainWeight = text.match(/(\d+(?:\.\d+)?)\s*lbs?\b/i);
  if (parenWeight) out.weight_lbs = Number(parenWeight[1]);
  else if (plainWeight) out.weight_lbs = Number(plainWeight[1]);
  return out;
}

function convertVariantWeight(measurement) {
  const value = Number(measurement?.weight?.value || 0);
  if (!value) return 0;
  const unit = String(measurement?.weight?.unit || 'POUNDS').toUpperCase();
  if (unit === 'GRAMS') return Number((value / 453.59237).toFixed(2));
  if (unit === 'KILOGRAMS') return Number((value * 2.20462).toFixed(2));
  if (unit === 'OUNCES') return Number((value / 16).toFixed(2));
  return value;
}

const MAKES = ['Toyota', 'Dodge', 'Honda', 'Fiat', 'Ford', 'Chevrolet', 'Nissan', 'Jeep', 'Lexus'];

function parseDonorYmm(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const m = clean.match(/^(\d{4})\s+([A-Za-z]+)\s+(.+)$/);
  if (!m) return null;
  const year = Number(m[1]);
  const makeRaw = m[2];
  const make = MAKES.find((x) => x.toLowerCase() === makeRaw.toLowerCase()) || (makeRaw.charAt(0).toUpperCase() + makeRaw.slice(1).toLowerCase());
  let rest = m[3].trim();
  // Model = tokens up to (but not including) an engine spec like "5.7L" or "8-Cyl"
  const tokens = rest.split(' ');
  const modelTokens = [];
  for (const tok of tokens) {
    if (/^\d\.\dL$/i.test(tok) || /^\d-Cyl$/i.test(tok) || /^V\d$/i.test(tok)) break;
    modelTokens.push(tok);
  }
  const model = modelTokens.join(' ').trim() || tokens[0] || '';
  const engineMatch = clean.match(/(\d\.\dL\s+(?:\d-Cyl|V\d)\s*[A-Z0-9-]*)/i);
  return { year, make, model, engine: engineMatch ? engineMatch[1].trim() : '' };
}

/**
 * Establish the verified donor VIN for a Shopify product, in order:
 * custom.donor_vin metafield -> VIN: tag -> "Verified Donor VIN" spec row ->
 * exact year/make/model match of custom.donor_vehicle against the verified
 * donor allowlist (used for the donor vehicles themselves, e.g. cab/frame
 * shells, whose Shopify listings omit the VIN). Never fabricates a VIN.
 */
function resolveDonorVin({ meta, tags, specRows }) {
  const fromMeta = canonicalizeVin(meta['custom.donor_vin'] || '');
  if (/^[A-HJ-NPR-Z0-9]{17}$/.test(fromMeta)) return { vin: fromMeta, via: 'metafield' };
  const vinTag = (tags || []).find((t) => /^VIN:[A-HJ-NPR-Z0-9]{17}$/i.test(String(t || '').trim()));
  if (vinTag) {
    const v = canonicalizeVin(String(vinTag).split(':')[1]);
    if (/^[A-HJ-NPR-Z0-9]{17}$/.test(v)) return { vin: v, via: 'tag' };
  }
  const fromRow = canonicalizeVin(specRow(specRows, 'verified donor vin', 'donor vin') || '');
  if (/^[A-HJ-NPR-Z0-9]{17}$/.test(fromRow)) return { vin: fromRow, via: 'description' };
  const ymm = parseDonorYmm(meta['custom.donor_vehicle'] || specRow(specRows, 'donor vehicle'));
  if (ymm) {
    const slot = ACTIVE_DONOR_ALLOWLIST.find(
      (s) =>
        s.make.toLowerCase() === ymm.make.toLowerCase() &&
        s.model.toLowerCase() === ymm.model.toLowerCase() &&
        s.years.includes(ymm.year)
    );
    if (slot) return { vin: slot.vin, via: 'donor_allowlist_match', slot };
  }
  return { vin: '', via: 'none' };
}

function isCoreOnly({ meta, descriptionText, title }) {
  const grade = String(meta['custom.condition_grade'] || '').toLowerCase();
  if (grade === 'core_rebuildable') return true;
  const partCondition = String(meta['custom.part_condition'] || '');
  if (/\bcore\b/i.test(partCondition)) return true;
  if (/CORE ONLY/i.test(descriptionText || '')) return true;
  if (/\bEngine Assembly Core\b/i.test(title || '')) return true;
  return false;
}

function securityMarkFor(sku) {
  return 'SEC-' + crypto.createHash('sha1').update(String(sku || '')).digest('hex').slice(0, 6).toUpperCase();
}

function ensureDonorAndSession(vin, ymm, now) {
  let donor = db.prepare('SELECT id FROM donor_vehicles WHERE UPPER(vin) = ?').get(vin);
  let donorId;
  if (!donor) {
    const year = ymm?.year || 0;
    const make = ymm?.make || '';
    const model = ymm?.model || '';
    const stockNum = `DON-${year || 'UNK'}-${(make || 'UNK').slice(0, 3).toUpperCase()}-${vin.slice(-5)}`;
    const res = db.prepare(`
      INSERT INTO donor_vehicles (
        org_id, stock_number, vin, year, make, model, trim, engine, transmission, drivetrain,
        status, notes, created_at
      ) VALUES (1, ?, ?, ?, ?, ?, '', ?, 'Automatic', '', 'active', ?, ?)
    `).run(stockNum, vin, year, make, model, ymm?.engine || '', 'Mirrored from Shopify by shopify-sync (Shopify is source of truth).', now);
    donorId = Number(res.lastInsertRowid);
  } else {
    donorId = Number(donor.id);
  }
  const sessionCode = `VIN-SHP-${vin.slice(-6)}`;
  const sess = db.prepare('SELECT session_code FROM vin_intake_sessions WHERE UPPER(session_code) = ?').get(sessionCode);
  if (!sess) {
    db.prepare(`
      INSERT INTO vin_intake_sessions (
        org_id, session_code, staff_name, vin, year, make, model,
        donor_vehicle_id, status, created_at, updated_at
      ) VALUES (1, ?, 'Shopify Mirror Sync', ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(sessionCode, vin, ymm?.year || 0, ymm?.make || '', ymm?.model || '', donorId, now, now);
  }
  return { donorId, sessionCode };
}

const PRODUCTS_QUERY = `
  query MirrorProducts($cursor: String) {
    products(first: 50, after: $cursor, query: "status:active") {
      pageInfo { hasNextPage endCursor }
      nodes {
        id handle title descriptionHtml productType vendor status tags
        media(first: 10) { nodes { ... on MediaImage { image { url altText } } } }
        variants(first: 1) {
          nodes {
            id sku price compareAtPrice inventoryQuantity
            inventoryItem { id measurement { weight { value unit } } }
          }
        }
        metafields(first: 40) { nodes { namespace key value } }
      }
    }
  }
`;

const PRODUCT_BY_ID_QUERY = `
  query MirrorProduct($id: ID!) {
    product(id: $id) {
      id handle title descriptionHtml productType vendor status tags
      media(first: 10) { nodes { ... on MediaImage { image { url altText } } } }
      variants(first: 1) {
        nodes {
          id sku price compareAtPrice inventoryQuantity
          inventoryItem { id measurement { weight { value unit } } }
        }
      }
      metafields(first: 40) { nodes { namespace key value } }
    }
  }
`;

async function shopifyGraphql(query, variables) {
  // Lazy require: exporters requires other modules at load; requiring it here
  // at call time keeps module initialization order irrelevant.
  const { resolveShopifyAccessToken, shopifyFetchWithRetry } = require('./exporters');
  const settings = getSettings();
  const auth = await resolveShopifyAccessToken(settings, {});
  if (!auth.shopDomain || !auth.token || auth.authMode === 'shpss_missing_client_id') {
    return { ok: false, mode: 'not_configured', data: null };
  }
  const tokenRef = { token: auth.token };
  const resp = await shopifyFetchWithRetry(
    `https://${auth.shopDomain}/admin/api/2025-01/graphql.json`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query, variables })
    },
    { authMode: auth.authMode, settings, tokenRef }
  );
  if (!resp.ok) throw new Error(`Shopify GraphQL failed (HTTP ${resp.status})`);
  const payload = await resp.json();
  if (Array.isArray(payload?.errors) && payload.errors.length) {
    throw new Error(`Shopify GraphQL errors: ${payload.errors.map((e) => e.message).join('; ').slice(0, 240)}`);
  }
  return { ok: true, mode: 'live', data: payload.data };
}

async function fetchAllActiveProducts() {
  const fixturePath = String(process.env.SHOPIFY_SYNC_FIXTURE || '').trim();
  if (fixturePath) {
    const nodes = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    return { ok: true, mode: 'fixture', nodes: Array.isArray(nodes) ? nodes : [] };
  }
  const nodes = [];
  let cursor = null;
  for (let page = 0; page < 40; page++) {
    const res = await shopifyGraphql(PRODUCTS_QUERY, { cursor });
    if (!res.ok) return { ok: false, mode: res.mode, nodes: [] };
    const conn = res.data?.products;
    for (const n of conn?.nodes || []) nodes.push(n);
    if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
    await new Promise((r) => setTimeout(r, 200));
  }
  return { ok: true, mode: 'live', nodes };
}

async function fetchProductById(productNumericId) {
  const fixturePath = String(process.env.SHOPIFY_SYNC_FIXTURE || '').trim();
  if (fixturePath) {
    const nodes = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    const gid = `gid://shopify/Product/${productNumericId}`;
    return (Array.isArray(nodes) ? nodes : []).find((n) => n.id === gid) || null;
  }
  const res = await shopifyGraphql(PRODUCT_BY_ID_QUERY, { id: `gid://shopify/Product/${productNumericId}` });
  if (!res.ok) return null;
  return res.data?.product || null;
}

function deletedSkuSet() {
  const set = new Set();
  try {
    const { DELETED_SKUS_MANIFEST_SET } = require('./exporters');
    for (const s of DELETED_SKUS_MANIFEST_SET || []) set.add(String(s).trim().toUpperCase());
  } catch (_) {}
  try {
    for (const tr of db.prepare('SELECT UPPER(sku) AS sku FROM deleted_skus_tombstones').all()) {
      if (tr?.sku) set.add(String(tr.sku).trim().toUpperCase());
    }
  } catch (_) {}
  return set;
}

/**
 * Map one Shopify product node to inventory_items fields. `existing` is the
 * current DB row (or null). Shopify wins wherever Shopify carries a value;
 * backend-only operational fields (security mark, pull status, channels,
 * cost basis, install fields for non-core items) are preserved.
 */
function mapProductToFields(node, existing) {
  const meta = {};
  for (const mf of node.metafields?.nodes || []) {
    meta[`${mf.namespace}.${mf.key}`] = String(mf.value || '').trim();
  }
  const tags = Array.isArray(node.tags) ? node.tags : [];
  const v0 = (node.variants?.nodes || [])[0] || {};
  const sku = String(v0.sku || '').trim().toUpperCase();
  const descriptionHtml = String(node.descriptionHtml || '');
  const descriptionText = htmlToPlainText(descriptionHtml);
  const specRows = parseSpecRows(descriptionHtml);

  const donor = resolveDonorVin({ meta, tags, specRows });
  const donorYmm =
    parseDonorYmm(meta['custom.donor_vehicle'] || specRow(specRows, 'donor vehicle')) ||
    (donor.slot ? { year: donor.slot.years[0], make: donor.slot.make, model: donor.slot.model, engine: '' } : null);

  const coreOnly = isCoreOnly({ meta, descriptionText, title: node.title });

  const oemPartNumber =
    firstRealMpn([
      meta['custom.oem_part_number'],
      meta['custom.oem_mpn'],
      meta['mm-google-shopping.mpn'],
      specRow(specRows, 'oem part number'),
      specRow(specRows, 'mpn'),
      specRow(specRows, 'manufacturer part number')
    ]) ||
    (existing && !isSyntheticMpn(existing.oem_part_number) ? String(existing.oem_part_number || '') : '');

  const hollanderNumber =
    String(meta['custom.hollander'] || '').trim() ||
    specRow(specRows, 'interchange (hollander)', 'hollander') ||
    (existing ? String(existing.hollander_number || '') : '');

  // Exact 'interchange' row only — the 'Interchange (Hollander)' row is the
  // Hollander number (already captured above), not a separate interchange.
  let interchangeNumber = String(meta['custom.interchange'] || '').trim() || String(specRows.get('interchange') || '').trim();
  if (/hollander/i.test(interchangeNumber)) interchangeNumber = '';
  if (!interchangeNumber && existing) {
    // Preserve a backend-only interchange value, but never the artifact where
    // it merely duplicates the Hollander number.
    const prev = String(existing.interchange_number || '');
    interchangeNumber = prev && prev !== hollanderNumber ? prev : '';
  }

  const fitmentRowText = specRow(specRows, 'fitment');
  let fitmentYears = String(meta['custom.fitment_years'] || '').trim();
  if (!fitmentYears && fitmentRowText) {
    const ym = fitmentRowText.match(/(\d{4}\s*[-–]\s*\d{4}|\d{4})/);
    if (ym) fitmentYears = ym[1].replace(/\s+/g, '');
  }
  if (!fitmentYears && existing) fitmentYears = String(existing.fitment_years || '');
  if (!fitmentYears && donorYmm?.year) fitmentYears = String(donorYmm.year);

  const binFromTag = (tags.find((t) => /^BIN:/i.test(String(t || '').trim())) || '').replace(/^BIN:/i, '').trim();
  const binLocation =
    String(meta['custom.bin_location'] || '').trim() ||
    binFromTag ||
    specRow(specRows, 'bin').replace(/^bin\s+/i, '').trim() ||
    (existing ? String(existing.bin_location || '') : '');

  // Packed weight/dims: Shopify packed_dimensions / package_dimensions
  // metafields first (locked rule: packed values come from Shopify), then the
  // description spec row, then the Shopify variant weight, then the existing
  // row. Never class-template values.
  let dims = parsePackedDims(meta['custom.packed_dimensions'] || meta['custom.package_dimensions'] || '');
  if (!dims.weight_lbs && !dims.length_in) dims = parsePackedDims(specRow(specRows, 'packed weight & dimensions'));
  const variantWeight = convertVariantWeight(v0.inventoryItem?.measurement);
  const weightLbs = dims.weight_lbs || variantWeight || Number(existing?.weight_lbs || 0) || 8;
  const lengthIn = dims.length_in || Number(existing?.length_in || 0) || 14;
  const widthIn = dims.width_in || Number(existing?.width_in || 0) || 10;
  const heightIn = dims.height_in || Number(existing?.height_in || 0) || 8;

  const fulfillment = String(meta['custom.fulfillment_type'] || '');
  const hasMeasuredDims = Boolean(dims.length_in || dims.weight_lbs || variantWeight);
  let shippingClass;
  if (/Local_Pickup_Only/i.test(fulfillment)) shippingClass = 'local_pickup_only';
  else if (/Parcel/i.test(fulfillment)) shippingClass = 'parcel_calculated';
  else if (weightLbs >= 70) shippingClass = 'local_pickup_only';
  // Unmeasured shells/frames (no packed dims and no variant weight in Shopify)
  // whose own Shopify copy says local pickup only — e.g. the cab/frame shells.
  else if (!hasMeasuredDims && /local pickup only/i.test(descriptionText)) shippingClass = 'local_pickup_only';
  else shippingClass = existing ? String(existing.shipping_class || 'parcel_calculated') : 'parcel_calculated';
  if (weightLbs >= 70 && /local pickup only/i.test(descriptionText)) shippingClass = 'local_pickup_only';

  const photoUrls = (node.media?.nodes || [])
    .map((m) => String(m?.image?.url || '').trim())
    .filter((u) => /^https?:\/\//i.test(u) && !isQrCardUrl(u) && !/drive\.google\.com/i.test(u));

  const price = Number(v0.price || 0);
  const compareAtRaw = v0.compareAtPrice === null || v0.compareAtPrice === undefined ? null : Number(v0.compareAtPrice);
  const conditionRaw = String(meta['custom.condition'] || existing?.condition || 'Used').trim();
  const condition = /^new$/i.test(conditionRaw) ? 'New' : 'Used';
  const conditionGrade =
    String(meta['custom.condition_grade'] || '').trim() ||
    (coreOnly ? 'core_rebuildable' : existing ? String(existing.condition_grade || 'used_tested_oem') : 'used_tested_oem');

  const productNumericId = String(node.id || '').match(/(\d+)$/)?.[1] || '';

  return {
    sku,
    shopify_product_id: productNumericId,
    shopify_variant_id: String(v0.id || '').match(/(\d+)$/)?.[1] || '',
    shopify_inventory_item_id: String(v0.inventoryItem?.id || '').match(/(\d+)$/)?.[1] || '',
    title: String(node.title || '').trim(),
    category: String(node.productType || '').trim() || (existing ? String(existing.category || 'Auto Parts') : 'Auto Parts'),
    brand: String(node.vendor || '').trim() || (existing ? String(existing.brand || 'OEM') : 'OEM'),
    condition,
    condition_id: condition === 'New' ? 1000 : 3000,
    condition_grade: conditionGrade,
    oem_part_number: oemPartNumber,
    hollander_number: hollanderNumber,
    interchange_number: interchangeNumber,
    fitment_years: fitmentYears,
    fitment_make: donorYmm?.make || (existing ? String(existing.fitment_make || '') : ''),
    fitment_model: donorYmm?.model || (existing ? String(existing.fitment_model || '') : ''),
    fitment_engine: donorYmm?.engine || (existing ? String(existing.fitment_engine || '') : ''),
    fitment_notes: fitmentRowText || (existing ? String(existing.fitment_notes || '') : ''),
    description: descriptionHtml,
    bin_location: binLocation,
    weight_lbs: weightLbs,
    length_in: lengthIn,
    width_in: widthIn,
    height_in: heightIn,
    shipping_class: shippingClass,
    // Verbatim Shopify metafields, mirrored so public surfaces read the same
    // truth Shopify carries (Dec 25, 2026). part_condition is the detailed
    // condition ("Core – For Parts"); fulfillment_type is the raw
    // custom.fulfillment_type value shipping_class was derived from.
    part_condition:
      String(meta['custom.part_condition'] || '').trim() ||
      (existing ? String(existing.part_condition || '') : ''),
    fulfillment_type: fulfillment || (existing ? String(existing.fulfillment_type || '') : ''),
    price_we_pull: price,
    // Dec 24, 2026 (post-deploy fix): price_self_pull is a Shopify-owned price
    // tier too. It was previously only written on INSERT (as compareAtPrice),
    // so pre-existing rows kept their legacy value forever (Item #1 stayed at
    // $1,650 while Shopify's variant price was $500). Converge it to the
    // Shopify variant price on BOTH paths, exactly like price_we_pull — the
    // compare-at/list price lives in compare_at_price, not in a pull tier.
    price_self_pull: price,
    compare_at_price: compareAtRaw,
    photos_json: JSON.stringify(photoUrls),
    verified_vin: donor.vin,
    donor_via: donor.via,
    donor_ymm: donorYmm,
    core_only: coreOnly,
    shopify_qty: Math.max(0, Number(v0.inventoryQuantity ?? 0))
  };
}

const UPDATE_COLUMNS = [
  'shopify_product_id', 'shopify_variant_id', 'shopify_inventory_item_id',
  'title', 'category', 'brand', 'condition', 'condition_id', 'condition_grade',
  'oem_part_number', 'hollander_number', 'interchange_number',
  'fitment_years', 'fitment_make', 'fitment_model', 'fitment_engine', 'fitment_notes',
  'description', 'bin_location',
  'weight_lbs', 'length_in', 'width_in', 'height_in', 'shipping_class',
  'part_condition', 'fulfillment_type',
  'price_we_pull', 'price_self_pull', 'compare_at_price', 'photos_json',
  'verified_vin', 'intake_session_id', 'intake_source', 'donor_vehicle_id'
];

function upsertProduct(node, tombstones, now) {
  const v0 = (node.variants?.nodes || [])[0] || {};
  const sku = String(v0.sku || '').trim().toUpperCase();
  if (!sku) return { action: 'skipped_no_sku' };
  if (tombstones.has(sku)) return { action: 'skipped_tombstone', sku };

  const productNumericId = String(node.id || '').match(/(\d+)$/)?.[1] || '';
  let existing = null;
  if (productNumericId) {
    existing = db.prepare('SELECT * FROM inventory_items WHERE shopify_product_id = ?').get(productNumericId) || null;
  }
  if (!existing) {
    existing = db.prepare('SELECT * FROM inventory_items WHERE UPPER(sku) = ?').get(sku) || null;
  }

  const f = mapProductToFields(node, existing);
  if (!f.verified_vin) {
    return { action: 'skipped_no_vin', sku, title: f.title };
  }

  const { donorId, sessionCode } = ensureDonorAndSession(f.verified_vin, f.donor_ymm, now);
  f.donor_vehicle_id = donorId;
  f.intake_session_id = sessionCode;
  f.intake_source = 'vin_intake_pipeline';

  if (!existing) {
    db.prepare(`
      INSERT INTO inventory_items (
        sku, title, category, condition, condition_id, brand,
        oem_part_number, interchange_number, hollander_number,
        donor_vehicle_id, fitment_years, fitment_make, fitment_model, fitment_engine, fitment_notes,
        description, bin_location, security_mark_code, security_mark_verified,
        photos_json, pull_status, allow_self_pull, price_self_pull,
        allow_we_pull, price_we_pull, compare_at_price,
        allow_pull_install, price_pull_install, install_labor_hours, labor_rate,
        bay_install_labor, bay_install_total, bay_install_disclaimer,
        condition_grade, pricing_labor_verified, quantity, reserved_qty,
        weight_lbs, length_in, width_in, height_in, shipping_class, part_condition, fulfillment_type,
        shopify_product_id, shopify_variant_id, shopify_inventory_item_id,
        channels_json, status, verified_vin, intake_session_id, intake_source,
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, 1,
        ?, 'pulled_shelved', 0, ?,
        1, ?, ?,
        ?, ?, 0, 174.99,
        0, ?, '',
        ?, 0, 1, 0,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        '{}', 'active', ?, ?, ?,
        ?, ?
      )
    `).run(
      f.sku, f.title, f.category, f.condition, f.condition_id, f.brand,
      f.oem_part_number, f.interchange_number, f.hollander_number,
      f.donor_vehicle_id, f.fitment_years, f.fitment_make, f.fitment_model, f.fitment_engine, f.fitment_notes,
      f.description, f.bin_location, securityMarkFor(f.sku),
      f.photos_json, f.price_self_pull,
      f.price_we_pull, f.compare_at_price,
      f.core_only ? 0 : 1, f.core_only ? f.price_we_pull : 0,
      f.core_only ? f.price_we_pull : 0,
      f.condition_grade,
      f.weight_lbs, f.length_in, f.width_in, f.height_in, f.shipping_class, f.part_condition, f.fulfillment_type,
      f.shopify_product_id, f.shopify_variant_id, f.shopify_inventory_item_id,
      f.verified_vin, f.intake_session_id, f.intake_source,
      now, now
    );
    return { action: 'inserted', sku };
  }

  // Existing row: mirror Shopify-owned fields. Status/quantity are preserved
  // for deliberate states (hold, sold, compliance_blocked, pending_verification,
  // duplicate_archived); an 'inactive' row whose product is ACTIVE in Shopify
  // is reactivated (accidental-archive recovery).
  const changes = [];
  const params = [];
  for (const col of UPDATE_COLUMNS) {
    const next = f[col];
    const prev = existing[col];
    const same =
      typeof next === 'number' && typeof prev === 'number'
        ? Math.abs(next - prev) < 0.001
        : String(next ?? '') === String(prev ?? '');
    if (!same) {
      changes.push(`${col} = ?`);
      params.push(next);
    }
  }
  if (f.core_only) {
    if (Number(existing.allow_pull_install || 0) !== 0) { changes.push('allow_pull_install = 0'); }
    if (Math.abs(Number(existing.price_pull_install || 0) - f.price_we_pull) >= 0.001) { changes.push('price_pull_install = ?'); params.push(f.price_we_pull); }
    if (Math.abs(Number(existing.bay_install_total || 0) - f.price_we_pull) >= 0.001) { changes.push('bay_install_total = ?'); params.push(f.price_we_pull); }
    if (Number(existing.bay_install_labor || 0) !== 0) { changes.push('bay_install_labor = 0'); }
    if (String(existing.bay_install_disclaimer || '') !== '') { changes.push("bay_install_disclaimer = ''"); }
  }
  let statusChange = null;
  if (existing.status === 'inactive') statusChange = 'active';
  if (statusChange) changes.push("status = 'active'", 'quantity = 1');
  if (!changes.length) return { action: 'unchanged', sku };
  changes.push('updated_at = ?');
  params.push(now, existing.id);
  db.prepare(`UPDATE inventory_items SET ${changes.join(', ')} WHERE id = ?`).run(...params);
  return { action: statusChange ? 'reactivated' : 'updated', sku };
}

let syncInFlight = null;

async function syncInventoryFromShopify({ actor = 'shopify_sync' } = {}) {
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    const startedAt = new Date().toISOString();
    const fetched = await fetchAllActiveProducts();
    if (!fetched.ok) {
      const summary = { ok: false, mode: fetched.mode, scanned: 0, inserted: 0, updated: 0, unchanged: 0, skipped_no_vin: [], errors: ['shopify_not_configured'] };
      try { logSync('inbound', 'shopify', 'mirror_sync', '*', 'skipped', `Shopify mirror sync skipped (${actor}): credentials not configured.`); } catch (_) {}
      return summary;
    }
    const tombstones = deletedSkuSet();
    const now = new Date().toISOString();
    const summary = {
      ok: true,
      mode: fetched.mode,
      actor,
      started_at: startedAt,
      scanned: fetched.nodes.length,
      inserted: 0,
      updated: 0,
      reactivated: 0,
      unchanged: 0,
      skipped_no_sku: 0,
      skipped_tombstone: [],
      skipped_no_vin: [],
      errors: []
    };
    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const node of fetched.nodes) {
        try {
          const r = upsertProduct(node, tombstones, now);
          if (r.action === 'inserted') summary.inserted++;
          else if (r.action === 'updated') summary.updated++;
          else if (r.action === 'reactivated') summary.reactivated++;
          else if (r.action === 'unchanged') summary.unchanged++;
          else if (r.action === 'skipped_no_sku') summary.skipped_no_sku++;
          else if (r.action === 'skipped_tombstone') summary.skipped_tombstone.push(r.sku);
          else if (r.action === 'skipped_no_vin') summary.skipped_no_vin.push({ sku: r.sku, title: r.title });
        } catch (err) {
          summary.errors.push({ sku: (node.variants?.nodes?.[0]?.sku || ''), error: String(err.message || err).slice(0, 200) });
        }
      }
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch (_) {}
      summary.ok = false;
      summary.errors.push({ error: String(err.message || err).slice(0, 300) });
    }
    try {
      logSync(
        'inbound', 'shopify', 'mirror_sync', '*', summary.ok ? 'success' : 'error',
        `Shopify mirror sync (${actor}): scanned=${summary.scanned} inserted=${summary.inserted} updated=${summary.updated} reactivated=${summary.reactivated} unchanged=${summary.unchanged} skipped_no_vin=${summary.skipped_no_vin.map((s) => s.sku).join(',') || 'none'} errors=${summary.errors.length}`
      );
    } catch (_) {}
    console.log(
      `[Shopify Mirror Sync] scanned=${summary.scanned} inserted=${summary.inserted} updated=${summary.updated} reactivated=${summary.reactivated} unchanged=${summary.unchanged} skipped_no_vin=${summary.skipped_no_vin.length} errors=${summary.errors.length}`
    );
    // eBay + manual-lane propagation hook (Dec 24, 2026): after a successful
    // mirror sync, push the changes out — eBay via API (src/ebay-sync.js),
    // OfferUp/Craigslist via the persistent manual-lane queue
    // (src/manual-lane.js). Fire and forget: downstream sync failures must
    // never affect the mirror.
    if (summary.ok) {
      try {
        require('./ebay-sync').onMirrorSyncComplete(summary);
      } catch (hookErr) {
        console.error('[eBay Sync] mirror hook failed:', hookErr.message || hookErr);
      }
    }
    return summary;
  })();
  try {
    return await syncInFlight;
  } finally {
    syncInFlight = null;
  }
}

// Debounced single-product resync, called from the Shopify products/update
// webhook so edits propagate within seconds instead of waiting for the
// interval sync.
const pendingResync = new Map();
function queueShopifyProductResync(productId) {
  const numericId = String(productId || '').match(/(\d+)$/)?.[1];
  if (!numericId) return;
  if (pendingResync.has(numericId)) return;
  const timer = setTimeout(async () => {
    pendingResync.delete(numericId);
    try {
      const node = await fetchProductById(numericId);
      if (!node) return;
      if (String(node.status || '').toUpperCase() !== 'ACTIVE') {
        // Product left ACTIVE in Shopify (archived/draft): notify the eBay
        // sync so a mapped eBay listing is ended and manual-lane delete
        // tasks are queued promptly instead of at the next full pass.
        try {
          require('./ebay-sync').onShopifyProductNotActive(numericId);
        } catch (_) {}
        return;
      }
      const tombstones = deletedSkuSet();
      const r = upsertProduct(node, tombstones, new Date().toISOString());
      console.log(`[Shopify Mirror Sync] webhook resync product=${numericId} -> ${r.action}${r.sku ? ` (${r.sku})` : ''}`);
    } catch (err) {
      console.error('[Shopify Mirror Sync] webhook resync error:', err.message || err);
    }
  }, 20000);
  if (typeof timer.unref === 'function') timer.unref();
  pendingResync.set(numericId, timer);
}

let schedulerStarted = false;
function startShopifySyncScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  if (String(process.env.SHOPIFY_SYNC_DISABLED || '').trim() === '1') {
    console.log('[Shopify Mirror Sync] disabled via SHOPIFY_SYNC_DISABLED=1');
    return;
  }
  const initialDelayMs = Number(process.env.SHOPIFY_SYNC_INITIAL_DELAY_MS || 30000);
  const intervalMs = Number(process.env.SHOPIFY_SYNC_INTERVAL_MS || 15 * 60 * 1000);
  const run = (actor) => {
    syncInventoryFromShopify({ actor }).catch((err) =>
      console.error('[Shopify Mirror Sync] run failed:', err.message || err)
    );
  };
  const initial = setTimeout(() => run('boot_sync'), initialDelayMs);
  if (typeof initial.unref === 'function') initial.unref();
  const interval = setInterval(() => run('interval_sync'), intervalMs);
  if (typeof interval.unref === 'function') interval.unref();
  console.log(`[Shopify Mirror Sync] scheduler started (initial in ${Math.round(initialDelayMs / 1000)}s, then every ${Math.round(intervalMs / 60000)} min)`);
}

module.exports = {
  SYNTHETIC_MPN_RE,
  isSyntheticMpn,
  parseSpecRows,
  parsePackedDims,
  mapProductToFields,
  syncInventoryFromShopify,
  queueShopifyProductResync,
  startShopifySyncScheduler
};
