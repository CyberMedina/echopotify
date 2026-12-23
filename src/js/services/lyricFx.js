/* ==========================================================================
   SERVICE: Reactive Lyric Visual Effects Engine (Canvas 2D, 60fps)
   3-tier scalable rule matcher:
     1. Exact Track Override (src/data/lyric-fx.json -> tracks)
     2. Artist Profile       (src/data/lyric-fx.json -> artists)
     3. Auto Lyric Analyzer  (keyword density + live active-line bursts)
   ========================================================================== */
'use strict';

window.LyricFx = (function createLyricFxEngine() {
  const RULES_URL = 'src/data/lyric-fx.json?v=1.0';
  const MAX_PARTICLES = (typeof isLowHwTier !== 'undefined' && isLowHwTier) ? 18 : 36;

  let rules = null;
  let rulesLoading = null;

  let canvasEl = null;
  let ctx = null;
  let canvasW = 0;
  let canvasH = 0;
  let canvasDpr = 1;

  let rafId = null;
  let lastFrameMs = 0;
  let lastAmbientMs = 0;
  let particles = [];

  // Active song analysis state
  let currentTrackSig = '';
  let activeProfile = null; // { ambientPreset, burstPreset, triggerWords[], periodicLines, keywordMap }
  let lastBurstByKey = Object.create(null);
  let lastLineIdx = -1;
  let linesSincePeriodicBurst = 0;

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
    if (typeof state !== 'undefined' && state.lyricFxEnabled === false) return false;
    if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return false;
    }
    return true;
  }

  function isLyricsStageVisible() {
    if (!isEnabled()) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof state === 'undefined') return false;
    if (!state.isNowPlayingOpen) return false;
    return state.nowPlayingMode === 'lyrics';
  }

  async function ensureRulesLoaded() {
    if (rules) return rules;
    if (rulesLoading) return rulesLoading;
    rulesLoading = fetch(RULES_URL, { cache: 'default' })
      .then(r => (r.ok ? r.json() : null))
      .then(json => {
        if (json && typeof json === 'object' && json.presets) {
          rules = json;
        }
        return rules;
      })
      .catch(() => null)
      .finally(() => { rulesLoading = null; });
    return rulesLoading;
  }

  function ensureCanvas() {
    if (!canvasEl) {
      canvasEl = document.getElementById('lyricsFxCanvas');
    }
    if (!canvasEl) return false;
    if (!ctx) {
      ctx = canvasEl.getContext('2d', { alpha: true });
    }
    if (!ctx) return false;

    const parent = canvasEl.parentElement;
    if (!parent) return false;
    const rect = parent.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (w !== canvasW || h !== canvasH || dpr !== canvasDpr) {
      canvasW = w;
      canvasH = h;
      canvasDpr = dpr;
      canvasEl.width = Math.round(w * dpr);
      canvasEl.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    return canvasW > 20 && canvasH > 20;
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

  function lineContainsAnyWord(normLine, words) {
    if (!normLine || !Array.isArray(words) || words.length === 0) return false;
    const padded = ` ${normLine} `;
    for (let i = 0; i < words.length; i++) {
      const w = normalizeText(words[i]);
      if (w && padded.includes(` ${w} `)) return true;
    }
    return false;
  }

  function getPreset(name) {
    if (!rules || !rules.presets || !name) return null;
    return rules.presets[name] || null;
  }

  function spawnSparkParticle(x, y, vx, vy, color, size, lifeMs, gravity) {
    if (particles.length >= MAX_PARTICLES) particles.shift();
    particles.push({
      kind: 'spark',
      x,
      y,
      vx,
      vy,
      color,
      size,
      life: 0,
      maxLife: lifeMs,
      gravity,
      alpha: 0.95
    });
  }

  function spawnSymbolParticle(opts) {
    if (particles.length >= MAX_PARTICLES) particles.shift();
    particles.push({
      kind: 'symbol',
      symbol: opts.symbol || '✨',
      color: opts.color || '#ffffff',
      x: opts.x,
      y: opts.y,
      vx: opts.vx || 0,
      vy: opts.vy || 0,
      swayAmp: opts.swayAmp || 0,
      swayFreq: opts.swayFreq || 0,
      phase: Math.random() * Math.PI * 2,
      size: opts.size || 20,
      rot: opts.rot || 0,
      vRot: opts.vRot || 0,
      gravity: opts.gravity || 0,
      life: 0,
      maxLife: opts.maxLife || 2600,
      maxOpacity: opts.maxOpacity || 0.85
    });
  }

  function spawnPresetBurst(presetName, isAmbient = false) {
    const preset = getPreset(presetName);
    if (!preset) return;
    if (!ensureCanvas()) return;

    const symbols = Array.isArray(preset.symbols) && preset.symbols.length > 0 ? preset.symbols : ['✨'];
    const colors = Array.isArray(preset.colors) && preset.colors.length > 0 ? preset.colors : ['#FFFFFF'];
    const maxOp = preset.maxOpacity || 0.85;

    if (preset.physics === 'fireworks') {
      // Fireworks pop in the upper / side regions so lyrics stay super crisp
      const cx = canvasW * (0.18 + Math.random() * 0.64);
      const cy = canvasH * (0.14 + Math.random() * 0.34);
      const count = isAmbient ? 4 : Math.min(14, preset.burstCount || 12);

      // Glowing color sparks radiating outward
      for (let i = 0; i < count; i++) {
        const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.35;
        const speed = (isAmbient ? 45 : 75) + Math.random() * 85;
        const color = colors[i % colors.length];
        spawnSparkParticle(
          cx,
          cy,
          Math.cos(angle) * speed,
          Math.sin(angle) * speed - 18,
          color,
          2.2 + Math.random() * 2.2,
          900 + Math.random() * 550,
          95
        );
      }
      // Hero symbols (e.g. 🇵🇷 + ✨) blooming softly from the firework center
      const symCount = isAmbient ? 1 : 4;
      for (let j = 0; j < symCount; j++) {
        const sym = j === 0 ? symbols[0] : symbols[j % symbols.length];
        const ang = -Math.PI / 2 + (Math.random() - 0.5) * 2.4;
        const spd = 28 + Math.random() * 52;
        spawnSymbolParticle({
          symbol: sym,
          color: colors[j % colors.length],
          x: cx + (Math.random() - 0.5) * 14,
          y: cy + (Math.random() - 0.5) * 14,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd - 12,
          size: sym === symbols[0] ? (22 + Math.random() * 7) : (14 + Math.random() * 6),
          rot: (Math.random() - 0.5) * 0.35,
          vRot: (Math.random() - 0.5) * 0.9,
          gravity: 42,
          maxLife: 1750 + Math.random() * 650,
          maxOpacity: maxOp
        });
      }
    } else if (preset.physics === 'sparkle') {
      const count = isAmbient ? 1 : Math.min(7, preset.burstCount || 6);
      for (let i = 0; i < count; i++) {
        // Prefer outer edges & upper/lower backdrop so center text stays clean
        const onSide = Math.random() < 0.7;
        const x = onSide
          ? (Math.random() < 0.5 ? canvasW * (0.06 + Math.random() * 0.22) : canvasW * (0.72 + Math.random() * 0.22))
          : canvasW * (0.15 + Math.random() * 0.7);
        const y = canvasH * (0.12 + Math.random() * 0.74);
        const sym = symbols[i % symbols.length];
        spawnSymbolParticle({
          symbol: sym,
          color: colors[i % colors.length],
          x,
          y,
          vx: (Math.random() - 0.5) * 8,
          vy: -10 - Math.random() * 14,
          size: 13 + Math.random() * 10,
          rot: (Math.random() - 0.5) * 0.4,
          vRot: (Math.random() - 0.5) * 0.7,
          maxLife: 1600 + Math.random() * 900,
          maxOpacity: maxOp * (isAmbient ? 0.72 : 0.95)
        });
      }
    } else if (preset.physics === 'float_up') {
      const count = isAmbient ? 1 : Math.min(6, preset.burstCount || 6);
      for (let i = 0; i < count; i++) {
        const x = canvasW * (0.1 + Math.random() * 0.8);
        const y = isAmbient
          ? canvasH * (0.72 + Math.random() * 0.22)
          : canvasH * (0.48 + Math.random() * 0.34);
        const sym = symbols[i % symbols.length];
        spawnSymbolParticle({
          symbol: sym,
          color: colors[i % colors.length],
          x,
          y,
          vx: (Math.random() - 0.5) * 14,
          vy: -(34 + Math.random() * 34),
          swayAmp: 14 + Math.random() * 16,
          swayFreq: 1.8 + Math.random() * 1.4,
          size: 16 + Math.random() * 11,
          rot: (Math.random() - 0.5) * 0.3,
          vRot: (Math.random() - 0.5) * 0.45,
          maxLife: 2400 + Math.random() * 900,
          maxOpacity: maxOp * (isAmbient ? 0.68 : 0.92)
        });
      }
    } else if (preset.physics === 'rain') {
      const count = isAmbient ? 1 : Math.min(6, preset.burstCount || 6);
      for (let i = 0; i < count; i++) {
        const x = canvasW * (0.08 + Math.random() * 0.84);
        const y = canvasH * (0.04 + Math.random() * 0.18);
        const sym = symbols[i % symbols.length];
        spawnSymbolParticle({
          symbol: sym,
          color: colors[i % colors.length],
          x,
          y,
          vx: -8 + Math.random() * 16,
          vy: 65 + Math.random() * 55,
          size: 13 + Math.random() * 7,
          maxLife: 1900 + Math.random() * 700,
          maxOpacity: maxOp * 0.72
        });
      }
    }

    ensureLoopRunning();
  }

  function canBurstKey(key, cooldownMs) {
    const now = Date.now();
    const prev = lastBurstByKey[key] || 0;
    if (now - prev < (cooldownMs || 3200)) return false;
    lastBurstByKey[key] = now;
    return true;
  }

  function clearCanvasAndStop() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    particles = [];
    if (ctx && canvasW > 0 && canvasH > 0) {
      ctx.clearRect(0, 0, canvasW, canvasH);
    }
  }

  function ensureLoopRunning() {
    if (rafId) return;
    if (!isLyricsStageVisible()) return;
    lastFrameMs = performance.now();
    rafId = requestAnimationFrame(tick);
  }

  function tick(now) {
    rafId = null;
    if (!isLyricsStageVisible()) {
      clearCanvasAndStop();
      return;
    }
    if (!ensureCanvas()) return;

    const dtMs = Math.min(50, Math.max(8, now - (lastFrameMs || now)));
    const dt = dtMs / 1000;
    lastFrameMs = now;

    // Gentle ambient emission while playing
    const isPlayingNow = typeof state !== 'undefined' && Boolean(state.isPlaying);
    if (isPlayingNow && activeProfile && activeProfile.ambientPreset) {
      const ambPreset = getPreset(activeProfile.ambientPreset);
      const intervalMs = ambPreset && ambPreset.ambientRate > 0
        ? Math.round(1000 / ambPreset.ambientRate)
        : 2400;
      if (now - lastAmbientMs >= intervalMs && particles.length < MAX_PARTICLES - 6) {
        lastAmbientMs = now;
        spawnPresetBurst(activeProfile.ambientPreset, true);
      }
    }

    ctx.clearRect(0, 0, canvasW, canvasH);

    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life += dtMs;
      if (p.life >= p.maxLife) {
        particles.splice(i, 1);
        continue;
      }
      const prog = p.life / p.maxLife;
      // Smooth envelope: quick pop-in (0..15%), gentle hold, silky fade-out (65..100%)
      const fadeIn = Math.min(1, prog / 0.14);
      const fadeOut = prog > 0.62 ? Math.max(0, 1 - (prog - 0.62) / 0.38) : 1;
      const alpha = fadeIn * fadeOut * (p.maxOpacity || p.alpha || 0.85);

      p.vy += (p.gravity || 0) * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (p.swayAmp) {
        p.x += Math.sin(p.phase + (p.life / 1000) * p.swayFreq) * p.swayAmp * dt;
      }

      if (p.kind === 'spark') {
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = p.color;
        ctx.shadowColor = p.color;
        ctx.shadowBlur = 8;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * (1 - prog * 0.45), 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      } else {
        const scale = 0.72 + Math.min(0.32, fadeIn * 0.32) - prog * 0.08;
        p.rot += (p.vRot || 0) * dt;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.scale(scale, scale);
        ctx.font = `${Math.round(p.size)}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.shadowColor = p.color || 'rgba(255,255,255,0.45)';
        ctx.shadowBlur = 10;
        ctx.fillText(p.symbol, 0, 0);
        ctx.restore();
      }
    }

    if (particles.length > 0 || (isPlayingNow && activeProfile && activeProfile.ambientPreset)) {
      rafId = requestAnimationFrame(tick);
    }
  }

  async function analyzeTrack({ trackId = '', title = '', artist = '', lyrics = [] } = {}) {
    const sig = `${trackId || ''}|${title || ''}|${artist || ''}|${Array.isArray(lyrics) ? lyrics.length : 0}`;
    if (sig === currentTrackSig && activeProfile) {
      syncPlayback();
      return activeProfile;
    }
    currentTrackSig = sig;
    lastLineIdx = -1;
    linesSincePeriodicBurst = 0;
    lastBurstByKey = Object.create(null);
    particles = [];

    const loaded = await ensureRulesLoaded();
    if (!loaded || sig !== currentTrackSig) return null;

    const normTitle = normalizeText(title);
    const normArtist = normalizeText(artist);
    const fullLyricsNorm = Array.isArray(lyrics)
      ? normalizeText(lyrics.map(l => (l && (l.text || (Array.isArray(l.words) ? l.words.map(w => w.text).join(' ') : ''))) || '').join(' '))
      : '';

    let ambientPreset = null;
    let burstPreset = null;
    let triggerWords = [];
    let periodicLines = 0;
    let sourceTier = 'none';

    // Tier 1: Exact track override
    const trackRules = Array.isArray(loaded.tracks) ? loaded.tracks : [];
    const matchedTrack = trackRules.find(tr => {
      if (tr.trackId && trackId && tr.trackId === trackId) return true;
      const tMatch = tr.matchTitle ? normTitle.includes(normalizeText(tr.matchTitle)) : false;
      const aMatch = tr.matchArtist ? normArtist.includes(normalizeText(tr.matchArtist)) : true;
      return tMatch && aMatch;
    });

    if (matchedTrack) {
      ambientPreset = matchedTrack.ambientPreset || null;
      burstPreset = matchedTrack.burstPreset || null;
      triggerWords = Array.isArray(matchedTrack.triggerWords) ? matchedTrack.triggerWords : [];
      periodicLines = Number(matchedTrack.periodicLines) || 0;
      sourceTier = 'track';
    } else {
      // Tier 2: Artist profile
      const artistRules = Array.isArray(loaded.artists) ? loaded.artists : [];
      const matchedArtist = artistRules.find(ar => ar.match && normArtist.includes(normalizeText(ar.match)));
      if (matchedArtist) {
        ambientPreset = matchedArtist.ambientPreset || null;
        burstPreset = matchedArtist.burstPreset || null;
        triggerWords = Array.isArray(matchedArtist.triggerWords) ? matchedArtist.triggerWords : [];
        periodicLines = Number(matchedArtist.periodicLines) || 0;
        sourceTier = 'artist';
      }
    }

    // Tier 3: Automatic lyric density analysis (fills ambient if no track/artist override, AND adds live keyword triggers!)
    const kwRules = Array.isArray(loaded.keywords) ? loaded.keywords : [];
    let bestKwRule = null;
    let bestKwHits = 0;
    const liveKeywords = [];

    for (let i = 0; i < kwRules.length; i++) {
      const kw = kwRules[i];
      if (!kw || !kw.preset || !Array.isArray(kw.words)) continue;
      const hits = countWordHits(fullLyricsNorm, kw.words);
      if (hits >= 1) {
        liveKeywords.push({ id: kw.id, preset: kw.preset, words: kw.words, hits });
      }
      if (hits >= (kw.minSongHits || 2) && hits > bestKwHits) {
        bestKwHits = hits;
        bestKwRule = kw;
      }
    }

    if (!ambientPreset && bestKwRule) {
      ambientPreset = bestKwRule.preset;
      burstPreset = burstPreset || bestKwRule.preset;
      sourceTier = `keyword:${bestKwRule.id}(${bestKwHits})`;
    }

    activeProfile = {
      sourceTier,
      ambientPreset,
      burstPreset,
      triggerWords,
      periodicLines,
      liveKeywords
    };

    syncPlayback();
    return activeProfile;
  }

  function onActiveLine(lineIdx, lineObj) {
    if (!isLyricsStageVisible() || !activeProfile) return;
    if (lineIdx === lastLineIdx || lineIdx < 0) return;
    lastLineIdx = lineIdx;

    const rawText = (lineObj && (lineObj.text || (Array.isArray(lineObj.words) ? lineObj.words.map(w => w.text).join(' ') : ''))) || '';
    const normLine = normalizeText(rawText);
    if (!normLine) return;

    // 1. Track/Artist signature trigger words (e.g. Bad Bunny -> "puerto rico", "boricua" -> 🇵🇷 fireworks!)
    if (activeProfile.burstPreset && activeProfile.triggerWords.length > 0 && lineContainsAnyWord(normLine, activeProfile.triggerWords)) {
      const preset = getPreset(activeProfile.burstPreset);
      if (canBurstKey(`sig:${activeProfile.burstPreset}`, preset ? preset.cooldownMs : 4000)) {
        linesSincePeriodicBurst = 0;
        spawnPresetBurst(activeProfile.burstPreset, false);
        return;
      }
    }

    // 2. Live keyword match on the active lyric line (e.g. line says "beso" -> 💋 burst, "amor" -> ❤️ burst!)
    for (let i = 0; i < activeProfile.liveKeywords.length; i++) {
      const kw = activeProfile.liveKeywords[i];
      if (lineContainsAnyWord(normLine, kw.words)) {
        const preset = getPreset(kw.preset);
        if (canBurstKey(`kw:${kw.id}`, preset ? preset.cooldownMs : 3600)) {
          spawnPresetBurst(kw.preset, false);
          return;
        }
      }
    }

    // 3. Periodic signature burst for curated artists/tracks (keeps concert feel alive during chorus)
    if (activeProfile.burstPreset && activeProfile.periodicLines > 0) {
      linesSincePeriodicBurst++;
      if (linesSincePeriodicBurst >= activeProfile.periodicLines) {
        const preset = getPreset(activeProfile.burstPreset);
        if (canBurstKey(`per:${activeProfile.burstPreset}`, (preset ? preset.cooldownMs : 4200) + 1500)) {
          linesSincePeriodicBurst = 0;
          spawnPresetBurst(activeProfile.burstPreset, false);
        }
      }
    }
  }

  function syncPlayback() {
    if (!isLyricsStageVisible()) {
      clearCanvasAndStop();
      return;
    }
    const isPlayingNow = typeof state !== 'undefined' && Boolean(state.isPlaying);
    if (isPlayingNow && activeProfile && (activeProfile.ambientPreset || particles.length > 0)) {
      ensureLoopRunning();
    } else if (particles.length > 0) {
      ensureLoopRunning();
    }
  }

  function triggerPreset(presetName) {
    ensureRulesLoaded().then(() => {
      if (isLyricsStageVisible()) {
        spawnPresetBurst(presetName, false);
      }
    });
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) clearCanvasAndStop();
      else syncPlayback();
    });
  }

  return {
    analyzeTrack,
    onActiveLine,
    syncPlayback,
    triggerPreset,
    clear: clearCanvasAndStop,
    getActiveProfile: () => activeProfile
  };
})();
