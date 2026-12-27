const crypto = require('node:crypto');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const REPLAY_BATCH_SIZE = 150;
const MAX_REPLAY_BALLS = Number(process.env.WS_MAX_REPLAY_BALLS) > 0
  ? Math.floor(Number(process.env.WS_MAX_REPLAY_BALLS))
  : Infinity; // Uncapped mandatory contract by default; set WS_MAX_REPLAY_BALLS only to opt in
const SLOW_CLIENT_BUFFER_CAP = 16 * 1024 * 1024; // 16 MB for >30k replays
const MAX_PENDING_QUEUE = 20_000;

function encodeFrame(opcode, dataBuffer) {
  const payload = Buffer.isBuffer(dataBuffer) ? dataBuffer : Buffer.from(String(dataBuffer), 'utf8');
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

function encodeJsonFrame(obj) {
  return encodeFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
}

function parseFrames(buffer) {
  const frames = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const firstByte = buffer[offset];
    const secondByte = buffer[offset + 1];
    const opcode = firstByte & 0x0f;
    const masked = (secondByte & 0x80) !== 0;
    let payloadLen = secondByte & 0x7f;
    let cursor = offset + 2;

    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(cursor);
      payloadLen = Number(bigLen);
      cursor += 8;
    }

    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;

    let maskKey = null;
    if (masked) {
      maskKey = buffer.subarray(cursor, cursor + 4);
      cursor += 4;
    }

    const payload = Buffer.allocUnsafe(payloadLen);
    buffer.copy(payload, 0, cursor, cursor + payloadLen);

    if (masked && maskKey) {
      for (let i = 0; i < payloadLen; i++) {
        payload[i] ^= maskKey[i % 4];
      }
    }

    frames.push({ opcode, payload });
    offset = cursor + payloadLen;
  }

  return { frames, remaining: buffer.subarray(offset) };
}

function formatBallRow(row) {
  let commentaryLines = null;
  if (row.commentary_lines) {
    try {
      commentaryLines = JSON.parse(row.commentary_lines);
    } catch {
      commentaryLines = null;
    }
  }
  return {
    id: row.id,
    matchId: row.match_id,
    cycle: row.cycle || 1,
    seq: row.seq,
    innings: row.innings,
    over: row.over_num,
    ballInOver: row.ball_in_over,
    batsman: row.batsman,
    nonStriker: row.non_striker || null,
    bowler: row.bowler,
    fielder: row.fielder || null,
    runs: row.runs,
    batsmanRuns: row.batsman_runs,
    extras: row.extras,
    extraType: row.extra_type,
    isLegal: Boolean(row.is_legal),
    isWicket: Boolean(row.is_wicket),
    wicketType: row.wicket_type,
    dismissedBatsman: row.dismissed_batsman,
    shotDirection: row.shot_direction || null,
    deliveryLine: row.delivery_line || null,
    deliveryLength: row.delivery_length || null,
    isFreeHit: Boolean(row.is_free_hit),
    commentary: row.commentary,
    commentaryLines: commentaryLines || [row.commentary],
    overSummary: row.over_summary || null,
    commentarySource: row.commentary_source || 'bank',
    createdAt: row.created_at,
  };
}

function waitForDrain(socket) {
  return new Promise((resolve) => {
    if (socket.destroyed || !socket.writable) {
      resolve(false);
      return;
    }
    const cleanup = () => {
      socket.removeListener('drain', onDrain);
      socket.removeListener('close', onDone);
      socket.removeListener('error', onDone);
    };
    const onDrain = () => {
      cleanup();
      resolve(!socket.destroyed && socket.writable);
    };
    const onDone = () => {
      cleanup();
      resolve(false);
    };
    socket.once('drain', onDrain);
    socket.once('close', onDone);
    socket.once('error', onDone);
  });
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

class WebSocketHub {
  constructor(db, options = {}) {
    this.db = db;
    this.maxReplayBalls =
      options.maxReplayBalls !== undefined && Number(options.maxReplayBalls) > 0
        ? Math.floor(Number(options.maxReplayBalls))
        : MAX_REPLAY_BALLS;
    this.replayBatchSize = Math.max(10, Math.min(200, Number(options.replayBatchSize) || REPLAY_BATCH_SIZE));
    this.clientsByMatch = new Map(); // matchId -> Set<client>

    // Prepared statements reused across async replay steps
    this.replayStmt = this.db.prepare(
      'SELECT * FROM balls WHERE match_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?'
    );
    this.headSeqStmt = this.db.prepare(
      'SELECT COALESCE(MAX(seq), 0) AS headSeq FROM balls WHERE match_id = ?'
    );

    // Track event-loop delay, serialization time, and socket backpressure metrics
    this.metrics = { lastSerializeMs: 0, maxSerializeMs: 0, maxWritableLength: 0, broadcasts: 0 };
    this.eld = monitorEventLoopDelay({ resolution: 20 });
    this.eld.enable();
    this.eldLogInterval = setInterval(() => {
      try {
        const p99Ms = Number((this.eld.percentile(99) / 1e6).toFixed(2));
        const maxMs = Number((this.eld.max / 1e6).toFixed(2));
        if (process.env.NODE_ENV !== 'test') {
          let totalClients = 0;
          for (const set of this.clientsByMatch.values()) totalClients += set.size;
          console.log(`[ws] event-loop delay p99=${p99Ms}ms max=${maxMs}ms clients=${totalClients}`);
        }
        this.eld.reset();
      } catch {
        // ignore telemetry errors
      }
    }, 60_000);
    this.eldLogInterval.unref();

    this.heartbeatInterval = setInterval(() => {
      const pingFrame = encodeFrame(0x9, Buffer.alloc(0));
      for (const clients of this.clientsByMatch.values()) {
        for (const client of clients) {
          if (!client.alive) {
            this.closeClientGracefully(client, 'heartbeat_timeout');
            continue;
          }
          client.alive = false;
          this.writeFrame(client, pingFrame);
        }
      }
    }, 25_000);
    this.heartbeatInterval.unref();
  }

  getEventLoopStats() {
    return {
      p99Ms: Number((this.eld.percentile(99) / 1e6).toFixed(2)),
      maxMs: Number((this.eld.max / 1e6).toFixed(2)),
      meanMs: Number((this.eld.mean / 1e6).toFixed(2)),
      lastSerializeMs: this.metrics.lastSerializeMs,
      maxSerializeMs: this.metrics.maxSerializeMs,
      maxWritableLength: this.metrics.maxWritableLength,
      broadcasts: this.metrics.broadcasts,
    };
  }

  getHeadSeq(matchId) {
    try {
      const row = this.db.prepare('SELECT last_seq FROM match_sequences WHERE match_id = ?').get(matchId);
      if (row && Number.isFinite(row.last_seq)) return row.last_seq;
    } catch {
      // fall through to balls query if table unavailable in legacy mock
    }
    const ballRow = this.headSeqStmt.get(matchId);
    return ballRow ? ballRow.headSeq : 0;
  }

  closeClientGracefully(client, reason = '') {
    this.removeClient(client);
    if (client.socket.destroyed) return;
    try {
      const payload = reason ? Buffer.from(reason.slice(0, 80), 'utf8') : Buffer.alloc(0);
      if (client.socket.writable && client.socket.writableLength < SLOW_CLIENT_BUFFER_CAP * 2) {
        const closePayload = Buffer.concat([Buffer.from([0x03, 0xe8]), payload]); // 1000 Normal/Policy
        client.socket.end(encodeFrame(0x8, closePayload));
        setTimeout(() => {
          if (!client.socket.destroyed) client.socket.destroy();
        }, 500).unref();
      } else {
        client.socket.destroy();
      }
    } catch {
      client.socket.destroy();
    }
  }

  writeFrame(client, frame) {
    if (client.socket.destroyed || !client.socket.writable) {
      this.removeClient(client);
      return false;
    }
    if (client.socket.writableLength > this.metrics.maxWritableLength) {
      this.metrics.maxWritableLength = client.socket.writableLength;
    }
    if (client.socket.writableLength > SLOW_CLIENT_BUFFER_CAP) {
      this.closeClientGracefully(client, 'slow_client');
      return false;
    }
    try {
      return client.socket.write(frame);
    } catch {
      this.removeClient(client);
      return false;
    }
  }

  handleUpgrade(req, socket) {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const rawMatchId = url.searchParams.get('matchId');
    if (!rawMatchId || !/^[a-zA-Z0-9_-]+$/.test(rawMatchId)) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const matchExists = /^\d+$/.test(rawMatchId)
      ? this.db.prepare('SELECT id FROM matches WHERE id = ?').get(Number(rawMatchId))
      : this.db.prepare('SELECT id FROM matches WHERE slug = ?').get(rawMatchId);
    if (!matchExists) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const matchId = matchExists.id;

    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    // Disable Nagle's algorithm for low-latency live ball delivery
    if (typeof socket.setNoDelay === 'function') {
      socket.setNoDelay(true);
    }
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n')
    );

    const sinceParam = Number(url.searchParams.get('since'));
    const since = Number.isFinite(sinceParam) && sinceParam >= 0 ? Math.floor(sinceParam) : 0;

    const client = {
      socket,
      matchId,
      lastSentSeq: since,
      alive: true,
      buffer: Buffer.alloc(0),
      state: 'replaying', // 'replaying' -> 'live'
      pendingQueue: [],
      replayGen: 0,
    };

    // Register BEFORE async replay starts so live broadcasts arriving during replay
    // are safely buffered in client.pendingQueue (never dropped or reordered).
    if (!this.clientsByMatch.has(matchId)) {
      this.clientsByMatch.set(matchId, new Set());
    }
    this.clientsByMatch.get(matchId).add(client);

    this.replayBallsAsync(client, since);

    socket.on('data', (chunk) => {
      client.buffer = Buffer.concat([client.buffer, chunk]);
      const { frames, remaining } = parseFrames(client.buffer);
      client.buffer = remaining;

      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          this.closeClientGracefully(client, '');
          return;
        }
        if (frame.opcode === 0x9) {
          this.writeFrame(client, encodeFrame(0xa, frame.payload));
        } else if (frame.opcode === 0xa) {
          client.alive = true;
        } else if (frame.opcode === 0x1) {
          client.alive = true;
          try {
            const msg = JSON.parse(frame.payload.toString('utf8'));
            if (msg && msg.type === 'sync' && Number.isFinite(Number(msg.since))) {
              const targetSince = Math.max(0, Math.floor(Number(msg.since)));
              client.lastSentSeq = targetSince;
              this.replayBallsAsync(client, targetSince);
            }
          } catch {
            // ignore malformed client JSON
          }
        }
      }
    });

    socket.on('close', () => this.removeClient(client));
    socket.on('error', () => this.removeClient(client));
  }

  async replayBallsAsync(client, sinceSeq) {
    const gen = ++client.replayGen;
    client.state = 'replaying';
    let cursor = sinceSeq;
    let replayedCount = 0;

    // Capture high-water seq H at replay start; stream strictly (sinceSeq, H]
    let highWater = cursor;
    try {
      highWater = this.getHeadSeq(client.matchId);
    } catch {
      this.removeClient(client);
      return;
    }

    try {
      while (!client.socket.destroyed && client.replayGen === gen && cursor < highWater) {
        const remainingCap = Number.isFinite(this.maxReplayBalls)
          ? this.maxReplayBalls - replayedCount
          : this.replayBatchSize;
        if (remainingCap <= 0) break;

        const batchLimit = Math.min(this.replayBatchSize, remainingCap);
        let rows;
        try {
          rows = this.replayStmt.all(client.matchId, cursor, highWater, batchLimit);
        } catch {
          this.removeClient(client);
          return;
        }
        if (rows.length === 0) break;

        for (const row of rows) {
          if (client.socket.destroyed || client.replayGen !== gen) return;
          const ball = formatBallRow(row);
          if (ball.seq <= client.lastSentSeq) {
            cursor = Math.max(cursor, ball.seq);
            continue;
          }
          const frame = encodeJsonFrame({ type: 'ball', ...ball, sentAt: Date.now() });
          const ok = this.writeFrame(client, frame);
          client.lastSentSeq = ball.seq;
          cursor = ball.seq;
          replayedCount += 1;
          if (!ok) {
            if (client.socket.destroyed) return;
            const drained = await waitForDrain(client.socket);
            if (!drained || client.replayGen !== gen) return;
          }
        }

        if (rows.length < batchLimit) break;
        await yieldEventLoop();
      }

      if (client.socket.destroyed || client.replayGen !== gen) return;

      // Only emit replay_limited if an explicit finite WS_MAX_REPLAY_BALLS cap was configured
      if (Number.isFinite(this.maxReplayBalls) && replayedCount >= this.maxReplayBalls && cursor < highWater) {
        const limitedFrame = encodeJsonFrame({
          type: 'replay_limited',
          nextSince: cursor,
          headSeq: highWater,
          replayed: replayedCount,
        });
        const ok = this.writeFrame(client, limitedFrame);
        if (!ok && !client.socket.destroyed) {
          const drained = await waitForDrain(client.socket);
          if (!drained || client.replayGen !== gen) return;
        }
      }

      // Drain buffered live events in strictly ascending contiguous seq order, skipping duplicates
      while (client.pendingQueue.length > 0 && !client.socket.destroyed && client.replayGen === gen) {
        // Sort ball entries by seq while preserving relative order for non-ball events
        const batch = client.pendingQueue.splice(0, client.pendingQueue.length);
        const balls = batch.filter((e) => e.type === 'ball').sort((a, b) => a.seq - b.seq);
        const events = batch.filter((e) => e.type !== 'ball');
        const ordered = [...balls, ...events];

        for (const entry of ordered) {
          if (client.socket.destroyed || client.replayGen !== gen) return;
          if (entry.type === 'ball') {
            if (entry.seq <= client.lastSentSeq) continue;
            // Fill any unexpected gap between replay high-water and buffered live ball from SQLite
            if (Number.isFinite(this.maxReplayBalls) === false && entry.seq > client.lastSentSeq + 1) {
              let gapRows = [];
              try {
                gapRows = this.replayStmt.all(client.matchId, client.lastSentSeq, entry.seq - 1, entry.seq - client.lastSentSeq);
              } catch {
                // ignore if DB closed
              }
              for (const gRow of gapRows) {
                const gBall = formatBallRow(gRow);
                if (gBall.seq <= client.lastSentSeq) continue;
                const gFrame = encodeJsonFrame({ type: 'ball', ...gBall, sentAt: Date.now() });
                const gOk = this.writeFrame(client, gFrame);
                client.lastSentSeq = gBall.seq;
                if (!gOk && !client.socket.destroyed) {
                  const drained = await waitForDrain(client.socket);
                  if (!drained || client.replayGen !== gen) return;
                }
              }
            }
            client.lastSentSeq = entry.seq;
          }
          const ok = this.writeFrame(client, entry.frame);
          if (!ok && !client.socket.destroyed) {
            const drained = await waitForDrain(client.socket);
            if (!drained || client.replayGen !== gen) return;
          }
        }
      }

      if (client.replayGen === gen && !client.socket.destroyed) {
        client.state = 'live';
      }
    } catch {
      this.removeClient(client);
    }
  }

  enqueueOrSend(client, entry) {
    if (client.socket.destroyed) {
      this.removeClient(client);
      return;
    }
    if (client.state === 'replaying') {
      if (client.pendingQueue.length >= MAX_PENDING_QUEUE) {
        this.closeClientGracefully(client, 'pending_queue_overflow');
        return;
      }
      client.pendingQueue.push(entry);
      return;
    }
    if (entry.type === 'ball') {
      if (entry.seq <= client.lastSentSeq) return;
      client.lastSentSeq = entry.seq;
    }
    this.writeFrame(client, entry.frame);
  }

  attachBus(bus) {
    this.bus = bus || null;
  }

  broadcastBallLocal(matchId, ball) {
    const clients = this.clientsByMatch.get(matchId);
    if (!clients || clients.size === 0) return;
    // Serialize and encode ONCE per ball, sharing the same Buffer across all clients
    const t0 = performance.now();
    const frame = encodeJsonFrame({
      type: 'ball',
      ...ball,
      sentAt: ball.sentAt || Date.now(),
    });
    const serMs = Number((performance.now() - t0).toFixed(3));
    this.metrics.lastSerializeMs = serMs;
    if (serMs > this.metrics.maxSerializeMs) this.metrics.maxSerializeMs = serMs;
    this.metrics.broadcasts += 1;
    const entry = { type: 'ball', seq: ball.seq, frame };
    for (const client of clients) {
      this.enqueueOrSend(client, entry);
    }
  }

  broadcastEventLocal(matchId, eventObj) {
    const clients = this.clientsByMatch.get(matchId);
    if (!clients || clients.size === 0) return;
    // Serialize and encode ONCE per event, sharing the same Buffer across all clients
    const frame = encodeJsonFrame(eventObj);
    const entry = { type: 'event', seq: 0, frame };
    for (const client of clients) {
      this.enqueueOrSend(client, entry);
    }
  }

  broadcastBall(matchId, ball) {
    const payload = { ...ball, sentAt: ball.sentAt || Date.now() };
    this.broadcastBallLocal(matchId, payload);
    if (this.bus) {
      this.bus.publish(matchId, 'ball', payload);
    }
  }

  broadcastEvent(matchId, eventObj) {
    this.broadcastEventLocal(matchId, eventObj);
    if (this.bus) {
      this.bus.publish(matchId, 'event', eventObj);
    }
  }

  removeClient(client) {
    const clients = this.clientsByMatch.get(client.matchId);
    if (clients) {
      clients.delete(client);
      if (clients.size === 0) {
        this.clientsByMatch.delete(client.matchId);
      }
    }
  }

  closeAll() {
    clearInterval(this.heartbeatInterval);
    clearInterval(this.eldLogInterval);
    try {
      this.eld.disable();
    } catch {
      // ignore
    }
    for (const clients of this.clientsByMatch.values()) {
      for (const client of clients) {
        try {
          client.socket.destroy();
        } catch {
          // ignore
        }
      }
    }
    this.clientsByMatch.clear();
  }
}

module.exports = {
  WebSocketHub,
  formatBallRow,
  encodeFrame,
  encodeJsonFrame,
  parseFrames,
  MAX_REPLAY_BALLS,
};
