/* ==========================================================================
   SERVICE: Apple Music Motion Artwork (Direct H.264 MP4 via Cloudflare Worker)
   - Zero external libraries (native HTML5 <video>)
   - 7-day localStorage + in-memory cache per normalized (artist::album)
   - Automatically serves 3:4 tall video in Mobile Portrait & 1:1 in Landscape
   - Automatic pause on song pause, overlay close, or tab hidden (0 GPU waste)
   ========================================================================== */
'use strict';

const MotionArtwork = (() => {
  const WORKER_URL = 'https://spotiecho-artwork.medinajhonatan02.workers.dev';
  const STORAGE_KEY = 'sp_motion_artwork_cache_v10';
  const LOGO_STORAGE_KEY = 'sp_artist_logo_cache_v1';
  const ARTIST_VIDEO_STORAGE_KEY = 'sp_artist_video_cache_v3';
  const HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;    // 7 days
  const MISS_TTL_MS = 6 * 60 * 60 * 1000;        // 6 hours
  const LOGO_HIT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
  const LOGO_MISS_TTL_MS = 24 * 60 * 60 * 1000;  // 24 hours
  const MAX_CACHE_ENTRIES = 120;

  let cacheMap = loadCache(STORAGE_KEY);
  let logoCacheMap = loadCache(LOGO_STORAGE_KEY);
  let artistVideoCacheMap = loadCache(ARTIST_VIDEO_STORAGE_KEY);
  const inFlight = new Map();
  const logoInFlight = new Map();
  const artistVideoInFlight = new Map();

  let npRequestSeq = 0;
  let npCurrentKey = '';
  let npCurrentData = null;

  let albumRequestSeq = 0;
  let albumCurrentKey = '';
  let albumCurrentData = null;

  let artistLogoSeq = 0;
  let artistVideoSeq = 0;
  let artistVideoCurrentKey = '';
  let artistVideoCurrentData = null;

  function normalize(str) {
    return String(str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\([^)]*(deluxe|edition|remaster|expanded|anniversary|version|bonus|explicit)[^)]*\)/gi, '')
      .replace(/\[[^\]]*(deluxe|edition|remaster|expanded|anniversary|version|bonus|explicit)[^\]]*\]/gi, '')
      .replace(/[^a-z0-9 ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function primaryArtist(artistStr) {
    return String(artistStr || '').split(',')[0].trim();
  }

  function getEditorialLang() {
    const raw = (typeof state !== 'undefined' && state && state.appLanguage)
      ? String(state.appLanguage).trim()
      : 'es-MX';
    return /^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(raw) ? raw : 'es-MX';
  }

  function makeKey(artist, album) {
    const a = normalize(primaryArtist(artist));
    const b = normalize(album);
    if (!b) return '';
    return `${getEditorialLang().toLowerCase()}::${a}::${b}`;
  }

  function loadCache(storageKey = STORAGE_KEY) {
    try {
      const raw = (typeof safeStorage !== 'undefined') ? safeStorage.getItem(storageKey) : null;
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function saveCache(map = cacheMap, storageKey = STORAGE_KEY) {
    try {
      const keys = Object.keys(map);
      if (keys.length > MAX_CACHE_ENTRIES) {
        keys.sort((a, b) => (map[a].ts || 0) - (map[b].ts || 0));
        const toDelete = keys.length - MAX_CACHE_ENTRIES;
        for (let i = 0; i < toDelete; i++) {
          delete map[keys[i]];
        }
      }
      if (typeof safeStorage !== 'undefined') {
        safeStorage.setItem(storageKey, JSON.stringify(map));
      }
    } catch (_) { }
  }

  function getCached(key) {
    if (!key || !cacheMap[key]) return null;
    const entry = cacheMap[key];
    const ttl = entry.hasMotion ? HIT_TTL_MS : MISS_TTL_MS;
    if (Date.now() - (entry.ts || 0) > ttl) {
      delete cacheMap[key];
      return null;
    }
    return entry;
  }

  async function searchItunesDirect(term) {
    const q = String(term || '').trim();
    if (!q) return [];
    try {
      const res = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=album&limit=8`);
      if (!res.ok) return [];
      const json = await res.json();
      return Array.isArray(json.results) ? json.results : [];
    } catch (_) {
      return [];
    }
  }

  const artistDiscographyCache = new Map();

  async function lookupByUpc(upc) {
    const cleanUpc = String(upc || '').replace(/[^0-9]/g, '').trim();
    if (!cleanUpc) return [];
    try {
      const res = await fetch(`https://itunes.apple.com/lookup?upc=${encodeURIComponent(cleanUpc)}`);
      if (!res.ok) return [];
      const json = await res.json();
      return (json.results || []).filter((x) => x.wrapperType === 'collection' && x.collectionViewUrl);
    } catch (_) {
      return [];
    }
  }

  async function lookupArtistAlbumsByName(artistName) {
    const cleanArt = primaryArtist(artistName);
    const normArt = normalize(cleanArt);
    if (!normArt) return [];
    if (artistDiscographyCache.has(normArt)) return artistDiscographyCache.get(normArt);

    try {
      const aRes = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(cleanArt)}&entity=musicArtist&limit=5`);
      if (!aRes.ok) return [];
      const aJson = await aRes.json();
      const artists = Array.isArray(aJson.results) ? aJson.results : [];
      const match = artists.find((x) => normalize(x.artistName) === normArt)
        || artists.find((x) => normalize(x.artistName).includes(normArt) || normArt.includes(normalize(x.artistName)))
        || artists[0];
      if (!match || !match.artistId) return [];

      const lRes = await fetch(`https://itunes.apple.com/lookup?id=${match.artistId}&entity=album&limit=150`);
      if (!lRes.ok) return [];
      const lJson = await lRes.json();
      const albums = (lJson.results || []).filter((x) => x.wrapperType === 'collection' && x.collectionViewUrl);
      artistDiscographyCache.set(normArt, albums);
      return albums;
    } catch (_) {
      return [];
    }
  }

  function filterByArtistAndAlbumMatch(list, normArt, normAlb) {
    return list.filter((r) => {
      const rArt = normalize(r.artistName);
      const rAlb = normalize(r.collectionName);
      const artOk = !normArt || rArt === normArt || rArt.includes(normArt) || normArt.includes(rArt);
      const albOk = !normAlb || rAlb === normAlb || rAlb.includes(normAlb) || normAlb.includes(rAlb);
      return artOk && albOk;
    });
  }

  function scoreCandidate(r, normArt, normAlb) {
    let score = 0;
    const rawAlb = String(r.collectionName || '').toLowerCase();
    const rAlb = normalize(r.collectionName);
    const rArt = normalize(r.artistName);

    if (normAlb && rAlb === normAlb) score += 10;
    else if (normAlb && (rAlb.includes(normAlb) || normAlb.includes(rAlb))) score += 5;

    if (normArt && rArt === normArt) score += 7;
    else if (normArt && (rArt.includes(normArt) || normArt.includes(rArt))) score += 3;

    // Apple attaches animated motion artwork primarily to the main explicit edition
    if (r.collectionExplicitness === 'explicit') score += 4;
    else if (r.collectionExplicitness === 'cleaned') score -= 1;

    // Penalize unrelated derivative editions unless explicitly requested in album title
    if (/\b(remix|rework|instrumental|karaoke|lofi|piano|violin|tribute|commentary)\b/i.test(rawAlb) && !/\b(remix|instrumental|lofi|piano)\b/i.test(normAlb)) {
      score -= 8;
    }
    return score;
  }

  async function findCandidateAppleUrls(artist, album, upc = null) {
    const cleanArt = primaryArtist(artist);
    const normArt = normalize(cleanArt);
    const normAlb = normalize(album);

    const candidates = [];
    const seen = new Set();
    const pushUrl = (u) => {
      if (!u) return;
      const clean = u.split('?')[0];
      if (!seen.has(clean)) {
        seen.add(clean);
        candidates.push(clean);
      }
    };

    // Tier 1: Exact deterministic UPC barcode lookup (when Spotify provides external_ids.upc)
    if (upc) {
      const upcHits = await lookupByUpc(upc);
      upcHits
        .sort((a, b) => scoreCandidate(b, normArt, normAlb) - scoreCandidate(a, normArt, normAlb))
        .forEach((h) => pushUrl(h.collectionViewUrl));
    }

    // Tier 2: Official artist discography lookup (10/10 accuracy on explicit albums like Bad Bunny, Olivia Rodrigo, SZA, Gorillaz)
    let results = [];
    if (cleanArt && normAlb) {
      const discography = await lookupArtistAlbumsByName(cleanArt);
      results = discography.filter((x) => {
        const n = normalize(x.collectionName);
        return n === normAlb || n.includes(normAlb) || normAlb.includes(n);
      });
    }

    // Tier 3: Strict Artist + Album search fallback (soundtracks / multi-artist compilations)
    if (results.length === 0) {
      results = filterByArtistAndAlbumMatch(await searchItunesDirect(`${cleanArt} ${album}`), normArt, normAlb);
    }
    if (results.length === 0 && normAlb) {
      const shortAlb = normAlb.split(' ').slice(0, 4).join(' ');
      results = filterByArtistAndAlbumMatch(await searchItunesDirect(`${cleanArt} ${shortAlb}`), normArt, normAlb);
    }
    if (results.length === 0 && album) {
      results = filterByArtistAndAlbumMatch(await searchItunesDirect(album), normArt, normAlb);
    }

    // Rank all matched editions (exact title + explicit edition first) and queue top candidates
    if (results.length > 0) {
      results
        .slice()
        .sort((a, b) => scoreCandidate(b, normArt, normAlb) - scoreCandidate(a, normArt, normAlb))
        .slice(0, 3)
        .forEach((r) => pushUrl(r.collectionViewUrl));
    }

    return candidates.slice(0, 3);
  }

  async function fetchMotionData(artist, album, upc = null) {
    const key = makeKey(artist, album);
    if (!key) return null;

    const cached = getCached(key);
    if (cached && (cached.hasMotion || !upc)) return cached;

    if (inFlight.has(key)) return inFlight.get(key);

    const promise = (async () => {
      try {
        const candidateUrls = await findCandidateAppleUrls(artist, album, upc);
        let entry = {
          ts: Date.now(),
          hasMotion: false,
          tallUrl: null,
          squareUrl: null,
          wideUrl: null,
          audioBadges: null,
          editorialNote: null,
          colors: null
        };

        const lang = getEditorialLang();
        for (const appleUrl of candidateUrls) {
          const res = await fetch(`${WORKER_URL}/?url=${encodeURIComponent(appleUrl)}&lang=${encodeURIComponent(lang)}`);
          if (!res.ok) continue;
          const json = await res.json();
          if (json && json.found) {
            if (!entry.audioBadges && json.audioBadges) entry.audioBadges = json.audioBadges;
            if (!entry.editorialNote && json.editorialNote) entry.editorialNote = json.editorialNote;
            if (!entry.colors && json.colors && json.colors.bgColor) entry.colors = json.colors;
            if (json.hasMotion && (json.tallUrl || json.squareUrl || json.wideUrl)) {
              entry.hasMotion = true;
              entry.tallUrl = json.tallUrl || null;
              entry.squareUrl = json.squareUrl || null;
              entry.wideUrl = json.wideUrl || null;
              break;
            }
          }
        }

        cacheMap[key] = entry;
        saveCache(cacheMap, STORAGE_KEY);
        return entry;
      } catch (err) {
        return null;
      } finally {
        inFlight.delete(key);
      }
    })();

    inFlight.set(key, promise);
    return promise;
  }

  function isEnabled() {
    if (typeof state === 'undefined' || state.motionArtworkEnabled === false) return false;
    // Automatically respect Android/browser Data Saver mode so animated videos never burn metered data
    try {
      const conn = (typeof navigator !== 'undefined') ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection) : null;
      if (conn && conn.saveData === true) return false;
    } catch (_) { }
    return true;
  }

  function pickVariantUrl(data, mode) {
    if (!data || !data.hasMotion) return null;
    if (mode === true || mode === 'tall') {
      return data.tallUrl || data.squareUrl || data.wideUrl || null;
    }
    if (mode === 'wide') {
      return data.wideUrl || data.squareUrl || data.tallUrl || null;
    }
    return data.squareUrl || data.wideUrl || data.tallUrl || null;
  }

  function setStageMotionFlag(videoEl, active, variantKind = '') {
    if (!videoEl) return;
    const isActive = Boolean(active);
    const isWide = isActive && variantKind === 'wide';
    if (videoEl.id === 'npCoverVideo') {
      const stage = document.getElementById('npCoverStage');
      const grid = document.querySelector('.np-main-grid');
      if (stage) {
        stage.classList.toggle('has-motion-artwork', isActive);
        stage.classList.toggle('has-wide-motion', isWide);
      }
      if (grid) {
        grid.classList.toggle('has-motion-artwork', isActive);
        grid.classList.toggle('has-wide-motion', isWide);
      }
    } else if (videoEl.id === 'albumHeroVideo') {
      const media = videoEl.closest('.album-hero-media');
      const view = document.getElementById('view-album');
      if (media) media.classList.toggle('has-motion-artwork', isActive);
      if (view) view.classList.toggle('has-motion-artwork', isActive);
    } else if (videoEl.id === 'artistHeroVideo') {
      const media = videoEl.closest('.artist-hero-media');
      const view = document.getElementById('view-artist');
      if (media) {
        media.classList.toggle('has-motion-artwork', isActive);
        media.classList.toggle('has-wide-motion', isWide);
      }
      if (view) {
        view.classList.toggle('has-motion-artwork', isActive);
        view.classList.toggle('has-wide-motion', isWide);
      }
    }
  }

  function bindVideoSource(videoEl, mp4Url, shouldPlayFn, variantKind = '') {
    if (!videoEl) return;
    if (!mp4Url) {
      clearVideo(videoEl);
      return;
    }

    const wantPlay = typeof shouldPlayFn === 'function' ? Boolean(shouldPlayFn()) : Boolean(shouldPlayFn);
    videoEl.dataset.variantKind = variantKind || '';

    if (videoEl.dataset.activeSrc === mp4Url) {
      if (videoEl.readyState >= 2) {
        videoEl.classList.add('is-ready');
        setStageMotionFlag(videoEl, true, variantKind);
      }
      if (wantPlay) {
        videoEl.play().catch(() => { });
      } else {
        videoEl.pause();
      }
      return;
    }

    videoEl.classList.remove('is-ready');
    setStageMotionFlag(videoEl, false, '');
    videoEl.dataset.activeSrc = mp4Url;
    videoEl.muted = true;
    videoEl.defaultMuted = true;
    videoEl.loop = true;
    videoEl.playsInline = true;
    videoEl.setAttribute('muted', '');
    videoEl.setAttribute('playsinline', '');
    videoEl.src = mp4Url;

    const onReady = () => {
      if (videoEl.dataset.activeSrc !== mp4Url) return;
      videoEl.classList.add('is-ready');
      setStageMotionFlag(videoEl, true, videoEl.dataset.variantKind || '');
      const playNow = typeof shouldPlayFn === 'function' ? Boolean(shouldPlayFn()) : Boolean(shouldPlayFn);
      if (playNow) {
        videoEl.play().catch(() => { });
      } else {
        videoEl.pause();
      }
    };

    videoEl.onloadeddata = onReady;
    videoEl.oncanplay = onReady;
    videoEl.onerror = () => {
      if (videoEl.dataset.activeSrc === mp4Url) {
        clearVideo(videoEl);
      }
    };
    videoEl.load();
  }

  function clearVideo(videoEl) {
    if (!videoEl) return;
    videoEl.classList.remove('is-ready');
    setStageMotionFlag(videoEl, false);
    videoEl.onloadeddata = null;
    videoEl.oncanplay = null;
    videoEl.onerror = null;
    try { videoEl.pause(); } catch (_) { }
    if (videoEl.dataset.activeSrc) {
      delete videoEl.dataset.activeSrc;
      videoEl.removeAttribute('src');
      try { videoEl.load(); } catch (_) { }
    }
  }

  function hexToRgb(hex) {
    if (!hex || typeof hex !== 'string') return null;
    const clean = hex.replace('#', '').trim();
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16)
    ];
  }

  function rgbLum(rgb) {
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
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
      Math.round(a[0] + (b[0] - a[0]) * t),
      Math.round(a[1] + (b[1] - a[1]) * t),
      Math.round(a[2] + (b[2] - a[2]) * t)
    ];
  }

  function clampForDarkMesh(rgb, maxLum) {
    const l = rgbLum(rgb);
    if (l <= maxLum) return rgb;
    const ratio = maxLum / Math.max(1, l);
    return scaleRgb(rgb, ratio);
  }

  // Apply Apple Music's official calibrated palette to Album Detail (color.js remains 0ms fallback)
  function applyAppleAlbumTheme(colors) {
    if (!colors || !colors.bgColor) return;
    if (typeof state === 'undefined' || state.activeScreen !== 'album') return;
    const bg = hexToRgb(colors.bgColor);
    if (!bg) return;

    const rootEl = document.documentElement;
    const lum = rgbLum(bg);
    const isLight = lum > 148;

    document.body.classList.toggle('album-light-active', isLight);
    document.body.classList.toggle('album-dark-active', !isLight);

    if (isLight) {
      const topRgb = bg;
      const midRgb = scaleRgb(bg, 0.94);
      const botRgb = scaleRgb(bg, 0.86);
      rootEl.style.setProperty('--album-bg-top', `rgb(${topRgb[0]}, ${topRgb[1]}, ${topRgb[2]})`);
      rootEl.style.setProperty('--album-bg-mid', `rgb(${midRgb[0]}, ${midRgb[1]}, ${midRgb[2]})`);
      rootEl.style.setProperty('--album-bg-bottom', `rgb(${botRgb[0]}, ${botRgb[1]}, ${botRgb[2]})`);
      rootEl.style.setProperty('--album-fg-primary', '#111214');
      rootEl.style.setProperty('--album-fg-secondary', 'rgba(17, 18, 20, 0.72)');
      rootEl.style.setProperty('--album-fg-muted', 'rgba(17, 18, 20, 0.54)');
      rootEl.style.setProperty('--album-hairline', 'rgba(17, 18, 20, 0.10)');
      rootEl.style.setProperty('--album-play-bg', '#111214');
      rootEl.style.setProperty('--album-play-fg', `rgb(${topRgb[0]}, ${topRgb[1]}, ${topRgb[2]})`);
      rootEl.style.setProperty('--album-circle-bg', 'rgba(17, 18, 20, 0.10)');
      rootEl.style.setProperty('--album-circle-fg', '#111214');
      rootEl.style.setProperty('--album-row-hover', 'rgba(17, 18, 20, 0.06)');
      rootEl.style.setProperty('--album-row-active', 'rgba(17, 18, 20, 0.11)');
      rootEl.style.setProperty('--album-cover-shadow', 'rgba(0, 0, 0, 0.24)');
    } else {
      const topRgb = bg;
      const midRgb = scaleRgb(bg, 0.74);
      const botRgb = scaleRgb(bg, 0.46);
      rootEl.style.setProperty('--album-bg-top', `rgb(${topRgb[0]}, ${topRgb[1]}, ${topRgb[2]})`);
      rootEl.style.setProperty('--album-bg-mid', `rgb(${midRgb[0]}, ${midRgb[1]}, ${midRgb[2]})`);
      rootEl.style.setProperty('--album-bg-bottom', `rgb(${botRgb[0]}, ${botRgb[1]}, ${botRgb[2]})`);
      rootEl.style.setProperty('--album-fg-primary', '#ffffff');
      rootEl.style.setProperty('--album-fg-secondary', 'rgba(255, 255, 255, 0.74)');
      rootEl.style.setProperty('--album-fg-muted', 'rgba(255, 255, 255, 0.54)');
      rootEl.style.setProperty('--album-hairline', 'rgba(255, 255, 255, 0.11)');
      rootEl.style.setProperty('--album-play-bg', '#ffffff');
      rootEl.style.setProperty('--album-play-fg', `rgb(${midRgb[0]}, ${midRgb[1]}, ${midRgb[2]})`);
      rootEl.style.setProperty('--album-circle-bg', 'rgba(255, 255, 255, 0.16)');
      rootEl.style.setProperty('--album-circle-fg', '#ffffff');
      rootEl.style.setProperty('--album-row-hover', 'rgba(255, 255, 255, 0.09)');
      rootEl.style.setProperty('--album-row-active', 'rgba(255, 255, 255, 0.16)');
      rootEl.style.setProperty('--album-cover-shadow', 'rgba(0, 0, 0, 0.50)');
    }
    if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor();
  }

  // Apply Apple Music's calibrated hues to Now Playing dark liquid mesh (keeps white lyrics high-contrast)
  function applyAppleNowPlayingMesh(colors) {
    if (!colors || !colors.bgColor) return;
    const meshEl = document.getElementById('npMeshBg');
    if (!meshEl) return;

    const bg = hexToRgb(colors.bgColor);
    if (!bg) return;
    const t2 = hexToRgb(colors.textColor2) || hexToRgb(colors.textColor3) || scaleRgb(bg, 1.35);
    const t3 = hexToRgb(colors.textColor3) || hexToRgb(colors.textColor4) || scaleRgb(bg, 0.72);

    const c1 = clampForDarkMesh(bg, 98);
    const c2 = clampForDarkMesh(scaleRgb(bg, 0.55), 54);
    const c3 = clampForDarkMesh(blendRgb(bg, t2, 0.52), 92);
    const c4 = clampForDarkMesh(blendRgb(scaleRgb(bg, 0.42), t3, 0.30), 42);

    const palette = [c1, c2, c3, c4];
    for (let i = 0; i < 4; i++) {
      meshEl.style.setProperty(`--np-c${i + 1}`, `rgb(${palette[i][0]}, ${palette[i][1]}, ${palette[i][2]})`);
    }
    if (typeof syncSystemBarsColor === 'function') syncSystemBarsColor();
  }

  function shouldNowPlayingPlay() {
    if (!isEnabled()) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof state === 'undefined' || !state.isNowPlayingOpen || !state.isPlaying) return false;
    const isMobilePortrait = (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait());
    if (isMobilePortrait && state.nowPlayingMode !== 'centered') return false;
    return true;
  }

  function syncNowPlayingPlayback() {
    const videoEl = document.getElementById('npCoverVideo');
    if (!videoEl) return;

    if (!isEnabled()) {
      clearVideo(videoEl);
      return;
    }

    if (npCurrentData && npCurrentData.hasMotion) {
      const isMobilePortrait = (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait());
      const isCenteredLandscape = !isMobilePortrait && typeof state !== 'undefined' && state.nowPlayingMode === 'centered';
      const useWideCinema = Boolean(isCenteredLandscape && npCurrentData.wideUrl);
      const mode = isMobilePortrait ? 'tall' : (useWideCinema ? 'wide' : 'square');
      const url = pickVariantUrl(npCurrentData, mode);
      bindVideoSource(videoEl, url, shouldNowPlayingPlay, useWideCinema ? 'wide' : mode);
    } else if (videoEl.dataset.activeSrc) {
      clearVideo(videoEl);
    }
  }

  async function syncNowPlaying(artist, album) {
    const videoEl = document.getElementById('npCoverVideo');
    if (!videoEl) return;

    if (!isEnabled() || !album) {
      npCurrentKey = '';
      npCurrentData = null;
      clearVideo(videoEl);
      return;
    }

    const key = makeKey(artist, album);
    if (!key) {
      npCurrentKey = '';
      npCurrentData = null;
      clearVideo(videoEl);
      return;
    }

    if (key === npCurrentKey && npCurrentData) {
      syncNowPlayingPlayback();
      return;
    }

    npCurrentKey = key;
    npCurrentData = null;
    clearVideo(videoEl);

    const seq = ++npRequestSeq;
    const data = await fetchMotionData(artist, album);
    if (seq !== npRequestSeq || key !== npCurrentKey) return;

    npCurrentData = data;
    // Keep our own color.js tint for Now Playing; Apple's liquid mesh runs in Lyrics mode
    syncNowPlayingPlayback();
  }

  function shouldAlbumHeroPlay() {
    if (!isEnabled()) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof state === 'undefined' || state.activeScreen !== 'album' || state.isNowPlayingOpen) return false;
    return true;
  }

  function syncAlbumPlayback() {
    const videoEl = document.getElementById('albumHeroVideo');
    if (!videoEl) return;

    if (!isEnabled() || typeof state === 'undefined' || state.activeScreen !== 'album') {
      clearVideo(videoEl);
      return;
    }

    if (albumCurrentData && albumCurrentData.hasMotion) {
      const preferTall = (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait());
      const url = pickVariantUrl(albumCurrentData, preferTall);
      bindVideoSource(videoEl, url, shouldAlbumHeroPlay);
    } else {
      clearVideo(videoEl);
    }
  }

  let currentAlbumEditorialNote = '';

  function closeAlbumEditorialSheet() {
    const sheet = document.getElementById('albumEditorialSheet');
    if (sheet) sheet.classList.remove('open');
  }

  function openAlbumEditorialSheet() {
    if (!currentAlbumEditorialNote) return;
    const sheet = document.getElementById('albumEditorialSheet');
    if (!sheet) return;
    const coverEl = document.getElementById('albumEditorialSheetCover');
    const titleEl = document.getElementById('albumEditorialSheetTitle');
    const artistEl = document.getElementById('albumEditorialSheetArtist');
    const textEl = document.getElementById('albumEditorialSheetText');

    const srcCover = document.getElementById('albumDetailCover');
    const srcTitle = document.getElementById('albumDetailTitle');
    const srcArtist = document.getElementById('albumDetailArtist');

    if (coverEl && srcCover && srcCover.src) coverEl.src = srcCover.src;
    if (titleEl && srcTitle) titleEl.textContent = srcTitle.textContent || 'Álbum';
    if (artistEl && srcArtist) artistEl.textContent = srcArtist.textContent || '';
    if (textEl) textEl.textContent = currentAlbumEditorialNote;

    sheet.classList.add('open');
  }

  function renderAlbumEditorialUI(data, instant = false) {
    const note = (data && data.editorialNote) ? String(data.editorialNote).trim() : '';
    currentAlbumEditorialNote = note;
    const wrapEl = document.getElementById('albumEditorialWrap');
    const textEl = document.getElementById('albumEditorialText');
    const moreEl = document.getElementById('albumEditorialMoreBtn');

    if (wrapEl && textEl) {
      wrapEl.classList.toggle('is-instant', Boolean(instant));
      if (note) {
        textEl.textContent = note;
        if (moreEl) {
          moreEl.classList.toggle('hidden', note.length < 95);
        }
        wrapEl.classList.add('is-visible');
      } else {
        wrapEl.classList.remove('is-visible');
        textEl.textContent = '';
      }
    }
    if (!note) closeAlbumEditorialSheet();
  }

  async function syncAlbumDetail(entity) {
    const videoEl = document.getElementById('albumHeroVideo');
    if (!videoEl) return;

    // Skip playlists, liked songs, artists & mixes; allow albums, singles & compilations
    const nonAlbumTypes = new Set(['playlist', 'liked', 'artist', 'mix']);
    if (!entity || !entity.title || nonAlbumTypes.has(entity.type) || entity.id === 'liked_songs') {
      albumCurrentKey = '';
      albumCurrentData = null;
      clearVideo(videoEl);
      renderAlbumEditorialUI(null);
      return;
    }

    const artist = entity.artist || (Array.isArray(entity.artists) && entity.artists[0] ? entity.artists[0].name : '');
    const key = makeKey(artist, entity.title);
    if (!key) {
      albumCurrentKey = '';
      albumCurrentData = null;
      clearVideo(videoEl);
      renderAlbumEditorialUI(null);
      return;
    }

    if (key === albumCurrentKey && albumCurrentData && (albumCurrentData.hasMotion || !entity.upc)) {
      renderAlbumEditorialUI(albumCurrentData, true);
      if (albumCurrentData.colors) applyAppleAlbumTheme(albumCurrentData.colors);
      syncAlbumPlayback();
      return;
    }

    // Immediate 0ms render if already in localStorage/memory cache (zero layout shift & zero color jump!)
    const cachedEntry = cacheMap[key];
    const isFreshCache = Boolean(
      cachedEntry &&
      (Date.now() - (cachedEntry.ts || 0) <= (cachedEntry.hasMotion ? HIT_TTL_MS : MISS_TTL_MS))
    );
    if (isFreshCache && (cachedEntry.hasMotion || !entity.upc)) {
      albumCurrentKey = key;
      albumCurrentData = cachedEntry;
      renderAlbumEditorialUI(cachedEntry, true);
      if (cachedEntry.colors) applyAppleAlbumTheme(cachedEntry.colors);
      syncAlbumPlayback();
      return;
    }

    const isDifferentAlbum = key !== albumCurrentKey;
    albumCurrentKey = key;
    if (isDifferentAlbum || !albumCurrentData || !albumCurrentData.hasMotion) {
      albumCurrentData = null;
      clearVideo(videoEl);
      renderAlbumEditorialUI(null, true);
    }

    const seq = ++albumRequestSeq;
    const data = await fetchMotionData(artist, entity.title, entity.upc || null);
    if (seq !== albumRequestSeq || key !== albumCurrentKey) return;

    albumCurrentData = data;
    renderAlbumEditorialUI(data, false);
    // Keep our own instant 0ms color.js palette so Album tint never jumps or flips light/dark after loading
    syncAlbumPlayback();
  }

  async function fetchArtistLogoData(artistName) {
    const cleanName = primaryArtist(artistName);
    const key = normalize(cleanName);
    if (!key) return null;

    const cached = logoCacheMap[key];
    if (cached) {
      const ttl = cached.logoUrl ? LOGO_HIT_TTL_MS : LOGO_MISS_TTL_MS;
      if (Date.now() - (cached.ts || 0) <= ttl) return cached;
      delete logoCacheMap[key];
    }

    if (logoInFlight.has(key)) return logoInFlight.get(key);

    const promise = (async () => {
      try {
        const res = await fetch(`${WORKER_URL}/?artistLogo=${encodeURIComponent(cleanName)}`);
        if (!res.ok) return null;
        const json = await res.json();
        const entry = {
          ts: Date.now(),
          logoUrl: (json && json.logoUrl) ? json.logoUrl : null
        };
        logoCacheMap[key] = entry;
        saveCache(logoCacheMap, LOGO_STORAGE_KEY);
        return entry;
      } catch (_) {
        return null;
      } finally {
        logoInFlight.delete(key);
      }
    })();

    logoInFlight.set(key, promise);
    return promise;
  }

  function shouldArtistVideoPlay() {
    if (!isEnabled()) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof state === 'undefined' || state.activeScreen !== 'artist' || state.isNowPlayingOpen) return false;
    return true;
  }

  function syncArtistVideoPlayback() {
    const videoEl = document.getElementById('artistHeroVideo');
    if (!videoEl) return;

    if (!isEnabled() || typeof state === 'undefined' || state.activeScreen !== 'artist') {
      clearVideo(videoEl);
      return;
    }

    if (artistVideoCurrentData && artistVideoCurrentData.hasMotion) {
      const isMobilePortrait = (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait());
      const url = isMobilePortrait
        ? (artistVideoCurrentData.tallUrl || artistVideoCurrentData.squareUrl || artistVideoCurrentData.wideUrl)
        : (artistVideoCurrentData.wideUrl || artistVideoCurrentData.squareUrl || artistVideoCurrentData.tallUrl);
      const variantKind = (!isMobilePortrait && artistVideoCurrentData.wideUrl && url === artistVideoCurrentData.wideUrl)
        ? 'wide'
        : (isMobilePortrait ? 'tall' : 'square');
      bindVideoSource(videoEl, url, shouldArtistVideoPlay, variantKind);
    } else {
      clearVideo(videoEl);
    }
  }

  function renderArtistBioUI(data) {
    const bio = (data && data.bio) ? String(data.bio).trim() : '';
    if (!bio) return;
    const bioEl = document.getElementById('artistBioText');
    if (bioEl) bioEl.textContent = bio;
  }

  async function fetchArtistVideoData(artistName) {
    const cleanName = primaryArtist(artistName);
    const normName = normalize(cleanName);
    if (!normName) return null;

    const lang = getEditorialLang();
    const key = `${lang.toLowerCase()}::${normName}`;

    const cached = artistVideoCacheMap[key];
    if (cached) {
      const ttl = (cached.hasMotion || cached.bio) ? HIT_TTL_MS : MISS_TTL_MS;
      if (Date.now() - (cached.ts || 0) <= ttl) return cached;
      delete artistVideoCacheMap[key];
    }

    if (artistVideoInFlight.has(key)) return artistVideoInFlight.get(key);

    const promise = (async () => {
      try {
        const aRes = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(cleanName)}&entity=musicArtist&limit=5`);
        if (!aRes.ok) return null;
        const aJson = await aRes.json();
        const artists = Array.isArray(aJson.results) ? aJson.results : [];
        const match = artists.find((x) => normalize(x.artistName) === normName)
          || artists.find((x) => normalize(x.artistName).includes(normName) || normName.includes(normalize(x.artistName)))
          || artists[0];
        if (!match || !match.artistLinkUrl) {
          const miss = { ts: Date.now(), hasMotion: false, squareUrl: null, tallUrl: null, wideUrl: null, bio: null };
          artistVideoCacheMap[key] = miss;
          saveCache(artistVideoCacheMap, ARTIST_VIDEO_STORAGE_KEY);
          return miss;
        }

        const cleanUrl = match.artistLinkUrl.split('?')[0];
        const wRes = await fetch(`${WORKER_URL}/?url=${encodeURIComponent(cleanUrl)}&lang=${encodeURIComponent(lang)}`);
        if (!wRes.ok) return null;
        const json = await wRes.json();
        const entry = {
          ts: Date.now(),
          hasMotion: Boolean(json && json.hasMotion && (json.squareUrl || json.tallUrl || json.wideUrl)),
          squareUrl: (json && json.squareUrl) || null,
          tallUrl: (json && json.tallUrl) || null,
          wideUrl: (json && json.wideUrl) || null,
          bio: (json && json.artistBio) || null
        };
        artistVideoCacheMap[key] = entry;
        saveCache(artistVideoCacheMap, ARTIST_VIDEO_STORAGE_KEY);
        return entry;
      } catch (_) {
        return null;
      } finally {
        artistVideoInFlight.delete(key);
      }
    })();

    artistVideoInFlight.set(key, promise);
    return promise;
  }

  async function syncArtistHeroVideo(artistName) {
    const videoEl = document.getElementById('artistHeroVideo');

    if (!artistName) {
      artistVideoCurrentKey = '';
      artistVideoCurrentData = null;
      if (videoEl) clearVideo(videoEl);
      return;
    }

    const normName = normalize(primaryArtist(artistName));
    if (!normName) {
      artistVideoCurrentKey = '';
      artistVideoCurrentData = null;
      if (videoEl) clearVideo(videoEl);
      return;
    }

    const key = `${getEditorialLang().toLowerCase()}::${normName}`;

    if (key === artistVideoCurrentKey && artistVideoCurrentData) {
      syncArtistVideoPlayback();
      renderArtistBioUI(artistVideoCurrentData);
      return;
    }

    artistVideoCurrentKey = key;
    artistVideoCurrentData = null;
    if (videoEl) clearVideo(videoEl);

    const seq = ++artistVideoSeq;
    const data = await fetchArtistVideoData(artistName);
    if (seq !== artistVideoSeq || key !== artistVideoCurrentKey) return;

    artistVideoCurrentData = data;
    renderArtistBioUI(data);
    if (isEnabled()) syncArtistVideoPlayback();
  }

  function syncStickyArtistLogos(logoUrl, artistName) {
    const pairs = [
      {
        logo: document.getElementById('artistTopBarLogo'),
        title: document.getElementById('artistTopBarTitle')
      },
      {
        logo: document.getElementById('artistMobileStickyLogo'),
        title: document.getElementById('artistMobileStickyTitle')
      }
    ];
    pairs.forEach(({ logo, title }) => {
      if (!logo) return;
      if (logoUrl) {
        if (logo.src !== logoUrl) logo.src = logoUrl;
        logo.alt = artistName || '';
        logo.classList.remove('hidden');
        logo.classList.add('is-loaded');
        if (title) title.classList.add('has-artist-logo');
      } else {
        logo.classList.add('hidden');
        logo.classList.remove('is-loaded');
        if (title) title.classList.remove('has-artist-logo');
      }
    });
  }

  async function syncArtistLogo(artistName) {
    // Trigger animated artist hero video in parallel with transparent PNG logo
    syncArtistHeroVideo(artistName);

    const logoEl = document.getElementById('artistHeroLogo');
    const titleEl = document.getElementById('artistHeroTitle');
    const skelEl = document.getElementById('artistHeroLogoSkeleton');
    if (!logoEl || !titleEl) return;

    const cleanName = primaryArtist(artistName);
    const key = normalize(cleanName);
    const cachedLogo = key ? logoCacheMap[key] : null;
    const isCacheFresh = Boolean(
      cachedLogo &&
      (Date.now() - (cachedLogo.ts || 0) <= (cachedLogo.logoUrl ? LOGO_HIT_TTL_MS : LOGO_MISS_TTL_MS))
    );
    const hasCachedLogo = Boolean(isCacheFresh && cachedLogo.logoUrl);
    const hasCachedMiss = Boolean(isCacheFresh && !cachedLogo.logoUrl);

    logoEl.onload = null;
    logoEl.onerror = null;

    if (!artistName || !key || hasCachedMiss) {
      // Confirmed no logo: show text title immediately as fallback
      if (skelEl) skelEl.classList.add('hidden');
      logoEl.classList.add('hidden');
      logoEl.classList.remove('is-loaded');
      titleEl.classList.remove('has-artist-logo');
      syncStickyArtistLogos('', artistName);
      return;
    }

    if (hasCachedLogo) {
      // Cached logo: hide text title immediately (0ms, no text flash)
      titleEl.classList.add('has-artist-logo');
      logoEl.classList.remove('hidden');
      if (logoEl.src === cachedLogo.logoUrl && logoEl.complete && logoEl.naturalWidth > 0) {
        if (skelEl) skelEl.classList.add('hidden');
        logoEl.classList.add('is-loaded');
        syncStickyArtistLogos(cachedLogo.logoUrl, artistName);
        return;
      }
      if (skelEl) skelEl.classList.remove('hidden');
      logoEl.classList.remove('is-loaded');
      syncStickyArtistLogos('', artistName);
    } else {
      // Unknown yet: show sleek skeleton pill while resolving logo so text never flashes then jumps
      if (skelEl) skelEl.classList.remove('hidden');
      logoEl.classList.add('hidden');
      logoEl.classList.remove('is-loaded');
      titleEl.classList.add('has-artist-logo');
      syncStickyArtistLogos('', artistName);
    }

    const seq = ++artistLogoSeq;
    let fallbackTimer = null;
    if (!hasCachedLogo) {
      fallbackTimer = setTimeout(() => {
        if (seq === artistLogoSeq && !logoEl.classList.contains('is-loaded')) {
          if (skelEl) skelEl.classList.add('hidden');
          titleEl.classList.remove('has-artist-logo');
        }
      }, 950);
    }

    const data = await fetchArtistLogoData(artistName);
    if (seq !== artistLogoSeq || !data || !data.logoUrl) {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (seq === artistLogoSeq) {
        if (skelEl) skelEl.classList.add('hidden');
        logoEl.classList.add('hidden');
        logoEl.classList.remove('is-loaded');
        titleEl.classList.remove('has-artist-logo');
        syncStickyArtistLogos('', artistName);
      }
      return;
    }

    logoEl.alt = artistName;
    logoEl.onload = () => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (seq !== artistLogoSeq || !logoEl.naturalWidth) return;
      if (skelEl) skelEl.classList.add('hidden');
      logoEl.classList.remove('hidden');
      logoEl.classList.add('is-loaded');
      titleEl.classList.add('has-artist-logo');
      syncStickyArtistLogos(data.logoUrl, artistName);
    };
    logoEl.onerror = () => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (seq !== artistLogoSeq) return;
      if (skelEl) skelEl.classList.add('hidden');
      logoEl.classList.add('hidden');
      logoEl.classList.remove('is-loaded');
      titleEl.classList.remove('has-artist-logo');
      syncStickyArtistLogos('', artistName);
    };
    logoEl.src = data.logoUrl;
  }

  // Dedicated Album Editorial Notes Sheet ("Notas del editor") triggers
  document.addEventListener('click', (e) => {
    if (!e.target || !e.target.closest) return;
    if (e.target.closest('#albumEditorialWrap')) {
      e.stopPropagation();
      openAlbumEditorialSheet();
      return;
    }
    if (e.target.closest('#albumEditorialSheetClose')) {
      e.stopPropagation();
      closeAlbumEditorialSheet();
      return;
    }
    const sheet = document.getElementById('albumEditorialSheet');
    if (sheet && e.target === sheet) {
      closeAlbumEditorialSheet();
    }
  });

  function pauseAll() {
    const npVid = document.getElementById('npCoverVideo');
    const albVid = document.getElementById('albumHeroVideo');
    const artVid = document.getElementById('artistHeroVideo');
    if (npVid) try { npVid.pause(); } catch (_) { }
    if (albVid) try { albVid.pause(); } catch (_) { }
    if (artVid) try { artVid.pause(); } catch (_) { }
  }

  function refreshAll() {
    if (!isEnabled()) {
      clearVideo(document.getElementById('npCoverVideo'));
      clearVideo(document.getElementById('albumHeroVideo'));
      clearVideo(document.getElementById('artistHeroVideo'));
      return;
    }
    if (typeof state !== 'undefined' && state.playingAlbumTitle) {
      syncNowPlaying(state.playingArtist || '', state.playingAlbumTitle);
    }
    if (typeof state !== 'undefined' && state.activeScreen === 'album' && typeof liveCatalog !== 'undefined') {
      const entity = liveCatalog.entities[state.selectedEntityId];
      if (entity) syncAlbumDetail(entity);
    }
    if (typeof state !== 'undefined' && state.activeScreen === 'artist') {
      const titleEl = document.getElementById('artistHeroTitle');
      if (titleEl && titleEl.textContent) syncArtistHeroVideo(titleEl.textContent);
    }
  }

  // React to Portrait <-> Landscape orientation changes (swap 3:4 tall <-> 1:1 square)
  if (typeof Viewport !== 'undefined' && typeof Viewport.onChange === 'function') {
    Viewport.onChange(() => {
      syncNowPlayingPlayback();
      syncAlbumPlayback();
      syncArtistVideoPlayback();
    });
  }

  // Pause videos when tab/app goes to background to save battery
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      pauseAll();
    } else {
      syncNowPlayingPlayback();
      syncAlbumPlayback();
      syncArtistVideoPlayback();
    }
  });

  return {
    syncNowPlaying,
    syncNowPlayingPlayback,
    syncAlbumDetail,
    syncAlbumPlayback,
    syncArtistLogo,
    syncArtistHeroVideo,
    syncArtistVideoPlayback,
    pauseAll,
    refreshAll
  };
})();
