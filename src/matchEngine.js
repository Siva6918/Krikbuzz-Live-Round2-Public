const {
  buildDeliveryFingerprint,
  generateBallCommentary,
  generateBallCommentaryGemini,
  generateInningsSummary,
  generateOverCommentaryGemini,
  lookupCachedCommentary,
  modelForFlow,
  renderAiLine,
  saveCachedCommentary,
} = require('./ai');
const { formatBallRow } = require('./ws');
const {
  FRANCHISES,
  hashString,
  getFranchise,
  getIstDayAndSlot,
  addDaysIst,
  generateDayFixtures,
} = require('./league');
const { LEAGUE_OVERS, generateFixtureScript } = require('./scriptEngine');

const BUCKET_ORDER = ['0-5', '6-10', '11+'];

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

function getInningsTeams(match, inningsNum) {
  const inn1Team =
    match.innings1_team || (match.innings === 2 ? match.bowling_team : match.batting_team) || match.team_a;
  const inn2Team =
    match.innings2_team || (match.innings === 2 ? match.batting_team : match.bowling_team) || match.team_b;
  const shortFor = (name) => {
    if (name === match.team_a) return match.team_a_short;
    if (name === match.team_b) return match.team_b_short;
    try {
      return getFranchise(name).short;
    } catch {
      return String(name || 'TBC').slice(0, 3).toUpperCase();
    }
  };
  const inn1Short = match.innings1_team_short || shortFor(inn1Team);
  const inn2Short = match.innings2_team_short || shortFor(inn2Team);
  if (Number(inningsNum) === 2) {
    return {
      battingTeam: inn2Team,
      battingTeamShort: inn2Short,
      bowlingTeam: inn1Team,
      bowlingTeamShort: inn1Short,
    };
  }
  return {
    battingTeam: inn1Team,
    battingTeamShort: inn1Short,
    bowlingTeam: inn2Team,
    bowlingTeamShort: inn2Short,
  };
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
  const inn1 = getInningsTeams(row, 1);
  const inn2 = getInningsTeams(row, 2);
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
    innings1Team: inn1.battingTeam,
    innings1TeamShort: inn1.battingTeamShort,
    innings2Team: inn2.battingTeam,
    innings2TeamShort: inn2.battingTeamShort,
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
    tossText: row.toss_text || null,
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
      const teams = getInningsTeams(match, b.innings);
      inningsMap.set(b.innings, {
        innings: b.innings,
        team: teams.battingTeam,
        teamShort: teams.battingTeamShort,
        battingTeam: teams.battingTeam,
        battingTeamShort: teams.battingTeamShort,
        bowlingTeam: teams.bowlingTeam,
        bowlingTeamShort: teams.bowlingTeamShort,
        batting: new Map(),
        bowling: new Map(),
        fallOfWickets: [],
        partnerships: [],
        currentStand: { runs: 0, balls: 0, wicketNum: 1 },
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

    inn.currentStand.runs += b.runs;
    if (b.is_legal) inn.currentStand.balls += 1;

    if (b.is_wicket) {
      const dismissed = b.dismissed_batsman || b.batsman;
      if (inn.batting.has(dismissed)) {
        const d = inn.batting.get(dismissed);
        d.out = true;
        const wType = b.wicket_type || 'out';
        if (wType === 'caught' && b.fielder) {
          d.dismissal = `c ${b.fielder} b ${b.bowler}`;
        } else if (wType === 'stumped' && b.fielder) {
          d.dismissal = `st ${b.fielder} b ${b.bowler}`;
        } else if (wType === 'run out') {
          d.dismissal = b.fielder ? `run out (${b.fielder})` : 'run out';
        } else {
          d.dismissal = `${wType} b ${b.bowler}`;
        }
      }
      inn.fallOfWickets.push({
        wicket: inn.wickets,
        score: `${inn.runs}/${inn.wickets}`,
        batsman: dismissed,
        over: formatOvers(inn.legalBalls),
      });
      inn.partnerships.push({ ...inn.currentStand });
      inn.currentStand = { runs: 0, balls: 0, wicketNum: inn.wickets + 1 };
    }

    if (!inn.bowling.has(b.bowler)) {
      inn.bowling.set(b.bowler, { name: b.bowler, legalBalls: 0, runs: 0, wickets: 0 });
    }
    const bowl = inn.bowling.get(b.bowler);
    if (b.is_legal) bowl.legalBalls += 1;
    if (b.extra_type !== 'bye' && b.extra_type !== 'legbye') bowl.runs += b.runs;
    if (b.is_wicket && b.wicket_type !== 'run out') bowl.wickets += 1;
  }

  const inningsList = [...inningsMap.values()].map((inn) => {
    const partnerships = [...inn.partnerships];
    if (inn.currentStand.runs > 0 || inn.currentStand.balls > 0) {
      partnerships.push({ ...inn.currentStand, unbroken: true });
    }
    return {
      innings: inn.innings,
      team: inn.team,
      teamShort: inn.teamShort,
      battingTeam: inn.battingTeam,
      battingTeamShort: inn.battingTeamShort,
      bowlingTeam: inn.bowlingTeam,
      bowlingTeamShort: inn.bowlingTeamShort,
      runs: inn.runs,
      wickets: inn.wickets,
      overs: formatOvers(inn.legalBalls),
      extras: inn.extras,
      fallOfWickets: inn.fallOfWickets,
      partnerships,
      batting: [...inn.batting.values()].map((p) => ({
        ...p,
        strikeRate: p.balls > 0 ? Number(((p.runs / p.balls) * 100).toFixed(1)) : 0,
      })),
      bowling: [...inn.bowling.values()].map((bw) => ({
        ...bw,
        overs: formatOvers(bw.legalBalls),
        economy: bw.legalBalls > 0 ? Number(((bw.runs * 6) / bw.legalBalls).toFixed(2)) : 0,
      })),
    };
  });

  const inn1 = getInningsTeams(match, 1);
  const inn2 = getInningsTeams(match, 2);

  return {
    matchId,
    cycle,
    currentInnings: match.innings,
    innings1Team: inn1.battingTeam,
    innings1TeamShort: inn1.battingTeamShort,
    innings2Team: inn2.battingTeam,
    innings2TeamShort: inn2.battingTeamShort,
    innings: inningsList,
  };
}

function getMatchInsights(db, matchId) {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!match) return null;

  const cycle = match.cycle || 1;
  const balls = db
    .prepare('SELECT * FROM balls WHERE match_id = ? AND cycle = ? AND innings = ? ORDER BY seq ASC')
    .all(matchId, cycle, match.innings);

  const batting = new Map();
  const bowling = new Map();
  const oversMap = new Map();
  let totalRuns = 0;
  let totalExtras = 0;
  let boundaryRuns = 0;
  let boundaryBalls = 0;
  let legalBalls = 0;
  let dotBalls = 0;
  let partnershipRuns = 0;
  let partnershipBalls = 0;

  for (const b of balls) {
    totalRuns += b.runs;
    totalExtras += Number(b.extras || 0);
    if (b.is_legal) legalBalls += 1;
    if (b.batsman_runs === 4 || b.batsman_runs === 6) {
      boundaryRuns += b.batsman_runs;
      boundaryBalls += 1;
    }
    if (b.is_legal && b.runs === 0) dotBalls += 1;

    if (b.is_wicket) {
      partnershipRuns = 0;
      partnershipBalls = 0;
    } else {
      partnershipRuns += b.runs;
      if (b.is_legal) partnershipBalls += 1;
    }

    if (!batting.has(b.batsman)) batting.set(b.batsman, { name: b.batsman, runs: 0, balls: 0, fours: 0, sixes: 0 });
    const bat = batting.get(b.batsman);
    bat.runs += b.batsman_runs;
    if (b.extra_type !== 'wide') bat.balls += 1;
    if (b.batsman_runs === 4) bat.fours += 1;
    if (b.batsman_runs === 6) bat.sixes += 1;

    if (!bowling.has(b.bowler)) bowling.set(b.bowler, { name: b.bowler, legalBalls: 0, runs: 0, wickets: 0 });
    const bw = bowling.get(b.bowler);
    if (b.is_legal) bw.legalBalls += 1;
    if (b.extra_type !== 'bye' && b.extra_type !== 'legbye') bw.runs += b.runs;
    if (b.is_wicket && b.wicket_type !== 'run out') bw.wickets += 1;

    if (!oversMap.has(b.over_num)) oversMap.set(b.over_num, { over: b.over_num, runs: 0, wickets: 0 });
    const ov = oversMap.get(b.over_num);
    ov.runs += b.runs;
    if (b.is_wicket) ov.wickets += 1;
  }

  const topScorer = [...batting.values()].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0] || null;
  const bestBowlerRaw = [...bowling.values()].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0] || null;
  const bestBowler = bestBowlerRaw
    ? {
        name: bestBowlerRaw.name,
        wickets: bestBowlerRaw.wickets,
        runs: bestBowlerRaw.runs,
        overs: formatOvers(bestBowlerRaw.legalBalls),
      }
    : null;

  const runsPerOver = [...oversMap.values()].sort((a, b) => a.over - b.over);
  const highestOver = [...runsPerOver].sort((a, b) => b.runs - a.runs || a.over - b.over)[0] || null;

  const currentTeams = getInningsTeams(match, match.innings);
  const lastBall = balls.length > 0 ? balls[balls.length - 1] : null;
  let lastWicket = null;
  for (let i = balls.length - 1; i >= 0; i--) {
    if (balls[i].is_wicket) {
      const wb = balls[i];
      lastWicket = {
        batsman: wb.dismissed_batsman || wb.batsman,
        bowler: wb.bowler,
        wicketType: wb.wicket_type || 'out',
        over: formatOvers(balls.slice(0, i + 1).filter((x) => x.is_legal).length),
      };
      break;
    }
  }
  const activeBatters = [];
  if (lastBall) {
    if (lastBall.batsman && batting.has(lastBall.batsman)) activeBatters.push(batting.get(lastBall.batsman));
    if (lastBall.non_striker && batting.has(lastBall.non_striker)) activeBatters.push(batting.get(lastBall.non_striker));
  }

  return {
    matchId,
    cycle,
    innings: match.innings,
    battingTeam: currentTeams.battingTeam,
    battingTeamShort: currentTeams.battingTeamShort,
    bowlingTeam: currentTeams.bowlingTeam,
    bowlingTeamShort: currentTeams.bowlingTeamShort,
    topScorer,
    bestBowler,
    activeBatters,
    currentBowler: lastBall && bowling.has(lastBall.bowler)
      ? {
          ...bowling.get(lastBall.bowler),
          overs: formatOvers(bowling.get(lastBall.bowler).legalBalls),
        }
      : null,
    lastWicket,
    extras: totalExtras,
    boundaryRunPct: totalRuns > 0 ? Number(((boundaryRuns / totalRuns) * 100).toFixed(1)) : 0,
    boundaryBallPct: legalBalls > 0 ? Number(((boundaryBalls / legalBalls) * 100).toFixed(1)) : 0,
    dotBallPct: legalBalls > 0 ? Number(((dotBalls / legalBalls) * 100).toFixed(1)) : 0,
    runsPerOver,
    partnership: { runs: partnershipRuns, balls: partnershipBalls },
    highestOver,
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
        db.prepare("UPDATE balls SET commentary = ?, commentary_source = 'gemini' WHERE id = ?").run(enriched, ball.id);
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
          commentarySource: 'gemini',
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

function emitPushTurningPoints(db, matchId, ball, prevMatchRow, updatedMatch, pushManager) {
  if (!pushManager) return;
  const cycle = updatedMatch.cycle || 1;
  const scoreStr = `${updatedMatch.runs}/${updatedMatch.wickets} (${updatedMatch.overs} ov)`;

  if (ball.isWicket) {
    pushManager.queueEvent(matchId, {
      topic: 'wicket',
      title: `WICKET! ${ball.dismissedBatsman || ball.batsman}`,
      body: `${ball.bowler} dismisses ${ball.dismissedBatsman || ball.batsman} (${ball.wicketType || 'out'}). ${updatedMatch.battingTeam} ${scoreStr}.`,
    });
  }

  // Batter 50 / 100 milestone derived strictly from stored balls
  if (ball.batsmanRuns > 0) {
    const batRow = db
      .prepare('SELECT COALESCE(SUM(batsman_runs), 0) AS total FROM balls WHERE match_id = ? AND cycle = ? AND innings = ? AND batsman = ?')
      .get(matchId, cycle, ball.innings, ball.batsman);
    const totalAfter = batRow ? batRow.total : 0;
    const totalBefore = totalAfter - ball.batsmanRuns;
    if (totalBefore < 100 && totalAfter >= 100) {
      pushManager.queueEvent(matchId, {
        topic: 'milestone',
        title: `CENTURY! ${ball.batsman} reaches ${totalAfter}`,
        body: `${ball.batsman} brings up 100! ${updatedMatch.battingTeam} ${scoreStr}.`,
      });
    } else if (totalBefore < 50 && totalAfter >= 50) {
      pushManager.queueEvent(matchId, {
        topic: 'milestone',
        title: `FIFTY! ${ball.batsman} reaches ${totalAfter}`,
        body: `${ball.batsman} brings up 50! ${updatedMatch.battingTeam} ${scoreStr}.`,
      });
    }
  }

  if (prevMatchRow.innings === 1 && updatedMatch.innings === 2) {
    pushManager.queueEvent(matchId, {
      topic: 'innings_end',
      title: `Innings Break: Target ${updatedMatch.target}`,
      body: `${updatedMatch.bowlingTeam} posted ${updatedMatch.innings1Runs}/${updatedMatch.innings1Wickets} (${updatedMatch.innings1Overs} ov).`,
    });
  }

  if (updatedMatch.status === 'completed' && updatedMatch.resultText) {
    pushManager.queueEvent(matchId, {
      topic: 'result',
      title: 'Match Result',
      body: updatedMatch.resultText,
    });
  } else if (updatedMatch.innings === 2 && updatedMatch.target != null) {
    const ballsLeft = updatedMatch.maxOvers * 6 - updatedMatch.legalBalls;
    const runsNeeded = updatedMatch.target - updatedMatch.runs;
    if (ballsLeft > 0 && ballsLeft <= 12 && runsNeeded > 0 && runsNeeded <= ballsLeft * 6) {
      pushManager.queueEvent(matchId, {
        topic: 'tight_finish',
        title: 'Tight Finish!',
        body: `${updatedMatch.battingTeam} need ${runsNeeded} off ${ballsLeft} balls (${scoreStr}).`,
      });
    }
  }
}

function recordBall(db, matchId, ballInput, wsHub, aiOptions = {}, pushManager = null, execOptions = {}) {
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

  // Use pre-generated commentary (script / bank / over-batched AI) or deterministic local fallback
  const commentary = ballInput.commentary
    ? ballInput.commentary
    : ballInput.aiLine
    ? renderAiLine(ballInput.aiLine, {
        over: overNum,
        ballInOver,
        batsman: ballInput.batsman,
        bowler: ballInput.bowler,
      })
    : generateBallCommentary({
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

  const commentarySource = ballInput.commentarySource
    ? String(ballInput.commentarySource)
    : ballInput.aiLine
    ? 'gemini'
    : ballInput.commentary
    ? 'bank'
    : 'deterministic';

  const commentaryLinesJson = Array.isArray(ballInput.commentaryLines)
    ? JSON.stringify(ballInput.commentaryLines)
    : JSON.stringify([commentary]);

  db.exec('BEGIN IMMEDIATE');
  let insertedBallRow;
  let updatedMatchRow;
  let scoredOver = false;
  let endedInningsNumber = null;
  let endedCycle = match.cycle || 1;

  try {
    const cycle = match.cycle || 1;
    // Durable monotonic sequence counter incremented atomically inside this transaction
    const seqCounterRow = db.prepare('SELECT last_seq FROM match_sequences WHERE match_id = ?').get(matchId);
    const baseSeq = seqCounterRow
      ? seqCounterRow.last_seq
      : db.prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM balls WHERE match_id = ?').get(matchId).maxSeq;
    const nextSeq = baseSeq + 1;
    db.prepare(`
      INSERT INTO match_sequences (match_id, last_seq) VALUES (?, ?)
      ON CONFLICT(match_id) DO UPDATE SET last_seq = excluded.last_seq
    `).run(matchId, nextSeq);

    const insertRes = db
      .prepare(`
        INSERT INTO balls (
          match_id, cycle, seq, innings, over_num, ball_in_over, batsman, non_striker, bowler, fielder,
          runs, batsman_runs, extras, extra_type, is_legal, is_wicket, wicket_type,
          dismissed_batsman, shot_direction, delivery_line, delivery_length, is_free_hit,
          commentary, commentary_lines, over_summary, commentary_source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        matchId,
        cycle,
        nextSeq,
        match.innings,
        overNum,
        ballInOver,
        ballInput.batsman,
        ballInput.nonStriker || null,
        ballInput.bowler,
        ballInput.fielder || null,
        totalRuns,
        batsmanRuns,
        extras,
        extraType,
        isLegal ? 1 : 0,
        isWicket ? 1 : 0,
        wicketType,
        dismissedBatsman,
        ballInput.shotDirection || null,
        ballInput.deliveryLine || null,
        ballInput.deliveryLength || null,
        ballInput.isFreeHit ? 1 : 0,
        commentary,
        commentaryLinesJson,
        ballInput.overSummary || null,
        commentarySource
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

  if (wsHub && !execOptions.suppressWs) {
    // M2: Compute compact authoritative liveState ONCE per delivery for all clients
    let liveState = null;
    try {
      const ins = getMatchInsights(db, matchId);
      if (ins) {
        liveState = {
          matchId,
          cycle: formattedMatch.cycle,
          innings: ins.innings,
          seq: ball.seq,
          battingTeam: ins.battingTeam,
          battingTeamShort: ins.battingTeamShort,
          bowlingTeam: ins.bowlingTeam,
          bowlingTeamShort: ins.bowlingTeamShort,
          runs: formattedMatch.runs,
          wickets: formattedMatch.wickets,
          legalBalls: formattedMatch.legalBalls,
          overs: formattedMatch.overs,
          runRate: formattedMatch.runRate,
          target: formattedMatch.target,
          requiredRunRate: formattedMatch.requiredRunRate,
          activeBatters: ins.activeBatters,
          currentBowler: ins.currentBowler,
          lastWicket: ins.lastWicket,
          partnership: ins.partnership,
          extras: ins.extras ?? 0,
        };
      }
    } catch {
      liveState = null;
    }
    wsHub.broadcastBall(matchId, { ...ball, match: formattedMatch, liveState });
    wsHub.broadcastEvent(matchId, { type: 'match_update', match: formattedMatch, liveState });
    if (match.innings === 1 && formattedMatch.innings === 2) {
      wsHub.broadcastEvent(matchId, {
        type: 'innings_break',
        matchId,
        cycle: formattedMatch.cycle,
        innings1Runs: formattedMatch.innings1Runs,
        innings1Wickets: formattedMatch.innings1Wickets,
        innings1Overs: formattedMatch.innings1Overs,
        target: formattedMatch.target,
      });
    }
    if (formattedMatch.status === 'completed') {
      wsHub.broadcastEvent(matchId, {
        type: 'fixture_end',
        matchId,
        cycle: formattedMatch.cycle,
        resultText: formattedMatch.resultText,
      });
    }
    if (scoredOver) {
      wsHub.broadcastEvent(matchId, {
        type: 'leaderboard',
        matchId,
        cycle: formattedMatch.cycle,
        leaderboard: getLeaderboard(db, matchId, formattedMatch.cycle),
      });
    }
  }

  // Non-blocking async AI commentary, innings summary & push turning-point triggers
  if (!execOptions.suppressAi && !ballInput.aiBatched && !ballInput.commentary) {
    enrichBallCommentaryAsync(db, matchId, ball, wsHub, aiOptions);
  }
  if (!execOptions.suppressAi && endedInningsNumber != null) {
    generateInningsSummaryAsync(db, matchId, endedCycle, endedInningsNumber, wsHub, aiOptions);
  }
  if (!execOptions.suppressPush) {
    emitPushTurningPoints(db, matchId, ball, match, formattedMatch, pushManager);
  }

  return { ball, match: formattedMatch, scoredOver };
}

function startNextMatchCycle(db, matchId, wsHub, options = {}) {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!match) return null;

  const nextCycle = (match.cycle || 1) + 1;
  const batFirst = options.batFirst || match.team_a;
  const bowlFirst = batFirst === match.team_b ? match.team_a : match.team_b;
  const batShort = batFirst === match.team_b ? match.team_b_short : match.team_a_short;
  const bowlShort = bowlFirst === match.team_b ? match.team_b_short : match.team_a_short;

  db.prepare(`
    UPDATE matches
    SET cycle = ?,
        status = 'live',
        innings = 1,
        batting_team = ?,
        bowling_team = ?,
        innings1_team = ?,
        innings1_team_short = ?,
        innings2_team = ?,
        innings2_team_short = ?,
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
  `).run(nextCycle, batFirst, bowlFirst, batFirst, batShort, bowlFirst, bowlShort, matchId);

  const updated = formatMatchRow(db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId), db);
  if (wsHub) {
    wsHub.broadcastEvent(matchId, { type: 'match_update', match: updated });
  }
  return updated;
}

function ensureDayFixturesInDb(db, dayStr) {
  const existing = db.prepare('SELECT COUNT(*) AS cnt FROM fixtures WHERE day = ?').get(dayStr).cnt;
  if (existing >= 72) return;
  const generated = generateDayFixtures(dayStr);
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO fixtures (day, slot, team_a, team_b, team_a_short, team_b_short, venue, start_ts, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'upcoming')
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const f of generated) {
      stmt.run(f.day, f.slot, f.teamA, f.teamB, f.teamAShort, f.teamBShort, f.venue, f.startTs);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function finalizePastFixtureRow(db, row) {
  if (row.status === 'completed' && row.scorecard_json) return;
  const script = generateFixtureScript({
    day: row.day,
    slot: row.slot,
    teamA: row.team_a,
    teamB: row.team_b,
    seed: hashString(`${row.day}:${row.slot}:${row.team_a_short}:${row.team_b_short}`),
  });
  db.prepare(`
    UPDATE fixtures
    SET status = 'completed',
        result_text = ?,
        team_a_score = ?,
        team_b_score = ?,
        scorecard_json = ?,
        key_moments_json = ?,
        player_of_match = ?,
        toss_text = ?,
        total_deliveries = ?,
        interval_ms = ?
    WHERE id = ?
  `).run(
    script.resultText,
    script.teamAScore,
    script.teamBScore,
    JSON.stringify(script.scorecardJson),
    JSON.stringify(script.keyMoments),
    script.playerOfMatch,
    script.tossText,
    script.totalDeliveries,
    script.intervalMs,
    row.id
  );
}

function pruneOldBalls() {
  // P0-2: Ball-by-ball history retention enabled through 31 Jan (and beyond). No rows are deleted.
  return { deleted: 0, retained: true };
}

function getLeagueTable(db) {
  const completed = db
    .prepare("SELECT team_a, team_b, result_text FROM fixtures WHERE status = 'completed' AND result_text IS NOT NULL")
    .all();
  const table = new Map(
    FRANCHISES.map((f) => [
      f.name,
      { team: f.name, short: f.short, color: f.color, played: 0, won: 0, lost: 0, tied: 0, points: 0 },
    ])
  );
  for (const row of completed) {
    const a = table.get(row.team_a);
    const b = table.get(row.team_b);
    if (!a || !b) continue;
    a.played += 1;
    b.played += 1;
    if (/tied/i.test(row.result_text)) {
      a.tied += 1;
      b.tied += 1;
      a.points += 1;
      b.points += 1;
    } else if (row.result_text.startsWith(row.team_a)) {
      a.won += 1;
      a.points += 2;
      b.lost += 1;
    } else {
      b.won += 1;
      b.points += 2;
      a.lost += 1;
    }
  }
  return [...table.values()].sort((x, y) => y.points - x.points || y.won - x.won || x.team.localeCompare(y.team));
}

function activateFixtureOnDemoMatch(db, fixtureRow, wsHub, fastForwardCount = 0) {
  const demoMatch = resolveMatch(db, 'demo');
  if (!demoMatch) return null;

  const script = generateFixtureScript({
    day: fixtureRow.day,
    slot: fixtureRow.slot,
    teamA: fixtureRow.team_a,
    teamB: fixtureRow.team_b,
    seed: hashString(`${fixtureRow.day}:${fixtureRow.slot}:${fixtureRow.team_a_short}:${fixtureRow.team_b_short}`),
  });

  // Reuse cycle if this fixture is already bound to demoMatch.cycle; otherwise start a new cycle
  let targetCycle = fixtureRow.cycle;
  if (!targetCycle) {
    const existingBalls = db
      .prepare('SELECT COUNT(*) AS cnt FROM balls WHERE match_id = ? AND cycle = ?')
      .get(demoMatch.id, demoMatch.cycle || 1).cnt;
    targetCycle = existingBalls > 0 ? (demoMatch.cycle || 1) + 1 : demoMatch.cycle || 1;
  }

  db.prepare(`
    UPDATE fixtures
    SET status = 'live',
        cycle = ?,
        toss_text = ?,
        total_deliveries = ?,
        interval_ms = ?
    WHERE id = ?
  `).run(targetCycle, script.tossText, script.totalDeliveries, script.intervalMs, fixtureRow.id);

  const alreadyPlayed = db
    .prepare('SELECT COUNT(*) AS cnt FROM balls WHERE match_id = ? AND cycle = ?')
    .get(demoMatch.id, targetCycle).cnt;

  const batFirstShort = script.batFirst === fixtureRow.team_b ? fixtureRow.team_b_short : fixtureRow.team_a_short;
  const bowlFirstShort = script.bowlFirst === fixtureRow.team_b ? fixtureRow.team_b_short : fixtureRow.team_a_short;

  if (alreadyPlayed === 0) {
    db.prepare(`
      UPDATE matches
      SET cycle = ?,
          title = ?,
          team_a = ?,
          team_b = ?,
          team_a_short = ?,
          team_b_short = ?,
          venue = ?,
          format = '35-Over',
          max_overs = ?,
          status = 'live',
          innings = 1,
          batting_team = ?,
          bowling_team = ?,
          innings1_team = ?,
          innings1_team_short = ?,
          innings2_team = ?,
          innings2_team_short = ?,
          runs = 0,
          wickets = 0,
          legal_balls = 0,
          current_over = 1,
          innings1_runs = NULL,
          innings1_wickets = NULL,
          innings1_legal_balls = NULL,
          target = NULL,
          result_text = NULL,
          toss_text = ?
      WHERE id = ?
    `).run(
      targetCycle,
      `${fixtureRow.team_a} vs ${fixtureRow.team_b} — Match ${fixtureRow.slot + 1}`,
      fixtureRow.team_a,
      fixtureRow.team_b,
      fixtureRow.team_a_short,
      fixtureRow.team_b_short,
      fixtureRow.venue,
      LEAGUE_OVERS,
      script.batFirst,
      script.bowlFirst,
      script.batFirst,
      batFirstShort,
      script.bowlFirst,
      bowlFirstShort,
      script.tossText,
      demoMatch.id
    );

    const ffTarget = Math.min(script.deliveries.length - 1, Math.max(0, fastForwardCount));
    for (let i = 0; i < ffTarget; i++) {
      recordBall(db, demoMatch.id, script.deliveries[i], null, {}, null, {
        suppressWs: true,
        suppressPush: true,
        suppressAi: true,
      });
    }
    // P1-1: Backfill accurate G2 3-highlight summary if fast-forward crossed innings 1
    const afterFf = db.prepare('SELECT innings FROM matches WHERE id = ?').get(demoMatch.id);
    if (afterFf && afterFf.innings >= 2) {
      generateInningsSummaryAsync(db, demoMatch.id, targetCycle, 1, null, {});
    }
  }

  const formatted = formatMatchRow(db.prepare('SELECT * FROM matches WHERE id = ?').get(demoMatch.id), db);
  if (wsHub) {
    wsHub.broadcastEvent(demoMatch.id, {
      type: 'fixture_start',
      matchId: demoMatch.id,
      cycle: formatted.cycle,
      match: formatted,
      tossText: script.tossText,
    });
    wsHub.broadcastEvent(demoMatch.id, { type: 'match_update', match: formatted });
  }

  return {
    fixtureId: fixtureRow.id,
    cycle: targetCycle,
    script,
    nextIndex: db.prepare('SELECT COUNT(*) AS cnt FROM balls WHERE match_id = ? AND cycle = ?').get(demoMatch.id, targetCycle).cnt,
  };
}

function syncScheduleAndFastForward(db, wsHub, nowMs = Date.now()) {
  const { day, slot, elapsedInSlotMs } = getIstDayAndSlot(nowMs);
  const tomorrow = addDaysIst(day, 1);

  ensureDayFixturesInDb(db, day);
  ensureDayFixturesInDb(db, tomorrow);

  // Finalize any past fixtures (< today, or today with slot < current slot)
  const pastRows = db
    .prepare("SELECT * FROM fixtures WHERE status != 'completed' AND (day < ? OR (day = ? AND slot < ?))")
    .all(day, day, slot);
  for (const r of pastRows) {
    finalizePastFixtureRow(db, r);
  }

  // History retained permanently (no 3-day deletion).
  const currentFixture = db.prepare('SELECT * FROM fixtures WHERE day = ? AND slot = ?').get(day, slot);
  if (!currentFixture) return null;

  const estDeliveriesDue = Math.floor(elapsedInSlotMs / 2500);
  return activateFixtureOnDemoMatch(db, currentFixture, wsHub, estDeliveriesDue);
}

function rollOutcome() {
  const roll = Math.random();
  const base = { batsmanRuns: 0, extras: 0, extraType: null, isWicket: false };
  if (roll < 0.30) return base;
  if (roll < 0.62) return { ...base, batsmanRuns: 1 };
  if (roll < 0.74) return { ...base, batsmanRuns: 2 };
  if (roll < 0.86) return { ...base, batsmanRuns: 4 };
  if (roll < 0.92) return { ...base, batsmanRuns: 6 };
  if (roll < 0.95) return { ...base, extras: 1, extraType: 'wide' };
  if (roll < 0.97) return { ...base, batsmanRuns: 1, extras: 1, extraType: 'noball' };
  const types = ['caught', 'bowled', 'lbw', 'caught behind'];
  return { ...base, isWicket: true, wicketType: types[Math.floor(Math.random() * types.length)] };
}

class SimulatorManager {
  constructor(db, wsHub, aiOptions = {}, pushManager = null) {
    this.db = db;
    this.wsHub = wsHub;
    this.aiOptions = aiOptions;
    this.pushManager = pushManager;
    this.timers = new Map(); // matchId -> { timer, intervalMs, loop }
    this.plans = new Map(); // `${matchId}:${cycle}:${innings}:${over}` -> over plan
    this.activeScripts = new Map(); // matchId -> { fixtureId, cycle, script, nextIndex }
    this.scriptOverAi = new Map(); // `${matchId}:${cycle}:${innings}:${over}` -> { requested, deliveries: [{ delivery, line, ball, applied }] }
  }

  prepareScriptOverAi(matchId, activeScript, startIndex) {
    const deliveries = activeScript?.script?.deliveries;
    if (!Array.isArray(deliveries) || startIndex >= deliveries.length) return;
    const first = deliveries[startIndex];
    const targetInnings = first.innings || 1;
    const targetOver = first.over || 1;
    const key = `${matchId}:${activeScript.cycle}:${targetInnings}:${targetOver}`;
    if (this.scriptOverAi.has(key)) return;

    const model = modelForFlow('commentary_batch', this.aiOptions.model);
    const overItems = [];
    for (let i = startIndex; i < deliveries.length; i++) {
      const d = deliveries[i];
      if ((d.innings || 1) !== targetInnings || (d.over || 1) !== targetOver) break;
      const fingerprint = buildDeliveryFingerprint(d, model, 'v2');
      const cached = lookupCachedCommentary(this.db, fingerprint);
      overItems.push({
        index: i,
        delivery: d,
        fingerprint,
        line: cached ? cached.line : null,
        source: cached ? 'gemini-cache' : null,
        ball: null,
        applied: false,
      });
    }
    if (overItems.length === 0) return;

    const entry = { key, matchId, items: overItems };
    // Prune older keys for this match so memory stays bounded
    for (const k of this.scriptOverAi.keys()) {
      if (k.startsWith(`${matchId}:`) && k !== key) {
        const parts = k.split(':');
        const kCycle = Number(parts[1]);
        const kOver = Number(parts[3]);
        if (kCycle < activeScript.cycle || kOver < targetOver - 1) this.scriptOverAi.delete(k);
      }
    }
    this.scriptOverAi.set(key, entry);

    const uncachedItems = overItems.filter((it) => !it.line);
    if (uncachedItems.length === 0 || !this.aiCommentaryEnabled()) return;

    const outcomes = uncachedItems.map((it) => ({
      batsmanRuns: Number(it.delivery.batsmanRuns || 0),
      extras: Number(it.delivery.extras || 0),
      extraType: it.delivery.extraType || null,
      isWicket: Boolean(it.delivery.isWicket),
      wicketType: it.delivery.wicketType || null,
    }));

    generateOverCommentaryGemini(outcomes, this.aiOptions)
      .then((lines) => {
        lines.forEach((line, idx) => {
          const item = uncachedItems[idx];
          if (!item || !line) return;
          item.line = line;
          item.source = 'gemini';
          saveCachedCommentary(this.db, item.fingerprint, line, 'gemini');
          if (item.ball && !item.applied) {
            this.applyLateLine(matchId, item);
          }
        });
      })
      .catch(() => {
        // Quota, timeout or bad output: keep deterministic commentary bank lines
      });
  }

  getScriptOverItem(matchId, activeScript, deliveryIndex) {
    const d = activeScript?.script?.deliveries?.[deliveryIndex];
    if (!d) return null;
    const key = `${matchId}:${activeScript.cycle}:${d.innings || 1}:${d.over || 1}`;
    const entry = this.scriptOverAi.get(key);
    if (!entry) return null;
    return entry.items.find((it) => it.index === deliveryIndex) || null;
  }

  setActiveScript(matchId, scriptState) {
    if (scriptState) {
      this.activeScripts.set(matchId, scriptState);
    }
  }

  aiCommentaryEnabled() {
    const apiKey = this.aiOptions.apiKey ?? process.env.GEMINI_API_KEY;
    return Boolean(apiKey) && (process.env.AI_COMMENTARY_MODE || 'over') !== 'ball';
  }

  // An "over plan" pre-rolls the next deliveries' outcomes so ONE model call can
  // write commentary for the whole over before those balls are bowled.
  getPlan(match, overOffset) {
    const overNum = Math.floor(match.legal_balls / 6) + 1 + overOffset;
    const key = `${match.id}:${match.cycle || 1}:${match.innings}:${overNum}`;
    let plan = this.plans.get(key);
    if (plan) return plan;

    plan = {
      key,
      matchId: match.id,
      ai: this.aiCommentaryEnabled(),
      next: 0,
      items: Array.from({ length: 8 }, () => ({ outcome: rollOutcome(), line: null, recorded: false })),
    };
    // keep only plans for this match's current and next over
    for (const k of this.plans.keys()) {
      if (k.startsWith(`${match.id}:`) && !k.endsWith(`:${overNum - 1}`)) this.plans.delete(k);
    }
    this.plans.set(key, plan);
    if (plan.ai) this.fetchPlanLines(plan);
    return plan;
  }

  fetchPlanLines(plan) {
    const model = modelForFlow('commentary_batch', this.aiOptions.model);
    const uncached = [];
    for (const item of plan.items) {
      const fp = buildDeliveryFingerprint(item.outcome, model, 'v2');
      item.fingerprint = fp;
      const cached = lookupCachedCommentary(this.db, fp);
      if (cached) {
        item.line = cached.line;
        item.source = 'gemini-cache';
      } else {
        uncached.push(item);
      }
    }
    if (uncached.length === 0) return;

    generateOverCommentaryGemini(uncached.map((i) => i.outcome), this.aiOptions)
      .then((lines) => {
        lines.forEach((line, idx) => {
          const item = uncached[idx];
          if (!item || !line) return;
          item.line = line;
          item.source = 'gemini';
          saveCachedCommentary(this.db, item.fingerprint, line, 'gemini');
          if (item.recorded && !item.applied) this.applyLateLine(plan.matchId, item);
        });
      })
      .catch(() => {
        // quota, timeout or bad output: balls keep their deterministic local commentary
      });
  }

  applyLateLine(matchId, item) {
    const ball = item.ball;
    const source = item.source || 'gemini';
    const text = renderAiLine(item.line, {
      over: ball.over,
      ballInOver: ball.ballInOver,
      batsman: ball.batsman,
      bowler: ball.bowler,
    });
    try {
      this.db.prepare('UPDATE balls SET commentary = ?, commentary_source = ? WHERE id = ?').run(text, source, ball.id);
    } catch {
      return;
    }
    item.applied = true;
    if (this.wsHub) {
      this.wsHub.broadcastEvent(matchId, { type: 'commentary_update', matchId, seq: ball.seq, commentary: text, commentarySource: source });
    }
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
    for (const k of this.plans.keys()) {
      if (k.startsWith(`${matchId}:`)) this.plans.delete(k);
    }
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

    const activeScript = this.activeScripts.get(matchId);
    if (activeScript && activeScript.script && activeScript.nextIndex < activeScript.script.deliveries.length) {
      const idx = activeScript.nextIndex;
      const delivery = activeScript.script.deliveries[idx];
      activeScript.nextIndex += 1;

      // Look ahead for cached and over-batched AI commentary on current and next over
      this.prepareScriptOverAi(matchId, activeScript, idx);
      if (this.aiCommentaryEnabled()) {
        const curInn = delivery.innings || 1;
        const curOver = delivery.over || 1;
        if (delivery.ballInOver >= 3 || (idx % 6 === 3)) {
          let nextOverIdx = idx + 1;
          while (nextOverIdx < activeScript.script.deliveries.length) {
            const nd = activeScript.script.deliveries[nextOverIdx];
            if ((nd.innings || 1) !== curInn || (nd.over || 1) !== curOver) {
              this.prepareScriptOverAi(matchId, activeScript, nextOverIdx);
              break;
            }
            nextOverIdx += 1;
          }
        }
      }

      const overItem = this.getScriptOverItem(matchId, activeScript, idx);
      let inputDelivery = delivery;
      if (overItem && overItem.line) {
        const rendered = renderAiLine(overItem.line, {
          over: delivery.over || Math.floor(match.legal_balls / 6) + 1,
          ballInOver: delivery.ballInOver || (match.legal_balls % 6) + 1,
          batsman: delivery.batsman,
          bowler: delivery.bowler,
        });
        const restLines = Array.isArray(delivery.commentaryLines) ? delivery.commentaryLines.slice(1) : [];
        inputDelivery = {
          ...delivery,
          commentary: rendered,
          commentaryLines: [rendered, ...restLines],
          commentarySource: overItem.source || 'gemini',
          aiBatched: true,
        };
        overItem.applied = true;
      }

      const res = recordBall(this.db, matchId, inputDelivery, this.wsHub, this.aiOptions, this.pushManager);
      if (overItem && res && res.ball) {
        overItem.ball = res.ball;
      }
      if (res.match.status === 'completed') {
        const completedFixtureId = activeScript.fixtureId;
        // Defer heavy script finalization off the hot tick so tick stays well under 50 ms
        setImmediate(() => {
          try {
            const fRow = this.db.prepare('SELECT * FROM fixtures WHERE id = ?').get(completedFixtureId);
            if (fRow) finalizePastFixtureRow(this.db, fRow);
          } catch {
            // ignore if DB closed
          }
        });
        // Advance seamlessly to next slot fixture on the very next tick
        const nextRow = this.db
          .prepare("SELECT * FROM fixtures WHERE status = 'upcoming' ORDER BY day ASC, slot ASC LIMIT 1")
          .get();
        if (nextRow) {
          const nextState = activateFixtureOnDemoMatch(this.db, nextRow, this.wsHub, 0);
          this.activeScripts.set(matchId, nextState);
        } else {
          this.activeScripts.delete(matchId);
        }
      }
      return res;
    }

    const battingSquad = getFranchise(match.batting_team).squad;
    const bowlingSquad = getFranchise(match.bowling_team).squad.filter((p) =>
      ['seamer', 'spinner', 'all-rounder'].includes(p.role)
    );

    const strikerIdx = Math.min(match.wickets, battingSquad.length - 1);
    const nonStrikerIdx = Math.min(match.wickets + 1, battingSquad.length - 1);
    const batsman = (Math.random() < 0.55 ? battingSquad[strikerIdx] : battingSquad[nonStrikerIdx]).name;
    const nonStriker = (batsman === battingSquad[strikerIdx].name ? battingSquad[nonStrikerIdx] : battingSquad[strikerIdx]).name;
    const overIndex = Math.floor(match.legal_balls / 6);
    const bowler = bowlingSquad[overIndex % bowlingSquad.length].name;

    const plan = this.getPlan(match, 0);
    const item = plan.items[plan.next] || { outcome: rollOutcome(), line: null };
    plan.next += 1;
    // Start writing the NEXT over's commentary while the 4th ball of this over is bowled.
    if (match.legal_balls % 6 === 3) this.getPlan(match, 1);

    const ballInput = { batsman, nonStriker, bowler, ...item.outcome };
    if (item.outcome.isWicket) ballInput.dismissedBatsman = batsman;
    if (plan.ai) {
      ballInput.aiBatched = true;
      if (item.line) {
        ballInput.aiLine = item.line;
        ballInput.commentarySource = item.source || 'gemini';
      }
    }

    const result = recordBall(this.db, matchId, ballInput, this.wsHub, this.aiOptions, this.pushManager);
    if (result && result.ball) {
      item.recorded = true;
      item.ball = result.ball;
    }
    return result;
  }

  stopAll() {
    for (const matchId of [...this.timers.keys()]) {
      this.stop(matchId);
    }
  }
}

module.exports = {
  resolveMatch,
  getInningsTeams,
  getPredictableOver,
  getBucketForRuns,
  scoreBucketPoints,
  formatOvers,
  formatMatchRow,
  getLeaderboard,
  getScorecard,
  getMatchInsights,
  scorePredictionsForOver,
  recordBall,
  startNextMatchCycle,
  ensureDayFixturesInDb,
  finalizePastFixtureRow,
  pruneOldBalls,
  getLeagueTable,
  syncScheduleAndFastForward,
  SimulatorManager,
};
