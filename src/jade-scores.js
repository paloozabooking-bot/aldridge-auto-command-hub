// Rack 'Em for Jade — shared pool-game scorekeeper API (/api/jade/*).
//
// Backs the "Rack 'Em for Jade — Pool Challenge Games" web game (served from
// https://muse.ai and inside the Android APK WebView) with ONE shared set of
// leaderboards and one shared Break Pot, replacing the game's per-device
// localStorage boards.
//
// Mounted from src/server.js with a single dispatch block:
//
//   const { handleJadeApi } = require('./jade-scores');
//   ...
//   if (pathname.startsWith('/api/jade/')) {
//     const handled = await handleJadeApi({ req, res, method, pathname, urlObj, sendJson, readRawBody });
//     if (handled) return;
//   }
//
// Storage lives in the shared Command Hub SQLite database (src/db.js) in
// three small tables created below. No auth: this is a public arcade board.
// Attack surface is kept minimal — JSON only, tiny body cap, strict input
// validation, parameterized queries only.

const { db } = require('./db');
const { handleDuelApi } = require('./jade-duels');

const ALLOWED_ORIGIN = 'https://muse.ai';
const GAMES = new Set(['frenzy', 'speedpool', 'tenball']);
// Sane finish-time windows per game (ms). Frenzy has a hard 5-minute cap in
// the game itself; the others get generous ceilings that still reject junk.
const TIME_CAPS_MS = {
  frenzy: 5 * 60 * 1000,
  speedpool: 30 * 60 * 1000,
  tenball: 60 * 60 * 1000
};
const TIME_FLOOR_MS = 1000;
const BREAKPOT_FEED_POINTS = 10; // server-enforced; never trust a client amount
const MAX_BODY_BYTES = 4 * 1024;

db.exec(`
  CREATE TABLE IF NOT EXISTS jade_finishes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    game TEXT NOT NULL,
    time_ms INTEGER NOT NULL,
    fouls INTEGER,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_jade_finishes_game_time
    ON jade_finishes (game, time_ms, created_at);
  CREATE TABLE IF NOT EXISTS jade_breakpot_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    pot INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS jade_breakpot_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    points INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  INSERT OR IGNORE INTO jade_breakpot_state (id, pot) VALUES (1, 0);
`);

// Player display names are "First name + last initial" as registered by the
// game. Keep letters (incl. accented), digits, spaces, apostrophes, periods
// and hyphens; drop everything else so nothing markup-shaped can be stored.
function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  const stripped = raw
    .replace(/[^\p{L}\p{N} .'-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.slice(0, 24).trim();
}

function cleanGame(raw) {
  return typeof raw === 'string' && GAMES.has(raw) ? raw : null;
}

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

function top10(game) {
  return db
    .prepare(
      `SELECT name, time_ms AS timeMs, fouls, created_at AS date
         FROM jade_finishes
        WHERE game = ?
        ORDER BY time_ms ASC, created_at ASC, id ASC
        LIMIT 10`
    )
    .all(game);
}

function currentPot() {
  const row = db.prepare('SELECT pot FROM jade_breakpot_state WHERE id = 1').get();
  return row ? row.pot : 0;
}

function recentClaims(limit = 10) {
  return db
    .prepare(
      `SELECT name, points, created_at AS date
         FROM jade_breakpot_claims
        ORDER BY id DESC
        LIMIT ?`
    )
    .all(limit);
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  if (origin === ALLOWED_ORIGIN) {
    return {
      'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
      Vary: 'Origin'
    };
  }
  return {};
}

async function readJsonBody(req, readRawBody) {
  const raw = await readRawBody(req, MAX_BODY_BYTES);
  if (!raw) return {};
  return JSON.parse(raw);
}

// Returns true when the request was a /api/jade/* route and has been answered.
async function handleJadeApi({ req, res, method, pathname, urlObj, sendJson, readRawBody }) {
  if (!pathname.startsWith('/api/jade/')) return false;
  const cors = corsHeaders(req);

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      ...cors,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400'
    });
    res.end();
    return true;
  }

  try {
    if (pathname.startsWith('/api/jade/duels/')) {
      const handledDuel = await handleDuelApi({ req, res, method, pathname, urlObj, sendJson, readRawBody, cors });
      if (handledDuel) return true;
    }
    if (method === 'POST' && pathname === '/api/jade/scores') {
      let body;
      try {
        body = await readJsonBody(req, readRawBody);
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid JSON body.' }, cors);
        return true;
      }
      const name = cleanName(body.name);
      const game = cleanGame(body.game);
      if (!name) {
        sendJson(res, 400, { ok: false, error: 'A player name is required.' }, cors);
        return true;
      }
      if (!game) {
        sendJson(res, 400, { ok: false, error: 'Unknown game.' }, cors);
        return true;
      }
      const timeMs = cleanTimeMs(body.timeMs, game);
      if (timeMs === null) {
        sendJson(res, 400, { ok: false, error: 'Finish time out of range.' }, cors);
        return true;
      }
      const fouls = cleanFouls(body.fouls);
      const createdAt = new Date().toISOString();
      db.prepare(
        'INSERT INTO jade_finishes (name, game, time_ms, fouls, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(name, game, timeMs, fouls, createdAt);
      const faster = db
        .prepare('SELECT COUNT(*) AS n FROM jade_finishes WHERE game = ? AND time_ms < ?')
        .get(game, timeMs);
      const rank = (faster ? faster.n : 0) + 1;
      sendJson(res, 200, { ok: true, rank, top10: top10(game) }, cors);
      return true;
    }

    if (method === 'GET' && pathname === '/api/jade/leaderboard') {
      const game = cleanGame(urlObj.searchParams.get('game'));
      if (!game) {
        sendJson(res, 400, { ok: false, error: 'Unknown game.' }, cors);
        return true;
      }
      sendJson(res, 200, { ok: true, game, top10: top10(game) }, cors);
      return true;
    }

    if (method === 'GET' && pathname === '/api/jade/breakpot') {
      sendJson(res, 200, { ok: true, pot: currentPot(), recentClaims: recentClaims() }, cors);
      return true;
    }

    if (method === 'POST' && pathname === '/api/jade/breakpot/feed') {
      let body;
      try {
        body = await readJsonBody(req, readRawBody);
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid JSON body.' }, cors);
        return true;
      }
      const name = cleanName(body.name);
      if (!name) {
        sendJson(res, 400, { ok: false, error: 'A player name is required.' }, cors);
        return true;
      }
      db.prepare('UPDATE jade_breakpot_state SET pot = pot + ? WHERE id = 1').run(BREAKPOT_FEED_POINTS);
      sendJson(res, 200, { ok: true, pot: currentPot() }, cors);
      return true;
    }

    if (method === 'POST' && pathname === '/api/jade/breakpot/claim') {
      let body;
      try {
        body = await readJsonBody(req, readRawBody);
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid JSON body.' }, cors);
        return true;
      }
      const name = cleanName(body.name);
      if (!name) {
        sendJson(res, 400, { ok: false, error: 'A player name is required.' }, cors);
        return true;
      }
      // Read + record + reset in one immediate transaction so two claims
      // landing together can never both take the same pot.
      let claimed = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        claimed = currentPot();
        if (claimed > 0) {
          db.prepare(
            'INSERT INTO jade_breakpot_claims (name, points, created_at) VALUES (?, ?, ?)'
          ).run(name, claimed, new Date().toISOString());
          db.prepare('UPDATE jade_breakpot_state SET pot = 0 WHERE id = 1').run();
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      sendJson(res, 200, { ok: true, claimed, pot: 0 }, cors);
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'Unknown Jade API route.' }, cors);
    return true;
  } catch (err) {
    console.error('Jade API error:', err);
    sendJson(res, 500, { ok: false, error: 'Scorekeeper error.' }, cors);
    return true;
  }
}

module.exports = { handleJadeApi };
