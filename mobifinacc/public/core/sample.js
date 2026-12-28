// A made-up grocery shop with nine weeks of trading, for looking around before setting up.
import { addDays, taxIn, lineTotal, mulDiv } from './num.js';
export function sampleEvents(at) {
  let n = 0, seed = 7; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647, out = [];
  const add = (date, type, payload) => { const id = `demo-${++n}`; out.push({ id, type, at: `${date}T09:00:00Z`, by: 'Sample', payload }); return id; };
  const day = (k) => addDays(at, k), bp = 1750;
  add(day(-63), 'org.setup', { name: 'Sample Grocers', currency: 'MWK', taxBp: bp, taxName: 'VAT', taxRegistered: true, minCash: 30000000 });
  for (const [id, name, terms, limit] of [['c1', 'Lakeview Lodge', 14, 150000000], ['c2', 'Chikondi Catering', 7, 60000000], ['c3', 'St Mary School', 30, 200000000]]) add(day(-63), 'party.save', { id, name, kind: 'customer', phone: '0999555010', terms, limit });
  for (const [id, name, terms] of [['s1', 'Capital Wholesalers', 14], ['s2', 'Valley Farms', 7]]) add(day(-63), 'party.save', { id, name, kind: 'supplier', phone: '0888555020', terms });
  const items = [['i1', 'Maize flour 5 kg', 'bag', 1150000, 830000, 20, 's1', 9], ['i2', 'Cooking oil 2 L', 'bottle', 1480000, 1090000, 12, 's1', 5], ['i3', 'Sugar 1 kg', 'packet', 340000, 252000, 30, 's1', 11], ['i4', 'Eggs, tray of 30', 'tray', 1250000, 980000, 8, 's2', 3], ['i5', 'Laundry soap', 'bar', 160000, 112000, 25, 's1', 7], ['i6', 'Tea 250 g', 'packet', 420000, 305000, 10, 's1', 2]];
  for (const [id, name, unit, price, cost, re, supplier] of items) add(day(-63), 'item.save', { id, name, unit, price, taxBp: bp, reorder: re * 1000, lead: 5, supplier, cost });
  add(day(-63), 'doc.post', { kind: 'opening', date: day(-63), acct: '1000', amount: 25000000 });
  add(day(-63), 'doc.post', { kind: 'opening', date: day(-63), acct: '1010', amount: 140000000 });
  add(day(-63), 'doc.post', { kind: 'opening', date: day(-63), acct: '1020', amount: 45000000 });
  const stock = {}, line = (i, q, price) => { const total = lineTotal(q * 1000, price); return { item: i[0], name: i[1], qty: q * 1000, price, taxBp: bp, tax: taxIn(total, bp), total }; };
  for (const i of items) { stock[i[0]] = i[7] * 12; add(day(-63), 'doc.post', { kind: 'stock', date: day(-63), item: i[0], qty: i[7] * 12000, cost: i[4], reason: 'opening' }); }
  const bills = [];
  for (let k = -62; k <= 0; k++) {
    const d = day(k), dow = new Date(d).getUTCDay();
    if (dow === 0) continue;
    const busy = dow === 6 ? 1.6 : dow === 5 ? 1.3 : 0.9;
    for (const acct of ['1000', '1020']) {
      const ls = items.map((i) => [i, Math.min(stock[i[0]], Math.round(i[7] * busy * (0.25 + rnd() * 0.4)))]).filter((x) => x[1] > 0).map(([i, q]) => { stock[i[0]] -= q; return line(i, q, i[3]); });
      if (ls.length) add(d, 'doc.post', { kind: 'sale', date: d, lines: ls, payments: [{ acct, amount: ls.reduce((t, l) => t + l.total, 0), ref: acct === '1020' ? `MM${70000 + n}` : null }] });
    }
    if (k % 9 === 0 && k < -3) { const i = items[Math.abs(k / 9) % 3], q = Math.min(stock[i[0]], 14); if (q > 0) { stock[i[0]] -= q; const c = `c${(Math.abs(k / 9) % 3) + 1}`; add(d, 'doc.post', { kind: 'sale', date: d, party: c, lines: [line(i, q, i[3])], payments: [] }); } }
    if (k % 11 === 0 && k < -8) add(d, 'doc.post', { kind: 'receipt', date: d, party: 'c1', acct: '1010', amount: 9000000, ref: `DEP${400 - k}` });
    for (const sup of ['s1', 's2']) {
      const low = items.filter((i) => i[6] === sup && stock[i[0]] < i[7] * 4);
      if (!low.length || k > -3) continue;
      const ls = low.map((i) => { const q = i[7] * 9; stock[i[0]] += q; return line(i, q, mulDiv(i[4], 10000 + bp, 10000) + (k > -20 && i[0] === 'i3' ? 38000 : 0)); }), amt = ls.reduce((t, l) => t + l.total, 0);
      add(d, 'doc.post', { kind: 'purchase', date: d, party: sup, ref: `${sup === 's1' ? 'CW' : 'VF'}-${8000 + n}`, lines: ls, payments: [] }); bills.push([k + (sup === 's1' ? 13 : 6), sup, amt]);
    }
    for (const b of bills.filter((x) => x[0] === k || (x[0] < k && !x[3]))) { if (b[0] > -4) continue; b[3] = 1; add(d, 'doc.post', { kind: 'payment', date: d, party: b[1], acct: '1010', amount: b[2], fee: 50000 }); }
    if (dow === 1) add(d, 'doc.post', { kind: 'purchase', date: d, lines: [{ name: 'Delivery and minibus', qty: 1000, price: 1450000, acct: '6200' }], payments: [{ acct: '1000', amount: 1450000 }] });
    if (dow === 5) { add(d, 'doc.post', { kind: 'purchase', date: d, lines: [{ name: 'Shop assistants', qty: 1000, price: 8500000, acct: '6100' }], payments: [{ acct: '1000', amount: 8500000 }] }); add(d, 'doc.post', { kind: 'transfer', date: d, from: '1020', to: '1010', amount: 60000000, fee: 60000 }); add(d, 'doc.post', { kind: 'transfer', date: d, from: '1000', to: '1010', amount: 45000000 }); }
    if (d.endsWith('-02') || d.endsWith('-03') && new Date(day(k - 1)).getUTCDay() === 0) add(d, 'doc.post', { kind: 'purchase', date: d, lines: [{ name: 'Shop rent', qty: 1000, price: 35000000, acct: '6000' }], payments: [{ acct: '1010', amount: 35000000 }] });
  }
  return out;
}
