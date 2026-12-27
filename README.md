# Krikbuzz Live — Real-Time Cricket Match Centre

A zero-dependency **Node.js 22+** real-time cricket match centre featuring durable **SQLite (WAL)** storage, RFC 6455 **WebSocket** fan-out with uncapped high-water reconnect replay, over-by-over **predictions & live leaderboard**, rate-limited **AI-moderated fan chat**, deterministic + optional **Gemini-powered commentary, Ask the Match, and 3-highlight innings summaries**, a mobile-first **PWA** with sky-blue frosted glassmorphism and cartoon player avatars, and optional zero-dependency **Redis Pub/Sub**.

> **Simulated league**: Fictional franchises, squads, and deliveries generated continuously (`~2.5s/ball`, `<= 3s`). All scores, scorecards, leaderboards, and AI outputs are grounded strictly in records stored in SQLite.

## Links

- **Live Demo**: https://site--krikbuzz-live-round2-public--gjj9dc9l95qh.code.run
- **Repository**: https://github.com/Siva6918/Krikbuzz-Live-Round2-Public
- **Latest Independently Tested Runtime Revision**: `c144027`

## Documentation Index

- [ARCHITECTURE.md](ARCHITECTURE.md) — system & ER diagrams, delivery/replay sequence diagrams, auth/scoring/moderation internals, trade-offs, and 100k-fan scale-out plan
- [AI_USAGE.md](AI_USAGE.md) — separate **Development AI Tools** vs **Production Runtime AI** disclosures, provenance, exact-input cache, and free-tier budget math
- [EVALUATION_EVIDENCE.md](EVALUATION_EVIDENCE.md) — dated independent test evidence for `c144027`, honest limitations, and provisional rubric status
- [.env.example](.env.example) — environment variable names and safe defaults (all secrets blanked)

## Local Setup (Zero Dependencies)

- **Requirement**: Node.js `>= 22.0.0` (built-in `node:http`, `node:sqlite`, `node:crypto`, `node:zlib`, `node:net`, `node:tls`, `node:perf_hooks`, `node:test`). No `npm install` required.

```bash
git clone https://github.com/Siva6918/Krikbuzz-Live-Round2-Public.git
cd Krikbuzz-Live-Round2-Public
cp .env.example .env

# Option A: Node 22 native env loader
node --env-file=.env server.js

# Option B: exported environment variables
npm start
```

Server listens on `http://localhost:3000` (configurable via `PORT` / `HOST`). SQLite persists at `DB_PATH` (default `data/krikbuzz.db`).

### Test Commands

```bash
npm test
node --test --test-concurrency=1 test/*.test.js
node scripts/loadtest.js http://localhost:3000 50 20 demo 3
```

## Accounts & Access

### Local Development Only (Fresh Dev DB)
- **Fan**: `fan@krikbuzz.live` / `fan123`
- **Admin**: `admin@krikbuzz.live` / `admin123`

> These accounts are **only** seeded when `NODE_ENV !== 'production'` (or explicit opt-in flags are enabled).

### Production
- **Fans**: Self-register in the UI or via **`POST /api/auth/signup`** (`{ email, password, name }`). *(Note: opening `/api/auth/signup` directly in a browser sends `GET`, which intentionally returns `{"error":"Not found"}`.)*
- **Admin**: No default admin password is seeded in production. Admin bootstrap is optional and owner-controlled via `ADMIN_SEED_PASSWORD` or one-time `ADMIN_BOOTSTRAP_TOKEN` (`POST /api/auth/bootstrap-admin`), and production admin access is not yet confirmed independently. Never commit real credentials or tokens to GitHub.

## 2-Minute Evaluator Demo Walkthrough

1. **Open the live demo**: https://site--krikbuzz-live-round2-public--gjj9dc9l95qh.code.run (add `?skip=1` to skip the one-time welcome overlay).
2. **Watch the live scoreboard**: Confirm the symmetrical `VS` scoreboard, `CRR`/`REQ`/`Proj*`/`Extras` pills, over tiles, dual-batter & bowler cards, cartoon avatars, and Ball-by-Ball feed update continuously (`<= 3s`).
3. **Sign up as a fan**: Tap **Sign in** → **Sign up** in the header (uses `POST /api/auth/signup`).
4. **Predict the next over**: Open **Predict**, choose `0-5`, `6-10`, or `11+` before the over starts; verify duplicate prediction returns `409` and the over settles (`10` exact, `3` adjacent, `0` otherwise).
5. **Check the live leaderboard**: Confirm rankings and points update after over completion.
6. **Fan chat**: Open **Chat**, send a benign cheer (`201`, broadcast in real time), test abusive text (`422`), and send >5 messages within 10s (`429`).
7. **Ask the Match**: Open **Ask** and try `"Who is the top scorer?"` (grounded SQL answer), a wrong-team question (corrected deterministically), and `"What is the capital of France?"` (refused).
8. **Scorecard & Innings Summary (G2)**: Tap **Scorecard & Insights** to view authoritative batting/bowling tables, Manhattan SVG chart, and 3-highlight innings summaries.
9. **PWA & Voice (where supported)**: Check offline shell precaching (`krikbuzz-shell-v20`), install prompt, alert settings, WebAudio chimes, Maps-style voice-over announcer, and `en-IN` Voice Ask (Chrome/Edge HTTPS).

## Feature Status Matrix

### Core Mandatory Requirements (M1–M7)

| ID | Requirement | Status | Key Implementation |
| --- | --- | --- | --- |
| **M1** | Auth & roles (`fan`, `admin`) | Implemented | Salted `scrypt` hashes, HS256 JWT (`7d`), server-side `401`/`403` enforcement, auth rate limits |
| **M2** | Live feed & scoreboard integrity | Implemented | Continuous `2.5s` simulator across 72 daily 35-over fixtures, transactional `match_sequences`, per-delivery `liveState` |
| **M3** | Realtime & reconnect replay | Implemented *(live `0.2 vCPU` tail spike noted)* | Single-encode shared `Buffer` frames, `TCP_NODELAY`, uncapped high-water `(lastSeq, H]` async replay in 150-row batches |
| **M4** | Predictions & live leaderboard | Implemented | `UNIQUE(match_id, cycle, user_id, innings, over_num)`, next-over lock on first delivery (incl. extras), `10/3/0` scoring |
| **M5** | Fan chat & AI moderation | Implemented | Atomic `5/10s` sliding window **before** moderation (`429`), NFKC/zero-width/leetspeak/multilingual rules + Gemini JSON (`422`), fail-closed hold |
| **M6** | Grounded AI (commentary & Ask) | Implemented *(free-tier cap disclosed)* | Deterministic bank + async batched Gemini + persistent `commentary_cache`; entity resolution + `ALLOWED_ASK_INTENTS` planner-only Ask |
| **M7** | Mobile-first UI & accessibility | Implemented | Sky-blue frosted glassmorphism, 3D stadium hero, cartoon avatars, `360/390/768px` responsive layout, keyboard tabs, ARIA live regions |

### Optional / Bonus Features (G1, G2, PWA, Push, Voice)

| Feature | Status | Verification Scope |
| --- | --- | --- |
| **G2** 3-highlight innings summaries | Implemented | Stored idempotently per `(match_id, cycle, innings)`; previously verified live |
| **G1** Multi-instance Redis Pub/Sub | Implemented (opt-in `REDIS_URL`) | Zero-dependency RESP2 client; verified locally with 2-instance TCP mock; production runs single-instance (`REDIS_URL` unset) |
| **Offline PWA** | Implemented (`krikbuzz-shell-v20`) | Match/cycle IndexedDB snapshots + `renderScorecard`; physical mobile warm airplane-mode reload unverified |
| **Web Push (Wickets)** | Implemented (hardened opt-in) | Authenticated, HTTPS allowlist, ownership, coalescing, `6/hr`, `404/410` cleanup; public key live; real closed-tab device push unverified |
| **Voice Ask & Audio** | Implemented | `en-IN` Web Speech API with transcript review + WebAudio chimes + Maps-style `speechSynthesis`; real microphone test unverified |

## Exact Public API Contract

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` `{ email, password, name }` → `{ "token", "user" }`
- `POST /api/auth/login` `{ email, password }` → `{ "token", "user" }`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` → `{ "balls": [...] }` *(uncapped streaming JSON in 250-row SQL batches with gzip; also supports `?limit=<n>&before=<seq>`)*
- `WS /ws?matchId=<id>&since=<seq>` → JSON frames with `"type": "ball"` and increasing integer `"seq"`
- `POST /api/matches/:id/predictions` `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`)
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat` `{ text }`
- `POST /api/matches/:id/ask` `{ question }` → `{ "answer": "..." }`
- `POST /api/matches/:id/simulate` *(admin only)*

### Additional Additive Endpoints

- `GET /api/realtime/status` (cluster/Redis Pub/Sub & WebSocket lag/serialization metrics)
- `GET /api/ai/status` (sanitized provider/fallback diagnostics)
- `GET /api/matches/:id/scorecard`, `/insights`, `/summaries`, `/commentary-stats`
- `GET /api/schedule?day=YYYY-MM-DD`, `GET /api/fixtures/:cycle`, `GET /api/league/table`, `GET /api/league/teams`
- `GET /api/push/public-key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe`
