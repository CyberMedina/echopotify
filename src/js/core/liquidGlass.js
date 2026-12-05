/* ==========================================================================
   CORE: Liquid Glass Optical Refraction Engine (Snell's Law + SVG Filter)
   - Generates physically modeled convex-bezel displacement maps ONCE at boot
     using offscreen <canvas> (< 3 ms total, 0% CPU during scroll/playback).
   - Injects a single hidden <svg> with 3 aspect-matched lens geometries:
       1. #lg-refract-circle  (1:1  — FABs, profile, back, circle buttons)
       2. #lg-refract-pill    (4:1  — Dock, Mini-Player, Toast, Segmented bar)
       3. #lg-refract-card    (16:10 — Modals, flyout cards, login glass card)
   - Automatically enables real SVG backdrop refraction ONLY on capable
     Chromium engines (never breaking blur on Safari/Firefox), and scales down
     gracefully on Amazon Silk / Echo Show / reduced-motion to guarantee 60 FPS.
   ========================================================================== */
'use strict';

const LiquidGlass = (() => {
  const SVG_ID = 'lg-optical-filters';
  const STORAGE_KEY = 'lg_optical_mode'; // 'auto' | 'full' | 'balanced' | 'lite'

  // Optical constants modeled after Apple iOS 26 / macOS Tahoe Liquid Glass
  const IOR = 1.48; // Index of refraction (borosilicate / optical acrylic)
  const INV_IOR = 1 / IOR;

  let activeMode = 'balanced';
  let requestedModeSetting = 'auto';
  let filtersInjected = false;

  /**
   * Detect whether the current engine reliably supports SVG filters inside
   * CSS `backdrop-filter: url(#id)` without dropping the blur fallback.
   * Currently only Chromium/Blink supports `backdrop-filter: url(#...)`.
   */
  function supportsBackdropSvgRefraction() {
    try {
      if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
      if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return false;
      if (!CSS.supports('backdrop-filter', 'blur(2px)')) return false;

      const ua = navigator.userAgent || '';
      const isFirefox = /Firefox|FxiOS/i.test(ua);
      const isChromium = /Chrome|Chromium|CriOS|Edg|OPR|Brave|Silk/i.test(ua) && !/CriOS/i.test(ua);
      // Note: CriOS on iOS uses WebKit under the hood, which ignores backdrop-filter: url(#...)
      const isWebKitOnly = /Safari/i.test(ua) && !isChromium;
      if (isFirefox || isWebKitOnly) return false;

      return isChromium;
    } catch (e) {
      return false;
    }
  }

  /**
   * Detect constrained devices (Echo Show / Amazon Silk, low RAM/CPU, reduced motion)
   * so we never jeopardize the 60 FPS hardware budget defined in DESIGN_SYSTEM.md.
   */
  function isConstrainedDevice() {
    try {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return true;
      }
      const ua = navigator.userAgent || '';
      const isEchoSilk = /Silk\/|AFT[A-Z]|Echo|KFTU|KFTR|KFON|KFMU/i.test(ua);
      const lowCores = typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency > 0 && navigator.hardwareConcurrency <= 2;
      const lowMem = typeof navigator.deviceMemory === 'number' && navigator.deviceMemory > 0 && navigator.deviceMemory <= 2;
      return isEchoSilk || lowCores || lowMem;
    } catch (e) {
      return false;
    }
  }

  /**
   * Signed Distance Function (SDF) for a rounded rectangle centered at origin.
   * Returns <= 0 inside the shape, > 0 outside.
   */
  function sdRoundedBox(px, py, bx, by, r) {
    const qx = Math.abs(px) - bx + r;
    const qy = Math.abs(py) - by + r;
    const mx = Math.max(qx, 0);
    const my = Math.max(qy, 0);
    return Math.hypot(mx, my) + Math.min(Math.max(qx, qy), 0) - r;
  }

  /**
   * Generates a physically accurate Snell's-law convex-bezel displacement map
   * encoded into an sRGB PNG data URL:
   *   - R channel = horizontal displacement (128 = 0)
   *   - G channel = vertical displacement   (128 = 0)
   *   - Interior beyond `bezelPx` is strictly neutral (128, 128) for razor-sharp UI.
   */
  function createSnellDisplacementDataUrl(width, height, radiusPx, bezelPx) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: false });
    if (!ctx) return '';

    const img = ctx.createImageData(width, height);
    const data = img.data;

    const halfW = width * 0.5;
    const halfH = height * 0.5;
    const r = Math.min(radiusPx, halfW, halfH);
    const bezel = Math.max(2, Math.min(bezelPx, Math.min(halfW, halfH)));

    // Precompute maximum theoretical Snell offset to normalize vectors cleanly into [-1, 1]
    const thickness = bezel * 1.15;
    let maxMag = 0.0001;
    const dxBuf = new Float32Array(width * height);
    const dyBuf = new Float32Array(width * height);

    for (let y = 0; y < height; y++) {
      const py = (y + 0.5) - halfH;
      for (let x = 0; x < width; x++) {
        const px = (x + 0.5) - halfW;
        const d = sdRoundedBox(px, py, halfW, halfH, r);
        const idx = y * width + x;

        // Outside shape or inside flat crystal-clear center -> zero displacement
        if (d >= 0 || -d >= bezel) {
          dxBuf[idx] = 0;
          dyBuf[idx] = 0;
          continue;
        }

        // Normalized distance inward from outer edge: t in [0 (rim), 1 (flat core)]
        const t = Math.min(1, Math.max(0, -d / bezel));

        // Smooth convex lens surface profile (squircle-like quarter dome):
        // h(t) = (1 - (1 - t)^4)^(1/4) gives softer center transition than raw circle
        const oneMinusT = 1 - t;
        const pow3 = oneMinusT * oneMinusT * oneMinusT;
        const pow4 = pow3 * oneMinusT;
        const h = Math.pow(Math.max(0.0001, 1 - pow4), 0.25);

        // Derivative dh/dt of convex profile -> surface slope
        const dhdt = pow3 / Math.max(0.002, Math.pow(h, 3));
        // Clamp steep grazing slope near t -> 0 to avoid edge aliasing artifacts
        const slope = Math.min(4.2, dhdt);

        // Compute outward unit normal of the SDF via central finite differences
        const eps = 0.75;
        const gx = sdRoundedBox(px + eps, py, halfW, halfH, r) - sdRoundedBox(px - eps, py, halfW, halfH, r);
        const gy = sdRoundedBox(px, py + eps, halfW, halfH, r) - sdRoundedBox(px, py - eps, halfW, halfH, r);
        const gLen = Math.hypot(gx, gy) || 1;
        const nx = gx / gLen;
        const ny = gy / gLen;

        // Snell's Law for incident ray perpendicular to screen (0, 0, -1):
        // sin(theta_i) = slope / sqrt(1 + slope^2)
        const sinI = slope / Math.sqrt(1 + slope * slope);
        const sinT = Math.min(0.99, sinI * INV_IOR);
        const cosI = Math.sqrt(Math.max(0.0001, 1 - sinI * sinI));
        const cosT = Math.sqrt(Math.max(0.0001, 1 - sinT * sinT));

        // Deviation angle tan(theta_i - theta_t) * optical depth (height + base thickness)
        const sinDiff = sinI * cosT - cosI * sinT;
        const cosDiff = Math.max(0.05, cosI * cosT + sinI * sinT);
        const tanDiff = sinDiff / cosDiff;

        // Smooth fade right at t=0 (1px anti-alias guard) so edges never sample outside bounds
        const edgeFade = Math.min(1, t * 8);
        const mag = tanDiff * (h * bezel * 0.55 + thickness * 0.35) * edgeFade;

        // Negative along outward normal pulls background inward (authentic convex lens magnification)
        const dx = -nx * mag;
        const dy = -ny * mag;

        dxBuf[idx] = dx;
        dyBuf[idx] = dy;
        const absMax = Math.max(Math.abs(dx), Math.abs(dy));
        if (absMax > maxMag) maxMag = absMax;
      }
    }

    const invMax = 1 / maxMag;
    for (let i = 0; i < width * height; i++) {
      const o = i * 4;
      const rByte = Math.round(128 + Math.max(-1, Math.min(1, dxBuf[i] * invMax)) * 127);
      const gByte = Math.round(128 + Math.max(-1, Math.min(1, dyBuf[i] * invMax)) * 127);
      data[o] = rByte;
      data[o + 1] = gByte;
      data[o + 2] = 128;
      data[o + 3] = 255;
    }

    ctx.putImageData(img, 0, 0);
    return canvas.toDataURL('image/png');
  }

  function buildFilterMarkup(id, dataUrl, scale) {
    return (
      `<filter id="${id}" x="0%" y="0%" width="100%" height="100%" color-interpolation-filters="sRGB">` +
        `<feImage href="${dataUrl}" x="0%" y="0%" width="100%" height="100%" preserveAspectRatio="none" result="lgMap" />` +
        `<feDisplacementMap in="SourceGraphic" in2="lgMap" scale="${scale}" xChannelSelector="R" yChannelSelector="G" />` +
      `</filter>`
    );
  }

  function injectSvgFilters() {
    if (filtersInjected || typeof document === 'undefined' || !document.body) return;
    const existing = document.getElementById(SVG_ID);
    if (existing) {
      filtersInjected = true;
      return;
    }

    try {
      // 3 compact, aspect-matched optical lens maps (~4–6 KB total in memory)
      const circleUrl = createSnellDisplacementDataUrl(96, 96, 48, 22);
      const pillUrl = createSnellDisplacementDataUrl(224, 56, 28, 16);
      const cardUrl = createSnellDisplacementDataUrl(192, 120, 22, 18);

      if (!circleUrl || !pillUrl || !cardUrl) return;

      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('id', SVG_ID);
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      // Never use display:none — Blink may skip decoding <feImage> inside display:none SVGs
      svg.style.cssText = 'position:fixed;width:0;height:0;pointer-events:none;overflow:hidden;opacity:0;';
      svg.innerHTML =
        '<defs>' +
          buildFilterMarkup('lg-refract-circle', circleUrl, 16) +
          buildFilterMarkup('lg-refract-pill', pillUrl, 18) +
          buildFilterMarkup('lg-refract-card', cardUrl, 14) +
        '</defs>';

      document.body.appendChild(svg);
      filtersInjected = true;
    } catch (err) {
      console.warn('[LiquidGlass] SVG filter injection failed, using CSS fallback:', err);
    }
  }

  function resolveMode(requestedMode) {
    if (requestedMode === 'full' || requestedMode === 'balanced' || requestedMode === 'lite') {
      return requestedMode;
    }
    const canRefract = supportsBackdropSvgRefraction();
    const constrained = isConstrainedDevice();

    if (constrained) {
      // Echo Show / Amazon Silk / low-RAM: keep pure CSS specular + lightweight blur for locked 60 FPS
      return 'lite';
    }
    if (canRefract) {
      // Modern Desktop & Mobile Chromium: full Snell SVG refraction + CSS specular
      return 'full';
    }
    // Safari / iOS WebKit / Firefox: crisp pure-CSS specular + native frosted backdrop-filter
    return 'balanced';
  }

  function applyMode(mode) {
    if (typeof document === 'undefined' || !document.body) return;
    activeMode = mode;

    const enableSvg = mode === 'full' && supportsBackdropSvgRefraction();
    if (enableSvg) {
      injectSvgFilters();
    }

    document.body.classList.toggle('lg-refraction-on', enableSvg && filtersInjected);
    document.body.classList.toggle('lg-perf-lite', mode === 'lite');
    document.documentElement.setAttribute('data-lg-mode', enableSvg && filtersInjected ? 'full' : mode);
  }

  function setMode(nextMode) {
    const valid = nextMode === 'auto' || nextMode === 'full' || nextMode === 'balanced' || nextMode === 'lite';
    const target = valid ? nextMode : 'auto';
    requestedModeSetting = target;
    try {
      if (target === 'auto') localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, target);
    } catch (e) {}
    applyMode(resolveMode(target));
    return activeMode;
  }

  function isAutoMode() {
    return requestedModeSetting === 'auto';
  }

  /**
   * Called automatically by PerfProfiler if Chromium software-rasterizes SVG
   * backdrop displacement (e.g. scaled viewport + high DPI dropping < 35 FPS).
   * Keeps full Liquid Glass blur + specular bevels at locked 60 FPS.
   */
  function autoDowngradeFromRefraction(measuredFps) {
    if (requestedModeSetting !== 'auto' || activeMode !== 'full') return;
    applyMode('balanced');
    if (typeof uiLog === 'function') {
      uiLog('PERF', `Auto-optimización: SVG refraction bajó a ${measuredFps} FPS -> cambiando a modo 'balanced' (GPU fast-path 60 FPS)`);
    }
  }

  function getMode() {
    return activeMode;
  }

  function init() {
    let saved = 'auto';
    try {
      saved = localStorage.getItem(STORAGE_KEY) || 'auto';
    } catch (e) {}
    requestedModeSetting = saved;
    applyMode(resolveMode(saved));
  }

  // Initialize non-blockingly on next animation frame so first paint is 0ms
  function scheduleInit() {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(init);
    } else {
      init();
    }
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', scheduleInit, { once: true });
    } else {
      scheduleInit();
    }
  }

  return {
    init,
    getMode,
    setMode,
    isAutoMode,
    autoDowngradeFromRefraction,
    isRefractionSupported: supportsBackdropSvgRefraction
  };
})();

if (typeof window !== 'undefined') {
  window.LiquidGlass = LiquidGlass;
}
