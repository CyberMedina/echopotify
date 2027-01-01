/* ==========================================================================
   VIEW: Live Playback Sync, 60fps Apple Music Sing Lyrics & Queue Controller
   ========================================================================== */
'use strict';

// --------------------------------------------------------------------------
// 8. LIVE PLAYBACK POLLING & UI SYNCHRONIZATION
// --------------------------------------------------------------------------
let nativePcmStallSinceMs = 0;

// --------------------------------------------------------------------------
// AUDIO-FIRST PRIORITY GATE
// Never let animated video MP4 downloads, lyrics, queue or Spotify metadata
// saturate bandwidth while librespot is still buffering/loading audio!
// --------------------------------------------------------------------------
let pendingAudioPriorityMotionArgs = null;
let pendingAudioPrioritySecondaryWork = null;
let audioPriorityFallbackTimer = null;

function isAudioLoadingPriorityActive() {
  if (typeof hasActiveHardwareClock !== 'function' || !hasActiveHardwareClock()) return false;
  if (typeof state === 'undefined' || !state.isPlaying) return false;
  if (state.pcmFlowing) return false;
  const st = state.playbackState || 'idle';
  const awaitingFresh = Boolean(
    window.__awaitingNativeTrackId &&
    (Date.now() - (window.__awaitingNativeTrackSince || 0)) < 10000
  );
  return awaitingFresh || st === 'loading' || st === 'buffering' || st === 'connecting';
}

function scheduleAudioPriorityFallback() {
  if (audioPriorityFallbackTimer) clearTimeout(audioPriorityFallbackTimer);
  audioPriorityFallbackTimer = setTimeout(() => {
    audioPriorityFallbackTimer = null;
    // Safety net: if playback stayed stalled >5.5s, allow metadata/video anyway
    flushAudioPriorityDeferredWork('fallback_timeout');
  }, 5500);
}

function flushAudioPriorityDeferredWork(reason = 'pcm_flowing') {
  if (audioPriorityFallbackTimer) {
    clearTimeout(audioPriorityFallbackTimer);
    audioPriorityFallbackTimer = null;
  }
  const motionArgs = pendingAudioPriorityMotionArgs;
  pendingAudioPriorityMotionArgs = null;
  const secondaryWork = pendingAudioPrioritySecondaryWork;
  pendingAudioPrioritySecondaryWork = null;

  if (motionArgs && typeof MotionArtwork !== 'undefined' && typeof MotionArtwork.syncNowPlaying === 'function') {
    const curId = typeof cleanTrackId === 'function'
      ? cleanTrackId(state.playingTrackId || state.playingTrackUri)
      : '';
    if (!motionArgs.trackId || !curId || motionArgs.trackId === curId) {
      MotionArtwork.syncNowPlaying(motionArgs.artists, motionArgs.album, motionArgs.upc, motionArgs.trackId);
    }
  } else if (reason === 'pcm_flowing' && typeof MotionArtwork !== 'undefined' && typeof MotionArtwork.syncNowPlayingPlayback === 'function') {
    MotionArtwork.syncNowPlayingPlayback();
  }

  if (typeof secondaryWork === 'function') {
    secondaryWork();
  }
}

function syncClockWithHardware(allowSnap = false) {
  if (typeof hasActiveHardwareClock === 'function' && !hasActiveHardwareClock()) return false;
  const rawClock = (typeof getNativeAudioClockJson === 'function')
    ? getNativeAudioClockJson()
    : ((bridge && bridge.getPlaybackClockJson) ? bridge.getPlaybackClockJson() : null);
  if (!rawClock) return false;
  try {
    const hw = JSON.parse(rawClock);
    if (hw && (hw.loading || hw.playing || hw.flowing)) {
      const expectedTid = typeof cleanTrackId === 'function' ? cleanTrackId(state.playingTrackId || state.playingTrackUri) : '';
      const hwTid = (hw.trackId && typeof cleanTrackId === 'function') ? cleanTrackId(hw.trackId) : '';
      const awaitingTid = window.__awaitingNativeTrackId || '';
      const awaitingFresh = Boolean(awaitingTid && (Date.now() - (window.__awaitingNativeTrackSince || 0)) < 10000);
      if (awaitingTid && !awaitingFresh) {
        window.__awaitingNativeTrackId = '';
      }
      const mismatchTrack = Boolean(expectedTid && hwTid && hwTid !== expectedTid);
      if ((awaitingFresh && (!expectedTid || awaitingTid === expectedTid)) || mismatchTrack) {
        // Ignore stale PCM bytes draining from the previous track until librespot confirms the new track!
        nativePcmStallSinceMs = 0;
        state.pcmFlowing = false;
        state.clockRate = 1.0;
        if (state.isPlaying && state.playbackState !== 'loading' && state.playbackState !== 'connecting') {
          setPlaybackUIState('loading', 'awaiting_target_track');
        }
        return true;
      }

      const hwSec = (hw.posMs || 0) / 1000;
      const wasFlowing = !!state.pcmFlowing;
      state.pcmFlowing = !!hw.flowing;

      // Sync loading/buffering UI directly with real PCM audio output on speaker
      if (hw.flowing) {
        nativePcmStallSinceMs = 0;
        if (state.isBuffering || state.playbackState !== 'playing') {
          setPlaybackUIState('playing', 'pcm_flowing');
        }
      } else if (hw.loading) {
        nativePcmStallSinceMs = Date.now();
        if (state.isPlaying && state.playbackState !== 'loading') {
          setPlaybackUIState('loading', 'hw_loading');
        }
      } else if (state.isPlaying && hw.playing) {
        const nowMs = Date.now();
        if (!nativePcmStallSinceMs) nativePcmStallSinceMs = nowMs;
        if (state.playbackState !== 'buffering' && state.playbackState !== 'loading' && (nowMs - nativePcmStallSinceMs) >= 600) {
          setPlaybackUIState('buffering', 'pcm_stall');
        }
      }

      if (hw.loading) {
        state.clockRate = 1.0;
        const sameTrackResume = Boolean(expectedTid && hwTid && hwTid === expectedTid && (state.currentTimeSec || 0) > 0.5);
        if (allowSnap && !sameTrackResume) state.currentTimeSec = 0;
      } else if (hw.flowing) {
        // Guard against spurious 0s: If track is actively playing past 10s and hwSec drops near 0 without allowSnap, ignore!
        if (!allowSnap && state.currentTimeSec > 10 && hwSec < 2) {
          return true;
        }
        const drift = hwSec - state.currentTimeSec;
        if (allowSnap || !wasFlowing || Math.abs(drift) > 0.45) {
          if (state.currentTimeSec - hwSec >= 0.25 && typeof logAppEvent === 'function') {
            logAppEvent('CLOCK', `hw snap ${state.currentTimeSec.toFixed(2)}s -> ${hwSec.toFixed(2)}s`, {
              allowSnap,
              wasFlowing,
              hwLoad: Boolean(hw.loading),
              hwPlay: Boolean(hw.playing),
              hwFlow: Boolean(hw.flowing),
              ui: state.playbackState
            });
          }
          state.currentTimeSec = hwSec;
          state.clockRate = 1.0;
        } else {
          // Soft-PLL drift correction: never jump time backwards during active lyric sync
          state.clockRate = Math.min(1.08, Math.max(0.92, 1.0 + drift * 0.45));
        }
      } else {
        state.clockRate = 1.0;
      }
      return true;
    } else {
      nativePcmStallSinceMs = 0;
      state.pcmFlowing = false;
    }
  } catch (e) { }
  return false;
}

let coverCrossfadeTimer = null;
let lastCoverCrossfadeAt = 0;
let metaSwapTimer = null;
let scrubberResetTimer = null;
let trackWorkDeferTimer = null;

function findReadyCoverVariant(coverUrl, thumbUrl, extraPreviewUrls = []) {
  const candidates = [];
  const addCand = (u) => {
    if (u && typeof u === 'string' && !candidates.includes(u)) candidates.push(u);
  };
  addCand(coverUrl);
  if (Array.isArray(extraPreviewUrls)) {
    for (let i = 0; i < extraPreviewUrls.length; i++) addCand(extraPreviewUrls[i]);
  }
  if (coverUrl && coverUrl.includes('ab67616d0000b273')) {
    addCand(coverUrl.replace('ab67616d0000b273', 'ab67616d00001e02'));
    addCand(coverUrl.replace('ab67616d0000b273', 'ab67616d00004851'));
  }
  addCand(thumbUrl);

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (c.startsWith('data:') || decodedImageUrls.has(c)) return c;
  }
  if (typeof document !== 'undefined' && document.images && document.images.length > 0) {
    const domImgs = document.images;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      for (let j = 0; j < domImgs.length; j++) {
        const img = domImgs[j];
        if (img && img.complete && img.naturalWidth > 0 && img.src === c) {
          decodedImageUrls.add(c);
          return c;
        }
      }
    }
  }
  return null;
}

const preloadedCoverUrls = new Set();
function preloadUpcomingCovers() {
  if (typeof Image === 'undefined' || typeof state === 'undefined') return;
  const upcoming = [];
  if (Array.isArray(state.sdkNextTracks)) upcoming.push(...state.sdkNextTracks.slice(0, 2));
  if (Array.isArray(state.liveQueueTracks)) upcoming.push(...state.liveQueueTracks.slice(0, 2));
  const seen = new Set();
  let count = 0;
  const isMeteredNet = (typeof NetworkPolicy !== 'undefined' && NetworkPolicy.isMetered());
  if (typeof NetworkPolicy !== 'undefined' && NetworkPolicy.isOffline()) return;
  for (let i = 0; i < upcoming.length && count < 2; i++) {
    const t = upcoming[i];
    if (!t) continue;
    const raw = isMeteredNet
      ? (t.cover || t.thumb || t.coverLarge || '')
      : (t.coverLarge || t.cover || t.thumb || '');
    const targetUrl = isMeteredNet
      ? raw.replace(/ab67616d0000b273/g, 'ab67616d00001e02')
      : ensureHighResSpotifyCover(raw);
    if (!targetUrl || targetUrl.startsWith('data:') || seen.has(targetUrl)) continue;
    seen.add(targetUrl);
    count++;
    if (decodedImageUrls.has(targetUrl) || preloadedCoverUrls.has(targetUrl)) continue;
    preloadedCoverUrls.add(targetUrl);
    if (preloadedCoverUrls.size > 40) {
      const oldest = preloadedCoverUrls.values().next().value;
      if (oldest) preloadedCoverUrls.delete(oldest);
    }
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      decodedImageUrls.add(targetUrl);
    };
    img.src = targetUrl;
  }
}

function crossfadeNowPlayingCover(rawCoverUrl, thumbUrl, animateSwap, extraPreviewUrls = []) {
  const coverUrl = ensureHighResSpotifyCover(rawCoverUrl);
  if (!npCoverArt || !coverUrl) return;
  const prevSrc = npCoverArt.getAttribute('src') || npCoverArt.dataset.currentSrc || '';
  const isInitialPlaceholder = !prevSrc || prevSrc.startsWith('data:image/svg+xml');
  const wasLoadingSkeleton = Boolean(npCoverStage && npCoverStage.classList.contains('is-cover-loading'));
  const now = Date.now();
  const rapidUpdate = (now - lastCoverCrossfadeAt) < 260;

  npCoverArt.dataset.currentSrc = coverUrl;

  const readySrc = findReadyCoverVariant(coverUrl, thumbUrl, extraPreviewUrls);

  const setCoverLoadingState = (loading) => {
    if (!npCoverStage) return;
    npCoverStage.classList.toggle('is-cover-loading', Boolean(loading));
  };

  const revealDecodedCoverFromSkeleton = (finalUrl) => {
    if (state.lastRenderedCover !== coverUrl) return;
    npCoverArt.src = finalUrl;
    if (npCoverGhost && !coverCrossfadeTimer) {
      npCoverGhost.src = finalUrl;
    }
    requestAnimationFrame(() => {
      if (state.lastRenderedCover !== coverUrl) return;
      setCoverLoadingState(false);
      npCoverArt.style.opacity = '1';
    });
  };

  // Nivel 2 (Apple Music): si ninguna resolución de la nueva portada está en caché/DOM,
  // nunca dejar la foto de la canción anterior congelada -> mostrar skeleton translúcido con shimmer
  if (!readySrc) {
    clearTimeout(coverCrossfadeTimer);
    coverCrossfadeTimer = null;
    if (nowPlayingOverlay) nowPlayingOverlay.classList.remove('np-switching');
    if (npCoverGhost) {
      npCoverGhost.style.transition = 'none';
      npCoverGhost.style.opacity = '0';
      npCoverGhost.classList.remove('ghost-fading');
    }
    setCoverLoadingState(true);

    decodeImageInBackground(coverUrl).then((ok) => {
      if (state.lastRenderedCover !== coverUrl) return;
      revealDecodedCoverFromSkeleton(ok ? coverUrl : (thumbUrl || DEFAULT_ALBUM_COVER));
    });
    return;
  }

  if (!animateSwap || isInitialPlaceholder || wasLoadingSkeleton || !npCoverGhost || prevSrc === readySrc || rapidUpdate) {
    clearTimeout(coverCrossfadeTimer);
    coverCrossfadeTimer = null;
    if (nowPlayingOverlay) nowPlayingOverlay.classList.remove('np-switching');
    if (npCoverGhost) {
      npCoverGhost.style.transition = 'none';
      npCoverGhost.style.opacity = '0';
      npCoverGhost.classList.remove('ghost-fading');
      npCoverGhost.src = readySrc;
    }
    if (npCoverArt.getAttribute('src') !== readySrc) {
      npCoverArt.src = readySrc;
    }
    setCoverLoadingState(false);
    npCoverArt.style.opacity = '1';
    if (readySrc !== coverUrl) {
      decodeImageInBackground(coverUrl).then((ok) => {
        if (ok && state.lastRenderedCover === coverUrl) {
          npCoverArt.src = coverUrl;
          npCoverArt.style.opacity = '1';
          if (npCoverGhost && !coverCrossfadeTimer) {
            npCoverGhost.src = coverUrl;
          }
        }
      });
    }
    return;
  }

  lastCoverCrossfadeAt = now;

  // Nivel 1 (0ms): Cross-dissolve inmediato con la resolución ya disponible (640px, 300px o 64px)
  const executeAppleMusicCoverTransition = (displayUrl) => {
    if (state.lastRenderedCover !== coverUrl) return;
    clearTimeout(coverCrossfadeTimer);
    setCoverLoadingState(false);

    if (nowPlayingOverlay) nowPlayingOverlay.classList.add('np-switching');
    npCoverGhost.style.transition = 'none';
    npCoverGhost.classList.remove('ghost-fading');
    if (npCoverGhost.getAttribute('src') !== prevSrc) {
      npCoverGhost.src = prevSrc;
    }
    npCoverGhost.style.opacity = '1';

    npCoverArt.src = displayUrl;
    npCoverArt.style.opacity = '1';

    requestAnimationFrame(() => {
      npCoverGhost.style.transition = '';
      requestAnimationFrame(() => {
        npCoverGhost.classList.add('ghost-fading');
        coverCrossfadeTimer = setTimeout(() => {
          npCoverGhost.style.opacity = '0';
          npCoverGhost.classList.remove('ghost-fading');
          if (nowPlayingOverlay) nowPlayingOverlay.classList.remove('np-switching');
          coverCrossfadeTimer = null;
          const settledSrc = npCoverArt.getAttribute('src') || displayUrl;
          if (npCoverGhost.getAttribute('src') !== settledSrc) {
            npCoverGhost.src = settledSrc;
          }
        }, 380);
      });
    });
  };

  executeAppleMusicCoverTransition(readySrc);
  if (readySrc !== coverUrl) {
    decodeImageInBackground(coverUrl).then((ok) => {
      if (ok && state.lastRenderedCover === coverUrl) {
        npCoverArt.src = coverUrl;
        if (!coverCrossfadeTimer && npCoverGhost) {
          npCoverGhost.src = coverUrl;
        }
      }
    });
  }
}

function resolveArtistIdByName(name) {
  if (!name) return null;
  const clean = name.trim().toLowerCase();
  if (Array.isArray(liveCatalog.artists)) {
    const found = liveCatalog.artists.find(a => a && (a.title || a.name || '').trim().toLowerCase() === clean);
    if (found && found.id) return found.id;
  }
  const entities = Object.values(liveCatalog.entities || {});
  const entityFound = entities.find(e => e && e.type === 'artist' && (e.title || e.name || '').trim().toLowerCase() === clean);
  if (entityFound && entityFound.id) return entityFound.id;
  return clean.replace(/[^a-z0-9]/g, '_') || null;
}

function parseArtistsList(trackObj) {
  if (!trackObj) return [];

  if (Array.isArray(trackObj.artists) && trackObj.artists.length > 0) {
    return trackObj.artists.map(a => {
      const rawId = a.id || (a.uri ? a.uri.replace('spotify:artist:', '') : null);
      const name = (a.name || '').trim();
      return {
        id: rawId ? (rawId.startsWith('art_') ? rawId : `art_${rawId}`) : resolveArtistIdByName(name),
        name: name,
        uri: a.uri || (rawId ? `spotify:artist:${rawId}` : null)
      };
    });
  }

  const artistStr = (typeof trackObj.artist === 'string' ? trackObj.artist : (trackObj.artistName || '')).trim();
  if (!artistStr) return [];

  // Split by comma or feat/ft, e.g. "Bad Bunny, Chencho Corleone"
  const splitNames = artistStr.split(/\s*,\s*|\s+feat\.?\s+|\s+ft\.?\s+/i).map(s => s.trim()).filter(Boolean);
  if (splitNames.length === 0) {
    splitNames.push(artistStr);
  }

  return splitNames.map(name => {
    return {
      id: resolveArtistIdByName(name),
      name: name
    };
  });
}

function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderArtistLinksInto(containerEl, artistsList, className) {
  if (!containerEl) return;
  if (!Array.isArray(artistsList) || artistsList.length === 0) {
    containerEl.textContent = state.playingArtist || 'Spotify Echo';
    return;
  }
  containerEl.innerHTML = artistsList.map((art, idx) => {
    const artId = escapeHtml(art.id || '');
    const artName = escapeHtml(art.name || '');
    return `<span class="${className}" data-artist-index="${idx}" data-artist-id="${artId}" data-artist-name="${artName}" role="button" tabindex="0">${artName}</span>`;
  }).join('<span class="artist-sep">, </span>');
}

async function navigateToArtist(artistIdOrRef, artistName) {
  if (state.isNowPlayingOpen) {
    closeNowPlaying();
  }

  let targetId = artistIdOrRef;
  const cleanName = (artistName || '').trim();

  // Conservar el ID real de Spotify si viene desde la canción en reproducción
  if (!targetId || targetId === 'null' || targetId === 'undefined') {
    targetId = resolveArtistIdByName(cleanName);
  }

  await openArtistDetail(targetId, cleanName);
}

let npMarqueeRafId = null;
let npMarqueeSettleTimer = null;

function applyAppleMarqueeToElement(el) {
  if (!el || typeof el.clientWidth !== 'number' || typeof el.scrollWidth !== 'number') return;

  if (el.classList.contains('is-marquee') && el.dataset && el.dataset.marqueeBaseHtml !== undefined) {
    el.innerHTML = el.dataset.marqueeBaseHtml;
  }
  el.classList.remove('is-marquee');
  if (el.style && typeof el.style.removeProperty === 'function') {
    el.style.removeProperty('--marquee-shift');
    el.style.removeProperty('--marquee-duration');
  }

  const containerW = el.clientWidth;
  const contentW = el.scrollWidth;
  if (containerW <= 0 || contentW <= containerW + 2) {
    if (el.dataset) delete el.dataset.marqueeBaseHtml;
    return;
  }

  const baseHtml = el.innerHTML;
  if (el.dataset) el.dataset.marqueeBaseHtml = baseHtml;
  el.innerHTML = `<span class="np-marquee-track"><span class="np-marquee-item">${baseHtml}</span><span class="np-marquee-item" aria-hidden="true">${baseHtml}</span></span>`;

  const firstItem = (typeof el.querySelector === 'function') ? el.querySelector('.np-marquee-item') : null;
  const shiftPx = ((firstItem && firstItem.offsetWidth) || contentW) + 48;
  const durationSec = Math.max(7.5, Math.min(26, (shiftPx / 38) + 2.6)).toFixed(2);

  if (el.style && typeof el.style.setProperty === 'function') {
    el.style.setProperty('--marquee-shift', `-${shiftPx}px`);
    el.style.setProperty('--marquee-duration', `${durationSec}s`);
  }
  el.classList.add('is-marquee');
}

function scheduleNowPlayingMarqueeRefresh(waitForTransition = false) {
  const probe = npTrackTitle || npTrackArtist;
  if (!probe || typeof probe.clientWidth !== 'number') return;

  if (npMarqueeRafId && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(npMarqueeRafId);
  }
  clearTimeout(npMarqueeSettleTimer);

  const runMeasure = () => {
    applyAppleMarqueeToElement(npTrackTitle);
    applyAppleMarqueeToElement(npTrackArtist);
  };

  if (typeof requestAnimationFrame === 'function') {
    npMarqueeRafId = requestAnimationFrame(runMeasure);
  } else {
    runMeasure();
  }

  if (waitForTransition) {
    npMarqueeSettleTimer = setTimeout(runMeasure, 540);
  }
}

function isValidSpotifyArtistRef(id) {
  return typeof id === 'string' && /^(?:art_)?[0-9A-Za-z]{22}$/.test(id.trim());
}

function transitionTrackMetadataUI(newTitle, newArtist, thumbUrl, animateSwap) {
  const titleChanged = state.lastRenderedTitle !== newTitle;
  const artistChanged = state.lastRenderedArtistLine !== newArtist;
  const thumbChanged = state.lastRenderedThumb !== thumbUrl;
  const artistsSig = Array.isArray(state.playingArtists)
    ? state.playingArtists.map(a => `${a && a.id ? a.id : ''}:${a && a.name ? a.name : ''}`).join('|')
    : '';
  const artistsSigChanged = state.lastRenderedArtistsSig !== artistsSig;
  if (!titleChanged && !artistChanged && !thumbChanged && !artistsSigChanged) return;

  const hadPreviousTitle = Boolean(state.lastRenderedTitle);
  const visualChanged = titleChanged || artistChanged || thumbChanged;
  state.lastRenderedTitle = newTitle;
  state.lastRenderedArtistLine = newArtist;
  state.lastRenderedThumb = thumbUrl;
  state.lastRenderedArtistsSig = artistsSig;

  const applyValues = () => {
    if (titleChanged) {
      miniPlayerTitle.textContent = newTitle;
      if (npTrackTitle) {
        npTrackTitle.classList.remove('is-marquee');
        if (npTrackTitle.dataset) delete npTrackTitle.dataset.marqueeBaseHtml;
        npTrackTitle.textContent = newTitle;
      }
      if (npQueueCurrentTitle) {
        npQueueCurrentTitle.textContent = newTitle;
      }
    }
    if (artistChanged || artistsSigChanged || !state.lastRenderedArtistRendered) {
      state.lastRenderedArtistRendered = true;
      // In mini-player: plain text, cannot access artist from mini-player
      miniPlayerArtist.textContent = newArtist;
      // In Now Playing & Queue: interactive artist links (supports 1 or multiple artists)
      if (npTrackArtist) {
        npTrackArtist.classList.remove('is-marquee');
        if (npTrackArtist.dataset) delete npTrackArtist.dataset.marqueeBaseHtml;
      }
      renderArtistLinksInto(npTrackArtist, state.playingArtists, 'np-artist-link');
      if (npQueueCurrentArtist) renderArtistLinksInto(npQueueCurrentArtist, state.playingArtists, 'np-artist-link');
    }
    if (titleChanged || artistChanged || artistsSigChanged) {
      scheduleNowPlayingMarqueeRefresh(false);
    }
    if (thumbChanged && thumbUrl) {
      swapHeroImageAtomically(miniPlayerThumb, thumbUrl, thumbUrl);
      if (npQueueCurrentThumb) swapHeroImageAtomically(npQueueCurrentThumb, thumbUrl, thumbUrl);
    }
  };

  if (!animateSwap || !hadPreviousTitle || !visualChanged) {
    applyValues();
    return;
  }

  clearTimeout(metaSwapTimer);
  applyValues();
  if (npMetaTextCol) {
    npMetaTextCol.classList.remove('track-meta-out');
    npMetaTextCol.classList.add('track-meta-in-prep');
  }
  if (miniPlayerLeft) {
    miniPlayerLeft.classList.remove('track-meta-out');
    miniPlayerLeft.classList.add('track-meta-in-prep');
  }
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (npMetaTextCol) npMetaTextCol.classList.remove('track-meta-in-prep');
      if (miniPlayerLeft) miniPlayerLeft.classList.remove('track-meta-in-prep');
    });
  });
}

// Zero-GPU-Lag 128x128 Pre-Blurred Mobile Apple Music Liquid Mesh Texture Cache
// Matches prod `blur(26px) saturate(195%) brightness(0.68)` mathematically ONCE per track
// with full DOM reuse + `?cors=1` cache-bypass retry (same pipeline as color.js).
const preblurredMeshCache = new Map();
let lastMeshTextureUrl = '';

function bakeMeshCanvasFromImage(imgEl) {
  const size = 128;
  const cOut = document.createElement('canvas');
  cOut.width = size;
  cOut.height = size;
  const ctxO = cOut.getContext('2d');
  ctxO.imageSmoothingEnabled = true;
  ctxO.imageSmoothingQuality = 'high';

  if ('filter' in ctxO) {
    // 9px on 128px (~7% width) matches prod 26px on 431px with rich Apple Music color depth
    ctxO.filter = 'blur(9px) saturate(205%) brightness(0.74)';
    ctxO.drawImage(imgEl, -18, -18, size + 36, size + 36);
    ctxO.filter = 'none';
  } else {
    const cSmall = document.createElement('canvas');
    cSmall.width = 12;
    cSmall.height = 12;
    const ctxS = cSmall.getContext('2d');
    ctxS.imageSmoothingEnabled = true;
    ctxS.imageSmoothingQuality = 'high';
    ctxS.drawImage(imgEl, 0, 0, 12, 12);
    ctxO.drawImage(cSmall, -12, -12, size + 24, size + 24);
  }
  return cOut.toDataURL('image/jpeg', 0.85);
}

function updatePreblurredMeshTexture(meshBgEl, sourceUrl) {
  if (!meshBgEl || !sourceUrl) return;
  const cleanUrl = String(sourceUrl);
  lastMeshTextureUrl = cleanUrl;

  if (preblurredMeshCache.has(cleanUrl)) {
    meshBgEl.style.setProperty('--np-cover-url', `url("${preblurredMeshCache.get(cleanUrl)}")`);
    return;
  }

  // 1. Instant 0ms synchronous bake if already decoded with CORS in DOM
  if (document.images) {
    for (let i = 0; i < document.images.length; i++) {
      const domImg = document.images[i];
      if (domImg && domImg.complete && domImg.naturalWidth > 0 && domImg.src === cleanUrl) {
        try {
          const dataUrl = bakeMeshCanvasFromImage(domImg);
          if (preblurredMeshCache.size > 24) preblurredMeshCache.delete(preblurredMeshCache.keys().next().value);
          preblurredMeshCache.set(cleanUrl, dataUrl);
          meshBgEl.style.setProperty('--np-cover-url', `url("${dataUrl}")`);
          return;
        } catch (e) {
          // Non-CORS cached image -> fall through to async ?cors=1 bypass
        }
      }
    }
  }

  // 2. Async load with automatic ?cors=1 retry (prevents non-CORS disk cache from blanking the mesh!)
  function loadMeshImg(targetSrc, isRetry) {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => {
      try {
        const dataUrl = bakeMeshCanvasFromImage(img);
        if (preblurredMeshCache.size > 24) preblurredMeshCache.delete(preblurredMeshCache.keys().next().value);
        preblurredMeshCache.set(cleanUrl, dataUrl);
        if (lastMeshTextureUrl === cleanUrl) {
          meshBgEl.style.setProperty('--np-cover-url', `url("${dataUrl}")`);
        }
      } catch (err) {
        if (!isRetry) {
          const sep = cleanUrl.includes('?') ? '&' : '?';
          loadMeshImg(`${cleanUrl}${sep}cors=1`, true);
        }
      }
    };
    img.onerror = () => {
      if (!isRetry) {
        const sep = cleanUrl.includes('?') ? '&' : '?';
        loadMeshImg(`${cleanUrl}${sep}cors=1`, true);
      }
    };
    img.src = targetSrc;
  }

  loadMeshImg(cleanUrl, false);
}

function applyTrackToUI(trackObj, progressSec = 0, isPlaying = false, source = 'user') {
  if (source === 'user' && isPlaying) {
    window.__ttfaTapAtMs = performance.now();
  }
  const artistsList = parseArtistsList(trackObj);
  const artistName = artistsList.map(a => a.name).join(', ') || (trackObj.artist || 'Spotify');
  const albumName = trackObj.album ? (trackObj.album.name || trackObj.album) : '';
  const imgs = (trackObj.album && Array.isArray(trackObj.album.images)) ? trackObj.album.images : [];
  const rawCoverUrl = imgs.length > 0
    ? getSpotifyImage(imgs, 'large')
    : (trackObj.coverLarge || trackObj.cover || state.playingCover);
  const coverUrl = ensureHighResSpotifyCover(rawCoverUrl);
  const thumbUrl = imgs.length > 0
    ? (getSpotifyImage(imgs, 'small') || getSpotifyImage(imgs, 'medium') || coverUrl)
    : (trackObj.thumb || trackObj.cover || coverUrl);
  const prevDurationSec = state.durationSec || 0;
  const hasRealDuration = Boolean(
    (trackObj.duration_ms && trackObj.duration_ms > 0) ||
    (trackObj.duration && trackObj.duration > 0)
  );
  const durationSec = trackObj.duration_ms ? Math.round(trackObj.duration_ms / 1000) : (trackObj.duration || 220);

  const nextTitle = (trackObj.name || trackObj.title || '').trim();
  const nextId = cleanTrackId(trackObj.id || trackObj.uri || nextTitle);
  const isFirstTrack = !state.playingTrackId && Boolean(nextId || nextTitle);
  const trackChanged = isFirstTrack || (state.playingTrackId !== nextId) || (state.playingTrackTitle !== nextTitle);
  const shouldAnimateTransition = trackChanged && !isFirstTrack && Boolean(state.isNowPlayingOpen);
  if (typeof MotionArtwork !== 'undefined' && typeof MotionArtwork.syncNowPlaying === 'function') {
    const primaryArtistName = (artistsList[0] && artistsList[0].name) || artistName;
    const albumSpotifyId = (trackObj && trackObj.album && trackObj.album.id) ? trackObj.album.id : null;
    const knownAlbumEntity = (albumSpotifyId && typeof liveCatalog !== 'undefined' && liveCatalog.entities)
      ? liveCatalog.entities[albumSpotifyId]
      : null;
    const albumUpc = (trackObj && trackObj.album && trackObj.album.external_ids && trackObj.album.external_ids.upc)
      || (knownAlbumEntity && knownAlbumEntity.upc)
      || null;
    // Audio-First Priority: while librespot is still loading/buffering audio for a new track,
    // clear any previous video immediately and defer Worker + MP4/Canvas fetches until PCM flows!
    if (trackChanged && isPlaying && isAudioLoadingPriorityActive()) {
      if (typeof MotionArtwork.deferNowPlayingForAudio === 'function') {
        MotionArtwork.deferNowPlayingForAudio(nextId);
      }
      pendingAudioPriorityMotionArgs = {
        artists: [primaryArtistName],
        album: albumName || nextTitle,
        upc: albumUpc,
        trackId: nextId
      };
      scheduleAudioPriorityFallback();
    } else {
      pendingAudioPriorityMotionArgs = null;
      // Fallback to track title if album name is not yet present (e.g. direct tap from Search/Liked before API poll)
      MotionArtwork.syncNowPlaying([primaryArtistName], albumName || nextTitle, albumUpc, nextId);
    }
  }
  state.isCachedPlaceholderTrack = (source === 'cache');
  if (source === 'cache' && trackObj) {
    if (trackObj.contextType) state.activeContextType = trackObj.contextType;
    if (trackObj.contextName) state.activeContextName = trackObj.contextName;
    if (trackObj.contextId) state.activeContextId = trackObj.contextId;
    if (trackObj.contextUri) state.activeContextUri = trackObj.contextUri;
    if (trackObj.contextType === 'liked' || trackObj.contextType === 'artist') {
      state.isLocalContextQueue = true;
    }
    if (typeof loadPlaybackContextSnapshot === 'function') {
      const snap = loadPlaybackContextSnapshot(nextId, trackObj.uri || '');
      if (snap) {
        if (!state.activeContextType && snap.contextType) state.activeContextType = snap.contextType;
        if (!state.activeContextName && snap.contextName) state.activeContextName = snap.contextName;
        if (!state.activeContextId && snap.contextId) state.activeContextId = snap.contextId;
        if (!state.activeContextUri && snap.contextUri) state.activeContextUri = snap.contextUri;
        if (snap.isLocalContextQueue) state.isLocalContextQueue = true;
        if (Array.isArray(snap.history) && snap.history.length > 0 && (!Array.isArray(state.playbackHistory) || state.playbackHistory.length === 0)) {
          state.playbackHistory = snap.history;
        }
        if (Array.isArray(snap.upcoming) && snap.upcoming.length > 0) {
          state.contextUpcomingTracks = snap.upcoming;
          state.liveQueueTracks = snap.upcoming;
          if (snap.isAutoplayQueue && !state.activeContextType) {
            state.isAutoplayQueue = true;
            const curCompact = (typeof compactTrackForQueueStorage === 'function')
              ? compactTrackForQueueStorage(trackObj)
              : null;
            state.autoplaySessionTracks = curCompact ? [curCompact, ...snap.upcoming] : [...snap.upcoming];
            state.autoplaySessionIndex = 0;
          }
        }
      }
    }
  }

  // Si es una acción directa del usuario para reproducir/cambiar canción, blindar el estado
  // para que ningún poll o evento rezagado de la canción anterior revierta la UI
  if (source === 'user' && isPlaying) {
    const prevId = state.playingTrackId || state.lastConfirmedApiTrackId || '';
    const prevTitle = state.playingTrackTitle || state.lastConfirmedApiTrackTitle || '';
    const rawUri = trackObj.uri || '';
    const isContextOnly = rawUri.startsWith('spotify:playlist:') || rawUri.startsWith('spotify:album:') || rawUri.startsWith('spotify:artist:');
    lockUserPlaybackIntent('track_switch', {
      durationMs: 4200,
      prevId,
      prevTitle,
      targetId: nextId,
      targetTitle: nextTitle,
      isSpecificTrack: !isContextOnly,
      targetIsPlaying: true
    });
  }

  // Record natural playback outcome (30s rule / completion) & sequential transition before overwriting active track
  if (trackChanged && !isFirstTrack && state.playingTrackId && typeof EchoRadio !== 'undefined') {
    const prevSessionEntry = (state.isAutoplayQueue && Array.isArray(state.autoplaySessionTracks) && state.autoplaySessionIndex >= 0)
      ? state.autoplaySessionTracks[state.autoplaySessionIndex]
      : null;
    const prevTrackSnapshot = {
      id: state.playingTrackId,
      uri: state.playingTrackUri,
      title: state.playingTrackTitle,
      artist: state.playingArtist,
      artists: state.playingArtists,
      duration: state.durationSec || 210,
      radioChannel: prevSessionEntry ? prevSessionEntry.radioChannel : null
    };
    if (source !== 'user' && source !== 'cache' && typeof EchoRadio.recordPlaybackOutcome === 'function') {
      EchoRadio.recordPlaybackOutcome(prevTrackSnapshot, state.currentTimeSec || 0, state.durationSec || 210, 'change');
    }
    if (source !== 'cache' && typeof EchoRadio.recordLiveTransition === 'function') {
      EchoRadio.recordLiveTransition(prevTrackSnapshot, {
        id: nextId,
        uri: trackObj.uri || (nextId ? `spotify:track:${nextId}` : ''),
        artists: artistsList
      });
    }
  }

  const nextIsrc = (trackObj && trackObj.external_ids && trackObj.external_ids.isrc)
    ? String(trackObj.external_ids.isrc).trim().toUpperCase()
    : (trackObj && trackObj.isrc ? String(trackObj.isrc).trim().toUpperCase() : '');
  state.playingTrackIsrc = trackChanged ? nextIsrc : (nextIsrc || state.playingTrackIsrc || '');
  state.playingTrackId = nextId;
  state.playingTrackUri = trackObj.uri || (nextId ? `spotify:track:${nextId}` : null);
  state.playingTrackTitle = nextTitle;
  state.playingArtist = artistName;
  state.playingArtists = artistsList;
  state.playingArtistId = (artistsList && artistsList[0] && artistsList[0].id) ? artistsList[0].id : state.playingArtistId;

  if (trackChanged && state.isAutoplayQueue && Array.isArray(state.autoplaySessionTracks) && state.autoplaySessionTracks.length > 0) {
    const foundIdx = state.autoplaySessionTracks.findIndex(t =>
      (nextId && cleanTrackId(t.id || t.uri) === nextId) ||
      (nextTitle && t.title && t.title.toLowerCase() === nextTitle.toLowerCase())
    );
    if (foundIdx >= 0) {
      state.autoplaySessionIndex = foundIdx;
      const upcoming = state.autoplaySessionTracks.slice(foundIdx + 1);
      state.liveQueueTracks = upcoming;
      state.contextUpcomingTracks = upcoming;
      if (typeof recordAutoplayHistory === 'function') {
        recordAutoplayHistory(nextId || state.playingTrackUri);
      }
      if (upcoming.length < 5 && typeof replenishAutoplayQueue === 'function') {
        replenishAutoplayQueue();
      }
    }
  } else if (trackChanged && !state.isAutoplayQueue && state.isLocalContextQueue && source !== 'user' && source !== 'cache') {
    const curQueue = (Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0)
      ? state.liveQueueTracks
      : (Array.isArray(state.contextUpcomingTracks) ? state.contextUpcomingTracks : []);
    if (curQueue.length > 0) {
      const foundLocalIdx = curQueue.findIndex(t =>
        (nextId && cleanTrackId(t.id || t.uri) === nextId) ||
        (nextTitle && (t.title || t.name || '').trim().toLowerCase() === nextTitle.toLowerCase())
      );
      if (foundLocalIdx >= 0) {
        const nextRemaining = curQueue.slice(foundLocalIdx + 1);
        state.liveQueueTracks = nextRemaining;
        state.contextUpcomingTracks = nextRemaining;
        if (state.nowPlayingMode === 'queue' && typeof renderQueuePanelUI === 'function') {
          renderQueuePanelUI();
        }
      }
    }
  }
  const rawAlbId = trackObj.albumId
    || (trackObj.album && typeof trackObj.album === 'object' && trackObj.album.id)
    || (trackObj.album && typeof trackObj.album === 'object' && typeof trackObj.album.uri === 'string' && trackObj.album.uri.startsWith('spotify:album:')
      ? trackObj.album.uri.slice('spotify:album:'.length)
      : null);
  state.playingAlbumId = rawAlbId || (trackChanged ? null : state.playingAlbumId);
  state.playingAlbumTitle = albumName;
  state.playingCover = coverUrl;
  state.playingThumb = thumbUrl;
  state.durationSec = durationSec;
  const meshBgEl = document.getElementById('npMeshBg');
  const meshSourceUrl = thumbUrl || coverUrl;
  if (meshBgEl && meshSourceUrl) {
    updatePreblurredMeshTexture(meshBgEl, meshSourceUrl);
  }
  state.playingTrackHasRealDuration = hasRealDuration;

  if (
    source !== 'cache' &&
    nextTitle &&
    (nextId || state.playingTrackUri) &&
    !String(state.playingTrackUri || '').match(/^spotify:(album|playlist|artist):/) &&
    typeof saveLastPlayedTrack === 'function'
  ) {
    const saveSig = `${nextId}|${nextTitle}|${hasRealDuration ? durationSec : 0}|${state.activeContextType || ''}|${state.activeContextId || ''}|${state.activeContextUri || ''}`;
    if (trackChanged || state.lastSavedTrackSig !== saveSig) {
      state.lastSavedTrackSig = saveSig;
      saveLastPlayedTrack({
        id: nextId,
        uri: state.playingTrackUri,
        name: nextTitle,
        artist: artistName,
        artists: artistsList,
        album: albumName,
        thumb: thumbUrl,
        cover: coverUrl,
        coverLarge: coverUrl,
        duration: hasRealDuration ? durationSec : 0,
        contextType: state.activeContextType || '',
        contextName: state.activeContextName || '',
        contextId: state.activeContextId || '',
        contextUri: state.activeContextUri || ''
      });
      if (typeof savePlaybackContextSnapshot === 'function') {
        savePlaybackContextSnapshot(nextId, state.playingTrackUri);
      }
      if (trackChanged && typeof HomeFeed !== 'undefined' && typeof HomeFeed.onTrackChanged === 'function') {
        HomeFeed.onTrackChanged({
          id: nextId,
          uri: state.playingTrackUri,
          name: nextTitle,
          artist: artistName,
          artists: artistsList,
          album: albumName,
          thumb: thumbUrl,
          cover: coverUrl,
          duration: hasRealDuration ? durationSec : 210,
          contextId: state.activeContextId || ''
        });
      }
    }
  }

  // Use hardware PCM clock when playing on Echo Show 8; only fall back to HTTP progress_ms for remote devices
  const usedHwClock = syncClockWithHardware(trackChanged);

  if (!usedHwClock) {
    if (trackChanged || !state.isPlaying || !isPlaying) {
      if (!trackChanged && state.currentTimeSec - progressSec >= 0.25 && typeof logAppEvent === 'function') {
        logAppEvent('CLOCK', `reconcile(${source}) snap ${state.currentTimeSec.toFixed(2)}s -> ${progressSec.toFixed(2)}s`, {
          isPlaying,
          ui: state.playbackState
        });
      }
      state.currentTimeSec = progressSec;
      state.clockRate = 1.0;
    } else {
      const drift = progressSec - state.currentTimeSec;
      if (Math.abs(drift) > 1.55) {
        if (state.currentTimeSec - progressSec >= 0.25 && typeof logAppEvent === 'function') {
          logAppEvent('CLOCK', `reconcile(${source}) drift ${state.currentTimeSec.toFixed(2)}s -> ${progressSec.toFixed(2)}s`, {
            ui: state.playbackState
          });
        }
        state.currentTimeSec = progressSec;
        state.clockRate = 1.0;
      } else {
        state.clockRate = Math.min(1.08, Math.max(0.92, 1.0 + drift * 0.28));
      }
    }
    state.pcmFlowing = Boolean(isPlaying && !state.isBuffering);
  }
  state.isPlaying = isPlaying;
  if (typeof NativeMediaSession !== 'undefined' && typeof NativeMediaSession.sync === 'function') {
    NativeMediaSession.sync(trackChanged);
  }

  // Guarded DOM mutations with smooth cross-dissolve on song switch
  if (state.lastRenderedCover !== coverUrl && coverUrl) {
    state.lastRenderedCover = coverUrl;
    const mediumCoverUrl = imgs.length > 0 ? getSpotifyImage(imgs, 'medium') : (trackObj.cover || '');
    crossfadeNowPlayingCover(coverUrl, thumbUrl, shouldAnimateTransition, [mediumCoverUrl, rawCoverUrl]);
  }
  transitionTrackMetadataUI(state.playingTrackTitle, artistName, thumbUrl, shouldAnimateTransition);

  updatePlayPauseIcons();

  if (trackChanged) {
    setTimeout(preloadUpcomingCovers, 160);
    lyrLog(`trackChanged -> "${nextTitle}" id=${nextId} progress=${progressSec.toFixed(1)}s`);
    if (shouldAnimateTransition && npScrubberFill) {
      clearTimeout(scrubberResetTimer);
      npScrubberFill.classList.add('scrubber-resetting');
      scrubberResetTimer = setTimeout(() => {
        npScrubberFill.classList.remove('scrubber-resetting');
      }, 360);
    }

    // Pasar todas las variantes de URL ([coverUrl, rawCoverUrl, thumbUrl]) para lograr 0ms Cache HIT / DOM SYNC
    // desde la miniatura ya cargada en el DOM y evitar una segunda extracción asíncrona
    extractDynamicPaletteFromCover(coverUrl, false, [coverUrl, rawCoverUrl, thumbUrl]);

    // Actualizar barra de progreso e íconos de me gusta locales en 0ms
    const cleanId = cleanTrackId(trackObj.id || trackObj.uri);
    const isValidSpotifyId = Boolean(cleanId && /^[0-9A-Za-z]{22}$/.test(cleanId));
    if (isValidSpotifyId) {
      const isLocallyLiked = liveCatalog.likedTrackIds.has(cleanId);
      spotifyAuth.isLiked = isLocallyLiked;
      updateLikeButtonsUI(isLocallyLiked);
    } else {
      updateLikeButtonsUI(false);
    }

    // Desvanecer letras anteriores suavemente sin reconstruir DOM pesado en mitad de la animación de 60fps
    if (typeof exitLyricsManualScroll === 'function') {
      exitLyricsManualScroll({ skipSnapBack: true });
    }
    state.lyricsScrollOffset = 0;
    if (shouldAnimateTransition && lyricsScrollTrack) {
      lyricsScrollTrack.classList.remove('lyrics-translated', 'lyrics-translating');
  lyricsScrollTrack.classList.add('lyrics-fade-out');
    }
    updateScrubberAndLyricsUI(true);

    // Diferir reconstrucción de DOM de letras/cola y peticiones de red secundarias 220ms
    // cuando hay animación activa para que el crossfade de portada y texto corra a 60fps puros en el Echo Show 8
    clearTimeout(trackWorkDeferTimer);
    const runSecondaryTrackWork = () => {
      const primaryArtistForLyrics = (Array.isArray(trackObj.artists) && trackObj.artists[0] && trackObj.artists[0].name)
        ? trackObj.artists[0].name
        : (artistName ? artistName.split(',')[0].trim() : '');
      fetchSyncedLyricsForTrack(
        state.playingTrackTitle,
        primaryArtistForLyrics,
        albumName,
        hasRealDuration ? durationSec : 0,
        { spotifyId: nextId || '', isrc: state.playingTrackIsrc || '' }
      );
      fetchAndRenderQueueForCurrentTrack(trackObj);
      if (isValidSpotifyId) {
        spotifyFetch(`/me/tracks/contains?ids=${cleanId}`).then(res => {
          if (Array.isArray(res) && typeof res[0] === 'boolean' && state.playingTrackId === nextId) {
            spotifyAuth.isLiked = !!res[0];
            if (spotifyAuth.isLiked) {
              liveCatalog.likedTrackIds.add(cleanId);
            } else {
              liveCatalog.likedTrackIds.delete(cleanId);
            }
            updateLikeButtonsUI(spotifyAuth.isLiked);
            document.querySelectorAll(`[data-track-id="${cleanId}"]`).forEach(btn => {
              btn.classList.toggle('liked', spotifyAuth.isLiked);
              btn.setAttribute('title', spotifyAuth.isLiked ? 'Eliminar de Tus me gusta' : 'Guardar en Tus me gusta');
              const svg = btn.querySelector('svg');
              if (svg) {
                svg.setAttribute('fill', spotifyAuth.isLiked ? '#1ed760' : 'none');
                svg.setAttribute('stroke', spotifyAuth.isLiked ? '#1ed760' : 'currentColor');
              }
            });
          }
        }).catch(e => console.warn('[tracks/contains error]', e));
      }
    };

    if (isPlaying && isAudioLoadingPriorityActive()) {
      pendingAudioPrioritySecondaryWork = () => {
        if (state.playingTrackId === nextId) {
          runSecondaryTrackWork();
        }
      };
      scheduleAudioPriorityFallback();
    } else if (shouldAnimateTransition && state.isNowPlayingOpen) {
      pendingAudioPrioritySecondaryWork = null;
      trackWorkDeferTimer = setTimeout(runSecondaryTrackWork, 220);
    } else {
      pendingAudioPrioritySecondaryWork = null;
      runSecondaryTrackWork();
    }
  } else {
    if (!state.isPlaying) {
      updateScrubberAndLyricsUI(false);
    }
    if (!state.hasValidLyrics && !state.lyricsLoading && state.playingTrackTitle && typeof ensureLyricsLoadedForCurrentTrack === 'function') {
      if (hasRealDuration && Math.abs(durationSec - prevDurationSec) > 4) {
        ensureLyricsLoadedForCurrentTrack('duration_update');
      } else if (isPlaying && source !== 'user') {
        ensureLyricsLoadedForCurrentTrack(source);
      }
    }
  }
}

function reconcileIncomingPlaybackState(item, rawSec, incomingIsPlaying, source = 'poll') {
  if (!item) return;
  const apiId = cleanTrackId(item.id || item.uri || item.name);
  const apiTitle = (item.name || item.title || '').trim();
  const now = Date.now();
  const intent = state.userIntent;

  if (intent && now < intent.expiresAt) {
    if (intent.type === 'play_pause') {
      if (incomingIsPlaying !== intent.targetIsPlaying) {
        if (typeof logAppEvent === 'function') {
          logAppEvent('PLAY_SLOW', `Intent play_pause sobreescribió ${source}: incoming=${incomingIsPlaying} -> target=${intent.targetIsPlaying}`, {
            track: apiTitle,
            posSec: Math.round(rawSec)
          });
        }
        // Ignorar estado antiguo que aún no refleja el Play/Pause del usuario
        incomingIsPlaying = intent.targetIsPlaying;
      }
    } else if (intent.type === 'track_switch') {
      const prevIdMatch = Boolean(intent.prevId && apiId === intent.prevId);
      const prevTitleMatch = Boolean(intent.prevTitle && apiTitle.toLowerCase() === intent.prevTitle.toLowerCase());
      const targetIdMatch = Boolean(intent.targetId && apiId === intent.targetId);
      const targetTitleMatch = Boolean(intent.targetTitle && apiTitle.toLowerCase() === intent.targetTitle.toLowerCase());
      const switchingToDifferentTrack = (intent.prevId !== intent.targetId) ||
        (intent.prevTitle.toLowerCase() !== intent.targetTitle.toLowerCase());

      // 1. Si el reporte entrante todavía trae la canción anterior, descartarlo por completo
      if (switchingToDifferentTrack && (prevIdMatch || prevTitleMatch) && !targetIdMatch && !targetTitleMatch) {
        if (typeof logAppEvent === 'function') {
          logAppEvent('PLAY_SLOW', `Intent track_switch descartó ${source} (pista anterior: ${apiTitle})`, {
            want: intent.targetTitle
          });
        }
        return;
      }

      // 2. Si el usuario eligió una canción específica y llega otra distinta mientras carga, descartarla
      if (intent.isSpecificTrack && !targetIdMatch && !targetTitleMatch && (now < intent.startedAt + 3400)) {
        if (typeof logAppEvent === 'function') {
          logAppEvent('PLAY_SLOW', `Intent track_switch descartó ${source} (pista distinta: ${apiTitle})`, {
            want: intent.targetTitle
          });
        }
        return;
      }

      // 3. Ya llegó la nueva canción: mantener isPlaying = true mientras termina de hacer buffer
      //    y descartar posiciones imposibles arrastradas de la pista anterior (ej. 0:20 a los 300ms de iniciar)
      const elapsedSinceSwitchSec = Math.max(0, (now - intent.startedAt) / 1000);
      const isStaleCarriedPosition = (targetIdMatch || targetTitleMatch) &&
        elapsedSinceSwitchSec < 2.6 &&
        rawSec > (elapsedSinceSwitchSec + 3.5);
      if (isStaleCarriedPosition) {
        rawSec = 0;
      }
      if (now < intent.startedAt + 2400) {
        incomingIsPlaying = true;
      }
      if ((targetIdMatch || targetTitleMatch) && incomingIsPlaying && !isStaleCarriedPosition && rawSec > 0.05) {
        state.userIntent = null;
      }
    } else if (intent.type === 'seek') {
      incomingIsPlaying = intent.targetIsPlaying;
      if (Math.abs(rawSec - intent.targetSeekSec) > 2.5) {
        rawSec = intent.targetSeekSec;
      } else {
        state.userIntent = null;
      }
    }
  }

  state.lastConfirmedApiTrackId = apiId;
  state.lastConfirmedApiTrackTitle = apiTitle;
  applyTrackToUI(item, rawSec, incomingIsPlaying, source);
}

async function pollSpotifyCurrentPlayback(opts = {}) {
  if (!spotifyAuth.accessToken) return null;
  const pollSeq = playbackActionSeq;
  const autoOpenIfPlaying = Boolean(opts && opts.autoOpenIfPlaying);

  // Si el Web Player local está activo y reproduciendo en este navegador, consultar primero su estado en memoria (0ms de lag)
  if (isLocalWebPlayerActive() && typeof webPlayer.getCurrentState === 'function') {
    try {
      const localState = await webPlayer.getCurrentState();
      if (pollSeq !== playbackActionSeq) return null;
      if (localState && localState.track_window && localState.track_window.current_track) {
        handleWebPlayerStateChanged(localState);
        const isPlaying = !localState.paused;
        if (isPlaying && state.isBuffering && typeof setPlaybackBuffering === 'function') {
          setPlaybackBuffering(false);
        }
        updateActiveDeviceBadgeUI({
          id: webPlayerDeviceId,
          name: (typeof getLocalWebPlayerName === 'function') ? getLocalWebPlayerName() : 'SpotiEcho Web Player',
          type: 'Computer',
          is_active: true
        });
        if (autoOpenIfPlaying && isPlaying && !state.isNowPlayingOpen && !state.startupPlaybackChecked) {
          state.startupPlaybackChecked = true;
          openNowPlaying({ instant: true });
        } else if (autoOpenIfPlaying) {
          state.startupPlaybackChecked = true;
        }
        return { isPlaying, item: localState.track_window.current_track };
      }
    } catch (e) { }
  }

  const pb = await spotifyFetch('/me/player');
  // Si el usuario ejecutó cualquier acción mientras el request HTTP estaba en vuelo, descartar esta respuesta vieja
  if (pollSeq !== playbackActionSeq) return null;

  if (pb && pb.item) {
    const isPlaying = Boolean(pb.is_playing);
    const waitingForNativePcm = Boolean(
      typeof isLocalNativeEngineDirectReady === 'function' &&
      isLocalNativeEngineDirectReady() &&
      !state.pcmFlowing
    );
    if (isPlaying && state.isBuffering && !waitingForNativePcm && typeof setPlaybackBuffering === 'function') {
      setPlaybackBuffering(false);
    }
    // Solo adoptar el dispositivo remoto si está reproduciendo activamente, si es el Web Player local, o si el usuario lo eligió manualmente
    if (pb.device && pb.device.id) {
      const shouldAdoptDevice = Boolean(
        isPlaying ||
        (webPlayerDeviceId && pb.device.id === webPlayerDeviceId) ||
        (spotifyAuth.engineDeviceId && pb.device.id === spotifyAuth.engineDeviceId) ||
        (state.userSelectedDeviceId && pb.device.id === state.userSelectedDeviceId)
      );
      if (shouldAdoptDevice) {
        spotifyAuth.activeDeviceId = pb.device.id;
        spotifyAuth.activeDeviceName = (pb.device.id === webPlayerDeviceId)
          ? ((typeof getLocalWebPlayerName === 'function') ? getLocalWebPlayerName() : 'SpotiEcho Web Player')
          : pb.device.name;
        spotifyAuth.activeDeviceType = pb.device.type;
        if (isPlaying) {
          state.lastConfirmedApiDeviceId = pb.device.id;
        }
        updateActiveDeviceBadgeUI({
          ...pb.device,
          name: spotifyAuth.activeDeviceName
        });
        if (typeof pb.device.volume_percent === 'number' && typeof syncActiveDeviceVolumeUI === 'function' && !__remoteVolInFlight && Date.now() >= __remoteVolLockUntil) {
          syncActiveDeviceVolumeUI(pb.device.volume_percent);
        }
        if (typeof syncNativeRemoteVolumeState === 'function') {
          syncNativeRemoteVolumeState(pb.device);
        }
      }
    }
    const nowMs = Date.now();
    const pollShuffle = !!pb.shuffle_state;
    if (nowMs >= (state.shuffleToggleLockUntil || 0) || pollShuffle === Boolean(spotifyAuth.shuffleState)) {
      if (pollShuffle === Boolean(spotifyAuth.shuffleState)) state.shuffleToggleLockUntil = 0;
      spotifyAuth.shuffleState = pollShuffle;
    }
    const pollRepeat = pb.repeat_state || 'off';
    if (nowMs >= (state.repeatToggleLockUntil || 0) || pollRepeat === (spotifyAuth.repeatState || 'off')) {
      if (pollRepeat === (spotifyAuth.repeatState || 'off')) state.repeatToggleLockUntil = 0;
      spotifyAuth.repeatState = pollRepeat;
    }
    if (typeof updateShuffleButtonUI === 'function') updateShuffleButtonUI();
    if (typeof updateRepeatButtonUI === 'function') updateRepeatButtonUI();
    if (
      pb.context &&
      pb.context.uri &&
      !state.isLocalContextQueue &&
      !state.isAutoplayQueue
    ) {
      const pbCtxUri = String(pb.context.uri);
      if (pbCtxUri.startsWith('spotify:playlist:') || pbCtxUri.startsWith('spotify:album:')) {
        const pbCtxType = pbCtxUri.startsWith('spotify:album:') ? 'album' : 'playlist';
        if (!state.activeContextUri || state.activeContextUri !== pbCtxUri) {
          state.activeContextType = pbCtxType;
          state.activeContextUri = pbCtxUri;
        }
      }
    }
    const rawSec = (pb.progress_ms || 0) / 1000;
    reconcileIncomingPlaybackState(pb.item, rawSec, isPlaying, 'poll');

    if (autoOpenIfPlaying && isPlaying && !state.isNowPlayingOpen && !state.startupPlaybackChecked) {
      state.startupPlaybackChecked = true;
      openNowPlaying({ instant: true });
    } else if (autoOpenIfPlaying) {
      state.startupPlaybackChecked = true;
    }
    return { isPlaying, item: pb.item };
  } else if (autoOpenIfPlaying) {
    state.startupPlaybackChecked = true;
  }
  if (!spotifyAuth.activeDeviceName && typeof fetchAvailableDevices === 'function') {
    fetchAvailableDevices();
  }
  return null;
}

// --------------------------------------------------------------------------
// 9. LYRICS DOM & 60 FPS APPLE MUSIC SING RENDERING (ZERO-LAG + HELD GLOW)
// --------------------------------------------------------------------------
state.lyricDOMCache = [];
state.lastRenderedSec = -1;
state.lastScrubberRatio = -1;
state.clockRate = 1.0;
state.isNowPlayingOpen = false;
let npFullyOpenTimer = null;

function getLyricLineClass(idx, activeIdx, isOppositeVoice = false, highlightedSet = null, latestActiveIdx = -1) {
  const voiceCls = isOppositeVoice ? ' voice-opposite' : '';
  if (activeIdx < 0) {
    if (idx === 0) return `lyric-line distance-1${voiceCls}`;
    if (idx === 1) return `lyric-line distance-2${voiceCls}`;
    if (idx === 2) return `lyric-line distance-3${voiceCls}`;
    if (idx === 3) return `lyric-line distance-4${voiceCls}`;
    if (idx === 4) return `lyric-line distance-5${voiceCls}`;
    if (idx <= 9) return `lyric-line distance-far${voiceCls}`;
    return `lyric-line distance-far lyric-offscreen${voiceCls}`;
  }
  if (highlightedSet && highlightedSet.has(idx)) {
    return `lyric-line active${voiceCls}`;
  }
  const tailIdx = latestActiveIdx >= activeIdx ? latestActiveIdx : activeIdx;
  const diff = idx > tailIdx ? (idx - tailIdx) : (idx - activeIdx);
  if (diff === 0) return `lyric-line active${voiceCls}`;
  if (diff === -1) return `lyric-line distance-prev${voiceCls}`;
  if (diff >= -3 && diff <= -2) return `lyric-line distance-prev-far${voiceCls}`;
  if (diff < -3) return `lyric-line distance-prev-far lyric-offscreen${voiceCls}`;
  if (diff === 1) return `lyric-line distance-1${voiceCls}`;
  if (diff === 2) return `lyric-line distance-2${voiceCls}`;
  if (diff === 3) return `lyric-line distance-3${voiceCls}`;
  if (diff === 4) return `lyric-line distance-4${voiceCls}`;
  if (diff === 5) return `lyric-line distance-5${voiceCls}`;
  if (diff <= 7) return `lyric-line distance-far${voiceCls}`;
  return `lyric-line distance-far lyric-offscreen${voiceCls}`;
}

const FAST_CONNECTOR_WORDS = new Set([
  'el', 'la', 'los', 'las', 'un', 'una', 'de', 'del', 'al', 'a', 'en', 'con', 'por',
  'que', 'y', 'o', 'e', 'u', 'me', 'te', 'se', 'lo', 'le', 'mi', 'tu', 'su', 'si', 'no',
  'the', 'an', 'to', 'of', 'in', 'on', 'at', 'by', 'for', 'and', 'or', 'but', 'is', 'it',
  'as', 'be', 'my', 'you', 'we', 'he', 'she', 'im', 'its'
]);

const LYRICS_ANCHOR_OFFSET = 170;
const LYRICS_SNAP_BACK_DELAY_MS = 4000;
const LYRICS_RESUME_SNAP_BACK_DELAY_MS = 2500;
const LYRICS_DRAG_THRESHOLD_PX = 8;
const LYRICS_OVERSCROLL_MAX_PX = 84;

function getLyricsAnchorOffset() {
  if (typeof Viewport !== 'undefined' && Viewport.isMobilePortrait()) {
    const viewH = (npRightLyrics && npRightLyrics.clientHeight) ? npRightLyrics.clientHeight : 360;
    return Math.max(84, Math.round(viewH * 0.26));
  }
  return LYRICS_ANCHOR_OFFSET;
}

let lyricsSnapBackTimer = null;
let lyricsSnapBackClassTimer = null;
let lyricsInertiaRaf = null;
let lyricsWheelClearTimer = null;
let isLyricsPointerDragging = false;

function cacheLyricLineOffsets() {
  const cache = state.lyricDOMCache;
  if (!cache || cache.length === 0) return;
  const anchorOffset = getLyricsAnchorOffset();
  for (let i = 0; i < cache.length; i++) {
    cache[i].targetOffset = Math.max(0, cache[i].el.offsetTop - anchorOffset);
    const words = cache[i].words;
    if (words) {
      for (let w = 0; w < words.length; w++) {
        const wWidth = words[w].el.offsetWidth;
        if (wWidth > 0) words[w].widthPx = wWidth;
      }
    }
    const bgWords = cache[i].bgWords;
    if (bgWords) {
      for (let b = 0; b < bgWords.length; b++) {
        const bWidth = bgWords[b].el.offsetWidth;
        if (bWidth > 0) bgWords[b].widthPx = bWidth;
      }
    }
  }
  const lastTarget = cache[cache.length - 1].targetOffset || 0;
  const viewH = (npRightLyrics && npRightLyrics.clientHeight) ? npRightLyrics.clientHeight : 0;
  const trackH = (lyricsScrollTrack && lyricsScrollTrack.scrollHeight) ? lyricsScrollTrack.scrollHeight : 0;
  state.lyricsMaxScrollOffset = Math.max(0, lastTarget, trackH > viewH ? (trackH - viewH) : 0);
}

function getLyricsActiveTargetOffset() {
  const cache = state.lyricDOMCache;
  if (!cache || cache.length === 0) return 0;
  const active = (state.activeLineIndex >= 0 && cache[state.activeLineIndex]) ? cache[state.activeLineIndex] : null;
  if (!active) return 0;
  return typeof active.targetOffset === 'number'
    ? active.targetOffset
    : Math.max(0, active.el.offsetTop - getLyricsAnchorOffset());
}

function getLyricsMaxScrollOffset() {
  const cache = state.lyricDOMCache;
  if (!cache || cache.length === 0) return 0;
  if (typeof state.lyricsMaxScrollOffset === 'number' && state.lyricsMaxScrollOffset >= 0) {
    return state.lyricsMaxScrollOffset;
  }
  cacheLyricLineOffsets();
  return state.lyricsMaxScrollOffset || 0;
}

function rubberBandLyricsOffset(rawOffset, maxOffset) {
  if (rawOffset < 0) {
    const over = -rawOffset;
    return -Math.round((1 - (1 / ((over / 220) + 1))) * LYRICS_OVERSCROLL_MAX_PX * 100) / 100;
  }
  if (rawOffset > maxOffset) {
    const over = rawOffset - maxOffset;
    return maxOffset + Math.round((1 - (1 / ((over / 220) + 1))) * LYRICS_OVERSCROLL_MAX_PX * 100) / 100;
  }
  return rawOffset;
}

function applyLyricsScrollOffset(offsetPx) {
  const safeOffset = Number.isFinite(offsetPx) ? offsetPx : 0;
  state.lyricsScrollOffset = safeOffset;
  if (lyricsScrollTrack) {
    lyricsScrollTrack.style.transform = `translate3d(0, ${(-safeOffset).toFixed(2)}px, 0)`;
  }
}

function cancelLyricsInertia() {
  if (lyricsInertiaRaf !== null) {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(lyricsInertiaRaf);
    } else {
      clearTimeout(lyricsInertiaRaf);
    }
    lyricsInertiaRaf = null;
  }
}

function scheduleLyricsSnapBack(delayMs = LYRICS_SNAP_BACK_DELAY_MS) {
  clearTimeout(lyricsSnapBackTimer);
  lyricsSnapBackTimer = null;
  if (!state.lyricsManualScrolling || !state.isPlaying || isLyricsPointerDragging) return;
  const waitMs = (typeof delayMs === 'number' && delayMs >= 0) ? delayMs : LYRICS_SNAP_BACK_DELAY_MS;
  lyricsSnapBackTimer = setTimeout(() => {
    lyricsSnapBackTimer = null;
    if (state.lyricsManualScrolling && state.isPlaying && !isLyricsPointerDragging) {
      exitLyricsManualScroll({ animate: true });
    }
  }, waitMs);
}

function enterLyricsManualScroll(opts = {}) {
  if (!state.hasValidLyrics || state.lyricsLoading || !state.lyricDOMCache || state.lyricDOMCache.length === 0) {
    return false;
  }
  if (typeof settleAmllLineSprings === 'function') {
    settleAmllLineSprings();
  }
  state.lyricsManualScrolling = true;
  if (npRightLyrics) npRightLyrics.classList.add('is-manual-scroll');
  if (!opts.keepTimer) {
    clearTimeout(lyricsSnapBackTimer);
    lyricsSnapBackTimer = null;
  }
  clearTimeout(lyricsSnapBackClassTimer);
  if (lyricsScrollTrack) lyricsScrollTrack.classList.remove('is-snapping-back');
  if (opts.scheduleSnapBack) {
    scheduleLyricsSnapBack(opts.delayMs);
  }
  return true;
}

function exitLyricsManualScroll(opts = {}) {
  clearTimeout(lyricsSnapBackTimer);
  lyricsSnapBackTimer = null;
  clearTimeout(lyricsWheelClearTimer);
  lyricsWheelClearTimer = null;
  clearTimeout(lyricsSnapBackClassTimer);
  lyricsSnapBackClassTimer = null;
  cancelLyricsInertia();

  isLyricsPointerDragging = false;
  state.lyricsManualScrolling = false;
  if (npRightLyrics) {
    npRightLyrics.classList.remove('is-manual-scroll', 'is-dragging');
  }
  if (lyricsScrollTrack) {
    lyricsScrollTrack.classList.remove('is-dragging', 'is-wheel-scrolling', 'is-snapping-back');
  }

  if (!opts.skipSnapBack && lyricsScrollTrack) {
    const target = getLyricsActiveTargetOffset();
    if (opts.animate !== false) {
      lyricsScrollTrack.classList.add('is-snapping-back');
      applyLyricsScrollOffset(target);
      lyricsSnapBackClassTimer = setTimeout(() => {
        lyricsSnapBackClassTimer = null;
        if (lyricsScrollTrack) lyricsScrollTrack.classList.remove('is-snapping-back');
      }, 660);
    } else {
      applyLyricsScrollOffset(target);
    }
  }
}

function scrollLyricsByDelta(deltaPx, opts = {}) {
  cancelLyricsInertia();
  if (!enterLyricsManualScroll({ keepTimer: false })) return false;
  const maxOffset = getLyricsMaxScrollOffset();
  const nextOffset = Math.max(0, Math.min(maxOffset, (state.lyricsScrollOffset || 0) + (deltaPx || 0)));

  if (opts.smoothWheel && lyricsScrollTrack) {
    lyricsScrollTrack.classList.add('is-wheel-scrolling');
    clearTimeout(lyricsWheelClearTimer);
    lyricsWheelClearTimer = setTimeout(() => {
      lyricsWheelClearTimer = null;
      if (lyricsScrollTrack) lyricsScrollTrack.classList.remove('is-wheel-scrolling');
    }, 160);
  }

  applyLyricsScrollOffset(nextOffset);
  scheduleLyricsSnapBack(opts.snapDelayMs);
  return true;
}

(function initLyricsManualScroll() {
  if (!npRightLyrics || !lyricsScrollTrack) return;

  let pointerMode = null; // 'touch' | 'mouse' | null
  let startX = 0;
  let startY = 0;
  let lastY = 0;
  let lastTime = 0;
  let dragOriginOffset = 0;
  let hasDragged = false;
  let scrollVelocity = 0; // px/ms, positive moves lyrics toward bottom (offset increases)
  let dragRafId = null;
  let pendingDragOffset = null;

  function cancelPendingDragFrame() {
    if (dragRafId !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(dragRafId);
      } else {
        clearTimeout(dragRafId);
      }
      dragRafId = null;
    }
    pendingDragOffset = null;
  }

  function isLyricsPanelActive() {
    return Boolean(state.isNowPlayingOpen && state.nowPlayingMode === 'lyrics');
  }

  function canScrollLyricsNow() {
    return Boolean(
      isLyricsPanelActive() &&
      state.hasValidLyrics &&
      !state.lyricsLoading &&
      state.lyricDOMCache &&
      state.lyricDOMCache.length > 0
    );
  }

  function handlePointerStart(mode, clientX, clientY) {
    if (!canScrollLyricsNow()) return false;
    cancelPendingDragFrame();
    cancelLyricsInertia();
    clearTimeout(lyricsSnapBackTimer);
    lyricsSnapBackTimer = null;
    clearTimeout(lyricsSnapBackClassTimer);
    lyricsScrollTrack.classList.remove('is-snapping-back', 'is-wheel-scrolling');

    pointerMode = mode;
    startX = clientX;
    startY = clientY;
    lastY = clientY;
    lastTime = Date.now();
    dragOriginOffset = Number.isFinite(state.lyricsScrollOffset) ? state.lyricsScrollOffset : getLyricsActiveTargetOffset();
    hasDragged = false;
    scrollVelocity = 0;
    return true;
  }

  function handlePointerMove(clientX, clientY, cancelableEvent) {
    if (!pointerMode) return;
    const vpScale = window._echoViewportScale || 1;
    const dx = (clientX - startX) / vpScale;
    const dy = (clientY - startY) / vpScale;

    if (!hasDragged) {
      if (Math.abs(dy) >= LYRICS_DRAG_THRESHOLD_PX && Math.abs(dy) >= Math.abs(dx) * 0.8) {
        hasDragged = true;
        isLyricsPointerDragging = true;
        enterLyricsManualScroll({ keepTimer: false });
        npRightLyrics.classList.add('is-dragging');
        lyricsScrollTrack.classList.add('is-dragging');
      } else if (Math.abs(dx) > 16 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        pointerMode = null;
        return;
      } else {
        return;
      }
    }

    if (cancelableEvent) {
      if (typeof cancelableEvent.stopPropagation === 'function') {
        cancelableEvent.stopPropagation();
      }
      if (cancelableEvent.cancelable) {
        cancelableEvent.preventDefault();
      }
    }

    const now = Date.now();
    const dt = Math.max(4, now - lastTime);
    const stepDeltaScroll = (lastY - clientY) / vpScale;
    const instVel = stepDeltaScroll / dt;
    scrollVelocity = scrollVelocity * 0.45 + instVel * 0.55;
    lastY = clientY;
    lastTime = now;

    const maxOffset = getLyricsMaxScrollOffset();
    const rawOffset = dragOriginOffset - dy;
    const nextOffset = rubberBandLyricsOffset(rawOffset, maxOffset);
    state.lyricsScrollOffset = nextOffset;
    pendingDragOffset = nextOffset;

    if (dragRafId === null) {
      const flushDrag = () => {
        dragRafId = null;
        if (pendingDragOffset !== null) {
          const offsetToApply = pendingDragOffset;
          pendingDragOffset = null;
          applyLyricsScrollOffset(offsetToApply);
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        dragRafId = requestAnimationFrame(flushDrag);
      } else {
        flushDrag();
      }
    }
  }

  function settleToBoundsAndScheduleSnap() {
    const maxOffset = getLyricsMaxScrollOffset();
    const cur = state.lyricsScrollOffset || 0;
    if (cur < 0 || cur > maxOffset) {
      const clamped = Math.max(0, Math.min(maxOffset, cur));
      lyricsScrollTrack.classList.add('is-snapping-back');
      applyLyricsScrollOffset(clamped);
      clearTimeout(lyricsSnapBackClassTimer);
      lyricsSnapBackClassTimer = setTimeout(() => {
        lyricsSnapBackClassTimer = null;
        if (lyricsScrollTrack) lyricsScrollTrack.classList.remove('is-snapping-back');
      }, 660);
    }
    scheduleLyricsSnapBack();
  }

  function handlePointerEnd() {
    if (!pointerMode) return;
    if (pendingDragOffset !== null) {
      applyLyricsScrollOffset(pendingDragOffset);
    }
    cancelPendingDragFrame();
    const endedDrag = hasDragged;
    const releaseVel = scrollVelocity;
    const timeSinceMove = Date.now() - lastTime;

    pointerMode = null;
    isLyricsPointerDragging = false;
    npRightLyrics.classList.remove('is-dragging');

    if (!endedDrag) {
      lyricsScrollTrack.classList.remove('is-dragging');
      if (state.lyricsManualScrolling) {
        scheduleLyricsSnapBack();
      }
      return;
    }

    state.lyricsLastDragEndAt = Date.now();
    const maxOffset = getLyricsMaxScrollOffset();
    const currentOffset = state.lyricsScrollOffset || 0;

    if (currentOffset < 0 || currentOffset > maxOffset) {
      lyricsScrollTrack.classList.remove('is-dragging');
      settleToBoundsAndScheduleSnap();
      return;
    }

    if (Math.abs(releaseVel) > 0.14 && timeSinceMove <= 90) {
      let vel = Math.max(-2.6, Math.min(2.6, releaseVel));
      let prevFrameTime = Date.now();

      const stepInertia = () => {
        lyricsInertiaRaf = null;
        if (!state.lyricsManualScrolling || pointerMode) {
          lyricsScrollTrack.classList.remove('is-dragging');
          return;
        }
        const now = Date.now();
        const frameMs = Math.min(48, Math.max(8, now - prevFrameTime));
        prevFrameTime = now;

        const nextOffset = (state.lyricsScrollOffset || 0) + vel * frameMs;
        vel *= Math.pow(0.935, frameMs / 16.67);

        if (nextOffset < 0 || nextOffset > maxOffset) {
          applyLyricsScrollOffset(Math.max(0, Math.min(maxOffset, nextOffset)));
          lyricsScrollTrack.classList.remove('is-dragging');
          scheduleLyricsSnapBack();
          return;
        }

        applyLyricsScrollOffset(nextOffset);
        if (Math.abs(vel) >= 0.05) {
          lyricsInertiaRaf = requestAnimationFrame(stepInertia);
        } else {
          lyricsScrollTrack.classList.remove('is-dragging');
          scheduleLyricsSnapBack();
        }
      };

      lyricsInertiaRaf = requestAnimationFrame(stepInertia);
      return;
    }

    lyricsScrollTrack.classList.remove('is-dragging');
    scheduleLyricsSnapBack();
  }

  npRightLyrics.addEventListener('touchstart', (e) => {
    if (isLyricsPanelActive() && typeof e.stopPropagation === 'function') {
      e.stopPropagation();
    }
    if (!e.touches || e.touches.length !== 1) {
      if (pointerMode === 'touch') handlePointerEnd();
      return;
    }
    handlePointerStart('touch', e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: true });

  npRightLyrics.addEventListener('touchmove', (e) => {
    if (isLyricsPanelActive() && typeof e.stopPropagation === 'function') {
      e.stopPropagation();
    }
    if (pointerMode !== 'touch') return;
    if (!e.touches || e.touches.length !== 1) {
      handlePointerEnd();
      return;
    }
    handlePointerMove(e.touches[0].clientX, e.touches[0].clientY, e);
  }, { passive: false });

  npRightLyrics.addEventListener('touchend', (e) => {
    if (isLyricsPanelActive() && e && typeof e.stopPropagation === 'function') {
      e.stopPropagation();
    }
    if (pointerMode === 'touch') handlePointerEnd();
  }, { passive: true });

  npRightLyrics.addEventListener('touchcancel', (e) => {
    if (isLyricsPanelActive() && e && typeof e.stopPropagation === 'function') {
      e.stopPropagation();
    }
    if (pointerMode === 'touch') handlePointerEnd();
  }, { passive: true });

  npRightLyrics.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (isLyricsPanelActive() && typeof e.stopPropagation === 'function') {
      e.stopPropagation();
    }
    handlePointerStart('mouse', e.clientX, e.clientY);
  });

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('touchend', () => {
      if (pointerMode === 'touch') handlePointerEnd();
    }, { passive: true });

    window.addEventListener('touchcancel', () => {
      if (pointerMode === 'touch') handlePointerEnd();
    }, { passive: true });

    window.addEventListener('mousemove', (e) => {
      if (pointerMode === 'mouse') handlePointerMove(e.clientX, e.clientY, e);
    });

    window.addEventListener('mouseup', () => {
      if (pointerMode === 'mouse') handlePointerEnd();
    });
  }

  npRightLyrics.addEventListener('wheel', (e) => {
    if (!isLyricsPanelActive()) return;
    if (typeof e.stopPropagation === 'function') {
      e.stopPropagation();
    }
    if (!canScrollLyricsNow()) return;
    const scaleY = e.deltaMode === 1 ? 32 : (e.deltaMode === 2 ? 320 : 1);
    const rawDelta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? (e.deltaY * scaleY) : 0;
    if (e.cancelable) e.preventDefault();
    if (!rawDelta) return;
    const clampedDelta = Math.max(-180, Math.min(180, rawDelta));
    scrollLyricsByDelta(clampedDelta, { smoothWheel: true });
  }, { passive: false });
})();

function buildLyricsSkeletonHTML() {
  const rows = [
    { width: '74%', opacity: '0.86', delay: '0ms' },
    { width: '54%', opacity: '0.70', delay: '110ms' },
    { width: '82%', opacity: '0.54', delay: '220ms' },
    { width: '46%', opacity: '0.39', delay: '330ms' },
    { width: '68%', opacity: '0.26', delay: '440ms' },
    { width: '58%', opacity: '0.15', delay: '550ms' }
  ];
  const linesHtml = rows.map(r => (
    `<div class="lyrics-skeleton-line" style="width: ${r.width}; --skel-opacity: ${r.opacity}; --skel-delay: ${r.delay};"></div>`
  )).join('');
  return `
    <div class="lyrics-skeleton-list" aria-hidden="true">
      <div class="lyrics-skeleton-dots">
        <span class="lyrics-skeleton-dot"></span>
        <span class="lyrics-skeleton-dot"></span>
        <span class="lyrics-skeleton-dot"></span>
      </div>
      ${linesHtml}
    </div>
  `;
}

function renderLyricsLoadingSkeleton() {
  if (!lyricsScrollTrack) return;
  if (!lyricsScrollTrack.querySelector('.lyrics-skeleton-list')) {
    lyricsScrollTrack.innerHTML = buildLyricsSkeletonHTML();
    applyLyricsScrollOffset(0);
    lyricsScrollTrack.classList.remove('lyrics-translated', 'lyrics-translating');
  lyricsScrollTrack.classList.add('lyrics-fade-out');
    requestAnimationFrame(() => {
      if (state.lyricsLoading && !state.hasValidLyrics && lyricsScrollTrack) {
        lyricsScrollTrack.classList.remove('lyrics-fade-out');
      }
    });
  } else {
    lyricsScrollTrack.classList.remove('lyrics-fade-out');
  }
}

function buildSustainedCharsHtml(wordText) {
  return Array.from(wordText || '').map((ch, idx) => (
    `<span class="lw-char" style="--ci:${idx}">${escapeHtml(ch)}</span>`
  )).join('');
}

function buildLyricWordSpanHtml(wordText, wStart, wEnd, isLast, isSingleWordLine, isBg = false, extraOpts = null) {
  const dur = Math.max(0.06, wEnd - wStart);
  const durMs = dur * 1000;
  const cleanWord = (wordText || '').replace(/[^a-zA-ZáéíóúñüÁÉÍÓÚÑÜ']/g, '');
  const syllables = estimateWordSyllables(cleanWord);
  const isSyl = Boolean(extraOpts && extraOpts.isSyl);
  const isWordEnd = extraOpts && typeof extraOpts.isWordEnd === 'boolean' ? extraOpts.isWordEnd : true;
  const fullWordText = (extraOpts && extraOpts.fullWordText) ? extraOpts.fullWordText : '';
  const isHeld = !isBg && (dur >= 0.48 || (isLast && dur >= 0.32));
  const isSustained = (typeof AMLLEngine !== 'undefined' && typeof AMLLEngine.shouldEmphasizeWord === 'function')
    ? AMLLEngine.shouldEmphasizeWord(wordText, durMs, isLast, isBg)
    : (!isBg && (dur >= 0.95 || (isLast && dur >= 0.85)) && cleanWord.length >= 2 && cleanWord.length <= 7);
  const isPunchy = cleanWord.length <= 3 && syllables <= 1.1;
  const waveStyle = isSustained ? ` style="--wave-dur:${Math.min(2.2, Math.max(0.85, dur * 0.95)).toFixed(2)}s"` : '';
  const innerHtml = isSustained ? buildSustainedCharsHtml(wordText) : escapeHtml(wordText);
  const sylCls = isSyl ? ' lyric-syl' : '';
  const wordTextAttr = (fullWordText && isWordEnd) ? ` data-word-text="${escapeHtml(fullWordText)}"` : '';
  return `<span class="lyric-word${sylCls} pending" data-wstart="${wStart.toFixed(3)}" data-wend="${wEnd.toFixed(3)}" data-punchy="${isPunchy ? '1' : '0'}" data-held="${isHeld ? '1' : '0'}" data-sustained="${isSustained ? '1' : '0'}" data-last="${isLast ? '1' : '0'}" data-syl="${isSyl ? '1' : '0'}" data-word-end="${isWordEnd ? '1' : '0'}"${wordTextAttr}${waveStyle}>${innerHtml}</span>`;
}

function buildWordOrSyllablesHtml(wObj, isLastWord, isSingleWordLine, isBg = false) {
  if (wObj && Array.isArray(wObj.syllables) && wObj.syllables.length >= 2) {
    const syls = wObj.syllables;
    const inner = syls.map((sObj, sIdx) => {
      const isLastSylOfWord = sIdx === syls.length - 1;
      return buildLyricWordSpanHtml(
        sObj.text,
        sObj.start,
        sObj.end,
        isLastWord && isLastSylOfWord,
        isSingleWordLine,
        isBg,
        { isSyl: true, isWordEnd: isLastSylOfWord, fullWordText: wObj.text }
      );
    }).join('');
    return `<span class="lyric-word-group" data-last="${isLastWord ? '1' : '0'}">${inner}</span>`;
  }
  return buildLyricWordSpanHtml(wObj.text, wObj.start, wObj.end, isLastWord, isSingleWordLine, isBg, null);
}

function buildPhoneticWordTimings(rawText, startSec, endSec) {
  const words = (rawText || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lineDuration = Math.max(0.32, endSec - startSec);

  const rawPauses = words.map((w, idx) => {
    if (idx === words.length - 1) return 0;
    if (/[.;:!?\u2026—-]$/.test(w)) return 0.16;
    if (/[,]$/.test(w)) return 0.10;
    return 0;
  });
  const totalRawPause = rawPauses.reduce((a, b) => a + b, 0);
  const maxAllowedPause = lineDuration * 0.18;
  const pauseScale = totalRawPause > maxAllowedPause ? (maxAllowedPause / totalRawPause) : 1;
  const pauses = rawPauses.map(p => p * pauseScale);
  const singingBudget = Math.max(0.25, lineDuration - pauses.reduce((a, b) => a + b, 0));

  const weights = words.map((w, idx) => {
    const cleanWord = w.replace(/[^a-zA-ZáéíóúñüÁÉÍÓÚÑÜ']/g, '');
    const lowerClean = cleanWord.replace(/'/g, '').toLowerCase();
    const syllables = estimateWordSyllables(cleanWord);
    let weight = 0.60 + syllables * 0.85;
    const isLastWord = idx === words.length - 1;
    const hasPausePunct = /[,.;:!?\u2026~-]$/.test(w);
    const hasRepeatedVowel = /([aeiouáéíóú])\1/i.test(cleanWord);

    if (FAST_CONNECTOR_WORDS.has(lowerClean) && !isLastWord && !hasPausePunct) {
      weight *= 0.68;
    }
    if (isLastWord) weight *= 1.18;
    if (hasPausePunct) weight *= 1.15;
    if (hasRepeatedVowel) weight *= 1.30;
    return weight;
  });

  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
  let cursorSec = startSec;
  return words.map((w, wIdx) => {
    const dur = (weights[wIdx] / totalWeight) * singingBudget;
    const wStart = cursorSec;
    const wEnd = cursorSec + dur;
    cursorSec = wEnd + pauses[wIdx];
    return { text: w, start: wStart, end: wEnd };
  });
}

function buildCachedWordEntry(wEl) {
  const wStart = parseFloat(wEl.getAttribute('data-wstart')) || 0;
  const wEnd = parseFloat(wEl.getAttribute('data-wend')) || (wStart + 0.4);
  const isSustained = wEl.getAttribute('data-sustained') === '1';
  const charEls = isSustained ? Array.from(wEl.querySelectorAll('.lw-char')) : null;
  const isSyl = wEl.getAttribute('data-syl') === '1';
  const isWordEnd = wEl.getAttribute('data-word-end') !== '0';
  return {
    el: wEl,
    text: wEl.textContent || '',
    wordText: wEl.getAttribute('data-word-text') || (wEl.textContent || ''),
    charHtml: isSustained ? wEl.innerHTML : '',
    charEls,
    wStart,
    wEnd,
    wDur: Math.max(0.06, wEnd - wStart),
    isPunchy: wEl.getAttribute('data-punchy') === '1',
    isHeld: wEl.getAttribute('data-held') === '1',
    isSustained,
    isSyl,
    isWordEnd,
    isLast: wEl.getAttribute('data-last') === '1',
    widthPx: 0,
    heightPx: 0,
    maskConfigured: false,
    maskMinOffset: 0,
    maskFadeW: 0,
    lastMaskPos: null,
    amllAnims: null,
    state: 'pending',
    clipEl: null,
    fillEl: null,
    lastShiftPx: -1,
    glintTimer: null,
    sparkleEvaluated: false
  };
}

function buildLyricsDOM(lyricsArray) {
  if (typeof settleAmllLineSprings === 'function') {
    settleAmllLineSprings();
  }
  exitLyricsManualScroll({ skipSnapBack: true });
  applyLyricsScrollOffset(0);
  state.lyricsMaxScrollOffset = -1;
  clearActiveWordSparkles();
  activeBgLineIndices.clear();
  if (typeof LyricFx !== 'undefined' && typeof LyricFx.analyzeTrack === 'function') {
    LyricFx.analyzeTrack({
      trackId: state.playingTrackId || '',
      title: state.playingTrackTitle || '',
      artist: state.playingArtist || '',
      lyrics: lyricsArray
    });
  }
  const firstLineStart = (lyricsArray[0] && lyricsArray[0].start) || 0;
  const hasIntroInterlude = firstLineStart >= 4.0;
  const introHtml = hasIntroInterlude
    ? `<div class="amll-interlude-dots" data-istart="0" data-iend="${(firstLineStart - 0.15).toFixed(2)}"><span class="amll-interlude-dot"></span><span class="amll-interlude-dot"></span><span class="amll-interlude-dot"></span></div>`
    : '';

  lyricsScrollTrack.innerHTML = introHtml + lyricsArray.map((line, lineIdx) => {
    let wordsHtml = '';
    let bgHtml = '';
    let resolvedBgStart = line.bgStart || 0;
    let resolvedBgEnd = line.bgEnd || 0;

    if (Array.isArray(line.words) && line.words.length > 0) {
      // 100% REAL APPLE MUSIC TIMESTAMPS (with true syllable granularity from LyricsPlus)
      const isSingleWord = line.words.length === 1;
      wordsHtml = line.words.map((wObj, wIdx) => (
        buildWordOrSyllablesHtml(wObj, wIdx === line.words.length - 1, isSingleWord, false)
      )).join('');

      if (Array.isArray(line.bgWords) && line.bgWords.length > 0) {
        const bgInnerHtml = line.bgWords.map((wObj, wIdx) => (
          buildWordOrSyllablesHtml(wObj, wIdx === line.bgWords.length - 1, line.bgWords.length === 1, true)
        )).join('');
        resolvedBgStart = line.bgWords[0].start;
        resolvedBgEnd = line.bgWords[line.bgWords.length - 1].end;
        bgHtml = `<div class="lyric-bg-wrap" data-bgstart="${resolvedBgStart.toFixed(3)}" data-bgend="${resolvedBgEnd.toFixed(3)}"><div class="lyric-bg-inner">${bgInnerHtml}</div></div>`;
      }
    } else {
      // FALLBACK TO REFINED ALGORITHMIC PHONETIC ENGINE (for LRCLIB plain line lyrics)
      const lineEndTarget = line.end || (line.start + 3.6);
      const hasBgText = Boolean(line.bgText && line.bgText.trim());
      const mainEndTarget = hasBgText
        ? (line.start + Math.max(0.35, (lineEndTarget - line.start) * 0.72))
        : lineEndTarget;

      const mainTimed = buildPhoneticWordTimings(line.text, line.start, mainEndTarget);
      wordsHtml = mainTimed.map((wObj, wIdx) => (
        buildLyricWordSpanHtml(wObj.text, wObj.start, wObj.end, wIdx === mainTimed.length - 1, mainTimed.length === 1, false)
      )).join('');

      if (hasBgText) {
        const bgStartEst = Math.max(line.start + 0.25, mainEndTarget - 0.10);
        const bgEndEst = Math.max(bgStartEst + 0.35, lineEndTarget);
        const bgTimed = buildPhoneticWordTimings(line.bgText, bgStartEst, bgEndEst);
        if (bgTimed.length > 0) {
          const bgInnerHtml = bgTimed.map((wObj, wIdx) => (
            buildLyricWordSpanHtml(wObj.text, wObj.start, wObj.end, wIdx === bgTimed.length - 1, bgTimed.length === 1, true)
          )).join('');
          resolvedBgStart = bgTimed[0].start;
          resolvedBgEnd = bgTimed[bgTimed.length - 1].end;
          bgHtml = `<div class="lyric-bg-wrap" data-bgstart="${resolvedBgStart.toFixed(3)}" data-bgend="${resolvedBgEnd.toFixed(3)}"><div class="lyric-bg-inner">${bgInnerHtml}</div></div>`;
        }
      }
    }

    const gapAfter = (line.lineEnd || line.end) - Math.max(line.end || 0, resolvedBgEnd || 0);
    const interludeAfterHtml = gapAfter >= 4.2
      ? `<div class="amll-interlude-dots" data-istart="${(Math.max(line.end || 0, resolvedBgEnd || 0) + 0.15).toFixed(2)}" data-iend="${(line.lineEnd - 0.15).toFixed(2)}"><span class="amll-interlude-dot"></span><span class="amll-interlude-dot"></span><span class="amll-interlude-dot"></span></div>`
      : '';

    const initialCls = getLyricLineClass(lineIdx, -1, Boolean(line.isOppositeVoice));
    return `<div class="${initialCls}" data-line-idx="${lineIdx}" data-start="${line.start}" data-end="${line.end}"><div class="lyric-main-row">${wordsHtml}</div><div class="lyric-translation" aria-hidden="true"></div>${bgHtml}</div>${interludeAfterHtml}`;
  }).join('');

  const songwriters = Array.isArray(lyricsArray && lyricsArray.songwriters)
    ? lyricsArray.songwriters.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
    : [];
  const creditsHtml = songwriters.length > 0
    ? `<div class="amll-credits-line" id="amllCreditsLine"><span class="amll-credits-label">Escrita por</span> <span class="amll-credits-names">${escapeHtml(songwriters.join(', '))}</span></div>`
    : '';
  if (creditsHtml) {
    lyricsScrollTrack.insertAdjacentHTML('beforeend', creditsHtml);
  }
  state.lyricCreditsEl = lyricsScrollTrack.querySelector('#amllCreditsLine') || null;
  state.lyricCreditsActive = false;

  lyricsScrollTrack.classList.toggle('mode-line', state.wordByWordLyrics === false);

  // Pre-cache all DOM references & timing floats so the 60fps loop does zero DOM queries or layout reads
  const lineEls = Array.from(lyricsScrollTrack.querySelectorAll('.lyric-line'));
  const interludeEls = Array.from(lyricsScrollTrack.querySelectorAll('.amll-interlude-dots'));

  state.interludeDOMCache = interludeEls.map(iEl => {
    const dots = Array.from(iEl.querySelectorAll('.amll-interlude-dot'));
    const iStart = parseFloat(iEl.getAttribute('data-istart')) || 0;
    const iEnd = parseFloat(iEl.getAttribute('data-iend')) || (iStart + 4);
    return {
      el: iEl,
      dots,
      dotStates: [false, false, false],
      iStart,
      iEnd,
      iDur: Math.max(0.5, iEnd - iStart),
      active: false,
      lastReadyPulse: false
    };
  });

  state.lyricDOMCache = lineEls.map((lineEl, idx) => {
    const lineData = lyricsArray[idx] || {};
    const mainRowEl = lineEl.querySelector('.lyric-main-row');
    const translationEl = lineEl.querySelector('.lyric-translation');
    const wordEls = mainRowEl ? Array.from(mainRowEl.querySelectorAll('.lyric-word')) : Array.from(lineEl.querySelectorAll('.lyric-word'));
    const bgWrapEl = lineEl.querySelector('.lyric-bg-wrap');
    const bgWordEls = bgWrapEl ? Array.from(bgWrapEl.querySelectorAll('.lyric-word')) : [];
    const bgStart = bgWrapEl ? (parseFloat(bgWrapEl.getAttribute('data-bgstart')) || 0) : 0;
    const bgEnd = bgWrapEl ? (parseFloat(bgWrapEl.getAttribute('data-bgend')) || 0) : 0;
    const isOppositeVoice = Boolean(lineData.isOppositeVoice);
    const initialCls = getLyricLineClass(idx, -1, isOppositeVoice);
    return {
      el: lineEl,
      lastClass: initialCls,
      isOppositeVoice,
      targetOffset: 0,
      start: lineData.start || 0,
      end: lineData.end || ((lineData.start || 0) + 4),
      lineEnd: lineData.lineEnd || lineData.end || ((lineData.start || 0) + 5),
      words: wordEls.map(buildCachedWordEntry),
      translationEl,
      bgWrapEl,
      bgWords: bgWordEls.map(buildCachedWordEntry),
      bgStart,
      bgEnd,
      bgOpen: false,
      cascadeTimer: null,
      posYSpring: (typeof AMLLEngine !== 'undefined' && AMLLEngine.AMLLSpring) ? new AMLLEngine.AMLLSpring(0) : null,
      scaleSpring: (typeof AMLLEngine !== 'undefined' && AMLLEngine.AMLLSpring)
        ? new AMLLEngine.AMLLSpring(
            getTargetLineScale(idx, -1, false, Boolean(typeof document !== 'undefined' && document.body && document.body.classList.contains('layout-mobile'))),
            { mass: 1, stiffness: 175, damping: 27, soft: true, epsilon: 0.0008, vEpsilon: 0.005 }
          )
        : null
    };
  });
  lyricsScrollTrack.classList.remove('lyrics-translated', 'lyrics-translating');
  lyricsScrollTrack.classList.add('lyrics-fade-out');
  requestAnimationFrame(() => {
    cacheLyricLineOffsets();
    requestAnimationFrame(() => {
      lyricsScrollTrack.classList.remove('lyrics-fade-out');
    });
  });
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${rem < 10 ? '0' : ''}${rem}`;
}

// Hardware PCM clock already accounts for AudioTrack + AudioFlinger buffer latency
const LYRIC_SYNC_LEAD_SEC = 0.04;
const LYRIC_WIPE_FEATHER_PX = 28;
const wordWipePool = [];
const MAX_WORD_WIPE_POOL = 12;

// Pooled Stardust 4-Point Glint FX (GPU-composited, detached into #lyricsScrollTrack so line transitions NEVER cut or blur them)
const wordSparklePool = [];
const activeWordSparkles = new Set();
const activeBgLineIndices = new Set();
const MAX_WORD_SPARKLE_POOL = 24;
const SPARKLE_STAR_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1.2L14.4 9.6L22.8 12L14.4 14.4L12 22.8L9.6 14.4L1.2 12L9.6 9.6Z"/></svg>';
const SPARKLE_PRESETS = [
  { px: 0.88, py: 0.10, sx: '10px',  sy: '-20px', sr: '42deg',  sz: '13px',  ss: '1.08', dur: '780ms', del: '0ms' },
  { px: 0.58, py: -0.04, sx: '-7px', sy: '-24px', sr: '-36deg', sz: '9.5px', ss: '0.96', dur: '840ms', del: '95ms' },
  { px: 0.96, py: 0.36, sx: '15px',  sy: '-13px', sr: '54deg',  sz: '8.5px', ss: '0.92', dur: '720ms', del: '175ms' },
  { px: 0.34, py: 0.04, sx: '-12px', sy: '-18px', sr: '-48deg', sz: '9px',   ss: '0.94', dur: '800ms', del: '130ms' }
];
const FIREWORK_PRESETS = [
  { px: 0.84, py: 0.06, sx: '0px',   sy: '-26px', sr: '18deg',  ss: '1.15', dur: '920ms', del: '0ms' },
  { px: 0.84, py: 0.08, sx: '24px',  sy: '-20px', sr: '58deg',  ss: '1.04', dur: '880ms', del: '35ms' },
  { px: 0.82, py: 0.08, sx: '-22px', sy: '-19px', sr: '-54deg', ss: '1.04', dur: '900ms', del: '45ms' },
  { px: 0.86, py: 0.12, sx: '28px',  sy: '-4px',  sr: '82deg',  ss: '0.96', dur: '840ms', del: '75ms' },
  { px: 0.80, py: 0.10, sx: '-24px', sy: '-5px',  sr: '-78deg', ss: '0.94', dur: '860ms', del: '85ms' },
  { px: 0.84, py: 0.14, sx: '12px',  sy: '-31px', sr: '36deg',  ss: '0.92', dur: '940ms', del: '110ms' }
];
// Super Bowl PR Flag Firework Plume: angled cleanly to the RIGHT so it never covers the lyrics above
const PR_PLUME_PRESETS = [
  { px: 0.96, py: 0.44, sx: '18px',  sy: '-6px',  sr: '0deg',   rot0: '0deg',  ss: '0.96', dur: '1120ms', del: '0ms' },
  { px: 1.00, py: 0.34, sx: '36px',  sy: '-14px', sr: '0deg',   rot0: '0deg',  ss: '0.98', dur: '1180ms', del: '45ms' },
  { px: 0.98, py: 0.38, sx: '38px',  sy: '-24px', sr: '44deg',  rot0: '44deg', ss: '1.05', dur: '980ms',  del: '20ms' },
  { px: 1.00, py: 0.42, sx: '52px',  sy: '-16px', sr: '62deg',  rot0: '62deg', ss: '1.08', dur: '1020ms', del: '35ms' },
  { px: 1.00, py: 0.48, sx: '56px',  sy: '-6px',  sr: '78deg',  rot0: '78deg', ss: '1.08', dur: '1020ms', del: '25ms' },
  { px: 0.98, py: 0.46, sx: '30px',  sy: '-18px', sr: '50deg',  rot0: '50deg', ss: '0.98', dur: '900ms',  del: '0ms' },
  { px: 1.02, py: 0.52, sx: '44px',  sy: '4px',   sr: '96deg',  rot0: '96deg', ss: '0.98', dur: '900ms',  del: '10ms' },
  { px: 1.02, py: 0.50, sx: '52px',  sy: '10px',  sr: '104deg', rot0: '104deg',ss: '1.04', dur: '980ms',  del: '45ms' },
  { px: 1.02, py: 0.36, sx: '42px',  sy: '-12px', sr: '28deg',  rot0: '0deg',  ss: '1.14', dur: '1060ms', del: '65ms' }
];
let nextSparkleAllowedAt = 0;

function getLyricFxOverlayHost() {
  const container = npRightLyrics || (lyricsScrollTrack && lyricsScrollTrack.parentElement);
  if (!container || typeof document === 'undefined') return lyricsScrollTrack;
  let overlay = container.querySelector('.lyric-fx-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.className = 'lyric-fx-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    container.appendChild(overlay);
  }
  return overlay;
}

function recycleWordSparkle(entry) {
  if (!entry) return;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  activeWordSparkles.delete(entry);
  if (entry.el && entry.el.parentNode) {
    entry.el.remove();
  }
  if (entry.el && wordSparklePool.length < MAX_WORD_SPARKLE_POOL) {
    entry.el.className = 'lw-sparkle';
    wordSparklePool.push(entry.el);
  }
}

function clearActiveWordSparkles() {
  nextSparkleAllowedAt = 0;
  if (activeWordSparkles.size === 0) return;
  Array.from(activeWordSparkles).forEach(recycleWordSparkle);
}

function getWordAndLineText(wObj, activeLine) {
  const wordText = wObj ? (wObj.wordText || (wObj.el ? wObj.el.textContent : '') || '').trim() : '';
  const lineText = (activeLine && activeLine.el) ? (activeLine.el.textContent || '').trim() : '';
  return { wordText, lineText };
}

function shouldEarnWordSparkle(wObj, activeLine) {
  if (!wObj || !wObj.el) return false;
  const now = Date.now();
  if (now < nextSparkleAllowedAt) return false;

  const { wordText, lineText } = getWordAndLineText(wObj, activeLine);
  const isKeywordHit = Boolean(
    typeof LyricFx !== 'undefined' &&
    typeof LyricFx.isKeywordTriggerWord === 'function' &&
    LyricFx.isKeywordTriggerWord(wordText, lineText)
  );

  const isBigHold = wObj.wDur >= 1.45;
  const lineBreathGap = activeLine ? Math.max(0, (activeLine.lineEnd || activeLine.end) - activeLine.end) : 0;
  const isDramaticPhraseEnd = wObj.isLast && wObj.wDur >= 0.92 && lineBreathGap >= 0.35;
  const isLongSustained = wObj.isSustained && wObj.wDur >= 1.05;

  if (!isKeywordHit && !isBigHold && !isDramaticPhraseEnd && !isLongSustained) return false;

  // Keep it rare & surprising: keyword hits & huge holds always earn it, medium holds ~55% of the time
  if (!isKeywordHit && !isBigHold && Math.random() > 0.55) {
    nextSparkleAllowedAt = now + 2000;
    return false;
  }

  // Earned! Organic cooldown so sparkles feel special, never spammed
  nextSparkleAllowedAt = now + (isKeywordHit ? (4600 + Math.random() * 2200) : (6000 + Math.random() * 3500));
  return true;
}

function spawnWordStardust(wObj, activeLine) {
  const fxHost = getLyricFxOverlayHost();
  if (!wObj || !wObj.el || typeof document === 'undefined' || !fxHost) return;

  // Compute coordinates in viewport-pinned .lyric-fx-overlay so sparkles NEVER teleport or clip when #lyricsScrollTrack scrolls!
  const vpScale = window._echoViewportScale || 1;
  const hostRect = fxHost.getBoundingClientRect();
  const wordRect = wObj.el.getBoundingClientRect();
  const hostW = Math.max(120, hostRect.width / vpScale);
  const hostH = Math.max(120, hostRect.height / vpScale);
  const baseLeft = (wordRect.left - hostRect.left) / vpScale;
  const baseTop = (wordRect.top - hostRect.top) / vpScale;
  const wordW = Math.max(20, wordRect.width / vpScale);
  const wordH = Math.max(20, wordRect.height / vpScale);

  const { wordText, lineText } = getWordAndLineText(wObj, activeLine);
  const pack = (typeof LyricFx !== 'undefined' && typeof LyricFx.resolveWordSparkle === 'function')
    ? LyricFx.resolveWordSparkle(wordText, lineText)
    : null;

  const isPrPlume = Boolean(pack && pack.motion === 'pr_plume');
  const isFirework = Boolean(pack && pack.motion === 'firework');
  const isDriftDown = Boolean(pack && pack.motion === 'drift_down');
  const presets = isPrPlume ? PR_PLUME_PRESETS : (isFirework ? FIREWORK_PRESETS : SPARKLE_PRESETS);
  const packItems = (pack && Array.isArray(pack.items) && pack.items.length > 0) ? pack.items : null;

  const maxCount = (isPrPlume || isFirework)
    ? Math.min(presets.length, pack.count || presets.length)
    : (wObj.wDur >= 1.45 ? Math.min(presets.length, (pack && pack.count) || 3) : Math.min(presets.length, Math.max(2, ((pack && pack.count) || 3) - 1)));

  const jitter = (Math.random() - 0.5) * 6;
  const recycleMs = isPrPlume ? 1360 : (isFirework ? 1240 : 1080);

  // Keep right-shooting plumes comfortably inside the right edge on narrow phones
  const rightSafePad = isPrPlume ? 64 : 26;

  for (let i = 0; i < maxCount; i++) {
    const preset = presets[i % presets.length];
    const item = packItems ? packItems[i % packItems.length] : null;
    const shape = item ? item.shape : 'star4';
    let spEl = wordSparklePool.length > 0 ? wordSparklePool.pop() : null;
    if (!spEl) {
      spEl = document.createElement('span');
      spEl.setAttribute('aria-hidden', 'true');
    }
    if (isPrPlume) {
      if (shape === 'plume_smoke') spEl.className = 'lw-sparkle is-smoke';
      else if (shape === 'plume_streak') spEl.className = 'lw-sparkle is-plume';
      else spEl.className = 'lw-sparkle is-firework';
    } else {
      spEl.className = isFirework
        ? 'lw-sparkle is-firework'
        : (isDriftDown ? 'lw-sparkle is-drift-down' : 'lw-sparkle');
    }
    spEl.innerHTML = (item && item.svg) ? item.svg : SPARKLE_STAR_SVG;

    const rawLeft = baseLeft + wordW * preset.px;
    const rawTop = baseTop + wordH * preset.py;
    const leftPx = Math.max(12, Math.min(hostW - rightSafePad, rawLeft));
    const topPx = Math.max(18, Math.min(hostH - 24, rawTop));
    spEl.style.setProperty('--sl', `${leftPx.toFixed(1)}px`);
    spEl.style.setProperty('--st', `${topPx.toFixed(1)}px`);
    spEl.style.setProperty('--sx', `${(parseFloat(preset.sx) + jitter).toFixed(1)}px`);
    spEl.style.setProperty('--sy', preset.sy);
    spEl.style.setProperty('--sr', preset.sr);
    spEl.style.setProperty('--srot0', preset.rot0 || '0deg');
    spEl.style.setProperty('--sz', (item && item.size) ? `${item.size}px` : (preset.sz || '12px'));
    spEl.style.setProperty('--ss', preset.ss);
    spEl.style.setProperty('--sdur', preset.dur);
    spEl.style.setProperty('--sdel', preset.del);
    spEl.style.setProperty('--sc', (item && item.color) ? item.color : 'rgba(255, 255, 255, 0.96)');
    spEl.style.setProperty('--sglow', (item && item.glow) ? item.glow : 'rgba(255, 255, 255, 0.90)');

    fxHost.appendChild(spEl);
    const entry = { el: spEl, timer: null };
    activeWordSparkles.add(entry);
    entry.timer = setTimeout(() => recycleWordSparkle(entry), recycleMs);
  }
}

function triggerWordCompletionGlint(wObj, activeLine) {
  if (state.lyricFxEnabled === false) return;
  if (typeof isLowHwTier !== 'undefined' && isLowHwTier) return;
  if (!wObj || !wObj.el) return;
  if (!shouldEarnWordSparkle(wObj, activeLine)) return;
  if (wObj.glintTimer) {
    clearTimeout(wObj.glintTimer);
    wObj.glintTimer = null;
  }
  wObj.el.classList.add('glint-pop');
  wObj.glintTimer = setTimeout(() => {
    wObj.glintTimer = null;
    if (wObj.el) wObj.el.classList.remove('glint-pop');
  }, 720);
  spawnWordStardust(wObj, activeLine);
}

function clearWordWipeOverlay(wObj) {
  if (!wObj || !wObj.clipEl) return;
  const clipEl = wObj.clipEl;
  const fillEl = wObj.fillEl;
  clipEl.remove();
  wObj.clipEl = null;
  wObj.fillEl = null;
  wObj.lastShiftPx = -1;
  if (wordWipePool.length < MAX_WORD_WIPE_POOL) {
    wordWipePool.push({ clipEl, fillEl });
  }
}

// --------------------------------------------------------------------------
// AMLL PER-LINE SPRING PHYSICS DRIVER (staggered 50ms wave, velocity-continuous)
// --------------------------------------------------------------------------
let amllSpringRafId = null;
let amllSpringLastTs = 0;

function settleAmllLineSprings() {
  if (amllSpringRafId !== null) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(amllSpringRafId);
    amllSpringRafId = null;
  }
  amllSpringLastTs = 0;
  if (lyricsScrollTrack) {
    lyricsScrollTrack.classList.remove('amll-spring-active');
  }
  const cache = state.lyricDOMCache;
  if (Array.isArray(cache)) {
    for (let i = 0; i < cache.length; i++) {
      const item = cache[i];
      if (item && item.posYSpring) {
        item.posYSpring.setPosition(0);
      }
      if (item && item.scaleSpring) {
        item.scaleSpring.setPosition(item.scaleSpring.targetPosition);
      }
      if (item && item.el) {
        item.el.style.removeProperty('--spring-y');
        item.el.style.removeProperty('--line-scale');
      }
    }
  }
}

function stepAmllLineSprings(nowTs) {
  amllSpringRafId = null;
  if (state.lyricsManualScrolling || !state.isNowPlayingOpen) {
    settleAmllLineSprings();
    return;
  }
  const dt = amllSpringLastTs > 0 ? Math.min(100, Math.max(1, nowTs - amllSpringLastTs)) : 16.67;
  amllSpringLastTs = nowTs;
  const cache = state.lyricDOMCache;
  if (!Array.isArray(cache) || cache.length === 0) {
    settleAmllLineSprings();
    return;
  }
  let anyActive = false;
  for (let i = 0; i < cache.length; i++) {
    const item = cache[i];
    if (!item) continue;

    if (item.posYSpring) {
      if (item.posYSpring.arrived()) {
        if (item.el && item.el.style.getPropertyValue('--spring-y')) {
          item.el.style.removeProperty('--spring-y');
        }
      } else {
        const y = item.posYSpring.update(dt);
        if (item.posYSpring.arrived()) {
          if (item.el) item.el.style.removeProperty('--spring-y');
        } else {
          anyActive = true;
          if (item.el) item.el.style.setProperty('--spring-y', `${y.toFixed(2)}px`);
        }
      }
    }

    if (item.scaleSpring) {
      if (item.scaleSpring.arrived()) {
        if (item.el && item.el.style.getPropertyValue('--line-scale')) {
          item.el.style.removeProperty('--line-scale');
        }
      } else {
        const sc = item.scaleSpring.update(dt);
        if (item.scaleSpring.arrived()) {
          if (item.el) item.el.style.removeProperty('--line-scale');
        } else {
          anyActive = true;
          if (item.el) item.el.style.setProperty('--line-scale', sc.toFixed(4));
        }
      }
    }
  }
  if (anyActive) {
    amllSpringRafId = requestAnimationFrame(stepAmllLineSprings);
  } else {
    amllSpringLastTs = 0;
    if (lyricsScrollTrack) lyricsScrollTrack.classList.remove('amll-spring-active');
  }
}

function getTargetLineScale(idx, newActiveIdx, isAct, isMobile) {
  if (isAct) return 1.0;
  if (isMobile) {
    if (newActiveIdx < 0) {
      if (idx === 0) return 0.97;
      if (idx === 1) return 0.96;
      if (idx === 2) return 0.95;
      if (idx === 3) return 0.94;
      return 0.93;
    }
    const diff = idx - newActiveIdx;
    if (diff < 0) return 0.96;
    if (diff === 1) return 0.97;
    if (diff === 2) return 0.96;
    if (diff === 3) return 0.95;
    if (diff === 4) return 0.94;
    return 0.93;
  }
  return (newActiveIdx >= 0 && idx < newActiveIdx) ? 0.945 : 0.95;
}

function triggerAmllScaleSprings(highlightedSet, newActiveIdx, startIdx, endIdx, isSeek) {
  const lowHw = typeof isLowHwTier !== 'undefined' && isLowHwTier;
  if (lowHw || typeof AMLLEngine === 'undefined' || !lyricsScrollTrack) return;
  const cache = state.lyricDOMCache || [];
  const isMobile = Boolean(typeof document !== 'undefined' && document.body && document.body.classList.contains('layout-mobile'));
  let startedAny = false;

  for (let idx = startIdx; idx <= endIdx; idx++) {
    const item = cache[idx];
    if (!item || !item.scaleSpring) continue;
    const isAct = highlightedSet ? highlightedSet.has(idx) : (idx === newActiveIdx);
    const targetScale = getTargetLineScale(idx, newActiveIdx, isAct, isMobile);

    if (isSeek) {
      item.scaleSpring.setPosition(targetScale);
      if (item.el) item.el.style.removeProperty('--line-scale');
      continue;
    }

    if (Math.abs(item.scaleSpring.targetPosition - targetScale) > 0.0005 || Math.abs(item.scaleSpring.currentPosition - targetScale) > 0.001) {
      if (typeof AMLLEngine.getScaleSpringParams === 'function') {
        item.scaleSpring.updateParams(AMLLEngine.getScaleSpringParams(isAct), 0);
      }
      item.scaleSpring.setTargetPosition(targetScale, 0);
      if (item.el) {
        item.el.style.setProperty('--line-scale', item.scaleSpring.currentPosition.toFixed(4));
      }
      startedAny = true;
    }
  }

  if (startedAny) {
    lyricsScrollTrack.classList.add('amll-spring-active');
    if (amllSpringRafId === null) {
      amllSpringLastTs = performance.now();
      amllSpringRafId = requestAnimationFrame(stepAmllLineSprings);
    }
  }
}

function triggerAmllLineSprings(newActiveIdx, prevActiveIdx, targetOffset, isSeek) {
  const lowHw = typeof isLowHwTier !== 'undefined' && isLowHwTier;
  if (lowHw || typeof AMLLEngine === 'undefined' || !lyricsScrollTrack) {
    applyLyricsScrollOffset(targetOffset);
    return;
  }
  const prevOffset = Number.isFinite(state.lyricsScrollOffset) ? state.lyricsScrollOffset : 0;
  const deltaY = targetOffset - prevOffset;

  if (Math.abs(deltaY) < 0.5 || prevActiveIdx < 0) {
    // Only reset posYSpring; preserve any live scaleSpring transitions so lines never snap/jump!
    const cacheNow = state.lyricDOMCache;
    if (Array.isArray(cacheNow)) {
      for (let i = 0; i < cacheNow.length; i++) {
        const it = cacheNow[i];
        if (it && it.posYSpring) it.posYSpring.setPosition(0);
        if (it && it.el) it.el.style.removeProperty('--spring-y');
      }
    }
    applyLyricsScrollOffset(targetOffset);
    return;
  }

  const cache = state.lyricDOMCache || [];
  const curLine = cache[newActiveIdx];
  const prevLine = cache[prevActiveIdx];
  const intervalMs = (curLine && prevLine && !isSeek)
    ? Math.max(100, (curLine.start - prevLine.start) * 1000)
    : null;
  const springParams = AMLLEngine.getPosYSpringPolicy(Boolean(isSeek), false, intervalMs);

  // Snap outer track immediately (zero CSS transition) while each visible line springs smoothly to 0
  lyricsScrollTrack.classList.add('amll-spring-active');
  applyLyricsScrollOffset(targetOffset);

  const winStart = Math.max(0, Math.min(prevActiveIdx, newActiveIdx) - 4);
  const winEnd = Math.min(cache.length - 1, Math.max(prevActiveIdx, newActiveIdx) + 8);
  const baseDelayMs = isSeek ? 0 : 50; // Exact AMLL 50ms stagger

  for (let i = 0; i < cache.length; i++) {
    const item = cache[i];
    if (!item || !item.posYSpring) continue;
    if (i < winStart || i > winEnd) {
      item.posYSpring.setPosition(0);
      if (item.el) item.el.style.removeProperty('--spring-y');
      continue;
    }
    const rel = i - newActiveIdx;
    const delayMs = isSeek ? 0 : Math.max(0, (rel + 1) * baseDelayMs);
    item.posYSpring.updateParams(springParams, 0);
    item.posYSpring.shiftPosition(deltaY);
    item.posYSpring.setTargetPosition(0, delayMs);
    if (item.el) {
      item.el.style.setProperty('--spring-y', `${item.posYSpring.currentPosition.toFixed(2)}px`);
    }
  }

  amllSpringLastTs = performance.now();
  if (amllSpringRafId === null) {
    amllSpringRafId = requestAnimationFrame(stepAmllLineSprings);
  }
}

function clearAmllWordEffects(wObj) {
  if (!wObj) return;
  if (Array.isArray(wObj.amllAnims)) {
    for (let k = 0; k < wObj.amllAnims.length; k++) {
      try { wObj.amllAnims[k].cancel(); } catch (_) { }
    }
    wObj.amllAnims = null;
  }
  if (wObj.maskConfigured && wObj.el) {
    wObj.el.style.maskImage = '';
    wObj.el.style.webkitMaskImage = '';
    wObj.el.style.maskSize = '';
    wObj.el.style.webkitMaskSize = '';
    wObj.el.style.maskRepeat = '';
    wObj.el.style.webkitMaskRepeat = '';
    wObj.el.style.maskPosition = '';
    wObj.el.style.webkitMaskPosition = '';
    wObj.maskConfigured = false;
    wObj.lastMaskPos = null;
  }
}

function syncAmllWordAnims(wObj, lyricTime, isBg) {
  if (!wObj || !wObj.el || typeof AMLLEngine === 'undefined') return;
  if (!wObj.amllAnims) {
    wObj.amllAnims = AMLLEngine.createWordAnimations(
      wObj.el,
      wObj.charEls,
      wObj.wDur * 1000,
      isBg,
      wObj.isLast,
      wObj.isSustained
    );
  }
  const elapsedMs = Math.max(0, (lyricTime - wObj.wStart) * 1000);
  for (let k = 0; k < wObj.amllAnims.length; k++) {
    try {
      wObj.amllAnims[k].currentTime = elapsedMs;
    } catch (_) { }
  }
}

function resetWordListState(words, preserveGlint = false) {
  if (!words) return;
  for (let w = 0; w < words.length; w++) {
    const wObj = words[w];
    const keepGlint = preserveGlint && Boolean(wObj.glintTimer);
    if (!keepGlint && wObj.glintTimer) {
      clearTimeout(wObj.glintTimer);
      wObj.glintTimer = null;
    }
    wObj.sparkleEvaluated = false;
    clearAmllWordEffects(wObj);
    if (wObj.state !== 'pending' || wObj.clipEl) {
      clearWordWipeOverlay(wObj);
      wObj.state = 'pending';
      const sylCls = wObj.isSyl ? ' lyric-syl' : '';
      wObj.el.className = keepGlint ? `lyric-word${sylCls} pending glint-pop` : `lyric-word${sylCls} pending`;
    }
  }
}

function prepareAmllLineMasks(words) {
  if (!words || words.length === 0 || typeof AMLLEngine === 'undefined') return;
  let needsMeasure = false;
  for (let i = 0; i < words.length; i++) {
    if (!words[i].maskConfigured) {
      needsMeasure = true;
      break;
    }
  }
  if (!needsMeasure) return;

  // Batched DOM read pass first (zero layout thrashing across syllables)
  for (let i = 0; i < words.length; i++) {
    const wObj = words[i];
    if (!wObj.widthPx || !wObj.heightPx) {
      wObj.widthPx = wObj.el.offsetWidth || 40;
      wObj.heightPx = wObj.el.offsetHeight || 34;
    }
  }

  // Batched DOM write pass: configure mask once for the whole active line
  for (let i = 0; i < words.length; i++) {
    const wObj = words[i];
    if (wObj.maskConfigured || !wObj.el) continue;
    const fadeW = Math.max(18, wObj.heightPx * 0.55);
    const m = AMLLEngine.generateFadeMask(fadeW, wObj.widthPx);
    wObj.maskMinOffset = m.minOffsetPx;
    wObj.maskFadeW = fadeW;
    wObj.el.style.webkitMaskImage = m.maskImage;
    wObj.el.style.maskImage = m.maskImage;
    wObj.el.style.webkitMaskSize = m.maskSize;
    wObj.el.style.maskSize = m.maskSize;
    wObj.el.style.webkitMaskRepeat = 'no-repeat';
    wObj.el.style.maskRepeat = 'no-repeat';
    const initPos = `${m.minOffsetPx.toFixed(2)}px 0px`;
    wObj.el.style.webkitMaskPosition = initPos;
    wObj.el.style.maskPosition = initPos;
    wObj.lastMaskPos = m.minOffsetPx;
    wObj.maskConfigured = true;
    const sylCls = wObj.isSyl ? ' lyric-syl' : '';
    wObj.el.className = `lyric-word${sylCls} pending amll-active`;
  }
}

function updateWordListWipe(words, lyricTime, lineItem, forceScroll, isBg = false) {
  if (!words || words.length === 0) return;
  const lowHw = typeof isLowHwTier !== 'undefined' && isLowHwTier;
  const useAmll = !lowHw && typeof AMLLEngine !== 'undefined';

  if (useAmll) {
    prepareAmllLineMasks(words);
  }

  for (let i = 0; i < words.length; i++) {
    const wObj = words[i];
    const sylCls = wObj.isSyl ? ' lyric-syl' : '';

    if (lyricTime >= wObj.wEnd) {
      if (wObj.state !== 'sung') {
        const wasSinging = wObj.state === 'singing';
        clearWordWipeOverlay(wObj);
        // AMLL faithful: keep mask-image intact and park mask-position at 0px 0px (zero GPU layer teardown flash!)
        if (useAmll && wObj.maskConfigured && wObj.el && wObj.lastMaskPos !== 0) {
          wObj.lastMaskPos = 0;
          wObj.el.style.webkitMaskPosition = '0px 0px';
          wObj.el.style.maskPosition = '0px 0px';
        }
        wObj.state = 'sung';
        const keepGlint = Boolean(wObj.glintTimer);
        let cls = `lyric-word${sylCls} sung${useAmll ? ' amll-active' : ''}${wObj.isLast ? ' last-word-hold' : ''}`;
        if (keepGlint) cls += ' glint-pop';
        wObj.el.className = cls;
        if (!isBg && wasSinging && !forceScroll && !wObj.sparkleEvaluated && wObj.isWordEnd) {
          wObj.sparkleEvaluated = true;
          triggerWordCompletionGlint(wObj, lineItem);
        }
      }
      // Keep AMLL float (-0.05em) & per-char emphasize settling smoothly even after wEnd!
      if (useAmll) {
        syncAmllWordAnims(wObj, lyricTime, isBg);
      }
    } else if (lyricTime >= wObj.wStart) {
      if (lowHw) {
        if (wObj.clipEl) clearWordWipeOverlay(wObj);
        if (wObj.state !== 'singing') {
          wObj.state = 'singing';
          if (wObj.isSustained) {
            wObj.el.className = `lyric-word${sylCls} singing held sustained`;
          } else if (wObj.isHeld) {
            wObj.el.className = `lyric-word${sylCls} singing held`;
          } else if (wObj.isPunchy) {
            wObj.el.className = `lyric-word${sylCls} singing punchy`;
          } else {
            wObj.el.className = `lyric-word${sylCls} singing`;
          }
        }
        continue;
      }

      const rawProg = Math.min(1, Math.max(0, (lyricTime - wObj.wStart) / wObj.wDur));

      if (useAmll) {
        if (wObj.state !== 'singing') {
          wObj.state = 'singing';
          const empCls = wObj.isSustained ? ' held sustained' : (wObj.isHeld ? ' held' : (wObj.isPunchy ? ' punchy' : ''));
          wObj.el.className = `lyric-word${sylCls} singing amll-active${empCls}`;
        }

        // Sweep AMLL gradient mask strictly from wStart -> wEnd (minOffsetPx -> 0px)
        const posPx = Math.min(0, wObj.maskMinOffset * (1 - rawProg));
        if (wObj.lastMaskPos === null || Math.abs(posPx - wObj.lastMaskPos) >= 0.15) {
          wObj.lastMaskPos = posPx;
          const posVal = `${posPx.toFixed(2)}px 0px`;
          wObj.el.style.webkitMaskPosition = posVal;
          wObj.el.style.maskPosition = posVal;
        }

        syncAmllWordAnims(wObj, lyricTime, isBg);
      } else {
        const attackThreshold = wObj.isPunchy ? 0.78 : 0.90;
        const normProg = rawProg < attackThreshold ? (rawProg / attackThreshold) : 1.0;
        const wipeProg = 1 - Math.pow(1 - normProg, 1.25);
        if (!wObj.widthPx) wObj.widthPx = wObj.el.offsetWidth || 60;
        const totalW = wObj.widthPx + LYRIC_WIPE_FEATHER_PX;
        const shiftPx = Math.max(0, (1 - wipeProg) * totalW);
        if (wObj.state !== 'singing') {
          wObj.state = 'singing';
          wObj.el.className = `lyric-word${sylCls} singing`;
          ensureWordWipeOverlay(wObj, shiftPx);
          wObj.lastShiftPx = shiftPx;
        } else if (Math.abs(shiftPx - wObj.lastShiftPx) >= 0.08) {
          wObj.lastShiftPx = shiftPx;
          const s = shiftPx <= 0.01 ? '0' : shiftPx.toFixed(2);
          wObj.clipEl.style.transform = `translate3d(${s === '0' ? '0px' : `-${s}px`}, 0, 0)`;
          wObj.fillEl.style.transform = `translate3d(${s}px, 0, 0)`;
        }
      }

      // Mid-note Stardust Trigger: launch custom sparkles at vocal climax (~44%-56%) while line is still active!
      if (!isBg && !forceScroll && !wObj.sparkleEvaluated && wObj.isWordEnd && (wObj.isSustained || wObj.wDur >= 1.05)) {
        const lineBreathGap = lineItem ? Math.max(0, (lineItem.lineEnd || lineItem.end) - lineItem.end) : 0;
        const triggerProg = (wObj.isLast && lineBreathGap < 0.30) ? 0.44 : 0.56;
        if (rawProg >= triggerProg) {
          wObj.sparkleEvaluated = true;
          triggerWordCompletionGlint(wObj, lineItem);
        }
      }
    } else {
      if (useAmll && wObj.maskConfigured) {
        // Keep prepared mask intact at minOffsetPx (dim); only cancel WAAPI if user sought backwards
        if (wObj.amllAnims) {
          for (let k = 0; k < wObj.amllAnims.length; k++) {
            try { wObj.amllAnims[k].cancel(); } catch (_) { }
          }
          wObj.amllAnims = null;
        }
        if (wObj.lastMaskPos !== wObj.maskMinOffset) {
          wObj.lastMaskPos = wObj.maskMinOffset;
          const resetPos = `${wObj.maskMinOffset.toFixed(2)}px 0px`;
          wObj.el.style.webkitMaskPosition = resetPos;
          wObj.el.style.maskPosition = resetPos;
        }
        if (wObj.state !== 'pending' || wObj.sparkleEvaluated) {
          if (wObj.glintTimer) {
            clearTimeout(wObj.glintTimer);
            wObj.glintTimer = null;
          }
          wObj.sparkleEvaluated = false;
          wObj.state = 'pending';
          wObj.el.className = `lyric-word${sylCls} pending amll-active`;
        }
      } else if (wObj.state !== 'pending' || wObj.clipEl || wObj.maskConfigured || wObj.amllAnims || wObj.sparkleEvaluated) {
        if (wObj.glintTimer) {
          clearTimeout(wObj.glintTimer);
          wObj.glintTimer = null;
        }
        wObj.sparkleEvaluated = false;
        clearAmllWordEffects(wObj);
        clearWordWipeOverlay(wObj);
        wObj.state = 'pending';
        wObj.el.className = `lyric-word${sylCls} pending`;
      }
    }
  }
}

function ensureWordWipeOverlay(wObj, initialShiftPx) {
  if (!wObj || wObj.clipEl) return;
  let clipEl;
  let fillEl;
  if (wordWipePool.length > 0) {
    const pooled = wordWipePool.pop();
    clipEl = pooled.clipEl;
    fillEl = pooled.fillEl;
  } else {
    clipEl = document.createElement('span');
    clipEl.className = 'lw-clip';
    clipEl.setAttribute('aria-hidden', 'true');
    fillEl = document.createElement('span');
    fillEl.className = 'lw-fill';
    clipEl.appendChild(fillEl);
  }
  if (wObj.isSustained && wObj.charHtml && !(typeof isLowHwTier !== 'undefined' && isLowHwTier)) {
    fillEl.innerHTML = wObj.charHtml;
  } else {
    fillEl.textContent = wObj.text;
  }
  const s = initialShiftPx <= 0.01 ? '0' : initialShiftPx.toFixed(2);
  clipEl.style.transform = `translate3d(${s === '0' ? '0px' : `-${s}px`}, 0, 0)`;
  fillEl.style.transform = `translate3d(${s}px, 0, 0)`;
  wObj.el.appendChild(clipEl);
  wObj.clipEl = clipEl;
  wObj.fillEl = fillEl;
}

function updateScrubberAndLyricsUI(forceScroll = false) {
  if (!forceScroll && !state.isNowPlayingOpen) return;
  // Si hay una transición de portada o scrub activo, ceder el control de UI sin peleas con el reloj
  if (!forceScroll && coverCrossfadeTimer) return;
  if (!forceScroll && state.isScrubbing) return;

  const ratio = Math.min(1, Math.max(0, state.currentTimeSec / Math.max(1, state.durationSec)));
  if (forceScroll || Math.abs(ratio - state.lastScrubberRatio) >= 0.0035) {
    state.lastScrubberRatio = ratio;
    npScrubberFill.style.transform = `scaleX(${ratio.toFixed(3)})`;
  }

  // Only update time text DOM once per integer second (never 60x/sec)
  const curIntSec = Math.floor(state.currentTimeSec);
  if (forceScroll || curIntSec !== state.lastRenderedSec) {
    state.lastRenderedSec = curIntSec;
    npTimeElapsed.textContent = formatTime(curIntSec);
    const remaining = Math.max(0, state.durationSec - curIntSec);
    npTimeRemaining.textContent = `-${formatTime(remaining)}`;

    if (
      (state.hasCustomReorderedQueue || (state.isLocalContextQueue && state.singleTrackPlayback) || state.hasPollutedCloudQueue || state.isAutoplayQueue) &&
      state.isPlaying &&
      !state.isBuffering &&
      state.durationSec >= 15 &&
      (state.durationSec - state.currentTimeSec) <= 1.2 &&
      Array.isArray(state.liveQueueTracks) &&
      state.liveQueueTracks.length > 0 &&
      typeof skipNextTrack === 'function'
    ) {
      skipNextTrack();
    }

    // Proactive 50% pre-calculation for uninterrupted Radio transitions
    if (
      state.isPlaying &&
      state.isAutoplayQueue &&
      !state.autoplayLoading &&
      state.durationSec >= 30 &&
      ratio >= 0.5 &&
      (state.liveQueueTracks || []).length < 5 &&
      typeof replenishAutoplayQueue === 'function'
    ) {
      replenishAutoplayQueue();
    }
  }

  const cache = state.lyricDOMCache;
  if (!cache || cache.length === 0) return;

  const lyricTime = state.currentTimeSec + LYRIC_SYNC_LEAD_SEC;

  // Update AMLL Interlude Dots (• • •): 500ms enter hold, sinusoidal container breathe, progressive fill, 2-phase exit
  const interludes = state.interludeDOMCache;
  if (interludes && interludes.length > 0) {
    const lowHwInter = typeof isLowHwTier !== 'undefined' && isLowHwTier;
    const useAmllInter = !lowHwInter && typeof AMLLEngine !== 'undefined' && typeof AMLLEngine.computeInterludeState === 'function';
    const lyricTimeMs = lyricTime * 1000;

    for (let k = 0; k < interludes.length; k++) {
      const inter = interludes[k];
      const isNowActive = lyricTime >= inter.iStart && lyricTime < inter.iEnd;
      if (isNowActive !== inter.active) {
        inter.active = isNowActive;
        inter.el.classList.toggle('active', isNowActive);
        inter.el.classList.toggle('amll-interlude-js', isNowActive && useAmllInter);
        if (!isNowActive) {
          inter.el.classList.remove('ready-pulse');
          inter.lastReadyPulse = false;
          inter.el.style.opacity = '';
          inter.el.style.transform = '';
          for (let d = 0; d < 3; d++) {
            inter.dotStates[d] = false;
            inter.dots[d].classList.remove('lit');
            inter.dots[d].style.opacity = '';
            inter.dots[d].style.transform = '';
            inter.dots[d].style.boxShadow = '';
          }
        }
      }
      if (isNowActive) {
        if (useAmllInter) {
          const st = AMLLEngine.computeInterludeState(
            lyricTimeMs,
            inter.iStart * 1000,
            inter.iEnd * 1000,
            Boolean(state.isPlaying)
          );
          inter.el.style.opacity = st.containerOpacity.toFixed(3);
          inter.el.style.transform = `translate3d(0, ${st.containerY.toFixed(2)}px, 0) scale(${st.containerScale.toFixed(4)})`;
          for (let d = 0; d < 3; d++) {
            const dotEl = inter.dots[d];
            dotEl.style.opacity = st.dotOpacities[d].toFixed(3);
            dotEl.style.transform = `scale(${st.dotScales[d].toFixed(4)})`;
            const glowAlpha = (st.dotGlows[d] * 0.58).toFixed(3);
            dotEl.style.boxShadow = st.dotGlows[d] > 0.08 ? `0 0 12px rgba(255, 255, 255, ${glowAlpha})` : 'none';
            const isLit = st.dotGlows[d] >= 0.85;
            if (isLit !== inter.dotStates[d]) {
              inter.dotStates[d] = isLit;
              dotEl.classList.toggle('lit', isLit);
            }
          }
          if (st.readyPulse !== inter.lastReadyPulse) {
            inter.lastReadyPulse = st.readyPulse;
            inter.el.classList.toggle('ready-pulse', st.readyPulse);
          }
        } else {
          const iProg = (lyricTime - inter.iStart) / inter.iDur;
          const remaining = Math.max(0, inter.iEnd - lyricTime);
          const thresholds = [0.06, 0.36, 0.66];
          for (let d = 0; d < 3; d++) {
            const shouldLight = iProg >= thresholds[d];
            if (shouldLight !== inter.dotStates[d]) {
              inter.dotStates[d] = shouldLight;
              inter.dots[d].classList.toggle('lit', shouldLight);
            }
          }
          inter.el.classList.toggle('ready-pulse', Boolean(inter.dotStates[2]) && remaining <= 2.7);
        }
      }
    }
  }

  const cacheLen = cache.length;
  const prevActiveIdx = state.activeLineIndex;
  const playingIndices = [];
  let lastStartedIdx = -1;

  if (cacheLen > 0 && lyricTime >= cache[0].start) {
    // Fast bounded scan during natural playback; full scan on seek/first frame
    const canUseWindow = !forceScroll && prevActiveIdx >= 0 && prevActiveIdx < cacheLen &&
      lyricTime >= (cache[Math.max(0, prevActiveIdx - 1)].start - 0.5) &&
      lyricTime <= ((cache[Math.min(cacheLen - 1, prevActiveIdx + 4)].lineEnd || cache[Math.min(cacheLen - 1, prevActiveIdx + 4)].end) + 2);
    const scanStart = canUseWindow ? Math.max(0, prevActiveIdx - 2) : 0;
    const scanEnd = canUseWindow ? Math.min(cacheLen - 1, prevActiveIdx + 5) : (cacheLen - 1);

    for (let i = scanStart; i <= scanEnd; i++) {
      const c = cache[i];
      if (lyricTime >= c.start) {
        lastStartedIdx = i;
        // Line is actively singing while within [start, end)
        if (lyricTime < c.end) {
          playingIndices.push(i);
        }
      } else if (i > scanStart) {
        // Lines are sorted by start time; once start > lyricTime we can stop
        break;
      }
    }
    // Fallback full scan if bounded window missed (e.g. long fast-forward or unsorted overlap)
    if (canUseWindow && playingIndices.length === 0 && lastStartedIdx < 0) {
      for (let i = 0; i < cacheLen; i++) {
        const c = cache[i];
        if (lyricTime >= c.start) {
          lastStartedIdx = i;
          if (lyricTime < c.end) playingIndices.push(i);
        }
      }
    }
  }

  // AMLL faithful timeline rules:
  // - All lines currently within [start, end) are simultaneously active/highlighted & animating word wipes.
  // - scrollToIndex (newActiveIdx) anchors to the EARLIEST still-singing line so fast/long lines never
  //   blur or scroll away before finishing their final syllables!
  // - Between lines (no line in [start, end)), keep lastStartedIdx highlighted until the next line starts.
  const highlightedSet = new Set(playingIndices);
  let newActiveIdx = -1;
  let latestActiveIdx = -1;
  if (playingIndices.length > 0) {
    newActiveIdx = playingIndices[0];
    latestActiveIdx = playingIndices[playingIndices.length - 1];
  } else if (lastStartedIdx >= 0) {
    newActiveIdx = lastStartedIdx;
    latestActiveIdx = lastStartedIdx;
    highlightedSet.add(lastStartedIdx);
  }

  const nextHighlightedSig = playingIndices.length > 0
    ? playingIndices.join(',')
    : (newActiveIdx >= 0 ? String(newActiveIdx) : '');
  const prevHighlightedSig = state._lastHighlightedLinesSig || '';
  const lineChanged = forceScroll || newActiveIdx !== prevActiveIdx;
  const highlightChanged = lineChanged || nextHighlightedSig !== prevHighlightedSig;

  if (highlightChanged) {
    state._lastHighlightedLinesSig = nextHighlightedSig;
    const isNaturalAdvance = !forceScroll && prevActiveIdx >= 0 && newActiveIdx === prevActiveIdx + 1;
    if (lineChanged && prevActiveIdx >= 0 && cache[prevActiveIdx]) {
      const prevLine = cache[prevActiveIdx];
      if (isNaturalAdvance) {
        // AMLL faithful: keep prevLine floated & masked while gliding out as .distance-prev;
        // clean up the line 2 steps behind (now off-screen .distance-prev-far) instead!
        const farPrev = cache[prevActiveIdx - 1];
        if (farPrev && !highlightedSet.has(prevActiveIdx - 1)) {
          resetWordListState(farPrev.words, false);
        }
      } else {
        if (!highlightedSet.has(prevActiveIdx)) {
          resetWordListState(prevLine.words, false);
        }
        const farPrev = cache[prevActiveIdx - 1];
        if (farPrev && !highlightedSet.has(prevActiveIdx - 1)) {
          resetWordListState(farPrev.words, false);
        }
      }
      // If prevLine has NO overlapping background vocal still singing, fold & reset it immediately
      const hasOverlappingBg = isNaturalAdvance && prevLine.bgWrapEl && prevLine.bgWords.length > 0 && lyricTime <= (prevLine.bgEnd + 0.55);
      if (!hasOverlappingBg && prevLine.bgWrapEl && !highlightedSet.has(prevActiveIdx)) {
        prevLine.bgOpen = false;
        prevLine.bgWrapEl.classList.remove('is-open');
        resetWordListState(prevLine.bgWords, false);
        activeBgLineIndices.delete(prevActiveIdx);
      }
    }

    if (forceScroll && activeBgLineIndices.size > 0) {
      Array.from(activeBgLineIndices).forEach(bIdx => {
        if (!highlightedSet.has(bIdx) && cache[bIdx] && cache[bIdx].bgWrapEl) {
          cache[bIdx].bgOpen = false;
          cache[bIdx].bgWrapEl.classList.remove('is-open');
          resetWordListState(cache[bIdx].bgWords, false);
          activeBgLineIndices.delete(bIdx);
        }
      });
    }

    const useWindowedUpdate = !forceScroll && prevActiveIdx >= 0 && newActiveIdx >= 0 && Math.abs(newActiveIdx - prevActiveIdx) <= 4;
    const startIdx = useWindowedUpdate ? Math.max(0, Math.min(prevActiveIdx, newActiveIdx) - 4) : 0;
    const endIdx = useWindowedUpdate ? Math.min(cacheLen - 1, Math.max(prevActiveIdx, latestActiveIdx) + 8) : (cacheLen - 1);
    const hasAmllSprings = typeof AMLLEngine !== 'undefined' && !(typeof isLowHwTier !== 'undefined' && isLowHwTier);
    const shouldCascade = !hasAmllSprings && !(typeof isLowHwTier !== 'undefined' && isLowHwTier) && !forceScroll && !state.lyricsManualScrolling && lineChanged && prevActiveIdx >= 0 && newActiveIdx === prevActiveIdx + 1;

    for (let idx = startIdx; idx <= endIdx; idx++) {
      const item = cache[idx];
      const nextCls = getLyricLineClass(idx, newActiveIdx, item.isOppositeVoice, highlightedSet, latestActiveIdx);
      if (item.lastClass !== nextCls) {
        item.lastClass = nextCls;
        item.el.className = nextCls;
      }
      if (shouldCascade && idx >= newActiveIdx - 1 && idx <= newActiveIdx + 4) {
        const rel = idx - newActiveIdx;
        if (item.cascadeTimer) {
          clearTimeout(item.cascadeTimer);
          item.cascadeTimer = null;
        }
        item.el.style.setProperty('--cascade-delay', `${(rel + 1) * 38}ms`);
        item.el.style.setProperty('--cascade-y', `${rel <= 0 ? 10 : Math.min(20, 12 + rel * 2.5)}px`);
        item.el.classList.add('lyric-cascade');
        item.cascadeTimer = setTimeout(() => {
          item.cascadeTimer = null;
          if (item.el) item.el.classList.remove('lyric-cascade');
        }, 860);
      }
    }
    if (hasAmllSprings && !state.lyricsManualScrolling) {
      triggerAmllScaleSprings(highlightedSet, newActiveIdx, startIdx, endIdx, Boolean(forceScroll));
    }
  }

  const isWordByWord = (state.wordByWordLyrics !== false);
  const activeLine = (newActiveIdx >= 0) ? cache[newActiveIdx] : null;
  // Animate word/syllable wipes on EVERY simultaneously active/highlighted line (never freezes overlapping lines!)
  highlightedSet.forEach((hIdx) => {
    const hLine = cache[hIdx];
    if (!hLine) return;
    if (!isWordByWord) {
      const words = hLine.words;
      for (let i = 0; i < words.length; i++) {
        clearAmllWordEffects(words[i]);
        if (words[i].clipEl) {
          clearWordWipeOverlay(words[i]);
        }
      }
    } else {
      updateWordListWipe(hLine.words, lyricTime, hLine, forceScroll, false);
    }
    if (hLine.bgWrapEl && hLine.bgWords.length > 0) {
      activeBgLineIndices.add(hIdx);
    }
  });

  // Dynamic Apple Music Background Vocals:
  // Opens immediately when parent line becomes active (so fast ad-libs like "(¡Bad!)" are readable in advance),
  // and stays open on prevLine if overlapping chorus is still finishing!
  if (activeBgLineIndices.size > 0) {
    Array.from(activeBgLineIndices).forEach(bIdx => {
      const bItem = cache[bIdx];
      if (!bItem || !bItem.bgWrapEl || bItem.bgWords.length === 0) {
        activeBgLineIndices.delete(bIdx);
        return;
      }
      const isActiveLineBg = highlightedSet.has(bIdx);
      const isOverlappingPrevBg = (bIdx === newActiveIdx - 1) && (lyricTime <= (bItem.bgEnd + 0.55));
      const shouldOpen = isActiveLineBg || isOverlappingPrevBg;

      if (shouldOpen !== bItem.bgOpen) {
        bItem.bgOpen = shouldOpen;
        bItem.bgWrapEl.classList.toggle('is-open', shouldOpen);
        if (!shouldOpen) {
          resetWordListState(bItem.bgWords, false);
          if (!isActiveLineBg) activeBgLineIndices.delete(bIdx);
        }
      }

      if (shouldOpen) {
        if (isWordByWord) {
          updateWordListWipe(bItem.bgWords, lyricTime, bItem, forceScroll, true);
        } else {
          for (let j = 0; j < bItem.bgWords.length; j++) {
            clearAmllWordEffects(bItem.bgWords[j]);
            if (bItem.bgWords[j].clipEl) clearWordWipeOverlay(bItem.bgWords[j]);
          }
        }
      }
    });
  }

  // End-of-song Apple Music songwriter credits reveal when final lyric finishes
  if (state.lyricCreditsEl && cacheLen > 0) {
    const lastLine = cache[cacheLen - 1];
    const lastEnd = Math.max(lastLine.end || 0, lastLine.bgEnd || 0);
    const isCreditsActive = lyricTime >= (lastEnd + 0.15);
    if (isCreditsActive !== Boolean(state.lyricCreditsActive)) {
      state.lyricCreditsActive = isCreditsActive;
      state.lyricCreditsEl.classList.toggle('is-active', isCreditsActive);
    }
  }

  if (lineChanged) {
    state.activeLineIndex = newActiveIdx;
    if (!state.lyricsManualScrolling) {
      if (activeLine) {
        const targetOffset = typeof activeLine.targetOffset === 'number'
          ? activeLine.targetOffset
          : Math.max(0, activeLine.el.offsetTop - LYRICS_ANCHOR_OFFSET);
        triggerAmllLineSprings(newActiveIdx, prevActiveIdx, targetOffset, Boolean(forceScroll));
      } else {
        settleAmllLineSprings();
        applyLyricsScrollOffset(0);
      }
    }
  }
}

let bufferingSafetyTimer = null;
const VALID_PLAYBACK_STATES = new Set(['idle', 'connecting', 'loading', 'buffering', 'playing', 'paused', 'offline', 'error']);

function setPlaybackUIState(nextState, reason = '') {
  const normalized = VALID_PLAYBACK_STATES.has(nextState) ? nextState : 'idle';
  const prev = state.playbackState || 'idle';
  const isBusy = (normalized === 'connecting' || normalized === 'loading' || normalized === 'buffering');

  if (bufferingSafetyTimer) {
    clearTimeout(bufferingSafetyTimer);
    bufferingSafetyTimer = null;
  }

  state.playbackState = normalized;
  state.playbackStateReason = String(reason || '');
  state.isBuffering = isBusy;
  state.bufferingStartedAt = isBusy ? (state.bufferingStartedAt || Date.now()) : 0;

  if (prev !== normalized && typeof logAppEvent === 'function') {
    logAppEvent('STATE', `${prev} -> ${normalized}${reason ? ` (${reason})` : ''}`, {
      pos: Number((state.currentTimeSec || 0).toFixed(2)),
      play: Boolean(state.isPlaying),
      pcm: Boolean(state.pcmFlowing),
      trk: (state.playingTrackTitle || '').slice(0, 24)
    });
  }

  if (typeof document !== 'undefined' && document.body) {
    document.body.setAttribute('data-playback-state', normalized);
  }
  if (nowPlayingOverlay) nowPlayingOverlay.setAttribute('data-playback-state', normalized);
  if (miniPlayer) miniPlayer.setAttribute('data-playback-state', normalized);
  if (npCoverStage) npCoverStage.setAttribute('data-playback-state', normalized);
  if (npScrubberTrack) npScrubberTrack.setAttribute('data-playback-state', normalized);

  const scrubberWrap = typeof document !== 'undefined' ? document.querySelector('.np-scrubber-wrap') : null;
  if (npScrubberTrack) npScrubberTrack.classList.toggle('is-buffering', isBusy);
  if (scrubberWrap) scrubberWrap.classList.toggle('is-buffering', isBusy);
  if (npCoverStage) npCoverStage.classList.toggle('is-buffering', isBusy);
  if (npPlayPauseBtn) npPlayPauseBtn.classList.toggle('is-buffering', isBusy);
  if (miniPlayer) miniPlayer.classList.toggle('is-buffering', isBusy);

  if (!isBusy && (normalized === 'playing' || normalized === 'paused')) {
    flushAudioPriorityDeferredWork(reason || normalized);
  }

  if (isBusy) {
    bufferingSafetyTimer = setTimeout(async () => {
      bufferingSafetyTimer = null;
      if (!state.isBuffering) return;
      if (typeof isLocalWebPlayerActive === 'function' && isLocalWebPlayerActive() && webPlayer && typeof webPlayer.getCurrentState === 'function') {
        try {
          const sdkState = await webPlayer.getCurrentState();
          if (!state.isBuffering) return;
          if (!sdkState || !sdkState.track_window || !sdkState.track_window.current_track || sdkState.paused) {
            state.isPlaying = false;
            setPlaybackUIState('paused', 'sdk_buffering_timeout');
            updatePlayPauseIcons();
            if (typeof showToast === 'function') {
              showToast('No se pudo activar el audio; toca Play de nuevo');
            }
            return;
          }
        } catch (e) { }
      }
      setPlaybackUIState(state.isPlaying ? 'playing' : (state.playingTrackId ? 'paused' : 'idle'), 'buffering_timeout_12s');
    }, 12000);
  }
}

function setPlaybackBuffering(isBuffering, modeOrReason = '') {
  const next = Boolean(isBuffering);
  if (next) {
    const target = (modeOrReason === 'connecting' || modeOrReason === 'loading' || modeOrReason === 'buffering')
      ? modeOrReason
      : (state.playbackState === 'playing' ? 'buffering' : 'loading');
    setPlaybackUIState(target, modeOrReason || target);
    return;
  }
  const settled = state.isPlaying ? 'playing' : (state.playingTrackId ? 'paused' : 'idle');
  setPlaybackUIState(settled, modeOrReason || 'clear_buffering');
}

function triggerControlPop(el) {
  if (!el || !el.classList) return;
  el.classList.remove('is-popping');
  if (el._popClearTimer) {
    clearTimeout(el._popClearTimer);
    el._popClearTimer = null;
  }
  const applyPop = () => {
    el.classList.add('is-popping');
    el._popClearTimer = setTimeout(() => {
      el.classList.remove('is-popping');
      el._popClearTimer = null;
    }, 340);
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(applyPop);
  } else {
    applyPop();
  }
}

let cachedShuffleBtn = null;
let cachedRepeatBtn = null;
let lastRenderedShuffleState = null;
let lastRenderedRepeatMode = null;

function updateShuffleButtonUI() {
  if (!cachedShuffleBtn && typeof document !== 'undefined') {
    cachedShuffleBtn = document.getElementById('npShuffleBtn');
  }
  if (!cachedShuffleBtn) return;
  const active = Boolean(spotifyAuth.shuffleState);
  if (lastRenderedShuffleState === active) return;
  lastRenderedShuffleState = active;
  cachedShuffleBtn.classList.toggle('active', active);
  cachedShuffleBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
  cachedShuffleBtn.title = active ? 'Aleatorio (activo)' : 'Aleatorio';
}

function updateRepeatButtonUI() {
  if (!cachedRepeatBtn && typeof document !== 'undefined') {
    cachedRepeatBtn = document.getElementById('npRepeatBtn');
  }
  if (!cachedRepeatBtn) return;
  const mode = spotifyAuth.repeatState || 'off';
  if (lastRenderedRepeatMode === mode) return;
  lastRenderedRepeatMode = mode;
  const isActive = mode !== 'off';
  cachedRepeatBtn.classList.toggle('active', isActive);
  cachedRepeatBtn.classList.toggle('is-repeat-track', mode === 'track');
  cachedRepeatBtn.setAttribute('data-repeat-mode', mode);
  cachedRepeatBtn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  cachedRepeatBtn.title = mode === 'track'
    ? 'Repetir canción actual (activo)'
    : (mode === 'context' ? 'Repetir en bucle (activo)' : 'Repetir en bucle');
}

function updatePlayPauseIcons() {
  updateShuffleButtonUI();
  updateRepeatButtonUI();
  if (state.lyricsManualScrolling) {
    if (!state.isPlaying) {
      clearTimeout(lyricsSnapBackTimer);
      lyricsSnapBackTimer = null;
    } else if (!lyricsSnapBackTimer && !isLyricsPointerDragging) {
      scheduleLyricsSnapBack(LYRICS_RESUME_SNAP_BACK_DELAY_MS);
    }
  }
  if (state.lastRenderedIsPlaying === state.isPlaying) return;
  state.lastRenderedIsPlaying = state.isPlaying;
  if (!state.isPlaying && state.playbackState !== 'offline' && state.playbackState !== 'error') {
    setPlaybackUIState(state.playingTrackId ? 'paused' : 'idle', 'ui_paused');
  } else if (state.isPlaying && !state.isBuffering && state.playbackState !== 'playing') {
    setPlaybackUIState('playing', 'ui_playing');
  }
  if (nowPlayingOverlay) nowPlayingOverlay.classList.toggle('is-playing', !!state.isPlaying);
  if (npQueueEq) npQueueEq.classList.toggle('playing', !!state.isPlaying);
  if (npCoverStage) npCoverStage.classList.toggle('is-paused', !state.isPlaying);
  if (typeof MotionArtwork !== 'undefined' && typeof MotionArtwork.syncNowPlayingPlayback === 'function') {
    MotionArtwork.syncNowPlayingPlayback();
  }
  if (typeof LyricFx !== 'undefined' && typeof LyricFx.syncPlayback === 'function') {
    LyricFx.syncPlayback();
  }
  if (typeof NativeMediaSession !== 'undefined' && typeof NativeMediaSession.syncPlaybackState === 'function') {
    NativeMediaSession.syncPlaybackState();
  }
  const pauseMarkup = `
    <rect x="5.2" y="3.2" width="5.2" height="17.6" rx="1.8"></rect>
    <rect x="13.6" y="3.2" width="5.2" height="17.6" rx="1.8"></rect>
  `;
  const playMarkup = `<path d="M6.8 4.86c0-1.18 1.27-1.92 2.3-1.34l11.2 6.46c1.02.59 1.02 2.09 0 2.68L9.1 19.12c-1.03.58-2.3-.16-2.3-1.34V4.86z"></path>`;
  npPlayPauseSvg.innerHTML = state.isPlaying ? pauseMarkup : playMarkup;
  document.getElementById('miniPauseIcon').innerHTML = state.isPlaying ? pauseMarkup : playMarkup;
}

// --------------------------------------------------------------------------
// 9B. RIGHT PANEL CONTROLLER: LYRICS vs QUEUE ("A CONTINUACIÓN")
//     Priorities:
//     1. Pending tracks in queue -> show "A continuación"
//     2. Only 1 song playing -> show elegant empty state
//     3. If API provides recommendations -> offer musical discovery
// --------------------------------------------------------------------------
function normalizeApiTrack(t) {
  if (!t) return null;
  const title = t.name || t.title;
  if (!title) return null;
  const artist = Array.isArray(t.artists)
    ? t.artists.map(a => a.name).join(', ')
    : (t.artist || 'Spotify');
  const album = (t.album && typeof t.album === 'object') ? (t.album.name || '') : (t.album || '');
  const imgs = (t.album && Array.isArray(t.album.images)) ? t.album.images : [];
  const cover = imgs.length > 0
    ? getSpotifyImage(imgs, 'large')
    : (t.coverLarge || t.cover || DEFAULT_ALBUM_COVER);
  const thumb = imgs.length > 0
    ? (getSpotifyImage(imgs, 'small') || getSpotifyImage(imgs, 'medium') || cover)
    : (t.thumb || t.cover || cover);
  const duration = t.duration_ms ? Math.round(t.duration_ms / 1000) : (t.duration || 210);
  return {
    id: t.id || t.uri || title,
    uri: t.uri || '',
    title,
    artist,
    album,
    thumb,
    cover,
    duration
  };
}

const LYRICS_ICON_SVG = `<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-9 11H7V9h4v4zm6 0h-4V9h4v4z"/></svg>`;
const QUEUE_ICON_SVG = `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><circle cx="4" cy="6" r="1.5" fill="currentColor"></circle><circle cx="4" cy="12" r="1.5" fill="currentColor"></circle><circle cx="4" cy="18" r="1.5" fill="currentColor"></circle></svg>`;
const CENTERED_ICON_SVG = `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"></rect><circle cx="12" cy="12" r="3.5"></circle></svg>`;
const EXPAND_PANEL_ICON_SVG = `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"></rect><line x1="15" y1="3" x2="15" y2="21"></line></svg>`;

const QUEUE_DRAG_HANDLE_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><line x1="4" y1="8" x2="20" y2="8"></line><line x1="4" y1="12" x2="20" y2="12"></line><line x1="4" y1="16" x2="20" y2="16"></line></svg>`;

const QUEUE_SKELETON_TITLE_WIDTHS = ['64%', '52%', '72%', '58%', '68%', '48%'];
const QUEUE_SKELETON_ARTIST_WIDTHS = ['40%', '34%', '44%', '36%', '42%', '30%'];

function buildQueueSkeletonRowsHTML(count = 6, startIndex = 0) {
  const safeCount = Math.max(0, Math.floor(count || 0));
  if (safeCount === 0) return '';
  let html = '';
  for (let i = 0; i < safeCount; i++) {
    const slotIdx = startIndex + i;
    const titleW = QUEUE_SKELETON_TITLE_WIDTHS[slotIdx % QUEUE_SKELETON_TITLE_WIDTHS.length];
    const artistW = QUEUE_SKELETON_ARTIST_WIDTHS[slotIdx % QUEUE_SKELETON_ARTIST_WIDTHS.length];
    const opacity = Math.max(0.24, 0.78 - slotIdx * 0.09).toFixed(2);
    const delayMs = slotIdx * 90;
    html += `
      <div class="np-queue-skeleton-row" aria-hidden="true" style="--skel-opacity: ${opacity}; --skel-delay: ${delayMs}ms;">
        <div class="np-queue-skeleton-thumb"></div>
        <div class="np-queue-skeleton-meta">
          <div class="np-queue-skeleton-title" style="width: ${titleW};"></div>
          <div class="np-queue-skeleton-artist" style="width: ${artistW};"></div>
        </div>
        <div class="np-queue-skeleton-handle"></div>
      </div>
    `;
  }
  return html;
}

function buildQueueRowHTML(track, idx, sourceType = 'queue', animateEnter = false, enterOrder = 0) {
  const safeTitle = (track.title || '').replace(/"/g, '&quot;');
  const safeArtist = (track.artist || '').replace(/"/g, '&quot;');
  const safeAlbum = (track.album || '').replace(/"/g, '&quot;');
  const coverUrl = track.cover || DEFAULT_ALBUM_COVER;
  const thumbUrl = track.thumb || coverUrl;
  const durSec = track.duration || 210;
  const handleHtml = sourceType === 'queue'
    ? `<div class="np-queue-drag-handle" aria-label="Reordenar" title="Arrastra para reordenar">${QUEUE_DRAG_HANDLE_SVG}</div>`
    : '';
  const enterClass = animateEnter ? ' np-queue-row-enter' : '';
  const enterStyle = animateEnter ? ` style="--queue-enter-delay: ${Math.min(enterOrder, 6) * 28}ms;"` : '';
  return `
    <div class="np-queue-row${enterClass}"${enterStyle}
         data-queue-source="${sourceType}"
         data-queue-idx="${idx}"
         data-track-id="${track.id || ''}"
         data-track-uri="${track.uri || ''}"
         data-track-title="${safeTitle}"
         data-track-artist="${safeArtist}"
         data-track-album="${safeAlbum}"
         data-track-thumb="${thumbUrl}"
         data-track-cover="${coverUrl}"
         data-track-duration="${durSec}">
      ${renderOptImg(thumbUrl, safeTitle, 'np-queue-thumb')}
      <div class="np-queue-meta">
        <div class="np-queue-title">${track.title}</div>
        <div class="np-queue-artist">${track.artist}</div>
      </div>
      ${handleHtml}
    </div>
  `;
}

let lastQueueRenderedIds = [];
let lastQueueHadSkeleton = false;
let lastQueueRenderSignature = '';

function renderQueuePanelUI() {
  if (!npQueueListContainer || state.isDraggingQueueRow) return;

  // Do not duplicate the current track card in the right column, as Now Playing
  // is already permanently featured in large format on the left column
  if (npQueueCurrentCard) {
    npQueueCurrentCard.style.display = 'none';
  }

  updateShuffleButtonUI();

  const queue = state.liveQueueTracks || [];
  const discovery = state.discoveryTracks || [];
  const primaryArtist = state.playingArtist ? state.playingArtist.split(',')[0].trim() : '';

  // Priority 1: Pending tracks exist in queue ("A continuación")
  if (queue.length > 0) {
    let sub = '';
    if (state.isAutoplayQueue) {
      sub = primaryArtist ? `Reproducción automática · ${primaryArtist}` : 'Reproducción automática';
    } else if (state.hasCustomReorderedQueue) {
      sub = 'Orden personalizado';
    } else if (state.activeContextName || state.playingAlbumTitle) {
      sub = `Continuando desde ${state.activeContextName || state.playingAlbumTitle}`;
    }

    if (npQueueHeading) npQueueHeading.textContent = 'A continuación';
    if (npQueueSubheading) {
      if (sub) {
        npQueueSubheading.textContent = sub;
        npQueueSubheading.style.display = 'block';
      } else {
        npQueueSubheading.textContent = '';
        npQueueSubheading.style.display = 'none';
      }
    }
    if (npQueueSeeAllBtn) npQueueSeeAllBtn.style.display = 'none';

    const maxVisible = state.isAutoplayQueue ? 12 : 25;
    const visibleTracks = queue.slice(0, maxVisible);
    const isLoadingMore = Boolean(state.queueLoading || state.autoplayLoading);
    const skeletonCount = isLoadingMore
      ? (visibleTracks.length < 6 ? (6 - visibleTracks.length) : (state.autoplayLoading ? 3 : 0))
      : 0;
    const visibleIds = visibleTracks.map(t => cleanTrackId(t.id || t.uri) || (t.title || ''));
    const renderSig = `q|${visibleIds.join(',')}|sk:${skeletonCount}|sub:${sub || ''}`;
    if (renderSig === lastQueueRenderSignature && npQueueListContainer.innerHTML) {
      return;
    }

    const shouldAnimateNewRows = lastQueueHadSkeleton && !(state.hasCustomReorderedQueue && !lastQueueHadSkeleton);
    const prevIdsSet = new Set(lastQueueRenderedIds);
    let enterOrder = 0;

    const rowsHtml = visibleTracks.map((t, i) => {
      const tid = visibleIds[i];
      const isNewAfterSkeleton = Boolean(shouldAnimateNewRows && tid && !prevIdsSet.has(tid));
      const order = isNewAfterSkeleton ? enterOrder++ : 0;
      return buildQueueRowHTML(t, i, 'queue', isNewAfterSkeleton, order);
    }).join('');
    const skeletonHtml = skeletonCount > 0 ? buildQueueSkeletonRowsHTML(skeletonCount, visibleTracks.length) : '';

    npQueueListContainer.innerHTML = rowsHtml + skeletonHtml;
    lastQueueRenderedIds = visibleIds;
    lastQueueHadSkeleton = skeletonCount > 0;
    lastQueueRenderSignature = renderSig;
    hydrateImages(npQueueListContainer);
    return;
  }

  // Priority 1.5: Skeleton placeholders while queue/autoplay is loading with no seeded tracks yet
  if (state.queueLoading || state.autoplayLoading) {
    if (npQueueHeading) npQueueHeading.textContent = 'A continuación';
    if (npQueueSubheading) {
      npQueueSubheading.textContent = '';
      npQueueSubheading.style.display = 'none';
    }
    if (npQueueSeeAllBtn) npQueueSeeAllBtn.style.display = 'none';

    const renderSig = 'loading:6';
    if (renderSig === lastQueueRenderSignature && npQueueListContainer.innerHTML) {
      return;
    }
    npQueueListContainer.innerHTML = buildQueueSkeletonRowsHTML(6, 0);
    lastQueueRenderedIds = [];
    lastQueueHadSkeleton = true;
    lastQueueRenderSignature = renderSig;
    return;
  }

  // Priority 2: Musical Discovery when no pending queue exists and API returned recommendations
  if (discovery.length > 0) {
    if (npQueueHeading) npQueueHeading.textContent = 'Reproducción automática';
    if (npQueueSubheading) {
      npQueueSubheading.textContent = primaryArtist
        ? `Similar a ${primaryArtist}`
        : 'Sugerencias para continuar';
      npQueueSubheading.style.display = 'block';
    }
    if (npQueueSeeAllBtn) npQueueSeeAllBtn.style.display = 'none';

    const animateDiscovery = lastQueueHadSkeleton;
    npQueueListContainer.innerHTML = discovery.slice(0, 8).map((t, i) => buildQueueRowHTML(t, i, 'discovery', animateDiscovery, i)).join('');
    lastQueueRenderedIds = [];
    lastQueueHadSkeleton = false;
    lastQueueRenderSignature = '';
    hydrateImages(npQueueListContainer);
    return;
  }

  // Priority 3: Fallback empty state only when neither queue nor discovery tracks are available
  if (npQueueHeading) npQueueHeading.textContent = 'A continuación';
  if (npQueueSubheading) {
    npQueueSubheading.textContent = '';
    npQueueSubheading.style.display = 'none';
  }
  if (npQueueSeeAllBtn) npQueueSeeAllBtn.style.display = 'none';

  lastQueueRenderedIds = [];
  lastQueueHadSkeleton = false;
  lastQueueRenderSignature = 'empty';
  npQueueListContainer.innerHTML = `
    <div class="np-queue-empty-state">
      <div class="np-queue-empty-icon">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 18V5l12-2v13"></path>
          <circle cx="6" cy="18" r="3"></circle>
          <circle cx="18" cy="16" r="3"></circle>
        </svg>
      </div>
      <div>
        <div class="np-queue-empty-title">Sin canciones a continuación</div>
        <div class="np-queue-empty-sub">Agrega canciones o elige una lista para continuar</div>
      </div>
    </div>
  `;
}

function reorderQueueTrack(fromIdx, toIdx) {
  const queue = state.liveQueueTracks;
  if (!Array.isArray(queue) || queue.length < 2) return false;
  if (fromIdx < 0 || fromIdx >= queue.length || toIdx < 0 || toIdx >= queue.length || fromIdx === toIdx) {
    return false;
  }

  const nextQueue = [...queue];
  const [moved] = nextQueue.splice(fromIdx, 1);
  nextQueue.splice(toIdx, 0, moved);

  state.liveQueueTracks = nextQueue;
  state.contextUpcomingTracks = [...nextQueue];
  state.sdkNextTracks = [];
  state.hasCustomReorderedQueue = true;

  if (state.isAutoplayQueue && Array.isArray(state.autoplaySessionTracks) && state.autoplaySessionTracks.length > 0) {
    const curIdx = Math.max(0, state.autoplaySessionIndex || 0);
    state.autoplaySessionTracks = state.autoplaySessionTracks.slice(0, curIdx + 1).concat(nextQueue);
  }

  renderQueuePanelUI();
  if (typeof prefetchUpcomingLyrics === 'function') {
    prefetchUpcomingLyrics(nextQueue, 2);
  }
  return true;
}

(function initQueueDragReorder() {
  if (!npQueueListContainer) return;

  let activeMode = null; // 'touch' | 'mouse' | null
  let dragRows = [];
  let draggedRow = null;
  let fromIdx = -1;
  let targetIdx = -1;
  let startY = 0;
  let rowStride = 66;

  function beginDrag(mode, clientY, target) {
    if (!target || !target.closest) return false;
    const handle = target.closest('.np-queue-drag-handle');
    if (!handle) return false;
    const row = handle.closest('.np-queue-row');
    if (!row || row.getAttribute('data-queue-source') !== 'queue') return false;

    const rows = Array.from(npQueueListContainer.querySelectorAll('.np-queue-row[data-queue-source="queue"]'));
    const idx = parseInt(row.getAttribute('data-queue-idx'), 10);
    if (!Number.isFinite(idx) || idx < 0 || rows.length < 2) return false;

    activeMode = mode;
    dragRows = rows;
    draggedRow = row;
    fromIdx = idx;
    targetIdx = idx;
    startY = clientY;
    rowStride = rows.length > 1
      ? Math.max(48, (rows[1].offsetTop || 0) - (rows[0].offsetTop || 0))
      : (row.offsetHeight || 66);

    state.isDraggingQueueRow = true;
    row.classList.add('is-dragging');
    attachQueueDragWindowListeners(mode);
    return true;
  }

  function onQueueTouchMove(e) {
    if (activeMode !== 'touch' || !e.touches || e.touches.length !== 1) return;
    moveDrag(e.touches[0].clientY, e);
  }
  function onQueueTouchEnd() {
    if (activeMode === 'touch') finishDrag(true);
  }
  function onQueueTouchCancel() {
    if (activeMode === 'touch') finishDrag(false);
  }
  function onQueueMouseMove(e) {
    if (activeMode === 'mouse') moveDrag(e.clientY, e);
  }
  function onQueueMouseUp() {
    if (activeMode === 'mouse') finishDrag(true);
  }

  function attachQueueDragWindowListeners(mode) {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    if (mode === 'touch') {
      window.addEventListener('touchmove', onQueueTouchMove, { passive: false });
      window.addEventListener('touchend', onQueueTouchEnd, { passive: true });
      window.addEventListener('touchcancel', onQueueTouchCancel, { passive: true });
    } else if (mode === 'mouse') {
      window.addEventListener('mousemove', onQueueMouseMove);
      window.addEventListener('mouseup', onQueueMouseUp);
    }
  }

  function detachQueueDragWindowListeners() {
    if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
    window.removeEventListener('touchmove', onQueueTouchMove, { passive: false });
    window.removeEventListener('touchend', onQueueTouchEnd);
    window.removeEventListener('touchcancel', onQueueTouchCancel);
    window.removeEventListener('mousemove', onQueueMouseMove);
    window.removeEventListener('mouseup', onQueueMouseUp);
  }

  function moveDrag(clientY, cancelableEvent) {
    if (!activeMode || !draggedRow) return;
    if (cancelableEvent && cancelableEvent.cancelable) {
      cancelableEvent.preventDefault();
    }
    if (cancelableEvent && typeof cancelableEvent.stopPropagation === 'function') {
      cancelableEvent.stopPropagation();
    }

    const vpScale = window._echoViewportScale || 1;
    const dy = (clientY - startY) / vpScale;
    draggedRow.style.transform = `translate3d(0, ${dy.toFixed(1)}px, 0) scale(1.02)`;

    const nextTarget = Math.max(0, Math.min(dragRows.length - 1, fromIdx + Math.round(dy / rowStride)));
    if (nextTarget !== targetIdx) {
      targetIdx = nextTarget;
      for (let i = 0; i < dragRows.length; i++) {
        const r = dragRows[i];
        if (i === fromIdx || r === draggedRow) continue;
        r.classList.add('is-displaced');
        let shift = 0;
        if (fromIdx < targetIdx && i > fromIdx && i <= targetIdx) {
          shift = -rowStride;
        } else if (fromIdx > targetIdx && i >= targetIdx && i < fromIdx) {
          shift = rowStride;
        }
        r.style.transform = shift ? `translate3d(0, ${shift}px, 0)` : '';
      }
    }
  }

  function finishDrag(applyOrder) {
    if (!activeMode) return;
    detachQueueDragWindowListeners();
    const finalFrom = fromIdx;
    const finalTarget = targetIdx;

    for (let i = 0; i < dragRows.length; i++) {
      dragRows[i].classList.remove('is-dragging', 'is-displaced');
      dragRows[i].style.transform = '';
    }

    activeMode = null;
    dragRows = [];
    draggedRow = null;
    fromIdx = -1;
    targetIdx = -1;
    state.isDraggingQueueRow = false;

    if (applyOrder && finalTarget !== finalFrom) {
      reorderQueueTrack(finalFrom, finalTarget);
    }
  }

  npQueueListContainer.addEventListener('touchstart', (e) => {
    if (!e.touches || e.touches.length !== 1) return;
    if (beginDrag('touch', e.touches[0].clientY, e.target)) {
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
    }
  }, { passive: true });

  npQueueListContainer.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (beginDrag('mouse', e.clientY, e.target)) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
    }
  });
})();

let lastFetchedQueueTrackId = '';
let lastFetchedQueueAt = 0;
let queueFetchInFlightPromise = null;
let queueFetchInFlightTrackId = '';

async function fetchAndRenderQueueForCurrentTrack(trackObj, opts = {}) {
  const forceRefresh = Boolean(opts && opts.force);
  const reqTrackId = state.playingTrackId;
  const reqActionSeq = playbackActionSeq;
  const curCid = cleanTrackId(state.playingTrackId || state.playingTrackUri);

  // Instant 0ms return when user re-opens Queue panel for the same track (no flicker, no reload!)
  if (
    !forceRefresh &&
    ((Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0) ||
      (Array.isArray(state.discoveryTracks) && state.discoveryTracks.length > 0)) &&
    curCid &&
    curCid === lastFetchedQueueTrackId &&
    (Date.now() - lastFetchedQueueAt) < 120000
  ) {
    state.queueLoading = false;
    if (state.nowPlayingMode === 'queue') {
      renderQueuePanelUI();
    }
    updateNowPlayingRightPanelMode();
    return;
  }

  // Helper ligero: pre-calentar solo las próximas 3 canciones (portada HD + miniatura + paleta de color en caché)
  // sin saturar la red ni el decodificador de imágenes del Echo Show con 25 descargas simultáneas
  const prewarmUpcomingSlice = (tracksList) => {
    if (!Array.isArray(tracksList) || tracksList.length === 0) return;
    if (isAudioLoadingPriorityActive()) return;
    const nextThree = tracksList.slice(0, 3);
    prewarmImageUrls(nextThree.map(t => t.cover));
    prewarmImageUrls(nextThree.map(t => t.thumb || t.cover));
    if (typeof prewarmTrackPalette === 'function') {
      nextThree.forEach(t => {
        if (t && t.cover) prewarmTrackPalette(t.cover, [t.cover, t.thumb]);
      });
    }
    if (typeof prefetchUpcomingLyrics === 'function') {
      prefetchUpcomingLyrics(tracksList, 2);
    }
  };

  if (!state.isAutoplayQueue && (state.hasCustomReorderedQueue || state.isLocalContextQueue || state.hasPollutedCloudQueue) && Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0) {
    state.discoveryTracks = [];
    state.queueLoading = false;
    if (state.nowPlayingMode === 'queue') {
      renderQueuePanelUI();
    }
    prewarmUpcomingSlice(state.liveQueueTracks);
    updateNowPlayingRightPanelMode();
    return;
  }

  const isSequentialNativeContext = Boolean(
    !state.isAutoplayQueue &&
    !spotifyAuth.shuffleState &&
    (state.activeContextType === 'album' || state.activeContextType === 'playlist') &&
    Array.isArray(state.contextUpcomingTracks) &&
    state.contextUpcomingTracks.length > 0
  );
  const trackMatchesSequentialContext = (t) => {
    if (!t || !Array.isArray(state.contextUpcomingTracks) || state.contextUpcomingTracks.length === 0) return false;
    const tCid = cleanTrackId(t.id || t.uri);
    const tLow = (t.title || t.name || '').trim().toLowerCase();
    return state.contextUpcomingTracks.some(ct => {
      if (!ct) return false;
      const cCid = cleanTrackId(ct.id || ct.uri);
      const cLow = (ct.title || ct.name || '').trim().toLowerCase();
      return (tCid && cCid && tCid === cCid) || (tLow && cLow && tLow === cLow);
    });
  };

  const curTitleLow = (state.playingTrackTitle || '').trim().toLowerCase();
  const buildMergedQueue = (...lists) => {
    const out = [];
    const seen = new Set();
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const rawItem of list) {
        const norm = (rawItem && rawItem.title && !rawItem.name && !rawItem.album?.images)
          ? rawItem
          : normalizeApiTrack(rawItem);
        if (!norm) continue;
        const cid = cleanTrackId(norm.id || norm.uri);
        const tLow = (norm.title || '').trim().toLowerCase();
        if ((curCid && cid === curCid) || (curTitleLow && tLow === curTitleLow)) continue;
        const key = cid || `${tLow}|${(norm.artist || '').toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(norm);
        if (out.length >= 25) return out;
      }
    }
    return out;
  };

  // Autoplay Radio session manages its own bidirectional queue without losing history
  if (state.isAutoplayQueue && Array.isArray(state.autoplaySessionTracks) && state.autoplaySessionTracks.length > 0) {
    const idx = Math.max(0, state.autoplaySessionIndex || 0);
    state.liveQueueTracks = state.autoplaySessionTracks.slice(idx + 1);
    state.contextUpcomingTracks = state.liveQueueTracks;
    state.discoveryTracks = [];
    state.queueLoading = false;
    if (state.liveQueueTracks.length < 5 && !state.autoplayLoading && typeof replenishAutoplayQueue === 'function') {
      replenishAutoplayQueue();
    }
    if (state.nowPlayingMode === 'queue') {
      renderQueuePanelUI();
    }
    prewarmUpcomingSlice(state.liveQueueTracks);
    updateNowPlayingRightPanelMode();
    return;
  }

  // Priority 0: Exact in-memory next_tracks from active Web Playback SDK (0ms lag, respects real shuffle & Connect queue)
  if (typeof isLocalWebPlayerActive === 'function' && isLocalWebPlayerActive() && typeof webPlayer.getCurrentState === 'function') {
    try {
      const localState = await webPlayer.getCurrentState();
      if (reqActionSeq !== playbackActionSeq || reqTrackId !== state.playingTrackId) return;
      const localCur = localState && localState.track_window ? localState.track_window.current_track : null;
      const localCurCid = localCur ? cleanTrackId(localCur.id || localCur.uri) : '';
      const localCurTitle = localCur ? (localCur.name || '').trim().toLowerCase() : '';
      const sdkMatchesCurrentTrack = Boolean(
        localCur && (
          (curCid && localCurCid === curCid) ||
          (curTitleLow && localCurTitle === curTitleLow)
        )
      );
      if (sdkMatchesCurrentTrack && Array.isArray(localState.track_window.next_tracks)) {
        const sdkCandidate = buildMergedQueue(localState.track_window.next_tracks);
        if (isSequentialNativeContext && sdkCandidate.length > 0 && !trackMatchesSequentialContext(sdkCandidate[0])) {
          state.hasPollutedCloudQueue = true;
          state.sdkNextTracks = [];
        } else {
          state.sdkNextTracks = sdkCandidate;
        }
      } else if (!sdkMatchesCurrentTrack) {
        state.sdkNextTracks = [];
      }
    } catch (e) { }
  }

  // Seed initial liveQueueTracks before API call: prefer SDK next_tracks; preserve live tail or aligned context
  if (Array.isArray(state.sdkNextTracks) && state.sdkNextTracks.length > 0) {
    let alignedContext = [];
    if (!spotifyAuth.shuffleState && Array.isArray(state.contextUpcomingTracks) && state.contextUpcomingTracks.length > 0) {
      const firstSdkCid = cleanTrackId(state.sdkNextTracks[0].id || state.sdkNextTracks[0].uri);
      const firstSdkTitle = (state.sdkNextTracks[0].title || '').trim().toLowerCase();
      const matchPos = state.contextUpcomingTracks.findIndex(t =>
        (firstSdkCid && cleanTrackId(t.id || t.uri) === firstSdkCid) ||
        (firstSdkTitle && (t.title || t.name || '').trim().toLowerCase() === firstSdkTitle)
      );
      if (matchPos >= 0) {
        alignedContext = state.contextUpcomingTracks.slice(matchPos + 1);
      } else if (Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > state.sdkNextTracks.length) {
        alignedContext = state.liveQueueTracks;
      }
    } else if (Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > state.sdkNextTracks.length) {
      alignedContext = state.liveQueueTracks;
    }
    state.liveQueueTracks = buildMergedQueue(state.sdkNextTracks, alignedContext);
  } else if (!spotifyAuth.shuffleState && Array.isArray(state.contextUpcomingTracks) && state.contextUpcomingTracks.length > 0) {
    const currentIdx = state.contextUpcomingTracks.findIndex(t => (t.id && t.id === state.playingTrackId) || (t.title && t.title === state.playingTrackTitle));
    const sliceStart = currentIdx >= 0 ? currentIdx + 1 : 0;
    state.liveQueueTracks = buildMergedQueue(state.contextUpcomingTracks.slice(sliceStart));
  }

  if (state.liveQueueTracks.length > 0) {
    state.discoveryTracks = [];
  }
  // Guard against stale async discovery responses or duplicate concurrent fetches
  if (state.queueLoading && curCid && curCid === lastFetchedQueueTrackId && !forceRefresh) {
    return;
  }
  // Only show loading skeletons when we have NO queue or discovery rows to display yet
  const hasVisibleQueueRows = Boolean(
    (Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0) ||
    (Array.isArray(state.discoveryTracks) && state.discoveryTracks.length > 0)
  );
  state.queueLoading = Boolean(spotifyAuth.accessToken && !hasVisibleQueueRows);

  if (state.nowPlayingMode === 'queue') {
    renderQueuePanelUI();
  }
  if (state.liveQueueTracks.length > 0) {
    prewarmUpcomingSlice(state.liveQueueTracks);
  }

  if (!spotifyAuth.accessToken) {
    state.queueLoading = false;
    return;
  }

  // Priority 1: Check real Spotify Player Queue (/me/player/queue) — deduplicated so rapid calls never double-fetch
  let qRes;
  if (queueFetchInFlightPromise && queueFetchInFlightTrackId === curCid) {
    qRes = await queueFetchInFlightPromise;
  } else {
    queueFetchInFlightTrackId = curCid;
    queueFetchInFlightPromise = spotifyFetch('/me/player/queue').finally(() => {
      if (queueFetchInFlightTrackId === curCid) {
        queueFetchInFlightPromise = null;
      }
    });
    qRes = await queueFetchInFlightPromise;
  }
  if (reqActionSeq !== playbackActionSeq || reqTrackId !== state.playingTrackId) return;

  const hasCurPlayingField = Boolean(qRes && 'currently_playing' in qRes);
  const qCur = (qRes && qRes.currently_playing) ? qRes.currently_playing : null;
  const qCurCid = qCur ? cleanTrackId(qCur.id || qCur.uri) : '';
  const qCurTitleLow = qCur ? (qCur.name || qCur.title || '').trim().toLowerCase() : '';
  const queueMatchesCurrentTrack = !hasCurPlayingField
    ? true
    : Boolean(qCur && ((curCid && qCurCid === curCid) || (curTitleLow && qCurTitleLow === curTitleLow)));

  if (qRes && Array.isArray(qRes.queue) && qRes.queue.length > 0 && queueMatchesCurrentTrack) {
    const apiQueue = buildMergedQueue(qRes.queue);
    if (apiQueue.length > 0) {
      if (isSequentialNativeContext && !trackMatchesSequentialContext(apiQueue[0])) {
        state.hasPollutedCloudQueue = true;
      } else {
        const usingLocalSdk = typeof isLocalWebPlayerActive === 'function' && isLocalWebPlayerActive();
        let mergedQueue = (usingLocalSdk && Array.isArray(state.sdkNextTracks) && state.sdkNextTracks.length > 0)
          ? buildMergedQueue(state.sdkNextTracks, apiQueue)
          : apiQueue;
        // In non-album/non-playlist playback, never let Spotify's looping cloud queue repeat tracks just heard
        if (!isSequentialNativeContext && Array.isArray(state.autoplayHistoryIds) && state.autoplayHistoryIds.length > 0) {
          const recentSet = new Set(state.autoplayHistoryIds.slice(-30));
          const freshOnly = mergedQueue.filter(t => {
            const cid = cleanTrackId(t && (t.id || t.uri));
            return !cid || !recentSet.has(cid);
          });
          if (freshOnly.length > 0) {
            mergedQueue = freshOnly;
          }
        }
        state.liveQueueTracks = mergedQueue;
        state.discoveryTracks = [];
        state.queueLoading = false;
        lastFetchedQueueTrackId = curCid;
        lastFetchedQueueAt = Date.now();
        // If filtering out recently played tracks left a tiny queue (<5) outside an album/playlist,
        // seamlessly top it up with EchoRadio + Deezer graph (showing skeletons below existing rows)
        if (!isSequentialNativeContext && mergedQueue.length < 5 && !state.autoplayLoading && typeof replenishAutoplayQueue === 'function') {
          const curSeed = {
            id: state.playingTrackId,
            uri: state.playingTrackUri,
            title: state.playingTrackTitle,
            name: state.playingTrackTitle,
            artist: state.playingArtist,
            artists: state.playingArtists,
            album: state.playingAlbumTitle,
            cover: state.playingCover,
            thumb: state.playingThumb || state.playingCover,
            duration: state.durationSec || 210
          };
          state.isAutoplayQueue = true;
          state.autoplaySessionTracks = (curSeed.id || curSeed.uri) ? [curSeed, ...mergedQueue] : [...mergedQueue];
          state.autoplaySessionIndex = (curSeed.id || curSeed.uri) ? 0 : -1;
          state.contextUpcomingTracks = mergedQueue;
          replenishAutoplayQueue();
        }
        if (state.nowPlayingMode === 'queue') {
          renderQueuePanelUI();
        }
        prewarmUpcomingSlice(mergedQueue);
        updateNowPlayingRightPanelMode();
        return;
      }
    }
  }

  if (state.liveQueueTracks.length > 0) {
    state.discoveryTracks = [];
    state.queueLoading = false;
    // Also top up short cached/restored queues (<5) outside albums/playlists via EchoRadio + Deezer graph
    if (!isSequentialNativeContext && state.liveQueueTracks.length < 5 && !state.autoplayLoading && typeof replenishAutoplayQueue === 'function') {
      const curSeed = {
        id: state.playingTrackId,
        uri: state.playingTrackUri,
        title: state.playingTrackTitle,
        name: state.playingTrackTitle,
        artist: state.playingArtist,
        artists: state.playingArtists,
        album: state.playingAlbumTitle,
        cover: state.playingCover,
        thumb: state.playingThumb || state.playingCover,
        duration: state.durationSec || 210
      };
      state.isAutoplayQueue = true;
      state.autoplaySessionTracks = (curSeed.id || curSeed.uri) ? [curSeed, ...state.liveQueueTracks] : [...state.liveQueueTracks];
      state.autoplaySessionIndex = (curSeed.id || curSeed.uri) ? 0 : -1;
      state.contextUpcomingTracks = state.liveQueueTracks;
      replenishAutoplayQueue();
    }
    if (state.nowPlayingMode === 'queue') {
      renderQueuePanelUI();
    }
    updateNowPlayingRightPanelMode();
    return;
  }

  // If autoplay recommendations are currently being fetched in parallel, wait for playSingleTrackWithAutoplay to populate
  if (state.autoplayLoading) {
    return;
  }

  // Before falling back to EchoRadio discovery, restore active non-radio context (e.g. Liked Songs past #250, Artist, Playlist/Album)
  if (!state.isAutoplayQueue && state.activeContextType && state.playingTrackId) {
    let restoredFromCtx = false;
    if (typeof loadPlaybackContextSnapshot === 'function') {
      const snap = loadPlaybackContextSnapshot(state.playingTrackId, state.playingTrackUri || '');
      if (snap && snap.contextType === state.activeContextType && Array.isArray(snap.upcoming) && snap.upcoming.length > 0) {
        state.contextUpcomingTracks = snap.upcoming;
        state.liveQueueTracks = snap.upcoming;
        if (snap.isLocalContextQueue) state.isLocalContextQueue = true;
        restoredFromCtx = true;
      }
    }
    if (!restoredFromCtx && (state.activeContextType === 'liked' || state.activeContextType === 'artist') && typeof resolveSavedContextForResume === 'function') {
      const ctxRestored = await resolveSavedContextForResume(state.playingTrackId, state.playingTrackUri || '');
      if (reqActionSeq !== playbackActionSeq || reqTrackId !== state.playingTrackId) return;
      if (ctxRestored && Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0) {
        restoredFromCtx = true;
      }
    }
    if (restoredFromCtx && Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0) {
      state.discoveryTracks = [];
      state.queueLoading = false;
      if (state.nowPlayingMode === 'queue') {
        renderQueuePanelUI();
      }
      prewarmUpcomingSlice(state.liveQueueTracks);
      updateNowPlayingRightPanelMode();
      return;
    }
  }

  // Priority 2: Queue is empty -> Query Spotify-native EchoRadio for musical discovery
  let discovered = [];
  if (typeof fetchSpotifyAutoplayTracks === 'function' && state.playingTrackId) {
    discovered = await fetchSpotifyAutoplayTracks({
      id: state.playingTrackId,
      uri: state.playingTrackUri,
      name: state.playingTrackTitle,
      artist: state.playingArtist,
      artists: state.playingArtists,
      artistId: state.playingArtistId,
      duration: state.durationSec || 210
    }, 8);
    if (reqActionSeq !== playbackActionSeq || reqTrackId !== state.playingTrackId) return;
  }

  const discoveredSlice = Array.isArray(discovered) ? discovered.slice(0, 12) : [];
  if (discoveredSlice.length > 0 && (!Array.isArray(state.liveQueueTracks) || state.liveQueueTracks.length === 0)) {
    state.liveQueueTracks = discoveredSlice;
    state.discoveryTracks = [];
    // If playing on native Android librespot, keep its internal queue synced too
    if (typeof isLocalNativeEngineDirectReady === 'function' && isLocalNativeEngineDirectReady()) {
      state.contextUpcomingTracks = discoveredSlice;
    }
  } else {
    state.discoveryTracks = discoveredSlice.slice(0, 8);
  }
  state.queueLoading = false;
  if (discoveredSlice.length > 0) {
    lastFetchedQueueTrackId = curCid;
    lastFetchedQueueAt = Date.now();
  }
  renderQueuePanelUI();
  if (discoveredSlice.length > 0) {
    prewarmImageUrls(discoveredSlice.map(t => t.thumb || t.cover));
  }
  updateNowPlayingRightPanelMode();
}

function updateNowPlayingRightPanelMode() {
  const npMainGrid = document.querySelector('.np-main-grid');
  const hasLyrics = Boolean(state.hasValidLyrics || state.lyricsLoading);
  const hasQueue = Boolean(
    (Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0) ||
    (Array.isArray(state.discoveryTracks) && state.discoveryTracks.length > 0) ||
    state.queueLoading
  );

  let mode = state.nowPlayingMode || 'lyrics';
  const prefersLyrics = state.userPrefersLyrics !== false;

  // 1. Validation & Auto-detection:
  if (state.userForcedCentered) {
    mode = 'centered';
  } else if (!hasLyrics && !hasQueue) {
    // Song has no queue AND no lyrics -> automatically center!
    mode = 'centered';
  } else if (state.hasValidLyrics && prefersLyrics && mode !== 'lyrics') {
    mode = 'lyrics';
  } else if (mode === 'centered') {
    mode = (hasLyrics && prefersLyrics) ? 'lyrics' : (hasQueue ? 'queue' : 'lyrics');
  } else if (mode === 'lyrics' && !hasLyrics && hasQueue) {
    mode = 'queue';
  } else if (mode === 'queue' && !hasQueue && hasLyrics) {
    mode = 'lyrics';
  } else if (mode !== 'lyrics' && mode !== 'queue') {
    mode = (hasLyrics && prefersLyrics) ? 'lyrics' : (hasQueue ? 'queue' : 'centered');
  }

  state.nowPlayingMode = mode;
  const isCentered = (mode === 'centered');
  const showLyrics = (mode === 'lyrics');
  const showQueue = (mode === 'queue');

  // 2. 60fps GPU Hardware-Accelerated Centered Mode (slide & scale)
  if (npMainGrid) {
    npMainGrid.classList.toggle('centered-layout', isCentered);
    npMainGrid.classList.toggle('np-mode-lyrics', showLyrics);
    npMainGrid.classList.toggle('np-mode-queue', showQueue);
  }
  if (nowPlayingOverlay) {
    nowPlayingOverlay.classList.toggle('np-mode-lyrics', showLyrics);
  }
  if (state.lastCenteredLayoutState !== isCentered) {
    state.lastCenteredLayoutState = isCentered;
    scheduleNowPlayingMarqueeRefresh(true);
  }

  // 3. Toggle Right Column Sub-Panels (No display:none interruption)
  if (npRightLyrics) npRightLyrics.classList.toggle('hidden', !showLyrics);
  if (npRightQueue) npRightQueue.classList.toggle('hidden', !showQueue);

  // 4. Update Dual Control Buttons ([ 💬 Letra ] and [ ≡ Cola ])
  if (npToggleLyricsBtn) {
    npToggleLyricsBtn.classList.toggle('active', showLyrics);
    npToggleLyricsBtn.classList.toggle('disabled', !hasLyrics);
    npToggleLyricsBtn.title = hasLyrics ? (showLyrics ? 'Ocultar letras' : 'Mostrar letras') : 'No hay letras para esta canción';
  }

  if (npToggleQueueBtn) {
    npToggleQueueBtn.classList.toggle('active', showQueue);
    npToggleQueueBtn.classList.toggle('disabled', !hasQueue);
    npToggleQueueBtn.title = hasQueue ? (showQueue ? 'Ocultar cola' : 'Mostrar a continuación') : 'Cola de reproducción vacía';
  }

  updateLyricsTranslateButtonUI();

  // 5. Update Active Sub-Mode Contents
  if (!showLyrics && state.lyricsManualScrolling && typeof exitLyricsManualScroll === 'function') {
    exitLyricsManualScroll({ skipSnapBack: true });
  }

  if (showLyrics) {
    if (state.hasValidLyrics) {
      // Auto-recuperar traducción si el traductor está activo pero esta canción aún no la aplicó
      if (
        state.lyricsTranslationEnabled &&
        state.lyricsTranslationAvailable &&
        !state.lyricsTranslationLoading &&
        state.loadedLyricsKey &&
        state.lyricsTranslationKey !== state.loadedLyricsKey &&
        typeof requestTranslationForCurrentLyrics === 'function'
      ) {
        requestTranslationForCurrentLyrics();
      }
      if (lyricsScrollTrack) lyricsScrollTrack.classList.remove('lyrics-fade-out');
      requestAnimationFrame(() => {
        cacheLyricLineOffsets();
        if (!state.lyricsManualScrolling) {
          updateScrubberAndLyricsUI(true);
        }
      });
    } else if (state.lyricsLoading) {
      renderLyricsLoadingSkeleton();
    }
  } else if (showQueue) {
    renderQueuePanelUI();
  }
  if (typeof MotionArtwork !== 'undefined' && typeof MotionArtwork.syncNowPlayingPlayback === 'function') {
    MotionArtwork.syncNowPlayingPlayback();
  }
  if (typeof LyricFx !== 'undefined' && typeof LyricFx.syncPlayback === 'function') {
    LyricFx.syncPlayback();
  }
  if (typeof NativeMediaSession !== 'undefined' && typeof NativeMediaSession.syncPlaybackState === 'function') {
    NativeMediaSession.syncPlaybackState();
  }
}

function updateLyricsTranslateButtonUI() {
  const showBtn = Boolean(
    state.nowPlayingMode === 'lyrics' &&
    state.hasValidLyrics &&
    state.lyricsTranslationAvailable
  );
  const isActive = Boolean(showBtn && state.lyricsTranslationEnabled);
  const isLoading = Boolean(showBtn && state.lyricsTranslationLoading);

  if (npToggleTranslateBtn) {
    npToggleTranslateBtn.classList.toggle('hidden', !showBtn);
    npToggleTranslateBtn.classList.toggle('active', isActive);
    npToggleTranslateBtn.classList.toggle('is-loading', isLoading);
    npToggleTranslateBtn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    const label = isLoading
      ? 'Traduciendo letra…'
      : (isActive ? 'Ocultar traducción' : 'Traducir letra al español');
    npToggleTranslateBtn.title = label;
    npToggleTranslateBtn.setAttribute('aria-label', label);
  }

  if (lyricsScrollTrack) {
    const showSkeleton = Boolean(isLoading && isActive && !lyricsScrollTrack.classList.contains('lyrics-translated'));
    const hadSkeleton = lyricsScrollTrack.classList.contains('lyrics-translating');
    lyricsScrollTrack.classList.toggle('lyrics-translating', showSkeleton);
    if (showSkeleton !== hadSkeleton) {
      requestAnimationFrame(() => {
        cacheLyricLineOffsets();
        if (!state.lyricsManualScrolling && state.nowPlayingMode === 'lyrics') {
          applyLyricsScrollOffset(getLyricsActiveTargetOffset());
        }
      });
    }
  }
  if (typeof updateKaraokeSingUI === 'function') {
    updateKaraokeSingUI();
  }
}

function applyLyricsTranslationsToDOM(show) {
  if (!lyricsScrollTrack) return;
  const cache = state.lyricDOMCache;
  const lines = state.activeLyrics;
  let hasAnyTranslation = false;

  if (Array.isArray(cache) && Array.isArray(lines)) {
    const count = Math.min(cache.length, lines.length);
    for (let i = 0; i < count; i++) {
      const item = cache[i];
      const trEl = item && item.translationEl;
      if (!trEl) continue;
      const lineData = lines[i] || {};
      const trText = String(lineData.translation || '').trim();

      if (trText) {
        hasAnyTranslation = true;
        if (trEl.textContent !== trText) trEl.textContent = trText;
        trEl.classList.add('has-translation');
        trEl.setAttribute('aria-hidden', show ? 'false' : 'true');
      } else {
        if (trEl.textContent) trEl.textContent = '';
        trEl.classList.remove('has-translation');
        trEl.setAttribute('aria-hidden', 'true');
      }
    }
  }

  const shouldShow = Boolean(show && hasAnyTranslation);
  lyricsScrollTrack.classList.remove('lyrics-translating');
  lyricsScrollTrack.classList.toggle('lyrics-translated', shouldShow);

  requestAnimationFrame(() => {
    cacheLyricLineOffsets();
    if (!state.lyricsManualScrolling && state.nowPlayingMode === 'lyrics') {
      applyLyricsScrollOffset(getLyricsActiveTargetOffset());
    }
  });
}

// React to Portrait <-> Landscape rotations seamlessly
if (typeof Viewport !== 'undefined' && typeof Viewport.onChange === 'function') {
  Viewport.onChange(({ mode }) => {
    if (mode === 'mobile-portrait') {
      if (state.isNowPlayingOpen && state.nowPlayingMode === 'centered') {
        state.userForcedCentered = true;
      }
    } else {
      // Rotating to Landscape / Echo Show restores split-screen lyrics/queue automatically
      state.userForcedCentered = false;
    }
    if (state.isNowPlayingOpen) {
      updateNowPlayingRightPanelMode();
      requestAnimationFrame(() => {
        cacheLyricLineOffsets();
        if (!state.lyricsManualScrolling) {
          updateScrubberAndLyricsUI(true);
        }
      });
    }
  });
}

// --------------------------------------------------------------------------
// 12. SPOTIFY CONNECT: DEVICES LIST, SWITCHING & BADGES
// --------------------------------------------------------------------------
function getDeviceTypeSvg(type = '') {
  const t = (type || '').toLowerCase();
  if (t === 'tv' || t === 'casttv') {
    return `<svg width="21" height="21" aria-hidden="true"><use href="#sf-tv"></use></svg>`;
  }
  if (t === 'speaker' || t === 'castaudio' || t === 'audiodongle') {
    return `<svg width="21" height="21" aria-hidden="true"><use href="#sf-speaker"></use></svg>`;
  }
  if (t === 'smartphone' || t === 'phone') {
    return `<svg width="21" height="21" aria-hidden="true"><use href="#sf-phone"></use></svg>`;
  }
  return `<svg width="21" height="21" aria-hidden="true"><use href="#sf-laptop"></use></svg>`;
}

function getDeviceTypeLabel(type = '') {
  const t = (type || '').toLowerCase();
  if (t === 'tv' || t === 'casttv') return 'Televisor';
  if (t === 'computer') return 'Computadora';
  if (t === 'speaker' || t === 'castaudio' || t === 'audiodongle') return 'Altavoz';
  if (t === 'smartphone' || t === 'phone') return 'Teléfono';
  return 'Dispositivo';
}

function setDeviceConnectingUI(mode = 'connecting') {
  if (spotifyAuth.activeDeviceId) return;
  const npDeviceName = document.getElementById('npActiveDeviceName');
  const npDeviceOverline = document.getElementById('npActiveDeviceOverline');
  const npDevRow = document.getElementById('npDeviceIndicatorRow');

  if (mode === 'connecting') {
    if (npDeviceOverline) npDeviceOverline.textContent = 'CONECTANDO AUDIO';
    if (npDeviceName) npDeviceName.textContent = 'Conectando SpotiEcho…';
    if (npDevRow) {
      npDevRow.classList.remove('has-device', 'is-external-device');
      npDevRow.classList.add('is-connecting');
      npDevRow.title = 'Conectando SpotiEcho Web Player…';
    }
  } else {
    if (npDeviceOverline) npDeviceOverline.textContent = 'SALIDA DE AUDIO';
    if (npDeviceName) npDeviceName.textContent = 'Elegir dispositivo';
    if (npDevRow) {
      npDevRow.classList.remove('is-connecting', 'is-external-device');
      npDevRow.title = 'Salida de audio: Elegir dispositivo';
    }
  }
}

let lastRenderedDeviceBadgeKey = '';
let cachedDeviceOverlineEl = null;
let cachedDeviceNameEl = null;
let cachedDeviceRowEl = null;

function updateActiveDeviceBadgeUI(device) {
  if (!device) return;
  const name = device.name || 'Dispositivo';
  spotifyAuth.activeDeviceName = name;
  if (device.id) spotifyAuth.activeDeviceId = device.id;
  if (device.type) spotifyAuth.activeDeviceType = device.type;

  const isLocalDevice = Boolean(
    (webPlayerDeviceId && device.id && device.id === webPlayerDeviceId) ||
    (spotifyAuth.engineDeviceId && device.id && device.id === spotifyAuth.engineDeviceId) ||
    (!device.id && name && name.toLowerCase().includes('spotiecho'))
  );
  const badgeKey = `${device.id || ''}|${name}|${device.type || ''}|${isLocalDevice ? '1' : '0'}`;
  if (badgeKey === lastRenderedDeviceBadgeKey) return;
  lastRenderedDeviceBadgeKey = badgeKey;

  try {
    if (name && name !== 'Dispositivos disponibles' && name !== 'Conectando SpotiEcho…' && name !== 'Elegir dispositivo') {
      safeStorage.setItem('sp_active_device_name', name);
    }
    if (device.id) safeStorage.setItem('sp_active_device_id', device.id);
    if (device.type) safeStorage.setItem('sp_active_device_type', device.type);
  } catch (e) {}

  if (!cachedDeviceOverlineEl) cachedDeviceOverlineEl = document.getElementById('npActiveDeviceOverline');
  if (!cachedDeviceNameEl) cachedDeviceNameEl = document.getElementById('npActiveDeviceName');
  if (!cachedDeviceRowEl) cachedDeviceRowEl = document.getElementById('npDeviceIndicatorRow');

  if (cachedDeviceOverlineEl) {
    cachedDeviceOverlineEl.textContent = 'REPRODUCIENDO EN';
  }
  if (cachedDeviceNameEl) {
    cachedDeviceNameEl.textContent = name;
  }
  if (cachedDeviceRowEl) {
    cachedDeviceRowEl.classList.remove('is-connecting');
    cachedDeviceRowEl.classList.add('has-device');
    cachedDeviceRowEl.classList.toggle('is-external-device', !isLocalDevice);
    cachedDeviceRowEl.title = `Escuchando en: ${name} (toca para cambiar)`;
    if (device.type || isLocalDevice) {
      const oldIcon = cachedDeviceRowEl.querySelector('.np-device-icon');
      if (oldIcon) {
        const temp = document.createElement('div');
        // Use the default Connect device icon (monitor + speaker) when playing locally instead of laptop/airplay
        temp.innerHTML = isLocalDevice
          ? `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 16H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v1"></path><line x1="6" y1="20" x2="10" y2="20"></line><line x1="8" y1="16" x2="8" y2="20"></line><rect x="13" y="9" width="9" height="12" rx="2"></rect><circle cx="17.5" cy="12.2" r="0.8" fill="currentColor" stroke="none"></circle><circle cx="17.5" cy="16.5" r="2.2"></circle></svg>`
          : getDeviceTypeSvg(device.type);
        const newSvg = temp.firstElementChild;
        if (newSvg) {
          newSvg.classList.add('np-device-icon');
          oldIcon.replaceWith(newSvg);
        }
      }
    }
  }
}

async function openDevicesModal() {
  const modal = document.getElementById('devicesModal');
  const container = document.getElementById('devicesListContainer');
  if (!modal || !container) return;

  const npCoverEl = document.getElementById('devicesNowPlayingCover');
  const npTitleEl = document.getElementById('devicesNowPlayingTitle');
  const npArtistEl = document.getElementById('devicesNowPlayingArtist');
  if (npCoverEl) {
    npCoverEl.src = state.playingThumb || state.playingCover || DEFAULT_ALBUM_COVER;
  }
  if (npTitleEl) {
    npTitleEl.textContent = state.playingTrackTitle || 'Salida de audio';
  }
  if (npArtistEl) {
    npArtistEl.textContent = state.playingArtist || 'Elige dónde escuchar';
  }

  modal.classList.add('open');
  try {
    if (window.SpotiEchoNative && typeof window.SpotiEchoNative.setDevicesModalOpen === 'function') {
      window.SpotiEchoNative.setDevicesModalOpen(true);
    }
  } catch (_) { }
  container.innerHTML = `
    <div class="devices-loading-shimmer">
      <div class="devices-spinner"></div>
      <span>Buscando dispositivos en tu red...</span>
    </div>
  `;

  const devices = await fetchAvailableDevices();
  renderDevicesList(devices);
}

function closeDevicesModal() {
  const modal = document.getElementById('devicesModal');
  if (modal) modal.classList.remove('open');
  try {
    if (window.SpotiEchoNative && typeof window.SpotiEchoNative.setDevicesModalOpen === 'function') {
      window.SpotiEchoNative.setDevicesModalOpen(false);
    }
  } catch (_) { }
}

function renderDevicesList(devices = []) {
  const container = document.getElementById('devicesListContainer');
  if (!container) return;

  if (!devices || devices.length === 0) {
    container.innerHTML = `
      <div class="devices-empty-state">
        <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="12" y1="8" x2="12" y2="12"></line>
          <line x1="12" y1="16" x2="12.01" y2="16"></line>
        </svg>
        <p>No se encontraron otros dispositivos activos.</p>
        <span class="devices-hint">Asegúrate de que Spotify esté abierto en tu teléfono, altavoz o PC en la misma cuenta.</span>
      </div>
    `;
    return;
  }

  // Identify active device
  const activeDev = (spotifyAuth.activeDeviceId && devices.find(d => d.id === spotifyAuth.activeDeviceId))
    || (spotifyAuth.engineDeviceId && devices.find(d => d.id === spotifyAuth.engineDeviceId))
    || (webPlayerDeviceId && devices.find(d => d.id === webPlayerDeviceId))
    || devices.find(d => d.is_active)
    || devices[0];
  const otherDevs = devices.filter(d => d.id !== activeDev.id);
  if (typeof syncNativeRemoteVolumeState === 'function') {
    syncNativeRemoteVolumeState(activeDev);
  }

  let html = '';
  const nativeVolSet =
    (window.SpotiEchoNative && typeof window.SpotiEchoNative.setSystemVolume === 'function' && ((p) => window.SpotiEchoNative.setSystemVolume(p))) ||
    (window.SpotiEchoNative && typeof window.SpotiEchoNative.setDeviceVolume === 'function' && ((p) => window.SpotiEchoNative.setDeviceVolume(p))) ||
    (window.AndroidBridge && typeof window.AndroidBridge.setDeviceVolume === 'function' && ((p) => window.AndroidBridge.setDeviceVolume(p))) ||
    null;
  const nativeVolGet =
    (window.SpotiEchoNative && typeof window.SpotiEchoNative.getSystemVolume === 'function' && (() => window.SpotiEchoNative.getSystemVolume())) ||
    (window.SpotiEchoNative && typeof window.SpotiEchoNative.getDeviceVolume === 'function' && (() => window.SpotiEchoNative.getDeviceVolume())) ||
    (window.AndroidBridge && typeof window.AndroidBridge.getDeviceVolume === 'function' && (() => window.AndroidBridge.getDeviceVolume())) ||
    null;

  // 1. Active Device Card (Apple Music iOS 26 monochrome selection + SF checkmark)
  if (activeDev) {
    const activeIcon = getDeviceTypeSvg(activeDev.type);
    html += `
      <div class="device-active-card" data-device-id="${activeDev.id}" data-device-name="${escapeHtml(activeDev.name)}">
        <div class="device-card-left">
          <div class="device-card-icon">
            ${activeIcon}
          </div>
          <div class="device-card-meta">
            <div class="device-card-name">${escapeHtml(activeDev.name)}</div>
            <div class="device-card-status">
              <span>Reproduciendo aquí</span>
            </div>
          </div>
        </div>
        <div class="device-card-check">
          <svg width="13" height="13" aria-hidden="true"><use href="#sf-checkmark"></use></svg>
        </div>
      </div>
    `;

    // 1B. Reusable iOS 26 Liquid Glass Volume Slider
    // Standard behavior (zero double-volume confusion):
    //  - Remote Spotify Connect devices (Echo/PC/TV/Speaker): direct remote hardware volume sync
    //  - Local Native APK (SpotiEchoNative.setSystemVolume / AndroidBridge.setDeviceVolume):
    //    direct OS AudioManager.STREAM_MUSIC sync while keeping Web Playback SDK at 100% gain
    //  - Local Mobile Web / APK without native volume bridge: hide duplicate software slider
    //    so physical phone volume buttons remain the single source of truth.
    const isLocalActiveDev = Boolean(
      (webPlayerDeviceId && activeDev.id === webPlayerDeviceId) ||
      (spotifyAuth.engineDeviceId && activeDev.id === spotifyAuth.engineDeviceId)
    );
    const hasNativeVolBridge = Boolean(nativeVolSet);
    const isMobileUa = /Android|iPad|iPhone|iPod|Mobile/i.test(navigator.userAgent || '') || document.body.classList.contains('layout-mobile');
    const isLocalMobileWebOnly = isLocalActiveDev && isMobileUa && !hasNativeVolBridge;
    const canControlVol = activeDev.supports_volume !== false && !isLocalMobileWebOnly;

    // Keep local Web Playback SDK at 100% gain whenever hardware buttons or native OS bridge own volume (prevents dual volume!)
    if (isLocalActiveDev && (isLocalMobileWebOnly || hasNativeVolBridge) && typeof webPlayer !== 'undefined' && webPlayer && typeof webPlayer.setVolume === 'function') {
      try { webPlayer.setVolume(1.0); } catch (_) {}
    }

    let initVol = typeof activeDev.volume_percent === 'number' ? activeDev.volume_percent : 50;
    if (!isLocalActiveDev && (__remoteVolInFlight || Date.now() < __remoteVolLockUntil)) {
      initVol = __lastKnownRemoteVolPct;
    }
    if (isLocalActiveDev && nativeVolGet) {
      try {
        const hwVol = Number(nativeVolGet());
        if (Number.isFinite(hwVol) && hwVol >= 0 && hwVol <= 100) initVol = hwVol;
      } catch (_) {}
    }

    if (canControlVol) {
      initVol = Math.max(0, Math.min(100, Math.round(initVol)));
      const ratio = (initVol / 100).toFixed(4);
      html += `
        <div class="devices-volume-card" id="devicesVolumeCard" data-device-id="${activeDev.id}">
          <svg class="devices-vol-icon" width="16" height="16" aria-hidden="true"><use href="#sf-volume-low"></use></svg>
          <div class="lg-slider-control devices-vol-slider" id="devicesVolSliderControl" style="--lg-slider-ratio: ${ratio};">
            <div class="lg-slider-track" aria-hidden="true">
              <div class="lg-slider-fill"></div>
            </div>
            <div class="lg-slider-thumb" id="devicesVolThumb" aria-hidden="true"></div>
            <input type="range" class="lg-slider-native" id="devicesVolSlider" min="0" max="100" step="1" value="${initVol}"
              aria-label="Volumen de ${escapeHtml(activeDev.name)}" />
          </div>
          <svg class="devices-vol-icon" width="18" height="18" aria-hidden="true"><use href="#sf-volume-high"></use></svg>
        </div>
      `;
    }
  }

  // 2. Section Heading: iOS 26 HIG Sentence Case ("Altavoces y TV")
  if (otherDevs.length > 0) {
    html += `
      <div class="devices-section-heading">Altavoces y TV</div>
      <div class="devices-other-list">
    `;
    otherDevs.forEach(d => {
      const icon = getDeviceTypeSvg(d.type);
      const label = getDeviceTypeLabel(d.type);
      html += `
        <div class="device-other-row" data-device-id="${d.id}" data-device-name="${escapeHtml(d.name)}" role="button" tabindex="0">
          <div class="device-other-left">
            <div class="device-other-icon">
              ${icon}
            </div>
            <div class="device-other-meta">
              <div class="device-other-name">${escapeHtml(d.name)}</div>
              <div class="device-other-sub">${label}</div>
            </div>
          </div>
          <div class="device-other-right">
            <span class="device-radio-ring" aria-hidden="true"></span>
          </div>
        </div>
      `;
    });
    html += `</div>`;
  }

  container.innerHTML = html;

  // Bind Reusable Liquid Glass Volume Slider inside Devices Sheet (pure GPU thumb + throttled API PUT)
  const volSlider = container.querySelector('#devicesVolSlider');
  const volControl = container.querySelector('#devicesVolSliderControl');
  const volThumb = container.querySelector('#devicesVolThumb');
  if (volSlider && volControl && activeDev) {
    let cachedTravel = 0;
    let sendTimer = null;
    let pendingVol = null;

    const syncThumb = (pct, forceMeasure = false) => {
      const clamped = Math.max(0, Math.min(100, parseInt(pct, 10) || 0));
      const r = clamped / 100;
      if (forceMeasure || cachedTravel <= 0) {
        const tw = (volThumb && volThumb.offsetWidth) || 34;
        cachedTravel = Math.max(0, (volControl.clientWidth || 0) - tw);
      }
      volControl.style.setProperty('--lg-slider-ratio', r.toFixed(4));
      volControl.style.setProperty('--lg-thumb-x', `${(r * cachedTravel).toFixed(2)}px`);
    };

    const commitVolume = (pct) => {
      clearTimeout(sendTimer);
      sendTimer = null;
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      const isLocalTarget = Boolean(
        (webPlayerDeviceId && activeDev.id === webPlayerDeviceId) ||
        (spotifyAuth.engineDeviceId && activeDev.id === spotifyAuth.engineDeviceId)
      );
      if (isLocalTarget && nativeVolSet) {
        // Control OS hardware volume directly (AudioManager.STREAM_MUSIC) — never touch SDK software gain!
        try { nativeVolSet(clamped); } catch (_) {}
        return;
      }
      if (typeof webPlayer !== 'undefined' && webPlayer && webPlayerDeviceId && activeDev.id === webPlayerDeviceId && typeof webPlayer.setVolume === 'function') {
        try { webPlayer.setVolume(clamped / 100); } catch (_) {}
      }
      if (spotifyAuth && spotifyAuth.accessToken && typeof spotifyFetch === 'function') {
        scheduleRemoteVolumePut(clamped, activeDev.id);
        if (typeof syncNativeRemoteVolumeState === 'function') {
          syncNativeRemoteVolumeState({ id: activeDev.id, volume_percent: clamped }, true);
        }
      }
    };

    volControl._syncVolumeFromExternal = (pct) => {
      if (volControl.classList.contains('is-dragging')) return;
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      volSlider.value = String(clamped);
      syncThumb(clamped, false);
    };

    requestAnimationFrame(() => syncThumb(volSlider.value, true));

    const setVolDrag = (on) => {
      volControl.classList.toggle('is-dragging', on);
      if (on) syncThumb(volSlider.value, true);
      else if (pendingVol !== null) {
        commitVolume(pendingVol);
        pendingVol = null;
      }
    };

    volSlider.addEventListener('pointerdown', () => setVolDrag(true), { passive: true });
    volSlider.addEventListener('pointerup', () => setVolDrag(false), { passive: true });
    volSlider.addEventListener('pointercancel', () => setVolDrag(false), { passive: true });
    volSlider.addEventListener('blur', () => setVolDrag(false));
    volSlider.addEventListener('input', () => {
      const v = parseInt(volSlider.value, 10);
      pendingVol = v;
      syncThumb(v, false);
      if (!sendTimer) {
        sendTimer = setTimeout(() => {
          sendTimer = null;
          if (pendingVol !== null) commitVolume(pendingVol);
        }, 150);
      }
    });
    volSlider.addEventListener('change', () => {
      const v = parseInt(volSlider.value, 10);
      pendingVol = null;
      syncThumb(v, false);
      commitVolume(v);
    });
  }

  // Click handler on other devices
  container.querySelectorAll('.device-other-row').forEach(row => {
    row.addEventListener('click', async () => {
      const devId = row.getAttribute('data-device-id');
      const devName = row.getAttribute('data-device-name');
      if (!devId) return;

      row.classList.add('switching');
      if (typeof showToast === 'function') showToast(`Cambiando audio a ${devName}...`, true);
      const ok = await transferPlaybackToDevice(devId, true);
      if (ok) {
        state.userSelectedDeviceId = devId;
        if (typeof showToast === 'function') showToast(`Reproduciendo en ${devName}`, true);
        spotifyAuth.activeDeviceName = devName;
        updateActiveDeviceBadgeUI({ id: devId, name: devName, is_active: true });
        if (typeof syncNativeRemoteVolumeState === 'function') {
          syncNativeRemoteVolumeState({ id: devId }, true);
        }
        setTimeout(async () => {
          const freshDevs = await fetchAvailableDevices();
          renderDevicesList(freshDevs);
          setTimeout(closeDevicesModal, 450);
        }, 500);
      } else {
        row.classList.remove('switching');
      }
    });
  });
}

window.updateActiveDeviceBadgeUI = updateActiveDeviceBadgeUI;
window.closeDevicesModal = closeDevicesModal;

let __lastNativeRemoteVolState = { isRemote: null, pct: null };
let __lastKnownRemoteVolPct = 50;
let __remoteVolCommitTimer = null;
let __remoteVolLockUntil = 0;
let __remoteVolInFlight = false;
let __remoteVolPending = null; // { pct, deviceId }
let __remoteVolLastSentKey = '';

async function flushRemoteVolumePutQueue() {
  if (__remoteVolInFlight || !__remoteVolPending) return;
  if (!spotifyAuth || !spotifyAuth.accessToken || typeof spotifyFetch !== 'function') {
    __remoteVolPending = null;
    return;
  }
  const job = __remoteVolPending;
  __remoteVolPending = null;
  const targetId = job.deviceId || spotifyAuth.activeDeviceId || '';
  const dedupeKey = `${targetId}:${job.pct}`;
  if (dedupeKey === __remoteVolLastSentKey) {
    return;
  }
  __remoteVolInFlight = true;
  __remoteVolLockUntil = Math.max(__remoteVolLockUntil, Date.now() + 4500);
  try {
    const q = targetId ? `&device_id=${encodeURIComponent(targetId)}` : '';
    const res = await spotifyFetch(`/me/player/volume?volume_percent=${job.pct}${q}`, { method: 'PUT' });
    if (res && !res.error) {
      __remoteVolLastSentKey = dedupeKey;
    }
    __remoteVolLockUntil = Math.max(__remoteVolLockUntil, Date.now() + 3500);
  } catch (_) {
  } finally {
    __remoteVolInFlight = false;
    if (__remoteVolPending) {
      flushRemoteVolumePutQueue();
    }
  }
}

function scheduleRemoteVolumePut(pct, deviceIdOverride = '') {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  const targetId = deviceIdOverride || spotifyAuth.activeDeviceId || '';
  __lastKnownRemoteVolPct = clamped;
  __remoteVolLockUntil = Date.now() + 4500;
  if (`${targetId}:${clamped}` === __remoteVolLastSentKey && !__remoteVolInFlight) {
    return;
  }
  __remoteVolPending = { pct: clamped, deviceId: targetId };
  if (__remoteVolInFlight) return;
  clearTimeout(__remoteVolCommitTimer);
  __remoteVolCommitTimer = setTimeout(() => {
    __remoteVolCommitTimer = null;
    flushRemoteVolumePutQueue();
  }, 140);
}

function isExternalConnectDeviceActive(devIdOverride) {
  const id = String(devIdOverride || spotifyAuth.activeDeviceId || '').trim();
  const localEngineId = String(spotifyAuth.engineDeviceId || '').trim();
  const localWebId = String(webPlayerDeviceId || '').trim();
  if (!id) return false;
  if (localEngineId && id === localEngineId) return false;
  if (localWebId && id === localWebId) return false;
  return Boolean(localEngineId || localWebId);
}

function syncNativeRemoteVolumeState(deviceObj, force = false) {
  const devId = (deviceObj && deviceObj.id) ? deviceObj.id : spotifyAuth.activeDeviceId;
  const isRemote = isExternalConnectDeviceActive(devId);
  if (deviceObj && typeof deviceObj.volume_percent === 'number' && Number.isFinite(deviceObj.volume_percent)) {
    const reported = Math.max(0, Math.min(100, Math.round(deviceObj.volume_percent)));
    if (force) {
      __lastKnownRemoteVolPct = reported;
    } else if (!__remoteVolInFlight && Date.now() >= __remoteVolLockUntil) {
      __lastKnownRemoteVolPct = reported;
      __remoteVolLastSentKey = `${devId || ''}:${reported}`;
    } else if (!__remoteVolInFlight && Math.abs(reported - __lastKnownRemoteVolPct) <= 2) {
      // Poll caught up to our requested volume -> release lock early
      __remoteVolLockUntil = 0;
      __lastKnownRemoteVolPct = reported;
    }
  }
  const pct = __lastKnownRemoteVolPct;
  if (!force && __lastNativeRemoteVolState.isRemote === isRemote && __lastNativeRemoteVolState.pct === pct) {
    return;
  }
  __lastNativeRemoteVolState = { isRemote, pct };
  try {
    if (window.SpotiEchoNative && typeof window.SpotiEchoNative.setRemoteVolumeState === 'function') {
      window.SpotiEchoNative.setRemoteVolumeState(isRemote, pct);
    }
  } catch (_) { }
}
window.syncNativeRemoteVolumeState = syncNativeRemoteVolumeState;

function syncActiveDeviceVolumeUI(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return;
  const volControl = document.getElementById('devicesVolSliderControl');
  if (volControl && typeof volControl._syncVolumeFromExternal === 'function') {
    volControl._syncVolumeFromExternal(n);
  }
}
window.syncActiveDeviceVolumeUI = syncActiveDeviceVolumeUI;

// Standard native bridge callback when Android hardware +/- volume keys change local STREAM_MUSIC
window.onNativeVolumeChanged = function onNativeVolumeChanged(pct) {
  if (isExternalConnectDeviceActive()) return; // Do not overwrite remote speaker slider with local phone volume
  syncActiveDeviceVolumeUI(pct);
};

// Native bridge callback when Android MediaSession VolumeProviderCompat or Devices modal +/- keys adjust remote Connect speaker
window.onNativeRemoteVolumeRequested = function onNativeRemoteVolumeRequested(pct) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  __lastKnownRemoteVolPct = clamped;
  __lastNativeRemoteVolState = { isRemote: true, pct: clamped };
  syncActiveDeviceVolumeUI(clamped);
  scheduleRemoteVolumePut(clamped);
};

// Real-time 0ms native event bridge from Android ARM64 librespot (--onevent)
// Keeps UI, scrubber, lyrics, play/pause, shuffle/repeat & queue instantly synced without HTTP polling lag.
window.onNativeLibrespotEvent = function onNativeLibrespotEvent(evt) {
  if (!evt || typeof evt !== 'object') return;
  const kind = String(evt.event || '');
  if (!kind) return;

  // Never let trailing local librespot events overwrite track/play/pause state while an external Connect device is active
  const externalActiveOrTransferring = Boolean(
    isExternalConnectDeviceActive() ||
    (window.__transferringToExternalUntil && Date.now() < window.__transferringToExternalUntil)
  );
  if (externalActiveOrTransferring && kind !== 'native_error' && kind !== 'canvas') {
    if (typeof logAppEvent === 'function' && (kind === 'track_changed' || kind === 'playing' || kind === 'paused')) {
      logAppEvent('NATIVE', `librespot:${kind} ignorado (dispositivo externo activo)`);
    }
    return;
  }

  if (typeof logAppEvent === 'function' && (kind === 'track_changed' || kind === 'playing' || kind === 'paused')) {
    logAppEvent('NATIVE', `librespot:${kind} ${evt.name || evt.trackId || ''}`, {
      posMs: evt.positionMs || 0,
      kbps: evt.bitrate || 0
    });
  }

  if (kind === 'ttfa') {
    const nativeMs = Number(evt.positionMs) || 0;
    const tapAt = Number(window.__ttfaTapAtMs) || 0;
    const ipcAt = Number(window.__ttfaIpcAtMs) || 0;
    const jsMs = (tapAt > 0 && ipcAt >= tapAt && (ipcAt - tapAt) < 15000) ? Math.round(ipcAt - tapAt) : -1;
    const totalMs = jsMs >= 0 ? (jsMs + nativeMs) : nativeMs;
    if (typeof logAppEvent === 'function') {
      const jsPart = jsMs >= 0 ? `total=${totalMs}ms js=${jsMs}ms ` : '';
      logAppEvent('TTFA', `${jsPart}${evt.name || ''}`);
    }
    // First real PCM bytes just hit AudioTrack -> exit loading state immediately (saves ~590ms spinner lag!)
    clearTimeout(window.__pcmStallRecoveryTimer);
    if (state.isPlaying && !state.pcmFlowing) {
      state.pcmFlowing = true;
      if (typeof setPlaybackUIState === 'function') setPlaybackUIState('playing', 'ttfa_pcm_flowing');
      if (typeof updatePlayPauseIcons === 'function') updatePlayPauseIcons();
      if (typeof flushAudioPriorityDeferredWork === 'function') flushAudioPriorityDeferredWork('pcm_flowing');
      if (typeof window.wakeRenderLoop === 'function') window.wakeRenderLoop();
    }
    return;
  }

  if (kind === 'loading') {
    if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(true);
    return;
  }

  if (kind === 'native_error') {
    const errCode = String(evt.code || '');
    if (errCode === 'connection_lost' || errCode === 'librespot_error' || errCode === 'session_disconnected') {
      window.__nativeEngineSessionReset = true;
    }
    if (typeof logAppEvent === 'function') {
      logAppEvent('NATIVE_ERR', `${evt.code || 'error'}: ${evt.message || ''}`, { trackId: evt.trackId || '' }, { persist: true });
    }
    return;
  }

  if (kind === 'canvas') {
    if (typeof MotionArtwork !== 'undefined' && typeof MotionArtwork.registerSpotifyCanvas === 'function') {
      MotionArtwork.registerSpotifyCanvas(evt.trackId || '', evt.canvasUrl || '');
    }
    return;
  }

  if (kind === 'track_changed') {
    clearTimeout(window.__nativeEndOfTrackTimer);
    window.__nativeEndOfTrackTimer = null;
    window.__nativeEngineSessionReset = false;
    window.__lastNativePlayingAt = Date.now();
    const trkId = String(evt.trackId || '').trim();
    if (trkId && window.__awaitingNativeTrackId) {
      window.__awaitingNativeTrackId = '';
    }
    if (trkId && evt.canvasUrl && typeof MotionArtwork !== 'undefined' && typeof MotionArtwork.registerSpotifyCanvas === 'function') {
      MotionArtwork.registerSpotifyCanvas(trkId, evt.canvasUrl);
    }
    const durSec = Math.max(0, Math.round((Number(evt.durationMs) || 0) / 1000));
    const curTid = cleanTrackId(state.playingTrackId || state.playingTrackUri);
    const isSameTrack = Boolean(trkId && curTid && trkId === curTid);
    const evtPosSec = Math.max(0, (Number(evt.positionMs) || 0) / 1000);
    // When resuming the SAME track while actively playing (session reset / LOAD_TRACKS(position_ms > 0)),
    // librespot emits track_changed with posMs=0 before seeking to position_ms -> preserve currentTimeSec!
    const preservedPosSec = (isSameTrack && state.isPlaying && evtPosSec < 0.5 && (state.currentTimeSec || 0) > 0.5)
      ? state.currentTimeSec
      : evtPosSec;
    state.pcmFlowing = false;
    state.currentTimeSec = preservedPosSec;
    if (typeof setPlaybackUIState === 'function') setPlaybackUIState('loading', 'librespot_track_changed');

    if (trkId && evt.name) {
      const nativeItem = {
        id: trkId,
        uri: `spotify:track:${trkId}`,
        name: evt.name,
        title: evt.name,
        artist: evt.artist || 'Spotify',
        artists: String(evt.artist || '').split(',').map(s => s.trim()).filter(Boolean).map(name => ({ name })),
        album: evt.album || '',
        cover: evt.cover || '',
        thumb: evt.cover || '',
        duration: durSec || 210
      };
      reconcileIncomingPlaybackState(nativeItem, preservedPosSec, true, 'librespot');
    } else if (trkId && trkId !== cleanTrackId(state.playingTrackId)) {
      if (typeof pollSpotifyCurrentPlayback === 'function') {
        pollSpotifyCurrentPlayback();
      }
    }

    if (trkId && typeof checkIfTrackLiked === 'function') {
      checkIfTrackLiked(trkId);
    }
    // Keep autoplay session index synced when librespot advances natively through queued radio tracks
    if (trkId && state.isAutoplayQueue && Array.isArray(state.autoplaySessionTracks) && state.autoplaySessionTracks.length > 0) {
      const matchedAutoIdx = state.autoplaySessionTracks.findIndex(t => t && cleanTrackId(t.id || t.uri) === trkId);
      if (matchedAutoIdx >= 0) {
        state.autoplaySessionIndex = matchedAutoIdx;
        const remaining = state.autoplaySessionTracks.slice(matchedAutoIdx + 1);
        state.liveQueueTracks = remaining;
        state.contextUpcomingTracks = remaining;
        if (state.nowPlayingMode === 'queue' && typeof renderQueuePanelUI === 'function') {
          renderQueuePanelUI();
        }
        if (remaining.length < 5 && typeof replenishAutoplayQueue === 'function') {
          replenishAutoplayQueue();
        }
      }
    } else if (trkId && Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0) {
      // Optimistically advance in-memory queue in 0ms when the next track matches
      const firstQ = state.liveQueueTracks[0];
      if (firstQ && cleanTrackId(firstQ.id || firstQ.uri) === trkId) {
        state.liveQueueTracks = state.liveQueueTracks.slice(1);
        if (state.nowPlayingMode === 'queue' && typeof renderQueuePanelUI === 'function') {
          renderQueuePanelUI();
        }
      }
    }
    if (typeof fetchAndRenderQueueForCurrentTrack === 'function') {
      lastFetchedQueueTrackId = '';
      clearTimeout(window.__nativeQueueRefreshTimer);
      window.__nativeQueueRefreshTimer = setTimeout(() => {
        fetchAndRenderQueueForCurrentTrack(null, { force: true });
      }, 1100);
    }
    return;
  }

  if (kind === 'playing') {
    window.__nativeEngineSessionReset = false;
    window.__lastNativePlayingAt = Date.now();
    const playingTid = String(evt.trackId || '').trim();
    if (!window.__awaitingNativeTrackId || !playingTid || playingTid === window.__awaitingNativeTrackId) {
      window.__awaitingNativeTrackId = '';
    }
    const posSec = Math.max(0, (Number(evt.positionMs) || 0) / 1000);
    state.isPlaying = true;
    let hwFlowingNow = true;
    if (typeof hasActiveHardwareClock === 'function' && hasActiveHardwareClock() && typeof getNativeAudioClockJson === 'function') {
      try {
        const raw = getNativeAudioClockJson();
        const hw = raw ? JSON.parse(raw) : null;
        if (hw) hwFlowingNow = Boolean(hw.flowing);
      } catch (_) { }
    }
    state.pcmFlowing = hwFlowingNow;
    if (typeof setPlaybackUIState === 'function') {
      setPlaybackUIState(hwFlowingNow ? 'playing' : 'loading', hwFlowingNow ? 'librespot_playing' : 'librespot_playing_wait_pcm');
    }
    if (!hwFlowingNow && typeof sendNativeEngineCommand === 'function') {
      clearTimeout(window.__pcmStallRecoveryTimer);
      const stallTrackId = playingTid || state.playingTrackId || '';
      window.__pcmStallRecoveryTimer = setTimeout(() => {
        if (!state.isPlaying || state.pcmFlowing) return;
        if (stallTrackId && state.playingTrackId && state.playingTrackId !== stallTrackId) return;
        if (typeof NetworkPolicy !== 'undefined' && NetworkPolicy.isOffline()) return;
        const now = Date.now();
        if (now - (window.__lastPcmStallRecoveryAt || 0) < 15000) return;
        window.__lastPcmStallRecoveryAt = now;
        if (typeof logAppEvent === 'function') {
          logAppEvent('PLAY_SLOW', `PCM stall >5.5s tras librespot:playing -> recuperando audio`, {
            trk: (state.playingTrackName || '').slice(0, 24),
            pos: Number((state.currentTimeSec || 0).toFixed(1))
          });
        }
        try { sendNativeEngineCommand('PLAY'); } catch (_) { }
      }, 5500);
    } else if (hwFlowingNow) {
      clearTimeout(window.__pcmStallRecoveryTimer);
    }
    if (Math.abs(posSec - (state.currentTimeSec || 0)) > 0.45 && (hwFlowingNow || posSec > 0.5)) {
      state.currentTimeSec = posSec;
    }
    if (state.lyricsManualScrolling && typeof exitLyricsManualScroll === 'function') {
      exitLyricsManualScroll({ animate: true });
    }
    if (typeof updatePlayPauseIcons === 'function') updatePlayPauseIcons();
    if (typeof updateScrubberAndLyricsUI === 'function') updateScrubberAndLyricsUI(false);
    if (typeof window.wakeRenderLoop === 'function') window.wakeRenderLoop();
    return;
  }

  if (kind === 'paused' || kind === 'stopped') {
    const posSec = Math.max(0, (Number(evt.positionMs) || 0) / 1000);
    const wasFlowing = Boolean(state.pcmFlowing);
    state.isPlaying = false;
    state.pcmFlowing = false;
    if (posSec > 0 || (posSec === 0 && !wasFlowing && kind === 'paused')) {
      state.currentTimeSec = posSec;
    }
    if (typeof updatePlayPauseIcons === 'function') updatePlayPauseIcons();
    if (typeof updateScrubberAndLyricsUI === 'function') updateScrubberAndLyricsUI(false);
    return;
  }

  if (kind === 'end_of_track') {
    const endedTid = String(evt.trackId || '').trim() || cleanTrackId(state.playingTrackId || state.playingTrackUri);
    const isExternalActive = Boolean(
      spotifyAuth.activeDeviceId &&
      spotifyAuth.engineDeviceId &&
      spotifyAuth.activeDeviceId !== spotifyAuth.engineDeviceId
    );
    const shouldAutoAdvance = Boolean(
      !isExternalActive &&
      (state.isAutoplayQueue || state.hasCustomReorderedQueue || (state.isLocalContextQueue && state.singleTrackPlayback)) &&
      Array.isArray(state.liveQueueTracks) &&
      state.liveQueueTracks.length > 0 &&
      typeof skipNextTrack === 'function'
    );
    if (shouldAutoAdvance) {
      const endedAtMs = Date.now();
      clearTimeout(window.__nativeEndOfTrackTimer);
      window.__nativeEndOfTrackTimer = setTimeout(() => {
        window.__nativeEndOfTrackTimer = null;
        // Ignore stale timers frozen by Android Doze that wake up minutes later on foreground resume
        if ((Date.now() - endedAtMs) > 4000) return;
        if (spotifyAuth.activeDeviceId && spotifyAuth.engineDeviceId && spotifyAuth.activeDeviceId !== spotifyAuth.engineDeviceId) return;
        const curTidNow = cleanTrackId(state.playingTrackId || state.playingTrackUri);
        if (endedTid && curTidNow && curTidNow !== endedTid) return; // librespot already advanced natively
        if (Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0 && typeof skipNextTrack === 'function') {
          if (typeof logAppEvent === 'function') {
            logAppEvent('PLAY', 'end_of_track -> auto-avanzando cola local/radio', { trk: endedTid, qLen: state.liveQueueTracks.length });
          }
          skipNextTrack();
        }
      }, 380);
    }
    return;
  }

  if (kind === 'seeked' || kind === 'position_correction') {
    const posSec = Math.max(0, (Number(evt.positionMs) || 0) / 1000);
    state.currentTimeSec = posSec;
    if (state.isPlaying) state.pcmFlowing = true;
    if (state.lyricsManualScrolling && typeof exitLyricsManualScroll === 'function') {
      exitLyricsManualScroll({ skipSnapBack: true });
    }
    if (typeof updateScrubberAndLyricsUI === 'function') updateScrubberAndLyricsUI(true);
    if (typeof window.wakeRenderLoop === 'function') window.wakeRenderLoop();
    return;
  }

  if (kind === 'shuffle_changed' && evt.shuffle !== '') {
    spotifyAuth.shuffleState = (evt.shuffle === 'true' || evt.shuffle === '1');
    if (typeof updateShuffleRepeatUI === 'function') updateShuffleRepeatUI();
    return;
  }

  if (kind === 'repeat_changed') {
    if (evt.repeatTrack === 'true' || evt.repeatTrack === '1') {
      spotifyAuth.repeatState = 'track';
    } else if (evt.repeat === 'true' || evt.repeat === '1') {
      spotifyAuth.repeatState = 'context';
    } else {
      spotifyAuth.repeatState = 'off';
    }
    if (typeof updateShuffleRepeatUI === 'function') updateShuffleRepeatUI();
  }
};

if (spotifyAuth.activeDeviceName) {
  updateActiveDeviceBadgeUI({
    id: spotifyAuth.activeDeviceId,
    name: spotifyAuth.activeDeviceName,
    type: spotifyAuth.activeDeviceType || 'Computer',
    is_active: true
  });
}

// --------------------------------------------------------------------------
// APPLE MUSIC SING — UNIFIED MORPHING CAPSULE & EXACT iOS GESTURE BEHAVIOR
// --------------------------------------------------------------------------
const karaokeUiState = {
  supported: false,
  enabled: false,
  vocalLevel: 0.0,
  modelReady: false,
  downloading: false,
  progress: 0,
  activeEngine: 'off',
  rtf: 0,
  sliderOpen: false,
  sliderTimer: null,
  isDragging: false,
  lastHapticBucket: -1
};

// Apple Music Sing capsule never empties to 0%: the white fill rests at a ~28% visual floor
// (~46px of the 166px capsule) so the dark mic icon always sits cleanly on white and mirrors iOS Sing.
const SING_VISUAL_MIN_RATIO = 0.28;

function karaokeLevelToVisualPct(level) {
  const clamped = Math.max(0, Math.min(1, Number(level) || 0));
  return Math.round((SING_VISUAL_MIN_RATIO + clamped * (1 - SING_VISUAL_MIN_RATIO)) * 100);
}

function isNativeKaraokeBridgeAvailable() {
  return Boolean(
    typeof window !== 'undefined' &&
    window.SpotiEchoNative &&
    typeof window.SpotiEchoNative.isKaraokeSupported === 'function' &&
    window.SpotiEchoNative.isKaraokeSupported()
  );
}

function collapseKaraokeSlider() {
  if (karaokeUiState.sliderTimer) {
    clearTimeout(karaokeUiState.sliderTimer);
    karaokeUiState.sliderTimer = null;
  }
  if (!karaokeUiState.sliderOpen) return;
  karaokeUiState.sliderOpen = false;
  const ctrl = document.getElementById('npSingControl');
  if (ctrl) ctrl.classList.remove('slider-open', 'is-dragging');
}

function scheduleKaraokeSliderAutoHide() {
  if (karaokeUiState.sliderTimer) {
    clearTimeout(karaokeUiState.sliderTimer);
    karaokeUiState.sliderTimer = null;
  }
  if (!karaokeUiState.sliderOpen || karaokeUiState.isDragging) return;
  karaokeUiState.sliderTimer = setTimeout(() => {
    karaokeUiState.sliderTimer = null;
    if (karaokeUiState.isDragging) return;
    collapseKaraokeSlider();
  }, 3800);
}

function updateKaraokeSingUI() {
  const ctrl = document.getElementById('npSingControl');
  const fill = document.getElementById('npSingFill');
  if (!ctrl) return;

  karaokeUiState.supported = isNativeKaraokeBridgeAvailable();
  const isLyricsMode = state.nowPlayingMode === 'lyrics';
  const showControl = Boolean(karaokeUiState.supported && isLyricsMode);

  ctrl.classList.toggle('hidden', !showControl);
  const translateVisible = Boolean(npToggleTranslateBtn && !npToggleTranslateBtn.classList.contains('hidden'));
  ctrl.classList.toggle('has-translate-below', translateVisible);
  ctrl.classList.toggle('active', Boolean(karaokeUiState.enabled));
  ctrl.classList.toggle('is-loading', Boolean(karaokeUiState.enabled && karaokeUiState.downloading));
  ctrl.classList.toggle('slider-open', Boolean(showControl && karaokeUiState.enabled && karaokeUiState.sliderOpen));
  ctrl.classList.toggle('is-dragging', Boolean(karaokeUiState.isDragging));
  ctrl.setAttribute('aria-pressed', karaokeUiState.enabled ? 'true' : 'false');

  const clamped = Math.max(0, Math.min(1, karaokeUiState.vocalLevel));
  const visualPct = karaokeLevelToVisualPct(clamped);
  if (fill) fill.style.height = `${visualPct}%`;
  ctrl.setAttribute('aria-valuenow', String(Math.round(clamped * 100)));
}

function applyKaraokeVocalLevel(level, fromUserDrag = false) {
  const clamped = Math.max(0, Math.min(1, Number(level) || 0));
  karaokeUiState.vocalLevel = clamped;
  if (isNativeKaraokeBridgeAvailable() && typeof window.SpotiEchoNative.setKaraokeVocalLevel === 'function') {
    try { window.SpotiEchoNative.setKaraokeVocalLevel(clamped); } catch (_) { }
  }
  const pct = Math.round(clamped * 100);
  const visualPct = karaokeLevelToVisualPct(clamped);
  const ctrl = document.getElementById('npSingControl');
  const fill = document.getElementById('npSingFill');
  if (fill) fill.style.height = `${visualPct}%`;
  if (ctrl) ctrl.setAttribute('aria-valuenow', String(pct));

  if (fromUserDrag && typeof Haptics !== 'undefined') {
    const bucket = pct === 0 ? 0 : (pct === 100 ? 2 : -1);
    if (bucket !== -1 && bucket !== karaokeUiState.lastHapticBucket) {
      karaokeUiState.lastHapticBucket = bucket;
      try { Haptics.light(); } catch (_) { }
    } else if (bucket === -1) {
      karaokeUiState.lastHapticBucket = -1;
    }
  }
}

function checkKaraokeExternalBlocked() {
  const playingOnExternal = Boolean(
    spotifyAuth.activeDeviceId &&
    typeof isLocalNativeEngineDirectReady === 'function' &&
    !isLocalNativeEngineDirectReady()
  );
  if (playingOnExternal) {
    if (typeof showToast === 'function') showToast('Karaoke solo funciona cuando el audio suena en este teléfono');
    return true;
  }
  return false;
}

function enableKaraokeSing(openSlider = true) {
  if (!isNativeKaraokeBridgeAvailable()) {
    if (typeof showToast === 'function') showToast('Karaoke IA requiere la app Android actualizada');
    return false;
  }
  if (!karaokeUiState.enabled && checkKaraokeExternalBlocked()) return false;

  const wasEnabled = karaokeUiState.enabled;
  karaokeUiState.enabled = true;
  if (openSlider) karaokeUiState.sliderOpen = true;
  if (!wasEnabled) {
    // Match Apple Music Sing: activating Sing always jumps directly to the minimum vocal level
    karaokeUiState.vocalLevel = 0.0;
  }
  try {
    window.SpotiEchoNative.setKaraokeEnabled(true, karaokeUiState.vocalLevel);
  } catch (_) { }
  if (!karaokeUiState.modelReady && !karaokeUiState.downloading && typeof showToast === 'function') {
    showToast('Preparando Karaoke IA…');
  }
  updateKaraokeSingUI();
  if (openSlider) scheduleKaraokeSliderAutoHide();
  return true;
}

function disableKaraokeSing() {
  karaokeUiState.enabled = false;
  karaokeUiState.sliderOpen = false;
  karaokeUiState.isDragging = false;
  if (karaokeUiState.sliderTimer) {
    clearTimeout(karaokeUiState.sliderTimer);
    karaokeUiState.sliderTimer = null;
  }
  try {
    if (isNativeKaraokeBridgeAvailable()) {
      window.SpotiEchoNative.setKaraokeEnabled(false, karaokeUiState.vocalLevel);
    }
  } catch (_) { }
  updateKaraokeSingUI();
}

window.onNativeKaraokeEvent = function (payload) {
  if (!payload || typeof payload !== 'object') return;
  if (typeof payload.enabled === 'boolean') karaokeUiState.enabled = payload.enabled;
  if (typeof payload.vocalLevel === 'number' && !karaokeUiState.isDragging) {
    karaokeUiState.vocalLevel = payload.vocalLevel;
  }
  if (typeof payload.modelReady === 'boolean') karaokeUiState.modelReady = payload.modelReady;
  if (typeof payload.downloading === 'boolean') karaokeUiState.downloading = payload.downloading;
  if (typeof payload.progress === 'number') karaokeUiState.progress = payload.progress;
  if (typeof payload.activeEngine === 'string') karaokeUiState.activeEngine = payload.activeEngine;
  if (typeof payload.rtf === 'number') karaokeUiState.rtf = payload.rtf;

  if (payload.event === 'download_error' && typeof showToast === 'function') {
    showToast('Sin red para modelo IA — usando Karaoke DSP');
  }
  updateKaraokeSingUI();
};

(function initKaraokeSingControls() {
  const ctrl = document.getElementById('npSingControl');
  if (!ctrl) return;

  let gestureActive = false;
  let startY = 0;
  let startLevel = 0.0;
  let movedEnough = false;
  let holdTimer = null;
  let wasExpandedOnStart = false;
  let rectAtStart = null;
  const CAPSULE_HEIGHT_PX = 166;

  const clearHoldTimer = () => {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
  };

  const clientYToLevel = (clientY, rect) => {
    const raw = 1 - ((clientY - rect.top) / rect.height);
    return Math.max(0, Math.min(1, (raw - SING_VISUAL_MIN_RATIO) / (1 - SING_VISUAL_MIN_RATIO)));
  };

  const scrubFromClientY = (clientY) => {
    if (wasExpandedOnStart && rectAtStart && rectAtStart.height >= 100) {
      applyKaraokeVocalLevel(clientYToLevel(clientY, rectAtStart), true);
    } else {
      // Smooth relative drag when expanding directly from collapsed mic button (exact Apple Music hold-and-drag)
      const deltaPx = startY - clientY;
      const trackPx = CAPSULE_HEIGHT_PX * (1 - SING_VISUAL_MIN_RATIO);
      const ratio = startLevel + (deltaPx / trackPx);
      applyKaraokeVocalLevel(ratio, true);
    }
  };

  const onPressStart = (clientY) => {
    gestureActive = true;
    movedEnough = false;
    startY = clientY;
    startLevel = karaokeUiState.vocalLevel;
    wasExpandedOnStart = karaokeUiState.enabled && karaokeUiState.sliderOpen;
    rectAtStart = ctrl.getBoundingClientRect();
    if (karaokeUiState.sliderTimer) {
      clearTimeout(karaokeUiState.sliderTimer);
      karaokeUiState.sliderTimer = null;
    }
    clearHoldTimer();
    if (!wasExpandedOnStart) {
      holdTimer = setTimeout(() => {
        holdTimer = null;
        if (!gestureActive) return;
        if (enableKaraokeSing(true)) {
          startLevel = karaokeUiState.vocalLevel;
          karaokeUiState.isDragging = true;
          movedEnough = true;
          ctrl.classList.add('is-dragging');
          if (typeof Haptics !== 'undefined') { try { Haptics.light(); } catch (_) { } }
        }
      }, 190);
    }
  };

  const onPressMove = (clientY) => {
    if (!gestureActive) return;
    const dy = Math.abs(clientY - startY);
    if (!movedEnough && dy >= 6) {
      clearHoldTimer();
      movedEnough = true;
      if (!karaokeUiState.enabled || !karaokeUiState.sliderOpen) {
        if (!enableKaraokeSing(true)) {
          gestureActive = false;
          return;
        }
        startLevel = karaokeUiState.vocalLevel;
      }
      karaokeUiState.isDragging = true;
      ctrl.classList.add('is-dragging');
    }
    if (movedEnough) {
      scrubFromClientY(clientY);
    }
  };

  const onPressEnd = (clientY) => {
    if (!gestureActive) return;
    gestureActive = false;
    clearHoldTimer();

    if (movedEnough) {
      karaokeUiState.isDragging = false;
      ctrl.classList.remove('is-dragging');
      scheduleKaraokeSliderAutoHide();
      return;
    }

    // Pure tap (no drag)
    if (typeof Haptics !== 'undefined') { try { Haptics.medium(); } catch (_) { } }

    if (!karaokeUiState.enabled) {
      enableKaraokeSing(true);
      return;
    }

    if (!wasExpandedOnStart) {
      // Exact Apple Music Sing behavior: tapping the active mic circle turns Sing OFF and restores normal audio
      disableKaraokeSing();
      return;
    }

    // Expanded capsule tapped: bottom mic zone turns Sing OFF; upper track jumps vocal level
    const rect = rectAtStart || ctrl.getBoundingClientRect();
    const distFromBottom = rect ? (rect.bottom - clientY) : 0;
    if (distFromBottom <= 50) {
      disableKaraokeSing();
    } else if (rect && rect.height > 0) {
      applyKaraokeVocalLevel(clientYToLevel(clientY, rect), true);
      scheduleKaraokeSliderAutoHide();
    }
  };

  ctrl.addEventListener('touchstart', (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (e.touches && e.touches[0]) onPressStart(e.touches[0].clientY);
  }, { passive: false });

  ctrl.addEventListener('touchmove', (e) => {
    if (!gestureActive) return;
    e.stopPropagation();
    e.preventDefault();
    if (e.touches && e.touches[0]) onPressMove(e.touches[0].clientY);
  }, { passive: false });

  ctrl.addEventListener('touchend', (e) => {
    e.stopPropagation();
    const y = (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0].clientY : startY;
    onPressEnd(y);
  }, { passive: true });

  ctrl.addEventListener('touchcancel', () => {
    gestureActive = false;
    clearHoldTimer();
    karaokeUiState.isDragging = false;
    ctrl.classList.remove('is-dragging');
    scheduleKaraokeSliderAutoHide();
  }, { passive: true });

  ctrl.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') return;
    e.stopPropagation();
    e.preventDefault();
    try { ctrl.setPointerCapture(e.pointerId); } catch (_) { }
    onPressStart(e.clientY);
  });

  ctrl.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch' || !gestureActive) return;
    e.stopPropagation();
    onPressMove(e.clientY);
  });

  ctrl.addEventListener('pointerup', (e) => {
    if (e.pointerType === 'touch') return;
    e.stopPropagation();
    onPressEnd(e.clientY);
  });

  // Tap anywhere outside the expanded capsule on Now Playing -> collapse smoothly while keeping Sing ON
  document.addEventListener('touchstart', (e) => {
    if (!karaokeUiState.sliderOpen || karaokeUiState.isDragging) return;
    if (e.target && e.target.closest && e.target.closest('#npSingControl')) return;
    collapseKaraokeSlider();
  }, { passive: true, capture: true });

  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') return;
    if (!karaokeUiState.sliderOpen || karaokeUiState.isDragging) return;
    if (e.target && e.target.closest && e.target.closest('#npSingControl')) return;
    collapseKaraokeSlider();
  }, { capture: true });

  if (isNativeKaraokeBridgeAvailable() && typeof window.SpotiEchoNative.getKaraokeStatus === 'function') {
    try {
      const raw = window.SpotiEchoNative.getKaraokeStatus();
      if (raw) window.onNativeKaraokeEvent(JSON.parse(raw));
    } catch (_) { }
  }
  updateKaraokeSingUI();
})();

