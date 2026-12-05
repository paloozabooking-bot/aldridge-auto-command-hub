const fs = require('node:fs');
const path = require('node:path');
const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');
const { resolvePublicAppBaseUrl, isQrCardUrl } = require('./qr-card');

const UNIVERSAL_STOCK_PHOTO_DISCLOSURE =
  'Note: Secondary image (Photo 2), when shown, is a stock/reference illustration for part identification only; Photo 1 depicts the actual physical OEM part you will receive.';

const STOCK_BADGE_TEXT = 'REFERENCE / STOCK ILLUSTRATION - ACTUAL PART IN PHOTO 1';

function isStockReferencePhotoUrl(url) {
  return /\.ref2\.(jpe?g|png)(\?|$)/i.test(String(url || ''));
}

function ensureStockPhotoDisclosure(text, { html = false } = {}) {
  const raw = String(text || '').trim();
  if (/secondary\s+image\s*\(\s*photo\s*2\s*\)/i.test(raw)) {
    return raw;
  }
  if (html) {
    const htmlBlock = `<p style="margin-top:10px;padding:8px 10px;background:#f8fafc;border-left:3px solid #d97706;font-size:13px;color:#334155;">${UNIVERSAL_STOCK_PHOTO_DISCLOSURE}</p>`;
    return raw ? `${raw}\n${htmlBlock}` : htmlBlock;
  }
  return raw ? `${raw}\n\n${UNIVERSAL_STOCK_PHOTO_DISCLOSURE}` : UNIVERSAL_STOCK_PHOTO_DISCLOSURE;
}

/* ==================== CRISP 5x7 PIXEL FONT FOR DIRECT PIXEL BADGE STAMPING ==================== */
const FONT_5X7 = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  '0': [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  '1': [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  '2': [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
  '3': [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
  '4': [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  '5': [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  '6': [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  '7': [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  '8': [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  '9': [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
  'A': [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  'B': [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
  'C': [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
  'D': [0b11100, 0b10010, 0b10001, 0b10001, 0b10001, 0b10010, 0b11100],
  'E': [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
  'F': [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
  'G': [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01111],
  'H': [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  'I': [0b01110, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  'J': [0b00111, 0b00010, 0b00010, 0b00010, 0b10010, 0b10010, 0b01100],
  'K': [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
  'L': [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
  'M': [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
  'N': [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
  'O': [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  'P': [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
  'Q': [0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101],
  'R': [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
  'S': [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
  'T': [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
  'U': [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  'V': [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
  'W': [0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b11011, 0b10001],
  'X': [0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001],
  'Y': [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
  'Z': [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],
  '-': [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
  '/': [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
  ':': [0b00000, 0b00100, 0b00100, 0b00000, 0b00100, 0b00100, 0b00000],
  '.': [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00110, 0b00110],
  '#': [0b01010, 0b11111, 0b01010, 0b01010, 0b11111, 0b01010, 0b00000],
  '(': [0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010],
  ')': [0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000],
  '&': [0b01100, 0b10010, 0b10100, 0b01000, 0b10101, 0b10010, 0b01101],
  '|': [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100]
};

function fillRect(buf, w, h, x0, y0, rw, rh, r, g, b, alpha = 1) {
  const xStart = Math.max(0, Math.floor(x0));
  const yStart = Math.max(0, Math.floor(y0));
  const xEnd = Math.min(w, Math.floor(x0 + rw));
  const yEnd = Math.min(h, Math.floor(y0 + rh));
  for (let y = yStart; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const idx = (y * w + x) * 4;
      if (alpha >= 0.99) {
        buf[idx] = r;
        buf[idx + 1] = g;
        buf[idx + 2] = b;
        buf[idx + 3] = 255;
      } else {
        buf[idx] = Math.round(buf[idx] * (1 - alpha) + r * alpha);
        buf[idx + 1] = Math.round(buf[idx + 1] * (1 - alpha) + g * alpha);
        buf[idx + 2] = Math.round(buf[idx + 2] * (1 - alpha) + b * alpha);
        buf[idx + 3] = 255;
      }
    }
  }
}

function drawTextCentered(buf, w, h, text, centerY, scale, r, g, b) {
  const upper = String(text || '').toUpperCase().replace(/[^A-Z0-9 \-\/:.#()&|]/g, ' ');
  const charW = 6 * scale;
  const maxChars = Math.max(8, Math.floor((w - 24) / charW));
  const clipped = upper.length > maxChars ? `${upper.slice(0, maxChars - 2)}..` : upper;
  const totalW = clipped.length * charW - scale;
  const startX = Math.max(8, Math.floor((w - totalW) / 2));
  const startY = Math.max(4, Math.floor(centerY - (7 * scale) / 2));

  for (let i = 0; i < clipped.length; i++) {
    const glyph = FONT_5X7[clipped[i]] || FONT_5X7[' '];
    const gx = startX + i * charW;
    for (let row = 0; row < 7; row++) {
      const bits = glyph[row];
      for (let col = 0; col < 5; col++) {
        if (bits & (1 << (4 - col))) {
          fillRect(buf, w, h, gx + col * scale, startY + row * scale, scale, scale, r, g, b, 1);
        }
      }
    }
  }
}

function stampReferenceBadgeOnRgba(rgba, w, h, item) {
  // Choose crisp readable scale based on image width
  const bannerScale = Math.max(1, Math.min(4, Math.floor((w - 32) / (STOCK_BADGE_TEXT.length * 6))));
  const topBarH = Math.max(38, 7 * bannerScale + 22);
  const botBarH = Math.max(34, 7 * bannerScale + 18);

  // Top amber/navy warning ribbon
  fillRect(rgba, w, h, 0, 0, w, topBarH, 15, 23, 42, 0.92);
  fillRect(rgba, w, h, 0, topBarH - 4, w, 4, 217, 119, 6, 1);
  drawTextCentered(rgba, w, h, STOCK_BADGE_TEXT, Math.floor((topBarH - 4) / 2), bannerScale, 254, 243, 199);

  // Bottom identification strip
  const mpnLabel = item?.oem_part_number ? `OEM #${item.oem_part_number}` : (item?.sku || 'VERIFIED OEM');
  const botLine = `IDENTIFICATION REFERENCE ONLY  |  ${mpnLabel}  |  PHOTO 1 = ACTUAL PART`;
  const botScale = Math.max(1, Math.min(3, Math.floor((w - 28) / (botLine.length * 6))));
  fillRect(rgba, w, h, 0, h - botBarH, w, botBarH, 15, 23, 42, 0.90);
  fillRect(rgba, w, h, 0, h - botBarH, w, 3, 217, 119, 6, 1);
  drawTextCentered(rgba, w, h, botLine, h - Math.floor(botBarH / 2) + 1, botScale, 255, 255, 255);
}

function renderFallbackSpecIllustrationRgba(item, w = 960, h = 720) {
  const rgba = Buffer.alloc(w * h * 4);
  // Light clean slate card background
  fillRect(rgba, w, h, 0, 0, w, h, 248, 250, 252, 1);
  // Inner bordered spec card
  fillRect(rgba, w, h, 42, 92, w - 84, h - 178, 255, 255, 255, 1);
  fillRect(rgba, w, h, 42, 92, w - 84, 5, 217, 119, 6, 1);
  fillRect(rgba, w, h, 42, h - 91, w - 84, 3, 203, 213, 225, 1);
  fillRect(rgba, w, h, 42, 92, 3, h - 180, 203, 213, 225, 1);
  fillRect(rgba, w, h, w - 45, 92, 3, h - 180, 203, 213, 225, 1);

  const ymm = `${item?.fitment_years || ''} ${item?.fitment_make || ''} ${item?.fitment_model || ''}`.replace(/\s+/g, ' ').trim() || 'OEM VEHICLE FITMENT';
  const titleLine = String(item?.title || 'OEM Automotive Part').slice(0, 44);
  const mpnLine = item?.oem_part_number ? `OEM PART NUMBER: ${item.oem_part_number}` : `MASTER SKU: ${item?.sku || 'OEM'}`;
  const catLine = `CATEGORY: ${item?.category || 'OEM AUTO PARTS'}`;
  const shipLine = item?.shipping_class === 'local_pickup_only'
    ? 'FULFILLMENT: LOCAL PICKUP ONLY (WA 98467)'
    : `SHIPPING: PARCEL ${Number(item?.weight_lbs || 0)} LB (${item?.length_in || 0}X${item?.width_in || 0}X${item?.height_in || 0} IN)`;

  drawTextCentered(rgba, w, h, 'OEM PART IDENTIFICATION REFERENCE CARD', 148, 3, 30, 41, 59);
  fillRect(rgba, w, h, 160, 180, w - 320, 2, 226, 232, 240, 1);
  drawTextCentered(rgba, w, h, titleLine, 245, 3, 15, 23, 42);
  drawTextCentered(rgba, w, h, ymm, 315, 3, 217, 119, 6);
  drawTextCentered(rgba, w, h, mpnLine, 390, 3, 37, 99, 235);
  drawTextCentered(rgba, w, h, catLine, 455, 2, 71, 85, 105);
  drawTextCentered(rgba, w, h, shipLine, 505, 2, 71, 85, 105);
  drawTextCentered(rgba, w, h, 'SEE PHOTO 1 FOR ACTUAL PHYSICAL PART CONDITION', 575, 2, 180, 83, 9);

  stampReferenceBadgeOnRgba(rgba, w, h, item);
  return { data: rgba, width: w, height: h };
}

function buildStockSearchQueries(item = {}) {
  const mpn = String(item.oem_part_number || '').trim();
  const make = String(item.fitment_make || '').trim();
  const model = String(item.fitment_model || '').trim();
  const cleanTitle = String(item.title || '')
    .replace(/\b(19|20)\d{2}\b/g, '')
    .replace(/\b(oem|used|genuine|tested|tested used|factory)\b/gi, '')
    .replace(/[^a-zA-Z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const partCore = cleanTitle
    .replace(new RegExp(`\\b${make.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), '')
    .replace(new RegExp(`\\b${model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), '')
    .replace(/\s+/g, ' ')
    .trim();

  const queries = [];
  if (mpn && make) queries.push(`${make} ${mpn} ${partCore}`.trim());
  if (make && model && partCore) queries.push(`${make} ${model} ${partCore}`.trim());
  if (partCore) queries.push(`automotive ${partCore}`.trim());
  return [...new Set(queries.filter((q) => q.length >= 4))];
}

function decodeImageBufferToRgba(buf, contentType = '') {
  const isPng = contentType.includes('png') || (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47);
  if (isPng) {
    const png = PNG.sync.read(buf);
    return { data: Buffer.from(png.data), width: png.width, height: png.height };
  }
  const decoded = jpeg.decode(buf, { useTArray: true, maxMemoryUsageInMB: 128 });
  return { data: Buffer.from(decoded.data), width: decoded.width, height: decoded.height };
}

async function tryFetchOnlineStockImage(item, fetchImpl = fetch) {
  const queries = buildStockSearchQueries(item);
  for (const q of queries.slice(0, 2)) {
    // 1. Wikimedia Commons clean public automotive part images (thumbnail JPEG <= 1024px)
    try {
      const apiUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=5&gsrsearch=${encodeURIComponent(q)}&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=960&format=json`;
      const res = await fetchImpl(apiUrl, {
        headers: { 'User-Agent': 'AldridgeAutoCommandHub/33.2 (https://aldridgeautosupply.com)' },
        signal: AbortSignal.timeout(4500)
      });
      if (res.ok) {
        const json = await res.json();
        const pages = Object.values(json?.query?.pages || {});
        for (const p of pages) {
          const info = p?.imageinfo?.[0];
          const imgUrl = info?.thumburl || info?.url || '';
          const mime = String(info?.mime || '').toLowerCase();
          if (!imgUrl || /drive\.google\.com|\.qr\.png/i.test(imgUrl)) continue;
          if (!mime.includes('jpeg') && !mime.includes('jpg') && !mime.includes('png')) continue;
          const imgRes = await fetchImpl(imgUrl, {
            headers: { 'User-Agent': 'AldridgeAutoCommandHub/33.2' },
            signal: AbortSignal.timeout(5000)
          });
          if (!imgRes.ok) continue;
          const ct = String(imgRes.headers.get('content-type') || mime).toLowerCase();
          const buf = Buffer.from(await imgRes.arrayBuffer());
          if (buf.length < 8000 || buf.length > 8 * 1024 * 1024) continue;
          const decoded = decodeImageBufferToRgba(buf, ct);
          if (decoded.width >= 240 && decoded.height >= 160) {
            return { ...decoded, source: 'wikimedia_commons', sourceUrl: imgUrl, query: q };
          }
        }
      }
    } catch (_) {
      // Fall through cleanly
    }

    // 2. Openverse clean public-license image search fallback
    try {
      const ovUrl = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(q)}&page_size=4`;
      const res = await fetchImpl(ovUrl, {
        headers: { 'User-Agent': 'AldridgeAutoCommandHub/33.2' },
        signal: AbortSignal.timeout(4500)
      });
      if (res.ok) {
        const json = await res.json();
        for (const r of (json?.results || [])) {
          const imgUrl = r.thumbnail || r.url || '';
          if (!imgUrl || /drive\.google\.com|\.qr\.png/i.test(imgUrl)) continue;
          const imgRes = await fetchImpl(imgUrl, {
            headers: { 'User-Agent': 'AldridgeAutoCommandHub/33.2' },
            signal: AbortSignal.timeout(5000)
          });
          if (!imgRes.ok) continue;
          const ct = String(imgRes.headers.get('content-type') || '').toLowerCase();
          if (!ct.includes('jpeg') && !ct.includes('jpg') && !ct.includes('png')) continue;
          const buf = Buffer.from(await imgRes.arrayBuffer());
          if (buf.length < 8000 || buf.length > 8 * 1024 * 1024) continue;
          const decoded = decodeImageBufferToRgba(buf, ct);
          if (decoded.width >= 240 && decoded.height >= 160) {
            return { ...decoded, source: 'openverse', sourceUrl: imgUrl, query: q };
          }
        }
      }
    } catch (_) {
      // Fall through cleanly
    }
  }
  return null;
}

/**
 * Fetches a clean online stock/reference image (or renders a crisp OEM spec reference card fallback),
 * stamps "REFERENCE / STOCK ILLUSTRATION - ACTUAL PART IN PHOTO 1" directly onto the pixels,
 * and saves <SKU>.ref2.jpg into uploadsDir.
 */
async function fetchAndStampStockReferencePhoto(item, opts = {}) {
  const uploadsDir = opts.uploadsDir || path.join(__dirname, '..', 'data', 'uploads');
  if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

  const sku = String(item?.sku || 'ALD-PART').trim();
  const safeSku = sku.replace(/[^A-Za-z0-9._-]/g, '_');
  const fileName = `${safeSku}.ref2.jpg`;
  const absPath = path.join(uploadsDir, fileName);
  const settings = opts.settings || {};
  const baseUrl = String(opts.baseUrl || resolvePublicAppBaseUrl(settings)).replace(/\/+$/, '');

  let imgObj = null;
  let source = 'oem_spec_illustration';
  let sourceUrl = '';
  let query = '';

  if (opts.skipOnlineLookup !== true) {
    const online = await tryFetchOnlineStockImage(item, opts.fetchImpl || fetch);
    if (online) {
      imgObj = { data: online.data, width: online.width, height: online.height };
      stampReferenceBadgeOnRgba(imgObj.data, imgObj.width, imgObj.height, item);
      source = online.source;
      sourceUrl = online.sourceUrl;
      query = online.query;
    }
  }

  if (!imgObj) {
    imgObj = renderFallbackSpecIllustrationRgba(item, 960, 720);
  }

  const encoded = jpeg.encode({ data: imgObj.data, width: imgObj.width, height: imgObj.height }, 88);
  fs.writeFileSync(absPath, encoded.data);

  return {
    ok: true,
    sku,
    fileName,
    absPath,
    relativeUrl: `/uploads/${fileName}`,
    publicUrl: `${baseUrl}/uploads/${fileName}`,
    source,
    sourceUrl,
    query,
    width: imgObj.width,
    height: imgObj.height,
    bytes: encoded.data.length,
    badge_text: STOCK_BADGE_TEXT
  };
}

/**
 * Strictly keeps Photo 1 as our actual physical part photo, strips any old .ref2.jpg,
 * and inserts the stamped stock/reference photo cleanly as Photo 2 (index 1).
 */
function insertStockPhotoAsPhoto2(existingPhotos, refPhotoUrl) {
  const rawList = Array.isArray(existingPhotos) ? existingPhotos : [];
  const cleanPhysical = rawList
    .map((u) => String(u || '').trim())
    .filter((u) => u && !isQrCardUrl(u) && !isStockReferencePhotoUrl(u) && !/drive\.google\.com/i.test(u));

  if (!refPhotoUrl || cleanPhysical.length === 0) {
    return cleanPhysical;
  }
  const [photo1, ...otherPhysical] = cleanPhysical;
  return [photo1, refPhotoUrl, ...otherPhysical];
}

module.exports = {
  UNIVERSAL_STOCK_PHOTO_DISCLOSURE,
  STOCK_BADGE_TEXT,
  isStockReferencePhotoUrl,
  ensureStockPhotoDisclosure,
  fetchAndStampStockReferencePhoto,
  insertStockPhotoAsPhoto2
};
