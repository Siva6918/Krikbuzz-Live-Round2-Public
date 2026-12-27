const { getFranchise, mulberry32 } = require('./league');
const {
  SHOT_DIRECTIONS,
  DELIVERY_LINES,
  DELIVERY_LENGTHS,
  buildBallCommentaryLines,
  buildOverSummaryLine,
} = require('./commentary-bank');

const LEAGUE_OVERS = 35;
const MAX_OVERS_PER_BOWLER = Math.ceil(LEAGUE_OVERS / 5); // 7

function pickDismissalType(rng, isFreeHit, hasSpinner) {
  if (isFreeHit) return 'run out';
  const r = rng();
  if (r < 0.55) return 'caught';
  if (r < 0.75) return 'bowled';
  if (r < 0.87) return 'lbw';
  if (r < 0.93) return 'run out';
  if (r < 0.98) return hasSpinner ? 'stumped' : 'caught';
  return 'caught and bowled';
}

function selectBowlers(squadXI) {
  const candidates = squadXI.filter((p) => ['seamer', 'spinner', 'all-rounder'].includes(p.role));
  const sorted = [...candidates].sort((a, b) => b.bowlSkill - a.bowlSkill);
  const chosen = sorted.slice(0, 5);
  if (chosen.length < 5) {
    for (const p of squadXI) {
      if (!chosen.includes(p)) chosen.push(p);
      if (chosen.length === 5) break;
    }
  }
  return chosen;
}

function simulateInningsScript({
  rng,
  innings,
  battingTeam,
  bowlingTeam,
  maxOvers,
  target,
  seed,
}) {
  const batXI = getFranchise(battingTeam).squad.slice(0, 11);
  const bowlXI = getFranchise(bowlingTeam).squad.slice(0, 11);
  const bowlers = selectBowlers(bowlXI);
  const keeper = bowlXI.find((p) => p.role === 'wicket-keeper') || bowlXI[4];
  const bowlerOvers = new Map(bowlers.map((b) => [b.name, 0]));

  const batterStats = new Map(
    batXI.map((p) => [
      p.name,
      { name: p.name, initials: p.initials, role: p.role, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, dismissal: 'not out' },
    ])
  );
  const bowlerStats = new Map(
    bowlers.map((p) => [
      p.name,
      { name: p.name, initials: p.initials, legalBalls: 0, runs: 0, wickets: 0, maidens: 0 },
    ])
  );

  let strikerIdx = 0;
  let nonStrikerIdx = 1;
  let nextBatIdx = 2;
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let partnershipRuns = 0;
  let partnershipBalls = 0;
  let lastBowlerName = null;
  let isFreeHit = false;
  let consecutiveWicketStreak = 0;
  let lastWicketBowler = null;
  const extrasSummary = { total: 0, wides: 0, noBalls: 0, byes: 0, legByes: 0 };
  const fow = [];
  const deliveries = [];

  for (let overNum = 1; overNum <= maxOvers; overNum++) {
    if (wickets >= 10 || (target != null && runs >= target)) break;

    const eligible = bowlers.filter(
      (b) => (bowlerOvers.get(b.name) || 0) < MAX_OVERS_PER_BOWLER && b.name !== lastBowlerName
    );
    const pool = eligible.length > 0 ? eligible : bowlers.filter((b) => (bowlerOvers.get(b.name) || 0) < MAX_OVERS_PER_BOWLER);
    const minOvers = Math.min(...pool.map((b) => bowlerOvers.get(b.name) || 0));
    const balancedPool = pool.filter((b) => (bowlerOvers.get(b.name) || 0) === minOvers);
    const bowler = balancedPool[Math.floor(rng() * balancedPool.length)];
    lastBowlerName = bowler.name;
    bowlerOvers.set(bowler.name, (bowlerOvers.get(bowler.name) || 0) + 1);

    let overLegalBalls = 0;
    let overRuns = 0;
    let overWickets = 0;

    while (overLegalBalls < 6) {
      if (wickets >= 10 || (target != null && runs >= target)) break;

      const striker = batXI[strikerIdx];
      const nonStriker = batXI[nonStrikerIdx];
      const shotDirection = SHOT_DIRECTIONS[Math.floor(rng() * SHOT_DIRECTIONS.length)];
      const deliveryLine = DELIVERY_LINES[Math.floor(rng() * DELIVERY_LINES.length)];
      const deliveryLength = DELIVERY_LENGTHS[Math.floor(rng() * DELIVERY_LENGTHS.length)];

      // Determine phase & chase pacing
      const isPowerplay = overNum <= 6;
      const isDeath = overNum > maxOvers - 5;
      const skillDelta = (striker.batSkill - bowler.bowlSkill) * 0.012;

      let chaseFactor = 1.0;
      if (target != null) {
        const ballsLeft = maxOvers * 6 - legalBalls;
        const needed = target - runs;
        const rrr = ballsLeft > 0 ? (needed * 6) / ballsLeft : 12;
        if (rrr > 8.5) chaseFactor = 1.18;
        else if (rrr < 4.5 && overNum < maxOvers - 3) chaseFactor = 0.85;
      }

      const roll = rng();
      let batsmanRuns = 0;
      let extras = 0;
      let extraType = null;
      let isLegal = true;
      let isWicket = false;
      let wicketType = null;
      let fielder = null;
      const currentFreeHit = isFreeHit;

      if (roll < 0.03) {
        // Wide (~3%)
        isLegal = false;
        extraType = 'wide';
        extras = rng() < 0.88 ? 1 : 2;
      } else if (roll < 0.04) {
        // No-ball (~1%), triggers Free Hit next ball
        isLegal = false;
        extraType = 'noball';
        extras = 1;
        batsmanRuns = rng() < 0.55 ? 0 : rng() < 0.7 ? 1 : 4;
      } else if (roll < 0.05) {
        // Bye or leg-bye (~1%)
        extraType = rng() < 0.4 ? 'bye' : 'legbye';
        extras = rng() < 0.8 ? 1 : 2;
      } else {
        // Standard legal ball
        const baseWicketProb = isPowerplay ? 0.034 : isDeath ? 0.052 : 0.029;
        const wicketProb = Math.max(0.012, baseWicketProb - skillDelta * 0.5);
        const sixProb = Math.min(0.14, (isDeath ? 0.075 : isPowerplay ? 0.038 : 0.026) * chaseFactor + Math.max(0, skillDelta));
        const fourProb = Math.min(0.22, (isDeath ? 0.14 : isPowerplay ? 0.12 : 0.085) * chaseFactor + Math.max(0, skillDelta));
        const dotProb = isDeath ? 0.24 : isPowerplay ? 0.36 : 0.40;

        const r2 = rng();
        if (r2 < wicketProb) {
          if (currentFreeHit) {
            if (rng() < 0.18) {
              isWicket = true;
              wicketType = 'run out';
              fielder = bowlXI[Math.floor(rng() * bowlXI.length)].name;
            } else {
              batsmanRuns = 1;
            }
          } else {
            isWicket = true;
            wicketType = pickDismissalType(rng, false, bowler.role === 'spinner');
            if (wicketType === 'caught' || wicketType === 'run out') {
              const fielders = bowlXI.filter((p) => p.name !== bowler.name);
              fielder = fielders[Math.floor(rng() * fielders.length)].name;
            } else if (wicketType === 'stumped') {
              fielder = keeper.name;
            }
          }
        } else if (r2 < wicketProb + dotProb) {
          batsmanRuns = 0;
        } else if (r2 < wicketProb + dotProb + 0.31) {
          batsmanRuns = 1;
        } else if (r2 < wicketProb + dotProb + 0.31 + 0.09) {
          batsmanRuns = 2;
        } else if (r2 < wicketProb + dotProb + 0.31 + 0.09 + 0.015) {
          batsmanRuns = 3;
        } else if (r2 < wicketProb + dotProb + 0.31 + 0.09 + 0.015 + fourProb) {
          batsmanRuns = 4;
        } else if (r2 < wicketProb + dotProb + 0.31 + 0.09 + 0.015 + fourProb + sixProb) {
          batsmanRuns = 6;
        } else {
          batsmanRuns = 1;
        }
      }

      const totalRuns = batsmanRuns + extras;
      runs += totalRuns;
      overRuns += totalRuns;
      if (isLegal) {
        legalBalls += 1;
        overLegalBalls += 1;
      }

      const bStat = batterStats.get(striker.name);
      bStat.runs += batsmanRuns;
      if (extraType !== 'wide') bStat.balls += 1;
      if (batsmanRuns === 4) bStat.fours += 1;
      if (batsmanRuns === 6) bStat.sixes += 1;

      const bwStat = bowlerStats.get(bowler.name);
      if (isLegal) bwStat.legalBalls += 1;
      if (extraType !== 'bye' && extraType !== 'legbye') bwStat.runs += totalRuns;

      extrasSummary.total += extras;
      if (extraType === 'wide') extrasSummary.wides += extras;
      if (extraType === 'noball') extrasSummary.noBalls += extras;
      if (extraType === 'bye') extrasSummary.byes += extras;
      if (extraType === 'legbye') extrasSummary.legByes += extras;

      let milestoneReached = null;
      const prevBatterRuns = bStat.runs - batsmanRuns;
      if (prevBatterRuns < 50 && bStat.runs >= 50) milestoneReached = 50;
      else if (prevBatterRuns < 100 && bStat.runs >= 100) milestoneReached = 100;

      let isHatTrick = false;
      if (isWicket) {
        wickets += 1;
        overWickets += 1;
        bStat.out = true;
        bStat.dismissal =
          wicketType === 'caught'
            ? `c ${fielder} b ${bowler.name}`
            : wicketType === 'stumped'
            ? `st ${fielder} b ${bowler.name}`
            : wicketType === 'run out'
            ? `run out (${fielder})`
            : wicketType === 'caught and bowled'
            ? `c & b ${bowler.name}`
            : `${wicketType} b ${bowler.name}`;

        if (wicketType !== 'run out') {
          bwStat.wickets += 1;
          if (lastWicketBowler === bowler.name) consecutiveWicketStreak += 1;
          else consecutiveWicketStreak = 1;
          lastWicketBowler = bowler.name;
          if (consecutiveWicketStreak >= 3) isHatTrick = true;
        } else {
          consecutiveWicketStreak = 0;
        }

        fow.push({
          wicketNum: wickets,
          score: runs,
          over: `${overNum - 1}.${overLegalBalls}`,
          batter: striker.name,
        });
        partnershipRuns = 0;
        partnershipBalls = 0;
      } else {
        if (isLegal) {
          consecutiveWicketStreak = 0;
          lastWicketBowler = null;
        }
        partnershipRuns += totalRuns;
        if (isLegal) partnershipBalls += 1;
      }

      const ballsLeftForRrr = maxOvers * 6 - legalBalls;
      const requiredRate =
        target != null && ballsLeftForRrr > 0 ? Math.max(0, ((target - runs) * 6) / ballsLeftForRrr) : null;

      const ballInOver = isLegal ? overLegalBalls : Math.min(6, overLegalBalls + 1);
      const comm = buildBallCommentaryLines(
        {
          innings,
          over: overNum,
          ballInOver,
          batter: striker.name,
          bowler: bowler.name,
          fielder,
          batsmanRuns,
          extras,
          extraType,
          isWicket,
          wicketType,
          shotDirection,
          deliveryLine,
          deliveryLength,
          isFreeHit: currentFreeHit,
          milestoneReached,
          batterRuns: bStat.runs,
          isHatTrick,
          partnershipRuns,
          requiredRate,
        },
        seed + deliveries.length
      );

      // Update free-hit flag for NEXT delivery
      isFreeHit = extraType === 'noball';

      const overFinishedNow = isLegal && overLegalBalls === 6;
      const inningsFinishedNow = wickets >= 10 || (target != null && runs >= target) || (overNum === maxOvers && overFinishedNow);

      // Rotate strike on odd runs or new batter
      if (isWicket) {
        if (nextBatIdx < batXI.length) {
          strikerIdx = nextBatIdx;
          nextBatIdx += 1;
        }
      } else if ((batsmanRuns + (extraType === 'bye' || extraType === 'legbye' ? extras : 0) + (extraType === 'wide' ? extras - 1 : 0)) % 2 === 1) {
        const tmp = strikerIdx;
        strikerIdx = nonStrikerIdx;
        nonStrikerIdx = tmp;
      }

      if (overFinishedNow && !inningsFinishedNow) {
        const tmp = strikerIdx;
        strikerIdx = nonStrikerIdx;
        nonStrikerIdx = tmp;
        if (overRuns === 0) bwStat.maidens += 1;
      }

      let overSummary = null;
      if (overFinishedNow) {
        const st = batterStats.get(batXI[strikerIdx].name);
        const nst = batterStats.get(batXI[nonStrikerIdx].name);
        overSummary = buildOverSummaryLine({
          overNum,
          overRuns,
          overWickets,
          totalRuns: runs,
          totalWickets: wickets,
          battingTeam,
          striker: st.name,
          strikerRuns: st.runs,
          strikerBalls: st.balls,
          nonStriker: nst.name,
          nonStrikerRuns: nst.runs,
          nonStrikerBalls: nst.balls,
        });
      }

      deliveries.push({
        innings,
        overNum,
        ballInOver,
        batsman: striker.name,
        nonStriker: nonStriker.name,
        bowler: bowler.name,
        fielder,
        runs: totalRuns,
        batsmanRuns,
        extras,
        extraType,
        isLegal,
        isWicket,
        wicketType,
        dismissedBatsman: isWicket ? striker.name : null,
        shotDirection,
        deliveryLine,
        deliveryLength,
        isFreeHit: currentFreeHit,
        milestoneReached,
        commentary: comm.commentary,
        commentaryLines: comm.commentaryLines,
        overSummary,
      });
    }
  }

  return {
    innings,
    battingTeam,
    bowlingTeam,
    runs,
    wickets,
    legalBalls,
    overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`,
    extras: extrasSummary,
    fow,
    deliveries,
    batting: [...batterStats.values()].map((p) => ({
      ...p,
      strikeRate: p.balls > 0 ? Number(((p.runs / p.balls) * 100).toFixed(1)) : 0,
    })),
    bowling: [...bowlerStats.values()]
      .filter((bw) => bw.legalBalls > 0)
      .map((bw) => ({
        ...bw,
        overs: `${Math.floor(bw.legalBalls / 6)}.${bw.legalBalls % 6}`,
        economy: bw.legalBalls > 0 ? Number(((bw.runs * 6) / bw.legalBalls).toFixed(2)) : 0,
      })),
  };
}

function generateFixtureScript(fixture, maxOvers = LEAGUE_OVERS) {
  let chosen = null;
  for (let attempt = 0; attempt < 50; attempt++) {
    const subSeed = (fixture.seed + attempt * 9973) >>> 0;
    const rng = mulberry32(subSeed);
    const tossWinner = rng() < 0.5 ? fixture.teamA : fixture.teamB;
    const decision = rng() < 0.55 ? 'bat' : 'field';
    const batFirst =
      decision === 'bat'
        ? tossWinner
        : tossWinner === fixture.teamA
        ? fixture.teamB
        : fixture.teamA;
    const bowlFirst = batFirst === fixture.teamA ? fixture.teamB : fixture.teamA;

    const inn1 = simulateInningsScript({
      rng,
      innings: 1,
      battingTeam: batFirst,
      bowlingTeam: bowlFirst,
      maxOvers,
      target: null,
      seed: subSeed,
    });

    const target = inn1.runs + 1;
    const inn2 = simulateInningsScript({
      rng,
      innings: 2,
      battingTeam: bowlFirst,
      bowlingTeam: batFirst,
      maxOvers,
      target,
      seed: subSeed + 50000,
    });

    const allDeliveries = [...inn1.deliveries, ...inn2.deliveries];
    if (allDeliveries.length >= 400 || attempt === 49) {
      let resultText;
      if (inn2.runs >= target) {
        const wktsLeft = 10 - inn2.wickets;
        const ballsLeft = maxOvers * 6 - inn2.legalBalls;
        resultText = `${inn2.battingTeam} won by ${wktsLeft} wicket${wktsLeft !== 1 ? 's' : ''} (${ballsLeft} ball${ballsLeft !== 1 ? 's' : ''} left)`;
      } else if (inn2.runs === inn1.runs) {
        resultText = 'Match tied';
      } else {
        const margin = inn1.runs - inn2.runs;
        resultText = `${inn1.battingTeam} won by ${margin} run${margin !== 1 ? 's' : ''}`;
      }

      // Compute Player of the Match strictly from stored batting + bowling points
      const potmPoints = new Map();
      for (const b of [...inn1.batting, ...inn2.batting]) {
        potmPoints.set(b.name, (potmPoints.get(b.name) || 0) + b.runs);
      }
      for (const bw of [...inn1.bowling, ...inn2.bowling]) {
        potmPoints.set(bw.name, (potmPoints.get(bw.name) || 0) + bw.wickets * 22);
      }
      const potmEntry = [...potmPoints.entries()].sort((a, b) => b[1] - a[1])[0];
      const playerOfMatch = potmEntry ? potmEntry[0] : inn1.batting[0].name;

      const keyMoments = allDeliveries
        .filter((d) => d.isWicket || d.batsmanRuns === 6 || d.milestoneReached)
        .slice(0, 18)
        .map((d) => ({
          innings: d.innings,
          over: `${Math.max(0, d.overNum - 1)}.${d.ballInOver}`,
          type: d.isWicket ? 'wicket' : d.milestoneReached ? 'milestone' : 'six',
          text: d.commentary,
        }));

      const totalDeliveries = allDeliveries.length;
      const intervalMs = Math.max(2200, Math.min(3000, Math.floor(1_197_000 / Math.max(1, totalDeliveries))));

      chosen = {
        tossWinner,
        decision,
        tossText: `${tossWinner} won the toss and elected to ${decision} first`,
        batFirst,
        bowlFirst,
        maxOvers,
        deliveries: allDeliveries,
        totalDeliveries,
        intervalMs,
        innings1: inn1,
        innings2: inn2,
        target,
        resultText,
        playerOfMatch,
        keyMoments,
        teamAScore: batFirst === fixture.teamA ? `${inn1.runs}/${inn1.wickets} (${inn1.overs})` : `${inn2.runs}/${inn2.wickets} (${inn2.overs})`,
        teamBScore: batFirst === fixture.teamB ? `${inn1.runs}/${inn1.wickets} (${inn1.overs})` : `${inn2.runs}/${inn2.wickets} (${inn2.overs})`,
        scorecardJson: {
          innings: [
            {
              innings: 1,
              battingTeam: inn1.battingTeam,
              runs: inn1.runs,
              wickets: inn1.wickets,
              overs: inn1.overs,
              extras: inn1.extras,
              fow: inn1.fow,
              batting: inn1.batting,
              bowling: inn1.bowling,
            },
            {
              innings: 2,
              battingTeam: inn2.battingTeam,
              runs: inn2.runs,
              wickets: inn2.wickets,
              overs: inn2.overs,
              extras: inn2.extras,
              fow: inn2.fow,
              batting: inn2.batting,
              bowling: inn2.bowling,
            },
          ],
        },
      };
      break;
    }
  }
  return chosen;
}

module.exports = {
  LEAGUE_OVERS,
  MAX_OVERS_PER_BOWLER,
  generateFixtureScript,
};
