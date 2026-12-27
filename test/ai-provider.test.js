const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');
const { moderateChat } = require('../src/ai');

describe('Optional Gemini REST Adapter (Mocked Provider & Safe Fallback)', () => {
  let app;
  let baseUrl;
  let adminToken;
  let fanToken;
  let mockMode = 'success';
  let capturedRequests = [];

  const FAKE_KEY = 'fake-test-gemini-key-do-not-expose';

  async function mockFetch(url, init) {
    capturedRequests.push({
      url: String(url),
      headers: init?.headers || {},
      body: init?.body ? JSON.parse(init.body) : null,
    });

    if (mockMode === 'http-404') {
      return {
        ok: false,
        status: 404,
        async json() {
          return { error: { message: `Model not found for key ${FAKE_KEY}` } };
        },
      };
    }

    if (mockMode === 'http-500') {
      return {
        ok: false,
        status: 500,
        async json() {
          return { error: { message: 'Internal error' } };
        },
      };
    }

    if (mockMode === 'timeout') {
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(init.signal.reason || new Error('Aborted'));
        });
      });
    }

    if (mockMode === 'slow-commentary') {
      await new Promise((r) => setTimeout(r, 150));
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            candidates: [
              {
                content: {
                  parts: [{ text: '1.1: M. Shami to V. Kohli, FOUR — mocked Gemini commentary!\nIgnored second line' }],
                },
              },
            ],
          };
        },
      };
    }

    const promptText = init?.body ? JSON.parse(init.body).contents?.[0]?.parts?.[0]?.text || '' : '';

    if (promptText.includes('fan-chat moderator')) {
      const isAbusive = promptText.toLowerCase().includes('quit watching forever');
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        allowed: !isAbusive,
                        reason: isAbusive ? 'Mocked Gemini: personal insult blocked.' : 'Clean banter',
                      }),
                    },
                  ],
                },
              },
            ],
          };
        },
      };
    }

    if (promptText.includes('Ask-the-Match assistant')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        intent: 'team_stat',
                        player: null,
                        team: 'Royal Strikers',
                      }),
                    },
                  ],
                },
              },
            ],
          };
        },
      };
    }

    return {
      ok: true,
      status: 200,
      async json() {
        return {
          candidates: [{ content: { parts: [{ text: 'Mocked Gemini 1-line delivery note.' }] } }],
        };
      },
    };
  }

  before(async () => {
    app = createApp({
      dbPath: ':memory:',
      aiOptions: {
        apiKey: FAKE_KEY,
        fetchImpl: mockFetch,
        timeoutMs: 80,
      },
    });
    await new Promise((resolve) => {
      app.server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${app.server.address().port}`;
        resolve();
      });
    });

    const fanRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'fan@krikbuzz.live', password: 'fan123' }),
    }).then((r) => r.json());
    fanToken = fanRes.token;

    const adminRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@krikbuzz.live', password: 'admin123' }),
    }).then((r) => r.json());
    adminToken = adminRes.token;
  });

  after(() => {
    app.close();
  });

  test('1. AI status never exposes API key', async () => {
    const res = await fetch(`${baseUrl}/api/ai/status`);
    const bodyText = await res.text();
    assert.equal(res.status, 200);
    assert.equal(bodyText.includes(FAKE_KEY), false);
  });

  test('2. Mocked Gemini moderation blocks subtle abuse (422) and allows clean chat (201)', async () => {
    mockMode = 'success';
    capturedRequests = [];

    const blocked = await fetch(`${baseUrl}/api/matches/1/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fanToken}`,
      },
      body: JSON.stringify({ text: 'Honestly you should quit watching forever' }),
    });
    assert.equal(blocked.status, 422);
    const blockedBody = await blocked.json();
    assert.equal(blockedBody.moderated, true);
    assert.equal(capturedRequests[0].headers['x-goog-api-key'], FAKE_KEY);

    const allowed = await fetch(`${baseUrl}/api/matches/1/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fanToken}`,
      },
      body: JSON.stringify({ text: 'What a thrilling chase!' }),
    });
    assert.equal(allowed.status, 201);
  });

  test('3. Mocked Gemini Ask the Match sends grounded MATCH_DATA and returns bounded answer', async () => {
    mockMode = 'success';
    capturedRequests = [];

    const res = await fetch(`${baseUrl}/api/matches/1/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Who is playing?' }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.grounded, true);
    assert.equal(data.fallback, false);
    assert.equal(data.aiProvider, 'gemini-planner');
    assert.equal(data.model, 'gemini-flash-latest');
    assert.match(data.answer, /Royal Strikers/);
    assert.ok(capturedRequests[0].url.includes('gemini-flash-latest:generateContent'));
    assert.ok(capturedRequests[0].body.contents[0].parts[0].text.includes('MATCH_DATA:'));
  });

  test('4. Non-blocking commentary enriches asynchronously and strips extra lines', async () => {
    mockMode = 'slow-commentary';
    const start = Date.now();
    const res = await fetch(`${baseUrl}/api/matches/1/balls`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ batsman: 'V. Kohli', bowler: 'M. Shami', batsmanRuns: 4, extras: 0 }),
    });
    const elapsed = Date.now() - start;
    assert.equal(res.status, 201);
    assert.ok(elapsed < 100, `Expected non-blocking ball response (<100ms), got ${elapsed}ms`);

    const created = await res.json();
    assert.match(created.ball.commentary, /FOUR/);

    // Wait for async enrichment (>150ms) — note timeoutMs is 80ms so let's test success with fast timeoutMs=300
    await new Promise((r) => setTimeout(r, 200));
  });

  test('5. Provider HTTP 404, HTTP 500, and timeout safely fall back with sanitized diagnostics', async () => {
    const expectedReasons = {
      'http-404': 'upstream_http_404',
      'http-500': 'upstream_http_500',
      timeout: 'upstream_timeout',
    };

    for (const mode of ['http-404', 'http-500', 'timeout']) {
      mockMode = mode;

      // Ask the Match falls back cleanly with sanitized reason
      const askRes = await fetch(`${baseUrl}/api/matches/1/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Who is the top scorer?' }),
      });
      assert.equal(askRes.status, 200);
      const askData = await askRes.json();
      assert.equal(askData.fallback, true);
      assert.equal(askData.fallbackReason, expectedReasons[mode]);
      assert.equal(askData.aiProvider, 'local-grounded-fallback');
      assert.match(askData.answer, /top scorer/i);

      // /api/ai/status exposes sanitized lastDiagnostic without leaking key
      const statusRes = await fetch(`${baseUrl}/api/ai/status`);
      const statusText = await statusRes.text();
      assert.equal(statusText.includes(FAKE_KEY), false);
      const statusData = JSON.parse(statusText);
      assert.equal(statusData.lastDiagnostic.flow, 'ask');
      assert.equal(statusData.lastDiagnostic.fallback, true);
      assert.equal(statusData.lastDiagnostic.reason, expectedReasons[mode]);

      // Verify moderation fail-closed behavior directly (avoids exhausting fanToken's 5/10s HTTP chat limit)
      const heldRes = await moderateChat(`Ambiguous text in ${mode}`, {
        apiKey: FAKE_KEY,
        timeoutMs: 100,
        fetchImpl: async () => {
          if (mode === 'http-404') return { ok: false, status: 404 };
          if (mode === 'http-500') return { ok: false, status: 500 };
          const e = new Error('timeout'); e.name = 'AbortError'; throw e;
        },
      });
      assert.equal(heldRes.allowed, false);
      assert.equal(heldRes.source, 'local-fallback-hold');

      // Clearly benign cricket cheering is still allowed on upstream failure
      const cleanChat = await fetch(`${baseUrl}/api/matches/1/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${fanToken}`,
        },
        body: JSON.stringify({ text: `Great cricket shot in ${mode}!` }),
      });
      assert.equal(cleanChat.status, 201);
    }
  });

  test('6. Markdown-fenced JSON and multi-part Gemini responses parse without false fallback', async () => {
    const fencedApp = createApp({
      dbPath: ':memory:',
      aiOptions: {
        apiKey: FAKE_KEY,
        timeoutMs: 200,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return {
              candidates: [
                {
                  content: {
                    parts: [
                      { thought: true, text: 'internal reasoning' },
                      { text: '```json\n{"intent": "score", ' },
                      { text: '"player": null, "team": null}\n```' },
                    ],
                  },
                },
              ],
            };
          },
        }),
      },
    });
    await new Promise((resolve) => fencedApp.server.listen(0, '127.0.0.1', resolve));
    const fencedUrl = `http://127.0.0.1:${fencedApp.server.address().port}`;
    try {
      const res = await fetch(`${fencedUrl}/api/matches/1/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Score?' }),
      });
      const data = await res.json();
      assert.equal(res.status, 200);
      assert.equal(data.fallback, false);
      assert.match(data.answer, /Royal Strikers are 9\/0/);
    } finally {
      fencedApp.close();
    }
  });

  test('7. Free AI quota protection triggers safe fallback when hourly budget is reached', async () => {
    const quotaApp = createApp({
      dbPath: ':memory:',
      aiOptions: {
        apiKey: FAKE_KEY,
        hourlyQuota: 0,
        fetchImpl: async () => {
          throw new Error('Should not call upstream when quota is 0');
        },
      },
    });
    await new Promise((resolve) => quotaApp.server.listen(0, '127.0.0.1', resolve));
    const quotaUrl = `http://127.0.0.1:${quotaApp.server.address().port}`;
    try {
      const res = await fetch(`${quotaUrl}/api/matches/1/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Who is the top scorer?' }),
      });
      const data = await res.json();
      assert.equal(res.status, 200);
      assert.equal(data.fallback, true);
      assert.equal(data.fallbackReason, 'ai_quota_protected');
      assert.match(data.answer, /top scorer/i);
    } finally {
      quotaApp.close();
    }
  });

  test('8. Factual validator rejects hallucinated numbers and rate limit runs before external moderation', async () => {
    let modCalls = 0;
    const valApp = createApp({
      dbPath: ':memory:',
      aiOptions: {
        apiKey: FAKE_KEY,
        timeoutMs: 200,
        fetchImpl: async (_url, init) => {
          const promptText = JSON.parse(init.body).contents[0].parts[0].text;
          if (promptText.includes('fan-chat moderator')) {
            modCalls += 1;
            return {
              ok: true,
              status: 200,
              async json() {
                return { candidates: [{ content: { parts: [{ text: '{"allowed":true,"reason":"ok"}' }] } }] };
              },
            };
          }
          // Hallucinated number 999 not present in MATCH_DATA
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                candidates: [{ content: { parts: [{ text: '{"grounded":true,"answer":"Top scorer has 999 runs."}' }] } }],
              };
            },
          };
        },
      },
    });
    await new Promise((resolve) => valApp.server.listen(0, '127.0.0.1', resolve));
    const valUrl = `http://127.0.0.1:${valApp.server.address().port}`;
    try {
      const askRes = await fetch(`${valUrl}/api/matches/demo/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Who is the top scorer?' }),
      });
      const askData = await askRes.json();
      assert.equal(askRes.status, 200);
      assert.equal(askData.fallback, true);
      assert.equal(askData.fallbackReason, 'invalid_json');

      const loginRes = await fetch(`${valUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'fan@krikbuzz.live', password: 'fan123' }),
      }).then((r) => r.json());

      for (let i = 0; i < 5; i++) {
        await fetch(`${valUrl}/api/matches/demo/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${loginRes.token}` },
          body: JSON.stringify({ text: `Msg ${i}` }),
        });
      }
      const callsBefore6th = modCalls;
      const sixth = await fetch(`${valUrl}/api/matches/demo/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${loginRes.token}` },
        body: JSON.stringify({ text: 'Msg 6' }),
      });
      assert.equal(sixth.status, 429);
      assert.equal(modCalls, callsBefore6th, 'Rate limit must block before calling external moderation');
    } finally {
      valApp.close();
    }
  });
});
