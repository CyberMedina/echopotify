/* ==========================================================================
   CORE: Native-Grade HD Haptic Engine (Samsung LRA / Android VibrationAttributes)
   - SILENT on ordinary taps (cards, rows, tabs, nav, back, search, mini-player)
     like real native iOS / Samsung One UI apps — zero "HTML buzz-on-click".
   - CRISP Samsung LRA HD primitives on tactile controls & expressive moments:
       * Popovers & Submenus (open bubble rise, crisp menu select, soft close)
       * Bottom Sheets & Modals (rise on open, soft thud at dismiss threshold,
         two-beat confirmation on device switch)
       * Sliders & Scrubber (micro-notches, 50% midpoint accent on settings,
         soft cushioned thud at 0%/100%)
       * Liquid Glass Switches & Dock Droplet (lift, tab crossing, rubber edge)
       * Now Playing mechanical micro-click on Play/Pause, panel toggles & Lyrics jump
   ========================================================================== */
'use strict';

(function () {
  const STORAGE_KEY = 'sp_haptics_enabled';
  const MIN_INTERVAL_MS = 18;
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

  function pulse(pattern, nativeKind = 'slider_tick', minGapMs = MIN_INTERVAL_MS) {
    if (!isSupported() || !isEnabled()) return false;
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (now - lastPulseAt < minGapMs) return false;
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
    // Sliders & scrubbers
    sliderTick() { return pulse(5, 'slider_tick', 18); },
    sliderMid() { return pulse(8, 'slider_mid', 26); },
    sliderBound() { return pulse(11, 'slider_bound', 35); },
    tick() { return pulse(5, 'slider_tick', 18); },
    // Popovers & submenus
    popoverOpen() { return pulse(7, 'popover_open', 28); },
    menuSelect() { return pulse(8, 'menu_select', 24); },
    popoverClose() { return pulse(4, 'popover_close', 24); },
    // Sheets & modals
    sheetOpen() { return pulse(9, 'sheet_open', 35); },
    sheetDismiss() { return pulse(10, 'sheet_dismiss', 40); },
    deviceSwitch() { return pulse([7, 28, 12], 'device_switch', 45); },
    // Dock droplet
    dockLift() { return pulse(8, 'dock_lift', 30); },
    dockEdge() { return pulse(10, 'dock_edge', 65); },
    // Mechanical switches & toggles
    toggle(isOn) {
      if (isOn === true) return pulse([6, 16, 10], 'toggle_on', 28);
      if (isOn === false) return pulse(6, 'toggle_off', 28);
      return pulse(8, 'toggle_on', 28);
    },
    // Now Playing mechanical controls
    playToggle(isPlaying) {
      return isPlaying ? pulse(8, 'play', 26) : pulse(6, 'pause', 26);
    },
    npPanel() { return pulse(6, 'np_panel', 24); },
    lyricJump() { return pulse(5, 'lyric_jump', 22); },
    // Signature Like / Unlike
    like() { return pulse([8, 36, 14], 'like', 35); },
    unlike() { return pulse(6, 'unlike', 28); },
    // Intentional gesture commits
    snap() { return pulse(9, 'snap', 28); },
    tap() { return pulse(9, 'snap', 28); },
    heavy() { return pulse(12, 'snap', 35); },
    impact() { return pulse(5, 'slider_tick', 18); }
  };

  window.Haptics = Haptics;

  // Curated tactile selectors ONLY (never cards, track rows, nav tabs, back buttons, or search!)
  const LIKE_SELECTOR = '#npFavBtn, .mini-like-btn, .track-row-like-btn, #npMoreLikeBtn';
  const PLAY_SELECTOR = '#npPlayPauseBtn, #miniPlayPauseBtn';
  const TOGGLE_SELECTOR = '.apple-switch, #npShuffleBtn, #npRepeatBtn, .theme-seg-btn, .seg-btn';
  const POPOVER_TRIGGER_SELECTOR = '#npMoreBtn, #albumMoreBtn, #artistMoreBtn';
  const POPOVER_ITEM_SELECTOR = '.lg-popover-item, .np-more-row';
  const SHEET_TRIGGER_SELECTOR = '#npDevicesBtn, .np-device-indicator-row, #miniDevicesBtn, #headerDevicesBtn, .album-editorial-wrap, #artistBioCard, #artistBioMoreBtn';
  const DEVICE_ROW_SELECTOR = '.device-other-row';
  const NP_PANEL_SELECTOR = '.np-dock-btn:not(.disabled)';
  const LYRIC_LINE_SELECTOR = '.lyric-line';

  if (typeof document !== 'undefined') {
    let lastTouchPointerDownAt = 0;

    // Record touch/pen pointerdown so we only fire haptics for touch interactions (not desktop mouse)
    document.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' || e.pointerType === 'pen') {
        lastTouchPointerDownAt = Date.now();
      }
    }, { passive: true, capture: true });

    // 1. Delegated HD Haptics for curated tactile controls
    // Apple Music-style slide-to-highlight + Samsung LRA tick inside .lg-popover-card / .np-more-actions
    const POPOVER_CONTAINER_SELECTOR = '.lg-popover-card, .np-more-actions';
    let activeMenuContainer = null;
    let activeMenuHoverEl = null;
    let menuTouchMoved = false;
    let menuTouchStartY = 0;

    function clearMenuHover() {
      if (activeMenuHoverEl) {
        activeMenuHoverEl.classList.remove('is-touch-hover');
        activeMenuHoverEl = null;
      }
      activeMenuContainer = null;
      menuTouchMoved = false;
    }

    document.addEventListener('touchstart', (e) => {
      const t = e.touches && e.touches[0];
      if (!t || !e.target || !e.target.closest) return;
      const container = e.target.closest(POPOVER_CONTAINER_SELECTOR);
      if (!container) return;
      activeMenuContainer = container;
      menuTouchStartY = t.clientY;
      menuTouchMoved = false;
      const item = e.target.closest(POPOVER_ITEM_SELECTOR);
      if (activeMenuHoverEl && activeMenuHoverEl !== item) {
        activeMenuHoverEl.classList.remove('is-touch-hover');
      }
      activeMenuHoverEl = item || null;
      if (activeMenuHoverEl) {
        activeMenuHoverEl.classList.add('is-touch-hover');
        if (isSupported() && isEnabled()) {
          Haptics.sliderTick();
        }
      }
    }, { passive: true });

    document.addEventListener('touchmove', (e) => {
      if (!activeMenuContainer) return;
      const t = e.touches && e.touches[0];
      if (!t) return;
      if (e.cancelable) e.preventDefault();
      if (Math.abs(t.clientY - menuTouchStartY) > 6) menuTouchMoved = true;
      const hit = document.elementFromPoint(t.clientX, t.clientY);
      const item = hit && hit.closest ? hit.closest(POPOVER_ITEM_SELECTOR) : null;
      if (item && activeMenuContainer.contains(item)) {
        if (item !== activeMenuHoverEl) {
          if (activeMenuHoverEl) activeMenuHoverEl.classList.remove('is-touch-hover');
          activeMenuHoverEl = item;
          activeMenuHoverEl.classList.add('is-touch-hover');
          if (isSupported() && isEnabled()) {
            Haptics.sliderTick();
          }
        }
      } else if (activeMenuHoverEl) {
        activeMenuHoverEl.classList.remove('is-touch-hover');
        activeMenuHoverEl = null;
      }
    }, { passive: false });

    document.addEventListener('touchend', () => {
      if (!activeMenuContainer) return;
      const targetItem = activeMenuHoverEl;
      const shouldActivate = menuTouchMoved;
      clearMenuHover();
      if (shouldActivate && targetItem && typeof targetItem.click === 'function') {
        if (isSupported() && isEnabled()) {
          Haptics.menuSelect();
        }
        targetItem.click();
      }
    }, { passive: true });

    document.addEventListener('touchcancel', clearMenuHover, { passive: true });

    document.addEventListener('click', (e) => {
      if (!isSupported() || !isEnabled()) return;
      if (Date.now() - lastTouchPointerDownAt > 1200) return;
      const target = e.target && e.target.closest ? e.target : null;
      if (!target) return;

      // Like / Unlike heartbeat
      const likeEl = target.closest(LIKE_SELECTOR);
      if (likeEl) {
        const isNowLiked = likeEl.classList.contains('liked') || likeEl.classList.contains('active');
        if (isNowLiked) Haptics.like();
        else Haptics.unlike();
        return;
      }

      // Submenu / Popover item selection
      if (target.closest(POPOVER_ITEM_SELECTOR)) {
        Haptics.menuSelect();
        return;
      }

      // Opening popover (•••)
      if (target.closest(POPOVER_TRIGGER_SELECTOR)) {
        Haptics.popoverOpen();
        return;
      }

      // Closing popover by tapping backdrop
      if (target.id === 'npMoreSheet' || target.id === 'npMoreBackdrop' || target.classList.contains('np-more-backdrop')) {
        Haptics.popoverClose();
        return;
      }

      // Switching audio device in AirPlay sheet
      if (target.closest(DEVICE_ROW_SELECTOR)) {
        Haptics.deviceSwitch();
        return;
      }

      // Opening Bottom Sheets (Devices / Editorial / Bio)
      if (target.closest(SHEET_TRIGGER_SELECTOR)) {
        Haptics.sheetOpen();
        return;
      }

      // Play / Pause dry mechanical micro-click
      const playEl = target.closest(PLAY_SELECTOR);
      if (playEl) {
        const isNowPlaying = Boolean(
          (typeof state !== 'undefined' && state && state.isPlaying) ||
          playEl.classList.contains('playing') ||
          playEl.getAttribute('aria-pressed') === 'true'
        );
        Haptics.playToggle(isNowPlaying);
        return;
      }

      // Now Playing dock panel toggles (Lyrics / Queue)
      if (target.closest(NP_PANEL_SELECTOR)) {
        Haptics.npPanel();
        return;
      }

      // Jumping to a verse in Lyrics
      if (target.closest(LYRIC_LINE_SELECTOR)) {
        Haptics.lyricJump();
        return;
      }

      // Switches & Segmented controls
      const toggleEl = target.closest(TOGGLE_SELECTOR);
      if (toggleEl) {
        if (toggleEl.classList.contains('apple-switch')) {
          const isOn = toggleEl.getAttribute('aria-checked') === 'true' || toggleEl.classList.contains('is-on') || toggleEl.classList.contains('active');
          Haptics.toggle(isOn);
        } else {
          Haptics.sliderTick();
        }
      }
    }, { passive: true, capture: false });

    // 2. Universal HD Notch Haptics for ALL <input type="range"> sliders
    //    (Volume slider #devicesVolSlider, Liquid Glass #lgIntensitySlider, Cync brightness, etc.)
    const sliderStates = new WeakMap();
    document.addEventListener('input', (e) => {
      if (!isSupported() || !isEnabled()) return;
      const el = e.target;
      if (!el || el.tagName !== 'INPUT' || el.type !== 'range') return;
      if (Date.now() - lastTouchPointerDownAt > 15000) return;

      const min = parseFloat(el.min);
      const max = parseFloat(el.max);
      const val = parseFloat(el.value);
      const lo = Number.isFinite(min) ? min : 0;
      const hi = Number.isFinite(max) ? max : 100;
      if (hi <= lo || !Number.isFinite(val)) return;

      const ratio = Math.max(0, Math.min(1, (val - lo) / (hi - lo)));
      const notches = 15;
      const step = Math.round(ratio * notches);
      const mid = (lo + hi) * 0.5;
      const hasMidDetent = el.id === 'lgIntensitySlider' || el.hasAttribute('data-mid-detent');
      const prev = sliderStates.get(el);

      if (!prev) {
        sliderStates.set(el, { step, val });
        return;
      }

      const hitEdge = (val <= lo && prev.val > lo) || (val >= hi && prev.val < hi);
      const crossedMid = hasMidDetent && ((prev.val < mid && val >= mid) || (prev.val > mid && val <= mid));

      if (hitEdge) {
        Haptics.sliderBound();
      } else if (crossedMid) {
        Haptics.sliderMid();
      } else if (step !== prev.step) {
        Haptics.sliderTick();
      }

      prev.step = step;
      prev.val = val;
    }, { passive: true, capture: true });

    // Reset slider state on pointerdown so initial grab doesn't phantom-tick
    document.addEventListener('pointerdown', (e) => {
      const el = e.target;
      if (!el || el.tagName !== 'INPUT' || el.type !== 'range') return;
      const min = parseFloat(el.min);
      const max = parseFloat(el.max);
      const val = parseFloat(el.value);
      const lo = Number.isFinite(min) ? min : 0;
      const hi = Number.isFinite(max) ? max : 100;
      if (hi <= lo || !Number.isFinite(val)) return;
      const ratio = Math.max(0, Math.min(1, (val - lo) / (hi - lo)));
      sliderStates.set(el, { step: Math.round(ratio * 15), val });
    }, { passive: true, capture: true });

    // 3. HD Scrubbing Detents for Now Playing Progress Scrubber (#npScrubberTrack)
    let scrubTrack = null;
    let scrubRect = null;
    let scrubLastNotch = -1;
    let scrubLastEdge = 0;

    document.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
      if (!isSupported() || !isEnabled()) return;
      const track = e.target && e.target.closest ? e.target.closest('#npScrubberTrack, .np-scrubber-wrap') : null;
      if (!track) return;
      const bar = document.getElementById('npScrubberTrack') || track;
      scrubTrack = bar;
      scrubRect = bar.getBoundingClientRect();
      if (scrubRect.width > 0) {
        const r = Math.max(0, Math.min(1, (e.clientX - scrubRect.left) / scrubRect.width));
        scrubLastNotch = Math.round(r * 24);
        scrubLastEdge = r <= 0.005 ? -1 : (r >= 0.995 ? 1 : 0);
        Haptics.sliderTick();
      }
    }, { passive: true, capture: true });

    document.addEventListener('pointermove', (e) => {
      if (!scrubTrack || !scrubRect || scrubRect.width <= 0) return;
      const r = Math.max(0, Math.min(1, (e.clientX - scrubRect.left) / scrubRect.width));
      const edge = r <= 0.005 ? -1 : (r >= 0.995 ? 1 : 0);
      const notch = Math.round(r * 24);
      if (edge !== 0 && edge !== scrubLastEdge) {
        Haptics.sliderBound();
        scrubLastEdge = edge;
        scrubLastNotch = notch;
      } else if (notch !== scrubLastNotch) {
        Haptics.sliderTick();
        scrubLastNotch = notch;
        scrubLastEdge = edge;
      }
    }, { passive: true, capture: true });

    const endScrub = () => {
      scrubTrack = null;
      scrubRect = null;
      scrubLastNotch = -1;
      scrubLastEdge = 0;
    };
    document.addEventListener('pointerup', endScrub, { passive: true, capture: true });
    document.addEventListener('pointercancel', endScrub, { passive: true, capture: true });
  }
})();
