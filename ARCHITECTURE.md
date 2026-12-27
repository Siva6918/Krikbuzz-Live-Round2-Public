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
