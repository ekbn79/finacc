import { html, trusted, $ } from './ui.js';
import { fmt } from './core/num.js';
const short = (minor, cur) => { const v = minor / 100, a = Math.abs(v), t = a >= 1e9 ? [1e9, 'B'] : a >= 1e6 ? [1e6, 'M'] : a >= 1e4 ? [1e3, 'K'] : [1, '']; return `${(v / t[0]).toLocaleString('en-GB', { maximumFractionDigits: t[0] === 1 ? 0 : 1 })}${t[1]}`; };
export { short };
const nice = (span) => { const p = 10 ** Math.floor(Math.log10(span)), m = span / p; return (m <= 1 ? 0.25 : m <= 2 ? 0.5 : m <= 5 ? 1 : 2) * p; };
export const dayName = (d, o = { day: 'numeric', month: 'short' }) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { ...o, timeZone: 'UTC' });
/** Cash forecast: one line, an 8-in-10 band, and the lowest safe level. */
export function drawForecast(box, f, cur, floor) {
  const W = box.clientWidth, H = Math.max(180, Math.min(280, W * 0.46)), L = 44, R = 12, T = 14, B = 26, P = f.points, n = P.length - 1;
  if (W < 100) return;
  let lo = Math.min(...P.map((p) => p.lo), floor || Infinity), hi = Math.max(...P.map((p) => p.hi), floor || 0); if (lo > 0 && lo < hi * 0.5) lo = 0; if (hi === lo) hi = lo + 100;
  const step = nice(hi - lo), y0 = Math.floor(lo / step) * step, y1 = Math.ceil(hi / step) * step, x = (i) => L + (i * (W - L - R)) / n, y = (v) => T + ((y1 - v) * (H - T - B)) / (y1 - y0), path = (k) => P.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p[k]).toFixed(1)}`).join('');
  const ticks = []; for (let v = y0; v <= y1 + step / 2; v += step) ticks.push(v);
  const xt = [0, Math.round(n / 3), Math.round((2 * n) / 3), n], low = P.indexOf(f.low);
  box.innerHTML = html`<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Cash forecast for the next ${n} days, from ${fmt(P[0].v, cur)} to ${fmt(P[n].v, cur)}">
    ${ticks.map((v) => html`<line class="grid-l" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${short(v, cur)}</text>`)}
    ${xt.map((i) => html`<text x="${x(i)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === n ? 'end' : 'middle'}">${i ? dayName(P[i].date) : 'Today'}</text>`)}
    <path class="band-a" d="${path('hi')}${trusted(P.map((p, i) => `L${x(n - i).toFixed(1)} ${y(P[n - i].lo).toFixed(1)}`).join(''))}Z"/>
    ${floor ? html`<line class="floor" x1="${L}" x2="${W - R}" y1="${y(floor)}" y2="${y(floor)}"/><text x="${W - R}" y="${y(floor) - 5}" text-anchor="end">Lowest safe cash ${short(floor, cur)}</text>` : ''}
    <path class="line-a" d="${path('v')}"/>${low > 0 ? html`<circle class="dot" cx="${x(low)}" cy="${y(P[low].v)}" r="5"/>` : ''}<circle class="dot" cx="${x(n)}" cy="${y(P[n].v)}" r="5"/>
    <g class="hair" hidden><line y1="${T}" y2="${H - B}"/><circle class="dot" r="5"/></g></svg><div class="tip" hidden></div>`.s;
  const svg = $('svg', box), g = $('.hair', box), tip = $('.tip', box);
  const move = (e) => {
    const i = Math.max(0, Math.min(n, Math.round(((e.clientX - svg.getBoundingClientRect().left - L) / (W - L - R)) * n))), p = P[i];
    g.hidden = false; g.removeAttribute('hidden'); g.firstChild.setAttribute('x1', x(i)); g.firstChild.setAttribute('x2', x(i)); g.lastChild.setAttribute('cx', x(i)); g.lastChild.setAttribute('cy', y(p.v));
    tip.hidden = false; tip.innerHTML = html`<b>${fmt(p.v, cur, { dp: 0 })}</b>${i ? dayName(p.date, { weekday: 'short', day: 'numeric', month: 'short' }) : 'Today'}${i ? html`<br>likely ${short(p.lo, cur)} to ${short(p.hi, cur)}` : ''}${p.events.slice(0, 3).map((q) => html`<br>${q.label}`)}`.s;
    tip.style.left = `${Math.max(0, Math.min(W - tip.offsetWidth, x(i) - tip.offsetWidth / 2))}px`;
  };
  svg.addEventListener('pointermove', move); svg.addEventListener('pointerdown', move); svg.addEventListener('pointerleave', () => { g.setAttribute('hidden', ''); tip.hidden = true; });
}
