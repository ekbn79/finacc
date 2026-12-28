// Keeps the app itself on the phone so it opens with no network. API calls are never cached here.
// Change VERSION with every release.
const VERSION = 'mobipos-0.1.0';
const FILES = ['./', 'app.css', 'app.js', 'core.js', 'store.js', 'api.js', 'pos.js', 'standin.js', 'sample.js', 'vendor/qrcode.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png',
  'fonts/space-grotesk-latin-wght-normal.woff2', 'fonts/inter-latin-wght-normal.woff2'];
self.addEventListener('install', e => e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('mobipos-') && k !== VERSION).map(k => caches.delete(k)))).then(() => clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.includes('/api/')) return;
  e.respondWith(caches.open(VERSION).then(async c => await c.match(e.request.mode === 'navigate' ? './' : e.request, { ignoreSearch: true }) || fetch(e.request)));
});
