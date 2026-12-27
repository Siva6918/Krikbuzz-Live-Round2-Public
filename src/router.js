const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { hashPassword } = require('./db');
const {
  verifyPassword,
  signToken,
  authenticateRequest,
  sanitizeUser,
} = require('./auth');
const { getAiStatus, moderateChat, answerMatchQuestion } = require('./ai');
const {
  resolveMatch,
  getPredictableOver,
  formatMatchRow,
  getLeaderboard,
  getScorecard,
  getMatchInsights,
  ensureDayFixturesInDb,
  getLeagueTable,
  recordBall,
} = require('./matchEngine');
const { FRANCHISES, getIstDayAndSlot } = require('./league');
const { formatBallRow } = require('./ws');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const STREAM_BATCH_SIZE = 250;

function waitStreamDrain(stream) {
  return new Promise((resolve) => {
    if (stream.destroyed || !stream.writable) {
      resolve(false);
      return;
    }
    const done = () => {
      stream.removeListener('drain', onDrain);
      stream.removeListener('close', onClose);
      stream.removeListener('error', onClose);
    };
    const onDrain = () => { done(); resolve(true); };
    const onClose = () => { done(); resolve(false); };
    stream.once('drain', onDrain);
    stream.once('close', onClose);
    stream.once('error', onClose);
  });
}

async function streamAllBallsAfter(req, res, db, matchId, since) {
  const acceptEncoding = req && req.headers ? String(req.headers['accept-encoding'] || '') : '';
  const useGzip = /\bgzip\b/i.test(acceptEncoding);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...(useGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
  };
  res.writeHead(200, headers);

  const out = useGzip ? zlib.createGzip() : res;
  if (useGzip) out.pipe(res);

  const writeChunk = async (str) => {
    if (res.destroyed || out.destroyed) return false;
    const ok = out.write(str);
    if (!ok) return waitStreamDrain(out);
    return true;
  };

  if (!(await writeChunk('{"balls":['))) {
    if (useGzip) out.end();
    return;
  }

  const stmt = db.prepare(
    'SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'
  );
  let cursor = since;
  let first = true;

  while (!res.destroyed && !out.destroyed) {
    const rows = stmt.all(matchId, cursor, STREAM_BATCH_SIZE);
    if (rows.length === 0) break;

    let buf = '';
    for (const row of rows) {
      const ball = formatBallRow(row);
      buf += (first ? '' : ',') + JSON.stringify(ball);
      first = false;
      cursor = ball.seq;
    }
    if (!(await writeChunk(buf))) break;
    if (rows.length < STREAM_BATCH_SIZE) break;
    await new Promise((r) => setImmediate(r));
  }

  if (!res.destroyed && !out.destroyed) {
    out.end(`],"hasMore":false,"nextSince":${cursor}}`);
  }
}

const BALLS_MAX_LIMIT = 3000;

function sendJson(res, statusCode, payload, req = null) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const acceptEncoding = req && req.headers ? String(req.headers['accept-encoding'] || '') : '';
  const shouldGzip = req && body.length > 1024 && /\bgzip\b/i.test(acceptEncoding);
  if (shouldGzip) {
    zlib.gzip(body, (err, compressed) => {
      if (err) {
        res.writeHead(statusCode, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
        });
        res.end(body);
        return;
      }
      res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Content-Length': compressed.length,
        'Vary': 'Accept-Encoding',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      });
      res.end(compressed);
    });
    return;
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (!data.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function createRouter({ db, wsHub, simulator, publicDir, aiOptions = {}, pushManager = null, redisBus = null }) {
  // Per-user sliding window for chat rate limiting: 5 messages per 10 seconds
  const chatTimestamps = new Map();
  // Per-IP sliding windows for auth (25 / 60s), ask (15 / 60s), and push subscribe (10 / 60s)
  const authIpTimestamps = new Map();
  const askIpTimestamps = new Map();
  const pushIpTimestamps = new Map();
  const pushUserTimestamps = new Map();
  // 2-second server-side cache for deterministic /insights
  const insightsCache = new Map();

  function getClientIp(req) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      return xff.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  function checkSlidingWindow(store, key, maxRequests, windowMs) {
    const now = Date.now();
    const list = (store.get(key) || []).filter((ts) => now - ts < windowMs);
    if (list.length >= maxRequests) {
      store.set(key, list);
      return false;
    }
    list.push(now);
    store.set(key, list);
    return true;
  }

  function reserveChatSlot(userId) {
    return checkSlidingWindow(chatTimestamps, userId, 5, 10_000);
  }

  return async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    try {
      // Health check (strict contract: { status: "ok" })
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { status: 'ok' });
      }

      // Realtime cluster / Redis Pub/Sub status (additive)
      if (method === 'GET' && pathname === '/api/realtime/status') {
        const busStatus = redisBus
          ? redisBus.getStatus()
          : { enabled: false, mode: 'local', connected: false, isLeader: true };
        return sendJson(res, 200, {
          ...busStatus,
          ws: wsHub ? wsHub.getEventLoopStats() : null,
        });
      }

      // AI status disclosure
      if (method === 'GET' && pathname === '/api/ai/status') {
        return sendJson(res, 200, getAiStatus());
      }

      // Web Push endpoints
      if (method === 'GET' && pathname === '/api/push/public-key') {
        if (!pushManager) return sendJson(res, 200, { publicKey: null, enabled: false });
        return sendJson(res, 200, pushManager.getPublicConfig());
      }

      if (method === 'POST' && pathname === '/api/push/subscribe') {
        if (!pushManager || !pushManager.getPublicConfig().enabled) {
          return sendJson(res, 503, { error: 'Push notifications are not enabled (VAPID keys not configured).' });
        }
        const user = authenticateRequest(req, db);
        if (!user) return sendJson(res, 401, { error: 'Authentication required' });
        if (!checkSlidingWindow(pushIpTimestamps, getClientIp(req), 10, 60_000) || !checkSlidingWindow(pushUserTimestamps, user.id, 6, 60_000)) {
          return sendJson(res, 429, { error: 'Too many push subscription requests. Please try again later.' });
        }
        const body = await readJsonBody(req, 4096);
        const result = pushManager.subscribe(body.subscription, body.topics, user.id);
        return sendJson(res, 201, result);
      }

      if (method === 'POST' && pathname === '/api/push/unsubscribe') {
        if (!pushManager) return sendJson(res, 503, { error: 'Push service unavailable' });
        const user = authenticateRequest(req, db);
        if (!user) return sendJson(res, 401, { error: 'Authentication required' });
        if (!checkSlidingWindow(pushUserTimestamps, user.id, 6, 60_000)) return sendJson(res, 429, { error: 'Too many push subscription requests' });
        const body = await readJsonBody(req, 4096);
        const result = pushManager.unsubscribe(body.endpoint, user.id);
        return sendJson(res, 200, result);
      }

      // Auth: Signup
      if (method === 'POST' && pathname === '/api/auth/signup') {
        if (!checkSlidingWindow(authIpTimestamps, getClientIp(req), 25, 60_000)) {
          return sendJson(res, 429, { error: 'Too many authentication attempts. Please try again shortly.' });
        }
        const body = await readJsonBody(req);
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const minPasswordLen = process.env.NODE_ENV === 'production' ? 8 : 6;

        if (!email || !email.includes('@') || password.length < minPasswordLen || !name) {
          return sendJson(res, 400, {
            error: `Valid email, name, and password (min ${minPasswordLen} characters) are required.`,
          });
        }

        const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
        if (existing) {
          return sendJson(res, 409, { error: 'An account with this email already exists.' });
        }

        const passwordHash = hashPassword(password);
        const result = db
          .prepare('INSERT INTO users (email, password_hash, name, role) VALUES (?, ?, ?, ?)')
          .run(email, passwordHash, name, 'fan');
        const user = db
          .prepare('SELECT id, email, name, role FROM users WHERE id = ?')
          .get(Number(result.lastInsertRowid));
        const token = signToken(user);
        return sendJson(res, 201, { token, user: sanitizeUser(user) });
      }

      // Auth: Login
      if (method === 'POST' && pathname === '/api/auth/login') {
        if (!checkSlidingWindow(authIpTimestamps, getClientIp(req), 25, 60_000)) {
          return sendJson(res, 429, { error: 'Too many login attempts. Please try again shortly.' });
        }
        const body = await readJsonBody(req);
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body.password === 'string' ? body.password : '';

        if (!email || !password) {
          return sendJson(res, 400, { error: 'Email and password are required.' });
        }

        const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
        if (!user || !verifyPassword(password, user.password_hash)) {
          return sendJson(res, 401, { error: 'Invalid email or password.' });
        }

        const token = signToken(user);
        return sendJson(res, 200, { token, user: sanitizeUser(user) });
      }

      // Auth: One-time production admin bootstrap (requires ADMIN_BOOTSTRAP_TOKEN env var & 0 existing admins)
      if (method === 'POST' && pathname === '/api/auth/bootstrap-admin') {
        const configuredToken = process.env.ADMIN_BOOTSTRAP_TOKEN;
        if (!configuredToken) {
          return sendJson(res, 404, { error: 'Admin bootstrap is not enabled' });
        }
        const body = await readJsonBody(req);
        const suppliedToken = typeof body.bootstrapToken === 'string' ? body.bootstrapToken : '';
        const a = Buffer.from(suppliedToken);
        const b = Buffer.from(configuredToken);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          return sendJson(res, 403, { error: 'Invalid bootstrap token' });
        }
        const existingAdmin = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
        if (existingAdmin) {
          return sendJson(res, 409, { error: 'An admin account already exists' });
        }
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const name = typeof body.name === 'string' ? body.name.trim() : 'Match Admin';
        if (!email || !email.includes('@') || password.length < 8 || !name) {
          return sendJson(res, 400, { error: 'Valid email, name, and password (min 8 chars) required.' });
        }
        const existingEmail = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
        if (existingEmail) {
          return sendJson(res, 409, { error: 'Email already exists' });
        }
        const result = db
          .prepare('INSERT INTO users (email, password_hash, name, role) VALUES (?, ?, ?, ?)')
          .run(email, hashPassword(password), name, 'admin');
        const user = db
          .prepare('SELECT id, email, name, role FROM users WHERE id = ?')
          .get(Number(result.lastInsertRowid));
        return sendJson(res, 201, { token: signToken(user), user: sanitizeUser(user) });
      }

      // Auth: Me
      if (method === 'GET' && pathname === '/api/auth/me') {
        const user = authenticateRequest(req, db);
        if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
        return sendJson(res, 200, { user: sanitizeUser(user) });
      }

      // List matches (demo always first; never list unstarted fixture as live)
      if (method === 'GET' && pathname === '/api/matches') {
        const rows = db
          .prepare("SELECT * FROM matches ORDER BY CASE WHEN slug = 'demo' THEN 0 ELSE 1 END, id ASC")
          .all();
        const matches = rows.map((r) => ({
          ...formatMatchRow(r, db),
          simulatorRunning: simulator.isRunning(r.id),
        }));
        return sendJson(res, 200, { matches });
      }

      // League schedule: GET /api/schedule?day=YYYY-MM-DD
      if (method === 'GET' && pathname === '/api/schedule') {
        const { day: todayIst, slot: currentSlot } = getIstDayAndSlot();
        const reqDay = url.searchParams.get('day');
        const day = reqDay && /^\d{4}-\d{2}-\d{2}$/.test(reqDay) ? reqDay : todayIst;
        ensureDayFixturesInDb(db, day);
        const rows = db
          .prepare('SELECT * FROM fixtures WHERE day = ? ORDER BY slot ASC')
          .all(day);
        const fixtures = rows.map((r) => ({
          id: r.id,
          day: r.day,
          slot: r.slot,
          cycle: r.cycle,
          teamA: r.team_a,
          teamB: r.team_b,
          teamAShort: r.team_a_short,
          teamBShort: r.team_b_short,
          venue: r.venue,
          startTs: r.start_ts,
          status: r.status,
          resultText: r.result_text,
          teamAScore: r.team_a_score,
          teamBScore: r.team_b_score,
          playerOfMatch: r.player_of_match,
          tossText: r.toss_text,
        }));
        return sendJson(res, 200, { day, todayIst, currentSlot, fixtures });
      }

      // Fixture details: GET /api/fixtures/:cycle
      const fixtureRoute = pathname.match(/^\/api\/fixtures\/(\d+)$/);
      if (method === 'GET' && fixtureRoute) {
        const cycle = Number(fixtureRoute[1]);
        const fRow = db.prepare('SELECT * FROM fixtures WHERE cycle = ?').get(cycle);
        if (!fRow) {
          return sendJson(res, 404, { error: 'Fixture not found for cycle' });
        }
        let scorecard = null;
        let keyMoments = [];
        if (fRow.scorecard_json) {
          try {
            scorecard = JSON.parse(fRow.scorecard_json);
          } catch {
            scorecard = null;
          }
        }
        if (fRow.key_moments_json) {
          try {
            keyMoments = JSON.parse(fRow.key_moments_json);
          } catch {
            keyMoments = [];
          }
        }
        if (!scorecard) {
          const demoMatch = resolveMatch(db, 'demo');
          if (demoMatch && demoMatch.cycle === cycle) {
            scorecard = getScorecard(db, demoMatch.id);
          }
        }
        return sendJson(res, 200, {
          fixture: {
            id: fRow.id,
            day: fRow.day,
            slot: fRow.slot,
            cycle: fRow.cycle,
            teamA: fRow.team_a,
            teamB: fRow.team_b,
            teamAShort: fRow.team_a_short,
            teamBShort: fRow.team_b_short,
            venue: fRow.venue,
            startTs: fRow.start_ts,
            status: fRow.status,
            resultText: fRow.result_text,
            teamAScore: fRow.team_a_score,
            teamBScore: fRow.team_b_score,
            playerOfMatch: fRow.player_of_match,
            tossText: fRow.toss_text,
          },
          scorecard,
          keyMoments,
        });
      }

      // League standings & franchises
      if (method === 'GET' && pathname === '/api/league/table') {
        return sendJson(res, 200, { table: getLeagueTable(db) });
      }

      if (method === 'GET' && pathname === '/api/league/teams') {
        return sendJson(res, 200, { teams: FRANCHISES });
      }

      // Match-scoped routes (supports numeric ID or slug such as "demo")
      const matchRoute = pathname.match(/^\/api\/matches\/([a-zA-Z0-9_-]+)(?:\/([a-z-]+))?$/);
      if (matchRoute) {
        const sub = matchRoute[2] || '';

        const matchRow = resolveMatch(db, matchRoute[1]);
        if (!matchRow) {
          return sendJson(res, 404, { error: 'Match not found' });
        }
        const matchId = matchRow.id;

        // GET /api/matches/:id
        if (method === 'GET' && sub === '') {
          return sendJson(res, 200, {
            match: {
              ...formatMatchRow(matchRow, db),
              simulatorRunning: simulator.isRunning(matchId),
            },
          });
        }

        // GET /api/matches/:id/balls?since=<seq>&limit=<n>&before=<seq>
        if (method === 'GET' && sub === 'balls') {
          const sinceParam = Number(url.searchParams.get('since'));
          const since = Number.isFinite(sinceParam) && sinceParam >= 0 ? Math.floor(sinceParam) : 0;
          const limitRaw = url.searchParams.get('limit');
          const beforeRaw = url.searchParams.get('before');

          if (limitRaw !== null) {
            const limit = Math.max(1, Math.min(200, Math.floor(Number(limitRaw) || 50)));
            if (beforeRaw !== null && Number.isFinite(Number(beforeRaw))) {
              const before = Math.floor(Number(beforeRaw));
              const rows = db
                .prepare('SELECT * FROM balls WHERE match_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
                .all(matchId, before, limit);
              return sendJson(res, 200, {
                balls: rows.reverse().map(formatBallRow),
                hasMore: rows.length === limit,
              });
            }
            const rows = db
              .prepare('SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq DESC LIMIT ?')
              .all(matchId, since, limit);
            return sendJson(res, 200, {
              balls: rows.reverse().map(formatBallRow),
              hasMore: rows.length === limit,
            });
          }

          // M2 required contract: stream EVERY ball after since in ascending seq order with backpressure
          return streamAllBallsAfter(req, res, db, matchId, since);
        }

        // GET /api/matches/:id/commentary-stats (M6 provenance & coverage metrics)
        if (method === 'GET' && sub === 'commentary-stats') {
          const cycle = matchRow.cycle || 1;
          const rows = db
            .prepare(`
              SELECT COALESCE(commentary_source, 'bank') AS source, COUNT(*) AS cnt
              FROM balls
              WHERE match_id = ? AND cycle = ?
              GROUP BY COALESCE(commentary_source, 'bank')
            `)
            .all(matchId, cycle);
          const counts = {};
          let total = 0;
          let external = 0;
          for (const r of rows) {
            counts[r.source] = r.cnt;
            total += r.cnt;
            if (r.source === 'gemini' || r.source === 'gemini-cache') external += r.cnt;
          }
          return sendJson(res, 200, {
            matchId,
            cycle,
            totalBalls: total,
            externalCount: external,
            fallbackCount: total - external,
            coveragePct: total > 0 ? Number(((external / total) * 100).toFixed(1)) : 0,
            bySource: counts,
          });
        }

        // POST /api/matches/:id/balls (admin only manual ball)
        if (method === 'POST' && sub === 'balls') {
          const user = authenticateRequest(req, db);
          if (!user) return sendJson(res, 401, { error: 'Authentication required' });
          if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin role required' });

          const body = await readJsonBody(req);
          if (!body.batsman || !body.bowler) {
            return sendJson(res, 400, { error: 'batsman and bowler are required' });
          }
          const bRuns = Number(body.batsmanRuns ?? 0);
          const ex = Number(body.extras ?? 0);
          const validExtras = [null, undefined, 'wide', 'noball', 'bye', 'legbye'];
          if (!Number.isInteger(bRuns) || bRuns < 0 || bRuns > 6 || !Number.isInteger(ex) || ex < 0 || ex > 6 || !validExtras.includes(body.extraType)) {
            return sendJson(res, 400, { error: 'Invalid runs, extras, or extraType' });
          }
          const result = recordBall(db, matchId, body, wsHub, aiOptions, pushManager);
          return sendJson(res, 201, result);
        }

        // GET /api/matches/:id/predictions
        if (method === 'GET' && sub === 'predictions') {
          const user = authenticateRequest(req, db);
          if (!user) return sendJson(res, 200, { predictions: [] });
          const cycle = matchRow.cycle || 1;
          const preds = db
            .prepare(`
              SELECT id, match_id AS matchId, cycle, innings, over_num AS over, bucket, points, actual_runs AS actualRuns, actual_bucket AS actualBucket, status, created_at AS createdAt
              FROM predictions
              WHERE match_id = ? AND cycle = ? AND user_id = ?
              ORDER BY innings ASC, over_num ASC
            `)
            .all(matchId, cycle, user.id);
          return sendJson(res, 200, { predictions: preds, cycle });
        }

        // POST /api/matches/:id/predictions
        if (method === 'POST' && sub === 'predictions') {
          const user = authenticateRequest(req, db);
          if (!user) return sendJson(res, 401, { error: 'Authentication required to submit predictions' });

          const body = await readJsonBody(req);
          const innings = Number(body.innings);
          const over = Number(body.over);
          const bucket = body.bucket;

          if (!['0-5', '6-10', '11+'].includes(bucket)) {
            return sendJson(res, 400, { error: 'bucket must be one of "0-5", "6-10", or "11+"' });
          }
          if (!Number.isInteger(innings) || innings < 1 || innings > 2) {
            return sendJson(res, 400, { error: 'innings must be 1 or 2' });
          }
          if (!Number.isInteger(over) || over < 1 || over > matchRow.max_overs) {
            return sendJson(res, 400, { error: `over must be an integer between 1 and ${matchRow.max_overs}` });
          }

          db.exec('BEGIN IMMEDIATE');
          let pred;
          try {
            // Re-read match inside transaction to prevent race across over/innings/cycle transitions
            const freshMatch = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
            if (!freshMatch || freshMatch.status === 'completed') {
              db.exec('ROLLBACK');
              return sendJson(res, 409, { error: 'Match is already completed; predictions are locked.' });
            }

            const cycle = freshMatch.cycle || 1;
            const expectedNextOver = getPredictableOver(db, freshMatch);
            if (expectedNextOver === null) {
              db.exec('ROLLBACK');
              return sendJson(res, 409, { error: 'No upcoming over is open for predictions in this innings.' });
            }
            if (innings !== freshMatch.innings || over !== expectedNextOver) {
              db.exec('ROLLBACK');
              return sendJson(res, 409, {
                error: `Predictions are only open for the next over (Innings ${freshMatch.innings}, Over ${expectedNextOver}).`,
              });
            }

            const existing = db
              .prepare('SELECT id FROM predictions WHERE match_id = ? AND cycle = ? AND user_id = ? AND innings = ? AND over_num = ?')
              .get(matchId, cycle, user.id, innings, over);
            if (existing) {
              db.exec('ROLLBACK');
              return sendJson(res, 409, {
                error: `You have already submitted a prediction for Innings ${innings}, Over ${over} in Cycle ${cycle}.`,
              });
            }

            const resInsert = db
              .prepare(`
                INSERT INTO predictions (match_id, cycle, user_id, innings, over_num, bucket)
                VALUES (?, ?, ?, ?, ?, ?)
              `)
              .run(matchId, cycle, user.id, innings, over, bucket);

            pred = db
              .prepare(`
                SELECT id, match_id AS matchId, cycle, innings, over_num AS over, bucket, points, actual_runs AS actualRuns, actual_bucket AS actualBucket, status, created_at AS createdAt
                FROM predictions WHERE id = ?
              `)
              .get(Number(resInsert.lastInsertRowid));
            db.exec('COMMIT');
          } catch (txErr) {
            db.exec('ROLLBACK');
            throw txErr;
          }

          return sendJson(res, 201, { prediction: pred });
        }

        // GET /api/matches/:id/leaderboard
        if (method === 'GET' && sub === 'leaderboard') {
          const cycle = matchRow.cycle || 1;
          return sendJson(res, 200, { leaderboard: getLeaderboard(db, matchId, cycle), cycle });
        }

        // GET /api/matches/:id/summaries
        if (method === 'GET' && sub === 'summaries') {
          const cycle = matchRow.cycle || 1;
          const rows = db
            .prepare(`
              SELECT innings, cycle, highlights_json AS highlightsJson, source, created_at AS createdAt
              FROM innings_summaries
              WHERE match_id = ? AND cycle = ?
              ORDER BY innings ASC
            `)
            .all(matchId, cycle);
          const summaries = rows.map((r) => ({
            innings: r.innings,
            cycle: r.cycle,
            highlights: JSON.parse(r.highlightsJson),
            source: r.source,
            createdAt: r.createdAt,
          }));
          return sendJson(res, 200, { summaries, cycle });
        }

        // GET /api/matches/:id/scorecard
        if (method === 'GET' && sub === 'scorecard') {
          return sendJson(res, 200, { scorecard: getScorecard(db, matchId) });
        }

        // GET /api/matches/:id/insights (deterministic, cached 2s server-side)
        if (method === 'GET' && sub === 'insights') {
          const now = Date.now();
          const cached = insightsCache.get(matchId);
          if (cached && now - cached.ts < 2000) {
            return sendJson(res, 200, { insights: cached.data, cached: true });
          }
          const insights = getMatchInsights(db, matchId);
          insightsCache.set(matchId, { ts: now, data: insights });
          return sendJson(res, 200, { insights, cached: false });
        }

        // GET /api/matches/:id/chat
        if (method === 'GET' && sub === 'chat') {
          const rows = db
            .prepare(`
              SELECT id, match_id AS matchId, user_id AS userId, user_name AS userName, text, created_at AS createdAt
              FROM chat_messages
              WHERE match_id = ?
              ORDER BY id DESC
              LIMIT 50
            `)
            .all(matchId);
          return sendJson(res, 200, { messages: rows.reverse() });
        }

        // POST /api/matches/:id/chat
        if (method === 'POST' && sub === 'chat') {
          const user = authenticateRequest(req, db);
          if (!user) return sendJson(res, 401, { error: 'Authentication required to chat' });

          const body = await readJsonBody(req);
          const text = typeof body.text === 'string' ? body.text.trim() : '';
          if (!text) {
            return sendJson(res, 400, { error: 'Message text is required' });
          }
          if (text.length > 500) {
            return sendJson(res, 400, { error: 'Message text must be 500 characters or fewer' });
          }

          // Reserve sliding-window slot ATOMICALLY & synchronously BEFORE async moderation
          if (!reserveChatSlot(user.id)) {
            return sendJson(res, 429, {
              error: 'Rate limit exceeded: maximum 5 messages per 10 seconds.',
            });
          }

          // Strip HTML tags to prevent XSS/script injection in stored chat
          const safeText = text.replace(/<[^>]*>/g, '').trim();
          if (!safeText) {
            return sendJson(res, 422, { error: 'Message blocked by AI moderation.', moderated: true });
          }

          const mod = await moderateChat(safeText, aiOptions);
          if (!mod.allowed) {
            return sendJson(res, 422, {
              error: mod.reason,
              moderated: true,
            });
          }

          const insertRes = db
            .prepare('INSERT INTO chat_messages (match_id, user_id, user_name, text) VALUES (?, ?, ?, ?)')
            .run(matchId, user.id, user.name, safeText);

          const message = db
            .prepare(`
              SELECT id, match_id AS matchId, user_id AS userId, user_name AS userName, text, created_at AS createdAt
              FROM chat_messages WHERE id = ?
            `)
            .get(Number(insertRes.lastInsertRowid));

          if (wsHub) {
            wsHub.broadcastEvent(matchId, { type: 'chat', message });
          }

          return sendJson(res, 201, { message });
        }

        // POST /api/matches/:id/ask
        if (method === 'POST' && sub === 'ask') {
          if (!checkSlidingWindow(askIpTimestamps, getClientIp(req), 15, 60_000)) {
            return sendJson(res, 429, { error: 'Too many Ask requests. Please wait a moment and try again.' });
          }
          const body = await readJsonBody(req);
          const question = typeof body.question === 'string' ? body.question : '';
          if (!question.trim()) {
            return sendJson(res, 400, { error: 'question is required' });
          }
          if (question.trim().length > 300) {
            return sendJson(res, 400, { error: 'question must be 300 characters or fewer' });
          }
          const result = await answerMatchQuestion(db, matchId, question, aiOptions);
          return sendJson(res, 200, {
            answer: result.answer,
            grounded: result.grounded,
            aiProvider: result.aiProvider || getAiStatus().provider,
            model: result.model || null,
            fallback: Boolean(result.fallback),
            fallbackReason: result.fallbackReason || null,
          });
        }

        // POST /api/matches/:id/simulate (admin only)
        if (method === 'POST' && sub === 'simulate') {
          const user = authenticateRequest(req, db);
          if (!user) return sendJson(res, 401, { error: 'Authentication required' });
          if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin role required' });

          const body = await readJsonBody(req);
          const action = body.action || 'start';

          if (action === 'stop') {
            const state = simulator.stop(matchId);
            wsHub.broadcastEvent(matchId, { type: 'simulator', ...state });
            return sendJson(res, 200, state);
          }

          if (action === 'step') {
            const stepped = simulator.step(matchId);
            if (!stepped) {
              return sendJson(res, 409, { error: 'Match is already completed' });
            }
            return sendJson(res, 200, { running: simulator.isRunning(matchId), ...stepped });
          }

          const state = simulator.start(matchId, body.intervalMs);
          wsHub.broadcastEvent(matchId, { type: 'simulator', ...state });
          return sendJson(res, 200, state);
        }
      }

      // Serve static frontend files
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
        const fullPath = path.join(publicDir, safePath);

        if (!fullPath.startsWith(publicDir)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }

        let targetFile = fullPath;
        if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
          targetFile = path.join(publicDir, 'index.html');
        }

        if (fs.existsSync(targetFile)) {
          const ext = path.extname(targetFile);
          const mime = MIME_TYPES[ext] || 'application/octet-stream';
          const content = fs.readFileSync(targetFile);
          res.writeHead(200, { 'Content-Type': mime });
          res.end(content);
          return;
        }
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err.statusCode || 500;
      return sendJson(res, status, { error: err.message || 'Internal server error' });
    }
  };
}

module.exports = {
  createRouter,
};
