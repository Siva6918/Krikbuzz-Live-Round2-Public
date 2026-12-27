# Krikbuzz Live — Real-Time Cricket Match Centre

A zero-dependency Node.js 22 real-time cricket match centre with durable SQLite (`node:sqlite`) storage, RFC 6455 WebSocket fan-out and reconnect replay, over-by-over predictions with a live leaderboard, AI-moderated fan chat, data-grounded ball commentary, and "Ask the Match" Q&A.

## Requirements & Setup

- **Node.js**: `>= 22.0.0` (tested on `v22.16.0`)
- **External dependencies**: None (uses built-in `node:http`, `node:sqlite`, `node:crypto`, `node:test`)

### Run Locally

```bash
npm start
```

The server starts on `http://localhost:3000` (override with `PORT`). Database is persisted in `data/krikbuzz.db`.

### Run Tests

```bash
npm test
```

## Production Deployment (Northflank)

- **Live URL**: `https://site--krikbuzz-live-round2-public--gjj9dc9l95qh.code.run`
- **Hosting**: Northflank Developer Sandbox (free) — single Node.js 22 service with **6 GB persistent SQLite volume** (`DB_PATH`).
- **Auto-Deploy**: Automatically deploys from GitHub `main` branch (`Siva6918/Krikbuzz-Live-Round2-Public`).
- **Environment Variables**:
  - `NODE_ENV=production`
  - `AUTH_SECRET` (strong random secret)
  - `ADMIN_SEED_PASSWORD` or `ADMIN_BOOTSTRAP_TOKEN` (evaluator admin setup without hardcoded credentials)
  - `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (optional; enables Web Push turning-point alerts)
  - `GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_MODEL_COMMENTARY`, `GEMINI_MODEL_MODERATION` (optional; falls back to deterministic local engines if unset)

### Secure Production Admin Bootstrap
In `NODE_ENV=production`, neither `admin123` nor demo fan passwords (`fan123`, `priya123`, `rohan123`) are seeded. Visitors can sign up as fans via the UI, and the deployer can create the single production admin without hardcoding credentials in Git:
1. Set `ADMIN_BOOTSTRAP_TOKEN` (or `ADMIN_SEED_PASSWORD` on first boot) in Render's Environment settings.
2. Call `POST /api/auth/bootstrap-admin` once with `{ "email": "...", "password": "...", "name": "...", "bootstrapToken": "..." }` (requires password >= 8 chars; returns `409` once an admin exists).

### Keep-Alive (recommended)
Free Render services sleep after ~15 minutes without traffic, which pauses the always-live demo match. Point a free external pinger (for example UptimeRobot or cron-job.org) at `GET /api/health` every 5 minutes.

### Free Render Limitations
- **Ephemeral storage**: On Render's free tier, `data/krikbuzz.db` lives on ephemeral container storage and resets to the initial seeded matches/users on every deploy, restart, or spin-down.
- **Idle spin-down**: Free web services spin down after ~15 minutes of inactivity, causing a cold-start delay (~30–60s) on the next request and stopping any running in-memory simulator timers. Active WebSocket clients automatically reconnect with `since=<lastSeq>`.

## Evaluator & Demo Accounts

- **Local Development (`NODE_ENV !== 'production'`)**:
  - Demo Admin: `admin@krikbuzz.live` / `admin123`
  - Demo Fans: `fan@krikbuzz.live` / `fan123`, `priya@krikbuzz.live` / `priya123`, `rohan@krikbuzz.live` / `rohan123`
- **Evaluator admin (production)**: `admin@krikbuzz.live` / `<EVALUATOR_ADMIN_PASSWORD>` (set the same value as `ADMIN_SEED_PASSWORD` on the host; use a password made for this evaluation only). Used for `POST /api/matches/:id/simulate`.
- **Public Production (`NODE_ENV=production`)**:
  - Default demo passwords are **not** seeded. Evaluators can create a fan account via **Sign Up** (`POST /api/auth/signup`, min 8-char password) without affecting admin privileges.
  - Literal match slug `demo` is supported everywhere: `GET /api/matches/demo/balls?since=0`, `GET /api/matches/demo/scorecard`, `WS /ws?matchId=demo&since=0`.
  - The demo simulator auto-starts on boot at `2500ms` (`<= 3s`) and loops continuously across cycles while retaining increasing `seq` numbers and ball history.

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — system components, WebSocket replay, cycle persistence, and rate limits
- [AI_USAGE.md](AI_USAGE.md) — runtime AI flows, factual validation, quota protection, and fallback disclosure
- [.env.example](.env.example) — all supported environment variables

## AI Grounding & Provider Disclosure

When no external AI provider key (`GEMINI_API_KEY` or `OPENAI_API_KEY`) is configured in the environment, Krikbuzz Live uses deterministic, data-grounded local engines for:
- **Over-batched AI commentary**: When a key is configured, one model call per over writes a line for every delivery from the outcome alone (the model only sees "FOUR", "dot ball", "WICKET (bowled)" and uses `[BATTER]`/`[BOWLER]` tokens that the server fills with real names). Lines with digits, unknown names or facts that contradict the outcome are rejected. Balls are never held back: they go out immediately with the local line and are upgraded through `commentary_update` if the model line is late.
- **Ball-by-Ball Commentary**: Generated strictly from the delivery's stored fields (`batsman`, `bowler`, `runs`, `extraType`, `isWicket`, `over`, `ballInOver`), never blocking the WebSocket feed.
- **Ask the Match**: Computes answers directly from SQLite `matches`, `balls`, and `predictions` tables, never inventing numbers and refusing out-of-scope questions.
- **Fan Chat Moderation**: Blocks abusive, harassing, or spam messages with HTTP `422`.

## API Contract

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` `{ email, password, name }` → `{ "token", "user" }`
- `POST /api/auth/login` `{ email, password }` → `{ "token", "user" }`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` → `{ "balls": [...] }` (also supports `?limit=<n>&before=<seq>` for UI pagination)
- `GET /api/matches/:id/scorecard` → `{ "scorecard": {...} }`
- `GET /api/matches/:id/insights` → `{ "insights": {...} }` (deterministic, cached 2s)
- `GET /api/matches/:id/summaries` → `{ "summaries": [...] }` (3-highlight AI innings summaries)
- `GET /api/push/public-key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe` (VAPID Web Push)
- `WS /ws?matchId=<id>&since=<seq>` → JSON messages `{ "type": "ball", "seq": ... }`
- `POST /api/matches/:id/predictions` `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`)
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat` `{ text }` (5 msgs / 10s rate limit, AI moderation `422`)
- `POST /api/matches/:id/ask` `{ question }` → `{ "answer": "..." }`
- `POST /api/matches/:id/simulate` (Admin only)


## League & Cinematic Night Stadium Update (`league-and-ui`)

- **Simulated League**: 10 fictional franchises with 14-player squads (skill ratings + roles) and 72 deterministic 35-over fixtures/day (every 20 minutes IST). Footer notice: *"Simulated league: fictional teams and players"*.
- **Continuous Monotonic `demo` Feed**: Every fixture runs as a new `cycle` on `match_id = 1` (`demo`), delivering 400+ balls at `2,200–3,000 ms` intervals with strictly monotonic `seq` across fixtures, innings, and restarts (with startup fast-forward and 3-day ball retention).
- **New Endpoints**: `GET /api/schedule?day=YYYY-MM-DD`, `GET /api/fixtures/:cycle`, `GET /api/league/table`, `GET /api/league/teams`.
- **Cinematic Night Stadium UI**: Glassmorphic broadcast scoreboard with SVG team crests, cricketer icons beside player names, 2–3 line commentary bank, skippable 3D ball/event reveals (`?demo=six|four|wicket|chase|offline|break|result`), 72-fixture horizontal Schedule timeline, Points Table, and Manhattan Insights chart.
- **Test Logins**: `fan1@krikbuzz.demo` / `FanDemo!2026` and `fan2@krikbuzz.demo` / `FanDemo!2026`.
- **Deployment**: Auto-deploys from `main` to Northflank (Node 22 + 6 GB persistent SQLite volume). Do not push `league-and-ui` to `main` until verified.
