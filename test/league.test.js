const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');
const { FRANCHISES, generateDayFixtures } = require('../src/league');
const { LEAGUE_OVERS, MAX_OVERS_PER_BOWLER, generateFixtureScript } = require('../src/scriptEngine');
const { syncScheduleAndFastForward } = require('../src/matchEngine');

describe('Part A: Match Universe, 35-Over Realism, Schedule & Fast-Forward', () => {
  test('1. 10 fictional franchises with 14-player squads and deterministic 72/day schedule', () => {
    assert.equal(FRANCHISES.length, 10);
    for (const f of FRANCHISES) {
      assert.equal(f.squad.length, 14);
      assert.ok(f.short && f.color && f.venue);
    }

    const dayA = generateDayFixtures('2026-12-27');
    const dayB = generateDayFixtures('2026-12-27');
    assert.equal(dayA.length, 72);
    assert.deepEqual(dayA, dayB);
  });

  test('2. 35-over script determinism, >=400 deliveries, interval <= 3000ms, bowler quotas & free-hit', () => {
    const fixtures = generateDayFixtures('2026-12-27').slice(0, 3);
    for (const f of fixtures) {
      const s1 = generateFixtureScript(f, LEAGUE_OVERS);
      const s2 = generateFixtureScript(f, LEAGUE_OVERS);
      assert.equal(s1.totalDeliveries, s2.totalDeliveries);
      assert.equal(s1.resultText, s2.resultText);
      assert.ok(s1.totalDeliveries >= 400, `Expected >=400 deliveries, got ${s1.totalDeliveries}`);
      assert.ok(s1.intervalMs >= 2200 && s1.intervalMs <= 3000, `Interval out of range: ${s1.intervalMs}`);
      assert.ok(s1.innings1.wickets <= 10 && s1.innings2.wickets <= 10);
      assert.ok(s1.playerOfMatch);

      // Verify bowler quota <= 7 overs, no consecutive overs, and free-hit after no-ball
      for (const inn of [s1.innings1, s1.innings2]) {
        const oversByBowler = new Map();
        let prevOverBowler = null;
        let prevOverNum = 0;
        let expectFreeHit = false;
        for (const d of inn.deliveries) {
          if (d.overNum !== prevOverNum) {
            if (prevOverBowler) {
              assert.notEqual(d.bowler, prevOverBowler, 'Bowler cannot bowl consecutive overs');
            }
            oversByBowler.set(d.bowler, (oversByBowler.get(d.bowler) || 0) + 1);
            assert.ok(oversByBowler.get(d.bowler) <= MAX_OVERS_PER_BOWLER);
            prevOverBowler = d.bowler;
            prevOverNum = d.overNum;
          }
          assert.equal(d.isFreeHit, expectFreeHit);
          if (expectFreeHit && d.isWicket) {
            assert.equal(d.wicketType, 'run out');
          }
          expectFreeHit = d.extraType === 'noball';
          assert.ok(d.commentaryLines.length >= 2);
        }
      }
      console.log(`Fixture ${f.teamAShort} vs ${f.teamBShort}: ${s1.totalDeliveries} balls, ${s1.intervalMs}ms/ball, ${s1.resultText}`);
    }
  });

  test('3. Schedule API, Fixture Details API, League Table, and fast-forward seq continuity', async () => {
    const app = createApp({ dbPath: ':memory:' });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${app.server.address().port}`;
    try {
      const beforeMaxSeq = app.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM balls WHERE match_id = 1').get().m;
      const scriptState = syncScheduleAndFastForward(app.db, app.wsHub);
      assert.ok(scriptState);
      app.simulator.setActiveScript(1, scriptState);

      const afterMaxSeq = app.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM balls WHERE match_id = 1').get().m;
      assert.ok(afterMaxSeq >= beforeMaxSeq, 'seq must remain monotonic after schedule sync');

      const sched = await fetch(`${url}/api/schedule`).then((r) => r.json());
      assert.equal(sched.fixtures.length, 72);
      const liveFixtures = sched.fixtures.filter((x) => x.status === 'live');
      assert.equal(liveFixtures.length, 1, 'Exactly one fixture must be live at any time');

      const fixDetails = await fetch(`${url}/api/fixtures/${liveFixtures[0].cycle}`).then((r) => r.json());
      assert.ok(fixDetails.fixture);
      assert.ok(fixDetails.scorecard);

      const tableRes = await fetch(`${url}/api/league/table`).then((r) => r.json());
      assert.equal(tableRes.table.length, 10);

      const teamsRes = await fetch(`${url}/api/league/teams`).then((r) => r.json());
      assert.equal(teamsRes.teams.length, 10);

      // Step one ball from script and verify commentaryLines is returned
      const stepped = app.simulator.step(1);
      assert.ok(stepped.ball.seq > afterMaxSeq);
      assert.ok(Array.isArray(stepped.ball.commentaryLines));
      assert.ok(stepped.ball.commentaryLines.length >= 2);
    } finally {
      app.close();
    }
  });
});
