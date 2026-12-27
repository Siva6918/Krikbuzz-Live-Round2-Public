# Krikbuzz Live — Evaluation Evidence

- **Repository**: https://github.com/Siva6918/Krikbuzz-Live-Round2-Public
- **Live URL**: https://site--krikbuzz-live-round2-public--gjj9dc9l95qh.code.run
- **Latest Independently Tested Runtime Revision**: **`c144027`** *(documentation-only commit follows this runtime revision without altering code behavior)*
- **Hosting**: Northflank free Developer Sandbox (`0.2 vCPU`, `512 MB RAM`, persistent SQLite volume)
- **Date**: 2026-12-27

> **Important**: Separate factual engineering evidence below from the **independent provisional estimate (`91/100`)**. Official scoring and bonus awards belong solely to the India AI Open Round 2 organizers.

## 1. Automated Local Test Suite (`c144027`)

Command:
```bash
node --test --test-concurrency=1 test/*.test.js
```
Result: **`66/66` tests passed across `10` suites (`0` failed)**.

Coverage includes:
- API contract, salted `scrypt` + HS256 JWT auth, role enforcement (`401`/`403`), duplicate accounts, and auth rate limits.
- Durable `match_sequences`, per-delivery `liveState` matching scorecard across extras/wickets/innings switch/cycle change, and second-listed team batting first.
- Uncapped high-water WebSocket replay and streaming gzip REST `/balls`.
- Cycle-scoped predictions (`UNIQUE(match_id, cycle, user_id, innings, over_num)`), locking, duplicate `409`, and `10/3/0` scoring.
- Atomic `5/10s` chat rate limit (`429`), moderation (`422`), subtle abuse/obfuscation/multilingual checks, and fail-closed fallback.
- Deterministic entity resolution (`e9f3c16`), planner-only `ALLOWED_ASK_INTENTS`, tuple validation, over-batched commentary validation, and persistent `commentary_cache` reuse across DB reopen.
- G2 3-highlight innings summaries, G1 2-instance TCP mock Redis Pub/Sub + Lua leader election, PWA shell/SW checks, and hardened Web Push allowlist/ownership/coalescing tests.

## 2. Independent Live Evidence Against `c144027`

| Area | Measured Result (Live Northflank `0.2 vCPU`) | Verdict / Caveat |
| --- | --- | --- |
| **REST `/api/matches/demo/balls?since=0`** | **`34,148` contiguous deliveries**, zero blank commentary, full transfer completed in **`60.26s`** | Full history retained and ordered |
| **WS Full Replay (`since=0`)** | **`34,128` contiguous deliveries in `5.661s`**, zero gaps, zero duplicates | **Pass** |
| **WS Missed-500 Catch-Up** | 500-missed-ball catch-up completed cleanly in ascending order | **Pass** |
| **WS 50 Clients × 20 Balls (Run 1)** | **`1000/1000` deliveries**, `p50=249ms`, `p95=760ms`, `p99=942ms`, **`max=1407ms`**, **`maxSpread=1235ms`** | **Partial — do NOT mark full `<= 1s` SLA as passed** |
| **WS 50 Clients × 20 Balls (Run 2)** | Opened only **`29/50`** sockets within `15s` on free `0.2 vCPU` container | Live connection-storm limit observed |
| **Auth & Roles** | `signup 201`, `login 200`, anonymous `simulate 401`, fan `simulate 403`; admin start/stop/step passed **locally** | Production admin positive test **not independently performed** |
| **Predictions** | `POST` returned `201`, duplicate returned `409`, adjacent bucket scored **`3`** points | **Pass** |
| **Fan Chat** | `201` delivered to both sockets, moderation blocked (`422`), rate limit (`429`) | Subtle harassment fallback edge cases remain |
| **Ask the Match** | Returned grounded Gemini answer, valid deterministic fallback, and out-of-scope refusal | **Pass** |
| **Commentary Coverage (Cycle 123 sample)** | **`51/108` (`47.2%`) `gemini-cache`**, **`57` `bank`** | Genuine Gemini for every unique delivery **not established** on free tier |
| **UI & Accessibility** | Real desktop UI and keyboard navigation verified | Physical mobile, actual offline warm reload, real wicket push, and real microphone recognition remain **unverified** |
| **PWA & Push Config** | Service worker **`krikbuzz-shell-v20`** deployed; public push key enabled; anonymous subscribe returns **`401`** | Closed-tab device notification not yet tested on real phone |
| **G2 Innings Summary** | Previously verified live with 3 factual highlights | **Pass (prior run)** |
| **G1 Redis Pub/Sub** | 2-instance mock TCP Redis test passed locally | Live production runs **single-instance** (`REDIS_URL` unset) |

## 3. DB-Copy Migration Check (Local Non-Destructive)

Verified on a temporary copy of `data/krikbuzz.db` (original untouched):
- `PRAGMA integrity_check`: `"ok"`
- `balls`: `cnt = 18355`, `maxSeq = 18355`
- `match_sequences.last_seq`: `18355`
- `matches (id=1)`: `cycle = 68, innings = 2, innings1_team = "Desert Falcons", innings2_team = "Crimson Royals"`
- Present tables (`11`): includes `commentary_cache`, `push_subscriptions`, `fixtures`, `match_sequences`, `innings_summaries`.

## 4. Provisional Independent Evaluation vs Verified Limitations

- **Independent provisional estimate (NOT official)**: **`91/100`** *(bonuses not guaranteed)*.
- **Honest verified limitations**:
  1. Live `0.2 vCPU` 50-client fan-out exceeded `1,000ms` on the tail (`max=1407ms`, `maxSpread=1235ms`), and Run 2 only opened `29/50` sockets within `15s`.
  2. Production admin positive simulation test was not independently performed (no admin credentials exposed).
  3. Free-tier Gemini RPD limits prevent guaranteed unique live Gemini commentary on all `~34,560` daily deliveries (`47.2%` `gemini-cache` in cycle 123 sample; remaining `bank`).
  4. Subtle contextual harassment fallback edge cases remain when the external model is unavailable.
  5. Physical mobile hardware test, warm airplane-mode offline reload, closed-tab Web Push wicket notification, and live microphone Voice Ask remain unverified on real devices.
  6. G1 multi-instance Redis Pub/Sub is tested locally only; production runs single-instance on the free tier.

## 5. Additional Local Load-Test Reference (Loopback Only)

For comparison (not representative of `0.2 vCPU` WAN latency), running `node scripts/loadtest.js http://127.0.0.1:3101 50 20 demo 3` locally against a temp SQLite DB exited `0`:
- Run 1/3: `1000/1000 dupes=0 p50=2ms p95=7ms p99=13ms maxLat=15ms maxSpread=12ms`
- Run 2/3: `1000/1000 dupes=0 p50=2ms p95=6ms p99=7ms maxLat=8ms maxSpread=7ms`
- Run 3/3: `1000/1000 dupes=0 p50=2ms p95=5ms p99=6ms maxLat=6ms maxSpread=5ms`
- Reconnect: `[head-3]` `strictAsc=true gaps=0`; `[head-500]` `383 balls, 29462 balls/s, gaps=0`.
