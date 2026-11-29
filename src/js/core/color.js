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
    }).catch(() => { });
  }, 300);
}
window.syncCyncBulbColor = syncCyncBulbColor;

function applyExtractedPaletteData(palette, applyToLightBg = false) {
  if (!palette) return;

  if (!applyToLightBg) {
    // Aplicar al fondo dinámico Apple Music Now Playing (Lava Mesh + 0-blur pre-softened texture)
    animateLavaPaletteTo(palette.lavaQuad);
    if (palette.meshDataUrl) {
      const meshEl = document.getElementById('npMeshBg');
      if (meshEl && meshEl.style) {
        meshEl.style.setProperty('--np-mesh-img', `url("${palette.meshDataUrl}")`);
      }
    }
    syncCyncBulbColor(palette.dom);
    return;
  }

  // Aplicar a la vista de detalle de Álbum / Artista
  if (state.activeScreen === 'album' && (state.selectedEntityId === 'liked_songs' || (liveCatalog.entities[state.selectedEntityId] && liveCatalog.entities[state.selectedEntityId].type === 'liked'))) {
    applyNeutralLikedTheme();
    return;
  }

  const { dom, sec, avgLum, bottomAvg, edgeBg } = palette;

  function saturateAndScale(rgb, satBoost, lumScale, minVal = 6, maxVal = 248) {
    const mean = (rgb[0] + rgb[1] + rgb[2]) / 3;
    const r = Math.min(maxVal, Math.max(minVal, Math.round((mean + (rgb[0] - mean) * satBoost) * lumScale)));
    const g = Math.min(maxVal, Math.max(minVal, Math.round((mean + (rgb[1] - mean) * satBoost) * lumScale)));
    const b = Math.min(maxVal, Math.max(minVal, Math.round((mean + (rgb[2] - mean) * satBoost) * lumScale)));
    return [r, g, b];
  }

  function scaleRgb(rgb, factor) {
    return [
      Math.max(0, Math.min(255, Math.round(rgb[0] * factor))),
      Math.max(0, Math.min(255, Math.round(rgb[1] * factor))),
      Math.max(0, Math.min(255, Math.round(rgb[2] * factor)))
    ];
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

  const isArtistScreen = state.activeScreen === 'artist';

  if (isArtistScreen) {
    // Apple Music iOS 26 Artist Tinting: blend bottom hero edge + dominant color for seamless melt
    const meltBase = Array.isArray(bottomAvg) ? blendRgb(dom, bottomAvg, 0.58) : dom;
    const topRgb = saturateAndScale(meltBase, 1.48, 0.62, 18, 154);
    const midRgb = saturateAndScale(dom, 1.46, 0.42, 14, 118);
    const botRgb = saturateAndScale(sec, 1.38, 0.22, 8, 62);
    const accent = computeArtistPlayAccent(dom);
    root.style.setProperty('--artist-play-bg', accent.bg);
    root.style.setProperty('--artist-play-fg', accent.fg);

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

    if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor();
    if (typeof uiLog === 'function') {
      uiLog('TINT', `Applied artist palette top=rgb(${topRgb.join(',')})`);
    }
  } else {
    // Apple Music Album Tinting Pattern (0ms): edge-dominant cover color + 1.0 -> 0.74 -> 0.46 (dark) / 1.0 -> 0.94 -> 0.86 (light)
    const baseBg = Array.isArray(edgeBg) ? edgeBg : dom;
    const bgLum = 0.299 * baseBg[0] + 0.587 * baseBg[1] + 0.114 * baseBg[2];
    const isLightAlbum = bgLum > 148;
    state.albumIsLight = isLightAlbum;

    if (!isLightAlbum) {
      const topRgb = saturateAndScale(baseBg, 1.18, 0.96, 14, 186);
      const midRgb = scaleRgb(topRgb, 0.74);
      const botRgb = scaleRgb(topRgb, 0.46);

      root.style.setProperty('--album-bg-top', `rgb(${topRgb[0]}, ${topRgb[1]}, ${topRgb[2]})`);
      root.style.setProperty('--album-bg-mid', `rgb(${midRgb[0]}, ${midRgb[1]}, ${midRgb[2]})`);
      root.style.setProperty('--album-bg-bottom', `rgb(${botRgb[0]}, ${botRgb[1]}, ${botRgb[2]})`);

      root.style.setProperty('--album-fg-primary', '#ffffff');
      root.style.setProperty('--album-fg-secondary', 'rgba(255, 255, 255, 0.74)');
      root.style.setProperty('--album-fg-muted', 'rgba(255, 255, 255, 0.54)');
      root.style.setProperty('--album-hairline', 'rgba(255, 255, 255, 0.11)');
      root.style.setProperty('--album-play-bg', '#ffffff');
      root.style.setProperty('--album-play-fg', `rgb(${midRgb[0]}, ${midRgb[1]}, ${midRgb[2]})`);
      root.style.setProperty('--album-circle-bg', 'rgba(255, 255, 255, 0.16)');
      root.style.setProperty('--album-circle-fg', '#ffffff');
      root.style.setProperty('--album-row-hover', 'rgba(255, 255, 255, 0.09)');
      root.style.setProperty('--album-row-active', 'rgba(255, 255, 255, 0.16)');
      root.style.setProperty('--album-cover-shadow', 'rgba(0, 0, 0, 0.50)');
    } else {
      const topRgb = saturateAndScale(baseBg, 1.08, 1.0, 20, 248);
      const midRgb = scaleRgb(topRgb, 0.94);
      const botRgb = scaleRgb(topRgb, 0.86);

      root.style.setProperty('--album-bg-top', `rgb(${topRgb[0]}, ${topRgb[1]}, ${topRgb[2]})`);
      root.style.setProperty('--album-bg-mid', `rgb(${midRgb[0]}, ${midRgb[1]}, ${midRgb[2]})`);
      root.style.setProperty('--album-bg-bottom', `rgb(${botRgb[0]}, ${botRgb[1]}, ${botRgb[2]})`);

      root.style.setProperty('--album-fg-primary', '#111214');
      root.style.setProperty('--album-fg-secondary', 'rgba(17, 18, 20, 0.72)');
      root.style.setProperty('--album-fg-muted', 'rgba(17, 18, 20, 0.54)');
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
      uiLog('TINT', `Applied Apple-style ${isLightAlbum ? 'light' : 'dark'} album palette edge=rgb(${baseBg.join(',')})`);
    }
  }
}

let sharedPaletteCanvas = null;
let sharedPaletteCtx = null;
let sharedMeshCanvas = null;
let sharedMeshCtx = null;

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

  // Apple Music style edge-dominant background histogram (weights bottom & side edges for seamless cover melt)
  const edgeBuckets = new Map();
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const isBottom = y >= 13;
      const isTop = y <= 1;
      const isSide = x <= 1 || x >= 14;
      if (!isBottom && !isTop && !isSide) continue;
      const i = (y * 16 + x) * 4;
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      const w = isBottom ? 2.2 : (isSide ? 1.25 : 0.9);
      let entry = edgeBuckets.get(key);
      if (!entry) {
        entry = { w: 0, r: 0, g: 0, b: 0 };
        edgeBuckets.set(key, entry);
      }
      entry.w += w;
      entry.r += r * w;
      entry.g += g * w;
      entry.b += b * w;
    }
  }
  let bestBucket = null;
  let bestScore = -1;
  edgeBuckets.forEach((b) => {
    const ar = b.r / b.w;
    const ag = b.g / b.w;
    const ab = b.b / b.w;
    const chroma = Math.max(ar, ag, ab) - Math.min(ar, ag, ab);
    const score = b.w * (chroma >= 24 ? 1.25 : 1.0);
    if (score > bestScore) {
      bestScore = score;
      bestBucket = [Math.round(ar), Math.round(ag), Math.round(ab)];
    }
  });
  const edgeBg = bestBucket || bottomAvg;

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

  // Pre-softened 12x12 canvas texture for 0-blur GPU-safe rotating Liquid Mesh in Landscape Lyrics
  let meshDataUrl = '';
  try {
    if (!sharedMeshCanvas) {
      sharedMeshCanvas = document.createElement('canvas');
      sharedMeshCanvas.width = 12;
      sharedMeshCanvas.height = 12;
      sharedMeshCtx = sharedMeshCanvas.getContext('2d');
    }
    if (sharedMeshCtx) {
      sharedMeshCtx.imageSmoothingEnabled = true;
      sharedMeshCtx.clearRect(0, 0, 12, 12);
      sharedMeshCtx.drawImage(sharedPaletteCanvas, 0, 0, 12, 12);
      // Darken & slightly boost contrast so white synced lyrics always pop cleanly without CSS filter:blur
      sharedMeshCtx.fillStyle = 'rgba(8, 10, 14, 0.34)';
      sharedMeshCtx.fillRect(0, 0, 12, 12);
      meshDataUrl = sharedMeshCanvas.toDataURL('image/jpeg', 0.82);
    }
  } catch (_) { }

  return { lavaQuad, dom, sec, avgLum, bottomAvg, edgeBg, meshDataUrl };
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
        } catch (err) { }
      }
    }
  }
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = function () {
    try {
      const paletteData = computePaletteFromImageElement(img);
      storePaletteInCache(imgUrl, altUrls, paletteData);
    } catch (e) { }
  };
  img.src = imgUrl;
}

