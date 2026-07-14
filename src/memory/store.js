/* VisionStore — 認識イベントの一次情報メモリ (IndexedDB)。
 * appear/lost イベントを構造化保存し、ラベル別集計と直近履歴を提供する。 */

const DB_NAME = 'rvw_memory';
const DB_VERSION = 1;
const STORE = 'events';

class VisionStore {
  constructor() { this._db = null; }

  async open() {
    this._db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const os = db.createObjectStore(STORE, { keyPath: 'key', autoIncrement: true });
          os.createIndex('ts', 'ts');
          os.createIndex('label', 'label');
          os.createIndex('kind', 'kind');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this;
  }

  /* evt: {kind:'appear'|'lost'|..., id, label, cls, score, bbox, ts, sessionId, ...} */
  async append(evt) {
    return this._tx('readwrite', (os) => os.add({ ...evt, storedAt: Date.now() }));
  }

  async recent(limit = 30) {
    const db = this._db;
    return new Promise((resolve, reject) => {
      const out = [];
      const tx = db.transaction(STORE, 'readonly');
      const cur = tx.objectStore(STORE).openCursor(null, 'prev');
      cur.onsuccess = () => {
        const c = cur.result;
        if (c && out.length < limit) { out.push(c.value); c.continue(); }
        else resolve(out);
      };
      cur.onerror = () => reject(cur.error);
    });
  }

  async countByLabel() {
    const db = this._db;
    return new Promise((resolve, reject) => {
      const counts = {};
      const tx = db.transaction(STORE, 'readonly');
      const cur = tx.objectStore(STORE).index('kind').openCursor(IDBKeyRange.only('appear'));
      cur.onsuccess = () => {
        const c = cur.result;
        if (c) { counts[c.value.label] = (counts[c.value.label] || 0) + 1; c.continue(); }
        else resolve(counts);
      };
      cur.onerror = () => reject(cur.error);
    });
  }

  async total() {
    return this._tx('readonly', (os) => os.count());
  }

  async clear() {
    return this._tx('readwrite', (os) => os.clear());
  }

  _tx(mode, fn) {
    const db = this._db;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
}

export { VisionStore };
