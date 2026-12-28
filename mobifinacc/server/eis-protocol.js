// The Malawi Revenue Authority's Electronic Invoicing System (EIS), as described at https://eis-api.mra.mw/docs/
// This file knows the wire format only. Queues, businesses and storage are in eis.js.
import { createHmac, createHash } from 'node:crypto';
import { mulDiv } from '../public/core/num.js';

/* ---------- numbers (docs: invoice_number_generation.htm) ---------- */
const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** Counting in base 64. This is not the usual Base64 text encoding. */
export function base64Number(n) {
  let v = BigInt(n), o = '';
  if (v < 0n) throw new RangeError('A negative number has no invoice form');
  do { o = DIGITS[Number(v % 64n)] + o; v /= 64n; } while (v);
  return o;
}
/** Julian day number of a YYYY-MM-DD date. */
export const julianDay = (date) => Math.floor(Date.parse(date) / 864e5) + 2440588;
export const invoiceNumber = (taxpayerId, position, date, count) => [taxpayerId, position, julianDay(date), count].map(base64Number).join('-');

/* ---------- requests ---------- */
/** Proves to MRA that the terminal kept its secret key (docs: request_2.htm). */
export const activationSignature = (secretKey, code) => createHmac('sha512', secretKey).update(code).digest('base64');

const major = (minor) => minor / 100;
/**
 * Our prices include VAT, and the EIS wants every line before VAT, so each figure is taken out of the
 * inclusive one. Line totals and tax are exact; only the unit price is rounded, to four decimals.
 */
export function salesRequest({ number, at, seller, siteId, versions, buyer, method, lines, tendered }) {
  const rates = new Map(), total = lines.reduce((t, l) => t + l.total, 0), tax = lines.reduce((t, l) => t + l.tax, 0);
  for (const l of lines) { const r = rates.get(l.rateId) ?? { net: 0, tax: 0 }; r.net += l.total - l.tax; r.tax += l.tax; rates.set(l.rateId, r); }
  const net = (v, bp) => (bp ? mulDiv(v, 10000, 10000 + bp) : v);
  return {
    invoiceHeader: {
      invoiceNumber: number, invoiceDateTime: at, sellerTIN: seller, buyerTIN: buyer?.tin ?? null, buyerName: buyer?.name ?? null, buyerAuthorizationCode: buyer?.authorizationCode ?? null, siteId,
      globalConfigVersion: versions.global, taxpayerConfigVersion: versions.taxpayer, terminalConfigVersion: versions.terminal, isReliefSupply: false, vat5CertificateDetails: null, paymentMethod: method,
    },
    invoiceLineItems: lines.map((l, i) => ({
      id: i + 1, productCode: l.code, description: l.name, unitPrice: net(l.price * 100, l.taxBp) / 10000, quantity: l.qty / 1000, discount: major(net(l.discount, l.taxBp)),
      total: major(l.total - l.tax), totalVAT: major(l.tax), taxRateId: l.rateId, isProduct: l.isProduct,
    })),
    invoiceSummary: { taxBreakDown: [...rates].map(([rateId, r]) => ({ rateId, taxableAmount: major(r.net), taxAmount: major(r.tax) })), levyBreakDown: [], totalVAT: major(tax), offlineSignature: null, invoiceTotal: major(total), amountTendered: major(tendered) },
  };
}

/* ---------- answers ---------- */
// kind: unknown = MRA may or may not have acted; refused = it did not; config, auth, blocked = put that right first.
export class EisError extends Error { constructor(kind, message) { super(message); this.kind = kind; } }
const STATUS = { '-100500': 'unknown', '-100401': 'auth', '-100000': 'config', '-199999': 'blocked' };
export function readAnswer(httpStatus, d) {
  const said = [d?.remark, ...(d?.errors ?? []).map((e) => [e?.fieldName, e?.errorMessage].filter(Boolean).join(': ')), ...(d?.data?.validationErrors ?? [])].filter((x) => typeof x === 'string' && x).join('. ').slice(0, 400);
  if (d && typeof d === 'object' && Number.isInteger(d.statusCode)) {
    if (d.statusCode < 0) throw new EisError(STATUS[d.statusCode] ?? 'refused', said || `MRA answered with code ${d.statusCode}`);
    if (d.errors?.length || d.data?.validationErrors?.length) throw new EisError('refused', said);
  }
  if (httpStatus === 401 || httpStatus === 403) throw new EisError('auth', said || 'MRA no longer accepts this terminal');
  if (httpStatus >= 500 || httpStatus === 429 || httpStatus === 408) throw new EisError('unknown', `MRA answered ${httpStatus}`);
  if (httpStatus >= 400) throw new EisError('refused', said || `MRA answered ${httpStatus}`);
  if (!d || typeof d !== 'object') throw new EisError('unknown', 'MRA sent an answer that could not be read');
  return d.data;
}

/** Calls the real service. */
export const httpTransport = (base) => async (path, { method = 'POST', token, signature, body } = {}) => {
  let r, d = null;
  try {
    r = await fetch(`${base}/api/v1/${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { accept: 'application/json, text/plain', ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(signature ? { 'x-signature': signature } : {}) },
      body: body ? JSON.stringify(body) : method === 'POST' ? '' : undefined,
    });
  } catch { throw new EisError('unknown', 'MRA did not answer'); }
  try { d = JSON.parse(await r.text()); } catch { /* readAnswer decides */ }
  return readAnswer(r.status, d);
};

/** A stand-in that answers in MRA's format and checks the sums. Nothing leaves this server. */
export function simulatorTransport() {
  const last = new Map(), round = (n) => Math.round(n * 100) / 100, near = (a, b) => Math.abs(a - b) < 0.011;
  const config = (t) => ({
    globalConfiguration: { id: 1, versionNo: 1, taxrates: [{ id: 'A', name: 'VAT', chargeMode: 'Item', ordinal: 1, rate: 17.5 }, { id: 'E', name: 'Exempt', chargeMode: 'Item', ordinal: 2, rate: 0 }] },
    terminalConfiguration: { versionNo: 1, terminalLabel: 'Practice terminal', isActiveTerminal: true, tradingName: null, addressLines: [], terminalSite: { siteId: 'PRACTICE', siteName: 'Practice site' }, offlineLimit: { maxTransactionAgeInHours: 48, maxCummulativeAmount: 5000000 } },
    taxpayerConfiguration: { versionNo: 1, tin: t.tin, isVATRegistered: true, activatedTaxRateIds: ['A', 'E'] },
  });
  return async (path, { token, body } = {}) => {
    if (path === 'onboarding/activate-terminal') {
      const h = createHash('sha256').update(body.terminalActivationCode).digest(), t = { id: h.toString('hex').slice(0, 32), taxpayerId: 1000 + h.readUInt16BE(0), position: 1 + h.readUInt32BE(2), tin: '00000000' };
      return { activatedTerminal: { terminalId: t.id, taxpayerId: t.taxpayerId, terminalPosition: t.position, activationDate: new Date().toISOString(), terminalCredentials: { jwtToken: t.id, secretKey: h.toString('base64') } }, configuration: config(t) };
    }
    if (path === 'onboarding/terminal-activated-confirmation') return true;
    if (path === 'configuration/get-latest-configs') return config({ tin: '00000000' });
    if (path === 'utilities/get-terminal-site-products') return [];
    if (path === 'utilities/get-terminal-blocking-message') return { isBlocked: false, blockingReason: null };
    if (path === 'utilities/check-terminal-unblock-status') return { isUnblocked: true };
    if (path === 'sales/last-submitted-online-transaction') return last.get(token) ?? null;
    if (path === 'sales/submit-sales-transaction') {
      const s = body.invoiceSummary, sum = (k) => round(body.invoiceLineItems.reduce((n, l) => n + l[k], 0));
      if (!near(sum('totalVAT'), s.totalVAT) || !near(sum('total') + sum('totalVAT'), s.invoiceTotal)) throw new EisError('refused', 'The invoice does not add up');
      last.set(token, body);
      return { validationURL: `https://practice.invalid/${encodeURIComponent(body.invoiceHeader.invoiceNumber)}`, shouldDownloadLatestConfig: false, shouldBlockTerminal: false, validationErrors: [] };
    }
    throw new EisError('refused', 'The practice service does not know that request');
  };
}
