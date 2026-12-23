/* ==========================================================================
   SERVICE: Dynamic Word-Sparkle Resolver & Crafted Vector SVG Packs
   Replaces static white word-completion stars (✦) with dynamic, themed
   vector sparkles driven by src/data/lyric-fx.json (Track -> Artist -> Lyrics).
   Zero background canvas, zero RAF overhead, 100% GPU-composited CSS glints.
   ========================================================================== */
'use strict';

window.LyricFx = (function createWordSparkleFxEngine() {
  const RULES_URL = 'src/data/lyric-fx.json?v=2.1';

  const SHAPE_SVGS = {
    star4: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1.2L14.4 9.6L22.8 12L14.4 14.4L12 22.8L9.6 14.4L1.2 12L9.6 9.6Z"/></svg>',
    star5: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1.6l2.9 6.3 6.9.8-5.1 4.7 1.4 6.8L12 16.8 5.9 20.2l1.4-6.8-5.1-4.7 6.9-.8z"/></svg>',
    spark_ray: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1.5C13.1 7.2 13.7 9.8 14.8 12C13.7 14.2 13.1 16.8 12 22.5C10.9 16.8 10.3 14.2 9.2 12C10.3 9.8 10.9 7.2 12 1.5Z"/></svg>',
    plume_streak: '<svg viewBox="0 0 12 36" fill="currentColor" aria-hidden="true"><path d="M6 1.2C7.9 1.2 9.1 3.4 8.6 6.2L6.8 33.8C6.6 35.1 5.4 35.1 5.2 33.8L3.4 6.2C2.9 3.4 4.1 1.2 6 1.2Z" opacity="0.92"/><circle cx="6" cy="4.2" r="2.2" fill="#FFFFFF" opacity="0.95"/></svg>',
    plume_smoke: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="12" r="10" opacity="0.72"/></svg>',
    kiss: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M2.2 11.4c2.1-2.5 4.9-4.1 7.1-3.1 1.1.5 1.9 1.2 2.7 1.2s1.6-.7 2.7-1.2c2.2-1 5 .6 7.1 3.1-2.1 1.1-4.8 1.4-9.8 1.4s-7.7-.3-9.8-1.4z"/><path d="M3.1 13.6c2.4.9 5.3 1.2 8.9 1.2s6.5-.3 8.9-1.2c-1.8 3.1-4.9 5-8.9 5s-7.1-1.9-8.9-5z"/></svg>',
    heart: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21.2l-1.4-1.3C5.3 15.1 2 12.1 2 8.4 2 5.4 4.4 3 7.4 3c1.7 0 3.4.8 4.6 2.1C13.2 3.8 14.9 3 16.6 3 19.6 3 22 5.4 22 8.4c0 3.7-3.3 6.7-8.6 11.5L12 21.2z"/></svg>',
    moon: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M19.8 14.9A8.6 8.6 0 0 1 9.1 4.2a.8.8 0 0 0-1-.95A9.6 9.6 0 1 0 20.75 15.9a.8.8 0 0 0-.95-1z"/></svg>',
    flame: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12.8 2.2c.4 3.2-1.2 5.3-2.6 7-1.1 1.3-2 2.4-2 4.1 0 1.4.8 2.6 2 3.2-.6-1.1-.4-2.4.5-3.4.5-.6 1.2-1.2 1.7-2.1.7 1.4 1.8 2.6 1.8 4.4 0 .6-.1 1.1-.4 1.6 1.9-.9 3.2-2.8 3.2-5.1 0-3.5-2.1-6.9-4.2-9.7z"/><path d="M12 22a6.8 6.8 0 0 1-6.8-6.8c0-3.3 2.1-5.8 4.1-8.1 1.2-1.4 2.3-2.8 2.3-4.9 3.6 2.6 7.2 7.2 7.2 12.6A6.8 6.8 0 0 1 12 22z" opacity="0.32"/></svg>',
    drop: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.3C12 2.3 5.4 10.1 5.4 14.9A6.6 6.6 0 0 0 18.6 14.9C18.6 10.1 12 2.3 12 2.3Z"/></svg>'
  };

  const DEFAULT_PACK = {
    name: 'default',
    motion: 'float',
    count: 3,
    items: [
      { shape: 'star4', svg: SHAPE_SVGS.star4, color: '#FFFFFF', glow: 'rgba(255, 255, 255, 0.92)', size: 13 },
      { shape: 'star4', svg: SHAPE_SVGS.star4, color: '#FFFFFF', glow: 'rgba(255, 255, 255, 0.88)', size: 9.5 },
      { shape: 'star4', svg: SHAPE_SVGS.star4, color: '#FFFFFF', glow: 'rgba(255, 255, 255, 0.85)', size: 8.5 }
    ]
  };

  let rules = (typeof window !== 'undefined' && window.LYRIC_FX_RULES) ? window.LYRIC_FX_RULES : null;
  let currentTrackSig = '';
  let activeProfile = null;

  function normalizeText(raw) {
    return String(raw || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isEnabled() {
    return (typeof state === 'undefined' || state.lyricFxEnabled !== false);
  }

  function getRules() {
    if (!rules && typeof window !== 'undefined' && window.LYRIC_FX_RULES) {
      rules = window.LYRIC_FX_RULES;
    }
    return rules;
  }

  function countWordHits(normBody, words) {
    if (!normBody || !Array.isArray(words) || words.length === 0) return 0;
    const padded = ` ${normBody} `;
    let hits = 0;
    for (let i = 0; i < words.length; i++) {
      const w = normalizeText(words[i]);
      if (!w) continue;
      const needle = ` ${w} `;
      let pos = 0;
      while ((pos = padded.indexOf(needle, pos)) !== -1) {
        hits++;
        pos += needle.length - 1;
      }
    }
    return hits;
  }

  function textMatchesAnyWord(normText, words) {
    if (!normText || !Array.isArray(words) || words.length === 0) return false;
    const padded = ` ${normText} `;
    for (let i = 0; i < words.length; i++) {
      const w = normalizeText(words[i]);
      if (w && padded.includes(` ${w} `)) return true;
    }
    return false;
  }

  function hydratePack(packName) {
    const r = getRules();
    if (!packName || !r || !r.packs || !r.packs[packName]) return DEFAULT_PACK;
    const raw = r.packs[packName];
    const items = (Array.isArray(raw.items) ? raw.items : []).map(it => ({
      shape: it.shape || 'star4',
      svg: SHAPE_SVGS[it.shape] || SHAPE_SVGS.star4,
      color: it.color || '#FFFFFF',
      glow: it.glow || 'rgba(255, 255, 255, 0.90)',
      size: Number(it.size) || 12
    }));
    if (items.length === 0) return DEFAULT_PACK;
    return {
      name: packName,
      motion: raw.motion || 'float',
      count: Number(raw.count) || items.length,
      items
    };
  }

  function analyzeTrack({ trackId = '', title = '', artist = '', lyrics = [] } = {}) {
    const sig = `${trackId || ''}|${title || ''}|${artist || ''}|${Array.isArray(lyrics) ? lyrics.length : 0}`;
    if (sig === currentTrackSig && activeProfile) return activeProfile;
    currentTrackSig = sig;

    const loaded = getRules();
    if (!loaded) return null;

    const normTitle = normalizeText(title);
    const normArtist = normalizeText(artist);
    const fullLyricsNorm = Array.isArray(lyrics)
      ? normalizeText(lyrics.map(l => (l && (l.text || (Array.isArray(l.words) ? l.words.map(w => w.text).join(' ') : ''))) || '').join(' '))
      : '';

    let primaryPack = null;
    let triggerWords = [];
    let sourceTier = 'default';

    // Tier 1: Exact Track Override
    const trackRules = Array.isArray(loaded.tracks) ? loaded.tracks : [];
    const matchedTrack = trackRules.find(tr => {
      if (tr.trackId && trackId && tr.trackId === trackId) return true;
      const tMatch = tr.matchTitle ? normTitle.includes(normalizeText(tr.matchTitle)) : false;
      const aMatch = tr.matchArtist ? normArtist.includes(normalizeText(tr.matchArtist)) : true;
      return tMatch && aMatch;
    });

    if (matchedTrack) {
      primaryPack = matchedTrack.pack || null;
      triggerWords = Array.isArray(matchedTrack.triggerWords) ? matchedTrack.triggerWords : [];
      sourceTier = 'track';
    } else {
      // Tier 2: Artist Profile
      const artistRules = Array.isArray(loaded.artists) ? loaded.artists : [];
      const matchedArtist = artistRules.find(ar => ar.match && normArtist.includes(normalizeText(ar.match)));
      if (matchedArtist) {
        primaryPack = matchedArtist.pack || null;
        triggerWords = Array.isArray(matchedArtist.triggerWords) ? matchedArtist.triggerWords : [];
        sourceTier = 'artist';
      }
    }

    // Tier 3: Automatic Lyric Density Analysis + Live Keyword Index
    const kwRules = Array.isArray(loaded.keywords) ? loaded.keywords : [];
    let bestKwRule = null;
    let bestKwHits = 0;
    const songKeywords = [];

    for (let i = 0; i < kwRules.length; i++) {
      const kw = kwRules[i];
      if (!kw || !kw.pack || !Array.isArray(kw.words)) continue;
      const hits = countWordHits(fullLyricsNorm, kw.words);
      if (hits >= 1) {
        songKeywords.push({ id: kw.id, pack: kw.pack, words: kw.words, hits });
      }
      if (hits >= (kw.minSongHits || 2) && hits > bestKwHits) {
        bestKwHits = hits;
        bestKwRule = kw;
      }
    }

    if (!primaryPack && bestKwRule) {
      primaryPack = bestKwRule.pack;
      sourceTier = `keyword:${bestKwRule.id}(${bestKwHits})`;
    }

    activeProfile = {
      sourceTier,
      primaryPack,
      triggerWords,
      songKeywords
    };

    return activeProfile;
  }

  function ensureActiveProfile() {
    if (activeProfile) return activeProfile;
    if (typeof state !== 'undefined' && (state.playingTrackTitle || state.playingArtist)) {
      return analyzeTrack({
        trackId: state.playingTrackId || '',
        title: state.playingTrackTitle || '',
        artist: state.playingArtist || '',
        lyrics: Array.isArray(state.activeLyrics) ? state.activeLyrics : []
      });
    }
    return null;
  }

  function matchDirectPackForWord(wordText, lineText = '') {
    if (!isEnabled()) return null;
    const profile = ensureActiveProfile();
    if (!profile) return null;
    const normWord = normalizeText(wordText);
    const normLine = normalizeText(lineText);
    if (!normWord && !normLine) return null;

    // 1. Direct match on the completed word against song's keyword packs (e.g. "beso" -> kiss, "amor" -> love)
    for (let i = 0; i < profile.songKeywords.length; i++) {
      const kw = profile.songKeywords[i];
      if (normWord && textMatchesAnyWord(normWord, kw.words)) {
        return kw.pack;
      }
    }

    // 2. Signature track/artist trigger word on this word or multi-word phrase (e.g. "Puerto Rico")
    if (profile.primaryPack && profile.triggerWords.length > 0) {
      if (normWord && textMatchesAnyWord(normWord, profile.triggerWords)) {
        return profile.primaryPack;
      }
      if (normWord && normLine) {
        for (let i = 0; i < profile.triggerWords.length; i++) {
          const phrase = normalizeText(profile.triggerWords[i]);
          if (phrase.includes(' ') && phrase.endsWith(` ${normWord}`) && textMatchesAnyWord(normLine, [phrase])) {
            return profile.primaryPack;
          }
        }
      }
    }

    return null;
  }

  function isKeywordTriggerWord(wordText, lineText = '') {
    return Boolean(matchDirectPackForWord(wordText, lineText));
  }

  function resolveWordSparkle(wordText = '', lineText = '') {
    if (!isEnabled()) return DEFAULT_PACK;
    if (!getRules()) return DEFAULT_PACK;
    const profile = ensureActiveProfile();

    // 1. Direct word match wins immediately (e.g. "beso" pops a kiss even inside another song!)
    const directPack = matchDirectPackForWord(wordText, lineText);
    if (directPack) return hydratePack(directPack);

    // 2. Song/Artist/Dominant-theme profile pack (e.g. Bad Bunny -> pr_fireworks, love song -> love)
    if (profile && profile.primaryPack) {
      return hydratePack(profile.primaryPack);
    }

    return DEFAULT_PACK;
  }

  return {
    analyzeTrack,
    isKeywordTriggerWord,
    resolveWordSparkle,
    getActiveProfile: () => activeProfile,
    syncPlayback: () => { }
  };
})();
