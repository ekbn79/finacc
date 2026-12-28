// Start-up, sign-in, navigation, and the one place that turns taps into actions.
import { html, trusted, $, $$, icon, busy, toast, form, closeSheet, initSheet, say } from './ui.js';
import { app, S, M, MC } from './ctx.js';
import { Api, ServerBooks, LocalBooks, deviceIo, sampleBooks } from './data.js';
import { claudeIo, claudeAi } from './claude-host.js';
import { pages, more, orgFields, readOrg, forgetTalk } from './screens.js';
import * as act from './actions.js';
import { openBackup } from './core/backup.js';

const root = $('#app'); let real = null, sig = '', dirty = false, lastRoute = null;
const route = () => { try { return decodeURIComponent(location.hash.slice(1)); } catch { return ''; } };
app.go = (r) => { if (route() === r) app.render(true); else location.hash = r; };

/* ---------- drawing ---------- */
const NAV = [['', 'home', 'Home'], ['money', 'money', 'Money'], ['scan', 'scan', 'Scan'], ['stock', 'stock', 'Stock'], ['more', 'more', 'More']];
function notes(b) {
  return html`${b.mode === 'sample' ? html`<div class="note"><span>Sample shop. Nothing here is real or kept.</span><button class="link" data-act="leave">Leave</button></div>` : ''}
  ${b.broken ? html`<div class="note red" role="alert"><span>The record failed its integrity check at entry ${b.broken.seq}. Restore a backup before you go on.</span></div>` : ''}
  ${b.refused?.length ? html`<div class="note red" role="alert"><span>${b.refused.length} ${b.refused.length === 1 ? 'entry' : 'entries'} made offline could not be recorded.</span><button class="link" data-act="refused">Look</button></div>` : ''}`;
}
const syncText = (b) => (b.mode !== 'server' ? (b.mode === 'sample' ? '' : app.inClaude ? 'Saved in your account' : 'On this phone') : b.pending.length ? `${b.pending.length} waiting to sync` : b.online ? 'Up to date' : 'Offline');
app.render = (force) => {
  const b = app.books; if (!b) return;
  if (!S().org) return onboarding();
  const r = route(), now = `${r}|${b.mode}|${b.blocks.length}|${b.blocks.at(-1)?.hash}|${b.pending.length}|${b.refused.length}|${b.online}|${JSON.stringify(b.status.alerts ?? 0)}${JSON.stringify(b.status.backup ?? 0)}${b.today()}`;
  if (!force && now === sig) return;
  // Never pull the page out from under someone who is typing.
  if (!force && r === lastRoute && $('main', root)?.contains(document.activeElement) && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { dirty = true; return; }
  const [name, ...rest] = r.split('/'), page = pages[name || 'home']?.(rest.join('/')), same = r === lastRoute;
  if (!page) { location.replace('#'); if (r === '') return; return app.render(); }
  sig = now; dirty = false; lastRoute = r;
  const tab = page.tab ?? { account: 'money', reconcile: 'money', item: 'stock', doc: 'more' }[name] ?? (page.back === 'more' || page.back === 'contacts' ? 'more' : ''), open = same ? $$('details', root).map((d) => d.open) : [];
  document.title = page.title ? `${page.title} · EKBN MobiFinAcc App` : 'EKBN MobiFinAcc App';
  root.innerHTML = html`<div class="shell"><div id="notes">${notes(b)}</div><header class="top">${page.back != null ? html`<a class="ghost" href="#${page.back}" aria-label="Back" style="height:44px;margin-left:-10px">${icon('back')}</a>` : ''}${page.home ? html`<h1 class="biz" style="font-size:20px">${S().org.name}</h1>` : html`<h1 tabindex="-1">${page.title}</h1>`}<span class="state">${syncText(b)}</span></header><main>${page.body}</main></div>
    <nav class="bar" aria-label="Main">${NAV.map(([to, i, t]) => html`<a href="#${to}" class="${i === 'scan' ? 'scan' : ''}" ${trusted(tab === to ? 'aria-current="page"' : '')}>${icon(i)}<span>${t}</span></a>`)}</nav>`.s;
  if (same) $$('details', root).forEach((d, i) => { if (open[i]) d.open = true; }); else { scrollTo(0, 0); $('h1', root).focus({ preventScroll: true }); }
  page.after?.($('main', root));
};
document.addEventListener('focusout', () => setTimeout(() => { if (dirty && !$('main', root)?.contains(document.activeElement)) app.render(); }, 150));
addEventListener('hashchange', () => { closeSheet(); app.render(); });

/* ---------- taps ---------- */
const A = {
  sale: () => act.editor('sale'), purchase: () => act.editor('purchase'), receipt: () => act.settle('receipt'), payment: () => act.settle('payment'),
  receiptfor: (id) => act.settle('receipt', { doc: id }), paymentfor: (id) => act.settle('payment', { doc: id }), receiptof: (id) => act.settle('receipt', { party: id }), paymentof: (id) => act.settle('payment', { party: id }),
  transfer: (c) => act.transfer(c || '1000', c === '1010' ? '1000' : '1010'), income: () => act.income(), count: (c) => act.count(c || '1000'), opening: (c) => act.openingBalance(c || '1000'), journal: () => act.journal(),
  till: () => { const v = S().bal[1090]; act.journal({ title: 'What was the till money for?', intro: v > 0 ? 'Cash was taken out at a till. Choose the expense type under Debit.' : 'Cash was put in at a till. Choose where it came from under Credit.', dr: v > 0 ? '6900' : '1090', cr: v > 0 ? '1090' : '3000', amount: Math.abs(v) }); },
  item: (id) => act.itemForm(id || null), stockadj: (id) => act.stockForm(id), party: (id) => act.partyForm(id || null), void: (id) => act.voidDoc(id), refund: (id) => act.refund(id), share: (id) => act.shareInvoice(id),
  remind: (id) => act.share(`Hello ${S().parties[id].name}, this is ${S().org.name}. Our records show ${MC(S().parties[id].ar, 2)} still to pay. Please let us know when we can expect it. Thank you.`),
  collect: () => act.collect(), collectfor: (id) => act.collect(null, id), payout: () => act.payout(), payoutfor: (id) => act.payout(null, id), showpay: (id) => act.payment(id), eft: () => act.bankFile(),
  import: (c) => act.importStatement(c), scan: (cam) => act.scan(!!cam), samplescan: () => act.sampleScan(), ...more,
  sample: () => { real ??= app.books; app.books = sampleBooks(); app.books.on(() => app.render()); forgetTalk(); app.go(''); app.render(true); }, leave: () => { app.books = real; forgetTalk(); if (route()) app.go(''); app.render(true); },
  signout: async () => { const n = app.books.pending.length; if (n && !(await act.confirmBox('Sign out now?', `${n} ${n === 1 ? 'entry has' : 'entries have'} not synced yet and will be lost from this phone.`, 'Sign out and lose them'))) return; await app.books.signOut(); location.hash = ''; location.reload(); },
  refused: () => { const x = app.books.refused[0]; if (x) act.confirmBox('This was not recorded', `${x.message}. It was a ${x.payload.kind ?? x.type.replace('.', ' ')}${x.payload.amount ? ` for ${M(x.payload.amount)}` : ''}${x.payload.date ? ` dated ${x.payload.date}` : ''}. Enter it again with the problem fixed.`, 'Clear this message').then((y) => y && app.books.dismiss(x.id)); },
};
document.addEventListener('click', (e) => { const b = e.target.closest('[data-act]'); if (b?.dataset.act) busy(b, async () => A[b.dataset.act](b.dataset.arg ?? '', null)); });

/* ---------- before the books are open ---------- */
const gate = (body) => { sig = ''; lastRoute = null; closeSheet(); root.innerHTML = html`<main class="gate"><img class="mark" src="icon.svg" alt="">${body}</main>`.s; };
/** Sends a gate form, showing any error in place. */
const gateForm = (fn) => { const f = $('form', root), err = $('.error', f); f.addEventListener('submit', (e) => { e.preventDefault(); err.textContent = ''; const b = $('button.primary', f); b.disabled = true; fn(Object.fromEntries(new FormData(f))).catch((x) => { if (!x.code && !x.plain) console.error(x); err.textContent = x.code || x.plain ? x.message : 'Something went wrong. Try again.'; }).finally(() => { b.disabled = false; }); }); $('input', f)?.focus(); };
const input = (k, label, o = {}) => html`<div class="field"><label for="g-${k}">${label}</label><input id="g-${k}" name="${k}" type="${o.type ?? 'text'}" required autocomplete="${o.auto ?? 'off'}" autocapitalize="none" ${trusted(o.code ? 'inputmode="numeric"' : '')}>${o.hint && html`<small>${o.hint}</small>`}</div>`;
function signIn(first) {
  gate(html`<h1>${first ? 'Set up your server' : 'Sign in'}</h1>${first ? html`<p>You will be the owner. The setup code is in the server's log.</p>` : ''}<form class="grid">${first && input('code', 'Setup code')}${input('username', 'Username', { auto: 'username' })}${input('password', 'Password', { type: 'password', auto: first ? 'new-password' : 'current-password', hint: first ? 'At least 10 characters' : null })}<p class="error" role="alert"></p><button class="primary">Continue</button></form>`);
  gateForm(async (v) => { v.username = v.username.trim().toLowerCase(); second(await app.api.post(first ? 'setup' : 'login', v)); });
}
function second({ ticket, enrol }) {
  gate(html`<h1>${enrol ? 'Turn on 2-factor sign‑in' : 'Enter your code'}</h1>${enrol ? html`<p>Add this account to an authenticator app such as Google Authenticator or Microsoft Authenticator. Scan the code, or tap the link if the app is on this phone.</p><div class="qr">${trusted(enrol.qr)}</div><p><a href="${enrol.uri}">Open in my authenticator app</a></p><p><small>Or type this key: </small><span class="mono">${enrol.secret.match(/.{1,4}/g).join(' ')}</span></p>` : html`<p>Open your authenticator app and type the 6 digits. If you lost that phone, use a recovery code.</p>`}<form class="grid">${input('code', enrol ? 'The 6 digits it shows' : 'Code', { auto: 'one-time-code', code: !!enrol })}<p class="error" role="alert"></p><button class="primary">${enrol ? 'Turn on' : 'Sign in'}</button></form><button class="link" id="again" style="justify-self:start">Start again</button>`);
  $('#again').addEventListener('click', start);
  gateForm(async (v) => {
    const r = await app.api.post('verify', { ticket, code: v.code });
    if (!r.recovery) return start();
    gate(html`<h1>Keep these recovery codes</h1><p>Each one signs you in once if you lose your phone. Write them on paper. They are not shown again.</p><p class="code" style="font-size:20px;line-height:1.7">${r.recovery.map((c) => html`${c}<br>`)}</p><button class="primary" id="ok">I have written them down</button>`);
    $('#ok').addEventListener('click', start);
    return undefined;
  });
}
function onboarding() {
  const b = app.books, can = b.user?.role === 'owner';
  gate(html`<h1>EKBN MobiFinAcc App</h1><p>Your books on your phone: sales, bills, cash, stock and customers, with forms scanned by the camera.</p>${can ? html`<button class="primary" id="new">Set up my business</button><button class="plain" id="restore">Restore from a backup</button>` : html`<p>The owner has not set up the business yet.</p>`}<button class="${b.mode === 'server' || !can ? 'plain' : 'plain'}" data-act="sample">Look around a sample shop</button>${b.mode === 'local' ? html`<p><small>${app.inClaude ? 'Your books are kept privately in your own Claude account.' : 'Without a server, your books stay on this phone only. Save a backup file often.'}</small></p>` : ''}`);
  if (b.mode === 'server') $('#restore')?.remove();
  $('#new')?.addEventListener('click', () => form('Your business', orgFields({ currency: 'MWK', taxBp: 1750 }), { submit: 'Start', onSubmit: async (v) => { await b.record('org.setup', readOrg(v, {})); location.hash = ''; } }));
  $('#restore')?.addEventListener('click', (e) => busy(e.target, async () => {
    const file = await act.choose(''); if (!file) return; const text = await file.text();
    form('Restore from a backup', [{ k: 'pass', label: 'Backup passphrase', type: 'password', req: true }], { submit: 'Restore', onSubmit: async (v) => { let r; try { r = await openBackup(text, v.pass); } catch (x) { throw say(`${x.message}.`); } await b.restore(r.blocks); toast(`Restored ${r.blocks.length} entries.`); } });
  }));
}
const failed = (m) => { gate(html`<h1>Can't open your books</h1><p>${m}</p><button class="primary" id="try">Try again</button>`); $('#try').addEventListener('click', start); };
const use = (b) => { app.books = b; real = b; b.on(() => { if (app.books === b) app.render(); }); app.render(true); };

async function start() {
  try {
    if (app.inClaude) {
      const [io, ai] = await Promise.all([claudeIo().catch(() => null), claudeAi().catch(() => null)]); app.ai = ai;
      const b = io ? new LocalBooks(io, 'local') : null;
      if (b) { await b.load(); return use(b); }
      real = null; app.books = sampleBooks(); app.books.on(() => app.render()); real = app.books; return app.render(true);
    }
    app.api = new Api(); let st = null, hadServer = false; try { hadServer = localStorage.getItem('server') === '1'; } catch { /* private mode */ }
    try { st = await app.api.get('status'); } catch (e) { if (!e.offline && !e.status) throw e; if (!hadServer && e.status) { const b = new LocalBooks(await deviceIo(), 'local'); await b.load(); return use(b); } }
    if (st) { try { localStorage.setItem('server', '1'); } catch { /* private mode */ } if (st.setup) return signIn(true); if (!st.user) return signIn(false); }
    const b = new ServerBooks(app.api); b.signedOut = () => { b.stop(); signIn(false); };
    if (!(await b.load(st))) return failed('There is no connection to the server, and nothing is stored on this phone yet.');
    use(b);
  } catch (e) { console.error(e); failed('Something went wrong while opening them. Your data has not been changed.'); }
}
try { const t = localStorage.getItem('theme'); if (t) document.documentElement.dataset.theme = t; } catch { /* private mode */ }
initSheet();
if (!app.inClaude && 'serviceWorker' in navigator && isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
start();
