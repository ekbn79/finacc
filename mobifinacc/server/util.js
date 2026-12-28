export const log = (level, msg, x = {}) => console[level === 'error' ? 'error' : 'log'](JSON.stringify({ at: new Date().toISOString(), level, msg, ...x }));
export const localDate = (d, timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
export class HttpError extends Error { constructor(status, code, message, extra) { super(message); Object.assign(this, { status, code, extra }); } }
export class Limiter {
  constructor(max, ms) { this.max = max; this.ms = ms; this.m = new Map(); }
  blocked(k) { const r = this.m.get(k); return !!r && r.until > Date.now() && r.n >= this.max; }
  hit(k) {
    if (this.m.size > 20000) for (const [x, r] of this.m) if (r.until <= Date.now()) this.m.delete(x);
    const r = this.m.get(k); if (!r || r.until <= Date.now()) this.m.set(k, { n: 1, until: Date.now() + this.ms }); else r.n++;
  }
  clear(k) { this.m.delete(k); }
  /** Counts this call and says whether it is over the limit. */
  over(k) { const b = this.blocked(k); this.hit(k); return b; }
}
