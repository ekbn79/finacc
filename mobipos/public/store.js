// Device storage. Every write goes through commit(), one atomic transaction.
const KEYS = { meta: 'key', events: 'n', products: 'id', customers: 'id' };

export class MemoryStore {
  persistent = false;
  data = Object.fromEntries(Object.keys(KEYS).map(k => [k, new Map()]));
  async all(store) { return [...this.data[store].values()].map(v => structuredClone(v)); }
  async meta(key) { return structuredClone(this.data.meta.get(key)?.value); }
  async commit(writes) { for (const [s, v] of writes) this.data[s].set(v[KEYS[s]], structuredClone(v)); }
  async wipe() { for (const m of Object.values(this.data)) m.clear(); }
}

const done = req => new Promise((ok, no) => { req.onsuccess = () => ok(req.result); req.onerror = () => no(req.error); });

export class IdbStore {
  persistent = true;
  static async open(name = 'mobipos') {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => { for (const [s, keyPath] of Object.entries(KEYS)) req.result.createObjectStore(s, { keyPath }); };
    const s = new IdbStore();
    s.db = await done(req);
    s.db.onversionchange = () => s.db.close();
    return s;
  }
  all(store) { return done(this.db.transaction(store).objectStore(store).getAll()); }
  async meta(key) { return (await done(this.db.transaction('meta').objectStore('meta').get(key)))?.value; }
  commit(writes) {
    if (!writes.length) return Promise.resolve();
    return new Promise((ok, no) => {
      // strict: the sale is on disk before the cashier sees "done", even if the battery dies next.
      const tx = this.db.transaction([...new Set(writes.map(w => w[0]))], 'readwrite', { durability: 'strict' });
      tx.oncomplete = () => ok();
      tx.onabort = tx.onerror = () => no(tx.error || new Error('Storage write failed'));
      for (const [s, v] of writes) tx.objectStore(s).put(v);
    });
  }
  wipe() {
    return new Promise((ok, no) => {
      const names = Object.keys(KEYS), tx = this.db.transaction(names, 'readwrite');
      tx.oncomplete = () => ok(); tx.onabort = () => no(tx.error);
      for (const s of names) tx.objectStore(s).clear();
    });
  }
}

export async function openStore(name) {
  try { return await IdbStore.open(name); } catch { return new MemoryStore(); }
}
