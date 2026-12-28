// The one shared object: which books are open and how screens ask for a redraw.
import { fmt, fmtQty, daysBetween } from './core/num.js';
import { cashAccounts } from './core/reports.js';
import { claudeSave } from './claude-host.js';
import { dayName } from './chart.js';
export const app = { books: null, api: null, ai: null, inClaude: !!globalThis.claude?.use, render() {}, go(r) { location.hash = r; } };
export const S = () => app.books.state;
export const cur = () => S().org.currency;
export const M = (v) => fmt(v, cur());                       // 1,250.00
export const MC = (v, dp = 0) => fmt(v, cur(), { symbol: true, dp }); // MWK 1,250
export const Q = fmtQty;
export const day = (d) => (d === app.books.today() ? 'Today' : daysBetween(d, app.books.today()) === 1 ? 'Yesterday' : dayName(d, d.slice(0, 4) === app.books.today().slice(0, 4) ? undefined : { day: 'numeric', month: 'short', year: 'numeric' }));
/** Core texts carry dates as 2026-02-03. People read "3 Feb". */
export const dates = (t) => t.replace(/\b\d{4}-\d\d-\d\d\b/g, (d) => day(d).replace(/^(Today|Yesterday)$/, (x) => x.toLowerCase()));
export const moneyOptions = () => cashAccounts(S()).map((a) => [a.code, a.name]);
export const parties = (side) => Object.values(S().parties).filter((p) => p.active && (!side || p.kind === side || p.kind === 'both')).sort((a, b) => a.name.localeCompare(b.name));
export const items = () => Object.values(S().items).filter((i) => i.active).sort((a, b) => a.name.localeCompare(b.name));
export const saved = () => (app.books.mode === 'server' && app.books.pending.length ? 'Saved on this phone. It will sync when there is a connection.' : app.books.mode === 'sample' ? 'Recorded in the sample shop.' : 'Saved.');
export async function saveFile(name, data, type = 'text/csv') {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  if (app.inClaude) return claudeSave(name, blob);
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60e3);
}
