const crypto = require('node:crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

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
    createdAt: row.created_at,
  };
}

class WebSocketHub {
  constructor(db) {
    this.db = db;
    this.clientsByMatch = new Map(); // matchId -> Set<client>
    this.heartbeatInterval = setInterval(() => {
      for (const clients of this.clientsByMatch.values()) {
        for (const client of clients) {
          if (!client.alive) {
            this.removeClient(client);
            client.socket.destroy();
            continue;
          }
          client.alive = false;
          try {
            client.socket.write(encodeFrame(0x9, Buffer.alloc(0)));
          } catch {
            this.removeClient(client);
          }
        }
      }
    }, 25000);
    this.heartbeatInterval.unref();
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
    };

    // Synchronously replay all missed balls in order before registering for live fan-out
    this.replayBalls(client, since);

    if (!this.clientsByMatch.has(matchId)) {
      this.clientsByMatch.set(matchId, new Set());
    }
    this.clientsByMatch.get(matchId).add(client);

    socket.on('data', (chunk) => {
      client.buffer = Buffer.concat([client.buffer, chunk]);
      const { frames, remaining } = parseFrames(client.buffer);
      client.buffer = remaining;

      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          // Close
          try {
            socket.write(encodeFrame(0x8, Buffer.alloc(0)));
          } catch {
            // ignore
          }
          this.removeClient(client);
          socket.end();
          return;
        }
        if (frame.opcode === 0x9) {
          // Ping -> Pong
          try {
            socket.write(encodeFrame(0xa, frame.payload));
          } catch {
            this.removeClient(client);
          }
        } else if (frame.opcode === 0xa) {
          // Pong
          client.alive = true;
        } else if (frame.opcode === 0x1) {
          // Text frame: allow client to send { type: "sync", since } or { type: "ping" }
          client.alive = true;
          try {
            const msg = JSON.parse(frame.payload.toString('utf8'));
            if (msg && msg.type === 'sync' && Number.isFinite(Number(msg.since))) {
              this.replayBalls(client, Math.max(0, Math.floor(Number(msg.since))));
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

  replayBalls(client, sinceSeq) {
    const BATCH_SIZE = 200;
    let cursor = sinceSeq;
    const stmt = this.db.prepare(
      'SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'
    );
    while (!client.socket.destroyed) {
      const rows = stmt.all(client.matchId, cursor, BATCH_SIZE);
      if (rows.length === 0) break;
      for (const row of rows) {
        const ball = formatBallRow(row);
        this.sendBallToClient(client, ball);
        cursor = ball.seq;
      }
      if (rows.length < BATCH_SIZE) break;
    }
  }

  sendBallToClient(client, ball) {
    if (ball.seq <= client.lastSentSeq) return;
    client.lastSentSeq = ball.seq;
    this.sendJson(client, { type: 'ball', ...ball });
  }

  sendJson(client, obj) {
    if (client.socket.destroyed) {
      this.removeClient(client);
      return;
    }
    // Backpressure guard for slow clients (2 MB buffer cap)
    if (client.socket.writableLength > 2 * 1024 * 1024) {
      this.removeClient(client);
      client.socket.destroy();
      return;
    }
    try {
      client.socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    } catch {
      this.removeClient(client);
    }
  }

  broadcastBall(matchId, ball) {
    const clients = this.clientsByMatch.get(matchId);
    if (!clients) return;
    for (const client of clients) {
      this.sendBallToClient(client, ball);
    }
  }

  broadcastEvent(matchId, eventObj) {
    const clients = this.clientsByMatch.get(matchId);
    if (!clients) return;
    for (const client of clients) {
      this.sendJson(client, eventObj);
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
};
