# AI Usage Log & Grounding Disclosure

## Runtime AI Flows (in `src/ai.js`)
1. **Ball-by-Ball Commentary (`generateBallCommentary` + `enrichBallCommentaryAsync`)**:
   - Generates a single line of commentary strictly from stored delivery fields (`batsman`, `bowler`, `runs`, `extraType`, `isWicket`, `over`, `ballInOver`).
   - Runs synchronously with deterministic templates so the live WebSocket feed is never blocked; optional Gemini enrichment runs fire-and-forget and validates that the batsman or bowler appears in the output.
2. **Fan Chat Moderation (`moderateChat`)**:
   - Checks per-user rate limit (`5` messages / `10s`) **before** invoking any external moderation call.
   - Applies deterministic local rules first, then optionally calls Gemini JSON classification (`{"allowed", "reason"}`), returning HTTP `422` on abuse and falling back safely to local rules on timeout/error.
3. **Ask the Match (`answerMatchQuestion`)**:
   - Computes exact match facts from SQLite (`matches`, `balls`, `predictions`) scoped to the active `cycle`.
   - Refuses out-of-scope questions immediately without spending external LLM budget.
   - When `GEMINI_API_KEY` is configured, sends only the `MATCH_DATA` JSON and validates that all numbers and player names in Gemini's reply exist in `MATCH_DATA`; otherwise falls back to deterministic local answers (`local-grounded-fallback`).
4. **Innings Summary (`generateInningsSummary` — G2)**:
   - Generates exactly 3 concise, factual highlights when an innings ends, scoped to `(match_id, cycle, innings)` and stored idempotently in `innings_summaries`.
   - Validates Gemini highlights against the innings' exact facts; falls back to deterministic highlights on error or validation failure.

## Provider Status
- **Local / Default**: No external AI key is required; deterministic data-grounded local engines run by default and are disclosed via `GET /api/ai/status` and in the UI.
- **Quota & Cost Protection**: `AI_HOURLY_QUOTA` (`200`), `AI_DAILY_QUOTA` (`1000`), and per-flow hourly caps (`AI_COMMENTARY_HOURLY_QUOTA=40`, `AI_ASK_HOURLY_QUOTA=80`, `AI_MODERATION_HOURLY_QUOTA=60`, `AI_SUMMARY_HOURLY_QUOTA=20`) ensure commentary never starves Ask, moderation, or summaries.

## Over-batched commentary and per-flow models
- Commentary uses one call per over on a high-quota model (`GEMINI_MODEL_COMMENTARY`), with its own call budget (`AI_COMMENTARY_BATCH_*`). Moderation, Ask and summaries can use other models, each with its own free-tier quota.
- Guardrails: the prompt carries outcomes only; lines must use `[BATTER]`/`[BOWLER]` tokens, no digits, no unknown names, and must agree with the outcome (a dot ball cannot say "six"). Anything else falls back to the deterministic local line.


## League Commentary Bank & AI Guardrails (`league-and-ui`)

- **Template-First 2–3 Line Commentary (`src/commentary-bank.js`)**: Deterministic seeded templates (8+ variants per event type) generate Cricbuzz-style event, shot/delivery detail, and match-context lines at zero API cost.
- **Optional Over-Batched Gemini Upgrade**: Reuses `generateOverCommentaryGemini` when `GEMINI_API_KEY` is configured and within free-tier hourly quota; strict validation rejects invented digits, unknown player names, or outcome contradictions and falls back to the commentary bank.


## Sustainable Commentary Budget & Planner-Only AI (`round2-100-target`)

- **Ask the Match (Deterministic Entity Resolution + Planner-Only)**: Legacy free-text answer generation is removed from `src/ai.js`. Known players, teams, wrong-team queries (`"<Player> plays for <Team>, not <Other>."`), ambiguous surnames (`Kulkarni`), and unknown players are resolved deterministically before any LLM call. When Gemini is called, it returns **only** JSON `{ "intent", "player", "team" }` from `ALLOWED_ASK_INTENTS`, and every number/team comes strictly from SQLite cycle balls.
- **Hardened Moderation (M5)**: Whole-message normalization (`NFKC`, zero-width stripping, leetspeak/separator folding) + English, Hindi/Hinglish, and Telugu/transliterated threat/abuse + prompt-injection detection. Even with no `GEMINI_API_KEY` or provider failure, subtle threats (`"Great match, I hope you get hurt"`, `"Good shot, you deserve to suffer"`) are blocked with HTTP `422`, ambiguous text is held fail-closed (`local-hold-no-key` / `local-fallback-hold`), and only anchored benign cricket cheering is auto-allowed.
- **Persistent Exact-Input Commentary Cache**: `buildDeliveryFingerprint` hashes exact factual delivery fields + model + prompt version (`v2`). `SimulatorManager.prepareScriptOverAi` checks `commentary_cache` before calling Gemini, requests Gemini only for uncached deliveries, persists validated outputs, and tracks honest per-ball provenance (`gemini`, `gemini-cache`, `bank`, `deterministic`) at `GET /api/matches/:id/commentary-stats`.
- **Honest Free-Tier Budget Math**: At `2.5s` per delivery (`~34,560` balls/day):
  - Per-ball Gemini calls: `34,560` RPD (impossible on free tier).
  - Over-based batching (`6–7` balls/call): `~5,000–5,760` RPD (still exceeds a `500 RPD` free-tier cap without paid billing or massive multi-over batching).
  - With `commentary_cache` keyed by exact delivery outcome/shot/line/length fingerprint, unique templates converge quickly across matches while staying strictly factual and zero-cost. When free-tier daily quota is exhausted, Krikbuzz Live falls back honestly to `src/commentary-bank.js` (`bank`/`deterministic`) and never relabels templates as Gemini. Paid billing is never enabled.
