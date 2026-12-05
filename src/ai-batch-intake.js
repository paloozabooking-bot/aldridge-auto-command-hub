const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFile, execFileSync } = require('node:child_process');

const {
  db,
  getSettings,
  generateSecurityCode,
  computeShippingClass,
  validateVinStrict,
  isAllowedActiveDonorVehicle,
  validatePartCompliance,
  validateInventoryItemForPublish,
  logSync
} = require('./db');
const { resolvePartTaxonomyAndMetafields, sanitizeVerifiedMpn } = require('./taxonomy');
const {
  resolveCategoryBookTimeLabor,
  resolvePartDimensionsAndWeight,
  buildRichStructuredDescription,
  stripDriveUrlsFromPublicText,
  stripOffPlatformViolations,
  deduplicateCatalog
} = require('./catalog-enrichment');
const { isCounterfeitMpn, cleanListingTitle, isNonPartReferenceListing } = require('./audit-sanitizer');
const { pushSingleItemToShopify } = require('./exporters');
const {
  createVinIntakeVehicleSession,
  decodeVinLiveNhtsa
} = require('./vin-intake-aggregator');
const {
  TITLE_CHECK_VIN_SENTINEL,
  isTitleCheckSessionVin,
  parseFolderYearMakeModel,
  extractIsoVinCandidates,
  detectFolderVinConflict,
  buildAutoBinPrefix,
  extractLegacySkuPrefix,
  deriveSmartGroupKey,
  checkSoldOrderAndSrsBlocklist
} = require('./dedupe');
const { ensureStockPhotoDisclosure } = require('./stock-reference-photo');
const {
  SHOP_LABOR_RATE_STANDARD,
  computeItemSpecificBookLabor,
  computeItemSpecificMarketPricing,
  buildItemSpecificBayInstallDisclaimer,
  ensureBayInstallDisclaimerInDescription
} = require('./item-pricing-labor-engine');

const SHOP_LABOR_RATE_LOCKED = SHOP_LABOR_RATE_STANDARD;

/* ==================== 1. IMAGE / VIDEO / ZIP MAGIC-BYTE VALIDATION ==================== */
function detectBinaryFormat(buf, filenameHint = '') {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // ZIP: PK\x03\x04 or PK\x05\x06
  if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) {
    return { kind: 'zip', ext: 'zip', mime: 'application/zip' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { kind: 'image', ext: 'jpg', mime: 'image/jpeg' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { kind: 'image', ext: 'png', mime: 'image/png' };
  }
  // WebP: RIFF....WEBP
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { kind: 'image', ext: 'webp', mime: 'image/webp' };
  }
  // GIF: GIF87a / GIF89a
  if (buf.toString('ascii', 0, 4) === 'GIF8') {
    return { kind: 'image', ext: 'gif', mime: 'image/gif' };
  }
  // MP4 / MOV / M4V / 3GP: ....ftyp
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const ext = /\.mov$/i.test(filenameHint) ? 'mov' : 'mp4';
    return { kind: 'video', ext, mime: ext === 'mov' ? 'video/quicktime' : 'video/mp4' };
  }
  // WebM / MKV: 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { kind: 'video', ext: 'webm', mime: 'video/webm' };
  }
  // AVI: RIFF....AVI
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 11) === 'AVI') {
    return { kind: 'video', ext: 'avi', mime: 'video/x-msvideo' };
  }
  if (/\.(mp4|mov|m4v|webm|3gp|avi)$/i.test(filenameHint)) {
    const ext = path.extname(filenameHint).slice(1).toLowerCase() || 'mp4';
    return { kind: 'video', ext, mime: `video/${ext === 'mov' ? 'quicktime' : ext}` };
  }
  return null;
}

/* ==================== 1B. SERVER-SIDE VIDEO KEYFRAME EXTRACTOR (FFMPEG) ==================== */
function extractVideoKeyFrames(videoBuf, filename = 'clip.mp4', { maxFrames = 4, folderName = '', sourceLabel = 'video_upload' } = {}) {
  const images = [];
  const skipped = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aldridge-vid-'));
  const ext = path.extname(filename || '.mp4').replace(/[^.a-z0-9]/gi, '') || '.mp4';
  const inPath = path.join(tmpDir, `input${ext}`);
  const outPattern = path.join(tmpDir, 'frame_%02d.jpg');
  const videoKey = `${path.basename(filename || 'clip', ext).replace(/[^a-z0-9_-]/gi, '_')}_${crypto.randomBytes(3).toString('hex')}`;

  try {
    fs.writeFileSync(inPath, videoBuf);
    try {
      execFileSync(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-y', '-i', inPath, '-vf', "fps=1/2,scale='min(1280,iw)':-2", '-frames:v', String(maxFrames), '-q:v', '4', outPattern],
        { timeout: 25000 }
      );
    } catch (_) {
      // Fallback for ultra-short clips (< 2 seconds): grab first keyframe(s) directly
      execFileSync(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-y', '-i', inPath, '-vf', "scale='min(1280,iw)':-2", '-frames:v', String(Math.min(2, maxFrames)), '-q:v', '4', outPattern],
        { timeout: 20000 }
      );
    }

    const frameFiles = fs.readdirSync(tmpDir)
      .filter((f) => /^frame_\d+\.jpg$/i.test(f))
      .sort();

    for (let i = 0; i < frameFiles.length; i++) {
      const fBuf = fs.readFileSync(path.join(tmpDir, frameFiles[i]));
      if (fBuf.length < 64) continue;
      const stem = path.basename(filename || 'video', ext);
      images.push({
        buffer: fBuf,
        ext: 'jpg',
        mime: 'image/jpeg',
        filename: `${stem}_frame_${i + 1}.jpg`,
        folderName,
        source: sourceLabel,
        videoSourceKey: videoKey,
        sha256: crypto.createHash('sha256').update(fBuf).digest('hex')
      });
    }

    if (!images.length) {
      skipped.push({ filename, reason: 'Could not extract readable key frames from video clip.' });
    }
  } catch (err) {
    skipped.push({
      filename,
      reason: `Video frame extraction unavailable (${err.code === 'ENOENT' ? 'ffmpeg not installed on host' : err.message}). Upload JPEG/PNG photos or extract frames client-side.`
    });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }

  return { images, skipped };
}

/* ==================== 2. ZERO-DEPENDENCY MULTIPART/FORM-DATA PARSER ==================== */
function parseMultipartFormData(bodyBuf, contentType = '') {
  const m = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!m) {
    const err = new Error('Missing multipart/form-data boundary.');
    err.statusCode = 400;
    throw err;
  }
  const boundary = m[1] || m[2];
  const delim = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = [];

  let pos = bodyBuf.indexOf(delim);
  while (pos !== -1) {
    pos += delim.length;
    if (bodyBuf[pos] === 0x2d && bodyBuf[pos + 1] === 0x2d) break;
    if (bodyBuf[pos] === 0x0d && bodyBuf[pos + 1] === 0x0a) pos += 2;

    const nextPos = bodyBuf.indexOf(delim, pos);
    if (nextPos === -1) break;

    const partBuf = bodyBuf.subarray(pos, nextPos);
    const headerEnd = partBuf.indexOf(Buffer.from('\r\n\r\n'));
    if (headerEnd !== -1) {
      const headerStr = partBuf.subarray(0, headerEnd).toString('utf8');
      let content = partBuf.subarray(headerEnd + 4);
      if (content.length >= 2 && content[content.length - 2] === 0x0d && content[content.length - 1] === 0x0a) {
        content = content.subarray(0, content.length - 2);
      }

      const nameMatch = headerStr.match(/name="([^"]+)"/i);
      const filenameMatch = headerStr.match(/filename="([^"]*)"/i);
      const ctMatch = headerStr.match(/content-type:\s*([^\r\n]+)/i);

      if (nameMatch) {
        const fieldName = nameMatch[1];
        if (filenameMatch && filenameMatch[1]) {
          files.push({
            field: fieldName,
            filename: filenameMatch[1],
            mime: ctMatch ? ctMatch[1].trim() : 'application/octet-stream',
            buffer: Buffer.from(content)
          });
        } else {
          fields[fieldName] = content.toString('utf8');
        }
      }
    }
    pos = nextPos;
  }

  return { fields, files };
}

/* ==================== 3. PURE-NODE ZIP ARCHIVE EXTRACTOR ==================== */
function extractImagesFromZipBuffer(zipBuf, { maxFiles = 75, maxTotalBytes = 80 * 1024 * 1024, sourceLabel = 'zip_upload' } = {}) {
  const images = [];
  const skipped = [];
  const allEntryNames = [];
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    return { images, skipped: [{ filename: sourceLabel, reason: 'Invalid or empty ZIP archive.' }], allEntryNames };
  }

  const maxCommentScan = Math.min(zipBuf.length, 65557);
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= zipBuf.length - maxCommentScan; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    return { images, skipped: [{ filename: sourceLabel, reason: 'ZIP End-of-Central-Directory header not found.' }], allEntryNames };
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;
  let extractedBytes = 0;

  for (let i = 0; i < totalEntries && cursor + 46 <= zipBuf.length; i++) {
    if (zipBuf.readUInt32LE(cursor) !== 0x02014b50) break;

    const method = zipBuf.readUInt16LE(cursor + 10);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);

    const rawName = zipBuf.toString('utf8', cursor + 46, cursor + 46 + nameLen);
    cursor += 46 + nameLen + extraLen + commentLen;
    if (rawName) allEntryNames.push(rawName);

    if (
      !rawName ||
      rawName.endsWith('/') ||
      rawName.includes('__MACOSX/') ||
      rawName.includes('..') ||
      path.basename(rawName).startsWith('.')
    ) {
      continue;
    }

    if (images.length >= maxFiles) {
      skipped.push({ filename: rawName, reason: `Batch limit (${maxFiles} photos) reached.` });
      continue;
    }

    if (uncompSize > 30 * 1024 * 1024 || extractedBytes + uncompSize > maxTotalBytes) {
      skipped.push({ filename: rawName, reason: 'File exceeds safe extraction size limit.' });
      continue;
    }

    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      skipped.push({ filename: rawName, reason: 'Corrupted local ZIP header.' });
      continue;
    }

    const lNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.length) {
      skipped.push({ filename: rawName, reason: 'Truncated ZIP entry data.' });
      continue;
    }

    let fileBuf = null;
    try {
      const compSlice = zipBuf.subarray(dataStart, dataEnd);
      if (method === 0) {
        fileBuf = Buffer.from(compSlice);
      } else if (method === 8) {
        fileBuf = zlib.inflateRawSync(compSlice);
      } else {
        skipped.push({ filename: rawName, reason: `Unsupported ZIP compression method (${method}).` });
        continue;
      }
    } catch (zErr) {
      skipped.push({ filename: rawName, reason: `Decompression failed: ${zErr.message}` });
      continue;
    }

    const parts = rawName.replace(/\\/g, '/').split('/').filter(Boolean);
    const filename = parts[parts.length - 1];
    const folderName = parts.length >= 2 ? parts[parts.length - 2] : '';
    const fmt = detectBinaryFormat(fileBuf, filename);
    if (!fmt) continue;

    if (fmt.kind === 'video') {
      const vf = extractVideoKeyFrames(fileBuf, filename, { folderName, sourceLabel: `${sourceLabel}:video` });
      images.push(...vf.images);
      skipped.push(...vf.skipped);
      extractedBytes += fileBuf.length;
      continue;
    }
    if (fmt.kind !== 'image') continue;

    extractedBytes += fileBuf.length;
    images.push({
      buffer: fileBuf,
      ext: fmt.ext,
      mime: fmt.mime,
      filename,
      folderName,
      source: sourceLabel,
      sha256: crypto.createHash('sha256').update(fileBuf).digest('hex')
    });
  }

  return { images, skipped, allEntryNames };
}

/* ==================== 4. GOOGLE DRIVE FOLDER TITLE, VIN & FILE FETCHER ==================== */
function validateFullDriveUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return { valid: false, error: 'Google Drive URL is empty.' };
  if (/\.{3}|…/.test(s)) {
    return {
      valid: false,
      error: 'Shortened or truncated Google Drive URL detected ("..."). Copy the full URL directly from your browser address bar (e.g. https://drive.google.com/drive/folders/<FOLDER_ID>).'
    };
  }
  if (!/^https?:\/\/drive\.google\.com\//i.test(s)) {
    return {
      valid: false,
      error: 'Enter a full https://drive.google.com/drive/folders/<ID> or https://drive.google.com/file/d/<ID>/view URL.'
    };
  }
  const folderMatch = s.match(/drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?folders\/|embeddedfolderview\?id=)([A-Za-z0-9_-]{18,})/i);
  if (folderMatch) {
    return { valid: true, target: { type: 'folder', id: folderMatch[1], url: s } };
  }
  const fileMatch = s.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#]*&)?id=)([A-Za-z0-9_-]{18,})/i);
  if (fileMatch) {
    return { valid: true, target: { type: 'file', id: fileMatch[1], url: s } };
  }
  return {
    valid: false,
    error: 'Invalid or incomplete Google Drive folder/file ID. Make sure you pasted the complete URL (e.g. https://drive.google.com/drive/folders/1JexH2KFk9Z0TQi_CubZQWHNlPhKiPPP9).'
  };
}

function parseGoogleDriveTarget(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return null;
  if (/\.{3}|…/.test(s)) return null;

  const folderMatch = s.match(/drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?folders\/|embeddedfolderview\?id=)([A-Za-z0-9_-]{10,})/i);
  if (folderMatch) {
    return { type: 'folder', id: folderMatch[1], url: s };
  }
  const fileMatch = s.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#]*&)?id=)([A-Za-z0-9_-]{10,})/i);
  if (fileMatch) {
    return { type: 'file', id: fileMatch[1], url: s };
  }
  if (/^https?:\/\//i.test(s) && !/drive\.google\.com/i.test(s)) {
    return { type: 'direct_url', id: '', url: s };
  }
  return null;
}

function tryGdriveCliJson(args = []) {
  try {
    const out = execFileSync('gdrive', [...args, '--json'], {
      timeout: 20000,
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore']
    }).toString('utf8');
    return JSON.parse(out);
  } catch (_) {
    return null;
  }
}

function tryGdriveCliDownload(fileId) {
  return new Promise((resolve) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aldridge-gd-'));
    const outPath = path.join(tmpDir, 'file.bin');
    execFile('gdrive', ['readonly', 'download', fileId, '--out', outPath], { timeout: 30000 }, (err) => {
      let buf = null;
      try {
        if (!err && fs.existsSync(outPath)) {
          buf = Buffer.from(fs.readFileSync(outPath));
        }
      } catch (_) {}
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
      resolve(buf);
    });
  });
}

async function fetchGoogleDriveFolderTitle(folderId, { fetchImpl = fetch } = {}) {
  const apiKey = String(process.env.GOOGLE_DRIVE_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  const bearer = String(process.env.GOOGLE_DRIVE_ACCESS_TOKEN || '').trim();

  // 1) Official Drive API v3 metadata (when API key or OAuth token is configured)
  if (apiKey || bearer) {
    try {
      const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType${apiKey ? `&key=${encodeURIComponent(apiKey)}` : ''}`;
      const r = await fetchImpl(url, {
        headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
        signal: AbortSignal.timeout(10000)
      });
      if (r.ok) {
        const j = await r.json();
        if (j?.name) return String(j.name).trim();
      }
    } catch (_) {}
  }

  // 2) Public Drive folder HTML <title> extraction ("1996 Toyota Camry 4T1BE32KX5U017300 - Google Drive")
  try {
    const r = await fetchImpl(`https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`, {
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AldridgeAutoCommandHub/v26)' },
      signal: AbortSignal.timeout(10000)
    });
    if (r.ok) {
      const html = await r.text();
      const tm = html.match(/<title>([^<]+)<\/title>/i);
      const rawTitle = tm ? tm[1].replace(/\s*-\s*Google\s+Drive\s*$/i, '').trim() : '';
      if (rawTitle && !/google\s+drive|sign[\s-]*in|access\s+denied|accounts\.google/i.test(rawTitle)) {
        return rawTitle;
      }
    }
  } catch (_) {}

  // 3) Local authenticated gdrive CLI fallback (when available on host)
  const info = tryGdriveCliJson(['readonly', 'info', folderId]);
  if (info?.name) return String(info.name).trim();

  return '';
}

async function downloadDriveFileBinary(fileId, fallbackName = '', fetchImpl = fetch, { preferCli = false } = {}) {
  const isArchiveOrVideo = /\.(zip|mp4|mov|webm|m4v|3gp)$/i.test(String(fallbackName || ''));

  if (preferCli && isArchiveOrVideo) {
    const cliBuf = await tryGdriveCliDownload(fileId);
    if (cliBuf) {
      const fmt = detectBinaryFormat(cliBuf, fallbackName);
      if (fmt) {
        return { ok: true, buffer: cliBuf, format: fmt, filename: fallbackName || `drive_${fileId}.${fmt.ext}` };
      }
    }
  }

  const bearer = String(process.env.GOOGLE_DRIVE_ACCESS_TOKEN || '').trim();
  const urls = [];

  // For images (including .heic iPhone photos!), prefer Google Drive's fast 1200px JPEG thumbnail FIRST:
  // ~60-150KB instead of 4-8MB raw camera files -> 30x less RAM (zero OOM on 512MB containers), 8x faster Gemini Vision & auto-converts HEIC->JPEG!
  if (!isArchiveOrVideo) {
    urls.push({
      url: `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w1200`,
      headers: {},
      isThumb: true
    });
  }
  if (bearer) {
    urls.push({
      url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      headers: { Authorization: `Bearer ${bearer}` }
    });
  }
  urls.push(
    { url: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`, headers: {} },
    { url: `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}&confirm=t`, headers: {} }
  );

  for (const item of urls) {
    try {
      const resp = await fetchImpl(item.url, {
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AldridgeAutoCommandHub/v29)', ...item.headers },
        signal: AbortSignal.timeout(20000)
      });
      if (!resp.ok) continue;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 256) continue;
      const disp = String(resp.headers?.get?.('content-disposition') || '');
      const fnMatch = disp.match(/filename\*?=(?:UTF-8''|")?([^";\r\n]+)/i);
      let guessedName = fnMatch ? decodeURIComponent(fnMatch[1].replace(/"/g, '').trim()) : fallbackName;
      if (item.isThumb && /\.heic$/i.test(guessedName)) {
        guessedName = guessedName.replace(/\.heic$/i, '.jpg');
      }
      const fmt = detectBinaryFormat(buf, guessedName);
      if (fmt) {
        return { ok: true, buffer: buf, format: fmt, filename: guessedName || `drive_${fileId}.${fmt.ext}` };
      }

      if (item.isThumb) continue;

      const text = buf.toString('utf8', 0, Math.min(buf.length, 24000));
      const confirmMatch = text.match(/confirm=([0-9A-Za-z_-]+)/i);
      const uuidMatch = text.match(/name="uuid"\s+value="([^"]+)"/i);
      if (confirmMatch) {
        const retryUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=${encodeURIComponent(confirmMatch[1])}${uuidMatch ? `&uuid=${encodeURIComponent(uuidMatch[1])}` : ''}`;
        const r2 = await fetchImpl(retryUrl, {
          redirect: 'follow',
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AldridgeAutoCommandHub/v29)' },
          signal: AbortSignal.timeout(25000)
        });
        if (r2.ok) {
          const buf2 = Buffer.from(await r2.arrayBuffer());
          const fmt2 = detectBinaryFormat(buf2, guessedName);
          if (fmt2) {
            return { ok: true, buffer: buf2, format: fmt2, filename: guessedName || `drive_${fileId}.${fmt2.ext}` };
          }
        }
      }
    } catch (_) {}
  }

  // Fallback to authenticated host gdrive CLI if present
  const cliBuf = await tryGdriveCliDownload(fileId);
  if (cliBuf) {
    const fmt = detectBinaryFormat(cliBuf, fallbackName);
    if (fmt) {
      return { ok: true, buffer: cliBuf, format: fmt, filename: fallbackName || `drive_${fileId}.${fmt.ext}` };
    }
  }

  return { ok: false, error: `Could not download binary image/video/ZIP for Google Drive ID ${fileId} (set sharing to "Anyone with the link can view" or download as .zip).` };
}

async function fetchImagesFromGoogleDriveUrl(driveUrl, { maxFiles = 400, offset = 0, fetchImpl = fetch, metadataOnly = false } = {}) {
  const target = parseGoogleDriveTarget(driveUrl);
  if (!target) {
    return { folder_title: '', discovered_filenames: [], images: [], skipped: [{ filename: driveUrl, reason: 'Unrecognized Google Drive or file URL.' }] };
  }

  const images = [];
  const skipped = [];
  const discoveredFilenames = [];

  if (target.type === 'direct_url') {
    if (metadataOnly) {
      const name = path.basename(new URL(target.url).pathname) || '';
      return { folder_title: decodeURIComponent(name), discovered_filenames: name ? [decodeURIComponent(name)] : [], images: [], skipped: [] };
    }
    try {
      const resp = await fetchImpl(target.url, {
        redirect: 'follow',
        headers: { 'User-Agent': 'AldridgeAutoCommandHub/v26' },
        signal: AbortSignal.timeout(25000)
      });
      if (!resp.ok) {
        return { folder_title: '', discovered_filenames: [], images, skipped: [{ filename: target.url, reason: `HTTP ${resp.status} fetching direct URL.` }] };
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      const urlName = decodeURIComponent(path.basename(new URL(target.url).pathname) || 'remote.jpg');
      const fmt = detectBinaryFormat(buf, urlName);
      if (!fmt) {
        return { folder_title: urlName, discovered_filenames: [urlName], images, skipped: [{ filename: target.url, reason: 'URL did not return a valid image, video, or ZIP archive.' }] };
      }
      if (fmt.kind === 'zip') {
        const unpacked = extractImagesFromZipBuffer(buf, { maxFiles, sourceLabel: `drive_zip:${urlName}` });
        return { folder_title: urlName, discovered_filenames: unpacked.allEntryNames, images: unpacked.images, skipped: unpacked.skipped };
      }
      if (fmt.kind === 'video') {
        const vf = extractVideoKeyFrames(buf, urlName, { sourceLabel: 'remote_video' });
        return { folder_title: urlName, discovered_filenames: [urlName], images: vf.images, skipped: vf.skipped };
      }
      images.push({
        buffer: buf,
        ext: fmt.ext,
        mime: fmt.mime,
        filename: urlName,
        folderName: '',
        source: 'remote_url',
        sha256: crypto.createHash('sha256').update(buf).digest('hex')
      });
      return { folder_title: urlName, discovered_filenames: [urlName], images, skipped };
    } catch (err) {
      return { folder_title: '', discovered_filenames: [], images, skipped: [{ filename: target.url, reason: `Failed fetching URL: ${err.message}` }] };
    }
  }

  if (target.type === 'file') {
    const dl = await downloadDriveFileBinary(target.id, '', fetchImpl);
    if (!dl.ok) {
      return { folder_title: '', discovered_filenames: [], images, skipped: [{ filename: target.url, reason: dl.error }] };
    }
    if (dl.format.kind === 'zip') {
      const unpacked = extractImagesFromZipBuffer(dl.buffer, { maxFiles, sourceLabel: `drive_zip:${dl.filename}` });
      return { folder_title: dl.filename, discovered_filenames: unpacked.allEntryNames, images: unpacked.images, skipped: unpacked.skipped };
    }
    if (dl.format.kind === 'video') {
      const vf = extractVideoKeyFrames(dl.buffer, dl.filename, { sourceLabel: 'google_drive_video' });
      return { folder_title: dl.filename, discovered_filenames: [dl.filename], images: vf.images, skipped: vf.skipped };
    }
    images.push({
      buffer: dl.buffer,
      ext: dl.format.ext,
      mime: dl.format.mime,
      filename: dl.filename,
      folderName: '',
      source: 'google_drive_file',
      sha256: crypto.createHash('sha256').update(dl.buffer).digest('hex')
    });
    return { folder_title: dl.filename, discovered_filenames: [dl.filename], images, skipped };
  }

  // Folder mode: fetch folder title FIRST (so VIN in folder name like "1996 Toyota Camry 4T1BE32KX5U017300" is extracted!)
  const folderTitle = await fetchGoogleDriveFolderTitle(target.id, { fetchImpl });

  const discoveredFiles = [];
  let discoveredViaCli = false;
  const apiKey = String(process.env.GOOGLE_DRIVE_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  const bearer = String(process.env.GOOGLE_DRIVE_ACCESS_TOKEN || '').trim();

  if (apiKey || bearer) {
    try {
      const q = encodeURIComponent(`'${target.id}' in parents and trashed = false`);
      const apiUrl = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,mimeType)&pageSize=${Math.min(100, maxFiles * 2)}${apiKey ? `&key=${encodeURIComponent(apiKey)}` : ''}`;
      const r = await fetchImpl(apiUrl, {
        headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
        signal: AbortSignal.timeout(15000)
      });
      if (r.ok) {
        const json = await r.json();
        for (const f of json.files || []) {
          if (/^(image|video)\//i.test(f.mimeType || '') || /zip/i.test(f.mimeType || '') || /\.(jpe?g|png|webp|heic|mp4|mov|webm|zip)$/i.test(f.name || '')) {
            discoveredFiles.push({ id: f.id, name: f.name || '' });
          }
        }
      }
    } catch (_) {}
  }

  if (!discoveredFiles.length) {
    try {
      const embedUrl = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(target.id)}#list`;
      const resp = await fetchImpl(embedUrl, {
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AldridgeAutoCommandHub/v29)' },
        signal: AbortSignal.timeout(15000)
      });
      if (resp.ok) {
        const html = await resp.text();
        const seenIds = new Set();
        const entryRegex = /\/file\/d\/([A-Za-z0-9_-]{10,})\/view[^>]*>([\s\S]*?)<\/a>/gi;
        let m;
        while ((m = entryRegex.exec(html)) !== null) {
          const id = m[1];
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          const cleanName = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, '').trim());
          discoveredFiles.push({ id, name: cleanName || `drive_${id}.jpg` });
        }
        if (!discoveredFiles.length) {
          const idRegex = /id="entry-([A-Za-z0-9_-]{10,})"[\s\S]{0,600}?flip-entry-title">([^<]+)</gi;
          while ((m = idRegex.exec(html)) !== null) {
            if (seenIds.has(m[1])) continue;
            seenIds.add(m[1]);
            discoveredFiles.push({ id: m[1], name: decodeHtmlEntities(m[2].trim()) });
          }
        }
      }
    } catch (err) {
      skipped.push({ filename: target.url, reason: `Could not read Google Drive folder: ${err.message}` });
    }
  }

  // Fallback to authenticated host gdrive CLI if available
  if (!discoveredFiles.length) {
    const cliList = tryGdriveCliJson(['readonly', 'ls', target.id, '--max', String(maxFiles)]);
    if (Array.isArray(cliList)) {
      discoveredViaCli = true;
      for (const f of cliList) {
        if (/^(image|video)\//i.test(f.mimeType || '') || /zip/i.test(f.mimeType || '') || /\.(jpe?g|png|webp|heic|mp4|mov|webm|zip)$/i.test(f.name || '')) {
          discoveredFiles.push({ id: f.id, name: f.name || '' });
        }
      }
    }
  }

  for (const df of discoveredFiles) discoveredFilenames.push(df.name);
  if (metadataOnly) {
    return { folder_title: folderTitle, total_discovered_files: discoveredFiles.length, discovered_filenames: discoveredFilenames, images: [], skipped };
  }

  if (!discoveredFiles.length) {
    skipped.push({
      filename: target.url,
      reason: 'No publicly readable images, videos, or ZIP files found in this Google Drive folder. Set Drive sharing to "Anyone with the link can view" (or configure GOOGLE_DRIVE_API_KEY) or download the folder as a .zip and drop it above.'
    });
    return { folder_title: folderTitle, total_discovered_files: 0, discovered_filenames: discoveredFilenames, images, skipped };
  }

  const startIdx = Math.max(0, Number(offset || 0));
  const batchList = discoveredFiles.slice(startIdx, startIdx + maxFiles);
  const CONCURRENCY = 8;
  for (let start = 0; start < batchList.length; start += CONCURRENCY) {
    const chunk = batchList.slice(start, start + CONCURRENCY);
    const results = await Promise.all(
      chunk.map((df) =>
        downloadDriveFileBinary(df.id, df.name, fetchImpl, { preferCli: discoveredViaCli }).then((dl) => ({ df, dl }))
      )
    );
    for (const { df, dl } of results) {
      if (!dl.ok) {
        skipped.push({ filename: df.name || df.id, reason: dl.error });
        continue;
      }
      if (dl.format.kind === 'zip') {
        const unpacked = extractImagesFromZipBuffer(dl.buffer, {
          maxFiles: Math.max(1, maxFiles - images.length),
          sourceLabel: `drive_folder_zip:${dl.filename}`
        });
        images.push(...unpacked.images);
        skipped.push(...unpacked.skipped);
      } else if (dl.format.kind === 'video') {
        const vf = extractVideoKeyFrames(dl.buffer, dl.filename || df.name, { folderName: folderTitle, sourceLabel: 'google_drive_video' });
        images.push(...vf.images);
        skipped.push(...vf.skipped);
      } else {
        images.push({
          buffer: dl.buffer,
          ext: dl.format.ext,
          mime: dl.format.mime,
          filename: dl.filename || df.name,
          folderName: folderTitle,
          source: 'google_drive_folder',
          sha256: crypto.createHash('sha256').update(dl.buffer).digest('hex')
        });
      }
    }
  }

  return { folder_title: folderTitle, discovered_filenames: discoveredFilenames, images, skipped };
}

/* ==================== 4B. PHOTO / VIDEO VIN STICKER OCR + UNIFIED VIN RESOLVER ==================== */
async function ocrVinFromMediaFrames(images = [], settings = {}, { fetchImpl = fetch } = {}) {
  const geminiKey = String(settings?.gemini_api_key || process.env.GEMINI_API_KEY || '').trim();
  if (!geminiKey || !images.length) return { vin: '', provider: '' };

  try {
    const sample = images.slice(0, 4);
    const inlineParts = sample.map((img) => ({
      inline_data: {
        mime_type: img.mime || 'image/jpeg',
        data: img.buffer.toString('base64')
      }
    }));
    const prompt = `Inspect these automotive photo/video frame(s) for a 17-character North American Vehicle Identification Number (VIN) on a door-jamb sticker, windshield dash tag, barcode label, or vehicle document.
Return ONLY valid JSON: {"vin": "17-char uppercase VIN using only A-H J-N P-R Z 0-9, or empty string if none visible", "confidence": "high|medium|low"}. Never guess or fabricate a VIN.`;

    const resp = await fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }, ...inlineParts] }],
          generationConfig: { responseMimeType: 'application/json' }
        }),
        signal: AbortSignal.timeout(18000)
      }
    );
    if (resp.ok) {
      const gJson = await resp.json();
      const rawText = gJson.candidates?.[0]?.content?.parts?.[0]?.text || '';
      if (rawText) {
        const parsed = JSON.parse(rawText);
        const candidates = extractIsoVinCandidates(parsed.vin || '');
        if (candidates.length) {
          return { vin: candidates[0], provider: 'gemini_2.5_flash_vin_ocr' };
        }
      }
    }
  } catch (_) {}
  return { vin: '', provider: '' };
}

async function resolveUniversalVinFromInput(payload = {}, staffUser = 'Shop Staff', { fetchImpl = fetch, autoLock = true } = {}) {
  const settings = getSettings();
  const geminiConfigured = Boolean(String(settings.gemini_api_key || process.env.GEMINI_API_KEY || '').trim());
  const manualVin = String(payload.vin || '').trim().toUpperCase();
  const licensePlate = String(payload.license_plate || payload.plate || '').trim().toUpperCase();
  const plateState = String(payload.plate_state || payload.state || '').trim().toUpperCase();
  const driveUrl = String(payload.drive_url || payload.google_drive_url || '').trim();
  const trustFolderYear = payload.trust_folder_year === true || payload.trust_folder_year === 'true';
  const confirmVinDecode = payload.confirm_vin_decode === true || payload.confirm_vin_decode === 'true';

  if (driveUrl && /drive\.google\.com/i.test(driveUrl)) {
    const vCheck = validateFullDriveUrl(driveUrl);
    if (!vCheck.valid) {
      const err = new Error(vCheck.error);
      err.statusCode = 400;
      throw err;
    }
  } else if (driveUrl && /\.{3}|…/.test(driveUrl)) {
    const err = new Error('Shortened or truncated URL detected ("..."). Paste the full https://drive.google.com/drive/folders/<ID> URL from your browser address bar.');
    err.statusCode = 400;
    throw err;
  }

  let folderTitle = String(payload.folder_title || payload.folder_name || '').trim();
  const allHintStrings = [folderTitle, String(payload.zip_filename || ''), String(payload.filename || '')];
  const mediaFrames = [];
  let extractedVideoFramesCount = 0;

  // 1) Inspect uploaded binary files (photos / videos / ZIPs) for filenames + OCR frames
  if (Array.isArray(payload.uploaded_files)) {
    for (const f of payload.uploaded_files) {
      if (!f) continue;
      if (f.filename) allHintStrings.push(f.filename);
      if (!Buffer.isBuffer(f.buffer) || f.buffer.length < 12) continue;
      const fmt = detectBinaryFormat(f.buffer, f.filename);
      if (!fmt) continue;
      if (fmt.kind === 'zip') {
        const z = extractImagesFromZipBuffer(f.buffer, { maxFiles: 8, sourceLabel: f.filename || 'zip' });
        allHintStrings.push(...(z.allEntryNames || []));
        mediaFrames.push(...z.images.slice(0, 4));
      } else if (fmt.kind === 'video') {
        const vf = extractVideoKeyFrames(f.buffer, f.filename || 'vin.mp4', { maxFrames: 3, sourceLabel: 'vin_video' });
        extractedVideoFramesCount += vf.images.length;
        mediaFrames.push(...vf.images);
      } else if (fmt.kind === 'image') {
        mediaFrames.push({ buffer: f.buffer, mime: fmt.mime, filename: f.filename || 'sticker.jpg' });
      }
    }
  }

  // 2) Inspect JSON base64 photos/video
  if (Array.isArray(payload.photos)) {
    for (const entry of payload.photos.slice(0, 4)) {
      const dataUrl = typeof entry === 'string' ? entry : String(entry?.data_url || entry?.dataUrl || '');
      const fname = typeof entry === 'object' ? String(entry?.filename || entry?.name || '') : '';
      if (fname) allHintStrings.push(fname);
      const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/i);
      if (!m) continue;
      const buf = Buffer.from(m[2], 'base64');
      const fmt = detectBinaryFormat(buf, fname);
      if (fmt?.kind === 'video') {
        const vf = extractVideoKeyFrames(buf, fname || 'vin.mp4', { maxFrames: 3 });
        extractedVideoFramesCount += vf.images.length;
        mediaFrames.push(...vf.images);
      } else if (fmt?.kind === 'image') {
        mediaFrames.push({ buffer: buf, mime: fmt.mime, filename: fname || 'sticker.jpg' });
      }
    }
  }

  // 3) Inspect Google Drive URL metadata (folder title + filenames) FIRST
  let driveDiscoveredCount = 0;
  if (driveUrl) {
    const meta = await fetchImagesFromGoogleDriveUrl(driveUrl, { metadataOnly: true, fetchImpl });
    if (meta.folder_title) {
      folderTitle = meta.folder_title;
      allHintStrings.unshift(meta.folder_title);
    }
    if (Array.isArray(meta.discovered_filenames)) {
      driveDiscoveredCount = meta.discovered_filenames.length;
      allHintStrings.push(...meta.discovered_filenames);
    }
    if (!meta.folder_title && driveDiscoveredCount === 0 && !manualVin && !(licensePlate && plateState)) {
      const err = new Error(
        'Could not read this Google Drive folder. Verify you pasted the full URL and set Google Drive sharing to "Anyone with the link (Viewer)", OR download the folder as a .zip and drop it into Step 2.'
      );
      err.statusCode = 422;
      throw err;
    }
  }

  let resolvedVin = '';
  let vinSource = '';

  // Priority A: Explicit manual 17-char VIN entry/override
  if (manualVin) {
    const check = validateVinStrict(manualVin);
    if (!check.valid) {
      const err = new Error(check.reason || `Invalid or blocked 17-character VIN "${manualVin}".`);
      err.statusCode = 400;
      throw err;
    }
    resolvedVin = check.vin;
    vinSource = 'manual_vin_entry';
  }

  // Priority B: Auto-extract ISO-3779 VIN from Drive folder title, ZIP name, or filenames
  if (!resolvedVin) {
    const folderVins = extractIsoVinCandidates(allHintStrings.join(' '));
    if (folderVins.length) {
      resolvedVin = folderVins[0];
      vinSource = folderTitle && extractIsoVinCandidates(folderTitle).includes(resolvedVin)
        ? 'folder_name_auto_extract'
        : 'filename_auto_extract';
    }
  }

  // Priority C: Photo / Video Keyframe VIN Sticker OCR (Gemini Vision)
  if (!resolvedVin && mediaFrames.length > 0) {
    const ocr = await ocrVinFromMediaFrames(mediaFrames, settings, { fetchImpl });
    if (ocr.vin) {
      resolvedVin = ocr.vin;
      vinSource = ocr.provider;
    }
  }

  const labelForConflict = folderTitle || allHintStrings.filter(Boolean).slice(0, 3).join(' ');
  const parsedFolderVehicle = parseFolderYearMakeModel(labelForConflict);

  // STRICT v31.0 VIN GATE: NO real 17-character NHTSA-verified donor VIN = NO SKU created, NO listing published!
  if (trustFolderYear) {
    const err = new Error(
      'Strict VIN Gate (v31.0): Folder-year overrides (VIN-TITLE-CHECK) are disabled for publishing. Supply a real 17-character ISO-3779 NHTSA-verified donor VIN or State + License Plate lookup.'
    );
    err.statusCode = 422;
    throw err;
  }

  // Priority D: State + License Plate fallback (delegated to createVinIntakeVehicleSession)
  if (!resolvedVin && !(licensePlate && plateState)) {
    const err = new Error(
      geminiConfigured
        ? 'No valid 17-character ISO-3779 VIN detected in folder name, filenames, or uploaded photo/video. Enter the 17-char VIN manually or use State + License Plate lookup.'
        : 'No 17-character ISO-3779 VIN found in folder/file names (and GEMINI_API_KEY is not set for photo/video VIN sticker OCR). Enter the 17-char VIN manually, include it in the folder/ZIP name, or configure GEMINI_API_KEY.'
    );
    err.statusCode = 422;
    throw err;
  }

  // Decode via NHTSA vPIC FIRST before locking so we NEVER silently bind conflicting or disposed vehicles!
  const preDecoded = resolvedVin ? await decodeVinLiveNhtsa(resolvedVin) : null;
  if (preDecoded) {
    const allowRes = isAllowedActiveDonorVehicle(preDecoded);
    if (!allowRes.allowed) {
      const err = new Error(allowRes.reason);
      err.statusCode = 422;
      throw err;
    }
  }
  const vinLabelConflict = preDecoded ? detectFolderVinConflict(labelForConflict, preDecoded) : { has_conflict: false, warning: '' };

  // Permanent Conflict Gate: if folder label disagrees with NHTSA VIN decode and staff has NOT clicked confirm_vin_decode or trust_folder_year, pause and ask staff in 1 click!
  if (vinLabelConflict.has_conflict && !confirmVinDecode && !manualVin) {
    return {
      ok: true,
      conflict_resolution_required: true,
      vin_detected: preDecoded.vin,
      vin_source: vinSource,
      decode_source: preDecoded.source || 'nhtsa_vpic_live',
      folder_title: folderTitle,
      drive_url: driveUrl,
      drive_files_discovered: driveDiscoveredCount,
      vin_label_conflict: vinLabelConflict,
      folder_vehicle: vinLabelConflict.folder_vehicle,
      nhtsa_vehicle: vinLabelConflict.nhtsa_vehicle,
      auto_bin_prefix: vinLabelConflict.nhtsa_vehicle?.auto_bin_prefix || buildAutoBinPrefix(preDecoded),
      gemini_vision_configured: geminiConfigured,
      extracted_video_frames_count: extractedVideoFramesCount,
      session: null,
      vehicle: vinLabelConflict.nhtsa_vehicle
    };
  }

  let sessionResult = null;
  let decodedObj = preDecoded;
  if (autoLock) {
    sessionResult = await createVinIntakeVehicleSession(
      resolvedVin
        ? { vin: resolvedVin, year_override: payload.year_override, make_override: payload.make_override, model_override: payload.model_override }
        : { license_plate: licensePlate, plate_state: plateState },
      staffUser
    );
    decodedObj = sessionResult.session;
    if (!vinSource) vinSource = 'license_plate_lookup';
  }

  const finalConflict = detectFolderVinConflict(labelForConflict, decodedObj);
  const autoBinPrefix = buildAutoBinPrefix(decodedObj);

  return {
    ok: true,
    conflict_resolution_required: false,
    conflict_resolved_by: finalConflict.has_conflict ? 'confirm_vin_decode' : '',
    vin_detected: decodedObj.vin,
    vin_source: vinSource,
    decode_source: sessionResult?.decode_source || decodedObj.source || 'nhtsa_vpic_live',
    folder_title: folderTitle,
    drive_url: driveUrl,
    drive_files_discovered: driveDiscoveredCount,
    vin_label_conflict: finalConflict,
    folder_vehicle: finalConflict.folder_vehicle || parsedFolderVehicle,
    nhtsa_vehicle: finalConflict.nhtsa_vehicle || null,
    auto_bin_prefix: autoBinPrefix,
    gemini_vision_configured: geminiConfigured,
    extracted_video_frames_count: extractedVideoFramesCount,
    session: sessionResult?.session || null,
    vehicle: {
      vin: decodedObj.vin,
      year: decodedObj.year,
      make: decodedObj.make,
      model: decodedObj.model,
      trim: decodedObj.trim || '',
      engine: decodedObj.engine || '',
      drivetrain: decodedObj.drivetrain || '',
      transmission: decodedObj.transmission || ''
    }
  };
}

function createFolderOverrideTitleCheckSession({ folderVehicle, conflictingVin = '', nhtsaVehicle = null, folderTitle = '' }, staffUser = 'Shop Staff') {
  const now = new Date().toISOString();
  const sessionCode = `VIN-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const rawMeta = {
    trust_folder_year: true,
    title_check_required: true,
    folder_title: folderTitle,
    cleared_conflicting_vin: conflictingVin || '',
    original_nhtsa_decode: nhtsaVehicle ? `${nhtsaVehicle.year || ''} ${nhtsaVehicle.make || ''} ${nhtsaVehicle.model || ''}`.trim() : ''
  };
  const ins = db.prepare(`
    INSERT INTO vin_intake_sessions (
      org_id, session_code, staff_name, vin, license_plate, plate_state, plate_lookup_provider,
      year, make, model, trim, engine, drivetrain, transmission, body_class,
      donor_vehicle_id, nhtsa_raw_json, status, created_at, updated_at
    ) VALUES (1, ?, ?, ?, '', '', 'folder_year_override', ?, ?, ?, 'Title-Check Pending', '', '', '', '', NULL, ?, 'active', ?, ?)
  `).run(
    sessionCode,
    staffUser,
    TITLE_CHECK_VIN_SENTINEL,
    Number(folderVehicle.year),
    String(folderVehicle.make),
    String(folderVehicle.model),
    JSON.stringify(rawMeta),
    now,
    now
  );
  const session = db.prepare('SELECT * FROM vin_intake_sessions WHERE id = ?').get(Number(ins.lastInsertRowid));
  logSync(
    'internal',
    'vin_intake_pipeline',
    'folder_year_override_locked',
    sessionCode,
    'warning',
    `${staffUser} locked folder override ${folderVehicle.year} ${folderVehicle.make} ${folderVehicle.model} (bin=${folderVehicle.auto_bin_prefix}; cleared conflicting VIN ${conflictingVin || 'none'} — flagged for title-check).`
  );
  return session;
}

/* ==================== 5. AUTOMOTIVE COMPONENT + MPN INTELLIGENCE ==================== */
const PART_DETECTION_RULES = [
  { re: /\b(auto(?:matic)?\s*trans(?:mission)?|manual\s*trans(?:mission)?|transmission|transaxle|gearbox|cvt)\b/i, name: 'Transmission Assembly', price: 895, placement: 'Center Drivetrain' },
  { re: /\b(complete\s*engine|engine\s*assembly|long\s*block|short\s*block|motor\s*assembly)\b/i, name: 'Complete Engine Assembly', price: 1650, placement: 'Front Engine Bay' },
  { re: /\b(transfer\s*case)\b/i, name: 'Transfer Case Assembly', price: 425, placement: 'Center Drivetrain' },
  { re: /\b(front\s*diff(?:erential)?|rear\s*diff(?:erential)?|differential|third\s*member)\b/i, name: 'Differential Carrier Assembly', price: 445, placement: 'Drivetrain' },
  { re: /\b(alternator|generator|27060)\b/i, name: 'Alternator Assembly', price: 145, placement: 'Engine Accessory Drive' },
  { re: /\b(starter|solenoid|28100)\b/i, name: 'Starter Motor Assembly', price: 95, placement: 'Lower Engine Bellhousing' },
  { re: /\b(ecm|ecu|pcm|engine\s*control\s*module|engine\s*computer|89661)\b/i, name: 'Engine Control Module (ECM / PCM)', price: 175, placement: 'Engine Bay / Firewall' },
  { re: /\b(tcm|tcu|transmission\s*control\s*module)\b/i, name: 'Transmission Control Module (TCM)', price: 145, placement: 'Interior / Engine Bay' },
  { re: /\b(bcm|body\s*control\s*module|fuse\s*box|tipm|junction\s*box)\b/i, name: 'Body Control Module / Fuse Box Assembly', price: 135, placement: 'Engine Bay / Dash' },
  { re: /\b(abs\s*(?:pump|module|actuator)|anti[\s-]*lock)\b/i, name: 'ABS Brake Pump & Control Module Assembly', price: 185, placement: 'Engine Bay' },
  { re: /\b(headlight|headlamp|led\s*lamp|projector\s*lamp)\b/i, name: 'Headlight Headlamp Assembly', price: 185, placement: 'Front Corner' },
  { re: /\b(tail\s*light|taillight|tail\s*lamp|rear\s*lamp)\b/i, name: 'Tail Light Lamp Assembly', price: 115, placement: 'Rear Quarter' },
  { re: /\b(side\s*mirror|wing\s*mirror|door\s*mirror|mirror\s*assembly|mirror)\b/i, name: 'Side View Door Mirror Assembly', price: 95, placement: 'Front Door' },
  { re: /\b(front\s*bumper|rear\s*bumper|bumper\s*cover|bumper)\b/i, name: 'Bumper Cover Assembly', price: 245, placement: 'Exterior' },
  { re: /\b(fender|quarter\s*panel)\b/i, name: 'Fender Panel Assembly', price: 175, placement: 'Exterior' },
  { re: /\b(hood\s*panel|engine\s*hood|hood)\b/i, name: 'Hood Panel Assembly', price: 295, placement: 'Front Exterior' },
  { re: /\b(door\s*shell|front\s*door|rear\s*door|car\s*door|sliding\s*door|tailgate|liftgate|hatch|trunk\s*lid|door)\b/i, name: 'Door Shell Assembly', price: 325, placement: 'Exterior Body' },
  { re: /\b(grille|front\s*grill|grill)\b/i, name: 'Front Grille Assembly', price: 125, placement: 'Front Fascia' },
  { re: /\b(radiator|cooling\s*fan|fan\s*shroud|condenser)\b/i, name: 'Radiator & Cooling Fan Assembly', price: 155, placement: 'Front Core Support' },
  { re: /\b(a\/?c\s*compressor|air\s*conditioning\s*compressor)\b/i, name: 'A/C Compressor Assembly', price: 145, placement: 'Engine Accessory Drive' },
  { re: /\b(turbo|turbocharger|intercooler|supercharger)\b/i, name: 'Turbocharger Assembly', price: 325, placement: 'Exhaust / Intake' },
  { re: /\b(throttle\s*body|intake\s*manifold|maf\s*sensor|mass\s*air)\b/i, name: 'Intake Manifold / Throttle Body Assembly', price: 135, placement: 'Upper Engine' },
  { re: /\b(fuel\s*pump|fuel\s*rail|injector)\b/i, name: 'Fuel Pump Module Assembly', price: 125, placement: 'Fuel System' },
  { re: /\b(brake\s*booster)\b/i, name: 'Power Brake Booster Assembly', price: 115, placement: 'Engine Bay Firewall' },
  { re: /\b(brake\s*caliper|caliper|master\s*cylinder)\b/i, name: 'Brake Caliper / Master Cylinder Assembly', price: 85, placement: 'Brake System' },
  { re: /\b(strut|shock|coilover|fox\s*2\.0|suspension)\b/i, name: 'Strut / Shock Absorber Assembly', price: 135, placement: 'Suspension' },
  { re: /\b(control\s*arm|knuckle|spindle|wheel\s*hub|bearing|cv\s*axle|drive\s*shaft|driveshaft)\b/i, name: 'Suspension Knuckle / Axle Assembly', price: 115, placement: 'Suspension / Driveline' },
  { re: /\b(steering\s*rack|rack\s*and\s*pinion|power\s*steering\s*pump|steering\s*column)\b/i, name: 'Steering Rack / Power Steering Assembly', price: 195, placement: 'Front Steering' },
  { re: /\b(wheel|rim|alloy\s*wheel|spare\s*tire)\b/i, name: 'OEM Alloy Wheel Rim Assembly', price: 165, placement: 'Hub / Wheel' },
  { re: /\b(front\s*seat|rear\s*seat|bench\s*seat|bucket\s*seat|driver\s*seat|passenger\s*seat|car\s*seats?|seat\s*set|seats?)\b/i, name: 'Interior Seat Assembly', price: 245, placement: 'Interior Cabin' },
  { re: /\b(center\s*console|armrest|glove\s*box|dash\s*bezel|trim\s*panel)\b/i, name: 'Interior Console / Trim Assembly', price: 95, placement: 'Interior Cabin' },
  { re: /\b(instrument\s*cluster|speedometer|gauge\s*cluster|odometer)\b/i, name: 'Instrument Gauge Cluster Assembly', price: 135, placement: 'Dashboard' },
  { re: /\b(stereo|radio|head\s*unit|infotainment|navigation|display\s*screen|amplifier)\b/i, name: 'OEM Audio Radio / Display Head Unit', price: 165, placement: 'Center Dashboard' },
  { re: /\b(climate\s*control|hvac\s*control|blower\s*motor|heater\s*core)\b/i, name: 'HVAC Climate Control / Blower Assembly', price: 95, placement: 'Dashboard / Cabin' },
  { re: /\b(window\s*regulator|window\s*motor|door\s*lock\s*actuator|wiper\s*motor|sunroof\s*motor)\b/i, name: 'Window Regulator / Door Motor Assembly', price: 78, placement: 'Door / Body' },
  { re: /\b(ignition\s*coil|coil\s*pack|distributor|oxygen\s*sensor|o2\s*sensor|camshaft\s*sensor)\b/i, name: 'Ignition / Engine Sensor Assembly', price: 65, placement: 'Engine Bay' }
];

function extractPlacementFromHint(text = '') {
  const s = String(text || '').toLowerCase();
  const frontRear = /\b(front|frt|fr)\b/.test(s) ? 'Front' : /\b(rear|rr)\b/.test(s) ? 'Rear' : '';
  const leftRight = /\b(left|lh|driver)\b/.test(s) ? 'Left (Driver Side)' : /\b(right|rh|passenger)\b/.test(s) ? 'Right (Passenger Side)' : '';
  return [frontRear, leftRight].filter(Boolean).join(' ');
}

function extractMpnFromFilenameOrText(text = '') {
  const raw = String(text || '')
    .replace(/\.[A-Za-z0-9]{2,4}\b/g, ' ')
    .replace(/[_\s/\\]+/g, ' ')
    .toUpperCase();
  const patterns = [
    /\b([0-9]{5}-[0-9A-Z]{4,6}(?:-[0-9A-Z]{2})?)\b/,
    /\b([A-Z0-9]{4,6}-[A-Z0-9]{3,6}(?:-[A-Z0-9]{1,4})?)\b/,
    /\b([0-9]{8}[A-Z]{0,2})\b/
  ];
  for (const re of patterns) {
    const m = raw.match(re);
    if (m) {
      const candidate = sanitizeVerifiedMpn(m[1]);
      if (candidate && !isCounterfeitMpn(candidate) && !/^(IMG|DSC|PXL|PHOTO|202\d{5}|ALD-)/i.test(candidate)) {
        return candidate;
      }
    }
  }
  return '';
}

async function identifyPartGroupWithAi(group, session, settings, { batchHint = '', fetchImpl = fetch } = {}) {
  const photos = group.images.slice(0, 4);
  const rawHintText = [group.folderName, ...photos.map((p) => p.filename), batchHint].filter(Boolean).join(' ');
  const hintText = rawHintText.replace(/\.[A-Za-z0-9]{2,4}\b/g, ' ').replace(/[_\s/\\-]+/g, ' ').trim();
  const filenameMpn = extractMpnFromFilenameOrText(rawHintText);
  const geminiKey = String(settings?.gemini_api_key || process.env.GEMINI_API_KEY || '').trim();

  // 0) Hard Sold-Order (#1006-#1038) & SRS/Seatbelt/Catalytic pre-check
  const firstLegacy = extractLegacySkuPrefix(photos[0]?.filename || '');
  const preBlock = checkSoldOrderAndSrsBlocklist({
    filename: rawHintText,
    legacySku: firstLegacy?.code || '',
    title: hintText
  });
  if (preBlock.blocked) {
    return {
      ok: true,
      provider: preBlock.category,
      part_name: hintText.slice(0, 60),
      placement_on_vehicle: 'Blocked',
      oem_part_number: '',
      condition: 'Used',
      condition_notes: preBlock.reason,
      suggested_price_usd: 0,
      is_prohibited_safety_item: true,
      block_category: preBlock.category,
      compliance_reason: preBlock.reason
    };
  }

  // 1) Live Gemini 2.5 Flash Vision (with thinkingBudget=0 for fast <2s responses) + gemini-2.0-flash fallback + Stamped MPN OCR!
  let lastGeminiError = '';
  if (geminiKey && photos.length > 0) {
    const inlineParts = photos.slice(0, 2).map((img) => ({
      inline_data: {
        mime_type: img.mime || 'image/jpeg',
        data: img.buffer.toString('base64')
      }
    }));
const { getIntakePolicyInstructionsBlock } = require('./review-workspace');
    const standingDirectives = getIntakePolicyInstructionsBlock();
    const prompt = `You are an expert automotive OEM salvage parts cataloger.
Inspect all ${inlineParts.length} photo angle(s) of this automotive part pulled from a VIN-verified donor vehicle.
LOCKED DONOR VEHICLE (NHTSA vPIC verified — DO NOT change vehicle):
- VIN: ${session.vin}
- Vehicle: ${session.year} ${session.make} ${session.model} ${session.trim || ''}
- Engine: ${session.engine || 'Factory'} | Drivetrain: ${session.drivetrain || 'Factory'} | Transmission: ${session.transmission || 'Factory'}
Optional filename/context hint: ${hintText || 'None'}.${standingDirectives}

Return ONLY valid JSON with these exact keys:
{
  "is_single_isolated_part": true,
  "photo_frame_type": "single_isolated_part" | "multi_part_pile" | "wide_vehicle_overview" | "engine_bay_overview" | "non_part_reference",
  "photo_rejection_reason": "",
  "part_name": "Exact specific OEM part component name (e.g., Front Left Driver Side Headlight Assembly, Alternator Assembly, Engine Control Module ECM/PCM) — NEVER write generic 'Auto Part' or 'Car Part'",
  "placement_on_vehicle": "Front Left (Driver Side) / Front Right (Passenger Side) / Rear / Engine Bay / Interior / Drivetrain / etc.",
  "oem_part_number": "Exact stamped or sticker OEM part number visibly readable in the photo(s), or empty string if none visible — NEVER invent or fabricate a part number",
  "condition": "Used" | "Tested Used OEM" | "Rebuildable Core",
  "condition_grade": "used_tested_oem" | "core_rebuildable" | "new_oem",
  "condition_notes": "Unique, specific physical inspection note describing ONLY what is visually observable in these exact photos (tabs, connector pins, lens clarity, housing surface, paint color, wear/scuffs — NO phone numbers, addresses, URLs, or return policy text)",
  "estimated_weight_lbs": 12.0,
  "color": "Primary visual color (e.g. Black, Silver, White, Clear / Black, Metallic / Gray)",
  "material": "Primary material (e.g. Cast Aluminum, Forged Steel, Polycarbonate / ABS Plastic, OEM ABS)",
  "finish": "Surface finish (e.g. Painted / Gloss, Textured / Matte, Natural Cast, Machined, Clear OEM Lens)",
  "suggested_price_usd": 0,
  "install_labor_hours": 0,
  "bay_install_disclaimer": "Item-specific, condition-edited certified bay installation disclaimer tailored to this exact Year/Make/Model/Engine/Part",
  "is_prohibited_safety_item": false
}
MANDATORY ITEM-SPECIFIC PRICING & BOOK LABOR RULES (ZERO HARDCODED DEFAULTS):
- Research & return an item-specific, condition-specific suggested_price_usd (distinguishing rebuildable cores vs. tested working OEM parts — NEVER output a generic placeholder).
- Return realistic Year/Make/Model/Engine/Part-specific Mitchell1/ALLDATA install_labor_hours (NEVER use a flat 1.5 hr or 12.0 hr default).
MANDATORY ANTI-DUPLICATE PHOTO RULES:
- Set "is_single_isolated_part": false and "photo_frame_type" to "multi_part_pile" (if multiple unrelated parts are pictured together), "wide_vehicle_overview" (if it shows an entire vehicle exterior/interior walkaround), "engine_bay_overview" (if it is a wide general under-hood overview rather than an isolated component), or "non_part_reference" (if VIN sticker, paper, U-Haul truck, or non-part).
- Set "is_prohibited_safety_item": true ONLY if the photo shows a deployed/undeployed airbag, SRS module/sensor, clockspring, seat belt/pretensioner, or catalytic converter.`;

    const modelAttempts = [
      { model: 'gemini-2.5-flash', genCfg: { responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 0 } } },
      { model: 'gemini-2.5-flash-lite', genCfg: { responseMimeType: 'application/json' } }
    ];

    for (const attempt of modelAttempts) {
      try {
        const resp = await fetchImpl(
          `https://generativelanguage.googleapis.com/v1beta/models/${attempt.model}:generateContent?key=${encodeURIComponent(geminiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }, ...inlineParts] }],
              generationConfig: attempt.genCfg
            }),
            signal: AbortSignal.timeout(22000)
          }
        );

        if (!resp.ok) {
          const errBody = await resp.text().catch(() => '');
          lastGeminiError = `${attempt.model} HTTP ${resp.status}: ${errBody.slice(0, 140).replace(/\s+/g, ' ')}`;
          continue;
        }
        const gJson = await resp.json();
        const rawText = String(gJson.candidates?.[0]?.content?.parts?.[0]?.text || '')
          .replace(/^```json\s*/i, '')
          .replace(/^```\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim();
        if (rawText) {
          const ai = JSON.parse(rawText);
          const frameType = String(ai.photo_frame_type || 'single_isolated_part').trim().toLowerCase();
          const rejectedFrame =
            ai.is_single_isolated_part === false ||
            frameType === 'multi_part_pile' ||
            frameType === 'wide_vehicle_overview' ||
            frameType === 'engine_bay_overview' ||
            frameType === 'non_part_reference';
          if (rejectedFrame) {
            return {
              ok: true,
              provider: `${attempt.model.replace(/[^a-z0-9]+/gi, '_')}_vision`,
              part_name: String(ai.part_name || frameType).trim(),
              is_prohibited_safety_item: true,
              multi_part_or_overview: true,
              photo_frame_type: frameType,
              photo_rejection_reason: String(ai.photo_rejection_reason || `Rejected non-isolated photo (${frameType})`).trim()
            };
          }
          const aiPartName = String(ai.part_name || '').trim();
          const aiMpn = sanitizeVerifiedMpn(ai.oem_part_number || filenameMpn || '');
          const cleanAiMpn = isCounterfeitMpn(aiMpn) ? '' : aiMpn;
          if (aiPartName && aiPartName.length >= 3 && !/^(auto\s*part|car\s*part|oem\s*part|unknown)$/i.test(aiPartName)) {
            const probe = {
              title: `${session.year || ''} ${session.make || ''} ${session.model || ''} ${session.engine || ''} ${aiPartName}`.trim(),
              part_name: aiPartName,
              condition: String(ai.condition || 'Used').trim(),
              condition_grade: String(ai.condition_grade || '').trim(),
              defect_disclosure: String(ai.condition_notes || '').trim(),
              fitment_years: String(session.year || ''),
              fitment_make: session.make || '',
              fitment_model: session.model || '',
              fitment_engine: session.engine || '',
              verified_vin: session.vin || '',
              weight_lbs: Number(ai.estimated_weight_lbs || 0) || 0
            };
            const marketVal = computeItemSpecificMarketPricing(probe);
            const laborVal = computeItemSpecificBookLabor(probe, SHOP_LABOR_RATE_LOCKED);
            const aiPrice = Number(ai.suggested_price_usd || 0);
            const aiHours = Number(ai.install_labor_hours || 0);
            return {
              ok: true,
              provider: `${attempt.model.replace(/[^a-z0-9]+/gi, '_')}_vision`,
              part_name: aiPartName,
              placement_on_vehicle: String(ai.placement_on_vehicle || extractPlacementFromHint(aiPartName) || 'Vehicle Specific').trim(),
              oem_part_number: cleanAiMpn,
              condition: String(ai.condition || 'Tested Used OEM').trim(),
              condition_grade: String(ai.condition_grade || marketVal.condition_grade).trim(),
              condition_notes: stripOffPlatformViolations(String(ai.condition_notes || '').trim()),
              estimated_weight_lbs: Number(ai.estimated_weight_lbs || 0) || 0,
              color: String(ai.color || '').trim(),
              material: String(ai.material || '').trim(),
              finish: String(ai.finish || '').trim(),
              suggested_price_usd: aiPrice > 0 ? Number(aiPrice.toFixed(2)) : marketVal.price,
              install_labor_hours: aiHours > 0 ? aiHours : laborVal.hours,
              bay_install_disclaimer: String(ai.bay_install_disclaimer || '').trim(),
              is_prohibited_safety_item: Boolean(ai.is_prohibited_safety_item)
            };
          }
        }
      } catch (gErr) {
        lastGeminiError = `${attempt.model} error: ${gErr.message || String(gErr)}`;
      }
    }
  }

  // 2) Deterministic OEM Part Recognition from subfolder / filename / batch hint (NEVER fabricates generic placeholders!)
  const normalizedHint = hintText.replace(/\binsrument\b/gi, 'instrument');
  const matchedRule = PART_DETECTION_RULES.find((r) => r.re.test(normalizedHint));
  if (matchedRule) {
    const placementPrefix = extractPlacementFromHint(normalizedHint);
    const fullPartName = placementPrefix && !matchedRule.name.toLowerCase().includes(placementPrefix.split(' ')[0].toLowerCase())
      ? `${placementPrefix} ${matchedRule.name}`
      : matchedRule.name;
    const probe = {
      title: `${session.year || ''} ${session.make || ''} ${session.model || ''} ${session.engine || ''} ${fullPartName}`.trim(),
      part_name: fullPartName,
      fitment_years: String(session.year || ''),
      fitment_make: session.make || '',
      fitment_model: session.model || '',
      fitment_engine: session.engine || '',
      verified_vin: session.vin || ''
    };
    const marketVal = computeItemSpecificMarketPricing(probe);
    const laborVal = computeItemSpecificBookLabor(probe, SHOP_LABOR_RATE_LOCKED);
    return {
      ok: true,
      provider: 'smart_oem_batch_classifier',
      part_name: fullPartName,
      placement_on_vehicle: placementPrefix || matchedRule.placement,
      oem_part_number: filenameMpn,
      condition: 'Tested Used OEM',
      condition_grade: marketVal.condition_grade,
      condition_notes: 'Pulled & inspected on-site from VIN-verified donor vehicle; connector pins, tabs & housing verified clean — see actual photos.',
      suggested_price_usd: marketVal.price,
      install_labor_hours: laborVal.hours,
      is_prohibited_safety_item: false
    };
  }

  // 2B) Smart Human-Written Descriptive Filename Extractor (recovers clear shop-named photos like "2004 Toyota 4Runner Horns Set of 2.jpg" or "1998-subaru-forester-center-console-bezel.1.jpg" while STILL rejecting opaque camera/hash filenames!)
  const firstFname = String(photos[0]?.filename || '').trim();
  const baseNoExt = firstFname
    .replace(/^P\d{3,5}__/i, '')
    .replace(/\.[A-Za-z0-9]{2,5}$/i, '')
    .replace(/(?:[._\-\s]+(?:\(\d+\)|\d{1,2}))+$/g, '')
    .trim();
  const isOpaqueFile = !baseNoExt || /^(?:IMG|PXL|DSC|VID|MOV|PHOTO|IMAGE|20\d{6}|ALD-[A-Z0-9]{4,}|DRIVE_[A-Z0-9_-]+)/i.test(baseNoExt);
  if (!isOpaqueFile) {
    let cleanedPart = baseNoExt
      .replace(/[_-]+/g, ' ')
      .replace(/\b(?:19\d{2}|20\d{2})\b/g, ' ')
      .replace(new RegExp(`\\b${String(session.make || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), ' ')
      .replace(new RegExp(`\\b${String(session.model || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), ' ')
      .replace(/\b(?:forrester|4\s*runner|s\s*10|fiat\s*500|equinox|silverado|tahoe|dakota|xterra|odyssey|outback|legacy|tundra|camry|rav4|xg300)\b/gi, ' ')
      .replace(/\binsrument\b/gi, 'Instrument')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleanedPart.length >= 4 && /[A-Za-z]{3,}/.test(cleanedPart) && !/^(?:part|auto\s*part|car\s*part|trim|misc|unknown|front|rear|left|right)$/i.test(cleanedPart)) {
      const titleCased = cleanedPart.replace(/\b[a-z]/g, (c) => c.toUpperCase());
      const probe = {
        title: `${session.year || ''} ${session.make || ''} ${session.model || ''} ${session.engine || ''} ${titleCased}`.trim(),
        part_name: titleCased,
        fitment_years: String(session.year || ''),
        fitment_make: session.make || '',
        fitment_model: session.model || '',
        fitment_engine: session.engine || '',
        verified_vin: session.vin || ''
      };
      const marketVal = computeItemSpecificMarketPricing(probe);
      const laborVal = computeItemSpecificBookLabor(probe, SHOP_LABOR_RATE_LOCKED);
      return {
        ok: true,
        provider: 'descriptive_filename_extractor',
        part_name: titleCased,
        placement_on_vehicle: extractPlacementFromHint(titleCased) || 'Vehicle Specific',
        oem_part_number: filenameMpn,
        condition: 'Tested Used OEM',
        condition_grade: marketVal.condition_grade,
        condition_notes: 'Pulled & inspected on-site from VIN-verified donor vehicle; see actual shop photos.',
        suggested_price_usd: marketVal.price,
        install_labor_hours: laborVal.hours,
        is_prohibited_safety_item: false
      };
    }
  }

  // Refuse to fabricate generic placeholder titles for opaque legacy ALD-XXXXXX or raw timestamp files without working Gemini Vision
  return {
    ok: false,
    reason: geminiKey
      ? `AI Vision did not return a part match (${lastGeminiError || 'low confidence'}). Retake a clearer photo or verify GEMINI_API_KEY quota/billing.`
      : `Opaque/camera filename (${photos[0]?.filename || 'photo'}) requires GEMINI_API_KEY for pixel-level Vision identification (or descriptive part filename/folder).`
  };
}

function normalizeMergeKey(ident) {
  const normPart = String(ident.part_name || '')
    .toLowerCase()
    .replace(/\b(oem|tested|used|genuine|factory|assembly)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const normPlace = String(ident.placement_on_vehicle || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const normMpn = String(ident.oem_part_number || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return `${normPart}|${normPlace}|${normMpn}`;
}

/* ==================== 6. MASTER HANDS-FREE AI MULTI-INPUT BATCH INTAKE ==================== */
async function runAiMultiInputBatchIntake(payload = {}, staffUser = 'Shop Staff', { uploadsDir, baseUrl, fetchImpl = fetch, pushToShopifyFn = pushSingleItemToShopify } = {}) {
  let sessionCode = String(payload.session_code || payload.intake_session_id || '').trim().toUpperCase();
  let session = sessionCode
    ? db.prepare('SELECT * FROM vin_intake_sessions WHERE UPPER(session_code) = ?').get(sessionCode)
    : null;
  let vinResolutionMeta = null;

  // Unified v27 Auto-VIN Lock: if Step 1 wasn't manually locked yet, extract VIN (or honor trust_folder_year=true), NEVER silently binding a conflicting year!
  if (!session) {
    try {
      vinResolutionMeta = await resolveUniversalVinFromInput(payload, staffUser, { fetchImpl, autoLock: true });
      if (vinResolutionMeta.conflict_resolution_required) {
        const err = new Error(
          `Folder label vs. NHTSA VIN conflict detected: ${vinResolutionMeta.vin_label_conflict?.warning || 'Year/model mismatch'}. Pass trust_folder_year=true to lock folder year (${vinResolutionMeta.folder_vehicle?.year || ''} ${vinResolutionMeta.folder_vehicle?.make || ''} ${vinResolutionMeta.folder_vehicle?.model || ''}) or confirm_vin_decode=true to use NHTSA VIN decode.`
        );
        err.statusCode = 409;
        err.details = {
          conflict_resolution_required: true,
          vin_label_conflict: vinResolutionMeta.vin_label_conflict,
          folder_vehicle: vinResolutionMeta.folder_vehicle,
          nhtsa_vehicle: vinResolutionMeta.nhtsa_vehicle,
          drive_url: vinResolutionMeta.drive_url
        };
        throw err;
      }
      session = vinResolutionMeta.session;
      sessionCode = session?.session_code || '';
    } catch (vinErr) {
      if (vinErr.statusCode === 409 || vinErr.statusCode === 400) throw vinErr;
      const err = new Error(
        vinErr.message || 'Mandatory Step 1 Lock: Decode and lock a 17-character VIN (or State + License Plate) before running AI Batch Intake.'
      );
      err.statusCode = 422;
      throw err;
    }
  }

  const isTitleCheckOverrideSession = Boolean(session && isTitleCheckSessionVin(session.vin));
  if (!session || (!validateVinStrict(session.vin).valid && !isTitleCheckOverrideSession)) {
    const err = new Error(`Invalid or expired VIN intake session "${sessionCode}". Complete Step 1 VIN decode first.`);
    err.statusCode = 422;
    throw err;
  }

  const targetUploadsDir = uploadsDir || path.join(__dirname, '..', 'data', 'uploads');
  fs.mkdirSync(targetUploadsDir, { recursive: true });

  const autoBinPrefix = buildAutoBinPrefix(session);
  const requestedBin = String(payload.bin_location || payload.bin_prefix || '').trim();
  const binPrefix = !requestedBin || requestedBin === 'BAY-B-SHELF' ? autoBinPrefix : requestedBin;
  const pushShopify = payload.push_shopify === false || payload.push_shopify === 'false' ? false : true;
  const groupingMode = ['auto', 'single_part', 'one_per_photo'].includes(String(payload.grouping_mode || 'auto'))
    ? String(payload.grouping_mode || 'auto')
    : 'auto';
  const batchHint = String(payload.batch_hint || payload.notes || '').trim();

  const collectedImages = [];
  const skippedItems = [];
  const blockedSoldItems = [];
  const blockedSrsItems = [];
  const inputSources = { direct_photos: 0, direct_videos: 0, zip_archives: 0, google_drive_links: 0 };
  let driveFolderTitle = vinResolutionMeta?.folder_title || '';

  // --- A. Multipart binary files (photos AND/OR videos AND/OR .zip archives) ---
  if (Array.isArray(payload.uploaded_files)) {
    for (const f of payload.uploaded_files) {
      if (!f || !Buffer.isBuffer(f.buffer) || f.buffer.length < 12) continue;
      const fmt = detectBinaryFormat(f.buffer, f.filename);
      if (!fmt) {
        skippedItems.push({ filename: f.filename || 'upload', reason: 'Unsupported file format (must be JPG, PNG, WebP, MP4/MOV/WebM video, or ZIP).' });
        continue;
      }
      if (fmt.kind === 'zip') {
        inputSources.zip_archives += 1;
        const unpacked = extractImagesFromZipBuffer(f.buffer, { sourceLabel: `zip:${f.filename || 'archive.zip'}` });
        collectedImages.push(...unpacked.images);
        skippedItems.push(...unpacked.skipped);
      } else if (fmt.kind === 'video') {
        inputSources.direct_videos += 1;
        const vf = extractVideoKeyFrames(f.buffer, f.filename || 'clip.mp4', { sourceLabel: 'direct_video' });
        collectedImages.push(...vf.images);
        skippedItems.push(...vf.skipped);
      } else {
        inputSources.direct_photos += 1;
        collectedImages.push({
          buffer: f.buffer,
          ext: fmt.ext,
          mime: fmt.mime,
          filename: f.filename || `photo_${collectedImages.length + 1}.${fmt.ext}`,
          folderName: '',
          source: 'direct_upload',
          sha256: crypto.createHash('sha256').update(f.buffer).digest('hex')
        });
      }
    }
  }

  // --- B. JSON Base64 photos/videos array ---
  if (Array.isArray(payload.photos)) {
    for (let i = 0; i < payload.photos.length; i++) {
      const entry = payload.photos[i];
      const dataUrl = typeof entry === 'string' ? entry : String(entry?.data_url || entry?.dataUrl || '');
      const filename = typeof entry === 'object' ? String(entry?.filename || entry?.name || `photo_${i + 1}.jpg`) : `photo_${i + 1}.jpg`;
      const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/i);
      if (!m) continue;
      const buf = Buffer.from(m[2], 'base64');
      const fmt = detectBinaryFormat(buf, filename);
      if (!fmt) {
        skippedItems.push({ filename, reason: 'Invalid image/video/ZIP payload.' });
        continue;
      }
      if (fmt.kind === 'zip') {
        inputSources.zip_archives += 1;
        const unpacked = extractImagesFromZipBuffer(buf, { sourceLabel: `zip:${filename}` });
        collectedImages.push(...unpacked.images);
        skippedItems.push(...unpacked.skipped);
      } else if (fmt.kind === 'video') {
        inputSources.direct_videos += 1;
        const vf = extractVideoKeyFrames(buf, filename, { sourceLabel: 'base64_video' });
        collectedImages.push(...vf.images);
        skippedItems.push(...vf.skipped);
      } else {
        inputSources.direct_photos += 1;
        collectedImages.push({
          buffer: buf,
          ext: fmt.ext,
          mime: fmt.mime,
          filename,
          folderName: typeof entry === 'object' ? String(entry?.folder_name || '') : '',
          source: 'base64_photo',
          sha256: crypto.createHash('sha256').update(buf).digest('hex')
        });
      }
    }
  }

  // --- C. JSON Base64 ZIP archive ---
  if (payload.zip_base64) {
    const rawZip = String(payload.zip_base64).replace(/^data:[^;]+;base64,/i, '');
    const zipBuf = Buffer.from(rawZip, 'base64');
    inputSources.zip_archives += 1;
    const unpacked = extractImagesFromZipBuffer(zipBuf, { sourceLabel: `zip:${payload.zip_filename || 'batch.zip'}` });
    collectedImages.push(...unpacked.images);
    skippedItems.push(...unpacked.skipped);
  }

  // --- D. Google Drive Folder / File URL ---
  const driveUrl = String(payload.drive_url || payload.google_drive_url || '').trim();
  if (driveUrl) {
    if (/drive\.google\.com/i.test(driveUrl)) {
      const vCheck = validateFullDriveUrl(driveUrl);
      if (!vCheck.valid) {
        const err = new Error(vCheck.error);
        err.statusCode = 400;
        throw err;
      }
    } else if (/\.{3}|…/.test(driveUrl)) {
      const err = new Error('Shortened or truncated URL detected ("..."). Paste the full https://drive.google.com/drive/folders/<ID> URL from your browser address bar.');
      err.statusCode = 400;
      throw err;
    }
    inputSources.google_drive_links += 1;
    const reqMaxFiles = Math.min(500, Math.max(1, Number(payload.max_files || 400)));
    const reqOffset = Math.max(0, Number(payload.offset || 0));
    const driveRes = await fetchImagesFromGoogleDriveUrl(driveUrl, { maxFiles: reqMaxFiles, offset: reqOffset, fetchImpl });
    if (driveRes.folder_title) driveFolderTitle = driveRes.folder_title;
    collectedImages.push(...driveRes.images);
    skippedItems.push(...driveRes.skipped);
  }

  const vinLabelConflict = vinResolutionMeta?.vin_label_conflict || detectFolderVinConflict(driveFolderTitle, session);

  if (!collectedImages.length) {
    const err = new Error(
      skippedItems.length
        ? `No valid part photos extracted: ${skippedItems.map((s) => `${s.filename}: ${s.reason}`).join(' | ')}`
        : 'Attach at least 1 part photo, video clip, .zip archive, or Google Drive folder/file link.'
    );
    err.statusCode = 400;
    throw err;
  }

  // --- E. Deduplicate exact byte-identical photos (SHA-256) ---
  const uniqueImages = [];
  const seenHashes = new Set();
  let exactDupPhotosMerged = 0;
  for (const img of collectedImages) {
    if (seenHashes.has(img.sha256)) {
      exactDupPhotosMerged += 1;
      continue;
    }
    seenHashes.add(img.sha256);
    uniqueImages.push(img);
  }

  // --- F. Smart Multi-Angle Grouping (ALD-XXXXXX, ALD-OH-XXX, component slugs .1..8, subfolders, videos) ---
  const preGroups = new Map();
  let groupedMultiAnglePhotos = 0;
  for (const img of uniqueImages) {
    const key = deriveSmartGroupKey(img, groupingMode);
    if (!preGroups.has(key)) {
      preGroups.set(key, { key, folderName: img.folderName || '', images: [] });
    } else {
      groupedMultiAnglePhotos += 1;
    }
    preGroups.get(key).images.push(img);
  }

  // --- G. Run AI Vision + MPN OCR + Sold-Order & SRS/Seatbelt Compliance Filter (4x parallel workers) ---
  const settings = getSettings();
  const laborRate = Number(settings.labor_rate_hourly || SHOP_LABOR_RATE_LOCKED);
  const identifiedGroups = [];
  const groupList = Array.from(preGroups.values());
  const AI_CONCURRENCY = 4;

  for (let start = 0; start < groupList.length; start += AI_CONCURRENCY) {
    const chunk = groupList.slice(start, start + AI_CONCURRENCY);
    const results = await Promise.all(
      chunk.map(async (grp) => {
        const ident = await identifyPartGroupWithAi(grp, session, settings, { batchHint, fetchImpl });
        return { grp, ident };
      })
    );
    for (const { grp, ident } of results) {
      const fileLabel = grp.images.map((i) => i.filename).join(', ');
      if (!ident.ok) {
        skippedItems.push({ filename: fileLabel, reason: ident.reason });
        continue;
      }

      const postBlock = checkSoldOrderAndSrsBlocklist({
        filename: fileLabel,
        title: ident.part_name,
        description: ident.condition_notes
      });

      const nonPartCheck = isNonPartReferenceListing({
        filename: fileLabel,
        title: ident.part_name,
        description: ident.condition_notes
      });
      if (nonPartCheck.blocked) {
        skippedItems.push({ filename: fileLabel, reason: nonPartCheck.reason, category: 'non_part_reference' });
        continue;
      }

      if (ident.is_prohibited_safety_item || postBlock.blocked) {
        const reason = ident.compliance_reason || postBlock.reason || 'Blocked prohibited SRS/airbag/seatbelt/catalytic or sold item.';
        const rec = { filename: fileLabel, reason, category: ident.block_category || postBlock.category || 'blocked' };
        if (rec.category === 'sold_order_filter') blockedSoldItems.push(rec);
        else blockedSrsItems.push(rec);
        skippedItems.push(rec);
        continue;
      }

      identifiedGroups.push({ group: grp, ident });
    }
  }

  // --- H. Merge duplicate angles that resolved to the exact same OEM part within this batch ---
  const canonicalParts = new Map();
  let duplicateAnglesMerged = exactDupPhotosMerged + groupedMultiAnglePhotos;
  for (const entry of identifiedGroups) {
    const mergeKey = normalizeMergeKey(entry.ident);
    if (canonicalParts.has(mergeKey)) {
      const existing = canonicalParts.get(mergeKey);
      existing.group.images.push(...entry.group.images);
      if (!existing.ident.oem_part_number && entry.ident.oem_part_number) {
        existing.ident.oem_part_number = entry.ident.oem_part_number;
      }
      duplicateAnglesMerged += entry.group.images.length;
    } else {
      canonicalParts.set(mergeKey, entry);
    }
  }

  // --- I. Auto-Enrich, Quality-Gate, Persist Single-Variant SKUs & Push Live to Shopify ---
  const createdItems = [];
  const now = new Date().toISOString();

  for (const { group, ident } of canonicalParts.values()) {
    const cleanMpn = sanitizeVerifiedMpn(ident.oem_part_number || '');
    const slug = ident.part_name.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 14);
    const sku = `ALD-${String(session.year).slice(-2)}${session.make.slice(0, 3).toUpperCase()}-${slug}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    const savedPhotos = [];
    for (let idx = 0; idx < Math.min(group.images.length, 10); idx++) {
      const img = group.images[idx];
      const fname = `${sku.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}-${idx + 1}-${crypto.randomBytes(2).toString('hex')}.${img.ext || 'jpg'}`;
      fs.writeFileSync(path.join(targetUploadsDir, fname), img.buffer);
      savedPhotos.push(`/uploads/${fname}`);
    }

    const rawTitle = `${session.year} ${session.make} ${session.model}${session.engine ? ` ${session.engine.split(' ')[0]}` : ''} ${ident.part_name} OEM${cleanMpn ? ` ${cleanMpn}` : ''}`
      .replace(/\bOEM\s+OEM\b/gi, 'OEM')
      .replace(/\s+/g, ' ')
      .trim();
    const fullTitle = cleanListingTitle(rawTitle).slice(0, 80);

    const tax = resolvePartTaxonomyAndMetafields({
      sku,
      title: fullTitle,
      category: '',
      brand: `${session.make} OEM`,
      condition: ident.condition || 'Used',
      oem_part_number: cleanMpn,
      fitment_years: String(session.year),
      fitment_make: session.make,
      fitment_model: session.model,
      verified_vin: session.vin
    }, settings);

    const resolvedMpn = tax.mpn;
    const dims = resolvePartDimensionsAndWeight({
      title: fullTitle,
      category: tax.partType,
      vision_weight_lbs: ident.estimated_weight_lbs || 0
    });

    const pricingProbe = {
      sku,
      title: fullTitle,
      part_name: ident.part_name,
      category: tax.partType,
      condition: ident.condition || 'Used',
      condition_grade: ident.condition_grade || '',
      defect_disclosure: ident.condition_notes || '',
      fitment_years: String(session.year),
      fitment_make: session.make,
      fitment_model: session.model,
      fitment_engine: session.engine,
      verified_vin: session.vin,
      weight_lbs: dims.weight_lbs
    };
    const marketVal = computeItemSpecificMarketPricing(pricingProbe);
    const bookTime = computeItemSpecificBookLabor(pricingProbe, laborRate);
    const aiPrice = Number(ident.suggested_price_usd || 0);
    const priceWePull = Number((aiPrice > 0 ? aiPrice : marketVal.price).toFixed(2));
    const aiHours = Number(ident.install_labor_hours || 0);
    const laborHours = aiHours > 0 ? aiHours : bookTime.hours;
    const conditionGrade = ident.condition_grade || marketVal.condition_grade;
    const bayInstallLabor = Number((laborHours * laborRate).toFixed(2));
    const pricePullInstall = Number((priceWePull + bayInstallLabor).toFixed(2));
    const bayInstallDisclaimer =
      String(ident.bay_install_disclaimer || '').trim().length >= 30
        ? String(ident.bay_install_disclaimer).trim()
        : buildItemSpecificBayInstallDisclaimer(pricingProbe, {
            condition_grade: conditionGrade,
            part_price: priceWePull,
            labor_hours: laborHours,
            labor_rate: laborRate,
            bay_install_labor: bayInstallLabor,
            bay_install_total: pricePullInstall,
            domain: bookTime.domain
          });
    const shippingClass = dims.local_pickup_only
      ? 'local_pickup_only'
      : computeShippingClass(dims.weight_lbs, `${tax.partType} ${fullTitle}`, dims.length_in, dims.width_in, dims.height_in);
    const secCode = generateSecurityCode();
    const cleanNotes = stripOffPlatformViolations(
      `VIN-Verified Donor: ${session.year} ${session.make} ${session.model} ${session.trim} ${session.engine} ${session.drivetrain} | Donor VIN: ${session.vin} | OEM MPN: ${resolvedMpn}`
    );

    const visionNotesParts = [
      stripOffPlatformViolations(ident.condition_notes || ''),
      ident.color ? `Color: ${ident.color}` : '',
      ident.material ? `Material: ${ident.material}` : '',
      ident.finish ? `Finish: ${ident.finish}` : ''
    ].filter(Boolean);
    const cleanDefectNote = visionNotesParts.join('. ') || `Used OEM ${ident.part_name} removed from ${session.year} ${session.make} ${session.model}; see actual multi-angle photos.`;

    const candidate = {
      sku,
      title: fullTitle,
      category: tax.partType,
      condition: ident.condition || 'Used',
      condition_grade: conditionGrade,
      brand: `${session.make} OEM`,
      oem_part_number: resolvedMpn,
      interchange_number: '',
      fitment_years: String(session.year),
      fitment_make: session.make,
      fitment_model: session.model,
      fitment_engine: session.engine,
      fitment_notes: cleanNotes,
      defect_disclosure: cleanDefectNote,
      price_we_pull: priceWePull,
      install_labor_hours: laborHours,
      labor_rate: laborRate,
      bay_install_labor: bayInstallLabor,
      bay_install_total: pricePullInstall,
      bay_install_disclaimer: bayInstallDisclaimer,
      weight_lbs: dims.weight_lbs,
      length_in: dims.length_in,
      width_in: dims.width_in,
      height_in: dims.height_in,
      shipping_class: shippingClass,
      verified_vin: session.vin,
      intake_session_id: session.session_code,
      intake_source: 'vin_intake_pipeline'
    };

    const description = ensureStockPhotoDisclosure(
      ensureBayInstallDisclaimerInDescription(
        buildRichStructuredDescription(candidate, settings),
        candidate,
        { bay_install_disclaimer: bayInstallDisclaimer }
      )
    );
    const gate = validateInventoryItemForPublish({ ...candidate, description });
    if (!gate.valid) {
      skippedItems.push({
        filename: group.images.map((i) => i.filename).join(', '),
        reason: `Quality gate blocked: ${gate.reasons.join('; ')}`
      });
      continue;
    }

    const ins = db.prepare(`
      INSERT INTO inventory_items (
        org_id, sku, title, category, condition, condition_id, brand,
        oem_part_number, interchange_number, placement_on_vehicle, donor_vehicle_id,
        fitment_years, fitment_make, fitment_model, fitment_engine, fitment_notes,
        description, defect_disclosure, bin_location, security_mark_code, security_mark_verified,
        photos_json, pull_status, allow_self_pull, price_self_pull, allow_we_pull, price_we_pull,
        allow_pull_install, price_pull_install, install_labor_hours, labor_rate,
        bay_install_labor, bay_install_total, bay_install_disclaimer, condition_grade, pricing_labor_verified, quantity,
        weight_lbs, length_in, width_in, height_in, shipping_class, handling_fee, handling_days,
        channels_json, status, verified_vin, intake_session_id, intake_source, created_at, updated_at
      ) VALUES (
        1, ?, ?, ?, ?, ?, ?,
        ?, '', ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, 1,
        ?, 'pulled_on_shelf', 0, 0, 1, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, 1, 1,
        ?, ?, ?, ?, ?, ?, ?,
        '{}', 'active', ?, ?, 'vin_intake_pipeline', ?, ?
      )
    `).run(
      sku, fullTitle, tax.partType, candidate.condition, 3000, candidate.brand,
      resolvedMpn, ident.placement_on_vehicle || 'Vehicle Specific', session.donor_vehicle_id || null,
      String(session.year), session.make, session.model, session.engine, cleanNotes,
      description, candidate.defect_disclosure, binPrefix, secCode,
      JSON.stringify(savedPhotos), priceWePull,
      laborHours > 0 ? 1 : 0, pricePullInstall, laborHours, laborRate,
      bayInstallLabor, pricePullInstall, bayInstallDisclaimer, conditionGrade,
      dims.weight_lbs, dims.length_in, dims.width_in, dims.height_in, shippingClass,
      Number(settings.handling_fee_default || 10), Number(settings.handling_days_default || 3),
      session.vin, session.session_code, now, now
    );

    const createdRow = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(Number(ins.lastInsertRowid));
    createdItems.push({
      item: createdRow,
      photos: savedPhotos,
      ai_provider: ident.provider,
      taxonomy: {
        shopify_taxonomy_id: tax.shopifyTaxonomyId,
        ebay_us_category_id: tax.ebayUsCategoryId
      },
      shopify_push: null
    });
  }

  // --- J. Run Permanent Catalog Deduplication Across SQLite ---
  const dedupeResult = deduplicateCatalog();

  // --- K. Push Each Surviving Active SKU Live to Shopify (with QR Security Tag in final photo slot!) ---
  const finalResults = [];
  for (const entry of createdItems) {
    const fresh = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(entry.item.id);
    if (!fresh || fresh.status !== 'active') {
      duplicateAnglesMerged += entry.photos.length;
      continue;
    }

    let shopifyPush = null;
    if (pushShopify && typeof pushToShopifyFn === 'function') {
      try {
        shopifyPush = await pushToShopifyFn(fresh, settings, targetUploadsDir);
      } catch (shErr) {
        shopifyPush = { pushed: false, error: shErr.message };
      }
    }

    const freshPhotos = (() => {
      try { return JSON.parse(fresh.photos_json || '[]'); } catch (_) { return entry.photos; }
    })();

    finalResults.push({
      sku: fresh.sku,
      title: fresh.title,
      category: fresh.category,
      oem_part_number: fresh.oem_part_number || '',
      placement_on_vehicle: fresh.placement_on_vehicle || '',
      verified_vin: fresh.verified_vin,
      intake_session_id: fresh.intake_session_id,
      price_we_pull: Number(fresh.price_we_pull),
      price_pull_install: Number(fresh.price_pull_install),
      install_labor_hours: Number(fresh.install_labor_hours),
      weight_lbs: Number(fresh.weight_lbs),
      dimensions_in: `${fresh.length_in}x${fresh.width_in}x${fresh.height_in}`,
      shipping_class: fresh.shipping_class,
      quantity: Number(fresh.quantity),
      bin_location: fresh.bin_location,
      security_mark_code: fresh.security_mark_code,
      photo_count: freshPhotos.length,
      thumbnail: freshPhotos[0] || '',
      ai_provider: entry.ai_provider,
      taxonomy: entry.taxonomy,
      shopify_push: shopifyPush
    });
  }

  logSync(
    'internal',
    'vin_ai_batch_intake',
    'batch_ai_publish',
    session.session_code,
    finalResults.length > 0 ? 'success' : 'warning',
    `${staffUser} ran Unified AI Batch Intake for VIN ${session.vin} (${session.year} ${session.make} ${session.model}): images=${collectedImages.length}, created=${finalResults.length}, merged_angles=${duplicateAnglesMerged}, sold_blocked=${blockedSoldItems.length}, srs_blocked=${blockedSrsItems.length}, skipped=${skippedItems.length}.`
  );

  return {
    ok: true,
    session: {
      session_code: session.session_code,
      vin: session.vin,
      title_check_required: isTitleCheckSessionVin(session.vin),
      year: session.year,
      make: session.make,
      model: session.model,
      trim: session.trim,
      engine: session.engine,
      drivetrain: session.drivetrain,
      transmission: session.transmission
    },
    auto_bin_prefix: binPrefix,
    folder_title: driveFolderTitle,
    vin_label_conflict: vinLabelConflict,
    vin_auto_locked: Boolean(vinResolutionMeta),
    vin_source: vinResolutionMeta?.vin_source || 'step1_session',
    gemini_vision_configured: Boolean(String(settings.gemini_api_key || process.env.GEMINI_API_KEY || '').trim()),
    input_sources: inputSources,
    total_photos_received: collectedImages.length,
    unique_photos_processed: uniqueImages.length,
    created_count: finalResults.length,
    duplicate_angles_merged: duplicateAnglesMerged,
    blocked_sold_count: blockedSoldItems.length,
    blocked_srs_count: blockedSrsItems.length,
    skipped_count: skippedItems.length,
    deduplication: dedupeResult,
    feeds_updated: [
      '/api/inventory',
      '/api/exports/shopify.csv',
      '/api/exports/crosslist.csv',
      '/api/exports/ebay.csv',
      '/api/exports/ebay-freight.csv',
      '/api/exports/google-merchant.xml',
      '/api/exports/meta.csv',
      '/api/exports/craigslist.csv'
    ],
    created_items: finalResults,
    blocked_sold_items: blockedSoldItems,
    blocked_srs_items: blockedSrsItems,
    skipped_items: skippedItems
  };
}

/* ==================== 7. MASTER PARENT GOOGLE DRIVE FOLDER MULTI-VEHICLE BATCH RUNNER (v29) ==================== */
const DEFAULT_MASTER_DRIVE_URL = 'https://drive.google.com/drive/u/0/folders/1upmnO9StviS4Wasuhy_GFcg8h1el9T4y';
const masterBatchJobs = new Map();
let latestMasterBatchJobId = '';

function decodeHtmlEntities(str = '') {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .trim();
}

async function enumerateGoogleDriveSubfolders(driveUrl, { fetchImpl = fetch } = {}) {
  const vCheck = validateFullDriveUrl(driveUrl);
  if (!vCheck.valid || vCheck.target?.type !== 'folder') {
    const err = new Error(vCheck.error || 'Provide a full parent Google Drive folder URL (https://drive.google.com/drive/folders/<ID>).');
    err.statusCode = 400;
    throw err;
  }
  const parentId = vCheck.target.id;
  const parentTitle = await fetchGoogleDriveFolderTitle(parentId, { fetchImpl });
  const subfolders = [];
  const seenIds = new Set();

  const apiKey = String(process.env.GOOGLE_DRIVE_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  const bearer = String(process.env.GOOGLE_DRIVE_ACCESS_TOKEN || '').trim();

  // 1) Official Drive API v3 folder listing when configured
  if (apiKey || bearer) {
    try {
      const q = encodeURIComponent(`'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
      const apiUrl = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,mimeType)&pageSize=200&orderBy=name${apiKey ? `&key=${encodeURIComponent(apiKey)}` : ''}`;
      const r = await fetchImpl(apiUrl, {
        headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
        signal: AbortSignal.timeout(15000)
      });
      if (r.ok) {
        const j = await r.json();
        for (const f of j.files || []) {
          if (!f?.id || seenIds.has(f.id)) continue;
          seenIds.add(f.id);
          subfolders.push({
            id: f.id,
            title: String(f.name || '').trim(),
            drive_url: `https://drive.google.com/drive/folders/${f.id}`
          });
        }
      }
    } catch (_) {}
  }

  // 2) Public Drive embeddedfolderview HTML listing
  if (!subfolders.length) {
    const embedUrl = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(parentId)}#list`;
    const resp = await fetchImpl(embedUrl, {
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AldridgeAutoCommandHub/v29)' },
      signal: AbortSignal.timeout(15000)
    });
    if (resp.ok) {
      const html = await resp.text();
      const re = /https:\/\/drive\.google\.com\/drive\/folders\/([A-Za-z0-9_-]{15,})[^>]*>[\s\S]*?<div class="flip-entry-title">([^<]+)<\/div>/gi;
      let m;
      while ((m = re.exec(html)) !== null) {
        const id = m[1];
        if (!id || id === parentId || seenIds.has(id)) continue;
        seenIds.add(id);
        subfolders.push({
          id,
          title: decodeHtmlEntities(m[2]),
          drive_url: `https://drive.google.com/drive/folders/${id}`
        });
      }
    }
  }

  // 3) Authenticated host gdrive CLI fallback
  if (!subfolders.length) {
    const cliList = tryGdriveCliJson(['readonly', 'ls', parentId, '--max', '200']);
    if (Array.isArray(cliList)) {
      for (const f of cliList) {
        if (!f?.id || seenIds.has(f.id)) continue;
        if (String(f.mimeType || '').includes('folder')) {
          seenIds.add(f.id);
          subfolders.push({
            id: f.id,
            title: String(f.name || '').trim(),
            drive_url: `https://drive.google.com/drive/folders/${f.id}`
          });
        }
      }
    }
  }

  return {
    parent_folder_id: parentId,
    parent_folder_title: parentTitle || 'Master Vehicle Photo Library',
    parent_drive_url: `https://drive.google.com/drive/folders/${parentId}`,
    subfolders
  };
}

async function classifyParentSubfoldersForVinBatch(subfolders = [], { fetchImpl = fetch } = {}) {
  const verifiedFolders = [];
  const needsVinFolders = [];

  const results = await Promise.all(
    subfolders.map(async (sf) => {
      const upperTitle = String(sf.title || '').toUpperCase();
      // Hard-block permanently banned ghost 2015 Buick LaCrosse (1G4GA5GR2FF246661) & extinct 2006 Ford F-150 (1FTPW14V36FB14920)
      if (/1G4GA5GR2FF246661|BUICK[\s_-]+LACROSSE|1FTPW14V36FB14920|FORD[\s_-]+F-?150|\bF-?150\b/i.test(upperTitle)) {
        const isF150 = /1FTPW14V36FB14920|F-?150/i.test(upperTitle);
        return {
          status: 'needs_vin',
          folder: {
            id: sf.id,
            title: sf.title,
            drive_url: sf.drive_url,
            detected_vin: isF150 ? '1FTPW14V36FB14920' : '1G4GA5GR2FF246661',
            reason: isF150
              ? 'PERMANENTLY BLOCKED DISPOSED VEHICLE: Extinct 2006 Ford F-150 (1FTPW14V36FB14920) is excluded by the 7-Vehicle Active Donor Allowlist Firewall.'
              : 'PERMANENTLY BLOCKED GHOST VEHICLE: 2015 Buick LaCrosse (1G4GA5GR2FF246661) was never owned by Aldridge Auto.'
          }
        };
      }

      const rawMatches = upperTitle.match(/\b[A-HJ-NPR-Z0-9]{17}\b/g) || [];
      let candidateVin = rawMatches[0] || '';
      // Exact verified Drive-record match for 2012/2013 Toyota 4Runner folder -> NHTSA ErrorCode: 0 "JTEBU5JR5D5117391"
      if (!candidateVin && (/JTEBU505117391|2012[\s_-]+TOYOTA[\s_-]+4RUNNER/i.test(upperTitle) || sf.id === '1sOZg5jhb-f6nX3qGcu_iywe7FKI54X_F')) {
        candidateVin = 'JTEBU5JR5D5117391';
      }
      // Exact verified door-jamb VIN sticker match (photo P0345 in folder 1lW253AcsLUBycQJe8Q2DS2UimSwgCvox):
      // MFD 10/'05 -> NHTSA ErrorCode: 0 "JHLRD78866C009763" (2005/2006 Honda CR-V EX 2.4L 4WD, WA Plate CLX7123)
      if (!candidateVin && (/HONDA[\s_-]+CR-?V/i.test(upperTitle) || sf.id === '1lW253AcsLUBycQJe8Q2DS2UimSwgCvox')) {
        candidateVin = 'JHLRD78866C009763';
      }

      if (!candidateVin) {
        return {
          status: 'needs_vin',
          folder: {
            id: sf.id,
            title: sf.title,
            drive_url: sf.drive_url,
            detected_vin: '',
            reason: 'Missing 17-character VIN in folder title — requires 17-char NHTSA-verified VIN or State + License Plate lookup before publishing.'
          }
        };
      }

      const strict = validateVinStrict(candidateVin);
      if (!strict.valid) {
        return {
          status: 'needs_vin',
          folder: {
            id: sf.id,
            title: sf.title,
            drive_url: sf.drive_url,
            detected_vin: candidateVin,
            reason: `Blocked / Invalid 17-char VIN (${candidateVin}): ${strict.reason}`
          }
        };
      }

      try {
        const decoded = await decodeVinLiveNhtsa(candidateVin);
        if (!decoded?.make || !decoded?.year) {
          return {
            status: 'needs_vin',
            folder: {
              id: sf.id,
              title: sf.title,
              drive_url: sf.drive_url,
              detected_vin: candidateVin,
              reason: `NHTSA vPIC could not decode factory Year/Make/Model for ${candidateVin} — verify stamped VIN.`
            }
          };
        }
        const allowCheck = isAllowedActiveDonorVehicle(decoded);
        if (!allowCheck.allowed) {
          return {
            status: 'needs_vin',
            folder: {
              id: sf.id,
              title: sf.title,
              drive_url: sf.drive_url,
              detected_vin: candidateVin,
              reason: allowCheck.reason
            }
          };
        }
        const conflict = detectFolderVinConflict(sf.title, decoded);
        return {
          status: 'verified',
          folder: {
            id: sf.id,
            title: sf.title,
            drive_url: sf.drive_url,
            vin: decoded.vin,
            year: decoded.year,
            make: decoded.make,
            model: decoded.model,
            trim: decoded.trim || '',
            engine: decoded.engine || '',
            drivetrain: decoded.drivetrain || '',
            auto_bin_prefix: buildAutoBinPrefix(decoded),
            vin_label_conflict: conflict.has_conflict ? conflict.warning : ''
          }
        };
      } catch (err) {
        return {
          status: 'needs_vin',
          folder: {
            id: sf.id,
            title: sf.title,
            drive_url: sf.drive_url,
            detected_vin: candidateVin,
            reason: err.message || `VIN ${candidateVin} failed live NHTSA verification.`
          }
        };
      }
    })
  );

  for (const r of results) {
    if (r.status === 'verified') verifiedFolders.push(r.folder);
    else needsVinFolders.push(r.folder);
  }

  return { verifiedFolders, needsVinFolders };
}

function persistMasterJobSnapshot(job) {
  try {
    const snap = {
      job_id: job.job_id,
      status: job.status,
      started_at: job.started_at,
      finished_at: job.finished_at,
      parent_folder_id: job.parent_folder_id,
      parent_folder_title: job.parent_folder_title,
      parent_drive_url: job.parent_drive_url,
      total_subfolders: job.total_subfolders,
      verified_17vin_count: job.verified_17vin_count,
      needs_vin_count: job.needs_vin_count,
      completed_folders: job.completed_folders,
      current_folder: job.current_folder,
      total_photos_received: job.total_photos_received,
      total_created_skus: job.total_created_skus,
      total_angles_merged: job.total_angles_merged,
      total_sold_blocked: job.total_sold_blocked,
      total_srs_blocked: job.total_srs_blocked,
      per_folder_results: job.per_folder_results,
      needs_vin_folders: job.needs_vin_folders,
      shopify_sync_result: job.shopify_sync_result,
      error: job.error || ''
    };
    db.prepare(`
      INSERT INTO business_settings (key, value_json, updated_at)
      VALUES ('master_batch_last_job', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(JSON.stringify(snap), new Date().toISOString());
  } catch (_) {}
}

function getMasterBatchJob(jobId) {
  if (jobId && masterBatchJobs.has(jobId)) {
    return masterBatchJobs.get(jobId);
  }
  try {
    const row = db.prepare("SELECT value_json FROM business_settings WHERE key = 'master_batch_last_job'").get();
    if (row?.value_json) {
      const parsed = JSON.parse(row.value_json);
      if (!jobId || parsed.job_id === jobId) return parsed;
    }
  } catch (_) {}
  return null;
}

function getLatestMasterBatchJob() {
  if (latestMasterBatchJobId && masterBatchJobs.has(latestMasterBatchJobId)) {
    return masterBatchJobs.get(latestMasterBatchJobId);
  }
  return getMasterBatchJob('');
}

async function startMasterParentFolderBatchJob(
  payload = {},
  staffUser = 'Shop Staff',
  { uploadsDir, baseUrl, fetchImpl = fetch, pushToShopifyFn = pushSingleItemToShopify, syncAllToShopifyFn = null } = {}
) {
  const driveUrl = String(payload.drive_url || payload.google_drive_url || DEFAULT_MASTER_DRIVE_URL).trim();
  const runAsync = !(payload.async === false || payload.async === 'false' || payload.sync === true || payload.sync === 'true');
  const pushShopify = !(payload.push_shopify === false || payload.push_shopify === 'false');
  const maxFilesPerFolder = Math.min(500, Math.max(1, Number(payload.max_files_per_folder || payload.max_files || 400)));
  const filterIds = Array.isArray(payload.folder_ids) && payload.folder_ids.length
    ? new Set(payload.folder_ids.map((x) => String(x).trim()))
    : null;

  const enumRes = await enumerateGoogleDriveSubfolders(driveUrl, { fetchImpl });
  if (!enumRes.subfolders.length) {
    const err = new Error(
      'No subfolders found inside this Google Drive folder. Verify you pasted the parent fleet folder URL and set sharing to "Anyone with the link (Viewer)".'
    );
    err.statusCode = 422;
    throw err;
  }

  const { verifiedFolders, needsVinFolders } = await classifyParentSubfoldersForVinBatch(enumRes.subfolders, { fetchImpl });
  const targetFolders = filterIds
    ? verifiedFolders.filter((f) => filterIds.has(f.id))
    : verifiedFolders;

  const jobId = `MSTR-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const job = {
    ok: true,
    job_id: jobId,
    status: 'running',
    started_at: new Date().toISOString(),
    finished_at: '',
    staff_user: staffUser,
    parent_folder_id: enumRes.parent_folder_id,
    parent_folder_title: enumRes.parent_folder_title,
    parent_drive_url: enumRes.parent_drive_url,
    total_subfolders: enumRes.subfolders.length,
    verified_17vin_count: targetFolders.length,
    needs_vin_count: needsVinFolders.length,
    completed_folders: 0,
    current_folder: targetFolders[0]?.title || '',
    total_photos_received: 0,
    total_created_skus: 0,
    total_angles_merged: 0,
    total_sold_blocked: 0,
    total_srs_blocked: 0,
    verified_17vin_folders: targetFolders,
    needs_vin_folders: needsVinFolders,
    per_folder_results: [],
    shopify_sync_result: null,
    poll_url: `/api/employee/intake/batch-ai-master/${jobId}`,
    error: ''
  };

  masterBatchJobs.set(jobId, job);
  latestMasterBatchJobId = jobId;
  persistMasterJobSnapshot(job);

  const executeJob = async () => {
    try {
      for (const folder of targetFolders) {
        job.current_folder = `${folder.title} (${folder.year} ${folder.make} ${folder.model})`;
        persistMasterJobSnapshot(job);
        const fStart = Date.now();
        try {
          const meta = await fetchImagesFromGoogleDriveUrl(folder.drive_url, { metadataOnly: true, fetchImpl });
          const totalInFolder = Math.min(maxFilesPerFolder, Math.max(1, Number(meta.total_discovered_files || meta.discovered_filenames?.length || 1)));
          const SLICE_SIZE = 60;
          let folderPhotos = 0;
          let folderCreated = 0;
          let folderMerged = 0;
          let folderSold = 0;
          let folderSrs = 0;
          let folderSkipped = 0;
          let resolvedVehicle = `${folder.year} ${folder.make} ${folder.model}`;
          let resolvedBin = folder.auto_bin_prefix;
          let sliceSessionCode = '';

          for (let sliceOffset = 0; sliceOffset < totalInFolder; sliceOffset += SLICE_SIZE) {
            const sliceLimit = Math.min(SLICE_SIZE, totalInFolder - sliceOffset);
            if (totalInFolder > SLICE_SIZE) {
              job.current_folder = `${folder.title} (${folder.year} ${folder.make} ${folder.model}) • files ${sliceOffset + 1}-${sliceOffset + sliceLimit}/${totalInFolder}`;
              persistMasterJobSnapshot(job);
            }
            const res = await runAiMultiInputBatchIntake(
              {
                ...(sliceSessionCode ? { session_code: sliceSessionCode } : { vin: folder.vin }),
                drive_url: folder.drive_url,
                bin_location: folder.auto_bin_prefix,
                grouping_mode: 'auto',
                confirm_vin_decode: true,
                offset: sliceOffset,
                max_files: sliceLimit,
                push_shopify: false
              },
              staffUser,
              { uploadsDir, baseUrl, fetchImpl, pushToShopifyFn }
            );
            if (res.session?.session_code) sliceSessionCode = res.session.session_code;
            if (res.session?.year) {
              resolvedVehicle = `${res.session.year} ${res.session.make} ${res.session.model}`.trim();
            }
            if (res.auto_bin_prefix) resolvedBin = res.auto_bin_prefix;
            folderPhotos += Number(res.total_photos_received || 0);
            folderCreated += Number(res.created_count || 0);
            folderMerged += Number(res.duplicate_angles_merged || 0);
            folderSold += Number(res.blocked_sold_count || 0);
            folderSrs += Number(res.blocked_srs_count || 0);
            folderSkipped += Number(res.skipped_count || 0);
          }

          const fSummary = {
            folder_id: folder.id,
            folder_title: folder.title,
            vin: folder.vin,
            vehicle: resolvedVehicle,
            bin_location: resolvedBin,
            status: 'completed',
            elapsed_sec: Number(((Date.now() - fStart) / 1000).toFixed(1)),
            photos_received: folderPhotos,
            created_count: folderCreated,
            angles_merged: folderMerged,
            sold_blocked: folderSold,
            srs_blocked: folderSrs,
            skipped_count: folderSkipped,
            vin_label_conflict: folder.vin_label_conflict || ''
          };
          job.per_folder_results.push(fSummary);
          job.total_photos_received += fSummary.photos_received;
          job.total_created_skus += fSummary.created_count;
          job.total_angles_merged += fSummary.angles_merged;
          job.total_sold_blocked += fSummary.sold_blocked;
          job.total_srs_blocked += fSummary.srs_blocked;
        } catch (folderErr) {
          job.per_folder_results.push({
            folder_id: folder.id,
            folder_title: folder.title,
            vin: folder.vin,
            vehicle: `${folder.year} ${folder.make} ${folder.model}`,
            bin_location: folder.auto_bin_prefix,
            status: 'error',
            elapsed_sec: Number(((Date.now() - fStart) / 1000).toFixed(1)),
            photos_received: 0,
            created_count: 0,
            error: folderErr.message || String(folderErr)
          });
        }
        job.completed_folders += 1;
        persistMasterJobSnapshot(job);
      }

      // Final catalog-wide deduplication pass
      job.current_folder = 'Final Catalog Deduplication & Feed Refresh';
      persistMasterJobSnapshot(job);
      deduplicateCatalog();

      // Optional automatic Shopify Co-Master Sync
      if (pushShopify && typeof syncAllToShopifyFn === 'function') {
        job.current_folder = 'Syncing All Verified SKUs to Shopify Co-Master';
        persistMasterJobSnapshot(job);
        try {
          job.shopify_sync_result = await syncAllToShopifyFn({ updateExisting: false });
        } catch (shErr) {
          job.shopify_sync_result = { ok: false, error: shErr.message || String(shErr) };
        }
      }

      job.current_folder = '';
      job.status = 'completed';
      job.finished_at = new Date().toISOString();
      persistMasterJobSnapshot(job);
      logSync(
        'internal',
        'master_drive_batch',
        'batch_ai_master_complete',
        jobId,
        'success',
        `${staffUser} completed Master Drive Batch ${jobId}: ${job.completed_folders}/${job.verified_17vin_count} 17-VIN folders, ${job.total_created_skus} SKUs created, ${job.total_photos_received} photos processed, ${job.needs_vin_count} folders queued for VIN lookup.`
      );
    } catch (fatalErr) {
      job.status = 'failed';
      job.error = fatalErr.message || String(fatalErr);
      job.finished_at = new Date().toISOString();
      persistMasterJobSnapshot(job);
    }
  };

  if (runAsync) {
    setImmediate(() => {
      executeJob().catch(() => {});
    });
    return { accepted: true, job };
  }

  await executeJob();
  return { accepted: false, job };
}

module.exports = {
  DEFAULT_MASTER_DRIVE_URL,
  detectBinaryFormat,
  extractVideoKeyFrames,
  parseMultipartFormData,
  extractImagesFromZipBuffer,
  parseGoogleDriveTarget,
  fetchGoogleDriveFolderTitle,
  fetchImagesFromGoogleDriveUrl,
  enumerateGoogleDriveSubfolders,
  classifyParentSubfoldersForVinBatch,
  startMasterParentFolderBatchJob,
  getMasterBatchJob,
  getLatestMasterBatchJob,
  ocrVinFromMediaFrames,
  resolveUniversalVinFromInput,
  runAiMultiInputBatchIntake
};
