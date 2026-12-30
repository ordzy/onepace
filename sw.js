importScripts('./version.js');
const PREFIX = 'one-pace-';
const CACHE = PREFIX + ONE_PACE_VERSION;
const DOCUMENTS = ['./', './index.html'].map(path => new URL(path, self.location.href).href);
const OFFLINE = new URL('./offline.html', self.location.href).href;
const VERSION = new URL('./version.js', self.location.href).href;
const SHELL = [
  ...DOCUMENTS, OFFLINE, VERSION, './styles.css', './offline.js', './ambilight.js', './app.js', './data.json',
  './manifest.webmanifest', './assets/logo.svg', './assets/vendor/supabase-2.121.0.js',
  './assets/icon-192.png', './assets/icon-512.png', './assets/apple-touch-icon.png',
  './assets/caption-preview.jpg', './assets/favicon.svg', './assets/fonts/geist-latin.woff2'
];
const shellUrls = new Set(SHELL.map(path => new URL(path, self.location.href).href));

function refreshShell(cache, signal) {
  return cache.addAll([...shellUrls].map(url => new Request(url, { cache: 'reload', signal })));
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Keep the HTML, script and catalog from the same release.
    await refreshShell(cache);
    await self.skipWaiting();
  })());
});

// Check the release on every launch. Only a changed release needs another
// full catalog and script download. Keep the last complete set on update failure.
async function navigate(request, cache) {
  const read = url => cache.match(url).catch(() => null);
  const page = async url => {
    const response = await read(url) || await read(DOCUMENTS[0]);
    // Static hosts can redirect index.html and offline.html to shorter paths.
    if (response?.redirected) return new Response(response.body, { headers: response.headers });
    return response || fetch(request);
  };
  if (self.navigator?.onLine === false) return page(OFFLINE);
  const controller = new AbortController();
  const { signal } = controller;
  let timeout = setTimeout(() => controller.abort(), 3500);
  try {
    // Keep the query on the address bar for the page's auth callback, but never
    // send it to the version check or store a navigation under a private URL.
    const url = new URL(request.url);
    const documentUrl = url.origin + url.pathname;
    const response = await fetch(VERSION, { cache: 'no-store', signal });
    if (!response.ok) return page(documentUrl);
    const version = await response.text();
    if (!/^\s*const ONE_PACE_VERSION\s*=\s*['"][\w.-]+['"];?\s*$/.test(version)) return page(OFFLINE);
    const cached = await read(VERSION);
    if (await cached?.text() !== version) {
      clearTimeout(timeout);
      timeout = setTimeout(() => controller.abort(), 8000);
      try { await refreshShell(cache, signal); } catch { /* The old app remains usable. */ }
    }
    return page(documentUrl);
  } catch {
    return page(OFFLINE);
  } finally {
    clearTimeout(timeout);
  }
}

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
      // Give an active buffer time to answer even if the tab is busy.
      timeout = setTimeout(() => resolve(null), 5000);
      channel.port1.onmessage = e => resolve(e.data);
      client.postMessage({ type: 'video-range', url: event.request.url, start, end, full: !event.request.headers.has('Range') }, [channel.port2]);
    });
    if (start != null && reply?.networkEnd >= start && event.request.mode === 'cors') {
      const headers = new Headers(event.request.headers);
      headers.set('Range', `bytes=${start}-${reply.networkEnd}`);
      return fetch(event.request, { headers });
    }
    if (!reply?.data?.size) return null;
    const { data, size } = reply;
    const first = reply.start ?? start;
    const partial = event.request.headers.has('Range');
    if (!partial && data.size !== size) return null;
    const headers = {
      'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
      'Content-Length': String(data.size), 'Cache-Control': 'no-store'
    };
    if (partial) headers['Content-Range'] = `bytes ${first}-${first + data.size - 1}/${size}`;
    return new Response(data, { status: partial ? 206 : 200, headers });
  } finally {
    clearTimeout(timeout);
    channel.port1.close();
  }
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Only native video requests may use buffered data. The player's own
  // prefetches always go to the network, even when they include Range.
  if (request.destination === 'video' && url.origin === 'https://one-pace.s3.us-east-2.amazonaws.com' &&
      url.pathname.endsWith('.mp4')) {
    // An older, already open tab may still request the former alternate track.
    if (url.searchParams.has('op_jpn')) {
      url.searchParams.delete('op_jpn');
      url.pathname = '/japanese' + url.pathname;
      event.respondWith(fetch(url.href, { headers: request.headers }));
      return;
    }
    if (!event.clientId || directVideoClients.has(event.clientId)) return;
    const value = request.headers.get('Range');
    const range = value == null ? null : /^bytes=(\d*)-(\d*)$/i.exec(value);
    if (value != null && (!range || (!range[1] && !range[2]))) return;
    const start = !range ? 0 : range[1] ? Number(range[1]) : null;
    const end = range?.[2] ? Number(range[2]) : null;
    event.respondWith(videoRange(event, start, end).catch(() => null)
      .then(response => response || fetch(request)));
    return;
  }
  if (request.headers.has('Range')) return;
  if (url.origin !== self.location.origin) return;
  const navigation = request.mode === 'navigate' && DOCUMENTS.includes(url.origin + url.pathname);
  if (url.search && !navigation) return;
  const posters = new URL('./assets/posters/', self.location.href);
  if (!navigation && !shellUrls.has(url.href) && !url.href.startsWith(posters.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE).catch(() => null);
    if (cache && navigation) return navigate(request, cache);
    const cached = await cache?.match(request).catch(() => null);
    if (cached) return cached;
    const response = await fetch(request);
    if (cache && response.status === 200 && response.headers.get('Content-Type')?.startsWith('image/')) {
      try { await cache.put(request, response.clone()); } catch { /* Quota exhausted. */ }
    }
    return response;
  })());
});
