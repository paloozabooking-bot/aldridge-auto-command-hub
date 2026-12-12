/**
 * Universal Fix Ruleset — Review + Intake + Nightly Sweep (v1.1)
 *
 * Canonical 23-rule validation engine bolted onto the existing Aldridge Auto
 * Command Hub pipeline (OMNI-MASTER / VIN Intake Gate, Tab 0B /review workspace,
 * and Render nightly scheduled sweep).
 *
 * Severity semantics:
 *   - BLOCK: cannot approve/sell (or create active listing at intake) until fixed.
 *   - HOLD : safety hold — physical inspection required before any sale; blocks Approve.
 *   - FIX  : must be corrected, surfaced clearly with exact fix guidance.
 *
 * Standing rule: Nothing auto-approves, nothing auto-deploys without Chris.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { db, ACTIVE_DONOR_ALLOWLIST, isAllowedActiveDonorVehicle, logSync } = require('./db');
const {
  DHASH_HAMMING_THRESHOLD,
  hammingDistanceHex64,
  loadPhotoAuditContextFromCache
} = require('./photo-audit-engine');

const RULESET_VERSION = 'v1.2';
const ASPCA_DONATION_CLAUSE = 'Giving Back: 3% of proceeds from every sale is donated directly to the ASPCA to help animals in need.';
const ASPCA_DONATION_HTML = '<p style="margin-top:10px;padding:8px 10px;background:#f0fdf4;border-left:4px solid #16a34a;font-size:13px;"><strong>Giving Back:</strong> 3% of proceeds from every sale is donated directly to the ASPCA to help animals in need.</p>';

function hasAspcaDonationClause(text = '') {
  const s = String(text || '');
  return /(?:^|[^\d.])3(?:\.0)?\s*%/i.test(s) && /\bASPCA\b/i.test(s);
}

function ensureAspcaDonationClause(text = '', { html = false } = {}) {
  const raw = String(text || '').trim();
  if (hasAspcaDonationClause(raw)) return raw;
  if (html) {
    return raw ? `${raw}\n${ASPCA_DONATION_HTML}` : ASPCA_DONATION_HTML;
  }
  return raw ? `${raw}\n\n${ASPCA_DONATION_CLAUSE}` : ASPCA_DONATION_CLAUSE;
}

/* ==================== ADDITIVE SQLITE TABLE FOR NIGHTLY SWEEP LOGS ==================== */
db.exec(`
  CREATE TABLE IF NOT EXISTS universal_sweep_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_code TEXT UNIQUE NOT NULL,
    ruleset_version TEXT NOT NULL DEFAULT 'v1.2',
    trigger_source TEXT NOT NULL DEFAULT 'nightly',
    actor TEXT NOT NULL DEFAULT 'system_nightly_sweep',
    total_scanned INTEGER NOT NULL DEFAULT 0,
    clean_count INTEGER NOT NULL DEFAULT 0,
    blocked_count INTEGER NOT NULL DEFAULT 0,
    hold_count INTEGER NOT NULL DEFAULT 0,
    fix_only_count INTEGER NOT NULL DEFAULT 0,
    drift_count INTEGER NOT NULL DEFAULT 0,
    broken_photo_count INTEGER NOT NULL DEFAULT 0,
    by_rule_json TEXT NOT NULL DEFAULT '{}',
    flagged_skus_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_universal_sweep_runs_created ON universal_sweep_runs(created_at DESC);
`);

/* ==================== CANONICAL 31-RULE SPECIFICATION (v1.2) ==================== */
const UNIVERSAL_RULES_SPEC = [
  { id: 'R1',  name: 'Hollander / Interchange # blank', severity: 'BLOCK', enforce: ['intake', 'review', 'sweep'], field: 'hollander_number', fix: 'Look up Hollander interchange by year/make/model + part and fill Hollander / Interchange #.' },
  { id: 'R2',  name: 'Engine field blank', severity: 'BLOCK', enforce: ['intake', 'review', 'sweep'], field: 'fitment_engine', fix: 'Fill Engine from donor VIN decode (displacement, cylinders, engine code, fuel).' },
  { id: 'R3',  name: 'Synthetic / internal MPN published as OEM number', severity: 'BLOCK', enforce: ['intake', 'review', 'sweep'], field: 'oem_part_number', fix: 'Replace synthetic OEM-YYYYMAKE-... with real stamped OEM MPN, or mark explicitly "no OEM number".' },
  { id: 'R4',  name: 'Garbled or truncated MPN', severity: 'BLOCK', enforce: ['intake', 'review', 'sweep'], field: 'oem_part_number', fix: 'Re-read real OEM part number from stamp/label/photo (reject OBD2 DTCs like P0699 and truncated stubs).' },
  { id: 'R5',  name: 'Description weight/dims/shipping contradict listing fields', severity: 'BLOCK', enforce: ['intake', 'review', 'sweep'], field: 'description', fix: 'Regenerate Packed Weight, Dimensions & Shipping Class in description from listing fields (single source of truth).' },
  { id: 'R6',  name: 'Photo shows part still mounted on donor (in situ)', severity: 'FIX', enforce: ['intake', 'review'], field: 'photos', fix: 'Re-photograph removed, isolated part on a clean surface with label/stamp visible.' },
  { id: 'R7',  name: 'Photo shows wrong part or photo is broken/missing', severity: 'BLOCK', enforce: ['intake', 'review', 'sweep'], field: 'photos', fix: 'Replace with verified working photo of the actual part being sold; re-upload if broken.' },
  { id: 'R8',  name: 'Wrong category for part type', severity: 'FIX', enforce: ['intake', 'review', 'sweep'], field: 'category', fix: 'Assign Category from the controlled part-type mapping table (never free-type).' },
  { id: 'R9',  name: 'Wrong material / finish claim', severity: 'FIX', enforce: ['intake', 'review'], field: 'description', fix: 'Use controlled material per part type (blank is better than wrong, e.g., never ABS on metal axle/radiator support).' },
  { id: 'R10', name: 'Title over 70 chars or truncated mid-word', severity: 'FIX', enforce: ['intake', 'review', 'sweep'], field: 'title', fix: 'Shorten title under 70 chars using standard abbreviations without cutting off mid-word/phrase.' },
  { id: 'R11', name: 'Duplicate / overlapping listing (same donor & function)', severity: 'FIX', enforce: ['intake', 'review', 'sweep'], field: 'sku', fix: 'Merge/dedupe same-donor same-function clusters (keep one active SKU, archive duplicates; keep distinct parts like windshield vs wiper motor/arms/washer bottle separate).' },
  { id: 'R12', name: 'Damaged part listed as Tested Working', severity: 'FIX', enforce: ['intake', 'review', 'sweep'], field: 'condition_grade', fix: 'Downgrade Condition Grade from Tested Working to Rebuildable Core / Needs Repair when defects are disclosed.' },
  { id: 'R13', name: 'Labor hours outside sane range / template default', severity: 'FIX', enforce: ['intake', 'review', 'sweep'], field: 'install_labor_hours', fix: 'Set Book Labor Hours within controlled per-part-type range (eliminate 15.5h/7.5h/6.2h template defaults stamped on unrelated parts).' },
  { id: 'R14', name: 'Aftermarket part labeled / graded as OEM', severity: 'BLOCK', enforce: ['intake', 'review'], field: 'brand', fix: 'Set Brand = Aftermarket and matching non-OEM grade whenever part or embedded unit is aftermarket.' },
  { id: 'R15', name: 'Side / corner missing (left/right, front/rear)', severity: 'FIX', enforce: ['intake', 'review', 'sweep'], field: 'title', fix: 'Capture required side/corner (LH/RH, Driver/Passenger, Front/Rear) and include in Title.' },
  { id: 'R16', name: 'Donor VIN fails check digit or decodes to wrong vehicle', severity: 'BLOCK', enforce: ['intake', 'review', 'sweep'], field: 'verified_vin', fix: 'Read physical 17-char VIN off donor plate and verify ISO 3779 check digit & year/make match.' },
  { id: 'R17', name: 'Export / live record drift', severity: 'FIX', enforce: ['review', 'sweep'], field: 'export_sync', fix: 'Regenerate Review Report CSV from live SQLite records; route all manual edits through live record.' },
  { id: 'R18', name: 'Safety hold trigger (physical inspection required)', severity: 'HOLD', enforce: ['intake', 'review', 'sweep'], field: 'defect_disclosure', fix: 'Place listing on SAFETY HOLD — physical shop inspection required before any sale.' },
  { id: 'R19', name: 'Description template junk / wrong disclaimer', severity: 'FIX', enforce: ['intake', 'review'], field: 'description', fix: 'Generate part-type-specific disclaimer & spec lines from controlled tables (never paste unrelated disclaimers).' },
  { id: 'R20', name: 'Stock illustration disclosure mismatch (bidirectional)', severity: 'FIX', enforce: ['intake', 'review'], field: 'photos', fix: 'Match stock-illustration disclosure to .ref2. stock photos in BOTH directions; real Photo 2 gets no stock-illustration label.' },
  { id: 'R21', name: 'Defect Disclosure boilerplate or omits description defects', severity: 'FIX', enforce: ['intake', 'review', 'sweep'], field: 'defect_disclosure', fix: 'Name every specific condition issue stated in the description (chipped blade, missing boot, fibrous repair, cracked shroud, broken cowl) in Defect Disclosure.' },
  { id: 'R22', name: 'Quantity contradicts description or photo', severity: 'FIX', enforce: ['intake', 'review'], field: 'quantity', fix: 'Align Qty with description/photo count, or split multi-unit bundles into separate single-variant SKUs.' },
  { id: 'R23', name: 'Missing 3% ASPCA donation clause in description', severity: 'FIX', enforce: ['intake', 'review', 'sweep'], field: 'description', fix: 'Append the required 3% ASPCA donation clause ("3% of proceeds from every sale is donated directly to the ASPCA") to description across Shopify, eBay, FB Marketplace, OfferUp, and Craigslist.' },
  { id: 'R24', name: 'Shipping profile inconsistent with measured weight/dims', severity: 'BLOCK', enforce: ['intake', 'review', 'sweep'], field: 'shipping_class', fix: 'Derive shipping profile strictly from measured Weight & Dimensions (<70 lb & <=130" girth = Calculated Parcel; never stamp 70+ lb / Oversize on 16–42 lb parts).' },
  { id: 'R25', name: 'Disclaimer category wrong for the part type', severity: 'FIX', enforce: ['intake', 'review'], field: 'description', fix: 'Generate bay/install disclaimer category from controlled part-type table (never POWERTRAIN/DRIVETRAIN on fuse/intake box or BODY/FITMENT on wiper arms).' },
  { id: 'R26', name: 'Photo is wide vehicle/interior shot (part not close up)', severity: 'FIX', enforce: ['intake', 'review'], field: 'photos', fix: 'Capture at least one close-up photo of the actual part filling the frame so its condition is clearly verifiable.' },
  { id: 'R27', name: 'Description weight/dims are template default (45/48 lb 48x30x14)', severity: 'BLOCK', enforce: ['intake', 'review', 'sweep'], field: 'description', fix: 'Replace template-default 45/48 lb / 48x30x14 in description specs with actual measured weight/dims from listing fields.' },
  { id: 'R28', name: 'Piece count / set membership unstated for multi-piece listing', severity: 'FIX', enforce: ['intake', 'review'], field: 'quantity', fix: 'State single piece, pair, or full set explicitly in title/description matching the photo and Qty.' },
  { id: 'R29', name: 'Photo shows only cover/lid/cowl (functional part hidden)', severity: 'BLOCK', enforce: ['intake', 'review'], field: 'photos', fix: 'Remove cover/cowl and photograph the actual functional part (fuses/relays, wiper motor/linkage) before listing.' },
  { id: 'R30', name: 'Key / accessory inclusion unstated for lock/keyed parts', severity: 'FIX', enforce: ['intake', 'review'], field: 'description', fix: 'Explicitly state whether a key (or required accessory) is included or not included on every lock/ignition cylinder.' },
  { id: 'R31', name: 'Same photo reused across two SKUs (URL / MD5 match)', severity: 'BLOCK', enforce: ['intake', 'review', 'sweep'], field: 'photos', fix: 'Each SKU must have its own unique photo of its own physical part; dedupe or re-photograph cross-SKU photo collisions.' }
];

const RULES_BY_ID = Object.fromEntries(UNIVERSAL_RULES_SPEC.map((r) => [r.id, r]));

/* ==================== CONTROLLED MAPPING TABLES ==================== */

// R8 — Controlled Part Type -> Allowed Category Keyword Patterns
const PART_TYPE_CATEGORY_MAP = [
  { key: 'trailer_hitch', partRe: /\b(trailer\s+hitch|tow\s+hitch|receiver\s+hitch)\b/i, allowedCatRe: /towing|hitch|exterior|body|frame|bumper|chassis|misc/i, expectedCat: 'Towing & Exterior Hardware', forbidCatRe: /ecu|module|electronic|computer|interior|brake/i },
  { key: 'radiator_cooling', partRe: /\b(radiator|condenser|cooling\s+fan|intercooler|coolant\s+reservoir)\b/i, allowedCatRe: /cooling|hvac|a\/c|radiator|heating|engine/i, expectedCat: 'Cooling & HVAC', forbidCatRe: /ecu|module|computer|electronic|brake|interior|seat/i },
  { key: 'strut_suspension', partRe: /\b(strut|shock\s+absorber|coilover|control\s+arm|sway\s+bar|leaf\s+spring|knuckle|spindle)\b/i, allowedCatRe: /suspension|steering|chassis|axle|drivetrain/i, expectedCat: 'Suspension & Steering', forbidCatRe: /brake|ecu|module|interior|lighting|cooling/i },
  { key: 'seat', partRe: /\b(bucket\s+seat|bench\s+seat|front\s+seat|rear\s+seat|driver\s+seat|passenger\s+seat|seat\s+assembly)\b/i, allowedCatRe: /seat|interior/i, expectedCat: 'Seats & Seating', forbidCatRe: /interior\s+trim|dash|ecu|brake|engine|suspension/i },
  { key: 'brake', partRe: /\b(brake\s+caliper|brake\s+rotor|brake\s+booster|master\s+cylinder|brake\s+drum|abs\s+pump)\b/i, allowedCatRe: /brake|abs|hydraulic|safety/i, expectedCat: 'Brakes & ABS', forbidCatRe: /interior|lighting|cooling|body/i },
  { key: 'lighting', partRe: /\b(headlight|headlamp|taillight|tail\s+light|tail\s+lamp|fog\s+light|turn\s+signal|dome\s+light|map\s+light)\b/i, allowedCatRe: /light|lamp|electrical/i, expectedCat: 'Lighting & Lamps', forbidCatRe: /engine|brake|suspension|cooling|drivetrain/i },
  { key: 'ecu_module', partRe: /\b(ecm|ecu|pcm|bcm|tcm|engine\s+computer|body\s+control\s+module|fuse\s+box|tipm)\b/i, allowedCatRe: /ecu|computer|module|electronic|electrical/i, expectedCat: 'ECUs, Computers & Electrical', forbidCatRe: /brake|suspension|body|cooling|seat/i },
  { key: 'engine_drivetrain', partRe: /\b(engine\s+assembly|long\s+block|short\s+block|transmission\s+assembly|transfer\s+case|differential|driveshaft|drive\s+shaft|cv\s+axle)\b/i, allowedCatRe: /engine|drivetrain|transmission|axle|powertrain/i, expectedCat: 'Engines & Drivetrain', forbidCatRe: /lighting|interior|ecu|brake/i }
];

// R9 — Material sanity contradictions
const MATERIAL_CONTRADICTIONS = [
  { partRe: /\b(radiator\s+support|core\s+support|axle\s+shaft|cv\s+axle|driveshaft|drive\s+shaft|control\s+arm|brake\s+rotor|caliper|knuckle|spindle|frame|crossmember|trailer\s+hitch|leaf\s+spring)\b/i, badMaterialRe: /\b(oem\s+abs|abs\s+plastic|polypropylene|vinyl|fabric|leather)\b/i, reason: 'Metal structural/drivetrain component cannot list plastic/ABS material.' },
  { partRe: /\b(driveshaft|drive\s+shaft)\b/i, badMaterialRe: /\b(natural\s+cast)\b/i, reason: 'Driveshaft tube is drawn steel/aluminum, not natural cast.' },
  { partRe: /\b(headlight|taillight|tail\s+light|lens|window\s+glass|windshield|mirror\s+glass)\b/i, badMaterialRe: /\b(forged\s+steel|cast\s+iron)\b/i, reason: 'Optical/glass component cannot list forged steel/cast iron.' },
  { partRe: /\b(bumper\s+cover|grille|grill|interior\s+trim|door\s+panel|dash\s+bezel|console)\b/i, badMaterialRe: /\b(forged\s+steel|cast\s+iron)\b/i, reason: 'Trim/cover component contradicts forged steel/cast iron material.' }
];

// R13 — Controlled Book Labor Hours Range Table [min, max] per part type (expanded v1.2)
const PART_TYPE_LABOR_RANGES = [
  { key: 'engine',         re: /\b(engine\s+assembly|long\s+block|short\s+block|complete\s+engine)\b/i, min: 10.0, max: 28.0 },
  { key: 'transmission',   re: /\b(transmission\s+assembly|transaxle|automatic\s+transmission|manual\s+transmission)\b/i, min: 5.0, max: 16.0 },
  { key: 'transfer_case',  re: /\b(transfer\s+case)\b/i, min: 2.5, max: 8.0 },
  { key: 'differential',   re: /\b(differential|rear\s+end\s+assembly|axle\s+assembly)\b/i, min: 2.5, max: 9.0 },
  { key: 'valve_body',     re: /\b(valve\s+body)\b/i, min: 2.0, max: 6.5 },
  { key: 'heater_box',     re: /\b(heater\s+box|hvac\s+box|evaporator\s+case|blower\s+housing)\b/i, min: 1.5, max: 6.0 },
  { key: 'fuse_box',       re: /\b(fuse\s+box|junction\s+block|tipm|ipdm)\b/i, min: 0.5, max: 3.5 },
  { key: 'intake_box',     re: /\b(intake\s+box|air\s+intake\s+box|air\s+filter\s+(?:box|housing)|air\s+cleaner\s+housing)\b/i, min: 0.3, max: 1.5 },
  { key: 'shifter',        re: /\b(column\s+shifter|gear\s+shifter|shift\s+lever|shifter\s+assembly|shifter)\b/i, min: 0.75, max: 3.5 },
  { key: 'wiper_arm',      re: /\b(wiper\s+arms?|windshield\s+wiper\s+arms?)\b/i, min: 0.2, max: 0.75 },
  { key: 'wiper_motor',    re: /\b(wiper\s+motor|wiper\s+linkage)\b/i, min: 0.5, max: 2.25 },
  { key: 'muffler',        re: /\b(muffler|exhaust\s+muffler)\b/i, min: 0.75, max: 2.5 },
  { key: 'pedal',          re: /\b(accelerator\s+pedal|gas\s+pedal|brake\s+pedal)\b/i, min: 0.4, max: 1.5 },
  { key: 'lock_cylinder',  re: /\b(ignition\s+lock|lock\s+cylinder)\b/i, min: 0.5, max: 2.25 },
  { key: 'abs_pump',       re: /\b(abs\s+pump|abs\s+module|abs\s+actuator|brake\s+actuator)\b/i, min: 1.25, max: 4.5 },
  { key: 'ecu_module',     re: /\b(ecm|ecu|pcm|bcm|tcm|engine\s+computer|control\s+module)\b/i, min: 0.5, max: 2.5 },
  { key: 'cluster',        re: /\b(instrument\s+cluster|speedometer|gauge\s+cluster)\b/i, min: 0.5, max: 2.5 },
  { key: 'radio',          re: /\b(radio|head\s+unit|stereo|audio\s+receiver)\b/i, min: 0.4, max: 2.0 },
  { key: 'radiator',       re: /\b(radiator(?!\s+support)|ac\s+condenser|condenser)\b/i, min: 1.0, max: 4.5 },
  { key: 'rad_support',    re: /\b(radiator\s+support|core\s+support)\b/i, min: 2.0, max: 8.0 },
  { key: 'alternator',     re: /\b(alternator)\b/i, min: 0.75, max: 4.0 },
  { key: 'starter',        re: /\b(starter\s+motor|starter)\b/i, min: 0.75, max: 4.5 },
  { key: 'driveshaft',     re: /\b(driveshaft|drive\s+shaft)\b/i, min: 0.75, max: 3.0 },
  { key: 'cv_axle',        re: /\b(cv\s+axle|axle\s+shaft|half\s+shaft)\b/i, min: 1.0, max: 3.5 },
  { key: 'strut_shock',    re: /\b(strut|shock\s+absorber|coilover)\b/i, min: 0.75, max: 3.5 },
  { key: 'control_arm',    re: /\b(control\s+arm|knuckle|spindle)\b/i, min: 1.0, max: 4.0 },
  { key: 'brake_caliper',  re: /\b(brake\s+caliper|brake\s+rotor|brake\s+drum|brake\s+assembly)\b/i, min: 0.75, max: 3.0 },
  { key: 'headlight',      re: /\b(headlight|headlamp|taillight|tail\s+light|tail\s+lamp|fog\s+light)\b/i, min: 0.35, max: 2.5 },
  { key: 'mirror',         re: /\b(side\s+mirror|wing\s+mirror|door\s+mirror|rearview\s+mirror|mirror)\b/i, min: 0.35, max: 2.0 },
  { key: 'door_panel',     re: /\b(door\s+panel|door\s+trim|door\s+card|trim\s+panel|pillar\s+trim)\b/i, min: 0.3, max: 2.0 },
  { key: 'door_shell',     re: /\b(door\s+shell|door\s+assembly|complete\s+door)\b/i, min: 1.5, max: 5.0 },
  { key: 'bumper_grille',  re: /\b(bumper|grille|grill)\b/i, min: 0.5, max: 4.0 },
  { key: 'wheel_tire',     re: /\b(wheel|rim|tire)\b/i, min: 0.25, max: 2.0 },
  { key: 'oil_cooler',     re: /\b(oil\s+cooler|transmission\s+cooler)\b/i, min: 0.75, max: 3.5 },
  { key: 'hitch',          re: /\b(trailer\s+hitch|tow\s+hitch|receiver\s+hitch)\b/i, min: 0.75, max: 3.0 }
];

// R15 — Sided / Corner Part Requirements
const SIDED_PART_TYPES = [
  { key: 'side_mirror', re: /\b(side\s+(?:view\s+)?mirror|door\s+mirror|wing\s+mirror|outside\s+mirror|exterior\s+mirror|power\s+mirror|tow\s+mirror|mirror\s+assembly)\b/i, excludeRe: /\b(rear\s*view|interior\s+mirror|vanity)\b/i, needs: 'lr' },
  { key: 'door_panel',  re: /\b(door\s+panel|door\s+trim|door\s+card|door\s+shell|door\s+assembly|window\s+regulator)\b/i, excludeRe: /\b(tailgate|liftgate|hatch|fuel\s+door)\b/i, needs: 'lr' },
  { key: 'lamp',        re: /\b(headlight|headlamp|taillight|tail\s+light|tail\s+lamp|fog\s+light|corner\s+light)\b/i, excludeRe: /\b(third\s+brake|3rd\s+brake|high\s+mount|center|dome|map|pair|set)\b/i, needs: 'lr' },
  { key: 'fender',      re: /\b(fender|quarter\s+panel|fender\s+flare)\b/i, excludeRe: /\b(set|pair)\b/i, needs: 'lr' },
  { key: 'brake',       re: /\b(brake\s+caliper|brake\s+assembly|brake\s+backing|spindle|knuckle|control\s+arm|strut\s+assembly|cv\s+axle)\b/i, excludeRe: /\b(master\s+cylinder|booster|abs\s+pump|pair|set|both|all\s+four)\b/i, needs: 'lr' },
  { key: 'wheel',       re: /\b(wheel\s+hub|wheel\s+bearing|hub\s+assembly)\b/i, excludeRe: /\b(set|pair|steering\s+wheel|flywheel)\b/i, needs: 'fr_or_lr' }
];

const LR_SIDE_RE = /\b(left|right|lh|rh|driver|passenger|drivers|passengers|l\/h|r\/h|front\s+left|front\s+right|rear\s+left|rear\s+right|fl|fr|rl|rr)\b/i;
const FR_SIDE_RE = /\b(front|rear|upper|lower)\b/i;

/* ==================== ISO 3779 VIN CHECK DIGIT & YEAR DECODER (R16) ==================== */
const VIN_TRANSLITERATION = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8,
  J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
  '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9
};
const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
const VIN_YEAR_MAP = {
  Y: [2000], '1': [2001], '2': [2002], '3': [2003], '4': [2004], '5': [2005],
  '6': [2006], '7': [2007], '8': [2008], '9': [2009], A: [2010], B: [2011],
  C: [2012], D: [2013], E: [2014], F: [2015], G: [2016], H: [2017],
  J: [2018], K: [2019], L: [2020], M: [2021], N: [2022], P: [2023],
  R: [2024], S: [2025], T: [2026]
};

function validateVinCheckDigit(vinRaw) {
  const vin = String(vinRaw || '').trim().toUpperCase();
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) {
    return { valid: false, reason: `VIN "${vin || '(blank)'}" is not a valid 17-character alphanumeric VIN.` };
  }
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const val = VIN_TRANSLITERATION[vin[i]];
    if (val === undefined) return { valid: false, reason: `VIN contains invalid character "${vin[i]}".` };
    sum += val * VIN_WEIGHTS[i];
  }
  const rem = sum % 11;
  const expected = rem === 10 ? 'X' : String(rem);
  if (vin[8] !== expected) {
    return { valid: false, expected, actual: vin[8], reason: `VIN check digit failed (9th char "${vin[8]}", expected "${expected}").` };
  }
  const decodedYears = VIN_YEAR_MAP[vin[9]] || [];
  return { valid: true, vin, decoded_years: decodedYears };
}

/* ==================== HELPER UTILITIES (INTAKE + NORMALIZATION + R31 PHOTO HASH) ==================== */

function safeParseArray(val) {
  if (Array.isArray(val)) return val;
  if (!val) return [];
  try {
    const p = JSON.parse(String(val));
    return Array.isArray(p) ? p : [];
  } catch (_) {
    return [];
  }
}

const PHOTO_MD5_CACHE = new Map();

function computePhotoFingerprints(item = {}, uploadsDir = '', photoProbeMap = null) {
  const fps = new Set();
  const photos = safeParseArray(item.photos || item.photos_json);
  for (const raw of photos) {
    const u = String(raw || '').trim();
    if (!u || /\.ref2\.|\.qr\.png|stock[-_]?ref/i.test(u)) continue;
    // Normalized URL key (strip query string)
    const normUrl = u.split('?')[0].toLowerCase();
    fps.add(`url:${normUrl}`);
    // Cached remote probe MD5 (Shopify CDN / remote HTTPS images)
    if (photoProbeMap && typeof photoProbeMap.get === 'function') {
      const probe = photoProbeMap.get(u);
      if (probe?.md5_hash) fps.add(`md5:${String(probe.md5_hash).trim().toLowerCase()}`);
    }
    if (uploadsDir) {
      let fullPath = '';
      if (u.startsWith('/uploads/')) {
        fullPath = path.join(uploadsDir, path.basename(u.split('?')[0]));
      } else if (u.startsWith('/review-thumbs/')) {
        fullPath = path.join(path.resolve(uploadsDir, '..', 'public', 'review-thumbs'), path.basename(u.split('?')[0]));
      }
      if (fullPath && fs.existsSync(fullPath)) {
        try {
          const stat = fs.statSync(fullPath);
          const cacheKey = `${fullPath}:${stat.size}:${stat.mtimeMs}`;
          let md5 = PHOTO_MD5_CACHE.get(cacheKey);
          if (!md5) {
            md5 = crypto.createHash('md5').update(fs.readFileSync(fullPath)).digest('hex');
            PHOTO_MD5_CACHE.set(cacheKey, md5);
          }
          fps.add(`md5:${md5}`);
        } catch (_) {}
      }
    }
  }
  // Support explicit photo_md5 / photo_hashes metadata from OMNI-MASTER intake
  if (item.photo_md5) fps.add(`md5:${String(item.photo_md5).trim().toLowerCase()}`);
  for (const h of safeParseArray(item.photo_hashes)) {
    const clean = String(h || '').trim().toLowerCase();
    if (clean) fps.add(`md5:${clean}`);
  }
  return fps;
}

function extractPhotoDHashes(item = {}, photoProbeMap = null) {
  const out = [];
  if (!photoProbeMap || typeof photoProbeMap.get !== 'function') return out;
  const photos = safeParseArray(item.photos || item.photos_json);
  for (const raw of photos) {
    const u = String(raw || '').trim();
    if (!u || /\.ref2\.|\.qr\.png|stock[-_]?ref/i.test(u)) continue;
    const probe = photoProbeMap.get(u);
    if (probe?.dhash && String(probe.dhash).length === 16) {
      out.push(String(probe.dhash).toLowerCase());
    }
  }
  return out;
}

function normalizePartFunctionKey(title = '', category = '') {
  const titleLower = String(title || '').toLowerCase();
  // Match strictly against title first (so broad category like "Windshield & Wipers" never lumps windshield glass with wiper motor/arms/washer bottle!)
  const patterns = [
    ['windshield_glass', /\b(windshield(?:\s+glass)?)\b/i],
    ['wiper_motor', /\b(wiper\s+motor|wiper\s+linkage)\b/i],
    ['wiper_arm', /\b(wiper\s+arms?)\b/i],
    ['washer_bottle', /\b(washer\s+(?:bottle|reservoir|tank|pump))\b/i],
    ['engine_assembly', /\b(engine\s+assembly|long\s+block|short\s+block|3ur-?fbe|4\.7l.*engine)\b/i],
    ['transmission', /\b(transmission|transaxle)\b/i],
    ['transfer_case', /\b(transfer\s+case)\b/i],
    ['radiator_support', /\b(radiator\s+support|core\s+support)\b/i],
    ['radiator', /\b(radiator)\b/i],
    ['condenser', /\b(condenser)\b/i],
    ['intake_air_box', /\b(intake\s+box|air\s+intake\s+box|air\s+filter\s+(?:box|housing)|air\s+cleaner\s+housing)\b/i],
    ['muffler', /\b(muffler|exhaust\s+muffler)\b/i],
    ['accelerator_pedal', /\b(accelerator\s+pedal|gas\s+pedal)\b/i],
    ['shifter', /\b(column\s+shifter|gear\s+shifter|shift\s+lever|shifter\s+assembly|shifter)\b/i],
    ['radio_head_unit', /\b(radio|head\s+unit|stereo|cd\s+player|audio\s+receiver)\b/i],
    ['side_mirror', /\b(side\s+(?:view\s+)?mirror|door\s+mirror|wing\s+mirror|outside\s+mirror|power\s+mirror|tow\s+mirror|mirror)\b/i],
    ['abs_pump', /\b(abs\s+pump|abs\s+module|abs\s+actuator|anti-?lock)\b/i],
    ['bcm', /\b(bcm|body\s+control\s+module)\b/i],
    ['ecm', /\b(ecm|ecu|pcm|engine\s+control\s+module|engine\s+computer)\b/i],
    ['cluster', /\b(instrument\s+cluster|speedometer|gauge\s+cluster)\b/i],
    ['driveshaft', /\b(driveshaft|drive\s+shaft)\b/i],
    ['control_arm', /\b(control\s+arm)\b/i],
    ['door_panel', /\b(door\s+panel|door\s+trim|door\s+card)\b/i],
    ['trim_panel', /\b(trim\s+panel|pillar\s+trim|b-?pillar\s+trim|kick\s+panel|interior\s+trim)\b/i],
    ['brake_caliper', /\b(brake\s+caliper|brake\s+assembly|brake\s+rotor)\b/i],
    ['headlight', /\b(headlight|headlamp)\b/i],
    ['taillight', /\b(taillight|tail\s+light|tail\s+lamp)\b/i],
    ['alternator', /\b(alternator)\b/i],
    ['starter', /\b(starter)\b/i],
    ['fuse_box', /\b(fuse\s+box|tipm|junction\s+block)\b/i],
    ['heater_box', /\b(heater\s+box|hvac\s+box)\b/i],
    ['trailer_hitch', /\b(trailer\s+hitch|tow\s+hitch|receiver\s+hitch)\b/i]
  ];
  let base = '';
  for (const [key, re] of patterns) {
    if (re.test(titleLower)) { base = key; break; }
  }
  if (!base) {
    base = titleLower
      .replace(/\b(19[89]\d|20[0-2]\d|toyota|honda|dodge|fiat|tundra|4runner|rav4|cr-?v|dakota|500|oem|used|genuine|factory|tested|working|assembly|core)\b/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .slice(0, 3)
      .join('_');
  }
  if (!base) return '';
  // Preserve side/position so Front Left vs Front Right (or Left Mirror vs Right Mirror) aren't falsely flagged as duplicates
  const sideTags = [];
  if (/\b(front|frt)\b/i.test(titleLower)) sideTags.push('front');
  else if (/\b(rear|rr)\b/i.test(titleLower)) sideTags.push('rear');
  if (/\b(left|lh|driver)\b/i.test(titleLower)) sideTags.push('left');
  else if (/\b(right|rh|passenger)\b/i.test(titleLower)) sideTags.push('right');
  return [base, ...sideTags].join(':');
}

function buildSafeShortTitle(rawTitle, maxLen = 70) {
  let s = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  const replacements = [
    [/\bGenuine\s+Factory\s+OEM\b/gi, 'OEM'],
    [/\bFactory\s+OEM\b/gi, 'OEM'],
    [/\bTested\s+Working\b/gi, ''],
    [/\bAssembly\b/gi, 'Assy'],
    [/\bPassenger\s+Side\b/gi, 'RH'],
    [/\bDriver\s+Side\b/gi, 'LH'],
    [/\bFront\s+Right\b/gi, 'FR'],
    [/\bFront\s+Left\b/gi, 'FL'],
    [/\bRear\s+Right\b/gi, 'RR'],
    [/\bRear\s+Left\b/gi, 'RL'],
    [/\bCylinder\b/gi, 'Cyl'],
    [/\bAutomatic\b/gi, 'Auto'],
    [/\bTransmission\b/gi, 'Trans'],
    [/\bComplete\b/gi, ''],
    [/\bOriginal\b/gi, '']
  ];
  for (const [re, rep] of replacements) {
    if (s.length <= maxLen) break;
    s = s.replace(re, rep).replace(/\s+/g, ' ').trim();
  }
  if (s.length <= maxLen) return s;
  // Trim cleanly at word boundary (never mid-word or trailing connector)
  const words = s.split(' ');
  let out = '';
  for (const w of words) {
    const next = out ? `${out} ${w}` : w;
    if (next.length > maxLen) break;
    out = next;
  }
  out = out.replace(/[\s\-–/|&,]+$/g, '').replace(/\b(w\/|with|for|and|of|in|on|to|the|a|an)$/i, '').trim();
  return out || s.slice(0, maxLen).trim();
}

function buildSingleSourceDescriptionSpecs(item = {}) {
  const w = Number(item.weight_lbs || 0);
  const l = Number(item.length_in || 0);
  const wi = Number(item.width_in || 0);
  const h = Number(item.height_in || 0);
  const isLocal = String(item.shipping_class || '') === 'local_pickup_only' || w >= 70;
  const shipLabel = isLocal
    ? 'Local Pickup Only (University Place, WA 98467)'
    : 'Calculated Parcel Shipping (+$10.00 handling, 3-day prep) or Free 98467 Pickup';
  return `Packed Weight & Dimensions: ${w > 0 ? `${w} lbs` : 'TBD'} • ${l > 0 && wi > 0 && h > 0 ? `${l} x ${wi} x ${h} in` : 'Dims TBD'} | Shipping: ${shipLabel}.`;
}

function syncDescriptionWeightDimsFromFields(description = '', item = {}) {
  const specLine = buildSingleSourceDescriptionSpecs(item);
  let text = String(description || '').trim();
  // Replace any stale packed weight/dims/shipping boilerplate line with canonical single-source line
  const lineRe = /Packed\s+Weight\s*(?:&|and)\s*Dimensions\s*:[^\n]*/gi;
  if (lineRe.test(text)) {
    text = text.replace(lineRe, specLine);
  } else {
    text = text ? `${text}\n\n${specLine}` : specLine;
  }
  // Also harmonize conflicting inline shipping phrases when Local Pickup Only
  const isLocal = String(item.shipping_class || '') === 'local_pickup_only' || Number(item.weight_lbs || 0) >= 70;
  if (isLocal) {
    text = text.replace(/Calculated\s+Parcel\s+Shipping/gi, 'Local Pickup Only (University Place, WA 98467)');
  }
  return ensureAspcaDonationClause(text);
}

/* ==================== R4 MPN FORMAT CHECKER ==================== */
function validateMpnFormat(mpnRaw, makeRaw = '') {
  const mpn = String(mpnRaw || '').trim();
  if (!mpn) return { ok: true, explicitNoOem: false };
  if (/^(no\s*oem(\s*number)?|none|unstamped|n\/a|does\s+not\s+apply)$/i.test(mpn)) {
    return { ok: true, explicitNoOem: true };
  }
  // R3 synthetic check is handled separately, don't double-fire R4 on synthetic OEM-YYYYMAKE-...
  if (/^OEM-\d{4}[A-Z0-9]+-/i.test(mpn)) {
    return { ok: true, synthetic: true };
  }
  // Reject OBD-II Diagnostic Trouble Codes (e.g., P0699, P2082, P1520, B1234, C0200, U0100)
  if (/^[PBCU][0-3]\d{3}$/i.test(mpn)) {
    return { ok: false, reason: `"${mpn}" is an OBD-II diagnostic trouble code, not an OEM part number.` };
  }
  // Reject suspiciously truncated stubs (e.g. "43430-0", "20720", "PNLJ1")
  const alnum = mpn.replace(/[^A-Z0-9]/gi, '');
  if (alnum.length < 6) {
    return { ok: false, reason: `MPN "${mpn}" is too short/truncated (${alnum.length} chars).` };
  }
  if (/^\d{5}-\d{1,3}$/.test(mpn)) {
    return { ok: false, reason: `MPN "${mpn}" appears truncated after hyphen (expected 5 chars after dash).` };
  }
  if (/^[A-Z0-9]{1,3}\s+[A-Z]\s+\d{4,6}$/i.test(mpn)) {
    return { ok: false, reason: `MPN "${mpn}" has garbled/spaced OCR formatting.` };
  }

  const make = String(makeRaw || '').toLowerCase();
  if (make.includes('toyota') || make.includes('lexus') || make.includes('scion')) {
    // Toyota real formats: 5-5 (e.g. 37110-0C020, 81110-0C051, 89661-0C890), 10-char solid (190000S030), or Denso/Aisin/Koito OEM supplier stamps (e.g. 104210-4920, 27060-0S020)
    const toyotaOk =
      /^\d{5}-[A-Z0-9]{5}(?:-[A-Z0-9]{2})?$/i.test(mpn) ||
      /^\d{5}[A-Z0-9]{5}$/i.test(mpn) ||
      /^\d{6}-\d{4}$/.test(mpn) ||
      /^[A-Z0-9]{2,4}-\d{4,6}[A-Z0-9]?$/i.test(mpn);
    if (!toyotaOk) {
      return { ok: false, reason: `MPN "${mpn}" does not match Toyota/OEM format (expected e.g. 37110-0C020 or 10-char Toyota/Denso stamp).` };
    }
  } else if (make.includes('honda') || make.includes('acura')) {
    // Honda real formats: 5-3-3 (e.g. 37820-PPA-A53, 31100-RAA-A01) or 11-12 char solid
    const hondaOk =
      /^[0-9A-Z]{5}-[A-Z0-9]{3}-[A-Z0-9]{3,4}$/i.test(mpn) ||
      /^[0-9A-Z]{10,13}$/i.test(mpn);
    if (!hondaOk) {
      return { ok: false, reason: `MPN "${mpn}" does not match Honda OEM format (expected e.g. 37820-PPA-A53).` };
    }
  } else if (make.includes('dodge') || make.includes('chrysler') || make.includes('ram') || make.includes('jeep') || make.includes('fiat')) {
    // Mopar/FCA/Fiat real formats: 8-10 alnum (53021800AB, 56040536AD, P05187915AD, 68073215AA, 51850954, 04892339AA) or 5+5 spaced
    const moparOk =
      /^(?:P?0?\d{7,9}[A-Z]{0,2}|\d{5}\s+\d{5}[A-Z]{0,2}|[A-Z0-9]{8,12})$/i.test(mpn);
    if (!moparOk) {
      return { ok: false, reason: `MPN "${mpn}" does not match Chrysler/Mopar/Fiat format (expected e.g. 53021800AB or P05187915AD).` };
    }
  }
  return { ok: true };
}

/* ==================== CORE 22-RULE EVALUATOR ==================== */
function evaluateUniversalRules(item = {}, ctx = {}) {
  const failures = [];
  const add = (ruleId, detail) => {
    const spec = RULES_BY_ID[ruleId];
    if (!spec) return;
    failures.push({
      rule_id: spec.id,
      name: spec.name,
      severity: spec.severity,
      enforce: spec.enforce,
      field: spec.field,
      detail: String(detail || spec.name),
      fix: spec.fix
    });
  };

  const title = String(item.title || '').trim();
  const category = String(item.category || '').trim();
  const brand = String(item.brand || '').trim();
  const condGrade = String(item.condition_grade || 'used_tested_oem').trim().toLowerCase();
  const mpn = String(item.oem_part_number || '').trim();
  const hollander = String(item.hollander_number || item.interchange_number || '').trim();
  const engine = String(item.fitment_engine || '').trim();
  const vin = String(item.verified_vin || item.donor_vin || '').trim().toUpperCase();
  const fitYears = String(item.fitment_years || item.donor_year || '').trim();
  const fitMake = String(item.fitment_make || item.donor_make || '').trim();
  const fitModel = String(item.fitment_model || item.donor_model || '').trim();
  const desc = String(item.description || '').trim();
  const defect = String(item.defect_disclosure || '').trim();
  const bayDisclaimer = String(item.bay_install_disclaimer || '').trim();
  const fitNotes = String(item.fitment_notes || '').trim();
  const placement = String(item.placement_on_vehicle || '').trim();
  const weight = Number(item.weight_lbs || 0);
  const lengthIn = Number(item.length_in || 0);
  const widthIn = Number(item.width_in || 0);
  const heightIn = Number(item.height_in || 0);
  const shippingClass = String(item.shipping_class || '').trim();
  const laborHours = Number(item.install_labor_hours ?? item.labor_hours ?? 0);
  const qty = Number(item.quantity ?? 1);
  const photos = safeParseArray(item.photos || item.photos_json);
  const cleanPhotos = photos.filter((u) => u && !/\.qr\.png(\?|$)/i.test(String(u)));
  const realPhotos = cleanPhotos.filter((u) => !/\.ref2\.(jpe?g|png|webp)(\?|$)/i.test(String(u)));
  const stockRefPhotos = cleanPhotos.filter((u) => /\.ref2\.(jpe?g|png|webp)(\?|$)/i.test(String(u)));
  const combinedText = `${title} ${desc} ${defect} ${fitNotes}`;

  // R1 — Hollander / Interchange # blank (BLOCK)
  if (!hollander) {
    add('R1', 'Hollander / Interchange # is blank (triggers Car-Part.com warning).');
  }

  // R2 — Engine field blank (BLOCK)
  if (!engine) {
    add('R2', 'Engine field (fitment_engine) is blank; fill from donor VIN decode.');
  }

  // R3 — Synthetic / internal MPN published as OEM number (BLOCK)
  if (/^OEM-\d{4}[A-Z0-9]+-/i.test(mpn) || /^ALD-/i.test(mpn)) {
    add('R3', `Synthetic/internal MPN "${mpn}" is published in OEM Part # field.`);
  } else if (ctx.mode === 'intake' && !mpn && !item.no_oem_number) {
    add('R3', 'OEM Part # is blank at intake without explicit "no OEM number" flag.');
  }

  // R4 — Garbled or truncated MPN (BLOCK)
  if (mpn) {
    const mpnCheck = validateMpnFormat(mpn, fitMake || brand);
    if (!mpnCheck.ok) {
      add('R4', mpnCheck.reason);
    }
  }

  // R5 — Description weight / dims / shipping contradict listing fields (BLOCK)
  if (desc) {
    const r5Mismatches = [];
    const weightMatches = [...desc.matchAll(/(?:packed\s+weight|shipping\s+weight|weight)[^.\n]{0,30}?(\d+(?:\.\d+)?)\s*(?:lbs?|pounds?)\b/gi)];
    for (const m of weightMatches) {
      const descW = Number(m[1]);
      if (weight > 0 && Number.isFinite(descW) && Math.abs(descW - weight) > Math.max(2, weight * 0.15)) {
        r5Mismatches.push(`description says ${descW} lb vs listing ${weight} lb`);
        break;
      }
    }
    const dimMatches = [...desc.matchAll(/(\d{1,3}(?:\.\d+)?)\s*[x×]\s*(\d{1,3}(?:\.\d+)?)\s*[x×]\s*(\d{1,3}(?:\.\d+)?)\s*(?:in|inch|inches|")?/gi)];
    for (const m of dimMatches) {
      const dl = Number(m[1]), dw = Number(m[2]), dh = Number(m[3]);
      if (lengthIn > 0 && widthIn > 0 && heightIn > 0) {
        const sortedDesc = [dl, dw, dh].sort((a, b) => a - b);
        const sortedItem = [lengthIn, widthIn, heightIn].sort((a, b) => a - b);
        const diff = Math.max(
          Math.abs(sortedDesc[0] - sortedItem[0]),
          Math.abs(sortedDesc[1] - sortedItem[1]),
          Math.abs(sortedDesc[2] - sortedItem[2])
        );
        if (diff > 2) {
          r5Mismatches.push(`description dims ${dl}x${dw}x${dh}" vs listing ${lengthIn}x${widthIn}x${heightIn}"`);
          break;
        }
      }
    }
    const isLocalListing = shippingClass === 'local_pickup_only' || weight >= 70;
    if (isLocalListing && /\bcalculated\s+parcel\s+shipping\b/i.test(desc)) {
      r5Mismatches.push('description says "Calculated Parcel Shipping" but listing is Local Pickup Only');
    } else if (!isLocalListing && weight > 0 && /\blocal\s+pickup\s+only\b/i.test(desc) && !/or\s+free\s+98467\s+pickup|pickup\s+available/i.test(desc)) {
      r5Mismatches.push('description says "Local Pickup Only" but listing is Parcel Shippable');
    }
    if (r5Mismatches.length > 0) {
      add('R5', `Description contradicts listing fields: ${r5Mismatches.join('; ')}.`);
    }
  }

  // Resolve cached Gemini Vision photo audit (if available via ctx.visionAudit or ctx.visionAuditBySku)
  const skuUpperForAudit = String(item.sku || '').trim().toUpperCase();
  const visionAudit =
    (ctx.visionAudit && typeof ctx.visionAudit === 'object' ? ctx.visionAudit : null) ||
    (ctx.visionAuditBySku && typeof ctx.visionAuditBySku.get === 'function' && skuUpperForAudit
      ? ctx.visionAuditBySku.get(skuUpperForAudit) || null
      : null);
  const visionFrameType = String(visionAudit?.photo_frame_type || '').trim().toLowerCase();
  const visionPieceCount = Number(visionAudit?.photo_piece_count || 0);
  const visionDefects = Array.isArray(visionAudit?.visible_defects)
    ? visionAudit.visible_defects.map((d) => String(d || '').trim()).filter(Boolean)
    : [];

  // R6 — Photo shows part still mounted on donor (in situ), not removed (FIX)
  const frameType = String(item.photo_frame_type || visionFrameType || '').toLowerCase();
  const inSituHint =
    ['wide_vehicle_overview', 'engine_bay_overview', 'in_situ', 'multi_part_pile'].includes(frameType) ||
    ['wide_vehicle_overview', 'engine_bay_overview', 'in_situ', 'multi_part_pile'].includes(visionFrameType) ||
    /\b(still\s+mounted\s+on\s+donor|still\s+installed\s+on\s+vehicle|in\s+situ\s+photo|photographed\s+in\s+vehicle|still\s+on\s+truck)\b/i.test(`${desc} ${fitNotes} ${defect}`);
  if (inSituHint) {
    add('R6', visionFrameType && ['wide_vehicle_overview', 'engine_bay_overview', 'in_situ', 'multi_part_pile'].includes(visionFrameType)
      ? `Vision audit classified Photo 1 as "${visionFrameType}" (part still mounted/in situ instead of isolated removed-part photo).`
      : 'Photo appears to show part still mounted on donor (in situ) instead of an isolated removed-part photo.');
  }

  // R7 — Photo shows wrong part, or photo is broken/missing (BLOCK)
  const r7Issues = [];
  if (realPhotos.length === 0) {
    r7Issues.push('No actual removed-part photo attached');
  }
  if (/\b(not\s+present\s+in\s+the\s+photo|missing\s+from\s+(?:the\s+)?donor|whole[- ]vehicle\s+shot|shows\s+only\s+(?:a\s+)?(?:tag|label|id\s+label))\b/i.test(`${desc} ${defect} ${fitNotes}`)) {
    r7Issues.push('Description/notes indicate photo does not show the actual part being sold');
  }
  if (visionAudit) {
    if (visionAudit.photo_matches_title === false) {
      r7Issues.push(`Vision audit: Photo 1 does not match title${visionAudit.wrong_part_reason ? ` (${visionAudit.wrong_part_reason})` : ''}`);
    } else if (visionFrameType === 'label_only' || visionFrameType === 'non_part_reference') {
      r7Issues.push(`Vision audit: Photo 1 classified as "${visionFrameType}" rather than the sellable part`);
    }
  }
  if (ctx.uploadsDir && realPhotos.length > 0) {
    for (const u of realPhotos) {
      const s = String(u || '').trim();
      if (s.startsWith('/uploads/')) {
        const rel = s.slice('/uploads/'.length).split('?')[0];
        const full = path.join(ctx.uploadsDir, rel);
        if (!fs.existsSync(full)) {
          r7Issues.push(`Broken local upload image: ${s}`);
          break;
        }
      } else if (s.startsWith('/review-thumbs/')) {
        const rel = s.slice('/review-thumbs/'.length).split('?')[0];
        const full = path.join(path.resolve(ctx.uploadsDir, '..', 'public', 'review-thumbs'), rel);
        if (!fs.existsSync(full)) {
          r7Issues.push(`Broken review thumbnail image: ${s}`);
          break;
        }
      } else if (!/^https?:\/\//i.test(s) && !s.startsWith('/assets/') && !s.startsWith('data:image/')) {
        r7Issues.push(`Invalid photo URL: ${s}`);
        break;
      }
    }
  }
  if (ctx.brokenPhotoUrls) {
    const brokenHit = realPhotos.find((u) => ctx.brokenPhotoUrls.has(String(u)));
    if (brokenHit) {
      const probeDetail = ctx.photoProbeMap && typeof ctx.photoProbeMap.get === 'function'
        ? ctx.photoProbeMap.get(String(brokenHit))
        : null;
      const reasonTag = probeDetail?.error_message || (probeDetail?.http_status ? `HTTP ${probeDetail.http_status}` : 'HTTP error');
      r7Issues.push(`Remote product photo URL failed probe (${reasonTag}): ${String(brokenHit).slice(0, 90)}`);
    }
  }
  if (r7Issues.length > 0) {
    add('R7', r7Issues.join('; ') + '.');
  }

  // R8 — Wrong category (FIX)
  for (const rule of PART_TYPE_CATEGORY_MAP) {
    if (rule.partRe.test(title)) {
      if (category && (rule.forbidCatRe.test(category) || !rule.allowedCatRe.test(category))) {
        add('R8', `Category "${category}" does not match part type (${rule.expectedCat}).`);
      }
      break;
    }
  }

  // R9 — Wrong material / finish claim (FIX)
  const matHay = `${item.material || ''} ${desc}`;
  for (const mc of MATERIAL_CONTRADICTIONS) {
    if (mc.partRe.test(title) && mc.badMaterialRe.test(matHay)) {
      add('R9', mc.reason);
      break;
    }
  }

  // R10 — Title over 70 chars or truncated mid-word/phrase (FIX)
  const r10Issues = [];
  if (title.length > 70) {
    r10Issues.push(`Title is ${title.length} chars (> 70 cap)`);
  }
  if (title && (/[,\-\/&(]$/.test(title) || /\b(w\/|with|for|and|of|from|the|in|on|assembl|transmiss|alternat|compres|radiat|headl|taill)$/i.test(title))) {
    r10Issues.push(`Title appears truncated mid-word/phrase ("...${title.slice(-20)}")`);
  }
  if (r10Issues.length > 0) {
    add('R10', r10Issues.join('; ') + '.');
  }

  // R11 — Duplicate / overlapping listings (same donor VIN + same normalized part function) (FIX — strengthened v1.2)
  if (Array.isArray(ctx.allItems) && vin) {
    const fnKey = normalizePartFunctionKey(title, category);
    if (fnKey) {
      const dupes = ctx.allItems.filter((other) => {
        if (!other || String(other.sku || '') === String(item.sku || '')) return false;
        if (String(other.status || '').toLowerCase() !== 'active') return false;
        const otherVin = String(other.verified_vin || other.donor_vin || '').trim().toUpperCase();
        if (otherVin !== vin) return false;
        return normalizePartFunctionKey(other.title, other.category) === fnKey;
      });
      if (dupes.length > 0) {
        add('R11', `Duplicate cluster (${dupes.length + 1}x) for donor ${vin} (${fnKey}): overlaps with ${dupes.slice(0, 4).map((d) => d.sku).join(', ')}.`);
      }
    }
  }

  // R12 — Damaged part listed as "Tested Working" (FIX)
  const defectEvidenceRe = /\b(bent\s+(?:fin|fins|bracket|tab|frame|arm|shaft|flange)|cracked(?:\s+fan\s+shroud|\s+shroud|\s+lens|\s+housing)?|chipped(?:\s+fan\s+blade|\s+blade)?|broken[- ]?off(?:\s+cowl(?:\s+section)?)?|broken\s+(?:tab|clip|mount|lens|housing|cowl)|damaged|torn|ripped\s+boot|missing\s+boot|heavy\s+rust|severe\s+rust|missing\s+end\s+cap|fibrous\s+repair(?:\s+material)?|repair\s+material|debris|leaking|seized|knocking|non[- ]?running|needs\s+rebuild|worn\s+tires|cut\s+wire|cut\s+wiring)\b/i;
  const visionDefectText = visionDefects.join(', ');
  const descHasDefect = defectEvidenceRe.test(`${desc} ${defect} ${visionDefectText}`);
  if (descHasDefect && condGrade === 'used_tested_oem') {
    const m = `${desc} ${defect} ${visionDefectText}`.match(defectEvidenceRe);
    add('R12', `Disclosed/visible defect ("${m ? m[0] : 'damage'}") contradicts Condition Grade = Tested Working OEM.`);
  }

  // R13 — Labor hours outside sane range for part type + v1.2 implausible template labor detection (FIX)
  const hasLaborOverride = Boolean(String(item.labor_override_reason || '').trim() || /labor\s+override:/i.test(String(item.review_notes || '')));
  if (laborHours > 0 && !hasLaborOverride) {
    let r13Flagged = false;
    for (const lr of PART_TYPE_LABOR_RANGES) {
      if (lr.re.test(title)) {
        if (laborHours < lr.min || laborHours > lr.max) {
          add('R13', `Book labor ${laborHours}h is outside sane range [${lr.min}h–${lr.max}h] for ${lr.key.replace(/_/g, ' ')}.`);
          r13Flagged = true;
        }
        break;
      }
    }
    // Strengthened v1.2: catch implausible high template labor defaults (e.g. 15.5h / 7.5h / 6.2h) stamped on unrelated cheap/non-powertrain parts
    const isMajorPowertrain = /\b(engine\s+assembly|long\s+block|short\s+block|complete\s+engine|transmission\s+assembly|transaxle|automatic\s+transmission|manual\s+transmission|differential|transfer\s+case)\b/i.test(title);
    if (!r13Flagged && !isMajorPowertrain && (laborHours >= 10 || (Number(item.price_we_pull || 0) > 0 && Number(item.price_we_pull || 0) <= 150 && laborHours >= 6.0))) {
      add('R13', `Implausible template labor default (${laborHours}h) on non-powertrain / $${Number(item.price_we_pull || 0).toFixed(0)} part.`);
      r13Flagged = true;
    }
    if (!r13Flagged && !isMajorPowertrain && laborHours >= 6.0 && Array.isArray(ctx.allItems) && ctx.allItems.length >= 3) {
      const sameHrsUnrelated = ctx.allItems.filter((other) => {
        if (!other || String(other.sku || '') === String(item.sku || '')) return false;
        const oh = Number(other.install_labor_hours || other.labor_hours || 0);
        if (Math.abs(oh - laborHours) > 0.05) return false;
        return normalizePartFunctionKey(other.title, other.category) !== normalizePartFunctionKey(title, category);
      });
      if (sameHrsUnrelated.length >= 2) {
        add('R13', `Identical high labor (${laborHours}h) stamped across ${sameHrsUnrelated.length + 1} unrelated part types — template default, not a real book-time estimate.`);
      }
    }
  }

  // R14 — Aftermarket part labeled / graded as OEM (BLOCK)
  const aftermarketSignal = /\b(aftermarket|punisher|skull\s+emblem|kenwood|pioneer|alpine|jvc|sony\s+xav|boss\s+audio|double[- ]?din\s+aftermarket|aftermarket\s+head\s+unit|aftermarket\s+grille|custom\s+grille)\b/i.test(`${title} ${desc} ${defect} ${brand}`);
  const claimsOem = /\boem\b/i.test(title) || /\boem\b|toyota|honda|dodge|fiat/i.test(brand) || condGrade === 'used_tested_oem' || condGrade === 'new_oem';
  if (aftermarketSignal && claimsOem && !/^aftermarket$/i.test(brand)) {
    add('R14', 'Aftermarket component/unit is titled, branded, or graded as OEM.');
  }

  // R15 — Side / corner missing (left/right, front/rear) (FIX)
  for (const sp of SIDED_PART_TYPES) {
    if (sp.re.test(title) && (!sp.excludeRe || !sp.excludeRe.test(title))) {
      const sideHay = `${title} ${placement}`;
      if (sp.needs === 'lr' && !LR_SIDE_RE.test(sideHay)) {
        add('R15', `Sided part (${sp.key.replace(/_/g, ' ')}) is missing Left/Right (Driver/Passenger) side in title.`);
      } else if (sp.needs === 'fr_or_lr' && !LR_SIDE_RE.test(sideHay) && !FR_SIDE_RE.test(sideHay)) {
        add('R15', `Corner part (${sp.key.replace(/_/g, ' ')}) is missing corner/position (Front/Rear/Left/Right) in title.`);
      }
      break;
    }
  }

  // R16 — Donor VIN fails check digit or decodes to wrong vehicle (BLOCK)
  const vinCheck = validateVinCheckDigit(vin);
  if (!vinCheck.valid) {
    add('R16', vinCheck.reason);
  } else {
    const allowCheck = isAllowedActiveDonorVehicle({ vin, year: fitYears, make: fitMake, model: fitModel });
    if (!allowCheck.allowed) {
      add('R16', `Donor VIN ${vin} is outside verified active donor allowlist: ${allowCheck.reason}`);
    } else if (vinCheck.decoded_years.length > 0 && fitYears) {
      const listedYears = [...fitYears.matchAll(/\b(19[89]\d|20[0-2]\d)\b/g)].map((m) => Number(m[1]));
      const vinYr = vinCheck.decoded_years[0];
      // Allow ±1 yr for 2012/2013 4Runner & 2005/2006 CR-V split build years
      if (listedYears.length > 0 && !listedYears.some((y) => Math.abs(y - vinYr) <= 1)) {
        add('R16', `Donor VIN ${vin} decodes to model year ${vinYr}, conflicting with listing years "${fitYears}".`);
      }
    }
  }

  // R17 — Export / live drift (FIX — evaluated when exportRow snapshot is supplied during sweep/review)
  if (ctx.exportDrift && Array.isArray(ctx.exportDrift) && ctx.exportDrift.length > 0) {
    add('R17', `Export/live drift detected: ${ctx.exportDrift.join('; ')}.`);
  }

  // R18 — Safety hold triggers (HOLD — physical inspection required before ANY sale)
  const safetyReasons = [];
  if (/\b(fuel\s+tank|gas\s+tank)\b/i.test(title) && /\b(cut|diagonal\s+cut|punctur|hole|cracked|leak)\b/i.test(`${desc} ${defect}`)) {
    safetyReasons.push('Cut/compromised fuel tank');
  }
  if (/\b(frame|frame\s+rail|subframe|crossmember|control\s+arm|knuckle|spindle|axle|leaf\s+spring|strut)\b/i.test(title) && /\b(cut|bent|creased|cracked|broken|heavy\s+rust|severe\s+rust|structural\s+rust)\b/i.test(`${desc} ${defect}`)) {
    safetyReasons.push('Bent, cut, cracked, or heavily rusted structural/suspension component');
  }
  if (/\b(trailer\s+hitch|tow\s+hitch|receiver\s+hitch|wiring\s+harness|abs|brake)\b/i.test(title) && /\b(cut\s+wire|cut\s+wiring|severed\s+wire|heavy\s+rust|severe\s+rust)\b/i.test(`${desc} ${defect}`)) {
    safetyReasons.push('Cut wiring or heavy rust on towing/safety/electrical component');
  }
  if (safetyReasons.length > 0) {
    add('R18', `SAFETY HOLD: ${safetyReasons.join('; ')} — physical shop inspection required before any sale.`);
  }

  // R19 — Description template junk (wrong disclaimers / generic text) (FIX)
  const discHay = `${desc} ${bayDisclaimer}`;
  const isBrakeOrSusp = /\b(brake|caliper|rotor|strut|shock|control\s+arm|knuckle|spindle|steering|axle|tie\s+rod|suspension|hub)\b/i.test(`${title} ${category}`);
  if (!isBrakeOrSusp && /\b(brake\s+bleed|wheel\s+alignment)\b/i.test(discHay)) {
    add('R19', 'Description/disclaimer mentions "brake bleed" or "wheel alignment" on a non-brake/non-suspension part.');
  }
  if (/\b6\s*lbs?\s*[•·-]\s*10\s*[x×]\s*8\s*[x×]\s*6\b/i.test(desc) && (weight > 12 || weight < 2)) {
    add('R19', 'Generic template spec "6 lbs • 10 x 8 x 6 in" pasted onto unrelated weight/dimension part.');
  }

  // R20 — "Stock illustration" disclosure mismatch (bidirectional + visual Gemini Vision — strengthened v1.2) (FIX)
  const mentionsStockIllus = /\b(stock\s+(?:\/?\s*reference\s+)?illustration|stock\s+reference\s+(?:photo|image|illustration)|photo\s*2\s*(?:is|shows)?\s*a?\s*stock(?:\/reference)?\s*(?:illustration|photo|image)?)\b/i.test(`${desc} ${fitNotes}`);
  const photo2Url = photos.length >= 2 ? String(photos[1] || '') : '';
  const photo2IsStockByName = /\.ref2\.|stock[-_]?ref/i.test(photo2Url);
  const visionPhoto2Stock = typeof visionAudit?.photo2_is_stock_illustration === 'boolean'
    ? visionAudit.photo2_is_stock_illustration
    : null;
  if (mentionsStockIllus) {
    if (visionPhoto2Stock === false) {
      add('R20', 'Vision audit: Description claims Photo 2 is a stock/reference illustration, but Photo 2 is visually a real photograph.');
    } else if (visionPhoto2Stock === null && (stockRefPhotos.length === 0 || (photo2Url && !photo2IsStockByName))) {
      add('R20', 'Description claims Photo 2 is a stock/reference illustration, but Photo 2 is a real photo (or no .ref2. stock illustration is attached).');
    }
  } else if (visionPhoto2Stock === true) {
    add('R20', 'Vision audit: Photo 2 is visually a stock/reference illustration without matching stock-illustration disclosure in description.');
  } else if (stockRefPhotos.length > 0 || photo2IsStockByName) {
    add('R20', 'A .ref2. stock/reference illustration is attached without matching stock-illustration disclosure in description.');
  }

  // R21 — Defect Disclosure is generic boilerplate OR omits condition issues stated in description or Vision visible_defects (strengthened v1.2) (FIX)
  const genericBoilerplateRe = /^(tested\s+oem\s+part\s*[—–-]\s*verified\s+donor\s+vin\.?|inspected\s*&?\s*verified\.?|used\s+oem\s*[—–-]\s*pulled\s*&?\s*inspected[^.]*\.?)$/i;
  const specificDefectChecks = [
    { label: 'chipped fan blade', re: /\bchipped\s+(?:fan\s+)?blade\b/i },
    { label: 'missing boot', re: /\bmissing\s+boot\b/i },
    { label: 'debris', re: /\bdebris\b/i },
    { label: 'fibrous repair material', re: /\bfibrous\s+repair(?:\s+material)?|repair\s+material\b/i },
    { label: 'cracked fan shroud', re: /\bcracked\s+(?:fan\s+)?shroud\b/i },
    { label: 'broken-off cowl section', re: /\bbroken[- ]?off\s+cowl(?:\s+section)?\b/i },
    { label: 'heavy rust', re: /\b(?:heavy|severe)\s+rust\b/i },
    { label: 'torn/ripped boot', re: /\b(?:torn|ripped)\s+(?:dust\s+)?boot\b/i },
    { label: 'bent fins/bracket', re: /\bbent\s+(?:fin|fins|bracket|tab|frame|arm)\b/i },
    { label: 'cracked/broken housing or tab', re: /\b(?:cracked|broken)\s+(?:tab|clip|mount|lens|housing)\b/i },
    { label: 'missing end cap', re: /\bmissing\s+end\s+cap\b/i },
    { label: 'worn tires', re: /\bworn\s+tires?\b/i },
    { label: 'aftermarket head unit', re: /\baftermarket\s+head\s+unit\b/i }
  ];
  const omittedDefects = specificDefectChecks
    .filter((chk) => chk.re.test(desc) && !chk.re.test(defect))
    .map((chk) => chk.label);
  const visionOmittedDefects = visionDefects.filter((vd) => {
    const clean = vd.toLowerCase();
    return clean.length >= 3 && !defect.toLowerCase().includes(clean);
  });
  const allOmittedDefects = [...new Set([...omittedDefects, ...visionOmittedDefects])];
  if (genericBoilerplateRe.test(defect) && (defectEvidenceRe.test(desc) || allOmittedDefects.length > 0)) {
    add('R21', `Defect Disclosure is generic boilerplate ("${defect}") while description/photo discloses actual defects${allOmittedDefects.length ? ` (${allOmittedDefects.join(', ')})` : ''}.`);
  } else if (allOmittedDefects.length > 0) {
    add('R21', `Defect Disclosure omits condition issue(s) from description/photo: ${allOmittedDefects.join(', ')}.`);
  }

  // R22 — Quantity contradicts description or photo (visual + text) (FIX)
  const multiUnitDescRe = /\b(both\s+units|both\s+driver\s+and\s+passenger\s+(?:side\s+)?\w+|set\s+of\s+(?:[2-9]|two|three|four)|all\s+four|all\s+4|pair\s+of\s+\w+|includes\s+(?:two|2|three|3|four|4)\s+\w+|two\s+(?:cargo|boxes|units|shocks|struts|wheels|tires|brackets|arms))\b/i;
  const titleDeclaresSet = /\b(set\s+of\s+\d|pair|kit|bundle|lot\s+of)\b/i.test(title);
  if (qty === 1 && !titleDeclaresSet) {
    if (multiUnitDescRe.test(desc)) {
      const m = desc.match(multiUnitDescRe);
      add('R22', `Qty = 1 contradicts description phrasing ("${m ? m[0] : 'multi-unit'}") — split into separate SKUs or align Qty.`);
    } else if (visionPieceCount > 1) {
      add('R22', `Vision audit: Photo 1 shows ${visionPieceCount} distinct pieces while Qty = 1 and title does not declare a pair/set — split into separate SKUs or align Qty.`);
    }
  }

  // R23 — Missing 3% ASPCA donation clause in description (FIX)
  if (!hasAspcaDonationClause(desc)) {
    add('R23', 'Description is missing the mandatory 3% ASPCA donation clause (required across Shopify, eBay, FB Marketplace, OfferUp, and Craigslist).');
  }

  // R24 — Shipping profile inconsistent with actual weight/dims (BLOCK — v1.2)
  const girthIn = (lengthIn > 0 && widthIn > 0 && heightIn > 0) ? (lengthIn + 2 * (widthIn + heightIn)) : 0;
  const shipProfileText = `${item.shipping_profile || ''} ${shippingClass} ${desc}`;
  const claimsHeavy70Oversize = /\b(70\+\s*lbs?|70\s*\+\s*lb|over\s*70\s*lbs?|oversize\s*\/\s*70\+|70\+\s*lb\s*\/\s*oversize)\b/i.test(shipProfileText);
  const r24Issues = [];
  if (weight > 0 && weight < 70 && girthIn <= 130) {
    if (claimsHeavy70Oversize) {
      r24Issues.push(`item is ${weight} lb${girthIn ? ` (girth ${girthIn}")` : ''} but stamped with a "70+ lb / Oversize" shipping profile`);
    } else if (shippingClass === 'local_pickup_only' && !/\b(windshield|glass|battery|fuel\s+tank|gas\s+tank|hazmat|airbag)\b/i.test(`${title} ${category}`)) {
      r24Issues.push(`item is ${weight} lb${girthIn ? ` (girth ${girthIn}")` : ''} (<70 lb & <=130" girth) but assigned Local Pickup Only profile`);
    }
  } else if ((weight >= 70 || girthIn > 130) && shippingClass === 'parcel_calculated') {
    r24Issues.push(`item is ${weight} lb${girthIn ? ` (girth ${girthIn}")` : ''} (>=70 lb or >130" girth) but assigned Calculated Parcel profile`);
  }
  if (r24Issues.length > 0) {
    add('R24', `Shipping profile mismatch: ${r24Issues.join('; ')}.`);
  }

  // R25 — Disclaimer category wrong for the part type (FIX — v1.2)
  const discCatHay = `${desc} ${bayDisclaimer}`;
  const isPowertrainPart = /\b(engine\s+assembly|long\s+block|short\s+block|transmission|transaxle|transfer\s+case|differential|driveshaft|drive\s+shaft|cv\s+axle|axle\s+shaft|turbo|supercharger|cylinder\s+head|crankshaft|camshaft)\b/i.test(`${title} ${category}`);
  const isBodyPanelPart = /\b(bumper|fender|hood|door\s+shell|quarter\s+panel|tailgate|liftgate|grille|grill|radiator\s+support|core\s+support|fender\s+flare|mirror|molding|trim|spoiler)\b/i.test(`${title} ${category}`);
  if (!isPowertrainPart && /\bPOWERTRAIN\s*\/\s*DRIVETRAIN\s+DISCLAIMER\b/i.test(discCatHay)) {
    add('R25', `"POWERTRAIN/DRIVETRAIN DISCLAIMER" applied to non-powertrain part ("${title}").`);
  } else if (!isBodyPanelPart && /\bBODY\s*\/\s*FITMENT\s+DISCLAIMER\b/i.test(discCatHay)) {
    add('R25', `"BODY / FITMENT DISCLAIMER" applied to non-body part ("${title}").`);
  } else if (!isBrakeOrSusp && /\b(?:BRAKE|SUSPENSION)\s*\/\s*(?:SAFETY|ALIGNMENT)\s+DISCLAIMER\b/i.test(discCatHay)) {
    add('R25', `Brake/Suspension disclaimer applied to unrelated part ("${title}").`);
  }

  // R26 — Photo is a wide vehicle/interior shot; part not shown close up (visual + text — v1.2) (FIX)
  const wideFrameTypes = ['wide_vehicle', 'whole_vehicle', 'wide_vehicle_overview', 'engine_bay_wide', 'interior_wide', 'frame_edge', 'wide_door_shot'];
  const wideShotHint =
    wideFrameTypes.includes(frameType) ||
    wideFrameTypes.includes(visionFrameType) ||
    /\b(whole\s+(?:front\s+of\s+)?(?:truck|vehicle|car)|wide\s+(?:vehicle|door|interior)\s+shot|panel\s+at\s+the\s+frame\s+edge|part\s+(?:is\s+)?(?:small|at\s+the\s+frame\s+edge)|all\s+three\s+photos\s+are\s+vehicle\s+shots|whole\s+muddy\s+truck)\b/i.test(`${desc} ${fitNotes} ${defect}`);
  if (wideShotHint) {
    add('R26', wideFrameTypes.includes(visionFrameType)
      ? `Vision audit classified Photo 1 as "${visionFrameType}" — part is not shown close up filling the frame so condition cannot be verified.`
      : 'Photo is a wide vehicle/interior/frame-edge shot — part is not shown close up filling the frame so condition cannot be verified.');
  }

  // R27 — Description weight/dims are a template default, wildly wrong for the part (BLOCK — v1.2)
  const descTemplate45or48 = /\b(?:45|48)(?:\.0)?\s*lbs?\b/i.test(desc) && /\b48\s*[x×]\s*30\s*[x×]\s*14\b/i.test(desc);
  const descHasTemplate48x30x14 = /\b48\s*[x×]\s*30\s*[x×]\s*14\b/i.test(desc) && (lengthIn > 0 && lengthIn < 36);
  const descTemplateWeightWild =
    descTemplate45or48 && (weight <= 0 || weight < 30) ||
    (/\b(?:45|48)(?:\.0)?\s*lbs?\b/i.test(desc) && weight > 0 && weight <= 20 && /\b(wiper|trim|panel|mirror|switch|sensor|bezel|vent|knob|handle|bracket|light|lamp|intake\s+box|fuse\s+box|pedal|shifter)\b/i.test(title));
  if (descTemplate45or48 && (weight > 0 && Math.abs(weight - 48) > 10 && Math.abs(weight - 45) > 10) || descHasTemplate48x30x14 || descTemplateWeightWild) {
    add('R27', `Description contains template-default weight/dims (45–48 lb / 48x30x14 in) that are wildly wrong for this ${weight ? `${weight} lb ` : ''}part.`);
  }

  // R28 — Piece count / set membership unstated (visual + text — v1.2) (FIX)
  const effectivePieceCount = Math.max(Number(item.photo_piece_count || 0), visionPieceCount);
  const showsMultiPieces =
    effectivePieceCount > 1 ||
    /\b(both\s+driver\s+and\s+passenger|two\s+brackets|two\s+arms|two\s+pieces|2\s+brackets|2\s+arms|both\s+sides|pair\s+shown|shows\s+two)\b/i.test(`${desc} ${fitNotes}`);
  const statesPieceCountExplicitly = /\b(sold\s+as\s+(?:a\s+)?(?:pair|set|single)|single\s+piece|qty\s*1\s*=\s*(?:1\s+piece|pair|set|both)|set\s+of\s+\d+|pair\s+\(2\s*pcs?\)|includes\s+(?:1|one)\s+piece\s+only|includes\s+both\s+\(2\s*pcs?\)|1\s*piece\s+only)\b/i.test(`${title} ${desc}`);
  if (showsMultiPieces && !statesPieceCountExplicitly) {
    add('R28', visionPieceCount > 1
      ? `Vision audit detected ${visionPieceCount} pieces in Photo 1 while Qty = 1 without explicitly stating single / pair / set.`
      : 'Photo/description shows multiple pieces (pair/set) while Qty = 1 without explicitly stating whether the listing is for a single piece, pair, or full set.');
  }

  // R29 — Photo shows only the cover; functional part is not visible (visual + text — v1.2) (BLOCK)
  const coverOnlyHint =
    frameType === 'cover_only' ||
    visionFrameType === 'cover_only' ||
    visionAudit?.is_cover_only === true ||
    /\b(cover\s+only|lid\s+only|interior\s+(?:never|not)\s+shown|located\s+underneath\s+the\s+cowl|underneath\s+the\s+cowl|hidden\s+underneath|shows\s+only\s+the\s+(?:cowl|cover|lid)|fuses\s+and\s+relays\s+not\s+(?:shown|visible))\b/i.test(`${desc} ${fitNotes} ${defect}`);
  if (coverOnlyHint) {
    add('R29', (visionAudit?.is_cover_only === true || visionFrameType === 'cover_only')
      ? 'Vision audit: Photo 1 shows only the cover/lid/cowl — the actual functional component underneath is not visible.'
      : 'Photo shows only the cover/lid/cowl — the actual functional part (fuses/relays/motor/linkage) is hidden and cannot be verified.');
  }

  // R30 — Key / accessory inclusion unstated for lock/keyed parts (FIX — v1.2)
  const isKeyedLockPart = /\b(ignition\s+lock|lock\s+cylinder|door\s+lock\s+cylinder|key\s+cylinder|tumbler\s+lock|ignition\s+switch\s+(?:with|w\/)?\s*lock|tailgate\s+lock\s+cylinder|glove\s*box\s+lock)\b/i.test(title);
  const statesKeyInclusion = /\b(key\s+(?:is\s+)?included|includes?\s+(?:\d+\s+|a\s+)?key|with\s+(?:\d+\s+|matching\s+)?key|w\/\s*key|no\s+key|key\s+not\s+included|without\s+key|does\s+not\s+include\s+(?:a\s+)?key|unkeyed)\b/i.test(`${title} ${desc} ${defect}`);
  if (isKeyedLockPart && !statesKeyInclusion) {
    add('R30', 'Lock/keyed part listing does not explicitly state whether a key is included or not included.');
  }

  // R31 — Same photo reused across two SKUs (exact URL/MD5 + perceptual dHash on Shopify CDN — v1.2) (BLOCK)
  if (Array.isArray(ctx.allItems) && realPhotos.length > 0) {
    const myFingerprints = (ctx.photoFingerprintsBySku && ctx.photoFingerprintsBySku.get(skuUpperForAudit))
      || computePhotoFingerprints(item, ctx.uploadsDir, ctx.photoProbeMap);
    const myDHashes = (ctx.photoDHashesBySku && ctx.photoDHashesBySku.get(skuUpperForAudit))
      || extractPhotoDHashes(item, ctx.photoProbeMap);
    if (myFingerprints.size > 0 || myDHashes.length > 0) {
      const reusedWith = [];
      let matchMode = 'URL/MD5';
      for (const other of ctx.allItems) {
        if (!other || String(other.sku || '') === String(item.sku || '')) continue;
        if (String(other.status || '').toLowerCase() === 'archived') continue;
        const otherKey = String(other.sku || '').trim().toUpperCase();
        const otherFps = (ctx.photoFingerprintsBySku && ctx.photoFingerprintsBySku.get(otherKey))
          || computePhotoFingerprints(other, ctx.uploadsDir, ctx.photoProbeMap);
        let matched = false;
        for (const fp of myFingerprints) {
          if (otherFps.has(fp)) { matched = true; break; }
        }
        if (!matched && myDHashes.length > 0) {
          const otherDHashes = (ctx.photoDHashesBySku && ctx.photoDHashesBySku.get(otherKey))
            || extractPhotoDHashes(other, ctx.photoProbeMap);
          for (const ha of myDHashes) {
            for (const hb of otherDHashes) {
              if (hammingDistanceHex64(ha, hb) <= DHASH_HAMMING_THRESHOLD) {
                matched = true;
                matchMode = 'perceptual dHash';
                break;
              }
            }
            if (matched) break;
          }
        }
        if (matched) {
          reusedWith.push(other.sku);
          if (reusedWith.length >= 3) break;
        }
      }
      if (reusedWith.length > 0) {
        add('R31', `Identical product photo (${matchMode}) is reused across multiple SKUs: ${reusedWith.join(', ')}.`);
      }
    }
  }

  const blocks = failures.filter((f) => f.severity === 'BLOCK');
  const holds = failures.filter((f) => f.severity === 'HOLD');
  const fixes = failures.filter((f) => f.severity === 'FIX');

  return {
    ruleset_version: RULESET_VERSION,
    passed_all: failures.length === 0,
    can_approve: blocks.length === 0 && holds.length === 0,
    can_intake: failures.filter((f) => f.enforce.includes('intake') && (f.severity === 'BLOCK' || f.severity === 'HOLD')).length === 0,
    requires_safety_hold: holds.length > 0,
    block_count: blocks.length,
    hold_count: holds.length,
    fix_count: fixes.length,
    total_failures: failures.length,
    failures,
    summary_badges: {
      block: blocks.map((f) => f.rule_id),
      hold: holds.map((f) => f.rule_id),
      fix: fixes.map((f) => f.rule_id)
    }
  };
}

/* ==================== INTAKE GATE WRAPPER ==================== */
function evaluateIntakeGate(candidate = {}, ctx = {}) {
  const verdict = evaluateUniversalRules(candidate, { ...ctx, mode: 'intake' });
  const intakeFailures = verdict.failures.filter((f) => f.enforce.includes('intake'));
  const hardFailures = intakeFailures.filter((f) => f.severity === 'BLOCK' || f.severity === 'HOLD');
  const fixWarnings = intakeFailures.filter((f) => f.severity === 'FIX');
  return {
    ruleset_version: RULESET_VERSION,
    allowed: hardFailures.length === 0,
    hard_blocked: hardFailures.some((f) => f.severity === 'BLOCK'),
    safety_hold: hardFailures.some((f) => f.severity === 'HOLD'),
    hard_failures: hardFailures,
    fix_warnings: fixWarnings,
    all_failures: intakeFailures,
    recommended_status: hardFailures.some((f) => f.severity === 'HOLD')
      ? 'hold'
      : (hardFailures.length > 0 ? 'pending_verification' : 'active'),
    verdict
  };
}

/* ==================== NIGHTLY / ON-DEMAND SCHEDULED SWEEP ==================== */
function runCatalogSweep(opts = {}) {
  const triggerSource = String(opts.trigger_source || 'manual').trim();
  const actor = String(opts.actor || 'system_nightly_sweep').trim();
  const persist = opts.persist !== false;
  const uploadsDir = opts.uploadsDir || '';
  const now = new Date().toISOString();
  const runCode = `SWP-${Date.now().toString(36).toUpperCase()}`;

  const rawRows = db.prepare("SELECT * FROM inventory_items WHERE status != 'archived' ORDER BY price_we_pull DESC, id ASC").all();

  // Load read-only server-side photo probe cache (broken URLs + remote MD5/dHash) & Gemini Vision audit cache
  const photoAuditCtx = opts.photoAuditCtx || loadPhotoAuditContextFromCache(rawRows);
  const brokenPhotoUrls = photoAuditCtx?.brokenPhotoUrls || new Set();
  const photoProbeMap = photoAuditCtx?.photoProbeMap || new Map();
  const visionAuditBySku = photoAuditCtx?.visionAuditBySku || new Map();

  // Precompute per-SKU fingerprints & perceptual dHashes once so R31 is fast across all 481+ SKUs
  const photoFingerprintsBySku = new Map();
  const photoDHashesBySku = new Map();
  for (const r of rawRows) {
    const skuKey = String(r.sku || '').trim().toUpperCase();
    photoFingerprintsBySku.set(skuKey, computePhotoFingerprints(r, uploadsDir, photoProbeMap));
    photoDHashesBySku.set(skuKey, extractPhotoDHashes(r, photoProbeMap));
  }

  // R17 — Export vs Live Drift Check (if buildExportSnapshotFn supplied)
  const driftMap = new Map();
  let driftCount = 0;
  if (typeof opts.buildExportSnapshotFn === 'function') {
    try {
      const snapshotRows = opts.buildExportSnapshotFn(rawRows) || [];
      const snapBySku = new Map(snapshotRows.map((r) => [String(r.sku || '').toUpperCase(), r]));
      for (const live of rawRows) {
        const skuKey = String(live.sku || '').toUpperCase();
        const exp = snapBySku.get(skuKey);
        const diffs = [];
        if (!exp) {
          diffs.push('missing from review export');
        } else {
          if (String(exp.bin_location || '') !== String(live.bin_location || '')) {
            diffs.push(`bin export="${exp.bin_location}" vs live="${live.bin_location}"`);
          }
          if (String(exp.fitment_engine || '') !== String(live.fitment_engine || '')) {
            diffs.push(`engine export="${exp.fitment_engine}" vs live="${live.fitment_engine}"`);
          }
          if (String(exp.hollander_number || '') !== String(live.hollander_number || '')) {
            diffs.push(`hollander export="${exp.hollander_number}" vs live="${live.hollander_number}"`);
          }
          if (Number(exp.price_we_pull || 0) !== Number(live.price_we_pull || 0)) {
            diffs.push(`price export=${exp.price_we_pull} vs live=${live.price_we_pull}`);
          }
        }
        if (diffs.length > 0) {
          driftMap.set(skuKey, diffs);
          driftCount++;
        }
      }
    } catch (_) {}
  }

  const byRule = {};
  for (const spec of UNIVERSAL_RULES_SPEC) {
    byRule[spec.id] = { id: spec.id, name: spec.name, severity: spec.severity, count: 0, sample_skus: [] };
  }

  let cleanCount = 0;
  let blockedCount = 0;
  let holdCount = 0;
  let fixOnlyCount = 0;
  let brokenPhotoCount = 0;
  const flaggedSkus = [];

  for (const row of rawRows) {
    const skuKey = String(row.sku || '').toUpperCase();
    const verdict = evaluateUniversalRules(row, {
      allItems: rawRows,
      uploadsDir,
      exportDrift: driftMap.get(skuKey) || [],
      brokenPhotoUrls,
      photoProbeMap,
      visionAuditBySku,
      photoFingerprintsBySku,
      photoDHashesBySku
    });

    if (verdict.passed_all) {
      cleanCount++;
    } else {
      if (verdict.hold_count > 0) holdCount++;
      if (verdict.block_count > 0) blockedCount++;
      if (verdict.block_count === 0 && verdict.hold_count === 0 && verdict.fix_count > 0) fixOnlyCount++;
      if (verdict.failures.some((f) => f.rule_id === 'R7')) brokenPhotoCount++;

      for (const f of verdict.failures) {
        if (byRule[f.rule_id]) {
          byRule[f.rule_id].count++;
          if (byRule[f.rule_id].sample_skus.length < 25) {
            byRule[f.rule_id].sample_skus.push(row.sku);
          }
        }
      }
      flaggedSkus.push({
        sku: row.sku,
        title: row.title,
        price_we_pull: Number(row.price_we_pull || 0),
        can_approve: verdict.can_approve,
        requires_safety_hold: verdict.requires_safety_hold,
        block: verdict.summary_badges.block,
        hold: verdict.summary_badges.hold,
        fix: verdict.summary_badges.fix
      });
    }
  }

  // Self-Healing Repair Engine: generate Chris-approvable batch-fix tickets (dry_run: true default; NEVER auto-approves or auto-patches 2004 4Runner VIN!)
  const batchFixTickets = generateBatchFixTicketsFromSweep(byRule, flaggedSkus);

  const report = {
    run_code: runCode,
    ruleset_version: RULESET_VERSION,
    trigger_source: triggerSource,
    actor,
    read_only: true,
    total_scanned: rawRows.length,
    clean_count: cleanCount,
    blocked_count: blockedCount,
    hold_count: holdCount,
    fix_only_count: fixOnlyCount,
    drift_count: driftCount,
    broken_photo_count: brokenPhotoCount,
    photo_audit_coverage: {
      probed_urls_cached: photoProbeMap.size,
      broken_remote_urls: brokenPhotoUrls.size,
      vision_audited_skus: visionAuditBySku.size,
      total_scanned: rawRows.length
    },
    by_rule: byRule,
    batch_fix_tickets: batchFixTickets,
    flagged_skus: flaggedSkus,
    created_at: now
  };

  if (persist) {
    try {
      db.prepare(`
        INSERT INTO universal_sweep_runs (
          run_code, ruleset_version, trigger_source, actor,
          total_scanned, clean_count, blocked_count, hold_count, fix_only_count,
          drift_count, broken_photo_count, by_rule_json, flagged_skus_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        runCode, RULESET_VERSION, triggerSource, actor,
        report.total_scanned, report.clean_count, report.blocked_count,
        report.hold_count, report.fix_only_count, report.drift_count,
        report.broken_photo_count, JSON.stringify(byRule),
        JSON.stringify(flaggedSkus.slice(0, 500)), now
      );
      logSync(
        'internal',
        'universal_ruleset_sweep',
        `${triggerSource}_sweep`,
        runCode,
        'success',
        `Ruleset ${RULESET_VERSION} sweep (${triggerSource}): scanned=${report.total_scanned} | clean=${cleanCount} | blocked=${blockedCount} | safety_hold=${holdCount} | fix_only=${fixOnlyCount} | drift=${driftCount} | vision_cached=${visionAuditBySku.size} | tickets=${batchFixTickets.length}`
      );
    } catch (_) {}
  }

  return report;
}

function generateBatchFixTicketsFromSweep(byRule = {}, flaggedSkus = []) {
  const tickets = [];
  const skusForRule = (ruleId) =>
    flaggedSkus
      .filter((f) => (f.block || []).includes(ruleId) || (f.hold || []).includes(ruleId) || (f.fix || []).includes(ruleId))
      .map((f) => f.sku);

  const specs = [
    { rule_id: 'R5',  action: 'regenerate_r5_descriptions', title: 'Sync description weight/dims/shipping from listing fields (R5)' },
    { rule_id: 'R27', action: 'regenerate_r5_descriptions', title: 'Replace template-default 45/48 lb 48x30x14 description specs with measured fields (R27)' },
    { rule_id: 'R24', action: 'sync_r24_shipping_profile',  title: 'Derive shipping profile from measured weight/dims (R24)' },
    { rule_id: 'R10', action: 'normalize_r10_titles',       title: 'Shorten over-70-char or truncated titles at word boundaries (R10)' },
    { rule_id: 'R23', action: 'append_r23_aspca_clause',    title: 'Append mandatory 3% ASPCA donation clause across all descriptions (R23)' }
  ];

  for (const sp of specs) {
    const skus = skusForRule(sp.rule_id);
    if (skus.length > 0) {
      tickets.push({
        ticket_id: `BFT-${sp.rule_id}-${skus.length}`,
        rule_id: sp.rule_id,
        severity: RULES_BY_ID[sp.rule_id]?.severity || 'FIX',
        action: sp.action,
        title: sp.title,
        affected_count: skus.length,
        skus,
        dry_run: true,
        auto_executable_after_approval: true,
        payload_preview: {
          rule_id: sp.rule_id,
          action: sp.action,
          skus,
          dry_run: true
        }
      });
    }
  }

  // Emit read-only manual-review tickets for duplicates, labor anomalies, and all visual/probe photo rules (prioritized highest dollar first)
  for (const [ruleId, label] of [
    ['R7',  'Replace wrong-part or broken remote/local product photos (R7)'],
    ['R29', 'Retake cover-only / hidden-component photos showing functional part (R29)'],
    ['R31', 'Resolve cross-SKU identical photo reuse via MD5 / perceptual dHash (R31)'],
    ['R6',  'Retake mounted / in-situ donor photos with removed-part shots (R6)'],
    ['R26', 'Retake wide vehicle/interior/frame-edge photos with close-up shots (R26)'],
    ['R20', 'Fix Photo 2 stock-illustration disclosure mismatch (R20)'],
    ['R22', 'Resolve Qty vs multi-piece photo/description contradiction (R22)'],
    ['R28', 'State explicit single / pair / set piece count for multi-piece photos (R28)'],
    ['R11', 'Deduplicate same-donor same-function listing clusters (R11)'],
    ['R13', 'Correct implausible template labor hours (R13)']
  ]) {
    const skus = skusForRule(ruleId);
    if (skus.length > 0) {
      tickets.push({
        ticket_id: `REV-${ruleId}-${skus.length}`,
        rule_id: ruleId,
        severity: RULES_BY_ID[ruleId]?.severity || 'FIX',
        action: 'manual_review_batch',
        title: label,
        affected_count: skus.length,
        skus,
        dry_run: true,
        auto_executable_after_approval: false
      });
    }
  }

  return tickets;
}

function getLatestSweepRuns(limit = 10) {
  const rows = db.prepare('SELECT * FROM universal_sweep_runs ORDER BY id DESC LIMIT ?').all(Number(limit) || 10);
  return rows.map((r) => {
    let byRule = {};
    let flaggedSkus = [];
    try { byRule = JSON.parse(r.by_rule_json || '{}'); } catch (_) {}
    try { flaggedSkus = JSON.parse(r.flagged_skus_json || '[]'); } catch (_) {}
    return {
      run_code: r.run_code,
      ruleset_version: r.ruleset_version,
      trigger_source: r.trigger_source,
      actor: r.actor,
      total_scanned: r.total_scanned,
      clean_count: r.clean_count,
      blocked_count: r.blocked_count,
      hold_count: r.hold_count,
      fix_only_count: r.fix_only_count,
      drift_count: r.drift_count,
      broken_photo_count: r.broken_photo_count,
      by_rule: byRule,
      batch_fix_tickets: generateBatchFixTicketsFromSweep(byRule, flaggedSkus),
      flagged_skus: flaggedSkus,
      created_at: r.created_at
    };
  });
}

/* ==================== CHRIS-APPROVED BATCH-FIX TICKET APPLIER ==================== */
function applyBatchFixTicket(ticket = {}, opts = {}) {
  const dryRun = ticket.dry_run !== false; // Safe preview by default unless explicitly confirmed!
  const ruleId = String(ticket.rule_id || '').trim().toUpperCase();
  const action = String(ticket.action || 'set_fields').trim();
  const actor = String(ticket.approved_by || opts.actor || 'Chris Aldridge').trim();
  const skuList = Array.isArray(ticket.skus) ? ticket.skus.map((s) => String(s).trim()).filter(Boolean) : [];
  const fields = ticket.fields && typeof ticket.fields === 'object' ? ticket.fields : {};

  if (!skuList.length) {
    const err = new Error('Batch-fix ticket requires a non-empty skus array.');
    err.statusCode = 400;
    throw err;
  }

  const ALLOWED_BATCH_FIELDS = new Set([
    'hollander_number', 'interchange_number', 'fitment_engine', 'oem_part_number',
    'category', 'condition_grade', 'brand', 'title', 'description', 'defect_disclosure',
    'bin_location', 'weight_lbs', 'length_in', 'width_in', 'height_in', 'shipping_class',
    'install_labor_hours', 'quantity'
  ]);

  const now = new Date().toISOString();
  const results = [];

  for (const sku of skuList) {
    const row = db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(sku);
    if (!row) {
      results.push({ sku, ok: false, reason: 'SKU not found' });
      continue;
    }

    const updates = {};
    if (action === 'regenerate_r5_descriptions') {
      updates.description = syncDescriptionWeightDimsFromFields(row.description || '', row);
    } else if (action === 'sync_r24_shipping_profile') {
      const w = Number(row.weight_lbs || 0);
      const l = Number(row.length_in || 0);
      const wi = Number(row.width_in || 0);
      const h = Number(row.height_in || 0);
      const girth = l > 0 && wi > 0 && h > 0 ? l + 2 * (wi + h) : 0;
      const derivedShip = (w >= 70 || girth > 130) ? 'local_pickup_only' : 'parcel_calculated';
      updates.shipping_class = derivedShip;
      updates.description = syncDescriptionWeightDimsFromFields(row.description || '', { ...row, shipping_class: derivedShip });
    } else if (action === 'append_r23_aspca_clause') {
      updates.description = ensureAspcaDonationClause(row.description || '');
    } else if (action === 'normalize_r10_titles') {
      updates.title = buildSafeShortTitle(row.title || '', 70);
    } else if (action === 'set_fields') {
      for (const [k, v] of Object.entries(fields)) {
        if (ALLOWED_BATCH_FIELDS.has(k)) updates[k] = v;
      }
      if (updates.hollander_number && !updates.interchange_number) {
        updates.interchange_number = updates.hollander_number;
      }
    }

    const changedKeys = Object.keys(updates).filter((k) => String(row[k] ?? '') !== String(updates[k] ?? ''));
    if (!dryRun && changedKeys.length > 0) {
      const setClause = changedKeys.map((k) => `${k} = ?`).join(', ');
      db.prepare(`UPDATE inventory_items SET ${setClause}, updated_at = ? WHERE id = ?`)
        .run(...changedKeys.map((k) => updates[k]), now, row.id);
    }

    const beforeAfter = changedKeys.map((k) => ({ field: k, before: row[k], after: updates[k] }));
    results.push({ sku, ok: true, changed: beforeAfter.length > 0, diffs: beforeAfter });
  }

  const changedCount = results.filter((r) => r.changed).length;
  if (!dryRun && changedCount > 0) {
    logSync(
      'internal',
      'universal_batch_fix_ticket',
      `${ruleId || 'BATCH'}_${action}`,
      `BFT-${Date.now().toString(36).toUpperCase()}`,
      'success',
      `Batch-fix ticket (${ruleId || action}) applied by ${actor}: updated ${changedCount}/${skuList.length} SKU(s).`
    );
  }

  return {
    ok: true,
    dry_run: dryRun,
    rule_id: ruleId,
    action,
    approved_by: actor,
    total_requested: skuList.length,
    changed_count: changedCount,
    results
  };
}

module.exports = {
  RULESET_VERSION,
  ASPCA_DONATION_CLAUSE,
  ASPCA_DONATION_HTML,
  hasAspcaDonationClause,
  ensureAspcaDonationClause,
  UNIVERSAL_RULES_SPEC,
  RULES_BY_ID,
  PART_TYPE_CATEGORY_MAP,
  PART_TYPE_LABOR_RANGES,
  SIDED_PART_TYPES,
  validateVinCheckDigit,
  validateMpnFormat,
  normalizePartFunctionKey,
  computePhotoFingerprints,
  buildSafeShortTitle,
  buildSingleSourceDescriptionSpecs,
  syncDescriptionWeightDimsFromFields,
  evaluateUniversalRules,
  evaluateIntakeGate,
  runCatalogSweep,
  generateBatchFixTicketsFromSweep,
  getLatestSweepRuns,
  applyBatchFixTicket
};
