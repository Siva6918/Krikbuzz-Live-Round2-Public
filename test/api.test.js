const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const crypto = require('node:crypto');
const { createApp } = require('../server');

// Minimal RFC 6455 WebSocket client for integration testing
function connectWs(port, pathWithQuery) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(
        [
          `GET ${pathWithQuery} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '\r\n',
        ].join('\r\n')
      );
    });

    let handshakeDone = false;
    let rawBuffer = Buffer.alloc(0);
    const messages = [];
    const waiters = [];

    function dispatchMessage(msg) {
      if (waiters.length > 0) {
        const w = waiters.shift();
        w(msg);
      } else {
        messages.push(msg);
      }
    }

    function parseServerFrames() {
      while (rawBuffer.length >= 2) {
        const opcode = rawBuffer[0] & 0x0f;
        let len = rawBuffer[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (rawBuffer.length < 4) return;
          len = rawBuffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (rawBuffer.length < 10) return;
          len = Number(rawBuffer.readBigUInt64BE(2));
          offset = 10;
        }
        if (rawBuffer.length < offset + len) return;
        const payload = rawBuffer.subarray(offset, offset + len);
        rawBuffer = rawBuffer.subarray(offset + len);

        if (opcode === 0x1) {
          try {
            dispatchMessage(JSON.parse(payload.toString('utf8')));
          } catch {
            // ignore
          }
        }
      }
    }

    socket.on('data', (chunk) => {
      rawBuffer = Buffer.concat([rawBuffer, chunk]);
      if (!handshakeDone) {
        const idx = rawBuffer.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const headerText = rawBuffer.subarray(0, idx).toString('utf8');
        if (!headerText.startsWith('HTTP/1.1 101')) {
          reject(new Error(`WebSocket handshake failed: ${headerText}`));
          socket.destroy();
          return;
        }
        handshakeDone = true;
        rawBuffer = rawBuffer.subarray(idx + 4);
        resolve({
          socket,
          nextMessage(timeoutMs = 2000) {
            if (messages.length > 0) return Promise.resolve(messages.shift());
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(new Error('Timed out waiting for WS message')), timeoutMs);
              waiters.push((msg) => {
                clearTimeout(t);
                res(msg);
              });
            });
          },
          close() {
            socket.destroy();
          },
        });
      }
      if (handshakeDone && rawBuffer.length > 0) {
        parseServerFrames();
      }
    });

    socket.on('error', reject);
  });
}

describe('Krikbuzz Live API & Realtime Contract', () => {
  let app;
  let baseUrl;
  let port;
  let adminToken;
  let fanToken;
  let fan2Token;
  let fan3Token;

  before(async () => {
    app = createApp({ dbPath: ':memory:' });
    await new Promise((resolve) => {
      app.server.listen(0, '127.0.0.1', () => {
        port = app.server.address().port;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(() => {
    app.close();
  });

  async function reqJson(path, options = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }

  test('1. Health endpoint returns { status: "ok" }', async () => {
    const res = await reqJson('/api/health');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: 'ok' });
  });

  test('2. Auth signup, login, and role enforcement', async () => {
    // Signup new fan
    const signup = await reqJson('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email: 'newfan@example.com', password: 'secret123', name: 'New Fan' }),
    });
    assert.equal(signup.status, 201);
    assert.ok(signup.body.token);
    assert.equal(signup.body.user.role, 'fan');
    fan3Token = signup.body.token;

    // Duplicate signup -> 409
    const dup = await reqJson('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email: 'newfan@example.com', password: 'secret123', name: 'Dup' }),
    });
    assert.equal(dup.status, 409);

    // Invalid login -> 401
    const badLogin = await reqJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'fan@krikbuzz.live', password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    // Demo fan login
    const fanLogin = await reqJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'fan@krikbuzz.live', password: 'fan123' }),
    });
    assert.equal(fanLogin.status, 200);
    fanToken = fanLogin.body.token;

    // Demo fan 2 login
    const fan2Login = await reqJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'priya@krikbuzz.live', password: 'priya123' }),
    });
    assert.equal(fan2Login.status, 200);
    fan2Token = fan2Login.body.token;

    // Demo admin login
    const adminLogin = await reqJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'admin@krikbuzz.live', password: 'admin123' }),
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.body.user.role, 'admin');
    adminToken = adminLogin.body.token;

    // Simulate endpoint role enforcement
    const unauthSim = await reqJson('/api/matches/1/simulate', { method: 'POST', body: '{}' });
    assert.equal(unauthSim.status, 401);

    const fanSim = await reqJson('/api/matches/1/simulate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
      body: '{}',
    });
    assert.equal(fanSim.status, 403);
  });

  test('3. Matches, balls since seq, and legal-ball-only overs scoring', async () => {
    const mRes = await reqJson('/api/matches');
    assert.equal(mRes.status, 200);
    assert.ok(mRes.body.matches.length >= 2);
    const m1 = mRes.body.matches[0];
    assert.equal(m1.runs, 9);
    assert.equal(m1.overs, '1.0');

    // ?since=4 returns seq 5 and 6
    const sinceRes = await reqJson('/api/matches/1/balls?since=4');
    assert.equal(sinceRes.status, 200);
    assert.deepEqual(
      sinceRes.body.balls.map((b) => b.seq),
      [5, 6]
    );
  });

  test('4. Predictions lock on over start, one per fan per over, and score 10/3/0', async () => {
    // Over 1 is already completed -> locked (409)
    const locked = await reqJson('/api/matches/1/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });
    assert.equal(locked.status, 409);

    // Invalid bucket -> 400
    const badBucket = await reqJson('/api/matches/1/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '100+' }),
    });
    assert.equal(badBucket.status, 400);

    // Fan 1 predicts 6-10 for Over 2 (exact if Over 2 totals 7 runs)
    const p1 = await reqJson('/api/matches/1/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '6-10' }),
    });
    assert.equal(p1.status, 201);

    // Duplicate prediction by Fan 1 for Over 2 -> 409
    const p1Dup = await reqJson('/api/matches/1/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '0-5' }),
    });
    assert.equal(p1Dup.status, 409);

    // Fan 2 predicts 11+ (adjacent to 6-10 -> 3 pts)
    const p2 = await reqJson('/api/matches/1/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan2Token}` },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '11+' }),
    });
    assert.equal(p2.status, 201);

    // Fan 3 predicts 0-5 (adjacent to 6-10 -> 3 pts)
    const p3 = await reqJson('/api/matches/1/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan3Token}` },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '0-5' }),
    });
    assert.equal(p3.status, 201);

    // Bowl 1 wide + 6 legal balls in Over 2 totaling 7 runs (bucket 6-10)
    const wideRes = await reqJson('/api/matches/1/balls', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ batsman: 'V. Kohli', bowler: 'M. Shami', batsmanRuns: 0, extras: 1, extraType: 'wide' }),
    });
    assert.equal(wideRes.status, 201);
    assert.equal(wideRes.body.match.overs, '1.0'); // Wide must NOT increment overs!
    assert.equal(wideRes.body.match.runs, 10);
    assert.equal(wideRes.body.match.predictableOver, 3); // Over 2 started -> next predictable over is Over 3
    assert.equal(wideRes.body.match.currentOverLocked, true);

    // Now Over 2 has started, so another fan trying to predict Over 2 gets 409
    const latePred = await reqJson('/api/matches/1/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '6-10' }),
    });
    assert.equal(latePred.status, 409);

    // Bowl 6 legal balls of 1 run each (6 more runs -> 7 total in Over 2 -> bucket 6-10)
    for (let i = 0; i < 6; i++) {
      const bRes = await reqJson('/api/matches/1/balls', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ batsman: 'V. Kohli', bowler: 'M. Shami', batsmanRuns: 1, extras: 0 }),
      });
      assert.equal(bRes.status, 201);
    }

    const lb = await reqJson('/api/matches/1/leaderboard');
    assert.equal(lb.status, 200);
    const fan1Entry = lb.body.leaderboard.find((e) => e.name === 'Aarav Sharma');
    const fan2Entry = lb.body.leaderboard.find((e) => e.name === 'Priya Nair');
    const fan3Entry = lb.body.leaderboard.find((e) => e.name === 'New Fan');
    assert.equal(fan1Entry.points, 20); // 10 from Over 1 + 10 from Over 2
    assert.equal(fan2Entry.points, 6); // 3 from Over 1 + 3 from Over 2
    assert.equal(fan3Entry.points, 3); // 3 from Over 2
  });

  test('5. WebSocket realtime fan-out and reconnect replay in order', async () => {
    // Connect with since=11 (seq 12 and 13 exist from Over 2)
    const ws1 = await connectWs(port, '/ws?matchId=1&since=11');
    const m1 = await ws1.nextMessage();
    const m2 = await ws1.nextMessage();
    assert.equal(m1.type, 'ball');
    assert.equal(m1.seq, 12);
    assert.equal(m2.type, 'ball');
    assert.equal(m2.seq, 13);

    // Bowl a new live ball (seq 14) and verify fan-out within 1s
    const start = Date.now();
    await reqJson('/api/matches/1/balls', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ batsman: 'R. Sharma', bowler: 'J. Bumrah', batsmanRuns: 6, extras: 0 }),
    });

    let liveBall = null;
    while (!liveBall) {
      const msg = await ws1.nextMessage(1000);
      if (msg.type === 'ball') liveBall = msg;
    }
    assert.ok(Date.now() - start < 1000);
    assert.equal(liveBall.seq, 14);
    assert.equal(liveBall.batsmanRuns, 6);
    assert.ok(liveBall.match, 'WS ball event includes updated match state for same-frame scorecard sync');
    assert.equal(liveBall.match.overs, '2.1');
    assert.equal(liveBall.match.predictableOver, 4);
    assert.equal(liveBall.match.currentOverLocked, true);
    ws1.close();

    // Simulate reconnect with since=12 -> gets 13, 14 in order
    const ws2 = await connectWs(port, '/ws?matchId=1&since=12');
    const r1 = await ws2.nextMessage();
    const r2 = await ws2.nextMessage();
    assert.equal(r1.seq, 13);
    assert.equal(r2.seq, 14);
    ws2.close();
  });

  test('6. Fan chat AI moderation (422) and rate limit (5 msgs / 10s -> 429)', async () => {
    // Abusive message -> 422
    const abused = await reqJson('/api/matches/1/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'You are an idiot and pathetic loser' }),
    });
    assert.equal(abused.status, 422);
    assert.equal(abused.body.moderated, true);

    // 5 valid messages succeed, 6th returns 429
    for (let i = 1; i <= 5; i++) {
      const ok = await reqJson('/api/matches/1/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fanToken}` },
        body: JSON.stringify({ text: `Great shot #${i}!` }),
      });
      assert.equal(ok.status, 201);
    }
    const limited = await reqJson('/api/matches/1/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'Message 6 should be rate limited' }),
    });
    assert.equal(limited.status, 429);
  });

  test('7. Ask the Match answers from stored data and refuses unanswerable questions', async () => {
    const topScorer = await reqJson('/api/matches/1/ask', {
      method: 'POST',
      body: JSON.stringify({ question: 'Who is the top scorer?' }),
    });
    assert.equal(topScorer.status, 200);
    assert.equal(topScorer.body.grounded, true);
    assert.match(topScorer.body.answer, /R\. Sharma|V\. Kohli/);

    const unknown = await reqJson('/api/matches/1/ask', {
      method: 'POST',
      body: JSON.stringify({ question: 'What will the weather be like tomorrow?' }),
    });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.grounded, false);
    assert.match(unknown.body.answer, /cannot answer/i);
  });

  test('8. Admin simulator produces at least one ball every 3 seconds', async () => {
    const startRes = await reqJson('/api/matches/2/simulate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'start', intervalMs: 600 }),
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.body.running, true);

    await new Promise((r) => setTimeout(r, 1500));

    const stopRes = await reqJson('/api/matches/2/simulate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'stop' }),
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.body.running, false);

    const ballsRes = await reqJson('/api/matches/2/balls?since=0');
    assert.equal(ballsRes.status, 200);
    assert.ok(ballsRes.body.balls.length >= 2, `Expected >= 2 simulated balls, got ${ballsRes.body.balls.length}`);
  });

  test('9. Public production mode disables default admin seeding and enforces privileged bounds', async () => {
    // Privileged /balls rejects unauth, fan, and out-of-range runs
    const unauthBall = await reqJson('/api/matches/1/balls', {
      method: 'POST',
      body: JSON.stringify({ batsman: 'V. Kohli', bowler: 'M. Shami', batsmanRuns: 1 }),
    });
    assert.equal(unauthBall.status, 401);

    const fanBall = await reqJson('/api/matches/1/balls', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ batsman: 'V. Kohli', bowler: 'M. Shami', batsmanRuns: 1 }),
    });
    assert.equal(fanBall.status, 403);

    const badRuns = await reqJson('/api/matches/1/balls', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ batsman: 'V. Kohli', bowler: 'M. Shami', batsmanRuns: -5 }),
    });
    assert.equal(badRuns.status, 400);

    const longAsk = await reqJson('/api/matches/1/ask', {
      method: 'POST',
      body: JSON.stringify({ question: 'a'.repeat(301) }),
    });
    assert.equal(longAsk.status, 400);

    // Production mode check without ALLOW_DEMO_ADMIN or SEED_DEMO_FANS
    const prevEnv = process.env.NODE_ENV;
    const prevBoot = process.env.ADMIN_BOOTSTRAP_TOKEN;
    process.env.NODE_ENV = 'production';
    process.env.ADMIN_BOOTSTRAP_TOKEN = 'test-bootstrap-secret-99';
    const prodApp = createApp({ dbPath: ':memory:' });
    await new Promise((resolve) => prodApp.server.listen(0, '127.0.0.1', resolve));
    const prodUrl = `http://127.0.0.1:${prodApp.server.address().port}`;
    try {
      const adminAttempt = await fetch(`${prodUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@krikbuzz.live', password: 'admin123' }),
      });
      assert.equal(adminAttempt.status, 401);

      // Seeded demo fan password is NOT present in production
      const fanAttempt = await fetch(`${prodUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'fan@krikbuzz.live', password: 'fan123' }),
      });
      assert.equal(fanAttempt.status, 401);

      const aiStatus = await fetch(`${prodUrl}/api/ai/status`).then((r) => r.json());
      assert.equal(aiStatus.demoAdminEnabled, false);
      assert.equal(aiStatus.demoFanEnabled, false);

      // Bootstrap admin with wrong token -> 403
      const badBoot = await fetch(`${prodUrl}/api/auth/bootstrap-admin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'ops@example.com', password: 'StrongPassword123', bootstrapToken: 'wrong' }),
      });
      assert.equal(badBoot.status, 403);

      // Bootstrap admin with valid token -> 201 and can run /simulate
      const okBoot = await fetch(`${prodUrl}/api/auth/bootstrap-admin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'ops@example.com', password: 'StrongPassword123', name: 'Prod Ops', bootstrapToken: 'test-bootstrap-secret-99' }),
      });
      assert.equal(okBoot.status, 201);
      const bootData = await okBoot.json();
      assert.equal(bootData.user.role, 'admin');

      const simStep = await fetch(`${prodUrl}/api/matches/1/simulate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bootData.token}` },
        body: JSON.stringify({ action: 'step' }),
      });
      assert.equal(simStep.status, 200);

      // Second bootstrap attempt -> 409
      const dupBoot = await fetch(`${prodUrl}/api/auth/bootstrap-admin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'ops2@example.com', password: 'StrongPassword123', bootstrapToken: 'test-bootstrap-secret-99' }),
      });
      assert.equal(dupBoot.status, 409);
    } finally {
      prodApp.close();
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
      if (prevBoot === undefined) delete process.env.ADMIN_BOOTSTRAP_TOKEN;
      else process.env.ADMIN_BOOTSTRAP_TOKEN = prevBoot;
    }
  });

  test('10. Scorecard accuracy and Ask/Auth rate limits (429)', async () => {
    const scRes = await reqJson('/api/matches/1/scorecard');
    assert.equal(scRes.status, 200);
    assert.ok(scRes.body.scorecard.innings.length >= 1);
    const inn1 = scRes.body.scorecard.innings[0];
    assert.ok(inn1.batting.some((b) => b.name === 'R. Sharma' && b.runs >= 11));
    assert.ok(inn1.bowling.some((bw) => bw.name === 'J. Bumrah'));

    // Ask rate limit (15 / 60s per IP) using distinct X-Forwarded-For header
    for (let i = 0; i < 15; i++) {
      const ok = await reqJson('/api/matches/1/ask', {
        method: 'POST',
        headers: { 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ question: 'Score?' }),
      });
      assert.equal(ok.status, 200);
    }
    const limitedAsk = await reqJson('/api/matches/1/ask', {
      method: 'POST',
      headers: { 'X-Forwarded-For': '203.0.113.10' },
      body: JSON.stringify({ question: 'Score?' }),
    });
    assert.equal(limitedAsk.status, 429);

    // Auth rate limit (25 / 60s per IP)
    for (let i = 0; i < 25; i++) {
      const r = await reqJson('/api/auth/login', {
        method: 'POST',
        headers: { 'X-Forwarded-For': '203.0.113.20' },
        body: JSON.stringify({ email: 'fan@krikbuzz.live', password: 'wrong' }),
      });
      assert.equal(r.status, 401);
    }
    const limitedAuth = await reqJson('/api/auth/login', {
      method: 'POST',
      headers: { 'X-Forwarded-For': '203.0.113.20' },
      body: JSON.stringify({ email: 'fan@krikbuzz.live', password: 'wrong' }),
    });
    assert.equal(limitedAuth.status, 429);
  });

  test('11. Literal demo slug works in REST and WebSocket, and next-over-only predictions enforced', async () => {
    const demoBalls = await reqJson('/api/matches/demo/balls?since=0');
    assert.equal(demoBalls.status, 200);
    assert.ok(demoBalls.body.balls.length >= 6);

    const demoWs = await connectWs(port, '/ws?matchId=demo&since=12');
    const first = await demoWs.nextMessage();
    assert.equal(first.type, 'ball');
    assert.equal(first.seq, 13);
    demoWs.close();

    // Arbitrary far-future over (over 15 when next over is 4) -> rejected with 409
    const farOver = await reqJson('/api/matches/demo/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 15, bucket: '6-10' }),
    });
    assert.equal(farOver.status, 409);
  });

  test('12. Simulator auto-starts, loops across completed cycles, and retains increasing seq', async () => {
    const { startNextMatchCycle } = require('../src/matchEngine');
    const loopApp = createApp({ dbPath: ':memory:', autoStartSimulator: true });
    try {
      assert.equal(loopApp.simulator.isRunning(1), true);
      loopApp.simulator.stop(1);

      const beforeBalls = loopApp.db.prepare('SELECT COUNT(*) AS cnt, MAX(seq) AS maxSeq FROM balls WHERE match_id = 1').get();
      startNextMatchCycle(loopApp.db, 1, loopApp.wsHub);
      const stepped = loopApp.simulator.step(1);

      assert.equal(stepped.match.cycle, 2);
      assert.equal(stepped.ball.seq, beforeBalls.maxSeq + 1);
      const afterCount = loopApp.db.prepare('SELECT COUNT(*) AS cnt FROM balls WHERE match_id = 1').get().cnt;
      assert.equal(afterCount, beforeBalls.cnt + 1);
    } finally {
      loopApp.close();
    }
  });
});
