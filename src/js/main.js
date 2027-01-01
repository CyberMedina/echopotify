/* ==========================================================================
   MAIN: Application Bootstrap, Alexa HTML SDK, Fullscreen & 60fps Loop
   ========================================================================== */
'use strict';

// --------------------------------------------------------------------------
// 11. STARTUP INITIALIZATION & 60 FPS LYRICS LOOP
// --------------------------------------------------------------------------
if (state.activeLyrics && state.activeLyrics.length > 0) {
  buildLyricsDOM(state.activeLyrics);
}
updateScrubberAndLyricsUI(true);

// Instant Zero-Mockup Cache-First Loading Pattern:
const cachedHome = loadHomeCache();
const hasAuth = !!(spotifyAuth.refreshToken || spotifyAuth.accessToken);

if (!hasAuth) {
  // Si no está autenticado, pantalla de aterrizaje / login limpia
  switchScreen('login');
  if (typeof window.dismissAppBootVeil === 'function') window.dismissAppBootVeil('login');
} else if (cachedHome && cachedHome.model) {
  // Instant Cache Render (v8): popular UI completa en 0ms sin parpadeos mientras refresca en paralelo
  switchScreen('home');
  if (cachedHome.entities) {
    Object.assign(liveCatalog.entities, cachedHome.entities);
  }
  if (cachedHome.userProfile) {
    if (cachedHome.userProfile.id) {
      spotifyAuth.userId = cachedHome.userProfile.id;
    }
    renderUserProfile(cachedHome.userProfile);
  }
  const startupLastTrack = (typeof loadLastPlayedTrack === 'function' ? loadLastPlayedTrack() : null)
    || (cachedHome && cachedHome.lastTrack ? cachedHome.lastTrack : null);
  if (startupLastTrack && !state.playingTrackId) {
    applyTrackToUI(startupLastTrack, 0, false, 'cache');
    const miniEl = document.getElementById('miniPlayer');
    if (miniEl) miniEl.style.display = 'flex';
  }
  if (typeof HomeFeed !== 'undefined' && typeof HomeFeed.hydrateFromCache === 'function') {
    HomeFeed.hydrateFromCache(cachedHome.model, cachedHome.userProfile);
  }
  if (typeof renderHomeFromModel === 'function') {
    renderHomeFromModel(cachedHome.model);
  }
  renderSearch(cachedHome.recentCards || (cachedHome.model && cachedHome.model.recentTracks) || []);
  if (typeof window.dismissAppBootVeil === 'function') window.dismissAppBootVeil('cached_home');
} else {
  // Autenticado pero sin caché v8 aún: Home limpio con Skeletons shimmer en todas las secciones hasta que cargue todo
  switchScreen('home');
  renderInitialSkeletons();
  if (typeof window.dismissAppBootVeil === 'function') window.dismissAppBootVeil('skeleton_home');
}

async function initAlexaSDK() {
  if (typeof window !== 'undefined' && window.Alexa && typeof window.Alexa.create === 'function') {
    try {
      console.log('[Alexa HTML SDK] Conectando con Alexa client...');
      const args = await window.Alexa.create({ version: '1.0' });
      const message = args ? args.message : null;
      console.log('[Alexa HTML SDK] Conectado exitosamente! Datos recibidos:', message);
      if (message) {
        if (message.accessToken) {
          spotifyAuth.accessToken = message.accessToken;
          safeStorage.setItem('sp_access_token', message.accessToken);
        }
        if (message.refreshToken) {
          spotifyAuth.refreshToken = message.refreshToken;
          safeStorage.setItem('sp_refresh_token', message.refreshToken);
        }
        if (message.clientId) {
          spotifyAuth.clientId = message.clientId;
          safeStorage.setItem('sp_client_id', message.clientId);
        }
        return !!(spotifyAuth.accessToken || spotifyAuth.refreshToken);
      }
    } catch (err) {
      console.warn('[Alexa HTML SDK] No se pudo inicializar o no está en entorno Echo Show:', err);
    }
  }
  return false;
}

function checkHashToken() {
  if (window.location.hash && window.location.hash.includes('access_token')) {
    const hashParams = new URLSearchParams(window.location.hash.substring(1));
    const token = hashParams.get('access_token');
    if (token) {
      spotifyAuth.accessToken = token;
      safeStorage.setItem('sp_access_token', token);
      window.history.replaceState({}, document.title, window.location.pathname);
      return true;
    }
  }
  return false;
}

// Initialize fresh OAuth token, start native librespot engine, and load user data
(async function initSpotifyEcho() {
  // 0. Revisar si recibimos token por Alexa HTML SDK o por URL hash
  checkHashToken();
  await initAlexaSDK();

  // 1. Revisar si venimos de regreso de una autenticación PKCE con ?code=...
  const justAuthed = await checkPKCEAuthCallback();
  const hasAuthNow = !!(spotifyAuth.refreshToken || spotifyAuth.accessToken);

  if (!hasAuthNow) {
    switchScreen('login');
    return;
  }

  switchScreen('home');
  if (!cachedHome || !cachedHome.model) {
    renderInitialSkeletons();
  }

  if (spotifyAuth.refreshToken && spotifyAuth.clientId) {
    // Non-blocking boot: if persisted access_token still has >5 min validity, start UI/SDK/playback in 0ms!
    const tokenStillFresh = (typeof isAccessTokenFresh === 'function') && isAccessTokenFresh(5 * 60 * 1000);
    if (!tokenStillFresh) {
      await refreshSpotifyAccessToken();
    } else if (!isAccessTokenFresh(15 * 60 * 1000)) {
      // Silently refresh in background without delaying startup
      refreshSpotifyAccessToken().catch(() => {});
    }
  } else if (spotifyAuth.accessToken) {
    startNativeEngine();
  }

  if (!spotifyAuth.accessToken) {
    switchScreen('login');
    return;
  }

  // Comprobar instantáneamente si hay música sonando al entrar a la aplicación:
  // Si detecta reproducción activa, abre inmediatamente el reproductor a pantalla completa
  const initialPlaybackPromise = pollSpotifyCurrentPlayback({ autoOpenIfPlaying: true });

  if (typeof hasNativeAudioEngine === 'function' && hasNativeAudioEngine()) {
    startNativeEngine();
    findEngineDeviceId();
    setTimeout(findEngineDeviceId, 2000);
  } else {
    initWebPlayer();
    setTimeout(initWebPlayer, 600);
    setTimeout(initWebPlayer, 1800);
  }

  // Prioritize Web Playback SDK handshake & /me/player over background catalog refresh when Home cache is already rendered
  const hasWarmHomeCache = Boolean(cachedHome && cachedHome.model);
  if (hasWarmHomeCache) {
    await initialPlaybackPromise.catch(() => null);
    setTimeout(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        loadAllRealSpotifyData();
      }
    }, 900);
  } else {
    await Promise.allSettled([
      initialPlaybackPromise,
      loadAllRealSpotifyData()
    ]);
  }
})();

// Adaptive Battery- & Network-Aware Playback Poller
// - Background (document.hidden):
//     * Local phone playback or paused: 0 HTTP polls (native librespot updates notification in 0ms)
//     * Active playback on external Spotify Connect device: low-power poll (~18s, or +1.2s after track end)
//       so Android Now Playing notification advances to the next track instead of sticking at 04:04/04:04
// - Active & Playing: 4s | Active & Paused: 12s (3x fewer idle requests)
let adaptivePollTimer = null;
let lastPlaybackPollCompletedAt = Date.now();
function scheduleNextPlaybackPoll() {
  clearTimeout(adaptivePollTimer);
  const isHidden = (typeof document !== 'undefined' && document.hidden);
  const isExternalPlaying = Boolean(
    typeof state !== 'undefined' &&
    state.isPlaying &&
    typeof isExternalConnectDeviceActive === 'function' &&
    isExternalConnectDeviceActive()
  );
  let delayMs;
  if (isHidden) {
    if (isExternalPlaying) {
      const dur = Number(state.durationSec) || 0;
      const elapsedSec = Math.max(0, (Date.now() - lastPlaybackPollCompletedAt) / 1000);
      const estPos = (Number(state.currentTimeSec) || 0) + elapsedSec;
      const remainingMs = dur > 0 ? Math.max(0, (dur - estPos) * 1000) : 18000;
      delayMs = Math.min(18000, Math.max(2500, Math.round(remainingMs + 1200)));
    } else {
      delayMs = 15000;
    }
  } else {
    delayMs = (typeof state !== 'undefined' && state.isPlaying) ? 4000 : 12000;
  }
  adaptivePollTimer = setTimeout(async () => {
    const hiddenNow = (typeof document !== 'undefined' && document.hidden);
    const shouldPoll = !hiddenNow || Boolean(
      typeof state !== 'undefined' &&
      state.isPlaying &&
      typeof isExternalConnectDeviceActive === 'function' &&
      isExternalConnectDeviceActive()
    );
    if (shouldPoll) {
      try {
        await pollSpotifyCurrentPlayback();
        lastPlaybackPollCompletedAt = Date.now();
      } catch (_) { }
    }
    scheduleNextPlaybackPoll();
  }, delayMs);
}
scheduleNextPlaybackPoll();

setInterval(() => {
  if (typeof document !== 'undefined' && document.hidden) return;
  refreshSpotifyAccessToken();
}, 40 * 60 * 1000);

let lastTick = performance.now();
let lastHwPoll = 0;
let lastUiSync = 0;
let lastBgHiddenAt = 0;
let fpsFrames = 0;
let fpsWindowStart = performance.now();
let fpsMaxFrameMs = 0;
let rafLoopId = null;
let idleTickTimer = null;
const fpsReadoutSpan = document.querySelector('#debugLogToggleBtn > span');

function isPageHidden() {
  return typeof document !== 'undefined' && Boolean(document.hidden);
}

function shouldRunActiveRenderLoop() {
  if (isPageHidden()) return false;
  if (state.devModeEnabled) return true;
  // Reserve 60/120Hz rAF strictly for live karaoke lyrics; Artwork/Queue use 4Hz (250ms) timer
  return Boolean(
    state.isNowPlayingOpen &&
    state.isPlaying &&
    state.hasValidLyrics &&
    state.nowPlayingMode === 'lyrics'
  );
}

function scheduleIdleTick() {
  clearTimeout(idleTickTimer);
  idleTickTimer = null;
  if (isPageHidden()) return;
  const activeScrubberOnly = Boolean(state.isNowPlayingOpen && state.isPlaying && !state.isBuffering);
  const delayMs = activeScrubberOnly ? 250 : 600;
  idleTickTimer = setTimeout(() => {
    idleTickTimer = null;
    if (isPageHidden()) return;
    if (shouldRunActiveRenderLoop()) {
      ensureRenderLoop();
      return;
    }
    const now = performance.now();
    const dt = Math.min(1.0, Math.max(0, (now - lastTick) / 1000));
    lastTick = now;

    if (typeof hasActiveHardwareClock === 'function' && hasActiveHardwareClock()) {
      syncClockWithHardware(false);
      if (state.isPlaying && state.pcmFlowing && !state.isBuffering && state.isNowPlayingOpen) {
        state.currentTimeSec += dt * (state.clockRate || 1.0);
        updateScrubberAndLyricsUI(false);
      }
    } else if (state.isPlaying && !state.isBuffering) {
      state.currentTimeSec += dt * (state.clockRate || 1.0);
      if (state.durationSec > 0 && state.currentTimeSec >= state.durationSec) {
        state.currentTimeSec = 0;
      }
      if (state.isNowPlayingOpen) {
        updateScrubberAndLyricsUI(false);
      }
    }
    scheduleIdleTick();
  }, delayMs);
}

function ensureRenderLoop() {
  if (isPageHidden()) return;
  clearTimeout(idleTickTimer);
  idleTickTimer = null;
  lastTick = performance.now();
  if (shouldRunActiveRenderLoop()) {
    if (!rafLoopId) {
      rafLoopId = requestAnimationFrame(tick);
    }
  } else {
    scheduleIdleTick();
  }
}
if (typeof window !== 'undefined') {
  window.wakeRenderLoop = ensureRenderLoop;
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    const hidden = Boolean(document.hidden);
    if (document.body) {
      document.body.classList.toggle('app-backgrounded', hidden);
    }
    if (hidden) {
      lastBgHiddenAt = performance.now();
      if (rafLoopId) {
        cancelAnimationFrame(rafLoopId);
        rafLoopId = null;
      }
      clearTimeout(idleTickTimer);
      idleTickTimer = null;
      if (window.NativeMediaSession && typeof window.NativeMediaSession.syncKeepScreenOn === 'function') {
        window.NativeMediaSession.syncKeepScreenOn();
      }
    } else {
      if (lastBgHiddenAt > 0 && state.isPlaying && !state.isBuffering && !(typeof hasActiveHardwareClock === 'function' && hasActiveHardwareClock())) {
        const bgSec = Math.max(0, (performance.now() - lastBgHiddenAt) / 1000);
        if (bgSec > 0 && bgSec < 3600) {
          state.currentTimeSec = Math.min(state.durationSec || Infinity, state.currentTimeSec + bgSec * (state.clockRate || 1.0));
        }
      }
      lastBgHiddenAt = 0;
      lastTick = performance.now();
      if (state.isNowPlayingOpen && typeof updateScrubberAndLyricsUI === 'function') {
        updateScrubberAndLyricsUI(true);
      }
      if (window.NativeMediaSession && typeof window.NativeMediaSession.syncKeepScreenOn === 'function') {
        window.NativeMediaSession.syncKeepScreenOn();
      }
      ensureRenderLoop();
    }
  });
}

function tick(now) {
  rafLoopId = null;
  if (isPageHidden()) return;
  const tickStart = performance.now();
  const rawFrameMs = Math.max(0, now - lastTick);
  const dt = Math.min(0.1, rawFrameMs / 1000);
  lastTick = now;

  if (state.devModeEnabled && fpsReadoutSpan) {
    fpsFrames++;
    if (rawFrameMs > fpsMaxFrameMs) fpsMaxFrameMs = rawFrameMs;
    const fpsElapsed = now - fpsWindowStart;
    if (fpsElapsed >= 500) {
      const fps = Math.round((fpsFrames * 1000) / fpsElapsed);
      const minFps = Math.min(fps, Math.max(1, Math.round(1000 / Math.max(1, fpsMaxFrameMs))));
      fpsReadoutSpan.textContent = `🐞 ${fps} FPS · min ${minFps}`;
      fpsFrames = 0;
      fpsMaxFrameMs = 0;
      fpsWindowStart = now;
    }
  }

  if (typeof hasActiveHardwareClock === 'function' && hasActiveHardwareClock()) {
    const pollInterval = state.isNowPlayingOpen ? 320 : 800;
    if (now - lastHwPoll >= pollInterval) {
      lastHwPoll = now;
      syncClockWithHardware(false);
    }
    if (state.isPlaying && state.pcmFlowing && !state.isBuffering) {
      state.currentTimeSec += dt * (state.clockRate || 1.0);
      const inLyrics = state.hasValidLyrics && state.nowPlayingMode === 'lyrics';
      const syncInterval = inLyrics ? ((typeof isLowHwTier !== 'undefined' && isLowHwTier) ? 33 : 16) : 200;
      if (state.isNowPlayingOpen && (now - lastUiSync >= syncInterval)) {
        lastUiSync = now;
        updateScrubberAndLyricsUI(false);
      }
    }
  } else if (state.isPlaying && !state.isBuffering) {
    state.currentTimeSec += dt * (state.clockRate || 1.0);
    if (state.currentTimeSec >= state.durationSec) {
      state.currentTimeSec = 0;
    }
    const syncInterval = (state.hasValidLyrics && state.nowPlayingMode === 'lyrics') ? 16 : 200;
    if (state.isNowPlayingOpen && (now - lastUiSync >= syncInterval)) {
      lastUiSync = now;
      updateScrubberAndLyricsUI(false);
    }
  }

  if (typeof PerfProfiler !== 'undefined' && typeof PerfProfiler.recordFrame === 'function') {
    PerfProfiler.recordFrame(rawFrameMs, performance.now() - tickStart);
  }
  if (shouldRunActiveRenderLoop()) {
    rafLoopId = requestAnimationFrame(tick);
  } else {
    scheduleIdleTick();
  }
}
ensureRenderLoop();

// --------------------------------------------------------------------------
// FULLSCREEN CONTROLLER FOR PWA / SILK BROWSER (ECHO SHOW 8)
// --------------------------------------------------------------------------
function isPwaDisplayMode() {
  const hasMatchMedia = typeof window.matchMedia === 'function';
  return Boolean(
    (hasMatchMedia && window.matchMedia('(display-mode: fullscreen)').matches) ||
    (hasMatchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    window.navigator.standalone === true ||
    (document.referrer && document.referrer.startsWith('android-app://'))
  );
}

function isNativeEchoBridge() {
  return typeof bridge !== 'undefined' && Boolean(bridge);
}

function isFullscreenManagedByHost() {
  return isPwaDisplayMode() || isNativeEchoBridge();
}

function isDomFullscreenActive() {
  const doc = document;
  return !!(doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement || doc.msFullscreenElement);
}

function isFullscreenActive() {
  return isFullscreenManagedByHost() || isDomFullscreenActive();
}

function syncFullscreenSwitchUI() {
  const isPwa = isPwaDisplayMode();
  const isManaged = isFullscreenManagedByHost();
  const isFs = isFullscreenActive();
  const sw = document.getElementById('fullscreenToggleSwitch');
  const row = document.getElementById('fullscreenSettingRow');
  const desc = document.getElementById('fullscreenSettingDesc');

  if (sw) {
    sw.classList.toggle('active', isFs);
    sw.setAttribute('aria-checked', isFs ? 'true' : 'false');
    sw.disabled = isManaged;
    sw.setAttribute('aria-disabled', isManaged ? 'true' : 'false');
    sw.classList.toggle('is-disabled', isManaged);
  }
  if (row) {
    row.classList.toggle('is-disabled', isManaged);
    row.setAttribute('aria-disabled', isManaged ? 'true' : 'false');
  }
  if (desc) {
    desc.textContent = 'Automático cambia entre claro y oscuro según la hora del día.';
  }
  if (typeof isTextInputFocused !== 'function' || !isTextInputFocused()) {
    if (typeof scheduleFitViewport === 'function') {
      scheduleFitViewport();
    } else if (typeof fitViewport === 'function') {
      fitViewport();
    }
  }
  if (typeof uiLog === 'function') {
    uiLog('FS', `fullscreenchange -> active=${isFs} | pwa=${isPwa} | managed=${isManaged} (${window.innerWidth}x${window.innerHeight}) | dpr=${window.devicePixelRatio || 1} | scale=${(window._echoViewportScale || 1).toFixed(2)}`);
  }
}

let userManuallyExitedFullscreen = false;

function toggleFullscreen() {
  if (isFullscreenManagedByHost()) {
    syncFullscreenSwitchUI();
    return;
  }

  const doc = document;
  const docEl = doc.documentElement;
  const requestFs = docEl.requestFullscreen || docEl.webkitRequestFullscreen || docEl.mozRequestFullScreen || docEl.msRequestFullscreen;
  const exitFs = doc.exitFullscreen || doc.webkitExitFullscreen || doc.mozCancelFullScreen || doc.msExitFullscreen;

  const isFs = isDomFullscreenActive();
  if (typeof uiLog === 'function') {
    uiLog('FS', `toggleFullscreen() solicitado (actual=${isFs})`);
  }

  if (!isFs) {
    userManuallyExitedFullscreen = false;
    const req = (typeof docEl.requestFullscreen === 'function')
      ? docEl.requestFullscreen({ navigationUI: 'hide' }).catch(() => docEl.requestFullscreen())
      : (requestFs ? Promise.resolve(requestFs.call(docEl)) : null);
    if (req && typeof req.then === 'function') {
      req
        .then(() => syncFullscreenSwitchUI())
        .catch(err => {
          console.warn('Error fullscreen:', err);
          if (typeof uiLog === 'function') uiLog('FS', `Error entrar FS: ${err.message || err}`);
        });
    }
  } else {
    userManuallyExitedFullscreen = true;
    if (exitFs) {
      Promise.resolve(exitFs.call(doc))
        .then(() => syncFullscreenSwitchUI())
        .catch(err => {
          console.warn('Error exit fullscreen:', err);
          if (typeof uiLog === 'function') uiLog('FS', `Error salir FS: ${err.message || err}`);
        });
    }
  }
}

document.addEventListener('fullscreenchange', syncFullscreenSwitchUI);
document.addEventListener('webkitfullscreenchange', syncFullscreenSwitchUI);
document.addEventListener('mozfullscreenchange', syncFullscreenSwitchUI);
document.addEventListener('MSFullscreenChange', syncFullscreenSwitchUI);

const fsBtn = document.getElementById('fullscreenBtn');
if (fsBtn) {
  fsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFullscreen();
  });
}

const fsSwitch = document.getElementById('fullscreenToggleSwitch');
if (fsSwitch) {
  fsSwitch.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFullscreen();
  });
}

const fsRow = document.getElementById('fullscreenSettingRow');
if (fsRow) {
  fsRow.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFullscreen();
  });
}

// --------------------------------------------------------------------------
// LYRICS MODE CONTROLLER: PALABRA POR PALABRA (AMLL) VS LÍNEA COMPLETA
// --------------------------------------------------------------------------
function syncLyricsModeUI() {
  const isWbw = (state.wordByWordLyrics !== false);
  const sw = document.getElementById('wordByWordLyricsSwitch');
  if (sw) {
    sw.classList.toggle('active', isWbw);
    sw.setAttribute('aria-checked', isWbw ? 'true' : 'false');
  }
  const track = document.getElementById('lyricsScrollTrack');
  if (track) {
    track.classList.toggle('mode-line', !isWbw);
  }
}

function toggleLyricsMode() {
  state.wordByWordLyrics = (state.wordByWordLyrics === false) ? true : false;
  safeStorage.setItem('sp_lyrics_word_by_word', state.wordByWordLyrics ? 'true' : 'false');
  syncLyricsModeUI();
  if (typeof updateScrubberAndLyricsUI === 'function') {
    updateScrubberAndLyricsUI(true);
  }
  if (typeof showToast === 'function') {
    showToast(state.wordByWordLyrics ? 'Letras: Palabra por palabra' : 'Letras: Línea completa');
  }
}

const lyricsSwitch = document.getElementById('wordByWordLyricsSwitch');
if (lyricsSwitch) {
  lyricsSwitch.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleLyricsMode();
  });
}

const lyricsRow = document.getElementById('lyricsModeSettingRow');
if (lyricsRow) {
  lyricsRow.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleLyricsMode();
  });
}

syncLyricsModeUI();

function syncLyricFxUI() {
  const isEnabled = (state.lyricFxEnabled !== false);
  const sw = document.getElementById('lyricFxSwitch');
  if (sw) {
    sw.classList.toggle('active', isEnabled);
    sw.setAttribute('aria-checked', isEnabled ? 'true' : 'false');
  }
}

function toggleLyricFx() {
  state.lyricFxEnabled = (state.lyricFxEnabled === false) ? true : false;
  safeStorage.setItem('sp_lyrics_fx_enabled', state.lyricFxEnabled ? 'true' : 'false');
  syncLyricFxUI();
  if (!state.lyricFxEnabled && typeof clearActiveWordSparkles === 'function') {
    clearActiveWordSparkles();
  }
  if (typeof showToast === 'function') {
    showToast(state.lyricFxEnabled ? 'Efectos en letras: Activados' : 'Efectos en letras: Desactivados');
  }
}

const lyricFxSwitch = document.getElementById('lyricFxSwitch');
if (lyricFxSwitch) {
  lyricFxSwitch.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleLyricFx();
  });
}

const lyricFxRow = document.getElementById('lyricFxSettingRow');
if (lyricFxRow) {
  lyricFxRow.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleLyricFx();
  });
}

syncLyricFxUI();

// --------------------------------------------------------------------------
// MOTION ARTWORK CONTROLLER: APPLE MUSIC ANIMATED COVERS (Auto / Wi-Fi / Off)
// --------------------------------------------------------------------------
function syncMotionArtworkUI() {
  const mode = (state.motionArtworkMode === 'wifi' || state.motionArtworkMode === 'off')
    ? state.motionArtworkMode
    : 'auto';
  state.motionArtworkMode = mode;
  state.motionArtworkEnabled = mode !== 'off';

  const seg = document.getElementById('motionArtworkSegmented');
  if (seg) {
    seg.querySelectorAll('[data-motion-mode]').forEach((btn) => {
      const isAct = btn.getAttribute('data-motion-mode') === mode;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-checked', isAct ? 'true' : 'false');
    });
    if (typeof LiquidGlass !== 'undefined' && typeof LiquidGlass.syncSlidingPills === 'function') {
      LiquidGlass.syncSlidingPills(seg.parentElement || seg);
    }
  }
  const desc = document.getElementById('hapticsSettingDesc');
  if (desc) {
    const modeHint = mode === 'auto'
      ? 'Automático: portadas HD en Wi-Fi y calidad ligera en datos móviles.'
      : (mode === 'wifi'
        ? 'Solo Wi-Fi: portadas animadas solo en Wi-Fi (0 MB en datos móviles).'
        : 'Portadas animadas desactivadas.');
    const hapticHint = (typeof Haptics !== 'undefined' && typeof Haptics.isSupported === 'function' && !Haptics.isSupported())
      ? ' La respuesta háptica no está disponible en este dispositivo.'
      : '';
    desc.textContent = modeHint + hapticHint;
  }
}

function setMotionArtworkMode(nextMode, silent = false) {
  const valid = (nextMode === 'wifi' || nextMode === 'off') ? nextMode : 'auto';
  state.motionArtworkMode = valid;
  state.motionArtworkEnabled = valid !== 'off';
  safeStorage.setItem('sp_motion_artwork_mode', valid);
  safeStorage.setItem('sp_motion_artwork', state.motionArtworkEnabled ? 'true' : 'false');
  syncMotionArtworkUI();

// --------------------------------------------------------------------------
// MOBILE NATIVE AUDIO ENGINE SETTINGS (Bitrate & Local Audio Cache)
// --------------------------------------------------------------------------
function formatCacheBytesLabel(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function syncMobileAudioSettingsUI(statusOverride = null) {
  const section = document.getElementById('nativeAudioSettingsSection');
  if (!section) return;
  const available = (typeof hasMobileNativeAudioEngine === 'function' && hasMobileNativeAudioEngine());
  section.hidden = !available;
  if (!available) return;

  const mode = (typeof getMobileAudioQualityMode === 'function') ? getMobileAudioQualityMode() : 'auto';
  const seg = document.getElementById('mobileAudioQualitySegmented');
  if (seg) {
    seg.querySelectorAll('[data-audio-quality]').forEach((btn) => {
      const isAct = btn.getAttribute('data-audio-quality') === mode;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-checked', isAct ? 'true' : 'false');
    });
    if (typeof LiquidGlass !== 'undefined' && typeof LiquidGlass.syncSlidingPills === 'function') {
      LiquidGlass.syncSlidingPills(seg.parentElement || seg);
    }
  }

  let st = statusOverride;
  if (!st && window.SpotiEchoNative && typeof window.SpotiEchoNative.getAudioEngineStatus === 'function') {
    try {
      st = JSON.parse(window.SpotiEchoNative.getAudioEngineStatus());
    } catch (_) { }
  }

  const cacheLabel = document.getElementById('mobileAudioCacheSizeLabel');
  if (cacheLabel && st && typeof st.cacheBytes === 'number') {
    cacheLabel.textContent = formatCacheBytesLabel(st.cacheBytes);
  }

  const desc = document.getElementById('mobileAudioQualityDesc');
  if (desc) {
    const activeKbps = (st && st.bitrate) || ((typeof resolveDesiredMobileBitrate === 'function') ? resolveDesiredMobileBitrate(mode) : 96);
    const metered = (typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.isMetered === 'function') ? NetworkPolicy.isMetered() : false;
    const netHint = metered ? 'datos móviles' : 'Wi-Fi';
    const pendingHint = (st && st.pendingBitrate && st.pendingBitrate !== activeKbps)
      ? ` · cambiará a ${st.pendingBitrate} kbps al pausar`
      : '';
    desc.textContent = `Motor nativo activo: ${activeKbps} kbps (${netHint})${pendingHint}. Las canciones ya escuchadas se reproducen desde caché local (0 MB).`;
  }
}

window.onNativeAudioEngineStatus = (statusObj) => {
  syncMobileAudioSettingsUI(statusObj);
};

const mobileAudioSeg = document.getElementById('mobileAudioQualitySegmented');
if (mobileAudioSeg) {
  mobileAudioSeg.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('[data-audio-quality]') : null;
    if (!btn) return;
    e.stopPropagation();
    const val = btn.getAttribute('data-audio-quality');
    const kbps = (typeof setMobileAudioQualityMode === 'function') ? setMobileAudioQualityMode(val, true) : 96;
    if (typeof showToast === 'function') {
      const label = val === 'auto' ? `Calidad automática (${kbps} kbps ahora)` : `Calidad de audio: ${kbps} kbps`;
      showToast(label);
    }
  });
}

const clearAudioCacheBtn = document.getElementById('clearAudioCacheBtn');
if (clearAudioCacheBtn) {
  clearAudioCacheBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (window.SpotiEchoNative && typeof window.SpotiEchoNative.clearAudioEngineCache === 'function') {
      try {
        const freed = window.SpotiEchoNative.clearAudioEngineCache();
        syncMobileAudioSettingsUI();
        if (typeof showToast === 'function') {
          showToast(`Caché de audio limpiada (${formatCacheBytesLabel(freed)} liberados)`);
        }
      } catch (_) { }
    }
  });
}

syncMobileAudioSettingsUI();
  if (typeof MotionArtwork !== 'undefined' && typeof MotionArtwork.refreshAll === 'function') {
    MotionArtwork.refreshAll();
  }
  if (!silent && typeof showToast === 'function') {
    const msg = valid === 'auto'
      ? 'Portadas animadas: Automático (Ultra-Eco en datos)'
      : (valid === 'wifi' ? 'Portadas animadas: Solo Wi-Fi' : 'Portadas animadas desactivadas');
    showToast(msg);
  }
}

function toggleMotionArtwork() {
  const cur = state.motionArtworkMode || 'auto';
  const next = cur === 'auto' ? 'wifi' : (cur === 'wifi' ? 'off' : 'auto');
  setMotionArtworkMode(next);
}

const motionSeg = document.getElementById('motionArtworkSegmented');
if (motionSeg) {
  motionSeg.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('[data-motion-mode]') : null;
    if (!btn) return;
    e.stopPropagation();
    setMotionArtworkMode(btn.getAttribute('data-motion-mode'));
  });
}

syncMotionArtworkUI();

function syncSpotifyCanvasUI() {
  const isEnabled = state.spotifyCanvasEnabled !== false;
  const sw = document.getElementById('spotifyCanvasSwitch');
  if (sw) {
    sw.classList.toggle('active', isEnabled);
    sw.setAttribute('aria-checked', isEnabled ? 'true' : 'false');
  }
}

function toggleSpotifyCanvas() {
  const next = state.spotifyCanvasEnabled === false;
  state.spotifyCanvasEnabled = next;
  safeStorage.setItem('sp_spotify_canvas', next ? 'true' : 'false');
  syncSpotifyCanvasUI();
  if (typeof Haptics !== 'undefined' && typeof Haptics.toggle === 'function') {
    Haptics.toggle(next);
  }
  if (typeof MotionArtwork !== 'undefined' && typeof MotionArtwork.syncNowPlayingPlayback === 'function') {
    MotionArtwork.syncNowPlayingPlayback();
  }
  if (typeof showToast === 'function') {
    showToast(next ? 'Spotify Canvas activado' : 'Spotify Canvas desactivado');
  }
}

const spotifyCanvasSwitchEl = document.getElementById('spotifyCanvasSwitch');
if (spotifyCanvasSwitchEl) {
  spotifyCanvasSwitchEl.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleSpotifyCanvas();
  });
}

const spotifyCanvasRowEl = document.getElementById('spotifyCanvasSettingRow');
if (spotifyCanvasRowEl) {
  spotifyCanvasRowEl.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleSpotifyCanvas();
  });
}

syncSpotifyCanvasUI();

function syncLyricFxUI() {
  const isEnabled = state.lyricFxEnabled !== false;
  const sw = document.getElementById('lyricFxSwitch');
  if (sw) {
    sw.classList.toggle('active', isEnabled);
    sw.setAttribute('aria-checked', isEnabled ? 'true' : 'false');
  }
}

function toggleLyricFx() {
  const next = state.lyricFxEnabled === false;
  state.lyricFxEnabled = next;
  safeStorage.setItem('sp_lyric_fx', next ? 'true' : 'false');
  syncLyricFxUI();
  if (typeof Haptics !== 'undefined' && typeof Haptics.toggle === 'function') {
    Haptics.toggle(next);
  }
  if (typeof LyricFx !== 'undefined' && typeof LyricFx.syncPlayback === 'function') {
    LyricFx.syncPlayback();
  }
  if (typeof showToast === 'function') {
    showToast(next ? 'Efectos en letras activados ✨' : 'Efectos en letras desactivados');
  }
}

const lyricFxSwitchEl = document.getElementById('lyricFxSwitch');
if (lyricFxSwitchEl) {
  lyricFxSwitchEl.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleLyricFx();
  });
}

const lyricFxRowEl = document.getElementById('lyricFxSettingRow');
if (lyricFxRowEl) {
  lyricFxRowEl.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleLyricFx();
  });
}

syncLyricFxUI();

// --------------------------------------------------------------------------
// MOBILE NATIVE AUDIO ENGINE SETTINGS (Bitrate & Local Audio Cache)
// --------------------------------------------------------------------------
function formatCacheBytesLabel(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function syncMobileAudioSettingsUI(statusOverride = null) {
  const section = document.getElementById('nativeAudioSettingsSection');
  if (!section) return;
  const available = (typeof hasMobileNativeAudioEngine === 'function' && hasMobileNativeAudioEngine());
  section.hidden = !available;
  if (!available) return;

  const mode = (typeof getMobileAudioQualityMode === 'function') ? getMobileAudioQualityMode() : 'auto';
  const seg = document.getElementById('mobileAudioQualitySegmented');
  if (seg) {
    seg.querySelectorAll('[data-audio-quality]').forEach((btn) => {
      const isAct = btn.getAttribute('data-audio-quality') === mode;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-checked', isAct ? 'true' : 'false');
    });
    if (typeof LiquidGlass !== 'undefined' && typeof LiquidGlass.syncSlidingPills === 'function') {
      LiquidGlass.syncSlidingPills(seg.parentElement || seg);
    }
  }

  let st = statusOverride;
  if (!st && window.SpotiEchoNative && typeof window.SpotiEchoNative.getAudioEngineStatus === 'function') {
    try {
      st = JSON.parse(window.SpotiEchoNative.getAudioEngineStatus());
    } catch (_) { }
  }

  const cacheLabel = document.getElementById('mobileAudioCacheSizeLabel');
  if (cacheLabel && st && typeof st.cacheBytes === 'number') {
    cacheLabel.textContent = formatCacheBytesLabel(st.cacheBytes);
  }

  const desc = document.getElementById('mobileAudioQualityDesc');
  if (desc) {
    const activeKbps = (st && st.bitrate) || ((typeof resolveDesiredMobileBitrate === 'function') ? resolveDesiredMobileBitrate(mode) : 96);
    const metered = (typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.isMetered === 'function') ? NetworkPolicy.isMetered() : false;
    const netHint = metered ? 'datos móviles' : 'Wi-Fi';
    const pendingHint = (st && st.pendingBitrate && st.pendingBitrate !== activeKbps)
      ? ` · cambiará a ${st.pendingBitrate} kbps al pausar`
      : '';
    desc.textContent = `Motor nativo activo: ${activeKbps} kbps (${netHint})${pendingHint}. Las canciones ya escuchadas se reproducen desde caché local (0 MB).`;
  }
}

window.onNativeAudioEngineStatus = (statusObj) => {
  syncMobileAudioSettingsUI(statusObj);
};

const mobileAudioSeg = document.getElementById('mobileAudioQualitySegmented');
if (mobileAudioSeg) {
  mobileAudioSeg.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('[data-audio-quality]') : null;
    if (!btn) return;
    e.stopPropagation();
    const val = btn.getAttribute('data-audio-quality');
    const kbps = (typeof setMobileAudioQualityMode === 'function') ? setMobileAudioQualityMode(val, true) : 96;
    if (typeof showToast === 'function') {
      const label = val === 'auto' ? `Calidad automática (${kbps} kbps ahora)` : `Calidad de audio: ${kbps} kbps`;
      showToast(label);
    }
  });
}

const clearAudioCacheBtn = document.getElementById('clearAudioCacheBtn');
if (clearAudioCacheBtn) {
  clearAudioCacheBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (window.SpotiEchoNative && typeof window.SpotiEchoNative.clearAudioEngineCache === 'function') {
      try {
        const freed = window.SpotiEchoNative.clearAudioEngineCache();
        syncMobileAudioSettingsUI();
        if (typeof showToast === 'function') {
          showToast(`Caché de audio limpiada (${formatCacheBytesLabel(freed)} liberados)`);
        }
      } catch (_) { }
    }
  });
}

syncMobileAudioSettingsUI();

// --------------------------------------------------------------------------
// HAPTIC FEEDBACK CONTROLLER (Calibrated Android PWA Linear Motor Pulses)
// --------------------------------------------------------------------------
function syncHapticsUI() {
  const supported = (typeof Haptics !== 'undefined' && typeof Haptics.isSupported === 'function' && Haptics.isSupported());
  const isEnabled = supported && Haptics.isEnabled();
  const row = document.getElementById('hapticsSettingRow');
  const desc = document.getElementById('hapticsSettingDesc');
  const sw = document.getElementById('hapticsSwitch');
  if (row) row.classList.toggle('is-disabled', !supported);
  if (desc && !supported) {
    desc.textContent = 'Controla la animación de letras y portadas. La respuesta háptica no está disponible en este dispositivo.';
  }
  if (sw) {
    sw.classList.toggle('active', isEnabled);
    sw.classList.toggle('is-disabled', !supported);
    sw.disabled = !supported;
    sw.setAttribute('aria-checked', isEnabled ? 'true' : 'false');
  }
}

function toggleHaptics() {
  if (typeof Haptics === 'undefined' || !Haptics.isSupported()) return;
  const next = !Haptics.isEnabled();
  Haptics.setEnabled(next);
  syncHapticsUI();
  if (next) Haptics.tap();
  if (typeof showToast === 'function') {
    showToast(next ? 'Respuesta háptica activada' : 'Respuesta háptica desactivada');
  }
}

const hapticsSwitchEl = document.getElementById('hapticsSwitch');
if (hapticsSwitchEl) {
  hapticsSwitchEl.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleHaptics();
  });
}

const hapticsRowEl = document.getElementById('hapticsSettingRow');
if (hapticsRowEl) {
  hapticsRowEl.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleHaptics();
  });
}

syncHapticsUI();

// Botón de Login en Landing Page (OAuth 2.0 PKCE)
const landingLoginBtn = document.getElementById('landingLoginBtn');
if (landingLoginBtn) {
  landingLoginBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    startSpotifyPKCELogin();
  });
}

// Cerrar Sesión (Logout)
function logoutUser() {
  safeStorage.removeItem('sp_access_token');
  safeStorage.removeItem('sp_refresh_token');
  safeStorage.removeItem('sp_token_expires_at');
  safeStorage.removeItem('sp_catalog_last_sync_at');
  safeStorage.removeItem(HOME_CACHE_KEY);
  if (typeof LAST_TRACK_CACHE_KEY !== 'undefined') safeStorage.removeItem(LAST_TRACK_CACHE_KEY);
  safeStorage.removeItem(PKCE_VERIFIER_KEY);
  if (typeof EchoRadio !== 'undefined' && typeof EchoRadio.clearOnLogout === 'function') {
    EchoRadio.clearOnLogout();
  }
  if (typeof HomeFeed !== 'undefined' && typeof HomeFeed.clearOnLogout === 'function') {
    HomeFeed.clearOnLogout();
  }
  spotifyAuth.accessToken = '';
  spotifyAuth.refreshToken = '';
  state.isPlaying = false;
  state.isBuffering = false;
  state.bufferingStartedAt = 0;
  state.isCachedPlaceholderTrack = false;
  state.userSelectedDeviceId = null;
  state.pcmFlowing = false;
  state.playingTrackId = null;

  if (webPlayer) {
    try { webPlayer.disconnect(); } catch (e) { }
    webPlayer = null;
  }
  webPlayerDeviceId = null;
  webPlayerTransferredOnce = false;
  webPlayerAudioActivated = false;
  if (typeof resetWebPlayerReadyPromise === 'function') {
    resetWebPlayerReadyPromise();
  }
  spotifyAuth.activeDeviceId = null;
  spotifyAuth.activeDeviceName = '';
  spotifyAuth.activeDeviceType = '';
  state.lastConfirmedApiDeviceId = null;

  const audio = document.getElementById('nativeAudioPlayer');
  if (audio) {
    audio.pause();
    audio.src = '';
  }

  if (spotifyModal) {
    spotifyModal.classList.remove('open');
  }

  const miniEl = document.getElementById('miniPlayer');
  if (miniEl) miniEl.style.display = 'none';

  showToast('Sesión de Spotify cerrada');
  switchScreen('login');
}

const logoutBtn = document.getElementById('logoutBtn');
if (logoutBtn) {
  logoutBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    logoutUser();
  });
}

// --------------------------------------------------------------------------
// ON-SCREEN DIAGNOSTIC LOGGER WIRING (Echo Show 8 / Silk Browser)
// Controlled via Developer Options in Settings (zero logging overhead when disabled)
// --------------------------------------------------------------------------
function syncDevModeUI() {
  const isEnabled = !!state.devModeEnabled;
  const sw = document.getElementById('devModeToggleSwitch');
  if (sw) {
    sw.classList.toggle('active', isEnabled);
    sw.setAttribute('aria-checked', isEnabled ? 'true' : 'false');
  }
  const toggleBtn = document.getElementById('debugLogToggleBtn');
  if (toggleBtn) {
    toggleBtn.classList.toggle('hidden', !isEnabled);
  }
  const panel = document.getElementById('debugLogPanel');
  if (!isEnabled && panel) {
    panel.classList.remove('open');
  }
}

function toggleDevMode() {
  state.devModeEnabled = !state.devModeEnabled;
  safeStorage.setItem('sp_dev_mode', state.devModeEnabled ? 'true' : 'false');
  syncDevModeUI();
  if (state.devModeEnabled) {
    if (typeof uiLog === 'function') {
      uiLog('DEV', `Opciones de desarrollador activadas | viewport=${window.innerWidth}x${window.innerHeight} | fs=${isFullscreenActive()} | dpr=${window.devicePixelRatio || 1} | scale=${(window._echoViewportScale || 1).toFixed(2)}`);
    }
  } else {
    if (Array.isArray(window._echoLogs)) window._echoLogs.length = 0;
    if (fpsReadoutSpan) fpsReadoutSpan.textContent = '🐞 Logs';
  }
}

const devSwitch = document.getElementById('devModeToggleSwitch');
if (devSwitch) {
  devSwitch.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleDevMode();
  });
}

const devRow = document.getElementById('devModeSettingRow');
if (devRow) {
  devRow.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleDevMode();
  });
}

// Inicializar estado de opciones de desarrollador
syncDevModeUI();

function syncLitePerfUI() {
  const isEnabled = Boolean(state.litePerfMode);
  isLowHwTier = isEnabled;
  if (typeof document !== 'undefined' && document.body) {
    document.body.classList.toggle('hw-tier-low', isEnabled);
  }
  const sw = document.getElementById('litePerfToggleSwitch');
  if (sw) {
    sw.classList.toggle('active', isEnabled);
    sw.setAttribute('aria-checked', isEnabled ? 'true' : 'false');
  }
  const desc = document.getElementById('litePerfSettingDesc');
  if (desc && typeof isDetectedLowHwTier !== 'undefined' && isDetectedLowHwTier) {
    desc.textContent = isEnabled
      ? 'Activo automáticamente para mejorar la fluidez en este dispositivo.'
      : 'El modo ligero reduce los efectos visuales para mejorar la fluidez.';
  }
}

function toggleLitePerfMode() {
  state.litePerfMode = !state.litePerfMode;
  isLowHwTier = state.litePerfMode;
  safeStorage.setItem('sp_lite_perf_mode', state.litePerfMode ? 'true' : 'false');
  syncLitePerfUI();
  if (typeof LiquidGlass !== 'undefined' && typeof LiquidGlass.refreshAutoMode === 'function') {
    LiquidGlass.refreshAutoMode();
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('spotiecho:lite-mode-changed', { detail: { enabled: state.litePerfMode } }));
  }
  if (typeof uiLog === 'function') {
    uiLog('PERF', `Modo ligero ${state.litePerfMode ? 'activado' : 'desactivado'}`);
  }
}

const litePerfSwitch = document.getElementById('litePerfToggleSwitch');
if (litePerfSwitch) {
  litePerfSwitch.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleLitePerfMode();
  });
}

const litePerfRow = document.getElementById('litePerfSettingRow');
if (litePerfRow) {
  litePerfRow.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleLitePerfMode();
  });
}

syncLitePerfUI();

(function initOnScreenDiagnosticLogger() {
  const toggleBtn = document.getElementById('debugLogToggleBtn');
  const panel = document.getElementById('debugLogPanel');
  const copyBtn = document.getElementById('debugLogCopyBtn');
  const downloadBtn = document.getElementById('debugLogDownloadBtn');
  const pauseBtn = document.getElementById('debugLogPauseBtn');
  const clearBtn = document.getElementById('debugLogClearBtn');
  const closeBtn = document.getElementById('debugLogCloseBtn');

  if (toggleBtn && panel) {
    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      panel.classList.toggle('open');
      if (panel.classList.contains('open') && typeof renderDebugLogEntries === 'function') {
        renderDebugLogEntries();
      }
    });
  }
  if (closeBtn && panel) {
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      panel.classList.remove('open');
    });
  }
  if (copyBtn) {
    copyBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (typeof AppLogs === 'undefined' || typeof AppLogs.copy !== 'function') return;
      const ok = await AppLogs.copy(false);
      const prev = copyBtn.textContent;
      copyBtn.textContent = ok ? '✓ Copiado' : 'Error';
      setTimeout(() => { copyBtn.textContent = prev; }, 1400);
    });
  }
  if (downloadBtn) {
    downloadBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof AppLogs !== 'undefined' && typeof AppLogs.download === 'function') {
        AppLogs.download(false);
      }
    });
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof AppLogs !== 'undefined' && typeof AppLogs.clear === 'function') {
        AppLogs.clear();
      } else {
        if (Array.isArray(window._echoLogs)) window._echoLogs.length = 0;
        if (typeof renderDebugLogEntries === 'function') renderDebugLogEntries();
      }
    });
  }
  if (pauseBtn) {
    pauseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      window._echoLogsPaused = !window._echoLogsPaused;
      pauseBtn.classList.toggle('active', window._echoLogsPaused);
      pauseBtn.textContent = window._echoLogsPaused ? 'Reanudar' : 'Pausar';
      if (!window._echoLogsPaused && typeof renderDebugLogEntries === 'function') {
        renderDebugLogEntries();
      }
    });
  }

  // Registrar toques/clics globales SOLO si las opciones de desarrollador están habilitadas
  document.addEventListener('click', (e) => {
    if (!state.devModeEnabled) return;
    if (e.target && e.target.closest && e.target.closest('#debugLogPanel, #debugLogToggleBtn')) return;
    const btn = e.target && e.target.closest ? e.target.closest('button, [data-open-entity], [data-nav], .artist-track-item, .track-row, .album-artist-link') : null;
    if (btn && typeof uiLog === 'function') {
      const id = btn.id ? `#${btn.id}` : (btn.getAttribute('data-open-entity') || btn.getAttribute('data-nav') || btn.className.split(' ')[0] || btn.tagName);
      uiLog('TOUCH', `click en ${id} (y=${Math.round(e.clientY)}, fs=${isFullscreenActive()})`);
    }
  }, true);

  if (state.devModeEnabled && typeof uiLog === 'function') {
    uiLog('BOOT', `App v4.0 lista | viewport=${window.innerWidth}x${window.innerHeight} | fs=${isFullscreenActive()} | dpr=${window.devicePixelRatio || 1} | scale=${(window._echoViewportScale || 1).toFixed(2)}`);
  }
})();

// ============================================================================
// PWA SERVICE WORKER + DISPLAY-MODE FULLSCREEN + LANDSCAPE EN MÓVIL
// ============================================================================
(function initPwaAndFullscreen() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch((err) => {
        console.warn('[PWA SW]', err);
      });
    });
  }

  // Sync Settings switch immediately at boot (auto-ON & locked when running as PWA)
  syncFullscreenSwitchUI();

  // Keep UI in sync if display-mode changes dynamically (e.g. PWA install/window transition)
  if (typeof window.matchMedia === 'function') {
    ['(display-mode: fullscreen)', '(display-mode: standalone)'].forEach((query) => {
      const mql = window.matchMedia(query);
      if (mql && typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', syncFullscreenSwitchUI);
      } else if (mql && typeof mql.addListener === 'function') {
        mql.addListener(syncFullscreenSwitchUI);
      }
    });
  }

  const syncViewportOnOrientation = () => {
    if (typeof isTextInputFocused !== 'function' || !isTextInputFocused()) {
      if (typeof scheduleFitViewport === 'function') {
        scheduleFitViewport();
      } else if (typeof fitViewport === 'function') {
        fitViewport();
      }
    }
  };

  if (typeof Viewport !== 'undefined' && typeof Viewport.onChange === 'function') {
    Viewport.onChange(() => {
      syncFullscreenSwitchUI();
    });
  }

  // En modo PWA instalada (standalone / fullscreen) o Echo Show nativo:
  // - En standalone, el sistema administra las barras nativas sin invocar DOM fullscreen.
  // - En PWA display-mode: fullscreen, Android WebAPK a veces pierde el modo inmersivo al volver
  //   de segundo plano; re-engancharlo en el primer toque elimina la franja superior sin tener que deslizar la barra.
  if (isFullscreenManagedByHost()) {
    syncViewportOnOrientation();
    let needsPwaFullscreenReengage = false;
    const isPwaFullscreenMode = () => Boolean(
      typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: fullscreen)').matches
    );
    const isEditableEl = (target) => Boolean(
      target && typeof target.closest === 'function' &&
      target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
    );

    const tryReengagePwaFullscreen = (e) => {
      if (!needsPwaFullscreenReengage || !isPwaFullscreenMode()) return;
      if (e && isEditableEl(e.target)) return;
      if (typeof isTextInputFocused === 'function' && isTextInputFocused()) return;
      needsPwaFullscreenReengage = false;

      if (isDomFullscreenActive()) {
        syncViewportOnOrientation();
        return;
      }
      const root = document.documentElement;
      const req = root.requestFullscreen
        ? root.requestFullscreen({ navigationUI: 'hide' }).catch(() => root.requestFullscreen())
        : (root.webkitRequestFullscreen ? Promise.resolve(root.webkitRequestFullscreen()) : null);
      if (req && typeof req.then === 'function') {
        req.then(() => {
          syncViewportOnOrientation();
          if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor(true);
        }).catch(() => { });
      }
    };

    const onPwaResume = () => {
      syncFullscreenSwitchUI();
      syncViewportOnOrientation();
      if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor(true);
      if (isPwaFullscreenMode()) {
        needsPwaFullscreenReengage = true;
      }
    };
    document.addEventListener('pointerdown', tryReengagePwaFullscreen, { capture: true, passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') onPwaResume();
    });
    window.addEventListener('focus', onPwaResume);
    return;
  }

  // En navegador estándar (Silk Browser / Chrome en landscape), usar auto-fullscreen en el primer gesto.
  // En modo móvil retrato, respetar la barra de estado y navegación del teléfono sin forzar DOM fullscreen.
  let needsAutoFullscreen = true;
  const armAutoFullscreen = () => {
    if (userManuallyExitedFullscreen) return;
    if (isDomFullscreenActive()) return;
    if (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait()) return;
    needsAutoFullscreen = true;
  };

  const isEditableTarget = (target) => {
    if (!target || typeof target.closest !== 'function') return false;
    return Boolean(target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]'));
  };

  const requestAutoFullscreen = (e) => {
    if (!needsAutoFullscreen || userManuallyExitedFullscreen) return;
    if (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait()) return;
    // Don't hijack clicks on the manual fullscreen toggle in Settings or text inputs (virtual keyboard)
    if (e && e.target && e.target.closest && e.target.closest('#fullscreenSettingRow, #fullscreenToggleSwitch, #fullscreenBtn')) {
      return;
    }
    if ((e && isEditableTarget(e.target)) || (typeof isTextInputFocused === 'function' && isTextInputFocused())) {
      return;
    }
    needsAutoFullscreen = false;

    if (isDomFullscreenActive()) {
      syncViewportOnOrientation();
      return;
    }

    const root = document.documentElement;
    const req = root.requestFullscreen
      ? root.requestFullscreen({ navigationUI: 'hide' }).catch(() => root.requestFullscreen())
      : (root.webkitRequestFullscreen ? Promise.resolve(root.webkitRequestFullscreen()) : null);

    if (req && typeof req.then === 'function') {
      req.then(syncViewportOnOrientation).catch(() => { });
    }
  };

  document.addEventListener('pointerdown', requestAutoFullscreen, { capture: true, passive: true });
  document.addEventListener('keydown', requestAutoFullscreen, { capture: true, passive: true });

  // Re-calibrate viewport & re-arm sticky fullscreen whenever returning from phone lock / app switch
  const onResumeApp = () => {
    if (typeof isTextInputFocused === 'function' && isTextInputFocused()) return;
    syncViewportOnOrientation();
    armAutoFullscreen();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') onResumeApp();
  });
  window.addEventListener('focus', onResumeApp);
  document.addEventListener('fullscreenchange', () => {
    if (!isDomFullscreenActive() && !userManuallyExitedFullscreen && (typeof isTextInputFocused !== 'function' || !isTextInputFocused())) {
      armAutoFullscreen();
    }
  });
  document.addEventListener('focusout', () => {
    setTimeout(() => {
      if (!isDomFullscreenActive() && !userManuallyExitedFullscreen && (typeof isTextInputFocused !== 'function' || !isTextInputFocused())) {
        armAutoFullscreen();
      }
    }, 180);
  });
})();

// ============================================================================
// SILK BROWSER / PWA UPDATE DETECTOR (0-Byte HEAD/ETag + Event-Driven + 1-Tap Reload)
// ============================================================================
(function initSilkUpdateController() {
  const versionMeta = document.querySelector('meta[name="app-version"]');
  const buildMeta = document.querySelector('meta[name="app-build"]');
  const currentBuild = buildMeta ? (buildMeta.getAttribute('content') || '').trim() : '';
  const currentVersion = (versionMeta ? (versionMeta.getAttribute('content') || '').trim() : '') || '';
  const buildLabel = document.getElementById('appBuildVersionLabel');
  const btnLabel = document.getElementById('appUpdateBtnLabel');
  const forceUpdateBtn = document.getElementById('forceUpdateAppBtn');

  let isReloading = false;
  let isChecking = false;
  let baselineSignature = '';
  let availableBuild = '';
  let availableInfo = null; // { version, build, title, notes[] }
  let status = 'idle'; // 'idle' | 'checking' | 'up_to_date' | 'available'
  let lastCheckAt = 0;
  let idlePollTimer = null;
  let toastShownForBuild = '';

  function formatShortBuild(buildStr) {
    if (!buildStr) return '';
    const idx = buildStr.lastIndexOf('-');
    return idx >= 0 ? `b${buildStr.slice(idx + 1)}` : buildStr;
  }

  function displayVersion(verStr, buildStr) {
    if (verStr) return `v${verStr}`;
    return formatShortBuild(buildStr);
  }

  function ensureProfileUpdateDots() {
    document.querySelectorAll('.profile-btn').forEach((btn) => {
      if (!btn.querySelector('.profile-update-dot')) {
        const dot = document.createElement('span');
        dot.className = 'profile-update-dot';
        dot.setAttribute('aria-hidden', 'true');
        btn.appendChild(dot);
      }
    });
  }

  async function fetchReleaseNotes() {
    try {
      const res = await fetch(`./version.json?_=${Date.now()}`, { cache: 'no-store' });
      if (!res || !res.ok) return null;
      const data = await res.json();
      if (!data || typeof data !== 'object') return null;
      return {
        version: String(data.version || '').trim(),
        build: String(data.build || '').trim(),
        title: String(data.title || '').trim(),
        notes: Array.isArray(data.notes) ? data.notes.map(n => String(n || '').trim()).filter(Boolean).slice(0, 5) : []
      };
    } catch (_) {
      return null;
    }
  }

  function showUpdatingOverlay(targetLabel, opts = {}) {
    let overlay = document.getElementById('appUpdatingOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'appUpdatingOverlay';
      overlay.className = 'ota-updating-overlay';
      overlay.setAttribute('role', 'status');
      overlay.setAttribute('aria-live', 'polite');
      overlay.innerHTML = `
        <p class="ota-updating-title" id="otaUpdatingTitle"></p>
        <div class="ota-progress-track"><div class="ota-progress-bar" id="otaProgressBar"></div></div>
      `;
      document.body.appendChild(overlay);
    }
    const titleEl = overlay.querySelector('#otaUpdatingTitle');
    const barEl = overlay.querySelector('#otaProgressBar');
    if (titleEl) {
      if (opts && typeof opts.customTitle === 'string' && opts.customTitle) {
        titleEl.textContent = opts.customTitle;
      } else {
        titleEl.textContent = targetLabel ? `Actualizando a ${targetLabel}…` : 'Actualizando SpotiEcho…';
      }
    }
    const manualPct = opts && typeof opts.pct === 'number' ? Math.max(4, Math.min(100, opts.pct)) : null;
    if (barEl) {
      barEl.style.width = manualPct !== null ? `${manualPct}%` : '22%';
    }
    requestAnimationFrame(() => {
      overlay.classList.add('is-open');
      if (barEl && manualPct === null) {
        setTimeout(() => { barEl.style.width = '68%'; }, 90);
        setTimeout(() => { barEl.style.width = '92%'; }, 320);
      }
    });
  }

  function hideUpdatingOverlay() {
    const overlay = document.getElementById('appUpdatingOverlay');
    if (overlay) overlay.classList.remove('is-open');
  }

  let pendingSheetConfirm = null;

  function closeUpdateSheet() {
    const sheet = document.getElementById('appUpdateSheet');
    if (sheet) sheet.classList.remove('is-open');
  }

  const updateBadgeEl = document.getElementById('appUpdateBadge');
  const updateSpinnerEl = document.getElementById('appUpdateSpinner');
  let upToDateFlashTimer = null;
  let showUpToDateFlash = false;
  let pendingNativeOtaCheck = null;
  let manualCheckInFlight = false;

  function triggerUpToDateFlash() {
    showUpToDateFlash = true;
    renderUpdateUI();
    if (upToDateFlashTimer) clearTimeout(upToDateFlashTimer);
    upToDateFlashTimer = setTimeout(() => {
      showUpToDateFlash = false;
      upToDateFlashTimer = null;
      renderUpdateUI();
    }, 3400);
  }

  function resolvePendingNativeOtaCheck(nextStatus) {
    if (!pendingNativeOtaCheck) return;
    const pending = pendingNativeOtaCheck;
    pendingNativeOtaCheck = null;
    clearTimeout(pending.timer);
    pending.resolve({ status: nextStatus || status, currentBuild, availableBuild });
  }

  function openUpdateSheet(info, mode = 'web') {
    const isApk = mode === 'apk';
    const apkState = getNativeApkStateSafe();
    const verLabel = isApk
      ? (info && info.version ? `v${info.version}` : '')
      : displayVersion(info && info.version, (info && info.build) || availableBuild);
    const fromVerLabel = isApk
      ? (apkState && apkState.currentVersion ? `v${apkState.currentVersion}` : '')
      : displayVersion(currentVersion, currentBuild);
    const versionJump = (fromVerLabel && verLabel && fromVerLabel !== verLabel)
      ? `${fromVerLabel} → ${verLabel}`
      : (verLabel || '');

    let sheet = document.getElementById('appUpdateSheet');
    if (!sheet) {
      sheet = document.createElement('div');
      sheet.id = 'appUpdateSheet';
      sheet.className = 'ota-sheet-backdrop';
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-modal', 'true');
      sheet.innerHTML = `
        <div class="ota-sheet-card">
          <div class="ota-sheet-eyebrow" id="otaSheetEyebrow"></div>
          <h3 class="ota-sheet-title" id="otaSheetTitle"></h3>
          <p class="ota-sheet-subtitle" id="otaSheetSubtitle"></p>
          <ul class="ota-sheet-notes" id="otaSheetNotes"></ul>
          <div class="ota-sheet-actions">
            <button type="button" class="ota-btn-primary" id="otaSheetConfirmBtn">Actualizar ahora</button>
            <button type="button" class="ota-btn-secondary" id="otaSheetDismissBtn">Ahora no</button>
          </div>
        </div>
      `;
      document.body.appendChild(sheet);
      sheet.addEventListener('click', (ev) => {
        if (ev.target === sheet) closeUpdateSheet();
      });
      sheet.querySelector('#otaSheetDismissBtn').addEventListener('click', closeUpdateSheet);
      sheet.querySelector('#otaSheetConfirmBtn').addEventListener('click', () => {
        if (typeof Haptics !== 'undefined' && Haptics.medium) Haptics.medium();
        closeUpdateSheet();
        if (typeof pendingSheetConfirm === 'function') {
          pendingSheetConfirm();
        }
      });
    }

    pendingSheetConfirm = isApk
      ? () => {
        if (window.NativeApkUpdater && typeof window.NativeApkUpdater.download === 'function') {
          window.NativeApkUpdater.download();
        }
      }
      : () => {
        forceHardReloadApp(availableBuild || String(Date.now()), verLabel);
      };

    const canInAppApk = Boolean(window.SpotiEchoNative && typeof window.SpotiEchoNative.downloadAndInstallApk === 'function');
    const confirmBtn = sheet.querySelector('#otaSheetConfirmBtn');
    if (confirmBtn) {
      confirmBtn.textContent = isApk
        ? (canInAppApk ? 'Descargar e instalar' : 'Descargar actualización')
        : 'Actualizar ahora';
    }
    sheet.querySelector('#otaSheetEyebrow').textContent = isApk
      ? (versionJump ? `Actualización de la app · ${versionJump}` : 'Actualización de la app')
      : (versionJump ? `Actualización rápida · ${versionJump}` : 'Actualización rápida');
    sheet.querySelector('#otaSheetTitle').textContent = (info && info.title) || (isApk ? 'Nueva versión lista para instalar' : 'Hay una nueva versión disponible');
    sheet.querySelector('#otaSheetSubtitle').textContent = isApk
      ? (canInAppApk
        ? 'Se descarga e instala aquí mismo sin salir de SpotiEcho.'
        : 'Se abrirá la descarga directa de la nueva versión.')
      : 'Tarda unos 2 segundos y tu música seguirá exactamente donde la dejaste.';
    const notesEl = sheet.querySelector('#otaSheetNotes');
    notesEl.innerHTML = '';
    const notes = (info && Array.isArray(info.notes) && info.notes.length > 0)
      ? info.notes
      : [isApk ? 'Incluye mejoras del motor de audio nativo y la última interfaz' : 'Mejoras de diseño, rendimiento y estabilidad'];
    notes.forEach((line) => {
      const li = document.createElement('li');
      li.textContent = line;
      notesEl.appendChild(li);
    });
    requestAnimationFrame(() => sheet.classList.add('is-open'));
  }

  function getNativeApkStateSafe() {
    try {
      if (window.NativeApkUpdater && typeof window.NativeApkUpdater.getState === 'function') {
        return window.NativeApkUpdater.getState();
      }
    } catch (_) { }
    return null;
  }

  function renderUpdateUI() {
    const apk = getNativeApkStateSafe();
    const hasApkUpdate = Boolean(apk && apk.hasUpdate);
    const isApkDownloading = Boolean(apk && (apk.installState === 'downloading' || apk.installState === 'installing'));
    const isApkChecking = Boolean(apk && apk.checking);
    const hasWebUpdate = Boolean(availableBuild && availableBuild !== currentBuild);
    const hasUpdate = hasApkUpdate || hasWebUpdate;
    const isActivelyChecking = !hasUpdate && !isApkDownloading && (manualCheckInFlight || status === 'checking' || isApkChecking);

    if (document.body) {
      document.body.classList.toggle('has-app-update', hasUpdate);
    }
    if (hasUpdate) {
      showUpToDateFlash = false;
      ensureProfileUpdateDots();
    }

    if (forceUpdateBtn) {
      forceUpdateBtn.classList.toggle('has-update', hasUpdate && !isApkDownloading);
      forceUpdateBtn.classList.toggle('is-checking', isApkDownloading || isActivelyChecking);
      forceUpdateBtn.classList.toggle('is-up-to-date', !hasUpdate && !isActivelyChecking && !isApkDownloading && showUpToDateFlash);
    }

    if (updateBadgeEl) {
      updateBadgeEl.hidden = !(hasUpdate && !isApkDownloading);
    }

    if (updateSpinnerEl) {
      updateSpinnerEl.hidden = !isActivelyChecking;
    }

    if (btnLabel) {
      if (isApkDownloading) {
        btnLabel.textContent = apk.installState === 'installing' ? 'Instalando actualización…' : 'Descargando actualización…';
      } else if (hasUpdate) {
        btnLabel.textContent = 'Actualización disponible';
      } else if (isActivelyChecking) {
        btnLabel.textContent = 'Buscando actualización…';
      } else if (showUpToDateFlash) {
        btnLabel.textContent = 'SpotiEcho está al día';
      } else {
        btnLabel.textContent = 'Actualización de software';
      }
    }

    if (buildLabel) {
      if (isApkDownloading) {
        buildLabel.textContent = apk.installState === 'installing'
          ? 'Abriendo…'
          : (apk.installPct > 0 ? `${apk.installPct}%` : 'Conectando…');
      } else if (hasApkUpdate) {
        buildLabel.textContent = `v${apk.latestVersion}`;
      } else if (hasWebUpdate) {
        const nextVer = (availableInfo && availableInfo.version) ? `v${availableInfo.version}` : formatShortBuild(availableBuild);
        buildLabel.textContent = nextVer;
      } else if (isActivelyChecking) {
        buildLabel.textContent = '';
      } else if (showUpToDateFlash) {
        buildLabel.textContent = 'Al día ✓';
      } else {
        const webVer = displayVersion(currentVersion, currentBuild);
        if (apk && apk.currentVersion) {
          buildLabel.textContent = `${webVer} · APK v${apk.currentVersion}`;
        } else {
          buildLabel.textContent = webVer;
        }
      }
    }
  }

  // Subtle post-update confirmation toast (once per version)
  try {
    const seenKey = 'sp_last_seen_version';
    const curVerId = currentVersion || currentBuild;
    const prevVerId = localStorage.getItem(seenKey);
    if (curVerId && prevVerId && prevVerId !== curVerId) {
      setTimeout(() => {
        if (typeof showToast === 'function') {
          showToast(`Ya tienes SpotiEcho ${displayVersion(currentVersion, currentBuild)}`, true);
        }
      }, 1200);
    }
    if (curVerId) localStorage.setItem(seenKey, curVerId);
  } catch (_) { }

  renderUpdateUI();

  async function forceHardReloadApp(tag, verLabel = '') {
    if (isReloading) return;
    isReloading = true;
    showUpdatingOverlay(verLabel || ((availableInfo && availableInfo.version) ? `v${availableInfo.version}` : ''));
    await new Promise((r) => setTimeout(r, 380));
    // Save active track & position so the new Web Playback SDK device auto-resumes after update reload
    try {
      if (typeof state !== 'undefined' && state.isPlaying && state.playingTrackUri) {
        const snap = {
          uri: state.playingTrackUri,
          title: state.playingTrackTitle || '',
          posMs: Math.max(0, Math.round((state.currentTimeSec || 0) * 1000)),
          ts: Date.now()
        };
        sessionStorage.setItem('sp_ota_resume_track', JSON.stringify(snap));
      }
    } catch (_) { }
    // Clear cached index.html entries so native OTA reload never serves stale ?v=... script tags
    try {
      if ('caches' in window && typeof caches.keys === 'function') {
        const keys = await caches.keys();
        await Promise.all(keys.map(async (k) => {
          const c = await caches.open(k);
          const reqs = await c.keys();
          await Promise.all(
            reqs
              .filter(r => {
                try {
                  const p = new URL(r.url).pathname;
                  return p.endsWith('/') || p.endsWith('/index.html');
                } catch (_) {
                  return false;
                }
              })
              .map(r => c.delete(r))
          );
        }));
      }
    } catch (_) { }
    // In Native APK with local OTA bundle: swap directly to downloaded OTA without clearing offline shell!
    if (typeof window !== 'undefined' && window.SpotiEchoNative && typeof window.SpotiEchoNative.applyOtaUpdate === 'function') {
      try {
        window.SpotiEchoNative.applyOtaUpdate();
        return;
      } catch (_) { }
    }
    // Never wipe caches if offline (prevents black screen on poor cellular networks)
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      isReloading = false;
      if (typeof showToast === 'function') showToast('Sin conexión: no se pudo actualizar ahora', false);
      return;
    }
    try {
      if ('serviceWorker' in navigator && typeof navigator.serviceWorker.getRegistrations === 'function') {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.update().catch(() => { })));
      }
    } catch (e) { }
    const bust = encodeURIComponent(tag || availableBuild || String(Date.now()));
    window.location.replace(`${window.location.pathname}?r=${bust}`);
  }

  if (forceUpdateBtn) {
    forceUpdateBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (manualCheckInFlight) return;
      if (typeof Haptics !== 'undefined' && Haptics.selection) Haptics.selection();
      const apk = getNativeApkStateSafe();
      if (apk && (apk.installState === 'downloading' || apk.installState === 'installing')) {
        if (typeof showToast === 'function') {
          showToast(apk.installState === 'installing' ? 'Abriendo instalador…' : `Descargando actualización (${apk.installPct || 0}%)…`, true);
        }
        return;
      }
      if (apk && apk.hasUpdate) {
        openUpdateSheet(apk.releaseInfo || { version: apk.latestVersion }, 'apk');
        return;
      }
      const hasUpdate = Boolean(availableBuild && availableBuild !== currentBuild);
      if (hasUpdate) {
        if (!availableInfo) {
          availableInfo = await fetchReleaseNotes();
          renderUpdateUI();
        }
        openUpdateSheet(availableInfo, 'web');
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        if (typeof showToast === 'function') {
          showToast('Sin conexión · Conéctate para buscar actualizaciones', false);
        }
        return;
      }

      manualCheckInFlight = true;
      showUpToDateFlash = false;
      renderUpdateUI();
      try {
        const checks = [checkForRemoteAppUpdate({ force: true, allowAutoReload: false })];
        if (window.NativeApkUpdater && typeof window.NativeApkUpdater.checkNow === 'function') {
          checks.push(window.NativeApkUpdater.checkNow(true));
        }
        const [res] = await Promise.all(checks);
        const apkAfter = getNativeApkStateSafe();
        if (apkAfter && apkAfter.hasUpdate) {
          if (typeof Haptics !== 'undefined' && Haptics.success) Haptics.success();
          openUpdateSheet(apkAfter.releaseInfo || { version: apkAfter.latestVersion }, 'apk');
          return;
        }
        const detectedBuild = (res && res.availableBuild) || availableBuild;
        if (detectedBuild && detectedBuild !== currentBuild) {
          if (typeof Haptics !== 'undefined' && Haptics.success) Haptics.success();
          if (!availableInfo) {
            availableInfo = await fetchReleaseNotes();
            renderUpdateUI();
          }
          openUpdateSheet(availableInfo, 'web');
        } else {
          if (typeof Haptics !== 'undefined' && Haptics.light) Haptics.light();
          triggerUpToDateFlash();
        }
      } finally {
        manualCheckInFlight = false;
        renderUpdateUI();
      }
    });
  }

  if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') {
    window.AppUpdater = {
      checkNow: () => Promise.resolve({ status, currentBuild, availableBuild }),
      getStatus: () => ({ status, currentBuild, availableBuild }),
      forceUpdate: () => forceHardReloadApp(String(Date.now()))
    };
    return;
  }

  function scheduleIdle(fn) {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => fn(), { timeout: 2500 });
    } else {
      setTimeout(fn, 60);
    }
  }

  function stopBackgroundPolling() {
    if (idlePollTimer) {
      clearInterval(idlePollTimer);
      idlePollTimer = null;
    }
  }

  async function checkForRemoteAppUpdate(opts = {}) {
    const force = Boolean(opts && opts.force);
    const allowAutoReload = Boolean(opts && opts.allowAutoReload);
    if (!currentBuild || isReloading) {
      return { status, currentBuild, availableBuild };
    }
    if (availableBuild && availableBuild !== currentBuild) {
      renderUpdateUI();
      return { status: 'available', currentBuild, availableBuild };
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { status, currentBuild, availableBuild };
    }

    // In Native APK with local OTA engine: await real Java completion instead of returning early!
    if (typeof window !== 'undefined' && window.SpotiEchoNative && typeof window.SpotiEchoNative.checkOtaUpdate === 'function') {
      if (pendingNativeOtaCheck) {
        return pendingNativeOtaCheck.promise;
      }
      const now = Date.now();
      if (!force && (now - lastCheckAt) < 45000) {
        return { status, currentBuild, availableBuild };
      }
      lastCheckAt = now;
      if (force) {
        status = 'checking';
        renderUpdateUI();
      }
      const promise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (pendingNativeOtaCheck && pendingNativeOtaCheck.resolve === resolve) {
            pendingNativeOtaCheck = null;
            if (status === 'checking') {
              status = availableBuild ? 'available' : 'up_to_date';
              renderUpdateUI();
            }
            resolve({ status, currentBuild, availableBuild });
          }
        }, 16000);
        pendingNativeOtaCheck = { resolve, timer, promise: null };
      });
      if (pendingNativeOtaCheck) pendingNativeOtaCheck.promise = promise;
      try {
        window.SpotiEchoNative.checkOtaUpdate(Boolean(force));
      } catch (_) {
        resolvePendingNativeOtaCheck('idle');
      }
      return promise;
    }

    if (isChecking) {
      return { status, currentBuild, availableBuild };
    }
    const now = Date.now();
    if (!force && (now - lastCheckAt) < 45000) {
      return { status, currentBuild, availableBuild };
    }

    lastCheckAt = now;
    isChecking = true;
    if (force) {
      status = 'checking';
      renderUpdateUI();
    }

    try {
      // Step 1: Ultra-lightweight 0-byte HEAD request to check ETag / Last-Modified
      let sig = '';
      try {
        const headRes = await fetch(`./index.html?_=${now}`, {
          method: 'HEAD',
          cache: 'no-store',
          priority: 'low'
        });
        if (headRes && headRes.ok) {
          const etag = headRes.headers.get('etag') || '';
          const lastMod = headRes.headers.get('last-modified') || '';
          sig = (etag || lastMod) ? `${etag}|${lastMod}` : '';
        }
      } catch (_) {
        // Fallback to GET below if server/proxy disallows HEAD
      }

      // If server signature matches baseline -> 0 bytes downloaded, 0 HTML parsed!
      if (baselineSignature && sig && sig === baselineSignature) {
        status = 'up_to_date';
        renderUpdateUI();
        return { status, currentBuild, availableBuild };
      }

      // Step 2: Only fetch HTML on first baseline check or when ETag/Last-Modified changed
      const res = await fetch(`./index.html?_=${now}`, { cache: 'no-store', priority: 'low' });
      if (!res || !res.ok) {
        status = 'idle';
        renderUpdateUI();
        return { status, currentBuild, availableBuild };
      }
      if (!sig) {
        const etag = res.headers.get('etag') || '';
        const lastMod = res.headers.get('last-modified') || '';
        sig = (etag || lastMod) ? `${etag}|${lastMod}` : '';
      }

      const html = await res.text();
      const match = html.match(/<meta[^>]+name=["']app-build["'][^>]+content=["']([^"']+)["']/i);
      const remoteBuild = match ? match[1].trim() : '';

      if (!remoteBuild || remoteBuild === currentBuild) {
        if (sig) baselineSignature = sig;
        status = 'up_to_date';
        renderUpdateUI();
        return { status, currentBuild, availableBuild };
      }

      // New build detected! Stop all further polling immediately.
      availableBuild = remoteBuild;
      status = 'available';
      stopBackgroundPolling();
      renderUpdateUI();

      let alreadyAutoReloaded = false;
      try {
        alreadyAutoReloaded = sessionStorage.getItem('sp_auto_reloaded_build') === remoteBuild;
      } catch (e) { }

      const isSettingsOpen = Boolean(typeof state !== 'undefined' && state.activeScreen === 'settings');

      if (allowAutoReload && !state.isPlaying && !isSettingsOpen && !alreadyAutoReloaded) {
        try {
          sessionStorage.setItem('sp_auto_reloaded_build', remoteBuild);
        } catch (e) { }
        forceHardReloadApp(remoteBuild);
      } else if (toastShownForBuild !== remoteBuild && typeof showToast === 'function') {
        toastShownForBuild = remoteBuild;
        fetchReleaseNotes().then((notes) => {
          if (notes) {
            availableInfo = notes;
            renderUpdateUI();
          }
          const lbl = displayVersion(notes && notes.version, remoteBuild);
          showToast(`Actualización disponible (${lbl})`, true);
        });
      }

      return { status, currentBuild, availableBuild };
    } catch (e) {
      status = availableBuild ? 'available' : 'idle';
      renderUpdateUI();
      return { status, currentBuild, availableBuild };
    } finally {
      isChecking = false;
    }
  }

  // Native APK OTA callback: triggered when OtaBundleManager finishes staging a newer GitHub Pages build
  window.onNativeOtaReady = (remoteBuild) => {
    const cleanBuild = String(remoteBuild || '').trim();
    if (!cleanBuild || cleanBuild === currentBuild) {
      status = 'up_to_date';
      renderUpdateUI();
      resolvePendingNativeOtaCheck('up_to_date');
      return;
    }
    availableBuild = cleanBuild;
    status = 'available';
    stopBackgroundPolling();
    renderUpdateUI();
    resolvePendingNativeOtaCheck('available');
    fetchReleaseNotes().then((notes) => {
      if (notes) {
        availableInfo = notes;
        renderUpdateUI();
      }
      if (!manualCheckInFlight && toastShownForBuild !== cleanBuild && typeof showToast === 'function') {
        toastShownForBuild = cleanBuild;
        const lbl = displayVersion(notes && notes.version, cleanBuild);
        showToast(`Actualización disponible (${lbl})`, true);
      }
    });
  };

  window.onNativeOtaStatus = (stateStr) => {
    if (stateStr === 'up_to_date' && !availableBuild) {
      status = 'up_to_date';
      renderUpdateUI();
      resolvePendingNativeOtaCheck('up_to_date');
    } else if (stateStr === 'idle' && !availableBuild) {
      status = 'idle';
      renderUpdateUI();
      resolvePendingNativeOtaCheck('idle');
    } else if (stateStr === 'checking' && !availableBuild) {
      status = 'checking';
      renderUpdateUI();
    }
  };

  // Expose API so Settings modal and NativeApkUpdater share one unified flow
  window.AppUpdater = {
    checkNow: (opts) => {
      if (window.NativeApkUpdater && typeof window.NativeApkUpdater.checkNow === 'function') {
        window.NativeApkUpdater.checkNow(false);
      }
      return checkForRemoteAppUpdate(opts);
    },
    getStatus: () => ({ status, currentBuild, availableBuild }),
    forceUpdate: () => forceHardReloadApp(availableBuild || String(Date.now())),
    syncUnifiedUI: () => renderUpdateUI(),
    showProgressOverlay: (title, pct) => showUpdatingOverlay('', { customTitle: title, pct }),
    hideProgressOverlay: () => hideUpdatingOverlay()
  };

  // 1. Initial boot check (non-blocking, idle)
  setTimeout(() => {
    scheduleIdle(() => checkForRemoteAppUpdate({ allowAutoReload: true }));
  }, 2500);

  // 2. Check when returning from background or reconnecting to network
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !availableBuild) {
      scheduleIdle(() => checkForRemoteAppUpdate({ allowAutoReload: false }));
    }
  });
  window.addEventListener('online', () => {
    if (!availableBuild) {
      scheduleIdle(() => checkForRemoteAppUpdate({ force: true, allowAutoReload: false }));
    }
  });

  // 3. Low-frequency background HEAD check every 4 min ONLY while visible & idle
  idlePollTimer = setInterval(() => {
    if (document.hidden || availableBuild || isReloading) return;
    scheduleIdle(() => checkForRemoteAppUpdate({ allowAutoReload: false }));
  }, 240000);
})();

// --------------------------------------------------------------------------
// NATIVE ANDROID APK UPDATE CHECKER (Unified into Settings -> Versión de la app)
// --------------------------------------------------------------------------
(function initNativeApkUpdater() {
  if (typeof window === 'undefined' || !window.SpotiEchoNative) return;
  // Keep legacy second row hidden so Web OTA + Native APK share ONE unified row
  const legacyBtn = document.getElementById('nativeApkUpdateBtn');
  if (legacyBtn) legacyBtn.style.display = 'none';

  const RELEASES_API = 'https://api.github.com/repos/CyberMedina/echopotify-android/releases/latest';
  const RELEASES_PAGE = 'https://github.com/CyberMedina/echopotify-android/releases/latest';
  const CHECK_COOLDOWN_MS = 30 * 60 * 1000;

  let currentVersion = '1.2';
  try {
    if (typeof window.SpotiEchoNative.getNativeAppVersionJson === 'function') {
      const info = JSON.parse(window.SpotiEchoNative.getNativeAppVersionJson() || '{}');
      if (info && info.versionName) currentVersion = String(info.versionName).replace(/^v/i, '').trim();
    }
  } catch (_) { }

  let latestVersion = '';
  let downloadUrl = '';
  let releaseInfo = null;
  let checking = false;
  let lastCheckAt = 0;
  let toastShownTag = '';
  let installState = 'idle'; // 'idle' | 'downloading' | 'installing' | 'permission_required' | 'error'
  let installPct = 0;

  function parseSemverParts(v) {
    const clean = String(v || '').replace(/^v/i, '').split('-')[0].trim();
    const parts = clean.split('.').map((n) => parseInt(n, 10));
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
  }

  function compareSemver(a, b) {
    const pa = parseSemverParts(a);
    const pb = parseSemverParts(b);
    for (let i = 0; i < 3; i++) {
      if (pa[i] !== pb[i]) return pa[i] - pb[i];
    }
    return 0;
  }

  function hasNewerApk() {
    return Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);
  }

  function parseReleaseNotes(body) {
    if (!body || typeof body !== 'string') return [];
    return body
      .split(/\r?\n/)
      .map((l) => l.replace(/^[-*•\s]+/, '').replace(/\*\*/g, '').trim())
      .filter((l) => l.length > 4 && !l.startsWith('#') && !l.startsWith('http'))
      .slice(0, 4);
  }

  function syncUnifiedUI() {
    if (window.AppUpdater && typeof window.AppUpdater.syncUnifiedUI === 'function') {
      window.AppUpdater.syncUnifiedUI();
    }
  }

  window.onNativeApkInstallProgress = (evt) => {
    const st = String((evt && evt.status) || '').trim();
    const pct = Number(evt && evt.pct) || 0;
    const detail = String((evt && evt.detail) || '').trim();

    if (st === 'downloading') {
      installState = 'downloading';
      installPct = pct;
      const verLbl = latestVersion ? `v${latestVersion}` : '';
      const pctText = pct > 0 ? ` (${pct}%)` : '';
      const mbText = detail && detail.includes('MB') ? ` · ${detail}` : '';
      if (window.AppUpdater && typeof window.AppUpdater.showProgressOverlay === 'function') {
        window.AppUpdater.showProgressOverlay(`Descargando SpotiEcho ${verLbl}${pctText}${mbText}`, pct || 6);
      }
      syncUnifiedUI();
    } else if (st === 'installing') {
      installState = 'installing';
      installPct = 100;
      if (window.AppUpdater && typeof window.AppUpdater.showProgressOverlay === 'function') {
        window.AppUpdater.showProgressOverlay('Abriendo instalador…', 100);
      }
      syncUnifiedUI();
      setTimeout(() => {
        installState = 'idle';
        installPct = 0;
        if (window.AppUpdater && typeof window.AppUpdater.hideProgressOverlay === 'function') {
          window.AppUpdater.hideProgressOverlay();
        }
        syncUnifiedUI();
      }, 1200);
    } else if (st === 'permission_required') {
      installState = 'idle';
      installPct = 0;
      if (window.AppUpdater && typeof window.AppUpdater.hideProgressOverlay === 'function') {
        window.AppUpdater.hideProgressOverlay();
      }
      syncUnifiedUI();
      if (typeof showToast === 'function') {
        showToast(detail || "Activa 'Instalar apps desconocidas' y vuelve a tocar Actualizar", false);
      }
    } else if (st === 'error') {
      installState = 'idle';
      installPct = 0;
      if (window.AppUpdater && typeof window.AppUpdater.hideProgressOverlay === 'function') {
        window.AppUpdater.hideProgressOverlay();
      }
      syncUnifiedUI();
      if (typeof showToast === 'function') {
        showToast(`Error al actualizar: ${detail || 'intenta de nuevo'}`, false);
      }
    }
  };

  async function checkNativeApkUpdate(force = false) {
    const now = Date.now();
    if (checking) return;
    if (!force && lastCheckAt > 0 && (now - lastCheckAt) < CHECK_COOLDOWN_MS) {
      syncUnifiedUI();
      return;
    }
    checking = true;
    syncUnifiedUI();
    try {
      const res = await fetch(RELEASES_API, {
        headers: { 'Accept': 'application/vnd.github+json' },
        cache: 'no-store'
      });
      lastCheckAt = Date.now();
      if (res && res.ok) {
        const data = await res.json();
        const tag = String((data && data.tag_name) || '').replace(/^v/i, '').trim();
        const assets = Array.isArray(data && data.assets) ? data.assets : [];
        const apkAsset = assets.find((a) => a && typeof a.name === 'string' && a.name.toLowerCase().endsWith('.apk'));
        if (tag) {
          latestVersion = tag;
          downloadUrl = (apkAsset && apkAsset.browser_download_url) || (data && data.html_url) || RELEASES_PAGE;
          releaseInfo = {
            version: tag,
            title: String((data && data.name) || '').trim() || `SpotiEcho v${tag}`,
            notes: parseReleaseNotes(data && data.body)
          };
        }
      }
    } catch (_) {
      lastCheckAt = Date.now();
    } finally {
      checking = false;
      syncUnifiedUI();
      if (hasNewerApk() && toastShownTag !== latestVersion && typeof showToast === 'function') {
        toastShownTag = latestVersion;
        showToast(`Actualización disponible (v${latestVersion})`, true);
      }
    }
  }

  function startApkDownload() {
    const target = downloadUrl || RELEASES_PAGE;
    if (
      window.SpotiEchoNative &&
      typeof window.SpotiEchoNative.downloadAndInstallApk === 'function' &&
      target.toLowerCase().endsWith('.apk')
    ) {
      installState = 'downloading';
      installPct = 0;
      syncUnifiedUI();
      window.SpotiEchoNative.downloadAndInstallApk(target, latestVersion || 'latest');
      return;
    }
    if (window.SpotiEchoNative && typeof window.SpotiEchoNative.openExternalUrl === 'function') {
      window.SpotiEchoNative.openExternalUrl(target);
      return;
    }
    window.open(target, '_blank', 'noopener');
  }

  window.NativeApkUpdater = {
    checkNow: (force = true) => checkNativeApkUpdate(force),
    download: startApkDownload,
    getState: () => ({
      currentVersion,
      latestVersion,
      downloadUrl,
      releaseInfo,
      checking,
      installState,
      installPct,
      hasUpdate: hasNewerApk()
    })
  };

  syncUnifiedUI();
  setTimeout(() => checkNativeApkUpdate(false), 4500);
})();

// Wire "Compartir reporte de fallos" button in Settings -> Sistema (Web + Native logs)
(function initShareDiagnosticButton() {
  const btn = document.getElementById('shareDiagReportBtn');
  const statusEl = document.getElementById('shareDiagReportStatus');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    if (typeof AppLogs === 'undefined' || typeof AppLogs.shareOrExport !== 'function') return;
    if (statusEl) statusEl.textContent = 'Exportando…';
    try {
      const mode = await AppLogs.shareOrExport(false);
      if (statusEl) {
        statusEl.textContent = mode === 'shared' ? 'Compartido' : (mode === 'copied' ? 'Copiado' : 'Descargado');
      }
      if (typeof showToast === 'function') {
        const msg = mode === 'shared'
          ? 'Reporte Web + Nativo listo para compartir'
          : (mode === 'copied' ? 'Reporte copiado al portapapeles' : 'Reporte descargado (.txt)');
        showToast(msg, false);
      }
    } catch (_) {
      if (statusEl) statusEl.textContent = 'Error';
    }
    setTimeout(() => {
      if (statusEl) statusEl.textContent = (typeof window !== 'undefined' && window.SpotiEchoNative) ? 'Web + Nativo' : 'Copiar .txt';
    }, 2500);
  });

  const uploadBtn = document.getElementById('uploadDiagReportBtn');
  const uploadStatusEl = document.getElementById('uploadDiagReportStatus');
  if (uploadBtn) {
    uploadBtn.addEventListener('click', async () => {
      if (typeof AppLogs === 'undefined' || typeof AppLogs.uploadLink !== 'function') return;
      if (uploadStatusEl) uploadStatusEl.textContent = 'Subiendo…';
      uploadBtn.disabled = true;
      try {
        const result = await AppLogs.uploadLink(false);
        if (uploadStatusEl) uploadStatusEl.textContent = result.copied ? 'Enlace copiado' : 'Subido';
        if (typeof showToast === 'function') {
          showToast(result.copied ? 'Enlace privado (24h) copiado al portapapeles' : `Enlace listo: ${result.url}`, false);
        }
        if (!result.copied && typeof window !== 'undefined' && window.SpotiEchoNative && typeof window.SpotiEchoNative.shareDiagnosticReport === 'function') {
          window.SpotiEchoNative.shareDiagnosticReport(result.url);
        }
      } catch (err) {
        if (uploadStatusEl) uploadStatusEl.textContent = 'Error';
        if (typeof showToast === 'function') {
          showToast(`No se pudo subir el reporte: ${(err && err.message) || 'error de red'}`, true);
        }
      } finally {
        uploadBtn.disabled = false;
        setTimeout(() => {
          if (uploadStatusEl) uploadStatusEl.textContent = 'Privado 24h';
        }, 3500);
      }
    });
  }
})();

// iPhone-style Status Bar (Android APK portrait mode; real battery, signal, Wi-Fi/5G & cutout height)
(function initIosStatusBar() {
  const STORAGE_KEY = 'sp_ios_status_bar_v1';
  const rowEl = document.getElementById('iosStatusBarSettingRow');
  const switchEl = document.getElementById('iosStatusBarSwitch');
  const timeEl = document.getElementById('iosSbTime');
  const hourEl = document.getElementById('iosSbHour');
  const minEl = document.getElementById('iosSbMin');
  const signalEl = document.getElementById('iosSbSignal');
  const wifiEl = document.getElementById('iosSbWifi');
  const netLabelEl = document.getElementById('iosSbNetLabel');
  const batteryEl = document.getElementById('iosSbBattery');
  const batBodyGroupEl = document.getElementById('iosSbBatBodyGroup');
  const batteryFillEl = document.getElementById('iosSbBatteryFill');
  const batMaskTextEl = document.getElementById('iosSbBatMaskText');
  const batFgEl = document.getElementById('iosSbBatFg');
  const batFgTextEl = document.getElementById('iosSbBatFgText');
  const batteryBoltEl = document.getElementById('iosSbBatteryBolt');

  const nativeSupported = Boolean(
    typeof window !== 'undefined' &&
    window.SpotiEchoNative &&
    typeof window.SpotiEchoNative.setIosStatusBarMode === 'function'
  );
  if (!nativeSupported) return;
  if (rowEl) rowEl.hidden = false;

  let enabled = safeStorage.getItem(STORAGE_KEY) !== '0';
  let pollTimer = null;

  function renderIosTime() {
    const now = new Date();
    let h = now.getHours() % 12;
    if (h === 0) h = 12;
    const hStr = String(h);
    const mStr = String(now.getMinutes()).padStart(2, '0');
    if (hourEl && minEl) {
      hourEl.textContent = hStr;
      minEl.textContent = mStr;
    } else if (timeEl) {
      timeEl.textContent = `${hStr}:${mStr}`;
    }
  }

  function renderTelemetry() {
    if (!enabled) return;
    renderIosTime();
    if (typeof window.SpotiEchoNative.getSystemStatusJson !== 'function') return;
    try {
      const raw = window.SpotiEchoNative.getSystemStatusJson();
      const st = raw ? JSON.parse(raw) : null;
      if (!st) return;

      if (typeof st.cutoutDp === 'number' && st.cutoutDp >= 24 && document.documentElement) {
        document.documentElement.style.setProperty('--ios-sb-height', `${Math.max(54, Math.round(st.cutoutDp) + 18)}px`);
      }

      if (signalEl) {
        const lvl = Math.max(0, Math.min(4, Number(st.signalLevel) || 0));
        signalEl.querySelectorAll('rect[data-bar]').forEach((rect) => {
          const idx = Number(rect.getAttribute('data-bar')) || 0;
          rect.classList.toggle('dim', idx > lvl);
        });
      }

      const netType = String(st.netType || 'wifi');
      if (netType === 'wifi') {
        if (wifiEl) {
          wifiEl.removeAttribute('hidden');
          const wLvl = Math.max(0, Math.min(3, Number(st.wifiLevel) || 0));
          wifiEl.querySelectorAll('[data-arc]').forEach((el) => {
            const idx = Number(el.getAttribute('data-arc')) || 0;
            el.classList.toggle('dim', idx > wLvl);
          });
        }
        if (netLabelEl) netLabelEl.hidden = true;
      } else if (netType === '5G' || netType === 'LTE' || netType === '4G' || netType === '3G' || netType === 'E') {
        if (wifiEl) wifiEl.setAttribute('hidden', '');
        if (netLabelEl) {
          netLabelEl.textContent = netType;
          netLabelEl.hidden = false;
        }
      } else {
        if (wifiEl) wifiEl.setAttribute('hidden', '');
        if (netLabelEl) netLabelEl.hidden = true;
      }

      const pct = Math.max(0, Math.min(100, Math.round(Number(st.batteryPct) || 0)));
      const charging = Boolean(st.isCharging);
      const powerSave = Boolean(st.isPowerSave);
      const isLow = !powerSave && pct <= 20;
      const isCharging = !powerSave && pct > 20 && charging;
      const showBolt = charging && pct < 100;
      const useFgLabel = powerSave || isLow || isCharging;
      const pctText = String(pct);

      if (batteryFillEl) {
        batteryFillEl.setAttribute('width', ((25 * pct) / 100).toFixed(2));
      }
      if (batMaskTextEl) batMaskTextEl.textContent = pctText;
      if (batFgTextEl) {
        batFgTextEl.textContent = pctText;
        batFgTextEl.setAttribute('x', showBolt ? (pct < 10 ? '10.6' : '9.7') : '12.5');
      }
      if (batBodyGroupEl) {
        if (useFgLabel) {
          batBodyGroupEl.removeAttribute('mask');
        } else {
          batBodyGroupEl.setAttribute('mask', 'url(#iosSbBatMask)');
        }
      }
      if (batFgEl) batFgEl.toggleAttribute('hidden', !useFgLabel);
      // Real iOS hides the inline bolt at 100% so all three digits fit centered cleanly
      if (batteryBoltEl) batteryBoltEl.toggleAttribute('hidden', !showBolt);
      if (batteryEl) {
        // Exact iOS fill color precedence: Low Power (yellow) > Low <=20% (red) > Charging (green) > Tint
        batteryEl.classList.toggle('is-full', pct >= 99);
        batteryEl.classList.toggle('is-100', pct >= 100);
        batteryEl.classList.toggle('is-bolt', showBolt);
        batteryEl.classList.toggle('is-powersave', powerSave);
        batteryEl.classList.toggle('is-low', isLow);
        batteryEl.classList.toggle('is-charging', isCharging);
      }
    } catch (_) { }
  }

  // Subtle iOS 26/27 top fade veil when list screens (Home/Library/Search/Settings) scroll behind the status bar
  let scrollVeilRaf = 0;
  function updateScrollVeil() {
    scrollVeilRaf = 0;
    if (!enabled || !document.body) return;
    const screen = (typeof state !== 'undefined' && state.activeScreen) || 'home';
    // Album & Artist have their own dedicated Apple Music sticky bar & hero top scrim
    if (screen === 'album' || screen === 'artist') {
      document.body.removeAttribute('data-ios-bar-scrolled');
      return;
    }
    const activeSec = document.querySelector('.screen-view.active');
    const scrolled = Boolean(activeSec && activeSec.scrollTop > 10);
    if (scrolled) {
      document.body.setAttribute('data-ios-bar-scrolled', 'true');
    } else {
      document.body.removeAttribute('data-ios-bar-scrolled');
    }
  }
  function scheduleScrollVeil() {
    if (!enabled || scrollVeilRaf) return;
    scrollVeilRaf = requestAnimationFrame(updateScrollVeil);
  }
  window.addEventListener('scroll', scheduleScrollVeil, { capture: true, passive: true });

  function applyEnabled(next) {
    enabled = Boolean(next);
    safeStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
    if (document.body) {
      document.body.classList.toggle('ios-status-bar-enabled', enabled);
      delete document.body.dataset.iosBarAuto;
      if (!enabled) document.body.removeAttribute('data-ios-bar-scrolled');
    }
    if (switchEl) {
      switchEl.setAttribute('aria-checked', enabled ? 'true' : 'false');
      switchEl.classList.toggle('active', enabled);
    }
    try {
      window.SpotiEchoNative.setIosStatusBarMode(enabled);
    } catch (_) { }
    if (typeof syncSystemBarsColor === 'function') {
      syncSystemBarsColor();
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (enabled) {
      renderTelemetry();
      updateScrollVeil();
      pollTimer = setInterval(renderTelemetry, 5000);
    }
  }

  if (switchEl) {
    switchEl.addEventListener('click', () => {
      if (typeof Haptics !== 'undefined' && Haptics.selection) Haptics.selection();
      applyEnabled(!enabled);
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && enabled) {
      renderTelemetry();
      if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor();
    }
  });
  window.addEventListener('online', () => { if (enabled) renderTelemetry(); });
  window.addEventListener('offline', () => { if (enabled) renderTelemetry(); });
  if (typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.subscribe === 'function') {
    NetworkPolicy.subscribe(() => { if (enabled) renderTelemetry(); });
  }

  applyEnabled(enabled);
})();

