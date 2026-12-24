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

// Firefox and other players without audioTracks use the same MP4 and byte
// ranges. In the response only, mark the English trak as padding and enable
// the Japanese track. No change to the original file or the buffered bytes.
function japaneseAudio(response, layout, start, end) {
  if (!response.ok || !response.body) return response;
  const [size, english, japanese] = layout.split(',').map(Number);
  if (![size, english, japanese].every(Number.isSafeInteger) ||
      english < 8 || japanese <= english + 4 || japanese >= Math.min(size, 16 * 1024 * 1024)) {
    throw new Error('Invalid audio track layout');
  }
  const partial = response.status === 206;
  const first = !partial ? 0 : start ?? Math.max(0, size - end);
  const length = Number(response.headers.get('Content-Length'));
  if (first > japanese || first + length <= english) return response;
  if (!length || first + length > size || (!partial && length !== size) ||
      (partial && end == null && first + length !== size && !response.headers.has('Content-Range'))) {
    throw new Error('Audio track layout does not match this file');
  }
  const headers = new Headers(response.headers);
  // S3 may expose Content-Length but hide Content-Range from CORS clients.
  if (partial) headers.set('Content-Range', `bytes ${first}-${first + length - 1}/${size}`);
  headers.set('Cache-Control', 'no-store');
  headers.delete('ETag');
  let offset = first;
  const body = response.body.pipeThrough(new TransformStream({
    transform(bytes, controller) {
      const limit = offset + bytes.length;
      for (let pos = Math.max(english, offset); pos < Math.min(english + 4, limit); pos++) {
        if (bytes[pos - offset] !== 'trak'.charCodeAt(pos - english)) throw new Error('Unexpected audio header');
        bytes[pos - offset] = 'free'.charCodeAt(pos - english);
      }
      if (japanese >= offset && japanese < limit) {
        if (bytes[japanese - offset] !== 2) throw new Error('Unexpected audio flags');
        bytes[japanese - offset] = 3;
      }
      offset = limit;
      controller.enqueue(bytes);
    }
  }));
  return new Response(body, { status: response.status, headers });
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Only native video requests may use buffered data. The player's own
  // prefetches always go to the network, even when they include Range.
  const layout = url.searchParams.get('op_jpn');
  const buffered = event.clientId && !directVideoClients.has(event.clientId);
  if ((buffered || layout) && request.destination === 'video' &&
      url.origin === 'https://one-pace.s3.us-east-2.amazonaws.com' && url.pathname.endsWith('.mp4')) {
    const value = request.headers.get('Range');
    const range = value == null ? null : /^bytes=(\d*)-(\d*)$/i.exec(value);
    if (value != null && (!range || (!range[1] && !range[2]))) return;
    const start = !range ? 0 : range[1] ? Number(range[1]) : null;
    const end = range?.[2] ? Number(range[2]) : null;
    const source = buffered ? videoRange(event, start, end).catch(() => null)
      .then(response => response || fetch(request)) : fetch(request);
    event.respondWith(layout ? source.then(response => japaneseAudio(response, layout, start, end)) : source);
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
