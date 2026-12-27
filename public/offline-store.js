const DB_NAME = 'krikbuzz_offline_v1';
const DB_VERSION = 1;
const STORE_NAME = 'snapshots';

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'matchId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveMatchSnapshot(matchId, patch) {
  if (!matchId) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(Number(matchId));
      getReq.onsuccess = () => {
        const existing = getReq.result || { matchId: Number(matchId) };
        const next = {
          ...existing,
          ...patch,
          matchId: Number(matchId),
          updatedAt: Date.now(),
        };
        if (Array.isArray(next.balls) && next.balls.length > 60) {
          next.balls = next.balls.slice(0, 60);
        }
        store.put(next);
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    // Ignore IndexedDB quota/private-mode errors
  }
}

export async function loadMatchSnapshot(matchId) {
  if (!matchId) return null;
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(Number(matchId));
      req.onsuccess = () => {
        db.close();
        resolve(req.result || null);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    });
  } catch {
    return null;
  }
}

export async function saveMatchCycleSnapshot(matchId, cycle, patch) {
  if (!matchId) return;
  const cKey = String(cycle || 1);
  const existing = (await loadMatchSnapshot(matchId)) || { matchId: Number(matchId) };
  const cycles = { ...(existing.cycles || {}) };
  cycles[cKey] = {
    ...(cycles[cKey] || {}),
    ...patch,
    cycle: Number(cycle || 1),
    updatedAt: Date.now(),
  };
  // Bound retained cycle snapshots to last 3 cycles to avoid quota bloat
  const keys = Object.keys(cycles).sort((a, b) => Number(a) - Number(b));
  while (keys.length > 3) {
    delete cycles[keys.shift()];
  }
  return saveMatchSnapshot(matchId, { ...patch, latestCycle: Number(cycle || 1), cycles });
}

export async function loadMatchCycleSnapshot(matchId, cycle) {
  const snap = await loadMatchSnapshot(matchId);
  if (!snap) return null;
  if (cycle && snap.cycles && snap.cycles[String(cycle)]) {
    return snap.cycles[String(cycle)];
  }
  return snap;
}

export async function saveSnapshot(patch) {
  return saveMatchSnapshot(1, patch);
}

export async function loadSnapshot() {
  return loadMatchSnapshot(1);
}

const USER_STORAGE_KEY = 'krikbuzz_auth_v1';

export async function saveUser(data) {
  try {
    localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(data));
  } catch {}
}

export async function loadUser() {
  try {
    const raw = localStorage.getItem(USER_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function clearUser() {
  try {
    localStorage.removeItem(USER_STORAGE_KEY);
  } catch {}
}
