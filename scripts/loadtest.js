#!/usr/bin/env node
/**
 * Krikbuzz Live WebSocket load & reconnect verifier.
 * Usage: node scripts/loadtest.js [http_or_ws_base_url] [client_count] [ball_count]
 * Example: node scripts/loadtest.js http://localhost:3000 50 20
 */

const baseArg = process.argv[2] || 'http://localhost:3000';
const N = Math.max(1, Number(process.argv[3]) || 50);
const TARGET_BALLS = Math.max(1, Number(process.argv[4]) || 20);
const matchSlug = process.argv[5] || 'demo';

const baseUrl = new URL(baseArg);
const httpBase = `${baseUrl.protocol === 'wss:' ? 'https:' : baseUrl.protocol === 'ws:' ? 'http:' : baseUrl.protocol}//${baseUrl.host}`;
const wsBase = `${baseUrl.protocol === 'https:' || baseUrl.protocol === 'wss:' ? 'wss:' : 'ws:'}//${baseUrl.host}`;

async function getHeadSeq() {
  const res = await fetch(`${httpBase}/api/matches/${encodeURIComponent(matchSlug)}/balls?since=0&limit=1`);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching head seq`);
  const data = await res.json();
  const list = data.balls || [];
  return list.length > 0 ? list[list.length - 1].seq : 0;
}

function testReconnect(label, sinceSeq, expectedMinCount, headAtStart) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws?matchId=${encodeURIComponent(matchSlug)}&since=${sinceSeq}`);
    const received = [];
    let limited = null;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch {}
      const strictAsc = received.every((seq, idx) => idx === 0 || seq > received[idx - 1]);
      const missedUpToHead = [];
      const firstExpected = sinceSeq + 1;
      for (let i = 0; i < received.length - 1; i++) {
        if (received[i + 1] !== received[i] + 1) {
          missedUpToHead.push([received[i], received[i + 1]]);
        }
      }
      resolve({
        label,
        sinceSeq,
        headAtStart,
        receivedCount: received.length,
        firstSeq: received[0] ?? null,
        lastSeq: received[received.length - 1] ?? null,
        strictAscending: strictAsc,
        gaps: missedUpToHead,
        replayLimited: limited,
        pass:
          strictAsc &&
          missedUpToHead.length === 0 &&
          (received.length >= expectedMinCount || (limited !== null && received.length > 0)) &&
          (received.length === 0 || received[0] === firstExpected),
      });
    }, 6000);

    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'replay_limited') {
        limited = msg;
      } else if (msg.type === 'ball') {
        received.push(msg.seq);
        if (received.length >= expectedMinCount + 2) {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            try { ws.close(); } catch {}
            const strictAsc = received.every((seq, idx) => idx === 0 || seq > received[idx - 1]);
            const gaps = [];
            for (let i = 0; i < received.length - 1; i++) {
              if (received[i + 1] !== received[i] + 1) gaps.push([received[i], received[i + 1]]);
            }
            resolve({
              label,
              sinceSeq,
              headAtStart,
              receivedCount: received.length,
              firstSeq: received[0] ?? null,
              lastSeq: received[received.length - 1] ?? null,
              strictAscending: strictAsc,
              gaps,
              replayLimited: limited,
              pass: strictAsc && gaps.length === 0 && received[0] === sinceSeq + 1,
            });
          }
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

async function runFanout() {
  const head = await getHeadSeq();
  console.log(`Connecting ${N} WebSocket clients to ${wsBase}/ws?matchId=${matchSlug}&since=${head} ...`);

  const arrivalsBySeq = new Map(); // seq -> { times: [], maxLatency: number }
  const sockets = [];
  let completedSeqs = [];

  await new Promise((resolve, reject) => {
    let opened = 0;
    let settled = false;

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve();
      }
    }, Math.max(20_000, TARGET_BALLS * 4500));

    for (let i = 0; i < N; i++) {
      const ws = new WebSocket(`${wsBase}/ws?matchId=${encodeURIComponent(matchSlug)}&since=${head}`);
      sockets.push(ws);

      ws.addEventListener('open', () => {
        opened += 1;
      });

      ws.addEventListener('message', (ev) => {
        const now = Date.now();
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type !== 'ball' || msg.seq <= head) return;

        let entry = arrivalsBySeq.get(msg.seq);
        if (!entry) {
          entry = { times: [], maxLatency: -Infinity };
          arrivalsBySeq.set(msg.seq, entry);
        }
        entry.times.push(now);
        if (typeof msg.sentAt === 'number') {
          entry.maxLatency = Math.max(entry.maxLatency, now - msg.sentAt);
        }

        if (entry.times.length === N && !completedSeqs.includes(msg.seq)) {
          completedSeqs.push(msg.seq);
          completedSeqs.sort((a, b) => a - b);
          if (completedSeqs.length >= TARGET_BALLS && !settled) {
            settled = true;
            clearTimeout(timeout);
            resolve();
          }
        }
      });

      ws.addEventListener('error', (err) => {
        if (!settled && opened === 0) {
          settled = true;
          clearTimeout(timeout);
          reject(err);
        }
      });
    }
  });

  for (const ws of sockets) {
    try { ws.close(); } catch {}
  }

  console.log(`\nFan-out results (${N} clients, target ${TARGET_BALLS} balls):`);
  let maxSpreadOverall = 0;
  let maxLatencyOverall = 0;
  let allPass = completedSeqs.length >= TARGET_BALLS;

  const seqs = [...arrivalsBySeq.keys()].sort((a, b) => a - b).slice(0, TARGET_BALLS);
  for (const seq of seqs) {
    const entry = arrivalsBySeq.get(seq);
    const minT = Math.min(...entry.times);
    const maxT = Math.max(...entry.times);
    const spread = maxT - minT;
    const lat = Number.isFinite(entry.maxLatency) ? entry.maxLatency : null;
    maxSpreadOverall = Math.max(maxSpreadOverall, spread);
    if (lat !== null) maxLatencyOverall = Math.max(maxLatencyOverall, lat);
    const ok = entry.times.length === N && spread < 1000;
    if (!ok) allPass = false;
    console.log(
      `  seq=${seq} delivered=${entry.times.length}/${N} spread=${spread}ms max(arrival-sentAt)=${lat !== null ? `${lat}ms` : 'n/a'} ${ok ? 'PASS' : 'FAIL'}`
    );
  }
  console.log(`Summary: collected=${completedSeqs.length}/${TARGET_BALLS} maxSpread=${maxSpreadOverall}ms maxLatency=${maxLatencyOverall}ms`);
  return { allPass, maxSpreadOverall, maxLatencyOverall, collected: completedSeqs.length };
}

async function main() {
  const fanout = await runFanout();

  const head = await getHeadSeq();
  console.log(`\nTesting reconnect replay from head=${head} ...`);
  const r3 = await testReconnect('head-3', Math.max(0, head - 3), Math.min(3, head), head);
  const r500 = await testReconnect('head-500', Math.max(0, head - 500), Math.min(500, head), head);

  for (const r of [r3, r500]) {
    console.log(
      `  [${r.label}] since=${r.sinceSeq} received=${r.receivedCount} range=${r.firstSeq}..${r.lastSeq} strictAsc=${r.strictAscending} gaps=${r.gaps.length} ${r.replayLimited ? `replayLimited=${JSON.stringify(r.replayLimited)}` : ''} -> ${r.pass ? 'PASS' : 'FAIL'}`
    );
  }

  const ok = fanout.allPass && r3.pass && r500.pass;
  console.log(`\nOVERALL: ${ok ? 'PASS' : 'FAIL'}`);
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
