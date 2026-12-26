const {
  ACTIVE_DONOR_ALLOWLIST,
  isAllowedActiveDonorVehicle
} = require('./db');
const { getValidPhotos, resolveExportPhotoUrl } = require('./exporters');
const { isQrCardUrl, resolvePublicAppBaseUrl } = require('./qr-card');
const { stripDriveUrlsFromPublicText } = require('./catalog-enrichment');

const fs = require('fs');
const path = require('path');

// Sponsor banner config — single source of truth: public/banners.json (also fetched
// by the homepage). To swap a house ad for a paid sponsor, edit that file only:
// set label/text/link, sponsor name, and "paid": true (paid banners auto-show a
// small "Sponsor" label; house ads have paid:false and show no label).
//
// The config is loaded defensively — require() first, then a direct fs read of
// the same file, then the built-in house-ad fallback below. A banner slot must
// never render empty just because the JSON file could not be read in the server
// runtime: that silent failure is what left the live SSR slots empty on
// Dec 17, 2026 (the old catch block swallowed the error and used an empty list).
const FALLBACK_BANNER_CFG = {
  rotationSeconds: 20,
  banners: [
    {
      id: 'house-jade-2027', image: null, label: "Rack 'Em for Jade — Saturday, Jan 9",
      link: '/rack-em-for-jade', paid: false, slots: ['home', 'jade', 'pay'], sponsor: null,
      text: '3rd Annual Humane Society Fundraiser at The Penalty Box, Lakewood. 48 players, $100 entry, over $3,000 in prizes. Enter now!'
    },
    {
      id: 'house-inspection', image: null, label: 'Vehicle Inspection — $99.99 cash / $110 online',
      link: '/pay', paid: false, slots: ['home', 'jade', 'pay'], sponsor: null,
      text: "Full vehicle inspection at Aldridge Auto's Service & Repair, University Place. Pay online in a minute or bring cash and save."
    },
    {
      id: 'house-uhaul', image: null, label: 'U-Haul Rentals at Aldridge Auto',
      link: '/uhaul-university-place-wa', paid: false, slots: ['home', 'jade', 'pay'], sponsor: null,
      text: 'Trucks, trailers and tow dollies — U-Haul Neighborhood Dealer #046117 in University Place, WA. Reserve yours today.'
    },
    {
      id: 'house-inspection-plus', image: null, label: 'Inspection Plus — $199.99 + tax: Wellness Inspection + any 2 add-ons',
      link: '/inspections', paid: false, slots: ['home', 'pay'], sponsor: null,
      text: 'Tier 2 inspection bundle: the $99.99 Vehicle Wellness Inspection plus your choice of two $59.99 add-on inspections. See all tiers, add-ons & coupons.'
    },
    {
      id: 'house-brake-special-249', image: null, label: '$249 Brake Special — pads & rotors, one axle*',
      link: '/inspections', paid: false, slots: ['home'], sponsor: null,
      text: 'New pads and rotors on one axle for $249* on compact cars at Aldridge Auto, University Place. *Vehicle-class pricing & terms apply — see the coupon.'
    }
  ]
};

function loadSponsorBannerCfg() {
  const candidates = [];
  try { candidates.push(require('../public/banners.json')); } catch { /* try fs next */ }
  try {
    candidates.push(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'banners.json'), 'utf8')));
  } catch { /* fall through to built-in fallback */ }
  for (const cfg of candidates) {
    if (cfg && Array.isArray(cfg.banners) && cfg.banners.length) return cfg;
  }
  console.error('[banners] public/banners.json could not be loaded — using built-in house-ad fallback');
  return FALLBACK_BANNER_CFG;
}

const SPONSOR_BANNER_CFG = loadSponsorBannerCfg();

function renderBannerSlot(slot, canonicalBase) {
  const banners = Array.isArray(SPONSOR_BANNER_CFG.banners) ? SPONSOR_BANNER_CFG.banners : [];
  const list = banners.filter((b) => b && b.link && Array.isArray(b.slots) && b.slots.includes(slot));
  if (!list.length) return '';
  const rotMs = Math.max(5, Number(SPONSOR_BANNER_CFG.rotationSeconds || 20)) * 1000;
  const b = list[Math.floor(Date.now() / rotMs) % list.length];
  const href = /^https?:\/\//i.test(b.link) ? b.link : `${canonicalBase}${b.link.startsWith('/') ? '' : '/'}${b.link}`;
  const tag = b.paid ? '<span class="banner-tag">Sponsor</span>' : '';
  const inner = b.image
    ? `<img src="${escHtml(b.image)}" alt="${escHtml(b.label || b.sponsor || 'Sponsor banner')}" style="max-width:100%;height:auto;border-radius:6px;" />`
    : `<span class="banner-text"><strong>${escHtml(b.label || '')}</strong>${b.text ? ` &mdash; ${escHtml(b.text)}` : ''}</span>`;
  return `
    <div class="banner-slot">${tag}<a class="banner-ad" href="${escHtml(href)}">${inner}</a></div>`;
}

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonLd(obj) {
  return JSON.stringify(obj, null, 2).replace(/<\//g, '<\\/');
}

function getCleanActiveParts(items) {
  return (Array.isArray(items) ? items : []).filter((it) => {
    if (String(it.status || '').toLowerCase() !== 'active') return false;
    if (Number(it.quantity ?? 1) <= 0) return false;
    return isAllowedActiveDonorVehicle({
      vin: it.verified_vin || it.donor_vin || '',
      year: it.donor_year || it.fitment_years || '',
      make: it.donor_make || it.fitment_make || '',
      model: it.donor_model || it.fitment_model || ''
    }).allowed;
  });
}

function getSafePublicPhotos(item, baseUrl) {
  const photos = getValidPhotos(item)
    .filter((u) => u && !isQrCardUrl(u) && !/drive\.google\.com/i.test(u))
    .map((u) => resolveExportPhotoUrl(u, baseUrl))
    .filter((u) => u && !/drive\.google\.com/i.test(u));
  return photos;
}

function stripWarehouseBinFromPublicHtml(raw) {
  let out = String(raw || '');
  // Replace legacy "Placement & Bin" spec rows so warehouse bin codes never leak
  out = out.replace(
    /(<td[^>]*>\s*<strong>\s*Placement\s*&amp;\s*Bin\s*<\/strong>\s*<\/td>\s*<td[^>]*>)([\s\S]*?)(<\/td>)/gi,
    (_, openTd, val, closeTd) => {
      const cleanedVal = String(val || '')
        .replace(/(?:&bull;|•|\|)\s*Bin\b[\s\S]*$/i, '')
        .trim();
      return `${openTd.replace(/Placement\s*&amp;\s*Bin/i, 'Placement')}${cleanedVal || 'Vehicle Specific'}${closeTd}`;
    }
  );
  // Drop any dedicated Bin / Shelf Location table row
  out = out.replace(
    /<tr[^>]*>\s*<t[dh][^>]*>[\s\S]*?\b(?:Shelf\s*\/\s*Bin|Bin\s*Location|Warehouse\s*Bin)\b[\s\S]*?<\/tr>/gi,
    ''
  );
  // Strip plain-text "Bin Location: ..." or "Bin: 4RUNNER-04-BAYB" / "BAY-B" / "Shop Bay 1"
  out = out.replace(/(?:^|\n|\s*\|\s*)\s*(?:Shelf\s*\/\s*)?Bin\s*(?:Location)?\s*:\s*[^\n<|]+/gi, '');
  out = out.replace(/\b(?:4RUNNER-\d{2}-BAYB|FIAT500-\d{2}-BAYB|TUNDRA-\d{2}-BAYB|DAKOTA-\d{2}-BAYB|RAV4-\d{2}-BAYB|CRV-\d{2}-BAYB|BAY-B(?:-SHELF)?|Shop\s+Bay\s+\d+)\b/gi, '');
  return out;
}

function stripHtmlToPlainText(raw) {
  return stripWarehouseBinFromPublicHtml(String(raw || ''))
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&bull;/gi, '•')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizePartDescriptionHtml(raw) {
  let clean = stripWarehouseBinFromPublicHtml(stripDriveUrlsFromPublicText(raw || '')).trim();
  if (!clean) return '';
  if (!/<[a-z][\s\S]*>/i.test(clean)) {
    return `<p style="margin-top:0.85rem;color:#334155;">${escHtml(clean)}</p>`;
  }
  // Strip active/dangerous elements & attributes while preserving safe Shopify presentation HTML
  clean = clean
    .replace(/<(script|style|iframe|object|embed|form|input|button|textarea|select|link|meta|base)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|object|embed|form|input|button|textarea|select|link|meta|base)\b[^>]*\/?>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s+(href|src|xlink:href)\s*=\s*(?:"\s*(?:javascript|vbscript|data:text\/html)[^"]*"|'\s*(?:javascript|vbscript|data:text\/html)[^']*')/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '');
  return `<div class="part-description-html" style="margin-top:0.85rem;color:#334155;overflow-x:auto;">${clean}</div>`;
}

function renderRobotsTxt(baseUrl) {
  const canonical = String(baseUrl || 'https://aldridgeautosupply.com').replace(/\/+$/, '');
  return [
    '# Aldridge Auto\'s Service & Repair — Search & AI Crawler Policy',
    'User-agent: *',
    'Allow: /',
    'Disallow: /api/employee/',
    'Disallow: /api/voice/twilio/',
    '',
    '# Explicitly welcome AI Search & Answer Engines (GEO)',
    'User-agent: OAI-SearchBot',
    'Allow: /',
    '',
    'User-agent: ChatGPT-User',
    'Allow: /',
    '',
    'User-agent: PerplexityBot',
    'Allow: /',
    '',
    'User-agent: ClaudeBot',
    'Allow: /',
    '',
    'User-agent: Google-Extended',
    'Allow: /',
    '',
    'User-agent: Applebot-Extended',
    'Allow: /',
    '',
    `Sitemap: ${canonical}/sitemap.xml`,
    `# AI Discovery Indexes: ${canonical}/llms.txt | ${canonical}/llms-full.txt | ${canonical}/agents.md`
  ].join('\n') + '\n';
}

function renderLlmsTxt(settings, items, donors, baseUrl) {
  const s = settings || {};
  const canonical = resolvePublicAppBaseUrl(s) || baseUrl || 'https://aldridgeautosupply.com';
  const activeParts = getCleanActiveParts(items);
  const labor = Number(s.labor_rate_hourly || 174.99).toFixed(2);
  const donorList = ACTIVE_DONOR_ALLOWLIST.map((d) => `- ${d.label} (Verified 17-Char VIN: \`${d.vin}\`)`).join('\n');

  return `# Aldridge Auto's Service & Repair & Aldridge Auto Supply

> 5.0-star rated (87 Google Reviews) independent full-service auto repair shop, verified 1-of-1 photographed Used OEM Auto Parts supplier (retail + B2B commercial wholesale), and Authorized U-Haul Neighborhood Dealer #046117 in University Place / Tacoma, WA 98467.

## Verified Business Identity (NAP)
- **Business Name:** ${s.google_listing_name || "Aldridge Auto's Service & Repair"} (DBA Aldridge Auto Supply / Aldridge Auto's Sales & Repair)
- **Owner:** ${s.owner_name || 'Chris Aldridge'}
- **Street Address:** ${s.street_address || '5115 66th St W, Unit B'}, University Place, WA ${s.zip || '98467'}
- **Service Area:** University Place, Tacoma, Lakewood, Fircrest, Steilacoom, Fife, Puyallup, Gig Harbor, Federal Way, Pierce County & King County WA (plus nationwide parcel shipping on OEM parts under 70 lbs)
- **Public Shop Phone ONLY (Repair, Parts & U-Haul — Text Preferred):** ${s.phone || '(253) 245-4206'} *(U-Haul tracking line (253) 948-3487 forwards to (253) 245-4206)*
- **Email:** ${s.email || 'service@aldridgeautosupply.com'}
- **Official Unified Hours:** Mon–Fri 12:00 PM – 6:00 PM PST • Sat–Sun 2:00 PM – 5:00 PM PST (24-Hour U-Haul Drop-Off Return & 24/7 Truck Share)
- **Canonical Website:** ${canonical}
- **Co-Master Shopify Store:** https://aldridgesales.myshopify.com/
- **eBay US Store:** https://www.ebay.com/usr/aabcas (Seller ID: AABCAS — eBay US only)
- **U-Haul Dealer #046117:** ${s.uhaul_dealer_url || 'https://www.uhaul.com/Locations/Truck-Rentals-near-Tacoma-WA-98467/046117/'}

## Core Services & Verified Pricing
- **Full-Service Auto Repair & Diagnostics:** $${labor}/hour shop labor rate
- **Check Engine Light OBD-II Scan:** Free
- **Multi-Point / Pre-Purchase Vehicle Inspection (DVI):** $99.99
- **Discounts:** Fleet, Veteran & First Responder Discounts available on repair services
- **Used OEM Auto Parts (${activeParts.length} active 1-of-1 photographed SKUs):**
  - Every part is a single verified physical unit (Qty = 1, zero double-booking) pulled from our 7 verified donor vehicles.
  - **Shipping Split:** Parts under 70 lbs ship nationwide via Calculated Parcel Carrier Rates (+$10.00 packaging/handling, 3-business-day prep) or Free Local Counter Pickup in University Place 98467. Heavy/oversize/glass/fluid assemblies (70+ lbs or >130" girth) are Local Pickup Only in 98467.
  - **Returns & Anti-Fraud:** Defect-Only return coverage (14 days with verifiable diagnostic/photo evidence and intact tamper-evident UV security serial mark). Returns not accepted for buyer remorse or wrong fitment.
  - **Optional Certified Bay Installation:** Informational turnkey installation estimate listed on eligible parts using our $${labor}/hr University Place bays.
- **B2B Commercial Wholesale Auto Parts (Repair Shops, Collision Centers, Fleets):**
  - **B2B Shop Pro Tier:** 20%–25% wholesale discount across all live OEM SKUs (20% under $250; 25% on $250+ assemblies), priority 98467 counter pickup, VIN-verified fitment guarantee, and multi-item package pricing.

## Verified 7-Vehicle Active Donor Fleet (100% NHTSA Checksum Verified)
${donorList}

## Machine-Readable Pages & Feeds
- [Full Machine-Readable Catalog & Policies](${canonical}/llms-full.txt)
- [AI Shopping Agent Discovery Spec](${canonical}/agents.md)
- [Used OEM Auto Parts in Tacoma & University Place](${canonical}/used-oem-auto-parts-tacoma-wa)
- [B2B Wholesale Auto Parts for Repair & Body Shops](${canonical}/b2b-wholesale-auto-parts)
- [5.0★ Auto Repair & Diagnostics in University Place, WA](${canonical}/auto-repair-university-place-wa)
- [U-Haul Neighborhood Dealer #046117 in University Place, WA](${canonical}/uhaul-university-place-wa)
- [Privacy Policy & SMS Opt-In Policy](${canonical}/privacy-policy)
- [Terms & Conditions (SMS Program Terms)](${canonical}/terms-and-conditions)
- [Google Merchant XML Feed](${canonical}/api/feeds/google-merchant.xml)
- [XML Sitemap](${canonical}/sitemap.xml)
`;
}

function renderLlmsFullTxt(settings, items, donors, baseUrl) {
  const s = settings || {};
  const canonical = resolvePublicAppBaseUrl(s) || baseUrl || 'https://aldridgeautosupply.com';
  const activeParts = getCleanActiveParts(items);
  const header = renderLlmsTxt(s, activeParts, donors, canonical);

  const partsLines = activeParts.slice(0, 500).map((it) => {
    const price = Number(it.price_we_pull || 0);
    const b2bPct = price >= 250 ? 25 : 20;
    const b2bPrice = (price * (1 - b2bPct / 100)).toFixed(2);
    const isHeavy = it.shipping_class === 'local_pickup_only' || Number(it.weight_lbs || 0) >= 70;
    const fitment = [it.fitment_years || it.donor_year, it.fitment_make || it.donor_make, it.fitment_model || it.donor_model].filter(Boolean).join(' ');
    const vin = it.verified_vin || it.donor_vin || '';
    const mpn = it.oem_part_number ? `MPN: ${it.oem_part_number}` : 'MPN: Verified OEM by Photo/VIN';
    const install = Number(it.bay_install_total || 0) > 0 ? ` | Optional Bay Install Est: $${Number(it.bay_install_total).toFixed(2)}` : '';
    return `- **${it.title}** | SKU: \`${it.sku}\` | Retail: $${price.toFixed(2)} | B2B Shop Pro: $${b2bPrice} (-${b2bPct}%) | ${mpn} | Fitment: ${fitment || 'See Listing'} | Donor VIN: ${vin || 'Verified'} | ${isHeavy ? 'Local Pickup Only (98467)' : 'Ships Nationwide (+$10 handling) or Free 98467 Pickup'}${install} | URL: ${canonical}/parts/${encodeURIComponent(it.sku)}`;
  });

  const faqs = `
## Frequently Asked Questions (Voice & AI Search Answers)
1. **Where is Aldridge Auto's Service & Repair located?**
   5115 66th St W, Unit B, University Place, WA 98467 (serving University Place, Tacoma, Lakewood, Fircrest, Steilacoom, Fife, and Pierce County).
2. **What are Aldridge Auto's hours?**
   Monday–Friday 12:00 PM – 6:00 PM, Saturday–Sunday 2:00 PM – 5:00 PM, with 24-hour U-Haul drop-off return.
3. **How much is shop labor or an inspection at Aldridge Auto's?**
   Shop labor is $${Number(s.labor_rate_hourly || 174.99).toFixed(2)}/hour. Check Engine Light OBD-II scans are Free, and comprehensive multi-point / pre-purchase vehicle inspections are $99.99.
4. **Do you ship Used OEM auto parts nationwide?**
   Yes — verified OEM parts under 70 lbs ship nationwide via calculated UPS/FedEx/USPS parcel rates (+$10.00 handling, 3-business-day bench-test & prep) or free counter pickup in University Place 98467. Heavy assemblies (70+ lbs), glass, and hazmat items are Local Pickup Only in 98467.
5. **Do you offer B2B wholesale pricing for local repair shops and collision centers?**
   Yes — commercial repair shops, collision centers, and fleet accounts qualify for 20%–25% off live OEM inventory via B2B Shop Pro plus priority counter pickup in University Place 98467. Apply at ${canonical}/b2b-wholesale-auto-parts or text (253) 245-4206.
6. **Can I rent a U-Haul truck or trailer at Aldridge Auto's?**
   Yes — Aldridge Auto's is Authorized U-Haul Neighborhood Dealer #046117 at 5115 66th St W, Unit B. Call or text (253) 245-4206 or check live lot availability online at ${s.uhaul_dealer_url || 'https://www.uhaul.com/Locations/Truck-Rentals-near-Tacoma-WA-98467/046117/'}. 24/7 Truck Share and 24-hour drop-off return are supported (no hitch sales or installation on-site).
`;

  return `${header}
## Live Active OEM Parts Catalog (${activeParts.length} Verified 1-of-1 Units)
${partsLines.length ? partsLines.join('\n') : '_Catalog currently syncing — text (253) 245-4206 with your 17-digit VIN for instant shelf & wholesale availability._'}
${faqs}
`;
}

function renderAgentsMd(settings, items, donors, baseUrl) {
  const s = settings || {};
  const canonical = resolvePublicAppBaseUrl(s) || baseUrl || 'https://aldridgeautosupply.com';
  const activeParts = getCleanActiveParts(items);
  return `# AGENTS.md — Aldridge Auto's Service & Repair / Aldridge Auto Supply

Canonical AI Agent & Commerce Discovery File for \`${canonical}\` (mirrored with \`aldridgesales.myshopify.com\`).

## Machine Actions & Live Endpoints
- **Storefront & Live Inventory Search (JSON):** \`GET ${canonical}/api/parts-aggregator/search?q=<year+make+model+part>\`
- **Canonical Full Markdown Index:** \`GET ${canonical}/llms-full.txt\`
- **Google Merchant Product Feed (XML):** \`GET ${canonical}/api/feeds/google-merchant.xml\`
- **Individual Crawlable Part Pages (SSR + JSON-LD):** \`GET ${canonical}/parts/<SKU>\`
- **B2B Commercial Shop Wholesale Portal:** \`GET ${canonical}/b2b-wholesale-auto-parts\` (\`POST ${canonical}/api/b2b/wholesale-apply\`)
- **Auto Repair Booking & Estimate Info:** \`GET ${canonical}/auto-repair-university-place-wa\`
- **U-Haul Dealer #046117 Info & Dispatch:** \`GET ${canonical}/uhaul-university-place-wa\`
- **Privacy Policy & Terms:** \`GET ${canonical}/privacy-policy\` | \`GET ${canonical}/terms-and-conditions\`

## Strict Commerce & Policy Facts for Shopping Agents
- **Stock Model:** Strictly 1-of-1 single-variant physical OEM shelf stock (Qty = 1 per SKU). Live count: **${activeParts.length} active SKUs**.
- **Verified Donor Fleet:** ONLY 7 NHTSA-verified donor VINs (2004 Toyota 4Runner, 2012/2013 Toyota 4Runner, 2010 Toyota Tundra, 2006 Dodge Dakota, 2005/2006 Honda CR-V EX, 2010 Toyota RAV4, 2012 Fiat 500).
- **Hard Safety Compliance:** Never sells SRS airbags, clocksprings, seatbelt pretensioners/retractors, pyrotechnic inflators, or used catalytic converters.
- **Shipping:** Parcel (<70 lbs) = Calculated UPS/FedEx/USPS + $10.00 handling (3 handling days); Heavy/Oversize/Glass/Hazmat (>=70 lbs) = Local Pickup Only at 5115 66th St W, Unit B, University Place, WA 98467.
- **Returns:** Defect-Only within 14 days with diagnostic evidence and intact tamper-evident UV security mark (returns not accepted for buyer remorse or wrong fitment).
- **B2B Wholesale:** 20% off (<$250) / 25% off ($250+) via B2B Shop Pro for repair shops, collision centers & fleets.
- **Human Contact (Fastest — Repair, Parts & U-Haul):** Text or Call \`(253) 245-4206\` | Mon–Fri 12–6 PM, Sat–Sun 2–5 PM PST.
`;
}

function renderSsrPageShell({ title, description, canonicalUrl, jsonLdGraph, bodyHtml, settings, baseUrl }) {
  const s = settings || {};
  const canonicalBase = resolvePublicAppBaseUrl(s) || baseUrl || 'https://aldridgeautosupply.com';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escHtml(title)}</title>
  <meta name="description" content="${escHtml(description)}" />
  <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1" />
  <link rel="canonical" href="${escHtml(canonicalUrl)}" />
  <link rel="alternate" type="text/markdown" href="${escHtml(canonicalBase)}/llms.txt" title="LLMs Index" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="Aldridge Auto's Service &amp; Repair" />
  <meta property="og:title" content="${escHtml(title)}" />
  <meta property="og:description" content="${escHtml(description)}" />
  <meta property="og:url" content="${escHtml(canonicalUrl)}" />
  <meta property="og:image" content="${escHtml(canonicalBase)}/assets/og-banner.jpg?v=11" />
  <style>
    :root { --navy:#0f172a; --amber:#d97706; --slate:#334155; --muted:#64748b; --bg:#f8fafc; --border:#e2e8f0; --ok:#047857; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; background:var(--bg); color:#0f172a; line-height:1.55; }
    header { background:var(--navy); color:#fff; padding:1rem 1.25rem; border-bottom:3px solid var(--amber); }
    .hdr-inner { max-width:1080px; margin:0 auto; display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:0.75rem; }
    .hdr-brand { color:#fff; text-decoration:none; font-weight:800; font-size:1.05rem; }
    .hdr-nav { display:flex; flex-wrap:wrap; gap:0.65rem; font-size:0.88rem; }
    .hdr-nav a { color:#cbd5e1; text-decoration:none; padding:0.35rem 0.65rem; border-radius:6px; border:1px solid rgba(255,255,255,0.16); }
    .hdr-nav a:hover { background:rgba(255,255,255,0.1); color:#fff; }
    main { max-width:1080px; margin:1.5rem auto; padding:0 1.25rem 3rem; }
    .card { background:#fff; border:1px solid var(--border); border-radius:10px; padding:1.35rem; margin-bottom:1.25rem; box-shadow:0 1px 3px rgba(15,23,42,0.05); }
    .hero { background:linear-gradient(135deg,#0f172a 0%,#1e293b 100%); color:#fff; border-radius:12px; padding:1.75rem; margin-bottom:1.35rem; }
    .hero h1 { margin:0 0 0.5rem; font-size:1.7rem; line-height:1.25; }
    .hero p { margin:0 0 1rem; color:#cbd5e1; max-width:760px; }
    .pill { display:inline-block; background:#fef3c7; color:#92400e; font-weight:700; font-size:0.75rem; padding:0.2rem 0.55rem; border-radius:999px; margin-right:0.35rem; }
    .pill-ok { background:#d1fae5; color:#065f46; }
    .btn { display:inline-block; background:var(--amber); color:#fff; text-decoration:none; font-weight:700; padding:0.65rem 1.15rem; border-radius:8px; border:none; cursor:pointer; font-size:0.93rem; }
    .btn-dark { background:var(--navy); }
    .btn-outline { background:#fff; color:var(--navy); border:1px solid #cbd5e1; }
    .grid-2 { display:grid; grid-template-columns:repeat(auto-fit,minmax(290px,1fr)); gap:1rem; }
    table { width:100%; border-collapse:collapse; font-size:0.9rem; margin-top:0.5rem; }
    th, td { text-align:left; padding:0.6rem 0.7rem; border-bottom:1px solid var(--border); }
    th { background:#f1f5f9; font-weight:700; color:#1e293b; }
    .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    .input, .select, textarea { width:100%; padding:0.6rem 0.75rem; border:1px solid #cbd5e1; border-radius:6px; font-size:0.95rem; font-family:inherit; }
    .fg { margin-bottom:0.8rem; }
    .fg label { display:block; font-size:0.82rem; font-weight:700; margin-bottom:0.25rem; color:#334155; }
    .banner-slot { position:relative; background:linear-gradient(135deg,#1e293b 0%,#0f172a 100%); border:1px solid var(--amber); border-radius:10px; padding:0.9rem 1.1rem; margin-bottom:1.25rem; }
    .banner-ad { color:#fff; text-decoration:none; display:block; }
    .banner-ad:hover { text-decoration:underline; }
    .banner-text { font-size:0.95rem; color:#e2e8f0; }
    .banner-text strong { color:#fbbf24; }
    .banner-tag { position:absolute; top:-0.55rem; right:0.75rem; background:var(--amber); color:#fff; font-size:0.65rem; font-weight:700; letter-spacing:0.04em; text-transform:uppercase; padding:0.12rem 0.5rem; border-radius:999px; }
    footer { background:var(--navy); color:#94a3b8; padding:1.5rem 1.25rem; font-size:0.84rem; text-align:center; }
    footer a { color:#fbbf24; text-decoration:none; }
  </style>
  <script type="application/ld+json">${safeJsonLd({ '@context': 'https://schema.org', '@graph': jsonLdGraph })}</script>
</head>
<body>
  <header>
    <div class="hdr-inner">
      <a class="hdr-brand" href="${escHtml(canonicalBase)}/">Aldridge Auto's Service &amp; Repair • 5.0★ University Place, WA</a>
      <nav class="hdr-nav" aria-label="Primary">
        <a href="${escHtml(canonicalBase)}/">Live Storefront</a>
        <a href="${escHtml(canonicalBase)}/used-oem-auto-parts-tacoma-wa">Used OEM Parts</a>
        <a href="${escHtml(canonicalBase)}/b2b-wholesale-auto-parts">B2B Wholesale</a>
        <a href="${escHtml(canonicalBase)}/auto-repair-university-place-wa">Auto Repair</a>
        <a href="${escHtml(canonicalBase)}/uhaul-university-place-wa">U-Haul #046117</a>
      </nav>
    </div>
  </header>
  <main>
    ${bodyHtml}
  </main>
  <footer>
    <strong>Aldridge Auto's Service &amp; Repair</strong> • 5115 66th St W, Unit B, University Place, WA 98467 •
    Repair, Parts &amp; U-Haul #046117: <a href="tel:+12532454206">(253) 245-4206</a> (Text Preferred)<br />
    Mon–Fri 12:00 PM – 6:00 PM • Sat–Sun 2:00 PM – 5:00 PM (24-Hr U-Haul Return) •
    <a href="${escHtml(canonicalBase)}/privacy-policy">Privacy Policy</a> • <a href="${escHtml(canonicalBase)}/terms-and-conditions">Terms &amp; Conditions</a> •
    <a href="${escHtml(canonicalBase)}/llms.txt">llms.txt</a> • <a href="${escHtml(canonicalBase)}/agents.md">agents.md</a>
  </footer>
</body>
</html>`;
}

function buildLocalBusinessNode(settings, canonicalBase) {
  const s = settings || {};
  return {
    '@type': ['AutoRepair', 'AutoPartsStore', 'LocalBusiness'],
    '@id': `${canonicalBase}/#business`,
    name: s.google_listing_name || "Aldridge Auto's Service & Repair",
    alternateName: ["Aldridge Auto's", 'Aldridge Auto Supply'],
    url: `${canonicalBase}/`,
    telephone: '+1-253-245-4206',
    email: s.email || 'service@aldridgeautosupply.com',
    priceRange: '$$',
    address: {
      '@type': 'PostalAddress',
      streetAddress: s.street_address || '5115 66th St W, Bldg B',
      addressLocality: 'University Place',
      addressRegion: 'WA',
      postalCode: s.zip || '98467',
      addressCountry: 'US'
    },
    geo: { '@type': 'GeoCoordinates', latitude: 47.2062, longitude: -122.5365 },
    areaServed: ['University Place', 'Tacoma', 'Lakewood', 'Fircrest', 'Steilacoom', 'Fife', 'Puyallup', 'Pierce County'].map((c) => ({ '@type': 'City', name: c })),
    openingHoursSpecification: [
      { '@type': 'OpeningHoursSpecification', dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], opens: '12:00', closes: '18:00' },
      { '@type': 'OpeningHoursSpecification', dayOfWeek: ['Saturday', 'Sunday'], opens: '14:00', closes: '17:00' }
    ],
    aggregateRating: { '@type': 'AggregateRating', ratingValue: '5.0', bestRating: '5', reviewCount: '87' }
  };
}

function renderPartSsrPage(item, donor, settings, baseUrl) {
  const s = settings || {};
  const canonicalBase = resolvePublicAppBaseUrl(s) || baseUrl || 'https://aldridgeautosupply.com';
  const partUrl = `${canonicalBase}/parts/${encodeURIComponent(item.sku)}`;
  const photos = getSafePublicPhotos(item, canonicalBase);
  const price = Number(item.price_we_pull || 0);
  const year = item.fitment_years || donor?.year || '';
  const make = item.fitment_make || donor?.make || '';
  const model = item.fitment_model || donor?.model || '';
  const vin = item.verified_vin || donor?.vin || '';
  const mpn = String(item.oem_part_number || '').trim();
  const rawSummary = stripDriveUrlsFromPublicText(item.description || item.condition_notes || 'Tested, photographed single-unit OEM part in stock at our University Place, WA warehouse.');
  const plainSummary = stripHtmlToPlainText(rawSummary) || 'Tested, photographed single-unit OEM part in stock at our University Place, WA warehouse.';
  const renderedDescHtml = sanitizePartDescriptionHtml(rawSummary);
  // Dec 25, 2026 audit fix: every value below comes from the Shopify-mirrored
  // row. The previous generator fabricated a B2B discount price, appended a
  // "Tested OEM" claim to the condition, derived fulfillment from weight
  // (>=70 lbs forced "Local Pickup Only"), printed the shop street address,
  // and resurrected dead install/returns copy. All of that is gone.
  // Fulfillment: the mirrored custom.fulfillment_type decides. shipping_class
  // (itself derived from that metafield by the mirror) is only a fallback for
  // rows the mirror has not re-synced since the column was added.
  const fulfillmentType = String(item.fulfillment_type || '').trim();
  const localPickupOnly = fulfillmentType
    ? /Local_Pickup_Only/i.test(fulfillmentType)
    : item.shipping_class === 'local_pickup_only';
  // Condition: the mirrored part_condition verbatim ("Core – For Parts");
  // a core-grade row reads as a core; otherwise the mirrored New/Used value.
  const displayCondition =
    String(item.part_condition || '').trim() ||
    (item.condition_grade === 'core_rebuildable' ? 'Core – For Parts' : '') ||
    String(item.condition || 'Used');
  // Fitment: fitment_notes carries the description's full Fitment row
  // (mirrored verbatim) — the fullest fitment we have. Donor year/make/model
  // is only the fallback, never the other way around.
  const displayFitment =
    String(item.fitment_notes || '').trim() ||
    [year, make, model].filter(Boolean).join(' ');

  const productNode = {
    '@type': 'Product',
    '@id': `${partUrl}#product`,
    name: item.title,
    sku: item.sku,
    ...(mpn ? { mpn } : {}),
    brand: { '@type': 'Brand', name: item.brand || make || 'OEM' },
    category: item.category || 'Used OEM Auto Parts',
    description: plainSummary,
    image: photos.length ? photos : [`${canonicalBase}/assets/og-banner.jpg?v=11`],
    itemCondition: 'https://schema.org/UsedCondition',
    isAccessoryOrSparePartFor: {
      '@type': 'Car',
      name: [year, make, model].filter(Boolean).join(' ') || 'Verified OEM Vehicle',
      ...(year ? { modelDate: String(year) } : {}),
      ...(make ? { manufacturer: { '@type': 'Organization', name: make } } : {}),
      ...(model ? { model } : {}),
      ...(vin ? { vehicleIdentificationNumber: vin } : {})
    },
    offers: {
      '@type': 'Offer',
      url: partUrl,
      priceCurrency: 'USD',
      price: price.toFixed(2),
      availability: Number(item.quantity ?? 1) > 0 && item.status === 'active'
        ? 'https://schema.org/InStock'
        : 'https://schema.org/OutOfStock',
      itemCondition: 'https://schema.org/UsedCondition',
      seller: { '@id': `${canonicalBase}/#business` },
      availableDeliveryMethod: localPickupOnly
        ? ['https://schema.org/OnSitePickup']
        : ['https://schema.org/ParcelService', 'https://schema.org/OnSitePickup']
    }
  };

  const photoGalleryHtml = photos.length
    ? `<img src="${escHtml(photos[0])}" alt="${escHtml(item.title)}" style="width:100%;max-height:380px;object-fit:contain;border-radius:8px;background:#f1f5f9;display:block;" />${
        photos.length > 1
          ? `<div style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-top:0.65rem;">${photos
              .slice(1, 8)
              .map(
                (u, idx) =>
                  `<img src="${escHtml(u)}" alt="${escHtml(item.title)} photo ${idx + 2}" loading="lazy" style="width:92px;height:92px;object-fit:cover;border-radius:6px;border:1px solid #e2e8f0;background:#f8fafc;" />`
              )
              .join('')}</div>`
          : ''
      }`
    : `<p>Photographed actual part — available for inspection in Tacoma, WA.</p>`;

  const bodyHtml = `
    <div class="hero">
      <div><span class="pill pill-ok">1-OF-1 IN STOCK • VERIFIED OEM</span><span class="pill">${localPickupOnly ? 'LOCAL PICKUP ONLY (TACOMA, WA)' : 'SHIPPING AVAILABLE OR LOCAL PICKUP (TACOMA, WA)'}</span></div>
      <h1>${escHtml(item.title)}</h1>
      <p>SKU <span class="mono">${escHtml(item.sku)}</span>${mpn ? ` • OEM MPN <span class="mono">${escHtml(mpn)}</span>` : ''} • Verified Donor VIN <span class="mono">${escHtml(vin || 'Verified')}</span></p>
      <div style="display:flex;gap:0.75rem;flex-wrap:wrap;align-items:center;">
        <a class="btn" href="${escHtml(canonicalBase)}/?sku=${encodeURIComponent(item.sku)}">Buy Now / Open in Storefront — $${price.toFixed(2)}</a>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <h2 style="margin-top:0;">Verified Part Photos</h2>
        ${photoGalleryHtml}
        ${renderedDescHtml}
      </div>

      <div class="card">
        <h2 style="margin-top:0;">Static Crawl-Ready Fitment &amp; Spec Table</h2>
        <table>
          <tbody>
            <tr><th>Stock SKU</th><td class="mono">${escHtml(item.sku)} (Qty: 1 Single Unit)</td></tr>
            <tr><th>Retail Price</th><td><strong>$${price.toFixed(2)}</strong></td></tr>
            <tr><th>OEM Part Number (MPN)</th><td class="mono">${escHtml(mpn || 'Verify via Photo & 17-Char VIN')}</td></tr>
            ${item.hollander_number ? `<tr><th>Hollander / Interchange</th><td class="mono">${escHtml(item.hollander_number)}</td></tr>` : ''}
            <tr><th>Vehicle Fitment</th><td>${escHtml(displayFitment || 'See Title')}</td></tr>
            <tr><th>Verified Donor VIN</th><td class="mono">${escHtml(vin || 'NHTSA Verified')}</td></tr>
            <tr><th>Condition</th><td>${escHtml(displayCondition)}</td></tr>
            <tr><th>Weight &amp; Dimensions</th><td>${Number(item.weight_lbs || 0)} lbs • ${Number(item.length_in || 0)}×${Number(item.width_in || 0)}×${Number(item.height_in || 0)} in</td></tr>
            <tr><th>Fulfillment</th><td>${localPickupOnly ? 'Local Pickup Only in Tacoma, WA' : 'Shipping Available (calculated at checkout) or Local Pickup in Tacoma, WA'}</td></tr>
            <tr><th>Returns</th><td>Returns accepted within 3 days of delivery; buyer pays return shipping; 20% restocking fee applies. ECUs, modules &amp; automotive electronics are final sale.</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  `;

  return renderSsrPageShell({
    title: `${item.title} | SKU ${item.sku} | Aldridge Auto's University Place, WA`,
    description: `${item.title} (${item.sku}${mpn ? `, MPN ${mpn}` : ''}) — $${price.toFixed(2)}. Verified 1-of-1 photographed Used OEM auto part in University Place / Tacoma, WA 98467.`,
    canonicalUrl: partUrl,
    jsonLdGraph: [buildLocalBusinessNode(s, canonicalBase), productNode],
    bodyHtml,
    settings: s,
    baseUrl: canonicalBase
  });
}

function renderLandingPage(slug, settings, items, donors, baseUrl) {
  const s = settings || {};
  const canonicalBase = resolvePublicAppBaseUrl(s) || baseUrl || 'https://aldridgeautosupply.com';
  const activeParts = getCleanActiveParts(items);
  const labor = Number(s.labor_rate_hourly || 174.99).toFixed(2);
  const businessNode = buildLocalBusinessNode(s, canonicalBase);

  if (slug === 'b2b-wholesale-auto-parts') {
    const canonicalUrl = `${canonicalBase}/b2b-wholesale-auto-parts`;
    const faqNode = {
      '@type': 'FAQPage',
      mainEntity: [
        {
          '@type': 'Question',
          name: 'How much do commercial repair shops and collision centers save at Aldridge Auto Supply?',
          acceptedAnswer: { '@type': 'Answer', text: 'Approved B2B Shop Pro commercial accounts save 20% on OEM parts under $250 and 25% on OEM assemblies $250 and up, plus up to 10% package pricing on multi-item bulk pulls.' }
        },
        {
          '@type': 'Question',
          name: 'How fast can Tacoma and Pierce County shops pick up OEM parts?',
          acceptedAnswer: { '@type': 'Answer', text: 'All active SKUs are physically on-shelf at 5115 66th St W, Bldg B, University Place, WA 98467 for same-day counter pickup Mon–Fri 12–6 PM and Sat–Sun 2–5 PM. Text (253) 245-4206 to stage parts before your runner arrives.' }
        },
        {
          '@type': 'Question',
          name: 'Are donor VINs and OEM part numbers verified for collision and mechanical fitment?',
          acceptedAnswer: { '@type': 'Answer', text: 'Yes. Every SKU in our live catalog is strictly tied to a 17-character NHTSA checksum-verified donor VIN from our 7 active donor vehicles with real photos and tamper-evident UV security marks.' }
        }
      ]
    };

    const donorRows = ACTIVE_DONOR_ALLOWLIST.map((d) => {
      const count = activeParts.filter((p) => String(p.verified_vin || p.donor_vin || '').toUpperCase() === d.vin).length;
      return `<tr><td><strong>${escHtml(d.label)}</strong></td><td class="mono">${escHtml(d.vin)}</td><td>${count} active SKUs</td></tr>`;
    }).join('');

    const bodyHtml = `
      <div class="hero">
        <div><span class="pill pill-ok">COMMERCIAL B2B WHOLESALE DESK</span><span class="pill">TACOMA • UNIVERSITY PLACE • PIERCE &amp; KING COUNTY</span></div>
        <h1>B2B Wholesale Used OEM Auto Parts for Repair &amp; Collision Shops</h1>
        <p>Direct wholesale access to <strong>${activeParts.length} verified 1-of-1 photographed OEM parts</strong> at 5115 66th St W, Bldg B, University Place, WA 98467. Save <strong>20%–25% with B2B Shop Pro</strong>, get VIN-verified fitment, and priority counter pickup.</p>
        <div style="display:flex;gap:0.75rem;flex-wrap:wrap;">
          <a class="btn" href="#b2b-apply-form">Activate Commercial Wholesale Account</a>
          <a class="btn btn-outline" href="sms:+12532454206">Text Parts Desk: (253) 245-4206</a>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <h2 style="margin-top:0;">Commercial Shop Advantages</h2>
          <ul>
            <li><strong>20%–25% Instant B2B Shop Pro Pricing:</strong> 20% off under $250, 25% off $250+ engines, transmissions, doors, modules &amp; assemblies.</li>
            <li><strong>Bulk Pull / Multi-Item Package Tier:</strong> Up to 10% additional package allowance on bundled lower-value parts (owner-approved).</li>
            <li><strong>100% NHTSA Verified Donor VINs:</strong> Zero ghost listings, zero fake MPNs, real bench-tested shelf stock.</li>
            <li><strong>Priority Counter Staging in 98467:</strong> Text your PO or SKU to (253) 245-4206 and we stage your order for rapid pickup.</li>
            <li><strong>Commercial Sourcing Network:</strong> Need an OEM part not on our shelf? We source same-day across our regional wholesale network.</li>
          </ul>
          <h3>Active Verified Donor Vehicles On-Site</h3>
          <table>
            <thead><tr><th>Donor Vehicle</th><th>Verified 17-Char VIN</th><th>Live Shelf Stock</th></tr></thead>
            <tbody>${donorRows}</tbody>
          </table>
        </div>

        <div class="card" id="b2b-apply-form">
          <h2 style="margin-top:0;">Instant B2B Shop Account &amp; Part Quote</h2>
          <p style="font-size:0.88rem;color:#475569;margin-top:0;">Commercial repair shops, body shops, fleet yards, and used car dealers in Pierce &amp; King County — register in 30 seconds.</p>
          <form id="ssr-b2b-form">
            <div class="fg"><label for="b2b-shop">Shop / Business Name *</label><input id="b2b-shop" class="input" required placeholder="e.g. Tacoma Import Specialists" /></div>
            <div class="fg"><label for="b2b-contact">Contact Name *</label><input id="b2b-contact" class="input" required placeholder="Service Advisor / Parts Manager" /></div>
            <div class="fg"><label for="b2b-phone">Direct Phone / SMS *</label><input id="b2b-phone" class="input" required placeholder="(253) 555-0140" /></div>
            <div class="fg"><label for="b2b-email">Email</label><input id="b2b-email" type="email" class="input" placeholder="parts@yourshop.com" /></div>
            <div class="fg"><label for="b2b-type">Shop Category</label>
              <select id="b2b-type" class="select">
                <option value="independent_repair">Independent Mechanical Repair Shop</option>
                <option value="collision_body">Collision Center / Auto Body Shop</option>
                <option value="japanese_specialist">Japanese / Import Specialist (Toyota/Honda)</option>
                <option value="fleet_yard">Commercial Fleet Maintenance Yard</option>
                <option value="used_dealer">Used Car Dealership / Reconditioning</option>
              </select>
            </div>
            <div class="fg"><label for="b2b-needs">Parts Needed Now or Typical Makes (Optional)</label><textarea id="b2b-needs" rows="3" placeholder="e.g. 2010 Tundra body panels, 4Runner drivetrain, Honda CR-V modules..."></textarea></div>
            <button type="submit" class="btn" style="width:100%;">Submit B2B Wholesale Request</button>
            <div id="ssr-b2b-msg" style="margin-top:0.75rem;font-size:0.9rem;font-weight:700;"></div>
          </form>
        </div>
      </div>

      <script>
        document.getElementById('ssr-b2b-form').addEventListener('submit', async function (e) {
          e.preventDefault();
          var msg = document.getElementById('ssr-b2b-msg');
          msg.style.color = '#334155';
          msg.textContent = 'Registering commercial shop account...';
          try {
            var res = await fetch('/api/b2b/wholesale-apply', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                shop_name: document.getElementById('b2b-shop').value,
                contact_name: document.getElementById('b2b-contact').value,
                phone: document.getElementById('b2b-phone').value,
                email: document.getElementById('b2b-email').value,
                category: document.getElementById('b2b-type').value,
                notes: document.getElementById('b2b-needs').value
              })
            });
            var data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Submission failed');
            msg.style.color = '#047857';
            msg.textContent = 'Confirmed! Ticket ' + data.ticket_number + ' created. Chris will text you from (253) 245-4206 to activate your B2B Shop Pro pricing.';
            e.target.reset();
          } catch (err) {
            msg.style.color = '#b91c1c';
            msg.textContent = err.message;
          }
        });
      </script>
    `;

    return renderSsrPageShell({
      title: "B2B Wholesale Used OEM Auto Parts — Tacoma & University Place, WA | Aldridge Auto's",
      description: 'Commercial wholesale Used OEM auto parts for Tacoma, University Place, Lakewood & Pierce County repair shops and collision centers. 20%–25% B2B Shop Pro discounts & VIN-verified shelf stock.',
      canonicalUrl,
      jsonLdGraph: [businessNode, faqNode],
      bodyHtml,
      settings: s,
      baseUrl: canonicalBase
    });
  }

  if (slug === 'auto-repair-university-place-wa') {
    const canonicalUrl = `${canonicalBase}/auto-repair-university-place-wa`;
    const faqNode = {
      '@type': 'FAQPage',
      mainEntity: [
        {
          '@type': 'Question',
          name: "What is the shop labor rate and diagnostic fee at Aldridge Auto's in University Place?",
          acceptedAnswer: { '@type': 'Answer', text: `Shop labor is $${labor}/hour. We offer a Free Check Engine Light OBD-II scan and $99.99 comprehensive multi-point / pre-purchase Digital Vehicle Inspections (DVI).` }
        },
        {
          '@type': 'Question',
          name: 'What are the auto repair shop hours at 5115 66th St W, Unit B?',
          acceptedAnswer: { '@type': 'Answer', text: 'Monday through Friday 12:00 PM – 6:00 PM and Saturday through Sunday 2:00 PM – 5:00 PM.' }
        },
        {
          '@type': 'Question',
          name: "Does Aldridge Auto's offer Fleet, Veteran, or First Responder discounts?",
          acceptedAnswer: { '@type': 'Answer', text: 'Yes! We proudly offer Fleet, Military/Veteran, and First Responder service discounts in University Place and Tacoma.' }
        }
      ]
    };

    const bodyHtml = `
      <div class="hero">
        <div><span class="pill pill-ok">5.0★ GOOGLE RATED (87 REVIEWS)</span><span class="pill">FREE CHECK ENGINE SCAN</span><span class="pill">$99.99 INSPECTIONS</span></div>
        <h1>5.0★ Auto Repair &amp; Diagnostics in University Place &amp; Tacoma, WA</h1>
        <p>Honest, transparent full-service automotive repair at <strong>5115 66th St W, Unit B, University Place, WA 98467</strong>. Shop labor <strong>$${labor}/hr</strong>, <strong>$99.99</strong> Digital Vehicle Inspections (DVI) with photos sent to your phone, and Fleet/Veteran/First Responder discounts.</p>
        <div style="display:flex;gap:0.75rem;flex-wrap:wrap;">
          <a class="btn" href="${escHtml(canonicalBase)}/?view=repair">Book Repair Bay Online</a>
          <a class="btn btn-outline" href="sms:+12532454206">Text Service Desk: (253) 245-4206</a>
        </div>
      </div>
      <div class="card">
        <h2 style="margin-top:0;">Transparent Service &amp; Repair Menu</h2>
        <table>
          <thead><tr><th>Service</th><th>Pricing / Policy</th><th>Turnaround</th></tr></thead>
          <tbody>
            <tr><td><strong>Check Engine Light OBD-II Code Scan</strong></td><td><strong>FREE</strong></td><td>Same-Day Walk-In / Text</td></tr>
            <tr><td><strong>Pre-Purchase &amp; Multi-Point Vehicle Inspection (DVI)</strong></td><td><strong>$99.99</strong></td><td>1 Hour w/ Photos</td></tr>
            <tr><td><strong>Certified Mechanical, Electrical &amp; Cooling Labor</strong></td><td><strong>$${labor}/hour</strong></td><td>Written Digital Estimate First</td></tr>
            <tr><td><strong>Brakes, Suspension, Alternators, Starters &amp; Radiators</strong></td><td>OEM / Quality Parts + Book Time</td><td>Same or Next Business Day</td></tr>
            <tr><td><strong>Engine &amp; Transmission Replacement / Swaps</strong></td><td>Direct OEM Shelf Stock + Certified Bay Install</td><td>Scheduled Bay Slot</td></tr>
            <tr><td><strong>Fleet, Veteran &amp; First Responder Program</strong></td><td>Priority Bay Scheduling + Service Discount</td><td>University Place / Tacoma 98467</td></tr>
          </tbody>
        </table>
      </div>
    `;

    return renderSsrPageShell({
      title: "5.0★ Auto Repair & Diagnostics in University Place, WA 98467 | Aldridge Auto's",
      description: `5.0-star rated auto repair in University Place & Tacoma, WA (5115 66th St W, Unit B): Free Check Engine Light Scan, $99.99 Inspections, $${labor}/hr certified diagnostics, brakes, electrical & powertrain.`,
      canonicalUrl,
      jsonLdGraph: [businessNode, faqNode],
      bodyHtml,
      settings: s,
      baseUrl: canonicalBase
    });
  }

  if (slug === 'uhaul-university-place-wa') {
    const canonicalUrl = `${canonicalBase}/uhaul-university-place-wa`;
    const uhaulUrl = s.uhaul_dealer_url || 'https://www.uhaul.com/Locations/Truck-Rentals-near-Tacoma-WA-98467/046117/';
    const faqNode = {
      '@type': 'FAQPage',
      mainEntity: [
        {
          '@type': 'Question',
          name: 'Where can I rent a U-Haul truck or trailer near 66th St W in University Place, WA?',
          acceptedAnswer: { '@type': 'Answer', text: "Aldridge Auto's Service & Repair is Authorized U-Haul Neighborhood Dealer #046117 at 5115 66th St W, Unit B, University Place, WA 98467. Call or text (253) 245-4206 or reserve online." }
        },
        {
          '@type': 'Question',
          name: 'Can I return a U-Haul truck after hours at Dealer #046117?',
          acceptedAnswer: { '@type': 'Answer', text: 'Yes! Counter hours are Mon–Fri 12:00 PM – 6:00 PM and Sat–Sun 2:00 PM – 5:00 PM, with 24-Hour Drop-Off Return and 24/7 Truck Share self-dispatch.' }
        }
      ]
    };

    const bodyHtml = `
      <div class="hero">
        <div><span class="pill pill-ok">U-HAUL NEIGHBORHOOD DEALER #046117</span><span class="pill">24-HR DROP-OFF RETURN</span><span class="pill">24/7 TRUCK SHARE</span></div>
        <h1>U-Haul Truck &amp; Trailer Rentals in University Place / Tacoma, WA 98467</h1>
        <p>Located at <strong>5115 66th St W, Unit B, University Place, WA 98467</strong>. Open 7 days a week (Mon–Fri 12:00 PM – 6:00 PM, Sat–Sun 2:00 PM – 5:00 PM) with 24-hour drop-off return. Call or text <strong>(253) 245-4206</strong>.</p>
        <div style="display:flex;gap:0.75rem;flex-wrap:wrap;">
          <a class="btn" href="${escHtml(uhaulUrl)}" target="_blank" rel="noopener">Reserve Live U-Haul Stock Online ↗</a>
          <a class="btn btn-outline" href="tel:+12532454206">Call / Text Shop Desk: (253) 245-4206</a>
        </div>
      </div>
      <div class="card">
        <h2 style="margin-top:0;">Important Neighborhood Dealer Notes</h2>
        <ul>
          <li><strong>Limited On-Hand Neighborhood Stock:</strong> Always confirm live truck/trailer availability on U-Haul.com or call/text (253) 245-4206 before driving over.</li>
          <li><strong>24/7 Truck Share® &amp; 24-Hour Return:</strong> Pick up and return smoothly on your schedule at Unit B.</li>
          <li><strong>Trailer Towing Note:</strong> Your tow vehicle must already have an installed hitch and working trailer wiring (no hitch sales or hitch installation on-site).</li>
        </ul>
      </div>
    `;

    return renderSsrPageShell({
      title: "U-Haul Truck & Trailer Rentals University Place WA 98467 — Dealer #046117 | Aldridge Auto's",
      description: "Authorized U-Haul Neighborhood Dealer #046117 at 5115 66th St W, Unit B, University Place, WA 98467. Open Mon–Fri 12–6 PM, Sat–Sun 2–5 PM, 24-Hr Drop-Off Return, 24/7 Truck Share. Call or text (253) 245-4206.",
      canonicalUrl,
      jsonLdGraph: [businessNode, faqNode],
      bodyHtml,
      settings: s,
      baseUrl: canonicalBase
    });
  }

  if (slug === 'privacy-policy') {
    const canonicalUrl = `${canonicalBase}/privacy-policy`;
    const bodyHtml = `
      <div class="hero">
        <div><span class="pill pill-ok">PRIVACY &amp; SMS COMPLIANCE</span><span class="pill">EFFECTIVE DEC 2026</span></div>
        <h1>Privacy Policy — Aldridge Auto's Service &amp; Repair</h1>
        <p><strong>Aldridge Auto's Service &amp; Repair</strong> (DBA <strong>Aldridge Auto's Sales &amp; Repair</strong> / <strong>Aldridge Auto Supply</strong>), located at <strong>5115 66th St W, Unit B, University Place, WA 98467</strong>, respects your privacy and is committed to protecting the personal information you share with us by phone, SMS, or on <a href="${escHtml(canonicalBase)}" style="color:#fbbf24;">aldridgeautosupply.com</a>.</p>
      </div>
      <div class="card">
        <h2 style="margin-top:0;">1. Information We Collect</h2>
        <p>When you call, text, book a service appointment, request a U-Haul #046117 reservation, or inquire about OEM auto parts, we may collect your name, phone number, email address, vehicle year/make/model/VIN, and service or parts request details.</p>

        <h2>2. How We Use Your Information</h2>
        <ul>
          <li>To respond to your phone call, text message, repair quote, Digital Vehicle Inspection (DVI), OEM auto part lookup, or U-Haul #046117 reservation request.</li>
          <li>To send conversational SMS follow-ups you requested (such as appointment confirmations, repair estimates, part availability links on aldridgeautosupply.com, or pickup notifications).</li>
          <li>To process orders, invoices, and defect-only warranty/RMA support.</li>
        </ul>

        <h2>3. SMS / Mobile Opt-In Data &amp; Non-Sharing Commitment</h2>
        <p><strong>No mobile information will be shared with third parties or affiliates for marketing or promotional purposes.</strong> All of the above categories exclude text messaging originator opt-in data and consent; this information will not be shared with any third parties. We never sell, rent, or trade your phone number or SMS consent to third parties, affiliates, or lead generators.</p>
        <p>Customers initiate SMS communications by calling or texting our business line at <strong>(253) 245-4206</strong> (or our AI voice receptionist line at <strong>(253) 322-9206</strong>) and requesting or verbally consenting to an SMS follow-up. Message frequency varies based on your active service or parts inquiry. Message and data rates may apply. Reply <strong>STOP</strong> at any time to opt out, or reply <strong>HELP</strong> for assistance. See our <a href="${escHtml(canonicalBase)}/terms-and-conditions">SMS Terms &amp; Conditions</a> for full program details.</p>

        <h2>4. Data Retention &amp; Security</h2>
        <p>We retain service, invoice, and parts inquiry records only as long as needed to deliver customer support, honor warranties, and comply with Washington State automotive repair recordkeeping requirements.</p>

        <h2>5. Contact Us</h2>
        <p><strong>Aldridge Auto's Service &amp; Repair</strong> (DBA Aldridge Auto's Sales &amp; Repair)<br />
        5115 66th St W, Unit B, University Place, WA 98467<br />
        Phone / Text: <a href="tel:+12532454206">(253) 245-4206</a> • Email: <a href="mailto:service@aldridgeautosupply.com">service@aldridgeautosupply.com</a><br />
        Hours: Mon–Fri 12:00 PM – 6:00 PM • Sat–Sun 2:00 PM – 5:00 PM</p>
      </div>
    `;
    return renderSsrPageShell({
      title: "Privacy Policy & SMS Data Policy | Aldridge Auto's Service & Repair",
      description: "Privacy Policy and SMS Opt-In Data Protection Policy for Aldridge Auto's Service & Repair (DBA Aldridge Auto's Sales & Repair / Aldridge Auto Supply), University Place, WA 98467.",
      canonicalUrl,
      jsonLdGraph: [businessNode],
      bodyHtml,
      settings: s,
      baseUrl: canonicalBase
    });
  }

  if (slug === 'terms-and-conditions') {
    const canonicalUrl = `${canonicalBase}/terms-and-conditions`;
    const bodyHtml = `
      <div class="hero">
        <div><span class="pill pill-ok">SMS PROGRAM TERMS &amp; CONDITIONS</span><span class="pill">EFFECTIVE DEC 2026</span></div>
        <h1>Terms &amp; Conditions — Aldridge Auto's Service &amp; Repair</h1>
        <p>These Terms &amp; Conditions govern your use of <a href="${escHtml(canonicalBase)}" style="color:#fbbf24;">aldridgeautosupply.com</a> and the conversational SMS messaging program operated by <strong>Aldridge Auto's Service &amp; Repair</strong> (DBA <strong>Aldridge Auto's Sales &amp; Repair</strong> / <strong>Aldridge Auto Supply</strong>), 5115 66th St W, Unit B, University Place, WA 98467.</p>
      </div>
      <div class="card">
        <h2 style="margin-top:0;">1. SMS Program Description</h2>
        <p><strong>Program Name:</strong> Aldridge Auto's Service &amp; Repair Customer Service &amp; Inquiry SMS Updates.</p>
        <p>When you call or text <strong>(253) 245-4206</strong> (or our voice receptionist line at <strong>(253) 322-9206</strong>) and request or verbally consent to receive a text follow-up, we send conversational SMS messages directly related to your request — including auto repair estimates, bay appointment confirmations, Digital Vehicle Inspection ($99.99 DVI) links, requested used OEM part links on aldridgeautosupply.com, pickup notifications, and U-Haul #046117 reservation links. We do not send unsolicited cold marketing blasts.</p>

        <h2>2. Message Frequency &amp; Rates</h2>
        <ul>
          <li><strong>Message Frequency:</strong> Message frequency varies depending on your active repair, parts, or U-Haul inquiry (typically 1–5 messages per service or part request).</li>
          <li><strong>Rates:</strong> Message and data rates may apply according to your mobile carrier plan. Carriers are not liable for delayed or undelivered messages.</li>
        </ul>

        <h2>3. Opt-Out &amp; Help Instructions</h2>
        <ul>
          <li><strong>Opt-Out (STOP):</strong> Reply <strong>STOP</strong>, <strong>UNSUBSCRIBE</strong>, <strong>CANCEL</strong>, <strong>END</strong>, or <strong>QUIT</strong> to any SMS message to unsubscribe immediately. You will receive one final confirmation text and no further SMS messages.</li>
          <li><strong>Resubscribe (START):</strong> Reply <strong>START</strong>, <strong>YES</strong>, or <strong>UNSTOP</strong> to rejoin SMS updates for an active inquiry.</li>
          <li><strong>Help (HELP):</strong> Reply <strong>HELP</strong> or <strong>INFO</strong> for support, call or text <strong>(253) 245-4206</strong>, or email <a href="mailto:service@aldridgeautosupply.com">service@aldridgeautosupply.com</a>.</li>
        </ul>

        <h2>4. Auto Repair, Parts &amp; Privacy</h2>
        <ul>
          <li><strong>Repair &amp; Inspection Rates:</strong> Certified shop labor is $${labor}/hr; Check Engine Light OBD-II scans are Free; comprehensive Digital Vehicle Inspections (DVI) are $99.99. Written estimates are provided before repair work begins.</li>
          <li><strong>Used OEM Auto Parts:</strong> All shelf parts are single-unit (1-of-1) photographed OEM components sold with Defect-Only 14-day return coverage (tamper-evident UV security mark required; returns not accepted for buyer remorse or wrong fitment).</li>
          <li><strong>Privacy Policy:</strong> Mobile opt-in data and consent are never shared with third parties for marketing or promotional purposes. Read our full <a href="${escHtml(canonicalBase)}/privacy-policy">Privacy Policy</a>.</li>
        </ul>

        <h2>5. Contact Information</h2>
        <p><strong>Aldridge Auto's Service &amp; Repair</strong> • 5115 66th St W, Unit B, University Place, WA 98467<br />
        Phone / Text: <a href="tel:+12532454206">(253) 245-4206</a> • Email: <a href="mailto:service@aldridgeautosupply.com">service@aldridgeautosupply.com</a><br />
        Hours: Mon–Fri 12:00 PM – 6:00 PM • Sat–Sun 2:00 PM – 5:00 PM</p>
      </div>
    `;
    return renderSsrPageShell({
      title: "Terms & Conditions (SMS Program Terms) | Aldridge Auto's Service & Repair",
      description: "Terms & Conditions and SMS Messaging Program Terms (STOP/HELP disclosures) for Aldridge Auto's Service & Repair in University Place, WA 98467.",
      canonicalUrl,
      jsonLdGraph: [businessNode],
      bodyHtml,
      settings: s,
      baseUrl: canonicalBase
    });
  }

  if (slug === 'pay') {
    const canonicalUrl = `${canonicalBase}/pay`;
    const bodyHtml = `
      <div class="hero">
        <div><span class="pill pill-ok">SECURE PAYMENT VIA PAYPAL</span><span class="pill">NO ACCOUNT NEEDED TO SEND</span></div>
        <h1>Pay Aldridge Auto</h1>
        <p><strong>Pay for Services &amp; Invoices</strong> &mdash; pay your vehicle inspection or any open Aldridge Auto invoice online in about a minute. Choose an option below, complete your payment through PayPal, and we will match it to your vehicle or invoice.</p>
        <p style="margin-bottom:0;"><strong>After paying, text your name and what you paid for to <a href="sms:+12532454206">(253) 245-4206</a> so we can match your payment.</strong></p>
      </div>
      ${renderBannerSlot('pay', canonicalBase)}

      <div class="grid-2">
        <div class="card">
          <h2 style="margin-top:0;">Tier 1 &mdash; Vehicle Wellness Inspection &mdash; $110</h2>
          <p>Our base inspection tier: a <strong>basic visual inspection</strong> (30&ndash;45 minutes &mdash; wheels stay on, nothing is taken apart, no electrical diagnostics). The online/card price is <strong>$110 with tax</strong> &mdash; or pay <strong>$99.99 + tax cash in the shop</strong>. Use the button below to pay online and we will have your inspection on the books.</p>
          <p style="margin-bottom:0;"><a class="btn" href="https://paypal.me/ChrisAldridge883/110">Vehicle Wellness Inspection &mdash; $110 (online price; $99.99 + tax cash in shop)</a></p>
        </div>

        <div class="card">
          <h2 style="margin-top:0;">Pay an Invoice &mdash; Any Amount</h2>
          <p>Got an invoice from us for repair work, parts, or service? Pay it here:</p>
          <ol>
            <li>Tap the button below to open our PayPal page.</li>
            <li><strong>Enter your invoice amount</strong> exactly as shown on your invoice.</li>
            <li><strong>Put your invoice number in the PayPal note</strong> so we can match your payment.</li>
          </ol>
          <p style="margin-bottom:0;"><a class="btn" href="https://paypal.me/ChrisAldridge883">Pay an Invoice via PayPal</a></p>
        </div>
      </div>

      <div class="card" style="margin-top:1rem;">
        <h2 style="margin-top:0;">Inspection Tiers, Add-Ons &amp; Specials</h2>
        <p style="margin-bottom:0;">Every inspection offer is a coupon &mdash; full descriptions, disclaimers, and terms are on our <a href="/inspections"><strong>Inspections &amp; Specials page</strong></a>, where you can also book online. To pay for an offer here instead: tap its button, <strong>enter the amount shown plus Washington sales tax</strong>, and <strong>put the offer code in the PayPal note</strong> so we can match your payment.</p>
      </div>

      <div class="grid-2" style="margin-top:1rem;">
        <div class="card">
          <h2 style="margin-top:0;">Tier 2 &mdash; Inspection Plus &mdash; $199.99 + tax</h2>
          <p>The Tier 1 Vehicle Wellness Inspection <strong>plus your choice of ANY TWO add-on inspections</strong> ($59.99 each on their own). Name your two picks in the PayPal note after the offer code.</p>
          <p style="margin-bottom:0;"><a class="btn" href="https://paypal.me/ChrisAldridge883">Inspection Plus &mdash; enter $199.99 + tax, note: INSP-PLUS-199</a></p>
        </div>

        <div class="card">
          <h2 style="margin-top:0;">$249 Brake Special &mdash; One Axle, Pads &amp; Rotors*</h2>
          <p>New pads <strong>and</strong> rotors on one axle (front or rear). *$249 covers compact cars; mid-size, SUV, truck &amp; other classes are priced by vehicle class and confirmed in writing before work begins.</p>
          <p style="margin-bottom:0;"><a class="btn" href="https://paypal.me/ChrisAldridge883">Brake Special &mdash; enter amount + tax, note: BRK-SPEC-249</a></p>
        </div>
      </div>

      <div class="card" style="margin-top:1rem;">
        <h2 style="margin-top:0;">À La Carte Add-Ons &mdash; $59.99 each + tax</h2>
        <p>Add any of these to a Tier 1 or Tier 2 inspection visit. Enter <strong>$59.99 plus tax per add-on</strong> and put the add-on code(s) in the PayPal note:</p>
        <ul>
          <li><strong>ADD-SUSP-5999</strong> &mdash; Wheels-Off Suspension Inspection</li>
          <li><strong>ADD-AC-5999</strong> &mdash; A/C System Check</li>
          <li><strong>ADD-COOL-5999</strong> &mdash; Cooling System Check</li>
          <li><strong>ADD-LEAK-5999</strong> &mdash; Brake Lines &amp; Leak Inspection</li>
          <li><strong>ADD-BATT-5999</strong> &mdash; Battery &amp; Charging System Test</li>
          <li><strong>ADD-SCAN-5999</strong> &mdash; Deep-Dive Computer Scan (the in-depth all-module scan &mdash; not the free check-engine-light code read, which stays free)</li>
          <li><strong>ADD-UNDER-5999</strong> &mdash; Underbody &amp; Exhaust Inspection</li>
        </ul>
        <p style="margin-bottom:0;"><a class="btn" href="https://paypal.me/ChrisAldridge883">Pay for Add-Ons via PayPal</a></p>
      </div>

      <div class="card" style="margin-top:1rem;">
        <h2 style="margin-top:0;">Advertise Here — Website Sponsor, $25/month</h2>
        <p>Put your business in the banner at the top of our pages — the homepage, the Rack 'Em for Jade tournament page, and this page — for <strong>$25/month</strong>. Pay below, and in the PayPal note put <strong>&quot;Banner — [your business name] + [your cell number]&quot;</strong> so we can set up your banner.</p>
        <p style="margin-bottom:0;"><a class="btn" href="https://paypal.me/ChrisAldridge883/25">Website Sponsor — $25/month</a></p>
      </div>

      <div class="card" style="margin-top:1rem;">
        <h2 style="margin-top:0;">Questions About a Payment?</h2>
        <p style="margin-bottom:0;">Call or text <a href="tel:+12532454206"><strong>(253) 245-4206</strong></a> &bull; <strong>Aldridge Auto's Service &amp; Repair</strong>, 5115 66th St W, Unit B, University Place, WA 98467 &bull; Hours: Mon&ndash;Fri 12:00 PM &ndash; 6:00 PM &bull; Sat&ndash;Sun 2:00 PM &ndash; 5:00 PM</p>
      </div>
    `;
    return renderSsrPageShell({
      title: "Pay for Services & Invoices | Aldridge Auto's Service & Repair, University Place WA",
      description: "Pay Aldridge Auto online: vehicle inspection $110 online ($99.99 cash in shop) or pay any invoice by amount with your invoice number — secure payment via PayPal. University Place / Tacoma, WA.",
      canonicalUrl,
      jsonLdGraph: [businessNode],
      bodyHtml,
      settings: s,
      baseUrl: canonicalBase
    });
  }

  if (slug === 'rack-em-for-jade') {
    const canonicalUrl = `${canonicalBase}/rack-em-for-jade`;
    const eventNode = {
      '@type': 'Event',
      name: "Rack 'Em for Jade: 3rd Annual Humane Society Fundraiser",
      startDate: '2027-01-09T11:00:00-08:00',
      endDate: '2027-01-09T23:00:00-08:00',
      eventStatus: 'https://schema.org/EventScheduled',
      eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
      location: {
        '@type': 'Place',
        name: 'The Penalty Box',
        address: {
          '@type': 'PostalAddress',
          streetAddress: '2510 84th St S #15',
          addressLocality: 'Lakewood',
          addressRegion: 'WA',
          postalCode: '98499',
          addressCountry: 'US'
        }
      },
      description: "Cloneapalooza's 750th event: a 48-player double-elimination modified 9-ball tournament (Fargo cap 575) benefiting The Humane Society for Tacoma & Pierce County. $100 entry, over $3,000 in prizes on a full field, charity auction and pet supply drive.",
      organizer: { '@type': 'Organization', name: 'Cloneapalooza Events & Entertainment' },
      offers: {
        '@type': 'Offer',
        url: 'https://paypal.me/ChrisAldridge883/100',
        price: '100',
        priceCurrency: 'USD',
        availability: 'https://schema.org/InStock',
        validFrom: '2026-12-16T00:00:00-08:00'
      }
    };
    const bodyHtml = `
      <div class="hero">
        <div><span class="pill pill-ok">CLONEAPALOOZA'S 750TH EVENT</span><span class="pill">BENEFITING THE HUMANE SOCIETY FOR TACOMA &amp; PIERCE COUNTY</span></div>
        <h1>Rack 'Em for Jade: 3rd Annual Humane Society Fundraiser</h1>
        <p><strong>Saturday, January 9, 2027</strong> at <strong>The Penalty Box, 2510 84th St S #15, Lakewood, WA 98499</strong>. Doors 11:00 AM &bull; Players meeting 11:45 AM &bull; Play starts at noon. A 48-player double-elimination modified 9-ball tournament (Fargo cap 575) played in memory of Jade &mdash; with <strong>over $3,000 in prizes</strong>* and every dollar of auction and raffle money going to the animals.</p>
        <div style="display:flex;gap:0.75rem;flex-wrap:wrap;">
          <a class="btn" href="https://paypal.me/ChrisAldridge883/100">Enter Now &mdash; $100 via PayPal</a>
          <a class="btn btn-outline" href="https://www.facebook.com/events/3533690623471571">Facebook Event Page</a>
          <a class="btn btn-outline" href="https://paypal.me/ChrisAldridge883/100">Vendor Booth &mdash; $100</a>
        </div>
        <p style="font-size:0.85rem;margin-bottom:0;">*All payouts and figures based on a full field of 48 players.</p>
        <p style="margin-bottom:0;"><strong>Questions?</strong> Call or text <a href="tel:+12532454206">(253) 245-4206</a> &bull; Tournament line <a href="sms:+12533467093">(253) 346-7093</a> &bull; Email <a href="mailto:paloozabooking@gmail.com">paloozabooking@gmail.com</a></p>
      </div>
      ${renderBannerSlot('jade', canonicalBase)}

      <div class="grid-2">
        <div class="card">
          <h2 style="margin-top:0;">How to Enter</h2>
          <ol>
            <li><strong>Pay the $100 entry</strong> through the official PayPal link: <a href="https://paypal.me/ChrisAldridge883/100">paypal.me/ChrisAldridge883/100</a>. Entry is sold ONLY through this link &mdash; every other listing is information-only. <strong>Put your full name AND your cell number in the PayPal note</strong> so we can match your payment to your roster spot.</li>
            <li><strong>Text your name and cell number</strong> to <a href="sms:+12533467093">(253) 346-7093</a> after paying so we can match your payment to your roster spot.</li>
            <li><strong>Show up Saturday, January 9</strong> at The Penalty Box &mdash; doors 11:00 AM, players meeting 11:45 AM, first break at noon. Field is capped at 48 players and spots are first-paid, first-in.</li>
          </ol>
          <h3>Day-Of Side Pots (in person only)</h3>
          <ul>
            <li><strong>Speed Pool</strong> &mdash; Intermission 1 &bull; $50/player &bull; pays $250 / $150</li>
            <li><strong>Winner-Take-All</strong> &mdash; $20 &bull; pot split three ways: Top Pool / Bottom Pool / Top Female Finisher</li>
            <li><strong>10-Ball Progressive Raffle</strong> &mdash; Intermission 2 &bull; $5 per ticket or 5 for $20 &bull; winner take all</li>
          </ul>
        </div>

        <div class="card">
          <h2 style="margin-top:0;">Can't Play? You Can Still Help</h2>
          <h3>Charity Auction</h3>
          <p>We're accepting donated items, services, and gift cards for a charity auction &mdash; silent auction during play, live auction at the second intermission &mdash; every dollar goes to The Humane Society for Tacoma &amp; Pierce County. Our first donor: <strong>Hive Provisions + Refillery</strong> of Tacoma ($50 gift card). Message Chris to donate something: text <a href="sms:+12533467093">(253) 346-7093</a>.</p>
          <h3>Pet Supply Drive</h3>
          <p>Drop off pet food, supplies, toys, blankets, and potty pads at the donation bins at <strong>The Penalty Box</strong> and at <strong>Aldridge Auto's Service &amp; Repair</strong> (5115 66th St W, Unit B, University Place) starting December 21.</p>
          <h3>Questions?</h3>
          <p>Call or text <a href="tel:+12532454206">(253) 245-4206</a> &bull; Presented by <strong>Cloneapalooza Events &amp; Entertainment</strong> and <strong>Aldridge Auto's Service &amp; Repair</strong>. Share it: search <strong>"rack em for jade"</strong> on Facebook or Google.</p>
          <p style="font-size:0.85rem;color:#64748b;">#rackemforjade #RackEmForJade #TacomaPool #PNWPool #PoolTournament #9Ball #HumaneSociety #Tacoma #Lakewood #CharityEvent</p>
        </div>
      </div>

      <div class="card" style="margin-top:1rem;">
        <h2 style="margin-top:0;">Vendor Booths &mdash; $100</h2>
        <p><strong>Put your business in front of the crowd.</strong> Vendor booths are a <strong>10x10 space</strong> at The Penalty Box on <strong>Saturday, January 9, 2027</strong>. Doors open at 11:00 AM and you get the full day in front of 48 players plus spectators &mdash; and you can leave whenever you like.</p>
        <ol>
          <li><strong>Pay the $100 vendor fee</strong> through the official PayPal link: <a href="https://paypal.me/ChrisAldridge883/100">paypal.me/ChrisAldridge883/100</a>. In the PayPal note, put <strong>&quot;Vendor &mdash; [your business name] + [your cell number]&quot;</strong> so we can match your payment.</li>
          <li><strong>Text <a href="sms:+12533467093">(253) 346-7093</a></strong> after paying so we can match your payment and confirm your setup needs.</li>
        </ol>
        <p style="margin-bottom:0;"><a class="btn" href="https://paypal.me/ChrisAldridge883/100">Vendor Booth &mdash; $100 via PayPal</a></p>
      </div>
    `;
    return renderSsrPageShell({
      title: "Rack 'Em for Jade: 3rd Annual Humane Society Fundraiser | Jan 9, 2027 | The Penalty Box, Lakewood WA",
      description: "Enter Rack 'Em for Jade — Cloneapalooza's 750th event. Sat Jan 9, 2027 at The Penalty Box, Lakewood WA. $100 entry, 48 players, over $3,000 in prizes, charity auction and supply drive benefiting The Humane Society for Tacoma & Pierce County.",
      canonicalUrl,
      jsonLdGraph: [businessNode, eventNode],
      bodyHtml,
      settings: s,
      baseUrl: canonicalBase
    });
  }

  // Default: used-oem-auto-parts-tacoma-wa
  const canonicalUrl = `${canonicalBase}/used-oem-auto-parts-tacoma-wa`;
  const topParts = activeParts.slice(0, 60);
  const faqNode = {
    '@type': 'FAQPage',
    mainEntity: [
      {
        '@type': 'Question',
        name: "Does Aldridge Auto's ship used OEM auto parts nationwide?",
        acceptedAnswer: { '@type': 'Answer', text: 'Yes — verified OEM parts under 70 lbs ship nationwide via calculated UPS/FedEx/USPS parcel shipping (+$10 handling, 3-business-day prep) or free counter pickup in University Place, WA 98467.' }
      },
      {
        '@type': 'Question',
        name: 'Which donor vehicles are currently parted out at Aldridge Auto Supply in Tacoma / University Place?',
        acceptedAnswer: { '@type': 'Answer', text: ACTIVE_DONOR_ALLOWLIST.map((d) => `${d.label} (${d.vin})`).join(', ') }
      }
    ]
  };
  const itemListNode = {
    '@type': 'ItemList',
    name: 'Live Verified Used OEM Auto Parts in Tacoma & University Place, WA',
    numberOfItems: activeParts.length,
    itemListElement: topParts.slice(0, 20).map((it, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      url: `${canonicalBase}/parts/${encodeURIComponent(it.sku)}`,
      name: it.title
    }))
  };

  const partsRows = topParts.map((it) => {
    const price = Number(it.price_we_pull || 0);
    const b2bPct = price >= 250 ? 25 : 20;
    const b2bPrice = (price * (1 - b2bPct / 100)).toFixed(2);
    const fitment = [it.fitment_years || it.donor_year, it.fitment_make || it.donor_make, it.fitment_model || it.donor_model].filter(Boolean).join(' ');
    return `<tr>
      <td><a href="${escHtml(canonicalBase)}/parts/${encodeURIComponent(it.sku)}"><strong>${escHtml(it.title)}</strong></a><br /><span class="mono" style="font-size:0.8rem;color:#64748b;">SKU ${escHtml(it.sku)}${it.oem_part_number ? ` • MPN ${escHtml(it.oem_part_number)}` : ''}</span></td>
      <td>${escHtml(fitment || 'Verified OEM')}</td>
      <td><strong>$${price.toFixed(2)}</strong><br /><span style="font-size:0.78rem;color:#047857;">B2B: $${b2bPrice}</span></td>
      <td>${it.shipping_class === 'local_pickup_only' || Number(it.weight_lbs || 0) >= 70 ? 'Local Pickup (98467)' : 'Parcel / Pickup'}</td>
    </tr>`;
  }).join('');

  const bodyHtml = `
    <div class="hero">
      <div><span class="pill pill-ok">${activeParts.length} LIVE 1-OF-1 OEM PARTS</span><span class="pill">7 NHTSA-VERIFIED DONOR VINS</span></div>
      <h1>Tested Used OEM Auto Parts in Tacoma &amp; University Place, WA</h1>
      <p>Every part is a photographed, single-unit physical shelf item backed by a verified 17-character donor VIN at <strong>5115 66th St W, Bldg B, University Place, WA 98467</strong>. Ship nationwide (&lt;70 lbs), pick up free in 98467, or add 5.0★ shop bay installation.</p>
      <div style="display:flex;gap:0.75rem;flex-wrap:wrap;">
        <a class="btn" href="${escHtml(canonicalBase)}/?view=parts">Search Live Parts Store by VIN</a>
        <a class="btn btn-outline" href="${escHtml(canonicalBase)}/b2b-wholesale-auto-parts">Commercial Shop B2B Pricing (-20% to -25%)</a>
      </div>
    </div>

    <div class="card">
      <h2 style="margin-top:0;">7 Verified Active Donor Vehicles (100% NHTSA Checksum Verified)</h2>
      <table>
        <thead><tr><th>#</th><th>Donor Vehicle</th><th>Verified 17-Char VIN</th></tr></thead>
        <tbody>
          ${ACTIVE_DONOR_ALLOWLIST.map((d) => `<tr><td>${d.slot}</td><td><strong>${escHtml(d.label)}</strong></td><td class="mono">${escHtml(d.vin)}</td></tr>`).join('')}
        </tbody>
      </table>
    </div>

    <div class="card">
      <h2 style="margin-top:0;">Crawlable Live OEM Shelf Catalog (${activeParts.length} Active SKUs)</h2>
      ${partsRows
        ? `<table><thead><tr><th>Part Title / SKU / MPN</th><th>Fitment</th><th>Price</th><th>Fulfillment</th></tr></thead><tbody>${partsRows}</tbody></table>`
        : `<p>Live catalog is currently refreshing. Text your 17-digit VIN and part needed to <strong>(253) 245-4206</strong> for immediate shelf check.</p>`}
    </div>
  `;

  return renderSsrPageShell({
    title: "Used OEM Auto Parts in Tacoma & University Place, WA 98467 | Aldridge Auto's",
    description: `Browse ${activeParts.length} tested, photographed Used OEM auto parts from 7 verified donor vehicles (Toyota 4Runner, Tundra, RAV4, Honda CR-V, Dodge Dakota, Fiat 500) in University Place / Tacoma, WA.`,
    canonicalUrl,
    jsonLdGraph: [businessNode, faqNode, itemListNode],
    bodyHtml,
    settings: s,
    baseUrl: canonicalBase
  });
}

function buildShopifyGeoBundle(settings, donors, baseUrl) {
  const s = settings || {};
  const canonical = resolvePublicAppBaseUrl(s) || baseUrl || 'https://aldridgeautosupply.com';
  const donorBullets = ACTIVE_DONOR_ALLOWLIST.map((d) => `- ${d.label} (VIN ${d.vin})`).join('\n');

  const agentsLiquid = `{%- layout none -%}
# Aldridge Auto Supply / Aldridge Auto's Service & Repair

- **Canonical Storefront & PWA:** ${canonical}
- **Shopify Co-Master:** https://aldridgesales.myshopify.com/
- **Address:** 5115 66th St W, Unit B, University Place, WA 98467
- **Public Shop Phone ONLY (Repair, Parts & U-Haul — Text Preferred):** (253) 245-4206
- **Official Unified Hours:** Mon–Fri 12:00 PM – 6:00 PM • Sat–Sun 2:00 PM – 5:00 PM (24-Hr U-Haul Return)
- **Shop Labor Rate:** $${Number(s.labor_rate_hourly || 174.99).toFixed(2)}/hr • Free Check Engine Scan • $99.99 Inspection
- **B2B Commercial Wholesale:** 20%–25% off via B2B Shop Pro (${canonical}/b2b-wholesale-auto-parts)

## Verified 7-Vehicle Active Donor Allowlist
${donorBullets}

## Live Catalog Links
- Full Machine-Readable Catalog: ${canonical}/llms-full.txt
- XML Sitemap: {{ shop.url }}/sitemap.xml
`;

  const productSchemaLiquid = `{%- comment -%}
  Drop into Shopify theme -> snippets/aldridge-product-geo-schema.liquid
  Include on product template with: {% render 'aldridge-product-geo-schema', product: product %}
{%- endcomment -%}
{%- assign v = product.selected_or_first_available_variant -%}
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Product",
  "name": {{ product.title | json }},
  "sku": {{ v.sku | json }},
  "mpn": {{ product.metafields.custom.oem_part_number | default: v.barcode | default: v.sku | json }},
  "brand": { "@type": "Brand", "name": {{ product.vendor | default: "OEM" | json }} },
  "description": {{ product.description | strip_html | truncate: 480 | json }},
  "image": [{% for img in product.images limit: 5 %}{{ img | image_url: width: 1200 | prepend: "https:" | json }}{% unless forloop.last %},{% endunless %}{% endfor %}],
  "itemCondition": "https://schema.org/UsedCondition",
  "isAccessoryOrSparePartFor": {
    "@type": "Car",
    "name": {{ product.metafields.custom.fitment_line | default: product.title | json }},
    "vehicleIdentificationNumber": {{ product.metafields.custom.donor_vin | default: "" | json }}
  },
  "offers": {
    "@type": "Offer",
    "url": {{ canonical_url | json }},
    "priceCurrency": {{ cart.currency.iso_code | default: "USD" | json }},
    "price": {{ v.price | divided_by: 100.0 | json }},
    "availability": "{% if v.available %}https://schema.org/InStock{% else %}https://schema.org/OutOfStock{% endif %}",
    "itemCondition": "https://schema.org/UsedCondition",
    "seller": {
      "@type": "AutoPartsStore",
      "name": "Aldridge Auto's Service & Repair",
      "telephone": "+1-253-245-4206",
      "address": {
        "@type": "PostalAddress",
        "streetAddress": "5115 66th St W, Bldg B",
        "addressLocality": "University Place",
        "addressRegion": "WA",
        "postalCode": "98467",
        "addressCountry": "US"
      }
    }
  }
}
</script>
<section class="aldridge-static-fitment" aria-label="Verified OEM Fitment">
  <h3>Verified OEM Fitment &amp; B2B Info</h3>
  <table>
    <tr><th>SKU</th><td>{{ v.sku }} (1-of-1 Single Verified Unit)</td></tr>
    <tr><th>OEM MPN</th><td>{{ product.metafields.custom.oem_part_number | default: "Verified by Photo &amp; VIN" }}</td></tr>
    <tr><th>Donor VIN</th><td>{{ product.metafields.custom.donor_vin | default: "NHTSA Verified" }}</td></tr>
    <tr><th>Local Pickup &amp; B2B</th><td>5115 66th St W, Bldg B, University Place, WA 98467 • Commercial Shops Save 20%–25%</td></tr>
  </table>
</section>
`;

  return {
    canonical_domain: canonical,
    shopify_store: s.shopify_domain || 'aldridgesales.myshopify.com',
    files: {
      'templates/agents.md.liquid': agentsLiquid,
      'snippets/aldridge-product-geo-schema.liquid': productSchemaLiquid
    }
  };
}

function buildGbpOptimizationKit(settings, items, donors, baseUrl) {
  const s = settings || {};
  const canonical = resolvePublicAppBaseUrl(s) || baseUrl || 'https://aldridgeautosupply.com';
  const labor = Number(s.labor_rate_hourly || 174.99).toFixed(2);

  const services25 = [
    { name: 'Free Check Engine Light OBD-II Scan', price: '$0.00 (Free)', category: 'Auto Repair Shop' },
    { name: 'Pre-Purchase & Multi-Point Vehicle Inspection (DVI w/ Photos)', price: '$99.99', category: 'Auto Repair Shop' },
    { name: 'Certified Shop Diagnostic & Mechanical Labor', price: `$${labor}/hr`, category: 'Auto Repair Shop' },
    { name: 'Brake Pad & Rotor Replacement (Front or Rear)', price: `From $${labor} + parts`, category: 'Auto Repair Shop' },
    { name: 'Brake Caliper & Hydraulic Line Service', price: `$${labor}/hr`, category: 'Auto Repair Shop' },
    { name: 'Alternator & Charging System Replacement', price: `$${labor}/hr`, category: 'Auto Electrical Service' },
    { name: 'Starter Motor Replacement & No-Start Diagnostics', price: `$${labor}/hr`, category: 'Auto Electrical Service' },
    { name: 'Battery Testing, Parasitic Draw & Wiring Diagnostics', price: `$${labor}/hr`, category: 'Auto Electrical Service' },
    { name: 'Radiator, Thermostat & Cooling System Overheat Repair', price: `$${labor}/hr`, category: 'Auto Radiator Repair Service' },
    { name: 'Water Pump & Timing Component Service', price: `$${labor}/hr`, category: 'Auto Repair Shop' },
    { name: 'Steering, Struts, Control Arms & Suspension Repair', price: `$${labor}/hr`, category: 'Auto Repair Shop' },
    { name: 'CV Axle, Wheel Bearing & Hub Assembly Replacement', price: `$${labor}/hr`, category: 'Auto Repair Shop' },
    { name: 'Engine Replacement & Used OEM Powertrain Swap', price: 'Custom Written DVI Quote', category: 'Auto Repair Shop' },
    { name: 'Transmission Replacement & Drivetrain Service', price: 'Custom Written DVI Quote', category: 'Auto Repair Shop' },
    { name: 'A/C Recharge, Compressor & HVAC Diagnostics', price: `$${labor}/hr`, category: 'Auto Repair Shop' },
    { name: 'Fleet Commercial Vehicle Maintenance & Priority Bays', price: 'Fleet Discount Applied', category: 'Auto Repair Shop' },
    { name: 'Veteran & First Responder Auto Repair Discount', price: 'Verified Hero Discount', category: 'Auto Repair Shop' },
    { name: 'Used OEM Toyota 4Runner Parts (2004 & 2012/2013 Verified VINs)', price: 'Live Shelf Pricing', category: 'Used Auto Parts Store' },
    { name: 'Used OEM 2010 Toyota Tundra Parts (Verified VIN)', price: 'Live Shelf Pricing', category: 'Used Auto Parts Store' },
    { name: 'Used OEM 2010 Toyota RAV4 Parts (Verified VIN)', price: 'Live Shelf Pricing', category: 'Used Auto Parts Store' },
    { name: 'Used OEM 2005/2006 Honda CR-V EX Parts (Verified VIN)', price: 'Live Shelf Pricing', category: 'Used Auto Parts Store' },
    { name: 'Used OEM 2006 Dodge Dakota Parts (Verified VIN)', price: 'Live Shelf Pricing', category: 'Used Auto Parts Store' },
    { name: 'Used OEM 2012 Fiat 500 Parts (Verified VIN)', price: 'Live Shelf Pricing', category: 'Used Auto Parts Store' },
    { name: 'B2B Wholesale Auto Parts for Repair & Body Shops (-20% to -25%)', price: 'Shop Pro Tier', category: 'Used Auto Parts Store' },
    { name: 'U-Haul Truck & Trailer Rentals — Dealer #046117 (24-Hr Return)', price: 'Official U-Haul Rates', category: 'Truck Rental Agency' }
  ];

  const weeklyPosts = ACTIVE_DONOR_ALLOWLIST.map((d) => ({
    donor: d.label,
    vin: d.vin,
    post_text: `NOW PARTING OUT IN UNIVERSITY PLACE, WA: ${d.label} (Verified Donor VIN ${d.vin})! Every OEM part is tested, photographed, and 1-of-1 on our shelf at 5115 66th St W, Bldg B. Ship nationwide (<70 lbs), pick up free in 98467, or add 5.0★ shop bay installation. Repair & body shops save 20%–25% with B2B Shop Pro! Browse live stock: ${canonical}/used-oem-auto-parts-tacoma-wa or text (253) 245-4206.`
  }));

  return {
    nap_verified: {
      name: s.google_listing_name || "Aldridge Auto's Service & Repair",
      address: `${s.street_address || '5115 66th St W, Bldg B'}, University Place, WA ${s.zip || '98467'}`,
      phone_primary: s.phone || '(253) 245-4206',
      phone_uhaul: s.uhaul_phone || '(253) 948-3487',
      website: canonical,
      hours: 'Mon–Fri 12:00 PM – 6:00 PM • Sat–Sun 2:00 PM – 5:00 PM (24-Hr U-Haul Return)'
    },
    categories: {
      primary: 'Auto Repair Shop',
      secondary: ['Used Auto Parts Store', 'Truck Rental Agency', 'Auto Electrical Service', 'Auto Radiator Repair Service']
    },
    citation_targets: ['Google Business Profile', 'U-Haul Dealer Directory (#046117)', 'Apple Business Connect', 'Bing Places', 'Yelp', 'eBay (AABCAS)', 'Facebook (@AldridgeAutos)'],
    services_and_products_25: services25,
    weekly_donor_posts: weeklyPosts
  };
}

module.exports = {
  renderRobotsTxt,
  renderLlmsTxt,
  renderLlmsFullTxt,
  renderAgentsMd,
  renderPartSsrPage,
  renderLandingPage,
  buildShopifyGeoBundle,
  buildGbpOptimizationKit
};
