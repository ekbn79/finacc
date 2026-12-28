// Read-only views of the books.
import { openAmount } from './ledger.js';
import { addDays, daysBetween, mulDiv } from './num.js';

const SIGN = { asset: 1, expense: 1, liability: -1, equity: -1, income: -1 };
/** Movement per account between two dates (inclusive), in each account's natural sign. */
export function movements(s, from, to) {
  const m = {};
  for (const e of s.journal) if ((!from || e.date >= from) && (!to || e.date <= to)) for (const l of e.lines) m[l.a] = (m[l.a] ?? 0) + l.v;
  return Object.fromEntries(Object.entries(m).map(([a, v]) => [a, v * SIGN[s.accounts[a].type] || 0]));
}
const rows = (s, m, type) => Object.keys(m).filter((a) => s.accounts[a].type === type && m[a]).sort().map((a) => ({ code: a, name: s.accounts[a].name, v: m[a] }));
const total = (r) => r.reduce((t, x) => t + x.v, 0);

export function profitLoss(s, from, to) {
  const m = movements(s, from, to), income = rows(s, m, 'income'), exp = rows(s, m, 'expense');
  const cos = exp.filter((r) => r.code.startsWith('5')), running = exp.filter((r) => !r.code.startsWith('5'));
  const gross = total(income) - total(cos);
  return { income, cos, running, totalIncome: total(income), gross, net: gross - total(running) };
}
export function balanceSheet(s, at) {
  const m = movements(s, null, at), assets = rows(s, m, 'asset'), liabilities = rows(s, m, 'liability'), equity = rows(s, m, 'equity');
  const profit = total(rows(s, m, 'income')) - total(rows(s, m, 'expense'));
  if (profit) equity.push({ code: '', name: 'Profit to date', v: profit });
  return { assets, liabilities, equity, totalAssets: total(assets), totalLiabilities: total(liabilities), totalEquity: total(equity) };
}
export const trialBalance = (s, at) => {
  const m = {};
  for (const e of s.journal) if (!at || e.date <= at) for (const l of e.lines) m[l.a] = (m[l.a] ?? 0) + l.v;
  return Object.keys(m).sort().filter((a) => m[a]).map((a) => ({ code: a, name: s.accounts[a].name, dr: m[a] > 0 ? m[a] : 0, cr: m[a] < 0 ? -m[a] : 0 }));
};
export function taxReport(s, from, to) {
  const m = movements(s, from, to), out = m[2100] ?? 0, inp = m[1300] ?? 0;
  return { output: out, input: inp, due: out - inp };
}
const live = (s) => s.order.map((i) => s.docs[i]);
export const openInvoices = (s, kind) => live(s).filter((d) => d.kind === kind && openAmount(d) > 0).sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0));
export function aging(s, kind, at) {
  const by = {};
  for (const d of openInvoices(s, kind)) {
    const late = daysBetween(d.due, at), b = late <= 0 ? 0 : late <= 30 ? 1 : late <= 60 ? 2 : late <= 90 ? 3 : 4;
    const r = (by[d.party] ??= { party: d.party, name: s.parties[d.party].name, b: [0, 0, 0, 0, 0], total: 0 });
    r.b[b] += openAmount(d); r.total += openAmount(d);
  }
  return Object.values(by).sort((a, b) => b.total - a.total);
}
export const cashAccounts = (s) => Object.values(s.accounts).filter((a) => a.money).map((a) => ({ ...a, v: s.bal[a.code] ?? 0 }));
export const cashTotal = (s) => cashAccounts(s).reduce((t, a) => t + a.v, 0);
export function accountEntries(s, code, limit = 100) {
  const out = [];
  for (let i = s.journal.length - 1; i >= 0 && out.length < limit; i--) {
    const e = s.journal[i];
    e.lines.forEach((l, n) => { if (l.a === code) out.push({ key: `${e.id}/${n}`, date: e.date, memo: e.memo, doc: e.doc, v: l.v, ref: l.ref ?? null, matched: s.matched[`${e.id}/${n}`] ?? null, unverified: !!l.unverified }); });
  }
  return out;
}
export const topItems = (s, from, to) => {
  const m = {};
  for (const d of live(s)) if (['sale', 'refund'].includes(d.kind) && !d.voided && d.date >= from && d.date <= to) for (const l of d.lines) {
    if (!l.item) continue;
    const r = (m[l.item] ??= { item: l.item, name: s.items[l.item].name, qty: 0, v: 0 }), k = d.kind === 'sale' ? 1 : -1;
    r.qty += k * l.qty; r.v += k * l.total;
  }
  return Object.values(m).sort((a, b) => b.v - a.v);
};
/** Average days a customer pays after the due date, from their last ten paid invoices. */
export function lateness(s, partyId) {
  const d = live(s).filter((x) => x.kind === 'sale' && x.party === partyId && x.paidOn && !x.voided).slice(-10);
  return d.length ? Math.max(0, Math.round(d.reduce((t, x) => t + daysBetween(x.due, x.paidOn), 0) / d.length)) : null;
}

/* ---------- reconciliation ---------- */
export function reconciliation(s, acct) {
  const lines = Object.values(s.stmt).filter((l) => l.acct === acct), un = lines.filter((l) => !l.match).sort((a, b) => (a.date < b.date ? -1 : 1));
  const entries = accountEntries(s, acct, Infinity).filter((e) => !e.matched);
  const ledger = s.bal[acct] ?? 0, notOnStmt = entries.reduce((t, e) => t + e.v, 0), notInBooks = un.reduce((t, l) => t + l.amount, 0);
  return { ledger, lines, unmatchedLines: un, unmatchedEntries: entries, notOnStmt, notInBooks, statement: ledger - notOnStmt + notInBooks };
}
const norm = (x) => String(x ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
/** Suggested matches, best first: same amount, near date, and a shared reference where there is one. */
export function suggest(s, acct, { days = 5 } = {}) {
  const { unmatchedLines, unmatchedEntries } = reconciliation(s, acct), used = new Set(), out = [];
  const scored = [];
  for (const l of unmatchedLines) for (const e of unmatchedEntries) {
    if (e.v !== l.amount) continue;
    const gap = Math.abs(daysBetween(e.date, l.date)), r = norm(e.ref), sameRef = r.length >= 4 && (norm(l.ref) === r || norm(l.desc).includes(r));
    if (!sameRef && gap > days) continue;
    scored.push({ line: l.id, entry: e.key, sameRef, gap, score: (sameRef ? 100 : 0) - gap });
  }
  scored.sort((a, b) => b.score - a.score);
  for (const c of scored) {
    if (used.has(c.line) || used.has(c.entry)) continue;
    // Two equally good candidates are a question for a person, not a suggestion to accept blindly.
    const tie = scored.some((o) => o !== c && o.score === c.score && (o.line === c.line || o.entry === c.entry) && !used.has(o.line) && !used.has(o.entry));
    used.add(c.line); used.add(c.entry);
    out.push({ ...c, sure: !tie && (c.sameRef || c.gap <= 2) });
  }
  return out;
}
export { SIGN, live as documents, addDays, mulDiv };
