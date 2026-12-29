/* ==========================================================================
   SERVICE: Spotify Web API Client, Web Playback SDK & Device Router
   ========================================================================== */
'use strict';

// --------------------------------------------------------------------------
// 3. SPOTIFY API CLIENT WITH AUTO-REFRESH
// --------------------------------------------------------------------------
let refreshTokenPromise = null;
let lastTokenRefreshAt = 0;

function getAccessTokenExpiresAt() {
  try {
    const raw = safeStorage.getItem('sp_token_expires_at');
    const ts = raw ? parseInt(raw, 10) : 0;
    return Number.isFinite(ts) ? ts : 0;
  } catch (_) {
    return 0;
  }
}

function isAccessTokenFresh(marginMs = 5 * 60 * 1000) {
  if (!spotifyAuth.accessToken) return false;
  const expAt = getAccessTokenExpiresAt();
  if (expAt > 0) {
    return Date.now() < (expAt - marginMs);
  }
  return Boolean(lastTokenRefreshAt && (Date.now() - lastTokenRefreshAt < 25 * 60 * 1000));
}

async function refreshSpotifyAccessToken() {
  if (!spotifyAuth.refreshToken || !spotifyAuth.clientId) return false;
  if (refreshTokenPromise) return refreshTokenPromise;

  refreshTokenPromise = (async () => {
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: spotifyAuth.refreshToken,
        client_id: spotifyAuth.clientId
      });
      const res = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
      });
      if (!res.ok) {
        return false;
      }
      const data = await res.json();
      if (data.access_token) {
        lastTokenRefreshAt = Date.now();
        spotifyAuth.accessToken = data.access_token;
        safeStorage.setItem('sp_access_token', data.access_token);
        const expiresInSec = Math.max(60, Number(data.expires_in) || 3600);
        safeStorage.setItem('sp_token_expires_at', String(Date.now() + expiresInSec * 1000));
        if (spotifyTokenInput) spotifyTokenInput.value = data.access_token;
      }
      if (data.refresh_token) {
        spotifyAuth.refreshToken = data.refresh_token;
        safeStorage.setItem('sp_refresh_token', data.refresh_token);
      }
      if (bridge && bridge.saveTokens) {
        bridge.saveTokens(spotifyAuth.clientId, spotifyAuth.refreshToken);
      }
      startNativeEngine();
      return true;
    } catch (e) {
      return false;
    } finally {
      refreshTokenPromise = null;
    }
  })();

  return refreshTokenPromise;
}

async function spotifyFetch(endpoint, options = {}, retried = false) {
  if (!spotifyAuth.accessToken) {
    if (!retried && spotifyAuth.refreshToken && spotifyAuth.clientId) {
      const ok = await refreshSpotifyAccessToken();
      if (!ok) return null;
    } else {
      return null;
    }
  }
  const reqStartMs = performance.now();
  const reqMethod = (options && options.method) ? String(options.method).toUpperCase() : 'GET';
  try {
    const res = await fetch(`https://api.spotify.com/v1${endpoint}`, {
      ...options,
      headers: {
        'Authorization': `Bearer ${spotifyAuth.accessToken}`,
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    });
    const elapsedMs = Math.round(performance.now() - reqStartMs);

    if (res.status === 401 && !retried) {
      if (typeof logAppEvent === 'function') {
        logAppEvent('NET_ERR', `401 en ${reqMethod} ${endpoint} -> refrescando token`, { ms: elapsedMs });
      }
      const refreshed = await refreshSpotifyAccessToken();
      if (refreshed) {
        return spotifyFetch(endpoint, options, true);
      }
      return null;
    }

    if (elapsedMs >= 700 && typeof logAppEvent === 'function') {
      logAppEvent('API_SLOW', `${reqMethod} ${endpoint.split('?')[0]} lento`, { status: res.status, ms: elapsedMs });
    }

    if (res.status === 204 || res.status === 202) {
      return { _ok: true, _status: res.status };
    }
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (parseErr) {
        data = null;
      }
    }
    if (!res.ok) {
      if (typeof logAppEvent === 'function' && endpoint.startsWith('/me/player')) {
        const errTxt = (data && data.error && (data.error.message || data.error.reason)) || res.statusText || `HTTP ${res.status}`;
        logAppEvent('NET_ERR', `${reqMethod} ${endpoint.split('?')[0]} -> ${res.status}: ${errTxt}`, { ms: elapsedMs });
      }
      if (data && typeof data === 'object' && data.error) {
        data._status = res.status;
        return data;
      }
      return {
        error: {
          status: res.status,
          message: (data && data.message) || text || res.statusText || `HTTP ${res.status}`
        },
        _status: res.status
      };
    }
    if (!text || data === null) return { _ok: true, _status: res.status };
    return data;
  } catch (err) {
    if (typeof logAppEvent === 'function') {
      logAppEvent('NET_ERR', `${reqMethod} ${endpoint.split('?')[0]} exception: ${(err && err.message) || err}`, {
        ms: Math.round(performance.now() - reqStartMs),
        online: typeof navigator !== 'undefined' ? navigator.onLine : true
      });
    }
    return null;
  }
}

let webPlayer = null;
let webPlayerDeviceId = null;
let playbackActionSeq = 0;

function getLocalWebPlayerName() {
  if (typeof window !== 'undefined' && window.SpotiEchoNative) return 'SpotiEcho (App)';
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
  if (/Silk\//i.test(ua)) return 'SpotiEcho (Echo Show)';
  if (
    (typeof Viewport !== 'undefined' && typeof Viewport.isMobilePortrait === 'function' && Viewport.isMobilePortrait()) ||
    /Android|iPhone|iPad|iPod|Mobile/i.test(ua)
  ) {
    return 'SpotiEcho (Móvil)';
  }
  return 'SpotiEcho (PC)';
}

function hasNativeAudioEngine() {
  return Boolean(
    spotifyAuth.engineDeviceName &&
    ((typeof bridge !== 'undefined' && bridge) || (typeof hasMobileNativeAudioEngine === 'function' && hasMobileNativeAudioEngine()))
  );
}

function getMobileAudioQualityMode() {
  const saved = safeStorage.getItem('sp_mobile_audio_quality');
  if (saved === '96' || saved === '160' || saved === '320' || saved === 'auto') return saved;
  return 'auto';
}

function resolveDesiredMobileBitrate(mode = getMobileAudioQualityMode()) {
  if (mode === '96') return 96;
  if (mode === '160') return 160;
  if (mode === '320') return 320;
  const metered = (typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.isMetered === 'function')
    ? NetworkPolicy.isMetered()
    : false;
  return metered ? 96 : 320;
}

function setMobileAudioQualityMode(nextMode, immediate = true) {
  const valid = (nextMode === '96' || nextMode === '160' || nextMode === '320') ? nextMode : 'auto';
  safeStorage.setItem('sp_mobile_audio_quality', valid);
  const targetKbps = resolveDesiredMobileBitrate(valid);
  if (typeof hasMobileNativeAudioEngine === 'function' && hasMobileNativeAudioEngine()) {
    try {
      window.SpotiEchoNative.setAudioEngineBitrate(targetKbps, Boolean(immediate));
    } catch (_) { }
  }
  if (typeof syncMobileAudioSettingsUI === 'function') {
    syncMobileAudioSettingsUI();
  }
  return targetKbps;
}

// Eliminado el banner flotante de validación (#debugWebPlayerPill)
function showPlayerStatus() {
  const existing = document.getElementById('debugWebPlayerPill');
  if (existing) existing.remove();
}

function lockUserPlaybackIntent(type, opts = {}) {
  playbackActionSeq++;
  const now = Date.now();
  state.userIntent = {
    seq: playbackActionSeq,
    type,
    startedAt: now,
    expiresAt: now + (opts.durationMs || 3200),
    prevId: opts.prevId || '',
    prevTitle: opts.prevTitle || '',
    targetId: opts.targetId || '',
    targetTitle: opts.targetTitle || '',
    isSpecificTrack: Boolean(opts.isSpecificTrack),
    targetIsPlaying: typeof opts.targetIsPlaying === 'boolean' ? opts.targetIsPlaying : state.isPlaying,
    targetSeekSec: typeof opts.targetSeekSec === 'number' ? opts.targetSeekSec : 0
  };
  return playbackActionSeq;
}

let webPlayerReadyPromise = null;
let resolveWebPlayerReady = null;
let webPlayerTransferredOnce = false;
let webPlayerReadyAt = 0;
let webPlayerConnecting = false;
let webPlayerConnectStartedAt = 0;
let lastSdkAuthRecoveryAt = 0;

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function resetWebPlayerReadyPromise() {
  webPlayerReadyPromise = new Promise(resolve => {
    resolveWebPlayerReady = resolve;
  });
}

function ensureWebPlayerReadyPromise() {
  if (!webPlayerReadyPromise) {
    resetWebPlayerReadyPromise();
  }
  return webPlayerReadyPromise;
}
ensureWebPlayerReadyPromise();

async function waitForWebPlayerReady(timeoutMs = 2500) {
  if (hasNativeAudioEngine()) return null;
  if (webPlayerDeviceId) return webPlayerDeviceId;
  if (!spotifyAuth.accessToken) return null;

  if (webPlayerReconnectPromise) {
    const recId = await Promise.race([
      webPlayerReconnectPromise,
      sleepMs(timeoutMs).then(() => null)
    ]);
    return recId || webPlayerDeviceId || null;
  }

  const connectInFlight = Boolean(webPlayerConnecting && (Date.now() - webPlayerConnectStartedAt < 8000));
  if (!webPlayer && window.Spotify) {
    initWebPlayer();
  } else if (webPlayer && !webPlayerDeviceId && !connectInFlight) {
    return reconnectWebPlayer('wait_no_device', timeoutMs);
  }

  const p = ensureWebPlayerReadyPromise();
  const resolved = await Promise.race([
    p,
    sleepMs(timeoutMs).then(() => null)
  ]);
  return resolved || webPlayerDeviceId || null;
}

let webPlayerReconnectPromise = null;

async function reconnectWebPlayer(reason = 'recover', timeoutMs = 5500) {
  if (hasNativeAudioEngine() || !spotifyAuth.accessToken || !window.Spotify) return null;
  if (typeof document !== 'undefined' && document.hidden && (reason === 'pwa_resume_zombie' || reason === 'resume_no_device')) {
    return null;
  }
  if (webPlayerReconnectPromise) return webPlayerReconnectPromise;

  webPlayerReconnectPromise = (async () => {
    const oldId = webPlayerDeviceId;
    if (typeof logAppEvent === 'function') {
      logAppEvent('PLAY_SLOW', `Reconectando Web Playback SDK (${reason})`, {
        oldDev: oldId ? oldId.slice(0, 8) : 'none',
        reused: Boolean(webPlayer)
      });
    }

    // Asegurar token OAuth fresco antes de reconectar el socket del SDK (evita authentication_error tras sleep)
    const tokenStale = !lastTokenRefreshAt || (Date.now() - lastTokenRefreshAt > 20 * 60 * 1000) || String(reason).includes('auth');
    if (spotifyAuth.refreshToken && spotifyAuth.clientId && tokenStale) {
      await refreshSpotifyAccessToken().catch(() => false);
    }

    webPlayerDeviceId = null;
    webPlayerReadyAt = 0;
    webPlayerTransferredOnce = false;
    webPlayerAudioActivated = false;
    if (oldId && spotifyAuth.activeDeviceId === oldId) {
      spotifyAuth.activeDeviceId = null;
      spotifyAuth.activeDeviceName = '';
      spotifyAuth.activeDeviceType = '';
    }
    if (oldId && state.lastConfirmedApiDeviceId === oldId) {
      state.lastConfirmedApiDeviceId = null;
    }
    resetWebPlayerReadyPromise();

    // CRÍTICO: Jamás instanciar un segundo `new Spotify.Player()` si `webPlayer` ya existe.
    // El SDK oficial de Spotify usa un iframe singleton (`sdk.scdn.co/embedded/index.html`) y registra
    // `window.addEventListener('message')` sin desuscribir en `disconnect()`: crear una nueva instancia
    // provoca fuga de listeners (tormentas de authentication_error) y desincroniza el device_id emitido
    // en `ready` respecto al dispositivo real registrado en Spotify Connect (404 Device not found permanente).
    if (!webPlayer) {
      try {
        initWebPlayer();
      } catch (e) {
        if (typeof logAppEvent === 'function') {
          logAppEvent('SDK_ERR', `reconnectWebPlayer init error: ${(e && e.message) || e}`);
        }
        return null;
      }
    } else {
      webPlayerConnecting = true;
      webPlayerConnectStartedAt = Date.now();
      try {
        if (typeof webPlayer.disconnect === 'function') {
          await Promise.resolve(webPlayer.disconnect()).catch(() => {});
        }
        await sleepMs(180);
        if (typeof webPlayer.connect === 'function') {
          const connected = await Promise.resolve(webPlayer.connect()).catch(() => false);
          if (!connected && !webPlayerDeviceId) {
            webPlayerConnecting = false;
          }
        }
      } catch (e) {
        webPlayerConnecting = false;
        if (typeof logAppEvent === 'function') {
          logAppEvent('SDK_ERR', `reconnectWebPlayer connect error: ${(e && e.message) || e}`);
        }
        return null;
      }
    }

    const readyPromise = ensureWebPlayerReadyPromise();
    const newId = await Promise.race([
      readyPromise,
      sleepMs(timeoutMs).then(() => null)
    ]) || webPlayerDeviceId || null;

    webPlayerConnecting = false;
    if (typeof logAppEvent === 'function') {
      if (newId) {
        logAppEvent('PLAY', `Web Playback SDK reconectado (${reason})`, { dev: newId.slice(0, 8) });
      } else {
        logAppEvent('SDK_ERR', `Reconexión Web Playback SDK agotada (${reason})`);
      }
    }
    return newId;
  })().finally(() => {
    webPlayerConnecting = false;
    webPlayerReconnectPromise = null;
  });

  return webPlayerReconnectPromise;
}

function clearAutoplayRadioSession() {
  state.isAutoplayQueue = false;
  state.autoplayLoading = false;
  state.autoplaySessionTracks = [];
  state.autoplaySessionIndex = -1;
  state.discoveryTracks = [];
}

function isLocalWebPlayerActive() {
  return Boolean(
    webPlayer &&
    webPlayerDeviceId &&
    (!spotifyAuth.activeDeviceId || spotifyAuth.activeDeviceId === webPlayerDeviceId)
  );
}

// --------------------------------------------------------------------------
// LIGHTWEIGHT AUDIO MICRO-FADE (eliminates harsh digital cuts on pause/resume/skip)
// --------------------------------------------------------------------------
let sdkFadeTimer = null;
let sdkTargetVolume = 0.85;
let sdkVolumeCaptured = false;

function cancelSdkVolumeFade() {
  if (sdkFadeTimer) {
    clearTimeout(sdkFadeTimer);
    sdkFadeTimer = null;
  }
}

async function ensureSdkTargetVolume() {
  if (sdkVolumeCaptured || !webPlayer || typeof webPlayer.getVolume !== 'function') return sdkTargetVolume;
  try {
    const v = await webPlayer.getVolume();
    if (typeof v === 'number' && v > 0.05 && v <= 1) {
      sdkTargetVolume = v;
      sdkVolumeCaptured = true;
    }
  } catch (_) { }
  return sdkTargetVolume;
}

function fadeWebPlayerVolume(fromVol, toVol, durationMs = 140, steps = 4) {
  cancelSdkVolumeFade();
  if (!isLocalWebPlayerActive() || typeof webPlayer.setVolume !== 'function') {
    return Promise.resolve();
  }
  const safeSteps = Math.max(1, steps);
  const stepMs = Math.max(16, Math.round(durationMs / safeSteps));
  return new Promise((resolve) => {
    let i = 0;
    const tick = () => {
      i++;
      if (!webPlayer || typeof webPlayer.setVolume !== 'function') {
        sdkFadeTimer = null;
        resolve();
        return;
      }
      const progress = Math.min(1, i / safeSteps);
      const nextVol = Math.max(0, Math.min(1, fromVol + (toVol - fromVol) * progress));
      webPlayer.setVolume(nextVol).catch(() => { });
      if (i >= safeSteps) {
        sdkFadeTimer = null;
        resolve();
        return;
      }
      sdkFadeTimer = setTimeout(tick, stepMs);
    };
    tick();
  });
}

async function fadeOutWebPlayerBeforeStop(durationMs = 120) {
  if (!isLocalWebPlayerActive() || typeof webPlayer.setVolume !== 'function') return;
  const target = await ensureSdkTargetVolume();
  await fadeWebPlayerVolume(target, 0, durationMs, 4);
}

function fadeInWebPlayer(durationMs = 180) {
  if (!isLocalWebPlayerActive() || typeof webPlayer.setVolume !== 'function') return;
  const target = sdkTargetVolume || 0.85;
  fadeWebPlayerVolume(0, target, durationMs, 4);
}

function restoreWebPlayerVolumeImmediate() {
  cancelSdkVolumeFade();
  if (!isLocalWebPlayerActive() || typeof webPlayer.setVolume !== 'function') return;
  webPlayer.setVolume(sdkTargetVolume || 0.85).catch(() => { });
}

let lastSdkStateEventAt = 0;
let lastSdkLoggedSig = '';
let sdkLoadingStuckTimer = null;
let lastLoadingStuckRecoveryAt = 0;

function clearSdkLoadingStuckWatchdog() {
  if (sdkLoadingStuckTimer) {
    clearTimeout(sdkLoadingStuckTimer);
    sdkLoadingStuckTimer = null;
  }
}

function scheduleSdkLoadingStuckWatchdog(trackId, trackUri, trackName) {
  if (sdkLoadingStuckTimer) return; // Already armed for current loading state
  const armedSeq = playbackActionSeq;
  const armedTrackId = trackId || '';
  sdkLoadingStuckTimer = setTimeout(async () => {
    sdkLoadingStuckTimer = null;
    if (armedSeq !== playbackActionSeq || !state.isPlaying || !isLocalWebPlayerActive()) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!webPlayer || typeof webPlayer.getCurrentState !== 'function') return;
    try {
      const s = await webPlayer.getCurrentState();
      if (armedSeq !== playbackActionSeq || !state.isPlaying) return;
      if (!s || s.paused || !s.loading) return;
      const now = Date.now();
      if (now - lastLoadingStuckRecoveryAt < 10000) return;
      lastLoadingStuckRecoveryAt = now;
      const curT = s.track_window && s.track_window.current_track;
      const retryUri = (curT && curT.uri) || trackUri || state.playingTrackUri;
      if (!retryUri) return;
      if (typeof logAppEvent === 'function') {
        logAppEvent('PLAY_SLOW', `SDK atascado en loading=true (>2.8s, sin audio real) -> reconectando SDK`, {
          track: (curT && curT.name) || trackName || state.playingTrackTitle || '',
          id: armedTrackId.slice(0, 10),
          posMs: Math.round(s.position || 0)
        });
      }
      const freshId = await reconnectWebPlayer('sdk_loading_stuck', 5500);
      if (!freshId || armedSeq !== playbackActionSeq || !state.isPlaying) return;
      activateWebPlayerAudio(true);
      const body = (state.activeContextUri && (state.activeContextType === 'playlist' || state.activeContextType === 'album'))
        ? { context_uri: state.activeContextUri, offset: { uri: retryUri }, position_ms: 0 }
        : { uris: [retryUri], position_ms: 0 };
      await executeSpotifyPlay(body, armedSeq, { preserveShuffle: true });
    } catch (_) {}
  }, 2800);
}

function handleWebPlayerStateChanged(sdkState) {
  if (!sdkState || !sdkState.track_window || !sdkState.track_window.current_track) return;
  lastSdkStateEventAt = Date.now();
  const cur = sdkState.track_window.current_track;
  const sig = `${cur.id || cur.uri || ''}|p=${sdkState.paused ? 1 : 0}|l=${sdkState.loading ? 1 : 0}|d=${sdkState.disallows ? Object.keys(sdkState.disallows).filter(k => sdkState.disallows[k]).join(',') : ''}`;
  if (sig !== lastSdkLoggedSig) {
    lastSdkLoggedSig = sig;
    if (typeof logAppEvent === 'function') {
      logAppEvent('SDK', `state_changed: ${cur.name || cur.id}`, {
        id: (cur.id || '').slice(0, 10),
        paused: Boolean(sdkState.paused),
        loading: Boolean(sdkState.loading),
        posMs: Math.round(sdkState.position || 0),
        durMs: Math.round(sdkState.duration || 0),
        hidden: typeof document !== 'undefined' ? document.hidden : false
      });
    }
  }
  if (webPlayerDeviceId) {
    webPlayerTransferredOnce = true;
    const localPlayerName = getLocalWebPlayerName();
    spotifyAuth.activeDeviceId = webPlayerDeviceId;
    spotifyAuth.activeDeviceName = localPlayerName;
    spotifyAuth.activeDeviceType = 'Computer';
    state.lastConfirmedApiDeviceId = webPlayerDeviceId;
    if (typeof updateActiveDeviceBadgeUI === 'function') {
      updateActiveDeviceBadgeUI({
        id: webPlayerDeviceId,
        name: localPlayerName,
        type: 'Computer',
        is_active: true
      });
    }
  }
  const nowMs = Date.now();
  const sdkShuffle = Boolean(sdkState.shuffle);
  if (nowMs >= (state.shuffleToggleLockUntil || 0) || sdkShuffle === Boolean(spotifyAuth.shuffleState)) {
    if (sdkShuffle === Boolean(spotifyAuth.shuffleState)) state.shuffleToggleLockUntil = 0;
    spotifyAuth.shuffleState = sdkShuffle;
  }
  const sdkRepeat = sdkState.repeat_mode === 2 ? 'track' : (sdkState.repeat_mode === 1 ? 'context' : 'off');
  if (nowMs >= (state.repeatToggleLockUntil || 0) || sdkRepeat === (spotifyAuth.repeatState || 'off')) {
    if (sdkRepeat === (spotifyAuth.repeatState || 'off')) state.repeatToggleLockUntil = 0;
    spotifyAuth.repeatState = sdkRepeat;
  }
  if (typeof updateShuffleButtonUI === 'function') updateShuffleButtonUI();
  if (typeof updateRepeatButtonUI === 'function') updateRepeatButtonUI();

  const curCleanId = cleanTrackId(cur.id || cur.uri);
  const curTitleLow = (cur.name || '').trim().toLowerCase();
  const rawNext = Array.isArray(sdkState.track_window.next_tracks) ? sdkState.track_window.next_tracks : [];
  const normFn = (typeof normalizeApiTrack === 'function') ? normalizeApiTrack : normalizeAutoplayTrack;
  const sdkNext = [];
  const seenSdkKeys = new Set();
  for (let i = 0; i < rawNext.length; i++) {
    const nt = normFn(rawNext[i]);
    if (!nt) continue;
    const ntCid = cleanTrackId(nt.id || nt.uri);
    const ntTitleLow = (nt.title || '').trim().toLowerCase();
    if ((curCleanId && ntCid === curCleanId) || (curTitleLow && ntTitleLow === curTitleLow)) continue;
    const key = ntCid || `${ntTitleLow}|${(nt.artist || '').toLowerCase()}`;
    if (seenSdkKeys.has(key)) continue;
    seenSdkKeys.add(key);
    sdkNext.push(nt);
  }
  const isSequentialNativeContext = Boolean(
    !state.isAutoplayQueue &&
    !spotifyAuth.shuffleState &&
    (state.activeContextType === 'album' || state.activeContextType === 'playlist') &&
    Array.isArray(state.contextUpcomingTracks) &&
    state.contextUpcomingTracks.length > 0
  );
  const sdkMatchesSequentialContext = !isSequentialNativeContext || (
    sdkNext.length > 0 && state.contextUpcomingTracks.some(ct => {
      if (!ct) return false;
      const cCid = cleanTrackId(ct.id || ct.uri);
      const cLow = (ct.title || ct.name || '').trim().toLowerCase();
      const sCid = cleanTrackId(sdkNext[0].id || sdkNext[0].uri);
      const sLow = (sdkNext[0].title || '').trim().toLowerCase();
      return (sCid && cCid && sCid === cCid) || (sLow && cLow && sLow === cLow);
    })
  );
  if (isSequentialNativeContext && sdkNext.length > 0 && !sdkMatchesSequentialContext) {
    state.hasPollutedCloudQueue = true;
    state.sdkNextTracks = [];
  }
  const keepCustomOrder = Boolean(
    state.hasCustomReorderedQueue &&
    Array.isArray(state.liveQueueTracks) &&
    state.liveQueueTracks.length > 0
  );
  const keepLocalContext = Boolean(
    (state.isLocalContextQueue || state.hasPollutedCloudQueue) &&
    Array.isArray(state.liveQueueTracks) &&
    state.liveQueueTracks.length > 0
  );
  const intent = state.userIntent;
  const isStaleTrackSwitchSdkEvent = Boolean(
    intent &&
    intent.type === 'track_switch' &&
    intent.isSpecificTrack &&
    Date.now() < intent.startedAt + 4200 &&
    !(intent.targetId && curCleanId === intent.targetId) &&
    !(intent.targetTitle && curTitleLow === intent.targetTitle.toLowerCase())
  );
  if (!keepCustomOrder && !keepLocalContext && !isStaleTrackSwitchSdkEvent) {
    state.sdkNextTracks = sdkNext;
  }

  if (!state.isAutoplayQueue && !keepCustomOrder && !keepLocalContext && !isStaleTrackSwitchSdkEvent && !state.isDraggingQueueRow && sdkNext.length > 0) {
    const merged = [...sdkNext];
    const seenMerged = new Set(seenSdkKeys);
    if (Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0) {
      for (const lt of state.liveQueueTracks) {
        if (!lt) continue;
        const cid = cleanTrackId(lt.id || lt.uri);
        const tLow = (lt.title || '').trim().toLowerCase();
        if ((curCleanId && cid === curCleanId) || (curTitleLow && tLow === curTitleLow)) continue;
        const key = cid || `${tLow}|${(lt.artist || '').toLowerCase()}`;
        if (seenMerged.has(key)) continue;
        seenMerged.add(key);
        merged.push(lt);
        if (merged.length >= 25) break;
      }
    }
    state.liveQueueTracks = merged.slice(0, 25);
    if (state.nowPlayingMode === 'queue' && typeof renderQueuePanelUI === 'function') {
      renderQueuePanelUI();
    }
  }

  const rawSec = Math.max(0, (sdkState.position || 0) / 1000);
  const incomingIsPlaying = !sdkState.paused;
  const sdkIsLoading = Boolean(sdkState.loading);

  if (incomingIsPlaying && sdkIsLoading) {
    scheduleSdkLoadingStuckWatchdog(curCleanId, cur.uri, cur.name);
  } else {
    clearSdkLoadingStuckWatchdog();
  }

  if (incomingIsPlaying && !sdkIsLoading && typeof setPlaybackBuffering === 'function') {
    const waitingForSpecificSwitch = Boolean(
      intent &&
      intent.type === 'track_switch' &&
      intent.isSpecificTrack &&
      Date.now() < intent.startedAt + 3400 &&
      !(intent.targetId && curCleanId === intent.targetId) &&
      !(intent.targetTitle && curTitleLow === intent.targetTitle.toLowerCase())
    );
    if (!waitingForSpecificSwitch) {
      setPlaybackBuffering(false);
    }
  }
  reconcileIncomingPlaybackState(cur, rawSec, incomingIsPlaying, 'sdk');

  if (!state.startupPlaybackChecked && incomingIsPlaying && !state.isNowPlayingOpen) {
    state.startupPlaybackChecked = true;
    openNowPlaying({ instant: true });
  }
}

window.onSpotifyWebPlaybackSDKReady = () => {
  console.log('[Spotify Web SDK] SDK listo en window');
  if (hasNativeAudioEngine()) return;
  if (!spotifyAuth.accessToken) return;
  initWebPlayer();
};

function initWebPlayer() {
  showPlayerStatus();
  if (hasNativeAudioEngine()) {
    startNativeEngine();
    return;
  }
  if (!window.Spotify || !spotifyAuth.accessToken || webPlayer) {
    return;
  }
  if (!spotifyAuth.activeDeviceId && typeof setDeviceConnectingUI === 'function') {
    setDeviceConnectingUI('connecting');
  }
  ensureWebPlayerReadyPromise();
  try {
    webPlayer = new window.Spotify.Player({
      name: getLocalWebPlayerName(),
      getOAuthToken: async cb => {
        const tokenIsFresh = (typeof isAccessTokenFresh === 'function')
          ? isAccessTokenFresh(5 * 60 * 1000)
          : Boolean(spotifyAuth.accessToken && lastTokenRefreshAt && (Date.now() - lastTokenRefreshAt < 25 * 60 * 1000));
        if (spotifyAuth.refreshToken && !tokenIsFresh) {
          await refreshSpotifyAccessToken();
        }
        cb(spotifyAuth.accessToken);
      },
      volume: 0.85,
      enableMediaSession: true
    });

    webPlayer.addListener('ready', ({ device_id }) => {
      console.log('[Spotify Web SDK] Conectado exitosamente con Device ID:', device_id);
      if (typeof logAppEvent === 'function') {
        logAppEvent('SDK', 'Web Player ready', {
          dev: device_id ? device_id.slice(0, 8) : 'none',
          connectMs: webPlayerConnectStartedAt ? (Date.now() - webPlayerConnectStartedAt) : 0
        });
      }
      webPlayerDeviceId = device_id;
      webPlayerReadyAt = Date.now();
      webPlayerConnecting = false;
      webPlayerTransferredOnce = false;
      if (resolveWebPlayerReady) {
        const resFn = resolveWebPlayerReady;
        resolveWebPlayerReady = null;
        resFn(device_id);
      }
      // Asociar el Web Player local salvo que otro dispositivo remoto confirmado esté reproduciendo activamente o lo haya elegido el usuario
      const isConfirmedExternalPlayback = !!(
        spotifyAuth.activeDeviceId &&
        spotifyAuth.activeDeviceId !== device_id &&
        (
          (state.lastConfirmedApiDeviceId === spotifyAuth.activeDeviceId && state.isPlaying) ||
          state.userSelectedDeviceId === spotifyAuth.activeDeviceId
        )
      );
      if (!isConfirmedExternalPlayback) {
        const localPlayerName = getLocalWebPlayerName();
        spotifyAuth.activeDeviceId = device_id;
        spotifyAuth.activeDeviceName = localPlayerName;
        spotifyAuth.activeDeviceType = 'Computer';
        if (typeof updateActiveDeviceBadgeUI === 'function') {
          updateActiveDeviceBadgeUI({
            id: device_id,
            name: localPlayerName,
            type: 'Computer',
            is_active: true
          });
        }
      }
      // Auto-resume playback after an in-app update reload (avoids silent dead old device_id)
      try {
        const rawResume = (typeof sessionStorage !== 'undefined') ? sessionStorage.getItem('sp_ota_resume_track') : null;
        if (rawResume) {
          sessionStorage.removeItem('sp_ota_resume_track');
          const snap = JSON.parse(rawResume);
          if (snap && snap.uri && snap.ts && (Date.now() - snap.ts) < 30000) {
            if (typeof logAppEvent === 'function') {
              logAppEvent('RESUME', `Auto-resume tras actualización: ${snap.title || snap.uri}`, { posMs: snap.posMs || 0, dev: device_id.slice(0, 8) });
            }
            const resumeCmdSeq = ++playbackActionSeq;
            setTimeout(() => {
              executeSpotifyPlay({ uris: [snap.uri], position_ms: Math.max(0, snap.posMs || 0) }, resumeCmdSeq, { suppressErrorUI: true });
            }, 350);
          }
        }
      } catch (_) { }
    });

    webPlayer.addListener('not_ready', ({ device_id }) => {
      console.warn('[Spotify Web SDK] Device ID desconectado:', device_id);
      if (typeof logAppEvent === 'function') {
        logAppEvent('SDK_ERR', 'Web Player not_ready (desconectado)', { deviceId: device_id });
      }
      if (webPlayerDeviceId === device_id) {
        webPlayerDeviceId = null;
        webPlayerReadyAt = 0;
        webPlayerConnecting = false;
        webPlayerTransferredOnce = false;
        resetWebPlayerReadyPromise();
      }
      if (state.userSelectedDeviceId === device_id) {
        state.userSelectedDeviceId = null;
      }
      if (spotifyAuth.activeDeviceId === device_id) {
        spotifyAuth.activeDeviceId = null;
        spotifyAuth.activeDeviceName = '';
        if (state.lastConfirmedApiDeviceId === device_id) {
          state.lastConfirmedApiDeviceId = null;
        }
      }
    });

    webPlayer.addListener('player_state_changed', sdkState => {
      if (!sdkState) return;
      handleWebPlayerStateChanged(sdkState);
    });

    webPlayer.addListener('initialization_error', ({ message }) => {
      console.error('[Spotify Web SDK] Error de inicialización:', message);
      webPlayerConnecting = false;
      if (typeof logAppEvent === 'function') {
        logAppEvent('SDK_ERR', `initialization_error: ${message || ''}`);
      }
      if (resolveWebPlayerReady) {
        const resFn = resolveWebPlayerReady;
        resolveWebPlayerReady = null;
        resFn(null);
      }
      if (!spotifyAuth.activeDeviceId && typeof setDeviceConnectingUI === 'function') {
        setDeviceConnectingUI('unavailable');
      }
    });
    webPlayer.addListener('authentication_error', ({ message }) => {
      console.error('[Spotify Web SDK] Error de autenticación:', message);
      // Forzar renovación real de OAuth en el próximo getOAuthToken del SDK
      lastTokenRefreshAt = 0;
      if (typeof logAppEvent === 'function') {
        logAppEvent('SDK_ERR', `authentication_error: ${message || ''}`);
      }
      if (!spotifyAuth.activeDeviceId && typeof setDeviceConnectingUI === 'function') {
        setDeviceConnectingUI('unavailable');
      }
      const isVisible = (typeof document === 'undefined' || !document.hidden);
      const isOnline = (typeof navigator === 'undefined' || navigator.onLine !== false);
      if (isVisible && isOnline && spotifyAuth.refreshToken && (Date.now() - lastSdkAuthRecoveryAt > 15000)) {
        lastSdkAuthRecoveryAt = Date.now();
        refreshSpotifyAccessToken().then(ok => {
          if (ok && (typeof document === 'undefined' || !document.hidden)) {
            reconnectWebPlayer('auth_error', 6000);
          }
        }).catch(() => {});
      }
    });
    webPlayer.addListener('account_error', ({ message }) => {
      console.error('[Spotify Web SDK] Error de cuenta (requiere Premium):', message);
      webPlayerConnecting = false;
      if (typeof logAppEvent === 'function') {
        logAppEvent('SDK_ERR', `account_error: ${message || ''}`);
      }
      if (resolveWebPlayerReady) {
        const resFn = resolveWebPlayerReady;
        resolveWebPlayerReady = null;
        resFn(null);
      }
      if (!spotifyAuth.activeDeviceId && typeof setDeviceConnectingUI === 'function') {
        setDeviceConnectingUI('unavailable');
      }
    });

    let lastPlaybackErrRecoveryAt = 0;
    webPlayer.addListener('playback_error', ({ message }) => {
      console.error('[Spotify Web SDK] Error de reproducción:', message);
      if (typeof logAppEvent === 'function') {
        logAppEvent('SDK_ERR', `playback_error: ${message || ''}`, {
          track: state.playingTrackTitle || '',
          id: state.playingTrackId || '',
          artist: state.playingArtist || ''
        });
      }
      // Auto-recover from wedged Android Widevine/EME session so no track stays permanently "vetada"
      const isVisible = (typeof document === 'undefined' || !document.hidden);
      const isOnline = (typeof navigator === 'undefined' || navigator.onLine !== false);
      const now = Date.now();
      if (
        isVisible &&
        isOnline &&
        state.isPlaying &&
        state.playingTrackUri &&
        !hasNativeAudioEngine() &&
        (now - lastPlaybackErrRecoveryAt > 10000)
      ) {
        lastPlaybackErrRecoveryAt = now;
        const recoverySeq = playbackActionSeq;
        const retryUri = state.playingTrackUri;
        const retryPosMs = Math.max(0, Math.round((state.currentTimeSec || 0) * 1000));
        if (typeof logAppEvent === 'function') {
          logAppEvent('RESUME', `Auto-recovery tras playback_error -> reconectando SDK`, {
            track: state.playingTrackTitle || '',
            posMs: retryPosMs
          });
        }
        reconnectWebPlayer('playback_error', 5500).then(async (freshId) => {
          if (!freshId || recoverySeq !== playbackActionSeq || !state.isPlaying) return;
          activateWebPlayerAudio(true);
          const body = (state.activeContextUri && (state.activeContextType === 'playlist' || state.activeContextType === 'album'))
            ? { context_uri: state.activeContextUri, offset: { uri: retryUri }, position_ms: retryPosMs }
            : { uris: [retryUri], position_ms: retryPosMs };
          await executeSpotifyPlay(body, recoverySeq, { preserveShuffle: true });
        }).catch(() => {});
      }
    });
    webPlayer.addListener('autoplay_failed', () => {
      console.warn('[Spotify Web SDK] Autoplay bloqueado por el navegador; se requiere interacción del usuario.');
      if (typeof logAppEvent === 'function') {
        logAppEvent('SDK_ERR', 'autoplay_failed (interacción requerida)', {
          track: state.playingTrackTitle || '',
          id: state.playingTrackId || ''
        });
      }
      webPlayerAudioActivated = false;
      if (typeof showToast === 'function') {
        showToast('Toca la pantalla o Play para activar el audio del navegador', true);
      }
    });

    webPlayerConnecting = true;
    webPlayerConnectStartedAt = Date.now();
    Promise.resolve(webPlayer.connect()).then(ok => {
      if (!ok && !webPlayerDeviceId) {
        webPlayerConnecting = false;
      }
    }).catch(() => {
      webPlayerConnecting = false;
    });
  } catch (e) {
    console.warn('[Spotify Web SDK] No soportado en este entorno:', e);
    if (resolveWebPlayerReady) {
      const resFn = resolveWebPlayerReady;
      resolveWebPlayerReady = null;
      resFn(null);
    }
    if (!spotifyAuth.activeDeviceId && typeof setDeviceConnectingUI === 'function') {
      setDeviceConnectingUI('unavailable');
    }
  }
}

// Always route playback to the local librespot receiver ("Echo Show 8") when available
let webPlayerAudioActivated = false;
let webPlayerResumeStale = false;
let lastAppHiddenAt = 0;

function activateWebPlayerAudio(force = false) {
  if (hasNativeAudioEngine()) return false;
  if (!webPlayer && window.Spotify && spotifyAuth.accessToken) {
    initWebPlayer();
  }
  if (!webPlayer || typeof webPlayer.activateElement !== 'function') return false;
  if (!force && webPlayerAudioActivated && !webPlayerResumeStale) return true;
  try {
    const res = webPlayer.activateElement();
    if (res && typeof res.then === 'function') {
      res.then(() => {
        webPlayerAudioActivated = true;
      }).catch(err => {
        webPlayerAudioActivated = false;
        console.warn('[Spotify Web SDK] activateElement rechazado:', err);
        if (typeof logAppEvent === 'function') {
          logAppEvent('SDK_ERR', `activateElement rechazado: ${(err && err.message) || err}`);
        }
      });
    } else {
      webPlayerAudioActivated = true;
    }
    return true;
  } catch (e) {
    webPlayerAudioActivated = false;
    if (typeof logAppEvent === 'function') {
      logAppEvent('SDK_ERR', `activateElement exception: ${(e && e.message) || e}`);
    }
    return false;
  }
}

function triggerNativeHaptic(pattern = 8) {
  try {
    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.vibrate === 'function' &&
      document.body &&
      document.body.classList.contains('layout-mobile')
    ) {
      navigator.vibrate(pattern);
    }
  } catch (e) { }
}

async function handleAppForegroundResume(triggerSource = 'visibility') {
  if (typeof document !== 'undefined' && document.hidden) return;
  const resumeStartMs = performance.now();
  const awayMs = lastAppHiddenAt > 0 ? Math.max(0, Date.now() - lastAppHiddenAt) : 0;
  lastAppHiddenAt = 0;

  // Android suspends EME/AudioContext while backgrounded -> force re-activation on next gesture/play
  webPlayerAudioActivated = false;
  webPlayerResumeStale = true;

  if (typeof logAppEvent === 'function') {
    logAppEvent('LIFE', `Foreground resume (${triggerSource})`, {
      awaySec: Number((awayMs / 1000).toFixed(1)),
      isPlaying: Boolean(state.isPlaying),
      track: state.playingTrackTitle || '',
      webDev: webPlayerDeviceId ? webPlayerDeviceId.slice(0, 8) : 'none',
      activeDev: spotifyAuth.activeDeviceId ? spotifyAuth.activeDeviceId.slice(0, 8) : 'none'
    });
  }

  // 0. Snap UI clock & lyrics immediately (<1ms) to the live native AudioTrack hardware clock
  if (typeof syncClockWithHardware === 'function' && syncClockWithHardware(true)) {
    if (typeof updateScrubberAndLyricsUI === 'function') updateScrubberAndLyricsUI(true);
    if (typeof window.wakeRenderLoop === 'function') window.wakeRenderLoop();
  }

  // 1. Android freezes setInterval while suspended: proactively refresh token if >35 min elapsed
  if (
    spotifyAuth.refreshToken &&
    spotifyAuth.clientId &&
    (lastTokenRefreshAt === 0 || (Date.now() - lastTokenRefreshAt) > 35 * 60 * 1000)
  ) {
    const tokOk = await refreshSpotifyAccessToken().catch(() => false);
    if (typeof logAppEvent === 'function') {
      logAppEvent('RESUME', `Token refresh en resume: ${tokOk ? 'OK' : 'FAIL'}`, { ms: Math.round(performance.now() - resumeStartMs) });
    }
    if (typeof document !== 'undefined' && document.hidden) return;
  }

  // 2. Verify local Spotify Web Playback SDK health & reconnect (reusing the same Player instance) if Android killed its socket
  if (spotifyAuth.accessToken && window.Spotify && !hasNativeAudioEngine()) {
    if (!webPlayer) {
      if (typeof logAppEvent === 'function') logAppEvent('RESUME', 'webPlayer ausente -> initWebPlayer()');
      initWebPlayer();
    } else if (!webPlayerDeviceId) {
      if (typeof logAppEvent === 'function') logAppEvent('RESUME', 'webPlayerDeviceId vacío -> reconnectWebPlayer');
      await reconnectWebPlayer('resume_no_device', 6000);
      if (typeof document !== 'undefined' && document.hidden) return;
    } else if (awayMs >= 12000 && !state.isPlaying) {
      // Comprobar si Spotify Connect dio de baja el Web Player mientras la app estuvo en segundo plano
      await sleepMs(150);
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!state.isPlaying && webPlayerDeviceId) {
        try {
          const devs = await fetchAvailableDevices();
          if (typeof document !== 'undefined' && document.hidden) return;
          if (Array.isArray(devs) && webPlayerDeviceId && !state.isPlaying) {
            const stillRegistered = devs.some(d => d && d.id === webPlayerDeviceId);
            if (typeof logAppEvent === 'function') {
              logAppEvent('RESUME', `Check zombie devices: registered=${stillRegistered}`, { count: devs.length, ms: Math.round(performance.now() - resumeStartMs) });
            }
            if (!stillRegistered) {
              await reconnectWebPlayer('pwa_resume_zombie', 6000);
              if (typeof document !== 'undefined' && document.hidden) return;
            }
          }
        } catch (_) { }
      }
    } else if (awayMs >= 5000 && typeof webPlayer.getCurrentState === 'function') {
      try {
        const t0 = performance.now();
        const sdkAlive = await Promise.race([
          webPlayer.getCurrentState(),
          new Promise((r) => setTimeout(() => r('__timeout__'), 1600))
        ]);
        if (typeof document !== 'undefined' && document.hidden) return;
        if (typeof logAppEvent === 'function') {
          logAppEvent('RESUME', `getCurrentState en resume: ${sdkAlive === '__timeout__' ? 'TIMEOUT' : (sdkAlive ? `paused=${sdkAlive.paused} pos=${Math.round(sdkAlive.position || 0)}` : 'null')}`, {
            ms: Math.round(performance.now() - t0)
          });
        }
        if (sdkAlive === '__timeout__') {
          await reconnectWebPlayer('resume_sdk_timeout', 6000);
          if (typeof document !== 'undefined' && document.hidden) return;
        }
      } catch (e) { }
    }
  }

  // 3. Immediately sync live playback state/position so UI & scrubber snap to reality
  if (spotifyAuth.accessToken && typeof pollSpotifyCurrentPlayback === 'function' && (typeof document === 'undefined' || !document.hidden)) {
    pollSpotifyCurrentPlayback();
  }

  // 4. If the app booted offline/hidden and never hydrated Library yet, load catalog now that we are online & visible
  const isOfflineResume = (typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.isOffline === 'function' && NetworkPolicy.isOffline());
  const libraryUnloaded = (typeof liveCatalog !== 'undefined') &&
    (!Array.isArray(liveCatalog.playlists) || liveCatalog.playlists.length === 0) &&
    !liveCatalog._loadAllInFlight;
  if (
    spotifyAuth.accessToken &&
    !isOfflineResume &&
    libraryUnloaded &&
    typeof loadAllRealSpotifyData === 'function' &&
    (typeof document === 'undefined' || !document.hidden)
  ) {
    if (typeof logAppEvent === 'function') {
      logAppEvent('LIB', `Resume (${triggerSource}): biblioteca vacía -> lanzando loadAllRealSpotifyData()`);
    }
    loadAllRealSpotifyData();
  }
}

if (typeof document !== 'undefined') {
  const onUserGesture = () => {
    if (!webPlayerAudioActivated || webPlayerResumeStale) {
      activateWebPlayerAudio(true);
    }
  };
  document.addEventListener('pointerdown', onUserGesture, { capture: true, passive: true });
  document.addEventListener('keydown', onUserGesture, { capture: true, passive: true });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      lastAppHiddenAt = Date.now();
      if (typeof logAppEvent === 'function') {
        logAppEvent('LIFE', 'App en segundo plano (hidden)', {
          isPlaying: Boolean(state.isPlaying),
          track: state.playingTrackTitle || '',
          posSec: Math.round(state.currentTimeSec || 0),
          webDev: webPlayerDeviceId ? webPlayerDeviceId.slice(0, 8) : 'none'
        });
      }
    } else {
      handleAppForegroundResume('visibility');
    }
  });

  window.addEventListener('pagehide', () => {
    lastAppHiddenAt = Date.now();
    if (typeof logAppEvent === 'function') {
      logAppEvent('LIFE', 'App pagehide', {
        isPlaying: Boolean(state.isPlaying),
        track: state.playingTrackTitle || ''
      });
    }
  });

  window.addEventListener('pageshow', (e) => {
    if (e && e.persisted) {
      handleAppForegroundResume('bfcache');
    }
  });

  window.addEventListener('online', () => {
    handleAppForegroundResume('online');
  });

  // Native Android ConnectivityManager push: instantly recover Web Playback SDK on Wi-Fi <-> 4G/5G handoff
  if (typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.subscribe === 'function') {
    let netReconnectTimer = null;
    NetworkPolicy.subscribe((next, prev) => {
      if (!next || !next.online) return;
      const cameOnline = prev && !prev.online;
      const ifaceSwitched = prev && prev.type && next.type && prev.type !== next.type && prev.type !== 'unknown' && next.type !== 'unknown';
      if (!cameOnline && !ifaceSwitched) return;
      clearTimeout(netReconnectTimer);
      netReconnectTimer = setTimeout(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        if (typeof uiLog === 'function') {
          uiLog('NET', `Cambio de red (${prev.type} -> ${next.type}, metered=${next.isMetered}) -> sincronizando`);
        }
        handleAppForegroundResume(cameOnline ? 'native_online' : 'native_handoff');
      }, cameOnline ? 600 : 1200);
    });
  }
}

async function findEngineDeviceId() {
  if (!spotifyAuth.engineDeviceName) return null;
  const devices = await fetchAvailableDevices(false);
  if (Array.isArray(devices) && devices.length > 0) {
    spotifyAuth.availableDevices = devices;
    const targetName = spotifyAuth.engineDeviceName.toLowerCase();
    const echo = devices.find(d => d && d.name && d.name.toLowerCase() === targetName);
    if (echo && echo.id) {
      spotifyAuth.engineDeviceId = echo.id;
      const isConfirmedExternal = Boolean(
        spotifyAuth.activeDeviceId &&
        spotifyAuth.activeDeviceId !== echo.id &&
        (
          (state.lastConfirmedApiDeviceId && state.lastConfirmedApiDeviceId === spotifyAuth.activeDeviceId) ||
          state.userSelectedDeviceId === spotifyAuth.activeDeviceId
        )
      );
      if (!isConfirmedExternal) {
        spotifyAuth.activeDeviceId = echo.id;
        spotifyAuth.activeDeviceName = echo.name;
        spotifyAuth.activeDeviceType = echo.type || 'Speaker';
        if (typeof updateActiveDeviceBadgeUI === 'function') {
          updateActiveDeviceBadgeUI(echo);
        }
      }
      return echo.id;
    }
  }
  return null;
}

function isAutoFallbackForbiddenDevice(device) {
  if (!device) return true;
  const t = (device.type || '').toLowerCase();
  return t === 'speaker' || t === 'tv' || t === 'casttv' || t === 'castvideo' || t === 'avr' || t === 'stb';
}

async function resolvePlaybackDeviceId() {
  // 1. Solo confiar en activeDeviceId si corresponde al Web Player local, motor nativo, elección manual o reproducción externa confirmada
  if (spotifyAuth.activeDeviceId) {
    const isLocalSdk = Boolean(webPlayerDeviceId && spotifyAuth.activeDeviceId === webPlayerDeviceId);
    const isNativeEngine = Boolean(spotifyAuth.engineDeviceId && spotifyAuth.activeDeviceId === spotifyAuth.engineDeviceId);
    const isUserPicked = Boolean(state.userSelectedDeviceId && spotifyAuth.activeDeviceId === state.userSelectedDeviceId);
    const isConfirmedApiDevice = Boolean(state.lastConfirmedApiDeviceId && spotifyAuth.activeDeviceId === state.lastConfirmedApiDeviceId);
    if (isLocalSdk || isNativeEngine || isUserPicked || isConfirmedApiDevice) {
      return spotifyAuth.activeDeviceId;
    }
    spotifyAuth.activeDeviceId = null;
    spotifyAuth.activeDeviceName = '';
    spotifyAuth.activeDeviceType = '';
  }

  // 1b. En Echo Show 8 con motor nativo librespot, enrutar siempre al dispositivo local ("Echo Show 8")
  if (hasNativeAudioEngine()) {
    let engineId = spotifyAuth.engineDeviceId || await findEngineDeviceId();
    if (!engineId) {
      startNativeEngine();
      await sleepMs(1200);
      engineId = await findEngineDeviceId();
    }
    if (engineId) {
      spotifyAuth.activeDeviceId = engineId;
      spotifyAuth.activeDeviceName = spotifyAuth.engineDeviceName;
      spotifyAuth.activeDeviceType = 'Speaker';
      if (typeof updateActiveDeviceBadgeUI === 'function') {
        updateActiveDeviceBadgeUI({
          id: engineId,
          name: spotifyAuth.engineDeviceName,
          type: 'Speaker',
          is_active: true
        });
      }
      return engineId;
    }
  }

  // 2. Si el Web Player del navegador está listo, usarlo
  if (webPlayerDeviceId) {
    const localPlayerName = getLocalWebPlayerName();
    spotifyAuth.activeDeviceId = webPlayerDeviceId;
    spotifyAuth.activeDeviceName = localPlayerName;
    spotifyAuth.activeDeviceType = 'Computer';
    if (typeof updateActiveDeviceBadgeUI === 'function') {
      updateActiveDeviceBadgeUI({
        id: webPlayerDeviceId,
        name: localPlayerName,
        type: 'Computer',
        is_active: true
      });
    }
    return webPlayerDeviceId;
  }

  // 3. Esperar brevemente a que el Web Playback SDK local termine de registrarse antes de consultar la API
  const readyDevId = await waitForWebPlayerReady(3500);
  if (readyDevId) {
    const localPlayerName = getLocalWebPlayerName();
    spotifyAuth.activeDeviceId = readyDevId;
    spotifyAuth.activeDeviceName = localPlayerName;
    spotifyAuth.activeDeviceType = 'Computer';
    if (typeof updateActiveDeviceBadgeUI === 'function') {
      updateActiveDeviceBadgeUI({
        id: readyDevId,
        name: localPlayerName,
        type: 'Computer',
        is_active: true
      });
    }
    return readyDevId;
  }

  const devices = await fetchAvailableDevices(false);
  if (Array.isArray(devices) && devices.length > 0) {
    spotifyAuth.availableDevices = devices;

    const safeActive = devices.find(d => d.is_active && !isAutoFallbackForbiddenDevice(d));
    // 4. JAMÁS enviar automáticamente a dispositivos tipo 'Speaker' o 'TV'/'CastTV' ni adoptar sesiones fantasma de SpotiEcho
    const safeDev = safeActive
      || devices.find(d => !isAutoFallbackForbiddenDevice(d) && !(d.name || '').includes('SpotiEcho'))
      || devices.find(d => !isAutoFallbackForbiddenDevice(d));
    if (safeDev && safeDev.id) {
      spotifyAuth.activeDeviceId = safeDev.id;
      spotifyAuth.activeDeviceName = safeDev.name || '';
      spotifyAuth.activeDeviceType = safeDev.type || '';
      if (typeof updateActiveDeviceBadgeUI === 'function') {
        updateActiveDeviceBadgeUI(safeDev);
      }
      return safeDev.id;
    }
  }

  return '';
}

async function getTargetDeviceQuery() {
  const devId = await resolvePlaybackDeviceId();
  return devId ? `?device_id=${devId}` : '';
}

let fetchDevicesInFlight = null;
let fetchDevicesCacheAt = 0;

async function fetchAvailableDevices(force = false) {
  if (!spotifyAuth.accessToken) return [];
  const now = Date.now();
  if (!force && Array.isArray(spotifyAuth.availableDevices) && spotifyAuth.availableDevices.length > 0 && (now - fetchDevicesCacheAt) < 2500) {
    return spotifyAuth.availableDevices;
  }
  if (fetchDevicesInFlight) {
    return fetchDevicesInFlight;
  }
  fetchDevicesInFlight = (async () => {
    try {
      const res = await spotifyFetch('/me/player/devices');
      if (res && Array.isArray(res.devices)) {
        fetchDevicesCacheAt = Date.now();
        spotifyAuth.availableDevices = res.devices;
        const active = res.devices.find(d => d.is_active);
        const shouldAdoptActive = Boolean(
          active && (
            (webPlayerDeviceId && active.id === webPlayerDeviceId) ||
            (spotifyAuth.engineDeviceId && active.id === spotifyAuth.engineDeviceId) ||
            (state.userSelectedDeviceId && active.id === state.userSelectedDeviceId) ||
            (state.lastConfirmedApiDeviceId && state.lastConfirmedApiDeviceId === active.id)
          )
        );
        if (shouldAdoptActive) {
          spotifyAuth.activeDeviceId = active.id;
          spotifyAuth.activeDeviceName = (active.id === webPlayerDeviceId) ? getLocalWebPlayerName() : active.name;
          spotifyAuth.activeDeviceType = active.type;
          if (typeof updateActiveDeviceBadgeUI === 'function') {
            updateActiveDeviceBadgeUI({
              ...active,
              name: spotifyAuth.activeDeviceName
            });
          }
        } else if (!spotifyAuth.activeDeviceId && hasNativeAudioEngine()) {
          const targetName = spotifyAuth.engineDeviceName.toLowerCase();
          const echo = res.devices.find(d =>
            (spotifyAuth.engineDeviceId && d.id === spotifyAuth.engineDeviceId) ||
            (d && d.name && d.name.toLowerCase() === targetName)
          );
          if (echo && echo.id) {
            spotifyAuth.engineDeviceId = echo.id;
            spotifyAuth.activeDeviceId = echo.id;
            spotifyAuth.activeDeviceName = echo.name;
            spotifyAuth.activeDeviceType = echo.type || 'Speaker';
            if (typeof updateActiveDeviceBadgeUI === 'function') {
              updateActiveDeviceBadgeUI(echo);
            }
          }
        } else if (!spotifyAuth.activeDeviceId && webPlayerDeviceId) {
          const localWebDev = res.devices.find(d => d.id === webPlayerDeviceId);
          if (localWebDev) {
            const localPlayerName = getLocalWebPlayerName();
            spotifyAuth.activeDeviceId = localWebDev.id;
            spotifyAuth.activeDeviceName = localPlayerName;
            spotifyAuth.activeDeviceType = localWebDev.type;
            if (typeof updateActiveDeviceBadgeUI === 'function') {
              updateActiveDeviceBadgeUI({
                ...localWebDev,
                name: localPlayerName
              });
            }
          }
        }
        return res.devices;
      }
    } catch (err) {
      console.warn('[Spotify Devices] Error fetching devices:', err);
    } finally {
      fetchDevicesInFlight = null;
    }
    return spotifyAuth.availableDevices || [];
  })();
  return fetchDevicesInFlight;
}

async function transferPlaybackToDevice(deviceId, play = true, options = {}) {
  activateWebPlayerAudio();
  if (!spotifyAuth.accessToken || !deviceId) return false;
  // If transferring away from our local Android librespot engine to an external Spotify Connect device,
  // immediately put the local engine in standby so it NEVER auto-resumes or steals playback back!
  const isTransferringToExternal = Boolean(
    typeof hasMobileNativeAudioEngine === 'function' &&
    hasMobileNativeAudioEngine() &&
    spotifyAuth.engineDeviceId &&
    deviceId !== spotifyAuth.engineDeviceId
  );
  if (isTransferringToExternal) {
    window.__transferringToExternalUntil = Date.now() + 5000;
  }
  try {
    const keepPlaying = (typeof play === 'boolean') ? play : Boolean(state.isPlaying);
    const res = await spotifyFetch('/me/player', {
      method: 'PUT',
      body: JSON.stringify({
        device_ids: [deviceId],
        play: keepPlaying
      })
    });
    if (!res || res.error) {
      if (isTransferringToExternal) window.__transferringToExternalUntil = 0;
      console.warn('[Spotify Devices] Transfer failed:', res && res.error ? res.error : 'no response');
      return false;
    }
    spotifyAuth.activeDeviceId = deviceId;
    state.lastConfirmedApiDeviceId = deviceId;
    if (isTransferringToExternal && window.SpotiEchoNative && typeof window.SpotiEchoNative.sendAudioEngineCommand === 'function') {
      try { window.SpotiEchoNative.sendAudioEngineCommand('TRANSFER_AWAY'); } catch (_) { }
      if (typeof logAppEvent === 'function') {
        logAppEvent('PLAY', `Transferido a dispositivo externo (${String(deviceId).slice(0, 8)}) -> standby local`);
      }
    }
    if (deviceId === webPlayerDeviceId) {
      webPlayerTransferredOnce = true;
      spotifyAuth.activeDeviceName = getLocalWebPlayerName();
      spotifyAuth.activeDeviceType = 'Computer';
    } else if (Array.isArray(spotifyAuth.availableDevices)) {
      const matched = spotifyAuth.availableDevices.find(d => d.id === deviceId);
      if (matched) {
        spotifyAuth.activeDeviceName = matched.name;
        spotifyAuth.activeDeviceType = matched.type;
      }
    }
    if (!options.silent) {
      setTimeout(pollSpotifyCurrentPlayback, 600);
    }
    return true;
  } catch (err) {
    console.warn('[Spotify Devices] Error transferring playback:', err);
    return false;
  }
}

// Start the native librespot engine with a fresh token (Echo Show or Mobile APK)
function startNativeEngine() {
  if (!spotifyAuth.accessToken) return;
  if (bridge && bridge.startEngine) {
    bridge.startEngine(spotifyAuth.accessToken);
    setTimeout(findEngineDeviceId, 1500);
    setTimeout(findEngineDeviceId, 4000);
    setTimeout(findEngineDeviceId, 10000);
    return;
  }
  if (typeof hasMobileNativeAudioEngine === 'function' && hasMobileNativeAudioEngine()) {
    const bitrate = resolveDesiredMobileBitrate();
    try {
      window.SpotiEchoNative.startAudioEngine(spotifyAuth.accessToken, bitrate);
    } catch (e) {
      console.warn('[NativeAudio] Failed to start mobile librespot:', e);
    }
    setTimeout(findEngineDeviceId, 1200);
    setTimeout(findEngineDeviceId, 3200);
    setTimeout(findEngineDeviceId, 7500);
  }
}

if (typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.subscribe === 'function') {
  NetworkPolicy.subscribe(() => {
    if (typeof hasMobileNativeAudioEngine === 'function' && hasMobileNativeAudioEngine()) {
      if (getMobileAudioQualityMode() === 'auto') {
        const nextBitrate = resolveDesiredMobileBitrate('auto');
        try {
          window.SpotiEchoNative.setAudioEngineBitrate(nextBitrate, !state.isPlaying);
        } catch (_) { }
      }
      if (typeof syncMobileAudioSettingsUI === 'function') {
        syncMobileAudioSettingsUI();
      }
    }
  });
}

const trackAlbumUriCache = new Map();

async function resolveNativeContextPayloadForUris(urisBody, cmdSeq) {
  const firstUri = urisBody && Array.isArray(urisBody.uris) ? urisBody.uris[0] : '';
  if (!firstUri || !firstUri.startsWith('spotify:track:')) return urisBody;
  const trackId = (typeof cleanTrackId === 'function') ? cleanTrackId(firstUri) : firstUri.replace('spotify:track:', '');
  const posMs = typeof urisBody.position_ms === 'number' ? urisBody.position_ms : 0;

  // 1. If playing from Liked Songs without custom queue/radio override, use native user collection context
  if (
    state.activeContextType === 'liked' &&
    spotifyAuth.userId &&
    !state.isAutoplayQueue &&
    !state.hasCustomReorderedQueue &&
    Array.isArray(liveCatalog.likedTracks) &&
    liveCatalog.likedTracks.some(t => t && cleanTrackId(t.id || t.uri) === trackId)
  ) {
    return {
      context_uri: `spotify:user:${spotifyAuth.userId}:collection`,
      offset: { uri: firstUri },
      position_ms: posMs
    };
  }

  // 2. Resolve track's album URI locally (0ms) or via /tracks/:id (cached in memory)
  let albumUri = trackAlbumUriCache.get(trackId) || '';
  if (!albumUri && state.playingAlbumId && (state.playingTrackUri === firstUri || cleanTrackId(state.playingTrackId) === trackId)) {
    const rawAlb = String(state.playingAlbumId).replace(/^alb_/, '');
    albumUri = rawAlb.startsWith('spotify:album:') ? rawAlb : `spotify:album:${rawAlb}`;
  }
  if (!albumUri) {
    const pools = [state.liveQueueTracks, state.contextUpcomingTracks, state.autoplaySessionTracks, liveCatalog.likedTracks];
    for (let p = 0; p < pools.length && !albumUri; p++) {
      const arr = pools[p];
      if (!Array.isArray(arr)) continue;
      const hit = arr.find(t => t && cleanTrackId(t.id || t.uri) === trackId && (t.albumUri || t.albumId));
      if (hit) {
        const rawAlb = String(hit.albumUri || hit.albumId).replace(/^alb_/, '');
        albumUri = rawAlb.startsWith('spotify:album:') ? rawAlb : `spotify:album:${rawAlb}`;
      }
    }
  }
  if (!albumUri && trackId) {
    const tr = await spotifyFetch(`/tracks/${encodeURIComponent(trackId)}`).catch(() => null);
    if (cmdSeq !== playbackActionSeq) return null;
    if (tr && tr.album && tr.album.uri) {
      albumUri = tr.album.uri;
    }
  }

  if (albumUri) {
    trackAlbumUriCache.set(trackId, albumUri);
    // When substituting album context for a custom/local URI list, mark singleTrackPlayback so player.js advances via skipNextTrack() at track end
    if (urisBody.uris.length > 1 || (Array.isArray(state.contextUpcomingTracks) && state.contextUpcomingTracks.length > 0)) {
      state.singleTrackPlayback = true;
    }
    return {
      context_uri: albumUri,
      offset: { uri: firstUri },
      position_ms: posMs
    };
  }
  return urisBody;
}

async function executeSpotifyPlay(playBody, cmdSeq, opts = {}) {
  const playPayloadSummary = (playBody && playBody.context_uri)
    ? playBody.context_uri
    : ((playBody && Array.isArray(playBody.uris) && playBody.uris[0])
      ? `${playBody.uris[0]} (+${Math.max(0, playBody.uris.length - 1)})`
      : 'resume');
  if (typeof setPlaybackBuffering === 'function') {
    setPlaybackBuffering(true);
  }

  // Ultra-fast <20ms local IPC path for Android native librespot (zero api.spotify.com round-trip!)
  // Spotify-standard: if librespot is mid-reconnect after background, wait briefly then queue command
  // in the native engine so it fires automatically the instant Spirc connects (never fall back to cloud 404!).
  const targetingLocalNative = Boolean(
    typeof hasMobileNativeAudioEngine === 'function' &&
    hasMobileNativeAudioEngine() &&
    (
      !spotifyAuth.activeDeviceId ||
      !spotifyAuth.engineDeviceId ||
      spotifyAuth.activeDeviceId === spotifyAuth.engineDeviceId
    )
  );
  if (targetingLocalNative && typeof isLocalNativeEngineDirectReady === 'function' && !isLocalNativeEngineDirectReady() && typeof waitForLocalNativeEngineReady === 'function') {
    if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(true, 'connecting');
    if (typeof logAppEvent === 'function') {
      logAppEvent('NATIVE', 'Motor nativo reconectando -> esperando listo antes de reproducir', { seq: cmdSeq });
    }
    const becameReady = await waitForLocalNativeEngineReady(7000, () => cmdSeq !== playbackActionSeq);
    if (cmdSeq !== playbackActionSeq) return null;
    if (becameReady && typeof logAppEvent === 'function') {
      logAppEvent('NATIVE', 'Motor nativo reconectado -> enviando IPC', { seq: cmdSeq });
    }
  }
  if (
    (typeof isLocalNativeEngineDirectReady === 'function' && isLocalNativeEngineDirectReady()) ||
    (targetingLocalNative && typeof sendNativeEngineCommand === 'function')
  ) {
    const posMs = (playBody && typeof playBody.position_ms === 'number') ? Math.max(0, Math.floor(playBody.position_ms)) : 0;
    const shufStr = (typeof opts.setShuffle === 'boolean') ? (opts.setShuffle ? 'true' : 'false') : '';
    const isDirectNow = typeof isLocalNativeEngineDirectReady === 'function' && isLocalNativeEngineDirectReady();
    let sent = false;
    if (playBody && playBody.context_uri) {
      let offsetToken = '';
      if (playBody.offset && typeof playBody.offset === 'object') {
        if (playBody.offset.uri) offsetToken = String(playBody.offset.uri);
        else if (typeof playBody.offset.position === 'number') offsetToken = String(Math.max(0, Math.floor(playBody.offset.position)));
      }
      sent = sendNativeEngineCommand(`LOAD_CONTEXT|${playBody.context_uri}|${offsetToken}|${posMs}|${shufStr}`);
    } else if (playBody && Array.isArray(playBody.uris) && playBody.uris.length > 0) {
      let cleanList = playBody.uris.filter(u => typeof u === 'string' && u.startsWith('spotify:track:')).slice(0, 80);
      // If starting a single track on native librespot while UI already holds a live queue, pass the queue along
      // so librespot never hits "no more tracks left in queue" on Next / end-of-track!
      if (cleanList.length === 1 && Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0) {
        const seen = new Set(cleanList);
        for (const qt of state.liveQueueTracks) {
          const u = qt && qt.uri ? qt.uri : '';
          if (u && u.startsWith('spotify:track:') && !seen.has(u)) {
            seen.add(u);
            cleanList.push(u);
            if (cleanList.length >= 50) break;
          }
        }
      }
      if (cleanList.length > 0) {
        sent = sendNativeEngineCommand(`LOAD_TRACKS|${cleanList.join(',')}|${posMs}`);
      }
    } else if (isDirectNow) {
      sent = sendNativeEngineCommand('PLAY');
    }
    if (sent) {
      if (typeof opts.setShuffle === 'boolean') {
        spotifyAuth.shuffleState = opts.setShuffle;
      }
      if (!isDirectNow && typeof showToast === 'function') {
        showToast('Reconectando audio… se reproducirá al instante', true);
      }
      if (typeof logAppEvent === 'function') {
        logAppEvent('NATIVE', isDirectNow ? `IPC play <5ms: ${playPayloadSummary}` : `IPC queued (reconnecting): ${playPayloadSummary}`);
      }
      return { _ok: true, _status: 204, _deviceId: spotifyAuth.engineDeviceId || 'native', _ipc: true, _queued: !isDirectNow };
    }
    if (targetingLocalNative && !isDirectNow) {
      if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(false);
      if (typeof showToast === 'function') showToast('Reconectando audio… intenta de nuevo en un segundo', false);
      return { error: { status: 503, message: 'Native audio engine still reconnecting' } };
    }
  }

  let targetDeviceId = await resolvePlaybackDeviceId();
  if (cmdSeq !== playbackActionSeq) {
    if (typeof logAppEvent === 'function') {
      logAppEvent('PLAY_SLOW', 'executeSpotifyPlay cancelado por cmdSeq', { cmdSeq, cur: playbackActionSeq, target: playPayloadSummary });
    }
    return null;
  }

  if (!targetDeviceId && !spotifyAuth.activeDeviceId) {
    if (typeof logAppEvent === 'function') {
      logAppEvent('PLAY_ERR', 'Sin dispositivo disponible al iniciar reproducción', {
        target: playPayloadSummary,
        track: state.playingTrackTitle || '',
        webSdkReady: Boolean(webPlayerDeviceId),
        online: typeof navigator !== 'undefined' ? navigator.onLine : true
      });
    }
    if (typeof setDeviceConnectingUI === 'function') {
      setDeviceConnectingUI('unavailable');
    }
  } else if (typeof logAppEvent === 'function') {
    logAppEvent('PLAY', `Solicitando play: ${state.playingTrackTitle || playPayloadSummary}`, {
      seq: cmdSeq,
      target: playPayloadSummary,
      dev: targetDeviceId ? (targetDeviceId === webPlayerDeviceId ? `WebSDK(${targetDeviceId.slice(0, 6)})` : targetDeviceId.slice(0, 8)) : 'none',
      xfered: Boolean(webPlayerTransferredOnce),
      stale: Boolean(webPlayerResumeStale),
      audioAct: Boolean(webPlayerAudioActivated)
    });
  }

  const buildDevQuery = id => (id ? `?device_id=${id}` : '');

  // NOTE: Do NOT call transferPlaybackToDevice(devId, false) before PUT /me/player/play?device_id=...
  // On Android WebView, pre-transferring starts loading the last paused track (loading=true) and then
  // PUT /play 100ms later collides with that in-flight Widevine/EME load, deadlocking the SDK in
  // { paused: false, loading: true } (scrubber advances in complete silence!). PUT /play?device_id=...
  // activates & plays in a single atomic command; transferPlaybackToDevice is reserved for 404/403 recovery.

  // Asegurar estado explícito de Shuffle antes de iniciar contexto/lista (evita reproducir álbumes en aleatorio residual)
  if (typeof opts.setShuffle === 'boolean' && Boolean(spotifyAuth.shuffleState) !== opts.setShuffle) {
    const shufDevParam = targetDeviceId ? `&device_id=${targetDeviceId}` : '';
    await spotifyFetch(`/me/player/shuffle?state=${opts.setShuffle ? 'true' : 'false'}${shufDevParam}`, {
      method: 'PUT'
    }).catch(() => null);
    spotifyAuth.shuffleState = opts.setShuffle;
    if (cmdSeq !== playbackActionSeq) return null;
  }

  let finalPlayBody = (playBody && typeof playBody === 'object' && typeof playBody.position_ms !== 'number')
    ? { ...playBody, position_ms: 0 }
    : playBody;

  if (
    hasNativeAudioEngine() &&
    targetDeviceId &&
    targetDeviceId === spotifyAuth.engineDeviceId &&
    finalPlayBody &&
    Array.isArray(finalPlayBody.uris) &&
    finalPlayBody.uris.length > 0 &&
    !finalPlayBody.context_uri
  ) {
    const resolvedBody = await resolveNativeContextPayloadForUris(finalPlayBody, cmdSeq);
    if (cmdSeq !== playbackActionSeq || !resolvedBody) return null;
    finalPlayBody = resolvedBody;
  }

  const playSentAt = Date.now();
  let playRes = await spotifyFetch(`/me/player/play${buildDevQuery(targetDeviceId)}`, {
    method: 'PUT',
    body: JSON.stringify(finalPlayBody)
  });
  if (cmdSeq !== playbackActionSeq) return null;

  if (!playRes || playRes.error) {
    const errStatus = (playRes && (playRes._status || (playRes.error && playRes.error.status))) || 0;
    const errMsg = (playRes && playRes.error && (playRes.error.message || playRes.error.reason)) || 'no_response';
    const isBulkUri403 = errStatus === 403 && Array.isArray(playBody.uris) && playBody.uris.length > 1;
    if (typeof logAppEvent === 'function' && !isBulkUri403) {
      logAppEvent('PLAY_ERR', `PUT /me/player/play falló (${errStatus}): ${errMsg}`, {
        target: playPayloadSummary,
        track: state.playingTrackTitle || '',
        dev: targetDeviceId ? targetDeviceId.slice(0, 8) : 'none',
        ms: Date.now() - playSentAt
      });
    }

    if (!isBulkUri403 && (errStatus === 404 || errStatus === 403 || errStatus === 502 || errStatus === 503 || !playRes)) {
      let recoverId = targetDeviceId;
      let reconnectedSdk = false;

      if (errStatus === 404 && recoverId && recoverId === webPlayerDeviceId && !hasNativeAudioEngine()) {
        const isFreshReady = Boolean(webPlayerReadyAt && (Date.now() - webPlayerReadyAt < 3500));
        if (isFreshReady) {
          // El device_id acaba de registrarse: esperar propagación en Spotify Connect antes de reconectar
          await sleepMs(750);
          if (cmdSeq !== playbackActionSeq) return null;
        } else {
          // Caso típico en PWA tras volver de segundo plano: el socket local murió en Spotify sin disparar not_ready
          const freshId = await reconnectWebPlayer('play_404_zombie', 6000);
          if (cmdSeq !== playbackActionSeq) return null;
          if (freshId) {
            recoverId = freshId;
            reconnectedSdk = true;
            activateWebPlayerAudio();
            // Dar margen a Spotify Connect para propagar el device_id recién reconectado
            await sleepMs(750);
            if (cmdSeq !== playbackActionSeq) return null;
          }
        }
      } else if (errStatus === 404 && recoverId !== webPlayerDeviceId) {
        if (hasNativeAudioEngine()) {
          const engineId = await findEngineDeviceId();
          if (cmdSeq !== playbackActionSeq) return null;
          if (engineId) recoverId = engineId;
        } else {
          const localId = webPlayerDeviceId || await waitForWebPlayerReady(3000);
          if (cmdSeq !== playbackActionSeq) return null;
          if (localId) recoverId = localId;
        }
      }

      if (recoverId) {
        let okTransfer = await transferPlaybackToDevice(recoverId, false, { silent: true });
        if (cmdSeq !== playbackActionSeq) return null;
        if (!okTransfer && reconnectedSdk) {
          // El device_id se acaba de reconectar: esperar propagación en Spotify Connect y reintentar transfer
          await sleepMs(900);
          if (cmdSeq !== playbackActionSeq) return null;
          okTransfer = await transferPlaybackToDevice(recoverId, false, { silent: true });
          if (cmdSeq !== playbackActionSeq) return null;
        } else if (!okTransfer && !reconnectedSdk && recoverId === webPlayerDeviceId && !hasNativeAudioEngine()) {
          // Aún no se había reconectado: reconectar la instancia actual una sola vez y dar margen de propagación
          const freshId = await reconnectWebPlayer('transfer_failed', 6000);
          if (cmdSeq !== playbackActionSeq) return null;
          if (freshId) {
            recoverId = freshId;
            reconnectedSdk = true;
            activateWebPlayerAudio();
            await sleepMs(750);
            if (cmdSeq !== playbackActionSeq) return null;
            okTransfer = await transferPlaybackToDevice(recoverId, false, { silent: true });
            if (cmdSeq !== playbackActionSeq) return null;
            if (!okTransfer) {
              await sleepMs(900);
              if (cmdSeq !== playbackActionSeq) return null;
              okTransfer = await transferPlaybackToDevice(recoverId, false, { silent: true });
              if (cmdSeq !== playbackActionSeq) return null;
            }
          }
        }
        if (okTransfer) {
          targetDeviceId = recoverId;
          await sleepMs(reconnectedSdk ? 350 : 250);
          if (cmdSeq !== playbackActionSeq) return null;
          playRes = await spotifyFetch(`/me/player/play${buildDevQuery(targetDeviceId)}`, {
            method: 'PUT',
            body: JSON.stringify(finalPlayBody)
          });
          if (cmdSeq !== playbackActionSeq) return null;
        } else if (errStatus === 404 && spotifyAuth.activeDeviceId === recoverId) {
          spotifyAuth.activeDeviceId = null;
        }
      }
    }
  }

  if (!playRes || playRes.error) {
    const errStatus = (playRes && (playRes._status || (playRes.error && playRes.error.status))) || 0;
    const errMsg = (playRes && playRes.error && (playRes.error.message || playRes.error.reason)) || 'no_response';
    const isBulkUri403 = errStatus === 403 && Array.isArray(playBody.uris) && playBody.uris.length > 1;
    if (!isBulkUri403 && typeof logAppEvent === 'function') {
      logAppEvent('PLAY_ERR', `Reproducción fallida tras reintento (${errStatus}): ${errMsg}`, {
        target: playPayloadSummary,
        track: state.playingTrackTitle || '',
        dev: targetDeviceId ? targetDeviceId.slice(0, 8) : 'none'
      });
    }
    if (!isBulkUri403 && !opts.suppressErrorUI) {
      state.isPlaying = false;
      if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(false);
      if (typeof updatePlayPauseIcons === 'function') updatePlayPauseIcons();
      if (typeof showToast === 'function') {
        showToast('No se pudo iniciar la reproducción en este dispositivo');
      }
    }
    return playRes || { error: { status: 0, message: 'No response' } };
  }

  // Watchdog no destructivo (2200ms): da margen al handshake DRM/Widevine inicial sin reiniciar audio en curso
  if (targetDeviceId && targetDeviceId === webPlayerDeviceId && webPlayer) {
    setTimeout(async () => {
      try {
        if (cmdSeq !== playbackActionSeq || !state.isPlaying || !isLocalWebPlayerActive()) return;
        if (!webPlayer || typeof webPlayer.getCurrentState !== 'function') return;
        const sdkState = await webPlayer.getCurrentState();
        if (cmdSeq !== playbackActionSeq || !state.isPlaying) return;

        if (sdkState && sdkState.track_window && sdkState.track_window.current_track) {
          const curT = sdkState.track_window.current_track;
          if (sdkState.paused) {
            if (typeof logAppEvent === 'function') {
              logAppEvent('PLAY_SLOW', `Watchdog 2.2s: SDK pausado en ${curT.name || curT.id} -> llamando resume()`, {
                posMs: Math.round(sdkState.position || 0),
                loading: Boolean(sdkState.loading),
                track: state.playingTrackTitle || ''
              });
            }
            activateWebPlayerAudio();
            if (typeof webPlayer.resume === 'function') {
              await webPlayer.resume().catch(() => {});
            }
          } else if (sdkState.loading) {
            if (typeof logAppEvent === 'function') {
              logAppEvent('PLAY_SLOW', `Watchdog 2.2s: SDK atascado en loading=true en ${curT.name || curT.id} -> armando recovery`, {
                posMs: Math.round(sdkState.position || 0),
                loading: true
              });
            }
            if (typeof scheduleSdkLoadingStuckWatchdog === 'function') {
              scheduleSdkLoadingStuckWatchdog(curT.id, curT.uri, curT.name);
            }
          } else {
            if (typeof logAppEvent === 'function' && (sdkState.position || 0) < 150) {
              logAppEvent('PLAY_SLOW', `Watchdog 2.2s: SDK dice playing pero pos=${Math.round(sdkState.position || 0)}ms`, {
                sdkTrack: curT.name || curT.id,
                loading: Boolean(sdkState.loading)
              });
            }
            if (typeof setPlaybackBuffering === 'function') {
              setPlaybackBuffering(false);
            }
          }
          return;
        }

        // Si el SDK ya emitió estado después del envío de /play, respetar la negociación sin reiniciar
        if (lastSdkStateEventAt >= playSentAt) {
          return;
        }

        // El SDK local sigue completamente vacío tras 2200ms y sin eventos recientes: intentar una transferencia única
        if (typeof logAppEvent === 'function') {
          logAppEvent('PLAY_SLOW', 'Watchdog 2.2s: Web SDK sin estado, reintentando transferencia', {
            target: playPayloadSummary,
            track: state.playingTrackTitle || ''
          });
        }
        const retransferred = await transferPlaybackToDevice(targetDeviceId, false, { silent: true });
        if (!retransferred || cmdSeq !== playbackActionSeq || !state.isPlaying) return;
        await sleepMs(220);
        if (cmdSeq !== playbackActionSeq || !state.isPlaying) return;

        if (lastSdkStateEventAt >= playSentAt) return;
        const lateState = await webPlayer.getCurrentState().catch(() => null);
        if (lateState && lateState.track_window && lateState.track_window.current_track) return;
        if (cmdSeq !== playbackActionSeq || !state.isPlaying) return;

        const retryRes = await spotifyFetch(`/me/player/play${buildDevQuery(targetDeviceId)}`, {
          method: 'PUT',
          body: JSON.stringify(finalPlayBody)
        });
        if (cmdSeq !== playbackActionSeq) return;
        if (!retryRes || retryRes.error) {
          if (typeof logAppEvent === 'function') {
            const rSt = (retryRes && (retryRes._status || (retryRes.error && retryRes.error.status))) || 0;
            const rMsg = (retryRes && retryRes.error && (retryRes.error.message || retryRes.error.reason)) || 'no_response';
            logAppEvent('PLAY_ERR', `Watchdog retry falló (${rSt}): ${rMsg}`, {
              target: playPayloadSummary,
              track: state.playingTitle || ''
            });
          }
          state.isPlaying = false;
          if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(false);
          if (typeof updatePlayPauseIcons === 'function') updatePlayPauseIcons();
          if (typeof showToast === 'function') {
            showToast('No se pudo activar el audio en SpotiEcho Web Player');
          }
        }
      } catch (err) {
        console.warn('[Spotify Watchdog Error]', err);
      }
    }, 2200);
  }

  if (playRes && typeof playRes === 'object') {
    playRes._deviceId = targetDeviceId;
  }
  return playRes;
}

async function playSpotifyContext(contextUri, offsetPosition = 0, upcomingSlice = [], opts = {}) {
  activateWebPlayerAudio();
  const cmdSeq = playbackActionSeq;
  if (typeof clearAutoplayRadioSession === 'function') clearAutoplayRadioSession();
  state.isLocalContextQueue = false;
  state.hasPollutedCloudQueue = false;
  state.singleTrackPlayback = false;
  state.sdkNextTracks = [];
  state.contextUpcomingTracks = Array.isArray(upcomingSlice) ? upcomingSlice : [];
  if (hasNativeAudioEngine()) {
    notifyNativeTrackLoading('');
    state.pcmFlowing = false;
    state.currentTimeSec = (typeof opts.positionMs === 'number' && opts.positionMs > 0) ? (opts.positionMs / 1000) : 0;
  }
  const body = { context_uri: contextUri };
  if (offsetPosition && typeof offsetPosition === 'object') {
    body.offset = offsetPosition;
  } else if (typeof offsetPosition === 'number' && offsetPosition >= 0) {
    body.offset = { position: offsetPosition };
  }
  if (typeof opts.positionMs === 'number' && opts.positionMs > 0) {
    body.position_ms = Math.floor(opts.positionMs);
  }
  const explicitShuffle = (typeof opts.setShuffle === 'boolean')
    ? opts.setShuffle
    : (!opts.preserveShuffle && spotifyAuth.shuffleState ? false : undefined);
  const playOpts = (typeof explicitShuffle === 'boolean') ? { ...opts, setShuffle: explicitShuffle } : opts;
  const playRes = await executeSpotifyPlay(body, cmdSeq, playOpts);
  if (cmdSeq !== playbackActionSeq || !playRes) return null;
  if (playRes.error) {
    console.warn('[Spotify Play Context Error]', playRes.error);
    return playRes;
  }
  setTimeout(pollSpotifyCurrentPlayback, 900);
  return playRes;
}

async function playSpotifyUris(urisArray, upcomingSlice = [], opts = {}) {
  activateWebPlayerAudio();
  const cmdSeq = playbackActionSeq;
  const cleanUris = Array.isArray(urisArray)
    ? urisArray.filter(u => typeof u === 'string' && u.length > 0 && !u.startsWith('spotify:local:'))
    : [];
  if (cleanUris.length === 0) return null;
  if (typeof logAppEvent === 'function') {
    logAppEvent('PLAY', `playSpotifyUris(${cleanUris.length})`, { seq: cmdSeq, first: cleanUris[0], auto: Boolean(opts && opts.keepAutoplaySession) });
  }

  // Limitar a 80 URIs por llamada a /me/player/play (el máximo de la API de Spotify es 100)
  const safeUris = cleanUris.slice(0, 80);

  state.singleTrackPlayback = safeUris.length === 1;
  state.isLocalContextQueue = Boolean(opts && opts.keepLocalContext);
  state.hasPollutedCloudQueue = Boolean(opts && opts.keepPollutedGuard);
  if (!opts || !opts.keepAutoplaySession) {
    if (typeof clearAutoplayRadioSession === 'function') clearAutoplayRadioSession();
  }
  state.sdkNextTracks = [];
  state.contextUpcomingTracks = Array.isArray(upcomingSlice) ? upcomingSlice : [];
  if (hasNativeAudioEngine()) {
    notifyNativeTrackLoading('');
    state.pcmFlowing = false;
    state.currentTimeSec = (typeof opts.positionMs === 'number' && opts.positionMs > 0) ? (opts.positionMs / 1000) : 0;
  }
  const explicitShuffle = (typeof opts.setShuffle === 'boolean')
    ? opts.setShuffle
    : (!opts.preserveShuffle && spotifyAuth.shuffleState ? false : undefined);
  const basePlayOpts = (typeof explicitShuffle === 'boolean') ? { ...opts, setShuffle: explicitShuffle } : opts;
  const urisBody = { uris: safeUris };
  if (typeof opts.positionMs === 'number' && opts.positionMs > 0) {
    urisBody.position_ms = Math.floor(opts.positionMs);
  }
  let playRes = await executeSpotifyPlay(
    urisBody,
    cmdSeq,
    safeUris.length > 1 ? { ...basePlayOpts, suppressErrorUI: true } : basePlayOpts
  );
  if (cmdSeq !== playbackActionSeq || !playRes) return null;

  // Si Spotify rechaza la lista masiva (p. ej. 403 Restriction Violated), reintentar inmediatamente con el URI individual.
  // Si el error fue 404 (Device not found tras recuperación), no duplicar otro ciclo de 5s contra un dispositivo ausente.
  const bulkErrStatus = (playRes && (playRes._status || (playRes.error && playRes.error.status))) || 0;
  if (playRes.error && safeUris.length > 1 && safeUris[0] && bulkErrStatus !== 404) {
    console.warn('[Spotify Play Uris Error, retrying single URI]', playRes.error);
    const singleBody = { uris: [safeUris[0]] };
    if (urisBody.position_ms) singleBody.position_ms = urisBody.position_ms;
    playRes = await executeSpotifyPlay(singleBody, cmdSeq, basePlayOpts);
    if (cmdSeq !== playbackActionSeq || !playRes) return null;
    if (!playRes.error) {
      state.singleTrackPlayback = true;
      if (Array.isArray(upcomingSlice) && upcomingSlice.length > 0) {
        state.isLocalContextQueue = true;
      }
    }
  } else if (playRes.error && safeUris.length > 1 && bulkErrStatus === 404 && !basePlayOpts.suppressErrorUI) {
    state.isPlaying = false;
    if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(false);
    if (typeof updatePlayPauseIcons === 'function') updatePlayPauseIcons();
    if (typeof showToast === 'function') {
      showToast('No se pudo iniciar la reproducción en este dispositivo');
    }
  }

  if (!playRes.error) {
    setTimeout(() => {
      if (cmdSeq !== playbackActionSeq) return;
      pollSpotifyCurrentPlayback();
      if (!state.isLocalContextQueue && typeof fetchAndRenderQueueForCurrentTrack === 'function') {
        fetchAndRenderQueueForCurrentTrack();
      }
    }, 900);
  }
  return playRes;
}

async function playSpotifyTrackUri(trackUri, upcomingSlice = [], opts = {}) {
  return playSpotifyUris([trackUri], upcomingSlice, opts);
}


// ==========================================================================
// SPOTIFY AUTOPLAY / RADIO ALGORITHM (delegates to Spotify-Native EchoRadio)
// ==========================================================================
function normalizeAutoplayTrack(t) {
  if (!t || (!t.id && !t.uri)) return null;
  const base = (typeof normalizeApiTrack === 'function')
    ? normalizeApiTrack(t)
    : (() => {
        const imgs = (t.album && Array.isArray(t.album.images)) ? t.album.images : [];
        const cover = imgs[0] ? imgs[0].url : (t.cover || DEFAULT_ALBUM_COVER);
        const thumb = imgs[imgs.length - 1] ? imgs[imgs.length - 1].url : (t.thumb || cover);
        const artistStr = Array.isArray(t.artists)
          ? t.artists.map(a => a.name).join(', ')
          : (t.artist || 'Artista');
        return {
          id: cleanTrackId(t.id || t.uri),
          uri: t.uri || (t.id ? `spotify:track:${t.id}` : ''),
          title: t.name || t.title || 'Track',
          artist: artistStr,
          album: (t.album && t.album.name) ? t.album.name : (t.album || ''),
          cover,
          thumb,
          duration: t.duration_ms ? Math.round(t.duration_ms / 1000) : (t.duration || 210)
        };
      })();
  if (!base) return null;
  // Preserve rich graph & BaRT metadata for EchoRadio scoring/feedback
  base.artists = Array.isArray(t.artists) ? t.artists : (base.artists || []);
  if (t.albumId) base.albumId = t.albumId;
  else if (t.album && t.album.id) base.albumId = t.album.id;
  if (t.year) base.year = t.year;
  if (t.radioChannel) base.radioChannel = t.radioChannel;
  if (t.radioReason) base.radioReason = t.radioReason;
  if (typeof t.radioScore === 'number') base.radioScore = t.radioScore;
  if (typeof t.isDiscovery === 'boolean') base.isDiscovery = t.isDiscovery;
  return base;
}

function recordAutoplayHistory(trackIdOrUri) {
  const cid = cleanTrackId(trackIdOrUri);
  if (!cid) return;
  if (!Array.isArray(state.autoplayHistoryIds)) state.autoplayHistoryIds = [];
  if (!state.autoplayHistoryIds.includes(cid)) {
    state.autoplayHistoryIds.push(cid);
    if (state.autoplayHistoryIds.length > 100) {
      state.autoplayHistoryIds.shift();
    }
  }
  if (typeof EchoRadio !== 'undefined' && typeof EchoRadio.markHistoryId === 'function') {
    EchoRadio.markHistoryId(cid);
  }
}

async function fetchSpotifyAutoplayTracks(seedTrack, limit = 12) {
  if (!spotifyAuth.accessToken || !seedTrack) return [];
  if (typeof EchoRadio !== 'undefined' && typeof EchoRadio.generateRadioTracks === 'function') {
    const generated = await EchoRadio.generateRadioTracks(seedTrack, limit);
    if (Array.isArray(generated) && generated.length > 0) {
      return generated.map(normalizeAutoplayTrack).filter(Boolean);
    }
  }
  return [];
}

async function enqueueTracksOnSpotify(tracks, devQ, cmdSeq, maxToQueue = 5) {
  if (!Array.isArray(tracks) || tracks.length === 0) return false;
  const qParam = devQ ? `&${devQ.replace(/^\?/, '')}` : '';
  let queuedCount = 0;
  for (const t of tracks.slice(0, maxToQueue)) {
    if (cmdSeq !== playbackActionSeq) return false;
    if (!t || !t.uri) continue;
    const res = await spotifyFetch(`/me/player/queue?uri=${encodeURIComponent(t.uri)}${qParam}`, {
      method: 'POST'
    });
    if (res && res.error) {
      console.warn('[Autoplay Queue Error]', res.error);
      break;
    }
    queuedCount++;
  }
  return queuedCount > 0;
}

async function playSingleTrackWithAutoplay(seedTrack) {
  activateWebPlayerAudio();
  if (!seedTrack || !seedTrack.uri) return null;
  const cleanId = cleanTrackId(seedTrack.id || seedTrack.uri);
  const targetId = cleanId || seedTrack.uri;
  const hasMatchingIntent = state.userIntent &&
    state.userIntent.type === 'track_switch' &&
    Date.now() < state.userIntent.expiresAt &&
    (!targetId || state.userIntent.targetId === targetId);
  const cmdSeq = hasMatchingIntent
    ? playbackActionSeq
    : lockUserPlaybackIntent('track_switch', {
        durationMs: 4200,
        prevId: state.playingTrackId || state.lastConfirmedApiTrackId || '',
        prevTitle: state.playingTrackTitle || state.lastConfirmedApiTrackTitle || '',
        targetId,
        targetTitle: seedTrack.name || seedTrack.title || 'Track',
        isSpecificTrack: true,
        targetIsPlaying: true
      });

  const seedNorm = normalizeAutoplayTrack({
    id: cleanId || seedTrack.uri,
    uri: seedTrack.uri,
    name: seedTrack.name || seedTrack.title || 'Track',
    artist: seedTrack.artist || '',
    artists: seedTrack.artists,
    album: seedTrack.album || '',
    cover: seedTrack.cover || DEFAULT_ALBUM_COVER,
    thumb: seedTrack.thumb || seedTrack.cover || DEFAULT_ALBUM_COVER,
    duration: seedTrack.duration || 210
  });

  // Note: Spotify's Spirc radio context (LOAD_RADIO -> spotify:station:track:<id>) returns 400 Bad Request,
  // leaving librespot with only 1 track and no next song. Instead, play seedTrack immediately via fast
  // native LOAD_TRACKS IPC below while EchoRadio generates the full radio queue in parallel.
  state.singleTrackPlayback = false;
  state.isLocalContextQueue = false;
  state.activeContextType = '';
  state.activeContextId = '';
  state.activeContextUri = '';
  state.activeContextName = '';
  state.isAutoplayQueue = true;
  state.autoplayLoading = true;
  state.autoplaySeedTrackId = cleanId || seedTrack.uri;
  state.autoplaySessionTracks = seedNorm ? [seedNorm] : [];
  state.autoplaySessionIndex = 0;
  state.contextUpcomingTracks = [];
  state.liveQueueTracks = [];
  state.sdkNextTracks = [];
  state.discoveryTracks = [];
  state.queueLoading = true;
  if (typeof EchoRadio !== 'undefined' && typeof EchoRadio.resetSession === 'function') {
    EchoRadio.resetSession(seedNorm || seedTrack);
  }
  recordAutoplayHistory(cleanId || seedTrack.uri);

  if (hasNativeAudioEngine()) {
    notifyNativeTrackLoading('');
    state.pcmFlowing = false;
    state.currentTimeSec = 0;
  }

  // Start playback immediately AND generate Spotify-native Radio queue (12 tracks) in parallel
  const playPromise = executeSpotifyPlay({ uris: [seedTrack.uri] }, cmdSeq);
  const autoplayPromise = fetchSpotifyAutoplayTracks(seedNorm || seedTrack, 12);

  const [playRes, autoplayTracks] = await Promise.all([playPromise, autoplayPromise]);
  if (cmdSeq !== playbackActionSeq) return playRes;

  const resolvedDevId = (playRes && playRes._deviceId) || spotifyAuth.activeDeviceId || webPlayerDeviceId || '';
  const devQ = resolvedDevId ? `?device_id=${resolvedDevId}` : '';

  state.autoplayLoading = false;
  state.queueLoading = false;

  if (!playRes || playRes.error) {
    console.warn('[Spotify Play Single+Autoplay Error]', playRes.error);
    state.isAutoplayQueue = false;
    state.autoplaySessionTracks = [];
    state.autoplaySessionIndex = -1;
    return playRes;
  }

  if (Array.isArray(autoplayTracks) && autoplayTracks.length > 0) {
    state.autoplaySessionTracks = seedNorm ? [seedNorm, ...autoplayTracks] : [...autoplayTracks];
    state.autoplaySessionIndex = 0;
    const upcoming = state.autoplaySessionTracks.slice(1);
    state.contextUpcomingTracks = upcoming;
    state.liveQueueTracks = upcoming;
    if (typeof savePlaybackContextSnapshot === 'function') {
      savePlaybackContextSnapshot(cleanId || seedTrack.uri, seedTrack.uri);
    }
    if (typeof renderQueuePanelUI === 'function') renderQueuePanelUI();
    if (typeof updateNowPlayingRightPanelMode === 'function') updateNowPlayingRightPanelMode();

    // Prewarm covers of first 3 upcoming tracks
    if (typeof prewarmImageUrls === 'function') {
      const nextThree = upcoming.slice(0, 3);
      prewarmImageUrls(nextThree.map(t => t.cover));
      prewarmImageUrls(nextThree.map(t => t.thumb || t.cover));
    }

    // Do NOT push Radio tracks to POST /me/player/queue: Spotify persists its User Queue across
    // context_uri switches and would hijack subsequent Album/Playlist playback with old Radio tracks.
    // Radio tracks advance via skipNextTrack() / end-of-track playSpotifyUris().
  } else {
    if (typeof renderQueuePanelUI === 'function') renderQueuePanelUI();
    if (typeof updateNowPlayingRightPanelMode === 'function') updateNowPlayingRightPanelMode();
  }

  setTimeout(pollSpotifyCurrentPlayback, 900);
  return playRes;
}

async function replenishAutoplayQueue() {
  if (!state.isAutoplayQueue || state.autoplayLoading || !spotifyAuth.accessToken) return;
  const currentQueue = state.liveQueueTracks || [];
  if (currentQueue.length >= 5) return;

  const session = Array.isArray(state.autoplaySessionTracks) ? state.autoplaySessionTracks : [];
  const activeIdx = Math.max(0, state.autoplaySessionIndex || 0);
  const seed = session[activeIdx] || session[session.length - 1] || currentQueue[currentQueue.length - 1] || {
    id: state.playingTrackId,
    uri: state.playingTrackUri,
    name: state.playingTrackTitle,
    artist: state.playingArtist,
    artists: state.playingArtists,
    artistId: state.playingArtistId
  };
  if (!seed || (!seed.id && !seed.uri)) return;

  state.autoplayLoading = true;
  if (state.nowPlayingMode === 'queue' && typeof renderQueuePanelUI === 'function') {
    renderQueuePanelUI();
  }
  const reqSeedId = cleanTrackId(seed.id || seed.uri);
  try {
    const moreTracks = await fetchSpotifyAutoplayTracks(seed, 10);
    // Cancel only if autoplay ended or the user switched to a different track (pause/play/seek must NOT drop fetched recommendations!)
    const curTrackId = cleanTrackId(state.playingTrackId || state.playingTrackUri);
    if (!state.isAutoplayQueue || (reqSeedId && curTrackId && reqSeedId !== curTrackId)) return;
    if (Array.isArray(moreTracks) && moreTracks.length > 0) {
      const existingIds = new Set(
        (state.autoplaySessionTracks || []).map(t => cleanTrackId(t.id || t.uri))
      );
      const fresh = moreTracks.filter(t => {
        const cid = cleanTrackId(t.id || t.uri);
        return cid && !existingIds.has(cid);
      });
      if (fresh.length > 0) {
        state.autoplaySessionTracks = [...(state.autoplaySessionTracks || []), ...fresh];
        const idx = Math.max(0, state.autoplaySessionIndex || 0);
        state.liveQueueTracks = state.autoplaySessionTracks.slice(idx + 1);
        state.contextUpcomingTracks = state.liveQueueTracks;
      }
    }
  } finally {
    state.autoplayLoading = false;
    if (state.nowPlayingMode === 'queue' && typeof renderQueuePanelUI === 'function') {
      renderQueuePanelUI();
    }
  }
}
