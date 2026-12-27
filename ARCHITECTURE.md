# Krikbuzz Live — Architecture & Technical Design

This document describes the architecture of **Krikbuzz Live** (tested runtime revision `c144027`), deployed on Northflank as a single zero-dependency Node.js 22 service with persistent SQLite WAL storage, plus optional zero-dependency Redis Pub/Sub for horizontal scale-out.

## 1. System Architecture

```mermaid
flowchart TB
  subgraph Client["Mobile-First Web Client / PWA (Vanilla ES Modules)"]
    UI["VS Glass UI + 3D Stadium Hero + Cartoon Avatars"]
    SW["Service Worker (krikbuzz-shell-v20, app shell only)"]
    IDB["IndexedDB (match/cycle scorecard snapshots)"]
    Audio["WebAudio Chimes + speechSynthesis + Web Speech API"]
  end

  subgraph NodeSingle["Single-Instance Live Deployment (Northflank 0.2 vCPU / 512 MB)"]
    HTTP["Native HTTP Router (src/router.js)"]
    Auth["Auth & Roles (src/auth.js: scrypt + HS256 JWT)"]
    WS["RFC 6455 WebSocketHub (src/ws.js: TCP_NODELAY, single-encode)"]
    Sim["SimulatorManager + ScriptEngine (2.5s cadence)"]
    Pred["Prediction Engine (10/3/0, over lock)"]
    Chat["Fan Chat (atomic 5/10s limiter + moderation)"]
    AI["AI Adapter (src/ai.js: Entity/Planner, Moderation, Cache)"]
    Push["PushManager (src/push.js: VAPID, allowlist, coalescing)"]
    DB[("SQLite WAL (data/krikbuzz.db / persistent volume)")]
  end

  Gemini["Google Gemini REST API (optional, budgeted)"]

  subgraph OptionalScale["Optional Multi-Instance Scale-Out (REDIS_URL set; not live)"]
    Redis[("Redis Pub/Sub + Lua Leader Lock (src/redisPubSub.js)")]
    NodeB["Secondary WS Gateway Instance B"]
  end

  UI -->|"REST HTTPS"| HTTP
  UI <-->|"WSS /ws?matchId&since"| WS
  UI <--> SW
  UI <--> IDB
  HTTP --> Auth
  HTTP --> Pred
  HTTP --> Chat
  HTTP --> AI
  HTTP --> Push
  Sim --> DB
  Sim --> WS
  Sim --> AI
  Sim --> Push
  Pred --> DB
  Chat --> DB
  Chat --> AI
  Chat --> WS
  AI --> DB
  AI -.->|"async / budgeted REST"| Gemini
  WS --> DB
  WS -.->|"optional publish (G1)"| Redis
  Redis -.->|"subscribe, dedup"| NodeB
```

## 2. Database Schema & ER Model (Verified Against `src/db.js`)

SQLite runs with `PRAGMA journal_mode = WAL;` and `PRAGMA foreign_keys = ON;`.

```mermaid
erDiagram
  users ||--o{ predictions : places
  users ||--o{ chat_messages : posts
  users ||--o{ push_subscriptions : owns
  matches ||--|| match_sequences : tracks_last_seq
  matches ||--o{ balls : contains
  matches ||--o{ predictions : scopes
  matches ||--o{ innings_summaries : summarizes
  matches ||--o{ chat_messages : hosts

  users {
    INTEGER id PK
    TEXT email UK
    TEXT password_hash
    TEXT name
    TEXT role "fan|admin"
    TEXT created_at
  }
  matches {
    INTEGER id PK
    TEXT slug UK "demo"
    INTEGER cycle
    TEXT title
    TEXT team_a
    TEXT team_b
    TEXT team_a_short
    TEXT team_b_short
    TEXT venue
    TEXT format
    INTEGER max_overs
    TEXT status "upcoming|live|completed"
    INTEGER innings
    TEXT batting_team
    TEXT bowling_team
    INTEGER runs
    INTEGER wickets
    INTEGER legal_balls
    INTEGER current_over
    INTEGER innings1_runs
    INTEGER innings1_wickets
    INTEGER innings1_legal_balls
    TEXT innings1_team
    TEXT innings1_team_short
    TEXT innings2_team
    TEXT innings2_team_short
    INTEGER target
    TEXT result_text
    TEXT toss_text
    TEXT created_at
  }
  match_sequences {
    INTEGER match_id PK
    INTEGER last_seq
  }
  balls {
    INTEGER id PK
    INTEGER match_id FK
    INTEGER cycle
    INTEGER seq
    INTEGER innings
    INTEGER over_num
    INTEGER ball_in_over
    TEXT batsman
    TEXT non_striker
    TEXT bowler
    TEXT fielder
    INTEGER runs
    INTEGER batsman_runs
    INTEGER extras
    TEXT extra_type
    INTEGER is_legal
    INTEGER is_wicket
    TEXT wicket_type
    TEXT dismissed_batsman
    TEXT shot_direction
    TEXT delivery_line
    TEXT delivery_length
    INTEGER is_free_hit
    TEXT commentary
    TEXT commentary_lines
    TEXT over_summary
    TEXT commentary_source
    TEXT created_at
  }
  predictions {
    INTEGER id PK
    INTEGER match_id FK
    INTEGER cycle
    INTEGER user_id FK
    INTEGER innings
    INTEGER over_num
    TEXT bucket "0-5|6-10|11+"
    INTEGER points
    INTEGER actual_runs
    TEXT actual_bucket
    TEXT status "pending|scored"
    TEXT created_at
  }
  chat_messages {
    INTEGER id PK
    INTEGER match_id FK
    INTEGER user_id FK
    TEXT user_name
    TEXT text
    TEXT created_at
  }
  innings_summaries {
    INTEGER id PK
    INTEGER match_id FK
    INTEGER cycle
    INTEGER innings
    TEXT highlights_json
    TEXT source
    TEXT created_at
  }
  fixtures {
    INTEGER id PK
    TEXT day
    INTEGER slot
    INTEGER cycle
    TEXT team_a
    TEXT team_b
    TEXT team_a_short
    TEXT team_b_short
    TEXT venue
    TEXT start_ts
    TEXT status "upcoming|live|completed"
    TEXT result_text
    TEXT team_a_score
    TEXT team_b_score
    TEXT scorecard_json
    TEXT key_moments_json
    TEXT player_of_match
    TEXT toss_text
    INTEGER total_deliveries
    INTEGER interval_ms
    TEXT created_at
  }
  commentary_cache {
    TEXT cache_key PK
    TEXT line
    TEXT source
    TEXT created_at
  }
  push_subscriptions {
    INTEGER id PK
    TEXT endpoint UK
    INTEGER user_id FK
    TEXT keys
    TEXT topics
    TEXT created_at
    TEXT last_sent_at
  }
```

### Critical Uniqueness Constraints & Indexes
- **`balls`: `UNIQUE(match_id, seq)`** — guarantees every delivery for a match has a unique, monotonically increasing integer sequence across innings, fixture cycles, and restarts. Backed by `match_sequences (match_id PK, last_seq)` incremented atomically inside `BEGIN IMMEDIATE`, plus indexes `idx_balls_match_seq`, `idx_balls_match_cycle_seq`, and `idx_balls_match_cycle_over`.
- **`predictions`: `UNIQUE(match_id, cycle, user_id, innings, over_num)`** — prevents duplicate predictions by the same fan for the same over **within one cycle**, while allowing fans to predict the same innings/over number again in subsequent simulated match cycles. Indexed by `idx_predictions_match_over` and `idx_predictions_match_cycle_over`.
- **`innings_summaries`: `UNIQUE(match_id, cycle, innings)`** — enforces idempotent 3-highlight summary storage.
- **`fixtures`: `UNIQUE(day, slot)`** — prevents duplicate scheduled fixtures across restarts.
- **`push_subscriptions`: `endpoint UNIQUE` + `user_id FK`** — enforces endpoint uniqueness and ownership checks on unsubscribe.

## 3. Sequence Diagrams

### A. Live Delivery → Authoritative `liveState` → Single-Encode Broadcast

```mermaid
sequenceDiagram
  participant Sim as SimulatorManager
  participant DB as SQLite WAL
  participant Hub as WebSocketHub
  participant Fan as Connected Fans (N)
  participant AI as Gemini Adapter (Async)

  Sim->>DB: BEGIN IMMEDIATE
  Sim->>DB: Increment match_sequences.last_seq
  Sim->>DB: INSERT balls (seq, cycle, commentary_source)
  Sim->>DB: UPDATE matches (runs, wickets, legal_balls, innings/target)
  Sim->>DB: Score completed over predictions (10/3/0) if over ended
  Sim->>DB: COMMIT
  Sim->>DB: getMatchInsights() -> compact liveState (once per ball)
  Sim->>Hub: broadcastBall(matchId, { ...ball, match, liveState, sentAt })
  Hub->>Hub: Serialize & encode RFC6455 Buffer ONCE
  Hub-->>Fan: Write shared Buffer (TCP_NODELAY)
  Sim-->>AI: Async commentary/summary upgrade (non-blocking)
  AI-->>Hub: commentary_update / innings_summary (when validated)
```

### B. Reconnect Replay (`lastSeq` → High-Water `H` → Pending Buffer → Live)

```mermaid
sequenceDiagram
  participant Client as Reconnecting Client
  participant Hub as WebSocketHub
  participant DB as SQLite WAL

  Client->>Hub: GET /ws?matchId=demo&since=lastSeq
  Hub->>Hub: socket.setNoDelay(true)
  Hub->>Hub: Register client in state="replaying", pendingQueue=[]
  Hub->>DB: Capture high-water H = last_seq
  loop Async 150-row keyset batches (lastSeq, H]
    Hub->>DB: SELECT ... WHERE match_id=? AND seq>? AND seq<=H ORDER BY seq ASC LIMIT 150
    Hub-->>Client: writeFrame(ball) — await 'drain' if backpressured
    Hub->>Hub: setImmediate() yield to event loop
  end
  Note over Hub: Live balls arriving during replay append to pendingQueue
  Hub->>Hub: Sort/drain pendingQueue skipping seq <= lastSentSeq
  Hub-->>Client: Flush buffered live balls in strict ascending order
  Hub->>Hub: Transition client.state = "live"
```

- **Replay guarantees**: Uncapped by default (`WS_MAX_REPLAY_BALLS=0`), preserving strict ascending order with zero gaps or duplicates before live traffic resumes. If an operator sets `WS_MAX_REPLAY_BALLS > 0`, the server emits `replay_limited` with `nextSince` / `headSeq` for streaming REST catch-up (`GET /api/matches/:id/balls?since=<seq>`).
- **Client cursor discipline**: `public/app.js` only advances `state.lastSeq` contiguously (`n === state.lastSeq + 1`), persisting the cursor in `localStorage`.
- **Observability**: `perf_hooks.monitorEventLoopDelay` logs `p99` lag every 60s; `GET /api/realtime/status` exposes `lastSerializeMs`, `maxSerializeMs`, `maxWritableLength`, and `broadcasts`.

## 4. Security, Predictions & Moderation Mechanics

- **Passwords (`src/db.js`, `src/auth.js`)**: Salted `crypto.scryptSync` (`16-byte` random salt, `64-byte` derived key stored as `salt:hash`) verified via `crypto.timingSafeEqual`.
- **Tokens (`src/auth.js`)**: HS256 JWT (`7-day` TTL, explicit `alg === 'HS256'` and `typ === 'JWT'` validation, constant-time HMAC signature check).
- **Role Enforcement (`src/router.js`)**: Client-supplied roles are ignored on signup. Privileged routes (e.g. `POST /api/matches/:id/simulate`) return `401` anonymous and `403` for `fan`. Production seeds no default admin password.
- **Predictions (`src/matchEngine.js`)**: Only the next eligible over is accepted before its **first delivery** (illegal balls such as wides/no-balls still start and lock that over). Cycle/over eligibility is re-verified inside the transaction. Scoring uses actual over runs including extras: exact bucket = `10`, adjacent bucket = `3`, otherwise = `0`, settled once per `(match_id, cycle, innings, over_num)`.
- **Chat Rate Limit Before Moderation (`src/router.js`)**: Sliding window (`5` messages / `10s` per user) reserves its slot **synchronously before** any async Gemini moderation call, preventing concurrent bursts from bypassing limits (`429`). Blocked messages return `422` and are never persisted or broadcast.

## 5. Design Trade-Offs & 100,000-Fan Scale-Out Plan

| Decision | Benefit | Trade-Off / Limit |
| --- | --- | --- |
| **Single writer + SQLite WAL** | Zero external DB cost, ACID monotonic sequences, instant local setup | Single-writer lock contention under extreme concurrent chat/predictions |
| **Northflank `0.2 vCPU` / `512 MB`** | Free hosting with persistent volume | CPU scheduling stalls can push 50-client tail latency past `1s` (observed `1.407s` max live) |
| **`2.5s` simulator cadence vs `1s` fan-out target** | Continuous lively demo (`<= 3s` contract) | At `~34,560` balls/day, free-tier LLM quotas cannot uniquely generate every delivery |
| **Optional Redis Pub/Sub (`src/redisPubSub.js`)** | Zero-dependency RESP2 cross-instance fan-out + single-leader Lua lock | Pub/Sub itself is not durable — missed events must still recover from DB replay. **Not deployed in production** (free tier runs single-instance) |

### What Breaks First at 100,000 Fans
1. **File descriptors, RAM, and event-loop CPU** on one `0.2 vCPU` / `512 MB` Node.js process.
2. **Fan-out write loops** even with shared pre-encoded `Buffer` frames.
3. **SQLite single-writer lock** when thousands of concurrent predictions/chat writes contend with ball commits.

### Practical Scale-Out Plan
1. Keep **one elected simulator leader** committing deliveries to a durable managed database (e.g. Postgres) with a monotonic sequence allocator and transactional outbox.
2. Publish committed events via **Redis** (Streams or Pub/Sub using the `src/redisPubSub.js` pattern) to a fleet of stateless **WebSocket gateway workers** behind a load balancer.
3. Serve historical/missed-ball replay from **read replicas** + CDN-cached REST snapshots; keep backpressure/`drain` handling on every socket.
4. Separate chat/prediction write queues and enforce distributed rate limiting in Redis.
