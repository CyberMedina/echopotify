/* ==========================================================================
   CORE: Liquid Glass Optical Refraction Engine + iOS 26 Interactive Droplet
   - Generates physically modeled Snell's-law convex-bezel displacement maps
     ONCE at boot using offscreen <canvas> (< 4 ms total, 0% CPU during scroll).
   - Injects a single hidden <svg> with 4 optical lens geometries:
       1. #lg-refract-circle  (1:1  — FABs, profile, back, circle buttons)
       2. #lg-refract-pill    (4:1  — Dock, Mini-Player, Toast, Segmented bar)
       3. #lg-refract-card    (16:10 — Modals, flyout cards, login glass card)
       4. #lg-refract-droplet (2.5:1 — Magnifying loupe + RGB chromatic prism
                                       activated ONLY during Dock touch/drag)
   - Supports iOS 26-style user calibration in Settings:
       * Style presets: 'clear' (Transparente) | 'balanced' (Equilibrado) | 'tinted' (Tintado)
       * Optical intensity slider (0–100) updating SVG scale & CSS tokens live
   - Automatically enables real SVG backdrop refraction ONLY on capable
     Chromium engines (never breaking blur on Safari/Firefox), and scales down
     gracefully on Amazon Silk / Echo Show / reduced-motion to guarantee 60 FPS.
   ========================================================================== */
'use strict';

const LiquidGlass = (() => {
  const SVG_ID = 'lg-optical-filters';
  const STORAGE_KEY_MODE = 'lg_optical_mode';         // 'auto' | 'full' | 'balanced' | 'lite' (perf tier)
  const STORAGE_KEY_STYLE = 'lg_style_preset';        // 'clear' | 'balanced' | 'tinted' (iOS 26 look)
  const STORAGE_KEY_INTENSITY = 'lg_refract_intensity'; // legacy fallback
  const STORAGE_KEY_PRESET_MAP = 'lg_preset_intensities_v1'; // per-preset saved intensity

  // Optical constants modeled after Apple iOS 26 / macOS Tahoe Liquid Glass
  const IOR = 1.50; // Borosilicate / optical crystal index of refraction
  const INV_IOR = 1 / IOR;

  // Each preset defines its own optical envelope [at 0% intensity -> at 100% intensity]
  const STYLE_PRESETS = {
    clear: {
      defaultIntensity: 88,
      lightAlpha: [0.46, 0.14], // top tint alpha: 0% -> 100%
      lightMid:   [0.28, 0.04],
      darkAlpha:  [0.36, 0.11],
      darkMid:    [0.24, 0.05],
      blurFallback: [14, 7],
      blurRefract:  [7.0, 1.0],
      pillScale:    [0, 44],
      circleScale:  [0, 36],
      dropScale:    [10, 32],
      rimOpacity:   [0.55, 1.0],
      rimWidth:     [1.1, 1.65]
    },
    balanced: {
      defaultIntensity: 62,
      lightAlpha: [0.64, 0.24],
      lightMid:   [0.44, 0.10],
      darkAlpha:  [0.56, 0.22],
      darkMid:    [0.42, 0.12],
      blurFallback: [20, 10],
      blurRefract:  [10.0, 1.8],
      pillScale:    [0, 36],
      circleScale:  [0, 30],
      dropScale:    [10, 26],
      rimOpacity:   [0.45, 0.96],
      rimWidth:     [1.0, 1.5]
    },
    tinted: {
      defaultIntensity: 24,
      lightAlpha: [0.88, 0.54],
      lightMid:   [0.74, 0.36],
      darkAlpha:  [0.86, 0.50],
      darkMid:    [0.76, 0.38],
      blurFallback: [24, 14],
      blurRefract:  [18.0, 4.5],
      pillScale:    [0, 24],
      circleScale:  [0, 20],
      dropScale:    [8, 20],
      rimOpacity:   [0.32, 0.85],
      rimWidth:     [0.9, 1.3]
    }
  };

  let activeMode = 'balanced';
  let requestedModeSetting = 'auto';
  let activeStyle = 'balanced';
  let activeIntensity = 62;
  let presetIntensities = {
    clear: STYLE_PRESETS.clear.defaultIntensity,
    balanced: STYLE_PRESETS.balanced.defaultIntensity,
    tinted: STYLE_PRESETS.tinted.defaultIntensity
  };
  let filtersInjected = false;

  // Cached SVG displacement nodes for instant 0ms live slider calibration
  let svgDispNodes = null;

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
      // CriOS on iOS uses WebKit under the hood, which ignores backdrop-filter: url(#...)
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
      if (typeof isLowHwTier !== 'undefined' && isLowHwTier) {
        return true;
      }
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
   *   - Optional `domeMagnify` adds gentle convex center lensing for the
   *     interactive Dock droplet loupe so icons softly bulge & bend under it.
   */
  function createSnellDisplacementDataUrl(width, height, radiusPx, bezelPx, opts = {}) {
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
    const domeMagnify = typeof opts.domeMagnify === 'number' ? opts.domeMagnify : 0;

    const thickness = bezel * 1.22;
    let maxMag = 0.0001;
    const dxBuf = new Float32Array(width * height);
    const dyBuf = new Float32Array(width * height);

    for (let y = 0; y < height; y++) {
      const py = (y + 0.5) - halfH;
      for (let x = 0; x < width; x++) {
        const px = (x + 0.5) - halfW;
        const d = sdRoundedBox(px, py, halfW, halfH, r);
        const idx = y * width + x;

        if (d >= 0) {
          dxBuf[idx] = 0;
          dyBuf[idx] = 0;
          continue;
        }

        let dx = 0;
        let dy = 0;

        // Convex bezel refraction along perimeter
        if (-d < bezel) {
          // Normalized distance inward from outer edge: t in [0 (rim), 1 (flat core)]
          const t = Math.min(1, Math.max(0, -d / bezel));

          // Smooth squircle convex dome profile: h(t) = (1 - (1 - t)^4)^(1/4)
          const oneMinusT = 1 - t;
          const pow3 = oneMinusT * oneMinusT * oneMinusT;
          const pow4 = pow3 * oneMinusT;
          const h = Math.pow(Math.max(0.0001, 1 - pow4), 0.25);

          // Surface slope dh/dt clamped near rim to avoid grazing aliasing
          const dhdt = pow3 / Math.max(0.002, Math.pow(h, 3));
          const slope = Math.min(4.8, dhdt);

          // Outward unit normal of the SDF via central finite differences
          const eps = 0.75;
          const gx = sdRoundedBox(px + eps, py, halfW, halfH, r) - sdRoundedBox(px - eps, py, halfW, halfH, r);
          const gy = sdRoundedBox(px, py + eps, halfW, halfH, r) - sdRoundedBox(px, py - eps, halfW, halfH, r);
          const gLen = Math.hypot(gx, gy) || 1;
          const nx = gx / gLen;
          const ny = gy / gLen;

          // Snell's Law for perpendicular incident ray (0, 0, -1)
          const sinI = slope / Math.sqrt(1 + slope * slope);
          const sinT = Math.min(0.99, sinI * INV_IOR);
          const cosI = Math.sqrt(Math.max(0.0001, 1 - sinI * sinI));
          const cosT = Math.sqrt(Math.max(0.0001, 1 - sinT * sinT));

          const sinDiff = sinI * cosT - cosI * sinT;
          const cosDiff = Math.max(0.05, cosI * cosT + sinI * sinT);
          const tanDiff = sinDiff / cosDiff;

          // 1px anti-alias guard right at t=0
          const edgeFade = Math.min(1, t * 7);
          const mag = tanDiff * (h * bezel * 0.62 + thickness * 0.38) * edgeFade;

          // Negative along outward normal bends background inward (convex lens)
          dx = -nx * mag;
          dy = -ny * mag;
        }

        // Isotropic convex magnifying dome across interior (1:1 aspect-preserving optical loupe)
        if (domeMagnify > 0) {
          const edgeGuard = Math.min(1, (-d) / 3.5);
          const domeGain = (bezel * domeMagnify) / halfW;
          dx += -px * domeGain * edgeGuard;
          dy += -py * domeGain * edgeGuard;
        }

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

  function buildFilterMarkup(id, dataUrl, scale, dispId) {
    return (
      `<filter id="${id}" x="0%" y="0%" width="100%" height="100%" color-interpolation-filters="sRGB">` +
        `<feImage href="${dataUrl}" x="0%" y="0%" width="100%" height="100%" preserveAspectRatio="none" result="lgMap" />` +
        `<feDisplacementMap id="${dispId}" in="SourceGraphic" in2="lgMap" scale="${scale}" xChannelSelector="R" yChannelSelector="G" />` +
      `</filter>`
    );
  }

  function injectSvgFilters() {
    if (filtersInjected || typeof document === 'undefined' || !document.body) return;
    const existing = document.getElementById(SVG_ID);
    if (existing) {
      filtersInjected = true;
      cacheSvgDispNodes();
      return;
    }

    try {
      // 4 compact, aspect-matched optical lens maps (~7–9 KB total in memory)
      const circleUrl = createSnellDisplacementDataUrl(96, 96, 48, 26);
      const pillUrl = createSnellDisplacementDataUrl(224, 56, 28, 20);
      const cardUrl = createSnellDisplacementDataUrl(192, 120, 22, 18);
      // iOS 26 magnifying crystal loupe: Snell convex meniscus bezel + 1:1 isotropic dome lens
      const dropletUrl = createSnellDisplacementDataUrl(160, 76, 38, 22, { domeMagnify: 0.28 });

      if (!circleUrl || !pillUrl || !cardUrl || !dropletUrl) return;

      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('id', SVG_ID);
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      // Never use display:none — Blink may skip decoding <feImage> inside display:none SVGs
      svg.style.cssText = 'position:fixed;width:0;height:0;pointer-events:none;overflow:hidden;opacity:0;';
      svg.innerHTML =
        '<defs>' +
          buildFilterMarkup('lg-refract-circle', circleUrl, 24, 'lgDispCircle') +
          buildFilterMarkup('lg-refract-pill', pillUrl, 28, 'lgDispPill') +
          buildFilterMarkup('lg-refract-card', cardUrl, 16, 'lgDispCard') +
          buildFilterMarkup('lg-refract-droplet', dropletUrl, 16, 'lgDispDroplet') +
        '</defs>';

      document.body.appendChild(svg);
      filtersInjected = true;
      cacheSvgDispNodes();
    } catch (err) {
      console.warn('[LiquidGlass] SVG filter injection failed, using CSS fallback:', err);
    }
  }

  function cacheSvgDispNodes() {
    svgDispNodes = {
      circle: document.getElementById('lgDispCircle'),
      pill: document.getElementById('lgDispPill'),
      card: document.getElementById('lgDispCard'),
      droplet: document.getElementById('lgDispDroplet')
    };
  }

  function clampIntensity(val) {
    const n = parseInt(val, 10);
    if (!Number.isFinite(n)) return 62;
    return Math.max(0, Math.min(100, n));
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function savePresetIntensities() {
    try {
      localStorage.setItem(STORAGE_KEY_PRESET_MAP, JSON.stringify(presetIntensities));
      localStorage.setItem(STORAGE_KEY_INTENSITY, String(activeIntensity));
    } catch (e) {}
  }

  /**
   * Applies live iOS 26 style preset ('clear' | 'balanced' | 'tinted')
   * and fine-tuned refraction intensity (0–100) to ALL optical parameters
   * (glass tint opacity, blur clarity, refraction scale, saturation & Fresnel rim).
   */
  function applyOpticalTuning() {
    if (typeof document === 'undefined' || !document.body) return;

    const style = STYLE_PRESETS[activeStyle] ? activeStyle : 'balanced';
    const preset = STYLE_PRESETS[style];
    const intensity = clampIntensity(activeIntensity);
    const k = intensity / 100;

    if (!document.body.classList.contains(`lg-style-${style}`)) {
      document.body.classList.remove('lg-style-clear', 'lg-style-balanced', 'lg-style-tinted');
      document.body.classList.add(`lg-style-${style}`);
    }
    document.body.classList.toggle('lg-refract-zero', intensity <= 0);
    document.documentElement.setAttribute('data-lg-style', style);
    document.documentElement.setAttribute('data-lg-intensity', String(intensity));

    const lTop = lerp(preset.lightAlpha[0], preset.lightAlpha[1], k);
    const lMid = lerp(preset.lightMid[0], preset.lightMid[1], k);
    const lBot = Math.min(0.92, (lTop + lMid) * 0.56);

    const dTop = lerp(preset.darkAlpha[0], preset.darkAlpha[1], k);
    const dMid = lerp(preset.darkMid[0], preset.darkMid[1], k);
    const dBot = Math.min(0.90, (dTop + dMid) * 0.56);

    const blurFallbackPx = lerp(preset.blurFallback[0], preset.blurFallback[1], k);
    const refractBlurPx = lerp(preset.blurRefract[0], preset.blurRefract[1], k);
    const refractSatPct = Math.round(160 + k * (style === 'clear' ? 62 : 46));
    const refractBright = 1.0 + k * (style === 'clear' ? 0.08 : style === 'balanced' ? 0.05 : 0.02);
    const rimOpacity = lerp(preset.rimOpacity[0], preset.rimOpacity[1], k);
    const rimWidthPx = lerp(preset.rimWidth[0], preset.rimWidth[1], k);

    const rootStyle = document.documentElement.style;
    rootStyle.setProperty(
      '--lg-tint-light-dyn',
      `linear-gradient(165deg, rgba(255, 255, 255, ${lTop.toFixed(3)}) 0%, rgba(250, 248, 245, ${lMid.toFixed(3)}) 52%, rgba(255, 255, 255, ${lBot.toFixed(3)}) 100%)`
    );
    rootStyle.setProperty(
      '--lg-tint-dark-dyn',
      style === 'clear'
        ? `linear-gradient(165deg, rgba(255, 255, 255, ${(dTop * 0.72).toFixed(3)}) 0%, rgba(16, 19, 26, ${dMid.toFixed(3)}) 52%, rgba(255, 255, 255, ${(dBot * 0.52).toFixed(3)}) 100%)`
        : `linear-gradient(165deg, rgba(40, 44, 54, ${dTop.toFixed(3)}) 0%, rgba(18, 21, 28, ${dMid.toFixed(3)}) 52%, rgba(30, 34, 44, ${dBot.toFixed(3)}) 100%)`
    );
    rootStyle.setProperty('--lg-blur', `${blurFallbackPx.toFixed(1)}px`);
    rootStyle.setProperty('--lg-blur-refract', `${refractBlurPx.toFixed(1)}px`);
    rootStyle.setProperty('--lg-refract-sat', `${refractSatPct}%`);
    rootStyle.setProperty('--lg-refract-bright', refractBright.toFixed(3));
    rootStyle.setProperty('--lg-rim-opacity', rimOpacity.toFixed(2));
    rootStyle.setProperty('--lg-rim-width', `${rimWidthPx.toFixed(2)}px`);

    // Update GPU SVG displacement scales instantaneously (0 canvas rebuilds!)
    if (filtersInjected) {
      if (!svgDispNodes || !svgDispNodes.pill) cacheSvgDispNodes();
      if (svgDispNodes) {
        const pillScale = k <= 0 ? 0 : Math.round(lerp(preset.pillScale[0], preset.pillScale[1], k));
        const circleScale = k <= 0 ? 0 : Math.round(lerp(preset.circleScale[0], preset.circleScale[1], k));
        const cardScale = k <= 0 ? 0 : Math.round(4 + k * 20);
        const dropScale = k <= 0 ? 0 : Math.round(lerp(preset.dropScale[0], preset.dropScale[1], k));

        if (svgDispNodes.pill) svgDispNodes.pill.setAttribute('scale', String(pillScale));
        if (svgDispNodes.circle) svgDispNodes.circle.setAttribute('scale', String(circleScale));
        if (svgDispNodes.card) svgDispNodes.card.setAttribute('scale', String(cardScale));
        if (svgDispNodes.droplet) svgDispNodes.droplet.setAttribute('scale', String(dropScale));
      }
    }
  }

  function resolveMode(requestedMode) {
    if (requestedMode === 'full' || requestedMode === 'balanced' || requestedMode === 'lite') {
      return requestedMode;
    }
    const canRefract = supportsBackdropSvgRefraction();
    const constrained = isConstrainedDevice();

    if (constrained) {
      return 'lite';
    }
    if (canRefract) {
      return 'full';
    }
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

    applyOpticalTuning();
  }

  function setMode(nextMode) {
    const valid = nextMode === 'auto' || nextMode === 'full' || nextMode === 'balanced' || nextMode === 'lite';
    const target = valid ? nextMode : 'auto';
    requestedModeSetting = target;
    try {
      if (target === 'auto') localStorage.removeItem(STORAGE_KEY_MODE);
      else localStorage.setItem(STORAGE_KEY_MODE, target);
    } catch (e) {}
    applyMode(resolveMode(target));
    return activeMode;
  }

  function setStyle(nextStyle, opts = {}) {
    const target = STYLE_PRESETS[nextStyle] ? nextStyle : 'balanced';
    activeStyle = target;
    if (opts.resetToDefault) {
      activeIntensity = STYLE_PRESETS[target].defaultIntensity;
      presetIntensities[target] = activeIntensity;
      savePresetIntensities();
    } else {
      // Restore the user's saved intensity for this specific preset
      activeIntensity = clampIntensity(
        typeof presetIntensities[target] === 'number'
          ? presetIntensities[target]
          : STYLE_PRESETS[target].defaultIntensity
      );
    }
    try { localStorage.setItem(STORAGE_KEY_STYLE, target); } catch (e) {}

    // If user explicitly chooses Transparente on a capable non-lite engine, ensure SVG filters are ready
    if (target === 'clear' && requestedModeSetting === 'auto' && supportsBackdropSvgRefraction() && !isConstrainedDevice()) {
      applyMode('full');
    } else {
      applyOpticalTuning();
    }
    return { style: activeStyle, intensity: activeIntensity };
  }

  function setIntensity(nextVal, opts = {}) {
    activeIntensity = clampIntensity(nextVal);
    presetIntensities[activeStyle] = activeIntensity;
    if (opts.persist !== false) {
      savePresetIntensities();
    }
    applyOpticalTuning();
    return activeIntensity;
  }

  function getStyle() { return activeStyle; }
  function getIntensity() { return activeIntensity; }
  function isAutoMode() { return requestedModeSetting === 'auto'; }

  /**
   * Called automatically by PerfProfiler if Chromium software-rasterizes SVG
   * backdrop displacement (e.g. scaled viewport + high DPI dropping < 35 FPS).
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

  /* ==========================================================================
     iOS 26 INTERACTIVE MOVING LIQUID DROPLET (#bottomDock)
     - Dual-layer zero-flicker optical handoff:
         1. .dock-liquid-base (z-index: 1, behind tabs) — zero-cost CSS resting pill.
         2. .dock-liquid-droplet (z-index: 6, OVER tabs) — crystal-clear Snell
            magnifying lens active ONLY while pressing, dragging, or gliding.
            At rest: visibility:hidden, backdrop-filter:none, 0 active rAF, 0 GPU cost.
     - Zero layout thrashing: all tab metrics & dock bounds cached once at
       pointerdown / ResizeObserver; rAF loop mutates ONLY GPU compositor transforms.
     - 3 coupled scalar springs: position X, lift swell (0->1), volume-conserving
       jelly stretch/squish, plus flick velocity projection & dock edge rubber-band.
     ========================================================================== */
  const DockDroplet = (() => {
    let dockEl = null;
    let baseEl = null;
    let dropletEl = null;
    let tabs = [];
    let initialized = false;

    // Cached layout geometry (zero DOM reads during pointermove or rAF)
    let tabMetrics = [];
    let baseW = 0;
    let baseH = 0;
    let baseY = 0;
    let boundsMinX = 0;
    let boundsMaxX = 0;
    let cachedDockLeft = 0;
    let cachedDockScaleX = 1;

    // Coupled spring state
    let curX = 0;
    let curW = 0;
    let targetX = 0;
    let targetW = 0;
    let velX = 0;

    let curLift = 0;
    let targetLift = 0;
    let velLift = 0;

    let curStretch = 0;
    let velStretch = 0;

    let dockRubberX = 0;
    let targetDockRubberX = 0;
    let velDockRubberX = 0;
    let dockRubberApplied = false;

    let curSheenX = 0;
    let overscrollMag = 0;
    let arrivalSquishDone = false;

    // Pointer interaction state
    let isPointerDown = false;
    let isDragging = false;
    let isTapGliding = false;
    let isLoupeVisible = false;
    let isBaseHidden = false;
    let activePointerId = null;
    let pointerStartClientX = 0;
    let hoveredNav = '';
    let pressedTabNav = '';
    let suppressNextClickUntil = 0;
    let windowListenersAttached = false;

    let rafId = null;
    let lastFrameTime = 0;
    let holdTimer = null;
    let tapGraceTimer = null;

    function prefersReducedMotion() {
      try {
        return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      } catch (_) {
        return false;
      }
    }

    function getActiveTab() {
      for (let i = 0; i < tabs.length; i++) {
        if (tabs[i].classList.contains('active')) return tabs[i];
      }
      return tabs[0] || null;
    }

    function cacheLayoutMetrics() {
      if (!dockEl || !tabs.length) return false;
      const dockInnerH = dockEl.clientHeight || 0;
      const next = [];
      for (let i = 0; i < tabs.length; i++) {
        const el = tabs[i];
        const w = el.offsetWidth;
        const h = el.offsetHeight;
        if (w <= 0 || h <= 0) return false;
        const x = el.offsetLeft;
        const y = Math.max(0, (dockInnerH - h) * 0.5);
        next.push({
          el,
          iconEl: el.querySelector('svg'),
          labelEl: el.querySelector('span'),
          x,
          y,
          w,
          h,
          cx: x + w * 0.5,
          nav: el.getAttribute('data-nav') || '',
          lastIconTf: '',
          lastLabelTf: ''
        });
      }

      tabMetrics = next;
      boundsMinX = next[0].x;
      boundsMaxX = next[next.length - 1].x;

      const refW = next[0].w;
      const refH = next[0].h;
      const refY = next[0].y;
      if (Math.abs(refW - baseW) > 0.25 || Math.abs(refH - baseH) > 0.25 || Math.abs(refY - baseY) > 0.25) {
        baseW = refW;
        baseH = refH;
        baseY = refY;
        const wPx = `${baseW.toFixed(1)}px`;
        const hPx = `${baseH.toFixed(1)}px`;
        if (baseEl) {
          baseEl.style.width = wPx;
          baseEl.style.height = hPx;
        }
        if (dropletEl) {
          dropletEl.style.width = wPx;
          dropletEl.style.height = hPx;
        }
      }

      const wasRubber = dockRubberApplied;
      if (wasRubber) clearDockRubberBand();
      const rect = dockEl.getBoundingClientRect();
      if (rect && rect.width > 0) {
        cachedDockLeft = rect.left;
        cachedDockScaleX = dockEl.offsetWidth / rect.width;
      }
      if (wasRubber) applyDockRubberBand(dockRubberX);
      return true;
    }

    function getMetricByNav(nav) {
      if (!tabMetrics.length) return null;
      if (nav) {
        for (let i = 0; i < tabMetrics.length; i++) {
          if (tabMetrics[i].nav === nav) return tabMetrics[i];
        }
      }
      const active = getActiveTab();
      const activeNav = active ? active.getAttribute('data-nav') : '';
      for (let i = 0; i < tabMetrics.length; i++) {
        if (tabMetrics[i].nav === activeNav) return tabMetrics[i];
      }
      return tabMetrics[0];
    }

    function findClosestMetricByCenter(centerX) {
      if (!tabMetrics.length) return null;
      let best = tabMetrics[0];
      let bestDist = Math.abs(centerX - best.cx);
      for (let i = 1; i < tabMetrics.length; i++) {
        const d = Math.abs(centerX - tabMetrics[i].cx);
        if (d < bestDist) {
          bestDist = d;
          best = tabMetrics[i];
        }
      }
      return best;
    }

    function placeBaseAt(x, w) {
      if (!baseEl || baseW <= 0) return;
      const sx = w > 0 ? (w / baseW) : 1;
      baseEl.style.transform = Math.abs(sx - 1) > 0.004
        ? `translate3d(${x.toFixed(2)}px, ${baseY.toFixed(2)}px, 0) scaleX(${sx.toFixed(4)})`
        : `translate3d(${x.toFixed(2)}px, ${baseY.toFixed(2)}px, 0)`;
      baseEl.style.opacity = '';
    }

    function applyUnifiedMorph(sx, sy, loupeOpacity, baseOpacity) {
      if (baseW <= 0) return;
      const widthRatio = curW > 0 ? (curW / baseW) : 1;
      const finalSx = sx * widthRatio;
      const tf = `translate3d(${curX.toFixed(2)}px, ${baseY.toFixed(2)}px, 0) scale(${finalSx.toFixed(4)}, ${sy.toFixed(4)})`;

      if (baseEl) {
        if (baseOpacity > 0.005) {
          baseEl.style.transform = tf;
          baseEl.style.opacity = baseOpacity.toFixed(3);
        } else if (baseEl.style.opacity !== '0') {
          baseEl.style.opacity = '0';
        }
      }

      if (dropletEl) {
        if (loupeOpacity > 0.005) {
          setLoupeVisible(true);
          dropletEl.style.transform = tf;
          dropletEl.style.opacity = loupeOpacity.toFixed(3);
        } else {
          setLoupeVisible(false);
        }
      }
    }

    function setLoupeVisible(visible) {
      if (!dropletEl || isLoupeVisible === visible) return;
      isLoupeVisible = visible;
      if (visible) {
        dropletEl.classList.add('is-liquid-active');
      } else {
        dropletEl.classList.remove('is-liquid-active', 'is-dragging');
        dropletEl.style.opacity = '';
        dropletEl.style.removeProperty('--lg-sheen-x');
      }
    }

    function setDockActive(active) {
      if (!dockEl || isBaseHidden === active) return;
      isBaseHidden = active;
      dockEl.classList.toggle('is-droplet-active', active);
    }

    function clearHoveredTabClasses() {
      for (let i = 0; i < tabs.length; i++) {
        tabs[i].classList.remove('is-droplet-hover');
      }
    }

    function clearProximityIconTransforms() {
      for (let i = 0; i < tabMetrics.length; i++) {
        const m = tabMetrics[i];
        if (m.iconEl && m.lastIconTf) {
          m.iconEl.style.transform = '';
          m.lastIconTf = '';
        }
        if (m.labelEl && m.lastLabelTf) {
          m.labelEl.style.transform = '';
          m.lastLabelTf = '';
        }
      }
    }

    /**
     * Real convex-lens optical refraction parallax & isotropic magnification
     * applied directly to tab icons & labels via pure GPU compositor transforms.
     * - Eliminates Chromium nested-SVG double-vision/coordinate bugs completely.
     * - Pulls approaching/departing icons gently inward across the curved meniscus
     *   (dx = -u * (1 - u^2) * bendPx) and magnifies sharply at center (u = 0).
     */
    function updateProximityIconLensing() {
      if (!tabMetrics.length || curLift <= 0.01) {
        clearProximityIconTransforms();
        return;
      }
      const centerX = curX + curW * 0.5;
      const lensRadius = Math.max(40, curW * 0.76);
      const lift = Math.min(1.08, curLift);

      for (let i = 0; i < tabMetrics.length; i++) {
        const m = tabMetrics[i];
        const rel = (m.cx - centerX) / lensRadius; // [-1, 1] inside lens influence
        const absRel = Math.abs(rel);
        if (absRel >= 1) {
          if (m.iconEl && m.lastIconTf) {
            m.iconEl.style.transform = '';
            m.lastIconTf = '';
          }
          if (m.labelEl && m.lastLabelTf) {
            m.labelEl.style.transform = '';
            m.lastLabelTf = '';
          }
          continue;
        }

        const oneMinusU2 = 1 - absRel * absRel;
        const dome = oneMinusU2 * oneMinusU2 * lift; // smooth bell: 1 at center, 0 at rim
        // Optical refraction pull toward lens center as icon crosses the curved meniscus
        const bendX = -rel * oneMinusU2 * 5.2 * lift;

        if (m.iconEl) {
          const sc = 1 + dome * 0.145;
          const ty = -dome * 1.4;
          const tf = `translate3d(${bendX.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${sc.toFixed(3)})`;
          if (tf !== m.lastIconTf) {
            m.iconEl.style.transform = tf;
            m.lastIconTf = tf;
          }
        }
        if (m.labelEl) {
          const scL = 1 + dome * 0.085;
          const bendXL = bendX * 0.72;
          const tyL = dome * 0.6;
          const tfL = `translate3d(${bendXL.toFixed(2)}px, ${tyL.toFixed(2)}px, 0) scale(${scL.toFixed(3)})`;
          if (tfL !== m.lastLabelTf) {
            m.labelEl.style.transform = tfL;
            m.lastLabelTf = tfL;
          }
        }
      }
    }

    function clearDockRubberBand() {
      if (!dockEl || !dockRubberApplied) return;
      dockRubberApplied = false;
      dockEl.style.removeProperty('--dock-rubber-x');
      dockEl.style.removeProperty('--dock-rubber-sx');
      dockEl.style.removeProperty('--dock-rubber-sy');
    }

    function applyDockRubberBand(rx) {
      if (!dockEl) return;
      if (Math.abs(rx) < 0.06) {
        clearDockRubberBand();
        return;
      }
      dockRubberApplied = true;
      const absNorm = Math.min(1, Math.abs(rx) / 6);
      const sx = 1 + absNorm * 0.018;
      const sy = 1 - absNorm * 0.008;
      dockEl.style.setProperty('--dock-rubber-x', `${rx.toFixed(2)}px`);
      dockEl.style.setProperty('--dock-rubber-sx', sx.toFixed(4));
      dockEl.style.setProperty('--dock-rubber-sy', sy.toFixed(4));
    }

    function stepSpring(now) {
      rafId = null;
      if (!dropletEl || !dockEl || baseW <= 0) return;

      const dt = Math.min(0.032, Math.max(0.004, (now - lastFrameTime) / 1000));
      lastFrameTime = now;
      const reduced = prefersReducedMotion();

      // 1. Horizontal position spring (tight responsive mass on drag, lively Apple spring on glide/snap)
      const posStiffness = isDragging ? 620 : 340;
      const posDamping = isDragging ? 38 : 25;
      const dispX = targetX - curX;
      const accX = dispX * posStiffness - velX * posDamping;
      velX += accX * dt;
      curX += velX * dt;
      curW += (targetW - curW) * Math.min(1, dt * 22);

      // 2. Arrival squish & smooth landing handoff
      if (!isPointerDown && !isDragging) {
        if (!arrivalSquishDone && Math.abs(dispX) < 18) {
          arrivalSquishDone = true;
          if (!reduced) {
            const impact = Math.min(1.2, Math.max(0.18, Math.abs(velX) * 0.0016));
            velStretch -= impact;
          }
          targetLift = 0;
        }
        // Keep active highlight traveling smoothly WITH the droplet during a tap-glide
        if (isTapGliding) {
          const midMetric = findClosestMetricByCenter(curX + curW * 0.5);
          if (midMetric && midMetric.nav && midMetric.nav !== hoveredNav) {
            hoveredNav = midMetric.nav;
            clearHoveredTabClasses();
            midMetric.el.classList.add('is-droplet-hover');
          }
        }
      }

      // 3. Lift/swell spring (0 = resting pill, 1 = elevated overhanging iOS 26 crystal loupe)
      const liftStiffness = targetLift > 0.5 ? 440 : 300;
      const liftDamping = targetLift > 0.5 ? 28 : 27;
      const accLift = (targetLift - curLift) * liftStiffness - velLift * liftDamping;
      velLift += accLift * dt;
      curLift = Math.max(0, curLift + velLift * dt);

      // 4. Volume-conserving jelly stretch/squish spring
      const desiredStretch = reduced
        ? 0
        : (Math.min(0.20, Math.abs(velX) / 1320) + Math.min(0.06, overscrollMag * 0.002));
      const stretchStiffness = 280;
      const stretchDamping = 18;
      const accStretch = (desiredStretch - curStretch) * stretchStiffness - velStretch * stretchDamping;
      velStretch += accStretch * dt;
      curStretch = Math.max(-0.12, Math.min(0.26, curStretch + velStretch * dt));

      // 5. Dock container edge rubber-band spring
      const accRubber = (targetDockRubberX - dockRubberX) * 380 - velDockRubberX * 26;
      velDockRubberX += accRubber * dt;
      dockRubberX += velDockRubberX * dt;
      if (!reduced) {
        applyDockRubberBand(dockRubberX);
      }

      // 6. Refined Apple Music iOS 26 proportions (elegant overhang ~4.5–5px top/bottom)
      const liftClamped = Math.min(1.08, curLift);
      const swellX = reduced ? 1 : (1 + liftClamped * 0.09);
      const swellY = reduced ? 1 : (1 + liftClamped * 0.17);
      const sx = Math.max(0.90, swellX * (1 + curStretch));
      const sy = Math.max(0.90, swellY / (1 + curStretch * 0.54));

      // 7. Lockstep single-object morph (base & crystal loupe share exact transform -> 0% double border!)
      const rawT = Math.max(0, Math.min(1, (curLift - 0.08) / 0.62));
      const loupeOpacity = rawT * rawT * (3 - 2 * rawT);
      const baseOpacity = 1 - loupeOpacity;

      // Velocity-reactive specular meniscus highlight angle (pure GPU transform on ::after)
      const targetSheenX = reduced ? 0 : Math.max(-12, Math.min(12, velX * 0.016));
      curSheenX += (targetSheenX - curSheenX) * Math.min(1, dt * 18);
      if (loupeOpacity > 0.005) {
        dropletEl.style.setProperty('--lg-sheen-x', `${curSheenX.toFixed(2)}px`);
      }

      // 8. Check complete settle -> zero idle GPU/CPU footprint
      const settled =
        !isPointerDown &&
        !isDragging &&
        targetLift <= 0.001 &&
        Math.abs(targetX - curX) < 0.35 &&
        Math.abs(velX) < 2.0 &&
        curLift < 0.015 &&
        Math.abs(velLift) < 0.08 &&
        Math.abs(curStretch) < 0.008 &&
        Math.abs(dockRubberX) < 0.08;

      if (settled) {
        curX = targetX;
        curW = targetW;
        velX = 0;
        curLift = 0;
        velLift = 0;
        curStretch = 0;
        velStretch = 0;
        dockRubberX = 0;
        targetDockRubberX = 0;
        velDockRubberX = 0;
        overscrollMag = 0;
        curSheenX = 0;
        isTapGliding = false;

        placeBaseAt(curX, curW);
        setDockActive(false);
        setLoupeVisible(false);
        clearDockRubberBand();
        clearProximityIconTransforms();
        clearHoveredTabClasses();
        dockEl.classList.remove('is-droplet-scrubbing');
        return;
      }

      applyUnifiedMorph(sx, sy, loupeOpacity, baseOpacity);
      updateProximityIconLensing();
      rafId = requestAnimationFrame(stepSpring);
    }

    function ensureLoopRunning() {
      if (rafId !== null) return;
      lastFrameTime = performance.now();
      rafId = requestAnimationFrame(stepSpring);
    }

    function syncToScreen(screenName, opts = {}) {
      if (!initialized || !dockEl || !dropletEl) return;
      if (!tabMetrics.length || !opts.animate) {
        if (!cacheLayoutMetrics()) return;
      }
      const m = getMetricByNav(screenName);
      if (!m || m.w <= 0) return;

      clearTimeout(tapGraceTimer);
      tapGraceTimer = null;

      const hasDistance = curW > 0 && Math.abs(m.x - curX) > 1.5;
      const isCurrentlyActive = curLift > 0.02 || Math.abs(velX) > 2 || isLoupeVisible;
      const animate = Boolean(opts.animate) && (hasDistance || isCurrentlyActive);

      targetX = m.x;
      targetW = m.w;
      targetDockRubberX = 0;
      overscrollMag = 0;

      if (!animate) {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        curX = m.x;
        curW = m.w;
        velX = 0;
        curLift = 0;
        targetLift = 0;
        velLift = 0;
        curStretch = 0;
        velStretch = 0;
        dockRubberX = 0;
        velDockRubberX = 0;
        curSheenX = 0;
        isTapGliding = false;

        placeBaseAt(curX, curW);
        if (baseEl) baseEl.classList.add('is-ready');
        dropletEl.classList.add('is-ready');
        setDockActive(false);
        setLoupeVisible(false);
        clearDockRubberBand();
        clearProximityIconTransforms();
        clearHoveredTabClasses();
        dockEl.classList.remove('is-droplet-scrubbing');
        return;
      }

      if (baseEl) baseEl.classList.add('is-ready');
      dropletEl.classList.add('is-ready');
      setDockActive(true);
      // If gliding to a new tab, bloom crystal loupe mid-flight & carry highlight with it; if already right on target, land smoothly
      if (hasDistance) {
        targetLift = 1;
        arrivalSquishDone = false;
        isTapGliding = true;
        dockEl.classList.add('is-droplet-scrubbing');
        const startMetric = findClosestMetricByCenter(curX + curW * 0.5);
        if (startMetric && startMetric.el) {
          hoveredNav = startMetric.nav;
          clearHoveredTabClasses();
          startMetric.el.classList.add('is-droplet-hover');
        }
      } else {
        targetLift = 0;
        arrivalSquishDone = true;
        isTapGliding = false;
      }
      ensureLoopRunning();
    }

    function clientXToDockLocal(clientX) {
      return (clientX - cachedDockLeft) * cachedDockScaleX;
    }

    function attachWindowPointerListeners() {
      if (windowListenersAttached) return;
      windowListenersAttached = true;
      window.addEventListener('pointermove', onPointerMove, { passive: true });
      window.addEventListener('pointerup', onPointerUp, { passive: true });
      window.addEventListener('pointercancel', onPointerCancel, { passive: true });
    }

    function detachWindowPointerListeners() {
      if (!windowListenersAttached) return;
      windowListenersAttached = false;
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
    }

    function onPointerUp(e) {
      finishPointer(e, false);
    }

    function onPointerCancel(e) {
      finishPointer(e, true);
    }

    function onPointerDown(e) {
      if (!dockEl || !dropletEl) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      if (!cacheLayoutMetrics()) return;
      const activeM = getMetricByNav(null);
      if (!activeM || activeM.w <= 0) return;

      clearTimeout(holdTimer);
      clearTimeout(tapGraceTimer);
      holdTimer = null;
      tapGraceTimer = null;

      if (curW <= 0) {
        curX = activeM.x;
        curW = activeM.w;
        targetX = activeM.x;
        targetW = activeM.w;
      }

      const pressedBtn = e.target && e.target.closest ? e.target.closest('.dock-tab') : null;
      pressedTabNav = pressedBtn ? (pressedBtn.getAttribute('data-nav') || '') : '';

      isPointerDown = true;
      isDragging = false;
      arrivalSquishDone = false;
      activePointerId = e.pointerId;
      pointerStartClientX = e.clientX;
      hoveredNav = activeM.nav;
      overscrollMag = 0;
      targetDockRubberX = 0;

      if (baseEl) baseEl.classList.add('is-ready');
      dropletEl.classList.add('is-ready');
      isTapGliding = false;
      attachWindowPointerListeners();

      // Only bloom immediately when pressing the ALREADY-active tab (tapping an inactive tab glides cleanly on click, or attracts on hold/drag!)
      const pressedActiveTab = !pressedTabNav || pressedTabNav === activeM.nav;
      if (pressedActiveTab) {
        targetLift = 1;
        setDockActive(true);
        ensureLoopRunning();
      } else {
        // Press-and-hold on another tab smoothly attracts the crystal droplet right under your finger
        holdTimer = setTimeout(() => {
          holdTimer = null;
          if (!isPointerDown || isDragging) return;
          const pm = getMetricByNav(pressedTabNav);
          if (!pm) return;
          isDragging = true;
          targetLift = 1;
          setDockActive(true);
          dockEl.classList.add('is-droplet-scrubbing');
          dropletEl.classList.add('is-dragging');
          targetX = pm.x;
          targetW = pm.w;
          hoveredNav = pm.nav;
          clearHoveredTabClasses();
          pm.el.classList.add('is-droplet-hover');
          if (window.Haptics && typeof window.Haptics.dockLift === 'function') {
            window.Haptics.dockLift();
          }
          ensureLoopRunning();
        }, 130);
      }
    }

    function onPointerMove(e) {
      if (!isPointerDown || e.pointerId !== activePointerId || !dockEl) return;

      const dxScreen = e.clientX - pointerStartClientX;
      if (!isDragging && Math.abs(dxScreen) > 5) {
        clearTimeout(holdTimer);
        holdTimer = null;
        isDragging = true;
        isTapGliding = false;
        targetLift = 1;
        setDockActive(true);
        dockEl.classList.add('is-droplet-scrubbing');
        dropletEl.classList.add('is-dragging');
        const initialMetric = getMetricByNav(hoveredNav);
        if (initialMetric && initialMetric.el) {
          clearHoveredTabClasses();
          initialMetric.el.classList.add('is-droplet-hover');
        }
        try {
          if (typeof dockEl.setPointerCapture === 'function') {
            dockEl.setPointerCapture(e.pointerId);
          }
        } catch (_) {}
      }

      if (!isDragging) return;

      const localX = clientXToDockLocal(e.clientX);
      const rawDesiredX = localX - curW * 0.5;
      let desiredX = rawDesiredX;
      let over = 0;

      // Tight, graceful rubber-band hugging the rounded dock caps (authentic Apple Music iOS 26 feel)
      if (rawDesiredX < boundsMinX) {
        over = rawDesiredX - boundsMinX; // negative
        const damped = Math.atan(over / 48) * 3.5;
        desiredX = boundsMinX + damped;
      } else if (rawDesiredX > boundsMaxX) {
        over = rawDesiredX - boundsMaxX; // positive
        const damped = Math.atan(over / 48) * 3.5;
        desiredX = boundsMaxX + damped;
      }

      const prevOverscroll = overscrollMag;
      overscrollMag = Math.abs(over);
      if (overscrollMag > 1.8 && prevOverscroll <= 1.8 && window.Haptics && typeof window.Haptics.dockEdge === 'function') {
        window.Haptics.dockEdge();
      }
      targetDockRubberX = over === 0 ? 0 : Math.max(-4.5, Math.min(4.5, Math.atan(over / 64) * 4.2));
      targetX = desiredX;

      const closest = findClosestMetricByCenter(desiredX + curW * 0.5);
      if (closest) {
        targetW = closest.w;
        if (closest.nav && closest.nav !== hoveredNav) {
          hoveredNav = closest.nav;
          clearHoveredTabClasses();
          closest.el.classList.add('is-droplet-hover');
          if (window.Haptics && typeof window.Haptics.sliderTick === 'function') {
            window.Haptics.sliderTick();
          }
        }
      }

      ensureLoopRunning();
    }

    function finishPointer(e, canceled) {
      if (!isPointerDown || (activePointerId !== null && e && e.pointerId !== activePointerId)) return;

      clearTimeout(holdTimer);
      holdTimer = null;
      detachWindowPointerListeners();

      const wasDragging = isDragging;
      const pid = activePointerId;

      isPointerDown = false;
      isDragging = false;
      activePointerId = null;
      overscrollMag = 0;
      targetDockRubberX = 0;
      clearHoveredTabClasses();

      try {
        if (pid !== null && dockEl && typeof dockEl.hasPointerCapture === 'function' && dockEl.hasPointerCapture(pid)) {
          dockEl.releasePointerCapture(pid);
        }
      } catch (_) {}

      if (dropletEl) dropletEl.classList.remove('is-dragging');
      if (dockEl) dockEl.classList.remove('is-droplet-scrubbing');

      if (wasDragging) {
        suppressNextClickUntil = performance.now() + 200;
        if (!canceled) {
          // Flick momentum projection: fast horizontal swipe reliably advances to adjacent tab
          const maxProj = baseW > 0 ? baseW * 0.56 : 64;
          const projOffset = Math.max(-maxProj, Math.min(maxProj, velX * 0.068));
          const projectedMetric = findClosestMetricByCenter(curX + curW * 0.5 + projOffset);
          const finalNav = (projectedMetric && projectedMetric.nav) || hoveredNav;

          const currentActive = getActiveTab();
          const currentNav = currentActive ? currentActive.getAttribute('data-nav') : '';
          if (finalNav && finalNav !== currentNav && typeof window.switchScreen === 'function') {
            window.switchScreen(finalNav);
          } else {
            syncToScreen(finalNav || currentNav, { animate: true });
          }
        } else {
          syncToScreen(null, { animate: true });
        }
      } else if (curLift > 0.005 || targetLift > 0) {
        // Brief grace window so tapping the active tab melts smoothly back to rest without jumping base opacity
        tapGraceTimer = setTimeout(() => {
          tapGraceTimer = null;
          if (!isPointerDown && !isDragging && !isTapGliding) {
            targetLift = 0;
            arrivalSquishDone = true;
            ensureLoopRunning();
          }
        }, 42);
      }
    }

    function init() {
      if (initialized || typeof document === 'undefined') return;
      dockEl = document.getElementById('bottomDock');
      dropletEl = document.getElementById('dockLiquidDroplet');
      if (!dockEl || !dropletEl) return;

      baseEl = document.getElementById('dockLiquidBase');
      if (!baseEl) {
        baseEl = document.createElement('div');
        baseEl.id = 'dockLiquidBase';
        baseEl.className = 'dock-liquid-base';
        baseEl.setAttribute('aria-hidden', 'true');
        dockEl.insertBefore(baseEl, dropletEl);
      }

      tabs = Array.from(dockEl.querySelectorAll('.dock-tab'));
      if (!tabs.length) return;

      initialized = true;
      dockEl.classList.add('has-liquid-droplet');

      // Block stray click right after a completed drag gesture
      dockEl.addEventListener('click', (e) => {
        if (performance.now() < suppressNextClickUntil) {
          e.preventDefault();
          e.stopPropagation();
        }
      }, true);

      dockEl.addEventListener('pointerdown', onPointerDown, { passive: true });

      // Keep droplet pixel-aligned across mobile/desktop/Echo Show resizes
      if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(() => {
          if (!isDragging) syncToScreen(null, { animate: false });
        });
        ro.observe(dockEl);
      } else {
        window.addEventListener('resize', () => {
          if (!isDragging) syncToScreen(null, { animate: false });
        }, { passive: true });
      }

      // Initial placement once layout paints
      requestAnimationFrame(() => syncToScreen(null, { animate: false }));
    }

    return { init, syncToScreen };
  })();

  /* ==========================================================================
     REUSABLE iOS 26 SLIDING LIQUID PILL (Segmented Controls)
     - Applies the same zero-layout-thrashing spring physics & crystal press
       swell to #librarySegmented, #themeSegmented, and #lgStyleSegmented.
     - Zero active rAF at rest, listeners attached on-demand only while dragging.
     ========================================================================== */
  const slidingPillInstances = [];

  function attachSlidingPill(containerEl, opts = {}) {
    if (!containerEl || containerEl._lgSlidingPillAttached) return null;
    const itemSelector = opts.itemSelector || 'button';
    const items = Array.from(containerEl.querySelectorAll(itemSelector));
    if (!items.length) return null;

    containerEl._lgSlidingPillAttached = true;
    containerEl.classList.add('lg-has-sliding-pill');

    let pillEl = containerEl.querySelector(':scope > .lg-seg-pill');
    if (!pillEl) {
      pillEl = document.createElement('div');
      pillEl.className = 'lg-seg-pill';
      pillEl.setAttribute('aria-hidden', 'true');
      containerEl.insertBefore(pillEl, containerEl.firstChild);
    }

    let metrics = [];
    let refW = 0;
    let refH = 0;
    let refY = 0;
    let minX = 0;
    let maxX = 0;
    let cachedLeft = 0;
    let cachedScaleX = 1;

    let curX = 0;
    let curW = 0;
    let targetX = 0;
    let targetW = 0;
    let velX = 0;
    let curLift = 0;
    let targetLift = 0;
    let velLift = 0;
    let rafId = null;
    let lastTime = 0;

    let isDown = false;
    let isDrag = false;
    let activePid = null;
    let startClientX = 0;
    let hoveredIdx = -1;
    let suppressClickUntil = 0;
    let winBound = false;

    function getActiveIndex() {
      for (let i = 0; i < items.length; i++) {
        if (items[i].classList.contains('active')) return i;
      }
      return 0;
    }

    function measure() {
      const ch = containerEl.clientHeight || 0;
      const next = [];
      for (let i = 0; i < items.length; i++) {
        const el = items[i];
        const w = el.offsetWidth;
        const h = el.offsetHeight;
        if (w <= 0 || h <= 0) return false;
        const x = el.offsetLeft;
        const y = Math.max(0, (ch - h) * 0.5);
        next.push({ el, x, y, w, h, cx: x + w * 0.5 });
      }
      metrics = next;
      minX = next[0].x;
      maxX = next[next.length - 1].x;
      refW = next[0].w;
      refH = next[0].h;
      refY = next[0].y;
      pillEl.style.width = `${refW.toFixed(1)}px`;
      pillEl.style.height = `${refH.toFixed(1)}px`;

      const rect = containerEl.getBoundingClientRect();
      if (rect && rect.width > 0) {
        cachedLeft = rect.left;
        cachedScaleX = containerEl.offsetWidth / rect.width;
      }
      return true;
    }

    function applyTf(sx, sy) {
      if (refW <= 0) return;
      const wr = curW > 0 ? (curW / refW) : 1;
      pillEl.style.transform = `translate3d(${curX.toFixed(2)}px, ${refY.toFixed(2)}px, 0) scale(${(sx * wr).toFixed(4)}, ${sy.toFixed(4)})`;
    }

    function step(now) {
      rafId = null;
      if (refW <= 0) return;
      const dt = Math.min(0.032, Math.max(0.004, (now - lastTime) / 1000));
      lastTime = now;

      const k = isDrag ? 580 : 360;
      const c = isDrag ? 36 : 27;
      const dx = targetX - curX;
      velX += (dx * k - velX * c) * dt;
      curX += velX * dt;
      curW += (targetW - curW) * Math.min(1, dt * 24);

      if (!isDown && !isDrag && Math.abs(dx) < 10) {
        targetLift = 0;
      }
      velLift += ((targetLift - curLift) * 380 - velLift * 28) * dt;
      curLift = Math.max(0, curLift + velLift * dt);

      const stretch = Math.min(0.14, Math.abs(velX) / 1500);
      const sx = (1 + curLift * 0.045) * (1 + stretch);
      const sy = (1 + curLift * 0.095) / (1 + stretch * 0.45);

      const settled =
        !isDown &&
        !isDrag &&
        targetLift <= 0.001 &&
        Math.abs(dx) < 0.35 &&
        Math.abs(velX) < 2 &&
        curLift < 0.015;

      if (settled) {
        curX = targetX;
        curW = targetW;
        velX = 0;
        curLift = 0;
        velLift = 0;
        applyTf(1, 1);
        pillEl.classList.remove('is-active-crystal');
        return;
      }

      applyTf(sx, sy);
      rafId = requestAnimationFrame(step);
    }

    function ensureLoop() {
      if (rafId !== null) return;
      lastTime = performance.now();
      rafId = requestAnimationFrame(step);
    }

    function sync(animate = false) {
      if (!metrics.length || !animate) {
        if (!measure()) return;
      }
      const idx = getActiveIndex();
      const m = metrics[idx];
      if (!m) return;

      const hasMove = curW > 0 && Math.abs(m.x - curX) > 1;
      targetX = m.x;
      targetW = m.w;

      if (!animate || !hasMove) {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        curX = m.x;
        curW = m.w;
        velX = 0;
        curLift = 0;
        targetLift = 0;
        velLift = 0;
        applyTf(1, 1);
        pillEl.classList.add('is-ready');
        pillEl.classList.remove('is-active-crystal');
        return;
      }

      pillEl.classList.add('is-ready', 'is-active-crystal');
      targetLift = 1;
      ensureLoop();
    }

    function findClosest(centerX) {
      let best = 0;
      let bestD = Infinity;
      for (let i = 0; i < metrics.length; i++) {
        const d = Math.abs(centerX - metrics[i].cx);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
      return best;
    }

    function detachWin() {
      if (!winBound) return;
      winBound = false;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    }

    function onMove(e) {
      if (!isDown || e.pointerId !== activePid) return;
      if (!isDrag && Math.abs(e.clientX - startClientX) > 5) {
        isDrag = true;
        targetLift = 1;
        pillEl.classList.add('is-active-crystal');
      }
      if (!isDrag) return;
      const lx = (e.clientX - cachedLeft) * cachedScaleX;
      let desired = lx - curW * 0.5;
      if (desired < minX) desired = minX + Math.atan((desired - minX) / 40) * 3;
      else if (desired > maxX) desired = maxX + Math.atan((desired - maxX) / 40) * 3;
      targetX = desired;
      const idx = findClosest(desired + curW * 0.5);
      if (idx !== hoveredIdx && metrics[idx]) {
        hoveredIdx = idx;
        targetW = metrics[idx].w;
        if (window.Haptics && typeof window.Haptics.sliderTick === 'function') window.Haptics.sliderTick();
      }
      ensureLoop();
    }

    function endPtr(e, canceled) {
      if (!isDown || (activePid !== null && e && e.pointerId !== activePid)) return;
      detachWin();
      const wasDrag = isDrag;
      isDown = false;
      isDrag = false;
      activePid = null;
      if (wasDrag) {
        suppressClickUntil = performance.now() + 180;
        const idx = canceled ? getActiveIndex() : findClosest(curX + curW * 0.5);
        if (!canceled && items[idx] && idx !== getActiveIndex()) {
          items[idx].click();
        } else {
          sync(true);
        }
      } else {
        targetLift = 0;
        if (curLift > 0.01) ensureLoop();
      }
    }

    function onUp(e) { endPtr(e, false); }
    function onCancel(e) { endPtr(e, true); }

    containerEl.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (!measure()) return;
      const activeIdx = getActiveIndex();
      if (curW <= 0 && metrics[activeIdx]) {
        curX = metrics[activeIdx].x;
        curW = metrics[activeIdx].w;
        targetX = curX;
        targetW = curW;
      }
      isDown = true;
      isDrag = false;
      activePid = e.pointerId;
      startClientX = e.clientX;
      hoveredIdx = activeIdx;
      const pressedBtn = e.target && e.target.closest ? e.target.closest(itemSelector) : null;
      if (!pressedBtn || pressedBtn === items[activeIdx]) {
        targetLift = 1;
        pillEl.classList.add('is-active-crystal');
        ensureLoop();
      }
      if (!winBound) {
        winBound = true;
        window.addEventListener('pointermove', onMove, { passive: true });
        window.addEventListener('pointerup', onUp, { passive: true });
        window.addEventListener('pointercancel', onCancel, { passive: true });
      }
    }, { passive: true });

    containerEl.addEventListener('click', (e) => {
      if (performance.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // After button handler toggles .active, glide smoothly to the new active segment
      requestAnimationFrame(() => sync(true));
    }, false);

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => {
        if (!isDrag) sync(false);
      });
      ro.observe(containerEl);
    }

    const api = { el: containerEl, sync };
    slidingPillInstances.push(api);
    requestAnimationFrame(() => sync(false));
    return api;
  }

  function syncSlidingPills(rootEl, animate = false) {
    for (let i = 0; i < slidingPillInstances.length; i++) {
      const inst = slidingPillInstances[i];
      if (!rootEl || (inst.el && (inst.el === rootEl || rootEl.contains(inst.el)))) {
        inst.sync(animate);
      }
    }
  }

  /* ==========================================================================
     iOS 26 LIQUID GLASS TOGGLE SWITCHES (.apple-switch)
     - Delegated zero-overhead pointer handler: pressing swells the elongated
       pill thumb into a crystal lens; dragging across 50% toggles natively.
     ========================================================================== */
  let switchesInitialized = false;
  function initLiquidSwitches() {
    if (switchesInitialized || typeof document === 'undefined') return;
    switchesInitialized = true;

    let activeSw = null;
    let activePid = null;
    let startX = 0;
    let didDrag = false;
    let wasOn = false;
    let dragSideOn = false;

    function cleanup() {
      window.removeEventListener('pointermove', onSwMove);
      window.removeEventListener('pointerup', onSwUp);
      window.removeEventListener('pointercancel', onSwCancel);
      if (activeSw) {
        activeSw.classList.remove('is-pressing', 'is-dragging-on', 'is-dragging-off');
      }
      activeSw = null;
      activePid = null;
      didDrag = false;
    }

    function onSwMove(e) {
      if (!activeSw || e.pointerId !== activePid) return;
      const dx = e.clientX - startX;
      if (!didDrag && Math.abs(dx) > 6) {
        didDrag = true;
      }
      if (!didDrag) return;
      const nextOn = wasOn ? (dx > -12) : (dx > 12);
      if (nextOn !== dragSideOn) {
        dragSideOn = nextOn;
        activeSw.classList.toggle('is-dragging-on', nextOn);
        activeSw.classList.toggle('is-dragging-off', !nextOn);
        if (window.Haptics && typeof window.Haptics.toggle === 'function') window.Haptics.toggle(nextOn);
      }
    }

    function onSwUp(e) {
      if (!activeSw || (activePid !== null && e.pointerId !== activePid)) return;
      const sw = activeSw;
      const dragged = didDrag;
      const wantOn = dragSideOn;
      const origOn = wasOn;
      cleanup();
      if (dragged) {
        sw._lgSuppressClickUntil = performance.now() + 180;
        if (wantOn !== origOn) {
          sw.click();
        }
      }
    }

    function onSwCancel() {
      cleanup();
    }

    document.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const sw = e.target && e.target.closest ? e.target.closest('.apple-switch') : null;
      if (!sw || sw.disabled || sw.classList.contains('is-disabled')) return;
      activeSw = sw;
      activePid = e.pointerId;
      startX = e.clientX;
      didDrag = false;
      wasOn = sw.classList.contains('active');
      dragSideOn = wasOn;
      sw.classList.add('is-pressing');
      window.addEventListener('pointermove', onSwMove, { passive: true });
      window.addEventListener('pointerup', onSwUp, { passive: true });
      window.addEventListener('pointercancel', onSwCancel, { passive: true });
    }, { passive: true });

    document.addEventListener('click', (e) => {
      const sw = e.target && e.target.closest ? e.target.closest('.apple-switch') : null;
      if (sw && sw._lgSuppressClickUntil && performance.now() < sw._lgSuppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  }

  function initBuiltInSlidingPills() {
    ['librarySegmented', 'themeSegmented', 'lgStyleSegmented'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) attachSlidingPill(el);
    });
  }

  /* ==========================================================================
     REUSABLE MOBILE SHEET SWIPE-DOWN DISMISS (.lg-sheet-backdrop / .lg-sheet-card)
     - Uses native touchstart/touchmove (passive:false + preventDefault) + mouse
       so Android/iOS browsers never hijack the downward drag with pull-to-refresh.
     - Zero global listeners at rest; pure GPU translate3d during downward drag.
     ========================================================================== */
  function attachSheetSwipeDown(backdropEl, cardEl, onClose) {
    if (!backdropEl || !cardEl || cardEl._lgSheetSwipeAttached) return;
    cardEl._lgSheetSwipeAttached = true;

    let tracking = false;
    let dragging = false;
    let mode = null; // 'touch' | 'mouse'
    let startY = 0;
    let startX = 0;
    let startTime = 0;
    let curDy = 0;
    let scrollEl = null;

    function detach() {
      if (mode === 'touch') {
        window.removeEventListener('touchmove', onTouchMove, { passive: false });
        window.removeEventListener('touchend', onTouchEnd);
        window.removeEventListener('touchcancel', onTouchCancel);
      } else if (mode === 'mouse') {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
      }
      mode = null;
    }

    function resetCard(animate) {
      if (animate) {
        cardEl.style.transition = 'transform 0.26s cubic-bezier(0.22, 1, 0.36, 1)';
        cardEl.style.transform = '';
        setTimeout(() => { cardEl.style.transition = ''; }, 270);
      } else {
        cardEl.style.transition = '';
        cardEl.style.transform = '';
      }
    }

    function dismissSheet() {
      cardEl.style.transition = 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)';
      cardEl.style.transform = 'translate3d(0, 100%, 0)';
      setTimeout(() => {
        if (typeof onClose === 'function') onClose();
        else backdropEl.classList.remove('open');
        requestAnimationFrame(() => {
          cardEl.style.transition = '';
          cardEl.style.transform = '';
        });
      }, 150);
    }

    function handleStart(inputMode, clientX, clientY, target) {
      if (!document.body.classList.contains('layout-mobile') && !document.body.classList.contains('phone-landscape')) return;
      if (!backdropEl.classList.contains('open')) return;
      if (target && target.closest && target.closest('input[type="range"], .lg-slider-control, button')) return;

      scrollEl = cardEl.querySelector('.devices-content-body');
      const inHeader = Boolean(target && target.closest && target.closest('.devices-flyout-header'));
      if (!inHeader && scrollEl && scrollEl.scrollTop > 2) return;

      detach();
      tracking = true;
      dragging = false;
      mode = inputMode;
      startY = clientY;
      startX = clientX;
      startTime = performance.now();
      curDy = 0;

      if (inputMode === 'touch') {
        window.addEventListener('touchmove', onTouchMove, { passive: false });
        window.addEventListener('touchend', onTouchEnd, { passive: true });
        window.addEventListener('touchcancel', onTouchCancel, { passive: true });
      } else {
        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
      }
    }

    function handleMove(clientX, clientY, ev) {
      if (!tracking) return;
      const dy = clientY - startY;
      const dx = clientX - startX;

      if (!dragging) {
        if (dy < -8 || (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.15)) {
          tracking = false;
          detach();
          return;
        }
        if (dy > 8) {
          if (scrollEl && scrollEl.scrollTop > 2) {
            tracking = false;
            detach();
            return;
          }
          dragging = true;
          cardEl.style.transition = 'none';
        }
      }

      if (dragging) {
        if (ev && ev.cancelable) ev.preventDefault();
        const prevDy = curDy;
        curDy = Math.max(0, dy);
        if (curDy >= 62 && prevDy < 62 && window.Haptics && typeof window.Haptics.sheetDismiss === 'function') {
          window.Haptics.sheetDismiss();
        }
        cardEl.style.transform = `translate3d(0, ${curDy.toFixed(1)}px, 0)`;
      }
    }

    function handleEnd(isCancel) {
      if (!tracking) return;
      detach();
      const wasDragging = dragging;
      const finalDy = curDy;
      const elapsed = Math.max(1, performance.now() - startTime);
      tracking = false;
      dragging = false;
      curDy = 0;

      if (!wasDragging) return;
      const velY = finalDy / elapsed;
      if (finalDy > 62 || (!isCancel && finalDy > 28 && velY > 0.35)) {
        dismissSheet();
      } else {
        resetCard(true);
      }
    }

    function onTouchMove(e) {
      if (!e.touches || e.touches.length !== 1) {
        handleEnd(true);
        return;
      }
      handleMove(e.touches[0].clientX, e.touches[0].clientY, e);
    }
    function onTouchEnd() { handleEnd(false); }
    function onTouchCancel() { handleEnd(true); }
    function onMouseMove(e) { handleMove(e.clientX, e.clientY, e); }
    function onMouseUp() { handleEnd(false); }

    cardEl.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length !== 1) return;
      handleStart('touch', e.touches[0].clientX, e.touches[0].clientY, e.target);
    }, { passive: true });

    cardEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      handleStart('mouse', e.clientX, e.clientY, e.target);
    });
  }

  function initBuiltInSheets() {
    const devBackdrop = document.getElementById('devicesModal');
    const devCard = document.getElementById('devicesFlyoutCard');
    if (devBackdrop && devCard) {
      attachSheetSwipeDown(devBackdrop, devCard, () => {
        if (typeof window.closeDevicesModal === 'function') window.closeDevicesModal();
        else devBackdrop.classList.remove('open');
      });
    }
    const edBackdrop = document.getElementById('albumEditorialSheet');
    const edCard = document.getElementById('albumEditorialCard');
    if (edBackdrop && edCard) {
      attachSheetSwipeDown(edBackdrop, edCard, () => edBackdrop.classList.remove('open'));
    }
  }

  function init() {
    let savedMode = 'auto';
    let savedStyle = 'balanced';
    let savedIntensity = null;
    try {
      savedMode = localStorage.getItem(STORAGE_KEY_MODE) || 'auto';
      savedStyle = localStorage.getItem(STORAGE_KEY_STYLE) || 'balanced';
      const rawMap = localStorage.getItem(STORAGE_KEY_PRESET_MAP);
      if (rawMap) {
        const parsed = JSON.parse(rawMap);
        if (parsed && typeof parsed === 'object') {
          ['clear', 'balanced', 'tinted'].forEach((k) => {
            if (typeof parsed[k] === 'number' && Number.isFinite(parsed[k])) {
              presetIntensities[k] = clampIntensity(parsed[k]);
            }
          });
        }
      }
      const rawInt = localStorage.getItem(STORAGE_KEY_INTENSITY);
      if (rawInt !== null && rawInt !== '') savedIntensity = clampIntensity(rawInt);
    } catch (e) {}

    requestedModeSetting = savedMode;
    activeStyle = STYLE_PRESETS[savedStyle] ? savedStyle : 'balanced';
    if (typeof presetIntensities[activeStyle] === 'number') {
      activeIntensity = presetIntensities[activeStyle];
    } else if (savedIntensity !== null) {
      activeIntensity = savedIntensity;
      presetIntensities[activeStyle] = savedIntensity;
    } else {
      activeIntensity = STYLE_PRESETS[activeStyle].defaultIntensity;
    }

    applyMode(resolveMode(savedMode));
    DockDroplet.init();
    initBuiltInSlidingPills();
    initLiquidSwitches();
    initBuiltInSheets();
  }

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
    getStyle,
    setStyle,
    getIntensity,
    setIntensity,
    isAutoMode,
    autoDowngradeFromRefraction,
    isRefractionSupported: supportsBackdropSvgRefraction,
    refreshAutoMode: () => {
      if (requestedModeSetting === 'auto') {
        applyMode(resolveMode('auto'));
      }
    },
    syncDockDroplet: (screenName, opts) => DockDroplet.syncToScreen(screenName, opts),
    attachSlidingPill,
    syncSlidingPills,
    attachSheetSwipeDown
  };
})();

if (typeof window !== 'undefined') {
  window.LiquidGlass = LiquidGlass;
}
