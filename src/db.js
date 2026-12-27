const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function initDb(dbPath) {
  const resolvedPath = dbPath || process.env.DB_PATH || path.join(process.cwd(), 'data', 'krikbuzz.db');
  if (resolvedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const db = new DatabaseSync(resolvedPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('fan', 'admin')) DEFAULT 'fan',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT UNIQUE,
      cycle INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL,
      team_a TEXT NOT NULL,
      team_b TEXT NOT NULL,
      team_a_short TEXT NOT NULL,
      team_b_short TEXT NOT NULL,
      venue TEXT NOT NULL,
      format TEXT NOT NULL DEFAULT 'T20',
      max_overs INTEGER NOT NULL DEFAULT 20,
      status TEXT NOT NULL CHECK (status IN ('upcoming', 'live', 'completed')) DEFAULT 'live',
      innings INTEGER NOT NULL DEFAULT 1,
      batting_team TEXT NOT NULL,
      bowling_team TEXT NOT NULL,
      runs INTEGER NOT NULL DEFAULT 0,
      wickets INTEGER NOT NULL DEFAULT 0,
      legal_balls INTEGER NOT NULL DEFAULT 0,
      current_over INTEGER NOT NULL DEFAULT 1,
      innings1_runs INTEGER,
      innings1_wickets INTEGER,
      innings1_legal_balls INTEGER,
      innings1_team TEXT,
      innings1_team_short TEXT,
      innings2_team TEXT,
      innings2_team_short TEXT,
      target INTEGER,
      result_text TEXT,
      toss_text TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS match_sequences (
      match_id INTEGER PRIMARY KEY,
      last_seq INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS fixtures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day TEXT NOT NULL,
      slot INTEGER NOT NULL,
      cycle INTEGER,
      team_a TEXT NOT NULL,
      team_b TEXT NOT NULL,
      team_a_short TEXT NOT NULL,
      team_b_short TEXT NOT NULL,
      venue TEXT NOT NULL,
      start_ts TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('upcoming', 'live', 'completed')) DEFAULT 'upcoming',
      result_text TEXT,
      team_a_score TEXT,
      team_b_score TEXT,
      scorecard_json TEXT,
      key_moments_json TEXT,
      player_of_match TEXT,
      toss_text TEXT,
      total_deliveries INTEGER,
      interval_ms INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(day, slot)
    );

    CREATE INDEX IF NOT EXISTS idx_fixtures_day_slot ON fixtures(day, slot);
    CREATE INDEX IF NOT EXISTS idx_fixtures_cycle ON fixtures(cycle);

    CREATE TABLE IF NOT EXISTS balls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      cycle INTEGER NOT NULL DEFAULT 1,
      seq INTEGER NOT NULL,
      innings INTEGER NOT NULL,
      over_num INTEGER NOT NULL,
      ball_in_over INTEGER NOT NULL,
      batsman TEXT NOT NULL,
      bowler TEXT NOT NULL,
      runs INTEGER NOT NULL,
      batsman_runs INTEGER NOT NULL,
      extras INTEGER NOT NULL DEFAULT 0,
      extra_type TEXT,
      is_legal INTEGER NOT NULL DEFAULT 1,
      is_wicket INTEGER NOT NULL DEFAULT 0,
      wicket_type TEXT,
      dismissed_batsman TEXT,
      commentary TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(match_id, seq)
    );

    CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls(match_id, seq);

    CREATE TABLE IF NOT EXISTS predictions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      cycle INTEGER NOT NULL DEFAULT 1,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      innings INTEGER NOT NULL,
      over_num INTEGER NOT NULL,
      bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
      points INTEGER,
      actual_runs INTEGER,
      actual_bucket TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'scored')) DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(match_id, cycle, user_id, innings, over_num)
    );

    CREATE INDEX IF NOT EXISTS idx_predictions_match_over ON predictions(match_id, innings, over_num);

    CREATE TABLE IF NOT EXISTS innings_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      cycle INTEGER NOT NULL DEFAULT 1,
      innings INTEGER NOT NULL,
      highlights_json TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'local-grounded',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(match_id, cycle, innings)
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_name TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_chat_match ON chat_messages(match_id, id);

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint TEXT NOT NULL UNIQUE,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      keys TEXT NOT NULL,
      topics TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_sent_at TEXT
    );
  `);

  // Safe migrations for existing persistent SQLite files
  const pushCols = db.prepare('PRAGMA table_info(push_subscriptions)').all().map((c) => c.name);
  if (!pushCols.includes('user_id')) {
    db.exec('ALTER TABLE push_subscriptions ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);');
  const matchCols = db.prepare('PRAGMA table_info(matches)').all().map((c) => c.name);
  if (!matchCols.includes('slug')) {
    db.exec('ALTER TABLE matches ADD COLUMN slug TEXT;');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_matches_slug ON matches(slug);');
    db.exec("UPDATE matches SET slug = 'demo' WHERE id = 1 AND slug IS NULL;");
    db.exec("UPDATE matches SET slug = 'match-' || id WHERE id > 1 AND slug IS NULL;");
  }
  if (!matchCols.includes('cycle')) {
    db.exec('ALTER TABLE matches ADD COLUMN cycle INTEGER NOT NULL DEFAULT 1;');
  }
  if (!matchCols.includes('toss_text')) {
    db.exec('ALTER TABLE matches ADD COLUMN toss_text TEXT;');
  }
  const additiveMatchCols = [
    ['innings1_team', 'TEXT'],
    ['innings1_team_short', 'TEXT'],
    ['innings2_team', 'TEXT'],
    ['innings2_team_short', 'TEXT'],
  ];
  for (const [col, type] of additiveMatchCols) {
    if (!matchCols.includes(col)) {
      db.exec(`ALTER TABLE matches ADD COLUMN ${col} ${type};`);
    }
  }
  // Backfill authoritative innings teams for existing rows without guessing on future reads
  db.exec(`
    UPDATE matches
    SET innings1_team = CASE WHEN innings = 2 THEN bowling_team ELSE batting_team END,
        innings2_team = CASE WHEN innings = 2 THEN batting_team ELSE bowling_team END,
        innings1_team_short = CASE
          WHEN (CASE WHEN innings = 2 THEN bowling_team ELSE batting_team END) = team_b THEN team_b_short
          ELSE team_a_short
        END,
        innings2_team_short = CASE
          WHEN (CASE WHEN innings = 2 THEN batting_team ELSE bowling_team END) = team_b THEN team_b_short
          ELSE team_a_short
        END
    WHERE innings1_team IS NULL OR innings2_team IS NULL;
  `);

  // Ensure durable match_sequences is backfilled from existing balls (never lowers an existing counter)
  db.exec(`
    INSERT INTO match_sequences (match_id, last_seq)
    SELECT m.id, COALESCE((SELECT MAX(b.seq) FROM balls b WHERE b.match_id = m.id), 0)
    FROM matches m
    WHERE NOT EXISTS (SELECT 1 FROM match_sequences s WHERE s.match_id = m.id);
  `);
  db.exec(`
    UPDATE match_sequences
    SET last_seq = MAX(
      last_seq,
      COALESCE((SELECT MAX(b.seq) FROM balls b WHERE b.match_id = match_sequences.match_id), 0)
    );
  `);
  const ballCols = db.prepare('PRAGMA table_info(balls)').all().map((c) => c.name);
  if (!ballCols.includes('cycle')) {
    db.exec('ALTER TABLE balls ADD COLUMN cycle INTEGER NOT NULL DEFAULT 1;');
  }
  const additiveBallCols = [
    ['non_striker', 'TEXT'],
    ['fielder', 'TEXT'],
    ['shot_direction', 'TEXT'],
    ['delivery_line', 'TEXT'],
    ['delivery_length', 'TEXT'],
    ['is_free_hit', 'INTEGER NOT NULL DEFAULT 0'],
    ['commentary_lines', 'TEXT'],
    ['over_summary', 'TEXT'],
    ['commentary_source', "TEXT NOT NULL DEFAULT 'bank'"],
  ];
  db.exec(`
    CREATE TABLE IF NOT EXISTS commentary_cache (
      cache_key TEXT PRIMARY KEY,
      line TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'gemini',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  for (const [col, type] of additiveBallCols) {
    if (!ballCols.includes(col)) {
      db.exec(`ALTER TABLE balls ADD COLUMN ${col} ${type};`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_balls_match_cycle_seq ON balls(match_id, cycle, seq);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_balls_match_cycle_over ON balls(match_id, cycle, innings, over_num);');

  // Safe migration for predictions table to include cycle in UNIQUE(match_id, cycle, user_id, innings, over_num)
  const predSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'predictions'").get();
  const predCols = db.prepare('PRAGMA table_info(predictions)').all().map((c) => c.name);
  if (predSchema && (!predCols.includes('cycle') || !/UNIQUE\s*\(\s*match_id\s*,\s*cycle/i.test(predSchema.sql))) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE predictions_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          match_id INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
          cycle INTEGER NOT NULL DEFAULT 1,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          innings INTEGER NOT NULL,
          over_num INTEGER NOT NULL,
          bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
          points INTEGER,
          actual_runs INTEGER,
          actual_bucket TEXT,
          status TEXT NOT NULL CHECK (status IN ('pending', 'scored')) DEFAULT 'pending',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(match_id, cycle, user_id, innings, over_num)
        );
      `);
      if (predCols.includes('cycle')) {
        db.exec(`
          INSERT INTO predictions_migrated (id, match_id, cycle, user_id, innings, over_num, bucket, points, actual_runs, actual_bucket, status, created_at)
          SELECT id, match_id, cycle, user_id, innings, over_num, bucket, points, actual_runs, actual_bucket, status, created_at FROM predictions;
        `);
      } else {
        db.exec(`
          INSERT INTO predictions_migrated (id, match_id, cycle, user_id, innings, over_num, bucket, points, actual_runs, actual_bucket, status, created_at)
          SELECT id, match_id, 1, user_id, innings, over_num, bucket, points, actual_runs, actual_bucket, status, created_at FROM predictions;
        `);
      }
      db.exec('DROP TABLE predictions;');
      db.exec('ALTER TABLE predictions_migrated RENAME TO predictions;');
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_predictions_match_over ON predictions(match_id, innings, over_num);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_predictions_match_cycle_over ON predictions(match_id, cycle, innings, over_num);');

  seedDatabase(db);
  return db;
}

function seedDatabase(db) {
  const userCount = db.prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt;
  if (userCount === 0) {
    const insertUser = db.prepare(
      'INSERT INTO users (email, password_hash, name, role) VALUES (?, ?, ?, ?)'
    );
    const isProd = process.env.NODE_ENV === 'production';
    const allowDemoAdmin = !isProd || process.env.ALLOW_DEMO_ADMIN === 'true';
    const allowDemoFans = !isProd || process.env.SEED_DEMO_FANS === 'true';

    const adminPassword = process.env.ADMIN_SEED_PASSWORD || (allowDemoAdmin ? 'admin123' : null);
    const adminEmail = process.env.ADMIN_EMAIL || 'admin@krikbuzz.live';
    if (adminPassword) {
      insertUser.run(adminEmail, hashPassword(adminPassword), 'Match Referee (Admin)', 'admin');
    }

    if (allowDemoFans) {
      insertUser.run('fan@krikbuzz.live', hashPassword('fan123'), 'Aarav Sharma', 'fan');
      insertUser.run('priya@krikbuzz.live', hashPassword('priya123'), 'Priya Nair', 'fan');
      insertUser.run('rohan@krikbuzz.live', hashPassword('rohan123'), 'Rohan Verma', 'fan');
    }
  }

  const matchCount = db.prepare('SELECT COUNT(*) AS cnt FROM matches').get().cnt;
  if (matchCount === 0) {
    const insertMatch = db.prepare(`
      INSERT INTO matches (
        slug, cycle, title, team_a, team_b, team_a_short, team_b_short, venue, format,
        max_overs, status, innings, batting_team, bowling_team,
        innings1_team, innings1_team_short, innings2_team, innings2_team_short,
        runs, wickets, legal_balls, current_over
      ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Match 1: Live 35-Over ('demo') with 1 completed over (6 balls) using fictional players
    const m1 = insertMatch.run(
      'demo',
      'Royal Strikers vs Coastal Titans — Match 12',
      'Royal Strikers',
      'Coastal Titans',
      'RST',
      'CTI',
      'Orion Park, Zenithabad',
      '35-Over',
      35,
      'live',
      1,
      'Royal Strikers',
      'Coastal Titans',
      'Royal Strikers',
      'RST',
      'Coastal Titans',
      'CTI',
      9,
      0,
      6,
      2
    );
    const match1Id = Number(m1.lastInsertRowid);
    db.prepare('INSERT OR REPLACE INTO match_sequences (match_id, last_seq) VALUES (?, 6)').run(match1Id);

    const seedBalls = [
      { seq: 1, over: 1, ball: 1, bat: 'Aarav Kulkarni', nonStriker: 'Devansh Rao', bowl: 'Nakul Bhasin', runs: 1, bRuns: 1, extras: 0, extraType: null, legal: 1, wkt: 0, wktType: null, shot: 'deep square leg', line: 'middle and leg', length: 'good length', comm: '0.1: Nakul Bhasin to Aarav Kulkarni, 1 run — tucked neatly off the pads to deep square leg.' },
      { seq: 2, over: 1, ball: 2, bat: 'Devansh Rao', nonStriker: 'Aarav Kulkarni', bowl: 'Nakul Bhasin', runs: 0, bRuns: 0, extras: 0, extraType: null, legal: 1, wkt: 0, wktType: null, shot: 'point', line: 'fourth-stump channel', length: 'good length', comm: '0.2: Nakul Bhasin to Devansh Rao, no run — sharp seam movement, defended solidly back down the pitch.' },
      { seq: 3, over: 1, ball: 3, bat: 'Devansh Rao', nonStriker: 'Aarav Kulkarni', bowl: 'Nakul Bhasin', runs: 4, bRuns: 4, extras: 0, extraType: null, legal: 1, wkt: 0, wktType: null, shot: 'mid-wicket', line: 'at the stumps', length: 'short of a length', comm: '0.3: Nakul Bhasin to Devansh Rao, FOUR — crisp pull shot through mid-wicket, races to the fence!' },
      { seq: 4, over: 1, ball: 4, bat: 'Devansh Rao', nonStriker: 'Aarav Kulkarni', bowl: 'Nakul Bhasin', runs: 1, bRuns: 1, extras: 0, extraType: null, legal: 1, wkt: 0, wktType: null, shot: 'third man', line: 'off stump', length: 'good length', comm: '0.4: Nakul Bhasin to Devansh Rao, 1 run — guided down to third man for a quick single.' },
      { seq: 5, over: 1, ball: 5, bat: 'Aarav Kulkarni', nonStriker: 'Devansh Rao', bowl: 'Nakul Bhasin', runs: 2, bRuns: 2, extras: 0, extraType: null, legal: 1, wkt: 0, wktType: null, shot: 'extra cover', line: 'off stump', length: 'full', comm: '0.5: Nakul Bhasin to Aarav Kulkarni, 2 runs — punched into the gap at cover, good running between the wickets.' },
      { seq: 6, over: 1, ball: 6, bat: 'Aarav Kulkarni', nonStriker: 'Devansh Rao', bowl: 'Nakul Bhasin', runs: 1, bRuns: 1, extras: 0, extraType: null, legal: 1, wkt: 0, wktType: null, shot: 'long-on', line: 'middle and leg', length: 'good length', comm: '0.6: Nakul Bhasin to Aarav Kulkarni, 1 run — pushed to long-on to keep the strike for the next over.' },
    ];

    const insertBall = db.prepare(`
      INSERT INTO balls (
        match_id, seq, innings, over_num, ball_in_over, batsman, non_striker, bowler,
        runs, batsman_runs, extras, extra_type, is_legal, is_wicket, wicket_type,
        dismissed_batsman, shot_direction, delivery_line, delivery_length, commentary
      ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
    `);

    for (const b of seedBalls) {
      insertBall.run(
        match1Id, b.seq, b.over, b.ball, b.bat, b.nonStriker, b.bowl,
        b.runs, b.bRuns, b.extras, b.extraType, b.legal, b.wkt, b.wktType,
        b.shot, b.line, b.length, b.comm
      );
    }

    // Seed a scored prediction for Over 1 so leaderboard has initial entries
    const fanUser = db.prepare("SELECT id FROM users WHERE email = 'fan@krikbuzz.live'").get();
    const priyaUser = db.prepare("SELECT id FROM users WHERE email = 'priya@krikbuzz.live'").get();
    if (fanUser && priyaUser) {
      const insertPred = db.prepare(`
        INSERT INTO predictions (match_id, user_id, innings, over_num, bucket, points, actual_runs, actual_bucket, status)
        VALUES (?, ?, 1, 1, ?, ?, 9, '6-10', 'scored')
      `);
      insertPred.run(match1Id, fanUser.id, '6-10', 10);
      insertPred.run(match1Id, priyaUser.id, '0-5', 3);

      const insertChat = db.prepare(`
        INSERT INTO chat_messages (match_id, user_id, user_name, text)
        VALUES (?, ?, ?, ?)
      `);
      insertChat.run(match1Id, fanUser.id, 'Aarav Sharma', 'Great start by Royal Strikers in the powerplay!');
      insertChat.run(match1Id, priyaUser.id, 'Priya Nair', 'Bhasin bowling tight lines, Over 2 will be crucial.');
    }

    // Match 2: Second ready 35-over match
    const m2 = insertMatch.run(
      'match-2',
      'Northern Knights vs Deccan Chargers — Match 13',
      'Northern Knights',
      'Deccan Chargers',
      'NKN',
      'DCH',
      'Frostpeak Ground, Northvale',
      '35-Over',
      35,
      'upcoming',
      1,
      'Northern Knights',
      'Deccan Chargers',
      'Northern Knights',
      'NKN',
      'Deccan Chargers',
      'DCH',
      0,
      0,
      0,
      1
    );
    db.prepare('INSERT OR REPLACE INTO match_sequences (match_id, last_seq) VALUES (?, 0)').run(Number(m2.lastInsertRowid));
  }
}

module.exports = {
  initDb,
  hashPassword,
};
