// Small view helpers. html`` escapes every value unless it is itself html``, so names typed by
// people or read from a form can never become markup.
const MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (t) => String(t).replace(/[&<>"']/g, (c) => MAP[c]);
class Html { constructor(s) { this.s = s; } toString() { return this.s; } }
const show = (v) => (v == null || v === false || v === true ? '' : v instanceof Html ? v.s : Array.isArray(v) ? v.map(show).join('') : esc(v));
export const html = (st, ...v) => new Html(st.reduce((o, s, i) => o + s + (i < v.length ? show(v[i]) : ''), ''));
/** For SVG made by our own server or chart code only. */
export const trusted = (s) => new Html(s);
export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const I = {
  home: 'M4 11 12 4l8 7v9h-5v-6H9v6H4z', money: 'M3 7h18v11H3zM3 11h18M7 15h3', scan: 'M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M7 12h10', stock: 'M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8', more: 'M5 7h14M5 12h14M5 17h14',
  back: 'M15 5l-7 7 7 7', close: 'M6 6l12 12M18 6L6 18', plus: 'M12 5v14M5 12h14', go: 'M9 5l7 7-7 7', in: 'M12 4v14M6 12l6 6 6-6', out: 'M12 20V6M6 12l6-6 6 6', move: 'M4 9h15l-4-4M20 15H5l4 4', count: 'M5 12l5 5 9-10', sale: 'M5 4h14v16l-3-2-2 2-2-2-2 2-2-2-3 2zM9 9h6M9 13h6', bill: 'M6 3h9l4 4v14H6zM14 3v5h5M9 13h6M9 17h6', search: 'M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM16 16l4 4', lock: 'M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3',
};
export const icon = (n) => html`<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="${I[n]}"/></svg>`;

let timer;
export function toast(text, bad) {
  const t = $('#toast'); t.textContent = text; t.className = bad ? 'on bad' : 'on';
  clearTimeout(timer); timer = setTimeout(() => { t.className = ''; }, bad ? 7000 : 3500);
}
/** Runs a task from a button: no double presses, and any failure is said out loud. */
export async function busy(btn, fn) {
  if (btn?.disabled) return undefined;
  if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
  try { return await fn(); } catch (e) { if (!e.code && !e.plain) console.error(e); toast(e.code || e.plain ? e.message : 'Something went wrong. Try again.', true); return undefined; } finally { if (btn?.isConnected) { btn.disabled = false; btn.removeAttribute('aria-busy'); } }
}
export const say = (m) => Object.assign(new Error(m), { plain: true });

/* ---------- bottom sheet ---------- */
let onClose;
export function sheet(title, body, closed) {
  const d = $('#sheet'), old = onClose; onClose = d.oninput = null; old?.();
  d.innerHTML = html`<header><h2 id="sheet-title">${title}</h2><button type="button" class="ghost" data-close aria-label="Close">${icon('close')}</button></header><div class="sheet-body">${body}</div>`.s;
  if (!d.open) d.showModal();
  d.scrollTop = 0; onClose = closed;
  return d;
}
// The browser's own close event comes a moment later, when another sheet may already be open.
const cleared = () => { const d = $('#sheet'); if (d.open) return; d.innerHTML = ''; const f = onClose; onClose = null; f?.(); };
export function closeSheet() { const d = $('#sheet'); if (d.open) { d.close(); cleared(); } }
export function initSheet() {
  const d = $('#sheet');
  d.addEventListener('close', cleared);
  d.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeSheet(); });
}
/** Builds a form from field descriptions and resolves with its values. */
export function form(title, fields, { submit = 'Save', intro, onSubmit, after }) {
  const f = (x) => {
    const id = `f-${x.k}`, req = x.req ? ' required' : '', common = trusted(`id="${esc(id)}" name="${esc(x.k)}"${req}${x.auto ? ` autocomplete="${esc(x.auto)}"` : ' autocomplete="off"'}`);
    if (x.type === 'check') return html`<label class="check"><input type="checkbox" ${common} ${trusted(x.v ? 'checked' : '')}><span>${x.label}${x.hint && html`<small>${x.hint}</small>`}</span></label>`;
    const input = x.type === 'select' ? html`<select ${common}>${x.req ? '' : html`<option value="">${x.none ?? 'None'}</option>`}${x.options.map(([v, l]) => html`<option value="${v}" ${trusted(String(v) === String(x.v ?? '') ? 'selected' : '')}>${l}</option>`)}</select>`
      : html`<input ${common} type="${x.type === 'money' || x.type === 'qty' || x.type === 'code' ? 'text' : x.type ?? 'text'}" ${trusted(x.type === 'money' || x.type === 'qty' ? 'inputmode="decimal"' : x.type === 'code' ? 'inputmode="numeric" maxlength="14"' : '')} value="${x.v ?? ''}" placeholder="${x.ph ?? ''}">`;
    return html`<div class="field ${x.half ? 'half' : ''}"><label for="${id}">${x.label}${x.req || x.type === 'select' ? '' : html` <i>optional</i>`}</label>${input}${x.hint && html`<small>${x.hint}</small>`}</div>`;
  };
  const d = sheet(title, html`${intro && html`<p class="intro">${intro}</p>`}<form novalidate class="grid">${fields.filter(Boolean).map(f)}<p class="error" role="alert"></p><button class="primary">${submit}</button></form>`), el = $('form', d);
  after?.(el);
  el.addEventListener('submit', async (e) => {
    e.preventDefault(); const err = $('.error', el), v = {}; err.textContent = '';
    for (const x of fields.filter(Boolean)) {
      const i = el.elements[x.k]; v[x.k] = x.type === 'check' ? i.checked : i.value.trim();
      if (x.req && !v[x.k]) { err.textContent = `${x.label} is needed.`; i.focus(); return; }
    }
    const b = $('button.primary', el); b.disabled = true;
    try { await onSubmit(v); if (d.contains(el)) closeSheet(); } catch (x) { if (!x.code && !x.plain) console.error(x); err.textContent = x.code || x.plain ? x.message : 'Something went wrong. Try again.'; } finally { b.disabled = false; }
  });
  return el;
}
export const confirmBox = (title, text, yes) => new Promise((ok) => {
  let r = false; const d = sheet(title, html`<p>${text}</p><div class="row"><button class="primary" id="yes">${yes}</button><button class="plain" data-close>Keep it</button></div>`, () => ok(r));
  $('#yes', d).addEventListener('click', () => { r = true; closeSheet(); });
});
