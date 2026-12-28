// Alerts. Plain rules over the books, so an alert is always explainable and works with no network.
import { fmt, fmtQty, daysBetween, addDays } from './num.js';
import { openAmount } from './ledger.js';
import { openInvoices, cashAccounts, reconciliation } from './reports.js';
import { cashForecast, stockForecast } from './forecast.js';

const RANK = { high: 0, medium: 1, low: 2 };
export function triggers(s, at) {
  if (!s.org) return [];
  const out = [], cur = s.org.currency, add = (id, level, title, detail, go) => out.push({ id, level, title, detail, go }), m = (v) => fmt(v, cur, { symbol: true, dp: 0 });
  const f = cashForecast(s, at, 30);
  for (const a of cashAccounts(s)) if (a.v < 0) add(`neg:${a.code}`, 'high', `${a.name} is below zero`, `The books show ${m(a.v)}. A receipt or transfer is probably missing.`, `account/${a.code}`);
  if (f.below && !f.rough) add('cash-low', daysBetween(at, f.below.date) <= 7 ? 'high' : 'medium', s.org.minCash ? `Cash may fall below ${m(s.org.minCash)}` : 'Cash may run out', `The forecast reaches ${m(f.below.v)} on ${f.below.date}.`, 'forecast');
  const late = openInvoices(s, 'sale').filter((d) => d.due < at);
  if (late.length) {
    const t = late.reduce((x, d) => x + openAmount(d), 0), old = Math.max(...late.map((d) => daysBetween(d.due, at)));
    add('overdue', old > 30 ? 'high' : 'medium', `${late.length} overdue ${late.length === 1 ? 'invoice' : 'invoices'}, ${m(t)}`, `The oldest is ${old} days late.`, 'receivables');
  }
  const pay = openInvoices(s, 'purchase').filter((d) => d.due <= addDays(at, 7));
  if (pay.length) add('bills-due', pay.some((d) => d.due < at) ? 'high' : 'medium', `${pay.length} ${pay.length === 1 ? 'bill' : 'bills'} to pay this week, ${m(pay.reduce((x, d) => x + openAmount(d), 0))}`, `Next: ${s.parties[pay[0].party].name}, due ${pay[0].due}.`, 'payables');
  for (const x of stockForecast(s, at)) {
    const it = x.item;
    if (it.qty < 0) add(`neg-stock:${it.id}`, 'high', `${it.name} was sold before it was received`, `Stock is ${fmtQty(it.qty)} ${it.unit}. Record the purchase or a stock count.`, `item/${it.id}`);
    else if (x.low && it.moves.length) add(`low:${it.id}`, it.qty === 0 ? 'high' : 'medium', it.qty === 0 ? `${it.name} is out of stock` : `${it.name} is running low`, `${fmtQty(it.qty)} ${it.unit} left${x.cover != null ? `, about ${Math.floor(x.cover)} days` : ''}.${x.order ? ` Order about ${fmtQty(x.order)}.` : ''}`, `item/${it.id}`);
    const lastSale = s.order.length && [...it.moves].reverse().find((mv) => s.docs[mv.doc].kind === 'sale');
    if (it.price && it.lastCost && lastSale) { const net = Math.round((it.price * 10000) / (10000 + it.taxBp)); if (net <= it.lastCost) add(`margin:${it.id}`, 'medium', `${it.name} sells at or below cost`, `It costs ${m(it.lastCost)} and brings in ${m(net)} before tax.`, `item/${it.id}`); }
  }
  for (const p of Object.values(s.parties)) if (p.limit && p.ar > p.limit) add(`limit:${p.id}`, 'medium', `${p.name} is over their credit limit`, `They owe ${m(p.ar)} against a limit of ${m(p.limit)}.`, `party/${p.id}`);
  if (s.bal[1090]) add('till', 'low', `Till movements to classify, ${m(Math.abs(s.bal[1090]))}`, 'Cash was moved in or out at a MobiPOS till. Say what it was for.', 'account/1090');
  for (const a of cashAccounts(s)) {
    const r = reconciliation(s, a.code), old = r.unmatchedLines.filter((l) => daysBetween(l.date, at) >= 3);
    if (old.length) add(`recon:${a.code}`, 'low', `${old.length} ${a.name.toLowerCase()} statement ${old.length === 1 ? 'line' : 'lines'} not matched`, 'They are on the statement but not tied to the books.', `reconcile/${a.code}`);
  }
  const stuck = Object.values(s.payments).filter((p) => p.status === 'pending' && Date.parse(at) - Date.parse(p.at) > 864e5);
  if (stuck.length) add('pending', 'medium', `${stuck.length} gateway ${stuck.length === 1 ? 'payment is' : 'payments are'} still waiting`, 'Check them before you ask again, so nobody pays twice.', 'payments');
  return out.sort((a, b) => RANK[a.level] - RANK[b.level]);
}
