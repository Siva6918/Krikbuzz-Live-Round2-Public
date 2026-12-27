# Krikbuzz Live — Real-Time Cricket Match Centre

A zero-dependency Node.js 22 real-time cricket match centre with durable SQLite (`node:sqlite`) storage, RFC 6455 WebSocket fan-out with asynchronous bounded reconnect replay, over-by-over predictions with a live leaderboard, AI-moderated fan chat, data-grounded ball commentary, and "Ask the Match" Q&A.

> **Simulated league**: fictional teams and players. All match figures, scorecards, and AI responses are grounded strictly in the deliveries stored in SQLite.

## Requirements & Setup

- **Node.js**: `>= 22.0.0` (tested on `v22.16.0`)
- **External dependencies**: None (uses built-in `node:http`, `node:sqlite`, `node:crypto`, `node:zlib`, `node:perf_hooks`, `node:test`)

### Run Locally

```bash
npm start
```

The server listens on `http://localhost:3000` (override with `PORT`). The SQLite database persists at `data/krikbuzz.db` (override with `DB_PATH`).

### Run Tests & Load Test

```bash
npm test
node scripts/loadtest.js http://localhost:3000 50 20
```

## Production Deployment (Northflank)

- **Live URL**: `https://site--krikbuzz-live-round2-public--gjj9dc9l95qh.code.run`
- **Hosting**: Northflank free Developer Sandbox (0.2 vCPU, 512 MB RAM) — single Node.js 22 service with a **persistent SQLite volume** (`DB_PATH`).
- **Auto-Deploy**: Automatically deploys from GitHub `main` branch (`Siva6918/Krikbuzz-Live-Round2-Public`).
- **Environment Variables**:
  - `NODE_ENV=production`
  - `DB_PATH` — path on the mounted persistent volume (e.g. `/data/krikbuzz.db`)
  - `AUTH_SECRET` — strong random JWT signing secret
  - `AUTO_SIMULATE=true`, `SIMULATE_INTERVAL_MS=2500` — keeps `demo` ticking `<= 3s`
  - `ADMIN_SEED_PASSWORD` or `ADMIN_BOOTSTRAP_TOKEN` (choose one; see below)
  - `GEMINI_API_KEY` (optional) — enables Gemini planner/moderation/batch commentary; deterministic fallback works with no key
  - `GEMINI_MODEL=gemini-flash-latest` and optional per-flow overrides (`GEMINI_MODEL_COMMENTARY`, `GEMINI_MODEL_MODERATION`, `GEMINI_MODEL_ASK`, `GEMINI_MODEL_SUMMARY`)
  - `AI_COMMENTARY_MODE=over`, `AI_HOURLY_QUOTA`, `AI_DAILY_QUOTA`, `AI_COMMENTARY_BATCH_HOURLY_QUOTA`, `AI_COMMENTARY_BATCH_DAILY_QUOTA`
  - `WS_MAX_REPLAY_BALLS` (optional; default `0` = uncapped high-water `(lastSeq, H]` streaming replay; set a positive integer only to cap catch-up and emit `replay_limited`)
  - `REDIS_URL` (optional; enables G1 zero-dependency RESP2 Redis Pub/Sub fan-out and single-leader simulator election across multiple instances; supports `REDIS_CHANNEL`, `REDIS_LEADER_KEY`, `REDIS_LEADER_TTL_MS`)
  - `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (optional; push is disabled unless VAPID keys are configured)

### Secure Production Admin Bootstrap
In `NODE_ENV=production`, no demo passwords are seeded into the database.
1. Set `ADMIN_SEED_PASSWORD` (and optional `ADMIN_EMAIL`) on first boot, **or** set `ADMIN_BOOTSTRAP_TOKEN` in Northflank's environment settings.
2. If using `ADMIN_BOOTSTRAP_TOKEN`, call `POST /api/auth/bootstrap-admin` once with `{ "email", "password", "name", "bootstrapToken" }` (password min 8 chars; returns `409` once an admin exists).

### Accounts & Access
- **Fans (Production & Local)**: Sign up directly in the UI or via `POST /api/auth/signup` (min 8-char password in production).
- **Evaluator Admin**: Provided privately in the submission notes. Do not commit admin credentials to Git.
- **Demo Match (`demo`)**: Auto-starts on boot at `2,500 ms` (`<= 3 s`), loops continuously across 72 daily 35-over fixtures with strictly monotonic `seq` persisted in `match_sequences`. Ball-by-ball history is retained permanently (no 3-day deletion).

## Feature Status & Limitations

- **M1–M7**: Implemented (Auth/Roles, Live Feed & Durable Sequences, Async Bounded WS Replay, Cycle-Scoped Predictions & Leaderboard, Atomic Rate-Limited Chat + Moderation, Planner/Executor Grounded Ask + Over-Batched Commentary, Mobile-First Sky-Blue Glassmorphism UI).
- **G2 (3-Highlight Innings Summaries)**: Implemented and backfilled after fast-forward.
- **G1 (Multi-Instance Redis Pub/Sub)**: Implemented (zero-dependency `node:net`/`node:tls` RESP2 client in `src/redisPubSub.js` with cross-instance fan-out, echo/eventId dedup, per-match isolation, `GET /api/realtime/status`, and Lua-backed single-leader simulator election with automatic failover). Disabled by default until `REDIS_URL` is configured.

## What Breaks First at 100,000 Fans (and How to Fix It)

1. **Single 0.2 vCPU Node.js process & memory**: 100,000 concurrent TLS/WebSocket sockets exceed file-descriptor, RAM, and single-core event-loop limits.
2. **WebSocket fan-out CPU**: Even with single-encode shared `Buffer` frames, writing 100k frames from one process stalls tail latency beyond 1 second.
3. **SQLite single-writer lock**: High write volume from chat/predictions alongside live ball inserts causes lock contention on one persistent disk.

**Production Architecture Fix**: Keep **one authoritative simulator** writing deliveries to a durable managed database (e.g. Postgres), publish encoded ball/event payloads over **Redis pub/sub**, fan out across **several horizontal WebSocket gateway workers**, and preserve **asynchronous bounded replay with `drain` backpressure** and REST pagination (`replay_limited`).

## API Contract

- `GET /api/health` → `{ "status": "ok" }`
- `GET /api/realtime/status` → `{ "enabled", "mode": "local" | "redis-pubsub", "connected", "isLeader", "ws": {...} }`
- `POST /api/auth/signup` `{ email, password, name }` → `{ "token", "user" }`
- `POST /api/auth/login` `{ email, password }` → `{ "token", "user" }`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` → `{ "balls": [...], "hasMore": boolean, "nextSince": number }` (uncapped streaming JSON in 250-row SQL batches with gzip and backpressure for the required contract; optional `?limit=<n>&before=<seq>` for UI pagination)
- `GET /api/matches/:id/scorecard` → `{ "scorecard": {...} }` (authoritative `battingTeam` / `battingTeamShort`, `extras`, `fallOfWickets`, `partnerships`)
- `GET /api/matches/:id/insights` → `{ "insights": {...} }` (deterministic, cached 2s)
- `GET /api/matches/:id/summaries` → `{ "summaries": [...] }` (G2 3-highlight innings summaries)
- `GET /api/schedule?day=YYYY-MM-DD`, `GET /api/fixtures/:cycle`, `GET /api/league/table`, `GET /api/league/teams`
- `GET /api/push/public-key`, `POST /api/push/subscribe` (hardened HTTPS allowlist + rate limit), `POST /api/push/unsubscribe`
- `WS /ws?matchId=<id>&since=<seq>` → JSON messages `{ "type": "ball", "seq": ..., "sentAt": ..., "liveState": {...} }` (uncapped high-water `(lastSeq, H]` async streaming replay in 150-row batches with contiguous pending drain, `TCP_NODELAY`, single-encode shared `Buffer` frames; optional `WS_MAX_REPLAY_BALLS` cap emits `replay_limited`)
- `POST /api/matches/:id/predictions` `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`)
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat` `{ text }` (5 msgs / 10s rate limit, AI moderation `422`)
- `POST /api/matches/:id/ask` `{ question }` → `{ "answer": "..." }`
- `POST /api/matches/:id/simulate` (Admin only)

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — system components, async WebSocket replay, durable sequences, `replay_limited` trade-off, and scaling plan
- [AI_USAGE.md](AI_USAGE.md) — runtime AI planner/executor grounding, tuple validation, batch commentary, and quota protection
- [EVALUATION_EVIDENCE.md](EVALUATION_EVIDENCE.md) — raw test output, 50-client × 20-ball × 3-run latency results, quota math, and honest live-vs-local status
- [.env.example](.env.example) — all supported environment variables
