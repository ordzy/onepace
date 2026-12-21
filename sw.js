importScripts('./version.js');
const PREFIX = 'one-pace-';
const CACHE = PREFIX + ONE_PACE_VERSION;
const DOCUMENTS = ['./', './index.html'].map(path => new URL(path, self.location.href).href);
const OFFLINE = new URL('./offline.html', self.location.href).href;
const CORE = ['./styles.css', './offline.js', './version.js', './ambilight.js', './app.js', './data.json'].map(path => new URL(path, self.location.href).href);
const SHELL = [...DOCUMENTS, OFFLINE, ...CORE, './assets/caption-preview.jpg', './assets/apple-touch-icon.png', './assets/favicon.svg', './assets/fonts/geist-latin.woff2'];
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

// Skip respondWith entirely for ordinary streams. Unknown tabs (including
// after a worker restart) still get a chance to serve their in-memory buffer.
const directVideoClients = new Set();
self.addEventListener('message', event => {
  const id = event.source?.id;
  if (!id) return;
  if (event.data?.type === 'claim-player') {
    event.waitUntil(self.clients.claim());
    return;
  }
  if (event.data?.type !== 'video-buffering') return;
  directVideoClients.delete(id);
  if (!event.data.enabled) directVideoClients.add(id);
  // Closed tabs need not keep entries alive for the worker's lifetime.
  if (directVideoClients.size > 100) directVideoClients.delete(directVideoClients.values().next().value);
});

// Ask only the tab playing this URL. The bytes live with the player, so
// worker restarts are harmless and no videos are written to Cache Storage.
async function videoRange(event, start, end) {
  const client = await self.clients.get(event.clientId);
  if (!client) return null;
  const channel = new MessageChannel();
  let timeout;
  try {
    const reply = await new Promise(resolve => {
      timeout = setTimeout(() => resolve(null), 500);
      channel.port1.onmessage = e => resolve(e.data);
      client.postMessage({ type: 'video-range', url: event.request.url, start, end }, [channel.port2]);
    });
    if (reply?.networkEnd >= start && event.request.mode === 'cors') {
      const headers = new Headers(event.request.headers);
      headers.set('Range', `bytes=${start}-${reply.networkEnd}`);
      return fetch(event.request, { headers });
    }
    if (!reply?.data?.size) return null;
    const { data, size } = reply;
    return new Response(data, {
      status: 206,
      headers: {
        'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
        'Content-Length': String(data.size),
        'Content-Range': `bytes ${start}-${start + data.size - 1}/${size}`,
        'Cache-Control': 'no-store'
      }
    });
  } finally {
    clearTimeout(timeout);
    channel.port1.close();
  }
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (request.headers.has('Range')) {
    // Exclude ordinary fetch() requests, including the player's own prefetch.
    if (event.clientId && !directVideoClients.has(event.clientId) && request.destination === 'video' &&
        url.origin === 'https://one-pace.s3.us-east-2.amazonaws.com' && url.pathname.endsWith('.mp4')) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get('Range'));
      if (range) {
        const start = Number(range[1]), end = range[2] ? Number(range[2]) : null;
        event.respondWith(videoRange(event, start, end).catch(() => null)
          .then(response => response || fetch(request)));
      }
    }
    return;
  }
  if (url.origin !== self.location.origin) return;
  const navigation = request.mode === 'navigate' && DOCUMENTS.includes(url.origin + url.pathname);
  if (url.search && !navigation) return;
  const posters = new URL('./assets/posters/', self.location.href);
  if (!navigation && !shellUrls.has(url.href) && !url.href.startsWith(posters.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE).catch(() => null);
    if (cache && navigation) {
      const offlinePage = async () => {
        const page = await cache.match(OFFLINE);
        if (!page) return cache.match(DOCUMENTS[0]);
        // Static hosts may redirect /offline.html to /offline. A navigation
        // with manual redirects needs a response without that redirect chain.
        return page.redirected ? new Response(page.body, { headers: page.headers }) : page;
      };
      if (self.navigator?.onLine === false) return offlinePage();
      // Never store a navigation containing account codes or other query parameters.
      if (url.search) return fetch(request).catch(offlinePage);
      // A cold launch is a navigation. Refresh the document, JS, CSS and
      // catalog atomically, without reloading when playback resumes.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);
      try {
        await cache.addAll([url.href, ...CORE].map(path =>
          new Request(path, { cache: 'reload', signal: controller.signal })));
      } catch (error) {
        if (self.navigator?.onLine === false || controller.signal.aborted) return offlinePage();
        // A failed batch can mean a partial deployment or Wi-Fi without internet.
        // Keep the previous release if the origin itself is still reachable.
        if (error.name === 'TypeError') {
          try {
            await fetch(new URL('./version.js', self.location.href), { cache: 'no-store', signal: controller.signal });
          } catch {
            return offlinePage();
          }
        }
      } finally {
        clearTimeout(timeout);
      }
    }
    const cached = await cache?.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (cache && response.status === 200 && response.headers.get('Content-Type')?.startsWith('image/')) {
      try { await cache.put(request, response.clone()); } catch { /* Quota exhausted. */ }
    }
    return response;
  })());
});
