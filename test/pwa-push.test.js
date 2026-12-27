const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');

describe('P1 PWA Assets & Offline Shell', () => {
  let app;
  let baseUrl;

  before(async () => {
    app = createApp({ dbPath: ':memory:' });
    await new Promise((resolve) => {
      app.server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${app.server.address().port}`;
        resolve();
      });
    });
  });

  after(() => {
    app.close();
  });

  test('1. manifest.webmanifest serves valid PWA metadata and icons', async () => {
    const res = await fetch(`${baseUrl}/manifest.webmanifest`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /application\/manifest\+json/);
    const manifest = await res.json();
    assert.equal(manifest.short_name, 'Krikbuzz');
    assert.equal(manifest.display, 'standalone');
    assert.ok(manifest.icons.some((i) => i.sizes === '192x192'));
    assert.ok(manifest.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));
    assert.ok(manifest.shortcuts.some((s) => s.url.includes('tab=live')));
    assert.ok(manifest.shortcuts.some((s) => s.url.includes('tab=predict')));

    for (const iconPath of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/icon.svg']) {
      const iconRes = await fetch(`${baseUrl}${iconPath}`);
      assert.equal(iconRes.status, 200, `Expected 200 for ${iconPath}`);
    }
  });

  test('2. sw.js and offline-store.js are served and sw.js excludes /api and /ws', async () => {
    const swRes = await fetch(`${baseUrl}/sw.js`);
    assert.equal(swRes.status, 200);
    const swText = await swRes.text();
    assert.match(swText, /\/api\//);
    assert.match(swText, /\/ws/);

    const storeRes = await fetch(`${baseUrl}/offline-store.js`);
    assert.equal(storeRes.status, 200);
  });
});

describe('P2 Web Push Notifications, Turning Points & Anti-Spam', () => {
  const crypto = require('node:crypto');

  function makeVapidKeys() {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    const pub = ecdh.getPublicKey().toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    const priv = ecdh.getPrivateKey().toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    return { publicKey: pub, privateKey: priv, subject: 'mailto:test@krikbuzz.live' };
  }

  function makeClientSub(endpoint) {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
      endpoint,
      keys: {
        p256dh: ecdh.getPublicKey().toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_'),
        auth: crypto.randomBytes(16).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_'),
      },
    };
  }

  test('1. Push endpoints subscribe, return public key, coalesce within window, cap 6/hr, and delete 410', async () => {
    const vapid = makeVapidKeys();
    const sentCalls = [];
    let forceStatus = 201;

    const pushApp = createApp({
      dbPath: ':memory:',
      pushOptions: {
        vapid,
        coalesceMs: 30,
        maxPerHour: 6,
        fetchImpl: async (url, init) => {
          sentCalls.push({ url, headers: init.headers, bodyLen: init.body.length, redirect: init.redirect });
          return { ok: forceStatus < 300, status: forceStatus };
        },
      },
    });
    await new Promise((resolve) => pushApp.server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${pushApp.server.address().port}`;

    try {
      const pk = await fetch(`${url}/api/push/public-key`).then((r) => r.json());
      assert.equal(pk.enabled, true);
      assert.equal(pk.publicKey, vapid.publicKey);

      const admin = await fetch(`${url}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@krikbuzz.live', password: 'admin123' }),
      }).then((r) => r.json());
      const auth = {'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}`};

      const sub1 = makeClientSub('https://fcm.googleapis.com/fcm/send/sub1');
      const anonymous = await fetch(`${url}/api/push/subscribe`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({subscription: sub1, topics: ['wicket']})});
      assert.equal(anonymous.status, 401);
      const subRes = await fetch(`${url}/api/push/subscribe`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ subscription: sub1, topics: ['wicket', 'milestone'] }),
      });
      assert.equal(subRes.status, 201);
      const fan = await fetch(`${url}/api/auth/signup`, {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({email: 'push-owner@test.invalid', password: 'testpassword', name: 'Push ownership test'}),
      }).then(r => r.json());
      const fanAuth = {'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}`};
      const takeover = await fetch(`${url}/api/push/subscribe`, {method: 'POST', headers: fanAuth, body: JSON.stringify({subscription: sub1, topics: ['wicket']})});
      assert.equal(takeover.status, 409);
      const unauthorizedDelete = await fetch(`${url}/api/push/unsubscribe`, {method: 'POST', headers: fanAuth, body: JSON.stringify({endpoint: sub1.endpoint})}).then(r => r.json());
      assert.equal(unauthorizedDelete.unsubscribed, false);
      pushApp.db.prepare('INSERT INTO push_subscriptions (endpoint, keys, topics) VALUES (?, ?, ?)').run('https://legacy.invalid/push', JSON.stringify(sub1.keys), JSON.stringify(['wicket']));
      pushApp.db.prepare('INSERT INTO push_subscriptions (endpoint, user_id, keys, topics) VALUES (?, ?, ?, ?)').run('https://unsafe.invalid/push', fan.user.id, JSON.stringify(sub1.keys), JSON.stringify(['wicket']));



      // Two wickets in quick succession -> coalesced into ONE push
      for (let i = 0; i < 2; i++) {
        await fetch(`${url}/api/matches/demo/balls`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
          body: JSON.stringify({ batsman: 'V. Kohli', bowler: 'J. Bumrah', batsmanRuns: 0, isWicket: true, wicketType: 'bowled' }),
        });
      }
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(sentCalls.length, 1, 'Events within coalesce window should merge into 1 push');
      assert.equal(sentCalls[0].redirect, 'error');

      // Exceed 6/hr cap
      for (let k = 0; k < 7; k++) {
        pushApp.pushManager.queueEvent(1, { topic: 'wicket', title: `W${k}`, body: `B${k}` });
        await pushApp.pushManager.flushMatch(1);
      }
      assert.equal(sentCalls.length, 6, 'Max 6 pushes per hour enforced');

      // 410 Gone deletes subscription from DB
      pushApp.pushManager.hourlySentByEndpoint.clear();
      forceStatus = 410;
      pushApp.pushManager.queueEvent(1, { topic: 'wicket', title: 'Gone', body: 'Should delete' });
      await pushApp.pushManager.flushMatch(1);
      const remaining = pushApp.db.prepare('SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE endpoint = ?').get(sub1.endpoint).cnt;
      assert.equal(remaining, 0);

      // Unsubscribe endpoint
      await fetch(`${url}/api/push/subscribe`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ subscription: sub1, topics: ['wicket'] }),
      });
      const unsub = await fetch(`${url}/api/push/unsubscribe`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ endpoint: sub1.endpoint }),
      }).then((r) => r.json());
      assert.equal(unsub.unsubscribed, true);
    } finally {
      pushApp.close();
    }
  });
});

describe('P3 Deterministic Match Insights Endpoint', () => {
  test('1. GET /api/matches/demo/insights returns deterministic stats and caches for 2s', async () => {
    const app = createApp({ dbPath: ':memory:' });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${app.server.address().port}`;
    try {
      const first = await fetch(`${url}/api/matches/demo/insights`).then((r) => r.json());
      assert.equal(first.cached, false);
      assert.equal(first.insights.runsPerOver.length, 1);
      assert.equal(first.insights.runsPerOver[0].runs, 9);
      assert.equal(first.insights.partnership.runs, 9);
      assert.equal(first.insights.partnership.balls, 6);
      assert.ok(first.insights.topScorer);
      assert.ok(first.insights.bestBowler);
      assert.equal(first.insights.highestOver.over, 1);

      const second = await fetch(`${url}/api/matches/demo/insights`).then((r) => r.json());
      assert.equal(second.cached, true);
      assert.deepEqual(second.insights, first.insights);
    } finally {
      app.close();
    }
  });
});
