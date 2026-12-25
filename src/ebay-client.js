'use strict';

/**
 * eBay Trading API client (Dec 24, 2026)
 *
 * Minimal, dependency-free client for the three operations the Shopify ->
 * eBay sync needs on listings that ALREADY exist (created on the eBay
 * website): GetItem, ReviseItem (price / title / description) and EndItem.
 *
 * Why the Trading API and not the Sell Inventory API: the live listings on
 * the keeper account (aldridge-auto-supply) were created through eBay's
 * website Sell flow, so they are traditional listings keyed by ItemID, not
 * Inventory-API offers. ReviseItem / EndItem operate directly on those
 * ItemIDs and leave the listings' business policies untouched (payment
 * "Immediate Payment Required", returns "Aldridge Auto - No Returns", and
 * the shipping policies are referenced by the listing itself; a revise that
 * only carries ItemID + StartPrice / Title / Description never disturbs
 * them). The Inventory API would require migrating every listing to the
 * offer model first — a much bigger change for zero benefit here.
 *
 * Auth: OAuth2 user token. A long-lived refresh token (from the one-time
 * consent flow in SETUP.md) is exchanged for a short-lived access token,
 * which is sent as the X-EBAY-API-IAF-TOKEN header.
 *
 * Credentials come from environment variables ONLY:
 *   EBAY_CLIENT_ID, EBAY_CLIENT_SECRET, EBAY_REFRESH_TOKEN
 *   EBAY_ENV = production (default) | sandbox
 * If any credential is missing the client is "unconfigured": isConfigured()
 * returns false and every API function throws EbayNotConfiguredError, which
 * the sync layer treats as a safe no-op. NOTHING is hardcoded.
 */

const ENDPOINTS = {
  production: {
    trading: 'https://api.ebay.com/ws/api.dll',
    identity: 'https://api.ebay.com/identity/v1/oauth2/token'
  },
  sandbox: {
    trading: 'https://api.sandbox.ebay.com/ws/api.dll',
    identity: 'https://api.sandbox.ebay.com/identity/v1/oauth2/token'
  }
};

const OAUTH_SCOPES = [
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.account'
].join(' ');

const COMPAT_LEVEL = '1317';

class EbayNotConfiguredError extends Error {
  constructor() {
    super('eBay sync is not configured (EBAY_CLIENT_ID / EBAY_CLIENT_SECRET / EBAY_REFRESH_TOKEN missing)');
    this.name = 'EbayNotConfiguredError';
    this.code = 'EBAY_NOT_CONFIGURED';
  }
}

class EbayApiError extends Error {
  constructor(callName, shortMessage, longMessage) {
    super(`eBay ${callName} failed: ${longMessage || shortMessage || 'unknown error'}`);
    this.name = 'EbayApiError';
    this.callName = callName;
    this.shortMessage = shortMessage || '';
  }
}

function getConfig() {
  const clientId = String(process.env.EBAY_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.EBAY_CLIENT_SECRET || '').trim();
  const refreshToken = String(process.env.EBAY_REFRESH_TOKEN || '').trim();
  const env = String(process.env.EBAY_ENV || 'production').trim().toLowerCase() === 'sandbox' ? 'sandbox' : 'production';
  return {
    clientId,
    clientSecret,
    refreshToken,
    env,
    urls: ENDPOINTS[env],
    configured: Boolean(clientId && clientSecret && refreshToken)
  };
}

function isConfigured() {
  return getConfig().configured;
}

// Injectable fetch (tests swap in a fake; production uses global fetch).
let fetchImpl = (...args) => fetch(...args);
function __setFetchForTest(fn) {
  fetchImpl = fn || ((...args) => fetch(...args));
}

let tokenCache = { token: '', expiresAt: 0 };

async function getAccessToken() {
  const cfg = getConfig();
  if (!cfg.configured) throw new EbayNotConfiguredError();
  if (tokenCache.token && Date.now() < tokenCache.expiresAt) return tokenCache.token;
  const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: cfg.refreshToken,
    scope: OAUTH_SCOPES
  });
  const resp = await fetchImpl(cfg.urls.identity, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: body.toString()
  });
  const payload = await resp.json().catch(() => ({}));
  if (!resp.ok || !payload.access_token) {
    throw new EbayApiError('oauth2/token', payload.error || `HTTP ${resp.status}`, payload.error_description || 'refresh-token exchange failed');
  }
  const ttlMs = Math.max(60, Number(payload.expires_in || 7200) - 120) * 1000;
  tokenCache = { token: payload.access_token, expiresAt: Date.now() + ttlMs };
  return tokenCache.token;
}

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function xmlUnescape(value) {
  return String(value ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** First occurrence of <tag>...</tag> in an eBay XML response (values here are flat text). */
function extractTag(xml, tag) {
  const m = String(xml || '').match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? xmlUnescape(m[1].trim()) : '';
}

function buildTradingEnvelope(callName, innerXml) {
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<${callName}Request xmlns="urn:ebay:apis:eBLBaseComponents">${innerXml}</${callName}Request>`
  );
}

async function tradingCall(callName, innerXml) {
  const cfg = getConfig();
  if (!cfg.configured) throw new EbayNotConfiguredError();
  const token = await getAccessToken();
  const resp = await fetchImpl(cfg.urls.trading, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml',
      'X-EBAY-API-SITEID': '0',
      'X-EBAY-API-COMPATIBILITY-LEVEL': COMPAT_LEVEL,
      'X-EBAY-API-CALL-NAME': callName,
      'X-EBAY-API-IAF-TOKEN': token
    },
    body: buildTradingEnvelope(callName, innerXml)
  });
  const xml = await resp.text();
  const ack = extractTag(xml, 'Ack');
  if (!resp.ok || ack === 'Failure' || ack === 'PartialFailure') {
    throw new EbayApiError(callName, extractTag(xml, 'ShortMessage'), extractTag(xml, 'LongMessage'));
  }
  return xml;
}

/** Read one listing's current state (title, price, custom label / SKU, status). */
async function getItem(itemId) {
  const xml = await tradingCall(
    'GetItem',
    `<ItemID>${xmlEscape(itemId)}</ItemID><IncludeItemSpecifics>false</IncludeItemSpecifics><DetailLevel>ReturnAll</DetailLevel>`
  );
  const priceRaw = extractTag(xml, 'CurrentPrice');
  return {
    itemId: extractTag(xml, 'ItemID') || String(itemId),
    title: extractTag(xml, 'Title'),
    price: priceRaw ? Number(priceRaw) : null,
    sku: extractTag(xml, 'SKU'),
    listingStatus: extractTag(xml, 'ListingStatus'),
    quantity: Number(extractTag(xml, 'Quantity') || 0)
  };
}

/**
 * Revise ONLY the fields provided. Shipping / payment / returns policies are
 * never included, so the listing's business policies stay exactly as set.
 */
async function reviseItem({ itemId, title, price, description }) {
  const fields = [`<ItemID>${xmlEscape(itemId)}</ItemID>`];
  if (title !== undefined && title !== null) fields.push(`<Title>${xmlEscape(title)}</Title>`);
  if (price !== undefined && price !== null) fields.push(`<StartPrice>${Number(price).toFixed(2)}</StartPrice>`);
  if (description !== undefined && description !== null) fields.push(`<Description>${xmlEscape(description)}</Description>`);
  if (fields.length === 1) return { itemId: String(itemId), revised: [] };
  await tradingCall('ReviseItem', `<Item>${fields.join('')}</Item>`);
  return {
    itemId: String(itemId),
    revised: [
      title != null ? 'title' : null,
      price != null ? 'price' : null,
      description != null ? 'description' : null
    ].filter(Boolean)
  };
}

/** End a listing. Default reason: the item is no longer available (archived in Shopify). */
async function endItem(itemId, reason = 'NotAvailable') {
  await tradingCall('EndItem', `<ItemID>${xmlEscape(itemId)}</ItemID><EndingReason>${xmlEscape(reason)}</EndingReason>`);
  return { itemId: String(itemId), ended: true };
}

module.exports = {
  EbayNotConfiguredError,
  EbayApiError,
  getConfig,
  isConfigured,
  getAccessToken,
  reviseItem,
  endItem,
  getItem,
  // exported for tests
  __setFetchForTest,
  _internals: { xmlEscape, xmlUnescape, extractTag, buildTradingEnvelope, OAUTH_SCOPES }
};
