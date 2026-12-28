// The till: an append-only event log, everything the screens show derived from it, and the sync engine.
import { ZERO_HASH, buildLine, buildRefundLines, hashEvent, stockDeltas, sumLines } from './core.js';
import { ApiError } from './api.js';

const BATCH = 50;
/** manual: the owner reports it to the MRA by hand. not_required: made before the MRA was connected. */
const FISCAL_FINAL = ['issued', 'failed', 'manual', 'not_required'];
const chains = new Map();
/** Runs fn alone, across tabs where the browser has Web Locks, otherwise within this page. */
function exclusive(name, fn) {
  const prev = chains.get(name) || Promise.resolve();
  const run = prev.then(async () => {
    let entered = false;
    const inner = () => { entered = true; return fn(); };
    try { return globalThis.navigator?.locks ? await navigator.locks.request('mobipos-' + name, inner) : await inner(); }
    catch (e) { if (entered) throw e; return inner(); }
  });
  chains.set(name, run.catch(() => {}));
  return run;
}

export class Pos extends EventTarget {
  constructor(store, makeApi) {
    super();
    Object.assign(this, { store, makeApi, events: [], products: new Map(), customers: new Map(), device: null, staff: [],
      sync: { state: 'idle', error: null, code: null, at: null } });
  }
  changed() { this.dispatchEvent(new Event('change')); }

  async load() {
    const [events, products, customers, device, staff, at] = await Promise.all([this.store.all('events'), this.store.all('products'),
      this.store.all('customers'), this.store.meta('device'), this.store.meta('staff'), this.store.meta('synced_at')]);
    this.events = events.sort((a, b) => a.n - b.n);
    this.products = new Map(products.map(p => [p.id, p]));
    this.customers = new Map(customers.map(c => [c.id, c]));
    this.device = device || null;
    this.staff = staff || [];
    this.sync.at = at || null;
    this.changed();
  }

  // ---- reading ----
  get pending() { return this.events.filter(e => e.status === 'pending'); }
  get rejected() { return this.events.filter(e => e.status === 'rejected'); }
  get sales() { return this.events.filter(e => e.type === 'sale.completed'); }
  /** Sales and refunds that the tax authority has not numbered yet. */
  get unfiscal() {
    return this.device?.business.fiscal ? this.events.filter(e => e.type.startsWith('sale.') && e.status !== 'rejected' && !FISCAL_FINAL.includes(e.fiscal?.status)) : [];
  }
  refundsOf(saleId) { return this.events.filter(e => e.type === 'sale.refunded' && e.payload.sale_event_id === saleId).map(e => e.payload); }
  /** What the books last reported, less what this till has sold and not sent yet. */
  stockOf(id) {
    let s = this.products.get(id)?.stock ?? 0;
    for (const e of this.pending) for (const [pid, d] of stockDeltas(e)) if (pid === id) s += d;
    return s;
  }
  owedBy(id) {
    let b = this.customers.get(id)?.balance ?? 0;
    for (const e of this.pending) b += accountDelta(e, id);
    return b;
  }
  /** A limit of 0 in the books means that no limit is set. */
  creditLeft(id) {
    const c = this.customers.get(id);
    return c?.credit_limit ? Math.max(0, c.credit_limit - this.owedBy(id)) : Infinity;
  }
  get shift() {
    const at = this.events.findLastIndex(e => e.type === 'shift.opened' || e.type === 'shift.closed');
    if (at < 0 || this.events[at].type === 'shift.closed') return null;
    const open = this.events[at], s = { id: open.payload.shift_id, cashier: open.payload.cashier, opened_at: open.occurred_at,
      float: open.payload.float, in: 0, out: 0, sales: 0, refunds: 0, count: 0, by: {} };
    for (const e of this.events.slice(at + 1)) {
      const p = e.payload;
      if (e.type === 'cash.moved') s[p.direction] += p.amount;
      if (e.type === 'sale.completed') { s.sales += p.total; s.count++; for (const x of p.payments) s.by[x.method] = (s.by[x.method] || 0) + x.amount; }
      if (e.type === 'sale.refunded') { s.refunds += p.total; for (const x of p.payments) s.by[x.method] = (s.by[x.method] || 0) - x.amount; }
    }
    s.expected = s.float + s.in - s.out + (s.by.cash || 0);
    return s;
  }

  // ---- writing ----
  append(type, build) {
    return exclusive('log', async () => {
      await this.refreshLog();
      const payload = build();
      const head = await this.store.meta('head') || { seq: 0, hash: ZERO_HASH, n: 0 };
      const ev = { id: crypto.randomUUID(), device_id: this.device.id, seq: head.seq + 1, type,
        occurred_at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), payload, prev_hash: head.hash };
      if (payload.sale_no === null) payload.sale_no = this.docNo('S', ev.seq);
      if (payload.refund_no === null) payload.refund_no = this.docNo('R', ev.seq);
      ev.hash = await hashEvent(ev);
      const rec = { ...ev, n: head.n + 1, status: 'pending', code: null };
      await this.store.commit([['events', rec], ['meta', { key: 'head', value: { seq: ev.seq, hash: ev.hash, n: rec.n } }]]);
      this.events.push(rec);
      this.changed();
      return rec;
    });
  }
  /** Another tab may have written since this one loaded. */
  async refreshLog() {
    const head = await this.store.meta('head');
    if ((head?.n || 0) !== (this.events.at(-1)?.n || 0)) this.events = (await this.store.all('events')).sort((a, b) => a.n - b.n);
  }
  docNo(kind, seq) { return `${this.device.prefix}-${kind}${String(seq).padStart(6, '0')}`; }
  needShift() { const s = this.shift; if (!s) throw new Error('Open a shift first'); return s; }

  sell({ cashier, customer_id = null, cart, payments }) {
    return this.append('sale.completed', () => {
      this.needShift();
      if (!cart.length) throw new Error('The basket is empty');
      const lines = cart.map(c => {
        const p = this.products.get(c.product_id);
        if (!p) throw new Error('An item is no longer in the catalogue');
        return buildLine({ ...p, price: c.price ?? p.price }, c.qty, c.discount || 0);
      });
      const sums = sumLines(lines);
      const paid = payments.reduce((s, p) => s + p.amount, 0);
      if (paid !== sums.total) throw new Error('The payments do not add up to the total');
      if (payments.some(p => !Number.isSafeInteger(p.amount) || p.amount < 0 || (p.amount === 0 && sums.total > 0))) throw new Error('A payment amount is not valid');
      const onAccount = payments.filter(p => p.method === 'account').reduce((s, p) => s + p.amount, 0);
      if (onAccount) {
        const c = this.customers.get(customer_id);
        if (!c) throw new Error('Choose a customer to sell on account');
        if (onAccount > this.creditLeft(c.id)) throw new Error(`${c.name} would go over their credit limit`);
      }
      return { sale_no: null, cashier, customer_id, lines, ...sums,
        payments: payments.map(p => ({ method: p.method, amount: p.amount, provider: p.provider || null, reference: p.reference || null,
          collection_id: p.collection_id || null,
          status: p.method === 'cash' || p.method === 'account' || p.collection_id ? 'confirmed' : 'unverified' })) };
    });
  }
  refund({ sale_id, asked, method, reference = null, reason, restock, cashier }) {
    return this.append('sale.refunded', () => {
      const s = this.needShift();
      const sale = this.events.find(e => e.id === sale_id && e.type === 'sale.completed');
      if (!sale) throw new Error('That sale is not on this till');
      const lines = buildRefundLines(sale.payload, this.refundsOf(sale_id), asked), sums = sumLines(lines);
      if (method === 'cash' && sums.total > s.expected) throw new Error('There is not enough cash in the drawer');
      if (method === 'account' && !sale.payload.customer_id) throw new Error('This sale has no customer account');
      return { refund_no: null, sale_event_id: sale_id, customer_id: sale.payload.customer_id, cashier, reason, restock, lines, ...sums,
        payments: [{ method, amount: sums.total, reference, status: method === 'cash' || method === 'account' ? 'confirmed' : 'unverified' }] };
    });
  }
  openShift(cashier, float) {
    return this.append('shift.opened', () => {
      if (this.shift) throw new Error('A shift is already open');
      return { shift_id: crypto.randomUUID(), cashier, float };
    });
  }
  moveCash(cashier, direction, amount, reason) {
    return this.append('cash.moved', () => {
      const s = this.needShift();
      if (!(amount > 0)) throw new Error('Enter an amount');
      if (direction === 'out' && amount > s.expected) throw new Error('There is not enough cash in the drawer');
      return { shift_id: s.id, direction, amount, reason, cashier };
    });
  }
  closeShift(cashier, counted) {
    return this.append('shift.closed', () => {
      const s = this.needShift();
      return { shift_id: s.id, cashier, expected: s.expected, counted, difference: counted - s.expected };
    });
  }
  async setStaff(staff) { await this.store.commit([['meta', { key: 'staff', value: staff }]]); this.staff = staff; this.changed(); }

  // ---- pairing and sync ----
  async pair(server, code, device_name) {
    const r = await this.makeApi(server, null).pair(code.replace(/[\s-]/g, '').toUpperCase(), device_name);
    await exclusive('sync', () => exclusive('log', async () => {
      await this.refreshLog();
      if (this.device && this.device.business.id !== r.business.id && this.events.length) throw new Error('This till holds sales of another business');
      const device = { id: r.device_id, token: r.token, server, name: device_name, business: r.business,
        prefix: device_name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'TILL' };
      // Unsent sales move to the new device's chain. They keep their ids, so none can post twice.
      let head = { seq: 0, hash: ZERO_HASH, n: this.events.at(-1)?.n || 0 };
      const moved = [];
      for (const e of this.pending) {
        const ev = { ...e, device_id: device.id, seq: head.seq + 1, prev_hash: head.hash };
        ev.hash = await hashEvent(ev);
        head = { ...head, seq: ev.seq, hash: ev.hash };
        moved.push(ev);
      }
      await this.store.commit([...moved.map(e => ['events', e]), ['meta', { key: 'device', value: device }],
        ['meta', { key: 'head', value: head }], ['meta', { key: 'cursor', value: null }]]);
    }));
    await this.load();
    return this.syncNow();
  }

  syncNow() {
    if (!this.device) return Promise.resolve(false);
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      let ok;
      do { this.again = false; ok = await exclusive('sync', () => this.syncOnce()); } while (ok && this.again);
      return ok;
    })().finally(() => { this.running = null; });
    return this.running;
  }
  async syncOnce() {
    Object.assign(this.sync, { state: 'busy' });
    this.changed();
    try {
      const api = this.makeApi(this.device.server, this.device.token);
      await this.push(api);
      await this.pull(api);
      await this.fetchFiscal(api);
      const at = new Date().toISOString();
      await this.store.commit([['meta', { key: 'synced_at', value: at }]]);
      this.sync = { state: 'idle', error: null, code: null, at };
      this.changed();
      return true;
    } catch (e) {
      const code = e instanceof ApiError ? e.code : e.name === 'NetworkError' || e.constructor.name === 'NetworkError' ? 'offline' : 'internal';
      this.sync = { ...this.sync, state: code === 'offline' ? 'offline' : 'error', error: e.message, code };
      if (code === 'internal') console.error(e);
      this.changed();
      return false;
    }
  }
  async push(api) {
    this.events = (await this.store.all('events')).sort((a, b) => a.n - b.n);
    let rewound = false;
    for (;;) {
      const batch = this.pending.slice(0, BATCH);
      if (!batch.length) return;
      let r;
      try {
        r = await api.events(batch.map(({ id, device_id, seq, type, occurred_at, payload, prev_hash, hash }) =>
          ({ id, device_id, seq, type, occurred_at, payload, prev_hash, hash })));
      } catch (e) {
        // The books are behind this till, for example restored from a backup: send again from where they are.
        if (e.code !== 'sequence_gap' || rewound || !Number.isSafeInteger(e.body?.last_seq)) throw e;
        rewound = true;
        const back = this.events.filter(x => x.device_id === this.device.id && x.seq > e.body.last_seq && x.status !== 'pending');
        if (!back.length) throw e;
        for (const x of back) x.status = 'pending';
        await this.store.commit(back.map(x => ['events', x]));
        continue;
      }
      const byId = new Map(batch.map(e => [e.id, e])), writes = [], touched = new Set(), people = new Set();
      for (const res of r.results || []) {
        const e = byId.get(res.id);
        if (!e || !['accepted', 'duplicate', 'rejected'].includes(res.status)) continue;
        byId.delete(res.id);
        e.status = res.status === 'rejected' ? 'rejected' : 'synced';
        e.code = res.status === 'rejected' ? res.message || res.code || 'Rejected' : null;
        writes.push(['events', e]);
        if (e.status === 'rejected') continue;
        // Keep shelf stock and balances right between this reply and the next catalogue.
        for (const [pid, d] of stockDeltas(e)) { const p = this.products.get(pid); if (p) { p.stock += d; touched.add(p); } }
        const c = this.customers.get(e.payload.customer_id);
        if (c) { c.balance += accountDelta(e, c.id); people.add(c); }
      }
      if (byId.size) throw new ApiError(200, 'incomplete_reply', 'The accounting app did not answer for every sale');
      for (const p of touched) writes.push(['products', p]);
      for (const c of people) writes.push(['customers', c]);
      await this.store.commit(writes);
      this.changed();
    }
  }
  /** The accounting app submits to the MRA; the till only collects the numbers for its receipts. */
  async fetchFiscal(api) {
    const want = this.unfiscal.filter(e => e.status === 'synced');
    for (let i = 0; i < want.length; i += 50) {
      const part = new Map(want.slice(i, i + 50).map(e => [e.id, e])), r = await api.fiscal([...part.keys()]), writes = [];
      for (const { id, status, invoice_number = null, verify_url = null, issued_at = null, message = null } of r.results || []) {
        const e = part.get(id);
        if (!e || !(status === 'pending' || FISCAL_FINAL.includes(status))) continue;
        e.fiscal = { status, invoice_number, verify_url, issued_at, message, mode: this.device.business.fiscal };
        writes.push(['events', e]);
      }
      await this.store.commit(writes);
    }
  }
  api() { return this.makeApi(this.device.server, this.device.token); }
  async pull(api) {
    const r = await api.catalog(await this.store.meta('cursor'));
    const extra = [];
    if (r.full) {
      // A full catalogue replaces ours: what it leaves out is no longer sold.
      const keepP = new Set(r.products.map(p => p.id)), keepC = new Set(r.customers.map(c => c.id));
      for (const p of this.products.values()) if (!keepP.has(p.id)) { p.active = false; extra.push(['products', p]); }
      for (const c of this.customers.values()) if (!keepC.has(c.id)) { c.active = false; extra.push(['customers', c]); }
    }
    if (r.business) { this.device = { ...this.device, business: r.business }; extra.push(['meta', { key: 'device', value: this.device }]); }
    await this.store.commit([...extra, ...r.products.map(p => ['products', p]), ...r.customers.map(c => ['customers', c]),
      ['meta', { key: 'cursor', value: r.cursor }]]);
    for (const p of r.products) this.products.set(p.id, p);
    for (const c of r.customers) this.customers.set(c.id, c);
  }
}

function accountDelta(e, customerId) {
  if (e.payload.customer_id !== customerId || !e.payload.payments) return 0;
  const sum = e.payload.payments.filter(p => p.method === 'account').reduce((s, p) => s + p.amount, 0);
  return e.type === 'sale.completed' ? sum : -sum;
}
