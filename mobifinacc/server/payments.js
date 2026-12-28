import { GatewayError, referenceFor } from './gateway.js';
import { newId } from '../public/core/chain.js';
import { LedgerError } from '../public/core/num.js';
import { localDate, log } from './util.js';

const EXPIRE = 15 * 60e3, FORGET = 48 * 3600e3;
/** Gateway money, for requests made in the app and for tills. Settlement is recorded once, by whoever sees it first. */
export class Payments {
  constructor(store, gateway, cfg) { this.s = store; this.g = gateway; this.cfg = cfg; this.links = new Map(); this.sending = new Set(); }
  now() { return new Date().toISOString(); }
  async request(p, by) {
    const id = p.id;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new LedgerError('invalid_payload', 'The request needs an id');
    const known = this.s.state.payments[id];
    if (known) return this.view(id);
    if (p.dir === 'out' && p.channel === 'bank') throw new LedgerError('not_supported', 'MobiPeya cannot send bank transfers yet. Use the bank transfer file instead');
    if (p.dir === 'out' && !this.g.payouts) throw new LedgerError('not_supported', 'Payouts are not set up on the server');
    this.s.commit({ id, type: 'pay.request', at: this.now(), by, payload: { dir: p.dir, channel: 'mobile', operator: p.operator ?? null, to: p.to || 'QR code', party: p.party, doc: p.doc ?? null, amount: p.amount, test: this.g.mode !== 'live' } });
    try {
      if (p.dir === 'in') this.links.set(id, await this.g.collect({ id, amount: p.amount, reference: referenceFor(id) }));
      else {
        this.sending.add(id);
        const r = await this.g.payout({ id, to: p.to, amount: p.amount });
        this.settle(id, { status: 'success', ref: r.id, fee: r.fee });
      }
    } catch (e) {
      if (!(e instanceof GatewayError)) throw e;
      // A payout that may have gone through stays pending. Sending again could pay twice.
      if (e.final || p.dir === 'in') this.settle(id, { status: 'failed', error: e.message });
      else log('warn', 'payout_unknown', { id });
    } finally { this.sending.delete(id); }
    return this.view(id);
  }
  settle(id, r, by = this.g.name) {
    this.s.commit({ id: newId(), type: 'pay.settle', at: this.now(), by, payload: { request: id, date: this.openDate(), status: r.status, ref: r.ref ?? null, fee: r.fee ?? 0, error: r.error ?? null } });
    this.links.delete(id);
  }
  /** Money that arrives while today is already closed is recorded on the first open day. */
  openDate() { const d = localDate(new Date(), this.cfg.timeZone), l = this.s.state.lockedThrough; return l && d <= l ? new Date(Date.parse(l) + 864e5).toISOString().slice(0, 10) : d; }
  async view(id) {
    const p = this.s.state.payments[id];
    if (p?.status === 'pending' && p.dir === 'in' && !this.links.has(id)) try { this.links.set(id, await this.g.collect({ id, amount: p.amount, reference: referenceFor(id) })); } catch { /* shown without its code */ }
    return { ...p, reference: referenceFor(id), ...(this.links.get(id) ?? {}) };
  }
  /** An owner has looked at the provider's own records and says what happened. */
  resolve(id, status, ref, by) {
    if (this.sending.has(id)) throw new LedgerError('invalid_payload', 'It is still being sent. Try again in a minute');
    if (status === 'success' && !ref) throw new LedgerError('invalid_payload', "Enter the provider's transaction number");
    this.settle(id, { status, ref, error: status === 'failed' ? 'Marked as not paid' : null }, by);
  }

  /* ---------- tills ---------- */
  async collectForTill(device, p) {
    const old = this.s.get('SELECT * FROM collections WHERE id=?', p.id);
    if (old) { if (old.device !== device.id || old.amount !== p.amount) throw new LedgerError('invalid_payload', 'That collection id is already used'); return old; }
    const reference = referenceFor(p.id);
    this.s.run("INSERT INTO collections(id,device,amount,reference,provider,status,created) VALUES(?,?,?,?,?,'pending',?)", p.id, device.id, p.amount, reference, p.provider ?? null, Date.now());
    try { const l = await this.g.collect({ id: p.id, amount: p.amount, reference }); this.s.run('UPDATE collections SET qr=?, url=? WHERE id=?', l.qr, l.url, p.id); } catch (e) {
      if (!(e instanceof GatewayError)) throw e;
      this.s.run("UPDATE collections SET status='failed', message=? WHERE id=?", e.message, p.id);
    }
    return this.s.get('SELECT * FROM collections WHERE id=?', p.id);
  }
  /** One pass over everything unpaid. Late money is still noticed for two days after a till gave up on it. */
  async poll() {
    if (this.busy || !this.s.lead()) return; this.busy = true;
    try {
      const now = Date.now();
      for (const p of Object.values(this.s.state.payments)) {
        if (p.status !== 'pending' || p.dir !== 'in') continue;
        if (now - Date.parse(p.at) > FORGET) { this.settle(p.id, { status: 'failed', error: 'Not paid within two days' }); continue; }
        const r = await this.g.check(referenceFor(p.id), p.amount);
        if (r && this.s.state.payments[p.id].status === 'pending') this.settle(p.id, { status: 'success', ref: r.id, fee: r.fee });
      }
      for (const c of this.s.all("SELECT * FROM collections WHERE status<>'confirmed' AND created>?", now - FORGET)) {
        const r = c.qr ? await this.g.check(c.reference, c.amount) : null;
        if (r) this.s.run("UPDATE collections SET status='confirmed', txn=?, fee=?, provider=?, message=NULL, confirmed=? WHERE id=?", r.id, r.fee, r.provider, now, c.id);
        else if (c.status === 'pending' && now - c.created > EXPIRE) this.s.run("UPDATE collections SET status='failed', message='Not paid within 15 minutes' WHERE id=?", c.id);
      }
      this.error = null;
    } catch (e) { if (!(e instanceof GatewayError)) throw e; this.error = e.message; } finally { this.busy = false; }
  }
  waiting() { return Object.values(this.s.state.payments).some((p) => p.status === 'pending' && p.dir === 'in') || !!this.s.get("SELECT 1 FROM collections WHERE status<>'confirmed' AND qr IS NOT NULL AND created>?", Date.now() - FORGET); }
  start() {
    let n = 0;
    this.timer = setInterval(() => {
      // Every 5 s while someone is likely to be paying, once a minute after that.
      const fresh = Object.values(this.s.state.payments).some((p) => p.status === 'pending' && Date.now() - Date.parse(p.at) < EXPIRE) || this.s.get("SELECT 1 FROM collections WHERE status='pending'");
      if ((fresh || ++n % 12 === 0) && this.waiting()) this.poll().catch((e) => log('error', 'payment_poll', { error: e.stack }));
    }, 5000).unref();
  }
}
