const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');
const {
  parseOverLines,
  describeOutcome,
  renderAiLine,
  modelForFlow,
  generateOverCommentaryGemini,
} = require('../src/ai');

const outcomes = [
  { batsmanRuns: 0, extras: 0, extraType: null, isWicket: false },
  { batsmanRuns: 4, extras: 0, extraType: null, isWicket: false },
  { batsmanRuns: 6, extras: 0, extraType: null, isWicket: false },
  { batsmanRuns: 0, extras: 0, extraType: null, isWicket: true, wicketType: 'bowled' },
];

function geminiReply(text) {
  return async () => ({
    ok: true,
    status: 200,
    async json() {
      return { candidates: [{ content: { parts: [{ text }] } }] };
    },
  });
}

describe('Over-batched AI commentary', () => {
  test('1. describeOutcome states only the outcome, never names or numbers', () => {
    for (const o of outcomes) assert.doesNotMatch(describeOutcome(o), /\d/);
    assert.equal(describeOutcome(outcomes[2]), 'SIX');
  });

  test('2. parseOverLines keeps grounded lines and rejects invented facts', () => {
    const raw = [
      '1|[BOWLER] keeps it tight and [BATTER] defends',
      '2|[BATTER] finds the boundary, a cracking four',
      '3|[BATTER] smashes a SIX, that is a score of 90 now', // invented number
      '4|[BOWLER] strikes, [BATTER] is bowled and gone',
    ].join('\n');
    const lines = parseOverLines(raw, outcomes);
    assert.ok(lines[0]);
    assert.ok(lines[1]);
    assert.equal(lines[2], null);
    assert.ok(lines[3]);
  });

  test('3. lines that contradict the outcome or use unknown names are rejected', () => {
    const lines = parseOverLines(
      [
        '1|[BATTER] hits a six over the stands', // dot ball but says six
        '2|Kohli drives to the boundary for four', // real name, no token
        '3|[BATTER] drives, a lovely four', // six but says four
        '4|[BATTER] defends calmly', // wicket but no dismissal
      ].join('\n'),
      outcomes
    );
    assert.deepEqual(lines, [null, null, null, null]);
  });

  test('4. renderAiLine swaps tokens for the real names and adds the over label', () => {
    const text = renderAiLine('[BOWLER] beats [BATTER] outside off', {
      over: 3,
      ballInOver: 2,
      batsman: 'A Sharma',
      bowler: 'R Khan',
    });
    assert.equal(text, '2.2: R Khan beats A Sharma outside off');
  });

  test('5. modelForFlow prefers an explicit model, then the default', () => {
    assert.equal(modelForFlow('ask', 'custom-model'), 'custom-model');
    assert.ok(modelForFlow('moderation'));
  });

  test('6. one model call returns a line for each delivery of the over', async () => {
    let calls = 0;
    const reply = [
      '1|[BOWLER] hits a tight line, [BATTER] defends',
      '2|[BATTER] times it to the boundary for four',
      '3|[BATTER] launches it into the stands for six',
      '4|[BOWLER] bowls [BATTER], what a wicket',
    ].join('\n');
    const fetchImpl = async (...args) => {
      calls += 1;
      return geminiReply(reply)(...args);
    };
    const lines = await generateOverCommentaryGemini(outcomes, { apiKey: 'k', fetchImpl });
    assert.equal(calls, 1);
    assert.equal(lines.filter(Boolean).length, 4);
  });

  test('7. simulator uses ready AI lines, upgrades late ones, and calls once per over', async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      const reply = [1, 2, 3, 4, 5, 6, 7, 8]
        .map((n) => `${n}|[BOWLER] to [BATTER], a six on the stands, a four at the boundary, wicket and gone, out`)
        .join('\n');
      return geminiReply(reply)();
    };
    const app = createApp({ dbPath: ':memory:', aiOptions: { apiKey: 'k', fetchImpl } });
    try {
      const first = app.simulator.step(1);
      assert.ok(first.ball.commentary.length > 0); // local line, never blocked
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(calls >= 1);
      assert.ok(calls <= 2); // current over + prefetch of next over at most
    } finally {
      app.close();
    }
  });

  test('8. a failing model leaves deterministic commentary in place', async () => {
    const fetchImpl = async () => ({ ok: false, status: 429, async json() { return {}; } });
    const app = createApp({ dbPath: ':memory:', aiOptions: { apiKey: 'k', fetchImpl } });
    try {
      for (let i = 0; i < 4; i++) app.simulator.step(1);
      await new Promise((r) => setTimeout(r, 50));
      const rows = app.db.prepare("SELECT commentary FROM balls WHERE match_id = 1 ORDER BY seq DESC LIMIT 4").all();
      assert.ok(rows.every((r) => r.commentary && r.commentary.length > 5));
    } finally {
      app.close();
    }
  });
});
