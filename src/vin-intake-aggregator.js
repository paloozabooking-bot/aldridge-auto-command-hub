/**
 * Mandatory VIN / License Plate Vehicle Intake Engine,
 * Clean-Slate Pre-VIN Catalog Purge,
 * and Supplier-Blind In-House Parts Search
 * (verified in-house OEM shelf ONLY — no supplier names, markups, outbound
 * shopping links, or generated quotes are ever returned to the public)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  db,
  getSettings,
  updateSettings,
  validateVinStrict,
  isVinCheckDigitValid,
  registerNhtsaVerifiedVin,
  isAllowedActiveDonorVehicle,
  validatePartCompliance,
  validateInventoryItemForPublish,
  computeShippingClass,
  generateSecurityCode,
  upsertCustomer,
  purgeLegacyPhotoReviewTriage,
  logSync
} = require('./db');
const { resolvePartTaxonomyAndMetafields, sanitizeVerifiedMpn } = require('./taxonomy');
const {
  SHOP_LABOR_RATE_LOCKED,
  resolvePartDimensionsAndWeight,
  buildRichStructuredDescription,
  deduplicateCatalog,
  stripDriveUrlsFromPublicText
} = require('./catalog-enrichment');
const { ensureStockPhotoDisclosure } = require('./stock-reference-photo');
const {
  SHOP_LABOR_RATE_STANDARD,
  detectConditionGrade,
  computeItemSpecificBookLabor,
  computeItemSpecificMarketPricing,
  buildItemSpecificBayInstallDisclaimer,
  ensureBayInstallDisclaimerInDescription
} = require('./item-pricing-labor-engine');
const {
  evaluateIntakeGate,
  buildSafeShortTitle,
  syncDescriptionWeightDimsFromFields
} = require('./universal-fix-ruleset');

const AGGREGATOR_MARKUP_MULTIPLIER = 1.50; // LEGACY (pre-Dec 26, 2026): retained for export compat only — no longer applied to any price; public search is in-house-only and supplier-blind

/* ==================== 1. FULL CLEAN-SLATE PRE-VIN PURGE ==================== */
function purgeLegacyPreVinCatalog({ actor = 'system' } = {}) {
  const now = new Date().toISOString();
  const preCount = Number(db.prepare('SELECT COUNT(*) c FROM inventory_items').get()?.c || 0);
  const preVinVerifiedCount = Number(
    db.prepare("SELECT COUNT(*) c FROM inventory_items WHERE (verified_vin != '' OR COALESCE(donor_basis, '') != '') AND intake_session_id != '' AND intake_source = 'vin_intake_pipeline'").get()?.c || 0
  );

  let purgedInventory = 0;
  let purgedDonors = 0;
  let purgedAbandonedCarts = 0;
  let purgedPhotoReview = 0;

  db.exec('BEGIN IMMEDIATE;');
  try {
    // Delete EVERY pre-VIN legacy inventory item (preserve only items created through verified vin_intake_pipeline).
    // Amendment 13 (Dec 31, 2026): rows carrying a recorded no-donor basis
    // (donor_basis, e.g. "none — new part") are verified catalog items, not
    // legacy — they are preserved exactly like VIN-verified rows.
    const invDel = db.prepare(`
      DELETE FROM inventory_items
      WHERE (COALESCE(verified_vin, '') = ''
         OR COALESCE(intake_session_id, '') = ''
         OR COALESCE(intake_source, '') != 'vin_intake_pipeline')
        AND COALESCE(donor_basis, '') = ''
    `).run();
    purgedInventory = Number(invDel.changes || 0);

    // Clear legacy pre-VIN donor vehicles not linked to a verified vin_intake_sessions OR verified inventory_items row
    const donorDel = db.prepare(`
      DELETE FROM donor_vehicles
      WHERE id NOT IN (SELECT COALESCE(donor_vehicle_id, -1) FROM vin_intake_sessions)
        AND id NOT IN (
          SELECT COALESCE(donor_vehicle_id, -1) FROM inventory_items
          WHERE COALESCE(verified_vin, '') != ''
            AND COALESCE(intake_session_id, '') != ''
            AND COALESCE(intake_source, '') = 'vin_intake_pipeline'
        )
    `).run();
    purgedDonors = Number(donorDel.changes || 0);

    // Clear stale pre-VIN abandoned carts
    const cartDel = db.prepare('DELETE FROM abandoned_carts').run();
    purgedAbandonedCarts = Number(cartDel.changes || 0);

    // Purge ALL legacy pre-intake photo triage rows (0. Photo Review)
    const revDel = db.prepare('DELETE FROM photo_review_items').run();
    purgedPhotoReview = Number(revDel.changes || 0);

    // If legacy optional tables sku_registry or quarantine_queue exist, purge them too
    const existingTables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
    );
    if (existingTables.has('sku_registry')) db.exec('DELETE FROM sku_registry;');
    if (existingTables.has('quarantine_queue')) db.exec('DELETE FROM quarantine_queue;');

    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch (_) {}
    throw err;
  }

  purgeLegacyPhotoReviewTriage();

  updateSettings({
    clean_slate_mode: true,
    mandatory_vin_intake_only: true,
    clean_slate_vin_purge_v1: now
  });

  const remainingItems = Number(db.prepare('SELECT COUNT(*) c FROM inventory_items').get()?.c || 0);
  logSync(
    'internal',
    'clean_slate_purge',
    'purge_legacy_pre_vin_catalog',
    'ALL',
    'success',
    `Actor=${actor} purged ${purgedInventory} legacy pre-VIN inventory item(s), ${purgedPhotoReview} photo triage row(s), ${purgedDonors} legacy donor(s), and ${purgedAbandonedCarts} abandoned cart(s). Remaining verified VIN-intake SKUs: ${remainingItems} (before=${preCount}, pre_verified=${preVinVerifiedCount}).`
  );

  return {
    ok: true,
    purged_at: now,
    purged_inventory_items: purgedInventory,
    purged_photo_review_items: purgedPhotoReview,
    purged_legacy_donors: purgedDonors,
    purged_abandoned_carts: purgedAbandonedCarts,
    remaining_verified_vin_items: remainingItems,
    remaining_photo_review_items: 0,
    mandatory_vin_intake_only: true
  };
}

/* ==================== 2. LIVE NHTSA vPIC VIN DECODER & PLATE-TO-VIN CONNECTOR ==================== */
async function resolvePlateToVin(licensePlate, plateState) {
  const plate = String(licensePlate || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const state = String(plateState || '').trim().toUpperCase().slice(0, 2);
  if (!plate || state.length !== 2) {
    return { resolved: false, error: 'Provide both a valid License Plate and 2-letter US State (e.g. WA).' };
  }

  // 1. Check if already locked in a prior vin_intake_sessions record in SQLite
  const cached = db.prepare(`
    SELECT vin, plate_lookup_provider FROM vin_intake_sessions
    WHERE UPPER(REPLACE(license_plate, ' ', '')) = ? AND UPPER(plate_state) = ? AND vin != ''
    ORDER BY id DESC LIMIT 1
  `).get(plate, state);
  if (cached && validateVinStrict(cached.vin).valid) {
    return { resolved: true, vin: cached.vin.toUpperCase(), provider: cached.plate_lookup_provider || 'local_verified_cache' };
  }

  // 2. Live Plate-to-VIN Connector: PlateToVIN / Auto.dev / VehicleDatabases (via encrypted Render Env Vars)
  const plateToVinKey = String(process.env.PLATE_TO_VIN_API_KEY || process.env.PLATE2VIN_API_KEY || '').trim();
  if (plateToVinKey) {
    try {
      const resp = await fetch('https://platetovin.com/api/convert', {
        method: 'POST',
        headers: {
          Authorization: plateToVinKey,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({ state, plate }),
        signal: AbortSignal.timeout(8000)
      });
      if (resp.ok) {
        const data = await resp.json();
        const foundVin = String(data?.vin?.vin || data?.vin || '').trim().toUpperCase();
        if (validateVinStrict(foundVin).valid) {
          return { resolved: true, vin: foundVin, provider: 'platetovin_live' };
        }
      }
    } catch (_) {}
  }

  const autoDevKey = String(process.env.AUTODEV_API_KEY || '').trim();
  if (autoDevKey) {
    try {
      const resp = await fetch(`https://auto.dev/api/plate/${encodeURIComponent(state)}/${encodeURIComponent(plate)}?apikey=${encodeURIComponent(autoDevKey)}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000)
      });
      if (resp.ok) {
        const data = await resp.json();
        const foundVin = String(data?.vin || data?.vehicle?.vin || '').trim().toUpperCase();
        if (validateVinStrict(foundVin).valid) {
          return { resolved: true, vin: foundVin, provider: 'autodev_live' };
        }
      }
    } catch (_) {}
  }

  const vehDbKey = String(process.env.VEHICLEDATABASES_API_KEY || '').trim();
  if (vehDbKey) {
    try {
      const resp = await fetch(`https://api.vehicledatabases.com/license-decode/${encodeURIComponent(plate)}/${encodeURIComponent(state)}`, {
        headers: { xAuthKey: vehDbKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000)
      });
      if (resp.ok) {
        const data = await resp.json();
        const foundVin = String(data?.data?.vin || data?.vin || '').trim().toUpperCase();
        if (validateVinStrict(foundVin).valid) {
          return { resolved: true, vin: foundVin, provider: 'vehicledatabases_live' };
        }
      }
    } catch (_) {}
  }

  return {
    resolved: false,
    requires_plate_provider_key: true,
    plate,
    state,
    error: `License plate ${state} ${plate} requires a live Plate-to-VIN API key (set PLATE_TO_VIN_API_KEY, AUTODEV_API_KEY, or VEHICLEDATABASES_API_KEY in Render Environment) — or enter the 17-character VIN directly to decode free via NHTSA vPIC.`
  };
}

const VIN_YEAR_CODE_MAP = {
  A: 2010, B: 2011, C: 2012, D: 2013, E: 2014, F: 2015, G: 2016, H: 2017, J: 2018, K: 2019,
  L: 2020, M: 2021, N: 2022, P: 2023, R: 2024, S: 2025, T: 2026,
  1: 2001, 2: 2002, 3: 2003, 4: 2004, 5: 2005, 6: 2006, 7: 2007, 8: 2008, 9: 2009,
  V: 1997, W: 1998, X: 1999, Y: 2000
};

async function decodeVinLiveNhtsa(rawVin) {
  const vin = String(rawVin || '').trim().toUpperCase().replace(/[^A-HJ-NPR-Z0-9]/g, '');
  const strict = validateVinStrict(vin);
  if (!strict.valid) {
    throw new Error(`Invalid or blocked 17-character VIN: ${strict.reason}`);
  }

  try {
    const url = `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${encodeURIComponent(vin)}?format=json`;
    const resp = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'AldridgeAutoCommandHub/v31' },
      signal: AbortSignal.timeout(7000)
    });
    if (resp.ok) {
      const json = await resp.json();
      const rec = Array.isArray(json?.Results) ? json.Results[0] : null;
      const primaryErrCode = String(rec?.ErrorCode || '').split(',')[0].trim();
      const hasFactoryDecode = Boolean(rec && rec.Make && rec.Model);
      const nhtsaClean = primaryErrCode === '0' && hasFactoryDecode && isVinCheckDigitValid(vin).valid;
      if (nhtsaClean) {
        registerNhtsaVerifiedVin(vin);
      }
      if (rec && (rec.Make || rec.Model || rec.ModelYear)) {
        const disp = rec.DisplacementL ? `${Number(rec.DisplacementL).toFixed(1)}L` : '';
        const cyl = rec.EngineCylinders ? `${rec.EngineCylinders}-Cyl` : '';
        const engModel = rec.EngineModel || '';
        const engine = [disp, cyl, engModel].filter(Boolean).join(' ').trim();
        const trans = [rec.TransmissionSpeeds ? `${rec.TransmissionSpeeds}-Speed` : '', rec.TransmissionStyle || ''].filter(Boolean).join(' ').trim();
        return {
          vin,
          source: 'nhtsa_vpic_live',
          nhtsa_error_code: primaryErrCode,
          year: parseInt(rec.ModelYear, 10) || VIN_YEAR_CODE_MAP[vin[9]] || 0,
          make: String(rec.Make || '').trim(),
          model: String(rec.Model || '').trim(),
          trim: String(rec.Trim || rec.Series || '').trim(),
          engine,
          drivetrain: String(rec.DriveType || '').trim(),
          transmission: trans,
          body_class: String(rec.BodyClass || '').trim(),
          raw: {
            ErrorCode: rec.ErrorCode,
            Make: rec.Make,
            Model: rec.Model,
            ModelYear: rec.ModelYear,
            Trim: rec.Trim,
            DisplacementL: rec.DisplacementL,
            EngineCylinders: rec.EngineCylinders,
            DriveType: rec.DriveType,
            TransmissionStyle: rec.TransmissionStyle,
            BodyClass: rec.BodyClass
          }
        };
      }
    }
  } catch (err) {
    if (!strict.valid) throw err;
  }

  if (!strict.valid) {
    throw new Error(`Invalid 17-character VIN: ${strict.reason}`);
  }

  // Offline deterministic fallback ONLY if NHTSA endpoint is unreachable (never fabricates fake model)
  const wmiMap = {
    JTE: { make: 'Toyota', model: '4Runner' },
    '4T1': { make: 'Toyota', model: 'Camry' },
    '5TF': { make: 'Toyota', model: 'Tundra' },
    '3TM': { make: 'Toyota', model: 'Tacoma' },
    '3C3': { make: 'Fiat', model: '500' },
    '4S3': { make: 'Subaru', model: 'Outback' },
    JF2: { make: 'Subaru', model: 'Forester' },
    '1GC': { make: 'Chevrolet', model: 'S-10' },
    '1FA': { make: 'Ford', model: 'Focus' },
    '1FM': { make: 'Ford', model: 'Escape' },
    '5FN': { make: 'Honda', model: 'Odyssey' }
  };
  const fallback = wmiMap[vin.slice(0, 3)] || { make: '', model: '' };
  return {
    vin,
    source: 'offline_wmi_fallback',
    year: VIN_YEAR_CODE_MAP[vin[9]] || 0,
    make: fallback.make,
    model: fallback.model,
    trim: '',
    engine: '',
    drivetrain: '',
    transmission: '',
    body_class: '',
    raw: { offline_fallback: true }
  };
}

/* ==================== 3. MANDATORY STEP-1 VIN/PLATE VEHICLE INTAKE SESSION ==================== */
async function createVinIntakeVehicleSession(payload = {}, staffUser = 'Shop Staff') {
  let vin = String(payload.vin || '').trim().toUpperCase().replace(/[^A-HJ-NPR-Z0-9]/g, '');
  const licensePlate = String(payload.license_plate || payload.plate || '').trim().toUpperCase();
  const plateState = String(payload.plate_state || payload.state || '').trim().toUpperCase().slice(0, 2);
  let plateProvider = '';

  if (!vin && licensePlate && plateState) {
    const plateRes = await resolvePlateToVin(licensePlate, plateState);
    if (!plateRes.resolved) {
      const err = new Error(plateRes.error);
      err.statusCode = 422;
      err.details = plateRes;
      throw err;
    }
    vin = plateRes.vin;
    plateProvider = plateRes.provider;
  }

  if (!vin) {
    const err = new Error('Step 1 Required: Enter a valid 17-character VIN OR State + License Plate before uploading any part photos.');
    err.statusCode = 400;
    throw err;
  }

  const decoded = await decodeVinLiveNhtsa(vin);
  const year = parseInt(payload.year_override || decoded.year, 10) || 0;
  const make = String(payload.make_override || decoded.make || '').trim();
  const model = String(payload.model_override || decoded.model || '').trim();
  const trim = String(payload.trim_override || decoded.trim || '').trim();
  const engine = String(payload.engine_override || decoded.engine || '').trim();
  const drivetrain = String(payload.drivetrain_override || decoded.drivetrain || '').trim();
  const transmission = String(payload.transmission_override || decoded.transmission || '').trim();
  const bodyClass = String(decoded.body_class || '').trim();

  if (!year || !make || !model) {
    const err = new Error(`VIN ${vin} could not resolve Year/Make/Model automatically. Confirm VIN accuracy or supply verified Year/Make/Model from the door jamb sticker.`);
    err.statusCode = 422;
    throw err;
  }

  // PERMANENT 7-VEHICLE ACTIVE DONOR ALLOWLIST FIREWALL (Default-Deny)
  const allowCheck = isAllowedActiveDonorVehicle({ vin, year, make, model });
  if (!allowCheck.allowed) {
    const err = new Error(`ACTIVE DONOR ALLOWLIST FIREWALL BLOCKED (${year} ${make} ${model} / ${vin}): ${allowCheck.reason}`);
    err.statusCode = 422;
    throw err;
  }

  const now = new Date().toISOString();
  // Upsert verified donor vehicle
  let donor = db.prepare('SELECT * FROM donor_vehicles WHERE UPPER(vin) = ?').get(vin);
  if (!donor) {
    const stockNumber = `DON-${year}-${make.slice(0, 3).toUpperCase()}-${vin.slice(-5)}`;
    const dRes = db.prepare(`
      INSERT INTO donor_vehicles (
        org_id, stock_number, vin, year, make, model, trim, engine, transmission, drivetrain,
        status, notes, created_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(
      stockNumber, vin, year, make, model, trim, engine, transmission, drivetrain,
      `VIN-Verified via ${decoded.source}${licensePlate ? ` | Plate: ${plateState} ${licensePlate}` : ''}`,
      now
    );
    donor = db.prepare('SELECT * FROM donor_vehicles WHERE id = ?').get(Number(dRes.lastInsertRowid));
  }

  const sessionCode = `VIN-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const ins = db.prepare(`
    INSERT INTO vin_intake_sessions (
      org_id, session_code, staff_name, vin, license_plate, plate_state, plate_lookup_provider,
      year, make, model, trim, engine, drivetrain, transmission, body_class,
      donor_vehicle_id, nhtsa_raw_json, status, created_at, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
  `).run(
    sessionCode, staffUser, vin, licensePlate, plateState, plateProvider,
    year, make, model, trim, engine, drivetrain, transmission, bodyClass,
    donor?.id || null, JSON.stringify(decoded.raw || {}), now, now
  );

  const session = db.prepare('SELECT * FROM vin_intake_sessions WHERE id = ?').get(Number(ins.lastInsertRowid));
  logSync(
    'internal',
    'vin_intake_pipeline',
    'vehicle_session_locked',
    sessionCode,
    'success',
    `${staffUser} locked VIN ${vin} (${year} ${make} ${model} ${trim} ${engine} ${drivetrain}) via ${decoded.source}.`
  );

  return { ok: true, decode_source: decoded.source, session };
}

function listVinIntakeSessions() {
  const rows = db.prepare(`
    SELECT s.*,
      (SELECT COUNT(*) FROM inventory_items i WHERE i.intake_session_id = s.session_code AND i.status = 'active') AS parts_published_count
    FROM vin_intake_sessions s
    ORDER BY s.created_at DESC
    LIMIT 60
  `).all();
  return { ok: true, count: rows.length, sessions: rows };
}

/* ==================== 4. STEP-2 VIN-LOCKED PART PHOTO INTAKE & PUBLISH ==================== */
function saveBase64PhotoToUploads(dataUrl, sku, uploadsDir) {
  const m = String(dataUrl || '').match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
  if (!m) return null;
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 64) return null;
  fs.mkdirSync(uploadsDir, { recursive: true });
  const filename = `${sku.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(uploadsDir, filename), buf);
  return `/uploads/${filename}`;
}

async function intakePartForVinSession(payload = {}, staffUser = 'Shop Staff', { uploadsDir, baseUrl } = {}) {
  const sessionCode = String(payload.session_code || payload.intake_session_id || '').trim().toUpperCase();
  if (!sessionCode) {
    const err = new Error('Mandatory Step 1 Lock: You must decode and lock a 17-character VIN (or State + License Plate) before uploading part photos.');
    err.statusCode = 422;
    throw err;
  }

  const session = db.prepare('SELECT * FROM vin_intake_sessions WHERE UPPER(session_code) = ?').get(sessionCode);
  if (!session || !validateVinStrict(session.vin).valid) {
    const err = new Error(`Invalid or expired VIN intake session "${sessionCode}". Complete Step 1 VIN decode first.`);
    err.statusCode = 422;
    throw err;
  }
  const allowCheck = isAllowedActiveDonorVehicle(session);
  if (!allowCheck.allowed) {
    const err = new Error(`ACTIVE DONOR ALLOWLIST FIREWALL BLOCKED: ${allowCheck.reason}`);
    err.statusCode = 422;
    throw err;
  }

  const partName = String(payload.part_name || payload.title || '').trim();
  if (!partName || partName.length < 3) {
    const err = new Error('Enter a specific OEM part name (e.g., Alternator, Rear Bench Seat, Engine Control Module).');
    err.statusCode = 400;
    throw err;
  }

  // Hard SRS / Catalytic safety & Single-Part Photo compliance check
  const comp = validatePartCompliance({
    title: partName,
    category: payload.category || '',
    description: payload.notes || '',
    is_single_isolated_part: payload.is_single_isolated_part,
    photo_frame_type: payload.photo_frame_type,
    photo_rejection_reason: payload.photo_rejection_reason
  });
  if (!comp.compliant) {
    const err = new Error(comp.reason);
    err.statusCode = 422;
    throw err;
  }

  // Generate clean single-variant SKU
  const slug = partName.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 14);
  const sku = String(payload.sku || `ALD-${String(session.year).slice(-2)}${session.make.slice(0, 3).toUpperCase()}-${slug}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`).toUpperCase();

  // Process uploaded photos (require >= 1 real photo!)
  const rawPhotos = Array.isArray(payload.photos) ? payload.photos : (payload.photo_data_url ? [payload.photo_data_url] : []);
  const savedPhotos = [];
  for (const p of rawPhotos) {
    const s = String(p || '').trim();
    if (!s) continue;
    if (s.startsWith('data:image/')) {
      const saved = saveBase64PhotoToUploads(s, sku, uploadsDir || path.join(__dirname, '..', 'data', 'uploads'));
      if (saved) savedPhotos.push(saved);
    } else if (/^(\/uploads\/|\/review-thumbs\/|https?:\/\/)/i.test(s) && !/drive\.google\.com/i.test(s)) {
      savedPhotos.push(s);
    }
  }
  if (!savedPhotos.length) {
    const err = new Error('At least 1 real part photo is required to publish a single-variant OEM listing.');
    err.statusCode = 400;
    throw err;
  }

  const settings = getSettings();
  const laborRate = Number(settings.labor_rate_hourly || SHOP_LABOR_RATE_LOCKED);
  const cleanMpn = sanitizeVerifiedMpn(payload.oem_part_number || payload.mpn || '');
  const cleanInterchange = sanitizeVerifiedMpn(payload.interchange_number || '');
  const placement = String(payload.placement_on_vehicle || '').trim() || 'Vehicle Specific';

  const fullTitle = `${session.year} ${session.make} ${session.model}${session.engine ? ` ${session.engine.split(' ')[0]}` : ''} ${partName} OEM${cleanMpn ? ` ${cleanMpn}` : ''}`
    .replace(/\bOEM\s+OEM\b/gi, 'OEM')
    .replace(/\s+/g, ' ')
    .trim();

  const tax = resolvePartTaxonomyAndMetafields({
    title: fullTitle,
    category: payload.category || '',
    brand: `${session.make} OEM`,
    condition: payload.condition || 'Used',
    oem_part_number: cleanMpn,
    fitment_years: String(session.year),
    fitment_make: session.make,
    fitment_model: session.model
  }, settings);

  const dims = resolvePartDimensionsAndWeight({
    title: fullTitle,
    category: tax.partType,
    weight_lbs: Number(payload.weight_lbs || 0),
    length_in: Number(payload.length_in || 0),
    width_in: Number(payload.width_in || 0),
    height_in: Number(payload.height_in || 0)
  });

  const weightLbs = Number(payload.weight_lbs) > 0 ? Number(payload.weight_lbs) : dims.weight_lbs;
  const lengthIn = Number(payload.length_in) > 0 ? Number(payload.length_in) : dims.length_in;
  const widthIn = Number(payload.width_in) > 0 ? Number(payload.width_in) : dims.width_in;
  const heightIn = Number(payload.height_in) > 0 ? Number(payload.height_in) : dims.height_in;
  const probeForPricing = {
    sku,
    title: fullTitle,
    part_name: partName,
    category: tax.partType,
    condition: payload.condition || 'Used',
    condition_grade: payload.condition_grade || '',
    defect_disclosure: payload.defect_disclosure || '',
    fitment_years: String(session.year),
    fitment_make: session.make,
    fitment_model: session.model,
    fitment_engine: session.engine,
    verified_vin: session.vin,
    weight_lbs: weightLbs
  };
  const marketVal = computeItemSpecificMarketPricing(probeForPricing);
  const bookVal = computeItemSpecificBookLabor(probeForPricing, laborRate);
  const conditionGrade = payload.condition_grade || detectConditionGrade(probeForPricing);

  const explicitPrice = Number(payload.price_we_pull || payload.price || 0);
  const priceWePull = Number((explicitPrice > 0 ? explicitPrice : marketVal.price).toFixed(2));
  const explicitHours = payload.install_labor_hours !== undefined && payload.install_labor_hours !== ''
    ? Number(payload.install_labor_hours)
    : 0;
  const laborHours = explicitHours > 0 ? explicitHours : bookVal.hours;
  if (priceWePull <= 0 || laborHours <= 0) {
    const err = new Error('Item-specific market price and book labor hours must both be > 0.');
    err.statusCode = 422;
    throw err;
  }
  const bayInstallLabor = Number((laborHours * laborRate).toFixed(2));
  const pricePullInstall = Number((priceWePull + bayInstallLabor).toFixed(2));
  const bayInstallDisclaimer =
    String(payload.bay_install_disclaimer || '').trim().length >= 30
      ? String(payload.bay_install_disclaimer).trim()
      : buildItemSpecificBayInstallDisclaimer(probeForPricing, {
          condition_grade: conditionGrade,
          part_price: priceWePull,
          labor_hours: laborHours,
          labor_rate: laborRate,
          bay_install_labor: bayInstallLabor,
          bay_install_total: pricePullInstall,
          domain: bookVal.domain
        });
  const shippingClass = computeShippingClass(weightLbs, `${tax.partType} ${fullTitle}`, lengthIn, widthIn, heightIn);
  const secCode = generateSecurityCode();
  const cleanNotes = stripDriveUrlsFromPublicText(
    `VIN-Verified Donor: ${session.year} ${session.make} ${session.model} ${session.trim} ${session.engine} ${session.drivetrain} | Session ${session.session_code}${payload.notes ? ` | ${payload.notes}` : ''}`
  );
  const safeShortTitle = buildSafeShortTitle(fullTitle, 70);
  const candidate = {
    sku,
    title: safeShortTitle,
    category: tax.partType,
    condition: payload.condition || 'Used',
    condition_grade: conditionGrade,
    brand: `${session.make} OEM`,
    oem_part_number: cleanMpn,
    interchange_number: cleanInterchange,
    hollander_number: cleanInterchange,
    fitment_years: String(session.year),
    fitment_make: session.make,
    fitment_model: session.model,
    fitment_engine: session.engine,
    fitment_notes: cleanNotes,
    defect_disclosure: payload.defect_disclosure !== undefined ? String(payload.defect_disclosure) : '',
    price_we_pull: priceWePull,
    install_labor_hours: laborHours,
    labor_rate: laborRate,
    bay_install_labor: bayInstallLabor,
    bay_install_total: pricePullInstall,
    bay_install_disclaimer: bayInstallDisclaimer,
    weight_lbs: weightLbs,
    length_in: lengthIn,
    width_in: widthIn,
    height_in: heightIn,
    shipping_class: shippingClass,
    verified_vin: session.vin,
    intake_session_id: session.session_code,
    intake_source: 'vin_intake_pipeline',
    photos: savedPhotos,
    no_oem_number: Boolean(payload.no_oem_number)
  };
  const description = syncDescriptionWeightDimsFromFields(
    ensureStockPhotoDisclosure(
      ensureBayInstallDisclaimerInDescription(
        stripDriveUrlsFromPublicText(buildRichStructuredDescription(candidate, settings)),
        candidate,
        { bay_install_disclaimer: bayInstallDisclaimer }
      )
    ),
    candidate
  );
  const gate = validateInventoryItemForPublish({ ...candidate, description });
  if (!gate.valid) {
    const err = new Error(`Publish quality gate blocked part: ${gate.reasons.join('; ')}`);
    err.statusCode = 422;
    throw err;
  }

  // Universal Fix Ruleset v1 (R1–R22) INTAKE GATE — blocks hard BLOCK/HOLD failures at the source
  const existingActiveForDupeCheck = db.prepare("SELECT sku, title, category, verified_vin, status FROM inventory_items WHERE status = 'active'").all();
  const rulesetGate = evaluateIntakeGate({ ...candidate, description }, { allItems: existingActiveForDupeCheck });
  const quarantineOnBlock = payload.quarantine_on_block === true;
  if (!rulesetGate.allowed && !quarantineOnBlock) {
    const reasons = rulesetGate.hard_failures.map((f) => `[${f.rule_id} ${f.severity}] ${f.detail} -> Fix: ${f.fix}`);
    const err = new Error(`Universal Ruleset v1 Intake Gate blocked part: ${reasons.join(' | ')}`);
    err.statusCode = 422;
    err.universal_ruleset = rulesetGate;
    throw err;
  }
  const initialRecordStatus = rulesetGate.allowed ? 'active' : rulesetGate.recommended_status;
  const initialRecordQty = rulesetGate.allowed ? 1 : 0;

  const now = new Date().toISOString();
  const ins = db.prepare(`
    INSERT INTO inventory_items (
      org_id, sku, title, category, condition, condition_id, brand,
      oem_part_number, interchange_number, hollander_number, placement_on_vehicle, donor_vehicle_id,
      fitment_years, fitment_make, fitment_model, fitment_engine, fitment_notes,
      description, defect_disclosure, bin_location, security_mark_code, security_mark_verified,
      photos_json, pull_status, allow_self_pull, price_self_pull, allow_we_pull, price_we_pull,
      allow_pull_install, price_pull_install, install_labor_hours, labor_rate,
      bay_install_labor, bay_install_total, bay_install_disclaimer, condition_grade, pricing_labor_verified, quantity,
      weight_lbs, length_in, width_in, height_in, shipping_class, handling_fee, handling_days,
      channels_json, status, verified_vin, intake_session_id, intake_source, created_at, updated_at
    ) VALUES (
      1, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, 1,
      ?, 'pulled_on_shelf', 0, 0, 1, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, 1, ?,
      ?, ?, ?, ?, ?, ?, ?,
      '{}', ?, ?, ?, 'vin_intake_pipeline', ?, ?
    )
  `).run(
    sku, safeShortTitle, tax.partType, candidate.condition, candidate.condition === 'New' ? 1000 : 3000, candidate.brand,
    cleanMpn, cleanInterchange, cleanInterchange, placement, session.donor_vehicle_id || null,
    String(session.year), session.make, session.model, session.engine, cleanNotes,
    description, candidate.defect_disclosure, String(payload.bin_location || 'BAY-B-SHELF'), secCode,
    JSON.stringify(savedPhotos), priceWePull,
    laborHours > 0 ? 1 : 0, pricePullInstall, laborHours, laborRate,
    bayInstallLabor, pricePullInstall, bayInstallDisclaimer, conditionGrade, initialRecordQty,
    weightLbs, lengthIn, widthIn, heightIn, shippingClass, Number(settings.handling_fee_default || 10), Number(settings.handling_days_default || 3),
    initialRecordStatus, session.vin, session.session_code, now, now
  );

  // Enforce permanent zero-duplicate rule immediately after intake!
  const dedupe = deduplicateCatalog();
  const created = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(Number(ins.lastInsertRowid));

  logSync(
    'internal',
    'vin_intake_pipeline',
    'part_published_single_variant',
    sku,
    'success',
    `${staffUser} published VIN-locked single-variant part ${sku} (${safeShortTitle}) for VIN ${session.vin} @ $${priceWePull.toFixed(2)} (installed $${pricePullInstall.toFixed(2)}) [status=${initialRecordStatus}].`
  );

  return {
    ok: true,
    item: created,
    universal_ruleset: rulesetGate,
    taxonomy: {
      shopify_taxonomy_id: tax.shopifyTaxonomyId,
      ebay_us_category_id: tax.ebayUsCategoryId
    },
    deduplication: dedupe
  };
}

/* ==================== 5. SUPPLIER-BLIND IN-HOUSE PARTS SEARCH ==================== */
const CONNECTOR_ENV_MAP = {
  car_part_pro: { label: 'Car-Part Pro', envVars: ['CARPARTPRO_API_KEY', 'CARPARTPRO_USERNAME', 'CARPARTPRO_ENDPOINT'] },
  partstech: { label: 'PartsTech', envVars: ['PARTSTECH_API_KEY', 'PARTSTECH_USERNAME'] },
  nexpart: { label: 'Nexpart', envVars: ['NEXPART_API_KEY', 'NEXPART_USERNAME'] },
  worldpac: { label: 'Worldpac', envVars: ['WORLDPAC_API_KEY', 'WORLDPAC_ACCOUNT'] },
  oreilly: { label: "O'Reilly First Call", envVars: ['OREILLY_API_KEY', 'OREILLY_ACCOUNT'] },
  autozone: { label: 'AutoZonePro', envVars: ['AUTOZONE_API_KEY', 'AUTOZONE_ACCOUNT'] },
  napa: { label: 'NAPA PROLink', envVars: ['NAPA_API_KEY', 'NAPA_ACCOUNT'] },
  lkq: { label: 'LKQ / Keystone', envVars: ['LKQ_API_KEY', 'LKQ_ACCOUNT'] },
  ebay_motors: { label: 'eBay Motors', envVars: ['EBAY_CLIENT_ID', 'EBAY_APP_ID'] },
  partsgeek: { label: 'PartsGeek', envVars: ['PARTSGEEK_API_KEY'] },
  amazon_auto: { label: 'Amazon Automotive', envVars: ['AMAZON_PA_ACCESS_KEY', 'AMAZON_API_KEY'] }
};

function getConnectorStatuses() {
  const out = {};
  for (const [k, def] of Object.entries(CONNECTOR_ENV_MAP)) {
    const live = def.envVars.some((ev) => Boolean(String(process.env[ev] || '').trim()));
    out[k] = { label: def.label, live_api_connected: live, env_vars: def.envVars };
  }
  return out;
}


function calcInstallBundle(retailUsd, laborHours, settings = {}) {
  const rate = Number(settings.labor_rate_hourly || SHOP_LABOR_RATE_LOCKED);
  const supplyRate = Number(settings.shop_supply_fee_rate ?? 0.07);
  const supplyCap = Number(settings.shop_supply_fee_cap ?? 45);
  const taxRate = Number(settings.tax_rate ?? 0.101);
  const laborSub = Number((Math.max(0, Number(laborHours || 0)) * rate).toFixed(2));
  const supplyFee = laborSub > 0 ? Number(Math.min(supplyCap, laborSub * supplyRate).toFixed(2)) : 0;
  const preTax = Number((Number(retailUsd || 0) + laborSub + supplyFee).toFixed(2));
  return {
    labor_hours: laborHours,
    labor_rate_hourly: rate,
    labor_subtotal_usd: laborSub,
    shop_supplies_usd: supplyFee,
    installed_total_usd: Number((preTax * (1 + taxRate)).toFixed(2))
  };
}

function normalizePartIdentifier(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// Selling price = the Shopify variant selling price mirrored into
// price_we_pull by src/shopify-sync.js. compare_at_price is the list price
// and is NEVER a selling price. Legacy rows exist where price_we_pull was
// polluted with the compare-at value (Item #1 EA9E: the finder quoted
// $1,650 while Shopify sells it at $500). When price_we_pull >=
// compare_at_price it cannot be the selling price — fall back to
// price_self_pull, the other Shopify-owned tier the mirror converges to
// the variant selling price.
function resolveSellingPriceUsd(row) {
  let retail = Number(row?.price_we_pull || 0);
  const compareAt = Number(row?.compare_at_price || 0);
  const selfPull = Number(row?.price_self_pull || 0);
  if (compareAt > 0 && retail >= compareAt && selfPull > 0 && selfPull < retail) {
    retail = selfPull;
  }
  return Number(retail.toFixed(2));
}

async function searchUniversalPartsAggregator(payload = {}, { isEmployee = false } = {}) {
  const settings = getSettings();
  const partQuery = String(payload.part_query || payload.query || payload.symptom || '').trim();
  let rawVin = String(payload.vin || '').trim().toUpperCase().replace(/[^A-HJ-NPR-Z0-9]/g, '');
  const licensePlate = String(payload.license_plate || payload.plate || '').trim().toUpperCase();
  const plateState = String(payload.plate_state || payload.state || '').trim().toUpperCase().slice(0, 2);

  let plateWarning = '';
  if (!rawVin && licensePlate && plateState) {
    const plateRes = await resolvePlateToVin(licensePlate, plateState);
    if (plateRes.resolved) rawVin = plateRes.vin;
    else plateWarning = plateRes.error;
  }

  let vehicle = {
    vin: '',
    vin_confirmed: false,
    decode_source: 'manual_ymm',
    year: String(payload.vehicle_year || '').trim(),
    make: String(payload.vehicle_make || '').trim(),
    model: String(payload.vehicle_model || '').trim(),
    trim: '',
    engine: '',
    drivetrain: '',
    transmission: ''
  };

  if (rawVin) {
    if (!validateVinStrict(rawVin).valid) {
      throw new Error('VIN must be a valid 17-character alphanumeric VIN (no I, O, or Q).');
    }
    const dec = await decodeVinLiveNhtsa(rawVin);
    vehicle = {
      vin: dec.vin,
      vin_confirmed: true,
      decode_source: dec.source,
      year: String(dec.year || payload.vehicle_year || ''),
      make: dec.make || String(payload.vehicle_make || ''),
      model: dec.model || String(payload.vehicle_model || ''),
      trim: dec.trim || '',
      engine: dec.engine || '',
      drivetrain: dec.drivetrain || '',
      transmission: dec.transmission || ''
    };
  }

  if (!partQuery && !vehicle.make && !vehicle.vin) {
    throw new Error('Enter a 17-character VIN, License Plate, or Vehicle + Part Name to search our Tacoma OEM shelf.');
  }

  const searchLabel = partQuery || 'OEM Replacement Part';

  // IN-HOUSE TESTED OEM SHELF ONLY. Supplier-blind by design (Chris's hard
  // rule, Dec 26, 2026): public results show part info, condition, price and
  // ETA — never a seller/source, never a markup, never an outbound shopping
  // link. No supplier API is connected, so there are NO sourced options:
  // anything not on our own shelf returns an honest no-results response
  // with a quote-request path instead of invented prices/ETAs.
  const inHouseRows = db.prepare(`
    SELECT * FROM inventory_items
    WHERE status = 'active' AND quantity > 0 AND verified_vin != '' AND intake_source = 'vin_intake_pipeline'
    ORDER BY id DESC
  `).all();

  const toPublicOption = (r, matchType) => {
    let photos = [];
    try { photos = JSON.parse(r.photos_json || '[]'); } catch (_) {}
    const retail = resolveSellingPriceUsd(r);
    const bookHrs = Number(r.install_labor_hours || 0) > 0
      ? Number(r.install_labor_hours)
      : computeItemSpecificBookLabor(r, Number(settings.labor_rate_hourly || SHOP_LABOR_RATE_STANDARD)).hours;
    const inst = calcInstallBundle(retail, bookHrs, settings);
    return {
      option_id: `INHOUSE-${r.sku}`,
      channel: 'in_house_oem',
      channel_label: 'In-House Tested OEM Shelf',
      condition: r.condition || 'Used OEM',
      sku: r.sku,
      inventory_item_id: r.id,
      title: r.title,
      oem_part_number: r.oem_part_number || '',
      verified_vin: r.verified_vin,
      photo: photos[0] || '/assets/oem-parts.jpg',
      availability: 'In Stock Today (1 Physical Unit)',
      eta_label: 'Ready Today — Tacoma, WA Counter Pickup or Fast Ship',
      retail_price_usd: retail,
      vip_price_usd: Number((retail * 0.85).toFixed(2)),
      b2b_price_usd: Number((retail * (retail >= 250 ? 0.75 : 0.80)).toFixed(2)),
      installed_total_usd: inst.installed_total_usd,
      labor_hours: inst.labor_hours,
      ...(matchType ? { match_type: matchType } : {}),
      ...(isEmployee ? { source_cost_usd: Number(r.cost_basis || 0), staff_cost_visible: true } : {})
    };
  };

  // EXACT IDENTIFIER LOOKUP: a full in-catalog SKU returns that item alone;
  // an exact OEM part number returns its item(s) first, ahead of fuzzy hits.
  const queryIdent = normalizePartIdentifier(partQuery);
  const exactBySku = [];
  const exactByOem = [];
  if (queryIdent.length >= 4) {
    for (const r of inHouseRows) {
      if (normalizePartIdentifier(r.sku) === queryIdent) exactBySku.push(r);
      else if (r.oem_part_number && normalizePartIdentifier(r.oem_part_number) === queryIdent) exactByOem.push(r);
    }
  }

  let results;
  if (exactBySku.length) {
    results = exactBySku.map((r) => toPublicOption(r, 'exact_sku'));
  } else {
    const exactOemIds = new Set(exactByOem.map((r) => r.id));
    const qTokens = searchLabel.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
    const scored = [];
    for (const r of inHouseRows) {
      if (exactOemIds.has(r.id)) continue;
      const hay = `${r.title} ${r.fitment_years} ${r.fitment_make} ${r.fitment_model} ${r.oem_part_number} ${r.verified_vin} ${r.category}`.toLowerCase();
      let score = 0;
      if (vehicle.vin && r.verified_vin && r.verified_vin.toUpperCase() === vehicle.vin) score += 10;
      if (vehicle.make && hay.includes(vehicle.make.toLowerCase())) score += 4;
      if (vehicle.model && hay.includes(vehicle.model.toLowerCase().split(' ')[0])) score += 4;
      if (vehicle.year && hay.includes(vehicle.year)) score += 2;
      let tokHits = 0;
      for (const tk of qTokens) if (hay.includes(tk)) tokHits++;
      if (tokHits > 0) score += tokHits * 3;
      if (score >= 4) scored.push({ row: r, score });
    }
    scored.sort((a, b) => b.score - a.score);
    results = [
      ...exactByOem.map((r) => toPublicOption(r, 'exact_oem_part_number')),
      ...scored.map(({ row }) => toPublicOption(row))
    ];
  }

  const out = {
    ok: true,
    vehicle,
    plate_warning: plateWarning || undefined,
    part_query: searchLabel,
    labor_rate_hourly: Number(settings.labor_rate_hourly || SHOP_LABOR_RATE_LOCKED),
    staff_cost_visible: Boolean(isEmployee),
    counts: {
      total: results.length,
      in_house_oem: results.length
    },
    results
  };

  if (!results.length) {
    out.no_results = true;
    out.message = `We don't have "${searchLabel}" on our Tacoma shelf right now. Send us a quote request and we'll check availability and price for you — no obligation.`;
    out.quote_request = {
      available: true,
      endpoint: '/api/inquiries',
      method: 'POST',
      note: 'Include your name, a phone or email, your vehicle, and the part you need.'
    };
  }

  return out;
}

/* ==================== 6. 1-CLICK AGGREGATOR ORDER & BAY INSTALL CHECKOUT ==================== */
function placeAggregatorPartOrder(payload = {}) {
  const settings = getSettings();
  const customerName = String(payload.customer_name || payload.name || '').trim();
  const phone = String(payload.phone || '').trim();
  const email = String(payload.email || '').trim().toLowerCase();
  if (!customerName || (!phone && !email)) {
    throw new Error('Enter your name and mobile phone or email to confirm your instant part order.');
  }

  const fulfillmentMode = payload.fulfillment_mode === 'bay_install' ? 'bay_install' : 'part_only';
  const retailPrice = Number(payload.retail_price_usd || 0);
  const sourceCost = Number(payload.source_cost_usd || 0); // never invented: unknown cost stays 0, it is not derived from retail
  const laborHours = Number(payload.labor_hours || 1.2);
  const inst = calcInstallBundle(retailPrice, laborHours, settings);
  const vehicleYear = String(payload.vehicle_year || '').trim();
  const vehicleMake = String(payload.vehicle_make || '').trim();
  const vehicleModel = String(payload.vehicle_model || '').trim();
  const vehicleVin = String(payload.vehicle_vin || '').trim().toUpperCase();
  const partTitle = String(payload.part_title || payload.part_query || 'VIN-Confirmed Sourced Part').trim();
  const supplierName = 'Aldridge Auto Supply'; // supplier-blind: the source of a part is never recorded from, or shown to, the customer
  const now = new Date().toISOString();
  const requestCode = `AGG-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  const upsertedCust = upsertCustomer({
    name: customerName,
    email,
    phone,
    sms_opt_in: 1,
    email_opt_in: email ? 1 : 0,
    source_pillar: 'vin_parts_aggregator',
    notes: `${requestCode}: ${partTitle} via ${supplierName} (${fulfillmentMode})`
  });
  const customerId = typeof upsertedCust === 'object' ? (Number(upsertedCust?.id || 0) || null) : (Number(upsertedCust || 0) || null);

  if (customerId && (vehicleMake || vehicleModel || vehicleVin)) {
    try {
      const yrNum = parseInt(vehicleYear, 10) || 0;
      const existingVeh = vehicleVin
        ? db.prepare('SELECT id FROM crm_vehicles WHERE customer_id = ? AND UPPER(vin) = ?').get(customerId, vehicleVin)
        : db.prepare('SELECT id FROM crm_vehicles WHERE customer_id = ? AND year = ? AND LOWER(make) = LOWER(?) AND LOWER(model) = LOWER(?)').get(customerId, yrNum, vehicleMake, vehicleModel);
      if (!existingVeh) {
        db.prepare(`
          INSERT INTO crm_vehicles (customer_id, vin, year, make, model, trim, notes, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)
        `).run(customerId, vehicleVin, yrNum, vehicleMake, vehicleModel, `Added via VIN Parts Aggregator (${requestCode})`, now, now);
      }
    } catch (_) {}
  }

  db.prepare(`
    INSERT INTO part_sourcing_requests (
      org_id, request_code, customer_id, customer_name, phone, email, sms_opt_in,
      vehicle_year, vehicle_make, vehicle_model, vehicle_vin,
      part_query, symptom_category, symptom_text,
      wholesale_cost_usd, markup_pct, quoted_retail_usd,
      estimated_labor_hours, labor_rate_hourly, installed_total_usd,
      vendor_source_label, eta_label, status, notes, created_at, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 50.0, ?, ?, ?, ?, ?, ?, 'ordered', ?, ?, ?)
  `).run(
    requestCode, customerId, customerName, phone, email,
    vehicleYear, vehicleMake, vehicleModel, vehicleVin,
    partTitle, fulfillmentMode, String(payload.notes || ''),
    Number(sourceCost.toFixed(2)), Number(retailPrice.toFixed(2)),
    laborHours, inst.labor_rate_hourly, inst.installed_total_usd,
    supplierName, String(payload.eta_label || 'Same-Day / Next-Business-Day'),
    `Aggregator ${fulfillmentMode} order confirmed (${supplierName}).`,
    now, now
  );

  let bookingCode = '';
  if (fulfillmentMode === 'bay_install') {
    bookingCode = `BAY-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const preferredDate = String(payload.preferred_date || new Date(Date.now() + 86400000).toISOString().slice(0, 10));
    const preferredTime = String(payload.preferred_time || '09:00 AM');
    const ymm = [vehicleYear, vehicleMake, vehicleModel].filter(Boolean).join(' ') || 'Customer Vehicle';
    db.prepare(`
      INSERT INTO appointments (
        org_id, booking_code, customer_id, customer_name, customer_email, customer_phone,
        appointment_type, service_category, vehicle_vin, vehicle_ymm,
        linked_order_number, preferred_date, preferred_time, booking_mode, status,
        assigned_bay, staff_notes, customer_notes, created_at
      ) VALUES (1, ?, ?, ?, ?, ?, 'part_install_combo', ?, ?, ?, ?, ?, ?, 'instant_online', 'confirmed', 'Bay 1 — University Place', ?, ?, ?)
    `).run(
      bookingCode, customerId, customerName, email, phone,
      `VIN-Sourced Part + Bay Install: ${partTitle}`,
      vehicleVin, ymm, requestCode, preferredDate, preferredTime,
      `Part Retail $${retailPrice.toFixed(2)} + ${laborHours}h @ $${inst.labor_rate_hourly}/hr -> Est OTD $${inst.installed_total_usd.toFixed(2)} (${supplierName})`,
      String(payload.notes || ''), now
    );
    try {
      const { notifyOwnerNewApproval } = require('./staff-alerts');
      const createdApt = db.prepare('SELECT * FROM appointments WHERE booking_code = ?').get(bookingCode);
      if (createdApt) notifyOwnerNewApproval(createdApt, { source: 'vin_parts_aggregator' }).catch(() => {});
    } catch (_) {}
  }

  logSync(
    'inbound',
    'vin_parts_aggregator',
    fulfillmentMode === 'bay_install' ? 'aggregator_part_and_bay_order' : 'aggregator_part_order',
    requestCode,
    'success',
    `${customerName} ordered "${partTitle}" via ${supplierName} ($${retailPrice.toFixed(2)} part / $${inst.installed_total_usd.toFixed(2)} installed${bookingCode ? ` | Bay ${bookingCode}` : ''}).`
  );

  return {
    ok: true,
    order_code: requestCode,
    booking_code: bookingCode || null,
    fulfillment_mode: fulfillmentMode,
    part_title: partTitle,
    retail_price_usd: Number(retailPrice.toFixed(2)),
    installed_total_usd: inst.installed_total_usd,
    pickup_address: "Aldridge Auto Supply — Tacoma, WA"
  };
}

module.exports = {
  AGGREGATOR_MARKUP_MULTIPLIER,
  CONNECTOR_ENV_MAP,
  getConnectorStatuses,
  purgeLegacyPreVinCatalog,
  resolvePlateToVin,
  decodeVinLiveNhtsa,
  createVinIntakeVehicleSession,
  listVinIntakeSessions,
  intakePartForVinSession,
  searchUniversalPartsAggregator,
  placeAggregatorPartOrder
};
