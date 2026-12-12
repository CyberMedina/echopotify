/* ==========================================================================
   CORE: Viewport Strategy Controller & Observer
   - 'mobile-portrait'  -> Native 1:1 CSS pixels (Apple Music iOS vertical)
   - 'phone-landscape'  -> Inherited Echo Show landscape (1024x530 scaled)
   - 'echo-landscape'   -> Echo Show 8 / Tablet / Desktop (1024x640 scaled)
   ========================================================================== */
'use strict';

function isTextInputFocused() {
  const el = document.activeElement;
  if (!el) return false;
  const tag = (el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(el.isContentEditable);
}

const Viewport = (() => {
  const MOBILE_PORTRAIT_MAX_W = 600;
  const PHONE_LANDSCAPE_MAX_H = 500;
  const ECHO_BASE_W = 1024;
  const ECHO_BASE_H = 640;
  const PHONE_LANDSCAPE_BASE_H = 530;

  const lastStableViewport = { w: 0, h: 0 };
  const listeners = new Set();
  let currentMode = (typeof state !== 'undefined' && state.layoutMode) ? state.layoutMode : 'echo-landscape';
  let fitTimers = [];

  function resolveMode(vw, vh) {
    if (vw < vh && vw < MOBILE_PORTRAIT_MAX_W) {
      return 'mobile-portrait';
    }
    if (vw > vh && vh <= PHONE_LANDSCAPE_MAX_H) {
      return 'phone-landscape';
    }
    return 'echo-landscape';
  }

  function notifyListeners(payload) {
    listeners.forEach((fn) => {
      try {
        fn(payload);
      } catch (err) {
        console.warn('[Viewport] Listener error:', err);
      }
    });
  }

  function fit() {
    if (typeof echoViewport === 'undefined' || !echoViewport) return;

    const vw = window.innerWidth || document.documentElement.clientWidth || ECHO_BASE_W;
    const vh = window.innerHeight || document.documentElement.clientHeight || ECHO_BASE_H;
    if (vw <= 10 || vh <= 10) return;

    // Guard against Android/iOS soft keyboard shrinking viewport height while typing
    const isSameOrientation = lastStableViewport.w > 0 && Math.abs(vw - lastStableViewport.w) <= 48;
    const isKeyboardShrink = isTextInputFocused() && isSameOrientation && vh < lastStableViewport.h * 0.85;
    if (isKeyboardShrink) {
      if (document.body && document.body.classList) {
        document.body.classList.add('keyboard-open');
      }
      return;
    }

    if (document.body && document.body.classList) {
      document.body.classList.remove('keyboard-open');
    }

    lastStableViewport.w = vw;
    lastStableViewport.h = vh;

    const prevMode = currentMode;
    const nextMode = resolveMode(vw, vh);
    currentMode = nextMode;

    if (typeof state !== 'undefined') {
      state.layoutMode = nextMode;
    }

    const isMobile = nextMode === 'mobile-portrait';
    const isPhoneLandscape = nextMode === 'phone-landscape';

    if (document.body && document.body.classList) {
      document.body.classList.toggle('layout-mobile', isMobile);
      document.body.classList.toggle('phone-landscape', isPhoneLandscape);
    }

    if (isMobile) {
      // Strategy A: Native 1:1 CSS pixels for Apple Music iOS vertical experience
      window._echoViewportScale = 1;
      echoViewport.style.transform = 'none';
      echoViewport.style.width = '100%';
      echoViewport.style.height = '100%';
      if (echoViewport.style && typeof echoViewport.style.setProperty === 'function') {
        echoViewport.style.setProperty('--viewport-w', `${vw}px`);
        echoViewport.style.setProperty('--viewport-h', `${vh}px`);
      }
    } else {
      // Strategy B & C: Inherited Echo Show 8 / Phone Landscape canvas scaling
      const baseW = ECHO_BASE_W;
      const baseH = isPhoneLandscape ? PHONE_LANDSCAPE_BASE_H : ECHO_BASE_H;
      const scale = Math.min(vw / baseW, vh / baseH);

      if (!isFinite(scale) || scale <= 0 || Math.abs(scale - 1) < 0.02) {
        window._echoViewportScale = 1;
        echoViewport.style.transform = 'none';
        echoViewport.style.width = '100vw';
        echoViewport.style.height = '100vh';
        if (echoViewport.style && typeof echoViewport.style.setProperty === 'function') {
          echoViewport.style.setProperty('--viewport-w', `${vw}px`);
          echoViewport.style.setProperty('--viewport-h', `${vh}px`);
        }
      } else {
        window._echoViewportScale = scale;
        const logicalW = Math.ceil(vw / scale);
        const logicalH = Math.ceil(vh / scale);
        echoViewport.style.transform = `scale(${scale})`;
        echoViewport.style.width = `${logicalW}px`;
        echoViewport.style.height = `${logicalH}px`;
        if (echoViewport.style && typeof echoViewport.style.setProperty === 'function') {
          echoViewport.style.setProperty('--viewport-w', `${logicalW}px`);
          echoViewport.style.setProperty('--viewport-h', `${logicalH}px`);
        }
      }
    }

    if (prevMode !== nextMode) {
      notifyListeners({ prevMode, mode: nextMode, vw, vh });
    }
  }

  function scheduleFit() {
    fitTimers.forEach((t) => clearTimeout(t));
    fitTimers = [];
    fit();
    fitTimers.push(setTimeout(fit, 120));
    fitTimers.push(setTimeout(fit, 360));
  }

  function getMode() {
    return currentMode;
  }

  function isMobilePortrait() {
    return currentMode === 'mobile-portrait';
  }

  function onChange(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function handlePwaResumeSync() {
    scheduleFit();
    if (typeof syncSystemBarsColor === 'function') {
      syncSystemBarsColor(true);
      setTimeout(() => syncSystemBarsColor(true), 180);
    }
  }

  // Lifecycle listeners (modern Screen Orientation API + matchMedia + legacy fallbacks)
  window.addEventListener('resize', scheduleFit);
  window.addEventListener('orientationchange', scheduleFit);
  window.addEventListener('pageshow', handlePwaResumeSync);
  window.addEventListener('load', scheduleFit);
  window.addEventListener('focus', handlePwaResumeSync);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      handlePwaResumeSync();
    }
  });

  if (screen && screen.orientation && typeof screen.orientation.addEventListener === 'function') {
    screen.orientation.addEventListener('change', scheduleFit);
  }
  if (typeof window.matchMedia === 'function') {
    const portraitMql = window.matchMedia('(orientation: portrait)');
    if (portraitMql && typeof portraitMql.addEventListener === 'function') {
      portraitMql.addEventListener('change', scheduleFit);
    } else if (portraitMql && typeof portraitMql.addListener === 'function') {
      portraitMql.addListener(scheduleFit);
    }
  }

  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
    window.visualViewport.addEventListener('resize', () => {
      const baseVh = lastStableViewport.h || window.innerHeight || ECHO_BASE_H;
      if (isTextInputFocused() && window.visualViewport.height < baseVh * 0.85) {
        if (document.body && document.body.classList) {
          document.body.classList.add('keyboard-open');
        }
        return;
      }
      scheduleFit();
    });
  }

  document.addEventListener('focusout', (e) => {
    const tag = (e && e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || (e && e.target && e.target.isContentEditable)) {
      setTimeout(() => {
        if (!isTextInputFocused()) {
          if (document.body && document.body.classList) {
            document.body.classList.remove('keyboard-open');
          }
          window.scrollTo(0, 0);
          scheduleFit();
        }
      }, 120);
    }
  });

  // Immediate boot calibration to prevent FOUC
  fit();

  return {
    fit,
    scheduleFit,
    getMode,
    isMobilePortrait,
    onChange
  };
})();

// Backward-compatible global aliases
function fitViewport() {
  Viewport.fit();
}

function scheduleFitViewport() {
  Viewport.scheduleFit();
}
