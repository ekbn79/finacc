import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { buildLine, buildRefundLines, parseDecimal, sumLines, checkPin, hashPin, canonical } from '../public/core.js';
import { MemoryStore } from '../public/store.js';
import { HttpApi, cleanServerUrl } from '../public/api.js';
import { Pos } from '../public/pos.js';
import { makeServer } from '../server/test-server.mjs';

async function till(t) {
  const server = makeServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`, net = { up: true };
  const make = (s, tok) => new HttpApi(net.up ? s : 'http://127.0.0.1:1', tok);
  const store = new MemoryStore(), pos = new Pos(store, make);
  await pos.load();
  assert.equal(await pos.pair(url, 'trym ob1p', 'Till 1'), true);
  await pos.openShift('Thandi', 50000);
  const cash = (cart, extra = {}) => {
    const total = sumLines(cart.map(c => buildLine(pos.products.get(c.product_id), c.qty, c.discount))).total;
    return pos.sell({ cashier: 'Thandi', cart, payments: [{ method: 'cash', amount: total }], ...extra });
  };
  return { server, url, net, store, pos, cash, make, books: server.standin.s };
}
const stockInBooks = (books, id) => books.products.find(p => p.id === id).stock;
const balanced = books => books.journal.every(j => j.lines.reduce((s, l) => s + l[1] - l[2], 0) === 0);

test('money: line, tax and typed amounts', () => {
  assert.deepEqual(sumLines([buildLine({ id: 'a', name: 'A', price: 12550, tax_bp: 1500 }, 2000)]), { subtotal: 21826, tax: 3274, total: 25100 });
  assert.equal(buildLine({ id: 'a', name: 'A', price: 2499, tax_bp: 0 }, 755).total, 1887); // 1886.745
  assert.throws(() => buildLine({ id: 'a', name: 'A', price: 100, tax_bp: 0 }, 1000, 101));
  for (const [s, n] of [['1234.50', 123450], ['1 234,50', 123450], ['1,234.50', 123450], ['1,234', 123400], ['12,5', 1250], ['.5', 50], ['7', 700], ['1.234,50', 123450],
    ['', null], ['abc', null], ['1.234', null], ['-5', null]]) assert.equal(parseDecimal(s, 2), n, s);
  assert.equal(parseDecimal('0,755', 3), 755);
  assert.equal(canonical({ b: 1, a: [null, true, 'é'] }), '{"a":[null,true,"é"],"b":1}');
});

test('partial refunds give back exactly what was paid, on valid lines', () => {
  let sale, done;
  for (const discount of [0, 1, 2, 100, 998]) {
    sale = { lines: [buildLine({ id: 'a', name: 'A', price: 333, tax_bp: 1750 }, 3000, discount)] }; done = [];
    for (let i = 0; i < 3; i++) done.push({ lines: buildRefundLines(sale, done, { a: 1000 }) });
    assert.equal(done.reduce((s, r) => s + r.lines[0].total, 0), sale.lines[0].total);
    for (const { lines: [l] } of done) assert.deepEqual(l, buildLine({ id: 'a', name: 'A', price: 333, tax_bp: 1750 }, 1000, l.discount));
  }
  assert.throws(() => buildRefundLines(sale, done, { a: 1000 }), /Only 0/);
});

test('PINs verify, and plain http servers are refused', async () => {
  const h = await hashPin('2468');
  assert.equal(await checkPin('2468', h), true);
  assert.equal(await checkPin('2469', h), false);
  assert.throws(() => cleanServerUrl('http://books.example.com'));
  assert.equal(cleanServerUrl('books.example.com/'), 'https://books.example.com');
});

test('sells offline, then posts once when the network returns', async t => {
  const { net, pos, cash, books } = await till(t);
  await pos.syncNow();
  const before = pos.stockOf('p1');
  net.up = false;
  await cash([{ product_id: 'p1', qty: 2000 }]);
  await cash([{ product_id: 'p1', qty: 1000 }]);
  assert.equal(await pos.syncNow(), false);
  assert.equal(pos.sync.state, 'offline');
  assert.equal(pos.pending.length, 2);
  assert.equal(pos.stockOf('p1'), before - 3000);
  assert.equal(stockInBooks(books, 'p1'), before);
  net.up = true;
  assert.equal(await pos.syncNow(), true);
  assert.equal(pos.pending.length, 0);
  assert.equal(pos.stockOf('p1'), before - 3000);
  assert.equal(stockInBooks(books, 'p1'), before - 3000);
  assert.equal(books.journal.length, 2);
  assert.ok(balanced(books));
});

test('a lost reply does not post a sale twice', async t => {
  const { server, pos, cash, books } = await till(t);
  await pos.syncNow();
  await cash([{ product_id: 'p5', qty: 1000 }]);
  server.dropReplies = 1;
  assert.equal(await pos.syncNow(), false);
  assert.equal(books.journal.length, 1, 'the books did receive it');
  assert.equal(pos.pending.length, 1, 'the till does not know that');
  assert.equal(await pos.syncNow(), true);
  assert.equal(books.journal.length, 1);
  assert.equal(pos.stockOf('p5'), stockInBooks(books, 'p5'));
});

test('sales rung up at the same moment keep one unbroken chain', async t => {
  const { pos, cash, books } = await till(t);
  await Promise.all(Array.from({ length: 120 }, () => cash([{ product_id: 'p11', qty: 1000 }])));
  assert.deepEqual(pos.events.map(e => e.seq), Array.from({ length: 121 }, (_, i) => i + 1));
  assert.equal(await pos.syncNow(), true);
  assert.equal(books.journal.length, 120);
});

test('an edited sale is caught by the seal', async t => {
  const { pos, store, cash } = await till(t);
  const e = await cash([{ product_id: 'p1', qty: 1000 }]);
  await store.commit([['events', { ...e, payload: { ...e.payload, cashier: 'Someone else' } }]]);
  assert.equal(await pos.syncNow(), false);
  assert.equal(pos.sync.code, 'chain_broken');
});

test('a rejected sale is flagged and does not block the next one', async t => {
  const { pos, cash, books } = await till(t);
  await pos.syncNow();
  books.products = books.products.filter(p => p.id !== 'p2');
  const bad = await cash([{ product_id: 'p2', qty: 1000 }]);
  await cash([{ product_id: 'p1', qty: 1000 }]);
  assert.equal(await pos.syncNow(), true);
  assert.deepEqual(pos.rejected.map(e => e.id), [bad.id]);
  assert.equal(books.journal.length, 1);
});

test('books restored from an older backup get the missing sales again', async t => {
  const { server, pos, cash } = await till(t);
  await pos.syncNow();
  const backup = structuredClone(server.standin.s);
  await cash([{ product_id: 'p1', qty: 1000 }]);
  await cash([{ product_id: 'p1', qty: 1000 }]);
  await pos.syncNow();
  server.standin.s = backup;
  await cash([{ product_id: 'p1', qty: 1000 }]);
  assert.equal(await pos.syncNow(), true);
  assert.equal(server.standin.s.journal.length, 3);
  assert.equal(pos.stockOf('p1'), stockInBooks(server.standin.s, 'p1'));
});

test('a disconnected till keeps its sales and sends them after pairing again', async t => {
  const { url, server, pos, cash, books } = await till(t);
  await pos.syncNow();
  await cash([{ product_id: 'p1', qty: 1000 }]);
  server.dropReplies = 1;
  await pos.syncNow(); // posted, but the till missed the reply
  await cash([{ product_id: 'p1', qty: 1000 }]);
  Object.values(books.devices)[0].revoked = true;
  assert.equal(await pos.syncNow(), false);
  assert.equal(pos.sync.code, 'device_revoked');
  books.codes.push('NEWC0DE2');
  assert.equal(await pos.pair(url, 'NEWC0DE2', 'Till 1'), true);
  assert.equal(pos.pending.length, 0);
  assert.equal(books.journal.length, 2);
});

test('credit limit, refunds and the drawer count', async t => {
  const { pos, cash, books } = await till(t);
  await assert.rejects(pos.sell({ cashier: 'T', customer_id: 'c1', cart: [{ product_id: 'p13', qty: 20000 }], payments: [{ method: 'account', amount: 25000000 }] }), /credit limit/);
  await assert.rejects(pos.sell({ cashier: 'T', cart: [{ product_id: 'p1', qty: 1000 }], payments: [{ method: 'cash', amount: 1 }] }), /add up/);
  assert.equal(pos.creditLeft('c2'), 40000000);
  pos.customers.get('c2').credit_limit = 0;
  assert.equal(pos.creditLeft('c2'), Infinity);
  const sale = await cash([{ product_id: 'p1', qty: 2000 }]);
  await pos.refund({ sale_id: sale.id, asked: { p1: 1000 }, method: 'cash', reason: 'Damaged', restock: false, cashier: 'Grace' });
  await pos.moveCash('Grace', 'out', 10000, 'Bank deposit');
  assert.equal(pos.shift.expected, 50000 + 1700000 - 850000 - 10000);
  await assert.rejects(pos.moveCash('Grace', 'out', 999999999, 'x'), /not enough cash/);
  await pos.closeShift('Grace', 47000);
  assert.equal(pos.shift, null);
  await assert.rejects(cash([{ product_id: 'p1', qty: 1000 }]), /Open a shift/);
  await pos.syncNow();
  assert.ok(balanced(books));
  assert.equal(stockInBooks(books, 'p1'), 36000);
});

test('a full catalogue retires products the books no longer list', async t => {
  const { pos, store, books } = await till(t);
  await pos.syncNow();
  books.products = books.products.filter(p => p.id !== 'p3');
  await store.commit([['meta', { key: 'cursor', value: null }]]);
  await pos.syncNow();
  assert.equal(pos.products.get('p3').active, false);
  assert.equal(pos.products.get('p1').active, true);
});

test('mobile money collection is idempotent and carries its proof into the sale', async t => {
  const { pos } = await till(t);
  await pos.syncNow();
  const api = pos.api(), req = { id: crypto.randomUUID(), method: 'mobile_money', provider: 'Airtel Money', phone: '0991 234 567', amount: 850000 };
  assert.equal((await api.collect(req)).status, 'pending');
  assert.equal((await api.collect(req)).id, req.id);
  await assert.rejects(api.collect({ ...req, id: crypto.randomUUID(), phone: '12' }), /Malawi mobile/);
  const sale = await pos.sell({ cashier: 'T', cart: [{ product_id: 'p1', qty: 1000 }], payments: [{ method: 'mobile_money', provider: 'Airtel Money', amount: 850000, reference: 'SIM-1', collection_id: req.id }] });
  assert.equal(sale.payload.payments[0].status, 'confirmed');
  const typed = await pos.sell({ cashier: 'T', cart: [{ product_id: 'p1', qty: 1000 }], payments: [{ method: 'mobile_money', provider: 'TNM Mpamba', amount: 850000, reference: 'ABC' }] });
  assert.equal(typed.payload.payments[0].status, 'unverified');
  assert.equal(await pos.syncNow(), true);
});

test('receipts get their MRA number after the sale reaches the books', async t => {
  const { pos, net, cash, books } = await till(t);
  await pos.syncNow();
  net.up = false;
  const sale = await cash([{ product_id: 'p3', qty: 1000 }]);
  await pos.syncNow();
  assert.equal(sale.fiscal, undefined);
  assert.equal(pos.unfiscal.length, 1);
  net.up = true;
  await pos.syncNow();
  const now = () => pos.events.find(e => e.id === sale.id);
  assert.equal(now().fiscal.status, 'pending');
  books.fiscal[sale.id].at -= 5000;
  await pos.syncNow();
  assert.equal(now().fiscal.status, 'issued');
  assert.equal(now().fiscal.mode, 'simulated');
  const refund = await pos.refund({ sale_id: sale.id, asked: { p3: 1000 }, method: 'cash', reason: 'Damaged', restock: true, cashier: 'Grace' });
  await pos.syncNow();
  assert.equal(pos.events.find(e => e.id === refund.id).fiscal.status, 'manual');
  assert.equal(pos.unfiscal.length, 0);
});

test('a server without MRA support is never asked for numbers', async t => {
  const { pos, cash, books } = await till(t);
  books.business.fiscal = null;
  await pos.syncNow();
  await cash([{ product_id: 'p3', qty: 1000 }]);
  assert.equal(await pos.syncNow(), true);
  assert.equal(pos.unfiscal.length, 0);
});

test('a robot check or login page counts as offline and loses nothing', async t => {
  const { server, pos, cash, books } = await till(t);
  await pos.syncNow();
  await cash([{ product_id: 'p1', qty: 1000 }]);
  for (const status of [200, 401, 403, 409, 429, 503]) {
    server.robotCheck = status;
    assert.equal(await pos.syncNow(), false);
    assert.equal(pos.sync.state, 'offline', String(status));
    assert.equal(pos.pending.length, 1);
    await assert.rejects(pos.api().collection('x'), e => e.status === undefined && /web page answered/.test(e.message));
  }
  server.robotCheck = 0;
  assert.equal(await pos.syncNow(), true);
  assert.equal(books.journal.length, 1);
});
