import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR || path.join(ROOT, 'data'));
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return {
    port: Number(env.PORT ?? 8080), host: env.HOST || '0.0.0.0', dataDir, publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
    trustProxy: env.TRUST_PROXY === '1', timeZone: env.TIME_ZONE || 'Africa/Blantyre', dataKey: dataKey(env, dataDir),
    posOrigin: env.POS_ORIGIN || '*', posDir: path.resolve(env.POS_DIR || path.join(ROOT, '..', 'mobipos', 'public')),
    providers: list(env.MOBILE_MONEY_PROVIDERS, ['Airtel Money', 'TNM Mpamba']),
    banks: list(env.BANKS, ['CDH Investment Bank', 'Centenary Bank', 'Ecobank', 'FDH Bank', 'First Capital Bank', 'National Bank of Malawi', 'NBS Bank', 'Standard Bank']),
    peya: env.MOBIPEYA_API_URL ? { url: env.MOBIPEYA_API_URL.replace(/\/+$/, ''), appUrl: (env.MOBIPEYA_APP_URL || 'https://ekbn79.github.io/peya').replace(/\/+$/, ''), merchantId: env.MOBIPEYA_MERCHANT_ID, merchantPin: env.MOBIPEYA_MERCHANT_PIN, phone: env.MOBIPEYA_PAYOUT_PHONE, pin: env.MOBIPEYA_PAYOUT_PIN, live: env.MOBIPEYA_LIVE === '1' } : null,
    mra: { product: env.MRA_PRODUCT_ID || null, sandboxProduct: env.MRA_SANDBOX_PRODUCT_ID || null, version: env.MRA_PRODUCT_VERSION || '1.0.0', liveUrl: (env.MRA_LIVE_URL || 'https://eis-api.mra.mw').replace(/\/+$/, ''), sandboxUrl: (env.MRA_SANDBOX_URL || 'https://dev-eis-api.mra.mw').replace(/\/+$/, '') },
    ai: { on: !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN), model: env.AI_MODEL || 'claude-opus-5-6' },
    backup: { dir: env.BACKUP_DIR ? path.resolve(env.BACKUP_DIR) : null, passphrase: env.BACKUP_PASSPHRASE || null, emailTo: env.BACKUP_EMAIL || null, smtp: env.SMTP_URL || null, from: env.MAIL_FROM || null, keep: 30 },
  };
}
const list = (t, d) => (t ? t.split(',').map((x) => x.trim()).filter(Boolean) : d);
function dataKey(env, dir) {
  if (env.DATA_KEY) {
    if (!/^[0-9a-f]{64}$/i.test(env.DATA_KEY)) throw new Error('DATA_KEY must be 64 hex characters');
    return Buffer.from(env.DATA_KEY, 'hex');
  }
  const f = path.join(dir, 'data.key');
  if (!fs.existsSync(f)) {
    // A new key beside an old database would lock everyone out for good.
    if (fs.existsSync(path.join(dir, 'books.db'))) throw new Error(`${f} is missing, and the books cannot be opened without it. Put it back, or set DATA_KEY.`);
    fs.writeFileSync(f, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  }
  return Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex');
}
