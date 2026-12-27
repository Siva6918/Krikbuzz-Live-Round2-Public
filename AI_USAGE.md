# AI Usage Log & Grounding Disclosure

This document clearly separates **Development AI Tools** (used while building, auditing, and documenting Krikbuzz Live) from **Production Runtime AI** (features invoked inside the running application). The developer reviewed, tested, and remains responsible for the final submitted implementation.

## 1. Development AI Assistance (Design-Time Only)

These tools do **not** run inside the live application unless explicitly noted under Section 2.

| Tool | Verified Purpose | Contribution / Artifact | Developer Review / Verification |
| --- | --- | --- | --- |
| **Google Gemini** | Also powers optional runtime AI (see Section 2); development usage limited to model/quota checks where configured | Optional runtime adapter target (`GEMINI_API_KEY`); no separate offline code-generation transcript recorded | Verified via mocked provider tests (`test/ai-provider.test.js`, `test/over-commentary.test.js`) and live smoke tests |
| **Google Antigravity** | Agentic development environment | Implemented, debugged, refactored, and tested backend/frontend code, G1 Redis Pub/Sub, mobile UI, cartoon avatars, and documentation updates | Reviewed git diffs, ran `66/66` automated tests, load tests, and browser viewport checks |
| **ChatGPT** | Architecture & requirements planning | Requirements breakdown, design discussions, implementation prompts, troubleshooting, and walkthrough preparation | Applied selectively in code; validated against actual source and runtime behavior |
| **ChatGPT Dot (Thor)** | Independent code & live evaluation | Independent live audit of `c144027`, REST/WS replay checks, 50-client timing evidence, health/deployment checks, debugging advice, and documentation review | Findings incorporated directly into `EVALUATION_EVIDENCE.md` and code fixes (incl. PR #2 `faa7289`) |
| **Skydive** | Development AI tool | AI-assisted development; specific tasks not recorded | Final codebase verified by developer via automated and live checks |
| **Claude** | Additional development AI tool | AI-assisted development; specific tasks not recorded | Final codebase verified by developer via automated and live checks |

## 2. Production Runtime AI (in `src/ai.js`)

When `GEMINI_API_KEY` is configured on the server, Krikbuzz Live uses the **Google Gemini REST API** strictly server-side (never exposed to clients) with timeouts, strict validation, per-flow quota budgets, and deterministic fallbacks. When no key is set or quota is exhausted, the app stays fully functional using grounded local fallbacks disclosed via `GET /api/ai/status`.

### A. Ball-by-Ball & Over-Batched Commentary
- **Functions**: `generateBallCommentary`, `generateOverCommentaryGemini`, `parseOverLines`, `renderAiLine`, `buildDeliveryFingerprint`, `lookupCachedCommentary`, `saveCachedCommentary`.
- **Flow**:
  1. Every delivery is scored, stored, and broadcast **immediately** with deterministic grounded text from `src/commentary-bank.js` (`'bank'` / `'deterministic'`) so the live feed is **never** blocked.
  2. For scripted league overs, `SimulatorManager.prepareScriptOverAi` checks `commentary_cache` using `buildDeliveryFingerprint(delivery, model, 'v2')` (SHA-256 of factual outcome/extras/wicket/shot/line/length + model + prompt version). Exact cache hits reuse the validated line as **`'gemini-cache'`** at zero API cost.
  3. Uncached deliveries request **one batched Gemini call per over** containing outcomes only (using `[BATTER]` / `[BOWLER]` tokens, no digits, no emojis, no invented facts). Invalid/contradictory lines are rejected; validated lines persist in `commentary_cache`, update `balls.commentary_source = 'gemini'`, and emit `commentary_update`.
- **Per-ball provenance**: `gemini`, `gemini-cache`, `bank`, `deterministic` — exposed via `GET /api/matches/:id/commentary-stats`.

### B. Fan Chat Moderation (`moderateChat` / `moderateChatLocal`)
- **Order of operations**: Atomic sliding-window rate limit (`5` messages / `10s` per user → HTTP `429`) executes **before** any external moderation call.
- **Normalization & local rules**: Unicode `NFKC`, zero-width character stripping, separator/leetspeak folding, English threats/harassment/slurs, Hindi/Hinglish and Telugu/transliterated abuse patterns, repetitive spam, and prompt-injection checks.
- **External classification**: Optionally calls Gemini expecting strict JSON `{"allowed": boolean, "reason": string}`. Blocked messages return HTTP `422` and are never saved or broadcast.
- **Fail-closed fallback limits**: If Gemini is unconfigured, timed out, or fails, only anchored clearly benign cricket phrases auto-pass; ambiguous text is held fail-closed (`local-hold-no-key` / `local-fallback-hold`). Subtle contextual harassment fallback edge cases remain an acknowledged limitation.

### C. Ask the Match (`answerMatchQuestion`)
- **Deterministic entity resolution first**: Resolves cycle squad players (full name, unique surname, ambiguous surname clarification such as `Kulkarni`), teams/short codes, wrong-team queries (`"<Player> plays for <Team>, not <Other>."`), and unknown named subjects **before** any LLM call.
- **Planner-only JSON**: Legacy free-text Gemini answer generation is **removed**. When Gemini runs, it may return **only** `{ "intent", "player", "team" }` from `ALLOWED_ASK_INTENTS`.
- **Server-executed facts**: Every stat and team association is computed deterministically via SQLite over **current-cycle balls only** and rendered with fixed templates. Out-of-scope, unrelated, or unsupported questions are refused explicitly.

### D. 3-Highlight Innings Summary (G2 — `generateInningsSummary`)
- Triggered asynchronously when an innings ends (and backfilled after fast-forward).
- Computes exactly 3 factual highlights scoped to `(match_id, cycle, innings)` and stored idempotently in `innings_summaries`.
- Validates Gemini output against innings facts; falls back safely to deterministic highlights on error or mismatch.

## 3. Gemini Environment Variables & Free-Tier Quota Math

Configured privately via environment variables (all blank in [.env.example](.env.example); never commit values):
- `GEMINI_API_KEY`, `GEMINI_MODEL` (default `gemini-flash-latest`), `AI_TIMEOUT_MS` (default `8000`)
- Per-flow model overrides: `GEMINI_MODEL_COMMENTARY`, `GEMINI_MODEL_MODERATION`, `GEMINI_MODEL_ASK`, `GEMINI_MODEL_SUMMARY`
- Commentary mode & batch budget: `AI_COMMENTARY_MODE` (`over` default), `AI_COMMENTARY_BATCH_HOURLY_QUOTA` (`300`), `AI_COMMENTARY_BATCH_DAILY_QUOTA` (`5500`)
- Global & per-flow protection caps: `AI_HOURLY_QUOTA` (`200`), `AI_DAILY_QUOTA` (`450` recommended under free-tier limit), `AI_COMMENTARY_HOURLY_QUOTA` (`40`), `AI_ASK_HOURLY_QUOTA` (`80`), `AI_MODERATION_HOURLY_QUOTA` (`60`), `AI_SUMMARY_HOURLY_QUOTA` (`20`)

### Honest Free-Tier Capacity Disclosure
- At `2.5s/ball` (`~34,560` deliveries/day), per-ball generation needs `34,560` calls/day and over-based batching (`6–7` balls/call) needs `~5,000–5,760` calls/day — exceeding typical free-tier daily caps (`~500 RPD`).
- `commentary_cache` significantly increases genuine AI reuse over time without enabling paid billing, but 100% unique LLM commentary for every delivery is **not** guaranteed on the free tier. Uncovered deliveries transparently remain `'bank'` / `'deterministic'`.
