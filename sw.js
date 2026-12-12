importScripts('./version.js');
const PREFIX = 'one-pace-';
const CACHE = PREFIX + ONE_PACE_VERSION;
const SHELL = ['./', './index.html', './styles.css', './version.js', './app.js', './data.json', './assets/caption-preview.jpg', './assets/apple-touch-icon.png', './assets/favicon.svg', './assets/fonts/geist-latin.woff2'];
const shellUrls = new Set(SHELL.map(path => new URL(path, self.location.href).href));

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Keep the HTML, script and catalog from the same release.
    await cache.addAll([...shellUrls].map(url => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith(PREFIX) && key !== CACHE)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('Range')) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.search) return;
  const posters = new URL('./assets/posters/', self.location.href);
  if (!shellUrls.has(url.href) && !url.href.startsWith(posters.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE).catch(() => null);
    const cached = await cache?.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (cache && response.status === 200 && response.headers.get('Content-Type')?.startsWith('image/')) {
      try { await cache.put(request, response.clone()); } catch { /* Quota exhausted. */ }
    }
    return response;
  })());
});
