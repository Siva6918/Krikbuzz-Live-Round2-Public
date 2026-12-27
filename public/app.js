import {
  saveSnapshot,
  loadSnapshot,
  saveUser,
  loadUser,
  clearUser,
} from '/offline-store.js';

const TEAM_SHORT_MAP = {
  'Royal Strikers': 'RST',
  'Coastal Titans': 'CTI',
  'Northern Knights': 'NKN',
  'Deccan Chargers': 'DCH',
  'Metro Mavericks': 'MMV',
  'Desert Falcons': 'DFC',
  'Emerald Blazers': 'EMB',
  'Thunder Wolves': 'THW',
  'Crimson Royals': 'CRR',
  'Azure Mariners': 'AZM',
};

const MAX_FEED_NODES = 60;
const STADIUM_IMAGES = ['/images/stadium-hero.jpg'];

const state = {
  token: null,
  user: null,
  matches: [],
  matchId: 'demo',
  match: null,
  balls: [],
  lastSeq: 0,
  oldestSeq: 0,
  ws: null,
  reconnectTimer: null,
  soundEnabled: false,
  hapticsEnabled: true,
  activeTab: 'live',
  scheduleDay: 'today',
  scheduleView: 'fixtures',
  scheduleData: [],
  leagueTable: [],
  selectedBucket: null,
  predictions: [],
  leaderboard: [],
  prevRanks: new Map(),
  chatMessages: [],
  askMessages: [],
  cinematicTimer: null,
  lastCycle: null,
  lastScoreText: '',
  deferredInstallPrompt: null,
};

const $ = (id) => document.getElementById(id);

function teamShort(name) {
  if (!name) return 'TBC';
  if (TEAM_SHORT_MAP[name]) return TEAM_SHORT_MAP[name];
  const parts = String(name).trim().split(/\s+/);
  return parts.length >= 2
    ? `${parts[0][0]}${parts[1][0]}${parts[1][1] || ''}`.toUpperCase()
    : String(name).slice(0, 3).toUpperCase();
}

function crestUrl(name) {
  const short = teamShort(name);
  return TEAM_SHORT_MAP[name] ? `/icons/crests/${short}.svg` : '/icons/crests/RST.svg';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isLowEndDevice() {
  const cores = navigator.hardwareConcurrency || 8;
  const mem = navigator.deviceMemory || 8;
  return cores <= 4 || mem <= 2;
}

async function apiFetch(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function setConnectivity(status) {
  const dot = $('connDot');
  const label = $('connLabel');
  const offlineBanner = $('offlineBanner');
  const reconBanner = $('reconnectingBanner');
  if (dot) {
    dot.classList.remove('online', 'offline');
    if (status === 'online') dot.classList.add('online');
    if (status === 'offline') dot.classList.add('offline');
  }
  if (label) label.textContent = status;
  if (offlineBanner) offlineBanner.classList.toggle('hidden', status !== 'offline');
  if (reconBanner) reconBanner.classList.toggle('hidden', status !== 'reconnecting');
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.tab-panel').forEach((el) => {
    el.classList.toggle('active', el.id === `tab-${tabName}`);
  });
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  if (tabName === 'schedule') loadScheduleAndTable();
  if (tabName === 'card') loadScorecardAndInsights();
  if (tabName === 'predict') loadPredictionsAndLeaderboard();
  if (tabName === 'chat') loadChat();
}

function computeBattingAndBowlingFromBalls(balls) {
  const batters = new Map();
  const bowlers = new Map();
  let lastWicket = '';

  for (const b of balls) {
    const batName = b.batsman || b.batter || 'Batter';
    const bowlName = b.bowler || 'Bowler';
    if (!batters.has(batName)) batters.set(batName, { name: batName, runs: 0, balls: 0, fours: 0, sixes: 0, out: false });
    if (!bowlers.has(bowlName)) bowlers.set(bowlName, { name: bowlName, runs: 0, balls: 0, wickets: 0 });

    const bat = batters.get(batName);
    const bowl = bowlers.get(bowlName);
    const isWide = b.extraType === 'wide' || b.extra_type === 'wide';
    const isNb = b.extraType === 'noball' || b.extra_type === 'noball';
    const isLegal = b.isLegal !== false && b.is_legal !== 0 && !isWide && !isNb;
    const batRuns = Number(b.batsmanRuns ?? b.runs_bat ?? b.runsBat ?? 0);
    const totalRuns = Number(b.runs ?? b.runs_total ?? b.runsTotal ?? 0);

    if (!isWide) {
      bat.runs += batRuns;
      bat.balls += 1;
      if (batRuns === 4) bat.fours += 1;
      if (batRuns === 6) bat.sixes += 1;
    }
    if (isLegal) bowl.balls += 1;
    bowl.runs += totalRuns;
    if (b.isWicket || b.is_wicket) {
      bat.out = true;
      bowl.wickets += 1;
      lastWicket = `${batName} ${bat.runs}(${bat.balls})`;
    }
  }
  return { batters, bowlers, lastWicket };
}

function renderScoreboard() {
  const m = state.match;
  if (!m) return;

  const teamA = m.teamA || m.team_a || 'Team A';
  const teamB = m.teamB || m.team_b || 'Team B';
  const shortA = m.teamAShort || teamShort(teamA);
  const shortB = m.teamBShort || teamShort(teamB);
  const isInnings2 = Number(m.innings || 1) === 2;
  const battingTeam = m.battingTeam || (isInnings2 ? teamB : teamA);
  const bowlingTeam = m.bowlingTeam || (isInnings2 ? teamA : teamB);

  $('miniMatchText').textContent = `${shortA} v ${shortB}`;
  $('battingTeamName').textContent = battingTeam;
  $('bowlingTeamName').textContent = bowlingTeam;
  $('battingTeamCrest').src = crestUrl(battingTeam);
  $('bowlingTeamCrest').src = crestUrl(bowlingTeam);
  $('tossSummaryLine').textContent = m.tossText || m.toss_text || '35-over League Fixture';

  const scoreStr = `${m.runs ?? 0}/${m.wickets ?? 0}`;
  const scoreEl = $('liveScore');
  if (scoreEl.textContent !== scoreStr) {
    scoreEl.textContent = scoreStr;
    scoreEl.classList.remove('odometer-bump');
    void scoreEl.offsetWidth;
    scoreEl.classList.add('odometer-bump');
  }

  const legalBalls = Number(m.legalBalls ?? m.legal_balls ?? 0);
  const ovStr = m.overs ? `${m.overs} ov` : `${Math.floor(legalBalls / 6)}.${legalBalls % 6} ov`;
  $('liveOvers').textContent = ovStr;

  const crr = m.runRate != null ? Number(m.runRate).toFixed(2) : (legalBalls > 0 ? ((Number(m.runs || 0) * 6) / legalBalls).toFixed(2) : '0.00');
  $('liveRr').textContent = `CRR ${crr}`;

  const oppChip = $('opponentScoreChip');
  if (isInnings2 && m.target) {
    oppChip.classList.remove('hidden');
    oppChip.textContent = `1st Inn: ${m.innings1Runs ?? (Number(m.target) - 1)}/${m.innings1Wickets ?? ''}`;
  } else {
    oppChip.classList.add('hidden');
  }

  // Chase strip
  const chaseStrip = $('chaseStrip');
  if (isInnings2 && m.target) {
    chaseStrip.classList.remove('hidden');
    const maxBalls = Number(m.maxOvers || 35) * 6;
    const remBalls = Math.max(0, maxBalls - legalBalls);
    const needed = Math.max(0, Number(m.target) - Number(m.runs || 0));
    const rrr = m.requiredRunRate != null ? Number(m.requiredRunRate).toFixed(2) : (remBalls > 0 ? ((needed * 6) / remBalls).toFixed(2) : '0.00');
    $('needText').textContent = needed > 0 ? `Need ${needed} off ${remBalls}` : 'Target reached';
    $('rrrText').innerHTML = `RRR ${rrr} <em class="estimate-tag">estimate</em>`;
    const pressure = Math.min(100, Math.max(8, Math.round((Number(rrr) / 14) * 100)));
    $('pressureBarFill').style.width = `${pressure}%`;
  } else {
    chaseStrip.classList.add('hidden');
  }

  // Powerplay & Free Hit
  const currentOver = Number(m.currentOver || Math.floor(legalBalls / 6) + 1);
  $('powerplayBadge').classList.toggle('hidden', currentOver > 6);
  const latestBall = state.balls[0];
  $('freeHitBadge').classList.toggle('hidden', !(latestBall && (latestBall.isFreeHit || latestBall.is_free_hit)));

  // Lower-third batters & bowler — prefer authoritative server-derived insights (computed from ALL cycle balls)
  const serverIns = state.insights && Number(state.insights.cycle) === Number(m.cycle || 1) && Number(state.insights.innings) === Number(m.innings || 1)
    ? state.insights
    : null;
  const curInningsBalls = state.balls.filter((b) => Number(b.innings || 1) === Number(m.innings || 1)).slice().reverse();
  const { batters, bowlers, lastWicket: clientLastWicket } = computeBattingAndBowlingFromBalls(curInningsBalls);
  const strikerName = latestBall?.batsman || latestBall?.batter || serverIns?.activeBatters?.[0]?.name || 'Striker';
  const nonStrikerName = latestBall?.nonStriker || latestBall?.non_striker || serverIns?.activeBatters?.[1]?.name || 'Partner';
  const bowlerName = latestBall?.bowler || serverIns?.currentBowler?.name || 'Bowler';

  const srvStriker = serverIns?.activeBatters?.find((p) => p.name === strikerName);
  const srvNonStriker = serverIns?.activeBatters?.find((p) => p.name === nonStrikerName);
  const srvBowler = serverIns?.currentBowler?.name === bowlerName ? serverIns.currentBowler : null;

  const stStats = srvStriker || batters.get(strikerName) || { runs: 0, balls: 0 };
  const nstStats = srvNonStriker || batters.get(nonStrikerName) || { runs: 0, balls: 0 };
  const bwStats = srvBowler
    ? { runs: srvBowler.runs, balls: srvBowler.legalBalls || 0, wickets: srvBowler.wickets, overs: srvBowler.overs }
    : (bowlers.get(bowlerName) || { runs: 0, balls: 0, wickets: 0 });

  const stSr = stStats.balls > 0 ? ((stStats.runs / stStats.balls) * 100).toFixed(1) : '0.0';
  const nstSr = nstStats.balls > 0 ? ((nstStats.runs / nstStats.balls) * 100).toFixed(1) : '0.0';
  $('strikerName').textContent = `${strikerName}*`;
  $('strikerFigs').textContent = `${stStats.runs} (${stStats.balls}) · SR ${stSr}`;
  $('nonStrikerName').textContent = nonStrikerName;
  $('nonStrikerFigs').textContent = `${nstStats.runs} (${nstStats.balls}) · SR ${nstSr}`;
  $('bowlerName').textContent = bowlerName;
  $('bowlerFigs').textContent = `${bwStats.wickets}-${bwStats.runs} (${bwStats.overs || `${Math.floor(bwStats.balls / 6)}.${bwStats.balls % 6}`})`;
  const pShip = serverIns?.partnership || { runs: stStats.runs + nstStats.runs, balls: stStats.balls + nstStats.balls };
  $('partnershipText').textContent = `P'ship: ${pShip.runs} (${pShip.balls})`;
  const lwText = serverIns?.lastWicket
    ? `${serverIns.lastWicket.batsman} (${serverIns.lastWicket.wicketType} b ${serverIns.lastWicket.bowler}, ${serverIns.lastWicket.over})`
    : clientLastWicket;
  $('lastWicketText').textContent = lwText ? `Last W: ${lwText}` : '';

  // This-over dots
  const activeOverNum = latestBall ? Number(latestBall.over ?? latestBall.over_num ?? currentOver) : currentOver;
  const thisOverBalls = curInningsBalls.filter((b) => Number(b.over ?? b.over_num) === activeOverNum);
  const dotsWrap = $('overDots');
  dotsWrap.innerHTML = '';
  for (const b of thisOverBalls.slice(-8)) {
    const span = document.createElement('span');
    span.className = 'ball-dot';
    const ex = b.extraType || b.extra_type;
    const tot = Number(b.runs ?? b.runs_total ?? b.runsTotal ?? 0);
    if (b.isWicket || b.is_wicket) {
      span.classList.add('dot-w');
      span.textContent = 'W';
    } else if (ex === 'wide' || ex === 'noball') {
      span.classList.add('dot-ex');
      span.textContent = ex === 'wide' ? 'Wd' : 'Nb';
    } else if (tot === 6) {
      span.classList.add('dot-6');
      span.textContent = '6';
    } else if (tot === 4) {
      span.classList.add('dot-4');
      span.textContent = '4';
    } else if (tot === 0) {
      span.classList.add('dot-0');
      span.textContent = '•';
    } else {
      span.classList.add('dot-run');
      span.textContent = String(tot);
    }
    dotsWrap.appendChild(span);
  }

  // Update Predict over info
  const nextOver = Number(m.predictableOver || Math.min(35, Math.floor(legalBalls / 6) + 2));
  $('predictOverNum').textContent = String(nextOver);
  const remInOver = 6 - (legalBalls % 6);
  $('predictLockCountdown').textContent = `${remInOver} ball${remInOver === 1 ? '' : 's'} to lock`;
}

function buildBallCardElement(b) {
  const wrap = document.createElement('div');
  const tot = Number(b.runs ?? b.runs_total ?? b.runsTotal ?? 0);
  const isWicket = Boolean(b.isWicket || b.is_wicket);
  const batRuns = Number(b.batsmanRuns ?? b.runs_bat ?? b.runsBat ?? 0);
  const isSix = !isWicket && batRuns === 6;
  const isFour = !isWicket && batRuns === 4;
  const ex = b.extraType || b.extra_type;

  const card = document.createElement('article');
  card.className = 'ball-card';
  card.dataset.seq = String(b.seq);
  if (isWicket) card.classList.add('is-wicket');
  else if (isSix) card.classList.add('is-six');
  else if (isFour) card.classList.add('is-four');

  let chipLabel = String(tot);
  if (isWicket) chipLabel = 'W';
  else if (ex === 'wide') chipLabel = `${tot}Wd`;
  else if (ex === 'noball') chipLabel = `${tot}Nb`;
  else if (tot === 0) chipLabel = '•';

  const ovNum = Number(b.over ?? b.over_num ?? 1);
  const ballInOv = Number(b.ballInOver ?? b.ball_in_over ?? 1);
  const ovLabel = `${Math.max(0, ovNum - 1)}.${ballInOv}`;
  const batsmanName = b.batsman || b.batter || 'Batter';
  let lines = Array.isArray(b.commentaryLines) ? b.commentaryLines : null;
  if (!lines && typeof b.commentary_lines === 'string') {
    try { lines = JSON.parse(b.commentary_lines); } catch { lines = null; }
  }
  if (!lines || lines.length === 0) lines = [b.commentary || 'Delivery bowled.'];

  const linesHtml = lines.map((line, idx) => {
    const cls = idx === 0 ? 'ball-line-main' : idx === 1 ? 'ball-line-sub' : 'ball-line-ctx';
    return `<p class="${cls}">${escapeHtml(line)}</p>`;
  }).join('');

  card.innerHTML = `
    <div class="ball-chip-3d">${escapeHtml(chipLabel)}</div>
    <div class="ball-card-body">
      <div class="ball-meta-line">
        <span>Ov ${ovLabel} · ${escapeHtml(b.bowler || '')} to ${escapeHtml(batsmanName)}</span>
        <span>${b.ai_source && b.ai_source !== 'deterministic' ? '✦ AI' : ''}</span>
      </div>
      <div class="ball-lines">${linesHtml}</div>
    </div>
  `;
  wrap.appendChild(card);

  const overSummary = b.overSummary || b.over_summary;
  if (overSummary) {
    const div = document.createElement('div');
    div.className = 'over-summary-divider';
    div.textContent = overSummary;
    wrap.appendChild(div);
  }
  return wrap;
}

function renderBallFeed() {
  const feed = $('ballFeed');
  feed.innerHTML = '';
  const visible = state.balls.slice(0, MAX_FEED_NODES);
  if (visible.length === 0) {
    feed.innerHTML = '<div class="glass-panel">No deliveries recorded yet for this fixture.</div>';
    return;
  }
  for (const b of visible) {
    feed.appendChild(buildBallCardElement(b));
  }
  const latest = visible[0];
  if (latest) {
    $('tickerText').textContent = latest.commentary || 'Live delivery';
    $('aiIndicator').textContent = latest.ai_source && latest.ai_source !== 'deterministic' ? '✦ AI' : '●';
  }
}

function dismissCinematic() {
  clearTimeout(state.cinematicTimer);
  const el = $('cinematicReveal');
  el.classList.add('hidden');
  el.classList.remove('mode-six', 'mode-four', 'mode-wicket');
  $('sixArcSvg').classList.add('hidden');
}

function triggerCinematicReveal(type, text, subtext) {
  dismissCinematic();
  const el = $('cinematicReveal');
  const txt = $('cinematicText');
  const sub = $('cinematicSub');
  txt.textContent = text;
  sub.textContent = subtext;
  el.classList.remove('hidden');
  if (type === 'six') {
    el.classList.add('mode-six');
    $('sixArcSvg').classList.remove('hidden');
    if (state.hapticsEnabled && navigator.vibrate && navigator.userActivation?.hasBeenActive) navigator.vibrate([40, 30, 70]);
  } else if (type === 'four') {
    el.classList.add('mode-four');
  } else if (type === 'wicket') {
    el.classList.add('mode-wicket');
    if (state.hapticsEnabled && navigator.vibrate && navigator.userActivation?.hasBeenActive) navigator.vibrate([90, 40, 90]);
  }
  state.cinematicTimer = setTimeout(dismissCinematic, 1150);
}

function persistContiguousCursor() {
  try {
    localStorage.setItem(`krikbuzz_cursor_${state.matchId}`, String(state.lastSeq || 0));
  } catch {
    // ignore storage quota/private mode
  }
}

function advanceContiguousCursor(seq) {
  const n = Number(seq || 0);
  if (!Number.isFinite(n) || n <= 0) return;
  if (state.lastSeq === 0 || n === state.lastSeq + 1) {
    state.lastSeq = n;
    persistContiguousCursor();
  }
  // Never advance state.lastSeq across a gap — wait for contiguous replay
}

function handleIncomingBall(ball, isLive = true) {
  if (!ball || state.balls.some((x) => x.seq === ball.seq)) return;
  state.balls.unshift(ball);
  state.balls.sort((a, b) => Number(b.seq) - Number(a.seq));
  if (state.balls.length > 180) state.balls.length = 180;
  advanceContiguousCursor(ball.seq);
  if (!state.oldestSeq || ball.seq < state.oldestSeq) state.oldestSeq = Number(ball.seq);

  if (isLive) {
    const isW = Boolean(ball.isWicket || ball.is_wicket);
    const batRuns = Number(ball.batsmanRuns ?? ball.runs_bat ?? ball.runsBat ?? 0);
    const batter = ball.batsman || ball.batter || 'Batter';
    if (isW) triggerCinematicReveal('wicket', 'OUT!', `${batter} departs`);
    else if (batRuns === 6) triggerCinematicReveal('six', '6', `${batter} launches a maximum!`);
    else if (batRuns === 4) triggerCinematicReveal('four', '4', `Cracking boundary by ${batter}`);
    // Refresh authoritative lower-third aggregates on wickets or end of over
    if (isW || (ball.isLegal !== false && Number(ball.ballInOver) === 6)) {
      apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/insights`)
        .then((res) => { state.insights = res.insights || res; renderScoreboard(); })
        .catch(() => {});
    }
  }
  renderScoreboard();
  renderBallFeed();
}

function formatOfflineTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function resetCycleState(newCycle) {
  state.lastCycle = newCycle;
  state.balls = [];
  state.oldestSeq = 0;
  state.predictions = [];
  state.selectedBucket = null;
  document.querySelectorAll('.flip-bucket-card').forEach((b) => {
    b.classList.remove('selected');
    b.disabled = false;
  });
  const ps = $('predictStatusMsg');
  if (ps) ps.textContent = '';
  const mp = $('myPredictionsList');
  if (mp) mp.innerHTML = '';
  const sumEl = $('inningsSummaries');
  if (sumEl) sumEl.innerHTML = '';
  const tick = $('tickerText');
  if (tick) tick.textContent = 'New fixture underway — waiting for first delivery…';
}

function updatePredictionLockUi() {
  const m = state.match;
  const locked = !m || m.status === 'completed' || m.predictableOver == null;
  const targetOver = m?.predictableOver ?? Number(m?.currentOver || 1);
  const alreadyPredicted = state.predictions.some(
    (p) => Number(p.innings) === Number(m?.innings || 1) && Number(p.over) === Number(targetOver)
  );
  const badge = $('predictLockBadge');
  if (badge) badge.classList.toggle('hidden', !(locked || alreadyPredicted));
  document.querySelectorAll('.flip-bucket-card').forEach((btn) => {
    btn.disabled = locked || alreadyPredicted;
  });
  if ($('predictOverNum') && targetOver) {
    $('predictOverNum').textContent = String(targetOver);
  }
}

async function pageBallsAfterReplayLimit(nextSince) {
  let cursor = Number(nextSince || state.lastSeq || 0);
  // M3: No 5-page limit — keep paging until caught up completely
  while (true) {
    try {
      const res = await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/balls?since=${cursor}`);
      const list = res.balls || [];
      if (list.length === 0) break;
      for (const b of list) {
        if (!state.balls.some((x) => x.seq === b.seq)) {
          state.balls.push(b);
        }
        advanceContiguousCursor(b.seq);
      }
      state.balls.sort((a, b) => Number(b.seq) - Number(a.seq));
      if (state.balls.length > 180) state.balls.length = 180;
      renderBallFeed();
      if (!res.hasMore || !res.nextSince || res.nextSince <= cursor) break;
      cursor = res.nextSince;
    } catch {
      setConnectivity('reconnecting');
      break;
    }
  }
}

async function reconcileAllPanels() {
  await Promise.all([
    loadScorecardAndInsights(),
    loadChat(),
    loadPredictionsAndLeaderboard(),
  ]);
}

function renderInningsSummaries(summaries) {
  const el = $('inningsSummaries');
  if (!el) return;
  if (!Array.isArray(summaries) || summaries.length === 0) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = summaries.map((s) => `
    <div class="glass-card" style="margin-bottom:8px;">
      <div class="micro-label">INNINGS ${s.innings} HIGHLIGHTS (${escapeHtml(s.source || 'local-grounded')})</div>
      <ul style="margin:6px 0 0; padding-left:18px; font-size:0.84rem; line-height:1.45;">
        ${(s.highlights || []).map((h) => `<li>${escapeHtml(h)}</li>`).join('')}
      </ul>
    </div>
  `).join('');
}

async function loadInitialMatch() {
  try {
    const data = await apiFetch('/api/matches');
    state.matches = data.matches || [];
    const targetMatch = state.matches.find((m) => m.id === 1 || m.slug === 'demo') || state.matches[0];
    if (targetMatch) {
      state.match = targetMatch;
      state.lastCycle = targetMatch.cycle;
      const heroIdx = Math.abs(Number(targetMatch.cycle || 1)) % STADIUM_IMAGES.length;
      $('stadiumHeroImg').src = STADIUM_IMAGES[heroIdx];
    }

    const ballsRes = await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/balls?since=0&limit=60`);
    const list = (ballsRes.balls || []).slice().reverse();
    state.balls = list;
    state.lastSeq = list.length ? Math.max(...list.map((b) => Number(b.seq))) : 0;
    state.oldestSeq = list.length ? Math.min(...list.map((b) => Number(b.seq))) : 0;

    renderScoreboard();
    renderBallFeed();
    updatePredictionLockUi();
    await saveSnapshot({ match: state.match, balls: state.balls.slice(0, 60), updatedAt: Date.now() }).catch(() => {});
  } catch {
    const snap = await loadSnapshot().catch(() => null);
    if (snap?.match) {
      state.match = snap.match;
      state.balls = snap.balls || [];
      renderScoreboard();
      renderBallFeed();
      const timeLabel = formatOfflineTime(snap.updatedAt);
      const textEl = $('offlineBannerText');
      if (textEl) textEl.textContent = timeLabel ? `Offline, last updated ${timeLabel}` : 'Offline — showing cached data';
    }
    setConnectivity('offline');
  }
}

function connectWebSocket() {
  if (state.ws) {
    try { state.ws.close(); } catch {}
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/ws?matchId=${encodeURIComponent(state.matchId)}&since=${state.lastSeq}`;
  const ws = new WebSocket(url);
  state.ws = ws;

  ws.addEventListener('open', () => {
    setConnectivity('online');
    reconcileAllPanels().catch(() => {});
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.type === 'replay_limited') {
      pageBallsAfterReplayLimit(msg.nextSince);
    } else if (msg.type === 'match_update' && msg.match) {
      if (state.lastCycle && msg.match.cycle !== state.lastCycle) {
        resetCycleState(msg.match.cycle);
        reconcileAllPanels().catch(() => {});
      }
      state.match = msg.match;
      renderScoreboard();
      updatePredictionLockUi();
    } else if (msg.type === 'ball') {
      const ballObj = msg.ball || msg;
      if (msg.match) {
        if (state.lastCycle && msg.match.cycle !== state.lastCycle) {
          resetCycleState(msg.match.cycle);
          reconcileAllPanels().catch(() => {});
        }
        state.match = msg.match;
      }
      handleIncomingBall(ballObj, true);
      updatePredictionLockUi();
    } else if (msg.type === 'commentary_update') {
      const target = state.balls.find((b) => b.seq === msg.seq);
      if (target && msg.commentary) {
        target.commentary = msg.commentary;
        target.ai_source = msg.aiSource || 'gemini';
        renderBallFeed();
      }
    } else if (msg.type === 'innings_summary') {
      loadScorecardAndInsights().catch(() => {});
    } else if (msg.type === 'fixture_start') {
      if (msg.cycle && msg.cycle !== state.lastCycle) {
        resetCycleState(msg.cycle);
      } else {
        state.balls = [];
      }
      if (msg.match) {
        state.match = msg.match;
        renderScoreboard();
      }
      const tA = msg.match?.teamA || msg.teamA || '';
      const tB = msg.match?.teamB || msg.teamB || '';
      $('tickerText').textContent = `${tA} vs ${tB} — ${msg.tossText || 'Match begins'}`;
      $('tossOverlayText').textContent = `${tA} vs ${tB} · ${msg.tossText || ''}`;
      $('tossOverlay').classList.remove('hidden');
      setTimeout(() => $('tossOverlay').classList.add('hidden'), 5000);
      reconcileAllPanels().catch(() => {});
    } else if (msg.type === 'innings_break') {
      $('breakOverlayText').textContent = `${msg.summary || 'First innings complete'} · Target: ${msg.target}`;
      $('breakOverlay').classList.remove('hidden');
      setTimeout(() => $('breakOverlay').classList.add('hidden'), 6000);
    } else if (msg.type === 'fixture_end') {
      $('resultOverlayText').textContent = msg.resultText || 'Match finished';
      $('potmOverlayText').textContent = msg.playerOfMatch ? `Player of the Match: ${msg.playerOfMatch.name}` : '';
      $('resultOverlay').classList.remove('hidden');
      setTimeout(() => $('resultOverlay').classList.add('hidden'), 6500);
    } else if (msg.type === 'leaderboard') {
      state.leaderboard = msg.leaderboard || [];
      if (state.activeTab === 'predict') renderLeaderboard();
    } else if (msg.type === 'chat' && msg.message) {
      state.chatMessages.push(msg.message);
      if (state.activeTab === 'chat') renderChat();
    }
  });

  ws.addEventListener('close', () => {
    setConnectivity('reconnecting');
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(connectWebSocket, 2200);
  });
}

async function loadScheduleAndTable() {
  try {
    const dayParam = state.scheduleDay === 'tomorrow'
      ? new Date(Date.now() + 86400000).toISOString().slice(0, 10)
      : '';
    const [sched, tbl] = await Promise.all([
      apiFetch(`/api/schedule${dayParam ? `?day=${dayParam}` : ''}`),
      apiFetch('/api/league/table'),
    ]);
    state.scheduleData = sched.fixtures || [];
    state.leagueTable = tbl.table || [];
    renderScheduleTimeline();
    renderLeagueTable();
  } catch {}
}

function renderScheduleTimeline() {
  const wrap = $('scheduleTimeline');
  wrap.innerHTML = '';
  let liveEl = null;
  for (const fx of state.scheduleData) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `fixture-card ${fx.status === 'live' ? 'is-live' : ''}`;
    const rawTs = fx.startTs || fx.start_ts;
    const d = rawTs ? new Date(rawTs) : null;
    const timeStr = d && !Number.isNaN(d.getTime()) ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const tA = fx.teamA || fx.team_a || 'Team A';
    const tB = fx.teamB || fx.team_b || 'Team B';
    const sA = fx.teamAShort || teamShort(tA);
    const sB = fx.teamBShort || teamShort(tB);
    const summaryLine = fx.resultText || fx.result_text
      || (fx.teamAScore && fx.teamBScore ? `${sA} ${fx.teamAScore} · ${sB} ${fx.teamBScore}` : '')
      || fx.scores_summary || fx.venue || '';
    btn.innerHTML = `
      <div class="fixture-card-top">
        <span class="fixture-slot-time">Match #${fx.slot + 1} · ${timeStr}</span>
        <span class="fixture-status-pill status-${escapeHtml(fx.status || 'upcoming')}">${String(fx.status || 'upcoming').toUpperCase()}</span>
      </div>
      <div class="fixture-teams">
        <span class="fixture-crest-pair">
          <img src="${crestUrl(tA)}" alt="" width="30" height="30" />
          <span>${escapeHtml(tA)}</span>
        </span>
        <span class="fixture-vs">vs</span>
        <span class="fixture-crest-pair">
          <span>${escapeHtml(tB)}</span>
          <img src="${crestUrl(tB)}" alt="" width="30" height="30" />
        </span>
      </div>
      <div class="fixture-result">${escapeHtml(summaryLine)}</div>
    `;
    if (fx.status === 'completed' || fx.status === 'live') {
      btn.addEventListener('click', () => openFixtureModal(fx));
    }
    wrap.appendChild(btn);
    if (fx.status === 'live') liveEl = btn;
  }
  if (liveEl) liveEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function renderLeagueTable() {
  const tbody = $('leagueTableBody');
  tbody.innerHTML = '';
  for (const row of state.leagueTable) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(row.team)}</td>
      <td>${row.played}</td>
      <td>${row.won}</td>
      <td>${row.lost}</td>
      <td>${row.tied}</td>
      <td><strong>${row.points}</strong></td>
      <td>${Number(row.nrr || 0).toFixed(3)}</td>
    `;
    tbody.appendChild(tr);
  }
}

async function openFixtureModal(fxOrCycle) {
  const modal = $('fixtureModal');
  const body = $('fixtureModalBody');
  body.innerHTML = '<div class="skeleton-card"></div>';
  modal.classList.remove('hidden');
  const cycle = typeof fxOrCycle === 'object' ? fxOrCycle.cycle : fxOrCycle;
  if (!cycle && typeof fxOrCycle === 'object') {
    const fx = fxOrCycle;
    body.innerHTML = `
      <h3>${escapeHtml(fx.teamA || fx.team_a)} vs ${escapeHtml(fx.teamB || fx.team_b)}</h3>
      <p>${escapeHtml(fx.venue || '')}</p>
      <p><strong>${escapeHtml(fx.resultText || fx.result_text || 'Completed')}</strong></p>
      ${fx.teamAScore ? `<p>${escapeHtml(fx.teamA)}: ${escapeHtml(fx.teamAScore)} · ${escapeHtml(fx.teamB)}: ${escapeHtml(fx.teamBScore || '')}</p>` : ''}
      ${fx.playerOfMatch ? `<p><strong>Player of the Match:</strong> ${escapeHtml(fx.playerOfMatch)}</p>` : ''}
    `;
    return;
  }
  try {
    const data = await apiFetch(`/api/fixtures/${cycle}`);
    const fx = data.fixture;
    const sc = fx.scorecard;
    const potm = sc?.playerOfMatch ? `<p><strong>Player of the Match:</strong> ${escapeHtml(sc.playerOfMatch.name)} (${escapeHtml(sc.playerOfMatch.team)})</p>` : '';
    const moments = (sc?.keyMoments || []).slice(0, 6).map((m) => `<li>Ov ${m.over}: ${escapeHtml(m.text)}</li>`).join('');
    body.innerHTML = `
      <h3>${escapeHtml(fx.teamA || fx.team_a)} vs ${escapeHtml(fx.teamB || fx.team_b)}</h3>
      <p>${escapeHtml(fx.venue || '')}</p>
      <p><strong>${escapeHtml(fx.resultText || fx.result_text || fx.scores_summary || 'In progress')}</strong></p>
      ${potm}
      ${moments ? `<h4>Key Moments</h4><ul>${moments}</ul>` : ''}
    `;
  } catch (err) {
    body.innerHTML = `<p class="error-msg">${escapeHtml(err.message)}</p>`;
  }
}

async function loadScorecardAndInsights() {
  const cardEl = $('scorecardContent');
  try {
    const [scRes, insRes, sumRes] = await Promise.all([
      apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/scorecard`),
      apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/insights`),
      apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/summaries`).catch(() => ({ summaries: [] })),
    ]);
    renderInningsSummaries(sumRes.summaries || []);

    const ins = insRes.insights || insRes;
    const insEl = $('insightsStrip');
    const overs = ins.runsPerOver || [];
    const maxR = Math.max(10, ...overs.map((o) => Number(o.runs || 0)));
    const bars = overs.slice(-14).map((o, i) => {
      const h = Math.max(4, Math.round((Number(o.runs || 0) / maxR) * 44));
      return `<rect x="${i * 22 + 4}" y="${50 - h}" width="16" height="${h}" rx="3" fill="${o.wickets ? '#e11d48' : '#0ea5e9'}" />`;
    }).join('');
    insEl.innerHTML = `
      <div class="micro-label">MATCH INSIGHTS &amp; MANHATTAN (${escapeHtml(ins.battingTeamShort || ins.battingTeam || '')})</div>
      <p>Top Scorer: <strong>${escapeHtml(ins.topScorer?.name || 'N/A')}</strong> (${ins.topScorer?.runs ?? 0}) · Best Bowler: <strong>${escapeHtml(ins.bestBowler?.name || 'N/A')}</strong> (${ins.bestBowler?.wickets ?? 0}/${ins.bestBowler?.runs ?? 0})</p>
      <p>Boundary %: <strong>${ins.boundaryRunPct ?? ins.boundaryPct ?? 0}%</strong> · Dot %: <strong>${ins.dotBallPct ?? ins.dotPct ?? 0}%</strong></p>
      <svg viewBox="0 0 320 56" width="100%" height="56" aria-label="Runs per over chart">${bars}</svg>
    `;

    const sc = scRes.scorecard || scRes;
    await saveSnapshot({ scorecard: sc, match: state.match, balls: state.balls.slice(0, 60), summaries: sumRes.summaries || [] }).catch(() => {});

    const innHtml = (sc.innings || []).map((inn) => {
      const batList = inn.batting || inn.batters || [];
      const bowlList = inn.bowling || inn.bowlers || [];
      const batRows = batList.map((b) => `
        <tr>
          <td><span class="player-name-with-icon"><img src="/icons/cricketer.svg" alt="" class="cricketer-ico" width="14" height="14"/>${escapeHtml(b.name)}</span></td>
          <td>${b.runs}</td><td>${b.balls}</td><td>${b.fours}</td><td>${b.sixes}</td><td>${b.strikeRate ?? b.sr ?? 0}</td>
        </tr>`).join('');
      const bowlRows = bowlList.map((bw) => `
        <tr>
          <td><span class="player-name-with-icon"><img src="/icons/cricketer.svg" alt="" class="cricketer-ico" width="14" height="14"/>${escapeHtml(bw.name)}</span></td>
          <td>${bw.overs}</td><td>${bw.runs}</td><td>${bw.wickets}</td><td>${bw.economy ?? 0}</td>
        </tr>`).join('');
      // Use ONLY authoritative server-supplied team name/short — never guess innings 1 = teamA
      const teamLabel = inn.battingTeam || inn.team || `Innings ${inn.innings}`;
      const teamShortTag = inn.battingTeamShort || inn.teamShort ? ` (${inn.battingTeamShort || inn.teamShort})` : '';
      const extrasLine = inn.extras
        ? `<p class="micro-label" style="margin:6px 0 0;">Extras: ${inn.extras.total} (w ${inn.extras.wides}, nb ${inn.extras.noBalls}, b ${inn.extras.byes}, lb ${inn.extras.legByes})</p>`
        : '';
      const fowLine = Array.isArray(inn.fallOfWickets) && inn.fallOfWickets.length > 0
        ? `<p class="micro-label" style="margin:4px 0 0;">FoW: ${inn.fallOfWickets.map((f) => `${f.score} (${escapeHtml(f.batsman)}, ${f.over})`).join(', ')}</p>`
        : '';
      return `
        <h3>${escapeHtml(teamLabel)}${escapeHtml(teamShortTag)} — ${inn.runs}/${inn.wickets} (${inn.overs})</h3>
        <div class="scorecard-table-wrap">
          <table class="scorecard-table">
            <thead><tr><th>Batter</th><th>R</th><th>B</th><th>4s</th><th>6s</th><th>SR</th></tr></thead>
            <tbody>${batRows}</tbody>
          </table>
        </div>
        ${extrasLine}
        ${fowLine}
        ${bowlRows ? `
        <div class="scorecard-table-wrap">
          <table class="scorecard-table">
            <thead><tr><th>Bowler</th><th>O</th><th>R</th><th>W</th><th>Econ</th></tr></thead>
            <tbody>${bowlRows}</tbody>
          </table>
        </div>` : ''}
      `;
    }).join('');
    cardEl.innerHTML = innHtml || '<p>No scorecard data yet.</p>';
  } catch (err) {
    const snap = await loadSnapshot().catch(() => null);
    if (snap?.summaries) renderInningsSummaries(snap.summaries);
    if (cardEl) {
      cardEl.innerHTML = `<p class="error-msg">Failed to load scorecard: ${escapeHtml(err.message)}</p><button type="button" class="ghost-chip-btn" id="retryScorecardBtn">Retry</button>`;
      $('retryScorecardBtn')?.addEventListener('click', loadScorecardAndInsights);
    }
  }
}

async function loadPredictionsAndLeaderboard() {
  try {
    const [lb, preds] = await Promise.all([
      apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/leaderboard`),
      state.token
        ? apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/predictions`).catch(() => ({ predictions: [] }))
        : Promise.resolve({ predictions: [] }),
    ]);
    state.leaderboard = lb.leaderboard || [];
    state.predictions = preds.predictions || [];
    renderLeaderboard();
    renderMyPredictions();
    updatePredictionLockUi();
  } catch {}
}

function renderMyPredictions() {
  const el = $('myPredictionsList');
  if (!el) return;
  if (!state.predictions.length) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = state.predictions.slice(-6).reverse().map((p) => `
    <div class="leaderboard-item" style="margin-top:4px;">
      <span>Inn ${p.innings} Ov ${p.over}: <strong>${escapeHtml(p.bucket)}</strong></span>
      <span>${p.status === 'scored' ? `${p.points} pts (${p.actualRuns} runs)` : 'Pending'}</span>
    </div>
  `).join('');
}

function renderLeaderboard() {
  const podium = $('podiumList');
  const list = $('leaderboardList');
  podium.innerHTML = '';
  list.innerHTML = '';
  const top3 = state.leaderboard.slice(0, 3);
  top3.forEach((row, idx) => {
    const div = document.createElement('div');
    div.className = 'podium-card';
    div.innerHTML = `<div class="micro-label">#${idx + 1}</div><strong>${escapeHtml(row.name)}</strong><div>${row.points} pts</div>`;
    podium.appendChild(div);
  });
  state.leaderboard.slice(3, 15).forEach((row, idx) => {
    const li = document.createElement('li');
    li.className = 'leaderboard-item';
    li.innerHTML = `<span>#${idx + 4} ${escapeHtml(row.name)}</span><strong>${row.points} pts</strong>`;
    list.appendChild(li);
  });
}

async function loadChat() {
  const box = $('chatMessages');
  try {
    const res = await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/chat`);
    state.chatMessages = res.messages || [];
    renderChat();
  } catch (err) {
    if (box) {
      box.innerHTML = `<p class="error-msg">Failed to load chat: ${escapeHtml(err.message)}</p>`;
    }
  }
}

function renderChat() {
  const box = $('chatMessages');
  box.innerHTML = '';
  if (state.chatMessages.length === 0) {
    box.innerHTML = '<p class="micro-label">No messages yet. Start the conversation!</p>';
    return;
  }
  for (const m of state.chatMessages.slice(-50)) {
    const div = document.createElement('div');
    const mine = state.user && (m.userId === state.user.id || m.user_id === state.user.id);
    div.className = `chat-bubble ${mine ? 'mine' : ''}`;
    const displayName = m.userName || m.user_name || m.name || 'Fan';
    div.innerHTML = `<strong>${escapeHtml(displayName)}:</strong> ${escapeHtml(m.text)}`;
    box.appendChild(div);
  }
  box.scrollTop = box.scrollHeight;
}

function setAlertStatus(message) {
  const el = $('alertStatusMsg');
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.textContent = message;
}

function vapidKeyBytes(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  return Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
}

async function enableMatchAlerts() {
  if (!state.user || !state.token) {
    setAlertStatus('Sign in before enabling alerts.');
    return;
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    setAlertStatus('Browser push is unavailable on this device.');
    return;
  }
  const topics = Array.from(document.querySelectorAll('#alertSheet input[name="topic"]:checked'), (el) => el.value);
  if (!topics.length) { setAlertStatus('Select at least one alert topic.'); return; }
  $('alertEnableBtn').disabled = true;
  let created = null;
  try {
    // Permission must start during an explicit user gesture, not page load.
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') { setAlertStatus('Notification permission was not granted.'); return; }
    const config = await apiFetch('/api/push/public-key');
    if (!config.enabled || !config.publicKey) { setAlertStatus('Match alerts are not available on this server yet.'); return; }
    const reg = await Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => setTimeout(() => reject(new Error('Service worker not ready. Reload and retry.')), 10000))]);
    let sub = await reg.pushManager.getSubscription();
    if (!sub) { sub = await reg.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: vapidKeyBytes(config.publicKey)}); created = sub; }
    await apiFetch('/api/push/subscribe', {method: 'POST', body: JSON.stringify({subscription: sub.toJSON(), topics})});
    created = null;
    setAlertStatus('Match alerts enabled on this device.');
  } catch (err) {
    if (created) await created.unsubscribe().catch(() => {});
    setAlertStatus(err.message || 'Unable to enable alerts. Try again.');
  } finally { $('alertEnableBtn').disabled = false; }
}

async function disableMatchAlerts() {
  $('alertDisableBtn').disabled = true;
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) { setAlertStatus('No alerts on this device.'); return; }
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    if (!sub) { setAlertStatus('Alerts are already off.'); return; }
    if (state.token) await apiFetch('/api/push/unsubscribe', {method: 'POST', body: JSON.stringify({endpoint: sub.endpoint})});
    await sub.unsubscribe();
    setAlertStatus('Match alerts turned off.');
  } catch (err) { setAlertStatus(err.message || 'Unable to turn off alerts.'); }
  finally { $('alertDisableBtn').disabled = false; }
}

function setupEvents() {
  const navTabs = Array.from(document.querySelectorAll('.nav-tab'));
  navTabs.forEach((btn, idx) => {
    btn.setAttribute('tabindex', btn.classList.contains('active') ? '0' : '-1');
    btn.addEventListener('click', () => {
      switchTab(btn.dataset.tab);
      navTabs.forEach((t) => t.setAttribute('tabindex', t === btn ? '0' : '-1'));
    });
    btn.addEventListener('keydown', (e) => {
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % navTabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + navTabs.length) % navTabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = navTabs.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        const target = navTabs[nextIdx];
        navTabs.forEach((t) => t.setAttribute('tabindex', t === target ? '0' : '-1'));
        target.focus();
        switchTab(target.dataset.tab);
      }
    });
  });

  $('loadOlderBtn').addEventListener('click', async () => {
    if (!state.oldestSeq) return;
    try {
      const res = await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/balls?limit=40&before=${state.oldestSeq}`);
      const older = (res.balls || []).slice().reverse();
      for (const b of older) {
        if (!state.balls.some((x) => x.seq === b.seq)) state.balls.push(b);
      }
      if (older.length) {
        state.oldestSeq = Math.min(...state.balls.map((b) => Number(b.seq)));
        renderBallFeed();
      }
      $('loadOlderBtn').disabled = !res.hasMore;
    } catch {}
  });
  $('openCardViewBtn').addEventListener('click', () => switchTab('card'));
  $('backToLiveBtn').addEventListener('click', () => switchTab('live'));
  $('cinematicSkipBtn').addEventListener('click', dismissCinematic);
  $('cinematicReveal').addEventListener('click', (e) => {
    if (e.target === $('cinematicReveal') || e.target.classList.contains('cinematic-backdrop')) dismissCinematic();
  });

  document.querySelectorAll('[data-dismiss]').forEach((btn) => {
    btn.addEventListener('click', () => $(btn.dataset.dismiss)?.classList.add('hidden'));
  });

  // Schedule controls
  $('scheduleDayToday').addEventListener('click', () => {
    state.scheduleDay = 'today';
    $('scheduleDayToday').classList.add('active');
    $('scheduleDayTomorrow').classList.remove('active');
    loadScheduleAndTable();
  });
  $('scheduleDayTomorrow').addEventListener('click', () => {
    state.scheduleDay = 'tomorrow';
    $('scheduleDayTomorrow').classList.add('active');
    $('scheduleDayToday').classList.remove('active');
    loadScheduleAndTable();
  });
  $('scheduleViewFixtures').addEventListener('click', () => {
    $('scheduleViewFixtures').classList.add('active');
    $('scheduleViewTable').classList.remove('active');
    $('scheduleTimelineWrap').classList.remove('hidden');
    $('leagueTableWrap').classList.add('hidden');
  });
  $('scheduleViewTable').addEventListener('click', () => {
    $('scheduleViewTable').classList.add('active');
    $('scheduleViewFixtures').classList.remove('active');
    $('leagueTableWrap').classList.remove('hidden');
    $('scheduleTimelineWrap').classList.add('hidden');
  });
  $('fixtureModalClose').addEventListener('click', () => $('fixtureModal').classList.add('hidden'));

  // Auth modal
  $('authHeaderBtn').addEventListener('click', () => {
    if (state.user) {
      state.user = null;
      state.token = null;
      clearUser().catch(() => {});
      $('authHeaderBtn').textContent = 'Sign in';
      $('refereeToolsSection').classList.add('hidden');
    } else {
      $('authModal').classList.remove('hidden');
    }
  });
  $('authCloseBtn').addEventListener('click', () => $('authModal').classList.add('hidden'));
  let authMode = 'login';
  $('authTabLogin').addEventListener('click', () => {
    authMode = 'login';
    $('authTabLogin').classList.add('active');
    $('authTabSignup').classList.remove('active');
    $('authNameWrap').classList.add('hidden');
    $('authSubmitBtn').textContent = 'Log in';
  });
  $('authTabSignup').addEventListener('click', () => {
    authMode = 'signup';
    $('authTabSignup').classList.add('active');
    $('authTabLogin').classList.remove('active');
    $('authNameWrap').classList.remove('hidden');
    $('authSubmitBtn').textContent = 'Sign up';
  });
  $('authShowPassBtn').addEventListener('click', () => {
    const inp = $('authPasswordInput');
    inp.type = inp.type === 'password' ? 'text' : 'password';
    $('authShowPassBtn').textContent = inp.type === 'password' ? 'Show' : 'Hide';
  });
  $('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('authErrorMsg').textContent = '';
    try {
      const payload = {
        email: $('authEmailInput').value.trim(),
        password: $('authPasswordInput').value,
      };
      if (authMode === 'signup') payload.name = $('authNameInput').value.trim();
      const res = await apiFetch(authMode === 'signup' ? '/api/auth/signup' : '/api/auth/login', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      state.token = res.token;
      state.user = res.user;
      await saveUser({ token: res.token, user: res.user }).catch(() => {});
      $('authHeaderBtn').textContent = res.user.name || 'Signed in';
      $('refereeToolsSection').classList.toggle('hidden', res.user.role !== 'admin');
      $('authModal').classList.add('hidden');
    } catch (err) {
      $('authErrorMsg').textContent = err.message;
    }
  });
  document.querySelectorAll('[data-demo-login]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('authEmailInput').value = `${btn.dataset.demoLogin}@krikbuzz.demo`;
      $('authPasswordInput').value = 'FanDemo!2026';
      $('authForm').requestSubmit();
    });
  });

  // Predictions
  document.querySelectorAll('.flip-bucket-card').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!state.token) {
        $('authModal').classList.remove('hidden');
        return;
      }
      const bucket = btn.dataset.bucket;
      try {
        await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/predictions`, {
          method: 'POST',
          body: JSON.stringify({
            innings: Number(state.match?.innings || 1),
            over: Number($('predictOverNum').textContent),
            bucket,
          }),
        });
        document.querySelectorAll('.flip-bucket-card').forEach((b) => b.classList.remove('selected'));
        btn.classList.add('selected');
        $('predictStatusMsg').textContent = `Locked ${bucket} runs for Over ${$('predictOverNum').textContent}!`;
      } catch (err) {
        $('predictStatusMsg').textContent = err.message;
      }
    });
  });

  // Chat
  document.querySelectorAll('[data-chat-chip]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('chatInput').value = btn.dataset.chatChip;
      $('chatForm').requestSubmit();
    });
  });
  $('chatForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.token) {
      $('authModal').classList.remove('hidden');
      return;
    }
    const text = $('chatInput').value.trim();
    if (!text) return;
    $('chatStatusMsg').textContent = '';
    try {
      await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/chat`, {
        method: 'POST',
        body: JSON.stringify({ text }),
      });
      $('chatInput').value = '';
    } catch (err) {
      $('chatStatusMsg').textContent = err.status === 422
        ? 'Message blocked by AI moderation.'
        : err.status === 429
          ? 'Cooldown active (5 msgs / 10s). Please wait.'
          : err.message;
    }
  });

  // Ask
  document.querySelectorAll('[data-ask-chip]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('askInput').value = btn.dataset.askChip;
      $('askForm').requestSubmit();
    });
  });
  $('askForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const question = $('askInput').value.trim();
    if (!question) return;
    const box = $('askMessages');
    const qDiv = document.createElement('div');
    qDiv.className = 'chat-bubble mine';
    qDiv.textContent = question;
    box.appendChild(qDiv);
    $('askInput').value = '';
    try {
      const res = await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/ask`, {
        method: 'POST',
        body: JSON.stringify({ question }),
      });
      const aDiv = document.createElement('div');
      aDiv.className = 'chat-bubble';
      aDiv.innerHTML = `${escapeHtml(res.answer)}<div class="micro-label">from match data</div>`;
      box.appendChild(aDiv);
      box.scrollTop = box.scrollHeight;
    } catch (err) {
      $('askStatusMsg').textContent = err.message;
    }
  });

  // P1-3: Voice Ask using Web Speech API (hidden if unsupported)
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  const micBtn = $('askMicBtn');
  if (SpeechRec && micBtn) {
    micBtn.classList.remove('hidden');
    micBtn.addEventListener('click', () => {
      try {
        const rec = new SpeechRec();
        rec.lang = 'en-IN';
        rec.interimResults = false;
        rec.maxAlternatives = 1;
        $('askStatusMsg').textContent = 'Listening…';
        rec.onresult = (ev) => {
          const transcript = ev.results?.[0]?.[0]?.transcript || '';
          if (transcript) {
            $('askInput').value = transcript;
            $('askStatusMsg').textContent = '';
            $('askForm').requestSubmit();
          }
        };
        rec.onerror = () => { $('askStatusMsg').textContent = 'Voice input unavailable.'; };
        rec.onend = () => { if ($('askStatusMsg').textContent === 'Listening…') $('askStatusMsg').textContent = ''; };
        rec.start();
      } catch {
        $('askStatusMsg').textContent = 'Voice input unavailable.';
      }
    });
  }

  // Sound & Haptics
  $('soundToggleBtn').addEventListener('click', () => {
    state.soundEnabled = !state.soundEnabled;
    $('soundToggleBtn').setAttribute('aria-pressed', String(state.soundEnabled));
    $('soundToggleBtn').innerHTML = state.soundEnabled
      ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>'
      : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
  });
  $('hapticToggleBtn').addEventListener('click', () => {
    state.hapticsEnabled = !state.hapticsEnabled;
    $('hapticToggleBtn').setAttribute('aria-pressed', String(state.hapticsEnabled));
  });

  // Alerts
  $('alertSettingsBtn').addEventListener('click', () => $('alertSheet').classList.remove('hidden'));
  $('alertCloseBtn').addEventListener('click', () => $('alertSheet').classList.add('hidden'));
  $('alertEnableBtn').addEventListener('click', enableMatchAlerts);
  $('alertDisableBtn').addEventListener('click', disableMatchAlerts);

  // Subtle 3D perspective parallax on realistic stadium backdrop
  if (!isLowEndDevice() && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    let rafId = 0;
    window.addEventListener('pointermove', (e) => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const nx = (e.clientX / window.innerWidth - 0.5) * 2;
        const ny = (e.clientY / window.innerHeight - 0.5) * 2;
        document.documentElement.style.setProperty('--bg-ry', `${(nx * 2.2).toFixed(2)}deg`);
        document.documentElement.style.setProperty('--bg-rx', `${(1.5 - ny * 1.8).toFixed(2)}deg`);
      });
    }, { passive: true });
  }

  // ESC closes modals/cinematic
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      dismissCinematic();
      $('authModal').classList.add('hidden');
      $('fixtureModal').classList.add('hidden');
      $('alertSheet').classList.add('hidden');
    }
  });
}

function applyDemoSwitch() {
  const demo = new URLSearchParams(location.search).get('demo');
  if (!demo) return;
  $('demoModeBadge').classList.remove('hidden');
  if (demo === 'six') triggerCinematicReveal('six', '6', 'DEMO: MASSIVE MAXIMUM!');
  else if (demo === 'four') triggerCinematicReveal('four', '4', 'DEMO: CRACKING FOUR!');
  else if (demo === 'wicket') triggerCinematicReveal('wicket', 'OUT!', 'DEMO: CLEAN BOWLED!');
  else if (demo === 'offline') setConnectivity('offline');
  else if (demo === 'break') $('breakOverlay').classList.remove('hidden');
  else if (demo === 'result') {
    $('resultOverlayText').textContent = 'Royal Strikers won by 14 runs';
    $('potmOverlayText').textContent = 'Player of the Match: Aarav Kulkarni';
    $('resultOverlay').classList.remove('hidden');
  } else if (demo === 'chase') {
    $('chaseStrip').classList.remove('hidden');
    $('needText').textContent = 'Need 24 off 15';
  }
}

async function boot() {
  if (isLowEndDevice()) document.documentElement.classList.add('low-end-device');
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  const saved = await loadUser().catch(() => null);
  if (saved?.token && saved?.user) {
    state.token = saved.token;
    state.user = saved.user;
    $('authHeaderBtn').textContent = saved.user.name || 'Signed in';
    $('refereeToolsSection').classList.toggle('hidden', saved.user.role !== 'admin');
  }
  setupEvents();
  await loadInitialMatch();
  connectWebSocket();
  applyDemoSwitch();
}

boot();
