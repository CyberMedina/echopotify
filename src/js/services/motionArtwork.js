/* ==========================================================================
   SERVICE: Apple Music Motion Artwork & Editorial Enrichment (Worker v6)
   - Single-request unified Cloudflare Worker endpoints (/?resolve=album & /?resolve=artist)
   - Zero browser-side iTunes API waterfalls or rate-limit hits (all cached at Edge for 7 days)
   - Zero external libraries (native HTML5 <video> with direct SDR H.264 .mp4)
   - Unicode-safe normalization (Latin, CJK, Cyrillic, Arabic) & comma-safe artist names
   - Self-healing video cache invalidation on <video> error
   - Automatic pause on song pause, overlay close, Data Saver, or tab hidden (0 GPU waste)
   ========================================================================== */
'use strict';

const MotionArtwork = (() => {
  const WORKER_URL = 'https://spotiecho-artwork.medinajhonatan02.workers.dev';
  const STORAGE_KEY = 'sp_motion_artwork_cache_v15';
  const ARTIST_STORAGE_KEY = 'sp_artist_enrich_cache_v7';
  const CANVAS_STORAGE_KEY = 'sp_spotify_canvas_cache_v1';
  const ECO_VIDEO_CACHE_NAME = 'spotiecho-motion-eco-v2';
  const MAX_PERSISTENT_ECO_VIDEOS = 36;
  const HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;    // 7 days for rich hits (motion, note, bio, logo, colors)
  const MISS_TTL_MS = 6 * 60 * 60 * 1000;        // 6 hours for found albums without motion/note
  const NOT_FOUND_TTL_MS = 2 * 60 * 1000;        // 2 min for not-found misses (recovers fast after transient errors)
  const MAX_CACHE_ENTRIES = 140;
  const WORKER_TIMEOUT_MS = 9000;

  let workerSupportsUnified = true;

  let cacheMap = loadCache(STORAGE_KEY);
  let artistCacheMap = loadCache(ARTIST_STORAGE_KEY);
  let canvasCacheMap = loadCache(CANVAS_STORAGE_KEY);
  const albumInFlight = new Map();
  const artistInFlight = new Map();
  const canvasRequestedIds = new Set();

  let npRequestSeq = 0;
  let npCurrentKey = '';
  let npCurrentData = null;
  let npCurrentTrackId = '';
  let npPreviewCanvasUrl = '';

  let albumRequestSeq = 0;
  let albumCurrentKey = '';
  let albumCurrentData = null;

  let artistLogoSeq = 0;
  let artistVideoSeq = 0;
  let artistVideoCurrentKey = '';
  let artistVideoCurrentData = null;

  function motionLog(msg) {
    if (typeof uiLog === 'function') {
      uiLog('MOTION', msg);
    }
  }

  function fetchTimed(url, timeoutMs = WORKER_TIMEOUT_MS) {
    if (typeof AbortController === 'undefined') return fetch(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, { signal: controller.signal }).finally(() => clearTimeout(timer));
  }

  function normalize(str) {
    const base = String(str || '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\([^)]*(deluxe|edition|remaster|expanded|anniversary|version|bonus|explicit|super|special|complete|standard|tour|clean|edited)[^)]*\)/gi, '')
      .replace(/\[[^\]]*(deluxe|edition|remaster|expanded|anniversary|version|bonus|explicit|super|special|complete|standard|tour|clean|edited)[^\]]*\]/gi, '');
    try {
      return base.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
    } catch (_) {
      return base.replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  function extractPrimaryArtist(artistInput, alreadySingle = false) {
    if (Array.isArray(artistInput)) {
      const first = artistInput[0];
      if (!first) return '';
      return String(typeof first === 'string' ? first : (first.name || '')).trim();
    }
    const raw = String(artistInput || '').trim();
    if (!raw || alreadySingle) return raw;
    // Preserve well-known artist names that literally contain a comma (e.g. "Tyler, The Creator")
    if (/^tyler,\s*the creator$/i.test(raw) || /^earth,\s*wind\s*&\s*fire$/i.test(raw) || /^crosby,\s*stills/i.test(raw)) {
      return raw;
    }
    return raw.split(',')[0].trim();
  }

  function getEditorialLang() {
    const raw = (typeof state !== 'undefined' && state && state.appLanguage)
      ? String(state.appLanguage).trim()
      : 'es-MX';
    return /^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(raw) ? raw : 'es-MX';
  }

  function makeAlbumKey(artistInput, album, alreadySingleArtist = false) {
    const a = normalize(extractPrimaryArtist(artistInput, alreadySingleArtist));
    const b = normalize(album);
    if (!b) return '';
    return `${getEditorialLang().toLowerCase()}::${a}::${b}`;
  }

  function makeArtistKey(artistName) {
    const norm = normalize(extractPrimaryArtist(artistName, true));
    if (!norm) return '';
    return `${getEditorialLang().toLowerCase()}::${norm}`;
  }

  function isRichAlbumEntry(entry) {
    return Boolean(entry && (entry.hasMotion || entry.editorialNote || entry.colors || entry.audioBadges));
  }

  function isRichArtistEntry(entry) {
    return Boolean(entry && (entry.hasMotion || entry.bio || entry.logoUrl));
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

  function getCachedAlbum(key) {
    if (!key || !cacheMap[key]) return null;
    const entry = cacheMap[key];
    const ttl = isRichAlbumEntry(entry)
      ? HIT_TTL_MS
      : (entry.found ? MISS_TTL_MS : NOT_FOUND_TTL_MS);
    if (Date.now() - (entry.ts || 0) > ttl) {
      delete cacheMap[key];
      return null;
    }
    return entry;
  }

  function getCachedArtist(key) {
    if (!key || !artistCacheMap[key]) return null;
    const entry = artistCacheMap[key];
    const ttl = isRichArtistEntry(entry) ? HIT_TTL_MS : MISS_TTL_MS;
    if (Date.now() - (entry.ts || 0) > ttl) {
      delete artistCacheMap[key];
      return null;
    }
    return entry;
  }

  function normalizeSpotifyTrackId(raw) {
    if (!raw) return '';
    const str = String(raw).trim();
    const parts = str.split(':');
    const id = parts[parts.length - 1];
    return /^[0-9A-Za-z]{22}$/.test(id) ? id : '';
  }

  function getCachedCanvas(trackId) {
    const id = normalizeSpotifyTrackId(trackId);
    if (!id || !canvasCacheMap[id]) return null;
    const entry = canvasCacheMap[id];
    const ttl = entry.canvasUrl ? HIT_TTL_MS : MISS_TTL_MS;
    if (Date.now() - (entry.ts || 0) > ttl) {
      delete canvasCacheMap[id];
      return null;
    }
    return entry;
  }

  function registerSpotifyCanvas(trackId, canvasUrl) {
    const id = normalizeSpotifyTrackId(trackId);
    if (!id) return false;
    const cleanUrl = (typeof canvasUrl === 'string' && /^https?:\/\/.+/i.test(canvasUrl.trim()))
      ? canvasUrl.trim()
      : null;
    canvasCacheMap[id] = {
      ts: Date.now(),
      canvasUrl: cleanUrl
    };
    saveCache(canvasCacheMap, CANVAS_STORAGE_KEY);
    motionLog(`canvas register id=${id} hit=${Boolean(cleanUrl)}`);
    if (id === npCurrentTrackId && cleanUrl && (!npCurrentData || !npCurrentData.hasMotion)) {
      syncNowPlayingPlayback();
    }
    return Boolean(cleanUrl);
  }

  function isSpotifyCanvasEnabled() {
    return (typeof state === 'undefined' || state.spotifyCanvasEnabled !== false);
  }

  function requestNativeSpotifyCanvas(trackId) {
    if (!isSpotifyCanvasEnabled()) return;
    const id = normalizeSpotifyTrackId(trackId);
    if (!id) return;
    const cached = getCachedCanvas(id);
    if (cached) return;
    if (canvasRequestedIds.has(id)) return;
    canvasRequestedIds.add(id);
    if (canvasRequestedIds.size > 100) canvasRequestedIds.clear();

    try {
      if (typeof window !== 'undefined' && window.SpotiEchoNative && typeof window.SpotiEchoNative.getTrackCanvas === 'function') {
        const res = window.SpotiEchoNative.getTrackCanvas(id);
        if (typeof res === 'string' && /^https?:\/\/.+/i.test(res.trim())) {
          registerSpotifyCanvas(id, res.trim());
        }
        return;
      }
      if (typeof isLocalNativeEngineDirectReady === 'function' && isLocalNativeEngineDirectReady() && typeof sendNativeEngineCommand === 'function') {
        sendNativeEngineCommand(`GET_CANVAS|spotify:track:${id}`);
      }
    } catch (e) {
      motionLog(`canvas request err: ${(e && e.message) || e}`);
    }
  }

  function previewSpotifyCanvas(canvasUrl) {
    const cleanUrl = (typeof canvasUrl === 'string' && /^https?:\/\/.+/i.test(canvasUrl.trim()))
      ? canvasUrl.trim()
      : '';
    npPreviewCanvasUrl = cleanUrl;
    motionLog(cleanUrl ? `canvas preview ON: ${cleanUrl.slice(-34)}` : 'canvas preview OFF');
    syncNowPlayingPlayback();
    return Boolean(cleanUrl);
  }

  function invalidateBrokenMotion(scope, key) {
    if (!key) return;
    if (scope === 'album' && cacheMap[key] && cacheMap[key].hasMotion) {
      cacheMap[key] = {
        ...cacheMap[key],
        ts: Date.now() - HIT_TTL_MS + 60000, // Expire quickly so next visit re-fetches
        hasMotion: false,
        tallUrl: null,
        tallUrlEco: null,
        squareUrl: null,
        squareUrlEco: null,
        wideUrl: null,
        wideUrlEco: null
      };
      saveCache(cacheMap, STORAGE_KEY);
    } else if (scope === 'artist' && artistCacheMap[key] && artistCacheMap[key].hasMotion) {
      artistCacheMap[key] = {
        ...artistCacheMap[key],
        ts: Date.now() - HIT_TTL_MS + 60000,
        hasMotion: false,
        tallUrl: null,
        tallUrlEco: null,
        squareUrl: null,
        squareUrlEco: null,
        wideUrl: null,
        wideUrlEco: null
      };
      saveCache(artistCacheMap, ARTIST_STORAGE_KEY);
    } else if (scope === 'canvas' && canvasCacheMap[key] && canvasCacheMap[key].canvasUrl) {
      canvasCacheMap[key] = {
        ts: Date.now() - MISS_TTL_MS + 60000,
        canvasUrl: null
      };
      saveCache(canvasCacheMap, CANVAS_STORAGE_KEY);
    }
  }

  // --------------------------------------------------------------------------
  // ZERO-DOWNTIME LEGACY FALLBACK (only used if Cloudflare Worker is still v5)
  // --------------------------------------------------------------------------
  async function legacyResolveAlbum(cleanArtist, album, upc, lang) {
    const urls = [];
    const pushUrl = (u) => {
      if (!u) return;
      const c = u.split('?')[0];
      if (!urls.includes(c)) urls.push(c);
    };
    try {
      if (upc) {
        const cleanUpc = String(upc).replace(/[^0-9]/g, '');
        if (cleanUpc) {
          const r = await fetchTimed(`https://itunes.apple.com/lookup?upc=${encodeURIComponent(cleanUpc)}`, 4000);
          if (r.ok) {
            const j = await r.json();
            (j.results || []).filter((x) => x.wrapperType === 'collection').forEach((x) => pushUrl(x.collectionViewUrl));
          }
        }
      }
      if (urls.length === 0) {
        const q = cleanArtist ? `${cleanArtist} ${album}` : album;
        const r = await fetchTimed(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=album&limit=6`, 4000);
        if (r.ok) {
          const j = await r.json();
          const normAlb = normalize(album);
          (j.results || [])
            .filter((x) => x.wrapperType === 'collection' && normalize(x.collectionName) === normAlb)
            .forEach((x) => pushUrl(x.collectionViewUrl));
          if (urls.length === 0 && j.results && j.results[0]) pushUrl(j.results[0].collectionViewUrl);
        }
      }
    } catch (_) { }

    const entry = {
      ts: Date.now(),
      found: false,
      hasMotion: false,
      tallUrl: null,
      squareUrl: null,
      wideUrl: null,
      audioBadges: null,
      editorialNote: null,
      colors: null
    };
    for (const appleUrl of urls.slice(0, 2)) {
      try {
        const res = await fetchTimed(`${WORKER_URL}/?url=${encodeURIComponent(appleUrl)}&lang=${encodeURIComponent(lang)}`);
        if (!res.ok) continue;
        const json = await res.json();
        if (json && json.found) {
          entry.found = true;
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
      } catch (_) { }
    }
    return entry;
  }

  async function legacyResolveArtist(cleanName, lang) {
    const [videoOutcome, logoOutcome] = await Promise.allSettled([
      (async () => {
        const aRes = await fetchTimed(`https://itunes.apple.com/search?term=${encodeURIComponent(cleanName)}&entity=musicArtist&limit=5`, 4000);
        if (!aRes.ok) return null;
        const aJson = await aRes.json();
        const normName = normalize(cleanName);
        const artists = Array.isArray(aJson.results) ? aJson.results : [];
        const match = artists.find((x) => normalize(x.artistName) === normName) || artists[0];
        if (!match || !match.artistLinkUrl) return null;
        const wRes = await fetchTimed(`${WORKER_URL}/?url=${encodeURIComponent(match.artistLinkUrl.split('?')[0])}&lang=${encodeURIComponent(lang)}`);
        return wRes.ok ? await wRes.json() : null;
      })(),
      (async () => {
        const lRes = await fetchTimed(`${WORKER_URL}/?artistLogo=${encodeURIComponent(cleanName)}`, 4500);
        return lRes.ok ? await lRes.json() : null;
      })()
    ]);
    const apple = videoOutcome.status === 'fulfilled' ? videoOutcome.value : null;
    const logo = logoOutcome.status === 'fulfilled' ? logoOutcome.value : null;
    return {
      ts: Date.now(),
      found: Boolean((apple && apple.found) || (logo && logo.logoUrl)),
      hasMotion: Boolean(apple && apple.hasMotion && (apple.squareUrl || apple.tallUrl || apple.wideUrl)),
      squareUrl: (apple && apple.squareUrl) || null,
      tallUrl: (apple && apple.tallUrl) || null,
      wideUrl: (apple && apple.wideUrl) || null,
      bio: (apple && apple.artistBio) || null,
      colors: (apple && apple.colors && apple.colors.bgColor) ? apple.colors : null,
      logoUrl: (logo && logo.logoUrl) || null
    };
  }

  // --------------------------------------------------------------------------
  // UNIFIED SINGLE-REQUEST FETCHERS (Worker v6)
  // --------------------------------------------------------------------------
  async function fetchMotionData(artistInput, album, upc = null, alreadySingleArtist = false) {
    const cleanArtist = extractPrimaryArtist(artistInput, alreadySingleArtist);
    const cleanAlbum = String(album || '').trim();
    const key = makeAlbumKey(cleanArtist, cleanAlbum, true);
    if (!key) return null;

    const cached = getCachedAlbum(key);
    // Reuse cached hit; only re-query with UPC if previous non-UPC attempt missed or lacked motion
    if (cached && (cached.hasMotion || !upc || cached.usedUpc)) {
      return cached;
    }

    const flightKey = upc ? `${key}::upc:${upc}` : key;
    if (albumInFlight.has(flightKey)) return albumInFlight.get(flightKey);
    if (!upc && albumInFlight.has(key)) return albumInFlight.get(key);

    const promise = (async () => {
      try {
        const lang = getEditorialLang();
        let entry = null;

        if (workerSupportsUnified) {
          const qs = new URLSearchParams({
            resolve: 'album',
            artist: cleanArtist,
            album: cleanAlbum,
            lang
          });
          if (upc) qs.set('upc', String(upc).replace(/[^0-9]/g, ''));

          const res = await fetchTimed(`${WORKER_URL}/?${qs.toString()}`);
          motionLog(`album HTTP ${res.status} (${res.headers.get('X-Worker-Cache') || '-'}) for "${cleanArtist} - ${cleanAlbum}"`);
          if (res.ok) {
            const json = await res.json();
            if (json && typeof json.found === 'boolean') {
              motionLog(`album result: found=${json.found} motion=${json.hasMotion} by=${json.matchedBy || '-'} tall=${json.tallRes || 'no'} sq=${json.squareRes || 'no'}`);
              entry = {
                ts: Date.now(),
                found: Boolean(json.found),
                usedUpc: Boolean(upc),
                hasMotion: Boolean(json.hasMotion && (json.tallUrl || json.squareUrl || json.wideUrl)),
                tallUrl: json.tallUrl || null,
                tallUrlEco: json.tallUrlEco || null,
                squareUrl: json.squareUrl || null,
                squareUrlEco: json.squareUrlEco || null,
                wideUrl: json.wideUrl || null,
                wideUrlEco: json.wideUrlEco || null,
                audioBadges: json.audioBadges || null,
                editorialNote: json.editorialNote || null,
                colors: (json.colors && json.colors.bgColor) ? json.colors : null
              };
            } else if (json && json.version && json.version < 6) {
              workerSupportsUnified = false;
            }
          }
        }

        if (!entry && !workerSupportsUnified) {
          entry = await legacyResolveAlbum(cleanArtist, cleanAlbum, upc, lang);
          entry.usedUpc = Boolean(upc);
        }

        if (!entry) return null;

        // Merge with any prior rich cached metadata so a UPC retry never drops an existing note/colors
        if (cached) {
          entry.audioBadges = entry.audioBadges || cached.audioBadges || null;
          entry.editorialNote = entry.editorialNote || cached.editorialNote || null;
          entry.colors = entry.colors || cached.colors || null;
        }

        cacheMap[key] = entry;
        saveCache(cacheMap, STORAGE_KEY);
        return entry;
      } catch (err) {
        motionLog(`album FETCH ERR: ${(err && err.name) || 'err'} ${(err && err.message) || ''}`);
        return null;
      } finally {
        albumInFlight.delete(flightKey);
      }
    })();

    albumInFlight.set(flightKey, promise);
    return promise;
  }

  async function fetchArtistEnrichment(artistName) {
    const cleanName = extractPrimaryArtist(artistName, true);
    const key = makeArtistKey(cleanName);
    if (!key) return null;

    const cached = getCachedArtist(key);
    if (cached) return cached;

    if (artistInFlight.has(key)) return artistInFlight.get(key);

    const promise = (async () => {
      try {
        const lang = getEditorialLang();
        let entry = null;

        if (workerSupportsUnified) {
          const qs = new URLSearchParams({
            resolve: 'artist',
            name: cleanName,
            lang
          });
          const res = await fetchTimed(`${WORKER_URL}/?${qs.toString()}`);
          motionLog(`artist HTTP ${res.status} (${res.headers.get('X-Worker-Cache') || '-'}) for "${cleanName}"`);
          if (res.ok) {
            const json = await res.json();
            if (json && typeof json.found === 'boolean') {
              motionLog(`artist result: found=${json.found} motion=${json.hasMotion} logo=${Boolean(json.logoUrl)} wide=${json.wideRes || 'no'} sq=${json.squareRes || 'no'}`);
              entry = {
                ts: Date.now(),
                found: Boolean(json.found),
                hasMotion: Boolean(json.hasMotion && (json.squareUrl || json.tallUrl || json.wideUrl)),
                squareUrl: json.squareUrl || null,
                squareUrlEco: json.squareUrlEco || null,
                tallUrl: json.tallUrl || null,
                tallUrlEco: json.tallUrlEco || null,
                wideUrl: json.wideUrl || null,
                wideUrlEco: json.wideUrlEco || null,
                bio: json.artistBio || null,
                colors: (json.colors && json.colors.bgColor) ? json.colors : null,
                logoUrl: json.logoUrl || null
              };
            } else if (json && json.version && json.version < 6) {
              workerSupportsUnified = false;
            }
          }
        }

        if (!entry && !workerSupportsUnified) {
          entry = await legacyResolveArtist(cleanName, lang);
        }

        if (!entry) return null;

        // Auto-recuperación: si el endpoint unificado devolvió logoUrl=null (p. ej. timeout transitorio de TheAudioDB
        // cacheado 7d en Edge), consultar el endpoint dedicado /?artistLogo= (caché independiente de 30d)
        if (!entry.logoUrl && !entry.logoFallbackTried) {
          entry.logoFallbackTried = true;
          try {
            const lRes = await fetchTimed(`${WORKER_URL}/?artistLogo=${encodeURIComponent(cleanName)}`, 4500);
            if (lRes && lRes.ok) {
              const lJson = await lRes.json();
              if (lJson && lJson.logoUrl) {
                entry.logoUrl = lJson.logoUrl;
                entry.found = true;
                motionLog(`artist logo recovered via /?artistLogo for "${cleanName}"`);
              }
            }
          } catch (_) { }
        }

        artistCacheMap[key] = entry;
        saveCache(artistCacheMap, ARTIST_STORAGE_KEY);
        return entry;
      } catch (err) {
        motionLog(`artist FETCH ERR: ${(err && err.name) || 'err'} ${(err && err.message) || ''}`);
        return null;
      } finally {
        artistInFlight.delete(key);
      }
    })();

    artistInFlight.set(key, promise);
    return promise;
  }

  // --------------------------------------------------------------------------
  // PLAYBACK & VIDEO BINDING (Smart Auto: HD on fast Wi-Fi / Ultra-Eco ~250kbps on Cellular or Slow Wi-Fi)
  // --------------------------------------------------------------------------
  function getMode() {
    if (typeof state === 'undefined') return 'auto';
    if (state.motionArtworkMode === 'auto' || state.motionArtworkMode === 'wifi' || state.motionArtworkMode === 'off') {
      return state.motionArtworkMode;
    }
    return state.motionArtworkEnabled === false ? 'off' : 'auto';
  }

  function isMeteredNetwork() {
    if (typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.isMetered === 'function') {
      return NetworkPolicy.isMetered();
    }
    try {
      const conn = (typeof navigator !== 'undefined') ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection) : null;
      if (conn && (conn.saveData === true || conn.type === 'cellular')) return true;
    } catch (_) { }
    return false;
  }

  function isSaveDataActive() {
    if (typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.isSaveData === 'function') {
      return NetworkPolicy.isSaveData();
    }
    try {
      const conn = (typeof navigator !== 'undefined') ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection) : null;
      return Boolean(conn && conn.saveData === true);
    } catch (_) {
      return false;
    }
  }

  function isSlowNetwork() {
    if (typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.isSlow === 'function') {
      return NetworkPolicy.isSlow();
    }
    try {
      const conn = (typeof navigator !== 'undefined') ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection) : null;
      if (!conn) return false;
      const eff = String(conn.effectiveType || '').toLowerCase();
      if (/^(slow-)?2g$|^3g$/i.test(eff)) return true;
      if (typeof conn.downlink === 'number' && conn.downlink > 0 && conn.downlink < 2.5) return true;
      if (typeof conn.rtt === 'number' && conn.rtt > 350) return true;
    } catch (_) { }
    return false;
  }

  function shouldUseEcoQuality() {
    // On mobile data (cellular/metered): ALWAYS Ultra-Eco (~250 kbps)
    if (isMeteredNetwork()) return true;
    // On Wi-Fi: intelligently switch to Ultra-Eco on slow/congested Wi-Fi or low-tier hardware
    if (isSlowNetwork()) return true;
    if (typeof isLowHwTier !== 'undefined' && isLowHwTier) return true;
    return false;
  }

  function shouldAllowHeroMotion() {
    // On mobile data, animate ONLY Now Playing so browsing albums/artists costs 0 KB of video data
    return isEnabled() && !isMeteredNetwork();
  }

  function isEnabled() {
    if (typeof state === 'undefined') return false;
    const mode = getMode();
    if (mode === 'off' || state.motionArtworkEnabled === false) return false;
    if (isSaveDataActive()) return false;
    if (mode === 'wifi' && isMeteredNetwork()) return false;
    return true;
  }

  function getDisabledReason() {
    if (typeof state === 'undefined') return 'no_state';
    const mode = getMode();
    if (mode === 'off' || state.motionArtworkEnabled === false) return 'setting_off';
    if (isSaveDataActive()) return 'saveData_on';
    if (mode === 'wifi' && isMeteredNetwork()) return 'wifi_only_on_cellular';
    return 'none';
  }

  function pickVariantUrl(data, mode) {
    if (!data || !data.hasMotion) return null;
    const useEco = shouldUseEcoQuality();
    const tall = (useEco && data.tallUrlEco) ? data.tallUrlEco : data.tallUrl;
    const square = (useEco && data.squareUrlEco) ? data.squareUrlEco : data.squareUrl;
    const wide = (useEco && data.wideUrlEco) ? data.wideUrlEco : data.wideUrl;
    if (mode === true || mode === 'tall') {
      return tall || square || wide || null;
    }
    if (mode === 'wide') {
      return wide || square || tall || null;
    }
    return square || wide || tall || null;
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

  // In-memory LRU map of cached MP4 Blob URLs (max 4, auto-revoked) + persistent Cache API for Ultra-Eco loops
  // Eliminates Range 206 loop re-downloads & Android WebView CCodec flush storms (0 KB on repeat!)
  const MAX_BLOB_CACHE = 4;
  const videoBlobCache = new Map();
  const videoBlobInFlight = new Map();

  function canUseBlobCache(url, isEco = false) {
    const isCacheableMp4 = Boolean(
      url &&
      typeof fetch === 'function' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function' &&
      (/(?:mvod\.itunes\.apple\.com|canvaz\.scdn\.co)\/.+\.mp4/i.test(url))
    );
    if (!isCacheableMp4) return false;
    return Boolean(
      (typeof window !== 'undefined' && window.SpotiEchoNative) ||
      (isEco && typeof caches !== 'undefined')
    );
  }

  async function prunePersistentEcoCache(cache) {
    try {
      const keys = await cache.keys();
      if (keys.length <= MAX_PERSISTENT_ECO_VIDEOS) return;
      const excess = keys.length - MAX_PERSISTENT_ECO_VIDEOS;
      for (let i = 0; i < excess; i++) {
        await cache.delete(keys[i]);
      }
    } catch (_) { }
  }

  function touchBlobCache(url, blobUrl) {
    if (videoBlobCache.has(url)) videoBlobCache.delete(url);
    videoBlobCache.set(url, blobUrl);
    while (videoBlobCache.size > MAX_BLOB_CACHE) {
      const oldestKey = videoBlobCache.keys().next().value;
      const oldestBlob = videoBlobCache.get(oldestKey);
      videoBlobCache.delete(oldestKey);
      // Only revoke if no <video> is actively playing that blob URL
      const inUse = ['npCoverVideo', 'albumHeroVideo', 'artistHeroVideo'].some((id) => {
        const el = document.getElementById(id);
        return el && el.src === oldestBlob;
      });
      if (!inUse && oldestBlob) {
        try { URL.revokeObjectURL(oldestBlob); } catch (_) { }
      }
    }
  }

  async function resolveCachedBlobUrl(mp4Url, persistToDisk = false) {
    if (videoBlobCache.has(mp4Url)) {
      const hit = videoBlobCache.get(mp4Url);
      touchBlobCache(mp4Url, hit);
      return hit;
    }
    if (videoBlobInFlight.has(mp4Url)) {
      return videoBlobInFlight.get(mp4Url);
    }
    const p = (async () => {
      try {
        if (persistToDisk && typeof caches !== 'undefined') {
          try {
            const ecoCache = await caches.open(ECO_VIDEO_CACHE_NAME);
            const cachedRes = await ecoCache.match(mp4Url);
            if (cachedRes && cachedRes.ok) {
              const cachedBlob = await cachedRes.blob();
              if (cachedBlob && cachedBlob.size >= 4096) {
                const blobUrl = URL.createObjectURL(cachedBlob);
                touchBlobCache(mp4Url, blobUrl);
                motionLog(`ecoCache DISK-HIT (0 KB) ${mp4Url.slice(-28)}`);
                return blobUrl;
              }
            }
          } catch (_) { }
        }

        const res = await fetchTimed(mp4Url, 14000);
        if (!res || !res.ok) return null;

        if (persistToDisk && typeof caches !== 'undefined') {
          try {
            const resToStore = res.clone();
            caches.open(ECO_VIDEO_CACHE_NAME).then((ecoCache) => {
              ecoCache.put(mp4Url, resToStore).then(() => prunePersistentEcoCache(ecoCache)).catch(() => { });
            }).catch(() => { });
          } catch (_) { }
        }

        const blob = await res.blob();
        if (!blob || blob.size < 4096) return null;
        const blobUrl = URL.createObjectURL(blob);
        touchBlobCache(mp4Url, blobUrl);
        return blobUrl;
      } catch (_) {
        return null;
      } finally {
        videoBlobInFlight.delete(mp4Url);
      }
    })();
    videoBlobInFlight.set(mp4Url, p);
    return p;
  }

  let npVideoGhostHoldTimer = null;
  let npVideoGhostCleanupTimer = null;

  function releaseNpVideoGhost(immediate = false) {
    if (npVideoGhostHoldTimer) {
      clearTimeout(npVideoGhostHoldTimer);
      npVideoGhostHoldTimer = null;
    }
    const ghost = document.getElementById('npCoverVideoGhost');
    if (!ghost) return;
    if (immediate) {
      if (npVideoGhostCleanupTimer) {
        clearTimeout(npVideoGhostCleanupTimer);
        npVideoGhostCleanupTimer = null;
      }
      ghost.classList.remove('is-visible', 'is-fading');
      return;
    }
    if (!ghost.classList.contains('is-visible')) return;
    // Trigger smooth Apple Music cross-dissolve out on next paint
    requestAnimationFrame(() => {
      ghost.classList.remove('is-visible');
      ghost.classList.add('is-fading');
      if (npVideoGhostCleanupTimer) clearTimeout(npVideoGhostCleanupTimer);
      npVideoGhostCleanupTimer = setTimeout(() => {
        npVideoGhostCleanupTimer = null;
        ghost.classList.remove('is-fading');
      }, 640);
    });
  }

  function captureNpVideoGhost(videoEl, holdForIncoming = false) {
    if (!videoEl || videoEl.id !== 'npCoverVideo') return false;
    if (!videoEl.classList.contains('is-ready') || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
      return false;
    }
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof state !== 'undefined' && !state.isNowPlayingOpen) return false;
    const ghost = document.getElementById('npCoverVideoGhost');
    if (!ghost) return false;
    try {
      const maxDim = 540;
      const scale = Math.min(1, maxDim / Math.max(videoEl.videoWidth, videoEl.videoHeight));
      const w = Math.max(2, Math.round(videoEl.videoWidth * scale));
      const h = Math.max(2, Math.round(videoEl.videoHeight * scale));
      if (ghost.width !== w) ghost.width = w;
      if (ghost.height !== h) ghost.height = h;
      const ctx = ghost.getContext('2d');
      if (!ctx) return false;
      ctx.drawImage(videoEl, 0, 0, w, h);
      if (npVideoGhostHoldTimer) {
        clearTimeout(npVideoGhostHoldTimer);
        npVideoGhostHoldTimer = null;
      }
      if (npVideoGhostCleanupTimer) {
        clearTimeout(npVideoGhostCleanupTimer);
        npVideoGhostCleanupTimer = null;
      }
      ghost.style.objectPosition = videoEl.classList.contains('is-spotify-canvas') ? 'center 22%' : '';
      ghost.classList.remove('is-fading');
      ghost.classList.add('is-visible');
      // Force layout flush so the subsequent fade-out transition always animates cleanly
      void ghost.offsetWidth;
      if (holdForIncoming) {
        npVideoGhostHoldTimer = setTimeout(() => {
          npVideoGhostHoldTimer = null;
          releaseNpVideoGhost(false);
        }, 550);
      } else {
        releaseNpVideoGhost(false);
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  function detachVideoMedia(videoEl) {
    if (!videoEl) return;
    videoEl.onloadeddata = null;
    videoEl.oncanplay = null;
    videoEl.onplaying = null;
    videoEl.onerror = null;
    try { videoEl.pause(); } catch (_) { }
    delete videoEl.dataset.loadedSrc;
    if (videoEl.getAttribute('src')) {
      videoEl.removeAttribute('src');
      try { videoEl.load(); } catch (_) { }
    }
  }

  function attachMediaSrcAndPlay(videoEl, canonicalUrl, mediaSrc, shouldPlayFn, variantKind, cacheRef) {
    if (!videoEl || videoEl.dataset.activeSrc !== canonicalUrl) return;
    const wantPlay = typeof shouldPlayFn === 'function' ? Boolean(shouldPlayFn()) : Boolean(shouldPlayFn);
    videoEl.muted = true;
    videoEl.defaultMuted = true;
    videoEl.loop = true;
    videoEl.playsInline = true;
    videoEl.preload = wantPlay ? 'auto' : 'metadata';
    videoEl.setAttribute('muted', '');
    videoEl.setAttribute('playsinline', '');
    videoEl.dataset.loadedSrc = canonicalUrl;
    videoEl.src = mediaSrc;

    const onReady = (ev) => {
      if (videoEl.dataset.activeSrc !== canonicalUrl || videoEl.dataset.loadedSrc !== canonicalUrl) return;
      const wasReady = videoEl.classList.contains('is-ready');
      videoEl.classList.add('is-ready');
      setStageMotionFlag(videoEl, true, videoEl.dataset.variantKind || '');
      if (videoEl.id === 'npCoverVideo') {
        releaseNpVideoGhost(false);
      }
      if (!wasReady) {
        motionLog(`${videoEl.id} READY via ${(ev && ev.type) || 'event'} rs=${videoEl.readyState}`);
        if (
          videoEl.id === 'npCoverVideo' &&
          videoEl.classList.contains('is-spotify-canvas') &&
          typeof extractDynamicPaletteFromVideo === 'function'
        ) {
          const okTint = extractDynamicPaletteFromVideo(videoEl, canonicalUrl);
          if (!okTint) {
            setTimeout(() => {
              if (videoEl.dataset.activeSrc === canonicalUrl && videoEl.classList.contains('is-spotify-canvas')) {
                extractDynamicPaletteFromVideo(videoEl, canonicalUrl);
              }
            }, 450);
          }
        }
      }
      const playNow = typeof shouldPlayFn === 'function' ? Boolean(shouldPlayFn()) : Boolean(shouldPlayFn);
      if (playNow) {
        videoEl.play().catch((e) => {
          motionLog(`${videoEl.id} play() err: ${(e && e.name) || e}`);
        });
      } else {
        videoEl.pause();
      }
    };

    videoEl.onloadeddata = onReady;
    videoEl.oncanplay = onReady;
    videoEl.onplaying = onReady;
    videoEl.onerror = () => {
      const errCode = videoEl.error ? videoEl.error.code : 0;
      const errMsg = videoEl.error ? (videoEl.error.message || '') : '';
      motionLog(`${videoEl.id} VIDEO ERROR code=${errCode} ${errMsg}`);
      if (videoEl.dataset.activeSrc === canonicalUrl) {
        clearVideo(videoEl);
        if (errCode && errCode !== 1 && cacheRef && cacheRef.scope && cacheRef.key) {
          invalidateBrokenMotion(cacheRef.scope, cacheRef.key);
        }
      }
    };
    videoEl.load();
    if (wantPlay) {
      videoEl.play().catch((e) => {
        motionLog(`${videoEl.id} init play() err: ${(e && e.name) || e}`);
      });
    }
  }

  function bindVideoSource(videoEl, mp4Url, shouldPlayFn, variantKind = '', cacheRef = null) {
    if (!videoEl) return;
    if (!mp4Url) {
      clearVideo(videoEl);
      return;
    }

    const wantPlay = typeof shouldPlayFn === 'function' ? Boolean(shouldPlayFn()) : Boolean(shouldPlayFn);
    videoEl.dataset.variantKind = variantKind || '';

    if (videoEl.dataset.activeSrc === mp4Url) {
      // Only treat as ready/playable if this exact URL has actually been attached to videoEl.src!
      // Prevents showing the previous track's still-loaded video while the new MP4 blob is fetching.
      if (videoEl.dataset.loadedSrc !== mp4Url) {
        return;
      }
      if (videoEl.readyState >= 2 || (!videoEl.paused && videoEl.currentTime > 0)) {
        videoEl.classList.add('is-ready');
        setStageMotionFlag(videoEl, true, variantKind);
      }
      if (wantPlay) {
        videoEl.preload = 'auto';
        videoEl.play().catch((e) => {
          motionLog(`${videoEl.id} play() blocked: ${(e && e.name) || e}`);
        });
      } else {
        videoEl.pause();
      }
      return;
    }

    motionLog(`${videoEl.id} bind (${variantKind}) wantPlay=${wantPlay} url=${mp4Url.slice(-34)}`);
    const isEcoActive = shouldUseEcoQuality();
    const useBlob = canUseBlobCache(mp4Url, isEcoActive);
    const hasInstantBlob = useBlob && videoBlobCache.has(mp4Url);

    // Capture outgoing frame for smooth Apple Music video -> video cross-dissolve,
    // and immediately detach the old video so its frames can never bleed onto the new track.
    const capturedGhost = captureNpVideoGhost(videoEl, hasInstantBlob);
    detachVideoMedia(videoEl);
    videoEl.classList.remove('is-ready');
    // Keep full-bleed motion stage stable during instant cached video -> video cross-dissolve
    if (!(capturedGhost && hasInstantBlob)) {
      setStageMotionFlag(videoEl, false, '');
    }
    videoEl.dataset.activeSrc = mp4Url;

    if (useBlob) {
      if (hasInstantBlob) {
        const cachedBlob = videoBlobCache.get(mp4Url);
        touchBlobCache(mp4Url, cachedBlob);
        attachMediaSrcAndPlay(videoEl, mp4Url, cachedBlob, shouldPlayFn, variantKind, cacheRef);
        return;
      }
      resolveCachedBlobUrl(mp4Url, isEcoActive).then((blobUrl) => {
        if (videoEl.dataset.activeSrc !== mp4Url) return;
        attachMediaSrcAndPlay(videoEl, mp4Url, blobUrl || mp4Url, shouldPlayFn, variantKind, cacheRef);
      });
      return;
    }

    attachMediaSrcAndPlay(videoEl, mp4Url, mp4Url, shouldPlayFn, variantKind, cacheRef);
  }

  function clearVideo(videoEl) {
    if (!videoEl) return;
    if (videoEl.id === 'npCoverVideo') {
      const canCrossfade = Boolean(
        typeof state !== 'undefined' && state.isNowPlayingOpen &&
        typeof document !== 'undefined' && !document.hidden
      );
      if (canCrossfade) {
        captureNpVideoGhost(videoEl, false);
      } else {
        releaseNpVideoGhost(true);
      }
    }
    videoEl.classList.remove('is-ready');
    setStageMotionFlag(videoEl, false);
    delete videoEl.dataset.activeSrc;
    detachVideoMedia(videoEl);
  }

  // --------------------------------------------------------------------------
  // APPLE CALIBRATED ALBUM PALETTE (0ms on cached album visits)
  // --------------------------------------------------------------------------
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

  // --------------------------------------------------------------------------
  // NOW PLAYING SYNC
  // --------------------------------------------------------------------------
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

    // Lazy Video Binding: NEVER download MP4 or allocate hardware MediaCodec/ImageReader
    // while Now Playing is closed (or while app is backgrounded, or in mobile Lyrics/Queue modes)
    const isHidden = typeof document !== 'undefined' && Boolean(document.hidden);
    const isMobilePortrait = (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait());
    if (!isEnabled() || isHidden || typeof state === 'undefined' || !state.isNowPlayingOpen) {
      if (videoEl.dataset.activeSrc) {
        clearVideo(videoEl);
      }
      return;
    }

    // Audio-First Priority: NEVER download multi-MB MP4 video while librespot is still buffering audio
    if (typeof isAudioLoadingPriorityActive === 'function' && isAudioLoadingPriorityActive()) {
      return;
    }

    // On mobile Lyrics/Queue tab switch: PAUSE (keep decoded frame warm in videoEl) instead of
    // clearing src, so returning to Cover view shows the animated video INSTANTLY (0ms flash)!
    if (isMobilePortrait && state.nowPlayingMode !== 'centered') {
      if (videoEl.dataset.activeSrc) {
        videoEl.pause();
      }
      return;
    }

    if (npPreviewCanvasUrl) {
      const mode = isMobilePortrait ? 'tall' : 'square';
      videoEl.classList.add('is-spotify-canvas');
      bindVideoSource(videoEl, npPreviewCanvasUrl, shouldNowPlayingPlay, mode, { scope: 'canvas', key: npCurrentTrackId || 'preview' });
      return;
    }

    if (npCurrentData && npCurrentData.hasMotion) {
      videoEl.classList.remove('is-spotify-canvas');
      const isCenteredLandscape = !isMobilePortrait && typeof state !== 'undefined' && state.nowPlayingMode === 'centered';
      const useWideCinema = Boolean(isCenteredLandscape && npCurrentData.wideUrl);
      const mode = isMobilePortrait ? 'tall' : (useWideCinema ? 'wide' : 'square');
      const url = pickVariantUrl(npCurrentData, mode);
      motionLog(`npPlayback mode=${mode} mobile=${isMobilePortrait} open=${Boolean(state && state.isNowPlayingOpen)} playing=${Boolean(state && state.isPlaying)} npMode=${state && state.nowPlayingMode}`);
      bindVideoSource(videoEl, url, shouldNowPlayingPlay, useWideCinema ? 'wide' : mode, { scope: 'album', key: npCurrentKey });
    } else {
      const canvasEntry = (isSpotifyCanvasEnabled() && npCurrentTrackId) ? getCachedCanvas(npCurrentTrackId) : null;
      if (canvasEntry && canvasEntry.canvasUrl) {
        const mode = isMobilePortrait ? 'tall' : 'square';
        videoEl.classList.add('is-spotify-canvas');
        motionLog(`npPlayback fallback=spotify-canvas mode=${mode} id=${npCurrentTrackId}`);
        bindVideoSource(videoEl, canvasEntry.canvasUrl, shouldNowPlayingPlay, mode, { scope: 'canvas', key: npCurrentTrackId });
      } else if (videoEl.dataset.activeSrc) {
        videoEl.classList.remove('is-spotify-canvas');
        clearVideo(videoEl);
      }
    }
  }

  function deferNowPlayingForAudio(trackId = null) {
    const nextTrackId = normalizeSpotifyTrackId(trackId);
    if (nextTrackId && nextTrackId !== npCurrentTrackId) {
      npCurrentTrackId = nextTrackId;
      npPreviewCanvasUrl = '';
    }
    npRequestSeq++;
    npCurrentKey = '';
    npCurrentData = null;
    const videoEl = document.getElementById('npCoverVideo');
    if (videoEl) {
      videoEl.classList.remove('is-spotify-canvas');
      clearVideo(videoEl);
    }
  }

  async function syncNowPlaying(artistInput, album, upc = null, trackId = null) {
    const videoEl = document.getElementById('npCoverVideo');
    if (!videoEl) return;

    const nextTrackId = normalizeSpotifyTrackId(trackId);
    if (nextTrackId !== npCurrentTrackId) {
      npCurrentTrackId = nextTrackId;
      npPreviewCanvasUrl = '';
    }

    if (!isEnabled() || !album) {
      motionLog(`syncNP skip: enabled=${isEnabled()} (${getDisabledReason()}) album="${album || ''}"`);
      npCurrentKey = '';
      npCurrentData = null;
      clearVideo(videoEl);
      return;
    }

    const alreadySingle = Array.isArray(artistInput);
    const primaryArt = extractPrimaryArtist(artistInput, alreadySingle);
    const key = makeAlbumKey(primaryArt, album, true);
    if (!key) {
      npCurrentKey = '';
      npCurrentData = null;
      clearVideo(videoEl);
      return;
    }

    if (key === npCurrentKey && npCurrentData && (npCurrentData.hasMotion || !upc || npCurrentData.usedUpc)) {
      if (!npCurrentData.hasMotion && npCurrentTrackId) {
        requestNativeSpotifyCanvas(npCurrentTrackId);
      }
      syncNowPlayingPlayback();
      return;
    }

    // 0ms render if already in localStorage cache
    const cached = getCachedAlbum(key);
    if (cached && (cached.hasMotion || !upc || cached.usedUpc)) {
      motionLog(`syncNP cache-hit key="${key}" motion=${cached.hasMotion}`);
      npCurrentKey = key;
      npCurrentData = cached;
      if (!cached.hasMotion && npCurrentTrackId) {
        requestNativeSpotifyCanvas(npCurrentTrackId);
      }
      syncNowPlayingPlayback();
      return;
    }

    if (key !== npCurrentKey) {
      npCurrentKey = key;
      npCurrentData = null;
      clearVideo(videoEl);
    }

    const seq = ++npRequestSeq;
    const data = await fetchMotionData(primaryArt, album, upc, true);
    if (seq !== npRequestSeq || key !== npCurrentKey) return;

    npCurrentData = data;
    if ((!data || !data.hasMotion) && npCurrentTrackId) {
      requestNativeSpotifyCanvas(npCurrentTrackId);
    }
    syncNowPlayingPlayback();
  }

  // --------------------------------------------------------------------------
  // ALBUM DETAIL SYNC + EDITORIAL NOTES
  // --------------------------------------------------------------------------
  function shouldAlbumHeroPlay() {
    if (!shouldAllowHeroMotion()) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof state === 'undefined' || state.activeScreen !== 'album' || state.isNowPlayingOpen) return false;
    return true;
  }

  function syncAlbumPlayback() {
    const videoEl = document.getElementById('albumHeroVideo');
    if (!videoEl) return;

    if (!shouldAllowHeroMotion() || typeof state === 'undefined' || state.activeScreen !== 'album') {
      clearVideo(videoEl);
      return;
    }

    if (albumCurrentData && albumCurrentData.hasMotion) {
      const preferTall = (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait());
      const url = pickVariantUrl(albumCurrentData, preferTall);
      bindVideoSource(videoEl, url, shouldAlbumHeroPlay, preferTall ? 'tall' : 'square', { scope: 'album', key: albumCurrentKey });
    } else {
      clearVideo(videoEl);
    }
  }

  let currentAlbumEditorialNote = '';

  function closeAlbumEditorialSheet() {
    const sheet = document.getElementById('albumEditorialSheet');
    if (sheet) sheet.classList.remove('open');
  }

  function openReadingSheet({ title, subtitle, cover, text, isArtist = false, metaHtml = '' } = {}) {
    const bodyText = text ? String(text).trim() : '';
    const hasMeta = Boolean(metaHtml && String(metaHtml).trim());
    if (!bodyText && !hasMeta) return;
    const sheet = document.getElementById('albumEditorialSheet');
    if (!sheet) return;

    const coverEl = document.getElementById('albumEditorialSheetCover');
    const titleEl = document.getElementById('albumEditorialSheetTitle');
    const artistEl = document.getElementById('albumEditorialSheetArtist');
    const metaEl = document.getElementById('trackInfoMetaCard');
    const textEl = document.getElementById('albumEditorialSheetText');
    const bodyScroll = sheet.querySelector('.editorial-sheet-body');

    sheet.classList.toggle('is-artist-reading', Boolean(isArtist));
    if (coverEl && cover) coverEl.src = cover;
    if (titleEl) titleEl.textContent = title || (isArtist ? 'Acerca del artista' : 'Notas del editor');
    if (artistEl) artistEl.textContent = subtitle || '';
    if (metaEl) {
      if (hasMeta) {
        metaEl.innerHTML = metaHtml;
        metaEl.classList.remove('hidden');
      } else {
        metaEl.innerHTML = '';
        metaEl.classList.add('hidden');
      }
    }
    if (textEl) {
      textEl.textContent = bodyText;
      textEl.classList.toggle('hidden', !bodyText);
    }
    if (bodyScroll) bodyScroll.scrollTop = 0;

    sheet.classList.add('open');
  }

  if (typeof window !== 'undefined') {
    window.openReadingSheet = openReadingSheet;
  }

  function openAlbumEditorialSheet() {
    if (!currentAlbumEditorialNote) return;
    const srcCover = document.getElementById('albumDetailCover');
    const srcTitle = document.getElementById('albumDetailTitle');
    const srcArtist = document.getElementById('albumDetailArtist');
    openReadingSheet({
      title: (srcTitle && srcTitle.textContent) || 'Notas del editor',
      subtitle: (srcArtist && srcArtist.textContent) || '',
      cover: (srcCover && srcCover.src) || '',
      text: currentAlbumEditorialNote,
      isArtist: false
    });
  }

  function openArtistBioSheet() {
    const bioEl = document.getElementById('artistBioText');
    const bioText = (bioEl && bioEl.textContent) ? bioEl.textContent.trim() : '';
    if (!bioText) return;
    const srcAvatar = document.getElementById('artistHeroAvatar');
    const srcName = document.getElementById('artistHeroTitle');
    const srcSub = document.getElementById('artistHeroListeners');
    openReadingSheet({
      title: (srcName && srcName.textContent) || 'Artista',
      subtitle: (srcSub && srcSub.textContent) || 'Acerca del artista',
      cover: (srcAvatar && srcAvatar.src) || '',
      text: bioText,
      isArtist: true
    });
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
        // Preview collapses multi-paragraph newlines into clean spacing; full sheet preserves paragraphs
        textEl.textContent = note.replace(/\n+/g, ' ');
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

  function getEntityPrimaryArtist(entity) {
    if (!entity) return { name: '', exact: false };
    if (Array.isArray(entity.artists) && entity.artists[0] && entity.artists[0].name) {
      return { name: String(entity.artists[0].name).trim(), exact: true };
    }
    return { name: extractPrimaryArtist(entity.artist || '', false), exact: false };
  }

  function resetAlbumDetail() {
    albumCurrentKey = '';
    albumCurrentData = null;
    const videoEl = document.getElementById('albumHeroVideo');
    if (videoEl) clearVideo(videoEl);
    renderAlbumEditorialUI(null, true);
  }

  function hasFreshAlbumCache(entity) {
    const nonAlbumTypes = new Set(['playlist', 'liked', 'artist', 'mix']);
    if (!entity || !entity.title || nonAlbumTypes.has(entity.type) || entity.id === 'liked_songs') return false;
    const art = getEntityPrimaryArtist(entity);
    const key = makeAlbumKey(art.name, entity.title, true);
    const cached = getCachedAlbum(key);
    return Boolean(cached && (cached.hasMotion || !entity.upc || cached.usedUpc));
  }

  async function syncAlbumDetail(entity) {
    const videoEl = document.getElementById('albumHeroVideo');
    if (!videoEl) return;

    const nonAlbumTypes = new Set(['playlist', 'liked', 'artist', 'mix']);
    if (!entity || !entity.title || nonAlbumTypes.has(entity.type) || entity.id === 'liked_songs') {
      resetAlbumDetail();
      return;
    }

    const art = getEntityPrimaryArtist(entity);
    const key = makeAlbumKey(art.name, entity.title, true);
    if (!key) {
      resetAlbumDetail();
      return;
    }

    if (key === albumCurrentKey && albumCurrentData && (albumCurrentData.hasMotion || !entity.upc || albumCurrentData.usedUpc)) {
      renderAlbumEditorialUI(albumCurrentData, true);
      if (albumCurrentData.colors) applyAppleAlbumTheme(albumCurrentData.colors);
      syncAlbumPlayback();
      return;
    }

    // Immediate 0ms reuse if this exact album is already loaded in Now Playing (hot HTTP cache + 0 Worker calls)
    if (key === npCurrentKey && npCurrentData && (npCurrentData.hasMotion || !entity.upc || npCurrentData.usedUpc)) {
      albumCurrentKey = key;
      albumCurrentData = npCurrentData;
      renderAlbumEditorialUI(npCurrentData, true);
      if (npCurrentData.colors) applyAppleAlbumTheme(npCurrentData.colors);
      syncAlbumPlayback();
      return;
    }

    // Immediate 0ms render if already in localStorage/memory cache (zero layout shift & zero color jump!)
    const cachedEntry = getCachedAlbum(key);
    if (cachedEntry && (cachedEntry.hasMotion || !entity.upc || cachedEntry.usedUpc)) {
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
    const data = await fetchMotionData(art.name, entity.title, entity.upc || null, true);
    if (seq !== albumRequestSeq || key !== albumCurrentKey) return;

    albumCurrentData = data;
    renderAlbumEditorialUI(data, false);
    // Keep our own instant 0ms color.js palette on first uncached load so Album tint never flashes
    syncAlbumPlayback();
  }

  // --------------------------------------------------------------------------
  // ARTIST DETAIL SYNC (Unified 1-request Video + Bio + Transparent PNG Logo)
  // --------------------------------------------------------------------------
  function shouldArtistVideoPlay() {
    if (!shouldAllowHeroMotion()) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof state === 'undefined' || state.activeScreen !== 'artist' || state.isNowPlayingOpen) return false;
    return true;
  }

  function syncArtistVideoPlayback() {
    const videoEl = document.getElementById('artistHeroVideo');
    if (!videoEl) return;

    if (!shouldAllowHeroMotion() || typeof state === 'undefined' || state.activeScreen !== 'artist') {
      clearVideo(videoEl);
      return;
    }

    if (artistVideoCurrentData && artistVideoCurrentData.hasMotion) {
      const isMobilePortrait = (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait());
      const useEco = shouldUseEcoQuality();
      const tall = (useEco && artistVideoCurrentData.tallUrlEco) ? artistVideoCurrentData.tallUrlEco : artistVideoCurrentData.tallUrl;
      const square = (useEco && artistVideoCurrentData.squareUrlEco) ? artistVideoCurrentData.squareUrlEco : artistVideoCurrentData.squareUrl;
      const wide = (useEco && artistVideoCurrentData.wideUrlEco) ? artistVideoCurrentData.wideUrlEco : artistVideoCurrentData.wideUrl;
      const url = isMobilePortrait
        ? (tall || square || wide)
        : (wide || square || tall);
      const variantKind = (!isMobilePortrait && wide && url === wide)
        ? 'wide'
        : (isMobilePortrait ? 'tall' : 'square');
      bindVideoSource(videoEl, url, shouldArtistVideoPlay, variantKind, { scope: 'artist', key: artistVideoCurrentKey });
    } else {
      clearVideo(videoEl);
    }
  }

  function syncArtistBioClampUI(bio) {
    const bioCard = document.getElementById('artistBioCard');
    const moreBtn = document.getElementById('artistBioMoreBtn');
    const isLong = Boolean(bio && bio.length > 220);
    if (bioCard) bioCard.classList.toggle('is-clamped', isLong);
    if (moreBtn) moreBtn.classList.toggle('hidden', !isLong);
  }

  function renderArtistBioUI(data) {
    const bio = (data && data.bio) ? String(data.bio).trim() : '';
    if (!bio) return;
    const bioEl = document.getElementById('artistBioText');
    if (bioEl) bioEl.textContent = bio;
    syncArtistBioClampUI(bio);
  }

  async function syncArtistHeroVideo(artistName, preloadedData = null) {
    const videoEl = document.getElementById('artistHeroVideo');

    if (!artistName) {
      artistVideoCurrentKey = '';
      artistVideoCurrentData = null;
      if (videoEl) clearVideo(videoEl);
      return;
    }

    const cleanName = extractPrimaryArtist(artistName, true);
    const key = makeArtistKey(cleanName);
    if (!key) {
      artistVideoCurrentKey = '';
      artistVideoCurrentData = null;
      if (videoEl) clearVideo(videoEl);
      return;
    }

    if (!preloadedData && key === artistVideoCurrentKey && artistVideoCurrentData) {
      syncArtistVideoPlayback();
      renderArtistBioUI(artistVideoCurrentData);
      return;
    }

    const seq = ++artistVideoSeq;
    artistVideoCurrentKey = key;

    const cached = preloadedData || getCachedArtist(key);
    if (cached) {
      artistVideoCurrentData = cached;
      renderArtistBioUI(cached);
      if (isEnabled()) syncArtistVideoPlayback();
      else if (videoEl) clearVideo(videoEl);
      return;
    }

    artistVideoCurrentData = null;
    if (videoEl) clearVideo(videoEl);

    const data = await fetchArtistEnrichment(cleanName);
    if (seq !== artistVideoSeq || key !== artistVideoCurrentKey) return;

    artistVideoCurrentData = data;
    renderArtistBioUI(data);
    if (isEnabled()) syncArtistVideoPlayback();
  }

  function resetArtistDetail() {
    artistLogoSeq++;
    artistVideoSeq++;
    artistVideoCurrentKey = '';
    artistVideoCurrentData = null;
    const videoEl = document.getElementById('artistHeroVideo');
    if (videoEl) clearVideo(videoEl);
    const logoEl = document.getElementById('artistHeroLogo');
    const titleEl = document.getElementById('artistHeroTitle');
    const skelEl = document.getElementById('artistHeroLogoSkeleton');
    if (logoEl) {
      logoEl.onload = null;
      logoEl.onerror = null;
      logoEl.classList.add('hidden');
      logoEl.classList.remove('is-loaded');
      logoEl.removeAttribute('src');
    }
    if (skelEl) skelEl.classList.add('hidden');
    if (titleEl) titleEl.classList.remove('has-artist-logo');
  }

  async function syncArtistLogo(artistName) {
    const cleanName = extractPrimaryArtist(artistName, true);
    const key = makeArtistKey(cleanName);
    const cached = key ? getCachedArtist(key) : null;

    const logoEl = document.getElementById('artistHeroLogo');
    const titleEl = document.getElementById('artistHeroTitle');
    const skelEl = document.getElementById('artistHeroLogoSkeleton');
    const videoEl = document.getElementById('artistHeroVideo');

    // Limpiar inmediatamente el video del artista anterior antes de cualquier await
    if (!key || key !== artistVideoCurrentKey) {
      artistVideoCurrentKey = '';
      artistVideoCurrentData = null;
      if (videoEl) clearVideo(videoEl);
    }

    if (!logoEl || !titleEl) {
      syncArtistHeroVideo(cleanName, cached);
      return;
    }

    const hasCachedLogo = Boolean(cached && cached.logoUrl);
    const hasCachedMiss = Boolean(cached && !cached.logoUrl);

    logoEl.onload = null;
    logoEl.onerror = null;

    if (!cleanName || !key || hasCachedMiss) {
      if (skelEl) skelEl.classList.add('hidden');
      logoEl.classList.add('hidden');
      logoEl.classList.remove('is-loaded');
      logoEl.removeAttribute('src');
      titleEl.classList.remove('has-artist-logo');
      syncArtistHeroVideo(cleanName, cached);
      return;
    }

    if (hasCachedLogo) {
      // Cached logo: hide text title immediately (0ms, no text flash)
      titleEl.classList.add('has-artist-logo');
      if (logoEl.src === cached.logoUrl && logoEl.complete && logoEl.naturalWidth > 0) {
        if (skelEl) skelEl.classList.add('hidden');
        logoEl.classList.remove('hidden');
        logoEl.classList.add('is-loaded');
        syncArtistHeroVideo(cleanName, cached);
        return;
      }
      logoEl.classList.add('hidden');
      logoEl.classList.remove('is-loaded');
      logoEl.removeAttribute('src');
      if (skelEl) skelEl.classList.remove('hidden');
    } else {
      // Unknown yet: show sleek skeleton pill while single unified Worker request resolves
      if (skelEl) skelEl.classList.remove('hidden');
      logoEl.classList.add('hidden');
      logoEl.classList.remove('is-loaded');
      logoEl.removeAttribute('src');
      titleEl.classList.add('has-artist-logo');
    }

    const seq = ++artistLogoSeq;
    let fallbackTimer = null;
    const armFallbackTimer = (delayMs) => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      fallbackTimer = setTimeout(() => {
        if (seq === artistLogoSeq && !logoEl.classList.contains('is-loaded')) {
          if (skelEl) skelEl.classList.add('hidden');
          logoEl.classList.add('hidden');
          titleEl.classList.remove('has-artist-logo');
        }
      }, delayMs);
    };

    if (!hasCachedLogo) {
      // Dar margen real al Worker + descarga del PNG para evitar flash Skeleton -> Texto -> Pop Logo
      armFallbackTimer(2800);
    }

    // SINGLE unified Worker request resolves logo + hero motion video + bio + colors together!
    const data = cached || await fetchArtistEnrichment(cleanName);
    if (seq !== artistLogoSeq) return;

    // Feed the exact same result into artist hero video + bio (zero extra HTTP calls!)
    syncArtistHeroVideo(cleanName, data);

    if (!data || !data.logoUrl) {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (skelEl) skelEl.classList.add('hidden');
      logoEl.classList.add('hidden');
      logoEl.classList.remove('is-loaded');
      titleEl.classList.remove('has-artist-logo');
      return;
    }

    // Ya sabemos que el artista SÍ tiene logo: dar tiempo limpio a la descarga del PNG antes de caer a texto
    armFallbackTimer(2200);

    logoEl.alt = cleanName;
    logoEl.onload = () => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (seq !== artistLogoSeq || !logoEl.naturalWidth) return;
      if (skelEl) skelEl.classList.add('hidden');
      logoEl.classList.remove('hidden');
      logoEl.classList.add('is-loaded');
      titleEl.classList.add('has-artist-logo');
    };
    logoEl.onerror = () => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (seq !== artistLogoSeq) return;
      if (skelEl) skelEl.classList.add('hidden');
      logoEl.classList.add('hidden');
      logoEl.classList.remove('is-loaded');
      titleEl.classList.remove('has-artist-logo');
    };
    logoEl.src = data.logoUrl;
  }

  // Dedicated Universal Reading Sheet ("Notas del editor" & "Acerca del artista") triggers
  document.addEventListener('click', (e) => {
    if (!e.target || !e.target.closest) return;
    if (e.target.closest('#albumEditorialWrap')) {
      e.stopPropagation();
      openAlbumEditorialSheet();
      return;
    }
    if (e.target.closest('#artistBioMoreBtn') || (e.target.closest('#artistBioCard.is-clamped') && !e.target.closest('.artist-genre-pill'))) {
      e.stopPropagation();
      openArtistBioSheet();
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

  // React dynamically to Wi-Fi <-> Cellular transitions (swap HD <-> Eco or pause on 'wifi' mode)
  if (typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.subscribe === 'function') {
    NetworkPolicy.subscribe(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      refreshAll();
    });
  }

  // Pause immediately when backgrounded; after 2s release hardware MediaCodec + GPU surfaces completely
  let bgClearTimer = null;
  document.addEventListener('visibilitychange', () => {
    clearTimeout(bgClearTimer);
    bgClearTimer = null;
    if (document.hidden) {
      pauseAll();
      bgClearTimer = setTimeout(() => {
        if (typeof document !== 'undefined' && document.hidden) {
          clearVideo(document.getElementById('npCoverVideo'));
          clearVideo(document.getElementById('albumHeroVideo'));
          clearVideo(document.getElementById('artistHeroVideo'));
        }
      }, 2000);
    } else {
      syncNowPlayingPlayback();
      syncAlbumPlayback();
      syncArtistVideoPlayback();
    }
  });

  function clearCache() {
    cacheMap = {};
    artistCacheMap = {};
    canvasCacheMap = {};
    canvasRequestedIds.clear();
    npCurrentKey = '';
    npCurrentData = null;
    npPreviewCanvasUrl = '';
    albumCurrentKey = '';
    albumCurrentData = null;
    artistVideoCurrentKey = '';
    artistVideoCurrentData = null;
    try {
      if (typeof safeStorage !== 'undefined') {
        safeStorage.removeItem(STORAGE_KEY);
        safeStorage.removeItem(ARTIST_STORAGE_KEY);
        safeStorage.removeItem(CANVAS_STORAGE_KEY);
      }
      if (typeof caches !== 'undefined') {
        caches.delete(ECO_VIDEO_CACHE_NAME).catch(() => { });
      }
    } catch (_) { }
    motionLog('Cache cleared manually');
    refreshAll();
  }

  // Wi-Fi-only lightweight prewarm: caches next track's motion metadata + first 256 KB of MP4 header
  // in the browser HTTP cache (zero extra GPU RAM, silently skipped on cellular/Data Saver).
  const prewarmedMp4Urls = new Set();
  async function prewarmNextAlbum(artist, album, upc = null) {
    if (!isEnabled() || !album) return;
    if (typeof isAudioLoadingPriorityActive === 'function' && isAudioLoadingPriorityActive()) return;
    const isMetered = Boolean(
      (typeof NetworkPolicy !== 'undefined' && typeof NetworkPolicy.isMetered === 'function' && NetworkPolicy.isMetered()) ||
      (typeof navigator !== 'undefined' && navigator.connection && (navigator.connection.saveData || /^(slow-)?2g|3g|4g$/i.test(navigator.connection.effectiveType || '') && navigator.connection.type === 'cellular'))
    );
    if (isMetered) return;
    const primaryArt = getPrimaryArtist(artist);
    const key = makeAlbumKey(primaryArt, album, true);
    if (!key || key === npCurrentKey) return;
    const data = getCachedAlbum(key) || await fetchMotionData(primaryArt, album, upc, true).catch(() => null);
    if (!data || !data.hasMotion) return;
    const mp4Url = data.squareUrl || data.tallUrl || data.wideUrl || '';
    if (!mp4Url || prewarmedMp4Urls.has(mp4Url)) return;
    prewarmedMp4Urls.add(mp4Url);
    if (prewarmedMp4Urls.size > 16) prewarmedMp4Urls.clear();
    try {
      fetch(mp4Url, { headers: { Range: 'bytes=0-262143' }, priority: 'low' }).catch(() => { });
    } catch (_) { }
  }

  return {
    syncNowPlaying,
    deferNowPlayingForAudio,
    syncNowPlayingPlayback,
    syncAlbumDetail,
    resetAlbumDetail,
    hasFreshAlbumCache,
    syncAlbumPlayback,
    syncArtistLogo,
    syncArtistHeroVideo,
    syncArtistVideoPlayback,
    resetArtistDetail,
    pauseAll,
    refreshAll,
    clearCache,
    prewarmNextAlbum,
    registerSpotifyCanvas,
    previewSpotifyCanvas,
    getNowPlayingData: () => npCurrentData
  };
})();
