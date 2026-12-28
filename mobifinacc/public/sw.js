// Keeps the app itself available offline. The books are handled by data.js, never by this cache.
const V = 'mobifinacc-2', FILES = ['./', 'app.css', 'app.js', 'ui.js', 'data.js', 'chart.js', 'screens.js', 'actions.js', 'ctx.js', 'claude-host.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'fonts/hanken.woff2', ...['num', 'chain', 'ledger', 'reports', 'csv', 'forecast', 'triggers', 'scan', 'backup', 'sample'].map((f) => `core/${f}.js`)];
self.addEventListener('install', (e) => e.waitUntil(caches.open(V).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((k) => Promise.all(k.filter((x) => x.startsWith('mobifinacc-') && x !== V).map((x) => caches.delete(x)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url), scope = new URL(self.registration.scope), p = u.pathname.slice(scope.pathname.length);
  if (e.request.method !== 'GET' || u.origin !== scope.origin || !u.pathname.startsWith(scope.pathname) || /^(api|pos)\//.test(p)) return;
  // Newest first, so an update is never half old and half new. The copy is for when the network is not there.
  e.respondWith((async () => {
    const c = await caches.open(V), slow = new Promise((_, no) => setTimeout(no, 4000));
    try { const r = await Promise.race([fetch(e.request), slow]); if (r.ok) c.put(e.request, r.clone()); return r; } catch { return (await c.match(e.request, { ignoreSearch: true })) ?? (e.request.mode === 'navigate' ? c.match('./') : Response.error()); }
  })());
});
