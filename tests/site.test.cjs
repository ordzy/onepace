const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').trim();
const catalog = JSON.parse(read('data.json'));
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const hidden = node => node.classList.contains('hidden');

function chooseColumns(w, count) {
  const picker = w.document.querySelector('.cols-select');
  picker.value = String(count);
  picker.dispatchEvent(new w.Event('change', { bubbles: true }));
}

async function site(t, hash = '#/', setup = () => {}) {
  const errors = [];
  const console = new VirtualConsole();
  console.on('jsdomError', err => errors.push(err.message));
  const dom = new JSDOM(read('index.html'), {
    url: 'https://test.invalid/' + hash, pretendToBeVisual: true,
    runScripts: 'outside-only', virtualConsole: console
  });
  const w = dom.window, doc = w.document, $ = id => doc.getElementById(id);
  t.after(() => {
    w.close();
    assert.deepEqual(errors, []);
  });
  w.fetch = async (url, options) => {
    if (url === 'data.json') return { ok: true, json: async () => catalog };
    if (options?.method === 'HEAD' && url.endsWith('.mp4')) {
      const live = catalog.arcs.some(a => a.season >= 21 && a.season <= 33 && a.episodes.some(e => e.url === url));
      return { ok: live, status: live ? 200 : 403 };
    }
    return { ok: false, status: 404 };
  };
  w.scrollTo = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};
  const video = $('video');
  const emit = type => video.dispatchEvent(new w.Event(type));
  let paused = true;
  Object.defineProperties(video, {
    currentSrc: { get() { return this.src; } },
    duration: { value: 1500, configurable: true },
    paused: { get: () => paused }
  });
  video.load = () => { paused = true; video.currentTime = 0; };
  video.play = async () => { paused = false; emit('play'); };
  video.pause = () => { paused = true; emit('pause'); };
  const bar = $('player-progress');
  bar.getBoundingClientRect = () => ({ left: 0, width: 1500 });
  bar.setPointerCapture = bar.releasePointerCapture = () => {};
  const pointer = (type, clientX) => bar.dispatchEvent(new w.MouseEvent(type, { clientX, bubbles: true }));
  const key = name => doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: name, cancelable: true }));
  setup(w);
  w.eval(read('offline.js') + '\n' + read('version.js') + '\n' + read('ambilight.js') + '\n' + read('app.js'));
  await tick();
  return { w, doc, $, video, emit, pointer, key };
}

test('catalog has distinct episode/language rows, valid posters and routes', async t => {
  const { w, doc } = await site(t);
  assert.equal(new Set(catalog.arcs.map(a => a.season)).size, catalog.arcs.length);
  const links = [...doc.querySelectorAll('.arc-card')];
  assert.equal(links.length, catalog.arcs.length);
  for (const [index, arc] of catalog.arcs.entries()) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', arc.poster)));
    assert.equal(links[index].hash, '#/arc/' + arc.season);
    assert.equal(new Set(arc.episodes.map(e => [e.ep, e.lang].join('/'))).size, arc.episodes.length);
    assert.equal(new Set(arc.episodes.map(e => [e.id ?? e.ep, e.lang].join('/'))).size, arc.episodes.length);
    w.renderArc(arc.season);
    assert.equal(doc.querySelectorAll('.ep-card').length, w.uniqueEps(arc));
    assert.ok([...doc.querySelectorAll('.ep-title')].every(el => el.textContent.trim()));
  }
  assert.equal(w.totalEps(), catalog.arcs.reduce((n, a) => n + w.uniqueEps(a), 0));
});

test('each arc probes only its first story episode, including reordered premieres and episode zero', async t => {
  const requests = [];
  const { w, $ } = await site(t, '#/', w => {
    const original = w.fetch;
    w.fetch = (url, options) => {
      if (url.endsWith('.mp4')) requests.push({url, options});
      return original(url, options);
    };
  });
  assert.equal(requests.length, catalog.arcs.length);
  assert.ok(requests.every(r => r.options.method === 'HEAD' && r.options.cache === 'no-store'));
  const urls = requests.map(r => r.url);
  for (const arc of catalog.arcs) {
    const linked = arc.episodes.filter(ep => ep.url);
    assert.equal(new Set(linked.map(ep => ep.ep)).size, w.uniqueEps(arc));
    assert.ok(urls.includes(linked.find(ep => ep.ep === 1).url));
  }
  for (const file of ['RD01', 'LRLL01', 'PW02', 'DR02', 'WC01', 'EG01']) {
    assert.ok(urls.some(url => url.endsWith('/' + file + '.mp4')));
  }
  assert.equal($('availability-1').textContent, 'Unavailable');
  assert.equal($('availability-33').textContent, '');
  w.renderArc(1);
  w.renderHome();
  assert.equal(requests.length, catalog.arcs.length);
});

test('a missing premiere disables the entire arc and rejects bookmarks without dropping progress', async t => {
  const {w, video, doc} = await site(t, '#/watch/1/3/Dub', w => {
    w.localStorage.setItem('onepace.continueWatching.guest', JSON.stringify({
      '1:3:Dub': { season:1, ep:3, lang:'Dub', time:120, duration:600 }
    }));
  });
  assert.equal(w.location.hash, '#/arc/1');
  assert.equal(video.getAttribute('src'), null);
  assert.equal(doc.querySelector('.ep-play, .cw-resume'), null);
  assert.equal(w.getCW()['1:3:Dub'].time, 120);
  w.renderHome();
  assert.equal(doc.querySelector('.cw-card'), null);
});

test('a delayed premiere refreshes an open episode and preserves the language filter', async t => {
  let finish;
  const {w, doc} = await site(t, '#/arc/8', w => {
    const original = w.fetch;
    w.fetch = (url, options) => url.endsWith('/LT01.mp4')
      ? new Promise(resolve => { finish = resolve; }) : original(url, options);
  });
  w.setLangFilter(8, 'Dub');
  w.openEpisode(2, 'Dub');
  assert.equal(doc.querySelector('.ep-modal-actions button').disabled, true);
  finish({ok:true,status:200});
  await tick();
  assert.equal(doc.querySelector('.filter-btn.active').dataset.lang, 'Dub');
  assert.equal(doc.querySelectorAll('.ep-play').length, 3);
  assert.match(doc.querySelector('.ep-modal-actions button').textContent, /Play/);
  w.openEpisode(2, 'Sub');
  assert.equal(doc.querySelector('.ep-modal-actions button').disabled, true);
});

test('a newly available arc plays from a bookmark without waiting on unrelated probes', async t => {
  let finish;
  const {video, w} = await site(t, '#/watch/36/21/Dub', w => {
    const original = w.fetch;
    w.fetch = (url, options) => {
      if (url.endsWith('/RD01.mp4')) return new Promise(resolve => { finish = resolve; });
      if (url.endsWith('/Egghead/EG01.mp4')) return Promise.resolve({ok:true,status:200});
      return original(url, options);
    };
  });
  assert.match(video.src, /Egghead\/EG21\.mp4$/);
  assert.equal(w.location.hash, '#/watch/36/21/Dub');
  finish({ok:false,status:404});
  await tick();
});

test('Egghead uses the uploaded EG keys for playback, captions and previews through Ginny', async t => {
  const requests = [];
  const {w, doc, $, video, emit} = await site(t, '#/arc/36', w => {
    const original = w.fetch;
    w.localStorage.setItem('onepace.captions', 'on');
    w.fetch = (url, options) => {
      requests.push(String(url));
      if (options?.method === 'HEAD' && url.endsWith('/Egghead/EG01.mp4')) return {ok:true,status:200};
      return original(String(url), options);
    };
  });
  const cards = [...doc.querySelectorAll('.ep-card')];
  assert.equal(cards.length, 23);
  const arc = catalog.arcs.find(a => a.name === 'Egghead');
  for (const [i, ep] of arc.episodes.entries()) {
    assert.equal(ep.ep, i + 1);
    assert.ok(ep.url.endsWith('/Egghead/EG' + String(i + 1).padStart(2, '0') + '.mp4'));
  }
  cards[20].querySelector('.ep-quick-play').click();
  for (const [number, title, anime] of [[22, 'Kuma Bear', 1129], [23, 'Ginny', 1131]]) {
    $('btn-next').click();
    emit('loadedmetadata');
    assert.equal($('player-episode').textContent, `Episode ${number} "${title}"`);
    assert.ok(video.src.endsWith(`/Egghead/EG${number}.mp4`));
    assert.ok(video.querySelector('track').src.endsWith(`/subtitles/Egghead/EG${number}.en.vtt`));
    assert.ok(requests.some(url => url.endsWith(`/previews/Egghead/EG${number}/manifest.json`)));
    $('sync-input').value = String(anime);
    w.findSyncEpisode();
    assert.ok($('sync-result').querySelector('.btn-primary').getAttribute('onclick').includes(`playEpisode(36, ${number},`));
  }
  assert.ok($('btn-next').disabled);
});

test('network failures preserve last known availability and reconnect discovers new uploads', async t => {
  const {w, $, video} = await site(t);
  const original = w.fetch;
  w.fetch = async () => { throw new Error('offline'); };
  w.dispatchEvent(new w.Event('online'));
  await tick();
  assert.equal($('availability-33').textContent, '');
  assert.equal($('availability-34').textContent, 'Unavailable');
  w.fetch = (url, options) => url.endsWith('/RE01.mp4') ? {ok:true,status:200} : original(url, options);
  w.dispatchEvent(new w.Event('online'));
  await tick();
  assert.equal($('availability-34').textContent, '');
  w.playEpisode(34, 3, 'Dub');
  assert.match(video.src, /Reverie\/RE03\.mp4$/);
});

test('blocked storage still allows guest progress and grid changes', async t => {
  const { w, video, emit, $ } = await site(t, '#/', w => {
    Object.defineProperty(w, 'localStorage', { get() { throw new Error('blocked'); } });
  });
  chooseColumns(w, 4);
  w.playEpisode(24, 1, 'Dub');
  emit('playing');
  assert.equal(w.getCW()['24:1:Dub'].time, 1);
  video.currentTime = 300;
  emit('pause');
  assert.equal(w.getCW()['24:1:Dub'].time, 300);
  assert.equal($('player-title').textContent.includes('Impel Down'), true);
});

test('refresh preserves a typed search and a responsive saved grid', async t => {
  const { w, $, doc } = await site(t, '#/', w => w.localStorage.setItem('gridCols', '10'));
  const input = $('arc-search');
  input.focus();
  input.value = 'sabaody';
  w.refreshContinueWatching();
  assert.equal(doc.activeElement, $('arc-search'));
  assert.equal($('arc-search').value, 'sabaody');
  assert.equal([...doc.querySelectorAll('.arc-card')].filter(c => c.style.display !== 'none').length, 2);
  Object.defineProperty($('arc-grid'), 'clientWidth', { value: 300 });
  w.dispatchEvent(new w.Event('resize'));
  assert.equal($('arc-grid').style.getPropertyValue('--cols'), '2');
});

test('bad routes recover and browser Back stops playback after multiple episodes', async t => {
  const { w, $, video } = await site(t, '#/watch/999/1/Dub');
  assert.ok($('arc-grid'));
  w.playEpisode(24, 1, 'Dub');
  w.playIndex(2);
  assert.equal(w.location.hash, '#/watch/24/3/Dub');
  const changed = new Promise(resolve => w.addEventListener('hashchange', resolve, { once: true }));
  w.history.back();
  await changed;
  assert.ok(video.paused && !video.hasAttribute('src'));
  assert.ok(hidden($('player-overlay')));
  assert.ok($('arc-grid'));
});

test('deep link resumes once, overview leaves playback running, settings stay consistent', async t => {
  const { w, video, emit, $, doc, key } = await site(t, '#/watch/24/1/Dub', w => {
    w.localStorage.setItem('onepace.continueWatching.guest', JSON.stringify({
      '24:1:Dub': { season: 24, ep: 1, lang: 'Dub', time: 123, duration: 1500 }
    }));
  });
  emit('loadedmetadata');
  assert.equal(video.currentTime, 123);
  key('c');
  assert.ok(!hidden($('overview-panel')));
  assert.match($('overview-body').textContent, /Resume at 2:03/);
  assert.ok(!video.paused);
  key('Escape');
  assert.ok(hidden($('overview-panel')) && !hidden($('player-overlay')));
  assert.equal(video.currentTime, 123);
  assert.ok(!video.paused);
  $('btn-settings').click();
  $('playback-speed').value = '1.5';
  $('playback-speed').dispatchEvent(new w.Event('input'));
  key('Escape');
  assert.ok(hidden($('settings-menu')) && !hidden($('player-overlay')));
  w.playIndex(1);
  emit('loadedmetadata');
  assert.equal(video.playbackRate, 1.5);
  key('ArrowRight');
  assert.equal(video.currentTime, 7.5);
  $('btn-skip-intro').click();
  assert.equal(video.currentTime, 150);
});

test('hovering the info button shows full details while preserving the vignette and autoplay', async t => {
  const { w, doc, $, video, emit } = await site(t, '#/watch/24/1/Dub');
  const style = doc.createElement('style');
  style.textContent = read('styles.css');
  doc.head.append(style);
  const button = $('player-overview'), panel = $('overview-panel');
  const pointer = (target, type, pointerType = 'mouse') =>
    target.dispatchEvent(Object.assign(new w.Event(type, { bubbles: type === 'pointerdown' || type === 'click' }), { pointerType }));
  emit('loadedmetadata');
  pointer(button, 'pointerenter');
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.ok(!hidden(panel) && $('player-info').inert && !video.paused);
  const ep = catalog.arcs.find(arc => arc.season === 24).episodes[0];
  for (const detail of [ep.title, ep.description, 'Dub audio', ep.anime, ep.manga]) {
    assert.ok(panel.textContent.includes(detail), detail);
  }
  assert.ok(panel.querySelector('img'));
  for (const selector of ['.player-topbar', '.player-controls']) {
    assert.ok(w.getComputedStyle(doc.querySelector(selector)).backgroundImage.includes('gradient'));
  }
  pointer(button, 'click');
  pointer(button, 'pointerleave');
  assert.ok(!hidden(panel));
  video.currentTime = 1496;
  emit('timeupdate');
  assert.ok(!hidden($('autoplay')));
  pointer($('overview-wrap'), 'pointerleave');
  assert.ok(hidden(panel));
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  pointer(button, 'click');
  assert.ok(hidden(panel));
  video.pause();
  pointer(button, 'click', 'touch');
  assert.ok(!hidden(panel) && video.paused);
  pointer(video, 'pointerdown', 'touch');
  assert.ok(hidden(panel) && video.paused);
  pointer(button, 'pointerenter');
  w.playIndex(1);
  assert.ok(hidden(panel));
});

test('yellow scrubber sections track intro and outro timing across duration and episode changes', async t => {
  const { w, $, video, emit, pointer } = await site(t, '#/watch/29/1/Dub', w => {
    w.localStorage.setItem('onepace.intro', 'off');
  });
  const intro = $('progress-intro'), outro = $('progress-outro');
  // The track layers paint in DOM order, so played progress covers both markers.
  const layers = [...$('player-progress').children];
  for (const marker of [intro, outro]) {
    assert.ok(layers.indexOf($('buffer-ahead')) < layers.indexOf(marker));
    assert.ok(layers.indexOf(marker) < layers.indexOf($('progress-played')));
  }
  function range(node, start, end) {
    assert.ok(!hidden(node));
    assert.ok(Math.abs(parseFloat(node.style.left) * video.duration / 100 - start) < 0.001);
    assert.ok(Math.abs(parseFloat(node.style.width) * video.duration / 100 - (end - start)) < 0.001);
  }
  assert.ok(hidden(intro) && hidden(outro));
  Object.defineProperty(video, 'duration', { value: 1865.13 });
  emit('loadedmetadata');
  range(intro, 0, 113.213);
  range(outro, 1775.7, video.duration);
  Object.defineProperty(video, 'duration', { value: 1500 });
  emit('durationchange');
  range(intro, 0, 113.213);
  assert.ok(hidden(outro));
  w.playEpisode(24, 1, 'Dub');
  assert.ok(hidden(intro) && hidden(outro));
  emit('loadedmetadata');
  pointer('pointerdown', 100);
  pointer('pointerup', 100);
  range(intro, 63.5, 212);
  assert.ok(hidden(outro));
  assert.equal(video.currentTime, 100);
  Object.defineProperty(video, 'duration', { value: NaN });
  emit('durationchange');
  assert.ok(hidden(intro) && hidden(outro));
});

test('scrubbing commits once and never saves a canceled position', async t => {
  const { w, video, emit, pointer, $ } = await site(t, '#/watch/24/1/Dub');
  emit('loadedmetadata');
  emit('playing');
  video.currentTime = 87;
  pointer('pointerdown', 800);
  pointer('pointermove', 1499);
  assert.equal(video.currentTime, 87);
  assert.equal($('progress-time').textContent, '24:59');
  assert.ok(hidden($('progress-thumbnail')));
  pointer('pointercancel', 1499);
  assert.equal(video.currentTime, 87);
  pointer('pointerdown', 850);
  pointer('pointerup', 900);
  emit('seeked');
  assert.equal(w.getCW()['24:1:Dub'].time, 900);
  assert.equal($('player-progress').getAttribute('aria-valuenow'), '60');
});

test('media errors offer retry and preserve playback position', async t => {
  const { video, emit, $ } = await site(t, '#/watch/24/1/Dub');
  emit('playing');
  video.currentTime = 220;
  video.pause();
  emit('error');
  assert.ok(hidden($('player-loading')) && !hidden($('player-error')));
  $('player-retry').click();
  emit('loadedmetadata');
  assert.ok(hidden($('player-error')));
  assert.equal(video.currentTime, 220);
});

test('an interrupted stream retries once at the playhead with captions, speed and CORS intact', async t => {
  const { video, emit, $, w } = await site(t, '#/watch/24/1/Dub');
  const original = new URL(video.src);
  const warnings = [];
  w.console.warn = (...args) => warnings.push(args);
  emit('loadedmetadata');
  emit('playing');
  $('english-captions').click();
  $('playback-speed').value = '1.5';
  $('playback-speed').dispatchEvent(new w.Event('input'));
  video.currentTime = 372.625;
  emit('seeked');
  emit('abort');
  assert.equal(video.src, original.href);
  Object.defineProperty(video, 'error', { value: { code: 1, message: 'test cancellation' }, configurable: true });
  emit('error');
  delete video.error;
  const retry = new URL(video.src);
  assert.equal(retry.pathname, original.pathname);
  assert.ok(retry.searchParams.has('op_retry'));
  assert.ok(hidden($('player-error')));
  assert.equal(warnings[0][1].message, 'test cancellation');
  assert.equal(video.crossOrigin, 'anonymous');
  assert.match(video.querySelector('track').src, /ID01.en.vtt$/);
  emit('loadedmetadata');
  emit('playing');
  assert.equal(video.currentTime, 372.625);
  assert.equal(video.playbackRate, 1.5);
  assert.equal(w.getCW()['24:1:Dub'].time, 372.625);
  assert.ok(!video.paused);
  Object.defineProperty(video, 'error', { value: { code: 1 } });
  emit('error');
  assert.equal(video.src, retry.href);
  assert.ok(!hidden($('player-error')));
  assert.match($('player-error').textContent, /Playback was interrupted/);
});

test('interruption recovery respects pause, offline mode and closed players', async t => {
  for (const mode of ['pause', 'offline', 'closed']) {
    const { video, emit, $, w } = await site(t, '#/watch/24/1/Dub');
    emit('loadedmetadata');
    emit('playing');
    if (mode === 'pause') video.pause();
    if (mode === 'offline') Object.defineProperty(w.navigator, 'onLine', { value: false });
    if (mode === 'closed') w.closePlayer(false);
    const src = video.src;
    Object.defineProperty(video, 'error', { value: { code: 1 } });
    emit('error');
    assert.equal(video.src, src);
    assert.equal(hidden($('player-error')), mode === 'closed');
    if (mode === 'pause') assert.ok(video.paused);
    if (mode === 'offline') assert.match($('player-error').textContent, /offline/);
  }
});

test('lookup handles fragments, shared bounds, annotations and invalid input', async t => {
  const { w, $ } = await site(t);
  const lookup = (num, auto = true) => {
    $('sync-input').value = num;
    w.findSyncEpisode(auto);
    return $('sync-result').querySelector('.btn-primary')?.getAttribute('onclick');
  };
  assert.match(lookup(389), /playEpisode\(22, 4,/);
  assert.match(lookup(389, false), /playEpisode\(22, 3,/);
  assert.match(lookup(423), /playEpisode\(24, 2,/);
  assert.match(lookup(424), /playEpisode\(24, 2,/);
  assert.match(lookup(425), /playEpisode\(24, 3,/);
  assert.match(lookup(438), /playEpisode\(24, 6,/);
  assert.match(lookup(388), /playEpisode\(22, 3,/);
  assert.match(lookup(446), /playEpisode\(24, 9,/);
  assert.match(lookup(454), /playEpisode\(25, 1,/);
  assert.match(lookup(312), /playEpisode\(19, 25,/);
  assert.equal(lookup(389.5), undefined);
  assert.match($('sync-result').textContent, /valid episode/);
});

test('AniList only sends credited progress after 97.5% and ignores drag previews', async t => {
  const { w, $, video, emit, pointer } = await site(t, '#/watch/24/1/Dub');
  const writes = [];
  w.fetch = async (url, options) => {
    const { query, variables } = JSON.parse(options.body);
    if (query.includes('mutation')) writes.push(variables.progress);
    return { ok: true, json: async () => ({ data: { Viewer: { name: 'test' },
      Media: { mediaListEntry: { progress: 400 } }, SaveMediaListEntry: { progress: variables?.progress } } }) };
  };
  w.setAniListToken('fake');
  emit('playing');
  video.currentTime = 1462;
  emit('timeupdate');
  pointer('pointerdown', 1499);
  emit('seeked');
  pointer('pointercancel', 1499);
  await tick();
  assert.deepEqual(writes, []);
  const player = $('player-overlay');
  player.classList.add('controls-hidden');
  Object.defineProperty(w.document, 'fullscreenElement', { configurable: true, value: player });
  video.currentTime = 1462.5;
  emit('timeupdate');
  await tick();
  emit('timeupdate');
  await tick();
  assert.deepEqual(writes, [423]);
  assert.match($('sync-notices').lastChild.innerText, /Synced episode 423/);
  assert.equal($('sync-notices').parentNode, $('autoplay').parentNode);
  assert.ok(player.classList.contains('controls-hidden'));
  assert.equal($('toast-container').parentNode, w.document.body);
  delete w.document.fullscreenElement;
  w.closePlayer(false);
  assert.equal($('sync-notices').parentNode, w.document.body);
});

test('account changes clear AniList and never attach an unowned token', async t => {
  let authEvent;
  let updates = 0;
  const { w, $, emit } = await site(t, '#/', w => {
    w.localStorage.setItem('anilist.token', 'unowned');
    w.supabase = { createClient: () => ({
      auth: { onAuthStateChange: fn => { authEvent = fn; }, updateUser: () => { updates++; } },
      from: () => ({select: () => ({eq: async () => ({data: []})})})
    }) };
  });
  authEvent('SIGNED_IN', { user: { id: 'a', user_metadata: { anilistToken: 'a-token' } } });
  w.openSyncModal();
  assert.ok(!hidden($('sync-anilist')));
  w.closeSyncModal();
  w.playEpisode(24, 1, 'Dub');
  emit('playing');
  authEvent('SIGNED_IN', { user: { id: 'b' } });
  await tick(30);
  w.openSyncModal();
  assert.ok(hidden($('sync-anilist')));
  assert.ok(hidden($('player-overlay')));
  assert.equal(Object.keys(w.getCW()).length, 0);
  assert.equal(updates, 0);
});

test('supabase login restores the remote checkpoint before opening a watch link', async t => {
  const { video, emit } = await site(t, '#/watch/24/1/Dub', w => {
    const row = { season: 24, ep: 1, lang: 'Dub', time: 345, duration: 1500, updated_at: new Date().toISOString() };
    w.supabase = { createClient: () => ({
      auth: { onAuthStateChange: fn => fn('INITIAL_SESSION', { user: { id: 'a' } }) },
      from: () => ({select: () => ({eq: async () => ({data: [row]})})})
    }) };
  });
  emit('loadedmetadata');
  assert.equal(video.currentTime, 345);
});

test('a stale remote read cannot restore a removed episode, zero-time rows are untouched', async t => {
  let rows = [1, 2].map(ep => ({
    season: 24, ep, lang: 'Dub', time: ep === 1 ? 345 : 0, duration: 1500,
    updated_at: new Date(1000).toISOString()
  }));
  const removed = [];
  let select = async () => ({ data: rows });
  const { w, doc } = await site(t, '#/', w => {
    w.supabase = { createClient: () => ({
      auth: { onAuthStateChange: fn => fn('INITIAL_SESSION', { user: { id: 'a' } }) },
      from: () => ({
        select: () => ({eq: () => select()}),
        delete: () => ({match: key => ({or: () => ({ select: async () => { removed.push(key.ep); return {data:[key]}; } })})})
      })
    }) };
  });
  assert.equal(doc.querySelectorAll('.cw-card').length, 1);
  let finish;
  select = () => new Promise(resolve => { finish = resolve; });
  const read = w.syncProgressFromDB();
  w.removeCW(24, 1, 'Dub');
  await tick();
  finish({ data: rows });
  await read;
  assert.equal(doc.querySelectorAll('.cw-card').length, 0);
  assert.equal(w.getCW()['24:2:Dub'].time, 0);
  assert.equal(w.getCW()['24:1:Dub'], undefined);
  assert.deepEqual(removed, [1]);
});

test('offline progress survives a reload of older remote data and is flushed on reconnect', async t => {
  const written = [];
  const { w, emit, video } = await site(t, '#/', w => {
    w.supabase = { createClient: () => ({
      auth: { onAuthStateChange: fn => fn('INITIAL_SESSION', { user: { id: 'a' } }) },
      from: () => ({
        select: () => ({eq: async () => ({data: [
          {season: 24, ep: 1, lang: 'Dub', time: 10, updated_at: new Date(5000).toISOString()}
        ]})}),
        upsert: item => ({select: async () => { written.push(item); return { data: [{user_id:'a'}] }; }})
      })
    }) };
  });
  w.playEpisode(24, 1, 'Dub');
  Object.defineProperty(w.navigator, 'onLine', { value: false, configurable: true });
  w.dispatchEvent(new w.Event('offline'));
  emit('playing');
  video.currentTime = 37;
  video.pause();
  assert.equal(w.getCW()['24:1:Dub'].pending, true);
  assert.equal(written.length, 0);
  Object.defineProperty(w.navigator, 'onLine', {value: true});
  w.dispatchEvent(new w.Event('online'));
  await tick();
  assert.equal(written.length, 1);
  assert.equal(written[0].time, 37);
  assert.equal(written[0].user_id, 'a');
  assert.equal(w.getCW()['24:1:Dub'].pending, false);
});

test('OAuth response is removed from history and bound to the initiating profile', async t => {
  for (const [account, fromSettings] of [['a', false], ['b', false], ['a', true]]) {
    const updates = [];
    const { w, $ } = await site(t, '#access_token=fake&token_type=Bearer', w => {
      w.sessionStorage.setItem('onepace.anilist.connect', JSON.stringify({userId:'a',expires:Date.now()+60000,fromSettings,returnTo:'#/arc/24'}));
      w.supabase = { createClient: () => ({
        auth: {
          onAuthStateChange: fn => fn('INITIAL_SESSION', {user:{id:account}}),
          updateUser: async ({data}) => {updates.push(data.anilistToken);return {};}
        },
        from: () => ({select: () => ({eq: async () => ({data: []})})})
      }) };
    });
    await tick();
    assert.equal(w.location.hash, fromSettings ? '#/arc/24' : '#/');
    assert.equal(hidden($('settings-modal')), !fromSettings);
    if (fromSettings) assert.equal($('settings-anilist').textContent, 'Disconnect');
    assert.deepEqual(updates, account === 'a' ? ['fake'] : []);
    assert.equal(w.sessionStorage.getItem('onepace.anilist.connect'), null);
  }
});

test('password recovery uses the password field, while reset only requires the email', async t => {
  let authEvent;
  const { w, $, key } = await site(t, '#/', w => {
    w.supabase = { createClient: () => ({
      auth: { onAuthStateChange: fn => {authEvent = fn;} },
      from: () => ({select: () => ({eq: async () => ({data: []})})})
    }) };
  });
  w.openAuthModal('reset');
  assert.equal($('auth-password').disabled, true);
  authEvent('PASSWORD_RECOVERY', { user: {id:'user'} });
  assert.equal($('auth-password').disabled, false);
  assert.equal($('auth-email').disabled, true);
  key('Escape');
  assert.ok(hidden($('auth-modal')));
});

test('failure to fetch the catalog offers retry instead of showing internal errors', async t => {
  const { $ } = await site(t, '#/', w => {
    w.fetch = async () => { throw new Error('mock internal error'); };
  });
  assert.equal($('splash').querySelector('button').textContent, 'Retry');
  assert.doesNotMatch($('splash').textContent, /internal error/);
});

test('unavailable and out-of-order preview sheets never replace the active image', async t => {
  const { w, video, emit, pointer, $ } = await site(t, '#/watch/24/1/Dub');
  const sheets = [], draws = [];
  const manifest = {version:1, sourceKey:'ImpelDown/ID01.mp4', width:180, height:102, columns:10, rows:10,
    intervalSeconds:5, sheets:['000.jpg','001.jpg','002.jpg']};
  w.fetch = async () => ({ok:true,json:async()=>manifest});
  w.Image = class {
    set src(value) { this.url = value; sheets.push(this); }
    removeAttribute() {}
    loaded() {
      this.complete = true;
      this.naturalWidth = 1800;
      this.naturalHeight = 1020;
      this.onload?.();
    }
  };
  $('progress-thumbnail').getContext = () => ({drawImage: (image,x,y) => draws.push([image.url.split('/').pop(),x,y])});
  emit('loadedmetadata');
  await tick();
  assert.equal(sheets.length, 0);
  pointer('pointermove', 499);
  pointer('pointermove', 500);
  sheets[1].loaded();
  sheets[0].loaded();
  assert.deepEqual(draws, [['001.jpg',0,0]]);
  pointer('pointermove', 499);
  assert.deepEqual(draws.at(-1), ['000.jpg',1620,918]);
  pointer('pointermove', 1500);
  assert.ok(hidden($('progress-thumbnail')));
  sheets[2].loaded();
  assert.deepEqual(draws.at(-1), ['002.jpg',1620,918]);
  assert.equal(video.currentTime, 0);
  w.playIndex(1);
  assert.ok(hidden($('progress-thumbnail')));
});

test('service worker scopes cache cleanup and bypasses video, range and token requests', async () => {
  const listeners = {}, deleted = [], shell = [];
  const self = {
    location: new URL('https://test.invalid/site/sw.js'),
    skipWaiting() {}, clients:{claim() {}},
    addEventListener(name, listener) { listeners[name] = listener; }
  };
  const cache = {addAll: async urls => shell.push(...urls),match: async () => 'cached'};
  const caches = {
    keys: async () => ['different-app','one-pace-old','one-pace-' + read('version.js').split("'")[1]],
    open: async () => cache,
    delete: async key => deleted.push(key)
  };
  require('node:vm').runInNewContext(read('version.js') + '\n' + read('sw.js'), {
    importScripts() {}, self, caches, URL, Request
  });
  for (const name of ['install','activate']) {
    let pending;
    listeners[name]({waitUntil: task => { pending = task; }});
    await pending;
  }
  assert.deepEqual(deleted, ['one-pace-old']);
  for (const asset of ['offline.html', 'offline.js', 'styles.css']) {
    assert.ok(shell.some(request => request.url.endsWith('/' + asset)));
  }
  for (const request of shell) {
    const file = new URL(request.url).pathname.slice('/site/'.length) || 'index.html';
    assert.ok(fs.existsSync(path.join(__dirname, '..', file)));
  }
  const fetchEvent = (file, init) => {
    let result;
    listeners.fetch({request: new Request(new URL(file, self.location), init), respondWith: task => { result = task; }});
    return result;
  };
  assert.equal(await fetchEvent('app.js'), 'cached');
  assert.equal(await fetchEvent('assets/caption-preview.jpg'), 'cached');
  assert.equal(fetchEvent('app.js', {headers:{Range:'bytes=0-20'}}), undefined);
  assert.equal(fetchEvent('video.mp4'), undefined);
  assert.equal(fetchEvent('index.html?code=mock'), undefined);
  assert.equal(fetchEvent('https://other.invalid/app.js'), undefined);
});

test('all playable episodes support direct selection, picker order and intro presets', async t => {
  const { w, video, $, emit } = await site(t, '#/', w => {
    const original = w.fetch;
    w.fetch = (url, opts) => opts?.method === 'HEAD' ? {ok:true, status:200} : original(url, opts);
  });
  let count = 0;
  for (const arc of catalog.arcs) {
    const playable = w.sortedEps({episodes:arc.episodes.filter(e => e.url)}, 'all');
    for (const [i, ep] of playable.entries()) {
      w.playEpisode(arc.season, ep.ep, ep.lang);
      emit('loadedmetadata');
      assert.equal(video.src, ep.url);
      assert.equal($('btn-prev').disabled, i === 0);
      assert.equal($('btn-next').disabled, i === playable.length - 1);
      const button = $('btn-skip-intro');
      assert.equal(hidden(button), ep.intro?.start !== 0);
      if (ep.intro) {
        video.currentTime = ep.intro.start;
        emit('timeupdate');
        button.click();
        assert.equal(video.currentTime, ep.intro.end);
      }
      count++;
    }
    if (playable.length) {
      $('player-episodes').click();
      const list = $('episode-list');
      assert.equal(list.children.length, playable.length);
      const last = playable.at(-1);
      assert.ok(list.querySelector('[aria-current]').textContent.includes(last.title || 'Episode ' + last.ep));
      assert.doesNotMatch($('player-episode').textContent, /"null"/);
      list.querySelector('.episode-details').click();
      assert.ok(!hidden($('episode-preview')));
      list.querySelector('.episode-play').click();
      assert.equal(video.src, playable[0].url);
    }
  }
  assert.ok(count > 0);
});

test('automatic advance and next arc use one watch history entry', async t => {
  const { w, $, emit, video } = await site(t, '#/arc/22');
  w.playEpisode(22, 10, 'Dub');
  const historySize = w.history.length;
  video.currentTime = video.duration - 4;
  emit('timeupdate');
  assert.ok(!hidden($('autoplay')));
  assert.match(video.src, /SA10.mp4$/);
  $('autoplay-play').click();
  assert.match(video.src, /SA11.mp4$/);
  assert.equal(w.continueWatchingItems(w.getCW())[0].ep, 11);
  emit('ended');
  assert.ok(!hidden($('btn-next-arc')));
  $('btn-next-arc').click();
  assert.match(video.src, /AL01.mp4$/);
  assert.equal(w.history.length, historySize);
});

test('zero-volume unmute, disconnected buffered ranges and range-input shortcuts', async t => {
  const { w, video, emit, $ } = await site(t, '#/watch/22/1/Dub');
  video.volume = 0.65;
  emit('volumechange');
  video.volume = 0;
  $('btn-volume').click();
  assert.equal(video.volume, 0.65);
  video.currentTime = 100;
  Object.defineProperty(video, 'buffered', {
    value: {length: 2, start: i => [0,1000][i], end: i => [150,1500][i]}
  });
  emit('progress');
  assert.equal($('progress-buffer').style.width, '10%');
  $('volume').dispatchEvent(new w.KeyboardEvent('keydown', {key:'ArrowRight', bubbles:true}));
  assert.equal(video.currentTime, 100);
});

test('language preference survives playlist building and falls back to playable audio', async t => {
  const { w } = await site(t);
  const choices = [
    {ep:1,lang:'Dub',url:'a'}, {ep:1,lang:'Sub',url:'b'},
    {ep:2,lang:'Dub',url:null}, {ep:2,lang:'Sub',url:'c'}
  ];
  const arc = {episodes:choices};
  assert.equal(w.sortedEps(arc,'all','Sub')[0].lang, 'Sub');
  assert.equal(w.sortedEps(arc,'all')[1].lang, 'Sub');
});

test('a malformed progress cache and invalid stored preferences cannot block startup', async t => {
  const { $, w } = await site(t, '#/', w => {
    w.localStorage.setItem('onepace.continueWatching.guest', JSON.stringify({bad:null}));
    w.localStorage.setItem('viewMode','unknown');
    w.localStorage.setItem('gridCols','0');
    w.localStorage.setItem('onepace.boost','infinity');
  });
  assert.equal($('arc-grid').style.getPropertyValue('--cols'), '6');
  assert.equal(Object.keys(w.getCW()).length,0);
  assert.equal($('boost-value').textContent,'100%');
});

test('manual lookup keeps the focus cycle inside the modal and restores the trigger', async t => {
  const { w, $, doc, key } = await site(t);
  const button = $('nav-links').querySelector('button');
  button.focus();
  w.openSyncModal();
  assert.equal(doc.activeElement, $('sync-input'));
  $('sync-input').value = '74';
  w.findSyncEpisode();
  assert.match($('sync-result').textContent,/Foul Play/);
  $('sync-input').value = '314';
  w.findSyncEpisode();
  assert.match($('sync-result').textContent,/Post-Enies Lobby/);
  key('Escape');
  assert.equal(doc.activeElement, button);
});

test('watched markers survive completion and manual changes stay local to each profile', async t => {
  let session;
  const { w, $, doc, emit, video, pointer } = await site(t, '#/arc/24', w => {
    w.supabase = { createClient: () => ({
      auth: { onAuthStateChange(fn) { session = fn; fn('INITIAL_SESSION', null); } },
      from: () => ({select: () => ({eq: async () => ({data: []})})})
    }) };
  });
  w.playEpisode(24, 1, 'Dub');
  emit('playing');
  video.currentTime = 1462;
  emit('timeupdate');
  pointer('pointerdown', 1490);
  emit('seeked');
  pointer('pointercancel', 1490);
  assert.equal(w.watchedEpisodes().size, 0);
  video.currentTime = 1462.5;
  emit('timeupdate');
  assert.ok(w.watchedEpisodes().has('24:1'));
  video.currentTime = 1500;
  emit('ended');
  $('player-episodes').click();
  assert.match(doc.querySelector('.episode-play .complete').textContent, /Watched/);
  w.closePlayer(false);
  w.renderHome();
  assert.equal(doc.querySelectorAll('.cw-card').length, 1);
  assert.match(doc.querySelector('.cw-number').textContent, /EP 2\//);
  assert.equal(doc.querySelector('.cw-time').textContent, 'Up next');
  assert.match(doc.querySelector('[href="#/arc/24"] .complete').textContent, /1\/\d+ watched/);
  w.renderArc(24);
  w.openEpisode(1, 'Dub');
  const toggle = doc.querySelector('.watch-toggle');
  assert.match(toggle.textContent, /unwatched/);
  toggle.click();
  assert.equal(doc.querySelectorAll('.ep-card .complete').length, 0);
  toggle.click();
  assert.equal(doc.querySelectorAll('.ep-card .complete').length, 1);
  w.closeModal();
  session('SIGNED_IN', {user: {id:'other'}});
  assert.equal(w.watchedEpisodes().size, 0);
  session('SIGNED_OUT', null);
  assert.ok(w.watchedEpisodes().has('24:1'));
});

test('resume and start over override auto-skip in the details and picker', async t => {
  const { w, $, emit, video, doc } = await site(t, '#/arc/24', w => {
    w.localStorage.setItem('onepace.intro', 'auto');
    w.localStorage.setItem('onepace.continueWatching.guest', JSON.stringify({
      '24:2:Dub': {season:24, ep:2, lang:'Dub', time:90, duration:1500}
    }));
  });
  assert.match(doc.querySelector('.ep-card[data-ep="2"]').textContent, /6% played/);
  w.openEpisode(2, 'Dub');
  assert.match($('modal-body').textContent, /Resume at 1:30/);
  assert.match($('modal-body').textContent, /Start over/);
  w.playFromModal(2, 'Dub', true);
  emit('loadedmetadata');
  assert.equal(video.currentTime, 90);
  w.playIndex(0);
  emit('loadedmetadata');
  assert.equal(video.currentTime, 0);
  $('player-episodes').click();
  const row = doc.querySelectorAll('.episode-play')[1];
  assert.match(row.textContent, /6% played/);
  row.click();
  assert.match($('pi-body').textContent, /Resume at 1:30/);
  w.piPlay(2, 'Dub', false);
  emit('loadedmetadata');
  assert.equal(video.currentTime, 0);
  assert.equal(w.getCW()['24:2:Dub'].time, 90);
  emit('playing');
  assert.equal(w.getCW()['24:2:Dub'].time, 1);
});

test('countdown follows the final five real seconds and advances only at the end', async t => {
  const { w, $, key, emit, video } = await site(t, '#/watch/24/1/Dub');
  const remaining = seconds => {
    video.currentTime = video.duration - seconds;
    emit('timeupdate');
  };
  remaining(5.1);
  assert.ok(hidden($('autoplay')));
  remaining(5);
  assert.ok(!hidden($('autoplay')));
  assert.equal($('autoplay-seconds').textContent, '5');
  emit('pause');
  emit('play');
  remaining(2.2);
  assert.equal($('autoplay-seconds').textContent, '3');
  remaining(0.1);
  assert.equal($('autoplay-seconds').textContent, '1');
  $('autoplay-cancel').click();
  remaining(0);
  emit('ended');
  assert.match(video.src, /ID01.mp4$/);
  assert.equal(w.getCW()['24:2:Dub'], undefined);
  assert.ok(hidden($('autoplay')));
  remaining(10);
  remaining(3);
  key('Escape');
  remaining(1);
  assert.ok(hidden($('autoplay')) && !hidden($('player-overlay')));
  remaining(10);
  remaining(2);
  assert.ok(!hidden($('autoplay')));
  remaining(6);
  assert.ok(hidden($('autoplay')));
  remaining(1);
  remaining(0);
  assert.match(video.src, /ID01.mp4$/);
  assert.equal(w.getCW()['24:2:Dub'], undefined);
  emit('ended');
  assert.match(video.src, /ID02.mp4$/);
  assert.ok(w.isUpNext(w.getCW()['24:2:Dub']));
  assert.ok(hidden($('autoplay')));
  remaining(2);
  $('btn-next').click();
  assert.match(video.src, /ID03.mp4$/);
  $('pref-autoplay').click();
  remaining(2);
  emit('ended');
  assert.match(video.src, /ID03.mp4$/);
  assert.equal(w.getCW()['24:4:Dub'], undefined);
  assert.ok(hidden($('autoplay')));
  $('pref-autoplay').click();
  assert.ok(!hidden($('autoplay')));
  w.closePlayer(false);
  assert.ok(hidden($('autoplay')));
});

test('autoplay ticks once per real second at slow, fractional and fast playback rates', async t => {
  const { $, emit, video } = await site(t, '#/watch/24/1/Dub');
  for (const rate of [0.5, 1, 1.37, 1.5, 2]) {
    video.playbackRate = rate;
    video.currentTime = video.duration - 5 * rate - 0.1;
    emit('timeupdate');
    assert.ok(hidden($('autoplay')));
    for (let seconds = 5; seconds >= 1; seconds--) {
      video.currentTime = video.duration - seconds * rate;
      emit('timeupdate');
      assert.ok(!hidden($('autoplay')));
      assert.equal($('autoplay-seconds').textContent, String(seconds));
    }
  }
});

test('autoplay follows a temporary speed boost and respects Cancel after release', async t => {
  const { $, emit, video } = await site(t, '#/watch/24/1/Dub');
  const changeRate = rate => { video.playbackRate = rate; emit('ratechange'); };
  video.currentTime = video.duration - 8;
  changeRate(2);
  assert.equal($('autoplay-seconds').textContent, '4');
  changeRate(1);
  assert.ok(hidden($('autoplay')));
  changeRate(2);
  $('autoplay-cancel').click();
  changeRate(1);
  video.currentTime = video.duration - 4;
  emit('timeupdate');
  assert.ok(hidden($('autoplay')));
  emit('ended');
  assert.match(video.src, /ID01.mp4$/);
});

test('player settings persist across loads, respect playable audio and keep manual seeks', async t => {
  const first = await site(t, '#/watch/24/1/Dub');
  first.$('playback-speed').value = '1.5';
  first.$('playback-speed').dispatchEvent(new first.w.Event('input'));
  for (const [id, value] of [['pref-intro', 'auto'], ['pref-audio','Sub']]) {
    first.$(id).value = value;
    first.$(id).dispatchEvent(new first.w.Event('change'));
  }
  first.$('pref-autoplay').click();
  const { w, $, doc, emit, video } = await site(t, '#/watch/24/1/Dub', w => {
    for (const key of Object.keys(first.w.localStorage)) w.localStorage.setItem(key, first.w.localStorage.getItem(key));
  });
  assert.equal($('pref-autoplay').checked, false);
  assert.equal($('pref-audio').value, 'Sub');
  assert.equal($('pref-intro').value, 'auto');
  assert.equal($('playback-speed').value, '1.5');
  assert.equal($('speed-value').textContent, '1.5×');
  const tracks = {episodes:[{ep:1, lang:'Dub', url:'a'}, {ep:1, lang:'Sub', url:'b'}, {ep:2, lang:'Dub', url:'c'}]};
  assert.equal(w.sortedEps(tracks, 'all')[0].lang, 'Sub');
  assert.equal(w.sortedEps(tracks, 'all')[1].lang, 'Dub');
  emit('loadedmetadata');
  assert.equal(video.playbackRate, 1.5);
  assert.equal(video.currentTime, 0);
  video.currentTime = 95;
  emit('seeked');
  emit('timeupdate');
  assert.equal(video.currentTime, 95);
  assert.ok(!hidden($('btn-skip-intro')));
  w.playIndex(1);
  emit('loadedmetadata');
  assert.equal(video.currentTime, 150);
  $('pref-intro').value = 'off';
  $('pref-intro').dispatchEvent(new w.Event('change'));
  w.playIndex(2);
  emit('loadedmetadata');
  assert.equal(video.currentTime, 0);
  assert.ok(hidden($('btn-skip-intro')));
  assert.match($('player-sync').textContent, /device only/);
});

test('player sync stays steady through upload cycles, shows failures and restores detail on pause', async t => {
  let finish, session;
  const { w, $, emit, video } = await site(t, '#/', w => {
    w.supabase = { createClient: () => ({
      auth: { onAuthStateChange(fn) { session = fn; fn('INITIAL_SESSION', {user:{id:'a'}}); } },
      from: () => ({
        select: () => ({eq: async () => ({data: []})}),
        upsert: () => ({select: () => new Promise(resolve => { finish = resolve; })})
      })
    }) };
  });
  assert.equal($('profile-sync').textContent, 'Up to date');
  w.playEpisode(24,1,'Dub');
  emit('playing');
  assert.equal($('player-sync').textContent, 'Syncing…');
  finish({error: new Error('failed')});
  await tick();
  assert.match($('profile-sync').textContent, /Upload failed/);
  assert.equal($('player-sync').dataset.state, 'error');
  assert.match($('player-sync').textContent, /Upload failed/);
  Object.defineProperty(w.navigator,'onLine',{value:false, configurable:true});
  w.dispatchEvent(new w.Event('offline'));
  assert.match($('profile-sync').textContent, /Offline · Upload pending/);
  assert.match($('player-sync').textContent, /Offline/);
  Object.defineProperty(w.navigator,'onLine',{value:true});
  w.dispatchEvent(new w.Event('online'));
  await tick();
  assert.doesNotMatch($('profile-sync').textContent, /Synced at/);
  finish({data:[{user_id:'a'}]});
  await tick();
  assert.match($('profile-sync').textContent, /Synced at/);
  const status = $('player-sync');
  assert.equal(status.textContent, 'Syncing…');
  const observer = new w.MutationObserver(() => assert.fail('Player status changed during a normal upload'));
  observer.observe(status, {childList:true, attributes:true});
  video.currentTime = 12;
  emit('timeupdate');
  assert.equal($('profile-sync').textContent, 'Upload pending');
  const upload = w.flushProgress();
  finish({data:[{user_id:'a'}]});
  await upload;
  observer.disconnect();
  assert.equal(status.textContent, 'Syncing…');
  assert.equal(status.title, 'Continue Watching · Syncing…');
  video.pause();
  assert.match(status.textContent, /Synced at/);
  await video.play();
  assert.equal(status.textContent, 'Syncing…');
  session('SIGNED_OUT', null);
  assert.equal($('profile-sync'), null);
  assert.match($('player-sync').textContent, /device only/);
});

test('a newer remote checkpoint wins a conditional write without reporting an upload', async t => {
  const { w, $, emit } = await site(t, '#/', w => {
    w.supabase = { createClient: () => ({
      auth: { onAuthStateChange: fn => fn('INITIAL_SESSION', {user:{id:'a'}}) },
      from: () => ({
        select: () => ({
          eq: async () => ({data: []}),
          match: () => ({maybeSingle: async () => ({data:{time:120, updated_at:new Date(Date.now()+60000).toISOString()}})})
        }),
        upsert: () => ({select: async () => ({data: []})}),
        update: () => ({match: () => ({or: () => ({select: async () => ({data:[]})})})})
      })
    }) };
  });
  w.playEpisode(24,1,'Dub');
  emit('playing');
  await tick();
  assert.equal(w.getCW()['24:1:Dub'].time, 120);
  assert.equal($('profile-sync').textContent, 'Up to date');
});

test('arc dropdown marks only earlier arcs, preserves resume points and dismisses cleanly', async t => {
  const { w, $, doc, key } = await site(t, '#/arc/23');
  const point = {season:22, ep:1, lang:'Dub', time:45, duration:1500};
  w.setCW({'22:1:Dub':point});
  w.setWatched(24, 1, true);
  $('watch-more').click();
  assert.equal($('watch-more').getAttribute('aria-expanded'), 'true');
  key('Escape');
  assert.ok(hidden($('watch-previous')));
  assert.equal(doc.activeElement, $('watch-more'));
  $('watch-more').click();
  doc.body.click();
  assert.ok(hidden($('watch-previous')));
  $('watch-more').click();
  $('watch-previous').click();
  assert.ok(hidden($('watch-previous')));
  const expected = new Set(['24:1']);
  for (const arc of catalog.arcs.slice(0, 22)) {
    for (const e of arc.episodes) expected.add(arc.season + ':' + e.ep);
  }
  assert.deepEqual(new Set(w.watchedEpisodes()), expected);
  assert.equal(w.getCW()['22:1:Dub'].time, 45);
  assert.equal(doc.querySelectorAll('.ep-card .complete').length, 0);
  w.renderArc(1);
  assert.ok($('watch-more').disabled);
  assert.equal($('watch-arc').textContent, 'Mark arc as unwatched');
  w.renderHome();
  assert.ok(doc.querySelector('[href="#/arc/22"] .complete'));
  assert.equal(doc.querySelector('[href="#/arc/23"] .complete'), null);
});

test('arc and card controls agree with the modal, filters and duplicate audio tracks', async t => {
  const { w, $, doc } = await site(t, '#/arc/8');
  w.setLangFilter(8, 'Dub');
  chooseColumns(w, 1);
  $('watch-arc').click();
  assert.equal(w.watchedEpisodes().size, 3);
  assert.equal(doc.querySelectorAll('.ep-watch[aria-pressed="true"]').length, 3);
  w.setLangFilter(8, 'Sub');
  const card = doc.querySelector('.ep-card');
  const toggle = card.querySelector('.ep-watch');
  assert.equal(toggle.title, 'Mark unwatched');
  toggle.querySelector('path').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  assert.ok(hidden($('ep-modal')));
  assert.equal(w.watchedEpisodes().size, 2);
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal($('watch-arc').textContent, 'Mark arc as watched');
  assert.equal(doc.querySelector('.filter-btn.active').dataset.lang, 'Sub');
  card.querySelector('.ep-body').click();
  assert.ok(!hidden($('ep-modal')));
  doc.querySelector('.watch-toggle').click();
  $('modal-close').click();
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.equal($('watch-arc').textContent, 'Mark arc as unwatched');
  $('watch-arc').click();
  assert.equal(w.watchedEpisodes().size, 0);
  assert.equal($('ep-grid').style.getPropertyValue('--cols'), '1');
  w.renderArc(14);
  w.setLangFilter(14, 'Dub');
  $('watch-arc').click();
  assert.equal(w.watchedEpisodes().size, 21);
});

test('N and B require separate matching presses and ignore held keys and unavailable directions', async t => {
  const { w, $, doc, key, video } = await site(t, '#/watch/24/1/Dub');
  const hint = $('episode-shortcut');
  key('b');
  assert.equal(hint.textContent, '');
  video.currentTime = 50;
  key('n');
  assert.match(hint.textContent, /Press N again to go to the next episode/);
  doc.dispatchEvent(new w.KeyboardEvent('keydown', {key:'n', repeat:true}));
  assert.equal(video.currentTime, 50);
  key('N');
  assert.match(video.src, /ID02.mp4$/);
  assert.equal(hint.textContent, '');
  key('n');
  key('b');
  assert.match(hint.textContent, /Press B again to go to the previous episode/);
  assert.match(video.src, /ID02.mp4$/);
  key('b');
  assert.match(video.src, /ID01.mp4$/);
  key('n');
  key('Escape');
  assert.equal(hint.textContent, '');
  assert.ok(!hidden($('player-overlay')));
  key('n');
  $('btn-next').click();
  assert.match(video.src, /ID02.mp4$/);
  assert.equal(hint.textContent, '');
  key('n');
  assert.match(video.src, /ID02.mp4$/);
  w.playIndex(9);
  key('n');
  assert.equal(hint.textContent, '');
  key('b');
  w.closePlayer(false);
  assert.equal(hint.textContent, '');
});

test('navigation prompt expires after three seconds and interrupts pending autoplay', async t => {
  const { w, $, emit, key, video } = await site(t, '#/watch/24/2/Dub');
  const schedule = w.setTimeout;
  let expire;
  w.setTimeout = (fn, delay, ...args) => {
    if (delay !== 3000) return schedule(fn, delay, ...args);
    expire = fn;
    return 101;
  };
  video.currentTime = video.duration - 4;
  emit('timeupdate');
  assert.ok(!hidden($('autoplay')));
  key('b');
  assert.ok(hidden($('autoplay')));
  expire();
  assert.equal($('episode-shortcut').textContent, '');
  key('b');
  assert.match(video.src, /ID02.mp4$/);
  w.dispatchEvent(new w.Event('blur'));
  assert.equal($('episode-shortcut').textContent, '');
  key('b');
  assert.match(video.src, /ID02.mp4$/);
});

test('speed slider changes playback and seek distance, persists fine steps and resets to 1×', async t => {
  const { w, $, doc, video, key, emit } = await site(t, '#/watch/24/1/Dub', w => {
    w.localStorage.setItem('onepace.speed', '99');
  });
  const slider = $('playback-speed');
  assert.equal(slider.type, 'range');
  assert.equal(slider.value, '1');
  $('btn-settings').click();
  doc.querySelector('[data-sub="speed"]').click();
  slider.value = '1.35';
  slider.dispatchEvent(new w.Event('input', {bubbles:true}));
  assert.equal(video.playbackRate, 1.35);
  assert.equal(video.defaultPlaybackRate, 1.35);
  assert.equal(w.localStorage.getItem('onepace.speed'), '1.35');
  assert.equal($('speed-summary').textContent, '1.35×');
  assert.equal(slider.getAttribute('aria-valuetext'), '1.35×');
  slider.dispatchEvent(new w.KeyboardEvent('keydown', {key:'ArrowRight', bubbles:true}));
  assert.equal(video.currentTime, 0);
  key('ArrowRight');
  assert.equal(video.currentTime, 6.75);
  $('speed-reset').click();
  assert.equal(video.playbackRate, 1);
  assert.equal(slider.value, '1');
  video.currentTime = video.duration - 4;
  emit('timeupdate');
  assert.ok(hidden($('settings-menu')));
  assert.ok(!hidden($('autoplay')));
  assert.match($('autoplay').textContent, /Auto playing in 4…/);
  $('autoplay-cancel').click();
  assert.ok(hidden($('autoplay')));
});

test('Continue Watching prefers the newest checkpoint over five seconds per arc without erasing the others', async t => {
  const {w, doc} = await site(t);
  const item = (season, ep, time, lastWatched) => ({
    season, ep, time, lastWatched, lang:'Dub', duration:1500, title:season + '/' + ep
  });
  const map = {
    '24:1:Dub':item(24,1,120,10), '24:2:Dub':item(24,2,5,30),
    '24:3:Dub':item(24,3,6,20), '23:1:Dub':item(23,1,12,40)
  };
  w.setCW(map);
  w.renderHome();
  const titles = () => [...doc.querySelectorAll('.cw-title')].map(node => node.textContent);
  assert.deepEqual(titles(), ['23/1','24/3']);
  assert.equal(w.getCW()['24:1:Dub'].time,120);
  w.renderArc(24);
  assert.match(doc.querySelector('.cw-resume').textContent,/EP 03/);
  map['24:2:Dub'].time = 5.1;
  w.setCW(map);
  w.renderHome();
  assert.deepEqual(titles(), ['23/1','24/2']);
  map['24:1:Dub'].time = 0;
  map['24:2:Dub'].time = 5;
  map['24:3:Dub'].time = 1;
  w.setCW(map);
  w.renderHome();
  assert.deepEqual(titles(), ['23/1','24/2','24/3']);
});

test('home groups only complete arcs by default and preserves search, layout, counts and opt-out', async t => {
  const {w, $, doc} = await site(t);
  assert.equal($('watched-arcs'), null);
  assert.equal($('separate-watched').checked, true);
  w.renderArc(8);
  $('watch-arc').click();
  w.setWatched(24,1,true);
  w.renderHome();
  assert.equal(doc.querySelectorAll('#watched-grid .arc-card').length, 1);
  const card = doc.querySelector('#watched-grid .arc-card');
  assert.equal(card.hash, '#/arc/8');
  assert.equal(card.querySelector('.arc-name'), null);
  assert.equal(card.querySelector('img').alt, 'Loguetown');
  assert.equal(card.querySelector('.arc-count').textContent, '3 episodes');
  assert.ok(doc.querySelector('#arc-grid [href="#/arc/24"]'));
  assert.equal(doc.querySelectorAll('.arc-card').length, catalog.arcs.length);
  chooseColumns(w, 1);
  for (const id of ['arc-grid', 'watched-grid']) assert.equal($(id).style.getPropertyValue('--cols'), '1');
  for (const term of ['impel','logue']) {
    $('arc-search').value = term;
    $('arc-search').dispatchEvent(new w.Event('input'));
    assert.equal($('watched-arcs').hidden, term === 'impel');
  }
  $('separate-watched').click();
  assert.equal($('watched-arcs'), null);
  assert.equal($('arc-search').value,'logue');
  assert.equal(doc.querySelectorAll('#arc-grid .arc-card').length, catalog.arcs.length);
  const again = await site(t, '#/', next => {
    for (const key of Object.keys(w.localStorage)) next.localStorage.setItem(key, w.localStorage.getItem(key));
  });
  assert.equal(again.$('separate-watched').checked,false);
  assert.equal(again.$('watched-arcs'),null);
  again.$('separate-watched').click();
  assert.ok(again.$('watched-arcs'));
  again.w.renderArc(8);
  again.doc.querySelector('.ep-watch').click();
  again.w.renderHome();
  assert.equal(again.$('watched-arcs'),null);
});

test('opening Sync fetches AniList progress and suggests the next cut at a shared boundary', async t => {
  const { w, $ } = await site(t);
  const calls = [];
  w.fetch = async (url, options) => {
    const {query,variables} = JSON.parse(options.body);
    if (query.includes('mediaListEntry')) calls.push(variables.mediaId);
    return {ok:true, json:async () => ({data:{Viewer:{name:'user'}, Media:{mediaListEntry:{progress:389}}}})};
  };
  w.setAniListToken('example');
  w.openSyncModal();
  await tick();
  assert.equal($('sync-anilist-button'), null);
  assert.deepEqual(calls,[21]);
  assert.equal($('sync-input').value,'389');
  assert.match($('sync-anilist-status').textContent,/episode 389/);
  assert.match($('sync-result').querySelector('.btn-primary').getAttribute('onclick'),/playEpisode\(22, 4,/);
  assert.ok(hidden($('player-overlay')));
});

test('manual input, closing and reopening Sync safely supersede a late AniList lookup', async t => {
  const { w, $ } = await site(t);
  const requests = [];
  w.fetch = async (url, opts) => {
    if (opts.body.includes('Viewer')) return {ok:true,json:async () => ({data:{Viewer:{name:'user'}}})};
    return new Promise(resolve => requests.push(progress => resolve({
      ok:true, json: async () => ({data:{Media:{mediaListEntry:{progress}}}})
    })));
  };
  w.setAniListToken('example');
  w.openSyncModal();
  w.closeSyncModal();
  w.openSyncModal();
  assert.equal(requests.length,2);
  requests[0](389);
  await tick();
  assert.equal($('sync-input').value,'');
  $('sync-input').value = '74';
  $('sync-input').dispatchEvent(new w.Event('input'));
  requests[1](423);
  await tick();
  assert.equal($('sync-input').value,'74');
  w.findSyncEpisode();
  assert.match($('sync-result').textContent,/Foul Play/);
  w.closeSyncModal();
  w.fetch = async () => { throw new Error('offline'); };
  w.openSyncModal();
  await tick();
  assert.match($('sync-anilist-status').textContent,/enter an episode number/);
  assert.equal($('sync-input').disabled,false);
});

test('settings, submenus and the episode list keep both player gradients throughout playback', async t => {
  const { w, $, doc, video } = await site(t, '#/watch/24/1/Dub');
  const style = doc.createElement('style');
  style.textContent = read('styles.css');
  doc.head.append(style);
  assert.match(w.getComputedStyle(doc.body).fontFamily, /Geist/);
  const gradients = () => ['.player-topbar', '.player-controls'].map(selector =>
    w.getComputedStyle(doc.querySelector(selector)).backgroundImage.includes('gradient'));
  assert.deepEqual(gradients(), [true, true]);
  $('btn-settings').click();
  assert.deepEqual(gradients(), [true, true]);
  for (const item of doc.querySelectorAll('.settings-item[data-sub]')) {
    item.click();
    assert.deepEqual(gradients(), [true, true]);
    doc.querySelector('.settings-sub:not(.hidden) .settings-back').click();
    assert.deepEqual(gradients(), [true, true]);
  }
  $('btn-settings').click();
  $('player-episodes').click();
  assert.deepEqual(gradients(), [true, true]);
  $('episode-list').querySelector('.episode-details').click();
  assert.deepEqual(gradients(), [true, true]);
  $('player-episodes').click();
  assert.deepEqual(gradients(), [true, true]);
  assert.equal(video.paused, false);
});

test('speed slider snaps on drag and fine controls reach every hundredth between stops', async t => {
  const {w, $, video, emit} = await site(t, '#/watch/24/1/Dub');
  const slider = $('playback-speed');
  const adjust = (speed, type = 'input') => {
    slider.value = speed;
    slider.dispatchEvent(new w.Event(type, {bubbles:true}));
  };
  assert.equal(slider.step, '0.01');
  slider.dispatchEvent(new w.Event('pointerdown', {bubbles:true}));
  for (const [raw, expected] of [[0.52,0.5],[0.74,0.75],[1.12,1.1],[1.24,1.25],[1.48,1.5],[1.76,1.75],[1.99,2],[1.37,1.37]]) {
    adjust(raw);
    assert.equal(slider.valueAsNumber, expected);
    assert.equal(video.playbackRate, expected);
    assert.equal(video.defaultPlaybackRate, expected);
    assert.equal($('speed-value').textContent, expected + '×');
  }
  w.dispatchEvent(new w.Event('pointerup'));
  adjust(1.24, 'change');
  assert.equal(video.playbackRate, 1.24);
  $('speed-up').click();
  assert.equal(video.playbackRate, 1.25);
  $('speed-up').click();
  assert.equal(video.playbackRate, 1.26);
  $('speed-down').click();
  assert.equal(video.playbackRate, 1.25);
  for (let i = 50; i <= 200; i++) {
    adjust(i / 100);
    assert.equal(video.playbackRate, i / 100);
    assert.equal($('speed-down').disabled, i === 50);
    assert.equal($('speed-up').disabled, i === 200);
  }
  adjust(1.37);
  w.playIndex(1);
  emit('loadedmetadata');
  assert.equal(video.playbackRate, 1.37);
  video.playbackRate = 1;
  emit('playing');
  assert.equal(video.playbackRate, 1.37);
  const again = await site(t, '#/watch/24/2/Dub', next => {
    next.localStorage.setItem('onepace.speed', w.localStorage.getItem('onepace.speed'));
  });
  assert.equal(again.video.playbackRate, 1.37);
  assert.equal(again.$('playback-speed').value, '1.37');
});

test('English dub subtitles load on demand, follow the source, and ignore stale errors', async t => {
  const { w, $, video } = await site(t, '#/watch/24/1/Dub');
  const toggle = $('english-captions');
  assert.equal(video.querySelector('track'), null);
  toggle.click();
  const old = video.querySelector('track');
  assert.equal(old.src, 'https://one-pace.s3.us-east-2.amazonaws.com/subtitles/ImpelDown/ID01.en.vtt');
  assert.equal(old.srclang, 'en');
  assert.equal(w.localStorage.getItem('onepace.captions'), 'on');
  w.playIndex(9);
  const current = video.querySelector('track');
  assert.match(current.src, /ID10\.en\.vtt$/);
  current.dispatchEvent(new w.Event('load'));
  old.dispatchEvent(new w.Event('error'));
  assert.equal($('caption-status').textContent, 'Auto-generated');
  current.dispatchEvent(new w.Event('error'));
  assert.match($('caption-status').textContent,/Unavailable/);
  assert.equal(video.paused, false);
  toggle.click();
  assert.equal(video.querySelector('track'), null);
  toggle.click();
  w.closePlayer(false);
  assert.equal(video.querySelector('track'), null);
});

function enableWano(w) {
  const original = w.fetch;
  w.fetch = (url, opts) => opts?.method === 'HEAD' && url.endsWith('/Wano/WA01.mp4')
    ? {ok:true, status:200} : original(url, opts);
}

test('Wano runs from 1 through 87 without changing the original videos or anime coverage', async t => {
  const { w, doc, $, video, emit } = await site(t, '#/arc/35', enableWano);
  const cards = [...doc.querySelectorAll('.ep-card')];
  const numbers = Array.from({length:87}, (_, i) => i + 1);
  assert.deepEqual(cards.map(c => Number(c.querySelector('.ep-num').textContent)), numbers);
  const arc = catalog.arcs.find(a => a.name === 'Wano');
  for (const [i, episode] of arc.episodes.entries()) {
    const file = i < 63 ? i + 1 : i + 9;
    assert.equal(episode.ep, i + 1);
    assert.equal(episode.id ?? episode.ep, file);
    assert.ok(episode.url.endsWith('/Wano/WA' + String(file).padStart(2, '0') + '.mp4'));
  }
  cards[63].querySelector('.ep-body').click();
  assert.equal(doc.querySelector('.ep-modal-arc').textContent, 'Wano · Episode 64');
  assert.match($('modal-body').textContent, /It's Me, Otama!/);
  $('modal-close').click();
  $('sync-input').value = '1036';
  w.findSyncEpisode(true);
  assert.match($('sync-result').querySelector('.btn-primary').getAttribute('onclick'), /playEpisode\(35, 64,/);
  cards[62].querySelector('.ep-quick-play').click();
  video.currentTime = video.duration - 4;
  emit('timeupdate');
  assert.match($('autoplay-title').textContent, /^EP 64 · It's Me, Otama!/);
  $('autoplay-play').click();
  assert.match(video.src, /\/WA72\.mp4$/);
  assert.equal(w.location.hash, '#/watch/35/ep64/Dub');
  assert.match($('player-episode').textContent, /^Episode 64 "It's Me, Otama!"/);
  assert.equal(w.getCW()['35:72:Dub'].time, 1);
  $('player-episodes').click();
  const rows = [...$('episode-list').querySelectorAll('.episode-play')];
  assert.deepEqual(rows.map(r => Number(r.firstElementChild.textContent)), numbers);
  rows.at(-1).click();
  assert.match(video.src, /\/WA95\.mp4$/);
  assert.equal(w.location.hash, '#/watch/35/ep87/Dub');
  assert.match($('player-episode').textContent, /^Episode 87 "Final Curtain"/);
  assert.ok($('btn-next').disabled);
});

test('Wano respects existing watched flags when choosing the next episode across the old gap', async t => {
  const { w, doc, $ } = await site(t, '#/arc/35', w => {
    enableWano(w);
    w.localStorage.setItem('onepace.continueWatching.guest.watched', JSON.stringify(['35:72', '35:95']));
  });
  const toggle = n => doc.querySelector(`[data-ep="${n}"] .ep-watch`);
  assert.equal(toggle(64).getAttribute('aria-pressed'), 'true');
  assert.equal(toggle(72).getAttribute('aria-pressed'), 'false');
  assert.equal(toggle(87).getAttribute('aria-pressed'), 'true');
  toggle(63).click();
  assert.match($('arc-resume').textContent, /Up next · EP 65/);
  assert.equal(w.getCW()['35:73:Dub'].queuedFrom, '35:63');
  toggle(63).click();
  toggle(64).click();
  toggle(63).click();
  assert.match($('arc-resume').textContent, /Up next · EP 64/);
  toggle(64).click();
  assert.equal(w.getCW()['35:73:Dub'].queuedFrom, '35:72');
  toggle(64).click();
  assert.equal($('arc-resume').textContent, '');
  $('watch-arc').click();
  assert.equal(w.watchedEpisodes().size, 87);
  assert.ok(!w.watchedEpisodes().has('35:64'));
  assert.ok(w.watchedEpisodes().has('35:95'));
});

test('Wano keeps the old 72 bookmark and saved position separate from the new episode 72', async t => {
  const db = syncBackend();
  const connect = w => { enableWano(w); db.connect(w); };
  db.rows.set('shared/35/72/Dub', {user_id:'shared',season:35,ep:72,lang:'Dub',
    time:326,updated_at:new Date(1000).toISOString()});
  const { w, $, doc, video, emit } = await site(t, '#/watch/35/72/Dub', connect);
  emit('loadedmetadata');
  assert.equal(video.currentTime, 326);
  assert.match(video.src, /\/WA72\.mp4$/);
  assert.equal(w.location.hash, '#/watch/35/ep64/Dub');
  assert.match($('player-episode').textContent, /^Episode 64 /);
  emit('playing');
  await tick();
  video.currentTime = 431;
  emit('seeked');
  await w.flushProgress();
  assert.equal(db.rows.get('shared/35/72/Dub').time, 431);
  assert.ok(!db.rows.has('shared/35/64/Dub'));
  w.closePlayer(false);
  w.renderArc(35);
  assert.match(doc.querySelector('.cw-resume').textContent, /EP 64 · 7:11/);
  doc.querySelector('[data-ep="72"] .ep-watch').click();
  await tick();
  assert.equal(db.rows.get('shared/35/80/Watched').time, 1);
  assert.ok(!db.rows.has('shared/35/72/Watched'));
  const other = await site(t, '#/', connect);
  assert.equal(other.doc.querySelector('.cw-number').textContent, 'EP 64/87');
  assert.match(other.doc.querySelector('.cw-card').getAttribute('onclick'), /playEpisode\(35, 64,/);
  other.$('open-history').click();
  const entry = other.doc.querySelector('.history-entry');
  assert.equal(entry.hash, '#/watch/35/ep72/Dub');
  assert.equal(entry.querySelector('small').textContent, 'Wano · Episode 72');
  assert.match(entry.textContent, /Warrior of Science/);
  entry.click();
  await tick(20);
  assert.match(other.video.src, /\/WA80\.mp4$/);
  assert.match(other.$('player-episode').textContent, /^Episode 72 /);
});

test('every published episode has a measured runtime past its intro and outro markers', () => {
  for (const arc of catalog.arcs.filter(a => a.season >= 21 && a.season <= 36)) {
    for (const ep of arc.episodes.filter(e => e.url)) {
      assert.ok(Number.isFinite(ep.duration) && ep.duration > (ep.intro?.end || 0), ep.url);
      assert.ok(ep.duration > (ep.outroStart || 0), ep.url);
    }
  }
});

test('cards and player list use exact timestamps while every overview rounds up once', async t => {
  const { w, $, doc, emit } = await site(t, '#/arc/35', enableWano);
  const card = ep => doc.querySelector(`.ep-card[data-ep="${ep}"]`);
  const runtime = element => element.querySelector('.ep-runtime').textContent;
  assert.equal(runtime(card(1)), '22:48');
  card(1).querySelector('.ep-body').click();
  assert.equal(runtime($('modal-body')), '23 min');
  $('modal-close').click();
  card(77).querySelector('.ep-body').click();
  assert.equal(runtime(card(77)), '20:00');
  assert.equal(runtime($('modal-body')), '20 min');
  $('modal-close').click();
  w.playEpisode(35, 1, 'Dub');
  emit('loadedmetadata');
  $('player-overview').click();
  assert.equal(runtime($('overview-body')), '23 min');
  $('player-episodes').click();
  const rows = $('episode-list').querySelectorAll('li');
  assert.equal(runtime(rows[0]), '22:48');
  rows[48].querySelector('.episode-details').click();
  assert.match($('episode-preview').textContent, /English \/ Japanese audio · 34 min/);
  w.showPlayerInfo(77, 'Dub');
  assert.equal(runtime($('pi-body')), '20 min');
});

test('runtime labels handle hours, unavailable files and legacy resume points without changing Up next', async t => {
  const { w, $, doc } = await site(t, '#/arc/27');
  const last = doc.querySelector('.ep-card[data-ep="8"]');
  assert.equal(last.querySelector('.ep-runtime').textContent, '1:00:10');
  last.querySelector('.ep-body').click();
  assert.equal($('modal-body').querySelector('.ep-runtime').textContent, '61 min');
  $('modal-close').click();
  for (const duration of [0, null, -1, NaN, Infinity, undefined]) {
    assert.equal(w.episodeRuntime({duration}), '');
    assert.equal(w.episodeMetadata({duration, lang:'Dub'}), 'Dub audio');
  }
  const item = { season: 35, ep: 1, lang: 'Dub', time: 123, duration: null };
  assert.equal(w.continueTime(item), '2:03 / 22:48');
  assert.equal(w.continueTime({...item, time:1}), 'Up next');
  assert.equal(item.duration, null);
});

test('Wano exposes English captions across the whole playlist and resumes old Sub bookmarks', async t => {
  const { w, $, video, emit } = await site(t, '#/watch/35/5/Sub', w => {
    enableWano(w);
    w.localStorage.setItem('onepace.continueWatching.guest', JSON.stringify({
      '35:5:Sub': {season:35,ep:5,lang:'Sub',time:345,duration:1500}
    }));
  });
  assert.equal(w.location.hash, '#/watch/35/5/Dub');
  emit('loadedmetadata');
  assert.equal(video.currentTime, 345);
  $('btn-settings').click();
  assert.ok(!hidden($('settings-menu')) && !hidden($('caption-options')));
  $('english-captions').click();
  const arc = catalog.arcs.find(a => a.name === 'Wano');
  for (const [index, episode] of arc.episodes.entries()) {
    assert.equal(episode.lang, 'Dub');
    w.playIndex(index);
    assert.ok(!hidden($('caption-options')));
    assert.equal(video.querySelector('track').src,
      episode.url.replace('/Wano/', '/subtitles/Wano/').replace('.mp4', '.en.vtt'));
  }
});

test('Wano progress shares the original Supabase checkpoint across language label corrections', async t => {
  const db = syncBackend();
  const key = 'shared/35/30/Sub';
  db.rows.set(key, {user_id:'shared',season:35,ep:30,lang:'Sub',time:222,updated_at:new Date(1000).toISOString()});
  const { w, video, emit } = await site(t, '#/arc/35', w => { enableWano(w); db.connect(w); });
  await w.syncProgressFromDB();
  assert.equal(w.getCW()['35:30:Dub'].time, 222);
  w.playEpisode(35, 30, 'Dub', true);
  emit('loadedmetadata');
  assert.equal(video.currentTime, 222);
  emit('playing');
  await tick();
  video.currentTime = 456;
  emit('seeked');
  await w.flushProgress();
  assert.equal(db.rows.get(key).time, 456);
  assert.ok(!db.rows.has('shared/35/30/Dub'));
  w.removeCW(35, 30, 'Dub');
  await tick();
  assert.ok(!db.rows.has(key));
});

test('subtitle appearance updates live, persists and resets without restarting playback', async t => {
  const { w, doc, $, video } = await site(t, '#/watch/24/1/Dub');
  $('english-captions').click();
  const track = video.querySelector('track');
  video.currentTime = 340;
  $('btn-settings').click();
  doc.querySelector('[data-sub="captions"]').click();
  assert.ok(!hidden(doc.querySelector('[data-panel="captions"]')));
  const values = {color:'#ffee00', size:'125', outline:'100', opacity:'0'};
  for (const [key, value] of Object.entries(values)) {
    const control = $('caption-' + key);
    control.value = value;
    control.dispatchEvent(new w.Event('input'));
  }
  const styles = doc.querySelector('head style').textContent;
  assert.match(styles, /#video::cue.*#ffee00.*rgba\(0,0,0,0\).*\* 1\)/);
  assert.match(styles, /-webkit-text-stroke: 0\.12em black; paint-order: stroke fill/);
  const shadows = styles.match(/text-shadow: ([^;]+)/)[1].split(', ');
  assert.ok(shadows.every(shadow => shadow.startsWith('0 0 ')));
  assert.doesNotMatch(styles.split('.caption-sample')[1], /text-shadow/);
  assert.equal($('caption-opacity-value').textContent, '0%');
  assert.equal(video.currentTime, 340);
  assert.equal(video.querySelector('track'), track);
  const again = await site(t, '#/', next => {
    for (const key of Object.keys(w.localStorage)) next.localStorage.setItem(key, w.localStorage.getItem(key));
  });
  for (const [key, value] of Object.entries(values)) assert.equal(again.$('caption-' + key).value, value);
  again.$('caption-reset').click();
  assert.equal(again.$('caption-color').value, '#ffffff');
  assert.equal(again.$('caption-size-value').textContent, '100%');
  assert.equal(again.$('caption-outline').value, '0');
  assert.equal(again.$('caption-opacity-value').textContent, '0%');
});

test('manually completing a cut clears its resume point and queues the next playable cut', async t => {
  const { w, doc, video, emit } = await site(t, '#/arc/24');
  w.setCW({'24:1:Dub':{season:24,ep:1,lang:'Dub',time:750,duration:1500}});
  w.renderArc(24);
  const card = doc.querySelector('.ep-card');
  assert.match(card.textContent, /50% played/);
  card.querySelector('.ep-watch').click();
  assert.match(card.textContent, /100%/);
  assert.doesNotMatch(card.textContent, /50% played/);
  assert.equal(w.getCW()['24:1:Dub'].pct, 100);
  assert.equal(w.getCW()['24:1:Dub'].time, 1500);
  assert.match(doc.querySelector('.cw-resume').textContent, /Up next · EP 02/);
  card.querySelector('.ep-watch').click();
  assert.equal(doc.querySelector('.cw-resume'), null);
  card.querySelector('.ep-watch').click();
  w.renderHome();
  assert.equal(doc.querySelectorAll('.cw-card').length, 1);
  assert.match(doc.querySelector('.cw-number').textContent, /EP 2\//);
  assert.equal(doc.querySelector('.cw-time').textContent, 'Up next');
  w.playEpisode(24,2,'Dub',true);
  emit('loadedmetadata');
  assert.equal(video.currentTime, 0);
});

test('manual completion prefers the latest post-intro position, respecting the longer ID01 intro', async t => {
  const { w, doc } = await site(t, '#/arc/24');
  const item = (ep,time,lastWatched) => ({season:24,ep,lang:'Dub',time,lastWatched,duration:1500});
  const progress = {
    '24:1:Dub':item(1,212,400), '24:2:Dub':item(2,900,500), '24:3:Dub':item(3,150,300),
    '24:4:Dub':item(4,151,200), '24:5:Dub':item(5,400,100)
  };
  w.setCW(progress);
  w.openEpisode(2,'Dub');
  assert.match(doc.querySelector('.ep-modal-actions').textContent, /Resume/);
  doc.querySelector('.watch-toggle').click();
  assert.doesNotMatch(doc.querySelector('.ep-modal-actions').textContent, /Resume/);
  assert.match(doc.querySelector('.cw-resume').textContent, /EP 04 · 2:31/);
  assert.equal(w.getCW()['24:4:Dub'].lastWatched, 200);
  w.closeModal();
  w.renderHome();
  assert.equal(doc.querySelectorAll('.cw-card').length, 1);
  assert.match(doc.querySelector('.cw-number').textContent, /EP 4\//);
});

test('manual completion skips watched cuts, crosses arcs and stops at unavailable videos', async t => {
  const { w, doc } = await site(t, '#/arc/23');
  w.setWatched(23,5,true);
  doc.querySelector('[data-ep="4"] .ep-watch').click();
  w.renderHome();
  assert.match(doc.querySelector('.cw-card').getAttribute('onclick'), /playEpisode\(24, 1,/);
  for (const [season, number, next] of [[24,10,25],[25,1,26],[26,17,27],[27,8,28],[28,3,29],[29,24,30],[30,22,31],[31,48,32],[32,10,33],[33,39,null]]) {
    w.renderArc(season);
    doc.querySelector('[data-ep="' + number + '"] .ep-watch').click();
    w.renderHome();
    if (next) assert.ok(doc.querySelector('.cw-card').getAttribute('onclick').includes('playEpisode(' + next + ', 1,'));
    else assert.equal(doc.querySelectorAll('.cw-card').length, 0);
  }
});

test('AniList receives shared upper bounds in full while deferring isolated excerpts', async t => {
  const { w, video, emit } = await site(t);
  const writes = [];
  w.fetch = async (url, options) => {
    const {query, variables} = JSON.parse(options.body);
    if (query.includes('mutation')) writes.push(variables.progress);
    return {ok:true,json:async () => ({data:{Viewer:{name:'tester'},
      Media:{mediaListEntry:{progress:300}},SaveMediaListEntry:{progress:variables?.progress}}})};
  };
  w.setAniListToken('test');
  for (const [season, ep] of [[21,1],[22,2],[22,3],[23,4],[24,1],[24,2],[24,3],[24,5],[24,8]]) {
    w.playEpisode(season,ep,'Dub');
    emit('playing');
    video.currentTime = 1463;
    emit('timeupdate');
    await tick();
  }
  assert.deepEqual(writes,[339,388,389,417,423,425,432,438,446]);
});

test('signed-in completion clears the old checkpoint without overwriting playback on a second device', async t => {
  const removed = [];
  const inserted = [];
  const row = (ep, time) => ({season:24, ep, lang:'Dub', time, duration:1500,
    updated_at: new Date(10000).toISOString()});
  const { w, doc } = await site(t, '#/arc/24', w => {
    w.supabase = {createClient: () => ({
      auth: {onAuthStateChange: fn => fn('INITIAL_SESSION', {user:{id:'a'}})},
      from: () => ({
        select: () => ({
          eq: async () => ({data:[row(1, 400)]}),
          match: key => ({maybeSingle: async () => ({data:row(key.ep, 353)})})
        }),
        delete: () => ({match: key => ({or: () => ({select: async () => {
          removed.push(key.ep);
          return {data:[key]};
        }})})}),
        upsert: values => ({select: async () => {
          if (Array.isArray(values)) return {data:values};
          inserted.push(values);
          return {data:[]};
        }})
      })
    })};
  });
  doc.querySelector('[data-ep="1"] .ep-watch').click();
  await tick();
  assert.deepEqual(removed,[1]);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].ep,2);
  assert.equal(inserted[0].time,1);
  assert.equal(w.getCW()['24:1:Dub'], undefined);
  assert.equal(w.getCW()['24:2:Dub'].time, 353);
  assert.match(doc.querySelector('[data-ep="1"] .complete').textContent,/100%/);
  assert.match(doc.querySelector('.cw-resume').textContent,/EP 02 · 5:53/);
});

test('Settings replaces the profile AniList action and follows connection and account changes', async t => {
  let authEvent;
  const updates = [];
  const { w, $, doc } = await site(t, '#/', w => {
    w.supabase = {createClient: () => ({
      auth: {
        onAuthStateChange(fn) {
          authEvent = fn;
          fn('INITIAL_SESSION', {user:{id:'a',email:'a@example.com'}});
        },
        updateUser: async ({data}) => { updates.push(data.anilistToken); return {}; }
      },
      from: () => ({select: () => ({eq:async () => ({data:[]})})})
    })};
    w.confirm = () => true;
  });
  $('btn-profile').click();
  assert.doesNotMatch($('profile-menu').textContent, /AniList/);
  $('open-settings').click();
  assert.equal(w.location.hash, '#/');
  assert.ok(hidden($('profile-menu')));
  assert.ok(!hidden($('settings-modal')));
  $('settings-close').click();
  assert.equal(doc.activeElement, $('btn-profile'));
  $('btn-profile').click();
  $('open-settings').click();
  assert.equal($('settings-anilist').textContent, 'Connect');
  assert.ok($('btn-profile').querySelector('#profile-avatar svg'));
  assert.equal($('profile-avatar').querySelector('img'), null);
  const avatar = 'https://example.org/avatar.jpg';
  w.fetch = async (_, opts) => {
    assert.match(JSON.parse(opts.body).query, /avatar \{ medium \}/);
    return {ok:true,json:async () => ({data:{Viewer:{name:'test-user', avatar:{medium:avatar}}}})};
  };
  authEvent('USER_UPDATED',{user:{id:'a',user_metadata:{anilistToken:'test'}}});
  await tick();
  assert.equal($('settings-anilist-user').textContent, 'test-user');
  const photo = $('profile-avatar').querySelector('img');
  assert.equal(photo.src, avatar);
  photo.dispatchEvent(new w.Event('load'));
  assert.equal(photo.hidden, false);
  photo.dispatchEvent(new w.Event('error'));
  assert.equal($('profile-avatar').querySelector('img'), null);
  assert.ok($('profile-avatar').querySelector('svg'));
  w.renderNav();
  assert.equal($('profile-avatar').querySelector('img').src, avatar);
  assert.equal($('settings-anilist').textContent, 'Disconnect');
  $('settings-anilist').click();
  await tick();
  assert.deepEqual(updates, [null]);
  assert.equal($('profile-avatar').querySelector('img'), null);
  assert.ok($('profile-avatar').querySelector('svg'));
  assert.equal($('settings-anilist').textContent, 'Connect');
  authEvent('SIGNED_OUT',null);
  assert.equal($('settings-anilist').textContent, 'Sign in');
  $('settings-anilist').click();
  assert.ok(!hidden($('auth-modal')));
  assert.ok(hidden($('settings-modal')));
  $('auth-close').click();
  assert.ok(!hidden($('settings-modal')));
});

test('Settings carries appearance, library and playback choices across routes and reloads', async t => {
  const { w, $, doc } = await site(t);
  $('open-settings').click();
  const control = name => doc.querySelector('[data-control="' + name + '"]');
  assert.equal(doc.querySelectorAll('#accent-colors button').length,8);
  doc.querySelector('#accent-colors [title="Purple"]').click();
  assert.equal(doc.documentElement.style.getPropertyValue('--accent-rgb'), '168,85,247');
  $('settings-watched').click();
  control('pref-autoplay').click();
  for (const [id,value] of [['pref-intro','auto'],['pref-audio','Sub']]) {
    control(id).value = value;
    control(id).dispatchEvent(new w.Event('change'));
    assert.equal($(id).value, value);
  }
  assert.equal($('pref-autoplay').checked, false);
  $('settings-close').click();
  assert.equal($('separate-watched').checked, false);
  const next = await site(t, '#/settings', win => {
    for (const key of Object.keys(w.localStorage)) win.localStorage.setItem(key,w.localStorage.getItem(key));
  });
  assert.equal(next.doc.querySelector('#accent-colors [aria-pressed="true"]').title,'Purple');
  assert.equal(next.$('settings-watched').checked,false);
  assert.equal(next.doc.querySelector('[data-control="pref-audio"]').value,'Sub');
  assert.equal(next.doc.querySelector('[data-control="pref-autoplay"]').checked,false);
  assert.equal(next.w.location.hash,'#/');
  next.$('settings-close').click();
  next.w.playEpisode(24,1,'Dub',true);
  next.emit('loadedmetadata');
  assert.equal(next.video.currentTime,0);
});

test('caption preview, player and loaded WebVTT cues share style and height', async t => {
  const { w, video, $, doc } = await site(t);
  $('open-settings').click();
  doc.querySelector('[data-control="english-captions"]').click();
  assert.equal(video.querySelector('track'),null);
  for (const [choice, value] of [['size','125'],['color','#ffff00'],['outline','100']]) {
    const button = doc.querySelector('[data-choice="caption-' + choice + '"] [value="' + value + '"]');
    button.click();
    assert.equal(button.getAttribute('aria-pressed'),'true');
    assert.equal($('caption-' + choice).value,value);
  }
  for (const [key,value] of [['opacity',50],['height',26]]) {
    const range = $('settings-' + key);
    range.value = value;
    range.dispatchEvent(new w.Event('input'));
    assert.equal(range.nextElementSibling.textContent, value + '%');
    assert.equal(w.localStorage.getItem('onepace.caption-' + key),String(value));
  }
  assert.match(doc.querySelector('head style').textContent,/bottom: 20\.8%/);
  assert.match(read('styles.css'), /assets\/caption-preview\.jpg/);
  assert.equal(video.querySelector('track'),null);
  $('settings-close').click();
  w.playEpisode(24,2,'Dub',true);
  const track = video.querySelector('track');
  const cues = [{},{}];
  Object.defineProperty(track,'track',{value:{cues}});
  track.dispatchEvent(new w.Event('load'));
  for (const cue of cues) assert.deepEqual(cue,{snapToLines:false,lineAlign:'end',line:79.2});
  $('caption-height').value = '40';
  $('caption-height').dispatchEvent(new w.Event('input'));
  assert.equal(cues[1].line,68);
  assert.equal(video.querySelector('track'),track);
  w.closePlayer(false);
  $('open-settings').click();
  assert.equal($('settings-height').value, '40');
  $('settings-caption-reset').click();
  assert.equal($('settings-height').value,'10');
  assert.equal($('caption-color').value,'#ffffff');
  assert.equal(w.localStorage.getItem('onepace.caption-height'),null);
});

test('Settings opens in place, preserves search and arc filters and restores focus', async t => {
  const { w, $, doc, key } = await site(t);
  const search = $('arc-search');
  search.value = 'Impel';
  search.dispatchEvent(new w.Event('input'));
  let scrolls = 0;
  w.scrollTo = () => scrolls++;
  const length = w.history.length;
  $('open-settings').click();
  assert.equal(doc.activeElement, $('settings-close'));
  assert.ok($('app').inert && doc.querySelector('.nav').inert);
  assert.equal(w.history.length, length);
  assert.equal(w.location.hash, '#/');
  key('Escape');
  assert.ok(hidden($('settings-modal')));
  assert.ok(!$('app').inert && !doc.querySelector('.nav').inert);
  assert.equal(doc.activeElement, $('open-settings'));
  assert.equal($('arc-search'), search);
  assert.equal(search.value, 'Impel');
  assert.equal(scrolls, 0);
  w.history.replaceState(null, '', '#/arc/8');
  w.router();
  w.setLangFilter(8,'Sub');
  const card = doc.querySelector('.ep-card');
  $('open-settings').click();
  $('settings-backdrop').click();
  assert.equal(w.location.hash, '#/arc/8');
  assert.ok(hidden($('settings-modal')));
  assert.equal(doc.querySelector('.ep-card'),card);
  assert.equal(doc.querySelector('.filter-btn.active').dataset.lang,'Sub');
  assert.equal(doc.querySelectorAll('#accent-colors button').length,8);
});

test('completed cuts stay hidden until actual replay exceeds five percent, excluding skipped time', async t => {
  const {w, doc, video, emit} = await site(t);
  w.setCW({'24:1:Dub':{season:24,ep:1,lang:'Dub',time:600,duration:1500}});
  w.setWatched(24,1,true);
  w.renderHome();
  assert.equal(doc.querySelector('.cw-card'),null);
  w.renderArc(24);
  assert.equal(doc.querySelector('.cw-resume'),null);
  w.playEpisode(24,1,'Dub',true);
  emit('loadedmetadata');
  assert.equal(video.currentTime,0);
  emit('playing');
  video.currentTime = 212;
  emit('seeking');
  emit('timeupdate');
  emit('seeked');
  video.currentTime = 287;
  emit('timeupdate');
  assert.ok(w.watchedEpisodes().has('24:1'));
  assert.equal(w.continueWatchingItems(w.getCW()).length,0);
  video.currentTime = 288;
  emit('timeupdate');
  assert.ok(!w.watchedEpisodes().has('24:1'));
  assert.equal(w.continueWatchingItems(w.getCW())[0].time,288);
  video.currentTime = 1463;
  emit('timeupdate');
  w.closePlayer(false);
  w.renderHome();
  assert.ok(w.watchedEpisodes().has('24:1'));
  assert.equal(doc.querySelector('.cw-card'),null);
});

test('Continue Watching shows the first episode still, title and elapsed / total time', async t => {
  const {w,doc} = await site(t);
  const arc = catalog.arcs.find(a => a.season === 24);
  const ep = arc.episodes[0];
  assert.equal(ep.anime,'422-423, 454');
  assert.equal(ep.still,'/u0x1gvMzP3ugMoLA7TbKPLS5QQj.jpg');
  assert.ok(catalog.arcs.flatMap(a => a.episodes).filter(e => e.url && e.anime).every(e => e.still));
  const missing = catalog.arcs.find(a => a.episodes.some(e => !e.still));
  const noStill = missing.episodes.find(e => !e.still);
  assert.ok(w.episodeImage(missing, noStill, 'cw-image').includes('src="' + missing.poster + '"'));
  w.setCW({'24:1:Dub':{season:24,ep:1,lang:'Dub',time:320,duration:1500,pct:21}});
  w.renderHome();
  assert.equal(doc.querySelector('.cw-title').textContent,ep.title);
  assert.equal(doc.querySelector('.cw-arc').textContent,arc.name);
  assert.equal(doc.querySelector('.cw-time').textContent,'5:20 / 25:00');
  assert.equal(doc.querySelector('.cw-number').textContent,'EP 1/10');
  assert.equal(doc.querySelector('.cw-play, .section-sub'),null);
  const image = doc.querySelector('.cw-image');
  assert.equal(image.src,'https://image.tmdb.org/t/p/w500'+ep.still);
  image.dispatchEvent(new w.Event('error'));
  assert.equal(image.getAttribute('src'),arc.poster);
  w.renderArc(24);
  assert.ok(doc.querySelector('.arc-backdrop').style.backgroundImage.includes(arc.poster));
  assert.ok(doc.querySelector('.ep-thumb').src.endsWith(ep.still));
});

test('Romance Dawn opens with two different stills from anime episode 1', () => {
  const episodes = catalog.arcs.find(a => a.season === 1).episodes;
  assert.equal(episodes[0].still, '/jQFsHzYKQDxvIpX42PqszYUmpn5.jpg');
  assert.equal(episodes[1].still, '/5Fckt5k6Nmfgi9DL6kCd4mGRSie.jpg');
});

test('offline home, arc and watch launches show placeholders and preserve the requested route', async t => {
  for (const [hash, view, selector] of [
    ['#/', 'home', '.sk-poster'], ['#/arc/24', 'arc', '.sk-thumbnail'], ['#/watch/24/3/Dub', 'watch', '.sk-video']
  ]) {
    let requests = 0;
    const { w, $, doc, video } = await site(t, hash, w => {
      Object.defineProperty(w.navigator, 'onLine', {value:false, configurable:true});
      const fetch = w.fetch;
      w.fetch = (...args) => { requests++; return fetch(...args); };
    });
    const screen = $('offline-screen');
    assert.equal(screen.dataset.view, view);
    assert.ok(screen.querySelector(selector));
    assert.equal(screen.querySelector('button, a, img, video, input'), null);
    assert.equal($('app').children.length, 0);
    assert.equal(requests, 0);
    assert.equal(w.location.hash, hash);
    Object.defineProperty(w.navigator, 'onLine', {value:true});
    w.dispatchEvent(new w.Event('online'));
    await tick();
    assert.equal($('offline-screen'), null);
    assert.equal(w.location.hash, hash);
    if (view === 'watch') assert.match(video.src, /ID03.mp4$/);
    else assert.ok(doc.querySelector(view === 'home' ? '.arc-card' : '.ep-card'));
  }
});

test('losing the connection in an open library hides content until reconnect, including hash changes', async t => {
  const { w, doc, $ } = await site(t);
  const style = doc.createElement('style');
  style.textContent = read('styles.css');
  doc.head.append(style);
  Object.defineProperty(w.navigator, 'onLine', {value:false, configurable:true});
  w.dispatchEvent(new w.Event('offline'));
  assert.ok($('offline-screen').querySelector('.sk-poster'));
  assert.equal(w.getComputedStyle($('app')).display, 'none');
  assert.equal(w.getComputedStyle(doc.querySelector('.nav')).display, 'none');
  w.location.hash = '#/arc/33';
  await tick();
  assert.ok($('offline-screen').querySelector('.sk-thumbnail'));
  Object.defineProperty(w.navigator, 'onLine', {value:true});
  w.dispatchEvent(new w.Event('online'));
  await tick();
  assert.equal($('offline-screen'), null);
  assert.equal(doc.querySelector('.arc-banner-title').textContent, 'Whole Cake Island');
});

test('offline shell boots independently and only attempts recovery once the origin responds', async t => {
  const dom = new JSDOM(read('offline.html'), {
    url:'https://test.invalid/site/#/watch/24/5/Dub', runScripts:'outside-only', pretendToBeVisual:true
  });
  t.after(() => dom.window.close());
  const w = dom.window;
  assert.equal(w.document.querySelector('[src^="https:"], [href^="https:"]'), null);
  Object.defineProperty(w.navigator, 'onLine', {value:false, configurable:true});
  let checks = 0, reloads = 0, retry;
  w.fetch = async (url, opts) => {
    assert.equal(url, 'version.js?reconnect');
    assert.equal(opts.cache, 'no-store');
    if (++checks === 1) throw new TypeError('offline');
    return {ok:true, text:async () => checks === 2 ? '<html>Sign in</html>' : read('version.js')};
  };
  w.setInterval = callback => { retry = callback; };
  w.Function('location', read('offline.js'))({hash:w.location.hash, reload:() => reloads++});
  assert.ok(w.document.querySelector('#offline-screen .sk-video'));
  await retry();
  assert.equal(checks, 0);
  Object.defineProperty(w.navigator, 'onLine', {value:true});
  w.dispatchEvent(new w.Event('online'));
  await tick();
  await retry();
  assert.equal(reloads, 0);
  await retry();
  assert.equal(reloads, 1);
});

test('service worker serves a cached skeleton document even for offline launches with query strings', async () => {
  let handler, refreshes = 0, reachable = false, checks = 0;
  const self = {
    navigator: {onLine:false}, location:new URL('https://test.invalid/site/sw.js'),
    addEventListener(name, fn) { if (name === 'fetch') handler = fn; }
  };
  const cache = {
    match:async key => {
      assert.equal(new URL(key).search, '');
      if (key.endsWith('/version.js')) return new Response(read('version.js'));
      return key.endsWith('/offline.html') ? 'skeleton' : 'normal';
    },
    addAll:async () => { refreshes++; throw new TypeError('network disconnected'); }
  };
  require('node:vm').runInNewContext(read('version.js') + '\n' + read('sw.js'), {
    importScripts() {}, self, caches:{open:async () => cache}, URL, Request, AbortController, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      checks++;
      assert.equal(url, 'https://test.invalid/site/version.js');
      assert.equal(options.cache, 'no-store');
      if (!reachable) throw new TypeError('network disconnected');
      return new Response(reachable === 'portal' ? '<html>Sign in</html>' : read('version.js'));
    }
  });
  const navigate = file => {
    let task;
    handler({request:{url:new URL(file,self.location).href, mode:'navigate', headers:new Headers(), method:'GET'},
      respondWith(result) { task = result; }});
    return task;
  };
  for (const path of ['./', 'index.html', './?code=example']) assert.equal(await navigate(path), 'skeleton');
  assert.equal(checks, 0);
  self.navigator.onLine = true;
  assert.equal(await navigate('./'), 'skeleton');
  assert.equal(checks, 1);
  reachable = 'portal';
  assert.equal(await navigate('./'), 'skeleton');
  reachable = true;
  assert.equal(await navigate('./'), 'normal');
  assert.equal(await navigate('./?code=secret'), 'normal');
  assert.equal(checks, 4);
  assert.equal(refreshes, 0);
  assert.equal(navigate('./not-a-route'), undefined);
});

test('launch downloads a full shell only when its version changes and keeps the last complete release on failure', async () => {
  let handler, offline = false, version = 'old', remote = 'fresh';
  const batches = [];
  const release = name => new Response("const ONE_PACE_VERSION = '" + name + "';");
  const cache = {
    match: async key => typeof key === 'string' && key.endsWith('/version.js') ? release(version) : version,
    addAll: async requests => {
      batches.push(requests);
      if (offline) throw new Error('offline');
      version = remote;
    }
  };
  const self = {
    location: new URL('https://test.invalid/site/sw.js'),
    addEventListener(name, fn) { if (name === 'fetch') handler = fn; }
  };
  require('node:vm').runInNewContext(read('version.js') + '\n' + read('sw.js'), {
    importScripts() {}, self, caches:{open:async () => cache}, URL, Request, AbortController, setTimeout, clearTimeout,
    fetch: async () => release(remote)
  });
  function load(file, mode) {
    let response;
    handler({request:{url:new URL(file,self.location).href,method:'GET',headers:new Headers(),mode},
      respondWith(task) { response = task; }});
    return response;
  }
  assert.equal(await load('./','navigate'),'fresh');
  const paths = Array.from(batches[0], r => new URL(r.url).pathname.slice('/site/'.length));
  for (const file of ['', 'index.html', 'offline.html', 'styles.css', 'version.js', 'offline.js',
    'ambilight.js', 'app.js', 'data.json', 'manifest.webmanifest', 'assets/logo.svg',
    'assets/icon-192.png', 'assets/icon-512.png']) assert.ok(paths.includes(file), file);
  for (const file of paths) assert.ok(fs.existsSync(path.join(__dirname, '..', file)), file);
  assert.ok(batches[0].every(r => r.cache === 'reload'));
  assert.equal(await load('app.js','no-cors'),'fresh');
  assert.equal(await load('./','navigate'),'fresh');
  assert.equal(batches.length,1);
  remote = 'next';
  offline = true;
  assert.equal(await load('index.html','navigate'),'fresh');
  assert.equal(batches.length,2);
  offline = false;
  assert.equal(await load('index.html','navigate'),'next');
});

// Two isolated browser stores sharing the same Supabase rows. Mirror the
// deployed schema, including the absence of an optional duration column.
function syncBackend() {
  const rows = new Map();
  const key = r => [r.user_id,r.season,r.ep,r.lang].join('/');
  const matching = filter => [...rows.values()].filter(r =>
    Object.entries(filter).every(([k,v]) => r[k] === v));
  function table() {
    return {
      select: () => ({
        eq: async (k,v) => ({data:matching({[k]:v})}),
        match: filter => ({
          data:matching(filter),
          maybeSingle:async () => ({data:matching(filter)[0] ?? null})
        })
      }),
      upsert: (values, options) => ({select:async () => {
        assert.ok(options.ignoreDuplicates);
        if (values.duration) return {error:{code:'42703',message:'missing duration'}};
        const data = [];
        for (const row of Array.isArray(values) ? values : [values]) {
          if (rows.has(key(row))) continue;
          rows.set(key(row),row);
          data.push(row);
        }
        return {data};
      }}),
      update: values => ({match: filter => ({
        in: (column, ids) => ({lte: (field, time) => ({select: async () => {
          const data = matching(filter).filter(r => ids.includes(r[column]) && r[field] <= time)
            .map(r => ({...r,...values}));
          for (const row of data) rows.set(key(row),row);
          return {data};
        }})}),
        or: () => ({select: async () => {
          const data = matching(filter).map(r => ({...r,...values}));
          for (const row of data) rows.set(key(row),row);
          return {data};
        }})
      })}),
      delete: () => ({match: filter => ({or: () => ({select:async () => {
        const data = matching(filter);
        for (const row of data) rows.delete(key(row));
        return {data};
      }})})})
    };
  }
  function connect(w) {
    w.supabase = {createClient:() => ({
      auth:{onAuthStateChange(fn) {
        w.changeUser = id => fn('SIGNED_IN',{user:{id}});
        fn('INITIAL_SESSION',{user:{id:'shared'}});
      }},
      from:table
    })};
  }
  return {rows,connect};
}

test('two devices sync manual marks, unmarks, arc actions, completion and a five-percent replay', async t => {
  const db = syncBackend();
  const a = await site(t,'#/arc/24',db.connect);
  const b = await site(t,'#/arc/24',db.connect);
  a.doc.querySelector('.ep-watch').click();
  await tick();
  await b.w.syncProgressFromDB();
  assert.ok(b.w.watchedEpisodes().has('24:1'));
  assert.match(b.doc.querySelector('.cw-resume').textContent,/EP 02/);
  b.doc.querySelector('.ep-watch').click();
  await tick();
  await a.w.syncProgressFromDB();
  assert.ok(!a.w.watchedEpisodes().has('24:1'));
  a.$('watch-arc').click();
  await tick();
  await b.w.syncProgressFromDB();
  assert.equal(b.w.watchedEpisodes().size,10);
  b.$('watch-arc').click();
  await tick();
  await a.w.syncProgressFromDB();
  assert.equal(a.w.watchedEpisodes().size,0);
  a.w.playEpisode(24,3,'Dub');
  a.emit('playing');
  await tick();
  a.video.currentTime = 1470;
  a.emit('timeupdate');
  await tick();
  await b.w.syncProgressFromDB();
  assert.ok(b.w.watchedEpisodes().has('24:3'));
  b.w.playEpisode(24,3,'Dub');
  b.emit('playing');
  b.video.currentTime = 76;
  b.emit('timeupdate');
  await tick();
  await a.w.syncProgressFromDB();
  assert.ok(!a.w.watchedEpisodes().has('24:3'));
  assert.equal(a.w.getCW()['24:3:Dub'].time,76);
  assert.ok(a.w.getCW()['24:3:Dub'].duration > 0);
  b.w.changeUser('different');
  await tick();
  assert.equal(b.w.watchedEpisodes().size,0);
  assert.equal(b.w.getCW()['24:3:Dub'],undefined);
});

test('legacy watched flags migrate once and stale offline marks lose to later unmarks',async t => {
  const db = syncBackend();
  const a = await site(t,'#/arc/24',w => {
    w.localStorage.setItem('onepace.continueWatching.shared.watched','["24:3"]');
    db.connect(w);
  });
  const b = await site(t,'#/arc/24',db.connect);
  assert.ok(b.w.watchedEpisodes().has('24:3'));
  Object.defineProperty(a.w.navigator,'onLine',{value:false,configurable:true});
  a.w.setWatched(24,4,true);
  a.w.setWatched(24,5,true);
  await tick(5);
  b.w.setWatched(24,4,true);
  await tick();
  b.w.setWatched(24,4,false);
  await tick();
  Object.defineProperty(a.w.navigator,'onLine',{value:true});
  a.w.dispatchEvent(new a.w.Event('online'));
  await tick();
  await b.w.syncProgressFromDB();
  for (const client of [a,b]) {
    assert.deepEqual([...client.w.watchedEpisodes()].sort(),['24:3','24:5']);
    assert.equal(client.w.hasPending(),false);
  }
  a.$('watch-previous').click();
  await tick();
  await b.w.syncProgressFromDB();
  assert.ok(b.w.watchedEpisodes().has('1:1'));
  assert.ok(b.w.watchedEpisodes().has('23:5'));
  assert.ok(!b.w.watchedEpisodes().has('24:4'));
});

test('an offline AniList completion retries after closing playback and reconnecting', async t => {
  const db = syncBackend();
  const {w,emit,video} = await site(t,'#/',db.connect);
  const writes = [];
  w.fetch = async (url, options) => {
    const {query, variables} = JSON.parse(options.body);
    if (query.includes('mutation')) writes.push(variables.progress);
    return {ok:true,json:async () => ({data:{Viewer:{name:'tester'},
      Media:{mediaListEntry:{progress:422}},SaveMediaListEntry:{progress:variables?.progress}}})};
  };
  w.setAniListToken('test');
  Object.defineProperty(w.navigator,'onLine',{value:false, configurable:true});
  w.playEpisode(24,1,'Dub');
  emit('playing');
  video.currentTime = 1463;
  emit('timeupdate');
  w.closePlayer(false);
  await tick();
  assert.deepEqual(writes,[]);
  const pendingKey = 'onepace.continueWatching.shared.anilistPending';
  assert.equal(w.localStorage.getItem(pendingKey),'423');
  Object.defineProperty(w.navigator,'onLine',{value:true});
  w.dispatchEvent(new w.Event('online'));
  await tick();
  assert.deepEqual(writes,[423]);
  assert.equal(w.localStorage.getItem(pendingKey),null);
  assert.equal(w.hasPending(),false);
  w.dispatchEvent(new w.Event('online'));
  await tick();
  assert.deepEqual(writes,[423]);
});

test('a failed watch upload survives reload and retries without changing another account', async t => {
  const db = syncBackend();
  const a = await site(t,'#/',w => {
    db.connect(w);
    const client = w.supabase.createClient();
    w.supabase.createClient = () => ({...client,from() {
      return {...client.from(),upsert: () => ({select:async () => ({error:new Error('offline')})})};
    }});
  });
  a.w.setWatched(24,1,true);
  await tick();
  assert.ok(a.w.hasPending());
  assert.match(a.$('profile-sync').textContent,/Upload failed/);
  const b = await site(t,'#/',w => {
    for (const key of Object.keys(a.w.localStorage)) w.localStorage.setItem(key,a.w.localStorage.getItem(key));
    db.connect(w);
  });
  assert.equal(b.w.hasPending(),false);
  assert.ok(b.w.watchedEpisodes().has('24:1'));
  b.w.changeUser('different');
  await tick();
  assert.equal(b.w.watchedEpisodes().size,0);
  assert.equal(db.rows.size,1);
  assert.equal([...db.rows.values()][0].user_id,'shared');
});

test('existing synced checkpoints regain missing durations without moving the playhead or changing Up next', async t => {
  const db = syncBackend();
  const {w,doc} = await site(t,'#/',w => {
    const saved = {};
    for (const [ep,time] of [[1,300],[2,1]]) {
      const key = '24:' + ep + ':Dub';
      const item = {season:24,ep,lang:'Dub',time};
      saved[key] = {...item,synced:true,lastWatched:5000};
      db.rows.set(key,{...item,user_id:'shared',updated_at:new Date(5000).toISOString()});
    }
    w.localStorage.setItem('onepace.continueWatching.shared',JSON.stringify(saved));
    db.connect(w);
  });
  assert.equal(w.getCW()['24:1:Dub'].duration,catalog.arcs.find(a=>a.season===24).episodes[0].duration);
  assert.equal(w.getCW()['24:1:Dub'].time,300);
  assert.equal(w.getCW()['24:2:Dub'].duration,null);
  assert.match(doc.querySelector('.cw-time').textContent,/5:00 \/ 27:55/);
});

test('Post-War follows story order and loads captions for the matching file', async t => {
  const { w, video } = await site(t, '#/', w => w.localStorage.setItem('onepace.captions', 'on'));
  // The first upload is Cheer, the sixth episode in story order.
  for (const [i, id] of ['PW02', 'PW03', 'PW04', 'PW05', 'PW06', 'PW01', 'PW07', 'PW08'].entries()) {
    w.playEpisode(27, i + 1, 'Dub');
    assert.equal(new URL(video.src).pathname, '/PostWar/' + id + '.mp4');
    assert.equal(new URL(video.querySelector('track').src).pathname, '/subtitles/PostWar/' + id + '.en.vtt');
  }
});

test('Dressrosa follows story order and keeps each video paired with its captions', async t => {
  const { w, video, $ } = await site(t, '#/', w => w.localStorage.setItem('onepace.captions', 'on'));
  w.playEpisode(31, 1, 'Dub');
  // The sixth episode was uploaded first. S3 uses DR010 through DR048 for double digits.
  for (let ep = 1; ep <= 48; ep++) {
    const id = 'DR0' + ([2, 3, 4, 5, 6, 1][ep - 1] ?? ep);
    assert.equal(new URL(video.src).pathname, '/Dressrosa/' + id + '.mp4');
    assert.equal(new URL(video.querySelector('track').src).pathname, '/subtitles/Dressrosa/' + id + '.en.vtt');
    assert.equal($('btn-next').disabled, ep === 48);
    if (ep < 48) $('btn-next').click();
  }
});

test('Next Arc opens Zou from Dressrosa and all ten Zou cuts use the measured opening', async t => {
  const { $, video, emit } = await site(t, '#/watch/31/48/Dub', w => w.localStorage.setItem('onepace.intro', 'auto'));
  emit('ended');
  $('btn-next-arc').click();
  for (let ep = 1; ep <= 10; ep++) {
    assert.equal(video.src, 'https://one-pace.s3.us-east-2.amazonaws.com/Zou/ZO' + String(ep).padStart(2, '0') + '.mp4');
    emit('loadedmetadata');
    assert.equal(video.currentTime, 149.542);
    assert.equal($('btn-next').disabled, ep === 10);
    if (ep < 10) $('btn-next').click();
  }
});

test('Next Arc opens Whole Cake Island from Zou and all 39 cuts use the measured openings', async t => {
  const { $, video, emit } = await site(t, '#/watch/32/10/Dub', w => w.localStorage.setItem('onepace.intro', 'auto'));
  emit('ended');
  $('btn-next-arc').click();
  for (let ep = 1; ep <= 39; ep++) {
    assert.equal(video.src, 'https://one-pace.s3.us-east-2.amazonaws.com/WholeCakeIsland/WC' + String(ep).padStart(2, '0') + '.mp4');
    emit('loadedmetadata');
    const expected = ep === 1 ? 149.542 : [15, 21, 25].includes(ep) ? 0 : ep >= 22 ? 150.042 : 149.5;
    assert.equal(video.currentTime, expected);
    assert.equal($('btn-next').disabled, ep === 39);
    if (ep < 39) $('btn-next').click();
  }
});

for (const [arc, season, episode, time, seconds] of [
  ['TASH', 25, 1, '1:38', 98],
  ['Marineford', 26, 1, '2:25', 145],
  ['Marineford', 26, 3, '2:25', 145],
  ['Post-War', 27, 1, '2:30', 150],
  ['Post-War', 27, 8, '2:30', 150],
  ['Return to Sabaody', 28, 2, '1:53.20', 113.2],
  ['Return to Sabaody', 28, 3, '2:02.87', 122.87],
  ['Fishman Island', 29, 3, '1:53.213', 113.213],
  ['Fishman Island', 29, 4, '2:30.083', 150.083],
  ['Fishman Island', 29, 15, '1:53.246', 113.246],
  ['Punk Hazard', 30, 1, '2:30.083', 150.083],
  ['Punk Hazard', 30, 22, '2:30.042', 150.042],
  ['Dressrosa', 31, 1, '2:30.125', 150.125],
  ['Dressrosa', 31, 6, '2:29.917', 149.917],
  ['Dressrosa', 31, 17, '2:29.667', 149.667],
  ['Dressrosa', 31, 48, '2:30.125', 150.125],
  ['Whole Cake Island', 33, 1, '2:29.542', 149.542],
  ['Whole Cake Island', 33, 2, '2:29.500', 149.5],
  ['Whole Cake Island', 33, 22, '2:30.042', 150.042],
  ['Whole Cake Island', 33, 39, '2:30.042', 150.042]
]) {
  test(`${arc} episode ${episode} skips to ${time} manually and automatically`, async t => {
    const { w, $, video, emit } = await site(t, `#/watch/${season}/${episode}/Dub`);
    emit('loadedmetadata');
    assert.ok(!hidden($('btn-skip-intro')));
    $('btn-skip-intro').click();
    assert.equal(video.currentTime, seconds);
    $('pref-intro').value = 'auto';
    $('pref-intro').dispatchEvent(new w.Event('change'));
    w.playEpisode(season, episode, 'Dub');
    emit('loadedmetadata');
    assert.equal(video.currentTime, seconds);
  });
}

for (const [season, episode, start, end] of [[24, 1, 63.5, 212], [26, 2, 78.2, 222], [27, 5, 265, 415], [28, 1, 156.04, 269.25], [33, 15, 326.125, 475.625], [33, 21, 92.875, 242.375], [33, 25, 157.083, 307.125]]) {
  test(`manual skip is available only during the intro in ${season}:${episode}`, async t => {
    const { video, emit, $ } = await site(t, `#/watch/${season}/${episode}/Dub`);
    const skip = $('btn-skip-intro');
    emit('loadedmetadata');
    video.currentTime = start - 0.1;
    emit('timeupdate');
    assert.ok(hidden(skip));
    video.currentTime = start;
    emit('timeupdate');
    assert.ok(!hidden(skip));
    skip.click();
    assert.equal(video.currentTime, end);
    assert.ok(hidden(skip));
  });

  test(`auto skip preserves the opening scene in ${season}:${episode}`, async t => {
    const { video, emit, $ } = await site(t, `#/watch/${season}/${episode}/Dub`, w => {
      w.localStorage.setItem('onepace.intro', 'auto');
    });
    emit('loadedmetadata');
    assert.equal(video.currentTime, 0);
    video.currentTime = start - 0.1;
    emit('timeupdate');
    assert.equal(video.currentTime, start - 0.1);
    assert.ok(hidden($('btn-skip-intro')));
    video.currentTime = start + 0.1;
    emit('timeupdate');
    assert.equal(video.currentTime, end);
  });
}

test('an unmatched intro disables skipping even with auto skip enabled', async t => {
  const { w, video, emit, $ } = await site(t, '#/arc/26', w => {
    w.localStorage.setItem('onepace.intro', 'auto');
    const data = structuredClone(catalog);
    data.arcs.find(a => a.season === 26).episodes[0].intro = null;
    const original = w.fetch;
    w.fetch = (url, options) => url === 'data.json' ? {ok:true, json:async () => data} : original(url, options);
  });
  w.playEpisode(26, 1, 'Dub');
  emit('loadedmetadata');
  assert.equal(video.currentTime, 0);
  video.currentTime = 10;
  emit('timeupdate');
  assert.equal(video.currentTime, 10);
  assert.ok(hidden($('btn-skip-intro')));
});

test('subtitle matching distinguishes a delayed song from dialogue and a short repeated chorus', async () => {
  const { detect, phrases } = await import('../scripts/scan-intros.mjs');
  const lyrics = '00:01.000 --> 00:04.000\n';
  assert.deepEqual(phrases(lyrics + '歌をう たう'), phrases(lyrics + '歌 を うたう'));
  assert.equal(phrases(lyrics + '歌をうたう').size, 2);
  const song = offset => Array.from({ length: 20 }, (_, i) =>
    '00:' + String(i + offset).padStart(2, '0') + '.000 --> 00:59.000\nline ' +
    String.fromCharCode(97 + i) + ' in the song').join('\n\n');
  const themes = [{ name: 'test', duration: 20, sample: phrases(song(0)) }];
  assert.equal(detect(phrases(song(30)), themes).start, 30);
  assert.equal(detect(phrases(song(0)), themes).start, 0);
  assert.equal(detect(phrases(song(0), 8), themes), null);
  assert.equal(detect(phrases(song(0).replaceAll('song', 'dialogue').replaceAll('line', 'other')), themes), null);
});

test('Marineford 6 preserves the cold open and skips only 1:47–4:11', async t => {
  const { w, $, video, emit } = await site(t, '#/watch/26/6/Dub');
  const playTo = time => {
    video.currentTime = time;
    emit('timeupdate');
  };
  emit('loadedmetadata');
  playTo(106.9);
  assert.ok(hidden($('btn-skip-intro')));
  playTo(107);
  assert.ok(!hidden($('btn-skip-intro')));
  $('btn-skip-intro').click();
  assert.equal(video.currentTime, 251);
  assert.ok(hidden($('btn-skip-intro')));
  $('pref-intro').value = 'auto';
  $('pref-intro').dispatchEvent(new w.Event('change'));
  w.playEpisode(26, 6, 'Dub');
  emit('loadedmetadata');
  assert.equal(video.currentTime, 0);
  playTo(106.9);
  assert.equal(video.currentTime, 106.9);
  playTo(107.1);
  assert.equal(video.currentTime, 251);
  video.currentTime = 140;
  emit('seeked');
  playTo(141);
  assert.equal(video.currentTime, 141);
});

test('Marineford 10 skips 2:50–5:15 and keeps the button on manual seeks in auto mode', async t => {
  const { w, $, video, emit } = await site(t, '#/watch/26/10/Dub');
  const button = $('btn-skip-intro');
  emit('loadedmetadata');
  video.currentTime = 169.9;
  emit('timeupdate');
  assert.ok(hidden(button));
  video.currentTime = 170;
  emit('timeupdate');
  assert.ok(!hidden(button));
  button.click();
  assert.equal(video.currentTime, 315);
  assert.ok(hidden(button));
  $('pref-intro').value = 'auto';
  $('pref-intro').dispatchEvent(new w.Event('change'));
  w.playEpisode(26, 10, 'Dub');
  emit('loadedmetadata');
  assert.equal(video.currentTime, 0);
  video.currentTime = 170.1;
  emit('timeupdate');
  assert.equal(video.currentTime, 315);
  assert.ok(hidden(button));
  video.currentTime = 200;
  emit('seeked');
  assert.ok(!hidden(button));
  button.click();
  assert.equal(video.currentTime, 315);
  assert.ok(hidden(button));
});

test('iOS home screen retries a failed video directly and retains progress and captions', async t => {
  const { w, video, emit, $ } = await site(t, '#/watch/24/1/Dub', w => {
    w.navigator.standalone = true;
    w.localStorage.setItem('onepace.captions', 'on');
  });
  const original = new URL(video.src);
  let revoked;
  w.URL.createObjectURL = blob => 'blob:' + blob.type;
  w.URL.revokeObjectURL = url => { revoked = url; };
  w.fetch = async url => ({ ok: String(url).endsWith('/ID01.en.vtt'), text: async () => 'WEBVTT\n' });
  emit('loadedmetadata');
  emit('playing');
  video.currentTime = 245;
  Object.defineProperty(video, 'error', { value: { code: 2 }, configurable: true });
  emit('error');
  delete video.error;
  assert.ok(hidden($('player-error')));
  assert.equal(new URL(video.src).pathname, original.pathname);
  assert.ok(new URL(video.src).searchParams.has('op_retry'));
  assert.equal(video.hasAttribute('crossorigin'), false);
  await tick();
  assert.equal(video.querySelector('track').src, 'blob:text/vtt');
  emit('loadedmetadata');
  emit('playing');
  assert.equal(video.currentTime, 245);
  assert.equal(w.getCW()['24:1:Dub'].time, 245);
  video.currentTime = 1463;
  emit('timeupdate');
  assert.ok(w.watchedEpisodes().has('24:1'));
  $('btn-next').click();
  assert.equal(revoked, 'blob:text/vtt');
  assert.equal(video.crossOrigin, 'anonymous');
  assert.match(video.src, /ID02.mp4$/);
});

test('installed app stops after one automatic retry and explains the failure', async t => {
  const { video, emit, $ } = await site(t, '#/watch/24/1/Dub', w => {
    w.matchMedia = query => ({ matches: query === '(display-mode: standalone)' });
  });
  Object.defineProperty(video, 'error', { value: { code: 4 } });
  emit('error');
  assert.ok(hidden($('player-error')));
  emit('error');
  assert.ok(!hidden($('player-error')));
  assert.match($('player-error').textContent, /unavailable/);
});

test('PWA recovery keeps CORS for a connected Web Audio source even at normal gain', async t => {
  const { video, emit, $, w } = await site(t, '#/watch/24/1/Dub', w => {
    w.navigator.standalone = true;
    w.navigator.userActivation = { isActive: true };
    w.localStorage.setItem('onepace.boost', '1.5');
    w.AudioContext = class {
      createGain() { return { gain: {}, connect() {} }; }
      createMediaElementSource() { return { connect() {} }; }
    };
  });
  $('boost').value = '1';
  $('boost').dispatchEvent(new w.Event('input'));
  Object.defineProperty(video, 'error', { value: { code: 2 } });
  emit('error');
  assert.ok(new URL(video.src).searchParams.has('op_retry'));
  assert.equal(video.crossOrigin, 'anonymous');
});

test('PiP uses native WebKit presentation on the tap and tracks inline return', async t => {
  const { video, $, emit } = await site(t, '#/watch/24/1/Dub');
  Object.defineProperty(video, 'readyState', { value: 4 });
  video.webkitSupportsPresentationMode = mode => mode === 'picture-in-picture';
  video.webkitSetPresentationMode = mode => {
    video.webkitPresentationMode = mode;
    emit('webkitpresentationmodechanged');
  };
  $('btn-pip').click();
  assert.equal(video.webkitPresentationMode, 'picture-in-picture');
  assert.equal($('btn-pip').getAttribute('aria-pressed'), 'true');
  $('btn-pip').click();
  assert.equal(video.webkitPresentationMode, 'inline');
  assert.equal($('btn-pip').getAttribute('aria-pressed'), 'false');
});

test('PiP requests standard presentation on tap when both APIs exist', async t => {
  const { video, $, doc, emit } = await site(t, '#/watch/24/1/Dub');
  Object.defineProperty(video, 'readyState', { value: 4 });
  let legacyCalls = 0;
  video.webkitSupportsPresentationMode = () => true;
  video.webkitSetPresentationMode = () => { legacyCalls++; };
  video.requestPictureInPicture = async () => {
    doc.pictureInPictureElement = video;
    emit('enterpictureinpicture');
  };
  doc.exitPictureInPicture = async () => {
    doc.pictureInPictureElement = null;
    emit('leavepictureinpicture');
  };
  $('btn-pip').click();
  assert.equal($('btn-pip').getAttribute('aria-pressed'), 'true');
  $('btn-pip').click();
  assert.equal($('btn-pip').getAttribute('aria-pressed'), 'false');
  assert.equal(legacyCalls, 0);
});

for (const mode of ['pending standard request', 'silent WebKit failure']) {
  test(`iOS PWA offers native controls after a ${mode}`, async t => {
    const { video, $, w } = await site(t, '#/watch/24/1/Dub', w => { w.navigator.standalone = true; });
    Object.defineProperty(video, 'readyState', { value: 4 });
    let check, opened = false;
    const schedule = w.setTimeout;
    w.setTimeout = (fn, ms) => {
      if (ms !== 2000) return schedule(fn, ms);
      check = fn;
    };
    video.requestPictureInPicture = async () => {
      if (mode === 'pending standard request') return new Promise(() => {});
      throw new w.DOMException('', 'NotSupportedError');
    };
    if (mode === 'silent WebKit failure') video.webkitSetPresentationMode = () => {};
    video.webkitEnterFullscreen = () => { opened = true; };
    $('btn-pip').click();
    await tick();
    check();
    $('toast-container').querySelector('button').click();
    assert.ok(opened);
  });
}

test('PiP explains a browser permissions rejection', async t => {
  const { video, $, key, w } = await site(t, '#/watch/24/1/Dub');
  Object.defineProperty(video, 'readyState', { value: 4 });
  video.webkitSupportsPresentationMode = () => true;
  video.webkitSetPresentationMode = () => { throw new Error('unsupported'); };
  video.requestPictureInPicture = async () => { throw new w.DOMException('', 'SecurityError'); };
  key('p');
  await tick();
  assert.match($('toast-container').lastChild.innerText, /permissions blocked/);
});

test('mobile episode cards default to two columns and the picker tracks changes and rotation', async t => {
  const { w, $, doc } = await site(t, '#/arc/24', w => {
    w.localStorage.setItem('viewMode', 'list');
    w.innerWidth = 375;
  });
  const picker = doc.querySelector('.cols-select');
  const grid = $('ep-grid');
  const cols = () => grid.style.getPropertyValue('--cols');
  assert.equal(doc.querySelector('.view-toggle'), null);
  assert.equal(picker.disabled, false);
  assert.equal(cols(), '2');
  assert.equal(picker.value, '2');
  const first = catalog.arcs.find(a => a.season === 24).episodes.find(e => e.ep === 1);
  assert.equal(grid.querySelector('.ep-title + .ep-description').textContent, first.description);
  chooseColumns(w, 1);
  assert.equal(cols(), '1');
  chooseColumns(w, 3);
  assert.equal(cols(), '3');
  assert.equal(w.localStorage.getItem('gridCols'), '3');
  Object.defineProperty(grid, 'clientWidth', {value: 288, configurable: true});
  w.dispatchEvent(new w.Event('resize'));
  assert.equal(cols(), '2');
  assert.equal(picker.value, '2');
  assert.equal(picker.options.length, 2);
  Object.defineProperty(grid, 'clientWidth', {value: 700});
  w.dispatchEvent(new w.Event('resize'));
  assert.equal(cols(), '3');
  assert.equal(picker.value, '3');
});

test('default columns follow desktop and mobile widths until a count is chosen', async t => {
  const { w, doc, $ } = await site(t, '#/arc/24');
  const resize = width => {
    w.innerWidth = width;
    w.dispatchEvent(new w.Event('resize'));
    return $('ep-grid').style.getPropertyValue('--cols');
  };
  assert.equal(resize(1200), '4');
  assert.equal(doc.querySelector('.cols-select').value, '4');
  assert.equal(resize(390), '2');
  assert.equal(resize(1200), '4');
  chooseColumns(w, 2);
  assert.equal(resize(1280), '2');
});

test('subtitle style presets and defaults match between player, Settings and actual cues', async t => {
  const { doc, $, video } = await site(t, '#/watch/24/1/Dub');
  $('english-captions').click();
  const track = video.querySelector('track');
  const cues = [{}];
  Object.defineProperty(track, 'track', {value:{cues}});
  track.dispatchEvent(new doc.defaultView.Event('load'));
  $('btn-settings').click();
  doc.querySelector('[data-sub="captions"]').click();
  const player = doc.querySelector('.caption-editor');
  const style = () => doc.querySelector('head style').textContent;
  assert.equal(cues[0].line, 92.4);
  assert.match(style(), /bottom: 7\.6%/);
  assert.match(style(), /#video::cue.*rgba\(0,0,0,0\).*\* 0\.8\)/);
  assert.equal($('caption-height-value').textContent, '10%');
  assert.equal($('caption-size-value').textContent, '100%');
  assert.equal(player.querySelector('[data-choice="caption-size"] [aria-pressed="true"]').textContent, 'Normal');
  for (const [name, value] of [['size','150'], ['outline','100'], ['color','#00ffff']]) {
    const selector = '[data-choice="caption-' + name + '"] [value="' + value + '"]';
    player.querySelector(selector).click();
    assert.equal($('settings-modal').querySelector(selector).getAttribute('aria-pressed'), 'true');
    assert.equal($('caption-' + name).value, value);
  }
  assert.match(style(), /#video::cue.*#00ffff.*\* 1\.2\)/);
  $('caption-reset').click();
  assert.equal($('settings-opacity').value, '0');
  assert.equal($('settings-height').value, '10');
  assert.equal(video.querySelector('track'), track);
  assert.ok([...doc.querySelectorAll('.settings-back span')].every(el => el.textContent === '‹'));
});

test('captions stack from the bottom, follow cue changes and hand off to native PiP', async t => {
  const { w, video, $, emit } = await site(t, '#/watch/24/1/Dub');
  $('english-captions').click();
  const element = video.querySelector('track');
  const cue = { text: 'Bottom' };
  const track = { cues: [cue], activeCues: [cue] };
  Object.defineProperty(element, 'track', {value: track});
  element.dispatchEvent(new w.Event('load'));
  const captions = $('player-captions');
  assert.equal(track.mode, 'hidden');
  assert.equal(captions.textContent, 'Bottom');
  cue.text = 'Top\nBottom';
  element.dispatchEvent(new w.Event('cuechange'));
  assert.equal(captions.textContent, 'Top\nBottom');
  assert.equal(w.getComputedStyle(captions).bottom, '7.6%');
  video.webkitPresentationMode = 'picture-in-picture';
  emit('webkitpresentationmodechanged');
  assert.equal(track.mode, 'showing');
  assert.equal(captions.textContent, '');
  video.webkitPresentationMode = 'inline';
  emit('webkitpresentationmodechanged');
  assert.equal(captions.textContent, 'Top\nBottom');
  $('english-captions').click();
  assert.equal(captions.textContent, '');
});

test('blocked autoplay leaves controls visible without a toast or error', async t => {
  const { $, video } = await site(t, '#/watch/24/1/Dub', w => {
    w.document.getElementById('video').play = async () => {
      throw new w.DOMException('Autoplay blocked', 'NotAllowedError');
    };
  });
  assert.ok(video.paused);
  assert.ok(!hidden($('player-overlay')));
  assert.ok(!$('player-overlay').classList.contains('controls-hidden'));
  assert.ok(hidden($('player-loading')) && hidden($('player-error')));
  assert.equal($('toast-container').childElementCount, 0);
});

test('caption alignment follows the chosen edge at zero and old outline strengths become full', async t => {
  const { w, $, video, doc } = await site(t, '#/watch/24/1/Dub', w => {
    w.localStorage.setItem('onepace.caption-outline', '1.5');
  });
  const choice = (name, value) => doc.querySelector(
    '.caption-editor [data-choice="caption-' + name + '"] [value="' + value + '"]');
  assert.equal(choice('outline', '100').getAttribute('aria-pressed'), 'true');
  assert.equal($('caption-outline').type, 'hidden');
  $('english-captions').click();
  const el = video.querySelector('track');
  const cues = [{}];
  Object.defineProperty(el, 'track', {value:{cues}});
  el.dispatchEvent(new w.Event('load'));
  $('caption-height').value = '0';
  $('caption-height').dispatchEvent(new w.Event('input'));
  assert.equal(cues[0].line, 100);
  assert.equal(w.getComputedStyle($('player-captions')).bottom, '0%');
  choice('alignment', 'top').click();
  assert.deepEqual(cues[0], {snapToLines:false, line:0, lineAlign:'start'});
  assert.equal(w.getComputedStyle($('player-captions')).top, '0%');
  assert.equal(w.localStorage.getItem('onepace.caption-alignment'), 'top');
  assert.equal($('settings-modal').querySelector('[data-choice="caption-alignment"] [value="top"]').getAttribute('aria-pressed'), 'true');
  choice('outline', '0').click();
  assert.match(doc.querySelector('head style').textContent, /text-shadow: none/);
  $('caption-reset').click();
  assert.equal(choice('alignment', 'bottom').getAttribute('aria-pressed'), 'true');
  assert.equal(cues[0].lineAlign, 'end');
});

test('Fish-Man Island skips only confirmed outros and keeps embedded captions exclusive to FI03', async t => {
  const { w, video, $, emit } = await site(t, '#/', w => w.localStorage.setItem('onepace.captions', 'on'));
  const button = $('btn-skip-intro');
  for (const [ep, start] of [[1, 1775.7], [2, 1641.45], [3, 1566.2], [15, 1624.5]]) {
    w.playEpisode(29, ep, 'Dub');
    Object.defineProperty(video, 'duration', { value: start + 90 });
    emit('loadedmetadata');
    assert.equal(button.textContent, 'Skip Intro');
    assert.equal(!!video.querySelector('track'), ep !== 3);
    assert.equal(hidden($('embedded-captions')), ep !== 3);
    assert.equal(hidden($('caption-options')), ep === 3);
    video.currentTime = start - 1;
    emit('timeupdate');
    assert.ok(hidden(button));
    video.currentTime = start;
    emit('timeupdate');
    assert.ok(!hidden(button));
    assert.equal(button.textContent, 'Skip Outro');
    button.click();
    assert.equal(video.currentTime, video.duration);
    assert.ok(hidden(button));
  }
  w.playEpisode(29, 4, 'Dub');
  video.currentTime = video.duration - 30;
  emit('timeupdate');
  assert.ok(hidden(button));
  assert.equal(w.localStorage.getItem('onepace.captions'), 'on');
});

test('Wano skips the confirmed outro on its final episode only', async t => {
  const { w, video, $, emit } = await site(t, '#/', enableWano);
  const button = $('btn-skip-intro');
  w.playEpisode(35, 87, 'Dub');
  Object.defineProperty(video, 'duration', { value: 1272.791667 });
  emit('loadedmetadata');
  video.currentTime = 1182;
  emit('timeupdate');
  assert.ok(hidden(button));
  video.currentTime = 1183;
  emit('timeupdate');
  assert.ok(!hidden(button));
  assert.equal(button.textContent, 'Skip Outro');
  button.click();
  assert.equal(video.currentTime, video.duration);
  assert.ok(hidden(button));
  w.playEpisode(35, 86, 'Dub');
  Object.defineProperty(video, 'duration', { value: 1099.333333 });
  emit('loadedmetadata');
  video.currentTime = video.duration - 30;
  emit('timeupdate');
  assert.ok(hidden(button));
});

test('Egghead skips confirmed intros and outros across all 23 episodes', () => {
  const egghead = catalog.arcs.find(a => a.name === 'Egghead').episodes;
  assert.equal(egghead.length, 23);
  for (const ep of egghead) {
    assert.ok(Number.isFinite(ep.outroStart), `EG${ep.ep} missing outroStart`);
    const tail = ep.duration - ep.outroStart;
    assert.ok(tail >= 89.9 && tail <= 90.2, `EG${ep.ep} outro tail ${tail}`);
    if (ep.ep <= 2) {
      assert.equal(ep.intro, undefined, `EG${ep.ep} should have no intro`);
    } else {
      const len = ep.intro.end - ep.intro.start;
      const expected = ep.ep >= 22 ? 90.007 : 90.09;
      assert.ok(Math.abs(len - expected) < 0.002, `EG${ep.ep} intro len ${len}`);
    }
  }
});

test('player separates the arc and episode, and picker numbers are unpadded', async t => {
  const { $ } = await site(t, '#/watch/24/1/Dub');
  assert.equal($('player-arc').textContent, 'Impel Down');
  assert.equal($('player-episode').textContent, 'Episode 1 "The Underwater Prison, Impel Down"');
  $('player-episodes').click();
  const rows = $('episode-list').querySelectorAll('.episode-play');
  assert.equal(rows[0].firstElementChild.textContent, '1');
  assert.equal(rows[9].firstElementChild.textContent, '10');
  $('episode-list').querySelector('.episode-details').click();
  assert.match($('episode-preview').querySelector('strong').textContent, /^1 · /);
  rows[9].click();
  assert.equal($('player-episode').textContent, 'Episode 10 "Thank You"');
});

function mockProjection(w, video, gl = null) {
  Object.defineProperties(video, {
    readyState: { value: 4 }, videoWidth: { value: 1920 }, videoHeight: { value: 1080 },
    clientWidth: { value: 800, configurable: true }, clientHeight: { value: 600, configurable: true }
  });
  const frames = [], layers = [], gradients = [], output = { filter: '', drawImage() {} };
  w.HTMLCanvasElement.prototype.getContext = function(type) {
    if (type === 'webgl2') return gl;
    if (this.id === 'ambilight') return output;
    return {
      createLinearGradient() {
        const stops = [];
        gradients.push(stops);
        return { addColorStop: (...stop) => stops.push(stop) };
      },
      fillRect() {},
      drawImage(...args) {
        if (args[0] === video) frames.push(args);
        else if (this.globalCompositeOperation === 'source-over') layers.push(args);
      }
    };
  };
  return { frames, layers, gradients, output };
}

test('ambient lighting starts off, shares settings and stops when hidden, in PiP or closed', async t => {
  const { w, doc, video, $, emit } = await site(t, '#/watch/24/1/Dub');
  const { frames } = mockProjection(w, video);
  const active = () => $('player-overlay').classList.contains('ambient');
  emit('playing');
  assert.equal($('pref-ambilight').checked, false);
  assert.equal(frames.length, 0);
  $('pref-ambilight').click();
  assert.deepEqual(frames[0], [video, 0, 0, 912, 512]);
  assert.ok(active());
  assert.equal(w.localStorage.getItem('onepace.ambilight'), 'on');
  doc.pictureInPictureElement = video;
  emit('enterpictureinpicture');
  assert.ok(!active());
  doc.pictureInPictureElement = null;
  emit('leavepictureinpicture');
  assert.ok(active());
  Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
  doc.dispatchEvent(new w.Event('visibilitychange'));
  assert.ok(!active());
  Object.defineProperty(doc, 'hidden', { value: false });
  doc.dispatchEvent(new w.Event('visibilitychange'));
  assert.ok(active());
  video.pause();
  const before = frames.length;
  emit('seeked');
  assert.equal(frames.length, before + 1);
  w.closePlayer(false);
  assert.ok(!active());
  const next = await site(t, '#/settings', win => win.localStorage.setItem('onepace.ambilight', 'on'));
  const control = next.doc.querySelector('[data-control="pref-ambilight"]');
  assert.ok(control.checked);
  control.click();
  assert.equal(next.$('pref-ambilight').checked, false);
  assert.equal(next.w.localStorage.getItem('onepace.ambilight'), 'off');
});

test('ambient lighting uses the preset on the background without resizing the video', async t => {
  const { w, doc, video, $ } = await site(t, '#/watch/24/1/Dub');
  const style = doc.createElement('style');
  style.textContent = read('styles.css');
  doc.head.append(style);
  const canvas = $('ambilight');
  const { layers, gradients, output } = mockProjection(w, video);
  const geometry = () => {
    const css = w.getComputedStyle(video);
    return [css.width, css.height, css.flex, css.margin, css.transform, css.objectFit];
  };
  const original = geometry();
  assert.equal(original[0], '100%');
  assert.equal(original[5], 'contain');
  $('btn-settings').click();
  doc.querySelector('[data-sub="preferences"]').click();
  assert.ok($('player-lighting').hidden);
  $('pref-ambilight').click();
  assert.ok(!$('player-lighting').hidden);
  assert.equal(w.getComputedStyle(canvas.parentElement).display, 'block');
  assert.equal(w.getComputedStyle(canvas.parentElement).position, 'absolute');
  // Upstream 1080p projector at 5% blur, 175% spread and the default 12% edge.
  assert.equal(layers.length, 18);
  assert.deepEqual(gradients.map(g => g.length), [514, 514]);
  assert.deepEqual(gradients[0][0], [0.324, 'rgba(0,0,0,0)']);
  assert.deepEqual(gradients[1].at(-1), [1, 'rgba(0,0,0,1)']);
  assert.equal(output.filter, 'blur(1.59375px)');
  assert.deepEqual([canvas.width, canvas.height], [647, 547]);
  assert.ok(Math.abs(parseFloat(canvas.style.width) - 800 * 2.83947368) < .01);
  assert.ok(Math.abs(parseFloat(canvas.style.height) - 450 * 4.2765625) < .01);
  assert.deepEqual(geometry(), original);
  $('ambilight-spread').value = '225';
  $('ambilight-spread').dispatchEvent(new w.Event('input'));
  assert.equal(layers.length, 18 + 22);
  assert.ok(parseFloat(canvas.style.width) > 800 * 3.28);
  assert.equal($('settings-ambilight-spread').value, '225');
  assert.deepEqual(geometry(), original);
  $('pref-ambilight').click();
  assert.equal(w.getComputedStyle(canvas.parentElement).display, 'none');
  assert.deepEqual(geometry(), original);
});

test('ambient lighting covers the full phone viewport through rotation and reduced spread', async t => {
  const { w, doc, $, video, emit } = await site(t, '#/watch/24/1/Dub');
  assert.match(doc.querySelector('meta[name="viewport"]').content, /viewport-fit=cover/);
  const { layers } = mockProjection(w, video);
  const canvas = $('ambilight');
  $('pref-ambilight').click();
  for (const spread of [175, 12]) {
    $('ambilight-spread').value = String(spread);
    $('ambilight-spread').dispatchEvent(new w.Event('input'));
    for (const [width, height] of [[1000, 460], [460, 1000]]) {
      layers.length = 0;
      Object.defineProperties(video, { clientWidth: { value: width }, clientHeight: { value: height } });
      emit('resize');
      // Check the projected image itself, excluding transparent blur padding.
      const [source, , , outerWidth, outerHeight] = layers[0];
      const fit = Math.min(width / 1920, height / 1080);
      assert.ok(outerWidth / (source.width / 2) * 1920 * fit > width);
      assert.ok(outerHeight / (source.height / 2) * 1080 * fit > height);
      assert.ok(parseFloat(canvas.style.width) > width && parseFloat(canvas.style.height) > height);
    }
  }
});

test('ambient WebGL projection follows video frames and stops when there are no margins', async t => {
  const { w, $, video, emit } = await site(t, '#/watch/24/1/Dub');
  const uniforms = {}, uploads = [], allocations = [], callbacks = new Map();
  let draws = 0, lost = false;
  const gl = new Proxy({
    getProgramParameter: () => true, getUniformLocation: (_, name) => name,
    uniform2f: (name, x, y) => { uniforms[name] = [x, y]; },
    FRAMEBUFFER_COMPLETE: 1, checkFramebufferStatus: () => 1,
    texImage2D: (...args) => args.at(-1) === null
      ? allocations.push(args.slice(3,5)) : uploads.push(args.at(-1)),
    isContextLost: () => lost, drawArrays: () => draws++
  }, { get: (target, prop) => target[prop] || (() => {}) });
  const { layers, frames, gradients } = mockProjection(w, video, gl);
  video.requestVideoFrameCallback = cb => { callbacks.set(1, cb); return 1; };
  video.cancelVideoFrameCallback = id => callbacks.delete(id);
  await video.play();
  $('pref-ambilight').click();
  assert.deepEqual(uniforms.fScale, [2.8, 4.20625]);
  assert.deepEqual(uniforms.fScaleStep, [.12, .21375]);
  assert.deepEqual(uploads, [video]);
  assert.deepEqual(allocations, [[238,181], [238,181]]);
  callbacks.get(1)(100, { presentedFrames: 2 });
  assert.equal(draws, 6); // projection and two blur passes per frame
  assert.deepEqual(uploads, [video, video]);
  assert.equal(allocations.length, 2);
  assert.equal(frames.length + gradients.length, 0);
  $('ambilight-blur').value = '0';
  $('ambilight-blur').dispatchEvent(new w.Event('input'));
  assert.equal(draws, 7); // skip both blur passes
  assert.equal(allocations.length, 2);
  Object.defineProperty(video, 'clientHeight', { value: 450 });
  emit('resize');
  assert.equal(callbacks.size, 0);
  assert.ok(!$('player-overlay').classList.contains('ambient'));
  Object.defineProperty(video, 'clientHeight', { value: 1800 });
  emit('resize');
  assert.equal(draws, 8);
  // The WebGL fade must extend past the screen even with no blur padding.
  assert.ok(uniforms.fScale[1] * 450 > 1800);
  assert.ok(parseFloat($('ambilight').style.height) >= 1800);
  lost = true;
  callbacks.get(1)(200, { presentedFrames: 3 });
  assert.equal(layers.length, 18);
  video.pause();
  assert.equal(callbacks.size, 0);
});

test('ambient lighting skips invisible work and backs off temporarily when playback drops frames', async t => {
  const { w, video, $, emit } = await site(t, '#/watch/24/1/Dub');
  const { frames, gradients } = mockProjection(w, video);
  let callback, now = 0, total = 0, dropped = 0;
  video.requestVideoFrameCallback = cb => { callback = cb; return 1; };
  video.cancelVideoFrameCallback = () => { callback = null; };
  video.getVideoPlaybackQuality = () => ({totalVideoFrames: total, droppedVideoFrames: dropped});
  w.performance.now = () => now;
  Object.defineProperty(video, 'clientHeight', {value:450});
  $('pref-ambilight').click();
  assert.equal(gradients.length, 0);
  assert.equal(frames.length, 0);
  Object.defineProperty(video, 'clientHeight', {value:600});
  emit('resize');
  const advance = delta => { now += delta; callback(now, {presentedFrames:++total}); };
  advance(40);
  total = 24;
  dropped = 3;
  advance(980);
  advance(40);
  assert.equal(frames.length, 3);
  advance(40);
  assert.equal(frames.length, 4);
  advance(5000);
  advance(40);
  assert.equal(frames.length, 6);
  $('pref-ambilight').click();
  assert.equal(callback, null);
  assert.equal($('ambilight').width, 1);
});

test('ambient settings sync live, persist, and reset in both menus', async t => {
  const { w, doc, $ } = await site(t, '#/settings');
  assert.ok($('settings-lighting').hidden);
  doc.querySelector('[data-control="pref-ambilight"]').click();
  assert.ok(!$('settings-lighting').hidden);
  for (const [name, value] of [['blur', '0'], ['spread', '210']]) {
    const input = $('settings-ambilight-' + name);
    input.value = value;
    input.dispatchEvent(new w.Event('input'));
    assert.equal(input.nextElementSibling.textContent, value + '%');
    assert.equal($('ambilight-' + name).value, value);
    assert.equal(w.localStorage.getItem('onepace.ambilight-' + name), value);
  }
  const next = await site(t, '#/settings', win => {
    for (const key of Object.keys(w.localStorage)) win.localStorage.setItem(key, w.localStorage.getItem(key));
  });
  assert.ok(!next.$('settings-lighting').hidden);
  assert.equal(next.$('ambilight-blur').value, '0');
  assert.equal(next.$('settings-ambilight-spread').value, '210');
  next.doc.querySelector('#settings-lighting .ambient-reset').click();
  for (const prefix of ['', 'settings-']) {
    assert.equal(next.$(prefix + 'ambilight-blur').getAttribute('aria-valuetext'), '5%');
    assert.equal(next.$(prefix + 'ambilight-spread').getAttribute('aria-valuetext'), '175%');
  }
  assert.equal(next.w.localStorage.getItem('onepace.ambilight-spread'), null);
  assert.ok(next.$('pref-ambilight').checked);
});

test('touch iPad enters native PiP on the tap with both APIs and resumes paused playback', async t => {
  const { video, $, emit } = await site(t, '#/watch/24/1/Dub', w => {
    Object.defineProperties(w.navigator, { platform: { value: 'MacIntel' }, maxTouchPoints: { value: 5 } });
  });
  Object.defineProperty(video, 'readyState', { value: 4 });
  video.pause();
  let standard = 0;
  video.requestPictureInPicture = () => { standard++; };
  video.webkitSetPresentationMode = mode => {
    video.webkitPresentationMode = mode;
    emit('webkitpresentationmodechanged');
  };
  $('btn-pip').click();
  assert.equal(video.paused, false);
  assert.equal(video.webkitPresentationMode, 'picture-in-picture');
  assert.equal(standard, 0);
});

test('iPhone falls back on the same tap if native presentation throws', async t => {
  const { video, $, doc, emit } = await site(t, '#/watch/24/1/Dub', w => {
    Object.defineProperty(w.navigator, 'userAgent', { value: 'iPhone' });
  });
  Object.defineProperty(video, 'readyState', { value: 4 });
  const calls = [];
  video.webkitSetPresentationMode = () => { calls.push('native'); throw new Error(); };
  video.requestPictureInPicture = () => {
    calls.push('standard');
    doc.pictureInPictureElement = video;
    emit('enterpictureinpicture');
  };
  $('btn-pip').click();
  assert.deepEqual(calls, ['native', 'standard']);
  assert.equal($('btn-pip').getAttribute('aria-pressed'), 'true');
});

test('a silent iOS native failure can be retried with the standard API on a fresh tap', async t => {
  const { video, $, w, doc, emit } = await site(t, '#/watch/24/1/Dub', w => { w.navigator.standalone = true; });
  Object.defineProperty(video, 'readyState', { value: 4 });
  const schedule = w.setTimeout;
  let check;
  w.setTimeout = (fn, ms) => {
    if (ms === 2000) check = fn;
    else return schedule(fn, ms);
  };
  video.webkitSetPresentationMode = () => {};
  video.requestPictureInPicture = () => {
    doc.pictureInPictureElement = video;
    emit('enterpictureinpicture');
  };
  $('btn-pip').click();
  assert.equal(doc.pictureInPictureElement, undefined);
  check();
  assert.match($('toast-container').lastChild.innerText, /Tap PiP again/);
  $('btn-pip').click();
  assert.equal(doc.pictureInPictureElement, video);
});

test('player header uses available space above the picture and compacts on rotation', async t => {
  const { w, video, emit, $ } = await site(t, '#/watch/24/1/Dub');
  const player = $('player-overlay');
  Object.defineProperties(video, {
    videoWidth: { value: 1920 }, videoHeight: { value: 1080 },
    clientWidth: { value: 384, configurable: true }, clientHeight: { value: 844, configurable: true },
    offsetTop: { value: 8 }
  });
  emit('resize');
  assert.ok(player.classList.contains('roomy-header'));
  assert.equal(player.style.getPropertyValue('--picture-top'), '322px');
  Object.defineProperties(video, { clientWidth: { value: 844 }, clientHeight: { value: 384 } });
  w.dispatchEvent(new w.Event('resize'));
  assert.ok(!player.classList.contains('roomy-header'));
});

test('profile history groups watched episodes by local day, newest first, and opens the selected episode', async t => {
  const db = syncBackend();
  const beforeMidnight = new Date(2026, 11, 12, 23, 59);
  const afterMidnight = new Date(2026, 11, 13, 0, 1);
  for (const [ep, date] of [[1, beforeMidnight], [2, afterMidnight], [3, new Date(2026, 11, 13, 2)], [4, new Date(1)]]) {
    db.rows.set('shared/24/' + ep + '/Watched', {user_id:'shared', season:24, ep, lang:'Watched',
      updated_at:date.toISOString(), time:1});
  }
  const { w, $, doc, key } = await site(t, '#/', db.connect);
  $('btn-profile').click();
  $('open-history').click();
  assert.ok(hidden($('profile-menu')));
  assert.ok(!hidden($('history-modal')));
  assert.equal(doc.activeElement, $('history-close'));
  const days = [...doc.querySelectorAll('.history-day')];
  const dates = new w.Intl.DateTimeFormat(undefined, { dateStyle:'long' });
  assert.deepEqual(days.map(day => day.querySelector('h3').firstChild.textContent),
    [dates.format(afterMidnight), dates.format(beforeMidnight), 'Date unknown']);
  assert.deepEqual(days.map(day => day.querySelector('h3 span').textContent), ['2 episodes','1 episode','1 episode']);
  assert.deepEqual([...days[0].querySelectorAll('small')].map(item => item.textContent),
    ['Impel Down · Episode 3', 'Impel Down · Episode 2']);
  assert.match(days[0].textContent, /From One Hell to Another/);
  key('Escape');
  assert.ok(hidden($('history-modal')));
  assert.equal(doc.activeElement, $('btn-profile'));
  $('open-history').click();
  $('history-days').querySelector('a').click();
  await tick(20);
  assert.equal(w.location.hash, '#/watch/24/3/Dub');
  assert.ok(!hidden($('player-overlay')));
  assert.ok(hidden($('history-modal')));
});

test('history excludes partial plays, queued suggestions and undone manual marks, and clears on account changes', async t => {
  const { w, $, doc, emit, video } = await site(t, '#/arc/24', syncBackend().connect);
  w.playEpisode(24, 1, 'Dub');
  emit('playing');
  video.currentTime = 100;
  video.pause();
  w.closePlayer(false);
  await tick();
  $('open-history').click();
  assert.ok($('history-days').querySelector('.empty'));
  $('history-backdrop').click();
  doc.querySelector('[data-ep="1"] .ep-watch').click();
  await tick();
  $('open-history').click();
  assert.equal(doc.querySelectorAll('.history-entry').length, 1);
  assert.match($('history-days').textContent, /Impel Down · Episode 1/);
  $('history-close').click();
  doc.querySelector('[data-ep="1"] .ep-watch').click();
  await tick();
  $('open-history').click();
  assert.ok($('history-days').querySelector('.empty'));
  $('history-close').click();
  $('watch-arc').click();
  await tick();
  $('open-history').click();
  assert.equal(doc.querySelector('.history-day h3 span').textContent, '10 episodes');
  w.changeUser('other');
  await tick();
  assert.ok(hidden($('history-modal')));
  assert.equal($('history-days').textContent, '');
  $('open-history').click();
  assert.ok($('history-days').querySelector('.empty'));
});

test('replay keeps the prior completion through offline sync and counts once per episode per day', async t => {
  const db = syncBackend();
  const a = await site(t, '#/', db.connect);
  const b = await site(t, '#/', db.connect);
  const { w, emit, video } = a;
  let now = new Date(2026, 11, 1, 20).getTime();
  w.Date.now = () => now;
  async function complete() {
    w.playEpisode(24, 1, 'Dub');
    emit('playing');
    video.currentTime = 90;
    emit('timeupdate');
    now += 1000;
    video.currentTime = 1463;
    emit('timeupdate');
    w.closePlayer(false);
    await tick();
  }
  await complete();
  await complete();
  a.$('open-history').click();
  assert.equal(a.doc.querySelectorAll('.history-entry').length, 1);
  a.$('history-close').click();
  Object.defineProperty(w.navigator, 'onLine', {value:false, configurable:true});
  now = new Date(2026, 11, 2, 15).getTime();
  await complete();
  a.$('open-history').click();
  assert.equal(a.doc.querySelectorAll('.history-entry').length, 2);
  Object.defineProperty(w.navigator, 'onLine', {value:true});
  await w.syncProgressFromDB();
  assert.equal(w.hasPending(), false);
  b.$('open-history').click();
  await b.w.syncProgressFromDB();
  assert.deepEqual([...b.doc.querySelectorAll('.history-day h3 span')].map(s => s.textContent), ['1 episode','1 episode']);
  assert.equal(b.w.watchedEpisodes().size, 1);
  assert.equal(b.w.continueWatchingItems(b.w.getCW()).length, 0);
});

async function bufferPlayer(t, register, replyDelay = 0, routeHash = '#/watch/24/1/Dub') {
  let handleRange, route, workers;
  const messages = [];
  const controller = { postMessage(data) {
    messages.push(data);
    route?.({source:{id:'tab'}, data, waitUntil() {}});
  } };
  const player = await site(t, routeHash, w => {
    if (routeHash.startsWith('#/watch/35/')) enableWano(w);
    w.Blob = Blob;
    workers = new w.EventTarget();
    workers.controller = register ? null : controller;
    workers.register = register ? () => register(controller) : async () => ({active:controller});
    Object.defineProperty(w.navigator, 'serviceWorker', {value:workers});
  });
  const {w, video, emit, $} = player;
  emit('loadedmetadata');
  emit('playing');
  $('btn-settings').click();
  const self = {
    location: new URL('https://test.invalid/sw.js'),
    clients: {
      get: async () => ({postMessage(data, ports) {
        const send = () => workers.dispatchEvent(new w.MessageEvent('message', {data, ports}));
        if (replyDelay) setTimeout(send, replyDelay);
        else send();
      }}),
      claim: async () => {
        workers.controller = controller;
        workers.dispatchEvent(new w.Event('controllerchange'));
      }
    },
    addEventListener(name, fn) {
      if (name === 'fetch') handleRange = fn;
      if (name === 'message') route = fn;
    }
  };
  require('node:vm').runInNewContext(read('version.js') + '\n' + read('sw.js'), {
    self, importScripts() {}, URL, MessageChannel, Response, Headers, clearTimeout, setTimeout,
    fetch: async (request, opts) => ({network: true, range: (opts || request).headers.get('Range')})
  });
  for (const data of messages) route({source:{id:'tab'}, data});
  function range(bytes, url = video.src, destination = 'video', clientId = 'tab') {
    let result;
    const request = {method:'GET', mode:'cors', destination, url, headers: new Headers(bytes == null ? {} : {Range: 'bytes=' + bytes})};
    handleRange({request, clientId, respondWith(value) { result = value; }});
    return result;
  }
  const requests = [];
  let size = 1000;
  w.fetch = async (url, options) => {
    if (options.method === 'HEAD') return {ok:true, headers:new Headers({'Content-Length':size})};
    return new Promise((resolve, reject) => requests.push({
      range:options.headers.Range, signal:options.signal, fail:reject,
      finish(data, status = 206) { resolve(new Response(data, {status})); }
    }));
  };
  return {...player, requests, range, claim:self.clients.claim, setSize(value) { size = value; }, button:$('buffer-video')};
}

test('Buffer Video waits for first control and continues without reloading the player', async t => {
  let finish, attempts = 0;
  const { video, $, button, requests, claim } = await bufferPlayer(t, () => {
    attempts++;
    return new Promise(resolve => { finish = resolve; });
  });
  const src = video.src;
  button.click();
  assert.match($('buffer-label').textContent, /Connecting/);
  assert.equal(attempts, 1);
  finish({active:null});
  await tick();
  assert.equal(requests.length, 0);
  video.currentTime = 12;
  await claim();
  await tick();
  assert.equal(requests[0].range, 'bytes=0-63');
  assert.equal(video.currentTime, 12);
  assert.equal(video.src, src);
  assert.ok(!video.paused);
});

test('a failed registration can recover by asking an active worker to claim the tab', async t => {
  let calls = 0;
  const { $, button, requests, range } = await bufferPlayer(t, async active => {
    if (++calls === 1) throw Error('Startup unavailable');
    return {active};
  });
  button.click();
  await tick();
  assert.equal(calls, 2);
  assert.equal(requests.length, 1);
  requests[0].finish(new Uint8Array(1000));
  await tick();
  assert.equal($('buffer-label').textContent, 'Buffered to End');
  assert.equal((await range('123-456')).status, 206);
});

test('cancel or episode change during worker setup cannot start a late download', async t => {
  for (const action of ['cancel', 'next']) {
    const { $, w, button, requests, claim } = await bufferPlayer(t, async () => ({active:null}));
    button.click();
    if (action === 'cancel') button.click();
    else w.playIndex(1);
    await claim();
    await tick();
    assert.equal(requests.length, 0);
    assert.equal($('buffer-label').textContent, 'Buffer Video');
  }
});

test('unavailable and unresponsive workers leave streaming usable without a reload prompt', async t => {
  const unavailable = await site(t, '#/watch/24/1/Dub');
  unavailable.$('buffer-video').click();
  assert.match(unavailable.$('toast-container').lastChild.innerText, /service workers/);
  assert.ok(!unavailable.video.paused);
  const { w, $, button, requests, video } = await bufferPlayer(t, async () => ({active:null}));
  let expire;
  const schedule = w.setTimeout;
  w.setTimeout = (fn, ms) => ms === 10000 ? (expire = fn, 999) : schedule(fn, ms);
  button.click();
  expire();
  await tick();
  assert.equal(requests.length, 0);
  assert.equal($('buffer-label').textContent, 'Buffer Video');
  assert.match($('toast-container').lastChild.innerText, /couldn’t connect/);
  assert.ok(!video.paused);
});

test('ordinary playback bypasses the service worker and explicit buffers survive recovery', async t => {
  const { video, emit, button, requests, range } = await bufferPlayer(t);
  assert.equal(range('0-'), undefined);
  // Another tab may have its own buffer, even for the same URL.
  assert.ok((await range('0-', video.src, 'video', 'other')).network);
  button.click();
  await tick();
  requests[0].finish(new Uint8Array(1000));
  await tick();
  video.currentTime = 1497;
  Object.defineProperty(video, 'error', { value: { code: 1 }, configurable: true });
  emit('error');
  delete video.error;
  emit('loadedmetadata');
  assert.equal(video.currentTime, 1497);
  assert.ok(new URL(video.src).searchParams.has('op_retry'));
  assert.equal((await range('200-')).status, 206);
});

function box(name, ...fields) {
  const uint = value => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
  };
  const payload = Buffer.concat(fields.map(f => typeof f === 'number' ? uint(f) : f));
  return Buffer.concat([uint(payload.length + 8), Buffer.from(name), payload]);
}

test('fast-start MP4 retains its leading index and starts at the preceding keyframe', async t => {
  const { video, button, requests, range, setSize } = await bufferPlayer(t);
  const fileType = box('ftyp', 0, 0);
  const movie = box('moov', box('trak', box('mdia',
    box('hdlr', 0, 0, Buffer.from('vide')), box('mdhd', 0, 0, 0, 1),
    box('minf', box('stbl', box('stts', 0, 1, 1500, 1),
      box('stss', 0, 2, 1, 501), box('stsc', 0, 1, 1, 500, 1),
      box('stco', 0, 3, 256, 500000, 600000))))));
  const original = Buffer.concat([fileType, movie, box('mdat', Buffer.alloc(750000, 12))]);
  setSize(original.length);
  video.currentTime = 1200;
  button.click();
  for (let i = 0; i < 4; i++) {
    await tick();
    const [start,end] = requests[i].range.slice(6).split('-').map(Number);
    if (i === 3) assert.equal(start, 500000 - 128 * 1024);
    requests[i].finish(original.subarray(start,end + 1));
  }
  await tick();
  const index = await range('0-' + (fileType.length + movie.length - 1));
  assert.deepEqual(Buffer.from(await index.arrayBuffer()), Buffer.concat([fileType, movie]));
  assert.equal((await range('500000-')).status, 206);
});

test('Buffer Video fills only the unbuffered tail and serves native seeks without changing sources', async t => {
  const { video, emit, $, button, requests, w, range, setSize } = await bufferPlayer(t);
  const src = video.src;
  const overlap = 128 * 1024;
  const startByte = 300000, size = 500000;
  const movie = box('moov', box('trak', box('mdia',
    box('hdlr', 0, 0, Buffer.from('vide')), box('mdhd', 0, 0, 0, 1),
    box('minf', box('stbl', box('stts', 0, 1, 1500, 1),
      box('stsc', 0, 1, 1, 750, 1), box('stco', 0, 2, 64, startByte + overlap))))));
  const payload = Buffer.alloc(size - 8 - movie.length);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  const original = Buffer.concat([box('mdat', payload), movie]);
  setSize(size);
  // At 700s, native playback already covers the lead up to the chunk at 750s.
  Object.defineProperty(video, 'buffered', {value:{length:1, start:()=>650, end:()=>750}});
  video.currentTime = 700;
  $('playback-speed').value = '1.5';
  $('playback-speed').dispatchEvent(new w.Event('input'));
  assert.equal($('buffer-label').textContent, 'Buffer Video');
  button.click();
  await tick();
  const index = size - movie.length;
  for (const [start, end] of [[0, 63], [index, size - 1], [64, 63 + overlap], [startByte, index - 1]]) {
    assert.equal(requests.at(-1).range, 'bytes=' + start + '-' + end);
    requests.at(-1).finish(original.subarray(start, end + 1));
    await tick();
  }
  assert.equal(requests.length, 4);
  assert.equal($('buffer-progress').getAttribute('aria-valuenow'), '100');
  assert.equal($('buffer-ahead').style.left, '50%');
  assert.equal($('buffer-ahead').style.width, '50%');
  assert.ok(!video.paused && button.disabled);
  assert.equal(video.currentTime, 700);
  assert.equal(video.playbackRate, 1.5);
  assert.equal(video.src, src);
  const tail = await range('300000-');
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get('Content-Range'), 'bytes 300000-499999/500000');
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), original.subarray(startByte));
  for (const [first,last] of [[0,63], [50,511], [300001,300451], [index-50,index+99]]) {
    const seek = await range(first + '-' + last);
    assert.deepEqual(Buffer.from(await seek.arrayBuffer()), original.subarray(first, last+1));
  }
  const suffix = await range('-100');
  assert.equal(suffix.headers.get('Content-Range'), 'bytes 499900-499999/500000');
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), original.subarray(-100));
  assert.equal((await range('200000-250000')).range, 'bytes=200000-250000');
  assert.equal((await range('200000-')).range, 'bytes=200000-299999');
  assert.equal(range('300000-', src, ''), undefined);
  assert.ok((await range('300000-', src.replace('ID01', 'ID02'))).network);
  video.currentTime = 815;
  emit('seeked');
  assert.equal(w.getCW()['24:1:Dub'].time, 815);
  $('english-captions').click();
  assert.match(video.querySelector('track').src, /\/subtitles\/ImpelDown\/ID01.en.vtt$/);
  w.playIndex(1);
  assert.equal(range('300-', src), undefined);
  assert.ok(!button.disabled && hidden($('buffer-progress')));
  assert.equal($('buffer-ahead').style.width, '0%');
});

test('buffer ring tracks usable ranges as they arrive, and cancel discards them without resuming playback', async t => {
  const { video, $, button, requests, range, setSize } = await bufferPlayer(t);
  const size = 4 * 1024 * 1024;
  video.pause();
  setSize(2 * size);
  button.click();
  await tick();
  assert.equal(requests[0].range, 'bytes=0-' + (size - 1));
  requests[0].finish(new Uint8Array(size));
  await tick(20);
  assert.equal($('buffer-progress').getAttribute('aria-valuenow'), '50');
  assert.equal(requests[1].range, 'bytes=' + size + '-' + (2 * size - 1));
  assert.equal((await range('10-20')).status, 206);
  assert.ok((await range(size + '-')).network);
  button.click();
  assert.ok(requests[1].signal.aborted);
  requests[1].finish(new Uint8Array(size));
  await tick();
  assert.ok(hidden($('buffer-progress')) && video.paused);
  assert.equal(range('10-20'), undefined);
});

test('leaving or advancing aborts pending buffers and ignores late responses', async t => {
  const { w, video, $, button, requests } = await bufferPlayer(t);
  button.click();
  await tick();
  w.playIndex(1);
  assert.ok(requests[0].signal.aborted);
  requests[0].finish(new Uint8Array(1000));
  await tick();
  assert.match(video.src, /ID02.mp4$/);
  assert.ok(hidden($('buffer-progress')));
  button.click();
  await tick();
  w.closePlayer(false);
  assert.ok(requests[1].signal.aborted);
  requests[1].finish(new Uint8Array(1000));
  await tick();
  assert.ok(!video.hasAttribute('src') && !button.disabled);
});

test('slow worker replies serve completed buffers, including a full GET and an offline recovery', async t => {
  const { w, video, emit, button, requests, range, $ } = await bufferPlayer(t, null, 600);
  $('english-captions').click();
  const track = video.querySelector('track');
  button.click();
  await tick();
  const original = Buffer.alloc(1000, 42);
  requests[0].finish(original);
  await tick();
  Object.defineProperty(w.navigator, 'onLine', {value:false});
  video.currentTime = 321;
  Object.defineProperty(video, 'error', {value:{code:2}, configurable:true});
  emit('error');
  delete video.error;
  emit('loadedmetadata');
  assert.equal(video.currentTime, 321);
  assert.equal(video.querySelector('track'), track);
  assert.ok(hidden($('player-error')));
  const [full, part] = await Promise.all([range(null), range('206-209')]);
  assert.equal(full.status, 200);
  assert.equal(full.headers.has('Content-Range'), false);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), original);
  assert.equal(part.status, 206);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), original.subarray(206,210));
});

test('a stalled native request gets one recovery attempt after the buffer finishes', async t => {
  const { w, video, emit, button, requests } = await bufferPlayer(t);
  button.click();
  await tick();
  requests[0].finish(new Uint8Array(1000));
  await tick();
  const original = video.src;
  video.currentTime = 375;
  let spinner, recover;
  const schedule = w.setTimeout;
  w.setTimeout = (fn, ms) => {
    if (ms === 400) { spinner = fn; return 10001; }
    if (ms === 5000) { recover = fn; return 10002; }
    return schedule(fn, ms);
  };
  emit('waiting');
  spinner();
  video.currentTime++;
  recover();
  assert.equal(video.src, original);
  emit('waiting');
  spinner();
  recover();
  assert.notEqual(video.src, original);
  emit('loadedmetadata');
  assert.equal(video.currentTime, 376);
  emit('waiting');
  spinner();
  recover();
  assert.equal(video.currentTime, 376);
});

test('transient failures retry only the failed range and resume at the saved byte after exhaustion', async t => {
  const { w, $, button, requests, range, setSize } = await bufferPlayer(t);
  const size = 4 * 1024 * 1024;
  const wait = w.setTimeout;
  const delays = [];
  w.setTimeout = (fn, ms) => {
    if (![500,1000,2000].includes(ms)) return wait(fn, ms);
    delays.push(ms);
    return wait(fn, 0);
  };
  setSize(size + 1000);
  button.click();
  await tick();
  requests[0].finish(Buffer.alloc(size, 13));
  await tick(30);
  for (let i = 1; i <= 4; i++) {
    assert.equal(requests[i].range, 'bytes=' + size + '-' + (size + 999));
    if (i === 1) requests[i].fail(new TypeError('network'));
    else if (i === 2) requests[i].finish(new Uint8Array(12));
    else requests[i].finish(null, 503);
    await tick(10);
  }
  assert.deepEqual(delays, [500,1000,2000]);
  assert.equal($('buffer-label').textContent, 'Resume Buffering');
  assert.equal($('buffer-progress').getAttribute('aria-valuenow'), '99');
  assert.equal((await range('0-9')).status, 206);
  $('player-retry').click();
  assert.equal((await range('0-9')).status, 206);
  button.click();
  assert.equal(requests[5].range, requests[1].range);
  requests[5].finish(Buffer.alloc(1000, 17));
  await tick();
  assert.equal($('buffer-label').textContent, 'Buffered to End');
  const boundary = await range((size - 1) + '-' + size);
  assert.deepEqual([...new Uint8Array(await boundary.arrayBuffer())], [13,17]);
});

test('buffering resumes on reconnect and cancellation stops retry timers', async t => {
  const { w, $, button, requests, setSize } = await bufferPlayer(t);
  const size = 4 * 1024 * 1024;
  setSize(size * 2);
  button.click();
  await tick();
  requests[0].finish(Buffer.alloc(size));
  await tick(30);
  Object.defineProperty(w.navigator, 'onLine', {value:false, configurable:true});
  requests[1].fail(new TypeError('offline'));
  await tick();
  assert.equal($('buffer-progress').getAttribute('aria-valuenow'), '50');
  Object.defineProperty(w.navigator, 'onLine', {value:true});
  w.dispatchEvent(new w.Event('online'));
  assert.equal(requests[2].range, requests[1].range);
  requests[2].finish(null, 429);
  await tick();
  assert.match($('buffer-label').textContent, /Retrying/);
  button.click();
  await tick(550);
  assert.equal(requests.length, 3);
  assert.ok(hidden($('buffer-progress')));
});

test('invalid ranges and missing indexes never trigger a full-file fallback', async t => {
  const { video, $, button, requests } = await bufferPlayer(t);
  video.currentTime = 750;
  for (const [status, length] of [[200,1000], [403,12], [206,64]]) {
    button.click();
    await tick();
    assert.equal(requests.at(-1).range, 'bytes=0-63');
    requests.at(-1).finish(new Uint8Array(length), status);
    await tick();
    assert.ok(hidden($('buffer-progress')) && !button.disabled);
    assert.match(video.src, /ID01.mp4$/);
  }
  assert.equal(requests.length, 3);
  assert.equal(video.currentTime, 750);
});

test('a fully buffered episode needs no extra request', async t => {
  const {video, button, requests, $} = await bufferPlayer(t);
  Object.defineProperty(video, 'buffered', {value:{length:1,start:()=>0,end:()=>video.duration}});
  button.click();
  await tick();
  assert.equal(requests.length, 0);
  assert.ok(hidden($('buffer-progress')));
});

test('Next puts the selected episode first before metadata and keeps it ahead of the outgoing checkpoint', async t => {
  const { w, video, emit, $, doc } = await site(t, '#/watch/24/1/Dub');
  w.Date.now = () => 10000;
  emit('loadedmetadata');
  emit('playing');
  video.currentTime = 378;
  $('btn-next').click();
  const selected = () => w.continueWatchingItems(w.getCW())[0];
  assert.equal(selected().ep, 2);
  assert.ok(w.isUpNext(selected()));
  assert.equal(w.getCW()['24:1:Dub'].time, 378);
  assert.equal(w.watchedEpisodes().size, 0);
  emit('loadedmetadata');
  emit('playing');
  video.currentTime = 3;
  emit('seeked');
  assert.equal(selected().ep, 2);
  video.currentTime = 6;
  emit('seeked');
  assert.equal(selected().time, 6);
  $('btn-next').click();
  w.closePlayer(false);
  w.renderHome();
  assert.equal(doc.querySelectorAll('.cw-card').length, 1);
  assert.match(doc.querySelector('.cw-number').textContent, /EP 3\//);
  assert.equal(doc.querySelector('.cw-time').textContent, 'Up next');
  assert.equal(w.getCW()['24:2:Dub'].time, 6);
});

test('Next Arc promotes the saved episode before loading and syncs without overwriting another device', async t => {
  const db = syncBackend();
  const key = 'shared/23/1/Dub';
  db.rows.set(key, {user_id:'shared', season:23, ep:1, lang:'Dub', time:188, updated_at:new Date(5000).toISOString()});
  const a = await site(t, '#/watch/22/11/Dub', db.connect);
  const b = await site(t, '#/', db.connect);
  a.emit('loadedmetadata');
  a.emit('playing');
  a.video.currentTime = a.video.duration;
  a.emit('ended');
  db.rows.get(key).time = 231;
  a.$('btn-next-arc').click();
  const selected = a.w.continueWatchingItems(a.w.getCW())[0];
  assert.equal(selected.season, 23);
  assert.equal(selected.ep, 1);
  assert.equal(selected.time, 188);
  a.w.closePlayer(false);
  await tick();
  assert.equal(db.rows.get(key).time, 231);
  assert.ok(Date.parse(db.rows.get(key).updated_at) > 5000);
  await b.w.syncProgressFromDB();
  assert.match(b.doc.querySelector('.cw-arc').textContent, /Amazon Lily/);
  assert.match(b.doc.querySelector('.cw-time').textContent, /3:51/);
  assert.equal(b.w.watchedEpisodes().has('23:1'), false);
});

test('confirmed Next syncs a fresh Up next card without waiting for playback and respects completed episodes', async t => {
  const db = syncBackend();
  const a = await site(t, '#/watch/24/1/Dub', db.connect);
  const b = await site(t, '#/', db.connect);
  a.emit('playing');
  a.video.currentTime = 369;
  a.key('n');
  assert.equal(a.w.getCW()['24:2:Dub'], undefined);
  a.key('n');
  assert.equal(a.w.continueWatchingItems(a.w.getCW())[0].ep, 2);
  await tick();
  await b.w.syncProgressFromDB();
  assert.equal(b.doc.querySelectorAll('.cw-card').length, 1);
  assert.match(b.doc.querySelector('.cw-number').textContent, /EP 2\//);
  assert.equal(b.doc.querySelector('.cw-time').textContent, 'Up next');
  a.w.setWatched(24, 3, true);
  a.$('btn-next').click();
  assert.ok(a.w.watchedEpisodes().has('24:3'));
  assert.equal(a.w.getCW()['24:3:Dub'], undefined);
});

test('offline Next Arc survives closing before playback, reload and reconnect', async t => {
  const db = syncBackend();
  const offline = w => {
    Object.defineProperty(w.navigator, 'onLine', {value:false, configurable:true});
    db.connect(w);
  };
  const a = await site(t, '#/watch/22/11/Dub', db.connect);
  Object.defineProperty(a.w.navigator, 'onLine', {value:false, configurable:true});
  a.w.dispatchEvent(new a.w.Event('offline'));
  assert.equal(a.$('offline-screen'), null);
  a.emit('playing');
  a.video.currentTime = a.video.duration;
  a.emit('ended');
  a.$('btn-next-arc').click();
  a.w.closePlayer(false);
  assert.ok(a.w.getCW()['23:1:Dub'].pending);
  assert.equal(db.rows.size, 0);
  const b = await site(t, '#/', w => {
    for (const key of Object.keys(a.w.localStorage)) w.localStorage.setItem(key, a.w.localStorage.getItem(key));
    offline(w);
  });
  assert.ok(b.$('offline-screen'));
  assert.equal(b.doc.querySelector('.cw-card'), null);
  assert.ok(b.w.getCW()['23:1:Dub'].pending);
  Object.defineProperty(b.w.navigator, 'onLine', {value:true});
  b.w.dispatchEvent(new b.w.Event('online'));
  await tick();
  assert.equal(b.$('offline-screen'), null);
  assert.match(b.doc.querySelector('.cw-arc').textContent, /Amazon Lily/);
  assert.equal(b.doc.querySelector('.cw-time').textContent, 'Up next');
  assert.equal(db.rows.get('shared/23/1/Dub').time, 1);
  assert.equal(b.w.hasPending(), false);
});

test('autoplay syncs the next episode before it loads and preserves its resume position', async t => {
  const db = syncBackend();
  db.rows.set('shared/24/2/Dub', {user_id:'shared', season:24, ep:2, lang:'Dub', time:245, updated_at:new Date(1000).toISOString()});
  db.rows.set('shared/24/4/Dub', {user_id:'shared', season:24, ep:4, lang:'Dub', time:610, updated_at:new Date(2000).toISOString()});
  const a = await site(t, '#/watch/24/1/Dub', db.connect);
  const b = await site(t, '#/', db.connect);
  a.emit('loadedmetadata');
  a.emit('playing');
  a.video.currentTime = a.video.duration - 4;
  a.emit('timeupdate');
  const selected = () => a.w.continueWatchingItems(a.w.getCW())[0];
  assert.equal(selected().ep, 4);
  a.video.currentTime = a.video.duration;
  a.emit('ended');
  assert.equal(selected().ep, 2);
  assert.equal(selected().time, 245);
  a.w.closePlayer(false);
  await tick();
  await b.w.syncProgressFromDB();
  assert.match(b.doc.querySelector('.cw-number').textContent, /EP 2\//);
  assert.match(b.doc.querySelector('.cw-time').textContent, /4:05/);
  assert.ok(!b.w.watchedEpisodes().has('24:2'));
});

test('finishing an arc queues the next premiere at 97.5% without clicking Next Arc or starting playback', async t => {
  const db = syncBackend();
  const a = await site(t, '#/watch/31/48/Dub', db.connect);
  a.$('pref-autoplay').click();
  a.emit('loadedmetadata');
  a.emit('playing');
  a.video.currentTime = a.video.duration * 0.975 - 0.1;
  a.emit('timeupdate');
  assert.equal(a.w.getCW()['32:1:Dub'], undefined);
  a.video.currentTime = a.video.duration * 0.975;
  a.emit('timeupdate');
  const next = a.w.getCW()['32:1:Dub'];
  assert.ok(a.w.isUpNext(next));
  assert.equal(a.w.continueWatchingItems(a.w.getCW())[0].season, 32);
  a.emit('timeupdate');
  assert.equal(a.w.getCW()['32:1:Dub'].lastWatched, next.lastWatched);
  assert.match(a.video.src, /DR048.mp4$/);
  a.w.closePlayer(false);
  await tick();
  const b = await site(t, '#/', db.connect);
  assert.equal(b.doc.querySelector('.cw-arc').textContent, 'Zou');
  assert.equal(b.doc.querySelector('.cw-number').textContent, 'EP 1/10');
  assert.equal(b.doc.querySelector('.cw-time').textContent, 'Up next');
  assert.ok(!b.w.watchedEpisodes().has('32:1'));
});

test('arc completion preserves a premiere resume point and skips watched or unavailable premieres', async t => {
  const {w,video,emit} = await site(t);
  const finish = (season, ep) => {
    w.playEpisode(season, ep, 'Dub');
    emit('loadedmetadata');
    emit('playing');
    video.currentTime = video.duration;
    emit('ended');
  };
  w.setCW({'23:1:Dub':{season:23,ep:1,lang:'Dub',time:321,duration:1500,lastWatched:1}});
  finish(22,11);
  assert.equal(w.getCW()['23:1:Dub'].time,321);
  w.setWatched(24,1,true);
  finish(23,5);
  assert.equal(w.getCW()['24:1:Dub'],undefined);
  finish(33,39);
  assert.equal(w.getCW()['34:1:Dub'],undefined);
});

test('browsers with native audioTracks also load the separate single-language files', async t => {
  const { w, $, video, emit } = await site(t, '#/watch/35/60/Dub', w => {
    enableWano(w);
    w.localStorage.setItem('onepace.audio', 'Sub');
    w.localStorage.setItem('onepace.captions', 'on');
    Object.defineProperty(w.document.getElementById('video'), 'audioTracks', {
      value: [{language:'jpn', enabled:true}]
    });
  });
  const base = 'https://one-pace.s3.us-east-2.amazonaws.com/';
  assert.equal(video.src, base + 'japanese/Wano/WA60.mp4');
  emit('loadedmetadata');
  assert.ok(!hidden($('audio-track-row')));
  assert.equal($('audio-track').value, 'Sub');
  assert.equal(video.querySelector('track').src, base + 'subtitles/Wano/WA60.ja.en.vtt');
  video.currentTime = 600;
  video.pause();
  $('audio-track').value = 'Dub';
  $('audio-track').dispatchEvent(new w.Event('change'));
  emit('loadedmetadata');
  assert.equal(video.src, base + 'Wano/WA60.mp4');
  assert.equal(video.querySelector('track').src, base + 'subtitles/Wano/WA60.en.vtt');
  assert.equal(video.currentTime, 600);
  assert.ok(video.paused);
  assert.equal(w.localStorage.getItem('onepace.audio'), 'Dub');
  w.playEpisode(35, 59, 'Dub');
  emit('loadedmetadata');
  assert.ok(hidden($('audio-track-row')));
});

test('switching playback files keeps playback position, paused state, speed and watch identity', async t => {
  const { w, $, video, emit } = await site(t, '#/watch/35/60/Dub', w => {
    enableWano(w);
    Object.defineProperty(w.document.getElementById('video'), 'audioTracks', {value:undefined});
    const workers = new w.EventTarget();
    workers.controller = { postMessage() {} };
    workers.register = async () => ({active:workers.controller});
    Object.defineProperty(w.navigator, 'serviceWorker', {value:workers});
    w.localStorage.setItem('onepace.speed', '1.5');
  });
  emit('loadedmetadata');
  emit('playing');
  const original = video.src;
  $('english-captions').click();
  video.currentTime = 1497;
  video.pause();
  const change = value => {
    $('audio-track').value = value;
    $('audio-track').dispatchEvent(new w.Event('change'));
    emit('loadedmetadata');
  };
  change('Sub');
  assert.match(video.src, /\/japanese\/Wano\/WA60\.mp4$/);
  assert.match(video.querySelector('track').src, /WA60\.ja\.en\.vtt$/);
  assert.equal(video.currentTime, 1497);
  assert.equal(video.paused, true);
  assert.equal(video.playbackRate, 1.5);
  assert.equal(w.location.hash, '#/watch/35/60/Dub');
  await video.play();
  change('Dub');
  assert.match(video.querySelector('track').src, /WA60\.en\.vtt$/);
  assert.equal(video.src, original);
  assert.equal(video.paused, false);
  assert.equal(video.currentTime, 1497);
  change('Sub');
  $('btn-next').click();
  assert.match(video.src, /\/japanese\/Wano\/WA61\.mp4$/);
  emit('loadedmetadata');
  assert.equal($('audio-track').value, 'Sub');
  assert.match(video.querySelector('track').src, /WA61\.ja\.en\.vtt$/);
  video.currentTime = 91;
  Object.defineProperty(video, 'error', {value:{code:3}, configurable:true});
  emit('error');
  delete video.error;
  emit('loadedmetadata');
  assert.equal($('audio-track').value, 'Dub');
  assert.equal(video.currentTime, 91);
  assert.equal(w.localStorage.getItem('onepace.audio'), 'Sub');
  assert.match(video.querySelector('track').src, /WA61\.en\.vtt$/);
});

test('changing languages clears the old file buffer and never serves its ranges as the other language', async t => {
  const {video, emit, $, button, requests, w, range} = await bufferPlayer(t, null, 0, '#/watch/35/60/Dub');
  const dub = video.src;
  button.click();
  await tick();
  requests[0].finish(new Uint8Array(1000).fill(7));
  await tick();
  assert.equal((await range('10-19')).status, 206);
  $('audio-track').value = 'Sub';
  $('audio-track').dispatchEvent(new w.Event('change'));
  emit('loadedmetadata');
  assert.match(video.src, /\/japanese\/Wano\/WA60\.mp4$/);
  assert.equal($('buffer-label').textContent, 'Buffer Video');
  assert.ok(!button.disabled);
  button.click();
  await tick();
  requests[1].finish(new Uint8Array(1000).fill(9));
  await tick();
  assert.ok((await range('10-19', dub)).network);
  const result = await range('10-19');
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), Buffer.alloc(10, 9));
});

test('the worker routes old alternate-track requests to the Japanese file and preserves Range', async () => {
  const handlers = {};
  const self = {location:new URL('https://test.invalid/sw.js'), addEventListener(name, fn) { handlers[name] = fn; }};
  require('node:vm').runInNewContext(read('version.js') + '\n' + read('sw.js'), {
    self, importScripts() {}, URL, fetch: async (url, options) => ({url,range:options.headers.get('Range')})
  });
  const request = {method:'GET', destination:'video', headers:new Headers({Range:'bytes=44-99'}),
    url:'https://one-pace.s3.us-east-2.amazonaws.com/Wano/WA60.mp4?op_jpn=100,30,70'};
  let response;
  handlers.fetch({request, respondWith(task) { response = task; }});
  assert.deepEqual(await response, {url:'https://one-pace.s3.us-east-2.amazonaws.com/japanese/Wano/WA60.mp4',range:'bytes=44-99'});
});

test('Firefox can start and switch Japanese playback with no worker, including a direct retry', async t => {
  const { w, $, video, emit } = await site(t, '#/watch/35/49/Dub', w => {
    enableWano(w);
    Object.defineProperty(w.document.getElementById('video'), 'audioTracks', {value:undefined});
    w.localStorage.setItem('onepace.audio', 'Sub');
    w.localStorage.setItem('onepace.captions', 'on');
  });
  assert.equal(w.navigator.serviceWorker, undefined);
  assert.match(video.src, /\/japanese\/Wano\/WA49\.mp4$/);
  assert.match(video.querySelector('track').src, /\/subtitles\/Wano\/WA49\.ja\.en\.vtt$/);
  emit('loadedmetadata');
  const urls = [];
  w.fetch = async url => { urls.push(String(url)); return {ok:true, text:async () => 'WEBVTT\n'}; };
  w.URL.createObjectURL = () => 'blob:test';
  w.URL.revokeObjectURL = () => {};
  w.openPlayer(246, true);
  emit('loadedmetadata');
  assert.ok(!video.hasAttribute('crossorigin'));
  for (const lang of ['Dub','Sub']) {
    $('audio-track').value = lang;
    $('audio-track').dispatchEvent(new w.Event('change'));
    emit('loadedmetadata');
    await tick();
    assert.equal(video.currentTime, 246);
    assert.equal(video.src.includes('/japanese/'), lang === 'Sub');
    assert.ok(!video.src.includes('op_jpn'));
    assert.equal(video.querySelectorAll('track').length, 1);
    const suffix = lang === 'Sub' ? '.ja.en.vtt' : '.en.vtt';
    assert.ok(urls.some(url => url.endsWith('/subtitles/Wano/WA49' + suffix)));
  }
  assert.ok(!urls.some(url => url.includes('/subtitles/japanese/') || url.includes('/previews/japanese/')));
});

test('Wano dual audio appears in both filters with distinct Dub and Sub tags and one card per episode', async t => {
  const { w, doc, video, emit } = await site(t, '#/arc/35', enableWano);
  const arc = catalog.arcs.find(a => a.season === 35);
  const dual = arc.episodes.filter(e => e.dualAudio);
  const all = doc.querySelectorAll('.ep-card');
  assert.equal(all.length, arc.episodes.length);
  assert.equal(doc.querySelectorAll('.ep-card .tag-sub').length, dual.length);
  assert.equal(doc.querySelectorAll('.ep-card .tag-dub').length, all.length);
  assert.match(doc.querySelector('.arc-stats-line').textContent, new RegExp(dual.length + ' Sub'));
  w.setLangFilter(35, 'Sub');
  assert.deepEqual([...doc.querySelectorAll('.ep-card')].map(card => Number(card.dataset.ep)), dual.map(e => e.ep));
  doc.querySelector('.ep-card[data-ep="60"]').click();
  assert.equal(doc.querySelector('#modal-body .tag-sub').textContent, 'Sub');
  w.playFromModal(60, 'Dub', true);
  emit('loadedmetadata');
  assert.match(video.src, /\/japanese\/Wano\/WA60\.mp4$/);
});

function settingsBackend() {
  const db = syncBackend(), writes = [], accounts = new Map();
  function connect(w) {
    db.connect(w);
    const client = w.supabase.createClient();
    let id = 'shared', listener;
    const user = () => ({ id, user_metadata: structuredClone(accounts.get(id) || {}) });
    w.switchProfile = next => {
      id = next;
      listener(id ? 'SIGNED_IN' : 'SIGNED_OUT', id ? { user: user() } : null);
    };
    client.auth = {
      onAuthStateChange(fn) { listener = fn; fn('INITIAL_SESSION', {user: user()}); },
      async getUser() { return { data: {user: user()} }; },
      async updateUser({data}) {
        if (w.failSync) return {error: new Error('Offline')};
        writes.push({id, data});
        accounts.set(id, {...accounts.get(id), ...data});
        listener('USER_UPDATED', {user: user()});
        return {data:{user:user()}};
      }
    };
    w.supabase.createClient = () => client;
  }
  return {writes, accounts, connect};
}

test('two profiles sync independent settings, caption resets and live audio without upload loops', async t => {
  const db = settingsBackend();
  const a = await site(t, '#/', w => {
    w.localStorage.setItem('onepace.speed','1.25');
    w.localStorage.setItem('unrelated.value','private');
    db.connect(w);
  });
  await a.w.syncSettings();
  const b = await site(t, '#/watch/35/60/Dub', w => { enableWano(w); db.connect(w); });
  b.emit('loadedmetadata');
  assert.equal(b.video.playbackRate, 1.25);
  b.video.currentTime = 112;
  const input = (id, value, type = 'input') => {
    a.$(id).value = value;
    a.$(id).dispatchEvent(new a.w.Event(type));
  };
  chooseColumns(a.w, 3);
  a.$('pref-autoplay').click();
  a.$('pref-ambilight').click();
  input('pref-intro', 'auto', 'change');
  input('pref-audio', 'Sub', 'change');
  input('caption-height', '25');
  input('caption-color', '#123456');
  input('caption-outline', '100');
  input('caption-alignment', 'top');
  input('ambilight-spread', '222');
  a.$('english-captions').click();
  a.$('settings-watched').click();
  a.$('accent-colors').querySelector('[title="Purple"]').click();
  b.w.setPlaybackSpeed(1.45);
  await a.w.syncSettings();
  await b.w.syncSettings();
  b.emit('loadedmetadata');
  await a.w.syncSettings();
  assert.equal(a.$('playback-speed').value, '1.45');
  assert.equal(b.video.currentTime,112);
  assert.match(b.video.src,/\/japanese\/Wano\/WA60\.mp4$/);
  assert.match(b.video.querySelector('track').src,/\/subtitles\/Wano\/WA60\.ja\.en\.vtt$/);
  assert.equal(b.$('pref-autoplay').checked, false);
  assert.equal(b.$('pref-intro').value, 'auto');
  assert.equal(b.$('settings-watched').checked, false);
  assert.equal(b.$('pref-ambilight').checked, true);
  assert.equal(b.$('settings-ambilight-spread').value, '222');
  assert.equal(b.$('caption-height').value, '25');
  assert.equal(b.$('caption-color').value, '#123456');
  assert.equal(b.$('caption-outline').value, '100');
  assert.equal(b.$('caption-alignment').value, 'top');
  assert.equal(b.w.readSetting('gridCols'), '3');
  assert.equal(b.w.readSetting('onepace.accent'), '#a855f7');
  assert.ok(!JSON.stringify(db.writes).includes('private'));
  assert.deepEqual(Object.keys(db.writes.at(-1).data), ['op_speed']);
  const count = db.writes.length;
  await b.w.syncSettings();
  assert.equal(db.writes.length, count);
  a.$('caption-reset').click();
  await a.w.syncSettings();
  await b.w.syncSettings();
  assert.equal(b.$('caption-height').value, '10');
  assert.equal(b.$('caption-outline').value, '0');
  assert.equal(b.$('caption-alignment').value, 'bottom');
});

test('pending settings survive a failed upload and stay isolated during account changes', async t => {
  const db = settingsBackend();
  const a = await site(t,'#/',db.connect);
  a.w.failSync = true;
  a.w.setPlaybackSpeed(1.7);
  await a.w.syncSettings();
  assert.match(a.$('profile-sync').textContent, /Settings sync failed/);
  const cache = a.w.localStorage.getItem('onepace.settings.shared');
  a.w.switchProfile('other');
  assert.equal(a.$('playback-speed').value, '1');
  a.w.failSync = false;
  await a.w.syncSettings();
  assert.equal(db.writes.length,0);
  const b = await site(t, '#/', w => {
    w.localStorage.setItem('onepace.settings.shared',cache);
    db.connect(w);
  });
  await b.w.syncSettings();
  assert.equal(db.accounts.get('shared').op_speed[1], '1.7');
  assert.equal(b.$('playback-speed').value, '1.7');
  b.w.switchProfile(null);
  assert.equal(b.$('playback-speed').value, '1');
});

test('the intro scanner uses one caption timeline for original and Japanese playback keys', async () => {
  const { introCaptions } = await import('../scripts/scan-intros.mjs');
  const base = 'https://one-pace.s3.us-east-2.amazonaws.com/';
  for (const path of ['Wano/WA60.mp4', 'japanese/Wano/WA60.mp4', 'Wano/WA60.mp4?op_jpn=1,2,3']) {
    assert.equal(introCaptions(base + path).href, base + 'subtitles/Wano/WA60.en.vtt');
  }
});

function durationMovie(ticks = 1234567) {
  const track = (kind, time) => box('trak', box('tkhd', 0, 0, 0, 1, 0, time),
    box('mdia', box('mdhd', 0, 0, 0, 1000, time), box('hdlr', 0, 0, Buffer.from(kind))));
  // A long chapter track can set the movie duration, and audio can come first.
  return box('moov', box('mvhd', 0, 0, 0, 1000, 2733900), track('soun', 1200000), track('vide', ticks));
}

function serveRange(bytes, options) {
  const [start, requested] = options.headers.Range.slice(6).split('-').map(Number);
  assert.ok(requested - start < 512);
  const end = Math.min(bytes.length - 1, requested);
  return new Response(bytes.subarray(start, end + 1), { status: 206,
    headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } });
}

test('the scanner skips MP4 media data and takes the video timeline for both layouts', async t => {
  const { videoDuration } = await import('../scripts/scan-intros.mjs');
  const ftyp = box('ftyp', 0, 0);
  const payload = box('mdat', Buffer.alloc(64000));
  const movie = durationMovie();
  let file = Buffer.concat([ftyp, movie, payload]);
  const ranges = [];
  t.mock.method(global, 'fetch', async (_, options) => {
    ranges.push(options.headers.Range);
    return serveRange(file, options);
  });
  assert.equal(await videoDuration('fast.mp4'), 1234.567);
  assert.deepEqual(ranges, ['bytes=0-511']);
  file = Buffer.concat([ftyp, payload, movie]);
  assert.equal(await videoDuration('trailing.mp4'), 1234.567);
  const offset = ftyp.length + payload.length;
  assert.deepEqual(ranges.slice(1), ['bytes=0-511', `bytes=${offset}-${offset + 511}`]);
});

test('duration scan supports 64-bit headers and keeps a shorter presentation edit', async t => {
  const { videoDuration } = await import('../scripts/scan-intros.mjs');
  const version = 0x01000000;
  const movie = box('moov', box('mvhd', version, 0, 0, 0, 0, 1000000, 1, 2000000),
    box('trak', box('tkhd', version, 0, 0, 0, 0, 1, 0, 1, 1234),
      box('mdia', box('mdhd', version, 0, 0, 0, 0, 1000000, 1, 900000),
        box('hdlr', 0, 0, Buffer.from('vide')))));
  const extended = box('free', 0, 16);
  extended.writeUInt32BE(1);
  const file = Buffer.concat([extended, movie, box('mdat', Buffer.alloc(1024))]);
  t.mock.method(global, 'fetch', async (_, options) => serveRange(file, options));
  assert.equal(await videoDuration('long.mp4'), 4294.96853);
});

test('the scanner rejects full downloads, bad times and malformed byte ranges', async t => {
  const { videoDuration } = await import('../scripts/scan-intros.mjs');
  let response = new Response('ignored range');
  t.mock.method(global, 'fetch', async () => response);
  await assert.rejects(videoDuration('full.mp4'), /Invalid video range/);
  assert.ok(response.bodyUsed);
  response = new Response('abc', {status:206, headers:{'Content-Range':'bytes 100-102/1000'}});
  await assert.rejects(videoDuration('wrong.mp4'), /Invalid video range/);
  const bad = durationMovie(0);
  response = serveRange(Buffer.concat([bad, box('mdat', Buffer.alloc(800))]), {headers:{Range:'bytes=0-511'}});
  await assert.rejects(videoDuration('invalid.mp4'), /duration/);
  for (const status of [403, 404]) {
    response = new Response(null, {status});
    assert.equal(await videoDuration('missing.mp4'), null);
  }
});

test('scanning durations is independent of intro detection and preserves the original catalog format', async t => {
  const { scan } = await import('../scripts/scan-intros.mjs');
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'episode-scan-'));
  t.after(() => fs.rmSync(folder, {recursive:true, force:true}));
  const file = path.join(folder, 'data.json');
  const url = name => 'https://example.test/arc/' + name + '.mp4';
  const episodes = [
    {ep:1, title:"Luffy's", intro:{start:8,end:30}, dualAudio:true, url:url('WA60')},
    {ep:2, duration:1723, url:url('WA01')},
    {ep:3, url:url('TB01')},
    {ep:4, intro:{start:0,end:90}, url:url('TB02')},
    {ep:5, duration:17, url:url('missing')},
    {ep:6, url:null}
  ];
  const raw = '\uFEFF' + JSON.stringify({arcs:[{episodes}]}, null, 2).replaceAll('\n','\r\n').replace("'",'\\u0027');
  fs.writeFileSync(file, raw);
  const captions = [];
  const video = Buffer.concat([durationMovie(), box('mdat', Buffer.alloc(2000))]);
  t.mock.method(global, 'fetch', async (src, options) => {
    if (String(src).endsWith('.vtt')) {
      captions.push(new URL(src).pathname);
      return new Response(null, {status:404});
    }
    if (src === url('missing')) return new Response(null, {status:403});
    return serveRange(video, options);
  });
  await scan({file, durationsOnly:true});
  assert.equal(fs.readFileSync(file,'utf8'), raw);
  assert.equal(captions.length, 0);
  await scan({file, write:true});
  assert.deepEqual(captions.sort(), ['/subtitles/arc/TB01.en.vtt','/subtitles/arc/TB02.en.vtt']);
  const saved = fs.readFileSync(file, 'utf8');
  assert.ok(saved.startsWith('\uFEFF') && saved.includes('\\u0027') && !/(?<!\r)\n/.test(saved));
  for (const ep of episodes.slice(0, 4)) ep.duration = 1234.567;
  assert.deepEqual(JSON.parse(saved.trim()), {arcs:[{episodes}]});
  await scan({file, write:true, durationsOnly:true});
  assert.equal(fs.readFileSync(file,'utf8'), saved);
});

test('outro scanning detects ending markers, preserves measured intros and keeps existing outros', async t => {
  const { detectOutro, scan } = await import('../scripts/scan-intros.mjs');
  const vtt = (time, text) => `WEBVTT\n\n${time} --> 00:30:00.000\n${text}\n`;
  const padded = (time, text) => 'WEBVTT\n\n' + Array.from({ length: 24 }, (_, i) =>
    `00:00:${String(i).padStart(2, '0')}.000 --> 00:00:${String(i + 1).padStart(2, '0')}.000\nline ${String.fromCharCode(97 + i)} talk scene\n`).join('\n') +
    (time ? `\n${time} --> 00:30:00.000\n${text}\n` : '');
  assert.equal(detectOutro(vtt('00:29:35.700', '[ending theme in Japanese]'), 1865.13), 1775.7);
  assert.equal(detectOutro(vtt('00:18:30.250', '(End credits)'), 1200), 1110.25);
  assert.equal(detectOutro(vtt('00:10:00.000', '[ending theme in Japanese]'), 1200), null);
  assert.equal(detectOutro(vtt('00:19:40.000', '[outro]'), 1200), null);
  assert.equal(detectOutro(vtt('00:18:30.000', 'Dialogue line'), 1200), null);
  assert.equal(detectOutro(vtt('00:18:30.000', '[ending theme in Japanese]') + '\n00:19:00.000 --> 00:19:10.000\n[ending theme continues]\n', 1200), 1110);

  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'outro-scan-'));
  t.after(() => fs.rmSync(folder, {recursive:true, force:true}));
  const file = path.join(folder, 'data.json');
  const url = name => 'https://example.test/arc/' + name + '.mp4';
  const episodes = [
    {ep:1, intro:{start:0,end:90}, url:url('TB01')},
    {ep:2, intro:{start:0,end:90}, outroStart:1140, url:url('TB02')},
    {ep:3, intro:{start:0,end:91.65}, url:url('WA95')},
    {ep:4, intro:{start:0,end:90}, url:url('WA94')}
  ];
  const raw = '\uFEFF' + JSON.stringify({arcs:[{episodes}]}, null, 2).replaceAll('\n','\r\n');
  fs.writeFileSync(file, raw);
  const video = Buffer.concat([durationMovie(1272792), box('mdat', Buffer.alloc(2000))]);
  t.mock.method(global, 'fetch', async (src, options) => {
    const href = String(src);
    if (href.endsWith('TB01.en.vtt')) return new Response(padded('00:19:42.500', '[ending theme in Japanese]'));
    if (href.endsWith('TB02.en.vtt')) return new Response(padded());
    if (href.endsWith('WA95.en.vtt')) return new Response(padded('00:20:00.000', 'Lyrics'));
    if (href.endsWith('WA94.en.vtt')) return new Response(padded());
    return serveRange(video, options);
  });
  await scan({file, write:true, outrosOnly:true});
  const saved = fs.readFileSync(file, 'utf8');
  assert.ok(saved.startsWith('\uFEFF') && !/(?<!\r)\n/.test(saved));
  const parsed = JSON.parse(saved.trim()).arcs[0].episodes;
  assert.deepEqual(parsed.map(e => [e.intro, e.outroStart]), [
    [{start:0,end:90}, 1182.5],
    [{start:0,end:90}, 1140],
    [{start:0,end:91.65}, 1183],
    [{start:0,end:90}, undefined]
  ]);
});

// Installed-app launch and small-screen interactions.
test('the install manifest, icons and boot dependencies resolve locally under a nested deployment', () => {
  const base = 'https://test.invalid/site/';
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.display, 'standalone');
  for (const field of ['start_url', 'scope', 'id']) assert.equal(new URL(manifest[field], base).href, base);
  for (const size of [192, 512]) {
    const icon = manifest.icons.find(item => item.sizes === size + 'x' + size);
    const png = fs.readFileSync(path.join(__dirname, '..', icon.src));
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
  }
  for (const file of ['index.html', 'offline.html']) {
    const dom = new JSDOM(read(file), {url: base});
    const doc = dom.window.document;
    assert.equal(doc.querySelector('[rel=manifest]').href, base + 'manifest.webmanifest');
    assert.equal(doc.querySelector('meta[name="theme-color"]').content, manifest.theme_color);
    assert.match(doc.querySelector('meta[name=viewport]').content, /viewport-fit=cover/);
    for (const node of doc.querySelectorAll('script[src],link[href],#splash img')) {
      const url = node.src || node.href;
      assert.ok(url.startsWith(base), url);
      assert.ok(fs.existsSync(path.join(__dirname, '..', url.slice(base.length))), url);
      if (!url.endsWith('version.js')) assert.ok(read('sw.js').includes(url.slice(base.length)), url);
    }
    dom.window.close();
  }
});

test('Back restores a filtered episode list, its scroll position and the previous library search', async t => {
  const {w, doc, $, emit} = await site(t, '#/', enableWano);
  w.scrollTo = (x, y) => { w.scrollY = y; };
  const search = $('arc-search');
  search.value = 'wa-no';
  search.dispatchEvent(new w.Event('input'));
  assert.equal(doc.querySelectorAll('.arc-card:not([style*="none"])').length, 1);
  w.scrollY = 115;
  doc.querySelector('.arc-card[href="#/arc/35"]').click();
  assert.equal(w.scrollY, 0);
  doc.querySelector('.filter-btn[data-lang="Sub"]').click();
  w.scrollY = 583;
  doc.querySelector('[data-ep="60"] .ep-body').click();
  w.playFromModal(60, 'Dub', true);
  emit('loadedmetadata');
  assert.match($('video').src, /japanese/);
  const back = async trigger => {
    const changed = new Promise(resolve => w.addEventListener('hashchange', resolve, { once: true }));
    trigger.click();
    await changed;
  };
  await back($('player-back'));
  assert.equal(w.location.hash, '#/arc/35');
  assert.equal(doc.querySelector('.filter-btn.active').dataset.lang, 'Sub');
  assert.equal(w.scrollY, 583);
  await back(doc.querySelector('.brand-home'));
  assert.equal(w.location.hash, '#/');
  assert.equal($('arc-search').value, 'wa-no');
  assert.equal(w.scrollY, 115);
  $('arc-search').value = 'zzzz';
  $('arc-search').dispatchEvent(new w.Event('input'));
  assert.ok(!$('no-arcs').hidden);
  $('no-arcs').querySelector('button').click();
  assert.ok($('no-arcs').hidden);
  assert.equal(doc.activeElement, $('arc-search'));
});

test('dialog focus, keyboard viewport and background access reset on dismissal', async t => {
  const {w, doc, $, key} = await site(t, '#/arc/24', w => {
    w.visualViewport = Object.assign(new w.EventTarget(), {scale: 1, offsetTop: 32, height: 330});
  });
  const button = doc.querySelector('.ep-body');
  button.focus();
  button.click();
  assert.ok($('app').inert && doc.querySelector('.nav').inert);
  key('Escape');
  assert.equal(doc.activeElement, button);
  assert.ok(!$('app').inert);
  $('btn-auth-signin').click();
  const style = doc.documentElement.style;
  assert.equal(style.getPropertyValue('--modal-height'), '330px');
  assert.equal(style.getPropertyValue('--keyboard-top'), '32px');
  w.visualViewport.height = 260;
  w.visualViewport.dispatchEvent(new w.Event('resize'));
  assert.equal(style.getPropertyValue('--modal-height'), '260px');
  $('auth-close').click();
  assert.equal(style.getPropertyValue('--modal-height'), '');
  assert.ok(!$('app').inert && !doc.querySelector('.nav').inert);
});

test('a failed availability check can be retried without losing a dual-audio selection or dialog scroll', async t => {
  let online = false;
  const {w, doc, $} = await site(t, '#/arc/35', w => {
    enableWano(w);
    const fetch = w.fetch;
    w.fetch = async (url, options) => {
      if (url.endsWith('/WA01.mp4') && !online) throw new TypeError('No network');
      return fetch(url, options);
    };
  });
  doc.querySelector('.filter-btn[data-lang="Sub"]').click();
  doc.querySelector('[data-ep="60"] .ep-body').click();
  const card = $('ep-modal').querySelector('.modal-card');
  card.scrollTop = 123;
  online = true;
  assert.equal(doc.querySelector('.ep-modal-actions button').textContent, 'Retry connection');
  w.retryAvailability();
  await tick();
  assert.equal(card.scrollTop, 123);
  assert.equal($('modal-body').dataset.audio, 'Sub');
  assert.match(doc.querySelector('.ep-modal-actions button').textContent, /Play/);
});

test('known premieres appear immediately, while a confirmed removal supersedes cached availability', async t => {
  let finish;
  const {doc, $} = await site(t, '#/arc/24', w => {
    const original = w.fetch;
    const url = catalog.arcs.find(a => a.season === 24).episodes.find(e => e.ep === 1).url;
    w.localStorage.setItem('onepace.available.' + url, 'available');
    w.fetch = (target, opts) => target === url ? new Promise(resolve => { finish = resolve; }) : original(target, opts);
  });
  assert.ok(doc.querySelector('.ep-play'));
  finish({ok:false, status:403});
  await tick();
  assert.equal(doc.querySelector('.ep-play'), null);
  assert.equal($('arc-availability').textContent, 'Unavailable');
});

test('resuming foreground sync shares one in-flight read while keeping the current controls alive', async t => {
  let calls = 0, finish;
  const {w, doc} = await site(t, '#/arc/24', w => {
    w.supabase = {createClient: () => ({
      auth:{onAuthStateChange: fn => fn('INITIAL_SESSION', {user:{id:'same'}})},
      from:() => ({select:() => ({eq:() => {
        calls++;
        return new Promise(resolve => { finish = resolve; });
      }})})
    })};
  });
  const button = doc.querySelector('.ep-body');
  button.focus();
  w.dispatchEvent(new w.Event('focus'));
  doc.dispatchEvent(new w.Event('visibilitychange'));
  const refresh = w.syncProgressFromDB();
  assert.equal(calls, 1);
  finish({data:[{season:24, ep:1, lang:'Dub', time:55, updated_at:new Date().toISOString()}]});
  await refresh;
  assert.equal(doc.activeElement, button);
  assert.match(doc.querySelector('.cw-resume').textContent, /0:55/);
});

test('manual completion promotes a real post-intro checkpoint on the other device without rewinding it', async t => {
  const db = syncBackend();
  for (const [ep, time, at] of [[1,60,600], [2,300,400], [3,25,500]]) {
    db.rows.set('shared/24/' + ep + '/Dub',
      {user_id:'shared', season:24, ep, lang:'Dub', time, updated_at:new Date(at).toISOString()});
  }
  const a = await site(t, '#/arc/24', db.connect);
  const b = await site(t, '#/', db.connect);
  db.rows.get('shared/24/2/Dub').time = 322;
  a.doc.querySelector('[data-ep="1"] .ep-watch').click();
  await tick();
  await b.w.syncProgressFromDB();
  assert.match(b.doc.querySelector('.cw-number').textContent, /EP 2\//);
  assert.equal(b.w.getCW()['24:2:Dub'].time, 322);
  assert.equal(a.w.getCW()['24:2:Dub'].time, 322);
});

test('iOS read-only device volume does not overwrite the synced volume when mute changes', async t => {
  const db = settingsBackend();
  db.accounts.set('shared', {op_volume:[12000, '0.4']});
  const {w, $, video, emit} = await site(t, '#/watch/24/1/Dub', w => {
    db.connect(w);
    w.navigator.standalone = true;
    Object.defineProperty(w.document.querySelector('video'), 'volume', {get:() => 1, set() {}});
  });
  assert.equal(video.volume, 1);
  $('btn-volume').click();
  emit('volumechange');
  await w.syncSettings();
  assert.equal(db.accounts.get('shared').op_volume[1], '0.4');
  assert.equal(db.accounts.get('shared').op_muted[1], 'on');
  assert.equal($('btn-volume').getAttribute('aria-label'), 'Unmute');
});

test('an installed player recovers the same Japanese file and caption track after a network error', async t => {
  const {w, video, emit, $} = await site(t, '#/watch/35/60/Dub', w => {
    enableWano(w);
    w.navigator.standalone = true;
    w.localStorage.setItem('onepace.audio', 'Sub');
    w.localStorage.setItem('onepace.speed', '1.5');
    w.localStorage.setItem('onepace.captions', 'on');
  });
  emit('loadedmetadata');
  emit('playing');
  video.currentTime = 677.25;
  let subtitle;
  w.fetch = async url => {
    if (!String(url).endsWith('.vtt')) return {ok:false};
    subtitle = String(url);
    return {ok:true, text:async () => 'WEBVTT\n'};
  };
  w.URL.createObjectURL = () => 'blob:test';
  w.URL.revokeObjectURL = () => {};
  Object.defineProperty(video, 'error', {value:{code:2}, configurable:true});
  emit('error');
  delete video.error;
  emit('loadedmetadata');
  await tick();
  assert.equal($('audio-track').value, 'Sub');
  assert.match(video.src, /japanese\/Wano\/WA60\.mp4\?op_retry/);
  assert.match(subtitle, /WA60\.ja\.en\.vtt$/);
  assert.equal(video.currentTime, 677.25);
  assert.equal(video.playbackRate, 1.5);
  assert.equal(video.paused, false);
  assert.ok(hidden($('player-error')));
});

test('offline error recovery respects pause, ignores duplicate reconnect events and recovers missing captions', async t => {
  for (const paused of [false, true]) {
    const {w, $, video, emit} = await site(t, '#/watch/24/2/Dub', w => w.localStorage.setItem('onepace.captions','on'));
    emit('loadedmetadata');
    emit('playing');
    video.currentTime = 333;
    if (paused) video.pause();
    const originalTrack = video.querySelector('track');
    Object.defineProperty(w.navigator, 'onLine', {value:false, configurable:true});
    w.dispatchEvent(new w.Event('offline'));
    originalTrack.dispatchEvent(new w.Event('error'));
    assert.match($('caption-status').textContent, /Offline/);
    Object.defineProperty(video, 'error', {value:{code:2}, configurable:true});
    emit('error');
    assert.match($('player-error').textContent, /offline/);
    delete video.error;
    Object.defineProperty(w.navigator, 'onLine', {value:true});
    let loads = 0;
    const load = video.load;
    video.load = () => { loads++; load(); };
    w.dispatchEvent(new w.Event('online'));
    emit('loadedmetadata');
    w.dispatchEvent(new w.PageTransitionEvent('pageshow', {persisted:true}));
    assert.equal(loads, 1);
    assert.equal(video.currentTime, 333);
    assert.equal(video.paused, paused);
    assert.ok(hidden($('player-error')));
    assert.notEqual(video.querySelector('track'), originalTrack);
    assert.match(video.querySelector('track').src, /ID02\.en\.vtt$/);
    await tick();
  }
});

test('rotating a long episode list twice preserves the same card even when its column changes', async t => {
  const {w, doc} = await site(t, '#/arc/35', win => {
    win.innerWidth = 390;
    enableWano(win);
  });
  w.scrollTo = (x, y) => {
    w.scrollY = y;
    w.dispatchEvent(new w.Event('scroll'));
  };
  const header = doc.querySelector('.nav');
  header.getBoundingClientRect = () => ({bottom: w.innerWidth > 640 ? 51 : 57});
  for (const card of doc.querySelectorAll('.ep-card')) {
    card.getClientRects = () => [card.getBoundingClientRect()];
    card.getBoundingClientRect = () => {
      const columns = Number(card.parentElement.style.getPropertyValue('--cols'));
      const height = columns === 2 ? 240 : 270;
      const top = 500 + height * Math.floor((Number(card.dataset.ep) - 1) / columns) - w.scrollY;
      return {top, height, bottom: top + height};
    };
  }
  const episode = doc.querySelector('[data-ep="35"]');
  w.scrollTo(0, 500 + 17 * 240 - 96);
  await tick(150);
  for (const width of [844, 390, 844, 390]) {
    w.innerWidth = width;
    w.dispatchEvent(new w.Event('resize'));
    await tick(150);
    assert.equal(episode.getBoundingClientRect().top - header.getBoundingClientRect().bottom, 39);
  }
});

test('a second finger cannot seek, release or cancel an active scrub and backgrounding restores the playhead', async t => {
  const {w, doc, $, video, emit} = await site(t, '#/watch/24/1/Dub');
  const bar = $('player-progress');
  emit('loadedmetadata');
  emit('playing');
  video.currentTime = 210;
  const pointer = (type, id, x) => bar.dispatchEvent(Object.assign(
    new w.MouseEvent(type, {clientX:x, bubbles:true}),
    {pointerId:id, pointerType:'touch', isPrimary:id === 1}
  ));
  pointer('pointerdown', 1, 850);
  for (const action of ['pointerdown','pointermove','pointerup','pointercancel','lostpointercapture']) {
    pointer(action, 2, 1220);
    assert.equal($('progress-time').textContent, '14:10');
    assert.ok(bar.classList.contains('dragging'));
    assert.equal(video.currentTime, 210);
  }
  Object.defineProperty(doc, 'hidden', {value:true, configurable:true});
  doc.dispatchEvent(new w.Event('visibilitychange'));
  assert.ok(!bar.classList.contains('dragging'));
  pointer('pointerup', 1, 1240);
  assert.equal(video.currentTime, 210);
  assert.equal($('progress-played').style.width, (210 / 1500 * 100) + '%');
  assert.equal(w.getCW()['24:1:Dub'].time, 210);
});

test('a tap outside settings only dismisses it, while double-tap seeks and single-tap toggles controls', async t => {
  const {w, video, $, emit} = await site(t, '#/watch/24/1/Dub');
  emit('loadedmetadata');
  emit('playing');
  video.currentTime = 50;
  const player = $('player-overlay'), surface = $('player-clicklayer');
  surface.setPointerCapture = () => {};
  video.getBoundingClientRect = () => ({left:0, width:390});
  const tap = x => {
    for (const type of ['pointerdown','pointerup','click']) {
      surface.dispatchEvent(Object.assign(new w.MouseEvent(type, {clientX:x, bubbles:true, cancelable:true}),
        {pointerType:'touch', isPrimary:true, pointerId:1}));
    }
  };
  $('btn-settings').click();
  assert.equal($('btn-settings').getAttribute('aria-expanded'), 'true');
  tap(300);
  assert.equal($('btn-settings').getAttribute('aria-expanded'), 'false');
  tap(300);
  await tick(340);
  assert.ok(player.classList.contains('controls-hidden'));
  assert.equal(video.currentTime, 50);
  assert.equal(video.paused, false);
  tap(300);
  assert.ok(!player.classList.contains('controls-hidden'), 'controls should be available on the first tap');
  tap(300);
  assert.equal(video.currentTime, 60);
  assert.ok(player.classList.contains('controls-hidden'), 'seeking should restore the previous visibility');
  assert.equal($('seek-feedback').textContent, '+10s');
  tap(40); tap(40);
  assert.equal(video.currentTime, 50);
  assert.equal($('seek-feedback').textContent, '−10s');
  video.pause();
  tap(120);
  await tick(340);
  assert.equal(video.paused, true);
  assert.ok(!player.classList.contains('controls-hidden'));
  $('btn-next').click();
  assert.equal($('seek-feedback').textContent, '');
});

test('a stalled stream retries once at the current playhead and respects a newer episode or a pause', async t => {
  const timers = new Map();
  let id = 21000;
  const {video, $, emit} = await site(t, '#/watch/24/1/Dub', w => {
    const schedule = w.setTimeout, clear = w.clearTimeout;
    w.setTimeout = (fn, ms) => {
      if (ms !== 15000) return schedule(fn, ms);
      timers.set(++id, fn);
      return id;
    };
    w.clearTimeout = key => { if (!timers.delete(key)) clear(key); };
  });
  function expire() {
    const [key, fn] = [...timers][0];
    timers.delete(key);
    fn();
  }
  emit('loadedmetadata');
  emit('playing');
  video.currentTime = 310;
  emit('waiting');
  const original = video.src;
  expire();
  assert.notEqual(video.src, original);
  assert.ok(hidden($('player-error')));
  emit('loadedmetadata');
  assert.equal(video.currentTime, 310);
  expire();
  assert.match($('player-error').textContent, /too long/);
  $('player-retry').click();
  emit('loadedmetadata');
  emit('playing');
  emit('waiting');
  const late = [...timers.values()][0];
  $('btn-next').click();
  const current = video.src;
  late();
  assert.equal(video.src, current);
  emit('loadedmetadata');
  emit('playing');
  emit('waiting');
  video.pause();
  if (timers.size) expire();
  assert.equal(video.paused, true);
  assert.equal(video.src, current);
  assert.ok(hidden($('player-error')));
});

test('worker permission denied on property access or registration cannot block normal streaming', async t => {
  for (const denied of ['property','register']) {
    const {video, $} = await site(t, '#/watch/24/1/Dub', w => {
      const fail = () => { throw new w.DOMException('Blocked by user settings', 'SecurityError'); };
      const workers = new w.EventTarget();
      workers.register = fail;
      Object.defineProperty(w.navigator, 'serviceWorker', denied === 'property' ? {get:fail} : {value:workers});
    });
    assert.match(video.src, /ID01\.mp4$/);
    assert.ok(!hidden($('player-overlay')));
    assert.ok(hidden($('player-error')));
    assert.ok(!video.paused);
  }
});

test('fullscreen uses the available video fallback when element fullscreen is blocked or rejects', async t => {
  for (const enabled of [false, true]) {
    const {doc, video, $} = await site(t, '#/watch/24/1/Dub');
    let native = 0, requested = 0;
    Object.defineProperty(doc, 'fullscreenEnabled', {value:enabled});
    $('player-overlay').requestFullscreen = async () => { requested++; throw new Error('Unavailable'); };
    video.webkitEnterFullscreen = () => native++;
    $('btn-full').click();
    await tick();
    assert.equal(native, 1);
    assert.equal(requested, Number(enabled));
    video.webkitEnterFullscreen = () => { throw new Error('Disabled'); };
    $('btn-full').click();
    await tick();
    assert.match($('toast-container').lastChild.innerText, /fullscreen/i);
  }
});

test('Back keeps the visible card anchored when watching adds a resume button above the grid', async t => {
  const {w, doc, $, emit} = await site(t, '#/arc/24');
  w.scrollTo = (_, y) => { w.scrollY = y; };
  const proto = w.HTMLElement.prototype;
  const rect = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function() {
    if (!this.matches('.ep-card')) return rect.call(this);
    const top = 600 - w.scrollY + (doc.querySelector('.cw-resume') ? 62 : 0) + (Number(this.dataset.ep) - 1) * 250;
    return {top, height: 230, bottom: top + 230};
  };
  proto.getClientRects = function() { return [this.getBoundingClientRect()]; };
  w.scrollY = 504;
  assert.equal(doc.querySelector('.ep-card').getBoundingClientRect().top, 96);
  w.playEpisode(24, 1, 'Dub', true);
  emit('loadedmetadata');
  assert.equal($('time').textContent, '0:00 / 25:00');
  emit('playing');
  const back = new Promise(resolve => w.addEventListener('hashchange', resolve, {once:true}));
  $('player-back').click();
  await back;
  assert.ok(doc.querySelector('.cw-resume'));
  assert.equal(doc.querySelector('.ep-card').getBoundingClientRect().top, 96);
});

test('a sync result follows pending availability checks without replacing newer input', async t => {
  const responses = [];
  const {w, doc, $} = await site(t, '#/', w => {
    const original = w.fetch;
    const url = catalog.arcs.find(a => a.season === 22).episodes.find(ep => ep.ep === 1).url;
    w.fetch = (target, opts) => target === url ? new Promise(resolve => responses.push(resolve)) : original(target, opts);
  });
  w.openSyncModal();
  $('sync-input').value = '389';
  w.findSyncEpisode();
  assert.notEqual(doc.activeElement, $('sync-input'));
  assert.match($('sync-result').textContent, /Checking/);
  w.findSyncEpisode(true);
  $('sync-anilist-status').textContent = 'AniList has you at One Piece episode 389.';
  responses.shift()({ok:true});
  await tick();
  assert.match($('sync-result').querySelector('.btn-primary').getAttribute('onclick'), /playEpisode\(22, 4,/);
  assert.match($('sync-anilist-status').textContent, /389/);
  $('sync-input').value = '390';
  $('sync-input').dispatchEvent(new w.Event('input'));
  w.checkArcAvailability();
  await tick();
  responses.shift()({ok:false, status:403});
  await tick();
  assert.equal($('sync-result').textContent, '');
});

test('progress arriving during a mobile search keeps the input, selection, posters and column picker mounted', async t => {
  const {w, doc, $} = await site(t);
  const search = $('arc-search');
  const picker = doc.querySelector('.cols-select');
  const poster = doc.querySelector('a[href="#/arc/24"] img');
  assert.equal(poster.closest('.arc-card').querySelector('.arc-sub').textContent, 'Dub');
  assert.match(doc.querySelector('a[href="#/arc/35"] .arc-sub').textContent, /87 Dub · 6 Sub/);
  search.focus();
  search.value = 'Impel';
  search.setSelectionRange(2, 4);
  search.dispatchEvent(new w.Event('input'));
  w.setCW({'24:1:Dub': {season:24, ep:1, lang:'Dub', time:155, duration:1500, lastWatched:5}});
  w.refreshContinueWatching();
  assert.equal(doc.activeElement, search);
  assert.equal(search.selectionStart, 2);
  assert.equal(search.selectionEnd, 4);
  assert.equal(doc.querySelector('.cols-select'), picker);
  assert.equal(doc.querySelector('a[href="#/arc/24"] img'), poster);
  assert.match(doc.querySelector('.cw-time').textContent, /2:35/);
  assert.equal(doc.querySelectorAll('.arc-card:not([style*="none"])').length, 1);
  const resume = doc.querySelector('.cw-card');
  w.setCW({'24:1:Dub': {season:24, ep:1, lang:'Dub', time:160, duration:1500, pct:11, lastWatched:6}});
  w.refreshContinueWatching();
  assert.equal(doc.querySelector('.cw-card'), resume);
  assert.equal(resume.querySelector('.cw-progress-fill').style.width, '11%');
  assert.match(resume.querySelector('.cw-time').textContent, /2:40/);
  w.setCW({});
  w.refreshContinueWatching();
  assert.equal(doc.activeElement, search);
  assert.equal(doc.querySelector('.cw-strip'), null);
});

test('opening an arc or looking one up promotes its premiere ahead of background checks without duplicate requests', async t => {
  const requests = [];
  const {w, doc, $} = await site(t, '#/', w => {
    const original = w.fetch;
    w.fetch = (url, opts) => opts?.method === 'HEAD'
      ? new Promise(resolve => requests.push({url, finish: () => resolve({ok:true})}))
      : original(url, opts);
  });
  const premiere = season => catalog.arcs.find(a => a.season === season).episodes.find(e => e.ep === 1).url;
  assert.equal(requests.length, 6);
  doc.querySelector('a[href="#/arc/35"]').click();
  requests[0].finish();
  await tick();
  assert.equal(requests[6].url, premiere(35));
  w.openSyncModal();
  $('sync-input').value = '389';
  w.findSyncEpisode();
  requests[1].finish();
  await tick();
  assert.equal(requests[7].url, premiere(22));
  for (let i = 2; i < catalog.arcs.length; i += 6) {
    requests.slice(i, i + 6).forEach(request => request.finish());
    await tick();
  }
  assert.equal(requests.length, catalog.arcs.length);
  assert.equal(new Set(requests.map(r => r.url)).size, requests.length);
  assert.match($('sync-result').textContent, /Play Episode 3/);
});

test('going Back offline after changing arcs restores the original arc and the correct episode actions', async t => {
  const {w, $, doc, emit} = await site(t, '#/arc/24');
  w.playEpisode(24, 1, 'Dub', true);
  emit('loadedmetadata');
  w.playEpisode(25, 1, 'Dub', true);
  emit('loadedmetadata');
  Object.defineProperty(w.navigator, 'onLine', {value:false, configurable:true});
  w.dispatchEvent(new w.Event('offline'));
  const back = new Promise(resolve => w.addEventListener('hashchange', resolve, {once:true}));
  $('player-back').click();
  await back;
  assert.equal($('offline-screen').dataset.view, 'arc');
  Object.defineProperty(w.navigator, 'onLine', {value:true});
  w.dispatchEvent(new w.Event('online'));
  await tick();
  assert.equal(w.location.hash, '#/arc/24');
  assert.equal(doc.querySelector('.arc-banner-title').textContent, 'Impel Down');
  doc.querySelector('.ep-body').click();
  assert.ok($('modal-body').textContent.includes(doc.querySelector('.ep-title').textContent));
  w.playFromModal(1, 'Dub', true);
  assert.match($('video').src, /ID01\.mp4/);
});

test('returning home while offline shows newly saved progress on reconnect', async t => {
  const {w, $, doc, emit, video} = await site(t);
  w.playEpisode(24, 1, 'Dub', true);
  emit('loadedmetadata');
  emit('playing');
  video.currentTime = 220;
  Object.defineProperty(w.navigator, 'onLine', {value:false, configurable:true});
  w.dispatchEvent(new w.Event('offline'));
  const back = new Promise(resolve => w.addEventListener('hashchange', resolve, {once:true}));
  $('player-back').click();
  await back;
  assert.equal($('offline-screen').dataset.view, 'home');
  Object.defineProperty(w.navigator, 'onLine', {value:true});
  w.dispatchEvent(new w.Event('online'));
  await tick();
  assert.match(doc.querySelector('.cw-time')?.textContent || '', /3:40/);
});

test('a mobile picker selection survives viewport and progress updates until the native change event', async t => {
  const {w, doc, $} = await site(t, '#/', w => { w.innerWidth = 390; });
  const picker = doc.querySelector('.cols-select');
  assert.equal(picker.value, '2');
  picker.focus();
  picker.value = '1';
  w.innerHeight -= 190;
  w.dispatchEvent(new w.Event('resize'));
  w.refreshContinueWatching();
  assert.equal(picker.value, '1');
  assert.equal($('arc-grid').style.getPropertyValue('--cols'), '2');
  picker.dispatchEvent(new w.Event('change', {bubbles:true}));
  assert.equal($('arc-grid').style.getPropertyValue('--cols'), '1');
  assert.equal(doc.querySelector('.column-picker span').textContent, '1');
  assert.equal(w.localStorage.getItem('gridCols'), '1');
});

test('one tap opens episode info from any player menu even when WebKit reports a mouse click', async t => {
  const {w, $, doc, emit, video} = await site(t, '#/watch/24/1/Dub');
  emit('loadedmetadata');
  const info = $('player-overview');
  const event = (type, pointerType) => info.dispatchEvent(Object.assign(new w.MouseEvent(type, {
    bubbles:true, cancelable:true, detail:1, clientX:360, clientY:74
  }), {pointerType, pointerId:9, isPrimary:true}));
  function tap() {
    event('pointerdown','touch');
    event('pointerup','touch');
    event('click','mouse');
    event('pointerleave','mouse');
  }
  for (const menu of [null, 'btn-settings','player-episodes']) {
    if (menu) $(menu).click();
    if (menu === 'btn-settings') doc.querySelector('[data-sub="speed"]').click();
    tap();
    assert.equal(info.getAttribute('aria-expanded'), 'true');
    assert.ok(!hidden($('overview-panel')));
    assert.ok(hidden($('settings-menu')) && hidden($('episode-menu')));
    assert.ok(!$('player-overlay').classList.contains('controls-hidden'));
    assert.equal(video.paused, false);
    tap();
    assert.ok(hidden($('overview-panel')));
  }
  video.pause();
  event('pointerdown','touch');
  event('pointercancel','touch');
  assert.ok(hidden($('overview-panel')));
  info.click();
  assert.ok(!hidden($('overview-panel')) && video.paused);
});

test('touching a player menu before the old idle deadline keeps the controls and vignette open', async t => {
  let idle;
  const {w, $, emit} = await site(t, '#/watch/24/1/Dub', w => {
    const timeout = w.setTimeout.bind(w);
    w.setTimeout = (fn, ms, ...args) => {
      if (ms === 1800) { idle = fn; return 123456; }
      return timeout(fn, ms, ...args);
    };
  });
  emit('loadedmetadata');
  for (const button of ['player-overview','player-episodes','btn-settings']) {
    const delayed = idle;
    assert.equal(typeof delayed, 'function');
    $(button).click();
    delayed();
    assert.ok(!$('player-overlay').classList.contains('controls-hidden'));
    $(button).click();
  }
});

test('episode picker taps can replace a preview before the browser transfers focus', async t => {
  const {w, $, doc, video, emit} = await site(t, '#/watch/24/1/Dub');
  emit('loadedmetadata');
  $('player-episodes').click();
  const [one, two] = doc.querySelectorAll('.episode-details');
  function tap(button) {
    for (const type of ['pointerdown', 'pointerup', 'click']) {
      if (type === 'click') button.focus();
      const event = new w.MouseEvent(type, { bubbles: true, detail: 1, clientX: 348, clientY: 210 });
      button.dispatchEvent(Object.assign(event, { pointerType: type === 'click' ? 'mouse' : 'touch', pointerId: 2 }));
    }
  }
  tap(one);
  assert.match($('episode-preview').textContent.trim(), /^1 ·/);
  tap(two);
  assert.equal(one.getAttribute('aria-expanded'), 'false');
  assert.equal(two.getAttribute('aria-expanded'), 'true');
  assert.ok(!hidden($('episode-preview')));
  assert.match($('episode-preview').textContent.trim(), /^2 ·/);
  tap(two);
  assert.ok(hidden($('episode-preview')) && !hidden($('episode-menu')));
  assert.equal(video.paused, false);
});

test('mobile navigation respects account access and restores focus after closing each sheet', async t => {
  const guest = await site(t);
  assert.equal(guest.$('mobile-history').hidden, true);
  assert.equal(guest.$('mobile-home').getAttribute('aria-current'), 'page');
  guest.$('mobile-history').click();
  assert.ok(hidden(guest.$('history-modal')));
  const {doc, $, key} = await site(t, '#/', syncBackend().connect);
  assert.equal($('mobile-history').hidden, false);
  for (const name of ['sync', 'history', 'settings']) {
    const button = $('mobile-' + name);
    button.click();
    assert.ok($('mobile-tabs').inert);
    assert.ok(!hidden($(name + '-modal')));
    key('Escape');
    assert.ok(hidden($(name + '-modal')));
    assert.ok(!$('mobile-tabs').inert);
    assert.equal(doc.activeElement, button);
  }
  doc.querySelector('.arc-card[href="#/arc/24"]').click();
  assert.ok(!$('mobile-home').hasAttribute('aria-current'));
  const back = new Promise(resolve => doc.defaultView.addEventListener('hashchange', resolve, {once:true}));
  $('mobile-home').click();
  await back;
  assert.equal($('mobile-home').getAttribute('aria-current'), 'page');
});

test('touch thumbnail plays the selected audio, keeping details and watched controls independent', async t => {
  const {doc, $, video, emit} = await site(t, '#/arc/35', w => {
    enableWano(w);
    w.localStorage.setItem('onepace.continueWatching.guest', JSON.stringify({
      '35:60:Dub': {season:35, ep:60, lang:'Dub', time:252, duration:1500}
    }));
  });
  doc.querySelector('[data-lang="Sub"]').click();
  const card = doc.querySelector('.ep-card[data-ep="60"]');
  const details = card.querySelector('.ep-title').closest('button');
  assert.equal(details.getAttribute('aria-controls'), 'ep-modal');
  assert.equal(card.querySelector('.ep-num').closest('button'), null);
  assert.notEqual(details, card.querySelector('.ep-quick-play'));
  assert.equal(details.getAttribute('aria-describedby'),
    [card.querySelector('.ep-tags').id, card.querySelector('.ep-description').id].join(' '));
  details.click();
  assert.ok(!hidden($('ep-modal')) && hidden($('player-overlay')));
  const footer = $('ep-modal').querySelector('.ep-modal-footer');
  assert.ok(footer.querySelector('.ep-modal-actions') && footer.querySelector('.watch-toggle'));
  $('modal-close').click();
  const mark = doc.querySelector('[data-ep="61"] .ep-watch');
  mark.click();
  assert.equal(mark.getAttribute('aria-pressed'), 'true');
  assert.ok(hidden($('player-overlay')) && hidden($('ep-modal')));
  card.querySelector('.ep-quick-play svg path').dispatchEvent(new doc.defaultView.MouseEvent('click', {bubbles:true}));
  emit('loadedmetadata');
  assert.ok(!hidden($('player-overlay')) && hidden($('ep-modal')) && $('mobile-tabs').inert);
  assert.ok(video.src.endsWith('/japanese/Wano/WA60.mp4'));
  assert.equal(video.currentTime, 252);
});

test('a swipe from the sheet grip dismisses, but scrolling, tiny drags and cancellation do not', async t => {
  const {w, $, doc} = await site(t);
  $('mobile-settings').click();
  const modal = $('settings-modal'), card = modal.querySelector('.modal-card');
  const grip = card.querySelector('.sheet-handle');
  Object.defineProperty(grip, 'offsetHeight', {value:28});
  Object.defineProperty(card, 'offsetHeight', {value:500});
  card.setPointerCapture = () => {};
  function drag(from, distance, release = 'pointerup') {
    for (const type of ['pointerdown', 'pointermove', release]) {
      const event = new w.MouseEvent(type, {bubbles:true, clientY:type === 'pointerdown' ? 85 : 85 + distance});
      from.dispatchEvent(Object.assign(event, {pointerId:1, pointerType:'touch', isPrimary:true}));
    }
    assert.equal(card.style.transform, '');
  }
  drag($('settings-watched'), 125);
  drag(grip, 15);
  drag(grip, 194, 'pointercancel');
  assert.ok(!hidden(modal));
  drag(grip, 194);
  assert.ok(hidden(modal));
  assert.equal(doc.activeElement, $('mobile-settings'));
  $('mobile-settings').click();
  drag(card.querySelector('.preferences-header'), 180);
  assert.ok(hidden(modal));
});

test('a platform back request closes the sheet and releases its watcher on any dismissal', async t => {
  let watcher;
  const {doc, $} = await site(t, '#/', w => {
    w.CloseWatcher = class {
      constructor() { watcher = this; }
      destroy() { this.destroyed = true; }
    };
  });
  $('mobile-settings').click();
  watcher.onclose();
  assert.ok(watcher.destroyed && hidden($('settings-modal')));
  assert.equal(doc.activeElement, $('mobile-settings'));
  $('mobile-sync').click();
  $('sync-input').value = '33';
  $('sync-modal').querySelector('.modal-close').click();
  assert.ok(watcher.destroyed && hidden($('sync-modal')));
  assert.equal($('sync-input').value, '');
});

test('installed iOS back swipe only navigates from the arc edge and keeps library search', async t => {
  const { w, doc, $ } = await site(t, '#/', w => {
    Object.defineProperty(w.navigator, 'standalone', { value: true });
    enableWano(w);
  });
  $('arc-search').value = 'Wano';
  $('arc-search').dispatchEvent(new w.Event('input'));
  doc.querySelector('.arc-card[href="#/arc/35"]').click();
  const page = doc.querySelector('.arc-page');
  const drag = (x, dx, dy, target = page) => {
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
      const event = new w.MouseEvent(type, { bubbles: true,
        clientX: x + (type === 'pointerdown' ? 0 : dx),
        clientY: 280 + (type === 'pointerdown' ? 0 : dy) });
      target.dispatchEvent(Object.assign(event, { pointerId: 1, isPrimary: true, pointerType: 'touch' }));
    }
    assert.equal(doc.querySelector('.edge-back'), null);
  };
  drag(13, 54, 2);
  drag(14, 135, 155);
  drag(96, 192, 0);
  drag(18, 114, 2, doc.querySelector('.ep-quick-play'));
  await tick(15);
  assert.equal(w.location.hash, '#/arc/35');
  const returned = new Promise(resolve => w.addEventListener('hashchange', resolve, { once: true }));
  drag(11, 178, 9);
  await returned;
  assert.equal($('arc-search').value, 'Wano');
  $('clear-arc-search').click();
  assert.equal($('arc-search').value, '');
  assert.ok([...doc.querySelectorAll('.arc-card')].every(card => card.style.display !== 'none'));
});

test('system Back dismisses one player menu and returning from a submenu preserves scroll', async t => {
  const watchers = new Set();
  const { $, doc, video, emit, w } = await site(t, '#/watch/24/1/Dub', w => {
    w.CloseWatcher = class {
      constructor() { watchers.add(this); }
      destroy() { watchers.delete(this); }
    };
  });
  emit('loadedmetadata');
  $('btn-settings').click();
  $('settings-menu').scrollTop = 121;
  doc.querySelector('#settings-root [data-sub="preferences"]').click();
  assert.equal($('settings-menu').scrollTop, 0);
  doc.querySelector('[data-panel="preferences"] .settings-back').click();
  assert.equal($('settings-menu').scrollTop, 121);
  for (const id of ['player-episodes', 'player-overview', 'btn-settings']) {
    $(id).click();
    assert.equal(watchers.size, 1);
    assert.equal($(id).getAttribute('aria-expanded'), 'true');
    const [watcher] = watchers;
    watcher.onclose();
    assert.equal($(id).getAttribute('aria-expanded'), 'false');
    assert.equal(watchers.size, 0);
    assert.equal(w.location.hash, '#/watch/24/1/Dub');
    assert.equal(video.paused, false);
  }
  $('btn-settings').click();
  assert.equal($('settings-menu').scrollTop, 0);
  $('player-back').click();
  assert.equal(watchers.size, 0);
});
