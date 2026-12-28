// The books. State is only ever produced by applying events in order, on the server and on every
// phone alike, so both reach the same figures. apply() validates fully before it changes anything.
import { fail, amount, lineTotal, taxIn, mulDiv, isDate, addDays } from './num.js';

export const ACCOUNTS = {
  1000: ['Cash on hand', 'asset', 'money'], 1010: ['Bank account', 'asset', 'money'], 1020: ['Mobile money', 'asset', 'money'],
  1030: ['Card and EFT clearing', 'asset', 'money'], 1090: ['Till movements to classify', 'asset'],
  1100: ['Accounts receivable', 'asset'], 1200: ['Inventory', 'asset'], 1300: ['Input tax', 'asset'],
  2000: ['Accounts payable', 'liability'], 2100: ['Output tax', 'liability'],
  3000: ["Owner's equity", 'equity'], 3100: ['Drawings', 'equity'],
  4000: ['Sales', 'income'], 4900: ['Other income', 'income'],
  5000: ['Cost of sales', 'expense'], 5100: ['Stock losses and adjustments', 'expense'],
  6000: ['Rent', 'expense'], 6100: ['Wages', 'expense'], 6200: ['Transport', 'expense'], 6300: ['Electricity and water', 'expense'],
  6400: ['Airtime and data', 'expense'], 6500: ['Bank and mobile money charges', 'expense'], 6600: ['Repairs', 'expense'],
  6900: ['Other expenses', 'expense'], 6950: ['Cash over and short', 'expense'],
};
export const METHOD_ACCOUNT = { cash: '1000', mobile_money: '1020', eft: '1030', card: '1030', bank: '1010' };
const PREFIX = { sale: 'INV', refund: 'CRN', purchase: 'BILL', receipt: 'RCT', payment: 'PAY', transfer: 'TRF', income: 'INC', count: 'CNT', stock: 'STK', opening: 'OPN', journal: 'JNL' };

export function emptyState() {
  return {
    org: null, accounts: Object.fromEntries(Object.entries(ACCOUNTS).map(([c, [name, type, tag]]) => [c, { code: c, name, type, money: tag === 'money' }])),
    parties: {}, items: {}, docs: {}, order: [], journal: [], bal: {}, counters: {},
    payments: {}, stmt: {}, matched: {}, lockedThrough: null, touched: {}, seq: 0,
  };
}

const str = (v, name, max = 200, req = true) => {
  if (v == null || v === '') { if (req) fail('invalid_payload', `${name} is required`); return null; }
  if (typeof v !== 'string' || v.length > max) fail('invalid_payload', `${name} is not valid`);
  return v;
};
const oneOf = (v, list, name) => (list.includes(v) ? v : fail('invalid_payload', `${name} is not valid`));
const own = (o, k) => (typeof k === 'string' && Object.hasOwn(o, k) ? o[k] : undefined);
const idOk = (v, name) => (typeof v === 'string' && /^[\w:.-]{1,80}$/.test(v) && v !== '__proto__' ? v : fail('invalid_payload', `${name} is not valid`));

export function apply(s, ev) {
  const h = Object.hasOwn(HANDLERS, ev.type) ? HANDLERS[ev.type] : null;
  if (!h) fail('unknown_type', `Unknown entry type ${ev.type}`);
  if (!s.org && ev.type !== 'org.setup') fail('not_set_up', 'Set up the business first');
  if (!ev.payload || typeof ev.payload !== 'object') fail('invalid_payload', 'The entry has no contents');
  h(s, ev.payload, ev);
  s.seq++;
  return s;
}

/* ---------- helpers ---------- */
const moneyAcct = (s, code) => {
  const a = own(s.accounts, String(code));
  return a?.money ? a.code : fail('invalid_payload', 'Choose a cash, bank or mobile money account');
};
const anyAcct = (s, code) => own(s.accounts, String(code))?.code ?? fail('invalid_payload', `There is no account ${code}`);
const party = (s, id, kind) => {
  const p = own(s.parties, id);
  if (!p) fail(kind === 'supplier' ? 'unknown_supplier' : 'unknown_customer', `Choose a ${kind}`);
  return p;
};
function docDate(s, d) {
  if (!isDate(d)) fail('invalid_payload', 'The date is not valid');
  if (s.lockedThrough && d <= s.lockedThrough) fail('period_closed', `The books are closed up to ${s.lockedThrough}`);
  return d;
}
/** Lines are {a: account, v: signed amount (debit +), p?: party, i?: item}. */
function post(s, doc, date, memo, lines) {
  const keep = lines.filter((l) => l.v !== 0);
  if (!keep.length) return;
  if (keep.reduce((t, l) => t + l.v, 0) !== 0) throw new Error(`Unbalanced entry for ${doc.id}`);
  const e = { id: `${doc.id}/${doc.entries.length}`, date, memo, doc: doc.id, lines: keep };
  doc.entries.push(e.id);
  s.journal.push(e);
  for (const l of keep) {
    s.bal[l.a] = (s.bal[l.a] ?? 0) + l.v;
    if (l.p) { const k = l.a === '1100' ? 'ar' : l.a === '2000' ? 'ap' : null; if (k) s.parties[l.p][k] += k === 'ar' ? l.v : -l.v; s.touched[l.p] = s.seq + 1; }
  }
}
/** Moves stock at weighted average cost. Returns journal lines for Inventory; `other` takes the other side. */
function move(s, doc, item, qty, value, other) {
  if (value == null) {
    value = item.qty > 0 && item.value > 0
      ? (qty === -item.qty ? -item.value : mulDiv(item.value, qty, item.qty))
      : mulDiv(item.lastCost, qty, 1000);
  }
  const before = item.qty;
  item.qty += qty; item.value += value;
  doc.moves.push({ item: item.id, qty, value });
  item.moves.push({ doc: doc.id, date: doc.date, qty, value });
  s.touched[item.id] = s.seq + 1;
  const out = [{ a: '1200', v: value, i: item.id }, { a: other, v: -value, i: item.id }];
  // Stock sold before it was received was costed on an estimate. Settle the difference now.
  let target = item.value;
  if (item.qty === 0) target = 0;
  else if (item.qty < 0 || item.value <= 0) target = mulDiv(item.lastCost, item.qty, 1000);
  else if (before < 0 && qty > 0) target = mulDiv(value, item.qty, qty);
  if (target !== item.value) {
    const v = target - item.value;
    item.value = target;
    doc.moves.push({ item: item.id, qty: 0, value: v });
    out.push({ a: '1200', v, i: item.id }, { a: '5000', v: -v, i: item.id });
  }
  return out;
}
function newDoc(s, ev, kind, date, more) {
  if (own(s.docs, ev.id)) fail('duplicate', 'This entry is already recorded');
  const n = (s.counters[kind] ?? 0) + 1;
  s.counters[kind] = n;
  const d = { id: ev.id, kind, no: `${PREFIX[kind]}-${String(n).padStart(4, '0')}`, date, by: ev.by, at: ev.at, entries: [], moves: [], total: 0, paid: 0, ...more };
  s.docs[d.id] = d; s.order.push(d.id);
  return d;
}
const open = (d) => (d.voided ? 0 : (d.credit ?? 0) - d.paid);
export const openAmount = open;
const openDocs = (s, partyId, kind) => s.order.map((i) => s.docs[i]).filter((d) => d.kind === kind && d.party === partyId && open(d) > 0)
  .sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0));

/** Spreads money over open invoices or bills: the chosen one first, then the oldest. */
function allocate(s, doc, kind, partyId, amt, firstId) {
  let left = amt;
  const list = openDocs(s, partyId, kind);
  if (firstId) list.sort((a, b) => (b.id === firstId) - (a.id === firstId));
  for (const d of list) {
    if (!left) break;
    const v = Math.min(left, open(d));
    d.paid += v; left -= v;
    if (open(d) === 0) d.paidOn = doc.date;
    doc.alloc.push({ doc: d.id, amount: v });
  }
  doc.unallocated = left;
}
/** Uses money a customer or supplier already has on account when a new credit document arrives. */
function useCredit(s, d, kind) {
  for (const id of s.order) {
    const r = s.docs[id];
    if (r.voided || r.party !== d.party || !r.unallocated || !kind.includes(r.kind)) continue;
    const v = Math.min(r.unallocated, open(d));
    if (!v) continue;
    r.unallocated -= v; d.paid += v; r.alloc.push({ doc: d.id, amount: v });
    if (open(d) === 0) d.paidOn = d.date;
  }
}
function checkLines(s, lines, { purchase = false, noItems = false } = {}) {
  if (!Array.isArray(lines) || !lines.length || lines.length > 300) fail('invalid_payload', 'Add at least one line');
  return lines.map((l, n) => {
    const at = `Line ${n + 1}`;
    if (!l || typeof l !== 'object') fail('invalid_payload', `${at} is not valid`);
    const item = l.item ? own(s.items, l.item) : null;
    if (l.item && !item) fail('unknown_product', `${at}: that product is not in the stock list`);
    const qty = amount(l.qty, `${at} quantity`, { min: 1 }), price = amount(l.price, `${at} price`), discount = amount(l.discount ?? 0, `${at} discount`);
    const bp = amount(l.taxBp ?? 0, `${at} tax rate`);
    if (bp > 10000) fail('invalid_payload', `${at} tax rate is not valid`);
    const total = lineTotal(qty, price, discount);
    amount(total, `${at} total`);
    const tax = taxIn(total, bp);
    if ((l.total != null && l.total !== total) || (l.tax != null && l.tax !== tax)) fail('totals_mismatch', `${at} does not add up`);
    const acct = purchase && !item ? anyAcct(s, l.acct ?? '6900') : null;
    if (acct && !['expense', 'asset', 'equity'].includes(s.accounts[acct].type)) fail('invalid_payload', `${at}: choose an expense type`);
    return { item: item?.id ?? null, name: str(l.name ?? item?.name, `${at} name`), qty, price, discount, taxBp: bp, tax, total, ...(acct ? { acct } : {}) };
  });
}
const sum = (a, k) => a.reduce((t, x) => t + x[k], 0);
function checkTotals(p, lines) {
  const total = sum(lines, 'total'), tax = sum(lines, 'tax');
  amount(total, 'The total');
  if ((p.total != null && p.total !== total) || (p.tax != null && p.tax !== tax) || (p.subtotal != null && p.subtotal !== total - tax)) fail('totals_mismatch', 'The totals do not match the lines');
  return { total, tax };
}
function checkPaid(s, list, total) {
  if (list != null && !Array.isArray(list)) fail('invalid_payload', 'Payments are not valid');
  const pays = (list ?? []).map((x) => ({ acct: moneyAcct(s, x?.acct), amount: amount(x.amount, 'Payment', { min: 1 }), ref: str(x.ref, 'Reference', 120, false), fee: amount(x.fee ?? 0, 'Fee'), ...(x.unverified ? { unverified: true } : {}) }));
  if (pays.some((x) => x.fee > x.amount)) fail('invalid_payload', 'The fee is more than the payment');
  const paid = sum(pays, 'amount');
  if (paid > total) fail('totals_mismatch', 'The payment is more than the total');
  return { pays, paid };
}
const stockTotals = (lines) => lines.reduce((m, l) => (l.item ? m.set(l.item, (m.get(l.item) ?? 0) + l.qty) : m), new Map());

/* ---------- documents ---------- */
const DOCS = {
  sale(s, p, ev) {
    const date = docDate(s, p.date), lines = checkLines(s, p.lines), { total, tax } = checkTotals(p, lines), { pays, paid } = checkPaid(s, p.payments, total);
    const credit = total - paid;
    if (credit && !p.party) fail('customer_required', 'Choose a customer for the part that is not paid now');
    const cust = p.party ? party(s, p.party, 'customer') : null;
    const due = p.due ?? addDays(date, cust?.terms ?? 0);
    if (!isDate(due) || due < date) fail('invalid_payload', 'The due date is before the invoice date');
    const flags = [];
    for (const [id, q] of stockTotals(lines)) {
      const it = s.items[id];
      if (it.track && it.qty < q) p.pos ? flags.push(`oversold:${id}`) : fail('not_enough_stock', `Only ${it.qty / 1000} ${it.unit} of ${it.name} in stock`);
    }
    if (credit && cust.limit && cust.ar + credit > cust.limit) p.pos || p.overLimit ? flags.push('over_limit') : fail('credit_limit', `${cust.name} would go over their credit limit`);
    const d = newDoc(s, ev, 'sale', date, { party: cust?.id ?? null, lines, total, tax, credit, due, pays, flags, ref: str(p.ref, 'Reference', 120, false), memo: str(p.memo, 'Note', 500, false), pos: p.pos ?? null, scan: p.scan ?? null });
    const j = [...pays.map((x) => ({ a: x.acct, v: x.amount - x.fee, ref: x.ref, ...(x.unverified ? { unverified: true } : {}) })), { a: '6500', v: sum(pays, 'fee') }, { a: '1100', v: credit, p: cust?.id }, { a: '4000', v: tax - total }, { a: '2100', v: -tax }];
    for (const l of lines) if (l.item && s.items[l.item].track) j.push(...move(s, d, s.items[l.item], -l.qty, null, '5000'));
    post(s, d, date, `Sale ${d.no}`, j);
    if (credit) useCredit(s, d, ['receipt', 'refund']);
  },
  refund(s, p, ev) {
    const date = docDate(s, p.date), src = own(s.docs, p.sale);
    if (!src || src.kind !== 'sale' || src.voided) fail('unknown_sale', 'That sale is not in the books');
    const lines = checkLines(s, p.lines), { total, tax } = checkTotals(p, lines), { pays, paid } = checkPaid(s, p.payments, total);
    const prior = src.refunds ?? [];
    if (total + sum(prior.map((i) => s.docs[i]).filter((d) => !d.voided), 'total') > src.total) fail('refund_exceeds_sale', 'The refund is more than the sale');
    const sold = stockTotals(src.lines);
    for (const r of prior) if (!s.docs[r].voided) for (const [i, q] of stockTotals(s.docs[r].lines)) sold.set(i, (sold.get(i) ?? 0) - q);
    for (const [i, q] of stockTotals(lines)) if (q > (sold.get(i) ?? 0)) fail('refund_exceeds_sale', `More ${s.items[i].name} is being returned than was sold`);
    const onAcct = total - paid;
    if (onAcct && !src.party) fail('customer_required', 'This sale has no customer, so refund the full amount');
    const d = newDoc(s, ev, 'refund', date, { party: src.party, sale: src.id, lines, total, tax, pays, alloc: [], unallocated: 0, memo: str(p.reason, 'Reason', 500, false), restock: !!p.restock, pos: p.pos ?? null });
    src.refunds = [...prior, d.id];
    const j = [...pays.map((x) => ({ a: x.acct, v: -x.amount, ref: x.ref })), { a: '1100', v: -onAcct, p: src.party }, { a: '4000', v: total - tax }, { a: '2100', v: tax }];
    if (p.restock) for (const l of lines) if (l.item && s.items[l.item].track) {
      const out = src.moves.filter((m) => m.item === l.item && m.qty < 0), q = -sum(out, 'qty'), v = -sum(out, 'value');
      j.push(...move(s, d, s.items[l.item], l.qty, q ? mulDiv(v, l.qty, q) : mulDiv(s.items[l.item].lastCost, l.qty, 1000), '5000'));
    }
    post(s, d, date, `Refund ${d.no} of ${src.no}`, j);
    if (onAcct) allocate(s, d, 'sale', src.party, onAcct, src.id);
  },
  purchase(s, p, ev) {
    const date = docDate(s, p.date), lines = checkLines(s, p.lines, { purchase: true }), { total, tax } = checkTotals(p, lines), { pays, paid } = checkPaid(s, p.payments, total);
    const credit = total - paid;
    if (credit && !p.party) fail('supplier_required', 'Choose a supplier for the part that is not paid now');
    const sup = p.party ? party(s, p.party, 'supplier') : null;
    const due = p.due ?? addDays(date, sup?.terms ?? 0);
    if (!isDate(due) || due < date) fail('invalid_payload', 'The due date is before the bill date');
    const d = newDoc(s, ev, 'purchase', date, { party: sup?.id ?? null, lines, total, tax, credit, due, pays, ref: str(p.ref, 'Reference', 120, false), memo: str(p.memo, 'Note', 500, false), scan: p.scan ?? null });
    // Tax is only recoverable for a tax-registered business. Otherwise it is part of the cost.
    const reclaim = !!s.org.taxRegistered, j = [...pays.map((x) => ({ a: x.acct, v: -x.amount - x.fee, ref: x.ref })), { a: '6500', v: sum(pays, 'fee') }, { a: '2000', v: -credit, p: sup?.id }];
    if (reclaim) j.push({ a: '1300', v: tax });
    for (const l of lines) {
      const net = l.total - (reclaim ? l.tax : 0), it = l.item && s.items[l.item];
      if (it?.track) {
        const unit = mulDiv(net, 1000, l.qty);
        it.prevCost = it.lastCost; it.lastCost = unit;
        const [inv, , ...rest] = move(s, d, it, l.qty, net, '1200');
        j.push(inv, ...rest);
      } else j.push({ a: l.acct ?? '6900', v: net });
    }
    post(s, d, date, `Bill ${d.no}`, j);
    if (credit) useCredit(s, d, ['payment']);
  },
  receipt(s, p, ev) { settle(s, p, ev, 'receipt', 'customer', 'sale', '1100', 1); },
  payment(s, p, ev) { settle(s, p, ev, 'payment', 'supplier', 'purchase', '2000', -1); },
  transfer(s, p, ev) {
    const date = docDate(s, p.date), from = anyAcct(s, p.from), to = anyAcct(s, p.to), amt = amount(p.amount, 'Amount', { min: 1 }), fee = amount(p.fee ?? 0, 'Fee');
    if (from === to) fail('invalid_payload', 'Choose two different accounts');
    for (const a of [from, to]) if (!s.accounts[a].money && !['1090', '3000', '3100'].includes(a)) fail('invalid_payload', 'That account cannot be used in a transfer');
    const d = newDoc(s, ev, 'transfer', date, { from, to, total: amt, fee, ref: str(p.ref, 'Reference', 120, false), memo: str(p.memo, 'Note', 500, false) });
    post(s, d, date, `Transfer ${d.no}`, [{ a: to, v: amt }, { a: '6500', v: fee }, { a: from, v: -amt - fee }]);
  },
  income(s, p, ev) {
    const date = docDate(s, p.date), a = moneyAcct(s, p.acct), amt = amount(p.amount, 'Amount', { min: 1 });
    const d = newDoc(s, ev, 'income', date, { total: amt, memo: str(p.memo, 'What it was for', 500), ref: str(p.ref, 'Reference', 120, false) });
    post(s, d, date, d.memo, [{ a, v: amt }, { a: '4900', v: -amt }]);
  },
  count(s, p, ev) {
    const date = docDate(s, p.date), a = moneyAcct(s, p.acct), counted = amount(p.counted, 'Counted amount'), was = s.bal[a] ?? 0;
    const d = newDoc(s, ev, 'count', date, { acct: a, counted, expected: was, total: counted - was, memo: str(p.memo, 'Note', 500, false) });
    post(s, d, date, `Cash count ${d.no}`, [{ a, v: counted - was }, { a: '6950', v: was - counted }]);
  },
  tillcount(s, p, ev) {
    const date = docDate(s, p.date), diff = amount(p.difference, 'Difference', { min: -1e13 });
    const d = newDoc(s, ev, 'count', date, { acct: '1000', total: diff, counted: p.counted ?? null, expected: p.expected ?? null, memo: str(p.memo, 'Note', 500, false), pos: p.pos ?? null });
    post(s, d, date, `Till count ${d.no}`, [{ a: '1000', v: diff }, { a: '6950', v: -diff }]);
  },
  stock(s, p, ev) {
    const date = docDate(s, p.date), it = own(s.items, p.item) ?? fail('unknown_product', 'Choose a product');
    const qty = amount(p.qty, 'Quantity', { min: -1e13 }), opening = p.reason === 'opening';
    if (!qty) fail('invalid_payload', 'The quantity does not change');
    if (qty < 0 && it.qty + qty < 0) fail('not_enough_stock', `Only ${it.qty / 1000} ${it.unit} of ${it.name} in stock`);
    const cost = p.cost == null ? null : amount(p.cost, 'Cost');
    const d = newDoc(s, ev, 'stock', date, { item: it.id, qty, memo: str(p.memo, 'Reason', 500, false), reason: oneOf(p.reason, ['opening', 'count', 'damage', 'own_use', 'other'], 'Reason') });
    if (cost != null && qty > 0) it.lastCost = cost;
    const j = move(s, d, it, qty, cost != null && qty > 0 ? mulDiv(cost, qty, 1000) : null, opening ? '3000' : p.reason === 'own_use' ? '3100' : '5100');
    d.total = d.moves[0].value;
    post(s, d, date, `Stock ${d.no}: ${it.name}`, j);
  },
  opening(s, p, ev) {
    const date = docDate(s, p.date), a = moneyAcct(s, p.acct), amt = amount(p.amount, 'Amount', { min: -1e13 });
    const d = newDoc(s, ev, 'opening', date, { total: amt, memo: 'Opening balance' });
    post(s, d, date, 'Opening balance', [{ a, v: amt }, { a: '3000', v: -amt }]);
  },
  journal(s, p, ev) {
    const date = docDate(s, p.date);
    if (!Array.isArray(p.lines) || p.lines.length < 2 || p.lines.length > 100) fail('invalid_payload', 'A journal needs at least two lines');
    const lines = p.lines.map((l) => ({ a: anyAcct(s, l?.a), v: amount(l.v, 'Amount', { min: -1e13 }) }));
    if (lines.some((l) => ['1100', '1200', '2000'].includes(l.a))) fail('invalid_payload', 'Receivables, payables and inventory change through invoices, bills and stock entries');
    if (sum(lines, 'v') !== 0) fail('totals_mismatch', 'Debits and credits must be equal');
    const d = newDoc(s, ev, 'journal', date, { total: sum(lines.filter((l) => l.v > 0), 'v'), memo: str(p.memo, 'Reason', 500) });
    post(s, d, date, d.memo, lines);
  },
};
function settle(s, p, ev, kind, who, target, control, sign) {
  const date = docDate(s, p.date), pt = party(s, p.party, who), a = moneyAcct(s, p.acct), amt = amount(p.amount, 'Amount', { min: 1 }), fee = amount(p.fee ?? 0, 'Fee');
  if (sign > 0 && fee > amt) fail('invalid_payload', 'The fee is more than the amount');
  const d = newDoc(s, ev, kind, date, { party: pt.id, acct: a, total: amt, fee, alloc: [], unallocated: 0, ref: str(p.ref, 'Reference', 120, false), memo: str(p.memo, 'Note', 500, false), gateway: p.gateway ?? null });
  // The fee always costs us: we receive less, or we pay more.
  post(s, d, date, `${kind === 'receipt' ? 'Received from' : 'Paid to'} ${pt.name}`, [{ a, v: sign * amt - fee, ref: d.ref }, { a: '6500', v: fee }, { a: control, v: -sign * amt, p: pt.id }]);
  allocate(s, d, target, pt.id, amt, p.doc);
}

/* ---------- entry types ---------- */
const HANDLERS = {
  'org.setup'(s, p) {
    if (s.org) fail('already_set_up', 'The business is already set up');
    s.org = orgFields(p);
  },
  'org.update'(s, p) {
    const n = orgFields({ ...s.org, ...p });
    if (n.currency !== s.org.currency && s.journal.length) fail('invalid_payload', 'The currency cannot change once there are entries');
    s.org = n;
  },
  'account.add'(s, p) {
    const code = str(p.code, 'Code', 6);
    if (!/^\d{4,6}$/.test(code)) fail('invalid_payload', 'Use a code of 4 to 6 digits');
    if (own(s.accounts, code)) fail('invalid_payload', 'That code is taken');
    const type = oneOf(p.type, ['asset', 'liability', 'equity', 'income', 'expense'], 'Type');
    s.accounts[code] = { code, name: str(p.name, 'Name', 80), type, money: type === 'asset' && !!p.money };
  },
  'party.save'(s, p) {
    const id = idOk(p.id, 'Id'), old = own(s.parties, id);
    s.parties[id] = {
      id, name: str(p.name, 'Name', 120), kind: oneOf(p.kind, ['customer', 'supplier', 'both'], 'Type'), phone: str(p.phone, 'Phone', 30, false), email: str(p.email, 'Email', 120, false),
      taxId: str(p.taxId, 'Tax number', 40, false), terms: amount(p.terms ?? 0, 'Payment days'), limit: amount(p.limit ?? 0, 'Credit limit'),
      bank: str(p.bank, 'Bank', 80, false), bankAccount: str(p.bankAccount, 'Account number', 40, false), active: p.active !== false, ar: old?.ar ?? 0, ap: old?.ap ?? 0,
    };
    if (s.parties[id].terms > 365) fail('invalid_payload', 'Payment days must be 365 or fewer');
    s.touched[id] = s.seq + 1;
  },
  'item.save'(s, p) {
    const id = idOk(p.id, 'Id'), old = own(s.items, id), bp = amount(p.taxBp ?? 0, 'Tax rate');
    if (bp > 10000) fail('invalid_payload', 'The tax rate is not valid');
    const barcode = str(p.barcode, 'Barcode', 60, false), track = p.track !== false;
    if (barcode && Object.values(s.items).some((i) => i.barcode === barcode && i.id !== id)) fail('invalid_payload', 'Another product has that barcode');
    if (old && old.track !== track && old.qty) fail('invalid_payload', 'Bring the stock to zero before you change tracking');
    const next = {
      id, name: str(p.name, 'Name', 120), sku: str(p.sku, 'Code', 60, false), barcode, category: str(p.category, 'Category', 60, false), unit: str(p.unit ?? 'each', 'Unit', 20),
      price: amount(p.price ?? 0, 'Price'), taxBp: bp, reorder: amount(p.reorder ?? 0, 'Reorder level'), lead: amount(p.lead ?? 7, 'Delivery days'), track, active: p.active !== false,
      supplier: p.supplier ? party(s, p.supplier, 'supplier').id : null,
      qty: old?.qty ?? 0, value: old?.value ?? 0, lastCost: old?.moves.length ? old.lastCost : amount(p.cost ?? old?.lastCost ?? 0, 'Cost'), prevCost: old?.prevCost ?? null, moves: old?.moves ?? [],
    };
    s.items[id] = next;
    s.touched[id] = s.seq + 1;
  },
  'doc.post'(s, p, ev) {
    const h = Object.hasOwn(DOCS, p.kind) ? DOCS[p.kind] : fail('invalid_payload', 'Unknown document');
    idOk(ev.id, 'Id');
    h(s, p, ev);
    if (p.party) s.touched[p.party] = s.seq + 1;
  },
  'doc.void'(s, p) {
    const d = own(s.docs, p.doc) ?? fail('invalid_payload', 'That entry is not in the books');
    if (d.voided) fail('invalid_payload', 'It is already cancelled');
    const date = docDate(s, p.date), reason = str(p.reason, 'Reason', 300);
    if (d.gateway) fail('invalid_payload', 'Money moved through the payment gateway. Record a refund instead');
    if (d.refunds?.some((r) => !s.docs[r].voided)) fail('has_payments', 'Cancel its refund first');
    if (d.paid > 0) fail('has_payments', 'Cancel the payments against it first');
    const entries = s.journal.filter((e) => e.doc === d.id);
    if (entries.some((e) => e.lines.some((_, i) => s.matched[`${e.id}/${i}`]))) fail('reconciled', 'It is matched to a bank or mobile money statement. Unmatch it first');
    for (const a of d.alloc ?? []) { const t = s.docs[a.doc]; t.paid -= a.amount; delete t.paidOn; }
    d.voided = { date, reason };
    const j = [], keep = d.moves.slice();
    // Journal lines that carry an item are rebuilt from the stock moves, so the two always agree.
    for (const e of entries) for (const l of e.lines) if (!(l.i && l.a === '1200')) j.push({ ...l, v: -l.v });
    for (const id of new Set(keep.map((m) => m.item))) {
      const ms = keep.filter((m) => m.item === id), q = -sum(ms, 'qty'), v = -sum(ms, 'value');
      const [inv, , ...rest] = move(s, { ...d, date, moves: d.moves }, s.items[id], q, v, '1200');
      j.push(inv, ...rest);
    }
    post(s, d, date, `Cancelled ${d.no}: ${reason}`, j);
    d.unallocated = 0;
    if (d.party) s.touched[d.party] = s.seq + 1;
  },
  'pay.request'(s, p, ev) {
    const pt = party(s, p.party, p.dir === 'out' ? 'supplier' : 'customer');
    s.payments[ev.id] = {
      id: ev.id, at: ev.at, dir: oneOf(p.dir, ['in', 'out'], 'Direction'), channel: oneOf(p.channel, ['mobile', 'bank'], 'Channel'), operator: str(p.operator, 'Provider', 60, false), to: str(p.to, 'Phone or account', 40),
      party: pt.id, doc: p.doc && own(s.docs, p.doc) ? p.doc : null, amount: amount(p.amount, 'Amount', { min: 1 }), status: 'pending', test: !!p.test,
    };
  },
  'pay.settle'(s, p, ev) {
    const r = own(s.payments, p.request) ?? fail('invalid_payload', 'Unknown payment request');
    if (r.status !== 'pending') fail('duplicate', 'This payment is already finished');
    const status = oneOf(p.status, ['success', 'failed'], 'Status');
    if (status === 'success') {
      settle(s, { party: r.party, acct: r.channel === 'bank' ? '1010' : '1020', amount: r.amount, fee: p.fee ?? 0, ref: p.ref, doc: r.doc, date: p.date, gateway: r.id, memo: r.test ? 'Test gateway: no real money moved' : null }, ev,
        ...(r.dir === 'in' ? ['receipt', 'customer', 'sale', '1100', 1] : ['payment', 'supplier', 'purchase', '2000', -1]));
      s.touched[r.party] = s.seq + 1;
    }
    r.status = status; r.ref = str(p.ref, 'Reference', 120, false); r.error = str(p.error, 'Reason', 300, false); r.settledBy = ev.id;
  },
  'stmt.import'(s, p, ev) {
    const acct = moneyAcct(s, p.acct);
    if (!Array.isArray(p.lines) || !p.lines.length || p.lines.length > 1000) fail('invalid_payload', 'The statement has no lines');
    const rows = p.lines.map((l, i) => ({ id: `${ev.id}/${i}`, acct, date: isDate(l?.date) ? l.date : fail('invalid_payload', `Line ${i + 1}: the date is not valid`), desc: str(l.desc, 'Description', 300, false) ?? '', ref: str(l.ref, 'Reference', 120, false), amount: amount(l.amount, 'Amount', { min: -1e13 }), n: l.n ?? 0, match: null }));
    // Importing an overlapping statement must not duplicate lines. n tells identical lines in one file apart.
    const key = (r) => `${r.acct}|${r.date}|${r.amount}|${r.ref ?? ''}|${r.desc}|${r.n}`, have = new Set(Object.values(s.stmt).map(key));
    const fresh = rows.filter((r) => r.amount && !have.has(key(r)));
    if (!fresh.length) fail('duplicate', 'Every line in this statement is already imported');
    for (const r of fresh) s.stmt[r.id] = r;
  },
  'recon.match'(s, p) {
    const l = own(s.stmt, p.line) ?? fail('invalid_payload', 'Unknown statement line');
    if (l.match) fail('reconciled', 'That line is already matched');
    if (!Array.isArray(p.entries) || !p.entries.length || new Set(p.entries).size !== p.entries.length) fail('invalid_payload', 'Choose an entry to match');
    let t = 0;
    for (const k of p.entries) {
      const x = entryLine(s, k);
      if (!x || x.a !== l.acct) fail('invalid_payload', 'That entry is in another account');
      if (s.matched[k]) fail('reconciled', 'That entry is already matched');
      t += x.v;
    }
    if (t !== l.amount) fail('totals_mismatch', 'The amounts are not equal');
    l.match = p.entries.slice();
    for (const k of p.entries) s.matched[k] = l.id;
  },
  'recon.unmatch'(s, p) {
    const l = own(s.stmt, p.line);
    if (!l?.match) fail('invalid_payload', 'That line is not matched');
    for (const k of l.match) delete s.matched[k];
    l.match = null;
  },
  'period.close'(s, p) {
    if (!isDate(p.through) || (s.lockedThrough && p.through < s.lockedThrough)) fail('invalid_payload', 'Choose a later closing date');
    s.lockedThrough = p.through;
  },
};
export function entryLine(s, key) {
  const cut = String(key).lastIndexOf('/'), id = String(key).slice(0, cut), i = Number(String(key).slice(cut + 1));
  const d = own(s.docs, id.slice(0, id.lastIndexOf('/')));
  return d?.entries.includes(id) ? s.journal.find((e) => e.id === id)?.lines[i] : undefined;
}
function orgFields(p) {
  const bp = amount(p.taxBp ?? 0, 'Tax rate');
  if (bp > 10000) fail('invalid_payload', 'The tax rate is not valid');
  return {
    name: str(p.name, 'Business name', 120), currency: /^[A-Z]{3}$/.test(p.currency) ? p.currency : fail('invalid_payload', 'Choose a currency'), taxBp: bp, taxName: str(p.taxName ?? 'VAT', 'Tax name', 12),
    taxRegistered: !!p.taxRegistered, taxId: str(p.taxId, 'Tax number', 40, false), minCash: amount(p.minCash ?? 0, 'Lowest safe cash'), email: str(p.email, 'Email', 120, false),
  };
}

/** What each kind of user may record. Every signed-in user holds a full copy of the books, so cashiers use MobiPOS instead. */
const SERVER_ONLY = ['pay.request', 'pay.settle'];
export function allowed(role, ev) {
  if (SERVER_ONLY.includes(ev.type) || ev.payload?.pos || ev.payload?.gateway || ev.payload?.kind === 'tillcount') return false;
  if (role === 'owner') return true;
  return role === 'accountant' && !['org.setup', 'org.update'].includes(ev.type);
}
/** Every figure that must agree. Used by the tests and by the in-app books check. */
export function audit(s) {
  const bad = [], tot = Object.values(s.bal).reduce((a, b) => a + b, 0);
  if (tot) bad.push(`Trial balance is out by ${tot}`);
  const chk = (name, a, b) => { if (a !== b) bad.push(`${name}: ledger ${a}, detail ${b}`); };
  const ps = Object.values(s.parties), ds = Object.values(s.docs);
  chk('Receivables', s.bal[1100] ?? 0, sum(ps, 'ar')); chk('Payables', -(s.bal[2000] ?? 0), sum(ps, 'ap'));
  chk('Inventory', s.bal[1200] ?? 0, sum(Object.values(s.items), 'value'));
  const un = (k) => ds.filter((d) => k.includes(d.kind) && !d.voided).reduce((t, d) => t + (d.unallocated ?? 0), 0);
  chk('Open invoices', sum(ps, 'ar'), ds.filter((d) => d.kind === 'sale').reduce((t, d) => t + open(d), 0) - un(['receipt', 'refund']));
  chk('Open bills', sum(ps, 'ap'), ds.filter((d) => d.kind === 'purchase').reduce((t, d) => t + open(d), 0) - un(['payment']));
  return bad;
}
