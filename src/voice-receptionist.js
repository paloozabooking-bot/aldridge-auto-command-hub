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

const GEMINI_VOICE_MODEL = 'gemini-2.5-flash';
const DEFAULT_TTS_VOICE = 'Google.en-US-Chirp3-HD-Aoede';

function resolveTtsVoice(settings) {
  const s = settings || {};
  return String(s.voice_tts_voice || process.env.VOICE_TTS_VOICE || DEFAULT_TTS_VOICE).trim() || DEFAULT_TTS_VOICE;
}

const ESTATE_SALES_LISTINGS = [
  {
    key: 'drv_rv',
    title: '2018 DRV Mobile Suites 40KSSB4 Quad-Slide Fifth-Wheel RV',
    price_usd: 59990,
    price_note: '$59,990 firm'
  },
  {
    key: 'f450_package',
    title: '2014 Ford F-450 Lariat 4x4 Crew Cab Dually + 2018 DRV Mobile Suites Package',
    price_usd: 99990,
    price_note: '$99,990 turnkey package'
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

function classifyDepartment(utterance, dtmfDigit = '') {
  const digit = String(dtmfDigit || '').trim();
  if (digit === '0') return 'voicemail';
  if (digit === '1') return 'repair';
  if (digit === '2') return 'parts';
  if (digit === '3') return 'uhaul';

  const q = String(utterance || '').toLowerCase();
  if (!q) return 'general';

  // Instant escape hatch for callers who want to skip AI and leave a message
  if (/\b(skip|no ai|hate ai|skip ai|voicemail|leave a message|just a message|human|real person|operator|representative|speak to chris|talk to chris|talk to someone|manager|owner|call me back)\b/i.test(q)) {
    return 'voicemail';
  }

  if (/\b(u-?haul|u haul|you haul|u hall|you hall|truck rental|trailer rental|moving truck|cargo van|drop ?off|truck share|046117)\b/i.test(q)) {
    return 'uhaul';
  }
  if (/\b(rv|fifth.?wheel|5th.?wheel|drv|mobile suites|40kssb4|f-?450|dually|package deal|estate)\b/i.test(q)) {
    return 'sales';
  }
  if (/\b(wholesale|b2b|body shop|collision center|repair shop|commercial account|bulk order|shop pro|fleet account|dealer discount|multiple parts|package discount)\b/i.test(q)) {
    return 'b2b';
  }
  const hasExplicitPartAsk = /\b(used part|oem part|auto parts?|parts?|parks?|in stock|do you have|looking for a|need a|alternator|starter|headlight|taillight|bumper|door|mirror|transmission|axle|radiator|ecu|pcm|module|grille|fender|hood|bed panel|caliper|wheel|rim|sku|mpn)\b/i.test(q);
  const hasExplicitRepairAsk = /\b(check engine|diagnostic|inspection|mechanic|auto repair|repairs?|service|fix my|brakes?|oil change|air conditioning|suspension|alignment|squeaking|grinding|overheating|won't start|stall|labor rate|appointment|book a bay|scan)\b/i.test(q);

  if (hasExplicitRepairAsk && !hasExplicitPartAsk) {
    return 'repair';
  }
  if (hasExplicitPartAsk || /\b(part|oem|engine|4runner|tundra|dakota|cr-?v|rav4|fiat 500)\b/i.test(q)) {
    return 'parts';
  }
  if (hasExplicitRepairAsk || /\b(battery|install|quote|estimate)\b/i.test(q)) {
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
- Address: ${s.street_address || '5115 66th St W, Bldg B'}, University Place, WA ${s.zip || '98467'}
- Official Unified Hours: ${s.hours_weekday || 'Mon–Fri: 12:00 PM – 6:00 PM'} and ${s.hours_weekend || 'Sat–Sun: 2:00 PM – 5:00 PM (24hr U-Haul Return)'}
- Shop & Parts Phone (Text Preferred): ${s.phone || '(253) 245-4206'}
- U-Haul Neighborhood Dealer #046117 Phone: ${s.uhaul_phone || '(253) 948-3487'}
- Website: ${baseUrl}
- Shop Labor Rate: $${Number(s.labor_rate_hourly || 174.99).toFixed(2)}/hour
- Diagnostics & Inspections: Free Check Engine Light OBD-II Scan; $100 Multi-Point / Pre-Purchase Vehicle Inspection. Fleet, Veteran & First Responder discounts available.
- Used OEM Parts Policy: Every part is 1-of-1 photographed physical shelf stock from our 7 verified donor vehicles (${donorsText}). Sold Defect-Only returns (returns not accepted for buyer remorse or wrong fitment; UV security mark verified). Under 70 lbs ships parcel (+$10 handling, 3-day prep); 70+ lbs / glass / oversize is Local Pickup Only in University Place 98467. Optional certified shop bay installation available.
- B2B Commercial / Wholesale Shops: Commercial repair shops, collision centers, and fleets qualify for B2B Shop Pro pricing (20% to 25% off wholesale) and up to 10% multi-item bulk package discounts subject to owner Chris Aldridge's approval. NEVER invent or quote unauthorized discounts or waive fees.
- U-Haul #046117: Limited neighborhood stock — always direct caller to verify live availability online (we text the booking link) or call (253) 948-3487. 24/7 Truck Share & 24-hour drop-off return available. NO hitch sales or hitch installation on-site.
- Estate RV / Truck Sales (separate from parts catalog): 2018 DRV Mobile Suites 40KSSB4 fifth-wheel RV ($59,990 firm) and 2014 Ford F-450 Lariat 4x4 Crew Cab Dually ($99,990 turnkey package). Capture buyer name, phone, and timeline for Chris Aldridge.

LIVE MATCHED SHELF INVENTORY FOR THIS CALLER:
${matchesText}

CRITICAL RULES:
- NEVER suggest or substitute a part from a different vehicle model or different component (for example, never offer a Dodge Dakota engine when someone asks for a Dodge Durango transmission). If LIVE MATCHED SHELF INVENTORY says "No exact shelf match", tell them honestly it's not on our used OEM shelf right now, but we can source it through our commercial wholesale network.
- Keep every reply warm, friendly, and brief (2–3 sentences).
- Continually remind callers that for the fastest help they can text 253-245-4206, download our app at aldridgeautosupply.com, or press zero anytime to skip the AI and leave a message.`;
}

function buildDeterministicReply(dept, utterance, matchedParts, settings, baseUrl) {
  const s = settings || getSettings();
  const labor = Number(s.labor_rate_hourly || 174.99).toFixed(2);
  const hoursShort = 'Monday through Friday 12 to 6 PM, and Saturday and Sunday 2 to 5 PM';
  const quickExitHint = `Remember, you can text us at 253-245-4206, download our app at aldridgeautosupply.com, or press zero anytime to skip and leave a message.`;

  if (dept === 'uhaul') {
    return {
      spoken: `You reached Aldridge Auto Supply, Authorized U-Haul Neighborhood Dealer 046117 at 5115 66th Street West, Building B in University Place. Counter hours are ${hoursShort}, with 24-hour drop-off return and 24/7 Truck Share — or call our U-Haul line at 253-948-3487. What size truck or trailer and date do you need? ${quickExitHint}`,
      callerSms: `Aldridge Auto's — U-Haul Dealer #046117 (5115 66th St W, Bldg B, University Place, WA 98467)\nHours: Mon–Fri 12–6 PM • Sat–Sun 2–5 PM (24-Hr Drop-Off)\nReserve live inventory: ${s.uhaul_dealer_url || 'https://www.uhaul.com/Locations/Truck-Rentals-near-Tacoma-WA-98467/046117/'}\nDirect U-Haul Line: (253) 948-3487`,
      actionNeeded: 'Verify U-Haul #046117 lot availability & follow up if caller needs dispatch help',
      shouldEnd: false
    };
  }

  if (dept === 'sales') {
    return {
      spoken: `Thanks for calling about our 2018 DRV Mobile Suites 40KSSB4 fifth-wheel RV at $59,990 firm, or the turnkey package with our 2014 Ford F-450 Lariat Dually at $99,990. Could you share your name and best timeframe to connect with Chris? ${quickExitHint}`,
      callerSms: `Aldridge Auto's Estate Vehicle Inquiry Logged — Chris Aldridge will text/call you back from (253) 245-4206 regarding the 2018 DRV Mobile Suites 40KSSB4 ($59,990) / 2014 Ford F-450 Dually ($99,990 package).`,
      actionNeeded: 'HIGH PRIORITY: Call/text Estate RV & F-450 buyer back directly',
      shouldEnd: false
    };
  }

  if (dept === 'b2b') {
    if (matchedParts.length > 0) {
      const top = matchedParts[0];
      return {
        spoken: `Welcome to our B2B wholesale parts desk! We have ${top.title} on our shelf — retail is $${top.price_usd.toFixed(2)}, and B2B Shop Pro is $${top.b2b_price_usd.toFixed(2)} (${top.b2b_discount_pct}% off), with up to 10% multi-item package savings for Chris's approval. What's your shop name and do you need same-day pickup in University Place? ${quickExitHint}`,
        callerSms: `Aldridge Auto's B2B Wholesale Desk (98467):\nMatched: ${top.title} (SKU ${top.sku}) — Retail $${top.price_usd.toFixed(2)} | Shop Pro $${top.b2b_price_usd.toFixed(2)}\nPart Link: ${top.url}\nCommercial B2B Portal: ${baseUrl}/b2b-wholesale-auto-parts\nText Chris directly: (253) 245-4206`,
        actionNeeded: `B2B Shop Inquiry for ${top.sku} — approve wholesale/bulk order & coordinate pickup`,
        shouldEnd: false
      };
    }
    return {
      spoken: `Welcome to our B2B wholesale parts desk! Local repair and body shops save 20 to 25 percent with B2B Shop Pro plus fast counter pickup in University Place. Tell me your shop name and the vehicle or part numbers you need — or ${quickExitHint}`,
      callerSms: `Aldridge Auto's B2B Wholesale Auto Parts (Tacoma / University Place 98467):\n20%–25% B2B Shop Pro pricing • VIN-verified OEM parts • Priority counter pickup\nApply / Browse: ${baseUrl}/b2b-wholesale-auto-parts\nText Parts Desk: (253) 245-4206`,
      actionNeeded: 'B2B Commercial Shop lead — check part request & activate Shop Pro wholesale account',
      shouldEnd: false
    };
  }

  if (dept === 'parts') {
    if (matchedParts.length > 0) {
      const top = matchedParts[0];
      const installNote = top.bay_install_total > 0
        ? ` We can also install it right here in our University Place shop if you'd like.`
        : '';
      return {
        spoken: `Good news — we have ${top.title} on our shelf right now for $${top.price_usd.toFixed(2)}. ${top.shipping_mode}.${installNote} Do you want to double-check fitment with your VIN or ask about another part? ${quickExitHint}`,
        callerSms: `Aldridge Auto Supply — Verified OEM Part In Stock:\n${top.title} (${top.sku}) — $${top.price_usd.toFixed(2)}\n${top.shipping_mode}\nView & Order: ${top.url}\nQuestions? Text (253) 245-4206`,
        actionNeeded: `Follow up on OEM part ${top.sku} ($${top.price_usd.toFixed(2)}) — verify VIN fitment if needed`,
        shouldEnd: false
      };
    }
    const parsedReq = parseRequestedPartQuery(utterance);
    const askedSpecific = Boolean(parsedReq.make || parsedReq.model || parsedReq.component || parsedReq.vin);
    if (askedSpecific) {
      const requestedLabel = [parsedReq.year, parsedReq.make, parsedReq.model, parsedReq.component?.key?.replace('_', ' ')].filter(Boolean).join(' ');
      return {
        spoken: `I checked our live used OEM shelf and we don't have a ${requestedLabel || 'match for that exact part'} on the shelf right now — but we can source it fast through our commercial wholesale network! Give me your name or VIN to log a sourcing quote, or ${quickExitHint}`,
        callerSms: `Aldridge Auto Supply — Wholesale Part Sourcing Request (${requestedLabel || 'OEM Part'}):\nBrowse live shelf or request sourcing in our app: ${baseUrl}/used-oem-auto-parts-tacoma-wa\nFastest quote: Text your 17-digit VIN & part needed to (253) 245-4206`,
        actionNeeded: `Wholesale sourcing quote needed: ${requestedLabel || utterance}`,
        shouldEnd: false
      };
    }
    return {
      spoken: `Awesome — I can check our live OEM shelf right now! Tell me the year, make, model, and part you're looking for, or read me your VIN. ${quickExitHint}`,
      callerSms: `Aldridge Auto Supply — Live OEM Parts Store (5115 66th St W, Bldg B, University Place 98467):\nSearch by VIN, Plate, or Year/Make/Model: ${baseUrl}/used-oem-auto-parts-tacoma-wa\nFastest reply: Text your VIN & part needed to (253) 245-4206`,
      actionNeeded: 'Check OEM shelf / commercial sourcing for caller part request',
      shouldEnd: false
    };
  }

  if (dept === 'repair') {
    return {
      spoken: `I'd be happy to help with Service and Repair! Our shop rate is $${labor} an hour, we offer a free Check Engine Light scan, and multi-point inspections are $100. Tell me your name, vehicle year, make, and model, and what's going on with it — and ${quickExitHint}`,
      callerSms: `Aldridge Auto's 5.0★ Service & Repair (5115 66th St W, Bldg B, University Place, WA 98467)\nHours: Mon–Fri 12–6 PM • Sat–Sun 2–5 PM\nRate: $${labor}/hr • Free Check Engine Scan • $100 Inspection\nBook Online: ${baseUrl}/auto-repair-university-place-wa\nText Us: (253) 245-4206`,
      actionNeeded: 'Review repair intake symptoms & text appointment slot to caller',
      shouldEnd: false
    };
  }

  if (dept === 'voicemail') {
    return {
      spoken: `No problem at all — go ahead and leave your message after the tone, and I'll send it straight to Chris. For the fastest reply, you can also text 253-245-4206 or use our app at aldridgeautosupply.com.`,
      callerSms: `Aldridge Auto Supply — Fastest way to reach us is texting (253) 245-4206 or using our app: ${baseUrl}\nHours: Mon–Fri 12–6 PM • Sat–Sun 2–5 PM.`,
      actionNeeded: 'Listen/read caller voicemail & text back from (253) 245-4206',
      shouldEnd: true,
      recordVoicemail: true
    };
  }

  return {
    spoken: `Just let me know if you're looking for Repair, Parts, or U-Haul — or ${quickExitHint}`,
    callerSms: '',
    actionNeeded: 'General inquiry — review transcript',
    shouldEnd: false
  };
}

async function generateGroundedVoiceTurn({ utterance, dtmfDigit, callerPhone, history = [], useAi = true }) {
  const settings = getSettings();
  const baseUrl = resolvePublicAppBaseUrl(settings);
  const dept = classifyDepartment(utterance, dtmfDigit);
  const matchedParts = (dept === 'parts' || dept === 'b2b' || dept === 'general')
    ? searchLivePartsForVoice(utterance, 4)
    : [];

  const deterministic = buildDeterministicReply(dept, utterance, matchedParts, settings, baseUrl);
  let spoken = deterministic.spoken;
  let aiUsed = false;

  const wordCount = String(utterance || '').trim().split(/\s+/).filter(Boolean).length;
  const isSimpleMenuChoice = wordCount <= 2 && ['parts', 'repair', 'uhaul', 'voicemail'].includes(dept);
  const geminiKey = String(settings.gemini_api_key || process.env.GEMINI_API_KEY || '').trim();
  if (useAi && geminiKey && utterance && dept !== 'voicemail' && !isSimpleMenuChoice) {
    try {
      const systemPrompt = buildReceptionistSystemPrompt(settings, matchedParts);
      const historyText = history.slice(-4).map((h) => `${h.role === 'caller' ? 'Caller' : 'Receptionist'}: ${h.text}`).join('\n');
      const userPrompt = `${historyText ? `Prior turns:\n${historyText}\n\n` : ''}Detected department: ${dept}\nCaller (${formatUsPhoneDisplay(callerPhone)}) just said: "${utterance}"\n\nRespond as the live phone receptionist in 2 short, warm spoken sentences (no markdown, no bullet points).`;

      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_VOICE_MODEL}:generateContent?key=${encodeURIComponent(geminiKey)}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2400);
      const resp = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 160,
            thinkingConfig: { thinkingBudget: 0 }
          }
        })
      });
      clearTimeout(timeout);
      if (resp.ok) {
        const json = await resp.json();
        const candidate = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join(' ').trim();
        if (candidate && candidate.length >= 20) {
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
    matched_parts: matchedParts,
    spoken,
    caller_sms: deterministic.callerSms,
    action_needed: deterministic.actionNeeded,
    should_end: Boolean(deterministic.shouldEnd),
    record_voicemail: Boolean(deterministic.recordVoicemail),
    ai_used: aiUsed,
    extracted_vin: extractVinFromText(utterance),
    extracted_vehicle: extractVehicleSummary(utterance),
    extracted_name: extractCallerName(utterance)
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

  try {
    upsertCustomer({
      name: callerName,
      phone: callRow.caller_phone || '',
      notes: `Inbound AI Voice Lead (${callRow.department}) — ${ticket}`
    });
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
    db.prepare('UPDATE voice_call_logs SET inquiry_ticket = ?, updated_at = ? WHERE call_sid = ?')
      .run(ticket, now, callRow.call_sid);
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
  return `<Gather input="dtmf speech" action="${xmlEscape(turnUrl)}" method="POST" timeout="5" speechTimeout="1" speechModel="phone_call" enhanced="true" bargeIn="true" numDigits="1" language="en-US" hints="${xmlEscape(VOICE_SPEECH_HINTS)}">`;
}

function buildIncomingTwiml(baseUrl, settings) {
  const turnUrl = `${baseUrl}/api/voice/twilio/turn`;
  const vmUrl = `${baseUrl}/api/voice/twilio/voicemail`;
  const voice = xmlEscape(resolveTtsVoice(settings));
  const greeting = `Thank you for calling Aldridge Auto Supply! For the fastest response, we highly recommend texting us at 253-245-4206, or downloading our app at aldridgeautosupply.com. If you'd rather skip the AI and just leave us a message, press zero anytime. Otherwise, let's get started with letting me know what you're looking for — Repair, Parts, or U-Haul.`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${buildGatherOpenTag(turnUrl)}
    <Say voice="${voice}">${xmlEscape(greeting)}</Say>
  </Gather>
  ${buildGatherOpenTag(turnUrl)}
    <Say voice="${voice}">Sorry, I didn't catch that. Just say Repair, Parts, or U-Haul — or press 1 for Repair, 2 for Parts, 3 for U-Haul, or zero to leave a message.</Say>
  </Gather>
  <Say voice="${voice}">No problem — go ahead and leave us a quick message after the tone, and we'll text it straight over to Chris.</Say>
  <Record action="${xmlEscape(vmUrl)}" method="POST" maxLength="90" playBeep="true" transcribe="true" />
</Response>`;
}

function buildTurnTwiml(turnResult, baseUrl, settings) {
  const turnUrl = `${baseUrl}/api/voice/twilio/turn`;
  const vmUrl = `${baseUrl}/api/voice/twilio/voicemail`;
  const voice = xmlEscape(resolveTtsVoice(settings));

  if (turnResult.record_voicemail) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${voice}">${xmlEscape(turnResult.spoken)}</Say>
  <Record action="${xmlEscape(vmUrl)}" method="POST" maxLength="90" playBeep="true" transcribe="true" />
</Response>`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${buildGatherOpenTag(turnUrl)}
    <Say voice="${voice}">${xmlEscape(turnResult.spoken)}</Say>
  </Gather>
  <Say voice="${voice}">Thanks so much for calling Aldridge Auto Supply! I sent your details right over to our shop line at 253-245-4206. Have a great day!</Say>
  <Hangup />
</Response>`;
}

async function handleTwilioIncoming(formParams, baseUrl) {
  const settings = getSettings();
  const callSid = formParams.CallSid || `TW-${Date.now()}`;
  const from = formParams.From || '';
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

  const callerText = speech || (digits ? `[Pressed ${digits}]` : '');
  if (callerText) {
    transcript.push({ role: 'caller', text: callerText, at: new Date().toISOString() });
  }

  const turn = await generateGroundedVoiceTurn({
    utterance: speech,
    dtmfDigit: digits,
    callerPhone: row.caller_phone || from,
    history: transcript,
    useAi: opts.useAi !== false
  });

  transcript.push({ role: 'assistant', text: turn.spoken, at: new Date().toISOString() });

  const mergedDept = row.department !== 'general' && turn.department === 'general' ? row.department : turn.department;
  const mergedName = row.caller_name || turn.extracted_name || '';
  const mergedVin = row.vin || turn.extracted_vin || '';
  const mergedVeh = row.vehicle_info || turn.extracted_vehicle || '';
  const mergedQuery = row.part_query || speech || '';
  const mergedMatches = turn.matched_parts.length ? turn.matched_parts : (() => {
    try { return JSON.parse(row.matched_skus_json || '[]'); } catch (_) { return []; }
  })();
  const summary = `${mergedDept.toUpperCase()}: ${mergedQuery.slice(0, 180)}${mergedMatches.length ? ` (Matched ${mergedMatches[0].sku})` : ''}`;

  const now = new Date().toISOString();
  let smsCallerSent = Number(row.sms_caller_sent || 0);
  let smsCallerBody = row.sms_caller_body || '';
  let smsCallerResult = null;

  if (!smsCallerSent && turn.caller_sms && (row.caller_phone || from)) {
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

  if (!smsOwnerSent && mergedDept !== 'general') {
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
  const twiml = buildTurnTwiml(turn, baseUrl, settings);

  return {
    twiml,
    call: db.prepare('SELECT * FROM voice_call_logs WHERE call_sid = ?').get(callSid),
    turn,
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

async function simulateVoiceCall({ caller_phone, caller_name, utterance, dtmf, use_ai = false }, baseUrl) {
  const callSid = `SIM-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const phone = caller_phone || '(253) 555-0199';
  const row = getOrCreateCallRow(callSid, phone, 'simulator');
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
    spoken_reply: result.turn.spoken,
    matched_parts: result.turn.matched_parts,
    caller_sms_preview: result.call.sms_caller_body,
    owner_sms_lead_card: result.call.sms_owner_body,
    inquiry_ticket: result.inquiry_ticket,
    ai_used: result.turn.ai_used,
    twiml_preview: result.twiml
  };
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
    webhooks: {
      voice_incoming_url: `${baseUrl}/api/voice/twilio/incoming`,
      voice_status_callback_url: `${baseUrl}/api/voice/twilio/status`,
      voice_turn_url: `${baseUrl}/api/voice/twilio/turn`,
      voicemail_url: `${baseUrl}/api/voice/twilio/voicemail`
    },
    galaxy_s25_ultra_mmi_codes: {
      forward_when_unanswered: `*61*${dialTarget}#`,
      forward_when_busy_or_declined: `*67*${dialTarget}#`,
      forward_when_unreachable: `*62*${dialTarget}#`,
      disable_all_conditional_forwarding: '##004#'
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

module.exports = {
  parseFormUrlEncoded,
  verifyTwilioSignature,
  classifyDepartment,
  searchLivePartsForVoice,
  buildReceptionistSystemPrompt,
  generateGroundedVoiceTurn,
  handleTwilioIncoming,
  handleTwilioTurn,
  handleTwilioVoicemail,
  handleTwilioStatusCallback,
  simulateVoiceCall,
  sendTwilioSms,
  getGalaxyForwardingConfig,
  listVoiceCalls,
  getVoiceStats
};
