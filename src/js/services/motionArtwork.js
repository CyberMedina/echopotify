/* ==========================================================================
   SERVICE: Apple Music Motion Artwork (Direct H.264 MP4 via Cloudflare Worker)
   - Zero external libraries (native HTML5 <video>)
   - 7-day localStorage + in-memory cache per normalized (artist::album)
   - Automatically serves 3:4 tall video in Mobile Portrait & 1:1 in Landscape
   - Automatic pause on song pause, overlay close, or tab hidden (0 GPU waste)
   ========================================================================== */
'use strict';

const MotionArtwork = (() => {
  const WORKER_URL = 'https://spotiecho-artwork.medinajhonatan02.workers.dev';
  const STORAGE_KEY = 'sp_motion_artwork_cache_v1';
  const HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;   // 7 days
  const MISS_TTL_MS = 12 * 60 * 60 * 1000;      // 12 hours
  const MAX_CACHE_ENTRIES = 120;

  let cacheMap = loadCache();
  const inFlight = new Map();

  let npRequestSeq = 0;
  let npCurrentKey = '';
  let npCurrentData = null;

  let albumRequestSeq = 0;
  let albumCurrentKey = '';
  let albumCurrentData = null;

  function normalize(str) {
    return String(str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\([^)]*(deluxe|edition|remaster|expanded|anniversary|version|bonus|explicit)[^)]*\)/gi, '')
      .replace(/\[[^\]]*(deluxe|edition|remaster|expanded|anniversary|version|bonus|explicit)[^\]]*\]/gi, '')
      .replace(/[^a-z0-9 ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function primaryArtist(artistStr) {
    return String(artistStr || '').split(',')[0].trim();
  }

  function makeKey(artist, album) {
    const a = normalize(primaryArtist(artist));
    const b = normalize(album);
    if (!b) return '';
    return `${a}::${b}`;
  }

  function loadCache() {
    try {
      const raw = (typeof safeStorage !== 'undefined') ? safeStorage.getItem(STORAGE_KEY) : null;
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function saveCache() {
    try {
      const keys = Object.keys(cacheMap);
      if (keys.length > MAX_CACHE_ENTRIES) {
        keys.sort((a, b) => (cacheMap[a].ts || 0) - (cacheMap[b].ts || 0));
        const toDelete = keys.length - MAX_CACHE_ENTRIES;
        for (let i = 0; i < toDelete; i++) {
          delete cacheMap[keys[i]];
        }
      }
      if (typeof safeStorage !== 'undefined') {
        safeStorage.setItem(STORAGE_KEY, JSON.stringify(cacheMap));
      }
    } catch (_) {}
  }

  function getCached(key) {
    if (!key || !cacheMap[key]) return null;
    const entry = cacheMap[key];
    const ttl = entry.hasMotion ? HIT_TTL_MS : MISS_TTL_MS;
    if (Date.now() - (entry.ts || 0) > ttl) {
      delete cacheMap[key];
      return null;
    }
    return entry;
  }

  async function fetchMotionData(artist, album) {
    const key = makeKey(artist, album);
    if (!key) return null;

    const cached = getCached(key);
    if (cached) return cached;

    if (inFlight.has(key)) return inFlight.get(key);

    const promise = (async () => {
      try {
        const cleanArt = primaryArtist(artist);
        const url = `${WORKER_URL}/?artist=${encodeURIComponent(cleanArt)}&album=${encodeURIComponent(album)}`;
        const res = await fetch(url);
        if (!res.ok) return null;
        const json = await res.json();
        const entry = {
          ts: Date.now(),
          hasMotion: Boolean(json && json.hasMotion && (json.tallUrl || json.squareUrl)),
          tallUrl: (json && json.tallUrl) || null,
          squareUrl: (json && json.squareUrl) || null
        };
        cacheMap[key] = entry;
        saveCache();
        return entry;
      } catch (err) {
        return null;
      } finally {
        inFlight.delete(key);
      }
    })();

    inFlight.set(key, promise);
    return promise;
  }

  function isEnabled() {
    return typeof state !== 'undefined' && state.motionArtworkEnabled !== false;
  }

  function pickVariantUrl(data, preferTall) {
    if (!data || !data.hasMotion) return null;
    return preferTall ? (data.tallUrl || data.squareUrl) : (data.squareUrl || data.tallUrl);
  }

  function bindVideoSource(videoEl, mp4Url, shouldPlayFn) {
    if (!videoEl) return;
    if (!mp4Url) {
      clearVideo(videoEl);
      return;
    }

    const wantPlay = typeof shouldPlayFn === 'function' ? Boolean(shouldPlayFn()) : Boolean(shouldPlayFn);

    if (videoEl.dataset.activeSrc === mp4Url) {
      if (videoEl.readyState >= 2) {
        videoEl.classList.add('is-ready');
      }
      if (wantPlay) {
        videoEl.play().catch(() => {});
      } else {
        videoEl.pause();
      }
      return;
    }

    videoEl.classList.remove('is-ready');
    videoEl.dataset.activeSrc = mp4Url;
    videoEl.muted = true;
    videoEl.defaultMuted = true;
    videoEl.loop = true;
    videoEl.playsInline = true;
    videoEl.setAttribute('muted', '');
    videoEl.setAttribute('playsinline', '');
    videoEl.src = mp4Url;

    const onReady = () => {
      if (videoEl.dataset.activeSrc !== mp4Url) return;
      videoEl.classList.add('is-ready');
      const playNow = typeof shouldPlayFn === 'function' ? Boolean(shouldPlayFn()) : Boolean(shouldPlayFn);
      if (playNow) {
        videoEl.play().catch(() => {});
      } else {
        videoEl.pause();
      }
    };

    videoEl.onloadeddata = onReady;
    videoEl.oncanplay = onReady;
    videoEl.onerror = () => {
      if (videoEl.dataset.activeSrc === mp4Url) {
        clearVideo(videoEl);
      }
    };
    videoEl.load();
  }

  function clearVideo(videoEl) {
    if (!videoEl) return;
    videoEl.classList.remove('is-ready');
    videoEl.onloadeddata = null;
    videoEl.oncanplay = null;
    videoEl.onerror = null;
    try { videoEl.pause(); } catch (_) {}
    if (videoEl.dataset.activeSrc) {
      delete videoEl.dataset.activeSrc;
      videoEl.removeAttribute('src');
      try { videoEl.load(); } catch (_) {}
    }
  }

  function shouldNowPlayingPlay() {
    if (!isEnabled()) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof state === 'undefined' || !state.isNowPlayingOpen || !state.isPlaying) return false;
    const isMobilePortrait = (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait());
    if (isMobilePortrait && state.nowPlayingMode !== 'centered') return false;
    return true;
  }

  function syncNowPlayingPlayback() {
    const videoEl = document.getElementById('npCoverVideo');
    if (!videoEl) return;

    if (!isEnabled()) {
      clearVideo(videoEl);
      return;
    }

    if (npCurrentData && npCurrentData.hasMotion) {
      const preferTall = (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait());
      const url = pickVariantUrl(npCurrentData, preferTall);
      bindVideoSource(videoEl, url, shouldNowPlayingPlay);
    } else if (videoEl.dataset.activeSrc) {
      clearVideo(videoEl);
    }
  }

  async function syncNowPlaying(artist, album) {
    const videoEl = document.getElementById('npCoverVideo');
    if (!videoEl) return;

    if (!isEnabled() || !album) {
      npCurrentKey = '';
      npCurrentData = null;
      clearVideo(videoEl);
      return;
    }

    const key = makeKey(artist, album);
    if (!key) {
      npCurrentKey = '';
      npCurrentData = null;
      clearVideo(videoEl);
      return;
    }

    if (key === npCurrentKey && npCurrentData) {
      syncNowPlayingPlayback();
      return;
    }

    npCurrentKey = key;
    npCurrentData = null;
    clearVideo(videoEl);

    const seq = ++npRequestSeq;
    const data = await fetchMotionData(artist, album);
    if (seq !== npRequestSeq || key !== npCurrentKey || !isEnabled()) return;

    npCurrentData = data;
    syncNowPlayingPlayback();
  }

  function shouldAlbumHeroPlay() {
    if (!isEnabled()) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof state === 'undefined' || state.activeScreen !== 'album' || state.isNowPlayingOpen) return false;
    return true;
  }

  function syncAlbumPlayback() {
    const videoEl = document.getElementById('albumHeroVideo');
    if (!videoEl) return;

    if (!isEnabled() || typeof state === 'undefined' || state.activeScreen !== 'album') {
      clearVideo(videoEl);
      return;
    }

    if (albumCurrentData && albumCurrentData.hasMotion) {
      const preferTall = (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait());
      const url = pickVariantUrl(albumCurrentData, preferTall);
      bindVideoSource(videoEl, url, shouldAlbumHeroPlay);
    } else {
      clearVideo(videoEl);
    }
  }

  async function syncAlbumDetail(entity) {
    const videoEl = document.getElementById('albumHeroVideo');
    if (!videoEl) return;

    // Skip playlists, liked songs, artists & mixes; allow albums, singles & compilations
    const nonAlbumTypes = new Set(['playlist', 'liked', 'artist', 'mix']);
    if (!isEnabled() || !entity || !entity.title || nonAlbumTypes.has(entity.type) || entity.id === 'liked_songs') {
      albumCurrentKey = '';
      albumCurrentData = null;
      clearVideo(videoEl);
      return;
    }

    const artist = entity.artist || (Array.isArray(entity.artists) && entity.artists[0] ? entity.artists[0].name : '');
    const key = makeKey(artist, entity.title);
    if (!key) {
      albumCurrentKey = '';
      albumCurrentData = null;
      clearVideo(videoEl);
      return;
    }

    if (key === albumCurrentKey && albumCurrentData) {
      syncAlbumPlayback();
      return;
    }

    albumCurrentKey = key;
    albumCurrentData = null;
    clearVideo(videoEl);

    const seq = ++albumRequestSeq;
    const data = await fetchMotionData(artist, entity.title);
    if (seq !== albumRequestSeq || key !== albumCurrentKey || !isEnabled()) return;

    albumCurrentData = data;
    syncAlbumPlayback();
  }

  function pauseAll() {
    const npVid = document.getElementById('npCoverVideo');
    const albVid = document.getElementById('albumHeroVideo');
    if (npVid) try { npVid.pause(); } catch (_) {}
    if (albVid) try { albVid.pause(); } catch (_) {}
  }

  function refreshAll() {
    if (!isEnabled()) {
      clearVideo(document.getElementById('npCoverVideo'));
      clearVideo(document.getElementById('albumHeroVideo'));
      return;
    }
    if (typeof state !== 'undefined' && state.playingAlbumTitle) {
      syncNowPlaying(state.playingArtist || '', state.playingAlbumTitle);
    }
    if (typeof state !== 'undefined' && state.activeScreen === 'album' && typeof liveCatalog !== 'undefined') {
      const entity = liveCatalog.entities[state.selectedEntityId];
      if (entity) syncAlbumDetail(entity);
    }
  }

  // React to Portrait <-> Landscape orientation changes (swap 3:4 tall <-> 1:1 square)
  if (typeof Viewport !== 'undefined' && typeof Viewport.onChange === 'function') {
    Viewport.onChange(() => {
      syncNowPlayingPlayback();
      syncAlbumPlayback();
    });
  }

  // Pause videos when tab/app goes to background to save battery
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      pauseAll();
    } else {
      syncNowPlayingPlayback();
      syncAlbumPlayback();
    }
  });

  return {
    syncNowPlaying,
    syncNowPlayingPlayback,
    syncAlbumDetail,
    syncAlbumPlayback,
    pauseAll,
    refreshAll
  };
})();
