const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');

const CRLF = '\r\n';
const MAX_SEEN_EVENT_IDS = 5000;

const RENEW_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
const RELEASE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

function encodeCommand(args) {
  const chunks = [Buffer.from(`*${args.length}${CRLF}`, 'utf8')];
  for (const arg of args) {
    const buf = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg), 'utf8');
    chunks.push(Buffer.from(`$${buf.length}${CRLF}`, 'utf8'));
    chunks.push(buf);
    chunks.push(Buffer.from(CRLF, 'utf8'));
  }
  return Buffer.concat(chunks);
}

class RespParser {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const values = [];
    while (true) {
      const parsed = this.parseValue(0);
      if (!parsed) break;
      values.push(parsed.value);
      this.buffer = this.buffer.subarray(parsed.offset);
    }
    return values;
  }

  reset() {
    this.buffer = Buffer.alloc(0);
  }

  findCrlf(start) {
    for (let i = start; i < this.buffer.length - 1; i++) {
      if (this.buffer[i] === 13 && this.buffer[i + 1] === 10) return i;
    }
    return -1;
  }

  parseValue(offset) {
    if (offset >= this.buffer.length) return null;
    const prefix = String.fromCharCode(this.buffer[offset]);
    const lineEnd = this.findCrlf(offset + 1);
    if (lineEnd === -1) return null;
    const line = this.buffer.subarray(offset + 1, lineEnd).toString('utf8');
    const next = lineEnd + 2;

    if (prefix === '+') {
      return { value: line, offset: next };
    }
    if (prefix === '-') {
      return { value: new Error(line), offset: next };
    }
    if (prefix === ':') {
      return { value: Number(line), offset: next };
    }
    if (prefix === '$') {
      const len = Number(line);
      if (len === -1) return { value: null, offset: next };
      const end = next + len;
      if (this.buffer.length < end + 2) return null;
      const str = this.buffer.subarray(next, end).toString('utf8');
      return { value: str, offset: end + 2 };
    }
    if (prefix === '*') {
      const count = Number(line);
      if (count === -1) return { value: null, offset: next };
      const items = [];
      let cursor = next;
      for (let i = 0; i < count; i++) {
        const item = this.parseValue(cursor);
        if (!item) return null;
        items.push(item.value);
        cursor = item.offset;
      }
      return { value: items, offset: cursor };
    }
    return { value: new Error(`Unsupported RESP prefix: ${prefix}`), offset: next };
  }
}

function parseRedisUrl(rawUrl) {
  const u = new URL(rawUrl);
  if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') {
    throw new Error(`Unsupported REDIS_URL protocol: ${u.protocol}`);
  }
  const dbPath = u.pathname && u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0;
  return {
    tls: u.protocol === 'rediss:',
    host: u.hostname || '127.0.0.1',
    port: Number(u.port) || 6379,
    username: u.username ? decodeURIComponent(u.username) : null,
    password: u.password ? decodeURIComponent(u.password) : null,
    db: Number.isFinite(dbPath) && dbPath >= 0 ? dbPath : 0,
  };
}

class RedisConnection {
  constructor(config, options = {}) {
    this.config = config;
    this.name = options.name || 'cmd';
    this.onMessage = options.onMessage || null;
    this.onReady = options.onReady || null;
    this.onClose = options.onClose || null;
    this.onError = options.onError || null;
    this.socket = null;
    this.parser = new RespParser();
    this.pending = [];
    this.connected = false;
    this.closed = false;
    this.reconnectTimer = null;
    this.backoffMs = 200;
  }

  connect() {
    if (this.closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };

      this.parser.reset();
      const socket = this.config.tls
        ? tls.connect({ host: this.config.host, port: this.config.port, servername: this.config.host })
        : net.connect({ host: this.config.host, port: this.config.port });
      this.socket = socket;
      socket.setNoDelay(true);

      socket.on('connect', async () => {
        this.backoffMs = 200;
        try {
          if (this.config.password) {
            if (this.config.username) {
              await this.command(['AUTH', this.config.username, this.config.password]);
            } else {
              await this.command(['AUTH', this.config.password]);
            }
          }
          if (this.config.db > 0) {
            await this.command(['SELECT', String(this.config.db)]);
          }
          this.connected = true;
          if (this.onReady) await this.onReady();
          finish(true);
        } catch (err) {
          if (this.onError) this.onError(err);
          socket.destroy();
          finish(false);
        }
      });

      socket.on('data', (chunk) => {
        const frames = this.parser.push(chunk);
        for (const frame of frames) {
          if (
            this.onMessage &&
            Array.isArray(frame) &&
            frame[0] === 'message' &&
            frame.length >= 3
          ) {
            this.onMessage(frame[1], frame[2]);
            continue;
          }
          const next = this.pending.shift();
          if (!next) continue;
          if (frame instanceof Error) next.reject(frame);
          else next.resolve(frame);
        }
      });

      socket.on('error', (err) => {
        if (this.onError) this.onError(err);
        finish(false);
      });

      socket.on('close', () => {
        const wasConnected = this.connected;
        this.connected = false;
        this.rejectAllPending(new Error('Redis connection closed'));
        if (wasConnected && this.onClose) this.onClose();
        finish(false);
        if (!this.closed) {
          const delay = Math.min(5000, this.backoffMs);
          this.backoffMs = Math.min(5000, this.backoffMs * 2);
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
          }, delay);
          this.reconnectTimer.unref();
        }
      });
    });
  }

  rejectAllPending(err) {
    while (this.pending.length > 0) {
      const item = this.pending.shift();
      item.reject(err);
    }
  }

  command(args, timeoutMs = 4000) {
    if (this.closed || !this.socket || this.socket.destroyed) {
      return Promise.reject(new Error('Redis socket unavailable'));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.pending.indexOf(entry);
        if (idx !== -1) this.pending.splice(idx, 1);
        reject(new Error(`Redis command timed out: ${args[0]}`));
      }, timeoutMs);
      timer.unref();
      this.pending.push(entry);
      try {
        this.socket.write(encodeCommand(args));
      } catch (err) {
        clearTimeout(timer);
        const idx = this.pending.indexOf(entry);
        if (idx !== -1) this.pending.splice(idx, 1);
        reject(err);
      }
    });
  }

  close() {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connected = false;
    this.rejectAllPending(new Error('Redis connection closed'));
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

class RedisPubSubBus {
  constructor(redisUrl, options = {}) {
    this.config = parseRedisUrl(redisUrl);
    this.instanceId = options.instanceId || crypto.randomUUID();
    this.channel = options.channel || process.env.REDIS_CHANNEL || 'krikbuzz:events';
    this.leaderKey = options.leaderKey || process.env.REDIS_LEADER_KEY || 'krikbuzz:simulator:leader';
    this.leaderTtlMs = Number(options.leaderTtlMs || process.env.REDIS_LEADER_TTL_MS) || 10_000;
    this.onRemoteEvent = options.onRemoteEvent || null;
    this.onStatusChange = options.onStatusChange || null;

    this.eventSeq = 0;
    this.seenOrder = [];
    this.seenSet = new Set();
    this.lastBallSeqByMatch = new Map();
    this.isLeader = false;
    this.leaderTimer = null;
    this.onBecomeLeader = null;
    this.onLoseLeader = null;

    this.stats = {
      published: 0,
      received: 0,
      deduplicated: 0,
      droppedStale: 0,
      errors: 0,
      lastError: null,
    };

    const handleErr = (err) => {
      this.stats.errors += 1;
      this.stats.lastError = String(err?.message || err).slice(0, 140);
    };

    this.pub = new RedisConnection(this.config, {
      name: 'pub',
      onError: handleErr,
      onClose: () => {
        if (this.isLeader) {
          this.isLeader = false;
          if (this.onLoseLeader) this.onLoseLeader();
        }
        if (this.onStatusChange) this.onStatusChange(this.getStatus());
      },
    });

    this.sub = new RedisConnection(this.config, {
      name: 'sub',
      onError: handleErr,
      onMessage: (ch, raw) => this.handleIncoming(ch, raw),
      onReady: async () => {
        await this.sub.command(['SUBSCRIBE', this.channel]);
        if (this.onStatusChange) this.onStatusChange(this.getStatus());
      },
      onClose: () => {
        if (this.onStatusChange) this.onStatusChange(this.getStatus());
      },
    });
  }

  async start() {
    const [pubOk, subOk] = await Promise.all([this.pub.connect(), this.sub.connect()]);
    return Boolean(pubOk && subOk);
  }

  rememberEventId(id) {
    if (!id) return true;
    if (this.seenSet.has(id)) return false;
    this.seenSet.add(id);
    this.seenOrder.push(id);
    while (this.seenOrder.length > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenOrder.shift();
      this.seenSet.delete(oldest);
    }
    return true;
  }

  handleIncoming(channel, raw) {
    if (channel !== this.channel) return;
    let env;
    try {
      env = JSON.parse(raw);
    } catch {
      return;
    }
    if (!env || typeof env !== 'object') return;
    // Skip echoes from this exact instance (already delivered locally)
    if (env.instanceId === this.instanceId) return;
    if (!this.rememberEventId(env.eventId)) {
      this.stats.deduplicated += 1;
      return;
    }
    if (env.kind === 'ball' && Number.isFinite(Number(env.seq))) {
      const seq = Number(env.seq);
      const prev = this.lastBallSeqByMatch.get(env.matchId) || 0;
      if (seq <= prev) {
        this.stats.droppedStale += 1;
        return;
      }
      this.lastBallSeqByMatch.set(env.matchId, seq);
    }
    this.stats.received += 1;
    if (this.onRemoteEvent) {
      this.onRemoteEvent(env.matchId, env.kind, env.payload);
    }
  }

  publish(matchId, kind, payload) {
    if (!this.pub.connected) return false;
    const seq = kind === 'ball' && payload ? Number(payload.seq || 0) : 0;
    const envelope = JSON.stringify({
      instanceId: this.instanceId,
      eventId: `${this.instanceId}:${++this.eventSeq}`,
      matchId,
      kind,
      seq,
      payload,
      publishedAt: Date.now(),
    });
    this.pub
      .command(['PUBLISH', this.channel, envelope])
      .then(() => {
        this.stats.published += 1;
      })
      .catch((err) => {
        this.stats.errors += 1;
        this.stats.lastError = String(err?.message || err).slice(0, 140);
      });
    return true;
  }

  async tryAcquireOrRenewLeader() {
    if (!this.pub.connected) return false;
    try {
      if (!this.isLeader) {
        const res = await this.pub.command([
          'SET',
          this.leaderKey,
          this.instanceId,
          'NX',
          'PX',
          String(this.leaderTtlMs),
        ]);
        const acquired = res === 'OK';
        if (acquired) {
          this.isLeader = true;
          if (this.onBecomeLeader) this.onBecomeLeader();
        }
        return acquired;
      }
      const renewed = await this.pub.command([
        'EVAL',
        RENEW_LOCK_LUA,
        '1',
        this.leaderKey,
        this.instanceId,
        String(this.leaderTtlMs),
      ]);
      if (Number(renewed) === 1) {
        return true;
      }
      this.isLeader = false;
      if (this.onLoseLeader) this.onLoseLeader();
      return false;
    } catch {
      if (this.isLeader) {
        this.isLeader = false;
        if (this.onLoseLeader) this.onLoseLeader();
      }
      return false;
    }
  }

  async releaseLeader() {
    if (!this.isLeader) return;
    this.isLeader = false;
    if (this.pub.connected) {
      try {
        await this.pub.command(['EVAL', RELEASE_LOCK_LUA, '1', this.leaderKey, this.instanceId]);
      } catch {
        // TTL will expire lock cleanly
      }
    }
    if (this.onLoseLeader) this.onLoseLeader();
  }

  startLeaderLoop(onBecomeLeader, onLoseLeader, intervalMs = 2500) {
    this.onBecomeLeader = onBecomeLeader;
    this.onLoseLeader = onLoseLeader;
    if (this.leaderTimer) clearInterval(this.leaderTimer);
    this.tryAcquireOrRenewLeader().catch(() => {});
    this.leaderTimer = setInterval(() => {
      this.tryAcquireOrRenewLeader().catch(() => {});
    }, intervalMs);
    this.leaderTimer.unref();
  }

  getStatus() {
    return {
      enabled: true,
      mode: 'redis-pubsub',
      instanceId: this.instanceId,
      channel: this.channel,
      connected: Boolean(this.pub.connected && this.sub.connected),
      pubConnected: Boolean(this.pub.connected),
      subConnected: Boolean(this.sub.connected),
      isLeader: Boolean(this.isLeader),
      ...this.stats,
    };
  }

  async close() {
    if (this.leaderTimer) {
      clearInterval(this.leaderTimer);
      this.leaderTimer = null;
    }
    await this.releaseLeader();
    this.pub.close();
    this.sub.close();
  }
}

module.exports = {
  encodeCommand,
  RespParser,
  parseRedisUrl,
  RedisPubSubBus,
};
