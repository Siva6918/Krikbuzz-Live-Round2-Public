#!/usr/bin/env node
/**
 * Krikbuzz Live WebSocket load & reconnect verifier (M3 acceptance).
 * Usage: node scripts/loadtest.js [http_or_ws_base_url] [client_count] [ball_count] [match_slug] [runs]
 * Example: node scripts/loadtest.js http://localhost:3000 50 20 demo 3
 */

const baseArg = process.argv[2] || 'http://localhost:3000';
const N = Math.max(1, Number(process.argv[3]) || 50);
const TARGET_BALLS = Math.max(1, Number(process.argv[4]) || 20);
const matchSlug = process.argv[5] || 'demo';
const RUNS = Math.max(1, Number(process.argv[6]) || 3);

const baseUrl = new URL(baseArg);
const httpBase = `${baseUrl.protocol === 'wss:' ? 'https:' : baseUrl.protocol === 'ws:' ? 'http:' : baseUrl.protocol}//${baseUrl.host}`;
const wsBase = `${baseUrl.protocol === 'https:' || baseUrl.protocol === 'wss:' ? 'wss:' : 'ws:'}//${baseUrl.host}`;

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function getHeadSeq() {
  const res = await fetch(`${httpBase}/api/matches/${encodeURIComponent(matchSlug)}/balls?since=0&limit=1`);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching head seq`);
  const data = await res.json();
  const list = data.balls || [];
  return list.length > 0 ? list[list.length - 1].seq : 0;
}

function testReconnect(label, sinceSeq, expectedMinCount, headAtStart) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const ws = new WebSocket(`${wsBase}/ws?matchId=${encodeURIComponent(matchSlug)}&since=${sinceSeq}`);
    const received = [];
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch {}
      const elapsedMs = Date.now() - t0;
      const strictAsc = received.every((seq, idx) => idx === 0 || seq > received[idx - 1]);
      const gaps = [];
      for (let i = 0; i < received.length - 1; i++) {
        if (received[i + 1] !== received[i] + 1) gaps.push([received[i], received[i + 1]]);
      }
      const throughput = elapsedMs > 0 ? Math.round((received.length * 1000) / elapsedMs) : received.length;
      resolve({
        label,
        sinceSeq,
        headAtStart,
        receivedCount: received.length,
        firstSeq: received[0] ?? null,
        lastSeq: received[received.length - 1] ?? null,
        strictAscending: strictAsc,
        gaps,
        elapsedMs,
        throughputPerSec: throughput,
        pass:
          strictAsc &&
          gaps.length === 0 &&
          received.length >= expectedMinCount &&
          (received.length === 0 || received[0] === sinceSeq + 1),
      });
    };

    const timer = setTimeout(finish, 8000);
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'ball') {
        received.push(msg.seq);
        if (received.length >= expectedMinCount + 2) {
          clearTimeout(timer);
          finish();
        }
      }
    });
    ws.addEventListener('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Reconnect WS error (${label}): ${err.message || err}`));
      }
    });
  });
}

async function runSingleFanout(runIdx) {
  const head = await getHeadSeq();
  const sockets = [];
  let startMeasuringSeq = head;
  let allReady = false;

  const arrivalsBySeq = new Map();
  const completedSeqs = [];
  const allLatencies = [];
  let dupes = 0;

  // Open ALL N sockets first and wait until every socket is ready BEFORE measuring
  await new Promise((resolve, reject) => {
    let opened = 0;
    const readyTimer = setTimeout(() => reject(new Error(`Only ${opened}/${N} sockets opened`)), 15_000);
    for (let i = 0; i < N; i++) {
      const ws = new WebSocket(`${wsBase}/ws?matchId=${encodeURIComponent(matchSlug)}&since=${head}`);
      const seenSeq = new Set();
      sockets.push({ ws, seenSeq });

      ws.addEventListener('open', () => {
        opened += 1;
        if (opened === N) {
          clearTimeout(readyTimer);
          resolve();
        }
      });

      ws.addEventListener('message', (ev) => {
        if (!allReady) return;
        const now = Date.now();
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type !== 'ball' || msg.seq <= startMeasuringSeq) return;
        if (seenSeq.has(msg.seq)) {
          dupes += 1;
          return;
        }
        seenSeq.add(msg.seq);

        let entry = arrivalsBySeq.get(msg.seq);
        if (!entry) {
          entry = { times: [], latencies: [] };
          arrivalsBySeq.set(msg.seq, entry);
        }
        entry.times.push(now);
        if (typeof msg.sentAt === 'number') {
          const lat = Math.max(0, now - msg.sentAt);
          entry.latencies.push(lat);
          allLatencies.push(lat);
        }
        if (entry.times.length === N && !completedSeqs.includes(msg.seq)) {
          completedSeqs.push(msg.seq);
          completedSeqs.sort((a, b) => a - b);
        }
      });
    }
  });

  startMeasuringSeq = await getHeadSeq();
  allReady = true;
  console.log(`\nRun ${runIdx}/${RUNS}: all ${N} sockets OPEN; collecting ${TARGET_BALLS} live balls after seq=${startMeasuringSeq} ...`);

  await new Promise((resolve) => {
    const started = Date.now();
    const maxWait = Math.max(20_000, TARGET_BALLS * 4500);
    const poll = setInterval(() => {
      if (completedSeqs.length >= TARGET_BALLS || Date.now() - started >= maxWait) {
        clearInterval(poll);
        resolve();
      }
    }, 50);
  });

  for (const s of sockets) {
    try { s.ws.close(); } catch {}
  }

  let maxSpread = 0;
  let maxLat = 0;
  let totalDelivered = 0;
  let runPass = completedSeqs.length >= TARGET_BALLS && dupes === 0;
  const seqs = [...arrivalsBySeq.keys()].sort((a, b) => a - b).slice(0, TARGET_BALLS);

  for (const seq of seqs) {
    const entry = arrivalsBySeq.get(seq);
    const spread = Math.max(...entry.times) - Math.min(...entry.times);
    const ballMaxLat = entry.latencies.length ? Math.max(...entry.latencies) : 0;
    totalDelivered += entry.times.length;
    maxSpread = Math.max(maxSpread, spread);
    maxLat = Math.max(maxLat, ballMaxLat);
    const ok = entry.times.length === N && spread <= 1000 && ballMaxLat <= 1000;
    if (!ok) runPass = false;
  }

  allLatencies.sort((a, b) => a - b);
  const stats = {
    runIdx,
    expected: N * TARGET_BALLS,
    delivered: totalDelivered,
    dupes,
    collectedBalls: seqs.length,
    p50: percentile(allLatencies, 50),
    p95: percentile(allLatencies, 95),
    p99: percentile(allLatencies, 99),
    maxLat,
    maxSpread,
    pass: runPass,
  };
  console.log(
    `  Run ${runIdx}: delivered=${stats.delivered}/${stats.expected} dupes=${stats.dupes} p50=${stats.p50}ms p95=${stats.p95}ms p99=${stats.p99}ms maxLat=${stats.maxLat}ms maxSpread=${stats.maxSpread}ms -> ${stats.pass ? 'PASS' : 'FAIL'}`
  );
  return stats;
}

async function main() {
  const results = [];
  for (let i = 1; i <= RUNS; i++) {
    results.push(await runSingleFanout(i));
  }

  const head = await getHeadSeq();
  console.log(`\nTesting reconnect replay from head=${head} ...`);
  const r3 = await testReconnect('head-3', Math.max(0, head - 3), Math.min(3, head), head);
  const r500 = await testReconnect('head-500', Math.max(0, head - 500), Math.min(500, head), head);

  for (const r of [r3, r500]) {
    console.log(
      `  [${r.label}] since=${r.sinceSeq} received=${r.receivedCount} range=${r.firstSeq}..${r.lastSeq} strictAsc=${r.strictAscending} gaps=${r.gaps.length} throughput=${r.throughputPerSec} balls/s -> ${r.pass ? 'PASS' : 'FAIL'}`
    );
  }

  const totalExpected = results.reduce((s, r) => s + r.expected, 0);
  const totalDelivered = results.reduce((s, r) => s + r.delivered, 0);
  const ok = results.every((r) => r.pass) && r3.pass && r500.pass;
  console.log(`\nOVERALL (${totalDelivered}/${totalExpected} deliveries across ${RUNS} runs): ${ok ? 'PASS' : 'FAIL'}`);
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
