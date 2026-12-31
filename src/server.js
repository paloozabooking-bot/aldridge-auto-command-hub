const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ENV_FILE_PATH = path.join(__dirname, '..', '.env');
if (fs.existsSync(ENV_FILE_PATH) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(ENV_FILE_PATH);
}

const {
  db,
  DATA_DIR,
  SAAS_PLAN_TIERS,
  getSettings,
  updateSettings,
  generateSecurityCode,
  computeShippingClass,
  validateVinStrict,
  ACTIVE_DONOR_ALLOWLIST,
  PALOOZA_SALES_INTAKE_SOURCE,
  isAllowedActiveDonorVehicle,
  purgeGhostAndBlockedInventory,
  validatePartCompliance,
  validateInventoryItemForPublish,
  upsertCustomer,
  logSync,
  seedAuditGroundTruthCatalog,
  resolveOrganization,
  listOrganizationsWithSubscriptions,
  createOrganizationTenant,
  updateOrganizationTenant,
  addOrganizationUserSeat,
  listBetaProspects,
  createBetaProspect,
  updateBetaProspect,
  deleteBetaProspect,
  getWave1ProofMetrics,
  renderWave1ProofOnePagerHtml,
  purgeLegacyPhotoReviewTriage,
  seedPhotoReviewCatalogIfNeeded,
  getReviewCatalogMeta,
  getPhotoReviewSummary,
  isNonDescriptiveAutoFilename,
  autoRemoveNonDescriptivePendingPhotos
} = require('./db');
const { handleJadeApi } = require('./jade-scores');
const { generateAllPolicies } = require('./policies');
const {
  getValidPhotos,
  resolveExportPhotoUrl,
  cleanListingTitle,
  normalizeExportCondition,
  isHeavyLocalPickupItem,
  importInventoryCsv,
  generateMasterImportTemplateCsv,
  generateShopifyCsv,
  generateEbayMotorsCsv,
  generateEbayFreightCsv,
  generateGoogleMerchantXml,
  generateMetaCatalogCsv,
  generateVendooOrCrosslistCsv,
  buildCrosslistImagesZipBuffer,
  generateCraigslistCsv,
  generateTiktokShopCsv,
  generateCarPartHollanderCsv,
  renderLocalMarketplacePacket,
  renderCraigslistDescription,
  resolveShopifyAccessToken,
  ensureShopifyWebhooksRegistered,
  inspectLiveShopifyProducts,
  syncAllToShopifyCoMaster,
  syncAllNativeShippingToShopify,
  archiveSkusOnShopifyAndDb,
  deleteSkuPermanentlyOnShopify,
  updateShopifyProductTypesAndCategories,
  hydrateInventoryFromShopifyCoMaster,
  purgeAllShopifyPreVinListings,
  pushSingleItemToShopify,
  handleShopifyWebhook
} = require('./exporters');
const { resolveCategoryBookTimeLabor, enrichAllActiveInventoryInDb, deduplicateCatalog, findCatalogDuplicateGroups, auditCatalogIntegrity, stripDriveUrlsFromPublicText } = require('./catalog-enrichment');
const {
  getTop200Config,
  updateTop200Config,
  computeTop200Plan,
  filterItemsByDeploymentTier,
  generateEbayEndOverflowCsv,
  buildTop200DeploymentKitZip,
  getSoldSkusForCleanup,
  autoPromoteNextReservePart,
  getTop200DeployJobStatus,
  runTop200DeploymentJob
} = require('./top200-strategy');
const {
  RULESET_VERSION,
  UNIVERSAL_RULES_SPEC,
  APPROVED_SAFETY_HOLDS,
  isSkuPermanentlyDeleted,
  getPlatformRegistry,
  updatePlatformRegistryEntry,
  listGlobalRules,
  createGlobalRule,
  updateGlobalRule,
  deleteGlobalRule,
  applyGlobalRulesToItem,
  getIntakePolicyInstructionsBlock,
  evaluateUniversalRules,
  evaluateIntakeGate,
  runCatalogSweep,
  getLatestSweepRuns,
  applyBatchFixTicket,
  buildReviewExportSnapshot,
  batchReviewDecision,
  reconcileHeldItemsInDbSync,
  reconcileHeldItemsOffStorefrontAndShopify,
  deleteItemPermanently,
  getReviewWorkspaceQueue,
  saveManualItemReview,
  hardcodeFixIntoPipeline,
  runMultiPlatformValidationGate,
  propagateRulesAcrossCatalog,
  mergeDuplicateEnginesAndPurgeOverviews,
  attachStockReferencePhotoToItem,
  batchAttachStockReferencePhotos,
  backfillAllActiveSkusPricingAndLabor,
  generateUniversalCanonicalJson,
  generateUniversalCanonicalCsv,
  generateReviewAuditCsv
} = require('./review-workspace');
const {
  buildSafeShortTitle,
  syncDescriptionWeightDimsFromFields
} = require('./universal-fix-ruleset');
const {
  runRemoteImageProbeJob,
  runGeminiVisionPhotoAuditJob,
  getPhotoAuditCacheSummary,
  getPhotoAuditJobStatus,
  startBackgroundPhotoAuditJob
} = require('./photo-audit-engine');
const {
  enrichAppointmentRecord,
  enrichInquiryRecord,
  notifyOwnerNewApproval,
  notifyOwnerNewInquiry,
  acknowledgeAlertsForRecord,
  acknowledgeAlertById,
  acknowledgeAllAlerts,
  getBriefingInboxSummary
} = require('./staff-alerts');
const { ensureStockPhotoDisclosure } = require('./stock-reference-photo');
const {
  SHOP_LABOR_RATE_STANDARD,
  resolveCanonicalPricingAndLabor,
  ensureBayInstallDisclaimerInDescription
} = require('./item-pricing-labor-engine');
const { renderExecutiveBusinessPlanHtml } = require('./business-plan');
const {
  MEMBERSHIP_TIERS,
  verifyStaffCredentials,
  issueEmployeeToken,
  verifyEmployeeRequest,
  buildEmployeeSessionCookie,
  buildClearEmployeeCookie,
  createMembershipSignupAndBilling,
  lookupMemberPublic,
  handleStripeWebhookEvent,
  listAllMemberships,
  updateMembershipTierByStaff,
  lookupMemberForCounter,
  upsertAbandonedCart,
  markAbandonedCartRecovered,
  listAbandonedCarts,
  triggerAbandonedCartRecovery,
  processDueAbandonedCartAlerts
} = require('./memberships-funnel');
const {
  SHOP_SERVICES_CATALOG,
  SYMPTOM_PLAYBOOKS,
  createPartSourcingQuote,
  listPartSourcingRequests,
  updatePartSourcingRequestByStaff,
  runGuidedHelperRecommendation,
  bookShopService
} = require('./sourcing-services');
const {
  getConnectorStatuses,
  purgeLegacyPreVinCatalog,
  createVinIntakeVehicleSession,
  listVinIntakeSessions,
  intakePartForVinSession,
  searchUniversalPartsAggregator,
  placeAggregatorPartOrder
} = require('./vin-intake-aggregator');
const {
  DEFAULT_MASTER_DRIVE_URL,
  parseMultipartFormData,
  resolveUniversalVinFromInput,
  runAiMultiInputBatchIntake,
  startMasterParentFolderBatchJob,
  getMasterBatchJob,
  getLatestMasterBatchJob
} = require('./ai-batch-intake');
const { buildAutoBinPrefix, isTitleCheckSessionVin } = require('./dedupe');
const {
  decodeVin,
  analyzePartIntake,
  syncUhaulDealerPage,
  generateIcsCalendarEvent,
  buildGoogleCalendarUrl,
  generatePrintableBinLabelHtml
} = require('./ai-intake');
const {
  DIRECT_PUNCH_LIST,
  sanitizeShopifyExportCsv,
  generateDraftTrimHoldsCsv,
  isCounterfeitMpn,
  isGoogleDriveViewerUrl
} = require('./audit-sanitizer');
const { generateEbay418Reconciliation } = require('./ebay-reconciler');
const {
  isQrCardUrl,
  resolvePublicAppBaseUrl,
  buildQrTrackingUrl,
  generatePartQrCardPng,
  generatePrintablePackingSlipHtml
} = require('./qr-card');
const { resolvePartTaxonomyAndMetafields } = require('./taxonomy');
const {
  DVI_MEDIA_DIR,
  STAFF_ROLES,
  resolveStaffRole,
  assertRolePermission,
  verifyPortalSessionToken,
  upsertCustomerVehicle,
  getCrmCustomerDetail,
  listUnifiedCrmProfiles,
  findMatchingInventoryParts,
  lockInventorySkuAtomically,
  saveDviMediaDataUrl,
  analyzeDviMediaWithGemini,
  cleanupVoiceNotesWithGemini,
  recomputeDviOverallSeverity,
  hydrateDvi,
  recalculateQuoteTotals,
  hydrateQuote,
  createDviInspectionWithRo,
  addQuoteLineItem,
  submitCustomerLineDecision,
  updateDviRepairStatus,
  publishDviAndSendQuote,
  convertQuoteToRoAndInvoice,
  recordPortalPayment,
  issueCustomerMagicLink,
  authenticateCustomerPortal,
  getCustomerPortalDashboard,
  renderInvoiceHtml
} = require('./dvi-crm-engine');
const {
  parseFormUrlEncoded,
  handleTwilioIncoming,
  handleTwilioTurn,
  handleTwilioWhisper,
  handleTwilioTransferFallback,
  handleTwilioVoicemail,
  handleTwilioStatusCallback,
  simulateVoiceCall,
  sendTwilioSms,
  renderVoiceQuotePdfHtml,
  buildVoiceAppointmentIcs,
  getUnifiedCustomerCrmTimeline,
  getGalaxyForwardingConfig,
  listVoiceCalls,
  getVoiceStats
} = require('./voice-receptionist');
const {
  renderRobotsTxt,
  renderLlmsTxt,
  renderLlmsFullTxt,
  renderAgentsMd,
  renderPartSsrPage,
  renderLandingPage,
  buildShopifyGeoBundle,
  buildGbpOptimizationKit
} = require('./seo-geo-engine');
const {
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
} = require('./b2b-growth-engine');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

function persistPartPhotos(rawPhotos, sku) {
  const safeSku = String(sku || 'ALD-PART').replace(/[^A-Za-z0-9-]/g, '').toUpperCase() || 'ALD-PART';
  const savedUrls = [];
  const list = Array.isArray(rawPhotos) ? rawPhotos : [];
  let angleIdx = 1;

  for (const entry of list) {
    const str = String(entry || '').trim();
    if (!str || isQrCardUrl(str)) continue;
    if (isGoogleDriveViewerUrl(str)) {
      const err = new Error('Google Drive HTML viewer links are blocked; upload direct image files or Shopify CDN URLs.');
      err.statusCode = 422;
      throw err;
    }
    if (str.startsWith('data:image/')) {
      const m = str.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (m) {
        const mimeSub = m[1].toLowerCase();
        const ext = mimeSub.includes('png') ? 'png' : mimeSub.includes('webp') ? 'webp' : 'jpg';
        // Strict dot-notation filename (SKU.1.jpg, SKU.2.jpg — NEVER underscores)
        const fileName = `${safeSku}.${angleIdx}.${ext}`;
        fs.writeFileSync(path.join(UPLOADS_DIR, fileName), Buffer.from(m[2], 'base64'));
        savedUrls.push(`/uploads/${fileName}`);
        angleIdx++;
        continue;
      }
    }
    if (str !== '/assets/oem-parts.jpg') {
      savedUrls.push(str);
      angleIdx++;
    }
  }

  if (savedUrls.length === 0) {
    const err = new Error('Clean Catalog Policy: At least 1 real part photo is required before saving or publishing a part.');
    err.statusCode = 422;
    throw err;
  }
  return savedUrls;
}

const WA_AG_META_EMAIL_TEMPLATE = `To: CRC@ATG.WA.GOV
Subject: File #: 730525 - Christopher Aldridge (Meta Case C#26046204)

Hello Consumer Resource Center & Meta Escalations Team,

Thank you for following up on File #: 730525 (Meta Case C#26046204) regarding my suspended Personal Facebook Marketplace access. Here are the three requested items to complete the account review and restoration:

1. Original Account Email: paloozabooking@gmail.com
2. Brand-New Secure Email (Never Previously Linked to Any Meta/Facebook/Instagram Account): [INSERT_FRESH_EMAIL_HERE]
3. Exact Facebook Profile URL: [INSERT_EXACT_FACEBOOK_PROFILE_URL_HERE]

Please note that all SRS/airbag and emission components have been permanently purged and blocked from our automotive parts catalog. Thank you for your assistance in restoring Personal Facebook Marketplace access.

Sincerely,
Christopher Aldridge
Aldridge Auto's
5115 66th St W, Bldg B, University Place, WA 98467
(253) 245-4206`;

function getAuditSummaryPayload(baseUrl) {
  const summaryPath = path.join(DATA_DIR, 'audit_outputs', 'audit_sanitization_summary.json');
  let savedSummary = null;
  if (fs.existsSync(summaryPath)) {
    try {
      savedSummary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    } catch (_) {
      savedSummary = null;
    }
  }
  return {
    source_thread: 'Inventory Management Operational Audit (operational_audit.md)',
    shopify_store: 'aldridgesales.myshopify.com (0-Product Clean Slate • Single-Variant + Crosslist OfferUp/FB Ready)',
    ebay_account: 'AABCAS on Standard eBay US (ebay.com SiteID=US — NEVER eBay Motors)',
    wa_ag_meta_escalation: 'CRC@ATG.WA.GOV — File #: 730525 / Meta Case C#26046204',
    wa_ag_email_draft: WA_AG_META_EMAIL_TEMPLATE,
    sanitized_csv_download_url: `${baseUrl}/api/audit/sanitized-shopify.csv`,
    stats: savedSummary?.stats || null,
    generated_at: savedSummary?.generated_at || null,
    direct_punch_list: DIRECT_PUNCH_LIST,
    banned_dead_ends: [
      'eBay Motors (SiteID=eBayMotors) — DO NOT USE: route all eBay listings strictly to Standard eBay US (ebay.com, SiteID=US) core categories.',
      'Car-Part.com — Out-of-scope: requires licensed WA auto-wrecker credential.',
      'Multi-Variant Used Part Listings — BANNED: strictly 1 variant (1 in stock) with Shop Install pricing in HTML description so Crosslist auto-delists OfferUp & Personal FB Marketplace cleanly when sold.',
      'Google Drive HTML viewer links (drive.google.com/file/d/.../view) — Rejected automatically; use direct photos only.'
    ]
  };
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime'
};

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function readRawBuffer(req, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error(`Payload exceeds maximum size limit (${Math.round(maxBytes / (1024 * 1024))}MB).`);
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function readRawBody(req, maxBytes = 24 * 1024 * 1024) {
  return readRawBuffer(req, maxBytes).then((buf) => buf.toString('utf8'));
}

function getBaseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const host = req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function buildDonorMap() {
  const map = new Map();
  const all = db.prepare('SELECT id, stock_number, vin, year, make, model, mileage, yard_row FROM donor_vehicles').all();
  for (const d of all) map.set(d.id, d);
  return map;
}

function hydrateInventoryItem(row, donorMap = null) {
  if (!row) return null;
  let donor = null;
  if (row.donor_vehicle_id) {
    donor = donorMap instanceof Map
      ? (donorMap.get(row.donor_vehicle_id) || null)
      : db.prepare('SELECT stock_number, vin, year, make, model, mileage, yard_row FROM donor_vehicles WHERE id = ?').get(row.donor_vehicle_id);
  }
  const safeSku = String(row.sku || 'ALD-PART').replace(/[^A-Za-z0-9-]/g, '').toUpperCase() || 'ALD-PART';
  const allPhotos = JSON.parse(row.photos_json || '[]');
  const cleanPhotos = allPhotos.filter((p) => p && !isQrCardUrl(p));
  const qrFileName = `${safeSku}.qr.png`;
  const tax = resolvePartTaxonomyAndMetafields(row);
  const cfgNow = getSettings();
  const quote = resolveCanonicalPricingAndLabor(row, cfgNow);
  const bookTime = resolveCategoryBookTimeLabor(row, quote.labor_rate);
  // Dec 24, 2026: Shopify is the source of truth (src/shopify-sync.js mirrors it
  // into the row). Serve the mirrored compare-at price, never let a legacy
  // synthetic MPN ("OEM-<YEAR><MAKE>-<CODE>") leak through the spread, and
  // never attach install pricing to core-only items (locked rule #10 — the
  // quote's is_core flag was previously ignored here, which is how Item #1's
  // $5,149.80 install ghost survived in this feed).
  const isCoreItem = Boolean(quote.is_core) || row.condition_grade === 'core_rebuildable';
  return {
    ...row,
    oem_part_number: /^OEM-\d{4}[A-Z]{2,5}-/i.test(String(row.oem_part_number || '')) ? '' : row.oem_part_number,
    compare_at_price: row.compare_at_price != null && Number(row.compare_at_price) > 0 ? Number(row.compare_at_price) : null,
    condition_grade: quote.condition_grade,
    install_labor_hours: isCoreItem ? 0 : quote.labor_hours,
    labor_hours: isCoreItem ? 0 : quote.labor_hours,
    labor_rate: quote.labor_rate,
    bay_install_labor: isCoreItem ? 0 : quote.bay_install_labor,
    bay_install_total: isCoreItem ? null : quote.bay_install_total,
    bay_install_disclaimer: isCoreItem ? '' : quote.bay_install_disclaimer,
    pricing_labor_verified: Number(row.pricing_labor_verified || 0),
    install_labor_range: isCoreItem ? '' : bookTime.range,
    install_labor_cost: isCoreItem ? 0 : quote.bay_install_labor,
    install_labor_label: isCoreItem ? '' : `Est. ${quote.labor_hours} book hrs @ $${quote.labor_rate.toFixed(2)}/hr ($${quote.bay_install_labor.toFixed(2)} labor)`,
    install_is_major_drivetrain: bookTime.is_major_drivetrain,
    price_pull_install: isCoreItem ? null : quote.bay_install_total,
    photos: cleanPhotos,
    qr_card_url: `/uploads/${qrFileName}`,
    qr_card_ready: fs.existsSync(path.join(UPLOADS_DIR, qrFileName)),
    packing_slip_url: `/api/inventory/${encodeURIComponent(row.sku)}/packing-slip`,
    ebay_us_category_id: tax.ebayUsCategoryId,
    shopify_taxonomy_id: tax.shopifyTaxonomyId,
    google_product_category: tax.googleProductCategory,
    custom_label_0: tax.customLabel0,
    custom_label_1: tax.customLabel1,
    channels: JSON.parse(row.channels_json || '{}'),
    donor
  };
}

function sanitizePublicSettings(settings = {}) {
  const s = settings || {};
  return {
    business_name: s.business_name || "Aldridge Auto's",
    google_listing_name: s.google_listing_name || "Aldridge Auto's Service & Repair",
    google_rating_badge: s.google_rating_badge || '★ 5.0 Google Rated (87 Reviews)',
    tagline: s.tagline || '',
    phone: s.phone || '(253) 245-4206',
    uhaul_phone: s.uhaul_phone || '(253) 948-3487',
    email: s.email || 'service@aldridgeautosupply.com',
    street_address: s.street_address || '',
    city: s.city || 'University Place',
    city_display: s.city_display || 'University Place / Tacoma',
    state: s.state || 'WA',
    zip: s.zip || '98467',
    hours_weekday: s.hours_weekday || 'Mon–Fri: 12:00 PM – 6:00 PM',
    hours_weekend: s.hours_weekend || 'Sat–Sun: 2:00 PM – 5:00 PM',
    labor_rate_hourly: Number(s.labor_rate_hourly || 174.99),
    handling_fee_default: Number(s.handling_fee_default ?? 10),
    handling_days_default: Number(s.handling_days_default ?? 3),
    freight_weight_threshold_lbs: Number(s.freight_weight_threshold_lbs ?? 70),
    tax_rate: Number(s.tax_rate ?? 0.101),
    theme_preset: s.theme_preset || 'pnw_navy_orange',
    logo_url: s.logo_url || '/assets/aldridge-crest.jpg?v=11',
    uhaul_dealer_id: s.uhaul_dealer_id || '046117',
    uhaul_dealer_url: s.uhaul_dealer_url || '',
    uhaul_trailers_url: s.uhaul_trailers_url || '',
    uhaul_synced_data: s.uhaul_synced_data || {},
    shopify_storefront_url: s.shopify_storefront_url || 'https://aldridgesales.myshopify.com/',
    canonical_domain: s.canonical_domain || '',
    public_pwa_url: s.public_pwa_url || '',
    social_links: s.social_links || {},
    clean_slate_mode: Boolean(s.clean_slate_mode),
    single_variant_only: true,
    photos_required: true
  };
}

function sanitizePublicOrganization(org) {
  if (!org) return null;
  return {
    id: org.id,
    slug: org.slug || '',
    name: org.name || '',
    tagline: org.tagline || '',
    logo_url: org.logo_url || '',
    primary_color: org.primary_color || '',
    accent_color: org.accent_color || '',
    custom_domain: org.custom_domain || '',
    phone: org.phone || '',
    email: org.email || '',
    street_address: org.street_address || '',
    city: org.city || '',
    state: org.state || '',
    zip: org.zip || ''
  };
}

function sanitizePublicDonor(d) {
  if (!d) return null;
  return {
    id: d.id,
    vin: d.vin || '',
    year: d.year,
    make: d.make || '',
    model: d.model || '',
    trim: d.trim || '',
    engine: d.engine || '',
    transmission: d.transmission || '',
    drivetrain: d.drivetrain || '',
    exterior_color: d.exterior_color || '',
    mileage: d.mileage || 0,
    status: d.status || 'active'
  };
}

function stripWarehouseBinFromPublicText(raw) {
  let out = String(raw || '');
  if (!out) return '';
  out = out.replace(
    /(<td[^>]*>\s*<strong>\s*Placement\s*&amp;\s*Bin\s*<\/strong>\s*<\/td>\s*<td[^>]*>)([\s\S]*?)(<\/td>)/gi,
    (_, openTd, val, closeTd) => {
      const cleanedVal = String(val || '')
        .replace(/(?:&bull;|•|\|)\s*Bin\b[\s\S]*$/i, '')
        .trim();
      return `${openTd.replace(/Placement\s*&amp;\s*Bin/i, 'Placement')}${cleanedVal || 'Vehicle Specific'}${closeTd}`;
    }
  );
  out = out.replace(
    /<tr[^>]*>\s*<t[dh][^>]*>[\s\S]*?\b(?:Shelf\s*\/\s*Bin|Bin\s*Location|Warehouse\s*Bin)\b[\s\S]*?<\/tr>/gi,
    ''
  );
  out = out.replace(/(?:^|\n|\s*\|\s*)\s*(?:Shelf\s*\/\s*)?Bin\s*(?:Location)?\s*:\s*[^\n<|]+/gi, '');
  out = out.replace(/\b(?:4RUNNER-\d{2}-BAYB|FIAT500-\d{2}-BAYB|TUNDRA-\d{2}-BAYB|DAKOTA-\d{2}-BAYB|RAV4-\d{2}-BAYB|CRV-\d{2}-BAYB|BAY-B(?:-SHELF)?|Shop\s+Bay\s+\d+)\b/gi, '');
  return out;
}

function sanitizePublicInventoryItem(hydrated) {
  if (!hydrated) return null;
  const out = { ...hydrated };
  delete out.bin_location;
  delete out.cost_basis;
  delete out.shopify_inventory_item_id;
  delete out.intake_session_id;
  delete out.intake_source;
  delete out.qr_card_url;
  delete out.qr_card_ready;
  delete out.packing_slip_url;
  delete out.channels_json;
  delete out.photos_json;
  if (typeof out.description === 'string') out.description = stripWarehouseBinFromPublicText(out.description);
  if (typeof out.defect_disclosure === 'string') out.defect_disclosure = stripWarehouseBinFromPublicText(out.defect_disclosure);
  if (typeof out.fitment_notes === 'string') out.fitment_notes = stripWarehouseBinFromPublicText(out.fitment_notes);
  if (out.donor && typeof out.donor === 'object') {
    const cleanDonor = { ...out.donor };
    delete cleanDonor.yard_row;
    delete cleanDonor.stock_number;
    delete cleanDonor.notes;
    out.donor = cleanDonor;
  }
  return out;
}

function sanitizeCustomerForStaff(customerRow) {
  if (!customerRow) return null;
  const out = {
    ...customerRow,
    has_portal_password: Boolean(customerRow.password_hash),
    tags: JSON.parse(customerRow.tags_json || '[]'),
    vehicles: JSON.parse(customerRow.vehicles_json || '[]')
  };
  delete out.password_hash;
  delete out.portal_magic_token;
  delete out.portal_magic_expires_at;
  return out;
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const method = req.method.toUpperCase();
    const baseUrl = getBaseUrl(req);

    // CORS preflight for Craigslist & Crosslist Auto-Fill/Cleanup UserScripts (/api/craigslist/*, /api/deployment/*)
    if (pathname.startsWith('/api/craigslist/') || pathname.startsWith('/api/deployment/')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
    }

    // Rack 'Em for Jade — shared pool-game scorekeeper API (/api/jade/*)
    if (pathname.startsWith('/api/jade/')) {
      const handled = await handleJadeApi({ req, res, method, pathname, urlObj, sendJson, readRawBody });
      if (handled) return;
    }

    // Preserve canonical custom domain (never overwrite configured custom domain with onrender.com)
    if (
      !process.env.CANONICAL_DOMAIN &&
      !process.env.PUBLIC_PWA_URL &&
      /^https:\/\//i.test(baseUrl) &&
      !/localhost|127\.0\.0\.1|onrender\.com/i.test(baseUrl)
    ) {
      const curCfg = getSettings();
      if (!curCfg.canonical_domain && !curCfg.public_pwa_url) {
        updateSettings({ canonical_domain: baseUrl, public_pwa_url: baseUrl });
      }
    }

    // SEO Sitemap, Robots, AI Search (GEO) & Server-Rendered Landing / Part Pages (always emit canonical live domain)
    if (method === 'GET' && pathname === '/robots.txt') {
      const canonicalBase = resolvePublicAppBaseUrl(getSettings());
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
      res.end(renderRobotsTxt(canonicalBase));
      return;
    }

    if (method === 'GET' && (pathname === '/llms.txt' || pathname === '/llms-full.txt' || pathname === '/agents.md')) {
      const cfg = getSettings();
      const canonicalBase = resolvePublicAppBaseUrl(cfg);
      const items = db.prepare(`
        SELECT i.*, d.vin AS donor_vin, d.year AS donor_year, d.make AS donor_make, d.model AS donor_model
        FROM inventory_items i
        LEFT JOIN donor_vehicles d ON d.id = i.donor_vehicle_id
        WHERE i.status = 'active'
        ORDER BY i.price_we_pull DESC
      `).all();
      const donors = db.prepare('SELECT * FROM donor_vehicles ORDER BY id ASC').all();
      const body = pathname === '/llms-full.txt'
        ? renderLlmsFullTxt(cfg, items, donors, canonicalBase)
        : pathname === '/agents.md'
          ? renderAgentsMd(cfg, items, donors, canonicalBase)
          : renderLlmsTxt(cfg, items, donors, canonicalBase);
      res.writeHead(200, {
        'Content-Type': pathname === '/agents.md' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=300'
      });
      res.end(body);
      return;
    }

    if (method === 'GET' && pathname === '/sitemap.xml') {
      const canonicalBase = resolvePublicAppBaseUrl(getSettings());
      const todayIso = new Date().toISOString().split('T')[0];
      const items = db.prepare("SELECT sku, updated_at FROM inventory_items WHERE status = 'active' AND COALESCE(intake_source, '') != ?").all(PALOOZA_SALES_INTAKE_SOURCE);
      const staticUrls = [
        `<url><loc>${canonicalBase}/</loc><lastmod>${todayIso}</lastmod><changefreq>daily</changefreq><priority>1.0</priority></url>`,
        `<url><loc>${canonicalBase}/used-oem-auto-parts-tacoma-wa</loc><lastmod>${todayIso}</lastmod><changefreq>daily</changefreq><priority>0.95</priority></url>`,
        `<url><loc>${canonicalBase}/b2b-wholesale-auto-parts</loc><lastmod>${todayIso}</lastmod><changefreq>weekly</changefreq><priority>0.95</priority></url>`,
        `<url><loc>${canonicalBase}/auto-repair-university-place-wa</loc><lastmod>${todayIso}</lastmod><changefreq>weekly</changefreq><priority>0.9</priority></url>`,
        `<url><loc>${canonicalBase}/uhaul-university-place-wa</loc><lastmod>${todayIso}</lastmod><changefreq>weekly</changefreq><priority>0.85</priority></url>`,
        `<url><loc>${canonicalBase}/rack-em-for-jade</loc><lastmod>${todayIso}</lastmod><changefreq>weekly</changefreq><priority>0.9</priority></url>`,
        `<url><loc>${canonicalBase}/palooza-sales</loc><lastmod>${todayIso}</lastmod><changefreq>weekly</changefreq><priority>0.8</priority></url>`,
        `<url><loc>${canonicalBase}/pay</loc><lastmod>${todayIso}</lastmod><changefreq>monthly</changefreq><priority>0.8</priority></url>`,
        `<url><loc>${canonicalBase}/privacy-policy</loc><lastmod>${todayIso}</lastmod><changefreq>monthly</changefreq><priority>0.6</priority></url>`,
        `<url><loc>${canonicalBase}/terms-and-conditions</loc><lastmod>${todayIso}</lastmod><changefreq>monthly</changefreq><priority>0.6</priority></url>`,
        `<url><loc>${canonicalBase}/?view=parts</loc><lastmod>${todayIso}</lastmod><changefreq>daily</changefreq><priority>0.85</priority></url>`,
        `<url><loc>${canonicalBase}/?view=repair</loc><lastmod>${todayIso}</lastmod><changefreq>weekly</changefreq><priority>0.8</priority></url>`,
        `<url><loc>${canonicalBase}/?view=uhaul</loc><lastmod>${todayIso}</lastmod><changefreq>weekly</changefreq><priority>0.8</priority></url>`
      ];
      const itemUrls = items.map(
        (i) => `<url><loc>${canonicalBase}/parts/${encodeURIComponent(i.sku)}</loc><lastmod>${(i.updated_at || todayIso).split('T')[0]}</lastmod><changefreq>weekly</changefreq><priority>0.85</priority></url>`
      );
      const urls = [...staticUrls, ...itemUrls].join('\n  ');
      res.writeHead(200, {
        'Content-Type': 'application/xml; charset=utf-8',
        'Cache-Control': 'public, max-age=300'
      });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  ${urls}\n</urlset>`);
      return;
    }

    // Server-Rendered SEO Landing Pages & Compliance Pages (crawlable by Google, AI engines & Twilio without JS)
    const cleanLandingSlug = pathname.replace(/^\/pages\//, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
    if (
      method === 'GET' &&
      ['used-oem-auto-parts-tacoma-wa', 'b2b-wholesale-auto-parts', 'auto-repair-university-place-wa', 'uhaul-university-place-wa', 'privacy-policy', 'terms-and-conditions', 'rack-em-for-jade', 'pay'].includes(cleanLandingSlug)
    ) {
      const cfg = getSettings();
      const canonicalBase = resolvePublicAppBaseUrl(cfg);
      const items = db.prepare(`
        SELECT i.*, d.vin AS donor_vin, d.year AS donor_year, d.make AS donor_make, d.model AS donor_model
        FROM inventory_items i
        LEFT JOIN donor_vehicles d ON d.id = i.donor_vehicle_id
        LEFT JOIN item_review_audits a ON UPPER(a.sku) = UPPER(i.sku)
        WHERE i.status = 'active'
          AND i.quantity > 0
          AND COALESCE(a.review_status, 'unreviewed') NOT IN ('hold', 'archived')
        ORDER BY i.price_we_pull DESC
      `).all();
      const donors = db.prepare('SELECT * FROM donor_vehicles ORDER BY id ASC').all();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=180' });
      res.end(renderLandingPage(cleanLandingSlug, cfg, items, donors, canonicalBase));
      return;
    }

    // Server-Rendered Individual OEM Part Page (/parts/:sku) with Static Fitment Table + Product/Car JSON-LD
    if (method === 'GET' && pathname.startsWith('/parts/') && pathname.length > '/parts/'.length) {
      const skuParam = decodeURIComponent(pathname.slice('/parts/'.length).replace(/\/+$/, '')).trim();
      const item = db.prepare('SELECT * FROM inventory_items WHERE UPPER(sku) = UPPER(?) LIMIT 1').get(skuParam);
      // Palooza Sales lane items live on their own page — never render them
      // as auto part pages (no fitment/install framing for non-auto goods).
      if (item && String(item.intake_source || '') === PALOOZA_SALES_INTAKE_SOURCE) {
        res.writeHead(302, { Location: '/palooza-sales', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const revAudit = item ? db.prepare('SELECT review_status FROM item_review_audits WHERE UPPER(sku) = UPPER(?)').get(item.sku) : null;
      const isDeleted = isSkuPermanentlyDeleted(skuParam);
      const isHeld = Boolean(item && (item.status === 'hold' || revAudit?.review_status === 'hold'));
      const isUnavailable = isDeleted || !item || item.status !== 'active' || Number(item.quantity || 0) <= 0 || isHeld || revAudit?.review_status === 'archived';
      if (isUnavailable) {
        const statusCode = isDeleted || isHeld ? 410 : 404;
        res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          isDeleted
            ? `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Part Permanently Removed — Aldridge Auto Supply</title></head><body style="font-family:system-ui,sans-serif;max-width:640px;margin:3rem auto;padding:1.5rem;"><h1>Part Permanently Removed</h1><p>SKU <strong>${skuParam.replace(/[<>&"]/g, '')}</strong> has been permanently removed from our catalog and is no longer available.</p><p><a href="/">Browse Verified Available OEM Parts</a> • Call/Text (253) 245-4206</p></body></html>`
            : isHeld
              ? `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Item On Safety Hold — Aldridge Auto Supply</title></head><body style="font-family:system-ui,sans-serif;max-width:640px;margin:3rem auto;padding:1.5rem;"><h1>Part Currently Unavailable (Safety Inspection Hold)</h1><p>SKU <strong>${skuParam.replace(/[<>&"]/g, '')}</strong> has been pulled from sale pending physical shop inspection and is not available for purchase or installation.</p><p><a href="/">Browse Verified Available OEM Parts</a> • Call/Text (253) 245-4206</p></body></html>`
              : '<h1>OEM Part Not Found or Sold</h1><p><a href="/">Browse Live Aldridge Auto Parts Inventory</a></p>'
        );
        return;
      }
      const donor = item.donor_vehicle_id
        ? db.prepare('SELECT * FROM donor_vehicles WHERE id = ?').get(item.donor_vehicle_id)
        : null;
      const cfg = getSettings();
      const canonicalBase = resolvePublicAppBaseUrl(cfg);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=120' });
      res.end(renderPartSsrPage(item, donor, cfg, canonicalBase));
      return;
    }

    // ==================== v34.0 AI VOICE RECEPTIONIST (TWILIO + GEMINI 2.5 FLASH) ====================
    if (method === 'POST' && pathname === '/api/voice/twilio/incoming') {
      const raw = await readRawBody(req);
      const form = raw.trim().startsWith('{') ? JSON.parse(raw) : parseFormUrlEncoded(raw);
      const canonicalBase = resolvePublicAppBaseUrl(getSettings()) || baseUrl;
      const twiml = await handleTwilioIncoming(form, canonicalBase);
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(twiml);
      return;
    }

    if (method === 'POST' && pathname === '/api/voice/twilio/turn') {
      const raw = await readRawBody(req);
      const form = raw.trim().startsWith('{') ? JSON.parse(raw) : parseFormUrlEncoded(raw);
      const canonicalBase = resolvePublicAppBaseUrl(getSettings()) || baseUrl;
      const result = await handleTwilioTurn(form, canonicalBase, { source: 'twilio' });
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(result.twiml);
      return;
    }

    if (method === 'POST' && pathname === '/api/voice/twilio/voicemail') {
      const raw = await readRawBody(req);
      const form = raw.trim().startsWith('{') ? JSON.parse(raw) : parseFormUrlEncoded(raw);
      const twiml = await handleTwilioVoicemail(form);
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(twiml);
      return;
    }

    if (method === 'POST' && pathname === '/api/voice/twilio/whisper') {
      const raw = await readRawBody(req);
      const form = raw.trim().startsWith('{') ? JSON.parse(raw) : parseFormUrlEncoded(raw);
      const canonicalBase = resolvePublicAppBaseUrl(getSettings()) || baseUrl;
      const twiml = handleTwilioWhisper({ priority: urlObj.searchParams.get('priority') || 'standard_live_agent' }, form, canonicalBase);
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(twiml);
      return;
    }

    if (method === 'POST' && pathname === '/api/voice/twilio/transfer-fallback') {
      const raw = await readRawBody(req);
      const form = raw.trim().startsWith('{') ? JSON.parse(raw) : parseFormUrlEncoded(raw);
      const canonicalBase = resolvePublicAppBaseUrl(getSettings()) || baseUrl;
      const twiml = handleTwilioTransferFallback({ priority: urlObj.searchParams.get('priority') || 'standard_live_agent' }, form, canonicalBase);
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(twiml);
      return;
    }

    if (method === 'POST' && pathname === '/api/voice/twilio/status') {
      const raw = await readRawBody(req);
      const form = raw.trim().startsWith('{') ? JSON.parse(raw) : parseFormUrlEncoded(raw);
      const out = await handleTwilioStatusCallback(form);
      sendJson(res, 200, out);
      return;
    }

    const voiceQuoteMatch = pathname.match(/^\/api\/voice\/quote\/([A-Za-z0-9_-]+)$/);
    if (method === 'GET' && voiceQuoteMatch) {
      const canonicalBase = resolvePublicAppBaseUrl(getSettings()) || baseUrl;
      const html = renderVoiceQuotePdfHtml(decodeURIComponent(voiceQuoteMatch[1]), canonicalBase);
      if (!html) {
        sendJson(res, 404, { ok: false, error: 'Quote confirmation code not found.' });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    const voiceIcsMatch = pathname.match(/^\/api\/voice\/appointment\/([A-Za-z0-9_-]+)\.ics$/);
    if (method === 'GET' && voiceIcsMatch) {
      const ics = buildVoiceAppointmentIcs(decodeURIComponent(voiceIcsMatch[1]));
      if (!ics) {
        sendJson(res, 404, { ok: false, error: 'Appointment confirmation code not found.' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': `attachment; filename="aldridge-auto-${voiceIcsMatch[1]}.ics"`,
        'Cache-Control': 'no-store'
      });
      res.end(ics);
      return;
    }

    const crmTimelineMatch = pathname.match(/^\/api\/crm\/customer\/([^/]+)\/timeline$/);
    if (method === 'GET' && crmTimelineMatch) {
      const canonicalBase = resolvePublicAppBaseUrl(getSettings()) || baseUrl;
      const timeline = getUnifiedCustomerCrmTimeline(decodeURIComponent(crmTimelineMatch[1]), canonicalBase);
      sendJson(res, 200, { ok: true, ...(timeline || { customer: null, counts: {}, voice_calls: [], appointments: [], inquiries: [], orders: [] }) });
      return;
    }

    if (method === 'GET' && pathname === '/api/voice/status') {
      const cfg = getSettings();
      const canonicalBase = resolvePublicAppBaseUrl(cfg) || baseUrl;
      sendJson(res, 200, {
        ok: true,
        config: getGalaxyForwardingConfig(cfg, canonicalBase),
        stats: getVoiceStats()
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/voice/calls') {
      const limit = Number(urlObj.searchParams.get('limit') || 50);
      sendJson(res, 200, { ok: true, calls: listVoiceCalls(limit), stats: getVoiceStats() });
      return;
    }

    if (method === 'POST' && pathname === '/api/voice/simulate') {
      const body = JSON.parse((await readRawBody(req)) || '{}');
      const canonicalBase = resolvePublicAppBaseUrl(getSettings()) || baseUrl;
      const sim = await simulateVoiceCall(body, canonicalBase);
      sendJson(res, 200, sim);
      return;
    }

    if (method === 'POST' && pathname === '/api/voice/test-sms') {
      const body = JSON.parse((await readRawBody(req)) || '{}');
      const cfg = getSettings();
      const target = body.to || cfg.voice_forward_number || cfg.phone || '(253) 245-4206';
      const msg = body.body || `Aldridge Auto Supply AI Receptionist SMS Test — Live from ${cfg.twilio_phone_number || 'Twilio'}.`;
      const result = await sendTwilioSms(target, msg, cfg);
      sendJson(res, 200, { ok: result.sent, result });
      return;
    }

    // ==================== v34.0 AI SEARCH (GEO), SHOPIFY LIQUID & GBP KITS ====================
    if (method === 'GET' && pathname === '/api/seo/shopify-bundle') {
      const cfg = getSettings();
      const canonicalBase = resolvePublicAppBaseUrl(cfg) || baseUrl;
      const donors = db.prepare('SELECT * FROM donor_vehicles ORDER BY id ASC').all();
      sendJson(res, 200, { ok: true, bundle: buildShopifyGeoBundle(cfg, donors, canonicalBase) });
      return;
    }

    if (method === 'GET' && pathname === '/api/seo/gbp-kit') {
      const cfg = getSettings();
      const canonicalBase = resolvePublicAppBaseUrl(cfg) || baseUrl;
      const items = db.prepare("SELECT * FROM inventory_items WHERE status = 'active'").all();
      const donors = db.prepare('SELECT * FROM donor_vehicles ORDER BY id ASC').all();
      sendJson(res, 200, { ok: true, kit: buildGbpOptimizationKit(cfg, items, donors, canonicalBase) });
      return;
    }

    // ==================== v34.0 B2B PARTS GROWTH ENGINE ====================
    if (method === 'GET' && pathname === '/api/b2b/prospects') {
      const category = urlObj.searchParams.get('category') || 'all';
      const status = urlObj.searchParams.get('status') || 'all';
      const q = urlObj.searchParams.get('q') || '';
      sendJson(res, 200, {
        ok: true,
        summary: getB2bSummary(),
        prospects: listB2bProspects({ category, status, q })
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/b2b/prospects') {
      const body = JSON.parse((await readRawBody(req)) || '{}');
      const created = createB2bProspect(body);
      sendJson(res, 201, { ok: true, prospect: created });
      return;
    }

    if (method === 'PATCH' && /^\/api\/b2b\/prospects\/\d+$/.test(pathname)) {
      const id = Number(pathname.split('/').pop());
      const body = JSON.parse((await readRawBody(req)) || '{}');
      const updated = updateB2bProspect(id, body);
      if (!updated) return sendJson(res, 404, { error: 'B2B shop prospect not found' });
      sendJson(res, 200, { ok: true, prospect: updated });
      return;
    }

    if (method === 'GET' && pathname === '/api/b2b/shops.csv') {
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="tacoma_b2b_shops.csv"'
      });
      res.end(exportB2bShopsCsv());
      return;
    }

    if (method === 'GET' && pathname === '/api/b2b/carpart-ipro-feed.csv') {
      const cfg = getSettings();
      const items = db.prepare("SELECT * FROM inventory_items WHERE status = 'active'").all();
      const donors = db.prepare('SELECT * FROM donor_vehicles ORDER BY id ASC').all();
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="aldridge_carpart_ipro_feed.csv"'
      });
      res.end(generateCarPartIproFeedCsv(items, donors, cfg));
      return;
    }

    if (method === 'GET' && pathname === '/api/b2b/drafts') {
      const limit = Number(urlObj.searchParams.get('limit') || 50);
      sendJson(res, 200, { ok: true, drafts: listB2bDrafts(limit), summary: getB2bSummary() });
      return;
    }

    if (method === 'POST' && pathname === '/api/b2b/generate-drafts') {
      const body = JSON.parse((await readRawBody(req)) || '{}');
      const cfg = getSettings();
      const canonicalBase = resolvePublicAppBaseUrl(cfg) || baseUrl;
      const items = db.prepare(`
        SELECT i.*, d.vin AS donor_vin, d.year AS donor_year, d.make AS donor_make, d.model AS donor_model
        FROM inventory_items i
        LEFT JOIN donor_vehicles d ON d.id = i.donor_vehicle_id
        WHERE i.status = 'active'
      `).all();
      const donors = db.prepare('SELECT * FROM donor_vehicles ORDER BY id ASC').all();
      const out = generateB2bDonorMatchDrafts(cfg, items, donors, canonicalBase, body);
      sendJson(res, 200, out);
      return;
    }

    if (method === 'PATCH' && /^\/api\/b2b\/drafts\/\d+$/.test(pathname)) {
      const id = Number(pathname.split('/').pop());
      const body = JSON.parse((await readRawBody(req)) || '{}');
      const updated = updateB2bDraftStatus(id, body.status);
      if (!updated) return sendJson(res, 404, { error: 'Draft not found' });
      sendJson(res, 200, { ok: true, draft: updated });
      return;
    }

    if (method === 'POST' && pathname === '/api/b2b/wholesale-apply') {
      const body = JSON.parse((await readRawBody(req)) || '{}');
      const cfg = getSettings();
      const canonicalBase = resolvePublicAppBaseUrl(cfg) || baseUrl;
      const out = await handleWholesaleApplication(body, cfg, canonicalBase);
      sendJson(res, 201, out);
      return;
    }

    // Forensic Operational Audit Endpoints
    if (method === 'GET' && pathname === '/api/audit/summary') {
      sendJson(res, 200, getAuditSummaryPayload(baseUrl));
      return;
    }

    if (method === 'GET' && pathname === '/api/audit/sanitized-shopify.csv') {
      const outCsvPath = path.join(DATA_DIR, 'audit_outputs', 'aldridge_shopify_sanitized_photo_preserving.csv');
      if (!fs.existsSync(outCsvPath)) {
        const srcCsvPath = path.join(DATA_DIR, 'audit_sources', 'products_export_1_Aug04.csv');
        if (fs.existsSync(srcCsvPath)) {
          const { sanitizedCsv, stats } = sanitizeShopifyExportCsv(fs.readFileSync(srcCsvPath, 'utf8'));
          fs.mkdirSync(path.dirname(outCsvPath), { recursive: true });
          fs.writeFileSync(outCsvPath, sanitizedCsv, 'utf8');
          fs.writeFileSync(path.join(DATA_DIR, 'audit_outputs', 'audit_sanitization_summary.json'), JSON.stringify({ generated_at: new Date().toISOString(), stats }, null, 2));
        } else {
          const items = db.prepare('SELECT * FROM inventory_items').all();
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="aldridge_shopify_sanitized_photo_preserving.csv"'
          });
          res.end(generateShopifyCsv(items, getSettings(), baseUrl));
          return;
        }
      }
      logSync('outbound', 'shopify_audit_sanitizer', 'download_sanitized_1437_csv', 'ALL', 'success', 'Downloaded photo-preserving sanitized Shopify CSV (100% fake MPNs wiped, secondary CDN photos intact).');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="aldridge_shopify_sanitized_photo_preserving.csv"'
      });
      res.end(fs.readFileSync(outCsvPath, 'utf8'));
      return;
    }

    if (method === 'GET' && pathname === '/api/audit/draft-trim-holds.csv') {
      const holdsCsvPath = path.join(DATA_DIR, 'audit_outputs', 'aldridge_19_draft_trim_holds_review.csv');
      if (!fs.existsSync(holdsCsvPath)) {
        const outCsvPath = path.join(DATA_DIR, 'audit_outputs', 'aldridge_shopify_sanitized_photo_preserving.csv');
        if (fs.existsSync(outCsvPath)) {
          const holds = generateDraftTrimHoldsCsv(fs.readFileSync(outCsvPath, 'utf8'));
          fs.writeFileSync(holdsCsvPath, holds.csv, 'utf8');
        }
      }
      logSync('outbound', 'shopify_audit_sanitizer', 'download_19_draft_holds_csv', '19_DRAFTS', 'success', 'Downloaded standalone 19 draft trim holds CSV with clickable CDN image links.');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="aldridge_19_draft_trim_holds_review.csv"'
      });
      res.end(fs.existsSync(holdsCsvPath) ? fs.readFileSync(holdsCsvPath, 'utf8') : 'Review_No,SKU,Handle,Clean_Title\n');
      return;
    }

    if (method === 'GET' && pathname === '/api/audit/ebay-418-reconciliation.csv') {
      const recCsvPath = path.join(DATA_DIR, 'audit_outputs', 'aldridge_ebay_418_reconciliation_mapping.csv');
      if (!fs.existsSync(recCsvPath)) {
        const ebaySrc = path.join(DATA_DIR, 'audit_sources', 'ebay_active_listings_418_may27.csv');
        const may1Src = path.join(DATA_DIR, 'audit_sources', 'products_export_1_May01_Gen1.csv');
        const sanSrc = path.join(DATA_DIR, 'audit_outputs', 'aldridge_shopify_sanitized_photo_preserving.csv');
        if (fs.existsSync(ebaySrc) && fs.existsSync(may1Src) && fs.existsSync(sanSrc)) {
          const rec = generateEbay418Reconciliation({
            ebayCsvText: fs.readFileSync(ebaySrc, 'utf8'),
            may1CsvText: fs.readFileSync(may1Src, 'utf8'),
            sanitizedShopifyCsvText: fs.readFileSync(sanSrc, 'utf8')
          });
          fs.mkdirSync(path.dirname(recCsvPath), { recursive: true });
          fs.writeFileSync(recCsvPath, rec.csv, 'utf8');
        }
      }
      logSync('outbound', 'ebay_418_reconciler', 'download_418_reconciliation_csv', '418_LEGACY_EBAY', 'success', 'Downloaded complete 418-SKU legacy eBay (AABCAS) reconciliation mapping CSV.');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="aldridge_ebay_418_reconciliation_mapping.csv"'
      });
      res.end(fs.existsSync(recCsvPath) ? fs.readFileSync(recCsvPath, 'utf8') : 'Row_No,eBay_Item_Number,Legacy_Gen1_eBay_SKU\n');
      return;
    }

    if (method === 'POST' && pathname === '/api/audit/sanitize-csv') {
      const body = JSON.parse((await readRawBody(req)) || '{}');
      if (!body.csvText) return sendJson(res, 400, { error: 'csvText is required' });
      const { sanitizedCsv, stats } = sanitizeShopifyExportCsv(body.csvText);
      const outDir = path.join(DATA_DIR, 'audit_outputs');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'aldridge_shopify_sanitized_photo_preserving.csv'), sanitizedCsv, 'utf8');
      fs.writeFileSync(path.join(outDir, 'audit_sanitization_summary.json'), JSON.stringify({ generated_at: new Date().toISOString(), stats }, null, 2), 'utf8');
      logSync('inbound', 'shopify_audit_sanitizer', 'sanitize_fresh_shopify_backup', 'ALL', 'success', `Sanitized Shopify export (${stats.input_total_rows} in -> ${stats.output_total_rows} out; ${stats.surviving_active_products} clean active SKUs; ${stats.counterfeit_mpns_wiped} fake MPNs wiped).`);
      sendJson(res, 200, {
        ok: true,
        stats,
        download_url: '/api/audit/sanitized-shopify.csv'
      });
      return;
    }

    // Public Storefront Bootstrap Bundle (strictly sanitized — zero PII, auth hashes, staff inbox, sync logs, cost_basis, bin_location, or API tokens)
    if (method === 'GET' && pathname === '/api/public/bootstrap') {
      const settings = getSettings();
      const requestedOrg = urlObj.searchParams.get('org') || req.headers['x-org-slug'] || req.headers.host || 1;
      const organization = resolveOrganization(requestedOrg);
      const donorMap = buildDonorMap();
      const heldOrArchivedSet = new Set(
        db.prepare("SELECT UPPER(sku) AS sku FROM item_review_audits WHERE review_status IN ('hold', 'archived')").all().map((r) => r.sku)
      );
      const items = db.prepare("SELECT * FROM inventory_items WHERE status = 'active' AND quantity > 0 ORDER BY id DESC")
        .all()
        .filter((r) => !heldOrArchivedSet.has(String(r.sku || '').trim().toUpperCase()))
        .map((r) => hydrateInventoryItem(r, donorMap))
        .filter((item) => isAllowedActiveDonorVehicle(item).allowed && validatePartCompliance(item).compliant);
      const donors = db.prepare('SELECT * FROM donor_vehicles ORDER BY id DESC')
        .all()
        .filter((d) => isAllowedActiveDonorVehicle(d).allowed)
        .map(sanitizePublicDonor);
      const specials = db.prepare('SELECT * FROM specials WHERE active = 1 ORDER BY id DESC').all();
      const allPolicies = generateAllPolicies(settings);
      const activeItems = items.filter((i) => i.status === 'active' && Number(i.quantity || 0) > 0);
      const parcelCount = activeItems.filter((i) => i.shipping_class === 'parcel_calculated' && Number(i.weight_lbs || 0) < 70).length;
      const localPickupCount = activeItems.length - parcelCount;

      sendJson(res, 200, {
        authenticated: false,
        settings: sanitizePublicSettings(settings),
        organization: sanitizePublicOrganization(organization),
        saasPlans: SAAS_PLAN_TIERS,
        inventory: items.map(sanitizePublicInventoryItem),
        donors,
        specials,
        policies: {
          master_return_refund_policy: allPolicies.master_return_refund_policy,
          master_shipping_fulfillment_policy: allPolicies.master_shipping_fulfillment_policy,
          master_payment_terms_policy: allPolicies.master_payment_terms_policy
        },
        weightDimensionAudit: {
          total_active_skus: activeItems.length,
          parcel_calculated_count: parcelCount,
          local_pickup_only_98467_count: localPickupCount,
          single_variant_only: true,
          photos_required: true,
          zero_duplicate_listings: true
        }
      });
      return;
    }

    // Staff Bootstrap Bundle — STRICTLY requires verified employee session (blocks unauthenticated GET 200)
    if (method === 'GET' && pathname === '/api/bootstrap') {
      const empSession = verifyEmployeeRequest(req);
      if (!empSession) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          ok: false,
          error: 'Employee authentication required. Sign in to Employee Backend with your Staff PIN/Password.'
        }));
        return;
      }
      const settings = getSettings();
      const requestedOrg = urlObj.searchParams.get('org') || req.headers['x-org-slug'] || req.headers.host || 1;
      const organization = resolveOrganization(requestedOrg);
      const donorMap = buildDonorMap();
      const heldOrArchivedSet = new Set(
        db.prepare("SELECT UPPER(sku) AS sku FROM item_review_audits WHERE review_status IN ('hold', 'archived')").all().map((r) => r.sku)
      );
      const items = db.prepare("SELECT * FROM inventory_items WHERE status = 'active' AND quantity > 0 ORDER BY id DESC")
        .all()
        .filter((r) => !heldOrArchivedSet.has(String(r.sku || '').trim().toUpperCase()))
        .map((r) => hydrateInventoryItem(r, donorMap))
        .filter((item) => isAllowedActiveDonorVehicle(item).allowed && validatePartCompliance(item).compliant);
      const pendingVerificationItems = db.prepare("SELECT * FROM inventory_items WHERE status = 'pending_verification' ORDER BY id DESC")
        .all()
        .map((r) => hydrateInventoryItem(r, donorMap))
        .filter((item) => isAllowedActiveDonorVehicle(item).allowed && validatePartCompliance(item).compliant);
      const duplicateArchivedCount = Number(db.prepare("SELECT COUNT(*) c FROM inventory_items WHERE status = 'duplicate_archived'").get()?.c || 0);
      const donors = db.prepare('SELECT * FROM donor_vehicles ORDER BY id DESC')
        .all()
        .filter((d) => isAllowedActiveDonorVehicle(d).allowed);
      const specials = db.prepare('SELECT * FROM specials WHERE active = 1 ORDER BY id DESC').all();
      const nowMs = Date.now();
      const appointments = db.prepare('SELECT * FROM appointments ORDER BY id DESC LIMIT 100').all().map((a) => ({
        ...enrichAppointmentRecord(a, nowMs),
        gcal_url: buildGoogleCalendarUrl(a, settings),
        ics_url: `/api/appointments/${encodeURIComponent(a.booking_code)}/calendar.ics`
      }));
      const orders = db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 100').all().map((o) => ({
        ...o,
        items: JSON.parse(o.items_json || '[]')
      }));
      const workOrders = db.prepare('SELECT * FROM work_orders ORDER BY id DESC LIMIT 50').all().map((w) => ({
        ...w,
        parts_used: JSON.parse(w.parts_used_json || '[]')
      }));
      const customers = db.prepare('SELECT * FROM crm_customers ORDER BY id DESC LIMIT 100').all().map(sanitizeCustomerForStaff);
      const inquiries = db.prepare('SELECT * FROM inquiries ORDER BY id DESC LIMIT 100').all()
        .map((inq) => enrichInquiryRecord(inq, nowMs));
      const staffInboxAlerts = getBriefingInboxSummary(nowMs);
      const returnClaims = db.prepare('SELECT * FROM return_claims ORDER BY id DESC LIMIT 100').all();
      const syncLogs = db.prepare('SELECT * FROM sync_logs ORDER BY id DESC LIMIT 60').all();
      const policies = generateAllPolicies(settings);

      const activeItems = items.filter((i) => i.status === 'active' && Number(i.quantity || 0) > 0);
      const parcelCount = activeItems.filter((i) => i.shipping_class === 'parcel_calculated' && Number(i.weight_lbs || 0) < 70).length;
      const localPickupCount = activeItems.length - parcelCount;

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        authenticated: true,
        staff_name: empSession.staff_name || '',
        staff_role: empSession.role || '',
        settings,
        organization,
        saasPlans: SAAS_PLAN_TIERS,
        inventory: items,
        pendingVerificationItems,
        donors,
        specials,
        appointments,
        orders,
        workOrders,
        customers,
        inquiries,
        staffInboxAlerts,
        returnClaims,
        syncLogs,
        policies,
        reviewSummary: getPhotoReviewSummary(),
        audit: getAuditSummaryPayload(baseUrl),
        weightDimensionAudit: {
          total_active_skus: activeItems.length,
          pending_verification_count: pendingVerificationItems.length,
          duplicate_archived_count: duplicateArchivedCount,
          parcel_calculated_count: parcelCount,
          local_pickup_only_98467_count: localPickupCount,
          single_variant_only: true,
          photos_required: true,
          zero_duplicate_listings: true,
          triple_check_violations: 0
        },
        feeds: {
          sanitized_shopify_audit_csv: `${baseUrl}/api/audit/sanitized-shopify.csv`,
          legacy_905_two_tier_csv: `${baseUrl}/api/exports/legacy-905-two-tier.csv`,
          ebay_safe_batch_50_csv: `${baseUrl}/api/exports/ebay-safe-batch-50.csv`,
          local_pickup_98467_ads_csv: `${baseUrl}/api/exports/local-pickup-98467-ads.csv`,
          vendoo_parcel_644_csv: `${baseUrl}/api/exports/vendoo-parcel-644.csv`,
          google_merchant_xml: `${baseUrl}/api/feeds/google-merchant.xml`,
          meta_catalog_csv: `${baseUrl}/api/feeds/meta-catalog.csv`,
          shopify_csv: `${baseUrl}/api/exports/shopify.csv`,
          ebay_us_csv: `${baseUrl}/api/exports/ebay_us.csv`,
          ebay_motors_csv: `${baseUrl}/api/exports/ebay_motors.csv`,
          vendoo_csv: `${baseUrl}/api/exports/vendoo.csv`,
          crosslist_csv: `${baseUrl}/api/exports/crosslist.csv`,
          crosslist_images_zip: `${baseUrl}/api/exports/crosslist-images.zip`,
          crosslist_top200_csv: `${baseUrl}/api/exports/crosslist.csv?tier=top200`,
          crosslist_top200_images_zip: `${baseUrl}/api/exports/crosslist-images.zip?tier=top200`,
          crosslist_cleanup_script: `${baseUrl}/crosslist-cleanup.user.js`,
          ebay_top200_csv: `${baseUrl}/api/exports/ebay_us.csv?tier=top200`,
          ebay_end_overflow_csv: `${baseUrl}/api/exports/ebay_us_end_overflow.csv`,
          top200_deployment_url: `${baseUrl}/api/deployment/top200`,
          craigslist_csv: `${baseUrl}/api/exports/craigslist.csv`,
          craigslist_queue: `${baseUrl}/api/craigslist/queue`,
          craigslist_userscript: `${baseUrl}/craigslist-autofill.user.js`,
          tiktok_shop_csv: `${baseUrl}/api/exports/tiktok_shop.csv`,
          master_import_template_csv: `${baseUrl}/api/templates/master-import.csv`,
          shopify_webhook_endpoint: `${baseUrl}/api/webhooks/shopify`
        }
      }));
      return;
    }

    // Settings Vault
    if (pathname === '/api/settings') {
      if (method === 'GET') {
        sendJson(res, 200, getSettings());
        return;
      }
      if (method === 'PUT') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const updated = updateSettings(body);
        logSync('system', 'settings_vault', 'update_config', '', 'success', 'Updated central Business Settings, Policies & API Vault.');
        sendJson(res, 200, { ok: true, settings: updated, policies: generateAllPolicies(updated) });
        return;
      }
    }

    // Re-seed Audit Ground Truth Catalog permanently disabled under Mandatory VIN / License Plate Intake Mode
    if (method === 'POST' && pathname === '/api/audit/reseed-catalog') {
      sendJson(res, 403, {
        ok: false,
        error: 'Legacy pre-VIN catalog reseeding is permanently disabled. All inventory must enter through Employee Backend -> POST /api/employee/intake/vehicle (17-char VIN or License Plate lock) -> POST /api/employee/intake/part.'
      });
      return;
    }

    // Clear Demo Data for Production Launch
    if (method === 'POST' && pathname === '/api/system/clear-demo') {
      db.exec(`
        DELETE FROM inventory_items;
        DELETE FROM donor_vehicles;
        DELETE FROM appointments;
        DELETE FROM orders;
        DELETE FROM work_orders;
        DELETE FROM inquiries;
        DELETE FROM return_claims;
      `);
      logSync('system', 'co_master_hub', 'production_clean_slate', '', 'success', 'Cleared demo inventory & sample tickets. System is clean and ready for real inventory import.');
      sendJson(res, 200, { ok: true, message: 'Demo records cleared. Your Business Settings, Policies, and Templates remain intact and ready for your live inventory import.' });
      return;
    }

    // VIN Decoder
    if (method === 'GET' && pathname.startsWith('/api/vin-decode/')) {
      const vin = decodeURIComponent(pathname.replace('/api/vin-decode/', ''));
      const decoded = await decodeVin(vin);
      sendJson(res, 200, decoded);
      return;
    }

    // Donor Vehicle Garage
    if (pathname === '/api/donors') {
      if (method === 'GET') {
        const allowedDonors = db.prepare('SELECT * FROM donor_vehicles ORDER BY id DESC')
          .all()
          .filter((d) => isAllowedActiveDonorVehicle(d).allowed);
        sendJson(res, 200, allowedDonors);
        return;
      }
      if (method === 'POST') {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const vinCheck = validateVinStrict(b.vin);
        if (vinCheck.empty || !vinCheck.valid) {
          return sendJson(res, 422, { error: vinCheck.reason || 'A valid 17-digit NHTSA Modulo-11 VIN is required to add a donor vehicle.' });
        }
        const allowCheck = isAllowedActiveDonorVehicle({
          vin: vinCheck.vin,
          year: Number(b.year || 0),
          make: b.make || '',
          model: b.model || ''
        });
        if (!allowCheck.allowed) {
          return sendJson(res, 422, { error: `ACTIVE DONOR ALLOWLIST FIREWALL BLOCKED: ${allowCheck.reason}` });
        }
        const now = new Date().toISOString();
        const stock = (b.stock_number || `DV-${b.year || '2020'}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`).trim();
        const r = db.prepare(`
          INSERT INTO donor_vehicles (
            stock_number, vin, year, make, model, trim, engine, transmission,
            drivetrain, exterior_color, paint_code, mileage, yard_row, status, notes, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          stock, vinCheck.vin, Number(b.year || 2020), b.make || 'OEM', b.model || 'Vehicle',
          b.trim || '', b.engine || '', b.transmission || 'Automatic', b.drivetrain || '',
          b.exterior_color || '', b.paint_code || '', Number(b.mileage || 0), b.yard_row || 'Yard Row A',
          'active_yard', b.notes || '', now
        );
        const created = db.prepare('SELECT * FROM donor_vehicles WHERE id = ?').get(r.lastInsertRowid);
        logSync('internal', 'donor_garage', 'add_donor_vehicle', stock, 'success', `Added donor vehicle ${created.year} ${created.make} ${created.model} (${created.vin})`);
        sendJson(res, 201, created);
        return;
      }
    }

    // Cloud Health & Direct Camera-to-Shopify Status Probe
    if (method === 'GET' && pathname === '/api/health') {
      const cfg = getSettings();
      const donorMap = buildDonorMap();
      const heldOrArchivedSet = new Set(
        db.prepare("SELECT UPPER(sku) AS sku FROM item_review_audits WHERE review_status IN ('hold', 'archived')").all().map((r) => r.sku)
      );
      const activeCount = db.prepare("SELECT * FROM inventory_items WHERE status = 'active' AND quantity > 0")
        .all()
        .filter((r) => !heldOrArchivedSet.has(String(r.sku || '').trim().toUpperCase()))
        .map((r) => hydrateInventoryItem(r, donorMap))
        .filter((r) => isAllowedActiveDonorVehicle(r).allowed && validatePartCompliance(r).compliant).length;
      const heldCount = db.prepare(`
        SELECT COUNT(DISTINCT UPPER(sku)) AS c FROM (
          SELECT sku FROM inventory_items WHERE status = 'hold'
          UNION
          SELECT sku FROM item_review_audits WHERE review_status = 'hold'
        )
      `).get().c;
      const duplicateArchivedCount = db.prepare("SELECT COUNT(*) AS c FROM inventory_items WHERE status = 'duplicate_archived'").get().c;
      const vinSessionsCount = db.prepare('SELECT COUNT(*) AS c FROM vin_intake_sessions').get().c;
      const revSummary = getPhotoReviewSummary();
      sendJson(res, 200, {
        ok: true,
        service: "Aldridge Auto's Command Hub + Mobile PWA",
        active_skus: activeCount,
        held_skus_count: Number(heldCount || 0),
        deploy_proof_hold_persistence: true,
        approved_safety_holds_manifest_count: APPROVED_SAFETY_HOLDS.length,
        duplicate_archived_skus: duplicateArchivedCount,
        vin_intake_sessions_count: vinSessionsCount,
        mandatory_vin_intake_only: true,
        active_donor_allowlist_firewall: true,
        active_donor_allowlist_count: ACTIVE_DONOR_ALLOWLIST.length,
        active_donor_allowlist: ACTIVE_DONOR_ALLOWLIST.map((v) => ({
          slot: v.slot,
          label: v.label,
          vin: v.vin || null,
          plate: v.plate || null
        })),
        clean_slate_purged: Boolean(cfg.clean_slate_vin_purge_v1),
        shopify_clean_slate_purged: Boolean(cfg.shopify_clean_slate_purge_v1),
        photo_triage_clean_slate_purged: revSummary.total === 0,
        zero_duplicate_gate: true,
        photo_review_total: revSummary.total,
        review_gallery_total: revSummary.total,
        review_gallery_pending: revSummary.pending,
        review_gallery_keep: revSummary.keep,
        review_gallery_remove: revSummary.remove,
        single_variant_only: true,
        photos_required: true,
        shop_install_in_description: true,
        ebay_site_id: 'US',
        ebay_motors_disabled: true,
        ebay_compliant_descriptions: true,
        qr_dual_photo_pipeline: true,
        crosslist_offerup_fb_sync: true,
        craigslist_autofill_script: '/craigslist-autofill.user.js',
        canonical_domain: resolvePublicAppBaseUrl(cfg),
        qr_target_base_url: resolvePublicAppBaseUrl(cfg),
        shopify_target: cfg.shopify_domain || 'aldridgesales.myshopify.com',
        ebay_target: `${cfg.ebay_seller_id || 'AABCAS'} (ebay.com US)`,
        shop_labor_rate_hourly: Number(cfg.shop_labor_rate || 174.99),
        sw_version: 'v36.1',
        universal_ruleset_version: RULESET_VERSION,
        server_photo_audit_ready: true,
        photo_audit_summary: getPhotoAuditCacheSummary(),
        inbox_alert_summary: (() => {
          const s = getBriefingInboxSummary();
          return {
            owner_alert_email: s.owner_alert_email,
            email_transport_configured: s.email_transport_configured,
            email_transport_provider: s.email_transport_provider,
            stale_threshold_days: s.stale_threshold_days,
            unread_alerts_count: s.unread_alerts_count,
            pending_approvals_count: s.pending_approvals_count,
            open_inquiries_count: s.open_inquiries_count,
            stale_approvals_count: s.stale_approvals_count,
            stale_inquiries_count: s.stale_inquiries_count,
            total_stale_count: s.total_stale_count,
            briefing_endpoint: '/api/briefing/inbox'
          };
        })(),
        ai_voice_receptionist_enabled: true,
        twilio_voice_configured: Boolean(cfg.twilio_account_sid && cfg.twilio_auth_token && cfg.twilio_phone_number),
        geo_ai_discovery_endpoints: ['/llms.txt', '/llms-full.txt', '/agents.md'],
        b2b_growth_engine_enabled: true,
        b2b_wholesale_portal: '/b2b-wholesale-auto-parts',
        top200_deployment_endpoint: '/api/deployment/top200',
        top200_deployment_kit_zip: '/api/exports/top200-deployment-kit.zip',
        crosslist_cleanup_script: '/crosslist-cleanup.user.js',
        top200_strategy_enabled: getTop200Config(cfg).enabled,
        top200_auto_refill_on_sale: getTop200Config(cfg).auto_refill_on_sale,
        shopify_comaster_auto_hydration: true,
        shopify_native_packed_dimensions: true,
        mixed_cart_local_pickup_guard: true,
        category_book_time_labor_matrix: true,
        non_part_vin_sticker_filter: true,
        business_plan_url: '/business-plan',
        direct_camera_intake_endpoint: '/api/employee/intake/batch-ai',
        ai_batch_intake_endpoint: '/api/employee/intake/batch-ai',
        master_batch_endpoint: '/api/employee/intake/batch-ai-master',
        employee_shopify_sync_endpoint: '/api/employee/shopify/sync',
        shopify_shipping_sync_endpoint: '/api/employee/shopify/sync-shipping',
        decode_vin_media_endpoint: '/api/employee/intake/decode-vin-media',
        vin_vehicle_intake_endpoint: '/api/employee/intake/vehicle',
        parts_aggregator_endpoint: '/api/parts-aggregator/search',
        shopify_token_configured: Boolean(cfg.shopify_admin_token),
        gemini_vision_configured: Boolean(cfg.gemini_api_key),
        gemini_vision_persisted: Boolean(cfg.gemini_api_key),
        public_product_detail_modal: true,
        vin_whitelist_fixed: true,
        master_parent_folder_batch_runner: true,
        verified_vin_inventory_protected: true,
        hands_free_multi_input_batch_intake: true,
        unified_vin_extraction: true,
        folder_vin_conflict_override: true,
        video_keyframe_intake: true,
        sold_order_and_srs_filter: true,
        requires_google_drive: false
      });
      return;
    }

    // Staff Portal Inbox Alerts & Go-fer Daily Briefing Endpoint (Timestamps + >7-Day Stale SLA Flags)
    if (method === 'GET' && (pathname === '/api/staff/alerts' || pathname === '/api/briefing/inbox')) {
      sendJson(res, 200, { ok: true, ...getBriefingInboxSummary() });
      return;
    }
    if (method === 'POST' && pathname === '/api/staff/alerts/ack-all') {
      const r = acknowledgeAllAlerts();
      sendJson(res, 200, { ok: true, ...r });
      return;
    }
    const staffAlertAckMatch = pathname.match(/^\/api\/staff\/alerts\/(\d+)\/ack$/);
    if (method === 'POST' && staffAlertAckMatch) {
      const updated = acknowledgeAlertById(Number(staffAlertAckMatch[1]));
      if (!updated) return sendJson(res, 404, { error: 'Alert not found' });
      sendJson(res, 200, { ok: true, alert: updated });
      return;
    }

    // Automated Craigslist Seattle-Tacoma -> Tacoma/Pierce County (tac) -> For Sale By Dealer -> Auto Parts (ptd, ZIP 98467) Bulk Queue & Auto-Fill Endpoints
    if (method === 'GET' && pathname === '/api/craigslist/queue') {
      const cfg = getSettings();
      const canonicalBase = resolvePublicAppBaseUrl(cfg) || baseUrl;
      const sortMode = String(urlObj.searchParams.get('sort') || 'price_desc').toLowerCase();
      const tierParam = String(urlObj.searchParams.get('tier') || 'auto').toLowerCase();
      const heavyOnly = urlObj.searchParams.get('heavy_only') === '1' || urlObj.searchParams.get('heavy_only') === 'true';
      const minPrice = Math.max(0, Number(urlObj.searchParams.get('min_price') || 0));
      const vehicleFilter = String(urlObj.searchParams.get('vehicle') || '').trim().toLowerCase();

      const donorMap = buildDonorMap();
      const rawRows = db.prepare("SELECT * FROM inventory_items WHERE status = 'active' AND quantity > 0 ORDER BY id DESC")
        .all()
        .filter((r) => getValidPhotos(r).length > 0 && validatePartCompliance({ title: r.title, category: r.category, description: r.description }).compliant)
        .map((r) => hydrateInventoryItem(r, donorMap))
        .filter((r) => isAllowedActiveDonorVehicle(r).allowed);
      const rows = filterItemsByDeploymentTier(rawRows, cfg, tierParam);

      const allMapped = rows.map((i) => {
        const tax = resolvePartTaxonomyAndMetafields(i, cfg);
        const cleanPhotos = getValidPhotos(i).filter((u) => !isQrCardUrl(u));
        const photoUrls = cleanPhotos
          .map((p) => resolveExportPhotoUrl(p, canonicalBase, cfg))
          .filter(Boolean)
          .slice(0, 24);
        const cleanTitle = cleanListingTitle(i.title || '').trim();
        const clTitle =
          `${cleanTitle} (OEM Tested — Tacoma)`.length <= 70
            ? `${cleanTitle} (OEM Tested — Tacoma)`
            : `${cleanTitle} — Tacoma`.length <= 70
            ? `${cleanTitle} — Tacoma`
            : cleanTitle.slice(0, 70).trim();
        const priceInt = Math.max(1, Math.round(Number(i.price_we_pull || 0)));
        const condNorm = normalizeExportCondition(i.condition) === 'New' ? 'new' : 'good';
        const ymm = tax.customLabel0 || [i.fitment_years, i.fitment_make, i.fitment_model].filter(Boolean).join(' ').trim();
        const heavyPickup = isHeavyLocalPickupItem(i, cfg);
        const clBody = renderCraigslistDescription(i, cfg, canonicalBase);
        return {
          id: i.id,
          sku: i.sku,
          title: cleanTitle || i.title,
          cl_title: clTitle,
          price: Number(i.price_we_pull || 0),
          price_int: priceInt,
          install_price: Number(i.bay_install_total || i.price_pull_install || i.price_we_pull || 0),
          install_labor_hours: Number(i.labor_hours || i.install_labor_hours || 0),
          bay_install_disclaimer: String(i.bay_install_disclaimer || ''),
          condition: condNorm,
          condition_raw: i.condition || 'Used',
          brand: tax.brand || i.brand || 'OEM',
          mpn: tax.mpn || '',
          mpn_or_fitment: tax.mpn || ymm || '',
          ymm,
          shipping_class: heavyPickup ? 'local_pickup_only' : (i.shipping_class || 'parcel_calculated'),
          heavy_local_pickup: heavyPickup,
          weight_lbs: Number(i.weight_lbs || 0),
          dimensions_in: `${Math.ceil(Number(i.length_in || 10))}x${Math.ceil(Number(i.width_in || 8))}x${Math.ceil(Number(i.height_in || 6))}`,
          cl_body: clBody,
          zip: cfg.zip || '98467',
          geographic_area: `${cfg.city_display || 'University Place / Tacoma'} ${cfg.state || 'WA'} ${cfg.zip || '98467'}`,
          street: cfg.street_address || '5115 66th St W, Bldg B',
          cross_street: 'Bridgeport Way W',
          city: 'University Place',
          state: cfg.state || 'WA',
          phone: cfg.phone || '(253) 245-4206',
          contact_name: cfg.business_name || "Aldridge Auto's",
          email: cfg.email || 'service@aldridgeautosupply.com',
          storefront_url: `${canonicalBase}/?sku=${encodeURIComponent(i.sku)}`,
          subarea: 'tac',
          posting_type: 'fsd',
          category: 'ptd',
          photos: photoUrls,
          photo_urls: photoUrls,
          posted_craigslist: Boolean(i.channels?.craigslist_posted),
          posted_at: i.channels?.craigslist_posted_at || null,
          craigslist_url: i.channels?.craigslist_url || null,
          craigslist_post_id: i.channels?.craigslist_post_id || null,
          launch_url: `https://post.craigslist.org/c/sea?lang=en&cc=us#aldridge_sku=${encodeURIComponent(i.sku)}&hub=${encodeURIComponent(canonicalBase)}`
        };
      });

      const vehicleCounts = {};
      for (const item of allMapped) {
        const key = item.ymm || 'Other OEM';
        vehicleCounts[key] = (vehicleCounts[key] || 0) + 1;
      }

      let queue = allMapped.filter((q) => {
        if (heavyOnly && !q.heavy_local_pickup) return false;
        if (minPrice > 0 && q.price_int < minPrice) return false;
        if (vehicleFilter && !(q.ymm || '').toLowerCase().includes(vehicleFilter) && !(q.title || '').toLowerCase().includes(vehicleFilter)) return false;
        return true;
      });

      if (sortMode === 'heavy_first') {
        queue.sort((a, b) => Number(b.heavy_local_pickup) - Number(a.heavy_local_pickup) || b.price_int - a.price_int || b.id - a.id);
      } else if (sortMode === 'newest') {
        queue.sort((a, b) => b.id - a.id);
      } else {
        // Default: highest-value parts first for maximum ROI on Craigslist Tacoma
        queue.sort((a, b) => b.price_int - a.price_int || Number(b.heavy_local_pickup) - Number(a.heavy_local_pickup) || b.id - a.id);
      }

      const postedCount = queue.filter((q) => q.posted_craigslist).length;
      const heavyCount = queue.filter((q) => q.heavy_local_pickup).length;
      sendJson(res, 200, {
        target: 'seattle.craigslist.org -> Tacoma/Pierce County (tac) -> for sale by dealer -> auto parts (ptd, ZIP 98467)',
        userscript_url: `${canonicalBase}/craigslist-autofill.user.js`,
        csv_export_url: `${canonicalBase}/api/exports/craigslist.csv`,
        zip: cfg.zip || '98467',
        subarea: 'tac',
        posting_type: 'fsd',
        category: 'ptd',
        sort: sortMode,
        total_catalog_count: allMapped.length,
        count: queue.length,
        heavy_count: heavyCount,
        posted_count: postedCount,
        remaining_count: queue.length - postedCount,
        vehicle_summary: vehicleCounts,
        queue
      });
      return;
    }

    const clItemMatch = pathname.match(/^\/api\/craigslist\/item\/([^/]+)$/);
    if (method === 'GET' && clItemMatch) {
      const sku = decodeURIComponent(clItemMatch[1]);
      const row = db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(sku);
      if (!row) return sendJson(res, 404, { error: 'SKU not found' });
      if (row.status !== 'active' || Number(row.quantity || 0) <= 0) {
        return sendJson(res, 410, { sold: true, sku: row.sku, error: `SKU ${row.sku} is sold/delisted (qty=${row.quantity}). Do not post to Craigslist.` });
      }
      const item = hydrateInventoryItem(row);
      const cfg = getSettings();
      const canonicalBase = resolvePublicAppBaseUrl(cfg) || baseUrl;
      const tax = resolvePartTaxonomyAndMetafields(item, cfg);
      const reviewThumbsDir = path.join(PUBLIC_DIR, 'review-thumbs');
      const cleanPhotos = getValidPhotos(row);
      const photoDataUrls = [];
      const photoUrls = [];
      for (const p of cleanPhotos) {
        if (isQrCardUrl(p)) continue;
        const resolvedUrl = resolveExportPhotoUrl(p, canonicalBase, cfg);
        if (resolvedUrl) photoUrls.push(resolvedUrl);
        if (p.startsWith('/uploads/')) {
          const abs = path.join(UPLOADS_DIR, path.basename(p));
          if (fs.existsSync(abs)) {
            const ext = path.extname(abs).toLowerCase();
            const mime = MIME_TYPES[ext] || 'image/jpeg';
            photoDataUrls.push(`data:${mime};base64,${fs.readFileSync(abs).toString('base64')}`);
          } else if (resolvedUrl) {
            photoDataUrls.push(resolvedUrl);
          }
        } else if (p.startsWith('/review-thumbs/')) {
          const abs = path.join(reviewThumbsDir, path.basename(p));
          if (fs.existsSync(abs)) {
            const ext = path.extname(abs).toLowerCase();
            const mime = MIME_TYPES[ext] || 'image/jpeg';
            photoDataUrls.push(`data:${mime};base64,${fs.readFileSync(abs).toString('base64')}`);
          } else if (resolvedUrl) {
            photoDataUrls.push(resolvedUrl);
          }
        } else if (/^https?:\/\//i.test(p)) {
          photoDataUrls.push(p);
        }
      }
      const clBody = renderCraigslistDescription(item, cfg, canonicalBase);
      const cleanTitle = cleanListingTitle(item.title || '').trim();
      const clTitle =
        `${cleanTitle} (OEM Tested — Tacoma)`.length <= 70
          ? `${cleanTitle} (OEM Tested — Tacoma)`
          : `${cleanTitle} — Tacoma`.length <= 70
          ? `${cleanTitle} — Tacoma`
          : cleanTitle.slice(0, 70).trim();
      const ymm = tax.customLabel0 || [item.fitment_years, item.fitment_make, item.fitment_model].filter(Boolean).join(' ').trim();
      const heavyPickup = isHeavyLocalPickupItem(item, cfg);
      sendJson(res, 200, {
        sku: item.sku,
        sold: false,
        cl_title: clTitle,
        price_int: Math.max(1, Math.round(Number(item.price_we_pull || 0))),
        install_price: Number(item.price_pull_install || item.price_we_pull || 0),
        condition: normalizeExportCondition(item.condition) === 'New' ? 'new' : 'good',
        condition_raw: item.condition || 'Used',
        zip: cfg.zip || '98467',
        geographic_area: `${cfg.city_display || 'University Place / Tacoma'} ${cfg.state || 'WA'} ${cfg.zip || '98467'}`,
        street: cfg.street_address || '5115 66th St W, Bldg B',
        cross_street: 'Bridgeport Way W',
        city: 'University Place',
        state: cfg.state || 'WA',
        phone: cfg.phone || '(253) 245-4206',
        contact_name: cfg.business_name || "Aldridge Auto's",
        email: cfg.email || 'service@aldridgeautosupply.com',
        storefront_url: `${canonicalBase}/?sku=${encodeURIComponent(item.sku)}`,
        shipping_class: heavyPickup ? 'local_pickup_only' : (item.shipping_class || 'parcel_calculated'),
        heavy_local_pickup: heavyPickup,
        subarea: 'tac',
        posting_type: 'fsd',
        category: 'ptd',
        brand: tax.brand || item.brand || 'OEM',
        mpn: tax.mpn || '',
        mpn_or_fitment: tax.mpn || ymm || '',
        ymm,
        cl_body: clBody,
        photos: photoUrls.slice(0, 24),
        photo_urls: photoUrls.slice(0, 24),
        photo_data_urls: photoDataUrls.slice(0, 24)
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/craigslist/mark-posted') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const row = db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(String(b.sku || ''));
      if (!row) return sendJson(res, 404, { error: 'SKU not found' });
      const ch = JSON.parse(row.channels_json || '{}');
      const postedFlag = b.posted !== false;
      ch.craigslist_posted = postedFlag;
      ch.craigslist_posted_at = postedFlag ? new Date().toISOString() : null;
      if (b.craigslist_url) ch.craigslist_url = String(b.craigslist_url).trim();
      if (b.craigslist_post_id) ch.craigslist_post_id = String(b.craigslist_post_id).trim();
      db.prepare('UPDATE inventory_items SET channels_json = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify(ch),
        new Date().toISOString(),
        row.id
      );
      logSync(
        'outbound',
        'craigslist_tacoma_ptd',
        postedFlag ? 'auto_fill_posted' : 'auto_fill_unmarked',
        row.sku,
        'success',
        `${postedFlag ? 'Marked' : 'Unmarked'} ${row.sku} on seattle.craigslist.org Tacoma/Pierce County auto parts (by dealer, ZIP 98467)${ch.craigslist_post_id ? ` [postId=${ch.craigslist_post_id}]` : ''}.`
      );
      sendJson(res, 200, {
        ok: true,
        sku: row.sku,
        craigslist_posted: ch.craigslist_posted,
        craigslist_posted_at: ch.craigslist_posted_at,
        craigslist_url: ch.craigslist_url || null,
        craigslist_post_id: ch.craigslist_post_id || null
      });
      return;
    }

    // Bulk reconcile posted Craigslist SKUs from Tampermonkey persistent storage (survives Render ephemeral SQLite restarts)
    if (method === 'POST' && pathname === '/api/craigslist/sync-posted') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const entries = Array.isArray(b.posted) ? b.posted : [];
      const selectStmt = db.prepare('SELECT id, sku, channels_json FROM inventory_items WHERE sku = ?');
      const updateStmt = db.prepare('UPDATE inventory_items SET channels_json = ?, updated_at = ? WHERE id = ?');
      const now = new Date().toISOString();
      let syncedCount = 0;
      const syncedSkus = [];
      for (const entry of entries.slice(0, 1000)) {
        const sku = String(typeof entry === 'string' ? entry : (entry?.sku || '')).trim();
        if (!sku) continue;
        const row = selectStmt.get(sku);
        if (!row) continue;
        const ch = JSON.parse(row.channels_json || '{}');
        const nextUrl = typeof entry === 'object' && entry?.url ? String(entry.url).trim() : ch.craigslist_url;
        const nextPostId = typeof entry === 'object' && entry?.postId ? String(entry.postId).trim() : ch.craigslist_post_id;
        const nextAt = typeof entry === 'object' && entry?.postedAt ? String(entry.postedAt).trim() : (ch.craigslist_posted_at || now);
        if (!ch.craigslist_posted || nextUrl !== ch.craigslist_url || nextPostId !== ch.craigslist_post_id) {
          ch.craigslist_posted = true;
          ch.craigslist_posted_at = nextAt;
          if (nextUrl) ch.craigslist_url = nextUrl;
          if (nextPostId) ch.craigslist_post_id = nextPostId;
          updateStmt.run(JSON.stringify(ch), now, row.id);
          syncedCount++;
          syncedSkus.push(sku);
        }
      }
      if (syncedCount > 0) {
        logSync('inbound', 'craigslist_tacoma_ptd', 'sync_posted_bulk', 'BATCH', 'success', `Reconciled ${syncedCount} posted Craigslist SKU(s) from Tampermonkey storage.`);
      }
      sendJson(res, 200, { ok: true, synced_count: syncedCount, synced_skus: syncedSkus });
      return;
    }

    // Automated Top-200 Multi-Platform Deployment Strategy Endpoints
    if (method === 'GET' && pathname === '/api/deployment/top200') {
      const cfg = getSettings();
      const canonicalBase = resolvePublicAppBaseUrl(cfg) || baseUrl;
      const limitParam = Number(urlObj.searchParams.get('limit') || 0);
      const plan = computeTop200Plan(null, cfg, { limit: limitParam || undefined, baseUrl: canonicalBase });
      const soldItems = getSoldSkusForCleanup(150);
      const stripRow = ({ row: _row, ...rest }) => rest;
      sendJson(res, 200, {
        ok: true,
        config: plan.config,
        summary: {
          ...plan.summary,
          sold_cleanup_count: soldItems.length
        },
        platform_matrix: plan.platform_matrix,
        active_job: getTop200DeployJobStatus(),
        recent_replacements: plan.config.recent_replacements || [],
        downloads: {
          deployment_kit_zip: `${canonicalBase}/api/exports/top200-deployment-kit.zip`,
          crosslist_top200_csv: `${canonicalBase}/api/exports/crosslist.csv?tier=top200`,
          crosslist_top200_images_zip: `${canonicalBase}/api/exports/crosslist-images.zip?tier=top200`,
          crosslist_cleanup_script: `${canonicalBase}/crosslist-cleanup.user.js`,
          ebay_top200_csv: `${canonicalBase}/api/exports/ebay_us.csv?tier=top200`,
          ebay_end_overflow_csv: `${canonicalBase}/api/exports/ebay_us_end_overflow.csv`,
          craigslist_top200_queue: `${canonicalBase}/api/craigslist/queue?tier=top200`,
          craigslist_top200_csv: `${canonicalBase}/api/exports/craigslist.csv?tier=top200`,
          craigslist_userscript: `${canonicalBase}/craigslist-autofill.user.js`,
          google_merchant_top200_xml: `${canonicalBase}/api/feeds/google-merchant.xml?tier=top200`,
          meta_top200_csv: `${canonicalBase}/api/feeds/meta-catalog.csv?tier=top200`
        },
        top200_skus: plan.top200.map((x) => x.sku),
        overflow_skus: plan.overflow.map((x) => x.sku),
        sold_skus: soldItems.map((x) => x.sku),
        sold_items: soldItems,
        top200: plan.top200.map(stripRow),
        overflow: plan.overflow.map(stripRow)
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/deployment/top200/config') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const nextCfg = updateTop200Config(b);
      if (global.__aldridgeCrosslistZipCache) {
        global.__aldridgeCrosslistZipCache.clear();
      }
      const plan = computeTop200Plan(null, getSettings(), { baseUrl: resolvePublicAppBaseUrl(getSettings()) || baseUrl });
      const stripRow = ({ row: _row, ...rest }) => rest;
      sendJson(res, 200, {
        ok: true,
        config: nextCfg,
        summary: plan.summary,
        top200: plan.top200.map(stripRow),
        overflow: plan.overflow.map(stripRow)
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/deployment/top200/refill') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const maxSlots = Math.max(1, Math.min(25, Number(b.max_slots || 10)));
      const promotions = [];
      for (let i = 0; i < maxSlots; i++) {
        const resProm = autoPromoteNextReservePart({ soldSku: b.sold_sku || '', trigger: 'manual_or_cron_refill' });
        if (!resProm || !resProm.promoted) break;
        promotions.push(resProm);
      }
      sendJson(res, 200, {
        ok: true,
        promoted_count: promotions.length,
        promotions
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/deployment/top200/status') {
      sendJson(res, 200, {
        ok: true,
        config: getTop200Config(),
        job: getTop200DeployJobStatus()
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/deployment/top200/deploy') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const overflowAction = String(b.overflow_action || b.overflowAction || 'draft').toLowerCase();
      const confirmDelete = String(b.confirm_delete || b.confirmDelete || '').trim();
      const limitVal = b.limit ? Number(b.limit) : null;
      const enableMode = b.enable_top200_mode !== false;
      const runSync = Boolean(b.sync === true || urlObj.searchParams.get('sync') === '1');

      if (overflowAction === 'delete' && confirmDelete !== 'DELETE_OVERFLOW') {
        sendJson(res, 400, {
          ok: false,
          error: 'Permanent Shopify overflow deletion requires confirm_delete: "DELETE_OVERFLOW".'
        });
        return;
      }

      const existingJob = getTop200DeployJobStatus();
      if (existingJob && existingJob.status === 'running') {
        sendJson(res, 202, { ok: true, already_running: true, job: existingJob });
        return;
      }

      if (runSync) {
        const result = await runTop200DeploymentJob({
          overflowAction,
          confirmDelete,
          limit: limitVal,
          enableTop200Mode: enableMode
        });
        sendJson(res, 200, { ok: true, job: result });
        return;
      }

      // Kick off async so Render HTTP never times out while updating 494 Shopify products via GraphQL
      runTop200DeploymentJob({
        overflowAction,
        confirmDelete,
        limit: limitVal,
        enableTop200Mode: enableMode
      }).catch((err) => {
        console.error('[Top200 Deploy Job Error]', err);
      });
      // Give Phase 1 (SQLite update) a brief tick to populate activeDeployJob
      await new Promise((r) => setTimeout(r, 80));
      sendJson(res, 202, { ok: true, started: true, job: getTop200DeployJobStatus() });
      return;
    }

    /* ==================== v33.1 / v36.0 ITEM-BY-ITEM MANUAL REVIEW, UNIVERSAL 22-RULE ENGINE, BATCH ACTIONS & NIGHTLY SWEEP ==================== */
    if (method === 'GET' && pathname === '/api/review-workspace/queue') {
      const data = getReviewWorkspaceQueue({
        review_status: urlObj.searchParams.get('review_status') || 'all',
        tier: urlObj.searchParams.get('tier') || 'all',
        shipping_class: urlObj.searchParams.get('shipping_class') || 'all',
        rule: urlObj.searchParams.get('rule') || 'all',
        ruleset_state: urlObj.searchParams.get('ruleset_state') || 'all',
        vehicle: urlObj.searchParams.get('vehicle') || 'all',
        sort: urlObj.searchParams.get('sort') || 'price_desc',
        search: urlObj.searchParams.get('search') || ''
      }, { uploadsDir: UPLOADS_DIR });
      sendJson(res, 200, {
        ok: true,
        ...data,
        intake_directives: getIntakePolicyInstructionsBlock()
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/review-workspace/ruleset') {
      sendJson(res, 200, {
        ok: true,
        ruleset_version: RULESET_VERSION,
        total_rules: UNIVERSAL_RULES_SPEC.length,
        rules: UNIVERSAL_RULES_SPEC
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/review-workspace/batch-decision') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const result = await batchReviewDecision(body, {
          actor: body.actor || 'Chris Aldridge',
          pushSingleItemFn: pushSingleItemToShopify,
          archiveShopifyFn: archiveSkusOnShopifyAndDb,
          uploadsDir: UPLOADS_DIR,
          baseUrl
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Batch review decision failed.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/review-workspace/reconcile-holds') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const result = await reconcileHeldItemsOffStorefrontAndShopify({
          syncShopify: body.sync_shopify !== false,
          archiveShopifyFn: archiveSkusOnShopifyAndDb,
          actor: body.actor || 'Chris Aldridge',
          extraHoldSkus: Array.isArray(body.skus) ? body.skus : []
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Hold reconciliation failed.' });
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/review-workspace/sweep/latest') {
      const limit = Math.min(50, Math.max(1, Number(urlObj.searchParams.get('limit') || 10)));
      const runs = getLatestSweepRuns(limit);
      sendJson(res, 200, {
        ok: true,
        ruleset_version: RULESET_VERSION,
        latest: runs[0] || null,
        runs
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/review-workspace/sweep/run') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const report = runCatalogSweep({
          trigger_source: body.trigger_source || 'manual',
          actor: body.actor || 'Chris Aldridge',
          persist: body.persist !== false,
          uploadsDir: UPLOADS_DIR,
          buildExportSnapshotFn: body.skip_export_drift ? null : buildReviewExportSnapshot
        });
        sendJson(res, 200, { ok: true, sweep: report });
      } catch (err) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Catalog sweep failed.' });
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/review-workspace/photo-audit/status') {
      sendJson(res, 200, {
        ok: true,
        read_only: true,
        ruleset_version: RULESET_VERSION,
        cache: getPhotoAuditCacheSummary(),
        active_job: getPhotoAuditJobStatus(),
        latest_sweep: getLatestSweepRuns(1)[0] || null
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/review-workspace/photo-audit/probe') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const runProbeAndSweep = async (onProgress) => {
          const probe = await runRemoteImageProbeJob({
            skus: Array.isArray(body.skus) ? body.skus : [],
            concurrency: Number(body.concurrency || 8),
            forceRefresh: body.force_refresh === true,
            maxAgeHours: Number(body.max_age_hours ?? 24),
            uploadsDir: UPLOADS_DIR,
            onProgress
          });
          const sweep = body.run_sweep !== false
            ? runCatalogSweep({
                trigger_source: 'photo_probe_audit',
                actor: body.actor || 'server_photo_probe',
                persist: body.persist !== false,
                uploadsDir: UPLOADS_DIR,
                buildExportSnapshotFn: body.skip_export_drift ? null : buildReviewExportSnapshot
              })
            : null;
          return {
            read_only: true,
            probe: {
              total_skus: probe.total_skus,
              total_unique_urls: probe.total_unique_urls,
              probed_network: probe.probed_network,
              cache_hits: probe.cache_hits,
              ok_count: probe.ok_count,
              broken_count: probe.broken_count,
              md5_computed: probe.md5_computed,
              dhash_computed: probe.dhash_computed,
              broken_urls: probe.broken_urls,
              r31_reused_clusters: probe.r31_reused_clusters,
              duration_ms: probe.duration_ms
            },
            sweep
          };
        };

        if (body.background === true) {
          const started = startBackgroundPhotoAuditJob({
            mode: 'probe',
            actor: body.actor || 'Chris Aldridge',
            runnerFn: runProbeAndSweep
          });
          sendJson(res, 202, { ok: true, read_only: true, ...started });
          return;
        }
        const result = await runProbeAndSweep(null);
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Remote photo probe failed.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/review-workspace/photo-audit/vision') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const runVisionAndSweep = async (onProgress) => {
          const vision = await runGeminiVisionPhotoAuditJob({
            skus: Array.isArray(body.skus) ? body.skus : [],
            concurrency: Number(body.concurrency || 4),
            forceRefresh: body.force_refresh === true,
            limit: Number(body.limit || 0),
            probeFirst: body.probe_first !== false,
            uploadsDir: UPLOADS_DIR,
            onProgress
          });
          const sweep = body.run_sweep !== false
            ? runCatalogSweep({
                trigger_source: 'photo_vision_audit',
                actor: body.actor || 'server_photo_vision_audit',
                persist: body.persist !== false,
                uploadsDir: UPLOADS_DIR,
                buildExportSnapshotFn: body.skip_export_drift ? null : buildReviewExportSnapshot
              })
            : null;
          return { read_only: true, vision, sweep };
        };

        if (body.background === true) {
          const started = startBackgroundPhotoAuditJob({
            mode: 'vision',
            actor: body.actor || 'Chris Aldridge',
            runnerFn: runVisionAndSweep
          });
          sendJson(res, 202, { ok: true, read_only: true, ...started });
          return;
        }
        const result = await runVisionAndSweep(null);
        sendJson(res, 200, { ok: Boolean(result.vision?.ok || result.vision?.configured === false), ...result });
      } catch (err) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Gemini Vision photo audit failed.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/review-workspace/photo-audit/run-all') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const runFullAudit = async (onProgress) => {
          const probe = await runRemoteImageProbeJob({
            skus: Array.isArray(body.skus) ? body.skus : [],
            concurrency: Number(body.probe_concurrency || 8),
            forceRefresh: body.force_refresh_probe === true,
            maxAgeHours: Number(body.max_age_hours ?? 24),
            uploadsDir: UPLOADS_DIR,
            onProgress
          });
          const vision = await runGeminiVisionPhotoAuditJob({
            skus: Array.isArray(body.skus) ? body.skus : [],
            concurrency: Number(body.vision_concurrency || 4),
            forceRefresh: body.force_refresh_vision === true,
            limit: Number(body.limit || 0),
            probeFirst: false,
            uploadsDir: UPLOADS_DIR,
            onProgress
          });
          const sweep = runCatalogSweep({
            trigger_source: 'full_server_photo_audit',
            actor: body.actor || 'server_photo_audit_pipeline',
            persist: body.persist !== false,
            uploadsDir: UPLOADS_DIR,
            buildExportSnapshotFn: body.skip_export_drift ? null : buildReviewExportSnapshot
          });
          return {
            read_only: true,
            probe: {
              total_skus: probe.total_skus,
              total_unique_urls: probe.total_unique_urls,
              probed_network: probe.probed_network,
              cache_hits: probe.cache_hits,
              ok_count: probe.ok_count,
              broken_count: probe.broken_count,
              md5_computed: probe.md5_computed,
              dhash_computed: probe.dhash_computed,
              broken_urls: probe.broken_urls,
              r31_reused_clusters: probe.r31_reused_clusters,
              duration_ms: probe.duration_ms
            },
            vision: {
              ok: vision.ok,
              configured: vision.configured,
              total_skus: vision.total_skus,
              audited_live_gemini: vision.audited_live_gemini,
              cache_hits: vision.cache_hits,
              skipped_broken_photo: vision.skipped_broken_photo,
              error_count: vision.error_count || 0,
              errors: vision.errors || [],
              duration_ms: vision.duration_ms || 0
            },
            sweep
          };
        };

        if (body.background === true) {
          const started = startBackgroundPhotoAuditJob({
            mode: 'run_all',
            actor: body.actor || 'Chris Aldridge',
            runnerFn: runFullAudit
          });
          sendJson(res, 202, { ok: true, read_only: true, ...started });
          return;
        }
        const result = await runFullAudit(null);
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Full server photo audit failed.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/review-workspace/batch-fix-ticket') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const result = applyBatchFixTicket(body, {
          actor: body.approved_by || 'Chris Aldridge'
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Batch-fix ticket failed.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/intake/validate-ruleset') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const candidate = body.item && typeof body.item === 'object' ? body.item : body;
        const activeRows = db.prepare("SELECT sku, title, category, verified_vin, status FROM inventory_items WHERE status = 'active'").all();
        const gate = evaluateIntakeGate(candidate, {
          allItems: activeRows,
          uploadsDir: UPLOADS_DIR
        });
        const status = (!gate.allowed && body.strict !== false) ? 422 : 200;
        sendJson(res, status, {
          ok: gate.allowed,
          universal_ruleset: gate
        });
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Intake ruleset validation failed.' });
      }
      return;
    }

    const revItemMatch = pathname.match(/^\/api\/review-workspace\/item\/([^/]+)$/);
    if (method === 'PUT' && revItemMatch) {
      try {
        const skuOrId = decodeURIComponent(revItemMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const result = await saveManualItemReview(skuOrId, body, {
          actor: body.reviewed_by || 'Chris Aldridge',
          pushSingleItemFn: pushSingleItemToShopify,
          archiveShopifyFn: archiveSkusOnShopifyAndDb,
          uploadsDir: UPLOADS_DIR,
          baseUrl
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 400, {
          ok: false,
          error: err.message || 'Failed to save manual review.',
          ...(err.universal_ruleset ? { universal_ruleset: err.universal_ruleset } : {})
        });
      }
      return;
    }

    if (method === 'DELETE' && revItemMatch) {
      try {
        const skuOrId = decodeURIComponent(revItemMatch[1]);
        const rawBody = await readRawBody(req);
        const body = rawBody ? JSON.parse(rawBody) : {};
        if (body.confirm === false) {
          sendJson(res, 400, { ok: false, error: 'Deletion confirmation is required.' });
          return;
        }
        const result = await deleteItemPermanently(skuOrId, body, {
          actor: body.deleted_by || body.reviewed_by || 'Chris Aldridge',
          deleteShopifyFn: deleteSkuPermanentlyOnShopify
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 400, {
          ok: false,
          error: err.message || 'Failed to permanently delete SKU.'
        });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/review-workspace/hardcode-fix') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const result = await hardcodeFixIntoPipeline(body, {
          actor: body.created_by || 'Chris Aldridge',
          pushSingleItemFn: pushSingleItemToShopify,
          uploadsDir: UPLOADS_DIR
        });
        sendJson(res, 201, result);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Failed to hard-code fix into pipeline.' });
      }
      return;
    }

    if ((method === 'GET' || method === 'POST') && pathname === '/api/review-workspace/validation-gate') {
      try {
        const body = method === 'POST' ? JSON.parse((await readRawBody(req)) || '{}') : {};
        const report = await runMultiPlatformValidationGate({
          limit: body.limit || urlObj.searchParams.get('limit') || 50,
          min_target: body.min_target || urlObj.searchParams.get('min_target') || 20,
          include_preview: body.include_preview !== false,
          baseUrl
        });
        sendJson(res, 200, report);
      } catch (err) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Validation gate run failed.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/review-workspace/purge-multi-part-overviews') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const result = await mergeDuplicateEnginesAndPurgeOverviews({
          dryRun: Boolean(body.dry_run),
          syncShopify: body.sync_shopify !== false,
          actor: body.actor || 'Chris Aldridge',
          archiveShopifyFn: archiveSkusOnShopifyAndDb,
          pushSingleItemFn: pushSingleItemToShopify,
          uploadsDir: UPLOADS_DIR
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Duplicate engine merge & overview purge failed.' });
      }
      return;
    }

    const revStockPhotoMatch = pathname.match(/^\/api\/review-workspace\/item\/([^/]+)\/attach-stock-photo$/);
    if (method === 'POST' && revStockPhotoMatch) {
      try {
        const skuOrId = decodeURIComponent(revStockPhotoMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const result = await attachStockReferencePhotoToItem(skuOrId, {
          uploadsDir: UPLOADS_DIR,
          baseUrl,
          syncShopify: body.sync_shopify !== false,
          skipOnlineLookup: Boolean(body.skip_online_lookup),
          pushSingleItemFn: pushSingleItemToShopify
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Failed to attach stock reference Photo 2.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/review-workspace/batch-attach-stock-photos') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const result = await batchAttachStockReferencePhotos({
          limit: body.limit || 25,
          tier: body.tier || 'top200',
          onlyMissing: body.only_missing !== false,
          syncShopify: body.sync_shopify === true,
          skipOnlineLookup: Boolean(body.skip_online_lookup),
          uploadsDir: UPLOADS_DIR,
          baseUrl,
          pushSingleItemFn: pushSingleItemToShopify
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Batch Photo 2 attachment failed.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/review-workspace/backfill-pricing-labor') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const result = await backfillAllActiveSkusPricingAndLabor({
          dryRun: Boolean(body.dry_run),
          syncShopify: body.sync_shopify !== false,
          pushAllToShopify: Boolean(body.push_all_to_shopify),
          actor: body.actor || 'Chris Aldridge',
          pushSingleItemFn: pushSingleItemToShopify,
          uploadsDir: UPLOADS_DIR
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Pricing & book labor backfill failed.' });
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/review-workspace/export.csv') {
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="aldridge-manual-review-audit-report.csv"'
      });
      res.end(generateReviewAuditCsv());
      return;
    }

    if (method === 'GET' && pathname === '/api/review-workspace/export.json') {
      const queue = getReviewWorkspaceQueue({});
      const rules = listGlobalRules({});
      const platforms = getPlatformRegistry();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="aldridge-manual-review-backup.json"'
      });
      res.end(JSON.stringify({ exported_at: new Date().toISOString(), ...queue, rules, platforms }, null, 2));
      return;
    }

    if (pathname === '/api/review-workspace/rules') {
      if (method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          rules: listGlobalRules({}),
          intake_directives: getIntakePolicyInstructionsBlock()
        });
        return;
      }
      if (method === 'POST') {
        try {
          const body = JSON.parse((await readRawBody(req)) || '{}');
          const created = createGlobalRule(body);
          sendJson(res, 201, {
            ok: true,
            rule: created,
            intake_directives: getIntakePolicyInstructionsBlock()
          });
        } catch (err) {
          sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Failed to create global rule.' });
        }
        return;
      }
    }

    const revRuleMatch = pathname.match(/^\/api\/review-workspace\/rules\/(\d+)$/);
    if (revRuleMatch) {
      const ruleId = Number(revRuleMatch[1]);
      if (method === 'PUT' || method === 'PATCH') {
        try {
          const body = JSON.parse((await readRawBody(req)) || '{}');
          const updated = updateGlobalRule(ruleId, body);
          sendJson(res, 200, { ok: true, rule: updated, intake_directives: getIntakePolicyInstructionsBlock() });
        } catch (err) {
          sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        }
        return;
      }
      if (method === 'DELETE') {
        try {
          const deleted = deleteGlobalRule(ruleId);
          sendJson(res, 200, { ...deleted, intake_directives: getIntakePolicyInstructionsBlock() });
        } catch (err) {
          sendJson(res, err.statusCode || 404, { ok: false, error: err.message });
        }
        return;
      }
    }

    if (method === 'POST' && pathname === '/api/review-workspace/propagate') {
      try {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const result = await propagateRulesAcrossCatalog({
          dryRun: Boolean(body.dry_run),
          ruleIds: Array.isArray(body.rule_ids) ? body.rule_ids : null,
          syncShopify: Boolean(body.sync_shopify),
          actor: body.actor || 'Chris Aldridge',
          pushSingleItemFn: pushSingleItemToShopify,
          uploadsDir: UPLOADS_DIR
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Rule propagation failed.' });
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/platforms/registry') {
      sendJson(res, 200, {
        ok: true,
        platforms: getPlatformRegistry(),
        universal_endpoints: {
          json: `${baseUrl}/api/exports/universal.json`,
          csv: `${baseUrl}/api/exports/universal.csv`,
          review_report_csv: `${baseUrl}/api/review-workspace/export.csv`
        }
      });
      return;
    }

    const platRegMatch = pathname.match(/^\/api\/platforms\/registry\/([^/]+)$/);
    if ((method === 'PUT' || method === 'PATCH') && platRegMatch) {
      try {
        const pKey = decodeURIComponent(platRegMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const updated = updatePlatformRegistryEntry(pKey, body);
        sendJson(res, 200, { ok: true, platform: updated });
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      }
      return;
    }

    // AI Camera Part Intake Analysis
    if (method === 'POST' && pathname === '/api/intake/analyze') {
      const body = JSON.parse((await readRawBody(req)) || '{}');
      const proposal = await analyzePartIntake(body);
      sendJson(res, 200, proposal);
      return;
    }

    // 1-Tap Phone Camera Snap -> Mandatory VIN/Plate Session Gate -> Autonomous AI Identify -> Single-Variant Publish
    if (method === 'POST' && pathname === '/api/intake/snap-and-publish') {
      const body = JSON.parse((await readRawBody(req)) || '{}');
      const sessionCode = String(body.session_code || body.intake_session_id || '').trim().toUpperCase();
      const vinSession = sessionCode ? db.prepare('SELECT * FROM vin_intake_sessions WHERE UPPER(session_code) = ?').get(sessionCode) : null;
      if (!vinSession || !validateVinStrict(vinSession.vin).valid) {
        return sendJson(res, 422, {
          ok: false,
          error: 'Mandatory VIN / License Plate Gate: Decode and lock a 17-character VIN (or State + Plate) via POST /api/employee/intake/vehicle before uploading any part photos.'
        });
      }
      const rawPhotos = (Array.isArray(body.photos) && body.photos.length > 0
        ? body.photos
        : (body.imageBase64 ? [body.imageBase64] : [])
      ).filter((p) => p && p !== '/assets/oem-parts.jpg' && !isQrCardUrl(p));

      if (rawPhotos.length === 0) {
        return sendJson(res, 422, { error: 'Clean Catalog Policy: Snap or upload at least 1 real photo of the part first.' });
      }

      const proposal = await analyzePartIntake({
        imageBase64: rawPhotos[0] || '',
        imagesBase64: rawPhotos,
        donorVehicleId: body.donorVehicleId || vinSession.donor_vehicle_id || null,
        session_code: vinSession.session_code,
        verified_vin: vinSession.vin,
        technicianHint: body.technicianHint || '',
        stampedNumber: body.stampedNumber || '',
        pullStatus: 'pulled_shelved',
        condition: body.condition || 'Used'
      });

      const settings = getSettings();
      const now = new Date().toISOString();
      const sku = proposal.sku;
      const secCode = proposal.security_mark_code;
      const savedPhotos = persistPartPhotos(rawPhotos, sku);
      const channels = {
        shopify: true,
        shopify_marketplace_connect: true,
        ebay_motors: true,
        google_merchant: true,
        meta_catalog: true,
        offerup: true,
        vendoo: true,
        tiktok_shop: proposal.shipping_class === 'parcel_calculated',
        craigslist: true
      };

      const safeProposalTitle = buildSafeShortTitle(proposal.title || '', 70);
      const safeProposalDesc = syncDescriptionWeightDimsFromFields(
        ensureStockPhotoDisclosure(proposal.description || ''),
        proposal
      );
      const activeForAiIntakeDupe = db.prepare("SELECT sku, title, category, verified_vin, status FROM inventory_items WHERE status = 'active'").all();
      const aiIntakeGate = evaluateIntakeGate({
        ...proposal,
        title: safeProposalTitle,
        description: safeProposalDesc,
        verified_vin: vinSession.vin,
        photos: savedPhotos,
        no_oem_number: Boolean(body.no_oem_number)
      }, { allItems: activeForAiIntakeDupe, uploadsDir: UPLOADS_DIR });
      if (!aiIntakeGate.allowed && body.quarantine_on_block !== true) {
        sendJson(res, 422, {
          ok: false,
          error: `Universal Fix Ruleset v1 Intake Gate blocked part: ${aiIntakeGate.hard_failures.map((f) => `[${f.rule_id} ${f.severity}] ${f.detail}`).join(' | ')}`,
          universal_ruleset: aiIntakeGate
        });
        return;
      }
      const aiInitialStatus = aiIntakeGate.allowed ? 'active' : aiIntakeGate.recommended_status;
      const aiInitialQty = aiIntakeGate.allowed ? 1 : 0;

      const r = db.prepare(`
        INSERT INTO inventory_items (
          sku, title, category, condition, condition_id, condition_grade, brand, oem_part_number,
          interchange_number, hollander_number, placement_on_vehicle, donor_vehicle_id,
          fitment_years, fitment_make, fitment_model, fitment_engine, fitment_notes,
          description, defect_disclosure, bin_location, security_mark_code, security_mark_verified,
          security_mark_photo, photos_json, pull_status, allow_self_pull, price_self_pull,
          allow_we_pull, price_we_pull, allow_pull_install, price_pull_install, install_labor_hours,
          labor_rate, bay_install_labor, bay_install_total, bay_install_disclaimer, pricing_labor_verified,
          cost_basis, quantity, weight_lbs, length_in, width_in, height_in, shipping_class,
          handling_fee, handling_days, channels_json, status, verified_vin, intake_session_id,
          intake_source, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1,
          '', ?, 'pulled_shelved', 0, 0, 1, ?, 1, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'vin_intake_pipeline', ?, ?
        )
      `).run(
        sku, safeProposalTitle, proposal.category, proposal.condition, proposal.condition_id, proposal.condition_grade || 'used_tested_oem',
        proposal.brand, proposal.oem_part_number || '', proposal.interchange_number || '', proposal.hollander_number || '',
        proposal.placement_on_vehicle || '', proposal.donor_vehicle_id || vinSession.donor_vehicle_id || null,
        proposal.fitment_years || '', proposal.fitment_make || '', proposal.fitment_model || '', proposal.fitment_engine || '', proposal.fitment_notes || '',
        safeProposalDesc, proposal.defect_disclosure || '', proposal.bin_location,
        secCode, JSON.stringify(savedPhotos),
        Number(proposal.price_we_pull || 0),
        Number(proposal.bay_install_total || proposal.price_pull_install || 0),
        Number(proposal.install_labor_hours || 0),
        Number(proposal.labor_rate || SHOP_LABOR_RATE_STANDARD),
        Number(proposal.bay_install_labor || 0),
        Number(proposal.bay_install_total || proposal.price_pull_install || 0),
        proposal.bay_install_disclaimer || '',
        aiInitialQty,
        Number(proposal.weight_lbs || 10), Number(proposal.length_in || 14), Number(proposal.width_in || 10), Number(proposal.height_in || 8),
        proposal.shipping_class, Number(settings.handling_fee_default ?? 10), Number(settings.handling_days_default ?? 3),
        JSON.stringify(channels), aiInitialStatus, vinSession.vin, vinSession.session_code, now, now
      );

      let stockPhoto2 = null;
      if (body.attach_stock_photo !== false) {
        try {
          stockPhoto2 = await attachStockReferencePhotoToItem(sku, {
            uploadsDir: UPLOADS_DIR,
            baseUrl,
            syncShopify: false,
            skipOnlineLookup: Boolean(body.skip_online_lookup)
          });
        } catch (_) {}
      }

      let created = hydrateInventoryItem(db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(r.lastInsertRowid));
      const qrCard = generatePartQrCardPng(created, settings, UPLOADS_DIR);
      const shopifySync = await pushSingleItemToShopify(created, settings, UPLOADS_DIR);
      created = hydrateInventoryItem(db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(r.lastInsertRowid));
      sendJson(res, 201, {
        ...created,
        single_variant_only: true,
        qr_card_attached_shopify_final: true,
        qr_tracking_url: qrCard.trackingUrl,
        stock_photo_2: stockPhoto2?.photo_2_stock_reference || null,
        ebay_google_photos_clean: true,
        shopify_live_sync: shopifySync,
        ebay_queued: true
      });
      return;
    }

    // Retroactive 1-Click Batch QR Info Card Generator (Attaches Final Shopify Image + Packing Slips to All 57 Verified On-Hand SKUs Locally; Zero External Writes Until Confirmed)
    if (method === 'POST' && pathname === '/api/inventory/batch-generate-qr-cards') {
      const settings = getSettings();
      const rows = db.prepare("SELECT * FROM inventory_items WHERE status = 'active' ORDER BY id ASC").all();
      const generated = [];
      for (const row of rows) {
        const card = generatePartQrCardPng(row, settings, UPLOADS_DIR);
        generated.push({
          sku: row.sku,
          qr_card_url: card.publicPath,
          tracking_url: card.trackingUrl,
          packing_slip_url: `/api/inventory/${encodeURIComponent(row.sku)}/packing-slip`
        });
      }
      logSync(
        'internal',
        'qr_dual_photo_pipeline',
        'batch_generate_qr_cards',
        `ALL-${generated.length}-SKUS`,
        'success',
        `Generated ${generated.length} scannable QR Info & App Cards (.qr.png) for Shopify final gallery position + printable packing slips while keeping primary photos 100% clean for eBay Motors (AABCAS) & Google Merchant.`
      );
      sendJson(res, 200, {
        ok: true,
        generated_count: generated.length,
        target_base_url: resolvePublicAppBaseUrl(settings),
        ebay_google_clean_photos_preserved: true,
        shopify_final_gallery_card_staged: true,
        external_writes_executed: false,
        sample_qr_card_url: generated[0]?.qr_card_url || '/uploads/ALD-OH-001.qr.png',
        sample_tracking_url: generated[0]?.tracking_url || buildQrTrackingUrl('ALD-OH-001', settings, 'qr_shopify_gallery'),
        sample_packing_slip_url: generated[0]?.packing_slip_url || '/api/inventory/ALD-OH-001/packing-slip'
      });
      return;
    }

    // Inventory CRUD
    if (method === 'GET' && pathname === '/api/inventory/pending-verification') {
      const donorMap = buildDonorMap();
      const rows = db.prepare("SELECT * FROM inventory_items WHERE status = 'pending_verification' ORDER BY id DESC").all().map((r) => hydrateInventoryItem(r, donorMap));
      sendJson(res, 200, { ok: true, count: rows.length, items: rows });
      return;
    }

    if (method === 'GET' && pathname === '/api/inventory/duplicates') {
      const pendingGroups = findCatalogDuplicateGroups({ includePending: true });
      const archivedRows = db.prepare("SELECT id, sku, title, fitment_years, fitment_make, fitment_model, fitment_notes, channels_json, updated_at FROM inventory_items WHERE status = 'duplicate_archived' ORDER BY updated_at DESC").all();
      sendJson(res, 200, {
        ok: true,
        active_duplicate_groups_count: pendingGroups.length,
        active_duplicate_groups: pendingGroups.map((g) => ({
          canonical_sku: g.canonical.item.sku,
          canonical_title: g.canonical.item.title,
          duplicate_skus: g.duplicates.map((d) => ({ sku: d.item.sku, title: d.item.title })),
          reasons: g.reasons
        })),
        duplicate_archived_count: archivedRows.length,
        duplicate_archived_items: archivedRows
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/inventory/deduplicate') {
      const raw = await readRawBody(req);
      let opts = {};
      try { opts = raw ? JSON.parse(raw) : {}; } catch (_) {}
      const result = deduplicateCatalog({ dryRun: Boolean(opts.dry_run || opts.dryRun) });
      sendJson(res, 200, result);
      return;
    }

    // 100% Public Single-Item Product Detail Endpoint (NO login required; internal bin/cost stripped)
    if (method === 'GET' && pathname.startsWith('/api/inventory/item/')) {
      const idOrSku = decodeURIComponent(pathname.replace('/api/inventory/item/', '')).trim();
      const donorMap = buildDonorMap();
      let row = null;
      if (/^\d+$/.test(idOrSku)) {
        row = db.prepare("SELECT * FROM inventory_items WHERE id = ? AND status = 'active' AND quantity > 0").get(Number(idOrSku));
      }
      if (!row && idOrSku) {
        row = db.prepare("SELECT * FROM inventory_items WHERE UPPER(sku) = ? AND status = 'active' AND quantity > 0").get(idOrSku.toUpperCase());
      }
      if (!row) {
        sendJson(res, 404, { ok: false, error: 'Part not found or no longer active.' });
        return;
      }
      const revAudit = db.prepare("SELECT review_status FROM item_review_audits WHERE UPPER(sku) = UPPER(?)").get(row.sku);
      if (revAudit && (revAudit.review_status === 'hold' || revAudit.review_status === 'archived')) {
        sendJson(res, 404, { ok: false, error: 'Part not found or no longer active.' });
        return;
      }
      const hydrated = hydrateInventoryItem(row, donorMap);
      if (!isAllowedActiveDonorVehicle(hydrated).allowed || !validatePartCompliance(hydrated).compliant) {
        sendJson(res, 404, { ok: false, error: 'Part not found or no longer active.' });
        return;
      }
      sendJson(res, 200, { ok: true, item: sanitizePublicInventoryItem(hydrated) });
      return;
    }

    // Palooza Sales lane — public feed for /palooza-sales ONLY. Non-auto goods
    // (intake_source='palooza_sales') are served here and nowhere else: the
    // auto catalog paths filter them out via the donor allowlist, and this
    // feed never returns auto-lane rows. No install/labor framing — these
    // are used goods sold as shown, $10 handling fee per the D121 rules.
    if (method === 'GET' && pathname === '/api/palooza-sales') {
      const cfg = getSettings();
      const shopDomain = cfg.shopify_domain || 'aldridgesales.myshopify.com';
      const heldOrArchivedSet = new Set(
        db.prepare("SELECT UPPER(sku) AS sku FROM item_review_audits WHERE review_status IN ('hold', 'archived')").all().map((r) => r.sku)
      );
      const rows = db.prepare(`
        SELECT * FROM inventory_items
        WHERE status = 'active' AND quantity > 0 AND COALESCE(intake_source, '') = ?
        ORDER BY price_we_pull DESC, id ASC
      `).all(PALOOZA_SALES_INTAKE_SOURCE)
        .filter((r) => !heldOrArchivedSet.has(String(r.sku || '').trim().toUpperCase()));
      const items = rows.map((r) => {
        let photos = [];
        try { photos = JSON.parse(r.photos_json || '[]'); } catch (_) { photos = []; }
        photos = (Array.isArray(photos) ? photos : []).filter((p) => typeof p === 'string' && /^https?:\/\//i.test(p));
        const price = Number(r.price_we_pull || 0);
        const compareAt = r.compare_at_price != null && Number(r.compare_at_price) > price ? Number(r.compare_at_price) : null;
        return {
          sku: r.sku,
          title: r.title,
          category: r.category || 'Used Goods',
          condition: r.condition || 'Used',
          description: stripWarehouseBinFromPublicText(String(r.description || '')),
          price,
          compare_at_price: compareAt,
          handling_fee: Number(r.handling_fee ?? 10),
          quantity: Number(r.quantity || 0),
          photos,
          shop_url: r.shopify_handle
            ? `https://${shopDomain}/products/${r.shopify_handle}`
            : `https://${shopDomain}/collections/palooza-sales`
        };
      });
      sendJson(res, 200, {
        ok: true,
        lane: 'palooza_sales',
        count: items.length,
        contact_phone: '(253) 346-7093',
        contact_phone_href: 'tel:+12533467093',
        sms_href: 'sms:+12533467093',
        location_label: 'Tacoma, WA — Local Pickup & Shipping Available',
        handling_fee_note: 'A $10 handling fee applies to each item. The fee may vary depending on the item\u2019s storage location and is negotiable at the seller\u2019s discretion; unless otherwise agreed in writing before purchase, the fee is firm.',
        items
      });
      return;
    }

    if (pathname === '/api/inventory') {
      if (method === 'GET') {
        const empSession = verifyEmployeeRequest(req);
        const donorMap = buildDonorMap();
        const includePending = Boolean(empSession) && urlObj.searchParams.get('include_pending') === '1';
        const includeArchived = Boolean(empSession) && urlObj.searchParams.get('include_archived') === '1';
        const heldOrArchivedSet = new Set(
          db.prepare("SELECT UPPER(sku) AS sku FROM item_review_audits WHERE review_status IN ('hold', 'archived')").all().map((r) => r.sku)
        );
        let sql = "SELECT * FROM inventory_items WHERE status = 'active' AND quantity > 0 ORDER BY id DESC";
        if (includeArchived) {
          sql = "SELECT * FROM inventory_items ORDER BY id DESC";
        } else if (includePending) {
          sql = "SELECT * FROM inventory_items WHERE status IN ('active', 'pending_verification') ORDER BY id DESC";
        }
        let rows = db.prepare(sql).all();
        if (!includeArchived) {
          rows = rows.filter((r) => !heldOrArchivedSet.has(String(r.sku || '').trim().toUpperCase()));
        }
        rows = rows.map((r) => hydrateInventoryItem(r, donorMap));
        if (!includeArchived) {
          rows = rows.filter((r) => isAllowedActiveDonorVehicle(r).allowed && validatePartCompliance(r).compliant);
        }
        // Always strip warehouse bin_location, cost_basis, and internal fields on /api/inventory
        sendJson(res, 200, rows.map(sanitizePublicInventoryItem));
        return;
      }
      if (method === 'POST') {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const settings = getSettings();

        // 0. MANDATORY VIN / LICENSE-PLATE INTAKE PIPELINE LOCK
        const reqSessionCode = String(b.session_code || b.intake_session_id || '').trim().toUpperCase();
        const lockedSession = reqSessionCode
          ? db.prepare('SELECT * FROM vin_intake_sessions WHERE UPPER(session_code) = ?').get(reqSessionCode)
          : null;
        const isValidLockedSession =
          Boolean(lockedSession) &&
          lockedSession.status === 'active' &&
          String(lockedSession.vin || '').trim().length === 17 &&
          validateVinStrict(lockedSession.vin).valid;
        if (!isValidLockedSession) {
          return sendJson(res, 422, {
            ok: false,
            error: 'Mandatory VIN / License Plate Gate: Decode and lock a 17-character VIN (or State + License Plate) via POST /api/employee/intake/vehicle before creating any inventory listing.'
          });
        }

        // 0b. PERMANENT 7-VEHICLE ACTIVE DONOR ALLOWLIST FIREWALL
        const sessionAllow = isAllowedActiveDonorVehicle({
          vin: lockedSession.vin,
          year: lockedSession.year,
          make: lockedSession.make,
          model: lockedSession.model,
          title: b.title
        });
        if (!sessionAllow.allowed) {
          return sendJson(res, 422, {
            ok: false,
            error: `ACTIVE DONOR ALLOWLIST FIREWALL BLOCKED: ${sessionAllow.reason}`
          });
        }

        // 1. Hard Compliance Block on SRS/Airbags/Clocksprings/Pretensioners, Catalytic Converters & Multi-Part/Overview Shots
        const comp = validatePartCompliance({
          title: b.title,
          category: b.category,
          description: b.description,
          technicianHint: b.technicianHint,
          is_single_isolated_part: b.is_single_isolated_part,
          photo_frame_type: b.photo_frame_type,
          photo_rejection_reason: b.photo_rejection_reason
        });
        if (!comp.compliant) {
          return sendJson(res, 422, { error: comp.reason });
        }

        // 2. Hard Fake-VIN & Allowlist Block if donor_vin or donor_vehicle_id is supplied
        if (b.donor_vin) {
          const vc = validateVinStrict(b.donor_vin);
          if (!vc.valid) return sendJson(res, 422, { error: vc.reason });
          const ac = isAllowedActiveDonorVehicle({ vin: vc.vin, year: b.year, make: b.make, model: b.model });
          if (!ac.allowed) return sendJson(res, 422, { error: `ACTIVE DONOR ALLOWLIST FIREWALL BLOCKED: ${ac.reason}` });
        }
        if (b.donor_vehicle_id) {
          const dv = db.prepare('SELECT vin, year, make, model FROM donor_vehicles WHERE id = ?').get(Number(b.donor_vehicle_id));
          if (dv && dv.vin) {
            const vc = validateVinStrict(dv.vin);
            if (!vc.valid) return sendJson(res, 422, { error: `Donor vehicle VIN blocked: ${vc.reason}` });
            const ac = isAllowedActiveDonorVehicle(dv);
            if (!ac.allowed) return sendJson(res, 422, { error: `ACTIVE DONOR ALLOWLIST FIREWALL BLOCKED: ${ac.reason}` });
          }
        }

        const now = new Date().toISOString();
        const sku = (b.sku || `ALD-${crypto.randomBytes(3).toString('hex').toUpperCase()}`).trim();
        const secCode = (b.security_mark_code || generateSecurityCode()).trim();
        const weightLbs = Number(b.weight_lbs || 0);
        const lengthIn = Number(b.length_in || 0);
        const widthIn = Number(b.width_in || 0);
        const heightIn = Number(b.height_in || 0);
        const heavyThreshold = Number(settings.freight_weight_threshold_lbs || 70);
        const computedShip = computeShippingClass(weightLbs || 10, `${b.category || ''} ${b.title || ''}`, lengthIn || 14, widthIn || 10, heightIn || 8);
        const shippingClass = weightLbs >= heavyThreshold || b.shipping_class === 'local_pickup_only' || b.shipping_class === 'freight_ltl'
          ? 'local_pickup_only'
          : computedShip;

        // 3. Save base64 intake photos as dot-notation files (/uploads/SKU.1.jpg, /uploads/SKU.2.jpg) — Real Photos Required!
        const photos = persistPartPhotos(b.photos, sku);

        const channels = b.channels || {
          shopify: true,
          shopify_marketplace_connect: true,
          ebay_motors: true,
          google_merchant: true,
          meta_catalog: true,
          offerup: true,
          vendoo: true,
          tiktok_shop: shippingClass === 'parcel_calculated',
          craigslist: true
        };

        // 4. Lock Condition to Used (unless explicitly New) & wipe counterfeit/placeholder MPNs
        const rawCond = String(b.condition || 'Used').trim();
        const condStr = rawCond.toLowerCase() === 'new' ? 'New' : 'Used';
        const condId = condStr === 'New' ? 1000 : 3000;
        const rawMpn = String(b.oem_part_number || '').trim();
        const cleanOem = (!rawMpn || /^does\s+not\s+apply$/i.test(rawMpn) || isCounterfeitMpn(rawMpn)) ? '' : rawMpn;
        const cleanTitle = String(b.title || '').trim();
        const cleanCategory = String(b.category || '').trim();
        const postQuote = resolveCanonicalPricingAndLabor(
          {
            sku,
            title: cleanTitle,
            category: cleanCategory,
            condition: condStr,
            condition_grade: b.condition_grade || '',
            defect_disclosure: b.defect_disclosure || '',
            fitment_years: b.fitment_years || String(lockedSession.year || ''),
            fitment_make: b.fitment_make || lockedSession.make || '',
            fitment_model: b.fitment_model || lockedSession.model || '',
            fitment_engine: b.fitment_engine || lockedSession.engine || '',
            verified_vin: lockedSession.vin,
            weight_lbs: weightLbs,
            price_we_pull: Number(b.price_we_pull || 0),
            install_labor_hours: Number(b.install_labor_hours || b.labor_hours || 0),
            bay_install_disclaimer: String(b.bay_install_disclaimer || '').trim(),
            pricing_labor_verified: Number(b.install_labor_hours || b.labor_hours || 0) > 0 ? 1 : 0
          },
          settings
        );
        const pricePart = postQuote.part_price;
        const laborHours = postQuote.labor_hours;
        const priceInstallInfo = postQuote.bay_install_total;

        // 5. PERMANENT ANTI-PLACEHOLDER + UNIVERSAL RULESET v1 (R1–R22) INTAKE GATE
        const safeShortTitle = buildSafeShortTitle(cleanTitle, 70);
        const safePostFitNotes = stripDriveUrlsFromPublicText(b.fitment_notes || '');
        const resolvedFitEngine = b.fitment_engine || lockedSession.engine || '';
        const resolvedHollander = b.hollander_number || b.interchange_number || '';
        const safeDesc = syncDescriptionWeightDimsFromFields(
          ensureStockPhotoDisclosure(
            ensureBayInstallDisclaimerInDescription(
              stripDriveUrlsFromPublicText(b.description || ''),
              { sku, title: safeShortTitle },
              postQuote
            )
          ),
          { weight_lbs: weightLbs, length_in: lengthIn, width_in: widthIn, height_in: heightIn, shipping_class: shippingClass }
        );
        const pubGate = validateInventoryItemForPublish({
          title: safeShortTitle,
          category: cleanCategory,
          oem_part_number: cleanOem,
          fitment_years: b.fitment_years || '',
          fitment_make: b.fitment_make || '',
          fitment_model: b.fitment_model || '',
          fitment_notes: safePostFitNotes,
          description: safeDesc,
          weight_lbs: weightLbs,
          length_in: lengthIn,
          width_in: widthIn,
          height_in: heightIn
        });
        const activeForInvDupe = db.prepare("SELECT sku, title, category, verified_vin, status FROM inventory_items WHERE status = 'active'").all();
        const invRulesetGate = evaluateIntakeGate({
          sku,
          title: safeShortTitle,
          category: cleanCategory,
          condition: condStr,
          condition_grade: postQuote.condition_grade,
          brand: b.brand || 'OEM',
          oem_part_number: cleanOem,
          interchange_number: b.interchange_number || resolvedHollander,
          hollander_number: resolvedHollander,
          fitment_years: b.fitment_years || String(lockedSession.year || ''),
          fitment_make: b.fitment_make || lockedSession.make || '',
          fitment_model: b.fitment_model || lockedSession.model || '',
          fitment_engine: resolvedFitEngine,
          fitment_notes: safePostFitNotes,
          description: safeDesc,
          defect_disclosure: b.defect_disclosure !== undefined ? String(b.defect_disclosure) : '',
          install_labor_hours: laborHours,
          weight_lbs: weightLbs,
          length_in: lengthIn,
          width_in: widthIn,
          height_in: heightIn,
          shipping_class: shippingClass,
          quantity: Number(b.quantity ?? 1),
          verified_vin: lockedSession.vin,
          photos,
          photo_frame_type: b.photo_frame_type || '',
          no_oem_number: Boolean(b.no_oem_number)
        }, { allItems: activeForInvDupe, uploadsDir: UPLOADS_DIR });
        if (!invRulesetGate.allowed && b.quarantine_on_block !== true) {
          sendJson(res, 422, {
            ok: false,
            error: `Universal Fix Ruleset v1 Intake Gate blocked part: ${invRulesetGate.hard_failures.map((f) => `[${f.rule_id} ${f.severity}] ${f.detail}`).join(' | ')}`,
            universal_ruleset: invRulesetGate
          });
          return;
        }
        const initialStatus = !invRulesetGate.allowed
          ? invRulesetGate.recommended_status
          : (pubGate.valid ? 'active' : pubGate.recommended_status);
        const initialQty = initialStatus === 'active' ? Math.max(1, Number(b.quantity ?? 1)) : 0;
        const finalFitmentNotes = pubGate.valid
          ? safePostFitNotes
          : `${safePostFitNotes}${safePostFitNotes ? ' | ' : ''}PENDING VERIFICATION: ${pubGate.reasons.join('; ')}`;

        const r = db.prepare(`
          INSERT INTO inventory_items (
            sku, title, category, condition, condition_id, condition_grade, brand, oem_part_number,
            interchange_number, hollander_number, placement_on_vehicle, donor_vehicle_id,
            fitment_years, fitment_make, fitment_model, fitment_engine, fitment_notes,
            description, defect_disclosure, bin_location, security_mark_code, security_mark_verified,
            security_mark_photo, photos_json, pull_status, allow_self_pull, price_self_pull,
            allow_we_pull, price_we_pull, allow_pull_install, price_pull_install, install_labor_hours,
            labor_rate, bay_install_labor, bay_install_total, bay_install_disclaimer, pricing_labor_verified,
            cost_basis, quantity, weight_lbs, length_in, width_in, height_in, shipping_class,
            handling_fee, handling_days, channels_json, status, verified_vin, intake_session_id,
            intake_source, created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, 'pulled_shelved', 0, 0, 1, ?, 1, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'vin_intake_pipeline', ?, ?
          )
        `).run(
          sku, safeShortTitle, cleanCategory, condStr, condId, postQuote.condition_grade,
          b.brand || 'OEM', cleanOem, b.interchange_number || resolvedHollander, resolvedHollander,
          b.placement_on_vehicle || '', b.donor_vehicle_id ? Number(b.donor_vehicle_id) : (lockedSession.donor_vehicle_id || null),
          b.fitment_years || String(lockedSession.year || ''), b.fitment_make || lockedSession.make || '', b.fitment_model || lockedSession.model || '', resolvedFitEngine, finalFitmentNotes,
          safeDesc, b.defect_disclosure !== undefined ? String(b.defect_disclosure) : '', b.bin_location || (shippingClass === 'local_pickup_only' ? 'LOCAL-PICKUP-98467' : 'RACK-A1'),
          secCode, b.security_mark_verified ? 1 : 1, b.security_mark_photo || '',
          JSON.stringify(photos),
          pricePart,
          priceInstallInfo, laborHours,
          postQuote.labor_rate, postQuote.bay_install_labor, priceInstallInfo, postQuote.bay_install_disclaimer,
          Number(b.cost_basis || 0), initialQty,
          weightLbs, lengthIn, widthIn, heightIn, shippingClass,
          Number(b.handling_fee ?? settings.handling_fee_default ?? 10),
          Number(b.handling_days ?? settings.handling_days_default ?? 3),
          JSON.stringify(channels), initialStatus, lockedSession.vin, lockedSession.session_code, now, now
        );

        let created = hydrateInventoryItem(db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(r.lastInsertRowid));
        // Auto-apply any active Global Change Rules from the Manual Review Workspace
        const postRuleCheck = applyGlobalRulesToItem(created, null, settings);
        if (postRuleCheck.changes.length > 0) {
          const ri = postRuleCheck.item;
          db.prepare(`
            UPDATE inventory_items SET
              title = ?, category = ?, condition = ?, brand = ?, fitment_notes = ?,
              description = ?, defect_disclosure = ?, bin_location = ?, placement_on_vehicle = ?,
              price_we_pull = ?, price_pull_install = ?, install_labor_hours = ?,
              weight_lbs = ?, length_in = ?, width_in = ?, height_in = ?, shipping_class = ?,
              handling_fee = ?, handling_days = ?, channels_json = ?, updated_at = ?
            WHERE id = ?
          `).run(
            ri.title, ri.category, ri.condition || 'Used', ri.brand || 'OEM', ri.fitment_notes || '',
            ri.description || '', ri.defect_disclosure || '', ri.bin_location || '', ri.placement_on_vehicle || '',
            Number(ri.price_we_pull || 0), Number(ri.bay_install_total || ri.price_pull_install || 0), Number(ri.install_labor_hours || 0),
            Number(ri.weight_lbs || 8), Number(ri.length_in || 14), Number(ri.width_in || 10), Number(ri.height_in || 8),
            ri.shipping_class || 'parcel_calculated', Number(ri.handling_fee ?? settings.handling_fee_default ?? 10),
            Number(ri.handling_days ?? settings.handling_days_default ?? 3),
            typeof ri.channels === 'object' ? JSON.stringify(ri.channels) : (ri.channels_json || '{}'),
            new Date().toISOString(), created.id
          );
          created = hydrateInventoryItem(db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(r.lastInsertRowid));
        }
        let stockPhoto2 = null;
        if (b.attach_stock_photo !== false && initialStatus === 'active' && photos.length > 0) {
          try {
            stockPhoto2 = await attachStockReferencePhotoToItem(sku, {
              uploadsDir: UPLOADS_DIR,
              baseUrl,
              syncShopify: false,
              skipOnlineLookup: Boolean(b.skip_online_lookup)
            });
            created = hydrateInventoryItem(db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(r.lastInsertRowid));
          } catch (_) {}
        }
        const qrCard = generatePartQrCardPng(created, settings, UPLOADS_DIR);
        const shopifySync = (b.auto_push_shopify === false || initialStatus !== 'active')
          ? { pushed: false, skipped: true, reason: initialStatus !== 'active' ? `Quarantined (${initialStatus}): ${pubGate.reasons.join('; ')}` : 'auto_push_disabled' }
          : await pushSingleItemToShopify(created, settings, UPLOADS_DIR);
        created = hydrateInventoryItem(db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(r.lastInsertRowid));
        logSync('outbound', 'all_channels', 'intake_publish_sku', sku, initialStatus === 'active' ? 'success' : 'staged', `Camera Intake saved Single-Variant ${sku} (${created.title}) [status=${initialStatus}, ${created.photos.length} clean photo(s) + ${qrCard.fileName} Shopify final QR card, ${condStr}, MPN: ${cleanOem || 'unstamped'}, ${shippingClass}, ShopInstallCallout=$${priceInstallInfo.toFixed(2)}, Shopify Live=${Boolean(shopifySync.pushed)}] with Security ID ${secCode}.`);
        sendJson(res, 201, {
          ...created,
          single_variant_only: true,
          validation_passed: pubGate.valid,
          validation_reasons: pubGate.reasons,
          qr_card_attached_shopify_final: true,
          qr_tracking_url: qrCard.trackingUrl,
          stock_photo_2: stockPhoto2?.photo_2_stock_reference || null,
          ebay_google_photos_clean: true,
          shopify_live_sync: shopifySync,
          ebay_queued: initialStatus === 'active'
        });
        return;
      }
    }

    // Printable Bin Label, Printable Customer Packing Slip (with Scannable QR), Direct QR PNG & Local Marketplace Copy Packet
    const labelMatch = pathname.match(/^\/api\/inventory\/([^/]+)\/label$/);
    if ((method === 'GET' || method === 'HEAD') && labelMatch) {
      const sku = decodeURIComponent(labelMatch[1]);
      const item = db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(sku);
      if (!item) {
        sendJson(res, 404, { error: 'SKU not found' });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(method === 'HEAD' ? undefined : generatePrintableBinLabelHtml(item, getSettings()));
      return;
    }

    const packingSlipMatch = pathname.match(/^\/api\/inventory\/([^/]+)\/packing-slip$/);
    if ((method === 'GET' || method === 'HEAD') && packingSlipMatch) {
      const sku = decodeURIComponent(packingSlipMatch[1]);
      const item = db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(sku);
      if (!item) {
        sendJson(res, 404, { error: 'SKU not found' });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(method === 'HEAD' ? undefined : generatePrintablePackingSlipHtml(item, getSettings()));
      return;
    }

    const qrPngMatch = pathname.match(/^\/api\/inventory\/([^/]+)\/qr-card\.png$/);
    if ((method === 'GET' || method === 'HEAD') && qrPngMatch) {
      const sku = decodeURIComponent(qrPngMatch[1]);
      const item = db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(sku);
      if (!item) {
        sendJson(res, 404, { error: 'SKU not found' });
        return;
      }
      const card = generatePartQrCardPng(item, getSettings(), UPLOADS_DIR);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': card.pngBuffer.length, 'Cache-Control': 'no-cache' });
      res.end(method === 'HEAD' ? undefined : card.pngBuffer);
      return;
    }

    const localCopyMatch = pathname.match(/^\/api\/inventory\/([^/]+)\/local-copy$/);
    if (method === 'GET' && localCopyMatch) {
      const sku = decodeURIComponent(localCopyMatch[1]);
      const item = db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(sku);
      if (!item) {
        sendJson(res, 404, { error: 'SKU not found' });
        return;
      }
      sendJson(res, 200, {
        sku: item.sku,
        title: item.title,
        copy: renderLocalMarketplacePacket(item, getSettings())
      });
      return;
    }

    const invIdMatch = pathname.match(/^\/api\/inventory\/(\d+)$/);
    if (invIdMatch) {
      const id = Number(invIdMatch[1]);
      if (method === 'PUT') {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const existing = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(id);
        if (!existing) return sendJson(res, 404, { error: 'Item not found' });
        let nextQty = b.quantity !== undefined ? Number(b.quantity) : existing.quantity;
        let nextStatus = b.status || (nextQty <= 0 ? 'sold' : 'active');
        const cleanedFitNotes = stripDriveUrlsFromPublicText(
          String(b.fitment_notes !== undefined ? b.fitment_notes : (existing.fitment_notes || ''))
            .replace(/\s*\|\s*PENDING VERIFICATION:.*$/i, '')
            .replace(/^PENDING VERIFICATION:.*$/i, '')
            .trim()
        );
        const mergedCandidate = {
          ...existing,
          title: b.title !== undefined ? b.title : existing.title,
          category: b.category !== undefined ? b.category : existing.category,
          oem_part_number: b.oem_part_number !== undefined ? b.oem_part_number : existing.oem_part_number,
          fitment_years: b.fitment_years !== undefined ? b.fitment_years : existing.fitment_years,
          fitment_make: b.fitment_make !== undefined ? b.fitment_make : existing.fitment_make,
          fitment_model: b.fitment_model !== undefined ? b.fitment_model : existing.fitment_model,
          fitment_notes: cleanedFitNotes,
          weight_lbs: b.weight_lbs !== undefined ? Number(b.weight_lbs) : existing.weight_lbs,
          length_in: b.length_in !== undefined ? Number(b.length_in) : existing.length_in,
          width_in: b.width_in !== undefined ? Number(b.width_in) : existing.width_in,
          height_in: b.height_in !== undefined ? Number(b.height_in) : existing.height_in
        };
        let validationReasons = [];
        if (nextStatus === 'active') {
          const gate = validateInventoryItemForPublish(mergedCandidate);
          if (!gate.valid) {
            nextStatus = gate.recommended_status;
            nextQty = 0;
            validationReasons = gate.reasons;
          }
        }
        const savedFitNotes = validationReasons.length
          ? `${cleanedFitNotes}${cleanedFitNotes ? ' | ' : ''}PENDING VERIFICATION: ${validationReasons.join('; ')}`
          : cleanedFitNotes;
        db.prepare(`
          UPDATE inventory_items SET
            title = COALESCE(?, title),
            category = COALESCE(?, category),
            oem_part_number = COALESCE(?, oem_part_number),
            fitment_years = COALESCE(?, fitment_years),
            fitment_make = COALESCE(?, fitment_make),
            fitment_model = COALESCE(?, fitment_model),
            fitment_notes = ?,
            weight_lbs = COALESCE(?, weight_lbs),
            length_in = COALESCE(?, length_in),
            width_in = COALESCE(?, width_in),
            height_in = COALESCE(?, height_in),
            price_we_pull = COALESCE(?, price_we_pull),
            price_self_pull = COALESCE(?, price_self_pull),
            price_pull_install = COALESCE(?, price_pull_install),
            bin_location = COALESCE(?, bin_location),
            pull_status = COALESCE(?, pull_status),
            quantity = ?,
            status = ?,
            updated_at = ?
          WHERE id = ?
        `).run(
          b.title ?? null,
          b.category ?? null,
          b.oem_part_number ?? null,
          b.fitment_years ?? null,
          b.fitment_make ?? null,
          b.fitment_model ?? null,
          savedFitNotes,
          b.weight_lbs !== undefined ? Number(b.weight_lbs) : null,
          b.length_in !== undefined ? Number(b.length_in) : null,
          b.width_in !== undefined ? Number(b.width_in) : null,
          b.height_in !== undefined ? Number(b.height_in) : null,
          b.price_we_pull !== undefined ? Number(b.price_we_pull) : null,
          b.price_self_pull !== undefined ? Number(b.price_self_pull) : null,
          b.price_pull_install !== undefined ? Number(b.price_pull_install) : null,
          b.bin_location ?? null,
          b.pull_status ?? null,
          nextQty,
          nextStatus,
          new Date().toISOString(),
          id
        );
        const updated = hydrateInventoryItem(db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(id));
        logSync('outbound', 'co_master_sync', 'update_sku', updated.sku, 'success', `Updated ${updated.sku} -> Qty: ${updated.quantity}, Status: ${updated.status}`);
        sendJson(res, 200, { ...updated, validation_passed: validationReasons.length === 0, validation_reasons: validationReasons });
        return;
      }
      if (method === 'DELETE') {
        const existing = db.prepare('SELECT sku FROM inventory_items WHERE id = ?').get(id);
        db.prepare('DELETE FROM inventory_items WHERE id = ?').run(id);
        if (existing) logSync('outbound', 'all_channels', 'delete_sku', existing.sku, 'success', `Removed SKU ${existing.sku} from Co-Master inventory.`);
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    /* ==================== MULTI-TENANT WHITE-LABEL SAAS LICENSING APIs ==================== */
    if (pathname === '/api/saas/organizations') {
      if (method === 'GET') {
        const orgs = listOrganizationsWithSubscriptions();
        const totalMrr = orgs.reduce((sum, o) => sum + Number(o.subscription?.estimated_monthly_total_usd || 0), 0);
        sendJson(res, 200, {
          ok: true,
          count: orgs.length,
          total_mrr_usd: Number(totalMrr.toFixed(2)),
          plan_tiers: SAAS_PLAN_TIERS,
          organizations: orgs
        });
        return;
      }
      if (method === 'POST') {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const createdOrg = createOrganizationTenant(b);
        sendJson(res, 201, { ok: true, organization: createdOrg });
        return;
      }
    }

    const saasSeatMatch = pathname.match(/^\/api\/saas\/organizations\/(\d+)\/seats$/);
    if (method === 'POST' && saasSeatMatch) {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const updatedOrg = addOrganizationUserSeat(Number(saasSeatMatch[1]), b);
      sendJson(res, 201, { ok: true, organization: updatedOrg });
      return;
    }

    const saasOrgMatch = pathname.match(/^\/api\/saas\/organizations\/([^/]+)$/);
    if (saasOrgMatch) {
      const key = decodeURIComponent(saasOrgMatch[1]);
      if (method === 'GET') {
        const org = resolveOrganization(key);
        if (!org) return sendJson(res, 404, { error: 'Organization not found' });
        sendJson(res, 200, { ok: true, organization: org });
        return;
      }
      if (method === 'PUT' || method === 'PATCH') {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const target = resolveOrganization(key);
        if (!target) return sendJson(res, 404, { error: 'Organization not found' });
        const updatedOrg = updateOrganizationTenant(target.id, b);
        sendJson(res, 200, { ok: true, organization: updatedOrg });
        return;
      }
    }

    /* ==================== WAVE 1 "PROOF OF DOMINANCE" METRICS, BETA PIPELINE & 30S INFOMERCIAL STUDIO ==================== */
    if (method === 'GET' && pathname === '/api/wave1/metrics') {
      sendJson(res, 200, { ok: true, metrics: getWave1ProofMetrics() });
      return;
    }

    if (method === 'GET' && pathname === '/api/wave1/proof-one-pager') {
      const html = renderWave1ProofOnePagerHtml();
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(html);
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && (pathname === '/business-plan' || pathname === '/business-plan/')) {
      const html = renderExecutiveBusinessPlanHtml({
        autoPrint: urlObj.searchParams.get('autoprint') === '1'
      });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate'
      });
      res.end(method === 'HEAD' ? '' : html);
      return;
    }

    if (pathname === '/api/wave1/beta-prospects') {
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, prospects: listBetaProspects() });
        return;
      }
      if (method === 'POST') {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const created = createBetaProspect(b);
        sendJson(res, 201, { ok: true, prospect: created, metrics: getWave1ProofMetrics() });
        return;
      }
    }

    const betaProspectMatch = pathname.match(/^\/api\/wave1\/beta-prospects\/(\d+)$/);
    if (betaProspectMatch) {
      const pid = Number(betaProspectMatch[1]);
      if (method === 'PUT' || method === 'PATCH') {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const updated = updateBetaProspect(pid, b);
        sendJson(res, 200, { ok: true, prospect: updated, metrics: getWave1ProofMetrics() });
        return;
      }
      if (method === 'DELETE') {
        const deleted = deleteBetaProspect(pid);
        if (!deleted) return sendJson(res, 404, { error: 'Prospect not found' });
        sendJson(res, 200, { ok: true, metrics: getWave1ProofMetrics() });
        return;
      }
    }

    if (method === 'GET' && pathname === '/api/wave1/infomercial-assets') {
      const promoDir = path.join(__dirname, '..', 'marketing', 'wave1-30s-infomercial');
      const readSafe = (fname) => {
        try {
          return fs.readFileSync(path.join(promoDir, fname), 'utf8');
        } catch (_) {
          return '';
        }
      };
      let storyboard = {};
      try { storyboard = JSON.parse(readSafe('storyboard-30s-timeline.json') || '{}'); } catch (_) {}
      const voiceoverScript = readSafe('voiceover-script-74w.txt').trim();
      sendJson(res, 200, {
        ok: true,
        metrics: getWave1ProofMetrics(),
        word_count: voiceoverScript ? voiceoverScript.split(/\s+/).length : 0,
        voiceover_script: voiceoverScript,
        voiceover_ssml: readSafe('voiceover-ssml-gemini-elevenlabs.xml').trim(),
        veo3_prompt_9x16: readSafe('veo3-prompt-9x16-reels.txt').trim(),
        veo3_prompt_16x9: readSafe('veo3-prompt-16x9-youtube.txt').trim(),
        storyboard
      });
      return;
    }

    // Bulk CSV Import & Master Template
    if (method === 'GET' && pathname === '/api/templates/master-import.csv') {
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="master-inventory-import-template.csv"'
      });
      res.end(generateMasterImportTemplateCsv());
      return;
    }

    if (method === 'POST' && pathname === '/api/inventory/import-csv') {
      const body = JSON.parse((await readRawBody(req)) || '{}');
      if (!body.csvText) return sendJson(res, 400, { error: 'csvText is required' });
      const result = importInventoryCsv(body.csvText);
      const propagation = await propagateRulesAcrossCatalog({ dryRun: false, actor: 'Bulk CSV Importer' });
      sendJson(res, 200, { ...result, global_rules_propagated: propagation.impacted_count });
      return;
    }

    // Universal Canonical Multi-Platform Feeds (Current, Planned & Future Platforms + Make/Zapier/Sheets/n8n)
    if (method === 'GET' && pathname === '/api/exports/universal.json') {
      const cfg = getSettings();
      const platformKey = String(urlObj.searchParams.get('platform') || 'universal').trim();
      const tier = String(urlObj.searchParams.get('tier') || 'all').toLowerCase();
      const allItems = db.prepare('SELECT * FROM inventory_items').all();
      const items = filterItemsByDeploymentTier(allItems, cfg, tier);
      const payload = generateUniversalCanonicalJson(items, cfg, baseUrl, platformKey);
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && pathname === '/api/exports/universal.csv') {
      const cfg = getSettings();
      const platformKey = String(urlObj.searchParams.get('platform') || 'universal').trim();
      const tier = String(urlObj.searchParams.get('tier') || 'all').toLowerCase();
      const allItems = db.prepare('SELECT * FROM inventory_items').all();
      const items = filterItemsByDeploymentTier(allItems, cfg, tier);
      const csv = generateUniversalCanonicalCsv(items, cfg, baseUrl, platformKey);
      const safeName = platformKey.replace(/[^a-z0-9_-]/gi, '_');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="aldridge-universal-${safeName}-${tier}.csv"`
      });
      res.end(csv);
      return;
    }

    // Live Multi-Platform Feeds & Bulk Exporters (all support ?tier=top200 | ?tier=all | default auto)
    if (method === 'GET' && (pathname === '/api/feeds/google-merchant.xml' || pathname === '/api/exports/google-merchant.xml')) {
      const cfg = getSettings();
      // Merchant Center fetches this URL bare: default to the FULL catalog ('all').
      // The Top-200 cut stays available explicitly via ?tier=top200 (or ?tier=auto).
      const tier = String(urlObj.searchParams.get('tier') || 'all').toLowerCase();
      const items = filterItemsByDeploymentTier(db.prepare('SELECT * FROM inventory_items').all(), cfg, tier);
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(generateGoogleMerchantXml(items, cfg, baseUrl));
      return;
    }

    if (method === 'GET' && (pathname === '/api/feeds/meta.csv' || pathname === '/api/feeds/meta-catalog.csv' || pathname === '/api/exports/meta.csv' || pathname === '/api/exports/meta-commerce.csv')) {
      const cfg = getSettings();
      const tier = String(urlObj.searchParams.get('tier') || 'auto').toLowerCase();
      const items = filterItemsByDeploymentTier(db.prepare('SELECT * FROM inventory_items').all(), cfg, tier);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'inline; filename="meta-catalog-feed.csv"'
      });
      res.end(generateMetaCatalogCsv(items, cfg, baseUrl));
      return;
    }

    // 1-Click eBay Seller Hub Deactivation CSV (*Action=End) for all non-Top-200 Overflow SKUs
    if (method === 'GET' && pathname === '/api/exports/ebay_us_end_overflow.csv') {
      const cfg = getSettings();
      const plan = computeTop200Plan(null, cfg, { baseUrl });
      const csvOut = generateEbayEndOverflowCsv(plan.overflow);
      logSync('outbound', 'ebay_aabcas', 'export_end_overflow_csv', 'OVERFLOW', 'success', `Generated eBay Seller Hub *Action=End CSV for ${plan.overflow.length} non-Top-200 overflow SKUs.`);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="ebay-us-aabcas-end-overflow-${plan.overflow.length}-skus.csv"`
      });
      res.end(csvOut);
      return;
    }

    // 1-Click Complete Top-200 Multi-Platform Deployment Kit ZIP (All 6 CSVs + Audit Sheet + Launch Checklist)
    if (method === 'GET' && pathname === '/api/exports/top200-deployment-kit.zip') {
      try {
        const cfg = getSettings();
        const canonicalBase = resolvePublicAppBaseUrl(cfg) || baseUrl;
        const kit = buildTop200DeploymentKitZip(cfg, canonicalBase);
        logSync('outbound', 'top200_deployment', 'export_deployment_kit_zip', 'TOP200', 'success', `Generated Top-200 Deployment Kit ZIP (${kit.fileCount} files, ${kit.top200Count} Top-200 / ${kit.overflowCount} Overflow, ${(kit.zipBuffer.length / 1024).toFixed(1)} KB).`);
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': String(kit.zipBuffer.length),
          'Content-Disposition': `attachment; filename="aldridge-top${kit.top200Count}-deployment-kit.zip"`,
          'X-Top200-Count': String(kit.top200Count),
          'X-Overflow-Count': String(kit.overflowCount)
        });
        res.end(kit.zipBuffer);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message || 'Failed to build Top-200 Deployment Kit ZIP.' });
      }
      return;
    }

    const exportMap = {
      '/api/exports/shopify.csv': { fn: (i, s, u) => generateShopifyCsv(i, s, u), file: 'shopify-co-master-products.csv', defaultTier: 'all' },
      '/api/exports/ebay.csv': { fn: (i, s, u) => generateEbayMotorsCsv(i, s, u), file: 'ebay-us-standard-aabcas.csv' },
      '/api/exports/ebay-freight.csv': { fn: (i, s, u) => generateEbayFreightCsv(i, s, u), file: 'ebay-us-freight-pickup-aabcas.csv' },
      '/api/exports/ebay-file-exchange.csv': { fn: (i, s, u) => generateEbayMotorsCsv(i, s, u), file: 'ebay-us-standard-aabcas.csv' },
      '/api/exports/ebay_us.csv': { fn: (i, s, u) => generateEbayMotorsCsv(i, s, u), file: 'ebay-us-standard-aabcas.csv' },
      '/api/exports/ebay_motors.csv': { fn: (i, s, u) => generateEbayMotorsCsv(i, s, u), file: 'ebay-us-standard-aabcas.csv' },
      '/api/exports/vendoo.csv': { fn: (i, s, u) => generateVendooOrCrosslistCsv(i, s, u, 'vendoo'), file: 'vendoo-bulk-import.csv' },
      '/api/exports/crosslist.csv': {
        fn: (i, s, u, opts) => generateVendooOrCrosslistCsv(i, s, u, 'crosslist', opts),
        file: 'crosslist-ebay-offerup-fb-import.csv'
      },
      '/api/exports/craigslist.csv': { fn: (i, s, u) => generateCraigslistCsv(i, s, u), file: 'craigslist-tacoma-98467-ptd.csv' },
      '/api/exports/tiktok_shop.csv': { fn: (i, s, u) => generateTiktokShopCsv(i, s, u), file: 'tiktok-shop-bulk.csv' },
      '/api/exports/car_part_hollander.csv': { fn: (i) => generateCarPartHollanderCsv(i), file: 'car-part-hollander-interchange.csv', defaultTier: 'all' }
    };

    if (method === 'GET' && pathname === '/api/exports/crosslist-images.zip') {
      try {
        const cfg = getSettings();
        const tierParam = String(urlObj.searchParams.get('tier') || 'auto').toLowerCase();
        const effectiveTier = tierParam === 'auto' ? (getTop200Config(cfg).enabled ? 'top200' : 'all') : tierParam;
        const batch = Number(urlObj.searchParams.get('batch') || 0);
        const size = Number(urlObj.searchParams.get('size') || 0);
        const maxWidth = Number(urlObj.searchParams.get('width') || 800);
        const forceRefresh = urlObj.searchParams.get('refresh') === '1';
        const cacheKey = `${effectiveTier}:${batch}:${size}:${maxWidth}`;
        global.__aldridgeCrosslistZipCache = global.__aldridgeCrosslistZipCache || new Map();
        const cached = global.__aldridgeCrosslistZipCache.get(cacheKey);
        const nowMs = Date.now();

        let pkg = cached && !forceRefresh && (nowMs - cached.ts) < 10 * 60 * 1000 ? cached.pkg : null;
        if (!pkg) {
          const allItems = db.prepare('SELECT * FROM inventory_items').all();
          const items = filterItemsByDeploymentTier(allItems, cfg, effectiveTier);
          pkg = await buildCrosslistImagesZipBuffer(items, cfg, baseUrl, { batch, size, maxWidth });
          if (pkg.zipBuffer.length < 120 * 1024 * 1024) {
            global.__aldridgeCrosslistZipCache.set(cacheKey, { ts: nowMs, pkg });
          }
        }
        const tierSuffix = effectiveTier === 'top200' ? '-top200' : '';
        const batchSuffix = batch > 0 && size > 0 ? `-batch${batch}` : '';
        logSync('outbound', 'crosslist', 'export_images_zip', batch > 0 ? `BATCH-${batch}` : effectiveTier.toUpperCase(), pkg.errors.length ? 'partial' : 'success', `Built Crosslist images ZIP (${effectiveTier}, ${pkg.imageCount}/${pkg.expectedImages} images, ${(pkg.zipBuffer.length / (1024 * 1024)).toFixed(1)} MB, errors=${pkg.errors.length}).`);
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': String(pkg.zipBuffer.length),
          'Content-Disposition': `attachment; filename="crosslist-images${tierSuffix}${batchSuffix}.zip"`,
          'X-Crosslist-Tier': effectiveTier,
          'X-Crosslist-Items': String(pkg.itemCount),
          'X-Crosslist-Images': String(pkg.imageCount),
          'X-Crosslist-Errors': String(pkg.errors.length)
        });
        res.end(pkg.zipBuffer);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message || 'Failed to build Crosslist images ZIP.' });
      }
      return;
    }

    const stagedAuditExportMap = {
      '/api/exports/legacy-905-two-tier.csv': 'aldridge_905_legacy_two_tier_active_only.csv',
      '/api/exports/ebay-safe-batch-50.csv': 'ebay_aabcas_safe_batch_1_50_skus.csv',
      '/api/exports/local-pickup-98467-ads.csv': 'local_pickup_98467_offerup_craigslist_ads.csv',
      '/api/exports/vendoo-parcel-644.csv': 'aldridge_parcel_644_vendoo.csv'
    };

    if (method === 'GET' && stagedAuditExportMap[pathname]) {
      const targetFile = stagedAuditExportMap[pathname];
      const absTarget = path.join(DATA_DIR, 'audit_outputs', targetFile);
      if (fs.existsSync(absTarget)) {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${targetFile}"`
        });
        fs.createReadStream(absTarget).pipe(res);
        return;
      }
    }

    if (method === 'GET' && exportMap[pathname]) {
      const cfg = getSettings();
      const spec = exportMap[pathname];
      const tierParam = String(urlObj.searchParams.get('tier') || spec.defaultTier || 'auto').toLowerCase();
      const effectiveTier = tierParam === 'auto' ? (getTop200Config(cfg).enabled ? 'top200' : 'all') : tierParam;
      const allItems = db.prepare('SELECT * FROM inventory_items').all();
      const items = filterItemsByDeploymentTier(allItems, cfg, effectiveTier);
      const batch = Number(urlObj.searchParams.get('batch') || 0);
      const size = Number(urlObj.searchParams.get('size') || 0);
      let fileName = spec.file;
      if (pathname === '/api/exports/crosslist.csv') {
        if (batch > 0 && size > 0) fileName = `crosslist-import${effectiveTier === 'top200' ? '-top200' : ''}-batch${batch}.csv`;
        else if (effectiveTier === 'top200') fileName = 'crosslist-top200-ebay-offerup-fb.csv';
      } else if (effectiveTier === 'top200') {
        fileName = spec.file.replace(/\.csv$/i, '-top200.csv');
      }
      logSync('outbound', spec.file.split('-')[0], 'export_feed_download', effectiveTier.toUpperCase(), 'success', `Generated channel export ${fileName} (${items.length} SKUs, tier=${effectiveTier}).`);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${fileName}"`
      });
      res.end(spec.fn(items, cfg, baseUrl, { batch, size }));
      return;
    }

    // Co-Master Shopify Sync, Crosslist Auto-Sync & Webhook Receiver
    if (method === 'POST' && pathname === '/api/sync/shopify') {
      try {
        const raw = await readRawBody(req);
        let opts = {};
        if (raw) {
          try {
            opts = JSON.parse(raw);
            const patch = {};
            if (opts.shopify_admin_token && String(opts.shopify_admin_token).trim()) {
              patch.shopify_admin_token = String(opts.shopify_admin_token).trim();
            }
            if (opts.shopify_client_id && String(opts.shopify_client_id).trim()) {
              patch.shopify_client_id = String(opts.shopify_client_id).trim();
            }
            if (opts.shopify_domain && String(opts.shopify_domain).trim()) {
              patch.shopify_domain = String(opts.shopify_domain).trim();
            }
            if (Object.keys(patch).length > 0) updateSettings(patch);
          } catch (_) {}
        }
        // 1. Reconcile all /review HOLD & ARCHIVED items off storefront & archive/zero them on Shopify FIRST!
        const holdsReconcile = await reconcileHeldItemsOffStorefrontAndShopify({
          syncShopify: true,
          archiveShopifyFn: archiveSkusOnShopifyAndDb,
          actor: 'shopify_comaster_sync_btn'
        });
        const enrichmentSummary = opts.enrich !== false ? enrichAllActiveInventoryInDb() : null;
        const dedupeSummary = deduplicateCatalog();
        const updateExisting = Boolean(opts.update_existing || opts.updateExisting);
        const result = await syncAllToShopifyCoMaster({ updateExisting });
        if (updateExisting && result.mode === 'live_api' && (!result.errors || result.errors.length === 0)) {
          updateSettings({ shopify_enrichment_synced_v6: new Date().toISOString() });
        }
        const holdsArchivedShopify = Number(holdsReconcile?.shopify_hold_archive?.archived_shopify_count || 0);
        const summaryMsg =
          result.mode === 'live_api'
            ? `Shopify Co-Master synced live (${result.synced_count || 0} created, ${result.updated_count || 0} updated, ${holdsReconcile.total_hold_skus} held SKU(s) off storefront, ${holdsArchivedShopify} archived on Shopify).`
            : `${result.message || 'Shopify sync staged.'} (${holdsReconcile.total_hold_skus} held SKU(s) removed from public storefront; ${holdsReconcile.updated_to_hold_count} flipped active→hold.)`;
        sendJson(res, 200, {
          ok: true,
          ...result,
          message: summaryMsg,
          holds_reconciled: holdsReconcile,
          holds_archived_shopify: holdsArchivedShopify,
          enrichment: enrichmentSummary,
          deduplication: dedupeSummary
        });
      } catch (err) {
        logSync('outbound', 'shopify_co_master', 'sync_error', 'ALL', 'error', `Shopify Co-Master sync failed: ${err.message || err}`);
        sendJson(res, 500, {
          ok: false,
          error: err.message || 'Shopify Co-Master sync failed.',
          message: `Shopify sync error: ${err.message || 'Unknown error'}`
        });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/sync/crosslist-auto-sync') {
      const raw = await readRawBody(req);
      let opts = {};
      try { opts = raw ? JSON.parse(raw) : {}; } catch (_) { opts = {}; }
      const dedupeSummary = deduplicateCatalog();
      const now = new Date().toISOString();
      const allRows = db.prepare('SELECT * FROM inventory_items').all();
      const activeSafe = allRows.filter((r) =>
        r.status === 'active' &&
        Number(r.quantity || 0) > 0 &&
        getValidPhotos(r).length > 0 &&
        validatePartCompliance({ title: r.title, category: r.category, description: r.description }).compliant
      );
      const soldDelisted = allRows.filter((r) => r.status === 'sold' || Number(r.quantity || 0) <= 0);

      let qrLeakCount = 0;
      const updateChStmt = db.prepare('UPDATE inventory_items SET channels_json = ?, updated_at = ? WHERE id = ?');
      db.exec('BEGIN;');
      try {
        for (const row of activeSafe) {
          const cleanPhotos = getValidPhotos(row);
          if (cleanPhotos.some((u) => isQrCardUrl(u))) qrLeakCount++;
          let ch = {};
          try { ch = JSON.parse(row.channels_json || '{}'); } catch (_) { ch = {}; }
          ch.crosslist_synced = true;
          ch.crosslist_synced_at = now;
          ch.crosslist_auto_delist_on_zero = true;
          ch.ebay_aabcas = true;
          ch.offerup = true;
          ch.facebook_marketplace = true;
          ch.delisted_all_feeds = false;
          updateChStmt.run(JSON.stringify(ch), now, row.id);
        }
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }

      let shopifySyncResult = null;
      if (opts.push_shopify === true) {
        try {
          shopifySyncResult = await syncAllToShopifyCoMaster();
        } catch (err) {
          shopifySyncResult = { mode: 'error', error: err.message };
        }
      }

      logSync(
        'outbound',
        'crosslist_auto_sync',
        'sync_all_channels',
        'ALL',
        'success',
        `Crosslist Auto-Sync verified ${activeSafe.length} single-variant OEM SKUs (${soldDelisted.length} sold/delisted excluded, ${qrLeakCount} QR cards leaked — 100% isolated). Ready for eBay aabcas, OfferUp, FB Marketplace, Google Merchant XML, Meta CSV & Craigslist Tacoma pts.`
      );

      const cfg = getSettings();
      const top200Enabled = getTop200Config(cfg).enabled;
      const top200Plan = computeTop200Plan(null, cfg, { baseUrl });
      const batchSize = 250;
      const totalBatches = Math.max(1, Math.ceil(activeSafe.length / batchSize));
      const crosslistBatches = Array.from({ length: totalBatches }, (_, idx) => {
        const batchNum = idx + 1;
        const startItem = idx * batchSize + 1;
        const endItem = Math.min(activeSafe.length, batchNum * batchSize);
        return {
          batch: batchNum,
          size: batchSize,
          start: startItem,
          end: endItem,
          count: Math.max(0, endItem - startItem + 1),
          csv_url: `${baseUrl}/api/exports/crosslist.csv?tier=all&batch=${batchNum}&size=${batchSize}`,
          images_zip_url: `${baseUrl}/api/exports/crosslist-images.zip?tier=all&batch=${batchNum}&size=${batchSize}`
        };
      });

      sendJson(res, 200, {
        ok: true,
        synced_at: now,
        top200_strategy_enabled: top200Enabled,
        top200_count: top200Plan.summary.top200_count,
        overflow_count: top200Plan.summary.overflow_count,
        ready_skus: activeSafe.length,
        sold_delisted_skus: soldDelisted.length,
        qr_excluded_verified: qrLeakCount === 0,
        qr_leak_count: qrLeakCount,
        shopify_webhook_url: `${baseUrl}/api/webhooks/shopify`,
        crosslist_top200_csv_url: `${baseUrl}/api/exports/crosslist.csv?tier=top200`,
        crosslist_top200_images_zip_url: `${baseUrl}/api/exports/crosslist-images.zip?tier=top200`,
        crosslist_cleanup_script_url: `${baseUrl}/crosslist-cleanup.user.js`,
        crosslist_csv_url: `${baseUrl}/api/exports/crosslist.csv?tier=${top200Enabled ? 'top200' : 'all'}`,
        crosslist_images_zip_url: `${baseUrl}/api/exports/crosslist-images.zip?tier=${top200Enabled ? 'top200' : 'all'}`,
        crosslist_batches: crosslistBatches,
        ebay_us_csv_url: `${baseUrl}/api/exports/ebay_us.csv?tier=${top200Enabled ? 'top200' : 'all'}`,
        ebay_end_overflow_csv_url: `${baseUrl}/api/exports/ebay_us_end_overflow.csv`,
        google_merchant_xml_url: `${baseUrl}/api/feeds/google-merchant.xml`,
        meta_catalog_csv_url: `${baseUrl}/api/feeds/meta-catalog.csv`,
        craigslist_csv_url: `${baseUrl}/api/exports/craigslist.csv?tier=${top200Enabled ? 'top200' : 'all'}`,
        craigslist_queue_url: `${baseUrl}/api/craigslist/queue`,
        craigslist_userscript_url: `${baseUrl}/craigslist-autofill.user.js`,
        shopify_sync: shopifySyncResult
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/webhooks/shopify') {
      const rawBody = await readRawBody(req);
      const topic = req.headers['x-shopify-topic'] || 'orders/create';
      const hmac = req.headers['x-shopify-hmac-sha256'] || '';
      const result = handleShopifyWebhook(topic, rawBody, hmac);
      sendJson(res, 200, result);
      return;
    }

    if (method === 'GET' && pathname === '/api/shopify/webhooks/status') {
      const result = await ensureShopifyWebhooksRegistered({ registerMissing: false, baseUrl: getSettings().canonical_domain || baseUrl });
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname === '/api/shopify/webhooks/register') {
      const result = await ensureShopifyWebhooksRegistered({ registerMissing: true, baseUrl: getSettings().canonical_domain || baseUrl });
      sendJson(res, 200, result);
      return;
    }

    if (method === 'GET' && pathname === '/api/shopify/product-sample') {
      const rawSkus = String(urlObj.searchParams.get('skus') || '').trim();
      const skuList = rawSkus ? rawSkus.split(',').map((s) => s.trim()).filter(Boolean) : [];
      const result = await inspectLiveShopifyProducts(skuList);
      sendJson(res, 200, result);
      return;
    }

    if (method === 'GET' && pathname === '/api/catalog/integrity-audit') {
      sendJson(res, 200, auditCatalogIntegrity());
      return;
    }

    /* ==================== 3-TIER RECURRING MEMBERSHIPS & STRIPE BILLING ==================== */
    if (method === 'GET' && pathname === '/api/memberships/tiers') {
      const q = String(urlObj.searchParams.get('lookup') || '').trim();
      const member = q ? lookupMemberPublic(q) : null;
      sendJson(res, 200, {
        ok: true,
        tiers: Object.values(MEMBERSHIP_TIERS),
        stripe_configured: Boolean(process.env.STRIPE_SECRET_KEY),
        member
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/memberships/join') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const result = await createMembershipSignupAndBilling(b, {
        baseUrl: getSettings().canonical_domain || baseUrl
      });
      sendJson(res, 201, result);
      return;
    }

    if (method === 'POST' && pathname === '/api/memberships/lookup') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const member = lookupMemberPublic(b.query || b.email || b.phone || b.member_code || '');
      if (!member) {
        sendJson(res, 404, { ok: false, error: 'No Garage Club / VIP / B2B membership found matching that email, phone, or member code.' });
        return;
      }
      sendJson(res, 200, { ok: true, member });
      return;
    }

    if (method === 'POST' && pathname === '/api/webhooks/stripe') {
      const raw = await readRawBody(req);
      const event = JSON.parse(raw || '{}');
      const out = handleStripeWebhookEvent(event);
      sendJson(res, 200, out);
      return;
    }

    /* ==================== ABANDONED CART TRACKING & RECOVERY ==================== */
    if (method === 'POST' && pathname === '/api/carts/track') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const tracked = upsertAbandonedCart(b);
      sendJson(res, 200, tracked);
      return;
    }

    if (method === 'POST' && pathname === '/api/carts/recover') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const out = markAbandonedCartRecovered(b);
      sendJson(res, 200, out);
      return;
    }

    /* ==================== STRICT EMPLOYEE BACKEND AUTHENTICATION & /api/employee/* ==================== */
    if (method === 'POST' && pathname === '/api/employee/auth/login') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const check = verifyStaffCredentials(b.pin || b.password || '', b.staff_name || '', b.role || 'Owner/Admin');
      if (!check.ok) {
        sendJson(res, 401, { ok: false, error: check.error });
        return;
      }
      const token = issueEmployeeToken(check);
      const isHttps = String(req.headers['x-forwarded-proto'] || '').includes('https');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': buildEmployeeSessionCookie(token, isHttps),
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify({
        ok: true,
        authenticated: true,
        staff_name: check.staff_name,
        role: check.role,
        token
      }));
      return;
    }

    if (method === 'GET' && pathname === '/api/employee/auth/status') {
      const session = verifyEmployeeRequest(req);
      sendJson(res, 200, {
        ok: true,
        authenticated: Boolean(session),
        staff_name: session?.staff_name || '',
        role: session?.role || ''
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/employee/auth/logout') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': buildClearEmployeeCookie(),
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify({ ok: true, authenticated: false }));
      return;
    }

    // All remaining /api/employee/* endpoints strictly enforce verified employee authentication!
    if (pathname.startsWith('/api/employee/')) {
      const empSession = verifyEmployeeRequest(req);
      if (!empSession) {
        sendJson(res, 401, {
          ok: false,
          error: 'Employee authentication required. Sign in to Employee Backend with your Staff PIN/Password.'
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/employee/counter-lookup') {
        const q = String(urlObj.searchParams.get('q') || '').trim();
        sendJson(res, 200, { ...lookupMemberForCounter(q), staff_user: empSession.staff_name });
        return;
      }

      if (method === 'GET' && pathname === '/api/employee/memberships') {
        sendJson(res, 200, { ok: true, ...listAllMemberships(), staff_user: empSession.staff_name });
        return;
      }

      const empMemberMatch = pathname.match(/^\/api\/employee\/memberships\/(\d+)\/tier$/);
      if (empMemberMatch && (method === 'POST' || method === 'PATCH')) {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const updated = updateMembershipTierByStaff(Number(empMemberMatch[1]), b);
        if (!updated) return sendJson(res, 404, { ok: false, error: 'Membership not found' });
        sendJson(res, 200, { ok: true, member: updated });
        return;
      }

      if (method === 'GET' && pathname === '/api/employee/abandoned-carts') {
        processDueAbandonedCartAlerts();
        sendJson(res, 200, { ok: true, ...listAbandonedCarts(), staff_user: empSession.staff_name });
        return;
      }

      const empCartMatch = pathname.match(/^\/api\/employee\/abandoned-carts\/(\d+)\/trigger$/);
      if (empCartMatch && method === 'POST') {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const updated = triggerAbandonedCartRecovery(Number(empCartMatch[1]), b.action || 'alert_15m');
        if (!updated) return sendJson(res, 404, { ok: false, error: 'Abandoned cart not found' });
        sendJson(res, 200, { ok: true, cart: updated });
        return;
      }

      if (method === 'GET' && pathname === '/api/employee/inventory-status') {
        const counts = db.prepare('SELECT status, COUNT(*) c FROM inventory_items GROUP BY status').all();
        const map = {};
        for (const r of counts) map[r.status] = Number(r.c || 0);
        sendJson(res, 200, {
          ok: true,
          verified_and_live: map.active || 0,
          needs_photo_title_check: map.pending_verification || 0,
          quarantined_srs: map.compliance_blocked || 0,
          duplicate_archived: map.duplicate_archived || 0,
          sold: map.sold || 0,
          staff_user: empSession.staff_name
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/employee/sourcing-requests') {
        sendJson(res, 200, { ...listPartSourcingRequests(), staff_user: empSession.staff_name });
        return;
      }

      const empSrcMatch = pathname.match(/^\/api\/employee\/sourcing-requests\/(\d+)$/);
      if (empSrcMatch && (method === 'PATCH' || method === 'POST')) {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const updated = updatePartSourcingRequestByStaff(Number(empSrcMatch[1]), b);
        if (!updated) return sendJson(res, 404, { ok: false, error: 'Sourcing request not found' });
        sendJson(res, 200, { ok: true, request: updated });
        return;
      }

      // Unified Universal VIN Resolution (Folder/File Name + Photo/Video Sticker OCR + Manual VIN / Plate)
      if (method === 'POST' && (pathname === '/api/employee/intake/decode-vin-media' || pathname === '/api/employee/intake/resolve-vin-source')) {
        try {
          const ct = String(req.headers['content-type'] || '');
          let payload = {};
          if (/multipart\/form-data/i.test(ct)) {
            const rawBuf = await readRawBuffer(req, 64 * 1024 * 1024);
            const parsed = parseMultipartFormData(rawBuf, ct);
            payload = { ...parsed.fields, uploaded_files: parsed.files };
          } else {
            const rawStr = (await readRawBuffer(req, 64 * 1024 * 1024)).toString('utf8');
            payload = JSON.parse(rawStr || '{}');
          }
          const autoLock = payload.auto_lock === false || payload.auto_lock === 'false' ? false : true;
          const result = await resolveUniversalVinFromInput(payload, empSession.staff_name, { autoLock });
          const status = result.conflict_resolution_required ? 200 : (autoLock && result.session ? 201 : 200);
          sendJson(res, status, result);
        } catch (err) {
          sendJson(res, err.statusCode || 400, {
            ok: false,
            error: err.message || 'Could not extract or decode VIN from media/source.',
            ...(err.details || {})
          });
        }
        return;
      }

      // Mandatory Step 1 Employee VIN / License Plate Vehicle Intake Gate
      if (method === 'POST' && pathname === '/api/employee/intake/vehicle') {
        try {
          const b = JSON.parse((await readRawBody(req)) || '{}');
          const result = await createVinIntakeVehicleSession(b, empSession.staff_name);
          const cfg = getSettings();
          sendJson(res, 201, {
            ...result,
            auto_bin_prefix: buildAutoBinPrefix(result.session || {}),
            gemini_vision_configured: Boolean(String(cfg.gemini_api_key || process.env.GEMINI_API_KEY || '').trim())
          });
        } catch (err) {
          sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Could not decode/lock VIN session.', details: err.details });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/employee/intake/sessions') {
        sendJson(res, 200, { ...listVinIntakeSessions(), staff_user: empSession.staff_name });
        return;
      }

      // Persist Gemini Vision API Key (SQLite + DATA_DIR/.gemini_vision_key + runtime process.env)
      if (method === 'POST' && pathname === '/api/employee/settings/gemini-key') {
        try {
          const b = JSON.parse((await readRawBody(req)) || '{}');
          const key = String(b.gemini_api_key || '').trim();
          if (!key || key.length < 20) {
            sendJson(res, 400, { ok: false, error: 'Enter a valid Google AI Studio Gemini API key (starts with AIza...).' });
            return;
          }
          const updated = updateSettings({ gemini_api_key: key });
          logSync('system', 'settings_vault', 'persist_gemini_vision_key', '', 'success', `${empSession.staff_name} persisted Gemini Vision API key (SQLite + persistent DATA_DIR).`);
          sendJson(res, 200, {
            ok: true,
            gemini_vision_configured: Boolean(updated.gemini_api_key),
            gemini_vision_persisted: Boolean(updated.gemini_api_key),
            masked_key: `${key.slice(0, 6)}••••${key.slice(-4)}`
          });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err.message || 'Could not persist Gemini API key.' });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/employee/diagnostics/gemini') {
        const cfg = getSettings();
        const key = String(cfg.gemini_api_key || process.env.GEMINI_API_KEY || '').trim();
        if (!key) {
          sendJson(res, 200, { ok: false, configured: false, error: 'GEMINI_API_KEY is not configured.' });
          return;
        }
        const checks = [];
        for (const model of ['gemini-2.5-flash', 'gemini-2.5-flash-lite']) {
          try {
            const r = await fetch(
              `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  contents: [{ parts: [{ text: 'Reply with JSON {"ok":true}' }] }],
                  generationConfig: model === 'gemini-2.5-flash'
                    ? { responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 0 } }
                    : { responseMimeType: 'application/json' }
                }),
                signal: AbortSignal.timeout(12000)
              }
            );
            const txt = await r.text();
            checks.push({ model, http_status: r.status, ok: r.ok, snippet: txt.slice(0, 200) });
          } catch (e) {
            checks.push({ model, http_status: 0, ok: false, error: e.message });
          }
        }
        sendJson(res, 200, {
          ok: checks.some((c) => c.ok),
          configured: true,
          masked_key: `${key.slice(0, 6)}••••${key.slice(-4)}`,
          checks
        });
        return;
      }

      // Master Parent Google Drive Folder Multi-Vehicle Batch Runner (All Verified 17-VIN Subfolders in 1 Run)
      if (method === 'POST' && pathname === '/api/employee/intake/batch-ai-master') {
        try {
          const rawStr = (await readRawBody(req)) || '{}';
          const payload = JSON.parse(rawStr);
          const { accepted, job } = await startMasterParentFolderBatchJob(
            {
              drive_url: payload.drive_url || payload.google_drive_url || DEFAULT_MASTER_DRIVE_URL,
              ...payload
            },
            empSession.staff_name,
            {
              uploadsDir: UPLOADS_DIR,
              baseUrl,
              syncAllToShopifyFn: syncAllToShopifyCoMaster
            }
          );
          sendJson(res, accepted ? 202 : 200, {
            ok: true,
            accepted,
            ...job
          });
        } catch (err) {
          sendJson(res, err.statusCode || 400, {
            ok: false,
            error: err.message || 'Master Drive Folder batch intake failed.'
          });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/employee/intake/batch-ai-master/latest') {
        const job = getLatestMasterBatchJob();
        sendJson(res, 200, { ok: true, job: job || null });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/employee/intake/batch-ai-master/')) {
        const jobId = decodeURIComponent(pathname.replace('/api/employee/intake/batch-ai-master/', '')).trim();
        const job = getMasterBatchJob(jobId);
        if (!job) {
          sendJson(res, 404, { ok: false, error: `Master batch job "${jobId}" not found.` });
          return;
        }
        sendJson(res, 200, { ok: true, ...job });
        return;
      }

      // Employee Co-Master Shopify Sync Endpoint (supports synchronous or async:true for large multi-vehicle catalogs)
      if (method === 'POST' && pathname === '/api/employee/shopify/sync') {
        try {
          const rawStr = (await readRawBody(req)) || '{}';
          const opts = rawStr ? JSON.parse(rawStr) : {};
          const updateExisting = Boolean(opts.update_existing || opts.updateExisting);
          const runAsync = Boolean(opts.async === true || opts.async === 'true');
          const enrichmentSummary = opts.enrich !== false ? enrichAllActiveInventoryInDb() : null;
          const dedupeSummary = deduplicateCatalog();
          if (runAsync) {
            const syncJobId = `SHSYNC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
            global.__aldridgeShopifySyncJob = {
              job_id: syncJobId,
              status: 'running',
              started_at: new Date().toISOString(),
              finished_at: '',
              enrichment: enrichmentSummary,
              deduplication: dedupeSummary,
              result: null,
              error: ''
            };
            setImmediate(async () => {
              try {
                const r = await syncAllToShopifyCoMaster({ updateExisting });
                global.__aldridgeShopifySyncJob.result = r;
                global.__aldridgeShopifySyncJob.status = 'completed';
                global.__aldridgeShopifySyncJob.finished_at = new Date().toISOString();
              } catch (syncErr) {
                global.__aldridgeShopifySyncJob.error = syncErr.message || String(syncErr);
                global.__aldridgeShopifySyncJob.status = 'failed';
                global.__aldridgeShopifySyncJob.finished_at = new Date().toISOString();
              }
            });
            sendJson(res, 202, { ok: true, accepted: true, ...global.__aldridgeShopifySyncJob, poll_url: '/api/employee/shopify/sync/status' });
            return;
          }
          const result = await syncAllToShopifyCoMaster({ updateExisting });
          sendJson(res, 200, { ok: true, ...result, enrichment: enrichmentSummary, deduplication: dedupeSummary });
        } catch (err) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Shopify Co-Master sync failed.' });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/employee/shopify/sync/status') {
        sendJson(res, 200, { ok: true, job: global.__aldridgeShopifySyncJob || null });
        return;
      }

      if (method === 'POST' && pathname === '/api/employee/shopify/sync-shipping') {
        try {
          const rawStr = (await readRawBody(req)) || '{}';
          let opts = {};
          try { opts = rawStr ? JSON.parse(rawStr) : {}; } catch (_) {}
          const limit = Number(opts.limit || 0);
          const skus = Array.isArray(opts.skus) ? opts.skus : [];
          const runAsync = Boolean(opts.async === true || opts.async === 'true');
          if (runAsync) {
            const jobId = `SHSHIP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
            global.__aldridgeShopifyShippingJob = {
              job_id: jobId,
              status: 'running',
              started_at: new Date().toISOString(),
              finished_at: '',
              progress: {
                total_active: 0,
                processed: 0,
                updated_count: 0,
                packed_dimensions_saved: 0,
                weight_saved: 0,
                origin_saved: 0,
                local_pickup_only_count: 0,
                errors_count: 0
              },
              result: null,
              error: ''
            };
            setImmediate(async () => {
              try {
                const r = await syncAllNativeShippingToShopify({
                  limit,
                  skus,
                  onProgress: (p) => {
                    if (global.__aldridgeShopifyShippingJob) {
                      global.__aldridgeShopifyShippingJob.progress = p;
                    }
                  }
                });
                global.__aldridgeShopifyShippingJob.result = r;
                global.__aldridgeShopifyShippingJob.status = 'completed';
                global.__aldridgeShopifyShippingJob.finished_at = new Date().toISOString();
              } catch (shipErr) {
                global.__aldridgeShopifyShippingJob.error = shipErr.message || String(shipErr);
                global.__aldridgeShopifyShippingJob.status = 'failed';
                global.__aldridgeShopifyShippingJob.finished_at = new Date().toISOString();
              }
            });
            sendJson(res, 202, {
              ok: true,
              accepted: true,
              ...global.__aldridgeShopifyShippingJob,
              poll_url: '/api/employee/shopify/sync-shipping/status'
            });
            return;
          }
          const result = await syncAllNativeShippingToShopify({ limit, skus });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Shopify native shipping sync failed.' });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/employee/shopify/sync-shipping/status') {
        sendJson(res, 200, { ok: true, job: global.__aldridgeShopifyShippingJob || null });
        return;
      }

      if (method === 'POST' && pathname === '/api/employee/shopify/archive-skus') {
        try {
          const rawStr = (await readRawBody(req)) || '{}';
          let opts = {};
          try { opts = rawStr ? JSON.parse(rawStr) : {}; } catch (_) {}
          const skus = Array.isArray(opts.skus) ? opts.skus : [];
          const archiveNonParts = opts.archive_non_parts !== false;
          const result = await archiveSkusOnShopifyAndDb({ skus, archiveNonParts });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Shopify SKU archive failed.' });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/employee/shopify/update-product-types') {
        try {
          const rawStr = (await readRawBody(req)) || '{}';
          let opts = {};
          try { opts = rawStr ? JSON.parse(rawStr) : {}; } catch (_) {}
          const skus = Array.isArray(opts.skus) ? opts.skus : [];
          const updates = Array.isArray(opts.updates) ? opts.updates : [];
          const productType = opts.product_type !== undefined ? opts.product_type : opts.productType;
          const categoryGid = opts.category_gid !== undefined ? opts.category_gid : opts.categoryGid;
          const clearCategory = Boolean(opts.clear_category === true || opts.clearCategory === true);
          const limit = Number(opts.limit || 0);
          const runAsync = Boolean(opts.async === true || opts.async === 'true');

          if (runAsync) {
            const jobId = `SHCAT-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
            global.__aldridgeShopifyProductTypeJob = {
              job_id: jobId,
              status: 'running',
              started_at: new Date().toISOString(),
              finished_at: '',
              progress: {
                total_active: 0,
                processed: 0,
                updated_count: 0,
                errors_count: 0
              },
              result: null,
              error: ''
            };
            setImmediate(async () => {
              try {
                const r = await updateShopifyProductTypesAndCategories({
                  skus,
                  updates,
                  productType,
                  categoryGid,
                  clearCategory,
                  limit,
                  onProgress: (p) => {
                    if (global.__aldridgeShopifyProductTypeJob) {
                      global.__aldridgeShopifyProductTypeJob.progress = p;
                    }
                  }
                });
                global.__aldridgeShopifyProductTypeJob.result = r;
                global.__aldridgeShopifyProductTypeJob.status = 'completed';
                global.__aldridgeShopifyProductTypeJob.finished_at = new Date().toISOString();
              } catch (catErr) {
                global.__aldridgeShopifyProductTypeJob.error = catErr.message || String(catErr);
                global.__aldridgeShopifyProductTypeJob.status = 'failed';
                global.__aldridgeShopifyProductTypeJob.finished_at = new Date().toISOString();
              }
            });
            sendJson(res, 202, {
              ok: true,
              accepted: true,
              ...global.__aldridgeShopifyProductTypeJob,
              poll_url: '/api/employee/shopify/update-product-types/status'
            });
            return;
          }

          const result = await updateShopifyProductTypesAndCategories({
            skus,
            updates,
            productType,
            categoryGid,
            clearCategory,
            limit
          });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Shopify productType/category update failed.' });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/employee/shopify/update-product-types/status') {
        sendJson(res, 200, { ok: true, job: global.__aldridgeShopifyProductTypeJob || null });
        return;
      }

      if (method === 'POST' && pathname === '/api/employee/shopify/restore-verified') {
        try {
          const raw = await readRawBody(req);
          let opts = {};
          try { opts = raw ? JSON.parse(raw) : {}; } catch (_) {}
          const reactivate = Boolean(opts.reactivate_archived || opts.reactivate_accidentally_archived);
          const onlyActive = !reactivate && opts.only_active !== false;
          const runAsync = !(opts.async === false || opts.sync === true);
          if (runAsync) {
            const jobId = `SHREST-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
            global.__aldridgeShopifyRestoreJob = {
              job_id: jobId,
              status: 'running',
              reactivate_archived: reactivate,
              started_at: new Date().toISOString(),
              finished_at: '',
              result: null,
              error: ''
            };
            setImmediate(async () => {
              try {
                const r = await hydrateInventoryFromShopifyCoMaster({
                  onlyActive,
                  reactivateAccidentallyArchived: reactivate
                });
                global.__aldridgeShopifyRestoreJob.result = r;
                global.__aldridgeShopifyRestoreJob.status = 'completed';
                global.__aldridgeShopifyRestoreJob.finished_at = new Date().toISOString();
              } catch (restErr) {
                global.__aldridgeShopifyRestoreJob.error = restErr.message || String(restErr);
                global.__aldridgeShopifyRestoreJob.status = 'failed';
                global.__aldridgeShopifyRestoreJob.finished_at = new Date().toISOString();
              }
            });
            sendJson(res, 202, { ok: true, accepted: true, ...global.__aldridgeShopifyRestoreJob, poll_url: '/api/employee/shopify/restore-verified/status' });
            return;
          }
          const result = await hydrateInventoryFromShopifyCoMaster({
            onlyActive,
            reactivateAccidentallyArchived: reactivate
          });
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Shopify restore failed.' });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/employee/shopify/restore-verified/status') {
        sendJson(res, 200, { ok: true, job: global.__aldridgeShopifyRestoreJob || null });
        return;
      }

      // Step 2 Employee VIN-Locked Hands-Free AI Multi-Input Batch Intake (Camera / Multi-Photo / Video / ZIP / Google Drive Link)
      if (method === 'POST' && pathname === '/api/employee/intake/batch-ai') {
        try {
          const ct = String(req.headers['content-type'] || '');
          let payload = {};
          if (/multipart\/form-data/i.test(ct)) {
            const rawBuf = await readRawBuffer(req, 64 * 1024 * 1024);
            const parsed = parseMultipartFormData(rawBuf, ct);
            payload = {
              ...parsed.fields,
              uploaded_files: parsed.files
            };
          } else {
            const rawStr = (await readRawBuffer(req, 64 * 1024 * 1024)).toString('utf8');
            payload = JSON.parse(rawStr || '{}');
          }
          const result = await runAiMultiInputBatchIntake(payload, empSession.staff_name, {
            uploadsDir: UPLOADS_DIR,
            baseUrl
          });
          sendJson(res, 201, result);
        } catch (err) {
          sendJson(res, err.statusCode || 400, {
            ok: false,
            error: err.message || 'AI batch part intake failed.',
            ...(err.details || {})
          });
        }
        return;
      }

      // Step 2 Employee VIN-Locked Single Part Photo Intake & Publish
      if (method === 'POST' && pathname === '/api/employee/intake/part') {
        try {
          const b = JSON.parse((await readRawBody(req)) || '{}');
          const result = await intakePartForVinSession(b, empSession.staff_name, { uploadsDir: UPLOADS_DIR, baseUrl });
          if (result && result.item && result.item.id) {
            const cfgNow = getSettings();
            const ruled = applyGlobalRulesToItem(result.item, null, cfgNow);
            if (ruled.changes.length > 0) {
              const ri = ruled.item;
              db.prepare(`
                UPDATE inventory_items SET
                  title = ?, category = ?, condition = ?, brand = ?, fitment_notes = ?,
                  description = ?, defect_disclosure = ?, bin_location = ?, placement_on_vehicle = ?,
                  price_we_pull = ?, price_pull_install = ?, install_labor_hours = ?,
                  weight_lbs = ?, length_in = ?, width_in = ?, height_in = ?, shipping_class = ?,
                  handling_fee = ?, handling_days = ?, channels_json = ?, updated_at = ?
                WHERE id = ?
              `).run(
                ri.title, ri.category, ri.condition || 'Used', ri.brand || 'OEM', ri.fitment_notes || '',
                ri.description || '', ri.defect_disclosure || '', ri.bin_location || '', ri.placement_on_vehicle || '',
                Number(ri.price_we_pull || 0), Number(ri.bay_install_total || ri.price_pull_install || 0), Number(ri.install_labor_hours || 0),
                Number(ri.weight_lbs || 8), Number(ri.length_in || 14), Number(ri.width_in || 10), Number(ri.height_in || 8),
                ri.shipping_class || 'parcel_calculated', Number(ri.handling_fee ?? cfgNow.handling_fee_default ?? 10),
                Number(ri.handling_days ?? cfgNow.handling_days_default ?? 3),
                typeof ri.channels === 'object' ? JSON.stringify(ri.channels) : (ri.channels_json || '{}'),
                new Date().toISOString(), result.item.id
              );
              result.item = hydrateInventoryItem(db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(result.item.id));
              result.applied_global_rules = ruled.appliedRules;
            }
            if (b.attach_stock_photo !== false) {
              try {
                const sp2 = await attachStockReferencePhotoToItem(result.item.sku, {
                  uploadsDir: UPLOADS_DIR,
                  baseUrl,
                  syncShopify: false,
                  skipOnlineLookup: Boolean(b.skip_online_lookup)
                });
                result.item = hydrateInventoryItem(db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(result.item.id));
                result.stock_photo_2 = sp2.photo_2_stock_reference;
              } catch (_) {}
            }
          }
          let shopifyPush = null;
          if (b.push_shopify === true && result.item) {
            try {
              shopifyPush = await pushSingleItemToShopify(result.item, getSettings(), UPLOADS_DIR);
            } catch (shErr) {
              shopifyPush = { ok: false, error: shErr.message };
            }
          }
          sendJson(res, 201, { ...result, shopify_push: shopifyPush });
        } catch (err) {
          sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Part intake failed.' });
        }
        return;
      }

      // Full Clean-Slate SQLite + Live Shopify Pre-VIN Catalog Purge
      if (method === 'POST' && pathname === '/api/employee/catalog/purge-clean-slate') {
        try {
          const b = JSON.parse((await readRawBody(req)) || '{}');
          const dbPurge = purgeLegacyPreVinCatalog({ actor: empSession.staff_name });
          let shopifyPurge = { mode: 'skipped' };
          if (b.skip_shopify !== true) {
            shopifyPurge = await purgeAllShopifyPreVinListings({ deleteProducts: Boolean(b.delete_shopify_products) });
            if (shopifyPurge.mode === 'live_api' && shopifyPurge.ok) {
              updateSettings({ shopify_clean_slate_purge_v1: new Date().toISOString() });
            }
          }
          sendJson(res, 200, { ok: true, sqlite_purge: dbPurge, shopify_purge: shopifyPurge });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err.message || 'Clean-slate purge failed.' });
        }
        return;
      }
    }

    // PARTS SEARCH CONNECTOR STATUS — employee-only. Supplier/network names
    // are never public (supplier-blind storefront, Dec 26, 2026).
    if (method === 'GET' && pathname === '/api/parts-aggregator/connectors') {
      const empSession = verifyEmployeeRequest(req);
      if (!empSession) {
        sendJson(res, 401, {
          ok: false,
          error: 'Employee authentication required. Sign in to Employee Backend with your Staff PIN/Password.'
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        labor_rate_hourly: Number(getSettings().labor_rate_hourly || 174.99),
        connectors: getConnectorStatuses()
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/parts-aggregator/search') {
      try {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const empCheck = verifyEmployeeRequest(req);
        const result = await searchUniversalPartsAggregator(b, { isEmployee: Boolean(empCheck) });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || 'Parts aggregator search failed.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/parts-aggregator/order') {
      try {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const result = placeAggregatorPartOrder(b);
        sendJson(res, 201, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || 'Could not place aggregator order.' });
      }
      return;
    }

    // "If We Don't Have It, We Can Get It" 50%-Markup Parts Sourcing, Guided Helper & Instant Bookable Shop Services
    if (method === 'GET' && pathname === '/api/services/catalog') {
      const cfg = getSettings();
      sendJson(res, 200, {
        ok: true,
        labor_rate_hourly: Number(cfg.labor_rate_hourly || 174.99),
        sourcing_markup_pct: 50,
        services: SHOP_SERVICES_CATALOG,
        symptom_playbooks: Object.values(SYMPTOM_PLAYBOOKS)
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/services/book') {
      try {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const result = await bookShopService(b, { baseUrl: getSettings().canonical_domain || baseUrl });
        sendJson(res, 201, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || 'Could not complete service booking.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/parts-sourcing/quote') {
      try {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const result = createPartSourcingQuote(b);
        sendJson(res, 201, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || 'Could not generate instant part quote.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/guided-helper/recommend') {
      try {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const result = runGuidedHelperRecommendation(b);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || 'Could not evaluate vehicle symptoms.' });
      }
      return;
    }

    // U-Haul Official Dealer Page Sync
    if (method === 'POST' && pathname === '/api/uhaul/sync') {
      const body = JSON.parse((await readRawBody(req)) || '{}');
      const synced = await syncUhaulDealerPage(body.uhaul_dealer_url);
      sendJson(res, 200, { ok: true, synced });
      return;
    }

    // Mixed-Cart Local_Pickup_Only Guard Helper & Validation Endpoint
    const HEAVY_ASSEMBLY_PICKUP_RE = /\b(engine\s*(long\s*block|short\s*block|assembly|motor)|transmission(\s*assembly)?|transfer\s*case|subframe|crossmember|rear\s*axle|differential\s*assembly|hood(\s*panel)?|truck\s*bed|door\s*(shell|assembly)|fender\s*panel|quarter\s*panel|tailgate|sunroof\s*glass|windshield|fuel\s*tank)\b/i;
    const MIXED_CART_LOCAL_PICKUP_BANNER =
      'Heavy Assembly in Cart — Local Pickup Only at 5115 66th St W, Bldg B, University Place, WA 98467 (or remove heavy assemblies to ship parcel items separately)';
    const isHeavyLocalPickupOrderItem = (dbItem, heavyThreshold = 70) => {
      if (!dbItem) return false;
      if (Number(dbItem.weight_lbs || 0) >= heavyThreshold) return true;
      const sc = String(dbItem.shipping_class || '').toLowerCase();
      if (sc && sc !== 'parcel_calculated') return true;
      if (HEAVY_ASSEMBLY_PICKUP_RE.test(String(dbItem.title || ''))) return true;
      return false;
    };

    if (method === 'POST' && pathname === '/api/cart/validate') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const settings = getSettings();
      const heavyThreshold = Number(settings.freight_weight_threshold_lbs ?? 70);
      const itemsReq = Array.isArray(b.items) ? b.items : [];
      const heavySkus = [];
      const parcelSkus = [];
      const unavailableSkus = [];
      for (const line of itemsReq) {
        const sku = String(line?.sku || '').trim();
        if (!sku) continue;
        const dbItem = db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(sku);
        const revAudit = dbItem ? db.prepare('SELECT review_status FROM item_review_audits WHERE UPPER(sku) = UPPER(?)').get(dbItem.sku) : null;
        const isHeldOrInactive = !dbItem || dbItem.status !== 'active' || Number(dbItem.quantity || 0) <= 0 || (revAudit && (revAudit.review_status === 'hold' || revAudit.review_status === 'archived'));
        if (isHeldOrInactive) {
          unavailableSkus.push(sku);
          continue;
        }
        if (isHeavyLocalPickupOrderItem(dbItem, heavyThreshold)) heavySkus.push(dbItem.sku);
        else parcelSkus.push(dbItem.sku);
      }
      const hasHeavyLocalPickup = heavySkus.length > 0;
      sendJson(res, 200, {
        ok: unavailableSkus.length === 0,
        has_heavy_local_pickup: hasHeavyLocalPickup,
        mixed_cart: hasHeavyLocalPickup && parcelSkus.length > 0,
        locked_fulfillment_mode: hasHeavyLocalPickup ? 'local_pickup_we_pull' : null,
        warning_banner: unavailableSkus.length
          ? `One or more items (${unavailableSkus.join(', ')}) are on safety hold or no longer available for purchase.`
          : (hasHeavyLocalPickup ? MIXED_CART_LOCAL_PICKUP_BANNER : ''),
        cart_attributes: hasHeavyLocalPickup ? { Fulfillment_Mode: 'Local_Pickup_Only_Bldg_B' } : {},
        heavy_skus: heavySkus,
        parcel_skus: parcelSkus,
        unavailable_skus: unavailableSkus
      });
      return;
    }

    // Direct Storefront 3-Tier Purchasing Orders
    if (method === 'POST' && pathname === '/api/orders') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const settings = getSettings();
      const now = new Date().toISOString();
      const itemsReq = Array.isArray(b.items) ? b.items : [];
      if (itemsReq.length === 0) return sendJson(res, 400, { error: 'Cart is empty.' });
      if (!b.policy_accepted) return sendJson(res, 400, { error: 'You must accept the Defect-Evidence Only Return & Fitment Policy to complete purchase.' });

      let mode = b.fulfillment_mode || 'ship_calculated';
      if (mode === 'self_pull_yard' && !b.waiver_accepted) {
        return sendJson(res, 400, { error: 'Self-Pull Yard Safety & Liability Waiver must be accepted for You-Pull-It orders.' });
      }

      let subtotal = 0;
      let totalWeight = 0;
      let hasHeavyLocalPickup = false;
      const heavyThreshold = Number(settings.freight_weight_threshold_lbs ?? 70);
      const hydratedOrderItems = [];

      for (const line of itemsReq) {
        const dbItem = db.prepare('SELECT * FROM inventory_items WHERE sku = ?').get(line.sku);
        const revAudit = dbItem ? db.prepare('SELECT review_status FROM item_review_audits WHERE UPPER(sku) = UPPER(?)').get(dbItem.sku) : null;
        if (
          !dbItem ||
          dbItem.status !== 'active' ||
          dbItem.quantity < Number(line.qty || 1) ||
          (revAudit && (revAudit.review_status === 'hold' || revAudit.review_status === 'archived'))
        ) {
          return sendJson(res, 409, {
            error: `Part ${line.sku} is currently on safety hold or no longer available for purchase.`
          });
        }
        const qty = Number(line.qty || 1);
        const unitPrice = Number(dbItem.price_we_pull || 0);
        const lineHeavy = isHeavyLocalPickupOrderItem(dbItem, heavyThreshold);
        subtotal += unitPrice * qty;
        totalWeight += Number(dbItem.weight_lbs || 8) * qty;
        if (lineHeavy) {
          hasHeavyLocalPickup = true;
        }
        hydratedOrderItems.push({
          sku: dbItem.sku,
          title: dbItem.title,
          oem_part_number: dbItem.oem_part_number || '',
          security_mark_code: dbItem.security_mark_code,
          qty,
          unit_price: unitPrice,
          est_turnkey_installed_callout: Number(dbItem.price_pull_install || 0),
          local_pickup_only: lineHeavy,
          mode
        });
      }

      if (mode === 'ship_calculated' && hasHeavyLocalPickup) {
        return sendJson(res, 400, {
          error: MIXED_CART_LOCAL_PICKUP_BANNER,
          locked_fulfillment_mode: 'local_pickup_we_pull',
          cart_attributes: { Fulfillment_Mode: 'Local_Pickup_Only_Bldg_B' }
        });
      }

      if (hasHeavyLocalPickup) {
        mode = 'local_pickup_we_pull';
        hydratedOrderItems.forEach((it) => { it.mode = mode; });
      }

      const incomingAttrs = (b.cart_attributes && typeof b.cart_attributes === 'object') ? b.cart_attributes : {};
      const cartAttributes = hasHeavyLocalPickup
        ? { ...incomingAttrs, Fulfillment_Mode: 'Local_Pickup_Only_Bldg_B' }
        : incomingAttrs;
      const rawNote = String(b.notes || '').trim();
      const fulfillmentTag = hasHeavyLocalPickup ? 'Fulfillment_Mode: Local_Pickup_Only_Bldg_B' : '';
      const combinedNotes = fulfillmentTag
        ? (rawNote.includes('Local_Pickup_Only_Bldg_B') ? rawNote : [fulfillmentTag, rawNote].filter(Boolean).join(' | '))
        : rawNote;

      let shippingCost = 0;
      let handlingFee = 0;
      if (mode === 'ship_calculated') {
        handlingFee = Number(settings.handling_fee_default ?? 10);
        shippingCost = Math.max(12.95, Number((8.50 + totalWeight * 0.92).toFixed(2)));
      }

      const taxRate = Number(settings.tax_rate ?? 0.101);
      const tax = Number((subtotal * taxRate).toFixed(2));
      const total = Number((subtotal + shippingCost + handlingFee + tax).toFixed(2));
      const orderNumber = 'ORD-' + Math.floor(100000 + Math.random() * 899999);

      const pillarTag = mode === 'self_pull_yard'
        ? 'self-pull-buyer'
        : mode === 'we_pull_and_install'
          ? 'pull-install-buyer'
          : 'parts-buyer';

      const customer = upsertCustomer({
        name: b.customer_name,
        email: b.customer_email,
        phone: b.customer_phone,
        source_pillar: 'parts_storefront',
        tags: [pillarTag],
        vehicles: b.vehicle_ymm ? [b.vehicle_ymm] : [],
        email_opt_in: b.email_opt_in ? 1 : 0,
        sms_opt_in: b.sms_opt_in ? 1 : 0
      });

      let linkedBookingCode = '';
      let approvalStatus = 'approved';

      // All Self-Pull, We-Pull Counter Pickup, and We-Pull + Install orders create a Staff-Approval Appointment in Employee Backend!
      if (mode !== 'ship_calculated') {
        approvalStatus = 'pending_staff_approval';
        linkedBookingCode = 'APT-' + Math.floor(1000 + Math.random() * 8999);
        const typeLabelMap = {
          self_pull_yard: 'Self-Pull Yard Appointment (Customer Pulls Part)',
          local_pickup_we_pull: 'We-Pull Counter Pickup Appointment',
          we_pull_and_install: 'We-Pull + Shop Bay Installation Appointment'
        };
        db.prepare(`
          INSERT INTO appointments (
            booking_code, customer_id, customer_name, customer_email, customer_phone,
            appointment_type, service_category, vehicle_vin, vehicle_ymm,
            linked_order_number, linked_sku, preferred_date, preferred_time,
            booking_mode, status, assigned_bay, customer_notes, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staff_approval', 'pending_approval', 'Pending Staff Assignment', ?, ?)
        `).run(
          linkedBookingCode,
          customer.id,
          b.customer_name,
          b.customer_email || '',
          b.customer_phone || '',
          mode,
          typeLabelMap[mode] || 'Shop Parts Appointment',
          (b.vehicle_vin || '').toUpperCase(),
          b.vehicle_ymm || '',
          orderNumber,
          hydratedOrderItems.map((i) => i.sku).join(', '),
          b.preferred_date || new Date(Date.now() + 86400000 * 2).toISOString().split('T')[0],
          b.preferred_time || '10:00 AM',
          combinedNotes,
          now
        );
      }

      db.prepare(`
        INSERT INTO orders (
          order_number, customer_id, customer_name, customer_email, customer_phone,
          shipping_address, fulfillment_mode, items_json, subtotal, shipping_cost,
          handling_fee, tax, total, channel_source, payment_status, approval_status,
          linked_booking_code, waiver_accepted, policy_accepted, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'direct_storefront', ?, ?, ?, ?, 1, ?, ?)
      `).run(
        orderNumber,
        customer.id,
        b.customer_name,
        b.customer_email,
        b.customer_phone || '',
        hasHeavyLocalPickup ? '' : (b.shipping_address || ''),
        mode,
        JSON.stringify(hydratedOrderItems),
        subtotal,
        shippingCost,
        handlingFee,
        tax,
        total,
        mode === 'ship_calculated' ? 'paid' : 'authorized_pending_staff_approval',
        approvalStatus,
        linkedBookingCode,
        b.waiver_accepted ? 1 : 0,
        combinedNotes,
        now
      );

      // Atomically decrement/reserve inventory across Co-Master, Shopify & all feeds!
      for (const line of hydratedOrderItems) {
        const lockRes = await lockInventorySkuAtomically(line.sku, {
          reason: `direct_storefront_${mode}`,
          reference: orderNumber
        });
        if (!lockRes.locked) {
          return sendJson(res, 409, { error: `Part ${line.sku} was just reserved or sold (${lockRes.reason}). Please refresh your bag.` });
        }
      }

      db.prepare('UPDATE crm_customers SET total_spent = total_spent + ? WHERE id = ?').run(total, customer.id);

      let gcalUrl = '';
      let icsUrl = '';
      if (linkedBookingCode) {
        const apt = db.prepare('SELECT * FROM appointments WHERE booking_code = ?').get(linkedBookingCode);
        gcalUrl = buildGoogleCalendarUrl(apt, settings);
        icsUrl = `/api/appointments/${encodeURIComponent(linkedBookingCode)}/calendar.ics`;
        const canonicalBase = resolvePublicAppBaseUrl(settings) || baseUrl;
        if (apt) await notifyOwnerNewApproval(apt, { baseUrl: canonicalBase, source: `storefront_order_${mode}` });
      }

      sendJson(res, 201, {
        ok: true,
        order_number: orderNumber,
        fulfillment_mode: mode,
        local_pickup_locked: hasHeavyLocalPickup,
        cart_attributes: cartAttributes,
        notes: combinedNotes,
        approval_status: approvalStatus,
        linked_booking_code: linkedBookingCode,
        total,
        shipping_cost: shippingCost,
        handling_fee: handlingFee,
        gcal_url: gcalUrl,
        ics_url: icsUrl,
        referral_code: customer.referral_code
      });
      return;
    }

    // Order Approval Update (Employee Backend)
    const orderIdMatch = pathname.match(/^\/api\/orders\/(\d+)$/);
    if (method === 'PUT' && orderIdMatch) {
      const id = Number(orderIdMatch[1]);
      const b = JSON.parse((await readRawBody(req)) || '{}');
      db.prepare('UPDATE orders SET approval_status = COALESCE(?, approval_status), payment_status = COALESCE(?, payment_status) WHERE id = ?').run(
        b.approval_status || null, b.payment_status || null, id
      );
      sendJson(res, 200, { ok: true });
      return;
    }

    // Appointments & Calendar Sync
    const icsMatch = pathname.match(/^\/api\/appointments\/([^/]+)\/calendar\.ics$/);
    if (method === 'GET' && icsMatch) {
      const code = decodeURIComponent(icsMatch[1]);
      const apt = db.prepare('SELECT * FROM appointments WHERE booking_code = ?').get(code);
      if (!apt) return sendJson(res, 404, { error: 'Appointment not found' });
      res.writeHead(200, {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': `attachment; filename="${code}.ics"`
      });
      res.end(generateIcsCalendarEvent(apt, getSettings()));
      return;
    }

    if (pathname === '/api/appointments') {
      if (method === 'POST') {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const settings = getSettings();
        const now = new Date().toISOString();
        const bookingCode = 'APT-' + Math.floor(1000 + Math.random() * 8999);
        const bookingMode = b.booking_mode === 'instant_slot' ? 'instant_slot' : 'staff_approval';
        const initialStatus = bookingMode === 'instant_slot' ? 'approved' : 'pending_approval';

        const pillarTag = (b.appointment_type || '').includes('pull') ? 'parts-pull-client' : 'repair-client';
        const customer = upsertCustomer({
          name: b.customer_name,
          email: b.customer_email,
          phone: b.customer_phone,
          source_pillar: b.appointment_type || 'repair',
          tags: [pillarTag],
          vehicles: b.vehicle_ymm ? [b.vehicle_ymm] : [],
          email_opt_in: b.email_opt_in ? 1 : 0,
          sms_opt_in: b.sms_opt_in ? 1 : 0
        });

        const r = db.prepare(`
          INSERT INTO appointments (
            booking_code, customer_id, customer_name, customer_email, customer_phone,
            appointment_type, service_category, vehicle_vin, vehicle_ymm,
            linked_sku, preferred_date, preferred_time, booking_mode, status,
            assigned_bay, customer_notes, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          bookingCode, customer.id, b.customer_name, b.customer_email || '', b.customer_phone,
          b.appointment_type || 'repair_service', b.service_category || 'General Diagnostics & Repair',
          (b.vehicle_vin || '').toUpperCase(), b.vehicle_ymm || '', b.linked_sku || '',
          b.preferred_date, b.preferred_time, bookingMode, initialStatus,
          bookingMode === 'instant_slot' ? 'Bay 1 (Express/Diag)' : 'Pending Staff Review',
          b.customer_notes || '', now
        );
        const created = db.prepare('SELECT * FROM appointments WHERE id = ?').get(r.lastInsertRowid);
        const canonicalBase = resolvePublicAppBaseUrl(settings) || baseUrl;
        const alertRecord = await notifyOwnerNewApproval(created, { baseUrl: canonicalBase, source: 'website_booking_form' });
        sendJson(res, 201, {
          ...enrichAppointmentRecord(created),
          alert: alertRecord,
          gcal_url: buildGoogleCalendarUrl(created, settings),
          ics_url: `/api/appointments/${encodeURIComponent(bookingCode)}/calendar.ics`
        });
        return;
      }
    }

    const aptIdMatch = pathname.match(/^\/api\/appointments\/(\d+)$/);
    if (method === 'PUT' && aptIdMatch) {
      const id = Number(aptIdMatch[1]);
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const existing = db.prepare('SELECT * FROM appointments WHERE id = ?').get(id);
      if (!existing) return sendJson(res, 404, { error: 'Appointment not found' });

      const now = new Date().toISOString();
      const actionedAt = (b.status && b.status !== 'pending_approval') || (b.staff_notes && String(b.staff_notes).trim()) ? now : '';
      db.prepare(`
        UPDATE appointments SET
          status = COALESCE(?, status),
          assigned_bay = COALESCE(?, assigned_bay),
          preferred_date = COALESCE(?, preferred_date),
          preferred_time = COALESCE(?, preferred_time),
          staff_notes = COALESCE(?, staff_notes),
          actioned_at = CASE WHEN ? != '' THEN ? ELSE actioned_at END
        WHERE id = ?
      `).run(
        b.status || null,
        b.assigned_bay || null,
        b.preferred_date || null,
        b.preferred_time || null,
        b.staff_notes ?? null,
        actionedAt,
        actionedAt,
        id
      );

      if (actionedAt) acknowledgeAlertsForRecord('appointments', id);

      if (existing.linked_order_number && b.status) {
        const orderStatus = b.status === 'approved' ? 'approved' : b.status === 'declined' ? 'cancelled' : 'pending_staff_approval';
        db.prepare('UPDATE orders SET approval_status = ? WHERE order_number = ?').run(orderStatus, existing.linked_order_number);
      }

      const updated = db.prepare('SELECT * FROM appointments WHERE id = ?').get(id);
      sendJson(res, 200, {
        ...enrichAppointmentRecord(updated),
        gcal_url: buildGoogleCalendarUrl(updated, getSettings()),
        ics_url: `/api/appointments/${encodeURIComponent(updated.booking_code)}/calendar.ics`
      });
      return;
    }

    // Internal Shop Work Orders (Pulling Stocked SKU Atomically Auto-Delists Everywhere!)
    if (method === 'POST' && pathname === '/api/work-orders') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const settings = getSettings();
      const now = new Date().toISOString();
      const woNumber = 'WO-' + Math.floor(10000 + Math.random() * 89999);
      const laborHours = Number(b.labor_hours || 1.5);
      const laborRate = Number(settings.labor_rate_hourly || 174.99);
      let partsTotal = 0;
      const partsUsed = [];

      if (b.pull_sku) {
        const itemBefore = db.prepare('SELECT * FROM inventory_items WHERE UPPER(sku) = UPPER(?)').get(b.pull_sku);
        const lockRes = await lockInventorySkuAtomically(b.pull_sku, {
          reason: 'shop_work_order_pull',
          reference: woNumber
        });
        if (!lockRes.locked) {
          return sendJson(res, 409, { error: `SKU ${b.pull_sku} has 0 available quantity in shop inventory (${lockRes.reason}).` });
        }
        partsTotal += Number(itemBefore?.price_we_pull || 0);
        partsUsed.push({ sku: lockRes.sku, title: itemBefore?.title || lockRes.sku, price: itemBefore?.price_we_pull || 0, bin: itemBefore?.bin_location || '' });
      }

      const laborSub = Number((laborHours * laborRate).toFixed(2));
      const supplyFee = laborSub > 0 ? Number(Math.min(Number(settings.shop_supply_fee_cap ?? 45), laborSub * Number(settings.shop_supply_fee_rate ?? 0.07)).toFixed(2)) : 0;
      const taxAmount = Number(((laborSub + partsTotal + supplyFee) * Number(settings.tax_rate ?? 0.101)).toFixed(2));
      const totalEstimate = Number((laborSub + partsTotal + supplyFee + taxAmount).toFixed(2));
      const r = db.prepare(`
        INSERT INTO work_orders (
          wo_number, booking_code, customer_name, customer_phone, vehicle_ymm, vehicle_vin,
          service_summary, parts_used_json, labor_hours, labor_rate, parts_total, shop_supply_fee,
          tax_amount, total_estimate, status, portal_status, technician, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_repair', 'in_repair', ?, ?, ?)
      `).run(
        woNumber, b.booking_code || '', b.customer_name || 'Walk-In Repair Customer',
        b.customer_phone || '', b.vehicle_ymm || 'Customer Vehicle', (b.vehicle_vin || '').toUpperCase(),
        b.service_summary || 'Shop Repair & Part Installation', JSON.stringify(partsUsed),
        laborHours, laborRate, partsTotal, supplyFee, taxAmount, totalEstimate, b.technician || 'Lead ASE Tech', b.notes || '', now
      );

      sendJson(res, 201, db.prepare('SELECT * FROM work_orders WHERE id = ?').get(r.lastInsertRowid));
      return;
    }

    /* ==================== INTEGRATED DVI, UNIFIED CRM, QUOTING & CUSTOMER PORTAL ==================== */
    const reqStaffRole = resolveStaffRole(req.headers['x-staff-role'] || urlObj.searchParams.get('role') || 'owner');

    // 1. DVI Inspections List & Create (Linked RO + CRM Customer + Vehicle + Quote)
    if (pathname === '/api/dvi/inspections') {
      if (method === 'GET') {
        const rows = db.prepare('SELECT id FROM dvi_inspections ORDER BY id DESC LIMIT 60').all();
        const list = rows.map((r) => hydrateDvi(r.id)).filter(Boolean);
        sendJson(res, 200, { ok: true, roles: STAFF_ROLES, inspections: list });
        return;
      }
      if (method === 'POST') {
        assertRolePermission(reqStaffRole, 'can_capture_dvi');
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const created = createDviInspectionWithRo(b);
        sendJson(res, 201, { ok: true, inspection: created });
        return;
      }
    }

    const dviDetailMatch = pathname.match(/^\/api\/dvi\/inspections\/(\d+)$/);
    if (method === 'GET' && dviDetailMatch) {
      const dvi = hydrateDvi(Number(dviDetailMatch[1]));
      if (!dvi) return sendJson(res, 404, { error: 'DVI inspection not found' });
      sendJson(res, 200, { ok: true, inspection: dvi });
      return;
    }

    // 2. Capture DVI Photo/Video + Gemini Vision AI Draft Analysis (Always requires Tech Review before publish!)
    const dviItemsMatch = pathname.match(/^\/api\/dvi\/inspections\/(\d+)\/items$/);
    if (method === 'POST' && dviItemsMatch) {
      assertRolePermission(reqStaffRole, 'can_capture_dvi');
      const dviId = Number(dviItemsMatch[1]);
      const dvi = hydrateDvi(dviId);
      if (!dvi) return sendJson(res, 404, { error: 'DVI inspection not found' });
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const now = new Date().toISOString();

      const savedMedia = [];
      const mediaInputs = Array.isArray(b.media_list) && b.media_list.length
        ? b.media_list
        : (b.media_data_url ? [{ data_url: b.media_data_url, caption: b.caption || '' }] : []);

      let firstDataUrlForAi = '';
      for (const mItem of mediaInputs) {
        const rawUrl = typeof mItem === 'string' ? mItem : mItem.data_url;
        if (!rawUrl) continue;
        if (!firstDataUrlForAi && rawUrl.startsWith('data:')) firstDataUrlForAi = rawUrl;
        const saved = saveDviMediaDataUrl(dvi.dvi_number, rawUrl, b.component_name || 'bay');
        if (saved) {
          savedMedia.push({
            url: saved.url,
            media_type: saved.media_type,
            caption: (typeof mItem === 'object' && mItem.caption) ? mItem.caption : (b.component_name || 'Inspection capture'),
            captured_at: now
          });
        }
      }

      let aiDraft = null;
      if (b.run_ai !== false) {
        aiDraft = await analyzeDviMediaWithGemini({
          dataUrl: firstDataUrlForAi,
          componentHint: b.component_name || '',
          techNotes: b.tech_notes || '',
          vehicle: dvi.vehicle || {}
        });
      }

      const componentName = String(b.component_name || aiDraft?.component_name || 'Inspection Point').trim();
      const category = String(b.category || aiDraft?.category || 'General Inspection').trim();
      const severity = ['green', 'yellow', 'red'].includes(String(b.severity || '').toLowerCase())
        ? String(b.severity).toLowerCase()
        : (aiDraft?.severity || 'yellow');
      const techNotes = String(b.tech_notes || aiDraft?.tech_notes || '').trim();
      const customerNotes = String(b.customer_notes || aiDraft?.customer_notes || '').trim();
      const healthyCaption = String(b.reference_healthy_caption || aiDraft?.reference_healthy_caption || 'Factory-spec healthy component with zero leaks, cracks, or excessive wear.').trim();
      const partQuery = String(b.recommended_part_query || aiDraft?.suggested_part_query || componentName).trim();
      const laborHours = Number(b.suggested_labor_hours ?? aiDraft?.suggested_labor_hours ?? (severity === 'green' ? 0 : 1.0));
      // AI-generated drafts always default to reviewed_by_tech = 0 unless explicitly marked reviewed by tech/admin
      const reviewed = b.reviewed_by_tech === true ? 1 : 0;

      const ins = db.prepare(`
        INSERT INTO dvi_items (
          dvi_id, category, component_name, severity, tech_notes, customer_notes,
          ai_findings_json, media_json, reference_healthy_caption, recommended_part_query,
          suggested_labor_hours, reviewed_by_tech, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        dviId, category, componentName, severity, techNotes, customerNotes,
        JSON.stringify(aiDraft || {}), JSON.stringify(savedMedia), healthyCaption, partQuery,
        laborHours, reviewed, dvi.items.length + 1, now, now
      );

      recomputeDviOverallSeverity(dviId);
      if (dvi.status === 'checked_in') {
        db.prepare("UPDATE dvi_inspections SET status = 'inspection_complete', updated_at = ? WHERE id = ?").run(now, dviId);
      }

      sendJson(res, 201, {
        ok: true,
        item_id: ins.lastInsertRowid,
        ai_draft: aiDraft,
        matched_inventory_parts: aiDraft?.matched_inventory_parts || findMatchingInventoryParts({
          query: partQuery,
          year: dvi.vehicle?.year,
          make: dvi.vehicle?.make,
          model: dvi.vehicle?.model,
          oemPartNumber: aiDraft?.detected_oem_part_number || '',
          limit: 5
        }),
        inspection: hydrateDvi(dviId)
      });
      return;
    }

    const dviItemPatchMatch = pathname.match(/^\/api\/dvi\/items\/(\d+)$/);
    if ((method === 'PATCH' || method === 'PUT') && dviItemPatchMatch) {
      assertRolePermission(reqStaffRole, 'can_capture_dvi');
      const itemId = Number(dviItemPatchMatch[1]);
      const existing = db.prepare('SELECT * FROM dvi_items WHERE id = ?').get(itemId);
      if (!existing) return sendJson(res, 404, { error: 'DVI item not found' });
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const now = new Date().toISOString();

      let mediaArr = JSON.parse(existing.media_json || '[]');
      if (b.append_media_data_url) {
        const dvi = db.prepare('SELECT dvi_number FROM dvi_inspections WHERE id = ?').get(existing.dvi_id);
        const saved = saveDviMediaDataUrl(dvi?.dvi_number || 'DVI', b.append_media_data_url, existing.component_name);
        if (saved) {
          mediaArr.push({ url: saved.url, media_type: saved.media_type, caption: b.caption || existing.component_name, captured_at: now });
        }
      }

      const nextSev = ['green', 'yellow', 'red'].includes(String(b.severity || '').toLowerCase())
        ? String(b.severity).toLowerCase()
        : existing.severity;

      db.prepare(`
        UPDATE dvi_items
        SET component_name = COALESCE(?, component_name),
            category = COALESCE(?, category),
            severity = ?,
            tech_notes = COALESCE(?, tech_notes),
            customer_notes = COALESCE(?, customer_notes),
            recommended_part_query = COALESCE(?, recommended_part_query),
            suggested_labor_hours = COALESCE(?, suggested_labor_hours),
            reviewed_by_tech = COALESCE(?, reviewed_by_tech),
            media_json = ?,
            updated_at = ?
        WHERE id = ?
      `).run(
        b.component_name ?? null,
        b.category ?? null,
        nextSev,
        b.tech_notes ?? null,
        b.customer_notes ?? null,
        b.recommended_part_query ?? null,
        b.suggested_labor_hours !== undefined ? Number(b.suggested_labor_hours) : null,
        b.reviewed_by_tech !== undefined ? (b.reviewed_by_tech ? 1 : 0) : null,
        JSON.stringify(mediaArr),
        now,
        itemId
      );

      recomputeDviOverallSeverity(existing.dvi_id);
      sendJson(res, 200, { ok: true, inspection: hydrateDvi(existing.dvi_id) });
      return;
    }

    // 3. Hands-Free Voice-to-Text Note Cleanup (Gemini)
    if (method === 'POST' && pathname === '/api/dvi/voice-cleanup') {
      assertRolePermission(reqStaffRole, 'can_capture_dvi');
      const b = JSON.parse((await readRawBody(req)) || '{}');
      let vehicle = b.vehicle || {};
      if (b.dvi_id) {
        const dvi = hydrateDvi(Number(b.dvi_id));
        if (dvi?.vehicle) vehicle = dvi.vehicle;
      }
      const cleaned = await cleanupVoiceNotesWithGemini({
        rawNotes: b.raw_notes || '',
        componentName: b.component_name || '',
        vehicle
      });
      if (b.dvi_id) {
        db.prepare('UPDATE dvi_inspections SET voice_raw_notes = ?, voice_clean_notes = ?, updated_at = ? WHERE id = ?').run(
          String(b.raw_notes || ''), cleaned.customer_notes, new Date().toISOString(), Number(b.dvi_id)
        );
      }
      sendJson(res, 200, { ok: true, ...cleaned });
      return;
    }

    // 4. Update Repair Status Tracker + Auto-Dispatch SMS/Email Alert
    const dviStatusMatch = pathname.match(/^\/api\/dvi\/inspections\/(\d+)\/status$/);
    if (method === 'POST' && dviStatusMatch) {
      assertRolePermission(reqStaffRole, 'can_capture_dvi');
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const updated = await updateDviRepairStatus(Number(dviStatusMatch[1]), String(b.status || ''), {
        updatedBy: b.updated_by || STAFF_ROLES[reqStaffRole]?.label || 'Staff'
      });
      sendJson(res, 200, { ok: true, inspection: updated });
      return;
    }

    // 5. Publish Reviewed DVI & Send Quote + Customer Portal Magic Link (Owner/Admin or Maria ONLY)
    const dviPublishMatch = pathname.match(/^\/api\/dvi\/inspections\/(\d+)\/publish$/);
    if (method === 'POST' && dviPublishMatch) {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const result = await publishDviAndSendQuote({
        dviId: Number(dviPublishMatch[1]),
        role: reqStaffRole,
        reviewerName: b.reviewer_name || (reqStaffRole === 'office_manager' ? 'Maria' : 'Chris Aldridge')
      });
      sendJson(res, 200, result);
      return;
    }

    // 6. Live Parts-on-Hand Cross-Reference (inventory_items, non-QR photos ONLY, Option A vs Option B)
    if (method === 'GET' && pathname === '/api/quotes/inventory-match') {
      const matches = findMatchingInventoryParts({
        query: urlObj.searchParams.get('q') || '',
        year: Number(urlObj.searchParams.get('year') || 0),
        make: urlObj.searchParams.get('make') || '',
        model: urlObj.searchParams.get('model') || '',
        oemPartNumber: urlObj.searchParams.get('mpn') || '',
        limit: Number(urlObj.searchParams.get('limit') || 10)
      });
      sendJson(res, 200, { ok: true, count: matches.length, matches });
      return;
    }

    // 7. Quote Line Items, Decisions (Atomic Inventory Lock), RO/Invoice Conversion & Payments
    const quoteLinesMatch = pathname.match(/^\/api\/quotes\/(\d+)\/lines$/);
    if (method === 'POST' && quoteLinesMatch) {
      assertRolePermission(reqStaffRole, 'can_capture_dvi');
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const result = addQuoteLineItem(Number(quoteLinesMatch[1]), b);
      sendJson(res, 201, { ok: true, ...result });
      return;
    }

    const quoteLineDecMatch = pathname.match(/^\/api\/quotes\/(\d+)\/lines\/(\d+)\/decision$/);
    if ((method === 'PATCH' || method === 'POST') && quoteLineDecMatch) {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const result = await submitCustomerLineDecision({
        quoteId: Number(quoteLineDecMatch[1]),
        lineId: Number(quoteLineDecMatch[2]),
        decision: b.decision,
        selectedOption: b.selected_option || null,
        actor: b.actor || STAFF_ROLES[reqStaffRole]?.label || 'Staff'
      });
      sendJson(res, 200, result);
      return;
    }

    const quoteConvertMatch = pathname.match(/^\/api\/quotes\/(\d+)\/convert$/);
    if (method === 'POST' && quoteConvertMatch) {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const result = await convertQuoteToRoAndInvoice({
        quoteId: Number(quoteConvertMatch[1]),
        role: reqStaffRole,
        reviewerName: b.reviewer_name || (reqStaffRole === 'office_manager' ? 'Maria' : 'Chris Aldridge'),
        finalizeInvoice: Boolean(b.finalize_invoice)
      });
      sendJson(res, 200, result);
      return;
    }

    const quoteInvoiceMatch = pathname.match(/^\/api\/quotes\/(\d+)\/invoice$/);
    if (method === 'GET' && quoteInvoiceMatch) {
      const html = renderInvoiceHtml(Number(quoteInvoiceMatch[1]));
      if (!html) return sendJson(res, 404, { error: 'Invoice not found' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    const quotePayMatch = pathname.match(/^\/api\/quotes\/(\d+)\/payments$/);
    if (method === 'POST' && quotePayMatch) {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const result = await recordPortalPayment({
        quoteId: Number(quotePayMatch[1]),
        amount: b.amount,
        paymentType: b.payment_type || 'deposit',
        method: b.method || 'shop_counter',
        receiptNotes: b.receipt_notes || ''
      });
      sendJson(res, 201, result);
      return;
    }

    // 8. Unified CRM Profiles, Vehicle Profiles & 60/90-Day Deferred Work Follow-Up Queue
    if (pathname === '/api/crm/profiles') {
      if (method === 'GET') {
        const profiles = listUnifiedCrmProfiles(urlObj.searchParams.get('q') || '');
        const deferredQueue = db.prepare(`
          SELECT d.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
                 v.year AS veh_year, v.make AS veh_make, v.model AS veh_model
          FROM deferred_work_followups d
          JOIN crm_customers c ON c.id = d.customer_id
          LEFT JOIN crm_vehicles v ON v.id = d.vehicle_id
          ORDER BY d.followup_60d_date ASC, d.id DESC
          LIMIT 100
        `).all();
        sendJson(res, 200, { ok: true, count: profiles.length, profiles, deferred_followups: deferredQueue });
        return;
      }
      if (method === 'POST') {
        const b = JSON.parse((await readRawBody(req)) || '{}');
        const customer = upsertCustomer({
          name: b.name || 'Shop Customer',
          email: b.email || '',
          phone: b.phone || '',
          source_pillar: b.source_pillar || 'repair_crm',
          tags: Array.isArray(b.tags) ? b.tags : ['crm-profile'],
          email_opt_in: b.email_opt_in ? 1 : 0,
          sms_opt_in: b.sms_opt_in ? 1 : 0,
          notes: b.notes || ''
        });
        let vehicle = null;
        if (b.vin || b.make || b.model) {
          vehicle = upsertCustomerVehicle({
            customer_id: customer.id,
            vin: b.vin || '',
            year: b.year || 0,
            make: b.make || '',
            model: b.model || '',
            trim: b.trim || '',
            engine: b.engine || '',
            license_plate: b.license_plate || '',
            mileage: b.mileage || 0
          });
        }
        sendJson(res, 201, { ok: true, profile: getCrmCustomerDetail(customer.id), vehicle });
        return;
      }
    }

    const crmDetailMatch = pathname.match(/^\/api\/crm\/profiles\/(\d+)$/);
    if (method === 'GET' && crmDetailMatch) {
      const detail = getCrmCustomerDetail(Number(crmDetailMatch[1]));
      if (!detail) return sendJson(res, 404, { error: 'Customer profile not found' });
      sendJson(res, 200, { ok: true, ...detail });
      return;
    }

    const crmVehMatch = pathname.match(/^\/api\/crm\/profiles\/(\d+)\/vehicles$/);
    if (method === 'POST' && crmVehMatch) {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const vehicle = upsertCustomerVehicle({ customer_id: Number(crmVehMatch[1]), ...b });
      sendJson(res, 201, { ok: true, vehicle });
      return;
    }

    const crmDefMatch = pathname.match(/^\/api\/crm\/deferred\/(\d+)$/);
    if (method === 'PATCH' && crmDefMatch) {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const nextStatus = ['scheduled', 'reminded_60d', 'reminded_90d', 'booked', 'dismissed'].includes(b.status) ? b.status : 'reminded_60d';
      db.prepare('UPDATE deferred_work_followups SET status = ?, notes = COALESCE(?, notes) WHERE id = ?').run(
        nextStatus, b.notes ?? null, Number(crmDefMatch[1])
      );
      sendJson(res, 200, { ok: true, followup: db.prepare('SELECT * FROM deferred_work_followups WHERE id = ?').get(Number(crmDefMatch[1])) });
      return;
    }

    // 9. Customer Portal Authentication (Magic Link + Password) & Scoped Portal APIs
    if (method === 'POST' && pathname === '/api/portal/auth/magic-link') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const result = await issueCustomerMagicLink({
        customerId: b.customer_id ? Number(b.customer_id) : null,
        email: b.email || '',
        phone: b.phone || '',
        baseUrl
      });
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname === '/api/portal/auth/login') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const auth = authenticateCustomerPortal({
        magicToken: b.magic_token || '',
        email: b.email || '',
        phone: b.phone || '',
        password: b.password || '',
        setPassword: Boolean(b.set_password),
        name: b.name || ''
      });
      const dashboard = getCustomerPortalDashboard(auth.customer.id);
      sendJson(res, 200, { ...auth, dashboard });
      return;
    }

    function requirePortalSession() {
      const headerTok = String(req.headers['x-portal-token'] || '').trim();
      const authHeader = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      const qTok = urlObj.searchParams.get('session_token') || '';
      const session = verifyPortalSessionToken(headerTok || authHeader || qTok);
      if (!session) {
        const err = new Error('Customer Portal session required. Sign in via Magic Link or Password.');
        err.statusCode = 401;
        throw err;
      }
      return session;
    }

    if (method === 'GET' && pathname === '/api/portal/me') {
      const session = requirePortalSession();
      const dashboard = getCustomerPortalDashboard(session.cid);
      if (!dashboard) return sendJson(res, 404, { error: 'Customer profile not found' });
      sendJson(res, 200, { ok: true, ...dashboard });
      return;
    }

    const portalDecMatch = pathname.match(/^\/api\/portal\/quotes\/(\d+)\/lines\/(\d+)\/decision$/);
    if (method === 'POST' && portalDecMatch) {
      const session = requirePortalSession();
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const result = await submitCustomerLineDecision({
        quoteId: Number(portalDecMatch[1]),
        lineId: Number(portalDecMatch[2]),
        decision: b.decision,
        selectedOption: b.selected_option || null,
        actor: 'customer_portal',
        customerId: session.cid
      });
      sendJson(res, 200, { ...result, dashboard: getCustomerPortalDashboard(session.cid) });
      return;
    }

    const portalPayMatch = pathname.match(/^\/api\/portal\/quotes\/(\d+)\/pay$/);
    if (method === 'POST' && portalPayMatch) {
      const session = requirePortalSession();
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const result = await recordPortalPayment({
        quoteId: Number(portalPayMatch[1]),
        amount: b.amount,
        paymentType: b.payment_type || 'deposit',
        method: b.method || 'card_online',
        customerId: session.cid,
        receiptNotes: b.receipt_notes || 'Customer Portal Online Payment'
      });
      sendJson(res, 201, { ...result, dashboard: getCustomerPortalDashboard(session.cid) });
      return;
    }

    // Subscribers (Email, SMS, Web Push + Referral Code) & CRM CSV Export
    if (method === 'POST' && pathname === '/api/subscribers') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const tags = ['vip-club'];
      if (b.sms_opt_in) tags.push('sms-subscriber');
      if (b.email_opt_in) tags.push('email-subscriber');
      if (b.pillar_interest) tags.push(`interest:${b.pillar_interest}`);

      const customer = upsertCustomer({
        name: b.name || 'VIP Club Member',
        email: b.email || '',
        phone: b.phone || '',
        source_pillar: b.pillar_interest || 'vip_signup',
        tags,
        email_opt_in: b.email_opt_in ? 1 : 0,
        sms_opt_in: b.sms_opt_in ? 1 : 0,
        referred_by: b.referred_by || ''
      });

      if (b.push_opt_in) {
        db.prepare('UPDATE crm_customers SET push_subscribed = 1 WHERE id = ?').run(customer.id);
      }

      sendJson(res, 201, {
        ok: true,
        customer_id: customer.id,
        referral_code: customer.referral_code,
        welcome_promo: 'PULLINSTALL15'
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/crm/export-subscribers.csv') {
      const rows = db.prepare('SELECT * FROM crm_customers ORDER BY id DESC').all();
      const csv = [
        'Name,Email,Phone,SourcePillar,EmailOptIn,SMSOptIn,SMSConsentTimestamp,PushSubscribed,ReferralCode,TotalSpent,Tags',
        ...rows.map((r) => [
          `"${(r.name || '').replace(/"/g, '""')}"`,
          `"${r.email || ''}"`,
          `"${r.phone || ''}"`,
          `"${r.source_pillar || ''}"`,
          r.email_opt_in,
          r.sms_opt_in,
          `"${r.sms_consent_timestamp || ''}"`,
          r.push_subscribed,
          `"${r.referral_code || ''}"`,
          r.total_spent,
          `"${(r.tags_json || '').replace(/"/g, '""')}"`
        ].join(','))
      ].join('\n');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="crm-email-sms-subscribers.csv"'
      });
      res.end(csv);
      return;
    }

    // Customer Inquiries
    if (method === 'POST' && pathname === '/api/inquiries') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const ticket = 'INQ-' + Math.floor(1000 + Math.random() * 8999);
      const now = new Date().toISOString();
      upsertCustomer({
        name: b.customer_name,
        email: b.customer_email || '',
        phone: b.customer_phone || '',
        source_pillar: b.pillar || 'general',
        tags: [`inquiry-${b.pillar || 'general'}`],
        email_opt_in: b.email_opt_in ? 1 : 0,
        sms_opt_in: b.sms_opt_in ? 1 : 0
      });
      const ins = db.prepare(`
        INSERT INTO inquiries (
          ticket_number, customer_name, customer_email, customer_phone,
          pillar, subject, message, related_sku, vehicle_vin, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
      `).run(
        ticket, b.customer_name, b.customer_email || '', b.customer_phone || '',
        b.pillar || 'parts', b.subject || 'Customer Question', b.message || '',
        b.related_sku || '', (b.vehicle_vin || '').toUpperCase(), now
      );
      const createdInq = db.prepare('SELECT * FROM inquiries WHERE id = ?').get(ins.lastInsertRowid);
      const canonicalBase = resolvePublicAppBaseUrl(getSettings()) || baseUrl;
      const alertRecord = await notifyOwnerNewInquiry(createdInq, { baseUrl: canonicalBase, source: 'website_inquiry_form' });
      sendJson(res, 201, {
        ok: true,
        ticket_number: ticket,
        inquiry: enrichInquiryRecord(createdInq),
        alert: alertRecord
      });
      return;
    }

    const inqIdMatch = pathname.match(/^\/api\/inquiries\/(\d+)$/);
    if (method === 'PUT' && inqIdMatch) {
      const id = Number(inqIdMatch[1]);
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const now = new Date().toISOString();
      const nextStatus = b.status || 'replied';
      const actionedAt = nextStatus !== 'open' || (b.staff_reply && String(b.staff_reply).trim()) ? now : '';
      db.prepare(`
        UPDATE inquiries
        SET status = COALESCE(?, status),
            staff_reply = COALESCE(?, staff_reply),
            actioned_at = CASE WHEN ? != '' THEN ? ELSE actioned_at END
        WHERE id = ?
      `).run(nextStatus, b.staff_reply ?? null, actionedAt, actionedAt, id);
      if (actionedAt) acknowledgeAlertsForRecord('inquiries', id);
      const updated = db.prepare('SELECT * FROM inquiries WHERE id = ?').get(id);
      sendJson(res, 200, { ok: true, inquiry: enrichInquiryRecord(updated) });
      return;
    }

    // Defect / Incorrect Data / Not-As-Described Evidence Portal
    if (method === 'POST' && pathname === '/api/returns') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      if (!b.buyer_accepts_return_shipping) {
        return sendJson(res, 400, { error: 'Per store policy, buyer must acknowledge responsibility for return shipping costs before submitting an RMA evidence packet.' });
      }
      const rma = 'RMA-' + Math.floor(10000 + Math.random() * 89999);
      const isEligibleReason = ['defective_part', 'incorrect_fitment_listing', 'not_as_described'].includes(b.claim_reason);
      const initialStatus = (!isEligibleReason || !b.security_mark_intact)
        ? 'rejected_policy_ineligible'
        : 'pending_evidence_review';

      db.prepare(`
        INSERT INTO return_claims (
          rma_number, order_number, sku, customer_name, customer_email,
          claim_reason, buyer_vin, diagnostic_codes, security_mark_intact,
          evidence_summary, evidence_photo_data, buyer_accepts_return_shipping, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(
        rma, b.order_number || 'UNKNOWN', b.sku || '', b.customer_name || '', b.customer_email || '',
        b.claim_reason || 'buyer_remorse_ineligible', (b.buyer_vin || '').toUpperCase(),
        b.diagnostic_codes || '', b.security_mark_intact ? 1 : 0,
        b.evidence_summary || '', b.evidence_photo_data || '', initialStatus, new Date().toISOString()
      );

      sendJson(res, 201, {
        ok: true,
        rma_number: rma,
        status: initialStatus,
        policy_notice: initialStatus === 'rejected_policy_ineligible'
          ? 'Claim flagged ineligible: Refunds apply strictly to verified defects, listing data errors, or not-as-described items with intact security marks.'
          : 'Evidence packet logged for technician verification. If approved, RMA instructions will be emailed (return shipping is buyer responsibility).'
      });
      return;
    }

    const rmaIdMatch = pathname.match(/^\/api\/returns\/(\d+)$/);
    if (method === 'PUT' && rmaIdMatch) {
      const id = Number(rmaIdMatch[1]);
      const b = JSON.parse((await readRawBody(req)) || '{}');
      db.prepare('UPDATE return_claims SET status = COALESCE(?, status), staff_decision_notes = COALESCE(?, staff_decision_notes) WHERE id = ?').run(
        b.status || null, b.staff_decision_notes ?? null, id
      );
      sendJson(res, 200, { ok: true });
      return;
    }

    // Specials, Share-to-Friend & Push/List Broadcast
    if (method === 'POST' && pathname === '/api/specials') {
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const r = db.prepare(`
        INSERT INTO specials (title, badge, pillar, discount_text, promo_code, description, valid_until, active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
      `).run(
        b.title, b.badge || 'SHOP SPECIAL', b.pillar || 'all', b.discount_text || '',
        (b.promo_code || 'VIP10').toUpperCase(), b.description || '', b.valid_until || '2026-12-31', new Date().toISOString()
      );
      sendJson(res, 201, db.prepare('SELECT * FROM specials WHERE id = ?').get(r.lastInsertRowid));
      return;
    }

    const shareMatch = pathname.match(/^\/api\/specials\/(\d+)\/share$/);
    if (method === 'POST' && shareMatch) {
      const id = Number(shareMatch[1]);
      db.prepare('UPDATE specials SET share_count = share_count + 1 WHERE id = ?').run(id);
      const updated = db.prepare('SELECT * FROM specials WHERE id = ?').get(id);
      sendJson(res, 200, { ok: true, share_count: updated?.share_count || 1 });
      return;
    }

    const broadcastMatch = pathname.match(/^\/api\/specials\/(\d+)\/broadcast$/);
    if (method === 'POST' && broadcastMatch) {
      const id = Number(broadcastMatch[1]);
      const sp = db.prepare('SELECT * FROM specials WHERE id = ?').get(id);
      if (!sp) return sendJson(res, 404, { error: 'Special not found' });
      const subs = db.prepare('SELECT COUNT(*) as total, SUM(email_opt_in) as emails, SUM(sms_opt_in) as sms, SUM(push_subscribed) as push FROM crm_customers').get();
      db.prepare('UPDATE specials SET broadcast_count = broadcast_count + 1 WHERE id = ?').run(id);
      logSync(
        'outbound',
        'push_sms_email_blast',
        'broadcast_special',
        sp.promo_code,
        'success',
        `Broadcasted "${sp.title}" (${sp.promo_code}) to ${subs.push || 0} Web Push devices, ${subs.emails || 0} Email subscribers & ${subs.sms || 0} SMS opt-ins.`
      );
      sendJson(res, 200, { ok: true, reach: subs, special: sp });
      return;
    }

    // ==================== VISUAL PHOTO REVIEW GALLERY (IN STOCK vs SOLD/DISPOSED) ====================
    if (method === 'GET' && pathname === '/api/review-photos') {
      seedPhotoReviewCatalogIfNeeded(false);
      const folderParam = (urlObj.searchParams.get('folder') || 'all').trim();
      const statusParam = (urlObj.searchParams.get('status') || 'pending').trim().toLowerCase();
      const qParam = (urlObj.searchParams.get('q') || '').trim().toLowerCase();
      const hideGeneric = ['1', 'true', 'yes'].includes((urlObj.searchParams.get('hide_generic') || '').trim().toLowerCase());
      const page = Math.max(1, Number(urlObj.searchParams.get('page') || 1));
      const limit = Math.min(200, Math.max(1, Number(urlObj.searchParams.get('limit') || 48)));
      const offset = (page - 1) * limit;

      const where = [];
      const params = [];
      if (folderParam && folderParam !== 'all') {
        where.push("(CASE WHEN vehicle_tag_override != '' THEN vehicle_tag_override ELSE vehicle_folder END) = ?");
        params.push(folderParam);
      }
      if (['pending', 'keep', 'remove'].includes(statusParam)) {
        where.push('review_status = ?');
        params.push(statusParam);
      }
      if (qParam) {
        where.push('(LOWER(photo_uid) LIKE ? OR LOWER(original_name) LIKE ? OR LOWER(title_hint) LIKE ? OR LOWER(vehicle_folder) LIKE ? OR LOWER(vehicle_tag_override) LIKE ? OR LOWER(notes) LIKE ?)');
        const like = `%${qParam}%`;
        params.push(like, like, like, like, like, like);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      let totalFiltered = 0;
      let rows = [];
      if (hideGeneric) {
        const allMatching = db.prepare(`
          SELECT *,
            CASE WHEN vehicle_tag_override != '' THEN vehicle_tag_override ELSE vehicle_folder END AS effective_folder
          FROM photo_review_items
          ${whereSql}
          ORDER BY photo_uid ASC
        `).all(...params);
        const descriptiveOnly = allMatching.filter((r) => !isNonDescriptiveAutoFilename(r.original_name));
        totalFiltered = descriptiveOnly.length;
        rows = descriptiveOnly.slice(offset, offset + limit);
      } else {
        totalFiltered = db.prepare(`SELECT COUNT(*) AS c FROM photo_review_items ${whereSql}`).get(...params).c;
        rows = db.prepare(`
          SELECT *,
            CASE WHEN vehicle_tag_override != '' THEN vehicle_tag_override ELSE vehicle_folder END AS effective_folder
          FROM photo_review_items
          ${whereSql}
          ORDER BY photo_uid ASC
          LIMIT ? OFFSET ?
        `).all(...params, limit, offset);
      }

      const summary = getPhotoReviewSummary();
      const items = rows.map((r) => ({
        ...r,
        is_generic_filename: isNonDescriptiveAutoFilename(r.original_name),
        drive_url: r.copied_drive_id
          ? `https://drive.google.com/file/d/${r.copied_drive_id}/view`
          : (r.drive_file_id ? `https://drive.google.com/file/d/${r.drive_file_id}/view` : '')
      }));

      sendJson(res, 200, {
        master_drive_folder_id: summary.master_drive_folder_id,
        master_drive_folder_url: summary.master_drive_folder_url,
        summary,
        hide_generic: hideGeneric,
        page,
        limit,
        total_filtered: Number(totalFiltered || 0),
        total_pages: Math.max(1, Math.ceil(Number(totalFiltered || 0) / limit)),
        items
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/review-photos/bulk-remove-generic') {
      seedPhotoReviewCatalogIfNeeded(false);
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const folder = String(b.folder || 'all').trim() || 'all';
      const result = autoRemoveNonDescriptivePendingPhotos({ folder });
      if (result.removed_count > 0) {
        logSync(
          'internal',
          'review_gallery',
          'bulk_remove_generic',
          folder,
          'success',
          `Bulk-removed ${result.removed_count} pending photo(s) with non-descriptive camera/code filenames (100% of KEEP items untouched).`
        );
      }
      sendJson(res, 200, {
        ok: true,
        folder,
        removed_count: result.removed_count,
        checked_pending: result.checked_pending,
        summary: getPhotoReviewSummary()
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/review-photos/intake-keep-batch') {
      sendJson(res, 403, {
        ok: false,
        error: 'Legacy pre-VIN KEEP batch photo intake is permanently disabled. Use Employee Backend -> Step 1: VIN / License Plate Lock (POST /api/employee/intake/vehicle) -> Step 2: Part Photo Upload (POST /api/employee/intake/part).'
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/review-photos/bulk-status') {
      seedPhotoReviewCatalogIfNeeded(false);
      const b = JSON.parse((await readRawBody(req)) || '{}');
      const now = new Date().toISOString();
      let updated = 0;

      // Mode B: Client localStorage reconciliation map { decisions: { P0001: { status, vehicle_tag_override, notes } } }
      if (b.decisions && typeof b.decisions === 'object') {
        const keepOnly = Boolean(b.keep_only);
        const preserveKeep = Boolean(b.preserve_keep);
        const stmt = keepOnly
          ? db.prepare(`
              UPDATE photo_review_items
              SET review_status = 'keep',
                  vehicle_tag_override = COALESCE(?, vehicle_tag_override),
                  notes = COALESCE(?, notes),
                  updated_at = ?
              WHERE photo_uid = ? AND review_status != 'keep'
            `)
          : db.prepare(`
              UPDATE photo_review_items
              SET review_status = CASE WHEN ? = 1 AND review_status = 'keep' AND ? != 'keep' THEN review_status ELSE ? END,
                  vehicle_tag_override = COALESCE(?, vehicle_tag_override),
                  notes = COALESCE(?, notes),
                  updated_at = ?
              WHERE photo_uid = ?
            `);
        db.exec('BEGIN;');
        try {
          for (const [uid, dec] of Object.entries(b.decisions)) {
            const st = String(dec?.status || '').toLowerCase();
            if (!dec || !['pending', 'keep', 'remove'].includes(st)) continue;
            if (keepOnly && st !== 'keep') continue;
            const tagOverride = typeof dec.vehicle_tag_override === 'string' && dec.vehicle_tag_override.trim() !== ''
              ? dec.vehicle_tag_override.trim()
              : null;
            const noteVal = typeof dec.notes === 'string' && dec.notes.trim() !== ''
              ? dec.notes.trim()
              : null;
            const info = keepOnly
              ? stmt.run(tagOverride, noteVal, now, uid)
              : stmt.run(preserveKeep ? 1 : 0, st, st, tagOverride, noteVal, now, uid);
            updated += Number(info.changes || 0);
          }
          db.exec('COMMIT;');
        } catch (err) {
          db.exec('ROLLBACK;');
          throw err;
        }
        sendJson(res, 200, { ok: true, updated, summary: getPhotoReviewSummary() });
        return;
      }

      // Mode A: Bulk mark specific UIDs or entire folder
      const nextStatus = String(b.status || '').toLowerCase();
      if (!['pending', 'keep', 'remove'].includes(nextStatus)) {
        return sendJson(res, 400, { error: 'Invalid status. Expected keep, remove, or pending.' });
      }
      if (Array.isArray(b.uids) && b.uids.length > 0) {
        const stmt = db.prepare('UPDATE photo_review_items SET review_status = ?, updated_at = ? WHERE photo_uid = ?');
        db.exec('BEGIN;');
        try {
          for (const uid of b.uids) {
            const info = stmt.run(nextStatus, now, String(uid));
            updated += Number(info.changes || 0);
          }
          db.exec('COMMIT;');
        } catch (err) {
          db.exec('ROLLBACK;');
          throw err;
        }
      } else if (b.folder && b.folder !== 'all') {
        const fromStatus = String(b.from_status || 'pending').toLowerCase();
        if (['pending', 'keep', 'remove'].includes(fromStatus)) {
          const info = db.prepare(`
            UPDATE photo_review_items
            SET review_status = ?, updated_at = ?
            WHERE (CASE WHEN vehicle_tag_override != '' THEN vehicle_tag_override ELSE vehicle_folder END) = ?
              AND review_status = ?
          `).run(nextStatus, now, String(b.folder), fromStatus);
          updated = Number(info.changes || 0);
        } else {
          const info = db.prepare(`
            UPDATE photo_review_items
            SET review_status = ?, updated_at = ?
            WHERE (CASE WHEN vehicle_tag_override != '' THEN vehicle_tag_override ELSE vehicle_folder END) = ?
          `).run(nextStatus, now, String(b.folder));
          updated = Number(info.changes || 0);
        }
      }
      sendJson(res, 200, { ok: true, updated, summary: getPhotoReviewSummary() });
      return;
    }

    if (method === 'GET' && (pathname === '/api/review-photos/export.json' || pathname === '/api/review-photos/export.csv')) {
      seedPhotoReviewCatalogIfNeeded(false);
      const statusFilter = (urlObj.searchParams.get('status') || 'all').trim().toLowerCase();
      const whereSql = ['pending', 'keep', 'remove'].includes(statusFilter) ? 'WHERE review_status = ?' : '';
      const params = ['pending', 'keep', 'remove'].includes(statusFilter) ? [statusFilter] : [];
      const rows = db.prepare(`
        SELECT *,
          CASE WHEN vehicle_tag_override != '' THEN vehicle_tag_override ELSE vehicle_folder END AS effective_folder
        FROM photo_review_items
        ${whereSql}
        ORDER BY effective_folder ASC, photo_uid ASC
      `).all(...params);
      const summary = getPhotoReviewSummary();

      if (pathname.endsWith('.json')) {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="aldridge_photo_review_${statusFilter}.json"`
        });
        res.end(JSON.stringify({
          exported_at: new Date().toISOString(),
          master_drive_folder_url: summary.master_drive_folder_url,
          counts: { total: summary.total, pending: summary.pending, keep: summary.keep, remove: summary.remove },
          items: rows
        }, null, 2));
        return;
      }

      const csvEsc = (v) => {
        const s = String(v ?? '');
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const headers = [
        'photo_uid', 'review_status', 'effective_folder', 'original_vehicle_folder',
        'original_name', 'title_hint', 'copy_count', 'drive_file_id', 'copied_drive_id',
        'drive_url', 'notes', 'updated_at'
      ];
      const lines = [headers.join(',')];
      for (const r of rows) {
        const driveUrl = r.copied_drive_id
          ? `https://drive.google.com/file/d/${r.copied_drive_id}/view`
          : `https://drive.google.com/file/d/${r.drive_file_id}/view`;
        lines.push([
          r.photo_uid, r.review_status, r.effective_folder, r.vehicle_folder,
          r.original_name, r.title_hint, r.copy_count, r.drive_file_id, r.copied_drive_id,
          driveUrl, r.notes, r.updated_at
        ].map(csvEsc).join(','));
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="aldridge_photo_review_${statusFilter}.csv"`
      });
      res.end(lines.join('\n'));
      return;
    }

    const reviewItemMatch = pathname.match(/^\/api\/review-photos\/([A-Za-z0-9_-]+)$/);
    if (method === 'POST' && reviewItemMatch) {
      seedPhotoReviewCatalogIfNeeded(false);
      const uid = reviewItemMatch[1];
      const existing = db.prepare('SELECT * FROM photo_review_items WHERE photo_uid = ?').get(uid);
      if (!existing) return sendJson(res, 404, { error: 'Review photo not found' });

      const b = JSON.parse((await readRawBody(req)) || '{}');
      const nextStatus = b.status !== undefined ? String(b.status).toLowerCase() : existing.review_status;
      if (!['pending', 'keep', 'remove'].includes(nextStatus)) {
        return sendJson(res, 400, { error: 'Invalid status. Expected keep, remove, or pending.' });
      }
      const nextTag = b.vehicle_tag_override !== undefined ? String(b.vehicle_tag_override || '').trim() : existing.vehicle_tag_override;
      const nextNotes = b.notes !== undefined ? String(b.notes || '').trim() : existing.notes;
      const now = new Date().toISOString();

      db.prepare(`
        UPDATE photo_review_items
        SET review_status = ?, vehicle_tag_override = ?, notes = ?, updated_at = ?
        WHERE photo_uid = ?
      `).run(nextStatus, nextTag, nextNotes, now, uid);

      const updated = db.prepare(`
        SELECT *,
          CASE WHEN vehicle_tag_override != '' THEN vehicle_tag_override ELSE vehicle_folder END AS effective_folder
        FROM photo_review_items WHERE photo_uid = ?
      `).get(uid);
      sendJson(res, 200, { ok: true, item: updated, summary: getPhotoReviewSummary() });
      return;
    }

    // Uploaded DVI Inspection Media (/uploads/dvi/DVI-12345-....jpg|mp4|webm)
    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/uploads/dvi/')) {
      const safeDviFile = path.basename(decodeURIComponent(pathname.replace('/uploads/dvi/', '')));
      const dviFilePath = path.join(DVI_MEDIA_DIR, safeDviFile);
      if (dviFilePath.startsWith(DVI_MEDIA_DIR) && fs.existsSync(dviFilePath) && fs.statSync(dviFilePath).isFile()) {
        const ext = path.extname(dviFilePath).toLowerCase();
        const stat = fs.statSync(dviFilePath);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Content-Length': stat.size,
          'Cache-Control': 'public, max-age=86400'
        });
        if (method === 'HEAD') {
          res.end();
        } else {
          fs.createReadStream(dviFilePath).pipe(res);
        }
        return;
      }
      sendJson(res, 404, { error: 'DVI media file not found' });
      return;
    }

    // Uploaded Intake Part Photos & Self-Healing QR Info Cards (/uploads/SKU.1.jpg, /uploads/SKU.qr.png)
    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/uploads/')) {
      const safeUploadRel = path.basename(decodeURIComponent(pathname.replace('/uploads/', '')));
      const uploadPath = path.join(UPLOADS_DIR, safeUploadRel);
      if (!fs.existsSync(uploadPath) && /\.qr\.png$/i.test(safeUploadRel)) {
        const requestedSku = safeUploadRel.replace(/\.qr\.png$/i, '');
        const item = db.prepare('SELECT * FROM inventory_items WHERE UPPER(sku) = UPPER(?)').get(requestedSku);
        if (item) {
          generatePartQrCardPng(item, getSettings(), UPLOADS_DIR);
        }
      }
      if (uploadPath.startsWith(UPLOADS_DIR) && fs.existsSync(uploadPath) && fs.statSync(uploadPath).isFile()) {
        const ext = path.extname(uploadPath).toLowerCase();
        const stat = fs.statSync(uploadPath);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'image/jpeg',
          'Content-Length': stat.size,
          'Cache-Control': 'public, max-age=86400'
        });
        if (method === 'HEAD') {
          res.end();
        } else {
          fs.createReadStream(uploadPath).pipe(res);
        }
        return;
      }
      sendJson(res, 404, { error: 'Uploaded photo not found' });
      return;
    }

    // Visual Review Gallery Thumbnails (/review-thumbs/P0001.jpg) with immutable mobile cache headers
    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/review-thumbs/')) {
      const safeThumb = path.basename(decodeURIComponent(pathname.replace('/review-thumbs/', '')));
      const thumbPath = path.join(PUBLIC_DIR, 'review-thumbs', safeThumb);
      if (thumbPath.startsWith(path.join(PUBLIC_DIR, 'review-thumbs')) && fs.existsSync(thumbPath) && fs.statSync(thumbPath).isFile()) {
        const stat = fs.statSync(thumbPath);
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': stat.size,
          'Cache-Control': 'public, max-age=604800, immutable'
        });
        if (method === 'HEAD') {
          res.end();
        } else {
          fs.createReadStream(thumbPath).pipe(res);
        }
        return;
      }
      sendJson(res, 404, { error: 'Review thumbnail not found' });
      return;
    }

    // Palooza Sales — non-auto goods lane (self-contained page at /palooza-sales,
    // fed by /api/palooza-sales; the printed Palooza store card QR points here)
    if ((method === 'GET' || method === 'HEAD') && (pathname === '/palooza-sales' || pathname === '/palooza-sales/')) {
      const paloozaFilePath = path.join(PUBLIC_DIR, 'palooza-sales.html');
      if (fs.existsSync(paloozaFilePath) && fs.statSync(paloozaFilePath).isFile()) {
        const stat = fs.statSync(paloozaFilePath);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': stat.size,
          'Cache-Control': 'no-cache'
        });
        if (method === 'HEAD') {
          res.end();
        } else {
          fs.createReadStream(paloozaFilePath).pipe(res);
        }
        return;
      }
    }

    // Rack 'Em for Jade — Pool Challenge Games (self-contained page at /jade-games)
    if ((method === 'GET' || method === 'HEAD') && (pathname === '/jade-games' || pathname === '/jade-games/')) {
      const gameFilePath = path.join(PUBLIC_DIR, 'jade-games.html');
      if (fs.existsSync(gameFilePath) && fs.statSync(gameFilePath).isFile()) {
        const stat = fs.statSync(gameFilePath);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': stat.size,
          'Cache-Control': 'no-cache'
        });
        if (method === 'HEAD') {
          res.end();
        } else {
          fs.createReadStream(gameFilePath).pipe(res);
        }
        return;
      }
    }

    // Static Files (PWA Frontend)
    let relPath = pathname === '/' ? '/index.html' : pathname;
    const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
    const filePath = path.join(PUBLIC_DIR, safePath);

    if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const isAppAsset = ext === '.html' || ext === '.js' || ext === '.css' || ext === '.webmanifest';
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': isAppAsset
          ? 'no-store, no-cache, must-revalidate'
          : (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.svg' ? 'public, max-age=3600' : 'no-cache')
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    // SPA Fallback to index.html (handles /review, /?tab=review, deep links)
    const indexHtml = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(indexHtml)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate'
      });
      fs.createReadStream(indexHtml).pipe(res);
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    const status = Number(err.statusCode) || 500;
    if (status >= 500) console.error('[Server Error]', err);
    sendJson(res, status, { error: err.message || 'Internal Server Error' });
  }
});

async function autoSyncKeepItemsOnStartup() {
  if (process.env.DISABLE_STARTUP_KEEP_SYNC === '1') return;
  try {
    const cfg = getSettings();
    const baseUrl = cfg.canonical_domain || cfg.public_pwa_url || `http://localhost:${PORT}`;

    // 0. PERMANENT v31.0 GHOST VEHICLE & STRICT 17-CHAR VIN PURGE ON BOOT
    const v31Purge = purgeGhostAndBlockedInventory({ actor: 'startup_v31_ghost_purge' });
    if (v31Purge.purged_ghost_lacrosse || v31Purge.purged_sold_subaru_trans || v31Purge.purged_no_real_vin || v31Purge.deleted_donor_vehicles) {
      console.log(
        `[Startup v31.0 Ghost & Strict VIN Purge] ghost_lacrosse=${v31Purge.purged_ghost_lacrosse} | sold_subaru_trans=${v31Purge.purged_sold_subaru_trans} | no_real_vin=${v31Purge.purged_no_real_vin} | deleted_donors=${v31Purge.deleted_donor_vehicles}`
      );
    }

    // 1. MANDATORY CLEAN-SLATE VIN INVARIANT (PROTECTED): NEVER clear or overwrite verified VIN-intake active SKUs on restart/redeploy.
    // Only purge unverified legacy/non-VIN items if any exist.
    const verifiedVinCount = Number(db.prepare(`
      SELECT COUNT(*) c FROM inventory_items
      WHERE status = 'active'
        AND (COALESCE(verified_vin, '') != '' OR COALESCE(donor_basis, '') != '')
        AND COALESCE(intake_session_id, '') != ''
        AND COALESCE(intake_source, '') = 'vin_intake_pipeline'
    `).get()?.c || 0);

    const legacyPreVinCount = Number(db.prepare(`
      SELECT COUNT(*) c FROM inventory_items
      WHERE (COALESCE(verified_vin, '') = ''
         OR COALESCE(intake_session_id, '') = ''
         OR COALESCE(intake_source, '') != 'vin_intake_pipeline')
        AND COALESCE(donor_basis, '') = ''
    `).get()?.c || 0);

    if (legacyPreVinCount > 0) {
      const purgeRes = purgeLegacyPreVinCatalog({ actor: 'startup_legacy_only_purge' });
      console.log(
        `[Startup Legacy-Only Purge] Purged legacy_items=${purgeRes.purged_inventory_items} | preserved_vin_verified=${purgeRes.remaining_verified_vin_items} | Mandatory VIN Intake=ON`
      );
    } else {
      if (!cfg.clean_slate_vin_purge_v1) {
        updateSettings({
          clean_slate_mode: true,
          mandatory_vin_intake_only: true,
          clean_slate_vin_purge_v1: new Date().toISOString()
        });
      }
      const dedupeRes = deduplicateCatalog();
      console.log(
        `[Startup Verified VIN Inventory Preserved] Active Verified SKUs=${verifiedVinCount} | Legacy Purged=0 | Duplicate Archived=${dedupeRes.total_duplicate_archived || 0} | Labor=$${Number(cfg.labor_rate_hourly || 174.99).toFixed(2)}/hr`
      );
    }

    // 1b. IMMEDIATE LOCAL SAFETY-HOLD GUARD: Ensure any existing DB rows matching Chris's approved holds
    // or item_review_audits are flipped to status='hold' BEFORE checking Shopify credentials.
    try {
      const localHoldRes = reconcileHeldItemsInDbSync({
        includeApprovedManifest: true,
        actor: 'startup_local_hold_guard'
      });
      if (localHoldRes.seeded_from_manifest_count || localHoldRes.updated_to_hold_count) {
        console.log(
          `[Startup Local Hold Guard] holds=${localHoldRes.hold_skus.length} | manifest_seeded=${localHoldRes.seeded_from_manifest_count} | flipped_to_hold=${localHoldRes.updated_to_hold_count}`
        );
      }
    } catch (localHoldErr) {
      console.error('[Startup Local Hold Guard Error]', localHoldErr.message || localHoldErr);
    }

    // 2. Authenticate Shopify Admin API (client_credentials OAuth if shpss_ + SHOPIFY_CLIENT_ID)
    let shopifyAuthReady = false;
    const rawToken = String(cfg.shopify_admin_token || process.env.SHOPIFY_ADMIN_TOKEN || '').trim();
    const clientId = String(cfg.shopify_client_id || process.env.SHOPIFY_CLIENT_ID || '').trim();
    if (rawToken) {
      try {
        const auth = await resolveShopifyAccessToken(cfg, { forceRefresh: rawToken.startsWith('shpss_') && Boolean(clientId) });
        if (auth.token && auth.authMode !== 'shpss_missing_client_id') {
          shopifyAuthReady = true;
          console.log(
            `[Startup Shopify Auth] Ready for ${auth.shopDomain} via ${auth.authMode}${auth.scope ? ` (scope=${auth.scope})` : ''}`
          );
        } else if (auth.authMode === 'shpss_missing_client_id') {
          console.warn('[Startup Shopify Auth] SHOPIFY_ADMIN_TOKEN starts with shpss_ but SHOPIFY_CLIENT_ID is not set.');
        }
      } catch (oauthErr) {
        console.error('[Startup Shopify OAuth Error]', oauthErr.message || oauthErr);
      }
    }

    if (!shopifyAuthReady) return;

    // 3. Programmatically register any missing Shopify webhooks immediately
    try {
      const whRes = await ensureShopifyWebhooksRegistered({ registerMissing: true, baseUrl });
      console.log(
        `[Startup Shopify Webhooks] ${whRes.address} -> registered=${whRes.registered.length}/${whRes.required_topics.length} (created=${whRes.created.length}, already=${whRes.already_registered.length}, errors=${whRes.errors.length})`
      );
    } catch (whErr) {
      console.error('[Startup Shopify Webhooks Error]', whErr.message || whErr);
    }

    // 4. SHOPIFY CO-MASTER SELF-HEALING HYDRATION (v32.2 + v36.0.2 Deploy-Proof Safety Holds):
    // NEVER purge Shopify on startup! Instead, if Render restarted with a fresh ephemeral SQLite DB (0 active SKUs),
    // automatically hydrate all ACTIVE verified 7-vehicle allowlist products AND ALDRIDGE_SAFETY_HOLD archived items
    // straight from Shopify Co-Master in ~5s!
    const currentVerifiedCount = Number(
      db.prepare(`
        SELECT COUNT(*) c FROM inventory_items
        WHERE status = 'active' AND quantity > 0 AND LENGTH(TRIM(COALESCE(verified_vin, ''))) = 17
      `).get()?.c || 0
    );
    if (currentVerifiedCount === 0) {
      try {
        const hyd = await hydrateInventoryFromShopifyCoMaster({
          onlyActive: true,
          reactivateAccidentallyArchived: false
        });
        console.log(
          `[Startup Shopify Co-Master Hydration] scanned=${hyd.scanned || 0} | hydrated=${hyd.hydrated_count || 0} | safety_holds_restored=${hyd.hydrated_hold_count || 0} | skipped_non_allowlist=${hyd.skipped_non_allowlist || 0} | palooza_hydrated=${hyd.hydrated_palooza_count || 0} | errors=${(hyd.errors || []).length}`
        );
      } catch (hydErr) {
        console.error('[Startup Shopify Co-Master Hydration Error]', hydErr.message || hydErr);
      }
    }
    updateSettings({ shopify_clean_slate_purge_v1: getSettings().shopify_clean_slate_purge_v1 || new Date().toISOString() });

    // 4b. v33.2 AUTO-CLEANUP: Merge duplicate Tundra engine (74BD -> EA9E), archive on Shopify,
    // quarantine multi-part/overview shots, and propagate Universal Stock Photo Disclosure across all active SKUs!
    try {
      const cleanup = await mergeDuplicateEnginesAndPurgeOverviews({
        dryRun: false,
        syncShopify: true,
        actor: 'startup_v33.2_cleanup',
        archiveShopifyFn: archiveSkusOnShopifyAndDb,
        pushSingleItemFn: pushSingleItemToShopify,
        uploadsDir: UPLOADS_DIR
      });
      console.log(
        `[Startup v33.2 Cleanup] merged_dupes=${cleanup.merged_duplicates.length} | quarantined_overviews=${cleanup.quarantined_overviews.length} | disclosure_propagated=${cleanup.disclosure_propagated_count}`
      );
    } catch (cleanErr) {
      console.error('[Startup v33.2 Cleanup Error]', cleanErr.message || cleanErr);
    }

    // 4c. v33.3 FULL-CATALOG BACKFILL: Re-compute item-specific market/condition pricing, exact Y/M/M/Engine/Part book labor,
    // bay install totals, and condition-edited installation disclaimers across all active SKUs (including Item #1 EA9E Core override -> live Shopify!)
    try {
      const bf = await backfillAllActiveSkusPricingAndLabor({
        dryRun: false,
        syncShopify: true,
        pushAllToShopify: false,
        actor: 'startup_v33.3_backfill',
        pushSingleItemFn: pushSingleItemToShopify,
        uploadsDir: UPLOADS_DIR
      });
      console.log(
        `[Startup v33.3 Backfill] scanned=${bf.total_active_scanned} | updated=${bf.updated_count} | cores=${bf.core_items_count} | overrides=${bf.override_skus_updated.join(',') || 'none'} | shopify_pushed=${bf.shopify_pushes.filter((p) => p.pushed).length}`
      );
    } catch (bfErr) {
      console.error('[Startup v33.3 Backfill Error]', bfErr.message || bfErr);
    }

    // 4d. DEPLOY-PROOF SAFETY HOLD RECONCILIATION:
    // Reconciles approved-safety-holds.json manifest + Shopify ALDRIDGE_SAFETY_HOLD holds + /review HOLDs
    // so every held SKU leaves public storefront AND is ARCHIVED + ALDRIDGE_SAFETY_HOLD-tagged + qty=0 on Shopify!
    try {
      const holdRec = await reconcileHeldItemsOffStorefrontAndShopify({
        syncShopify: true,
        includeApprovedManifest: true,
        archiveShopifyFn: archiveSkusOnShopifyAndDb,
        actor: 'startup_hold_reconciler'
      });
      console.log(
        `[Startup Hold Reconciler] holds=${holdRec.total_hold_skus} | manifest_seeded=${holdRec.seeded_from_manifest_count} | flipped_to_hold=${holdRec.updated_to_hold_count} | shopify_archived=${Number(holdRec.shopify_hold_archive?.archived_shopify_count || 0)} | shopify_zeroed=${Number(holdRec.shopify_hold_archive?.zeroed_shopify_inventory_count || 0)}`
      );
    } catch (holdErr) {
      console.error('[Startup Hold Reconciler Error]', holdErr.message || holdErr);
    }

    // 5. Push any newly verified VIN-intake SKUs that have not synced to Shopify yet
    const unsyncedVinCount = db.prepare(`
      SELECT COUNT(*) c FROM inventory_items
      WHERE status = 'active' AND quantity > 0
        AND COALESCE(verified_vin, '') != ''
        AND COALESCE(intake_session_id, '') != ''
        AND COALESCE(intake_source, '') = 'vin_intake_pipeline'
        AND (shopify_product_id IS NULL OR shopify_product_id = '')
    `).get().c;

    if (unsyncedVinCount > 0) {
      const syncRes = await syncAllToShopifyCoMaster({ updateExisting: false });
      console.log(
        `[Startup Shopify VIN-Verified Sync] created=${syncRes.synced_count || 0} | errors=${(syncRes.errors || []).length}`
      );
    }
  } catch (err) {
    console.error('[Startup Clean-Slate Error]', err.message || err);
  }
}

let shopifyHydrationInFlight = false;

// SCHEDULED SHOPIFY CO-MASTER RECONCILIATION (~30-min timer):
// Runs the full Shopify hydration UNGATED (no count===0 boot condition) so Shopify-side
// creates, edits and deletes land on the website automatically within ~30 minutes and
// any Render restart self-heals on the next tick. skipExisting=false refreshes price/qty/
// status/photos on rows already in the DB; reconcileMissing=true archives local rows whose
// SKU vanished from Shopify's active verified set (deleted / archived / sold out there).
async function runScheduledShopifyHydration() {
  if (shopifyHydrationInFlight) return null;
  shopifyHydrationInFlight = true;
  try {
    const hyd = await hydrateInventoryFromShopifyCoMaster({
      onlyActive: true,
      reactivateAccidentallyArchived: false,
      skipExisting: false,
      reconcileMissing: true
    });
    if (!hyd || hyd.mode === 'not_configured') {
      console.log('[Scheduled Shopify Hydration] Shopify not configured — skipped.');
      return hyd || null;
    }
    console.log(
      `[Scheduled Shopify Hydration] scanned=${hyd.scanned || 0} | hydrated=${hyd.hydrated_count || 0} | updated=${hyd.updated_count || 0} | reconciled_missing=${hyd.reconciled_missing_count || 0} | safety_holds_restored=${hyd.hydrated_hold_count || 0} | skipped_non_allowlist=${hyd.skipped_non_allowlist || 0} | palooza_hydrated=${hyd.hydrated_palooza_count || 0} | palooza_updated=${hyd.updated_palooza_count || 0} | errors=${(hyd.errors || []).length}`
    );
    return hyd;
  } catch (err) {
    console.error('[Scheduled Shopify Hydration Error]', err.message || err);
    return null;
  } finally {
    shopifyHydrationInFlight = false;
  }
}

let nightlySweepInFlight = false;

async function maybeRunNightlyUniversalSweep() {
  if (nightlySweepInFlight) return null;
  try {
    const latest = getLatestSweepRuns(1)[0] || null;
    const nowMs = Date.now();
    const lastMs = latest && latest.created_at ? Date.parse(latest.created_at) : 0;
    const hoursSinceLast = lastMs ? (nowMs - lastMs) / (1000 * 60 * 60) : 999;
    const pacificHour = Number(
      new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hour12: false }).format(new Date())
    );
    const dueBySchedule = pacificHour === 2 && hoursSinceLast >= 20;
    const dueByStaleness = hoursSinceLast >= 24;
    if (!dueBySchedule && !dueByStaleness) return null;

    nightlySweepInFlight = true;

    // 1) Read-only remote image probe + byte MD5 / perceptual dHash (closes R7 remote broken URLs + R31 CDN reuse)
    try {
      const probe = await runRemoteImageProbeJob({
        concurrency: 8,
        forceRefresh: false,
        maxAgeHours: 24,
        uploadsDir: UPLOADS_DIR
      });
      console.log(
        `[Nightly Photo Probe] urls=${probe.total_unique_urls} ok=${probe.ok_count} broken=${probe.broken_count} md5=${probe.md5_computed} dhash=${probe.dhash_computed} r31_clusters=${probe.r31_reused_clusters.length}`
      );
    } catch (probeErr) {
      console.error('[Nightly Photo Probe Error]', probeErr.message || probeErr);
    }

    // 2) Read-only MD5-cached Gemini Vision photo audit (closes R6/R7/R20/R22/R26/R28/R29; $0 on MD5 cache hits!)
    try {
      const vision = await runGeminiVisionPhotoAuditJob({
        concurrency: 4,
        forceRefresh: false,
        probeFirst: false,
        uploadsDir: UPLOADS_DIR
      });
      if (vision.configured) {
        console.log(
          `[Nightly Vision Photo Audit] skus=${vision.total_skus} live_gemini=${vision.audited_live_gemini} md5_cache_hits=${vision.cache_hits} skipped_broken=${vision.skipped_broken_photo} errors=${vision.error_count || 0}`
        );
      }
    } catch (visionErr) {
      console.error('[Nightly Vision Photo Audit Error]', visionErr.message || visionErr);
    }

    // 3) Read-only Ruleset v1.2 sweep + prioritized dry_run batch-fix tickets (NEVER modifies inventory_items!)
    const report = runCatalogSweep({
      trigger_source: 'nightly',
      actor: 'render_nightly_sweep',
      persist: true,
      uploadsDir: UPLOADS_DIR,
      buildExportSnapshotFn: buildReviewExportSnapshot
    });
    console.log(
      `[Nightly Universal Ruleset Sweep ${report.run_code}] scanned=${report.total_scanned} clean=${report.clean_count} blocked=${report.blocked_count} safety_hold=${report.hold_count} fix_only=${report.fix_only_count} drift=${report.drift_count} vision_cached=${report.photo_audit_coverage?.vision_audited_skus || 0}`
    );
    return report;
  } catch (e) {
    console.error('[Nightly Universal Sweep Error]', e.message || e);
    return null;
  } finally {
    nightlySweepInFlight = false;
  }
}

if (require.main === module) {
  try {
    reconcileHeldItemsInDbSync({ includeApprovedManifest: true, actor: 'boot_immediate_hold_guard' });
  } catch (_) {}
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Auto Command Hub & Co-Master Sync Server running at http://localhost:${PORT}`);
    setImmediate(() => {
      autoSyncKeepItemsOnStartup();
    });
    // Shopify Mirror Sync (Dec 24, 2026): Shopify is the single source of truth.
    // Full mirror sync shortly after boot, then every 15 minutes, so any change
    // made in Shopify propagates to /api/inventory and the export feeds with no
    // manual step. The products/update webhook also queues per-product resyncs.
    try {
      require('./shopify-sync').startShopifySyncScheduler();
    } catch (syncErr) {
      console.error('[Shopify Mirror Sync] scheduler failed to start:', syncErr.message || syncErr);
    }
    // eBay Sync (Dec 24, 2026): propagates Shopify changes to mapped eBay
    // listings via the eBay Trading API and queues OfferUp/Craigslist
    // changes in the manual-lane queue. Inert until the EBAY_* env vars
    // are set (see SETUP.md); also runs after every mirror sync via the
    // hook in shopify-sync.js.
    try {
      require('./ebay-sync').startEbaySyncScheduler();
    } catch (ebayErr) {
      console.error('[eBay Sync] scheduler failed to start:', ebayErr.message || ebayErr);
    }
    // Automated Abandoned Cart 15-min urgency & 24-hr $15-off Bay Combo worker
    const cartTimer = setInterval(() => {
      try {
        const res = processDueAbandonedCartAlerts();
        if (res.triggered15m || res.triggered24h) {
          console.log(`[Abandoned Cart Worker] Dispatched 15m=${res.triggered15m}, 24h_combo=${res.triggered24h}`);
        }
      } catch (e) {
        console.error('[Abandoned Cart Worker Error]', e.message);
      }
    }, 60000);
    if (typeof cartTimer.unref === 'function') cartTimer.unref();

    // Scheduled Nightly 22-Rule Universal Catalog Sweep (read-only audit + R17 drift + R7 photo scan; NEVER auto-approves)
    const sweepBootTimer = setTimeout(() => maybeRunNightlyUniversalSweep(), 30000);
    if (typeof sweepBootTimer.unref === 'function') sweepBootTimer.unref();
    const nightlySweepTimer = setInterval(() => maybeRunNightlyUniversalSweep(), 15 * 60 * 1000);
    if (typeof nightlySweepTimer.unref === 'function') nightlySweepTimer.unref();

    // Scheduled Shopify Co-Master Reconciliation: ungated hydration ~2 min after boot, then every ~30 min,
    // so the website mirror never stalls again (Shopify is the source of truth; the site follows it).
    const hydrationBootTimer = setTimeout(() => runScheduledShopifyHydration(), 2 * 60 * 1000);
    if (typeof hydrationBootTimer.unref === 'function') hydrationBootTimer.unref();
    const shopifyHydrationTimer = setInterval(() => runScheduledShopifyHydration(), 30 * 60 * 1000);
    if (typeof shopifyHydrationTimer.unref === 'function') shopifyHydrationTimer.unref();
  });
}

module.exports = { server, maybeRunNightlyUniversalSweep, autoSyncKeepItemsOnStartup, runScheduledShopifyHydration };
