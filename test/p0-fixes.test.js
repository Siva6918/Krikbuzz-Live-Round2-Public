const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { createApp } = require('../server');
const {
  recordBall,
  startNextMatchCycle,
  getScorecard,
  getMatchInsights,
  pruneOldBalls,
} = require('../src/matchEngine');
const {
  answerMatchQuestion,
  buildMatchFacts,
  validateAnswerTuples,
  generateInningsSummaryHighlightsLocal,
} = require('../src/ai');
const { isAllowedPushEndpoint } = require('../src/push');
const { WebSocketHub } = require('../src/ws');
const { initDb } = require('../src/db');

describe('P0 Fixes Regression Suite', () => {
  const apps = [];
  afterEach(() => {
    while (apps.length) {
      const a = apps.pop();
      try { a.close(); } catch {}
    }
  });

  test('P0-1: WS async replay includes sentAt, enforces replay_limited cap, and preserves order', async () => {
    const db = initDb(':memory:');
    const wsHub = new WebSocketHub(db, { maxReplayBalls: 100, replayBatchSize: 25 });
    const http = require('node:http');
    const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
    server.on('upgrade', (req, socket) => wsHub.handleUpgrade(req, socket));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    try {
      // Insert 120 balls into demo match (seed already has 6 -> total 126)
      for (let i = 0; i < 120; i++) {
        recordBall(
          db,
          1,
          { batsman: 'Aarav Kulkarni', nonStriker: 'Devansh Rao', bowler: 'Nakul Bhasin', batsmanRuns: 1 },
          null,
          {},
          null,
          { suppressWs: true, suppressPush: true, suppressAi: true }
        );
      }

      const messages = [];
      await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
        ws.addEventListener('message', (ev) => {
          messages.push(JSON.parse(ev.data));
        });
        setTimeout(() => {
          ws.close();
          resolve();
        }, 400);
      });

      const balls = messages.filter((m) => m.type === 'ball');
      const limited = messages.find((m) => m.type === 'replay_limited');
      assert.equal(balls.length, 100, 'Expected replay capped at maxReplayBalls=100');
      assert.ok(balls.every((b) => typeof b.sentAt === 'number'), 'Every ball must include sentAt');
      assert.ok(balls.every((b, idx) => idx === 0 || b.seq > balls[idx - 1].seq), 'Strictly ascending seq');
      assert.ok(limited, 'Expected replay_limited control event');
      assert.equal(limited.nextSince, 100);
      assert.equal(limited.headSeq, 126);
    } finally {
      wsHub.closeAll();
      server.close();
      db.close();
    }
  });

  test('P0-2: Durable match_sequences, permanent history retention, and gzip REST /balls pagination', async () => {
    const app = createApp({ dbPath: ':memory:' });
    apps.push(app);
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${app.server.address().port}`;

    // Verify match_sequences table tracks monotonic seq across cycles
    const seqBefore = app.db.prepare('SELECT last_seq FROM match_sequences WHERE match_id = 1').get().last_seq;
    assert.equal(seqBefore, 6);

    // Confirm pruneOldBalls does NOT delete rows even if created_at is > 3 days old
    app.db.prepare("UPDATE balls SET created_at = datetime('now', '-10 days') WHERE match_id = 1").run();
    const pruneRes = pruneOldBalls(app.db);
    assert.equal(pruneRes.deleted, 0);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS cnt FROM balls WHERE match_id = 1').get().cnt, 6);

    // Start new cycle and add 40 balls -> seq continues from 7..46
    startNextMatchCycle(app.db, 1, null);
    for (let i = 0; i < 40; i++) {
      recordBall(app.db, 1, { batsman: 'Devansh Rao', bowler: 'Nakul Bhasin', batsmanRuns: 1 }, null, {}, null, {
        suppressWs: true, suppressPush: true, suppressAi: true,
      });
    }
    const seqAfter = app.db.prepare('SELECT last_seq FROM match_sequences WHERE match_id = 1').get().last_seq;
    assert.equal(seqAfter, 46);

    // Verify REST /balls returns hasMore, nextSince, and gzip when Accept-Encoding: gzip is set
    const res = await fetch(`${url}/api/matches/demo/balls?since=0`, {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.balls.length, 46);
    assert.equal(body.hasMore, false);
    assert.equal(body.nextSince, 46);

    // Verify raw gzip response via node:http
    const http = require('node:http');
    const rawResp = await new Promise((resolve, reject) => {
      http.get(`${url}/api/matches/demo/balls?since=0`, { headers: { 'Accept-Encoding': 'gzip' } }, (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({ headers: r.headers, buf: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
    assert.equal(rawResp.headers['content-encoding'], 'gzip');
    const parsed = JSON.parse(zlib.gunzipSync(rawResp.buf).toString('utf8'));
    assert.equal(parsed.balls.length, 46);
  });

  test('P0-3: Second-listed team batting first shows authoritative team on scorecard, insights, and summary', () => {
    const db = initDb(':memory:');
    try {
      // Coastal Titans (teamB) bats FIRST in cycle 2!
      const m = startNextMatchCycle(db, 1, null, { batFirst: 'Coastal Titans' });
      assert.equal(m.innings1Team, 'Coastal Titans');
      assert.equal(m.innings1TeamShort, 'CTI');
      assert.equal(m.innings2Team, 'Royal Strikers');
      assert.equal(m.innings2TeamShort, 'RST');
      assert.equal(m.battingTeam, 'Coastal Titans');

      recordBall(db, 1, { batsman: 'Nakul Bhasin', bowler: 'Aarav Kulkarni', batsmanRuns: 4 }, null, {}, null, {
        suppressWs: true, suppressPush: true, suppressAi: true,
      });

      const sc = getScorecard(db, 1);
      assert.equal(sc.innings1Team, 'Coastal Titans');
      assert.equal(sc.innings[0].battingTeam, 'Coastal Titans');
      assert.equal(sc.innings[0].battingTeamShort, 'CTI');
      assert.equal(sc.innings[0].bowlingTeam, 'Royal Strikers');

      const ins = getMatchInsights(db, 1);
      assert.equal(ins.battingTeam, 'Coastal Titans');
      assert.equal(ins.battingTeamShort, 'CTI');

      const sum = generateInningsSummaryHighlightsLocal(db, 1, 2, 1);
      assert.ok(sum.highlights[0].startsWith('Coastal Titans '), `Expected Coastal Titans, got: ${sum.highlights[0]}`);
    } finally {
      db.close();
    }
  });

  test('P0-4: LLM-as-planner grounding rejects (a) wrong team, (b) invented player, (c) invented runs, (d) unrelated question', async () => {
    const db = initDb(':memory:');
    try {
      const facts = buildMatchFacts(db, 1);
      // Direct tuple validator checks
      // (a) Aarav Kulkarni belongs to Royal Strikers, NOT Coastal Titans
      assert.equal(validateAnswerTuples('Aarav Kulkarni of Coastal Titans scored 4 runs.', facts), false);
      // (b) Invented player / player from unrelated franchise
      assert.equal(validateAnswerTuples('Z. Phantom scored 12 runs.', facts), false);
      // (c) Wrong run total paired with real player (Aarav Kulkarni actually has 4 runs in seed)
      assert.equal(validateAnswerTuples('Aarav Kulkarni scored 99 runs.', facts), false);
      // Correct tuple passes
      assert.equal(validateAnswerTuples('Aarav Kulkarni (Royal Strikers) has scored 4 runs off 3 balls.', facts), true);

      // (a) Mock Gemini planner pairing real player with WRONG team -> rejected and falls back safely
      const wrongTeamRes = await answerMatchQuestion(db, 1, 'How many runs has Aarav Kulkarni scored?', {
        apiKey: 'mock-key',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return { candidates: [{ content: { parts: [{ text: JSON.stringify({ intent: 'player_stat', player: 'Aarav Kulkarni', team: 'Coastal Titans' }) }] } }] };
          },
        }),
      });
      assert.equal(wrongTeamRes.fallback, true);
      assert.equal(wrongTeamRes.fallbackReason, 'factual_validation_failed');
      assert.match(wrongTeamRes.answer, /Aarav Kulkarni/);

      // (b) Mock Gemini planner inventing an unknown player -> rejected and falls back
      const inventedPlayerRes = await answerMatchQuestion(db, 1, 'Who is the top scorer?', {
        apiKey: 'mock-key',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return { candidates: [{ content: { parts: [{ text: JSON.stringify({ intent: 'player_stat', player: 'Fake Cricketer', team: null }) }] } }] };
          },
        }),
      });
      assert.equal(inventedPlayerRes.fallback, true);
      assert.equal(inventedPlayerRes.fallbackReason, 'factual_validation_failed');

      // (c) Legacy free-text response containing invented run total -> rejected (legacy path removed)
      const inventedRunsRes = await answerMatchQuestion(db, 1, 'Who is the top scorer?', {
        apiKey: 'mock-key',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return { candidates: [{ content: { parts: [{ text: JSON.stringify({ grounded: true, answer: 'Aarav Kulkarni scored 500 runs off 3 balls.' }) }] } }] };
          },
        }),
      });
      assert.equal(inventedRunsRes.fallback, true);
      assert.equal(inventedRunsRes.fallbackReason, 'invalid_json');
      assert.doesNotMatch(inventedRunsRes.answer, /500/);

      // (d) Unrelated question refused immediately without hitting model
      let hitModel = false;
      const unrelatedRes = await answerMatchQuestion(db, 1, 'What is the weather and politics forecast tomorrow?', {
        apiKey: 'mock-key',
        fetchImpl: async () => { hitModel = true; return { ok: true, status: 200, async json() { return {}; } }; },
      });
      assert.equal(unrelatedRes.grounded, false);
      assert.equal(hitModel, false);
    } finally {
      db.close();
    }
  });

  test('P1-4: Push subscribe enforces HTTPS allowlist and requires VAPID config', async () => {
    assert.equal(isAllowedPushEndpoint('http://fcm.googleapis.com/fcm/send/abc'), false);
    assert.equal(isAllowedPushEndpoint('https://evil.attacker.example/hook'), false);
    assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc'), true);
    assert.equal(isAllowedPushEndpoint('https://web.push.apple.com/xyz'), true);

    const app = createApp({ dbPath: ':memory:' });
    apps.push(app);
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${app.server.address().port}`;
    const res = await fetch(`${url}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'a', auth: 'b' } },
      }),
    });
    assert.equal(res.status, 503, 'Push must be disabled unless VAPID keys are configured');
  });
});
