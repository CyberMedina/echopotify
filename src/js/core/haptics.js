/* ==========================================================================
   CORE: Calibrated PWA Haptic Feedback Engine (Android Linear Motor / LRA)
   Uses ultra-short 6–15ms pulses on pointerdown for crisp native-like ticks
   ========================================================================== */
'use strict';

(function () {
  const STORAGE_KEY = 'sp_haptics_enabled';
  const MIN_INTERVAL_MS = 28;
  let lastPulseAt = 0;

  function hasNativeHaptic() {
    return typeof window !== 'undefined' && Boolean(window.SpotiEchoNative && typeof window.SpotiEchoNative.haptic === 'function');
  }

  function isSupported() {
    return hasNativeHaptic() || (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function');
  }

  function isEnabled() {
    try {
      return localStorage.getItem(STORAGE_KEY) !== 'false';
    } catch (_) {
      return true;
    }
  }

  function setEnabled(enabled) {
    try {
      localStorage.setItem(STORAGE_KEY, enabled ? 'true' : 'false');
    } catch (_) { }
  }

  function pulse(pattern, nativeKind = 'tick') {
    if (!isSupported() || !isEnabled()) return false;
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (now - lastPulseAt < MIN_INTERVAL_MS) return false;
    lastPulseAt = now;
    if (hasNativeHaptic()) {
      try {
        window.SpotiEchoNative.haptic(nativeKind);
        return true;
      } catch (_) { }
    }
    try {
      return Boolean(navigator.vibrate(pattern));
    } catch (_) {
      return false;
    }
  }

  const Haptics = {
    isSupported,
    isEnabled,
    setEnabled,
    // Micro-tick (6ms): tabs, nav, cards, track rows, lyrics tap, modal close
    tick() { return pulse(6, 'tick'); },
    // Crisp primary tap (10ms): play/pause, next/prev, primary CTAs
    tap() { return pulse(10, 'tap'); },
    // Mechanical switch click (9ms): toggles, segmented controls, filter pills
    toggle() { return pulse(9, 'toggle'); },
    // Heartbeat double-tap: saving a track to Liked Songs
    like() { return pulse([8, 36, 14], 'like'); },
    // Soft single release tap: removing from Liked Songs
    unlike() { return pulse(7, 'unlike'); },
    // Firm confirmation (15ms): opening/closing Now Playing, switching devices
    heavy() { return pulse(15, 'heavy'); }
  };

  window.Haptics = Haptics;

  // Delegated zero-latency pointerdown haptics (touch/pen only)
  const PRIMARY_SELECTOR = [
    '#npPlayPauseBtn',
    '#miniPlayPauseBtn',
    '#albumPlayAllBtn',
    '#artistPlayBtn',
    '#npNextBtn',
    '#npPrevBtn',
    '#miniNextBtn',
    '.btn-spotify-landing',
    '.mix-card-play',
    '.banner-play-btn'
  ].join(',');

  const LIKE_SELECTOR = [
    '#npFavBtn',
    '.mini-like-btn',
    '.track-row-like-btn',
    '#npMoreLikeBtn'
  ].join(',');

  const TOGGLE_SELECTOR = [
    '.apple-switch',
    '.modal-setting-row:not(.is-disabled)',
    '.theme-seg-btn',
    '.seg-btn',
    '.home-filter-pill',
    '.search-filter-pill'
  ].join(',');

  const LIGHT_SELECTOR = [
    '.dock-tab',
    '.mobile-detail-fab',
    '.np-dock-btn:not(.disabled)',
    '.np-circle-btn',
    '.np-device-indicator-row',
    '#npRepeatBtn',
    '.album-back-btn',
    '.artist-nav-btn',
    '.settings-back-btn',
    '.settings-row-btn',
    '.profile-btn',
    '.modal-close-btn',
    '.devices-flyout-close',
    '.lg-popover-item',
    '.np-more-row',
    '.device-other-row',
    '.btn-circle-action',
    '.track-row',
    '.lyric-line',
    '.np-queue-row',
    '.quick-tile',
    '.quick-pick-row',
    '.media-card',
    '.artist-card',
    '.mix-card',
    '.recent-chip',
    '.category-card',
    '.mini-player-v1',
    '.album-editorial-wrap'
  ].join(',');

  if (typeof document !== 'undefined') {
    let lastTouchPointerDownAt = 0;

    // Record touch/pen pointerdown so we only fire haptics for touch taps (not desktop mouse clicks)
    document.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' || e.pointerType === 'pen') {
        lastTouchPointerDownAt = Date.now();
      }
    }, { passive: true, capture: true });

    // Fire on 'click' (never fires during scroll/swipe gestures!)
    document.addEventListener('click', (e) => {
      if (!isSupported() || !isEnabled()) return;
      if (Date.now() - lastTouchPointerDownAt > 1200) return;
      const target = e.target && e.target.closest ? e.target : null;
      if (!target) return;

      const likeEl = target.closest(LIKE_SELECTOR);
      if (likeEl) {
        const isNowLiked = likeEl.classList.contains('liked') || likeEl.classList.contains('active');
        if (isNowLiked) Haptics.like();
        else Haptics.unlike();
        return;
      }

      if (target.closest(PRIMARY_SELECTOR)) {
        Haptics.tap();
        return;
      }

      if (target.closest(TOGGLE_SELECTOR)) {
        Haptics.toggle();
        return;
      }

      if (target.closest(LIGHT_SELECTOR)) {
        Haptics.tick();
      }
    }, { passive: true, capture: false });
  }
})();
