/* ==========================================================================
   CONTROLLER: Screen Router, History Stack & Now Playing Overlay Transitions
   ========================================================================== */
'use strict';

// --------------------------------------------------------------------------
// 10. UI NAVIGATION, NATIVE PHONE BACK GESTURE (HISTORY API) & TRANSITIONS
// --------------------------------------------------------------------------
let isHandlingNativePopState = false;

function pushNativeBackStep(tag) {
  if (isHandlingNativePopState) return;
  // In native Capacitor APK, MainActivity routes hardware/gesture Back directly to window.handleNativeBackPress()
  // so pushing redundant window.history entries only bloats history.length.
  if (typeof window !== 'undefined' && window.SpotiEchoNative) return;
  if (typeof window === 'undefined' || !window.history || typeof window.history.pushState !== 'function') return;
  try {
    window.history.pushState({ spNav: tag || 'step', ts: Date.now() }, '');
  } catch (_) {}
}

if (typeof window !== 'undefined' && window.history && typeof window.history.replaceState === 'function') {
  try {
    if (!window.history.state || !window.history.state.spRoot) {
      window.history.replaceState({ spRoot: true }, '');
    }
  } catch (_) {}
}

function handleAppBackAction() {
  // 1. Close open popovers/sheets first (More Popover / Editorial / Devices)
  const npMoreSheet = document.getElementById('npMoreSheet');
  if (npMoreSheet && npMoreSheet.classList.contains('open')) {
    npMoreSheet.classList.remove('open');
    return true;
  }
  const editorialSheet = document.getElementById('albumEditorialSheet');
  if (editorialSheet && editorialSheet.classList.contains('open')) {
    editorialSheet.classList.remove('open');
    return true;
  }
  if (typeof devicesModal !== 'undefined' && devicesModal && devicesModal.classList.contains('open')) {
    if (typeof closeDevicesModal === 'function') closeDevicesModal();
    else devicesModal.classList.remove('open');
    return true;
  }
  // 2. Minimize Now Playing overlay
  if (state.isNowPlayingOpen) {
    closeNowPlaying();
    return true;
  }
  // 3. Navigate back from Album / Artist / Settings screen
  if (state.activeScreen === 'album' || state.activeScreen === 'artist' || state.activeScreen === 'settings') {
    goBack();
    return true;
  }
  // 4. Return from Library / Search to Home
  if (state.activeScreen === 'library' || state.activeScreen === 'search') {
    switchScreen('home', { isBack: true });
    return true;
  }
  return false;
}

if (typeof window !== 'undefined') {
  window.handleNativeBackPress = handleAppBackAction;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('popstate', () => {
    isHandlingNativePopState = true;
    try {
      handleAppBackAction();
    } finally {
      isHandlingNativePopState = false;
    }
  });
}

function normalizeNavEntityKey(screenName, rawId) {
  if (!rawId) return '';
  const str = String(rawId).trim();
  if (!str) return '';
  const ent = (typeof liveCatalog !== 'undefined' && liveCatalog && liveCatalog.entities)
    ? liveCatalog.entities[str]
    : null;
  if (screenName === 'artist') {
    if (ent && ent.spotifyId) return String(ent.spotifyId);
    const stripped = str.replace(/^art_/, '');
    if (/^[0-9A-Za-z]{22}$/.test(stripped)) return stripped;
    if (ent && (ent.name || ent.title)) return String(ent.name || ent.title).trim().toLowerCase();
    return stripped.toLowerCase();
  }
  if (screenName === 'album') {
    if (str === 'liked_songs' || (ent && ent.type === 'liked')) return 'liked_songs';
    if (ent && ent.spotifyId) return String(ent.spotifyId);
    return str.replace(/^(alb_|pl_)/, '');
  }
  return str;
}

function getScreenScrollTop(screenName) {
  if (!screenName) return 0;
  const sec = document.getElementById(`view-${screenName}`);
  return sec ? Math.max(0, Math.round(sec.scrollTop || 0)) : 0;
}

function switchScreen(screenName, opts = {}) {
  const isBack = Boolean(opts.isBack);
  const prevScreen = state.activeScreen;

  // Save scroll position of the screen we are leaving on the top of navStack
  if (!isBack && prevScreen && Array.isArray(state.navStack) && state.navStack.length > 0) {
    const topEntry = state.navStack[state.navStack.length - 1];
    if (topEntry && typeof topEntry === 'object' && topEntry.screen === prevScreen) {
      topEntry.scrollTop = getScreenScrollTop(prevScreen);
    }
  }

  // Cancel in-flight fetches ONLY for the detail screen we are leaving (never the one we are entering!)
  if (prevScreen && prevScreen !== screenName && (prevScreen === 'album' || prevScreen === 'artist')) {
    if (typeof window.invalidatePendingDetailLoads === 'function') {
      window.invalidatePendingDetailLoads(prevScreen);
    }
  }

  if (!isBack) {
    if (screenName === 'home' || screenName === 'library' || screenName === 'search' || screenName === 'login') {
      state.navStack = [{ screen: screenName, scrollTop: 0 }];
      if ((screenName === 'library' || screenName === 'search') && prevScreen !== screenName) {
        pushNativeBackStep(screenName);
      }
    } else {
      if (!Array.isArray(state.navStack) || state.navStack.length === 0) {
        state.navStack = [{ screen: 'home', scrollTop: 0 }];
      }
      const currentEntry = {
        screen: screenName,
        entityId: screenName === 'album' ? state.selectedEntityId : null,
        artistId: screenName === 'artist' ? state.selectedArtistId : null,
        artistHint: screenName === 'artist' ? (opts.artistHint || null) : null,
        navKey: screenName === 'album'
          ? normalizeNavEntityKey('album', state.selectedEntityId)
          : (screenName === 'artist' ? normalizeNavEntityKey('artist', state.selectedArtistId) : screenName),
        scrollTop: 0
      };

      // Deduplicate & trim cycles (e.g. Album A -> Artist -> Album A, or same artist opened via slug vs spotifyId)
      const existingIdx = state.navStack.findIndex(entry => {
        if (!entry) return false;
        const eScreen = typeof entry === 'string' ? entry : entry.screen;
        if (eScreen !== screenName) return false;
        if (screenName === 'album' && typeof entry === 'object') {
          const eKey = entry.navKey || normalizeNavEntityKey('album', entry.entityId);
          return Boolean(eKey && currentEntry.navKey && eKey === currentEntry.navKey);
        }
        if (screenName === 'artist' && typeof entry === 'object') {
          const eKey = entry.navKey || normalizeNavEntityKey('artist', entry.artistId);
          return Boolean(eKey && currentEntry.navKey && eKey === currentEntry.navKey);
        }
        return true;
      });

      if (existingIdx >= 0) {
        state.navStack = state.navStack.slice(0, existingIdx + 1);
        state.navStack[existingIdx] = { ...state.navStack[existingIdx], ...currentEntry };
      } else {
        pushNativeBackStep(screenName);
        state.navStack.push(currentEntry);
      }
    }
  }
  state.activeScreen = screenName;

  document.querySelectorAll('.screen-view').forEach(sec => {
    sec.classList.toggle('active', sec.id === `view-${screenName}`);
  });

  document.querySelectorAll('.dock-tab').forEach(tab => {
    const navTarget = tab.getAttribute('data-nav');
    tab.classList.toggle('active', navTarget === screenName);
  });

  if (
    typeof LiquidGlass !== 'undefined' &&
    typeof LiquidGlass.syncDockDroplet === 'function' &&
    (screenName === 'home' || screenName === 'library' || screenName === 'search')
  ) {
    const dockWasVisible = prevScreen === 'home' || prevScreen === 'library' || prevScreen === 'search';
    if (dockWasVisible && prevScreen !== screenName) {
      LiquidGlass.syncDockDroplet(screenName, { animate: true });
    } else {
      requestAnimationFrame(() => LiquidGlass.syncDockDroplet(screenName, { animate: false }));
    }
  }

  const miniEl = document.getElementById('miniPlayer');
  if (screenName === 'login') {
    document.body.classList.add('login-view-active');
    document.body.classList.remove('settings-view-active');
    if (miniEl) miniEl.style.display = 'none';
  } else if (screenName === 'settings') {
    document.body.classList.remove('login-view-active');
    document.body.classList.add('settings-view-active');
    if (miniEl) miniEl.style.display = 'none';
    const settingsSec = document.getElementById('view-settings');
    if (settingsSec) {
      settingsSec.scrollTop = 0;
      const bar = document.getElementById('settingsStickyBar');
      if (bar) bar.classList.remove('is-scrolled');
    }
    requestAnimationFrame(() => {
      if (typeof syncLiquidGlassSettingsUI === 'function') syncLiquidGlassSettingsUI();
      if (typeof LiquidGlass !== 'undefined' && typeof LiquidGlass.syncSlidingPills === 'function') {
        LiquidGlass.syncSlidingPills(document.getElementById('view-settings'));
      }
      if (window.AppUpdater && typeof window.AppUpdater.checkNow === 'function') {
        window.AppUpdater.checkNow({ force: false, allowAutoReload: false });
      }
    });
  } else {
    document.body.classList.remove('login-view-active', 'settings-view-active');
    if (miniEl && state.playingTrackId) miniEl.style.display = 'flex';
    if (screenName === 'library') {
      if (typeof LiquidGlass !== 'undefined' && typeof LiquidGlass.syncSlidingPills === 'function') {
        requestAnimationFrame(() => LiquidGlass.syncSlidingPills(document.getElementById('view-library')));
      }
      const libGrid = document.getElementById('libraryGrid6');
      const hasPlaylists = typeof liveCatalog !== 'undefined' && Array.isArray(liveCatalog.playlists) && liveCatalog.playlists.length > 0;
      const isOfflineLib = typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.isOffline === 'function' && NetworkPolicy.isOffline();
      if (!hasPlaylists && !isOfflineLib && typeof loadAllRealSpotifyData === 'function' && !liveCatalog._loadAllInFlight) {
        loadAllRealSpotifyData();
      }
      if (typeof renderLibrary === 'function' && (!libGrid || libGrid.children.length === 0 || !hasPlaylists)) {
        renderLibrary((typeof liveCatalog !== 'undefined' && liveCatalog.libraryFilter) || 'all');
      }
    }
  }

  if (screenName === 'album') {
    document.body.classList.add('album-view-active');
    document.body.classList.remove('artist-view-active');
    if (!document.body.classList.contains('album-dark-active') && !document.body.classList.contains('album-light-active')) {
      document.body.classList.add('album-dark-active');
    }
    const currentEntity = liveCatalog.entities[state.selectedEntityId];
    if (currentEntity) {
      if (state.selectedEntityId === 'liked_songs' || currentEntity.type === 'liked') {
        applyNeutralLikedTheme();
      } else {
        const primaryCover = currentEntity.cover || currentEntity.coverLarge;
        if (primaryCover && !primaryCover.startsWith('data:image')) {
          extractDynamicPaletteFromCover(primaryCover, true, [currentEntity.cover, currentEntity.coverLarge]);
        }
      }
    }
  } else if (screenName === 'artist') {
    document.body.classList.add('artist-view-active');
    document.body.classList.remove('album-view-active', 'album-dark-active', 'album-light-active');
    const currentArtist = liveCatalog.entities[state.selectedArtistId];
    const primaryCover = currentArtist ? (currentArtist.cover || currentArtist.coverLarge) : '';
    if (primaryCover && !primaryCover.startsWith('data:image')) {
      extractDynamicPaletteFromCover(primaryCover, true, [currentArtist.cover, currentArtist.coverLarge]);
    } else {
      // Never inherit a light/white album background when an uncached artist opens
      const rootEl = document.documentElement;
      rootEl.style.setProperty('--album-bg-top', '#171a21');
      rootEl.style.setProperty('--album-bg-mid', '#101218');
      rootEl.style.setProperty('--album-bg-bottom', '#0b0d11');
      rootEl.style.setProperty('--artist-play-bg', '#ffffff');
      rootEl.style.setProperty('--artist-play-fg', '#0a0b0d');
    }
  } else {
    document.body.classList.remove('album-view-active', 'artist-view-active', 'album-dark-active', 'album-light-active');
    if (
      screenName === 'home' &&
      prevScreen &&
      prevScreen !== 'home' &&
      prevScreen !== 'login' &&
      typeof HomeFeed !== 'undefined' &&
      typeof HomeFeed.onReturnToHome === 'function'
    ) {
      HomeFeed.onReturnToHome();
    }
  }

  if (typeof MotionArtwork !== 'undefined') {
    if (typeof MotionArtwork.syncAlbumPlayback === 'function') MotionArtwork.syncAlbumPlayback();
    if (typeof MotionArtwork.syncArtistVideoPlayback === 'function') MotionArtwork.syncArtistVideoPlayback();
  }
  if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor();

  if (isBack && typeof opts.restoreScrollTop === 'number') {
    const targetSec = document.getElementById(`view-${screenName}`);
    const savedY = Math.max(0, opts.restoreScrollTop);
    if (targetSec) {
      targetSec.scrollTop = savedY;
      requestAnimationFrame(() => {
        if (state.activeScreen === screenName) targetSec.scrollTop = savedY;
      });
    }
  }

  if (typeof uiLog === 'function') {
    const stackStr = (state.navStack || []).map(s => {
      if (typeof s !== 'object' || !s) return String(s || '');
      const id = s.screen === 'album' ? s.entityId : (s.screen === 'artist' ? s.artistId : '');
      return id ? `${s.screen}:${id}` : s.screen;
    }).join(' > ');
    uiLog('NAV', `switchScreen(${screenName})${isBack ? ' [BACK]' : ''} | stack: ${stackStr}`);
  }
}

function goBack() {
  if (state.isNowPlayingOpen) {
    closeNowPlaying();
    return;
  }

  // Cancel any in-flight detail fetch from the screen we are leaving
  if ((state.activeScreen === 'album' || state.activeScreen === 'artist') && typeof window.invalidatePendingDetailLoads === 'function') {
    window.invalidatePendingDetailLoads(state.activeScreen);
  }

  if (Array.isArray(state.navStack) && state.navStack.length > 1) {
    state.navStack.pop(); // Remover la pantalla actual
    const prev = state.navStack[state.navStack.length - 1];
    const prevScreen = (prev && typeof prev === 'object') ? (prev.screen || 'home') : (prev || 'home');
    const savedScroll = (prev && typeof prev === 'object' && typeof prev.scrollTop === 'number') ? prev.scrollTop : 0;

    // Re-render full detail view when returning to a previous Album/Playlist or Artist so zero stale DOM remains
    if (prev && typeof prev === 'object') {
      if (prevScreen === 'album' && prev.entityId && typeof openEntityDetail === 'function') {
        openEntityDetail(prev.entityId, { isBack: true, restoreScrollTop: savedScroll });
        return;
      }
      if (prevScreen === 'artist' && prev.artistId && typeof openArtistDetail === 'function') {
        openArtistDetail(prev.artistId, prev.artistHint || null, { isBack: true, restoreScrollTop: savedScroll });
        return;
      }
    }

    switchScreen(prevScreen, { isBack: true, restoreScrollTop: savedScroll });
  } else {
    state.navStack = [{ screen: 'home', scrollTop: 0 }];
    switchScreen('home', { isBack: true, restoreScrollTop: 0 });
  }
}

let npCloseAnimationTimer = null;
let npOpenTimer = null;
let resetNowPlayingSwipeState = () => {};

function openNowPlaying(opts = {}) {
  const instant = Boolean(opts && opts.instant);
  const wasOpen = Boolean(state.isNowPlayingOpen);
  state.isNowPlayingOpen = true;
  if (!wasOpen) {
    pushNativeBackStep('now-playing');
  }
  clearTimeout(npCloseAnimationTimer);
  clearTimeout(npOpenTimer);
  resetNowPlayingSwipeState();

  if (instant) {
    document.body.classList.add('np-fully-open');
    nowPlayingOverlay.style.transition = 'none';
    nowPlayingOverlay.classList.add('open');
    nowPlayingOverlay.style.transform = 'translate3d(0, 0, 0)';
  } else {
    // Asegurar que las vistas subyacentes se rendericen durante la transición y no queden en negro
    document.body.classList.remove('np-fully-open');

    // Cancelar cualquier transición previa inmediatamente y arrancar desde abajo
    nowPlayingOverlay.style.transition = 'none';
    nowPlayingOverlay.style.transform = 'translate3d(0, 100%, 0)';
    void nowPlayingOverlay.offsetHeight; // Forzar reflow para registrar posición inicial

    nowPlayingOverlay.classList.add('open');
    nowPlayingOverlay.style.transition = 'transform 0.44s cubic-bezier(0.16, 1, 0.3, 1)';
    nowPlayingOverlay.style.transform = 'translate3d(0, 0, 0)';

    npOpenTimer = setTimeout(() => {
      if (state.isNowPlayingOpen && nowPlayingOverlay.classList.contains('open')) {
        document.body.classList.add('np-fully-open');
        nowPlayingOverlay.style.transition = '';
      }
    }, 480);
  }

  // Al abrir Now Playing, garantizar que el fondo lava refleje fielmente la canción actual
  if (state.playingCover) {
    extractDynamicPaletteFromCover(state.playingCover, false);
  }

  if (typeof updateActiveDeviceBadgeUI === 'function') {
    if (spotifyAuth.activeDeviceName) {
      updateActiveDeviceBadgeUI({
        id: spotifyAuth.activeDeviceId,
        name: spotifyAuth.activeDeviceName,
        type: spotifyAuth.activeDeviceType || 'Computer',
        is_active: true
      });
    } else if (typeof fetchAvailableDevices === 'function') {
      fetchAvailableDevices();
    }
  }

  // En móvil retrato (Apple Music iOS), abrir siempre en vista Portada completa;
  // el usuario alterna a Letras o Cola con los botones inferiores.
  if (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait()) {
    state.userForcedCentered = true;
    state.nowPlayingMode = 'centered';
  }

  if (typeof updateNowPlayingRightPanelMode === 'function') {
    updateNowPlayingRightPanelMode();
  }

  if (state.hasValidLyrics && lyricsScrollTrack) {
    lyricsScrollTrack.classList.remove('lyrics-fade-out');
    requestAnimationFrame(() => {
      cacheLyricLineOffsets();
      updateScrubberAndLyricsUI(true);
    });
  } else if (state.playingTrackTitle && !state.hasValidLyrics && !state.lyricsLoading && typeof ensureLyricsLoadedForCurrentTrack === 'function') {
    ensureLyricsLoadedForCurrentTrack('open_np');
  }

  cacheLyricLineOffsets();
  updateScrubberAndLyricsUI(true);
  if (typeof MotionArtwork !== 'undefined') {
    if (typeof MotionArtwork.syncNowPlayingPlayback === 'function') MotionArtwork.syncNowPlayingPlayback();
    if (typeof MotionArtwork.syncAlbumPlayback === 'function') MotionArtwork.syncAlbumPlayback();
    if (typeof MotionArtwork.syncArtistVideoPlayback === 'function') MotionArtwork.syncArtistVideoPlayback();
  }
  if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor();
  if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor();
}

function closeNowPlaying(opts = {}) {
  state.startupPlaybackChecked = true;
  resetNowPlayingSwipeState();
  if (!state.isNowPlayingOpen && !nowPlayingOverlay.classList.contains('open')) return;

  if (typeof exitLyricsManualScroll === 'function') {
    exitLyricsManualScroll({ skipSnapBack: true });
  }
  state.isNowPlayingOpen = false;
  clearTimeout(npOpenTimer);
  clearTimeout(npCloseAnimationTimer);
  if (typeof MotionArtwork !== 'undefined') {
    if (typeof MotionArtwork.syncNowPlayingPlayback === 'function') MotionArtwork.syncNowPlayingPlayback();
    if (typeof MotionArtwork.syncAlbumPlayback === 'function') MotionArtwork.syncAlbumPlayback();
    if (typeof MotionArtwork.syncArtistVideoPlayback === 'function') MotionArtwork.syncArtistVideoPlayback();
  }
  if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor();

  // Revelar de inmediato las vistas subyacentes, miniplayer y dock para ver el fondo al bajar
  document.body.classList.remove('np-fully-open');

  const skipTransition = Boolean(opts && opts.skipTransition);
  if (skipTransition) {
    nowPlayingOverlay.classList.remove('open');
    nowPlayingOverlay.style.transition = '';
    nowPlayingOverlay.style.transform = 'translate3d(0, 100%, 0)';
    return;
  }

  // Animación de salida idéntica y simétrica en fluidez (deslizamiento hacia abajo a 60fps)
  const duration = (opts && typeof opts.duration === 'number') ? opts.duration : 0.38;
  nowPlayingOverlay.style.transition = `transform ${duration}s cubic-bezier(0.22, 1, 0.36, 1)`;
  nowPlayingOverlay.style.transform = 'translate3d(0, 100%, 0)';

  npCloseAnimationTimer = setTimeout(() => {
    if (!state.isNowPlayingOpen) {
      nowPlayingOverlay.classList.remove('open');
      nowPlayingOverlay.style.transition = '';
      nowPlayingOverlay.style.transform = 'translate3d(0, 100%, 0)';
    }
  }, Math.round(duration * 1000) + 30);
}

// Native Touch & Mouse Swipe-Down on Now Playing overlay to Dismiss
(function initNowPlayingSwipeDown() {
  const overlay = nowPlayingOverlay;
  if (!overlay) return;

  const grabberPill = document.getElementById('npGrabberPill');
  let startX = 0;
  let startY = 0;
  let startTime = 0;
  let isTracking = false;
  let isDragging = false;
  let currentDy = 0;
  let snapBackTimer = null;
  let cachedOverlayH = 640;
  let activeSwipeMode = null;
  let swipeRafId = null;
  let pendingSwipeVisualDy = null;

  function cancelPendingSwipeFrame() {
    if (swipeRafId !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(swipeRafId);
      else clearTimeout(swipeRafId);
      swipeRafId = null;
    }
    pendingSwipeVisualDy = null;
  }

  function detachSwipeWindowListeners() {
    if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
    if (activeSwipeMode === 'touch') {
      window.removeEventListener('touchmove', onWindowSwipeTouchMove, { passive: false });
      window.removeEventListener('touchend', onWindowSwipeTouchEnd);
      window.removeEventListener('touchcancel', onWindowSwipeTouchCancel);
    } else if (activeSwipeMode === 'mouse') {
      window.removeEventListener('mousemove', onWindowSwipeMouseMove);
      window.removeEventListener('mouseup', onWindowSwipeMouseUp);
    }
    activeSwipeMode = null;
  }

  function resetSwipeState(opts = {}) {
    const restoreTransform = Boolean(opts && opts.restoreTransform);
    const wasDragging = isDragging;
    cancelPendingSwipeFrame();
    detachSwipeWindowListeners();
    clearTimeout(snapBackTimer);
    snapBackTimer = null;
    isTracking = false;
    isDragging = false;
    currentDy = 0;
    state.isSwipingNowPlaying = false;
    if (grabberPill) {
      grabberPill.style.transform = '';
      grabberPill.style.background = '';
    }
    if (restoreTransform && wasDragging && state.isNowPlayingOpen && overlay.classList.contains('open')) {
      overlay.style.transition = '';
      overlay.style.transform = 'translate3d(0, 0, 0)';
      document.body.classList.add('np-fully-open');
    }
  }
  resetNowPlayingSwipeState = () => resetSwipeState({ restoreTransform: false });

  function isInsideReservedScrollArea(target, clientX) {
    const el = (target && target.nodeType === 3) ? target.parentElement : target;
    if (el && el.closest && el.closest('#npGrabberZone')) return false;
    const isSplitRightPanelOpen = state.nowPlayingMode === 'lyrics' || state.nowPlayingMode === 'queue';
    if (!isSplitRightPanelOpen) return false;
    if (el && el.closest && (el.closest('#npRightLyrics') || el.closest('#npRightColumn') || el.closest('#npRightQueue'))) {
      return true;
    }
    // En móvil retrato no existe división horizontal 40%/60%: permitir swipe-down desde el header compacto
    if (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait()) {
      return false;
    }
    if (typeof clientX === 'number') {
      const rect = overlay.getBoundingClientRect();
      if (rect && rect.width > 0 && ((clientX - rect.left) / rect.width) >= 0.40) {
        return true;
      }
    }
    return false;
  }

  function shouldIgnoreEvent(target, clientX) {
    if (state.isScrubbing || state.isDraggingQueueRow) return true;
    const el = (target && target.nodeType === 3) ? target.parentElement : target;
    if (isInsideReservedScrollArea(el, clientX)) return true;
    if (!el || !el.closest) return false;
    if (el.closest('#npGrabberZone')) return false;
    // 1. Scrubber track & volume track (interacción precisa de seek)
    if (el.closest('.np-scrubber-wrap') || el.closest('#npScrubberTrack') || el.closest('#npVolumeTrack')) return true;
    // 2. Botones de transporte y metadata interactiva
    if (el.closest('button, .np-transport-btn, .np-transport-row, .np-meta-actions, #npMetaTextCol')) return true;
    // 3. Botones dock inferiores (Letra / Cola / Traducir / Sing), favoritos y selector de dispositivo
    if (el.closest('.np-dock-btn, .np-dock-controls, .np-dock-cluster, .np-translate-fab, .np-sing-control, .np-circle-btn, #npDeviceIndicatorRow')) return true;
    // 4. Lista de cola scrolleada hacia abajo: permitir scroll interno de la cola
    const queueList = el.closest('#npQueueListContainer');
    if (queueList && queueList.scrollTop > 5) return true;
    return false;
  }

  function handleStart(mode, clientX, clientY, target) {
    resetSwipeState({ restoreTransform: true });
    if (!state.isNowPlayingOpen) return false;
    if (shouldIgnoreEvent(target, clientX)) return false;

    cachedOverlayH = overlay.offsetHeight || 640;
    startX = clientX;
    startY = clientY;
    startTime = Date.now();
    isTracking = true;
    isDragging = false;
    currentDy = 0;
    activeSwipeMode = mode;

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      if (mode === 'touch') {
        window.addEventListener('touchmove', onWindowSwipeTouchMove, { passive: false });
        window.addEventListener('touchend', onWindowSwipeTouchEnd, { passive: true });
        window.addEventListener('touchcancel', onWindowSwipeTouchCancel, { passive: true });
      } else {
        window.addEventListener('mousemove', onWindowSwipeMouseMove);
        window.addEventListener('mouseup', onWindowSwipeMouseUp);
      }
    }
    return true;
  }

  function handleMove(clientX, clientY, cancelableEvent) {
    if (!isTracking) return;
    if (!state.isNowPlayingOpen || state.isScrubbing || state.isDraggingQueueRow) {
      resetSwipeState({ restoreTransform: isDragging });
      return;
    }

    const vpScale = window._echoViewportScale || 1;
    const dx = (clientX - startX) / vpScale;
    const dy = (clientY - startY) / vpScale;

    if (!isDragging) {
      // Iniciar arrastre solo ante desplazamiento vertical deliberado hacia abajo (> 16px)
      if (dy > 16 && dy > Math.abs(dx) * 1.15) {
        isDragging = true;
        state.isSwipingNowPlaying = true;
        clearTimeout(npOpenTimer);
        clearTimeout(npCloseAnimationTimer);
        document.body.classList.remove('np-fully-open');
        overlay.style.transition = 'none';
        if (grabberPill) {
          grabberPill.style.transform = 'scaleX(1.30)';
          grabberPill.style.background = 'rgba(255, 255, 255, 0.90)';
        }
      } else if (Math.abs(dx) > 12 || dy < -10) {
        // Gesto lateral o hacia arriba: cancelar tracking y soltar listeners globales
        resetSwipeState({ restoreTransform: false });
        return;
      }
    }

    if (isDragging) {
      if (cancelableEvent && cancelableEvent.cancelable) {
        cancelableEvent.preventDefault();
      }
      currentDy = Math.max(0, dy);
      const dragLimit = Math.round(cachedOverlayH * 0.65);
      const visualDy = currentDy > dragLimit ? dragLimit + Math.round((currentDy - dragLimit) * 0.38) : currentDy;
      pendingSwipeVisualDy = visualDy;
      if (swipeRafId === null) {
        const flushSwipe = () => {
          swipeRafId = null;
          if (pendingSwipeVisualDy !== null && isDragging) {
            const y = pendingSwipeVisualDy;
            pendingSwipeVisualDy = null;
            overlay.style.transform = `translate3d(0, ${y}px, 0)`;
          }
        };
        if (typeof requestAnimationFrame === 'function') swipeRafId = requestAnimationFrame(flushSwipe);
        else flushSwipe();
      }
    }
  }

  function handleEnd() {
    if (!isTracking && !isDragging) return;
    cancelPendingSwipeFrame();
    detachSwipeWindowListeners();
    const wasDragging = isDragging;
    const finalDy = currentDy;
    const elapsed = Math.max(1, Date.now() - startTime);
    isTracking = false;
    isDragging = false;
    currentDy = 0;

    if (grabberPill) {
      grabberPill.style.transform = '';
      grabberPill.style.background = '';
    }

    if (!wasDragging) {
      state.isSwipingNowPlaying = false;
      return;
    }

    const velocityY = finalDy / elapsed; // px/ms

    // Umbral balanceado: más de 85px O flick rápido hacia abajo (> 0.45 px/ms y > 48px)
    if (finalDy > 85 || (finalDy > 48 && velocityY > 0.45)) {
      state.isNowPlayingOpen = false;
      clearTimeout(npOpenTimer);
      clearTimeout(npCloseAnimationTimer);
      clearTimeout(snapBackTimer);
      snapBackTimer = null;
      document.body.classList.remove('np-fully-open');
      if (typeof MotionArtwork !== 'undefined') {
        if (typeof MotionArtwork.syncNowPlayingPlayback === 'function') MotionArtwork.syncNowPlayingPlayback();
        if (typeof MotionArtwork.syncAlbumPlayback === 'function') MotionArtwork.syncAlbumPlayback();
        if (typeof MotionArtwork.syncArtistVideoPlayback === 'function') MotionArtwork.syncArtistVideoPlayback();
      }
      if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor();

      const remaining = Math.max(0, cachedOverlayH - finalDy);
      const exitDuration = Math.min(0.38, Math.max(0.20, remaining / (Math.max(velocityY, 1.4) * 1000)));

      overlay.style.transition = `transform ${exitDuration.toFixed(2)}s cubic-bezier(0.22, 1, 0.36, 1)`;
      overlay.style.transform = 'translate3d(0, 100%, 0)';

      npCloseAnimationTimer = setTimeout(() => {
        if (!state.isNowPlayingOpen) {
          overlay.classList.remove('open');
          overlay.style.transition = '';
          overlay.style.transform = 'translate3d(0, 100%, 0)';
        }
        state.isSwipingNowPlaying = false;
      }, Math.round(exitDuration * 1000) + 30);
    } else {
      // Rebotar suavemente a la posición abierta
      overlay.style.transition = 'transform 0.28s cubic-bezier(0.22, 1, 0.36, 1)';
      overlay.style.transform = 'translate3d(0, 0, 0)';

      clearTimeout(snapBackTimer);
      snapBackTimer = setTimeout(() => {
        snapBackTimer = null;
        if (state.isNowPlayingOpen && overlay.classList.contains('open')) {
          overlay.style.transition = '';
          document.body.classList.add('np-fully-open');
        }
        if (!isDragging) {
          state.isSwipingNowPlaying = false;
        }
      }, 300);
    }
  }

  function onWindowSwipeTouchMove(e) {
    if (!isTracking) return;
    if (!e.touches || e.touches.length !== 1) {
      resetSwipeState({ restoreTransform: isDragging });
      return;
    }
    handleMove(e.touches[0].clientX, e.touches[0].clientY, e);
  }

  function onWindowSwipeTouchEnd() {
    handleEnd();
  }

  function onWindowSwipeTouchCancel() {
    if (isDragging && currentDy > 85) {
      handleEnd();
    } else if (isDragging) {
      cancelPendingSwipeFrame();
      detachSwipeWindowListeners();
      isTracking = false;
      isDragging = false;
      currentDy = 0;
      if (grabberPill) {
        grabberPill.style.transform = '';
        grabberPill.style.background = '';
      }
      overlay.style.transition = 'transform 0.28s cubic-bezier(0.22, 1, 0.36, 1)';
      overlay.style.transform = 'translate3d(0, 0, 0)';
      clearTimeout(snapBackTimer);
      snapBackTimer = setTimeout(() => {
        snapBackTimer = null;
        if (state.isNowPlayingOpen && overlay.classList.contains('open')) {
          overlay.style.transition = '';
          document.body.classList.add('np-fully-open');
        }
        if (!isDragging) {
          state.isSwipingNowPlaying = false;
        }
      }, 300);
    } else {
      resetSwipeState({ restoreTransform: false });
    }
  }

  function onWindowSwipeMouseMove(e) {
    if (!isTracking) return;
    handleMove(e.clientX, e.clientY, e);
  }

  function onWindowSwipeMouseUp() {
    if (isTracking || isDragging) handleEnd();
  }

  // 1. TOUCH EVENTS (Nativo Echo Show 8 / Android)
  overlay.addEventListener('touchstart', (e) => {
    if (!e.touches || e.touches.length !== 1) {
      resetSwipeState({ restoreTransform: isDragging });
      return;
    }
    handleStart('touch', e.touches[0].clientX, e.touches[0].clientY, e.target);
  }, { passive: true });

  // 2. MOUSE EVENTS (Para pruebas en desktop)
  overlay.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    handleStart('mouse', e.clientX, e.clientY, e.target);
  });

  // 3. WHEEL SCROLL DOWN
  let wheelAccumulator = 0;
  let wheelResetTimer = null;
  overlay.addEventListener('wheel', (e) => {
    if (!state.isNowPlayingOpen) {
      wheelAccumulator = 0;
      return;
    }
    if (shouldIgnoreEvent(e.target, e.clientX) || (e.target && e.target.closest && e.target.closest('#npQueueListContainer'))) {
      wheelAccumulator = 0;
      return;
    }

    if (e.deltaY > 0) {
      wheelAccumulator += e.deltaY;
      clearTimeout(wheelResetTimer);
      wheelResetTimer = setTimeout(() => { wheelAccumulator = 0; }, 260);
      if (wheelAccumulator > 180) {
        wheelAccumulator = 0;
        closeNowPlaying();
      }
    } else {
      wheelAccumulator = 0;
    }
  }, { passive: true });
})();

// Horizontal Swipe Left / Right on Now Playing Cover Art -> Next / Previous Track
(function initNowPlayingCoverSwipeSkip() {
  const stage = (typeof npCoverStage !== 'undefined' && npCoverStage)
    ? npCoverStage
    : document.getElementById('npCoverStage');
  if (!stage) return;

  let startX = 0;
  let startY = 0;
  let startTime = 0;
  let isTracking = false;
  let isDragging = false;
  let currentDx = 0;
  let activeMode = null;
  let snapTimer = null;

  function canSwipeCover() {
    if (!state.isNowPlayingOpen || state.isScrubbing || state.isSwipingNowPlaying) return false;
    // On mobile portrait, only swipe the large artwork in centered view (not the 46px Lyrics/Queue mini-thumb)
    if (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait() && state.nowPlayingMode !== 'centered') {
      return false;
    }
    return true;
  }

  function detachListeners() {
    if (activeMode === 'touch') {
      window.removeEventListener('touchmove', onTouchMove, { passive: false });
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('touchcancel', onTouchCancel);
    } else if (activeMode === 'mouse') {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    }
    activeMode = null;
  }

  function resetVisual(animate = true) {
    clearTimeout(snapTimer);
    if (animate) {
      stage.style.transition = 'transform 0.28s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.24s ease';
      stage.style.transform = '';
      stage.style.opacity = '';
      snapTimer = setTimeout(() => {
        stage.style.transition = '';
      }, 290);
    } else {
      stage.style.transition = '';
      stage.style.transform = '';
      stage.style.opacity = '';
    }
  }

  function startTracking(mode, clientX, clientY) {
    if (!canSwipeCover()) return;
    detachListeners();
    clearTimeout(snapTimer);
    startX = clientX;
    startY = clientY;
    startTime = Date.now();
    isTracking = true;
    isDragging = false;
    currentDx = 0;
    activeMode = mode;

    if (mode === 'touch') {
      window.addEventListener('touchmove', onTouchMove, { passive: false });
      window.addEventListener('touchend', onTouchEnd, { passive: true });
      window.addEventListener('touchcancel', onTouchCancel, { passive: true });
    } else {
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    }
  }

  function handleMove(clientX, clientY, ev) {
    if (!isTracking) return;
    if (!canSwipeCover()) {
      isTracking = false;
      isDragging = false;
      detachListeners();
      resetVisual(true);
      return;
    }

    const vpScale = window._echoViewportScale || 1;
    const dx = (clientX - startX) / vpScale;
    const dy = (clientY - startY) / vpScale;

    if (!isDragging) {
      if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        isDragging = true;
        stage.style.transition = 'none';
      } else if (Math.abs(dy) > 14) {
        // Vertical gesture (swipe-down to dismiss): yield cleanly
        isTracking = false;
        detachListeners();
        return;
      }
    }

    if (isDragging) {
      if (ev && ev.cancelable) ev.preventDefault();
      currentDx = dx;
      const isMotionFullBleed = stage.classList.contains('has-motion-artwork') &&
        typeof Viewport !== 'undefined' && Viewport.isMobilePortrait();
      const maxShift = isMotionFullBleed ? 36 : 78;
      const damped = Math.sign(dx) * Math.min(maxShift, Math.abs(dx) * (isMotionFullBleed ? 0.34 : 0.62));
      const progress = Math.min(1, Math.abs(dx) / 140);
      const scale = isMotionFullBleed ? 1 : (1 - progress * 0.045);
      stage.style.transform = `translate3d(${damped.toFixed(1)}px, 0, 0) scale(${scale.toFixed(3)})`;
      stage.style.opacity = (1 - progress * 0.24).toFixed(3);
    }
  }

  function handleEnd(cancelled = false) {
    if (!isTracking && !isDragging) return;
    const wasDragging = isDragging;
    const finalDx = currentDx;
    const elapsed = Math.max(1, Date.now() - startTime);
    isTracking = false;
    isDragging = false;
    currentDx = 0;
    detachListeners();

    if (!wasDragging) return;

    const velocityX = Math.abs(finalDx) / elapsed;
    const triggered = !cancelled && (Math.abs(finalDx) > 54 || (Math.abs(finalDx) > 30 && velocityX > 0.35));

    if (triggered) {
      if (typeof Haptics !== 'undefined' && typeof Haptics.snap === 'function') {
        Haptics.snap();
      }
      if (finalDx < 0 && typeof skipNextTrack === 'function') {
        skipNextTrack();
      } else if (finalDx > 0 && typeof skipPrevTrack === 'function') {
        skipPrevTrack();
      }
    }

    resetVisual(true);
  }

  function onTouchMove(e) {
    if (!e.touches || e.touches.length !== 1) return;
    handleMove(e.touches[0].clientX, e.touches[0].clientY, e);
  }
  function onTouchEnd() { handleEnd(false); }
  function onTouchCancel() { handleEnd(true); }
  function onMouseMove(e) { handleMove(e.clientX, e.clientY, e); }
  function onMouseUp() { handleEnd(false); }

  stage.addEventListener('touchstart', (e) => {
    if (!e.touches || e.touches.length !== 1) return;
    startTracking('touch', e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: true });

  stage.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    startTracking('mouse', e.clientX, e.clientY);
  });
})();

// Sticky Translucent Header Bar on Scroll (Album on Mobile; Artist on Mobile & Echo/Landscape)
(function initMobileDetailStickyBars() {
  const configs = [
    {
      view: document.getElementById('view-album'),
      bar: document.getElementById('albumMobileStickyBar'),
      titleEl: document.getElementById('albumMobileStickyTitle'),
      sourceTitleEl: document.getElementById('albumDetailTitle'),
      threshold: 230,
      enableLandscape: false
    },
    {
      view: document.getElementById('view-artist'),
      bar: document.getElementById('artistMobileStickyBar'),
      titleEl: document.getElementById('artistMobileStickyTitle'),
      desktopTitleEl: document.getElementById('artistTopBarTitle'),
      desktopCenterEl: document.getElementById('artistTopBarCenter'),
      sourceTitleEl: document.getElementById('artistHeroTitle'),
      threshold: 250,
      landscapeThreshold: 200,
      enableLandscape: true
    }
  ];

  configs.forEach(({ view, bar, titleEl, desktopTitleEl, desktopCenterEl, sourceTitleEl, threshold, landscapeThreshold, enableLandscape }) => {
    if (!view || !bar || !titleEl) return;
    let rafPending = false;

    const update = () => {
      rafPending = false;
      const isMobile = typeof Viewport !== 'undefined' && Viewport.isMobilePortrait();
      const activeThreshold = isMobile ? threshold : (landscapeThreshold || threshold);
      const allowed = isMobile || Boolean(enableLandscape);
      const scrolled = allowed && view.classList.contains('active') && view.scrollTop > activeThreshold;
      if (scrolled && sourceTitleEl) {
        const nextTitle = (sourceTitleEl.textContent || '').trim();
        if (nextTitle) {
          if (titleEl.textContent !== nextTitle) titleEl.textContent = nextTitle;
          if (desktopTitleEl && desktopTitleEl.textContent !== nextTitle) desktopTitleEl.textContent = nextTitle;
        }
      }
      view.classList.toggle('is-scrolled', scrolled);
    };

    view.addEventListener('scroll', () => {
      if (!rafPending) {
        rafPending = true;
        requestAnimationFrame(update);
      }
    }, { passive: true });

    const scrollBackToTop = () => {
      if (!view.classList.contains('is-scrolled')) return;
      view.scrollTo({ top: 0, behavior: 'smooth' });
    };

    // Tap sticky bar or desktop sticky title/logo to smoothly scroll back to top
    bar.addEventListener('click', scrollBackToTop);
    if (desktopCenterEl) {
      desktopCenterEl.addEventListener('click', scrollBackToTop);
    } else if (desktopTitleEl) {
      desktopTitleEl.addEventListener('click', scrollBackToTop);
    }
  });
})();
