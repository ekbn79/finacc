import { parseFixed, decimals, isDate } from './num.js';

export function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  const head = text.slice(0, text.indexOf('\n') + 1 || undefined), sep = [',', ';', '\t'].sort((a, b) => head.split(b).length - head.split(a).length)[0];
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.map((r) => r.map((x) => x.trim())).filter((r) => r.some(Boolean));
}
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
/** Day-first, as statements in Malawi and most of the region are written. */
export function parseDate(t) {
  t = String(t).trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(t), y, mo, d;
  if (m) [, y, mo, d] = m;
  else if ((m = /^(\d{1,2})[-/. ]([A-Za-z]{3,9})[-/. ,]*(\d{2,4})/.exec(t))) { d = m[1]; mo = MONTHS[m[2].slice(0, 3).toLowerCase()]; y = m[3]; }
  else if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/.exec(t))) [, d, mo, y] = m;
  else return null;
  y = String(y).length === 2 ? `20${y}` : y;
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return isDate(iso) ? iso : null;
}
/** Reads a bank or mobile money statement whatever its column names. Returns {lines, skipped}. */
export function readStatement(text, cur) {
  const rows = parseCsv(text), dp = decimals(cur);
  const find = (h, ...re) => { for (const r of re) { const i = h.findIndex((c) => r.test(c)); if (i >= 0) return i; } return -1; };
  for (let at = 0; at < Math.min(rows.length, 30); at++) {
    const h = rows[at].map((c) => c.toLowerCase());
    const date = find(h, /^(transaction |value |posting |trans )?date/, /date|time/), amt = find(h, /^(transaction )?amount/, /amount/), out = find(h, /debit|withdraw|paid out|money out|^dr\b/), inn = find(h, /credit|deposit|paid in|money in|^cr\b/);
    if (date < 0 || (amt < 0 && (out < 0 || inn < 0))) continue;
    const desc = find(h, /desc|narrat|detail|particular/, /type|party|name/), ref = find(h, /ref|trans.*id|receipt|cheque/), seen = {}, lines = []; let skipped = 0;
    for (const r of rows.slice(at + 1)) {
      const d = parseDate(r[date] ?? ''), n = (i) => (i < 0 || !r[i] ? 0 : parseFixed(r[i], dp));
      const v = out >= 0 && inn >= 0 ? (n(inn) == null || n(out) == null ? null : Math.abs(n(inn)) - Math.abs(n(out))) : n(amt);
      if (!d || v == null || !v) { skipped++; continue; }
      const l = { date: d, desc: (r[desc] ?? '').slice(0, 300), ref: (ref >= 0 ? r[ref] ?? '' : '').slice(0, 120), amount: v }, k = JSON.stringify(l);
      l.n = seen[k] = (seen[k] ?? -1) + 1;
      lines.push(l);
    }
    return { lines, skipped };
  }
  return { lines: [], skipped: rows.length };
}
/** Spreadsheet programs run cells that start with = + - @ as formulas, so text cells are defused. */
export const toCsv = (rows) => rows.map((r) => r.map((c) => {
  if (typeof c === 'number') return String(c);
  let t = String(c ?? '');
  if (/^[=+\-@\t\r]/.test(t) && !/^-?\d+(\.\d+)?$/.test(t)) t = `'${t}`;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}).join(',')).join('\r\n') + '\r\n';
