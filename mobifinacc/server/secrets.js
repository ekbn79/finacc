import { randomBytes, scrypt, timingSafeEqual, createHash, createHmac, createCipheriv, createDecipheriv } from 'node:crypto';
import { promisify } from 'node:util';
const kdf = promisify(scrypt), COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export const token = (n = 32) => randomBytes(n).toString('base64url');
export const hash = (t) => createHash('sha256').update(t).digest('hex');
export async function hashPassword(p) { const s = randomBytes(16); return `${s.toString('hex')}:${(await kdf(p.normalize('NFKC'), s, 32, COST)).toString('hex')}`; }
export async function checkPassword(p, stored) {
  const [s, h] = (stored ?? `${'0'.repeat(32)}:${'0'.repeat(64)}`).split(':');
  const k = await kdf(String(p).normalize('NFKC'), Buffer.from(s, 'hex'), 32, COST);
  return timingSafeEqual(k, Buffer.from(h, 'hex')) && !!stored;
}
/** AES-256-GCM. `where` ties the ciphertext to its row, so rows cannot be swapped around. */
export function seal(key, where, data) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv); c.setAAD(Buffer.from(where));
  const d = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), d]);
}
export function unseal(key, where, box) {
  const b = Buffer.from(box), d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12)); d.setAAD(Buffer.from(where)); d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}

const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(buf) { let bits = '', o = ''; for (const b of buf) bits += b.toString(2).padStart(8, '0'); for (let i = 0; i < bits.length; i += 5) o += A[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)]; return o; }
export function unbase32(t) { let bits = ''; for (const c of t) bits += A.indexOf(c).toString(2).padStart(5, '0'); return Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2))); }
export function totpAt(secret, step) {
  const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', unbase32(secret)).update(m).digest(), o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
/** Returns the time step that matched, or null. A step at or before `last` was already used once. */
export function checkTotp(secret, code, last = 0, now = Date.now()) {
  const c = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const t = Math.floor(now / 30000);
  for (const s of [t, t - 1, t + 1]) if (s > last && timingSafeEqual(Buffer.from(totpAt(secret, s)), Buffer.from(c))) return s;
  return null;
}
export const newSecret = () => base32(randomBytes(20));
/** The same for one server until its owner is set up, even when the host restarts it in between. */
export const setupCode = (key) => [...createHmac('sha256', key).update('first owner').digest()].slice(0, 10).map((b) => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[b % 31]).join('');
export const easyCode = (n) => { const a = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let o = ''; while (o.length < n) { const b = randomBytes(1)[0]; if (b < 248) o += a[b % 31]; } return o; };
