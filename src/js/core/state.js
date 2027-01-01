/* ==========================================================================
   CORE: Application State, SafeStorage, SVG Covers & Image Cache Engine
   ========================================================================== */
'use strict';

// --------------------------------------------------------------------------
// 1. SPOTIFY CREDENTIALS & AUTO-REFRESHING OAUTH2 PKCE ENGINE
// --------------------------------------------------------------------------
// Tokens are NOT stored in the source/APK. On the Echo Show they come from the
// native SharedPreferences (provisioned once via ADB); in a desktop browser the
// user can paste them in the profile modal.
const bridge = window.AndroidBridge || null;
const DEFAULT_CLIENT_ID = 'a5170a7428304034b906e71c4995e2a4';

function hasMobileNativeAudioEngine() {
  try {
    return Boolean(
      typeof window !== 'undefined' &&
      window.SpotiEchoNative &&
      typeof window.SpotiEchoNative.startAudioEngine === 'function' &&
      typeof window.SpotiEchoNative.getAudioEngineDeviceName === 'function' &&
      String(window.SpotiEchoNative.getAudioEngineDeviceName() || '').trim().length > 0
    );
  } catch (_) {
    return false;
  }
}

function getNativeAudioClockJson() {
  try {
    if (bridge && typeof bridge.getPlaybackClockJson === 'function') {
      return bridge.getPlaybackClockJson();
    }
    if (
      hasMobileNativeAudioEngine() &&
      window.SpotiEchoNative &&
      typeof window.SpotiEchoNative.getPlaybackClockJson === 'function'
    ) {
      return window.SpotiEchoNative.getPlaybackClockJson();
    }
  } catch (_) { }
  return null;
}

function hasActiveHardwareClock() {
  if (bridge && typeof bridge.getPlaybackClockJson === 'function') return true;
  if (hasMobileNativeAudioEngine()) {
    return !spotifyAuth.activeDeviceId ||
      !spotifyAuth.engineDeviceId ||
      spotifyAuth.activeDeviceId === spotifyAuth.engineDeviceId;
  }
  return false;
}

function notifyNativeTrackLoading(trackId = '') {
  try {
    const cid = String(trackId || '').replace(/^spotify:track:/, '').trim();
    if (cid) {
      window.__awaitingNativeTrackId = cid;
      window.__awaitingNativeTrackSince = Date.now();
    }
    if (bridge && typeof bridge.notifyTrackLoading === 'function') {
      bridge.notifyTrackLoading(trackId);
    } else if (hasMobileNativeAudioEngine() && typeof window.SpotiEchoNative.notifyTrackLoading === 'function') {
      window.SpotiEchoNative.notifyTrackLoading(trackId);
    }
  } catch (_) { }
}

function notifyNativeTrackSeeked(posMs = 0) {
  try {
    const safeMs = Math.max(0, Math.round(Number(posMs) || 0));
    if (bridge && typeof bridge.notifyTrackSeeked === 'function') {
      bridge.notifyTrackSeeked(safeMs);
    } else if (hasMobileNativeAudioEngine() && typeof window.SpotiEchoNative.notifyTrackSeeked === 'function') {
      window.SpotiEchoNative.notifyTrackSeeked(safeMs);
    }
  } catch (_) { }
}

function isLocalNativeEngineDirectReady() {
  try {
    if (!hasMobileNativeAudioEngine()) return false;
    if (!window.SpotiEchoNative || typeof window.SpotiEchoNative.isAudioEngineReady !== 'function') return false;
    if (!window.SpotiEchoNative.isAudioEngineReady()) return false;
    if (spotifyAuth.activeDeviceId) {
      if (spotifyAuth.engineDeviceId) {
        if (spotifyAuth.activeDeviceId !== spotifyAuth.engineDeviceId) return false;
      } else if (
        spotifyAuth.activeDeviceName &&
        spotifyAuth.engineDeviceName &&
        spotifyAuth.activeDeviceName.toLowerCase() !== spotifyAuth.engineDeviceName.toLowerCase()
      ) {
        return false;
      }
    }
    return true;
  } catch (_) {
    return false;
  }
}

function sendNativeEngineCommand(cmdLine) {
  try {
    if (!isLocalNativeEngineDirectReady()) return false;
    if (typeof window.SpotiEchoNative.sendAudioEngineCommand !== 'function') return false;
    const cmdStr = String(cmdLine || '');
    if (/^(LOAD_|PLAY$|NEXT$|PREV$)/.test(cmdStr)) {
      window.__ttfaIpcAtMs = performance.now();
    }
    return Boolean(window.SpotiEchoNative.sendAudioEngineCommand(cmdStr));
  } catch (_) {
    return false;
  }
}

async function waitForLocalNativeEngineReady(maxWaitMs = 7000, isCancelledFn = null) {
  try {
    if (isLocalNativeEngineDirectReady()) return true;
    if (!hasMobileNativeAudioEngine()) return false;
    if (
      spotifyAuth.activeDeviceId &&
      spotifyAuth.engineDeviceId &&
      spotifyAuth.activeDeviceId !== spotifyAuth.engineDeviceId
    ) {
      return false;
    }
    const deadline = Date.now() + Math.max(500, Number(maxWaitMs) || 7000);
    while (Date.now() < deadline) {
      if (typeof isCancelledFn === 'function' && isCancelledFn()) return false;
      if (isLocalNativeEngineDirectReady()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return isLocalNativeEngineDirectReady();
  } catch (_) {
    return false;
  }
}

// Safe storage polyfill for environments that restrict or disable localStorage (e.g. Alexa WebView, iframes)
const memStore = {};
const safeStorage = {
  getItem(k) {
    try {
      return (typeof window !== 'undefined' && window.localStorage) ? window.localStorage.getItem(k) : (memStore[k] || null);
    } catch (e) {
      return memStore[k] || null;
    }
  },
  setItem(k, v) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) window.localStorage.setItem(k, v);
    } catch (e) {
      memStore[k] = String(v);
    }
  },
  removeItem(k) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) window.localStorage.removeItem(k);
    } catch (e) {
      delete memStore[k];
    }
  }
};

// --------------------------------------------------------------------------
// NATIVE-AWARE NETWORK POLICY (Android ConnectivityManager + Web Fallback)
// Distinguishes Wi-Fi (unmetered) vs Cellular/Hotspot (metered) vs Offline
// --------------------------------------------------------------------------
const NetworkPolicy = (() => {
  const listeners = new Set();
  let nativeOverride = null;

  function readNativeNetwork() {
    try {
      if (typeof window !== 'undefined' && window.SpotiEchoNative && typeof window.SpotiEchoNative.getNetworkState === 'function') {
        const raw = window.SpotiEchoNative.getNetworkState();
        if (raw && typeof raw === 'string') {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            const downstreamKbps = Number(parsed.downstreamKbps) || 0;
            const isSlow = Boolean(downstreamKbps > 0 && downstreamKbps < 2500);
            return {
              type: String(parsed.type || 'unknown').toLowerCase(),
              isMetered: Boolean(parsed.isMetered),
              online: parsed.type !== 'none' && parsed.online !== false,
              saveData: Boolean(parsed.saveData),
              downstreamKbps,
              isSlow,
              source: 'native'
            };
          }
        }
      }
    } catch (_) { }
    return null;
  }

  function readBrowserNetwork() {
    const online = (typeof navigator === 'undefined') ? true : (navigator.onLine !== false);
    const conn = (typeof navigator !== 'undefined')
      ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection || null)
      : null;
    const rawType = conn && conn.type ? String(conn.type).toLowerCase() : '';
    const effType = conn && conn.effectiveType ? String(conn.effectiveType).toLowerCase() : '';
    const saveData = Boolean(conn && conn.saveData === true);
    const isCellular = rawType === 'cellular' || /^(slow-)?2g$|^3g$/i.test(effType);
    const isWifi = rawType === 'wifi' || rawType === 'ethernet';
    const type = !online ? 'none' : (isCellular ? 'cellular' : (isWifi ? 'wifi' : 'unknown'));
    const isMetered = Boolean(saveData || isCellular);
    const downstreamKbps = (conn && typeof conn.downlink === 'number' && conn.downlink > 0)
      ? Math.round(conn.downlink * 1000)
      : 0;
    const rttMs = (conn && typeof conn.rtt === 'number' && conn.rtt > 0) ? conn.rtt : 0;
    const isSlow = Boolean(
      /^(slow-)?2g$|^3g$/i.test(effType) ||
      (downstreamKbps > 0 && downstreamKbps < 2500) ||
      rttMs > 350
    );
    return {
      type,
      isMetered,
      online,
      saveData,
      downstreamKbps,
      isSlow,
      source: 'web'
    };
  }

  function computeInfo() {
    return nativeOverride || readNativeNetwork() || readBrowserNetwork();
  }

  let current = computeInfo();

  function notifyIfChanged(next, force = false) {
    const prev = current;
    const changed = force ||
      prev.type !== next.type ||
      prev.isMetered !== next.isMetered ||
      prev.online !== next.online ||
      prev.saveData !== next.saveData ||
      Boolean(prev.isSlow) !== Boolean(next.isSlow);
    current = next;
    if (!changed) return false;
    listeners.forEach(fn => {
      try { fn(current, prev); } catch (_) { }
    });
    return true;
  }

  function applyNativeUpdate(info) {
    if (!info || typeof info !== 'object') return;
    const downstreamKbps = Number(info.downstreamKbps) || 0;
    nativeOverride = {
      type: String(info.type || 'unknown').toLowerCase(),
      isMetered: Boolean(info.isMetered),
      online: info.type !== 'none' && info.online !== false,
      saveData: Boolean(info.saveData),
      downstreamKbps,
      isSlow: Boolean(downstreamKbps > 0 && downstreamKbps < 2500),
      source: 'native'
    };
    notifyIfChanged(nativeOverride);
  }

  if (typeof window !== 'undefined') {
    window.onNativeNetworkChange = (info) => {
      try {
        const obj = (typeof info === 'string') ? JSON.parse(info) : info;
        applyNativeUpdate(obj);
      } catch (_) { }
    };
    window.addEventListener('online', () => {
      if (nativeOverride) {
        const fresh = readNativeNetwork();
        if (fresh) { nativeOverride = fresh; notifyIfChanged(fresh); return; }
      }
      notifyIfChanged(computeInfo());
    });
    window.addEventListener('offline', () => {
      notifyIfChanged({ ...current, type: 'none', online: false });
    });
    const conn = (typeof navigator !== 'undefined')
      ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection || null)
      : null;
    if (conn && typeof conn.addEventListener === 'function') {
      conn.addEventListener('change', () => {
        if (!nativeOverride) notifyIfChanged(computeInfo());
      });
    }
  }

  return {
    getInfo() { return current; },
    refresh() {
      const freshNative = readNativeNetwork();
      if (freshNative) nativeOverride = freshNative;
      notifyIfChanged(computeInfo());
      return current;
    },
    isMetered() { return Boolean(current.isMetered || current.saveData); },
    isSaveData() { return Boolean(current.saveData); },
    isSlow() { return Boolean(current.isSlow); },
    isOffline() { return !current.online || current.type === 'none'; },
    isWifi() { return current.online && !current.isMetered && (current.type === 'wifi' || current.type === 'ethernet' || current.type === 'unknown'); },
    subscribe(fn) {
      if (typeof fn !== 'function') return () => { };
      listeners.add(fn);
      return () => listeners.delete(fn);
    }
  };
})();
if (typeof window !== 'undefined') {
  window.NetworkPolicy = NetworkPolicy;
}

function loadSavedMotionArtworkMode() {
  const savedMode = safeStorage.getItem('sp_motion_artwork_mode');
  if (savedMode === 'auto' || savedMode === 'wifi' || savedMode === 'off') return savedMode;
  // Migrate legacy boolean preference ('false' -> 'off', default -> 'auto')
  const legacy = safeStorage.getItem('sp_motion_artwork');
  if (legacy === 'false') return 'off';
  return 'auto';
}

const hwPlatform = (bridge && typeof bridge.getHardwarePlatform === 'function')
  ? String(bridge.getHardwarePlatform() || '').toLowerCase()
  : '';
const isDetectedLowHwTier = Boolean(
  bridge && (
    !hwPlatform ||
    /mt8163|mt8167|mt8127|mt6580|mt6735|mt6737/i.test(hwPlatform)
  )
);
const savedLitePerfPref = safeStorage.getItem('sp_lite_perf_mode');
let isLowHwTier = savedLitePerfPref === null ? isDetectedLowHwTier : (savedLitePerfPref === 'true');
if (isLowHwTier && typeof document !== 'undefined' && document.body) {
  document.body.classList.add('hw-tier-low');
}

const spotifyAuth = {
  clientId: (bridge && bridge.getClientId) ? bridge.getClientId() : (safeStorage.getItem('sp_client_id') || DEFAULT_CLIENT_ID),
  accessToken: safeStorage.getItem('sp_access_token') || '',
  refreshToken: (bridge && bridge.getRefreshToken) ? bridge.getRefreshToken() : (safeStorage.getItem('sp_refresh_token') || ''),
  engineDeviceName: bridge
    ? bridge.getEngineDeviceName()
    : (hasMobileNativeAudioEngine() ? String(window.SpotiEchoNative.getAudioEngineDeviceName() || '').trim() : null),
  engineDeviceId: null,
  activeDeviceId: null,
  activeDeviceName: null,
  activeDeviceType: null,
  availableDevices: [],
  lastTrackId: null,
  isLiked: false,
  shuffleState: false,
  repeatState: 'off'
};

if (spotifyAuth.clientId) safeStorage.setItem('sp_client_id', spotifyAuth.clientId);

// Live Spotify Data Containers (Zero Mocks — 100% Real Spotify API)
const liveCatalog = {
  entities: {},
  playlists: [],
  albums: [],
  artists: [],
  likedTracks: [],
  likedTrackIds: new Set(),
  likedTotal: 0,
  recentSearches: [],
  libraryFilter: 'all',
  sortAlphabetical: false
};

const state = {
  layoutMode: 'echo-landscape',
  activeScreen: 'home',
  navStack: [{ screen: 'home' }],
  selectedEntityId: null,
  selectedArtistId: null,
  artistShowingAllTracks: false,
  isNowPlayingOpen: false,
  isSwipingNowPlaying: false,
  playingTrackId: null,
  playingTrackUri: null,
  playingAlbumId: null,
  playingTrackTitle: '',
  playingArtist: '',
  playingArtists: [],
  playingArtistId: null,
  playingAlbumTitle: '',
  playingCover: '',
  userSelectedDeviceId: null,
  isPlaying: false,
  isBuffering: false,
  bufferingStartedAt: 0,
  playbackState: 'idle',
  playbackStateReason: '',
  isCachedPlaceholderTrack: false,
  durationSec: 0,
  currentTimeSec: 0,
  activeLineIndex: -1,
  activeLyrics: [],
  hasValidLyrics: false,
  lyricsLoading: false,
  loadedLyricsKey: '',
  lyricsTranslationEnabled: safeStorage.getItem('sp_lyrics_translate_enabled') === '1',
  lyricsTranslationLoading: false,
  lyricsTranslationAvailable: false,
  lyricsTranslationKey: '',
  appLanguage: safeStorage.getItem('sp_app_lang') || 'es-MX',
  lyricsTranslationTargetLang: (safeStorage.getItem('sp_app_lang') || 'es-MX').split('-')[0].toLowerCase() || 'es',
  lyricsManualScrolling: false,
  lyricsScrollOffset: 0,
  lyricsLastDragEndAt: 0,
  playingTrackHasRealDuration: false,
  userPrefersLyrics: true,
  userForcedCentered: false,
  nowPlayingMode: 'lyrics',
  queueExpanded: false,
  hasCustomReorderedQueue: false,
  isDraggingQueueRow: false,
  shuffleToggleLockUntil: 0,
  repeatToggleLockUntil: 0,
  isLocalContextQueue: false,
  hasPollutedCloudQueue: false,
  activeContextType: '',
  activeContextId: '',
  activeContextUri: '',
  activeContextName: '',
  playbackHistory: [],
  lastSeekToZeroAt: 0,
  singleTrackPlayback: false,
  isAutoplayQueue: false,
  autoplayLoading: false,
  autoplaySeedTrackId: null,
  autoplayHistoryIds: [],
  autoplaySessionTracks: [],
  autoplaySessionIndex: -1,
  contextUpcomingTracks: [],
  liveQueueTracks: [],
  sdkNextTracks: [],
  discoveryTracks: [],
  startupPlaybackChecked: false,
  wordByWordLyrics: safeStorage.getItem('sp_lyrics_word_by_word') !== 'false',
  lyricFxEnabled: safeStorage.getItem('sp_lyrics_fx_enabled') !== 'false',
  motionArtworkMode: loadSavedMotionArtworkMode(),
  motionArtworkEnabled: loadSavedMotionArtworkMode() !== 'off',
  spotifyCanvasEnabled: safeStorage.getItem('sp_spotify_canvas') !== 'false',
  lyricFxEnabled: safeStorage.getItem('sp_lyric_fx') !== 'false',
  devModeEnabled: safeStorage.getItem('sp_dev_mode') === 'true',
  litePerfMode: isLowHwTier
};

// Official Spotify Liked Songs Vector Heart Cover (Purple/Blue Radiant Gradient + White Heart)
const LIKED_SONGS_COVER = "data:image/svg+xml;utf8," + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
    <defs>
      <linearGradient id="likedGrad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#450af5" />
        <stop offset="55%" stop-color="#644bf3" />
        <stop offset="100%" stop-color="#8e8ee5" />
      </linearGradient>
    </defs>
    <rect width="512" height="512" rx="44" fill="url(#likedGrad)" />
    <g transform="translate(166, 172) scale(7.5)">
      <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" fill="#ffffff" />
    </g>
  </svg>`
);

// Official Spotify Default Music Note Vector Cover (Charcoal Gradient + Spotify Note Icon)
const DEFAULT_SPOTIFY_COVER = "data:image/svg+xml;utf8," + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="512" height="512">
    <defs>
      <linearGradient id="spDefaultGrad" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#2a2a2a" />
        <stop offset="100%" stop-color="#181818" />
      </linearGradient>
    </defs>
    <rect width="64" height="64" fill="url(#spDefaultGrad)" />
    <g transform="translate(16, 16) scale(1.3333)">
      <path d="M6 3h15v15.167a3.5 3.5 0 1 1-3.5-3.5H19V5H8v13.167a3.5 3.5 0 1 1-3.5-3.5H6V3zm0 13.667H4.5a1.5 1.5 0 1 0 1.5 1.5v-1.5zm13 0h-1.5a1.5 1.5 0 1 0 1.5 1.5v-1.5z" fill="#888888" />
    </g>
  </svg>`
);
const DEFAULT_PLAYLIST_COVER = DEFAULT_SPOTIFY_COVER;
const DEFAULT_ALBUM_COVER = DEFAULT_SPOTIFY_COVER;

// Normaliza identificadores de tracks eliminando prefijos de URI de Spotify
function cleanTrackId(id) {
  if (!id) return '';
  return String(id).replace(/^spotify:track:/, '').trim();
}

// Convierte cualquier URL de portada de Spotify (64x64 o 300x300) a su versión canónica HD 640x640
function ensureHighResSpotifyCover(url) {
  if (!url || typeof url !== 'string') return '';
  return url.replace(/ab67616d0000(4851|1e02)/g, 'ab67616d0000b273');
}

// Resolution-optimized image picker for Spotify Echo Show 8
// - 'small': 64x64px (thumbnails / list rows / queue / artist tracks / search chips)
// - 'medium': 300x300px (Home grid 5-col, Library 6-col, Artist albums — fast & crisp)
// - 'large': 640x640px (Now Playing full-screen / Album & Artist hero only)
function getSpotifyImage(images, size = 'medium') {
  if (!images || !Array.isArray(images) || images.length === 0) return '';
  if (size === 'small') {
    const smallCandidate = images.find(img => img && ((img.width && img.width <= 120) || img.size === 'SMALL')) || images[images.length - 1] || images[0];
    return (smallCandidate && smallCandidate.url) ? smallCandidate.url : '';
  }
  if (size === 'medium') {
    const medCandidate = images.find(img => img && ((img.width && img.width >= 160 && img.width <= 360) || img.size === 'UNKNOWN')) || images[1] || images[0];
    return (medCandidate && medCandidate.url) ? medCandidate.url : '';
  }
  // 'large': el Web Playback SDK ordena images distinto a la API REST (en el SDK images[0] suele ser 64x64 o 300x300 y images[2] es 640x640 LARGE)
  let bestLarge = images.find(img => img && ((img.width && img.width >= 500) || img.size === 'LARGE'));
  if (!bestLarge) {
    bestLarge = images.reduce((best, cur) => {
      if (!cur || !cur.url) return best;
      if (!best) return cur;
      return ((cur.width || 0) > (best.width || 0)) ? cur : best;
    }, null) || images[0];
  }
  const rawUrl = (bestLarge && bestLarge.url) ? bestLarge.url : '';
  return ensureHighResSpotifyCover(rawUrl);
}

// ==========================================================================
// ZERO-PRINT GPU IMAGE DECODER & BACKGROUND PRE-WARMER ENGINE
// Prevents progressive top-to-bottom JPEG scanline "printing" on all screens
// ==========================================================================
const decodedImageUrls = new Set();
const inFlightDecodes = new Map();

function decodeImageInBackground(url) {
  if (!url || typeof url !== 'string' || url.startsWith('data:')) {
    return Promise.resolve(true);
  }
  if (decodedImageUrls.has(url)) {
    return Promise.resolve(true);
  }
  if (inFlightDecodes.has(url)) {
    return inFlightDecodes.get(url);
  }
  const p = new Promise(resolve => {
    const img = new Image();
    if (!url.startsWith('data:')) {
      img.crossOrigin = 'anonymous';
    }
    img.decoding = 'async';
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      inFlightDecodes.delete(url);
      if (ok) decodedImageUrls.add(url);
      resolve(ok);
    };
    img.onload = () => {
      if (typeof img.decode === 'function') {
        img.decode().then(() => done(true)).catch(() => done(true));
      } else {
        done(true);
      }
    };
    img.onerror = () => done(false);
    img.src = url;
    if (img.complete && img.naturalWidth > 0) {
      done(true);
    } else if (typeof img.decode === 'function') {
      img.decode().then(() => done(true)).catch(() => { });
    }
  });
  inFlightDecodes.set(url, p);
  return p;
}

function renderOptImg(src, alt = '', className = '', extraAttrs = '') {
  const safeSrc = src || DEFAULT_ALBUM_COVER;
  const safeAlt = String(alt || '').replace(/"/g, '&quot;');
  const isAlreadyDecoded = safeSrc.startsWith('data:') || decodedImageUrls.has(safeSrc);
  const stateCls = isAlreadyDecoded ? 'img-cached' : '';
  const corsAttr = safeSrc.startsWith('data:') ? '' : 'crossorigin="anonymous"';
  return `<img src="${safeSrc}" alt="${safeAlt}" class="${className} ${stateCls}" ${corsAttr} data-opt-img="1" decoding="async" ${extraAttrs} />`;
}

function hydrateImages(container = document) {
  if (!container || !container.querySelectorAll) return;
  const imgs = container.querySelectorAll('img[data-opt-img]:not(.img-ready):not(.img-cached)');
  imgs.forEach(img => {
    const src = img.getAttribute('src') || '';
    if (!src || src.startsWith('data:') || decodedImageUrls.has(src) || (img.complete && img.naturalWidth > 0)) {
      if (src && !src.startsWith('data:')) decodedImageUrls.add(src);
      img.classList.add('img-cached');
      return;
    }
    let revealed = false;
    const reveal = () => {
      if (revealed) return;
      revealed = true;
      if (img.src) decodedImageUrls.add(img.src);
      img.classList.add('img-ready');
    };
    if (typeof img.decode === 'function') {
      img.decode().then(reveal).catch(() => {
        if (img.complete && img.naturalWidth > 0) reveal();
      });
    }
    img.addEventListener('load', () => {
      if (typeof img.decode === 'function') {
        img.decode().then(reveal).catch(reveal);
      } else {
        reveal();
      }
    }, { once: true });
    img.addEventListener('error', () => {
      if (img.src !== DEFAULT_ALBUM_COVER) {
        img.src = DEFAULT_ALBUM_COVER;
      }
      reveal();
    }, { once: true });
  });
}

// Atomically swaps Hero / Player covers without ever showing half-printed JPEG scanlines.
// Displays an already-cached preview (small/medium) in 0ms while decoding the high-res 640x640 image offscreen.
function swapHeroImageAtomically(imgEl, targetUrl, previewUrl = '') {
  if (!imgEl || !targetUrl) return;
  imgEl.dataset.targetSrc = targetUrl;

  if (targetUrl.startsWith('data:') || decodedImageUrls.has(targetUrl)) {
    if (imgEl.getAttribute('src') !== targetUrl) {
      imgEl.src = targetUrl;
    }
    imgEl.style.opacity = '1';
    return;
  }

  // If a lower-res preview (e.g. 300x300 card cover or 64x64 thumb) is already in GPU cache, show it immediately!
  if (previewUrl && previewUrl !== targetUrl && (previewUrl.startsWith('data:') || decodedImageUrls.has(previewUrl))) {
    if (imgEl.getAttribute('src') !== previewUrl) {
      imgEl.src = previewUrl;
    }
    imgEl.style.opacity = '1';
  } else {
    imgEl.style.transition = 'opacity 0.2s ease';
    imgEl.style.opacity = '0';
  }

  decodeImageInBackground(targetUrl).then(() => {
    if (imgEl.dataset.targetSrc === targetUrl) {
      imgEl.src = targetUrl;
      imgEl.style.opacity = '1';
    }
  });
}

// Non-blocking background pre-warmer for offscreen views (Library, Search, Queue)
const prewarmQueue = [];
let isPrewarming = false;

function processPrewarmQueue() {
  if (prewarmQueue.length === 0) {
    isPrewarming = false;
    return;
  }
  isPrewarming = true;
  const batch = prewarmQueue.splice(0, 4);
  Promise.all(batch.map(u => decodeImageInBackground(u))).finally(() => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(processPrewarmQueue, { timeout: 400 });
    } else {
      setTimeout(processPrewarmQueue, 45);
    }
  });
}

function prewarmImageUrls(urls) {
  if (!Array.isArray(urls) || urls.length === 0) return;
  urls.forEach(u => {
    if (u && typeof u === 'string' && !u.startsWith('data:') && !decodedImageUrls.has(u) && !prewarmQueue.includes(u)) {
      prewarmQueue.push(u);
    }
  });
  if (!isPrewarming && prewarmQueue.length > 0) {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(processPrewarmQueue, { timeout: 300 });
    } else {
      setTimeout(processPrewarmQueue, 50);
    }
  }
}

// Persistent Instant-Load Cache for Home & Last Track (Stale-While-Revalidate)
const HOME_CACHE_KEY = 'sp_home_cache_v9';
const LEGACY_HOME_CACHE_KEY = 'sp_home_cache_v8';
const LAST_TRACK_CACHE_KEY = 'sp_last_played_track';
const LAST_CONTEXT_QUEUE_KEY = 'sp_last_context_queue';

function compactTrackForQueueStorage(t) {
  if (!t) return null;
  const rawId = t.id || '';
  const rawUri = t.uri || (rawId && !String(rawId).startsWith('spotify:') ? `spotify:track:${rawId}` : '');
  const cleanId = (typeof cleanTrackId === 'function')
    ? cleanTrackId(rawId || rawUri)
    : String(rawId || rawUri).replace(/^spotify:track:/, '');
  const title = (t.title || t.name || '').trim();
  if (!cleanId && !rawUri) return null;
  const artist = typeof t.artist === 'string'
    ? t.artist
    : (Array.isArray(t.artists) ? t.artists.map(a => a && a.name).filter(Boolean).join(', ') : '');
  const album = (t.album && typeof t.album === 'object') ? (t.album.name || '') : (t.album || '');
  return {
    id: cleanId || rawId,
    uri: rawUri || (cleanId ? `spotify:track:${cleanId}` : ''),
    title: title || 'Track',
    artist,
    album,
    thumb: t.thumb || t.cover || '',
    cover: t.coverLarge || t.cover || t.thumb || '',
    duration: Number.isFinite(t.duration) ? t.duration : (t.duration_ms ? Math.round(t.duration_ms / 1000) : 0)
  };
}

function savePlaybackContextSnapshot(trackId, trackUri) {
  try {
    const cid = (typeof cleanTrackId === 'function')
      ? cleanTrackId(trackId || trackUri || state.playingTrackId || state.playingTrackUri)
      : String(trackId || trackUri || state.playingTrackId || '').replace(/^spotify:track:/, '');
    const uri = trackUri || state.playingTrackUri || (cid ? `spotify:track:${cid}` : '');
    if (!cid && !uri) return;

    const rawUpcoming = (Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0)
      ? state.liveQueueTracks
      : (Array.isArray(state.contextUpcomingTracks) ? state.contextUpcomingTracks : []);
    const upcoming = rawUpcoming.slice(0, 80).map(compactTrackForQueueStorage).filter(Boolean);
    const history = (Array.isArray(state.playbackHistory) ? state.playbackHistory.slice(-25) : [])
      .map(compactTrackForQueueStorage)
      .filter(Boolean);

    safeStorage.setItem(LAST_CONTEXT_QUEUE_KEY, JSON.stringify({
      trackId: cid,
      trackUri: uri,
      contextType: state.activeContextType || '',
      contextId: state.activeContextId || '',
      contextUri: state.activeContextUri || '',
      contextName: state.activeContextName || '',
      isLocalContextQueue: Boolean(state.isLocalContextQueue),
      isAutoplayQueue: Boolean(state.isAutoplayQueue),
      shuffle: Boolean(typeof spotifyAuth !== 'undefined' && spotifyAuth && spotifyAuth.shuffleState),
      upcoming,
      history,
      savedAt: Date.now()
    }));
  } catch (e) { }
}

function loadPlaybackContextSnapshot(expectedTrackId = '', expectedTrackUri = '') {
  try {
    const raw = safeStorage.getItem(LAST_CONTEXT_QUEUE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.savedAt && (Date.now() - parsed.savedAt) > 7 * 24 * 60 * 60 * 1000) return null;
    const expCid = (typeof cleanTrackId === 'function')
      ? cleanTrackId(expectedTrackId || expectedTrackUri)
      : String(expectedTrackId || expectedTrackUri || '').replace(/^spotify:track:/, '');
    if (expCid || expectedTrackUri) {
      const snapCid = (typeof cleanTrackId === 'function')
        ? cleanTrackId(parsed.trackId || parsed.trackUri)
        : String(parsed.trackId || parsed.trackUri || '').replace(/^spotify:track:/, '');
      const matches = Boolean(
        (expCid && snapCid && expCid === snapCid) ||
        (expectedTrackUri && parsed.trackUri && expectedTrackUri === parsed.trackUri)
      );
      if (!matches) return null;
    }
    return parsed;
  } catch (e) {
    return null;
  }
}

function saveLastPlayedTrack(trackData) {
  try {
    if (!trackData || (!trackData.id && !trackData.uri) || !trackData.name) return;
    const rawUri = String(trackData.uri || '');
    if (/^spotify:(album|playlist|artist):/.test(rawUri)) return;
    safeStorage.setItem(LAST_TRACK_CACHE_KEY, JSON.stringify({
      id: trackData.id || '',
      uri: rawUri || (trackData.id ? `spotify:track:${trackData.id}` : ''),
      name: trackData.name,
      artist: trackData.artist || '',
      artists: Array.isArray(trackData.artists) ? trackData.artists : [],
      album: trackData.album || '',
      thumb: trackData.thumb || '',
      cover: trackData.cover || '',
      coverLarge: trackData.coverLarge || trackData.cover || '',
      duration: trackData.duration || 0,
      contextType: trackData.contextType || '',
      contextName: trackData.contextName || '',
      contextUri: trackData.contextUri || '',
      contextId: trackData.contextId || '',
      savedAt: Date.now()
    }));
  } catch (e) { }
}

function loadLastPlayedTrack() {
  try {
    const raw = safeStorage.getItem(LAST_TRACK_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return (parsed && parsed.name && (parsed.id || parsed.uri)) ? parsed : null;
  } catch (e) {
    return null;
  }
}

function renderUserProfile(profile) {
  if (!profile) return;
  if (profile.avatar) {
    document.querySelectorAll('.profile-btn').forEach(btn => {
      if (btn.dataset.renderedAvatar === profile.avatar) return;
      btn.dataset.renderedAvatar = profile.avatar;
      btn.innerHTML = renderOptImg(profile.avatar, profile.name || 'User', '', 'style="width:100%;height:100%;border-radius:50%;object-fit:cover;"');
      hydrateImages(btn);
    });
    const modalAvatar = document.getElementById('modalUserAvatar');
    if (modalAvatar) swapHeroImageAtomically(modalAvatar, profile.avatar);
  }
  const modalName = document.getElementById('modalUserName');
  if (modalName && profile.name) {
    modalName.textContent = profile.name;
  }
  const modalProduct = document.getElementById('modalUserProduct');
  if (modalProduct) {
    modalProduct.textContent = profile.email || 'Cuenta de Spotify';
  }
}

function saveHomeCache(data) {
  try {
    safeStorage.setItem(HOME_CACHE_KEY, JSON.stringify({
      model: data.model || null,
      jumpCards: data.jumpCards || [],
      recentCards: data.recentCards || [],
      banners: data.banners || [],
      topArtists: data.topArtists || [],
      savedAlbums: data.savedAlbums || [],
      lastTrack: data.lastTrack || null,
      entities: data.entities || {},
      userProfile: data.userProfile || null,
      savedAt: Date.now()
    }));
  } catch (e) {
    console.warn('[Cache] Could not save home cache', e);
  }
}

function loadHomeCache() {
  try {
    // Clean up legacy cache keys so stale partial schemas never cause layout pops
    safeStorage.removeItem('sp_home_cache_v6');
    safeStorage.removeItem('sp_home_cache_v7');
    safeStorage.removeItem('sp_home_cache_v8');
    const raw = safeStorage.getItem(HOME_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return (parsed && parsed.model && Array.isArray(parsed.model.quickAccess) && parsed.model.quickAccess.length > 0) ? parsed : null;
  } catch (e) {
    return null;
  }
}

// --------------------------------------------------------------------------
// ON-SCREEN & PERSISTENT DIAGNOSTIC LOGGER (PLAYBACK FAILURES + DEV MODE)
// --------------------------------------------------------------------------
const DIAG_LOGS_STORAGE_KEY = 'sp_diag_logs_v1';
const DIAG_LOGS_MAX_PERSISTED = 400;
const DIAG_LOGS_MAX_MEMORY = 500;
const ALWAYS_PERSIST_TAGS = new Set([
  'STATE', 'NATIVE', 'NATIVE_ERR', 'CLOCK', 'BOOT', 'NAV', 'HOME', 'NET', 'LIB', 'LOAD_ERR', 'TTFA',
  'PLAY', 'PLAY_ERR', 'PLAY_SLOW', 'RESUME', 'SDK', 'SDK_ERR', 'LIFE', 'MEDIA', 'API_SLOW', 'NET_ERR', 'MOTION_ERR', 'LYRICS_ERR', 'ERR'
]);

const bootTimeMs = performance.now();
let uiLogRenderTimer = null;
let diagSaveTimer = null;

function getAppBuildTag() {
  try {
    const meta = document.querySelector('meta[name="app-build"]');
    return (meta && meta.content) ? meta.content : 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

function loadPersistedDiagLogs() {
  try {
    const raw = safeStorage.getItem(DIAG_LOGS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(-DIAG_LOGS_MAX_PERSISTED) : [];
  } catch (_) {
    return [];
  }
}

function flushPersistedDiagLogs() {
  diagSaveTimer = null;
  try {
    const persistable = uiLogEntries
      .filter(e => e && (e.persist || ALWAYS_PERSIST_TAGS.has(e.tag)))
      .slice(-DIAG_LOGS_MAX_PERSISTED);
    safeStorage.setItem(DIAG_LOGS_STORAGE_KEY, JSON.stringify(persistable));
  } catch (_) { }
}

function schedulePersistDiagLogs(immediate = false) {
  if (immediate) {
    if (diagSaveTimer) {
      clearTimeout(diagSaveTimer);
      diagSaveTimer = null;
    }
    flushPersistedDiagLogs();
    return;
  }
  if (!diagSaveTimer) {
    diagSaveTimer = setTimeout(flushPersistedDiagLogs, 350);
  }
}

const uiLogEntries = loadPersistedDiagLogs();
window._echoLogs = uiLogEntries;
window._echoLogsPaused = false;

function formatMetaSummary(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const parts = [];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null || v === '') continue;
    const str = typeof v === 'string' ? v : JSON.stringify(v);
    parts.push(`${k}=${str.length > 90 ? str.slice(0, 87) + '...' : str}`);
  }
  return parts.length ? ` | ${parts.join(' ')}` : '';
}

function escapeDiagHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function logAppEvent(tag, msg, meta = null, opts = {}) {
  const cleanTag = String(tag || 'INFO').toUpperCase();
  const mustPersist = Boolean(opts.persist) || ALWAYS_PERSIST_TAGS.has(cleanTag);
  if (!mustPersist && (!state.devModeEnabled || window._echoLogsPaused)) return;

  const now = new Date();
  const elapsed = ((performance.now() - bootTimeMs) / 1000).toFixed(2);
  const fullMsg = `${String(msg || '')}${formatMetaSummary(meta)}`;
  const entry = {
    iso: now.toISOString(),
    time: `${elapsed}s`,
    build: getAppBuildTag(),
    tag: cleanTag,
    msg: fullMsg,
    persist: mustPersist
  };
  if (meta && typeof meta === 'object') {
    entry.meta = meta;
  }

  uiLogEntries.push(entry);
  if (uiLogEntries.length > DIAG_LOGS_MAX_MEMORY) {
    uiLogEntries.splice(0, uiLogEntries.length - DIAG_LOGS_MAX_MEMORY);
  }

  // Mirror diagnostic events to browser/WebView console (captured by adb logcat & Chrome DevTools)
  try {
    const line = `[EchoDiag][${entry.time}][${cleanTag}] ${fullMsg}`;
    if (cleanTag.endsWith('_ERR') || cleanTag === 'ERR') {
      console.error(line);
    } else if (cleanTag === 'PLAY_SLOW' || cleanTag === 'API_SLOW') {
      console.warn(line);
    } else {
      console.log(line);
    }
  } catch (_) { }

  if (mustPersist) {
    const isErr = cleanTag.endsWith('_ERR') || cleanTag === 'ERR';
    schedulePersistDiagLogs(isErr);
  }

  const panelEl = document.getElementById('debugLogPanel');
  if (panelEl && panelEl.classList.contains('open') && !uiLogRenderTimer) {
    uiLogRenderTimer = setTimeout(() => {
      uiLogRenderTimer = null;
      renderDebugLogEntries();
    }, 120);
  }
}

function uiLog(tag, msg, meta = null) {
  logAppEvent(tag, msg, meta);
}

function renderDebugLogEntries() {
  const bodyEl = document.getElementById('debugLogBody');
  if (!bodyEl) return;
  bodyEl.innerHTML = uiLogEntries.map(e => {
    let color = '#94a3b8';
    if (e.tag === 'TINT') color = '#38bdf8';
    else if (e.tag === 'NAV' || e.tag === 'PLAY') color = '#4ade80';
    else if (e.tag === 'RESUME' || e.tag === 'SDK') color = '#60a5fa';
    else if (e.tag === 'LIFE' || e.tag === 'MEDIA') color = '#f472b6';
    else if (e.tag === 'TOUCH' || e.tag === 'PLAY_SLOW' || e.tag === 'API_SLOW') color = '#facc15';
    else if (e.tag === 'ERR' || e.tag.endsWith('_ERR')) color = '#f87171';
    else if (e.tag === 'MOTION') color = '#22d3ee';
    else if (e.tag === 'FS') color = '#c084fc';
    const tsLabel = e.iso ? e.iso.slice(11, 19) : (e.time || '--');
    return `<div class="dbg-row"><span class="dbg-ts">${escapeDiagHtml(tsLabel)}</span> <span class="dbg-tag" style="color:${color}">[${escapeDiagHtml(e.tag)}]</span> <span class="dbg-msg">${escapeDiagHtml(e.msg)}</span></div>`;
  }).join('');
  bodyEl.scrollTop = bodyEl.scrollHeight;
}

const AppLogs = {
  getAll() {
    return uiLogEntries.slice();
  },
  getErrors() {
    return uiLogEntries.filter(e => e && (e.tag === 'ERR' || (e.tag && e.tag.endsWith('_ERR')) || e.tag === 'PLAY_SLOW'));
  },
  exportText(onlyErrors = false) {
    const list = onlyErrors ? this.getErrors() : uiLogEntries;
    const header = [
      `=== Echopotify Diagnostic Logs ===`,
      `Exported: ${new Date().toISOString()}`,
      `Build: ${getAppBuildTag()}`,
      `Viewport: ${window.innerWidth}x${window.innerHeight} (dpr=${window.devicePixelRatio || 1})`,
      `Online: ${typeof navigator !== 'undefined' ? navigator.onLine : 'unknown'}`,
      `UA: ${typeof navigator !== 'undefined' ? navigator.userAgent : ''}`,
      `Entries: ${list.length} (errors=${this.getErrors().length})`,
      `----------------------------------`
    ];
    const rows = list.map(e => `${e.iso || e.time || '--'} [${e.build || '-'}] [${e.tag}] ${e.msg}`);
    let out = header.concat(rows).join('\n');
    try {
      if (typeof window !== 'undefined' && window.SpotiEchoNative && typeof window.SpotiEchoNative.getNativeLogsText === 'function') {
        const nativeTxt = window.SpotiEchoNative.getNativeLogsText();
        if (nativeTxt) {
          out += '\n\n' + nativeTxt;
        }
      }
    } catch (_) { }
    return out;
  },
  async copy(onlyErrors = false) {
    const txt = this.exportText(onlyErrors);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(txt);
        return true;
      }
    } catch (_) { }
    try {
      const ta = document.createElement('textarea');
      ta.value = txt;
      ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return Boolean(ok);
    } catch (_) {
      return false;
    }
  },
  download(onlyErrors = false) {
    try {
      const txt = this.exportText(onlyErrors);
      const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
      a.href = url;
      a.download = `echopotify-logs-${stamp}.txt`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return true;
    } catch (_) {
      return false;
    }
  },
  clear() {
    uiLogEntries.length = 0;
    try { safeStorage.removeItem(DIAG_LOGS_STORAGE_KEY); } catch (_) { }
    try {
      if (typeof window !== 'undefined' && window.SpotiEchoNative && typeof window.SpotiEchoNative.clearNativeLogs === 'function') {
        window.SpotiEchoNative.clearNativeLogs();
      }
    } catch (_) { }
    renderDebugLogEntries();
  },
  sanitize(raw) {
    return String(raw || '')
      .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
      .replace(/((?:access_token|refresh_token|client_secret|authorization|x-spotiecho-token)\s*[:=]\s*)([^\s&"'`]+)/gi, '$1[REDACTED]')
      .replace(/([?&](?:code|token|k)=)([^&\s"'`]+)/gi, '$1[REDACTED]')
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[EMAIL_REDACTED]');
  },
  async uploadLink(onlyErrors = false) {
    const endpoint = 'https://spotiecho-artwork.medinajhonatan02.workers.dev/logs';
    const text = this.sanitize(this.exportText(onlyErrors));
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: text
    });
    let data = null;
    try { data = await res.json(); } catch (_) { }
    if (!res.ok || !data || !data.ok || !data.url) {
      throw new Error((data && data.error) ? data.error : `HTTP ${res.status}`);
    }
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(data.url);
        copied = true;
      }
    } catch (_) { }
    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = data.url;
        ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
        document.body.appendChild(ta);
        ta.select();
        copied = Boolean(document.execCommand('copy'));
        document.body.removeChild(ta);
      } catch (_) { }
    }
    return { url: data.url, expiresAt: data.expiresAt || '', copied };
  },
  async shareOrExport(onlyErrors = false) {
    const txt = this.exportText(onlyErrors);
    try {
      if (typeof window !== 'undefined' && window.SpotiEchoNative && typeof window.SpotiEchoNative.shareDiagnosticReport === 'function') {
        if (window.SpotiEchoNative.shareDiagnosticReport(txt)) return 'shared';
      }
    } catch (_) { }
    const copied = await this.copy(onlyErrors);
    if (copied) return 'copied';
    this.download(onlyErrors);
    return 'downloaded';
  }
};
window.AppLogs = AppLogs;

// Captura automática de errores JS no manejados, promesas rechazadas y console.error (persisten tras recarga)
const _origConsoleError = (typeof console !== 'undefined' && typeof console.error === 'function')
  ? console.error.bind(console)
  : null;
if (_origConsoleError && !window._echoConsoleErrHooked) {
  window._echoConsoleErrHooked = true;
  console.error = function (...args) {
    _origConsoleError(...args);
    if (window._echoInConsoleCapture) return;
    try {
      const first = String(args[0] || '');
      if (first.startsWith('[EchoDiag]')) return;
      window._echoInConsoleCapture = true;
      const msg = args.map(a => {
        if (a instanceof Error) return a.message || String(a);
        if (typeof a === 'object' && a !== null) {
          try { return JSON.stringify(a).slice(0, 180); } catch (_) { return String(a); }
        }
        return String(a);
      }).join(' ').slice(0, 260);
      if (msg) logAppEvent('ERR', `console.error: ${msg}`);
    } catch (_) {
    } finally {
      window._echoInConsoleCapture = false;
    }
  };
}

function formatCompactStack(err) {
  if (!err || !err.stack) return '';
  return String(err.stack)
    .split('\n')
    .slice(1, 3)
    .map(l => l.trim())
    .filter(Boolean)
    .join(' <- ')
    .slice(0, 180);
}

window.addEventListener('error', (ev) => {
  try {
    const src = ev.filename ? `${ev.filename.split('/').pop()}:${ev.lineno || 0}:${ev.colno || 0}` : '';
    const stack = formatCompactStack(ev.error);
    logAppEvent('ERR', ev.message || 'Runtime error', stack ? { src, stack } : { src });
  } catch (_) { }
});
window.addEventListener('unhandledrejection', (ev) => {
  try {
    const reason = ev.reason;
    const msg = (reason && reason.message) ? reason.message : String(reason || 'Unhandled rejection');
    const stack = formatCompactStack(reason);
    logAppEvent('ERR', `Unhandled promise: ${msg}`, stack ? { stack } : null);
  } catch (_) { }
});


