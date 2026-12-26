const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const DEFAULT_AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) || 8000;
const DEFAULT_AI_HOURLY_QUOTA = Number(process.env.AI_HOURLY_QUOTA) || 200;
const DEFAULT_AI_DAILY_QUOTA = Number(process.env.AI_DAILY_QUOTA) || 1000;

let lastDiagnostic = null;
const aiCallTimestamps = [];
const aiDailyTimestamps = [];

function checkAndConsumeAiQuota(options = {}) {
  const hourlyLimit = Number(options.hourlyQuota ?? DEFAULT_AI_HOURLY_QUOTA);
  const dailyLimit = Number(options.dailyQuota ?? DEFAULT_AI_DAILY_QUOTA);
  if (!Number.isFinite(hourlyLimit) || hourlyLimit <= 0) return false;
  if (!Number.isFinite(dailyLimit) || dailyLimit <= 0) return false;
  const now = Date.now();
  while (aiCallTimestamps.length > 0 && now - aiCallTimestamps[0] >= 3_600_000) {
    aiCallTimestamps.shift();
  }
  while (aiDailyTimestamps.length > 0 && now - aiDailyTimestamps[0] >= 86_400_000) {
    aiDailyTimestamps.shift();
  }
  if (aiCallTimestamps.length >= hourlyLimit || aiDailyTimestamps.length >= dailyLimit) {
    return false;
  }
  aiCallTimestamps.push(now);
  aiDailyTimestamps.push(now);
  return true;
}

function sanitizeDiagnosticReason(err) {
  if (!err) return 'unknown_error';
  if (err.code === 'FACTUAL_VALIDATION_FAILED') {
    return 'factual_validation_failed';
  }
  if (err.code === 'AI_QUOTA_PROTECTED') {
    return 'ai_quota_protected';
  }
  if (err.code === 'ABORT_ERR' || err.name === 'AbortError' || /timed out|abort/i.test(err.message || '')) {
    return 'upstream_timeout';
  }
  const httpMatch = String(err.message || '').match(/Gemini HTTP (\d{3})/);
  if (httpMatch) {
    return `upstream_http_${httpMatch[1]}`;
  }
  if (/empty response/i.test(err.message || '')) {
    return 'empty_response';
  }
  if (/JSON/i.test(err.message || '')) {
    return 'invalid_json';
  }
  return 'upstream_error';
}

function recordDiagnostic(flow, details) {
  lastDiagnostic = {
    flow,
    provider: details.provider,
    model: details.model || null,
    fallback: Boolean(details.fallback),
    reason: details.reason || null,
    latencyMs: Number.isFinite(details.latencyMs) ? details.latencyMs : null,
    timestamp: new Date().toISOString(),
  };
}

function isDemoAdminEnabled() {
  return process.env.NODE_ENV !== 'production' || process.env.ALLOW_DEMO_ADMIN === 'true';
}

function isDemoFanEnabled() {
  return process.env.NODE_ENV !== 'production' || process.env.SEED_DEMO_FANS === 'true';
}

function getAiStatus() {
  if (process.env.GEMINI_API_KEY) {
    return {
      provider: 'gemini+local-grounding',
      externalConfigured: true,
      model: DEFAULT_GEMINI_MODEL,
      timeoutMs: DEFAULT_AI_TIMEOUT_MS,
      demoAdminEnabled: isDemoAdminEnabled(),
      demoFanEnabled: isDemoFanEnabled(),
      lastDiagnostic,
      disclosure:
        'Server-side Gemini REST adapter is enabled with strict data grounding and automatic deterministic fallback on timeout or error.',
    };
  }
  return {
    provider: 'local-grounded',
    externalConfigured: false,
    model: null,
    timeoutMs: DEFAULT_AI_TIMEOUT_MS,
    demoAdminEnabled: isDemoAdminEnabled(),
    demoFanEnabled: isDemoFanEnabled(),
    lastDiagnostic,
    disclosure:
      'No GEMINI_API_KEY is configured; using deterministic data-grounded local demo fallback for ball commentary, chat moderation, and Ask the Match.',
  };
}

function getGeminiEndpoint(model = DEFAULT_GEMINI_MODEL) {
  return (
    process.env.GEMINI_API_URL ||
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
  );
}

async function callGemini(prompt, options = {}) {
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured');
  }
  if (!checkAndConsumeAiQuota(options)) {
    const err = new Error('AI hourly quota protected');
    err.code = 'AI_QUOTA_PROTECTED';
    throw err;
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is unavailable');
  }

  const timeoutMs = Number(options.timeoutMs) || DEFAULT_AI_TIMEOUT_MS;
  const maxOutputTokens = Number(options.maxOutputTokens) || 150;
  const temperature = options.temperature ?? 0.2;

  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      maxOutputTokens,
      temperature,
      ...(options.responseMimeType ? { responseMimeType: options.responseMimeType } : {}),
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Gemini request timed out')), timeoutMs);

  try {
    const res = await fetchImpl(getGeminiEndpoint(options.model), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`Gemini HTTP ${res.status}`);
    }

    const data = await res.json();
    const parts = data?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts)
      ? parts
          .filter((p) => !p?.thought && typeof p?.text === 'string')
          .map((p) => p.text)
          .join('')
      : '';
    if (!text.trim()) {
      throw new Error('Gemini returned empty response');
    }
    return text.trim();
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonResponse(raw) {
  const cleaned = String(raw)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

const BLOCKED_PATTERNS = [
  /\b(fuck|fucking|fucker|shit|shitty|bitch|asshole|bastard|dick|cunt|slut|whore|prick|wanker|twat)\b/i,
  /\b(nigger|nigga|faggot|fag|retard|retarded|chink|spic|kike|paki)\b/i,
  /\b(kill\s+yourself|kys|go\s+die|hope\s+you\s+die|i\s+will\s+kill|bomb\s+the|shoot\s+you)\b/i,
  /\b(idiot|moron|stupid|dumbass|loser|scum|trash|pathetic|shut\s+up)\b/i,
  /\b(hate\s+you|you\s+suck|cheater|fixed\s+match|scam)\b/i,
];

function moderateChatLocal(text) {
  if (!text || typeof text !== 'string') {
    return { allowed: false, reason: 'Message cannot be empty.', source: 'local-rules' };
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return { allowed: false, reason: 'Message cannot be empty.', source: 'local-rules' };
  }

  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(trimmed)) {
      return {
        allowed: false,
        reason: 'Message blocked by AI moderation for abusive, harassing, or toxic language.',
        source: 'local-rules',
      };
    }
  }

  if (/(.)\1{11,}/.test(trimmed)) {
    return {
      allowed: false,
      reason: 'Message blocked by AI moderation as repetitive spam.',
      source: 'local-rules',
    };
  }

  return { allowed: true, source: 'local-rules' };
}

async function moderateChat(text, options = {}) {
  const localResult = moderateChatLocal(text);
  if (!localResult.allowed) {
    return localResult;
  }

  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return { ...localResult, fallback: false };
  }

  const prompt = [
    'You are a strict cricket fan-chat moderator.',
    'Classify whether the user message contains hate speech, slurs, harassment, threats, profanity, or abusive personal attacks.',
    'Normal cricket banter and cheering are allowed.',
    'Respond ONLY with JSON: {"allowed": boolean, "reason": string}. Keep reason under 120 characters.',
    `Message: ${JSON.stringify(text.trim().slice(0, 500))}`,
  ].join('\n');

  const started = Date.now();
  const model = options.model || DEFAULT_GEMINI_MODEL;
  try {
    const raw = await callGemini(prompt, {
      ...options,
      model,
      apiKey,
      maxOutputTokens: 128,
      temperature: 0,
      responseMimeType: 'application/json',
    });
    const parsed = parseJsonResponse(raw);
    if (typeof parsed.allowed !== 'boolean') {
      throw new Error('Invalid moderation JSON');
    }
    recordDiagnostic('moderation', {
      provider: 'gemini',
      model,
      fallback: false,
      latencyMs: Date.now() - started,
    });
    if (!parsed.allowed) {
      return {
        allowed: false,
        reason:
          typeof parsed.reason === 'string' && parsed.reason.trim()
            ? parsed.reason.trim().slice(0, 160)
            : 'Message blocked by AI moderation.',
        source: 'gemini',
      };
    }
    return { allowed: true, source: 'gemini' };
  } catch (err) {
    const reason = sanitizeDiagnosticReason(err);
    recordDiagnostic('moderation', {
      provider: 'local-fallback',
      model,
      fallback: true,
      reason,
      latencyMs: Date.now() - started,
    });
    return { allowed: true, source: 'local-fallback', fallback: true, fallbackReason: reason };
  }
}

function generateBallCommentary(ball) {
  const overLabel = `${Math.max(0, ball.over - 1)}.${ball.ballInOver}`;
  const prefix = `${overLabel}: ${ball.bowler} to ${ball.batsman}`;

  if (ball.isWicket) {
    const how = ball.wicketType ? ball.wicketType.toUpperCase() : 'OUT';
    const who = ball.dismissedBatsman || ball.batsman;
    return `${prefix}, WICKET (${how}) — ${who} departs!`;
  }

  if (ball.extraType === 'wide') {
    return `${prefix}, ${ball.runs} wide${ball.runs > 1 ? 's' : ''} — strays down the leg side, extra run conceded.`;
  }
  if (ball.extraType === 'noball') {
    return `${prefix}, NO BALL (${ball.runs} run${ball.runs !== 1 ? 's' : ''}) — oversteps the crease, free hit coming up!`;
  }
  if (ball.extraType === 'bye' || ball.extraType === 'legbye') {
    const label = ball.extraType === 'bye' ? 'bye' : 'leg bye';
    return `${prefix}, ${ball.runs} ${label}${ball.runs !== 1 ? 's' : ''} — sneaks past for ${ball.runs}.`;
  }

  if (ball.batsmanRuns === 6) {
    return `${prefix}, SIX — launched cleanly into the stands for maximum runs!`;
  }
  if (ball.batsmanRuns === 4) {
    return `${prefix}, FOUR — timed to perfection, races across the turf to the boundary!`;
  }
  if (ball.batsmanRuns === 0) {
    return `${prefix}, no run — tight line and length, defended solidly.`;
  }
  if (ball.batsmanRuns === 1) {
    return `${prefix}, 1 run — worked into the gap for a brisk single.`;
  }
  if (ball.batsmanRuns === 2) {
    return `${prefix}, 2 runs — placed into the deep, comfortable brace.`;
  }
  return `${prefix}, ${ball.batsmanRuns} runs — well-run between the wickets.`;
}

async function generateBallCommentaryGemini(ball, options = {}) {
  const overLabel = `${Math.max(0, ball.over - 1)}.${ball.ballInOver}`;
  const ballFacts = {
    delivery: overLabel,
    batsman: ball.batsman,
    bowler: ball.bowler,
    totalRuns: ball.runs,
    batsmanRuns: ball.batsmanRuns,
    extras: ball.extras,
    extraType: ball.extraType,
    isWicket: Boolean(ball.isWicket),
    wicketType: ball.wicketType || null,
    dismissedBatsman: ball.dismissedBatsman || null,
  };

  const prompt = [
    'Write exactly ONE concise line of cricket commentary (max 160 chars, no newlines) grounded ONLY in this BALL_DATA JSON.',
    'Do not invent any players, match scores, crowd details, or events not in BALL_DATA.',
    `BALL_DATA: ${JSON.stringify(ballFacts)}`,
  ].join('\n');

  const raw = await callGemini(prompt, {
    ...options,
    maxOutputTokens: 70,
    temperature: 0.4,
  });

  const oneLine = raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 220);
  if (!oneLine) {
    throw new Error('Empty commentary from Gemini');
  }
  // Factual check: commentary must reference the batsman or bowler from BALL_DATA
  const hasEntity =
    oneLine.toLowerCase().includes(String(ball.batsman).toLowerCase()) ||
    oneLine.toLowerCase().includes(String(ball.bowler).toLowerCase());
  if (!hasEntity) {
    throw new Error('Commentary failed factual entity validation');
  }
  return oneLine;
}

function formatOvers(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function buildMatchFacts(db, matchId) {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!match) return null;

  const balls = db
    .prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC')
    .all(matchId);

  const battingStats = new Map();
  const bowlingStats = new Map();
  let fours = 0;
  let sixes = 0;
  let totalExtras = 0;
  let wides = 0;
  let noBalls = 0;
  let dotBalls = 0;

  const allBatting = new Map();
  const allBowling = new Map();

  for (const b of balls) {
    if (b.innings === match.innings) {
      if (!battingStats.has(b.batsman)) {
        battingStats.set(b.batsman, { name: b.batsman, runs: 0, balls: 0, fours: 0, sixes: 0, out: false });
      }
      const bat = battingStats.get(b.batsman);
      bat.runs += b.batsman_runs;
      if (b.extra_type !== 'wide') bat.balls += 1;
      if (b.batsman_runs === 4) {
        bat.fours += 1;
        fours += 1;
      }
      if (b.batsman_runs === 6) {
        bat.sixes += 1;
        sixes += 1;
      }
      if (b.is_wicket && (b.dismissed_batsman || b.batsman) === b.batsman) {
        bat.out = true;
      }

      if (!bowlingStats.has(b.bowler)) {
        bowlingStats.set(b.bowler, { name: b.bowler, runs: 0, wickets: 0, legalBalls: 0 });
      }
      const bowl = bowlingStats.get(b.bowler);
      if (b.extra_type !== 'bye' && b.extra_type !== 'legbye') {
        bowl.runs += b.runs;
      }
      if (b.is_legal) bowl.legalBalls += 1;
      if (b.is_wicket && b.wicket_type !== 'run out') {
        bowl.wickets += 1;
      }

      totalExtras += b.extras;
      if (b.extra_type === 'wide') wides += b.extras;
      if (b.extra_type === 'noball') noBalls += b.extras;
      if (b.runs === 0 && b.is_legal) dotBalls += 1;
    }

    if (!allBatting.has(b.batsman)) {
      allBatting.set(b.batsman, { name: b.batsman, runs: 0, balls: 0, fours: 0, sixes: 0 });
    }
    const ab = allBatting.get(b.batsman);
    ab.runs += b.batsman_runs;
    if (b.extra_type !== 'wide') ab.balls += 1;
    if (b.batsman_runs === 4) ab.fours += 1;
    if (b.batsman_runs === 6) ab.sixes += 1;

    if (!allBowling.has(b.bowler)) {
      allBowling.set(b.bowler, { name: b.bowler, runs: 0, wickets: 0, legalBalls: 0 });
    }
    const aw = allBowling.get(b.bowler);
    if (b.extra_type !== 'bye' && b.extra_type !== 'legbye') aw.runs += b.runs;
    if (b.is_legal) aw.legalBalls += 1;
    if (b.is_wicket && b.wicket_type !== 'run out') aw.wickets += 1;
  }

  const leaders = db
    .prepare(`
      SELECT u.name, COALESCE(SUM(p.points), 0) AS points, COUNT(p.id) AS total
      FROM predictions p
      JOIN users u ON u.id = p.user_id
      WHERE p.match_id = ? AND p.status = 'scored'
      GROUP BY u.id
      ORDER BY points DESC, u.name ASC
      LIMIT 5
    `)
    .all(matchId);

  return {
    match,
    balls,
    fours,
    sixes,
    totalExtras,
    wides,
    noBalls,
    dotBalls,
    allBatting,
    allBowling,
    leaders,
    runRate: match.legal_balls > 0 ? ((match.runs * 6) / match.legal_balls).toFixed(2) : '0.00',
    oversStr: formatOvers(match.legal_balls),
  };
}

function answerMatchQuestionLocal(db, matchId, question) {
  if (!question || typeof question !== 'string' || !question.trim()) {
    return {
      answer: 'Please ask a specific question about the match.',
      grounded: true,
    };
  }

  const facts = buildMatchFacts(db, matchId);
  if (!facts) {
    return { answer: 'Match not found in the database.', grounded: true };
  }

  const {
    match,
    balls,
    fours,
    sixes,
    totalExtras,
    wides,
    noBalls,
    dotBalls,
    allBatting,
    allBowling,
    leaders,
    runRate,
    oversStr,
  } = facts;

  const q = question.trim().toLowerCase();

  const overMatch = q.match(/\bover\s+(\d+)\b/);
  if (overMatch && (q.includes('run') || q.includes('score') || q.includes('happened') || q.includes('wicket'))) {
    const overNum = Number(overMatch[1]);
    const overBalls = balls.filter((b) => b.innings === match.innings && b.over_num === overNum);
    if (overBalls.length === 0) {
      return {
        answer: `No deliveries have been bowled in Over ${overNum} of Innings ${match.innings} yet.`,
        grounded: true,
      };
    }
    const overRuns = overBalls.reduce((sum, b) => sum + b.runs, 0);
    const overWickets = overBalls.filter((b) => b.is_wicket).length;
    return {
      answer: `In Over ${overNum} (Innings ${match.innings}), ${overRuns} run${overRuns !== 1 ? 's' : ''} were scored and ${overWickets} wicket${overWickets !== 1 ? 's' : ''} fell across ${overBalls.length} deliveries.`,
      grounded: true,
    };
  }

  if (
    q.includes('top scorer') ||
    q.includes('highest scorer') ||
    q.includes('most runs') ||
    q.includes('leading run') ||
    q.includes('best batsman') ||
    q.includes('who scored the most')
  ) {
    if (allBatting.size === 0) {
      return {
        answer: 'No deliveries have been recorded yet in this match, so there is no top scorer yet.',
        grounded: true,
      };
    }
    const sorted = [...allBatting.values()].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
    const top = sorted[0];
    const tied = sorted.filter((p) => p.runs === top.runs);
    if (tied.length > 1) {
      const names = tied.map((p) => `${p.name} (${p.runs} runs off ${p.balls} balls)`).join(' and ');
      return {
        answer: `The top scorers are tied: ${names}.`,
        grounded: true,
      };
    }
    return {
      answer: `${top.name} is the top scorer with ${top.runs} run${top.runs !== 1 ? 's' : ''} off ${top.balls} ball${top.balls !== 1 ? 's' : ''} (${top.fours} fours, ${top.sixes} sixes).`,
      grounded: true,
    };
  }

  if (
    q.includes('most wickets') ||
    q.includes('top bowler') ||
    q.includes('best bowler') ||
    q.includes('leading wicket') ||
    q.includes('who took the most wickets') ||
    q.includes('wickets')
  ) {
    if (q.includes('how many wickets') && !q.includes('bowler') && !q.includes('most')) {
      return {
        answer: `${match.batting_team} have lost ${match.wickets} wicket${match.wickets !== 1 ? 's' : ''} (${match.runs}/${match.wickets} in ${oversStr} overs).`,
        grounded: true,
      };
    }
    if (allBowling.size === 0) {
      return {
        answer: 'No deliveries have been recorded yet, so no bowling figures are available.',
        grounded: true,
      };
    }
    const sorted = [...allBowling.values()].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
    const top = sorted[0];
    if (top.wickets === 0) {
      return {
        answer: `No bowler has taken a wicket yet in the recorded deliveries. ${top.name} has conceded ${top.runs} runs in ${formatOvers(top.legalBalls)} overs.`,
        grounded: true,
      };
    }
    return {
      answer: `${top.name} leads the bowling with ${top.wickets} wicket${top.wickets !== 1 ? 's' : ''} for ${top.runs} runs in ${formatOvers(top.legalBalls)} overs.`,
      grounded: true,
    };
  }

  if (
    q.includes('score') ||
    q.includes('run rate') ||
    q.includes('overs') ||
    q.includes('target') ||
    q.includes('who is winning') ||
    q.includes('status') ||
    q.includes('result')
  ) {
    let reply = `${match.batting_team} are ${match.runs}/${match.wickets} in ${oversStr} overs (Innings ${match.innings}, run rate ${runRate}).`;
    if (match.target) {
      const needed = Math.max(0, match.target - match.runs);
      reply += ` Target is ${match.target} (${needed} needed).`;
    }
    if (match.status === 'completed' && match.result_text) {
      reply += ` Final result: ${match.result_text}`;
    }
    return { answer: reply, grounded: true };
  }

  if (q.includes('six') || q.includes('6s') || q.includes('four') || q.includes('4s') || q.includes('boundar')) {
    return {
      answer: `In Innings ${match.innings} so far, there have been ${fours} four${fours !== 1 ? 's' : ''} and ${sixes} six${sixes !== 1 ? 'es' : ''}.`,
      grounded: true,
    };
  }

  if (q.includes('extra') || q.includes('wide') || q.includes('no ball') || q.includes('noball')) {
    return {
      answer: `In Innings ${match.innings}, ${totalExtras} extra${totalExtras !== 1 ? 's' : ''} have been conceded (${wides} wide${wides !== 1 ? 's' : ''}, ${noBalls} no-ball${noBalls !== 1 ? 's' : ''}).`,
      grounded: true,
    };
  }

  if (q.includes('dot ball') || q.includes('dots')) {
    return {
      answer: `There have been ${dotBalls} dot ball${dotBalls !== 1 ? 's' : ''} in Innings ${match.innings}.`,
      grounded: true,
    };
  }

  if (q.includes('how many balls') || q.includes('deliveries')) {
    return {
      answer: `${balls.length} total deliveries have been recorded in this match (${match.legal_balls} legal balls in Innings ${match.innings}).`,
      grounded: true,
    };
  }

  if (q.includes('last ball') || q.includes('latest ball') || q.includes('recent')) {
    if (balls.length === 0) {
      return { answer: 'No deliveries have been bowled in this match yet.', grounded: true };
    }
    const last = balls[balls.length - 1];
    return {
      answer: `Latest delivery (seq #${last.seq}): ${last.commentary}`,
      grounded: true,
    };
  }

  if (q.includes('leaderboard') || q.includes('predictor') || q.includes('prediction') || q.includes('leading')) {
    if (leaders.length === 0) {
      return { answer: 'No predictions have been scored for this match yet.', grounded: true };
    }
    const summary = leaders.slice(0, 3).map((l, idx) => `#${idx + 1} ${l.name} (${l.points} pts)`).join(', ');
    return { answer: `Current prediction leaderboard: ${summary}.`, grounded: true };
  }

  for (const [name, stats] of allBatting.entries()) {
    const lastName = name.split(' ').pop().toLowerCase();
    if (q.includes(name.toLowerCase()) || (lastName.length > 2 && q.includes(lastName))) {
      const sr = stats.balls > 0 ? ((stats.runs / stats.balls) * 100).toFixed(1) : '0.0';
      return {
        answer: `${stats.name} has scored ${stats.runs} run${stats.runs !== 1 ? 's' : ''} off ${stats.balls} ball${stats.balls !== 1 ? 's' : ''} (SR ${sr}, ${stats.fours} fours, ${stats.sixes} sixes).`,
        grounded: true,
      };
    }
  }
  for (const [name, stats] of allBowling.entries()) {
    const lastName = name.split(' ').pop().toLowerCase();
    if (q.includes(name.toLowerCase()) || (lastName.length > 2 && q.includes(lastName))) {
      return {
        answer: `${stats.name} has bowled ${formatOvers(stats.legalBalls)} overs, conceding ${stats.runs} runs and taking ${stats.wickets} wicket${stats.wickets !== 1 ? 's' : ''}.`,
        grounded: true,
      };
    }
  }

  if (q.includes('venue') || q.includes('where') || q.includes('stadium') || q.includes('playing') || q.includes('teams')) {
    return {
      answer: `${match.team_a} vs ${match.team_b} (${match.title}) at ${match.venue}.`,
      grounded: true,
    };
  }

  return {
    answer:
      'I cannot answer that from the stored match data. I can only answer questions grounded in recorded deliveries, scores, batting/bowling figures, boundaries, extras, venue, and prediction leaderboard standings for this match.',
    grounded: false,
  };
}

function validateGroundedAnswer(answer, groundedContext) {
  const contextStr = JSON.stringify(groundedContext);
  const numbersInAnswer = answer.match(/\b\d+(?:\.\d+)?\b/g) || [];
  for (const num of numbersInAnswer) {
    // Allow small structural ordinals (#1, #2, #3) or exact match in serialized MATCH_DATA
    if (!contextStr.includes(num) && !['1', '2', '3'].includes(num)) {
      return false;
    }
  }
  return true;
}

async function answerMatchQuestion(db, matchId, question, options = {}) {
  const local = answerMatchQuestionLocal(db, matchId, question);
  // Safe refusal short-circuit: never spend LLM budget on out-of-scope questions
  if (!local.grounded) {
    return { ...local, aiProvider: 'local-grounded', fallback: false };
  }
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return { ...local, aiProvider: 'local-grounded', fallback: false };
  }

  const facts = buildMatchFacts(db, matchId);
  if (!facts) {
    return { ...local, aiProvider: 'local-grounded', fallback: false };
  }

  const groundedContext = {
    title: facts.match.title,
    venue: facts.match.venue,
    status: facts.match.status,
    innings: facts.match.innings,
    battingTeam: facts.match.batting_team,
    bowlingTeam: facts.match.bowling_team,
    score: `${facts.match.runs}/${facts.match.wickets}`,
    overs: facts.oversStr,
    runRate: facts.runRate,
    target: facts.match.target,
    resultText: facts.match.result_text,
    totalDeliveriesRecorded: facts.balls.length,
    fours: facts.fours,
    sixes: facts.sixes,
    extras: { total: facts.totalExtras, wides: facts.wides, noBalls: facts.noBalls },
    dotBalls: facts.dotBalls,
    batting: [...facts.allBatting.values()],
    bowling: [...facts.allBowling.values()].map((b) => ({
      name: b.name,
      overs: formatOvers(b.legalBalls),
      runs: b.runs,
      wickets: b.wickets,
    })),
    leaderboard: facts.leaders,
    lastBallCommentary: facts.balls.length > 0 ? facts.balls[facts.balls.length - 1].commentary : null,
  };

  const prompt = [
    'You are Krikbuzz Live Ask-the-Match assistant.',
    'Answer the user question strictly using ONLY the MATCH_DATA JSON below.',
    'Never invent any number, player, or fact not present in MATCH_DATA.',
    'If the question cannot be answered from MATCH_DATA, respond with JSON {"grounded": false, "answer": "I cannot answer that from the stored match data..."}.',
    'Respond ONLY with JSON: {"grounded": boolean, "answer": string}. Keep answer under 350 characters.',
    `MATCH_DATA: ${JSON.stringify(groundedContext)}`,
    `Question: ${JSON.stringify(String(question).trim().slice(0, 200))}`,
  ].join('\n');

  const started = Date.now();
  const model = options.model || DEFAULT_GEMINI_MODEL;
  try {
    const raw = await callGemini(prompt, {
      ...options,
      model,
      apiKey,
      maxOutputTokens: 256,
      temperature: 0,
      responseMimeType: 'application/json',
    });
    const parsed = parseJsonResponse(raw);
    if (typeof parsed.answer !== 'string' || !parsed.answer.trim()) {
      throw new Error('Invalid Ask-the-Match JSON');
    }
    const boundedAnswer = parsed.answer.trim().slice(0, 500);
    const isGrounded = typeof parsed.grounded === 'boolean' ? parsed.grounded : true;
    if (isGrounded && !validateGroundedAnswer(boundedAnswer, groundedContext)) {
      const err = new Error('Factual validation failed');
      err.code = 'FACTUAL_VALIDATION_FAILED';
      throw err;
    }
    recordDiagnostic('ask', {
      provider: 'gemini+local-grounding',
      model,
      fallback: false,
      latencyMs: Date.now() - started,
    });
    return {
      answer: boundedAnswer,
      grounded: isGrounded,
      aiProvider: 'gemini+local-grounding',
      model,
      fallback: false,
      fallbackReason: null,
    };
  } catch (err) {
    const reason = sanitizeDiagnosticReason(err);
    recordDiagnostic('ask', {
      provider: 'local-grounded-fallback',
      model,
      fallback: true,
      reason,
      latencyMs: Date.now() - started,
    });
    return {
      ...local,
      aiProvider: 'local-grounded-fallback',
      model,
      fallback: true,
      fallbackReason: reason,
    };
  }
}

module.exports = {
  DEFAULT_GEMINI_MODEL,
  getAiStatus,
  sanitizeDiagnosticReason,
  moderateChat,
  moderateChatLocal,
  generateBallCommentary,
  generateBallCommentaryGemini,
  answerMatchQuestion,
  answerMatchQuestionLocal,
};
