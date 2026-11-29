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
  const STORAGE_KEY = 'sp_motion_artwork_cache_v6';
  const LOGO_STORAGE_KEY = 'sp_artist_logo_cache_v1';
  const HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;    // 7 days
  const MISS_TTL_MS = 6 * 60 * 60 * 1000;        // 6 hours
  const LOGO_HIT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
  const LOGO_MISS_TTL_MS = 24 * 60 * 60 * 1000;  // 24 hours
  const MAX_CACHE_ENTRIES = 120;

  let cacheMap = loadCache(STORAGE_KEY);
  let logoCacheMap = loadCache(LOGO_STORAGE_KEY);
  const inFlight = new Map();
  const logoInFlight = new Map();

  let npRequestSeq = 0;
  let npCurrentKey = '';
  let npCurrentData = null;

  let albumRequestSeq = 0;
  let albumCurrentKey = '';
  let albumCurrentData = null;

  let artistLogoSeq = 0;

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

  function makeKey(artist, album) {
    const a = normalize(primaryArtist(artist));
    const b = normalize(album);
    if (!b) return '';
    return `${a}::${b}`;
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
    } catch (_) {}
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
          audioBadges: null,
          editorialNote: null
        };

        for (const appleUrl of candidateUrls) {
          const res = await fetch(`${WORKER_URL}/?url=${encodeURIComponent(appleUrl)}`);
          if (!res.ok) continue;
          const json = await res.json();
          if (json && json.found) {
            if (!entry.audioBadges && json.audioBadges) entry.audioBadges = json.audioBadges;
            if (!entry.editorialNote && json.editorialNote) entry.editorialNote = json.editorialNote;
            if (json.hasMotion && (json.tallUrl || json.squareUrl)) {
              entry.hasMotion = true;
              entry.tallUrl = json.tallUrl || null;
              entry.squareUrl = json.squareUrl || null;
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
    return typeof state !== 'undefined' && state.motionArtworkEnabled !== false;
  }

  function pickVariantUrl(data, preferTall) {
    if (!data || !data.hasMotion) return null;
    return preferTall ? (data.tallUrl || data.squareUrl) : (data.squareUrl || data.tallUrl);
  }

  function bindVideoSource(videoEl, mp4Url, shouldPlayFn) {
    if (!videoEl) return;
    if (!mp4Url) {
      clearVideo(videoEl);
      return;
    }

    const wantPlay = typeof shouldPlayFn === 'function' ? Boolean(shouldPlayFn()) : Boolean(shouldPlayFn);

    if (videoEl.dataset.activeSrc === mp4Url) {
      if (videoEl.readyState >= 2) {
        videoEl.classList.add('is-ready');
      }
      if (wantPlay) {
        videoEl.play().catch(() => {});
      } else {
        videoEl.pause();
      }
      return;
    }

    videoEl.classList.remove('is-ready');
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
      const playNow = typeof shouldPlayFn === 'function' ? Boolean(shouldPlayFn()) : Boolean(shouldPlayFn);
      if (playNow) {
        videoEl.play().catch(() => {});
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
    videoEl.onloadeddata = null;
    videoEl.oncanplay = null;
    videoEl.onerror = null;
    try { videoEl.pause(); } catch (_) {}
    if (videoEl.dataset.activeSrc) {
      delete videoEl.dataset.activeSrc;
      videoEl.removeAttribute('src');
      try { videoEl.load(); } catch (_) {}
    }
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
      const preferTall = (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait());
      const url = pickVariantUrl(npCurrentData, preferTall);
      bindVideoSource(videoEl, url, shouldNowPlayingPlay);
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
    if (seq !== npRequestSeq || key !== npCurrentKey || !isEnabled()) return;

    npCurrentData = data;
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

  function renderAlbumEditorialUI(data) {
    const badgesEl = document.getElementById('albumAudioBadges');
    const wrapEl = document.getElementById('albumEditorialWrap');
    const textEl = document.getElementById('albumEditorialText');
    const moreBtn = document.getElementById('albumEditorialMoreBtn');

    if (badgesEl) {
      const b = data && data.audioBadges ? data.audioBadges : null;
      const pills = [];
      if (b && b.dolbyAtmos) {
        pills.push('<span class="audio-badge-pill">Dolby Atmos</span>');
      }
      if (b && b.hiResLossless) {
        pills.push('<span class="audio-badge-pill">Hi-Res Lossless</span>');
      } else if (b && b.lossless) {
        pills.push('<span class="audio-badge-pill">Lossless</span>');
      }
      if (b && b.digitalMaster) {
        pills.push('<span class="audio-badge-pill">Digital Master</span>');
      }
      if (pills.length > 0) {
        badgesEl.innerHTML = pills.join('');
        badgesEl.classList.remove('hidden');
      } else {
        badgesEl.innerHTML = '';
        badgesEl.classList.add('hidden');
      }
    }

    if (wrapEl && textEl) {
      const note = (data && data.editorialNote) ? String(data.editorialNote).trim() : '';
      wrapEl.classList.remove('is-expanded');
      if (note) {
        textEl.textContent = note;
        wrapEl.classList.remove('hidden');
        if (moreBtn) {
          moreBtn.textContent = 'MÁS';
          moreBtn.classList.toggle('hidden', note.length < 110);
        }
      } else {
        textEl.textContent = '';
        wrapEl.classList.add('hidden');
      }
    }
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
      renderAlbumEditorialUI(albumCurrentData);
      syncAlbumPlayback();
      return;
    }

    albumCurrentKey = key;
    if (!albumCurrentData || !albumCurrentData.hasMotion) {
      albumCurrentData = null;
      clearVideo(videoEl);
      renderAlbumEditorialUI(null);
    }

    const seq = ++albumRequestSeq;
    const data = await fetchMotionData(artist, entity.title, entity.upc || null);
    if (seq !== albumRequestSeq || key !== albumCurrentKey) return;

    albumCurrentData = data;
    renderAlbumEditorialUI(data);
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

  async function syncArtistLogo(artistName) {
    const logoEl = document.getElementById('artistHeroLogo');
    const titleEl = document.getElementById('artistHeroTitle');
    if (!logoEl || !titleEl) return;

    // Always restore text title immediately (0ms fallback, zero flash)
    logoEl.classList.add('hidden');
    logoEl.classList.remove('is-loaded');
    logoEl.onload = null;
    logoEl.onerror = null;
    titleEl.classList.remove('has-artist-logo');

    if (!artistName) return;

    const seq = ++artistLogoSeq;
    const data = await fetchArtistLogoData(artistName);
    if (seq !== artistLogoSeq || !data || !data.logoUrl) return;

    logoEl.alt = artistName;
    logoEl.onload = () => {
      if (seq !== artistLogoSeq || !logoEl.naturalWidth) return;
      logoEl.classList.remove('hidden');
      logoEl.classList.add('is-loaded');
      titleEl.classList.add('has-artist-logo');
    };
    logoEl.onerror = () => {
      if (seq !== artistLogoSeq) return;
      logoEl.classList.add('hidden');
      titleEl.classList.remove('has-artist-logo');
    };
    logoEl.src = data.logoUrl;
  }

  // Editorial "MÁS / MENOS" toggle listener
  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('#albumEditorialMoreBtn') : null;
    if (!btn) return;
    e.stopPropagation();
    const wrap = document.getElementById('albumEditorialWrap');
    if (!wrap) return;
    const expanded = wrap.classList.toggle('is-expanded');
    btn.textContent = expanded ? 'MENOS' : 'MÁS';
  });

  function pauseAll() {
    const npVid = document.getElementById('npCoverVideo');
    const albVid = document.getElementById('albumHeroVideo');
    if (npVid) try { npVid.pause(); } catch (_) {}
    if (albVid) try { albVid.pause(); } catch (_) {}
  }

  function refreshAll() {
    if (!isEnabled()) {
      clearVideo(document.getElementById('npCoverVideo'));
      clearVideo(document.getElementById('albumHeroVideo'));
      return;
    }
    if (typeof state !== 'undefined' && state.playingAlbumTitle) {
      syncNowPlaying(state.playingArtist || '', state.playingAlbumTitle);
    }
    if (typeof state !== 'undefined' && state.activeScreen === 'album' && typeof liveCatalog !== 'undefined') {
      const entity = liveCatalog.entities[state.selectedEntityId];
      if (entity) syncAlbumDetail(entity);
    }
  }

  // React to Portrait <-> Landscape orientation changes (swap 3:4 tall <-> 1:1 square)
  if (typeof Viewport !== 'undefined' && typeof Viewport.onChange === 'function') {
    Viewport.onChange(() => {
      syncNowPlayingPlayback();
      syncAlbumPlayback();
    });
  }

  // Pause videos when tab/app goes to background to save battery
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      pauseAll();
    } else {
      syncNowPlayingPlayback();
      syncAlbumPlayback();
    }
  });

  return {
    syncNowPlaying,
    syncNowPlayingPlayback,
    syncAlbumDetail,
    syncAlbumPlayback,
    syncArtistLogo,
    pauseAll,
    refreshAll
  };
})();
