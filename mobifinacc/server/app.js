import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import QRCode from 'qrcode';
import { allowed } from '../public/core/ledger.js';
import { LedgerError } from '../public/core/num.js';
import { newId } from '../public/core/chain.js';
import { makeBackup } from '../public/core/backup.js';
import { Store } from './store.js';
import { makeGateway } from './gateway.js';
import { Payments } from './payments.js';
import { Pos } from './pos.js';
import { Eis } from './eis.js';
import { Ai } from './ai.js';
import { Backups } from './backup.js';
import * as sec from './secrets.js';
import { ROOT } from './config.js';
import { HttpError, Limiter, localDate, log } from './util.js';

const IDLE = 12 * 3600e3, MAX_AGE = 7 * 24 * 3600e3, MB = 1024 * 1024;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8' };
const bad = (m) => new HttpError(400, 'invalid_payload', m);

export function createApp(cfg, over = {}) {
  const store = over.store ?? new Store(cfg), gateway = over.gateway ?? makeGateway(cfg), pay = new Payments(store, gateway, cfg), eis = new Eis(store, cfg, over.mra), pos = new Pos(store, pay, cfg, eis), ai = new Ai(cfg, over.aiClient), backups = new Backups(store, cfg, over.mailer);
  const today = () => localDate(new Date(), cfg.timeZone), secure = cfg.publicUrl.startsWith('https://');
  const loginLimit = new Limiter(5, 15 * 60e3), userLimit = new Limiter(40, 15 * 60e3), aiLimit = new Limiter(30, 60e3 * 5), keyLimit = new Limiter(30, 10 * 60e3), callLimit = new Limiter(600, 60e3), streams = new Set();
  // Whoever reaches a new server first must not become its owner, so setup needs a code that only someone with access to
  // the server can see. It is printed at the start, and kept in a file for hosts that do not show what a server prints.
  const setupCode = store.get('SELECT 1 FROM users') ? null : sec.setupCode(store.key), codeFile = path.join(cfg.dataDir, 'setup-code.txt');
  if (setupCode) fs.writeFileSync(codeFile, `${setupCode}\n`, { mode: 0o600 }); else fs.rmSync(codeFile, { force: true });

  /* ---------- sign in ---------- */
  const userSecret = (u) => sec.unseal(store.key, `totp:${u.id}`, u.totp).toString();
  function useCode(u, code) {
    const k = `2fa:${u.id}`;
    if (loginLimit.blocked(k)) throw new HttpError(429, 'locked', 'Too many wrong codes. Wait 15 minutes');
    const step = sec.checkTotp(userSecret(u), code, u.last_step);
    if (step) { store.run('UPDATE users SET last_step=?, enrolled=1 WHERE id=?', step, u.id); loginLimit.clear(k); return true; }
    const h = sec.hash(String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')), left = JSON.parse(u.recovery);
    if (u.enrolled && left.includes(h)) { store.run('UPDATE users SET recovery=? WHERE id=?', JSON.stringify(left.filter((x) => x !== h)), u.id); loginLimit.clear(k); return true; }
    loginLimit.hit(k);
    throw new HttpError(403, 'wrong_code', 'That code is wrong or already used. Wait for the next one in your authenticator app');
  }
  const cookie = (v, age) => `mfa=${v}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`;
  function session(req) {
    const t = /(?:^|; )mfa=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1], s = t && store.get('SELECT s.hash, s.created, s.seen, u.* FROM sessions s JOIN users u ON u.id=s.user WHERE s.hash=? AND u.disabled=0', sec.hash(t)), now = Date.now();
    if (!s || now - s.created > MAX_AGE || now - s.seen > IDLE) throw new HttpError(401, 'signed_out', 'Sign in again');
    if (now - s.seen > 60e3) store.run('UPDATE sessions SET seen=? WHERE hash=?', now, s.hash);
    return s;
  }
  const newTicket = (user) => { const k = sec.token(); store.run('DELETE FROM tickets WHERE until<?', Date.now()); store.run('INSERT INTO tickets VALUES(?,?,?)', sec.hash(k), user, Date.now() + 5 * 60e3); return k; };
  async function enrolment(u) {
    const secret = userSecret(u), uri = `otpauth://totp/${encodeURIComponent(`MobiFinAcc:${u.username}`)}?secret=${secret}&issuer=MobiFinAcc`;
    return { secret, uri, qr: await QRCode.toString(uri, { type: 'svg', margin: 1 }) };
  }
  async function addUser(username, password, role) {
    if (!/^[\w.@-]{3,60}$/.test(username ?? '')) throw bad('Use 3 or more letters or digits for the username');
    if (typeof password !== 'string' || password.length < 10 || password.length > 200) throw bad('Use a password of at least 10 characters');
    if (!['owner', 'accountant', 'viewer'].includes(role)) throw bad('Choose a role');
    const id = newId(), pw = await sec.hashPassword(password);
    if (store.get('SELECT 1 FROM users WHERE username=?', username)) throw new HttpError(409, 'taken', 'That username is taken');
    store.run('INSERT INTO users(id,username,password,role,totp) VALUES(?,?,?,?,?)', id, username, pw, role, sec.seal(store.key, `totp:${id}`, sec.newSecret()));
    return store.get('SELECT * FROM users WHERE id=?', id);
  }
  const need = (u, ...roles) => { if (!roles.includes(u.role)) throw new HttpError(403, 'not_allowed', 'Your account cannot do that'); };

  /* ---------- routes ---------- */
  const R = {}, on = (m, p, o, fn) => { R[`${m} ${p}`] = { fn, ...o }; };
  const pub = { open: true }, V = '/api/v1';
  on('GET', '/health', pub, () => ({ ok: !store.broken, entries: store.blocks.length }));
  on('GET', `${V}/status`, pub, ({ req }) => {
    let u = null; try { u = session(req); } catch { /* signed out */ }
    return { server: true, setup: !store.get('SELECT 1 FROM users'), user: u && { name: u.username, role: u.role }, ...(u ? { today: today(), gateway: { name: gateway.name, mode: gateway.mode, payouts: gateway.payouts, error: pay.error ?? null }, ai: ai.on, backup: backups.ready, banks: cfg.banks, providers: cfg.providers, broken: store.broken, alerts: [...pos.alerts(), ...eis.alerts()], mra: eis.own()?.mode ?? null } : {}) };
  });
  on('POST', `${V}/setup`, pub, async ({ b, ip }) => {
    if (store.get('SELECT 1 FROM users')) throw new HttpError(409, 'already_set_up', 'This server already has an owner');
    if (loginLimit.over(`setup:${ip}`)) throw new HttpError(429, 'locked', 'Too many tries. Wait 15 minutes');
    if (!setupCode || sec.hash(String(b.code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')) !== sec.hash(setupCode)) throw new HttpError(403, 'wrong_code', 'That is not the setup code shown by the server');
    const u = await addUser(b.username, b.password, 'owner');
    return { ticket: newTicket(u.id), enrol: await enrolment(u) };
  });
  on('POST', `${V}/login`, pub, async ({ b, ip }) => {
    const name = String(b.username ?? '').toLowerCase().slice(0, 60), k = `${ip}|${name}`;
    if (loginLimit.blocked(k) || userLimit.blocked(name)) throw new HttpError(429, 'locked', 'Too many tries. Wait 15 minutes');
    const u = store.get('SELECT * FROM users WHERE username=? AND disabled=0', name);
    if (!(await sec.checkPassword(b.password ?? '', u?.password))) { loginLimit.hit(k); userLimit.hit(name); throw new HttpError(401, 'wrong_login', 'The username or password is wrong'); }
    loginLimit.clear(k);
    return { ticket: newTicket(u.id), enrol: u.enrolled ? null : await enrolment(u) };
  });
  on('POST', `${V}/verify`, pub, ({ b, res }) => {
    const u = store.get('SELECT u.* FROM tickets t JOIN users u ON u.id=t.user WHERE t.hash=? AND t.until>? AND u.disabled=0', sec.hash(String(b.ticket ?? '')), Date.now());
    if (!u) throw new HttpError(401, 'signed_out', 'Start again with your password');
    useCode(u, b.code); store.run('DELETE FROM tickets WHERE hash=?', sec.hash(b.ticket));
    let recovery = null;
    if (!u.enrolled) { recovery = Array.from({ length: 8 }, () => sec.easyCode(10)); store.run('UPDATE users SET recovery=? WHERE id=?', JSON.stringify(recovery.map(sec.hash)), u.id); }
    const s = sec.token();
    store.run('DELETE FROM sessions WHERE created<?', Date.now() - MAX_AGE); store.run('INSERT INTO sessions VALUES(?,?,?,?)', sec.hash(s), u.id, Date.now(), Date.now());
    res.setHeader('Set-Cookie', cookie(s, MAX_AGE / 1000));
    log('info', 'signed_in', { user: u.id });
    return { user: { name: u.username, role: u.role }, recovery };
  });
  on('POST', `${V}/logout`, {}, ({ u, res }) => { store.run('DELETE FROM sessions WHERE hash=?', u.hash); res.setHeader('Set-Cookie', cookie('', 0)); return { ok: true }; });
  on('POST', `${V}/password`, {}, async ({ u, b }) => {
    if (typeof b.next !== 'string' || b.next.length < 10 || b.next.length > 200) throw bad('Use a password of at least 10 characters');
    useCode(u, b.code);
    store.run('UPDATE users SET password=? WHERE id=?', await sec.hashPassword(b.next), u.id); store.run('DELETE FROM sessions WHERE user=? AND hash<>?', u.id, u.hash);
    return { ok: true };
  });

  on('GET', `${V}/blocks`, {}, ({ url }) => { const a = Math.max(0, Number(url.searchParams.get('after')) || 0); return { blocks: store.blocks.slice(a, a + 1000), head: store.blocks.length }; });
  on('POST', `${V}/events`, {}, ({ u, b }) => {
    if (!Array.isArray(b.events) || !b.events.length || b.events.length > 200) throw bad('Send between 1 and 200 entries');
    const results = b.events.map((e) => {
      const r = (status, x = {}) => ({ id: e?.id ?? null, status, ...x });
      if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !/^[0-9a-f-]{36}$/.test(e.id) || typeof e.type !== 'string') return r('rejected', { code: 'invalid_payload', message: 'The entry is malformed' });
      if (!allowed(u.role, e)) return r('rejected', { code: 'not_allowed', message: 'Your account cannot record this' });
      const t = Date.parse(e.at), at = t && t < Date.now() + 5 * 60e3 ? new Date(t).toISOString() : new Date().toISOString();
      try { const k = store.commit({ id: e.id, type: e.type, at, by: u.username, payload: e.payload }); return r('accepted', { seq: k.seq }); } catch (x) {
        if (!(x instanceof LedgerError)) throw x;
        return x.code === 'duplicate' && store.has(e.id) ? r('duplicate') : r('rejected', { code: x.code, message: x.message });
      }
    });
    return { results, head: store.blocks.length };
  });
  on('GET', `${V}/stream`, {}, ({ res, u }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    const s = { res, hash: u.hash }; streams.add(s); res.write(`data: ${store.blocks.length}\n\n`); res.on('close', () => streams.delete(s));
    return undefined;
  });
  store.on('block', (n) => { for (const s of streams) s.res.write(`data: ${n}\n\n`); });
  const beat = setInterval(() => { for (const s of streams) if (store.get('SELECT 1 FROM sessions s JOIN users u ON u.id=s.user WHERE s.hash=? AND u.disabled=0', s.hash)) s.res.write(': \n\n'); else s.res.end(); }, 25e3).unref();

  on('POST', `${V}/scan`, { limit: 8 * MB }, async ({ u, b }) => {
    need(u, 'owner', 'accountant');
    const image = Buffer.from(String(b.data ?? ''), 'base64'), type = image[0] === 0xff && image[1] === 0xd8 ? 'image/jpeg' : image.subarray(0, 4).toString('hex') === '89504e47' ? 'image/png' : null;
    if (!type || image.length > 5 * MB) throw bad('Send a JPEG or PNG photo under 5 MB');
    if (!store.state.org) throw bad('Set up the business first');
    if (aiLimit.over(u.id)) throw new HttpError(429, 'ai_busy', 'Too many scans at once. Wait a few minutes');
    const id = newId();
    store.run('INSERT INTO files VALUES(?,?,?)', id, type, sec.seal(store.key, `file:${id}`, image));
    // Even when reading fails, the photo is kept so the entry typed by hand can carry it.
    try { return { scan: id, raw: await ai.readForm(store.state, { type, data: image.toString('base64') }, today()) }; } catch (e) { if (e instanceof HttpError) return { scan: id, raw: null, message: e.message }; throw e; }
  });
  on('GET', `${V}/file`, {}, ({ url, res }) => {
    const id = url.searchParams.get('id') ?? '', f = store.get('SELECT * FROM files WHERE id=?', id);
    if (!f) throw new HttpError(404, 'not_found', 'No such photo');
    res.writeHead(200, { 'content-type': f.type, 'cache-control': 'private, max-age=3600' }); res.end(sec.unseal(store.key, `file:${id}`, f.box));
    return undefined;
  });
  on('POST', `${V}/advise`, {}, async ({ u, b }) => {
    const q = String(b.question ?? '').trim();
    if (!q || q.length > 500) throw bad('Ask a question of up to 500 characters');
    if (aiLimit.over(u.id)) throw new HttpError(429, 'ai_busy', 'Too many questions at once. Wait a few minutes');
    return { text: await ai.advise(store.state, q, today()) };
  });

  on('POST', `${V}/payments`, {}, async ({ u, b }) => {
    need(u, 'owner', 'accountant');
    // Money leaving always needs a fresh code, even inside a signed-in session.
    if (b.dir === 'out' && !store.state.payments[b.id]) { need(u, 'owner'); useCode(u, b.code); }
    return qr(await pay.request(b, u.username));
  });
  const qr = async (p) => ({ ...p, svg: p.qr && p.status === 'pending' ? await QRCode.toString(p.qr, { type: 'svg', margin: 2 }) : null });
  on('GET', `${V}/payment`, {}, async ({ url }) => { const id = url.searchParams.get('id'); if (!Object.hasOwn(store.state.payments, id ?? '')) throw new HttpError(404, 'not_found', 'No such payment'); return qr(await pay.view(id)); });
  on('POST', `${V}/payments/resolve`, {}, ({ u, b }) => { need(u, 'owner'); useCode(u, b.code); pay.resolve(b.id, b.status, b.ref, u.username); return { ok: true }; });

  on('GET', `${V}/devices`, {}, ({ u }) => { need(u, 'owner', 'accountant'); return { devices: store.all('SELECT id,name,last_seq,revoked,created,seen FROM devices ORDER BY created'), rejected: pos.rejected(), unclaimed: store.all("SELECT id,amount,txn,provider,confirmed FROM collections WHERE status='confirmed' AND claimed IS NULL") }; });
  on('POST', `${V}/devices/code`, {}, ({ u, b }) => { need(u, 'owner'); if (!store.state.org) throw bad('Set up the business first'); useCode(u, b.code); return pos.newPairCode(); });
  on('POST', `${V}/devices/revoke`, {}, ({ u, b }) => { need(u, 'owner'); store.run('UPDATE devices SET revoked=1 WHERE id=?', String(b.id)); return { ok: true }; });
  on('POST', `${V}/devices/review`, {}, ({ u, b }) => { need(u, 'owner', 'accountant'); if (b.action === 'dismiss') store.run("UPDATE pos_events SET status='dismissed' WHERE id=? AND status='rejected'", String(b.id)); else pos.retry(String(b.id)); return { ok: true }; });

  on('GET', `${V}/users`, {}, ({ u }) => { need(u, 'owner'); return { users: store.all('SELECT id,username,role,enrolled,disabled FROM users ORDER BY username') }; });
  on('POST', `${V}/users`, {}, async ({ u, b }) => { need(u, 'owner'); useCode(u, b.code); const n = await addUser(b.username, b.password, b.role); return { id: n.id }; });
  on('POST', `${V}/users/disable`, {}, ({ u, b }) => { need(u, 'owner'); if (b.id === u.id) throw bad('You cannot remove yourself'); store.run('UPDATE users SET disabled=1 WHERE id=?', String(b.id)); store.run('DELETE FROM sessions WHERE user=?', String(b.id)); return { ok: true }; });

  on('POST', `${V}/backup/download`, {}, async ({ u, b, res }) => {
    need(u, 'owner'); if (String(b.passphrase ?? '').length < 10) throw bad('Use a passphrase of at least 10 characters'); useCode(u, b.code);
    const t = await makeBackup(store.blocks, b.passphrase, store.state.org?.name ?? '');
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' }); res.end(t); return undefined;
  });
  on('POST', `${V}/backup/now`, {}, async ({ u }) => { need(u, 'owner', 'accountant'); if (!backups.ready.computer && !backups.ready.email) throw bad('Backups are not set up on the server'); return backups.run(); });

  /* MRA electronic invoicing, for the people who run this server */
  const mine = (id) => (id ? eis.client(id) : eis.own() ?? (() => { throw bad('Connect MRA invoicing first'); })());
  const M = `${V}/mra`, picture = async (r) => ({ ...r, svg: r.verify_url ? await QRCode.toString(r.verify_url, { type: 'svg', margin: 2 }) : null });
  on('GET', M, {}, ({ u }) => {
    need(u, 'owner', 'accountant'); const c = eis.own();
    return {
      modes: eis.modes(), own: !c ? null : { id: c.id, mode: c.mode, terminals: eis.terminals(c.id).map((t) => eis.view(t)), counts: eis.summary(c), failed: eis.list(c, 'failed'), manual: eis.list(c, 'manual').map((r) => ({ ...r, doc: r.of && r.kind === 'cancel' ? r.of : r.id })) },
      tills: store.all('SELECT id,name FROM devices WHERE revoked=0 ORDER BY created'),
      clients: u.role === 'owner' ? store.all('SELECT * FROM eis_clients WHERE own=0 AND disabled=0 ORDER BY name').map((x) => ({ id: x.id, name: x.name, mode: x.mode, terminals: eis.terminals(x.id).length, counts: eis.summary(x) })) : [],
    };
  });
  on('GET', `${M}/doc`, {}, async ({ url }) => { const r = eis.forDocs([url.searchParams.get('id') ?? ''])[0]; return { receipt: r ? await picture(r) : null }; });
  on('POST', `${M}/connect`, {}, async ({ u, b }) => {
    need(u, 'owner'); useCode(u, b.code);
    if (!store.state.org) throw bad('Set up the business first');
    if (store.state.org.currency !== 'MWK') throw bad('MRA invoicing works in Malawi kwacha only');
    let c = eis.own();
    if (c && b.mode && c.mode !== b.mode) throw bad('Disconnect the present connection first');
    const fresh = !c;
    if (fresh) store.tx(() => { eis.addClient(store.state.org.name, b.mode, true); store.meta('eis_seq', store.blocks.length); });
    c = eis.own();
    try { return await eis.connect(c, { activation_code: b.activation_code, name: b.name, device: b.device || null }); } catch (e) { if (fresh && !eis.terminals(c.id).length) eis.disable(c.id); throw e; }
  });
  on('POST', `${M}/numbers`, {}, ({ u, b }) => { need(u, 'owner'); return eis.setNumbers(mine(), String(b.terminal), b); });
  on('POST', `${M}/remove`, {}, ({ u, b }) => { need(u, 'owner'); useCode(u, b.code); return eis.remove(mine(), String(b.terminal)); });
  on('POST', `${M}/disconnect`, {}, ({ u, b }) => { need(u, 'owner'); useCode(u, b.code); eis.disable(mine(b.id).id); return { ok: true }; });
  on('POST', `${M}/retry`, {}, ({ u, b }) => { need(u, 'owner', 'accountant'); return eis.retry(mine(), b.id); });
  on('POST', `${M}/done`, {}, ({ u, b }) => { need(u, 'owner', 'accountant'); return eis.done(mine(), b.id); });
  on('POST', `${M}/clients`, {}, ({ u, b }) => { need(u, 'owner'); useCode(u, b.code); return eis.addClient(b.name, b.mode); });
  on('POST', `${M}/key`, {}, ({ u, b }) => { need(u, 'owner'); useCode(u, b.code); return eis.newKey(String(b.id)); });

  /* The same service for client businesses. Contract: docs/mra-invoicing-api-v1.md */
  const E = '/api/eis/v1', biz = { eis: true };
  on('GET', `${E}/status`, biz, ({ c }) => ({ business: c.name, mode: c.mode, terminals: eis.terminals(c.id).map((t) => eis.view(t)), invoices: eis.summary(c) }));
  on('POST', `${E}/terminals`, biz, ({ c, b }) => eis.connect(c, { activation_code: b.activation_code, name: b.name }));
  on('POST', `${E}/terminals/numbers`, biz, ({ c, b }) => eis.setNumbers(c, String(b.terminal_id), b));
  on('POST', `${E}/terminals/remove`, biz, ({ c, b }) => eis.remove(c, String(b.terminal_id)));
  on('POST', `${E}/invoices`, biz, ({ c, b }) => eis.submit(c, b));
  on('POST', `${E}/invoices/retry`, biz, ({ c, b }) => eis.retry(c, b.id));
  on('POST', `${E}/returns`, biz, ({ c, b }) => eis.reportReturn(c, b));
  on('POST', `${E}/returns/done`, biz, ({ c, b }) => eis.done(c, b.id));
  on('GET', `${E}/invoices`, biz, ({ c, url }) => {
    const ids = url.searchParams.get('ids'), st = url.searchParams.get('status');
    if (ids) { const l = ids.split(','); if (l.length > 50) throw bad('Ask for up to 50 ids'); return { results: eis.look(c.id, l) }; }
    if (!['pending', 'issued', 'failed', 'manual'].includes(st)) throw bad('Send ids, or a status of pending, issued, failed or manual');
    return { results: eis.list(c, st) };
  });

  const P = '/api/pos/v1', till = { till: true };
  on('POST', `${P}/pair`, { ...till, open: true }, ({ b, ip }) => pos.pair(b, ip));
  on('GET', `${P}/catalog`, till, ({ url }) => pos.catalog(url.searchParams.get('since')));
  on('GET', `${P}/fiscal`, till, ({ url }) => pos.fiscal(url.searchParams.get('ids')));
  on('POST', `${P}/events`, till, ({ d, b }) => pos.events(d, b.events));
  const coll = (c) => ({ id: c.id, status: c.status, reference: c.txn ?? null, provider: c.provider, message: c.message, qr_text: c.status === 'pending' ? c.qr : null, pay_url: c.status === 'pending' ? c.url : null });
  on('POST', `${P}/collections`, till, async ({ d, b }) => {
    if (!/^[0-9a-f-]{36}$/i.test(b.id ?? '') || !Number.isSafeInteger(b.amount) || b.amount <= 0 || b.method !== 'mobile_money') throw bad('The collection is not valid');
    return coll(await pay.collectForTill(d, b));
  });
  on('GET', `${P}/collections/:id`, till, ({ d, id }) => { const c = store.get('SELECT * FROM collections WHERE id=? AND device=?', id, d.id); if (!c) throw new HttpError(404, 'not_found', 'No such collection'); return coll(c); });

  /* ---------- http ---------- */
  async function body(req, limit) {
    if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'invalid_payload', 'Send JSON');
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > limit) throw new HttpError(413, 'too_large', 'That is too large'); chunks.push(c); }
    try {
      let t = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') t = zlib.gunzipSync(t, { maxOutputLength: limit * 4 });
      const v = JSON.parse(t.toString('utf8'));
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch { /* below */ }
    throw bad('The request could not be read');
  }
  function serve(req, res, p) {
    const isPos = p === '/pos' || p.startsWith('/pos/');
    if (p === '/pos') { res.writeHead(308, { location: 'pos/' }); return void res.end(); }
    const dir = isPos ? cfg.posDir : path.join(ROOT, 'public'); let rel;
    try { rel = decodeURIComponent(isPos ? p.slice(4) : p); } catch { throw new HttpError(400, 'invalid_payload', 'Bad address'); }
    const f = path.join(dir, rel.endsWith('/') ? `${rel}index.html` : rel);
    if (!f.startsWith(dir + path.sep) || rel.includes('\0') || /(^|\/)\./.test(rel)) throw new HttpError(404, 'not_found', 'Not found');
    let st; try { st = fs.statSync(f); } catch { /* below */ }
    if (!st?.isFile()) throw new HttpError(404, 'not_found', 'Not found');
    const tag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
    res.setHeader('ETag', tag); res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Security-Policy', isPos ? "default-src 'self' 'unsafe-inline' data: blob:; connect-src *; frame-ancestors 'none'" : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (req.headers['if-none-match'] === tag) { res.writeHead(304); return void res.end(); }
    const type = TYPES[path.extname(f)] ?? 'application/octet-stream', data = fs.readFileSync(f), gz = /gzip/.test(req.headers['accept-encoding'] ?? '') && /text|json|svg|javascript/.test(type);
    res.writeHead(200, { 'content-type': type, ...(gz ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}) }); res.end(gz ? zlib.gzipSync(data) : data);
  }
  const server = http.createServer(async (req, res) => {
    const t0 = Date.now(); let p = '/';
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    try {
      const url = new URL(req.url, 'http://x'); p = url.pathname;
      const isPos = p.startsWith(`${P}/`);
      if (isPos) {
        res.setHeader('Access-Control-Allow-Origin', cfg.posOrigin);
        if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-headers': 'Authorization, Content-Type, Content-Encoding', 'access-control-allow-methods': 'GET, POST', 'access-control-max-age': '86400' }); return void res.end(); }
      }
      const cm = new RegExp(`^${P}/collections/([0-9a-fA-F-]{36})$`).exec(p), r = R[`${req.method} ${cm ? `${P}/collections/:id` : p}`];
      if (!r) { if (req.method === 'GET' && !p.startsWith('/api/')) return serve(req, res, p); throw new HttpError(404, 'not_found', 'Not found'); }
      const ip = (cfg.trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim()) || req.socket.remoteAddress;
      const c = { req, res, url, ip, id: cm?.[1] };
      store.sync();
      if (r.eis) {
        if (keyLimit.blocked(ip)) throw new HttpError(429, 'rate_limited', 'Too many wrong keys. Wait ten minutes');
        c.c = eis.byKey(req);
        if (!c.c) { keyLimit.hit(ip); throw new HttpError(401, 'unauthorized', 'The API key is wrong or switched off'); }
        if (callLimit.over(c.c.id)) throw new HttpError(429, 'rate_limited', 'More than 600 calls in a minute. Slow down');
      } else if (r.till) { if (!r.open) c.d = pos.device(req); } else {
        // Other sites cannot set this header without a CORS preflight, which is never granted here.
        if (req.method !== 'GET' && req.headers['x-mobifinacc'] !== '1') throw new HttpError(403, 'not_allowed', 'This request did not come from the app');
        if (!r.open) c.u = session(req);
      }
      if (req.method === 'POST') c.b = await body(req, r.limit ?? MB);
      const out = await r.fn(c);
      if (out === undefined) return;
      const t = Buffer.from(JSON.stringify(out)), gz = t.length > 1200 && /gzip/.test(req.headers['accept-encoding'] ?? '');
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(gz ? { 'content-encoding': 'gzip' } : {}) }); res.end(gz ? zlib.gzipSync(t) : t);
    } catch (e) {
      const known = e instanceof HttpError ? e : e instanceof LedgerError ? new HttpError(422, e.code, e.message) : null;
      if (!known) log('error', 'request', { path: p, error: e.stack });
      if (res.headersSent) return void res.end();
      const { status, code, message, extra } = known ?? { status: 500, code: 'internal', message: 'Something went wrong on the server' };
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(status === 413 ? { connection: 'close' } : {}) }); res.end(JSON.stringify({ error: { code, message }, ...extra }));
    } finally { if (p.startsWith('/api/')) log('info', 'request', { method: req.method, path: p, status: res.statusCode, ms: Date.now() - t0 }); }
  });
  server.requestTimeout = 60e3;
  const watch = setInterval(() => { try { store.sync(); } catch (e) { log('error', 'sync', { error: e.stack }); } }, 3000).unref();
  return { server, store, pay, pos, eis, backups, setupCode, close: () => new Promise((ok) => { clearInterval(beat); clearInterval(watch); eis.stop(); store.resign(); clearInterval(pay.timer); clearInterval(backups.timer); for (const s of streams) s.res.end(); server.close(() => { store.close(); ok(); }); server.closeAllConnections(); }) };
}
