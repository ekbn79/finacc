// Encrypted backup file: AES-256-GCM with a key derived from a passphrase. The same code runs in
// the browser and on the server, so either can open a file the other made.
import { verify } from './chain.js';
const ITER = 600000;
const b64 = (u) => { let t = ''; for (let i = 0; i < u.length; i += 8192) t += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(t); };
const un64 = (t) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
const key = async (pass, salt, iterations) => crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

export async function makeBackup(blocks, passphrase, name) {
  if (String(passphrase ?? '').length < 10) throw new Error('Use a passphrase of at least 10 characters');
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12)), head = blocks.at(-1);
  const meta = { format: 'mobifinacc-backup', v: 1, business: name, entries: blocks.length, head: head?.hash ?? null, made: new Date().toISOString() };
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(JSON.stringify(meta)) }, await key(passphrase, salt, ITER), new TextEncoder().encode(JSON.stringify(blocks)));
  return JSON.stringify({ meta, iterations: ITER, salt: b64(salt), iv: b64(iv), data: b64(new Uint8Array(data)) });
}
export async function openBackup(text, passphrase) {
  let f; try { f = JSON.parse(text); } catch { throw new Error('This is not a backup file'); }
  if (f?.meta?.format !== 'mobifinacc-backup' || !(f.iterations >= 1e5 && f.iterations <= 5e6)) throw new Error('This is not a MobiFinAcc backup file');
  let blocks;
  try {
    blocks = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: un64(f.iv), additionalData: new TextEncoder().encode(JSON.stringify(f.meta)) }, await key(passphrase, un64(f.salt), f.iterations), un64(f.data))));
  } catch { throw new Error('Wrong passphrase, or the file is damaged'); }
  const bad = verify(blocks);
  if (bad) throw new Error(`The record is broken at entry ${bad.seq}: ${bad.reason}`);
  return { meta: f.meta, blocks };
}
