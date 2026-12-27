const http = require('node:http');
const path = require('node:path');
const { initDb } = require('./src/db');
const { WebSocketHub } = require('./src/ws');
const { PushManager } = require('./src/push');
const { RedisPubSubBus } = require('./src/redisPubSub');
const { resolveMatch, syncScheduleAndFastForward, SimulatorManager } = require('./src/matchEngine');
const { createRouter } = require('./src/router');

function createApp(options = {}) {
  const db = initDb(options.dbPath);
  const wsHub = new WebSocketHub(db);
  const pushManager = new PushManager(db, options.pushOptions || {});
  const aiOptions = options.aiOptions || {};
  const simulator = new SimulatorManager(db, wsHub, aiOptions, pushManager);
  const publicDir = options.publicDir || path.join(__dirname, 'public');

  const redisUrl = options.redisUrl ?? process.env.REDIS_URL ?? '';
  let redisBus = null;
  if (redisUrl) {
    redisBus = new RedisPubSubBus(redisUrl, {
      instanceId: options.instanceId,
      channel: options.redisChannel,
      leaderKey: options.redisLeaderKey,
      leaderTtlMs: options.redisLeaderTtlMs,
      onRemoteEvent(matchId, kind, payload) {
        if (kind === 'ball') {
          wsHub.broadcastBallLocal(matchId, payload);
        } else if (kind === 'event') {
          wsHub.broadcastEventLocal(matchId, payload);
        }
      },
    });
    wsHub.attachBus(redisBus);
  }

  const router = createRouter({ db, wsHub, simulator, publicDir, aiOptions, pushManager, redisBus });

  const server = http.createServer((req, res) => {
    router(req, res);
  });

  server.on('upgrade', (req, socket) => {
    wsHub.handleUpgrade(req, socket);
  });

  const startDemoSimulator = () => {
    const demoMatch = resolveMatch(db, 'demo');
    if (!demoMatch) return;
    const scriptState = syncScheduleAndFastForward(db, wsHub);
    if (scriptState) {
      simulator.setActiveScript(demoMatch.id, scriptState);
    }
    const interval = Number(process.env.SIMULATE_INTERVAL_MS) || (scriptState?.script?.intervalMs || 2500);
    simulator.start(demoMatch.id, interval, { loop: true });
  };

  const stopDemoSimulator = () => {
    const demoMatch = resolveMatch(db, 'demo');
    if (demoMatch) simulator.stop(demoMatch.id);
  };

  if (redisBus) {
    redisBus.start().then(() => {
      if (options.autoStartSimulator) {
        redisBus.startLeaderLoop(startDemoSimulator, stopDemoSimulator);
      }
    }).catch(() => {});
  } else if (options.autoStartSimulator) {
    startDemoSimulator();
  }

  function close() {
    simulator.stopAll();
    if (redisBus) {
      redisBus.close().catch(() => {});
    }
    pushManager.closeAll();
    wsHub.closeAll();
    server.close();
    db.close();
  }

  return { server, db, wsHub, simulator, pushManager, redisBus, close };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const app = createApp({
    autoStartSimulator: process.env.AUTO_SIMULATE !== 'false',
  });
  app.server.listen(port, host, () => {
    console.log(`Krikbuzz Live listening on http://${host}:${port}`);
  });

  const shutdown = () => {
    app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createApp };
