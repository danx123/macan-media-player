/* ═══════════════════════════════════════════════════════════════
   MACAN MEDIA PLAYER — script.js
   Race Condition Fixes:
   1. Correct initialization order: S → DOM → modules (PlaylistManager/EQ)
   2. Event-driven state restore (no fragile setTimeout delay)
   3. Idempotent seekbar restore via seekPending flag
   4. Async-safe EQ band application with pendingEqBands guard
   5. Debounced & lock-guarded state persistence (no concurrent writes)
   6. pywebview readiness guard before restore
═══════════════════════════════════════════════════════════════ */
'use strict';

// ─── VIDEO COUNTDOWN STATE ────────────────────────────────────
// Tracks whether the 10-second countdown overlay is active for video.
// _vcCdActive   : true while countdown is showing
// _vcCdCancelled: user clicked BATAL — suppress for the rest of this track
let _vcCdActive    = false;
let _vcCdCancelled = false;


// MUST be declared first — all modules below reference S directly.
const S = {
  playlist:     [],
  currentIndex: -1,
  isPlaying:    false,
  isShuffle:    false,
  repeatMode:   'none',
  isMuted:      false,
  volume:       80,
  duration:     0,
  audioCtx:     null,
  analyser:     null,
  srcNode:      null,
  seekDragging: false,
  vcSeekDragging: false,
  vcHideTimer:  null,
  vcCursorTimer: null,  // auto-hide cursor timer in video fullscreen
  suppressMainVideoPauseEvent: false, // swallow the next main-video 'pause' event (see MiniPlayer.open)
  mpSeekDragging: false, // dragging the mini player seekbar
  previewThrottle: null,
  isPreviewFetching: false,
  lyricsOpen:   false,
  lyricsData:   null,     // { content, is_synced, lines }
  lyricsActiveLine: -1,
  // Fade & Normalization
  fadeEnabled:    true,
  fadeDuration:   1200,     // ms — simple fade in/out duration
  crossfadeEnabled: false,  // true = crossfade between tracks
  crossfadeDuration: 3000,  // ms — crossfade overlap duration
  normEnabled:  false,    // ReplayGain normalization
  targetLUFS:   -14,      // target normalization level (dB)
  _fadeTimer:   null,
  _fadeGain:    null,     // Web Audio GainNode for fading
  _gainNode:    null,     // Web Audio GainNode for normalization
  _xfadeAudio:  null,     // secondary HTMLAudioElement for crossfade
  _xfadeTimer:  null,     // crossfade schedule timer
  // State persistence — debounce + in-flight lock
  _stateSaveTimer: null,
  _saveLock:    false,    // FIX: prevent concurrent save_app_state calls
  // Restore flags
  _pendingEqBands:   null,   // EQ bands to apply once AudioContext is ready
  _pendingEqPreset:  null,   // EQ preset name to restore in dropdown
  _seekPending:      null,   // { position } to apply once loadedmetadata fires
  _restoreComplete:  false,  // true after initial restore has finished
};

// ═══════════════════════════════════════════════════════════════
// THUMBNAIL CACHE + PERSIST HELPER
// ═══════════════════════════════════════════════════════════════
// thumbCache / videoThumbCache: path → dataUrl
// Survives clearPlaylist() + reload because it's in JS memory —
// so if Python returns cover_art from SQLite on re-add, _seedThumbCache
// warms the Map and renderPlaylist renders the img immediately.
// _persistArtToServer writes art back to Python playlist.json so
// it also survives full app restarts.
// ═══════════════════════════════════════════════════════════════
const thumbCache      = new Map();  // path → dataUrl (bounded LRU)
const videoThumbCache = new Map();  // path → dataUrl (bounded LRU)
const _THUMB_CACHE_MAX = 350;

function _thumbCacheSet(map, key, val) {
  if (!key || !val) return;
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > _THUMB_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

// Debounced per-path persist — avoids hammering Python on rapid fetches
// OOM FIX: art tidak lagi dikirim balik ke Python / disimpan di tabel playlist.
// (Thumbnail list di-cache di disk oleh Python lewat get_cover_thumb().)
function _persistArtToServer() { /* no-op */ }

// Same idea, for lazily-resolved video durations (see onMeta()) — backfills
// the DB when a video whose duration mutagen couldn't read during the fast
// scan finally gets played and the <video> element reports the real value.
const _persistDurationDebounce = new Map();
function _persistDurationToServer(path, duration, durationStr) {
  if (!pw() || !duration) return;
  clearTimeout(_persistDurationDebounce.get(path));
  _persistDurationDebounce.set(path, setTimeout(() => {
    _persistDurationDebounce.delete(path);
    pywebview.api.update_track_duration(path, duration, durationStr).catch(() => {});
  }, 500));
}

// Seed caches from track array — call before renderPlaylist() whenever
// S.playlist is replaced so the first render is already cache-warm.
function _seedThumbCache(tracks) {
  for (const t of tracks) {
    if (t.cover_art   && !thumbCache.has(t.path))      _thumbCacheSet(thumbCache, t.path, t.cover_art);
    if (t.video_thumb && !videoThumbCache.has(t.path)) _thumbCacheSet(videoThumbCache, t.path, t.video_thumb);
  }
}

// ═══════════════════════════════════════════════════════════════
// LAZY THUMBNAIL LOADER (VIEWPORT-ONLY + BOUNDED CONCURRENCY)
// Combined with virtual scrolling (PL_VIRT), only rows actually
// inside the visible viewport are mounted and observed.
// A bounded queue (MAX_CONCURRENT_THUMBS = 3) prevents IPC bursts
// and drops any row that scrolled out of the DOM before dispatch.
// ═══════════════════════════════════════════════════════════════

let _lazyThumbObserver = null;
const _lazyPending = new Map();       // placeholder el -> debounce timeout id
const _thumbQueue  = [];              // FIFO of placeholder els awaiting IPC
const _thumbQueuedSet = new Set();    // dedup guard for _thumbQueue
let _thumbInFlight = 0;
const _MAX_CONCURRENT_THUMBS = 3;

let _bulkScanning = false;
const _deferredLazyEls = new Set();
function _beginBulkScan() { _bulkScanning = true; }
function _endBulkScan() {
  if (!_bulkScanning && _deferredLazyEls.size === 0) return;
  _bulkScanning = false;
  if (!_deferredLazyEls.size) return;
  const obs = _getLazyObserver();
  const els = Array.from(_deferredLazyEls);
  _deferredLazyEls.clear();
  for (const el of els) if (el.isConnected) obs.observe(el);
}

function _cancelLazyThumb(rowOrEl) {
  if (!rowOrEl) return;
  const el = rowOrEl.matches?.('.pl-thumb-placeholder[data-lazy]')
    ? rowOrEl
    : rowOrEl.querySelector?.('.pl-thumb-placeholder[data-lazy]');
  if (!el) return;
  const pending = _lazyPending.get(el);
  if (pending !== undefined) {
    clearTimeout(pending);
    _lazyPending.delete(el);
  }
  _deferredLazyEls.delete(el);
  _thumbQueuedSet.delete(el);
  if (_lazyThumbObserver) {
    try { _lazyThumbObserver.unobserve(el); } catch (_) {}
  }
}

function _resetLazyThumbs() {
  for (const tid of _lazyPending.values()) clearTimeout(tid);
  _lazyPending.clear();
  _thumbQueue.length = 0;
  _thumbQueuedSet.clear();
  _deferredLazyEls.clear();
  if (_lazyThumbObserver) _lazyThumbObserver.disconnect();
}

function _enqueueLazyThumb(placeholder) {
  if (!placeholder || !placeholder.isConnected) return;
  if (_thumbQueuedSet.has(placeholder)) return;
  _thumbQueuedSet.add(placeholder);
  _thumbQueue.push(placeholder);
  _drainThumbQueue();
}

function _drainThumbQueue() {
  while (_thumbInFlight < _MAX_CONCURRENT_THUMBS && _thumbQueue.length > 0) {
    const el = _thumbQueue.shift();
    _thumbQueuedSet.delete(el);
    if (!el || !el.isConnected) continue; // scrolled out of viewport — skip IPC!
    _thumbInFlight++;
    _fetchLazyThumb(el).finally(() => {
      _thumbInFlight--;
      _drainThumbQueue();
    });
  }
}

function _getLazyObserver() {
  if (_lazyThumbObserver) return _lazyThumbObserver;
  _lazyThumbObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const el = entry.target;
      if (entry.isIntersecting) {
        if (_lazyPending.has(el)) continue;
        const timeoutId = setTimeout(() => {
          _lazyPending.delete(el);
          if (_lazyThumbObserver) _lazyThumbObserver.unobserve(el);
          if (!el.isConnected) return;
          if (_bulkScanning) { _deferredLazyEls.add(el); return; }
          _enqueueLazyThumb(el);
        }, 100);
        _lazyPending.set(el, timeoutId);
      } else {
        const pending = _lazyPending.get(el);
        if (pending !== undefined) {
          clearTimeout(pending);
          _lazyPending.delete(el);
        }
      }
    }
  }, {
    root:       document.getElementById('playlist-body'),
    rootMargin: '80px 0px',
    threshold:  0,
  });
  return _lazyThumbObserver;
}

async function _fetchLazyThumb(placeholder) {
  if (!pw() || !placeholder.isConnected) return;
  const path    = placeholder.dataset.path;
  const kind    = placeholder.dataset.lazy;   // 'audio' | 'video'
  const idx     = parseInt(placeholder.closest('.pl-item')?.dataset.index ?? '-1', 10);
  if (!path) return;

  try {
    let dataUrl = null;

    if (kind === 'video') {
      dataUrl = videoThumbCache.get(path) || null;
      if (!dataUrl) {
        dataUrl = await pywebview.api.get_video_thumbnail(path);
      }
      if (dataUrl) {
        _thumbCacheSet(videoThumbCache, path, dataUrl);
        const track = idx >= 0 ? S.playlist[idx] : null;
        if (track) {
          const wasNew = !track.video_thumb;
          track.video_thumb = dataUrl;
          if (!track.cover_art) {
            track.cover_art = dataUrl;
            _thumbCacheSet(thumbCache, path, dataUrl);
            if (idx === S.currentIndex) applyArt(dataUrl);
            if (wasNew) _persistArtToServer(path, dataUrl, true);
          }
          if (wasNew) _persistArtToServer(path, dataUrl, true);
        }
      }
    } else {
      dataUrl = thumbCache.get(path) || null;
      if (!dataUrl) {
        dataUrl = await pywebview.api.get_cover_thumb(path);
      }
      if (dataUrl) _thumbCacheSet(thumbCache, path, dataUrl);
    }

    if (!dataUrl || !placeholder.isConnected) return;

    const img = document.createElement('img');
    img.className  = kind === 'video'
      ? 'pl-thumb pl-thumb-video-img'
      : 'pl-thumb';
    img.src        = dataUrl;
    img.alt        = '';
    img.draggable  = false;
    img.loading    = 'lazy';
    placeholder.replaceWith(img);

  } catch (e) {
    // Silently ignore — placeholder stays, no crash
  }
}


let audioContext;
let audioSource;
let equalizer;
let equalizerUI;
let playlistManager;

// ── EQ UI bootstrap (no AudioContext needed) ──────────────────
// EqualizerUI is created immediately at script load so:
//   1. The EQ overlay is rendered and interactive from the start.
//   2. equalizerUI.currentPreset is always available for persistAppState,
//      even before the user has ever pressed Play.
//   3. Preset selection and scheduleStateSave() work without AudioContext.
//
// A lightweight stub equalizer (no BiquadFilters, no AudioContext) is used
// until initAudioContext() is called — at which point the real Equalizer10Band
// takes over and equalizerUI.eq is swapped to it.
const _eqStub = {
  // Preset table — duplicated here so UI can populate dropdown without AudioContext
  presets: {
    'Custom':        [0,0,0,0,0,0,0,0,0,0],
    'Flat':          [0,0,0,0,0,0,0,0,0,0],
    'Acoustic':      [4,4,3,1,2,2,3,4,3,2],
    'Bass Boost':    [9,7,5,2,0,0,0,0,0,0],
    'Bass Cut':      [-4,-3,-1,0,0,0,0,1,2,2],
    'Classical':     [5,4,3,2,-1,-1,0,2,3,4],
    'Dance':         [4,6,2,0,0,-2,-2,-2,4,4],
    'Electronic':    [5,4,1,0,-2,2,1,2,5,6],
    'Hip-Hop':       [6,5,1,2,-1,-1,1,-2,2,3],
    'Jazz':          [4,3,1,2,-2,-2,0,2,4,5],
    'Metal':         [5,4,4,2,0,-2,2,4,5,6],
    'Pop':           [-2,-1,2,4,5,4,2,0,-1,-1],
    'R&B':           [3,7,5,1,-2,-1,2,3,3,4],
    'Rock':          [5,4,3,1,-1,-1,1,3,4,5],
    'Small Speakers':[ 6,5,4,3,2,0,-2,-3,-4,-5],
    'Spoken Word':   [-2,-1,0,1,5,5,4,2,0,-3],
    'Treble Boost':  [0,0,0,0,0,1,3,5,7,9],
    'Vocal':         [-2,-3,-2,1,4,5,4,2,0,-1],
  },
  bandNames: ['31Hz','62Hz','125Hz','250Hz','500Hz','1kHz','2kHz','4kHz','8kHz','16kHz'],
  _pendingValues: null,
  _lastSavedPreset: 'Flat',
  applyPreset(name) {
    const v = this.presets[name];
    if (!v) return null;
    this._pendingValues = v.slice();
    if (typeof pywebview !== 'undefined') {
      pywebview.api.save_eq_preset_name(name).catch(() => {});
    }
    return v;
  },
  getCurrentValues() {
    return this._pendingValues ? this._pendingValues.slice() : Array(10).fill(0);
  },
  setBandGain() {},
  getBandGain(i) { return this._pendingValues?.[i] ?? 0; },
  setAllBands(vals) { if (vals) this._pendingValues = vals.slice(); },
  saveCustomPreset(vals) {
    this.presets['Custom'] = vals.slice();
    if (typeof pywebview !== 'undefined') {
      pywebview.api.save_eq_custom(vals).catch(() => {});
      pywebview.api.save_eq_preset_name('Custom').catch(() => {});
    }
  },
  async initFromPython() {
    if (typeof pywebview === 'undefined') return;
    try {
      const bands = await pywebview.api.get_eq_custom();
      if (Array.isArray(bands) && bands.length === 10) this.presets['Custom'] = bands;
    } catch (_) {}
    try {
      const name = await pywebview.api.get_eq_preset_name();
      if (name && this.presets[name]) {
        this._lastSavedPreset = name;
        this.applyPreset(name);
        if (equalizerUI) equalizerUI.syncSlidersFromEq(name);
      }
    } catch (_) {}
  },
};

// Build the UI immediately against the stub
equalizerUI = new EqualizerUI(_eqStub);

// As soon as pywebview is ready, load the saved preset into the stub UI
// (initFromPython is called again on the real equalizer after AudioContext init)
window.addEventListener('pywebviewready', () => {
  _eqStub.initFromPython();
}, { once: true });

function initAudioContext() {
  if (audioContext) return; // already initialized

  audioContext = new (window.AudioContext || window.webkitAudioContext)();
  equalizer    = new Equalizer10Band(audioContext);

  // Swap stub → real equalizer in the existing UI instance
  // (avoids destroying and rebuilding the DOM overlay)
  equalizerUI.eq = equalizer;

  // Copy preset state from stub to real equalizer
  equalizer.presets['Custom'] = _eqStub.presets['Custom'].slice();

  // GainNode for ReplayGain normalization
  S._gainNode = audioContext.createGain();
  S._gainNode.gain.value = 1.0;

  // GainNode for fade in/out
  S._fadeGain = audioContext.createGain();
  S._fadeGain.gain.value = 1.0;
  _gainState = 'full'; // newly created node is always at full gain

  // Connect chain: source → EQ → normGain → fadeGain → analyser → destination
  if (!audioSource) {
    try {
      audioSource = audioContext.createMediaElementSource(audio);

      // ── Analyser tap (post-EQ, post-gain) ─────────────────────────
      // Placed AFTER fadeGain so visualizer reflects EQ + normalization.
      // fftSize 2048 → 1024 frequency bins (0–22kHz), good resolution
      // without hurting perf. smoothingTimeConstant handled manually in
      // getFreqData() with exponential moving average for tighter control.
      S.analyser = audioContext.createAnalyser();
      S.analyser.fftSize = 2048;
      S.analyser.smoothingTimeConstant = 0.0; // we do our own smoothing

      audioSource.connect(equalizer.input);
      equalizer.connect(S._gainNode);
      S._gainNode.connect(S._fadeGain);
      S._fadeGain.connect(S.analyser);
      S.analyser.connect(audioContext.destination);

      console.log('[MACAN] AudioContext chain: audio → EQ → normGain → fadeGain → analyser → dest');
      console.log(`[MACAN] Analyser ready: fftSize=${S.analyser.fftSize}, bins=${S.analyser.frequencyBinCount}`);

      // Switch mini visualizer to live mode now that analyser is ready
      initLiveMiniVis();

      // ── Art ring bass pulse ────────────────────────────────────────
      _startArtRingPulse();

    } catch(e) {
      console.error('[MACAN] createMediaElementSource failed:', e.name, e.message);
      // Analyser stays null — visualizers fall back to idle animation gracefully
    }
  }

  // Apply the preset that was selected in the stub (or restored from DB)
  // _pendingEqBands from _doStateRestore takes priority (exact band values)
  // over the stub's preset name (which may differ if user tweaked sliders).
  equalizer.initFromPython().then(() => {
    if (S._pendingEqBands) {
      equalizer.setAllBands(S._pendingEqBands);
      equalizerUI.syncSlidersFromEq(S._pendingEqPreset);
      S._pendingEqBands  = null;
      S._pendingEqPreset = null;
    } else {
      // No save_app_state bands — fall back to whatever initFromPython restored
      // (which is the eq_preset_name key), or the stub's pending values.
      const stubVals = _eqStub._pendingValues;
      if (stubVals) {
        equalizer.setAllBands(stubVals);
        equalizerUI.syncSlidersFromEq(equalizerUI.currentPreset);
      }
    }
  });
}


// ─── ART RING BASS PULSE ──────────────────────────────────────
// Drives #art-ring-outer rotation speed and album art scale with
// real-time bass energy from the analyser. Runs only while analyser
// is active; gracefully falls back to CSS animation when not playing.
//
// KEY: CSS `animation: ring-rotate` controls transform on this element.
// We must disable it before setting inline style.transform, otherwise
// the CSS animation wins and JS-driven rotation is invisible.
let _artRingAnimId  = null;
let _artRingAngle   = 0;
let _artBassSmooth  = 0;
let _artRingJsMode  = false; // true = JS driving rotation, CSS animation disabled

function _startArtRingPulse() {
  if (_artRingAnimId) return;
  const ringOuter = document.getElementById('art-ring-outer');
  const artImg    = document.getElementById('album-art');
  const BASS_BINS = 6; // log-scale bins 0–5 ≈ 20Hz–120Hz

  function pulse() {
    _artRingAnimId = requestAnimationFrame(pulse);

    if (!S.analyser || !S.isPlaying) {
      // ── Playback stopped / no analyser — restore CSS animation ──
      if (_artRingJsMode) {
        _artRingJsMode = false;
        if (ringOuter) {
          ringOuter.style.animation  = '';    // restore CSS animation
          ringOuter.style.transform  = '';
          ringOuter.style.opacity    = '';
          ringOuter.style.filter     = '';
        }
      }
      _artBassSmooth *= 0.88;
      if (artImg) artImg.style.transform = '';
      return;
    }

    // ── Analyser active — disable CSS animation, JS drives rotation ──
    if (!_artRingJsMode) {
      _artRingJsMode = true;
      if (ringOuter) {
        // Grab current CSS-animated angle so we don't jump on handoff
        const computed = getComputedStyle(ringOuter).transform;
        if (computed && computed !== 'none') {
          // Extract rotation angle from matrix(cos, sin, -sin, cos, 0, 0)
          const m = computed.match(/matrix\(([^,]+),([^,]+)/);
          if (m) {
            _artRingAngle = Math.round(
              Math.atan2(parseFloat(m[2]), parseFloat(m[1])) * (180 / Math.PI)
            );
          }
        }
        ringOuter.style.animation = 'none'; // kill CSS animation
      }
    }

    // Sample bass bins directly from analyser
    const raw = new Uint8Array(S.analyser.frequencyBinCount);
    S.analyser.getByteFrequencyData(raw);
    let bassSum = 0;
    for (let i = 0; i < BASS_BINS; i++) bassSum += raw[i];
    const bassRaw = bassSum / (BASS_BINS * 255);

    // Fast attack (0.5), slow decay (0.08)
    if (bassRaw > _artBassSmooth) _artBassSmooth += (bassRaw - _artBassSmooth) * 0.5;
    else                           _artBassSmooth += (bassRaw - _artBassSmooth) * 0.08;

    const bass = _artBassSmooth;

    // Rotation: 0.8 deg/frame baseline + up to 5 deg/frame on bass hits
    _artRingAngle += 0.8 + bass * 5.0;

    if (ringOuter) {
      ringOuter.style.transform = `rotate(${_artRingAngle}deg)`;
      // Opacity: 0.35 idle → 0.95 on kick
      ringOuter.style.opacity   = (0.35 + bass * 0.60).toFixed(3);
      // Glow: scales with bass up to 28px
      const glow = Math.round(bass * 28);
      ringOuter.style.filter    = glow > 2
        ? `drop-shadow(0 0 ${glow}px rgba(232,255,0,${(0.3 + bass * 0.6).toFixed(2)}))`
        : '';
    }

    // Album art subtle scale pulse — max 3%
    if (artImg && artImg.classList.contains('loaded')) {
      const scale = 1 + bass * 0.03;
      artImg.style.transform = `scale(${scale.toFixed(4)})`;
    }
  }
  pulse();
}

function _stopArtRingPulse() {
  if (_artRingAnimId) {
    cancelAnimationFrame(_artRingAnimId);
    _artRingAnimId = null;
  }
  _artRingJsMode = false;
  const ringOuter = document.getElementById('art-ring-outer');
  const artImg    = document.getElementById('album-art');
  if (ringOuter) {
    ringOuter.style.animation = '';
    ringOuter.style.transform = '';
    ringOuter.style.opacity   = '';
    ringOuter.style.filter    = '';
  }
  if (artImg) artImg.style.transform = '';
}



// Uses the W3C Media Session API (navigator.mediaSession).
//
// EdgeWebView2 requires these Chromium flags to be set BEFORE start:
//   --enable-features=HardwareMediaKeyHandling,MediaSessionService
// This is done in main.py via WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS.
//
// Cover art: EdgeWebView2 rejects data: URLs in MediaMetadata.artwork.
// Fix: convert data: → blob: URL via fetch()+URL.createObjectURL().
// Blob URLs are revoked and recreated each track change to avoid leaks.
// ═══════════════════════════════════════════════════════════════

let _smtcArtBlobUrl = null; // current blob: URL for cover art (revoked on next update)

async function _dataUrlToBlobUrl(dataUrl) {
  // Convert base64 data: URL → blob: URL (accepted by mediaSession artwork)
  try {
    const res  = await fetch(dataUrl);
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  } catch (e) {
    console.warn('[SMTC] blob conversion failed:', e.message);
    return null;
  }
}

function _detectMime(dataUrl) {
  // Extract mime type from data URL header e.g. "data:image/png;base64,..."
  const m = dataUrl && dataUrl.match(/^data:([^;]+);/);
  return m ? m[1] : 'image/jpeg';
}

// While an online radio station owns the OS media session (see radio-tv.js),
// the main player must not overwrite SMTC metadata / state or the taskbar card.
function _radioOwnsMedia() {
  return !!(window.RTV && typeof RTV.ownsMedia === 'function' && RTV.ownsMedia());
}

async function updateMediaSession(track, artSrc) {
  if (!('mediaSession' in navigator)) return;
  if (_radioOwnsMedia()) return;

  const title  = track.name   || '—';
  const artist = track.artist || 'Macan Media Player';
  const album  = track.album  || track.ext || 'MACAN';

  // Revoke previous blob URL to avoid memory leak
  if (_smtcArtBlobUrl) {
    URL.revokeObjectURL(_smtcArtBlobUrl);
    _smtcArtBlobUrl = null;
  }

  let artwork = [];
  if (artSrc) {
    if (artSrc.startsWith('data:')) {
      // Convert data: → blob: because EdgeWebView2 rejects data: in artwork
      const mime    = _detectMime(artSrc);
      const blobUrl = await _dataUrlToBlobUrl(artSrc);
      if (blobUrl) {
        _smtcArtBlobUrl = blobUrl;
        artwork = [
          { src: blobUrl, sizes: '512x512', type: mime },
          { src: blobUrl, sizes: '256x256', type: mime },
        ];
      }
    } else if (artSrc.startsWith('http') || artSrc.startsWith('blob:')) {
      // Already a usable URL
      artwork = [
        { src: artSrc, sizes: '512x512', type: 'image/jpeg' },
        { src: artSrc, sizes: '256x256', type: 'image/jpeg' },
      ];
    }
  }

  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title, artist, album, artwork });
    navigator.mediaSession.playbackState = S.isPlaying ? 'playing' : 'paused';
    console.log(`[SMTC] Updated: ${artist} — ${title} | art=${artwork.length > 0}`);
  } catch (e) {
    console.warn('[SMTC] MediaMetadata error:', e.message);
  }
}

function syncMediaSessionState() {
  if (!('mediaSession' in navigator)) return;
  if (_radioOwnsMedia()) return;

  navigator.mediaSession.playbackState = S.isPlaying ? 'playing' : 'paused';

  if (S.duration > 0 && Number.isFinite(S.duration)) {
    try {
      navigator.mediaSession.setPositionState({
        duration:     S.duration,
        playbackRate: activePlayer().playbackRate || 1,
        position:     Math.min(activePlayer().currentTime, S.duration),
      });
    } catch (e) { /* setPositionState not supported on all builds */ }
  }
}

function initMediaSessionHandlers() {
  if (!('mediaSession' in navigator)) {
    console.warn('[SMTC] navigator.mediaSession not available');
    return;
  }

  const handlers = {
    'play':          () => { if (activePlayer().paused) doPlay(activePlayer()); },
    'pause':         () => { if (!activePlayer().paused) activePlayer().pause(); },
    'previoustrack': () => prevTrack(),
    'nexttrack':     () => nextTrack(),
    'seekto':        details => {
      if (details.seekTime !== undefined && S.duration > 0) {
        activePlayer().currentTime = Math.min(details.seekTime, S.duration);
        syncMediaSessionState();
      }
    },
    'seekbackward':  details => {
      activePlayer().currentTime = Math.max(0, activePlayer().currentTime - (details.seekOffset || 10));
      syncMediaSessionState();
    },
    'seekforward':   details => {
      activePlayer().currentTime = Math.min(S.duration, activePlayer().currentTime + (details.seekOffset || 10));
      syncMediaSessionState();
    },
  };

  for (const [action, handler] of Object.entries(handlers)) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch (e) {
      // Some actions may not be supported in this WebView build
      console.warn(`[SMTC] Handler not supported: ${action}`);
    }
  }

  // Fix: Override 'pause' handler to apply fade-out before pausing
  try {
    navigator.mediaSession.setActionHandler('pause', () => {
      const p = activePlayer();
      if (!p.paused) {
        if (S.fadeEnabled && S._fadeGain && audioContext && !p.isVideo) {
          doFadeOut(() => { p.pause(); }, 'pause');
        } else {
          p.pause();
        }
      }
    });
  } catch (_) {}

  console.log('[SMTC] Media Session handlers registered');
}

// ─── SMTC HEARTBEAT ───────────────────────────────────────────
// Pushes metadata + position to SMTC every 5s, independent of
// timeupdate. Keeps OS overlay / taskbar thumbnail current when
// the window is minimized and DOM events may be throttled.
let _smtcHeartbeatId = null;
function startSmtcHeartbeat() {
  if (_smtcHeartbeatId) return;
  _smtcHeartbeatId = setInterval(() => {
    if (!('mediaSession' in navigator)) return;
    if (_radioOwnsMedia()) return;
    const track = S.playlist[S.currentIndex];
    if (!track) return;
    // Re-push full metadata if title has drifted after track switch while minimized
    const currentTitle = navigator.mediaSession.metadata?.title;
    if (currentTitle !== (track.name || '—')) {
      updateMediaSession(track, track.cover_art || null);
    }
    syncMediaSessionState();
  }, 5000);
}


// ─── RADIO <-> MAIN PLAYER HAND-OFF ───────────────────────────
// radio-tv.js calls window.pauseMainPlayer() when a station starts.
window.pauseMainPlayer = function () {
  try { const p = activePlayer(); if (p && !p.paused) p.pause(); } catch (_) {}
};

// Called by radio-tv.js when the radio lets go of the OS media session:
// re-install the main player's SMTC handlers and re-push the current track
// to SMTC + taskbar thumbnail (or reset them if nothing is loaded).
function restoreMainMediaSession() {
  initMediaSessionHandlers();
  try { navigator.mediaSession.setActionHandler('stop', null); } catch (_) {}
  const t = S.playlist[S.currentIndex];
  if ('mediaSession' in navigator) {
    if (t) updateMediaSession(t, t.cover_art || null);
    else { try { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none'; } catch (_) {} }
  }
  if (pw()) {
    pywebview.api.notify_play_state(!!S.isPlaying).catch(() => {});
    pywebview.api.update_taskbar_track(
      t ? (t.name || '') : 'Macan Media Player',
      t ? (t.artist || '') : '',
      t ? (t.cover_art || null) : null
    ).catch(() => {});
  }
}

// External transport (taskbar thumbbar buttons, global hotkeys — see main.py).
// Routes to the radio while it owns the media session, else to the main player.
function extTogglePlayPause() { if (_radioOwnsMedia()) RTV.toggleRadio();  else togglePlayPause(); }
function extPrevTrack()       { if (_radioOwnsMedia()) RTV.prevStation();  else prevTrack(); }
function extNextTrack()       { if (_radioOwnsMedia()) RTV.nextStation();  else nextTrack(); }


// ═══════════════════════════════════════════════════════════════
// MINI PLAYER — Floating draggable/resizable PiP video overlay
// ═══════════════════════════════════════════════════════════════

const MiniPlayer = (() => {
  let active  = false;
  let mpEl    = null;
  let mpVideo = null;

  // Drag state
  let dragging = false, dragStartX = 0, dragStartY = 0, elStartX = 0, elStartY = 0;
  // Resize state
  let resizing = false, resStartX = 0, resStartW = 0, resStartH = 0;

  // Seekbar elements/state
  let mpSeekbar = null, mpSeekTrack = null, mpSeekFill = null, mpSeekThumb = null;

  const MARGIN   = 12;
  const MIN_W    = 240;
  const MIN_H    = 135;
  const DEFAULT_W = 320;
  const DEFAULT_H = 180;

  function init() {
    mpEl    = document.getElementById('mini-player');
    mpVideo = document.getElementById('mp-video');
    if (!mpEl || !mpVideo) return;

    // Wire buttons
    document.getElementById('mp-play').onclick   = () => togglePlayPause();
    document.getElementById('mp-prev').onclick   = () => prevTrack();
    document.getElementById('mp-next').onclick   = () => nextTrack();
    document.getElementById('mp-expand').onclick = () => expandBack();
    document.getElementById('mp-close').onclick  = () => closeFromMini();

    // Drag via handle
    const handle = document.getElementById('mp-drag-handle');
    handle.addEventListener('mousedown', startDrag);
    document.addEventListener('mousemove', onDrag);
    document.addEventListener('mouseup',   stopDrag);

    // Resize via bottom-right handle
    const rh = document.getElementById('mp-resize-handle');
    rh.addEventListener('mousedown', startResize);
    document.addEventListener('mousemove', onResize);
    document.addEventListener('mouseup',   stopResize);

    // Seekbar — same interaction pattern as the fullscreen vc-seekbar,
    // but reads/writes mpVideo directly since mpVideo (not the main
    // <video>) is what's actually advancing while mini player is open.
    mpSeekbar   = document.getElementById('mp-seekbar');
    mpSeekTrack = mpSeekbar ? mpSeekbar.querySelector('.mp-seek-track') : null;
    mpSeekFill  = document.getElementById('mp-seek-fill');
    mpSeekThumb = document.getElementById('mp-seek-thumb');
    setupMpSeekbar();

    // Keep the mini seekbar in sync while mpVideo is actually playing.
    mpVideo.addEventListener('timeupdate', () => {
      if (S.mpSeekDragging) return;
      setMpSeekFill(_mpPct());
    });

    // Position — bottom-right by default
    resetPosition();
  }

  function _mpPct() {
    if (!mpVideo.duration || isNaN(mpVideo.duration)) return 0;
    return Math.max(0, Math.min(1, mpVideo.currentTime / mpVideo.duration));
  }

  function setMpSeekFill(pct) {
    if (!mpSeekFill || !mpSeekThumb) return;
    _setProgressFill(mpSeekFill, pct);
    mpSeekThumb.style.left = (pct * 100) + '%';
  }

  function setupMpSeekbar() {
    if (!mpSeekbar || !mpSeekTrack) return;

    function getPercent(e) {
      const r = mpSeekTrack.getBoundingClientRect();
      return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    }
    function applySeek(pct) {
      if (!mpVideo.duration || isNaN(mpVideo.duration)) return;
      mpVideo.currentTime = pct * mpVideo.duration;
    }

    mpSeekbar.addEventListener('mousedown', e => {
      e.preventDefault();
      S.mpSeekDragging = true;
      mpSeekbar.classList.add('dragging');
      setMpSeekFill(getPercent(e));
    });

    window.addEventListener('mousemove', e => {
      if (!S.mpSeekDragging) return;
      setMpSeekFill(getPercent(e));
    });

    window.addEventListener('mouseup', e => {
      if (!S.mpSeekDragging) return;
      S.mpSeekDragging = false;
      mpSeekbar.classList.remove('dragging');
      applySeek(getPercent(e));
    });

    mpSeekbar.addEventListener('click', e => applySeek(getPercent(e)));
  }

  function resetPosition() {
    if (!mpEl) return;
    mpEl.style.width  = DEFAULT_W + 'px';
    mpEl.style.height = DEFAULT_H + 'px';
    mpEl.style.right  = MARGIN + 'px';
    mpEl.style.bottom = MARGIN + 'px';
    mpEl.style.left   = '';
    mpEl.style.top    = '';
  }

  // ── DRAG ──────────────────────────────────────────────────────
  function startDrag(e) {
    e.preventDefault();
    dragging  = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    const rect = mpEl.getBoundingClientRect();
    elStartX   = rect.left;
    elStartY   = rect.top;
    mpEl.style.right  = '';
    mpEl.style.bottom = '';
  }
  function onDrag(e) {
    if (!dragging) return;
    const dx  = e.clientX - dragStartX;
    const dy  = e.clientY - dragStartY;
    const vw  = window.innerWidth;
    const vh  = window.innerHeight;
    const w   = mpEl.offsetWidth;
    const h   = mpEl.offsetHeight;
    const newX = Math.max(MARGIN, Math.min(vw - w - MARGIN, elStartX + dx));
    const newY = Math.max(MARGIN, Math.min(vh - h - MARGIN, elStartY + dy));
    mpEl.style.left = newX + 'px';
    mpEl.style.top  = newY + 'px';
  }
  function stopDrag()   { dragging = false; }

  // ── RESIZE ────────────────────────────────────────────────────
  function startResize(e) {
    e.preventDefault();
    resizing  = true;
    resStartX = e.clientX;
    resStartW = mpEl.offsetWidth;
    resStartH = mpEl.offsetHeight;
  }
  function onResize(e) {
    if (!resizing) return;
    const dx  = e.clientX - resStartX;
    const newW = Math.max(MIN_W, resStartW + dx);
    const newH = Math.round(newW * (9/16)); // maintain 16:9
    mpEl.style.width  = newW + 'px';
    mpEl.style.height = Math.max(MIN_H, newH) + 'px';
  }
  function stopResize() { resizing = false; }

  // ── OPEN / CLOSE ──────────────────────────────────────────────
  function open() {
    if (!mpEl || !mpVideo) return;
    if (active) return; // already open

    const mainVideo = document.getElementById('video-player');
    if (!mainVideo || !mainVideo.src) return;

    active = true;

    // Hide fullscreen video layer, show mini player
    videoLayer.classList.remove('active');
    document.getElementById('main-layout').style.display = '';

    // Mirror the video src and time to mpVideo
    mpVideo.src          = mainVideo.src;
    mpVideo.currentTime  = mainVideo.currentTime;
    mpVideo.volume       = mainVideo.volume;
    mpVideo.muted        = mainVideo.muted;
    mpVideo.playbackRate = mainVideo.playbackRate;

    // Pause the main video — mpVideo takes over output.
    // Only flag suppression if it's actually going to fire a 'pause' event
    // (i.e. it was playing); if it's already paused, no event fires and
    // the flag must stay false or it would wrongly swallow the NEXT
    // legitimate pause.
    if (!mainVideo.paused) {
      S.suppressMainVideoPauseEvent = true;
    }
    mainVideo.pause();
    mainVideo.muted = true;  // silence but keep src for expand-back

    resetPosition();
    mpEl.style.display = 'flex';

    if (!S.isPlaying) {
      mpVideo.pause();
    } else {
      mpVideo.play().catch(() => {});
    }

    updateMiniInfo();
    syncMiniPlayState(S.isPlaying);
    setMpSeekFill(_mpPct()); // show correct position immediately, don't wait for first timeupdate
    console.log('[MACAN] Mini player opened');
  }

  function expandBack() {
    if (!mpEl || !active) return;

    const mainVideo = document.getElementById('video-player');
    if (mainVideo) {
      // Sync position back from mpVideo
      mainVideo.currentTime = mpVideo.currentTime;
      mainVideo.muted       = false;
      if (!mpVideo.paused) {
        mainVideo.play().catch(() => {});
      }
    }

    mpVideo.pause();
    mpVideo.src = '';
    mpEl.style.display = 'none';
    active = false;

    // Restore fullscreen video layer
    videoLayer.classList.add('active');
    document.getElementById('main-layout').style.display = 'none';
    console.log('[MACAN] Mini player expanded back');
  }

  function closeFromMini() {
    if (!mpEl) return;

    // Stop everything
    mpVideo.pause();
    mpVideo.src = '';

    const mainVideo = document.getElementById('video-player');
    if (mainVideo) { mainVideo.muted = false; mainVideo.pause(); mainVideo.src = ''; }

    mpEl.style.display = 'none';
    active = false;
    setMpSeekFill(0);

    // Return to main layout (not fullscreen)
    videoLayer.classList.remove('active');
    document.getElementById('main-layout').style.display = '';
    onPlayState(false);
    setStatus('VIDEO CLOSED');
    // Restore cursor when exiting video
    if (S._showCursor) S._showCursor();
    clearTimeout(S.vcCursorTimer);
  }

  function updateMiniInfo() {
    const titleEl = document.getElementById('mp-title');
    if (titleEl && S.currentIndex >= 0 && S.playlist[S.currentIndex]) {
      titleEl.textContent = S.playlist[S.currentIndex].name;
    }
  }

  function syncMiniPlayState(playing) {
    const pi = document.getElementById('mp-icon-play');
    const pa = document.getElementById('mp-icon-pause');
    if (pi) pi.style.display = playing ? 'none'  : 'block';
    if (pa) pa.style.display = playing ? 'block' : 'none';
    if (active && mpVideo) {
      if (playing && mpVideo.paused)  mpVideo.play().catch(() => {});
      if (!playing && !mpVideo.paused) mpVideo.pause();
    }
  }

  function syncMiniVolume(vol) {
    if (mpVideo) {
      mpVideo.volume = vol / 100;
      mpVideo.muted  = S.isMuted;
    }
  }

  function isActive() { return active; }

  return { init, open, expandBack, closeFromMini, updateMiniInfo, syncMiniPlayState, syncMiniVolume, isActive };
})();

// ─── DOM ──────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const audio         = $('audio-player');
const video         = $('video-player');
const videoLayer    = $('video-layer');
const videoControls = $('video-controls');
const albumArt      = $('album-art');
const artPlaceholder= $('album-art-placeholder');
const artBlurBg     = $('art-blur-bg');
const trackTitle    = $('track-title');
const trackArtist   = $('track-artist');
const trackFormat   = $('track-format');
const trackType     = $('track-type');
const progressBar   = $('progress-bar');
const progressFill  = $('progress-fill');
const progressThumb = $('progress-thumb');

// onTimeUpdate() fires very frequently while a track/video plays. Animating
// it via style.width forces the browser to recompute layout (DOM reflow) on
// every single tick, which is what causes FPS drops / stutter on low-end
// devices. transform: scaleX() is compositor-only (GPU), so it never
// triggers layout — same visual result, none of the reflow cost.
// NOTE: this assumes the fill element's CSS width is 100% (so scaleX(pct)
// visually matches the old width:pct*100% behavior) and that
// transform-origin is anchored left, which this sets inline so no separate
// CSS edit is required.
function _setProgressFill(el, pct) {
  el.style.transformOrigin = 'left';
  el.style.transform = `scaleX(${pct})`;
}
const progressTrack = $('progress-track');
const timeCurrent   = $('time-current');
const timeTotal     = $('time-total');
const iconPlay      = $('icon-play');
const iconPause     = $('icon-pause');
const btnPlay       = $('btn-play');
const btnShuffle    = $('btn-shuffle');
const btnRepeat     = $('btn-repeat');
const repeatBadge   = $('repeat-badge');
const marqueeText   = $('marquee-text');
const marqueeClone  = $('marquee-text-clone');
const marqueeTrack  = $('marquee-track');
const playlistList  = $('playlist-list');
const playlistEmpty = $('playlist-empty');
const plCount       = $('pl-count');
const plDuration    = $('pl-duration-total');
const plStatus      = $('pl-status-text');
const volumeSlider  = $('volume-slider');
const volumeVal     = $('volume-val');
const miniCanvas    = $('mini-canvas');
const visCanvas     = $('vis-canvas');
const noiseCanvas   = $('noise-canvas');
// Video controls
const vcSeekbar     = $('vc-seekbar');
const vcSeekFill    = $('vc-seek-fill');
const vcSeekThumb   = $('vc-seek-thumb');
const vcTimeCur     = $('vc-time-current');
const vcTimeTotal   = $('vc-time-total');
const vcIconPlay    = $('vc-icon-play');
const vcIconPause   = $('vc-icon-pause');
const vcVolSlider   = $('vc-vol-slider');

const vcPreviewTooltip = $('vc-preview-tooltip');
const vcPreviewImg     = $('vc-preview-img');
const vcPreviewTime    = $('vc-preview-time');

// ═══════════════════════════════════════════════════════════════
// EQUALIZER & PLAYLIST MANAGER BUTTONS
// ═══════════════════════════════════════════════════════════════

const btnEqualizer = document.getElementById('btn-equalizer');
const btnPlaylistManager = document.getElementById('btn-playlist-manager');

// ─────────────────────────────────────────────────────────────────
// FIX: PlaylistManager and callbacks MUST be initialized AFTER S and
// DOM are defined. Moved here from the top of the file to prevent:
//   - ReferenceError: S is not defined
//   - ReferenceError: renderPlaylist/loadTrack/updatePlaylistMeta not defined
// ─────────────────────────────────────────────────────────────────
playlistManager = new PlaylistManager();

playlistManager.onSave(async (name) => {
  const tracks = S.playlist.map(item => ({
    path:     item.path,
    name:     item.name,
    artist:   item.artist   || '',
    album:    item.album    || '',
    duration: item.duration || 0,
    ext:      item.ext      || '',
    is_video: item.is_video || false,
  }));
  await playlistManager.saveCurrentPlaylist(name, tracks);
  setStatus(`PLAYLIST "${name}" SAVED`);
});

playlistManager.onLoad(async (name) => {
  if (!pw()) return;

  setStatus(`LOADING "${name}"…`);

  // Step 1: get file paths from the .m3u8 (fast Python call, no metadata)
  let paths;
  try {
    paths = await pywebview.api.get_playlist_paths(name);
  } catch (e) {
    console.error('[MACAN] get_playlist_paths error:', e);
    setStatus('ERROR READING PLAYLIST');
    return;
  }

  if (!paths || paths.length === 0) {
    setStatus('PLAYLIST IS EMPTY OR NOT FOUND');
    return;
  }

  // Step 2: stop current playback
  const p = activePlayer();
  p.pause();
  p.src = '';
  S.currentIndex = -1;
  onPlayState(false);

  // Step 3: clear Python queue, then add_tracks — identical to openFiles() flow
  try {
    await pywebview.api.clear_playlist();
    const playlist = await pywebview.api.add_tracks(paths);
    if (!playlist || playlist.length === 0) {
      setStatus('NO VALID TRACKS IN PLAYLIST');
      return;
    }
    S.playlist = playlist;
    _seedThumbCache(S.playlist);
    renderPlaylist();
    _rebuildTotalDuration();
    updatePlaylistMeta();
    setStatus(`LOADED "${name}" — ${playlist.length} TRACK(S)`);
    window.MacanBridge?.emit('queue:add', { tracks: playlist });
    loadTrack(0);
  } catch (e) {
    console.error('[MACAN] onLoad error:', e);
    setStatus('ERROR LOADING PLAYLIST');
  }
});

btnEqualizer.addEventListener('click', () => {
  // AudioContext init deferred to actual playback — UI is already available
  equalizerUI.toggle();
  if (window.AchievementSystem) AchievementSystem.record('eqOpened');
});

btnPlaylistManager.addEventListener('click', () => {
  playlistManager.toggle();
});

// ─── ONLINE ART CALLBACK (called from Python via evaluate_js) ─────────────
window.onOnlineArtReady = function(path, dataUrl) {
  if (!dataUrl) return;
  // Art penuh hanya untuk track yang sedang diputar; baris list pakai thumbnail kecil.
  if (S.currentIndex >= 0 && S.playlist[S.currentIndex]?.path === path) {
    applyArt(dataUrl);
  }
  _refreshRowThumb(path);
};

// Ambil thumbnail kecil dari Python lalu tukar placeholder baris (kalau terlihat).
async function _refreshRowThumb(path) {
  if (!pw()) return;
  try {
    const t = await pywebview.api.get_cover_thumb(path, true);
    if (!t) return;
    _thumbCacheSet(thumbCache, path, t);
    const idx = S.playlist.findIndex(x => x.path === path);
    if (idx < 0) return;
    const item = playlistList.querySelector(`.pl-item[data-index="${idx}"]`);
    const ph = item && item.querySelector('.pl-thumb-placeholder');
    if (ph) {
      const img = document.createElement('img');
      img.className = 'pl-thumb';
      img.src = t; img.alt = ''; img.draggable = false; img.loading = 'lazy';
      ph.replaceWith(img);
    }
  } catch (_) {}
}

// ─── VIDEO THUMBNAIL CALLBACK (called from Python via evaluate_js) ────────
// get_video_thumbnail() no longer blocks the JS<->Python bridge: on a cache
// miss it returns null right away and does the cv2 decode on a background
// thread in Python, pushing the result here once it's ready. Both call
// sites that use get_video_thumbnail() (_fetchLazyThumb's video branch,
// and the "now playing" header art fetch) will typically get null back
// immediately on a first-ever fetch — this callback is what actually
// paints the thumbnail in when it lands.
window.onVideoThumbReady = function(path, dataUrl) {
  if (!dataUrl) return;
  _thumbCacheSet(videoThumbCache, path, dataUrl);

  const idx = S.playlist.findIndex(t => t.path === path);
  if (idx >= 0) {
    const track = S.playlist[idx];
    const wasNew = !track.video_thumb;
    track.video_thumb = dataUrl;
    if (!track.cover_art) {
      track.cover_art = dataUrl;
      _thumbCacheSet(thumbCache, path, dataUrl);
    }
    // Swap the lazy placeholder -> real <img> if this row is still rendered
    const item = playlistList.querySelector(`.pl-item[data-index="${idx}"]`);
    if (item) {
      const placeholder = item.querySelector('.pl-thumb-placeholder');
      if (placeholder) {
        const img = document.createElement('img');
        img.className = 'pl-thumb pl-thumb-video-img';
        img.src = dataUrl; img.alt = ''; img.draggable = false; img.loading = 'lazy';
        placeholder.replaceWith(img);
      }
    }
    if (wasNew) _persistArtToServer(path, dataUrl, true);
  }

  // If this track is the one currently shown in the "now playing" panel,
  // update the big album-art view too.
  if (S.currentIndex >= 0 && S.playlist[S.currentIndex]?.path === path) {
    applyArt(dataUrl);
  }
};

// ═══════════════════════════════════════════════════════════════
// LYRICS MANAGER
// ═══════════════════════════════════════════════════════════════

const lyricsOverlay  = document.getElementById('lyrics-overlay');
const lyricsBody     = document.getElementById('lyrics-body');
const lyricsSyncBadge= document.getElementById('lyrics-sync-badge');
const lyricsTrackName= document.getElementById('lyrics-track-name');
const lyricsArtistName=document.getElementById('lyrics-artist-name');
const lyricsStatus   = document.getElementById('lyrics-status');
const lyricsRefetch  = document.getElementById('lyrics-refetch');
const btnLyrics      = document.getElementById('btn-lyrics');

btnLyrics.addEventListener('click', () => toggleLyrics());
document.getElementById('lyrics-close').addEventListener('click', () => closeLyrics());

// ── Converter button ─────────────────────────────────────────────────────
// Auto-inject the CONVERT button next to the clock if it doesn't exist in HTML
(function _injectConverterBtn() {
  if (document.getElementById('btn-converter')) {
    // Already exists in HTML — just bind it
    document.getElementById('btn-converter').addEventListener('click', () => {
      if (typeof openConverter === 'function') openConverter();
    });
    return;
  }

  // Not found in HTML — create and inject next to clock
  const btn = document.createElement('button');
  btn.id        = 'btn-converter';
  btn.title     = 'Converter';
  btn.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/>
      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>
    </svg>
    <span>CONVERT</span>`;

  Object.assign(btn.style, {
    display:       'flex',
    alignItems:    'center',
    gap:           '6px',
    background:    'rgba(200,255,0,0.10)',
    border:        '1px solid rgba(200,255,0,0.45)',
    color:         '#E8FF00',
    padding:       '6px 12px',
    borderRadius:  '4px',
    fontFamily:    "'Space Mono', monospace",
    fontSize:      '9px',
    fontWeight:    '700',
    letterSpacing: '1px',
    cursor:        'pointer',
    whiteSpace:    'nowrap',
    flexShrink:    '0',
    transition:    'all 0.2s ease',
  });

  btn.addEventListener('mouseenter', () => {
    btn.style.background   = 'rgba(200,255,0,0.22)';
    btn.style.borderColor  = '#c8ff00';
  });
  btn.addEventListener('mouseleave', () => {
    btn.style.background   = btn.classList.contains('active')
      ? 'rgba(200,255,0,0.22)' : 'rgba(200,255,0,0.10)';
    btn.style.borderColor  = btn.classList.contains('active')
      ? '#c8ff00' : 'rgba(200,255,0,0.45)';
  });

  btn.addEventListener('click', () => {
    if (typeof openConverter === 'function') openConverter();
  });

  // Insert before the wm-controls (minimize/close buttons) inside .header-right
  const headerRight = document.querySelector('.header-right');
  const wmControls  = document.querySelector('.wm-controls');
  if (headerRight && wmControls) {
    headerRight.insertBefore(btn, wmControls);
  } else if (headerRight) {
    headerRight.appendChild(btn);
  } else {
    // Last resort: append to top-bar
    const topBar = document.getElementById('top-bar');
    if (topBar) topBar.appendChild(btn);
  }
})();

// ── Cache Manager ─────────────────────────────────────────────────────────
(function _initCacheManager() {
  const overlay   = document.getElementById('cache-manager-overlay');
  const btnOpen   = document.getElementById('btn-cache-manager');
  const btnClose  = document.getElementById('cm-close');
  const btnRefresh = document.getElementById('cm-refresh');
  const btnClearAll = document.getElementById('cm-clear-all');
  if (!overlay || !btnOpen) return;

  // Size element refs
  const sizeEls = {
    webview2:   document.getElementById('cm-size-webview2'),
    albumart:   document.getElementById('cm-size-albumart'),
    lyrics:     document.getElementById('cm-size-lyrics'),
    videothumb: document.getElementById('cm-size-videothumb'),
  };
  const totalEl = document.getElementById('cm-total-size');

  // Individual clear buttons
  const clearBtns = {
    webview2:   document.getElementById('cm-clear-webview2'),
    albumart:   document.getElementById('cm-clear-albumart'),
    lyrics:     document.getElementById('cm-clear-lyrics'),
    videothumb: document.getElementById('cm-clear-videothumb'),
  };

  async function loadSizes() {
    // Set all to loading state
    Object.values(sizeEls).forEach(el => {
      if (el) { el.textContent = '…'; el.className = 'cm-entry-size loading'; }
    });
    if (totalEl) totalEl.textContent = '…';

    if (!pw()) {
      Object.values(sizeEls).forEach(el => {
        if (el) { el.textContent = 'N/A'; el.className = 'cm-entry-size'; }
      });
      if (totalEl) totalEl.textContent = 'N/A';
      return;
    }

    try {
      const data = await pywebview.api.get_cache_sizes();
      let totalBytes = 0;
      for (const [key, info] of Object.entries(data)) {
        const el = sizeEls[key];
        if (el) {
          el.textContent = info.size_str;
          el.className = 'cm-entry-size';
        }
        totalBytes += info.size_bytes || 0;
      }
      // Format total
      let t = totalBytes;
      let unit = 'B';
      if (t >= 1073741824) { t /= 1073741824; unit = 'GB'; }
      else if (t >= 1048576) { t /= 1048576; unit = 'MB'; }
      else if (t >= 1024) { t /= 1024; unit = 'KB'; }
      if (totalEl) totalEl.textContent = unit === 'B' ? `${t} B` : `${t.toFixed(1)} ${unit}`;
    } catch (e) {
      console.warn('[CacheManager] get_cache_sizes error:', e);
      Object.values(sizeEls).forEach(el => {
        if (el) { el.textContent = 'ERR'; el.className = 'cm-entry-size'; }
      });
    }
  }

  async function doClear(target, btn) {
    if (!pw()) return;
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '…';
    try {
      const result = await pywebview.api.clear_cache(target);
      if (!result.ok) console.warn('[CacheManager]', result.message);
    } catch (e) {
      console.warn('[CacheManager] clear_cache error:', e);
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
      await loadSizes();
    }
  }

  // Wire individual clear buttons
  for (const [key, btn] of Object.entries(clearBtns)) {
    if (btn) btn.addEventListener('click', () => doClear(key, btn));
  }

  // Clear all
  if (btnClearAll) {
    btnClearAll.addEventListener('click', async () => {
      if (!confirm('Clear ALL caches? This cannot be undone.')) return;
      btnClearAll.disabled = true;
      btnClearAll.textContent = 'CLEARING…';
      try {
        if (pw()) await pywebview.api.clear_cache('all');
      } catch (e) {
        console.warn('[CacheManager] clear_cache all error:', e);
      } finally {
        btnClearAll.disabled = false;
        btnClearAll.textContent = '🗑 CLEAR ALL';
        await loadSizes();
      }
    });
  }

  if (btnRefresh) btnRefresh.addEventListener('click', loadSizes);

  function openCacheManager() {
    overlay.classList.add('active');
    loadSizes();
  }
  function closeCacheManager() {
    overlay.classList.remove('active');
  }

  btnOpen.addEventListener('click', openCacheManager);
  if (btnClose) btnClose.addEventListener('click', closeCacheManager);
  overlay.addEventListener('click', e => { if (e.target === overlay) closeCacheManager(); });
})();
// ── Plugin Manager ───────────────────────────────────────────────────────────
(function _initPluginManager() {
  const overlay  = document.getElementById('plugin-manager-overlay');
  const btnOpen  = document.getElementById('btn-plugin-manager');
  const btnClose = document.getElementById('pm-close');
  const btnAdd   = document.getElementById('pm-add-btn');
  const listEl   = document.getElementById('pm-list');
  const emptyEl  = document.getElementById('pm-empty');
  if (!overlay || !btnOpen) return;

  let _plugins = [];   // last fetched list

  // ── Render ──────────────────────────────────────────────────────────────
  function render(plugins) {
    _plugins = plugins;
    listEl.innerHTML = '';

    if (!plugins.length) {
      emptyEl.style.display = 'flex';
      listEl.style.display  = 'none';
      return;
    }

    emptyEl.style.display = 'none';
    listEl.style.display  = '';

    plugins.forEach(p => {
      const row = document.createElement('div');
      row.className = 'plgm-row' + (p.enabled ? '' : ' plgm-row-disabled');
      row.dataset.filename = p.filename;

      // Icon
      const iconWrap = document.createElement('div');
      iconWrap.className = 'plgm-row-icon';
      iconWrap.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.24 12.24a6 6 0 0 0-8.49-8.49L5 10.5V19h8.5z"/><line x1="16" y1="8" x2="2" y2="22"/><line x1="17.5" y1="15" x2="9" y2="15"/></svg>';

      const info = document.createElement('div');
      info.className = 'plgm-row-info';

      const nameSpan = document.createElement('div');
      nameSpan.className   = 'plgm-row-name';
      nameSpan.textContent = p.filename.replace(/\.js$/, '');

      const metaSpan = document.createElement('div');
      metaSpan.className   = 'plgm-row-meta';
      metaSpan.textContent = p.size_str;

      info.appendChild(nameSpan);
      info.appendChild(metaSpan);

      const badge = document.createElement('span');
      badge.className   = 'plgm-badge ' + (p.enabled ? 'plgm-badge-on' : 'plgm-badge-off');
      badge.textContent = p.enabled ? 'ENABLED' : 'DISABLED';

      const actions = document.createElement('div');
      actions.className = 'plgm-row-actions';

      const toggleBtn = document.createElement('button');
      toggleBtn.className   = 'plgm-btn plgm-btn-toggle';
      toggleBtn.textContent = p.enabled ? 'DISABLE' : 'ENABLE';
      toggleBtn.addEventListener('click', () => togglePlugin(p.filename, !p.enabled, toggleBtn));

      const removeBtn = document.createElement('button');
      removeBtn.className   = 'plgm-btn plgm-btn-remove';
      removeBtn.textContent = 'REMOVE';
      removeBtn.addEventListener('click', () => removePlugin(p.filename, removeBtn));

      actions.appendChild(toggleBtn);
      actions.appendChild(removeBtn);

      row.appendChild(iconWrap);
      row.appendChild(info);
      row.appendChild(badge);
      row.appendChild(actions);
      listEl.appendChild(row);
    });
  }

  // ── Load plugins from Python ─────────────────────────────────────────────
  async function loadPlugins() {
    if (!pw()) { render([]); return; }
    try {
      const list = await pywebview.api.pm_list_plugins();
      render(list);
    } catch (e) {
      console.warn('[PluginManager] pm_list_plugins error:', e);
      render([]);
    }
  }

  // ── Toggle enable/disable ────────────────────────────────────────────────
  async function togglePlugin(filename, enable, btn) {
    if (!pw()) return;
    const orig = btn.textContent;
    btn.disabled    = true;
    btn.textContent = '…';
    try {
      const r = await pywebview.api.pm_set_enabled(filename, enable);
      if (r.ok) {
        await loadPlugins();
      } else {
        console.warn('[PluginManager] pm_set_enabled error:', r.error);
        btn.textContent = 'ERROR';
        setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 1500);
        return;
      }
    } catch (e) {
      console.warn('[PluginManager] toggle error:', e);
      btn.textContent = 'ERROR';
      setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 1500);
    }
  }

  // ── Remove plugin ────────────────────────────────────────────────────────
  async function removePlugin(filename, btn) {
    if (!pw()) return;
    if (!confirm(`Remove plugin "${filename.replace(/\.js$/, '')}"?
This cannot be undone.`)) return;
    const orig = btn.textContent;
    btn.disabled    = true;
    btn.textContent = '…';
    try {
      const r = await pywebview.api.pm_remove_plugin(filename);
      if (r.ok) {
        await loadPlugins();
      } else {
        console.warn('[PluginManager] pm_remove_plugin error:', r.error);
        btn.textContent = 'ERROR';
        setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 1500);
      }
    } catch (e) {
      console.warn('[PluginManager] remove error:', e);
      btn.textContent = 'ERROR';
      setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 1500);
    }
  }

  // ── Add plugin ───────────────────────────────────────────────────────────
  btnAdd.addEventListener('click', async () => {
    if (!pw()) return;
    btnAdd.disabled    = true;
    btnAdd.textContent = '…';
    try {
      const r = await pywebview.api.pm_add_plugin();
      if (r.ok) {
        await loadPlugins();
        setStatus('PLUGIN ADDED: ' + r.filename);
      } else if (r.error !== 'cancelled') {
        console.warn('[PluginManager] pm_add_plugin error:', r.error);
      }
    } catch (e) {
      console.warn('[PluginManager] add error:', e);
    } finally {
      btnAdd.disabled    = false;
      btnAdd.textContent = '+ ADD PLUGIN';
    }
  });

  // ── Open / Close ─────────────────────────────────────────────────────────
  function openPluginManager() {
    overlay.classList.add('active');
    loadPlugins();
  }
  function closePluginManager() {
    overlay.classList.remove('active');
  }

  btnOpen.addEventListener('click', openPluginManager);
  if (btnClose) btnClose.addEventListener('click', closePluginManager);
  overlay.addEventListener('click', e => {
    if (e.target === overlay) closePluginManager();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && overlay.classList.contains('active')) closePluginManager();
  });
})();

let _lyricsFullscreen = false;
let _lyricsEscHintTimer = null;

function _showLyricsEscHint() {
  let hint = document.getElementById('lyrics-esc-hint');
  if (!hint) {
    hint = document.createElement('div');
    hint.id = 'lyrics-esc-hint';
    hint.className = 'lyrics-esc-hint';
    hint.textContent = 'ESC — EXIT FULLSCREEN';
    document.body.appendChild(hint);
  }
  hint.classList.remove('hidden');
  clearTimeout(_lyricsEscHintTimer);
  // Auto-fade after 3s
  _lyricsEscHintTimer = setTimeout(() => hint.classList.add('hidden'), 3000);
}

function _hideLyricsEscHint() {
  const hint = document.getElementById('lyrics-esc-hint');
  if (hint) { hint.classList.add('hidden'); clearTimeout(_lyricsEscHintTimer); }
}

function _enterLyricsFullscreen() {
  _lyricsFullscreen = true;
  lyricsOverlay.classList.add('lyrics-fullscreen');
  const fsBtn = document.getElementById('lyrics-fullscreen');
  if (fsBtn) { fsBtn.classList.add('active'); fsBtn.textContent = 'EXIT FULLSCREEN'; }
  _showLyricsEscHint();
}

function _exitLyricsFullscreen() {
  _lyricsFullscreen = false;
  lyricsOverlay.classList.remove('lyrics-fullscreen');
  const fsBtn = document.getElementById('lyrics-fullscreen');
  if (fsBtn) { fsBtn.classList.remove('active'); fsBtn.textContent = 'FULLSCREEN MODE'; }
  _hideLyricsEscHint();
}

document.getElementById('lyrics-fullscreen').addEventListener('click', () => {
  _lyricsFullscreen ? _exitLyricsFullscreen() : _enterLyricsFullscreen();
});

// Close on overlay background click
lyricsOverlay.addEventListener('click', e => {
  if (e.target === lyricsOverlay) {
    // In fullscreen, background click exits fullscreen (not close)
    if (_lyricsFullscreen) { _exitLyricsFullscreen(); return; }
    closeLyrics();
  }
});

// Re-show ESC hint on mouse move while in lyrics fullscreen
lyricsOverlay.addEventListener('mousemove', () => {
  if (_lyricsFullscreen) _showLyricsEscHint();
});

// Refetch button
lyricsRefetch.addEventListener('click', () => {
  if (S.currentIndex >= 0) {
    fetchLyrics(S.playlist[S.currentIndex], true);
  }
});

// ── Load lyrics from local .lrc / .txt file ──────────────────
const lyricsFileInput = document.getElementById('lyrics-file-input');
document.getElementById('lyrics-load-file').addEventListener('click', () => {
  lyricsFileInput.value = '';   // reset so same file can be picked again
  lyricsFileInput.click();
});
lyricsFileInput.addEventListener('change', e => {
  const file = e.target.files[0];
  if (file) loadLyricsFromFile(file);
});

function toggleLyrics() {
  if (S.lyricsOpen) {
    closeLyrics();
  } else {
    openLyrics();
  }
}

function openLyrics() {
  lyricsOverlay.classList.add('active');
  if (window.AchievementSystem) AchievementSystem.record('lyricsOpened');
  S.lyricsOpen = true;
  btnLyrics.classList.add('active');

  const track = S.currentIndex >= 0 ? S.playlist[S.currentIndex] : null;
  if (track && !track.is_video) {
    fetchLyrics(track);
  } else {
    showLyricsIdle();
  }
}

function closeLyrics() {
  lyricsOverlay.classList.remove('active');
  S.lyricsOpen = false;
  btnLyrics.classList.remove('active');
  // Exit fullscreen if active
  if (_lyricsFullscreen) _exitLyricsFullscreen();
}

function showLyricsIdle() {
  lyricsTrackName.textContent = '—';
  lyricsArtistName.textContent = '—';
  lyricsSyncBadge.style.display = 'none';
  lyricsRefetch.style.display = 'none';
  lyricsStatus.textContent = 'IDLE';
  lyricsBody.innerHTML = `
    <div class="lyrics-idle">
      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#E8FF00" stroke-width="1" opacity="0.2">
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
      </svg>
      <p>PLAY A TRACK TO LOAD LYRICS</p>
    </div>`;
}

function showLyricsLoading(track) {
  lyricsTrackName.textContent  = track.name;
  lyricsArtistName.textContent = track.artist ? track.artist.toUpperCase() : '—';
  lyricsSyncBadge.style.display = 'none';
  lyricsRefetch.style.display   = 'none';
  lyricsStatus.textContent      = 'SEARCHING...';
  lyricsBody.innerHTML = `
    <div class="lyrics-loading">
      <div class="lyrics-spinner"></div>
      <span>FETCHING LYRICS</span>
    </div>`;
}

function showLyricsNotFound(track) {
  lyricsStatus.textContent    = 'NOT FOUND';
  lyricsRefetch.style.display = 'inline-block';
  lyricsBody.innerHTML = `
    <div class="lyrics-not-found">
      <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#E8FF00" stroke-width="1" opacity="0.2">
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
      </svg>
      <p>NO LYRICS FOUND</p>
      <small style="font-size:9px;color:var(--text-lo);">TRY REFETCH OR CHECK ARTIST/TITLE TAGS</small>
    </div>`;
}

function renderLyrics(data, track) {
  S.lyricsData = data;
  S.lyricsActiveLine = -1;
  lyricsSyncBadge.style.display = data.is_synced ? 'inline-block' : 'none';
  lyricsRefetch.style.display   = 'inline-block';
  lyricsStatus.textContent      = data.is_synced ? 'SYNCED (LRC)' : 'PLAIN TEXT';

  if (data.is_synced) {
    // Parse LRC lines: [mm:ss.xx] text
    const lrcLines = parseLRC(data.content);
    S.lyricsData.lines = lrcLines;
    let html = '<div class="lyrics-synced">';
    lrcLines.forEach((line, i) => {
      const txt = esc(line.text) || '&nbsp;';
      html += `<div class="lyric-line" data-index="${i}" data-time="${line.time}">${txt}</div>`;
    });
    html += '</div>';
    lyricsBody.innerHTML = html;

    // Click on line to seek
    lyricsBody.querySelectorAll('.lyric-line').forEach(el => {
      el.addEventListener('click', () => {
        const t = parseFloat(el.dataset.time);
        if (!isNaN(t)) {
          activePlayer().currentTime = t;
          if (activePlayer().paused) doPlay(activePlayer());
        }
      });
    });

    // Highlight current line
    highlightCurrentLyricLine();
  } else {
    lyricsBody.innerHTML = `<pre class="lyrics-plain">${esc(data.content)}</pre>`;
  }
}

function parseLRC(lrc) {
  const lines = [];
  const re = /\[(\d{1,3}):(\d{2})(?:[.:,](\d+))?\]\s*(.*)/;
  lrc.split('\n').forEach(rawLine => {
    const m = rawLine.match(re);
    if (m) {
      const min = parseInt(m[1]);
      const sec = parseInt(m[2]);
      const ms  = m[3] ? parseFloat('0.' + m[3]) : 0;
      lines.push({ time: min * 60 + sec + ms, text: (m[4] || '').trim() });
    }
  });
  return lines.sort((a, b) => a.time - b.time);
}

function highlightCurrentLyricLine() {
  if (!S.lyricsData?.is_synced || !S.lyricsData.lines) return;
  const cur = activePlayer().currentTime;
  const lines = S.lyricsData.lines;

  let activeIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (cur >= lines[i].time) { activeIdx = i; break; }
  }

  if (activeIdx === S.lyricsActiveLine) return;
  S.lyricsActiveLine = activeIdx;

  lyricsBody.querySelectorAll('.lyric-line').forEach((el, i) => {
    el.classList.toggle('active', i === activeIdx);
  });

  // Auto-scroll to active line
  if (activeIdx >= 0) {
    const el = lyricsBody.querySelector(`.lyric-line[data-index="${activeIdx}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
}

// ─── LOAD LYRICS FROM LOCAL FILE (.lrc / .txt) ───────────────
// Allows the user to manually load a lyrics file from disk.
// .lrc  → parsed as synced lyrics (LRC format, timestamps required)
// .txt  → loaded as plain-text lyrics (no sync)
function loadLyricsFromFile(file) {
  const track = S.currentIndex >= 0 ? S.playlist[S.currentIndex] : null;
  const ext    = file.name.split('.').pop().toLowerCase();

  // Show loading state
  if (track) {
    lyricsTrackName.textContent  = track.name;
    lyricsArtistName.textContent = track.artist ? track.artist.toUpperCase() : '—';
  }
  lyricsStatus.textContent      = 'LOADING FILE...';
  lyricsSyncBadge.style.display = 'none';
  lyricsRefetch.style.display   = 'none';
  lyricsBody.innerHTML = `
    <div class="lyrics-loading">
      <div class="lyrics-spinner"></div>
      <span>READING ${esc(file.name.toUpperCase())}</span>
    </div>`;

  const reader = new FileReader();
  reader.onload = ev => {
    const raw = ev.target.result;
    if (!raw || !raw.trim()) {
      lyricsStatus.textContent    = 'EMPTY FILE';
      lyricsRefetch.style.display = 'inline-block';
      lyricsBody.innerHTML = `
        <div class="lyrics-not-found">
          <p>FILE IS EMPTY</p>
          <small style="font-size:9px;color:var(--text-lo)">The selected file has no content.</small>
        </div>`;
      return;
    }

    // Detect synced (.lrc) vs plain (.txt or .lrc without timestamps)
    const hasTimestamps = /\[\d{1,3}:\d{2}/.test(raw);
    const isSynced      = ext === 'lrc' && hasTimestamps;

    const data = {
      content:   raw,
      is_synced: isSynced,
      source:    'local_file',
      filename:  file.name,
    };

    renderLyrics(data, track);

    // Update status badge
    lyricsStatus.textContent    = isSynced ? 'SYNCED (LRC)' : 'PLAIN TEXT';
    lyricsRefetch.style.display = 'inline-block';   // allow retry/re-fetch

    // Badge label reflects local file origin
    lyricsSyncBadge.textContent    = isSynced ? 'SYNCED' : 'LOCAL';
    lyricsSyncBadge.style.display  = 'inline-block';
  };
  reader.onerror = () => {
    lyricsStatus.textContent    = 'READ ERROR';
    lyricsRefetch.style.display = 'inline-block';
    lyricsBody.innerHTML = `
      <div class="lyrics-not-found">
        <p>COULD NOT READ FILE</p>
        <small style="font-size:9px;color:var(--text-lo)">Check file permissions or try again.</small>
      </div>`;
  };
  reader.readAsText(file, 'UTF-8');
}

async function fetchLyrics(track, forceRefetch = false) {
  if (!track || track.is_video) { showLyricsIdle(); return; }
  showLyricsLoading(track);

  if (!pw()) {
    showLyricsNotFound(track);
    return;
  }

  try {
    const result = await pywebview.api.get_lyrics(
      track.path,
      track.artist || '',
      track.name,
      track.duration || 0
    );
    if (result && result.content) {
      renderLyrics(result, track);
    } else {
      showLyricsNotFound(track);
    }
  } catch(e) {
    console.error('[Lyrics] Error:', e);
    showLyricsNotFound(track);
  }
}

// Initialize audio context on first user interaction (browser autoplay policy
// requires AudioContext to be created/resumed inside a user gesture).
// We listen on the document level so ANY click/keydown counts — not just btnPlay.
// This is important for restored sessions where audio may start before the user
// explicitly clicks Play.
function _initAudioCtxOnGesture() {
  // Resume suspended context on first gesture (browser autoplay policy).
  // Only unregister once audioContext actually exists and is running —
  // clicking on the landing page before AudioContext is created used to
  // remove this listener too early, leaving a later-created context suspended.
  if (!audioContext) return;
  if (audioContext.state === 'suspended') {
    audioContext.resume().then(() => {
      if (audioContext && audioContext.state === 'running') {
        document.removeEventListener('click',   _initAudioCtxOnGesture);
        document.removeEventListener('keydown', _initAudioCtxOnGesture);
      }
    }).catch(() => {});
  } else if (audioContext.state === 'running') {
    document.removeEventListener('click',   _initAudioCtxOnGesture);
    document.removeEventListener('keydown', _initAudioCtxOnGesture);
  }
}
document.addEventListener('click',   _initAudioCtxOnGesture);
document.addEventListener('keydown', _initAudioCtxOnGesture);

// ─── ACTIVE PLAYER helper ─────────────────────────────────────
function activePlayer() {
  return S.currentIndex >= 0 && S.playlist[S.currentIndex]?.is_video ? video : audio;
}

function pw() { return typeof pywebview !== 'undefined'; }

// ─── INIT ─────────────────────────────────────────────────────
window.addEventListener('load', () => {
  initNoise();
  initClock();
  initBgVis();
  initIdleMiniVis();
  setupAudioEvents();
  setupVideoEvents();
  setupSeekbar();
  setupVcSeekbar();
  setupVideoControls();
  setupVideoPlaylistPanel();
  setupCinematicLighting();
  setupVideoContextMenu();
  _setupPlaylistDelegation(); // one delegated listener set on #playlist-list instead of per-row listeners

  audio.volume = S.volume / 100;
  video.volume = S.volume / 100;

  // crossOrigin required for createMediaElementSource() — without this,
  // Chromium blocks the Web Audio API tap even on http://127.0.0.1 URLs.
  // Must be set BEFORE any src is assigned to take effect.
  audio.crossOrigin = 'anonymous';
  // Note: video intentionally NOT set — video visualizer not implemented.

  updateVolumeUI(S.volume);
  syncVcVolume(S.volume);

  // Bind buttons
  $('btn-close').onclick     = () => { if(pw()) pywebview.api.close_app(); else window.close(); };
  $('btn-minimize').onclick  = () => pw() && pywebview.api.minimize_app();
  btnPlay.onclick            = () => {
    const wasPaused = activePlayer().paused;
    togglePlayPause();
    if (videoLayer.classList.contains('active')) {
      flashCenterOverlay(wasPaused ? 'play' : 'pause');
    }
  };
  $('btn-prev').onclick      = prevTrack;
  $('btn-next').onclick      = nextTrack;
  btnShuffle.onclick         = toggleShuffle;
  btnRepeat.onclick          = cycleRepeat;
  $('btn-mute').onclick      = toggleMute;
  $('btn-add-files').onclick = openFiles;
  $('btn-add-folder').onclick= openFolder;
  $('btn-clear').onclick     = clearPlaylist;
  $('search-input').oninput  = e => filterPlaylist(e.target.value);
  volumeSlider.oninput       = e => setVolume(+e.target.value);
  vcVolSlider.oninput        = e => setVolume(+e.target.value);

  // Video overlay buttons
  $('vc-play').onclick        = () => {
    const wasPaused = activePlayer().paused;
    togglePlayPause();
    flashCenterOverlay(wasPaused ? 'play' : 'pause');
  };
  $('vc-prev').onclick        = prevTrack;
  $('vc-next').onclick        = nextTrack;
  $('vc-close').onclick       = closeVideo;
  $('vc-mute').onclick        = toggleMute;
  $('vc-fullscreen').onclick  = () => pw() && pywebview.api.toggle_fullscreen();
  $('vc-miniplayer').onclick  = () => MiniPlayer.open();

  // Init mini player drag/resize/controls
  MiniPlayer.init();

  // Init Normal/Performance mode dropdown menu
  _setupModeMenu();

  // Init SMTC (Media Session API) handlers
  initMediaSessionHandlers();
  startSmtcHeartbeat();

  // ─── STATE RESTORE ──────────────────────────────────────────
  // FIX: Use event-driven readiness instead of a fragile setTimeout.
  // pywebview fires window.pywebviewready when the JS bridge is ready.
  // We also check pw() synchronously in case it fired before this ran.
  if (pw()) {
    _doStateRestore();
  } else {
    window.addEventListener('pywebviewready', () => _doStateRestore(), { once: true });
  }
});

// ─── STATE RESTORE (event-driven, called once pywebview is ready) ──────────
async function _doStateRestore() {
  try {
    setStatus('RESTORING SESSION...');

    // FIX: Both calls in parallel — avoids sequential await waterfall latency
    const [saved, state] = await Promise.all([
      pywebview.api.get_playlist().catch(() => []),
      pywebview.api.get_app_state().catch(() => ({}))
    ]);

    // ── 1. Resolve saved index BEFORE rendering playlist ────
    // Menentukan index lagu terakhir lebih dulu supaya virtual scroll
    // langsung melompat ke posisi lagu terakhir & hanya merender/memuat
    // artwork untuk baris yang terlihat di viewport (tidak memuat dari index 0).
    let savedIdx = (state && typeof state === 'object' && typeof state.currentIndex === 'number')
      ? state.currentIndex : -1;
    const savedPath = (state && typeof state === 'object' && typeof state.currentPath === 'string')
      ? state.currentPath : '';

    if (Array.isArray(saved) && saved.length) {
      if (savedPath) {
        if (savedIdx < 0 || savedIdx >= saved.length || saved[savedIdx]?.path !== savedPath) {
          const foundIdx = saved.findIndex(t => t && t.path === savedPath);
          if (foundIdx >= 0) savedIdx = foundIdx;
        }
      }
      if (savedIdx < 0 || savedIdx >= saved.length) savedIdx = -1;

      S.playlist = saved;
      if (savedIdx >= 0) S.currentIndex = savedIdx;
      _seedThumbCache(S.playlist);
      renderPlaylist({
        scrollToIndex: savedIdx >= 0 ? savedIdx : 0,
        instant: true,
      });
      _rebuildTotalDuration();
      updatePlaylistMeta();
    } else {
      savedIdx = -1;
    }

    // ── 2. Restore settings ─────────────────────────────────
    if (state && typeof state === 'object') {
      if (typeof state.volume === 'number' && Number.isFinite(state.volume)) {
        S.volume = Math.max(0, Math.min(100, state.volume));
        audio.volume = video.volume = S.volume / 100;
        updateVolumeUI(S.volume);
        syncVcVolume(S.volume);
      }
      if (state.isShuffle !== undefined) {
        S.isShuffle = state.isShuffle;
        btnShuffle.classList.toggle('active', S.isShuffle);
      }
      if (state.repeatMode !== undefined) {
        S.repeatMode = state.repeatMode;
        btnRepeat.classList.toggle('active', S.repeatMode !== 'none');
        repeatBadge.style.display = S.repeatMode === 'one' ? 'flex' : 'none';
      }
      if (state.fadeEnabled  !== undefined) S.fadeEnabled  = state.fadeEnabled;
      if (state.fadeDuration !== undefined) S.fadeDuration = state.fadeDuration;
      if (state.normEnabled  !== undefined) S.normEnabled  = state.normEnabled;
      if (state.crossfadeEnabled  !== undefined) S.crossfadeEnabled  = state.crossfadeEnabled;
      if (state.crossfadeDuration !== undefined) S.crossfadeDuration = state.crossfadeDuration;

      // FIX: Store EQ bands as pending — AudioContext may not exist yet.
      // If AudioContext is already initialized (e.g. user had interacted before
      // this restore path runs), apply immediately so audio effect is live.
      // Otherwise applied in initAudioContext() on first user interaction.
      if (Array.isArray(state.eqBands) && state.eqBands.length === 10) {
        if (equalizer && audioContext) {
          equalizer.setAllBands(state.eqBands);
          if (equalizerUI) equalizerUI.syncSlidersFromEq(state.eqPreset || null);
        } else {
          S._pendingEqBands  = state.eqBands;
          S._pendingEqPreset = state.eqPreset || null;
        }
      }

      // ── 3. Restore last track + seek position ──────────────
      const savedPos = typeof state.seekPosition  === 'number' ? state.seekPosition : 0;

      if (savedIdx >= 0 && savedIdx < S.playlist.length) {
        S.currentIndex = savedIdx;
        const track = S.playlist[savedIdx];

        updateTrackInfo(track);
        updatePlaylistHighlight(savedIdx, { instant: true, force: true });
        applyNormalization(track);
        setStatus(`PAUSED — ${track.name}`);

        // Resolve the streamable http:// URL from Python media server
        let srcUrl = '';
        try {
          const resolved = await pywebview.api.get_file_url(track.path);
          if (resolved) { srcUrl = resolved; track.url = resolved; }
        } catch(e) {
          console.warn('[MACAN] URL resolve failed on restore:', e);
          srcUrl = track.url || '';
        }

        if (!srcUrl) {
          setStatus('READY (could not resolve last track URL)');
          S._restoreComplete = true;
          return;
        }

        const player = track.is_video ? video : audio;

        if (track.is_video) {
          videoLayer.classList.add('active');
          $('main-layout').style.display = 'none';
          $('vc-title-text').textContent = track.name.toUpperCase();
        } else {
          videoLayer.classList.remove('active');
          $('main-layout').style.display = '';
        }

        // FIX: Initialise AudioContext NOW — before audio.src is assigned.
        // createMediaElementSource() internally reloads the element if src
        // is already set, causing a 1-2s glitch back to position 0.
        // Creating the context here (pre-src) avoids that entirely.
        // AudioContext is allowed to be created without a user gesture;
        // only resume() requires one — handled by _initAudioCtxOnGesture.
        initAudioContext();

        // FIX: Store seek target BEFORE setting src so onMeta() (which fires
        // on loadedmetadata) can consume it. This eliminates the race between
        // addEventListener('loadedmetadata', fn) and player.load().
        if (savedPos > 0) {
          S._seekPending = { position: savedPos };
        }

        player.src = srcUrl;
        player.load(); // triggers loadedmetadata → onMeta → seek applied there
      } else {
        setStatus('READY');
      }
    } else {
      setStatus('READY');
    }
  } catch(e) {
    console.warn('[MACAN] State restore failed:', e);
    setStatus('READY');
  } finally {
    S._restoreComplete = true;
  }
}

// ─── CLOCK ────────────────────────────────────────────────────
function initClock() {
  const DAYS = ['SUN','MON','TUE','WED','THU','FRI','SAT'];
  function tick() {
    const n = new Date();
    const H = String(n.getHours()).padStart(2,'0');
    const M = String(n.getMinutes()).padStart(2,'0');
    const Sc= String(n.getSeconds()).padStart(2,'0');
    $('clock-time').textContent = `${H}:${M}:${Sc}`;
    $('clock-date').textContent = `${DAYS[n.getDay()]} ${String(n.getDate()).padStart(2,'0')}`;
  }
  tick(); setInterval(tick, 1000);
}

// ─── NOISE ────────────────────────────────────────────────────
function initNoise() {
  const ctx = noiseCanvas.getContext('2d');
  // PERF: render noise at reduced resolution and let CSS upscale it —
  // generating full-resolution random pixels every frame was the single
  // biggest cause of scroll/UI jank (millions of Math.random() calls/sec).
  const NOISE_SCALE = 4;
  function resize() {
    noiseCanvas.width  = Math.ceil(innerWidth  / NOISE_SCALE);
    noiseCanvas.height = Math.ceil(innerHeight / NOISE_SCALE);
  }
  resize();
  window.addEventListener('resize', resize);

  let _lastNoiseTs = 0;
  const NOISE_INTERVAL = 80; // ~12fps — noise doesn't need 60fps to read as "alive"

  function drawNoise(ts) {
    if (ts - _lastNoiseTs > NOISE_INTERVAL) {
      _lastNoiseTs = ts;
      const img = ctx.createImageData(noiseCanvas.width, noiseCanvas.height);
      for (let i = 0; i < img.data.length; i += 4) {
        const v = Math.random() * 255;
        img.data[i] = img.data[i+1] = img.data[i+2] = v;
        img.data[i+3] = 25;
      }
      ctx.putImageData(img, 0, 0);
    }
    requestAnimationFrame(drawNoise);
  }
  requestAnimationFrame(drawNoise);
}

// ─── BG VISUALIZER ────────────────────────────────────────────
// ─── BG VISUALIZER (Enhanced) ────────────────────────────────
// Multi-layer: floating particles + spectrum bars + circular rings
function initBgVis() {
  const ctx = visCanvas.getContext('2d');
  function resize() { visCanvas.width = innerWidth; visCanvas.height = innerHeight; }
  resize();
  window.addEventListener('resize', resize);

  // Particle system
  const PARTICLE_COUNT = 55;
  const particles = Array.from({ length: PARTICLE_COUNT }, () => ({
    x: Math.random() * innerWidth,
    y: Math.random() * innerHeight,
    vx: (Math.random() - 0.5) * 0.4,
    vy: (Math.random() - 0.5) * 0.4,
    r: Math.random() * 1.8 + 0.5,
    alpha: Math.random() * 0.4 + 0.1,
    pulse: Math.random() * Math.PI * 2,
    pulseSpeed: Math.random() * 0.02 + 0.005,
    freq: Math.floor(Math.random() * 128), // maps to smoothData[0..127] log-scale
  }));

  // PERF: adaptive quality + artificial framerate cap for the "isActive"
  // (music playing) branch. This layer is purely decorative, but its cost
  // scales with PARTICLE_COUNT^2 (the connection-line pass below checks
  // every particle against every other) plus a 128-bar gradient spectrum,
  // all at whatever rate requestAnimationFrame fires — normally 60fps.
  // On low-end machines that's a real, sustained CPU cost just for a
  // background flourish.
  //   1) Frame-rate cap: while active, only do the actual draw work at
  //      most ~30fps instead of chasing 60 — halves the steady-state cost
  //      with no visible difference for ambient particles.
  //   2) Adaptive particle count: if frames are still coming in slow even
  //      at the 30fps budget (a sign the machine is genuinely struggling),
  //      quietly shrink how many particles get simulated/drawn. This is a
  //      one-shot downgrade (not a constant flip-flop) to keep things
  //      visually stable rather than stuttering between quality levels.
  const ACTIVE_FRAME_INTERVAL = 1000 / 30; // cap: 30fps while isActive
  let _lastActiveDrawTs = 0;
  let _activeFrameDeltas = [];
  let _activeParticleCount = PARTICLE_COUNT;
  let _particleCountLocked = false;

  let phase = 0;
  let smoothData = new Float32Array(128).fill(0);

  // Precompute log-scale bin mapping for 128 bars (same principle as mini vis)
  const BG_BARS       = 128;
  const BG_MIN_FREQ   = 20;
  const BG_MAX_FREQ   = 20000;
  const bgBarBins     = new Uint16Array(BG_BARS);
  // Populated lazily once analyser is connected (sampleRate known then)
  let bgBinsReady     = false;

  function _ensureBgBins() {
    if (bgBinsReady || !S.analyser) return;
    const sr  = audioContext?.sampleRate || 44100;
    const bc  = S.analyser.frequencyBinCount;
    for (let i = 0; i < BG_BARS; i++) {
      const f = BG_MIN_FREQ * Math.pow(BG_MAX_FREQ / BG_MIN_FREQ, i / (BG_BARS - 1));
      bgBarBins[i] = Math.min(bc - 1, Math.round(f / (sr / 2) * bc));
    }
    bgBinsReady = true;
  }

  function getFreqData() {
    if (S.analyser) {
      _ensureBgBins();
      const bc  = S.analyser.frequencyBinCount;
      const raw = new Uint8Array(bc);
      S.analyser.getByteFrequencyData(raw);

      // Map log-scale bins to smoothData[0..127]
      for (let i = 0; i < smoothData.length; i++) {
        const bin    = bgBinsReady ? bgBarBins[i] : Math.floor(i / smoothData.length * bc * 0.65);
        const target = raw[bin] / 255;
        // Fast attack (0.3), slow decay (0.12) for natural feel
        if (target > smoothData[i]) smoothData[i] += (target - smoothData[i]) * 0.3;
        else                         smoothData[i] += (target - smoothData[i]) * 0.12;
      }
    } else {
      // No analyser (AudioContext not yet init) — gentle idle breathing only
      for (let i = 0; i < smoothData.length; i++) {
        const target = Math.abs(Math.sin(i * 0.12 + phase * 0.5)) * 0.10;
        smoothData[i] += (target - smoothData[i]) * 0.05;
      }
    }
    return smoothData;
  }

  function draw(ts) {
    const W = visCanvas.width, H = visCanvas.height;
    // isActive: real analyser data available (not just simulated idle breathing)
    const isActive = !!(S.analyser && S.isPlaying);

    if (isActive) {
      // Frame-rate cap: skip the heavy draw work if we're being called
      // faster than the 30fps budget. Still re-arm requestAnimationFrame
      // so the loop keeps ticking and stays in sync with the display.
      if (_lastActiveDrawTs && ts && (ts - _lastActiveDrawTs) < ACTIVE_FRAME_INTERVAL) {
        requestAnimationFrame(draw);
        return;
      }
      // Adaptive quality: if actual frame spacing is still well above our
      // 30fps target (i.e. the machine can't even keep up with the capped
      // rate), permanently drop the particle count once rather than
      // re-checking every frame — avoids visual flicker from repeatedly
      // toggling quality up and down.
      if (_lastActiveDrawTs && ts) {
        _activeFrameDeltas.push(ts - _lastActiveDrawTs);
        if (_activeFrameDeltas.length > 20) _activeFrameDeltas.shift();
        if (!_particleCountLocked && _activeFrameDeltas.length === 20) {
          const avgDelta = _activeFrameDeltas.reduce((a, b) => a + b, 0) / 20;
          if (avgDelta > (ACTIVE_FRAME_INTERVAL * 1.6) && _activeParticleCount > 20) {
            _activeParticleCount = Math.max(20, _activeParticleCount - 20);
          }
          _particleCountLocked = true;
        }
      }
      _lastActiveDrawTs = ts || performance.now();
    }

    const data = getFreqData();
    // Bass ≈ bins 1–5 (log-scale: ~20–100Hz), mid ≈ bins 20–30 (~500Hz–2kHz)
    const bass = (data[1] + data[2] + data[3] + data[4] + data[5]) / 5;
    const mid  = (data[20] + data[24] + data[28]) / 3;

    ctx.clearRect(0, 0, W, H);

    // ── Layer 1: bottom spectrum bars ──────────────────────────
    const bars = 72, bw = W / bars;
    for (let i = 0; i < bars; i++) {
      const t = i / bars;
      const di = Math.floor(t * data.length * 0.65);
      const amp = data[di];
      const h = isActive
        ? amp * H * 0.42 + 4
        : Math.abs(Math.sin(t * Math.PI * 2.5 + phase)) * 28 + 4;

      // Multi-colour gradient: acid yellow → cyan tint at peaks
      const g = ctx.createLinearGradient(0, H, 0, H - h);
      g.addColorStop(0, `rgba(232,255,0,${isActive ? amp * 0.5 + 0.05 : 0.08})`);
      g.addColorStop(0.6, `rgba(200,255,80,${isActive ? amp * 0.3 : 0.04})`);
      g.addColorStop(1, `rgba(100,255,220,${isActive ? amp * 0.15 : 0.02})`);
      ctx.fillStyle = g;

      const x = i * bw;
      const rr = 1;
      ctx.beginPath();
      ctx.moveTo(x + rr, H);
      ctx.lineTo(x + bw - rr - 2, H);
      ctx.lineTo(x + bw - rr - 2, H - h + rr);
      ctx.arcTo(x + bw - rr - 2, H - h, x + bw - rr - 2 - rr, H - h, rr);
      ctx.lineTo(x + rr, H - h);
      ctx.arcTo(x, H - h, x, H - h + rr, rr);
      ctx.closePath();
      ctx.fill();
    }

    // ── Layer 2: mid-screen waveform ribbon ───────────────────
    if (isActive) {
      ctx.beginPath();
      const wy = H * 0.62;
      const wamp = mid * H * 0.08 + 6;
      for (let x = 0; x <= W; x += 3) {
        const t = x / W;
        const di = Math.floor(t * data.length * 0.8);
        const y = wy + Math.sin(t * Math.PI * 8 + phase * 3) * wamp * (data[di] + 0.1) * 1.4;
        x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.strokeStyle = `rgba(232,255,0,${0.08 + mid * 0.18})`;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // ── Layer 3: floating particles ───────────────────────────
    // PERF: connection check is now i vs j>i only (half the comparisons
    // of the previous "every particle vs every other particle" version).
    // Also bounded by _activeParticleCount, which the adaptive-quality
    // check above may have shrunk on sustained slow frames.
    const pCount = isActive ? _activeParticleCount : particles.length;
    for (let pi = 0; pi < pCount; pi++) {
      const p = particles[pi];
      p.pulse += p.pulseSpeed * (1 + bass * 3);
      const freqAmp = data[p.freq] || 0;
      const boost = isActive ? freqAmp * 2.5 : 0;
      const alpha = p.alpha * (0.5 + 0.5 * Math.sin(p.pulse)) + boost * 0.3;
      const radius = p.r * (1 + boost * 1.2);

      ctx.beginPath();
      ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(232,255,0,${Math.min(alpha, 0.85)})`;
      ctx.fill();

      // Particle connections (nearby only) — only check forward neighbors
      for (let qi = pi + 1; qi < pCount; qi++) {
        const q = particles[qi];
        const dx = q.x - p.x, dy = q.y - p.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < 90) {
          ctx.beginPath();
          ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y);
          ctx.strokeStyle = `rgba(232,255,0,${(1 - dist / 90) * 0.06 * (1 + bass)})`;
          ctx.lineWidth = 0.5;
          ctx.stroke();
        }
      }

      // Move + wrap
      p.x += p.vx * (1 + bass * 2);
      p.y += p.vy * (1 + bass * 2);
      if (p.x < -10) p.x = W + 10;
      if (p.x > W + 10) p.x = -10;
      if (p.y < -10) p.y = H + 10;
      if (p.y > H + 10) p.y = -10;
    }

    // ── Layer 4: top scanline / grid accent ───────────────────
    if (isActive && bass > 0.3) {
      ctx.strokeStyle = `rgba(232,255,0,${(bass - 0.3) * 0.12})`;
      ctx.lineWidth = 1;
      for (let y = 0; y < H; y += 40) {
        ctx.beginPath();
        ctx.moveTo(0, y); ctx.lineTo(W, y);
        ctx.stroke();
      }
    }

    phase += 0.008;

    // PERF: when nothing is playing (no analyser data), this whole layered
    // draw is just idle decoration — no need to burn a full 60fps on it.
    // Dropping to ~15fps while idle frees up the main thread significantly,
    // most noticeably for scroll smoothness in the playlist.
    if (isActive) {
      requestAnimationFrame(draw);
    } else {
      setTimeout(() => requestAnimationFrame(draw), 66);
    }
  }
  draw();
}

// ─── MINI VISUALIZER (Multi-mode) ──────────────────────────────
// Modes: bars | wave | scope | mirror | dots
let miniAnimId = null;
const VIS_MODES = ['bars', 'wave', 'scope', 'mirror', 'dots'];
const VIS_MODE_LABELS = {
  bars:   'BAR SPECTRUM',
  wave:   'WAVEFORM',
  scope:  'OSCILLOSCOPE',
  mirror: 'MIRROR BARS',
  dots:   'DOT STORM',
};
// Restore saved vis mode — try Python SQLite first (most reliable),
// fall back to localStorage as immediate cache before pywebview is ready.
let currentVisMode = (() => {
  try {
    const saved = parseInt(localStorage.getItem('macan_vis_mode') || '0', 10);
    return (saved >= 0 && saved < VIS_MODES.length) ? saved : 0;
  } catch { return 0; }
})();

// Once pywebview is ready, sync from Python SQLite (authoritative source)
function _restoreVisModeFromPython() {
  if (typeof pywebview === 'undefined') return;
  pywebview.api.get_settings().then(s => {
    if (s && typeof s.vis_mode === 'number' && s.vis_mode >= 0 && s.vis_mode < VIS_MODES.length) {
      currentVisMode = s.vis_mode;
      try { localStorage.setItem('macan_vis_mode', String(currentVisMode)); } catch {}
      // Restart visualizer with restored mode
      if (S.analyser) initLiveMiniVis();
      else initIdleMiniVis();
    }
  }).catch(() => {});
}
window.addEventListener('pywebviewready', _restoreVisModeFromPython, { once: true });
if (typeof pywebview !== 'undefined') _restoreVisModeFromPython();

// ─── PERFORMANCE MODE ───────────────────────────────────────────
// Normal   = full visual effects (backdrop blur, GPU-composited layers)
// Performance = strips backdrop-filter + will-change everywhere, for
// low-end / integrated-GPU machines where the blur layers tank fps.
const PERF_MODE_STYLE_ID = 'macan-perf-mode-style';
const PERF_MODE_CSS = `* {
    backdrop-filter: none !important;
    will-change: auto !important;
}`;

function _applyPerfModeStyle(enabled) {
  let tag = document.getElementById(PERF_MODE_STYLE_ID);
  if (enabled) {
    if (!tag) {
      tag = document.createElement('style');
      tag.id = PERF_MODE_STYLE_ID;
      tag.textContent = PERF_MODE_CSS;
      document.head.appendChild(tag);
    }
  } else if (tag) {
    tag.remove();
  }
}

function _updatePerfModeUI(enabled) {
  const btn   = $('btn-mode');
  const label = $('mode-menu-label');
  if (label) label.textContent = enabled ? 'PERFORMANCE' : 'NORMAL';
  if (btn) btn.classList.toggle('perf-active', enabled);
  document.querySelectorAll('#mode-dropdown .mode-dropdown-item').forEach(item => {
    item.classList.toggle('active', item.dataset.mode === (enabled ? 'performance' : 'normal'));
  });
}

// Restore saved mode — localStorage first (instant, before pywebview is ready),
// then reconciled against Python SQLite once the bridge is up.
let perfModeEnabled = (() => {
  try { return localStorage.getItem('macan_perf_mode') === '1'; } catch { return false; }
})();
_applyPerfModeStyle(perfModeEnabled);

function _restorePerfModeFromPython() {
  if (typeof pywebview === 'undefined') return;
  pywebview.api.get_settings().then(s => {
    if (s && typeof s.perf_mode === 'boolean' && s.perf_mode !== perfModeEnabled) {
      perfModeEnabled = s.perf_mode;
      try { localStorage.setItem('macan_perf_mode', perfModeEnabled ? '1' : '0'); } catch {}
      _applyPerfModeStyle(perfModeEnabled);
      if (window.CinematicLight) CinematicLight.refresh();
    }
    _updatePerfModeUI(perfModeEnabled);
  }).catch(() => { _updatePerfModeUI(perfModeEnabled); });
}
window.addEventListener('pywebviewready', _restorePerfModeFromPython, { once: true });
if (typeof pywebview !== 'undefined') _restorePerfModeFromPython();

function setPerfMode(enabled) {
  perfModeEnabled = enabled;
  _applyPerfModeStyle(enabled);
  _updatePerfModeUI(enabled);
  try { localStorage.setItem('macan_perf_mode', enabled ? '1' : '0'); } catch {}
  if (typeof pywebview !== 'undefined') {
    pywebview.api.save_settings({ perf_mode: enabled }).catch(() => {});
  }
  if (window.CinematicLight) CinematicLight.refresh();
}

function _setupModeMenu() {
  const wrap = $('mode-menu-wrap');
  const btn  = $('btn-mode');
  const dropdown = $('mode-dropdown');
  if (!wrap || !btn || !dropdown) return;

  _updatePerfModeUI(perfModeEnabled);

  const closeDropdown = () => {
    dropdown.classList.remove('open');
    btn.classList.remove('open');
    btn.setAttribute('aria-expanded', 'false');
  };
  const toggleDropdown = () => {
    const willOpen = !dropdown.classList.contains('open');
    dropdown.classList.toggle('open', willOpen);
    btn.classList.toggle('open', willOpen);
    btn.setAttribute('aria-expanded', String(willOpen));
  };

  btn.onclick = e => { e.stopPropagation(); toggleDropdown(); };

  dropdown.querySelectorAll('.mode-dropdown-item').forEach(item => {
    item.onclick = e => {
      e.stopPropagation();
      setPerfMode(item.dataset.mode === 'performance');
      closeDropdown();
    };
  });

  document.addEventListener('click', e => {
    if (!wrap.contains(e.target)) closeDropdown();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeDropdown();
  });
}

function cycleVisMode() {
  currentVisMode = (currentVisMode + 1) % VIS_MODES.length;
  // Persist to both localStorage (instant) and Python SQLite (durable across cache clears)
  try { localStorage.setItem('macan_vis_mode', String(currentVisMode)); } catch {}
  if (typeof pywebview !== 'undefined') {
    pywebview.api.save_settings({ vis_mode: currentVisMode }).catch(() => {});
  }
  const label = document.getElementById('vis-mode-label');
  if (label) {
    label.textContent = VIS_MODE_LABELS[VIS_MODES[currentVisMode]];
    label.classList.add('show');
    clearTimeout(label._hideTimer);
    label._hideTimer = setTimeout(() => label.classList.remove('show'), 1800);
  }
  if (S.analyser) initLiveMiniVis();
  else initIdleMiniVis();
}

// Attach click handler to mini-vis div
document.addEventListener('DOMContentLoaded', () => {
  const mv = document.getElementById('mini-vis');
  if (mv) mv.addEventListener('click', cycleVisMode);
});
// Also attach immediately if DOM already ready
(function attachMiniVisClick() {
  const mv = document.getElementById('mini-vis');
  if (mv) mv.addEventListener('click', cycleVisMode);
})();

function initIdleMiniVis() {
  if (miniAnimId) cancelAnimationFrame(miniAnimId);
  const ctx = miniCanvas.getContext('2d');
  let ph = 0;
  let smoothed = new Float32Array(48).fill(0);

  function frame() {
    if (S.analyser) { initLiveMiniVis(); return; }
    miniAnimId = requestAnimationFrame(frame);
    const W = miniCanvas.width, H = miniCanvas.height;
    ctx.clearRect(0, 0, W, H);
    const mode = VIS_MODES[currentVisMode];

    if (mode === 'wave' || mode === 'scope') {
      // Idle wave
      ctx.beginPath();
      ctx.strokeStyle = S.isPlaying ? 'rgba(232,255,0,0.5)' : 'rgba(232,255,0,0.15)';
      ctx.lineWidth = 1.5;
      for (let x = 0; x < W; x++) {
        const t = x / W;
        const y = H/2 + Math.sin(t * Math.PI * 4 + ph) * (S.isPlaying ? H * 0.28 : H * 0.06);
        x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.stroke();
    } else if (mode === 'dots') {
      const bc = 48;
      for (let i = 0; i < bc; i++) {
        const target = S.isPlaying
          ? Math.abs(Math.sin(i / bc * Math.PI * 3 + ph)) * 0.65
          : Math.abs(Math.sin(i / bc * Math.PI * 2 + ph)) * 0.15;
        smoothed[i] += (target - smoothed[i]) * 0.1;
        const x = (i / bc) * W + W / bc / 2;
        const y = H/2 - smoothed[i] * H * 0.4;
        const r = 2 + smoothed[i] * 3;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(232,255,0,${0.2 + smoothed[i] * 0.5})`;
        ctx.fill();
      }
    } else {
      // bars / mirror — idle bars
      const bc = 48, bw = W / bc;
      for (let i = 0; i < bc; i++) {
        const target = S.isPlaying
          ? (Math.abs(Math.sin(i / bc * Math.PI * 3 + ph)) * 0.65 +
             Math.abs(Math.sin(i / bc * Math.PI * 7 + ph * 1.3)) * 0.35)
          : Math.abs(Math.sin(i / bc * Math.PI * 2 + ph)) * 0.2;
        smoothed[i] += (target - smoothed[i]) * (S.isPlaying ? 0.15 : 0.05);
        const h = smoothed[i] * H;
        const g = ctx.createLinearGradient(0, H, 0, H - h);
        g.addColorStop(0, S.isPlaying ? 'rgba(232,255,0,0.8)' : 'rgba(232,255,0,0.15)');
        g.addColorStop(1, S.isPlaying ? 'rgba(150,255,200,0.4)' : 'rgba(232,255,0,0.05)');
        ctx.fillStyle = g;
        if (mode === 'mirror') {
          // mirror: draw from center up and down
          const hh = h / 2;
          ctx.fillRect(i * bw + 0.5, H/2 - hh, bw - 1.5, hh);
          ctx.fillRect(i * bw + 0.5, H/2, bw - 1.5, hh);
        } else {
          ctx.fillRect(i * bw + 0.5, H - h, bw - 1.5, h);
          if (S.isPlaying && h > 3) {
            ctx.fillStyle = 'rgba(255,255,255,0.6)';
            ctx.fillRect(i * bw + 0.5, H - h - 1.5, bw - 1.5, 1.5);
          }
        }
      }
    }
    ph += S.isPlaying ? 0.18 : 0.025;
  }
  frame();
}

function initLiveMiniVis() {
  if (miniAnimId) cancelAnimationFrame(miniAnimId);
  const ctx = miniCanvas.getContext('2d');

  // ── Perceptual log-scale frequency mapping ─────────────────────────────
  // With fftSize=2048, frequencyBinCount=1024, each bin = ~21.5Hz (at 44100Hz SR).
  // Human hearing is logarithmic — linear bin mapping wastes most bars on
  // high frequencies we can't differentiate. Map 48 bars → log-scale bins
  // covering 20Hz–20kHz perceptually.
  const BARS         = 48;
  const MIN_FREQ     = 20;
  const MAX_FREQ     = 20000;
  const SAMPLE_RATE  = audioContext?.sampleRate || 44100;
  const BIN_COUNT    = S.analyser ? S.analyser.frequencyBinCount : 512;

  // Precompute which FFT bin each bar maps to (log scale)
  const barBins = new Uint16Array(BARS);
  for (let i = 0; i < BARS; i++) {
    const f = MIN_FREQ * Math.pow(MAX_FREQ / MIN_FREQ, i / (BARS - 1));
    barBins[i] = Math.min(BIN_COUNT - 1, Math.round(f / (SAMPLE_RATE / 2) * BIN_COUNT));
  }

  let smoothed  = new Float32Array(BARS).fill(0);
  let peaks     = new Float32Array(BARS).fill(0);
  let peakDecay = new Float32Array(BARS).fill(0);

  function frame() {
    miniAnimId = requestAnimationFrame(frame);
    if (!S.analyser) { initIdleMiniVis(); return; }

    const W = miniCanvas.width, H = miniCanvas.height;
    const mode = VIS_MODES[currentVisMode];
    ctx.clearRect(0, 0, W, H);

    if (mode === 'scope' || mode === 'wave') {
      // ── TIME DOMAIN — oscilloscope / waveform ─────────────────────
      const timeDomain = new Uint8Array(S.analyser.fftSize);
      S.analyser.getByteTimeDomainData(timeDomain);

      ctx.beginPath();
      ctx.strokeStyle = mode === 'scope' ? 'rgba(80,255,200,0.85)' : 'rgba(232,255,0,0.75)';
      ctx.lineWidth   = mode === 'scope' ? 1 : 1.5;

      const step = timeDomain.length / W;
      for (let x = 0; x < W; x++) {
        const idx = Math.floor(x * step);
        const v   = (timeDomain[idx] / 128.0) - 1.0;
        const y   = (v * H * 0.42) + H / 2;
        x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.stroke();

      if (mode === 'scope') {
        ctx.strokeStyle = 'rgba(80,255,200,0.12)';
        ctx.lineWidth   = 1;
        ctx.beginPath(); ctx.moveTo(0, H/2); ctx.lineTo(W, H/2); ctx.stroke();
      }

    } else {
      // ── FREQUENCY DOMAIN — log-scale FFT ──────────────────────────
      const raw = new Uint8Array(BIN_COUNT);
      S.analyser.getByteFrequencyData(raw);

      const bw = W / BARS;

      for (let i = 0; i < BARS; i++) {
        // Average a small window around each bin for stability
        let sum = 0, count = 0;
        const lo = i > 0       ? barBins[i-1] : 0;
        const hi = i < BARS-1  ? barBins[i+1] : BIN_COUNT-1;
        const range = Math.max(1, hi - lo);
        for (let b = barBins[i]; b < Math.min(BIN_COUNT, barBins[i] + Math.ceil(range/2) + 1); b++) {
          sum += raw[b]; count++;
        }
        const target = (sum / count) / 255;

        // Exponential smoothing — fast attack (0.4), slow decay (0.15)
        if (target > smoothed[i]) smoothed[i] += (target - smoothed[i]) * 0.4;
        else                       smoothed[i] += (target - smoothed[i]) * 0.15;

        // Peak hold with gravity
        if (smoothed[i] > peaks[i]) { peaks[i] = smoothed[i]; peakDecay[i] = 0; }
        else { peakDecay[i] += 0.35; peaks[i] = Math.max(0, peaks[i] - peakDecay[i] * 0.013); }

        const h   = smoothed[i] * H;
        const a   = 0.45 + smoothed[i] * 0.55;
        const bx  = i * bw + 0.5;

        // Colour: deep yellow (bass) → acid yellow (mid) → cyan (treble)
        const t   = i / BARS;
        const r   = Math.round(232 - t * 132);   // 232 → 100
        const g   = Math.round(255);
        const bl  = Math.round(t * 220);          // 0   → 220

        const grad = ctx.createLinearGradient(0, H, 0, H - h);
        grad.addColorStop(0, `rgba(${r},${g},${bl},${a})`);
        grad.addColorStop(0.6, `rgba(${r},${g},${bl},${a * 0.7})`);
        grad.addColorStop(1,   `rgba(80,255,200,${a * 0.35})`);
        ctx.fillStyle = grad;

        if (mode === 'mirror') {
          const hh = h / 2;
          ctx.fillRect(bx, H/2 - hh, bw - 1.5, hh);
          ctx.fillRect(bx, H/2,       bw - 1.5, hh);
          if (peaks[i] > 2) {
            ctx.fillStyle = `rgba(255,255,255,${0.4 + smoothed[i] * 0.5})`;
            ctx.fillRect(bx, H/2 - peaks[i]/2 - 1, bw - 1.5, 1.5);
          }
        } else if (mode === 'dots') {
          const y  = H/2 - smoothed[i] * H * 0.42;
          const r2 = 1.5 + smoothed[i] * 4;
          const grd = ctx.createRadialGradient(bx + bw/2, y, 0, bx + bw/2, y, r2 * 2);
          grd.addColorStop(0, `rgba(${r},${g},${bl},${a})`);
          grd.addColorStop(1, `rgba(80,255,200,0)`);
          ctx.beginPath();
          ctx.arc(bx + bw/2, y, r2, 0, Math.PI * 2);
          ctx.fillStyle = grd;
          ctx.fill();
          // Mirror dot
          const y2  = H/2 + smoothed[i] * H * 0.42;
          const grd2 = ctx.createRadialGradient(bx + bw/2, y2, 0, bx + bw/2, y2, r2 * 1.5);
          grd2.addColorStop(0, `rgba(80,255,200,${a * 0.5})`);
          grd2.addColorStop(1, `rgba(80,255,200,0)`);
          ctx.beginPath();
          ctx.arc(bx + bw/2, y2, r2 * 0.7, 0, Math.PI * 2);
          ctx.fillStyle = grd2;
          ctx.fill();
        } else {
          // bars (default)
          ctx.fillRect(bx, H - h, bw - 1.5, Math.max(1, h));
          // Peak dot
          if (peaks[i] > 2) {
            ctx.fillStyle = `rgba(255,255,255,${0.55 + smoothed[i] * 0.45})`;
            ctx.fillRect(bx, H - peaks[i] - 1.5, bw - 1.5, 1.5);
          }
        }
      }
    }
  }
  frame();
}

// ensureAudioCtx — resumes the AudioContext if suspended (browser autoplay policy).
// The analyser is wired in initAudioContext() as part of the main audio chain:
//   audio (HTMLAudioElement) → EQ → normGain → fadeGain → analyser → destination
// crossOrigin='anonymous' on the audio element (set at window load) allows
// createMediaElementSource() to work on http://127.0.0.1 without CORS errors.
function ensureAudioCtx() {
  try {
    // Main AudioContext (EQ + visualiser chain)
    if (audioContext && audioContext.state === 'suspended') {
      audioContext.resume().catch(e => console.warn('[MACAN] AudioCtx resume:', e));
    }
    // Legacy secondary context (S.audioCtx) — kept for compat, resume only
    if (S.audioCtx && S.audioCtx.state === 'suspended') {
      S.audioCtx.resume().catch(e => console.warn('[MACAN] S.audioCtx resume:', e));
    }
  } catch(e) { console.warn('[MACAN] ensureAudioCtx error:', e); }
}

// ─── AUDIO / VIDEO EVENTS ─────────────────────────────────────
function setupAudioEvents() {
  audio.addEventListener('timeupdate',    onTimeUpdate);
  audio.addEventListener('loadedmetadata',onMeta);
  audio.addEventListener('ended',         onEnded);
  audio.addEventListener('play',          () => onPlayState(true));
  audio.addEventListener('pause',         () => onPlayState(false));
  audio.addEventListener('canplay',       () => console.log('[MACAN] Audio: canplay fired'));
  audio.addEventListener('error', e => {
    const err = audio.error;
    if (!err) return;
    // Suppress spurious "Empty src" errors fired when src is cleared intentionally
    if (!audio.src || audio.src === window.location.href) return;
    if (err.message && err.message.toLowerCase().includes('empty')) return;
    const codes = {1:'ABORTED',2:'NETWORK',3:'DECODE ERROR',4:'FORMAT NOT SUPPORTED'};
    const msg = codes[err.code] || `UNKNOWN (${err.code})`;
    console.warn('[MACAN] Audio error:', err.code, err.message);
    setStatus(`AUDIO ERROR — ${msg}`);
    onPlayState(false);
  });
}


// ─── CENTER OVERLAY FLASH ──────────────────────────────────────
// Only triggered by explicit user play/pause actions:
// nav bar play button, vc-play button, or spacebar.
// NOT triggered by mouse movement over the video.
let _centerOverlayTimer = null;
function flashCenterOverlay(state) {
  // Only flash when video is active
  if (!videoLayer.classList.contains('active')) return;

  const overlay  = document.getElementById('video-center-overlay');
  const vcenterBtn = document.getElementById('video-center-btn');
  if (!overlay) return;

  // Update icon to reflect new state
  const iconPlay  = document.getElementById('vcenter-icon-play');
  const iconPause = document.getElementById('vcenter-icon-pause');
  if (iconPlay && iconPause) {
    iconPlay.style.display  = state === 'play'  ? '' : 'none';
    iconPause.style.display = state === 'pause' ? '' : 'none';
  }

  // Show overlay then auto-hide after animation
  overlay.classList.add('vc-visible');
  clearTimeout(_centerOverlayTimer);

  if (vcenterBtn) {
    vcenterBtn.classList.remove('flash');
    void vcenterBtn.offsetWidth;
    vcenterBtn.classList.add('flash');
  }

  _centerOverlayTimer = setTimeout(() => {
    overlay.classList.remove('vc-visible');
    if (vcenterBtn) vcenterBtn.classList.remove('flash');
  }, 650);
}
let _vcFeedbackTimer = null;
function showVideoClickFeedback(state) {
  let el = document.getElementById('vc-click-feedback');
  if (!el) {
    el = document.createElement('div');
    el.id = 'vc-click-feedback';
    videoLayer.appendChild(el);
  }

  // Reset animation by removing and re-adding class
  el.className = '';
  el.innerHTML = state === 'play'
    ? '<svg width="52" height="52" viewBox="0 0 24 24" fill="white"><polygon points="5,3 19,12 5,21"/></svg>'
    : '<svg width="52" height="52" viewBox="0 0 24 24" fill="white"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';

  clearTimeout(_vcFeedbackTimer);
  // Force reflow so animation restarts cleanly
  void el.offsetWidth;
  el.className = 'vc-click-feedback-show';

  _vcFeedbackTimer = setTimeout(() => {
    el.className = '';
  }, 600);
}

function setupVideoEvents() {
  video.addEventListener('timeupdate',    onTimeUpdate);
  video.addEventListener('loadedmetadata',onMeta);
  video.addEventListener('ended',         onEnded);
  video.addEventListener('play',          () => onPlayState(true));
  video.addEventListener('pause',         () => {
    // MiniPlayer.open() intentionally pauses the main <video> element
    // (mpVideo takes over playback) — that programmatic pause fires this
    // same 'pause' event, which would otherwise call onPlayState(false)
    // and cascade into MiniPlayer.syncMiniPlayState(false), pausing
    // mpVideo right after it started playing. Skip once when flagged.
    if (S.suppressMainVideoPauseEvent) {
      S.suppressMainVideoPauseEvent = false;
      return;
    }
    onPlayState(false);
  });
  video.addEventListener('canplay',       () => console.log('[MACAN] Video: canplay fired'));
  video.addEventListener('error', e => {
    const err = video.error;
    if (!err) return;
    // Suppress spurious "Empty src" errors fired when src is cleared intentionally
    if (!video.src || video.src === window.location.href) return;
    if (err.message && err.message.toLowerCase().includes('empty')) return;
    const codes = {1:'ABORTED',2:'NETWORK',3:'DECODE ERROR',4:'FORMAT NOT SUPPORTED'};
    const msg = codes[err.code] || `UNKNOWN (${err.code})`;
    console.warn('[MACAN] Video error:', err.code, err.message);
    setStatus(`VIDEO ERROR — ${msg}`);
    onPlayState(false);
  });
}

// ─── SEEKBAR (main panel) — drag + click ──────────────────────
function setupSeekbar() {
  function getPercent(e) {
    const r = progressTrack.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  }
  function applySeek(pct) {
    if (!S.duration || isNaN(S.duration)) return;
    activePlayer().currentTime = pct * S.duration;
  }
  function setFill(pct) {
    _setProgressFill(progressFill, pct);
    progressThumb.style.left  = (pct * 100) + '%';
  }

  progressBar.addEventListener('mousedown', e => {
    e.preventDefault();
    S.seekDragging = true;
    progressBar.classList.add('dragging');
    const pct = getPercent(e);
    setFill(pct);
  });

  window.addEventListener('mousemove', e => {
    if (!S.seekDragging) return;
    e.preventDefault();
    const pct = getPercent(e);
    setFill(pct);
    if(S.duration) timeCurrent.textContent = formatTime(pct * S.duration);
  });

  window.addEventListener('mouseup', e => {
    if (!S.seekDragging) return;
    S.seekDragging = false;
    progressBar.classList.remove('dragging');
    applySeek(getPercent(e));
  });

  // Click on the bar (no drag)
  progressBar.addEventListener('click', e => {
    applySeek(getPercent(e));
  });
}

// ─── VIDEO SEEKBAR — drag + click ─────────────────────────────
function setupVcSeekbar() {
  function getPercent(e) {
    const track = vcSeekbar.querySelector('.vc-seek-track');
    const r = track.getBoundingClientRect();
    let x = e.clientX - r.left;
    return Math.max(0, Math.min(1, x / r.width));
  }

  function applySeek(pct) {
    if (!S.duration || isNaN(S.duration)) return;
    video.currentTime = pct * S.duration;
  }
  
  function setFill(pct) {
    _setProgressFill(vcSeekFill, pct);
    vcSeekThumb.style.left = (pct * 100) + '%';
  }

  // Mouse Move untuk Hover Preview + Dragging
  vcSeekbar.addEventListener('mousemove', e => {
    const pct = getPercent(e);
    
    // 1. Logic Dragging (Bawaan lama)
    if (S.vcSeekDragging) {
       setFill(pct);
       if(S.duration) vcTimeCur.textContent = formatTime(pct * S.duration);
    }

    // 2. Logic Preview Tooltip (BARU)
    if (S.duration && S.currentIndex >= 0 && S.playlist[S.currentIndex].is_video) {
        showVideoPreview(e, pct);
    }
  });

  // Mouse Leave untuk sembunyikan preview
  vcSeekbar.addEventListener('mouseleave', () => {
     vcPreviewTooltip.style.display = 'none';
     if (!S.vcSeekDragging) hideVcControls();
  });

  vcSeekbar.addEventListener('mousedown', e => {
    e.preventDefault();
    S.vcSeekDragging = true;
    setFill(getPercent(e));
    pinVcControls(true);
  });

  window.addEventListener('mouseup', e => {
    if (!S.vcSeekDragging) return;
    S.vcSeekDragging = false;
    applySeek(getPercent(e));
    pinVcControls(false);
  });
  
  window.addEventListener('mousemove', e => {
     // Global mouse move khusus untuk dragging (bila cursor keluar bar)
     if (S.vcSeekDragging) {
        const pct = getPercent(e); // Note: getPercent perlu disesuaikan jika mouse keluar elemen, tapi versi simple ok
        setFill(pct);
     }
  });

  vcSeekbar.addEventListener('click', e => { applySeek(getPercent(e)); });
}

// ─── HELPER BARU: VIDEO PREVIEW ───
function showVideoPreview(e, pct) {
    // Tampilkan tooltip
    vcPreviewTooltip.style.display = 'flex';
    
    // Posisikan tooltip mengikuti mouse X
    // Kita butuh posisi relatif terhadap seekbar
    const trackRect = vcSeekbar.getBoundingClientRect();
    const tooltipX = e.clientX - trackRect.left;
    vcPreviewTooltip.style.left = tooltipX + 'px';

    const targetTime = pct * S.duration;
    vcPreviewTime.textContent = formatTime(targetTime);

    // Throttle request ke Python (max 1 request per 150ms agar tidak lag)
    const now = Date.now();
    if (S.previewThrottle && now - S.previewThrottle < 150) {
        return; 
    }
    // Guard tambahan: kalau request sebelumnya masih in-flight (Python-side
    // OpenCV extraction lebih lambat dari 150ms), jangan tumpuk Promise baru.
    // Time-throttle doang nggak cukup kalau backend-nya yang lambat — ini
    // yang bikin IPC numpuk dan UI ikut ngelag.
    if (S.isPreviewFetching) {
        return;
    }
    S.previewThrottle = now;

    // Panggil Python API
    if (window.pywebview) {
        // Ambil path asli file video saat ini
        const currentTrack = S.playlist[S.currentIndex];

        S.isPreviewFetching = true;
        pywebview.api.get_video_preview(currentTrack.path, targetTime)
            .then(base64Img => {
                if (base64Img) {
                    vcPreviewImg.style.display = 'block';
                    vcPreviewImg.src = base64Img;
                } else {
                    // Jika gagal (misal file tidak support), sembunyikan gambar, tampilkan jam saja
                    vcPreviewImg.style.display = 'none';
                }
            })
            .catch(err => console.error(err))
            .finally(() => {
                S.isPreviewFetching = false;
            });
    }
}

// ─── VIDEO CONTROLS AUTOHIDE ──────────────────────────────────
function setupVideoControls() {
  const vcenterOverlay = document.getElementById('video-center-overlay');
  const vcenterBtn     = document.getElementById('video-center-btn');

  // ── Cursor auto-hide (CSS class based, affects all children) ──
  // Using a CSS class with !important on #video-layer and all descendants
  // is the only reliable way — inline style on the container is overridden
  // by child elements (video, overlays) that have their own cursor rules.
  const CURSOR_HIDE_DELAY = 3000; // ms — same as controls autohide

  function _showCursor() {
    videoLayer.classList.remove('cursor-hidden');
  }

  function _hideCursor() {
    // Only hide cursor when video layer is actually in fullscreen (active)
    if (videoLayer.classList.contains('active')) {
      videoLayer.classList.add('cursor-hidden');
    }
  }

  function _scheduleCursorHide() {
    clearTimeout(S.vcCursorTimer);
    S.vcCursorTimer = setTimeout(_hideCursor, CURSOR_HIDE_DELAY);
  }

  // Attach mousemove to videoLayer — show cursor + restart hide timer.
  // This listener is SEPARATE from showAllVcControls so cursor logic
  // does NOT interfere with the click handler below.
  videoLayer.addEventListener('mousemove', () => {
    _showCursor();
    _scheduleCursorHide();
  });

  // Restore cursor immediately when mouse leaves video area
  videoLayer.addEventListener('mouseleave', () => {
    _showCursor();
    clearTimeout(S.vcCursorTimer);
  });

  // Store helpers on S so hideVcControls / pinVcControls / closeVideo
  // can also control cursor state from outside this function's scope.
  S._showCursor       = _showCursor;
  S._hideCursor       = _hideCursor;
  S._scheduleCursorHide = _scheduleCursorHide;

  // ── Unified show/hide helpers ──────────────────────────────────
  // Both #video-controls AND #video-center-overlay are shown/hidden together.
  function showAllVcControls() {
    videoControls.style.opacity = '1';
    videoControls.style.pointerEvents = 'all';
    // NOTE: vcenterOverlay is intentionally NOT shown here.
    // It only appears via flashCenterOverlay() triggered by explicit play/pause actions.
    clearTimeout(S.vcHideTimer);
    S.vcHideTimer = setTimeout(hideVcControls, 3000);
  }

  // Controls autohide: mousemove on videoLayer triggers BOTH cursor show
  // (via the listener above) AND controls show (via this separate listener).
  // Two listeners on the same element is fine — they don't conflict.
  videoLayer.addEventListener('mousemove', showAllVcControls);

  videoLayer.addEventListener('mouseleave', () => {
    if (!S.vcSeekDragging) hideVcControls();
  });

  // ── Click anywhere on video area → play/pause ────────────────
  // Listen on videoLayer (always receives events regardless of overlay visibility).
  // Guard against clicks on #video-controls buttons so they don't double-fire.
  let _clickTimer = null;

  // Elements that own their own click behaviour. NOTE: we must NOT use
  // videoControls.contains(e.target) — #video-controls is a full-screen
  // container, so while the controls are visible (always true right after
  // a mouse move) every click on the video would match it and be ignored.
  const _VC_INTERACTIVE =
    'button, input, select, a, .vc-seekbar-wrap, .vc-vol-wrap, .vc-countdown, #vc-playlist-panel';

  // Remember where the press started: a seekbar drag released over the video
  // fires a `click` on a common ancestor — that must not toggle playback.
  let _pressedOnControl = false;
  videoLayer.addEventListener('mousedown', e => {
    _pressedOnControl = !!e.target.closest(_VC_INTERACTIVE);
  }, true);

  videoLayer.addEventListener('click', e => {
    if (e.target.closest(_VC_INTERACTIVE) || _pressedOnControl) {
      _pressedOnControl = false;
      return;
    }
    if (document.getElementById('macan-ctx-menu')) return;

    // Playlist drawer open → first click outside only closes it
    if (window.VideoPlaylist && VideoPlaylist.isOpen()) {
      VideoPlaylist.close();
      return;
    }

    clearTimeout(_clickTimer);
    const wasPaused = video.paused;

    _clickTimer = setTimeout(() => {
      togglePlayPause();
      showVideoClickFeedback(wasPaused ? 'play' : 'pause');

      // Flash the center overlay for explicit click feedback
      flashCenterOverlay(wasPaused ? 'play' : 'pause');

      // Reset autohide timer so controls stay briefly after click
      showAllVcControls();
    }, 180);
  });

  // Double-click cancels the single-click timer (prevent accidental play/pause on dblclick)
  videoLayer.addEventListener('dblclick', () => clearTimeout(_clickTimer));
}

// ─── VIDEO PLAYLIST DRAWER ────────────────────────────────────
// Button #vc-playlist (just left of fullscreen) toggles a drawer listing the
// VIDEO tracks of the queue. Rows are built only when the drawer opens and
// use delegated click handling, so it costs nothing while closed.
function setupVideoPlaylistPanel() {
  const btn     = $('vc-playlist');
  const panel   = $('vc-playlist-panel');
  const listEl  = $('vcp-list');
  const countEl = $('vcp-count');
  if (!btn || !panel || !listEl) return;

  let _open = false;

  function _render() {
    const frag = document.createDocumentFragment();
    let n = 0;
    S.playlist.forEach((t, i) => {
      if (!t.is_video) return;
      n++;
      const isCur = i === S.currentIndex;
      const row = document.createElement('div');
      row.className = 'vcp-item' + (isCur ? ' active' : '');
      row.dataset.index = i;
      row.dataset.n = n;
      const dur = t.duration_str && t.duration_str !== '--:--' ? t.duration_str : '';
      row.innerHTML =
        `<span class="vcp-num">${isCur ? '▶' : n}</span>` +
        `<span class="vcp-name">${esc(t.name || '')}</span>` +
        `<span class="vcp-dur">${esc(dur)}</span>`;
      frag.appendChild(row);
    });
    if (!n) {
      const empty = document.createElement('div');
      empty.className = 'vcp-empty';
      empty.textContent = 'NO VIDEOS IN QUEUE';
      frag.appendChild(empty);
    }
    listEl.replaceChildren(frag);
    countEl.textContent = n;
  }

  function open() {
    if (_open) return;
    _open = true;
    _render();
    panel.hidden = false;
    void panel.offsetWidth;                 // let the transition run
    panel.classList.add('open');
    btn.classList.add('active');
    btn.setAttribute('aria-expanded', 'true');
    listEl.querySelector('.vcp-item.active')?.scrollIntoView({ block: 'center' });
  }

  function close() {
    if (!_open) return;
    _open = false;
    panel.classList.remove('open');
    btn.classList.remove('active');
    btn.setAttribute('aria-expanded', 'false');
    setTimeout(() => { if (!_open) panel.hidden = true; }, 220);
  }

  btn.addEventListener('click', e => { e.stopPropagation(); _open ? close() : open(); });
  $('vcp-close').addEventListener('click', e => { e.stopPropagation(); close(); });

  listEl.addEventListener('click', e => {
    const row = e.target.closest('.vcp-item');
    if (!row) return;
    const idx = +row.dataset.index;
    if (idx === S.currentIndex) { togglePlayPause(); return; }
    loadTrack(idx);
  });

  // Close automatically whenever the video layer goes away
  // (close button, mini player, switching to an audio track, ...)
  new MutationObserver(() => {
    if (!videoLayer.classList.contains('active')) close();
  }).observe(videoLayer, { attributes: true, attributeFilter: ['class'] });

  window.VideoPlaylist = {
    isOpen: () => _open,
    open, close,
    // called from updatePlaylistHighlight(): O(1) class swap, no re-render
    syncActive(idx) {
      if (!_open) return;
      const prev = listEl.querySelector('.vcp-item.active');
      if (prev) {
        prev.classList.remove('active');
        const pn = prev.querySelector('.vcp-num');
        if (pn) pn.textContent = prev.dataset.n || '';
      }
      const next = listEl.querySelector(`.vcp-item[data-index="${idx}"]`);
      if (next) {
        next.classList.add('active');
        const nn = next.querySelector('.vcp-num');
        if (nn) nn.textContent = '▶';
        next.scrollIntoView({ block: 'nearest' });
      }
    }
  };
}

// ─── CINEMATIC LIGHTING ───────────────────────────────────────
// Ambient glow behind the video, sampled from the playing video itself.
// Performance design:
//   * NO second <video> (no extra decode) - the main element is sampled.
//   * Frame is downscaled to 48x27 then 96x54; the compositor's bilinear
//     upscale does the "blur", so there is no CSS blur()/backdrop-filter.
//   * Sampled <= ~8 fps via requestVideoFrameCallback (only fires on real
//     new frames, never while paused), timer fallback otherwise.
//   * Temporal smoothing via globalAlpha -> no flicker, zero extra cost.
//   * Runs only while: layer visible + video playing + tab visible +
//     NOT in Performance mode. Everything is torn down otherwise.
function setupCinematicLighting() {
  const canvas = $('vc-ambient');
  if (!canvas) return;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return;

  // 1st stage: aggressive downscale of the video frame
  const small = document.createElement('canvas');
  small.width = 48; small.height = 27;
  const sctx = small.getContext('2d', { alpha: false });
  sctx.imageSmoothingEnabled = true;
  sctx.imageSmoothingQuality = 'high';   // mip-filtered -> no shimmer on big downscale
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const SAMPLE_MS = 120;                 // ~8 fps
  const BLEND     = 0.35;                // temporal smoothing (1 = no smoothing)
  const hasRVFC   = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;

  let handle = null, running = false, lastDraw = 0, fresh = true;

  const canRun = () =>
    !perfModeEnabled &&
    !document.hidden &&
    videoLayer.classList.contains('active') &&
    !video.paused && !video.ended;

  function drawFrame(first) {
    if (video.readyState < 2 || !video.videoWidth) return;
    try {
      sctx.drawImage(video, 0, 0, small.width, small.height);
      ctx.globalAlpha = first ? 1 : BLEND;
      ctx.drawImage(small, 0, 0, canvas.width, canvas.height);
      ctx.globalAlpha = 1;
      canvas.classList.add('on');
    } catch (_) { /* not decodable yet - just skip this frame */ }
  }

  function tick(now) {
    handle = null;
    if (!running) return;
    const t = now || performance.now();
    if (t - lastDraw >= SAMPLE_MS) {
      lastDraw = t;
      drawFrame(fresh);
      fresh = false;
    }
    schedule();
  }

  function schedule() {
    if (!running || handle !== null) return;
    handle = hasRVFC
      ? video.requestVideoFrameCallback(tick)
      : setTimeout(() => tick(performance.now()), SAMPLE_MS);
  }

  function cancel() {
    if (handle === null) return;
    if (hasRVFC) video.cancelVideoFrameCallback(handle);
    else clearTimeout(handle);
    handle = null;
  }

  function start() {
    if (running || !canRun()) return;
    running = true;
    schedule();
  }

  function stop() {
    running = false;
    cancel();
  }

  function refresh() {
    if (perfModeEnabled || !videoLayer.classList.contains('active')) {
      stop();
      canvas.classList.remove('on');   // fade out; nothing runs anymore
      fresh = true;
      return;
    }
    if (canRun()) start(); else stop();
  }

  // Playback state
  video.addEventListener('playing', start);
  video.addEventListener('pause',   stop);
  video.addEventListener('ended',   stop);
  // New media -> first frame replaces the glow immediately (no slow cross-blend)
  video.addEventListener('loadstart', () => { fresh = true; });
  video.addEventListener('emptied',   () => { stop(); fresh = true; canvas.classList.remove('on'); });
  // While paused, scrubbing should still update the glow once
  video.addEventListener('seeked', () => {
    if (!perfModeEnabled && videoLayer.classList.contains('active') && video.paused) {
      drawFrame(true);
    }
  });
  video.addEventListener('loadeddata', () => {
    if (!perfModeEnabled && videoLayer.classList.contains('active')) drawFrame(true);
  });

  document.addEventListener('visibilitychange', refresh);
  new MutationObserver(refresh)
    .observe(videoLayer, { attributes: true, attributeFilter: ['class'] });

  window.CinematicLight = { refresh };
  refresh();
}

function hideVcControls() {
  if (S.vcSeekDragging) return;
  videoControls.style.opacity = '0';
  videoControls.style.pointerEvents = 'none';
  // Hide cursor together with controls
  if (S._hideCursor) S._hideCursor();
}

function pinVcControls(on) {
  if (on) {
    videoControls.classList.add('pinned');
    // Show cursor and freeze hide timer during drag
    if (S._showCursor) S._showCursor();
    clearTimeout(S.vcCursorTimer);
  } else {
    videoControls.classList.remove('pinned');
    // Restart hide timer after drag ends
    if (S._scheduleCursorHide) S._scheduleCursorHide();
  }
}

// ─── LOAD & PLAY ──────────────────────────────────────────────
async function loadTrack(index, autoplay = true) {
  if (index < 0 || index >= S.playlist.length) return;

  // Reset countdown state for each new track
  _hideVideoCountdown();
  _vcCdCancelled = false;

  const track  = S.playlist[index];
  const isVid  = track.is_video;
  const wasPlaying = S.isPlaying;

  // ── Crossfade path (audio only, not video) ─────────────────
  if (S.crossfadeEnabled && wasPlaying && S.isPlaying && !isVid
      && S.currentIndex >= 0 && !S.playlist[S.currentIndex]?.is_video
      && audioContext) {
    _doCrossfade(index, track, autoplay);
    return;
  }

  // ── Normal path: fade out then switch ──────────────────────
  if (S.fadeEnabled && wasPlaying && S._fadeGain && audioContext && !isVid) {
    await new Promise(resolve => doFadeOut(resolve));
  }

  S.currentIndex = index;
  _onTrackStart(track);

  // Stop both players
  audio.pause(); video.pause();
  audio.src = ''; video.src = '';

  updateTrackInfo(track);
  updatePlaylistHighlight(index);
  setStatus(`LOADING — ${track.name}`);
  if (MiniPlayer.isActive()) MiniPlayer.updateMiniInfo();
  applyNormalization(track);

  const srcUrl = await _resolveUrl(track);
  if (!srcUrl) { setStatus('ERROR — NO VALID URL FOR TRACK'); return; }

  if (isVid) {
    videoLayer.classList.add('active');
    $('main-layout').style.display = 'none';
    $('vc-title-text').textContent = track.name.toUpperCase();
    // Ensure main video isn't left muted from a previous MiniPlayer session
    video.muted = S.isMuted;
    video.volume = Math.max(0, Math.min(1, S.volume / 100));
    video.src = srcUrl; video.load();
    if (autoplay) doPlay(video);
    _loadSubtitle(track.path || '');
  } else {
    _clearSubtitleTracks();
    videoLayer.classList.remove('active');
    $('main-layout').style.display = '';
    // Ensure AudioContext + analyser chain is wired before src is set.
    // Safe to call multiple times — initAudioContext() is idempotent.
    initAudioContext();
    audio.muted = S.isMuted;
    audio.volume = Math.max(0, Math.min(1, S.volume / 100));
    audio.src = srcUrl; audio.load();
    if (autoplay) doPlay(audio);
  }

  scheduleStateSave();
}

// ─── CROSSFADE ────────────────────────────────────────────────
// Uses the same single audio element + Web Audio _fadeGain node as
// normal fade in/out — no secondary Audio element needed.
// Sequence:
//   1. Schedule _fadeGain ramp: 1.0 → 0.0001 over crossfadeDuration
//   2. At halfway point: swap audio.src to the new track, seek to 0
//   3. Schedule _fadeGain ramp: 0.0001 → 1.0 over second half
// This is glitch-free because we never create/destroy elements or
// fight the Web Audio chain — just one gain node, one audio element.
async function _doCrossfade(index, track, autoplay) {
  // Cancel any in-flight crossfade
  clearTimeout(S._xfadeTimer);
  if (S._xfadeAudio) {
    S._xfadeAudio.pause();
    S._xfadeAudio.src = '';
    S._xfadeAudio = null;
  }

  S.currentIndex = index;
  _onTrackStart(track);
  updateTrackInfo(track);
  updatePlaylistHighlight(index);
  if (MiniPlayer.isActive()) MiniPlayer.updateMiniInfo();

  const srcUrl = await _resolveUrl(track);
  if (!srcUrl) { setStatus('ERROR — NO VALID URL FOR TRACK'); return; }

  const halfMs = S.crossfadeDuration / 2; // ms per half

  // ── Phase 1: fade out current track ─────────────────────────
  _gainState = 'silent';
  if (S._fadeGain && audioContext) {
    const now = audioContext.currentTime;
    const dur = halfMs / 1000;
    S._fadeGain.gain.cancelScheduledValues(now);
    S._fadeGain.gain.setValueAtTime(S._fadeGain.gain.value || 1.0, now);
    S._fadeGain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
  }

  // ── Phase 2: swap src at the midpoint ────────────────────────
  S._xfadeTimer = setTimeout(() => {
    S._xfadeTimer = null;

    audio.pause();
    initAudioContext(); // idempotent — ensures chain is ready
    applyNormalization(track);
    audio.src = srcUrl;
    audio.volume = S.volume / 100;
    audio.load();

    // Play and fade in once canplay fires
    const onCanPlay = () => {
      audio.removeEventListener('canplay', onCanPlay);
      audio.play().catch(() => {});
      setStatus(`PLAYING — ${track.name}`);

      // Phase 3: fade in new track
      if (S._fadeGain && audioContext) {
        const now = audioContext.currentTime;
        const dur = halfMs / 1000;
        S._fadeGain.gain.cancelScheduledValues(now);
        S._fadeGain.gain.setValueAtTime(0.0001, now);
        S._fadeGain.gain.exponentialRampToValueAtTime(1.0, now + dur);
      }
      _gainState = 'full';
    };
    audio.addEventListener('canplay', onCanPlay, { once: true });

  }, halfMs);

  scheduleStateSave();
}

// ─── SHARED HELPERS ───────────────────────────────────────────
/** Resolve a track's playback URL via Python API. */
async function _resolveUrl(track) {
  let srcUrl = track.url || '';
  if (pw() && track.path) {
    try {
      const resolved = await pywebview.api.get_file_url(track.path);
      if (resolved) { srcUrl = resolved; track.url = resolved; }
    } catch(e) {
      console.warn('[MACAN] get_file_url failed:', e);
    }
  }
  return srcUrl;
}

/** Common side-effects run whenever a new track starts. */
function _onTrackStart(track) {
  S._xfadeFired = false;   // reset crossfade trigger flag for new track
  window.MacanBridge?.emit('track:load', track);
  if (track.path && window.SmartPlaylist) SmartPlaylist.recordPlay(track.path, track);
  if (window.MacanWrapped) MacanWrapped.recordTrackPlay(track);
  if (window.AchievementSystem) {
    AchievementSystem.record('totalPlays');
    if (track.is_video) AchievementSystem.record('videosPlayed');
  }

  // Native "Now Playing" notification bubble (floats above the system tray).
  // Fires once per genuine track change — not on pause/resume of the same
  // track. Uses whatever artwork is already known at this point (from cache
  // or embedded tags); if art hasn't been fetched yet for a brand-new track,
  // the bubble falls back to a placeholder icon rather than waiting.
  if (pw()) {
    pywebview.api.show_now_playing_bubble(
      track.name || '',
      track.artist || '',
      track.cover_art || null
    ).catch(() => {});

    // Taskbar thumbnail (hover / minimize): gambar ulang kartu dengan lagu
    // baru. Ini juga yang bikin thumbnail sinkron setelah klik Prev/Next di
    // tombol thumbbar. Kalau art belum ada, kartu pakai placeholder dulu dan
    // di-update lagi dari applyArt() begitu art ketemu.
    pywebview.api.update_taskbar_track(
      track.name || '',
      track.artist || '',
      track.cover_art || null
    ).catch(() => {});
  }
}

// ─── SUBTITLE (SRT) SUPPORT ───────────────────────────────────

/** Convert SRT text → WebVTT text (browser-native format). */
function _srtToVtt(srt) {
  return 'WEBVTT\n\n' + srt
    .replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')  // SRT comma → VTT dot
    .trim();
}

/** Remove any existing <track> elements from the video element. */
function _clearSubtitleTracks() {
  [...video.querySelectorAll('track')].forEach(t => t.remove());
  const btn = $('vc-subtitle');
  if (btn) btn.style.display = 'none';
}

/**
 * Try to find a .srt file for the current video path.
 * If found, convert SRT→VTT in-memory, create a Blob URL, and
 * inject a <track> element into the video player.
 */
async function _loadSubtitle(videoPath) {
  _clearSubtitleTracks();
  if (!pw() || !videoPath) return;

  try {
    const srtUrl = await pywebview.api.get_subtitle_url(videoPath);
    if (!srtUrl) return;  // no .srt found — silently ignore

    // Fetch the raw SRT text via the local media server
    const resp = await fetch(srtUrl);
    if (!resp.ok) return;
    const srtText = await resp.text();

    // Convert to WebVTT and create an in-memory Blob URL
    const vttText = _srtToVtt(srtText);
    const blob    = new Blob([vttText], { type: 'text/vtt' });
    const blobUrl = URL.createObjectURL(blob);

    // Inject <track> into the <video> element
    const trackEl    = document.createElement('track');
    trackEl.kind     = 'subtitles';
    trackEl.label    = 'Subtitle';
    trackEl.srclang  = 'id';
    trackEl.src      = blobUrl;
    trackEl.default  = true;
    video.appendChild(trackEl);

    // Enable the track and raise subtitle position off the bottom edge
    trackEl.addEventListener('load', () => {
      const tt = video.textTracks[0];
      if (!tt) return;
      tt.mode = 'showing';
      // Shift each cue upward: line -4 = 4 lines from bottom (clears the control bar)
      for (const cue of tt.cues) {
        cue.line        = -4;   // negative = counted from bottom
        cue.snapToLines = true;
      }
    });

    // Show the CC toggle button
    const btn = $('vc-subtitle');
    if (btn) {
      btn.style.display = '';
      btn.classList.add('active');
      btn.title = 'Subtitles ON — click to toggle';
    }

    console.log(`[MACAN] Subtitle loaded: ${videoPath.split(/[\\/]/).pop().replace(/\.[^.]+$/, '.srt')}`);
  } catch (e) {
    console.warn('[MACAN] _loadSubtitle error:', e);
  }
}

// Subtitle CC toggle button — wired directly (no DOMContentLoaded needed,
// the element already exists when this script runs at bottom of <body>).
(function _initSubtitleToggle() {
  const btn = $('vc-subtitle');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const t = video.textTracks[0];
    if (!t) return;
    if (t.mode === 'showing') {
      t.mode = 'hidden';
      btn.classList.remove('active');
      btn.title = 'Subtitles OFF — click to toggle';
    } else {
      t.mode = 'showing';
      btn.classList.add('active');
      btn.title = 'Subtitles ON — click to toggle';
    }
  });
})();

// ─── PLAYBACK ─────────────────────────────────────────────────

function doPlay(player) {
  // Always try to resume AudioContext (browser policy)
  if (S.audioCtx && S.audioCtx.state === 'suspended') {
    S.audioCtx.resume().catch(e => console.warn('[MACAN] AudioCtx resume:', e));
  }
  if (audioContext && audioContext.state === 'suspended') {
    audioContext.resume().catch(() => {});
  }

  // Guard: don't try to play if src is empty
  if (!player.src || player.src === window.location.href) {
    console.warn('[MACAN] doPlay called with no src set');
    return;
  }

  const playPromise = player.play();
  if (playPromise !== undefined) {
    playPromise.then(() => {
      setStatus(`PLAYING — ${S.playlist[S.currentIndex]?.name || ''}`);
      // Ensure AudioContext is running and fade gain is never stuck at 0.0001
      if (audioContext && audioContext.state === 'suspended') {
        audioContext.resume().catch(() => {});
      }
      if (S._fadeGain && audioContext && !player.isVideo) {
        if (S.fadeEnabled) {
          doFadeIn();
        } else {
          const now = audioContext.currentTime;
          S._fadeGain.gain.cancelScheduledValues(now);
          S._fadeGain.gain.setValueAtTime(1.0, now);
          _gainState = 'full';
        }
      }
      // FIX: Re-push SMTC metadata + playing state AFTER play() resolves.
      // updateTrackInfo() fires before play() so mediaSession.playbackState
      // may still be 'paused' or stale from the previous track. Refreshing
      // here guarantees Windows SMTC (taskbar thumbnail, lock screen) shows
      // the correct track name and playing indicator immediately.
      if ('mediaSession' in navigator) {
        const track = S.playlist[S.currentIndex];
        if (track) {
          navigator.mediaSession.playbackState = 'playing';
          // Only re-push full metadata if title has changed (avoids redundant
          // blob URL creation on resume-after-pause of the same track).
          const currentTitle = navigator.mediaSession.metadata?.title;
          if (currentTitle !== (track.name || '—')) {
            updateMediaSession(track, track.cover_art || null);
          }
          syncMediaSessionState();
        }
      }
    }).catch(err => {
      if (err.name === 'AbortError') {
        console.log('[MACAN] Play aborted (track changed), ignoring.');
        return;
      }
      console.warn('[MACAN] Playback failed:', err.name, err.message);
      if (err.name === 'NotAllowedError') {
        setStatus('CLICK PLAY TO START (autoplay blocked)');
      } else if (err.name === 'NotSupportedError') {
        setStatus('ERROR — FORMAT NOT SUPPORTED: ' + (S.playlist[S.currentIndex]?.ext || ''));
      } else {
        setStatus(`PLAYBACK ERROR — ${err.message}`);
      }
      onPlayState(false);
    });
  }
}

// ─── FADE IN/OUT ──────────────────────────────────────────────
// _gainState tracks what the gain is/was scheduled to be:
//   'full'   = 1.0  (normal playback)
//   'silent' = 0.0001 (after fade-out for track switch)
//   'paused' = 0.0001 (after fade-out for pause — resume should NOT fade in)
let _gainState = 'full';

function doFadeIn() {
  if (S._fadeTimer) {
    clearTimeout(S._fadeTimer);
    S._fadeTimer = null;
  }
  if (!S._fadeGain || !audioContext) return;
  const now = audioContext.currentTime;
  S._fadeGain.gain.cancelScheduledValues(now);

  if (_gainState === 'silent') {
    // Came from a track-switch fade-out — ramp up smoothly
    const dur = S.fadeDuration / 1000;
    S._fadeGain.gain.setValueAtTime(0.0001, now);
    S._fadeGain.gain.exponentialRampToValueAtTime(1.0, now + dur);
  } else {
    // Fresh play, restore session, or resume after pause — immediate full gain
    S._fadeGain.gain.setValueAtTime(1.0, now);
  }
  _gainState = 'full';
}

function doFadeOut(callback, reason = 'switch') {
  // reason: 'switch' = track change (next doFadeIn should ramp)
  //         'pause'  = user pause  (next doFadeIn should be immediate)
  if (S._fadeTimer) {
    clearTimeout(S._fadeTimer);
    S._fadeTimer = null;
  }
  if (!S._fadeGain || !audioContext) {
    _gainState = reason === 'pause' ? 'paused' : 'silent';
    if (callback) callback();
    return;
  }
  const now = audioContext.currentTime;
  const dur = S.fadeDuration / 1000;
  S._fadeGain.gain.cancelScheduledValues(now);
  S._fadeGain.gain.setValueAtTime(S._fadeGain.gain.value || 1.0, now);
  S._fadeGain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
  S._fadeTimer = setTimeout(() => {
    S._fadeTimer = null;
    _gainState = reason === 'pause' ? 'paused' : 'silent';
    if (callback) callback();
  }, S.fadeDuration + 50);
}

// ─── REPLAY GAIN / NORMALIZATION ──────────────────────────────
function applyNormalization(track) {
  if (!S._gainNode || !audioContext) return;
  if (!S.normEnabled || track.is_video) {
    S._gainNode.gain.setValueAtTime(1.0, audioContext.currentTime);
    return;
  }
  const rgDb = (track.replaygain_db !== undefined && track.replaygain_db !== null)
    ? parseFloat(track.replaygain_db) : 0;
  // Convert dB gain to linear multiplier
  const linearGain = Math.pow(10, rgDb / 20);
  // Clamp to prevent clipping (max 4x = +12dB)
  const clamped = Math.min(Math.max(linearGain, 0.1), 4.0);
  S._gainNode.gain.setValueAtTime(clamped, audioContext.currentTime);
  if (rgDb !== 0) {
    setStatus(`NORMALIZATION: ${rgDb > 0 ? '+' : ''}${rgDb.toFixed(1)} dB`);
  }
}

// ─── TRACK INFO UPDATE ────────────────────────────────────────
function updateTrackInfo(track) {
  // Scrolling title
  trackTitle.classList.remove('scrolling');
  trackTitle.textContent = track.name;
  void trackTitle.offsetWidth;
  if (trackTitle.scrollWidth > trackTitle.parentElement.offsetWidth - 20) {
    trackTitle.classList.add('scrolling');
  }

  // Artist (from metadata — if empty fall back to 'UNKNOWN ARTIST')
  trackArtist.textContent = track.artist ? track.artist.toUpperCase() : 'UNKNOWN ARTIST';

  trackFormat.textContent = track.ext || '—';
  trackType.textContent   = track.is_video ? 'VIDEO' : 'AUDIO';
  trackType.style.color   = track.is_video ? 'var(--red)' : '';

  const marqueeStr = track.artist
    ? `▶  ${track.artist.toUpperCase()} — ${track.name.toUpperCase()}  `
    : `▶  ${track.name.toUpperCase()}  `;
  marqueeText.textContent  = marqueeStr;
  marqueeClone.textContent = marqueeStr;
  marqueeTrack.style.animationDuration = Math.max(10, marqueeStr.length*0.30)+'s';

  // Clear old art
  albumArt.src = '';
  albumArt.classList.remove('loaded');
  artPlaceholder.classList.remove('hidden');
  artBlurBg.style.opacity = '0';

  // Try to get cover art: use already-fetched art first, then embedded, then online
  if (pw() && !track.is_video) {
    if (track.cover_art) {
      // Art already available (from Python _build_track_meta or previous session)
      applyArt(track.cover_art);
    } else {
      pywebview.api.get_cover_art(track.path).then(data => {
        if (data) {
          applyArt(data);
        } else {
          // Try online fallback (fires async; onOnlineArtReady callback handles result)
          pywebview.api.get_cover_art_with_online_fallback(track.path).then(online => {
            if (online) applyArt(online);
          }).catch(() => {});
        }
      }).catch(() => {});
    }
  } else if (track.is_video) {
    // For video tracks: use cached thumbnail as cover art
    const cachedThumb = track.cover_art || track.video_thumb || videoThumbCache.get(track.path) || thumbCache.get(track.path);
    if (cachedThumb) {
      applyArt(cachedThumb);
    } else if (pw()) {
      // Fetch thumbnail async and use as cover art
      pywebview.api.get_video_thumbnail(track.path).then(thumb => {
        if (thumb) {
          track.video_thumb = thumb;
          track.cover_art   = thumb;
          videoThumbCache.set(track.path, thumb);
          thumbCache.set(track.path, thumb);
          applyArt(thumb);
          _persistArtToServer(track.path, thumb, true);
        }
      }).catch(() => {});
    }
  }

  // Auto-fetch lyrics if panel is open
  if (S.lyricsOpen && !track.is_video) {
    fetchLyrics(track);
  }

  // Update SMTC immediately with known info (art will follow via applyArt).
  // Set playbackState to 'none' temporarily to signal to Windows SMTC that
  // the track has changed — doPlay() will push 'playing' once resolved.
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = 'none'; } catch (_) {}
  }
  updateMediaSession(track, track.cover_art || null);
}

let _fullArtHolder = null; // satu-satunya track yang boleh memegang cover penuh
function applyArt(src) {
  albumArt.src = src;
  albumArt.onload = () => {
    albumArt.classList.add('loaded');
    artPlaceholder.classList.add('hidden');
    artBlurBg.style.backgroundImage = `url(${src})`;
    artBlurBg.style.opacity = '0.38';
    // Dynamic Aura: extract dominant color from loaded art
    if (window.Settings) Settings.onArtLoaded(albumArt);
    // Warna aksen (Dynamic Aura) -> latar kartu thumbnail taskbar. Dikasih jeda
    // singkat karena ekstraksi warna bisa selesai sedikit setelah onArtLoaded.
    if (pw()) {
      setTimeout(() => {
        try {
          const c = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
          if (c) pywebview.api.update_taskbar_accent(c).catch(() => {});
        } catch (_) {}
      }, 250);
    }
    // Bridge: art loaded
    window.MacanBridge?.emit('art:load', { src, track: S.playlist[S.currentIndex] || null });
  };

  // Cache art into track object so playlist thumbnails stay updated
  if (S.currentIndex >= 0 && S.playlist[S.currentIndex]) {
    const track = S.playlist[S.currentIndex];
    const wasNew = !track.cover_art;
    // OOM FIX: lepas art penuh milik track sebelumnya -- hanya track aktif yang menyimpannya.
    if (_fullArtHolder && _fullArtHolder !== track) _fullArtHolder.cover_art = null;
    _fullArtHolder = track;
    track.cover_art = src;

    // Update Wrapped art cache
    if (window.MacanWrapped) MacanWrapped.updateTrackArt(track, src);

    // Update SMTC with newly received cover art
    updateMediaSession(track, src);
    // FIX: placeholder is a <div class="pl-thumb-placeholder">, not an img
    // OOM FIX: baris list pakai thumbnail kecil, bukan `src` penuh.
    if (!track.is_video && !thumbCache.has(track.path)) _refreshRowThumb(track.path);
    // Persist newly-fetched art to Python so clear+reload and restarts keep it
    if (wasNew) {
      _persistArtToServer(track.path, src, false);

      // Bug fix: _onTrackStart() fires show_now_playing_bubble() before
      // updateTrackInfo() has a chance to fetch cover art, so a brand-new
      // (never-before-cached) track's first bubble goes out with
      // track.cover_art still null — i.e. the placeholder icon. Now that
      // the art has actually resolved, refresh the bubble in place. Only
      // do this if the track that just got its art is still the one
      // loaded (the user may have already skipped ahead by the time this
      // async fetch came back).
      if (pw() && S.playlist[S.currentIndex] === track) {
        pywebview.api.show_now_playing_bubble(track.name || '', track.artist || '', src).catch(() => {});
        // Sama alasannya: kartu thumbnail taskbar baru dapat art sekarang.
        pywebview.api.update_taskbar_track(track.name || '', track.artist || '', src).catch(() => {});
      }
    }
  }
}

// ─── PLAY STATE ───────────────────────────────────────────────
function onPlayState(playing) {
  S.isPlaying = playing;
  // Main player starting takes the media session back from the radio.
  // (stopRadioStream -> restoreMainMediaSession re-pushes SMTC + taskbar.)
  if (playing && _radioOwnsMedia()) RTV.onMainPlayerStarted();
  iconPlay.style.display  = playing ? 'none'  : 'block';
  iconPause.style.display = playing ? 'block' : 'none';
  vcIconPlay.style.display  = playing ? 'none'  : 'block';
  vcIconPause.style.display = playing ? 'block' : 'none';

  const npp = document.getElementById('now-playing-panel');
  if (playing) npp.classList.add('playing');
  else         npp.classList.remove('playing');

  // Sync center overlay icon (shows the action that WILL happen on click:
  // pause icon when playing, play icon when paused)
  const cpPlay  = document.getElementById('vcenter-icon-play');
  const cpPause = document.getElementById('vcenter-icon-pause');
  if (cpPlay)  cpPlay.style.display  = playing ? 'none'  : 'block';
  if (cpPause) cpPause.style.display = playing ? 'block' : 'none';

  // Sync SMTC play state
  syncMediaSessionState();

  // Sync taskbar thumbbar play/pause icon (Windows) — no-op kalau bukan
  // di app pywebview / kalau taskbar_thumbbar gagal init di sisi Python.
  if (pw() && !_radioOwnsMedia()) {
    pywebview.api.notify_play_state(playing).catch(() => {});
  }

  // Sync mini player play state
  MiniPlayer.syncMiniPlayState(playing);

  // ── Listen Statistics & Achievements ──────────────────────
  if (window.ListenStats) {
    if (playing) ListenStats.startTracking();
    else         ListenStats.stopTracking();
  }

  // Bridge: notify plugins of play/pause state change
  const _bridgeTrack = S.playlist[S.currentIndex] || null;
  const _bridgeTime  = (() => { try { return activePlayer().currentTime; } catch { return 0; } })();
  if (playing) window.MacanBridge?.emit('player:play',  { track: _bridgeTrack, currentTime: _bridgeTime });
  else         window.MacanBridge?.emit('player:pause', { track: _bridgeTrack, currentTime: _bridgeTime });
}

// ─── METADATA / TIME ──────────────────────────────────────────
function onMeta() {
  const p = activePlayer();
  S.duration = p.duration;

  // Fix for Infinity/NaN durations (streams or corrupt files)
  if (!Number.isFinite(S.duration)) S.duration = 0;

  const str = formatTime(S.duration);
  timeTotal.textContent   = str;
  vcTimeTotal.textContent = str;
  if (S.currentIndex >= 0 && S.playlist[S.currentIndex]) {
    const _track = S.playlist[S.currentIndex];
    const _hadNoDuration = !_track.duration;
    _track.duration     = Math.floor(S.duration);
    _track.duration_str = str;
    updatePlaylistMeta();

    // FIX: fast bulk scan (_build_track_meta_fast) leaves duration at 0 for
    // videos mutagen couldn't parse (some AVI/WMV/MKV variants) rather than
    // paying for a synchronous cv2 probe on every such file up front. The
    // <video>/<audio> element itself just read the real duration for free
    // via loadedmetadata — so backfill it into the DB now, lazily, right
    // when the track is actually played. No cv2 needed on this path at all.
    if (_hadNoDuration && S.duration > 0 && _track.is_video && pw()) {
      _persistDurationToServer(_track.path, Math.floor(S.duration), str);
    }
  }

  // FIX: Consume the pending seek that was stored in _doStateRestore().
  // By handling it here (inside loadedmetadata) we guarantee the duration
  // is known and avoid the race between addEventListener+load order.
  if (S._seekPending) {
    const { position } = S._seekPending;
    S._seekPending = null;
    if (S.duration > 0 && position > 0 && position < S.duration) {
      p.currentTime = position;
      const pct = position / S.duration;
      _setProgressFill(progressFill, pct);
      progressThumb.style.left = (pct * 100) + '%';
      timeCurrent.textContent  = formatTime(position);
    }
  }
}

function onTimeUpdate() {
  if (S.seekDragging || S.vcSeekDragging) return;
  const p   = activePlayer();
  const cur = p.currentTime;
  
  // Guard against division by zero
  const pct = (S.duration > 0) ? cur / S.duration : 0;
  const str = formatTime(cur);

  _setProgressFill(progressFill, pct);
  progressThumb.style.left  = (pct*100)+'%';
  timeCurrent.textContent   = str;
  _setProgressFill(vcSeekFill, pct);
  vcSeekThumb.style.left    = (pct*100)+'%';
  vcTimeCur.textContent     = str;

  // Sync lyrics highlight if panel is open
  if (S.lyricsOpen && S.lyricsData?.is_synced) {
    highlightCurrentLyricLine();
  }

  // ── Crossfade trigger: fire nextTrack() before the track ends ──
  if (S.crossfadeEnabled && S.isPlaying && S.duration > 0
      && !S.playlist[S.currentIndex]?.is_video) {
    const remaining = S.duration - cur;
    const xfSecs    = S.crossfadeDuration / 1000;
    if (remaining > 0 && remaining <= xfSecs && !S._xfadeFired) {
      S._xfadeFired = true;
      nextTrack();
    }
  }

  // ── Video countdown: show overlay during last 10s ──────────
  // Only for video tracks in the fullscreen video layer, when there
  // is a next track to advance to, and user hasn't cancelled it.
  if (S.isPlaying && S.duration > 0 && S.playlist[S.currentIndex]?.is_video
      && videoLayer.classList.contains('active') && !MiniPlayer.isActive()) {

    const remaining = S.duration - cur;
    const hasNext   = S.isShuffle || S.repeatMode === 'all'
                      || S.currentIndex < S.playlist.length - 1;

    if (hasNext && remaining <= 10 && remaining > 0 && !_vcCdCancelled) {
      // Show overlay (idempotent — startVideoCountdown guards double-call)
      if (!_vcCdActive) startVideoCountdown();
      // Update ring + number in real time from actual remaining time
      _updateVideoCountdownUI(remaining);
    } else if (_vcCdActive && (remaining > 10 || !hasNext)) {
      // Seeked back past the 10s mark or no next track — hide overlay
      _hideVideoCountdown();
    }
  }


  const now = Date.now();
  if (!S._lastStateSaveWallMs || now - S._lastStateSaveWallMs > 10000) {
    if (!S._saveLock) {
      S._lastStateSaveWallMs = now;
      scheduleStateSave();
    }
  }

  // Sync SMTC position (throttled via ~1s wall-clock)
  if (!S._smtcSyncMs || now - S._smtcSyncMs > 1000) {
    S._smtcSyncMs = now;
    syncMediaSessionState();
    window.MacanBridge?.emit('player:seek', {
      currentTime: cur,
      duration:    S.duration,
      percent:     pct,
    });
  }
}

// ─── TRACK END ────────────────────────────────────────────────
function onEnded() {
  // Bridge: notify plugins track finished naturally
  window.MacanBridge?.emit('player:end', { track: S.playlist[S.currentIndex] || null });

  // Hide countdown overlay (it already ran its course visually)
  _hideVideoCountdown();

  if (S.repeatMode === 'one') {
    const p = activePlayer(); p.currentTime = 0; doPlay(p); return;
  }
  if (S.isShuffle || S.repeatMode === 'all') { nextTrack(); return; }
  if (S.currentIndex < S.playlist.length - 1) { nextTrack(); return; }
  onPlayState(false);
  setStatus('QUEUE COMPLETE');
}

// ─── VIDEO COUNTDOWN FUNCTIONS ────────────────────────────────
// Overlay muncul saat 10 detik terakhir video (dari timeupdate),
// diupdate real-time, dan hilang saat track berganti atau user batal.

const _VC_CIRCUMFERENCE = 2 * Math.PI * 24; // r=24 → 150.796

function startVideoCountdown() {
  if (_vcCdActive) return;  // sudah aktif
  _vcCdActive = true;

  const overlay = $('vc-countdown');
  if (!overlay) return;

  overlay.style.display = 'block';

  // Wire buttons — clone untuk hapus listener lama
  const skipBtn   = $('vc-cd-skip');
  const cancelBtn = $('vc-cd-cancel');
  if (skipBtn && cancelBtn) {
    const newSkip   = skipBtn.cloneNode(true);
    const newCancel = cancelBtn.cloneNode(true);
    skipBtn.replaceWith(newSkip);
    cancelBtn.replaceWith(newCancel);

    $('vc-cd-skip').addEventListener('click', () => {
      _hideVideoCountdown();
      nextTrack();
    });
    $('vc-cd-cancel').addEventListener('click', () => {
      _vcCdCancelled = true;  // jangan muncul lagi untuk track ini
      _hideVideoCountdown();
      setStatus('AUTO-ADVANCE DIBATALKAN');
    });
  }
}

function _updateVideoCountdownUI(remaining) {
  // remaining = detik tersisa (float), 0–10
  const secs = Math.ceil(remaining);          // 10 → 1
  const pct  = Math.max(0, remaining / 10);   // 1.0 → 0.0 (berkurang)
  const offset = (_VC_CIRCUMFERENCE * (1 - pct)).toFixed(2);

  const numEl  = $('vc-countdown-num');
  const fillEl = $('vc-cd-fill');
  if (numEl)  numEl.textContent = secs > 0 ? secs : 0;
  if (fillEl) {
    fillEl.style.transition      = 'none';  // ikuti timeupdate, no CSS easing
    fillEl.style.strokeDashoffset = offset;
  }
}

function _hideVideoCountdown() {
  _vcCdActive = false;
  const overlay = $('vc-countdown');
  if (overlay) overlay.style.display = 'none';
}

// ─── CONTROLS ─────────────────────────────────────────────────
function togglePlayPause() {
  if (S.playlist.length === 0) return;
  if (S.currentIndex < 0) { loadTrack(0); return; }

  // Initialize/resume AudioContext on user gesture (required by browser policy)
  ensureAudioCtx();

  const p = activePlayer();
  // Sumber track aktif sudah dilepas (mis. setelah dikirim ke Tag Editor) ->
  // Play memuat ulang track itu, supaya tombol Play gak "mati" diam-diam.
  if (p.paused && (!p.src || p.src === window.location.href)) {
    loadTrack(S.currentIndex, true);
    return;
  }
  if (p.paused) {
    doPlay(p);
  } else {
    // Fade out then pause — only for audio tracks, not video
    if (S.fadeEnabled && S._fadeGain && audioContext && !p.isVideo) {
      doFadeOut(() => { p.pause(); }, 'pause');
    } else {
      p.pause();
    }
  }
}

function prevTrack() {
  if (!S.playlist.length) return;
  if (activePlayer().currentTime > 3) { activePlayer().currentTime = 0; return; }
  const next = (S.currentIndex - 1 + S.playlist.length) % S.playlist.length;
  loadTrack(next);
}

function nextTrack() {
  // ── Check Up Next queue first ──────────────────────────────
  if (window.Queue && Queue.length > 0) {
    const queued = Queue.shift();
    // Find in main playlist or inject after current
    let idx = S.playlist.findIndex(t => t.path && t.path === queued.path);
    if (idx < 0) {
      // Not in main playlist — inject temporarily after current
      S.playlist.splice(S.currentIndex + 1, 0, queued);
      idx = S.currentIndex + 1;
    }
    loadTrack(idx, true);
    return;
  }

  if (!S.playlist.length) return;
  let next;
  if (S.isShuffle) {
    const pool = [...Array(S.playlist.length).keys()].filter(i=>i!==S.currentIndex);
    next = pool.length ? pool[Math.floor(Math.random()*pool.length)] : S.currentIndex;
  } else {
    next = S.currentIndex + 1;
    if (next >= S.playlist.length) next = S.repeatMode==='all' ? 0 : S.playlist.length-1;
  }
  loadTrack(next);
}

function toggleShuffle() {
  S.isShuffle = !S.isShuffle;
  $('btn-shuffle').classList.toggle('active', S.isShuffle);
  setStatus(S.isShuffle ? 'SHUFFLE ON' : 'SHUFFLE OFF');
  scheduleStateSave();
}

function cycleRepeat() {
  const modes = ['none','all','one'];
  S.repeatMode = modes[(modes.indexOf(S.repeatMode)+1)%3];
  $('btn-repeat').classList.toggle('active', S.repeatMode !== 'none');
  repeatBadge.style.display = S.repeatMode==='one' ? 'flex' : 'none';
  setStatus({none:'REPEAT OFF',all:'REPEAT ALL',one:'REPEAT ONE'}[S.repeatMode]);
  scheduleStateSave();
}

// ─── STATE PERSISTENCE ────────────────────────────────────────
// FIX: Two-level guard against race conditions in state saving:
//   1. Debounce: collapse rapid successive changes into one write.
//   2. _saveLock: if a save is already in-flight (awaiting Python),
//      the next debounce fires after it completes, never in parallel.
function scheduleStateSave() {
  clearTimeout(S._stateSaveTimer);
  S._stateSaveTimer = setTimeout(persistAppState, 800);
}

async function persistAppState() {
  if (!pw()) return;
  // FIX: Skip if a save is already in-flight — reschedule for after it lands.
  if (S._saveLock) {
    clearTimeout(S._stateSaveTimer);
    S._stateSaveTimer = setTimeout(persistAppState, 400);
    return;
  }
  S._saveLock = true;
  try {
    const state = {
      currentIndex:  S.currentIndex,
      currentPath:   S.currentIndex >= 0 ? (S.playlist[S.currentIndex]?.path || '') : '',
      seekPosition:  S.currentIndex >= 0 ? (activePlayer().currentTime || 0) : 0,
      volume:        S.volume,
      isShuffle:     S.isShuffle,
      repeatMode:    S.repeatMode,
      fadeEnabled:   S.fadeEnabled,
      fadeDuration:  S.fadeDuration,
      normEnabled:   S.normEnabled,
      crossfadeEnabled:  S.crossfadeEnabled,
      crossfadeDuration: S.crossfadeDuration,
      // equalizerUI is always available (created at script load against the stub).
      // equalizer (real Web Audio) may still be null if user hasn't played yet —
      // fall back to stub values so we don't overwrite a valid saved EQ state.
      eqBands:  equalizer ? equalizer.getCurrentValues()
                           : (_eqStub._pendingValues || S._pendingEqBands || null),
      eqPreset: equalizerUI.currentPreset || S._pendingEqPreset || 'Flat',
    };
    await pywebview.api.save_app_state(state);
  } catch(e) {
    console.warn('[MACAN] State save failed:', e);
  } finally {
    S._saveLock = false;
  }
}

function setVolume(val) {
  const parsed = parseInt(val, 10);
  S.volume = Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : 80;
  audio.volume = video.volume = S.volume / 100;
  if (S.volume > 0) {
    S.isMuted = false;
    audio.muted = false;
    if (!MiniPlayer.isActive()) video.muted = false;
    $('vol-icon-on').style.display  = 'block';
    $('vol-icon-off').style.display = 'none';
    $('vc-vol-on').style.display    = 'block';
    $('vc-vol-off').style.display   = 'none';
  }
  updateVolumeUI(S.volume);
  syncVcVolume(S.volume);
  scheduleStateSave();
}

function updateVolumeUI(val) {
  volumeVal.textContent = val;
  volumeSlider.value = val;
  volumeSlider.style.background =
    `linear-gradient(90deg, var(--accent) ${val}%, var(--elevated) ${val}%)`;
}

function syncVcVolume(val) {
  vcVolSlider.value = val;
  vcVolSlider.style.background =
    `linear-gradient(90deg, var(--accent) ${val}%, rgba(255,255,255,0.2) ${val}%)`;

  // Sync mini player volume
  MiniPlayer.syncMiniVolume(val);
}

function toggleMute() {
  S.isMuted = !S.isMuted;
  audio.muted = video.muted = S.isMuted;
  $('vol-icon-on').style.display  = S.isMuted ? 'none'  : 'block';
  $('vol-icon-off').style.display = S.isMuted ? 'block' : 'none';
  $('vc-vol-on').style.display    = S.isMuted ? 'none'  : 'block';
  $('vc-vol-off').style.display   = S.isMuted ? 'block' : 'none';
}

function closeVideo() {
  // If mini player is active, close it fully
  if (MiniPlayer.isActive()) {
    MiniPlayer.closeFromMini();
    return;
  }
  _hideVideoCountdown();
  _vcCdCancelled = false;
  video.pause(); video.src = '';
  videoLayer.classList.remove('active');
  $('main-layout').style.display = '';
  onPlayState(false);
  setStatus('VIDEO CLOSED');
  // Always restore cursor when leaving fullscreen video
  if (S._showCursor) S._showCursor();
  clearTimeout(S.vcCursorTimer);
}

// ─── PLAYLIST ─────────────────────────────────────────────────
async function openFiles() {
  if (!pw()) { setStatus('pywebview required'); return; }
  setStatus('OPENING FILE DIALOG...');
  try {
    const paths = await pywebview.api.browse_files();
    if (paths?.length) {
      setStatus(`SCANNING ${paths.length} FILE(S)...`);
      _beginBulkScan();
      await pywebview.api.add_tracks_stream(paths);
      // Rendering happens progressively via onTrackBatchReady
    } else { setStatus('NO FILES SELECTED'); }
  } catch(e) { _endBulkScan(); console.error(e); setStatus('ERROR — SEE CONSOLE'); }
}

async function openFolder() {
  if (window.AchievementSystem) AchievementSystem.record('foldersOpened');
  if (!pw()) { setStatus('pywebview required'); return; }
  setStatus('SCANNING FOLDER...');
  try {
    const paths = await pywebview.api.browse_folder();
    if (paths?.length) {
      setStatus(`SCANNING ${paths.length} FILE(S)...`);
      _beginBulkScan();
      await pywebview.api.add_tracks_stream(paths);
      // Rendering happens progressively via onTrackBatchReady
    } else { setStatus('NO MEDIA FOUND'); }
  } catch(e) { _endBulkScan(); console.error(e); setStatus('ERROR — SEE CONSOLE'); }
}

// ── Streaming batch receiver — called from Python via evaluate_js ──────────
// Receives batches of 12 tracks as Python finishes scanning them,
// appends to S.playlist, and re-renders only the new rows (not the full list).
window.onTrackBatchReady = function(tracks, done) {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    if (done) {
      _seedThumbCache(S.playlist);
      updatePlaylistMeta();
      if (S.currentIndex < 0 && S.playlist.length > 0) loadTrack(0);
      setStatus(`LOADED ${S.playlist.length} TRACK(S)`);
      window.MacanBridge?.emit('queue:add', { tracks: S.playlist });
      _endBulkScan();   // list complete -> now let thumbnails load
    }
    return;
  }

  // Dedup against existing playlist (Python already deduped but be safe)
  const known = new Set(S.playlist.map(t => t.path));
  const newTracks = tracks.filter(t => !known.has(t.path));
  if (!newTracks.length) {
    if (done) { updatePlaylistMeta(); _endBulkScan(); }
    return;
  }

  const startIdx = S.playlist.length;
  S.playlist.push(...newTracks);

  // Update cached total duration incrementally (no full reduce needed)
  for (const t of newTracks) _cachedTotalDuration += (t.duration || 0);

  // Seed caches for the new tracks only
  for (const t of newTracks) {
    if (t.cover_art)    thumbCache.set(t.path, t.cover_art);
    if (t.video_thumb)  videoThumbCache.set(t.path, t.video_thumb);
  }

  // Append only the new rows (no full re-render)
  _appendPlaylistRows(newTracks, startIdx);

  playlistEmpty.classList.add('hidden');
  plCount.textContent = `${S.playlist.length} TRACK${S.playlist.length !== 1 ? 'S' : ''}`;

  if (done) {
    updatePlaylistMeta();
    if (S.currentIndex < 0 && S.playlist.length > 0) loadTrack(0);
    setStatus(`LOADED ${S.playlist.length} TRACK(S)`);
    window.MacanBridge?.emit('queue:add', { tracks: S.playlist });
    _endBulkScan();     // list complete -> now let thumbnails load
  } else {
    setStatus(`LOADING... ${S.playlist.length} tracks`);
  }
};

async function removeTrack(path, e) {
  e.stopPropagation();
  if (pw()) {
    S.playlist = await pywebview.api.remove_track(path);
  } else {
    S.playlist = S.playlist.filter(t => t.path !== path);
  }
  if (S.currentIndex >= S.playlist.length) S.currentIndex = S.playlist.length - 1;
  _rebuildTotalDuration();
  renderPlaylist(); updatePlaylistMeta();
}

async function clearPlaylist() {
  audio.pause(); audio.src = '';
  video.pause(); video.src = '';
  videoLayer.classList.remove('active');
  $('main-layout').style.display = '';
  S.currentIndex = -1; onPlayState(false);
  if (pw()) await pywebview.api.clear_playlist();
  S.playlist = [];
  _cachedTotalDuration = 0;
  renderPlaylist(); updatePlaylistMeta();

  trackTitle.textContent = '—';
  trackArtist.textContent = 'UNKNOWN ARTIST';
  trackFormat.textContent = '—';
  trackType.textContent = 'AUDIO';
  _setProgressFill(progressFill, 0);
  timeCurrent.textContent = '0:00';
  timeTotal.textContent = '0:00';
  albumArt.src = ''; albumArt.classList.remove('loaded');
  artPlaceholder.classList.remove('hidden');
  artBlurBg.style.opacity = '0';
  if (window.Settings) Settings.onArtCleared();
  // Bridge: art and queue cleared
  window.MacanBridge?.emit('art:clear',   null);
  window.MacanBridge?.emit('queue:clear', null);
  marqueeText.textContent = marqueeClone.textContent = '— SELECT A TRACK TO BEGIN PLAYBACK —';
  S.lyricsData = null;
  if (S.lyricsOpen) showLyricsIdle();
  setStatus('QUEUE CLEARED');
}

let filterQ = '';
let _filterTimer = null;
function filterPlaylist(q) {
  filterQ = q.trim().toLowerCase();
  clearTimeout(_filterTimer);
  _filterTimer = setTimeout(() => {
    if (!filterQ && S.currentIndex >= 0) {
      renderPlaylist({ scrollToIndex: S.currentIndex, instant: true });
    } else {
      const body = PL_VIRT.getBody();
      if (body) body.scrollTop = 0;
      renderPlaylist();
    }
  }, 120); // 120ms debounce
}

// ─── DRAG-AND-DROP STATE ──────────────────────────────────────
const DND = {
  dragIndex:  -1,
  overIndex:  -1,
  indicator:  null,
};

// ── PLAYLIST MULTI-SELECT (dipakai context menu "Convert") ───────────
// Ctrl/Cmd+klik = toggle, Shift+klik = range, klik biasa = reset + play.
// Disimpan berdasarkan track.path supaya selection tetap aman saat
// playlist di-render ulang / di-reorder.
var _plSel = new Set();
var _plAnchorPath = null;

(function _injectSelectionStyle() {
  if (document.getElementById('macan-sel-style')) return;
  const st = document.createElement('style');
  st.id = 'macan-sel-style';
  st.textContent = `
    .pl-item.pl-selected { background: rgba(200,255,0,0.12) !important; box-shadow: inset 3px 0 0 #c8ff00; }
    .macan-ctx-menu .ctx-label { padding: 6px 12px 4px; font-size: 9px; letter-spacing: 1px; opacity: .55; pointer-events: none; font-family: 'Space Mono', monospace; }
  `;
  document.head.appendChild(st);
})();

function _plGetSelected() {
  if (!_plSel.size) return [];
  return S.playlist.filter(t => t && _plSel.has(t.path));
}

function _plPaintSelection() {
  playlistList.querySelectorAll('.pl-item').forEach(r => {
    const t = S.playlist[parseInt(r.dataset.index, 10)];
    r.classList.toggle('pl-selected', !!t && _plSel.has(t.path));
  });
}

function _plClearSelection() {
  if (!_plSel.size) return;
  _plSel.clear();
  _plAnchorPath = null;
  _plPaintSelection();
}

function _plToggle(track) {
  if (_plSel.has(track.path)) _plSel.delete(track.path);
  else _plSel.add(track.path);
  _plAnchorPath = track.path;
  _plPaintSelection();
}

function _plSelectRange(toTrack) {
  const paths = PL_VIRT.entries.length
    ? PL_VIRT.entries.map(e => e.track.path)
    : S.playlist.map(t => t.path);
  let a = paths.indexOf(_plAnchorPath);
  const b = paths.indexOf(toTrack.path);
  if (b < 0) return;
  if (a < 0) a = b;
  const [lo, hi] = a <= b ? [a, b] : [b, a];
  _plSel.clear();
  for (let i = lo; i <= hi; i++) if (paths[i]) _plSel.add(paths[i]);
  _plPaintSelection();
}

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !_plSel.size) return;
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  _plClearSelection();
});

// ── KIRIM KE CONVERTER ───────────────────────────────────────
// mode: 'audio' | 'video' (sesuai converter_start di main.py).
// Handoff ke converter.js lewat 3 jalur sekaligus:
//   1) window.__macanConverterInbox  (dibaca converter.js saat panel dibuka)
//   2) CustomEvent 'macan:converter-load' (kalau panel sudah terbuka)
//   3) openConverter() untuk membuka panelnya
function sendToConverter(tracks, mode) {
  const files = tracks
    .filter(t => t && t.path && (mode === 'video' ? t.is_video : !t.is_video))
    .map(t => t.path);
  if (!files.length) { setStatus('CONVERT — NO FILES'); return; }

  const detail = { files, mode };
  window.__macanConverterInbox = detail;

  if (typeof openConverter === 'function') openConverter();
  setTimeout(() => {
    window.dispatchEvent(new CustomEvent('macan:converter-load', { detail }));
  }, 0);

  setStatus(`CONVERT — ${files.length} ${mode.toUpperCase()} FILE${files.length > 1 ? 'S' : ''} SENT TO CONVERTER`);
}

function _buildPlaylistItem(track, realIdx) {
  const isActive = realIdx === S.currentIndex;
  const div = document.createElement('div');
  div.className = 'pl-item' + (isActive ? ' active' : '') + ((_plSel && _plSel.has(track.path)) ? ' pl-selected' : '');
  div.dataset.index = realIdx;
  div.draggable = !filterQ;

  // ── thumbnail ──────────────────────────────────────────────
  // If art is already in cache/track object → render immediately.
  // Otherwise render a placeholder with data-lazy so _lazyThumbObserver
  // fetches it when the row scrolls into view (300px lookahead).
  let thumbHtml = '';
  if (track.is_video) {
    if (!track.video_thumb && videoThumbCache.has(track.path))
      track.video_thumb = videoThumbCache.get(track.path);

    if (track.video_thumb) {
      thumbHtml = `<img class="pl-thumb pl-thumb-video-img" src="${track.video_thumb}" alt="" loading="lazy" draggable="false">`;
    } else {
      // Lazy placeholder — observer will fetch when visible
      thumbHtml = `
        <div class="pl-thumb pl-thumb-placeholder pl-thumb-video"
             data-lazy="video" data-path="${esc(track.path)}" title="Video">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" opacity="0.6">
            <polygon points="23,7 16,12 23,17"/>
            <rect x="1" y="5" width="15" height="14" rx="2"/>
          </svg>
        </div>`;
    }
  } else {
    // OOM FIX: baris list hanya memakai thumbnail kecil dari thumbCache.
    const _rowThumb = thumbCache.get(track.path);
    if (_rowThumb) {
      thumbHtml = `<img class="pl-thumb" src="${_rowThumb}" alt="" loading="lazy" draggable="false">`;
    } else {
      // Lazy placeholder — observer will fetch when visible
      thumbHtml = `
        <div class="pl-thumb pl-thumb-placeholder"
             data-lazy="audio" data-path="${esc(track.path)}" title="No art">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" opacity="0.35">
            <circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="3"/>
          </svg>
        </div>`;
    }
  }

  div.innerHTML = `
    <div class="pl-drag-handle" title="Drag to reorder">
      <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor">
        <circle cx="3" cy="2.5" r="1.5"/><circle cx="7" cy="2.5" r="1.5"/>
        <circle cx="3" cy="7"   r="1.5"/><circle cx="7" cy="7"   r="1.5"/>
        <circle cx="3" cy="11.5" r="1.5"/><circle cx="7" cy="11.5" r="1.5"/>
      </svg>
    </div>
    <div class="pl-idx">${realIdx + 1}</div>
    <div class="pl-playing-indicator"><div class="bar"></div><div class="bar"></div><div class="bar"></div></div>
    ${thumbHtml}
    <div class="pl-item-info">
      <span class="pl-item-name">${esc(track.name)}</span>
      <span class="pl-item-artist">${track.artist ? esc(track.artist) : ''}</span>
      <span class="pl-item-ext">${track.ext || ''}</span>
    </div>
    <span class="pl-item-duration">${track.duration_str || '--:--'}</span>
    <span class="pl-item-type ${track.is_video ? 'video' : ''}">
      ${track.is_video
        ? '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" style="margin-right:3px;opacity:.7"><polygon points="23,7 16,12 23,17"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>VIDEO'
        : 'AUDIO'}
    </span>
    <button class="pl-remove-btn" title="Remove">✕</button>`;

  // NOTE: no per-item addEventListener calls here anymore. With playlists
  // in the thousands, attaching click/dblclick/contextmenu/drag* to every
  // single row meant tens of thousands of live listeners sitting in memory
  // and made renderPlaylist() itself heavier. All of that is now handled by
  // ONE delegated listener set per event type on the shared `playlistList`
  // container (see _setupPlaylistDelegation, wired once at load). Rows only
  // need `.dataset.index` for the delegated handlers to find them, which is
  // already set above.

  return div;
}

// ── EVENT DELEGATION for playlist rows ─────────────────────────
// Replaces the old per-row addEventListener() calls in _buildPlaylistItem.
// One listener per event type on the parent container instead of N per row —
// same click/dblclick/contextmenu/remove/drag behavior, a fraction of the
// memory and setup cost when the playlist has thousands of tracks.
let _playlistDelegationReady = false;
function _setupPlaylistDelegation() {
  if (_playlistDelegationReady) return; // idempotent — safe to call multiple times
  _playlistDelegationReady = true;

  function _rowFromEvent(e) {
    return e.target.closest('.pl-item');
  }
  function _idxFromRow(row) {
    return row ? parseInt(row.dataset.index, 10) : -1;
  }

  playlistList.addEventListener('click', e => {
    const removeBtn = e.target.closest('.pl-remove-btn');
    const row = _rowFromEvent(e);
    if (!row) return;
    if (removeBtn) {
      const idx = _idxFromRow(row);
      const track = S.playlist[idx];
      if (track) removeTrack(track.path, e);
      return;
    }
    const idx = _idxFromRow(row);
    if (idx < 0) return;
    const clicked = S.playlist[idx];

    // Multi-select: Ctrl/Cmd = toggle, Shift = range (tidak memutar lagu)
    if (clicked && (e.ctrlKey || e.metaKey)) { _plToggle(clicked); return; }
    if (clicked && e.shiftKey)               { _plSelectRange(clicked); return; }

    _plClearSelection();
    loadTrack(idx);
  });

  // Cegah teks ikut ter-highlight saat Shift+klik
  playlistList.addEventListener('mousedown', e => {
    if (e.shiftKey && _rowFromEvent(e)) e.preventDefault();
  });

  playlistList.addEventListener('dblclick', e => {
    const row = _rowFromEvent(e);
    if (!row) return;
    const idx = _idxFromRow(row);
    if (idx >= 0) loadTrack(idx, true);
  });

  playlistList.addEventListener('contextmenu', e => {
    const row = _rowFromEvent(e);
    if (!row) return;
    e.preventDefault(); e.stopPropagation();
    const idx = _idxFromRow(row);
    const track = S.playlist[idx];
    if (!track) return;
    // Klik kanan di item yang belum terpilih → selection di-reset ke item itu saja
    if (!_plSel.has(track.path)) _plClearSelection();
    const selected = _plSel.has(track.path) ? _plGetSelected() : [track];
    showContextMenu(e.clientX, e.clientY, track, selected);
  });

  playlistList.addEventListener('dragstart', e => {
    const row = _rowFromEvent(e);
    if (!row || !row.draggable) return;
    const realIdx = _idxFromRow(row);
    DND.dragIndex = realIdx;
    row.classList.add('pl-dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(realIdx));
    const ghost = row.cloneNode(true);
    ghost.style.cssText = 'position:fixed;top:-200px;left:0;width:300px;opacity:.8;pointer-events:none;';
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 20, 20);
    setTimeout(() => ghost.remove(), 0);
  });

  playlistList.addEventListener('dragend', e => {
    const row = _rowFromEvent(e);
    if (row) row.classList.remove('pl-dragging');
    _dndCleanup();
  });

  playlistList.addEventListener('dragover', e => {
    const row = _rowFromEvent(e);
    if (!row) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const realIdx = _idxFromRow(row);
    if (DND.dragIndex === realIdx) return;
    const rect = row.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    const targetIdx = after ? realIdx + 1 : realIdx;
    if (DND.overIndex !== targetIdx) {
      DND.overIndex = targetIdx;
      _dndShowIndicator(row, after);
    }
  });

  playlistList.addEventListener('dragleave', e => {
    if (!playlistList.contains(e.relatedTarget)) _dndCleanup(false);
  });

  playlistList.addEventListener('drop', e => {
    const row = _rowFromEvent(e);
    if (!row) return;
    e.preventDefault();
    if (DND.dragIndex < 0 || DND.dragIndex === DND.overIndex) { _dndCleanup(); return; }
    _doPlaylistReorder(DND.dragIndex, DND.overIndex);
    _dndCleanup();
  });
}

// ═══════════════════════════════════════════════════════════════
// VIRTUAL SCROLL PLAYLIST ENGINE (VIEWPORT-ONLY RENDERING)
// Hanya merender baris .pl-item yang terlihat di dalam #playlist-body
// (+ overscan kecil), sehingga ribuan lagu tetap ringan di DOM &
// hanya artwork di viewport yang di-fetch.
// ═══════════════════════════════════════════════════════════════
const PL_VIRT = {
  rowH: 66,
  overscan: 6,
  entries: [],          // [{ track, realIdx }]
  start: 0,
  end: 0,
  nodes: new Map(),     // realIdx -> HTMLElement
  pendingScrollIdx: -1, // deferred scroll target saat #playlist-body hidden
  _inited: false,
  _rafId: 0,
  _body: null,
  _resizeObs: null,

  getBody() {
    if (!this._body) this._body = document.getElementById('playlist-body');
    return this._body;
  },

  init() {
    if (this._inited) return;
    const body = this.getBody();
    if (!body) return;
    this._inited = true;

    body.addEventListener('scroll', () => {
      if (this._rafId) return;
      this._rafId = requestAnimationFrame(() => {
        this._rafId = 0;
        this.renderWindow(false);
      });
    }, { passive: true });

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObs = new ResizeObserver(() => {
        const h = body.clientHeight;
        if (h <= 0) return;
        if (this.pendingScrollIdx >= 0) {
          const targetIdx = this.pendingScrollIdx;
          this.pendingScrollIdx = -1;
          this.scrollTo(targetIdx, { behavior: 'auto', force: true });
        } else if (this.entries.length > 0) {
          this.renderWindow(false);
        }
      });
      this._resizeObs.observe(body);
    }
  },

  buildEntries() {
    if (!filterQ) {
      this.entries = S.playlist.map((track, realIdx) => ({ track, realIdx }));
    } else {
      const out = [];
      for (let i = 0; i < S.playlist.length; i++) {
        const track = S.playlist[i];
        if (track && track.name && track.name.toLowerCase().includes(filterQ)) {
          out.push({ track, realIdx: i });
        }
      }
      this.entries = out;
    }
  },

  findVisIndex(realIdx) {
    if (realIdx < 0) return -1;
    if (!filterQ) return realIdx < this.entries.length ? realIdx : -1;
    for (let i = 0; i < this.entries.length; i++) {
      if (this.entries[i].realIdx === realIdx) return i;
    }
    return -1;
  },

  _calcTargetScrollTop(visIdx, viewportH) {
    const totalH = this.entries.length * this.rowH;
    const maxScroll = Math.max(0, totalH - viewportH);
    const ideal = visIdx * this.rowH - (viewportH - this.rowH) / 2;
    return Math.max(0, Math.min(maxScroll, Math.round(ideal)));
  },

  renderWindow(forceReplace = false) {
    const body = this.getBody();
    const total = this.entries.length;

    if (!total) {
      _resetLazyThumbs();
      this.nodes.clear();
      this.start = 0;
      this.end = 0;
      playlistList.style.paddingTop = '0px';
      playlistList.style.paddingBottom = '0px';
      playlistList.replaceChildren();
      return;
    }

    const viewportH = (body && body.clientHeight > 0) ? body.clientHeight : 600;
    const scrollTop = body ? body.scrollTop : 0;
    const firstVis  = Math.floor(scrollTop / this.rowH);
    const visCount  = Math.ceil(viewportH / this.rowH);

    const newStart = Math.max(0, firstVis - this.overscan);
    const newEnd   = Math.min(total, firstVis + visCount + this.overscan);

    const padTop = newStart * this.rowH;
    const padBot = Math.max(0, (total - newEnd) * this.rowH);

    if (!forceReplace && newStart === this.start && newEnd === this.end) {
      // Tetap sinkronkan paddingBottom kalau panjang daftar baru berubah
      playlistList.style.paddingBottom = `${padBot}px`;
      return;
    }

    playlistList.style.paddingTop    = `${padTop}px`;
    playlistList.style.paddingBottom = `${padBot}px`;

    const isDisjoint = forceReplace || this.nodes.size === 0 || newEnd <= this.start || newStart >= this.end;

    if (isDisjoint) {
      _resetLazyThumbs();
      this.nodes.clear();
      const frag = document.createDocumentFragment();
      for (let i = newStart; i < newEnd; i++) {
        const { track, realIdx } = this.entries[i];
        const row = _buildPlaylistItem(track, realIdx);
        this.nodes.set(realIdx, row);
        frag.appendChild(row);
      }
      playlistList.replaceChildren(frag);
      this.start = newStart;
      this.end   = newEnd;
      _observeLazyThumbs(playlistList);
      return;
    }

    // Incremental patch saat scroll — pertahankan node yang masih di viewport
    // agar thumbnail & hover state tidak berkedip.
    const oldStart = this.start;
    const oldEnd   = this.end;

    // 1. Lepas node yang keluar di atas
    for (let i = oldStart; i < newStart; i++) {
      const entry = this.entries[i];
      if (!entry) continue;
      const node = this.nodes.get(entry.realIdx);
      if (node) {
        _cancelLazyThumb(node);
        node.remove();
        this.nodes.delete(entry.realIdx);
      }
    }

    // 2. Lepas node yang keluar di bawah
    for (let i = newEnd; i < oldEnd; i++) {
      const entry = this.entries[i];
      if (!entry) continue;
      const node = this.nodes.get(entry.realIdx);
      if (node) {
        _cancelLazyThumb(node);
        node.remove();
        this.nodes.delete(entry.realIdx);
      }
    }

    const newlyAdded = [];

    // 3. Sisipkan node baru di atas
    if (newStart < oldStart) {
      const fragTop = document.createDocumentFragment();
      for (let i = newStart; i < oldStart; i++) {
        const { track, realIdx } = this.entries[i];
        const row = _buildPlaylistItem(track, realIdx);
        this.nodes.set(realIdx, row);
        fragTop.appendChild(row);
        newlyAdded.push(row);
      }
      playlistList.insertBefore(fragTop, playlistList.firstChild);
    }

    // 4. Tambahkan node baru di bawah
    if (newEnd > oldEnd) {
      const fragBot = document.createDocumentFragment();
      for (let i = oldEnd; i < newEnd; i++) {
        const { track, realIdx } = this.entries[i];
        const row = _buildPlaylistItem(track, realIdx);
        this.nodes.set(realIdx, row);
        fragBot.appendChild(row);
        newlyAdded.push(row);
      }
      playlistList.appendChild(fragBot);
    }

    this.start = newStart;
    this.end   = newEnd;

    // Observe lazy thumbs hanya untuk baris yang baru masuk viewport
    if (newlyAdded.length) {
      const obs = _getLazyObserver();
      for (const row of newlyAdded) {
        const ph = row.querySelector('.pl-thumb-placeholder[data-lazy]');
        if (ph) obs.observe(ph);
      }
    }
  },

  scrollTo(realIdx, { behavior = 'smooth', force = false } = {}) {
    this.init();
    const body = this.getBody();
    if (!body) return;
    const visIdx = this.findVisIndex(realIdx);
    if (visIdx < 0) return;

    const viewportH = body.clientHeight;
    if (viewportH <= 0) {
      // #playlist-body sedang tersembunyi (mis. mode video aktif) — tunda sampai terlihat
      this.pendingScrollIdx = realIdx;
      return;
    }
    this.pendingScrollIdx = -1;

    // Jika baris sudah ter-render dan tidak dipaksa center, cek apakah sudah nyaman terlihat
    const existingRow = this.nodes.get(realIdx);
    if (!force && existingRow && existingRow.isConnected) {
      const bodyRect = body.getBoundingClientRect();
      const rowRect  = existingRow.getBoundingClientRect();
      const relTop   = rowRect.top - bodyRect.top;
      const relBot   = rowRect.bottom - bodyRect.top;
      const margin   = Math.min(90, bodyRect.height * 0.22);
      if (relTop >= margin && relBot <= bodyRect.height - margin) {
        return; // sudah berada di area tengah viewport
      }
      const targetTop = Math.max(
        0,
        body.scrollTop + relTop - (bodyRect.height - rowRect.height) / 2
      );
      if (behavior === 'auto') {
        body.scrollTop = targetTop;
        this.renderWindow(false);
      } else {
        body.scrollTo({ top: targetTop, behavior: 'smooth' });
      }
      return;
    }

    const targetTop = this._calcTargetScrollTop(visIdx, viewportH);
    if (behavior === 'auto') {
      body.scrollTop = targetTop;
      this.renderWindow(true);
      // Micro-refinement pada frame berikutnya bila tinggi aktual baris sedikit berbeda
      requestAnimationFrame(() => {
        const mounted = this.nodes.get(realIdx);
        if (!mounted || !mounted.isConnected || body.clientHeight <= 0) return;
        const bRect = body.getBoundingClientRect();
        const rRect = mounted.getBoundingClientRect();
        const relTop = rRect.top - bRect.top;
        const delta = relTop - (bRect.height - rRect.height) / 2;
        if (Math.abs(delta) > 24) {
          body.scrollTop = Math.max(0, body.scrollTop + delta);
          this.renderWindow(false);
        }
      });
    } else {
      body.scrollTo({ top: targetTop, behavior: 'smooth' });
    }
  },
};

// Register all lazy placeholders in a container with the IntersectionObserver.
// Call AFTER the container is inserted into the live DOM.
function _observeLazyThumbs(container) {
  const obs = _getLazyObserver();
  container.querySelectorAll('.pl-thumb-placeholder[data-lazy]').forEach(el => {
    obs.observe(el);
  });
}

// Append only new rows to the virtual list — used by streaming loader
function _appendPlaylistRows(tracks, startIdx) {
  PL_VIRT.init();
  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i];
    const realIdx = startIdx + i;
    if (!filterQ || (track && track.name && track.name.toLowerCase().includes(filterQ))) {
      PL_VIRT.entries.push({ track, realIdx });
    }
  }
  PL_VIRT.renderWindow(false);
}

function renderPlaylist(opts = {}) {
  PL_VIRT.init();
  PL_VIRT.buildEntries();

  const total = PL_VIRT.entries.length;
  playlistEmpty.classList.toggle('hidden', total > 0);
  plCount.textContent = `${S.playlist.length} TRACK${S.playlist.length !== 1 ? 'S' : ''}`;

  if (!total) {
    PL_VIRT.renderWindow(true);
    return;
  }

  const body = PL_VIRT.getBody();
  if (typeof opts.scrollToIndex === 'number' && opts.scrollToIndex >= 0) {
    const visIdx = PL_VIRT.findVisIndex(opts.scrollToIndex);
    if (visIdx >= 0 && body) {
      const viewportH = body.clientHeight;
      if (viewportH > 0) {
        // Set scrollTop SEBELUM mount/observe agar hanya viewport lagu terakhir yang di-render!
        body.scrollTop = PL_VIRT._calcTargetScrollTop(visIdx, viewportH);
        PL_VIRT.pendingScrollIdx = -1;
      } else {
        PL_VIRT.pendingScrollIdx = opts.scrollToIndex;
      }
    }
  } else if (!opts.preserveScroll && body) {
    const maxScroll = Math.max(0, total * PL_VIRT.rowH - (body.clientHeight || 600));
    if (body.scrollTop > maxScroll) body.scrollTop = maxScroll;
  }

  PL_VIRT.renderWindow(true);
}

function _dndShowIndicator(refEl, insertAfter) {
  if (!DND.indicator) {
    DND.indicator = document.createElement('div');
    DND.indicator.className = 'pl-drop-indicator';
  }
  if (insertAfter) refEl.after(DND.indicator);
  else refEl.before(DND.indicator);
}

function _dndCleanup(resetOver = true) {
  if (DND.indicator) DND.indicator.remove();
  if (resetOver) { DND.dragIndex = -1; DND.overIndex = -1; }
  document.querySelectorAll('.pl-dragging').forEach(el => el.classList.remove('pl-dragging'));
}

function _doPlaylistReorder(fromIdx, toIdx) {
  if (fromIdx === toIdx || fromIdx < 0) return;
  let insertAt = toIdx;
  if (fromIdx < toIdx) insertAt--;
  if (insertAt === fromIdx) return;

  const item = S.playlist.splice(fromIdx, 1)[0];
  S.playlist.splice(insertAt, 0, item);

  if (S.currentIndex === fromIdx) {
    S.currentIndex = insertAt;
  } else if (fromIdx < S.currentIndex && insertAt >= S.currentIndex) {
    S.currentIndex--;
  } else if (fromIdx > S.currentIndex && insertAt <= S.currentIndex) {
    S.currentIndex++;
  }

  renderPlaylist({ preserveScroll: true });
  updatePlaylistMeta();
  if (pw()) pywebview.api.reorder_playlist(fromIdx, insertAt).catch(() => {});
  scheduleStateSave();
}


// ─── CONTEXT MENU ─────────────────────────────────────────────
function showContextMenu(x, y, track, selected) {
  // Remove existing context menus
  closeContextMenu();

  const isAudio = !track.is_video;

  // Target convert: selection (kalau >1) atau track yang di-klik kanan
  const isMulti  = Array.isArray(selected) && selected.length > 1;
  const targets  = isMulti ? selected : [track];
  const audioT   = targets.filter(t => t && t.path && !t.is_video);
  const videoT   = targets.filter(t => t && t.path &&  t.is_video);

  const convertIcon = `
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/>
        <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>
      </svg>`;
  const _convLabel = (n, kind) => !isMulti ? 'Convert'
    : (audioT.length && videoT.length) ? `Convert ${n} ${kind} Files`
    : `Convert ${n} Files`;
  const convertHtml =
    (audioT.length ? `<div class="ctx-item ctx-convert" data-action="convert-audio">${convertIcon}${_convLabel(audioT.length, 'Audio')}</div>` : '') +
    (videoT.length ? `<div class="ctx-item ctx-convert" data-action="convert-video">${convertIcon}${_convLabel(videoT.length, 'Video')}</div>` : '');

  const menu = document.createElement('div');
  menu.id = 'macan-ctx-menu';
  menu.className = 'macan-ctx-menu';
  const multiHtml = `
    <div class="ctx-label">${selected ? selected.length : 0} FILES SELECTED</div>
    ${convertHtml}
    <div class="ctx-separator"></div>
    <div class="ctx-item ctx-clearsel" data-action="clearsel">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
      </svg>
      Clear Selection
    </div>`;
  const singleHtml = `
    <div class="ctx-item ctx-properties" data-action="properties">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
      </svg>
      File Properties
    </div>
    <div class="ctx-item ctx-play" data-action="play">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
        <polygon points="5,3 19,12 5,21"/>
      </svg>
      Play Now
    </div>
    <div class="ctx-separator"></div>
    <div class="ctx-item ctx-playnext" data-action="playnext">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <polygon points="5,4 15,12 5,20"/><line x1="19" y1="4" x2="19" y2="20"/>
      </svg>
      Play Next
    </div>
    <div class="ctx-item ctx-addqueue" data-action="addqueue">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/>
        <line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/>
        <line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>
      </svg>
      Add to Queue
    </div>
    ${isAudio ? `
    <div class="ctx-separator"></div>
    <div class="ctx-item ctx-edittags" data-action="edittags">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
        <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
      </svg>
      Edit Tags / Metadata
    </div>` : ''}
    <div class="ctx-separator"></div>
    ${convertHtml}
    <div class="ctx-separator"></div>
    <div class="ctx-item ctx-remove" data-action="remove">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>
      </svg>
      Remove from Queue
    </div>`;
  menu.innerHTML = isMulti ? multiHtml : singleHtml;

  document.body.appendChild(menu);

  // Position — keep within viewport (ukuran asli menu, karena tinggi tergantung item)
  const mr = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth  - mr.width  - 8));
  const top  = Math.max(8, Math.min(y, window.innerHeight - mr.height - 8));
  menu.style.left = left + 'px';
  menu.style.top  = top  + 'px';

  const _convA = menu.querySelector('[data-action="convert-audio"]');
  const _convV = menu.querySelector('[data-action="convert-video"]');
  if (_convA) _convA.addEventListener('click', () => { sendToConverter(audioT, 'audio'); closeContextMenu(); });
  if (_convV) _convV.addEventListener('click', () => { sendToConverter(videoT, 'video'); closeContextMenu(); });

  if (isMulti) {
    menu.querySelector('[data-action="clearsel"]').addEventListener('click', () => {
      _plClearSelection();
      closeContextMenu();
    });
    menu.addEventListener('contextmenu', e => e.preventDefault());
    setTimeout(() => { document.addEventListener('click', closeContextMenu, { once: true }); }, 0);
    setTimeout(() => {
      document.addEventListener('contextmenu', e => {
        if (!menu.contains(e.target)) closeContextMenu();
      }, { once: true });
    }, 150);
    return;
  }

  menu.querySelector('[data-action="properties"]').addEventListener('click', () => {
    showFileProperties(track);
    closeContextMenu();
  });
  menu.querySelector('[data-action="play"]').addEventListener('click', () => {
    const idx = S.playlist.indexOf(track);
    if (idx >= 0) loadTrack(idx, true);
    closeContextMenu();
  });
  menu.querySelector('[data-action="playnext"]').addEventListener('click', () => {
    if (window.Queue) Queue.addPlayNext(track);
    setStatus(`PLAY NEXT — ${track.name}`);
    closeContextMenu();
  });
  menu.querySelector('[data-action="addqueue"]').addEventListener('click', () => {
    if (window.Queue) Queue.add(track);
    setStatus(`ADDED TO QUEUE — ${track.name}`);
    closeContextMenu();
  });
  if (isAudio) {
    menu.querySelector('[data-action="edittags"]').addEventListener('click', () => {
      showTagEditor(track);
      closeContextMenu();
    });
  }
  menu.querySelector('[data-action="remove"]').addEventListener('click', () => {
    const fakeEvent = { stopPropagation: () => {} };
    removeTrack(track.path, fakeEvent);
    closeContextMenu();
  });

  // FIX: Prevent right-click context menu from closing itself immediately.
  // In pywebview/Chromium the contextmenu event can still be bubbling when
  // setTimeout(0) fires, causing the "close on outside contextmenu" listener
  // to catch the same event that opened the menu.
  // Solution: block all contextmenu events on the menu element itself,
  // and attach the document-level close listeners after a reliable delay.
  menu.addEventListener('contextmenu', e => e.preventDefault());

  // Close on click outside — setTimeout(0) is safe for click events
  setTimeout(() => {
    document.addEventListener('click', closeContextMenu, { once: true });
  }, 0);

  // Close on right-click outside — use longer delay so the originating
  // contextmenu event has fully finished bubbling before we listen.
  setTimeout(() => {
    document.addEventListener('contextmenu', e => {
      // Don't close if the right-click was inside the menu itself
      if (!menu.contains(e.target)) {
        closeContextMenu();
      }
    }, { once: true });
  }, 150);
}

function closeContextMenu() {
  const m = document.getElementById('macan-ctx-menu');
  if (m) m.remove();
}

// Context menu for video layer
function setupVideoContextMenu() {
  videoLayer.addEventListener('contextmenu', e => {
    e.preventDefault();
    // FIX: stopPropagation prevents this contextmenu event from bubbling up
    // to the document-level "close on outside contextmenu" listener that
    // showContextMenu attaches with a 150ms delay. Without this, the same
    // event that opens the menu immediately triggers closeContextMenu.
    e.stopPropagation();
    const track = S.currentIndex >= 0 ? S.playlist[S.currentIndex] : null;
    if (!track) return;
    showContextMenu(e.clientX, e.clientY, track);
  });
}

// ─── FILE PROPERTIES MODAL ────────────────────────────────────
async function showFileProperties(track) {
  let info = null;
  if (pw() && track.path) {
    try {
      info = await pywebview.api.get_file_info(track.path);
    } catch(e) {
      console.error('[MACAN] get_file_info error:', e);
    }
  }

  // Fallback: use track object data
  if (!info) {
    info = {
      name:      track.name || '—',
      path:      track.path || '—',
      size:      '—',
      duration_str: track.duration_str || '—',
      is_video:  track.is_video,
      ext:       track.ext || '—',
      artist:    track.artist || '',
      album:     track.album || '',
      resolution: track.video_resolution || null,
    };
  }

  // Remove existing modal
  const existing = document.getElementById('macan-file-props');
  if (existing) existing.remove();

  const modDate = info.modified ? new Date(info.modified * 1000).toLocaleString() : '—';

  let rows = '';
  rows += `<tr><td>File Name</td><td>${esc(info.name)}</td></tr>`;
  rows += `<tr><td>Path</td><td class="fp-path" title="${esc(info.path)}">${esc(info.path)}</td></tr>`;
  rows += `<tr><td>Size</td><td>${info.size || '—'}</td></tr>`;
  rows += `<tr><td>Format</td><td>${info.ext || '—'}</td></tr>`;
  rows += `<tr><td>Duration</td><td>${info.duration_str || track.duration_str || '—'}</td></tr>`;
  rows += `<tr><td>Modified</td><td>${modDate}</td></tr>`;

  if (info.is_video) {
    rows += `<tr><td>Resolution</td><td>${info.resolution || track.video_resolution || '—'}</td></tr>`;
    if (info.fps) rows += `<tr><td>Frame Rate</td><td>${info.fps} fps</td></tr>`;
  } else {
    if (info.artist || track.artist) rows += `<tr><td>Artist</td><td>${esc(info.artist || track.artist || '—')}</td></tr>`;
    if (info.album  || track.album)  rows += `<tr><td>Album</td><td>${esc(info.album  || track.album  || '—')}</td></tr>`;
    if (info.replaygain_db !== undefined && info.replaygain_db !== null) {
      const rg = parseFloat(info.replaygain_db);
      rows += `<tr><td>ReplayGain</td><td>${rg > 0 ? '+' : ''}${rg.toFixed(2)} dB</td></tr>`;
    }
  }

  const modal = document.createElement('div');
  modal.id = 'macan-file-props';
  modal.className = 'macan-file-props-overlay';
  modal.innerHTML = `
    <div class="fp-panel">
      <div class="fp-header">
        <span class="fp-icon">${info.is_video ? '🎬' : '🎵'}</span>
        <h3>FILE PROPERTIES</h3>
        <button class="fp-close" id="fp-close-btn">✕</button>
      </div>
      <table class="fp-table">
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  document.body.appendChild(modal);

  modal.querySelector('#fp-close-btn').addEventListener('click', () => modal.remove());
  modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });
}

// ─── TAG EDITOR (Advanced Tag Editor — lazy, proses terpisah) ──
// Edit tag sekarang dikirim ke advanced_tag_editor. Editor TIDAK di-load saat
// startup: Python baru men-spawn-nya saat fungsi ini dipanggil pertama kali.
let _tagSyncTimer = null;

async function showTagEditor(track) {
  if (!pw()) { setStatus('pywebview required for tag editing'); return; }

  // 1) Kalau file ini sedang dimuat di player (main / pause), stop dulu dan
  //    lepas sumbernya supaya file tidak terkunci waktu editor menyimpan.
  //    Kalau bukan track yang sedang dimuat, langsung kirim tanpa menyentuh player.
  const cur = S.currentIndex >= 0 ? S.playlist[S.currentIndex] : null;
  if (cur && cur.path === track.path) {
    const p = activePlayer();
    p.pause();
    p.src = '';
    onPlayState(false);
    setStatus(`STOPPED — ${track.name}`);
  }

  // 2) Kirim file ke advanced_tag_editor
  let res = null;
  try {
    res = await pywebview.api.open_tag_editor(track.path);
  } catch (e) {
    res = { ok: false, error: String(e) };
  }

  if (!res || !res.ok) {
    // Editor tidak bisa dijalankan (mis. file/PySide6 tidak ada) -> pakai editor bawaan
    setStatus(`ADVANCED TAG EDITOR UNAVAILABLE — ${(res && res.error) || 'UNKNOWN'}`);
    showInlineTagEditor(track);
    return;
  }

  setStatus(`TAG EDITOR — ${track.name}`);
  _startTagEditorSync();
}

// Selama editor terbuka, cek berkala apakah ada tag yang disimpan, lalu
// segarkan playlist. Berhenti sendiri begitu editor ditutup.
function _startTagEditorSync() {
  if (_tagSyncTimer) return;
  _tagSyncTimer = setInterval(async () => {
    let r = null;
    try {
      r = await pywebview.api.refresh_edited_tracks();
    } catch (e) {
      _stopTagEditorSync();
      return;
    }
    if (!r) return;
    if (r.updated && r.updated.length) _applyTagUpdates(r.updated);
    if (!r.active) _stopTagEditorSync();
  }, 2000);
}

function _stopTagEditorSync() {
  if (_tagSyncTimer) { clearInterval(_tagSyncTimer); _tagSyncTimer = null; }
}

function _applyTagUpdates(list) {
  let changed = 0;
  for (const u of list) {
    S.playlist.forEach((t, idx) => {
      if (t.path !== u.path) return;
      t.name   = u.name;
      t.artist = u.artist;
      t.album  = u.album;
      if (u.duration) { t.duration = u.duration; t.duration_str = u.duration_str; }
      t.file_size     = u.file_size;
      t.replaygain_db = u.replaygain_db;
      if (idx === S.currentIndex) updateTrackInfo(t);
      changed++;
    });
  }
  if (!changed) return;
  _rebuildTotalDuration();
  renderPlaylist();
  updatePlaylistMeta();
  setStatus(`TAGS UPDATED — ${list.length} FILE${list.length !== 1 ? 'S' : ''}`);
}

// Editor tag bawaan (modal di dalam player) — dipertahankan hanya sebagai
// fallback kalau advanced_tag_editor tidak bisa dijalankan.
async function showInlineTagEditor(track) {
  if (!pw()) { setStatus('pywebview required for tag editing'); return; }

  // Remove any existing tag editor
  const existing = document.getElementById('macan-tag-editor');
  if (existing) existing.remove();

  // Create modal skeleton with loading state
  const modal = document.createElement('div');
  modal.id = 'macan-tag-editor';
  modal.className = 'tag-editor-overlay';
  modal.innerHTML = `
    <div class="te-panel">
      <div class="te-header">
        <div class="te-header-left">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2">
            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
          </svg>
          <h2>TAG EDITOR</h2>
        </div>
        <button class="te-close-btn" id="te-close">✕</button>
      </div>
      <div class="te-filename" id="te-filename">${esc(track.name)}</div>
      <div class="te-body" id="te-body">
        <div class="te-loading">
          <div class="te-spinner"></div>
          <span>READING TAGS...</span>
        </div>
      </div>
      <div class="te-footer">
        <span class="te-status" id="te-status"></span>
        <div class="te-footer-btns">
          <button class="te-btn te-btn-cancel" id="te-cancel">CANCEL</button>
          <button class="te-btn te-btn-save" id="te-save" disabled>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/>
              <polyline points="17 21 17 13 7 13 7 21"/>
              <polyline points="7 3 7 8 15 8"/>
            </svg>
            SAVE TAGS
          </button>
        </div>
      </div>
    </div>`;

  document.body.appendChild(modal);

  const teClose  = modal.querySelector('#te-close');
  const teCancel = modal.querySelector('#te-cancel');
  const teSave   = modal.querySelector('#te-save');
  const teStatus = modal.querySelector('#te-status');
  const teBody   = modal.querySelector('#te-body');

  function closeModal() { modal.remove(); }
  teClose.addEventListener('click', closeModal);
  teCancel.addEventListener('click', closeModal);
  modal.addEventListener('click', e => { if (e.target === modal) closeModal(); });

  // ── Fetch tags from Python ──────────────────────────────────────
  let tags = null;
  try {
    tags = await pywebview.api.get_tags(track.path);
  } catch(e) {
    tags = null;
  }

  if (!tags) {
    teBody.innerHTML = `
      <div class="te-error">
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="var(--red)" stroke-width="1.5">
          <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
        </svg>
        <p>CANNOT READ TAGS</p>
        <small>Format may not be supported or file is inaccessible.</small>
      </div>`;
    return;
  }

  // ── Build form ──────────────────────────────────────────────────
  const FIELDS = [
    { key: 'title',       label: 'TITLE',        type: 'text',     col: 'full' },
    { key: 'artist',      label: 'ARTIST',        type: 'text',     col: 'half' },
    { key: 'albumartist', label: 'ALBUM ARTIST',  type: 'text',     col: 'half' },
    { key: 'album',       label: 'ALBUM',         type: 'text',     col: 'half' },
    { key: 'date',        label: 'YEAR',          type: 'text',     col: 'quarter', placeholder: '2024' },
    { key: 'genre',       label: 'GENRE',         type: 'text',     col: 'quarter' },
    { key: 'tracknumber', label: 'TRACK #',       type: 'text',     col: 'quarter', placeholder: '1/12' },
    { key: 'discnumber',  label: 'DISC #',        type: 'text',     col: 'quarter', placeholder: '1/1' },
    { key: 'composer',    label: 'COMPOSER',      type: 'text',     col: 'half' },
    { key: 'comment',     label: 'COMMENT',       type: 'text',     col: 'half' },
    { key: 'lyrics',      label: 'LYRICS',        type: 'textarea', col: 'full' },
  ];

  const formHtml = `
    <div class="te-form">
      ${FIELDS.map(f => `
        <div class="te-field te-col-${f.col}">
          <label class="te-label">${f.label}</label>
          ${f.type === 'textarea'
            ? `<textarea class="te-input te-textarea" data-key="${f.key}" rows="5">${esc(tags[f.key] || '')}</textarea>`
            : `<input  class="te-input" type="text" data-key="${f.key}" value="${esc(tags[f.key] || '')}" placeholder="${f.placeholder || ''}">`
          }
        </div>`).join('')}
    </div>`;

  teBody.innerHTML = formHtml;
  teSave.disabled = false;

  // ── Save handler ────────────────────────────────────────────────
  teSave.addEventListener('click', async () => {
    teSave.disabled = true;
    teStatus.textContent = 'SAVING...';
    teStatus.style.color = 'var(--text-lo)';

    // Collect form values
    const newTags = {};
    modal.querySelectorAll('[data-key]').forEach(el => {
      newTags[el.dataset.key] = el.value.trim();
    });

    try {
      const result = await pywebview.api.save_tags(track.path, newTags);
      if (result.ok) {
        teStatus.textContent = '✓ SAVED SUCCESSFULLY';
        teStatus.style.color = 'var(--accent)';

        // Update track in playlist and refresh UI
        if (result.updated_track) {
          const idx = S.playlist.findIndex(t => t.path === track.path);
          if (idx >= 0) {
            S.playlist[idx].name   = result.updated_track.name   || S.playlist[idx].name;
            S.playlist[idx].artist = result.updated_track.artist || S.playlist[idx].artist;
            S.playlist[idx].album  = result.updated_track.album  || S.playlist[idx].album;
            renderPlaylist();
            // If currently playing, refresh track info display
            if (idx === S.currentIndex) updateTrackInfo(S.playlist[idx]);
          }
        }
        setStatus(`TAGS SAVED — ${newTags.title || track.name}`);

        setTimeout(() => closeModal(), 1200);
      } else {
        teStatus.textContent = `ERROR: ${result.error || 'Unknown error'}`;
        teStatus.style.color = 'var(--red)';
        teSave.disabled = false;
      }
    } catch(e) {
      teStatus.textContent = `ERROR: ${e.message || e}`;
      teStatus.style.color = 'var(--red)';
      teSave.disabled = false;
    }
  });
}

function updatePlaylistHighlight(idx, opts = {}) {
  if (window.VideoPlaylist) VideoPlaylist.syncActive(idx);
  // Remove active from previous — track via data attribute lookup (O(1))
  const prev = playlistList.querySelector('.pl-item.active');
  if (prev) prev.classList.remove('active');
  // Add active to new (if currently mounted in viewport)
  const next = playlistList.querySelector(`.pl-item[data-index="${idx}"]`);
  if (next) next.classList.add('active');
  // Auto-scroll vertical scrollbar agar selalu mengikuti lagu yang sedang diputar
  if (opts.scroll !== false && idx >= 0) {
    PL_VIRT.scrollTo(idx, {
      behavior: opts.instant ? 'auto' : 'smooth',
      force: !!opts.force,
    });
  }
}

// Cached total duration — updated incrementally to avoid O(n) reduce on every call
let _cachedTotalDuration = 0;
function _rebuildTotalDuration() {
  _cachedTotalDuration = S.playlist.reduce((a, t) => a + (t.duration || 0), 0);
}

function updatePlaylistMeta() {
  const total = _cachedTotalDuration;
  plDuration.textContent = total > 0 ? `Total: ${formatTime(total)}` : 'Total: —';
  plCount.textContent = `${S.playlist.length} TRACK${S.playlist.length !== 1 ? 'S' : ''}`;
}

// ─── KEYBOARD SHORTCUTS ───────────────────────────────────────
document.addEventListener('keydown', e => {
  // Block all playback shortcuts when user is typing in any input or textarea,
  // or while the Video Gallery overlay is open (Video Gallery handles its own ESC).
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  if (window.VideoGallery && VideoGallery.isOpen()) return;

  // ESC priority: 1) exit lyrics fullscreen  2) close lyrics  3) close video
  if (e.code === 'Escape') {
    e.preventDefault();
    if (_lyricsFullscreen) {
      _exitLyricsFullscreen();
    } else if (S.lyricsOpen) {
      closeLyrics();
    } else if (window.VideoPlaylist && VideoPlaylist.isOpen()) {
      VideoPlaylist.close();
    } else if (videoLayer.classList.contains('active')) {
      closeVideo();
    }
    return;
  }

  const p = activePlayer();
  switch(e.code) {
    case 'Space':
      e.preventDefault();
      { const wasPaused = activePlayer().paused;
        togglePlayPause();
        if (videoLayer.classList.contains('active')) {
          flashCenterOverlay(wasPaused ? 'play' : 'pause');
        }
      }
      break;
    case 'ArrowRight': e.shiftKey ? nextTrack() : (p.currentTime=Math.min(S.duration,p.currentTime+10)); break;
    case 'ArrowLeft':  e.shiftKey ? prevTrack() : (p.currentTime=Math.max(0,p.currentTime-10)); break;
    case 'ArrowUp':    e.preventDefault(); setVolume(Math.min(100,S.volume+5)); break;
    case 'ArrowDown':  e.preventDefault(); setVolume(Math.max(0,S.volume-5)); break;
    case 'KeyS': toggleShuffle(); break;
    case 'KeyR': cycleRepeat(); break;
    case 'KeyM': toggleMute(); break;
    case 'KeyN': nextTrack(); break;
    case 'KeyP': prevTrack(); break;
  }
});

// ─── DRAG & DROP ──────────────────────────────────────────────
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', async e => {
  e.preventDefault();
  const EXTS = ['.mp3','.mp4','.wav','.flac','.ogg','.aac','.mkv','.avi','.webm','.m4a','.opus','.mov'];
  const files = [...e.dataTransfer.files].filter(f => EXTS.some(x=>f.name.toLowerCase().endsWith(x)));
  if (!files.length) return;
  const tracks = files.map(f => {
    const ext = f.name.split('.').pop().toUpperCase();
    const isV = ['MP4','MKV','AVI','WEBM','MOV'].includes(ext);
    return { name:f.name.replace(/\.[^/.]+$/,''), path:f.path||f.name, url:URL.createObjectURL(f), ext, is_video:isV, duration:0, duration_str:'--:--', cover_art: null };
  });
  S.playlist.push(...tracks);
  renderPlaylist(); updatePlaylistMeta();
  if (S.currentIndex < 0) loadTrack(0);
  setStatus(`DROPPED ${tracks.length} FILE(S)`);

  // Async fetch cover art for dropped audio tracks (pywebview only)
  if (pw()) {
    tracks.forEach(async (track, i) => {
      if (track.is_video) return;
      try {
        const art = await pywebview.api.get_cover_art(track.path);
        if (art) {
          track.cover_art = art;
          thumbCache.set(track.path, art);
          const idx = S.playlist.indexOf(track);
          const item = playlistList.querySelector(`.pl-item[data-index="${idx}"]`);
          if (item) {
            // FIX: placeholder is a <div>, not <img>
            const placeholder = item.querySelector('.pl-thumb-placeholder');
            if (placeholder) {
              const img = document.createElement('img');
              img.className = 'pl-thumb';
              img.src = art; img.alt = ''; img.draggable = false; img.loading = 'lazy';
              placeholder.replaceWith(img);
            }
          }
          _persistArtToServer(track.path, art, false);
        }
      } catch(e) { /* no art available */ }
    });
  }
});

// ─── UTILS ────────────────────────────────────────────────────
function formatTime(s) {
  if (!s || isNaN(s)) return '0:00';
  s = Math.floor(s);
  const h=Math.floor(s/3600), m=Math.floor((s%3600)/60), sec=s%60;
  return h ? `${h}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}` : `${m}:${String(sec).padStart(2,'0')}`;
}
function esc(s) { return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function setStatus(msg) { plStatus.textContent = msg; }
