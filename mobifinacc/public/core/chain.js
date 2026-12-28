// Tamper-evident record: every entry carries the SHA-256 of the entry before it.
// A plain-JS SHA-256 is used because crypto.subtle is async and missing on http:// pages.
const K = new Uint32Array(64);
{
  const frac = (x) => ((x - Math.floor(x)) * 2 ** 32) | 0;
  let n = 0;
  for (let c = 2; n < 64; c++) {
    let p = true;
    for (let i = 2; i * i <= c; i++) if (c % i === 0) { p = false; break; }
    if (p) K[n++] = frac(Math.cbrt(c));
  }
}
const enc = new TextEncoder();
export function sha256(input) {
  const m = typeof input === 'string' ? enc.encode(input) : input;
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const len = (((m.length + 8) >> 6) + 1) << 6, buf = new Uint8Array(len), dv = new DataView(buf.buffer), w = new Uint32Array(64);
  buf.set(m); buf[m.length] = 0x80;
  dv.setUint32(len - 8, Math.floor(m.length / 2 ** 29)); dv.setUint32(len - 4, m.length << 3);
  const r = (x, n) => (x >>> n) | (x << (32 - n));
  for (let o = 0; o < len; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2];
      w[i] = w[i - 16] + (r(a, 7) ^ r(a, 18) ^ (a >>> 3)) + w[i - 7] + (r(b, 17) ^ r(b, 19) ^ (b >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    [a, b, c, d, e, f, g, h].forEach((v, i) => { H[i] += v; });
  }
  return [...H].map((v) => v.toString(16).padStart(8, '0')).join('');
}

export function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}
export const GENESIS = '0'.repeat(64);

/** Turns an event into the next block. */
export function seal(ev, prev) {
  const block = { seq: (prev?.seq ?? 0) + 1, prev: prev?.hash ?? GENESIS, id: ev.id, type: ev.type, at: ev.at, by: ev.by, payload: ev.payload };
  return { ...block, hash: sha256(canonical(block)) };
}
/** Returns null when the chain is whole, or where it first breaks. */
export function verify(blocks, prev = null) {
  for (const b of blocks) {
    const { hash, ...body } = b;
    if (b.seq !== (prev?.seq ?? 0) + 1) return { seq: b.seq, reason: 'an entry is missing or out of order' };
    if (b.prev !== (prev?.hash ?? GENESIS)) return { seq: b.seq, reason: 'it does not follow the entry before it' };
    if (sha256(canonical(body)) !== hash) return { seq: b.seq, reason: 'its contents were changed after it was recorded' };
    prev = b;
  }
  return null;
}
export const newId = () => {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
