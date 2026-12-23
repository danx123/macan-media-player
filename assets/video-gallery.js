// ═══════════════════════════════════════════════════════════════
// MACAN MEDIA PLAYER — video-gallery.js
// Folder-based Video Gallery module, completely independent of
// the playback playlist/queue.
//
// Non-blocking thumbnail pipeline:
//   1. Folder scan uses fast os.scandir in Python (zero cv2 calls).
//   2. IntersectionObserver observes only visible cards (+240px margin).
//   3. Bounded JS IPC queue (MAX_CONCURRENT = 3) calls vg_get_thumbnail().
//   4. Cache hits return immediately; misses return null and run on
//      Python's _GALLERY_THUMB_POOL, pushing results via
//      window.onVideoGalleryThumbReady(path, dataUri, meta).
//   5. Switching folder/closing gallery cancels stale queued jobs.
// ═══════════════════════════════════════════════════════════════
'use strict';

(function VideoGalleryModule() {
  const overlay = document.getElementById('video-gallery-overlay');
  if (!overlay) return;

  // ── DOM References ──────────────────────────────────────────
  const btnOpenToolbar  = document.getElementById('btn-video-gallery');
  const btnClose        = document.getElementById('vg-close-btn');
  const btnRefresh      = document.getElementById('vg-refresh-btn');
  const btnAddFolder    = document.getElementById('vg-add-folder-btn');
  const btnEmptyAdd     = document.getElementById('vg-empty-add-btn');
  const btnPlayAll      = document.getElementById('vg-play-all-btn');
  const btnShufflePlay  = document.getElementById('vg-shuffle-play-btn');
  const btnClearRecent  = document.getElementById('vg-clear-recent-btn');

  const searchInput     = document.getElementById('vg-search-input');
  const searchClear     = document.getElementById('vg-search-clear');
  const filterExtEl     = document.getElementById('vg-filter-ext');
  const sortSelect      = document.getElementById('vg-sort-select');
  const recursiveToggle = document.getElementById('vg-recursive-toggle');

  const folderListEl    = document.getElementById('vg-folder-list');
  const folderEmptyEl   = document.getElementById('vg-folder-empty');
  const gridScrollEl    = document.getElementById('vg-grid-scroll');
  const gridEl          = document.getElementById('vg-grid');
  const emptyEl         = document.getElementById('vg-empty');
  const emptyTitleEl    = document.getElementById('vg-empty-title');
  const emptySubEl      = document.getElementById('vg-empty-sub');

  const scopeTitleEl    = document.getElementById('vg-scope-title');
  const scopePathEl     = document.getElementById('vg-scope-path');
  const totalCountEl    = document.getElementById('vg-total-count');
  const totalSizeEl     = document.getElementById('vg-total-size');
  const cntAllEl        = document.getElementById('vg-cnt-all');
  const cntFavEl        = document.getElementById('vg-cnt-fav');
  const cntRecentEl     = document.getElementById('vg-cnt-recent');
  const thumbStatusEl   = document.getElementById('vg-thumb-status');
  const thumbStatusTxt  = document.getElementById('vg-thumb-status-text');

  // ── Module State ────────────────────────────────────────────
  const state = {
    isOpen:        false,
    loaded:        false,
    loading:       false,
    folders:       [],         // [{path, name, exists, count, total_size, total_size_str}]
    videos:        [],         // all videos across folders
    filtered:      [],         // currently visible videos
    favorites:     new Set(),  // lowercased normalized paths
    recentMap:     new Map(),  // lowercased path -> timestamp
    recursive:     true,
    scope:         'all',      // 'all' | 'favorites' | 'recent' | folderPath
    search:        '',
    extFilter:     'ALL',
    sortBy:        'name-asc',
    viewMode:      _loadPref('macan_vg_view', 'grid-md'),
  };

  // ── Thumbnail Cache & Non-Blocking Queue ────────────────────
  const THUMB_MEM_MAX = 350;
  const thumbMem      = new Map();   // path -> { thumb, duration, duration_str, resolution, width, height }
  const cardByPath    = new Map();   // path -> HTMLElement (mounted card)
  const seekRatioMap  = new Map();   // path -> last seek_ratio used (for Regenerate Thumbnail)

  let thumbObserver     = null;
  const pendingObserve  = new Map(); // cardEl -> timeoutId
  const ipcQueue        = [];        // FIFO of paths awaiting IPC call
  const ipcQueuedSet    = new Set();
  const bgInFlight      = new Set(); // paths currently decoding on Python background pool
  let ipcActive         = 0;
  const MAX_CONCURRENT  = 3;

  function _normKey(p) {
    return (p || '').replace(/\//g, '\\').toLowerCase();
  }

  function _loadPref(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
  }

  function _savePref(key, val) {
    try { localStorage.setItem(key, val); } catch {}
  }

  function _hasPy() {
    return typeof pywebview !== 'undefined' && !!pywebview.api;
  }

  function _esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function _fmtBytes(n) {
    if (!n || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = n, i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return i === 0 ? `${v} B` : `${v.toFixed(1)} ${units[i]}`;
  }

  function _fmtDate(mtimeSec) {
    if (!mtimeSec) return '';
    try {
      const d = new Date(mtimeSec * 1000);
      return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    } catch { return ''; }
  }

  function _thumbMemSet(path, entry) {
    if (!path || !entry) return;
    if (thumbMem.has(path)) thumbMem.delete(path);
    thumbMem.set(path, entry);
    if (thumbMem.size > THUMB_MEM_MAX) {
      const oldest = thumbMem.keys().next().value;
      if (oldest !== undefined) thumbMem.delete(oldest);
    }
  }

  function _updateThumbStatusUI() {
    const count = bgInFlight.size + ipcQueue.length + ipcActive;
    if (count > 0 && state.isOpen) {
      thumbStatusEl.style.display = 'inline-flex';
      thumbStatusTxt.textContent = `THUMBNAILS (${count})`;
    } else {
      thumbStatusEl.style.display = 'none';
    }
  }

  // ── Cancel / Reset Thumbnail Queue ──────────────────────────
  function _resetThumbPipeline(cancelBackend = true) {
    for (const tid of pendingObserve.values()) clearTimeout(tid);
    pendingObserve.clear();
    ipcQueue.length = 0;
    ipcQueuedSet.clear();
    bgInFlight.clear();
    if (thumbObserver) {
      thumbObserver.disconnect();
    }
    if (cancelBackend && _hasPy() && pywebview.api.vg_cancel_pending_thumbs) {
      pywebview.api.vg_cancel_pending_thumbs().catch(() => {});
    }
    _updateThumbStatusUI();
  }

  function _getThumbObserver() {
    if (thumbObserver) return thumbObserver;
    thumbObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const card = entry.target;
        const path = card.dataset.path;
        if (!path) continue;
        if (entry.isIntersecting) {
          if (pendingObserve.has(card)) continue;
          const tid = setTimeout(() => {
            pendingObserve.delete(card);
            if (thumbObserver) thumbObserver.unobserve(card);
            if (!card.isConnected || !state.isOpen) return;
            if (thumbMem.has(path)) {
              _applyThumbToCard(card, thumbMem.get(path));
              return;
            }
            _enqueueThumbRequest(path);
          }, 60);
          pendingObserve.set(card, tid);
        } else {
          const tid = pendingObserve.get(card);
          if (tid !== undefined) {
            clearTimeout(tid);
            pendingObserve.delete(card);
          }
        }
      }
    }, {
      root:       gridScrollEl,
      rootMargin: '240px 0px',
      threshold:  0,
    });
    return thumbObserver;
  }

  function _enqueueThumbRequest(path) {
    if (!path || ipcQueuedSet.has(path) || bgInFlight.has(path)) return;
    ipcQueuedSet.add(path);
    ipcQueue.push(path);
    _updateThumbStatusUI();
    _drainIpcQueue();
  }

  function _drainIpcQueue() {
    while (ipcActive < MAX_CONCURRENT && ipcQueue.length > 0) {
      const path = ipcQueue.shift();
      ipcQueuedSet.delete(path);
      const card = cardByPath.get(path);
      if (!card || !card.isConnected || !state.isOpen) {
        _updateThumbStatusUI();
        continue;
      }
      if (thumbMem.has(path)) {
        _applyThumbToCard(card, thumbMem.get(path));
        _updateThumbStatusUI();
        continue;
      }
      if (!_hasPy()) continue;
      ipcActive++;
      _updateThumbStatusUI();
      pywebview.api.vg_get_thumbnail(path, false, 0.15)
        .then(res => {
          if (res && res.thumb) {
            _thumbMemSet(path, res);
            _patchVideoMeta(path, res);
            const c = cardByPath.get(path);
            if (c && c.isConnected) _applyThumbToCard(c, res);
          } else {
            // Cache miss — Python queued it on _GALLERY_THUMB_POOL
            bgInFlight.add(path);
          }
        })
        .catch(() => {})
        .finally(() => {
          ipcActive--;
          _updateThumbStatusUI();
          _drainIpcQueue();
        });
    }
  }

  function _patchVideoMeta(path, meta) {
    if (!meta) return;
    const v = state.videos.find(item => item.path === path);
    if (!v) return;
    if (meta.duration > 0) {
      v.duration     = meta.duration;
      v.duration_str = meta.duration_str || v.duration_str;
    }
    if (meta.width > 0 && meta.height > 0) {
      v.width      = meta.width;
      v.height     = meta.height;
      v.resolution = meta.resolution || v.resolution;
    }
  }

  function _applyThumbToCard(card, entry) {
    if (!card || !entry) return;
    const thumbWrap = card.querySelector('.vg-card-thumb');
    if (thumbWrap && entry.thumb) {
      const existingImg = thumbWrap.querySelector('img.vg-thumb-img');
      if (existingImg) {
        existingImg.src = entry.thumb;
      } else {
        const img = document.createElement('img');
        img.className = 'vg-thumb-img';
        img.src       = entry.thumb;
        img.alt       = '';
        img.draggable = false;
        img.onload    = () => img.classList.add('loaded');
        thumbWrap.querySelector('.vg-thumb-skeleton')?.remove();
        thumbWrap.prepend(img);
      }
    }
    if (entry.duration_str) {
      let durEl = card.querySelector('.vg-badge-dur');
      if (!durEl && thumbWrap) {
        durEl = document.createElement('span');
        durEl.className = 'vg-badge-dur';
        thumbWrap.appendChild(durEl);
      }
      if (durEl) durEl.textContent = entry.duration_str;
    }
    if (entry.resolution) {
      let resEl = card.querySelector('.vg-badge-res');
      if (!resEl && thumbWrap) {
        resEl = document.createElement('span');
        resEl.className = 'vg-badge-res';
        thumbWrap.querySelector('.vg-thumb-top-left')?.appendChild(resEl);
      }
      if (resEl) resEl.textContent = entry.resolution;
    }
  }

  // Global callback pushed from Python _GALLERY_THUMB_POOL worker
  window.onVideoGalleryThumbReady = function (path, dataUri, meta) {
    bgInFlight.delete(path);
    _updateThumbStatusUI();
    if (!dataUri) {
      // Decoding failed — stop shimmer and show fallback film icon
      const c = cardByPath.get(path);
      if (c && c.isConnected) {
        const skel = c.querySelector('.vg-thumb-skeleton');
        if (skel) skel.classList.add('vg-thumb-fallback');
      }
      return;
    }
    const entry = {
      thumb:        dataUri,
      width:        meta?.width || 0,
      height:       meta?.height || 0,
      duration:     meta?.duration || 0,
      duration_str: meta?.duration_str || '',
      resolution:   meta?.resolution || '',
    };
    _thumbMemSet(path, entry);
    _patchVideoMeta(path, entry);
    const card = cardByPath.get(path);
    if (card && card.isConnected) {
      _applyThumbToCard(card, entry);
    }
  };

  // ── Load / Scan Data from Python ────────────────────────────
  async function refreshGallery(showSpinner = true) {
    if (!_hasPy() || state.loading) return;
    state.loading = true;
    if (showSpinner && btnRefresh) btnRefresh.classList.add('spinning');

    try {
      const res = await pywebview.api.vg_scan_all();
      state.folders   = Array.isArray(res?.folders) ? res.folders : [];
      state.videos    = Array.isArray(res?.videos)  ? res.videos  : [];
      state.recursive = res?.recursive !== undefined ? !!res.recursive : true;
      state.favorites = new Set((res?.favorites || []).map(_normKey));
      state.recentMap = new Map();
      (res?.recent || []).forEach(r => {
        if (r && r.path) state.recentMap.set(_normKey(r.path), r.ts || 0);
      });

      if (recursiveToggle) recursiveToggle.checked = state.recursive;

      // If active folder was removed, fall back to 'all'
      if (state.scope !== 'all' && state.scope !== 'favorites' && state.scope !== 'recent') {
        const stillExists = state.folders.some(f => _normKey(f.path) === _normKey(state.scope));
        if (!stillExists) state.scope = 'all';
      }

      state.loaded = true;
      _populateFormatFilter();
      _renderSidebar();
      _applyFilterAndRender();
    } catch (e) {
      console.error('[VideoGallery] Scan failed:', e);
    } finally {
      state.loading = false;
      if (btnRefresh) btnRefresh.classList.remove('spinning');
    }
  }

  function _populateFormatFilter() {
    if (!filterExtEl) return;
    const prev = state.extFilter;
    const exts = [...new Set(state.videos.map(v => v.ext).filter(Boolean))].sort();
    filterExtEl.innerHTML = '<option value="ALL">ALL FORMATS</option>' +
      exts.map(ext => `<option value="${_esc(ext)}">${_esc(ext)}</option>`).join('');
    if (prev !== 'ALL' && exts.includes(prev)) {
      filterExtEl.value = prev;
    } else {
      state.extFilter = 'ALL';
      filterExtEl.value = 'ALL';
    }
  }

  // ── Sidebar Rendering ───────────────────────────────────────
  function _renderSidebar() {
    // Update collection counts
    const existingSet = new Set(state.videos.map(v => _normKey(v.path)));
    let favCount = 0;
    for (const fk of state.favorites) if (existingSet.has(fk)) favCount++;
    let recCount = 0;
    for (const rk of state.recentMap.keys()) if (existingSet.has(rk)) recCount++;

    if (cntAllEl)    cntAllEl.textContent    = state.videos.length;
    if (cntFavEl)    cntFavEl.textContent    = favCount;
    if (cntRecentEl) cntRecentEl.textContent = recCount;

    // Highlight collection nav items
    overlay.querySelectorAll('.vg-nav-item[data-vg-scope]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.vgScope === state.scope);
    });

    // Render folders
    if (!folderListEl) return;
    folderListEl.innerHTML = '';
    if (folderEmptyEl) folderEmptyEl.style.display = state.folders.length ? 'none' : '';

    state.folders.forEach(folder => {
      const isActive = _normKey(state.scope) === _normKey(folder.path);
      const row = document.createElement('div');
      row.className = 'vg-folder-item' + (isActive ? ' active' : '') + (folder.exists ? '' : ' missing');
      row.title = folder.path + (folder.exists ? ` (${folder.total_size_str})` : ' (Folder not found)');
      row.innerHTML = `
        <span class="vg-folder-icon">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
          </svg>
        </span>
        <span class="vg-folder-name">${_esc(folder.name)}</span>
        <span class="vg-folder-count">${folder.count}</span>
        <button class="vg-folder-remove" title="Remove folder from gallery" aria-label="Remove folder">✕</button>
      `;

      row.addEventListener('click', (e) => {
        if (e.target.closest('.vg-folder-remove')) return;
        _setScope(folder.path);
      });

      row.querySelector('.vg-folder-remove').addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!_hasPy()) return;
        await pywebview.api.vg_remove_folder(folder.path);
        if (_normKey(state.scope) === _normKey(folder.path)) state.scope = 'all';
        await refreshGallery(false);
        if (typeof setStatus === 'function') setStatus(`GALLERY: REMOVED FOLDER "${folder.name}"`);
      });

      folderListEl.appendChild(row);
    });
  }

  function _setScope(scope) {
    state.scope = scope;
    _renderSidebar();
    _applyFilterAndRender();
  }

  // ── Filter, Sort & Render Video Grid ────────────────────────
  function _applyFilterAndRender() {
    _resetThumbPipeline(true);
    cardByPath.clear();

    // 1. Scope filter
    let list = state.videos;
    let title = 'ALL VIDEOS';
    let subPath = state.folders.length
      ? `${state.folders.length} folder${state.folders.length === 1 ? '' : 's'} indexed`
      : 'Add folders to organize your local video collection';

    if (state.scope === 'favorites') {
      list = state.videos.filter(v => state.favorites.has(_normKey(v.path)));
      title = 'FAVORITES';
      subPath = 'Starred videos across all gallery folders';
    } else if (state.scope === 'recent') {
      list = state.videos
        .filter(v => state.recentMap.has(_normKey(v.path)))
        .sort((a, b) => (state.recentMap.get(_normKey(b.path)) || 0) - (state.recentMap.get(_normKey(a.path)) || 0));
      title = 'RECENTLY WATCHED';
      subPath = 'Videos recently played from the gallery';
    } else if (state.scope !== 'all') {
      const key = _normKey(state.scope);
      list = state.videos.filter(v => _normKey(v.folder) === key);
      const fObj = state.folders.find(f => _normKey(f.path) === key);
      title = (fObj?.name || state.scope).toUpperCase();
      subPath = state.scope;
    }

    // 2. Format filter
    if (state.extFilter !== 'ALL') {
      list = list.filter(v => v.ext === state.extFilter);
    }

    // 3. Search filter
    const q = state.search.trim().toLowerCase();
    if (q) {
      list = list.filter(v =>
        v.name.toLowerCase().includes(q) ||
        v.filename.toLowerCase().includes(q) ||
        v.folder_name.toLowerCase().includes(q) ||
        (v.rel_dir && v.rel_dir.toLowerCase().includes(q))
      );
    }

    // 4. Sort (keep recent order by default in Recent view unless user explicitly changed)
    list = list.slice();
    if (!(state.scope === 'recent' && state.sortBy === 'name-asc')) {
      list.sort((a, b) => {
        switch (state.sortBy) {
          case 'name-desc': return b.name.localeCompare(a.name, undefined, { numeric: true });
          case 'date-desc': return (b.mtime || 0) - (a.mtime || 0);
          case 'date-asc':  return (a.mtime || 0) - (b.mtime || 0);
          case 'size-desc': return (b.size || 0) - (a.size || 0);
          case 'size-asc':  return (a.size || 0) - (b.size || 0);
          case 'dur-desc':  return (b.duration || 0) - (a.duration || 0);
          case 'name-asc':
          default:          return a.name.localeCompare(b.name, undefined, { numeric: true });
        }
      });
    }

    state.filtered = list;

    // Update headers & badges
    const totalBytes = list.reduce((sum, v) => sum + (v.size || 0), 0);
    if (scopeTitleEl) scopeTitleEl.textContent = title;
    if (scopePathEl)  scopePathEl.textContent  = subPath;
    if (totalCountEl) totalCountEl.textContent = `${list.length} VIDEO${list.length === 1 ? '' : 'S'}`;
    if (totalSizeEl)  totalSizeEl.textContent  = _fmtBytes(totalBytes);

    if (btnClearRecent) btnClearRecent.style.display = (state.scope === 'recent' && list.length > 0) ? '' : 'none';
    if (btnPlayAll)     btnPlayAll.disabled     = list.length === 0;
    if (btnShufflePlay) btnShufflePlay.disabled = list.length === 0;

    // Render grid or empty state
    gridEl.innerHTML = '';
    gridEl.className = `vg-grid vg-view-${state.viewMode}`;

    if (list.length === 0) {
      emptyEl.style.display = 'flex';
      if (state.folders.length === 0) {
        emptyTitleEl.textContent = 'YOUR VIDEO GALLERY IS EMPTY';
        emptySubEl.textContent   = 'Add one or more folders containing videos to organize your collection with thumbnails.';
        btnEmptyAdd.style.display = '';
      } else if (state.scope === 'favorites') {
        emptyTitleEl.textContent = 'NO FAVORITE VIDEOS YET';
        emptySubEl.textContent   = 'Click the star icon on any video card to bookmark it here.';
        btnEmptyAdd.style.display = 'none';
      } else if (state.scope === 'recent') {
        emptyTitleEl.textContent = 'NO RECENTLY WATCHED VIDEOS';
        emptySubEl.textContent   = 'Videos you play from the gallery will appear here.';
        btnEmptyAdd.style.display = 'none';
      } else {
        emptyTitleEl.textContent = 'NO MATCHING VIDEOS';
        emptySubEl.textContent   = 'Try clearing your search filter or changing the format filter.';
        btnEmptyAdd.style.display = 'none';
      }
      return;
    }

    emptyEl.style.display = 'none';

    const frag = document.createDocumentFragment();
    const obs  = _getThumbObserver();

    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      const card = _buildVideoCard(v, i);
      cardByPath.set(v.path, card);
      frag.appendChild(card);
    }

    gridEl.appendChild(frag);
    if (gridScrollEl) gridScrollEl.scrollTop = 0;

    // Observe cards that don't yet have a thumbnail in memory
    for (const [path, card] of cardByPath.entries()) {
      const cached = thumbMem.get(path);
      if (cached && cached.thumb) {
        _applyThumbToCard(card, cached);
      } else {
        obs.observe(card);
      }
    }
  }

  function _buildVideoCard(v, index) {
    const isFav     = state.favorites.has(_normKey(v.path));
    const isWatched = state.recentMap.has(_normKey(v.path));
    const folderLbl = v.rel_dir ? `${v.folder_name} / ${v.rel_dir}` : v.folder_name;

    const card = document.createElement('div');
    card.className = 'vg-card' + (isFav ? ' is-fav' : '') + (isWatched ? ' is-watched' : '');
    card.dataset.path  = v.path;
    card.dataset.index = String(index);

    card.innerHTML = `
      <div class="vg-card-thumb">
        <div class="vg-thumb-skeleton">
          <svg class="vg-skel-icon" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
            <rect x="2" y="3" width="20" height="14" rx="2"/>
            <polygon points="10,7.5 15,10 10,12.5" fill="currentColor" stroke="none"/>
          </svg>
        </div>
        <div class="vg-thumb-top-left">
          <span class="vg-badge-ext">${_esc(v.ext)}</span>
          ${v.resolution ? `<span class="vg-badge-res">${_esc(v.resolution)}</span>` : ''}
          ${isWatched ? `<span class="vg-badge-watched">WATCHED</span>` : ''}
        </div>
        <button class="vg-fav-btn ${isFav ? 'active' : ''}" title="${isFav ? 'Remove from Favorites' : 'Add to Favorites'}" aria-label="Toggle Favorite">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="${isFav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2">
            <polygon points="12,2 15.09,8.26 22,9.27 17,14.14 18.18,21.02 12,17.77 5.82,21.02 7,14.14 2,9.27 8.91,8.26"/>
          </svg>
        </button>
        <div class="vg-play-hover">
          <div class="vg-play-circle">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
              <polygon points="6,4 20,12 6,20"/>
            </svg>
          </div>
        </div>
        ${v.duration_str ? `<span class="vg-badge-dur">${_esc(v.duration_str)}</span>` : ''}
      </div>
      <div class="vg-card-body">
        <div class="vg-card-title-row">
          <div class="vg-card-title" title="${_esc(v.filename)}">${_esc(v.name)}</div>
          <button class="vg-card-more" title="More actions" aria-label="More actions">⋮</button>
        </div>
        <div class="vg-card-meta">
          <span class="vg-meta-folder" title="${_esc(v.folder)}">${_esc(folderLbl)}</span>
          <span class="vg-meta-dot">·</span>
          <span>${_esc(v.size_str)}</span>
          ${v.mtime ? `<span class="vg-meta-dot">·</span><span>${_esc(_fmtDate(v.mtime))}</span>` : ''}
        </div>
      </div>
    `;

    // Play on card click
    card.addEventListener('click', (e) => {
      if (e.target.closest('.vg-fav-btn') || e.target.closest('.vg-card-more')) return;
      _playSingleVideo(v);
    });

    // Toggle favorite
    card.querySelector('.vg-fav-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      _toggleFavorite(v, card);
    });

    // Context menu via ⋮ button
    card.querySelector('.vg-card-more').addEventListener('click', (e) => {
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      _showCardContextMenu(rect.right - 180, rect.bottom + 4, v, index);
    });

    // Right-click context menu
    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      _showCardContextMenu(e.clientX, e.clientY, v, index);
    });

    return card;
  }

  // ── Playback & Queue Integration ────────────────────────────
  function _toTrackObj(v) {
    const cached = thumbMem.get(v.path);
    return {
      name:             v.name,
      artist:           v.folder_name || '',
      album:            '',
      path:             v.path,
      url:              '',
      ext:              v.ext,
      is_video:         true,
      duration:         v.duration || cached?.duration || 0,
      duration_str:     v.duration_str || cached?.duration_str || '--:--',
      cover_art:        cached?.thumb || null,
      video_thumb:      cached?.thumb || null,
      file_size:        v.size || 0,
      video_resolution: v.resolution || cached?.resolution || null,
    };
  }

  async function _recordWatched(path) {
    state.recentMap.set(_normKey(path), Math.floor(Date.now() / 1000));
    if (_hasPy()) {
      pywebview.api.vg_record_watched(path).catch(() => {});
    }
  }

  async function _playSingleVideo(v) {
    if (!v || !v.path) return;
    _recordWatched(v.path);

    // Hide landing page & close gallery so the video layer takes over cleanly
    if (window.MacanLanding?.isOpen?.()) window.MacanLanding.hide();
    close();

    if (typeof S === 'undefined' || typeof loadTrack !== 'function') return;

    // If already in queue, play it directly without duplicating
    const existingIdx = S.playlist.findIndex(t => _normKey(t.path) === _normKey(v.path));
    if (existingIdx >= 0) {
      loadTrack(existingIdx, true);
      return;
    }

    // Otherwise append cleanly via Python API (preserving existing queue)
    if (_hasPy()) {
      try {
        const updated = await pywebview.api.add_tracks([v.path]);
        if (Array.isArray(updated) && updated.length) {
          S.playlist = updated;
          if (typeof _rebuildTotalDuration === 'function') _rebuildTotalDuration();
          if (typeof renderPlaylist === 'function') renderPlaylist({ preserveScroll: true });
          if (typeof updatePlaylistMeta === 'function') updatePlaylistMeta();
          const newIdx = S.playlist.findIndex(t => _normKey(t.path) === _normKey(v.path));
          loadTrack(newIdx >= 0 ? newIdx : S.playlist.length - 1, true);
          return;
        }
      } catch (e) {
        console.warn('[VideoGallery] add_tracks fallback:', e);
      }
    }

    // Fallback in-memory push
    S.playlist.push(_toTrackObj(v));
    if (typeof renderPlaylist === 'function') renderPlaylist({ preserveScroll: true });
    if (typeof updatePlaylistMeta === 'function') updatePlaylistMeta();
    loadTrack(S.playlist.length - 1, true);
  }

  async function _playVisibleList(startIndex = 0, shuffle = false) {
    if (!state.filtered.length) return;
    let items = state.filtered.slice();
    if (shuffle) {
      for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [items[i], items[j]] = [items[j], items[i]];
      }
      startIndex = 0;
    }
    const target = items[startIndex] || items[0];
    if (target) _recordWatched(target.path);

    if (window.MacanLanding?.isOpen?.()) window.MacanLanding.hide();
    close();

    if (!_hasPy() || typeof S === 'undefined' || typeof loadTrack !== 'function') return;

    try {
      const paths = items.map(v => v.path);
      const updated = await pywebview.api.replace_playlist(paths);
      if (Array.isArray(updated) && updated.length) {
        S.playlist = updated;
        if (typeof _rebuildTotalDuration === 'function') _rebuildTotalDuration();
        if (typeof renderPlaylist === 'function') renderPlaylist({ scrollToIndex: startIndex, instant: true });
        if (typeof updatePlaylistMeta === 'function') updatePlaylistMeta();
        loadTrack(Math.min(startIndex, S.playlist.length - 1), true);
      }
    } catch (e) {
      console.error('[VideoGallery] Play all error:', e);
    }
  }

  async function _addVideoToQueue(v) {
    if (!v || !v.path || !_hasPy() || typeof S === 'undefined') return;
    try {
      const updated = await pywebview.api.add_tracks([v.path]);
      if (Array.isArray(updated)) {
        S.playlist = updated;
        if (typeof _rebuildTotalDuration === 'function') _rebuildTotalDuration();
        if (typeof renderPlaylist === 'function') renderPlaylist({ preserveScroll: true });
        if (typeof updatePlaylistMeta === 'function') updatePlaylistMeta();
        if (typeof setStatus === 'function') setStatus(`ADDED TO QUEUE — ${v.name}`);
      }
    } catch (e) {
      console.warn('[VideoGallery] Add to queue error:', e);
    }
  }

  async function _toggleFavorite(v, cardEl) {
    const key = _normKey(v.path);
    const willBeFav = !state.favorites.has(key);
    if (willBeFav) state.favorites.add(key);
    else state.favorites.delete(key);

    // Optimistic UI update
    if (cardEl) {
      cardEl.classList.toggle('is-fav', willBeFav);
      const btn = cardEl.querySelector('.vg-fav-btn');
      if (btn) {
        btn.classList.toggle('active', willBeFav);
        btn.title = willBeFav ? 'Remove from Favorites' : 'Add to Favorites';
        const poly = btn.querySelector('svg');
        if (poly) poly.setAttribute('fill', willBeFav ? 'currentColor' : 'none');
      }
    }
    _renderSidebar();

    if (_hasPy()) {
      try {
        await pywebview.api.vg_toggle_favorite(v.path);
      } catch (e) {
        console.warn('[VideoGallery] toggle favorite failed:', e);
      }
    }

    // If currently viewing Favorites and we unstarred it, re-render list
    if (state.scope === 'favorites' && !willBeFav) {
      _applyFilterAndRender();
    }
  }

  function _regenerateThumbnail(v) {
    if (!_hasPy() || !v?.path) return;
    // Cycle seek positions so users can escape black intro frames
    const ratios = [0.15, 0.30, 0.50, 0.70, 0.05];
    const prev = seekRatioMap.get(v.path) ?? 0.15;
    const nextIdx = (ratios.indexOf(prev) + 1) % ratios.length;
    const nextRatio = ratios[nextIdx];
    seekRatioMap.set(v.path, nextRatio);

    thumbMem.delete(v.path);
    bgInFlight.add(v.path);
    _updateThumbStatusUI();

    const card = cardByPath.get(v.path);
    if (card) {
      const thumbWrap = card.querySelector('.vg-card-thumb');
      if (thumbWrap) {
        thumbWrap.querySelector('img.vg-thumb-img')?.remove();
        if (!thumbWrap.querySelector('.vg-thumb-skeleton')) {
          const skel = document.createElement('div');
          skel.className = 'vg-thumb-skeleton';
          thumbWrap.prepend(skel);
        }
      }
    }

    pywebview.api.vg_get_thumbnail(v.path, true, nextRatio).catch(() => {
      bgInFlight.delete(v.path);
      _updateThumbStatusUI();
    });
  }

  // ── Card Context Menu ───────────────────────────────────────
  function _closeCardContextMenu() {
    document.getElementById('vg-ctx-menu')?.remove();
  }

  function _showCardContextMenu(x, y, v, index) {
    _closeCardContextMenu();
    const isFav = state.favorites.has(_normKey(v.path));

    const menu = document.createElement('div');
    menu.id = 'vg-ctx-menu';
    menu.className = 'macan-ctx-menu vg-ctx-menu';
    menu.innerHTML = `
      <div class="ctx-item" data-vg-act="play">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><polygon points="5,3 19,12 5,21"/></svg>
        Play Now
      </div>
      <div class="ctx-item" data-vg-act="play-folder">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5,4 15,12 5,20"/><line x1="19" y1="4" x2="19" y2="20"/></svg>
        Play Folder from Here
      </div>
      <div class="ctx-item" data-vg-act="add-queue">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/></svg>
        Add to Queue
      </div>
      <div class="ctx-separator"></div>
      <div class="ctx-item" data-vg-act="favorite">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="${isFav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2"><polygon points="12,2 15.09,8.26 22,9.27 17,14.14 18.18,21.02 12,17.77 5.82,21.02 7,14.14 2,9.27 8.91,8.26"/></svg>
        ${isFav ? 'Remove from Favorites' : 'Add to Favorites'}
      </div>
      <div class="ctx-item" data-vg-act="regen-thumb">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
        Regenerate Thumbnail
      </div>
      <div class="ctx-separator"></div>
      <div class="ctx-item" data-vg-act="reveal">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
        Open File Location
      </div>
      <div class="ctx-item" data-vg-act="convert">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>
        Send to Converter
      </div>
      <div class="ctx-item" data-vg-act="properties">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        Video Properties
      </div>
    `;

    document.body.appendChild(menu);

    const mr   = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(x, window.innerWidth  - mr.width  - 8));
    const top  = Math.max(8, Math.min(y, window.innerHeight - mr.height - 8));
    menu.style.left = `${left}px`;
    menu.style.top  = `${top}px`;

    menu.addEventListener('click', (e) => {
      const item = e.target.closest('[data-vg-act]');
      if (!item) return;
      const act = item.dataset.vgAct;
      _closeCardContextMenu();

      switch (act) {
        case 'play':
          _playSingleVideo(v);
          break;
        case 'play-folder':
          _playVisibleList(index, false);
          break;
        case 'add-queue':
          _addVideoToQueue(v);
          break;
        case 'favorite':
          _toggleFavorite(v, cardByPath.get(v.path));
          break;
        case 'regen-thumb':
          _regenerateThumbnail(v);
          break;
        case 'reveal':
          if (_hasPy()) pywebview.api.vg_reveal_in_explorer(v.path).catch(() => {});
          break;
        case 'convert':
          if (typeof sendToConverter === 'function') {
            close();
            sendToConverter([_toTrackObj(v)], 'video');
          }
          break;
        case 'properties':
          if (typeof showFileProperties === 'function') {
            showFileProperties(_toTrackObj(v));
          }
          break;
      }
    });

    setTimeout(() => {
      document.addEventListener('click', _closeCardContextMenu, { once: true });
    }, 0);
  }

  // ── Add Folder Action ───────────────────────────────────────
  async function handleAddFolder() {
    if (!_hasPy()) return;
    try {
      const res = await pywebview.api.vg_add_folder();
      if (!res || res.cancelled || !res.ok) return;
      state.scope = res.folder;
      await refreshGallery(true);
    } catch (e) {
      console.error('[VideoGallery] Add folder error:', e);
    }
  }

  // ── Open / Close / Toggle ───────────────────────────────────
  function open() {
    state.isOpen = true;
    overlay.classList.add('active');
    overlay.setAttribute('aria-hidden', 'false');
    if (btnOpenToolbar) btnOpenToolbar.classList.add('active');
    _syncViewButtons();

    if (!state.loaded) {
      refreshGallery(true);
    } else {
      // Re-render & observe thumbnails for currently visible cards
      _renderSidebar();
      _applyFilterAndRender();
    }
  }

  function close() {
    if (!state.isOpen) return;
    state.isOpen = false;
    overlay.classList.remove('active');
    overlay.setAttribute('aria-hidden', 'true');
    if (btnOpenToolbar) btnOpenToolbar.classList.remove('active');
    _closeCardContextMenu();
    _resetThumbPipeline(true);
  }

  function toggle() {
    if (state.isOpen) close();
    else open();
  }

  function _syncViewButtons() {
    overlay.querySelectorAll('.vg-view-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.vgView === state.viewMode);
    });
  }

  // ── Wire Events ─────────────────────────────────────────────
  btnOpenToolbar?.addEventListener('click', toggle);
  btnClose?.addEventListener('click', close);
  btnRefresh?.addEventListener('click', () => refreshGallery(true));
  btnAddFolder?.addEventListener('click', handleAddFolder);
  btnEmptyAdd?.addEventListener('click', handleAddFolder);
  btnPlayAll?.addEventListener('click', () => _playVisibleList(0, false));
  btnShufflePlay?.addEventListener('click', () => _playVisibleList(0, true));

  btnClearRecent?.addEventListener('click', async () => {
    state.recentMap.clear();
    if (_hasPy()) await pywebview.api.vg_clear_recent().catch(() => {});
    _renderSidebar();
    _applyFilterAndRender();
  });

  // Collection nav items
  overlay.querySelectorAll('.vg-nav-item[data-vg-scope]').forEach(btn => {
    btn.addEventListener('click', () => _setScope(btn.dataset.vgScope));
  });

  // View mode buttons
  overlay.querySelectorAll('.vg-view-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.viewMode = btn.dataset.vgView;
      _savePref('macan_vg_view', state.viewMode);
      _syncViewButtons();
      gridEl.className = `vg-grid vg-view-${state.viewMode}`;
    });
  });

  // Search (debounced)
  let _searchTimer = null;
  searchInput?.addEventListener('input', () => {
    const val = searchInput.value;
    if (searchClear) searchClear.style.display = val ? '' : 'none';
    clearTimeout(_searchTimer);
    _searchTimer = setTimeout(() => {
      state.search = val;
      _applyFilterAndRender();
    }, 120);
  });

  searchClear?.addEventListener('click', () => {
    searchInput.value = '';
    searchClear.style.display = 'none';
    state.search = '';
    _applyFilterAndRender();
    searchInput.focus();
  });

  // Format filter & Sort
  filterExtEl?.addEventListener('change', () => {
    state.extFilter = filterExtEl.value;
    _applyFilterAndRender();
  });

  sortSelect?.addEventListener('change', () => {
    state.sortBy = sortSelect.value;
    _applyFilterAndRender();
  });

  // Include Subfolders toggle
  recursiveToggle?.addEventListener('change', async () => {
    state.recursive = !!recursiveToggle.checked;
    if (_hasPy()) {
      await pywebview.api.vg_set_recursive(state.recursive).catch(() => {});
    }
    await refreshGallery(true);
  });

  // Backdrop click to close
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });

  // Escape key handling
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.isOpen) {
      if (document.getElementById('vg-ctx-menu')) {
        _closeCardContextMenu();
      } else {
        close();
      }
      e.stopPropagation();
    }
  });

  // Expose public API
  window.VideoGallery = {
    open,
    close,
    toggle,
    refresh: () => refreshGallery(true),
    isOpen:  () => state.isOpen,
  };
})();
