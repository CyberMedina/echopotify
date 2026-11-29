/* ==========================================================================
   CORE: Dynamic 16x16 Canvas Color Extractor & Lava Mesh Palette Engine
   ========================================================================== */
'use strict';

// --------------------------------------------------------------------------
// 4. DYNAMIC 16x16 CANVAS COLOR EXTRACTOR (LIGHT & APPLE MUSIC DARK PALETTE)
// --------------------------------------------------------------------------
let currentLavaRgb = [
  [45, 66, 57],
  [28, 42, 36],
  [58, 82, 70],
  [20, 30, 26]
];
let lavaColorRaf = null;

// Cache en memoria de paletas extraídas por URL para evitar re-computar y dar 0ms de respuesta
const paletteCache = new Map();
let lastTrackPaletteCoverUrl = '';
let lastAlbumPaletteCoverUrl = '';

function animateLavaPaletteTo(targetRgbQuad) {
  if (lavaColorRaf) {
    cancelAnimationFrame(lavaColorRaf);
    lavaColorRaf = null;
  }
  // Aplicar una sola vez directamente sobre #npMeshBg (contain: strict) en vez de :root en un bucle de 60fps.
  // Evita 57 recálculos de estilo de todo el DOM y 57 re-rasterizados de gradiente de 1280x800 por canción.
  const meshEl = document.getElementById('npMeshBg') || root;
  for (let i = 0; i < 4; i++) {
    const c = targetRgbQuad[i];
    currentLavaRgb[i] = [c[0], c[1], c[2]];
    meshEl.style.setProperty(`--np-c${i + 1}`, `rgb(${c[0]}, ${c[1]}, ${c[2]})`);
  }
  if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor();
}

let lastCyncRgb = '';
let cyncThrottleTimer = null;

function syncCyncBulbColor(rgb) {
  if (!Array.isArray(rgb) || rgb.length < 3) return;
  const rgbKey = `${rgb[0]},${rgb[1]},${rgb[2]}`;
  if (rgbKey === lastCyncRgb) return;
  lastCyncRgb = rgbKey;

  clearTimeout(cyncThrottleTimer);
  cyncThrottleTimer = setTimeout(() => {
    const bridgeUrl = safeStorage.getItem('sp_cync_bridge_url') || (
      window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
        ? 'http://localhost:8088'
        : 'http://192.168.1.17:8088'
    );
    fetch(`${bridgeUrl}/color`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ r: rgb[0], g: rgb[1], b: rgb[2] })
    }).catch(() => {});
  }, 300);
}
window.syncCyncBulbColor = syncCyncBulbColor;

function applyExtractedPaletteData(palette, applyToLightBg = false) {
  if (!palette) return;

  if (!applyToLightBg) {
    // Aplicar al fondo dinámico Apple Music Now Playing (Lava Mesh)
    animateLavaPaletteTo(palette.lavaQuad);
    syncCyncBulbColor(palette.dom);
    return;
  }

  // Aplicar a la vista de detalle de Álbum / Artista
  if (state.activeScreen === 'album' && (state.selectedEntityId === 'liked_songs' || (liveCatalog.entities[state.selectedEntityId] && liveCatalog.entities[state.selectedEntityId].type === 'liked'))) {
    applyNeutralLikedTheme();
    return;
  }

  const { dom, sec, avgLum, bottomAvg } = palette;

  function saturateAndScale(rgb, satBoost, lumScale, minVal = 6, maxVal = 248) {
    const mean = (rgb[0] + rgb[1] + rgb[2]) / 3;
    const r = Math.min(maxVal, Math.max(minVal, Math.round((mean + (rgb[0] - mean) * satBoost) * lumScale)));
    const g = Math.min(maxVal, Math.max(minVal, Math.round((mean + (rgb[1] - mean) * satBoost) * lumScale)));
    const b = Math.min(maxVal, Math.max(minVal, Math.round((mean + (rgb[2] - mean) * satBoost) * lumScale)));
    return [r, g, b];
  }

  function blendRgb(a, b, t) {
    return [
      Math.round(a[0] * (1 - t) + b[0] * t),
      Math.round(a[1] * (1 - t) + b[1] * t),
      Math.round(a[2] * (1 - t) + b[2] * t)
    ];
  }

  function computeArtistPlayAccent(rgb) {
    const maxC = Math.max(rgb[0], rgb[1], rgb[2]);
    const minC = Math.min(rgb[0], rgb[1], rgb[2]);
    const chroma = maxC - minC;
    if (chroma < 26) {
      return { bg: '#ffffff', fg: '#0a0b0d' };
    }
    const mean = (rgb[0] + rgb[1] + rgb[2]) / 3;
    let r = mean + (rgb[0] - mean) * 1.65;
    let g = mean + (rgb[1] - mean) * 1.65;
    let b = mean + (rgb[2] - mean) * 1.65;
    const curLum = Math.max(1, 0.299 * r + 0.587 * g + 0.114 * b);
    const targetLum = 158;
    const factor = Math.min(2.6, Math.max(0.85, targetLum / curLum));
    r = Math.min(242, Math.max(36, Math.round(r * factor)));
    g = Math.min(242, Math.max(36, Math.round(g * factor)));
    b = Math.min(242, Math.max(36, Math.round(b * factor)));
    const finalLum = 0.299 * r + 0.587 * g + 0.114 * b;
    return {
      bg: `rgb(${r}, ${g}, ${b})`,
      fg: finalLum >= 122 ? '#0a0b0d' : '#ffffff'
    };
  }

  const isDarkTheme = document.body.classList.contains('theme-dark');
  const isArtistScreen = state.activeScreen === 'artist';

  if (isArtistScreen || isDarkTheme) {
    let topRgb, midRgb, botRgb;
    if (isArtistScreen) {
      // Apple Music iOS 26 Artist Tinting: blend bottom hero edge + dominant color for seamless melt
      const meltBase = Array.isArray(bottomAvg) ? blendRgb(dom, bottomAvg, 0.58) : dom;
      topRgb = saturateAndScale(meltBase, 1.48, 0.62, 18, 154);
      midRgb = saturateAndScale(dom, 1.46, 0.42, 14, 118);
      botRgb = saturateAndScale(sec, 1.38, 0.22, 8, 62);
      const accent = computeArtistPlayAccent(dom);
      root.style.setProperty('--artist-play-bg', accent.bg);
      root.style.setProperty('--artist-play-fg', accent.fg);
    } else {
      topRgb = saturateAndScale(dom, 1.55, 0.42, 14, 120);
      midRgb = saturateAndScale(dom, 1.40, 0.24, 10, 72);
      botRgb = saturateAndScale(sec, 1.25, 0.13, 6, 38);
    }

    root.style.setProperty('--album-bg-top', `rgb(${topRgb[0]}, ${topRgb[1]}, ${topRgb[2]})`);
    root.style.setProperty('--album-bg-mid', `rgb(${midRgb[0]}, ${midRgb[1]}, ${midRgb[2]})`);
    root.style.setProperty('--album-bg-bottom', `rgb(${botRgb[0]}, ${botRgb[1]}, ${botRgb[2]})`);

    root.style.setProperty('--album-fg-primary', '#ffffff');
    root.style.setProperty('--album-fg-secondary', 'rgba(255, 255, 255, 0.72)');
    root.style.setProperty('--album-fg-muted', 'rgba(255, 255, 255, 0.52)');
    root.style.setProperty('--album-hairline', 'rgba(255, 255, 255, 0.11)');
    root.style.setProperty('--album-play-bg', '#ffffff');
    root.style.setProperty('--album-play-fg', `rgb(${midRgb[0]}, ${midRgb[1]}, ${midRgb[2]})`);
    root.style.setProperty('--album-circle-bg', 'rgba(255, 255, 255, 0.16)');
    root.style.setProperty('--album-circle-fg', '#ffffff');
    root.style.setProperty('--album-row-hover', 'rgba(255, 255, 255, 0.09)');
    root.style.setProperty('--album-row-active', 'rgba(255, 255, 255, 0.16)');
    root.style.setProperty('--album-cover-shadow', 'rgba(0, 0, 0, 0.52)');

    if (state.activeScreen === 'album') {
      document.body.classList.add('album-dark-active');
      document.body.classList.remove('album-light-active');
    }
    if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor();
    if (typeof uiLog === 'function') {
      uiLog('TINT', `Applied ${isArtistScreen ? 'artist' : 'dark'} palette top=rgb(${topRgb.join(',')}) screen=${state.activeScreen}`);
    }
  } else {
    const isLightAlbum = avgLum >= 148;
    state.albumIsLight = isLightAlbum;

    if (!isLightAlbum) {
      const topRgb = saturateAndScale(dom, 1.55, 0.52, 10, 140);
      const midRgb = saturateAndScale(dom, 1.65, 0.38, 8, 110);
      const botRgb = saturateAndScale(sec, 1.50, 0.26, 6, 85);

      root.style.setProperty('--album-bg-top', `rgb(${topRgb[0]}, ${topRgb[1]}, ${topRgb[2]})`);
      root.style.setProperty('--album-bg-mid', `rgb(${midRgb[0]}, ${midRgb[1]}, ${midRgb[2]})`);
      root.style.setProperty('--album-bg-bottom', `rgb(${botRgb[0]}, ${botRgb[1]}, ${botRgb[2]})`);

      root.style.setProperty('--album-fg-primary', '#ffffff');
      root.style.setProperty('--album-fg-secondary', 'rgba(255, 255, 255, 0.72)');
      root.style.setProperty('--album-fg-muted', 'rgba(255, 255, 255, 0.52)');
      root.style.setProperty('--album-hairline', 'rgba(255, 255, 255, 0.11)');
      root.style.setProperty('--album-play-bg', '#ffffff');
      root.style.setProperty('--album-play-fg', `rgb(${midRgb[0]}, ${midRgb[1]}, ${midRgb[2]})`);
      root.style.setProperty('--album-circle-bg', 'rgba(255, 255, 255, 0.16)');
      root.style.setProperty('--album-circle-fg', '#ffffff');
      root.style.setProperty('--album-row-hover', 'rgba(255, 255, 255, 0.09)');
      root.style.setProperty('--album-row-active', 'rgba(255, 255, 255, 0.16)');
      root.style.setProperty('--album-cover-shadow', 'rgba(0, 0, 0, 0.48)');
    } else {
      const topRgb = saturateAndScale(dom, 1.35, 0.98, 60, 245);
      const midRgb = saturateAndScale(dom, 1.40, 0.92, 50, 238);
      const botRgb = saturateAndScale(sec, 1.30, 0.85, 45, 230);

      root.style.setProperty('--album-bg-top', `rgb(${topRgb[0]}, ${topRgb[1]}, ${topRgb[2]})`);
      root.style.setProperty('--album-bg-mid', `rgb(${midRgb[0]}, ${midRgb[1]}, ${midRgb[2]})`);
      root.style.setProperty('--album-bg-bottom', `rgb(${botRgb[0]}, ${botRgb[1]}, ${botRgb[2]})`);

      root.style.setProperty('--album-fg-primary', '#111214');
      root.style.setProperty('--album-fg-secondary', 'rgba(17, 18, 20, 0.70)');
      root.style.setProperty('--album-fg-muted', 'rgba(17, 18, 20, 0.52)');
      root.style.setProperty('--album-hairline', 'rgba(17, 18, 20, 0.10)');
      root.style.setProperty('--album-play-bg', '#111214');
      root.style.setProperty('--album-play-fg', `rgb(${topRgb[0]}, ${topRgb[1]}, ${topRgb[2]})`);
      root.style.setProperty('--album-circle-bg', 'rgba(17, 18, 20, 0.10)');
      root.style.setProperty('--album-circle-fg', '#111214');
      root.style.setProperty('--album-row-hover', 'rgba(17, 18, 20, 0.06)');
      root.style.setProperty('--album-row-active', 'rgba(17, 18, 20, 0.11)');
      root.style.setProperty('--album-cover-shadow', 'rgba(0, 0, 0, 0.24)');
    }

    if (state.activeScreen === 'album') {
      document.body.classList.toggle('album-dark-active', !isLightAlbum);
      document.body.classList.toggle('album-light-active', isLightAlbum);
    }
    if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor();
    if (typeof uiLog === 'function') {
      uiLog('TINT', `Applied ${isLightAlbum ? 'light' : 'dark'} palette dom=rgb(${dom.join(',')}) screen=${state.activeScreen}`);
    }
  }
}

let sharedPaletteCanvas = null;
let sharedPaletteCtx = null;

function computePaletteFromImageElement(img) {
  if (!sharedPaletteCanvas) {
    sharedPaletteCanvas = document.createElement('canvas');
    sharedPaletteCanvas.width = 16;
    sharedPaletteCanvas.height = 16;
    sharedPaletteCtx = sharedPaletteCanvas.getContext('2d', { willReadFrequently: true });
  }
  sharedPaletteCtx.drawImage(img, 0, 0, 16, 16);
  const d = sharedPaletteCtx.getImageData(0, 0, 16, 16).data;

  function sampleArea(x0, y0, w, h) {
    let r = 0, g = 0, b = 0, count = 0;
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        const i = (y * 16 + x) * 4;
        r += d[i];
        g += d[i + 1];
        b += d[i + 2];
        count++;
      }
    }
    return [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
  }

  const q1 = sampleArea(1, 1, 6, 6);
  const q2 = sampleArea(8, 1, 6, 6);
  const q3 = sampleArea(1, 8, 6, 6);
  const q4 = sampleArea(8, 8, 6, 6);
  const bottomAvg = sampleArea(1, 10, 14, 5);

  function toLavaRgbTuple(rgb, scale, sat = 1.85) {
    const avg = (rgb[0] + rgb[1] + rgb[2]) / 3;
    let r = (avg + (rgb[0] - avg) * sat) * scale;
    let g = (avg + (rgb[1] - avg) * sat) * scale;
    let b = (avg + (rgb[2] - avg) * sat) * scale;
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (lum < 34 && scale > 0.35) {
      const lift = 34 - lum;
      r += lift * 0.8;
      g += lift * 0.8;
      b += lift * 0.8;
    }
    r = Math.min(245, Math.max(14, Math.round(r)));
    g = Math.min(245, Math.max(14, Math.round(g)));
    b = Math.min(245, Math.max(14, Math.round(b)));
    return [r, g, b];
  }

  const lavaQuad = [
    toLavaRgbTuple(q1, 0.78, 1.95),
    toLavaRgbTuple(q2, 0.56, 1.80),
    toLavaRgbTuple(q3, 0.72, 1.90),
    toLavaRgbTuple(q4, 0.30, 1.65)
  ];

  const quads = [q1, q2, q3, q4];
  quads.sort((a, b) => {
    const satA = Math.max(a[0], a[1], a[2]) - Math.min(a[0], a[1], a[2]);
    const satB = Math.max(b[0], b[1], b[2]) - Math.min(b[0], b[1], b[2]);
    return satB - satA;
  });
  const dom = quads[0];
  const sec = quads[1] || quads[0];
  const avgLum = (
    (0.299 * q1[0] + 0.587 * q1[1] + 0.114 * q1[2]) +
    (0.299 * q2[0] + 0.587 * q2[1] + 0.114 * q2[2]) +
    (0.299 * q3[0] + 0.587 * q3[1] + 0.114 * q3[2]) +
    (0.299 * q4[0] + 0.587 * q4[1] + 0.114 * q4[2])
  ) / 4;

  return { lavaQuad, dom, sec, avgLum, bottomAvg };
}

function storePaletteInCache(primaryUrl, altUrls, paletteData) {
  if (!paletteData) return;
  if (primaryUrl) paletteCache.set(primaryUrl, paletteData);
  if (Array.isArray(altUrls)) {
    altUrls.forEach(u => {
      if (u && typeof u === 'string') paletteCache.set(u, paletteData);
    });
  }
}

function extractDynamicPaletteFromCover(imgUrl, applyToLightBg = false, altUrls = []) {
  if (!imgUrl || imgUrl.startsWith('data:image')) return false;

  if (applyToLightBg) {
    lastAlbumPaletteCoverUrl = imgUrl;
  } else {
    lastTrackPaletteCoverUrl = imgUrl;
  }

  // 1. Caché en memoria (0ms instantáneo)
  const candidates = [imgUrl, ...(Array.isArray(altUrls) ? altUrls : [])].filter(Boolean);
  for (const cand of candidates) {
    if (paletteCache.has(cand)) {
      const cached = paletteCache.get(cand);
      storePaletteInCache(imgUrl, altUrls, cached);
      if (typeof uiLog === 'function') uiLog('TINT', `Cache HIT 0ms (${cand.slice(-12)})`);
      applyExtractedPaletteData(cached, applyToLightBg);
      return true;
    }
  }

  // 2. Extracción síncrona en 0ms desde cualquier <img> ya decodificado en el DOM
  if (document.images) {
    for (let i = 0; i < document.images.length; i++) {
      const domImg = document.images[i];
      if (domImg && domImg.complete && domImg.naturalWidth > 0 && candidates.includes(domImg.src)) {
        try {
          const paletteData = computePaletteFromImageElement(domImg);
          storePaletteInCache(imgUrl, altUrls, paletteData);
          if (typeof uiLog === 'function') uiLog('TINT', `DOM SYNC 0ms (${domImg.src.slice(-12)})`);
          applyExtractedPaletteData(paletteData, applyToLightBg);
          return true;
        } catch (err) {
          // Si el <img> fue cacheado sin CORS previamente, continuará al paso 3 con ?cors=1
        }
      }
    }
  }

  // 3. Carga asíncrona con protección contra condición de carrera y bypass de caché sin CORS
  const startMs = performance.now();
  function loadWithCors(targetSrc, isRetry) {
    if (targetSrc && targetSrc.includes('lexicon-assets.spotifycdn.com')) {
      // CDN de Lexicon de Spotify no envía encabezados CORS Access-Control-Allow-Origin
      applyExtractedPaletteData(FALLBACK_DARK_PALETTE, applyToLightBg);
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = function () {
      try {
        const paletteData = computePaletteFromImageElement(img);
        storePaletteInCache(imgUrl, altUrls, paletteData);
        const dt = Math.round(performance.now() - startMs);
        // Solo aplicar si sigue siendo la portada activa solicitada
        const isStillCurrent = applyToLightBg
          ? (lastAlbumPaletteCoverUrl === imgUrl || candidates.includes(lastAlbumPaletteCoverUrl))
          : (lastTrackPaletteCoverUrl === imgUrl || candidates.includes(lastTrackPaletteCoverUrl));
        if (typeof uiLog === 'function') {
          uiLog('TINT', `Async load +${dt}ms (${imgUrl.slice(-12)}) active=${isStillCurrent}`);
        }
        if (isStillCurrent) {
          applyExtractedPaletteData(paletteData, applyToLightBg);
        }
      } catch (e) {
        if (!isRetry) {
          const sep = imgUrl.includes('?') ? '&' : '?';
          loadWithCors(`${imgUrl}${sep}cors=1`, true);
        }
      }
    };
    img.onerror = function () {
      if (!isRetry) {
        const sep = imgUrl.includes('?') ? '&' : '?';
        loadWithCors(`${imgUrl}${sep}cors=1`, true);
      } else if (typeof uiLog === 'function') {
        uiLog('ERR', `Tint image load failed: ${imgUrl.slice(-16)}`);
      }
    };
    img.src = targetSrc;
  }

  loadWithCors(imgUrl, false);
  return false;
}

function prewarmTrackPalette(imgUrl, altUrls = []) {
  if (!imgUrl || imgUrl.startsWith('data:image')) return;
  const candidates = [imgUrl, ...(Array.isArray(altUrls) ? altUrls : [])].filter(Boolean);
  for (const cand of candidates) {
    if (paletteCache.has(cand)) {
      storePaletteInCache(imgUrl, altUrls, paletteCache.get(cand));
      return;
    }
  }
  if (document.images) {
    for (let i = 0; i < document.images.length; i++) {
      const domImg = document.images[i];
      if (domImg && domImg.complete && domImg.naturalWidth > 0 && candidates.includes(domImg.src)) {
        try {
          const paletteData = computePaletteFromImageElement(domImg);
          storePaletteInCache(imgUrl, altUrls, paletteData);
          return;
        } catch (err) {}
      }
    }
  }
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = function () {
    try {
      const paletteData = computePaletteFromImageElement(img);
      storePaletteInCache(imgUrl, altUrls, paletteData);
    } catch (e) {}
  };
  img.src = imgUrl;
}

