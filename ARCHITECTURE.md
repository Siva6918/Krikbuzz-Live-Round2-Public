

## P0 Reliability, Grounding & Replay Hardening (`p0-fixes`)

- **Async Bounded WebSocket Replay (`src/ws.js`)**:
  - Each client runs a two-state machine: `replaying` → `live`.
  - Replay queries at most `150` rows per async batch, awaits `socket` `'drain'` when `write()` returns `false`, and yields with `setImmediate` between batches so live fan-out is never stalled.
  - While `replaying`, live broadcasts are buffered in `client.pendingQueue` and flushed in ascending `seq` order (skipping `seq <= lastSentSeq`) before switching to `live`.
  - Frames are serialized and encoded **once** per broadcast event and the exact same `Buffer` is written to all clients.
  - **Trade-off (`replay_limited`)**: Per-connection WebSocket catch-up is capped at `WS_MAX_REPLAY_BALLS` (default `2,000`) to protect the 512 MB / 0.2 vCPU Northflank container from unbounded memory spikes. Clients missing more than 2,000 balls receive the first 2,000 in order followed by `{ "type": "replay_limited", "nextSince": <seq>, "headSeq": <seq> }` and page the remainder via gzip-compressed `GET /api/matches/:id/balls?since=<nextSince>` (capped at `3,000` balls per REST call).
  - Ball frames include additive `sentAt` (epoch ms). Event-loop delay is tracked with `perf_hooks.monitorEventLoopDelay` (p99 logged every 60s).
- **Durable Sequence Counter & Permanent Retention (`src/db.js`, `src/matchEngine.js`)**:
  - `match_sequences (match_id PRIMARY KEY, last_seq)` is incremented inside the `BEGIN IMMEDIATE` transaction of every ball insert rather than scanning `MAX(seq) + 1`.
  - The 3-day ball deletion job was removed so full ball-by-ball history and `fixtures.scorecard_json` are retained indefinitely.
- **Authoritative Innings Teams (`src/db.js`, `src/matchEngine.js`, `src/ai.js`)**:
  - `matches` persists `innings1_team`, `innings1_team_short`, `innings2_team`, and `innings2_team_short` when each fixture/cycle starts. Scorecards, insights, summaries, push messages, and Ask responses all read those authoritative columns — never guessing `innings 1 = teamA`.
- **LLM-as-Planner Grounding (`src/ai.js`)**:
  - Ask the Match uses Gemini strictly as a JSON intent planner (`ALLOWED_ASK_INTENTS`) and validates every `player`/`team` against the match squads before executing SQL and rendering deterministic templates.
  - Legacy text responses are checked with `validateAnswerTuples` against `(player, team, stat, number)` tuples, rejecting wrong teams, invented players, and mismatched run/wicket counts.
  - Scripted league overs pre-fetch next-over commentary via `generateOverCommentaryGemini` using `[BATTER]`/`[BOWLER]` tokens and fall back to `src/commentary-bank.js`.
- **G1 Status**: Multi-instance Redis pub/sub is **not implemented** in this deployment.
