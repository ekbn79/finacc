// Used only when the app is opened as a Claude artifact: private storage and form reading come from
// the viewer's own Claude account instead of a MobiFinAcc server.
import { say } from './ui.js';
const CHUNK = 120 * 1024;
export async function claudeIo() {
  const [db, user] = await Promise.all([claude.use('db'), claude.use('user')]), uid = await user?.id();
  if (!db || !uid) return null;
  const col = db.collection(`data/users/${uid}`), name = (i) => `c${String(i).padStart(5, '0')}`, read = (snap) => snap.docs.filter((d) => /^c\d{5}$/.test(d.id)).sort((a, b) => (a.id < b.id ? -1 : 1)).map((d) => JSON.parse(d.data().b));
  const tab = Math.random().toString(36).slice(2);
  const locked = async (fn) => {
    for (let i = 0; i < 20; i++) { if ((await col.doc('lock').acquire({ holder: tab, ttlMs: 8000 })).acquired) return fn(read(await col.get())); await new Promise((r) => setTimeout(r, 500)); }
    throw say('These books are being changed on another device. Try again.');
  };
  return {
    load: async () => read(await col.get()).flat(),
    add: (b) => locked(async (chunks) => {
      const last = chunks.at(-1), head = last?.at(-1);
      if ((head?.hash ?? '0'.repeat(64)) !== b.prev) throw say('Another device added an entry first. Check it, then save again.');
      const full = last && JSON.stringify(last).length + JSON.stringify(b).length > CHUNK, i = !last ? 0 : full ? chunks.length : chunks.length - 1;
      await col.doc(name(i)).set({ b: JSON.stringify(!last || full ? [b] : [...last, b]) });
    }),
    replace: (all) => locked(async (chunks) => { if (chunks.length) throw say('These books already have entries.'); let part = [], i = 0, n = 0; for (const b of all) { const k = JSON.stringify(b).length; if (n + k > CHUNK && part.length) { await col.doc(name(i++)).set({ b: JSON.stringify(part) }); part = []; n = 0; } part.push(b); n += k; } if (part.length) await col.doc(name(i)).set({ b: JSON.stringify(part) }); }),
    watch: (f) => col.onSnapshot((s) => { if (!s.metadata.fromCache && !s.metadata.hasPendingWrites) f(read(s).flat()); }, () => {}),
  };
}
export async function claudeAi() {
  const sample = await claude.use('sample'); if (!sample) return null;
  const run = async (input, o) => { try { const r = await sample(input, o); if (r.truncated) throw say('The answer was cut off. Try again.'); return r.text; } catch (e) { if (e.plain) throw e; throw say(e.code === 'rate_limited' ? 'Claude is busy. Try again in a minute.' : e.code === 'not_granted' ? 'Claude was not allowed to help here, so enter it by hand.' : 'Claude could not answer. Try again, or enter it by hand.'); } };
  return {
    images: !!(await sample.limits().catch(() => ({}))).images,
    async read(blob, prompt, schema) { const t = await run(`${prompt}\n\nAnswer with one JSON object and nothing else, matching this JSON Schema:\n${JSON.stringify(schema)}`, { images: [blob], modelTier: 'complex' }); try { return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); } catch { throw say('The form could not be read. Take the photo again in better light.'); } },
    advise: (p) => run(p, { modelTier: 'default' }),
  };
}
export async function claudeSave(filename, data) { const d = await claude.use('downloads'); if (!d) throw say('Downloads are not available here.'); await d.save({ filename, data }); }
