// Rack 'Em for Jade — server-held head-to-head DUELS (/api/jade/duels/*).
// Companion to jade-scores.js, mounted from its handleJadeApi dispatch.
// No accounts: name + last initial plus a per-player secret token issued
// on create/join (stored only as a SHA-256 hash). The SERVER holds match
// state and issues the single start timestamp both clients count down to.
const { db } = require('./db');
const crypto = require('node:crypto');

const GAMES = new Set(['frenzy', 'speedpool', 'tenball']);
const TIME_CAPS_MS = { frenzy: 5 * 60 * 1000, speedpool: 30 * 60 * 1000, tenball: 60 * 60 * 1000 };
const TIME_FLOOR_MS = 1000;
const MAX_BODY_BYTES = 4 * 1024;
const DUEL_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const DUEL_START_DELAY_MS = 6000;

db.exec(`
  CREATE TABLE IF NOT EXISTS jade_duels (
    code TEXT PRIMARY KEY,
    game TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'waiting',
    start_at_ms INTEGER,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jade_duel_players (
    code TEXT NOT NULL,
    slot INTEGER NOT NULL,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    ready INTEGER NOT NULL DEFAULT 0,
    time_ms INTEGER,
    fouls INTEGER,
    finished_at TEXT,
    PRIMARY KEY (code, slot)
  );
  CREATE TABLE IF NOT EXISTS jade_finishes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    game TEXT NOT NULL,
    time_ms INTEGER NOT NULL,
    fouls INTEGER,
    created_at TEXT NOT NULL
  );
`);

function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[^\p{L}\p{N} .'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 24).trim();
}
function cleanGame(raw) { return typeof raw === 'string' && GAMES.has(raw) ? raw : null; }
function cleanTimeMs(raw, game) {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return null;
  const ms = Math.round(n);
  if (ms < TIME_FLOOR_MS || ms > TIME_CAPS_MS[game]) return null;
  return ms;
}
function cleanFouls(raw) {
  if (raw === undefined || raw === null) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 99) return null;
  return n;
}
function cleanCode(raw) {
  return typeof raw === 'string' ? raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) : '';
}
function duelCode() {
  for (let a = 0; a < 20; a++) {
    let c = ''; const b = crypto.randomBytes(5);
    for (let i = 0; i < 5; i++) c += DUEL_CODE_ALPHABET[b[i] % DUEL_CODE_ALPHABET.length];
    if (!db.prepare('SELECT code FROM jade_duels WHERE code=?').get(c)) return c;
  }
  throw new Error('code gen failed');
}
function newToken() { return crypto.randomBytes(16).toString('hex'); }
function tokenHash(t) { return crypto.createHash('sha256').update(String(t || '')).digest('hex'); }
function getDuel(code) { return db.prepare('SELECT * FROM jade_duels WHERE code=?').get(code); }
function duelPlayers(code) {
  return db.prepare('SELECT slot,name,ready,time_ms AS timeMs,fouls,finished_at AS finishedAt FROM jade_duel_players WHERE code=? ORDER BY slot ASC').all(code);
}
function duelState(code) {
  const d = getDuel(code); if (!d) return null;
  const players = duelPlayers(code).map(x => ({ name: x.name, ready: !!x.ready, timeMs: x.timeMs, fouls: x.fouls, finished: !!x.finishedAt }));
  let status = d.status;
  if (players.length === 2 && players.every(x => x.finished)) status = 'complete';
  else if (d.start_at_ms && Date.now() >= d.start_at_ms && status === 'countdown') status = 'running';
  let winner = null;
  if (status === 'complete') {
    const sorted = [...players].sort((a, b) => a.timeMs - b.timeMs);
    if (sorted[0].timeMs !== sorted[1].timeMs) winner = sorted[0].name;
  }
  return { code: d.code, game: d.game, status, startAtMs: d.start_at_ms, startAt: d.start_at_ms ? new Date(d.start_at_ms).toISOString() : null, serverNowMs: Date.now(), players, winner, isTie: status === 'complete' && !winner };
}
function findPlayer(code, token) {
  if (!token) return null;
  return db.prepare('SELECT * FROM jade_duel_players WHERE code=? AND token_hash=?').get(code, tokenHash(token));
}
async function readJsonBody(req, readRawBody) {
  const raw = await readRawBody(req, MAX_BODY_BYTES);
  if (!raw) return {};
  return JSON.parse(raw);
}

// Returns true when the request was a duel route and has been answered.
async function handleDuelApi({ req, res, method, pathname, urlObj, sendJson, readRawBody, cors }) {
  if (!pathname.startsWith('/api/jade/duels/')) return false;
  try {
    let body = null;
    if (method === 'POST') {
      try { body = await readJsonBody(req, readRawBody); }
      catch { sendJson(res, 400, { ok: false, error: 'Invalid JSON body.' }, cors); return true; }
    }
    if (method === 'POST' && pathname === '/api/jade/duels/create') {
      const name = cleanName(body.name); const game = cleanGame(body.game);
      if (!name) { sendJson(res, 400, { ok: false, error: 'A player name is required.' }, cors); return true; }
      if (!game) { sendJson(res, 400, { ok: false, error: 'Unknown game.' }, cors); return true; }
      db.prepare("DELETE FROM jade_duel_players WHERE code IN (SELECT code FROM jade_duels WHERE created_at < datetime('now','-1 day'))").run();
      db.prepare("DELETE FROM jade_duels WHERE created_at < datetime('now','-1 day')").run();
      const code = duelCode(); const token = newToken();
      db.prepare('INSERT INTO jade_duels (code,game,status,created_at) VALUES (?,?,?,?)').run(code, game, 'waiting', new Date().toISOString());
      db.prepare('INSERT INTO jade_duel_players (code,slot,name,token_hash) VALUES (?,?,?,?)').run(code, 1, name, tokenHash(token));
      sendJson(res, 200, { ok: true, code, token, slot: 1, duel: duelState(code) }, cors); return true;
    }
    if (method === 'POST' && pathname === '/api/jade/duels/join') {
      const name = cleanName(body.name); const code = cleanCode(body.code);
      if (!name) { sendJson(res, 400, { ok: false, error: 'A player name is required.' }, cors); return true; }
      const d = getDuel(code); if (!d) { sendJson(res, 404, { ok: false, error: 'Duel room not found.' }, cors); return true; }
      const players = duelPlayers(code);
      if (players.length >= 2) { sendJson(res, 409, { ok: false, error: 'Duel room is full.' }, cors); return true; }
      if (players.some(x => x.name.toLowerCase() === name.toLowerCase())) { sendJson(res, 409, { ok: false, error: 'That name is already in this duel.' }, cors); return true; }
      const token = newToken();
      db.prepare('INSERT INTO jade_duel_players (code,slot,name,token_hash) VALUES (?,?,?,?)').run(code, 2, name, tokenHash(token));
      db.prepare("UPDATE jade_duels SET status='lobby' WHERE code=?").run(code);
      sendJson(res, 200, { ok: true, code, token, slot: 2, duel: duelState(code) }, cors); return true;
    }
    if (method === 'POST' && pathname === '/api/jade/duels/ready') {
      const code = cleanCode(body.code); const player = findPlayer(code, body.token);
      if (!player) { sendJson(res, 403, { ok: false, error: 'Not a player in this duel.' }, cors); return true; }
      db.prepare('UPDATE jade_duel_players SET ready=1 WHERE code=? AND slot=?').run(code, player.slot);
      const players = duelPlayers(code); const d = getDuel(code);
      if (players.length === 2 && players.every(x => x.ready) && !d.start_at_ms) {
        const startAtMs = Date.now() + DUEL_START_DELAY_MS;
        db.prepare("UPDATE jade_duels SET status='countdown', start_at_ms=? WHERE code=?").run(startAtMs, code);
      }
      sendJson(res, 200, { ok: true, duel: duelState(code) }, cors); return true;
    }
    if (method === 'POST' && pathname === '/api/jade/duels/finish') {
      const code = cleanCode(body.code); const d = getDuel(code);
      if (!d) { sendJson(res, 404, { ok: false, error: 'Duel room not found.' }, cors); return true; }
      const player = findPlayer(code, body.token);
      if (!player) { sendJson(res, 403, { ok: false, error: 'Not a player in this duel.' }, cors); return true; }
      if (!d.start_at_ms) { sendJson(res, 409, { ok: false, error: 'Duel has not started yet.' }, cors); return true; }
      if (player.time_ms !== null && player.time_ms !== undefined) { sendJson(res, 200, { ok: true, duel: duelState(code), alreadyFinished: true }, cors); return true; }
      const timeMs = cleanTimeMs(body.timeMs, d.game);
      if (timeMs === null) { sendJson(res, 400, { ok: false, error: 'Finish time out of range.' }, cors); return true; }
      const fouls = cleanFouls(body.fouls); const nowIso = new Date().toISOString();
      db.prepare('UPDATE jade_duel_players SET time_ms=?, fouls=?, finished_at=? WHERE code=? AND slot=?').run(timeMs, fouls, nowIso, code, player.slot);
      db.prepare('INSERT INTO jade_finishes (name, game, time_ms, fouls, created_at) VALUES (?, ?, ?, ?, ?)').run(player.name, d.game, timeMs, fouls, nowIso);
      const st = duelState(code);
      if (st.status === 'complete') db.prepare("UPDATE jade_duels SET status='complete' WHERE code=?").run(code);
      sendJson(res, 200, { ok: true, duel: duelState(code) }, cors); return true;
    }
    if (method === 'GET' && pathname === '/api/jade/duels/state') {
      const code = cleanCode(urlObj.searchParams.get('code')); const st = duelState(code);
      if (!st) { sendJson(res, 404, { ok: false, error: 'Duel room not found.' }, cors); return true; }
      sendJson(res, 200, { ok: true, duel: st }, cors); return true;
    }
    sendJson(res, 404, { ok: false, error: 'Unknown Jade duel route.' }, cors); return true;
  } catch (err) {
    console.error('Jade duel API error:', err);
    sendJson(res, 500, { ok: false, error: 'Scorekeeper error.' }, cors); return true;
  }
}

module.exports = { handleDuelApi, duelState };
