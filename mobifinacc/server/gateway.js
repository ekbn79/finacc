// Payment gateways. Each one offers:
//   collect({id, amount, reference}) -> {qr, url}            ask a customer to pay
//   check(reference, amount)         -> null | {id, fee, provider}   has it been paid?
//   payout({id, to, amount})         -> {id, fee}            send money, safe to repeat with the same id
// Errors with .final = true mean that nothing moved. Any other error means "not known".
export class GatewayError extends Error { constructor(message, final) { super(message); this.final = final; } }

export class Simulator {
  mode = 'simulated'; name = 'Built-in test gateway'; payouts = true;
  #seen = new Map();
  async collect({ reference, amount }) { this.#seen.set(reference, Date.now()); return { qr: `TEST PAYMENT ${reference} ${amount}`, url: null }; }
  async check(reference) { const t = this.#seen.get(reference) ?? this.#seen.set(reference, Date.now()).get(reference); return Date.now() - t > 4000 ? { id: `TEST-${reference}`, fee: 0, provider: 'Test' } : null; }
  async payout({ id }) { return { id: `TEST-${id.slice(0, 8)}`, fee: 0 }; }
}

const SOURCE = { airtel: 'Airtel Money', tnm: 'TNM Mpamba', card: 'Card', wallet: 'MobiPeya wallet', mpesa: 'M-Pesa', mtn: 'MTN MoMo' };
/** The user's own MobiPeya gateway (github.com/ekbn79/peya). Its API takes amounts in tambala, as we do. */
export class MobiPeya {
  name = 'MobiPeya'; #tok = {};
  constructor(c) { this.c = c; this.mode = c.live ? 'live' : 'simulated'; this.payouts = !!(c.phone && c.pin); }
  async #http(path, { method = 'GET', body, token, key } = {}) {
    let r, d;
    try {
      r = await fetch(this.c.url + path, { method, signal: AbortSignal.timeout(20000), headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(key ? { 'idempotency-key': key } : {}) }, body: body ? JSON.stringify(body) : undefined });
      d = await r.json();
    } catch { throw new GatewayError('MobiPeya did not answer', false); }
    if (!r.ok) { const e = new GatewayError(d?.error?.message ?? `MobiPeya answered ${r.status}`, r.status >= 400 && r.status < 500 && ![408, 425, 429].includes(r.status)); e.status = r.status; throw e; }
    return d;
  }
  async #as(who, path, o = {}) {
    const login = async () => (this.#tok[who] = (await this.#http(who === 'merchant' ? '/api/merchant/session' : '/api/session', { method: 'POST', body: who === 'merchant' ? { merchantId: this.c.merchantId, pin: this.c.merchantPin } : { phone: this.c.phone, pin: this.c.pin } })).token);
    const token = this.#tok[who] ?? (await login());
    try { return await this.#http(path, { ...o, token }); } catch (e) { if (e.status !== 401) throw e; return this.#http(path, { ...o, token: await login() }); }
  }
  async collect({ amount, reference }) {
    const { payload } = await this.#as('merchant', '/api/merchant/qr', { method: 'POST', body: { amount, reference } });
    return { qr: payload, url: `${this.c.appUrl}/#/pay/${encodeURIComponent(payload)}` };
  }
  async check(reference, amount) {
    const s = await this.#as('merchant', '/api/merchant/summary');
    const t = (s.recent ?? []).find((x) => x.kind === 'merchant_payment' && x.status === 'completed' && x.reference === reference && x.to?.id === this.c.merchantId && x.asset === 'MWK' && x.amount === amount);
    return t ? { id: String(t.id), fee: t.receiverFee ?? 0, provider: SOURCE[t.source] ?? 'MobiPeya' } : null;
  }
  async payout({ id, to, amount }) {
    if (!this.payouts) throw new GatewayError('Set the MobiPeya payout wallet on the server first', true);
    const t = await this.#as('user', '/api/payments/send', { method: 'POST', key: id, body: { phone: to, amount } });
    return { id: String(t.id), fee: t.senderFee ?? 0 };
  }
}
export const makeGateway = (cfg) => (cfg.peya ? new MobiPeya(cfg.peya) : new Simulator());
export const referenceFor = (id) => `MF${id.replace(/-/g, '').slice(0, 20).toUpperCase()}`;
