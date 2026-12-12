const app = document.getElementById('app');
const navLinks = document.getElementById('nav-links');
const modal = document.getElementById('ep-modal');
const modalBody = document.getElementById('modal-body');
const overlay = document.getElementById('player-overlay');
const video = document.getElementById('video');
const CW_KEY = 'onepace.continueWatching';
const CW_SYNC_INTERVAL = 1000;
const VOL_KEY = 'onepace.volume';
const state = {
  data: null,
  playlist: [],
  index: 0,
  currentArc: null,
  prevHash: null,
  viewMode: localStorage.getItem('viewMode') || 'grid',
  gridCols: localStorage.getItem('gridCols') || 'auto',
  anilistToken: localStorage.getItem('anilist.token') || null,
  anilistUser: null
};
try {
  state.viewMode = localStorage.getItem('viewMode') || 'grid';
  state.gridCols = localStorage.getItem('gridCols') || 'auto';
} catch {}

window.setViewMode = function(mode) {
  state.viewMode = mode;
  try { localStorage.setItem('viewMode', mode); } catch {}
  updateViewControls('arc');
  updateViewControls('ep');
  document.querySelectorAll('.view-btn').forEach(b => {
    if (b.dataset.view === mode) b.classList.add('active');
    else b.classList.remove('active');
  });
  document.querySelectorAll('.cols-select').forEach(s => s.disabled = mode === 'list');
};

window.setGridCols = function(cols) {
  state.gridCols = cols;
  try { localStorage.setItem('gridCols', cols); } catch {}
  updateViewControls('arc');
  updateViewControls('ep');
  document.querySelectorAll('.cols-select').forEach(s => s.value = cols);
};

function updateViewControls(type) {
  const container = document.getElementById(type + '-grid');
  if (!container) return;
  container.className = type + '-grid ' + state.viewMode + '-view';
  if (state.viewMode === 'grid' && state.gridCols !== 'auto') {
    container.style.setProperty('--cols', state.gridCols);
  } else {
    container.style.removeProperty('--cols');
  }
}

// Supabase Init
const supabaseUrl = 'https://bdunmrvqcjdbpjozljyh.supabase.co';
const supabaseKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImJkdW5tcnZxY2pkYnBqb3psanloIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODYzMTcwODcsImV4cCI6MjEwMTg5MzA4N30.wFO7Uhv1YVvwY9aGGGBx_eNMnUe27GlwwYa7AGZsVjA';
const supabaseClient = window.supabase ? window.supabase.createClient(supabaseUrl, supabaseKey) : null;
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

async function loadData() {
  const res = await fetch('data.json');
  state.data = await res.json();
}

/* ============ Continue watching persistence ============ */
function progressStorageKey() {
  return currentUser ? CW_KEY + '.' + currentUser.id : CW_KEY + '.guest';
}
function getCW() {
  try {
    const key = progressStorageKey();
    const saved = localStorage.getItem(key);
    if (saved) return JSON.parse(saved);
    // Older clients used one device-wide cache. Keep it local until playback resumes.
    const legacy = localStorage.getItem(CW_KEY);
    if (legacy) {
      const map = JSON.parse(legacy);
      for (const item of Object.values(map)) {
        if (item.duration === 1000 && item.pct === 0) item.duration = null;
        item.legacy = true;
      }
      setCW(map);
      localStorage.removeItem(CW_KEY);
      return map;
    }
  } catch {}
  return {};
}
function setCW(map) {
  try { localStorage.setItem(progressStorageKey(), JSON.stringify(map)); } catch {}
}
function cwKey(arcSeason, ep, lang) { return `${arcSeason}:${ep}:${lang}`; }
function isClearedProgress(item) {
  return item.time === 0 || (item.duration > 0 && item.time >= item.duration - 10);
}
function isInProgress(item) {
  return item.time > 0 && !isClearedProgress(item) &&
    state.data.arcs.find(arc => arc.season === Number(item.season))
      ?.episodes.some(ep => ep.ep === Number(item.ep) && ep.lang === item.lang && ep.url);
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

/* ============ Home ============ */
function renderHome() {
  const arcs = state.data.arcs;
  const cwMap = getCW();
  const cwItems = Object.values(cwMap)
    .filter(isInProgress)
    .sort((a, b) => (b.lastWatched || 0) - (a.lastWatched || 0))
    .filter((it, i, arr) => arr.findIndex(x => x.season === it.season && x.ep === it.ep) === i);

  let html = '<div class="wrap">';

  if (cwItems.length) {
    html += `<h2 class="section-title">Continue Watching</h2>
      <div class="cw-strip">
        ${cwItems.map(it => `
          <div class="cw-card" onclick="playEpisode(${it.season}, ${it.ep}, '${it.lang}', true)">
            <button class="cw-remove" title="Remove from Continue Watching" onclick="event.stopPropagation(); removeCW(${it.season}, ${it.ep}, '${it.lang}')">✕</button>
            <div class="cw-thumb">
              <img src="${esc(it.poster)}" alt="" loading="lazy" />
              <div class="cw-play">▶</div>
              <div class="cw-progress"><div class="cw-progress-fill" style="width:${it.pct}%"></div></div>
            </div>
            <div class="cw-body">
              <div class="cw-arc">${esc(it.arcName)}</div>
              <div class="cw-title">EP ${String(it.ep).padStart(2, '0')} · ${esc(it.title)}</div>
              <div class="cw-time">${fmt(it.time)}/${it.duration ? fmt(it.duration) : '--:--'}</div>
            </div>
          </div>`).join('')}
      </div>`;
  }

  html += `<h2 class="section-title">All Arcs</h2>
    <p class="section-sub">${arcs.length} arcs · ${totalEps()} episodes</p>
    <div class="search-wrap" style="display: flex; gap: 12px; align-items: center; justify-content: space-between; flex-wrap: wrap;">
      <input class="search-input" type="text" id="arc-search" placeholder="Search arcs..." autocomplete="off" />
      <div class="view-controls" style="display: flex; gap: 8px; align-items: center;">
        <div class="view-toggle" style="display: flex; background: var(--bg-3); border-radius: 8px; overflow: hidden; border: 1px solid var(--border);">
          <button class="nav-btn view-btn ${state.viewMode === 'grid' ? 'active' : ''}" data-view="grid" onclick="setViewMode('grid')" style="border-radius: 0; padding: 6px 12px; font-size: 12px;">Grid</button>
          <button class="nav-btn view-btn ${state.viewMode === 'list' ? 'active' : ''}" data-view="list" onclick="setViewMode('list')" style="border-radius: 0; padding: 6px 12px; font-size: 12px;">List</button>
        </div>
        <select class="cols-select search-input" style="width: auto; padding: 5px 10px; font-size: 12px; border-radius: 8px;" onchange="setGridCols(this.value)" ${state.viewMode === 'list' ? 'disabled' : ''}>
          <option value="auto" ${state.gridCols === 'auto' ? 'selected' : ''}>Auto</option>
          <option value="2" ${state.gridCols === '2' ? 'selected' : ''}>2 Cols</option>
          <option value="3" ${state.gridCols === '3' ? 'selected' : ''}>3 Cols</option>
          <option value="4" ${state.gridCols === '4' ? 'selected' : ''}>4 Cols</option>
          <option value="5" ${state.gridCols === '5' ? 'selected' : ''}>5 Cols</option>
          <option value="6" ${state.gridCols === '6' ? 'selected' : ''}>6 Cols</option>
          <option value="7" ${state.gridCols === '7' ? 'selected' : ''}>7 Cols</option>
          <option value="8" ${state.gridCols === '8' ? 'selected' : ''}>8 Cols</option>
          <option value="9" ${state.gridCols === '9' ? 'selected' : ''}>9 Cols</option>
          <option value="10" ${state.gridCols === '10' ? 'selected' : ''}>10 Cols</option>
        </select>
      </div>
    </div>
    <div class="arc-grid ${state.viewMode}-view" id="arc-grid">
      ${arcs.map(a => {
        const d = a.episodes.filter(e => e.lang === 'Dub').length;
        const s = a.episodes.filter(e => e.lang === 'Sub').length;
        const lang = `${uniqueEps(a)} Episodes · ${d} Dub · ${s} Sub`;
        return `
        <div class="arc-card" onclick="location.hash='#/arc/${a.season}'">
          <img class="arc-poster" src="${esc(a.poster)}" alt="${esc(a.name)}" loading="lazy" />
          <div class="arc-meta">
            <div class="arc-name">${esc(a.name)}</div>
            <div class="arc-sub">${lang}</div>
          </div>
        </div>`;
      }).join('')}
    </div>
  </div>`;

  app.innerHTML = html;
  const searchInput = document.getElementById('arc-search');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      const q = searchInput.value.toLowerCase().trim();
      document.querySelectorAll('.arc-card').forEach(card => {
        const name = card.querySelector('.arc-name')?.textContent.toLowerCase() || '';
        card.style.display = name.includes(q) ? '' : 'none';
      });
    });
  }
}

function totalEps() {
  return state.data.arcs.reduce((n, a) => n + a.episodes.length, 0);
}

function uniqueEps(arc) {
  return new Set(arc.episodes.map(e => e.ep)).size;
}

/* ============ Arc detail ============ */
function renderArc(season) {
  const arc = state.data.arcs.find(a => a.season === Number(season));
  if (!arc) { location.hash = '#/'; return; }

  const dub = arc.episodes.filter(e => e.lang === 'Dub');
  const sub = arc.episodes.filter(e => e.lang === 'Sub');
  const hasBoth = dub.length > 0 && sub.length > 0;
  const list = sortedEps(arc, 'all');

  // find continue-watching progress for this arc
  const cwMap = getCW();
  const cwInArc = Object.values(cwMap)
    .filter(it => Number(it.season) === arc.season && isInProgress(it))
    .sort((a, b) => (b.lastWatched || 0) - (a.lastWatched || 0));
  const resume = cwInArc[0];

  app.innerHTML = `
    <div class="wrap">
      <div class="arc-hero" style="background-image: url('${esc(arc.poster)}')">
        <div class="arc-hero-content">
          <img class="arc-banner-poster" src="${esc(arc.poster)}" alt="${esc(arc.name)}" />
          <div class="arc-banner-info">
            <div class="arc-banner-number">Arc ${arc.number} · Season ${arc.season}</div>
            <h1 class="arc-banner-title">${esc(arc.name)}</h1>
            <div class="arc-stats-line"><b>${uniqueEps(arc)}</b> Episodes · <b>${dub.length}</b> Dub · <b>${sub.length}</b> Sub</div>
            <p class="arc-banner-overview">${esc(arc.overview)}</p>
            ${resume ? `
              <button class="btn btn-primary cw-resume" onclick="playEpisode(${resume.season}, ${resume.ep}, '${resume.lang}', true)">
                ▶ Continue Watching · EP ${String(resume.ep).padStart(2, '0')} · ${fmt(resume.time)}
              </button>` : ''}
          </div>
        </div>
      </div>

      <div style="display: flex; gap: 12px; align-items: center; justify-content: space-between; flex-wrap: wrap; margin-bottom: 14px;">
        <h2 class="section-title" style="margin: 0;">Episodes</h2>
        <div class="view-controls" style="display: flex; gap: 8px; align-items: center;">
          <div class="view-toggle" style="display: flex; background: var(--bg-3); border-radius: 8px; overflow: hidden; border: 1px solid var(--border);">
            <button class="nav-btn view-btn ${state.viewMode === 'grid' ? 'active' : ''}" data-view="grid" onclick="setViewMode('grid')" style="border-radius: 0; padding: 6px 12px; font-size: 12px;">Grid</button>
            <button class="nav-btn view-btn ${state.viewMode === 'list' ? 'active' : ''}" data-view="list" onclick="setViewMode('list')" style="border-radius: 0; padding: 6px 12px; font-size: 12px;">List</button>
          </div>
          <select class="cols-select search-input" style="width: auto; padding: 5px 10px; font-size: 12px; border-radius: 8px;" onchange="setGridCols(this.value)" ${state.viewMode === 'list' ? 'disabled' : ''}>
            <option value="auto" ${state.gridCols === 'auto' ? 'selected' : ''}>Auto</option>
            <option value="2" ${state.gridCols === '2' ? 'selected' : ''}>2 Cols</option>
            <option value="3" ${state.gridCols === '3' ? 'selected' : ''}>3 Cols</option>
            <option value="4" ${state.gridCols === '4' ? 'selected' : ''}>4 Cols</option>
            <option value="5" ${state.gridCols === '5' ? 'selected' : ''}>5 Cols</option>
            <option value="6" ${state.gridCols === '6' ? 'selected' : ''}>6 Cols</option>
            <option value="7" ${state.gridCols === '7' ? 'selected' : ''}>7 Cols</option>
            <option value="8" ${state.gridCols === '8' ? 'selected' : ''}>8 Cols</option>
            <option value="9" ${state.gridCols === '9' ? 'selected' : ''}>9 Cols</option>
            <option value="10" ${state.gridCols === '10' ? 'selected' : ''}>10 Cols</option>
          </select>
        </div>
      </div>
      
      ${hasBoth ? `
        <div class="filters" style="margin-bottom: 14px;">
          <button class="filter-btn active" data-lang="all" onclick="setLangFilter(${arc.season},'all')">All</button>
          <button class="filter-btn" data-lang="Dub" onclick="setLangFilter(${arc.season},'Dub')">Dub</button>
          <button class="filter-btn" data-lang="Sub" onclick="setLangFilter(${arc.season},'Sub')">Sub</button>
        </div>` : ''}
      <div class="ep-grid ${state.viewMode}-view" id="ep-grid">${episodesHTML(list, arc)}</div>
    </div>
  `;
  state.currentArc = arc;
  
  setTimeout(() => {
    updateViewControls('ep');
  }, 0);
}

function sortedEps(arc, lang) {
  let list = arc.episodes.slice();
  if (lang === 'all') {
    // show each episode once, prefer Dub when both exist
    const seen = {};
    list.sort((a, b) => a.ep - b.ep || (a.lang === 'Dub' ? -1 : 1));
    return list.filter(e => {
      if (seen[e.ep]) return false;
      seen[e.ep] = true;
      return true;
    });
  }
  list = list.filter(e => e.lang === lang);
  return list.sort((a, b) => a.ep - b.ep);
}

function episodesHTML(list, arc) {
  if (!list.length) return '<div class="empty">No episodes in this language.</div>';
  arc = arc || state.currentArc;
  return list.map(e => {
    const both = arc && arc.episodes.some(x => x.ep === e.ep && x.lang !== e.lang);
    const langLabel = both ? 'Dub/Sub' : e.lang;
    const langClass = both ? 'both' : (e.lang === 'Dub' ? 'dub' : 'sub');
    return `
    <div class="ep-card" onclick="openEpisode(${e.ep}, '${e.lang}')">
      <div class="ep-num">${String(e.ep).padStart(2, '0')}</div>
      <div class="ep-body">
        <div class="ep-title">${esc(e.title)}</div>
        <div class="ep-tags">
          <span class="tag tag-${langClass}">${langLabel}</span>
          ${e.filler ? '<span class="tag tag-filler">Filler</span>' : ''}
          ${e.alt ? '<span class="tag tag-alt">Alt</span>' : ''}
          ${e.url ? '' : '<span class="tag">Video unavailable</span>'}
        </div>
      </div>
      ${e.url ? '<div class="ep-play">▶</div>' : ''}
    </div>`;
  }).join('');
}

function setLangFilter(season, lang) {
  const arc = state.data.arcs.find(a => a.season === Number(season));
  document.getElementById('ep-grid').innerHTML = episodesHTML(sortedEps(arc, lang), arc);
  document.querySelectorAll('.filter-btn').forEach(b => b.classList.toggle('active', b.dataset.lang === lang));
}

/* ============ Episode overview modal ============ */
function openEpisode(ep, lang) {
  const arc = state.currentArc;
  const e = arc.episodes.find(x => x.ep === Number(ep) && x.lang === lang);
  if (!e) return;
  const sibling = arc.episodes.find(x => x.ep === Number(ep) && x.lang !== lang);

  const langBtns = sibling ? `
    <button class="btn ${lang === 'Dub' ? 'btn-primary' : 'btn-secondary'}" onclick="openEpisode(${ep},'Dub')">Dub</button>
    <button class="btn ${lang === 'Sub' ? 'btn-primary' : 'btn-secondary'}" onclick="openEpisode(${ep},'Sub')">Sub</button>` :
    `<span class="tag tag-${e.lang === 'Dub' ? 'dub' : 'sub'}" style="align-self:center;padding:6px 12px;">${e.lang}</span>`;

  modalBody.innerHTML = `
    <div class="ep-modal-hero">
      <img class="ep-modal-poster" src="${esc(arc.poster)}" alt="" />
      <div class="ep-modal-meta">
        <div class="ep-modal-arc">${esc(arc.name)} · Episode ${String(ep).padStart(2, '0')}</div>
        <h2 class="ep-modal-title">${esc(e.title)}</h2>
        <div class="ep-modal-lang">${lang} audio${e.filler ? ' · Filler' : ''}${e.alt ? ' · Alt' : ''}</div>
      </div>
    </div>
    <div class="ep-modal-desc-label">Overview</div>
    <div class="ep-modal-desc">${esc(e.description) || '<i>No synopsis available for this episode.</i>'}</div>
    ${(e.anime || e.manga) ? `
      <div class="ep-modal-desc-label">Adapts</div>
      <div class="ep-modal-adapts">
        ${e.anime ? `<div class="adapt-row"><span class="adapt-icon">🎬</span> Anime Episodes: <b>${esc(e.anime)}</b></div>` : ''}
        ${e.manga ? `<div class="adapt-row"><span class="adapt-icon">📖</span> Manga Chapters: <b>${esc(e.manga)}</b></div>` : ''}
      </div>` : ''}
    <div class="ep-modal-actions">
      <button class="btn btn-primary" onclick="playFromModal(${ep},'${lang}')" ${e.url ? "" : "disabled"}>${e.url ? "▶ Play" : "Video unavailable"}</button>
      ${langBtns}
    </div>
  `;
  modal.classList.remove('hidden');
}

function playFromModal(ep, lang) {
  closeModal();
  playEpisode(state.currentArc.season, ep, lang);
}

function closeModal() { modal.classList.add('hidden'); }

/* ============ Player ============ */
const INTRO_END_BY_SEASON = new Map([
  [21, 150], // Thriller Bark
  [22, 150], // Sabaody Archipelago
  [23, 150], // Amazon Lily
  [24, 150], // Impel Down
]);
const INTRO_END_BY_EPISODE = new Map([
  ['24:1', 212], // Impel Down, episode 1
]);

function updateSkipIntro() {
  const season = state.currentArc?.season;
  const episode = state.playlist[state.index]?.ep;
  const introEnd = INTRO_END_BY_EPISODE.get(`${season}:${episode}`) ?? INTRO_END_BY_SEASON.get(season);
  const available = video.currentTime < introEnd && introEnd < video.duration;
  $('btn-skip-intro').classList.toggle('hidden', !available);
  return available ? introEnd : null;
}

function playEpisode(season, ep, lang, resume) {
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
    flushProgress();
  }
  state.currentArc = arc;
  state.playlist = sortedEps(playable, 'all');
  state.index = state.playlist.findIndex(episode => episode.ep === target.ep);
  state.playlist[state.index] = target;
  state.resumeFrom = resume ? getCW()[cwKey(arc.season, target.ep, target.lang)] : null;
  openPlayer();
}

function openPlayer() {
  overlay.classList.remove('hidden');
  overlay.classList.remove('controls-hidden');
  playerInfo.classList.remove('showing');
  const ep = state.playlist[state.index];
  video.src = ep.url;
  updatePlayerUI();
  bufferEl.style.width = '0%';
  setProgressUI(0);
  showLoading();
  const saved = state.resumeFrom;
  const onReady = () => {
    if (saved && saved.time > 3 && saved.time < (video.duration || 999999) - 5) {
      video.currentTime = saved.time;
      updateSkipIntro();
    }
    video.play();
    video.oncanplay = null;
  };
  video.oncanplay = onReady;
  video.load();
  document.body.style.overflow = 'hidden';
  resetIdleTimer();
  // reflect /watch in the url
  const want = `#/watch/${state.currentArc.season}/${ep.ep}/${ep.lang}`;
  if (location.hash !== want) {
    if (!location.hash.startsWith('#/watch/')) state.prevHash = location.hash || '#/';
    location.hash = want;
  }
}

let bufferingTimer;
function showLoading() {
  clearTimeout(bufferingTimer);
  const l = $('player-loading');
  if (l) l.classList.remove('hidden');
}
function hideLoading() {
  clearTimeout(bufferingTimer);
  const l = $('player-loading');
  if (l) l.classList.add('hidden');
}

function updatePlayerUI() {
  clearScrubPreviews();
  closeEpisodePicker();
  savedPlaybackStart = false;
  lastSample = null;
  endSpeedHold();
  clearTouchGesture();
  clearTimeout(playerClickTimer);
  $('btn-skip-intro').classList.add('hidden');
  $('btn-next-arc').classList.add('hidden');
  const arc = state.currentArc;
  const ep = state.playlist[state.index];
  state.aniListEpisodeProgress = getAniListEpisodeProgress(arc, ep);
  $('player-title').textContent = `${arc.name} — EP ${String(ep.ep).padStart(2, '0')}${ep.alt ? ' (Alt)' : ''}${ep.filler ? ' (Filler)' : ''} · ${ep.title}`;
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

function closePlayer() {
  clearScrubPreviews();
  closeEpisodePicker();
  saveProgress();
  flushProgress();
  clearTimeout(idleTimer);
  clearTimeout(playerClickTimer);
  endSpeedHold();
  clearTouchGesture();
  playerInfo.classList.remove('showing');
  overlay.classList.add('hidden');
  overlay.classList.remove('controls-hidden');
  video.pause();
  if (navigator.mediaSession) navigator.mediaSession.metadata = null;
  video.oncanplay = null;
  video.removeAttribute('src');
  video.load();
  document.body.style.overflow = '';
  if (document.fullscreenElement) document.exitFullscreen();
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  if (location.hash.startsWith('#/watch')) location.hash = state.prevHash || '#/';
}

function playIndex(i) {
  if (i < 0 || i >= state.playlist.length) return;
  saveProgress();
  flushProgress();
  state.index = i;
  video.oncanplay = null;
  video.src = state.playlist[i].url;
  bufferEl.style.width = '0%';
  setProgressUI(0);
  showLoading();
  video.load();
  video.play();
  updatePlayerUI();
  const epData = state.playlist[i];
  const want = `#/watch/${state.currentArc.season}/${epData.ep}/${epData.lang}`;
  if (location.hash !== want) location.hash = want;
}

function togglePlay() { if (video.paused) video.play(); else video.pause(); }

let progressTimer;
let writingProgress = false;
let storeDuration = true;

function scheduleProgress() {
  if (!currentUser || progressTimer) return;
  progressTimer = setTimeout(flushProgress, CW_SYNC_INTERVAL);
}

async function writeCheckpoint(userId, item) {
  const key = { user_id: userId, season: item.season, ep: item.ep, lang: item.lang };
  const updatedAt = new Date(item.lastWatched).toISOString();
  const table = supabaseClient.from('user_progress');
  if (isClearedProgress(item)) {
    const { error } = await table.delete().match(key).or('updated_at.is.null,updated_at.lte.' + updatedAt);
    if (error) throw error;
    return;
  }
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
    // A delayed write from an offline device must not replace a newer checkpoint.
    const { error } = await table.update(values).match(key).or('updated_at.is.null,updated_at.lt.' + updatedAt);
    if (error) throw error;
  }
}

async function flushProgress() {
  clearTimeout(progressTimer);
  progressTimer = null;
  const userId = currentUser?.id;
  if (writingProgress || !userId || !supabaseClient) return;
  writingProgress = true;
  try {
    for (const [key, item] of Object.entries(getCW())) {
      if (currentUser?.id !== userId) break;
      if (!item.pending) continue;
      await writeCheckpoint(userId, item);
      if (currentUser?.id !== userId) break;
      const map = getCW();
      if (map[key]?.lastWatched === item.lastWatched && map[key].time === item.time) {
        if (isClearedProgress(item)) {
          delete map[key];
        } else {
          map[key].pending = false;
          map[key].synced = true;
        }
        setCW(map);
      }
    }
  } catch (error) {
    console.error('Failed to sync progress:', error);
  } finally {
    writingProgress = false;
    if (currentUser && navigator.onLine && Object.values(getCW()).some(it => it.pending)) scheduleProgress();
  }
}

/* ============ Save progress ============ */
let lastSample;
let savedPlaybackStart = false;
function saveProgress({ starting = false } = {}) {
  const arc = state.currentArc;
  if (!arc) return;
  const ep = state.playlist[state.index];
  if (!ep || video.currentSrc !== new URL(ep.url, document.baseURI).href ||
      !Number.isFinite(video.duration) || (!starting && video.currentTime <= 0)) return;
  // Zero clears Continue Watching, so a newly started episode saves at one second.
  const time = Math.max(1, video.currentTime);
  const key = cwKey(arc.season, ep.ep, ep.lang);
  if (lastSample?.key === key && lastSample.time === time &&
      lastSample.duration === video.duration) return;
  lastSample = { key, time, duration: video.duration };
  const map = getCW();
  map[key] = {
    pending: Boolean(currentUser),
    season: arc.season, ep: ep.ep, lang: ep.lang,
    title: ep.title, arcName: arc.name, poster: arc.poster,
    time, duration: video.duration,
    pct: Math.round(time / video.duration * 100),
    lastWatched: Date.now()
  };
  setCW(map);
  
  scheduleProgress();
}

/* ============ Nav ============ */
$('btn-acknowledgments').addEventListener('click', () => $('acknowledgments-dialog').showModal());

function renderNav() {
  const links = document.getElementById('nav-links');
  links.innerHTML = (location.hash === '#/' || location.hash === '') 
    ? `<button class="nav-btn" onclick="openSyncModal()">Sync with One Piece/AniList</button>`
    : `<a class="nav-btn" href="#/">Home</a><button class="nav-btn" onclick="openSyncModal()">Sync with One Piece/AniList</button>`;
  
  const authDiv = document.getElementById('nav-auth');
  if (currentUser) {
    authDiv.innerHTML = `
      <div style="position: relative;" id="profile-dropdown-wrap">
        <button class="nav-btn" id="btn-profile">Profile</button>
        <div class="profile-menu hidden" id="profile-menu">
          <div class="profile-menu-header">
            <span class="profile-email">${esc(currentUser.email)}</span>
            <span>${ONE_PACE_VERSION}</span>
          </div>
          ${state.anilistToken ? 
            `<button class="profile-menu-item" onclick="disconnectAniList()" style="color: var(--text-dim); font-size: 13px;">AniList: ${state.anilistUser ? esc(state.anilistUser) : 'Connected'} (Disconnect)</button>` :
            `<button class="profile-menu-item" onclick="connectAniList()" style="color: var(--blue);">Connect AniList</button>`
          }
          <button class="profile-menu-item" onclick="signOut()">Sign Out</button>
        </div>
      </div>
    `;
    document.getElementById('btn-profile').addEventListener('click', (e) => {
      e.stopPropagation();
      document.getElementById('profile-menu').classList.toggle('hidden');
    });
  } else {
    authDiv.innerHTML = `<button class="nav-btn" onclick="openAuthModal()">Sign In</button>`;
  }
}

document.addEventListener('click', (e) => {
  const menu = document.getElementById('profile-menu');
  if (menu && !menu.classList.contains('hidden') && !e.target.closest('#profile-dropdown-wrap')) {
    menu.classList.add('hidden');
  }
});

/* ============ Router ============ */
function router() {
  const h = location.hash;
  if (h.startsWith('#/watch')) {
    if (overlay.classList.contains('hidden')) {
      const parts = h.split('/');
      if (parts.length >= 5) {
        playEpisode(parts[2], parts[3], parts[4]);
      } else {
        location.hash = '#/';
      }
    }
    return;
  }
  if (h.startsWith('#/arc/')) renderArc(h.split('/')[2]);
  else renderHome();
  renderNav();
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', router);

/* ============ Player controls wiring ============ */
const controls = $('player-controls');
const topbar = document.querySelector('.player-topbar');
let idleTimer = null;
let playerClickTimer = null;
let seeking = false;
const CONTROLS_IDLE_MS = 1800;
let holdSource = null;
let holdTimer;
let boosting = false;
let suppressHoldClick = false;

function startSpeedHold(source) {
  if (holdSource !== null) return;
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
function resetIdleTimer() {
  clearTimeout(idleTimer);
  if (video.paused || video.ended || tooltipEl.classList.contains('visible') || !episodeMenu.classList.contains('hidden')) return;
  idleTimer = setTimeout(() => {
    if (!video.paused && !video.ended) overlay.classList.add('controls-hidden');
  }, CONTROLS_IDLE_MS);
}
let touchStart = null;
let lastTap = null;
let tapTimer;
let lastPointerType;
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
    clearTouchGesture();
    if (Number.isFinite(video.duration)) {
      video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + side * 10));
    }
    resetIdleTimer();
    return;
  }
  clearTimeout(tapTimer);
  lastTap = { side, time: event.timeStamp, x: event.clientX, y: event.clientY };
  tapTimer = setTimeout(() => {
    lastTap = null;
    if (holdSource !== null) return;
    if (overlay.classList.contains('controls-hidden')) showControls();
    else overlay.classList.add('controls-hidden');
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
}
window.addEventListener('blur', cancelPlayerGesture);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) cancelPlayerGesture();
});
for (const surface of [video, $('player-clicklayer')]) {
  surface.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    lastPointerType = event.pointerType;
    suppressHoldClick = false;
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

$('player-back').addEventListener('click', closePlayer);
$('btn-play').addEventListener('click', togglePlay);
$('btn-prev').addEventListener('click', () => playIndex(state.index - 1));
$('btn-next').addEventListener('click', () => playIndex(state.index + 1));
$('btn-back10').addEventListener('click', () => video.currentTime = Math.max(0, video.currentTime - 10));
$('btn-fwd10').addEventListener('click', () => video.currentTime = Math.min(video.duration || 0, video.currentTime + 10));
$('btn-skip-intro').addEventListener('click', () => {
  const introEnd = updateSkipIntro();
  if (introEnd === null) return;
  video.currentTime = introEnd;
  updateSkipIntro();
});
$('btn-volume').addEventListener('click', () => { video.muted = !video.muted; syncVolumeUI(); });
$('volume').addEventListener('input', () => {
  video.volume = Number($('volume').value);
  video.muted = video.volume === 0;
  syncVolumeUI();
  try { localStorage.setItem(VOL_KEY, String(video.volume)); } catch {}
});$('btn-full').addEventListener('click', () => {
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
    else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
  } else {
    if (overlay.requestFullscreen) overlay.requestFullscreen().catch(() => {});
    else if (overlay.webkitRequestFullscreen) overlay.webkitRequestFullscreen();
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); // iOS Safari fallback
  }
});
$('player-subs').addEventListener('click', () => {
  const ep = state.playlist[state.index];
  const sibling = state.currentArc.episodes.find(e => e.url && e.ep === ep.ep && e.lang !== ep.lang);
  if (sibling) playEpisode(state.currentArc.season, sibling.ep, sibling.lang);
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
    <strong>${String(ep.ep).padStart(2, '0')} · ${esc(ep.title)}</strong>
    <small>${esc(ep.lang)} audio${ep.filler ? ' · Filler' : ''}${ep.alt ? ' · Alt' : ''}</small>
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
  hideEpisodePreview();
  episodeMenu.classList.add('hidden');
  episodeToggle.setAttribute('aria-expanded', 'false');
  resetIdleTimer();
}

episodeToggle.addEventListener('click', event => {
  if (!episodeMenu.classList.contains('hidden')) return closeEpisodePicker();
  clearTouchGesture();
  clearTimeout(playerClickTimer);
  $('episode-arc').textContent = state.currentArc.name;
  const infoIcon = $('player-overview').querySelector('svg').outerHTML;
  episodeList.innerHTML = state.playlist.map((ep, index) => `
    <li>
      <button type="button" class="episode-play" ${index === state.index ? 'aria-current="true"' : ''}>
        <span>${String(ep.ep).padStart(2, '0')}</span>${esc(ep.title)}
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
    info.addEventListener('blur', hideEpisodePreview);
    info.addEventListener('click', e => {
      if (e.pointerType !== 'mouse' && info.getAttribute('aria-expanded') === 'true') hideEpisodePreview();
      else preview();
    });
    row.querySelector('.episode-play').addEventListener('click', () => {
      closeEpisodePicker();
      if (index !== state.index || video.ended) playIndex(index);
    });
  });
  episodeMenu.classList.remove('hidden');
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
function showPlayerInfo(ep, lang) {
  closeEpisodePicker();
  const arc = state.currentArc;
  const e = arc.episodes.find(x => x.ep === Number(ep) && x.lang === lang);
  if (!e) return;
  const sibling = arc.episodes.find(x => x.ep === Number(ep) && x.lang !== lang);
  const langBtns = sibling ? `
    <button class="btn ${lang === 'Dub' ? 'btn-primary' : 'btn-secondary'}" onclick="switchPlayerInfo(${ep},'Dub')">Dub</button>
    <button class="btn ${lang === 'Sub' ? 'btn-primary' : 'btn-secondary'}" onclick="switchPlayerInfo(${ep},'Sub')">Sub</button>` :
    `<span class="tag tag-${e.lang === 'Dub' ? 'dub' : 'sub'}" style="align-self:center;padding:6px 12px;">${e.lang}</span>`;
  $('pi-body').innerHTML = `
    <div class="ep-modal-hero">
      <img class="ep-modal-poster" src="${esc(arc.poster)}" alt="" />
      <div class="ep-modal-meta">
        <div class="ep-modal-arc">${esc(arc.name)} · Episode ${String(ep).padStart(2, '0')}</div>
        <h2 class="ep-modal-title">${esc(e.title)}</h2>
        <div class="ep-modal-lang">${lang} audio${e.filler ? ' · Filler' : ''}${e.alt ? ' · Alt' : ''}</div>
      </div>
    </div>
    <div class="ep-modal-desc-label">Overview</div>
    <div class="ep-modal-desc">${esc(e.description) || '<i>No synopsis available for this episode.</i>'}</div>
    ${(e.anime || e.manga) ? `
      <div class="ep-modal-desc-label">Adapts</div>
      <div class="ep-modal-adapts">
        ${e.anime ? `<div class="adapt-row"><span class="adapt-icon">🎬</span> Anime Episodes: <b>${esc(e.anime)}</b></div>` : ''}
        ${e.manga ? `<div class="adapt-row"><span class="adapt-icon">📖</span> Manga Chapters: <b>${esc(e.manga)}</b></div>` : ''}
      </div>` : ''}
    <div class="ep-modal-actions">
      <button class="btn btn-primary" onclick="piPlay(${ep},'${lang}')">▶ &nbsp;Play</button>
      ${langBtns}
    </div>
  `;
  piWasPlaying = !video.paused;
  video.pause();
  playerInfo.classList.add('showing');
}
window.switchPlayerInfo = function (ep, lang) { showPlayerInfo(ep, lang); };
function hidePlayerInfo() {
  playerInfo.classList.remove('showing');
  if (piWasPlaying && !video.ended) video.play();
}
window.piPlay = function (ep, lang) {
  hidePlayerInfo();
  const epObj = state.playlist.find(p => p.ep === ep && p.lang === lang);
  const idx = epObj ? state.playlist.indexOf(epObj) : state.index;
  if (idx >= 0) playIndex(idx);
};
$('pi-close').addEventListener('click', hidePlayerInfo);
playerInfo.addEventListener('click', (e) => { if (e.target === playerInfo) hidePlayerInfo(); });
$('player-overview').addEventListener('click', () => {
  const ep = state.playlist[state.index];
  if (!ep) return;
  if (playerInfo.classList.contains('showing')) hidePlayerInfo();
  else showPlayerInfo(ep.ep, ep.lang);
});

/* Picture in Picture */
$('btn-pip').addEventListener('click', togglePiP);
function togglePiP() {
  if (document.pictureInPictureElement) { document.exitPictureInPicture().catch(() => {}); return; }
  if (video.requestPictureInPicture) {
    video.requestPictureInPicture().catch((err) => console.warn('PiP error:', err));
  }
}
video.addEventListener('enterpictureinpicture', () => $('btn-pip').classList.add('is-paused'));
video.addEventListener('leavepictureinpicture', () => $('btn-pip').classList.remove('is-paused'));

/* Settings menu */
const settingsWrap = $('settings-wrap');
const settingsMenu = $('settings-menu');
const settingsRoot = $('settings-root');
function showSettingsPanel(name) {
  settingsMenu.querySelectorAll('.settings-sub').forEach(p => p.classList.toggle('hidden', p.dataset.panel !== name));
  settingsRoot.classList.add('hidden');
}
settingsMenu.querySelectorAll('.settings-item').forEach(item => {
  item.addEventListener('click', () => showSettingsPanel(item.dataset.sub));
});
settingsMenu.querySelectorAll('.settings-back').forEach(btn => {
  btn.addEventListener('click', () => {
    settingsMenu.querySelectorAll('.settings-sub').forEach(p => p.classList.add('hidden'));
    settingsRoot.classList.remove('hidden');
  });
});
$('btn-settings').addEventListener('click', (e) => {
  e.stopPropagation();
  if (settingsMenu.classList.contains('hidden')) {
    // reset to root when opening
    settingsMenu.querySelectorAll('.settings-sub').forEach(p => p.classList.add('hidden'));
    settingsRoot.classList.remove('hidden');
  }
  settingsMenu.classList.toggle('hidden');
});
document.addEventListener('click', (e) => {
  if (!settingsWrap.contains(e.target)) settingsMenu.classList.add('hidden');
});
let selectedSpeed = 1;
settingsMenu.querySelectorAll('.speed-opts .speed-opt[data-speed]').forEach(btn => {
  btn.addEventListener('click', () => {
    selectedSpeed = Number(btn.dataset.speed);
    video.playbackRate = selectedSpeed;
    settingsMenu.querySelectorAll('.speed-opts .speed-opt[data-speed]').forEach(b => b.classList.toggle('active', b === btn));
  });
});
// Volume boost via a WebAudio gain node (allows >100%)
let boostGainValue = Number(localStorage.getItem('onepace.boost') || '1');
let audioCtx = null, gainNode = null, mediaSource = null;
function ensureBoostGraph() {
  if (audioCtx) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  audioCtx = new AC();
  mediaSource = audioCtx.createMediaElementSource(video);
  gainNode = audioCtx.createGain();
  gainNode.gain.value = boostGainValue;
  mediaSource.connect(gainNode);
  gainNode.connect(audioCtx.destination);
}
function setVolumeBoost(val) {
  boostGainValue = val;
  localStorage.setItem('onepace.boost', String(val));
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
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  setVolumeBoost(Number(boostSlider.value));
  boostValueEl.textContent = Math.round(boostGainValue * 100) + '%';
});
updateBoostUI();

function syncVolumeUI() {
  const muted = video.muted || video.volume === 0;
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

const PREVIEW_INTERVAL = 5;
let scrubPreviews;

// Seek only the muted decoder. The player keeps its own time, audio and progress events.
function generateScrubPreviews(src, duration) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) return;

  const frames = new Map();
  const count = Math.ceil(duration / PREVIEW_INTERVAL);
  let next = 0;
  let requested = null;
  let timer;
  let decoder = document.createElement('video');
  decoder.muted = true;
  decoder.playsInline = true;
  decoder.preload = 'metadata';
  decoder.crossOrigin = video.crossOrigin;

  function stopDecoder() {
    clearTimeout(timer);
    if (!decoder) return;
    decoder.onloadedmetadata = decoder.onseeked = decoder.onerror = null;
    decoder.removeAttribute('src');
    decoder.load();
    decoder = null;
  }

  function displayFrame() {
    const url = frames.get(requested);
    thumbnailEl.classList.toggle('hidden', !url);
    if (url && thumbnailEl.src !== url) thumbnailEl.src = url;
  }

  function captureNext() {
    clearTimeout(timer);
    while (frames.has(next)) next++;
    if (next >= count) return stopDecoder();

    // Give playback priority during buffering. Keep only one seek/encode in flight.
    if (!video.paused && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      timer = setTimeout(captureNext, 500);
      return;
    }
    const index = requested !== null && !frames.has(requested) ? requested : next;
    const start = index * PREVIEW_INTERVAL;
    timer = setTimeout(stopDecoder, 20000);
    decoder.onseeked = () => {
      decoder.onseeked = null;
      try {
        context.drawImage(decoder, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(blob => {
          if (!decoder) return;
          if (!blob) return stopDecoder();
          frames.set(index, URL.createObjectURL(blob));
          if (requested === index) displayFrame();
          captureNext();
        }, 'image/jpeg', 0.75);
      } catch {
        // Keep timestamp scrubbing available if the browser blocks frame extraction.
        stopDecoder();
      }
    };
    decoder.currentTime = start + Math.min(PREVIEW_INTERVAL, duration - start) / 2;
  }

  decoder.onerror = stopDecoder;
  decoder.onloadedmetadata = () => {
    if (!decoder.videoWidth || !decoder.videoHeight) return stopDecoder();
    canvas.width = 180;
    canvas.height = Math.round(canvas.width * decoder.videoHeight / decoder.videoWidth);
    captureNext();
  };
  timer = setTimeout(stopDecoder, 20000);
  decoder.src = src;

  return {
    show(time) {
      requested = Math.min(count - 1, Math.floor(time / PREVIEW_INTERVAL));
      displayFrame();
    },
    hide() { requested = null; },
    destroy() {
      stopDecoder();
      frames.forEach(url => URL.revokeObjectURL(url));
      frames.clear();
    }
  };
}

function clearScrubPreviews() {
  scrubPreviews?.destroy();
  scrubPreviews = null;
  thumbnailEl.removeAttribute('src');
  thumbnailEl.classList.add('hidden');
  tooltipEl.classList.remove('visible');
}

function showScrubTooltip(frac) {
  if (!Number.isFinite(video.duration) || !video.duration) return;
  clearTimeout(idleTimer);
  const time = frac * video.duration;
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
  const frac = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
  return frac;
}
function setProgressUI(frac, seekTime) {
  playedEl.style.width = (frac * 100) + '%';
  handleEl.style.left = (frac * 100) + '%';
}
function updateProgressUI() {
  const dur = video.duration || 0;
  const cur = video.currentTime || 0;
  const frac = dur ? cur / dur : 0;
  setProgressUI(frac);
  timeEl.textContent = `${fmt(cur)} / ${fmt(dur)}`;
}

progress.addEventListener('pointerdown', (e) => {
  seeking = true;
  progress.classList.add('dragging');
  progress.setPointerCapture(e.pointerId);
  const frac = seekFromEvent(e.clientX);
  showScrubTooltip(frac);
  if (video.duration) video.currentTime = frac * video.duration;
  setProgressUI(frac);
  showControls();
  e.preventDefault();
});
progress.addEventListener('pointermove', (e) => {
  const frac = seekFromEvent(e.clientX);
  showScrubTooltip(frac);
  if (seeking) {
    if (video.duration) video.currentTime = frac * video.duration;
    setProgressUI(frac);
  }
});
progress.addEventListener('pointerleave', () => {
  if (!seeking) hideScrubTooltip();
});
progress.addEventListener('pointerup', (e) => {
  if (!seeking) return;
  seeking = false;
  progress.classList.remove('dragging');
  const frac = seekFromEvent(e.clientX);
  if (video.duration) video.currentTime = frac * video.duration;
  setProgressUI(frac);
  progress.releasePointerCapture(e.pointerId);
  if (e.pointerType !== 'mouse' || !progress.matches(':hover')) hideScrubTooltip();
});
function cancelScrub() {
  seeking = false;
  progress.classList.remove('dragging');
  hideScrubTooltip();
}
progress.addEventListener('pointercancel', cancelScrub);
progress.addEventListener('lostpointercapture', () => {
  if (seeking) cancelScrub();
});

let lastPlaybackSave = -Infinity;
video.addEventListener('timeupdate', () => { 
  updateProgressUI(); 
  updateSkipIntro();
  const now = performance.now();
  if (now - lastPlaybackSave >= CW_SYNC_INTERVAL) {
    lastPlaybackSave = now;
    saveProgress();
  }
  queueAniListProgress();
});
video.addEventListener('progress', () => {
  const dur = video.duration || 0;
  if (!dur || !video.buffered.length) return;
  const buffered = video.buffered.end(video.buffered.length - 1);
  bufferEl.style.width = Math.min(100, buffered / dur * 100) + '%';
});
video.addEventListener('error', clearScrubPreviews);
video.addEventListener('loadedmetadata', () => {
  clearScrubPreviews();
  if (video.currentSrc && Number.isFinite(video.duration) && video.duration > 0) {
    scrubPreviews = generateScrubPreviews(video.currentSrc, video.duration);
  }
  syncVolumeUI();
  updateSkipIntro();
  resetIdleTimer();
});
video.addEventListener('playing', () => {
  hideLoading();
  $('btn-next-arc').classList.add('hidden');
  if (!savedPlaybackStart) {
    savedPlaybackStart = true;
    saveProgress({ starting: true });
    flushProgress();
  }
});
video.addEventListener('canplay', hideLoading);
video.addEventListener('waiting', () => {
  clearTimeout(bufferingTimer);
  bufferingTimer = setTimeout(() => {
    if (!video.paused && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) showLoading();
  }, 400);
});
video.addEventListener('seeking', showLoading);
video.addEventListener('seeked', () => {
  hideLoading();
  saveProgress();
  queueAniListProgress();
});
video.addEventListener('play', () => { $('btn-play').classList.add('is-paused'); showControls(); });
video.addEventListener('pause', () => {
  endSpeedHold();
  showControls();
  saveProgress();
  flushProgress();
  $('btn-play').classList.remove('is-paused');
});
function upcomingArc() {
  return state.data.arcs[state.data.arcs.indexOf(state.currentArc) + 1];
}
$('btn-next-arc').addEventListener('click', () => {
  const arc = upcomingArc();
  if (!arc) return;
  const first = sortedEps({ episodes: arc.episodes.filter(ep => ep.url) }, 'all')[0];
  if (first) {
    playEpisode(arc.season, first.ep, first.lang, true);
  } else {
    closePlayer();
    location.hash = `#/arc/${arc.season}`;
  }
});
video.addEventListener('ended', () => {
  saveProgress();
  flushProgress();
  queueAniListProgress();
  $('btn-play').classList.remove('is-paused');
  if (state.index + 1 < state.playlist.length) {
    playIndex(state.index + 1);
  } else {
    showControls();
    $('btn-next-arc').classList.toggle('hidden', !upcomingArc());
  }
});
function moveToastContainer() {
  const container = $('toast-container');
  const parent = document.fullscreenElement || document.webkitFullscreenElement || document.body;
  if (container.parentNode !== parent) parent.appendChild(container);
}
document.addEventListener('webkitfullscreenchange', moveToastContainer);
document.addEventListener('fullscreenchange', () => {
  moveToastContainer();
  resetIdleTimer();
  const isFS = !!document.fullscreenElement;
  const expandIcon = document.querySelector('#btn-full .ico:not(.ico-fullscreen-exit)');
  const collapseIcon = document.querySelector('#btn-full .ico-fullscreen-exit');
  if (expandIcon) expandIcon.style.display = isFS ? 'none' : '';
  if (collapseIcon) collapseIcon.style.display = isFS ? '' : 'none';
  
  if (!isFS && !overlay.classList.contains('hidden') && playerInfo.classList.contains('showing')) {
    hidePlayerInfo();
  }
});
$('modal-close').addEventListener('click', closeModal);
$('modal-backdrop').addEventListener('click', closeModal);
document.addEventListener('keydown', (e) => {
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
      } else {
        closePlayer();
      }
      return;
    }
    if (!modal.classList.contains('hidden')) closeModal();
    return;
  }
  if (overlay.classList.contains('hidden')) return;
  // space: tap toggles pause, hold = 2x speed (after a short delay)
  if (e.key === ' ') {
    if (e.target === $('btn-skip-intro') || e.target === $('btn-next-arc') || e.target === episodeToggle) return;
    e.preventDefault();
    if (!e.repeat) startSpeedHold('space');
    return;
  }
  if (e.key === 'k') { e.preventDefault(); togglePlay(); return; }
  if (e.key === 'm') { e.preventDefault(); $('btn-volume').click(); return; }
  if (e.key === 'n') { e.preventDefault(); playIndex(state.index + 1); return; }
  if (e.key === 'b') { e.preventDefault(); playIndex(state.index - 1); return; }
  if (e.key === 'f') { e.preventDefault(); $('btn-full').click(); return; }
  if (e.key === 'p') { e.preventDefault(); togglePiP(); return; }
  if (e.key === 'c' || e.key === 'C') {
    e.preventDefault();
    $('player-overview').click();
    return;
  }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    const direction = e.key === 'ArrowLeft' ? -1 : 1;
    const target = video.currentTime + direction * 5 * video.playbackRate;
    video.currentTime = Math.max(0, Math.min(video.duration || 0, target));
  }
  else if (e.key === 'ArrowUp') { video.volume = Math.min(1, video.volume + 0.1); syncVolumeUI(); }
  else if (e.key === 'ArrowDown') { video.volume = Math.max(0, video.volume - 0.1); syncVolumeUI(); }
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
    const res = await requestAniList(token, '{ Viewer { name } }');
    const json = await res.json();
    if (token !== state.anilistToken) return;
    if (json.data?.Viewer) {
      state.anilistUser = json.data.Viewer.name;
      renderNav();
    } else if (res.status === 401) {
      localStorage.removeItem('anilist.token');
      state.anilistToken = null;
    }
  } catch (e) {
    console.error('AniList fetch error:', e);
  }
}

function connectAniList() {
  const clientId = '48239';
  const redirectUri = window.location.origin + window.location.pathname; 
  window.location.href = `https://anilist.co/api/v2/oauth/authorize?client_id=${clientId}&response_type=token`;
}

async function disconnectAniList() {
  if (confirm('Are you sure you want to disconnect AniList?')) {
    state.anilistToken = null;
    state.anilistUser = null;
    localStorage.removeItem('anilist.token');
    if (supabaseClient && currentUser) {
      await supabaseClient.auth.updateUser({ data: { anilistToken: null } });
    }
    renderNav();
    showToast('AniList disconnected.');
  }
}

let aniListQueue;
let syncedAniListToken;
let syncedAniListProgress = 0;
const ANILIST_SYNC_THRESHOLD = 0.975;

function getAniListEpisodeProgress(arc, episode) {
  const ranges = value => Array.from((value || '').matchAll(/(\d+)(?:\s*-\s*(\d+))?/g),
    ([, start, end]) => [Number(start), Number(end ?? start)]);
  const episodeRanges = ranges(episode.anime);
  if (!episodeRanges.length) return 0;

  // Credit a shared anime episode when its last One Pace cut is watched.
  const laterRanges = state.data.arcs.slice(state.data.arcs.indexOf(arc)).flatMap(laterArc =>
    laterArc.episodes.filter(later => laterArc !== arc || later.ep > episode.ep)
      .flatMap(later => ranges(later.anime)));
  episodeRanges.sort((a, b) => b[1] - a[1]);
  let progress = 0;
  for (const [start, end] of episodeRanges) {
    for (let number = end; number >= start && number > progress; number--) {
      if (!laterRanges.some(([first, last]) => number >= first && number <= last)) {
        progress = number;
        break;
      }
    }
  }
  return progress;
}

function queueAniListProgress() {
  if (!savedPlaybackStart || !Number.isFinite(video.duration) || video.duration <= 0 ||
      video.currentTime < video.duration * ANILIST_SYNC_THRESHOLD) return;
  const token = state.anilistToken;
  const ep = state.playlist[state.index];
  if (!token || !ep?.anime || overlay.classList.contains('hidden') ||
      video.currentSrc !== new URL(ep.url, document.baseURI).href) return;
  const progress = state.aniListEpisodeProgress;
  if (!progress || (token === syncedAniListToken && progress <= syncedAniListProgress)) return;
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
          showToast(`Synced episode ${progress} to AniList!`);
        }
        syncedAniListToken = token;
        syncedAniListProgress = Math.max(current, progress);
        if (queue.progress <= syncedAniListProgress) return;
        failures = 0;
      } catch (error) {
        if (failures++ > 0) throw error;
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }
  } catch (error) {
    if (token === state.anilistToken) showToast('Could not sync progress to AniList.');
    console.error('AniList sync error:', error);
  } finally {
    if (aniListQueue === queue) aniListQueue = null;
  }
}

function showToast(msg) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  moveToastContainer();
  const t = document.createElement('div');
  t.style.cssText = 'background: rgba(229,19,26,0.9); color: white; padding: 12px 20px; border-radius: 8px; font-weight: 600; font-size: 14px; box-shadow: 0 4px 12px rgba(0,0,0,0.5); backdrop-filter: blur(8px); transition: opacity 0.3s ease;';
  t.innerText = msg;
  container.appendChild(t);
  setTimeout(() => {
    t.style.opacity = '0';
    setTimeout(() => t.remove(), 300);
  }, 4000);
}

/* ============ Boot ============ */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('SW error:', err));
}
(async () => {
  try {
    const hash = location.hash;
    if (hash.includes('access_token=')) {
      const params = new URLSearchParams(hash.substring(1));
      const token = params.get('access_token');
      if (token && !params.has('type')) {
        try { localStorage.setItem('anilist.token', token); state.anilistToken = token; } catch {}
        location.hash = '#/';
      }
    }
    if (state.anilistToken) {
      fetchAniListUser();
    }

    const [data] = await Promise.all([
      loadData(),
      new Promise((res) => setTimeout(res, 1000))
    ]);
    try {
      const savedVol = localStorage.getItem(VOL_KEY);
      if (savedVol !== null) {
        video.volume = Number(savedVol);
        $('volume').value = savedVol;
        syncVolumeUI();
      }
    } catch {}
    
    if (currentUser) {
      await syncProgressFromDB();
    }
    
    router();
    hideSplash();
  } catch (err) {
    const s = document.getElementById('splash');
    if (s) {
      s.innerHTML += `<div style="color:red; background: black; padding: 20px; position: relative; z-index: 9999;">BOOT ERROR: ${err.message || err}<br/>${err.stack || ''}</div>`;
    }
  }
})();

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
  authModal.classList.remove('hidden');
  (mode === 'recovery' ? authPassword : authEmail).focus();
};
window.closeAuthModal = function() {
  authPassword.value = '';
  authModal.classList.add('hidden');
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
  state.anilistToken = null;
  state.anilistUser = null;
  localStorage.removeItem('anilist.token');
  if (supabaseClient) await supabaseClient.auth.signOut();
};

let progressRead = 0;
async function syncProgressFromDB() {
  const userId = currentUser?.id;
  if (!userId || !supabaseClient || !state.data) return;
  const read = ++progressRead;
  const beforeRead = getCW();
  const { data, error } = await supabaseClient.from('user_progress').select('*').eq('user_id', userId);
  if (userId !== currentUser?.id || read !== progressRead) return;
  if (error) {
    console.error('Failed to fetch progress:', error);
    return;
  }

  const map = getCW();
  let changed = false;
  const remoteKeys = new Set();
  for (const row of data) {
    const key = cwKey(row.season, row.ep, row.lang);
    remoteKeys.add(key);
    const local = map[key];
    const lastWatched = Date.parse(row.updated_at) || 0;
    if (local && local.lastWatched > lastWatched) {
      if (local.legacy && local.time > 0) {
        delete local.legacy;
        local.pending = true;
        changed = true;
      }
      continue;
    }
    if (local?.synced && local.lastWatched === lastWatched &&
        (!row.duration || local.duration === row.duration)) continue;
    const arc = state.data.arcs.find(a => a.season === Number(row.season));
    const ep = arc?.episodes.find(e => e.ep === Number(row.ep) && e.lang === row.lang);
    if (!ep) continue;
    const duration = row.duration || local?.duration || null;
    changed = true;
    map[key] = {
      synced: true, season: arc.season, ep: ep.ep, lang: ep.lang,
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
  await flushProgress();
}

function refreshContinueWatching() {
  if (!state.data) return;
  if (!location.hash || location.hash === '#/') renderHome();
  else if (location.hash.startsWith('#/arc/')) renderArc(location.hash.split('/')[2]);
}

setInterval(() => {
  if (!document.hidden && !location.hash.startsWith('#/watch')) syncProgressFromDB();
}, 30000);
window.addEventListener('online', syncProgressFromDB);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    saveProgress();
    flushProgress();
  } else {
    syncProgressFromDB();
  }
});
window.addEventListener('pagehide', () => {
  saveProgress();
  flushProgress();
});

if (supabaseClient) {
  supabaseClient.auth.onAuthStateChange((event, session) => {
    const previousUserId = currentUser?.id;
    currentUser = session?.user || null;
    if (previousUserId !== currentUser?.id) refreshContinueWatching();
    if (event === 'PASSWORD_RECOVERY' && currentUser) openAuthModal('recovery');
    if (event === 'SIGNED_OUT' && authMode === 'recovery') {
      openAuthModal('reset');
      authError.textContent = 'Your recovery session ended. Request a new reset link.';
      authError.classList.remove('hidden');
    }
    
    if (currentUser) {
      const localToken = localStorage.getItem('anilist.token');
      const metaToken = currentUser.user_metadata?.anilistToken;
      
      if (localToken && localToken !== metaToken) {
        state.anilistToken = localToken;
        const userId = currentUser.id;
        // Supabase still holds the auth lock while it dispatches this event.
        setTimeout(() => {
          if (currentUser?.id === userId && state.anilistToken === localToken &&
              currentUser.user_metadata?.anilistToken !== localToken) {
            supabaseClient.auth.updateUser({ data: { anilistToken: localToken } });
          }
        }, 0);
      } else if (metaToken) {
        state.anilistToken = metaToken;
        localStorage.setItem('anilist.token', metaToken);
      }
      
      if (state.anilistToken && !state.anilistUser) fetchAniListUser();
      if (!video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) queueAniListProgress();
    } else if (event === 'SIGNED_OUT') {
      state.anilistToken = null;
      state.anilistUser = null;
      localStorage.removeItem('anilist.token');
    }
    
    renderNav();
    if (event === 'SIGNED_IN' || event === 'INITIAL_SESSION' || event === 'PASSWORD_RECOVERY') {
      if (state.data) {
        syncProgressFromDB();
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
let aniListLookup;

function openSyncModal() {
  $('sync-anilist').classList.toggle('hidden', !state.anilistToken);
  document.getElementById('sync-modal').classList.remove('hidden');
  setTimeout(() => document.getElementById('sync-input').focus(), 50);
}
function closeSyncModal() {
  aniListLookup?.abort();
  $('sync-anilist-status').textContent = '';
  document.getElementById('sync-modal').classList.add('hidden');
}

async function findAniListEpisode() {
  const token = state.anilistToken;
  if (!token || aniListLookup) return;

  const lookup = new AbortController();
  aniListLookup = lookup;
  const button = $('sync-anilist-button');
  const status = $('sync-anilist-status');
  button.disabled = true;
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
        ? 'Reconnect AniList from your profile menu and try again.'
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
    aniListLookup = null;
    button.disabled = false;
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
  aniListLookup?.abort();
  $('sync-anilist-status').textContent = '';
  const input = document.getElementById('sync-input').value;
  const num = parseInt(input, 10);
  const resultDiv = document.getElementById('sync-result');
  if (isNaN(num) || num <= 0) {
    resultDiv.innerHTML = `<div style="color: var(--red);">Please enter a valid episode number.</div>`;
    return;
  }
  
  let match = null;
  let isEnd = false;
  for (const arc of state.data.arcs) {
    for (const ep of arc.episodes) {
      if (!ep.anime) continue;
      
      let maxNum = 0;
      const parts = ep.anime.split(',').map(s => s.trim());
      for (const part of parts) {
        if (part.includes('-')) {
          const end = parseInt(part.split('-')[1], 10);
          if (end > maxNum) maxNum = end;
        } else {
          const single = parseInt(part, 10);
          if (single > maxNum) maxNum = single;
        }
      }

      for (const part of parts) {
        if (part.includes('-')) {
          const [start, end] = part.split('-').map(s => parseInt(s, 10));
          if (num >= start && num <= end) {
            match = { arc, ep };
            isEnd = (num === maxNum);
            break;
          }
        } else {
          const single = parseInt(part, 10);
          if (num === single) {
            match = { arc, ep };
            isEnd = (num === maxNum);
            break;
          }
        }
      }
      if (match) break;
    }
    if (match) break;
  }

  let nextEp = null;
  if (match && isEnd) {
    const arcIdx = state.data.arcs.indexOf(match.arc);
    let next = match.arc.episodes.find(e => e.ep === match.ep.ep + 1 && e.lang === match.ep.lang);
    if (!next) next = match.arc.episodes.find(e => e.ep === match.ep.ep + 1);
    
    let nextArc = match.arc;
    if (!next && arcIdx + 1 < state.data.arcs.length) {
      nextArc = state.data.arcs[arcIdx + 1];
      next = nextArc.episodes.find(e => e.ep === 1 && e.lang === match.ep.lang) || nextArc.episodes.find(e => e.ep === 1);
    }
    if (next?.url) nextEp = { arc: nextArc, ep: next };
  }

  if (match) {
    const highlightNext = fromAniList && nextEp !== null;
    resultDiv.innerHTML = `
      <div class="cw-card" style="flex-direction: row; align-items: stretch; height: auto; cursor: default; background: rgba(255,255,255,0.03);">
        <div class="cw-thumb" style="width: 120px;">
          <img src="${esc(match.arc.poster)}" alt="">
        </div>
        <div class="cw-body" style="padding: 16px;">
          <div class="cw-arc">${esc(match.arc.name)}</div>
          <div class="cw-title">${esc(match.ep.title)}</div>
          <div style="font-size: 11px; color: var(--text-dim); margin-top: 6px;">Covers anime eps: ${esc(match.ep.anime)}</div>
          <button class="btn ${highlightNext ? 'btn-secondary' : 'btn-primary'}" style="margin-top: 16px; align-self: flex-start; padding: 6px 14px; font-size: 13px;" onclick="closeSyncModal(); playEpisode(${match.arc.season}, ${match.ep.ep}, '${match.ep.lang}', true)" ${match.ep.url ? '' : 'disabled'}>
            ${match.ep.url ? `▶ Play Episode ${match.ep.ep}` : "Video unavailable"}
          </button>
          ${nextEp ? `
          <button class="btn ${highlightNext ? 'btn-primary' : 'btn-secondary'}" style="margin-top: 8px; align-self: flex-start; padding: 6px 14px; font-size: 13px;" onclick="closeSyncModal(); playEpisode(${nextEp.arc.season}, ${nextEp.ep.ep}, '${nextEp.ep.lang}', true)">
            ▶ Play Next Episode (${nextEp.ep.ep})
          </button>` : ''}
        </div>
      </div>
    `;
  } else {
    resultDiv.innerHTML = `
      <div style="color: var(--text-dim); font-size: 14px; text-align: center; padding: 24px; background: rgba(255,255,255,0.03); border-radius: 8px; border: 1px solid var(--border);">
        Unfortunately no One Pace episode has been released to cover episode ${num} at the moment.<br><br>
        <span style="color: var(--text);">Watch One Piece instead.</span>
      </div>`;
  }
}
