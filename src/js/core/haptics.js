/* ==========================================================================
   CORE: Native-Grade HD Haptic Engine (Samsung LRA / Android VibrationAttributes)
   - SILENT on ordinary taps (cards, rows, tabs, nav, play/pause, close) like
     real native iOS / Samsung One UI apps — zero "HTML buzz-on-click" feel.
   - CRISP HD LRA primitives ONLY on tactile controls & meaningful gestures:
       * Volume / Settings / Seek sliders (notch ticks + 0%/100% soft thud)
       * Liquid Glass switches & toggles (distinct ON / OFF snaps)
       * Like / Heartbeat double-pulse
       * Dock / Segmented pill drag crossing & swipe-to-skip commits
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
    // Ultra-fine Samsung LRA micro-notch for sliders, scrubbers & pill drags
    sliderTick() { return pulse(5, 'slider_tick', 18); },
    // Soft cushioned bottom-out thud when hitting 0% or 100% slider edge
    sliderBound() { return pulse(11, 'slider_bound', 35); },
    // Alias for fine mechanical detent ticks
    tick() { return pulse(5, 'slider_tick', 18); },
    // Distinct mechanical switch click (ON rising snap / OFF soft detent)
    toggle(isOn) {
      if (isOn === true) return pulse([6, 16, 10], 'toggle_on', 28);
      if (isOn === false) return pulse(6, 'toggle_off', 28);
      return pulse(8, 'toggle_on', 28);
    },
    // Signature heartbeat double-tap when saving to Liked Songs
    like() { return pulse([8, 36, 14], 'like', 35); },
    // Soft single release detent when un-liking
    unlike() { return pulse(6, 'unlike', 28); },
    // Crisp intentional gesture commit (swipe-skip track, long-press dock lift, device switch)
    snap() { return pulse(9, 'snap', 28); },
    // Legacy aliases mapped cleanly so existing callers stay compatible
    tap() { return pulse(9, 'snap', 28); },
    heavy() { return pulse(12, 'snap', 35); },
    impact() { return pulse(5, 'slider_tick', 18); }
  };

  window.Haptics = Haptics;

  // ONLY tactile controls get delegated click haptics (NO cards, rows, tabs, or regular buttons!)
  const LIKE_SELECTOR = [
    '#npFavBtn',
    '.mini-like-btn',
    '.track-row-like-btn',
    '#npMoreLikeBtn'
  ].join(',');

  const TOGGLE_SELECTOR = [
    '.apple-switch',
    '#npShuffleBtn',
    '#npRepeatBtn',
    '.theme-seg-btn',
    '.seg-btn'
  ].join(',');

  if (typeof document !== 'undefined') {
    let lastTouchPointerDownAt = 0;

    // Record touch/pen pointerdown so we only fire haptics for touch interactions (not desktop mouse)
    document.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' || e.pointerType === 'pen') {
        lastTouchPointerDownAt = Date.now();
      }
    }, { passive: true, capture: true });

    // 1. Delegated HD Haptics for Like & Toggle switches ONLY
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

      const toggleEl = target.closest(TOGGLE_SELECTOR);
      if (toggleEl) {
        const isSwitch = toggleEl.classList.contains('apple-switch');
        if (isSwitch) {
          // Switch aria-checked / .is-on toggles synchronously or on click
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
      // 15 discrete notches matches Android STREAM_MUSIC hardware steps 1:1
      const notches = 15;
      const step = Math.round(ratio * notches);
      const prev = sliderStates.get(el);

      if (!prev) {
        sliderStates.set(el, { step, val });
        return;
      }

      const hitEdge = (val <= lo && prev.val > lo) || (val >= hi && prev.val < hi);
      if (hitEdge) {
        Haptics.sliderBound();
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
