// Pure rules: money, quantities, tax, totals and the event hash chain. No browser APIs except WebCrypto.
export const ZERO_HASH = '0'.repeat(64);
export const METHODS = { cash: 'Cash', mobile_money: 'Mobile money', eft: 'EFT', card: 'Card', account: 'On account' };

/** Integer division, rounding half up. Inputs are non-negative safe integers. */
export function divRound(a, b) {
  const q = Math.floor(a / b), r = a - q * b;
  return r * 2 >= b ? q + 1 : q;
}
export const grossOf = (qty, price) => divRound(qty * price, 1000);
export const taxOf = (total, bp) => divRound(total * bp, 10000 + bp);

export function buildLine(product, qty, discount = 0) {
  const gross = grossOf(qty, product.price);
  if (!Number.isSafeInteger(qty) || qty <= 0) throw new Error('Quantity must be more than zero');
  if (discount < 0 || discount > gross) throw new Error('Discount is more than the line');
  const total = gross - discount;
  return { product_id: product.id, name: product.name, qty, unit_price: product.price, discount,
    tax_bp: product.tax_bp, tax: taxOf(total, product.tax_bp), total };
}

export function sumLines(lines) {
  const total = lines.reduce((s, l) => s + l.total, 0), tax = lines.reduce((s, l) => s + l.tax, 0);
  return { subtotal: total - tax, tax, total };
}

/** Refund lines for the asked quantities, never more than what is left of the sale. Totals
 *  are rounded cumulatively, so refunding whole units bit by bit gives back exactly what was paid. Each
 *  line still follows the contract: total = quantity x price - discount, with tax worked out from total. */
export function buildRefundLines(sale, earlierRefunds, asked) {
  const out = [];
  for (const line of sale.lines) {
    const qty = asked[line.product_id] || 0;
    if (!qty) continue;
    const done = earlierRefunds.flatMap(r => r.lines).filter(l => l.product_id === line.product_id);
    const sum = k => done.reduce((s, l) => s + l[k], 0);
    const left = line.qty - sum('qty');
    if (qty < 0 || qty > left) throw new Error(`Only ${fmtQty(left)} of ${line.name} can still be refunded`);
    const gross = grossOf(qty, line.unit_price), due = divRound(line.total * (sum('qty') + qty), line.qty) - sum('total');
    const total = Math.max(0, Math.min(gross, due));
    out.push({ ...line, qty, discount: gross - total, tax: taxOf(total, line.tax_bp), total });
  }
  if (!out.length) throw new Error('Choose at least one item to refund');
  return out;
}

/** Accepts 1234.50, 1 234,50 and 1,234.50. Returns an integer in 10^-decimals units, or null. */
export function parseDecimal(text, decimals) {
  let s = String(text).replace(/[\s\u00a0\u202f']/g, '');
  if (!/^\d*(?:[.,]\d+)*[.,]?$/.test(s) || !/\d/.test(s)) return null;
  const at = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
  let whole = s, frac = '';
  if (at >= 0) {
    const sep = s[at], tail = s.slice(at + 1), repeated = s.indexOf(sep) !== at;
    const thousands = repeated || (sep === ',' && tail.length === 3 && decimals < 3);
    if (!thousands) { whole = s.slice(0, at); frac = tail; }
  }
  whole = whole.replace(/[.,]/g, '') || '0';
  if (frac.length > decimals) return null;
  const n = Number(whole + frac.padEnd(decimals, '0'));
  return Number.isSafeInteger(n) ? n : null;
}
export const fmtQty = q => String(q / 1000);

export function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  if (typeof v === 'number' && !Number.isSafeInteger(v)) throw new Error('Only whole numbers are allowed in events');
  if (v === undefined) throw new Error('Undefined value in event');
  return JSON.stringify(v);
}
export async function hashEvent(ev) {
  const { id, device_id, seq, type, occurred_at, payload, prev_hash } = ev;
  const bytes = new TextEncoder().encode(canonical({ id, device_id, seq, type, occurred_at, payload, prev_hash }));
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
}

/** Stock changes an event causes once the books accept it: [[product_id, delta]]. */
export function stockDeltas(ev) {
  if (ev.type === 'sale.completed') return ev.payload.lines.map(l => [l.product_id, -l.qty]);
  if (ev.type === 'sale.refunded' && ev.payload.restock) return ev.payload.lines.map(l => [l.product_id, l.qty]);
  return [];
}

async function derive(pin, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 150000 }, key, 256);
  return Array.from(new Uint8Array(bits));
}
export async function hashPin(pin) {
  if (!/^\d{4,6}$/.test(pin)) throw new Error('A PIN is 4 to 6 digits');
  const salt = Array.from(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await derive(pin, new Uint8Array(salt)) };
}
export async function checkPin(pin, stored) {
  const h = await derive(pin, new Uint8Array(stored.salt));
  return h.reduce((d, b, i) => d | (b ^ stored.hash[i]), 0) === 0;
}
