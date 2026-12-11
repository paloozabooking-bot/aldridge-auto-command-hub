const {
  db,
  getSettings,
  ACTIVE_DONOR_ALLOWLIST,
  isAllowedActiveDonorVehicle,
  upsertCustomer,
  logSync
} = require('./db');
const { csvEscape } = require('./exporters-csv-utils');
const { resolvePublicAppBaseUrl } = require('./qr-card');
const { sendTwilioSms } = require('./voice-receptionist');

db.exec(`
  CREATE TABLE IF NOT EXISTS b2b_shop_prospects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'independent_repair',
    specialties TEXT DEFAULT '',
    city TEXT DEFAULT '',
    address TEXT DEFAULT '',
    phone TEXT DEFAULT '',
    email TEXT DEFAULT '',
    website TEXT DEFAULT '',
    distance_miles REAL DEFAULT 0,
    contact_name TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'prospect',
    notes TEXT DEFAULT '',
    last_contacted_at TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_b2b_shop_unique ON b2b_shop_prospects(shop_name, city);

  CREATE TABLE IF NOT EXISTS b2b_outreach_drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    prospect_id INTEGER NOT NULL,
    shop_name TEXT NOT NULL,
    recipient_email TEXT DEFAULT '',
    recipient_phone TEXT DEFAULT '',
    matched_donors TEXT DEFAULT '',
    matched_sku_count INTEGER NOT NULL DEFAULT 0,
    subject TEXT NOT NULL,
    email_body TEXT NOT NULL,
    sms_body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_b2b_drafts_created ON b2b_outreach_drafts(created_at DESC);
`);

// Verified Pierce & King County B2B repair shops, Japanese/Toyota/Honda specialists, fleet & collision centers (within ~25 mi of 98467)
const VERIFIED_PIERCE_KING_B2B_SHOPS = [
  {
    shop_name: 'AIR Import Repairs Inc',
    category: 'japanese_specialist',
    specialties: 'Toyota, Honda, Japanese Imports, Diagnostics, Mechanical',
    city: 'University Place',
    address: '8016 27th St W, University Place, WA 98466',
    phone: '(253) 565-3049',
    email: '',
    website: 'https://www.airimportrepairs.com/',
    distance_miles: 2.8,
    notes: 'Local UP import specialist since 1982 — strong match for 4Runner, Tundra, RAV4 & Honda CR-V OEM parts.'
  },
  {
    shop_name: 'University Place Radiator and Auto Service',
    category: 'japanese_specialist',
    specialties: 'Japanese Vehicles, Toyota, Honda, Cooling, Mechanical',
    city: 'University Place',
    address: '6904 27th St W, University Place, WA 98466',
    phone: '(253) 565-4165',
    email: '',
    website: 'https://upautoservice.com/',
    distance_miles: 2.6,
    notes: 'University Place Japanese vehicle & radiator specialist since 1979.'
  },
  {
    shop_name: "McCabe's Automotive Specialists",
    category: 'independent_repair',
    specialties: 'Import, Domestic, Toyota, Honda, Dodge, Fleet',
    city: 'University Place',
    address: '3147 Bridgeport Way W, University Place, WA 98466',
    phone: '(253) 544-3630',
    email: '',
    website: 'https://mccabesautomotive.com/',
    distance_miles: 2.4,
    notes: 'High-volume AAA-approved UP shop servicing import & domestic vehicles.'
  },
  {
    shop_name: 'TSL Automotive Specialists LLC',
    category: 'japanese_specialist',
    specialties: 'Toyota, Lexus, Scion, Honda, Japanese OEM',
    city: 'Tacoma',
    address: '1826 112th St E, Suite D, Tacoma, WA 98445',
    phone: '(253) 532-1996',
    email: '',
    website: 'https://www.tslautospecialists.com/',
    distance_miles: 7.4,
    notes: 'Dedicated Toyota/Lexus/Honda OEM specialist — prime B2B buyer for 4Runner, Tundra, RAV4, CR-V assemblies.'
  },
  {
    shop_name: 'Center Collision (Tacoma Main Shop)',
    category: 'collision_body',
    specialties: 'Collision, Body Panels, Headlights, Doors, Bumpers, Toyota, Fiat, All Makes',
    city: 'Tacoma',
    address: '1111 Center St, Tacoma, WA 98409',
    phone: '(253) 473-5588',
    email: 'admin@centercollision.com',
    website: 'https://centercollision.com/tacoma-main-shop/',
    distance_miles: 5.5,
    notes: 'High-volume Tacoma collision shop — ideal for clean OEM doors, fenders, lights, mirrors & body hardware.'
  },
  {
    shop_name: 'Titus-Will Collision Center',
    category: 'collision_body',
    specialties: 'Toyota, Ford, GM, Dodge, Collision, Structural, Body Panels',
    city: 'Tacoma',
    address: '2302 S 35th St, Tacoma, WA 98409',
    phone: '(253) 473-9140',
    email: '',
    website: 'https://tituswillcollision.com/',
    distance_miles: 4.8,
    notes: 'Major Toyota/Domestic OEM-certified Tacoma collision center.'
  },
  {
    shop_name: 'Precision Auto Body & Collision',
    category: 'collision_body',
    specialties: 'Collision Repair, Body Panels, Lights, Bumpers, All Makes',
    city: 'Tacoma',
    address: '5033 S Tacoma Way, Tacoma, WA 98409',
    phone: '(253) 323-7583',
    email: '',
    website: '',
    distance_miles: 3.1,
    notes: '3 miles from Bldg B on South Tacoma Way — quick local runner pickup.'
  },
  {
    shop_name: 'TNT Tire Point S Auto Service',
    category: 'independent_repair',
    specialties: 'Dodge, Toyota, Honda, Domestic, Suspension, Drivetrain',
    city: 'Tacoma',
    address: '3711 S Tacoma Way, Tacoma, WA 98409',
    phone: '(253) 475-6777',
    email: '',
    website: 'https://www.tnttire.com/',
    distance_miles: 4.2,
    notes: 'Large S Tacoma Way mechanical & Dodge/Toyota repair shop.'
  },
  {
    shop_name: 'Midland Automotive of South Tacoma',
    category: 'independent_repair',
    specialties: 'Import, Domestic, Toyota, Honda, Dodge, Mechanical',
    city: 'Tacoma',
    address: '3912 S 56th St, Tacoma, WA 98409',
    phone: '(253) 531-4331',
    email: '',
    website: '',
    distance_miles: 2.9,
    notes: 'AAA-approved South Tacoma repair shop 10 minutes from Bldg B.'
  },
  {
    shop_name: 'Eagle Tire & Automotive (Tacoma)',
    category: 'independent_repair',
    specialties: 'Domestic, Import, Fleet, Suspension, Brakes, Mechanical',
    city: 'Tacoma',
    address: '102 Puyallup Ave, Tacoma, WA 98421',
    phone: '(253) 627-7788',
    email: '',
    website: '',
    distance_miles: 6.8,
    notes: 'Established Tacoma multi-bay service center.'
  },
  {
    shop_name: 'Automotive Specialists & RVs',
    category: 'independent_repair',
    specialties: 'Domestic, Trucks, Dodge, Toyota, RV & Fleet Service',
    city: 'Tacoma',
    address: '11111 Golden Given Rd E, Tacoma, WA 98445',
    phone: '(253) 531-6541',
    email: '',
    website: 'https://automotivespecialistsandrvs.com/',
    distance_miles: 7.9,
    notes: 'Truck, auto, and RV mechanical specialist in Pierce County.'
  },
  {
    shop_name: 'Lakewood Collision LLC',
    category: 'collision_body',
    specialties: 'Auto Body, Collision, Bumpers, Doors, Headlights, All Makes',
    city: 'Lakewood',
    address: '3415 Chapel St S, Ste C, Lakewood, WA 98499',
    phone: '(253) 227-2945',
    email: 'info@lakewoodcollisionllc.com',
    website: 'https://lakewoodcollisionllc.com/',
    distance_miles: 3.4,
    notes: 'Close Lakewood collision shop with direct email contact.'
  },
  {
    shop_name: 'Lakewood Auto Body Inc',
    category: 'collision_body',
    specialties: 'Collision, Mechanical, Suspension, Body Panels, All Makes',
    city: 'Lakewood',
    address: '12126 Pacific Hwy SW, Lakewood, WA 98499',
    phone: '(253) 581-0220',
    email: '',
    website: 'https://www.lakewoodautobody.com/',
    distance_miles: 5.2,
    notes: 'Full body & mechanical shop in Lakewood.'
  },
  {
    shop_name: 'Godinez Auto Repair',
    category: 'independent_repair',
    specialties: 'Dodge, Chrysler, Domestic, Import, General Mechanical',
    city: 'Lakewood',
    address: '9810 59th Ave SW, Lakewood, WA 98499',
    phone: '(253) 427-2395',
    email: '',
    website: 'https://www.godinezautorepairllc.com/',
    distance_miles: 2.9,
    notes: 'Very close Lakewood independent shop — great match for Dodge Dakota & domestic/import OEM parts.'
  },
  {
    shop_name: "Moose's Auto Tech",
    category: 'independent_repair',
    specialties: 'Import, Domestic, Toyota, Honda, Mechanical',
    city: 'Lakewood',
    address: '14612 Union Ave SW, Lakewood, WA 98498',
    phone: '(253) 582-0405',
    email: '',
    website: '',
    distance_miles: 6.5,
    notes: 'AAA-approved Lakewood independent mechanical shop.'
  },
  {
    shop_name: 'Equipment Experts Inc',
    category: 'fleet_yard',
    specialties: 'Commercial Fleet, Trucks, Heavy Mechanical, Dodge, Toyota',
    city: 'Lakewood',
    address: '2704 104th St Ct S, Lakewood, WA 98499',
    phone: '(253) 201-7349',
    email: '',
    website: '',
    distance_miles: 4.1,
    notes: 'Commercial fleet & truck maintenance facility in Lakewood.'
  },
  {
    shop_name: 'Paramount Centre (Fife)',
    category: 'collision_body',
    specialties: 'Collision Repair, Body Panels, Glass, OEM Parts, All Makes',
    city: 'Fife',
    address: '6005 12th St E, Fife, WA 98424',
    phone: '(253) 896-4400',
    email: '',
    website: 'https://paramountcentre.com/',
    distance_miles: 11.2,
    notes: 'High-volume Fife collision center near I-5 corridor.'
  },
  {
    shop_name: 'Southend Auto Care',
    category: 'independent_repair',
    specialties: 'Toyota, Honda, Domestic, Fleet, Mechanical',
    city: 'Tacoma',
    address: '8318 Pacific Hwy E, Tacoma, WA 98422',
    phone: '(253) 242-2820',
    email: '',
    website: '',
    distance_miles: 12.1,
    notes: 'High-rated AAA-approved shop serving Fife / NE Tacoma / Federal Way.'
  },
  {
    shop_name: 'Express Auto Repair',
    category: 'independent_repair',
    specialties: 'Import, Domestic, Toyota, Honda, Dodge, Mechanical',
    city: 'Puyallup',
    address: '12310 Meridian E, Suite 2, Puyallup, WA 98373',
    phone: '(253) 433-5425',
    email: 'service@expressautorep.com',
    website: 'https://expressautorep.com/',
    distance_miles: 13.4,
    notes: 'Puyallup independent shop with direct service email.'
  },
  {
    shop_name: 'Fix Auto Puyallup',
    category: 'collision_body',
    specialties: 'Collision, Body Panels, Toyota, Honda, Dodge, Fiat',
    city: 'Puyallup',
    address: '11403 Valley Ave E, Puyallup, WA 98372',
    phone: '(253) 845-5665',
    email: '',
    website: 'https://fixauto.com/us/en/shop/puyallup/',
    distance_miles: 13.8,
    notes: 'Established Puyallup collision shop.'
  },
  {
    shop_name: 'Complete Collision CARSTAR',
    category: 'collision_body',
    specialties: 'Collision, Fleet, Body Panels, OEM Parts, All Makes',
    city: 'Federal Way',
    address: '34627 16th Ave S, Federal Way, WA 98003',
    phone: '(253) 838-4433',
    email: '',
    website: 'https://www.carstar.com/locations/wa/federal-way-15199/',
    distance_miles: 15.2,
    notes: 'South King County collision & commercial fleet center.'
  },
  {
    shop_name: 'Pacific One Collision and Restoration',
    category: 'collision_body',
    specialties: 'Collision, Commercial Vans, Trucks, Body Panels, All Makes',
    city: 'Federal Way',
    address: '33003 Pacific Hwy S, Federal Way, WA 98003',
    phone: '(253) 344-1940',
    email: '',
    website: 'https://www.pacificonecollision.com/',
    distance_miles: 16.0,
    notes: 'Commercial vehicle & collision center in Federal Way.'
  }
];

function seedVerifiedB2bShopsIfEmpty() {
  const count = db.prepare('SELECT COUNT(*) AS c FROM b2b_shop_prospects').get().c;
  if (count > 0) return { seeded: 0, total: count };
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO b2b_shop_prospects (
      shop_name, category, specialties, city, address, phone, email, website,
      distance_miles, status, notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'prospect', ?, ?, ?)
  `);
  let inserted = 0;
  for (const s of VERIFIED_PIERCE_KING_B2B_SHOPS) {
    const res = stmt.run(
      s.shop_name, s.category, s.specialties, s.city, s.address, s.phone,
      s.email || '', s.website || '', Number(s.distance_miles || 0), s.notes || '', now, now
    );
    if (res.changes > 0) inserted++;
  }
  return { seeded: inserted, total: db.prepare('SELECT COUNT(*) AS c FROM b2b_shop_prospects').get().c };
}

// Seed on module load (idempotent — only populates if empty)
seedVerifiedB2bShopsIfEmpty();

function listB2bProspects(filters = {}) {
  const where = [];
  const params = [];
  if (filters.category && filters.category !== 'all') {
    where.push('category = ?');
    params.push(String(filters.category).trim());
  }
  if (filters.status && filters.status !== 'all') {
    where.push('status = ?');
    params.push(String(filters.status).trim());
  }
  if (filters.q) {
    const like = `%${String(filters.q).trim().toLowerCase()}%`;
    where.push('(LOWER(shop_name) LIKE ? OR LOWER(specialties) LIKE ? OR LOWER(city) LIKE ? OR LOWER(notes) LIKE ?)');
    params.push(like, like, like, like);
  }
  const sql = `SELECT * FROM b2b_shop_prospects ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY distance_miles ASC, shop_name ASC`;
  return db.prepare(sql).all(...params);
}

function createB2bProspect(payload = {}) {
  const shopName = String(payload.shop_name || '').trim();
  if (!shopName) {
    const err = new Error('shop_name is required');
    err.statusCode = 400;
    throw err;
  }
  const now = new Date().toISOString();
  const city = String(payload.city || 'Tacoma').trim();
  const existing = db.prepare('SELECT * FROM b2b_shop_prospects WHERE LOWER(shop_name) = LOWER(?) AND LOWER(city) = LOWER(?)').get(shopName, city);
  if (existing) {
    db.prepare(`
      UPDATE b2b_shop_prospects
      SET category = COALESCE(NULLIF(?, ''), category),
          specialties = COALESCE(NULLIF(?, ''), specialties),
          address = COALESCE(NULLIF(?, ''), address),
          phone = COALESCE(NULLIF(?, ''), phone),
          email = COALESCE(NULLIF(?, ''), email),
          website = COALESCE(NULLIF(?, ''), website),
          contact_name = COALESCE(NULLIF(?, ''), contact_name),
          status = COALESCE(NULLIF(?, ''), status),
          notes = COALESCE(NULLIF(?, ''), notes),
          updated_at = ?
      WHERE id = ?
    `).run(
      payload.category || '', payload.specialties || '', payload.address || '',
      payload.phone || '', payload.email || '', payload.website || '',
      payload.contact_name || '', payload.status || '', payload.notes || '', now, existing.id
    );
    return db.prepare('SELECT * FROM b2b_shop_prospects WHERE id = ?').get(existing.id);
  }

  const info = db.prepare(`
    INSERT INTO b2b_shop_prospects (
      shop_name, category, specialties, city, address, phone, email, website,
      distance_miles, contact_name, status, notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    shopName,
    String(payload.category || 'independent_repair').trim(),
    String(payload.specialties || '').trim(),
    city,
    String(payload.address || '').trim(),
    String(payload.phone || '').trim(),
    String(payload.email || '').trim(),
    String(payload.website || '').trim(),
    Number(payload.distance_miles || 0),
    String(payload.contact_name || '').trim(),
    String(payload.status || 'prospect').trim(),
    String(payload.notes || '').trim(),
    now,
    now
  );
  return db.prepare('SELECT * FROM b2b_shop_prospects WHERE id = ?').get(info.lastInsertRowid);
}

function updateB2bProspect(id, patch = {}) {
  const row = db.prepare('SELECT * FROM b2b_shop_prospects WHERE id = ?').get(Number(id));
  if (!row) return null;
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE b2b_shop_prospects
    SET status = ?, contact_name = ?, email = ?, phone = ?, notes = ?, last_contacted_at = ?, updated_at = ?
    WHERE id = ?
  `).run(
    patch.status !== undefined ? String(patch.status) : row.status,
    patch.contact_name !== undefined ? String(patch.contact_name) : row.contact_name,
    patch.email !== undefined ? String(patch.email) : row.email,
    patch.phone !== undefined ? String(patch.phone) : row.phone,
    patch.notes !== undefined ? String(patch.notes) : row.notes,
    patch.last_contacted_at !== undefined ? String(patch.last_contacted_at) : row.last_contacted_at,
    now,
    row.id
  );
  return db.prepare('SELECT * FROM b2b_shop_prospects WHERE id = ?').get(row.id);
}

function exportB2bShopsCsv() {
  const rows = listB2bProspects();
  const headers = ['Shop_Name', 'Category', 'Specialties', 'City', 'Address', 'Phone', 'Email', 'Website', 'Distance_Miles', 'Status', 'Notes'];
  const lines = [headers.map(csvEscape).join(',')];
  for (const r of rows) {
    lines.push([
      r.shop_name, r.category, r.specialties, r.city, r.address,
      r.phone, r.email, r.website, r.distance_miles, r.status, r.notes
    ].map(csvEscape).join(','));
  }
  return lines.join('\n') + '\n';
}

function matchDonorsToProspect(prospect) {
  const hay = `${prospect.category} ${prospect.specialties} ${prospect.notes}`.toLowerCase();
  const matched = [];
  for (const donor of ACTIVE_DONOR_ALLOWLIST) {
    const labelLower = donor.label.toLowerCase();
    const isCollision = prospect.category === 'collision_body' || hay.includes('collision') || hay.includes('body');
    const isAllMakes = hay.includes('all makes') || hay.includes('import') || hay.includes('domestic') || prospect.category === 'independent_repair';
    const isJapanese = hay.includes('toyota') || hay.includes('honda') || hay.includes('japanese') || prospect.category === 'japanese_specialist';
    const isDodge = hay.includes('dodge') || hay.includes('chrysler') || hay.includes('truck') || hay.includes('fleet');
    const isFiat = hay.includes('fiat') || isCollision;

    if (
      (labelLower.includes('toyota') && (isJapanese || isCollision || isAllMakes)) ||
      (labelLower.includes('honda') && (isJapanese || isCollision || isAllMakes)) ||
      (labelLower.includes('dodge') && (isDodge || isCollision || isAllMakes)) ||
      (labelLower.includes('fiat') && (isFiat || isAllMakes))
    ) {
      matched.push(donor);
    }
  }
  return matched.length ? matched : ACTIVE_DONOR_ALLOWLIST.slice(0, 4);
}

function generateB2bDonorMatchDrafts(settings, items, donors, baseUrl, opts = {}) {
  const s = settings || getSettings();
  const canonical = resolvePublicAppBaseUrl(s) || baseUrl || 'https://aldridgeautosupply.com';
  const activeItems = (Array.isArray(items) ? items : []).filter((it) => {
    if (String(it.status || '').toLowerCase() !== 'active') return false;
    return isAllowedActiveDonorVehicle({
      vin: it.verified_vin || it.donor_vin || '',
      year: it.donor_year || it.fitment_years || '',
      make: it.donor_make || it.fitment_make || '',
      model: it.donor_model || it.fitment_model || ''
    }).allowed;
  });

  const prospects = listB2bProspects({
    category: opts.category || 'all',
    status: opts.status || 'all'
  });

  const now = new Date().toISOString();
  const createdDrafts = [];

  for (const shop of prospects) {
    const matchedDonors = matchDonorsToProspect(shop);
    const matchedVins = new Set(matchedDonors.map((d) => d.vin));
    const shopParts = activeItems
      .filter((it) => matchedVins.has(String(it.verified_vin || it.donor_vin || '').toUpperCase()))
      .sort((a, b) => Number(b.price_we_pull || 0) - Number(a.price_we_pull || 0));

    const topParts = shopParts.slice(0, 5);
    const donorSummary = matchedDonors.map((d) => d.label).join(', ');
    const isCollision = shop.category === 'collision_body';

    const subject = isCollision
      ? `Local 98467 OEM Body & Lighting Stock (${matchedDonors.slice(0, 3).map((d) => d.label).join(' / ')}) — 20%–25% B2B Shop Pricing`
      : `Tacoma / UP Local OEM Parts Availability (${matchedDonors.slice(0, 3).map((d) => d.label).join(' / ')}) — 20%–25% B2B Shop Pro`;

    const highlightLines = topParts.length
      ? topParts.map((p) => {
          const retail = Number(p.price_we_pull || 0);
          const pct = retail >= 250 ? 25 : 20;
          const b2b = (retail * (1 - pct / 100)).toFixed(2);
          return `• ${p.title} (SKU ${p.sku}${p.oem_part_number ? ` / MPN ${p.oem_part_number}` : ''}) — Retail $${retail.toFixed(2)} | B2B Shop Price: $${b2b} (-${pct}%)`;
        }).join('\n')
      : matchedDonors.map((d) => `• ${d.label} (Verified Donor VIN ${d.vin}) — Engines, Drivetrain, Modules, Lighting & Clean Body Panels`).join('\n');

    const emailBody = `Hi ${shop.contact_name || shop.shop_name} Team,

We're right down the road at Aldridge Auto's Service & Repair / Aldridge Auto Supply (5115 66th St W, Bldg B, University Place, WA 98467 — ${shop.distance_miles || '<15'} mi from you).

We currently have verified, photographed 1-of-1 OEM parts pulled and ready for same-day counter pickup from these NHTSA-verified donors matching your shop:
${highlightLines}

Commercial B2B Shop Pro Benefits:
• 20%–25% off wholesale pricing across all live OEM SKUs (20% under $250; 25% on $250+ assemblies)
• Up to 10% additional multi-item package discount on bulk pulls (owner-approved)
• 100% verified 17-char donor VINs & rapid 98467 counter staging — just text your SKU or VIN to (253) 245-4206

Browse live shelf inventory or activate your B2B account: ${canonical}/b2b-wholesale-auto-parts
Hours: Mon–Fri 12:00 PM – 6:00 PM • Sat–Sun 2:00 PM – 5:00 PM

Best,
Chris Aldridge
Aldridge Auto's Service & Repair / Aldridge Auto Supply
(253) 245-4206 (Text Preferred) • ${canonical}`;

    const smsBody = `Hi ${shop.shop_name} — Chris at Aldridge Auto Supply (5115 66th St W, UP 98467). We have verified OEM parts in stock for ${matchedDonors.slice(0, 3).map((d) => d.label).join(', ')} (${shopParts.length || 'live'} SKUs). Local shops get 20%-25% B2B pricing + same-day counter staging: ${canonical}/b2b-wholesale-auto-parts (Reply STOP to opt out)`;

    const info = db.prepare(`
      INSERT INTO b2b_outreach_drafts (
        prospect_id, shop_name, recipient_email, recipient_phone,
        matched_donors, matched_sku_count, subject, email_body, sms_body,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)
    `).run(
      shop.id,
      shop.shop_name,
      shop.email || '',
      shop.phone || '',
      donorSummary,
      shopParts.length,
      subject,
      emailBody,
      smsBody,
      now,
      now
    );

    createdDrafts.push(db.prepare('SELECT * FROM b2b_outreach_drafts WHERE id = ?').get(info.lastInsertRowid));
  }

  logSync('system', 'b2b_growth_engine', 'generate_donor_match_drafts', `${createdDrafts.length}_DRAFTS`, 'success', `Generated ${createdDrafts.length} approval-gated B2B outreach drafts (zero auto-send).`);
  return {
    ok: true,
    generated_count: createdDrafts.length,
    active_verified_skus: activeItems.length,
    approval_required: true,
    drafts: createdDrafts
  };
}

function listB2bDrafts(limit = 50) {
  return db.prepare('SELECT * FROM b2b_outreach_drafts ORDER BY id DESC LIMIT ?').all(Number(limit) || 50);
}

function updateB2bDraftStatus(id, status) {
  const allowed = new Set(['draft', 'approved', 'sent_manual', 'archived']);
  const clean = allowed.has(status) ? status : 'draft';
  const now = new Date().toISOString();
  db.prepare('UPDATE b2b_outreach_drafts SET status = ?, updated_at = ? WHERE id = ?').run(clean, now, Number(id));
  return db.prepare('SELECT * FROM b2b_outreach_drafts WHERE id = ?').get(Number(id));
}

async function handleWholesaleApplication(payload, settings, baseUrl) {
  const s = settings || getSettings();
  const shopName = String(payload.shop_name || '').trim();
  const contactName = String(payload.contact_name || '').trim();
  const phone = String(payload.phone || '').trim();
  if (!shopName || !phone) {
    const err = new Error('Shop name and direct phone are required.');
    err.statusCode = 400;
    throw err;
  }

  const prospect = createB2bProspect({
    shop_name: shopName,
    contact_name: contactName,
    phone,
    email: payload.email || '',
    category: payload.category || 'independent_repair',
    city: payload.city || 'Tacoma / Pierce County',
    notes: `Web B2B Application: ${String(payload.notes || '').trim()}`,
    status: 'inbound_applied'
  });

  try {
    upsertCustomer({
      name: `${contactName || shopName} (${shopName})`,
      email: payload.email || '',
      phone,
      notes: `B2B Wholesale Applicant — ${payload.category || 'commercial_shop'}`
    });
  } catch (_) {}

  const now = new Date().toISOString();
  const ticket = `B2B-${Date.now().toString(36).toUpperCase().slice(-6)}`;
  db.prepare(`
    INSERT INTO inquiries (
      ticket_number, customer_name, customer_email, customer_phone,
      pillar, subject, message, related_sku, vehicle_vin, status, created_at
    ) VALUES (?, ?, ?, ?, 'parts', ?, ?, '', '', 'open', ?)
  `).run(
    ticket,
    `${contactName || 'Parts Manager'} — ${shopName}`,
    String(payload.email || '').trim(),
    phone,
    `[B2B Wholesale Account] ${shopName} (${payload.category || 'commercial'})`,
    `Shop: ${shopName}\nContact: ${contactName}\nPhone: ${phone}\nEmail: ${payload.email || 'N/A'}\nCategory: ${payload.category || 'commercial'}\nParts/Notes: ${payload.notes || 'Requested B2B Shop Pro 20%–25% wholesale pricing'}`,
    now
  );
  try {
    const { notifyOwnerNewInquiry } = require('./staff-alerts');
    const createdInq = db.prepare('SELECT * FROM inquiries WHERE ticket_number = ?').get(ticket);
    if (createdInq) await notifyOwnerNewInquiry(createdInq, { source: 'b2b_wholesale_portal' });
  } catch (_) {}

  const ownerTarget = s.voice_forward_number || s.phone || '(253) 245-4206';
  const smsLead = `[${shopName} / ${contactName || 'Manager'}] | [${phone}] | [DEPT: B2B WHOLESALE] | [${payload.category || 'Commercial Shop'}] | [New B2B account signup (${ticket}) — ${String(payload.notes || 'activate Shop Pro').slice(0, 80)}]`;
  const smsRes = await sendTwilioSms(ownerTarget, smsLead, s);

  logSync('inbound', 'b2b_growth_engine', 'wholesale_application', ticket, 'success', `New B2B wholesale application from ${shopName} (${phone}).`);
  return {
    ok: true,
    ticket_number: ticket,
    prospect,
    owner_sms: smsRes
  };
}

function generateCarPartIproFeedCsv(items, donors, settings) {
  // Interchange-ready CSV formatted for Car-Part.com & Integrated Car-Part Pro (iPro: CCC ONE / Mitchell / Audatex)
  // NOTE: Ready for activation once WA DOL Motor Vehicle Wrecker endorsement is active.
  const donorById = new Map((Array.isArray(donors) ? donors : []).map((d) => [d.id, d]));
  const activeItems = (Array.isArray(items) ? items : []).filter((it) => {
    if (String(it.status || '').toLowerCase() !== 'active') return false;
    const d = donorById.get(it.donor_vehicle_id);
    return isAllowedActiveDonorVehicle({
      vin: it.verified_vin || d?.vin || '',
      year: d?.year || it.fitment_years || '',
      make: d?.make || it.fitment_make || '',
      model: d?.model || it.fitment_model || ''
    }).allowed;
  });

  const headers = [
    'StockNumber', 'PartType', 'Year', 'Make', 'Model', 'DonorVIN',
    'HollanderInterchange', 'OEMPartNumber', 'ConditionGrade', 'Mileage',
    'RetailPriceUSD', 'B2BWholesalePriceUSD', 'Quantity', 'WeightLbs',
    'ShippingClass', 'BinLocation', 'Description', 'LocationZIP'
  ];
  const lines = [headers.map(csvEscape).join(',')];

  for (const it of activeItems) {
    const d = donorById.get(it.donor_vehicle_id);
    const retail = Number(it.price_we_pull || 0);
    const b2bPct = retail >= 250 ? 25 : 20;
    const b2b = (retail * (1 - b2bPct / 100)).toFixed(2);
    lines.push([
      it.sku,
      it.category || 'Used OEM Auto Part',
      d?.year || it.fitment_years || '',
      d?.make || it.fitment_make || '',
      d?.model || it.fitment_model || '',
      it.verified_vin || d?.vin || '',
      it.hollander_number || it.interchange_number || '',
      it.oem_part_number || '',
      'A',
      d?.mileage || '',
      retail.toFixed(2),
      b2b,
      1,
      Number(it.weight_lbs || 0),
      it.shipping_class || 'parcel_calculated',
      it.bin_location || '',
      it.title || '',
      (settings && settings.zip) || '98467'
    ].map(csvEscape).join(','));
  }

  return lines.join('\n') + '\n';
}

function getB2bSummary() {
  const totalShops = db.prepare('SELECT COUNT(*) AS c FROM b2b_shop_prospects').get().c;
  const totalDrafts = db.prepare('SELECT COUNT(*) AS c FROM b2b_outreach_drafts').get().c;
  const pendingDrafts = db.prepare("SELECT COUNT(*) AS c FROM b2b_outreach_drafts WHERE status = 'draft'").get().c;
  const appliedShops = db.prepare("SELECT COUNT(*) AS c FROM b2b_shop_prospects WHERE status = 'inbound_applied'").get().c;
  return {
    total_shops: totalShops,
    applied_shops: appliedShops,
    total_drafts: totalDrafts,
    pending_drafts: pendingDrafts
  };
}

module.exports = {
  seedVerifiedB2bShopsIfEmpty,
  listB2bProspects,
  createB2bProspect,
  updateB2bProspect,
  exportB2bShopsCsv,
  generateB2bDonorMatchDrafts,
  listB2bDrafts,
  updateB2bDraftStatus,
  handleWholesaleApplication,
  generateCarPartIproFeedCsv,
  getB2bSummary
};
