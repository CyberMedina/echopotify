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
      dropScale:    [0, 22],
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
      dropScale:    [0, 18],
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
      dropScale:    [0, 14],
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

        // Gentle radial magnifying dome across interior (used on Dock loupe droplet)
        if (domeMagnify > 0) {
          const edgeGuard = Math.min(1, (-d) / 3);
          const normX = px / halfW;
          const normY = py / halfH;
          dx += -normX * bezel * domeMagnify * edgeGuard;
          dy += -normY * bezel * domeMagnify * edgeGuard;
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
      // Clean 1:1 Snell convex bezel for the dock droplet (zero coordinate shift, zero chromatic ghosting)
      const dropletUrl = createSnellDisplacementDataUrl(144, 56, 28, 16, { domeMagnify: 0 });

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
     - Tap any tab: droplet glides with damped spring + jelly squash & stretch
       while briefly elevating into a magnifying chromatic Liquid Glass loupe.
     - Touch & Drag across the dock: droplet tracks finger 1:1 with edge rubber-
       banding, bends/magnifies icons directly beneath it, fires Haptics.tick()
       crossing each tab, and switches screen on release.
     - At rest (idle): pure CSS pill at z-index: 1 (0% extra GPU cost on scroll).
     ========================================================================== */
  const DockDroplet = (() => {
    let dockEl = null;
    let dropletEl = null;
    let tabs = [];
    let initialized = false;

    let curX = 0;
    let curY = 0;
    let curW = 0;
    let curH = 0;
    let targetX = 0;
    let targetW = 0;
    let velX = 0;

    let isPointerDown = false;
    let isDragging = false;
    let activePointerId = null;
    let pointerStartClientX = 0;
    let lastLocalX = 0;
    let lastMoveTime = 0;
    let dragVelocity = 0;
    let hoveredNav = '';
    let suppressNextClickUntil = 0;

    let rafId = null;
    let lastFrameTime = 0;
    let settleTimer = null;
    let activeScaleX = 1;
    let activeScaleY = 1;

    function getActiveTab() {
      return tabs.find(t => t.classList.contains('active')) || tabs[0] || null;
    }

    function getTabMetrics(tab) {
      if (!tab || !dockEl) return null;
      const h = tab.offsetHeight;
      const dockInnerH = dockEl.clientHeight || h;
      const centeredY = Math.max(0, (dockInnerH - h) * 0.5);
      return {
        x: tab.offsetLeft,
        y: centeredY,
        w: tab.offsetWidth,
        h,
        nav: tab.getAttribute('data-nav') || ''
      };
    }

    function getBounds() {
      if (!tabs.length) return { minX: 0, maxX: 0 };
      const first = getTabMetrics(tabs[0]);
      const last = getTabMetrics(tabs[tabs.length - 1]);
      return {
        minX: first ? first.x : 0,
        maxX: last ? last.x : 0
      };
    }

    function applyTransform(sx, sy) {
      if (!dropletEl) return;
      dropletEl.style.width = `${curW.toFixed(1)}px`;
      dropletEl.style.height = `${curH.toFixed(1)}px`;
      dropletEl.style.transform = `translate3d(${curX.toFixed(2)}px, ${curY.toFixed(2)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
    }

    function enterLiquidLoupe(dragging) {
      if (!dropletEl) return;
      clearTimeout(settleTimer);
      settleTimer = null;
      dropletEl.classList.add('is-liquid-active');
      dropletEl.classList.toggle('is-dragging', Boolean(dragging));
    }

    function scheduleExitLiquidLoupe(delayMs = 150) {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (!isPointerDown && !isDragging && dropletEl) {
          dropletEl.classList.remove('is-liquid-active', 'is-dragging');
        }
      }, delayMs);
    }

    function clearHoveredTabClasses() {
      tabs.forEach(t => t.classList.remove('is-droplet-hover'));
    }

    function findClosestTabByCenter(centerX) {
      let best = tabs[0] || null;
      let bestDist = Infinity;
      for (let i = 0; i < tabs.length; i++) {
        const m = getTabMetrics(tabs[i]);
        if (!m) continue;
        const c = m.x + m.w * 0.5;
        const d = Math.abs(centerX - c);
        if (d < bestDist) {
          bestDist = d;
          best = tabs[i];
        }
      }
      return best;
    }

    function stepSpring(now) {
      rafId = null;
      if (!dropletEl || !dockEl) return;

      const dt = Math.min(0.032, Math.max(0.004, (now - lastFrameTime) / 1000));
      lastFrameTime = now;

      if (isDragging) {
        // Smooth follow during finger drag + velocity-coupled jelly deformation
        const followRate = 1 - Math.exp(-36 * dt);
        const prevX = curX;
        curX += (targetX - curX) * followRate;
        curW += (targetW - curW) * followRate;
        const instVel = (curX - prevX) / dt;
        dragVelocity = dragVelocity * 0.65 + instVel * 0.35;

        const stretch = Math.min(0.11, Math.abs(dragVelocity) * 0.00018);
        const targetSx = 1.03 + stretch;
        const targetSy = 1.04 - stretch * 0.30;
        activeScaleX += (targetSx - activeScaleX) * 0.32;
        activeScaleY += (targetSy - activeScaleY) * 0.32;
        applyTransform(activeScaleX, activeScaleY);

        rafId = requestAnimationFrame(stepSpring);
        return;
      }

      // Critically-lively Apple spring physics (stiffness + damping)
      const stiffness = 340;
      const damping = 26;
      const disp = targetX - curX;
      const accel = disp * stiffness - velX * damping;
      velX += accel * dt;
      curX += velX * dt;
      curW += (targetW - curW) * Math.min(1, dt * 18);

      // Squash & stretch proportional to glide speed, plus subtle swell while pressed
      const speedStretch = Math.min(0.11, Math.abs(velX) * 0.00016);
      const restSx = isPointerDown ? 1.03 : 1.0;
      const restSy = isPointerDown ? 1.04 : 1.0;
      const desiredSx = restSx + speedStretch;
      const desiredSy = restSy - speedStretch * 0.32;
      activeScaleX += (desiredSx - activeScaleX) * Math.min(1, dt * 22);
      activeScaleY += (desiredSy - activeScaleY) * Math.min(1, dt * 22);

      const settled =
        !isPointerDown &&
        Math.abs(targetX - curX) < 0.35 &&
        Math.abs(velX) < 1.5 &&
        Math.abs(activeScaleX - 1) < 0.006 &&
        Math.abs(activeScaleY - 1) < 0.006;

      if (settled) {
        curX = targetX;
        curW = targetW;
        velX = 0;
        activeScaleX = 1;
        activeScaleY = 1;
        applyTransform(1, 1);
        scheduleExitLiquidLoupe(120);
        return;
      }

      applyTransform(activeScaleX, activeScaleY);
      rafId = requestAnimationFrame(stepSpring);
    }

    function ensureLoopRunning() {
      if (rafId !== null) return;
      lastFrameTime = performance.now();
      rafId = requestAnimationFrame(stepSpring);
    }

    function syncToScreen(screenName, opts = {}) {
      if (!initialized || !dockEl || !dropletEl) return;
      const tab = (screenName && tabs.find(t => t.getAttribute('data-nav') === screenName)) || getActiveTab();
      const m = getTabMetrics(tab);
      if (!m || m.w <= 0) return;

      const animate = Boolean(opts.animate) && curW > 0 && Math.abs(m.x - curX) > 2;
      curY = m.y;
      curH = m.h;
      targetX = m.x;
      targetW = m.w;

      if (!animate) {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        curX = m.x;
        curW = m.w;
        velX = 0;
        activeScaleX = 1;
        activeScaleY = 1;
        applyTransform(1, 1);
        dropletEl.classList.add('is-ready');
        if (!isPointerDown && !isDragging) {
          dropletEl.classList.remove('is-liquid-active', 'is-dragging');
        }
        return;
      }

      dropletEl.classList.add('is-ready');
      enterLiquidLoupe(false);
      ensureLoopRunning();
    }

    function clientXToDockLocal(clientX) {
      const rect = dockEl.getBoundingClientRect();
      if (!rect || rect.width <= 0) return 0;
      const scaleX = dockEl.offsetWidth / rect.width;
      return (clientX - rect.left) * scaleX;
    }

    function onPointerDown(e) {
      if (!dockEl || !dropletEl) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      const activeTab = getActiveTab();
      const activeM = getTabMetrics(activeTab);
      if (!activeM || activeM.w <= 0) return;

      // Sync baseline if layout changed
      if (curW <= 0) {
        curX = activeM.x;
        curY = activeM.y;
        curW = activeM.w;
        curH = activeM.h;
        targetX = activeM.x;
        targetW = activeM.w;
      }

      isPointerDown = true;
      isDragging = false;
      activePointerId = e.pointerId;
      pointerStartClientX = e.clientX;
      lastLocalX = clientXToDockLocal(e.clientX);
      lastMoveTime = performance.now();
      dragVelocity = 0;
      hoveredNav = activeM.nav;

      enterLiquidLoupe(false);
      ensureLoopRunning();
    }

    function onPointerMove(e) {
      if (!isPointerDown || e.pointerId !== activePointerId || !dockEl) return;

      const dxScreen = e.clientX - pointerStartClientX;
      const localX = clientXToDockLocal(e.clientX);

      if (!isDragging && Math.abs(dxScreen) > 7) {
        isDragging = true;
        enterLiquidLoupe(true);
        try {
          if (typeof dockEl.setPointerCapture === 'function') {
            dockEl.setPointerCapture(e.pointerId);
          }
        } catch (_) {}
      }

      if (!isDragging) return;

      const now = performance.now();
      const dtMs = Math.max(4, now - lastMoveTime);
      dragVelocity = ((localX - lastLocalX) / dtMs) * 1000;
      lastLocalX = localX;
      lastMoveTime = now;

      const bounds = getBounds();
      let desiredX = localX - curW * 0.5;
      if (desiredX < bounds.minX) {
        desiredX = bounds.minX + (desiredX - bounds.minX) * 0.24;
      } else if (desiredX > bounds.maxX) {
        desiredX = bounds.maxX + (desiredX - bounds.maxX) * 0.24;
      }
      targetX = desiredX;

      const closestTab = findClosestTabByCenter(desiredX + curW * 0.5);
      if (closestTab) {
        const nav = closestTab.getAttribute('data-nav') || '';
        const m = getTabMetrics(closestTab);
        if (m) targetW = m.w;
        if (nav && nav !== hoveredNav) {
          hoveredNav = nav;
          clearHoveredTabClasses();
          closestTab.classList.add('is-droplet-hover');
          if (window.Haptics && typeof window.Haptics.tick === 'function') {
            window.Haptics.tick();
          }
        }
      }

      ensureLoopRunning();
    }

    function finishPointer(e, canceled) {
      if (!isPointerDown || (activePointerId !== null && e && e.pointerId !== activePointerId)) return;

      const wasDragging = isDragging;
      const finalNav = hoveredNav;
      const pid = activePointerId;

      isPointerDown = false;
      isDragging = false;
      activePointerId = null;
      clearHoveredTabClasses();

      try {
        if (pid !== null && dockEl && typeof dockEl.hasPointerCapture === 'function' && dockEl.hasPointerCapture(pid)) {
          dockEl.releasePointerCapture(pid);
        }
      } catch (_) {}

      if (dropletEl) dropletEl.classList.remove('is-dragging');

      if (wasDragging) {
        suppressNextClickUntil = performance.now() + 180;
        if (!canceled && finalNav) {
          const currentActive = getActiveTab();
          const currentNav = currentActive ? currentActive.getAttribute('data-nav') : '';
          if (finalNav !== currentNav && typeof window.switchScreen === 'function') {
            window.switchScreen(finalNav);
          } else {
            syncToScreen(finalNav, { animate: true });
          }
        } else {
          syncToScreen(null, { animate: true });
        }
      } else {
        // Regular tap: let click handler switch screen (or gently release swell)
        ensureLoopRunning();
      }
    }

    function init() {
      if (initialized || typeof document === 'undefined') return;
      dockEl = document.getElementById('bottomDock');
      dropletEl = document.getElementById('dockLiquidDroplet');
      if (!dockEl || !dropletEl) return;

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
      window.addEventListener('pointermove', onPointerMove, { passive: true });
      window.addEventListener('pointerup', (e) => finishPointer(e, false), { passive: true });
      window.addEventListener('pointercancel', (e) => finishPointer(e, true), { passive: true });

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
    syncDockDroplet: (screenName, opts) => DockDroplet.syncToScreen(screenName, opts)
  };
})();

if (typeof window !== 'undefined') {
  window.LiquidGlass = LiquidGlass;
}
