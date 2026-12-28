import { METHODS, buildLine, buildRefundLines, checkPin, fmtQty, grossOf, hashPin, parseDecimal, sumLines } from './core.js';
import { openStore } from './store.js';
import { HttpApi, cleanServerUrl } from './api.js';
import { Pos } from './pos.js';
import { LocalApi, StandIn } from './standin.js';
import { sampleShop, sampleStaff } from './sample.js';
import qrcode from './vendor/qrcode.js';

const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const framed = self !== top;
const demo = framed || 'demo' in document.documentElement.dataset || new URLSearchParams(location.search).has('demo');
const COLORS = ['#ffd45c', '#ffb48c', '#96dfb0', '#9ccbff', '#d8c3ff', '#dfe5e1', '#ffc1d5', '#b9e6e8'];
const REASONS = ['Damaged', 'Wrong item', 'Customer changed their mind', 'Priced wrongly'];

let pos, store, standin, user = null, tab = 'sell', cat = '', wrong = 0, waitUntil = 0, sheetActions = {}, onClose = null;
let draft = { cart: [], customer_id: null, payments: [], collect: null };

// ---- formatting ----
const cur = () => pos.device?.business.currency || 'MWK';
const places = () => new Intl.NumberFormat('en', { style: 'currency', currency: cur() }).resolvedOptions().maximumFractionDigits;
const money = n => new Intl.NumberFormat(undefined, { style: 'currency', currency: cur(), currencyDisplay: 'narrowSymbol', trailingZeroDisplay: 'stripIfInteger' }).format(n / 10 ** places());
const plain = n => (n / 10 ** places()).toFixed(n % 10 ** places() ? places() : 0);
const amount = s => parseDecimal(s, places());
const time = t => new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const unit = p => p.unit === 'each' ? '' : ' ' + p.unit;
const colorOf = c => COLORS[categories().indexOf(c) % COLORS.length];
const active = () => [...pos.products.values()].filter(p => p.active).sort((a, b) => (a.category || 'Other').localeCompare(b.category || 'Other') || a.name.localeCompare(b.name));
const categories = () => [...new Set(active().map(p => p.category || 'Other'))];

// ---- basket ----
const lines = () => draft.cart.filter(c => pos.products.has(c.product_id)).map(c => buildLine({ ...pos.products.get(c.product_id), price: c.price }, c.qty, c.discount));
const totals = () => sumLines(lines());
const paid = () => draft.payments.reduce((s, p) => s + p.amount, 0);
const saveDraft = () => store.commit([['meta', { key: 'draft', value: draft }]]);
const clearDraft = () => { draft = { cart: [], customer_id: null, payments: [], collect: null }; return saveDraft(); };
/** Money already taken for this basket locks its contents until the sale is finished. */
const locked = () => draft.payments.length > 0 || !!draft.collect;
function setQty(id, qty, discount) {
  if (locked()) return toast('Finish or cancel the payment first');
  const p = pos.products.get(id), at = draft.cart.findIndex(c => c.product_id === id), old = draft.cart[at];
  if (qty <= 0) { if (at >= 0) draft.cart.splice(at, 1); }
  else {
    const price = old?.price ?? p.price, item = { product_id: id, qty, price, discount: Math.min(discount ?? old?.discount ?? 0, grossOf(qty, price)) };
    if (at >= 0) draft.cart[at] = item; else draft.cart.push(item);
    if (p.track_stock && qty > pos.stockOf(id)) toast(`The books show only ${fmtQty(Math.max(0, pos.stockOf(id)))}${unit(p)} of ${p.name}`);
  }
  saveDraft(); drawSell();
}
function addProduct(id) {
  const p = pos.products.get(id);
  if (p.unit !== 'each') return itemSheet(id);
  setQty(id, (draft.cart.find(c => c.product_id === id)?.qty || 0) + 1000);
}

// ---- shell ----
function toast(text) { const t = $('toast'); t.textContent = text; t.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('on'), 3500); }
function sheet(html, actions = {}, closed = null) {
  const d = $('sheet');
  sheetActions = actions; onClose = closed;
  d.innerHTML = html;
  if (!d.open) d.showModal();
  d.scrollTop = 0;
}
function closeSheet() { const d = $('sheet'); if (d.open) d.close(); }
$('sheet').addEventListener('close', () => { const f = onClose; sheetActions = {}; onClose = null; $('sheet').innerHTML = ''; f?.(); });
const heading = (t, sub = '') => `<div class="row between"><div class="grow"><h2>${esc(t)}</h2>${sub}</div><button type="button" class="link" data-do="close">Close</button></div>`;

/** The MRA number can arrive while the receipt is on the screen. */
function refreshSlip() {
  const box = $('slip'), ev = box && pos.events.find(e => e.id === box.dataset.id);
  if (ev && (ev.fiscal?.status || '') !== box.dataset.f) { box.dataset.f = ev.fiscal?.status || ''; box.innerHTML = slip(ev); }
}
function draw() {
  refreshSlip();
  if (!pos.device) return drawSetup();
  if (!pos.staff.length) return drawFirstManager();
  if (!user) return drawLock();
  const s = pos.sync, n = pos.pending.length;
  const label = s.state === 'error' ? 'Needs attention' : s.state === 'offline' ? (n ? `Offline, ${n} waiting` : 'Offline') : n ? `${n} waiting` : 'Synced';
  $('top').innerHTML = `<div class="shop"><b>${esc(pos.device.business.name)}</b><small>${esc(pos.device.name)}, ${esc(user.name)}</small></div>
    <button class="pill" data-tab="sync"><span class="dot ${s.state === 'error' ? 'err' : s.state === 'offline' ? 'off' : ''}"></span>${label}</button><button class="link" data-do="lock">Lock</button>`;
  $('tabs').innerHTML = [['sell', 'Sell'], ['sales', 'Sales'], ['shift', 'Drawer'], ['sync', 'Sync']]
    .map(([k, t]) => `<button data-tab="${k}" ${tab === k ? 'aria-current="page"' : ''}>${t}</button>`).join('');
  ({ sell: drawSell, sales: drawSales, shift: drawShift, sync: drawSync })[tab]();
}

function drawSell() {
  if (tab !== 'sell' || !user) return;
  if (!pos.shift) { $('main').innerHTML = `<div class="page"><h1>Open the drawer to start selling</h1><p class="soft">Count the cash that is in the drawer now.</p><button class="go" data-do="openShift">Open the drawer</button></div>`; return; }
  if (!$('q')) {
    $('main').innerHTML = `<div class="sell"><div class="find"><div class="row"><input id="q" type="search" placeholder="Search or scan a barcode" aria-label="Search or scan a barcode" autocomplete="off" enterkeyhint="done">
      ${canScan() ? '<button class="btn" data-do="scan">Scan</button>' : ''}</div><div class="cats" id="cats"></div></div><div class="keys" id="keys"></div><div class="basket" id="basket"></div><button class="bar" id="bar" data-do="basket"></button></div>`;
    $('q').addEventListener('input', drawKeys);
    // Bluetooth and USB scanners type the code and press Enter.
    $('q').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); if (e.target.value.trim()) useCode(e.target.value.trim()); } });
  }
  $('cats').innerHTML = ['', ...categories()].map(c => `<button data-cat="${esc(c)}" aria-pressed="${cat === c}">${esc(c || 'All')}</button>`).join('');
  drawKeys();
  const t = totals(), n = draft.cart.length;
  $('bar').hidden = !n;
  $('bar').innerHTML = `<span class="fig num">${money(t.total)}</span><b>${n} ${n === 1 ? 'item' : 'items'}, view basket</b>`;
  $('basket').innerHTML = `<div class="head"><h2>Basket</h2></div><div class="items">${basketItems()}</div>${totalBlock()}`;
  if ($('sheetBasket')) { if (n) $('sheetBasket').innerHTML = basketItems() + totalBlock(); else closeSheet(); }
}
function drawKeys() {
  const q = $('q').value.trim().toLowerCase();
  const found = active().filter(p => (!cat || p.category === cat || q) && (!q || p.name.toLowerCase().includes(q) || p.barcode === q || p.sku?.toLowerCase() === q));
  const top = $('keys').scrollTop;
  $('keys').innerHTML = found.slice(0, 200).map(p => {
    const stock = pos.stockOf(p.id), inCart = draft.cart.find(c => c.product_id === p.id)?.qty;
    return `<button class="key" style="--c:${colorOf(p.category || 'Other')}" data-add="${esc(p.id)}"><b>${esc(p.name)}</b><span><span class="fig num">${money(p.price)}</span>${p.track_stock
      ? `<small class="${stock <= 5000 ? 'low' : ''}">${stock > 0 ? fmtQty(stock) + (unit(p) || ' left') : 'None left'}</small>` : ''}</span>${inCart ? `<i>${fmtQty(inCart)}</i>` : ''}</button>`;
  }).join('') || `<p class="none soft">${active().length ? 'Nothing matches that search.' : 'No products yet. Add them in EKBN MobiFinAcc App, then sync.'}</p>`;
  $('keys').scrollTop = top;
}
const basketItems = () => draft.cart.length ? lines().map(l => {
  const p = pos.products.get(l.product_id), stepQ = p.unit === 'each' ? 1000 : 100;
  return `<div class="item"><button data-item="${esc(p.id)}">${esc(l.name)}<br><small>${money(l.unit_price)}${p.unit === 'each' ? ' each' : ' per ' + esc(p.unit)}${l.discount ? `, ${money(l.discount)} off` : ''}</small></button><b class="num">${money(l.total)}</b>
    <div class="step"><div><button data-step="${-stepQ}" data-id="${esc(p.id)}" aria-label="Less ${esc(l.name)}">−</button><output>${fmtQty(l.qty)}${esc(unit(p))}</output><button data-step="${stepQ}" data-id="${esc(p.id)}" aria-label="More ${esc(l.name)}">+</button></div><button class="link" data-step="${-l.qty}" data-id="${esc(p.id)}">Remove</button></div></div>`;
}).join('') : '<p class="soft">Tap a product to add it.</p>';
function totalBlock() {
  const t = totals(), c = pos.customers.get(draft.customer_id);
  return `<div class="total"><div class="row between"><span>${t.tax ? `Includes ${money(t.tax)} VAT` : 'No VAT on this basket'}</span>${c ? `<span>${esc(c.name)}</span>` : ''}</div><div class="fig num">${money(t.total)}</div>
    <button data-do="pay" ${draft.cart.length ? '' : 'disabled'}>${locked() ? 'Continue payment' : 'Take payment'}</button></div>`;
}
function itemSheet(id) {
  const p = pos.products.get(id), c = draft.cart.find(x => x.product_id === id);
  sheet(`<form data-form="item">${heading(p.name, `<p class="soft">${money(c?.price ?? p.price)}${p.unit === 'each' ? ' each' : ' per ' + esc(p.unit)}</p>`)}
    <label>${p.unit === 'each' ? 'Quantity' : 'Weight in ' + esc(p.unit)}<input id="iq" inputmode="decimal" autocomplete="off" required value="${c ? fmtQty(c.qty) : p.unit === 'each' ? 1 : ''}"></label>
    <label>Discount on this line<input id="id" inputmode="decimal" autocomplete="off" placeholder="0" value="${c?.discount ? plain(c.discount) : ''}"><small>A manager must approve discounts.</small></label>
    <p class="bad" id="err" role="alert"></p><button class="go">${c ? 'Update basket' : 'Add to basket'}</button></form>`, {
    item() {
      const qty = parseDecimal($('iq').value, 3), off = $('id').value.trim() ? amount($('id').value) : 0;
      if (!qty) throw new Error('Enter a quantity, such as 1.5');
      if (p.unit === 'each' && qty % 1000) throw new Error('This item is sold whole');
      if (off === null || off > grossOf(qty, c?.price ?? p.price)) throw new Error('Check the discount');
      const apply = () => { closeSheet(); setQty(id, qty, off); };
      return off > (c?.discount || 0) ? asManager('approve this discount', apply) : apply();
    } });
}
function useCode(code) {
  const p = active().find(x => x.barcode === code || x.sku === code);
  if (p) { $('q').value = ''; addProduct(p.id); if (p.unit === 'each') toast(p.name + ' added'); drawKeys(); return true; }
  const only = $('keys').querySelectorAll('.key');
  if (only.length === 1) { $('q').value = ''; addProduct(only[0].dataset.add); return true; }
  toast('No product has that code');
  return false;
}
const canScan = () => !framed && 'BarcodeDetector' in self && !!navigator.mediaDevices?.getUserMedia;
async function scan() {
  let stream, live = true;
  sheet(`<div class="in">${heading('Scan a barcode')}<video id="cam" playsinline muted></video><p class="soft">Hold the barcode inside the picture.</p></div>`, {}, () => { live = false; stream?.getTracks().forEach(t => t.stop()); });
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    if (!live) return stream.getTracks().forEach(t => t.stop());
    const v = $('cam'), det = new BarcodeDetector();
    v.srcObject = stream; await v.play();
    while (live) {
      const [hit] = await det.detect(v).catch(() => []);
      if (hit && live) { navigator.vibrate?.(60); closeSheet(); useCode(hit.rawValue); return; }
      await new Promise(r => setTimeout(r, 150));
    }
  } catch { closeSheet(); toast('The camera is not available. Type the code instead.'); }
}

// ---- payment ----
let payWith = 'cash';
function paySheet() {
  if (draft.collect) return waitSheet();
  const t = totals().total, left = t - paid(), b = pos.device.business, c = pos.customers.get(draft.customer_id);
  if (left === 0 && (t === 0 || draft.payments.length)) return finishSale();
  const live = payWith === 'mobile_money' && b.collections && pos.sync.state !== 'offline';
  const step = 10 ** (String(Math.ceil(left / 10 ** places())).length - 1) * 10 ** places();
  const notes = [...new Set([left, ...[step / 2, step, step * 5].map(s => Math.ceil(left / s) * s)])].slice(0, 4);
  sheet(`<form data-form="pay">${heading('Take payment')}
    <div class="due"><span>${paid() ? 'Still to pay' : 'To pay'}</span><span class="fig num">${money(left)}</span></div>
    ${draft.payments.map((p, i) => `<div class="row between"><span>${esc(METHODS[p.method])}${p.provider ? ', ' + esc(p.provider) : ''}</span><span class="num">${money(p.amount)} ${p.collection_id ? '' : `<button type="button" class="link" data-unpay="${i}">Undo</button>`}</span></div>`).join('')}
    <div class="pick" role="group" aria-label="Payment method">${Object.entries(METHODS).map(([k, v]) => `<button type="button" data-method="${k}" aria-pressed="${payWith === k}">${v}</button>`).join('')}</div>
    <label>${payWith === 'cash' ? 'Cash received' : 'Amount'}<input id="pa" inputmode="decimal" autocomplete="off" value="${payWith === 'cash' ? '' : plain(left)}" placeholder="${plain(left)}"></label>
    ${payWith === 'cash' ? `<div class="quick">${notes.map(n => `<button type="button" class="btn num" data-note="${n}">${n === left ? 'Exact' : money(n)}</button>`).join('')}</div><p id="change" class="fig" aria-live="polite"></p>` : ''}
    ${payWith === 'mobile_money' ? `${live ? `<p>The customer scans a code with MobiPeya and pays by ${esc((b.mobile_money_providers || []).join(' or '))}.${b.collections === 'simulated' ? ' <b>Simulated for now. No money moves.</b>' : ''}</p>
        <button type="button" class="link" data-do="typed">Customer already paid? Enter the reference</button>` : `<label>Network<select id="pp">${(b.mobile_money_providers || []).map(x => `<option>${esc(x)}</option>`).join('')}</select></label><label>Payment reference<input id="pr" autocomplete="off"></label><small>${b.collections ? 'No network, so type the reference from the customer’s message. ' : ''}It stays unverified until the books match it.</small>`}` : ''}
    ${payWith === 'eft' ? `<label>Bank<select id="pp">${(b.banks || []).map(x => `<option>${esc(x)}</option>`).join('')}</select></label><label>Payment reference<input id="pr" autocomplete="off"></label><small>It stays unverified until it is matched to the bank statement.</small>` : ''}
    ${payWith === 'card' ? `<label>Slip number from the card machine<input id="pr" autocomplete="off"></label>` : ''}
    ${payWith === 'account' ? `<label>Customer<select id="pc"><option value="">Choose a customer</option>${[...pos.customers.values()].filter(x => x.active).map(x => `<option value="${esc(x.id)}" ${x.id === c?.id ? 'selected' : ''}>${esc(x.name)}, ${pos.creditLeft(x.id) === Infinity ? 'no limit' : 'can take ' + esc(money(pos.creditLeft(x.id)))}</option>`).join('')}</select></label>` : ''}
    <p class="bad" id="err" role="alert"></p><button class="go">${live ? 'Show payment code' : 'Confirm payment'}</button></form>`, {
    typed() { const s = pos.sync.state; pos.sync.state = 'offline'; paySheet(); pos.sync.state = s; },
    pay: async () => {
      let n = $('pa').value.trim() ? amount($('pa').value) : left;
      if (n === null || n <= 0) throw new Error('Enter an amount');
      let change = 0;
      if (payWith === 'cash' && n > left) { change = n - left; n = left; }
      if (n > left) throw new Error('That is more than what is left to pay');
      const p = { method: payWith, amount: n, provider: $('pp')?.value || null, reference: $('pr')?.value.trim() || null };
      if (change) p.change = change;
      if (live) { draft.collect = { id: crypto.randomUUID(), method: payWith, amount: n, sent: false }; await saveDraft(); return waitSheet(); }
      if (payWith !== 'cash' && payWith !== 'account' && !p.reference) throw new Error('Enter the reference');
      if (payWith === 'account') {
        const who = pos.customers.get($('pc').value);
        if (!who) throw new Error('Choose a customer');
        if (draft.payments.some(x => x.method === 'account')) throw new Error('One account payment per sale');
        if (n > pos.creditLeft(who.id)) throw new Error(`${who.name} would go over their credit limit`);
        draft.customer_id = who.id;
      }
      draft.payments.push(p); await saveDraft(); drawSell(); paySheet();
    } });
  $('pa').addEventListener('input', () => { const n = amount($('pa').value); if ($('change')) $('change').textContent = n > left ? 'Change ' + money(n - left) : ''; });
}
async function waitSheet() {
  const c = draft.collect;
  let open = true, note = '';
  const show = () => sheet(`<div class="in">${heading('Waiting for the customer')}<div class="due"><span class="fig num">${money(c.amount)}</span><span class="spin"></span></div>
    <div id="code"></div><p class="warn" id="note" role="status">${esc(note)}</p><button class="btn" data-do="stop">Stop waiting</button></div>`, {
    stop() {
      sheet(`<div class="in">${heading('Stop waiting?')}<p>If the customer approves later, the money still arrives and the owner must match it by hand. Check with the customer first.</p><button class="go" data-do="back">Keep waiting</button><button class="line" data-do="drop">Stop and choose another way</button></div>`,
        { back: () => waitSheet(), drop: async () => { draft.collect = null; await saveDraft(); paySheet(); } });
    } }, () => { open = false; });
  show();
  const mine = () => open && draft.collect?.id === c.id && $('note');
  for (let i = 0; mine(); i++) {
    try {
      const r = c.sent ? await pos.api().collection(c.id) : await pos.api().collect({ id: c.id, method: c.method, provider: null, phone: null, amount: c.amount });
      if (!c.sent) { c.sent = true; await saveDraft(); }
      if (draft.collect?.id !== c.id) return;
      if (r.status === 'confirmed') {
        draft.payments.push({ method: c.method, provider: r.provider || null, amount: c.amount, reference: r.reference, collection_id: c.id });
        draft.collect = null; await saveDraft(); drawSell();
        return open ? paySheet() : toast('The mobile money payment arrived. Finish the sale.');
      }
      if (r.status === 'failed') { draft.collect = null; await saveDraft(); if (open) { paySheet(); $('err') && ($('err').textContent = r.message || 'The payment did not go through'); } return; }
      if (mine()) { $('note').textContent = ''; showCode(r); }
    } catch (e) {
      if (!mine()) return;
      if (e.status >= 400 && e.status < 500 && e.status !== 429) { draft.collect = null; await saveDraft(); paySheet(); $('err').textContent = e.message; return; }
      $('note').textContent = 'No network just now. Still trying, and the customer will not be charged twice.';
    }
    await new Promise(r => setTimeout(r, Math.min(8000, 2000 + i * 300)));
  }
}
function showCode(r) {
  const box = $('code');
  if (box.dataset.for === (r.qr_text || '')) return;
  box.dataset.for = r.qr_text || '';
  let url = null;
  try { if (new URL(r.pay_url).protocol === 'https:') url = r.pay_url; } catch { /* no link */ }
  if (r.qr_text) {
    const q = qrcode(0, 'M'); q.addData(r.qr_text); q.make();
    box.innerHTML = `<div class="qr">${q.createSvgTag({ cellSize: 4, margin: 16, scalable: true })}</div><p>Ask the customer to scan this with MobiPeya.</p>`;
  } else box.innerHTML = '<p>Ask the customer to approve the payment in MobiPeya.</p>';
  if (url) {
    const b = document.createElement('button');
    b.className = 'btn'; b.textContent = !framed && navigator.share ? 'Send the link instead' : 'Copy the link instead';
    b.onclick = () => !framed && navigator.share ? navigator.share({ url }).catch(() => {}) : navigator.clipboard.writeText(url).then(() => toast('Link copied'), () => toast(url));
    box.append(b);
  }
}
let finishing = false;
async function finishSale() {
  if (finishing) return;
  finishing = true;
  try {
    const change = draft.payments.reduce((s, p) => s + (p.change || 0), 0);
    const ev = await pos.sell({ cashier: user.name, customer_id: draft.customer_id, cart: draft.cart, payments: draft.payments.length ? draft.payments : [{ method: 'cash', amount: 0 }] });
    payWith = 'cash'; polls = 0;
    await clearDraft(); drawSell();
    slipSheet(ev, change);
    schedule(300);
  } catch (e) { closeSheet(); toast(e.message); } finally { finishing = false; }
}

// ---- receipts, sales, refunds ----
function slipText(ev) {
  const p = ev.payload, b = pos.device.business;
  return [b.name, b.tax_id ? 'TPIN ' + b.tax_id : null, `${p.sale_no || 'Refund ' + p.refund_no}, ${time(ev.occurred_at)}`, `Served by ${p.cashier}`, '',
    ...p.lines.map(l => `${l.name}  ${fmtQty(l.qty)} x ${money(l.unit_price)}${l.discount ? ` less ${money(l.discount)}` : ''} = ${money(l.total)}`), '',
    `${ev.type === 'sale.refunded' ? 'Refunded' : 'Total'} ${money(p.total)}`, `VAT included ${money(p.tax)}`,
    ...p.payments.map(x => `${METHODS[x.method]}${x.provider ? ' ' + x.provider : ''} ${money(x.amount)}${x.reference ? ' ref ' + x.reference : ''}`), '', ...fiscalText(ev)].filter(x => x !== null).join('\n');
}
const httpsUrl = u => { try { return new URL(u).protocol === 'https:' ? u : null; } catch { return null; } };
/** The words under a receipt. It is called fiscal only when the MRA itself has numbered it. */
function fiscalText(ev) {
  const f = ev.fiscal;
  // The mode comes with each number: a practice number stays a practice number after the shop goes live.
  if (f?.status === 'issued') return f.mode === 'live' ? ['MRA fiscal receipt ' + f.invoice_number, httpsUrl(f.verify_url)].filter(Boolean)
    : [`${f.mode === 'sandbox' ? 'MRA test' : 'Simulated MRA'} number ${f.invoice_number}`, 'Not a fiscal receipt.'];
  if (f?.status === 'failed') return ['Not a fiscal receipt. The MRA did not accept it: ' + (f.message || 'no reason given')];
  if (f?.status === 'manual' || f?.status === 'not_required') return ['Not a fiscal receipt.', f.message].filter(Boolean);
  if (!pos.device.business.fiscal) return ['Shop receipt. Not an MRA fiscal receipt.'];
  return ['Not a fiscal receipt yet. The MRA number is pending.'];
}
function fiscalBlock(ev) {
  const f = ev.fiscal, url = f?.status === 'issued' && httpsUrl(f.verify_url);
  let code = '';
  if (url) { const q = qrcode(0, 'M'); q.addData(url); q.make(); code = `<div class="qr small">${q.createSvgTag({ cellSize: 4, margin: 8, scalable: true })}</div>`; }
  return `${code}<small>${fiscalText(ev).filter(t => t !== url).map(esc).join('<br>')}</small>`;
}
function slip(ev) {
  const p = ev.payload, b = pos.device.business;
  return `<div class="slip"><div><h3>${esc(b.name)}</h3>${(b.address || []).map(a => `<small>${esc(a)}</small><br>`).join('')}<small>${b.tax_id ? 'TPIN ' + esc(b.tax_id) + ', ' : ''}${esc(p.sale_no || p.refund_no)}, ${esc(time(ev.occurred_at))}, served by ${esc(p.cashier)}</small></div><hr>
    ${p.lines.map(l => `<div class="l"><span>${esc(l.name)}<br><small>${fmtQty(l.qty)} × ${money(l.unit_price)}${l.discount ? `, ${money(l.discount)} off` : ''}</small></span><span class="num">${money(l.total)}</span></div>`).join('')}<hr>
    <div class="l"><b>${ev.type === 'sale.refunded' ? 'Refunded' : 'Total'}</b><b class="num">${money(p.total)}</b></div><div class="l"><small>VAT included</small><small class="num">${money(p.tax)}</small></div>
    ${p.payments.map(x => `<div class="l"><small>${METHODS[x.method]}${x.provider ? ', ' + esc(x.provider) : ''}${x.reference ? ', ref ' + esc(x.reference) : ''}${x.status === 'unverified' ? ', not verified yet' : ''}</small><small class="num">${money(x.amount)}</small></div>`).join('')}
    <hr>${fiscalBlock(ev)}</div>`;
}
function slipSheet(ev, change = null) {
  const now = () => pos.events.find(e => e.id === ev.id) || ev;
  const sale = ev.type === 'sale.completed', refunded = sale ? pos.refundsOf(ev.id).reduce((s, r) => s + r.total, 0) : 0;
  sheet(`<div class="in">${heading(change === null ? (sale ? 'Sale' : 'Refund') : 'Sale complete')}
    ${change ? `<div class="due"><span>Give change</span><span class="fig num">${money(change)}</span></div>` : ''}${refunded ? `<p class="warn">${money(refunded)} of this sale has been refunded.</p>` : ''}${ev.status === 'rejected' ? `<p class="bad">The books refused this: ${esc(ev.code)}</p>` : ''}
    <div id="slip" data-id="${ev.id}" data-f="${ev.fiscal?.status || ''}">${slip(ev)}</div><div class="row">${!framed && navigator.share ? '<button class="btn grow" data-do="share">Share</button>' : ''}<button class="btn grow" data-do="copy">Copy receipt</button>${framed ? '' : '<button class="btn grow" data-do="print">Print</button>'}</div>
    ${sale && change === null && refunded < ev.payload.total ? '<button class="line" data-do="refund">Refund items</button>' : ''}<button class="go" data-do="close">${change === null ? 'Done' : 'Next customer'}</button></div>`, {
    share: () => navigator.share({ text: slipText(now()) }).catch(() => {}), print: () => print(),
    copy: () => navigator.clipboard.writeText(slipText(now())).then(() => toast('Receipt copied'), () => toast('Copying is not allowed here')),
    refund: () => pos.shift ? asManager('refund a sale', m => refundSheet(ev, m)) : toast('Open the drawer first') });
}
function refundSheet(ev, manager) {
  const p = ev.payload, before = pos.refundsOf(ev.id), left = l => l.qty - before.flatMap(r => r.lines).filter(x => x.product_id === l.product_id).reduce((s, x) => s + x.qty, 0);
  const ways = Object.keys(METHODS).filter(m => m !== 'account' || p.customer_id);
  sheet(`<form data-form="refund">${heading('Refund ' + p.sale_no)}
    ${p.lines.map((l, i) => left(l) ? `<label>${esc(l.name)}<input id="r${i}" inputmode="decimal" autocomplete="off" placeholder="0"><small>Up to ${fmtQty(left(l))}</small></label>` : '').join('')}
    <label>Reason<select id="rr">${REASONS.map(r => `<option>${r}</option>`).join('')}</select></label><label>Give it back by<select id="rm">${ways.map(m => `<option value="${m}" ${m === p.payments[0].method ? 'selected' : ''}>${METHODS[m]}</option>`).join('')}</select></label>
    <label>Reference, if not cash<input id="rf" autocomplete="off"></label><label class="check"><input id="rs" type="checkbox" checked>Put the items back into stock</label>
    <p class="fig" id="rt" aria-live="polite"></p><p class="bad" id="err" role="alert"></p><button class="go">Refund</button></form>`, {
    refund: async () => {
      const method = $('rm').value, reference = $('rf').value.trim() || null;
      if (method !== 'cash' && method !== 'account' && !reference) throw new Error('Enter the reference of the money you sent back');
      const r = await pos.refund({ sale_id: ev.id, asked: asked(), method, reference, reason: $('rr').value, restock: $('rs').checked, cashier: manager.name });
      slipSheet(r); schedule(300);
    } });
  const asked = () => Object.fromEntries(p.lines.map((l, i) => { const t = $('r' + i)?.value.trim(), q = t ? parseDecimal(t, 3) : 0; if (q === null) throw new Error('Check the quantity of ' + l.name); return [l.product_id, q]; }));
  $('sheet').firstElementChild.addEventListener('input', () => { try { $('rt').textContent = 'Refund ' + money(sumLines(buildRefundLines(p, pos.refundsOf(ev.id), asked())).total); } catch { $('rt').textContent = ''; } });
}
function drawSales() {
  const day = new Date().toDateString(), all = pos.events.filter(e => e.type.startsWith('sale.')), today = all.filter(e => new Date(e.occurred_at).toDateString() === day);
  const sum = today.reduce((s, e) => s + (e.type === 'sale.completed' ? 1 : -1) * e.payload.total, 0), n = today.filter(e => e.type === 'sale.completed').length;
  $('main').innerHTML = `<div class="page"><div class="big"><span>Sold today on this till, after refunds</span><span class="fig num">${money(sum)}</span><span>${n} ${n === 1 ? 'sale' : 'sales'}</span></div>
    <div class="list">${all.slice(-200).reverse().map(e => `<button data-sale="${e.id}"><span><b>${esc(e.payload.sale_no || e.payload.refund_no)}</b><small>${esc(time(e.occurred_at))}, ${esc(e.payload.cashier)}</small></span>
      <span class="r"><b class="num">${e.type === 'sale.refunded' ? '−' : ''}${money(e.payload.total)}</b><small class="${e.status === 'rejected' ? 'bad' : e.status === 'pending' ? 'warn' : ''}">${{ pending: 'Waiting to sync', synced: 'In the books', rejected: 'Refused by the books' }[e.status]}</small></span></button>`).join('') || '<p class="soft">No sales yet.</p>'}</div></div>`;
}

// ---- drawer ----
function drawShift() {
  const s = pos.shift;
  if (!s) { $('main').innerHTML = `<div class="page"><h1>The drawer is closed</h1><button class="go" data-do="openShift">Open the drawer</button>${staffBlock()}</div>`; return; }
  const rows = [['Opening cash', s.float], ['Cash sales, less refunds', s.by.cash || 0], ['Cash put in', s.in], ['Cash taken out', s.out ? -s.out : 0]];
  $('main').innerHTML = `<div class="page"><div class="big"><span>Cash that should be in the drawer</span><span class="fig num">${money(s.expected)}</span><span>Opened by ${esc(s.cashier)}, ${esc(time(s.opened_at))}</span></div>
    <div class="list">${rows.map(([k, v]) => `<div><span>${k}</span><b class="num">${money(v)}</b></div>`).join('')}</div>
    <div class="row"><button class="btn grow" data-do="cashIn">Put cash in</button><button class="btn grow" data-do="cashOut">Take cash out</button></div>
    ${Object.keys(s.by).some(k => k !== 'cash') ? `<div><h3>Other payments</h3><div class="list">${Object.entries(s.by).filter(([k]) => k !== 'cash').map(([k, v]) => `<div><span>${METHODS[k]}</span><b class="num">${money(v)}</b></div>`).join('')}</div></div>` : ''}
    <button class="go" data-do="closeShift">Count and close the drawer</button>${staffBlock()}</div>`;
}
const staffBlock = () => `<div><h3>People on this till</h3><div class="list">${pos.staff.map(p => `<div><b>${esc(p.name)}</b><span class="soft">${p.role === 'manager' ? 'Manager' : 'Cashier'}</span></div>`).join('')}</div><button class="link" data-do="addStaff">Add a person</button></div>`;
function moneySheet(title, label, extra, button, fn) {
  sheet(`<form data-form="money">${heading(title)}<label>${label}<input id="ma" inputmode="decimal" autocomplete="off" required></label>${extra}<p class="bad" id="err" role="alert"></p><button class="go">${button}</button></form>`,
    { money: async () => { const n = amount($('ma').value); if (n === null) throw new Error('Enter an amount'); await fn(n); schedule(300); } });
}
const why = '<label>What for<input id="mr" autocomplete="off" required maxlength="80"></label>';

function drawSync() {
  const s = pos.sync, n = pos.pending.length, st = standin?.s;
  const msg = { chain_broken: 'The sales record on this phone was changed outside MobiPOS. Nothing more will be sent until the owner checks it.', device_revoked: 'The owner disconnected this till. Pair it again to send the waiting sales.', unauthorized: 'This till is no longer known. Pair it again to send the waiting sales.' }[s.code] || s.error;
  $('main').innerHTML = `<div class="page"><div class="big"><span>${n ? 'Waiting to be sent' : 'Everything is in the books'}</span><span class="fig">${n} ${n === 1 ? 'record' : 'records'}</span><span>${s.at ? 'Last synced ' + esc(time(s.at)) : 'Not synced yet'}</span></div>
    ${s.state === 'offline' ? `<p class="warn">${esc(s.error)}${/[.]$/.test(s.error) ? '' : '.'} Keep selling. Sales are saved on this phone and sent when the connection works again.</p>` : ''}${s.state === 'error' ? `<p class="bad">${esc(msg)}</p>` : ''}
    ${store.persistent ? '' : '<p class="bad">This browser is not saving data. Sales will be lost when the page closes.</p>'}
    ${demo ? `<label class="check"><input type="checkbox" id="net" ${LocalApi.online ? 'checked' : ''}>Mobile network is on<small>Switch it off, sell something, then switch it on.</small></label>` : ''}
    <div class="row"><button class="go grow" data-do="sync" ${s.state === 'busy' ? 'disabled' : ''}>${s.state === 'busy' ? 'Syncing…' : 'Sync now'}</button>${demo ? '<button class="line" data-do="resetDemo">Start the sample again</button>' : '<button class="line" data-do="repair">Pair again</button>'}</div>
    ${pos.unfiscal.length ? `<p>${pos.unfiscal.length} ${pos.unfiscal.length === 1 ? 'receipt is' : 'receipts are'} waiting for an MRA number.</p>` : ''}
    ${pos.rejected.length ? `<div><h3 class="bad">Refused by the books</h3><div class="list">${pos.rejected.map(e => `<div><span><b>${esc(e.payload.sale_no || e.payload.refund_no || e.type)}</b><small>${esc(e.code)}</small></span></div>`).join('')}</div></div>` : ''}
    ${st ? `<div><h3>What the accounting app received</h3><p class="soft">A stand-in for EKBN MobiFinAcc App, with invented data.</p>${st.journal.slice(-12).reverse().map(j => `<div class="j"><b>${esc(j.ref)}</b>${j.lines.map(([a, d, c]) => `<div class="${c ? 'c' : ''}"><span>${c ? 'Credit' : 'Debit'} ${esc(a)}</span><span class="num">${money(d || c)}</span></div>`).join('')}</div>`).join('') || '<p>Nothing yet.</p>'}</div>` : ''}</div>`;
  $('net')?.addEventListener('change', e => { LocalApi.online = e.target.checked; fails = 0; runSync(); });
}

// ---- people ----
function pinForm(title, hint, people, ok) {
  return { html: `<form data-form="pin">${title}<label>Name<select id="pn">${people.map(p => `<option>${esc(p.name)}</option>`).join('')}</select></label><label>PIN<input id="pin" type="password" inputmode="numeric" autocomplete="off" maxlength="6" required></label>${demo ? `<small>${hint}</small>` : ''}<p class="bad" id="err" role="alert"></p><button class="go">Continue</button></form>`,
    async pin() {
      if (Date.now() < waitUntil) throw new Error(`Too many tries. Wait ${Math.ceil((waitUntil - Date.now()) / 1000)} seconds.`);
      const p = people.find(x => x.name === $('pn').value);
      if (!await checkPin($('pin').value, p.pin)) { if (++wrong % 5 === 0) waitUntil = Date.now() + 30000 * (wrong / 5); $('pin').value = ''; throw new Error('That PIN is not right'); }
      wrong = 0; ok(p);
    } };
}
function asManager(what, fn) {
  if (user.role === 'manager') return fn(user);
  const f = pinForm(heading('Manager needed', `<p class="soft">To ${what}</p>`), 'Sample manager: Grace, PIN 2222', pos.staff.filter(p => p.role === 'manager'), fn);
  sheet(f.html, { pin: f.pin });
}
let pageForm = {};
function drawLock() {
  $('top').innerHTML = $('tabs').innerHTML = '';
  if (pageForm.name === 'lock' && $('pin')) return;
  const f = pinForm(`<h1>${esc(pos.device.business.name)}</h1><p class="soft">${esc(pos.device.name)}</p>`, 'Sample cashier: Chikondi, PIN 1111. Sample manager: Grace, PIN 2222.', pos.staff, p => { user = p; pageForm = {}; draw(); });
  pageForm = { name: 'lock', pin: f.pin };
  $('main').innerHTML = f.html.replace('<form', '<form class="page"');
}
function drawFirstManager() {
  $('top').innerHTML = $('tabs').innerHTML = '';
  if (pageForm.name === 'first') return;
  pageForm = { name: 'first', person: async () => { await savePerson('manager'); user = pos.staff[0]; pageForm = {}; draw(); } };
  $('main').innerHTML = `<form class="page" data-form="person"><h1>Add the first manager</h1><p class="soft">Managers approve refunds and discounts and add cashiers.</p>${personFields}<button class="go">Continue</button></form>`;
}
const personFields = '<label>Name<input id="nn" autocomplete="off" required maxlength="40"></label><label>PIN, 4 to 6 digits<input id="np" type="password" inputmode="numeric" autocomplete="off" pattern="\\d{4,6}" maxlength="6" required></label><p class="bad" id="err" role="alert"></p>';
async function savePerson(role) {
  const name = $('nn').value.trim();
  if (!name || pos.staff.some(p => p.name.toLowerCase() === name.toLowerCase())) throw new Error('Use a name that is not taken');
  await pos.setStaff([...pos.staff, { name, role, pin: await hashPin($('np').value) }]);
}
const pairFields = (server = '', name = '') => `<label>Accounting app address<input id="ps" inputmode="url" autocomplete="url" required placeholder="books.example.com" value="${esc(server)}"></label>
  <label>Pairing code<input id="pcode" autocomplete="one-time-code" autocapitalize="characters" required maxlength="12"><small>In EKBN MobiFinAcc App, the owner makes a code for each till.</small></label><label>Name of this till<input id="pname" required maxlength="24" value="${esc(name || 'Till 1')}"></label><p class="bad" id="err" role="alert"></p>`;
const doPair = () => pos.pair(cleanServerUrl($('ps').value), $('pcode').value, $('pname').value.trim());
function drawSetup() {
  $('top').innerHTML = $('tabs').innerHTML = '';
  if (pageForm.name === 'setup') return;
  pageForm = { name: 'setup', pair: async () => { await doPair(); navigator.storage?.persist?.(); } };
  $('main').innerHTML = `<form class="page" data-form="pair"><h1>Connect MobiPOS to your books</h1>${pairFields(/^https?:/.test(location.origin) ? location.origin : '')}<button class="go">Connect</button><a class="link" href="?demo">Try the sample shop first</a></form>`;
}

// ---- actions ----
const actions = {
  close: closeSheet, scan, pay: paySheet, basket: () => sheet(`<div class="in">${heading('Basket')}<div id="sheetBasket"></div></div>`) || drawSell(), sync: () => { fails = 0; runSync(); },
  lock() { user = null; pageForm = {}; closeSheet(); draw(); },
  openShift: () => moneySheet('Open the drawer', 'Cash in the drawer now', '', 'Open', async n => { await pos.openShift(user.name, n); closeSheet(); }),
  cashIn: () => moneySheet('Put cash in', 'Amount', why, 'Put in', async n => { await pos.moveCash(user.name, 'in', n, $('mr').value.trim()); closeSheet(); }),
  cashOut: () => asManager('take cash out', m => moneySheet('Take cash out', 'Amount', why, 'Take out', async n => { await pos.moveCash(m.name, 'out', n, $('mr').value.trim()); closeSheet(); })),
  closeShift() {
    if (locked()) return toast('Finish the open payment first');
    moneySheet('Count the drawer', 'Cash you counted', '<small>Count first. The difference shows after you confirm.</small>', 'Close the drawer', async n => {
      const p = (await pos.closeShift(user.name, n)).payload;
      sheet(`<div class="in">${heading('Drawer closed')}<div class="list"><div><span>Should have been</span><b class="num">${money(p.expected)}</b></div><div><span>Counted</span><b class="num">${money(p.counted)}</b></div><div><span>Difference</span><b class="num ${p.difference ? 'bad' : ''}">${p.difference === 0 ? 'None' : money(Math.abs(p.difference)) + (p.difference < 0 ? ' short' : ' over')}</b></div></div><button class="go" data-do="close">Done</button></div>`);
    });
  },
  addStaff: () => asManager('add a person', () => sheet(`<form data-form="person">${heading('Add a person')}${personFields.replace('<p class', '<label>Role<select id="nr"><option value="cashier">Cashier</option><option value="manager">Manager</option></select></label><p class')}<button class="go">Add</button></form>`, { person: async () => { await savePerson($('nr').value); closeSheet(); } })),
  repair: () => asManager('pair this till again', () => sheet(`<form data-form="pair">${heading('Pair this till again')}<p class="soft">Waiting sales are kept and sent after pairing.</p>${pairFields(pos.device.server, pos.device.name)}<button class="go">Pair</button></form>`, { pair: async () => { await doPair(); closeSheet(); } })),
  async resetDemo() { await store.wipe(); location.reload(); },
};
document.addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b) return;
  const d = b.dataset;
  if (d.tab) { tab = d.tab; closeSheet(); $('main').innerHTML = ''; $('main').scrollTop = 0; draw(); }
  else if (d.add) addProduct(d.add);
  else if ('cat' in d) { cat = d.cat; $('keys').scrollTop = 0; drawSell(); }
  else if (d.step) setQty(d.id, draft.cart.find(c => c.product_id === d.id).qty + Number(d.step));
  else if (d.item) locked() ? toast('Finish or cancel the payment first') : itemSheet(d.item);
  else if (d.method) { payWith = d.method; paySheet(); $('sheet').querySelector(`[data-method=${d.method}]`)?.focus(); }
  else if (d.note) { $('pa').value = plain(Number(d.note)); $('pa').dispatchEvent(new Event('input')); }
  else if (d.unpay) { draft.payments.splice(d.unpay, 1); if (!draft.payments.some(p => p.method === 'account')) draft.customer_id = null; await saveDraft(); drawSell(); paySheet(); }
  else if (d.sale) slipSheet(pos.events.find(x => x.id === d.sale));
  else if (d.do) (sheetActions[d.do] || actions[d.do])?.();
});
document.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, go = f.querySelector('.go'), fn = (f.closest('dialog') ? sheetActions : pageForm)[f.dataset.form];
  if (go.disabled || !fn) return;
  go.disabled = true;
  try { await fn(); } catch (err) { if (f.isConnected) $('err').textContent = err.message; else toast(err.message); } finally { go.disabled = false; }
});

// ---- background sync ----
let timer, fails = 0, polls = 0;
function schedule(ms) { clearTimeout(timer); timer = setTimeout(runSync, ms); }
async function runSync() {
  clearTimeout(timer);
  const ok = await pos.syncNow();
  fails = ok ? 0 : fails + 1;
  const stop = ['chain_broken', 'device_revoked', 'unauthorized'].includes(pos.sync.code);
  // Ask again soon while numbers are pending, for a minute at most.
  if (!pos.unfiscal.length) polls = 0;
  schedule(ok ? (pos.unfiscal.length && polls++ < 20 ? 3000 : 60000) : stop ? 600000 : Math.min(300000, 4000 * 2 ** Math.min(fails, 7)) * (0.7 + Math.random() * 0.6));
}
addEventListener('online', () => { fails = 0; schedule(500); });
document.addEventListener('visibilitychange', async () => { if (!document.hidden && pos) { await pos.refreshLog(); draw(); schedule(500); } });
let idle;
for (const t of ['pointerdown', 'keydown']) addEventListener(t, () => { clearTimeout(idle); if (!demo) idle = setTimeout(() => user && !draft.collect && actions.lock(), 300000); }, true);

// ---- start ----
async function seedSample() {
  standin = new StandIn(sampleShop());
  LocalApi.online = true;
  await pos.pair('sample', 'TRYMOB1P', 'Till 1');
  await pos.setStaff(await Promise.all(sampleStaff.map(async ([name, role, pin]) => ({ name, role, pin: await hashPin(pin) }))));
  await pos.openShift('Grace', 5000000);
  const sell = (cart, pay, customer_id) => { const items = cart.map(([id, q]) => ({ product_id: id, qty: q * 1000 })); const t = sumLines(items.map(c => buildLine(pos.products.get(c.product_id), c.qty))).total; return pos.sell({ cashier: 'Chikondi', customer_id, cart: items, payments: [{ ...pay, amount: t }] }); };
  await sell([['p1', 1], ['p3', 1], ['p11', 2]], { method: 'cash' });
  await sell([['p2', 2], ['p8', 1.5]], { method: 'mobile_money', provider: 'Airtel Money', reference: 'SAMPLE-4821' });
  await sell([['p6', 5], ['p5', 6]], { method: 'account' }, 'c1');
  draft.cart = [['p7', 4], ['p5', 1], ['p13', 1]].map(([id, q]) => ({ product_id: id, qty: q * 1000, price: pos.products.get(id).price, discount: 0 }));
  await saveDraft();
}
async function start() {
  store = await openStore(demo ? 'mobipos-sample' : 'mobipos');
  pos = new Pos(store, demo ? (_, token) => new LocalApi(standin, token, s => store.commit([['meta', { key: 'standin', value: s }]])) : (server, token) => new HttpApi(server, token));
  await pos.load();
  if (demo) {
    const saved = await store.meta('standin');
    if (saved && pos.device && pos.staff.length) standin = new StandIn(null, saved); else { await store.wipe(); await pos.load(); await seedSample(); }
    user = pos.staff[0];
  }
  draft = { ...draft, ...await store.meta('draft') };
  pos.addEventListener('change', draw);
  draw();
  if (pos.device) runSync();
  if (!framed && !demo && 'serviceWorker' in navigator && isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
}
start().catch(e => { console.error(e); $('main').innerHTML = '<p class="wait bad">MobiPOS could not open its storage on this device. Close other MobiPOS tabs and load the page again.</p>'; });
