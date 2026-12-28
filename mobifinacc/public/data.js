// Where the books come from. The screens only see `books`: a state to read and record() to write.
// ServerBooks: the full app. Works offline from an encrypted copy and an outbox, then catches up.
// LocalBooks: everything on this device (or in the viewer's own Claude storage). No server features.
import { apply, emptyState } from './core/ledger.js';
import { seal, verify, newId } from './core/chain.js';
import { today, LedgerError } from './core/num.js';
import { sampleEvents } from './core/sample.js';
import { say } from './ui.js';

/* ---------- storage on the device ---------- */
const DB = 'mobifinacc';
const open = (name) => new Promise((ok, no) => {
  const r = indexedDB.open(name, 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('blocks'); r.result.createObjectStore('kv'); };
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
class Disk {
  static async open(name) { const d = new Disk(); d.db = await open(name); if (globalThis.crypto?.subtle) { d.key = await d.raw('kv', 'readonly', (s) => s.get('key')); if (!d.key) { d.key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']); await d.raw('kv', 'readwrite', (s) => s.put(d.key, 'key')); } } return d; }
  raw(store, mode, fn) { return new Promise((ok, no) => { const t = this.db.transaction(store, mode), r = fn(t.objectStore(store)); t.oncomplete = () => ok(r?.result); t.onerror = t.onabort = () => no(t.error); }); }
  async shut(v) { if (!this.key) return v; const iv = crypto.getRandomValues(new Uint8Array(12)); return { iv, d: await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, new TextEncoder().encode(JSON.stringify(v))) }; }
  async unshut(b) { return b?.iv ? JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.iv }, this.key, b.d))) : b; }
  async blocks() { const a = await this.raw('blocks', 'readonly', (s) => s.getAll()); return (await Promise.all(a.map((x) => this.unshut(x)))).flat(); }
  // Stored in batches: one record per sync, keyed by its first entry.
  async add(list) { if (list.length) { const b = await this.shut(list); await this.raw('blocks', 'readwrite', (s) => s.put(b, list[0].seq)); } }
  async get(k) { return this.unshut(await this.raw('kv', 'readonly', (s) => s.get(k))); }
  async set(k, v) { const b = await this.shut(v); await this.raw('kv', 'readwrite', (s) => s.put(b, k)); }
  async clear() { await this.raw('blocks', 'readwrite', (s) => s.clear()); for (const k of ['outbox', 'refused', 'status']) await this.raw('kv', 'readwrite', (s) => s.delete(k)); }
}

class Base {
  blocks = []; pending = []; refused = []; base = emptyState(); state = this.base; listeners = new Set(); broken = null; status = {};
  on(f) { this.listeners.add(f); }
  changed() { for (const f of this.listeners) f(); }
  today() { return today(); }
  get canWrite() { return true; }
  accept(list) { for (const b of list) { apply(this.base, b); this.blocks.push(b); } }
  view() {
    if (!this.pending.length) { this.state = this.base; return; }
    this.state = structuredClone(this.base);
    for (const e of this.pending) try { apply(this.state, e); } catch { /* the server will say why */ }
  }
}

/* ---------- on this device ---------- */
export class LocalBooks extends Base {
  constructor(io, mode) { super(); this.io = io; this.mode = mode; this.user = { name: 'You', role: 'owner' }; }
  async load() { this.reset(await this.io.load()); this.io.watch?.((all) => { if (all.length !== this.blocks.length) { this.reset(all); this.changed(); } }); }
  reset(all) { this.broken = verify(all); this.blocks = []; this.base = emptyState(); this.accept(all); this.state = this.base; }
  async record(type, payload, id = newId()) {
    if (this.broken) throw say('The record failed its integrity check. Restore a backup first.');
    return (this.line = (this.line ?? Promise.resolve()).catch(() => {}).then(async () => {
      const b = seal(JSON.parse(JSON.stringify({ id, type, at: new Date().toISOString(), by: this.user.name, payload })), this.blocks.at(-1));
      apply(this.base, b);
      try { await this.io.add(b, this.blocks); } catch (e) { this.reset(await this.io.load().catch(() => this.blocks)); this.changed(); throw e.code || e.plain ? e : say('It could not be saved. Check your connection and try again.'); }
      this.blocks.push(b); this.changed(); return id;
    }));
  }
  async restore(blocks) { if (this.blocks.length) throw say('These books already have entries.'); await this.io.replace(blocks); this.reset(blocks); this.changed(); }
}
export async function deviceIo() {
  const d = await Disk.open(`${DB}-local`);
  return { load: () => d.blocks(), add: (b) => d.add([b]), replace: (all) => d.add(all) };
}
export function sampleBooks() {
  const b = new LocalBooks({ load: async () => [], add: async () => {}, replace: async () => {} }, 'sample'); let prev = null;
  b.reset(sampleEvents(today()).map((e) => (prev = seal(e, prev)))); return b;
}

/* ---------- with the server ---------- */
export class Api {
  constructor(base = 'api/v1') { this.base = base; }
  async call(method, path, body, { blob } = {}) {
    let r;
    try { r = await fetch(`${this.base}/${path}`, { method, credentials: 'same-origin', headers: { 'x-mobifinacc': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(path === 'scan' || path === 'advise' ? 100e3 : 25e3) }); } catch { throw Object.assign(say('No connection to the server.'), { offline: true }); }
    if (r.ok && blob) return r.blob();
    const d = await r.json().catch(() => null);
    if (!r.ok || !d) throw Object.assign(new LedgerError(d?.error?.code ?? 'server', d?.error?.message ?? 'The server did not answer properly.'), { status: r.status, offline: !d });
    return d;
  }
  get(p) { return this.call('GET', p); }
  post(p, b = {}) { return this.call('POST', p, b); }
}
export class ServerBooks extends Base {
  mode = 'server'; online = true; end = new AbortController();
  constructor(api) { super(); this.api = api; }
  today() { return this.status.today && this.online ? this.status.today : today(); }
  get canWrite() { return this.user.role !== 'viewer'; }
  async load(status) {
    this.disk = await Disk.open(DB).catch(() => null);
    const old = await this.disk?.get('status').catch(() => null);
    // Someone else signing in on this phone must not inherit the last person's unsent entries.
    if (status && old && old.user.name !== status.user.name) await this.disk.clear();
    this.status = status ?? old; this.online = !!status;
    if (!this.status?.user) return false;
    this.user = this.status.user;
    this.pending = (await this.disk?.get('outbox')) ?? []; this.refused = (await this.disk?.get('refused')) ?? [];
    const kept = (await this.disk?.blocks().catch(() => [])) ?? [];
    if (verify(kept)) await this.disk.clear(); else this.accept(kept);
    this.view();
    if (status) { await this.disk?.set('status', status); await this.sync(); }
    this.listen(); const o = { signal: this.end.signal }; addEventListener('online', () => this.sync(), o); this.timer = setInterval(() => document.hidden || this.sync(), 60e3);
    document.addEventListener('visibilitychange', () => document.hidden || this.sync(), o);
    return true;
  }
  listen() { this.es?.close(); this.es = new EventSource(`${this.api.base}/stream`); this.es.onmessage = (e) => { if (Number(e.data) !== this.blocks.length) this.sync(); }; }
  async record(type, payload, id = newId()) {
    const e = { id, type, at: new Date().toISOString(), by: this.user.name, payload: JSON.parse(JSON.stringify(payload)) };
    // Tried here first, so mistakes show at once, with or without a connection.
    apply(structuredClone(this.state), e);
    this.pending.push(e); await this.disk?.set('outbox', this.pending); this.view(); this.changed();
    // On a slow line the person should not have to wait. The outbox carries on by itself.
    await Promise.race([this.sync(), new Promise((r) => setTimeout(r, 4000))]);
    const no = this.refused.find((r) => r.id === id);
    if (no) { await this.dismiss(id); throw new LedgerError(no.code, no.message); }
    return id;
  }
  async dismiss(id) { this.refused = this.refused.filter((r) => r.id !== id); await this.disk?.set('refused', this.refused); this.changed(); }
  sync() { return (this.running ??= this.#sync().finally(() => { this.running = null; })).then(() => (this.again ? ((this.again = false), this.sync()) : undefined)); }
  async #sync() {
    try {
      while (this.pending.length) {
        const out = this.pending.slice(0, 100), { results } = await this.api.post('events', { events: out });
        for (const r of results) if (r.status === 'rejected') this.refused.push({ ...out.find((e) => e.id === r.id), code: r.code, message: r.message });
        const done = new Set(results.map((r) => r.id));
        await this.pull();
        this.pending = this.pending.filter((e) => !done.has(e.id));
        await this.disk?.set('refused', this.refused); await this.disk?.set('outbox', this.pending);
      }
      await this.pull();
      this.status = await this.api.get('status');
      if (!this.status.user) throw Object.assign(say('Sign in again.'), { code: 'signed_out' });
      this.online = true; await this.disk?.set('status', this.status);
    } catch (e) {
      if (e.code === 'signed_out') { this.signedOut?.(); return; }
      if (!e.offline) console.error(e);
      this.online = false;
    }
    if (this.pending.length && this.online) this.again = true;
    this.view(); this.changed();
  }
  async pull() {
    for (;;) {
      const { blocks, head } = await this.api.get(`blocks?after=${this.blocks.length}`), last = this.blocks.at(-1);
      if (head < this.blocks.length || (blocks.length && blocks[0].prev !== (last?.hash ?? '0'.repeat(64)))) { // the server was restored from a backup
        this.blocks = []; this.base = emptyState(); await this.disk?.raw('blocks', 'readwrite', (s) => s.clear()); if (!last) throw say('The server record is broken.'); continue;
      }
      if (!blocks.length) return;
      const bad = verify(blocks, last); if (bad) { this.broken = bad; throw say(`The record from the server is broken at entry ${bad.seq}.`); }
      this.accept(blocks); await this.disk?.add(blocks);
      if (this.blocks.length >= head) return;
    }
  }
  stop() { this.es?.close(); clearInterval(this.timer); this.end.abort(); }
  async signOut() { try { await this.api.post('logout'); } finally { this.stop(); await this.disk?.clear(); } }
}
