// ═══════════════════════════════════════════════════════════════
// MACAN MEDIA PLAYER — landing.js
// Editorial / Cyber-Audiophile Landing Page Hub.
//
// Sits above #main-layout (z-index: 25) and below #top-bar (100)
// and all modal overlays, so every tool (Radio, TV, EQ, Lyrics,
// Converter, Smart Playlist, Stats, Achievements, About, etc.)
// launches seamlessly right from the home screen.
// ═══════════════════════════════════════════════════════════════
'use strict';

(function LandingModule() {
  const root      = document.getElementById('landing-page');
  const btnHome   = document.getElementById('btn-home');
  const brandLink = document.getElementById('brand-home-trigger');
  if (!root) return;

  let _visible = true;
  let _syncTimer = null;

  // ── Version & Metadata sync from MacanAbout ─────────────────
  const meta = window.MacanAbout || {
    version: '11.9.0',
    build:   'build.2026.12',
    repoUrl: 'https://github.com/danx123/macan-media-player',
  };

  const verBadges = root.querySelectorAll('[data-lp-version]');
  verBadges.forEach(el => { el.textContent = `v${meta.version}`; });
  const buildEl = document.getElementById('lp-build-tag');
  if (buildEl) buildEl.textContent = meta.build;

  // ── Show / Hide / Toggle ────────────────────────────────────
  function show() {
    _visible = true;
    root.classList.add('active');
    root.setAttribute('aria-hidden', 'false');
    if (btnHome) btnHome.classList.add('active');
    syncTelemetry();
    _startSync();
  }

  function hide() {
    _visible = false;
    root.classList.remove('active');
    root.setAttribute('aria-hidden', 'true');
    if (btnHome) btnHome.classList.remove('active');
    _stopSync();
  }

  function toggle() {
    if (_visible) hide();
    else show();
  }

  function _startSync() {
    if (_syncTimer) return;
    _syncTimer = setInterval(() => {
      if (_visible) syncTelemetry();
    }, 650);
  }

  function _stopSync() {
    if (_syncTimer) {
      clearInterval(_syncTimer);
      _syncTimer = null;
    }
  }

  // ── Live Telemetry & Now Playing Sync ───────────────────────
  function syncTelemetry() {
    const playlist = (typeof S !== 'undefined' && Array.isArray(S.playlist)) ? S.playlist : [];
    const total = playlist.length;
    let audioCount = 0;
    let videoCount = 0;
    for (let i = 0; i < total; i++) {
      if (playlist[i]?.is_video) videoCount++;
      else audioCount++;
    }

    const statTotal = document.getElementById('lp-stat-total');
    const statAudio = document.getElementById('lp-stat-audio');
    const statVideo = document.getElementById('lp-stat-video');
    const cardBadge = document.getElementById('lp-badge-player');

    if (statTotal) statTotal.textContent = total.toLocaleString();
    if (statAudio) statAudio.textContent = audioCount.toLocaleString();
    if (statVideo) statVideo.textContent = videoCount.toLocaleString();
    if (cardBadge) {
      cardBadge.textContent = total > 0
        ? `${total.toLocaleString()} TRACK${total === 1 ? '' : 'S'}`
        : 'READY';
    }

    // Now Playing deck inside Hero
    const idx = (typeof S !== 'undefined') ? S.currentIndex : -1;
    const track = (idx >= 0 && idx < total) ? playlist[idx] : null;
    const isPlaying = (typeof S !== 'undefined') && !!S.isPlaying;

    const npTitle  = document.getElementById('lp-np-title');
    const npArtist = document.getElementById('lp-np-artist');
    const npStatus = document.getElementById('lp-np-status');
    const npArt    = document.getElementById('lp-np-art');
    const npPh     = document.getElementById('lp-np-placeholder');
    const npDeck   = document.getElementById('lp-np-deck');
    const icPlay   = document.getElementById('lp-np-icon-play');
    const icPause  = document.getElementById('lp-np-icon-pause');

    if (track) {
      if (npTitle)  npTitle.textContent  = track.name || 'UNTITLED TRACK';
      if (npArtist) npArtist.textContent = (track.artist || 'UNKNOWN ARTIST').toUpperCase();
      if (npStatus) {
        npStatus.textContent = isPlaying ? '● PLAYING' : '❚❚ PAUSED';
        npStatus.classList.toggle('is-playing', isPlaying);
      }
      // Pull currently displayed art from #album-art if loaded
      const mainArt = document.getElementById('album-art');
      const artSrc = (mainArt && mainArt.classList.contains('loaded') && mainArt.src)
        ? mainArt.src
        : (track.cover_art || track.video_thumb || '');
      if (artSrc && npArt) {
        if (npArt.src !== artSrc) npArt.src = artSrc;
        npArt.style.display = 'block';
        if (npPh) npPh.style.display = 'none';
      } else {
        if (npArt) npArt.style.display = 'none';
        if (npPh)  npPh.style.display  = 'flex';
      }
    } else {
      if (npTitle)  npTitle.textContent  = 'NO MEDIA LOADED';
      if (npArtist) npArtist.textContent = 'SELECT TRACKS OR OPEN A STREAM';
      if (npStatus) {
        npStatus.textContent = 'STANDBY';
        npStatus.classList.remove('is-playing');
      }
      if (npArt) npArt.style.display = 'none';
      if (npPh)  npPh.style.display  = 'flex';
    }

    if (npDeck) npDeck.classList.toggle('playing', isPlaying);
    if (icPlay)  icPlay.style.display  = isPlaying ? 'none' : '';
    if (icPause) icPause.style.display = isPlaying ? '' : 'none';
  }

  // ── Action Dispatcher ───────────────────────────────────────
  const ACTIONS = {
    'player':         () => hide(),
    'add-files':      () => { hide(); document.getElementById('btn-add-files')?.click(); },
    'add-folder':     () => { hide(); document.getElementById('btn-add-folder')?.click(); },
    'radio':          () => window.RTV?.openRadio(),
    'tv':             () => window.RTV?.openTv(),
    'equalizer':      () => document.getElementById('btn-equalizer')?.click(),
    'playlists':      () => document.getElementById('btn-playlist-manager')?.click(),
    'video-gallery':  () => window.VideoGallery?.open(),
    'smart-playlist': () => window.SmartPlaylist?.open(),
    'lyrics':         () => document.getElementById('btn-lyrics')?.click(),
    'up-next':        () => document.getElementById('btn-up-next')?.click(),
    'converter':      () => document.getElementById('btn-converter')?.click(),
    'cache':          () => document.getElementById('btn-cache-manager')?.click(),
    'plugins':        () => document.getElementById('btn-plugin-manager')?.click(),
    'settings':       () => window.Settings?.open(),
    'stats':          () => window.ListenStats?.open(),
    'achievements':   () => window.AchievementSystem?.open(),
    'profile':        () => window.UserProfile?.open(),
    'about':          () => (window.MacanAbout ? window.MacanAbout.open() : document.getElementById('btn-about')?.click()),
    'check-update':   () => {
      if (window.MacanAbout) {
        window.MacanAbout.open();
        setTimeout(() => window.MacanAbout.checkForUpdate(), 120);
      } else {
        document.getElementById('btn-about')?.click();
      }
    },
    'github':         () => {
      const url = meta.repoUrl;
      if (typeof pywebview !== 'undefined' && pywebview.api?.open_url) {
        pywebview.api.open_url(url).catch(() => {});
      } else {
        window.open(url, '_blank', 'noopener');
      }
    },
  };

  // Delegate clicks on all [data-lp-action] buttons & cards
  root.addEventListener('click', (e) => {
    const trigger = e.target.closest('[data-lp-action]');
    if (!trigger) return;
    const actionName = trigger.dataset.lpAction;
    const fn = ACTIONS[actionName];
    if (fn) fn();
  });

  // Hero Now Playing transport controls
  document.getElementById('lp-np-play')?.addEventListener('click', (e) => {
    e.stopPropagation();
    document.getElementById('btn-play')?.click();
    setTimeout(syncTelemetry, 80);
  });
  document.getElementById('lp-np-prev')?.addEventListener('click', (e) => {
    e.stopPropagation();
    document.getElementById('btn-prev')?.click();
    setTimeout(syncTelemetry, 80);
  });
  document.getElementById('lp-np-next')?.addEventListener('click', (e) => {
    e.stopPropagation();
    document.getElementById('btn-next')?.click();
    setTimeout(syncTelemetry, 80);
  });

  // Quick search bar on Landing Page -> jump into Player & filter queue
  const quickSearch = document.getElementById('lp-quick-search');
  if (quickSearch) {
    quickSearch.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const q = quickSearch.value.trim();
        hide();
        const mainSearch = document.getElementById('search-input');
        if (mainSearch) {
          mainSearch.value = q;
          mainSearch.dispatchEvent(new Event('input', { bubbles: true }));
          mainSearch.focus();
        }
      }
    });
  }

  // Header HOME button + Brand click
  if (btnHome) btnHome.addEventListener('click', toggle);
  if (brandLink) {
    brandLink.style.cursor = 'pointer';
    brandLink.addEventListener('click', () => show());
  }

  // Show Landing Page by default on startup
  show();

  // Re-sync once pywebview finishes restoring playlist state
  window.addEventListener('pywebviewready', () => {
    setTimeout(syncTelemetry, 400);
    setTimeout(syncTelemetry, 1400);
  });

  window.MacanLanding = {
    show,
    hide,
    toggle,
    isOpen: () => _visible,
    sync: syncTelemetry,
  };
})();
