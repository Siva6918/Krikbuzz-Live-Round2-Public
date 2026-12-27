const MAX_VISIBLE_BALLS = 80;

const state = {
  token: localStorage.getItem('krikbuzz_token') || '',
  user: null,
  matches: [],
  activeMatchId: null,
  balls: [],
  hasMoreBalls: false,
  lastSeq: 0,
  lastScorecardRefreshMs: 0,
  ws: null,
  reconnectTimer: null,
  reconnectAttempts: 0,
  authMode: 'login',
  mobilePanel: 'feed',
};

const els = {
  wsStatus: document.getElementById('ws-status'),
  wsStatusText: document.getElementById('ws-status-text'),
  authArea: document.getElementById('auth-area'),
  matchTabs: document.getElementById('match-tabs'),
  globalError: document.getElementById('global-error'),
  globalErrorText: document.getElementById('global-error-text'),
  btnRetryInit: document.getElementById('btn-retry-init'),
  matchStatusBadge: document.getElementById('match-status-badge'),
  scoreboardHeading: document.getElementById('scoreboard-heading'),
  matchVenue: document.getElementById('match-venue'),
  battingTeamLabel: document.getElementById('batting-team-label'),
  scoreBig: document.getElementById('score-big'),
  oversDisplay: document.getElementById('overs-display'),
  runrateDisplay: document.getElementById('runrate-display'),
  targetDisplay: document.getElementById('target-display'),
  innings1Summary: document.getElementById('innings1-summary'),
  resultBanner: document.getElementById('result-banner'),
  recentBalls: document.getElementById('recent-balls'),
  adminPanel: document.getElementById('admin-panel'),
  btnSimStart: document.getElementById('btn-sim-start'),
  btnSimStop: document.getElementById('btn-sim-stop'),
  btnSimStep: document.getElementById('btn-sim-step'),
  simStatusText: document.getElementById('sim-status-text'),
  ballFeed: document.getElementById('ball-feed'),
  btnLoadOlder: document.getElementById('btn-load-older'),
  ballCountBadge: document.getElementById('ball-count-badge'),
  scorecardInningsBadge: document.getElementById('scorecard-innings-badge'),
  inningsSummariesBox: document.getElementById('innings-summaries-box'),
  scorecardContainer: document.getElementById('scorecard-container'),
  aiDisclosure: document.getElementById('ai-disclosure'),
  askForm: document.getElementById('ask-form'),
  askInput: document.getElementById('ask-input'),
  askAnswer: document.getElementById('ask-answer'),
  predictOverLabel: document.getElementById('predict-over-label'),
  predictForm: document.getElementById('predict-form'),
  btnPredictSubmit: document.getElementById('btn-predict-submit'),
  predictFeedback: document.getElementById('predict-feedback'),
  myPredictions: document.getElementById('my-predictions'),
  leaderboardList: document.getElementById('leaderboard-list'),
  chatMessages: document.getElementById('chat-messages'),
  chatError: document.getElementById('chat-error'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),
  authDialog: document.getElementById('auth-dialog'),
  authForm: document.getElementById('auth-form'),
  authDialogTitle: document.getElementById('auth-dialog-title'),
  authError: document.getElementById('auth-error'),
  signupNameField: document.getElementById('signup-name-field'),
  authName: document.getElementById('auth-name'),
  authEmail: document.getElementById('auth-email'),
  authPassword: document.getElementById('auth-password'),
  authSubmitBtn: document.getElementById('auth-submit-btn'),
  tabLogin: document.getElementById('tab-login'),
  tabSignup: document.getElementById('tab-signup'),
};

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (state.token) {
    headers['Authorization'] = `Bearer ${state.token}`;
  }
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function showGlobalError(msg) {
  if (!msg) {
    els.globalError.classList.add('hidden');
    if (els.globalErrorText) els.globalErrorText.textContent = '';
    return;
  }
  if (els.globalErrorText) els.globalErrorText.textContent = msg;
  else els.globalError.textContent = msg;
  els.globalError.classList.remove('hidden');
}

function renderAuthArea() {
  if (state.user) {
    els.authArea.innerHTML = '';
    const pill = document.createElement('span');
    pill.className = 'user-pill';
    pill.textContent = `${state.user.name} (${state.user.role.toUpperCase()})`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-ghost btn-sm';
    btn.textContent = 'Log out';
    btn.addEventListener('click', () => {
      state.token = '';
      state.user = null;
      localStorage.removeItem('krikbuzz_token');
      renderAuthArea();
      renderAdminPanel();
      loadMyPredictions();
    });
    els.authArea.append(pill, btn);
  } else {
    els.authArea.innerHTML = '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary btn-sm';
    btn.textContent = 'Log In / Sign Up';
    btn.addEventListener('click', () => openAuthDialog('login'));
    els.authArea.append(btn);
  }
}

function renderAdminPanel() {
  const match = getActiveMatch();
  if (state.user && state.user.role === 'admin' && match) {
    els.adminPanel.classList.remove('hidden');
    els.simStatusText.textContent = match.simulatorRunning ? 'Running (<=3s/ball)' : 'Idle';
  } else {
    els.adminPanel.classList.add('hidden');
  }
}

function getActiveMatch() {
  return state.matches.find((m) => m.id === state.activeMatchId) || null;
}

function renderMatchTabs() {
  els.matchTabs.innerHTML = '';
  if (state.matches.length === 0) {
    els.matchTabs.innerHTML = '<span class="empty-state">No matches available.</span>';
    return;
  }
  for (const m of state.matches) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.role = 'tab';
    const isActive = m.id === state.activeMatchId;
    btn.className = `match-tab${isActive ? ' active' : ''}`;
    btn.setAttribute('aria-selected', String(isActive));
    btn.textContent = `${m.teamAShort} vs ${m.teamBShort} (${m.runs}/${m.wickets})`;
    btn.addEventListener('click', () => selectMatch(m.id));
    els.matchTabs.append(btn);
  }
}

function renderScoreboard() {
  const m = getActiveMatch();
  if (!m) return;

  els.scoreboardHeading.textContent = m.title;
  els.matchVenue.textContent = `${m.venue} • ${m.format} • Innings ${m.innings}`;
  els.battingTeamLabel.textContent = `${m.battingTeam} Batting`;
  els.scoreBig.textContent = `${m.runs}/${m.wickets}`;
  els.oversDisplay.textContent = `${m.overs} / ${m.maxOvers} ov`;
  els.runrateDisplay.textContent = `RR ${Number(m.runRate).toFixed(2)}`;

  els.matchStatusBadge.textContent = m.status.toUpperCase();
  els.matchStatusBadge.className = `badge ${m.status === 'completed' ? 'badge-completed' : 'badge-live'}`;

  if (m.target) {
    const rrrText = m.requiredRunRate != null ? ` • RRR ${Number(m.requiredRunRate).toFixed(2)}` : '';
    els.targetDisplay.textContent = `Target ${m.target}${rrrText}`;
    els.targetDisplay.classList.remove('hidden');
  } else {
    els.targetDisplay.classList.add('hidden');
  }

  if (m.innings === 2 && m.innings1Runs != null && els.innings1Summary) {
    els.innings1Summary.textContent = `1st Innings: ${m.bowlingTeam} ${m.innings1Runs}/${m.innings1Wickets} (${m.innings1Overs} ov)`;
    els.innings1Summary.classList.remove('hidden');
  } else if (els.innings1Summary) {
    els.innings1Summary.classList.add('hidden');
  }

  if (m.status === 'completed' && m.resultText) {
    els.resultBanner.textContent = m.resultText;
    els.resultBanner.classList.remove('hidden');
  } else {
    els.resultBanner.classList.add('hidden');
  }

  if (m.predictableOver != null) {
    els.predictOverLabel.textContent = `Innings ${m.innings} • Over ${m.predictableOver}`;
    els.btnPredictSubmit.disabled = false;
    els.btnPredictSubmit.textContent = `Lock Over ${m.predictableOver} Prediction`;
  } else {
    els.predictOverLabel.textContent = m.status === 'completed' ? 'Completed' : `Over ${m.currentOver} Locked`;
    els.btnPredictSubmit.disabled = true;
    els.btnPredictSubmit.textContent = m.status === 'completed' ? 'Match Completed' : 'Predictions Locked';
  }
  renderAdminPanel();
  renderMatchTabs();
}

function createBallElement(b) {
  const item = document.createElement('div');
  let cls = 'ball-item';
  if (b.isWicket) cls += ' wicket';
  else if (b.batsmanRuns === 4 || b.batsmanRuns === 6) cls += ' boundary';
  item.className = cls;
  item.dataset.seq = String(b.seq);

  const seqEl = document.createElement('span');
  seqEl.className = 'ball-seq';
  seqEl.textContent = `#${b.seq}`;

  const commEl = document.createElement('span');
  commEl.className = 'ball-comm';
  commEl.textContent = b.commentary;

  item.append(seqEl, commEl);
  return item;
}

function renderRecentStrip() {
  els.recentBalls.innerHTML = '';
  const recent = state.balls.slice(-8);
  if (recent.length === 0) {
    els.recentBalls.innerHTML = '<span class="muted">No balls yet</span>';
    return;
  }
  for (const b of recent) {
    const chip = document.createElement('span');
    let cls = 'ball-chip';
    let label = String(b.runs);
    if (b.isWicket) {
      cls += ' wicket';
      label = 'W';
    } else if (b.extraType === 'wide') {
      label = `${b.runs}wd`;
    } else if (b.extraType === 'noball') {
      label = `${b.runs}nb`;
    } else if (b.batsmanRuns === 6) {
      cls += ' six';
      label = '6';
    } else if (b.batsmanRuns === 4) {
      cls += ' four';
      label = '4';
    }
    chip.className = cls;
    chip.textContent = label;
    els.recentBalls.append(chip);
  }
}

function renderBalls() {
  els.ballCountBadge.textContent = `${state.balls.length} loaded`;
  renderRecentStrip();

  els.ballFeed.innerHTML = '';
  if (state.balls.length === 0) {
    els.ballFeed.innerHTML = '<p class="empty-state">Waiting for the first delivery...</p>';
  } else {
    const visible = state.balls.slice(-MAX_VISIBLE_BALLS).reverse();
    const frag = document.createDocumentFragment();
    for (const b of visible) {
      frag.append(createBallElement(b));
    }
    els.ballFeed.append(frag);
  }

  if (els.btnLoadOlder) {
    els.btnLoadOlder.classList.toggle('hidden', !state.hasMoreBalls);
  }
}

function appendLiveBall(b) {
  const empty = els.ballFeed.querySelector('.empty-state');
  if (empty) empty.remove();

  els.ballCountBadge.textContent = `${state.balls.length} loaded`;
  renderRecentStrip();

  els.ballFeed.prepend(createBallElement(b));
  while (els.ballFeed.children.length > MAX_VISIBLE_BALLS) {
    els.ballFeed.lastElementChild.remove();
  }
}

function renderScorecard(scorecard) {
  if (!els.scorecardContainer) return;
  els.scorecardContainer.innerHTML = '';
  if (!scorecard || !scorecard.innings || scorecard.innings.length === 0) {
    els.scorecardContainer.innerHTML = '<p class="empty-state">No deliveries recorded yet for this match.</p>';
    return;
  }

  els.scorecardInningsBadge.textContent = `Innings ${scorecard.currentInnings}`;

  for (const inn of [...scorecard.innings].reverse()) {
    const block = document.createElement('div');
    block.className = 'scorecard-innings-block';

    const batHead = document.createElement('h4');
    batHead.className = 'scorecard-subhead';
    batHead.textContent = `Innings ${inn.innings} Batting — ${inn.runs}/${inn.wickets} (${inn.overs} ov)`;
    block.append(batHead);

    const batWrap = document.createElement('div');
    batWrap.className = 'table-wrap';
    const batTable = document.createElement('table');
    batTable.className = 'sc-table';
    batTable.innerHTML = '<thead><tr><th scope="col">Batter</th><th scope="col">R</th><th scope="col">B</th><th scope="col">4s</th><th scope="col">6s</th><th scope="col">SR</th></tr></thead>';
    const batBody = document.createElement('tbody');
    for (const p of inn.batting) {
      const tr = document.createElement('tr');
      const nameTd = document.createElement('td');
      const nameSpan = document.createElement('span');
      nameSpan.className = 'sc-batter-name';
      nameSpan.textContent = p.name;
      const disSpan = document.createElement('span');
      disSpan.className = 'sc-dismissal';
      disSpan.textContent = p.dismissal;
      nameTd.append(nameSpan, disSpan);

      const cells = [p.runs, p.balls, p.fours, p.sixes, p.strikeRate.toFixed(1)];
      tr.append(nameTd);
      for (const val of cells) {
        const td = document.createElement('td');
        td.textContent = String(val);
        tr.append(td);
      }
      batBody.append(tr);
    }
    batTable.append(batBody);
    batWrap.append(batTable);
    block.append(batWrap);

    const extrasDiv = document.createElement('div');
    extrasDiv.className = 'sc-extras';
    extrasDiv.textContent = `Extras: ${inn.extras.total} (wd ${inn.extras.wides}, nb ${inn.extras.noBalls}, b ${inn.extras.byes}, lb ${inn.extras.legByes})`;
    block.append(extrasDiv);

    const bowlHead = document.createElement('h4');
    bowlHead.className = 'scorecard-subhead';
    bowlHead.textContent = `Innings ${inn.innings} Bowling`;
    block.append(bowlHead);

    const bowlWrap = document.createElement('div');
    bowlWrap.className = 'table-wrap';
    const bowlTable = document.createElement('table');
    bowlTable.className = 'sc-table';
    bowlTable.innerHTML = '<thead><tr><th scope="col">Bowler</th><th scope="col">O</th><th scope="col">R</th><th scope="col">W</th><th scope="col">Econ</th></tr></thead>';
    const bowlBody = document.createElement('tbody');
    for (const bw of inn.bowling) {
      const tr = document.createElement('tr');
      const nameTd = document.createElement('td');
      nameTd.className = 'sc-batter-name';
      nameTd.textContent = bw.name;
      tr.append(nameTd);
      for (const val of [bw.overs, bw.runs, bw.wickets, bw.economy.toFixed(2)]) {
        const td = document.createElement('td');
        td.textContent = String(val);
        tr.append(td);
      }
      bowlBody.append(tr);
    }
    bowlTable.append(bowlBody);
    bowlWrap.append(bowlTable);
    block.append(bowlWrap);

    els.scorecardContainer.append(block);
  }
}

function renderSummaries(summaries) {
  if (!els.inningsSummariesBox) return;
  els.inningsSummariesBox.innerHTML = '';
  if (!summaries || summaries.length === 0) {
    els.inningsSummariesBox.classList.add('hidden');
    return;
  }
  els.inningsSummariesBox.classList.remove('hidden');
  for (const s of summaries) {
    const card = document.createElement('div');
    card.className = 'summary-card';
    const title = document.createElement('h4');
    title.className = 'summary-card-title';
    title.textContent = `Innings ${s.innings} AI Highlights (${s.source})`;
    const ul = document.createElement('ul');
    ul.className = 'summary-list';
    for (const h of s.highlights || []) {
      const li = document.createElement('li');
      li.textContent = h;
      ul.append(li);
    }
    card.append(title, ul);
    els.inningsSummariesBox.append(card);
  }
}

async function loadScorecard(matchId) {
  try {
    const data = await api(`/api/matches/${matchId}/scorecard`);
    renderScorecard(data.scorecard);
  } catch {
    // ignore transient error
  }
}

async function loadSummaries(matchId) {
  try {
    const data = await api(`/api/matches/${matchId}/summaries`);
    renderSummaries(data.summaries);
  } catch {
    // ignore transient error
  }
}

function renderLeaderboard(entries) {
  els.leaderboardList.innerHTML = '';
  if (!entries || entries.length === 0) {
    els.leaderboardList.innerHTML = '<p class="empty-state">No predictions submitted for this match yet.</p>';
    return;
  }
  entries.forEach((entry, idx) => {
    const row = document.createElement('div');
    row.className = 'leader-row';
    const left = document.createElement('span');
    const rank = document.createElement('span');
    rank.className = 'leader-rank';
    rank.textContent = `#${idx + 1}`;
    left.append(rank, document.createTextNode(entry.name));

    const right = document.createElement('span');
    right.textContent = `${entry.points} pts (${entry.exactHits} exact)`;
    row.append(left, right);
    els.leaderboardList.append(row);
  });
}

function appendChatMessage(msg) {
  const empty = els.chatMessages.querySelector('.empty-state');
  if (empty) empty.remove();

  const row = document.createElement('div');
  row.className = 'chat-msg';
  const author = document.createElement('span');
  author.className = 'chat-author';
  author.textContent = `${msg.userName}:`;
  row.append(author, document.createTextNode(msg.text));
  els.chatMessages.append(row);
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

function setWsBadge(mode, text) {
  els.wsStatus.className = `ws-status ${mode}`;
  els.wsStatusText.textContent = text;
}

async function reconcileAfterReconnect(matchId) {
  try {
    const [matchRes, lbData, chatData, scData, sumData] = await Promise.all([
      api(`/api/matches/${matchId}`),
      api(`/api/matches/${matchId}/leaderboard`),
      api(`/api/matches/${matchId}/chat`),
      api(`/api/matches/${matchId}/scorecard`),
      api(`/api/matches/${matchId}/summaries`),
    ]);
    if (matchRes.match) {
      const idx = state.matches.findIndex((m) => m.id === matchRes.match.id);
      if (idx !== -1) state.matches[idx] = matchRes.match;
      if (matchRes.match.id === state.activeMatchId) renderScoreboard();
    }
    renderLeaderboard(lbData.leaderboard);
    renderScorecard(scData.scorecard);
    renderSummaries(sumData.summaries);
    els.chatMessages.innerHTML = '';
    if (!chatData.messages || chatData.messages.length === 0) {
      els.chatMessages.innerHTML = '<p class="empty-state">No chat messages yet. Say hello!</p>';
    } else {
      for (const m of chatData.messages) appendChatMessage(m);
    }
    loadMyPredictions();
  } catch {
    // ignore transient reconnect sync errors
  }
}

function connectWebSocket(matchId) {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.ws) {
    state.ws.onclose = null;
    state.ws.close();
    state.ws = null;
  }

  const wasReconnecting = state.reconnectAttempts > 0;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/ws?matchId=${matchId}&since=${state.lastSeq}`;
  setWsBadge('', 'Connecting...');

  const ws = new WebSocket(url);
  state.ws = ws;

  ws.onopen = () => {
    state.reconnectAttempts = 0;
    setWsBadge('live', 'Live');
    if (wasReconnecting) {
      reconcileAfterReconnect(matchId);
    }
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === 'ball') {
      if (msg.match) {
        const idx = state.matches.findIndex((m) => m.id === msg.match.id);
        if (idx !== -1) {
          const simFlag = state.matches[idx].simulatorRunning;
          state.matches[idx] = { ...msg.match, simulatorRunning: simFlag };
        }
        if (msg.match.id === state.activeMatchId) {
          renderScoreboard();
        }
      }
      if (msg.seq > state.lastSeq) {
        state.balls.push(msg);
        if (state.balls.length > MAX_VISIBLE_BALLS * 2) {
          state.balls = state.balls.slice(-MAX_VISIBLE_BALLS);
          state.hasMoreBalls = true;
        }
        state.lastSeq = msg.seq;
        appendLiveBall(msg);
        const nowMs = Date.now();
        if (nowMs - state.lastScorecardRefreshMs > 2000) {
          state.lastScorecardRefreshMs = nowMs;
          loadScorecard(state.activeMatchId);
        }
      }
    } else if (msg.type === 'commentary_update' && msg.seq) {
      const target = state.balls.find((b) => b.seq === msg.seq);
      if (target && msg.commentary) {
        target.commentary = msg.commentary;
        const el = els.ballFeed.querySelector(`[data-seq="${msg.seq}"] .ball-comm`);
        if (el) el.textContent = msg.commentary;
      }
    } else if (msg.type === 'innings_summary') {
      loadSummaries(state.activeMatchId);
    } else if (msg.type === 'match_update' && msg.match) {
      const idx = state.matches.findIndex((m) => m.id === msg.match.id);
      if (idx !== -1) {
        const simFlag = state.matches[idx].simulatorRunning;
        state.matches[idx] = { ...msg.match, simulatorRunning: simFlag };
      }
      if (msg.match.id === state.activeMatchId) {
        renderScoreboard();
        loadMyPredictions();
      }
    } else if (msg.type === 'leaderboard' && msg.leaderboard) {
      renderLeaderboard(msg.leaderboard);
    } else if (msg.type === 'chat' && msg.message) {
      appendChatMessage(msg.message);
    } else if (msg.type === 'simulator') {
      const idx = state.matches.findIndex((m) => m.id === msg.matchId);
      if (idx !== -1) {
        state.matches[idx].simulatorRunning = msg.running;
      }
      renderAdminPanel();
    }
  };

  ws.onclose = () => {
    setWsBadge('error', 'Reconnecting...');
    const delay = Math.min(5000, 800 * Math.pow(1.5, state.reconnectAttempts));
    state.reconnectAttempts += 1;
    state.reconnectTimer = setTimeout(() => {
      if (state.activeMatchId === matchId) {
        connectWebSocket(matchId);
      }
    }, delay);
  };
}

async function loadMyPredictions() {
  if (!state.user || !state.activeMatchId) {
    els.myPredictions.innerHTML = '';
    return;
  }
  try {
    const data = await api(`/api/matches/${state.activeMatchId}/predictions`);
    els.myPredictions.innerHTML = '';
    for (const p of data.predictions.slice(-4).reverse()) {
      const row = document.createElement('div');
      row.className = 'pred-row';
      const label = document.createElement('span');
      label.textContent = `Inn ${p.innings} Over ${p.over}: ${p.bucket}`;
      const status = document.createElement('span');
      status.textContent = p.status === 'scored' ? `${p.points} pts (actual ${p.actualRuns})` : 'Pending';
      row.append(label, status);
      els.myPredictions.append(row);
    }
  } catch {
    // ignore
  }
}

async function selectMatch(matchId) {
  state.activeMatchId = matchId;
  state.balls = [];
  state.lastSeq = 0;
  renderScoreboard();
  renderBalls();

  try {
    const [ballsData, lbData, chatData, scData, sumData] = await Promise.all([
      api(`/api/matches/${matchId}/balls?limit=60`),
      api(`/api/matches/${matchId}/leaderboard`),
      api(`/api/matches/${matchId}/chat`),
      api(`/api/matches/${matchId}/scorecard`),
      api(`/api/matches/${matchId}/summaries`),
    ]);

    state.balls = ballsData.balls || [];
    state.hasMoreBalls = Boolean(ballsData.hasMore);
    state.lastSeq = state.balls.length > 0 ? state.balls[state.balls.length - 1].seq : 0;
    renderBalls();
    renderLeaderboard(lbData.leaderboard);
    renderScorecard(scData.scorecard);
    renderSummaries(sumData.summaries);

    els.chatMessages.innerHTML = '';
    if (!chatData.messages || chatData.messages.length === 0) {
      els.chatMessages.innerHTML = '<p class="empty-state">No chat messages yet. Say hello!</p>';
    } else {
      for (const m of chatData.messages) appendChatMessage(m);
    }

    await loadMyPredictions();
    connectWebSocket(matchId);
  } catch (err) {
    showGlobalError(err.message);
  }
}

function openAuthDialog(mode = 'login') {
  state.authMode = mode;
  els.authError.classList.add('hidden');
  const isSignup = mode === 'signup';
  els.authDialogTitle.textContent = isSignup ? 'Create Fan Account' : 'Sign in to Krikbuzz Live';
  els.signupNameField.classList.toggle('hidden', !isSignup);
  els.authName.required = isSignup;
  els.authSubmitBtn.textContent = isSignup ? 'Create Account' : 'Log In';
  els.tabLogin.classList.toggle('active', !isSignup);
  els.tabSignup.classList.toggle('active', isSignup);
  els.tabLogin.setAttribute('aria-selected', String(!isSignup));
  els.tabSignup.setAttribute('aria-selected', String(isSignup));
  els.authDialog.showModal();
}

async function performAuth(endpoint, payload) {
  els.authError.classList.add('hidden');
  const data = await api(endpoint, { method: 'POST', body: JSON.stringify(payload) });
  state.token = data.token;
  state.user = data.user;
  localStorage.setItem('krikbuzz_token', data.token);
  els.authDialog.close();
  renderAuthArea();
  renderAdminPanel();
  loadMyPredictions();
}

// Event Listeners
document.getElementById('btn-close-auth').addEventListener('click', () => els.authDialog.close());
els.tabLogin.addEventListener('click', () => openAuthDialog('login'));
els.tabSignup.addEventListener('click', () => openAuthDialog('signup'));

els.authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    if (state.authMode === 'signup') {
      await performAuth('/api/auth/signup', {
        name: els.authName.value,
        email: els.authEmail.value,
        password: els.authPassword.value,
      });
    } else {
      await performAuth('/api/auth/login', {
        email: els.authEmail.value,
        password: els.authPassword.value,
      });
    }
  } catch (err) {
    els.authError.textContent = err.message;
    els.authError.classList.remove('hidden');
  }
});

document.getElementById('btn-demo-fan').addEventListener('click', async () => {
  try {
    await performAuth('/api/auth/login', { email: 'fan@krikbuzz.live', password: 'fan123' });
  } catch (err) {
    els.authError.textContent = err.message;
    els.authError.classList.remove('hidden');
  }
});

document.getElementById('btn-demo-admin').addEventListener('click', async () => {
  try {
    await performAuth('/api/auth/login', { email: 'admin@krikbuzz.live', password: 'admin123' });
  } catch (err) {
    els.authError.textContent = err.message;
    els.authError.classList.remove('hidden');
  }
});

// Simulator controls
els.btnSimStart.addEventListener('click', async () => {
  try {
    await api(`/api/matches/${state.activeMatchId}/simulate`, {
      method: 'POST',
      body: JSON.stringify({ action: 'start', intervalMs: 2500 }),
    });
  } catch (err) {
    showGlobalError(err.message);
  }
});

els.btnSimStop.addEventListener('click', async () => {
  try {
    await api(`/api/matches/${state.activeMatchId}/simulate`, {
      method: 'POST',
      body: JSON.stringify({ action: 'stop' }),
    });
  } catch (err) {
    showGlobalError(err.message);
  }
});

els.btnSimStep.addEventListener('click', async () => {
  try {
    await api(`/api/matches/${state.activeMatchId}/simulate`, {
      method: 'POST',
      body: JSON.stringify({ action: 'step' }),
    });
  } catch (err) {
    showGlobalError(err.message);
  }
});

// Predictions
els.predictForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.user) {
    openAuthDialog('login');
    return;
  }
  const match = getActiveMatch();
  if (!match || match.predictableOver == null) return;

  const selected = els.predictForm.querySelector('input[name="bucket"]:checked');
  if (!selected) return;

  els.predictFeedback.classList.add('hidden');
  try {
    const res = await api(`/api/matches/${match.id}/predictions`, {
      method: 'POST',
      body: JSON.stringify({
        innings: match.innings,
        over: match.predictableOver,
        bucket: selected.value,
      }),
    });
    els.predictFeedback.className = 'alert alert-success';
    els.predictFeedback.textContent = `Locked ${res.prediction.bucket} for Over ${res.prediction.over}!`;
    els.predictFeedback.classList.remove('hidden');
    loadMyPredictions();
  } catch (err) {
    els.predictFeedback.className = 'alert alert-error';
    els.predictFeedback.textContent = err.message;
    els.predictFeedback.classList.remove('hidden');
  }
});

// Chat
els.chatForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.user) {
    openAuthDialog('login');
    return;
  }
  const text = els.chatInput.value.trim();
  if (!text) return;

  els.chatError.classList.add('hidden');
  try {
    await api(`/api/matches/${state.activeMatchId}/chat`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
    els.chatInput.value = '';
  } catch (err) {
    els.chatError.textContent = err.message;
    els.chatError.classList.remove('hidden');
  }
});

// Ask the Match
function renderAskAnswer(res) {
  els.askAnswer.innerHTML = '';
  const answerText = document.createElement('div');
  answerText.textContent = res.answer;

  const meta = document.createElement('div');
  meta.className = 'muted';
  meta.style.marginTop = '0.4rem';
  meta.style.fontSize = '0.76rem';
  const providerLabel = res.aiProvider || 'local-grounded';
  const parts = [`Provider: ${providerLabel}`];
  if (res.model) parts.push(`Model: ${res.model}`);
  if (res.fallback) {
    parts.push(`Fallback active${res.fallbackReason ? ` (${res.fallbackReason})` : ''}`);
  }
  meta.textContent = parts.join(' • ');

  els.askAnswer.append(answerText, meta);
}

async function submitAsk(question) {
  if (!state.activeMatchId || !question.trim()) return;
  els.askAnswer.textContent = 'Checking stored match data...';
  els.askAnswer.classList.remove('hidden');
  try {
    const res = await api(`/api/matches/${state.activeMatchId}/ask`, {
      method: 'POST',
      body: JSON.stringify({ question }),
    });
    renderAskAnswer(res);
  } catch (err) {
    els.askAnswer.textContent = err.message;
  }
}

els.askForm.addEventListener('submit', (e) => {
  e.preventDefault();
  submitAsk(els.askInput.value);
});

document.querySelectorAll('.chip-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const q = btn.dataset.question;
    els.askInput.value = q;
    submitAsk(q);
  });
});

// Mobile Tabs with keyboard ArrowLeft/ArrowRight navigation
const mobileTabs = [...document.querySelectorAll('.mobile-tab')];
function activateMobileTab(tab) {
  const target = tab.dataset.panel;
  state.mobilePanel = target;
  mobileTabs.forEach((t) => {
    const active = t.dataset.panel === target;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', String(active));
    t.setAttribute('tabindex', active ? '0' : '-1');
  });
  document.querySelectorAll('[data-panel-group]').forEach((el) => {
    el.classList.toggle('mobile-hidden', el.dataset.panelGroup !== target);
  });
}

mobileTabs.forEach((tab, idx) => {
  tab.addEventListener('click', () => activateMobileTab(tab));
  tab.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const nextIdx = e.key === 'ArrowRight' ? (idx + 1) % mobileTabs.length : (idx - 1 + mobileTabs.length) % mobileTabs.length;
      activateMobileTab(mobileTabs[nextIdx]);
      mobileTabs[nextIdx].focus();
    }
  });
});

if (mobileTabs.length > 0) {
  activateMobileTab(mobileTabs[0]);
}

if (els.btnLoadOlder) {
  els.btnLoadOlder.addEventListener('click', async () => {
    if (!state.activeMatchId || state.balls.length === 0) return;
    const oldestSeq = state.balls[0].seq;
    els.btnLoadOlder.disabled = true;
    try {
      const older = await api(`/api/matches/${state.activeMatchId}/balls?before=${oldestSeq}&limit=50`);
      if (older.balls && older.balls.length > 0) {
        state.balls = [...older.balls, ...state.balls];
        state.hasMoreBalls = Boolean(older.hasMore);
        const frag = document.createDocumentFragment();
        for (const b of [...older.balls].reverse()) {
          frag.append(createBallElement(b));
        }
        els.ballFeed.append(frag);
        els.ballCountBadge.textContent = `${state.balls.length} loaded`;
      } else {
        state.hasMoreBalls = false;
      }
      els.btnLoadOlder.classList.toggle('hidden', !state.hasMoreBalls);
    } catch (err) {
      showGlobalError(err.message);
    } finally {
      els.btnLoadOlder.disabled = false;
    }
  });
}

if (els.btnRetryInit) {
  els.btnRetryInit.addEventListener('click', () => {
    showGlobalError('');
    init();
  });
}

// Initialize
async function init() {
  if (state.token) {
    try {
      const me = await api('/api/auth/me');
      state.user = me.user;
    } catch {
      state.token = '';
      localStorage.removeItem('krikbuzz_token');
    }
  }
  renderAuthArea();

  try {
    const [aiStatus, matchesData] = await Promise.all([
      api('/api/ai/status'),
      api('/api/matches'),
    ]);
    els.aiDisclosure.textContent = aiStatus.disclosure;
    const demoAdminBtn = document.getElementById('btn-demo-admin');
    const demoFanBtn = document.getElementById('btn-demo-fan');
    const demoBox = document.querySelector('.demo-accounts');
    if (demoAdminBtn && aiStatus.demoAdminEnabled === false) {
      demoAdminBtn.classList.add('hidden');
    }
    if (demoFanBtn && aiStatus.demoFanEnabled === false) {
      demoFanBtn.classList.add('hidden');
    }
    if (demoBox && aiStatus.demoAdminEnabled === false && aiStatus.demoFanEnabled === false) {
      demoBox.classList.add('hidden');
    }
    state.matches = matchesData.matches || [];
    if (state.matches.length > 0) {
      await selectMatch(state.matches[0].id);
    } else {
      renderMatchTabs();
    }
  } catch (err) {
    showGlobalError(`Failed to initialize match centre: ${err.message}`);
  }
}

init();
