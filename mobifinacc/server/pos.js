// The sync API that MobiPOS tills use. Contract: docs/mobipos-sync-api-v1.md
import { canonical, sha256, GENESIS } from '../public/core/chain.js';
import { METHOD_ACCOUNT } from '../public/core/ledger.js';
import { LedgerError, fail } from '../public/core/num.js';
import { hash, token, easyCode } from './secrets.js';
import { HttpError, Limiter, localDate, log } from './util.js';
import { newId } from '../public/core/chain.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const intsOnly = (v) => (typeof v === 'number' ? Number.isSafeInteger(v) : v && typeof v === 'object' ? Object.values(v).every(intsOnly) : true);

export class Pos {
  constructor(store, payments, cfg, eis) { this.eis = eis; this.s = store; this.pay = payments; this.cfg = cfg; this.pairLimit = new Limiter(10, 10 * 60e3); }

  /* ---------- pairing ---------- */
  newPairCode() {
    const code = easyCode(8), expires = Date.now() + 10 * 60e3;
    this.s.run('DELETE FROM pair_codes WHERE expires<?', Date.now());
    this.s.run('INSERT INTO pair_codes VALUES(?,?)', hash(code), expires);
    return { code, expires };
  }
  pair(b, ip) {
    if (this.pairLimit.over(ip)) throw new HttpError(429, 'rate_limited', 'Too many tries. Wait ten minutes');
    const code = String(b.code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, ''), name = String(b.device_name ?? '').trim().slice(0, 60) || 'Till';
    if (!this.s.state.org || !this.s.run('DELETE FROM pair_codes WHERE hash=? AND expires>=?', hash(code), Date.now()).changes) throw new HttpError(400, 'invalid_code', 'That code is wrong, used or expired');
    const id = newId(), t = token();
    this.s.run('INSERT INTO devices(id,name,token,last_hash,created,seen) VALUES(?,?,?,?,?,?)', id, name, hash(t), GENESIS, Date.now(), Date.now());
    return { device_id: id, token: t, business: this.business() };
  }
  device(req) {
    const t = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1], d = t && this.s.get('SELECT * FROM devices WHERE token=?', hash(t));
    if (!d) throw new HttpError(401, 'unauthorized', 'Pair this till again');
    if (d.revoked) throw new HttpError(401, 'device_revoked', 'This till was removed in MobiFinAcc');
    this.s.run('UPDATE devices SET seen=? WHERE id=?', Date.now(), d.id);
    return d;
  }
  business() {
    const o = this.s.state.org;
    return { id: this.s.blocks[0].id, name: o.name, currency: o.currency, tax_id: o.taxId, mobile_money_providers: this.cfg.providers, banks: this.cfg.banks, collections: this.pay.g.mode, fiscal: this.eis.fiscal(), address: this.eis.address() };
  }

  /* ---------- catalogue ---------- */
  catalog(since) {
    const s = this.s.state, epoch = this.s.blocks[0].hash.slice(0, 8), m = /^([0-9a-f]{8})\.(\d+)$/.exec(since ?? ''), ok = m && m[1] === epoch && Number(m[2]) <= s.seq, from = ok ? Number(m[2]) : -1;
    const pick = (o, f) => Object.values(o).filter((x) => (ok ? (s.touched[x.id] ?? 0) > from : x.active) && f(x));
    return {
      cursor: `${epoch}.${s.seq}`, full: !ok, business: this.business(),
      products: pick(s.items, () => true).map((i) => ({ id: i.id, sku: i.sku, barcode: i.barcode, name: i.name, category: i.category, unit: i.unit, price: i.price, cost: i.lastCost, tax_bp: i.taxBp, stock: i.qty, track_stock: i.track, active: i.active })),
      customers: pick(s.parties, (p) => p.kind !== 'supplier').map((p) => ({ id: p.id, name: p.name, phone: p.phone, balance: p.ar, credit_limit: p.limit, active: p.active })),
    };
  }

  /* ---------- events ---------- */
  events(dev, list) {
    if (!Array.isArray(list) || list.length > 100) throw new HttpError(400, 'invalid_payload', 'Send up to 100 events');
    const results = [];
    let { last_seq: seq, last_hash: last } = dev;
    const stop = (code, message) => { throw new HttpError(409, code, message, { last_seq: seq }); };
    for (const e of list) {
      if (!e || typeof e !== 'object' || !UUID.test(e.id ?? '') || e.device_id !== dev.id || !Number.isSafeInteger(e.seq)) throw new HttpError(400, 'invalid_payload', 'An event is malformed', { last_seq: seq });
      const known = this.s.get('SELECT status, code, message FROM pos_events WHERE id=?', e.id);
      if (e.seq <= seq) {
        if (!known) stop('chain_broken', 'That number was already used by another event');
        results.push(reply(e.id, known)); continue;
      }
      if (e.seq !== seq + 1) stop('sequence_gap', `Expected event ${seq + 1}`);
      const { hash: h, ...body } = e;
      if (e.prev_hash !== last || sha256(canonical(body)) !== h) stop('chain_broken', 'The till record does not add up');
      const advance = () => this.s.run('UPDATE devices SET last_seq=?, last_hash=? WHERE id=?', e.seq, h, dev.id);
      let r;
      // A till that was paired again sends its unsent events again under its new identity.
      if (known) { advance(); r = reply(e.id, known); } else r = this.record(dev, e, advance);
      seq = e.seq; last = h; results.push(r);
    }
    return { results, last_seq: seq };
  }
  record(dev, e, advance) {
    const row = (status, code = null, message = null) => this.s.run('INSERT INTO pos_events VALUES(?,?,?,?,?,?,?,?)', e.id, dev.id, String(e.type).slice(0, 40), status, code, message, this.s.box(`pos:${e.id}`, e), Date.now());
    try {
      this.post(dev, e, () => { row('accepted'); advance(); });
      return { id: e.id, status: 'accepted', code: null, message: null };
    } catch (x) {
      if (!(x instanceof LedgerError) || x.code === 'record_broken') throw x;
      const code = x.code === 'not_supported' ? 'invalid_payload' : x.code;
      this.s.tx(() => { row('rejected', code, x.message); advance(); });
      log('warn', 'pos_rejected', { id: e.id, code });
      return { id: e.id, status: 'rejected', code, message: x.message };
    }
  }
  post(dev, e, also) {
    if (!intsOnly(e.payload)) fail('invalid_payload', 'Amounts must be whole numbers');
    const t = Date.parse(e.occurred_at);
    if (typeof e.occurred_at !== 'string' || Number.isNaN(t) || t > Date.now() + 864e5) fail('invalid_payload', 'The time is not valid');
    const make = POST[e.type] ?? fail('unknown_type', `Unknown event ${e.type}`), claims = [];
    const p = make(e.payload ?? {}, { e, date: localDate(new Date(t), this.cfg.timeZone), pos: { device: dev.id, name: dev.name, cashier: String(e.payload?.cashier ?? '').slice(0, 60) }, pays: (l, credit) => this.payments(dev, l, credit, claims) });
    const done = () => { for (const c of claims) this.s.run('UPDATE collections SET claimed=? WHERE id=?', e.id, c); also(); };
    if (!p) return this.s.tx(done);
    this.s.commit({ id: e.id, type: 'doc.post', at: new Date(t).toISOString(), by: `MobiPOS ${dev.name}`, payload: p }, done);
  }
  /** Account sales become credit: the ledger treats whatever is not paid as owed. */
  payments(dev, list, credit, claims) {
    if (!Array.isArray(list)) fail('invalid_payload', 'Payments are missing');
    const out = [];
    for (const x of list) {
      if (!x || !Number.isSafeInteger(x.amount) || x.amount <= 0) { if (x?.amount === 0) continue; fail('invalid_payload', 'A payment amount is not valid'); }
      if (x.method === 'account') { credit.v += x.amount; continue; }
      const acct = Object.hasOwn(METHOD_ACCOUNT, x.method) ? METHOD_ACCOUNT[x.method] : fail('invalid_payload', 'Unknown payment method');
      const ref = [x.provider, x.reference].filter((v) => typeof v === 'string' && v).join(' ').slice(0, 120) || null;
      let y = { acct, amount: x.amount, ref, ...(x.method !== 'cash' ? { unverified: true } : {}) };
      const c = x.collection_id && this.s.get("SELECT * FROM collections WHERE id=? AND device=? AND amount=? AND status='confirmed' AND claimed IS NULL", String(x.collection_id), dev.id, x.amount);
      if (c && !claims.includes(c.id)) { claims.push(c.id); y = { acct, amount: x.amount, fee: c.fee, ref: c.txn }; }
      out.push(y);
    }
    return out;
  }

  /** MRA numbers for sales and refunds that tills have sent. A till that was paired again still gets its older ones. */
  fiscal(ids) {
    const l = String(ids ?? '').split(',').filter(Boolean);
    if (!l.length || l.length > 50 || !l.every((i) => UUID.test(i))) throw new HttpError(400, 'invalid_payload', 'Ask for 1 to 50 event ids');
    return { results: this.eis.forDocs(l.filter((i) => this.s.get("SELECT 1 FROM pos_events WHERE id=? AND status='accepted' AND type IN ('sale.completed','sale.refunded')", i))) };
  }

  /* ---------- review ---------- */
  rejected() { return this.s.all("SELECT e.id, e.type, e.code, e.message, e.at, e.box, d.name device FROM pos_events e JOIN devices d ON d.id=e.device WHERE e.status='rejected' ORDER BY e.at LIMIT 100").map(({ box, ...r }) => ({ ...r, event: this.s.unbox(`pos:${r.id}`, box) })); }
  retry(id) {
    const r = this.s.get("SELECT * FROM pos_events WHERE id=? AND status='rejected'", id);
    if (!r) throw new HttpError(404, 'not_found', 'Nothing to retry');
    this.post(this.s.get('SELECT * FROM devices WHERE id=?', r.device), this.s.unbox(`pos:${id}`, r.box), () => this.s.run("UPDATE pos_events SET status='accepted', code=NULL, message=NULL WHERE id=?", id));
  }
  alerts() {
    const out = [], n = this.s.get("SELECT count(*) n FROM pos_events WHERE status='rejected'").n;
    if (n) out.push({ id: 'pos-rejected', level: 'high', title: `${n} till ${n === 1 ? 'entry needs' : 'entries need'} review`, detail: 'MobiPOS sent something the books could not accept.', go: 'mobipos' });
    for (const c of this.s.all("SELECT c.*, d.name dn FROM collections c JOIN devices d ON d.id=c.device WHERE c.status='confirmed' AND c.claimed IS NULL AND c.confirmed<?", Date.now() - 10 * 60e3)) out.push({ id: `unclaimed:${c.id}`, level: 'high', title: 'A customer paid, but the till has no sale', detail: `${c.dn}, transaction ${c.txn}. The till may have stopped before the sale was finished.`, go: 'mobipos' });
    return out;
  }
}
const reply = (id, k) => (k.status === 'accepted' ? { id, status: 'duplicate', code: null, message: null } : { id, status: 'rejected', code: k.code, message: k.message });
const lines = (l) => (Array.isArray(l) ? l.map((x) => ({ item: x?.product_id ?? null, name: x?.name, qty: x?.qty, price: x?.unit_price, discount: x?.discount ?? 0, taxBp: x?.tax_bp ?? 0, tax: x?.tax, total: x?.total })) : fail('invalid_payload', 'The lines are missing'));
const POST = {
  'sale.completed'(p, c) {
    const credit = { v: 0 }, pays = c.pays(p.payments, credit);
    if (credit.v && !p.customer_id) fail('customer_required', 'An account sale needs a customer');
    if (pays.reduce((t, x) => t + x.amount, 0) + credit.v !== p.total) fail('totals_mismatch', 'The payments do not add up to the total');
    return { kind: 'sale', date: c.date, party: p.customer_id ?? null, lines: lines(p.lines), subtotal: p.subtotal, tax: p.tax, total: p.total, payments: pays, ref: p.sale_no ?? null, pos: c.pos };
  },
  'sale.refunded'(p, c) {
    const credit = { v: 0 }, pays = c.pays(p.payments, credit);
    if (pays.reduce((t, x) => t + x.amount, 0) + credit.v !== p.total) fail('totals_mismatch', 'The payments do not add up to the total');
    return { kind: 'refund', date: c.date, sale: p.sale_event_id, restock: !!p.restock, reason: [p.refund_no, p.reason].filter(Boolean).join(': ').slice(0, 500) || null, lines: lines(p.lines), subtotal: p.subtotal, tax: p.tax, total: p.total, payments: pays, pos: c.pos };
  },
  'shift.opened': () => null,
  'cash.moved'(p, c) {
    if (!['in', 'out'].includes(p.direction)) fail('invalid_payload', 'The direction is not valid');
    return { kind: 'transfer', date: c.date, from: p.direction === 'in' ? '1090' : '1000', to: p.direction === 'in' ? '1000' : '1090', amount: p.amount, memo: `${c.pos.name}: ${p.reason ?? 'no reason given'}`.slice(0, 500), pos: c.pos };
  },
  'shift.closed'(p, c) {
    for (const k of ['expected', 'counted', 'difference']) if (!Number.isSafeInteger(p[k])) fail('invalid_payload', 'The till count is not valid');
    if (p.counted - p.expected !== p.difference) fail('totals_mismatch', 'The till count does not add up');
    return p.difference ? { kind: 'tillcount', date: c.date, difference: p.difference, counted: p.counted, expected: p.expected, memo: `${c.pos.name}, ${c.pos.cashier}`, pos: c.pos } : null;
  },
};
