const { generateBallCommentary, generateBallCommentaryGemini, generateInningsSummary } = require('./ai');
const { formatBallRow } = require('./ws');

const BUCKET_ORDER = ['0-5', '6-10', '11+'];

const SQUADS = {
  'Royal Strikers': {
    batters: ['V. Kohli', 'R. Sharma', 'S. Gill', 'S. Yadav', 'K. Rahul', 'H. Pandya', 'R. Jadeja', 'A. Patel', 'K. Yadav', 'M. Siraj', 'A. Singh'],
    bowlers: ['M. Siraj', 'A. Singh', 'H. Pandya', 'R. Jadeja', 'K. Yadav'],
  },
  'Coastal Titans': {
    batters: ['Y. Jaiswal', 'I. Kishan', 'S. Samson', 'T. Varma', 'R. Parag', 'R. Singh', 'W. Sundar', 'R. Ashwin', 'J. Bumrah', 'M. Shami', 'Y. Chahal'],
    bowlers: ['J. Bumrah', 'M. Shami', 'Y. Chahal', 'R. Ashwin', 'W. Sundar'],
  },
  'Northern Knights': {
    batters: ['F. du Plessis', 'R. Gaikwad', 'S. Dube', 'D. Conway', 'M. Dhoni', 'R. Ravindra', 'S. Thakur', 'D. Chahar', 'M. Pathirana', 'T. Deshpande', 'M. Theekshana'],
    bowlers: ['D. Chahar', 'M. Pathirana', 'S. Thakur', 'T. Deshpande', 'M. Theekshana'],
  },
  'Deccan Chargers': {
    batters: ['T. Head', 'A. Sharma', 'H. Klaasen', 'N. Reddy', 'A. Markram', 'S. Ahmed', 'P. Cummins', 'B. Kumar', 'T. Natarajan', 'M. Markande', 'J. Unadkat'],
    bowlers: ['P. Cummins', 'B. Kumar', 'T. Natarajan', 'J. Unadkat', 'M. Markande'],
  },
};

function getBucketForRuns(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

function scoreBucketPoints(predictedBucket, actualBucket) {
  const i1 = BUCKET_ORDER.indexOf(predictedBucket);
  const i2 = BUCKET_ORDER.indexOf(actualBucket);
  if (i1 === -1 || i2 === -1) return 0;
  const dist = Math.abs(i1 - i2);
  if (dist === 0) return 10;
  if (dist === 1) return 3;
  return 0;
}

function formatOvers(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function resolveMatch(db, idOrSlug) {
  if (idOrSlug === null || idOrSlug === undefined) return null;
  const raw = String(idOrSlug).trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    return db.prepare('SELECT * FROM matches WHERE id = ?').get(Number(raw)) || null;
  }
  return db.prepare('SELECT * FROM matches WHERE slug = ?').get(raw) || null;
}

function getPredictableOver(db, row) {
  if (row.status === 'completed') return null;
  const cycle = row.cycle || 1;
  const ballsInCurrentOver = db
    .prepare('SELECT COUNT(*) AS cnt FROM balls WHERE match_id = ? AND cycle = ? AND innings = ? AND over_num = ?')
    .get(row.id, cycle, row.innings, row.current_over).cnt;

  if (ballsInCurrentOver === 0) {
    return row.current_over;
  }
  if (row.current_over < row.max_overs) {
    return row.current_over + 1;
  }
  return null;
}

function formatMatchRow(row, db = null) {
  const runRate = row.legal_balls > 0 ? Number(((row.runs * 6) / row.legal_balls).toFixed(2)) : 0;
  const predictableOver = db ? getPredictableOver(db, row) : row.current_over;
  let requiredRunRate = null;
  if (row.innings === 2 && row.target != null && row.status !== 'completed') {
    const ballsLeft = Math.max(0, row.max_overs * 6 - row.legal_balls);
    const runsNeeded = Math.max(0, row.target - row.runs);
    requiredRunRate = ballsLeft > 0 ? Number(((runsNeeded * 6) / ballsLeft).toFixed(2)) : null;
  }
  return {
    id: row.id,
    slug: row.slug || `match-${row.id}`,
    cycle: row.cycle || 1,
    title: row.title,
    teamA: row.team_a,
    teamB: row.team_b,
    teamAShort: row.team_a_short,
    teamBShort: row.team_b_short,
    venue: row.venue,
    format: row.format,
    maxOvers: row.max_overs,
    status: row.status,
    innings: row.innings,
    battingTeam: row.batting_team,
    bowlingTeam: row.bowling_team,
    runs: row.runs,
    wickets: row.wickets,
    legalBalls: row.legal_balls,
    overs: formatOvers(row.legal_balls),
    runRate,
    currentOver: row.current_over,
    predictableOver,
    currentOverLocked: predictableOver !== row.current_over,
    innings1Runs: row.innings1_runs,
    innings1Wickets: row.innings1_wickets,
    innings1LegalBalls: row.innings1_legal_balls,
    innings1Overs: row.innings1_legal_balls != null ? formatOvers(row.innings1_legal_balls) : null,
    target: row.target,
    requiredRunRate,
    resultText: row.result_text,
    createdAt: row.created_at,
  };
}

function getLeaderboard(db, matchId, cycle = null) {
  let targetCycle = cycle;
  if (targetCycle == null) {
    const m = db.prepare('SELECT cycle FROM matches WHERE id = ?').get(matchId);
    targetCycle = m ? m.cycle || 1 : 1;
  }
  return db
    .prepare(`
      SELECT
        u.id AS userId,
        u.name AS name,
        COALESCE(SUM(CASE WHEN p.status = 'scored' THEN p.points ELSE 0 END), 0) AS points,
        COALESCE(SUM(CASE WHEN p.status = 'scored' AND p.points = 10 THEN 1 ELSE 0 END), 0) AS exactHits,
        COALESCE(SUM(CASE WHEN p.status = 'scored' AND p.points = 3 THEN 1 ELSE 0 END), 0) AS closeHits,
        COUNT(p.id) AS totalPredictions
      FROM predictions p
      JOIN users u ON u.id = p.user_id
      WHERE p.match_id = ? AND p.cycle = ?
      GROUP BY u.id
      ORDER BY points DESC, exactHits DESC, closeHits DESC, u.name ASC
    `)
    .all(matchId, targetCycle);
}

function getScorecard(db, matchId) {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!match) return null;

  const cycle = match.cycle || 1;
  const balls = db
    .prepare('SELECT * FROM balls WHERE match_id = ? AND cycle = ? ORDER BY seq ASC')
    .all(matchId, cycle);

  const inningsMap = new Map();
  for (const b of balls) {
    if (!inningsMap.has(b.innings)) {
      inningsMap.set(b.innings, {
        innings: b.innings,
        batting: new Map(),
        bowling: new Map(),
        extras: { total: 0, wides: 0, noBalls: 0, byes: 0, legByes: 0 },
        runs: 0,
        wickets: 0,
        legalBalls: 0,
      });
    }
    const inn = inningsMap.get(b.innings);
    inn.runs += b.runs;
    if (b.is_legal) inn.legalBalls += 1;
    if (b.is_wicket) inn.wickets += 1;

    inn.extras.total += b.extras;
    if (b.extra_type === 'wide') inn.extras.wides += b.extras;
    if (b.extra_type === 'noball') inn.extras.noBalls += b.extras;
    if (b.extra_type === 'bye') inn.extras.byes += b.extras;
    if (b.extra_type === 'legbye') inn.extras.legByes += b.extras;

    if (!inn.batting.has(b.batsman)) {
      inn.batting.set(b.batsman, {
        name: b.batsman,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        out: false,
        dismissal: 'not out',
      });
    }
    const bat = inn.batting.get(b.batsman);
    bat.runs += b.batsman_runs;
    if (b.extra_type !== 'wide') bat.balls += 1;
    if (b.batsman_runs === 4) bat.fours += 1;
    if (b.batsman_runs === 6) bat.sixes += 1;
    if (b.is_wicket) {
      const dismissed = b.dismissed_batsman || b.batsman;
      if (inn.batting.has(dismissed)) {
        const d = inn.batting.get(dismissed);
        d.out = true;
        d.dismissal = `${b.wicket_type || 'out'} b ${b.bowler}`;
      }
    }

    if (!inn.bowling.has(b.bowler)) {
      inn.bowling.set(b.bowler, { name: b.bowler, legalBalls: 0, runs: 0, wickets: 0 });
    }
    const bowl = inn.bowling.get(b.bowler);
    if (b.is_legal) bowl.legalBalls += 1;
    if (b.extra_type !== 'bye' && b.extra_type !== 'legbye') bowl.runs += b.runs;
    if (b.is_wicket && b.wicket_type !== 'run out') bowl.wickets += 1;
  }

  const inningsList = [...inningsMap.values()].map((inn) => ({
    innings: inn.innings,
    runs: inn.runs,
    wickets: inn.wickets,
    overs: formatOvers(inn.legalBalls),
    extras: inn.extras,
    batting: [...inn.batting.values()].map((p) => ({
      ...p,
      strikeRate: p.balls > 0 ? Number(((p.runs / p.balls) * 100).toFixed(1)) : 0,
    })),
    bowling: [...inn.bowling.values()].map((bw) => ({
      ...bw,
      overs: formatOvers(bw.legalBalls),
      economy: bw.legalBalls > 0 ? Number(((bw.runs * 6) / bw.legalBalls).toFixed(2)) : 0,
    })),
  }));

  return {
    matchId,
    currentInnings: match.innings,
    innings: inningsList,
  };
}

function scorePredictionsForOver(db, matchId, innings, overNum, cycle = 1) {
  const pending = db
    .prepare(`
      SELECT id, bucket FROM predictions
      WHERE match_id = ? AND cycle = ? AND innings = ? AND over_num = ? AND status = 'pending'
    `)
    .all(matchId, cycle, innings, overNum);

  if (pending.length === 0) return false;

  const overRow = db
    .prepare(`
      SELECT COALESCE(SUM(runs), 0) AS totalRuns
      FROM balls
      WHERE match_id = ? AND cycle = ? AND innings = ? AND over_num = ?
    `)
    .get(matchId, cycle, innings, overNum);

  const actualRuns = overRow ? overRow.totalRuns : 0;
  const actualBucket = getBucketForRuns(actualRuns);

  const updateStmt = db.prepare(`
    UPDATE predictions
    SET points = ?, actual_runs = ?, actual_bucket = ?, status = 'scored'
    WHERE id = ?
  `);

  for (const pred of pending) {
    const pts = scoreBucketPoints(pred.bucket, actualBucket);
    updateStmt.run(pts, actualRuns, actualBucket, pred.id);
  }
  return true;
}

function enrichBallCommentaryAsync(db, matchId, ball, wsHub, aiOptions = {}) {
  const apiKey = aiOptions.apiKey ?? process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  return generateBallCommentaryGemini(ball, aiOptions)
    .then((enriched) => {
      try {
        db.prepare('UPDATE balls SET commentary = ? WHERE id = ?').run(enriched, ball.id);
      } catch {
        // DB may already be closed in tests; ignore safely
        return;
      }
      if (wsHub) {
        wsHub.broadcastEvent(matchId, {
          type: 'commentary_update',
          matchId,
          seq: ball.seq,
          commentary: enriched,
        });
      }
    })
    .catch(() => {
      // Safe fallback: keep deterministic local commentary already stored & broadcast
    });
}

function generateInningsSummaryAsync(db, matchId, cycle, innings, wsHub, aiOptions = {}) {
  try {
    const existing = db
      .prepare('SELECT id FROM innings_summaries WHERE match_id = ? AND cycle = ? AND innings = ?')
      .get(matchId, cycle, innings);
    if (existing) return Promise.resolve(null);
  } catch {
    return Promise.resolve(null);
  }

  return generateInningsSummary(db, matchId, cycle, innings, aiOptions)
    .then((res) => {
      if (!res || !Array.isArray(res.highlights)) return null;
      try {
        db.prepare(`
          INSERT OR IGNORE INTO innings_summaries (match_id, cycle, innings, highlights_json, source)
          VALUES (?, ?, ?, ?, ?)
        `).run(matchId, cycle, innings, JSON.stringify(res.highlights), res.source || 'local-grounded');
      } catch {
        return null;
      }
      if (wsHub) {
        wsHub.broadcastEvent(matchId, {
          type: 'innings_summary',
          matchId,
          cycle,
          innings,
          highlights: res.highlights,
          source: res.source || 'local-grounded',
        });
      }
      return res;
    })
    .catch(() => null);
}

function recordBall(db, matchId, ballInput, wsHub, aiOptions = {}) {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!match) {
    const err = new Error('Match not found');
    err.statusCode = 404;
    throw err;
  }
  if (match.status === 'completed') {
    const err = new Error('Match is already completed');
    err.statusCode = 409;
    throw err;
  }

  const extraType = ballInput.extraType || null;
  const isLegal = extraType !== 'wide' && extraType !== 'noball';
  const batsmanRuns = Number(ballInput.batsmanRuns || 0);
  const extras = Number(ballInput.extras || 0);
  const totalRuns = batsmanRuns + extras;
  const isWicket = Boolean(ballInput.isWicket);
  const wicketType = isWicket ? ballInput.wicketType || 'caught' : null;
  const dismissedBatsman = isWicket ? ballInput.dismissedBatsman || ballInput.batsman : null;

  const overNum = Math.floor(match.legal_balls / 6) + 1;
  const ballInOver = (match.legal_balls % 6) + 1;

  const seqRow = db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM balls WHERE match_id = ?')
    .get(matchId);
  const nextSeq = (seqRow ? seqRow.maxSeq : 0) + 1;

  const commentary = generateBallCommentary({
    over: overNum,
    ballInOver,
    batsman: ballInput.batsman,
    bowler: ballInput.bowler,
    runs: totalRuns,
    batsmanRuns,
    extras,
    extraType,
    isWicket,
    wicketType,
    dismissedBatsman,
  });

  db.exec('BEGIN IMMEDIATE');
  let insertedBallRow;
  let updatedMatchRow;
  let scoredOver = false;
  let endedInningsNumber = null;
  let endedCycle = match.cycle || 1;

  try {
    const cycle = match.cycle || 1;
    const insertRes = db
      .prepare(`
        INSERT INTO balls (
          match_id, cycle, seq, innings, over_num, ball_in_over, batsman, bowler,
          runs, batsman_runs, extras, extra_type, is_legal, is_wicket, wicket_type,
          dismissed_batsman, commentary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        matchId,
        cycle,
        nextSeq,
        match.innings,
        overNum,
        ballInOver,
        ballInput.batsman,
        ballInput.bowler,
        totalRuns,
        batsmanRuns,
        extras,
        extraType,
        isLegal ? 1 : 0,
        isWicket ? 1 : 0,
        wicketType,
        dismissedBatsman,
        commentary
      );

    insertedBallRow = db.prepare('SELECT * FROM balls WHERE id = ?').get(Number(insertRes.lastInsertRowid));

    const newRuns = match.runs + totalRuns;
    const newWickets = match.wickets + (isWicket ? 1 : 0);
    const newLegalBalls = match.legal_balls + (isLegal ? 1 : 0);
    const overCompleted = isLegal && newLegalBalls % 6 === 0;
    const maxBalls = match.max_overs * 6;
    const inningsEnded =
      newWickets >= 10 ||
      newLegalBalls >= maxBalls ||
      (match.innings === 2 && match.target != null && newRuns >= match.target);

    if (overCompleted || inningsEnded) {
      scoredOver = scorePredictionsForOver(db, matchId, match.innings, overNum, cycle);
    }
    if (inningsEnded) {
      endedInningsNumber = match.innings;
      endedCycle = cycle;
    }

    if (inningsEnded && match.innings === 1) {
      const target = newRuns + 1;
      db.prepare(`
        UPDATE matches
        SET innings = 2,
            batting_team = ?,
            bowling_team = ?,
            runs = 0,
            wickets = 0,
            legal_balls = 0,
            current_over = 1,
            innings1_runs = ?,
            innings1_wickets = ?,
            innings1_legal_balls = ?,
            target = ?
        WHERE id = ?
      `).run(
        match.bowling_team,
        match.batting_team,
        newRuns,
        newWickets,
        newLegalBalls,
        target,
        matchId
      );
    } else if (inningsEnded && match.innings === 2) {
      let resultText;
      if (newRuns >= match.target) {
        const wktsRemaining = 10 - newWickets;
        resultText = `${match.batting_team} won by ${wktsRemaining} wicket${wktsRemaining !== 1 ? 's' : ''}`;
      } else if (newRuns === match.target - 1) {
        resultText = 'Match tied';
      } else {
        const runMargin = match.target - 1 - newRuns;
        resultText = `${match.bowling_team} won by ${runMargin} run${runMargin !== 1 ? 's' : ''}`;
      }
      db.prepare(`
        UPDATE matches
        SET runs = ?, wickets = ?, legal_balls = ?, current_over = ?, status = 'completed', result_text = ?
        WHERE id = ?
      `).run(newRuns, newWickets, newLegalBalls, overNum, resultText, matchId);
    } else {
      const nextCurrentOver = Math.floor(newLegalBalls / 6) + 1;
      db.prepare(`
        UPDATE matches
        SET runs = ?, wickets = ?, legal_balls = ?, current_over = ?, status = 'live'
        WHERE id = ?
      `).run(newRuns, newWickets, newLegalBalls, nextCurrentOver, matchId);
    }

    updatedMatchRow = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const ball = formatBallRow(insertedBallRow);
  const formattedMatch = formatMatchRow(updatedMatchRow, db);

  if (wsHub) {
    wsHub.broadcastBall(matchId, { ...ball, match: formattedMatch });
    wsHub.broadcastEvent(matchId, { type: 'match_update', match: formattedMatch });
    if (scoredOver) {
      wsHub.broadcastEvent(matchId, {
        type: 'leaderboard',
        matchId,
        cycle: formattedMatch.cycle,
        leaderboard: getLeaderboard(db, matchId, formattedMatch.cycle),
      });
    }
  }

  // Non-blocking async AI commentary & innings summary enrichment (fire-and-forget)
  enrichBallCommentaryAsync(db, matchId, ball, wsHub, aiOptions);
  if (endedInningsNumber != null) {
    generateInningsSummaryAsync(db, matchId, endedCycle, endedInningsNumber, wsHub, aiOptions);
  }

  return { ball, match: formattedMatch, scoredOver };
}

function startNextMatchCycle(db, matchId, wsHub) {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!match) return null;

  const nextCycle = (match.cycle || 1) + 1;
  db.prepare(`
    UPDATE matches
    SET cycle = ?,
        status = 'live',
        innings = 1,
        batting_team = team_a,
        bowling_team = team_b,
        runs = 0,
        wickets = 0,
        legal_balls = 0,
        current_over = 1,
        innings1_runs = NULL,
        innings1_wickets = NULL,
        innings1_legal_balls = NULL,
        target = NULL,
        result_text = NULL
    WHERE id = ?
  `).run(nextCycle, matchId);

  const updated = formatMatchRow(db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId), db);
  if (wsHub) {
    wsHub.broadcastEvent(matchId, { type: 'match_update', match: updated });
  }
  return updated;
}

class SimulatorManager {
  constructor(db, wsHub, aiOptions = {}) {
    this.db = db;
    this.wsHub = wsHub;
    this.aiOptions = aiOptions;
    this.timers = new Map(); // matchId -> { timer, intervalMs, loop }
  }

  isRunning(matchId) {
    return this.timers.has(matchId);
  }

  start(matchId, requestedIntervalMs = 2500, options = {}) {
    const match = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    if (!match) {
      const err = new Error('Match not found');
      err.statusCode = 404;
      throw err;
    }

    const loop = options.loop !== undefined ? Boolean(options.loop) : true;
    if (match.status === 'completed') {
      if (loop) {
        startNextMatchCycle(this.db, matchId, this.wsHub);
      } else {
        const err = new Error('Match is already completed');
        err.statusCode = 409;
        throw err;
      }
    }

    // Enforce at least one ball every 3 seconds (<= 3000ms)
    const intervalMs = Math.max(500, Math.min(3000, Number(requestedIntervalMs) || 2500));

    if (this.timers.has(matchId)) {
      clearInterval(this.timers.get(matchId).timer);
    }

    const timer = setInterval(() => {
      try {
        const current = this.db.prepare('SELECT status FROM matches WHERE id = ?').get(matchId);
        if (!current) {
          this.stop(matchId);
          return;
        }
        if (current.status === 'completed') {
          if (loop) {
            startNextMatchCycle(this.db, matchId, this.wsHub);
          } else {
            this.stop(matchId);
            return;
          }
        }
        this.step(matchId);
      } catch {
        this.stop(matchId);
      }
    }, intervalMs);
    timer.unref();

    this.timers.set(matchId, { timer, intervalMs, loop });
    return { running: true, matchId, intervalMs, loop };
  }

  stop(matchId) {
    const entry = this.timers.get(matchId);
    if (entry) {
      clearInterval(entry.timer);
      this.timers.delete(matchId);
    }
    return { running: false, matchId };
  }

  step(matchId) {
    const match = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    if (!match || match.status === 'completed') {
      return null;
    }

    const battingSquad = SQUADS[match.batting_team] || SQUADS['Royal Strikers'];
    const bowlingSquad = SQUADS[match.bowling_team] || SQUADS['Coastal Titans'];

    const strikerIdx = Math.min(match.wickets, battingSquad.batters.length - 1);
    const nonStrikerIdx = Math.min(match.wickets + 1, battingSquad.batters.length - 1);
    const batsman = Math.random() < 0.55 ? battingSquad.batters[strikerIdx] : battingSquad.batters[nonStrikerIdx];
    const overIndex = Math.floor(match.legal_balls / 6);
    const bowler = bowlingSquad.bowlers[overIndex % bowlingSquad.bowlers.length];

    const roll = Math.random();
    let ballInput;
    if (roll < 0.30) {
      ballInput = { batsman, bowler, batsmanRuns: 0, extras: 0, extraType: null, isWicket: false };
    } else if (roll < 0.62) {
      ballInput = { batsman, bowler, batsmanRuns: 1, extras: 0, extraType: null, isWicket: false };
    } else if (roll < 0.74) {
      ballInput = { batsman, bowler, batsmanRuns: 2, extras: 0, extraType: null, isWicket: false };
    } else if (roll < 0.86) {
      ballInput = { batsman, bowler, batsmanRuns: 4, extras: 0, extraType: null, isWicket: false };
    } else if (roll < 0.92) {
      ballInput = { batsman, bowler, batsmanRuns: 6, extras: 0, extraType: null, isWicket: false };
    } else if (roll < 0.95) {
      ballInput = { batsman, bowler, batsmanRuns: 0, extras: 1, extraType: 'wide', isWicket: false };
    } else if (roll < 0.97) {
      ballInput = { batsman, bowler, batsmanRuns: 1, extras: 1, extraType: 'noball', isWicket: false };
    } else {
      const types = ['caught', 'bowled', 'lbw', 'caught behind'];
      const wicketType = types[Math.floor(Math.random() * types.length)];
      ballInput = {
        batsman,
        bowler,
        batsmanRuns: 0,
        extras: 0,
        extraType: null,
        isWicket: true,
        wicketType,
        dismissedBatsman: batsman,
      };
    }

    return recordBall(this.db, matchId, ballInput, this.wsHub, this.aiOptions);
  }

  stopAll() {
    for (const matchId of [...this.timers.keys()]) {
      this.stop(matchId);
    }
  }
}

module.exports = {
  resolveMatch,
  getPredictableOver,
  getBucketForRuns,
  scoreBucketPoints,
  formatOvers,
  formatMatchRow,
  getLeaderboard,
  getScorecard,
  scorePredictionsForOver,
  recordBall,
  startNextMatchCycle,
  SimulatorManager,
};
