/**
 * SERVER-SIDE PHOTO AUDIT ENGINE (v36.1 — Strictly Read-Only Audit & Caching)
 *
 * Closes ALL visual/pixel photo-rule gaps natively on Render across 100% of active SKUs
 * with ZERO browser passes and ZERO writes to inventory_items (never edits titles, prices,
 * descriptions, VINs, or statuses):
 *
 *  (a) Async Remote Image Probe + Byte MD5 / 64-bit Perceptual dHash Job:
 *      - Probes Shopify CDN (and local /uploads/ & /review-thumbs/) image URLs.
 *      - Populates brokenPhotoUrls (closes R7 broken remote URLs).
 *      - Computes & caches real byte MD5 + 64-bit difference perceptual hash (dHash via
 *        jpeg-js / pngjs) per image (closes R31 cross-SKU photo reuse on Shopify CDN even
 *        when Shopify assigns distinct CDN URLs or recompresses uploads).
 *
 *  (b) Cached Server-Side Gemini Vision Photo-Audit Job:
 *      - Uses existing GEMINI_API_KEY (gemini-2.5-flash w/ thinkingBudget=0, fallback
 *        gemini-2.5-flash-lite), cached by image MD5 + normalized title so re-runs cost $0.
 *      - Classifies Photo 1 (and Photo 2 where present) against the listing title into:
 *        { photo_matches_title, photo_frame_type, photo_piece_count, is_cover_only,
 *          photo2_is_stock_illustration, visible_defects }
 *      - Feeds evaluateUniversalRules — closing R6, R7 (wrong-part), visual R20, R22/R28,
 *        R26, and R29 natively on the server.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');
const { db, getSettings, logSync } = require('./db');

const DHASH_HAMMING_THRESHOLD = 4; // <= 4 of 64 bits => visually identical image across recompression/resize
const MAX_VISION_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB safety cap per inline image
const VALID_VISION_FRAME_TYPES = new Set([
  'single_isolated_part',
  'in_situ',
  'wide_vehicle',
  'wide_vehicle_overview',
  'engine_bay_overview',
  'engine_bay_wide',
  'interior_wide',
  'frame_edge',
  'wide_door_shot',
  'cover_only',
  'multi_part_pile',
  'label_only',
  'non_part_reference'
]);

function ensurePhotoAuditSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS photo_probe_cache (
      url TEXT PRIMARY KEY,
      http_status INTEGER DEFAULT 0,
      ok INTEGER DEFAULT 0,
      content_type TEXT DEFAULT '',
      byte_length INTEGER DEFAULT 0,
      md5_hash TEXT DEFAULT '',
      dhash TEXT DEFAULT '',
      error_message TEXT DEFAULT '',
      probed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_photo_probe_cache_md5 ON photo_probe_cache(md5_hash);
    CREATE INDEX IF NOT EXISTS idx_photo_probe_cache_ok ON photo_probe_cache(ok);

    CREATE TABLE IF NOT EXISTS photo_vision_audit_cache (
      cache_key TEXT PRIMARY KEY,
      photo1_md5 TEXT NOT NULL,
      photo2_md5 TEXT DEFAULT '',
      title_hash TEXT NOT NULL,
      sku TEXT DEFAULT '',
      title_snapshot TEXT DEFAULT '',
      model TEXT DEFAULT '',
      result_json TEXT NOT NULL,
      audited_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_photo_vision_cache_md5 ON photo_vision_audit_cache(photo1_md5);
    CREATE INDEX IF NOT EXISTS idx_photo_vision_cache_sku ON photo_vision_audit_cache(sku);
  `);
}

ensurePhotoAuditSchema();

function safeParsePhotoList(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function normalizeImageUrlKey(url) {
  return String(url || '').trim();
}

function extractAuditPhotos(item = {}) {
  const photos = safeParsePhotoList(item.photos || item.photos_json)
    .map((u) => String(u || '').trim())
    .filter((u) => u && !/\.qr\.png(\?|$)/i.test(u));
  const photo1 = photos[0] || '';
  const photo2 = photos.length >= 2 ? photos[1] : '';
  return { photos, photo1, photo2 };
}

function normalizeTitleForCache(title = '') {
  return String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function buildVisionCacheKey(photo1Md5, photo2Md5 = '', title = '') {
  const p1 = String(photo1Md5 || '').trim().toLowerCase();
  const p2 = String(photo2Md5 || '').trim().toLowerCase();
  const titleHash = crypto.createHash('sha1').update(normalizeTitleForCache(title)).digest('hex').slice(0, 16);
  const cacheKey = crypto.createHash('sha256').update(`${p1}|${p2}|${titleHash}`).digest('hex');
  return { cacheKey, titleHash };
}

/* ==================== PERCEPTUAL 64-BIT dHash (JPEG + PNG) ==================== */
function detectImageMime(buffer, contentTypeHint = '') {
  if (Buffer.isBuffer(buffer) && buffer.length >= 12) {
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    if (buffer.slice(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  }
  const ct = String(contentTypeHint || '').split(';')[0].trim().toLowerCase();
  if (ct.startsWith('image/')) return ct;
  return '';
}

function computePerceptualDHash(buffer, contentTypeHint = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) return '';
  const mime = detectImageMime(buffer, contentTypeHint);
  let width = 0;
  let height = 0;
  let rgba = null;

  try {
    if (mime === 'image/jpeg' || mime === 'image/jpg') {
      const decoded = jpeg.decode(buffer, { useTArray: true, maxMemoryUsageInMB: 64 });
      width = decoded.width;
      height = decoded.height;
      rgba = decoded.data;
    } else if (mime === 'image/png') {
      const decoded = PNG.sync.read(buffer);
      width = decoded.width;
      height = decoded.height;
      rgba = decoded.data;
    } else {
      return '';
    }
  } catch (_) {
    return '';
  }

  if (!rgba || width < 2 || height < 2) return '';

  // Area-averaged downsample to 9 x 8 grayscale grid (64 horizontal gradient comparisons)
  const gw = 9;
  const gh = 8;
  const gray = new Float64Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.floor((gy * height) / gh);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / gh));
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor((gx * width) / gw);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / gw));
      let sum = 0;
      let count = 0;
      const stepY = Math.max(1, Math.floor((y1 - y0) / 8));
      const stepX = Math.max(1, Math.floor((x1 - x0) / 8));
      for (let y = y0; y < y1; y += stepY) {
        for (let x = x0; x < x1; x += stepX) {
          const idx = (y * width + x) * 4;
          sum += 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
          count++;
        }
      }
      gray[gy * gw + gx] = count > 0 ? sum / count : 0;
    }
  }

  // Pack 64 gradient bits into 16 lowercase hex chars
  let hex = '';
  for (let y = 0; y < gh; y++) {
    let byteVal = 0;
    for (let x = 0; x < 8; x++) {
      byteVal <<= 1;
      if (gray[y * gw + x] > gray[y * gw + x + 1]) {
        byteVal |= 1;
      }
    }
    hex += byteVal.toString(16).padStart(2, '0');
  }
  return hex;
}

const POPCOUNT_NIBBLE = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

function hammingDistanceHex64(hashA, hashB) {
  const a = String(hashA || '').trim().toLowerCase();
  const b = String(hashB || '').trim().toLowerCase();
  if (a.length !== 16 || b.length !== 16) return 64;
  let dist = 0;
  for (let i = 0; i < 16; i++) {
    const na = parseInt(a[i], 16);
    const nb = parseInt(b[i], 16);
    if (Number.isNaN(na) || Number.isNaN(nb)) return 64;
    dist += POPCOUNT_NIBBLE[na ^ nb];
  }
  return dist;
}

/* ==================== WORKER POOL HELPER ==================== */
async function runWithConcurrency(items, concurrency, workerFn) {
  const limit = Math.max(1, Math.min(20, Number(concurrency) || 4));
  let idx = 0;
  const workers = [];
  for (let w = 0; w < Math.min(limit, items.length); w++) {
    workers.push((async () => {
      while (idx < items.length) {
        const myIdx = idx++;
        await workerFn(items[myIdx], myIdx);
      }
    })());
  }
  await Promise.all(workers);
}

/* ==================== IMAGE LOADER (LOCAL + REMOTE) ==================== */
async function fetchImageBuffer(url, { uploadsDir = '', timeoutMs = 12000, fetchImpl = fetch } = {}) {
  const cleanUrl = normalizeImageUrlKey(url);
  if (!cleanUrl) {
    return { ok: false, http_status: 0, error_message: 'Empty URL', buffer: null, content_type: '' };
  }

  // Local /uploads/ or /review-thumbs/ file
  if (cleanUrl.startsWith('/uploads/') || cleanUrl.startsWith('/review-thumbs/')) {
    let fullPath = '';
    if (uploadsDir) {
      if (cleanUrl.startsWith('/uploads/')) {
        fullPath = path.join(uploadsDir, path.basename(cleanUrl.split('?')[0]));
      } else {
        fullPath = path.join(path.resolve(uploadsDir, '..', 'public', 'review-thumbs'), path.basename(cleanUrl.split('?')[0]));
      }
    }
    if (!fullPath || !fs.existsSync(fullPath)) {
      return { ok: false, http_status: 404, error_message: `Local image not found: ${cleanUrl}`, buffer: null, content_type: '' };
    }
    const buf = fs.readFileSync(fullPath);
    const mime = detectImageMime(buf, '') || 'image/jpeg';
    return { ok: buf.length > 32, http_status: 200, error_message: '', buffer: buf, content_type: mime };
  }

  // Data URI
  if (cleanUrl.startsWith('data:image/')) {
    const m = cleanUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
    if (!m) return { ok: false, http_status: 400, error_message: 'Malformed data:image URI', buffer: null, content_type: '' };
    const buf = Buffer.from(m[2], 'base64');
    return { ok: buf.length > 32, http_status: 200, error_message: '', buffer: buf, content_type: m[1].toLowerCase() };
  }

  if (!/^https?:\/\//i.test(cleanUrl)) {
    return { ok: false, http_status: 400, error_message: `Unsupported image URL scheme: ${cleanUrl}`, buffer: null, content_type: '' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(cleanUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: { Accept: 'image/*,*/*;q=0.8' },
      signal: controller.signal
    });
    const status = Number(resp.status || 0);
    const headerCt = typeof resp.headers?.get === 'function' ? String(resp.headers.get('content-type') || '') : '';
    if (!resp.ok) {
      return { ok: false, http_status: status, error_message: `HTTP ${status}`, buffer: null, content_type: headerCt };
    }
    const arrBuf = await resp.arrayBuffer();
    const buf = Buffer.from(arrBuf);
    const mime = detectImageMime(buf, headerCt);
    if (buf.length < 64) {
      return { ok: false, http_status: status, error_message: `Empty/truncated image body (${buf.length} bytes)`, buffer: null, content_type: headerCt };
    }
    if (!mime && headerCt && !/^image\//i.test(headerCt)) {
      return { ok: false, http_status: status, error_message: `Non-image content-type: ${headerCt}`, buffer: null, content_type: headerCt };
    }
    return { ok: true, http_status: status, error_message: '', buffer: buf, content_type: mime || headerCt || 'image/jpeg' };
  } catch (err) {
    return {
      ok: false,
      http_status: 0,
      error_message: err?.name === 'AbortError' ? `Timeout after ${timeoutMs}ms` : String(err?.message || err),
      buffer: null,
      content_type: ''
    };
  } finally {
    clearTimeout(timer);
  }
}

/* ==================== JOB (A): ASYNC REMOTE IMAGE PROBE + MD5 / dHash ==================== */
async function runRemoteImageProbeJob(opts = {}) {
  const startedAt = Date.now();
  const concurrency = Math.max(1, Math.min(16, Number(opts.concurrency || 8)));
  const forceRefresh = opts.forceRefresh === true;
  const maxAgeHours = Number(opts.maxAgeHours ?? 24);
  const timeoutMs = Number(opts.timeoutMs || 12000);
  const uploadsDir = opts.uploadsDir || '';
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : fetch;
  const persist = opts.persist !== false;
  const keepBuffers = opts.keepBuffers === true;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const skuFilter = Array.isArray(opts.skus) && opts.skus.length > 0
    ? new Set(opts.skus.map((s) => String(s || '').trim().toUpperCase()).filter(Boolean))
    : null;

  let rows = db.prepare("SELECT sku, title, price_we_pull, status, photos_json FROM inventory_items WHERE status != 'archived' ORDER BY price_we_pull DESC, id ASC").all();
  if (skuFilter) {
    rows = rows.filter((r) => skuFilter.has(String(r.sku || '').trim().toUpperCase()));
  }

  // Collect unique URLs (Photo 1 + Photo 2) across all target SKUs
  const urlToSkus = new Map();
  for (const r of rows) {
    const { photo1, photo2 } = extractAuditPhotos(r);
    for (const u of [photo1, photo2]) {
      if (!u) continue;
      if (!urlToSkus.has(u)) urlToSkus.set(u, []);
      urlToSkus.get(u).push(r.sku);
    }
  }
  const uniqueUrls = [...urlToSkus.keys()];

  // Pre-load existing probe cache
  const existingCache = new Map();
  for (const c of db.prepare('SELECT * FROM photo_probe_cache').all()) {
    existingCache.set(c.url, c);
  }

  const nowMs = Date.now();
  const maxAgeMs = maxAgeHours * 60 * 60 * 1000;
  let cacheHits = 0;
  let probedNetwork = 0;
  let okCount = 0;
  let brokenCount = 0;
  let md5Computed = 0;
  let dhashComputed = 0;
  let completed = 0;

  const upsertStmt = db.prepare(`
    INSERT INTO photo_probe_cache (
      url, http_status, ok, content_type, byte_length, md5_hash, dhash, error_message, probed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(url) DO UPDATE SET
      http_status = excluded.http_status,
      ok = excluded.ok,
      content_type = excluded.content_type,
      byte_length = excluded.byte_length,
      md5_hash = excluded.md5_hash,
      dhash = excluded.dhash,
      error_message = excluded.error_message,
      probed_at = excluded.probed_at
  `);

  const urlFingerprints = new Map();
  const brokenUrls = new Set();
  const buffersByUrl = new Map();

  await runWithConcurrency(uniqueUrls, concurrency, async (url) => {
    const cached = existingCache.get(url);
    const cachedMs = cached?.probed_at ? Date.parse(cached.probed_at) : 0;
    const isFresh = Boolean(
      !forceRefresh &&
      cached &&
      !keepBuffers &&
      cachedMs > 0 &&
      (nowMs - cachedMs) <= maxAgeMs &&
      (cached.ok === 0 || Boolean(cached.md5_hash))
    );

    if (isFresh) {
      cacheHits++;
      const entry = {
        url,
        http_status: Number(cached.http_status || 0),
        ok: Boolean(cached.ok),
        content_type: cached.content_type || '',
        byte_length: Number(cached.byte_length || 0),
        md5_hash: cached.md5_hash || '',
        dhash: cached.dhash || '',
        error_message: cached.error_message || ''
      };
      urlFingerprints.set(url, entry);
      if (entry.ok) {
        okCount++;
        if (entry.md5_hash) md5Computed++;
        if (entry.dhash) dhashComputed++;
      } else {
        brokenCount++;
        brokenUrls.add(url);
      }
    } else {
      probedNetwork++;
      const fetched = await fetchImageBuffer(url, { uploadsDir, timeoutMs, fetchImpl });
      const probedAt = new Date().toISOString();
      let md5Hash = '';
      let dhash = '';
      let byteLength = 0;

      if (fetched.ok && fetched.buffer) {
        byteLength = fetched.buffer.length;
        md5Hash = crypto.createHash('md5').update(fetched.buffer).digest('hex');
        dhash = computePerceptualDHash(fetched.buffer, fetched.content_type);
        okCount++;
        md5Computed++;
        if (dhash) dhashComputed++;
        if (keepBuffers) {
          buffersByUrl.set(url, { buffer: fetched.buffer, content_type: fetched.content_type || 'image/jpeg' });
        }
      } else {
        brokenCount++;
        brokenUrls.add(url);
      }

      const entry = {
        url,
        http_status: Number(fetched.http_status || 0),
        ok: Boolean(fetched.ok),
        content_type: fetched.content_type || '',
        byte_length: byteLength,
        md5_hash: md5Hash,
        dhash,
        error_message: fetched.error_message || ''
      };
      urlFingerprints.set(url, entry);

      if (persist) {
        upsertStmt.run(
          url,
          entry.http_status,
          entry.ok ? 1 : 0,
          entry.content_type,
          entry.byte_length,
          entry.md5_hash,
          entry.dhash,
          entry.error_message,
          probedAt
        );
      }
    }

    completed++;
    if (onProgress && (completed % 20 === 0 || completed === uniqueUrls.length)) {
      onProgress({ phase: 'probe', completed, total: uniqueUrls.length, broken_count: brokenCount });
    }
  });

  // Compute R31 cross-SKU duplicate clusters (exact MD5 + perceptual dHash Hamming <= 4)
  const r31Clusters = findR31PhotoReuseClusters(rows, urlFingerprints);
  const durationMs = Date.now() - startedAt;

  if (persist) {
    logSync(
      'internal',
      'server_photo_probe',
      'remote_image_probe',
      'ALL',
      'success',
      `Remote photo probe: skus=${rows.length}, urls=${uniqueUrls.length}, network=${probedNetwork}, cached=${cacheHits}, ok=${okCount}, broken=${brokenCount}, md5=${md5Computed}, dhash=${dhashComputed}, r31_clusters=${r31Clusters.length} (${durationMs}ms).`
    );
  }

  return {
    ok: true,
    read_only: true,
    total_skus: rows.length,
    total_unique_urls: uniqueUrls.length,
    probed_network: probedNetwork,
    cache_hits: cacheHits,
    ok_count: okCount,
    broken_count: brokenCount,
    md5_computed: md5Computed,
    dhash_computed: dhashComputed,
    broken_urls: [...brokenUrls],
    broken_urls_set: brokenUrls,
    url_fingerprints: urlFingerprints,
    r31_reused_clusters: r31Clusters,
    buffers_by_url: keepBuffers ? buffersByUrl : undefined,
    duration_ms: durationMs
  };
}

function findR31PhotoReuseClusters(rows = [], urlFingerprints = new Map()) {
  // Collect primary real photos per SKU with md5 + dhash
  const skuEntries = [];
  for (const r of rows) {
    const { photos } = extractAuditPhotos(r);
    const realUrls = photos.filter((u) => !/\.ref2\.|stock[-_]?ref/i.test(u));
    const md5s = new Set();
    const dhashes = new Set();
    for (const u of realUrls) {
      const fp = urlFingerprints.get(u);
      if (fp?.md5_hash) md5s.add(fp.md5_hash);
      if (fp?.dhash) dhashes.add(fp.dhash);
    }
    if (md5s.size > 0 || dhashes.size > 0) {
      skuEntries.push({
        sku: r.sku,
        title: r.title,
        price_we_pull: Number(r.price_we_pull || 0),
        md5s: [...md5s],
        dhashes: [...dhashes]
      });
    }
  }

  // Group by exact MD5 first
  const byMd5 = new Map();
  for (const e of skuEntries) {
    for (const m of e.md5s) {
      if (!byMd5.has(m)) byMd5.set(m, []);
      byMd5.get(m).push(e.sku);
    }
  }
  const clusters = [];
  const seenPairs = new Set();
  for (const [md5, skus] of byMd5.entries()) {
    const uniq = [...new Set(skus)];
    if (uniq.length >= 2) {
      clusters.push({ match_type: 'exact_md5', fingerprint: md5, skus: uniq });
      for (let i = 0; i < uniq.length; i++) {
        for (let j = i + 1; j < uniq.length; j++) {
          seenPairs.add([uniq[i], uniq[j]].sort().join('|'));
        }
      }
    }
  }

  // Also detect perceptual dHash matches (Hamming distance <= 4) for recompressed/resized copies
  for (let i = 0; i < skuEntries.length; i++) {
    for (let j = i + 1; j < skuEntries.length; j++) {
      const pairKey = [skuEntries[i].sku, skuEntries[j].sku].sort().join('|');
      if (seenPairs.has(pairKey)) continue;
      let bestDist = 64;
      let bestHash = '';
      for (const ha of skuEntries[i].dhashes) {
        for (const hb of skuEntries[j].dhashes) {
          const d = hammingDistanceHex64(ha, hb);
          if (d < bestDist) {
            bestDist = d;
            bestHash = `${ha}~${hb}`;
          }
        }
      }
      if (bestDist <= DHASH_HAMMING_THRESHOLD) {
        seenPairs.add(pairKey);
        clusters.push({
          match_type: 'perceptual_dhash',
          hamming_distance: bestDist,
          fingerprint: bestHash,
          skus: [skuEntries[i].sku, skuEntries[j].sku]
        });
      }
    }
  }
  return clusters;
}

/* ==================== JOB (B): CACHED SERVER-SIDE GEMINI VISION PHOTO AUDIT ==================== */
function buildVisionAuditPrompt(item, hasPhoto2) {
  return `You are a strict used OEM auto parts quality auditor for Aldridge Auto Supply (Ruleset v1.2).
Listing Title: "${String(item.title || '').trim()}"
Category: "${String(item.category || '').trim()}"
Listed Qty: ${Number(item.quantity ?? 1)}
Condition Grade: "${String(item.condition_grade || 'used_tested_oem').trim()}"
${hasPhoto2 ? 'Two images are attached: Image 1 is Photo 1 (primary product photo), Image 2 is Photo 2.' : 'One image is attached: Photo 1 (primary product photo).'}

Inspect Photo 1 carefully against the Listing Title (and Photo 2 if attached) and return ONLY strict JSON with these exact keys:
{
  "photo_matches_title": true or false (false if Photo 1 shows a DIFFERENT auto part than the title, only an ID label/VIN tag, a missing part, or a non-part),
  "wrong_part_reason": "short specific reason if photo_matches_title is false, else empty string",
  "photo_frame_type": one of ["single_isolated_part", "in_situ", "wide_vehicle", "interior_wide", "frame_edge", "cover_only", "multi_part_pile", "label_only", "non_part_reference"],
  "photo_piece_count": integer >= 1 counting how many distinct sellable parts/pieces appear in Photo 1 (e.g., 2 if both left and right wiper arms or two cargo boxes are shown),
  "is_cover_only": true or false (true if Photo 1 shows ONLY a lid/cover/cowl while the functional part like fuses/relays/motor/linkage is hidden underneath),
  "photo2_is_stock_illustration": ${hasPhoto2 ? 'true if Photo 2 is a stock/catalog diagram or clean white-background studio/illustration image, false if Photo 2 is a real yard/bench photograph' : 'null'},
  "visible_defects": array of concise lowercase strings naming real visible condition issues (e.g. "heavy rust", "cracked housing", "bent fins", "chipped fan blade", "torn boot", "broken tab", "missing end cap", "cut wires", "worn tire") or empty array [] if clean,
  "confidence": number between 0 and 1,
  "summary": "one short factual sentence summarizing what Photo 1 shows"
}

Rules for photo_frame_type:
- "single_isolated_part": removed part photographed close up filling the frame so condition is inspectable.
- "in_situ": part is still mounted/installed on the donor vehicle (engine bay, dash, door, undercarriage, truck bed).
- "wide_vehicle" or "interior_wide" or "frame_edge": wide shot of whole truck/exterior/interior or part tiny at frame edge so condition cannot be verified.
- "cover_only": only a fuse box lid, cowl panel, or outer cover is visible; functional component is hidden.
- "label_only": only a sticker/tag/casting ID label is photographed instead of the part.
- "multi_part_pile": pile of multiple unrelated parts.
- "non_part_reference": paperwork, VIN sticker, truck exterior, or non-part.`;
}

function sanitizeVisionAuditPayload(raw = {}, hasPhoto2 = false) {
  const frameRaw = String(raw?.photo_frame_type || 'single_isolated_part').trim().toLowerCase();
  const isCoverOnly = Boolean(raw?.is_cover_only) || frameRaw === 'cover_only';
  const frameType = isCoverOnly
    ? 'cover_only'
    : (VALID_VISION_FRAME_TYPES.has(frameRaw) ? frameRaw : 'single_isolated_part');
  const pieceCountNum = Number(raw?.photo_piece_count);
  const photoPieceCount = Number.isFinite(pieceCountNum) && pieceCountNum >= 1 ? Math.min(20, Math.round(pieceCountNum)) : 1;
  const visibleDefects = Array.isArray(raw?.visible_defects)
    ? raw.visible_defects.map((d) => String(d || '').trim()).filter(Boolean).slice(0, 12)
    : [];
  const confNum = Number(raw?.confidence);
  const confidence = Number.isFinite(confNum) ? Math.max(0, Math.min(1, Number(confNum.toFixed(2)))) : 0.85;
  const photo2IsStock = hasPhoto2
    ? (typeof raw?.photo2_is_stock_illustration === 'boolean' ? raw.photo2_is_stock_illustration : null)
    : null;

  return {
    photo_matches_title: raw?.photo_matches_title !== false,
    wrong_part_reason: String(raw?.wrong_part_reason || '').trim().slice(0, 240),
    photo_frame_type: frameType,
    photo_piece_count: photoPieceCount,
    is_cover_only: isCoverOnly,
    photo2_is_stock_illustration: photo2IsStock,
    visible_defects: visibleDefects,
    confidence,
    summary: String(raw?.summary || '').trim().slice(0, 300)
  };
}

async function classifySkuPhotosWithGemini(item, images, { geminiApiKey, models = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'], fetchImpl = fetch, timeoutMs = 25000 } = {}) {
  const hasPhoto2 = images.length >= 2;
  const parts = [{ text: buildVisionAuditPrompt(item, hasPhoto2) }];
  for (const img of images.slice(0, 2)) {
    parts.push({
      inline_data: {
        mime_type: img.content_type || 'image/jpeg',
        data: img.buffer.toString('base64')
      }
    });
  }

  let lastErr = '';
  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const genCfg = model === 'gemini-2.5-flash'
        ? { responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 0 } }
        : { responseMimeType: 'application/json' };
      const resp = await fetchImpl(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiApiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: genCfg
          }),
          signal: controller.signal
        }
      );
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        lastErr = `${model} HTTP ${resp.status}: ${errText.slice(0, 140)}`;
        continue;
      }
      const data = await resp.json();
      const rawText = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        lastErr = `${model} returned non-JSON response`;
        continue;
      }
      const parsed = JSON.parse(jsonMatch[0]);
      return {
        ok: true,
        model,
        result: sanitizeVisionAuditPayload(parsed, hasPhoto2)
      };
    } catch (err) {
      lastErr = `${model}: ${err?.name === 'AbortError' ? 'timeout' : (err?.message || err)}`;
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, model: '', error: lastErr || 'Gemini Vision call failed' };
}

async function runGeminiVisionPhotoAuditJob(opts = {}) {
  const startedAt = Date.now();
  const settings = getSettings();
  const geminiApiKey = String(opts.geminiApiKey || settings?.gemini_api_key || process.env.GEMINI_API_KEY || '').trim();
  const concurrency = Math.max(1, Math.min(8, Number(opts.concurrency || 4)));
  const forceRefresh = opts.forceRefresh === true;
  const limit = Math.max(0, Number(opts.limit || 0));
  const uploadsDir = opts.uploadsDir || '';
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : fetch;
  const probeFirst = opts.probeFirst !== false;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const models = Array.isArray(opts.models) && opts.models.length ? opts.models : ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
  const skuFilter = Array.isArray(opts.skus) && opts.skus.length > 0
    ? new Set(opts.skus.map((s) => String(s || '').trim().toUpperCase()).filter(Boolean))
    : null;

  if (!geminiApiKey) {
    return {
      ok: false,
      configured: false,
      read_only: true,
      error: 'GEMINI_API_KEY is not configured in Settings Vault or environment.',
      total_skus: 0,
      audited_live_gemini: 0,
      cache_hits: 0,
      skipped_broken_photo: 0,
      errors: []
    };
  }

  let rows = db.prepare("SELECT sku, title, category, condition_grade, quantity, price_we_pull, status, photos_json FROM inventory_items WHERE status != 'archived' ORDER BY price_we_pull DESC, id ASC").all();
  if (skuFilter) {
    rows = rows.filter((r) => skuFilter.has(String(r.sku || '').trim().toUpperCase()));
  }
  if (limit > 0) {
    rows = rows.slice(0, limit);
  }

  // Step 1: Ensure every target SKU's photos are probed & MD5-hashed first
  let probeMap = new Map();
  let reusedBuffers = new Map();
  if (probeFirst) {
    const probeRes = await runRemoteImageProbeJob({
      skus: rows.map((r) => r.sku),
      concurrency: Math.max(concurrency, 6),
      forceRefresh: false,
      maxAgeHours: 24,
      uploadsDir,
      fetchImpl,
      persist: true,
      keepBuffers: false,
      onProgress
    });
    probeMap = probeRes.url_fingerprints;
  } else {
    for (const c of db.prepare('SELECT * FROM photo_probe_cache').all()) {
      probeMap.set(c.url, { ...c, ok: Boolean(c.ok) });
    }
  }

  // Pre-load existing vision cache
  const visionCacheByKey = new Map();
  for (const vc of db.prepare('SELECT * FROM photo_vision_audit_cache').all()) {
    visionCacheByKey.set(vc.cache_key, vc);
  }

  const upsertVisionStmt = db.prepare(`
    INSERT INTO photo_vision_audit_cache (
      cache_key, photo1_md5, photo2_md5, title_hash, sku, title_snapshot, model, result_json, audited_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET
      sku = excluded.sku,
      title_snapshot = excluded.title_snapshot,
      model = excluded.model,
      result_json = excluded.result_json,
      audited_at = excluded.audited_at
  `);

  let cacheHits = 0;
  let auditedLive = 0;
  let skippedBroken = 0;
  let completed = 0;
  const errors = [];
  const resultsBySku = {};

  await runWithConcurrency(rows, concurrency, async (row) => {
    const { photo1, photo2 } = extractAuditPhotos(row);
    const p1Probe = photo1 ? probeMap.get(photo1) : null;
    const p2Probe = photo2 ? probeMap.get(photo2) : null;

    if (!photo1 || !p1Probe || !p1Probe.ok || !p1Probe.md5_hash) {
      skippedBroken++;
      completed++;
      if (onProgress && (completed % 10 === 0 || completed === rows.length)) {
        onProgress({ phase: 'vision', completed, total: rows.length, audited_live_gemini: auditedLive, cache_hits: cacheHits });
      }
      return;
    }

    const p1Md5 = p1Probe.md5_hash;
    const p2Md5 = (p2Probe && p2Probe.ok && p2Probe.md5_hash) ? p2Probe.md5_hash : '';
    const { cacheKey, titleHash } = buildVisionCacheKey(p1Md5, p2Md5, row.title);

    if (!forceRefresh && visionCacheByKey.has(cacheKey)) {
      cacheHits++;
      try {
        resultsBySku[row.sku] = {
          cached: true,
          photo1_md5: p1Md5,
          photo2_md5: p2Md5,
          ...JSON.parse(visionCacheByKey.get(cacheKey).result_json)
        };
      } catch (_) {}
      completed++;
      if (onProgress && (completed % 10 === 0 || completed === rows.length)) {
        onProgress({ phase: 'vision', completed, total: rows.length, audited_live_gemini: auditedLive, cache_hits: cacheHits });
      }
      return;
    }

    // Cache miss: fetch Photo 1 (and Photo 2 if valid) for Gemini Vision
    const images = [];
    const img1 = reusedBuffers.get(photo1) || await fetchImageBuffer(photo1, { uploadsDir, fetchImpl });
    if (!img1 || !img1.buffer || img1.buffer.length > MAX_VISION_IMAGE_BYTES) {
      skippedBroken++;
      completed++;
      return;
    }
    images.push({ buffer: img1.buffer, content_type: img1.content_type || 'image/jpeg' });

    if (photo2 && p2Md5) {
      const img2 = reusedBuffers.get(photo2) || await fetchImageBuffer(photo2, { uploadsDir, fetchImpl });
      if (img2 && img2.buffer && img2.buffer.length <= MAX_VISION_IMAGE_BYTES) {
        images.push({ buffer: img2.buffer, content_type: img2.content_type || 'image/jpeg' });
      }
    }

    const cls = await classifySkuPhotosWithGemini(row, images, { geminiApiKey, models, fetchImpl });
    if (cls.ok) {
      auditedLive++;
      const auditedAt = new Date().toISOString();
      upsertVisionStmt.run(
        cacheKey,
        p1Md5,
        p2Md5,
        titleHash,
        row.sku,
        String(row.title || '').slice(0, 160),
        cls.model,
        JSON.stringify(cls.result),
        auditedAt
      );
      visionCacheByKey.set(cacheKey, { cache_key: cacheKey, result_json: JSON.stringify(cls.result) });
      resultsBySku[row.sku] = {
        cached: false,
        photo1_md5: p1Md5,
        photo2_md5: p2Md5,
        model: cls.model,
        ...cls.result
      };
    } else {
      errors.push(`${row.sku}: ${cls.error}`);
    }

    completed++;
    if (onProgress && (completed % 10 === 0 || completed === rows.length)) {
      onProgress({ phase: 'vision', completed, total: rows.length, audited_live_gemini: auditedLive, cache_hits: cacheHits });
    }
  });

  const durationMs = Date.now() - startedAt;
  logSync(
    'internal',
    'server_photo_vision_audit',
    'gemini_vision_photo_audit',
    'ALL',
    errors.length ? 'partial' : 'success',
    `Gemini Vision photo audit (read-only): skus=${rows.length}, live_gemini_calls=${auditedLive}, md5_cache_hits=${cacheHits}, skipped_broken=${skippedBroken}, errors=${errors.length} (${durationMs}ms).`
  );

  return {
    ok: errors.length === 0,
    configured: true,
    read_only: true,
    total_skus: rows.length,
    audited_live_gemini: auditedLive,
    cache_hits: cacheHits,
    skipped_broken_photo: skippedBroken,
    error_count: errors.length,
    errors: errors.slice(0, 50),
    results_by_sku: resultsBySku,
    duration_ms: durationMs
  };
}

/* ==================== SYNCHRONOUS CACHE LOADER FOR SWEEP & /REVIEW ==================== */
function loadPhotoAuditContextFromCache(rows = []) {
  const probeRows = db.prepare('SELECT url, http_status, ok, md5_hash, dhash, error_message, probed_at FROM photo_probe_cache').all();
  const brokenPhotoUrls = new Set();
  const photoProbeMap = new Map();
  for (const pr of probeRows) {
    const entry = {
      url: pr.url,
      http_status: Number(pr.http_status || 0),
      ok: Boolean(pr.ok),
      md5_hash: pr.md5_hash || '',
      dhash: pr.dhash || '',
      error_message: pr.error_message || '',
      probed_at: pr.probed_at || ''
    };
    photoProbeMap.set(pr.url, entry);
    if (!entry.ok) brokenPhotoUrls.add(pr.url);
  }

  const visionRows = db.prepare('SELECT cache_key, photo1_md5, photo2_md5, title_hash, sku, model, result_json, audited_at FROM photo_vision_audit_cache').all();
  const visionByCacheKey = new Map();
  const visionBySkuFallback = new Map();
  for (const vr of visionRows) {
    let parsed = null;
    try { parsed = JSON.parse(vr.result_json); } catch (_) { parsed = null; }
    if (!parsed) continue;
    const rec = {
      ...parsed,
      photo1_md5: vr.photo1_md5,
      photo2_md5: vr.photo2_md5 || '',
      model: vr.model || '',
      audited_at: vr.audited_at || ''
    };
    visionByCacheKey.set(vr.cache_key, rec);
    if (vr.sku) {
      visionBySkuFallback.set(String(vr.sku).trim().toUpperCase(), rec);
    }
  }

  const visionAuditBySku = new Map();
  if (Array.isArray(rows) && rows.length > 0) {
    for (const r of rows) {
      const skuKey = String(r.sku || '').trim().toUpperCase();
      if (!skuKey) continue;
      const { photo1, photo2 } = extractAuditPhotos(r);
      const p1 = photo1 ? photoProbeMap.get(photo1) : null;
      const p2 = photo2 ? photoProbeMap.get(photo2) : null;
      if (p1?.md5_hash) {
        const p2Md5 = (p2 && p2.ok && p2.md5_hash) ? p2.md5_hash : '';
        const { cacheKey } = buildVisionCacheKey(p1.md5_hash, p2Md5, r.title);
        if (visionByCacheKey.has(cacheKey)) {
          visionAuditBySku.set(skuKey, visionByCacheKey.get(cacheKey));
          continue;
        }
      }
      if (visionBySkuFallback.has(skuKey)) {
        visionAuditBySku.set(skuKey, visionBySkuFallback.get(skuKey));
      }
    }
  } else {
    for (const [skuKey, rec] of visionBySkuFallback.entries()) {
      visionAuditBySku.set(skuKey, rec);
    }
  }

  return {
    brokenPhotoUrls,
    photoProbeMap,
    visionAuditBySku
  };
}

function getPhotoAuditCacheSummary() {
  const probeStats = db.prepare(`
    SELECT
      COUNT(*) AS total_urls,
      SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) AS ok_urls,
      SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS broken_urls,
      SUM(CASE WHEN COALESCE(md5_hash, '') != '' THEN 1 ELSE 0 END) AS md5_hashed_urls,
      SUM(CASE WHEN COALESCE(dhash, '') != '' THEN 1 ELSE 0 END) AS dhash_hashed_urls,
      MAX(probed_at) AS last_probed_at
    FROM photo_probe_cache
  `).get();
  const visionStats = db.prepare(`
    SELECT
      COUNT(*) AS cached_vision_audits,
      MAX(audited_at) AS last_audited_at
    FROM photo_vision_audit_cache
  `).get();
  const settings = getSettings();
  const geminiConfigured = Boolean(String(settings?.gemini_api_key || process.env.GEMINI_API_KEY || '').trim());

  return {
    probe_cache: {
      total_urls: Number(probeStats?.total_urls || 0),
      ok_urls: Number(probeStats?.ok_urls || 0),
      broken_urls: Number(probeStats?.broken_urls || 0),
      md5_hashed_urls: Number(probeStats?.md5_hashed_urls || 0),
      dhash_hashed_urls: Number(probeStats?.dhash_hashed_urls || 0),
      last_probed_at: probeStats?.last_probed_at || null
    },
    vision_cache: {
      cached_vision_audits: Number(visionStats?.cached_vision_audits || 0),
      last_audited_at: visionStats?.last_audited_at || null,
      gemini_vision_configured: geminiConfigured
    }
  };
}

/* ==================== BACKGROUND JOB TRACKER (NON-BLOCKING FOR 481 SKUs) ==================== */
let activePhotoAuditJob = null;

function getPhotoAuditJobStatus() {
  return activePhotoAuditJob ? { ...activePhotoAuditJob } : null;
}

function startBackgroundPhotoAuditJob({ mode = 'run_all', runnerFn, actor = 'Chris Aldridge' }) {
  if (activePhotoAuditJob && activePhotoAuditJob.status === 'running') {
    return { already_running: true, job: { ...activePhotoAuditJob } };
  }
  const jobId = `PAJ-${Date.now().toString(36).toUpperCase()}`;
  activePhotoAuditJob = {
    job_id: jobId,
    mode,
    actor,
    status: 'running',
    read_only: true,
    started_at: new Date().toISOString(),
    finished_at: null,
    progress: { phase: 'starting', completed: 0, total: 0 },
    summary: null,
    error: null
  };

  setImmediate(async () => {
    try {
      const result = await runnerFn((progress) => {
        if (activePhotoAuditJob && activePhotoAuditJob.job_id === jobId) {
          activePhotoAuditJob.progress = progress;
        }
      });
      if (activePhotoAuditJob && activePhotoAuditJob.job_id === jobId) {
        activePhotoAuditJob.status = 'completed';
        activePhotoAuditJob.finished_at = new Date().toISOString();
        activePhotoAuditJob.summary = result;
      }
    } catch (err) {
      if (activePhotoAuditJob && activePhotoAuditJob.job_id === jobId) {
        activePhotoAuditJob.status = 'error';
        activePhotoAuditJob.finished_at = new Date().toISOString();
        activePhotoAuditJob.error = err?.message || String(err);
      }
    }
  });

  return { already_running: false, job: { ...activePhotoAuditJob } };
}

module.exports = {
  DHASH_HAMMING_THRESHOLD,
  VALID_VISION_FRAME_TYPES,
  ensurePhotoAuditSchema,
  extractAuditPhotos,
  buildVisionCacheKey,
  computePerceptualDHash,
  hammingDistanceHex64,
  findR31PhotoReuseClusters,
  runRemoteImageProbeJob,
  runGeminiVisionPhotoAuditJob,
  loadPhotoAuditContextFromCache,
  getPhotoAuditCacheSummary,
  getPhotoAuditJobStatus,
  startBackgroundPhotoAuditJob
};
