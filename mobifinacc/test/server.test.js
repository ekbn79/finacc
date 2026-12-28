import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import zlib from 'node:zlib'; import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server/app.js';
import { loadConfig, ROOT } from '../server/config.js';
import { totpAt, checkTotp, base32 } from '../server/secrets.js';
import { newId, canonical, sha256, GENESIS } from '../public/core/chain.js';
import { audit } from '../public/core/ledger.js';
import { openBackup } from '../public/core/backup.js';
import { MobiPeya, GatewayError } from '../server/gateway.js';
import { Payments } from '../server/payments.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mfa-'));
const listen = (s) => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${s.address().port}`)));
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Blantyre' }).format(new Date());
let app, base, cookie, secret, user, dir, sent = [], paid = new Map(), clock = 0, payouts = 'ok';
const gateway = { name: 'Fake', mode: 'simulated', payouts: true, async collect({ reference }) { return { qr: `QR ${reference}`, url: `https://pay.example/${reference}` }; }, async check(ref, amt) { const t = paid.get(ref); return t && t.amount === amt ? t : null; }, async payout({ id }) { if (payouts === 'lost') throw new GatewayError('no answer', false); if (payouts === 'no') throw new GatewayError('Not enough balance', true); return { id: `P${id.slice(0, 5)}`, fee: 150 }; } };
let aiBody; const aiClient = { beta: { messages: { create: async (b) => { aiBody = b; return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ kind: 'expense_receipt', total: '1200', lines: [] }) }] }; } } } };
const call = async (m, p, body, h = {}) => { const r = await fetch(base + p, { method: m, headers: { ...(body ? { 'content-type': 'application/json' } : {}), 'x-mobifinacc': '1', ...(cookie ? { cookie } : {}), ...h }, body: body && JSON.stringify(body) }); const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; } return { s: r.status, d, r }; };
// Codes cannot be reused, so tests step through the allowed window and reset the counter.
const code = () => { app.store.run('UPDATE users SET last_step=0'); return totpAt(secret, Math.floor(Date.now() / 30000)); };
const ev = (type, payload, id = newId()) => ({ id, type, payload, at: new Date().toISOString() });
const push = async (...e) => (await call('POST', '/api/v1/events', { events: e })).d.results;

before(async () => {
  dir = tmp(); const cfg = loadConfig({ DATA_DIR: dir, BACKUP_DIR: path.join(dir, 'bk'), BACKUP_PASSPHRASE: 'correct horse battery', BACKUP_EMAIL: 'owner@example.com', POS_DIR: dir });
  app = createApp(cfg, { gateway, aiClient, mailer: { sendMail: async (m) => sent.push(m) } }); base = await listen(app.server);
});
after(() => app.close());

test('totp matches the RFC 6238 vectors and refuses reuse', () => {
  const s = base32(Buffer.from('12345678901234567890'));
  assert.equal(totpAt(s, 1), '287082'); assert.equal(totpAt(s, Math.floor(1111111109 / 30)), '081804');
  assert.equal(checkTotp(s, '287082', 0, 59000), 1); assert.equal(checkTotp(s, '287082', 1, 59000), null);
});
test('nobody can claim the server without the code, or skip the second factor', async () => {
  assert.equal((await call('POST', '/api/v1/setup', { code: 'x', username: 'owner', password: 'long enough pw' })).s, 403);
  const r = await call('POST', '/api/v1/setup', { code: app.setupCode, username: 'owner', password: 'long enough pw' }); assert.equal(r.s, 200); secret = r.d.enrol.secret;
  assert.equal((await call('GET', '/api/v1/blocks')).s, 401); assert.equal((await call('POST', '/api/v1/verify', { ticket: r.d.ticket, code: '000000' })).s, 403);
  const v = await call('POST', '/api/v1/verify', { ticket: r.d.ticket, code: code() }); assert.equal(v.d.recovery.length, 8);
  assert.match(v.r.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/); cookie = v.r.headers.get('set-cookie').split(';')[0]; user = v.d;
  assert.equal((await call('POST', '/api/v1/setup', { code: app.setupCode, username: 'two', password: 'long enough pw' })).s, 409);
  const l = await call('POST', '/api/v1/login', { username: 'OWNER', password: 'long enough pw' }); assert.equal(l.d.enrol, null, 'the secret is never shown again');
  const rec = await call('POST', '/api/v1/verify', { ticket: l.d.ticket, code: v.d.recovery[0] }); assert.equal(rec.s, 200);
  const l2 = await call('POST', '/api/v1/login', { username: 'owner', password: 'long enough pw' }); assert.equal((await call('POST', '/api/v1/verify', { ticket: l2.d.ticket, code: v.d.recovery[0] })).s, 403);
});
test('requests from other sites are refused', async () => { assert.equal((await call('POST', '/api/v1/events', { events: [ev('x', {})] }, { 'x-mobifinacc': '' })).s, 403); });
test('entries are recorded once, and refusals say why', async () => {
  const s = ev('org.setup', { name: 'Shop', currency: 'MWK', taxBp: 1750, taxRegistered: true });
  assert.equal((await push(s))[0].status, 'accepted'); assert.equal((await push(s))[0].status, 'duplicate');
  const r = await push(ev('party.save', { id: 'c', name: 'Cust', kind: 'customer', limit: 100000 }), ev('party.save', { id: 'v', name: 'Vend', kind: 'supplier' }), ev('item.save', { id: 'i', name: 'Sugar', price: 11750, taxBp: 1750 }), ev('doc.post', { kind: 'purchase', party: 'v', date: TODAY, lines: [{ item: 'i', qty: 10000, price: 5875, taxBp: 1750 }] }), ev('doc.post', { kind: 'sale', date: TODAY, lines: [] }), ev('pay.settle', { request: 'x', status: 'success' }), ev('doc.post', { kind: 'opening', date: TODAY, acct: '1000', amount: 500000 }));
  assert.deepEqual(r.map((x) => x.status), ['accepted', 'accepted', 'accepted', 'accepted', 'rejected', 'rejected', 'accepted']); assert.equal(r[5].code, 'not_allowed');
});
test('collecting: paid once, however often it is checked', async () => {
  const id = newId(), r = await call('POST', '/api/v1/payments', { id, dir: 'in', party: 'c', amount: 20000 }); assert.equal(r.d.status, 'pending'); assert.match(r.d.svg, /<svg/);
  await app.pay.poll(); assert.equal(app.store.state.payments[id].status, 'pending');
  paid.set(r.d.reference, { id: 'T1', fee: 160, amount: 19999 }); await app.pay.poll(); assert.equal(app.store.state.payments[id].status, 'pending', 'a different amount is not this payment');
  paid.set(r.d.reference, { id: 'T1', fee: 160, amount: 20000 }); await Promise.all([app.pay.poll(), app.pay.poll()]); await app.pay.poll();
  assert.equal(app.store.state.bal[1020], 19840); assert.equal(app.store.state.parties.c.ar, -20000); assert.deepEqual(audit(app.store.state), []);
});
test('paying out needs a fresh code, and an unknown result is never sent twice', async () => {
  const id = newId(), b = { id, dir: 'out', party: 'v', to: '0991234567', amount: 1000 };
  assert.equal((await call('POST', '/api/v1/payments', b)).s, 403);
  payouts = 'no'; const f = await call('POST', '/api/v1/payments', { ...b, id: newId(), code: code() }); assert.equal(f.d.status, 'failed'); assert.equal(f.d.error, 'Not enough balance');
  payouts = 'lost'; const u = await call('POST', '/api/v1/payments', { ...b, code: code() }); assert.equal(u.d.status, 'pending');
  payouts = 'ok'; assert.equal((await call('POST', '/api/v1/payments', b)).d.status, 'pending', 'asking again with the same id only looks');
  assert.equal((await call('POST', '/api/v1/payments/resolve', { id, status: 'success', code: code() })).s, 422);
  assert.equal((await call('POST', '/api/v1/payments/resolve', { id, status: 'success', ref: 'AB1', code: code() })).s, 200); assert.equal(app.store.state.parties.v.ap, 57750);
  assert.equal((await call('POST', '/api/v1/payments/resolve', { id, status: 'failed', code: code() })).s, 422);
  assert.equal((await call('POST', '/api/v1/payments', { ...b, id: newId(), channel: 'bank', code: code() })).d.error.code, 'not_supported');
});

let till; const tc = (m, p, b, h) => call(m, `/api/pos/v1${p}`, b, { authorization: `Bearer ${till.token}`, cookie: '', 'x-mobifinacc': '', ...h });
class Till { constructor(d) { this.d = d; this.seq = 0; this.last = GENESIS; } mk(type, payload, o = {}) { const b = { id: o.id ?? newId(), device_id: this.d.device_id, seq: ++this.seq, type, occurred_at: new Date().toISOString(), payload, prev_hash: this.last }; b.hash = sha256(canonical(b)); this.last = b.hash; return b; } }
const sale = (qty, pay, x = {}) => { const total = Math.round((qty * 11750) / 1000), tax = Math.round((total * 1750) / 11750); return { sale_no: 'T1', cashier: 'A', customer_id: null, lines: [{ product_id: 'i', name: 'Sugar', qty, unit_price: 11750, discount: 0, tax_bp: 1750, tax, total }], subtotal: total - tax, tax, total, payments: [{ method: 'cash', amount: total, status: 'confirmed', ...pay }], ...x }; };
async function pair() { const c = await call('POST', '/api/v1/devices/code', { code: code() }); const r = await call('POST', '/api/pos/v1/pair', { code: c.d.code, device_name: 'Till 1' }, { cookie: '', 'x-mobifinacc': '' }); assert.equal((await call('POST', '/api/pos/v1/pair', { code: c.d.code })).d.error.code, 'invalid_code'); return r.d; }
test('till: pair, catalogue, sales, resend, refund, shift', async () => {
  till = await pair(); assert.equal(till.business.currency, 'MWK'); const t = new Till(till);
  const cat = await tc('GET', '/catalog'); assert.equal(cat.d.full, true); assert.equal(cat.d.products[0].stock, 10000); assert.equal(cat.r.headers.get('access-control-allow-origin'), '*');
  const a = t.mk('shift.opened', { shift_id: newId(), cashier: 'A', float: 5 }), b = t.mk('sale.completed', sale(2000)), bad = t.mk('sale.completed', { ...sale(1000), total: 1 }), over = t.mk('sale.completed', sale(9000)), cash0 = app.store.state.bal[1000];
  const gz = await fetch(`${base}/api/pos/v1/events`, { method: 'POST', headers: { authorization: `Bearer ${till.token}`, 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: zlib.gzipSync(JSON.stringify({ events: [a, b, bad, over] })) });
  const r = await gz.json(); assert.deepEqual(r.results.map((x) => x.status), ['accepted', 'accepted', 'rejected', 'accepted']); assert.equal(r.results[2].code, 'totals_mismatch'); assert.equal(r.last_seq, 4);
  assert.equal(app.store.state.bal[1000] - cash0, 11 * 11750); assert.equal(app.store.state.items.i.qty, -1000);
  const again = (await tc('POST', '/events', { events: [b, bad] })).d.results; assert.deepEqual(again.map((x) => x.status), ['duplicate', 'rejected']); assert.equal(app.store.state.bal[1000] - cash0, 11 * 11750);
  const ref = t.mk('sale.refunded', { refund_no: 'R1', sale_event_id: b.id, cashier: 'A', reason: 'x', restock: true, ...sale(1000) }), mv = t.mk('cash.moved', { shift_id: 's', direction: 'out', amount: 500, reason: 'bread', cashier: 'A' }), cl = t.mk('shift.closed', { shift_id: 's', cashier: 'A', expected: 100, counted: 90, difference: -10 });
  assert.deepEqual((await tc('POST', '/events', { events: [ref, mv, cl] })).d.results.map((x) => x.status), ['accepted', 'accepted', 'accepted']);
  assert.equal(app.store.state.bal[1000] - cash0, 10 * 11750 - 510); assert.equal(app.store.state.bal[1090], 500);
  const inc = await tc('GET', `/catalog?since=${cat.d.cursor}`); assert.equal(inc.d.full, false); assert.equal(inc.d.products[0].stock, 0); assert.equal(inc.d.customers.length, 0); assert.equal((await tc('GET', '/catalog?since=zz')).d.full, true);
  t.seq++; const gap = await tc('POST', '/events', { events: [t.mk('shift.opened', {})] }); assert.equal(gap.s, 409); assert.equal(gap.d.error.code, 'sequence_gap'); assert.equal(gap.d.last_seq, 7);
  assert.deepEqual(audit(app.store.state), []); assert.equal((await call('GET', '/api/v1/status')).d.alerts[0].id, 'pos-rejected');
  // Pair again: an event the server already has comes back under the new device.
  const old = b.id; till = await pair(); const t2 = new Till(till), re = t2.mk('sale.completed', b.payload, { id: old }), nxt = t2.mk('shift.opened', {});
  assert.deepEqual((await tc('POST', '/events', { events: [re, nxt] })).d.results.map((x) => x.status), ['duplicate', 'accepted']);
  const forged = t2.mk('sale.completed', sale(1000)); forged.payload.lines[0].qty = 5; assert.equal((await tc('POST', '/events', { events: [forged] })).d.error.code, 'chain_broken');
});
test('till: a collection counts only when the gateway confirms it, and only once', async () => {
  till = await pair(); const t = new Till(till), id = newId(), amount = 11750, c = await tc('POST', '/collections', { id, method: 'mobile_money', amount }); assert.equal(c.d.status, 'pending'); assert.match(c.d.qr_text, /^QR MF/);
  const m0 = app.store.state.bal[1020], claim = () => t.mk('sale.completed', sale(1000, { method: 'mobile_money', reference: 'made up', collection_id: id }));
  await tc('POST', '/events', { events: [claim()] }); const last = () => app.store.blocks.at(-1).payload.payments[0]; assert.equal(last().unverified, true);
  paid.set(c.d.qr_text.slice(3), { id: 'T9', fee: 94, provider: 'Airtel Money', amount }); await app.pay.poll(); assert.equal((await tc('GET', `/collections/${id}`)).d.provider, 'Airtel Money');
  await tc('POST', '/events', { events: [claim()] }); assert.equal(last().unverified, undefined); assert.equal(last().ref, 'T9'); assert.equal(app.store.state.bal[1020] - m0, 2 * 11750 - 94);
  await tc('POST', '/events', { events: [claim()] }); assert.equal(last().unverified, true);
  const d = app.store.get('SELECT id FROM devices ORDER BY created DESC'); await call('POST', '/api/v1/devices/revoke', { id: d.id }); assert.equal((await tc('GET', '/catalog')).d.error.code, 'device_revoked');
});
test('roles hold on the server', async () => {
  const pw = 'another long pw'; await call('POST', '/api/v1/users', { username: 'viewer', password: pw, role: 'viewer', code: code() });
  const l = await call('POST', '/api/v1/login', { username: 'viewer', password: pw }), v = await call('POST', '/api/v1/verify', { ticket: l.d.ticket, code: totpAt(l.d.enrol.secret, Math.floor(Date.now() / 30000)) }), mine = cookie;
  cookie = v.r.headers.get('set-cookie').split(';')[0];
  assert.equal((await push(ev('doc.post', { kind: 'income', date: TODAY, acct: '1000', amount: 1, memo: 'x' })))[0].code, 'not_allowed');
  for (const [m, p] of [['GET', '/users'], ['GET', '/devices'], ['POST', '/devices/code'], ['POST', '/payments'], ['POST', '/backup/download'], ['POST', '/scan']]) assert.equal((await call(m, `/api/v1${p}`, m === 'POST' ? { passphrase: 'x'.repeat(12) } : undefined)).s, 403, p);
  cookie = mine;
});
test('scan keeps the photo sealed and sends the schema', async () => {
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('PHOTO-CONTENT')]), r = await call('POST', '/api/v1/scan', { data: jpg.toString('base64') }); assert.equal(r.d.raw.total, '1200');
  assert.equal(aiBody.model, 'claude-opus-5-6'); assert.equal(aiBody.output_config.format.type, 'json_schema'); assert.match(aiBody.messages[0].content[1].text, /Sugar/);
  assert.deepEqual(Buffer.from(await (await fetch(`${base}/api/v1/file?id=${r.d.scan}`, { headers: { cookie } })).arrayBuffer()), jpg); assert.equal((await call('POST', '/api/v1/scan', { data: 'PHN2Zz4=' })).s, 400);
});
test('backup to folder and email, then restore into a new server', async () => {
  const r = await app.backups.run(); assert.deepEqual(r.done, ['computer', 'email']); assert.match(sent[0].text, new RegExp(app.store.blocks.at(-1).hash));
  const f = path.join(dir, 'bk', fs.readdirSync(path.join(dir, 'bk'))[0]), d2 = tmp(), env = { ...process.env, DATA_DIR: d2, BACKUP_PASSPHRASE: 'correct horse battery' };
  assert.equal((await openBackup(fs.readFileSync(f, 'utf8'), 'correct horse battery')).blocks.length, app.store.blocks.length);
  assert.match(execFileSync('node', [path.join(ROOT, 'server/restore.js'), f], { env, stdio: 'pipe' }).toString(), /Restored/);
  const b = createApp(loadConfig({ DATA_DIR: d2 }), { gateway }); assert.deepEqual(b.store.state.bal, app.store.state.bal); await b.close();
  assert.throws(() => execFileSync('node', [path.join(ROOT, 'server/restore.js'), f], { env, stdio: 'pipe' }));
});
test('on disk: unreadable, and any change is noticed', async () => {
  for (const f of fs.readdirSync(dir).filter((x) => x.startsWith('books.db'))) { const t = fs.readFileSync(path.join(dir, f)); for (const w of ['Sugar', 'Cust', 'PHOTO-CONTENT', 'long enough']) assert.ok(!t.includes(w), `${w} in ${f}`); }
  app.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const d2 = tmp(); for (const f of ['books.db', 'data.key']) fs.copyFileSync(path.join(dir, f), path.join(d2, f));
  const db = new DatabaseSync(path.join(d2, 'books.db')); db.exec('DELETE FROM blocks WHERE seq=(SELECT max(seq)-1 FROM blocks)'); db.close();
  const b = createApp(loadConfig({ DATA_DIR: d2 }), { gateway }); assert.ok(b.store.broken); assert.throws(() => b.store.commit({ id: newId(), type: 'period.close', at: '', by: '', payload: { through: TODAY } }), /integrity/); await b.close();
  const db3 = new DatabaseSync(path.join(d2, 'books.db')); db3.exec('UPDATE blocks SET box=(SELECT box FROM blocks WHERE seq=2) WHERE seq=3'); db3.close(); assert.throws(() => createApp(loadConfig({ DATA_DIR: d2 }), { gateway }), /could not be decrypted/);
});
test('files outside the app folder cannot be fetched', async () => {
  const raw = (p) => new Promise((ok) => http.get({ port: app.server.address().port, path: p }, (r) => { r.resume(); ok(r.statusCode); }));
  for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%2fserver/app.js', '/pos/../data.key', '/pos/%2e%2e/x', '/.env', '/pos/%00', '/%E0%A4%A']) assert.ok([400, 404].includes(await raw(p)), p);
});
test('wrong passwords lock the account for a while', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/api/v1/login', { username: 'viewer', password: 'nope' })).s, 401);
  assert.equal((await call('POST', '/api/v1/login', { username: 'viewer', password: 'another long pw' })).s, 429);
});
test('MobiPeya: the real API', { skip: !process.env.PEYA_URL && 'set PEYA_URL to run against a MobiPeya server' }, async () => {
  const g = new MobiPeya({ url: process.env.PEYA_URL, appUrl: 'https://x.example', merchantId: 'mch_freshmart', merchantPin: '1234', phone: '0881234567', pin: '1234' });
  const post = async (p, b, t) => (await fetch(process.env.PEYA_URL + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) }, body: JSON.stringify(b) })).json();
  const reference = `MF${newId().replace(/-/g, '').slice(0, 20).toUpperCase()}`, c = await g.collect({ amount: 150000, reference }); assert.equal(await g.check(reference, 150000), null);
  const { token } = await post('/api/session', { phone: '0991234567', pin: '1234' }), t = await post('/api/payments/qr', { payload: c.qr, source: 'airtel' }, token); assert.equal(t.amount, 150000, JSON.stringify(t));
  assert.deepEqual(await g.check(reference, 150000), { id: t.id, fee: 1200, provider: 'Airtel Money' }); assert.equal(await g.check(reference, 150001), null);
  const id = newId(), a = await g.payout({ id, to: '0991234567', amount: 5000 }); assert.deepEqual(await g.payout({ id, to: '0991234567', amount: 5000 }), a);
  await assert.rejects(g.payout({ id: newId(), to: '0990000000', amount: 5000 }), (e) => e.final === true); await assert.rejects(new MobiPeya({ url: 'http://127.0.0.1:1' }).collect({}), (e) => e.final === false);
});
