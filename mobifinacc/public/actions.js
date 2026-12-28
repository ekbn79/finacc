// Everything that records something: the sheets people fill in, and the scan flow in front of them.
import { html, trusted, $, $$, icon, form, sheet, closeSheet, busy, toast, say, confirmBox } from './ui.js';
import { app, S, cur, M, MC, Q, day, dates, moneyOptions, parties, items, saved, saveFile } from './ctx.js';
import { parseMoney, parseQty, lineTotal, taxIn, mulDiv, addDays, fmt } from './core/num.js';
import { newId } from './core/chain.js';
import { openAmount } from './core/ledger.js';
import { openInvoices, cashTotal } from './core/reports.js';
import { toDraft, insights, best, scanPrompt, SCAN_SCHEMA } from './core/scan.js';
import { readStatement, toCsv } from './core/csv.js';

const rec = (type, payload, id) => app.books.record(type, payload, id);
const post = (kind, p, id) => rec('doc.post', { kind, ...p }, id);
const today = () => app.books.today();
const cash = (t, name = 'Amount') => { const v = parseMoney(t, cur()); if (v == null || v < 0) throw say(`${name} is not a valid amount.`); return v; };
const some = (t, name) => { const v = cash(t, name); if (!v) throw say(`${name ?? 'Amount'} must be more than zero.`); return v; };
const plain = (v) => (v ? M(v).replace(/,/g, '').replace(/\.00$/, '') : '');
const amt = (o = {}) => ({ k: 'amount', label: `Amount (${cur()})`, type: 'money', req: true, ...o });
const date = (o = {}) => ({ k: 'date', label: 'Date', type: 'date', v: today(), req: true, half: true, ...o });
const acct = (o = {}) => ({ k: 'acct', label: 'Account', type: 'select', options: moneyOptions(), v: '1000', req: true, half: true, ...o });
const pick = (side) => parties(side).map((p) => [p.id, p.name]);
const flags = (list) => (list.length ? html`<ul class="flags">${list.map((w) => html`<li><span class="lvl ${w.level}"></span><span>${dates(w.text)}</span></li>`)}</ul>` : '');
export const expenseOptions = () => Object.values(S().accounts).filter((a) => a.type === 'expense' && !['5000', '5100', '6950'].includes(a.code)).map((a) => [a.code, a.name]);

/* ---------- sales and purchases ---------- */
export function editor(kind, d = {}, { photo, scan } = {}) {
  const s = S(), sale = kind === 'sale', side = sale ? 'customer' : 'supplier', rate = s.org.taxRegistered ? s.org.taxBp : 0;
  const blank = () => ({ item: null, name: '', qty: 1000, price: 0, discount: 0, taxBp: rate, acct: '6900' });
  const L = d.lines?.length ? d.lines.map((l) => ({ ...blank(), ...l })) : [blank()];
  let paidMode = d.paid == null ? (sale ? 'full' : 'full') : d.paid === 0 ? 'none' : d.paid >= L.reduce((t, l) => t + lineTotal(l.qty, l.price, l.discount), 0) ? 'full' : 'part', over = false;
  const scanned = !!(photo || scan || d.warnings), newParty = !d.party && d.partyName;
  const el = sheet(sale ? 'New sale' : 'New purchase or expense', html`
    ${photo && html`<img class="photo" src="${photo}" alt="The scanned form">`}<div id="warn">${flags(d.warnings ?? [])}</div>
    <form novalidate class="grid" autocomplete="off">
      <div class="field"><label for="e-party">${sale ? 'Customer' : 'Supplier'} <i>${sale ? 'needed for credit' : 'needed if you pay later'}</i></label><select id="e-party"><option value="">${sale ? 'Walk-in customer' : 'None'}</option><option value="+" ${trusted(newParty ? 'selected' : '')}>Add a new ${side}</option>${pick(side).map(([v, n]) => html`<option value="${v}" ${trusted(v === d.party ? 'selected' : '')}>${n}</option>`)}</select></div>
      <div class="field half nw"><label for="e-pname">New ${side}'s name</label><input id="e-pname" value="${newParty ? d.partyName : ''}"></div>
      <div class="field half nw"><label for="e-pphone">Phone <i>optional</i></label><input id="e-pphone" type="tel" value="${d.partyPhone ?? ''}"></div>
      <div class="field half"><label for="e-date">Date</label><input id="e-date" type="date" value="${d.date ?? today()}"></div>
      <div class="field half"><label for="e-ref">${sale ? 'Your number' : 'Their number'} <i>optional</i></label><input id="e-ref" value="${d.ref ?? ''}"></div>
      <div class="lines"></div><datalist id="e-items">${items().map((i) => html`<option value="${i.name}">`)}</datalist>
      <button type="button" class="plain" id="e-add">Add a line</button>
      ${rate && !sale ? html`<label class="check"><input type="checkbox" id="e-tax" ${trusted(L.some((l) => l.taxBp) ? 'checked' : '')}><span>The total includes ${s.org.taxName} I can claim</span></label>` : ''}
      <div><div class="sub" id="e-taxline"></div><div class="total"><span>Total</span><b id="e-total"></b></div></div>
      <div class="field half"><label for="e-mode">Payment</label><select id="e-mode">${[['full', 'Paid in full'], ['part', 'Part paid'], ['none', sale ? 'On credit' : 'Pay later']].map(([v, n]) => html`<option value="${v}" ${trusted(v === paidMode ? 'selected' : '')}>${n}</option>`)}</select></div>
      <div class="field half pay"><label for="e-acct">${sale ? 'Into' : 'From'}</label><select id="e-acct">${moneyOptions().map(([v, n]) => html`<option value="${v}" ${trusted(v === (d.acct ?? '1000') ? 'selected' : '')}>${n}</option>`)}</select></div>
      <div class="field half part"><label for="e-paid">Paid now (${cur()})</label><input id="e-paid" inputmode="decimal" value="${d.paid && paidMode === 'part' ? plain(d.paid) : ''}"></div>
      <div class="field half due"><label for="e-due">Due date</label><input id="e-due" type="date" value="${d.due ?? ''}"></div>
      <div id="e-think" aria-live="polite"></div>
      <p class="error" role="alert"></p><button class="primary">${sale ? 'Record sale' : 'Record purchase'}</button>
    </form>`);
  const box = $('.lines', el), f = (id) => $(`#e-${id}`, el), sum = () => L.reduce((t, l) => t + lineTotal(l.qty, l.price, l.discount), 0);
  const draw = () => { box.innerHTML = L.map((l, i) => html`<div class="ln" data-i="${i}">
      <input aria-label="Item ${i + 1}" data-f="name" list="e-items" value="${l.name}" placeholder="${sale ? 'Product or service' : 'What you bought'}"><button type="button" class="ghost" data-del aria-label="Remove line ${i + 1}">${icon('close')}</button>
      <div class="f"><label>Quantity<input data-f="qty" inputmode="decimal" value="${Q(l.qty).replace(/,/g, '')}"></label><label>Price each<input data-f="price" inputmode="decimal" value="${plain(l.price)}"></label><output></output></div>
      ${!sale ? html`<div class="f wide" data-type><label>What is it for?<select data-f="acct"><option value="+">Stock to sell (adds a new product)</option>${expenseOptions().map(([v, n]) => html`<option value="${v}" ${trusted(v === l.acct ? 'selected' : '')}>${n}</option>`)}</select></label></div>` : ''}
      ${l.discount ? html`<small class="f wide">Less ${M(l.discount)} so the line matches the form</small>` : ''}</div>`.s).join(''); calc(); };
  let think;
  const draft = () => ({ kind, date: f('date').value, due: f('due').value || null, party: f('party').value === '+' ? null : f('party').value || null, ref: f('ref').value.trim() || null, lines: L.filter((l) => l.price), paid: paid(true) });
  const paid = (soft) => (paidMode === 'full' ? sum() : paidMode === 'none' ? 0 : soft ? parseMoney(f('paid').value, cur()) ?? 0 : cash(f('paid').value, 'Paid now'));
  function calc() {
    $$('.ln', box).forEach((n, i) => { const l = L[i]; $('output', n).textContent = M(lineTotal(l.qty, l.price, l.discount)); $('[data-type]', n)?.toggleAttribute('hidden', !!l.item); });
    const t = sum(), tax = L.reduce((x, l) => x + taxIn(lineTotal(l.qty, l.price, l.discount), l.taxBp), 0);
    f('total').textContent = MC(t, 2); f('taxline').innerHTML = tax ? html`<span>${s.org.taxName} included</span><span class="num">${M(tax)}</span>`.s : '';
    const show = (q, on) => $$(q, el).forEach((x) => { x.hidden = !on; });
    show('.nw', f('party').value === '+'); show('.pay', paidMode !== 'none'); show('.part', paidMode === 'part'); show('.due', paidMode !== 'full');
    clearTimeout(think); think = setTimeout(() => { if (el.contains(box)) try { f('think').innerHTML = String(flags(sum() ? insights(S(), draft(), today()).sort((a, b) => 'high medium low'.indexOf(a.level) - 'high medium low'.indexOf(b.level)) : [])); } catch { /* half-typed */ } }, 350);
  }
  const setDue = () => { const p = S().parties[f('party').value]; if (!f('due').dataset.set && !d.due) f('due').value = addDays(f('date').value || today(), p?.terms || 14); };
  el.oninput = (e) => {
    const n = e.target.closest('.ln'), k = e.target.dataset.f;
    if (n && k) {
      const l = L[n.dataset.i], v = e.target.value; $('.error', el).textContent = '';
      if (k === 'name') {
        l.name = v; const it = items().find((x) => x.name.toLowerCase() === v.trim().toLowerCase()), was = l.item; l.item = it?.id ?? null;
        if (it && it.id !== was) { l.taxBp = sale ? it.taxBp : rate; const price = sale ? it.price : mulDiv(it.lastCost, 10000 + (rate || 0), 10000); if (price) { l.price = price; l.discount = 0; $('[data-f=price]', n).value = plain(price); } }
      } else if (k === 'acct') l.acct = v;
      else { l[k] = Math.max(0, (k === 'qty' ? parseQty(v) : parseMoney(v, cur())) ?? 0); l.discount = 0; }
    }
    if (e.target === f('due')) f('due').dataset.set = 1;
    if (e.target === f('party') || e.target === f('date')) { setDue(); over = false; }
    if (e.target === f('mode')) paidMode = f('mode').value;
    if (e.target === f('tax')) for (const l of L) l.taxBp = f('tax').checked ? rate : 0;
    calc();
  };
  box.onclick = (e) => { if (e.target.closest('[data-del]')) { L.splice(e.target.closest('.ln').dataset.i, 1); if (!L.length) L.push(blank()); draw(); } };
  f('add').onclick = () => { L.push({ ...blank(), taxBp: f('tax') && !f('tax').checked ? 0 : rate }); draw(); $('.ln:last-child input', box).focus(); };
  setDue(); draw();
  $('form', el).onsubmit = (e) => {
    e.preventDefault(); const err = $('.error', el), btn = $('button.primary', el); err.textContent = '';
    busy(btn, async () => {
      try {
        const lines = L.filter((l) => l.name.trim() || l.price); if (!lines.length || !sum()) throw say('Add at least one line with a price.');
        for (const l of lines) { if (!l.name.trim()) throw say('Say what each line is for.'); if (!l.qty) throw say(`Enter a quantity for ${l.name}.`); }
        const p = paid(); if (p > sum()) throw say('The amount paid is more than the total.');
        let party = f('party').value || null;
        if (party === '+') { const name = f('pname').value.trim(); if (!name) throw say(`Enter the new ${side}'s name.`); party = null; }
        if (p < sum() && !party && f('party').value !== '+') throw say(`Choose a ${side} for the part that is not paid now.`);
        if (f('party').value === '+') { const name = f('pname').value.trim(); party = parties(side).find((x) => x.name.toLowerCase() === name.toLowerCase())?.id ?? newId(); if (!S().parties[party]) await rec('party.save', { id: party, name, kind: side, phone: f('pphone').value.trim() || null, taxId: d.partyTaxId ?? null }); }
        for (const l of lines) if (!sale && !l.item && l.acct === '+') {
          const net = l.taxBp ? l.price - taxIn(l.price, l.taxBp) : l.price, id = newId();
          await rec('item.save', { id, name: l.name.trim(), unit: 'each', price: 0, taxBp: rate, cost: net, supplier: party }); l.item = id;
        }
        const id = newId();
        await post(kind, {
          date: f('date').value, due: p < sum() ? f('due').value || null : null, party, ref: f('ref').value.trim() || null, scan: scan ?? null, ...(over ? { overLimit: true } : {}),
          lines: lines.map(({ item, name, qty, price, discount, taxBp, acct: a }) => ({ item, name: item ? S().items[item].name : name.trim(), qty, price, discount, taxBp, ...(sale || item ? {} : { acct: a }) })), payments: p ? [{ acct: f('acct').value, amount: p }] : [],
        }, id);
        closeSheet(); toast(saved()); app.go(`doc/${id}`);
      } catch (x) {
        if (!x.code && !x.plain) throw x;
        err.textContent = x.message;
        if (x.code === 'credit_limit' && !over) { over = true; btn.dataset.t = btn.textContent; btn.textContent = 'Allow it and record'; }
      }
    });
  };
  if (scanned) el.focus();
}

/* ---------- money in and out ---------- */
/** A payment from a customer or to a supplier. */
export function settle(kind, d = {}) {
  const inn = kind === 'receipt', side = inn ? 'customer' : 'supplier', list = pick(side), doc = d.doc && S().docs[d.doc], p = doc?.party ?? d.party;
  if (!list.length && !d.partyName) return toast(`Add a ${side} first, under More, Customers and suppliers.`, true);
  form(inn ? 'Money received' : 'Pay a supplier', [
    { k: 'party', label: inn ? 'From' : 'To', type: 'select', options: [...(d.partyName && !p ? [['+', `${d.partyName} (new)`]] : []), ...list], v: p ?? (d.partyName ? '+' : ''), req: true },
    amt({ v: plain(doc ? openAmount(doc) : d.amount) }), acct({ label: inn ? 'Into' : 'From', v: d.acct ?? '1000' }), date({ v: d.date ?? today() }),
    { k: 'ref', label: 'Reference', v: d.ref ?? '', half: true, hint: 'Transaction or slip number' }, { k: 'fee', label: 'Fee charged', type: 'money', half: true },
  ], {
    submit: inn ? 'Record receipt' : 'Record payment', intro: d.photo || d.warnings?.length ? html`${d.photo && html`<img class="photo" src="${d.photo}" alt="The scanned form">`}${flags(d.warnings ?? [])}` : doc ? `For ${doc.no}, ${M(openAmount(doc))} still to pay.` : inn ? 'It is set against their oldest unpaid invoices.' : 'It is set against your oldest unpaid bills.',
    onSubmit: async (v) => {
      const amount = some(v.amount), fee = v.fee ? cash(v.fee, 'Fee') : 0; let party = v.party;
      if (party === '+') { party = newId(); await rec('party.save', { id: party, name: d.partyName, kind: side, phone: d.partyPhone ?? null }); }
      await post(kind, { party, acct: v.acct, amount, fee, date: v.date, ref: v.ref || null, doc: d.doc ?? null }); toast(saved());
    },
  });
}
export const transfer = (from = '1000', to = '1010') => form('Move money', [
  acct({ k: 'from', label: 'From', v: from, options: [...moneyOptions(), ['3000', "Owner's own money"]] }), acct({ k: 'to', label: 'To', v: to, options: [...moneyOptions(), ['3100', 'Owner (drawings)']] }), amt(), date(), { k: 'fee', label: 'Fee charged', type: 'money', half: true }, { k: 'memo', label: 'Note' },
], { submit: 'Move money', onSubmit: async (v) => { await post('transfer', { from: v.from, to: v.to, amount: some(v.amount), fee: v.fee ? cash(v.fee, 'Fee') : 0, date: v.date, memo: v.memo || null }); toast(saved()); } });
export const income = (d = {}) => form('Other income', [amt({ v: plain(d.amount) }), { k: 'memo', label: 'What it was for', v: d.memo ?? '', req: true }, acct({ label: 'Into', v: d.acct ?? '1000' }), date({ v: d.date ?? today() }), { k: 'ref', label: 'Reference', v: d.ref ?? '' }], { submit: 'Record income', onSubmit: async (v) => { await post('income', { amount: some(v.amount), memo: v.memo, acct: v.acct, date: v.date, ref: v.ref || null }); toast(saved()); } });
export function count(code = '1000') {
  const el = form('Count the cash', [{ ...acct({ v: code, half: false }) }, { k: 'counted', label: `What you counted (${cur()})`, type: 'money', req: true }, { k: 'memo', label: 'Note' }], {
    submit: 'Record count', intro: html`The books say <b id="exp"></b>. Any difference is recorded as cash over or short.`,
    onSubmit: async (v) => { const c = cash(v.counted, 'What you counted'), was = S().bal[v.acct] ?? 0; await post('count', { acct: v.acct, counted: c, date: today(), memo: v.memo || null }); toast(c === was ? 'It matches the books.' : `${MC(Math.abs(c - was), 2)} ${c > was ? 'over' : 'short'}, recorded.`); },
    after: (f) => { const show = () => { $('#exp').textContent = MC(S().bal[f.elements.acct.value] ?? 0, 2); }; show(); f.addEventListener('change', show); },
  });
  return el;
}
export const openingBalance = (code) => form('Opening balance', [acct({ v: code, half: false }), amt({ hint: 'What was in it when you started these books' }), date({ half: false })], { onSubmit: async (v) => { await post('opening', { acct: v.acct, amount: some(v.amount), date: v.date }); toast(saved()); } });
export function journal(d = {}) {
  const all = Object.values(S().accounts).filter((a) => !['1100', '1200', '2000'].includes(a.code)).map((a) => [a.code, `${a.code} ${a.name}`]);
  form(d.title ?? 'Journal entry', [{ k: 'dr', label: 'Debit', type: 'select', options: all, v: d.dr ?? '', req: true }, { k: 'cr', label: 'Credit', type: 'select', options: all, v: d.cr ?? '', req: true }, amt({ v: plain(d.amount) }), { k: 'memo', label: 'Reason', req: true }, date({ half: false })], {
    submit: 'Record entry', intro: d.intro ?? 'For accountants. Everyday money, stock and invoices have their own forms.',
    onSubmit: async (v) => { if (v.dr === v.cr) throw say('Choose two different accounts.'); const a = some(v.amount); await post('journal', { date: v.date, memo: v.memo, lines: [{ a: v.dr, v: a }, { a: v.cr, v: -a }] }); toast(saved()); },
  });
}
export const voidDoc = (id) => form(`Cancel ${S().docs[id].no}`, [{ k: 'reason', label: 'Why is it being cancelled?', req: true }], { submit: 'Cancel this entry', intro: 'The entry stays on record, marked as cancelled, and a reversing entry is added.', onSubmit: async (v) => { await rec('doc.void', { doc: id, date: today(), reason: v.reason }); toast('Cancelled.'); } });
export function refund(id) {
  const d = S().docs[id], back = {};
  for (const r of d.refunds ?? []) if (!S().docs[r].voided) for (const l of S().docs[r].lines) back[`${l.item}|${l.name}`] = (back[`${l.item}|${l.name}`] ?? 0) + l.qty;
  const L = d.lines.map((l) => { const k = `${l.item}|${l.name}`, used = Math.min(back[k] ?? 0, l.qty); back[k] = (back[k] ?? 0) - used; return { ...l, left: l.qty - used }; }).filter((l) => l.left > 0);
  if (!L.length) return toast('Everything on this sale is already returned.', true);
  form(`Return against ${d.no}`, [...L.map((l, i) => ({ k: `q${i}`, label: `${l.name}, of ${Q(l.left)}`, type: 'qty', v: '0', req: true, half: true })), { k: 'acct', label: 'Give the money back from', type: 'select', none: d.party ? 'Take it off what they owe' : 'Choose an account', options: moneyOptions(), v: d.credit ? '' : d.pays[0]?.acct ?? '1000', req: !d.party }, { k: 'reason', label: 'Reason' }, { k: 'restock', label: 'Put the goods back in stock', type: 'check', v: true }], {
    submit: 'Record return', onSubmit: async (v) => {
      const lines = L.map((l, i) => { const q = parseQty(v[`q${i}`]); if (q == null || q < 0 || q > l.left) throw say(`Enter between 0 and ${Q(l.left)} for ${l.name}.`); const gross = lineTotal(q, l.price); return q && { item: l.item, name: l.name, qty: q, price: l.price, discount: gross - mulDiv(l.total, q, l.qty), taxBp: l.taxBp }; }).filter(Boolean);
      if (!lines.length) throw say('Enter how many came back.');
      const total = lines.reduce((t, l) => t + lineTotal(l.qty, l.price, l.discount), 0);
      await post('refund', { sale: id, date: today(), lines, payments: v.acct ? [{ acct: v.acct, amount: total }] : [], reason: v.reason || null, restock: v.restock }); toast(saved());
    },
  });
}

/* ---------- gateway ---------- */
const live = () => { if (app.books.mode !== 'server') throw say(app.books.mode === 'sample' ? 'Payment requests are switched off in the sample shop.' : 'Mobile money needs the MobiFinAcc server.'); if (!app.books.online) throw say('You are offline. Payment requests need a connection.'); };
export function collect(partyId, docId) {
  live(); const g = app.books.status.gateway, doc = docId && S().docs[docId];
  form('Collect by mobile money', [{ k: 'party', label: 'Customer', type: 'select', options: pick('customer'), v: doc?.party ?? partyId ?? '', req: true }, amt({ v: plain(doc && openAmount(doc)) }), { k: 'operator', label: 'They pay with', type: 'select', options: app.books.status.providers.map((x) => [x, x]), none: 'Any' }], {
    submit: 'Show payment code', intro: `${g.name} makes a code for the customer to scan, or a link you can send.${g.mode === 'live' ? '' : ' This is a test gateway: no real money moves.'}`,
    onSubmit: async (v) => { const r = await app.api.post('payments', { id: newId(), dir: 'in', party: v.party, doc: docId ?? null, amount: some(v.amount), operator: v.operator || null }); await app.books.sync(); setTimeout(() => payment(r.id), 0); },
  });
}
export function payout(partyId, docId) {
  live(); const g = app.books.status.gateway, doc = docId && S().docs[docId], p = S().parties[doc?.party ?? partyId];
  if (!g.payouts) throw say('Sending money is not set up on the server yet.');
  form('Pay by mobile money', [{ k: 'party', label: 'Supplier', type: 'select', options: pick('supplier'), v: p?.id ?? '', req: true }, { k: 'to', label: 'Mobile money number', type: 'tel', v: p?.phone ?? '', req: true }, amt({ v: plain(doc && openAmount(doc)) }), { k: 'code', label: '6-digit code from your authenticator app', type: 'code', req: true, auto: 'one-time-code' }], {
    submit: 'Send money', intro: g.mode === 'live' ? `Sent through ${g.name}. It cannot be called back.` : `${g.name} is a test gateway: no real money moves.`,
    after: (f) => { f.elements.party.addEventListener('change', () => { f.elements.to.value = S().parties[f.elements.party.value]?.phone ?? ''; }); f.dataset.id = newId(); },
    // The same id goes with every retry of this form, so a lost answer can never pay twice.
    onSubmit: async (v) => { const id = $('#sheet form').dataset.id, r = await app.api.post('payments', { id, dir: 'out', party: v.party, doc: docId ?? null, amount: some(v.amount), to: v.to, code: v.code }); await app.books.sync(); if (r.status === 'failed') throw say(r.error ?? 'It was not sent.'); toast(r.status === 'success' ? 'Sent and recorded.' : 'The answer is unclear. It stays as waiting until you check it.', r.status !== 'success'); },
  });
}
export async function payment(id) {
  live(); let p = await app.api.get(`payment?id=${id}`), on = true;
  const el = sheet(p.dir === 'in' ? 'Mobile money request' : 'Mobile money sent', html`<div id="pay"></div>`, () => { on = false; });
  const draw = () => {
    const wait = p.status === 'pending';
    $('#pay', el).innerHTML = html`<p class="hero"><b>${MC(p.amount, 2)}</b></p><p>${S().parties[p.party]?.name}</p><p aria-live="polite" style="margin:10px 0"><strong>${{ pending: p.dir === 'in' ? 'Waiting for the customer to pay' : 'Waiting for an answer', success: 'Paid and recorded', failed: p.error ?? 'Not paid' }[p.status]}</strong>${p.ref ? html`<br><small>Transaction ${p.ref}</small>` : ''}</p>
      ${wait && p.svg ? html`<div class="qr">${trusted(p.svg)}</div>` : ''}${wait && p.url ? html`<div class="row"><button class="primary" id="share">Send the link</button></div>` : ''}${p.test ? html`<p style="margin-top:14px"><small>Test gateway: no real money moves.</small></p>` : ''}
      ${wait && app.books.user.role === 'owner' ? html`<details style="margin-top:14px"><summary>It was settled another way</summary><p>Check ${app.books.status.gateway.name}'s own records first.</p><div class="row"><button class="plain" data-r="success">It was paid</button><button class="plain" data-r="failed">It was not paid</button></div></details>` : ''}`.s;
    $('#share', el)?.addEventListener('click', () => share(`${S().org.name}: please pay ${MC(p.amount, 2)}.`, p.url));
    $$('[data-r]', el).forEach((b) => b.addEventListener('click', () => { on = false; form(b.textContent, [b.dataset.r === 'success' && { k: 'ref', label: 'Transaction number', req: true }, { k: 'code', label: '6-digit code from your authenticator app', type: 'code', req: true }], { submit: 'Confirm', onSubmit: async (v) => { await app.api.post('payments/resolve', { id, status: b.dataset.r, ref: v.ref, code: v.code }); await app.books.sync(); toast('Recorded.'); } }); }));
  };
  draw();
  while (p.status === 'pending' && on) { await new Promise((r) => setTimeout(r, 3000)); if (!on) return; const n = await app.api.get(`payment?id=${id}`).catch(() => null); if (n && on && n.status !== p.status) { p = n; await app.books.sync(); if (on) draw(); } }
}
export async function share(text, url) {
  try { if (navigator.share) return void (await navigator.share({ text, url })); } catch (e) { if (e.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText([text, url].filter(Boolean).join('\n')); toast('Copied.'); } catch { sheet('Copy this', html`<textarea readonly>${[text, url].filter(Boolean).join('\n')}</textarea>`); }
}
export async function shareInvoice(id) {
  const d = S().docs[id], r = app.books.mode === 'server' && app.books.status.mra === 'live' ? (await app.api.get(`mra/doc?id=${encodeURIComponent(id)}`).catch(() => ({}))).receipt : null;
  const fiscal = r?.status === 'issued' && r.mode === 'live' ? [`MRA fiscal receipt ${r.invoice_number}`, r.verify_url] : app.books.mode === 'server' && app.books.status.mra === 'live' && d.kind === 'sale' ? ['Not a fiscal receipt yet. The MRA number is not here.'] : [];
  return share([`${S().org.name}${S().org.taxId ? `, tax number ${S().org.taxId}` : ''}`, `${d.kind === 'refund' ? 'Credit note' : 'Invoice'} ${d.no}, ${d.date}`, ...d.lines.map((l) => `${Q(l.qty)} x ${l.name}: ${M(l.total)}`), d.tax ? `${S().org.taxName} included: ${M(d.tax)}` : null, `Total: ${MC(d.total, 2)}`, openAmount(d) > 0 ? `To pay: ${MC(openAmount(d), 2)} by ${d.due}` : 'Paid. Thank you.', ...fiscal].filter(Boolean).join('\n'));
}
/** Bank transfers go out as a file the business uploads to its own bank. */
export function bankFile() {
  const due = openInvoices(S(), 'purchase'), ok = due.filter((d) => S().parties[d.party].bankAccount), no = new Set(due.filter((d) => !S().parties[d.party].bankAccount).map((d) => S().parties[d.party].name));
  if (!ok.length) return toast(due.length ? 'Add bank details to your suppliers first.' : 'There are no bills to pay.', true);
  let done = false;
  form('Bank transfer (EFT) file', ok.map((d) => ({ k: d.id, type: 'check', v: d.due <= addDays(today(), 7), label: `${S().parties[d.party].name}, ${M(openAmount(d))}`, hint: `${d.no}, due ${day(d.due)}. ${S().parties[d.party].bank ?? 'Bank not set'}, ${S().parties[d.party].bankAccount}` })), {
    submit: 'Save the file', intro: `Choose the bills to pay, then upload the file in your bank's internet banking.${no.size ? ` Not listed because bank details are missing: ${[...no].join(', ')}.` : ''}`,
    onSubmit: async (v) => {
      const sel = ok.filter((d) => v[d.id]); if (!sel.length) throw say('Choose at least one bill.');
      if (!done) {
        const c = (d) => { const p = S().parties[d.party]; return [p.name, p.bank ?? '', p.bankAccount, fmt(openAmount(d), cur()).replace(/,/g, ''), cur(), `${d.no}${d.ref ? ` ${d.ref}` : ''}`]; };
        await saveFile(`eft-${today()}.csv`, toCsv([['Beneficiary', 'Bank', 'Account number', 'Amount', 'Currency', 'Reference'], ...sel.map(c)]));
        done = true; $('#sheet button.primary').textContent = 'The bank has sent them: record as paid'; throw say(`Saved ${sel.length} ${sel.length === 1 ? 'transfer' : 'transfers'}, ${MC(sel.reduce((t, d) => t + openAmount(d), 0), 2)}. Record them as paid only after the bank confirms.`);
      }
      for (const d of sel) await post('payment', { party: d.party, doc: d.id, acct: '1010', amount: openAmount(S().docs[d.id]), date: today(), ref: `EFT ${d.no}` });
      toast('Recorded as paid from the bank account.');
    },
  });
}

/* ---------- lists ---------- */
export function partyForm(id, kind = 'customer') {
  const p = S().parties[id] ?? { kind }, banks = app.books.status.banks ?? ['CDH Investment Bank', 'Centenary Bank', 'Ecobank', 'FDH Bank', 'First Capital Bank', 'National Bank of Malawi', 'NBS Bank', 'Standard Bank'];
  form(id ? 'Edit contact' : 'New customer or supplier', [
    { k: 'name', label: 'Name', v: p.name, req: true }, { k: 'kind', label: 'Type', type: 'select', options: [['customer', 'Customer'], ['supplier', 'Supplier'], ['both', 'Both']], v: p.kind, req: true, half: true }, { k: 'phone', label: 'Phone', type: 'tel', v: p.phone, half: true },
    { k: 'terms', label: 'Days to pay', type: 'number', v: p.terms ?? 0, half: true }, { k: 'limit', label: 'Credit limit', type: 'money', v: plain(p.limit), half: true, hint: 'Empty means no limit' }, { k: 'email', label: 'Email', type: 'email', v: p.email, half: true }, { k: 'taxId', label: 'Tax number', v: p.taxId, half: true },
    { k: 'bank', label: 'Bank', type: 'select', options: [...new Set([...banks, p.bank].filter(Boolean))].map((b) => [b, b]), v: p.bank, half: true }, { k: 'bankAccount', label: 'Account number', v: p.bankAccount, half: true }, id && { k: 'active', label: 'In use', type: 'check', v: p.active },
  ], { onSubmit: async (v) => { await rec('party.save', { ...v, id: id ?? newId(), terms: Math.trunc(Number(v.terms)) || 0, limit: v.limit ? cash(v.limit, 'Credit limit') : 0, active: id ? v.active : true }); toast(saved()); } });
}
export function itemForm(id) {
  const i = S().items[id], o = S().org, qty = (t, n) => { const q = t ? parseQty(t) : 0; if (q == null || q < 0) throw say(`${n} is not a valid number.`); return q; };
  form(i ? 'Edit product' : 'New product', [
    { k: 'name', label: 'Name', v: i?.name, req: true }, { k: 'price', label: `Selling price (${cur()})`, type: 'money', v: plain(i?.price), half: true, hint: o.taxRegistered ? `Including ${o.taxName}` : null }, { k: 'unit', label: 'Sold by', v: i?.unit ?? 'each', half: true, req: true, ph: 'each, kg, bag' },
    !i?.moves.length && { k: 'cost', label: 'Cost each', type: 'money', v: plain(i?.lastCost), half: true, hint: o.taxRegistered ? `Without ${o.taxName}` : null }, !i && { k: 'open', label: 'In stock now', type: 'qty', half: true },
    { k: 'reorder', label: 'Warn me at', type: 'qty', v: i?.reorder ? Q(i.reorder) : '', half: true }, { k: 'lead', label: 'Days to deliver', type: 'number', v: i?.lead ?? 7, half: true }, { k: 'supplier', label: 'Usual supplier', type: 'select', options: pick('supplier'), v: i?.supplier, half: true }, { k: 'barcode', label: 'Barcode', v: i?.barcode, half: true },
    o.taxBp && { k: 'tax', label: `Charge ${o.taxName} (${o.taxBp / 100}%)`, type: 'check', v: i ? !!i.taxBp : o.taxRegistered }, { k: 'track', label: 'Count the stock', type: 'check', v: i?.track ?? true, hint: 'Turn off for services' }, i && { k: 'active', label: 'In use', type: 'check', v: i.active },
  ], { onSubmit: async (v) => {
    const n = id ?? newId(), open = v.open ? qty(v.open, 'In stock now') : 0, cost = v.cost ? cash(v.cost, 'Cost') : undefined;
    await rec('item.save', { id: n, name: v.name, price: v.price ? cash(v.price, 'Selling price') : 0, unit: v.unit, cost, reorder: qty(v.reorder, 'Warn me at'), lead: Math.max(0, Math.trunc(Number(v.lead)) || 0), supplier: v.supplier || null, barcode: v.barcode || null, category: i?.category ?? null, sku: i?.sku ?? null, taxBp: v.tax ? o.taxBp : 0, track: v.track, active: i ? v.active : true });
    if (open && v.track) await post('stock', { item: n, qty: open, cost: cost ?? 0, reason: 'opening', date: today() });
    toast(saved());
  } });
}
export function stockForm(id) {
  const i = S().items[id];
  form(`Adjust ${i.name}`, [{ k: 'reason', label: 'What happened?', type: 'select', req: true, options: [['count', 'I counted the shelf'], ['damage', 'Damaged, expired or lost'], ['own_use', 'Taken for my own use'], ['other', 'Found or other increase']], v: 'count' }, { k: 'qty', label: `Counted (${i.unit})`, type: 'qty', req: true }, { k: 'memo', label: 'Note' }], {
    submit: 'Record', intro: `The books say ${Q(i.qty)} ${i.unit}.`, after: (f) => f.elements.reason.addEventListener('change', () => { $('label[for=f-qty]').textContent = `${{ count: 'Counted', damage: 'How many lost', own_use: 'How many taken', other: 'How many added' }[f.elements.reason.value]} (${i.unit})`; }),
    onSubmit: async (v) => { const q = parseQty(v.qty); if (q == null || q < 0) throw say('Enter a number.'); const now = S().items[id].qty, change = v.reason === 'count' ? q - now : v.reason === 'other' ? q : -q; if (!change) { if (v.reason === 'count') return toast('It matches the books.'); throw say('Enter how many.'); } await post('stock', { item: id, qty: change, reason: v.reason, date: today(), memo: v.memo || null }); toast(saved()); },
  });
}

/* ---------- statements ---------- */
export async function importStatement(code) {
  const file = await choose('.csv,.txt,text/csv,text/plain'); if (!file) return;
  if (file.size > 5e6) throw say('That file is too large.');
  const { lines, skipped } = readStatement(await file.text(), cur());
  if (!lines.length) throw say('No transactions were found. Save the statement as a CSV file with a date and an amount column.');
  const inn = lines.filter((l) => l.amount > 0).reduce((t, l) => t + l.amount, 0), out = lines.filter((l) => l.amount < 0).reduce((t, l) => t - l.amount, 0), ds = lines.map((l) => l.date).sort();
  form(`Import into ${S().accounts[code].name}`, [], {
    submit: `Import ${lines.length} lines`, intro: html`From ${day(ds[0])} to ${day(ds.at(-1))}. Money in ${M(inn)}, money out ${M(out)}.${skipped ? ` ${skipped} ${skipped === 1 ? 'row was' : 'rows were'} left out because they have no date or amount.` : ''} Lines you already imported are not added twice.`,
    onSubmit: async () => { const before = Object.keys(S().stmt).length; let e; for (let i = 0; i < lines.length; i += 900) try { await rec('stmt.import', { acct: code, lines: lines.slice(i, i + 900) }); } catch (x) { if (x.code !== 'duplicate') throw x; e = x; } const n = Object.keys(S().stmt).length - before; if (!n && e) throw e; toast(`${n} new ${n === 1 ? 'line' : 'lines'} imported.`); },
  });
}
export const matchLine = (line, entries) => rec('recon.match', { line, entries });
export const unmatch = (line) => rec('recon.unmatch', { line });
/** A statement line with nothing in the books: record it with everything already filled in. */
export function addFromLine(id) {
  const l = S().stmt[id], d = { amount: Math.abs(l.amount), acct: l.acct, date: l.date, ref: l.ref, memo: l.desc }, who = best(parties(), l.desc, 0.4);
  const o = l.amount > 0 ? [['A customer paid', () => settle('receipt', { ...d, party: who?.id })], ['Other income', () => income(d)], ['Moved from another account', () => transfer('1000', l.acct)]] : [['Paid a supplier', () => settle('payment', { ...d, party: who?.id })], ['An expense or purchase', () => editor('purchase', { date: l.date, acct: l.acct, ref: l.ref, paid: d.amount, lines: [{ name: l.desc || 'Expense', qty: 1000, price: d.amount, taxBp: 0, acct: best([{ name: 'bank charge fee charges levy', c: '6500' }], l.desc, 0.2)?.c ?? '6900' }] })], ['Moved to another account', () => transfer(l.acct, l.acct === '1010' ? '1000' : '1010')]];
  const el = sheet('What was this?', html`<p>${l.desc || 'No description'}</p><p class="hero"><b>${MC(l.amount, 2)}</b></p><p>${day(l.date)}</p><ul class="list" style="margin-top:14px">${o.map((x, i) => html`<li><button class="item" data-o="${i}"><strong>${x[0]}</strong>${icon('go')}</button></li>`)}</ul>`);
  $$('[data-o]', el).forEach((b) => b.addEventListener('click', () => o[b.dataset.o][1]()));
}

/* ---------- scanning ---------- */
export const choose = (accept, camera) => new Promise((ok) => {
  const i = $(camera != null ? '#photo' : '#file'); if (camera == null) i.accept = accept; else if (camera) i.setAttribute('capture', 'environment'); else i.removeAttribute('capture');
  i.value = ''; i.onchange = () => ok(i.files[0] ?? null); i.oncancel = () => ok(null); i.click();
});
async function shrink(file) {
  let img; try { img = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { throw say('That picture could not be opened. Use a JPEG or PNG photo.'); }
  const k = Math.min(1, 1600 / Math.max(img.width, img.height)), c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
  return new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.82));
}
const b64 = (blob) => new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result.slice(r.result.indexOf(',') + 1)); r.readAsDataURL(blob); });
export const canRead = () => (app.books.mode === 'server' ? app.books.online && app.books.status.ai : !!app.ai?.images);
export async function scan(camera) {
  const file = await choose(null, camera); if (!file) return;
  const blob = await shrink(file), photo = `data:image/jpeg;base64,${await b64(blob)}`; let raw = null, id = null, why = null, off = false;
  const el = sheet('Reading the form', html`<img class="photo" src="${photo}" alt="Your photo"><p aria-live="polite">Reading what is on the paper. This can take up to a minute.</p>`, () => { off = true; });
  try {
    if (app.books.mode === 'server') {
      if (!app.books.online) why = 'You are offline, so fill it in from the photo.';
      else { const r = await app.api.post('scan', { data: photo.slice(photo.indexOf(',') + 1) }); raw = r.raw; id = r.scan; why = r.message; }
    } else if (app.ai?.images) raw = await app.ai.read(blob, scanPrompt(S(), today()), SCAN_SCHEMA);
    else why = 'Automatic reading needs the MobiFinAcc server. Fill it in from the photo.';
  } catch (e) { if (!e.code && !e.plain) throw e; why = e.message; }
  if (off || !el.open) return;
  review(raw, { photo, id, why });
}
function review(raw, { photo, id, why } = {}) {
  const d = raw && toDraft(S(), raw, today());
  if (d?.kind === 'sale' || d?.kind === 'purchase') return editor(d.kind, d, { photo, scan: id });
  if (d?.kind) return settle(d.kind, { ...d, photo });
  const note = [{ level: 'medium', text: why ?? d?.warnings[0]?.text ?? 'The form could not be read.' }];
  const el = sheet('What is this form?', html`${photo && html`<img class="photo" src="${photo}" alt="Your photo">`}${flags(note)}<ul class="list">${[['purchase', 'A bill or receipt from a supplier'], ['sale', 'A sale we made'], ['receipt', 'Money a customer paid us'], ['payment', 'Money we paid a supplier']].map(([k, n]) => html`<li><button class="item" data-k="${k}"><strong>${n}</strong>${icon('go')}</button></li>`)}</ul>`);
  $$('[data-k]', el).forEach((b) => b.addEventListener('click', () => (['sale', 'purchase'].includes(b.dataset.k) ? editor(b.dataset.k, {}, { photo, scan: id }) : settle(b.dataset.k, { photo }))));
}
/** Shows the checks on a made-up bill, for trying the flow without a camera. */
export function sampleScan() {
  const list = items().filter((i) => i.track && i.lastCost).slice(0, 2), sup = parties('supplier')[0], up = (v, k) => plain(mulDiv(v, k, 100));
  const lines = (list.length ? list : [{ name: 'Sugar 1 kg', lastCost: 250000 }]).map((i, n) => ({ description: i.name, quantity: String(n ? 24 : 40), unit_price: up(i.lastCost, n ? 135 : 118), amount: plain(mulDiv(i.lastCost, n ? 135 : 118, 100) * (n ? 24 : 40)) }));
  review({ kind: 'supplier_bill', party_name: sup?.name ?? 'Capital Wholesalers', party_phone: null, party_tax_id: null, document_number: 'CW-9124', date: today(), due_date: null, currency: null, lines, subtotal: null, tax: null, total: plain(lines.reduce((t, l) => t + parseMoney(l.amount, cur()), 0)), amount_paid: null, payment_method: 'credit', payment_reference: null, expense_type: 'stock', unclear: ['the signature at the bottom'] });
}
export { confirmBox, cashTotal, rec };
