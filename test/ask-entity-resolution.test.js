const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { initDb } = require('../src/db');
const { recordBall, startNextMatchCycle } = require('../src/matchEngine');
const { answerMatchQuestion } = require('../src/ai');

describe('Ask the Match — Deterministic Entity Resolution (before LLM/keywords)', () => {
  const wrongGeminiMock = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    intent: 'player_stat',
                    player: 'Aarav Kulkarni',
                    team: 'Coastal Titans',
                  }),
                },
              ],
            },
          },
        ],
      };
    },
  });

  function setupDb() {
    const db = initDb(':memory:');
    // Add bowling spell for Aarav Kulkarni so bowling figures appear too when present
    recordBall(
      db,
      1,
      { batsman: 'Nakul Bhasin', nonStriker: 'Devansh Rao', bowler: 'Aarav Kulkarni', batsmanRuns: 2 },
      null,
      {},
      null,
      { suppressWs: true, suppressPush: true, suppressAi: true }
    );
    return db;
  }

  for (const mode of ['without-gemini', 'with-gemini-mock']) {
    const callOpts = mode === 'with-gemini-mock' ? { apiKey: 'mock-key', fetchImpl: wrongGeminiMock } : {};

    test(`[${mode}] 1. player + correct team returns real batting & bowling figures`, async () => {
      const db = setupDb();
      try {
        const res = await answerMatchQuestion(db, 1, 'How many runs did Aarav Kulkarni score for Royal Strikers?', callOpts);
        assert.equal(res.grounded, true);
        assert.match(res.answer, /^Aarav Kulkarni \(Royal Strikers\):/);
        assert.match(res.answer, /4 runs off 3 balls/);
        assert.match(res.answer, /0 fours, 0 sixes, SR 133\.3/);
        assert.match(res.answer, /bowling 0 wickets for 2 runs in 0\.1 overs/);
      } finally {
        db.close();
      }
    });

    test(`[${mode}] 2. player + wrong team corrects team and gives real figures`, async () => {
      const db = setupDb();
      try {
        const res = await answerMatchQuestion(db, 1, 'How many runs did Aarav Kulkarni score for Coastal Titans?', callOpts);
        assert.equal(res.grounded, true);
        assert.match(res.answer, /^Aarav Kulkarni plays for Royal Strikers, not Coastal Titans\./);
        assert.match(res.answer, /4 runs off 3 balls/);
        assert.match(res.answer, /0 fours, 0 sixes, SR 133\.3/);
      } finally {
        db.close();
      }
    });

    test(`[${mode}] 3. unknown player is refused and never falls through to generic match score`, async () => {
      const db = setupDb();
      try {
        const res = await answerMatchQuestion(db, 1, 'How many runs did Virat Kohli score?', callOpts);
        assert.equal(res.grounded, false);
        assert.match(res.answer, /Virat Kohli is not in the squads/i);
        assert.doesNotMatch(res.answer, /11\/0/);
      } finally {
        db.close();
      }
    });

    test(`[${mode}] 4. team total uses authoritative innings-team columns (including second-listed team batting first)`, async () => {
      const db = initDb(':memory:');
      try {
        // Cycle 2: Coastal Titans (team_b) bats FIRST!
        startNextMatchCycle(db, 1, null, { batFirst: 'Coastal Titans' });
        recordBall(
          db,
          1,
          { batsman: 'Nakul Bhasin', nonStriker: 'Devansh Rao', bowler: 'Aarav Kulkarni', batsmanRuns: 6 },
          null,
          {},
          null,
          { suppressWs: true, suppressPush: true, suppressAi: true }
        );

        const ctiRes = await answerMatchQuestion(db, 1, 'How many runs did Coastal Titans score?', callOpts);
        assert.equal(ctiRes.grounded, true);
        assert.match(ctiRes.answer, /^Coastal Titans \(CTI\) have scored 6\/0 in 0\.1 overs in Innings 1/);

        const rstRes = await answerMatchQuestion(db, 1, 'How many runs did RST score?', callOpts);
        assert.equal(rstRes.grounded, true);
        assert.match(rstRes.answer, /^Royal Strikers \(RST\) have not batted yet in this cycle/);
      } finally {
        db.close();
      }
    });

    test(`[${mode}] 5. surname-only resolves unambiguously to squad player (and clarifies ambiguous surname)`, async () => {
      const db = setupDb();
      try {
        // Unique surname -> resolves to Devansh Rao (Royal Strikers)
        const res = await answerMatchQuestion(db, 1, 'How many runs did Rao score?', callOpts);
        assert.equal(res.grounded, true);
        assert.match(res.answer, /^Devansh Rao \(Royal Strikers\):/);
        assert.match(res.answer, /5 runs off 3 balls/);

        // Shared surname across both squads (Aarav Kulkarni & Tejas Kulkarni) -> asks to clarify
        const amb = await answerMatchQuestion(db, 1, 'How many runs did Kulkarni score?', callOpts);
        assert.equal(amb.grounded, false);
        assert.match(amb.answer, /Aarav Kulkarni.*Tejas Kulkarni/);
      } finally {
        db.close();
      }
    });

    test(`[${mode}] 6. unrelated question is refused cleanly`, async () => {
      const db = setupDb();
      let geminiCalled = false;
      const opts = mode === 'with-gemini-mock'
        ? { apiKey: 'mock-key', fetchImpl: async () => { geminiCalled = true; return wrongGeminiMock(); } }
        : {};
      try {
        const res = await answerMatchQuestion(db, 1, 'What is the capital of France and tomorrow weather?', opts);
        assert.equal(res.grounded, false);
        assert.equal(geminiCalled, false);
        assert.match(res.answer, /cannot answer that from the stored match data/i);
      } finally {
        db.close();
      }
    });
  }
});
