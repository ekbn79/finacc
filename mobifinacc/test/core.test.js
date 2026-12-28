import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { apply, emptyState, audit, openAmount, allowed } from '../public/core/ledger.js';
import { mulDiv, parseMoney, taxIn, lineTotal, addDays } from '../public/core/num.js';
import { sha256, seal, verify, canonical } from '../public/core/chain.js';
import { profitLoss, balanceSheet, suggest, reconciliation, aging } from '../public/core/reports.js';
import { cashForecast, stockForecast } from '../public/core/forecast.js';
import { triggers } from '../public/core/triggers.js';
import { toDraft, insights } from '../public/core/scan.js';
import { readStatement, toCsv } from '../public/core/csv.js';
import { makeBackup, openBackup } from '../public/core/backup.js';
import { sampleEvents } from '../public/core/sample.js';

const D = '2026-12-01';
function shop({ taxRegistered = true } = {}) {
  const s = emptyState(); let n = 0;
  const go = (type, payload, id = `e${++n}`) => { apply(s, { id, type, at: `${D}T08:00:00Z`, by: 't', payload }); assert.deepEqual(audit(s), []); return id; };
  go('org.setup', { name: 'Shop', currency: 'MWK', taxBp: 1750, taxRegistered });
  go('party.save', { id: 'c', name: 'Cust', kind: 'customer', terms: 30, limit: 500000 });
  go('party.save', { id: 'v', name: 'Vend', kind: 'supplier', terms: 14 });
  go('item.save', { id: 'i', name: 'Sugar 1 kg', price: 11750, taxBp: 1750 });
  return { s, go, doc: (p, id) => go('doc.post', { date: D, ...p }, id) };
}
const code = (c) => (e) => e.code === c;
const line = (qty, price, x = {}) => ({ item: 'i', qty: qty * 1000, price, taxBp: 1750, ...x });

test('sha256 agrees with node for every padding boundary', () => {
  for (const len of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 1000]) { const t = 'é'.repeat(len); assert.equal(sha256(t), createHash('sha256').update(t).digest('hex')); }
});
test('rounding is half up, signed and exact past 2^53', () => {
  assert.equal(mulDiv(5, 1, 10), 1); assert.equal(mulDiv(-5, 1, 10), -1); assert.equal(mulDiv(9999999999999, 1750, 11750), 1489361702128);
  assert.equal(taxIn(25100, 1500), 3274); assert.equal(lineTotal(2000, 12550), 25100);
});
test('money text', () => { assert.equal(parseMoney('MK 1,250.50'), 125050); assert.equal(parseMoney('(12.005)'), -1201); assert.equal(parseMoney('1.2.3'), null); assert.equal(parseMoney('12a'), null); assert.equal(parseMoney(''), null); });

test('buy, sell on credit, collect in parts', () => {
  const { s, doc } = shop();
  doc({ kind: 'purchase', party: 'v', lines: [line(10, 5875)], payments: [] });
  assert.equal(s.items.i.value, 50000); assert.equal(s.bal[1300], 8750); assert.equal(s.parties.v.ap, 58750);
  const inv = doc({ kind: 'sale', party: 'c', lines: [line(4, 11750)], payments: [{ acct: '1000', amount: 7000 }] });
  assert.equal(s.bal[4000], -40000); assert.equal(s.bal[2100], -7000); assert.equal(s.bal[5000], 20000); assert.equal(openAmount(s.docs[inv]), 40000);
  doc({ kind: 'receipt', party: 'c', acct: '1020', amount: 25000, fee: 300 });
  assert.equal(openAmount(s.docs[inv]), 15000); assert.equal(s.bal[1020], 24700); assert.equal(s.bal[6500], 300);
  doc({ kind: 'receipt', party: 'c', acct: '1020', amount: 20000 });
  assert.equal(s.parties.c.ar, -5000);
  const inv2 = doc({ kind: 'sale', party: 'c', lines: [line(1, 11750)] });
  assert.equal(openAmount(s.docs[inv2]), 6750, 'money on account is used first');
  assert.equal(profitLoss(s, D, D).gross, 25000);
  const b = balanceSheet(s, D); assert.equal(b.totalAssets, b.totalLiabilities + b.totalEquity);
});
test('unregistered business carries tax in the cost of stock', () => {
  const { s, doc } = shop({ taxRegistered: false });
  doc({ kind: 'purchase', lines: [line(10, 5875)], payments: [{ acct: '1000', amount: 58750 }] });
  assert.equal(s.items.i.value, 58750); assert.equal(s.bal[1300] ?? 0, 0);
});
test('cancelling puts everything back', () => {
  const { s, go, doc } = shop();
  doc({ kind: 'purchase', party: 'v', lines: [line(3, 10001)] });
  const before = JSON.stringify([s.bal, s.items.i.qty, s.items.i.value, s.parties.c.ar]);
  const inv = doc({ kind: 'sale', party: 'c', lines: [line(2, 11750)] }), r = doc({ kind: 'receipt', party: 'c', acct: '1000', amount: 5000 });
  assert.throws(() => go('doc.void', { doc: inv, date: D, reason: 'x' }), code('has_payments'));
  go('doc.void', { doc: r, date: D, reason: 'x' }); go('doc.void', { doc: inv, date: D, reason: 'x' });
  assert.equal(JSON.stringify([Object.fromEntries(Object.entries(s.bal).filter(([, v]) => v)), s.items.i.qty, s.items.i.value, s.parties.c.ar]), before);
  assert.throws(() => go('doc.void', { doc: inv, date: D, reason: 'x' }), /already cancelled/);
});
test('a refused entry changes nothing', () => {
  const { s, go, doc } = shop();
  doc({ kind: 'purchase', party: 'v', lines: [line(3, 10000)] });
  const snap = JSON.stringify(s);
  const no = (p, c) => { assert.throws(() => doc(p), code(c)); assert.equal(JSON.stringify(s), snap); };
  no({ kind: 'sale', lines: [line(4, 100)], payments: [{ acct: '1000', amount: 400 }] }, 'not_enough_stock');
  no({ kind: 'sale', lines: [line(1, 100)] }, 'customer_required');
  no({ kind: 'sale', party: 'c', lines: [line(1, 900000)] }, 'credit_limit');
  no({ kind: 'sale', lines: [line(1, 100, { total: 99 })], payments: [{ acct: '1000', amount: 100 }] }, 'totals_mismatch');
  no({ kind: 'sale', lines: [line(1, 100)], payments: [{ acct: '4000', amount: 100 }] }, 'invalid_payload');
  no({ kind: 'sale', lines: [line(1, 100.5)], payments: [] }, 'invalid_payload');
  no({ kind: 'journal', memo: 'x', lines: [{ a: '1000', v: 5 }, { a: '3000', v: -4 }] }, 'totals_mismatch');
  no({ kind: 'constructor', lines: [] }, 'invalid_payload');
  assert.throws(() => go('party.save', { id: '__proto__', name: 'x', kind: 'customer' }), code('invalid_payload'));
  go('period.close', { through: D }); assert.throws(() => doc({ kind: 'income', acct: '1000', amount: 5, memo: 'x' }), code('period_closed'));
});
test('till sales beyond stock are accepted and settle to the real cost', () => {
  const { s, doc } = shop({ taxRegistered: false });
  const pos = { device: 'd' };
  doc({ kind: 'sale', pos, lines: [line(2, 11750)], payments: [{ acct: '1000', amount: 23500 }] });
  assert.equal(s.items.i.qty, -2000);
  doc({ kind: 'purchase', party: 'v', lines: [line(5, 6000)] });
  assert.equal(s.items.i.qty, 3000); assert.equal(s.items.i.value, 18000); assert.equal(s.bal[5000], 12000);
});
test('refunds restock at the original cost and cannot exceed the sale', () => {
  const { s, doc } = shop();
  doc({ kind: 'purchase', party: 'v', lines: [line(10, 5875)] });
  const sale = doc({ kind: 'sale', lines: [line(4, 11750)], payments: [{ acct: '1000', amount: 47000 }] });
  doc({ kind: 'refund', sale, restock: true, lines: [line(1, 11750)], payments: [{ acct: '1000', amount: 11750 }] });
  assert.equal(s.items.i.qty, 7000); assert.equal(s.items.i.value, 35000); assert.equal(s.bal[1000], 35250);
  assert.throws(() => doc({ kind: 'refund', sale, lines: [line(4, 11750)], payments: [{ acct: '1000', amount: 47000 }] }), code('refund_exceeds_sale'));
});
test('random trading keeps every sub-ledger equal to the ledger', () => {
  const { s, go, doc } = shop(); let seed = 11; const r = (n) => (seed = (seed * 48271) % 2147483647) % n; const posted = [];
  let ok = 0;
  for (let k = 0; k < 1500; k++) {
    try {
      const q = r(9) + 1, p = r(9000) + 100, total = q * p, pay = r(3) ? r(total + 1) : total;
      const t = r(8);
      if (t < 2) posted.push(doc({ kind: 'purchase', party: 'v', lines: [line(q * 2, p), { name: 'x', qty: 1000, price: r(500), taxBp: 0 }], payments: [] }));
      else if (t < 5) posted.push(doc({ kind: 'sale', party: 'c', overLimit: true, pos: r(2) ? { device: 'd' } : undefined, lines: [line(q, p)], payments: pay ? [{ acct: '1000', amount: pay }] : [] }));
      else if (t === 5) posted.push(doc({ kind: r(2) ? 'receipt' : 'payment', party: r(2) ? 'c' : 'v', acct: '1010', amount: r(50000) + 1, fee: 0 }));
      else if (t === 6 && posted.length) { const src = s.docs[posted[r(posted.length)]]; if (src.kind === 'sale') { const l = src.lines[0]; posted.push(doc({ kind: 'refund', sale: src.id, restock: !!r(2), lines: [{ ...l, qty: 1000, total: undefined, tax: undefined }], payments: [] })); } }
      else if (posted.length) go('doc.void', { doc: posted[r(posted.length)], date: D, reason: 'x' });
      ok++;
    } catch (e) { if (!e.code || e.code === 'ERR_ASSERTION') throw e; }
  }
  assert.ok(ok > 700, `only ${ok} accepted`);
});
test('chain finds edits, removals and reordering', () => {
  const b = []; for (let i = 0; i < 5; i++) b.push(seal({ id: `x${i}`, type: 't', at: 'a', by: 'b', payload: { i, z: { b: 1, a: [1, null] } } }, b.at(-1)));
  assert.equal(verify(b), null);
  const edit = structuredClone(b); edit[2].payload.i = 9; assert.equal(verify(edit).seq, 3);
  assert.equal(verify(b.filter((_, i) => i !== 1)).seq, 3); assert.equal(verify([b[1], b[0]]).seq, 2);
  assert.equal(canonical({ b: 1, a: { d: undefined, c: 'é"' } }), '{"a":{"c":"é\\""},"b":1}');
});
test('statement import, matching and re-import', () => {
  const { s, go, doc } = shop();
  doc({ kind: 'opening', acct: '1010', amount: 100000 }); doc({ kind: 'income', acct: '1010', amount: 5000, memo: 'x', ref: 'DEP-77' });
  const csv = 'Acme Bank\nDate,Narration,Ref,Debit,Credit,Balance\n01/12/2026,Opening,,,"1,000.00",1000\n02/12/2026,"Deposit, DEP77",Q1,,50.00,1050\n03/12/2026,Ledger fee,,2.50,,1047.50\nTotals,,,,,\n';
  const st = readStatement(csv, 'MWK'); assert.equal(st.lines.length, 3); assert.equal(st.skipped, 1); assert.equal(st.lines[2].amount, -250);
  go('stmt.import', { acct: '1010', lines: st.lines }); assert.throws(() => go('stmt.import', { acct: '1010', lines: st.lines }), code('duplicate'));
  const m = suggest(s, '1010'); assert.equal(m.length, 2); for (const x of m) go('recon.match', { line: x.line, entries: [x.entry] });
  const rec = reconciliation(s, '1010'); assert.equal(rec.statement, 104750); assert.equal(rec.ledger, 105000); assert.equal(rec.unmatchedLines.length, 1);
  assert.throws(() => go('doc.void', { doc: s.order[1], date: D, reason: 'x' }), code('reconciled'));
});
test('two equal candidates are not called sure', () => {
  const { s, go, doc } = shop();
  doc({ kind: 'income', acct: '1010', amount: 5000, memo: 'a' }); doc({ kind: 'income', acct: '1010', amount: 5000, memo: 'b' });
  go('stmt.import', { acct: '1010', lines: [{ date: D, desc: 'dep', amount: 5000 }] });
  assert.equal(suggest(s, '1010')[0].sure, false);
});
test('scan: tax-exclusive bill becomes exact tax-inclusive lines', () => {
  const { s } = shop();
  const raw = { kind: 'supplier_bill', party_name: 'Vend Ltd', document_number: 'A1', date: D, currency: 'MWK', lines: [{ description: 'Sugar 1 kg', quantity: '3', unit_price: '50.00', amount: '150.00' }, { description: 'Bags', quantity: '7', unit_price: '1.43', amount: '10.01' }], subtotal: '160.01', tax: '28.00', total: '188.01', payment_method: 'credit', unclear: [] };
  const d = toDraft(s, raw, D); assert.deepEqual(d.warnings, []); assert.equal(d.party, 'v'); assert.equal(d.lines[0].item, 'i'); assert.equal(d.paid, 0);
  assert.equal(d.lines.reduce((t, l) => t + lineTotal(l.qty, l.price, l.discount), 0), 18801);
  apply(s, { id: 'z', type: 'doc.post', at: '', by: '', payload: { ...d, payments: [] } }); assert.deepEqual(audit(s), []);
  assert.match(insights(s, d, D)[0].text, /already recorded/);
});
test('scan: figures that disagree are flagged, junk does not crash', () => {
  const { s } = shop();
  const d = toDraft(s, { kind: 'expense_receipt', date: '2027-01-05', lines: [{ description: 'Taxi', quantity: '2', unit_price: '100', amount: '250' }], total: '300', currency: 'USD' }, D);
  assert.ok(d.warnings.filter((w) => w.level === 'high').length >= 4, JSON.stringify(d.warnings));
  for (const raw of [null, {}, { kind: 'supplier_bill', lines: 'x', total: 'abc', unclear: 5 }, { kind: 'our_sale', lines: [null, {}] }]) insights(s, toDraft(s, raw, D), D);
});
test('sample shop is sound, and forecasts and alerts read it', () => {
  const s = emptyState(); for (const e of sampleEvents('2026-12-28')) apply(s, e);
  assert.deepEqual(audit(s), []);
  const f = cashForecast(s, '2026-12-28'); assert.equal(f.points.length, 31); assert.ok(f.points.every((p) => p.lo <= p.v && p.v <= p.hi)); assert.ok(!f.rough);
  assert.ok(stockForecast(s, '2026-12-28').some((x) => x.low)); const t = triggers(s, '2026-12-28'); assert.ok(t.length >= 3, JSON.stringify(t));
  assert.ok(Object.values(s.accounts).filter((a) => a.money).every((a) => (s.bal[a.code] ?? 0) >= 0), JSON.stringify(s.bal));
});
test('forecast adds known dates to the run rate', () => {
  const { s, doc } = shop(); doc({ kind: 'opening', acct: '1000', amount: 100000 });
  doc({ kind: 'purchase', party: 'v', lines: [line(2, 5000)] });
  const f = cashForecast(s, D, 30); assert.equal(f.points[13].v, 100000); assert.equal(f.points[14].v, 90000); assert.equal(f.rough, true);
  assert.equal(aging(s, 'purchase', addDays(D, 60))[0].b[2], 10000);
});
test('backup opens only with the passphrase and only if whole', async () => {
  const b = [seal({ id: 'a', type: 't', at: '', by: '', payload: { n: 'é' } })], f = await makeBackup(b, 'correct horse battery', 'Shop');
  assert.ok(!f.includes('payload')); assert.deepEqual((await openBackup(f, 'correct horse battery')).blocks, b);
  await assert.rejects(openBackup(f, 'wrong horse battery'), /Wrong passphrase/); await assert.rejects(openBackup(f.replace('"Shop"', '"Shap"'), 'correct horse battery'), /damaged/);
});
test('roles and spreadsheet safety', () => {
  const sale = { type: 'doc.post', payload: { kind: 'sale' } };
  assert.ok(allowed('accountant', sale)); assert.ok(!allowed('accountant', { type: 'org.update', payload: {} })); assert.ok(!allowed('viewer', sale));
  assert.ok(!allowed('owner', { type: 'pay.settle', payload: {} })); assert.ok(!allowed('owner', { type: 'doc.post', payload: { kind: 'sale', pos: {} } }));
  assert.equal(toCsv([['=1+1', '-5.20', 'a,b']]), "'=1+1,-5.20,\"a,b\"\r\n");
});

test('forecast expects usual supplier payments to go on after the last known bill', () => {
  const s = emptyState(); let n = 0; const at = '2026-06-30', ev = (type, payload) => { const id = `f${++n}`; apply(s, { id, type, at: `${at}T00:00:00Z`, by: 't', payload }); return id; };
  ev('org.setup', { name: 'F', currency: 'MWK' }); ev('party.save', { id: 'sup', name: 'Sup', kind: 'supplier', terms: 7 });
  for (let k = 55; k >= 0; k--) {
    const date = addDays(at, -k); ev('doc.post', { kind: 'sale', date, lines: [{ name: 'x', qty: 1000, price: 10000 }], payments: [{ acct: '1000', amount: 10000 }] });
    if (k % 7 === 0) { ev('doc.post', { kind: 'purchase', date, party: 'sup', lines: [{ name: 'y', qty: 1000, price: 63000 }] }); if (k < 55 && k > 0) ev('doc.post', { kind: 'payment', date, party: 'sup', acct: '1000', amount: 63000 }); }
  }
  // 10,000 a day comes in and about 9,000 a day goes back out, so cash must not climb by 10,000 a day.
  const f = cashForecast(s, at, 56), rise = f.end.v - f.points[0].v; assert.ok(rise < 56 * 10000 * 0.35, `rise ${rise}`); assert.ok(f.usualOut > 200000);
});
