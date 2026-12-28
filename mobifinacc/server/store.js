// SQLite keeps the sealed blocks, sign-in records, till events and photos. The books themselves
// live in memory and are rebuilt from the blocks at every start.
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { apply, emptyState } from '../public/core/ledger.js';
import { seal as chainSeal, verify } from '../public/core/chain.js';
import { LedgerError } from '../public/core/num.js';
import { seal, unseal, token } from './secrets.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS blocks(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, hash TEXT NOT NULL, box BLOB NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','accountant','viewer')), totp BLOB NOT NULL, enrolled INTEGER NOT NULL DEFAULT 0, last_step INTEGER NOT NULL DEFAULT 0, recovery TEXT NOT NULL DEFAULT '[]', disabled INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users(id), created INTEGER NOT NULL, seen INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS tickets(hash TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users(id), until INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, type TEXT NOT NULL, box BLOB NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS pair_codes(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, token TEXT NOT NULL UNIQUE, last_seq INTEGER NOT NULL DEFAULT 0, last_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, seen INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS pos_events(id TEXT PRIMARY KEY, device TEXT NOT NULL REFERENCES devices(id), type TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('accepted','rejected','dismissed')), code TEXT, message TEXT, box BLOB NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS pos_events_open ON pos_events(at) WHERE status = 'rejected';
CREATE TABLE IF NOT EXISTS collections(id TEXT PRIMARY KEY, device TEXT NOT NULL REFERENCES devices(id), amount INTEGER NOT NULL CHECK(amount > 0), reference TEXT NOT NULL UNIQUE, provider TEXT, qr TEXT, url TEXT, status TEXT NOT NULL CHECK(status IN ('pending','confirmed','failed')), message TEXT, txn TEXT, fee INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, confirmed INTEGER, claimed TEXT UNIQUE) STRICT;
`;
const LEASE = 45e3;
export class Store extends EventEmitter {
  constructor(cfg) {
    super(); this.setMaxListeners(0);
    this.key = cfg.dataKey;
    this.db = new DatabaseSync(path.join(cfg.dataDir, 'books.db'));
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.db.exec(SCHEMA);
    this.st = new Map();
    this.load();
  }
  q(sql) { let s = this.st.get(sql); if (!s) this.st.set(sql, (s = this.db.prepare(sql))); return s; }
  get(sql, ...a) { return this.q(sql).get(...a); }
  all(sql, ...a) { return this.q(sql).all(...a); }
  run(sql, ...a) { return this.q(sql).run(...a); }
  box(where, v) { return seal(this.key, where, JSON.stringify(v)); }
  unbox(where, b) { return JSON.parse(unseal(this.key, where, b).toString()); }
  meta(k, v) { if (v === undefined) return this.get('SELECT v FROM meta WHERE k=?', k)?.v ?? null; this.run('INSERT INTO meta VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v)); return v; }

  load() {
    this.blocks = []; this.broken = null; this.state = emptyState();
    try {
      for (const r of this.all('SELECT seq, box FROM blocks ORDER BY seq')) this.blocks.push(this.unbox(`block:${r.seq}`, r.box));
    } catch { throw new Error('The books could not be decrypted. The data key does not belong to this database, or an entry was altered.'); }
    this.broken = verify(this.blocks);
    for (const b of this.blocks) apply(this.state, b);
  }
  /**
   * Shared hosting may start a second copy of the server beside the first. Both read the same database, so a copy
   * takes in what the other recorded before it answers or records anything.
   */
  sync() {
    const n = this.blocks.length;
    if ((this.get('SELECT max(seq) n FROM blocks').n ?? 0) <= n) return;
    const add = this.all('SELECT seq, box FROM blocks WHERE seq>? ORDER BY seq', n).map((r) => this.unbox(`block:${r.seq}`, r.box));
    const bad = verify(add, this.blocks.at(-1));
    if (bad) this.load(); else for (const b of add) { apply(this.state, b); this.blocks.push(b); }
    this.emit('block', this.blocks.length);
  }
  /** Only one copy at a time may send, collect or back up. The lease passes on when its holder stops renewing it. */
  lead() {
    this.me ??= token(8);
    const now = Date.now();
    this.run("INSERT INTO meta VALUES('leader',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v WHERE substr(v,1,instr(v,' ')-1)=? OR CAST(substr(v,instr(v,' ')+1) AS INTEGER)<?", `${this.me} ${now + LEASE}`, this.me, now);
    return this.meta('leader').startsWith(`${this.me} `);
  }
  resign() { if (this.me) this.run("DELETE FROM meta WHERE k='leader' AND substr(v,1,instr(v,' ')-1)=?", this.me); }
  has(id) { return !!this.get('SELECT 1 FROM blocks WHERE id=?', id); }
  /** Records one entry. `also` runs in the same database transaction. Throws LedgerError when the books refuse it. */
  commit(ev, also) {
    if (this.broken) throw new LedgerError('record_broken', 'The record failed its integrity check, so nothing more can be recorded. Restore a backup.');
    this.sync();
    if (this.has(ev.id)) throw new LedgerError('duplicate', 'This entry is already recorded');
    // The JSON round trip makes sure what is applied is exactly what is stored.
    const b = chainSeal(JSON.parse(JSON.stringify({ id: ev.id, type: ev.type, at: ev.at, by: ev.by, payload: ev.payload })), this.blocks.at(-1));
    let applied = false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.get('SELECT max(seq) n FROM blocks').n > this.blocks.length) throw new Error('Another copy of the server recorded an entry at the same moment');
      apply(this.state, b); applied = true;
      this.run('INSERT INTO blocks VALUES(?,?,?,?)', b.seq, b.id, b.hash, this.box(`block:${b.seq}`, b));
      also?.(b);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      if (applied || !(e instanceof LedgerError)) this.load();
      throw e;
    }
    this.blocks.push(b);
    this.emit('block', b.seq);
    return b;
  }
  tx(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  close() { this.db.close(); }
}
