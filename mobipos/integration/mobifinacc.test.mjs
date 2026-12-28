// Runs the till against the real EKBN MobiFinAcc App server: npm run test:integration
// Set MOBIFINACC_DIR if that app is not in ../mobifinacc. Needs its `npm install` first.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MemoryStore } from '../public/store.js';
import { HttpApi, NetworkError } from '../public/api.js';
import { Pos } from '../public/pos.js';

const dir = process.env.MOBIFINACC_DIR || fileURLToPath(new URL('../../mobifinacc', import.meta.url));
let child, out, fx, sugar, delivery;
// The server logs requests to the same stream.
const nextLine = async () => { for (;;) { const l = JSON.parse((await out.next()).value); if (l.pair_code) return l; } };
before(async () => {
  child = spawn(process.execPath, ['test/pos-fixture.js', '0'], { cwd: dir, env: { ...process.env, FISCAL: '1' }, stdio: ['pipe', 'pipe', 'inherit'] });
  out = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  fx = await nextLine();
  [sugar, delivery] = fx.products;
});
after(() => child.kill());
const newCode = async () => { child.stdin.write('\n'); return (await nextLine()).pair_code; };

async function till(name) {
  const net = { up: true, dropNext: 0 }, store = new MemoryStore();
  const pos = new Pos(store, (server, token) => {
    const api = new HttpApi(server, token), send = api.events.bind(api), call = api.call.bind(api);
    api.call = (...a) => { if (!net.up) throw new NetworkError('off'); return call(...a); };
    api.events = async list => { const r = await send(list); if (net.dropNext > 0) { net.dropNext--; throw new NetworkError('reply lost'); } return r; };
    return api;
  });
  await pos.load();
  const ok = await pos.pair(fx.url, await newCode(), name);
  assert.equal(ok, true, pos.sync.error);
  await pos.openShift('Grace', 5000000);
  const cash = (id, qty, discount = 0) => { const p = pos.products.get(id); return pos.sell({ cashier: 'Grace', cart: [{ product_id: id, qty, discount }], payments: [{ method: 'cash', amount: Math.round(p.price * qty / 1000) - discount }] }); };
  const sync = async () => { assert.equal(await pos.syncNow(), true, `${pos.sync.code}: ${pos.sync.error}`); assert.deepEqual(pos.rejected.map(e => [e.type, e.code]), []); };
  return { pos, net, store, cash, sync };
}

test('catalogue and business settings arrive in the shape the till uses', async () => {
  const { pos } = await till('Shape');
  const p = pos.products.get(sugar), c = pos.customers.get(fx.customer), b = pos.device.business;
  for (const k of ['price', 'tax_bp', 'stock']) assert.ok(Number.isSafeInteger(p[k]), k);
  assert.equal(p.unit, 'each'); assert.equal(p.active, true); assert.equal(p.track_stock, true); assert.equal(p.barcode, '600100');
  assert.equal(pos.products.get(delivery).track_stock, false);
  assert.ok(Number.isSafeInteger(c.balance)); assert.equal(c.credit_limit, 5000000); assert.equal(c.active, true);
  assert.equal(b.currency, 'MWK'); assert.ok(b.collections); assert.ok(b.mobile_money_providers.length); assert.ok(b.banks.length);
});

test('offline sales post once, also when the reply is lost', async () => {
  const { pos, net, cash, sync } = await till('Offline');
  await sync();
  const before = pos.stockOf(sugar);
  net.up = false;
  await cash(sugar, 2000); await cash(sugar, 1000, 15001); await cash(delivery, 1000);
  assert.equal(await pos.syncNow(), false);
  net.up = true; net.dropNext = 1;
  assert.equal(await pos.syncNow(), false);
  assert.equal(pos.pending.length, 3);
  await sync();
  assert.equal(pos.stockOf(sugar), before - 3000);
});

test('split, account and typed payments, partial refunds, cash moves and a short drawer', async () => {
  const { pos, cash, sync } = await till('Mixed');
  await sync();
  const owed = pos.owedBy(fx.customer), stock = pos.stockOf(sugar);
  const sale = await pos.sell({ cashier: 'Grace', customer_id: fx.customer, cart: [{ product_id: sugar, qty: 3000, discount: 1 }], payments: [
    { method: 'account', amount: 500000 }, { method: 'mobile_money', provider: 'TNM Mpamba', amount: 300000, reference: 'MP1' }, { method: 'eft', provider: 'NBS Bank', amount: 219999, reference: 'EFT1' }] });
  for (let i = 0; i < 3; i++) await pos.refund({ sale_id: sale.id, asked: { [sugar]: 1000 }, method: i ? 'cash' : 'account', reason: 'Damaged', restock: i === 0, cashier: 'Grace' });
  await pos.moveCash('Grace', 'in', 100000, 'Change'); await pos.moveCash('Grace', 'out', 200000, 'Bank');
  await cash(delivery, 1000);
  await pos.closeShift('Grace', pos.shift.expected - 5000);
  await sync();
  assert.equal(pos.owedBy(fx.customer), owed + 500000 - sale.payload.total + pos.refundsOf(sale.id).slice(1).reduce((s, r) => s + r.total, 0));
  assert.equal(pos.stockOf(sugar), stock - 2000);
});

test('more than one batch', async () => {
  const { cash, sync, pos } = await till('Busy');
  for (let i = 0; i < 120; i++) await cash(delivery, 1000);
  await sync();
  assert.equal(pos.pending.length, 0);
});

test('a gap makes the till send again from where the books are', async () => {
  const { pos, store, cash, sync } = await till('Gap');
  await sync();
  const lost = await cash(delivery, 1000);
  lost.status = 'synced'; await store.commit([['events', lost]]);
  await cash(delivery, 1000);
  await sync();
});

test('a changed record is refused', async () => {
  const { pos, store, cash } = await till('Tamper');
  const e = await cash(delivery, 1000);
  await store.commit([['events', { ...e, payload: { ...e.payload, cashier: 'X' } }]]);
  assert.equal(await pos.syncNow(), false);
  assert.equal(pos.sync.code, 'chain_broken');
});

test('pairing again moves unsent sales over without posting twice', async () => {
  const { pos, net, cash, sync } = await till('Repair');
  await sync();
  const before = pos.stockOf(sugar);
  await cash(sugar, 1000); net.dropNext = 1; await pos.syncNow(); await cash(sugar, 1000);
  assert.equal(await pos.pair(fx.url, await newCode(), 'Repair'), true, pos.sync.error);
  await sync();
  assert.equal(pos.stockOf(sugar), before - 2000);
});

test('a MobiPeya collection confirms and settles a sale', async () => {
  const { pos, sync } = await till('Collect');
  await sync();
  const req = { id: crypto.randomUUID(), method: 'mobile_money', provider: null, phone: null, amount: 340000 };
  let r = await pos.api().collect(req);
  assert.equal(r.status, 'pending'); assert.ok(r.qr_text);
  assert.equal((await pos.api().collect(req)).id, req.id);
  for (let i = 0; i < 25 && r.status === 'pending'; i++) { await new Promise(f => setTimeout(f, 600)); r = await pos.api().collection(req.id); }
  assert.equal(r.status, 'confirmed'); assert.ok(r.reference);
  await pos.sell({ cashier: 'Grace', cart: [{ product_id: sugar, qty: 1000 }], payments: [{ method: 'mobile_money', provider: r.provider, amount: 340000, reference: r.reference, collection_id: req.id }] });
  await sync();
});

test('simulated MRA numbers come back for sales, and refunds are left to the owner', async () => {
  const { pos, cash, sync } = await till('Fiscal');
  const sale = await cash(sugar, 1000);
  const refund = await pos.refund({ sale_id: sale.id, asked: { [sugar]: 1000 }, method: 'cash', reason: 'Damaged', restock: true, cashier: 'Grace' });
  await sync();
  assert.equal(pos.device.business.fiscal, 'simulated');
  for (let i = 0; i < 25 && pos.unfiscal.length; i++) { await new Promise(f => setTimeout(f, 600)); await sync(); }
  const [s, r] = [sale, refund].map(x => pos.events.find(e => e.id === x.id).fiscal);
  assert.equal(s.status, 'issued'); assert.equal(s.mode, 'simulated'); assert.match(s.invoice_number, /^SIM-/);
  assert.equal(r.status, 'manual'); assert.ok(r.message);
});
