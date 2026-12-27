const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { createApp } = require('../server');
const { encodeCommand, RespParser, parseRedisUrl, RedisPubSubBus } = require('../src/redisPubSub');
const { recordBall } = require('../src/matchEngine');

function encodeBulk(str) {
  const b = Buffer.from(str, 'utf8');
  return Buffer.concat([Buffer.from(`$${b.length}\r\n`), b, Buffer.from('\r\n')]);
}

function encodeMessageFrame(channel, message) {
  return Buffer.concat([
    Buffer.from('*3\r\n'),
    encodeBulk('message'),
    encodeBulk(channel),
    encodeBulk(message),
  ]);
}

// Minimal in-process RESP2 server over real TCP for deterministic G1 testing
function startMockRedisServer() {
  const subscribers = new Map(); // channel -> Set<socket>
  const kv = new Map(); // key -> { value, expiresAt }
  const sockets = new Set();

  function getLive(key) {
    const entry = kv.get(key);
    if (!entry) return null;
    if (entry.expiresAt && Date.now() >= entry.expiresAt) {
      kv.delete(key);
      return null;
    }
    return entry.value;
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    const parser = new RespParser();

    socket.on('data', (chunk) => {
      const cmds = parser.push(chunk);
      for (const cmd of cmds) {
        if (!Array.isArray(cmd) || cmd.length === 0) continue;
        const op = String(cmd[0]).toUpperCase();

        if (op === 'PING') {
          socket.write('+PONG\r\n');
        } else if (op === 'AUTH' || op === 'SELECT') {
          socket.write('+OK\r\n');
        } else if (op === 'SUBSCRIBE') {
          const ch = cmd[1];
          if (!subscribers.has(ch)) subscribers.set(ch, new Set());
          subscribers.get(ch).add(socket);
          socket.write(
            Buffer.concat([Buffer.from('*3\r\n'), encodeBulk('subscribe'), encodeBulk(ch), Buffer.from(':1\r\n')])
          );
        } else if (op === 'PUBLISH') {
          const ch = cmd[1];
          const msg = cmd[2];
          const subs = subscribers.get(ch) || new Set();
          const frame = encodeMessageFrame(ch, msg);
          let count = 0;
          for (const sub of subs) {
            if (!sub.destroyed) {
              sub.write(frame);
              count += 1;
            }
          }
          socket.write(`:${count}\r\n`);
        } else if (op === 'SET') {
          const key = cmd[1];
          const val = cmd[2];
          const flags = cmd.slice(3).map((x) => String(x).toUpperCase());
          const nx = flags.includes('NX');
          const pxIdx = flags.indexOf('PX');
          const px = pxIdx !== -1 ? Number(cmd[3 + pxIdx + 1]) : 0;
          if (nx && getLive(key) !== null) {
            socket.write('$-1\r\n');
          } else {
            kv.set(key, { value: val, expiresAt: px > 0 ? Date.now() + px : 0 });
            socket.write('+OK\r\n');
          }
        } else if (op === 'EVAL') {
          const script = String(cmd[1]);
          const key = cmd[3];
          const expected = cmd[4];
          const cur = getLive(key);
          if (script.includes('pexpire')) {
            const ttl = Number(cmd[5]);
            if (cur === expected) {
              kv.set(key, { value: cur, expiresAt: Date.now() + ttl });
              socket.write(':1\r\n');
            } else {
              socket.write(':0\r\n');
            }
          } else if (script.includes('del')) {
            if (cur === expected) {
              kv.delete(key);
              socket.write(':1\r\n');
            } else {
              socket.write(':0\r\n');
            }
          } else {
            socket.write(':0\r\n');
          }
        } else {
          socket.write('-ERR unsupported command\r\n');
        }
      }
    });

    socket.on('close', () => {
      sockets.delete(socket);
      for (const subs of subscribers.values()) subs.delete(socket);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `redis://127.0.0.1:${addr.port}`,
        publishRaw(channel, raw) {
          const frame = encodeMessageFrame(channel, raw);
          for (const sub of subscribers.get(channel) || new Set()) {
            if (!sub.destroyed) sub.write(frame);
          }
        },
        close() {
          for (const s of sockets) s.destroy();
          return new Promise((res) => server.close(res));
        },
      });
    });
  });
}

function connectWs(baseUrl, matchId, since = 0) {
  const wsUrl = baseUrl.replace(/^http/, 'ws') + `/ws?matchId=${matchId}&since=${since}`;
  const ws = new WebSocket(wsUrl);
  const messages = [];
  ws.addEventListener('message', (ev) => {
    messages.push(JSON.parse(ev.data));
  });
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve({ ws, messages }), { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
}

async function waitFor(fn, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

test('G1 RESP2 codec handles chunked streams, UTF-8, and Redis URL parsing', () => {
  const encoded = encodeCommand(['PUBLISH', 'krikbuzz:events', 'Six! 🏏']);
  const parser = new RespParser();
  const out = [];
  // Feed 1 byte at a time to verify streaming chunk boundary safety
  for (let i = 0; i < encoded.length; i++) {
    out.push(...parser.push(encoded.subarray(i, i + 1)));
  }
  assert.deepEqual(out, [['PUBLISH', 'krikbuzz:events', 'Six! 🏏']]);

  const parsed = parseRedisUrl('rediss://default:s3cr3t@redis.example.com:6380/2');
  assert.equal(parsed.tls, true);
  assert.equal(parsed.host, 'redis.example.com');
  assert.equal(parsed.port, 6380);
  assert.equal(parsed.username, 'default');
  assert.equal(parsed.password, 's3cr3t');
  assert.equal(parsed.db, 2);
});

test('G1: 2-instance Redis Pub/Sub fan-out, dedup, per-match isolation, and single-leader election', async () => {
  const mockRedis = await startMockRedisServer();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-g1-'));
  const dbPathA = path.join(tmpDir, 'shared.sqlite');
  const appA = createApp({ dbPath: dbPathA, redisUrl: mockRedis.url, instanceId: 'inst-A', autoStartSimulator: false });
  const appB = createApp({ dbPath: dbPathA, redisUrl: mockRedis.url, instanceId: 'inst-B', autoStartSimulator: false });

  await Promise.all([
    new Promise((r) => appA.server.listen(0, '127.0.0.1', r)),
    new Promise((r) => appB.server.listen(0, '127.0.0.1', r)),
  ]);
  const urlA = `http://127.0.0.1:${appA.server.address().port}`;
  const urlB = `http://127.0.0.1:${appB.server.address().port}`;

  try {
    // Wait for both Redis buses to finish subscribing
    const connected = await waitFor(
      () => appA.redisBus.getStatus().connected && appB.redisBus.getStatus().connected
    );
    assert.equal(connected, true, 'both instances must connect to Redis');

    // Health stays strictly { status: "ok" } while /api/realtime/status exposes cluster details
    const hRes = await fetch(`${urlA}/api/health`).then((r) => r.json());
    assert.deepEqual(hRes, { status: 'ok' });
    const stA = await fetch(`${urlA}/api/realtime/status`).then((r) => r.json());
    assert.equal(stA.mode, 'redis-pubsub');
    assert.equal(stA.connected, true);

    // Leader election: only ONE instance acquires leadership
    const aWon = await appA.redisBus.tryAcquireOrRenewLeader();
    const bWon = await appB.redisBus.tryAcquireOrRenewLeader();
    assert.equal(aWon, true);
    assert.equal(bWon, false);
    // Leader renews cleanly
    assert.equal(await appA.redisBus.tryAcquireOrRenewLeader(), true);

    // Connect WS client to Instance A (match 1) and Instance B (match 1 & match 2)
    const headSeq = appA.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM balls WHERE match_id = 1').get().s;
    const cA = await connectWs(urlA, '1', headSeq);
    const cB1 = await connectWs(urlB, '1', headSeq);
    // Create a second match on both DBs for per-match isolation check
    appA.db.prepare(`
      INSERT OR IGNORE INTO matches (id, slug, title, team_a, team_b, team_a_short, team_b_short, venue, format, max_overs, status, innings, batting_team, bowling_team)
      VALUES (2, 'second', 'Second Match', 'Royal Strikers', 'Coastal Titans', 'RST', 'CTI', 'Arena', 'T20', 20, 'live', 1, 'Royal Strikers', 'Coastal Titans')
    `).run();
    const cB2 = await connectWs(urlB, '2', 0);

    try {
      // Publish live ball from Instance A -> must reach BOTH A (once) and B match-1 (once), NOT B match-2
      const ballRes = recordBall(
        appA.db,
        1,
        { batsman: 'Test Bat', nonStriker: 'Partner', bowler: 'Test Bowl', batsmanRuns: 4 },
        appA.wsHub,
        {},
        null,
        { suppressAi: true, suppressPush: true }
      );
      const sentSeq = ballRes.ball.seq;

      const gotBoth = await waitFor(
        () =>
          cA.messages.some((m) => m.type === 'ball' && m.seq === sentSeq) &&
          cB1.messages.some((m) => m.type === 'ball' && m.seq === sentSeq)
      );
      assert.equal(gotBoth, true, 'ball from Instance A must fan out to Instance B');
      assert.equal(
        cA.messages.filter((m) => m.type === 'ball' && m.seq === sentSeq).length,
        1,
        'publisher must NOT echo-duplicate its own ball'
      );
      assert.equal(
        cB1.messages.filter((m) => m.type === 'ball' && m.seq === sentSeq).length,
        1,
        'follower must receive ball exactly once'
      );
      assert.equal(
        cB2.messages.filter((m) => m.type === 'ball').length,
        0,
        'match 2 client must NOT receive match 1 balls'
      );

      // Cross-instance chat event isolation
      appA.wsHub.broadcastEvent(1, { type: 'chat', matchId: 1, message: { id: 99, text: 'Six!' } });
      const gotChat = await waitFor(() =>
        cB1.messages.some((m) => m.type === 'chat' && m.message?.text === 'Six!')
      );
      assert.equal(gotChat, true, 'chat event must propagate across instances');
      assert.equal(cB2.messages.some((m) => m.type === 'chat'), false);

      // Duplicate pub/sub delivery with identical eventId must be deduplicated
      const dupEnv = JSON.stringify({
        instanceId: 'inst-X',
        eventId: 'dup-test-1',
        matchId: 1,
        kind: 'event',
        seq: 0,
        payload: { type: 'chat', matchId: 1, message: { id: 100, text: 'Once only' } },
      });
      mockRedis.publishRaw('krikbuzz:events', dupEnv);
      mockRedis.publishRaw('krikbuzz:events', dupEnv);
      const gotDupOnce = await waitFor(() =>
        cB1.messages.some((m) => m.type === 'chat' && m.message?.text === 'Once only')
      );
      assert.equal(gotDupOnce, true);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        cB1.messages.filter((m) => m.type === 'chat' && m.message?.text === 'Once only').length,
        1,
        'duplicate eventId must be dropped'
      );
      assert.ok(appB.redisBus.getStatus().deduplicated >= 1);

      // Failover: when leader A releases, standby B takes over immediately
      await appA.redisBus.releaseLeader();
      assert.equal(appA.redisBus.getStatus().isLeader, false);
      assert.equal(await appB.redisBus.tryAcquireOrRenewLeader(), true);
      assert.equal(appB.redisBus.getStatus().isLeader, true);
    } finally {
      cA.ws.close();
      cB1.ws.close();
      cB2.ws.close();
    }
  } finally {
    appA.close();
    appB.close();
    await mockRedis.close();
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
