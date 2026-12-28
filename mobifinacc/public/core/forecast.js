// Cash and stock forecasts. Deterministic, so the same books always give the same forecast and
// every figure can be explained. Known dates come from invoices and bills; the rest is run rate.
import { addDays, daysBetween } from './num.js';
import { openAmount } from './ledger.js';
import { cashTotal, openInvoices, lateness } from './reports.js';

const LOOKBACK = 56;
const EVERYDAY = ['purchase', 'sale', 'refund', 'income', 'count'];
/** Net cash per day for some kinds of entry. By default day-to-day trade: transfers, owner money and settling invoices are left out. */
export function dailyCash(s, at, days = LOOKBACK, kinds = EVERYDAY) {
  const start = addDays(at, -days), out = new Map();
  let first = null;
  for (const e of s.journal) {
    if (!first || e.date < first) first = e.date;
    if (e.date <= start || e.date > at || !kinds.includes(s.docs[e.doc]?.kind)) continue;
    const v = e.lines.reduce((t, l) => t + (s.accounts[l.a].money ? l.v : 0), 0);
    if (v) out.set(e.date, (out.get(e.date) ?? 0) + v);
  }
  const from = first && first > addDays(start, 1) ? first : addDays(start, 1), n = first ? Math.max(0, daysBetween(from, at) + 1) : 0;
  return Array.from({ length: n }, (_, i) => ({ date: addDays(from, i), v: out.get(addDays(from, i)) ?? 0 }));
}
export function cashForecast(s, at, days = 30, extra = []) {
  const hist = dailyCash(s, at), n = hist.length, mean = n ? hist.reduce((t, d) => t + d.v, 0) / n : 0;
  // Weekday pattern needs at least four of each weekday to mean anything.
  const wd = Array(7).fill(mean);
  if (n >= 28) for (let k = 0; k < 7; k++) { const x = hist.filter((d) => new Date(d.date).getUTCDay() === k); if (x.length) wd[k] = x.reduce((t, d) => t + d.v, 0) / x.length; }
  const resid = hist.map((d) => d.v - wd[new Date(d.date).getUTCDay()]), sd = n > 2 ? Math.sqrt(resid.reduce((t, r) => t + r * r, 0) / (n - 1)) : 0;
  const due = new Map(), add = (date, v, label) => { const k = date <= at ? addDays(at, 1) : date; due.set(k, [...(due.get(k) ?? []), { v, label, known }]); };
  let known = true;
  for (const d of openInvoices(s, 'sale')) {
    const late = lateness(s, d.party) ?? 0;
    // Already later than usual: assume another week, not tomorrow.
    let when = addDays(d.due, late);
    if (when <= at) when = addDays(at, 7);
    add(when, openAmount(d), `${s.parties[d.party].name} pays ${d.no}`);
  }
  for (const d of openInvoices(s, 'purchase')) add(d.due, -openAmount(d), `Pay ${s.parties[d.party].name} ${d.no}`);
  // Bills not received yet are as real as the ones on file. Past the known ones, credit trade goes on at its usual pace.
  const pace = (kind) => (n < 14 ? 0 : dailyCash(s, at, LOOKBACK, [kind]).reduce((t, d) => t + d.v, 0) / n), side = [{ rate: pace('receipt'), sign: 1, known: 0, done: 0 }, { rate: pace('payment'), sign: -1, known: 0, done: 0 }];
  known = false;
  for (const x of extra) add(x.date, x.v, x.label);
  let v = cashTotal(s);
  const points = [{ date: at, v, lo: v, hi: v, events: [] }];
  for (let i = 1; i <= days; i++) {
    const date = addDays(at, i), ev = due.get(date) ?? [];
    v += wd[new Date(date).getUTCDay()];
    for (const e of ev) if (e.known) side[e.v > 0 ? 0 : 1].known += e.v; else v += e.v;
    for (const k of side) { const to = k.sign * Math.max(k.sign * k.known, k.sign * k.rate * i, 0); v += to - k.done; k.done = to; }
    const band = 1.28 * sd * Math.sqrt(i); // about 8 in 10
    points.push({ date, v: Math.round(v), lo: Math.round(v - band), hi: Math.round(v + band), events: ev });
  }
  const low = points.reduce((a, b) => (b.v < a.v ? b : a)), below = points.find((p) => p.v < (s.org?.minCash ?? 0));
  return { points, daysOfHistory: n, perDay: Math.round(mean), usualIn: Math.round(side[0].rate * 30), usualOut: Math.round(-side[1].rate * 30), low, below: below ?? null, end: points.at(-1), rough: n < 14 };
}
export function stockForecast(s, at, days = 28) {
  const start = addDays(at, -days), out = [];
  for (const it of Object.values(s.items)) {
    if (!it.track || !it.active) continue;
    const mv = it.moves.filter((m) => m.date > start && m.date <= at && ['sale', 'refund'].includes(s.docs[m.doc].kind) && !s.docs[m.doc].voided);
    const sold = -mv.reduce((t, m) => t + m.qty, 0), first = it.moves[0]?.date, span = first ? Math.min(days, Math.max(1, daysBetween(first, at) + 1)) : days;
    const perDay = Math.max(0, sold / span), cover = perDay ? Math.max(0, it.qty) / perDay : null;
    const need = perDay * it.lead + it.reorder, low = it.qty <= it.reorder || (cover != null && cover <= it.lead);
    // Enough for the delivery time plus two weeks, in whole units.
    const order = low ? Math.max(0, Math.ceil((perDay * (it.lead + 14) + it.reorder - it.qty) / 1000) * 1000) : 0;
    out.push({ item: it, perDay, cover, low, need, order, cost: Math.round((order * it.lastCost) / 1000), outOn: cover == null ? null : addDays(at, Math.floor(cover)) });
  }
  return out.sort((a, b) => (a.cover ?? 1e9) - (b.cover ?? 1e9));
}
