

## P0 Reliability, Grounding & Replay Hardening (`p0-fixes`)

- **Async Bounded WebSocket Replay (`src/ws.js`)**:
  - Each client runs a two-state machine: `replaying` → `live`.
  - Replay queries at most `150` rows per async batch, awaits `socket` `'drain'` when `write()` returns `false`, and yields with `setImmediate` between batches so live fan-out is never stalled.
  - While `replaying`, live broadcasts are buffered in `client.pendingQueue` and flushed in ascending `seq` order (skipping `seq <= lastSentSeq`) before switching to `live`.
  - Frames are serialized and encoded **once** per broadcast event and the exact same `Buffer` is written to all clients.
  - **Uncapped High-Water Streaming Replay (default `WS_MAX_REPLAY_BALLS=0`)**: At handshake, the server captures high-water mark `H`, streams `(lastSeq, H]` in 150-row async SQL batches, awaits socket `'drain'` on backpressure, yields with `setImmediate`, buffers live balls in `client.pendingQueue`, and flushes contiguous deduplicated pending events before switching to `live`. No silent 2,000-ball cap is enforced by default. If an operator explicitly sets `WS_MAX_REPLAY_BALLS > 0`, clients beyond that limit receive `{ "type": "replay_limited", "nextSince": <seq>, "headSeq": <seq> }` and page the remainder via streaming gzip `GET /api/matches/:id/balls?since=<nextSince>` (no 3,000-row cap on the contract route).
  - **Low-Latency Fan-Out**: Sockets enable `TCP_NODELAY` (`socket.setNoDelay(true)`). Each event is serialized once to a shared `Buffer` frame, and `wsHub.getEventLoopStats()` tracks `broadcasts`, `lastSerializeMs`, `maxSerializeMs`, `maxWritableLength`, and `perf_hooks.monitorEventLoopDelay` (`p99` logged every 60s).
  - **Per-Delivery Authoritative `liveState`**: `recordBall` attaches compact cycle/innings/seq-keyed `liveState` (`battingTeam`, `activeBatters`, `currentBowler`, `lastWicket`, `partnership`, `runs`, `wickets`, `overs`, `runRate`, `target`, `requiredRunRate`) once per delivery so clients never mix a newer score with stale lower-third figures.
  - Ball frames include additive `sentAt` (epoch ms).
- **Durable Sequence Counter & Permanent Retention (`src/db.js`, `src/matchEngine.js`)**:
  - `match_sequences (match_id PRIMARY KEY, last_seq)` is incremented inside the `BEGIN IMMEDIATE` transaction of every ball insert rather than scanning `MAX(seq) + 1`.
  - The 3-day ball deletion job was removed so full ball-by-ball history and `fixtures.scorecard_json` are retained indefinitely.
- **Authoritative Innings Teams (`src/db.js`, `src/matchEngine.js`, `src/ai.js`)**:
  - `matches` persists `innings1_team`, `innings1_team_short`, `innings2_team`, and `innings2_team_short` when each fixture/cycle starts. Scorecards, insights, summaries, push messages, and Ask responses all read those authoritative columns — never guessing `innings 1 = teamA`.
- **LLM-as-Planner Grounding (`src/ai.js`)**:
  - Ask the Match uses Gemini strictly as a JSON intent planner (`ALLOWED_ASK_INTENTS`) and validates every `player`/`team` against the match squads before executing SQL and rendering deterministic templates.
  - Legacy text responses are checked with `validateAnswerTuples` against `(player, team, stat, number)` tuples, rejecting wrong teams, invented players, and mismatched run/wicket counts.
  - Scripted league overs pre-fetch next-over commentary via `generateOverCommentaryGemini` using `[BATTER]`/`[BOWLER]` tokens and fall back to `src/commentary-bank.js`.
- **Persistent Delivery Commentary Cache (`src/db.js`, `src/ai.js`, `src/matchEngine.js`)**:
  - `commentary_cache (cache_key, line, source, created_at)` caches validated Gemini commentary keyed by SHA-256 fingerprint of exact factual delivery attributes + model + prompt version, surviving restarts. Exact-match reuse is labeled `'gemini-cache'`, fresh LLM output `'gemini'`, and bank/fallback lines `'bank'`/`'deterministic'`.
- **G1 — Multi-Instance Redis Pub/Sub (`src/redisPubSub.js`, `src/ws.js`, `server.js`)**:
  - Zero-dependency RESP2 client over `node:net`/`node:tls` with separate `pub` and `sub` sockets, `AUTH`/`SELECT`, streaming parser, and exponential backoff reconnect + resubscribe.
  - Enabled strictly when `REDIS_URL` is set (`redis://` or `rediss://`); single-instance mode is unchanged when unset.
  - **Fan-out & Ordering**: `wsHub.broadcastBall` / `broadcastEvent` deliver locally via `broadcast*Local` and publish an envelope `{ instanceId, eventId, matchId, kind, seq, payload }` even when the publishing instance has `0` local WS clients. Followers skip self-echoes, deduplicate `eventId` (bounded 5,000-entry FIFO), drop stale `seq <= lastSeenBallSeq`, and isolate delivery by `matchId`. Reconnecting clients still replay durably from SQLite before switching to live pub/sub.
  - **Single-Leader Simulator**: `SET <leaderKey> <instanceId> NX PX <ttlMs>` elects one simulator writer; atomic Lua `EVAL` renews/releases the lock so standby instances automatically take over if the leader disconnects or stops.
  - **Observability**: `GET /api/realtime/status` exposes mode, connection state, leadership, and pub/sub counters without altering `GET /api/health` (`{ "status": "ok" }`).
