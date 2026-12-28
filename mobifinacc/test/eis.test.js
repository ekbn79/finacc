// The MRA connection, against a stand-in for MRA's service that is strict about the published format.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http';
import { createHmac } from 'node:crypto';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { totpAt } from '../server/secrets.js';
import { newId, canonical, sha256, GENESIS } from '../public/core/chain.js';
import { base64Number, julianDay, invoiceNumber, salesRequest } from '../server/eis-protocol.js';

const listen = (s) => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${s.address().port}`)));
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Blantyre' }).format(new Date());

/* ---------- a strict MRA ---------- */
const mra = { terminals: {}, sales: [], calls: [], mode: 'ok', version: 1, n: 0 };
const SITE = { '6001': { taxRateId: 'A', isProduct: true }, '6002': { taxRateId: 'E', isProduct: true }, 'SVC': { taxRateId: 'A', isProduct: false } };
const conf = (t) => ({ globalConfiguration: { id: 1, versionNo: mra.version, taxrates: [{ id: 'A', name: 'VAT', chargeMode: 'Item', rate: '17.500' }, { id: 'B', name: 'Zero', chargeMode: 'Item', rate: 0 }, { id: 'E', name: 'Exempt', chargeMode: 'Item', rate: 0 }, { id: 'TR', name: 'Tourism', chargeMode: 'Global', rate: 1 }] }, terminalConfiguration: { versionNo: 3, tradingName: t.name, addressLines: ['GIFT SHOP\r\nP.O BOX 9\r\nBLANTYRE'], terminalSite: { siteId: `S-${t.tin}`, siteName: 'Main' }, offlineLimit: {} }, taxpayerConfiguration: { versionNo: 2, tin: t.tin, isVATRegistered: true } });
const server = http.createServer(async (q, r) => {
  let raw = ''; for await (const c of q) raw += c; const b = raw ? JSON.parse(raw) : null, p = q.url.replace('/api/v1/', ''), t = Object.values(mra.terminals).find((x) => q.headers.authorization === `Bearer ${x.token}`);
  mra.calls.push(p);
  const send = (d, status = 200) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(d)); }, ok = (data) => send({ statusCode: 1, remark: 'ok', data, errors: [] }), no = (c, m) => send({ statusCode: c, remark: m, data: null, errors: [] });
  if (p === 'onboarding/activate-terminal') {
    const [, tin] = /^TAC-(\d+)/.exec(b.terminalActivationCode) ?? []; assert.ok(b.environment.platform.macAddress.length === 17 && b.environment.pos.productID === 'TEST-PRODUCT');
    if (!tin) return no(-100999, 'Unknown activation code');
    const n = ++mra.n, x = mra.terminals[n] = { id: `term-${n}`, n, tin, token: `jwt-${n}`, secret: `secret-${n}`, code: b.terminalActivationCode, name: `Shop ${tin}`, on: false };
    return ok({ activatedTerminal: { terminalId: x.id, ...(b.terminalActivationCode.endsWith('BARE') ? {} : { taxpayerId: Number(tin), terminalPosition: n }), terminalCredentials: { jwtToken: x.token, secretKey: x.secret } }, configuration: conf(x) });
  }
  if (p === 'onboarding/terminal-activated-confirmation') { const x = Object.values(mra.terminals).find((y) => y.id === b.terminalId); if (q.headers['x-signature'] !== createHmac('sha512', x.secret).update(x.code).digest('base64')) return no(-100401, 'Bad signature'); x.on = true; return ok(true); }
  if (!t?.on) return no(-100401, 'Not signed in');
  if (p === 'configuration/get-latest-configs') return q.method === 'GET' ? ok(conf(t)) : send({}, 405);
  if (p === 'utilities/get-terminal-site-products') return b.siteId === `S-${t.tin}` ? ok(Object.entries(SITE).map(([productCode, x]) => ({ productCode, ...x }))) : no(-100999, 'Wrong site');
  if (p === 'utilities/get-terminal-blocking-message') return ok({ isBlocked: true, blockingReason: 'Return not filed' });
  if (p === 'utilities/check-terminal-unblock-status') return ok({ isUnblocked: true });
  if (p === 'sales/last-submitted-online-transaction') { const s = mra.sales.filter((x) => x.t === t.n).at(-1); return ok(s ? s.b : null); }
  if (p === 'sales/submit-sales-transaction') {
    if (mra.mode === 'lost-before') { mra.mode = 'ok'; return r.destroy(); }
    const h = b.invoiceHeader, s = b.invoiceSummary, near = (x, y) => Math.abs(x - y) < 0.011;
    if (h.globalConfigVersion !== mra.version) return no(-100000, 'Settings are out of date');
    if (h.sellerTIN !== t.tin || mra.sales.some((x) => x.b.invoiceHeader.invoiceNumber === h.invoiceNumber && x.t === t.n)) return no(-100999, 'Duplicate invoice or wrong seller');
    for (const l of b.invoiceLineItems) if (!near(l.unitPrice * l.quantity - l.discount, l.total)) return no(-100999, `Line ${l.id} does not add up`);
    if (!near(b.invoiceLineItems.reduce((x, l) => x + l.total + l.totalVAT, 0), s.invoiceTotal) || !near(s.taxBreakDown.reduce((x, y) => x + y.taxAmount, 0), s.totalVAT)) return no(-100999, 'The invoice does not add up');
    mra.sales.push({ t: t.n, b });
    if (mra.mode === 'lost-after') { mra.mode = 'ok'; return r.destroy(); }
    const block = mra.mode === 'block'; if (block) mra.mode = 'ok';
    return ok({ validationURL: `https://eservices.example/v?n=${encodeURIComponent(h.invoiceNumber)}`, shouldDownloadLatestConfig: false, shouldBlockTerminal: block, validationErrors: [] });
  }
  return send({}, 404);
});

/* ---------- our server ---------- */
let app, base, cookie, secret, dir, cfg;
const call = async (m, p, body, h) => { const r = await fetch(base + p, { method: m, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(h ?? { 'x-mobifinacc': '1', cookie }) }, body: body && JSON.stringify(body) }); return { s: r.status, d: await r.json() }; };
const code = () => { app.store.run('UPDATE users SET last_step=0'); return totpAt(secret, Math.floor(Date.now() / 30000)); };
const rec = async (type, payload, id = newId()) => { const r = await call('POST', '/api/v1/events', { events: [{ id, type, payload, at: new Date().toISOString() }] }); assert.equal(r.d.results[0].status, 'accepted', JSON.stringify(r.d)); return id; };
const sale = (lines = [{ item: 'i', qty: 2000, price: 11750, taxBp: 1750 }], x = {}) => rec('doc.post', { kind: 'sale', date: TODAY, lines, payments: [{ acct: '1000', amount: lines.reduce((t, l) => t + Math.round((l.qty * l.price) / 1000) - (l.discount ?? 0), 0) }], ...x });
const go = async () => { app.store.run('UPDATE eis_invoices SET next=0'); await app.eis.run(); };
const receipt = async (id) => (await call('GET', `/api/v1/mra/doc?id=${id}`)).d.receipt;

before(async () => {
  const url = await listen(server); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfa-eis-'));
  cfg = loadConfig({ DATA_DIR: dir, MRA_SANDBOX_URL: url, MRA_SANDBOX_PRODUCT_ID: 'TEST-PRODUCT' }); app = createApp(cfg); base = await listen(app.server);
  assert.equal(fs.readFileSync(path.join(dir, 'setup-code.txt'), 'utf8').trim(), app.setupCode);
  const r = await call('POST', '/api/v1/setup', { code: app.setupCode, username: 'owner', password: 'long enough pw' }, { 'x-mobifinacc': '1' }); secret = r.d.enrol.secret;
  const v = await fetch(`${base}/api/v1/verify`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mobifinacc': '1' }, body: JSON.stringify({ ticket: r.d.ticket, code: code() }) }); cookie = v.headers.get('set-cookie').split(';')[0];
  await rec('org.setup', { name: 'Shop', currency: 'MWK', taxBp: 1750, taxRegistered: true });
  await rec('item.save', { id: 'i', name: 'Sugar', barcode: '6001', price: 11750, taxBp: 1750 }); await rec('item.save', { id: 'z', name: 'Maize', barcode: '6002', price: 5000 }); await rec('item.save', { id: 'n', name: 'Unknown thing', barcode: '9999', price: 1000, taxBp: 1750 });
  for (const i of ['i', 'z', 'n']) await rec('doc.post', { kind: 'stock', item: i, qty: 900000, cost: 100, reason: 'opening', date: TODAY });
});
after(async () => { await app.close(); server.close(); server.closeAllConnections(); });

test('invoice numbers follow the published method', () => {
  assert.deepEqual([0, 1, 63, 64, 1000].map(base64Number), ['A', 'B', '/', 'BA', 'Po']);
  // The year, month and day formula printed in the guide, for every day of four years.
  const guide = (d) => { let [y, m, q] = d.split('-').map(Number); if (m <= 2) { y--; m += 12; } const a = Math.floor(y / 100); return Math.floor(365.25 * (y + 4716)) + Math.floor(30.6001 * (m + 1)) + q + 2 - a + Math.floor(a / 4) - 1524; };
  for (let t = Date.parse('2024-01-01'); t < Date.parse('2028-01-01'); t += 864e5) { const d = new Date(t).toISOString().slice(0, 10); assert.equal(julianDay(d), guide(d)); }
  assert.equal(invoiceNumber(1000, 3, '2024-01-01', 1), 'Po-D-JYqX-B');
  assert.equal(base64Number(julianDay('2024-05-10')), 'JYsZ');
});
test('figures are taken out of prices that include VAT, and still add up', () => {
  const r = salesRequest({ number: 'x', at: '', seller: '1', siteId: 's', versions: {}, method: 'Cash', tendered: 33250, lines: [{ code: 'a', name: 'A', qty: 3000, price: 11750, discount: 2000, taxBp: 1750, total: 33250, tax: 4952, rateId: 'A', isProduct: true }] });
  const [l] = r.invoiceLineItems; assert.equal(l.unitPrice, 100); assert.equal(l.discount, 17.02); assert.equal(l.total, 282.98); assert.equal(l.totalVAT, 49.52); assert.equal(r.invoiceSummary.invoiceTotal, 332.5);
  assert.deepEqual(r.invoiceSummary.taxBreakDown, [{ rateId: 'A', taxableAmount: 282.98, taxAmount: 49.52 }]);
});
let oldSale, first;
test('connecting: needs the owner, a code and a product ID, and sales from before are left alone', async () => {
  oldSale = await sale();
  assert.equal((await call('POST', '/api/v1/mra/connect', { mode: 'sandbox', activation_code: 'TAC-501', code: '000000' })).s, 403);
  assert.match((await call('POST', '/api/v1/mra/connect', { mode: 'live', activation_code: 'TAC-501', code: code() })).d.error.message, /product ID/);
  const wrong = await call('POST', '/api/v1/mra/connect', { mode: 'sandbox', activation_code: 'nope', code: code() }); assert.equal(wrong.s, 502); assert.match(wrong.d.error.message, /Unknown activation code/); assert.equal((await call('GET', '/api/v1/mra')).d.own, null, 'a refused code leaves nothing behind');
  const r = await call('POST', '/api/v1/mra/connect', { mode: 'sandbox', activation_code: 'TAC-501', name: 'Main shop', code: code() }); assert.equal(r.d.status, 'active', JSON.stringify(r.d)); assert.equal(r.d.tin, '501');
  assert.equal((await receipt(oldSale)).status, 'not_required');
  const raw = fs.readFileSync(path.join(dir, 'books.db')).toString('latin1') + fs.readFileSync(path.join(dir, 'books.db-wal')).toString('latin1'); assert.ok(!raw.includes('jwt-1') && !raw.includes('secret-1') && !raw.includes('TAC-501'), 'the keys are encrypted on disk');
});
test('a sale gets one number, one report and a link to check it', async () => {
  first = await sale([{ item: 'i', qty: 2000, price: 11750, discount: 500, taxBp: 1750 }, { item: 'z', qty: 1000, price: 5000 }]); assert.equal((await receipt(first)).status, 'pending');
  await go(); await go(); const r = await receipt(first);
  assert.equal(r.status, 'issued', r.message); assert.equal(r.invoice_number, invoiceNumber(501, 1, TODAY, 1)); assert.match(r.verify_url, /^https:/); assert.match(r.svg, /<svg/);
  assert.equal(mra.sales.length, 1); const b = mra.sales[0].b; assert.deepEqual(b.invoiceLineItems.map((l) => [l.productCode, l.taxRateId]), [['6001', 'A'], ['6002', 'E']]); assert.equal(b.invoiceHeader.paymentMethod, 'Cash');
});
test('a lost answer is never reported twice, and never lost', async () => {
  const n = mra.sales.length; mra.mode = 'lost-after'; const a = await sale(); await go(); assert.equal((await receipt(a)).status, 'pending');
  const b = await sale(); await go(); const ra = await receipt(a), rb = await receipt(b);
  assert.equal(ra.status, 'issued'); assert.equal(ra.verify_url, null); assert.match(ra.message, /link was lost/); assert.equal(rb.status, 'issued'); assert.equal(mra.sales.length, n + 2);
  mra.mode = 'lost-before'; const c = await sale(); await go(); const held = app.store.get('SELECT number FROM eis_invoices WHERE ext=?', c).number; await go(); assert.equal((await receipt(c)).invoice_number, held, 'the number is kept'); assert.equal(mra.sales.length, n + 3);
});
test('what MRA would refuse is explained, and the rest carries on', async () => {
  const a = await sale([{ item: 'n', qty: 1000, price: 1000, taxBp: 1750 }]), b = await sale(), z = await sale([{ item: 'z', qty: 1000, price: 5000, taxBp: 1750 }]); await go();
  const r = await receipt(a); assert.equal(r.status, 'failed'); assert.match(r.message, /no approved product with the code 9999/); assert.equal((await receipt(b)).status, 'issued'); assert.match((await receipt(z)).message, /17.5% VAT/);
  assert.match((await call('GET', '/api/v1/status')).d.alerts.map((x) => x.title).join(), /2 sales have no MRA number/);
  await rec('item.save', { id: 'n', name: 'Unknown thing', barcode: 'SVC', price: 1000, taxBp: 1750 }); assert.equal((await call('POST', '/api/v1/mra/retry', { id: a })).s, 200); await go(); assert.equal((await receipt(a)).status, 'issued');
});
test('new MRA settings are fetched before sending again', async () => { mra.version = 2; const a = await sale(); await go(); await go(); assert.equal((await receipt(a)).status, 'issued'); assert.equal(mra.sales.at(-1).b.invoiceHeader.globalConfigVersion, 2); });
test('a blocked terminal stops, says why, and starts again when MRA allows it', async () => {
  mra.mode = 'block'; const a = await sale(); await go(); assert.equal((await receipt(a)).status, 'issued');
  const b = await sale(); await go(); assert.equal((await receipt(b)).status, 'pending'); const t = (await call('GET', '/api/v1/mra')).d.own.terminals[0]; assert.equal(t.status, 'blocked'); assert.equal(t.message, 'Return not filed');
  app.store.run('UPDATE eis_terminals SET checked=1'); await go(); assert.equal((await receipt(b)).status, 'issued');
});
test('returns and cancelled sales are listed for the MRA portal', async () => {
  const r = await rec('doc.post', { kind: 'refund', sale: first, date: TODAY, lines: [{ item: 'z', qty: 1000, price: 5000 }], payments: [{ acct: '1000', amount: 5000 }] }), v = await sale(); await go(); await rec('doc.void', { doc: v, date: TODAY, reason: 'Wrong customer' });
  const old = await rec('doc.post', { kind: 'refund', sale: oldSale, date: TODAY, lines: [{ item: 'i', qty: 1000, price: 11750, taxBp: 1750 }], payments: [{ acct: '1000', amount: 11750 }] });
  const x = await receipt(r); assert.equal(x.status, 'manual'); assert.ok(x.message.includes((await receipt(first)).invoice_number)); assert.equal((await receipt(old)).status, 'not_required');
  const m = (await call('GET', '/api/v1/mra')).d.own.manual; assert.deepEqual(m.map((y) => y.doc), [v, r]); await call('POST', '/api/v1/mra/done', { id: r }); assert.equal((await call('GET', '/api/v1/mra')).d.own.manual.length, 1);
});
test('tills: a terminal of their own, and numbers for receipts', async () => {
  const pc = (await call('POST', '/api/v1/devices/code', { code: code() })).d.code, p = (await call('POST', '/api/pos/v1/pair', { code: pc, device_name: 'Till 1' }, {})).d, h = { authorization: `Bearer ${p.token}` };
  assert.equal(p.business.fiscal, 'simulated', 'the sandbox is not a real receipt'); assert.deepEqual(p.business.address, ['GIFT SHOP', 'P.O BOX 9', 'BLANTYRE']);
  assert.equal((await call('POST', '/api/v1/mra/connect', { activation_code: 'TAC-501-B', name: 'Till 1', device: p.device_id, code: code() })).d.status, 'active');
  const ev = { id: newId(), device_id: p.device_id, seq: 1, type: 'sale.completed', occurred_at: new Date().toISOString(), payload: { sale_no: 'T1-1', cashier: 'T', customer_id: null, lines: [{ product_id: 'i', name: 'Sugar', qty: 1000, unit_price: 11750, discount: 0, tax_bp: 1750, tax: 1750, total: 11750 }], subtotal: 10000, tax: 1750, total: 11750, payments: [{ method: 'mobile_money', amount: 11750, status: 'unverified' }] }, prev_hash: GENESIS }; ev.hash = sha256(canonical(ev));
  assert.equal((await call('POST', '/api/pos/v1/events', { events: [ev] }, h)).d.results[0].status, 'accepted'); await go();
  const f = await call('GET', `/api/pos/v1/fiscal?ids=${ev.id},${first},${newId()}`, null, h); assert.deepEqual(f.d.results.map((r) => r.id), [ev.id], 'only what tills sent'); assert.equal(f.d.results[0].invoice_number, invoiceNumber(501, 2, TODAY, 1)); assert.equal(mra.sales.at(-1).b.invoiceHeader.paymentMethod, 'MobileMoney');
  assert.equal((await call('GET', '/api/pos/v1/fiscal?ids=x', null, h)).s, 400);
});
test('client businesses: their own key, account and invoices, and nothing of anyone else', async () => {
  const mk = async (name) => (await call('POST', '/api/v1/mra/clients', { name, mode: 'sandbox', code: code() })).d, A = await mk('Alpha'), B = await mk('Beta'), as = (k) => (m, p, b) => call(m, `/api/eis/v1/${p}`, b, { authorization: `Bearer ${k}` }), a = as(A.key), b = as(B.key);
  assert.equal((await as('eis_wrongwrongwrongwrongwrong')('GET', 'status')).s, 401); assert.equal((await call('GET', '/api/eis/v1/status')).s, 401, 'a signed-in person is not a business');
  assert.equal((await a('POST', 'terminals', { activation_code: 'TAC-700', name: 'Alpha till' })).d.tin, '700'); assert.equal((await b('POST', 'terminals', { activation_code: 'TAC-800-BARE' })).d.status, 'needs_numbers');
  const inv = { id: 'INV-1', issued_at: new Date().toISOString(), payment_method: 'Cash', buyer: { tin: '501', name: 'Shop' }, lines: [{ product_code: '6001', description: 'Sugar', qty: 1000, unit_price: 11750, tax_bp: 1750 }] };
  assert.equal((await a('POST', 'invoices', inv)).d.status, 'pending'); await b('POST', 'invoices', inv); await go();
  const ra = (await a('GET', 'invoices?ids=INV-1')).d.results[0]; assert.equal(ra.status, 'issued', ra.message); assert.equal(mra.sales.at(-1).b.invoiceHeader.sellerTIN, '700'); assert.equal((await b('GET', 'invoices?ids=INV-1')).d.results[0].status, 'pending', 'the same id in another business is another invoice');
  assert.equal((await a('POST', 'invoices', inv)).d.invoice_number, ra.invoice_number, 'sending again changes nothing'); assert.equal((await a('POST', 'invoices', { ...inv, payment_method: 'Card' })).s, 409);
  for (const x of [{ lines: [] }, { lines: [{ ...inv.lines[0], qty: 1.5 }] }, { lines: [{ ...inv.lines[0], tax: 5 }] }, { issued_at: 'soon' }, { id: 'a b' }, { total: 5 }]) assert.equal((await a('POST', 'invoices', { ...inv, id: 'INV-2', ...x })).s, 400);
  const tb = (await b('GET', 'status')).d.terminals[0].id; assert.equal((await a('POST', 'terminals/numbers', { terminal_id: tb, taxpayer_id: 1, position: 1 })).s, 404); assert.equal((await a('POST', 'invoices', { ...inv, id: 'INV-3', terminal_id: tb })).s, 400); assert.equal((await a('POST', 'terminals/remove', { terminal_id: tb })).s, 404);
  assert.equal((await b('POST', 'terminals/numbers', { terminal_id: tb, taxpayer_id: 800, position: 7 })).s, 200); await go(); assert.equal((await b('GET', 'invoices?ids=INV-1')).d.results[0].invoice_number, invoiceNumber(800, 7, TODAY, 1));
  assert.equal((await a('POST', 'returns', { id: 'R-1', invoice_id: 'INV-1', reason: 'Damaged' })).d.status, 'manual'); assert.equal((await b('POST', 'returns', { id: 'R-1', invoice_id: 'nope', reason: 'x' })).s, 404);
  const k = (await call('POST', '/api/v1/mra/key', { id: A.id, code: code() })).d.key; assert.equal((await a('GET', 'status')).s, 401); assert.equal((await as(k)('GET', 'status')).d.business, 'Alpha');
  await call('POST', '/api/v1/mra/disconnect', { id: B.id, code: code() }); assert.equal((await b('GET', 'status')).s, 401);
  assert.ok(!JSON.stringify((await call('GET', '/api/v1/mra')).d).includes(A.key));
});
test('two copies of the server keep one set of books and only one of them reports', async () => {
  const two = createApp(cfg), n = mra.sales.length; const u2 = await listen(two.server);
  assert.equal(two.store.lead(), false); const id = await sale(); await two.eis.run(); assert.equal(mra.sales.length, n);
  const seen = await fetch(`${u2}/api/v1/blocks?after=0`, { headers: { cookie } }).then((r) => r.json()); assert.equal(seen.head, app.store.blocks.length);
  two.store.commit({ id: newId(), type: 'party.save', at: new Date().toISOString(), by: 'two', payload: { id: 'p2', name: 'From the other copy', kind: 'customer' } }); await sale(); assert.ok(app.store.state.parties.p2);
  app.store.resign(); assert.equal(two.store.lead(), true); await two.eis.run(); assert.equal(mra.sales.length, n + 2); assert.equal((await receipt(id)).status, 'issued'); await two.close();
});
test('disconnecting keeps history; practice mode needs nothing from MRA', async () => {
  assert.equal((await call('POST', '/api/v1/mra/disconnect', { code: code() })).s, 200); const mid = await sale(); assert.equal((await receipt(mid)).status, 'not_required'); assert.equal((await receipt(first)).status, 'issued');
  assert.equal((await call('POST', '/api/v1/mra/connect', { mode: 'simulated', activation_code: 'anything', code: code() })).d.status, 'active'); const c = mra.calls.length, s = await sale([{ name: 'No code', qty: 1000, price: 1000, taxBp: 1750 }]); await go();
  const r = await receipt(s); assert.match(r.invoice_number, /^SIM-/); assert.equal(r.verify_url, null); assert.match(r.message, /MRA needs one/); assert.equal(mra.calls.length, c);
});
