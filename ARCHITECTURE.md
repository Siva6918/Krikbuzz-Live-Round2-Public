# Krikbuzz Live — Architecture

## Overview
Krikbuzz Live is a zero-dependency Node.js 22 real-time cricket match centre backed by SQLite (`node:sqlite` in WAL mode) and a custom RFC 6455 WebSocket server.

## Components
- **`server.js`**: HTTP + WebSocket upgrade server (`0.0.0.0:$PORT`), graceful `SIGINT`/`SIGTERM` shutdown, and automatic simulator startup (`AUTO_SIMULATE=true` for match slug `demo`).
- **`src/db.js`**: SQLite schema (`users`, `matches`, `balls`, `predictions`, `innings_summaries`, `chat_messages`), WAL mode, safe migrations (`slug`, `cycle`, `UNIQUE(match_id, cycle, user_id, innings, over_num)`), and environment-aware seeding.
- **`src/auth.js`**: `scrypt` password hashing (`16`-byte random salt) and HMAC-SHA256 JWT signing/verification with explicit `alg=HS256` checks.
- **`src/matchEngine.js`**:
  - `resolveMatch(db, idOrSlug)`: resolves both numeric IDs (`1`) and slugs (`demo`).
  - `recordBall`: atomically assigns monotonically increasing `seq` (`MAX(seq) + 1`), updates legal-ball overs and run rate, scores completed-over predictions (`10`/`3`/`0` pts), transitions innings/match completion, and triggers non-blocking AI commentary enrichment.
  - `SimulatorManager`: runs at `<= 3000ms` (default `2500ms`) and loops into `cycle + 1` upon match completion while retaining all `balls` history and increasing `seq`.
  - `getScorecard`: computes batting, bowling, and extras tables strictly from `balls` for the active cycle.
- **`src/ws.js`**: RFC 6455 WebSocket hub at `/ws?matchId=<id|demo>&since=<seq>`. Replays missed balls (`seq > since`) in bounded 200-row batches in ascending order before live fan-out, with a 2 MB slow-client backpressure guard.
- **`src/ai.js`**:
  - Optional server-side Gemini REST adapter (`GEMINI_API_KEY`, default `gemini-flash-latest`) with `AbortController` timeout (`8000ms`), hourly/daily quota protection, factual output validation, and automatic deterministic local-grounded fallback.
- **`src/router.js`**: REST API router with per-IP sliding-window rate limits on `/api/auth/login` & `/signup` (`25/60s`), `/api/matches/:id/ask` (`15/60s`), and per-user rate limit on `/api/matches/:id/chat` (`5/10s` checked before external AI moderation).
- **`public/`**: Responsive, accessible Vanilla JS + CSS match-centre UI with live scoreboard, ball-by-ball commentary, batting/bowling scorecard, over predictions, leaderboard, moderated fan chat, Ask the Match, and reconnect state reconciliation.

## Commentary pipeline (over-batched)
- `SimulatorManager` pre-rolls an "over plan" of delivery outcomes and, when a model key is configured, asks the model for one line per delivery in a single call (prefetched while the 4th ball of the previous over is bowled). The model sees outcomes only, never names or scores.
- Each ball is stored and broadcast immediately with the deterministic local line; a model line, when valid and ready, replaces it (at record time, or later through a `commentary_update` event). The live feed never waits for the model.
- Cost: about 1 model call per 6 balls instead of 1 per ball, which fits free-tier daily limits on a high-quota model.

## Known limitations and scaling notes
- **Hosting & Persistence**: Deployed on **Northflank Developer Sandbox (free)** as a single Node.js 22 service with **6 GB persistent SQLite storage** (`DB_PATH` mounted on persistent volume), so match history, `seq` numbers, and user/prediction data survive redeploys and restarts.
- **PWA & Offline Design**: `public/sw.js` caches the app shell using stale-while-revalidate while never caching `/api/*` or `/ws`. `public/offline-store.js` persists the last scorecard, last 60 balls, and leaderboard in IndexedDB so fans see an `"Offline, last updated hh:mm"` banner offline and catch up via `/ws?since=<lastSeq>` when back online.
- **Web Push Design**: `src/push.js` signs VAPID ES256 JWTs and encrypts payloads via RFC 8291 (`aes128gcm`) using Node 22 `node:crypto`. Turning points (`wicket`, `milestone` 50/100, `innings_end`, `result`, `tight_finish`) are coalesced over a 20-second window, capped at 6 pushes/hour per subscription, and auto-pruned on HTTP `404`/`410`.
- **At 100,000 fans**: The first bottlenecks are single-process WebSocket fan-out (event-loop serialization + socket memory) and the single SQLite writer lock. Next steps: horizontal WebSocket edge nodes with Redis pub/sub, a networked database (PostgreSQL), and coalesced broadcast frames.


## Match Universe & Scripted Playout (`league-and-ui`)

- **Deterministic Daily Schedule (`src/league.js`)**: `generateDayFixtures(day)` uses `hashString` + `mulberry32` seeded by `YYYY-MM-DD` IST to produce 72 fixtures/day (20-minute slots).
- **35-Over Script Engine (`src/scriptEngine.js`)**: Generates a complete deterministic ball-by-ball script (`>= 400` deliveries, `2,200–3,000 ms` interval) with powerplay/middle/death phase rates, strike rotation, max 7 overs/bowler (no consecutive overs), free hits after no-balls, dismissal types + fielders, and Player of the Match.
- **Monotonic `seq` & Retention (`src/matchEngine.js`)**: Each fixture maps to a `cycle` on `match_id = 1` (`demo`). On startup, `syncScheduleAndFastForward` fast-forwards elapsed deliveries without WS/Push/AI spam, keeps `seq` strictly increasing across cycles, retains `scorecard_json` forever in `fixtures`, and prunes `balls` older than 3 days.
- **What Breaks First at 100,000 Concurrent Fans**: Single-process SQLite write locks + single Node event loop WebSocket fan-out (100k sockets on one instance hits file-descriptor, memory, and TLS/event-loop limits). Scaling to 100k requires horizontal WS edge nodes backed by Redis pub/sub (`G1`) and moving read-heavy `/balls` and `/schedule` queries to a read replica or CDN cache.
