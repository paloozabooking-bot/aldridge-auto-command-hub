const crypto = require('node:crypto');
const {
  db,
  getSettings,
  ACTIVE_DONOR_ALLOWLIST,
  isAllowedActiveDonorVehicle,
  upsertCustomer,
  logSync
} = require('./db');
const { resolvePublicAppBaseUrl } = require('./qr-card');
const { computeItemSpecificBookLabor } = require('./item-pricing-labor-engine');
const { createPartSourcingQuote } = require('./sourcing-services');

// Additive SQLite table for AI Voice Receptionist call logs (never touches existing tables destructively)
db.exec(`
  CREATE TABLE IF NOT EXISTS voice_call_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    call_sid TEXT UNIQUE NOT NULL,
    caller_phone TEXT NOT NULL DEFAULT '',
    caller_name TEXT DEFAULT '',
    department TEXT NOT NULL DEFAULT 'general',
    vehicle_info TEXT DEFAULT '',
    vin TEXT DEFAULT '',
    part_query TEXT DEFAULT '',
    matched_skus_json TEXT DEFAULT '[]',
    transcript_json TEXT DEFAULT '[]',
    summary TEXT DEFAULT '',
    action_needed TEXT DEFAULT '',
    sms_caller_sent INTEGER NOT NULL DEFAULT 0,
    sms_caller_body TEXT DEFAULT '',
    sms_owner_sent INTEGER NOT NULL DEFAULT 0,
    sms_owner_body TEXT DEFAULT '',
    recording_url TEXT DEFAULT '',
    inquiry_ticket TEXT DEFAULT '',
    source TEXT NOT NULL DEFAULT 'twilio',
    status TEXT NOT NULL DEFAULT 'in_progress',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_voice_call_logs_created ON voice_call_logs(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_voice_call_logs_dept ON voice_call_logs(department);
`);

// Safe additive funnel state & CRM linking columns for finite, zero-loop call flows
for (const [col, def] of [
  ['funnel_stage', "TEXT DEFAULT 'greeting'"],
  ['booking_code', "TEXT DEFAULT ''"],
  ['preferred_slot', "TEXT DEFAULT ''"],
  ['symptom_or_request', "TEXT DEFAULT ''"],
  ['customer_id', 'INTEGER']
]) {
  try {
    const cols = db.prepare('PRAGMA table_info(voice_call_logs)').all();
    if (!cols.some((c) => c.name === col)) {
      db.exec(`ALTER TABLE voice_call_logs ADD COLUMN ${col} ${def};`);
    }
  } catch (_) {}
}

const GEMINI_VOICE_MODEL = 'gemini-2.5-flash';
const DEFAULT_TTS_VOICE = 'Google.en-US-Chirp3-HD-Aoede';
const SHOP_HAZMAT_FEE = 10.0;
const SHOP_SUPPLIES_FEE = 10.0;
const SHOP_SALES_TAX_RATE = 0.105; // 10.5% WA sales tax
const WHOLESALE_PARTS_MARKUP_INTERNAL = 0.50; // Internal only — NEVER disclosed or quoted to callers
const UHAUL_FALLBACK_PHONE = '1-800-GO-UHAUL (1-800-468-4285)';
const ONE_RING_CARRIER_SECONDS = 5; // ~1 ring on standard US carrier cadence (5-6s)
const MANDATORY_ESTIMATE_DISCLAIMER = 'All estimates are subject to physical inspection and verification.';
const PARTS_LOOKUP_HIERARCHY = [
  'In-Stock Verified OEM Inventory',
  'AutoZone',
  'Worldpac',
  'Car-PartPro.com',
  'PartsGeek',
  'Amazon'
];

function resolveTtsVoice(settings) {
  const s = settings || {};
  return String(s.voice_tts_voice || process.env.VOICE_TTS_VOICE || DEFAULT_TTS_VOICE).trim() || DEFAULT_TTS_VOICE;
}

const ESTATE_SALES_LISTINGS = [
  {
    key: 'drv_rv',
    title: '2018 DRV Mobile Suites 40KSSB4 Quad-Slide Fifth-Wheel RV (Standalone)',
    price_usd: 59990,
    price_note: '$59,990 firm (standalone)'
  }
];

function xmlEscape(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function normalizeE164Phone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (String(raw || '').trim().startsWith('+')) return `+${digits}`;
  return `+${digits}`;
}

function formatUsPhoneDisplay(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  const d = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  return String(raw || '').trim() || 'Unknown Caller';
}

function parseFormUrlEncoded(rawBody) {
  const params = new URLSearchParams(String(rawBody || ''));
  const obj = {};
  for (const [k, v] of params.entries()) {
    obj[k] = v;
  }
  return obj;
}

function verifyTwilioSignature(fullUrl, formParams, signatureHeader, authToken) {
  if (!authToken || !signatureHeader) return false;
  const sortedKeys = Object.keys(formParams || {}).sort();
  let data = String(fullUrl || '');
  for (const k of sortedKeys) {
    data += k + String(formParams[k] ?? '');
  }
  const expected = crypto.createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signatureHeader)));
  } catch (_) {
    return false;
  }
}

function extractVinFromText(text) {
  const match = String(text || '').toUpperCase().match(/\b[A-HJ-NPR-Z0-9]{17}\b/);
  return match ? match[0] : '';
}

function extractVehicleSummary(text) {
  const raw = String(text || '');
  const yearMatch = raw.match(/\b(19[89]\d|20[0-2]\d)\b/);
  const makeMatch = raw.match(/\b(toyota|honda|dodge|ram|fiat|ford|chevy|chevrolet|subaru|nissan|lexus|acura|jeep|chrysler|gmc|mazda|hyundai|kia|bmw|mercedes|volkswagen|vw|drv)\b/i);
  const modelMatch = raw.match(/\b(4runner|4 runner|tundra|rav4|rav 4|cr-v|crv|dakota|500|f-450|f450|f-150|camry|corolla|tacoma|civic|accord|pilot|odyssey|outback|forester|equinox|mobile suites)\b/i);
  const parts = [
    yearMatch ? yearMatch[1] : '',
    makeMatch ? makeMatch[1] : '',
    modelMatch ? modelMatch[1] : ''
  ].filter(Boolean);
  return parts.join(' ').trim();
}

function extractCallerName(text) {
  const raw = String(text || '').trim();
  const patterns = [
    /\b(?:this is|my name is|i'm|i am|call me)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i,
    /\b(?:from)\s+([A-Z][A-Za-z0-9'&\s]{2,32}(?:Auto|Repair|Collision|Motors|Shop|Body|Fleet|Service))/i
  ];
  for (const re of patterns) {
    const m = raw.match(re);
    if (m && m[1]) {
      const cleaned = m[1].trim();
      if (!/^(calling|looking|needing|trying|asking|interested|here)$/i.test(cleaned)) {
        return cleaned;
      }
    }
  }
  return '';
}

const ACTIVE_LOCKED_STAGES = new Set([
  'repair_ask_details',
  'repair_ask_slot',
  'uhaul_ask_details',
  'parts_ask_item',
  'parts_confirm_hold',
  'parts_offer_sourcing',
  'sales_ask_contact'
]);

function isUhaulReservationHolderOrOnSite(q) {
  return /\b(have a reservation|already have a|existing reservation|my u-?haul reservation|here for my u-?haul|on site|onsite|at the lot|in the parking lot|ready to check out|ready for pickup|here to pick up|picking up my (?:truck|u-?haul|trailer|van)|returning (?:my )?(?:truck|u-?haul|trailer|keys)|reservation number|confirmation number)\b/i.test(q);
}

function classifyDepartment(utterance, dtmfDigit = '', priorDept = 'general', stage = 'greeting') {
  const digit = String(dtmfDigit || '').trim();
  if (digit === '0') return 'live_agent';
  if (digit === '9') return 'uhaul_priority';
  if (digit === '1') return 'repair';
  if (digit === '2') return 'parts';
  if (digit === '3') return 'uhaul';

  const q = String(utterance || '').toLowerCase().trim();
  if (!q) return priorDept || 'general';

  // Priority U-Haul Reservation Holder / On-Site Checkout -> Direct Live Agent (Chris) immediately!
  if (isUhaulReservationHolderOrOnSite(q)) {
    return 'uhaul_priority';
  }

  // Direct Live-Agent escape hatch on EVERY branch (never trap callers in voicemail-only/text-only dead ends)
  if (/\b(live agent|live person|human|real person|operator|representative|speak to chris|talk to chris|talk to someone|speak to someone|transfer|manager|owner|skip ai|no ai|hate ai|skip)\b/i.test(q)) {
    return 'live_agent';
  }

  // Explicit voicemail request
  if (/\b(voicemail|leave a message|just a message|record a message)\b/i.test(q)) {
    return 'voicemail';
  }

  // Once a caller is inside an active department funnel, stay locked in that funnel so
  // e.g. saying "alternator died" in Repair or "install tomorrow" in Parts never cross-talks!
  if (priorDept && priorDept !== 'general' && ACTIVE_LOCKED_STAGES.has(String(stage || ''))) {
    return priorDept;
  }

  if (/\b(u-?h?a[ul]{2}|you\s+h?a[ul]{2}|yoo\s*haul|u-?all|moving|rental|rent|reservation|reserve|moving\s+truck|box\s+truck|cargo\s+van|trailer|drop\s*off|truck\s+share|046117|10\s*foot|15\s*foot|20\s*foot|26\s*foot)\b/i.test(q)) {
    return 'uhaul';
  }
  if (/\b(rv|fifth.?wheel|5th.?wheel|drv|mobile suites|40kssb4|f-?450|dually|package deal|estate)\b/i.test(q)) {
    return 'sales';
  }
  if (/\b(wholesale|b2b|body shop|collision center|repair shop|commercial account|bulk order|shop pro|fleet account|dealer discount|multiple parts|package discount)\b/i.test(q)) {
    return 'b2b';
  }
  const hasExplicitBuyOrStockAsk = /\b(used part|oem part|auto parts?|parts?|parks?|in stock|do you have|looking for a|buy a|sku|mpn)\b/i.test(q);
  const hasPartComponent = /\b(alternator|starter|headlight|taillight|bumper|door|mirror|transmission|axle|radiator|ecu|pcm|module|grille|fender|hood|bed panel|caliper|wheel|rim)\b/i.test(q);
  const hasExplicitRepairAsk = /\b(check engine|diagnostic|inspection|mechanic|auto repair|repairs?|service|fix my|replace|replacing|replacement|brakes?|oil change|air conditioning|a\/c|suspension|alignment|squeaking|grinding|overheating|won't start|won't crank|slipping|leaking|died|stall|labor rate|appointment|book a bay|scan)\b/i.test(q);

  if (hasExplicitRepairAsk && !hasExplicitBuyOrStockAsk) {
    return 'repair';
  }
  if (hasExplicitBuyOrStockAsk || hasPartComponent) {
    return 'parts';
  }
  // If already in a specific department (e.g. U-Haul or Repair), stay there on follow-up turns
  if (priorDept && priorDept !== 'general') {
    return priorDept;
  }
  if (/\b(oem|engine|4runner|tundra|dakota|cr-?v|rav4|fiat 500)\b/i.test(q)) {
    return 'parts';
  }
  if (/\b(battery|install|quote|estimate)\b/i.test(q)) {
    return 'repair';
  }
  return 'general';
}

const KNOWN_MAKES = [
  'toyota', 'honda', 'dodge', 'ram', 'fiat', 'ford', 'chevrolet', 'chevy', 'subaru', 'nissan',
  'jeep', 'chrysler', 'gmc', 'mazda', 'hyundai', 'kia', 'bmw', 'mercedes', 'volkswagen', 'vw',
  'lexus', 'acura', 'buick', 'cadillac', 'pontiac', 'mitsubishi', 'volvo', 'audi', 'infiniti',
  'lincoln', 'mercury', 'saturn', 'scion', 'suzuki', 'isuzu', 'mini'
];

const MODEL_ALIASES = {
  '4runner': ['4runner', '4 runner', 'four runner'],
  'tundra': ['tundra'],
  'rav4': ['rav4', 'rav 4'],
  'cr-v': ['cr-v', 'crv', 'cr v'],
  'dakota': ['dakota'],
  '500': ['fiat 500', ' 500 '],
  'durango': ['durango'],
  'camry': ['camry'],
  'corolla': ['corolla'],
  'tacoma': ['tacoma'],
  'highlander': ['highlander'],
  'prius': ['prius'],
  'sienna': ['sienna'],
  'sequoia': ['sequoia'],
  'civic': ['civic'],
  'accord': ['accord'],
  'pilot': ['pilot'],
  'odyssey': ['odyssey'],
  'charger': ['charger'],
  'challenger': ['challenger'],
  'caravan': ['caravan', 'grand caravan'],
  'journey': ['journey'],
  'nitro': ['nitro'],
  'caliber': ['caliber'],
  'avenger': ['avenger'],
  'ram 1500': ['ram 1500', 'ram 2500', 'ram 3500'],
  'f-150': ['f-150', 'f150'],
  'f-250': ['f-250', 'f250'],
  'f-350': ['f-350', 'f350'],
  'f-450': ['f-450', 'f450'],
  'explorer': ['explorer'],
  'escape': ['escape'],
  'mustang': ['mustang'],
  'focus': ['focus'],
  'fusion': ['fusion'],
  'ranger': ['ranger'],
  'silverado': ['silverado'],
  'equinox': ['equinox'],
  'tahoe': ['tahoe'],
  'suburban': ['suburban'],
  'malibu': ['malibu'],
  'impala': ['impala'],
  'outback': ['outback'],
  'forester': ['forester'],
  'impreza': ['impreza'],
  'legacy': ['legacy'],
  'crosstrek': ['crosstrek'],
  'altima': ['altima'],
  'sentra': ['sentra'],
  'maxima': ['maxima'],
  'frontier': ['frontier'],
  'titan': ['titan'],
  'rogue': ['rogue'],
  'xterra': ['xterra'],
  'wrangler': ['wrangler'],
  'cherokee': ['cherokee', 'grand cherokee']
};

const COMPONENT_GROUPS = [
  { key: 'transmission', terms: ['transmission', 'transaxle', 'gearbox', 'tranny'] },
  { key: 'engine', terms: ['engine', 'motor', 'long block', 'short block', 'cylinder head'] },
  { key: 'transfer_case', terms: ['transfer case', 't-case'] },
  { key: 'differential', terms: ['differential', 'rear end', 'diff'] },
  { key: 'driveshaft', terms: ['driveshaft', 'drive shaft', 'propeller shaft'] },
  { key: 'axle', terms: ['axle', 'cv axle', 'half shaft'] },
  { key: 'headlight', terms: ['headlight', 'headlamp'] },
  { key: 'taillight', terms: ['taillight', 'tail light', 'tail lamp'] },
  { key: 'alternator', terms: ['alternator'] },
  { key: 'starter', terms: ['starter'] },
  { key: 'radiator', terms: ['radiator', 'cooling fan', 'condenser'] },
  { key: 'bumper', terms: ['bumper'] },
  { key: 'door', terms: ['door'] },
  { key: 'fender', terms: ['fender'] },
  { key: 'hood', terms: ['hood'] },
  { key: 'mirror', terms: ['mirror'] },
  { key: 'grille', terms: ['grille', 'grill'] },
  { key: 'tailgate', terms: ['tailgate', 'liftgate', 'hatch', 'trunk lid'] },
  { key: 'bed', terms: ['bed panel', 'truck bed', 'bedside'] },
  { key: 'wheel', terms: ['wheel', 'rim', 'hubcap'] },
  { key: 'caliper', terms: ['caliper', 'brake'] },
  { key: 'strut', terms: ['strut', 'shock', 'control arm', 'knuckle', 'spindle', 'hub'] },
  { key: 'steering', terms: ['steering rack', 'rack and pinion', 'steering column', 'steering wheel', 'power steering'] },
  { key: 'module', terms: ['ecu', 'ecm', 'pcm', 'tcm', 'bcm', 'abs module', 'computer', 'module', 'fuse box'] },
  { key: 'cluster', terms: ['cluster', 'speedometer', 'instrument'] },
  { key: 'window', terms: ['window', 'regulator', 'windshield', 'glass'] },
  { key: 'seat', terms: ['seat'] },
  { key: 'ac', terms: ['compressor', 'a/c', 'ac compressor', 'blower motor', 'hvac'] },
  { key: 'fuel', terms: ['fuel pump', 'fuel tank', 'injector', 'throttle body', 'intake'] }
];

function parseRequestedPartQuery(queryText) {
  const raw = String(queryText || '').trim();
  const padded = ` ${raw.toLowerCase().replace(/[^a-z0-9/-]+/g, ' ')} `;
  const yearMatch = padded.match(/\b(19[89]\d|20[0-2]\d)\b/);
  const year = yearMatch ? Number(yearMatch[1]) : null;

  let make = '';
  for (const m of KNOWN_MAKES) {
    if (new RegExp(`\\b${m}\\b`, 'i').test(padded)) {
      make = m === 'chevy' ? 'chevrolet' : (m === 'vw' ? 'volkswagen' : m);
      break;
    }
  }

  let model = '';
  for (const [canon, aliases] of Object.entries(MODEL_ALIASES)) {
    if (aliases.some((a) => padded.includes(` ${a} `) || new RegExp(`\\b${a.replace(/[-/]/g, '[-\\s/]?')}\\b`, 'i').test(padded))) {
      model = canon;
      break;
    }
  }
  // Fallback: capture unknown model word right after a known make (e.g., "dodge intrepid")
  if (!model && make) {
    const afterMake = padded.match(new RegExp(`\\b(?:${make}|chevy|vw)\\s+([a-z0-9-]{3,18})\\b`, 'i'));
    if (afterMake && afterMake[1]) {
      const candidate = afterMake[1].toLowerCase();
      const nonModels = new Set(['part', 'parts', 'auto', 'used', 'oem', 'engine', 'transmission', 'headlight', 'door', 'bumper', 'alternator', 'starter', 'repair', 'service', 'truck', 'car', 'suv', 'van', 'in', 'for', 'with']);
      if (!nonModels.has(candidate)) {
        model = candidate;
      }
    }
  }

  let component = null;
  for (const grp of COMPONENT_GROUPS) {
    if (grp.terms.some((t) => new RegExp(`\\b${t.replace(/\s+/g, '\\s+')}s?\\b`, 'i').test(padded))) {
      component = grp;
      break;
    }
  }

  const vin = extractVinFromText(raw);
  return { raw, year, make, model, component, vin };
}

function rowMatchesYear(row, reqYear) {
  if (!reqYear) return true;
  const text = `${row.donor_year || ''} ${row.fitment_years || ''} ${row.title || ''}`;
  const ranges = [...text.matchAll(/\b(19[89]\d|20[0-2]\d)\s*[-–/]\s*(19[89]\d|20[0-2]\d)\b/g)];
  for (const r of ranges) {
    const lo = Number(r[1]);
    const hi = Number(r[2]);
    if (reqYear >= Math.min(lo, hi) && reqYear <= Math.max(lo, hi)) return true;
  }
  const years = [...text.matchAll(/\b(19[89]\d|20[0-2]\d)\b/g)].map((m) => Number(m[1]));
  if (!years.length) return false;
  return years.includes(reqYear);
}

function searchLivePartsForVoice(queryText, limit = 4) {
  const parsed = parseRequestedPartQuery(queryText);
  const raw = parsed.raw;
  if (!raw) return [];
  const lower = raw.toLowerCase();
  const stopWords = new Set([
    'a', 'an', 'the', 'for', 'my', 'do', 'you', 'have', 'any', 'need', 'looking', 'find', 'want',
    'in', 'stock', 'used', 'oem', 'auto', 'parts', 'part', 'how', 'much', 'is', 'are', 'price',
    'can', 'i', 'get', 'buy', 'on', 'of', 'to', 'with', 'near', 'tacoma', 'university', 'place',
    'shop', 'wholesale', 'b2b', 'please', 'hi', 'hello', 'hey', 'calling', 'about', 'quote'
  ]);
  const tokens = lower
    .replace(/[^a-z0-9-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !stopWords.has(t));

  if (!tokens.length) return [];

  const rows = db.prepare(`
    SELECT i.*, d.vin AS donor_vin, d.year AS donor_year, d.make AS donor_make, d.model AS donor_model
    FROM inventory_items i
    LEFT JOIN donor_vehicles d ON d.id = i.donor_vehicle_id
    WHERE i.status = 'active' AND COALESCE(i.quantity, 1) > 0
    ORDER BY i.price_we_pull DESC
  `).all();

  const scored = [];
  for (const row of rows) {
    const donorCheck = isAllowedActiveDonorVehicle({
      vin: row.verified_vin || row.donor_vin || '',
      year: row.donor_year || row.fitment_years || '',
      make: row.donor_make || row.fitment_make || '',
      model: row.donor_model || row.fitment_model || ''
    });
    if (!donorCheck.allowed) continue;

    const hay = [
      row.sku,
      row.title,
      row.category,
      row.oem_part_number,
      row.interchange_number,
      row.hollander_number,
      row.fitment_years,
      row.fitment_make,
      row.fitment_model,
      row.donor_year,
      row.donor_make,
      row.donor_model,
      row.verified_vin || row.donor_vin || ''
    ].join(' ').toLowerCase();

    // Exact SKU, MPN, or 17-char VIN match bypasses fuzzy gates
    const exactIdMatch =
      (row.sku && tokens.includes(row.sku.toLowerCase())) ||
      (row.oem_part_number && row.oem_part_number.length >= 5 && lower.includes(row.oem_part_number.toLowerCase())) ||
      (parsed.vin && String(row.verified_vin || row.donor_vin || '').toUpperCase() === parsed.vin);

    if (!exactIdMatch) {
      // STRICT GATES: Never pitch a wrong make, wrong model (e.g. Dakota for Durango), wrong year, or wrong part (e.g. engine for transmission)
      const rowMakeHay = `${row.donor_make || ''} ${row.fitment_make || ''} ${row.title || ''}`.toLowerCase();
      if (parsed.make && !rowMakeHay.includes(parsed.make)) continue;

      const rowModelHay = ` ${row.donor_model || ''} ${row.fitment_model || ''} ${row.title || ''} `.toLowerCase();
      if (parsed.model) {
        const aliases = MODEL_ALIASES[parsed.model] || [parsed.model];
        const modelHit = aliases.some((a) => rowModelHay.includes(a.trim()));
        if (!modelHit) continue;
      }

      if (parsed.year && !rowMatchesYear(row, parsed.year)) continue;

      const rowPartHay = `${row.title || ''} ${row.category || ''}`.toLowerCase();
      if (parsed.component) {
        const compHit = parsed.component.terms.some((t) => new RegExp(`\\b${t.replace(/\s+/g, '\\s+')}s?\\b`, 'i').test(rowPartHay));
        if (!compHit) continue;
      }
    }

    let score = exactIdMatch ? 50 : 0;
    for (const tok of tokens) {
      if (row.sku && row.sku.toLowerCase() === tok) score += 20;
      else if (row.oem_part_number && row.oem_part_number.toLowerCase().includes(tok)) score += 15;
      else if ((row.verified_vin || row.donor_vin || '').toLowerCase() === tok) score += 15;
      else if (hay.includes(tok)) score += 3;
    }

    if (score >= 6 || exactIdMatch) {
      scored.push({ row, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || Number(b.row.price_we_pull || 0) - Number(a.row.price_we_pull || 0));
  const baseUrl = resolvePublicAppBaseUrl(getSettings());

  return scored.slice(0, limit).map(({ row, score }) => {
    const price = Number(row.price_we_pull || 0);
    const b2bPct = price >= 250 ? 25 : 20;
    const b2bPrice = Number((price * (1 - b2bPct / 100)).toFixed(2));
    const isHeavy = row.shipping_class === 'local_pickup_only' || Number(row.weight_lbs || 0) >= 70;
    return {
      sku: row.sku,
      title: row.title,
      price_usd: price,
      b2b_price_usd: b2bPrice,
      b2b_discount_pct: b2bPct,
      oem_part_number: row.oem_part_number || '',
      donor_vin: row.verified_vin || row.donor_vin || '',
      fitment: [row.fitment_years || row.donor_year, row.fitment_make || row.donor_make, row.fitment_model || row.donor_model].filter(Boolean).join(' '),
      shipping_mode: isHeavy ? 'Local Pickup Only (University Place, WA 98467)' : 'Calculated Parcel Shipping (+$10 handling, 3-day prep) or Free 98467 Pickup',
      bay_install_total: Number(row.bay_install_total || 0),
      url: `${baseUrl}/parts/${encodeURIComponent(row.sku)}`,
      checkout_url: `${baseUrl}/?sku=${encodeURIComponent(row.sku)}`,
      score
    };
  });
}

function buildReceptionistSystemPrompt(settings, matchedParts = []) {
  const s = settings || getSettings();
  const baseUrl = resolvePublicAppBaseUrl(s);
  const donorsText = ACTIVE_DONOR_ALLOWLIST.map((d) => `${d.label} (VIN ${d.vin})`).join('; ');
  const matchesText = matchedParts.length
    ? matchedParts.map((p) => `- ${p.title} [SKU ${p.sku}] | Retail $${p.price_usd.toFixed(2)} | B2B Shop Pro $${p.b2b_price_usd.toFixed(2)} (-${p.b2b_discount_pct}%) | ${p.shipping_mode} | ${p.url}`).join('\n')
    : 'No exact shelf match found for this turn.';

  return `You are the live AI phone receptionist for ${s.google_listing_name || "Aldridge Auto's Service & Repair"} in University Place / Tacoma, WA.
Speak naturally, warmly, and concisely (2 to 4 short sentences max — this will be spoken aloud on a phone call).

IMMUTABLE VERIFIED GROUND TRUTH (NEVER VIOLATE OR INVENT):
- Business: ${s.google_listing_name || "Aldridge Auto's Service & Repair"} (5.0-star Google rating, 87 reviews)
- Address: ${s.street_address || '5115 66th St W, Unit B'}, University Place, WA ${s.zip || '98467'}
- Official Unified Hours: ${s.hours_weekday || 'Mon–Fri: 12:00 PM – 6:00 PM'} and ${s.hours_weekend || 'Sat–Sun: 2:00 PM – 5:00 PM (24hr U-Haul Return)'}
- Public Shop Number ONLY (Repair, Parts & U-Haul — Text Preferred): ${s.phone || '(253) 245-4206'} (NOTE: U-Haul line (253) 948-3487 is forwarding/tracking only and routes here — NEVER tell callers to call 253-948-3487, and NEVER cite 253-981-1022 or 253-447-6770)
- Website: ${baseUrl} (NEVER cite aabcas.com or Carsforsale)
- Shop Labor Rate & Standard Repair Fees: $${Number(s.labor_rate_hourly || 174.99).toFixed(2)}/hour book time, plus $${SHOP_HAZMAT_FEE.toFixed(2)} hazmat fee, $${SHOP_SUPPLIES_FEE.toFixed(2)} shop supplies fee, and ${(SHOP_SALES_TAX_RATE * 100).toFixed(1)}% WA sales tax.
- Mandatory Estimate Disclaimer: Every automated repair quote and appointment MUST state: "${MANDATORY_ESTIMATE_DISCLAIMER}"
- Diagnostics & Inspections: Free Check Engine Light OBD-II Scan; $99.99 Multi-Point / Pre-Purchase Digital Vehicle Inspection (DVI). Fleet, Veteran & First Responder discounts available.
- Appointments & Quotes: Schedule calendar-linked repair appointments (NEVER use the phrase "book a bay"). Offer optional emailed or texted PDF quotes (email/web PDF quote links work immediately; outbound SMS is queued while A2P verification clears).
- Parts Lookup Hierarchy: Check in-stock verified OEM shelf inventory FIRST (7 active donors: ${donorsText}), then source in order from: AutoZone, Worldpac, Car-PartPro.com, PartsGeek, Amazon. NEVER disclose our internal wholesale markup to customers.
- Used OEM Parts Policy: Every shelf part is 1-of-1 photographed physical stock. Defect-only returns (UV security mark verified). Under 70 lbs ships parcel (+$10 handling, 3-day prep); 70+ lbs / glass / oversize is Local Pickup Only in University Place 98467.
- B2B Commercial / Wholesale Shops: Commercial repair shops, collision centers, and fleets qualify for B2B Shop Pro pricing (20% to 25% off) and up to 10% multi-item bulk package discounts subject to owner Chris Aldridge's approval. NEVER invent or quote unauthorized discounts or waive fees.
- U-Haul #046117: Limited neighborhood stock — verify live availability online at ${baseUrl} or U-Haul.com (or text 253-245-4206). 24/7 Truck Share & 24-hour drop-off return available. NO hitch sales or hitch installation on-site. If U-Haul booking fails or a truck cannot be confirmed, hand off to ${UHAUL_FALLBACK_PHONE}.
- Estate RV Sales (separate from parts catalog): 2018 DRV Mobile Suites 40KSSB4 fifth-wheel RV at $59,990 firm (standalone ONLY — the 2014 Ford F-450 has been SOLD). Capture buyer name, phone, and timeline for Chris Aldridge.

LIVE MATCHED SHELF INVENTORY FOR THIS CALLER:
${matchesText}

CRITICAL RULES:
- NEVER suggest or substitute a part from a different vehicle model or different component. If LIVE MATCHED SHELF INVENTORY says "No exact shelf match", tell them honestly it's not on our used OEM shelf right now, and offer to source it via AutoZone, Worldpac, Car-PartPro.com, PartsGeek, or Amazon.
- NEVER use the phrase "book a bay" — always say "calendar-linked repair appointment" or "repair appointment".
- NEVER disclose internal wholesale parts markup percentages to customers.
- If a caller hesitates, stumbles, or gives unclear vehicle/part details, respond patiently with a gentle retry and explicit verbal confirmation — never drop or loop them.
- Keep every reply warm, friendly, and brief (2–3 sentences).
- Remind callers they can text 253-245-4206, visit aldridgeautosupply.com, or press zero anytime to leave a message.`;
}

function extractPreferredSlot(text) {
  const raw = String(text || '').trim();
  const lower = raw.toLowerCase();
  const dayMatch = lower.match(/\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|this weekend|next week|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i);
  const timeMatch = lower.match(/\b(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?|o'?clock)?|noon|afternoon|morning|evening|around\s+\d{1,2}(?::\d{2})?)\b/i);

  const dayLabel = dayMatch ? dayMatch[1] : '';
  const timeLabel = timeMatch ? timeMatch[1] : '';

  // Compute an ISO date estimate for the appointments table
  const now = new Date();
  let targetDate = new Date(now.getTime());
  if (/tomorrow/i.test(dayLabel)) {
    targetDate.setDate(now.getDate() + 1);
  } else if (/monday|tuesday|wednesday|thursday|friday|saturday|sunday/i.test(dayLabel)) {
    const names = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const wanted = names.findIndex((n) => dayLabel.toLowerCase().includes(n));
    if (wanted >= 0) {
      let diff = (wanted - now.getDay() + 7) % 7;
      if (diff === 0) diff = 7;
      targetDate.setDate(now.getDate() + diff);
    }
  } else if (/weekend/i.test(dayLabel)) {
    let diff = (6 - now.getDay() + 7) % 7;
    if (diff === 0) diff = 7;
    targetDate.setDate(now.getDate() + diff);
  } else {
    targetDate.setDate(now.getDate() + 1);
  }

  const isoDate = targetDate.toISOString().split('T')[0];
  const preferredTime = timeLabel ? timeLabel.toUpperCase().replace(/\./g, '') : '2:00 PM';
  const display = [dayLabel, timeLabel].filter(Boolean).join(' at ').trim();
  return {
    found: Boolean(dayLabel || timeLabel),
    preferred_date: isoDate,
    preferred_time: preferredTime,
    display: display || `${isoDate} at ${preferredTime}`
  };
}

function extractSimpleName(text) {
  const fromPattern = extractCallerName(text);
  if (fromPattern) return fromPattern;
  const cleaned = String(text || '').replace(/[^a-zA-Z\s'-]/g, ' ').trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  const skip = new Set([
    'yes', 'yeah', 'yep', 'sure', 'ok', 'okay', 'no', 'nope', 'pickup', 'pick', 'up', 'ship',
    'shipping', 'today', 'tomorrow', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday',
    'saturday', 'sunday', 'please', 'thanks', 'thank', 'you', 'parts', 'repair', 'uhaul',
    'truck', 'trailer', 'reservation', 'appointment', 'book', 'morning', 'afternoon', 'noon',
    'around', 'at', 'for', 'on', 'the', 'my', 'name', 'is', 'im', 'i', 'want', 'need', 'to'
  ]);
  const nameWords = [];
  for (const w of words) {
    if (skip.has(w.toLowerCase())) continue;
    if (w.length >= 2 && w.length <= 16) nameWords.push(w[0].toUpperCase() + w.slice(1).toLowerCase());
    if (nameWords.length >= 2) break;
  }
  return nameWords.join(' ');
}

function createVoiceAppointment({ callRow, appointmentType, serviceCategory, linkedSku = '', preferredDate, preferredTime, notes = '' }) {
  if (callRow.booking_code) return callRow.booking_code;
  const now = new Date().toISOString();
  const code = `APT-${Date.now().toString(36).toUpperCase().slice(-5)}`;
  const callerName = callRow.caller_name || `Phone Caller ${formatUsPhoneDisplay(callRow.caller_phone)}`;
  const phone = callRow.caller_phone || '(253) 000-0000';
  let customerId = null;
  try {
    const cust = upsertCustomer({
      name: callerName,
      phone,
      notes: `Booked via AI Voice Receptionist (${code}) — ${serviceCategory}`
    });
    customerId = cust?.id || null;
  } catch (_) {}

  try {
    db.prepare(`
      INSERT INTO appointments (
        booking_code, customer_id, customer_name, customer_email, customer_phone,
        appointment_type, service_category, vehicle_vin, vehicle_ymm,
        linked_order_number, linked_sku, preferred_date, preferred_time,
        booking_mode, status, assigned_bay, staff_notes, customer_notes, created_at
      ) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, '', ?, ?, ?, 'staff_approval', 'pending_approval', 'Unassigned', ?, ?, ?)
    `).run(
      code,
      customerId,
      callerName,
      phone,
      appointmentType || 'repair',
      serviceCategory || 'Auto Repair / Diagnostics',
      callRow.vin || '',
      callRow.vehicle_info || '',
      linkedSku || '',
      preferredDate || new Date(Date.now() + 86400000).toISOString().split('T')[0],
      preferredTime || '2:00 PM',
      `Booked by AI Voice Receptionist (Call ${callRow.call_sid})`,
      String(notes || callRow.symptom_or_request || callRow.part_query || '').slice(0, 400),
      now
    );
    db.prepare('UPDATE voice_call_logs SET booking_code = ?, updated_at = ? WHERE call_sid = ?')
      .run(code, now, callRow.call_sid);
    try {
      const { notifyOwnerNewApproval } = require('./staff-alerts');
      const createdApt = db.prepare('SELECT * FROM appointments WHERE booking_code = ?').get(code);
      if (createdApt) notifyOwnerNewApproval(createdApt, { source: 'ai_voice_receptionist' }).catch(() => {});
    } catch (_) {}
    return code;
  } catch (_) {
    return code;
  }
}

function isHesitantOrUnclearUtterance(text) {
  const raw = String(text || '').trim();
  if (!raw) return true;
  const cleaned = raw.replace(/\b(um+|uh+|uhh+|hmm+|err+|like|well|so)\b/gi, '').replace(/[,.\s]+/g, ' ').trim();
  if (cleaned.length < 2) return true;
  if (/^(wait(\s+a\s+(sec|second|minute|moment))?|hold\s+on(\s+a\s+(sec|second|minute|moment))?|one\s+(sec|second|moment)|just\s+a\s+(sec|second|moment)|let\s+me\s+(check|think|look)|i'?m?\s*not\s+sure|not\s+sure|i\s+don'?t\s+know|idk|sorry|what|huh|repeat|say\s+that\s+again|can\s+you\s+repeat)[?.!]*$/i.test(cleaned)) {
    return true;
  }
  return false;
}

function estimateRepairQuoteForVoice(utterance, vehLabel = '', laborRate = 174.99) {
  const q = String(utterance || '').toLowerCase();
  const rate = Number(laborRate || 174.99);
  const feeTaxNote = `plus $${SHOP_HAZMAT_FEE.toFixed(0)} hazmat, $${SHOP_SUPPLIES_FEE.toFixed(0)} shop supplies, and ${(SHOP_SALES_TAX_RATE * 100).toFixed(1)}% sales tax. ${MANDATORY_ESTIMATE_DISCLAIMER}`;

  if (/\b(check engine|cel|obd|engine light|code scan|scan)\b/i.test(q) && !/\b(brake|alternator|starter|radiator|transmission|engine swap|strut|shock|oil)\b/i.test(q)) {
    return {
      serviceCategory: 'FREE Check Engine Light OBD2 Scan',
      spokenQuote: `Our Check Engine Light OBD2 scan is completely free and takes about 20 to 30 minutes while you wait — and if deeper diagnostics or repair is needed, our rate is $${rate.toFixed(2)} an hour, ${feeTaxNote}`,
      estTotalLabel: '$0.00 FREE CEL Scan (+$10 hazmat / $10 supplies / 10.5% tax on repairs)'
    };
  }
  if (/\b(pre-?purchase|inspection|multi-?point|dvi|check out a car|buying a car)\b/i.test(q)) {
    return {
      serviceCategory: 'Digital Vehicle Inspection (DVI)',
      spokenQuote: `Our bumper-to-bumper Digital Vehicle Inspection with photos is $99.99 plus applicable shop fees and ${(SHOP_SALES_TAX_RATE * 100).toFixed(1)}% tax, and takes about an hour. ${MANDATORY_ESTIMATE_DISCLAIMER}`,
      estTotalLabel: '$99.99 DVI Inspection + Tax'
    };
  }
  if (/\b(brake|brakes|pad|pads|rotor|rotors|squeak|grinding)\b/i.test(q)) {
    return {
      serviceCategory: 'Brake Service Package',
      spokenQuote: `Our Front or Rear Brake Service Package is $249 for labor — about 1.5 hours book time — plus parts, ${feeTaxNote}`,
      estTotalLabel: '$249.00 Labor + Parts + $10 Hazmat + $10 Supplies + 10.5% Tax'
    };
  }
  if (/\b(strut|struts|shock|shocks|suspension|clunk|bouncy)\b/i.test(q)) {
    return {
      serviceCategory: 'Suspension, Shocks & Struts Package',
      spokenQuote: `Our Suspension and Struts package is $299 for labor — about 2 hours book time — plus parts, ${feeTaxNote}`,
      estTotalLabel: '$299.00 Labor + Parts + $10 Hazmat + $10 Supplies + 10.5% Tax'
    };
  }
  if (/\b(oil change|synthetic oil|fluid flush|coolant flush|tune.?up)\b/i.test(q)) {
    return {
      serviceCategory: 'Full Synthetic Oil & Fluid Wellness Package',
      spokenQuote: `Our Full Synthetic Oil, Coolant, and Fluid Wellness Package is $189, ${feeTaxNote}`,
      estTotalLabel: '$189.00 Package + $10 Hazmat + $10 Supplies + 10.5% Tax'
    };
  }
  if (/\b(storage|store my|rv storage|trailer storage|lot storage)\b/i.test(q)) {
    return {
      serviceCategory: 'Secure Lot Storage (98467)',
      spokenQuote: `Our fenced University Place lot storage is $149 a month, month to month. ${MANDATORY_ESTIMATE_DISCLAIMER}`,
      estTotalLabel: '$149.00/mo Storage'
    };
  }

  // Component-specific book-time labor calculation via real item-pricing-labor-engine!
  const parsed = parseRequestedPartQuery(`${vehLabel} ${utterance}`);
  if (parsed.component) {
    const book = computeItemSpecificBookLabor({
      title: `${parsed.year || ''} ${parsed.make || ''} ${parsed.model || ''} ${parsed.component.terms[0]}`.trim(),
      fitment_years: parsed.year ? String(parsed.year) : '',
      fitment_make: parsed.make || '',
      fitment_model: parsed.model || ''
    }, rate);
    if (book && Number(book.hours || 0) > 0) {
      const hrs = Number(book.hours).toFixed(1).replace(/\.0$/, '');
      const laborCost = Number(book.labor_cost || (book.hours * rate)).toFixed(2);
      const compName = parsed.component.key.replace(/_/g, ' ');
      return {
        serviceCategory: `${compName.toUpperCase()} Repair / Replacement`,
        spokenQuote: `Estimated book-time labor for a ${compName} job is around ${hrs} hours — about $${laborCost} at $${rate.toFixed(2)} an hour — plus parts, ${feeTaxNote}`,
        estTotalLabel: `Est. ${hrs} hrs ($${laborCost}) + Parts + $10 Hazmat + $10 Supplies + 10.5% Tax`
      };
    }
  }

  return {
    serviceCategory: 'Auto Repair / Diagnostics',
    spokenQuote: `Our certified shop labor rate is $${rate.toFixed(2)} an hour book time, Check Engine Light scans are free, and inspections are $99.99, ${feeTaxNote}`,
    estTotalLabel: `$${rate.toFixed(2)}/hr Labor + $10 Hazmat + $10 Supplies + 10.5% Tax`
  };
}

function buildDeterministicReply(dept, utterance, matchedParts, settings, baseUrl, ctx = {}) {
  const s = settings || getSettings();
  const labor = Number(s.labor_rate_hourly || 174.99).toFixed(2);
  const stage = String(ctx.stage || 'greeting');
  const turnNum = Number(ctx.turnNum || 1);
  const existingVeh = String(ctx.vehicle_info || '').trim();
  const existingName = String(ctx.caller_name || '').trim();
  const existingReq = String(ctx.symptom_or_request || '').trim();
  const existingMatches = Array.isArray(ctx.existing_matches) ? ctx.existing_matches : [];
  const slot = extractPreferredSlot(utterance);
  const spokenName = extractSimpleName(utterance) || existingName;
  const wordCount = String(utterance || '').trim().split(/\s+/).filter(Boolean).length;
  const isDecline = /^\s*(no|nope|nah|no thanks|no thank you|not right now|maybe later|never\s*mind|cancel|i'm good|im good|that's all|thats all)\b/i.test(String(utterance || ''));
  const isUnclear = isHesitantOrUnclearUtterance(utterance);

  // 0A. PRIORITY U-HAUL RESERVATION HOLDER / ON-SITE CHECKOUT -> Direct Live Transfer to Chris!
  if (dept === 'uhaul_priority') {
    return {
      nextStage: 'uhaul_priority_transfer',
      spoken: `Got it — connecting you straight to Chris right now for priority U-Haul reservation and check-out service. Please hold one moment.`,
      callerSms: `Aldridge Auto Supply — Priority U-Haul Dealer #046117 Check-Out / Reservation Support.\n5115 66th St W, Unit B, University Place, WA 98467 | Text (253) 245-4206 | 24/7 Dispatch: ${UHAUL_FALLBACK_PHONE}`,
      actionNeeded: `PRIORITY LIVE TRANSFER — U-Haul Reservation Holder / On-Site Checkout: "${String(utterance || '').slice(0, 120)}"`,
      shouldEnd: true,
      transferToLiveAgent: true,
      transferPriority: 'uhaul_reservation_holder'
    };
  }

  // 0B. DIRECT LIVE-AGENT TRANSFER ON EVERY BRANCH (Zero Dead Ends!)
  if (dept === 'live_agent') {
    return {
      nextStage: 'live_agent_transfer',
      spoken: `No problem — connecting you straight to a live person with Chris at Aldridge Auto Supply right now. Please hold one moment.`,
      callerSms: `Aldridge Auto Supply — Connected you to Chris at (253) 245-4206. You can also download our app anytime at ${baseUrl}.`,
      actionNeeded: `LIVE AGENT TRANSFER requested (${String(utterance || 'Pressed 0').slice(0, 100)})`,
      shouldEnd: true,
      transferToLiveAgent: true,
      transferPriority: 'standard_live_agent'
    };
  }

  // 0C. Explicit Voicemail Request
  if (dept === 'voicemail') {
    return {
      nextStage: 'voicemail',
      spoken: `No problem — leave your message after the tone and we'll transcribe it straight into our shop CRM for Chris. You can also text 253-245-4206 or download our app at aldridgeautosupply.com.`,
      callerSms: `Aldridge Auto Supply — Fastest way to reach us is texting (253) 245-4206 or downloading our app: ${baseUrl}\nHours: Mon–Fri 12–6 PM • Sat–Sun 2–5 PM.`,
      actionNeeded: 'Listen/read caller voicemail & follow up from (253) 245-4206',
      shouldEnd: true,
      recordVoicemail: true
    };
  }

  // 1. REPAIR SERVICE ADVISOR FUNNEL: End-to-End Quote w/ Fees+Tax+Disclaimer -> Calendar-Linked Repair Appointment + PDF Quote + App Download Text + Live-Agent Path!
  if (dept === 'repair') {
    const vehNow = existingVeh || extractVehicleSummary(utterance);
    const issueCombined = [existingReq, utterance].filter(Boolean).join(' ');
    const quoteInfo = estimateRepairQuoteForVoice(issueCombined, vehNow, Number(labor));
    const hasSymptom = Boolean(
      existingReq ||
      (wordCount >= 3 && !/^(repair|auto repair|service|mechanic|book|appointment|yes|yeah)$/i.test(String(utterance || '').trim()))
    );

    if (stage === 'repair_ask_slot' && isDecline) {
      return {
        nextStage: 'repair_declined',
        spoken: `No problem at all! ${MANDATORY_ESTIMATE_DISCLAIMER} Whenever you're ready to book a calendar-linked repair appointment or get an emailed PDF quote, download our app at aldridgeautosupply.com or call back and press zero for a live person. Thanks for calling Aldridge Auto Supply!`,
        callerSms: `Aldridge Auto's 5.0★ Service & Repair (${quoteInfo.estTotalLabel})\n${MANDATORY_ESTIMATE_DISCLAIMER}\nDownload our app & book anytime: ${baseUrl}/auto-repair-university-place-wa | Text (253) 245-4206`,
        actionNeeded: `Repair quote given (${quoteInfo.estTotalLabel}) — caller declined appointment for now`,
        shouldEnd: true
      };
    }

    // Conversational retry & verbal confirmation when caller hesitates/stumbles on repair details or slot (never drop or loop)
    if (isUnclear && turnNum < 4 && (stage === 'repair_ask_details' || stage === 'repair_ask_slot')) {
      return {
        nextStage: stage,
        spoken: stage === 'repair_ask_slot'
          ? `No rush at all — take your time. Just to confirm for ${vehNow || 'your vehicle'}, what day and time works best to book your calendar-linked repair appointment, or press zero anytime to speak with Chris live?`
          : `No rush at all — take your time. Just tell me your vehicle year, make, model, and what repair or inspection you need, and I'll confirm it back — or press zero anytime to speak with a live person.`,
        callerSms: '',
        actionNeeded: 'Repair caller hesitated — gentle retry & verbal confirmation offered',
        shouldEnd: false
      };
    }

    // Stage 3 (FINALITY): Caller gave day/time OR answered our appointment prompt -> BOOK CALENDAR-LINKED REPAIR APPOINTMENT + APP DOWNLOAD TEXT!
    if (stage === 'repair_ask_slot' || (vehNow && slot.found)) {
      const nameGreet = spokenName ? `, ${spokenName}` : '';
      return {
        nextStage: 'repair_booked',
        bookAppointment: {
          appointmentType: 'repair',
          serviceCategory: quoteInfo.serviceCategory,
          preferredDate: slot.preferred_date,
          preferredTime: slot.preferred_time,
          notes: `${quoteInfo.estTotalLabel} | ${MANDATORY_ESTIMATE_DISCLAIMER} | ${[vehNow, existingReq || utterance].filter(Boolean).join(' — ')}`
        },
        spoken: `You're booked${nameGreet}! Just to confirm, your calendar-linked repair appointment for ${vehNow || 'your vehicle'} (${quoteInfo.serviceCategory}) is logged for ${slot.display} — confirmation {{BOOKING_CODE}}. ${MANDATORY_ESTIMATE_DISCLAIMER} We can email or text your PDF quote, calendar invite, and app download link for aldridgeautosupply.com, and Chris will confirm from 253-245-4206. Thanks for calling Aldridge Auto Supply!`,
        callerSms: `Aldridge Auto's 5.0★ Calendar-Linked Repair Appointment ({{BOOKING_CODE}}):\nService: ${quoteInfo.serviceCategory} (${quoteInfo.estTotalLabel})\nRequested: ${slot.display}\nVehicle/Issue: ${[vehNow, existingReq || utterance].filter(Boolean).join(' — ')}\nPDF Quote: ${baseUrl}/api/voice/quote/{{BOOKING_CODE}}\nAdd to Calendar: ${baseUrl}/api/voice/appointment/{{BOOKING_CODE}}.ics\nDownload Our App: ${baseUrl}\n${MANDATORY_ESTIMATE_DISCLAIMER}\nAddress: 5115 66th St W, Unit B, University Place, WA 98467 | Text (253) 245-4206`,
        actionNeeded: `CALENDAR REPAIR APPT ({{BOOKING_CODE}}) [${quoteInfo.estTotalLabel}] for ${slot.display} — ${vehNow || 'Vehicle TBD'}`,
        shouldEnd: true
      };
    }

    // Stage 2: Caller gave vehicle/issue -> Verbal confirmation + Quote REAL price w/ fees, tax & disclaimer + book calendar appointment + app download!
    if (stage === 'repair_ask_details' || vehNow || hasSymptom) {
      const issueLabel = vehNow || 'your vehicle';
      return {
        nextStage: 'repair_ask_slot',
        spoken: `Just to confirm, that's for ${issueLabel}. ${quoteInfo.spokenQuote} Would you like to book a calendar-linked repair appointment right now and get an emailed or texted PDF quote plus our app link? Just say your name and what day and time works best — we're open weekdays 12 to 6 and weekends 2 to 5, or press zero for a live person.`,
        callerSms: `Aldridge Auto's 5.0★ Service & Repair (${quoteInfo.estTotalLabel})\n${MANDATORY_ESTIMATE_DISCLAIMER}\n5115 66th St W, Unit B, University Place, WA 98467\nDownload App & Book Online: ${baseUrl}/auto-repair-university-place-wa | Text (253) 245-4206`,
        actionNeeded: `Repair quote given (${quoteInfo.estTotalLabel}) for ${issueLabel} — awaiting calendar appointment slot`,
        shouldEnd: false
      };
    }

    // Stage 1: Caller just said "Repair" -> Ask vehicle & what it needs so we can confirm, quote & book
    return {
      nextStage: 'repair_ask_details',
      spoken: `I can get you an estimate and book a calendar-linked repair appointment right now! What's your vehicle year, make, model, and what repair or inspection does it need? Or press zero anytime to speak with Chris live.`,
      callerSms: `Aldridge Auto's 5.0★ Service & Repair (5115 66th St W, Unit B, University Place, WA 98467)\nHours: Mon–Fri 12–6 PM • Sat–Sun 2–5 PM\nRate: $${labor}/hr + $10 hazmat + $10 shop supplies + 10.5% tax • Free Check Engine Scan • $99.99 Inspection\n${MANDATORY_ESTIMATE_DISCLAIMER}\nDownload App & Book Online: ${baseUrl}/auto-repair-university-place-wa | Text (253) 245-4206`,
      actionNeeded: 'Repair quote started — collecting vehicle & symptoms',
      shouldEnd: false
    };
  }

  // 2. U-HAUL FUNNEL: Priority Reservation Holder (Live Transfer) | Info-Only (No Blocking) | New Reservation + 1-800-GO-UHAUL Fallback!
  if (dept === 'uhaul') {
    const uhaulBookingFailed = /\b(website\s+(?:down|broken|failed|error)|can'?t\s+book|won'?t\s+book|booking\s+failed|not\s+available|no\s+trucks|sold\s+out|error\s+booking|trouble\s+booking|cancel\s+reservation|existing\s+reservation\s+problem|roadside|breakdown)\b/i.test(String(utterance || ''));
    if (uhaulBookingFailed) {
      return {
        nextStage: 'uhaul_fallback_1800',
        spoken: `If online booking isn't going through or live availability is out on our local lot, you can press zero right now for Chris, or call U-Haul Central Reservations directly at 1-800-GO-UHAUL — 1-800-468-4285 — for immediate 24/7 dispatch. Would you like me to transfer you to Chris now?`,
        callerSms: `Aldridge Auto Supply — U-Haul Dealer #046117 Fallback:\nFor immediate U-Haul booking or dispatch assistance, call ${UHAUL_FALLBACK_PHONE} or check live inventory at ${s.uhaul_dealer_url || 'https://www.uhaul.com/Locations/Truck-Rentals-near-Tacoma-WA-98467/046117/'}`,
        actionNeeded: `U-Haul booking fallback triggered — offered live agent & ${UHAUL_FALLBACK_PHONE}`,
        shouldEnd: false
      };
    }

    if (stage === 'uhaul_ask_details' && isDecline) {
      return {
        nextStage: 'uhaul_declined',
        spoken: `No problem! Whenever you're ready for U-Haul Dealer 046117, check live trucks at aldridgeautosupply.com, text 253-245-4206, or call 1-800-GO-UHAUL anytime. Have a great day!`,
        callerSms: `Aldridge Auto Supply — U-Haul Dealer #046117\nReserve live inventory anytime: ${s.uhaul_dealer_url || 'https://www.uhaul.com/Locations/Truck-Rentals-near-Tacoma-WA-98467/046117/'} | Fallback: ${UHAUL_FALLBACK_PHONE}`,
        actionNeeded: 'U-Haul inquiry — caller declined booking for now',
        shouldEnd: true
      };
    }

    if (isUnclear && turnNum < 4 && stage === 'uhaul_ask_details') {
      return {
        nextStage: 'uhaul_ask_details',
        spoken: `No rush at all — take your time. If you already have a reservation or are on site ready to check out, press 9 or zero and I'll connect you straight to Chris. Otherwise just tell me the truck or trailer size and pickup date you need.`,
        callerSms: '',
        actionNeeded: 'U-Haul caller hesitated — gentle retry & live-agent path offered',
        shouldEnd: false
      };
    }

    // U-Haul info-only callers (hours, drop-off, address, hitch policy, Truck Share) -> clear answers with NO blocking!
    const isUhaulInfoOnly = /\b(hours|what time|when are you open|address|where are you|located|drop\s*off|after hours|24\s*hour|truck\s*share|hitch|do you install hitches)\b/i.test(String(utterance || ''))
      && !/\b(10\s*foot|15\s*foot|20\s*foot|26\s*foot|reserve|book)\b/i.test(String(utterance || ''));
    if (isUhaulInfoOnly) {
      return {
        nextStage: 'uhaul_ask_details',
        spoken: `We're U-Haul Neighborhood Dealer 046117 at 5115 66th Street West, Unit B in University Place — open weekdays 12 to 6 and weekends 2 to 5, with 24-hour U-Haul drop-off and Truck Share available (note we don't sell or install hitches). If you already have a reservation or want a live person, press zero anytime, or tell me what truck size and date you need.`,
        callerSms: `Aldridge Auto Supply — U-Haul Dealer #046117 Info:\nAddress: 5115 66th St W, Unit B, University Place, WA 98467\nHours: Mon–Fri 12–6 PM • Sat–Sun 2–5 PM (24-Hr Drop-Off & Truck Share)\nLive Inventory: ${s.uhaul_dealer_url || 'https://www.uhaul.com/Locations/Truck-Rentals-near-Tacoma-WA-98467/046117/'}\n24/7 Dispatch Fallback: ${UHAUL_FALLBACK_PHONE} | Text (253) 245-4206`,
        actionNeeded: 'U-Haul #046117 info answered (hours/drop-off/location) — no blocking',
        shouldEnd: false
      };
    }

    const hasDetails = Boolean(
      slot.found ||
      /\b(10\s*foot|15\s*foot|20\s*foot|26\s*foot|trailer|cargo\s*van|box\s*truck|one.?way|in.?town|local)\b/i.test(String(utterance || ''))
    );

    if (stage === 'uhaul_ask_details' || hasDetails) {
      const nameGreet = spokenName ? `, ${spokenName}` : '';
      return {
        nextStage: 'uhaul_booked',
        bookAppointment: {
          appointmentType: 'uhaul',
          serviceCategory: 'U-Haul #046117 Reservation Request',
          preferredDate: slot.preferred_date,
          preferredTime: slot.preferred_time,
          notes: String(utterance || existingReq || 'U-Haul truck/trailer inquiry')
        },
        spoken: `Got it${nameGreet}! Just to confirm, your U-Haul Dealer 046117 reservation request is logged for ${slot.display} — confirmation {{BOOKING_CODE}}. Finish driver verification at aldridgeautosupply.com or U-Haul.com, and if live booking has any trouble call 1-800-GO-UHAUL — or call back and press zero anytime for Chris. Thanks for calling Aldridge Auto Supply!`,
        callerSms: `Aldridge Auto Supply — U-Haul Dealer #046117 ({{BOOKING_CODE}})\n5115 66th St W, Unit B, University Place, WA 98467\nHours: Mon–Fri 12–6 PM • Sat–Sun 2–5 PM (24-Hr Drop-Off)\nLock in live lot stock: ${s.uhaul_dealer_url || 'https://www.uhaul.com/Locations/Truck-Rentals-near-Tacoma-WA-98467/046117/'}\nBooking issue fallback: ${UHAUL_FALLBACK_PHONE}\nDownload App: ${baseUrl}/uhaul-university-place-wa | Text (253) 245-4206`,
        actionNeeded: `U-HAUL #046117 RESERVATION ({{BOOKING_CODE}}) for ${slot.display} — ${String(utterance || '').slice(0, 120)}`,
        shouldEnd: true
      };
    }

    return {
      nextStage: 'uhaul_ask_details',
      spoken: `Welcome to U-Haul Dealer 046117! If you already have a reservation or you're on site ready to check out, press 9 or zero and I'll connect you straight to Chris. For a new rental or info, tell me your truck size and pickup date, or call 1-800-GO-UHAUL for 24/7 dispatch.`,
      callerSms: `Aldridge Auto Supply — U-Haul Dealer #046117 (5115 66th St W, Unit B, University Place, WA 98467)\nHours: Mon–Fri 12–6 PM • Sat–Sun 2–5 PM (24-Hr Drop-Off)\nReserve live inventory: ${s.uhaul_dealer_url || 'https://www.uhaul.com/Locations/Truck-Rentals-near-Tacoma-WA-98467/046117/'}\nFallback: ${UHAUL_FALLBACK_PHONE} | Questions? Text (253) 245-4206`,
      actionNeeded: 'U-Haul #046117 inquiry started — offered priority live transfer or new reservation',
      shouldEnd: false
    };
  }

  // 3. ESTATE SALES FUNNEL: 2018 DRV Mobile Suites 40KSSB4 ($59,990 firm standalone — 2014 Ford F-450 SOLD)
  if (dept === 'sales') {
    const askedF450 = /\b(f-?450|dually)\b/i.test(String(utterance || ''));
    const soldNote = askedF450 ? 'Just a heads up, the 2014 Ford F-450 has been sold — ' : '';
    if (stage === 'sales_ask_contact' || spokenName || slot.found) {
      const nameGreet = spokenName ? `, ${spokenName}` : '';
      return {
        nextStage: 'sales_logged',
        spoken: `Got it${nameGreet}! ${soldNote}I sent a high-priority alert to Chris for the standalone 2018 DRV Mobile Suites 40KSSB4 fifth-wheel RV at $59,990 firm — he'll follow up from 253-245-4206. Thanks for calling!`,
        callerSms: `Aldridge Auto Supply — High-priority inquiry logged for the 2018 DRV Mobile Suites 40KSSB4 fifth-wheel RV ($59,990 firm, standalone; note: 2014 Ford F-450 is SOLD). Chris will reach out from (253) 245-4206.`,
        actionNeeded: `HIGH PRIORITY ESTATE RV BUYER (2018 DRV 40KSSB4 $59,990): ${spokenName || 'Caller'} — ${String(utterance || '').slice(0, 120)}`,
        shouldEnd: true
      };
    }
    return {
      nextStage: 'sales_ask_contact',
      spoken: `${soldNote}Our 2018 DRV Mobile Suites 40KSSB4 fifth-wheel RV is available standalone at $59,990 firm. Tell me your name and best time for Chris to reach you — or press zero right now to connect live to Chris.`,
      callerSms: `Aldridge Auto's Estate RV Inquiry — Chris will follow up from (253) 245-4206 regarding the standalone 2018 DRV Mobile Suites 40KSSB4 ($59,990 firm; 2014 Ford F-450 SOLD).`,
      actionNeeded: 'HIGH PRIORITY: Estate RV buyer (2018 DRV 40KSSB4 $59,990)',
      shouldEnd: false
    };
  }

  // 4. PARTS COUNTER FUNNEL: Purchasable In-Stock w/ Fitment Data -> AutoZone -> Worldpac -> Car-PartPro.com -> PartsGeek -> Amazon + Live Agent!
  if (dept === 'parts' || dept === 'b2b') {
    const isB2b = dept === 'b2b';
    const activeMatch = matchedParts[0] || existingMatches[0] || null;

    if ((stage === 'parts_confirm_hold' || stage === 'parts_offer_sourcing') && isDecline) {
      return {
        nextStage: 'parts_declined',
        spoken: `No problem at all! You can browse and buy live parts anytime at aldridgeautosupply.com or text 253-245-4206. Thanks for calling Aldridge Auto Supply!`,
        callerSms: `Aldridge Auto Supply — Browse & buy live OEM parts anytime: ${baseUrl}/used-oem-auto-parts-tacoma-wa | Text (253) 245-4206`,
        actionNeeded: 'Parts caller declined hold/sourcing for now',
        shouldEnd: true
      };
    }

    // Conversational retry & verbal confirmation when caller hesitates/stumbles on vehicle/part
    if (isUnclear && turnNum < 4 && (stage === 'parts_ask_item' || stage === 'parts_confirm_hold' || stage === 'parts_offer_sourcing')) {
      return {
        nextStage: stage,
        spoken: stage === 'parts_ask_item'
          ? `No rush at all — take your time. Tell me your vehicle year, make, model, or VIN and the part you need so I can check fitment and stock, or press zero anytime for a live person.`
          : `No problem — take your time. Say your name and whether you want pickup, shipping, installation, fitment help, or press zero to connect live to Chris.`,
        callerSms: '',
        actionNeeded: 'Parts caller hesitated — gentle retry & live-agent path offered',
        shouldEnd: false
      };
    }

    // Stage 3A (FINALITY — Shelf Part Purchase / Hold / Ship / Calendar Install Confirmed!)
    if (stage === 'parts_confirm_hold' && activeMatch) {
      const isInstall = /\b(install|installation|put it in|mechanic|appointment)\b/i.test(String(utterance || ''));
      const isShip = !isInstall && /\b(ship|shipping|deliver|mail|send link|checkout|online|buy)\b/i.test(String(utterance || ''));
      const modeText = isInstall
        ? `calendar-linked installation appointment (${slot.display})`
        : (isShip ? 'online purchase link' : 'counter pickup hold in University Place');
      const priceShown = isB2b ? activeMatch.b2b_price_usd : activeMatch.price_usd;
      const nameGreet = spokenName ? `, ${spokenName}` : '';
      return {
        nextStage: 'parts_finalized',
        bookAppointment: {
          appointmentType: isInstall ? 'repair' : 'parts_pickup',
          serviceCategory: isInstall
            ? 'OEM Part + Calendar-Linked Shop Installation'
            : (isB2b ? 'B2B Wholesale Part Hold' : (isShip ? 'OEM Part Online Purchase' : 'OEM Part Counter Pickup Hold')),
          linkedSku: activeMatch.sku,
          preferredDate: slot.preferred_date,
          preferredTime: slot.preferred_time,
          notes: `${activeMatch.title} (${activeMatch.sku}) — $${priceShown.toFixed(2)} | Fitment: ${activeMatch.fitment || 'Verified Donor'} | ${modeText}${isInstall ? ` | ${MANDATORY_ESTIMATE_DISCLAIMER}` : ''}`
        },
        spoken: `Awesome${nameGreet}! Just to confirm, I logged your ${modeText} for ${activeMatch.title} at $${priceShown.toFixed(2)} — confirmation {{BOOKING_CODE}}.${isInstall ? ` ${MANDATORY_ESTIMATE_DISCLAIMER}` : ''} You can purchase it directly right now at aldridgeautosupply.com or text your VIN to 253-245-4206 for a final fitment check. Thanks for calling Aldridge Auto Supply!`,
        callerSms: `Aldridge Auto Supply — Part Ready ({{BOOKING_CODE}}):\n${activeMatch.title} (${activeMatch.sku}) — $${priceShown.toFixed(2)}\nFitment: ${activeMatch.fitment || 'Verified Donor'}${activeMatch.oem_part_number ? ` | OEM MPN: ${activeMatch.oem_part_number}` : ''}\nOption: ${modeText}\nBuy Online Now: ${activeMatch.checkout_url}\nPart Specs & Fitment: ${activeMatch.url}\nPDF Quote: ${baseUrl}/api/voice/quote/{{BOOKING_CODE}}\n${isInstall ? `${MANDATORY_ESTIMATE_DISCLAIMER}\n` : ''}Pickup/Shop: 5115 66th St W, Unit B, University Place, WA 98467 | Text (253) 245-4206`,
        actionNeeded: `PART SALE/HOLD ({{BOOKING_CODE}}): ${activeMatch.sku} ($${priceShown.toFixed(2)}) — ${modeText}`,
        shouldEnd: true
      };
    }

    // Stage 3B (FINALITY — Ordered Multi-Supplier Sourcing Request Confirmed!)
    if (stage === 'parts_offer_sourcing') {
      const reqItem = existingReq || utterance || 'OEM part';
      const nameGreet = spokenName ? `, ${spokenName}` : '';
      return {
        nextStage: 'parts_sourcing_logged',
        logSourcing: { requestedItem: reqItem },
        bookAppointment: {
          appointmentType: 'parts_pickup',
          serviceCategory: 'Multi-Supplier Part Sourcing Quote',
          preferredDate: slot.preferred_date,
          preferredTime: slot.preferred_time,
          notes: `Sourcing hierarchy (${PARTS_LOOKUP_HIERARCHY.slice(1).join(' -> ')}): ${reqItem} | Caller reply: ${utterance}`
        },
        spoken: `Got it${nameGreet}! Just to confirm, your wholesale sourcing quote request for ${reqItem} is logged — confirmation {{BOOKING_CODE}}. We check AutoZone, Worldpac, Car-PartPro, PartsGeek, and Amazon in order with VIN fitment verification and can email or text your PDF quote. Text your 17-digit VIN to 253-245-4206 or check aldridgeautosupply.com. Have a great day!`,
        callerSms: `Aldridge Auto Supply — Part Sourcing Quote Logged ({{BOOKING_CODE}}):\nRequest: ${reqItem}\nSupplier Check Order: AutoZone -> Worldpac -> Car-PartPro.com -> PartsGeek -> Amazon\nPDF Quote Link: ${baseUrl}/api/voice/quote/{{BOOKING_CODE}}\nFastest VIN fitment check: Text your 17-digit VIN to (253) 245-4206`,
        actionNeeded: `PART SOURCING ({{BOOKING_CODE}}) [AutoZone/Worldpac/Car-PartPro/PartsGeek/Amazon]: ${reqItem}`,
        shouldEnd: true
      };
    }

    // Stage 2A: Exact Shelf Match Found -> Purchasable Price + Fitment Data + Install Labor + Live Agent Path!
    if (matchedParts.length > 0) {
      const top = matchedParts[0];
      const fitmentSpoken = top.fitment ? ` Verified fitment for ${top.fitment}${top.oem_part_number ? `, OEM number ${top.oem_part_number}` : ''}.` : '';
      const book = computeItemSpecificBookLabor({ title: top.title, sku: top.sku }, Number(labor));
      const installAddon = book && Number(book.hours || 0) > 0
        ? ` We can also book a calendar-linked installation appointment for about $${Number(book.labor_cost || (book.hours * Number(labor))).toFixed(2)} labor (${Number(book.hours).toFixed(1).replace(/\.0$/, '')} hrs) plus $10 hazmat, $10 shop supplies, and 10.5% tax — ${MANDATORY_ESTIMATE_DISCLAIMER}`
        : '';
      if (isB2b) {
        return {
          nextStage: 'parts_confirm_hold',
          spoken: `Good news — we have ${top.title} in stock on our shelf!${fitmentSpoken} Retail is $${top.price_usd.toFixed(2)}, and B2B Shop Pro is $${top.b2b_price_usd.toFixed(2)} (${top.b2b_discount_pct}% off). Say your shop name and 'pickup' or 'ship' to buy or hold it, text 253-245-4206, or press zero for Chris live.`,
          callerSms: `Aldridge Auto's B2B Wholesale Desk (98467):\nMatched: ${top.title} (SKU ${top.sku}) — Retail $${top.price_usd.toFixed(2)} | Shop Pro $${top.b2b_price_usd.toFixed(2)}\nFitment: ${top.fitment || 'Verified Donor'}${top.oem_part_number ? ` | MPN: ${top.oem_part_number}` : ''}\nBuy / Part Link: ${top.url}\nCommercial B2B Portal: ${baseUrl}/b2b-wholesale-auto-parts | Text (253) 245-4206`,
          actionNeeded: `B2B Shop match for ${top.sku} — awaiting pickup/ship confirmation`,
          shouldEnd: false
        };
      }
      return {
        nextStage: 'parts_confirm_hold',
        spoken: `Good news — we have ${top.title} in stock and ready to purchase for $${top.price_usd.toFixed(2)}!${fitmentSpoken}${installAddon} Say your name and 'pickup', 'ship', or 'install' — or text your VIN to 253-245-4206 for fitment help, or press zero anytime for a live person.`,
        callerSms: `Aldridge Auto Supply — Verified OEM Part In Stock & Purchasable:\n${top.title} (${top.sku}) — $${top.price_usd.toFixed(2)}\nFitment: ${top.fitment || 'Verified Donor'}${top.oem_part_number ? ` | OEM MPN: ${top.oem_part_number}` : ''}\n${top.shipping_mode}\nBuy Online Now: ${top.checkout_url}\nFull Specs & Fitment: ${top.url}\nNeed VIN fitment help? Text (253) 245-4206`,
        actionNeeded: `Matched OEM part ${top.sku} ($${top.price_usd.toFixed(2)}) — awaiting pickup/ship/install confirmation`,
        shouldEnd: false
      };
    }

    // Stage 2B: Not in stock -> Ordered Lookup Hierarchy (AutoZone, Worldpac, Car-PartPro.com, PartsGeek, Amazon) + Fitment Help + Live Agent!
    const parsedReq = parseRequestedPartQuery(utterance);
    const askedSpecific = Boolean(parsedReq.make || parsedReq.model || parsedReq.component || parsedReq.vin);
    if (askedSpecific || stage === 'parts_ask_item') {
      const requestedLabel = [parsedReq.year, parsedReq.make, parsedReq.model, parsedReq.component?.key?.replace('_', ' ')].filter(Boolean).join(' ') || String(utterance || '').trim();
      let laborNote = '';
      if (parsedReq.component) {
        const book = computeItemSpecificBookLabor({
          title: requestedLabel,
          fitment_years: parsedReq.year ? String(parsedReq.year) : '',
          fitment_make: parsedReq.make || '',
          fitment_model: parsedReq.model || ''
        }, Number(labor));
        if (book && Number(book.hours || 0) > 0) {
          const hrs = Number(book.hours).toFixed(1).replace(/\.0$/, '');
          laborNote = ` If you want us to install it, estimated book labor is around ${hrs} hours ($${Number(book.labor_cost || (book.hours * Number(labor))).toFixed(2)}) plus $10 hazmat, $10 shop supplies, and 10.5% tax — ${MANDATORY_ESTIMATE_DISCLAIMER}`;
        }
      }
      return {
        nextStage: 'parts_offer_sourcing',
        spoken: `Just to confirm, you're looking for ${requestedLabel || 'that part'}. We don't have it in stock on our used shelf right now, so we can source it through our wholesale network — AutoZone, Worldpac, Car-PartPro, PartsGeek, and Amazon — with VIN fitment verification!${laborNote} Say your name and 'yes' for a sourcing quote and emailed PDF quote, check aldridgeautosupply.com, or press zero anytime for a live person.`,
        callerSms: `Aldridge Auto Supply — Multi-Supplier Part Sourcing & Fitment Check (${requestedLabel || 'OEM Part'}):\nLookup Order: In-Stock -> AutoZone -> Worldpac -> Car-PartPro.com -> PartsGeek -> Amazon\nBrowse & Buy Online: ${baseUrl}/used-oem-auto-parts-tacoma-wa\nFastest VIN fitment check: Text your 17-digit VIN & part needed to (253) 245-4206`,
        actionNeeded: `Part sourcing offered (AutoZone/Worldpac/Car-PartPro/PartsGeek/Amazon) for: ${requestedLabel}`,
        shouldEnd: false
      };
    }

    // Stage 1: Caller just said "Parts" or "Wholesale" -> Ask what car & part they need + fitment help + live agent
    return {
      nextStage: 'parts_ask_item',
      spoken: isB2b
        ? `Welcome to our B2B wholesale desk — local shops save 20 to 25 percent with B2B Shop Pro! What year, make, model, and part do you need, or press zero anytime for Chris live?`
        : `I can check our purchasable in-stock shelf, verify fitment data, and source across our supplier network if needed! What year, make, model, or VIN and part are you looking for? Or press zero anytime for a live person.`,
      callerSms: isB2b
        ? `Aldridge Auto's B2B Wholesale Auto Parts (Tacoma / University Place 98467):\n20%–25% B2B Shop Pro pricing • VIN-verified OEM parts • Priority counter pickup\nApply / Browse: ${baseUrl}/b2b-wholesale-auto-parts | Text (253) 245-4206`
        : `Aldridge Auto Supply — Live Purchasable OEM Parts Store (5115 66th St W, Unit B, University Place 98467):\nSearch by VIN, Plate, or Year/Make/Model: ${baseUrl}/used-oem-auto-parts-tacoma-wa | Text (253) 245-4206`,
      actionNeeded: 'Parts inquiry started — awaiting vehicle & part',
      shouldEnd: false
    };
  }

  // Hard Anti-Loop Cap: Never trap callers in a loop — offer live agent transfer cleanly!
  if (turnNum >= 3) {
    return {
      nextStage: 'live_agent_transfer',
      spoken: `Let me connect you straight to Chris at Aldridge Auto Supply so you get taken care of right away. Please hold one moment.`,
      callerSms: `Aldridge Auto Supply — Connecting you to Chris at (253) 245-4206. Download our app anytime: ${baseUrl}. Hours: Mon–Fri 12–6 PM • Sat–Sun 2–5 PM.`,
      actionNeeded: 'Unclear general call escalated to live agent transfer after 3 turns',
      shouldEnd: true,
      transferToLiveAgent: true,
      transferPriority: 'escalated_unclear'
    };
  }

  return {
    nextStage: 'greeting',
    spoken: `No rush at all — just tell me if you need Repair, Parts, or U-Haul, say 'reservation' if you already have a U-Haul reservation, or press zero anytime for a live person.`,
    callerSms: '',
    actionNeeded: 'General inquiry — awaiting department selection',
    shouldEnd: false
  };
}

async function generateGroundedVoiceTurn({ utterance, dtmfDigit, callerPhone, priorDept = 'general', stage = 'greeting', turnNum = 1, callContext = {}, history = [], useAi = true }) {
  const settings = getSettings();
  const baseUrl = resolvePublicAppBaseUrl(settings);
  const dept = classifyDepartment(utterance, dtmfDigit, priorDept, stage);
  // STRICT ISOLATION: ONLY search live parts inventory for parts/b2b when NOT already confirming a hold/sourcing
  const shouldSearchShelf = (dept === 'parts' || dept === 'b2b') && !['parts_confirm_hold', 'parts_offer_sourcing'].includes(stage);
  const matchedParts = shouldSearchShelf ? searchLivePartsForVoice(utterance, 4) : [];

  const deterministic = buildDeterministicReply(dept, utterance, matchedParts, settings, baseUrl, {
    ...callContext,
    stage,
    turnNum
  });
  let spoken = deterministic.spoken;
  let aiUsed = false;

  // Instant 0ms finite funnel for all Repair, Parts, B2B, U-Haul, Sales, Voicemail turns!
  // Only call Gemini (thinkingBudget=0, 1500ms timeout) for unusual open-ended general questions on Turn 1-2.
  const wordCount = String(utterance || '').trim().split(/\s+/).filter(Boolean).length;
  const geminiKey = String(settings.gemini_api_key || process.env.GEMINI_API_KEY || '').trim();
  if (useAi && geminiKey && dept === 'general' && wordCount >= 4 && turnNum < 3) {
    try {
      const systemPrompt = buildReceptionistSystemPrompt(settings, []);
      const userPrompt = `Caller (${formatUsPhoneDisplay(callerPhone)}) asked: "${utterance}"\n\nAnswer warmly in 1–2 short sentences (under 30 words total, no markdown) and remind them they can text 253-245-4206, use aldridgeautosupply.com, or press zero to leave a message.`;

      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_VOICE_MODEL}:generateContent?key=${encodeURIComponent(geminiKey)}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1500);
      const resp = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 100,
            thinkingConfig: { thinkingBudget: 0 }
          }
        })
      });
      clearTimeout(timeout);
      if (resp.ok) {
        const json = await resp.json();
        const candidate = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join(' ').trim();
        if (candidate && candidate.length >= 15) {
          spoken = candidate.replace(/[*#_`]/g, '').replace(/\s+/g, ' ').trim();
          aiUsed = true;
        }
      }
    } catch (_) {
      // Deterministic grounded fallback already prepared
    }
  }

  return {
    department: dept,
    next_stage: deterministic.nextStage || stage,
    book_appointment: deterministic.bookAppointment || null,
    log_sourcing: deterministic.logSourcing || null,
    matched_parts: matchedParts,
    spoken,
    caller_sms: deterministic.callerSms,
    action_needed: deterministic.actionNeeded,
    should_end: Boolean(deterministic.shouldEnd),
    record_voicemail: Boolean(deterministic.recordVoicemail),
    transfer_to_live_agent: Boolean(deterministic.transferToLiveAgent),
    transfer_priority: deterministic.transferPriority || '',
    ai_used: aiUsed,
    extracted_vin: extractVinFromText(utterance),
    extracted_vehicle: extractVehicleSummary(utterance),
    extracted_name: extractSimpleName(utterance),
    extracted_slot: extractPreferredSlot(utterance)
  };
}

async function sendTwilioSms(toNumber, bodyText, settings) {
  const s = settings || getSettings();
  const sid = String(s.twilio_account_sid || process.env.TWILIO_ACCOUNT_SID || '').trim();
  const token = String(s.twilio_auth_token || process.env.TWILIO_AUTH_TOKEN || '').trim();
  const from = normalizeE164Phone(s.twilio_phone_number || process.env.TWILIO_PHONE_NUMBER || '');
  const to = normalizeE164Phone(toNumber);
  const msg = String(bodyText || '').trim();

  if (!to || !msg) {
    return { sent: false, mode: 'skipped', reason: 'Missing recipient or message body' };
  }
  if (!sid || !token || !from) {
    return {
      sent: false,
      mode: 'dry_run',
      reason: 'Twilio credentials not yet configured in Settings Vault / Render Env',
      to,
      body: msg
    };
  }

  try {
    const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`;
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const form = new URLSearchParams({ To: to, From: from, Body: msg });
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: form.toString()
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { sent: false, mode: 'error', reason: data.message || `HTTP ${resp.status}`, to, body: msg };
    }
    return { sent: true, mode: 'twilio_live', sid: data.sid, to, body: msg };
  } catch (err) {
    return { sent: false, mode: 'error', reason: err.message, to, body: msg };
  }
}

function buildOwnerSmsLeadCard(callRow) {
  const deptLabel = String(callRow.department || 'general').toUpperCase();
  const caller = callRow.caller_name || 'Caller';
  const phone = formatUsPhoneDisplay(callRow.caller_phone);
  const veh = [callRow.vehicle_info, callRow.vin].filter(Boolean).join(' / ') || 'Vehicle TBD';
  const action = callRow.action_needed || callRow.summary || 'Review AI call log';
  return `[${caller}] | [${phone}] | [DEPT: ${deptLabel}] | [${veh}] | [${action}]`;
}

function ensureVoiceInquiryTicket(callRow) {
  if (callRow.inquiry_ticket) return callRow.inquiry_ticket;
  const now = new Date().toISOString();
  const ticket = `AI-${Date.now().toString(36).toUpperCase().slice(-6)}`;
  const pillarMap = {
    parts: 'parts',
    b2b: 'parts',
    repair: 'repair',
    uhaul: 'uhaul',
    uhaul_priority: 'uhaul',
    live_agent: 'general',
    sales: 'general',
    voicemail: 'general',
    general: 'general'
  };
  const pillar = pillarMap[callRow.department] || 'general';
  let matchedSkus = [];
  try { matchedSkus = JSON.parse(callRow.matched_skus_json || '[]'); } catch (_) {}
  const topSku = matchedSkus[0]?.sku || '';
  const callerName = callRow.caller_name || `AI Caller ${formatUsPhoneDisplay(callRow.caller_phone)}`;
  const subject = `[AI Call • ${String(callRow.department || 'general').toUpperCase()}] ${callRow.vehicle_info || callRow.part_query || 'Inbound Phone Lead'}`.slice(0, 140);
  const message = [
    `Call SID: ${callRow.call_sid}`,
    `Department: ${callRow.department}`,
    callRow.vehicle_info ? `Vehicle: ${callRow.vehicle_info}` : '',
    callRow.vin ? `VIN: ${callRow.vin}` : '',
    callRow.summary ? `Summary: ${callRow.summary}` : '',
    callRow.action_needed ? `Action Needed: ${callRow.action_needed}` : '',
    callRow.recording_url ? `Voicemail Recording: ${callRow.recording_url}` : ''
  ].filter(Boolean).join('\n');

  let linkedCustomerId = callRow.customer_id || null;
  try {
    const cust = upsertCustomer({
      name: callerName,
      phone: callRow.caller_phone || '',
      notes: `Inbound AI Voice Lead (${callRow.department}) — ${ticket}`
    });
    if (cust && cust.id) linkedCustomerId = cust.id;
  } catch (_) {}

  try {
    db.prepare(`
      INSERT INTO inquiries (
        ticket_number, customer_name, customer_email, customer_phone,
        pillar, subject, message, related_sku, vehicle_vin, status, created_at
      ) VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, 'open', ?)
    `).run(
      ticket,
      callerName,
      callRow.caller_phone || '',
      pillar,
      subject,
      message,
      topSku,
      callRow.vin || '',
      now
    );
    db.prepare('UPDATE voice_call_logs SET inquiry_ticket = ?, customer_id = COALESCE(?, customer_id), updated_at = ? WHERE call_sid = ?')
      .run(ticket, linkedCustomerId, now, callRow.call_sid);
    try {
      const { notifyOwnerNewInquiry } = require('./staff-alerts');
      const createdInq = db.prepare('SELECT * FROM inquiries WHERE ticket_number = ?').get(ticket);
      if (createdInq) notifyOwnerNewInquiry(createdInq, { source: 'ai_voice_receptionist' }).catch(() => {});
    } catch (_) {}
    return ticket;
  } catch (_) {
    return '';
  }
}

function getOrCreateCallRow(callSid, callerPhone = '', source = 'twilio') {
  const sid = String(callSid || `SIM-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`).trim();
  const existing = db.prepare('SELECT * FROM voice_call_logs WHERE call_sid = ?').get(sid);
  if (existing) return existing;
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO voice_call_logs (
      call_sid, caller_phone, department, matched_skus_json, transcript_json,
      source, status, created_at, updated_at
    ) VALUES (?, ?, 'general', '[]', '[]', ?, 'in_progress', ?, ?)
  `).run(sid, String(callerPhone || '').trim(), source, now, now);
  return db.prepare('SELECT * FROM voice_call_logs WHERE call_sid = ?').get(sid);
}

const VOICE_SPEECH_HINTS = 'Repair, Auto Repair, Service, Mechanic, Parts, Auto Parts, Used Parts, OEM Parts, U-Haul, U Haul, Truck, Trailer, Wholesale, B2B, Skip, Voicemail, Message, Zero';

function buildGatherOpenTag(turnUrl) {
  return `<Gather input="dtmf speech" action="${xmlEscape(turnUrl)}" method="POST" timeout="7" speechTimeout="2" speechModel="phone_call" enhanced="true" bargeIn="true" numDigits="1" language="en-US" hints="${xmlEscape(VOICE_SPEECH_HINTS)}">`;
}

// Anti-loop warm-transfer tracker (prevents Twilio -> Chris Cell -> T-Mobile CCF -> Twilio loops!)
const activeWarmTransfers = new Map();
const WARM_TRANSFER_TTL_MS = 35 * 1000;

function registerWarmTransfer(callSid, priority = 'standard_live_agent') {
  const now = Date.now();
  for (const [k, ts] of activeWarmTransfers.entries()) {
    if (now - ts.at > WARM_TRANSFER_TTL_MS) activeWarmTransfers.delete(k);
  }
  activeWarmTransfers.set(String(callSid || `TX-${now}`), { at: now, priority });
}

function isForwardingLoopDetected(formParams, settings) {
  const s = settings || getSettings();
  const twilioNorm = normalizeE164Phone(s.twilio_phone_number || process.env.TWILIO_PHONE_NUMBER || '+12533229206');
  const cellNorm = normalizeE164Phone(s.voice_forward_number || s.phone || '+12532454206');
  const fromNorm = normalizeE164Phone(formParams.From || '');
  const fwdNorm = normalizeE164Phone(formParams.ForwardedFrom || '');
  const now = Date.now();
  let hasActiveTransfer = false;
  for (const [k, info] of activeWarmTransfers.entries()) {
    if (now - info.at <= WARM_TRANSFER_TTL_MS) hasActiveTransfer = true;
    else activeWarmTransfers.delete(k);
  }
  // Loop Case 1: Twilio calling itself via CCF
  if (twilioNorm && fromNorm && fromNorm === twilioNorm) return true;
  // Loop Case 2: Chris's cell forwarded back into Twilio while our warm transfer <Dial> is in flight
  if (hasActiveTransfer && cellNorm && fwdNorm && fwdNorm === cellNorm) return true;
  return false;
}

function buildIncomingTwiml(baseUrl, settings) {
  const turnUrl = `${baseUrl}/api/voice/twilio/turn`;
  const vmUrl = `${baseUrl}/api/voice/twilio/voicemail`;
  const voice = xmlEscape(resolveTtsVoice(settings));
  const greeting = `Hi, thank you for calling Aldridge Auto Supply! If you already have a U-Haul reservation or are on site ready to check out, say 'reservation' or press 9 for Chris right away. Otherwise tell me if you need Repair, Parts, or U-Haul — or press zero anytime for a live person.`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${buildGatherOpenTag(turnUrl)}
    <Say voice="${voice}">${xmlEscape(greeting)}</Say>
  </Gather>
  ${buildGatherOpenTag(turnUrl)}
    <Say voice="${voice}">No rush at all — say Repair, Parts, or U-Haul, say 'reservation' if you're picking up a U-Haul, or press zero for a live person.</Say>
  </Gather>
  <Say voice="${voice}">No problem — leave your name, number, and what you need after the tone and we'll transcribe it straight into our shop CRM for Chris right away.</Say>
  <Record action="${xmlEscape(vmUrl)}" method="POST" maxLength="90" playBeep="true" transcribe="true" />
</Response>`;
}

function buildTurnTwiml(turnResult, baseUrl, settings, callSid = '') {
  const turnUrl = `${baseUrl}/api/voice/twilio/turn`;
  const vmUrl = `${baseUrl}/api/voice/twilio/voicemail`;
  const voice = xmlEscape(resolveTtsVoice(settings));
  const s = settings || getSettings();

  if (turnResult.transfer_to_live_agent) {
    const forwardTarget = normalizeE164Phone(s.voice_forward_number || s.phone || '+12532454206') || '+12532454206';
    const callerId = normalizeE164Phone(s.twilio_phone_number || process.env.TWILIO_PHONE_NUMBER || '+12533229206') || '+12533229206';
    const priority = encodeURIComponent(turnResult.transfer_priority || 'standard_live_agent');
    const whisperUrl = `${baseUrl}/api/voice/twilio/whisper?priority=${priority}`;
    const fallbackUrl = `${baseUrl}/api/voice/twilio/transfer-fallback?priority=${priority}`;
    registerWarmTransfer(callSid, turnResult.transfer_priority || 'standard_live_agent');
    // 15s ring timeout + whisper screen (<Number url=...>) prevents T-Mobile carrier voicemail & Bixby from hijacking the call!
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${voice}">${xmlEscape(turnResult.spoken)}</Say>
  <Dial timeout="15" callerId="${xmlEscape(callerId)}" action="${xmlEscape(fallbackUrl)}" method="POST">
    <Number url="${xmlEscape(whisperUrl)}" method="POST">${xmlEscape(forwardTarget)}</Number>
  </Dial>
</Response>`;
  }

  if (turnResult.record_voicemail) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${voice}">${xmlEscape(turnResult.spoken)}</Say>
  <Record action="${xmlEscape(vmUrl)}" method="POST" maxLength="90" playBeep="true" transcribe="true" />
</Response>`;
  }

  if (turnResult.should_end) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${voice}">${xmlEscape(turnResult.spoken)}</Say>
  <Hangup />
</Response>`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${buildGatherOpenTag(turnUrl)}
    <Say voice="${voice}">${xmlEscape(turnResult.spoken)}</Say>
  </Gather>
  ${buildGatherOpenTag(turnUrl)}
    <Say voice="${voice}">Still here — no rush at all. Just tell me how I can help, or press zero to connect live to Chris.</Say>
  </Gather>
  <Say voice="${voice}">No problem — leave a quick message after the tone and we'll get it straight to Chris in our CRM.</Say>
  <Record action="${xmlEscape(vmUrl)}" method="POST" maxLength="90" playBeep="true" transcribe="true" />
</Response>`;
}

function handleTwilioWhisper(queryParams = {}, formParams = {}, baseUrl = '') {
  const settings = getSettings();
  const voice = xmlEscape(resolveTtsVoice(settings));
  const priority = String(queryParams.priority || 'standard_live_agent');
  const digits = String(formParams.Digits || '').trim();
  // Chris pressed 1 -> bridge immediately!
  if (digits === '1') {
    return `<?xml version="1.0" encoding="UTF-8"?><Response></Response>`;
  }
  const whisperText = priority === 'uhaul_reservation_holder'
    ? 'Priority U-Haul reservation caller on the line for Aldridge Auto. Press 1 to accept and connect now.'
    : 'Live caller from Aldridge Auto AI Receptionist on the line. Press 1 to accept and connect now.';
  const whisperAction = `${baseUrl}/api/voice/twilio/whisper?priority=${encodeURIComponent(priority)}`;
  // If T-Mobile voicemail or Samsung Bixby answers, it will NOT press 1 -> <Hangup/> drops ONLY this dialed leg so caller returns to Smart Capture!
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather numDigits="1" timeout="8" action="${xmlEscape(whisperAction)}" method="POST">
    <Say voice="${voice}">${xmlEscape(whisperText)}</Say>
  </Gather>
  <Hangup />
</Response>`;
}

function handleTwilioTransferFallback(queryParams = {}, formParams = {}, baseUrl = '') {
  const settings = getSettings();
  const voice = xmlEscape(resolveTtsVoice(settings));
  const dialStatus = String(formParams.DialCallStatus || '').toLowerCase();
  const callSid = formParams.CallSid || '';
  if (callSid) activeWarmTransfers.delete(callSid);

  if (dialStatus === 'completed') {
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Hangup /></Response>`;
  }

  const priority = String(queryParams.priority || 'standard_live_agent');
  const vmUrl = `${baseUrl}/api/voice/twilio/voicemail`;
  const msg = priority === 'uhaul_reservation_holder'
    ? `Chris is assisting another customer right now, so I've flagged this as a priority U-Haul check-out alert. Leave your name, reservation number, and if you're on site after the tone so Chris gets an instant alert — or call 1-800-GO-UHAUL for immediate 24/7 dispatch.`
    : `Chris is tied up in the shop right now. Leave your name, vehicle or part details, and best callback number after the tone — we'll transcribe it straight into our CRM, fire an immediate priority alert to Chris, and send you a booking and quote link.`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${voice}">${xmlEscape(msg)}</Say>
  <Record action="${xmlEscape(vmUrl)}" method="POST" maxLength="90" playBeep="true" transcribe="true" />
</Response>`;
}

async function handleTwilioIncoming(formParams, baseUrl) {
  const settings = getSettings();
  const callSid = formParams.CallSid || `TW-${Date.now()}`;
  const from = formParams.From || '';
  if (isForwardingLoopDetected(formParams, settings)) {
    logSync('inbound', 'voice_receptionist', 'loop_rejected', callSid, 'success', `Anti-loop guard rejected echoed CCF leg (From=${from}, ForwardedFrom=${formParams.ForwardedFrom || ''})`);
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy" /></Response>`;
  }
  getOrCreateCallRow(callSid, from, 'twilio');
  logSync('inbound', 'voice_receptionist', 'incoming_call', callSid, 'success', `Inbound Twilio call from ${formatUsPhoneDisplay(from)}`);
  return buildIncomingTwiml(baseUrl, settings);
}

async function handleTwilioTurn(formParams, baseUrl, opts = {}) {
  const settings = getSettings();
  const callSid = formParams.CallSid || `TW-${Date.now()}`;
  const from = formParams.From || '';
  const speech = String(formParams.SpeechResult || formParams.utterance || '').trim();
  const digits = String(formParams.Digits || formParams.dtmf || '').trim();
  const source = opts.source || 'twilio';

  const row = getOrCreateCallRow(callSid, from, source);
  let transcript = [];
  try { transcript = JSON.parse(row.transcript_json || '[]'); } catch (_) {}
  let existingMatches = [];
  try { existingMatches = JSON.parse(row.matched_skus_json || '[]'); } catch (_) {}

  const callerTurnCount = transcript.filter((t) => t.role === 'caller').length + 1;
  const callerText = speech || (digits ? `[Pressed ${digits}]` : '');
  if (callerText) {
    transcript.push({ role: 'caller', text: callerText, at: new Date().toISOString() });
  }

  const turn = await generateGroundedVoiceTurn({
    utterance: speech,
    dtmfDigit: digits,
    callerPhone: row.caller_phone || from,
    priorDept: row.department || 'general',
    stage: row.funnel_stage || 'greeting',
    turnNum: callerTurnCount,
    callContext: {
      caller_name: row.caller_name || '',
      vehicle_info: row.vehicle_info || '',
      symptom_or_request: row.symptom_or_request || row.part_query || '',
      existing_matches: existingMatches
    },
    history: transcript,
    useAi: opts.useAi !== false
  });

  const mergedDept = row.department !== 'general' && turn.department === 'general' ? row.department : turn.department;
  const mergedName = row.caller_name || turn.extracted_name || '';
  const mergedVin = row.vin || turn.extracted_vin || '';
  const mergedVeh = row.vehicle_info || turn.extracted_vehicle || '';
  const mergedSymptom = (row.symptom_or_request || (speech && !/^(parts|repair|u-?haul|yes|yeah|ok)$/i.test(speech) ? speech : '')).trim();
  const mergedSlot = row.preferred_slot || (turn.extracted_slot?.found ? turn.extracted_slot.display : '');
  const mergedQuery = row.part_query || speech || '';
  const mergedMatches = turn.matched_parts.length ? turn.matched_parts : existingMatches;

  // Create real SQLite appointment / hold / U-Haul reservation row when funnel reaches finality!
  let bookingCode = row.booking_code || '';
  if (turn.book_appointment && !bookingCode) {
    bookingCode = createVoiceAppointment({
      callRow: {
        ...row,
        caller_name: mergedName,
        vehicle_info: mergedVeh,
        vin: mergedVin,
        symptom_or_request: mergedSymptom,
        part_query: mergedQuery
      },
      ...turn.book_appointment
    });
  }
  if (bookingCode) {
    turn.spoken = String(turn.spoken || '').replace(/\{\{BOOKING_CODE\}\}/g, bookingCode);
    turn.caller_sms = String(turn.caller_sms || '').replace(/\{\{BOOKING_CODE\}\}/g, bookingCode);
    turn.action_needed = String(turn.action_needed || '').replace(/\{\{BOOKING_CODE\}\}/g, bookingCode);
  }
  if (turn.log_sourcing) {
    try {
      const parsedSrc = parseRequestedPartQuery(turn.log_sourcing.requestedItem || mergedSymptom || mergedQuery);
      createPartSourcingQuote({
        customer_name: mergedName || `Phone Caller ${formatUsPhoneDisplay(row.caller_phone || from)}`,
        phone: row.caller_phone || from || '(253) 000-0000',
        vehicle_year: parsedSrc.year ? String(parsedSrc.year) : '',
        vehicle_make: parsedSrc.make || '',
        vehicle_model: parsedSrc.model || '',
        vehicle_vin: mergedVin || parsedSrc.vin || '',
        part_query: turn.log_sourcing.requestedItem || mergedSymptom || mergedQuery,
        symptom_category: 'ai_voice_sourcing',
        symptom_text: `Voice AI Sourcing (${bookingCode || callSid}): ${turn.log_sourcing.requestedItem || mergedSymptom || mergedQuery}`
      });
    } catch (_) {}
  }

  transcript.push({ role: 'assistant', text: turn.spoken, at: new Date().toISOString() });

  const summary = `${mergedDept.toUpperCase()}${bookingCode ? ` [${bookingCode}]` : ''}: ${(mergedSymptom || mergedQuery).slice(0, 180)}${mergedMatches.length ? ` (Matched ${mergedMatches[0].sku})` : ''}`;

  const now = new Date().toISOString();
  let smsCallerSent = Number(row.sms_caller_sent || 0);
  let smsCallerBody = row.sms_caller_body || '';
  let smsCallerResult = null;

  if (turn.caller_sms && (row.caller_phone || from) && (!smsCallerSent || turn.should_end)) {
    smsCallerBody = turn.caller_sms;
    if (source === 'twilio') {
      smsCallerResult = { sent: false, mode: 'queued_async', to: row.caller_phone || from, body: smsCallerBody };
      sendTwilioSms(row.caller_phone || from, smsCallerBody, settings).then((r) => {
        if (r && r.sent) {
          try { db.prepare('UPDATE voice_call_logs SET sms_caller_sent = 1, updated_at = ? WHERE call_sid = ?').run(new Date().toISOString(), callSid); } catch (_) {}
        }
      }).catch(() => {});
    } else {
      smsCallerResult = { sent: false, mode: 'simulated', to: row.caller_phone || from, body: smsCallerBody };
    }
  }

  let smsOwnerSent = Number(row.sms_owner_sent || 0);
  let smsOwnerBody = row.sms_owner_body || '';
  let smsOwnerResult = null;

  const updatedPreview = {
    ...row,
    caller_name: mergedName,
    department: mergedDept,
    vehicle_info: mergedVeh,
    vin: mergedVin,
    part_query: mergedQuery,
    summary,
    action_needed: turn.action_needed,
    matched_skus_json: JSON.stringify(mergedMatches)
  };
  smsOwnerBody = buildOwnerSmsLeadCard(updatedPreview);

  if (mergedDept !== 'general' && (!smsOwnerSent || turn.should_end)) {
    const ownerTarget = settings.voice_forward_number || settings.phone || '(253) 245-4206';
    if (source === 'twilio') {
      smsOwnerResult = { sent: false, mode: 'queued_async', to: ownerTarget, body: smsOwnerBody };
      sendTwilioSms(ownerTarget, smsOwnerBody, settings).then((r) => {
        if (r && r.sent) {
          try { db.prepare('UPDATE voice_call_logs SET sms_owner_sent = 1, updated_at = ? WHERE call_sid = ?').run(new Date().toISOString(), callSid); } catch (_) {}
        }
      }).catch(() => {});
    } else {
      smsOwnerResult = { sent: false, mode: 'simulated', to: ownerTarget, body: smsOwnerBody };
    }
  }

  db.prepare(`
    UPDATE voice_call_logs
    SET caller_name = ?, department = ?, vehicle_info = ?, vin = ?, part_query = ?,
        matched_skus_json = ?, transcript_json = ?, summary = ?, action_needed = ?,
        funnel_stage = ?, booking_code = ?, preferred_slot = ?, symptom_or_request = ?,
        sms_caller_sent = ?, sms_caller_body = ?, sms_owner_sent = ?, sms_owner_body = ?,
        status = ?, updated_at = ?
    WHERE call_sid = ?
  `).run(
    mergedName,
    mergedDept,
    mergedVeh,
    mergedVin,
    mergedQuery,
    JSON.stringify(mergedMatches),
    JSON.stringify(transcript),
    summary,
    turn.action_needed,
    turn.next_stage || 'greeting',
    bookingCode,
    mergedSlot,
    mergedSymptom,
    smsCallerSent,
    smsCallerBody,
    smsOwnerSent,
    smsOwnerBody,
    turn.should_end ? 'completed' : 'active',
    now,
    callSid
  );

  const savedRow = db.prepare('SELECT * FROM voice_call_logs WHERE call_sid = ?').get(callSid);
  const ticket = ensureVoiceInquiryTicket(savedRow);
  const twiml = buildTurnTwiml(turn, baseUrl, settings, callSid);

  return {
    twiml,
    call: db.prepare('SELECT * FROM voice_call_logs WHERE call_sid = ?').get(callSid),
    turn,
    booking_code: bookingCode,
    inquiry_ticket: ticket,
    sms_caller: smsCallerResult,
    sms_owner: smsOwnerResult
  };
}

async function handleTwilioVoicemail(formParams) {
  const settings = getSettings();
  const callSid = formParams.CallSid || `VM-${Date.now()}`;
  const from = formParams.From || '';
  const recordingUrl = formParams.RecordingUrl || '';
  const transcription = formParams.TranscriptionText || '';
  const row = getOrCreateCallRow(callSid, from, 'twilio');
  const now = new Date().toISOString();

  const summary = transcription
    ? `Voicemail: ${transcription.slice(0, 240)}`
    : (row.summary || 'Caller left a voicemail recording');
  const actionNeeded = recordingUrl
    ? `Listen to voicemail (${recordingUrl}) & text caller back`
    : 'Review voicemail & text caller back';

  const ownerTarget = settings.voice_forward_number || settings.phone || '(253) 245-4206';
  const smsBody = buildOwnerSmsLeadCard({
    ...row,
    department: row.department === 'general' ? 'voicemail' : row.department,
    summary,
    action_needed: actionNeeded
  });
  const smsRes = await sendTwilioSms(ownerTarget, smsBody, settings);

  db.prepare(`
    UPDATE voice_call_logs
    SET department = CASE WHEN department = 'general' THEN 'voicemail' ELSE department END,
        recording_url = COALESCE(NULLIF(?, ''), recording_url),
        summary = ?, action_needed = ?,
        sms_owner_sent = CASE WHEN ? = 1 THEN 1 ELSE sms_owner_sent END,
        sms_owner_body = ?, status = 'voicemail_logged', updated_at = ?
    WHERE call_sid = ?
  `).run(recordingUrl, summary, actionNeeded, smsRes.sent ? 1 : 0, smsBody, now, callSid);

  const saved = db.prepare('SELECT * FROM voice_call_logs WHERE call_sid = ?').get(callSid);
  ensureVoiceInquiryTicket(saved);

  const voice = xmlEscape(resolveTtsVoice(settings));
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${voice}">Got it! I just texted your message straight over to Chris at Aldridge Auto Supply. We'll follow up with you soon. Take care!</Say>
  <Hangup />
</Response>`;
}

async function handleTwilioStatusCallback(formParams) {
  const settings = getSettings();
  const callSid = formParams.CallSid || '';
  if (!callSid) return { ok: true };
  const row = db.prepare('SELECT * FROM voice_call_logs WHERE call_sid = ?').get(callSid);
  if (!row) return { ok: true };

  const now = new Date().toISOString();
  let ownerSent = Number(row.sms_owner_sent || 0);
  let ownerBody = row.sms_owner_body || buildOwnerSmsLeadCard(row);

  if (!ownerSent) {
    const ownerTarget = settings.voice_forward_number || settings.phone || '(253) 245-4206';
    const res = await sendTwilioSms(ownerTarget, ownerBody, settings);
    if (res.sent) ownerSent = 1;
  }

  db.prepare(`
    UPDATE voice_call_logs
    SET status = 'completed', sms_owner_sent = ?, sms_owner_body = ?, updated_at = ?
    WHERE call_sid = ?
  `).run(ownerSent, ownerBody, now, callSid);

  const saved = db.prepare('SELECT * FROM voice_call_logs WHERE call_sid = ?').get(callSid);
  ensureVoiceInquiryTicket(saved);
  return { ok: true, call_sid: callSid, sms_owner_sent: Boolean(ownerSent) };
}

async function simulateVoiceCall({ call_sid, caller_phone, caller_name, utterance, dtmf, use_ai = false }, baseUrl) {
  const callSid = String(call_sid || `SIM-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`).trim();
  const phone = caller_phone || '(253) 555-0199';
  getOrCreateCallRow(callSid, phone, 'simulator');
  if (caller_name) {
    db.prepare('UPDATE voice_call_logs SET caller_name = ? WHERE call_sid = ?').run(String(caller_name).trim(), callSid);
  }
  const result = await handleTwilioTurn(
    { CallSid: callSid, From: phone, SpeechResult: utterance || '', Digits: dtmf || '' },
    baseUrl,
    { source: 'simulator', useAi: Boolean(use_ai) }
  );
  return {
    ok: true,
    call_sid: callSid,
    department: result.call.department,
    funnel_stage: result.call.funnel_stage,
    booking_code: result.booking_code || result.call.booking_code || '',
    should_end: Boolean(result.turn.should_end),
    spoken_reply: result.turn.spoken,
    matched_parts: result.turn.matched_parts,
    caller_sms_preview: result.call.sms_caller_body,
    owner_sms_lead_card: result.call.sms_owner_body,
    inquiry_ticket: result.inquiry_ticket,
    ai_used: result.turn.ai_used,
    twiml_preview: result.twiml
  };
}

function renderVoiceQuotePdfHtml(bookingCode, baseUrl = 'https://aldridgeautosupply.com') {
  const code = String(bookingCode || '').trim().toUpperCase();
  const appt = db.prepare('SELECT * FROM appointments WHERE UPPER(booking_code) = ?').get(code);
  const call = db.prepare('SELECT * FROM voice_call_logs WHERE UPPER(booking_code) = ?').get(code);
  if (!appt && !call) return null;
  const s = getSettings();
  const rate = Number(s.labor_rate_hourly || 174.99).toFixed(2);
  const customerName = appt?.customer_name || call?.caller_name || 'Valued Customer';
  const serviceCat = appt?.service_category || call?.department || 'Auto Repair / Parts Quote';
  const veh = appt?.vehicle_ymm || call?.vehicle_info || 'Vehicle TBD';
  const slot = appt ? `${appt.preferred_date || ''} at ${appt.preferred_time || ''}`.trim() : (call?.preferred_slot || 'TBD');
  const notes = appt?.customer_notes || call?.summary || '';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Quote ${xmlEscape(code)} — Aldridge Auto's Service &amp; Repair</title>
<style>
  body{font-family:Arial,sans-serif;max-width:760px;margin:24px auto;padding:24px;color:#0f172a;line-height:1.5}
  .hdr{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #0f172a;padding-bottom:14px;margin-bottom:18px}
  .box{background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:14px;margin-bottom:16px}
  .warn{background:#fef3c7;border-left:4px solid #d97706;padding:10px 14px;font-weight:700;margin:14px 0}
  @media print{.no-print{display:none}}
</style></head><body>
  <div class="hdr">
    <div><h1 style="margin:0;font-size:22px;">Aldridge Auto's Service &amp; Repair</h1>
    <div>5115 66th St W, Unit B, University Place, WA 98467 • (253) 245-4206</div>
    <div>Mon–Fri 12:00 PM – 6:00 PM • Sat–Sun 2:00 PM – 5:00 PM • aldridgeautosupply.com</div></div>
    <div style="text-align:right"><strong>Quote / Confirmation</strong><div style="font-size:20px;font-family:monospace;">${xmlEscape(code)}</div></div>
  </div>
  <div class="box">
    <div><strong>Customer:</strong> ${xmlEscape(customerName)}</div>
    <div><strong>Vehicle:</strong> ${xmlEscape(veh)}</div>
    <div><strong>Service / Request:</strong> ${xmlEscape(serviceCat)}</div>
    <div><strong>Calendar-Linked Appointment Slot:</strong> ${xmlEscape(slot)}</div>
    <div><strong>Notes:</strong> ${xmlEscape(notes)}</div>
  </div>
  <div class="box">
    <h3 style="margin-top:0;">Standard Shop Rates &amp; Applicable Fees</h3>
    <ul style="margin:0;padding-left:18px;">
      <li>Certified Shop Book-Time Labor: <strong>$${rate}/hr</strong></li>
      <li>Multi-Point / Pre-Purchase Inspection (DVI): <strong>$99.99</strong> (Free Check Engine Light OBD-II Scan)</li>
      <li>Standard Repair Fees: <strong>$${SHOP_HAZMAT_FEE.toFixed(2)} Hazmat Fee</strong> + <strong>$${SHOP_SUPPLIES_FEE.toFixed(2)} Shop Supplies Fee</strong></li>
      <li>Washington State Sales Tax: <strong>${(SHOP_SALES_TAX_RATE * 100).toFixed(1)}%</strong></li>
    </ul>
  </div>
  <div class="warn">${xmlEscape(MANDATORY_ESTIMATE_DISCLAIMER)}</div>
  <div class="no-print" style="margin-top:16px;display:flex;gap:10px;">
    <button onclick="window.print()" style="padding:10px 16px;background:#2563eb;color:#fff;border:0;border-radius:6px;font-weight:700;cursor:pointer;">Save / Print PDF Quote</button>
    <a href="${xmlEscape(baseUrl)}/api/voice/appointment/${encodeURIComponent(code)}.ics" style="padding:10px 16px;background:#0f172a;color:#fff;text-decoration:none;border-radius:6px;font-weight:700;">Add Calendar-Linked Appointment (.ics)</a>
  </div>
</body></html>`;
}

function buildVoiceAppointmentIcs(bookingCode) {
  const code = String(bookingCode || '').trim().toUpperCase();
  const appt = db.prepare('SELECT * FROM appointments WHERE UPPER(booking_code) = ?').get(code);
  if (!appt) return null;
  const datePart = String(appt.preferred_date || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
  const summary = `Aldridge Auto's Repair Appointment (${code}) — ${appt.service_category || 'Service'}`;
  const desc = `${appt.vehicle_ymm || ''} | ${appt.customer_notes || ''} | ${MANDATORY_ESTIMATE_DISCLAIMER}`.replace(/\r?\n/g, ' ');
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Aldridge Auto Supply//Voice Receptionist//EN',
    'BEGIN:VEVENT',
    `UID:${code}@aldridgeautosupply.com`,
    `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').split('.')[0]}Z`,
    `DTSTART;VALUE=DATE:${datePart}`,
    `SUMMARY:${summary}`,
    `DESCRIPTION:${desc}`,
    'LOCATION:5115 66th St W, Unit B, University Place, WA 98467',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
}

function getGalaxyForwardingConfig(settings, baseUrl) {
  const s = settings || getSettings();
  const twilioRaw = String(s.twilio_phone_number || process.env.TWILIO_PHONE_NUMBER || '').trim();
  const digits = twilioRaw.replace(/\D/g, '');
  const dialTarget = digits.length === 10 ? `1${digits}` : (digits || '1YOURTWILIONUM');
  const configured = Boolean(
    String(s.twilio_account_sid || process.env.TWILIO_ACCOUNT_SID || '').trim() &&
    String(s.twilio_auth_token || process.env.TWILIO_AUTH_TOKEN || '').trim() &&
    digits.length >= 10
  );

  return {
    twilio_configured: configured,
    twilio_phone_display: digits.length >= 10 ? formatUsPhoneDisplay(digits) : 'Not configured yet (add in Tab 6 Vault)',
    gemini_voice_ai_configured: Boolean(String(s.gemini_api_key || process.env.GEMINI_API_KEY || '').trim()),
    gemini_model: GEMINI_VOICE_MODEL,
    owner_sms_target: s.voice_forward_number || s.phone || '(253) 245-4206',
    one_ring_cadence_seconds: ONE_RING_CARRIER_SECONDS,
    webhooks: {
      voice_incoming_url: `${baseUrl}/api/voice/twilio/incoming`,
      voice_status_callback_url: `${baseUrl}/api/voice/twilio/status`,
      voice_turn_url: `${baseUrl}/api/voice/twilio/turn`,
      voicemail_url: `${baseUrl}/api/voice/twilio/voicemail`
    },
    galaxy_s25_ultra_mmi_codes: {
      forward_when_unanswered_1_ring: `*61*${dialTarget}**${ONE_RING_CARRIER_SECONDS}#`,
      forward_when_unanswered: `*61*${dialTarget}#`,
      forward_when_busy_or_declined: `*67*${dialTarget}#`,
      forward_when_unreachable: `*62*${dialTarget}#`,
      disable_all_conditional_forwarding: '##004#'
    },
    voice_tree_spec: {
      labor_rate_hourly: Number(s.labor_rate_hourly || 174.99),
      inspection_price: 99.99,
      hazmat_fee: SHOP_HAZMAT_FEE,
      shop_supplies_fee: SHOP_SUPPLIES_FEE,
      sales_tax_rate: SHOP_SALES_TAX_RATE,
      wholesale_parts_markup_undisclosed: true,
      calendar_linked_appointments: true,
      pdf_quotes_endpoint: `${baseUrl}/api/voice/quote/{BOOKING_CODE}`,
      parts_lookup_hierarchy: PARTS_LOOKUP_HIERARCHY,
      uhaul_fallback_phone: UHAUL_FALLBACK_PHONE,
      mandatory_estimate_disclaimer: MANDATORY_ESTIMATE_DISCLAIMER
    },
    estate_sales_listings: ESTATE_SALES_LISTINGS
  };
}

function listVoiceCalls(limit = 50) {
  const rows = db.prepare('SELECT * FROM voice_call_logs ORDER BY id DESC LIMIT ?').all(Number(limit) || 50);
  return rows.map((r) => {
    let matched_skus = [];
    let transcript = [];
    try { matched_skus = JSON.parse(r.matched_skus_json || '[]'); } catch (_) {}
    try { transcript = JSON.parse(r.transcript_json || '[]'); } catch (_) {}
    return { ...r, matched_skus, transcript };
  });
}

function getVoiceStats() {
  const total = db.prepare('SELECT COUNT(*) AS c FROM voice_call_logs').get().c;
  const byDept = db.prepare('SELECT department, COUNT(*) AS c FROM voice_call_logs GROUP BY department').all();
  const liveCount = db.prepare("SELECT COUNT(*) AS c FROM voice_call_logs WHERE source = 'twilio'").get().c;
  return {
    total_calls: total,
    live_twilio_calls: liveCount,
    simulated_calls: total - liveCount,
    by_department: Object.fromEntries(byDept.map((r) => [r.department, r.c]))
  };
}

/**
 * Unified Command Hub CRM Customer Timeline:
 * Pulls ONE customer record uniting voice calls, transcripts/voicemails, SMS previews,
 * PDF quotes, calendar-linked appointments, CRM inquiries, and Shopify/direct parts orders.
 */
function getUnifiedCustomerCrmTimeline(idOrPhone, baseUrl = 'https://aldridgeautosupply.com') {
  const raw = String(idOrPhone || '').trim();
  if (!raw) return null;
  let customer = null;
  if (/^\d+$/.test(raw) && raw.length < 7) {
    customer = db.prepare('SELECT * FROM crm_customers WHERE id = ?').get(Number(raw));
  }
  const normDigits = raw.replace(/\D/g, '').slice(-10);
  if (!customer && normDigits.length >= 7) {
    const allCust = db.prepare('SELECT * FROM crm_customers ORDER BY id DESC LIMIT 1000').all();
    customer = allCust.find((c) => String(c.phone || '').replace(/\D/g, '').slice(-10) === normDigits) || null;
  }
  const phoneDigits = customer
    ? String(customer.phone || '').replace(/\D/g, '').slice(-10)
    : normDigits;

  const matchPhone = (p) => phoneDigits && String(p || '').replace(/\D/g, '').slice(-10) === phoneDigits;

  const calls = db.prepare('SELECT * FROM voice_call_logs ORDER BY id DESC LIMIT 200').all()
    .filter((r) => (customer && r.customer_id === customer.id) || matchPhone(r.caller_phone))
    .map((r) => {
      let transcript = [];
      let matched_skus = [];
      try { transcript = JSON.parse(r.transcript_json || '[]'); } catch (_) {}
      try { matched_skus = JSON.parse(r.matched_skus_json || '[]'); } catch (_) {}
      return {
        ...r,
        transcript,
        matched_skus,
        pdf_quote_url: r.booking_code ? `${baseUrl}/api/voice/quote/${encodeURIComponent(r.booking_code)}` : '',
        calendar_ics_url: r.booking_code ? `${baseUrl}/api/voice/appointment/${encodeURIComponent(r.booking_code)}.ics` : ''
      };
    });

  const appointments = db.prepare('SELECT * FROM appointments ORDER BY id DESC LIMIT 200').all()
    .filter((a) => (customer && a.customer_id === customer.id) || matchPhone(a.customer_phone))
    .map((a) => ({
      ...a,
      pdf_quote_url: a.booking_code ? `${baseUrl}/api/voice/quote/${encodeURIComponent(a.booking_code)}` : '',
      calendar_ics_url: a.booking_code ? `${baseUrl}/api/voice/appointment/${encodeURIComponent(a.booking_code)}.ics` : ''
    }));

  const inquiries = db.prepare('SELECT * FROM inquiries ORDER BY id DESC LIMIT 200').all()
    .filter((q) => matchPhone(q.customer_phone) || (customer && customer.email && q.customer_email === customer.email));

  let orders = [];
  try {
    orders = db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 200').all()
      .filter((o) => (customer && o.customer_id === customer.id) || matchPhone(o.customer_phone) || (customer && customer.email && o.customer_email === customer.email));
  } catch (_) {}

  return {
    customer,
    counts: {
      voice_calls: calls.length,
      appointments: appointments.length,
      inquiries: inquiries.length,
      orders: orders.length
    },
    voice_calls: calls,
    appointments,
    inquiries,
    orders
  };
}

module.exports = {
  SHOP_HAZMAT_FEE,
  SHOP_SUPPLIES_FEE,
  SHOP_SALES_TAX_RATE,
  WHOLESALE_PARTS_MARKUP_INTERNAL,
  ONE_RING_CARRIER_SECONDS,
  MANDATORY_ESTIMATE_DISCLAIMER,
  PARTS_LOOKUP_HIERARCHY,
  UHAUL_FALLBACK_PHONE,
  parseFormUrlEncoded,
  verifyTwilioSignature,
  classifyDepartment,
  searchLivePartsForVoice,
  buildReceptionistSystemPrompt,
  generateGroundedVoiceTurn,
  handleTwilioIncoming,
  handleTwilioTurn,
  handleTwilioWhisper,
  handleTwilioTransferFallback,
  handleTwilioVoicemail,
  handleTwilioStatusCallback,
  isForwardingLoopDetected,
  simulateVoiceCall,
  sendTwilioSms,
  renderVoiceQuotePdfHtml,
  buildVoiceAppointmentIcs,
  getUnifiedCustomerCrmTimeline,
  getGalaxyForwardingConfig,
  listVoiceCalls,
  getVoiceStats
};
