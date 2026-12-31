const app = document.getElementById('app');
const modal = document.getElementById('ep-modal');
const modalBody = document.getElementById('modal-body');
const overlay = document.getElementById('player-overlay');
const video = document.getElementById('video');
const CW_KEY = 'onepace.continueWatching';
const CW_SYNC_INTERVAL = 1000;
const VOL_KEY = 'onepace.volume';
// Fall back to tab memory if storage is blocked or full.
const memory = new Map();
function readLocal(key) {
  if (memory.has(key)) return memory.get(key);
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeLocal(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    memory.delete(key);
  } catch { memory.set(key, value); }
}
// One metadata field per preference so two devices changing different controls
// can update them independently. Never copy arbitrary storage or auth tokens.
const profileKeys = ['gridCols', ...[
  'audio', 'intro', 'autoplay', 'separateWatched', 'accent', 'speed', 'boost', 'volume', 'muted',
  'ambilight', 'ambilight-blur', 'ambilight-spread', 'captions', 'caption-size',
  'caption-color', 'caption-opacity', 'caption-height', 'caption-outline', 'caption-alignment'
].map(name => 'onepace.' + name)];
let profileSettings = null;
let applyingSettings = false;
function readSetting(key) {
  if (profileSettings && profileKeys.includes(key)) return profileSettings.values[key]?.[1] ?? null;
  return readLocal(key);
}
function writeSetting(key, value) {
  if (!profileKeys.includes(key)) return writeLocal(key, value);
  if (applyingSettings || value === readSetting(key)) return;
  const profile = profileSettings;
  if (!profile) return writeLocal(key, value);
  const previous = profile.values[key]?.[0] || 0;
  profile.values[key] = [Math.max(Date.now(), previous + 1), value];
  profile.pending.add(key);
  persistSettings(profile);
  clearTimeout(profile.timer);
  profile.timer = setTimeout(syncSettings, 450);
  renderSyncStatus();
}
const savedIntro = readSetting('onepace.intro');
const preferences = {
  audio: readSetting('onepace.audio') === 'Sub' ? 'Sub' : 'Dub',
  intro: ['auto', 'off'].includes(savedIntro) ? savedIntro : 'manual',
  autoplay: readSetting('onepace.autoplay') !== 'off',
  ambilight: readSetting('onepace.ambilight') === 'on'
};
function savedColumns() {
  const value = readSetting('gridCols');
  return value && validPreference('gridCols', value) ? Number(value) : null;
}
const state = {
  data: null,
  playlist: [],
  index: 0,
  currentArc: null,
  prevHash: null,
  separateWatched: readSetting('onepace.separateWatched') !== 'off',
  gridCols: savedColumns(),
  anilistToken: null,
  anilistUser: null,
  anilistAvatar: null
};

const columnPicker = `<div class="column-picker">
  <svg viewBox="0 0 20 20" aria-hidden="true">
    <rect x="2" y="2" width="6" height="6" rx="1"/><rect x="12" y="2" width="6" height="6" rx="1"/>
    <rect x="2" y="12" width="6" height="6" rx="1"/><rect x="12" y="12" width="6" height="6" rx="1"/>
  </svg>
  <span aria-hidden="true"></span>
  <select aria-label="Grid columns" class="cols-select search-input"></select>
</div>`;

function updateColumns() {
  const picker = app.querySelector('.cols-select');
  const grid = app.querySelector('.arc-grid, .ep-grid');
  if (!picker || !grid) return;
  const gap = parseFloat(getComputedStyle(grid).columnGap) || 0;
  const width = grid.clientWidth || window.innerWidth;
  const limit = Math.min(10, Math.max(2, Math.floor((width + gap) / (104 + gap))));
  const optionsChanged = picker.options.length !== limit;
  if (optionsChanged) {
    picker.replaceChildren();
    for (let n = 1; n <= limit; n++) {
      picker.add(new Option(n + (n === 1 ? ' column' : ' columns'), String(n)));
    }
  }
  // Keep the preferred count for wider screens, but show the actual count here.
  const posters = grid.matches('.arc-grid');
  const defaultCols = window.innerWidth > 900 ? (posters ? 6 : 4)
    : window.innerWidth >= 640 ? (posters ? 4 : 3) : 2;
  const count = String(Math.min(state.gridCols ?? defaultCols, limit));
  // The OS can resize the viewport while its picker is still waiting for Done.
  // Don't overwrite a selection in flight just because progress was refreshed.
  if (optionsChanged || document.activeElement !== picker || grid.style.getPropertyValue('--cols') !== count) {
    picker.value = count;
  }
  const label = picker.previousElementSibling;
  if (label.textContent !== count) label.textContent = count;
  for (const container of app.querySelectorAll('.arc-grid, .ep-grid')) {
    if (container.style.getPropertyValue('--cols') !== count) container.style.setProperty('--cols', count);
  }
}

app.addEventListener('change', event => {
  if (!event.target.matches('.cols-select')) return;
  const position = libraryPosition();
  state.gridCols = Number(event.target.value);
  writeSetting('gridCols', event.target.value);
  updateColumns();
  if (position) restorePosition(position);
});

// Supabase Init
const supabaseUrl = 'https://bdunmrvqcjdbpjozljyh.supabase.co';
const supabaseKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImJkdW5tcnZxY2pkYnBqb3psanloIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODYzMTcwODcsImV4cCI6MjEwMTg5MzA4N30.wFO7Uhv1YVvwY9aGGGBx_eNMnUe27GlwwYa7AGZsVjA';
// Consume only the AniList fragment here. Supabase handles its own recovery links.
const linkKey = 'onepace.anilist.connect';
function takeAniListCallback() {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has('access_token') || params.has('type') || params.has('refresh_token')) return null;
  history.replaceState(null, '', '#/');
  try {
    const intent = JSON.parse(sessionStorage.getItem(linkKey));
    sessionStorage.removeItem(linkKey);
    if (intent?.expires > Date.now()) {
      if (intent.fromSettings && /^#\/arc\/\d+$/.test(intent.returnTo)) {
        history.replaceState(null, '', intent.returnTo);
      }
      return { userId: intent.userId, token: params.get('access_token'), fromSettings: intent.fromSettings };
    }
  } catch {}
  return null;
}
let pendingLink = takeAniListCallback();
const restoreSettings = pendingLink?.fromSettings;
// A previous release cached a token without any account identifier.
writeSetting('anilist.token', null);
let supabaseClient = null;
try {
  supabaseClient = window.supabase?.createClient(supabaseUrl, supabaseKey) || null;
} catch (err) {
  console.warn('Account services unavailable', err);
}
let currentUser = null;

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function fmt(sec) {
  if (!isFinite(sec) || sec < 0) return '0:00';
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function episodeRuntime(ep, rounded = false) {
  const seconds = ep.duration;
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const label = rounded ? Math.ceil(seconds / 60) + ' min' : fmt(seconds);
  return `<time class="ep-runtime" datetime="PT${seconds}S">${label}</time>`;
}

function episodeMetadata(ep) {
  const audio = ep.dualAudio ? 'English / Japanese' : esc(ep.lang);
  return [audio + ' audio', episodeRuntime(ep, true), ep.filler && 'Filler', ep.alt && 'Alt']
    .filter(Boolean).join(' · ');
}

async function loadData() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  let catalog;
  try {
    const res = await fetch('data.json', { signal: controller.signal });
    if (res.ok === false) throw new Error('Catalog request failed');
    catalog = await res.json();
  } finally {
    clearTimeout(timeout);
  }
  if (!Array.isArray(catalog?.arcs) || !catalog.arcs.length) throw new Error('Missing catalog');
  // Keep the catalog intact. All playback paths use the runtime URLs, including
  // Continue Watching, direct links, the episode picker and next-arc suggestions.
  state.data = { ...catalog, arcs: catalog.arcs.map(arc => {
    // Show a known library immediately while rechecking every premiere.
    const premiere = arc.episodes.find(ep => ep.ep === 1 && ep.url)?.url;
    const cached = premiere && readSetting('onepace.available.' + premiere);
    const availability = ['available', 'unavailable'].includes(cached) ? cached : 'checking';
    return {
      ...arc, premiere, availability,
      episodes: arc.episodes.map(ep => ({
        // ep is the number in story order. Keep links and saved progress on
        // the original ID when the catalog is renumbered (Wano 64–87).
        ...ep, id: ep.id ?? ep.ep, title: ep.title || 'Episode ' + ep.ep, sourceUrl: ep.url,
        url: availability === 'available' ? ep.url : null
      }))
    };
  }) };
}

let checkingArcs = null;
const pendingProbes = [];

// Someone can open a late arc while the first six requests are still on the
// network. Move its existing job to the front without issuing a second HEAD.
function prioritizeProbe(arc) {
  const index = pendingProbes.findIndex(job => job.arc === arc);
  if (index > 0) pendingProbes.unshift(...pendingProbes.splice(index, 1));
}

async function probeArc(arc) {
  // Use story episode 1, even when there is a bonus episode 0 or reordered files.
  const url = arc.premiere;
  const key = 'onepace.available.' + url;
  let status = url ? 'unknown' : 'unavailable';
  if (url && navigator.onLine) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch(url, { method: 'HEAD', cache: 'no-store', signal: controller.signal });
      if (response.ok) status = 'available';
      // S3 returns 403 for missing objects when anonymous listing is disabled.
      else if ([403, 404, 410].includes(response.status)) status = 'unavailable';
    } catch {
      // A timeout or network failure tells us nothing about the file.
    } finally {
      clearTimeout(timeout);
    }
    if (status !== 'unknown') writeSetting(key, status);
  }
  if (status === 'unknown') {
    const cached = readSetting(key);
    if (cached === 'available' || cached === 'unavailable') status = cached;
  }
  setAvailability(arc, status);
}

function setAvailability(arc, status) {
  if (arc.availability === status) return;
  arc.availability = status;
  for (const ep of arc.episodes) ep.url = status === 'available' ? ep.sourceUrl : null;
  if (!bootReady) return;

  if (syncSelection && (syncSelection.match.arc === arc || syncSelection.next?.arc === arc)) {
    renderSyncSelection();
  }
  const badge = $('availability-' + arc.season);
  if (badge && overlay.classList.contains('hidden')) {
    badge.textContent = availabilityLabel(arc);
    if (Object.values(getCW()).some(item => item.season === arc.season)) refreshContinueWatching();
  } else if (location.hash === '#/arc/' + arc.season) {
    refreshContinueWatching(true);
  }
}

function retryAvailability(season = state.currentArc?.season) {
  const arc = state.data.arcs.find(a => a.season === season);
  if (arc?.availability !== 'unknown' || !navigator.onLine) return;
  setAvailability(arc, 'checking');
  arc.probe = probeArc(arc);
}

function checkArcAvailability() {
  if (!state.data || checkingArcs || !navigator.onLine) return;
  const priority = Number(location.hash.split('/')[2]);
  const recent = new Set(Object.values(getCW()).map(item => item.season));
  const rank = arc => arc.season === priority ? 0 : recent.has(arc.season) ? 1 : 2;
  const queue = [...state.data.arcs].sort((a, b) => rank(a) - rank(b));
  // Limit concurrent requests and let a watch bookmark wait only for its own arc.
  for (const arc of queue) {
    let done;
    arc.probe = new Promise(resolve => { done = resolve; });
    pendingProbes.push({ arc, done });
  }
  async function run() {
    while (pendingProbes.length) {
      const { arc, done } = pendingProbes.shift();
      try { await probeArc(arc); } finally { done(); }
    }
  }
  checkingArcs = Promise.all(Array.from({ length: 6 }, run))
    .then(renderHistory).finally(() => { checkingArcs = null; });
}

function availabilityLabel(arc) {
  return { checking: 'Checking…', unavailable: 'Unavailable', unknown: 'Couldn’t check' }[arc.availability] || '';
}

/* ============ Continue watching persistence ============ */
// Wano 5–30 used to be labeled Sub. Keep the original Supabase row key
// so old and new clients share a checkpoint, and use Dub in the player.
function wasMislabeledWano(season, ep) {
  return Number(season) === 35 && ep >= 5 && ep <= 30;
}
function catalogAudio(season, ep, lang) {
  return lang === 'Sub' && wasMislabeledWano(season, ep) ? 'Dub' : lang;
}

function progressStorageKey() {
  return currentUser ? CW_KEY + '.' + currentUser.id : CW_KEY + '.guest';
}
function getCW() {
  try {
    const key = progressStorageKey();
    const saved = readSetting(key);
    const raw = saved ?? (currentUser ? null : readSetting(CW_KEY));
    if (!raw) return {};
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    const map = {};
    for (const [id, item] of Object.entries(data)) {
      if (!item || !Number.isInteger(item.season) || !Number.isInteger(item.ep) ||
          !['Dub', 'Sub'].includes(item.lang) || !Number.isFinite(item.time) ||
          id !== cwKey(item.season, item.ep, item.lang)) continue;
      if (!Number.isFinite(item.duration) || item.duration <= 0) item.duration = null;
      if (!Number.isFinite(item.lastWatched)) item.lastWatched = 0;
      item.pct = Math.max(0, Math.min(100, Number(item.pct) || 0));
      if (!saved) {
        if (item.duration === 1000 && item.pct === 0) item.duration = null;
        item.legacy = true;
        item.pending = false;
      }
      item.lang = catalogAudio(item.season, item.ep, item.lang);
      const canonicalId = cwKey(item.season, item.ep, item.lang);
      if (!map[canonicalId] || item.lastWatched >= map[canonicalId].lastWatched) map[canonicalId] = item;
    }
    if (!saved) {
      setCW(map);
      if (!memory.has(key)) writeSetting(CW_KEY, null);
    }
    return map;
  } catch { return {}; }
}
function setCW(map) {
  writeSetting(progressStorageKey(), JSON.stringify(map));
  renderSyncStatus(map);
}
function cwKey(arcSeason, ep, lang) { return `${arcSeason}:${ep}:${lang}`; }
// The existing progress format calls the permanent episode ID "ep".
function progressEpisode(item) {
  return state.data.arcs.find(arc => arc.season === Number(item.season))
    ?.episodes.find(ep => ep.id === Number(item.ep) && ep.lang === item.lang);
}
function isClearedProgress(item) {
  return item.time === 0 || (item.duration > 0 && item.time >= item.duration * COMPLETION_THRESHOLD);
}
function isInProgress(item) {
  return item.time > 0 && !isClearedProgress(item) && Boolean(progressEpisode(item)?.url);
}
// A separate, language-independent row survives removal of a resume point.
// time acts as a boolean only in this namespace. Keep explicit unmarks so
// an older offline device cannot reinstate a completion during migration.
const WATCH_LANG = 'Watched';
function watchState() {
  try {
    const saved = JSON.parse(readSetting(progressStorageKey() + '.watched'));
    if (Array.isArray(saved)) {
      // Original device-only flags have no timestamp. Any server edit wins.
      return Object.fromEntries(saved.filter(id => /^\d+:\d+$/.test(id))
        .map(id => [id, { done: true, at: 1, pending: Boolean(currentUser) }]));
    }
    if (saved && typeof saved === 'object') {
      return Object.fromEntries(Object.entries(saved).filter(([id, item]) =>
        /^\d+:\d+$/.test(id) && typeof item?.done === 'boolean' && Number.isFinite(item.at)));
    }
  } catch {}
  return {};
}
function storeWatchState(items) {
  writeSetting(progressStorageKey() + '.watched', JSON.stringify(items));
}
function watchedEpisodes() {
  return new Set(Object.entries(watchState()).filter(([, item]) => item.done).map(([id]) => id));
}
function saveWatched(ids) {
  const items = watchState();
  const now = Date.now();
  for (const id of new Set([...Object.keys(items), ...ids])) {
    const done = ids.has(id);
    if (items[id]?.done === done) continue;
    if (!currentUser && !done) delete items[id];
    else items[id] = { done, at: Math.max(now, (items[id]?.at || 0) + 1), pending: Boolean(currentUser) };
  }
  storeWatchState(items);
  if (currentUser) {
    renderSyncStatus();
    queueMicrotask(flushProgress);
  }
}
function mergeWatchRows(rows) {
  const items = watchState();
  let changed = false;
  let dirty = false;
  for (const row of rows) {
    if (row.lang !== WATCH_LANG) continue;
    const id = row.season + ':' + row.ep;
    const at = Date.parse(row.updated_at);
    const done = Number(row.time) === 1;
    const local = items[id];
    if (!Number.isFinite(at) || local?.at > at) continue;
    if (local?.at === at && (local.pending ? local.done !== done : local.done === done)) continue;
    if (local?.done !== done || (done && local.at !== at)) changed = true;
    items[id] = { done, at, pending: false };
    dirty = true;
  }
  if (dirty) storeWatchState(items);
  return changed;
}

// The Watched row holds the latest completion. Keep its date before a
// replay resets that row, without treating a manual unmark as a rewatch.
function earlierWatches() {
  try {
    const saved = JSON.parse(readSetting(progressStorageKey() + '.history'));
    return Object.fromEntries(Object.entries(saved || {}).filter(([id, pending]) =>
      /^\d+:\d+:\d+$/.test(id) && typeof pending === 'boolean'));
  } catch { return {}; }
}

function archiveWatch(season, ep) {
  if (!currentUser) return;
  const at = watchState()[season + ':' + ep]?.at;
  if (!(at > 1)) return;
  const items = earlierWatches();
  items[season + ':' + ep + ':' + at] ??= true;
  writeSetting(progressStorageKey() + '.history', JSON.stringify(items));
}

function mergeEarlierWatches(rows) {
  const items = earlierWatches();
  let changed = false;
  for (const row of rows) {
    if (!/^History:\d+$/.test(row.lang)) continue;
    const key = row.season + ':' + row.ep + ':' + row.lang.slice(8);
    if (items[key] === false) continue;
    items[key] = false;
    changed = true;
  }
  if (changed) writeSetting(progressStorageKey() + '.history', JSON.stringify(items));
  return changed;
}

async function uploadEarlierWatches(userId, pending) {
  const rows = pending.map(id => {
    const [season, ep, at] = id.split(':').map(Number);
    return { user_id: userId, season, ep, lang: 'History:' + at, time: 1, updated_at: new Date(at).toISOString() };
  });
  const { error } = await supabaseClient.from('user_progress').upsert(rows, {
    onConflict: 'user_id,season,ep,lang', ignoreDuplicates: true
  }).select('user_id');
  if (error) throw error;
  if (currentUser?.id === userId) mergeEarlierWatches(rows);
}

function setWatched(season, ep, watched) {
  const ids = watchedEpisodes();
  const id = `${season}:${ep}`;
  if (ids.has(id) !== watched) {
    if (watched) ids.add(id);
    else ids.delete(id);
    saveWatched(ids);
  }
  return ids;
}
// Zero means delete in user_progress. Reserve the existing one-second start
// marker without a duration for an unplayed suggestion, never a resume seek.
function isUpNext(item) {
  return item.time === 1 && !item.duration;
}

function upNextItem(arc, ep, now) {
  return {
    season: arc.season, ep: ep.id, lang: ep.lang, title: ep.title, arcName: arc.name,
    poster: arc.poster, time: 1, duration: null, pct: 0, lastWatched: now,
    pending: Boolean(currentUser)
  };
}

// Queue the next episode even if the player closes before metadata arrives.
function queuePlayerAdvance(arc, ep, queuedFrom) {
  const watched = watchedEpisodes();
  if (!ep.url || watched.has(`${arc.season}:${ep.id}`)) return;
  const map = getCW();
  const key = cwKey(arc.season, ep.id, ep.lang);
  const point = resumePoint(map, arc.season, ep, watched);
  // Saving the outgoing episode and selecting the next can share a millisecond.
  const now = Math.max(Date.now(), ...Object.values(map).map(item => item.lastWatched + 1));
  map[key] = {
    ...(point || upNextItem(arc, ep, now)),
    lastWatched: now, suggestedAt: now, pending: Boolean(currentUser),
    queuedFrom: point ? undefined : queuedFrom,
    promoteOnly: !point?.pending || point.promoteOnly
  };
  setCW(map);
  if (currentUser && writingProgress === currentUser.id) flushAfterAdvance = true;
}

function queueAfterCompletion(map, arc, completed, ids, now) {
  function promote(item) {
    item.suggestedAt = now;
    if (!currentUser) return;
    // Move a real resume point ahead of older suggestions on every device.
    // The conditional timestamp update leaves newer remote playheads intact.
    item.promoteOnly = !item.pending || item.promoteOnly;
    item.pending = true;
    item.lastWatched = now;
  }
  const arcs = state.data.arcs;
  for (const candidate of [arc, arcs[arcs.indexOf(arc) + 1]]) {
    if (!candidate) return;
    const season = candidate.season;
    const unfinished = ep => !ids.has(`${season}:${ep}`);
    const progress = Object.values(map).filter(item =>
      item.season === season && unfinished(item.ep) && isInProgress(item));
    const active = progress.filter(pastIntro).sort((a, b) => b.lastWatched - a.lastWatched)[0];
    if (active) return promote(active);

    const next = sortedEps(candidate, 'all').find(e =>
      e.url && (candidate !== arc || e.ep > completed.ep) && unfinished(e.id));
    if (!next) {
      if (candidate === arc && arc.episodes.some(e => e.ep > completed.ep && unfinished(e.id))) return;
      continue;
    }
    // Keep a real position even when it is still in the intro.
    const point = progress.find(item => item.ep === next.id && !isUpNext(item));
    if (point) return promote(point);
    map[cwKey(season, next.id, next.lang)] = {
      ...upNextItem(candidate, next, now), queuedFrom: `${arc.season}:${completed.id}`
    };
    return;
  }
}

function markEpisode(arc, number, watched) {
  const episode = arc.episodes.find(e => e.ep === number);
  if (!episode) return;
  const ids = setWatched(arc.season, episode.id, watched);
  const map = getCW();
  const now = Math.max(Date.now(), ...Object.values(map).map(item => item.lastWatched + 1));
  for (const [key, item] of Object.entries(map)) {
    if (watched && item.season === arc.season && item.ep === episode.id) {
      // Clear the old resume point for either language. The watched set
      // retains completion after the server confirms checkpoint removal.
      Object.assign(item, {time: item.duration || 0, pct: 100, lastWatched: now, pending: Boolean(currentUser)});
    } else if (item.queuedFrom && isUpNext(item) && (watched ? item.season === arc.season :
        item.queuedFrom === `${arc.season}:${episode.id}`)) {
      if (currentUser) Object.assign(item, {time: 0, lastWatched: now, pending: true});
      else delete map[key];
    }
  }
  if (watched && arc.episodes.some(e => e.ep === number && e.url)) {
    queueAfterCompletion(map, arc, episode, ids, now);
  }
  setCW(map);
  flushProgress();
  refreshWatchControls(arc, ids, number);
}

function resumePoint(map, season, ep, watched = watchedEpisodes()) {
  if (watched.has(`${season}:${ep.id}`)) return null;
  const item = map[cwKey(season, ep.id, ep.lang)];
  return item && ep.url && item.time > 0 && !isUpNext(item) && !isClearedProgress(item) ? item : null;
}
function watchLabel(season, ep, watched, map) {
  const item = resumePoint(map, season, ep, watched);
  if (watched.has(`${season}:${ep.id}`)) return '<small class="watch-label complete">✓ Watched · 100%</small>';
  const progress = item && (item.duration && item.time >= item.duration / 100
    ? `${Math.min(99, Math.floor(item.time / item.duration * 100))}%` : fmt(item.time));
  return item ? `<small class="watch-label">${progress} played</small>` : '';
}
function arcWatchLabel(arc, watched, map) {
  const episodes = new Set(arc.episodes.map(e => e.id));
  const done = [...episodes].filter(ep => watched.has(`${arc.season}:${ep}`)).length;
  if (done) return `<div class="watch-label complete">✓ ${done}/${episodes.size} watched</div>`;
  return arc.episodes.some(e => resumePoint(map, arc.season, e, watched))
    ? '<div class="watch-label">In progress</div>' : '';
}
function removeCW(arcSeason, ep, lang) {
  const map = getCW();
  const key = cwKey(arcSeason, ep, lang);
  if (!map[key]) return;
  if (currentUser) {
    // Keep a local deletion request until Supabase confirms it.
    Object.assign(map[key], { time: 0, pct: 0, pending: true, lastWatched: Date.now() });
  } else {
    delete map[key];
  }
  setCW(map);
  renderHome();
  flushProgress();
}

// One resume card per arc once an episode passes five seconds. Keep the
// other checkpoints available in episode details and on synced devices.
function continueWatchingItems(map) {
  // Promoting an existing position must not change its sync timestamp.
  const recency = item => item.suggestedAt || item.lastWatched;
  const watched = watchedEpisodes();
  const recent = Object.values(map).filter(item =>
    !watched.has(`${item.season}:${item.ep}`) && isInProgress(item)).sort((a, b) => recency(b) - recency(a));
  const preferred = new Map();
  const seen = new Set();
  for (const item of recent) {
    if ((item.time > 5 || isUpNext(item) || item.suggestedAt) && !preferred.has(item.season)) {
      preferred.set(item.season, item);
    }
  }
  return recent.filter(item => {
    if (preferred.has(item.season)) return preferred.get(item.season) === item;
    const key = `${item.season}:${item.ep}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/* ============ Home ============ */
function arcCards(arcs) {
  return arcs.map(arc => {
    const dub = sortedEps(arc, 'Dub').length;
    const sub = sortedEps(arc, 'Sub').length;
    const count = uniqueEps(arc);
    const languages = dub && sub ? `${dub} Dub · ${sub} Sub` : dub ? 'Dub' : 'Sub';
    return `<a class="arc-card" href="#/arc/${arc.season}">
      <div class="arc-art">
        <img class="arc-poster" src="${esc(arc.poster)}" alt="${esc(arc.name)}" loading="lazy" decoding="async" />
        <span class="arc-availability" id="availability-${arc.season}">${availabilityLabel(arc)}</span>
      </div>
      <div class="arc-meta">
        <div class="arc-count">${count} ${count === 1 ? 'episode' : 'episodes'}</div>
        <div class="arc-sub">${languages}</div>
        <div class="arc-status"></div>
      </div>
    </a>`;
  }).join('');
}

function episodeImage(arc, ep, className) {
  const src = ep.still ? 'https://image.tmdb.org/t/p/w500' + ep.still : arc.poster;
  return `<img class="${className}" src="${esc(src)}" alt="" loading="lazy" decoding="async"
    data-fallback="${esc(arc.poster)}" />`;
}
document.addEventListener('error', event => {
  const image = event.target;
  if (!image.matches?.('img[data-fallback]')) return;
  const poster = image.dataset.fallback;
  delete image.dataset.fallback;
  if (image.getAttribute('src') !== poster) image.src = poster;
}, true);

function continueTime(item) {
  if (isUpNext(item)) return 'Up next';
  const duration = item.duration || progressEpisode(item)?.duration;
  return fmt(item.time) + ' / ' + (duration ? fmt(duration) : '--:--');
}

function continueCard(item) {
  const arc = state.data.arcs.find(a => a.season === item.season);
  const ep = progressEpisode(item);
  return `<div class="cw-card" tabindex="0" role="group" onclick="playEpisode(${item.season}, ${ep.ep}, '${item.lang}', true)">
    ${episodeImage(arc, ep, 'cw-image')}
    <button class="cw-remove" title="Remove from Continue Watching" aria-label="Remove ${esc(ep.title)} from Continue Watching"
      onclick="event.stopPropagation(); removeCW(${item.season}, ${item.ep}, '${item.lang}')">✕</button>
    <div class="cw-body">
      <div class="cw-arc">${esc(arc.name)}</div>
      <div class="cw-title">${esc(item.title || ep.title)}</div>
      <div class="cw-stats">
        <span class="cw-number">EP ${ep.ep}/${uniqueEps(arc)}</span>
        <div class="cw-progress"><div class="cw-progress-fill" style="width:${item.pct}%"></div></div>
        <span class="cw-time" title="Elapsed / total">${continueTime(item)}</span>
      </div>
    </div>
  </div>`;
}

function setupHome() {
  app.dataset.route = '#/';
  app.innerHTML = `<div class="wrap">
    <h2 class="section-title">All Arcs</h2>
    <div class="search-wrap library-toolbar" role="search">
      <div class="arc-search-box">
        <input class="search-input" type="search" id="arc-search" aria-label="Search arcs" placeholder="Search arcs…" enterkeyhint="search" autocomplete="off" autocapitalize="none" spellcheck="false" />
        <button type="button" id="clear-arc-search" aria-label="Clear arc search">
          <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9"/><path d="m7 7 6 6m0-6-6 6"/></svg>
        </button>
      </div>
      <div class="view-controls home-tools">
        <label class="watched-preference">
          <input type="checkbox" id="separate-watched" />
          Move watched arcs below
        </label>
        ${columnPicker}
      </div>
    </div>
    <div id="no-arcs" role="status" hidden>No matching arcs. <button class="nav-btn" type="button">Clear search</button></div>
    <div class="arc-grid" id="arc-grid">${arcCards(state.data.arcs)}</div>
  </div>`;
  $('separate-watched').addEventListener('change', event => {
    setSeparateWatched(event.target.checked);
    renderHome();
  });
  $('arc-search').addEventListener('input', filterArcs);
  $('arc-search').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && window.matchMedia?.('(pointer: coarse)').matches) {
      event.currentTarget.blur();
    }
  });
  $('clear-arc-search').addEventListener('pointerdown', event => event.preventDefault());
  $('clear-arc-search').addEventListener('click', event => clearArcSearch(event.detail === 0));
  $('no-arcs').querySelector('button').addEventListener('click', () => clearArcSearch(true));
}

function clearArcSearch(focus) {
  $('arc-search').value = '';
  filterArcs();
  if (focus) $('arc-search').focus({ preventScroll: true });
}

function filterArcs() {
  const normalize = text => text.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const q = normalize($('arc-search').value);
  let count = 0;
  for (const card of app.querySelectorAll('.arc-card')) {
    const match = !q || normalize(card.querySelector('.arc-poster').alt).includes(q);
    card.style.display = match ? '' : 'none';
    if (match) count++;
  }
  $('no-arcs').hidden = count > 0;
  const section = $('watched-arcs');
  if (section) section.hidden = ![...section.querySelectorAll('.arc-card')].some(card => card.style.display !== 'none');
}

function arrangeCards(container, cards) {
  cards.forEach((card, i) => {
    const current = container.children[i];
    if (current !== card) container.insertBefore(card, current || null);
  });
}

function updateContinueStrip(items) {
  let strip = app.querySelector('.cw-strip');
  if (!items.length) {
    strip?.remove();
    $('cw-heading')?.remove();
    return;
  }
  if (!strip) {
    app.querySelector('.wrap').insertAdjacentHTML('afterbegin',
      '<h2 class="section-title" id="cw-heading">Continue Watching</h2><div class="cw-strip"></div>');
    strip = app.querySelector('.cw-strip');
  }
  const existing = new Map(Array.from(strip.children, card => [card.dataset.key, card]));
  const cards = items.map(item => {
    const key = cwKey(item.season, item.ep, item.lang);
    let card = existing.get(key);
    if (card) {
      existing.delete(key);
      card.querySelector('.cw-progress-fill').style.width = item.pct + '%';
      card.querySelector('.cw-time').textContent = continueTime(item);
    } else {
      strip.insertAdjacentHTML('beforeend', continueCard(item));
      card = strip.lastElementChild;
      card.dataset.key = key;
    }
    return card;
  });
  for (const card of existing.values()) card.remove();
  arrangeCards(strip, cards);
}

// Background sync can finish while a native picker is open or the keyboard is
// composing a search. Keep the toolbar and loaded posters in the document.
function renderHome(savedQuery) {
  if (!$('arc-grid')) setupHome();
  if (savedQuery !== undefined) $('arc-search').value = savedQuery;
  $('separate-watched').checked = state.separateWatched;
  const cwMap = getCW();
  const watched = watchedEpisodes();
  updateContinueStrip(continueWatchingItems(cwMap));
  const main = $('arc-grid');
  const mainCards = [], watchedCards = [];
  for (const arc of state.data.arcs) {
    const card = $('availability-' + arc.season).closest('.arc-card');
    const status = card.querySelector('.arc-status');
    const label = arcWatchLabel(arc, watched, cwMap);
    if (status.innerHTML !== label) status.innerHTML = label;
    if (state.separateWatched && arcIsWatched(arc, watched)) watchedCards.push(card);
    else mainCards.push(card);
  }
  if (watchedCards.length && !$('watched-grid')) {
    main.insertAdjacentHTML('afterend', `
      <section id="watched-arcs" aria-labelledby="watched-heading">
        <h2 class="section-title" id="watched-heading">Watched Arcs</h2>
        <div class="arc-grid" id="watched-grid"></div>
      </section>`);
  }
  if (watchedCards.length) arrangeCards($('watched-grid'), watchedCards);
  arrangeCards(main, mainCards);
  if (!watchedCards.length) $('watched-arcs')?.remove();
  filterArcs();
  updateColumns();
}

function totalEps() {
  return state.data.arcs.reduce((n, a) => n + uniqueEps(a), 0);
}

function uniqueEps(arc) {
  return new Set(arc.episodes.map(e => e.ep)).size;
}

/* ============ Arc detail ============ */
function arcResumeButton(arc, map) {
  const resume = continueWatchingItems(map).find(it => it.season === arc.season);
  if (!resume) return '';
  const episode = progressEpisode(resume);
  return `<button class="btn btn-primary cw-resume" onclick="playEpisode(${resume.season}, ${episode.ep}, '${resume.lang}', true)">
    ▶ ${isUpNext(resume) ? 'Up next' : 'Continue Watching'} · EP ${String(episode.ep).padStart(2, '0')}${isUpNext(resume) ? '' : ' · ' + fmt(resume.time)}
  </button>`;
}

function renderArc(season, filter = 'all') {
  const arc = state.data.arcs.find(a => a.season === Number(season));
  if (!arc) { location.hash = '#/'; return; }
  prioritizeProbe(arc);

  const dub = sortedEps(arc, 'Dub');
  const sub = sortedEps(arc, 'Sub');
  const hasBoth = dub.length > 0 && sub.length > 0;
  if (!hasBoth || !['Dub', 'Sub'].includes(filter)) filter = 'all';
  const list = sortedEps(arc, filter);

  app.dataset.route = '#/arc/' + arc.season;
  app.innerHTML = `
    <div class="wrap arc-page">
      <div class="arc-backdrop" aria-hidden="true" style="background-image: url('${esc(arc.poster)}')"></div>
      <div class="arc-hero">
        <div class="arc-hero-content">
          <img class="arc-banner-poster" src="${esc(arc.poster)}" alt="${esc(arc.name)}" />
          <div class="arc-banner-info">
            <div class="arc-banner-number">Arc ${arc.number} · Season ${arc.season}</div>
            <h1 class="arc-banner-title">${esc(arc.name)}</h1>
            <div class="arc-stats-line"><span><b>${uniqueEps(arc)}</b> Episodes</span>
              ${dub.length ? '<span><b>' + dub.length + '</b> Dub</span>' : ''}
              ${sub.length ? '<span><b>' + sub.length + '</b> Sub</span>' : ''}
              <span id="arc-availability">${arcAvailability(arc)}</span>
            </div>
            <p class="arc-banner-overview">${esc(arc.overview)}</p>
            <div id="arc-resume">${arcResumeButton(arc, getCW())}</div>
          </div>
        </div>
      </div>

      <div class="episode-toolbar library-toolbar">
        <h2 class="section-title">Episodes</h2>
        <div class="view-controls episode-tools">
          <div class="arc-watch">
            <button type="button" class="nav-btn" id="watch-arc">Mark arc as watched</button>
            <button type="button" class="nav-btn" id="watch-more" aria-label="More watched options"
                    aria-expanded="false" aria-controls="watch-previous" ${arc === state.data.arcs[0] ? 'disabled' : ''}>
              <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3 6l5 5 5-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
              </svg>
            </button>
            <button type="button" class="hidden" id="watch-previous">Mark all previous arcs as watched</button>
          </div>
          ${columnPicker}
        </div>
      </div>
      
      ${hasBoth ? `
        <div class="filters">
          <button class="filter-btn active" data-lang="all">All</button>
          <button class="filter-btn" data-lang="Dub">Dub</button>
          <button class="filter-btn" data-lang="Sub">Sub</button>
        </div>` : ''}
      <div class="ep-grid" id="ep-grid">${episodesHTML(list, arc)}</div>
    </div>
  `;
  state.currentArc = arc;
  displayFilter(filter);
  setupArcWatch(arc);
  updateColumns();
}

function arcAvailability(arc) {
  if (arc.availability === 'unknown') return '<button type="button" class="check-again" onclick="retryAvailability()">Retry connection</button>';
  const count = sortedEps(arc, 'all').filter(e => e.url).length;
  return availabilityLabel(arc) || (count === uniqueEps(arc) ? '' : '<b>' + count + '</b> playable');
}

function arcIsWatched(arc, ids) {
  return arc.episodes.every(e => ids.has(`${arc.season}:${e.id}`));
}

function refreshWatchControls(arc, ids, ep) {
  $('watch-arc').textContent = arcIsWatched(arc, ids) ? 'Mark arc as unwatched' : 'Mark arc as watched';
  const map = getCW();
  $('arc-resume').innerHTML = arcResumeButton(arc, map);
  for (const card of app.querySelectorAll('.ep-card')) {
    const number = Number(card.dataset.ep);
    if (ep !== undefined && ep !== number) continue;
    const row = arc.episodes.find(e => e.ep === number && e.lang === card.dataset.audio);
    card.querySelector('.episode-status').innerHTML = watchLabel(arc.season, row, ids, map);
    const button = card.querySelector('.ep-watch');
    const done = ids.has(`${arc.season}:${row.id}`);
    button.setAttribute('aria-pressed', String(done));
    button.title = done ? 'Mark unwatched' : 'Mark watched';
  }
}

function setWatchMenu(open) {
  $('watch-more').setAttribute('aria-expanded', String(open));
  $('watch-previous').classList.toggle('hidden', !open);
}

function setupArcWatch(arc) {
  const previous = state.data.arcs.slice(0, state.data.arcs.indexOf(arc));
  const more = $('watch-more');
  const main = $('watch-arc');
  const previousButton = $('watch-previous');
  if (arcIsWatched(arc, watchedEpisodes())) main.textContent = 'Mark arc as unwatched';
  main.addEventListener('click', () => {
    setWatchMenu(false);
    const ids = watchedEpisodes();
    const done = arcIsWatched(arc, ids);
    for (const e of arc.episodes) {
      const id = `${arc.season}:${e.id}`;
      if (done) ids.delete(id);
      else ids.add(id);
    }
    saveWatched(ids);
    refreshWatchControls(arc, ids);
  });
  more.addEventListener('click', () => setWatchMenu(previousButton.classList.contains('hidden')));
  previousButton.addEventListener('click', () => {
    const ids = watchedEpisodes();
    for (const earlier of previous) {
      for (const e of earlier.episodes) ids.add(`${earlier.season}:${e.id}`);
    }
    saveWatched(ids);
    setWatchMenu(false);
    more.focus();
    showToast('All previous arcs marked as watched.');
  });
}

for (const type of ['click', 'focusin']) {
  document.addEventListener(type, event => {
    if ($('watch-more')?.getAttribute('aria-expanded') === 'true' && !event.target.closest('.arc-watch')) {
      setWatchMenu(false);
    }
  });
}

function sortedEps(arc, lang, preferred = preferences.audio) {
  const choices = new Map();
  for (const ep of arc.episodes) {
    if (lang !== 'all' && ep.lang !== lang && !ep.dualAudio) continue;
    const current = choices.get(ep.ep);
    if (!current || (!current.url && ep.url) ||
        (!!current.url === !!ep.url && ep.lang === preferred && current.lang !== preferred)) {
      choices.set(ep.ep, ep);
    }
  }
  return [...choices.values()].sort((a, b) => a.ep - b.ep);
}

function languageTags(episode, both = episode.dualAudio) {
  const dub = '<span class="tag tag-dub">Dub</span>';
  const sub = '<span class="tag tag-sub">Sub</span>';
  return both ? `<span class="audio-tags">${dub}${sub}</span>` : episode.lang === 'Dub' ? dub : sub;
}

function episodesHTML(list, arc) {
  if (!list.length) return '<div class="empty">No episodes in this language.</div>';
  arc = arc || state.currentArc;
  const watched = watchedEpisodes();
  const map = getCW();
  return list.map(e => {
    const both = e.dualAudio || arc.episodes.some(x => x.ep === e.ep && x.lang !== e.lang);
    const done = watched.has(`${arc.season}:${e.id}`);
    const id = `ep-${arc.season}-${e.ep}`;
    return `
    <div class="ep-card" data-ep="${e.ep}" data-audio="${e.lang}">
      ${episodeImage(arc, e, 'ep-thumb')}
      <span class="ep-num" aria-hidden="true">${String(e.ep).padStart(2, '0')}</span>
      <button type="button" class="ep-body" aria-label="Episode ${e.ep} · ${esc(e.title)}"
              aria-describedby="${id}-tags${e.description ? ' ' + id + '-description' : ''}"
              aria-haspopup="dialog" aria-controls="ep-modal">
        <span class="ep-title">${esc(e.title || 'Episode ' + e.ep)}</span>
        ${e.description ? `<span class="ep-description" id="${id}-description">${esc(e.description)}</span>` : ''}
        <span class="ep-tags" id="${id}-tags">
          ${languageTags(e, both)}
          <span class="episode-status">${watchLabel(arc.season, e, watched, map)}</span>
          ${e.filler ? '<span class="tag tag-filler">Filler</span>' : ''}
          ${e.alt ? '<span class="tag tag-alt">Alt</span>' : ''}
          ${e.url ? '' : '<span class="tag">' + (availabilityLabel(arc) || 'Video unavailable') + '</span>'}
          ${episodeRuntime(e)}
        </span>
      </button>
      ${e.url ? `<div class="ep-play" aria-hidden="true">▶</div>
        <button type="button" class="ep-quick-play" aria-label="Play episode ${e.ep} · ${esc(e.title)}">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5a1 1 0 0 1 1.5-.86l11 6.5a1 1 0 0 1 0 1.72l-11 6.5a1 1 0 0 1-1.5-.86Z"/></svg>
        </button>` : ''}
      <button type="button" class="ep-watch" aria-label="Episode ${e.ep} watched"
              aria-pressed="${done}" title="${done ? 'Mark unwatched' : 'Mark watched'}">
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
          <circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </button>
    </div>`;
  }).join('');
}

function setLangFilter(season, lang) {
  const arc = state.data.arcs.find(a => a.season === Number(season));
  document.getElementById('ep-grid').innerHTML = episodesHTML(sortedEps(arc, lang), arc);
  displayFilter(lang);
}

function displayFilter(lang) {
  document.querySelectorAll('.filter-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.lang === lang);
    b.setAttribute('aria-pressed', String(b.dataset.lang === lang));
  });
}

app.addEventListener('click', event => {
  const language = event.target.closest('.filter-btn')?.dataset.lang;
  if (language) return setLangFilter(state.currentArc.season, language);
  const card = event.target.closest('.ep-card');
  if (!card) return;
  const ep = Number(card.dataset.ep);
  const toggle = event.target.closest('.ep-watch');
  if (!toggle) {
    const filter = app.querySelector('.filter-btn.active')?.dataset.lang;
    if (event.target.closest('.ep-quick-play')) {
      return startCardEpisode(ep, card.dataset.audio, true, filter);
    }
    return openEpisode(ep, card.dataset.audio, filter);
  }
  const arc = state.currentArc;
  markEpisode(arc, ep, toggle.getAttribute('aria-pressed') !== 'true');
});

app.addEventListener('keydown', event => {
  if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('.cw-card')) {
    event.preventDefault();
    event.target.click();
  }
});

/* ============ Episode overview modal ============ */
function episodeDetails(arc, e) {
  return `
    <div class="ep-modal-hero">
      ${episodeImage(arc, e, e.still ? 'ep-modal-poster episode-still' : 'ep-modal-poster')}
      <div class="ep-modal-meta">
        <div class="ep-modal-arc">${esc(arc.name)} · Episode ${String(e.ep).padStart(2, '0')}</div>
        <h2 class="ep-modal-title">${esc(e.title || 'Episode ' + e.ep)}</h2>
        <div class="ep-modal-lang">${episodeMetadata(e)}</div>
      </div>
    </div>
    <div class="ep-modal-desc-label">Overview</div>
    <div class="ep-modal-desc">${esc(e.description) || '<i>No synopsis available for this episode.</i>'}</div>
    ${(e.anime || e.manga) ? `
      <div class="ep-modal-desc-label">Adapts</div>
      <div class="ep-modal-adapts">
        ${e.anime ? `<div class="adapt-row"><svg class="adapt-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="4" width="20" height="14" rx="3"/><path d="M8 21h8M10 8l5 3-5 3z"/></svg>Anime episodes <b>${esc(e.anime)}</b></div>` : ''}
        ${e.manga ? `<div class="adapt-row"><svg class="adapt-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6c-3-2-6-2-10-2v15c4 0 7 0 10 2 3-2 6-2 10-2V4c-4 0-7 0-10 2v15"/></svg>Manga chapters <b>${esc(e.manga)}</b></div>` : ''}
      </div>` : ''}`;
}

function openEpisode(ep, lang, selection) {
  const arc = state.currentArc;
  const e = arc.episodes.find(x => x.ep === Number(ep) && x.lang === lang);
  if (!e) return;
  const sibling = arc.episodes.find(x => x.ep === Number(ep) && x.lang !== lang);

  const opening = modal.classList.contains('hidden');
  const card = modal.querySelector('.modal-card');
  const scroll = opening ? 0 : card.scrollTop;
  modalBody.dataset.ep = e.ep;
  modalBody.dataset.lang = e.lang;
  modalBody.dataset.audio = e.dualAudio && ['Dub', 'Sub'].includes(selection) ? selection : '';
  const langBtns = sibling ? `
    <button class="btn ${lang === 'Dub' ? 'btn-primary' : 'btn-secondary'}" onclick="openEpisode(${ep},'Dub')">Dub</button>
    <button class="btn ${lang === 'Sub' ? 'btn-primary' : 'btn-secondary'}" onclick="openEpisode(${ep},'Sub')">Sub</button>` :
    languageTags(e);

  let watched = watchedEpisodes().has(`${arc.season}:${e.id}`);
  modalBody.innerHTML = `${episodeDetails(arc, e)}
    <div class="ep-modal-footer">
      <div class="ep-modal-actions">
        ${episodeActions(e, 'playFromModal')}
        ${langBtns}
      </div>
    </div>
  `;
  const toggle = document.createElement('button');
  toggle.className = 'watch-toggle';
  toggle.textContent = watched ? 'Mark unwatched' : 'Mark watched';
  toggle.title = 'Updates Continue Watching without changing AniList.';
  toggle.addEventListener('click', () => {
    watched = !watched;
    markEpisode(arc, e.ep, watched);
    toggle.textContent = watched ? 'Mark unwatched' : 'Mark watched';
    modalBody.querySelector('.ep-modal-actions').innerHTML = episodeActions(e, 'playFromModal') + langBtns;
  });
  modalBody.querySelector('.ep-modal-footer').append(toggle);
  presentDialog(modal);
  card.scrollTop = scroll;
  if (opening) $('modal-close').focus({ preventScroll: true });
}

function episodeActions(ep, action) {
  if (!ep.url && state.currentArc.availability === 'unknown') {
    return '<button class="btn btn-primary" onclick="retryAvailability()">Retry connection</button>';
  }
  if (!ep.url) return '<button class="btn btn-primary" disabled>' + (availabilityLabel(state.currentArc) || 'Video unavailable') + '</button>';
  // The saved position starts at one second to distinguish a new play from
  // an empty entry. The current video's info panel can use the real playhead.
  const seconds = action === 'piPlay' && ep === state.playlist[state.index]
    ? video.currentTime : resumePoint(getCW(), state.currentArc.season, ep)?.time;
  const args = `${ep.ep},'${ep.lang}'`;
  return `<button class="btn btn-primary" onclick="${action}(${args},true)">▶ ${seconds >= 1 ? 'Resume at ' + fmt(seconds) : 'Play'}</button>` +
    (seconds >= 1 ? `<button class="btn btn-secondary" onclick="${action}(${args},false)">Start over</button>` : '');
}

function playFromModal(ep, lang, resume) {
  closeModal();
  startCardEpisode(ep, lang, resume, modalBody.dataset.audio);
}

function startCardEpisode(ep, lang, resume, filter) {
  const arc = state.currentArc;
  const episode = arc.episodes.find(e => e.ep === ep && e.lang === lang);
  if (episode?.dualAudio && ['Dub', 'Sub'].includes(filter)) preferAudio(filter);
  else if (arc.episodes.some(e => e.ep === ep && e.lang !== lang && e.url)) preferAudio(lang);
  playEpisode(arc.season, ep, lang, resume);
}

function closeModal() { dismissDialog(modal); }

// Have the platform Back gesture dismiss the top surface before it navigates
// away from the episode. Each visible panel owns at most one watcher.
const dialogState = new WeakMap();
function watchDismissal(panel, close, origin) {
  releaseDismissal(panel);
  const watcher = window.CloseWatcher && new window.CloseWatcher();
  if (watcher) watcher.onclose = close;
  dialogState.set(panel, { origin, watcher });
}
function releaseDismissal(panel) {
  const entry = dialogState.get(panel);
  entry?.watcher?.destroy();
  dialogState.delete(panel);
  return entry?.origin;
}
function updateDialogViewport() {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const root = document.documentElement;
  // iOS floats the software keyboard over the layout viewport. Leave pinch zoom alone.
  const keyboard = viewport.scale === 1 && viewport.height < window.innerHeight - 80 &&
    document.querySelector('.modal:not(.hidden)');
  root.style.setProperty('--keyboard-top', keyboard ? viewport.offsetTop + 'px' : '');
  root.style.setProperty('--modal-height', keyboard ? viewport.height + 'px' : '');
}
window.visualViewport?.addEventListener('resize', updateDialogViewport);
window.visualViewport?.addEventListener('scroll', updateDialogViewport);

function updateBackgroundAccess() {
  const blocked = !overlay.classList.contains('hidden') || !!document.querySelector('.modal:not(.hidden)');
  app.inert = document.querySelector('.nav').inert = $('mobile-tabs').inert = blocked;
  updateDialogViewport();
}
function presentDialog(dialog, origin = document.activeElement) {
  if (!dialog.classList.contains('hidden')) return;
  dialog.classList.remove('hidden');
  dialog.querySelector('.modal-card').scrollTop = 0;
  updateBackgroundAccess();
  watchDismissal(dialog, () => dialog.querySelector('.modal-close').click(), origin);
}
function dismissDialog(dialog) {
  if (dialog.classList.contains('hidden')) return;
  const origin = releaseDismissal(dialog);
  dialog.classList.add('hidden');
  updateBackgroundAccess();
  if (origin?.isConnected) origin.focus({ preventScroll: true });
}

// Only the grip and fixed header are draggable. Keep native scrolling,
// selection and slider gestures everywhere else.
for (const card of document.querySelectorAll('.modal-card')) {
  const handle = document.createElement('div');
  handle.className = 'sheet-handle';
  handle.setAttribute('aria-hidden', 'true');
  card.prepend(handle);
  let drag;
  card.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.isPrimary === false || !handle.offsetHeight ||
        !event.target.closest('.sheet-handle, .preferences-header') || event.target.closest('button')) return;
    card.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, y: event.clientY, start: event.timeStamp };
    card.classList.add('dragging');
  });
  card.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    card.style.transform = `translateY(${Math.max(0, event.clientY - drag.y)}px)`;
  });
  function release(event) {
    if (!drag || drag.id !== event.pointerId) return;
    const distance = event.clientY - drag.y;
    const flick = distance > 36 && distance > (event.timeStamp - drag.start) * .65;
    drag = null;
    card.classList.remove('dragging');
    card.style.removeProperty('transform');
    if (event.type === 'pointerup' && (flick || distance > Math.min(96, card.offsetHeight * .25))) {
      card.querySelector('.modal-close').click();
    }
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) card.addEventListener(type, release);
}

/* ============ Player ============ */
function pastIntro(item) {
  const episode = progressEpisode(item);
  return item.time > (episode?.intro?.end ?? 5);
}

let previousIntroTime = 0;
function updateSkipButton() {
  const episode = state.playlist[state.index];
  const { start, end } = episode?.intro ?? {};
  const time = video.currentTime;
  const inIntro = time >= start && time < end && end < video.duration;
  // Only auto-skip when playback crosses the start, so a seek into the intro sticks.
  if (inIntro && preferences.intro === 'auto' && previousIntroTime < start && !video.seeking && !seeking) {
    video.currentTime = end;
  }
  previousIntroTime = time;
  const available = preferences.intro !== 'off' && inIntro && video.currentTime < end;
  const inOutro = time >= episode?.outroStart && time < video.duration;
  const button = $('btn-skip-intro');
  const label = inOutro ? 'Skip Outro' : 'Skip Intro';
  if (button.textContent !== label) button.textContent = label;
  button.classList.toggle('hidden', !available && !inOutro);
  return inOutro ? video.duration : available ? end : null;
}

function playEpisode(season, ep, lang, resume, { advance = false } = {}) {
  const arc = state.data.arcs.find(a => a.season === Number(season));
  if (!arc) return;
  const playable = { episodes: arc.episodes.filter(episode => episode.url) };
  const target = playable.episodes.find(e => e.ep === Number(ep) && e.lang === lang);
  if (!target) {
    showToast('This episode is unavailable.');
    if (overlay.classList.contains('hidden') && location.hash.startsWith('#/watch/')) {
      location.hash = `#/arc/${arc.season}`;
    }
    return;
  }
  if (!overlay.classList.contains('hidden')) {
    saveProgress();
    if (advance) queuePlayerAdvance(arc, target);
    flushProgress();
  }
  state.currentArc = arc;
  state.playlist = sortedEps(playable, 'all', readSetting('onepace.audio') ? preferences.audio : lang);
  state.index = state.playlist.findIndex(episode => episode.ep === target.ep);
  state.playlist[state.index] = target;
  const point = resume && resumePoint(getCW(), arc.season, target);
  openPlayer(resume === false ? 0 : point?.time);
}

const installedApp = navigator.standalone === true ||
  window.matchMedia?.('(display-mode: standalone)').matches;
let mediaAttempt;

function watchLink(arc, episode) {
  // Old numeric bookmarks identify the video. Mark renumbered links so
  // Wano /ep72/ can point to the new 72 while /72/ still opens Otama.
  const number = episode.ep === episode.id ? episode.ep : 'ep' + episode.ep;
  return `#/watch/${arc.season}/${number}/${episode.lang}`;
}

function playingEpisode(ep) {
  return mediaAttempt?.episode === ep && video.currentSrc === mediaAttempt.url;
}

function openPlayer(startAt, retry = false) {
  rememberLibrary();
  // Explicit restart and saved positions both take precedence over automatic intro skipping.
  const ep = state.playlist[state.index];
  state.startAt = startAt ?? (preferences.intro === 'auto' && ep.intro?.start === 0 ? ep.intro.end : 0);
  previousIntroTime = state.startAt ?? 0;
  overlay.classList.remove('hidden');
  overlay.classList.remove('controls-hidden');
  $('player-notices').appendChild($('sync-notices'));
  hideOverview();
  setPlayerInfoVisible(false);
  const want = watchLink(state.currentArc, ep);
  if (!location.hash.startsWith('#/watch/')) {
    state.prevHash = location.hash || '#/';
    history.pushState({ fromLibrary: true }, '', want);
  } else if (location.hash !== want) {
    history.replaceState(history.state, '', want);
  }
  document.body.style.overflow = 'hidden';
  updateBackgroundAccess();
  updatePlayerUI();
  clearCaptions();
  const url = new URL(ep.url, document.baseURI);
  if (retry) url.searchParams.set('op_retry', Date.now());
  // A connected Web Audio source needs CORS or the browser will mute it.
  if (retry && !mediaSource && boostGainValue === 1) video.removeAttribute('crossorigin');
  else video.crossOrigin = 'anonymous';
  const audio = ep.dualAudio ? preferences.audio : ep.lang;
  if (ep.dualAudio) setAudioURL(url, ep, audio);
  $('audio-track-row').classList.toggle('hidden', !ep.dualAudio);
  audioSelector.value = audio;
  // A manual or installed-app retry can change the URL's cache key.
  if (videoBuffer && mediaAttempt?.episode === ep && new URL(videoBuffer.url).pathname === url.pathname) {
    videoBuffer.url = url.href;
  } else clearVideoBuffer();
  mediaAttempt = { episode: ep, url: url.href, retry, audio };
  loadPlayerSource();
}

function loadPlayerSource(play = true) {
  mediaAttempt.playRequested = play;
  $('player-error').classList.add('hidden');
  showLoading();
  syncBufferRouting();
  video.src = mediaAttempt.url;
  // Recovery reuses the same episode's already loaded captions, even offline.
  if (!captionTrack) loadCaptions();
  video.defaultPlaybackRate = selectedSpeed;
  video.load();
  video.playbackRate = selectedSpeed;
  monitorPlayback();
  if (play) startPlayback();
}

async function startPlayback() {
  const attempt = mediaAttempt;
  if (!attempt) return;
  if (!$('player-error').classList.contains('hidden')) return retryPlayback(true);
  attempt.playRequested = true;
  try {
    if (boostGainValue !== 1 && navigator.userActivation?.isActive) ensureBoostGraph();
    if (audioCtx?.state === 'suspended') audioCtx.resume().catch(() => {});
    await video.play();
  } catch (err) {
    if (err.name === 'AbortError' || attempt !== mediaAttempt || overlay.classList.contains('hidden')) return;
    hideLoading();
    showControls();
    if (err.name === 'NotAllowedError') {
      attempt.playRequested = false;
      stopMonitoringPlayback();
      return;
    }
    // A media error also dispatches an error event. Handle it only once.
    if (!video.error) showPlaybackError(err);
  }
}

function retryPosition() {
  if (!savedPlaybackStart) return state.startAt ?? video.currentTime;
  // A media error can reset currentTime before dispatch. A deliberate seek
  // to zero on a healthy element (e.g. before switching audio) is valid.
  return video.currentTime || state.startAt || (video.error && lastSample?.time) || 0;
}

// A canceled HTTP channel is terminal in Firefox. Reopen the same episode
// once without resetting replay progress or dropping an explicit video buffer.
function recoverInterruptedPlayback({ direct = false, play = mediaAttempt.playRequested } = {}) {
  saveProgress();
  const url = new URL(mediaAttempt.url);
  url.searchParams.set('op_retry', Date.now());
  state.startAt = retryPosition();
  previousIntroTime = state.startAt;
  if (replay) replay.position = null;
  // A direct request needs its own local subtitle blob. Keep the original
  // track for normal reconnections, including cached offline captions.
  if (direct && !mediaSource && boostGainValue === 1 && video.hasAttribute('crossorigin')) {
    video.removeAttribute('crossorigin');
    clearCaptions();
  }
  mediaAttempt = { ...mediaAttempt, url: url.href, recovered: true, retry: direct || mediaAttempt.retry,
    needsConnection: false };
  if (videoBuffer) videoBuffer.url = url.href;
  loadPlayerSource(play);
}

function retryPlayback(play) {
  if (!mediaAttempt || overlay.classList.contains('hidden')) return;
  if (!navigator.onLine && !canRecoverFromBuffer()) return showPlaybackError();
  if (captionTrack?.dataset.failed) clearCaptions();
  recoverInterruptedPlayback({ direct: installedApp, play });
}

function showPlaybackError(err) {
  if (overlay.classList.contains('hidden') || !mediaAttempt || !video.hasAttribute('src')) return;
  stopMonitoringPlayback();
  const code = video.error?.code;
  // A native stream opened before Buffer Video can still fail. Reopen it
  // through the worker once when the remaining episode is already local.
  if ((code === 1 || code === 2) && canRecoverFromBuffer()) {
    return recoverInterruptedPlayback();
  }
  if (code === 1) {
    if (!playingEpisode(state.playlist[state.index])) return;
    const recover = !mediaAttempt.recovered && savedPlaybackStart && !video.paused &&
      !video.ended && navigator.onLine !== false;
    console.warn('Video request canceled', {
      episode: mediaAttempt.episode.ep, season: state.currentArc.season,
      position: retryPosition(), message: video.error.message, retrying: recover
    });
    if (recover) return recoverInterruptedPlayback();
  }
  cancelAutoplay();
  // Don't change the audio selection just because the connection failed.
  if ((code === 3 || code === 4 || err?.name === 'NotSupportedError') &&
      mediaAttempt.episode.dualAudio && mediaAttempt.audio === 'Sub' &&
      navigator.onLine !== false) {
    showToast('Japanese audio could not load. Returning to English.');
    selectAudio('Dub');
    return;
  }
  if (!mediaAttempt.recovered && !mediaAttempt.retry && navigator.onLine !== false) {
    if (installedApp && (code === 2 || code === 4 || err?.name === 'NotSupportedError')) {
      return recoverInterruptedPlayback({ direct: true });
    }
    if (code === 2 && savedPlaybackStart && mediaAttempt.playRequested) return recoverInterruptedPlayback();
  }
  mediaAttempt.needsConnection = !navigator.onLine;
  hideLoading();
  const messages = {
    1: 'Playback was interrupted.',
    2: 'The connection to the video server was interrupted.',
    3: 'This device couldn’t decode the video.',
    4: 'The video is unavailable or its format isn’t supported.'
  };
  $('player-error').querySelector('span').textContent = mediaAttempt.needsConnection
    ? 'You’re offline. Waiting for a connection…'
    : err?.name === 'TimeoutError' ? 'The video is taking too long to load.'
    : messages[code] || 'Couldn’t load this episode.';
  $('player-error').classList.remove('hidden');
  showControls();
}

$('player-retry').addEventListener('click', () => retryPlayback(true));

let bufferingTimer;
function showLoading() {
  clearTimeout(bufferingTimer);
  if (overlay.classList.contains('hidden') || !$('player-error').classList.contains('hidden')) return;
  const l = $('player-loading');
  if (l) l.classList.remove('hidden');
}
function hideLoading() {
  clearTimeout(bufferingTimer);
  const l = $('player-loading');
  if (l) l.classList.add('hidden');
}

// Some mobile browsers leave the element waiting indefinitely after a handoff
// between Wi-Fi and cellular. Only retry a source that hasn't made progress.
let stallTimer;
function stopMonitoringPlayback() {
  clearTimeout(stallTimer);
  stallTimer = null;
}
function monitorPlayback() {
  stopMonitoringPlayback();
  if (!mediaAttempt || document.hidden || video.ended || !$('player-error').classList.contains('hidden')) return;
  const attempt = mediaAttempt;
  const position = video.currentTime;
  stallTimer = setTimeout(() => {
    stallTimer = null;
    if (attempt !== mediaAttempt || document.hidden || video.ended || video.error ||
        video.currentTime !== position || seeking ||
        (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA && !video.seeking) ||
        (!attempt.playRequested && !video.seeking && (savedPlaybackStart || video.readyState > 0))) return;
    if (canRecoverFromBuffer() || (navigator.onLine && !attempt.recovered && !attempt.retry)) {
      recoverInterruptedPlayback();
    } else {
      showPlaybackError({ name: 'TimeoutError' });
    }
  }, 15000);
}

function resumeMediaConnection() {
  if (!mediaAttempt || !navigator.onLine || document.hidden || overlay.classList.contains('hidden')) return;
  if (mediaAttempt.needsConnection) return retryPlayback(mediaAttempt.playRequested);
  if (captionTrack?.dataset.failed) {
    clearCaptions();
    loadCaptions();
  }
  if (!video.ended && (video.seeking || (mediaAttempt.playRequested && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA))) {
    monitorPlayback();
  }
}

function updatePlayerUI() {
  clearSeekFeedback();
  stopAmbilight();
  clearTimeout(pipCheck);
  clearEpisodeShortcut();
  resetAutoplay();
  renderSyncStatus();
  $('player-error').classList.add('hidden');
  closePlayerSettings();
  bufferEl.style.width = '0%';
  updateProgressSections(0);
  setProgressUI(0);
  timeEl.textContent = '0:00 / 0:00';
  showLoading();
  clearScrubPreviews();
  closeEpisodePicker();
  savedPlaybackStart = false;
  lastPlaybackSave = -Infinity;
  lastSample = null;
  replay = null;
  endSpeedHold();
  clearTouchGesture();
  clearTimeout(playerClickTimer);
  $('btn-skip-intro').classList.add('hidden');
  $('btn-next-arc').classList.add('hidden');
  const arc = state.currentArc;
  const ep = state.playlist[state.index];
  state.aniListEpisodeProgress = getAniListEpisodeProgress(arc, ep);
  $('player-arc').textContent = arc.name;
  const label = 'Episode ' + ep.ep;
  $('player-episode').textContent = label + (ep.title === label ? '' : ` "${ep.title}"`) +
    (ep.alt ? ' (Alt)' : '') + (ep.filler ? ' (Filler)' : '');
  const sibling = state.currentArc.episodes.find(e => e.url && e.ep === ep.ep && e.lang !== ep.lang);
  if (sibling) { $('player-subs').classList.remove('hidden'); $('player-subs').textContent = 'Switch: ' + sibling.lang; }
  else { $('player-subs').classList.add('hidden'); }
  if (navigator.mediaSession && typeof MediaMetadata === 'function') {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: `${arc.name} · Episode ${ep.ep}`,
      artist: ep.title,
      artwork: [{ src: new URL(arc.poster, document.baseURI).href }]
    });
  }
  $('btn-prev').disabled = state.index === 0;
  $('btn-next').disabled = state.index >= state.playlist.length - 1;
}

function closePlayer(navigate = true) {
  clearSeekFeedback();
  stopMonitoringPlayback();
  clearEpisodeShortcut();
  resetAutoplay();
  if (overlay.classList.contains('hidden')) return;
  closePlayerSettings();
  hideLoading();
  clearScrubPreviews();
  closeEpisodePicker();
  hideOverview();
  saveProgress();
  flushProgress();
  clearTimeout(idleTimer);
  clearTimeout(playerClickTimer);
  endSpeedHold();
  clearTouchGesture();
  setPlayerInfoVisible(false);
  overlay.classList.add('hidden');
  updateBackgroundAccess();
  stopAmbilight();
  clearTimeout(pipCheck);
  document.body.appendChild($('sync-notices'));
  overlay.classList.remove('controls-hidden');
  video.pause();
  if (navigator.mediaSession) navigator.mediaSession.metadata = null;
  savedPlaybackStart = false;
  state.startAt = null;
  clearCaptions();
  video.removeAttribute('src');
  clearVideoBuffer();
  mediaAttempt = null;
  video.load();
  document.body.style.overflow = '';
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else if (document.webkitFullscreenElement) document.webkitExitFullscreen?.();
  if (inPiP()) exitPiP().catch(() => {});
  const previous = state.prevHash;
  state.prevHash = null;
  if (navigate && location.hash.startsWith('#/watch/')) {
    if (previous || history.state?.fromLibrary) history.back();
    else {
      history.replaceState(null, '', '#/');
      router();
    }
  }
}

let pendingShortcut;
let shortcutTimer;
function clearEpisodeShortcut() {
  clearTimeout(shortcutTimer);
  pendingShortcut = null;
  $('episode-shortcut').textContent = '';
}
function requestEpisodeShortcut(key) {
  const next = key === 'n';
  const index = state.index + (next ? 1 : -1);
  const confirmed = pendingShortcut === key;
  clearEpisodeShortcut();
  if (!state.playlist[index]) return;
  if (confirmed) return playIndex(index, { advance: next });
  cancelAutoplay();
  pendingShortcut = key;
  $('episode-shortcut').textContent = `Press ${key.toUpperCase()} again to go to the ${next ? 'next' : 'previous'} episode`;
  shortcutTimer = setTimeout(clearEpisodeShortcut, 3000);
}
window.addEventListener('blur', clearEpisodeShortcut);
overlay.addEventListener('click', clearEpisodeShortcut, true);

function playIndex(i, { advance = false } = {}) {
  if (i < 0 || i >= state.playlist.length) return;
  saveProgress();
  const ep = state.playlist[i];
  if (advance) queuePlayerAdvance(state.currentArc, ep);
  flushProgress();
  state.index = i;
  openPlayer(resumePoint(getCW(), state.currentArc.season, ep)?.time);
}

function togglePlay() {
  if (video.paused) startPlayback();
  else video.pause();
}

let progressTimer;
let writingProgress = null;
let flushAfterAdvance = false;
let storeDuration = true;
let syncState = {};

function hasPending(map = getCW()) {
  return Object.values(map).some(it => it.pending) ||
    Boolean(currentUser && (Object.values(watchState()).some(it => it.pending) || Object.values(earlierWatches()).includes(true)));
}

function renderSyncStatus(map = getCW()) {
  const pending = hasPending(map) || profileSettings?.pending.size;
  let message = 'This device only';
  let tone = 'local';
  if (currentUser) {
    tone = 'pending';
    if (!navigator.onLine) message = pending ? 'Offline · Upload pending' : 'Offline';
    else if (profileSettings?.error) {
      message = 'Settings sync failed · Retrying';
      tone = 'error';
    } else if (syncState.writeError && pending) {
      message = 'Upload failed · Retrying';
      tone = 'error';
    } else if (syncState.readError) {
      message = 'Refresh failed · Retrying';
      tone = 'error';
    } else if (writingProgress === currentUser.id) message = 'Syncing…';
    else if (pending) message = 'Upload pending';
    else if (syncState.lastUpload) {
      message = 'Synced at ' + syncState.lastUpload.toLocaleTimeString();
      tone = 'ok';
    } else if (syncState.checked) {
      message = 'Up to date';
      tone = 'ok';
    } else message = 'Checking…';
  }
  // Profile shows individual uploads. The player reports the ongoing sync session.
  displaySyncStatus($('profile-sync'), message, tone);
  const syncing = currentUser && navigator.onLine && tone !== 'error' &&
    !video.paused && !video.ended && !video.error && !overlay.classList.contains('hidden');
  displaySyncStatus($('player-sync'), syncing ? 'Syncing…' : message, syncing ? 'pending' : tone);
}

function displaySyncStatus(el, message, tone) {
  if (!el || (el.dataset.state === tone && el.textContent === message)) return;
  el.dataset.state = tone;
  el.textContent = message;
  el.title = 'Continue Watching · ' + message;
}

function scheduleProgress() {
  if (!currentUser || progressTimer || !navigator.onLine) return;
  progressTimer = setTimeout(flushProgress, syncState.writeError ? 5000 : CW_SYNC_INTERVAL);
}

async function writeCheckpoint(userId, item) {
  const lang = wasMislabeledWano(item.season, item.ep) ? 'Sub' : item.lang;
  const key = { user_id: userId, season: item.season, ep: item.ep, lang };
  const updatedAt = new Date(item.lastWatched).toISOString();
  const table = supabaseClient.from('user_progress');
  async function confirmChange(query) {
    const condition = isClearedProgress(item) ? 'lte' : 'lt';
    const result = await query.match(key).or(`updated_at.is.null,updated_at.${condition}.${updatedAt}`).select('user_id');
    if (result.error) throw result.error;
    if (result.data.length || currentUser?.id !== userId) return;
    // A successful request can still affect zero rows when a newer device won.
    const { data, error } = await table.select('*').match(key).maybeSingle();
    if (error) throw error;
    if (!data && isClearedProgress(item)) return;
    if (data && Date.parse(data.updated_at) === item.lastWatched && Number(data.time) === Math.floor(item.time)) return;
    if (!data || !(Date.parse(data.updated_at) > item.lastWatched)) throw new Error('Checkpoint unconfirmed');
    return data;
  }
  if (isClearedProgress(item)) return confirmChange(table.delete());
  const values = { time: Math.floor(item.time), updated_at: updatedAt };
  if (storeDuration && item.duration) values.duration = item.duration;
  const inserted = await table.upsert({ ...key, ...values }, {
    onConflict: 'user_id,season,ep,lang', ignoreDuplicates: true
  }).select('user_id');
  if (storeDuration && ['PGRST204', '42703'].includes(inserted.error?.code) && inserted.error.message.includes('duration')) {
    storeDuration = false;
    return writeCheckpoint(userId, item);
  }
  if (inserted.error) throw inserted.error;
  if (!inserted.data.length && currentUser?.id === userId) {
    // Move an existing destination to the front without replacing a resume
    // time recorded on another device since this player last synced.
    if (item.promoteOnly) {
      const { data, error } = await table.update({ updated_at: updatedAt }).match(key)
        .or(`and(time.gt.0,or(updated_at.is.null,updated_at.lt.${updatedAt}))`).select('*');
      if (error) throw error;
      if (data.length && Number(data[0].time) > 0) return data[0];
    }
    // A suggestion must never overwrite actual playback from another device.
    if (isUpNext(item)) {
      const { data, error } = await table.select('*').match(key).maybeSingle();
      if (error) throw error;
      if (!data) throw new Error('Could not confirm next episode');
      if (Number(data.time) > 0) return data;
    }
    // A delayed write from an offline device must not replace a newer checkpoint.
    return confirmChange(table.update(values));
  }
}

async function uploadWatched(userId, pending) {
  const rows = pending.map(([id, item]) => {
    const [season, ep] = id.split(':').map(Number);
    return { user_id: userId, season, ep, lang: WATCH_LANG,
      time: Number(item.done), updated_at: new Date(item.at).toISOString() };
  });
  const table = supabaseClient.from('user_progress');
  const fields = 'season,ep,lang,time,updated_at';
  const inserted = await table.upsert(rows, {
    onConflict: 'user_id,season,ep,lang', ignoreDuplicates: true
  }).select(fields);
  if (inserted.error) throw inserted.error;
  if (currentUser?.id !== userId) return;
  const confirmed = [...inserted.data];
  const created = new Set(confirmed.map(r => r.season + ':' + r.ep));
  // Batch an arc toggle into a single conditional update per season.
  const groups = new Map();
  for (const row of rows) {
    if (created.has(row.season + ':' + row.ep)) continue;
    const key = [row.season, row.updated_at, row.time].join('/');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const group of groups.values()) {
    if (currentUser?.id !== userId) return;
    const { season, time, updated_at } = group[0];
    const result = await table.update({ time, updated_at })
      .match({ user_id: userId, lang: WATCH_LANG, season })
      .in('ep', group.map(r => r.ep)).lte('updated_at', updated_at).select(fields);
    if (result.error) throw result.error;
    confirmed.push(...result.data);
  }
  if (currentUser?.id !== userId) return;
  if (confirmed.length !== rows.length) {
    // A newer remote action blocked a stale write. Read the winning values.
    const result = await table.select(fields).match({ user_id: userId, lang: WATCH_LANG });
    if (result.error) throw result.error;
    if (currentUser?.id !== userId) return;
    if (mergeWatchRows(result.data)) refreshContinueWatching();
  } else mergeWatchRows(confirmed);
  const latest = watchState();
  if (pending.some(([id, item]) => latest[id]?.pending && latest[id].at === item.at)) {
    throw new Error('Watched update unconfirmed');
  }
}

async function uploadCheckpoints(userId, pending) {
  for (const [key, item] of pending) {
    if (currentUser?.id !== userId) break;
    const newer = await writeCheckpoint(userId, item);
    if (currentUser?.id !== userId) break;
    const map = getCW();
    if (map[key]?.lastWatched === item.lastWatched && map[key].time === item.time) {
      if (newer) {
        const duration = Number(newer.duration) || item.duration || (Number(newer.time) > 1 &&
          progressEpisode(item)?.duration) || null;
        map[key] = { ...item, queuedFrom: undefined, promoteOnly: undefined,
          suggestedAt: item.promoteOnly ? Date.parse(newer.updated_at) : undefined,
          pending: false, synced: true, time: Number(newer.time), duration,
          lastWatched: Date.parse(newer.updated_at), pct: duration ? Math.round(newer.time / duration * 100) : 0 };
        syncState.lastUpload = null;
        syncState.checked = true;
      } else if (isClearedProgress(item)) {
        progressRead++;
        delete map[key];
      } else {
        delete map[key].promoteOnly;
        map[key].pending = false;
        map[key].synced = true;
      }
      if (!newer) syncState.lastUpload = new Date();
      setCW(map);
      if (newer) refreshContinueWatching();
    }
  }
}

async function flushProgress() {
  clearTimeout(progressTimer);
  progressTimer = null;
  const userId = currentUser?.id;
  if (writingProgress || !userId || !supabaseClient || !navigator.onLine) return;
  const pending = Object.entries(getCW()).filter(([, item]) => item.pending);
  const watched = Object.entries(watchState()).filter(([, item]) => item.pending);
  const archived = Object.entries(earlierWatches()).filter(([, dirty]) => dirty).map(([id]) => id);
  if (!pending.length && !watched.length && !archived.length) return;
  writingProgress = userId;
  renderSyncStatus();
  try {
    // A failed resume write must not block completion changes (or vice versa).
    const results = await Promise.allSettled([
      uploadCheckpoints(userId, pending),
      watched.length ? uploadWatched(userId, watched) : null,
      archived.length ? uploadEarlierWatches(userId, archived) : null
    ]);
    if (currentUser?.id !== userId) return;
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    syncState.writeError = false;
    if (watched.length) syncState.lastUpload = new Date();
  } catch (error) {
    if (currentUser?.id === userId) syncState.writeError = true;
    console.error('Failed to sync progress:', error);
  } finally {
    writingProgress = null;
    const advancePending = flushAfterAdvance;
    flushAfterAdvance = false;
    renderSyncStatus();
    if (currentUser && navigator.onLine && hasPending()) {
      if (advancePending && !syncState.writeError) flushProgress();
      else scheduleProgress();
    }
  }
}

/* ============ Save progress ============ */
let lastSample;
let savedPlaybackStart = false;
let replay = null;

// Count media seconds actually played on this replay. Seeking and auto-skip
// move the playhead without contributing to the five percent threshold.
function trackReplay() {
  if (!replay || replay.position === null || !Number.isFinite(video.duration) || seeking || video.seeking || overlay.classList.contains('hidden')) return;
  const current = video.currentTime;
  replay.seconds += Math.max(0, current - replay.position);
  replay.position = current;
  if (replay.seconds <= video.duration * 0.05 || current >= video.duration * COMPLETION_THRESHOLD) return;
  archiveWatch(state.currentArc.season, state.playlist[state.index].id);
  setWatched(state.currentArc.season, state.playlist[state.index].id, false);
  replay = null;
  saveProgress();
}
function saveProgress({ starting = false } = {}) {
  const arc = state.currentArc;
  if (!arc || overlay.classList.contains('hidden') || !savedPlaybackStart || seeking || replay) return;
  const ep = state.playlist[state.index];
  if (!ep || !playingEpisode(ep) ||
      !Number.isFinite(video.duration) || video.duration <= 0 || (!starting && video.currentTime <= 0)) return;
  // Zero clears Continue Watching, so a newly started episode saves at one second.
  const time = Math.max(1, video.currentTime);
  const key = cwKey(arc.season, ep.id, ep.lang);
  if (lastSample?.key === key && lastSample.time === time &&
      lastSample.duration === video.duration) return;
  lastSample = { key, time, duration: video.duration };
  const map = getCW();
  const previous = map[key];
  // Keep the next episode ahead of older episodes during the five-second
  // grace period, including on devices that only receive the Up next row.
  if (time <= 5 && previous?.suggestedAt && isUpNext(previous)) return;
  const now = Math.max(Date.now(), (previous?.lastWatched || 0) + 1);
  map[key] = {
    pending: Boolean(currentUser),
    suggestedAt: time <= 5 && previous?.suggestedAt ? now : undefined,
    season: arc.season, ep: ep.id, lang: ep.lang,
    title: ep.title, arcName: arc.name, poster: arc.poster,
    time, duration: video.duration,
    pct: Math.round(time / video.duration * 100),
    lastWatched: now
  };
  setCW(map);
  
  scheduleProgress();
}

/* ============ Watch history ============ */
const historyModal = $('history-modal');
function renderHistory() {
  if (!currentUser || !state.data || historyModal.classList.contains('hidden')) return;
  const catalog = new Map();
  for (const arc of state.data.arcs) {
    for (const ep of sortedEps(arc, 'all')) catalog.set(arc.season + ':' + ep.id, { arc, ep });
  }
  const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' });
  const days = new Map();
  function add(id, at) {
    const entry = catalog.get(id);
    if (!entry) return;
    // The original undated flags use 1 as their migration timestamp.
    const date = new Date(at);
    const day = at > 1 && Number.isFinite(date.getTime()) ? date.setHours(0, 0, 0, 0) : -Infinity;
    if (!days.has(day)) days.set(day, new Map());
    const items = days.get(day);
    if (!items.has(id) || items.get(id).at < at) items.set(id, { ...entry, at });
  }
  for (const [id, item] of Object.entries(watchState())) {
    if (item.done) add(id, item.at);
  }
  for (const key of Object.keys(earlierWatches())) {
    const [season, ep, at] = key.split(':');
    add(season + ':' + ep, Number(at));
  }

  $('history-days').innerHTML = [...days].sort(([a], [b]) => b - a).map(([day, items]) => {
    const label = Number.isFinite(day) ? dates.format(day) : 'Date unknown';
    const entries = [...items.values()].sort((a, b) => b.at - a.at || a.arc.season - b.arc.season || a.ep.ep - b.ep.ep);
    return `<section class="history-day">
      <h3>${esc(label)}<span>${items.size} ${items.size === 1 ? 'episode' : 'episodes'}</span></h3>
      ${entries.map(({ arc, ep }) => `
        <a class="history-entry" href="${ep.url ? watchLink(arc, ep) : `#/arc/${arc.season}`}">
          ${episodeImage(arc, ep, 'history-thumb')}
          <span><small>${esc(arc.name)} · Episode ${ep.ep}</small>${esc(ep.title)}</span>
        </a>`).join('')}
    </section>`;
  }).join('') || '<p class="empty">Episodes you finish or mark as watched will appear here.</p>';
}

function openHistory(event) {
  if (!currentUser) return;
  setProfileMenu(false);
  presentDialog(historyModal, event?.currentTarget === $('mobile-history') ? $('mobile-history') : $('btn-profile'));
  renderHistory();
  $('history-close').focus({ preventScroll: true });
  syncProgressFromDB();
}

function closeHistory() {
  if (historyModal.classList.contains('hidden')) return;
  dismissDialog(historyModal);
  $('history-days').replaceChildren();
}
$('history-close').addEventListener('click', closeHistory);
$('history-backdrop').addEventListener('click', closeHistory);
$('history-days').addEventListener('click', event => {
  if (event.target.closest('a') && !event.metaKey && !event.ctrlKey) closeHistory();
});

/* ============ Settings ============ */
const settingsModal = $('settings-modal');
let returnToSettings = false;
const accentColors = {
  White: '#ffffff', Red: '#ef4444', Orange: '#f97316', Yellow: '#eab308',
  Green: '#22c55e', Blue: '#38bdf8', Purple: '#a855f7', Pink: '#ec4899'
};
const captionColors = { White: '#ffffff', Yellow: '#ffff00', Cyan: '#00ffff', Green: '#00ff00' };

function applyAccent(color) {
  if (!Object.values(accentColors).includes(color)) color = accentColors.Blue;
  const rgb = color.slice(1).match(/../g).map(pair => parseInt(pair, 16));
  document.documentElement.style.setProperty('--accent-rgb', rgb.join(','));
  $('accent-colors')?.querySelectorAll('button').forEach(button =>
    button.setAttribute('aria-pressed', String(button.value === color)));
}
function populateSwatches(group, palette) {
  for (const [name, color] of Object.entries(palette)) {
    const button = document.createElement('button');
    button.className = 'color-swatch';
    button.value = color;
    button.title = name;
    button.setAttribute('aria-label', name);
    button.style.backgroundColor = color;
    group.append(button);
  }
}

function updateSettingsAccount() {
  const button = $('settings-anilist');
  if (!button) return;
  $('settings-anilist-user').textContent = !currentUser ? 'Sign in to link AniList' :
    state.anilistToken ? state.anilistUser || 'Connected' : 'Not connected';
  button.textContent = !currentUser ? 'Sign in' : state.anilistToken ? 'Disconnect' : 'Connect';
}

function setSeparateWatched(enabled) {
  state.separateWatched = enabled;
  writeSetting('onepace.separateWatched', enabled ? 'on' : 'off');
}

function syncCaptionSettings() {
  for (const group of document.querySelectorAll('[data-choice]')) {
    const value = $(group.dataset.choice).value;
    for (const button of group.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.value === value));
    }
    if (group.dataset.choice === 'caption-size' && settingsModal.contains(group)) {
      $('custom-size').textContent = group.querySelector('[aria-pressed="true"]') ? '' : value + '%';
    }
  }
  for (const input of settingsModal.querySelectorAll('.caption-settings [data-control]')) {
    const source = $(input.dataset.control);
    if (input.type === 'checkbox') input.checked = source.checked;
    else input.value = source.value;
    if (input.type === 'range') input.nextElementSibling.textContent = source.value + '%';
  }
}

function syncPreferenceControls() {
  $('settings-watched').checked = state.separateWatched;
  for (const control of settingsModal.querySelectorAll('[data-control^="pref-"]')) {
    const prop = control.type === 'checkbox' ? 'checked' : 'value';
    control[prop] = $(control.dataset.control)[prop];
  }
}

function openSettings(event) {
  const source = event?.currentTarget === $('mobile-settings') ? $('mobile-settings') : $('btn-profile') || $('open-settings');
  setProfileMenu(false);
  syncPreferenceControls();
  updateSettingsAccount();
  presentDialog(settingsModal, source);
  syncCaptionSettings();
  $('settings-close').focus({ preventScroll: true });
}

function closeSettings() {
  if (settingsModal.classList.contains('hidden')) return;
  dismissDialog(settingsModal);
  if (document.activeElement === document.body || settingsModal.contains(document.activeElement)) {
    ($('btn-profile') || $('open-settings'))?.focus({ preventScroll: true });
  }
}

function setupSettings() {
  $('settings-close').addEventListener('click', closeSettings);
  $('settings-backdrop').addEventListener('click', closeSettings);
  const accents = $('accent-colors');
  populateSwatches(accents, accentColors);
  applyAccent(readSetting('onepace.accent'));
  accents.addEventListener('click', e => {
    const color = e.target.closest('button')?.value;
    if (!color) return;
    writeSetting('onepace.accent', color);
    applyAccent(color);
  });
  $('settings-watched').addEventListener('change', e => {
    setSeparateWatched(e.target.checked);
    if ($('separate-watched')) renderHome();
  });
  $('settings-anilist').addEventListener('click', () => {
    if (!currentUser) {
      returnToSettings = true;
      closeSettings();
      openAuthModal();
    } else if (state.anilistToken) disconnectAniList();
    else connectAniList();
  });
  updateSettingsAccount();

  // Reuse the player's ranges, select options, persistence and live updates.
  for (const control of settingsModal.querySelectorAll('[data-control]')) {
    const source = $(control.dataset.control);
    if (control.tagName === 'SELECT') control.innerHTML = source.innerHTML;
    if (control.type === 'range') {
      control.min = source.min;
      control.max = source.max;
      control.step = source.step;
    }
    const prop = control.type === 'checkbox' ? 'checked' : 'value';
    const event = ['range', 'color'].includes(control.type) ? 'input' : 'change';
    control.addEventListener(event, () => {
      source[prop] = control[prop];
      source.dispatchEvent(new Event(event));
    });
  }
  populateSwatches(settingsModal.querySelector('[data-choice="caption-color"]'), captionColors);
  // Share preset labels, values and swatches between both editors.
  for (const group of document.querySelectorAll('.caption-editor [data-choice]')) {
    const presets = settingsModal.querySelector(`[data-choice="${group.dataset.choice}"]`);
    group.replaceChildren(...Array.from(presets.children, button => button.cloneNode(true)));
  }
  for (const group of document.querySelectorAll('[data-choice]')) {
    group.addEventListener('click', e => {
      const button = e.target.closest('button');
      if (!button) return;
      const source = $(group.dataset.choice);
      source.value = button.value;
      source.dispatchEvent(new Event('input'));
    });
  }
  $('settings-caption-reset').addEventListener('click', () => $('caption-reset').click());
}
setupSettings();

/* ============ Nav ============ */
$('btn-acknowledgments').addEventListener('click', () => $('acknowledgments-dialog').showModal());

function updateProfileAvatar() {
  const avatar = $('profile-avatar');
  if (!avatar) return;
  avatar.querySelector('img')?.remove();
  if (!state.anilistAvatar) return;
  const image = new Image();
  image.alt = '';
  image.hidden = true;
  image.addEventListener('load', () => { image.hidden = false; });
  image.addEventListener('error', () => image.remove());
  avatar.append(image);
  image.src = state.anilistAvatar;
}

function renderNav() {
  const home = !location.hash || location.hash === '#/';
  if (home) $('mobile-home').setAttribute('aria-current', 'page');
  else $('mobile-home').removeAttribute('aria-current');
  $('mobile-history').hidden = !currentUser;
  document.querySelector('.nav-home').classList.toggle('hidden', home);
  document.querySelector('.brand-home').classList.toggle('back', !home);
  const authDiv = document.getElementById('nav-auth');
  // A token refresh must not close a menu or detach its focused item.
  const account = currentUser?.id || 'guest';
  if (authDiv.dataset.account === account) {
    if (currentUser) authDiv.querySelector('.profile-email').textContent = currentUser.email || '';
    if (state.anilistAvatar && !$('profile-avatar')?.querySelector('img')) updateProfileAvatar();
    updateSettingsAccount();
    renderSyncStatus();
    return;
  }
  authDiv.dataset.account = account;
  if (currentUser) {
    authDiv.innerHTML = `
      <div id="profile-dropdown-wrap">
        <button class="nav-btn" id="btn-profile" aria-label="Profile" aria-expanded="false" aria-controls="profile-menu">
          <span id="profile-avatar" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="currentColor">
              <circle cx="12" cy="9" r="4"/>
              <path d="M3 23a9 9 0 0 1 18 0v1H3z"/>
            </svg>
          </span>
          <span class="nav-detail">Profile</span>
        </button>
        <div class="profile-menu hidden" id="profile-menu">
          <div class="profile-menu-header">
            <span class="profile-email">${esc(currentUser.email)}</span>
            <span>${ONE_PACE_VERSION}</span>
          </div>
          <div class="sync-summary">Continue Watching
            <div class="sync-status" id="profile-sync" role="status"></div>
          </div>
          <button class="profile-menu-item" id="open-history" aria-haspopup="dialog" aria-controls="history-modal">History</button>
          <button class="profile-menu-item" id="open-settings" aria-haspopup="dialog" aria-controls="settings-modal">Settings</button>
          <button class="profile-menu-item" onclick="signOut()">Sign Out</button>
        </div>
      </div>
    `;
    updateProfileAvatar();
    $('open-history').addEventListener('click', openHistory);
    document.getElementById('btn-profile').addEventListener('click', (e) => {
      e.stopPropagation();
      setProfileMenu($('profile-menu').classList.contains('hidden'));
    });
  } else {
    authDiv.replaceChildren($('guest-actions').content.cloneNode(true));
    $('btn-auth-signin').addEventListener('click', () => openAuthModal());
  }
  $('open-settings').addEventListener('click', openSettings);
  updateSettingsAccount();
  renderSyncStatus();
}

function setProfileMenu(open) {
  $('profile-menu')?.classList.toggle('hidden', !open);
  $('btn-profile')?.setAttribute('aria-expanded', String(open));
}
document.addEventListener('click', (e) => {
  const menu = document.getElementById('profile-menu');
  if (menu && !menu.classList.contains('hidden') &&
      (!e.target.closest('#profile-dropdown-wrap') || e.target.closest('.profile-menu-item'))) {
    setProfileMenu(false);
  }
});

/* ============ Router ============ */
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

$('mobile-settings').addEventListener('click', openSettings);
$('mobile-history').addEventListener('click', openHistory);
$('mobile-sync').addEventListener('click', event => openSyncModal(event.currentTarget));
$('mobile-home').addEventListener('click', event => {
  if (app.dataset.route !== '#/' || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if ($('arc-search').value) clearArcSearch(false);
  window.scrollTo({ top: 0, behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
});

// A Home Screen install on iOS has no browser Back button. Reserve only
// the left edge of an arc, leaving the carousel and the player alone.
if (navigator.standalone === true) {
  app.classList.add('ios-standalone');
  let edge;
  function cancelEdgeSwipe() {
    edge?.arrow?.remove();
    edge = null;
  }
  app.addEventListener('pointerdown', event => {
    cancelEdgeSwipe();
    if (event.pointerType !== 'touch' || !event.isPrimary || event.clientX > 24 ||
        app.inert || !event.target.closest('.arc-page') || event.target.closest('button, select, a')) return;
    edge = { id: event.pointerId, x: event.clientX, y: event.clientY, route: location.hash };
  });
  app.addEventListener('pointermove', event => {
    if (!edge || event.pointerId !== edge.id) return;
    const dx = event.clientX - edge.x;
    if (Math.abs(event.clientY - edge.y) > Math.max(10, dx * .65) || dx < -6) return cancelEdgeSwipe();
    if (dx < 10 && !edge.arrow) return;
    if (!edge.arrow) {
      edge.arrow = document.createElement('span');
      edge.arrow.className = 'edge-back';
      edge.arrow.setAttribute('aria-hidden', 'true');
      edge.arrow.style.top = (edge.y - 22) + 'px';
      app.append(edge.arrow);
    }
    edge.arrow.style.transform = `translateX(${Math.max(0, Math.min(56, dx * .7))}px)`;
    edge.arrow.classList.toggle('ready', dx >= 80);
  });
  app.addEventListener('pointerup', event => {
    if (!edge || event.pointerId !== edge.id) return;
    const back = edge.arrow && !app.inert && location.hash === edge.route &&
      event.clientX - edge.x >= 80 && Math.abs(event.clientY - edge.y) < (event.clientX - edge.x) * .65;
    cancelEdgeSwipe();
    if (back) document.querySelector('.brand-home').click();
  });
  app.addEventListener('pointercancel', cancelEdgeSwipe);
  window.addEventListener('blur', cancelEdgeSwipe);
  window.addEventListener('hashchange', cancelEdgeSwipe);
}

// Store state per history entry, including an anchor so a new Continue Watching
// row or a different number of columns doesn't push the current card off screen.
function libraryPosition() {
  const route = location.hash || '#/';
  if (app.dataset.route !== route) return null;
  const top = document.querySelector('.nav').getBoundingClientRect().bottom;
  let first;
  if (window.scrollY > 0) {
    for (const card of app.querySelectorAll('.arc-card, .ep-card')) {
      const rect = card.getBoundingClientRect();
      if (!rect.height || rect.bottom <= top) continue;
      if (rect.top >= window.innerHeight) break;
      // Prefer the row the viewer can read over a sliver of the previous one.
      first ??= card;
      if (rect.top + rect.height / 2 >= top) { first = card; break; }
    }
  }
  return {
    route, y: window.scrollY, left: app.querySelector('.cw-strip')?.scrollLeft || 0,
    query: $('arc-search')?.value, filter: app.querySelector('.filter-btn.active')?.dataset.lang,
    card: first && (first.dataset.ep || first.hash), offset: first && first.getBoundingClientRect().top - top
  };
}

function rememberLibrary() {
  const library = libraryPosition();
  if (library) history.replaceState({ ...history.state, library }, '');
}

function restorePosition(position) {
  const strip = app.querySelector('.cw-strip');
  if (strip) strip.scrollLeft = position?.left || 0;
  let y = position?.y || 0;
  if (position?.card) {
    const card = [...app.querySelectorAll('.arc-card, .ep-card')]
      .find(node => (node.dataset.ep || node.hash) === position.card);
    if (card?.getClientRects().length) {
      y = window.scrollY + card.getBoundingClientRect().top -
          document.querySelector('.nav').getBoundingClientRect().bottom - position.offset;
    }
  }
  if (Math.abs(y - window.scrollY) > 0.5) window.scrollTo(0, Math.max(0, y));
  // A change from two columns to three puts the anchor in a different column.
  // A scroll event caused by restoration must not pick a different card.
  lastPosition = position?.card ? { ...position, y: window.scrollY } : null;
}

// Keep the first visible card in place when the phone rotates. Debounce
// measurements so scrolling a long arc never forces layout on every frame.
let lastPosition, scrollTimer;
let layoutWidth = window.innerWidth;
window.addEventListener('scroll', () => {
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    if (lastPosition?.y === window.scrollY || $('offline-screen') || !overlay.classList.contains('hidden')) return;
    lastPosition = libraryPosition();
  }, 120);
}, { passive: true });
window.addEventListener('resize', () => {
  updateColumns();
  if (layoutWidth === window.innerWidth) return;
  layoutWidth = window.innerWidth;
  if (lastPosition?.card && lastPosition.route === (location.hash || '#/') && !$('offline-screen')) {
    restorePosition(lastPosition);
  }
});

document.addEventListener('click', e => {
  const link = e.target.closest('.arc-card, .brand-home, .nav-home, #mobile-home, .history-entry');
  if (!link || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  if (link.hash === '#/' && history.state?.fromHome) {
    e.preventDefault();
    history.back();
  } else if (link.matches('.arc-card, .history-entry')) {
    e.preventDefault();
    rememberLibrary();
    history.pushState({ fromHome: app.dataset.route === '#/', fromLibrary: link.hash.startsWith('#/watch/') }, '', link.hash);
    router();
  }
});

let routePending = false;
function router() {
  routePending = !navigator.onLine;
  if (routePending) {
    closePlayer(false);
    showOfflineScreen();
    return;
  }
  if (!state.data || !bootReady) return;
  closeHistory();
  closeSettings();
  if (!$('sync-modal').classList.contains('hidden')) closeSyncModal();
  setProfileMenu(false);
  const h = location.hash;
  // Keep old bookmarks usable without leaving a settings route in history.
  if (h === '#/settings') history.replaceState(null, '', '#/');
  const watch = /^#\/watch\/(\d+)\/(ep)?(\d+)\/(Dub|Sub)$/.exec(h);
  if (watch) {
    const [, season, byNumber, number, requestedLang] = watch;
    const lang = catalogAudio(season, number, requestedLang);
    const arc = state.data.arcs.find(a => a.season === Number(season));
    if (arc?.availability === 'checking') {
      prioritizeProbe(arc);
      arc.probe.then(() => { if (location.hash === h) router(); });
      return;
    }
    // Accept unambiguous numeric links in the old gap (Wano 64–71) too.
    const legacy = !byNumber && arc?.episodes.find(ep => ep.id === Number(number) && ep.lang === lang);
    const target = legacy || arc?.episodes.find(ep => ep.ep === Number(number) && ep.lang === lang);
    if (target?.url) {
      const active = state.playlist[state.index];
      if (overlay.classList.contains('hidden') || state.currentArc !== arc || active !== target) {
        closeModal();
        closeSyncModal();
        playEpisode(season, target.ep, lang, true);
      }
      return;
    }
    showToast('This episode is unavailable.');
    history.replaceState(null, '', arc ? '#/arc/' + arc.season : '#/');
    return router();
  } else if (h.startsWith('#/watch')) {
    history.replaceState(null, '', '#/');
  }
  closePlayer(false);
  closeModal();
  lastPosition = null;
  clearTimeout(scrollTimer);
  const position = history.state?.library?.route === (h || '#/') ? history.state.library : null;
  if (h.startsWith('#/arc/')) renderArc(h.split('/')[2], position?.filter);
  else renderHome(position?.query ?? '');
  renderNav();
  restorePosition(position);
  if (h === '#/settings') openSettings();
}
window.addEventListener('hashchange', router);

/* ============ Player controls wiring ============ */
const controls = $('player-controls');
const topbar = document.querySelector('.player-topbar');

// Measure the space above the contained picture.
function layoutPlayerHeader() {
  if (overlay.classList.contains('hidden')) return;
  const height = video.videoWidth ? video.clientWidth * video.videoHeight / video.videoWidth : 0;
  const space = height ? video.offsetTop + Math.max(0, (video.clientHeight - height) / 2) : 0;
  overlay.classList.toggle('roomy-header', space >= 190);
  overlay.style.setProperty('--picture-top', Math.floor(space) + 'px');
  // Account for wrapping, the home indicator, and both control layouts.
  overlay.style.setProperty('--topbar-height', topbar.offsetHeight + 'px');
  overlay.style.setProperty('--controls-height', controls.offsetHeight + 'px');
  if (!episodeMenu.classList.contains('hidden')) {
    const selected = episodeList.querySelector('[aria-expanded="true"]') ||
      episodeList.querySelector('[aria-current]');
    selected?.scrollIntoView({ block: 'nearest' });
  }
}
video.addEventListener('resize', layoutPlayerHeader);
video.addEventListener('loadedmetadata', layoutPlayerHeader);
video.addEventListener('emptied', layoutPlayerHeader);
if (window.ResizeObserver) {
  // Changing the roomy layout resizes the controls we observe. Apply it
  // outside WebKit's current resize pass so rotation can't drop notifications.
  let layoutFrame;
  const observer = new ResizeObserver(() => {
    if (layoutFrame || overlay.classList.contains('hidden')) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = null;
      layoutPlayerHeader();
    });
  });
  for (const element of [video, topbar, controls]) observer.observe(element);
}
else window.addEventListener('resize', layoutPlayerHeader);

let idleTimer = null;
let playerClickTimer = null;
let seeking = false;
let scrubPointer;
const CONTROLS_IDLE_MS = 1800;
let holdSource = null;
let holdTimer;
let boosting = false;
let suppressHoldClick = false;

function startSpeedHold(source) {
  if (holdSource !== null || seeking) return;
  holdSource = source;
  holdTimer = setTimeout(() => {
    if (video.paused) return;
    boosting = true;
    if (source !== 'space') suppressHoldClick = true;
    if (video.playbackRate !== 2) video.playbackRate = 2;
    overlay.classList.add('controls-hidden');
    $('speed-badge').classList.remove('hidden');
  }, 300);
}

function endSpeedHold() {
  clearTimeout(holdTimer);
  holdSource = null;
  if (!boosting) return;
  boosting = false;
  if (video.playbackRate !== selectedSpeed) video.playbackRate = selectedSpeed;
  $('speed-badge').classList.add('hidden');
}

function showControls() {
  if (boosting) return;
  overlay.classList.remove('controls-hidden');
  resetIdleTimer();
}
overlay.addEventListener('focusin', showControls);
function keepControlsVisible() {
  return video.paused || video.ended || seeking || !$('player-error').classList.contains('hidden') ||
    tooltipEl.classList.contains('visible') || !overviewPanel.classList.contains('hidden') ||
    !episodeMenu.classList.contains('hidden') || !settingsMenu.classList.contains('hidden');
}
function resetIdleTimer() {
  clearTimeout(idleTimer);
  if (keepControlsVisible()) return;
  idleTimer = setTimeout(() => {
    if (!keepControlsVisible()) overlay.classList.add('controls-hidden');
  }, CONTROLS_IDLE_MS);
}
let touchStart = null;
let lastTap = null;
let tapTimer;
let lastPointerType;
let seekFeedbackTimer;
function clearSeekFeedback() {
  clearTimeout(seekFeedbackTimer);
  $('seek-feedback').textContent = '';
}
function skipSeconds(seconds, feedback = false) {
  if (!Number.isFinite(video.duration) || !video.duration) return;
  const before = video.currentTime;
  const target = Math.max(0, Math.min(video.duration, before + seconds));
  video.currentTime = target;
  updateProgressUI();
  if (!feedback) return;
  const badge = $('seek-feedback');
  badge.dataset.side = seconds > 0 ? 'right' : 'left';
  const change = Math.round(Math.abs(target - before));
  badge.textContent = change ? (seconds > 0 ? '+' : '−') + change + 's' : fmt(target);
  clearTimeout(seekFeedbackTimer);
  seekFeedbackTimer = setTimeout(clearSeekFeedback, 650);
}
function clearTouchGesture() {
  clearTimeout(tapTimer);
  lastTap = null;
  touchStart = null;
}
function handleTouchTap(event) {
  const rect = video.getBoundingClientRect();
  const side = event.clientX < rect.left + rect.width / 2 ? -1 : 1;
  if (lastTap && lastTap.side === side && event.timeStamp - lastTap.time <= 300 &&
      Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) <= 60) {
    const wasHidden = lastTap.revealed;
    clearTouchGesture();
    skipSeconds(side * 10, true);
    if (wasHidden && !keepControlsVisible()) overlay.classList.add('controls-hidden');
    resetIdleTimer();
    return;
  }
  clearTimeout(tapTimer);
  // Reveal immediately. Only defer a hide while waiting for a possible seek.
  const revealed = overlay.classList.contains('controls-hidden');
  if (revealed) showControls();
  lastTap = { side, time: event.timeStamp, x: event.clientX, y: event.clientY, revealed };
  tapTimer = setTimeout(() => {
    lastTap = null;
    if (!revealed && holdSource === null && !keepControlsVisible()) overlay.classList.add('controls-hidden');
  }, 300);
}

overlay.addEventListener('pointermove', event => {
  if (event.pointerType === 'mouse') showControls();
});
overlay.addEventListener('pointerleave', event => {
  if (event.pointerType === 'mouse') resetIdleTimer();
});
function cancelPlayerGesture() {
  endSpeedHold();
  clearTouchGesture();
  clearTimeout(playerClickTimer);
  if (seeking) cancelScrub();
}
window.addEventListener('blur', cancelPlayerGesture);
window.screen.orientation?.addEventListener('change', cancelPlayerGesture);
overlay.addEventListener('pointerdown', event => {
  if (!event.target.matches('video, .player-clicklayer')) clearTouchGesture();
}, true);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) cancelPlayerGesture();
});
for (const surface of [video, $('player-clicklayer')]) {
  surface.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0 || seeking) return;
    lastPointerType = event.pointerType;
    suppressHoldClick = false;
    // A dismissal tap must not start a hold, pause playback, or count as a seek.
    if (!settingsMenu.classList.contains('hidden') || !overviewPanel.classList.contains('hidden') ||
        !episodeMenu.classList.contains('hidden')) {
      suppressHoldClick = true;
      cancelPlayerGesture();
      closePlayerSettings();
      closeEpisodePicker();
      hideOverview();
      showControls();
      event.preventDefault();
      return;
    }
    if (event.pointerType === 'touch') {
      event.preventDefault();
      clearTimeout(idleTimer);
      touchStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
    }
    surface.setPointerCapture(event.pointerId);
    if (!video.paused) startSpeedHold(event.pointerId);
  });
  surface.addEventListener('pointermove', event => {
    if (!boosting && touchStart?.id === event.pointerId &&
        Math.hypot(event.clientX - touchStart.x, event.clientY - touchStart.y) > 20) {
      cancelPlayerGesture();
      resetIdleTimer();
    }
  });
  surface.addEventListener('pointerup', event => {
    if (event.isPrimary === false) return;
    const tapped = touchStart?.id === event.pointerId && !suppressHoldClick;
    if (holdSource === event.pointerId) endSpeedHold();
    touchStart = null;
    if (tapped) handleTouchTap(event);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    surface.addEventListener(type, event => {
      if (holdSource === event.pointerId || touchStart?.id === event.pointerId) {
        cancelPlayerGesture();
        resetIdleTimer();
      }
    });
  }
  surface.addEventListener('contextmenu', (event) => {
    if (holdSource !== null || suppressHoldClick) event.preventDefault();
  });
  surface.addEventListener('click', (event) => {
    if (lastPointerType === 'touch' || event.pointerType === 'touch' || event.sourceCapabilities?.firesTouchEvents) return;
    if (suppressHoldClick) {
      suppressHoldClick = false;
      return;
    }
    if (seeking) return;
    if (event.detail === 0) {
      togglePlay();
      return;
    }
    clearTimeout(playerClickTimer);
    if (event.detail === 1) playerClickTimer = setTimeout(togglePlay, 300);
  });
  surface.addEventListener('dblclick', (event) => {
    if (lastPointerType === 'touch' || event.pointerType === 'touch' || event.sourceCapabilities?.firesTouchEvents) return;
    event.preventDefault();
    clearTimeout(playerClickTimer);
    if (!seeking) $('btn-full').click();
  });
}

$('player-back').addEventListener('click', () => closePlayer());
$('btn-play').addEventListener('click', togglePlay);
$('btn-prev').addEventListener('click', () => playIndex(state.index - 1));
$('btn-next').addEventListener('click', () => playIndex(state.index + 1, { advance: true }));
$('btn-back10').addEventListener('click', () => skipSeconds(-10));
$('btn-fwd10').addEventListener('click', () => skipSeconds(10));
$('btn-skip-intro').addEventListener('click', () => {
  const skipTarget = updateSkipButton();
  if (skipTarget === null) return;
  video.currentTime = skipTarget;
  updateSkipButton();
});
let lastAudibleVolume = 1;
let observedVolume = video.volume;
function applySavedVolume() {
  const saved = Number(readSetting(VOL_KEY) ?? 1);
  // iOS may ignore the volume setter. A later mute event must not replace
  // the desktop's saved volume with the device's read-only value.
  try { video.volume = saved >= 0 && saved <= 1 ? saved : 1; } catch {}
  observedVolume = video.volume;
  video.muted = readSetting('onepace.muted') === 'on';
  syncVolumeUI();
}
$('btn-volume').addEventListener('click', () => {
  if (!video.volume) {
    video.volume = lastAudibleVolume;
    video.muted = false;
  } else video.muted = !video.muted;
  syncVolumeUI();
});
$('volume').addEventListener('input', () => {
  video.volume = Number($('volume').value);
  video.muted = video.volume === 0;
  syncVolumeUI();
});
video.addEventListener('volumechange', () => {
  syncVolumeUI();
  if (video.volume !== observedVolume) {
    observedVolume = video.volume;
    writeSetting(VOL_KEY, String(video.volume));
  }
  if (video.muted !== (readSetting('onepace.muted') === 'on')) writeSetting('onepace.muted', video.muted ? 'on' : 'off');
});
$('btn-full').addEventListener('click', async () => {
  const attempt = mediaAttempt;
  if (!attempt) return;
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    try {
      if (document.exitFullscreen) await document.exitFullscreen();
      else document.webkitExitFullscreen();
    } catch { showToast('Couldn’t exit fullscreen. Use the browser’s fullscreen control.'); }
    return;
  }
  // Preserve the custom controls where element fullscreen works. On iPhone
  // the methods can exist even though only native video fullscreen is enabled.
  const request = document.fullscreenEnabled !== false && overlay.requestFullscreen ||
    document.webkitFullscreenEnabled !== false && overlay.webkitRequestFullscreen;
  if (request) {
    try { await request.call(overlay); return; } catch { /* Fall through to native video. */ }
  }
  if (attempt !== mediaAttempt || document.fullscreenElement || document.webkitFullscreenElement) return;
  if (video.webkitEnterFullscreen) {
    try { video.webkitEnterFullscreen(); return; } catch { /* Show a useful fallback below. */ }
  }
  showToast(video.readyState < 1 ? 'Try fullscreen once the video loads.' : 'Fullscreen is unavailable. Try rotating your device.');
});
// Both single-audio files use the original episode's watch history, previews
// and timeline. Only the playback URL and caption track change.
const audioSelector = $('audio-track');
function setAudioURL(url, episode, lang) {
  const path = new URL(episode.sourceUrl, document.baseURI).pathname;
  url.pathname = lang === 'Sub' ? '/japanese' + path : path;
}

function selectAudio(lang) {
  const attempt = mediaAttempt;
  if (!attempt?.episode.dualAudio || attempt.audio === lang) return;
  const url = new URL(attempt.url);
  setAudioURL(url, attempt.episode, lang);
  // Byte offsets are specific to each MP4. Never reuse the other file's ranges.
  clearVideoBuffer();
  const play = attempt.resumeAudio ?? attempt.playRequested;
  state.startAt = retryPosition();
  previousIntroTime = state.startAt;
  if (replay) replay.position = null;
  mediaAttempt = { ...attempt, url: url.href, resumeAudio: play, audio: lang, needsConnection: false, recovered: false };
  audioSelector.value = lang;
  clearCaptions();
  loadPlayerSource(play);
}

audioSelector.addEventListener('change', () => {
  preferAudio(audioSelector.value);
  selectAudio(audioSelector.value);
});

$('player-subs').addEventListener('click', () => {
  const ep = state.playlist[state.index];
  const sibling = state.currentArc.episodes.find(e => e.url && e.ep === ep.ep && e.lang !== ep.lang);
  if (sibling) {
    preferAudio(sibling.lang);
    playEpisode(state.currentArc.season, sibling.ep, sibling.lang, true);
  }
});

/* Episode picker */
const episodePicker = $('episode-picker');
const episodeToggle = $('player-episodes');
const episodeMenu = $('episode-menu');
const episodeList = $('episode-list');
const episodePreview = $('episode-preview');

function hideEpisodePreview() {
  episodeList.querySelector('[aria-expanded="true"]')?.setAttribute('aria-expanded', 'false');
  episodePreview.classList.add('hidden');
}

function showEpisodePreview(button, ep, scrollToRow) {
  hideEpisodePreview();
  button.setAttribute('aria-expanded', 'true');
  episodePreview.innerHTML = `
    <strong>${ep.ep} · ${esc(ep.title)}</strong>
    <small>${episodeMetadata(ep)}</small>
    <p>${esc(ep.description) || 'No synopsis available for this episode.'}</p>
    ${ep.anime ? `<small>Anime episodes: ${esc(ep.anime)}</small>` : ''}
    ${ep.manga ? `<small>Manga chapters: ${esc(ep.manga)}</small>` : ''}`;
  episodePreview.classList.remove('hidden');
  episodePreview.scrollTop = 0;
  if (scrollToRow) button.scrollIntoView({ block: 'nearest' });
}

function leaveEpisodePreview(event) {
  if (event.pointerType === 'mouse' && !episodePreview.contains(event.relatedTarget)) hideEpisodePreview();
}
episodePreview.addEventListener('pointerleave', leaveEpisodePreview);

function closeEpisodePicker() {
  if (episodeMenu.classList.contains('hidden')) return;
  releaseDismissal(episodeMenu);
  hideEpisodePreview();
  episodeMenu.classList.add('hidden');
  episodeToggle.setAttribute('aria-expanded', 'false');
  resetIdleTimer();
}

episodeToggle.addEventListener('click', event => {
  hideOverview();
  closePlayerSettings();
  cancelAutoplay();
  if (!episodeMenu.classList.contains('hidden')) return closeEpisodePicker();
  clearTouchGesture();
  clearTimeout(playerClickTimer);
  $('episode-arc').textContent = state.currentArc.name;
  const watched = watchedEpisodes();
  const map = getCW();
  const infoIcon = $('player-overview').querySelector('svg').outerHTML;
  episodeList.innerHTML = state.playlist.map((ep, index) => `
    <li>
      <button type="button" class="episode-play" ${index === state.index ? 'aria-current="true"' : ''}>
        <span>${ep.ep}</span><span>${esc(ep.title)}
          <span class="episode-status">${watchLabel(state.currentArc.season, ep, watched, map)}</span>
        </span>
        ${episodeRuntime(ep)}
      </button>
      <button type="button" class="episode-details" aria-label="Episode ${ep.ep} details"
              aria-controls="episode-preview" aria-expanded="false">${infoIcon}</button>
    </li>`).join('');
  episodeList.querySelectorAll('li').forEach((row, index) => {
    const info = row.querySelector('.episode-details');
    const preview = (scrollToRow = true) => showEpisodePreview(info, state.playlist[index], scrollToRow);
    info.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse') preview(false); });
    info.addEventListener('pointerleave', leaveEpisodePreview);
    info.addEventListener('focus', () => { if (info.matches(':focus-visible')) preview(); });
    info.addEventListener('blur', () => {
      // Touch activates the new row before the browser blurs the previous one.
      if (info.getAttribute('aria-expanded') === 'true') hideEpisodePreview();
    });
    bindInfoTap(info, () => {
      if (info.getAttribute('aria-expanded') === 'true') hideEpisodePreview();
      else preview();
    });
    row.querySelector('.episode-play').addEventListener('click', () => {
      closeEpisodePicker();
      if (index === state.index && !video.ended) return;
      const ep = state.playlist[index];
      if (resumePoint(getCW(), state.currentArc.season, ep)) showPlayerInfo(ep.ep, ep.lang);
      else playIndex(index);
    });
  });
  episodeMenu.classList.remove('hidden');
  watchDismissal(episodeMenu, closeEpisodePicker);
  episodeToggle.setAttribute('aria-expanded', 'true');
  showControls();
  const current = episodeList.querySelector('[aria-current]');
  current.scrollIntoView({ block: 'center' });
  if (event.detail === 0) current.focus({ preventScroll: true });
});
for (const type of ['click', 'focusin']) {
  document.addEventListener(type, event => {
    if (!episodePicker.contains(event.target)) closeEpisodePicker();
  });
}

/* Episode overview in player */
const playerInfo = $('player-info');
let piWasPlaying = false;
function setPlayerInfoVisible(visible) {
  playerInfo.classList.toggle('showing', visible);
  playerInfo.inert = !visible;
  controls.inert = visible;
  topbar.inert = visible;
  if (visible) {
    playerInfo.querySelector('.modal-card').scrollTop = 0;
    watchDismissal(playerInfo, hidePlayerInfo);
    $('pi-close').focus({ preventScroll: true });
  } else releaseDismissal(playerInfo);
}
function showPlayerInfo(ep, lang) {
  cancelAutoplay();
  closeEpisodePicker();
  const arc = state.currentArc;
  const e = arc.episodes.find(x => x.ep === Number(ep) && x.lang === lang);
  if (!e) return;
  if (!playerInfo.classList.contains('showing')) piWasPlaying = !video.paused;
  closePlayerSettings();
  video.pause();
  renderPlayerInfo($('pi-body'), e);
  setPlayerInfoVisible(true);
}
function renderPlayerInfo(body, e) {
  const arc = state.currentArc;
  const { ep, lang } = e;
  const sibling = arc.episodes.find(x => x.ep === ep && x.lang !== lang);
  const langBtns = sibling ? `
    <button class="btn ${lang === 'Dub' ? 'btn-primary' : 'btn-secondary'}" onclick="switchPlayerInfo(${ep},'Dub')">Dub</button>
    <button class="btn ${lang === 'Sub' ? 'btn-primary' : 'btn-secondary'}" onclick="switchPlayerInfo(${ep},'Sub')">Sub</button>` :
    languageTags(e);
  body.innerHTML = `${episodeDetails(arc, e)}
    <div class="ep-modal-actions">
      ${episodeActions(e, 'piPlay')}
      ${langBtns}
    </div>
  `;
  body.scrollTop = 0;
}
window.switchPlayerInfo = function (ep, lang) {
  const episode = state.currentArc.episodes.find(e => e.ep === ep && e.lang === lang);
  if (episode) renderPlayerInfo(overviewPanel.classList.contains('hidden') ? $('pi-body') : $('overview-body'), episode);
};
function hidePlayerInfo() {
  setPlayerInfoVisible(false);
  $('player-overview').focus();
  if (piWasPlaying && !video.ended) startPlayback();
}
window.piPlay = function (ep, lang, resume = true) {
  hideOverview();
  const active = state.playlist[state.index];
  if (resume && ep === active.ep && lang === active.lang) {
    setPlayerInfoVisible(false);
    $('player-overview').focus();
    startPlayback();
    return;
  }
  if (active.lang !== lang && state.currentArc.episodes.some(e => e.ep === ep && e.lang !== lang && e.url)) {
    preferAudio(lang);
  }
  playEpisode(state.currentArc.season, ep, lang, resume);
};
$('pi-close').addEventListener('click', hidePlayerInfo);
playerInfo.addEventListener('click', (e) => { if (e.target === playerInfo) hidePlayerInfo(); });
// Preview the current episode without interrupting playback or autoplay.
const overviewWrap = $('overview-wrap');
const overviewButton = $('player-overview');
const overviewPanel = $('overview-panel');
let overviewHover = false;
function showOverview(hover = false) {
  const episode = state.playlist[state.index];
  if (!episode || !overviewPanel.classList.contains('hidden') || playerInfo.classList.contains('showing')) return;
  if (hover && (!settingsMenu.classList.contains('hidden') || !episodeMenu.classList.contains('hidden'))) return;
  closePlayerSettings();
  closeEpisodePicker();
  clearTouchGesture();
  clearTimeout(playerClickTimer);
  overviewHover = hover;
  renderPlayerInfo($('overview-body'), episode);
  overviewPanel.classList.remove('hidden');
  if (!hover) watchDismissal(overviewPanel, hideOverview);
  overviewButton.setAttribute('aria-expanded', 'true');
  showControls();
}
function hideOverview() {
  if (overviewPanel.classList.contains('hidden')) return;
  releaseDismissal(overviewPanel);
  overviewHover = false;
  overviewPanel.classList.add('hidden');
  overviewButton.setAttribute('aria-expanded', 'false');
  resetIdleTimer();
}
function toggleOverview() {
  if (overviewPanel.classList.contains('hidden')) showOverview();
  else hideOverview();
}
overviewButton.addEventListener('pointerenter', event => {
  if (event.pointerType === 'mouse') showOverview(true);
});
overviewWrap.addEventListener('pointerleave', event => {
  if (overviewHover && event.pointerType === 'mouse') hideOverview();
});
// iOS sends touch pointer events followed by a click marked "mouse".
// Use the actual press for taps and leave mouse previews hover-only.
function bindInfoTap(button, activate) {
  let press, handled = false;
  button.addEventListener('pointerdown', event => {
    if (event.isPrimary === false) return;
    handled = false;
    if (event.pointerType === 'mouse') {
      press = null;
      return;
    }
    clearTimeout(idleTimer);
    press = { id: event.pointerId, x: event.clientX, y: event.clientY };
  });
  button.addEventListener('pointercancel', () => {
    press = null;
    resetIdleTimer();
  });
  button.addEventListener('pointerup', event => {
    if (!press || event.pointerId !== press.id) return;
    const distance = Math.hypot(event.clientX - press.x, event.clientY - press.y);
    press = null;
    handled = true;
    if (distance <= 16) activate();
    else resetIdleTimer();
  });
  button.addEventListener('click', event => {
    if (handled && (event.detail !== 0 || event.pointerType === 'touch' || event.pointerType === 'pen')) return;
    if (event.detail === 0 || event.pointerType !== 'mouse' || window.matchMedia?.('(hover: none)').matches) activate();
  });
}
bindInfoTap(overviewButton, toggleOverview);
for (const type of ['pointerdown', 'focusin']) {
  document.addEventListener(type, event => {
    if (!overviewWrap.contains(event.target)) hideOverview();
  });
}

// Keep one projector for the player. Repaint paused video on resize, seek or settings changes.
const ambientToggle = $('pref-ambilight');
const ambientRanges = [$('ambilight-blur'), $('ambilight-spread')];
let ambientProjector, ambientFrame, ambientTimer;
let ambientSample, lastAmbientTime = -Infinity, lastAmbientDraw = -Infinity, reducedUntil = 0;
function cancelAmbientFrame() {
  if (ambientFrame != null) video.cancelVideoFrameCallback(ambientFrame);
  ambientFrame = null;
  clearTimeout(ambientTimer);
}

function stopAmbilight() {
  cancelAmbientFrame();
  ambientSample = null;
  reducedUntil = 0;
  lastAmbientTime = -Infinity;
  overlay.classList.remove('ambient');
  ambientProjector?.release();
}

function scheduleAmbilight() {
  if (video.paused || video.ended) return;
  if (video.requestVideoFrameCallback && video.cancelVideoFrameCallback) {
    ambientFrame = video.requestVideoFrameCallback(ambientTick);
  } else {
    ambientTimer = setTimeout(ambientTick, 1000 / 30);
  }
}

function ambientTick(now = performance.now(), frame) {
  ambientFrame = null;
  // Check decoder health once a second. Back off the glow temporarily when
  // the browser is dropping more than 5% of the actual video frames.
  if (video.getVideoPlaybackQuality && (!ambientSample || now - ambientSample.time >= 1000)) {
    const { totalVideoFrames: total, droppedVideoFrames: dropped } = video.getVideoPlaybackQuality();
    if (ambientSample) {
      const missed = dropped - ambientSample.dropped;
      if (missed >= 2 && missed * 20 > total - ambientSample.total) reducedUntil = now + 5000;
    }
    ambientSample = { time: now, total, dropped };
  }
  // Timer-only browsers can wake up repeatedly on a stalled frame.
  if ((!frame && video.currentTime === lastAmbientTime) ||
      (now < reducedUntil && now - lastAmbientDraw < 1000 / 15)) {
    return scheduleAmbilight();
  }
  drawAmbilight();
}

function drawAmbilight() {
  cancelAmbientFrame();
  if (!preferences.ambilight || document.hidden || overlay.classList.contains('hidden') ||
      inPiP() || video.error || video.readyState < 2 || video.webkitDisplayingFullscreen) {
    return stopAmbilight();
  }
  try {
    ambientProjector ??= new AmbientProjector($('ambilight'));
    const visible = ambientProjector.draw(video, ambientRanges[0].valueAsNumber, ambientRanges[1].valueAsNumber);
    if (!visible) return stopAmbilight();
    overlay.classList.toggle('ambient', true);
    lastAmbientTime = video.currentTime;
    lastAmbientDraw = performance.now();
    scheduleAmbilight();
  } catch (error) {
    console.warn('Ambient lighting unavailable', error);
    stopAmbilight();
  }
}
for (const event of ['loadeddata', 'playing', 'pause', 'seeked', 'resize', 'webkitbeginfullscreen', 'webkitendfullscreen']) {
  video.addEventListener(event, drawAmbilight);
}
video.addEventListener('emptied', stopAmbilight);
video.addEventListener('error', stopAmbilight);
document.addEventListener('visibilitychange', drawAmbilight);
if (window.ResizeObserver) new ResizeObserver(drawAmbilight).observe(video);
else window.addEventListener('resize', drawAmbilight);

function syncAmbilight() {
  ambientToggle.checked = preferences.ambilight;
  settingsModal.querySelector('[data-control="pref-ambilight"]').checked = preferences.ambilight;
  for (const group of document.querySelectorAll('.ambient-adjustments')) {
    group.hidden = !preferences.ambilight;
  }
  for (const input of ambientRanges) {
    const mirror = settingsModal.querySelector(`[data-control="${input.id}"]`);
    mirror.value = input.value;
    for (const slider of [input, mirror]) {
      slider.nextElementSibling.textContent = slider.value + '%';
      slider.setAttribute('aria-valuetext', slider.value + '%');
    }
  }
  drawAmbilight();
}

for (const input of ambientRanges) {
  const key = 'onepace.' + input.id;
  const saved = readSetting(key);
  if (saved && Number(saved) >= Number(input.min) && Number(saved) <= Number(input.max)) {
    input.value = saved;
  }
  input.addEventListener('input', () => {
    writeSetting(key, input.value);
    syncAmbilight();
  });
}
for (const reset of document.querySelectorAll('.ambient-reset')) {
  reset.addEventListener('click', () => {
    for (const input of ambientRanges) {
      input.value = input.defaultValue;
      writeSetting('onepace.' + input.id, null);
    }
    syncAmbilight();
  });
}
ambientToggle.addEventListener('change', () => {
  preferences.ambilight = ambientToggle.checked;
  writeSetting('onepace.ambilight', preferences.ambilight ? 'on' : 'off');
  syncAmbilight();
});
syncAmbilight();

/* Picture in Picture */
$('btn-pip').addEventListener('click', togglePiP);
function inPiP() {
  return document.pictureInPictureElement === video || video.webkitPresentationMode === 'picture-in-picture';
}

async function exitPiP() {
  if (document.pictureInPictureElement === video && document.exitPictureInPicture) return document.exitPictureInPicture();
  video.webkitSetPresentationMode('inline');
}

// iPadOS can report a desktop Mac user agent. Use the native presentation
// setter on the original tap, before an asynchronous request can consume it.
const mobileWebKit = navigator.standalone === true || /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let pipCheck, failedNativeAttempt;
function updatePiP() {
  if (inPiP()) {
    clearTimeout(pipCheck);
    failedNativeAttempt = null;
  }
  $('btn-pip').setAttribute('aria-pressed', String(inPiP()));
  drawAmbilight();
}

function watchPiPRequest(attempt, native = false) {
  clearTimeout(pipCheck);
  if (!inPiP()) pipCheck = setTimeout(() => {
    if (attempt !== mediaAttempt || inPiP()) return;
    if (native) failedNativeAttempt = attempt;
    offerNativePiP(attempt, native && video.requestPictureInPicture && document.pictureInPictureEnabled !== false);
  }, 2000);
}

function enterWebKitPiP(attempt) {
  if (!video.webkitSetPresentationMode ||
      (video.webkitSupportsPresentationMode && !video.webkitSupportsPresentationMode('picture-in-picture'))) return false;
  video.webkitSetPresentationMode('picture-in-picture');
  watchPiPRequest(attempt, true);
  return true;
}

function offerNativePiP(attempt, retryStandard = false) {
  if (attempt !== mediaAttempt || overlay.classList.contains('hidden') || inPiP()) return;
  const hint = retryStandard ? 'Tap PiP again to retry.' : 'Picture in Picture did not start.';
  if (!video.webkitEnterFullscreen) return showToast(hint);
  const toast = showToast(hint + ' You can also try PiP in the native player. ');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-secondary';
  button.style.pointerEvents = 'auto';
  button.textContent = 'Open player';
  button.onclick = () => {
    toast.remove();
    if (attempt !== mediaAttempt || overlay.classList.contains('hidden') || inPiP()) return;
    try { video.webkitEnterFullscreen(); }
    catch { showToast('Native playback is unavailable.'); }
  };
  toast.appendChild(button);
}

async function togglePiP() {
  const attempt = mediaAttempt;
  try {
    if (inPiP()) return await exitPiP();
    if (!video.readyState) return showToast('Wait for the video to load before starting Picture in Picture.');
    const standard = video.requestPictureInPicture && document.pictureInPictureEnabled !== false;
    const nativeFirst = mobileWebKit && (!standard || failedNativeAttempt !== attempt);
    let failure;
    if (mobileWebKit && video.paused && !video.ended && (standard || video.webkitSetPresentationMode)) {
      startPlayback();
    }
    if (nativeFirst) {
      try {
        if (enterWebKitPiP(attempt)) return;
      } catch (err) {
        if (err.name === 'SecurityError') throw err;
        failure = err;
      }
    }
    if (standard) {
      try {
        const request = video.requestPictureInPicture();
        watchPiPRequest(attempt);
        await request;
        return;
      } catch (err) {
        if (attempt !== mediaAttempt) return;
        clearTimeout(pipCheck);
        if (err.name === 'SecurityError') throw err;
        failure = err;
      }
    }
    if (attempt !== mediaAttempt || overlay.classList.contains('hidden') || inPiP()) return;
    if (!nativeFirst && failedNativeAttempt !== attempt) {
      try {
        if (enterWebKitPiP(attempt)) return;
      } catch (err) { failure = err; }
    }
    if (video.webkitEnterFullscreen && failure?.name !== 'SecurityError') return offerNativePiP(attempt);
    if (failure) throw failure;
    showToast('Picture in Picture is disabled or unsupported in this browser.');
  } catch (err) {
    const reasons = {
      NotAllowedError: 'Tap the Picture in Picture button while the video is playing.',
      InvalidStateError: 'Start the video before switching to Picture in Picture.',
      SecurityError: 'Browser permissions blocked Picture in Picture.',
      NotSupportedError: 'Picture in Picture is unavailable on this device.'
    };
    showToast(reasons[err.name] || 'Picture in Picture failed (' + err.name + ').');
  }
}
for (const event of ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged']) {
  video.addEventListener(event, updatePiP);
}
updatePiP();

// Keep native WebVTT tracks for fullscreen and accessibility. Set explicit
// cue values since browser cue renderers need not inherit CSS variables.
const captionStyle = document.createElement('style');
document.head.append(captionStyle);
const captionInputs = document.querySelectorAll('[data-panel="captions"] input');
let captionTrack;
const captionText = $('player-captions').firstElementChild;

function renderActiveCaptions() {
  const track = captionTrack?.track;
  const cues = track?.mode === 'hidden' && track.activeCues;
  captionText.textContent = cues ? Array.from(cues, cue =>
    cue.getCueAsHTML?.().textContent ?? cue.text).join('\n') : '';
}

function updateCaptionMode(event) {
  const track = captionTrack?.track;
  if (!track) return;
  // Native presentation surfaces cannot display the player's HTML overlay.
  const native = inPiP() || event?.type === 'webkitbeginfullscreen' ||
    video.webkitPresentationMode === 'fullscreen' || video.webkitDisplayingFullscreen ||
    document.fullscreenElement === video || document.webkitFullscreenElement === video;
  track.mode = native || !('activeCues' in track) ? 'showing' : 'hidden';
  renderActiveCaptions();
}
for (const event of ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged',
  'webkitbeginfullscreen', 'webkitendfullscreen']) {
  video.addEventListener(event, updateCaptionMode);
}
document.addEventListener('fullscreenchange', updateCaptionMode);
document.addEventListener('webkitfullscreenchange', updateCaptionMode);

// Normal size corresponds to the original 80% font size.
function captionScale(value) {
  return value * 4 / 5;
}
// The default 10% matches the previous 14% inset. Keep 0% and 20%+ unchanged.
function captionInset(height) {
  if (height <= 10) return height * 76 / 100;
  if (height < 20) return (760 + (height - 10) * 84) / 100;
  return captionScale(height);
}
function positionCaptionCues() {
  const cues = captionTrack?.track?.cues;
  if (!cues) return;
  const top = $('caption-alignment').value === 'top';
  const inset = captionInset($('caption-height').valueAsNumber);
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    cue.snapToLines = false;
    cue.lineAlign = top ? 'start' : 'end';
    cue.line = top ? inset : 100 - inset;
  }
}

function applyCaptionStyle() {
  const color = $('caption-color').value;
  const size = $('caption-size').valueAsNumber;
  const scale = captionScale(size) / 100;
  const outline = $('caption-outline').value === '100';
  const edge = $('caption-alignment').value === 'top' ? 'top' : 'bottom';
  const opacity = $('caption-opacity').valueAsNumber;
  const height = $('caption-height').valueAsNumber;
  $('caption-frame').dataset.edge = edge;
  $('caption-frame').style.setProperty('--caption-inset', captionInset(height) + '%');
  // A real stroke follows the glyphs at any preview scale. Native WebVTT
  // cues support text-shadow, so build contrast there with zero offset.
  const stroke = outline ? 0.12 : 0;
  const shadow = outline ? Array(5).fill(`0 0 ${stroke}em black`).join(', ') : 'none';
  const shared = `color: ${color}; background-color: rgba(0,0,0,${opacity / 100});`;
  const fontSize = `calc(max(17.5px, min(5dvh, 2.8125vw)) * ${scale})`;
  captionStyle.textContent = `
    #video::cue { ${shared} text-shadow: ${shadow}; font-size: ${fontSize}; }
    #player-captions { ${edge}: ${captionInset(height)}%; font-size: ${fontSize}; }
    #player-captions span { ${shared} -webkit-text-stroke: ${stroke}em black; }
    .caption-sample span {
      ${shared} ${edge}: ${captionInset(height)}%; font-size: ${16 * scale}px;
      -webkit-text-stroke: ${stroke}em black; paint-order: stroke fill;
    }
    @supports (font-size: 1cqw) {
      .caption-sample span { font-size: ${5.4 * scale}cqw; }
    }`;
  $('caption-size-value').textContent = size + '%';
  $('caption-opacity-value').textContent = opacity + '%';
  $('caption-height-value').textContent = height + '%';
  syncCaptionSettings();
}
for (const input of captionInputs) {
  const key = 'onepace.' + input.id;
  const saved = readSetting(key);
  if (input.id === 'caption-outline') {
    // Older versions stored a stroke strength between 0 and 3.
    input.value = Number(saved) > 0 ? '100' : '0';
  } else if (input.id === 'caption-alignment') {
    input.value = saved === 'top' ? 'top' : 'bottom';
  } else if (input.type === 'color' ? /^#[a-f0-9]{6}$/i.test(saved) :
      saved && Number(saved) >= Number(input.min) && Number(saved) <= Number(input.max)) {
    input.value = saved;
  }
  input.addEventListener('input', () => {
    writeSetting(key, input.value);
    applyCaptionStyle();
    if (input.id === 'caption-height' || input.id === 'caption-alignment') positionCaptionCues();
  });
}
$('caption-reset').addEventListener('click', () => {
  for (const input of captionInputs) {
    input.value = input.dataset.default ?? input.defaultValue;
    writeSetting('onepace.' + input.id, null);
  }
  applyCaptionStyle();
  positionCaptionCues();
});
applyCaptionStyle();

// The subtitle generator mirrors dub MP4 paths under /subtitles/.
const captionToggle = $('english-captions');
captionToggle.checked = readSetting('onepace.captions') === 'on';
function clearCaptions() {
  captionText.textContent = '';
  if (captionTrack) {
    if (captionTrack.track) captionTrack.track.mode = 'disabled';
    if (captionTrack.src.startsWith('blob:')) URL.revokeObjectURL(captionTrack.src);
    captionTrack.remove();
    captionTrack = null;
  }
  $('caption-status').textContent = 'Auto-generated';
}

function loadCaptions() {
  const episode = state.playlist[state.index];
  const dub = episode?.lang === 'Dub' && !episode.embeddedCaptions;
  $('embedded-captions').classList.toggle('hidden', !episode?.embeddedCaptions);
  $('caption-options').classList.toggle('hidden', !dub);
  const translated = episode?.dualAudio && mediaAttempt.audio === 'Sub';
  const source = translated ? 'English translation (MKV)' : 'Auto-generated';
  $('caption-status').textContent = source;
  if (!dub || !captionToggle.checked || !video.src) return;
  const url = new URL(episode.sourceUrl, document.baseURI);
  const track = document.createElement('track');
  captionTrack = track;
  track.kind = 'subtitles';
  track.srclang = 'en';
  track.label = translated ? source : 'English (auto-generated)';
  track.default = true;
  $('caption-status').textContent = 'Loading…';
  track.addEventListener('load', () => {
    if (track !== captionTrack) return;
    delete track.dataset.failed;
    positionCaptionCues();
    updateCaptionMode();
    $('caption-status').textContent = source;
  });
  function captionFailed() {
    if (track !== captionTrack) return;
    track.dataset.failed = 'true';
    $('caption-status').textContent = navigator.onLine ? 'Unavailable for this episode' : 'Offline · Waiting to retry';
  }
  track.addEventListener('error', captionFailed);
  const subtitleUrl = new URL('/subtitles' + url.pathname.replace(/\.mp4$/i, translated ? '.ja.en.vtt' : '.en.vtt'), url).href;
  if (video.hasAttribute('crossorigin')) {
    track.src = subtitleUrl;
  } else {
    // Direct media playback requires a same-origin subtitle track.
    fetch(subtitleUrl).then(async response => {
      if (!response.ok) throw new Error('Subtitle request failed');
      const text = await response.text();
      if (track === captionTrack) track.src = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }));
    }).catch(captionFailed);
  }
  track.addEventListener('cuechange', renderActiveCaptions);
  video.append(track);
  updateCaptionMode();
}

captionToggle.addEventListener('change', () => {
  writeSetting('onepace.captions', captionToggle.checked ? 'on' : 'off');
  if (overlay.classList.contains('hidden')) return;
  clearCaptions();
  loadCaptions();
});

// Keep the forward ranges in this player only. The service worker can serve
// them to native video seeks without replacing the source or resetting playback.
// Access itself can be denied in storage-restricted browser contexts.
let playerWorkers;
try { playerWorkers = navigator.serviceWorker; } catch { /* Streaming still works. */ }
const bufferButton = $('buffer-video');
let videoBuffer = null;

// Share startup registration with an early Buffer Video click. A failed
// registration can be retried on demand without reloading the player.
let workerRegistration;
function registerPlayerWorker() {
  if (!workerRegistration) {
    workerRegistration = Promise.resolve().then(() =>
      playerWorkers.register('sw.js', { updateViaCache: 'none' }))
      .catch(error => {
        console.warn('Service worker registration failed', error);
        return null;
      })
      .finally(() => { workerRegistration = null; });
  }
  return workerRegistration;
}

// An active registration alone cannot serve this tab's video requests.
// Wait for control, bounded in case installation is blocked or never finishes.
function connectBufferWorker(signal) {
  const workers = playerWorkers;
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timeout);
      workers.removeEventListener('controllerchange', onControl);
      signal.removeEventListener('abort', finish);
      resolve(Boolean(workers.controller));
    }
    function onControl() {
      if (workers.controller) finish();
    }
    const timeout = setTimeout(finish, 10000);
    workers.addEventListener('controllerchange', onControl);
    signal.addEventListener('abort', finish);
    registerPlayerWorker().then(registration => {
      if (!registration || workers.controller || signal.aborted) return finish();
      // Activation claims new pages. An already-active worker can also
      // have an uncontrolled tab, for example after a forced refresh.
      registration.active?.postMessage({ type: 'claim-player' });
    }).catch(finish);
  });
}

// Ordinary playback should use the browser's native HTTP range handling.
function syncBufferRouting() {
  try {
    playerWorkers?.controller?.postMessage({
      type: 'video-buffering', enabled: Boolean(videoBuffer)
    });
  } catch { /* A replacing worker will receive the mode on controllerchange. */ }
}
playerWorkers?.addEventListener('controllerchange', syncBufferRouting);

function clearVideoBuffer() {
  if (videoBuffer) {
    videoBuffer.controller.abort();
    videoBuffer = null;
    syncBufferRouting();
  }
  bufferButton.disabled = false;
  $('buffer-label').textContent = 'Buffer Video';
  setBufferProgress(null);
  $('buffer-ahead').style.width = '0%';
}

// Respond with a contiguous slice only. Never fill gaps with unrelated bytes
// or claim that an unbuffered part of an episode is available offline.
function bufferedVideoRange(buffer, { start, end, full }) {
  const { size, prefix, index, next } = buffer;
  if (!size) return null;
  if (start == null) { // suffix range, e.g. bytes=-65536
    start = Math.max(0, size - end);
    end = null;
  }
  const stop = end == null ? size : Math.min(end + 1, size);
  if (start >= stop) return null;
  const slice = (blob, offset) => ({
    data: blob.slice(start - offset, stop - offset, 'video/mp4'), start, size
  });
  if (full && !(buffer.start === 0 && next === size)) return null;
  if (start < prefix?.size) return slice(prefix, 0);
  if (start >= buffer.start && start < next) {
    buffer.tail ??= new Blob(buffer.parts, { type: 'video/mp4' });
    return slice(buffer.tail, buffer.start);
  }
  if (index && start >= buffer.end) return slice(index, buffer.end);
  // Fetch only the gap on a rewind, leaving the cached tail for the next request.
  if (start < buffer.start && stop > buffer.start && next > buffer.start) {
    return { networkEnd: buffer.start - 1 };
  }
  return null;
}

playerWorkers?.addEventListener('message', event => {
  const { type, url } = event.data || {};
  if (type !== 'video-range' || !event.ports[0]) return;
  const buffer = videoBuffer;
  // A restarted worker will ask again on its first range request.
  if (!buffer) syncBufferRouting();
  const reply = buffer?.url === url ? bufferedVideoRange(buffer, event.data) : null;
  event.ports[0].postMessage(reply);
});

// MP4 chunks vary in size. Map the playhead to a video sample, then to
// its interleaved chunk, using only the movie index (no media decoding).
function videoChunkOffset(index, time) {
  const view = new DataView(index);
  const uint = offset => view.getUint32(offset);
  function* boxes(parent, name) {
    const end = parent + uint(parent);
    for (let i = parent + 8; i + 8 <= end; i += uint(i)) {
      if (uint(i) < 8 || i + uint(i) > end) throw new Error('Invalid MP4 box');
      if (String.fromCharCode(...new Uint8Array(index, i + 4, 4)) === name) yield i;
    }
  }
  const child = (parent, name) => boxes(parent, name).next().value;
  for (const track of boxes(0, 'trak')) {
    const media = child(track, 'mdia');
    if (uint(child(media, 'hdlr') + 16) !== 0x76696465) continue; // vide
    const header = child(media, 'mdhd');
    const scale = uint(header + (view.getUint8(header + 8) === 1 ? 28 : 20));
    const table = child(child(media, 'minf'), 'stbl');
    const times = child(table, 'stts');
    let ticks = time * scale;
    let sample = 0;
    for (let i = times + 16; i < times + uint(times); i += 8) {
      const count = uint(i), delta = uint(i + 4);
      if (ticks < count * delta) {
        sample += Math.floor(ticks / delta);
        break;
      }
      ticks -= count * delta;
      sample += count;
    }
    // stss uses one-based sample numbers. Include the preceding sync
    // sample so a resumed decoder doesn't depend on a discarded GOP.
    const sync = child(table, 'stss');
    if (sync != null) {
      let keyframe = 0;
      for (let i = sync + 16; i < sync + uint(sync); i += 4) {
        const frame = uint(i) - 1;
        if (frame > sample) break;
        keyframe = frame;
      }
      sample = keyframe;
    }
    const chunks = child(table, 'stsc');
    const small = child(table, 'stco');
    const offsets = small ?? child(table, 'co64');
    const total = uint(offsets + 12);
    // stsc numbers chunks from 1 and groups runs with equal samples per chunk.
    for (let i = chunks + 16; i < chunks + uint(chunks); i += 12) {
      const first = uint(i) - 1, perChunk = uint(i + 4);
      const next = i + 12 < chunks + uint(chunks) ? uint(i + 12) - 1 : total;
      const chunk = first + Math.floor(sample / perChunk);
      if (chunk < next) {
        return small ? uint(offsets + 16 + 4 * chunk)
          : Number(view.getBigUint64(offsets + 16 + 8 * chunk));
      }
      sample -= (next - first) * perChunk;
    }
  }
  throw new Error('Missing video chunk');
}

function bufferDelay(ms, signal) {
  return new Promise(resolve => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

// Retry only the failed request. A timeout also covers reading its body.
async function requestVideoBytes(url, signal, start, end) {
  const head = start == null;
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) throw signal.reason;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, 45000);
    let retryable = true;
    try {
      const response = await fetch(url, {
        signal: controller.signal, cache: 'no-store',
        ...(head ? { method: 'HEAD' } : { headers: { Range: `bytes=${start}-${end}` } })
      });
      if (head ? !response.ok : response.status !== 206) {
        response.body?.cancel();
        retryable = [408, 429].includes(response.status) || response.status >= 500;
        throw new Error('Video request failed: ' + response.status);
      }
      if (head) return Number(response.headers.get('Content-Length'));
      // Content-Range may be hidden by CORS. Check it when exposed.
      const range = response.headers.get('Content-Range');
      if (range && !range.startsWith(`bytes ${start}-${end}/`)) {
        response.body?.cancel();
        throw new Error('Incorrect video range');
      }
      const data = await response.blob();
      if (data.size !== end - start + 1) throw new Error('Incomplete video range');
      return data;
    } catch (error) {
      if (signal.aborted || !retryable || attempt >= 3 || !navigator.onLine) throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
    $('buffer-label').textContent = 'Retrying… (Cancel)';
    await bufferDelay(500 * 2 ** attempt, signal);
    if (!signal.aborted) $('buffer-label').textContent = 'Cancel Buffering';
  }
}

async function bufferStart(url, size, time, signal) {
  if (time === 0) return { start: 0, end: size };
  // Only inspect MP4 headers and the sample index before fetching media.
  // Fast-start files put moov first. Others put it right after mdat.
  const header = await requestVideoBytes(url, signal, 0, 63);
  const head = new DataView(await header.arrayBuffer());
  let offset = 0;
  while (offset + 8 <= head.byteLength && head.getUint32(offset + 4) !== 0x6d6f6f76) {
    const length = head.getUint32(offset);
    if (length < 8) throw new Error('Invalid movie header');
    offset += length;
  }
  const length = offset + 8 <= head.byteLength ? head.getUint32(offset) : size - offset;
  if (length <= 8 || length > 16 * 1024 * 1024 || offset + length > size) {
    throw new Error('Missing movie index');
  }
  const index = await requestVideoBytes(url, signal, offset, offset + length - 1);
  const chunk = videoChunkOffset(await index.arrayBuffer(), time);
  if (!(chunk > 0 && chunk < size)) throw new Error('Invalid movie offset');
  const trailing = offset > chunk && offset + length === size;
  const end = trailing ? offset : size;
  // Retain both layouts' metadata, including the file signature and the
  // leading moov for fast-start files. Keep a small probe and audio overlap.
  let prefix = trailing ? header : new Blob([header.slice(0, offset), index]);
  const overlap = 128 * 1024;
  // The first frame can already be inside the initial 64-byte read.
  const start = Math.max(prefix.size, chunk - overlap);
  if (start >= end) throw new Error('Invalid movie boundaries');
  const probeEnd = Math.min(start, prefix.size + overlap);
  if (probeEnd > prefix.size) {
    const probe = await requestVideoBytes(url, signal, prefix.size, probeEnd - 1);
    prefix = new Blob([prefix, probe]);
  }
  return { start, end, prefix, index: trailing ? index : null };
}

function setBufferProgress(percent) {
  const ring = $('buffer-progress');
  ring.classList.toggle('hidden', percent == null);
  ring.setAttribute('aria-valuenow', percent ?? 0);
  ring.style.setProperty('--buffer-percent', (percent ?? 0) + '%');
}

function canRecoverFromBuffer() {
  const buffer = videoBuffer;
  return buffer && buffer.next === buffer.size && buffer.size > 0 &&
    (buffer.start === 0 || retryPosition() >= buffer.time) &&
    playerWorkers?.controller && savedPlaybackStart && !video.paused &&
    !video.ended && !mediaAttempt.recovered && playingEpisode(state.playlist[state.index]);
}

function nativeBufferEnd(time) {
  for (let i = 0; i < video.buffered.length; i++) {
    if (video.buffered.start(i) <= time && video.buffered.end(i) >= time) return video.buffered.end(i);
  }
  return time;
}

async function fillVideoBuffer(buffer) {
  const { signal } = buffer.controller;
  buffer.paused = false;
  if (!playerWorkers.controller) {
    $('buffer-label').textContent = 'Connecting… (Cancel)';
    const connected = await connectBufferWorker(signal);
    if (signal.aborted) return;
    if (!connected) {
      pauseBuffer(buffer, 'Buffer Video couldn’t connect. Check site permissions and try again.');
      return;
    }
  }
  syncBufferRouting();
  $('buffer-label').textContent = 'Cancel Buffering';
  const ahead = $('buffer-ahead');
  try {
    if (buffer.next == null) {
      const time = nativeBufferEnd(state.startAt ?? video.currentTime);
      if (time >= buffer.duration) {
        clearVideoBuffer();
        return showToast('The rest of this episode is already buffered.');
      }
      setBufferProgress(0);
      const size = await requestVideoBytes(buffer.url, signal);
      if (signal.aborted) return;
      if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Unknown video size');
      const layout = await bufferStart(buffer.url, size, time, signal);
      if (signal.aborted) return;
      Object.assign(buffer, layout, { next: layout.start, size, time });
      ahead.style.left = 100 * time / buffer.duration + '%';
    }
    const { start, end, index, time } = buffer;
    while (buffer.next < end) {
      const stop = Math.min(buffer.next + 4 * 1024 * 1024, end);
      const data = await requestVideoBytes(buffer.url, signal, buffer.next, stop - 1);
      if (signal.aborted) return;
      buffer.parts.push(data);
      buffer.tail = null;
      buffer.next = stop;
      const fraction = (stop - start) / (end - start);
      setBufferProgress(Math.floor(100 * fraction));
      ahead.style.width = 100 * (1 - time / buffer.duration) * fraction + '%';
    }
    if (index) buffer.parts.push(index);
    if (buffer.prefix?.size === start) {
      buffer.parts.unshift(buffer.prefix);
      buffer.start = 0;
      buffer.prefix = null;
    }
    buffer.tail = new Blob(buffer.parts, { type: 'video/mp4' });
    buffer.parts = [];
    buffer.next = buffer.size;
    bufferButton.disabled = true;
    $('buffer-label').textContent = 'Buffered to End';
  } catch (error) {
    if (signal.aborted) return;
    console.warn('Buffer Video stopped', error);
    pauseBuffer(buffer, 'Couldn’t buffer the remaining video.');
  }
}

function pauseBuffer(buffer, message) {
  if (buffer.next > buffer.start) {
    buffer.paused = true;
    $('buffer-label').textContent = 'Resume Buffering';
    showToast('Buffering paused. Choose Resume Buffering to continue from this point.');
  } else {
    clearVideoBuffer();
    showToast(message + ' Streaming is still available.');
  }
}

bufferButton.addEventListener('click', () => {
  if (videoBuffer?.paused) return fillVideoBuffer(videoBuffer);
  if (videoBuffer) return clearVideoBuffer();
  if (!mediaAttempt) return;
  if (!playerWorkers) {
    showToast('Buffer Video needs service workers. Try a regular browser window with site data enabled.');
    return;
  }
  const duration = video.duration;
  if (!Number.isFinite(duration) || duration <= 0) return showToast('Wait for the episode to load.');
  videoBuffer = { controller: new AbortController(), url: mediaAttempt.url, parts: [], duration };
  fillVideoBuffer(videoBuffer);
});
window.addEventListener('online', () => {
  if (videoBuffer?.paused) fillVideoBuffer(videoBuffer);
});

/* Settings menu */
const settingsWrap = $('settings-wrap');
const settingsMenu = $('settings-menu');
const settingsRoot = $('settings-root');
let settingsScrollTop = 0;
function closePlayerSettings() {
  releaseDismissal(settingsMenu);
  settingsMenu.classList.add('hidden');
  $('btn-settings').setAttribute('aria-expanded', 'false');
  settingsScrollTop = 0;
}
function showSettingsPanel(name) {
  if (name && !settingsRoot.classList.contains('hidden')) settingsScrollTop = settingsMenu.scrollTop;
  settingsMenu.querySelectorAll('.settings-sub').forEach(p => p.classList.toggle('hidden', p.dataset.panel !== name));
  settingsRoot.classList.toggle('hidden', Boolean(name));
  settingsMenu.scrollTop = name ? 0 : settingsScrollTop;
}
settingsMenu.querySelectorAll('.settings-item[data-sub]').forEach(item => {
  item.addEventListener('click', event => {
    showSettingsPanel(item.dataset.sub);
    if (!event.detail) settingsMenu.querySelector('.settings-sub:not(.hidden) .settings-back')?.focus({ preventScroll: true });
  });
});
settingsMenu.querySelectorAll('.settings-back').forEach(btn => {
  btn.addEventListener('click', event => {
    const panel = btn.closest('.settings-sub').dataset.panel;
    showSettingsPanel();
    if (!event.detail) settingsRoot.querySelector('[data-sub="' + panel + '"]')?.focus({ preventScroll: true });
  });
});
$('btn-settings').addEventListener('click', (e) => {
  cancelAutoplay();
  closeEpisodePicker();
  e.stopPropagation();
  hideOverview();
  if (settingsMenu.classList.contains('hidden')) {
    settingsMenu.classList.remove('hidden');
    watchDismissal(settingsMenu, () => {
      closePlayerSettings();
      showControls();
    });
    $('btn-settings').setAttribute('aria-expanded', 'true');
    showSettingsPanel();
  } else closePlayerSettings();
  showControls();
});
document.addEventListener('click', (e) => {
  if (!settingsMenu.classList.contains('hidden') && !settingsWrap.contains(e.target)) {
    closePlayerSettings();
    resetIdleTimer();
  }
});
function preferAudio(lang) {
  preferences.audio = lang;
  $('pref-audio').value = lang;
  writeSetting('onepace.audio', lang);
}
$('pref-audio').value = preferences.audio;
$('pref-audio').addEventListener('change', e => {
  preferAudio(e.target.value);
  if (overlay.classList.contains('hidden')) return;
  selectAudio(preferences.audio);
  const active = state.playlist[state.index];
  state.playlist = sortedEps(state.currentArc, 'all').filter(ep => ep.url);
  state.playlist[state.index] = active;
});
$('pref-intro').value = preferences.intro;
$('pref-intro').addEventListener('change', e => {
  preferences.intro = e.target.value;
  writeSetting('onepace.intro', preferences.intro);
  updateSkipButton();
});
$('pref-autoplay').checked = preferences.autoplay;
$('pref-autoplay').addEventListener('change', e => {
  preferences.autoplay = e.target.checked;
  writeSetting('onepace.autoplay', preferences.autoplay ? 'on' : 'off');
  resetAutoplay();
  updateAutoplay();
});
const speedSlider = $('playback-speed');
const speedMin = Number(speedSlider.min);
const speedMax = Number(speedSlider.max);
const speedStep = Number(speedSlider.step);
const speedStops = [0.5, 0.75, 1.1, 1.25, 1.5, 1.75, 2];
for (const speed of speedStops) {
  const tick = document.createElement('i');
  tick.style.left = (speed - speedMin) / (speedMax - speedMin) * 100 + '%';
  $('speed-ticks').append(tick);
}

const savedSpeed = Number(readSetting('onepace.speed'));
let selectedSpeed = savedSpeed >= speedMin && savedSpeed <= speedMax ? Number(savedSpeed.toFixed(2)) : 1;

function updateSpeedUI() {
  speedSlider.value = selectedSpeed;
  const label = selectedSpeed + '×';
  speedSlider.setAttribute('aria-valuetext', label);
  $('speed-value').textContent = label;
  $('speed-summary').textContent = label;
  $('speed-down').disabled = selectedSpeed <= speedMin;
  $('speed-up').disabled = selectedSpeed >= speedMax;
}
function setPlaybackSpeed(speed) {
  selectedSpeed = Math.max(speedMin, Math.min(speedMax, Number(speed.toFixed(2))));
  if (video.defaultPlaybackRate !== selectedSpeed) video.defaultPlaybackRate = selectedSpeed;
  if (!boosting && video.playbackRate !== selectedSpeed) video.playbackRate = selectedSpeed;
  writeSetting('onepace.speed', String(selectedSpeed));
  updateSpeedUI();
}

// Snap only while dragging. Keyboard and fine adjustments can reach every hundredth.
let draggingSpeed = false;
speedSlider.addEventListener('pointerdown', () => { draggingSpeed = true; });
for (const event of ['pointerup', 'pointercancel', 'blur']) {
  window.addEventListener(event, () => { draggingSpeed = false; });
}
function applySliderSpeed() {
  const speed = speedSlider.valueAsNumber;
  const stop = draggingSpeed && speedStops.find(value => Math.round(Math.abs(value - speed) * 100) <= 2);
  setPlaybackSpeed(stop || speed);
}
speedSlider.addEventListener('input', applySliderSpeed);
speedSlider.addEventListener('change', applySliderSpeed);
$('speed-down').addEventListener('click', () => setPlaybackSpeed(selectedSpeed - speedStep));
$('speed-up').addEventListener('click', () => setPlaybackSpeed(selectedSpeed + speedStep));
$('speed-reset').addEventListener('click', () => setPlaybackSpeed(1));
updateSpeedUI();

// Volume boost via a WebAudio gain node (allows >100%)
const savedGain = Number(readSetting('onepace.boost'));
let boostGainValue = savedGain >= 0.5 && savedGain <= 3 ? savedGain : 1;
let audioCtx = null, gainNode = null, mediaSource = null;
function ensureBoostGraph() {
  if (audioCtx) return;
  if (!video.hasAttribute('crossorigin')) {
    showToast('Volume boost is unavailable during direct playback.');
    return;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    audioCtx = new AC();
    gainNode = audioCtx.createGain();
    gainNode.gain.value = boostGainValue;
    gainNode.connect(audioCtx.destination);
    mediaSource = audioCtx.createMediaElementSource(video);
    mediaSource.connect(gainNode);
  } catch {
    audioCtx?.close().catch(() => {});
    audioCtx = gainNode = null;
    showToast('Volume boost is unavailable on this device.');
  }
}
function setVolumeBoost(val) {
  boostGainValue = val;
  writeSetting('onepace.boost', String(val));
  if (gainNode) gainNode.gain.value = val;
}
const boostSlider = $('boost');
const boostValueEl = $('boost-value');
function updateBoostUI() {
  boostSlider.value = boostGainValue;
  boostValueEl.textContent = Math.round(boostGainValue * 100) + '%';
}
boostSlider.addEventListener('input', () => {
  ensureBoostGraph();
  if (!audioCtx) { updateBoostUI(); return; }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  setVolumeBoost(Number(boostSlider.value));
  boostValueEl.textContent = Math.round(boostGainValue * 100) + '%';
});
updateBoostUI();

function syncVolumeUI() {
  if (video.volume > 0) lastAudibleVolume = video.volume;
  const muted = video.muted || video.volume === 0;
  $('btn-volume').setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
  $('volume').value = video.muted ? 0 : video.volume;
  $('vol-icon-on').style.display = muted ? 'none' : 'block';
  $('vol-icon-mute').style.display = muted ? 'block' : 'none';
  $('vol-pct').textContent = muted ? 'Muted' : Math.round(video.volume * 100) + '%';
}

/* --- Seek / progress bar with drag --- */
const progress = $('player-progress');
const playedEl = $('progress-played');
const bufferEl = $('progress-buffer');
const handleEl = $('progress-handle');
const tooltipEl = $('progress-tooltip');
const thumbnailEl = $('progress-thumbnail');
const tooltipTime = $('progress-time');
const timeEl = $('time');

function updateProgressSections(duration) {
  const episode = state.playlist[state.index];
  function mark(element, start, end) {
    const valid = Number.isFinite(duration) && Number.isFinite(start) && Number.isFinite(end) &&
      start >= 0 && start < end && end <= duration;
    element.classList.toggle('hidden', !valid);
    if (!valid) return;
    element.style.left = (start / duration * 100) + '%';
    element.style.width = ((end - start) / duration * 100) + '%';
  }
  mark($('progress-intro'), episode?.intro?.start, episode?.intro?.end);
  mark($('progress-outro'), episode?.outroStart, duration);
}
video.addEventListener('durationchange', () => {
  updateProgressSections(video.duration);
  updateProgressUI();
});

let scrubPreviews;

// The generator mirrors each video key under previews/ and publishes the manifest last.
function loadScrubPreviews(src, duration) {
  const videoUrl = new URL(src, document.baseURI);
  const folder = new URL('/previews' + videoUrl.pathname.replace(/\.mp4$/i, '/'), videoUrl);
  const controller = new AbortController();
  const images = new Map();
  let manifest;
  let time = null;
  let drawn = -1;

  async function loadManifest() {
    try {
      const response = await fetch(new URL('manifest.json', folder), { signal: controller.signal });
      if (!response.ok) return;
      const data = await response.json();
      if (controller.signal.aborted || data.version !== 1 ||
          data.sourceKey !== decodeURIComponent(videoUrl.pathname.slice(1)) ||
          ![data.width, data.height, data.rows, data.columns, data.intervalSeconds]
            .every(value => Number.isSafeInteger(value) && value > 0) ||
          !Array.isArray(data.sheets) || !data.sheets.every(name => /^\d+\.jpg$/.test(name))) return;
      manifest = data;
      draw();
    } catch {
      // Previews are optional. Keep the timestamp when offline or switching episodes.
    }
  }

  // Only load the sheet under the pointer. Recheck the latest position on every load.
  function draw() {
    if (!manifest || time === null) return;
    const { intervalSeconds, width, height, columns, rows, sheets } = manifest;
    const index = Math.min(Math.floor(time / intervalSeconds), Math.ceil(duration / intervalSeconds) - 1);
    if (drawn === index) return;
    const perSheet = columns * rows;
    const name = sheets[Math.floor(index / perSheet)];
    if (name && !images.has(name)) {
      const image = new Image();
      images.set(name, image);
      image.onload = draw;
      image.src = new URL(name, folder).href;
    }
    const image = images.get(name);
    if (!image?.complete || image.naturalWidth !== width * columns || image.naturalHeight !== height * rows) {
      drawn = -1;
      thumbnailEl.classList.add('hidden');
      return;
    }
    const tile = index % perSheet;
    const x = (tile % columns) * width;
    const y = Math.floor(tile / columns) * height;
    const context = thumbnailEl.getContext('2d');
    if (!context) return;
    context.drawImage(image, x, y, width, height, 0, 0, thumbnailEl.width, thumbnailEl.height);
    drawn = index;
    thumbnailEl.classList.remove('hidden');
  }

  loadManifest();
  return {
    show(seconds) { time = seconds; draw(); },
    hide() { time = null; },
    destroy() {
      controller.abort();
      for (const image of images.values()) {
        image.onload = null;
        image.removeAttribute('src');
      }
      images.clear();
    }
  };
}

function clearScrubPreviews() {
  scrubPreviews?.destroy();
  scrubPreviews = null;
  seeking = false;
  scrubPointer = null;
  progress.classList.remove('dragging');
  thumbnailEl.classList.add('hidden');
  tooltipEl.classList.remove('visible');
}

function showScrubTooltip(frac) {
  if (!Number.isFinite(video.duration) || !video.duration) return;
  clearTimeout(idleTimer);
  // Round to milliseconds so a sheet boundary like 500s doesn't become 499.999999s.
  const time = Math.round(frac * video.duration * 1000) / 1000;
  tooltipTime.textContent = fmt(time);
  tooltipEl.style.setProperty('--position', (frac * 100) + '%');
  tooltipEl.classList.add('visible');
  scrubPreviews?.show(time);
}

function hideScrubTooltip() {
  tooltipEl.classList.remove('visible');
  scrubPreviews?.hide();
  resetIdleTimer();
}

function seekFromEvent(clientX) {
  const r = progress.getBoundingClientRect();
  if (!r.width) return 0;
  const frac = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
  return frac;
}
function setProgressUI(frac) {
  playedEl.style.width = (frac * 100) + '%';
  handleEl.style.left = (frac * 100) + '%';
  progress.setAttribute('aria-valuenow', Math.round(frac * 100));
  progress.setAttribute('aria-valuetext', fmt(frac * video.duration));
}
function updateProgressUI() {
  if (seeking) return;
  const dur = video.duration || 0;
  const cur = video.currentTime || 0;
  const frac = dur ? cur / dur : 0;
  setProgressUI(frac);
  timeEl.textContent = `${fmt(cur)} / ${fmt(dur)}`;
}

progress.addEventListener('pointerdown', (e) => {
  if (e.isPrimary === false || e.button !== 0 || seeking || !Number.isFinite(video.duration) || !video.duration) return;
  cancelPlayerGesture();
  seeking = true;
  scrubPointer = e.pointerId;
  progress.classList.add('dragging');
  progress.setPointerCapture(e.pointerId);
  const frac = seekFromEvent(e.clientX);
  // Preview during a drag. Commit only the released position to playback and sync.
  showScrubTooltip(frac);
  setProgressUI(frac);
  showControls();
  e.preventDefault();
});
progress.addEventListener('pointermove', (e) => {
  if (seeking ? e.pointerId !== scrubPointer : e.pointerType === 'touch') return;
  const frac = seekFromEvent(e.clientX);
  showScrubTooltip(frac);
  if (seeking) setProgressUI(frac);
});
progress.addEventListener('pointerleave', () => {
  if (!seeking) hideScrubTooltip();
});
progress.addEventListener('pointerup', (e) => {
  if (!seeking || e.pointerId !== scrubPointer) return;
  seeking = false;
  scrubPointer = null;
  progress.classList.remove('dragging');
  const frac = seekFromEvent(e.clientX);
  if (video.duration) video.currentTime = frac * video.duration;
  setProgressUI(frac);
  progress.releasePointerCapture(e.pointerId);
  if (e.pointerType !== 'mouse' || !progress.matches(':hover')) hideScrubTooltip();
});
function cancelScrub() {
  if (seeking && progress.hasPointerCapture?.(scrubPointer)) progress.releasePointerCapture(scrubPointer);
  seeking = false;
  scrubPointer = null;
  updateProgressUI();
  progress.classList.remove('dragging');
  hideScrubTooltip();
}
for (const type of ['pointercancel', 'lostpointercapture']) {
  progress.addEventListener(type, e => {
    if (seeking && e.pointerId === scrubPointer) cancelScrub();
  });
}

let lastPlaybackSave = -Infinity;
video.addEventListener('timeupdate', () => {
  updateProgressUI(); 
  updateSkipButton();
  updateAutoplay();
  trackReplay();
  const now = performance.now();
  if (now - lastPlaybackSave >= CW_SYNC_INTERVAL) {
    lastPlaybackSave = now;
    saveProgress();
  }
  checkEpisodeCompletion();
});
function updateBuffer() {
  const dur = video.duration || 0;
  const end = dur ? nativeBufferEnd(video.currentTime) : 0;
  bufferEl.style.width = (dur ? Math.min(100, end / dur * 100) : 0) + '%';
}
video.addEventListener('progress', updateBuffer);
video.addEventListener('error', () => {
  clearScrubPreviews();
  showPlaybackError();
});
video.addEventListener('loadedmetadata', () => {
  if (overlay.classList.contains('hidden')) return;
  updateProgressSections(video.duration);
  // Even the last few seconds are valid when recovering an active stream.
  const resumeBefore = mediaAttempt.recovered || mediaAttempt.resumeAudio != null ? video.duration : video.duration - 5;
  delete mediaAttempt.resumeAudio;
  if (state.startAt > 0 && state.startAt < resumeBefore) video.currentTime = state.startAt;
  state.startAt = null;
  updateProgressUI();
  // A metadata seek can change the playhead before the first frame is ready.
  // Watch the restored position, not the zero from immediately after load().
  if (mediaAttempt.playRequested && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) monitorPlayback();
  video.playbackRate = boosting ? 2 : selectedSpeed;
  clearScrubPreviews();
  if (video.currentSrc && Number.isFinite(video.duration) && video.duration > 0) {
    scrubPreviews = loadScrubPreviews(mediaAttempt.episode.sourceUrl, video.duration);
  }
  syncVolumeUI();
  updateSkipButton();
  resetIdleTimer();
});
video.addEventListener('playing', () => {
  if (overlay.classList.contains('hidden') || video.paused) return;
  stopMonitoringPlayback();
  mediaAttempt.needsConnection = false;
  if (!boosting && video.playbackRate !== selectedSpeed) video.playbackRate = selectedSpeed;
  $('player-error').classList.add('hidden');
  hideLoading();
  $('btn-next-arc').classList.add('hidden');
  if (!savedPlaybackStart) {
    if (watchedEpisodes().has(`${state.currentArc.season}:${state.playlist[state.index].id}`)) {
      replay = { seconds: 0, position: video.currentTime };
    }
    savedPlaybackStart = true;
    saveProgress({ starting: true });
    flushProgress();
  }
});
video.addEventListener('canplay', () => {
  stopMonitoringPlayback();
  hideLoading();
});
video.addEventListener('stalled', () => {
  if (!stallTimer && !video.paused && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) monitorPlayback();
});
video.addEventListener('waiting', () => {
  if (!stallTimer) monitorPlayback();
  clearTimeout(bufferingTimer);
  bufferingTimer = setTimeout(() => {
    if (video.paused || video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
    showLoading();
    if (!videoBuffer) return;
    // An already-open HTTP request can stall without a media error. Give it
    // time to resume before asking the worker for the same position once.
    const position = video.currentTime;
    bufferingTimer = setTimeout(() => {
      if (canRecoverFromBuffer() && !seeking && !video.seeking && !video.error &&
          video.currentTime === position && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        recoverInterruptedPlayback();
      }
    }, 5000);
  }, 400);
});
video.addEventListener('seeking', () => {
  if (replay) replay.position = null;
  monitorPlayback();
  showLoading();
});
video.addEventListener('play', () => {
  if (mediaAttempt) mediaAttempt.playRequested = true;
  if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA && !stallTimer) monitorPlayback();
  updateAutoplay();
  renderSyncStatus();
  $('btn-play').classList.add('is-paused');
  $('btn-play').setAttribute('aria-label', 'Pause');
  showControls();
});
video.addEventListener('seeked', () => {
  if (video.paused || video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) stopMonitoringPlayback();
  previousIntroTime = video.currentTime;
  if (replay) replay.position = video.currentTime;
  hideLoading();
  updateBuffer();
  updateProgressUI();
  updateSkipButton();
  updateAutoplay();
  saveProgress();
  checkEpisodeCompletion();
});
video.addEventListener('pause', () => {
  if (mediaAttempt && video.paused && !video.error && !mediaAttempt.needsConnection) mediaAttempt.playRequested = false;
  if (!video.seeking && (savedPlaybackStart || video.readyState > 0)) {
    stopMonitoringPlayback();
    hideLoading();
  }
  trackReplay();
  endSpeedHold();
  showControls();
  saveProgress();
  flushProgress();
  renderSyncStatus();
  $('btn-play').classList.remove('is-paused');
  $('btn-play').setAttribute('aria-label', 'Play');
});
const autoplay = $('autoplay');
const AUTOPLAY_SECONDS = 5;
let dismissedWindow = 0;
function resetAutoplay() {
  dismissedWindow = 0;
  autoplay.classList.add('hidden');
}
function cancelAutoplay() {
  if (autoplay.classList.contains('hidden')) return;
  // Releasing a 2× hold must not undo Cancel as the countdown window shrinks.
  dismissedWindow = AUTOPLAY_SECONDS * video.playbackRate;
  autoplay.classList.add('hidden');
}
function canAutoplay() {
  return preferences.autoplay && !dismissedWindow && !overlay.classList.contains('hidden') &&
    episodeMenu.classList.contains('hidden') && !playerInfo.classList.contains('showing') &&
    state.index + 1 < state.playlist.length;
}
function playUpcoming() {
  if (!canAutoplay()) return;
  playIndex(state.index + 1, { advance: true });
}
function updateAutoplay() {
  const remaining = video.duration - video.currentTime;
  if (dismissedWindow && remaining <= dismissedWindow) return;
  // Convert media time to real playback seconds, rounded to milliseconds
  // so fractional speeds don't move an exact boundary to the next second.
  const seconds = Math.round(remaining / video.playbackRate * 1000) / 1000;
  if (!Number.isFinite(seconds) || seconds > AUTOPLAY_SECONDS) return resetAutoplay();
  if (seconds <= 0 || seeking || !canAutoplay()) return;
  $('autoplay-seconds').textContent = Math.ceil(seconds);
  if (!autoplay.classList.contains('hidden')) return;
  closePlayerSettings();
  const next = state.playlist[state.index + 1];
  const point = resumePoint(getCW(), state.currentArc.season, next);
  $('autoplay-title').textContent = `EP ${next.ep} · ${next.title || 'Untitled'}` +
    (point ? ` · Resume at ${fmt(point.time)}` : '');
  autoplay.classList.remove('hidden');
}
video.addEventListener('ratechange', updateAutoplay);
$('autoplay-play').addEventListener('click', playUpcoming);
$('autoplay-cancel').addEventListener('click', cancelAutoplay);

function upcomingArc() {
  return state.data.arcs[state.data.arcs.indexOf(state.currentArc) + 1];
}
$('btn-next-arc').addEventListener('click', () => {
  const arc = upcomingArc();
  if (!arc) return;
  const first = sortedEps(arc, 'all').find(ep => ep.url);
  if (first) {
    playEpisode(arc.season, first.ep, first.lang, true, { advance: true });
  } else {
    closePlayer(false);
    history.replaceState(null, '', `#/arc/${arc.season}`);
    router();
  }
});
video.addEventListener('ended', () => {
  if (overlay.classList.contains('hidden')) return;
  clearEpisodeShortcut();
  saveProgress();
  flushProgress();
  checkEpisodeCompletion();
  $('btn-play').classList.remove('is-paused');
  $('btn-play').setAttribute('aria-label', 'Play');
  showControls();
  if (state.index + 1 < state.playlist.length) {
    playUpcoming();
  } else {
    $('btn-next-arc').classList.toggle('hidden', !upcomingArc());
  }
});
function moveToastContainer() {
  const container = $('toast-container');
  const parent = document.fullscreenElement || document.webkitFullscreenElement || document.body;
  if (container.parentNode !== parent) parent.appendChild(container);
}
function updateFullscreen() {
  moveToastContainer();
  resetIdleTimer();
  const isFS = !!(document.fullscreenElement || document.webkitFullscreenElement);
  $('btn-full').setAttribute('aria-label', isFS ? 'Exit fullscreen' : 'Fullscreen');
  const expandIcon = document.querySelector('#btn-full .ico:not(.ico-fullscreen-exit)');
  const collapseIcon = document.querySelector('#btn-full .ico-fullscreen-exit');
  if (expandIcon) expandIcon.style.display = isFS ? 'none' : '';
  if (collapseIcon) collapseIcon.style.display = isFS ? '' : 'none';
  
  if (!isFS && !overlay.classList.contains('hidden') && playerInfo.classList.contains('showing')) {
    hidePlayerInfo();
  }
}
document.addEventListener('webkitfullscreenchange', updateFullscreen);
document.addEventListener('fullscreenchange', updateFullscreen);
$('modal-close').addEventListener('click', closeModal);
$('modal-backdrop').addEventListener('click', closeModal);
document.addEventListener('keydown', (e) => {
  if ($('offline-screen')) return;
  if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
  if ($('acknowledgments-dialog').open) return;
  if (pendingShortcut && !['n', 'b'].includes(e.key.toLowerCase())) {
    clearEpisodeShortcut();
    if (e.key === 'Escape') {
      e.preventDefault();
      return;
    }
  }
  const dialog = document.querySelector('.modal:not(.hidden), .player-info.showing');
  if (e.key === 'Tab' && dialog) {
    const items = [...dialog.querySelectorAll('input,button,select,a[href]')].filter(item =>
      !item.disabled && !item.closest('.hidden'));
    const index = items.indexOf(document.activeElement);
    if (index === -1 || (e.shiftKey ? index === 0 : index === items.length - 1)) {
      e.preventDefault();
      items[e.shiftKey ? items.length - 1 : 0]?.focus();
    }
    return;
  }
  if (dialog?.classList.contains('modal') && e.key !== 'Escape') return;
  if (e.key === 'Escape') {
    if (!overviewPanel.classList.contains('hidden')) {
      e.preventDefault();
      if (overviewPanel.contains(document.activeElement)) overviewButton.focus({ preventScroll: true });
      hideOverview();
      return;
    }
    if ($('watch-more')?.getAttribute('aria-expanded') === 'true') {
      setWatchMenu(false);
      $('watch-more').focus();
      return;
    }
    if (!autoplay.classList.contains('hidden')) {
      e.preventDefault();
      cancelAutoplay();
      return;
    }
    if (!$('auth-modal').classList.contains('hidden')) return closeAuthModal();
    if (!historyModal.classList.contains('hidden')) return closeHistory();
    if (!settingsModal.classList.contains('hidden')) return closeSettings();
    if (!$('sync-modal').classList.contains('hidden')) return closeSyncModal();
    if ($('profile-menu')?.classList.contains('hidden') === false) {
      setProfileMenu(false);
      $('btn-profile').focus({ preventScroll: true });
      return;
    }
    if (!settingsMenu.classList.contains('hidden')) {
      closePlayerSettings();
      $('btn-settings').focus();
      showControls();
      return;
    }
  }
  if (!episodeMenu.classList.contains('hidden')) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeEpisodePicker();
      episodeToggle.focus();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const row = episodeList.querySelector('li:focus-within');
      const next = e.key === 'ArrowUp' ? row?.previousElementSibling : row?.nextElementSibling;
      (next || row || episodeList.children[state.index]).querySelector('.episode-play').focus();
    }
    return;
  }
  if (e.key === 'Escape') {
    if (!overlay.classList.contains('hidden')) {
      if (playerInfo.classList.contains('showing')) {
        e.preventDefault();
        hidePlayerInfo();
      } else if (!document.fullscreenElement && !document.webkitFullscreenElement) {
        closePlayer();
      }
      return;
    }
    if (!modal.classList.contains('hidden')) closeModal();
    return;
  }
  if (overlay.classList.contains('hidden')) return;
  if (e.target.matches?.('input, select, textarea, [contenteditable]')) return;
  if (playerInfo.classList.contains('showing') && e.key.toLowerCase() !== 'c') return;
  // space: tap toggles pause, hold = 2x speed (after a short delay)
  if (e.key === ' ') {
    if (e.target.matches?.('button:focus-visible')) return;
    e.preventDefault();
    if (!e.repeat) startSpeedHold('space');
    return;
  }
  if (e.key === 'k') { e.preventDefault(); togglePlay(); return; }
  if (e.key === 'm') { e.preventDefault(); $('btn-volume').click(); return; }
  const key = e.key.toLowerCase();
  if (key === 'n' || key === 'b') {
    e.preventDefault();
    if (!e.repeat) requestEpisodeShortcut(key);
    return;
  }
  if (e.key === 'f') { e.preventDefault(); $('btn-full').click(); return; }
  if (e.key === 'p') { e.preventDefault(); togglePiP(); return; }
  if (e.key === 'c' || e.key === 'C') {
    e.preventDefault();
    if (playerInfo.classList.contains('showing')) hidePlayerInfo();
    else if (!e.repeat) toggleOverview();
    return;
  }
  if (e.target === progress && ['Home', 'End', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
    e.preventDefault();
    if (!Number.isFinite(video.duration)) return;
    if (e.key === 'Home' || e.key === 'End') video.currentTime = e.key === 'Home' ? 0 : video.duration;
    else video.currentTime = Math.max(0, Math.min(video.duration,
      video.currentTime + (e.key === 'ArrowUp' ? 5 : -5) * video.playbackRate));
    showControls();
    return;
  }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    showControls();
    const direction = e.key === 'ArrowLeft' ? -1 : 1;
    const target = video.currentTime + direction * 5 * video.playbackRate;
    video.currentTime = Math.max(0, Math.min(video.duration || 0, target));
  }
  else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    video.volume = Math.max(0, Math.min(1, video.volume + (e.key === 'ArrowUp' ? 0.1 : -0.1)));
    video.muted = video.volume === 0;
    syncVolumeUI();
    showControls();
  }
});
document.addEventListener('keyup', (e) => {
  if (e.key !== ' ' || holdSource !== 'space') return;
  const wasBoosting = boosting;
  endSpeedHold();
  if (!wasBoosting) togglePlay();
});

/* ============ AniList Sync ============ */
const ONE_PIECE_ANILIST_ID = 21;

function requestAniList(token, query, variables, signal) {
  return fetch('https://graphql.anilist.co', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
    signal
  });
}

async function fetchAniListUser() {
  if (!state.anilistToken) return;
  const token = state.anilistToken;
  try {
    const res = await requestAniList(token, '{ Viewer { name avatar { medium } } }');
    const json = await res.json();
    if (token !== state.anilistToken) return;
    if (json.data?.Viewer) {
      state.anilistUser = json.data.Viewer.name;
      state.anilistAvatar = json.data.Viewer.avatar?.medium || null;
      updateProfileAvatar();
      updateSettingsAccount();
    } else if (res.status === 401) {
      rejectedToken = token;
      setAniListToken(null);
      renderNav();
      showToast('AniList session expired. Please reconnect in Settings.');
    }
  } catch (e) {
    console.error('AniList fetch error:', e);
  }
}

function connectAniList() {
  if (!currentUser) return;
  try {
    sessionStorage.setItem(linkKey, JSON.stringify({
      userId: currentUser.id, expires: Date.now() + 15 * 60000,
      fromSettings: !settingsModal.classList.contains('hidden'), returnTo: location.hash
    }));
  } catch {
    showToast('Allow session storage to connect AniList.');
    return;
  }
  location.href = 'https://anilist.co/api/v2/oauth/authorize?client_id=48239&response_type=token';
}

function setAniListToken(token) {
  if (token === state.anilistToken) return;
  state.anilistToken = token;
  state.anilistUser = null;
  state.anilistAvatar = null;
  updateProfileAvatar();
  updateSettingsAccount();
  aniListQueue = null;
  clearTimeout(aniListRetryTimer);
  aniListRetryAt = 0;
  syncedAniListToken = null;
  syncedAniListProgress = 0;
  cancelAniListLookup();
  $('sync-anilist').classList.toggle('hidden', !token);
  $('sync-input').value = '';
  $('sync-result').textContent = '';
  $('sync-anilist-status').textContent = '';
  if (token) {
    fetchAniListUser();
    resumeAniListSync();
    if (!$('sync-modal').classList.contains('hidden')) findAniListEpisode();
  }
}

async function saveAniListLink(userId, token) {
  if (currentUser?.id !== userId) return;
  try {
    const { error } = await supabaseClient.auth.updateUser({ data: { anilistToken: token } });
    if (error) throw error;
    if (currentUser?.id !== userId) return;
    rejectedToken = null;
    if (!token) writeSetting(progressStorageKey() + '.anilistPending', null);
    setAniListToken(token);
    renderNav();
    showToast(token ? 'AniList connected.' : 'AniList disconnected.');
  } catch {
    if (currentUser?.id === userId) showToast('Could not update your AniList connection. Try again.');
  }
}

function disconnectAniList() {
  if (currentUser && confirm('Are you sure you want to disconnect AniList?')) {
    return saveAniListLink(currentUser.id, null);
  }
}

let aniListQueue;
let rejectedToken;
let aniListRetryAt = 0;
let aniListRetryTimer;
let aniListLookup, syncSelection;
let syncedAniListToken;
let syncedAniListProgress = 0;
const COMPLETION_THRESHOLD = 0.975;

function animeRanges(value) {
  // Ignore labelled references such as "312 (Intro)".
  return (value || '').split(',').flatMap(part => {
    const match = part.trim().match(/^(\d+)(?:\s*[-–]\s*(\d+))?$/);
    return match ? [[Number(match[1]), Number(match[2] || match[1])]] : [];
  });
}

function getAniListEpisodeProgress(arc, episode) {
  const episodeRanges = animeRanges(episode.anime);
  if (!episodeRanges.length) return 0;

  // Adjacent cuts can share a boundary (387–388, 388–389). Credit
  // both ranges in full. Only defer a separate, isolated excerpt that
  // gets covered later, e.g. the flash-forward to 454 in Impel Down 01.
  const later = state.data.arcs.slice(state.data.arcs.indexOf(arc));
  const credited = episodeRanges.filter(([start, end], index) =>
    index === 0 || start !== end || !later.some(nextArc =>
      nextArc.episodes.some(next => (nextArc !== arc || next.ep > episode.ep) &&
        animeRanges(next.anime).some(([first, last]) => first <= end && end <= last))));
  return Math.max(...credited.map(([, end]) => end));
}

function checkEpisodeCompletion() {
  if (seeking || video.seeking || !savedPlaybackStart || !Number.isFinite(video.duration) || video.duration <= 0 ||
      video.currentTime < video.duration * COMPLETION_THRESHOLD) return;
  const ep = state.playlist[state.index];
  if (!ep || overlay.classList.contains('hidden') ||
      !playingEpisode(ep)) return;
  if (!replay) {
    saveProgress();
    setWatched(state.currentArc.season, ep.id, true);
    if (state.index === state.playlist.length - 1) {
      const next = upcomingArc();
      const first = next && sortedEps(next, 'all')[0];
      if (first?.url) queuePlayerAdvance(next, first, `${state.currentArc.season}:${ep.id}`);
    }
  }
  replay = { seconds: 0, position: video.currentTime };
  if (ep.anime) queueAniListProgress(state.aniListEpisodeProgress);
}

function resumeAniListSync() {
  if (!currentUser || !state.anilistToken) return;
  const pending = Number(readSetting(progressStorageKey() + '.anilistPending'));
  if (Number.isSafeInteger(pending) && pending > 0) queueAniListProgress(pending);
}

function queueAniListProgress(progress) {
  const token = state.anilistToken;
  if (!token || !progress || (token === syncedAniListToken && progress <= syncedAniListProgress)) return;
  if (currentUser) {
    const key = progressStorageKey() + '.anilistPending';
    const pending = Number(readSetting(key)) || 0;
    if (progress > pending) writeSetting(key, String(progress));
    progress = Math.max(pending, progress);
  }
  if (!navigator.onLine || Date.now() < aniListRetryAt) return;
  if (aniListQueue?.token === token) {
    aniListQueue.progress = Math.max(aniListQueue.progress, progress);
    return;
  }
  aniListQueue = { token, progress };
  drainAniListQueue(aniListQueue);
}

async function drainAniListQueue(queue) {
  const { token } = queue;
  let failures = 0;
  try {
    while (queue === aniListQueue && token === state.anilistToken) {
      try {
        const result = await requestAniList(token, `query ($mediaId: Int!) {
          Media(id: $mediaId, type: ANIME) { mediaListEntry { progress } }
        }`, { mediaId: ONE_PIECE_ANILIST_ID });
        const list = await result.json();
        if (!result.ok || list.errors?.length || !list.data?.Media) throw new Error('AniList progress lookup failed.');
        if (queue !== aniListQueue || token !== state.anilistToken) return;
        const current = list.data.Media.mediaListEntry?.progress ?? 0;
        const progress = queue.progress;
        if (progress > current) {
          const res = await requestAniList(token, `mutation ($mediaId: Int!, $progress: Int!) {
            SaveMediaListEntry(mediaId: $mediaId, progress: $progress) { progress }
          }`, { mediaId: ONE_PIECE_ANILIST_ID, progress });
          const json = await res.json();
          if (!res.ok || json.errors?.length || json.data?.SaveMediaListEntry?.progress !== progress) {
            throw new Error('AniList progress update failed.');
          }
          if (queue !== aniListQueue || token !== state.anilistToken) return;
          showToast(`Synced episode ${progress} to AniList!`, 'sync-notices');
        }
        syncedAniListToken = token;
        syncedAniListProgress = Math.max(current, progress);
        if (queue.progress <= syncedAniListProgress) {
          const key = progressStorageKey() + '.anilistPending';
          if (currentUser && Number(readSetting(key)) <= syncedAniListProgress) writeSetting(key, null);
          return;
        }
        failures = 0;
      } catch (error) {
        if (failures++ > 0) throw error;
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }
  } catch (error) {
    if (queue === aniListQueue && token === state.anilistToken) {
      aniListRetryAt = Date.now() + 30000;
      aniListRetryTimer = setTimeout(resumeAniListSync, 30000);
      showToast('Could not sync progress to AniList.', 'sync-notices');
    }
    console.error('AniList sync error:', error);
  } finally {
    if (aniListQueue === queue) aniListQueue = null;
  }
}

function showToast(msg, target = 'toast-container') {
  const container = $(target);
  if (!container) return;
  if (target === 'toast-container') moveToastContainer();
  const t = document.createElement('div');
  t.className = 'toast';
  t.innerText = msg;
  container.appendChild(t);
  setTimeout(() => {
    t.style.opacity = '0';
    setTimeout(() => t.remove(), 300);
  }, 4000);
  return t;
}

/* ============ Account preferences ============ */
function metadataKey(key) {
  return 'op_' + key.replace('onepace.', '');
}

function validPreference(key, value) {
  if (value === null) return true; // A timestamped reset to the default.
  if (typeof value !== 'string' || !value || value.length > 32) return false;
  const name = key.replace('onepace.', '');
  switch (name) {
    case 'gridCols': return /^(?:[1-9]|10)$/.test(value);
    case 'accent': return Object.values(accentColors).includes(value);
    case 'audio': return ['Dub', 'Sub'].includes(value);
    case 'intro': return ['auto', 'manual', 'off'].includes(value);
    case 'caption-outline': return ['0', '100'].includes(value);
    case 'caption-alignment': return ['top', 'bottom'].includes(value);
    case 'caption-color': return /^#[a-f0-9]{6}$/i.test(value);
    case 'captions': case 'autoplay': case 'muted': case 'ambilight': case 'separateWatched':
      return ['on', 'off'].includes(value);
    default: {
      const input = name === 'speed' ? speedSlider : $(name);
      return input?.type === 'range' && Number(value) >= Number(input.min) && Number(value) <= Number(input.max);
    }
  }
}

function persistSettings(profile) {
  const serialized = JSON.stringify({ values: profile.values, pending: [...profile.pending] });
  if (serialized !== profile.serialized) {
    writeLocal(profile.cacheKey, serialized);
    profile.serialized = serialized;
  }
}

function mergeSettings(profile, metadata) {
  let changed = false;
  for (const key of profileKeys) {
    const entry = metadata?.[metadataKey(key)];
    if (!Array.isArray(entry) || entry.length !== 2 || !Number.isSafeInteger(entry[0]) ||
        entry[0] <= 0 || !validPreference(key, entry[1])) continue;
    const local = profile.values[key];
    if (local && local[0] > entry[0]) continue;
    if (local?.[1] !== entry[1]) changed = true;
    profile.values[key] = entry;
    profile.pending.delete(key);
  }
  return changed;
}

function useProfileSettings(user) {
  clearTimeout(profileSettings?.timer);
  profileSettings = null;
  if (user) {
    const cacheKey = 'onepace.settings.' + user.id;
    let saved;
    try { saved = JSON.parse(readLocal(cacheKey)); } catch {}
    const profile = profileSettings = { cacheKey, id: user.id, values: {}, pending: new Set() };
    for (const key of profileKeys) {
      const entry = saved?.values?.[key];
      if (Array.isArray(entry) && Number.isSafeInteger(entry[0]) && validPreference(key, entry[1])) {
        profile.values[key] = entry;
        if (Array.isArray(saved.pending) && saved.pending.includes(key)) profile.pending.add(key);
      }
    }
    mergeSettings(profile, user.user_metadata);
    // Give pre-sync device preferences the lowest priority on first sign-in.
    if (!saved && !Object.keys(profile.values).length) {
      for (const key of profileKeys) {
        let value = readLocal(key);
        if (key === 'onepace.caption-outline' && Number(value) > 0) value = '100';
        if (value === null || !validPreference(key, value)) continue;
        profile.values[key] = [1, value];
        profile.pending.add(key);
      }
    }
    persistSettings(profile);
    // Supabase holds an auth lock inside onAuthStateChange.
    profile.timer = setTimeout(syncSettings, 0);
  }
  applySettings();
}

function applySettings() {
  applyingSettings = true;
  try {
    const get = name => {
      const key = 'onepace.' + name;
      const value = readSetting(key);
      return validPreference(key, value) ? value : null;
    };
    const change = (input, value) => {
      const prop = input.type === 'checkbox' ? 'checked' : 'value';
      if (input[prop] === value) return;
      input[prop] = value;
      input.dispatchEvent(new Event('change'));
    };
    state.gridCols = savedColumns();
    state.separateWatched = get('separateWatched') !== 'off';
    applyAccent(get('accent'));
    for (const input of [...ambientRanges, ...captionInputs]) {
      input.value = get(input.id) ?? input.dataset.default ?? input.defaultValue;
    }
    preferences.ambilight = get('ambilight') === 'on';
    syncAmbilight();
    applyCaptionStyle();
    positionCaptionCues();
    change($('pref-intro'), get('intro') ?? 'manual');
    change($('pref-autoplay'), get('autoplay') !== 'off');
    change($('pref-audio'), get('audio') === 'Sub' ? 'Sub' : 'Dub');
    change(captionToggle, get('captions') === 'on');
    syncPreferenceControls();
    syncCaptionSettings();
    setPlaybackSpeed(Number(get('speed')) || 1);
    setVolumeBoost(Number(get('boost')) || 1);
    updateBoostUI();
    if (boostGainValue !== 1 && !video.paused && navigator.userActivation?.isActive) ensureBoostGraph();
    applySavedVolume();
    updateColumns();
    refreshContinueWatching();
  } finally {
    applyingSettings = false;
  }
}

async function syncSettings() {
  const profile = profileSettings;
  if (!profile || !navigator.onLine || !supabaseClient?.auth.getUser) return;
  if (profile.syncing) return profile.syncing;
  clearTimeout(profile.timer);
  profile.syncing = (async () => {
    try {
      const { data, error } = await supabaseClient.auth.getUser();
      if (profileSettings !== profile) return;
      if (error || data?.user?.id !== profile.id) throw error || new Error('Session changed');
      const metadata = data.user.user_metadata;
      if (mergeSettings(profile, metadata)) applySettings();
      const token = metadata?.anilistToken || null;
      setAniListToken(token === rejectedToken ? null : token);
      const patch = {};
      for (const key of profile.pending) patch[metadataKey(key)] = profile.values[key];
      if (profile.pending.size) {
        const result = await supabaseClient.auth.updateUser({ data: patch });
        if (result.error) throw result.error;
        if (profileSettings !== profile) return;
        // Leave edits made during the upload queued for the next request.
        for (const key of profile.pending) {
          if (profile.values[key] === patch[metadataKey(key)]) profile.pending.delete(key);
        }
      }
      profile.error = false;
    } catch {
      profile.error = true;
    } finally {
      profile.syncing = null;
      if (profileSettings === profile) {
        persistSettings(profile);
        renderSyncStatus();
        if (!profile.error && profile.pending.size) profile.timer = setTimeout(syncSettings, 450);
      }
    }
  })();
  return profile.syncing;
}

/* ============ Boot ============ */
let bootReady = false;
let starting = false;
let resolveInitialSession;
const initialSession = new Promise(resolve => { resolveInitialSession = resolve; });
async function prepareWatchRoute() {
  await initialSession;
  if (currentUser) await Promise.all([syncProgressFromDB(), syncSettings()]);
}

if (playerWorkers) registerPlayerWorker();
async function startApp() {
  if (!navigator.onLine) return showOfflineScreen();
  if (starting) return;
  starting = true;
  try {
    if (!state.data) await loadData();
    checkArcAvailability();
    // Give a direct watch URL a chance to restore this account's latest checkpoint.
    // A disconnected account service must not hold the player on the splash screen.
    const watchRoute = location.hash.startsWith('#/watch/') && supabaseClient;
    const session = watchRoute && Promise.race([prepareWatchRoute(), new Promise(resolve => setTimeout(resolve, 2500))]);
    if (location.hash.startsWith('#/watch/')) {
      const arc = state.data.arcs.find(a => a.season === Number(location.hash.split('/')[2]));
      await Promise.all([arc?.probe, session]);
    }
    if (!navigator.onLine) return showOfflineScreen();
    bootReady = true;
    hideOfflineScreen();
    applySavedVolume();
    
    router();
    if (restoreSettings) openSettings();
    hideSplash();
    if (currentUser && !watchRoute) syncProgressFromDB();
  } catch (err) {
    if (!navigator.onLine) return showOfflineScreen();
    hideOfflineScreen();
    console.error('Catalog startup failed', err);
    const splash = $('splash');
    splash.textContent = 'Could not load the episode catalog.';
    const retry = document.createElement('button');
    retry.className = 'btn btn-primary';
    retry.textContent = 'Retry';
    retry.onclick = () => location.reload();
    splash.append(retry);
  } finally {
    starting = false;
  }
}
startApp();

/* ============ Authentication & Sync ============ */
let authMode = 'signin';
const authModal = $('auth-modal');
const authForm = $('auth-form');
const authError = $('auth-error');
const authSuccess = $('auth-success');
const authTitle = $('auth-title');
const authSub = $('auth-sub');
const authSubmit = $('auth-submit');
const authToggleText = $('auth-toggle-text');
const authToggle = $('auth-toggle-btn');
const authReset = $('auth-reset-btn');
const authEmail = $('auth-email');
const authPassword = $('auth-password');
const authModes = {
  signin: ['Welcome Back', 'Sign in to sync your progress.', 'Sign In', "Don't have an account? ", 'Sign Up'],
  signup: ['Create Account', 'Sign up to sync your progress across devices.', 'Sign Up', 'Already have an account? ', 'Sign In'],
  reset: ['Reset Password', 'Enter your email address to receive a password reset link.', 'Send Reset Link', '', 'Back to Sign In'],
  recovery: ['Set a New Password', 'Choose a new password for your account.', 'Update Password', '', '']
};

function setAuthMode(mode) {
  authMode = mode;
  const [title, subtitle, submit, togglePrefix, toggleLabel] = authModes[mode];
  authTitle.textContent = title;
  authSub.textContent = subtitle;
  authSubmit.textContent = submit;
  authToggleText.firstChild.nodeValue = togglePrefix;
  authToggle.textContent = toggleLabel;
  authToggleText.classList.toggle('hidden', mode === 'recovery');
  authReset.classList.toggle('hidden', mode !== 'signin');
  authEmail.classList.toggle('hidden', mode === 'recovery');
  authEmail.disabled = mode === 'recovery';
  authPassword.classList.toggle('hidden', mode === 'reset');
  authPassword.disabled = mode === 'reset';
  authPassword.value = '';
  authPassword.placeholder = mode === 'recovery' ? 'New password' : 'Password';
  authPassword.setAttribute('aria-label', authPassword.placeholder);
  authPassword.autocomplete = mode === 'signin' ? 'current-password' : 'new-password';
  authError.classList.add('hidden');
  authSuccess.classList.add('hidden');
}

window.openAuthModal = function(mode = 'signin') {
  setAuthMode(mode);
  presentDialog(authModal);
  (mode === 'recovery' ? authPassword : authEmail).focus({ preventScroll: true });
};
window.closeAuthModal = function() {
  authPassword.value = '';
  dismissDialog(authModal);
  if (returnToSettings) {
    returnToSettings = false;
    openSettings();
  }
};
$('auth-close').addEventListener('click', closeAuthModal);
$('auth-backdrop').addEventListener('click', closeAuthModal);

authReset.addEventListener('click', () => openAuthModal('reset'));
authToggle.addEventListener('click', (e) => {
  e.preventDefault();
  openAuthModal(authMode === 'signin' ? 'signup' : 'signin');
});

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (authSubmit.disabled) return;
  const mode = authMode;
  const email = authEmail.value.trim();
  const password = authPassword.value;
  authSubmit.disabled = true;
  authError.classList.add('hidden');
  authSuccess.classList.add('hidden');
  
  try {
    if (!supabaseClient) throw new Error('Database connection error.');
    const auth = supabaseClient.auth;
    if (mode === 'reset') {
      const { error } = await auth.resetPasswordForEmail(email, {
        redirectTo: new URL('./', location.href).href
      });
      if (error) throw error;
      if (authMode !== mode) return;
      authSuccess.textContent = 'If an account exists for that email, you’ll receive a password reset link.';
      authSuccess.classList.remove('hidden');
      return;
    }
    if (mode === 'recovery') {
      const { error } = await auth.updateUser({ password });
      if (error) throw error;
      closeAuthModal();
      setAuthMode('signin');
      showToast('Password updated.');
      return;
    }
    const { data, error } = mode === 'signin'
      ? await auth.signInWithPassword({ email, password })
      : await auth.signUp({ email, password });
    if (error) throw error;
    if (authMode !== mode) return;
    if (mode === 'signup' && data.user?.identities?.length === 0) {
      throw new Error('This email is already registered. Please sign in.');
    }
    if (mode === 'signup' && !data.session) {
      authSuccess.textContent = 'Please check your email for a confirmation link!';
      authSuccess.classList.remove('hidden');
    } else {
      closeAuthModal();
    }
  } catch (error) {
    if (authMode === mode) {
      authError.textContent = error.message || 'Authentication failed. Please try again.';
      authError.classList.remove('hidden');
    }
  } finally {
    authSubmit.disabled = false;
  }
});

window.signOut = async function() {
  if (!supabaseClient) return;
  try {
    if (profileSettings?.pending.size) {
      await Promise.race([syncSettings(), new Promise(resolve => setTimeout(resolve, 2000))]);
    }
    const { error } = await supabaseClient.auth.signOut();
    if (error) throw error;
  } catch {
    showToast('Could not sign out. Try again.');
  }
};

let progressRead = 0;
let readingProgress;
async function syncProgressFromDB() {
  const userId = currentUser?.id;
  if (!userId || !supabaseClient || !state.data || !navigator.onLine) return;
  // Focus, pageshow and visibilitychange can all fire for the same resume.
  // Let a new read supersede a hung connection or an invalidated snapshot.
  if (readingProgress?.id === progressRead && Date.now() - readingProgress.started < 25000) {
    return readingProgress.promise;
  }
  const read = { id: ++progressRead, started: Date.now() };
  readingProgress = read;
  try {
    read.promise = readProgress(userId, read.id);
    return await read.promise;
  } finally {
    if (readingProgress === read) readingProgress = null;
  }
}

async function readProgress(userId, read) {
  const beforeRead = getCW();
  let rows;
  try {
    // Long histories can exceed the server's per-request row limit.
    const query = () => supabaseClient.from('user_progress').select('*', { count: 'exact' }).eq('user_id', userId);
    const { data, error, count } = await query();
    if (error) throw error;
    rows = data;
    if (count > rows.length) {
      rows = [];
      while (rows.length < count) {
        const page = await query().order('id').range(rows.length, rows.length + 999);
        if (page.error || !page.data?.length) throw page.error || new Error('Incomplete progress data');
        if (userId !== currentUser?.id || read !== progressRead) return;
        rows.push(...page.data);
      }
    }
  } catch (error) {
    if (userId === currentUser?.id && read === progressRead) {
      syncState.readError = true;
      renderSyncStatus();
      scheduleProgress();
    }
    console.error('Failed to fetch progress:', error);
    return;
  }
  if (userId !== currentUser?.id || read !== progressRead) return;
  if (!Array.isArray(rows)) return;
  syncState.checked = true;
  syncState.readError = false;

  const map = getCW();
  const historyChanged = mergeEarlierWatches(rows);
  let changed = mergeWatchRows(rows);
  if (changed || historyChanged) renderHistory();
  const remoteKeys = new Set();
  for (const row of rows) {
    if (row.lang !== 'Dub' && row.lang !== 'Sub') continue;
    const lang = catalogAudio(row.season, row.ep, row.lang);
    const key = cwKey(row.season, row.ep, lang);
    remoteKeys.add(key);
    const local = map[key];
    const lastWatched = Date.parse(row.updated_at) || 0;
    // Do not resurrect a removal confirmed while this read was in flight.
    if (!local && beforeRead[key] && beforeRead[key].lastWatched >= lastWatched) continue;
    if (local && (local.lastWatched > lastWatched ||
        (local.pending && local.lastWatched === lastWatched))) continue;
    const arc = state.data.arcs.find(a => a.season === Number(row.season));
    const ep = arc?.episodes.find(e => e.id === Number(row.ep) && e.lang === lang);
    if (!ep || row.time == null || !Number.isFinite(Number(row.time)) || row.time < 0) continue;
    const duration = Number(row.duration) || local?.duration ||
      (Number(row.time) > 1 ? ep.duration : null) || null;
    // An older app may already have this timestamp but no episode length.
    // Leave one-second "Up next" placeholders durationless.
    if (local?.synced && local.lastWatched === lastWatched &&
        local.duration === duration && Math.floor(local.time) === Number(row.time)) continue;
    changed = true;
    map[key] = {
      synced: true, season: arc.season, ep: ep.id, lang: ep.lang,
      title: ep.title, arcName: arc.name, poster: arc.poster,
      time: Number(row.time), duration, lastWatched,
      pct: duration ? Math.round(row.time / duration * 100) : 0
    };
  }
  for (const [key, previous] of Object.entries(beforeRead)) {
    if (previous.synced && !previous.pending && !remoteKeys.has(key) &&
        !map[key]?.pending && map[key]?.lastWatched === previous.lastWatched) {
      delete map[key];
      changed = true;
    }
  }
  if (changed) {
    setCW(map);
    refreshContinueWatching();
  }
  renderSyncStatus(map);
  await flushProgress();
}

function refreshContinueWatching(availabilityChanged = false) {
  if (!state.data) return;
  const position = libraryPosition();
  if (!position) return;
  if (position.route === '#/') {
    renderHome();
  } else {
    const arc = state.currentArc;
    if (availabilityChanged) {
      $('arc-availability').innerHTML = arcAvailability(arc);
      setLangFilter(arc.season, position.filter || 'all');
    }
    refreshWatchControls(arc, watchedEpisodes());
    if (!modal.classList.contains('hidden')) openEpisode(modalBody.dataset.ep, modalBody.dataset.lang, modalBody.dataset.audio);
  }
  restorePosition(position);
}

setInterval(() => {
  if (!document.hidden) syncSettings();
  if (navigator.onLine && !document.hidden && !location.hash.startsWith('#/watch')) syncProgressFromDB();
}, 10000);
window.addEventListener('focus', () => {
  if (!document.hidden) syncSettings();
  if (!document.hidden && overlay.classList.contains('hidden')) syncProgressFromDB();
});
window.addEventListener('offline', () => {
  progressRead++;
  renderSyncStatus();
  // Already-buffered video can keep playing without a connection.
  if (overlay.classList.contains('hidden')) {
    if (!$('offline-screen')) rememberLibrary();
    showOfflineScreen();
  } else if (mediaAttempt && !$('player-error').classList.contains('hidden')) {
    mediaAttempt.needsConnection = true;
  }
});
function reconnectApp() {
  if (!navigator.onLine) return;
  syncSettings();
  if (!bootReady) return startApp();
  resumeMediaConnection();
  if (checkingArcs) checkingArcs.then(checkArcAvailability);
  else checkArcAvailability();
  if ($('offline-screen')) {
    hideOfflineScreen();
    // Back from the player can return to the same DOM with a different
    // active arc or new progress. Finish that navigation before taking taps.
    if (!routePending && app.dataset.route === (location.hash || '#/')) {
      updateColumns();
      restorePosition(history.state?.library);
    } else router();
  }
  aniListRetryAt = 0;
  resumeAniListSync();
  renderSyncStatus();
  syncProgressFromDB();
}
window.addEventListener('online', reconnectApp);
window.addEventListener('pageshow', event => {
  if (event.persisted) {
    if (navigator.onLine) reconnectApp();
    else if (overlay.classList.contains('hidden')) showOfflineScreen();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopMonitoringPlayback();
    if (!$('offline-screen')) rememberLibrary();
    if (profileSettings?.pending.size) syncSettings();
    saveProgress();
    flushProgress();
  } else if (!navigator.onLine && overlay.classList.contains('hidden')) {
    showOfflineScreen();
  } else if (navigator.onLine && $('offline-screen')) {
    reconnectApp();
  } else {
    resumeMediaConnection();
    syncSettings();
    syncProgressFromDB();
  }
});
window.addEventListener('pagehide', () => {
  stopMonitoringPlayback();
  if (!$('offline-screen')) rememberLibrary();
  if (profileSettings?.pending.size) syncSettings();
  saveProgress();
  flushProgress();
});

if (supabaseClient) {
  supabaseClient.auth.onAuthStateChange((event, session) => {
    resolveInitialSession();
    const previousUserId = currentUser?.id;
    currentUser = session?.user || null;
    if (previousUserId !== currentUser?.id) {
      storeDuration = true;
      progressRead++;
      syncState = {};
      closeHistory();
      closeModal();
    }
    if (event === 'PASSWORD_RECOVERY' && currentUser) openAuthModal('recovery');
    if (event === 'SIGNED_OUT' && authMode === 'recovery') {
      openAuthModal('reset');
      authError.textContent = 'Your recovery session ended. Request a new reset link.';
      authError.classList.remove('hidden');
    }
    
    if (previousUserId !== currentUser?.id) {
      // Never attribute a running episode to a different account.
      if (previousUserId && !overlay.classList.contains('hidden')) {
        savedPlaybackStart = false;
        closePlayer();
      }
      lastSample = null;
      replay = null;
      useProfileSettings(currentUser);
      setAniListToken(null);
    }
    const token = currentUser?.user_metadata?.anilistToken || null;
    setAniListToken(token === rejectedToken ? null : token);
    if (pendingLink && (currentUser || event === 'INITIAL_SESSION')) {
      const link = pendingLink;
      pendingLink = null;
      if (link.userId === currentUser?.id && link.token) {
        // Wait for the auth callback to release its lock.
        setTimeout(() => saveAniListLink(link.userId, link.token), 0);
      } else showToast('Sign back into the original profile to connect AniList.');
    }
    if (currentUser && !video.paused) checkEpisodeCompletion();

    renderNav();
    if (event === 'SIGNED_IN' || event === 'INITIAL_SESSION' || event === 'PASSWORD_RECOVERY') {
      if (bootReady) {
        setTimeout(syncProgressFromDB, 0);
      }
    }
  });
}

function hideSplash() {
  const s = document.getElementById('splash');
  if (!s) return;
  s.classList.add('out');
  setTimeout(() => s.remove(), 600);
}

/* ============ Sync Feature ============ */
function cancelAniListLookup() {
  syncSelection = null;
  aniListLookup?.abort();
  aniListLookup = null;
}
$('sync-input').addEventListener('input', () => {
  cancelAniListLookup();
  $('sync-anilist-status').textContent = '';
  $('sync-result').textContent = '';
});
function openSyncModal(origin) {
  $('sync-anilist').classList.toggle('hidden', !state.anilistToken);
  presentDialog($('sync-modal'), origin);
  if (state.anilistToken) {
    $('sync-modal').querySelector('.modal-close').focus({ preventScroll: true });
    findAniListEpisode();
  } else $('sync-input').focus({ preventScroll: true });
}
function closeSyncModal() {
  cancelAniListLookup();
  $('sync-anilist-status').textContent = '';
  $('sync-input').value = '';
  $('sync-result').textContent = '';
  dismissDialog($('sync-modal'));
}
$('sync-close').addEventListener('click', closeSyncModal);
$('sync-backdrop').addEventListener('click', closeSyncModal);

async function findAniListEpisode() {
  const token = state.anilistToken;
  if (!token || aniListLookup) return;

  const lookup = new AbortController();
  aniListLookup = lookup;
  const status = $('sync-anilist-status');
  status.textContent = 'Checking AniList…';
  $('sync-result').textContent = '';

  let progress;
  try {
    const res = await requestAniList(token, `query ($mediaId: Int!) {
      Media(id: $mediaId, type: ANIME) {
        mediaListEntry { progress }
      }
    }`, { mediaId: ONE_PIECE_ANILIST_ID }, lookup.signal);
    const json = await res.json();
    if (lookup.signal.aborted || token !== state.anilistToken) return;
    if (!res.ok || json.errors?.length || !json.data?.Media) {
      status.textContent = res.status === 401 || res.status === 403
        ? 'Reconnect AniList in Settings and try again.'
        : 'Could not load AniList progress. Try again or enter an episode number.';
      return;
    }
    progress = json.data.Media.mediaListEntry?.progress;
  } catch {
    if (!lookup.signal.aborted) {
      status.textContent = 'Could not load AniList progress. Try again or enter an episode number.';
    }
    return;
  } finally {
    if (aniListLookup === lookup) aniListLookup = null;
  }

  if (!Number.isInteger(progress) || progress <= 0) {
    status.textContent = 'You have no One Piece episodes logged on AniList.';
    return;
  }
  $('sync-input').value = progress;
  findSyncEpisode(true);
  status.textContent = `AniList has you at One Piece episode ${progress}.`;
}

function findSyncEpisode(fromAniList = false) {
  cancelAniListLookup();
  $('sync-anilist-status').textContent = '';
  const input = document.getElementById('sync-input').value;
  const num = Number(input);
  const resultDiv = document.getElementById('sync-result');
  if (!Number.isSafeInteger(num) || num <= 0) {
    resultDiv.innerHTML = `<div style="color: var(--blue);">Please enter a valid episode number.</div>`;
    return;
  }
  
  // Primary coverage wins over a flash-forward or recap in another cut.
  const catalog = state.data.arcs.flatMap(arc => sortedEps(arc, 'all').map(ep => ({ arc, ep })));
  let match;
  for (const entry of catalog) {
    const ranges = animeRanges(entry.ep.anime);
    const part = ranges.findIndex(([start, end]) => num >= start && num <= end);
    if (part < 0) continue;
    if (!match) match = entry;
    if (part === 0) {
      match = entry;
      break;
    }
  }

  if (!fromAniList) $('sync-input').blur();
  if (match) {
    const bounds = animeRanges(match.ep.anime).map(([, end]) => end);
    const end = fromAniList ? getAniListEpisodeProgress(match.arc, match.ep) : Math.max(...bounds);
    const next = num >= end ? catalog[catalog.indexOf(match) + 1] : null;
    if (next && next.arc !== match.arc) prioritizeProbe(next.arc);
    prioritizeProbe(match.arc);
    syncSelection = { match, next, fromAniList };
    renderSyncSelection();
  } else {
    const arc = state.data.arcs.find(a => animeRanges(a.anime).some(([start, end]) => num >= start && num <= end));
    if (arc) {
      resultDiv.textContent = `Episode ${num} is in ${arc.name}. An exact One Pace cut is unavailable.`;
      return;
    }
    resultDiv.innerHTML = `
      <div style="color: var(--text-dim); font-size: 14px; text-align: center; padding: 24px; background: rgba(255,255,255,0.03); border-radius: 8px; border: 1px solid var(--border);">
        Unfortunately no One Pace episode has been released to cover episode ${num} at the moment.<br><br>
        <span style="color: var(--text);">Watch One Piece instead.</span>
      </div>`;
  }
}

// Probes can finish after a lookup. Keep the result current without making a
// second AniList request, changing the user's input or hiding their status.
function renderSyncSelection() {
  const { match, next, fromAniList } = syncSelection;
  const highlightNext = fromAniList && Boolean(next?.ep.url);
  function playButton({ arc, ep }, label, primary) {
    const style = primary ? 'btn-primary' : 'btn-secondary';
    if (arc.availability === 'unknown') {
      return `<button class="btn ${style}" onclick="retryAvailability(${arc.season})">Retry connection</button>`;
    }
    return `<button class="btn ${style}" onclick="closeSyncModal(); playEpisode(${arc.season}, ${ep.ep}, '${ep.lang}', true)" ${ep.url ? '' : 'disabled'}>
      ${ep.url ? '▶ ' + label : availabilityLabel(arc) || 'Video unavailable'}
    </button>`;
  }
  const showNext = next?.ep.url || (next && next.arc !== match.arc && ['checking', 'unknown'].includes(next.arc.availability));
  const nextArc = next && next.arc !== match.arc ? esc(next.arc.name) + ' · ' : '';
  $('sync-result').innerHTML = `
    <div class="cw-card">
      <div class="cw-thumb"><img src="${esc(match.arc.poster)}" alt=""></div>
      <div class="cw-body">
        <div class="cw-arc">${esc(match.arc.name)}</div>
        <div class="cw-title">${esc(match.ep.title)}</div>
        <div class="sync-coverage">Covers anime eps: ${esc(match.ep.anime)}</div>
        ${playButton(match, 'Play Episode ' + match.ep.ep, !highlightNext)}
        ${showNext ? playButton(next, `Play Next Episode (${nextArc}${next.ep.ep})`, highlightNext) : ''}
      </div>
    </div>`;
}
