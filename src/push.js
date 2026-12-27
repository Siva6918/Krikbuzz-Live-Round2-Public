const crypto = require('node:crypto');

const ALLOWED_TOPICS = ['wicket', 'milestone', 'innings_end', 'result', 'tight_finish'];
const DEFAULT_TOPICS = ['wicket', 'innings_end', 'result'];
const MAX_PUSHES_PER_HOUR = 6;
const COALESCE_WINDOW_MS = 20_000;
const ALLOWED_PUSH_HOSTS = [
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'web.push.apple.com',
  'notify.windows.com',
];
const MAX_SUB_ENDPOINT_LEN = 2048;
const MAX_KEY_LEN = 256;
const PUSH_FETCH_TIMEOUT_MS = 8000;

function isAllowedPushEndpoint(rawEndpoint) {
  let parsed;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (ALLOWED_PUSH_HOSTS.includes(host)) return true;
  if (host.endsWith('.push.apple.com') || host.endsWith('.notify.windows.com') || host.endsWith('.googleapis.com')) {
    return true;
  }
  return false;
}

function b64url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function fromB64url(str) {
  const padded = String(str).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str).length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

function getVapidConfig(overrides = {}) {
  const publicKey = overrides.publicKey ?? process.env.VAPID_PUBLIC_KEY ?? '';
  const privateKey = overrides.privateKey ?? process.env.VAPID_PRIVATE_KEY ?? '';
  const subject = overrides.subject ?? process.env.VAPID_SUBJECT ?? 'mailto:admin@krikbuzz.live';
  return {
    publicKey,
    privateKey,
    subject,
    enabled: Boolean(publicKey && privateKey),
  };
}

function signVapidJwt(audience, subject, publicKeyB64, privateKeyB64) {
  const pubRaw = fromB64url(publicKeyB64);
  const privRaw = fromB64url(privateKeyB64);
  if (pubRaw.length !== 65 || privRaw.length !== 32) {
    throw new Error('Invalid VAPID key length');
  }
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: b64url(pubRaw.subarray(1, 33)),
    y: b64url(pubRaw.subarray(33, 65)),
    d: b64url(privRaw),
  };
  const keyObj = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64url(JSON.stringify({ aud: audience, exp: now + 12 * 3600, sub: subject }));
  const signingInput = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), { key: keyObj, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${b64url(sig)}`;
}

// RFC 8291 aes128gcm content encryption for Web Push
function encryptWebPushPayload(plaintext, p256dhB64, authB64) {
  const uaPublic = fromB64url(p256dhB64);
  const authSecret = fromB64url(authB64);
  const salt = crypto.randomBytes(16);

  const asEcdh = crypto.createECDH('prime256v1');
  asEcdh.generateKeys();
  const asPublic = asEcdh.getPublicKey();
  const sharedSecret = asEcdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  const paddedPlaintext = Buffer.concat([Buffer.from(plaintext, 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(paddedPlaintext), cipher.final(), cipher.getAuthTag()]);

  const rsBuf = Buffer.alloc(4);
  rsBuf.writeUInt32BE(4096, 0);
  const idLenBuf = Buffer.from([asPublic.length]);
  return Buffer.concat([salt, rsBuf, idLenBuf, asPublic, encrypted]);
}

function sanitizeTopics(topics) {
  if (!Array.isArray(topics)) return [...DEFAULT_TOPICS];
  const filtered = topics.filter((t) => ALLOWED_TOPICS.includes(t));
  return filtered.length > 0 ? [...new Set(filtered)] : [];
}

class PushManager {
  constructor(db, options = {}) {
    this.db = db;
    this.options = options;
    this.coalesceMs = options.coalesceMs ?? COALESCE_WINDOW_MS;
    this.maxPerHour = options.maxPerHour ?? MAX_PUSHES_PER_HOUR;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.pendingByMatch = new Map(); // matchId -> { events: [], timer }
    this.hourlySentByEndpoint = new Map(); // endpoint -> number[]
  }

  getPublicConfig() {
    const cfg = getVapidConfig(this.options.vapid);
    return { publicKey: cfg.publicKey || null, enabled: cfg.enabled };
  }

  subscribe(subscription, topics) {
    if (!subscription || typeof subscription.endpoint !== 'string' || subscription.endpoint.length > MAX_SUB_ENDPOINT_LEN) {
      const err = new Error('Valid push subscription endpoint is required');
      err.statusCode = 400;
      throw err;
    }
    const allowInsecure = Boolean(this.options.allowInsecureEndpoints);
    if (!allowInsecure && !isAllowedPushEndpoint(subscription.endpoint)) {
      const err = new Error('Push endpoint must use HTTPS on an allowed push-service host');
      err.statusCode = 400;
      throw err;
    }
    const keys = subscription.keys || {};
    if (
      typeof keys.p256dh !== 'string' ||
      typeof keys.auth !== 'string' ||
      keys.p256dh.length > MAX_KEY_LEN ||
      keys.auth.length > MAX_KEY_LEN
    ) {
      const err = new Error('Push subscription keys (p256dh, auth) are required');
      err.statusCode = 400;
      throw err;
    }
    const cleanTopics = sanitizeTopics(topics);
    this.db
      .prepare(`
        INSERT INTO push_subscriptions (endpoint, keys, topics)
        VALUES (?, ?, ?)
        ON CONFLICT(endpoint) DO UPDATE SET keys = excluded.keys, topics = excluded.topics
      `)
      .run(subscription.endpoint, JSON.stringify({ p256dh: keys.p256dh, auth: keys.auth }), JSON.stringify(cleanTopics));
    return { subscribed: true, topics: cleanTopics };
  }

  unsubscribe(endpoint) {
    if (!endpoint || typeof endpoint !== 'string') {
      const err = new Error('endpoint is required');
      err.statusCode = 400;
      throw err;
    }
    const res = this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
    return { unsubscribed: res.changes > 0 };
  }

  queueEvent(matchId, event) {
    if (!event || !ALLOWED_TOPICS.includes(event.topic)) return;
    let bucket = this.pendingByMatch.get(matchId);
    if (!bucket) {
      bucket = { events: [], timer: null };
      this.pendingByMatch.set(matchId, bucket);
    }
    bucket.events.push(event);
    if (!bucket.timer) {
      bucket.timer = setTimeout(() => {
        this.flushMatch(matchId).catch(() => {});
      }, this.coalesceMs);
      bucket.timer.unref();
    }
  }

  canSendToEndpoint(endpoint) {
    const now = Date.now();
    const list = (this.hourlySentByEndpoint.get(endpoint) || []).filter((ts) => now - ts < 3_600_000);
    this.hourlySentByEndpoint.set(endpoint, list);
    return list.length < this.maxPerHour;
  }

  recordSent(endpoint) {
    const now = Date.now();
    const list = (this.hourlySentByEndpoint.get(endpoint) || []).filter((ts) => now - ts < 3_600_000);
    list.push(now);
    this.hourlySentByEndpoint.set(endpoint, list);
    try {
      this.db.prepare("UPDATE push_subscriptions SET last_sent_at = datetime('now') WHERE endpoint = ?").run(endpoint);
    } catch {
      // ignore if DB closed
    }
  }

  async flushMatch(matchId) {
    const bucket = this.pendingByMatch.get(matchId);
    if (!bucket) return { sent: 0 };
    if (bucket.timer) clearTimeout(bucket.timer);
    const events = bucket.events;
    this.pendingByMatch.delete(matchId);
    if (events.length === 0) return { sent: 0 };

    const cfg = getVapidConfig(this.options.vapid);
    if (!cfg.enabled || typeof this.fetchImpl !== 'function') {
      return { sent: 0, skipped: 'vapid_not_configured' };
    }

    let subs = [];
    try {
      subs = this.db.prepare('SELECT endpoint, keys, topics FROM push_subscriptions').all();
    } catch {
      return { sent: 0 };
    }

    let sent = 0;
    for (const sub of subs) {
      let subTopics = DEFAULT_TOPICS;
      let keys = {};
      try {
        subTopics = JSON.parse(sub.topics);
        keys = JSON.parse(sub.keys);
      } catch {
        continue;
      }

      const matching = events.filter((e) => subTopics.includes(e.topic));
      if (matching.length === 0) continue;
      if (!this.canSendToEndpoint(sub.endpoint)) continue;

      const title = matching.length === 1 ? matching[0].title : `Krikbuzz Live: ${matching.length} match updates`;
      const body = matching.map((e) => e.body).join(' • ').slice(0, 220);
      const payloadJson = JSON.stringify({
        title,
        body,
        url: '/?tab=live',
        tag: `match-${matchId}`,
      });

      try {
        const endpointUrl = new URL(sub.endpoint);
        const audience = `${endpointUrl.protocol}//${endpointUrl.host}`;
        const jwt = signVapidJwt(audience, cfg.subject, cfg.publicKey, cfg.privateKey);
        const encrypted = encryptWebPushPayload(payloadJson, keys.p256dh, keys.auth);

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), PUSH_FETCH_TIMEOUT_MS);
        let res;
        try {
          res = await this.fetchImpl(sub.endpoint, {
            method: 'POST',
            headers: {
              TTL: '120',
              'Content-Type': 'application/octet-stream',
              'Content-Encoding': 'aes128gcm',
              Authorization: `vapid t=${jwt}, k=${cfg.publicKey}`,
            },
            body: encrypted,
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timeout);
        }

        if (res.status === 404 || res.status === 410) {
          this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(sub.endpoint);
        } else if (res.ok || res.status === 201) {
          this.recordSent(sub.endpoint);
          sent += 1;
        }
      } catch {
        // Ignore transient push network failures
      }
    }
    return { sent };
  }

  closeAll() {
    for (const bucket of this.pendingByMatch.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.pendingByMatch.clear();
  }
}

module.exports = {
  ALLOWED_TOPICS,
  DEFAULT_TOPICS,
  ALLOWED_PUSH_HOSTS,
  isAllowedPushEndpoint,
  PushManager,
  getVapidConfig,
};
