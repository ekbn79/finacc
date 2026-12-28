// The whole app in a real browser at phone size, against a real server with the built-in test gateway.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { totpAt } from '../server/secrets.js';
import { openBackup } from '../public/core/backup.js';
import { audit } from '../public/core/ledger.js';

const exe = [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium', '/opt/pw-browsers/chromium/chrome-linux/chrome'].find((x) => x && fs.existsSync(x)), opt = { skip: exe ? false : 'No Chrome found. Set CHROME to its path' };
const SHOTS = process.env.SHOTS, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfa-ui-'));
let srv, browser, ctx, page, url, secret, step = 0; const errors = [];
const scan = { kind: 'supplier_bill', party_name: 'Capital Wholesalers', party_phone: null, party_tax_id: null, document_number: 'CW-77', date: null, due_date: null, currency: null, lines: [{ description: 'Sugar 1 kg', quantity: '10', unit_price: '3000', amount: '30000' }, { description: 'Rice 5 kg', quantity: '4', unit_price: '9000', amount: '35000' }], subtotal: null, tax: null, total: '66000', amount_paid: null, payment_method: 'credit', payment_reference: null, expense_type: 'stock', unclear: ['the date'] };
const aiClient = { beta: { messages: { create: async (r) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: r.output_config.format ? JSON.stringify(scan) : 'Yes, you can restock.' }] }) } } };
const code = async () => { let s = Math.floor(Date.now() / 30e3); if (s <= step) s = step + 1; while (Math.floor(Date.now() / 30e3) < s - 1) await new Promise((r) => setTimeout(r, 500)); step = s; return totpAt(secret, s); };
const shot = async (n) => SHOTS && page.screenshot({ path: path.join(SHOTS, `${n}.png`), fullPage: !(await page.locator('#sheet[open]').count()) });
const act = (a) => page.locator(`#app [data-act="${a}"]`).first().click();
const go = async (r) => { await page.evaluate((h) => { location.hash = h; }, r); await page.waitForTimeout(80); };
const field = (l) => page.locator('#sheet').getByLabel(l, { exact: false }).first();
const submit = async () => { await page.locator('#sheet button.primary').click(); await page.locator('#sheet').waitFor({ state: 'hidden', timeout: 8000 }).catch(async () => { throw new Error(`Form stayed open: ${await page.locator('#sheet .error').textContent()}`); }); };
const state = () => srv.store.state;

before(async () => {
  if (!exe) return;
  srv = createApp(loadConfig({ DATA_DIR: dir, PORT: '0', BACKUP_DIR: path.join(dir, 'b'), BACKUP_PASSPHRASE: 'a long passphrase' }), { aiClient }); srv.pay.start();
  await new Promise((ok) => srv.server.listen(0, '127.0.0.1', ok)); url = `http://127.0.0.1:${srv.server.address().port}/`;
  browser = await chromium.launch({ executablePath: exe }); ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, acceptDownloads: true, colorScheme: process.env.DARK ? 'dark' : 'light' }); page = await ctx.newPage();
  page.setDefaultTimeout(9000);
  page.on('pageerror', (e) => errors.push(e.stack)); page.on('console', (m) => { if (m.type() === 'error' && !/ERR_INTERNET_DISCONNECTED|status of 4/.test(m.text())) errors.push(m.text()); });
});
after(async () => { await browser?.close(); await srv?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('owner sets up with a password, 2-factor and recovery codes', opt, async () => {
  await page.goto(url); await page.getByLabel('Setup code').fill(srv.setupCode); await page.getByLabel('Username').fill('owner'); await page.getByLabel('Password').fill('correct horse 1'); await page.getByText('Continue').click();
  await page.locator('.qr svg').waitFor(); await shot('01-2fa'); secret = (await page.locator('.mono').textContent()).replace(/\s/g, '');
  await page.getByLabel('6 digits').fill(await code()); await page.getByRole('button', { name: 'Turn on' }).click();
  await page.getByText('I have written them down').click(); await page.getByText('Set up my business').waitFor(); await shot('02-start');
  await page.getByText('Set up my business').click(); await field('Business name').fill('Test Shop'); await field('Registered for VAT').check(); await field('Lowest safe cash').fill('50000'); await submit();
  await page.getByText('Cash you have now').waitFor(); assert.equal(state().org.taxBp, 1750);
});
test('opening balance, product, contact and a cash sale', opt, async () => {
  await act('opening'); await field('Amount').fill('250,000'); await submit();
  await go('stock'); await act('item'); await field('Name').fill('Sugar 1 kg'); await field('Selling price').fill('3400'); await field('Cost each').fill('2500'); await field('In stock now').fill('40'); await field('Warn me at').fill('5'); await submit();
  await go('contacts'); await act('party'); await field('Name').fill('Lakeview Lodge'); await field('Days to pay').fill('14'); await field('Credit limit').fill('20000'); await submit();
  await go(''); await act('sale'); await page.getByLabel('Item 1').fill('sugar 1 kg'); await page.locator('#sheet [data-f=qty]').fill('3'); assert.equal(await page.locator('#e-total').textContent(), 'MWK 10,200.00'); await shot('03-sale'); await submit();
  await page.getByText('Sale INV-0001').waitFor(); await shot('04-sale-saved'); assert.equal(state().bal[1000], 26020000); assert.equal(Object.values(state().items)[0].qty, 37000);
});
test('credit sale is stopped at the limit, allowed on purpose, then paid and part returned', opt, async () => {
  await go(''); await act('sale'); await page.getByLabel('Item 1').fill('Sugar 1 kg'); await page.locator('#sheet [data-f=qty]').fill('8'); await page.locator('#e-party').selectOption({ label: 'Lakeview Lodge' }); await page.locator('#e-mode').selectOption('none');
  await page.locator('#sheet button.primary').click(); await page.getByText('Allow it and record').waitFor(); await shot('05-limit'); await submit(); await page.getByText('27,200.00 still to pay').waitFor();
  await act('receiptfor'); await field('Amount').fill('20000'); await submit(); await page.getByText('7,200.00 still to pay').waitFor();
  await act('refund'); await field('Sugar 1 kg').fill('1'); await submit(); await page.getByText('3,800.00 still to pay').waitFor(); assert.deepEqual(audit(state()), []);
});
test('a scanned form becomes a checked draft, then a bill with its photo', opt, async () => {
  await go('scan'); await shot('06-scan'); const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.getByText('Choose a picture').click()]); await fc.setFiles({ name: 'form.png', mimeType: 'image/png', buffer: png });
  await page.locator('#e-total').waitFor(); const warn = await page.locator('#warn').textContent(); assert.match(warn, /add up to/); assert.match(warn, /Rice 5 kg/); await page.getByText(/costs 2\d% more|costs 20% more|Cash in 30 days/).first().waitFor(); await shot('07-draft');
  assert.equal(await page.locator('#e-pname').inputValue(), 'Capital Wholesalers'); await page.locator('#sheet [data-f=acct]').nth(1).selectOption('+'); await submit();
  await page.getByText('still to pay').waitFor(); const d = Object.values(state().docs).find((x) => x.kind === 'purchase'); assert.equal(d.total, 6500000); assert.ok(d.scan); assert.ok(Object.values(state().items).find((i) => i.name === 'Rice 5 kg').qty === 4000);
  await page.getByText('See the scanned form').click(); await page.waitForFunction(() => document.querySelector('main img.photo')?.naturalWidth > 0);
});
test('mobile money request settles by itself', opt, async () => {
  const d = Object.values(state().docs).find((x) => x.kind === 'sale' && x.party); await go(`doc/${d.id}`); await act('collectfor'); await page.locator('#sheet button.primary').click(); await page.locator('#pay .qr svg').waitFor(); await shot('08-collect');
  await page.getByText('Paid and recorded').waitFor({ timeout: 20000 }); await page.locator('#sheet [data-close]').first().click(); assert.equal(state().bal[1020], 380000); assert.deepEqual(audit(state()), []);
});
test('statement import, matching and adding a missing line', opt, async () => {
  await go('reconcile/1020'); const p = Object.values(state().payments)[0];
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), act('import')]); await fc.setFiles({ name: 's.csv', mimeType: 'text/csv', buffer: Buffer.from(`Date,Details,Reference,Amount\n${new Date().toLocaleDateString('en-GB')},Payment received,${p.ref},"3,800.00"\n${new Date().toLocaleDateString('en-GB')},Monthly charge,,-150.00\n`) }); await submit();
  await page.getByText('Accept 1 clear match').waitFor(); await shot('09-match'); await page.getByText('Accept 1 clear match').click(); await page.getByText('1 to match').waitFor();
  await page.getByText('Say what it was').click(); await page.getByText('An expense or purchase').click(); await submit(); await go('reconcile/1020'); await page.getByRole('button', { name: /^Match Bill/ }).click(); await page.getByText('Everything is matched').waitFor(); assert.equal(Object.keys(state().matched).length, 2);
});
test('works offline and catches up', opt, async () => {
  await go(''); await page.waitForTimeout(300); await page.waitForFunction(() => navigator.serviceWorker.controller || navigator.serviceWorker.ready.then(() => true)); await page.reload(); await page.getByText('Cash you have now').waitFor();
  await ctx.setOffline(true); const n = state().seq; await act('sale'); await page.getByLabel('Item 1').fill('Sugar 1 kg'); await submit(); await page.getByText('1 waiting to sync').waitFor(); assert.equal(state().seq, n);
  await page.reload(); await page.getByText('1 waiting to sync').waitFor({ timeout: 10000 }); await shot('10-offline');
  await ctx.setOffline(false); await page.evaluate(() => dispatchEvent(new Event('online'))); await page.getByText('Up to date').waitFor({ timeout: 10000 }); assert.equal(state().seq, n + 1);
});
test('a second signed-in phone sees a change live', opt, async () => {
  const p2 = await ctx.newPage(); await p2.goto(url); await p2.getByText('Cash you have now').waitFor(); await go(''); await go('money'); await act('income'); await field('Amount').fill('1234'); await field('What it was for').fill('Live check'); await submit();
  await p2.getByText('Live check').waitFor({ timeout: 6000 }); await p2.close();
});
test('encrypted backup file opens with its passphrase', opt, async () => {
  await go('backup'); await act('backupfile'); await field('Passphrase').fill('a long passphrase'); await field('Passphrase again').fill('a long passphrase'); await field('6-digit').fill(await code());
  const [dl] = await Promise.all([page.waitForEvent('download'), submit()]); const r = await openBackup(fs.readFileSync(await dl.path(), 'utf8'), 'a long passphrase'); assert.equal(r.blocks.length, srv.store.blocks.length);
  await act('backupnow'); await page.getByText('Backed up.').waitFor(); assert.ok(fs.readdirSync(path.join(dir, 'b')).length);
});
test('MRA: practise, see the number on a sale, and give a client business its key', opt, async () => {
  srv.eis.start(); await go('mra'); await page.getByText('Practise first').waitFor(); await act('mraconnect'); await field('Terminal activation code').fill('PRACTICE'); await shot('m-connect'); await field('6-digit').fill(await code()); await submit(); await page.getByText('Working').waitFor(); await page.waitForTimeout(200); await shot('m-connected');
  await go(''); await act('sale'); await page.waitForTimeout(100); await page.locator('#sheet [data-close]').click();
  const id = '0f0f0f0f-0000-4000-8000-000000000001', date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Blantyre' }).format(new Date());
  srv.store.commit({ id, type: 'doc.post', at: new Date().toISOString(), by: 'owner', payload: { kind: 'sale', date, lines: [{ name: 'Repair', qty: 1000, price: 11750, taxBp: 1750 }], payments: [{ acct: '1000', amount: 11750 }] } });
  await page.getByText('Repair').first().waitFor(); await go(`doc/${id}`); await page.locator('#mra .mono').waitFor(); assert.match(await page.locator('#mra .mono').textContent(), /^SIM-/); await shot('m-sale');
  await go('mra'); await act('mraclient'); await field('Business name').fill('Alpha Traders'); await field('6-digit').fill(await code()); await page.locator('#sheet button.primary').click(); await page.locator('#sheet .mono').first().waitFor(); assert.match(await page.locator('#sheet .mono').first().textContent(), /^eis_/); await shot('m-key'); await page.locator('#sheet [data-close]').click(); await page.getByText('Alpha Traders').waitFor(); await shot('m-clients');
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= 390);
});
test('every page opens at phone width with no sideways scroll, in the sample shop', opt, async () => {
  await go('adviser'); await page.getByLabel('Your question').fill('Can I restock?'); await page.getByRole('button', { name: 'Ask' }).click(); await page.getByText('Yes, you can restock.').waitFor();
  await go('mobipos'); await act('pair'); await field('6-digit').fill(await code()); await page.locator('#sheet button.primary').click(); await page.locator('#sheet .code').waitFor(); await page.locator('#sheet [data-close]').click();
  for (const r of ['users', 'options', 'integrity']) { await go(r); await page.waitForTimeout(200); await shot(`r-${r}`); }
  await page.getByText(/^Check all/).click(); await page.getByText('Nothing has been changed').waitFor();
  await go('more'); await act('sample'); await page.getByText('Sample shop.').waitFor();
  for (const r of ['', 'alerts', 'forecast', 'money', 'account/1010', 'reconcile/1010', 'receivables', 'payables', 'payments', 'scan', 'stock', 'item/i3', 'more', 'contacts', 'party/c1', 'activity', 'reports', 'adviser', 'backup', 'integrity', 'options']) {
    await go(r); await page.waitForTimeout(150); const [w, h1] = await page.evaluate(() => [document.documentElement.scrollWidth, document.querySelector('h1')?.textContent]); assert.ok(w <= 390, `${r} is ${w} wide`); assert.ok(h1, r); await shot(`s-${r.replace('/', '-') || 'home'}`);
  }
  for (const k of ['balance', 'tax', 'top', 'trial']) { await go('reports'); await page.locator(`[data-rep=${k}]`).click(); await page.waitForTimeout(80); await shot(`s-reports-${k}`); }
  await go('scan'); await act('samplescan'); await page.locator('#e-think li').first().waitFor(); await shot('s-samplescan'); await page.locator('#sheet [data-close]').click();
  await act('leave'); await page.getByText('Test Shop').waitFor();
});
test('without a server the books stay on the device, and a backup file restores them on another', opt, async () => {
  const pub = new URL('../public/', import.meta.url), types = { js: 'text/javascript', css: 'text/css', html: 'text/html', svg: 'image/svg+xml', png: 'image/png', woff2: 'font/woff2' };
  const st = http.createServer((q, r) => { const f = new URL(`.${q.url === '/' ? '/index.html' : q.url.split('?')[0]}`, pub); if (!fs.existsSync(f)) { r.writeHead(404); return r.end('<h1>404</h1>'); } r.writeHead(200, { 'content-type': types[f.pathname.split('.').pop()] ?? 'text/plain' }); return r.end(fs.readFileSync(f)); });
  await new Promise((ok) => st.listen(0, '127.0.0.1', ok)); const u = `http://localhost:${st.address().port}/`, keep = page, open = async () => { const c = await browser.newContext({ viewport: { width: 1280, height: 860 }, acceptDownloads: true }); page = await c.newPage(); page.setDefaultTimeout(9000); page.on('pageerror', (e) => errors.push(e.stack)); await page.goto(u); return c; };
  try {
    const a = await open(); await page.getByText('Set up my business').click(); await field('Business name').fill('Solo'); await submit(); await act('opening'); await field('Amount').fill('5000'); await submit(); await page.reload(); await page.getByText('On this phone').waitFor();
    await go('backup'); await act('backupfile'); await field('Passphrase').fill('a long passphrase'); await field('Passphrase again').fill('a long passphrase'); const [dl] = await Promise.all([page.waitForEvent('download'), submit()]), f = await dl.path(), buffer = fs.readFileSync(f); await a.close();
    const b = await open(), [fc] = await Promise.all([page.waitForEvent('filechooser'), page.getByText('Restore from a backup').click()]); await fc.setFiles({ name: 'x.mfb', mimeType: 'application/octet-stream', buffer }); await field('Backup passphrase').fill('a long passphrase'); await submit(); await page.getByText('Solo').waitFor(); assert.match(await page.locator('.hero b').textContent(), /5,000/);
    await go('more'); await act('sample'); await page.getByText('Sample shop.').waitFor(); await page.waitForTimeout(200); await shot('w-home'); await go('receivables'); await page.waitForTimeout(100); await shot('w-receivables'); await b.close();
  } finally { page = keep; st.close(); }
});
test('sign out clears the phone, and no script errors happened', opt, async () => {
  await go('more'); await act('signout'); await page.getByLabel('Username').waitFor();
  const left = await page.evaluate(() => new Promise((ok) => { const r = indexedDB.open('mobifinacc'); r.onsuccess = () => { const q = r.result.transaction('blocks').objectStore('blocks').count(); q.onsuccess = () => ok(q.result); }; })); assert.equal(left, 0);
  assert.deepEqual(errors, []);
});
