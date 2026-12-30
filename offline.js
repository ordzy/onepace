// Shared by the cached offline document and an open library that loses its connection.
function showOfflineScreen() {
  const view = location.hash.startsWith('#/watch/') ? 'watch'
    : location.hash.startsWith('#/arc/') ? 'arc' : 'home';
  let screen = document.getElementById('offline-screen');
  if (screen?.dataset.view === view) return;
  if (!screen) {
    screen = document.createElement('div');
    screen.id = 'offline-screen';
    screen.setAttribute('role', 'status');
    screen.setAttribute('aria-label', 'Offline. Waiting for a connection.');
    document.body.append(screen);
    document.body.classList.add('is-offline');
  }
  screen.dataset.view = view;
  const block = name => `<div class="skeleton ${name}"></div>`;
  const card = block(view === 'arc' ? 'sk-thumbnail' : 'sk-poster') + block('sk-line') + block('sk-line sk-short');
  const header = `<div class="nav-inner">${block('brand-logo')}${block('sk-nav')}</div>`;
  const hero = view === 'arc'
    ? `<div class="arc-hero arc-hero-content">
        ${block('arc-banner-poster')}
        <div class="arc-banner-info">${block('arc-banner-number sk-line sk-short')}
          ${block('arc-banner-title sk-heading')}${block('arc-stats-line sk-line')}
          ${block('arc-banner-overview sk-description')}</div>
      </div>`
    : `${block('sk-heading')}<div class="cw-strip">${block('sk-continue')}</div>`;
  screen.innerHTML = `<div aria-hidden="true">${header}<div class="wrap">` +
    (view === 'watch' ? block('sk-heading') + block('sk-video') + block('sk-controls') :
      `${hero}${block('sk-heading sk-short')}
       <div class="library-toolbar">${block('sk-search')}${block('sk-options')}</div>
       <div class="sk-grid">${('<div>' + card + '</div>').repeat(18)}</div>`) +
    '</div></div>';
}

function hideOfflineScreen() {
  document.body.classList.remove('is-offline');
  document.getElementById('offline-screen')?.remove();
}

// A cold offline launch needs no catalog, external scripts or account session.
// Reopen the original URL (including its hash) when the site is reachable again.
if (document.body.hasAttribute('data-offline-launch')) {
  showOfflineScreen();
  window.addEventListener('hashchange', showOfflineScreen);
  let checking = false;
  async function reconnect() {
    if (checking || document.hidden || !navigator.onLine) return;
    checking = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch('version.js?reconnect', { cache: 'no-store', signal: controller.signal });
      if (response.ok && (await response.text()).includes('ONE_PACE_VERSION')) location.reload();
    } catch {
      // Wi-Fi may be connected before it has internet access.
    } finally {
      clearTimeout(timeout);
      checking = false;
    }
  }
  window.addEventListener('online', reconnect);
  window.addEventListener('pageshow', event => { if (event.persisted) reconnect(); });
  document.addEventListener('visibilitychange', reconnect);
  // A suspended home screen app can miss the online event during a Wi-Fi handoff.
  setInterval(reconnect, 5000);
}
