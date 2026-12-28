// A small stand-in for the EKBN MobiFinAcc App side of the sync API. It powers the sample shop and the
// tests. It is not the accounting app: it keeps only what is needed to check that MobiPOS syncs correctly.
import { ZERO_HASH, buildLine, hashEvent, stockDeltas, sumLines } from './core.js';
import { ApiError, NetworkError } from './api.js';

const ACCOUNTS = { cash: 'Cash', mobile_money: 'Mobile money clearing', eft: 'EFT clearing', card: 'Card clearing', account: 'Receivables' };

export class StandIn {
  constructor(shop, saved) {
    this.s = saved || { business: shop.business, codes: shop.codes, collections: {}, devices: {}, events: {}, journal: [], version: 1,
      products: shop.products.map(p => ({ ...p, v: 1 })), customers: shop.customers.map(c => ({ ...c, v: 1 })) };
  }
  pair(code, name) {
    if (!this.s.codes.includes(code)) throw new ApiError(400, 'invalid_code', 'That code is wrong or has expired');
    this.s.codes = this.s.codes.filter(c => c !== code);
    const id = crypto.randomUUID(), token = crypto.randomUUID() + crypto.randomUUID();
    this.s.devices[token] = { id, name, seq: 0, hash: ZERO_HASH, revoked: false };
    return { device_id: id, token, business: this.s.business };
  }
  auth(token) {
    const d = this.s.devices[token];
    if (!d) throw new ApiError(401, 'unauthorized', 'This till is not connected');
    if (d.revoked) throw new ApiError(401, 'device_revoked', 'This till was disconnected by the owner');
    return d;
  }
  catalog(token, since) {
    this.auth(token);
    const after = Number(since) || 0, pick = list => list.filter(x => x.v > after).map(({ v, ...x }) => x);
    return { cursor: String(this.s.version), full: !after, business: this.s.business, products: pick(this.s.products), customers: pick(this.s.customers) };
  }
  async events(token, list) {
    const d = this.auth(token), results = [];
    if (!Array.isArray(list) || list.length > 100) throw new ApiError(400, 'bad_batch', 'Send up to 100 events');
    for (const ev of list) {
      const known = this.s.events[ev.id];
      const next = ev.device_id === d.id && ev.seq === d.seq + 1;
      if (known && !next) { results.push(known); continue; }
      if (!next) throw new ApiError(409, 'sequence_gap', 'Events are missing', { last_seq: d.seq });
      if (ev.prev_hash !== d.hash || await hashEvent(ev) !== ev.hash) throw new ApiError(409, 'chain_broken', 'The record does not match its seal', { last_seq: d.seq });
      d.seq = ev.seq; d.hash = ev.hash;
      if (known) { results.push(known); continue; }
      const bad = this.check(ev);
      if (!bad) this.post(ev);
      this.s.events[ev.id] = { id: ev.id, status: bad ? 'rejected' : 'duplicate', code: bad ? 'invalid_event' : null, message: bad };
      results.push({ ...this.s.events[ev.id], status: bad ? 'rejected' : 'accepted' });
    }
    return { results, last_seq: d.seq };
  }
  /** Simulated gateway: no money moves. Approves after about five seconds. A phone number ending in 9 is declined. */
  collect(token, r) {
    const d = this.auth(token);
    if (!r.id || !(r.amount > 0)) throw new ApiError(400, 'invalid_collection', 'Check the amount');
    if (r.phone && !/^(\+?265|0)[89]\d{8}$/.test(String(r.phone).replace(/\s/g, ''))) throw new ApiError(400, 'invalid_phone', 'Enter a Malawi mobile number, such as 0991 234 567');
    this.s.collections[r.id] ??= { id: r.id, device_id: d.id, phone: r.phone || '', amount: r.amount, provider: r.provider || 'Airtel Money', at: Date.now(), used: false };
    return this.collection(token, r.id);
  }
  collection(token, id) {
    const d = this.auth(token), c = this.s.collections[id];
    if (!c || c.device_id !== d.id) throw new ApiError(404, 'not_found', 'No such payment request');
    const status = Date.now() - c.at < 5000 ? 'pending' : c.phone.trim().endsWith('9') ? 'failed' : 'confirmed';
    return { id, status, provider: status === 'confirmed' ? c.provider : null, qr_text: status === 'pending' ? 'SIMULATED MobiPeya payment ' + id : null, pay_url: null, reference: status === 'confirmed' ? 'SIM-' + id.slice(0, 8).toUpperCase() : null, message: status === 'failed' ? 'The customer declined or did not answer' : null };
  }
  /** Simulated tax authority: numbers each document about three seconds after it reaches the books. */
  fiscal(token, ids) {
    const d = this.auth(token), out = [];
    for (const id of ids.slice(0, 50)) {
      const f = this.s.fiscal?.[id];
      if (!f || f.device_id !== d.id) continue;
      if (f.manual) { out.push({ id, status: 'manual', invoice_number: null, verify_url: null, issued_at: null, mode: 'simulated', message: 'The owner reports this refund to the MRA.' }); continue; }
      const issued = Date.now() - f.at >= 3000;
      out.push({ id, status: issued ? 'issued' : 'pending', invoice_number: issued ? f.number : null, verify_url: issued ? 'https://example.com/simulated-receipt/' + f.number : null,
        issued_at: issued ? new Date(f.at + 3000).toISOString() : null, mode: 'simulated', message: null });
    }
    return { results: out };
  }
  check(ev) {
    const p = ev.payload;
    if (!ev.type.startsWith('sale.')) return null;
    for (const l of p.lines) {
      if (!this.s.products.some(x => x.id === l.product_id)) return 'Unknown product';
      const want = buildLine({ id: l.product_id, name: l.name, price: l.unit_price, tax_bp: l.tax_bp }, l.qty, l.discount);
      if (want.total !== l.total || want.tax !== l.tax) return 'A line does not add up';
    }
    const s = sumLines(p.lines);
    if (s.total !== p.total || s.tax !== p.tax || s.subtotal !== p.subtotal) return 'The total does not add up';
    if (p.payments.reduce((a, x) => a + x.amount, 0) !== p.total) return 'The payments do not add up';
    if (p.payments.some(x => x.method === 'account') && !this.s.customers.some(c => c.id === p.customer_id)) return 'Unknown customer';
    return null;
  }
  post(ev) {
    const p = ev.payload, lines = [], dr = (a, n) => n && lines.push([a, n, 0]), cr = (a, n) => n && lines.push([a, 0, n]);
    const v = ++this.s.version;
    if (ev.type.startsWith('sale.')) {
      this.s.fiscal ??= {};
      this.s.fiscal[ev.id] = { device_id: ev.device_id, at: Date.now(), manual: ev.type === 'sale.refunded', number: `SIM-B-${String(Object.keys(this.s.fiscal).length + 1).padStart(4, '0')}` };
      const sale = ev.type === 'sale.completed', [a, b] = sale ? [dr, cr] : [cr, dr];
      for (const x of p.payments) {
        a(ACCOUNTS[x.method], x.amount);
        if (x.method === 'account') { const c = this.s.customers.find(c => c.id === p.customer_id); c.balance += sale ? x.amount : -x.amount; c.v = v; }
      }
      b('Sales', p.subtotal); b('VAT output', p.tax);
      let cost = 0;
      for (const [id, delta] of stockDeltas(ev)) {
        const prod = this.s.products.find(x => x.id === id);
        if (!prod.track_stock) continue;
        prod.stock += delta; prod.v = v;
        cost += Math.round(Math.abs(delta) * prod.cost / 1000);
      }
      a('Cost of sales', cost); b('Inventory', cost);
    } else if (ev.type === 'cash.moved') {
      const [a, b] = p.direction === 'in' ? [dr, cr] : [cr, dr];
      a('Cash', p.amount); b('Petty cash and transfers', p.amount);
    } else if (ev.type === 'shift.closed' && p.difference) {
      const [a, b] = p.difference > 0 ? [dr, cr] : [cr, dr];
      a('Cash', Math.abs(p.difference)); b('Cash over and short', Math.abs(p.difference));
    }
    if (lines.length) this.s.journal.push({ id: ev.id, ref: p.sale_no || p.refund_no || p.reason || 'Shift count', at: ev.occurred_at, lines });
  }
}

/** Runs the stand-in inside the page, with a switch that plays the part of the mobile network. */
export class LocalApi {
  static online = true;
  constructor(standin, token, save) { Object.assign(this, { standin, token, save }); }
  async run(fn) {
    await new Promise(r => setTimeout(r, 250));
    if (!LocalApi.online) throw new NetworkError('No mobile network');
    const out = structuredClone(await fn());
    await this.save(this.standin.s);
    return out;
  }
  pair(code, name) { return this.run(() => this.standin.pair(code, name)); }
  catalog(since) { return this.run(() => this.standin.catalog(this.token, since)); }
  collect(r) { return this.run(() => this.standin.collect(this.token, r)); }
  collection(id) { return this.run(() => this.standin.collection(this.token, id)); }
  fiscal(ids) { return this.run(() => this.standin.fiscal(this.token, ids)); }
  events(list) { return this.run(() => this.standin.events(this.token, list)); }
}
