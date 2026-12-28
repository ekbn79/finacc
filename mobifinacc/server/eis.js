// Sends sales to MRA for this business and for any client business that connects its own MRA account.
// Every business has its own taxpayer details, terminals, keys and invoices, and nothing is read across them.
//
// The promise kept here: one sale gets one MRA number and is reported once. A number is stored before it is
// first sent and never changes afterwards. When an answer is lost, MRA is asked what it has before sending again.
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { newId } from '../public/core/chain.js';
import { lineTotal, taxIn, mulDiv, MAX_AMOUNT } from '../public/core/num.js';
import { canonical, sha256 } from '../public/core/chain.js';
import { hash, token as newToken } from './secrets.js';
import { HttpError, localDate, log } from './util.js';
import { EisError, activationSignature, httpTransport, invoiceNumber, julianDay, salesRequest, simulatorTransport } from './eis-protocol.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS eis_clients(id TEXT PRIMARY KEY, name TEXT NOT NULL, own INTEGER NOT NULL CHECK(own IN (0,1)), mode TEXT NOT NULL CHECK(mode IN ('simulated','sandbox','live')), key TEXT UNIQUE, disabled INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS eis_one_own ON eis_clients(own) WHERE own=1 AND disabled=0;
CREATE TABLE IF NOT EXISTS eis_terminals(id TEXT PRIMARY KEY, client TEXT NOT NULL REFERENCES eis_clients(id), name TEXT NOT NULL, device TEXT REFERENCES devices(id), status TEXT NOT NULL CHECK(status IN ('confirming','active','blocked','reconnect','removed')), message TEXT, box BLOB NOT NULL, checked INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS eis_terminals_client ON eis_terminals(client);
CREATE TABLE IF NOT EXISTS eis_counts(terminal TEXT NOT NULL REFERENCES eis_terminals(id), day INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(terminal, day)) STRICT;
CREATE TABLE IF NOT EXISTS eis_invoices(n INTEGER PRIMARY KEY, client TEXT NOT NULL REFERENCES eis_clients(id), ext TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('sale','refund','cancel')), of TEXT, terminal TEXT REFERENCES eis_terminals(id), device TEXT, status TEXT NOT NULL CHECK(status IN ('pending','issued','failed','manual','done')), number TEXT, url TEXT, message TEXT, unsure INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, next INTEGER NOT NULL DEFAULT 0, digest TEXT NOT NULL, box BLOB NOT NULL, created INTEGER NOT NULL, issued INTEGER, UNIQUE(client, ext)) STRICT;
CREATE INDEX IF NOT EXISTS eis_invoices_open ON eis_invoices(client, status) WHERE status IN ('pending','failed','manual');
CREATE INDEX IF NOT EXISTS eis_invoices_ext ON eis_invoices(ext);
`;
const DAY = 864e5, bad = (m) => new HttpError(400, 'invalid_payload', m), own = (o, k) => (Object.hasOwn(o, k ?? '') ? o[k] : undefined);
const text = (v, name, max, req = false) => { if (v == null || v === '') { if (req) throw bad(`${name} is needed`); return null; } if (typeof v !== 'string' || v.length > max) throw bad(`${name} is not valid`); return v.trim() || null; };
const NO_API = 'MRA has no way to report this through its API. Cancel or recall the receipt in the MRA EIS portal, where MRA approves it.';
const HOW = { 1000: 'Cash', 1010: 'BankTransfer', 1020: 'MobileMoney', 1030: 'Card' };

export class Eis {
  constructor(store, cfg, transports) {
    this.s = store; this.cfg = cfg; this.busy = new Set(); this.fresh = new Set(); this.products = new Map();
    store.db.exec(SCHEMA);
    this.via = transports ?? { simulated: simulatorTransport(), sandbox: httpTransport(cfg.mra.sandboxUrl), live: httpTransport(cfg.mra.liveUrl) };
    this.kick = () => { if (this.timer) setImmediate(() => this.run()); };
    store.on('block', this.kick);
  }
  start() { this.timer = setInterval(() => this.run(), 5000).unref(); this.run(); }
  stop() { clearInterval(this.timer); this.timer = null; }

  /* ---------- businesses ---------- */
  own() { return this.s.get('SELECT * FROM eis_clients WHERE own=1 AND disabled=0'); }
  client(id) { return this.s.get('SELECT * FROM eis_clients WHERE id=? AND disabled=0', String(id)) ?? (() => { throw new HttpError(404, 'not_found', 'No such business'); })(); }
  modes() { return { simulated: true, sandbox: !!this.cfg.mra.sandboxProduct, live: !!this.cfg.mra.product }; }
  addClient(name, mode, isOwn = false) {
    if (!own(this.modes(), mode)) throw bad(mode === 'live' ? 'Put the product ID that MRA gave your certified software on the server first (MRA_PRODUCT_ID)' : mode === 'sandbox' ? 'Put the test product ID from MRA on the server first (MRA_SANDBOX_PRODUCT_ID)' : 'Choose practice, sandbox or live');
    const id = newId(), key = isOwn ? null : `eis_${newToken()}`;
    this.s.run('INSERT INTO eis_clients(id,name,own,mode,key,created) VALUES(?,?,?,?,?,?)', id, text(name, 'The business name', 120, true), isOwn ? 1 : 0, mode, key && hash(key), Date.now());
    return { id, key };
  }
  newKey(id) { const c = this.client(id); if (c.own) throw bad('Your own business does not need a key'); const key = `eis_${newToken()}`; this.s.run('UPDATE eis_clients SET key=? WHERE id=?', hash(key), id); return { key }; }
  /** Switches a business off. Its history stays; what was never sent is listed as not sent. */
  disable(id) {
    this.client(id);
    if (this.terminals(id).some((t) => this.busy.has(t.id))) throw new HttpError(409, 'busy', 'A sale is being sent to MRA right now. Try again in a moment');
    this.s.tx(() => {
      this.s.run('UPDATE eis_clients SET disabled=1 WHERE id=?', id);
      this.s.run("UPDATE eis_invoices SET status='failed', message='MRA invoicing was disconnected before this was sent' WHERE client=? AND status='pending'", id);
      for (const t of this.terminals(id)) this.s.run("UPDATE eis_terminals SET status='removed', device=NULL, box=? WHERE id=?", this.s.box(`eis:${t.id}`, {}), t.id);
    });
  }
  byKey(req) {
    const k = /^Bearer (eis_[\w-]{20,100})$/.exec(req.headers.authorization ?? '')?.[1];
    return (k && this.s.get('SELECT * FROM eis_clients WHERE key=? AND disabled=0', hash(k))) || null;
  }

  /* ---------- terminals ---------- */
  terminals(client) { return this.s.all("SELECT * FROM eis_terminals WHERE client=? AND status<>'removed' ORDER BY created, rowid", client); }
  open(t) { return this.s.unbox(`eis:${t.id}`, t.box); }
  put(t, v, x = {}) { const n = { ...t, ...x }; this.s.run('UPDATE eis_terminals SET box=?, status=?, message=?, checked=? WHERE id=? AND status<>\'removed\'', this.s.box(`eis:${t.id}`, v), n.status, n.message ?? null, n.checked, t.id); return this.s.get('SELECT * FROM eis_terminals WHERE id=?', t.id); }
  view(t) {
    const v = this.open(t), c = v.config;
    return { id: t.id, name: t.name, device: t.device, status: !v.taxpayerId && t.status !== 'confirming' ? 'needs_numbers' : t.status, message: t.message, tin: c?.taxpayerConfiguration?.tin ?? null, trading_name: c?.terminalConfiguration?.tradingName ?? null, site: c?.terminalConfiguration?.terminalSite?.siteName ?? null };
  }
  async connect(client, { activation_code, name, device }) {
    const code = text(activation_code, 'The activation code', 50, true), label = text(name, 'The terminal name', 60) ?? 'Terminal';
    if (device && (!client.own || !this.s.get('SELECT 1 FROM devices WHERE id=? AND revoked=0', device))) throw bad('That till is not paired');
    if (device && this.terminals(client.id).some((t) => t.device === device)) throw bad('That till already has an MRA terminal');
    let a;
    try {
      a = await this.via[client.mode]('onboarding/activate-terminal', { body: { terminalActivationCode: code, environment: { platform: { osName: os.type(), osVersion: os.release().slice(0, 50), osBuild: null, macAddress: this.mac() }, pos: { productID: client.mode === 'live' ? this.cfg.mra.product : this.cfg.mra.sandboxProduct ?? 'practice', productVersion: this.cfg.mra.version } } } });
    } catch (e) {
      if (!(e instanceof EisError)) throw e;
      throw new HttpError(502, 'mra_error', e.kind === 'unknown' ? `${e.message}. Try the same code again. If MRA then says it was used, ask MRA for a new one` : e.message);
    }
    const t = a?.activatedTerminal, cred = t?.terminalCredentials;
    if (!t?.terminalId || !cred?.jwtToken || !cred.secretKey || !a.configuration) throw new HttpError(502, 'mra_error', 'MRA accepted the code but sent no terminal details');
    // The code works once, so the keys are saved before anything else can go wrong. The published guide does not name
    // the fields for the taxpayer ID and position, so they can also be typed in with setNumbers.
    const id = newId(), tp = a.configuration.taxpayerConfiguration ?? {}, tc = a.configuration.terminalConfiguration ?? {};
    const box = { terminalId: String(t.terminalId), token: cred.jwtToken, secret: cred.secretKey, code, taxpayerId: whole(t.taxpayerId ?? tp.taxpayerId ?? tp.id), position: whole(t.terminalPosition ?? tc.terminalPosition ?? tc.position), config: a.configuration };
    if (!box.taxpayerId || !box.position) box.taxpayerId = box.position = null;
    this.s.run("INSERT INTO eis_terminals(id,client,name,device,status,box,created) VALUES(?,?,?,?,'confirming',?,?)", id, client.id, label, device ?? null, this.s.box(`eis:${id}`, box), Date.now());
    const row = await this.confirm(client, this.s.get('SELECT * FROM eis_terminals WHERE id=?', id));
    this.kick();
    return this.view(row);
  }
  async confirm(client, t) {
    const v = this.open(t);
    try { await this.via[client.mode]('onboarding/terminal-activated-confirmation', { signature: activationSignature(v.secret, v.code), body: { terminalId: v.terminalId } }); } catch (e) { if (!(e instanceof EisError)) throw e; return this.put(t, v, { message: `MRA has not confirmed the terminal yet: ${e.message}` }); }
    delete v.code;
    return this.put(t, v, { status: 'active', message: null });
  }
  setNumbers(client, id, { taxpayer_id, position }) {
    const t = this.terminals(client.id).find((x) => x.id === id), v = t && this.open(t);
    if (!t) throw new HttpError(404, 'not_found', 'No such terminal');
    if (v.taxpayerId && this.s.get('SELECT 1 FROM eis_counts WHERE terminal=?', id)) throw bad('This terminal has already numbered invoices');
    if (!whole(taxpayer_id) || !whole(position)) throw bad('Enter both as whole numbers');
    this.put(t, { ...v, taxpayerId: whole(taxpayer_id), position: whole(position) }); this.kick();
    return { ok: true };
  }
  remove(client, id) {
    const t = this.terminals(client.id).find((x) => x.id === id);
    if (!t) throw new HttpError(404, 'not_found', 'No such terminal');
    if (this.busy.has(id)) throw new HttpError(409, 'busy', 'This terminal is sending right now. Try again in a moment');
    this.s.tx(() => {
      // A sale MRA may already hold cannot move to another terminal, or it could be reported twice.
      this.s.run("UPDATE eis_invoices SET status='failed', message='The terminal was removed before MRA answered. Look for this number in the MRA portal' WHERE terminal=? AND status='pending' AND unsure=1", id);
      this.s.run("UPDATE eis_invoices SET terminal=NULL, number=NULL, next=0 WHERE terminal=? AND status='pending'", id);
      this.s.run("UPDATE eis_terminals SET status='removed', device=NULL, box=? WHERE id=?", this.s.box(`eis:${id}`, {}), id);
    });
    return { ok: true };
  }
  mac() { return this.s.meta('eis_mac') ?? this.s.meta('eis_mac', Object.values(os.networkInterfaces()).flat().find((i) => !i.internal && i.mac !== '00:00:00:00:00:00')?.mac.replace(/:/g, '-') ?? ['02', ...randomBytes(5).toString('hex').match(/../g)].join('-')); }

  /* ---------- what to report ---------- */
  add(client, ext, kind, src, x = {}) {
    return this.s.run('INSERT INTO eis_invoices(client,ext,kind,of,device,status,message,digest,box,created) VALUES(?,?,?,?,?,?,?,?,?,?)', client.id, ext, kind, x.of ?? null, x.device ?? null, kind === 'sale' ? 'pending' : 'manual', kind === 'sale' ? null : NO_API, sha256(canonical(src)), this.s.box(`eisinv:${client.id}:${ext}`, src), Date.now());
  }
  /** Picks up new entries in this business's own books. The place reached is saved with them, so none is skipped or read twice. */
  collect() {
    const c = this.own(); if (!c) return;
    for (;;) {
      const at = Number(this.s.meta('eis_seq')); if (at >= this.s.blocks.length) return;
      const b = this.s.blocks[at], d = this.s.state.docs[b.type === 'doc.post' ? b.id : b.type === 'doc.void' ? b.payload.doc : ''], ref = (id) => this.s.get('SELECT 1 FROM eis_invoices WHERE client=? AND ext=?', c.id, id);
      this.s.tx(() => {
        if (Number(this.s.meta('eis_seq')) !== at) return; // another copy of the server took this one
        if (b.type === 'doc.post' && d?.kind === 'sale') this.add(c, d.id, 'sale', { doc: d.id }, { device: d.pos?.device });
        else if (b.type === 'doc.post' && d?.kind === 'refund' && ref(d.sale)) this.add(c, d.id, 'refund', { doc: d.id }, { of: d.sale, device: d.pos?.device });
        else if (b.type === 'doc.void' && d?.kind === 'sale' && ref(d.id)) this.add(c, `cancel:${d.id}`, 'cancel', { doc: d.id }, { of: d.id });
        this.s.meta('eis_seq', at + 1);
      });
    }
  }
  /** A sale from a client business's own system, checked with the same sums as our own books. */
  submit(client, b) {
    const id = text(b.id, 'id', 80, true); if (!/^[\w.:-]+$/.test(id)) throw bad('Use letters, digits, dots, dashes or underscores in id');
    const t = Date.parse(b.issued_at); if (typeof b.issued_at !== 'string' || Number.isNaN(t) || t > Date.now() + 5 * 60e3) throw bad('issued_at must be a time that has passed, such as 2026-12-28T08:15:00Z');
    if (!Array.isArray(b.lines) || !b.lines.length || b.lines.length > 300) throw bad('Send between 1 and 300 lines');
    const int = (v, n, min = 0) => { if (!Number.isSafeInteger(v) || v < min || v > MAX_AMOUNT) throw bad(`${n} must be a whole number${min ? ' above zero' : ''}`); return v; };
    const lines = b.lines.map((l, i) => {
      const at = `Line ${i + 1}`; if (!l || typeof l !== 'object') throw bad(`${at} is not valid`);
      const qty = int(l.qty, `${at} qty`, 1), price = int(l.unit_price, `${at} unit_price`), discount = int(l.discount ?? 0, `${at} discount`), taxBp = int(l.tax_bp, `${at} tax_bp`), total = lineTotal(qty, price, discount);
      if (taxBp > 10000 || total < 0 || total > MAX_AMOUNT) throw bad(`${at} does not add up`);
      const tax = taxIn(total, taxBp); if ((l.total != null && l.total !== total) || (l.tax != null && l.tax !== tax)) throw bad(`${at} does not add up`);
      return { code: text(l.product_code, `${at} product_code`, 100, true), name: text(l.description, `${at} description`, 200, true), qty, price, discount, taxBp, tax, total, rateId: text(l.tax_rate_id, `${at} tax_rate_id`, 20), isProduct: l.is_product !== false };
    });
    const total = lines.reduce((n, l) => n + l.total, 0), y = b.buyer ?? {}; if (b.total != null && b.total !== total) throw bad('The total does not match the lines');
    const terminal = b.terminal_id ? this.terminals(client.id).find((x) => x.id === b.terminal_id) ?? (() => { throw bad('No such terminal'); })() : null;
    const src = { at: new Date(t).toISOString(), method: text(b.payment_method, 'payment_method', 50, true), buyer: { tin: text(y.tin, 'buyer.tin', 30), name: text(y.name, 'buyer.name', 120), authorizationCode: text(y.authorization_code, 'buyer.authorization_code', 60) }, lines, tendered: b.amount_tendered == null ? total : int(b.amount_tendered, 'amount_tendered'), terminal: terminal?.id ?? null };
    return this.accept(client, id, 'sale', src);
  }
  reportReturn(client, b) {
    const id = text(b.id, 'id', 80, true), of = text(b.invoice_id, 'invoice_id', 80, true);
    if (!/^[\w.:-]+$/.test(id)) throw bad('Use letters, digits, dots, dashes or underscores in id');
    if (!this.s.get("SELECT 1 FROM eis_invoices WHERE client=? AND ext=? AND kind='sale'", client.id, of)) throw new HttpError(404, 'not_found', 'That invoice was not sent here');
    return this.accept(client, id, 'refund', { reason: text(b.reason, 'reason', 300, true), of }, { of });
  }
  accept(client, id, kind, src, x) {
    const old = this.s.get('SELECT digest FROM eis_invoices WHERE client=? AND ext=?', client.id, id);
    if (old && old.digest !== sha256(canonical(src))) throw new HttpError(409, 'id_reused', 'That id was already used for a different invoice');
    if (!old) { this.add(client, id, kind, src, x); this.kick(); }
    return this.look(client.id, [id])[0];
  }

  /* ---------- answers for tills, the app and client businesses ---------- */
  result(r, mode) {
    const of = r.of && this.s.get('SELECT number FROM eis_invoices WHERE client=? AND ext=?', r.client, r.of)?.number;
    return { id: r.ext, status: r.status === 'done' ? 'manual' : r.status, invoice_number: r.status === 'issued' ? (mode === 'simulated' ? `SIM-${r.number}` : r.number) : null, verify_url: mode === 'simulated' ? null : r.url, issued_at: r.issued ? new Date(r.issued).toISOString() : null, message: r.status === 'done' ? 'Reported in the MRA portal.' : r.kind !== 'sale' && of ? `${r.message} Receipt number: ${of}` : r.message, mode };
  }
  look(client, ids) { const c = this.s.get('SELECT mode FROM eis_clients WHERE id=?', client); return ids.map((i) => this.s.get('SELECT * FROM eis_invoices WHERE client=? AND ext=?', client, i)).filter(Boolean).map((r) => this.result(r, c.mode)); }
  /** Own sales and refunds by entry id, whichever connection reported them last. */
  forDocs(ids) {
    this.collect();
    return ids.flatMap((id) => {
      const r = this.s.get('SELECT i.*, c.mode FROM eis_invoices i JOIN eis_clients c ON c.id=i.client WHERE c.own=1 AND i.ext=? ORDER BY i.n DESC', id);
      if (r) return [this.result(r, r.mode)];
      return own(this.s.state.docs, id) ? [{ id, status: 'not_required', invoice_number: null, verify_url: null, issued_at: null, message: 'Recorded while MRA invoicing was not connected.', mode: null }] : [];
    });
  }
  fiscal() { const c = this.own(); return c ? (c.mode === 'live' ? 'live' : 'simulated') : null; }
  address() { const c = this.own(), t = c && this.terminals(c.id)[0]; return t ? (this.open(t).config?.terminalConfiguration?.addressLines ?? []).flatMap((l) => String(l).split(/\r?\n/)).map((l) => l.trim()).filter(Boolean) : []; }
  summary(c) { return Object.fromEntries(this.s.all('SELECT status, count(*) n FROM eis_invoices WHERE client=? GROUP BY status', c.id).map((r) => [r.status, r.n])); }
  list(c, status) { return this.s.all('SELECT * FROM eis_invoices WHERE client=? AND status=? ORDER BY n DESC LIMIT 100', c.id, status).map((r) => ({ ...this.result(r, c.mode), kind: r.kind, of: r.of, created: r.created })); }
  retry(c, id) {
    if (!this.s.run("UPDATE eis_invoices SET status='pending', next=0, tries=0, message=NULL WHERE client=? AND ext=? AND status='failed'", c.id, String(id)).changes) throw new HttpError(404, 'not_found', 'Nothing to send again under that id');
    this.products.clear(); this.kick(); return { ok: true };
  }
  done(c, id) { if (!this.s.run("UPDATE eis_invoices SET status='done' WHERE client=? AND ext=? AND status='manual'", c.id, String(id)).changes) throw new HttpError(404, 'not_found', 'Nothing to tick off under that id'); return { ok: true }; }
  alerts() {
    const c = this.own(); if (!c) return [];
    const n = this.summary(c), out = [], many = (k, one, more) => `${k} ${k === 1 ? one : more}`, test = c.mode === 'live' ? '' : ' This is a test connection.';
    if (n.failed) out.push({ id: 'mra-failed', level: 'high', title: many(n.failed, 'sale has no MRA number', 'sales have no MRA number'), detail: `MRA did not accept ${n.failed === 1 ? 'it' : 'them'}. Open to see why.${test}`, go: 'mra' });
    if (n.manual) out.push({ id: 'mra-manual', level: 'high', title: many(n.manual, 'return to report in the MRA portal', 'returns to report in the MRA portal'), detail: `MRA takes cancellations in its own portal only.${test}`, go: 'mra' });
    const old = this.s.get("SELECT min(created) t FROM eis_invoices WHERE client=? AND status='pending'", c.id).t;
    if (old && Date.now() - old > 30 * 60e3) out.push({ id: 'mra-late', level: 'high', title: 'Sales are waiting for MRA', detail: `The oldest has waited since ${new Date(old).toLocaleString('en-GB', { timeZone: this.cfg.timeZone, dateStyle: 'medium', timeStyle: 'short' })}.${test}`, go: 'mra' });
    for (const t of this.terminals(c.id)) if (['blocked', 'reconnect'].includes(t.status)) out.push({ id: `mra-${t.id}`, level: 'high', title: `MRA stopped the terminal "${t.name}"`, detail: t.message ?? '', go: 'mra' });
    return out;
  }

  /* ---------- sending ---------- */
  async run() {
    try {
      if (!this.s.lead()) return;
      this.s.sync(); this.collect();
      const jobs = [];
      for (const c of this.s.all('SELECT * FROM eis_clients WHERE disabled=0')) {
        const ts = this.terminals(c.id); if (!ts.length) continue;
        this.assign(c, ts);
        for (const t of ts) if (!this.busy.has(t.id)) { this.busy.add(t.id); jobs.push(this.drain(c, t.id).catch((e) => log('error', 'eis', { error: e.stack })).finally(() => this.busy.delete(t.id))); }
      }
      await Promise.all(jobs);
    } catch (e) { if (this.s.db.isOpen) log('error', 'eis', { error: e.stack }); }
  }
  /** A till with its own MRA terminal uses it. Everything else shares the terminals that belong to no till. */
  assign(c, ts) {
    const shared = ts.find((t) => !t.device);
    for (const r of this.s.all("SELECT n, ext, device FROM eis_invoices WHERE client=? AND status='pending' AND terminal IS NULL ORDER BY n", c.id)) {
      const want = c.own ? null : this.s.unbox(`eisinv:${c.id}:${r.ext}`, this.s.get('SELECT box FROM eis_invoices WHERE n=?', r.n).box).terminal;
      const t = ts.find((x) => x.id === want) ?? ts.find((x) => x.device && x.device === r.device) ?? shared;
      this.s.run('UPDATE eis_invoices SET terminal=?, message=? WHERE n=?', t?.id ?? null, t ? null : 'This till has no MRA terminal yet', r.n);
    }
  }
  async drain(c, id) {
    const via = this.via[c.mode]; let t = this.s.get('SELECT * FROM eis_terminals WHERE id=?', id);
    if (t.status === 'confirming') t = await this.confirm(c, t);
    if (t.status === 'blocked' && Date.now() - t.checked > 5 * 60e3) t = await this.unblock(via, t);
    if (t.status !== 'active' || !this.open(t).taxpayerId) return;
    for (let k = 0; k < 200; k++) {
      // One at a time and in order, so "the last sale MRA has" is always the one in doubt.
      const r = this.s.get("SELECT * FROM eis_invoices WHERE terminal=? AND status='pending' ORDER BY unsure DESC, n LIMIT 1", id);
      if (!r || r.next > Date.now() || !this.s.db.isOpen) return;
      if (!(await this.send(c, via, r))) return;
    }
  }
  async refresh(via, t) {
    const v = this.open(t), config = await via('configuration/get-latest-configs', { method: 'GET', token: v.token });
    if (!config?.globalConfiguration || !config.terminalConfiguration || !config.taxpayerConfiguration) throw new EisError('unknown', 'MRA sent incomplete settings');
    this.fresh.add(t.id); this.products.delete(t.id);
    return this.put(t, { ...v, config }, { checked: Date.now() });
  }
  async unblock(via, t) {
    const v = this.open(t);
    try { const a = await via('utilities/check-terminal-unblock-status', { token: v.token, body: { terminalId: v.terminalId } }); return this.put(t, v, a?.isUnblocked ? { status: 'active', message: null, checked: Date.now() } : { checked: Date.now() }); } catch (e) { if (!(e instanceof EisError)) throw e; return this.put(t, v, { checked: Date.now() }); }
  }
  async block(via, t, why) {
    const v = this.open(t); let m = why;
    try { m = (await via('utilities/get-terminal-blocking-message', { token: v.token, body: { terminalId: v.terminalId } }))?.blockingReason || why; } catch (e) { if (!(e instanceof EisError)) throw e; }
    this.put(t, v, { status: 'blocked', message: String(m).slice(0, 400), checked: Date.now() });
  }
  /** Returns true when the next sale can follow at once. */
  async send(c, via, r) {
    let t = this.s.get('SELECT * FROM eis_terminals WHERE id=?', r.terminal), sending = false;
    const finish = (status, x = {}) => this.s.run('UPDATE eis_invoices SET status=?, url=?, message=?, unsure=0, tries=tries+1, issued=? WHERE n=?', status, x.url ?? null, x.message ?? null, status === 'issued' ? Date.now() : null, r.n);
    try {
      if (!this.fresh.has(t.id) || Date.now() - t.checked > DAY) t = await this.refresh(via, t);
      const v = this.open(t);
      if (r.unsure) {
        const last = await via('sales/last-submitted-online-transaction', { token: v.token });
        if (last?.invoiceHeader?.invoiceNumber === r.number) { finish('issued', { message: 'MRA has this sale, but its verification link was lost when the connection dropped.' }); return true; }
        this.s.run('UPDATE eis_invoices SET unsure=0 WHERE n=?', r.n);
      }
      const src = this.source(c, r), body = await this.compose(c, via, t, v, r, src);
      if (!this.s.lead()) return false;
      this.s.run('UPDATE eis_invoices SET unsure=1 WHERE n=?', r.n); sending = true;
      const a = await via('sales/submit-sales-transaction', { token: v.token, body });
      if (typeof a?.validationURL !== 'string') throw new EisError('unknown', 'MRA gave no verification link');
      finish('issued', { url: /^https:\/\//.test(a.validationURL) ? a.validationURL : null, message: src.note });
      if (a.shouldDownloadLatestConfig) this.fresh.delete(t.id);
      if (a.shouldBlockTerminal) { await this.block(via, t, 'MRA blocked this terminal'); return false; }
      return true;
    } catch (e) {
      if (!(e instanceof EisError)) { if (sending) this.wait(r, 'Something went wrong while sending', true); throw e; }
      log('warn', 'eis_send', { invoice: r.n, kind: e.kind });
      if (e.kind === 'refused') { finish('failed', { message: e.message }); return true; }
      if (e.kind === 'config') this.fresh.delete(t.id);
      if (e.kind === 'blocked') await this.block(via, t, e.message);
      if (e.kind === 'auth') this.put(t, this.open(t), { status: 'reconnect', message: `MRA no longer accepts this terminal: ${e.message}. Remove it and connect it with a new activation code` });
      this.wait(r, e.message, sending ? e.kind === 'unknown' : !!r.unsure);
      return false;
    }
  }
  wait(r, message, unsure) { this.s.run('UPDATE eis_invoices SET tries=tries+1, next=?, message=?, unsure=? WHERE n=?', Date.now() + Math.min(10 * 60e3, 5000 * 2 ** Math.min(r.tries, 7)), message, unsure ? 1 : 0, r.n); }
  source(c, r) {
    const src = this.s.unbox(`eisinv:${c.id}:${r.ext}`, r.box);
    if (!src.doc) return src;
    const d = this.s.state.docs[src.doc], p = own(this.s.state.parties, d.party), big = [...d.pays].sort((a, b) => b.amount - a.amount)[0];
    return {
      // An entry dated on another day than it was typed is reported on the day it is dated.
      at: localDate(new Date(d.at), this.cfg.timeZone) === d.date ? d.at : `${d.date}T10:00:00.000Z`,
      method: big ? HOW[big.acct] ?? 'BankTransfer' : 'Credit', buyer: { tin: p?.taxId ?? null, name: p?.name ?? null }, tendered: d.pays.reduce((n, x) => n + x.amount, 0),
      lines: d.lines.map((l) => { const i = own(this.s.state.items, l.item); return { ...l, code: i?.barcode || i?.sku || null, also: i?.sku ?? null, isProduct: i ? i.track : false }; }),
    };
  }
  async compose(c, via, t, v, r, src) {
    const { globalConfiguration: g, terminalConfiguration: tc, taxpayerConfiguration: tp } = v.config, siteId = tc.terminalSite?.siteId, practice = c.mode === 'simulated';
    if (!siteId) throw new EisError('config', 'MRA has not given this terminal a site');
    if (!practice && !this.products.has(t.id)) this.products.set(t.id, new Map(((await via('utilities/get-terminal-site-products', { token: v.token, body: { tin: tp.tin, siteId } })) ?? []).map((p) => [String(p.productCode), p])));
    const known = this.products.get(t.id), rates = (g.taxrates ?? []).filter((x) => String(x.chargeMode).toLowerCase() === 'item').map((x) => ({ id: String(x.id), bp: Math.round(Number(x.rate) * 100) }));
    let guessed = false;
    const lines = src.lines.map((l) => {
      const p = known?.get(l.code ?? '') ?? known?.get(l.also ?? '');
      if (!practice && !p) throw new EisError('refused', l.code ? `MRA has no approved product with the code ${l.code} (${l.name}). Add it in the MRA portal, then send this again` : `${l.name} has no product code. Give it the barcode or code it has in the MRA portal, then send this again`);
      if (!l.code) guessed = true;
      const id = p?.taxRateId ?? l.rateId, fit = rates.filter((x) => x.bp === l.taxBp && (!id || x.id === id));
      if (fit.length !== 1) throw new EisError('refused', `${l.name} is sold with ${l.taxBp / 100}% VAT, and MRA's settings ${fit.length ? 'have more than one rate like that. Set its tax type' : 'do not have that rate for it. Correct the rate'}, then send this again`);
      return { ...l, code: p ? String(p.productCode) : l.code ?? 'NO-CODE', rateId: fit[0].id, isProduct: p ? p.isProduct !== false : l.isProduct };
    });
    if (guessed) src.note = 'Some products have no code. MRA needs one for each before you go live.';
    const at = new Date(src.at), date = localDate(at, this.cfg.timeZone);
    if (!r.number) this.s.tx(() => {
      const day = julianDay(date), n = (this.s.get('SELECT n FROM eis_counts WHERE terminal=? AND day=?', t.id, day)?.n ?? 0) + 1;
      this.s.run('INSERT INTO eis_counts VALUES(?,?,?) ON CONFLICT(terminal,day) DO UPDATE SET n=excluded.n', t.id, day, n);
      r.number = invoiceNumber(v.taxpayerId, v.position, date, n);
      this.s.run('UPDATE eis_invoices SET number=? WHERE n=?', r.number, r.n);
    });
    return salesRequest({ number: r.number, at: src.at, seller: tp.tin, siteId, versions: { global: g.versionNo, taxpayer: tp.versionNo, terminal: tc.versionNo }, buyer: src.buyer, method: src.method, lines, tendered: src.tendered });
  }
}
const whole = (v) => { const n = Number(v); return v !== '' && v != null && Number.isSafeInteger(n) && n > 0 ? n : null; };
