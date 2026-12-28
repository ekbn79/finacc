// Integer arithmetic for money. Money: minor units. Quantity: thousandths. Tax: basis points.
export class LedgerError extends Error {
  constructor(code, message) { super(message); this.name = 'LedgerError'; this.code = code; }
}
export const fail = (code, message) => { throw new LedgerError(code, message); };
export const MAX_AMOUNT = 1e13;

/** a*b/d rounded half away from zero, exact at any size. */
export function mulDiv(a, b, d) {
  const n = BigInt(a) * BigInt(b), D = BigInt(d);
  const neg = n < 0n !== D < 0n, an = n < 0n ? -n : n, ad = D < 0n ? -D : D;
  const q = Number((2n * an + ad) / (2n * ad));
  return neg && q ? -q : q;
}
export const lineTotal = (qty, price, discount = 0) => mulDiv(qty, price, 1000) - discount;
/** Tax contained in a tax-inclusive amount. */
export const taxIn = (total, bp) => (bp ? mulDiv(total, bp, 10000 + bp) : 0);

export function amount(v, name, { min = 0 } = {}) {
  if (!Number.isSafeInteger(v) || Math.abs(v) > MAX_AMOUNT) fail('invalid_payload', `${name} must be a whole number of minor units`);
  if (v < min) fail('invalid_payload', `${name} is too small`);
  return v;
}

const DECIMALS = { UGX: 0, RWF: 0, JPY: 0, XAF: 0, XOF: 0, BIF: 0, KWD: 3, TND: 3 };
export const decimals = (cur) => DECIMALS[cur] ?? 2;
/** "1,250.50" -> 125050. Returns null when it isn't a number. */
export function parseMoney(text, cur = 'MWK') {
  return parseFixed(text, decimals(cur));
}
export const parseQty = (text) => parseFixed(text, 3);
export function parseFixed(text, dp) {
  let s = String(text ?? '').replace(/[\s,]/g, '').replace(/^[A-Za-z]+/, '');
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/^[-+]/.test(s)) { neg = s[0] === '-'; s = s.slice(1); }
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  const [w, f = ''] = s.split('.');
  const scaled = BigInt((w || '0') + f.padEnd(dp, '0').slice(0, dp) || '0') + (f[dp] >= '5' ? 1n : 0n);
  const n = Number(scaled);
  if (!Number.isSafeInteger(n) || n > MAX_AMOUNT) return null;
  return neg && n ? -n : n;
}
export function fmt(minor, cur = 'MWK', { dp = null, symbol = false } = {}) {
  const d = decimals(cur), places = dp ?? d, v = minor / 10 ** d;
  const s = v.toLocaleString('en-GB', { minimumFractionDigits: places, maximumFractionDigits: places });
  return symbol ? `${cur} ${s}` : s;
}
export const fmtQty = (q) => (q / 1000).toLocaleString('en-GB', { maximumFractionDigits: 3 });

// Dates are plain YYYY-MM-DD strings, so no time zone can move them.
export const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
export const addDays = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
export const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
export const today = (now = new Date()) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
