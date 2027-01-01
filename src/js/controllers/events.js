/* ==========================================================================
   CONTROLLER: UI Touch/Click Event Listeners, Search Input, Theme & Viewport
   ========================================================================== */
'use strict';


document.addEventListener('click', async (e) => {
  // 0A. Home Dynamic Mode Filter Pills
  const homeFilterBtn = e.target.closest('.home-filter-pill[data-home-filter]');
  if (homeFilterBtn) {
    e.stopPropagation();
    const filter = homeFilterBtn.getAttribute('data-home-filter') || 'all';
    if (typeof HomeFeed !== 'undefined' && typeof HomeFeed.setFilter === 'function') {
      HomeFeed.setFilter(filter);
    }
    return;
  }

  // 0B. Home Direct Play Button on Quick Access Tiles & Mix Cards (1-tap play without opening detail)
  const homeDirectPlayEntityBtn = e.target.closest('.home-direct-play-entity[data-play-entity]');
  if (homeDirectPlayEntityBtn) {
    e.stopPropagation();
    const targetEntityId = homeDirectPlayEntityBtn.getAttribute('data-play-entity');
    const ent = targetEntityId ? liveCatalog.entities[targetEntityId] : null;
    if (ent) {
      state.selectedEntityId = ent.id;
      if (typeof startAlbumOrPlaylistPlayback === 'function' && (ent.uri || (Array.isArray(ent.tracks) && ent.tracks.length > 0))) {
        startAlbumOrPlaylistPlayback(false);
        return;
      }
      openEntityDetail(ent.id);
    }
    return;
  }

  const artistPlayTrigger = e.target.closest('.search-top-play-btn[data-play-artist-id]');
  if (artistPlayTrigger) {
    e.stopPropagation();
    const artistId = artistPlayTrigger.getAttribute('data-play-artist-id') || '';
    const artistName = artistPlayTrigger.getAttribute('data-play-artist-name') || 'Artista';
    const cover = artistPlayTrigger.getAttribute('data-cover') || '';
    const thumb = artistPlayTrigger.getAttribute('data-thumb') || cover;
    if (typeof playArtistFromSearch === 'function') {
      playArtistFromSearch(artistId, artistName, thumb, cover);
    }
    return;
  }

  const topPlayTrigger = e.target.closest('.search-top-play-btn[data-play-direct-uri]');
  if (topPlayTrigger) {
    e.stopPropagation();
  }

  // 1. Open Entity Card (Album, Playlist, Artist, Liked Songs)
  const entityTrigger = topPlayTrigger ? null : e.target.closest('[data-open-entity]');
  if (entityTrigger) {
    const entityId = entityTrigger.getAttribute('data-open-entity');
    openEntityDetail(entityId);
    return;
  }

  // Legacy fallback attribute
  const albumTrigger = e.target.closest('[data-open-album]');
  if (albumTrigger) {
    openEntityDetail(albumTrigger.getAttribute('data-open-album'));
    return;
  }

  // 2. Direct Track / Context URI Play (from Search, Liked tab, or DJ Livi)
  const directPlay = e.target.closest('[data-play-direct-uri]');
  if (directPlay) {
    const uri = directPlay.getAttribute('data-play-direct-uri');
    const title = directPlay.getAttribute('data-title') || 'Track';
    const artist = directPlay.getAttribute('data-artist') || '';
    const attrAlbum = directPlay.getAttribute('data-album') || '';
    const cover = directPlay.getAttribute('data-cover') || state.playingCover;
    const thumb = directPlay.getAttribute('data-thumb') || cover;
    const rawDur = parseInt(directPlay.getAttribute('data-duration'), 10);
    const duration = (Number.isFinite(rawDur) && rawDur > 0) ? rawDur : 0;
    const isContextUri = uri.startsWith('spotify:playlist:') || uri.startsWith('spotify:album:');
    const contextSource = directPlay.getAttribute('data-context-source') || '';
    const cleanId = cleanTrackId(uri);
    const isLikedContext = Boolean(contextSource === 'liked' && !isContextUri && Array.isArray(liveCatalog.likedTracks) && liveCatalog.likedTracks.length > 0);
    let likedUpcomingSlice = [];
    state.singleTrackPlayback = false;
    state.hasCustomReorderedQueue = false;
    if (isContextUri) {
      if (typeof clearAutoplayRadioSession === 'function') clearAutoplayRadioSession();
      state.isLocalContextQueue = false;
      state.activeContextType = uri.startsWith('spotify:album:') ? 'album' : 'playlist';
      state.activeContextId = '';
      state.activeContextUri = uri;
      state.activeContextName = title || '';
      state.playbackHistory = [];
      state.sdkNextTracks = [];
      state.liveQueueTracks = [];
      state.contextUpcomingTracks = [];
    } else if (isLikedContext) {
      if (typeof clearAutoplayRadioSession === 'function') clearAutoplayRadioSession();
      const clickedIdx = liveCatalog.likedTracks.findIndex(t =>
        (cleanId && cleanTrackId(t.id || t.uri) === cleanId) || (uri && t.uri === uri)
      );
      likedUpcomingSlice = clickedIdx >= 0
        ? liveCatalog.likedTracks.slice(clickedIdx + 1)
        : liveCatalog.likedTracks.filter(t => t.uri !== uri);
      const likedPrevSlice = clickedIdx > 0 ? liveCatalog.likedTracks.slice(0, clickedIdx) : [];
      state.playbackHistory = ((typeof normalizeApiTrack === 'function')
        ? likedPrevSlice.map(normalizeApiTrack).filter(Boolean)
        : likedPrevSlice).slice(-50);
      state.isLocalContextQueue = true;
      state.activeContextType = 'liked';
      state.activeContextId = 'liked_songs';
      state.activeContextUri = '';
      state.activeContextName = 'Tus me gusta';
      state.sdkNextTracks = [];
      state.contextUpcomingTracks = likedUpcomingSlice;
      state.liveQueueTracks = (typeof normalizeApiTrack === 'function')
        ? likedUpcomingSlice.map(normalizeApiTrack).filter(Boolean)
        : likedUpcomingSlice;
    } else {
      state.isLocalContextQueue = false;
      state.activeContextType = '';
      state.activeContextId = '';
      state.activeContextUri = '';
      state.activeContextName = '';
      state.playbackHistory = [];
      state.isAutoplayQueue = true;
      state.sdkNextTracks = [];
      state.contextUpcomingTracks = [];
    }
    const matchedLikedTrack = (isLikedContext && Array.isArray(liveCatalog.likedTracks))
      ? liveCatalog.likedTracks.find(t => (cleanId && cleanTrackId(t.id || t.uri) === cleanId) || (uri && t.uri === uri))
      : null;
    const resolvedAlbum = attrAlbum || (matchedLikedTrack && matchedLikedTrack.album) || '';
    applyTrackToUI({
      id: cleanId || uri,
      uri,
      name: title,
      artist,
      album: resolvedAlbum || undefined,
      thumb,
      cover,
      coverLarge: cover,
      duration: duration || undefined
    }, 0, true);
    openNowPlaying();
    if (uri) {
      if (isContextUri) {
        playSpotifyContext(uri).then(res => {
          if (res && res.error) {
            console.warn('[Spotify Playback Error]', res.error);
            if (uri.includes('37i9dQZF1EYkqdzj48dyYq')) {
              alert('Nota: Spotify restringe el AI DJ exclusivamente a su app oficial de iOS/Android; la API de Spotify no permite iniciar la voz del DJ en clientes externos.');
            }
          }
        });
      } else if (isLikedContext) {
        const likedUris = [uri, ...likedUpcomingSlice.slice(0, 79).map(t => t.uri)].filter(Boolean);
        playSpotifyUris(likedUris, likedUpcomingSlice, { keepLocalContext: true }).then(res => {
          if (res && res.error) {
            console.warn('[Spotify Playback Error]', res.error);
          }
        });
      } else {
        playSingleTrackWithAutoplay({
          id: cleanId || uri,
          uri,
          name: title,
          artist,
          thumb,
          cover,
          duration: duration || undefined
        }).then(res => {
          if (res && res.error) {
            console.warn('[Spotify Playback Error]', res.error);
          }
        });
      }
    }
    return;
  }

  // 3. Search Query Chip Click
  const queryChip = e.target.closest('[data-search-query]');
  if (queryChip) {
    const q = queryChip.getAttribute('data-search-query');
    const input = document.getElementById('searchInput');
    input.value = q;
    input.dispatchEvent(new Event('input'));
    return;
  }

  // 4. Navigation Links / Dock Tabs
  const navTrigger = e.target.closest('[data-nav]');
  if (navTrigger) {
    switchScreen(navTrigger.getAttribute('data-nav'));
    const filter = navTrigger.getAttribute('data-filter');
    if (filter) {
      const segBtn = document.querySelector(`#librarySegmented [data-filter="${filter}"]`);
      if (segBtn) segBtn.click();
    }
    return;
  }

  // 5A. Click Like on Track Row inside Album/Playlist Detail View
  const trackLikeBtn = e.target.closest('.track-row-like-btn');
  if (trackLikeBtn) {
    e.stopPropagation();
    const trackId = trackLikeBtn.getAttribute('data-track-id');
    const trackTitle = trackLikeBtn.getAttribute('data-track-title') || '';
    const trackArtist = trackLikeBtn.getAttribute('data-track-artist') || '';
    const trackCover = trackLikeBtn.getAttribute('data-track-cover') || '';
    toggleLikeTrack(trackId, { title: trackTitle, artist: trackArtist, cover: trackCover });
    return;
  }
  if (e.target.closest('.track-more-btn')) return;

  // 5B. Play Track Row inside Album/Playlist Detail View
  const trackRow = e.target.closest('.track-row');
  if (trackRow) {
    const entityId = trackRow.getAttribute('data-entity-id');
    const idx = parseInt(trackRow.getAttribute('data-track-index'), 10) || 0;
    const trackId = trackRow.getAttribute('data-track-id');
    const trackUri = trackRow.getAttribute('data-track-uri');
    const title = trackRow.getAttribute('data-track-title');
    const artist = trackRow.getAttribute('data-track-artist');
    const album = trackRow.getAttribute('data-track-album');
    const cover = trackRow.getAttribute('data-track-cover');
    const thumb = trackRow.getAttribute('data-track-thumb') || cover;
    const rawDur = parseInt(trackRow.getAttribute('data-track-duration'), 10);
    const duration = (Number.isFinite(rawDur) && rawDur > 0) ? rawDur : 0;

    const entity = liveCatalog.entities[entityId] || liveCatalog.entities[state.selectedEntityId];
    const upcomingSlice = (entity && Array.isArray(entity.tracks)) ? entity.tracks.slice(idx + 1) : [];
    const usesNativeContext = Boolean(entity && entity.uri && (entity.type === 'album' || entity.type === 'playlist'));
    const usesLocalContext = Boolean(!usesNativeContext && entity && Array.isArray(entity.tracks));
    if (typeof clearAutoplayRadioSession === 'function') clearAutoplayRadioSession();
    state.sdkNextTracks = [];
    state.hasCustomReorderedQueue = false;
    state.singleTrackPlayback = false;
    state.isLocalContextQueue = usesLocalContext;
    state.hasPollutedCloudQueue = false;
    if (usesNativeContext) {
      state.activeContextType = entity.type || '';
      state.activeContextId = entity.id || '';
      state.activeContextUri = entity.uri || '';
    } else if (usesLocalContext) {
      state.activeContextType = (entity.id === 'liked_songs' || entity.type === 'liked') ? 'liked' : (entity.type || '');
      state.activeContextId = entity.id || '';
      state.activeContextUri = '';
    } else {
      state.activeContextType = '';
      state.activeContextId = '';
      state.activeContextUri = '';
    }
    state.activeContextName = entity
      ? ((entity.id === 'liked_songs' || entity.type === 'liked') ? 'Tus me gusta' : (entity.title || ''))
      : '';
    if (usesLocalContext && entity && Array.isArray(entity.tracks) && idx > 0) {
      const prevRaw = entity.tracks.slice(0, idx);
      state.playbackHistory = ((typeof normalizeApiTrack === 'function')
        ? prevRaw.map(normalizeApiTrack).filter(Boolean)
        : prevRaw).slice(-50);
    } else {
      state.playbackHistory = [];
    }
    state.contextUpcomingTracks = upcomingSlice;
    state.liveQueueTracks = (typeof normalizeApiTrack === 'function')
      ? upcomingSlice.map(normalizeApiTrack).filter(Boolean)
      : upcomingSlice;
    const cleanId = cleanTrackId(trackId || trackUri);

    applyTrackToUI({
      id: cleanId || trackId || trackUri || title,
      uri: trackUri,
      name: title,
      artist,
      album,
      thumb,
      cover,
      coverLarge: cover,
      duration: duration || undefined
    }, 0, true);
    openNowPlaying();

    if (usesNativeContext) {
      playSpotifyContext(entity.uri, trackUri ? { uri: trackUri } : idx, upcomingSlice);
    } else if (usesLocalContext) {
      const uris = entity.tracks.slice(idx).map(t => t.uri).filter(Boolean);
      if (uris.length > 0) playSpotifyUris(uris, upcomingSlice, { keepLocalContext: true });
    } else if (trackUri) {
      state.isLocalContextQueue = false;
      state.activeContextType = '';
      state.activeContextId = '';
      state.activeContextUri = '';
      state.activeContextName = '';
      playSingleTrackWithAutoplay({
        id: cleanId || trackId || trackUri,
        uri: trackUri,
        name: title,
        artist,
        album,
        thumb,
        cover,
        duration: duration || undefined
      });
    }
    return;
  }

  // 5B. Click Track inside Queue ("A continuación") or API Discovery List
  const queueRow = e.target.closest('.np-queue-row');
  if (queueRow && !state.isSwipingNowPlaying) {
    if (e.target.closest('.np-queue-drag-handle') || state.isDraggingQueueRow) return;
    const qSource = queueRow.getAttribute('data-queue-source') || 'queue';
    const qIdx = parseInt(queueRow.getAttribute('data-queue-idx'), 10) || 0;
    const trackId = queueRow.getAttribute('data-track-id');
    const trackUri = queueRow.getAttribute('data-track-uri');
    const title = queueRow.getAttribute('data-track-title');
    const artist = queueRow.getAttribute('data-track-artist');
    const album = queueRow.getAttribute('data-track-album');
    const cover = queueRow.getAttribute('data-track-cover');
    const thumb = queueRow.getAttribute('data-track-thumb') || cover;
    const rawDur = parseInt(queueRow.getAttribute('data-track-duration'), 10);
    const duration = (Number.isFinite(rawDur) && rawDur > 0) ? rawDur : 0;

    const cleanId = cleanTrackId(trackId || trackUri);
    state.sdkNextTracks = [];
    state.hasCustomReorderedQueue = false;
    if (qSource === 'queue' && state.liveQueueTracks.length > qIdx) {
      const wasAutoplay = Boolean(state.isAutoplayQueue);
      const wasLocalContext = Boolean(state.isLocalContextQueue);
      if (wasAutoplay && Array.isArray(state.autoplaySessionTracks) && state.autoplaySessionTracks.length > 0) {
        const baseIdx = Math.max(0, state.autoplaySessionIndex || 0);
        state.autoplaySessionIndex = Math.min(state.autoplaySessionTracks.length - 1, baseIdx + 1 + qIdx);
      }
      const remaining = state.liveQueueTracks.slice(qIdx + 1);
      if (wasLocalContext && typeof pushCurrentTrackToHistory === 'function') {
        pushCurrentTrackToHistory();
      }
      state.singleTrackPlayback = false;
      state.liveQueueTracks = remaining;
      state.contextUpcomingTracks = remaining;
      applyTrackToUI({
        id: cleanId || trackId || trackUri || title,
        uri: trackUri,
        name: title,
        artist,
        album,
        thumb,
        cover,
        coverLarge: cover,
        duration: duration || undefined
      }, 0, true);
      const uris = [trackUri, ...remaining.slice(0, 19).map(t => t.uri)].filter(Boolean);
      if (uris.length > 0) {
        playSpotifyUris(uris, remaining, {
          keepAutoplaySession: wasAutoplay,
          keepLocalContext: wasLocalContext
        });
      }
      if (wasAutoplay && remaining.length < 8 && typeof replenishAutoplayQueue === 'function') {
        replenishAutoplayQueue();
      }
    } else {
      state.singleTrackPlayback = false;
      state.isLocalContextQueue = false;
      state.activeContextType = '';
      state.activeContextId = '';
      state.activeContextUri = '';
      state.activeContextName = '';
      state.isAutoplayQueue = true;
      state.contextUpcomingTracks = [];
      state.discoveryTracks = [];
      applyTrackToUI({
        id: cleanId || trackId || trackUri || title,
        uri: trackUri,
        name: title,
        artist,
        album,
        thumb,
        cover,
        coverLarge: cover,
        duration: duration || undefined
      }, 0, true);
      if (trackUri) {
        playSingleTrackWithAutoplay({
          id: cleanId || trackId || trackUri,
          uri: trackUri,
          name: title,
          artist,
          album,
          thumb,
          cover,
          duration: duration || undefined
        });
      }
    }
    return;
  }

  // 6. Click Lyric Line -> Seek Spotify & Local Timer
  const lyricLine = e.target.closest('.lyric-line');
  if (lyricLine && !state.isSwipingNowPlaying) {
    if (state.lyricsLastDragEndAt && (Date.now() - state.lyricsLastDragEndAt) < 320) {
      return;
    }
    lyricLine.classList.remove('lyric-tap-flash');
    void lyricLine.offsetWidth;
    lyricLine.classList.add('lyric-tap-flash');
    setTimeout(() => lyricLine.classList.remove('lyric-tap-flash'), 450);
    const startSec = parseFloat(lyricLine.getAttribute('data-start')) || 0;
    const seekMs = Math.round(startSec * 1000);
    state.currentTimeSec = startSec;
    lockUserPlaybackIntent('seek', {
      durationMs: 2200,
      targetSeekSec: startSec,
      targetIsPlaying: state.isPlaying
    });
    if (typeof notifyNativeTrackSeeked === 'function') {
      notifyNativeTrackSeeked(seekMs);
    }
    if (typeof exitLyricsManualScroll === 'function') {
      exitLyricsManualScroll({ skipSnapBack: true });
    }
    updateScrubberAndLyricsUI(true);
    if (typeof sendNativeEngineCommand === 'function' && sendNativeEngineCommand(`SEEK|${seekMs}`)) {
      // Handled locally in <15ms via librespot stdin IPC
    } else if (isLocalWebPlayerActive() && typeof webPlayer.seek === 'function') {
      try { webPlayer.seek(seekMs); } catch (err) { }
    } else if (spotifyAuth.accessToken) {
      const seekDevId = spotifyAuth.activeDeviceId || spotifyAuth.engineDeviceId || '';
      const seekDevParam = seekDevId ? `&device_id=${encodeURIComponent(seekDevId)}` : '';
      spotifyFetch(`/me/player/seek?position_ms=${seekMs}${seekDevParam}`, { method: 'PUT' });
    }
    if (typeof NativeMediaSession !== 'undefined' && typeof NativeMediaSession.syncPositionState === 'function') {
      NativeMediaSession.syncPositionState(true);
    }
  }
});

// Safe Touch/Click Binder for Echo Show Silk Browser (prevents "Mostrar barra de URL" system gesture)
function bindTouchButton(btn, callback) {
  if (!btn) return;
  let touchedAt = 0;
  btn.addEventListener('touchstart', (e) => {
    e.stopPropagation();
    touchedAt = Date.now();
  }, { passive: true });

  btn.addEventListener('touchend', (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (Date.now() - touchedAt < 650) {
      callback(e);
    }
  });

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (Date.now() - touchedAt > 650) {
      callback(e);
    }
  });
}

// Back Button in Album View
const albumBackBtn = document.getElementById('albumBackBtn');
if (albumBackBtn) {
  bindTouchButton(albumBackBtn, (e) => {
    goBack();
  });
}

// Click on Artist in Album View -> Navigate to Artist View
const albumDetailArtistEl = document.getElementById('albumDetailArtist');
if (albumDetailArtistEl) {
  albumDetailArtistEl.addEventListener('click', (e) => {
    e.stopPropagation();
    const artistLink = e.target.closest('.album-artist-link');
    if (artistLink) {
      const targetId = artistLink.getAttribute('data-artist-id');
      const targetName = artistLink.getAttribute('data-artist-name');
      navigateToArtist(targetId, targetName);
      return;
    }
    const entity = liveCatalog.entities[state.selectedEntityId];
    if (entity && entity.artist && entity.type !== 'playlist' && entity.type !== 'liked') {
      const firstArt = (Array.isArray(entity.artists) && entity.artists[0]) ? entity.artists[0] : null;
      const targetId = (firstArt && firstArt.id) || entity.artistId || null;
      const targetName = (firstArt && firstArt.name) || String(entity.artist).split(/\s*,\s*|\s+feat\.?\s+|\s+ft\.?\s+/i)[0].trim();
      navigateToArtist(targetId, targetName);
    }
  });
}

// Compact Apple-style Scroll Timeline Pill (e.g. "NOV 2025") for Liked Songs & Playlists
let albumTimelineHideTimer = null;
const TIMELINE_MONTHS_ES = ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC'];

function formatAddedAtPill(isoStr) {
  if (!isoStr || typeof isoStr !== 'string') return '';
  const m = isoStr.match(/^(\d{4})-(\d{2})/);
  if (!m) return '';
  const year = m[1];
  const monthIdx = Math.max(0, Math.min(11, (parseInt(m[2], 10) || 1) - 1));
  return `${TIMELINE_MONTHS_ES[monthIdx]} ${year}`;
}

function updateAlbumTimelinePill(scrollEl) {
  const pillEl = document.getElementById('albumTimelinePill');
  if (!pillEl) return;
  const currentEntity = liveCatalog.entities[state.selectedEntityId];
  const isTimelineEligible = Boolean(
    currentEntity &&
    (currentEntity.type === 'liked' || currentEntity.type === 'playlist' || currentEntity.id === 'liked_songs')
  );
  if (!isTimelineEligible || !scrollEl || scrollEl.scrollTop < 36) {
    pillEl.classList.remove('is-visible');
    return;
  }

  const tracklistEl = document.getElementById('albumTracklistContainer');
  if (!tracklistEl) return;
  const rows = tracklistEl.children;
  if (!rows || rows.length === 0) return;

  // Binary search for the topmost visible track row (O(log N), 60fps smooth even with 1000+ songs)
  const containerTop = scrollEl.getBoundingClientRect().top + 88;
  let lo = 0;
  let hi = rows.length - 1;
  let matchIdx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rect = rows[mid].getBoundingClientRect();
    if (rect.bottom >= containerTop) {
      matchIdx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  let addedAt = '';
  for (let delta = 0; delta <= 3 && !addedAt; delta++) {
    const idxA = matchIdx + delta;
    const idxB = matchIdx - delta;
    if (idxA < rows.length) {
      addedAt = rows[idxA].getAttribute('data-added-at')
        || (Array.isArray(currentEntity.tracks) && currentEntity.tracks[idxA] && currentEntity.tracks[idxA].addedAt)
        || '';
    }
    if (!addedAt && idxB >= 0) {
      addedAt = rows[idxB].getAttribute('data-added-at')
        || (Array.isArray(currentEntity.tracks) && currentEntity.tracks[idxB] && currentEntity.tracks[idxB].addedAt)
        || '';
    }
  }
  const label = formatAddedAtPill(addedAt);
  if (!label) return;

  if (pillEl.textContent !== label) {
    pillEl.textContent = label;
  }
  pillEl.classList.add('is-visible');
  clearTimeout(albumTimelineHideTimer);
  albumTimelineHideTimer = setTimeout(() => {
    pillEl.classList.remove('is-visible');
  }, 950);
}

// Progressive Scroll / Infinite Pagination trigger on Album/Playlist Tracklist
// (Echo Show 8 scrolls #albumTracklistContainer; Mobile portrait scrolls #view-album)
function handleTracklistPaginationScroll(scrollEl) {
  if (!scrollEl || state.activeScreen !== 'album') return;
  updateAlbumTimelinePill(scrollEl);
  const scrollRemaining = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
  if (scrollRemaining < 520) {
    const currentEntity = liveCatalog.entities[state.selectedEntityId];
    if (currentEntity && currentEntity.hasMoreTracks && !currentEntity.isLoadingMoreTracks) {
      loadMorePlaylistTracks(currentEntity);
    }
  }
}

const albumTracklistScrollEl = document.getElementById('albumTracklistContainer');
if (albumTracklistScrollEl) {
  albumTracklistScrollEl.addEventListener('scroll', () => handleTracklistPaginationScroll(albumTracklistScrollEl), { passive: true });
}
const albumViewScrollEl = document.getElementById('view-album');
if (albumViewScrollEl) {
  albumViewScrollEl.addEventListener('scroll', () => handleTracklistPaginationScroll(albumViewScrollEl), { passive: true });
}

// Album "Play" & "Shuffle" Pill Buttons
function startAlbumOrPlaylistPlayback(shuffled = false) {
  const entity = liveCatalog.entities[state.selectedEntityId];
  if (!entity) return;

  if (typeof clearAutoplayRadioSession === 'function') clearAutoplayRadioSession();
  state.sdkNextTracks = [];
  state.hasCustomReorderedQueue = false;
  state.singleTrackPlayback = false;

  const tracks = Array.isArray(entity.tracks) ? entity.tracks : [];
  const usesNativeContext = Boolean(entity.uri && (entity.type === 'album' || entity.type === 'playlist'));
  state.playbackHistory = [];
  state.isLocalContextQueue = !usesNativeContext;
  state.activeContextType = (entity.id === 'liked_songs' || entity.type === 'liked') ? 'liked' : (entity.type || '');
  state.activeContextId = entity.id || '';
  state.activeContextUri = usesNativeContext ? (entity.uri || '') : '';
  state.activeContextName = (entity.id === 'liked_songs' || entity.type === 'liked') ? 'Tus me gusta' : (entity.title || '');

  if (!shuffled) {
    const upcomingSlice = tracks.length > 0 ? tracks.slice(1) : [];
    state.contextUpcomingTracks = upcomingSlice;
    state.liveQueueTracks = (typeof normalizeApiTrack === 'function')
      ? upcomingSlice.map(normalizeApiTrack).filter(Boolean)
      : upcomingSlice;
    if (tracks[0]) {
      const t = tracks[0];
      const cleanId = cleanTrackId(t.id || t.uri);
      applyTrackToUI({
        id: cleanId || t.id || t.title,
        uri: t.uri,
        name: t.title,
        artist: t.artist || entity.artist,
        album: entity.title,
        thumb: t.thumb || t.cover || entity.cover,
        cover: t.cover || entity.cover,
        coverLarge: t.coverLarge || entity.coverLarge || t.cover || entity.cover,
        duration: t.duration
      }, 0, true);
    }
    openNowPlaying();
    if (usesNativeContext) {
      playSpotifyContext(entity.uri, 0, upcomingSlice, { preserveShuffle: false });
    } else if (tracks.length > 0) {
      const uris = tracks.map(t => t.uri).filter(Boolean);
      if (uris.length > 0) playSpotifyUris(uris, upcomingSlice, { keepLocalContext: true });
    }
    return;
  }

  // Modo Aleatorio
  if (usesNativeContext) {
    state.contextUpcomingTracks = [];
    state.liveQueueTracks = [];
    openNowPlaying();
    playSpotifyContext(entity.uri, undefined, [], { preserveShuffle: true, setShuffle: true });
  } else if (tracks.length > 0) {
    const shuffledTracks = [...tracks].sort(() => Math.random() - 0.5);
    const first = shuffledTracks[0];
    const remaining = shuffledTracks.slice(1);
    state.contextUpcomingTracks = remaining;
    state.liveQueueTracks = (typeof normalizeApiTrack === 'function')
      ? remaining.map(normalizeApiTrack).filter(Boolean)
      : remaining;
    const cleanId = cleanTrackId(first.id || first.uri);
    applyTrackToUI({
      id: cleanId || first.id || first.title,
      uri: first.uri,
      name: first.title,
      artist: first.artist || entity.artist,
      album: entity.title,
      thumb: first.thumb || first.cover || entity.cover,
      cover: first.cover || entity.cover,
      coverLarge: first.coverLarge || entity.coverLarge || first.cover || entity.cover,
      duration: first.duration
    }, 0, true);
    openNowPlaying();
    const uris = shuffledTracks.map(t => t.uri).filter(Boolean);
    if (uris.length > 0) playSpotifyUris(uris, remaining, { keepLocalContext: true });
  }
}

document.getElementById('albumPlayAllBtn').addEventListener('click', () => {
  startAlbumOrPlaylistPlayback(false);
});

// Artist View Navigation & Buttons
const artistBackBtn = document.getElementById('artistBackBtn');
if (artistBackBtn) {
  bindTouchButton(artistBackBtn, (e) => {
    goBack();
  });
}

// Artist Tabs: Inicio & Información
document.querySelectorAll('.artist-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    switchArtistTab(btn.getAttribute('data-artist-tab'));
  });
});

// Ver más / Ver menos tracks toggle
const artistMoreTracksBtn = document.getElementById('artistMoreTracksBtn');
if (artistMoreTracksBtn) {
  artistMoreTracksBtn.addEventListener('click', () => {
    state.artistShowingAllTracks = !state.artistShowingAllTracks;
    updateArtistSeeMoreButton(state.artistShowingAllTracks);
    const artist = liveCatalog.entities[state.selectedArtistId];
    if (artist && artist.tracks) {
      renderArtistTracks(artist.tracks);
    }
  });
}

// Play button on Artist Header
const artistPlayBtn = document.getElementById('artistPlayBtn');
if (artistPlayBtn) {
  artistPlayBtn.addEventListener('click', () => {
    const artist = liveCatalog.entities[state.selectedArtistId];
    const tracks = (artist && artist.tracks) ? artist.tracks : [];
    if (!tracks || tracks.length === 0) return;
    const first = tracks[0];
    if (typeof clearAutoplayRadioSession === 'function') clearAutoplayRadioSession();
    state.sdkNextTracks = [];
    state.hasCustomReorderedQueue = false;
    state.singleTrackPlayback = false;
    state.isLocalContextQueue = true;
    state.activeContextType = 'artist';
    state.activeContextId = artist.id || state.selectedArtistId || '';
    state.activeContextUri = '';
    state.activeContextName = artist.name || artist.title || 'Artista';
    state.playbackHistory = [];
    state.contextUpcomingTracks = tracks.slice(1).map(t => ({
      id: t.id || t.uri,
      uri: t.uri,
      name: t.title,
      artist: t.artist || artist.name || artist.title,
      album: t.album || 'Top Tracks',
      thumb: t.thumb || t.cover || artist.cover,
      cover: t.cover || artist.cover,
      coverLarge: t.coverLarge || t.cover || artist.cover,
      duration: t.duration || 210
    }));
    state.liveQueueTracks = (typeof normalizeApiTrack === 'function')
      ? state.contextUpcomingTracks.map(normalizeApiTrack).filter(Boolean)
      : state.contextUpcomingTracks;
    const cleanFirstId = cleanTrackId(first.id || first.uri);
    applyTrackToUI({
      id: cleanFirstId || first.id || first.uri,
      uri: first.uri,
      name: first.title,
      artist: first.artist || artist.name || artist.title,
      album: first.album || 'Top Tracks',
      thumb: first.thumb || first.cover || artist.cover,
      cover: first.cover || artist.cover,
      coverLarge: first.coverLarge || first.cover || artist.cover,
      duration: first.duration || 210
    }, 0, true);
    openNowPlaying();
    const uris = tracks.map(t => t.uri).filter(Boolean);
    if (uris.length > 0) {
      playSpotifyUris(uris, state.contextUpcomingTracks, { keepLocalContext: true });
    } else if (first.uri) {
      playSpotifyUris([first.uri], state.contextUpcomingTracks, { keepLocalContext: true });
    }
  });
}

// Shuffle button on Artist Header
const artistShuffleBtn = document.getElementById('artistShuffleBtn');
if (artistShuffleBtn) {
  artistShuffleBtn.addEventListener('click', () => {
    const artist = liveCatalog.entities[state.selectedArtistId];
    const tracks = (artist && artist.tracks) ? artist.tracks : [];
    if (!tracks || tracks.length === 0) return;
    const shuffled = [...tracks].sort(() => Math.random() - 0.5);
    const first = shuffled[0];
    if (typeof clearAutoplayRadioSession === 'function') clearAutoplayRadioSession();
    state.sdkNextTracks = [];
    state.hasCustomReorderedQueue = false;
    state.singleTrackPlayback = false;
    state.isLocalContextQueue = true;
    state.activeContextType = 'artist';
    state.activeContextId = artist.id || state.selectedArtistId || '';
    state.activeContextUri = '';
    state.activeContextName = artist.name || artist.title || 'Artista';
    state.playbackHistory = [];
    state.contextUpcomingTracks = shuffled.slice(1).map(t => ({
      id: t.id || t.uri,
      uri: t.uri,
      name: t.title,
      artist: t.artist || artist.name || artist.title,
      album: t.album || 'Top Tracks',
      thumb: t.thumb || t.cover || artist.cover,
      cover: t.cover || artist.cover,
      coverLarge: t.coverLarge || t.cover || artist.cover,
      duration: t.duration || 210
    }));
    state.liveQueueTracks = (typeof normalizeApiTrack === 'function')
      ? state.contextUpcomingTracks.map(normalizeApiTrack).filter(Boolean)
      : state.contextUpcomingTracks;
    const cleanFirstId = cleanTrackId(first.id || first.uri);
    applyTrackToUI({
      id: cleanFirstId || first.id || first.uri,
      uri: first.uri,
      name: first.title,
      artist: first.artist || artist.name || artist.title,
      album: first.album || 'Top Tracks',
      thumb: first.thumb || first.cover || artist.cover,
      cover: first.cover || artist.cover,
      coverLarge: first.coverLarge || first.cover || artist.cover,
      duration: first.duration || 210
    }, 0, true);
    openNowPlaying();
    const uris = shuffled.map(t => t.uri).filter(Boolean);
    if (uris.length > 0) {
      playSpotifyUris(uris, state.contextUpcomingTracks, { keepLocalContext: true });
    } else if (first.uri) {
      playSpotifyUris([first.uri], state.contextUpcomingTracks, { keepLocalContext: true });
    }
  });
}

// Follow button toggle
const artistFollowBtn = document.getElementById('artistFollowBtn');
if (artistFollowBtn) {
  artistFollowBtn.addEventListener('click', () => {
    artistFollowBtn.classList.toggle('following');
    if (artistFollowBtn.classList.contains('following')) {
      artistFollowBtn.innerHTML = `<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#1ed760" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
    } else {
      artistFollowBtn.innerHTML = `<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>`;
    }
  });
}

// Handler for selecting an artist popular track
function handleArtistTrackSelect(item) {
  if (!item) return;
  const idx = parseInt(item.getAttribute('data-artist-track-index'), 10) || 0;
  const artist = liveCatalog.entities[state.selectedArtistId] || {};
  const tracks = (artist && Array.isArray(artist.tracks)) ? artist.tracks : [];

  const trackId = item.getAttribute('data-track-id') || (tracks[idx] ? tracks[idx].id : '');
  const trackUri = item.getAttribute('data-track-uri') || (tracks[idx] ? tracks[idx].uri : '') || (trackId ? `spotify:track:${trackId}` : '');
  const trackTitle = item.getAttribute('data-track-title') || (tracks[idx] ? tracks[idx].title : '');
  const trackArtist = item.getAttribute('data-track-artist') || (tracks[idx] ? tracks[idx].artist : '') || artist.name || artist.title || 'Artista';
  const trackThumb = item.getAttribute('data-track-thumb') || (tracks[idx] ? tracks[idx].thumb : '') || artist.cover || '';
  const trackCover = item.getAttribute('data-track-cover') || (tracks[idx] ? tracks[idx].coverLarge || tracks[idx].cover : '') || trackThumb;
  const trackDuration = parseInt(item.getAttribute('data-track-duration'), 10) || (tracks[idx] ? tracks[idx].duration : 210);

  if (!trackTitle && !trackUri) return;

  document.querySelectorAll('.artist-track-item').forEach((el, i) => {
    el.classList.toggle('playing', i === idx);
  });

  const upcoming = tracks.slice(idx + 1).map(t => ({
    id: t.id || t.uri,
    uri: t.uri,
    name: t.title,
    artist: t.artist || artist.name || artist.title,
    album: t.album || 'Top Tracks',
    thumb: t.thumb || t.cover || artist.cover,
    cover: t.cover || artist.cover,
    coverLarge: t.coverLarge || t.cover || artist.cover,
    duration: t.duration || 210
  }));

  if (typeof clearAutoplayRadioSession === 'function') clearAutoplayRadioSession();
  state.sdkNextTracks = [];
  state.hasCustomReorderedQueue = false;
  state.singleTrackPlayback = false;
  state.isLocalContextQueue = true;
  state.activeContextType = 'artist';
  state.activeContextId = artist.id || state.selectedArtistId || '';
  state.activeContextUri = '';
  state.activeContextName = artist.name || artist.title || 'Artista';
  const artistPrevRaw = idx > 0 ? tracks.slice(0, idx) : [];
  state.playbackHistory = ((typeof normalizeApiTrack === 'function')
    ? artistPrevRaw.map(normalizeApiTrack).filter(Boolean)
    : artistPrevRaw).slice(-50);
  state.contextUpcomingTracks = upcoming;
  state.liveQueueTracks = (typeof normalizeApiTrack === 'function')
    ? upcoming.map(normalizeApiTrack).filter(Boolean)
    : upcoming;
  const cleanId = cleanTrackId(trackId || trackUri);

  applyTrackToUI({
    id: cleanId || trackId || trackUri || trackTitle,
    uri: trackUri,
    name: trackTitle,
    artist: trackArtist,
    album: (tracks[idx] && tracks[idx].album) ? tracks[idx].album : 'Top Tracks',
    thumb: trackThumb,
    cover: trackCover,
    coverLarge: trackCover,
    duration: trackDuration
  }, 0, true);

  openNowPlaying();

  // Reproducir directamente la lista de canciones del artista desde la pista elegida manteniendo el contexto local exacto
  const uris = tracks.slice(idx).map(t => t.uri).filter(Boolean);
  if (uris.length > 0) {
    playSpotifyUris(uris, upcoming, { keepLocalContext: true });
  } else if (trackUri) {
    playSpotifyUris([trackUri], upcoming, { keepLocalContext: true });
  }
}

// Click & Touch on Populares track
const artistTracklistEl = document.getElementById('artistTracklist');
if (artistTracklistEl) {
  let touchStartT = 0;
  let touchStartY = 0;
  let touchMoved = false;

  artistTracklistEl.addEventListener('touchstart', (e) => {
    if (e.touches && e.touches.length === 1) {
      touchStartT = Date.now();
      touchStartY = e.touches[0].clientY;
      touchMoved = false;
    }
  }, { passive: true });

  artistTracklistEl.addEventListener('touchmove', (e) => {
    if (e.touches && e.touches.length === 1 && Math.abs(e.touches[0].clientY - touchStartY) > 12) {
      touchMoved = true;
    }
  }, { passive: true });

  artistTracklistEl.addEventListener('touchend', (e) => {
    if (touchMoved || Date.now() - touchStartT > 650) return;
    const item = e.target.closest('.artist-track-item');
    if (item && !e.target.closest('.artist-track-like-btn, .artist-track-more-btn')) {
      e.stopPropagation();
      e.preventDefault();
      handleArtistTrackSelect(item);
    }
  });

  artistTracklistEl.addEventListener('click', (e) => {
    const likeBtn = e.target.closest('.artist-track-like-btn');
    if (likeBtn) {
      e.stopPropagation();
      const trackId = likeBtn.getAttribute('data-track-id');
      const trackTitle = likeBtn.getAttribute('data-track-title') || '';
      const artist = liveCatalog.entities[state.selectedArtistId];
      toggleLikeTrack(trackId, { title: trackTitle, artist: artist ? (artist.name || artist.title) : '' });
      return;
    }
    if (e.target.closest('.artist-track-more-btn')) return;

    const item = e.target.closest('.artist-track-item');
    if (!item) return;
    handleArtistTrackSelect(item);
  });
}

// Dedicated Lyrics Button Click Handler (Apple Music style)
if (npToggleLyricsBtn) {
  bindTouchButton(npToggleLyricsBtn, (e) => {
    if (!state.hasValidLyrics && !state.lyricsLoading && state.playingTrackTitle && typeof ensureLyricsLoadedForCurrentTrack === 'function') {
      state.userPrefersLyrics = true;
      state.userForcedCentered = false;
      state.nowPlayingMode = 'lyrics';
      ensureLyricsLoadedForCurrentTrack('manual');
      updateNowPlayingRightPanelMode();
      return;
    }

    const hasLyrics = Boolean(state.hasValidLyrics || state.lyricsLoading);
    if (!hasLyrics) return;

    if (state.nowPlayingMode === 'lyrics') {
      state.nowPlayingMode = 'centered';
      state.userForcedCentered = true;
    } else {
      state.nowPlayingMode = 'lyrics';
      state.userPrefersLyrics = true;
      state.userForcedCentered = false;
    }
    updateNowPlayingRightPanelMode();
  });
}

// Dedicated Lyrics Translation Button Click Handler (Apple Music style)
if (npToggleTranslateBtn) {
  bindTouchButton(npToggleTranslateBtn, () => {
    if (typeof toggleLyricsTranslationMode === 'function') {
      toggleLyricsTranslationMode();
    }
  });
}

// Dedicated Queue Button Click Handler (Apple Music style)
if (npToggleQueueBtn) {
  bindTouchButton(npToggleQueueBtn, (e) => {
    if (state.nowPlayingMode === 'queue') {
      state.nowPlayingMode = 'centered';
      state.userForcedCentered = true;
    } else {
      state.nowPlayingMode = 'queue';
      state.userPrefersLyrics = false;
      state.userForcedCentered = false;
      if (spotifyAuth.accessToken) fetchAndRenderQueueForCurrentTrack(null, { force: false });
    }
    updateNowPlayingRightPanelMode();
  });
}

// Tap Cover Art -> Smoothly toggle between Centered Immersive Mode and Split View
if (npCoverArt) {
  npCoverArt.addEventListener('click', (e) => {
    e.stopPropagation();
    const hasLyrics = Boolean(state.hasValidLyrics || state.lyricsLoading);
    const hasQueue = Boolean(Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0);

    if (state.nowPlayingMode === 'centered') {
      state.userForcedCentered = false;
      if (hasLyrics) state.nowPlayingMode = 'lyrics';
      else if (hasQueue) state.nowPlayingMode = 'queue';
    } else {
      state.nowPlayingMode = 'centered';
      state.userForcedCentered = true;
    }
    updateNowPlayingRightPanelMode();
  });
}

// Expose helper so hardware/UI or console can also toggle directly
window.toggleLyricsQueueView = function () {
  if (state.nowPlayingMode === 'centered') {
    state.nowPlayingMode = state.hasValidLyrics ? 'lyrics' : 'queue';
  } else {
    state.nowPlayingMode = 'centered';
  }
  updateNowPlayingRightPanelMode();
};

// Immediate event from native Librespot playback engine on track change
window.onNativeTrackChanged = function (trackId) {
  lyrLog(`native track_changed id=${trackId}`);
  pollSpotifyCurrentPlayback();
};

window.onNativePlaybackStateChanged = function (isPlaying) {
  if (Date.now() < state.userIntent.expiresAt && state.userIntent.type === 'play_pause') {
    if (Boolean(isPlaying) !== state.userIntent.targetIsPlaying) return;
  }
  state.isPlaying = !!isPlaying;
  if (state.isPlaying) {
    if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(false);
    if (typeof window.wakeRenderLoop === 'function') window.wakeRenderLoop();
  }
  updatePlayPauseIcons();
};

// "Ver cola ›" Expand / Collapse Queue Button
if (npQueueSeeAllBtn) {
  npQueueSeeAllBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    state.queueExpanded = !state.queueExpanded;
    renderQueuePanelUI();
  });
}

// Album Shuffle Button
document.getElementById('albumShuffleBtn').addEventListener('click', () => {
  startAlbumOrPlaylistPlayback(true);
});

// Mini-Player Horizontal Swipe (Left = Next Track, Right = Previous Track) + Tap to Open Now Playing
let miniSwipeSuppressClickUntil = 0;
(function initMiniPlayerSwipeGestures() {
  if (!miniPlayer) return;
  const contentEl = miniPlayer.querySelector('.mini-player-left');
  if (!contentEl) return;

  let active = false;
  let horizontalLocked = false;
  let startX = 0;
  let startY = 0;
  let lastDx = 0;
  const SWIPE_LOCK_PX = 10;
  const SWIPE_COMMIT_PX = 48;
  const MAX_DRAG_PX = 76;

  function resetSlide(animate = true) {
    contentEl.style.transition = animate
      ? 'transform 0.32s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.28s ease'
      : 'none';
    contentEl.style.transform = '';
    contentEl.style.opacity = '';
    if (animate) {
      setTimeout(() => {
        if (!active) contentEl.style.transition = '';
      }, 340);
    }
  }

  miniPlayer.addEventListener('touchstart', (e) => {
    if (!e.touches || e.touches.length !== 1) return;
    if (e.target && e.target.closest && e.target.closest('.mini-ctrl-btn')) return;
    active = true;
    horizontalLocked = false;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    lastDx = 0;
    contentEl.style.transition = 'none';
  }, { passive: true });

  miniPlayer.addEventListener('touchmove', (e) => {
    if (!active || !e.touches || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY;

    if (!horizontalLocked) {
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > SWIPE_LOCK_PX) {
        active = false;
        resetSlide(false);
        return;
      }
      if (Math.abs(dx) >= SWIPE_LOCK_PX && Math.abs(dx) > Math.abs(dy) * 1.2) {
        horizontalLocked = true;
      } else {
        return;
      }
    }

    if (e.cancelable) e.preventDefault();
    lastDx = dx;
    const clamped = Math.max(-MAX_DRAG_PX, Math.min(MAX_DRAG_PX, dx * 0.72));
    const fade = Math.max(0.45, 1 - (Math.abs(clamped) / (MAX_DRAG_PX * 1.65)));
    contentEl.style.transform = `translate3d(${clamped.toFixed(1)}px, 0, 0)`;
    contentEl.style.opacity = fade.toFixed(2);
  }, { passive: false });

  function finishSwipe() {
    if (!active) return;
    active = false;
    if (!horizontalLocked) {
      resetSlide(false);
      return;
    }

    miniSwipeSuppressClickUntil = Date.now() + 420;
    if (lastDx <= -SWIPE_COMMIT_PX) {
      if (typeof Haptics !== 'undefined' && typeof Haptics.impact === 'function') Haptics.impact('light');
      contentEl.style.transition = 'transform 0.16s ease-out, opacity 0.16s ease-out';
      contentEl.style.transform = 'translate3d(-36px, 0, 0)';
      contentEl.style.opacity = '0.15';
      skipNextTrack();
      setTimeout(() => {
        contentEl.style.transition = 'none';
        contentEl.style.transform = 'translate3d(26px, 0, 0)';
        contentEl.style.opacity = '0.25';
        requestAnimationFrame(() => resetSlide(true));
      }, 150);
    } else if (lastDx >= SWIPE_COMMIT_PX) {
      if (typeof Haptics !== 'undefined' && typeof Haptics.impact === 'function') Haptics.impact('light');
      contentEl.style.transition = 'transform 0.16s ease-out, opacity 0.16s ease-out';
      contentEl.style.transform = 'translate3d(36px, 0, 0)';
      contentEl.style.opacity = '0.15';
      skipPrevTrack();
      setTimeout(() => {
        contentEl.style.transition = 'none';
        contentEl.style.transform = 'translate3d(-26px, 0, 0)';
        contentEl.style.opacity = '0.25';
        requestAnimationFrame(() => resetSlide(true));
      }, 150);
    } else {
      resetSlide(true);
    }
    horizontalLocked = false;
    lastDx = 0;
  }

  miniPlayer.addEventListener('touchend', finishSwipe, { passive: true });
  miniPlayer.addEventListener('touchcancel', () => {
    active = false;
    horizontalLocked = false;
    lastDx = 0;
    resetSlide(true);
  }, { passive: true });
})();

// Mini-Player Click -> Opens Apple Music Now Playing Overlay
miniPlayer.addEventListener('click', (e) => {
  if (Date.now() < miniSwipeSuppressClickUntil) return;
  if (e.target.closest('.mini-ctrl-btn')) return;
  openNowPlaying();
});

async function resolveSavedContextForResume(trackId, trackUri) {
  const cid = cleanTrackId(trackId || trackUri);
  if (!cid && !trackUri) return null;

  const saved = (typeof loadLastPlayedTrack === 'function') ? loadLastPlayedTrack() : null;
  const savedCid = saved ? cleanTrackId(saved.id || saved.uri) : '';
  const savedMatchesTrack = Boolean(saved && ((cid && savedCid === cid) || (trackUri && saved.uri === trackUri)));
  const snap = (typeof loadPlaybackContextSnapshot === 'function')
    ? loadPlaybackContextSnapshot(cid, trackUri || '')
    : null;

  const ctxType = state.activeContextType || (savedMatchesTrack ? (saved.contextType || '') : '') || (snap ? (snap.contextType || '') : '');
  const ctxId = state.activeContextId || (savedMatchesTrack ? (saved.contextId || '') : '') || (snap ? (snap.contextId || '') : '');
  const ctxUri = state.activeContextUri || (savedMatchesTrack ? (saved.contextUri || '') : '') || (snap ? (snap.contextUri || '') : '');
  const ctxName = state.activeContextName || (savedMatchesTrack ? (saved.contextName || '') : '') || (snap ? (snap.contextName || '') : '');

  // 0. Restauración instantánea (0ms) desde snapshot de cola persistido: funciona a cualquier profundidad (#595/620+) y conserva orden Shuffle
  if (
    (ctxType === 'liked' || ctxType === 'artist') &&
    snap &&
    snap.contextType === ctxType &&
    Array.isArray(snap.upcoming) &&
    snap.upcoming.length > 0
  ) {
    const upcoming = snap.upcoming;
    const prev = Array.isArray(snap.history) ? snap.history : [];
    state.isLocalContextQueue = true;
    state.activeContextType = ctxType;
    state.activeContextId = ctxId || (ctxType === 'liked' ? 'liked_songs' : '');
    state.activeContextName = ctxName || (ctxType === 'liked' ? 'Tus me gusta' : 'Artista');
    state.contextUpcomingTracks = upcoming;
    state.liveQueueTracks = (typeof normalizeApiTrack === 'function')
      ? upcoming.map(normalizeApiTrack).filter(Boolean)
      : upcoming;
    if (prev.length > 0) {
      state.playbackHistory = ((typeof normalizeApiTrack === 'function')
        ? prev.map(normalizeApiTrack).filter(Boolean)
        : prev).slice(-50);
    }
    const curUri = trackUri || (cid ? `spotify:track:${cid}` : '');
    const uris = [curUri, ...upcoming.slice(0, 79).map(t => t && t.uri)].filter(Boolean);
    if (uris.length > 0) {
      return { mode: 'local_uris', uris, upcoming };
    }
  }

  if (ctxType === 'liked') {
    const mapLikedItems = (items, startNum = 1) => items
      .filter(i => i && i.track && !i.track.is_local && i.track.is_playable !== false && i.track.uri && !i.track.uri.startsWith('spotify:local:'))
      .map((i, idx) => {
        const imgs = (i.track.album && Array.isArray(i.track.album.images)) ? i.track.album.images : [];
        return {
          num: startNum + idx,
          id: i.track.id,
          uri: i.track.uri,
          title: i.track.name,
          artist: i.track.artists ? i.track.artists.map(a => a.name).join(', ') : '',
          album: i.track.album ? i.track.album.name : '',
          thumb: imgs.length > 0 ? getSpotifyImage(imgs, 'small') : DEFAULT_ALBUM_COVER,
          cover: imgs.length > 0 ? getSpotifyImage(imgs, 'medium') : DEFAULT_ALBUM_COVER,
          coverLarge: imgs.length > 0 ? getSpotifyImage(imgs, 'large') : DEFAULT_ALBUM_COVER,
          duration: Math.round((i.track.duration_ms || 200000) / 1000)
        };
      });

    let tracks = Array.isArray(liveCatalog.likedTracks) ? liveCatalog.likedTracks : [];
    const likedEntity = liveCatalog.entities && liveCatalog.entities['liked_songs'];
    const findTrackIdx = (arr) => arr.findIndex(t =>
      (cid && cleanTrackId(t.id || t.uri) === cid) || (trackUri && t.uri === trackUri)
    );

    let idx = findTrackIdx(tracks);

    // Si no está en las ya cargadas (ej. canción #595 de 620 tras actualizar la app), paginar /me/tracks hasta encontrarla
    if (idx < 0 && spotifyAuth.accessToken && !(likedEntity && likedEntity.isLoadingMoreTracks)) {
      try {
        const seenKeys = new Set();
        tracks.forEach(t => {
          if (t && t.uri) seenKeys.add(t.uri);
          if (t && t.id) seenKeys.add(t.id);
        });
        let offset = (likedEntity && typeof likedEntity.tracksNextOffset === 'number')
          ? likedEntity.tracksNextOffset
          : tracks.length;
        let total = (likedEntity && typeof likedEntity.tracksTotal === 'number')
          ? likedEntity.tracksTotal
          : Infinity;
        const maxExtraPages = 16; // Hasta +800 canciones adicionales
        for (let page = 0; page < maxExtraPages && offset < total; page++) {
          if (likedEntity && likedEntity.isLoadingMoreTracks) break;
          const res = await spotifyFetch(`/me/tracks?offset=${offset}&limit=50`);
          if (!res || !Array.isArray(res.items) || res.items.length === 0) break;
          if (typeof res.total === 'number') total = res.total;
          offset += res.items.length;
          const fresh = mapLikedItems(res.items, tracks.length + 1).filter(t => !(t.uri && seenKeys.has(t.uri)) && !(t.id && seenKeys.has(t.id)));
          fresh.forEach(t => {
            if (t.uri) seenKeys.add(t.uri);
            if (t.id) seenKeys.add(t.id);
          });
          if (fresh.length > 0) {
            if (likedEntity && Array.isArray(likedEntity.tracks)) {
              likedEntity.tracks.push(...fresh);
              tracks = likedEntity.tracks;
            } else {
              tracks = tracks.concat(fresh);
            }
            liveCatalog.likedTracks = tracks;
            fresh.forEach(t => { if (t.id) liveCatalog.likedTrackIds.add(t.id); });
          }
          if (likedEntity) {
            likedEntity.tracksNextOffset = offset;
            likedEntity.tracksTotal = Number.isFinite(total) ? total : likedEntity.tracksTotal;
            likedEntity.hasMoreTracks = offset < total;
          }
          idx = findTrackIdx(tracks);
          if (idx >= 0) {
            // Si está justo al final de la página recién traída y quedan más en Spotify, traer 1 página extra para tener cola
            if ((tracks.length - 1 - idx) < 12 && offset < total && !(likedEntity && likedEntity.isLoadingMoreTracks)) {
              const extraRes = await spotifyFetch(`/me/tracks?offset=${offset}&limit=50`).catch(() => null);
              if (extraRes && Array.isArray(extraRes.items) && extraRes.items.length > 0) {
                offset += extraRes.items.length;
                const extraFresh = mapLikedItems(extraRes.items, tracks.length + 1).filter(t => !(t.uri && seenKeys.has(t.uri)) && !(t.id && seenKeys.has(t.id)));
                extraFresh.forEach(t => {
                  if (t.uri) seenKeys.add(t.uri);
                  if (t.id) seenKeys.add(t.id);
                });
                if (extraFresh.length > 0) {
                  if (likedEntity && Array.isArray(likedEntity.tracks)) {
                    likedEntity.tracks.push(...extraFresh);
                    tracks = likedEntity.tracks;
                  } else {
                    tracks = tracks.concat(extraFresh);
                  }
                  liveCatalog.likedTracks = tracks;
                  extraFresh.forEach(t => { if (t.id) liveCatalog.likedTrackIds.add(t.id); });
                }
                if (likedEntity) {
                  likedEntity.tracksNextOffset = offset;
                  likedEntity.hasMoreTracks = offset < total;
                }
              }
            }
            break;
          }
        }
      } catch (e) { }
    }

    if (idx >= 0) {
      const upcoming = tracks.slice(idx + 1);
      const prev = tracks.slice(0, idx);
      state.isLocalContextQueue = true;
      state.activeContextType = 'liked';
      state.activeContextId = 'liked_songs';
      state.activeContextName = 'Tus me gusta';
      state.contextUpcomingTracks = upcoming;
      state.liveQueueTracks = (typeof normalizeApiTrack === 'function')
        ? upcoming.map(normalizeApiTrack).filter(Boolean)
        : upcoming;
      state.playbackHistory = ((typeof normalizeApiTrack === 'function')
        ? prev.map(normalizeApiTrack).filter(Boolean)
        : prev).slice(-50);
      if (typeof savePlaybackContextSnapshot === 'function') {
        savePlaybackContextSnapshot(cid, trackUri);
      }
      const curUri = tracks[idx].uri || trackUri || (cid ? `spotify:track:${cid}` : '');
      const uris = [curUri, ...upcoming.slice(0, 79).map(t => t.uri)].filter(Boolean);
      return { mode: 'local_uris', uris, upcoming };
    }
  }

  if (ctxType === 'artist' && ctxId) {
    const artist = liveCatalog.entities[ctxId];
    let tracks = (artist && Array.isArray(artist.tracks)) ? artist.tracks : [];
    if (tracks.length === 0 && spotifyAuth.accessToken) {
      try {
        const rawArtId = String(ctxId).replace(/^art_/, '');
        if (/^[0-9A-Za-z]{22}$/.test(rawArtId)) {
          const topRes = await spotifyFetch(`/artists/${encodeURIComponent(rawArtId)}/top-tracks?market=from_token`);
          if (topRes && Array.isArray(topRes.tracks) && topRes.tracks.length > 0) {
            tracks = topRes.tracks.map((tr, i) => {
              const imgs = (tr.album && Array.isArray(tr.album.images)) ? tr.album.images : [];
              return {
                num: i + 1,
                id: tr.id,
                uri: tr.uri,
                title: tr.name,
                artist: tr.artists ? tr.artists.map(a => a.name).join(', ') : '',
                album: tr.album ? tr.album.name : '',
                thumb: imgs.length > 0 ? getSpotifyImage(imgs, 'small') : DEFAULT_ALBUM_COVER,
                cover: imgs.length > 0 ? getSpotifyImage(imgs, 'medium') : DEFAULT_ALBUM_COVER,
                coverLarge: imgs.length > 0 ? getSpotifyImage(imgs, 'large') : DEFAULT_ALBUM_COVER,
                duration: Math.round((tr.duration_ms || 200000) / 1000)
              };
            });
          }
        }
      } catch (e) { }
    }
    const idx = tracks.findIndex(t =>
      (cid && cleanTrackId(t.id || t.uri) === cid) || (trackUri && t.uri === trackUri)
    );
    if (idx >= 0) {
      const upcoming = tracks.slice(idx + 1);
      const prev = tracks.slice(0, idx);
      state.isLocalContextQueue = true;
      state.activeContextType = 'artist';
      state.activeContextId = ctxId;
      state.activeContextName = (artist && (artist.name || artist.title)) || ctxName || 'Artista';
      state.contextUpcomingTracks = upcoming;
      state.liveQueueTracks = (typeof normalizeApiTrack === 'function')
        ? upcoming.map(normalizeApiTrack).filter(Boolean)
        : upcoming;
      state.playbackHistory = ((typeof normalizeApiTrack === 'function')
        ? prev.map(normalizeApiTrack).filter(Boolean)
        : prev).slice(-50);
      if (typeof savePlaybackContextSnapshot === 'function') {
        savePlaybackContextSnapshot(cid, trackUri);
      }
      const curUri = tracks[idx].uri || trackUri || (cid ? `spotify:track:${cid}` : '');
      const uris = [curUri, ...upcoming.slice(0, 79).map(t => t.uri)].filter(Boolean);
      return { mode: 'local_uris', uris, upcoming };
    }
  }

  if ((ctxType === 'playlist' || ctxType === 'album') && ctxUri) {
    state.isLocalContextQueue = false;
    state.activeContextType = ctxType;
    state.activeContextId = ctxId;
    state.activeContextUri = ctxUri;
    state.activeContextName = ctxName;
    if (snap && snap.contextUri === ctxUri && Array.isArray(snap.upcoming) && snap.upcoming.length > 0) {
      state.contextUpcomingTracks = snap.upcoming;
      state.liveQueueTracks = snap.upcoming;
    }
    return { mode: 'context_uri', contextUri: ctxUri };
  }

  return null;
}

async function playCloudItemDirectly(cloudPb, cloudItem) {
  const posMs = Math.max(0, Math.floor((cloudPb && cloudPb.progress_ms) || 0));
  const ctxUri = (cloudPb && cloudPb.context && cloudPb.context.uri) ? String(cloudPb.context.uri) : '';
  const isPlayableContext = ctxUri.startsWith('spotify:album:') || ctxUri.startsWith('spotify:playlist:') || ctxUri.startsWith('spotify:artist:');
  if (isPlayableContext) {
    const ctxRes = await playSpotifyContext(ctxUri, { uri: cloudItem.uri }, [], {
      positionMs: posMs,
      preserveShuffle: true,
      suppressErrorUI: true
    });
    if (ctxRes && !ctxRes.error) return ctxRes;
  }
  const restored = await resolveSavedContextForResume(cloudItem.id, cloudItem.uri);
  if (restored && restored.mode === 'local_uris' && restored.uris.length > 0) {
    if (state.nowPlayingMode === 'queue' && typeof renderQueuePanelUI === 'function') {
      renderQueuePanelUI();
    }
    return playSpotifyUris(restored.uris, restored.upcoming, { positionMs: posMs, keepLocalContext: true });
  }
  if (restored && restored.mode === 'context_uri' && restored.contextUri) {
    const ctxRes = await playSpotifyContext(restored.contextUri, { uri: cloudItem.uri }, [], {
      positionMs: posMs,
      preserveShuffle: true,
      suppressErrorUI: true
    });
    if (ctxRes && !ctxRes.error) return ctxRes;
  }
  return playSpotifyTrackUri(cloudItem.uri, [], { positionMs: posMs });
}

async function tryResumeCloudOrFallbackOnLocalSdk(devId, cmdSeq, preloadedCloudPbPromise) {
  let cloudPb = null;
  try {
    cloudPb = preloadedCloudPbPromise ? await preloadedCloudPbPromise : await spotifyFetch('/me/player');
  } catch (e) { }
  if (cmdSeq !== playbackActionSeq) return true;

  const cloudItem = (cloudPb && cloudPb.item && cloudPb.item.uri) ? cloudPb.item : null;
  const cloudCid = cloudItem ? cleanTrackId(cloudItem.id || cloudItem.uri) : '';
  const currentCid = cleanTrackId(state.playingTrackId || state.playingTrackUri);
  const shouldResumeCloud = Boolean(
    cloudItem && (state.isCachedPlaceholderTrack || (cloudCid && currentCid && cloudCid === currentCid))
  );

  if (shouldResumeCloud) {
    const progressSec = Math.max(0, (cloudPb.progress_ms || 0) / 1000);
    applyTrackToUI(cloudItem, progressSec, true, 'poll');
    const cloudDev = (cloudPb && cloudPb.device) ? cloudPb.device : null;
    const isLiveExternalSession = Boolean(
      cloudDev &&
      cloudDev.is_active &&
      cloudDev.id &&
      cloudDev.id !== devId &&
      !(cloudDev.name || '').includes('SpotiEcho')
    );

    if (!isLiveExternalSession) {
      await playCloudItemDirectly(cloudPb, cloudItem);
      return true;
    }

    const okTransfer = await transferPlaybackToDevice(devId, true, { silent: true });
    if (cmdSeq !== playbackActionSeq) return true;
    if (okTransfer) {
      setTimeout(() => {
        if (cmdSeq === playbackActionSeq && typeof pollSpotifyCurrentPlayback === 'function') {
          pollSpotifyCurrentPlayback();
        }
      }, 900);
      setTimeout(async () => {
        try {
          if (cmdSeq !== playbackActionSeq || !state.isPlaying || !isLocalWebPlayerActive()) return;
          if (!webPlayer || typeof webPlayer.getCurrentState !== 'function') return;
          const sdkState = await webPlayer.getCurrentState();
          if (cmdSeq !== playbackActionSeq || !state.isPlaying) return;
          if (sdkState && sdkState.track_window && sdkState.track_window.current_track) {
            if (sdkState.paused) {
              activateWebPlayerAudio();
              if (typeof webPlayer.resume === 'function') {
                await webPlayer.resume().catch(() => { });
              }
            } else if (typeof setPlaybackBuffering === 'function') {
              setPlaybackBuffering(false);
            }
            return;
          }
          // El transfer devolvió 204 sin cargar pista real en el SDK local: reproducir directamente
          await playCloudItemDirectly(cloudPb, cloudItem);
        } catch (e) { }
      }, 1200);
      return true;
    }
    await playCloudItemDirectly(cloudPb, cloudItem);
    return true;
  }

  if (state.playingTrackUri) {
    const durSec = Math.max(0, Number(state.durationSec) || 0);
    const curSec = Math.max(0, Number(state.currentTimeSec) || 0);
    // Resume from saved position unless we are already at the very end of the track
    const savedPosMs = (curSec >= 1 && (!durSec || curSec < durSec - 3))
      ? Math.floor(curSec * 1000)
      : 0;
    const restored = await resolveSavedContextForResume(state.playingTrackId, state.playingTrackUri);
    if (restored && restored.mode === 'local_uris' && restored.uris.length > 0) {
      if (state.nowPlayingMode === 'queue' && typeof renderQueuePanelUI === 'function') {
        renderQueuePanelUI();
      }
      await playSpotifyUris(restored.uris, restored.upcoming, { keepLocalContext: true, positionMs: savedPosMs });
      return true;
    }
    if (restored && restored.mode === 'context_uri' && restored.contextUri) {
      const ctxRes = await playSpotifyContext(restored.contextUri, { uri: state.playingTrackUri }, [], {
        positionMs: savedPosMs,
        preserveShuffle: true,
        suppressErrorUI: true
      });
      if (ctxRes && !ctxRes.error) return true;
    }
    const existingUpcoming = Array.isArray(state.contextUpcomingTracks) ? state.contextUpcomingTracks : [];
    if (
      existingUpcoming.length === 0 &&
      !state.activeContextType &&
      savedPosMs < 5000 &&
      typeof playSingleTrackWithAutoplay === 'function'
    ) {
      await playSingleTrackWithAutoplay({
        id: state.playingTrackId || cleanTrackId(state.playingTrackUri),
        uri: state.playingTrackUri,
        name: state.playingTrackTitle || 'Track',
        artist: state.playingArtist || '',
        artists: state.playingArtists,
        album: state.playingAlbumTitle || '',
        cover: state.playingCover,
        thumb: state.playingThumb,
        duration: durSec || undefined
      });
      return true;
    }
    await playSpotifyTrackUri(state.playingTrackUri, existingUpcoming, { positionMs: savedPosMs });
    return true;
  }
  return false;
}

let resumeWatchdogTimer = null;

function scheduleLocalSdkResumeWatchdog(cmdSeq, posBeforeMs, trackUri, deviceId) {
  clearTimeout(resumeWatchdogTimer);
  const devId = deviceId || webPlayerDeviceId;
  if (!devId || !webPlayer || typeof webPlayer.getCurrentState !== 'function') return;

  resumeWatchdogTimer = setTimeout(async () => {
    resumeWatchdogTimer = null;
    if (cmdSeq !== playbackActionSeq || !state.isPlaying) return;
    if (!isLocalWebPlayerActive()) return;

    try {
      const postState = await webPlayer.getCurrentState();
      if (cmdSeq !== playbackActionSeq || !state.isPlaying) return;

      const postPos = (postState && typeof postState.position === 'number') ? postState.position : posBeforeMs;
      const advancedMs = postPos - posBeforeMs;
      const stillStalled = !postState || postState.paused === true || advancedMs < 120;

      if (typeof logAppEvent === 'function') {
        logAppEvent(stillStalled ? 'PLAY_SLOW' : 'RESUME', `ResumeWatchdog 950ms: ${stillStalled ? 'STALLED' : 'OK'}`, {
          seq: cmdSeq,
          posBefore: Math.round(posBeforeMs),
          postPos: Math.round(postPos),
          advMs: Math.round(advancedMs),
          paused: postState ? Boolean(postState.paused) : 'null',
          loading: postState ? Boolean(postState.loading) : 'null',
          sdkTrack: (postState && postState.track_window && postState.track_window.current_track)
            ? (postState.track_window.current_track.name || postState.track_window.current_track.id)
            : 'none'
        });
      }

      if (!stillStalled) {
        if (typeof webPlayerResumeStale !== 'undefined') webPlayerResumeStale = false;
        return;
      }

      // Classic Android Chrome EME audio sink stall after backgrounding:
      // Re-issue PUT /me/player/play at the exact same track & position_ms to reopen audio stream cleanly!
      const targetUri = (postState && postState.track_window && postState.track_window.current_track && postState.track_window.current_track.uri)
        || trackUri
        || state.playingTrackUri;
      const resumePosMs = Math.max(0, Math.round(posBeforeMs || ((state.currentTimeSec || 0) * 1000)));

      if (typeof logAppEvent === 'function') {
        logAppEvent('RESUME', `SDK mudo tras background -> auto-recovery PUT /play en ${Math.round(resumePosMs / 1000)}s`, {
          uri: targetUri || 'none',
          dev: devId ? devId.slice(0, 8) : 'none'
        });
      }
      activateWebPlayerAudio(true);

      if (targetUri && spotifyAuth.accessToken) {
        const trackId = (typeof cleanTrackId === 'function') ? cleanTrackId(targetUri) : '';
        const restored = (typeof resolveSavedContextForResume === 'function')
          ? await resolveSavedContextForResume(trackId || state.playingTrackId, targetUri)
          : null;
        if (cmdSeq !== playbackActionSeq || !state.isPlaying) return;

        let bodyPayload = null;
        if (restored && restored.mode === 'context_uri' && restored.contextUri) {
          bodyPayload = {
            context_uri: restored.contextUri,
            offset: { uri: targetUri },
            position_ms: resumePosMs
          };
        } else {
          const upcoming = Array.isArray(state.contextUpcomingTracks)
            ? state.contextUpcomingTracks.map(t => t && t.uri).filter(Boolean).slice(0, 40)
            : [];
          const uris = [targetUri, ...upcoming.filter(u => u !== targetUri)];
          bodyPayload = {
            uris,
            position_ms: resumePosMs
          };
        }

        const res = await spotifyFetch(`/me/player/play?device_id=${encodeURIComponent(devId)}`, {
          method: 'PUT',
          body: JSON.stringify(bodyPayload)
        });
        if (cmdSeq !== playbackActionSeq) return;
        const runFullSdkEmeReconnect = async (why) => {
          if (cmdSeq !== playbackActionSeq || !state.isPlaying) return;
          if (typeof logAppEvent === 'function') {
            logAppEvent('RESUME', `EME/SDK atascado (${why}) -> reconectando SDK y relanzando pista`, {
              uri: targetUri,
              posMs: resumePosMs
            });
          }
          const freshId = await reconnectWebPlayer(why, 5500);
          if (!freshId || cmdSeq !== playbackActionSeq || !state.isPlaying) return;
          activateWebPlayerAudio(true);
          await executeSpotifyPlay(bodyPayload, cmdSeq, { preserveShuffle: true });
        };

        if (res && !res.error) {
          if (typeof logAppEvent === 'function') {
            logAppEvent('RESUME', 'Auto-recovery PUT /play 204 OK -> llamando webPlayer.resume()', {
              mode: bodyPayload.context_uri ? 'context' : 'uris',
              posMs: resumePosMs
            });
          }
          if (typeof webPlayerResumeStale !== 'undefined') webPlayerResumeStale = false;
          if (typeof webPlayer.resume === 'function') {
            await webPlayer.resume().catch(err => {
              if (typeof logAppEvent === 'function') {
                logAppEvent('SDK_ERR', `Auto-recovery webPlayer.resume() error: ${(err && err.message) || err}`);
              }
            });
          }
          if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(false);
          setTimeout(pollSpotifyCurrentPlayback, 700);
          // Verify the track actually started advancing after PUT /play; if EME session is wedged on this track, reconnect SDK!
          setTimeout(async () => {
            try {
              if (cmdSeq !== playbackActionSeq || !state.isPlaying || !isLocalWebPlayerActive()) return;
              if (!webPlayer || typeof webPlayer.getCurrentState !== 'function') return;
              const verifyState = await webPlayer.getCurrentState();
              if (cmdSeq !== playbackActionSeq || !state.isPlaying) return;
              const verifyPos = (verifyState && typeof verifyState.position === 'number') ? verifyState.position : resumePosMs;
              const verifyAdv = verifyPos - resumePosMs;
              if (!verifyState || verifyState.paused === true || (verifyAdv >= 0 && verifyAdv < 100 && Math.abs(verifyPos - resumePosMs) < 100)) {
                await runFullSdkEmeReconnect('resume_stalled_eme');
              }
            } catch (_) {}
          }, 1100);
        } else {
          if (typeof logAppEvent === 'function') {
            const st = (res && (res._status || (res.error && res.error.status))) || 0;
            const msg = (res && res.error && (res.error.message || res.error.reason)) || 'no_response';
            logAppEvent('PLAY_ERR', `Auto-recovery PUT /play FALLÓ (${st}): ${msg} -> reconectando SDK`, {
              uri: targetUri,
              dev: devId ? devId.slice(0, 8) : 'none'
            });
          }
          await runFullSdkEmeReconnect('resume_put_failed');
        }
      }
    } catch (e) {
      if (typeof logAppEvent === 'function') {
        logAppEvent('SDK_ERR', `ResumeWatchdog exception: ${(e && e.message) || e}`);
      }
    }
  }, 650);
}

async function togglePlayPause() {
  const t0 = performance.now();
  activateWebPlayerAudio(true);
  if (typeof triggerNativeHaptic === 'function') triggerNativeHaptic(8);
  if (state.isPlaying && state.isBuffering && (Date.now() - (state.bufferingStartedAt || 0)) < 1200) {
    if (typeof logAppEvent === 'function') {
      logAppEvent('PLAY_SLOW', 'togglePlayPause ignorado (buffering <1.2s)');
    }
    return;
  }

  clearTimeout(resumeWatchdogTimer);
  state.isPlaying = !state.isPlaying;
  const cmdSeq = lockUserPlaybackIntent('play_pause', {
    durationMs: 3200,
    targetIsPlaying: state.isPlaying
  });
  updatePlayPauseIcons();

  if (typeof logAppEvent === 'function') {
    logAppEvent('PLAY', `togglePlayPause -> ${state.isPlaying ? 'PLAY' : 'PAUSE'}`, {
      seq: cmdSeq,
      track: state.playingTrackTitle || '',
      id: (state.playingTrackId || '').slice(0, 10),
      posSec: Math.round(state.currentTimeSec || 0),
      local: Boolean(isLocalWebPlayerActive()),
      webDev: webPlayerDeviceId ? webPlayerDeviceId.slice(0, 6) : 'none',
      actDev: spotifyAuth.activeDeviceId ? spotifyAuth.activeDeviceId.slice(0, 6) : 'none',
      stale: typeof webPlayerResumeStale !== 'undefined' ? Boolean(webPlayerResumeStale) : false,
      hidden: typeof document !== 'undefined' ? document.hidden : false
    });
  }

  if (!state.isPlaying && typeof setPlaybackBuffering === 'function') {
    setPlaybackBuffering(false);
  }

  if (state.isPlaying && !state.hasValidLyrics && !state.lyricsLoading && state.playingTrackTitle && typeof ensureLyricsLoadedForCurrentTrack === 'function') {
    ensureLyricsLoadedForCurrentTrack('play');
  }

  if (isLocalWebPlayerActive()) {
    try {
      if (!state.isPlaying && typeof webPlayer.pause === 'function') {
        if (typeof fadeOutWebPlayerBeforeStop === 'function') {
          await fadeOutWebPlayerBeforeStop(130);
        }
        await webPlayer.pause();
        if (typeof restoreWebPlayerVolumeImmediate === 'function') {
          restoreWebPlayerVolumeImmediate();
        }
        if (typeof logAppEvent === 'function') {
          logAppEvent('SDK', 'webPlayer.pause() resuelto', { seq: cmdSeq, ms: Math.round(performance.now() - t0) });
        }
        return;
      }
      if (state.isPlaying && typeof webPlayer.getCurrentState === 'function') {
        const localState = await webPlayer.getCurrentState();
        if (cmdSeq !== playbackActionSeq) return;
        if (typeof logAppEvent === 'function') {
          logAppEvent('SDK', `togglePlayPause getCurrentState`, {
            seq: cmdSeq,
            hasTrack: Boolean(localState && localState.track_window && localState.track_window.current_track),
            paused: localState ? Boolean(localState.paused) : 'null',
            posMs: localState ? Math.round(localState.position || 0) : -1,
            loading: localState ? Boolean(localState.loading) : 'null',
            ms: Math.round(performance.now() - t0)
          });
        }
        if (localState && localState.track_window && localState.track_window.current_track && typeof webPlayer.resume === 'function') {
          const posBefore = typeof localState.position === 'number' ? localState.position : Math.round((state.currentTimeSec || 0) * 1000);
          const curUri = localState.track_window.current_track.uri || state.playingTrackUri;
          if (typeof fadeInWebPlayer === 'function') {
            fadeInWebPlayer(180);
          }
          await webPlayer.resume();
          if (typeof logAppEvent === 'function') {
            logAppEvent('SDK', 'webPlayer.resume() resuelto -> watchdog 950ms', {
              seq: cmdSeq,
              posBefore: Math.round(posBefore),
              ms: Math.round(performance.now() - t0)
            });
          }
          if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(false);
          scheduleLocalSdkResumeWatchdog(cmdSeq, posBefore, curUri, webPlayerDeviceId);
          return;
        }
        if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(true);
        if (await tryResumeCloudOrFallbackOnLocalSdk(webPlayerDeviceId, cmdSeq, null)) {
          return;
        }
      }
    } catch (e) {
      if (typeof logAppEvent === 'function') {
        logAppEvent('SDK_ERR', `togglePlayPause local SDK error: ${(e && e.message) || e}`, { seq: cmdSeq });
      }
    }
  }

  if (spotifyAuth.accessToken) {
    if (state.isPlaying) {
      // Instant <10ms local IPC resume when Android native librespot already has this track loaded & paused
      const targetingLocalNative = typeof hasMobileNativeAudioEngine === 'function' && hasMobileNativeAudioEngine() && (
        !spotifyAuth.activeDeviceId ||
        !spotifyAuth.engineDeviceId ||
        spotifyAuth.activeDeviceId === spotifyAuth.engineDeviceId
      );
      if (targetingLocalNative && typeof isLocalNativeEngineDirectReady === 'function' && !isLocalNativeEngineDirectReady() && typeof waitForLocalNativeEngineReady === 'function') {
        if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(true, 'connecting');
        if (typeof logAppEvent === 'function') {
          logAppEvent('NATIVE', 'togglePlayPause: librespot reconectando -> esperando listo', { seq: cmdSeq });
        }
        const becameReady = await waitForLocalNativeEngineReady(9500, () => cmdSeq !== playbackActionSeq);
        if (cmdSeq !== playbackActionSeq) return;
        if (becameReady) {
          window.__nativeEngineSessionReset = true;
        }
      }
      if (typeof isLocalNativeEngineDirectReady === 'function' && isLocalNativeEngineDirectReady()) {
        const curCid = cleanTrackId(state.playingTrackId || state.playingTrackUri);
        const curUri = state.playingTrackUri || (curCid ? `spotify:track:${curCid}` : '');
        const posMs = Math.max(0, Math.round((state.currentTimeSec || 0) * 1000));
        const sessionWasReset = Boolean(window.__nativeEngineSessionReset);
        let engineHasCurrentTrack = false;
        if (!sessionWasReset) {
          try {
            const rawClk = typeof getNativeAudioClockJson === 'function' ? getNativeAudioClockJson() : null;
            const hw = rawClk ? JSON.parse(rawClk) : null;
            engineHasCurrentTrack = Boolean(hw && hw.trackId && (!curCid || cleanTrackId(hw.trackId) === curCid));
          } catch (_) { }
        }
        if (sessionWasReset && curUri && typeof executeSpotifyPlay === 'function') {
          if (typeof logAppEvent === 'function') {
            logAppEvent('NATIVE', `Session reset detectado -> recargando pista via LOAD_TRACKS (${Math.round(posMs / 1000)}s)`, { seq: cmdSeq });
          }
          if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(true);
          window.__nativeEngineSessionReset = false;
          await executeSpotifyPlay({ uris: [curUri], position_ms: posMs }, cmdSeq);
          return;
        }
        if (engineHasCurrentTrack && sendNativeEngineCommand('PLAY')) {
          const sentAt = Date.now();
          if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(false);
          if (typeof logAppEvent === 'function') {
            logAppEvent('NATIVE', 'IPC resume PLAY -> watchdog 900ms', { seq: cmdSeq, posMs });
          }
          if (curUri && typeof executeSpotifyPlay === 'function') {
            clearTimeout(resumeWatchdogTimer);
            resumeWatchdogTimer = setTimeout(() => {
              if (cmdSeq !== playbackActionSeq || !state.isPlaying) return;
              if ((window.__lastNativePlayingAt || 0) >= sentAt) return;
              let hwPlaying = false;
              try {
                const rawClk2 = typeof getNativeAudioClockJson === 'function' ? getNativeAudioClockJson() : null;
                const hw2 = rawClk2 ? JSON.parse(rawClk2) : null;
                hwPlaying = Boolean(hw2 && hw2.playing);
              } catch (_) { }
              if (hwPlaying) return;
              if (typeof logAppEvent === 'function') {
                logAppEvent('PLAY_SLOW', 'Watchdog 900ms: IPC PLAY sin audio (sesión vacía) -> recargando LOAD_TRACKS', { seq: cmdSeq, posMs });
              }
              if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(true);
              executeSpotifyPlay({ uris: [curUri], position_ms: posMs }, cmdSeq).catch(() => { });
            }, 900);
          }
          return;
        }
      }
      if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(true);
      const cloudPbPromise = spotifyFetch('/me/player').catch(() => null);
      const devId = await resolvePlaybackDeviceId();
      if (cmdSeq !== playbackActionSeq) return;

      if (devId && devId === webPlayerDeviceId && webPlayer) {
        try {
          const localState = (typeof webPlayer.getCurrentState === 'function') ? await webPlayer.getCurrentState() : null;
          if (cmdSeq !== playbackActionSeq) return;
          if (localState && localState.track_window && localState.track_window.current_track && typeof webPlayer.resume === 'function') {
            const posBefore = typeof localState.position === 'number' ? localState.position : Math.round((state.currentTimeSec || 0) * 1000);
            const curUri = localState.track_window.current_track.uri || state.playingTrackUri;
            if (typeof fadeInWebPlayer === 'function') {
            fadeInWebPlayer(180);
          }
          await webPlayer.resume();
            if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(false);
            scheduleLocalSdkResumeWatchdog(cmdSeq, posBefore, curUri, devId);
            return;
          }
        } catch (e) { }
        if (await tryResumeCloudOrFallbackOnLocalSdk(devId, cmdSeq, cloudPbPromise)) {
          return;
        }
      }

      const cloudPb = await cloudPbPromise;
      if (cmdSeq !== playbackActionSeq) return;

      const cloudHasItemOnTarget = Boolean(
        cloudPb &&
        cloudPb.item &&
        cloudPb.device &&
        cloudPb.device.id &&
        (!devId || cloudPb.device.id === devId)
      );

      if (!cloudHasItemOnTarget) {
        if (await tryResumeCloudOrFallbackOnLocalSdk(devId, cmdSeq, Promise.resolve(cloudPb))) {
          return;
        }
      }

      const devQ = devId ? `?device_id=${devId}` : '';
      const res = await spotifyFetch(`/me/player/play${devQ}`, { method: 'PUT' });
      if (cmdSeq !== playbackActionSeq) return;
      if (!res || res.error) {
        const status = (res && (res._status || (res.error && res.error.status))) || 0;
        if ((status === 404 || status === 403) && state.playingTrackUri) {
          if (await tryResumeCloudOrFallbackOnLocalSdk(devId, cmdSeq, Promise.resolve(null))) {
            return;
          }
          await playSpotifyTrackUri(state.playingTrackUri, state.contextUpcomingTracks || []);
          return;
        }
        const retryDevId = devId || await resolvePlaybackDeviceId();
        if (cmdSeq !== playbackActionSeq) return;
        const alreadyPlayingNative = Boolean(
          typeof getNativeAudioClockJson === 'function' &&
          retryDevId === spotifyAuth.engineDeviceId &&
          (() => { try { const raw = getNativeAudioClockJson(); const hw = raw ? JSON.parse(raw) : null; return Boolean(hw && hw.flowing); } catch (_) { return false; } })()
        );
        if (alreadyPlayingNative) {
          if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(false);
          return;
        }
        if (retryDevId && (await transferPlaybackToDevice(retryDevId, true, { silent: true }))) {
          if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(false);
          setTimeout(pollSpotifyCurrentPlayback, 700);
          return;
        }
        state.isPlaying = false;
        if (typeof setPlaybackBuffering === 'function') setPlaybackBuffering(false);
        updatePlayPauseIcons();
      } else if (typeof setPlaybackBuffering === 'function' && devId !== webPlayerDeviceId) {
        setPlaybackBuffering(false);
      }
    } else {
      if (typeof sendNativeEngineCommand === 'function' && sendNativeEngineCommand('PAUSE')) {
        return;
      }
      const devQ = await getTargetDeviceQuery();
      if (cmdSeq !== playbackActionSeq) return;
      await spotifyFetch(`/me/player/pause${devQ}`, { method: 'PUT' });
    }
  } else if (typeof setPlaybackBuffering === 'function') {
    setPlaybackBuffering(false);
  }
}

function getCurrentTrackSnapshot() {
  if (!state.playingTrackId && !state.playingTrackUri && !state.playingTrackTitle) return null;
  return {
    id: state.playingTrackId || cleanTrackId(state.playingTrackUri) || state.playingTrackTitle,
    uri: state.playingTrackUri || (state.playingTrackId ? `spotify:track:${cleanTrackId(state.playingTrackId)}` : ''),
    title: state.playingTrackTitle || 'Canción',
    artist: state.playingArtist || 'Spotify',
    artists: Array.isArray(state.playingArtists) ? [...state.playingArtists] : [],
    album: state.playingAlbumTitle || '',
    thumb: state.playingThumb || state.playingCover || DEFAULT_ALBUM_COVER,
    cover: state.playingCover || DEFAULT_ALBUM_COVER,
    duration: state.durationSec || 210
  };
}

function pushCurrentTrackToHistory() {
  const snap = getCurrentTrackSnapshot();
  if (!snap || (!snap.uri && !snap.id)) return;
  if (!Array.isArray(state.playbackHistory)) state.playbackHistory = [];
  const snapCid = cleanTrackId(snap.id || snap.uri);
  const last = state.playbackHistory[state.playbackHistory.length - 1];
  const lastCid = last ? cleanTrackId(last.id || last.uri) : '';
  if (last && ((snapCid && lastCid === snapCid) || (snap.uri && last.uri === snap.uri))) {
    return;
  }
  state.playbackHistory.push(snap);
  if (state.playbackHistory.length > 50) {
    state.playbackHistory = state.playbackHistory.slice(-50);
  }
}

function scheduleSdkSkipVerification(expectedTrack, fallbackUris, fallbackRemaining, cmdSeq, playOpts = {}) {
  if (!expectedTrack || !Array.isArray(fallbackUris) || fallbackUris.length === 0) return;
  const expectedId = cleanTrackId(expectedTrack.id || expectedTrack.uri);
  setTimeout(async () => {
    if (cmdSeq !== playbackActionSeq) return;
    if (typeof isLocalWebPlayerActive !== 'function' || !isLocalWebPlayerActive()) return;
    if (typeof webPlayer === 'undefined' || !webPlayer || typeof webPlayer.getCurrentState !== 'function') return;
    try {
      const s = await webPlayer.getCurrentState();
      if (cmdSeq !== playbackActionSeq) return;
      const curT = s && s.track_window && s.track_window.current_track;
      const curId = curT ? cleanTrackId(curT.id || curT.uri) : '';
      const stuckWrongTrack = Boolean(expectedId && curId && curId !== expectedId);
      const stuckPausedStart = Boolean(!s || (s.paused && !s.loading && (s.position || 0) < 500));
      if (stuckWrongTrack || stuckPausedStart) {
        if (typeof logAppEvent === 'function') {
          logAppEvent('PLAY_SLOW', `webPlayer.nextTrack() no avanzó -> fallback PUT /play`, {
            seq: cmdSeq,
            want: expectedTrack.title || expectedId,
            got: curT ? curT.name : 'none',
            paused: s ? s.paused : null,
            posMs: s ? s.position : -1
          });
        }
        await playSpotifyUris(fallbackUris, fallbackRemaining, playOpts);
      }
    } catch (_) { }
  }, 950);
}

let coalescedSkipPlayTimer = null;

function scheduleCoalescedPlayUris(uris, remaining, opts = {}, delayMs = 170) {
  if (coalescedSkipPlayTimer) {
    clearTimeout(coalescedSkipPlayTimer);
    coalescedSkipPlayTimer = null;
  }
  if (typeof fadeOutWebPlayerBeforeStop === 'function' && isLocalWebPlayerActive()) {
    fadeOutWebPlayerBeforeStop(90).catch(() => { });
  }
  const armedSeq = playbackActionSeq;
  coalescedSkipPlayTimer = setTimeout(() => {
    coalescedSkipPlayTimer = null;
    if (armedSeq !== playbackActionSeq) {
      if (typeof restoreWebPlayerVolumeImmediate === 'function') restoreWebPlayerVolumeImmediate();
      return;
    }
    playSpotifyUris(uris, remaining, opts).finally(() => {
      if (typeof fadeInWebPlayer === 'function' && isLocalWebPlayerActive()) {
        setTimeout(() => fadeInWebPlayer(220), 120);
      }
    });
  }, delayMs);
}

async function skipNextTrack() {
  if (typeof logAppEvent === 'function') {
    logAppEvent('PLAY', 'skipNextTrack() llamado', {
      auto: Boolean(state.isAutoplayQueue),
      idx: state.autoplaySessionIndex,
      sess: Array.isArray(state.autoplaySessionTracks) ? state.autoplaySessionTracks.length : 0,
      sdkQ: Array.isArray(state.sdkNextTracks) ? state.sdkNextTracks.length : 0,
      liveQ: Array.isArray(state.liveQueueTracks) ? state.liveQueueTracks.length : 0,
      local: typeof isLocalWebPlayerActive === 'function' ? isLocalWebPlayerActive() : false
    });
  }
  // Record Spotify 30-second skip/satisfaction feedback BEFORE advancing
  const playedBeforeSkip = state.currentTimeSec || 0;
  const durBeforeSkip = state.durationSec || 210;
  const curRadioEntry = (state.isAutoplayQueue && Array.isArray(state.autoplaySessionTracks) && state.autoplaySessionIndex >= 0)
    ? state.autoplaySessionTracks[state.autoplaySessionIndex]
    : null;
  const skippedSnapshot = state.playingTrackId ? {
    id: state.playingTrackId,
    uri: state.playingTrackUri,
    title: state.playingTrackTitle,
    artist: state.playingArtist,
    artists: state.playingArtists,
    duration: durBeforeSkip,
    radioChannel: curRadioEntry ? curRadioEntry.radioChannel : null
  } : null;

  let didReRankRadioTail = false;
  if (skippedSnapshot && typeof EchoRadio !== 'undefined' && typeof EchoRadio.recordPlaybackOutcome === 'function') {
    EchoRadio.recordPlaybackOutcome(skippedSnapshot, playedBeforeSkip, durBeforeSkip, 'skip');
    // Fast skip (<10s) in Radio: preserve visible #1 and only re-rank #2+ so UI Queue #1 matches what plays
    if (
      playedBeforeSkip < 10 &&
      state.isAutoplayQueue &&
      Array.isArray(state.autoplaySessionTracks) &&
      typeof EchoRadio.reRankQueueAfterSkip === 'function'
    ) {
      const curIdx = Math.max(0, state.autoplaySessionIndex || 0);
      const head = state.autoplaySessionTracks.slice(0, curIdx + 1);
      const tail = state.autoplaySessionTracks.slice(curIdx + 1);
      if (tail.length > 2) {
        const steeredRest = EchoRadio.reRankQueueAfterSkip(skippedSnapshot, tail.slice(1));
        const nextTail = [tail[0], ...steeredRest];
        state.autoplaySessionTracks = head.concat(nextTail);
        state.liveQueueTracks = nextTail;
        state.contextUpcomingTracks = nextTail;
        didReRankRadioTail = true;
      }
    }
  }

  if (typeof hasNativeAudioEngine === 'function' && hasNativeAudioEngine()) {
    notifyNativeTrackLoading('');
    state.pcmFlowing = false;
    state.currentTimeSec = 0;
  }

  if (state.isAutoplayQueue && Array.isArray(state.autoplaySessionTracks) && state.autoplaySessionTracks.length > 0) {
    const nextIdx = (typeof state.autoplaySessionIndex === 'number' && state.autoplaySessionIndex >= 0)
      ? state.autoplaySessionIndex + 1
      : 1;
    if (nextIdx < state.autoplaySessionTracks.length) {
      state.autoplaySessionIndex = nextIdx;
      const nextTrack = state.autoplaySessionTracks[nextIdx];
      const remaining = state.autoplaySessionTracks.slice(nextIdx + 1);
      const nextTrackCid = cleanTrackId(nextTrack.id || nextTrack.uri);
      const sdkFirstCid = (Array.isArray(state.sdkNextTracks) && state.sdkNextTracks[0])
        ? cleanTrackId(state.sdkNextTracks[0].id || state.sdkNextTracks[0].uri)
        : '';
      const canUseSdkDirectSkip = Boolean(
        !didReRankRadioTail &&
        !window.SpotiEchoNative &&
        nextTrackCid &&
        sdkFirstCid &&
        sdkFirstCid === nextTrackCid &&
        remaining.length >= 2 &&
        typeof isLocalWebPlayerActive === 'function' &&
        isLocalWebPlayerActive() &&
        typeof webPlayer !== 'undefined' &&
        webPlayer &&
        typeof webPlayer.nextTrack === 'function'
      );
      state.sdkNextTracks = canUseSdkDirectSkip ? state.sdkNextTracks.slice(1) : [];
      state.liveQueueTracks = remaining;
      state.contextUpcomingTracks = remaining;
      if (typeof recordAutoplayHistory === 'function') {
        recordAutoplayHistory(nextTrack.id || nextTrack.uri);
      }
      applyTrackToUI({
        id: nextTrack.id || nextTrack.uri || nextTrack.title,
        uri: nextTrack.uri,
        name: nextTrack.title,
        artist: nextTrack.artist,
        artists: nextTrack.artists,
        album: nextTrack.album,
        thumb: nextTrack.thumb || nextTrack.cover,
        cover: nextTrack.cover,
        coverLarge: nextTrack.cover,
        duration: nextTrack.duration || 210
      }, 0, true);
      if (remaining.length < 5 && typeof replenishAutoplayQueue === 'function') {
        replenishAutoplayQueue();
      }
      if (canUseSdkDirectSkip) {
        const skipCmdSeq = playbackActionSeq;
        const forwardUris = [nextTrack.uri, ...remaining.slice(0, 19).map(t => t.uri)].filter(Boolean);
        try {
          if (typeof logAppEvent === 'function') {
            logAppEvent('SDK', `webPlayer.nextTrack() llamado (autoplay)`, { seq: skipCmdSeq, want: nextTrack.title });
          }
          await webPlayer.nextTrack();
          scheduleSdkSkipVerification(nextTrack, forwardUris, remaining, skipCmdSeq, { keepAutoplaySession: true });
          return;
        } catch (e) { }
      }
      const forwardUris = [nextTrack.uri, ...remaining.slice(0, 19).map(t => t.uri)].filter(Boolean);
      if (forwardUris.length > 0) {
        scheduleCoalescedPlayUris(forwardUris, remaining, { keepAutoplaySession: true });
      }
      return;
    }
  }

  // Usar cola completa reordenada si el usuario movió canciones; si no, fusionar sdkNextTracks (#1 real) con liveQueueTracks completos para no recortar la cola a 2 temas
  const usingLocalSdk = typeof isLocalWebPlayerActive === 'function' && isLocalWebPlayerActive();
  const wasCustomReordered = Boolean(state.hasCustomReorderedQueue);
  const wasPollutedCloudQueue = Boolean(state.hasPollutedCloudQueue);
  const wasLocalContext = Boolean(state.isLocalContextQueue || wasPollutedCloudQueue);
  let queueSource = [];
  if ((wasCustomReordered || wasLocalContext) && Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0) {
    queueSource = state.liveQueueTracks;
  } else if (Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 0) {
    if (usingLocalSdk && Array.isArray(state.sdkNextTracks) && state.sdkNextTracks.length > 0) {
      const seenKeys = new Set();
      for (const t of [...state.sdkNextTracks, ...state.liveQueueTracks]) {
        if (!t) continue;
        const key = cleanTrackId(t.id || t.uri) || (t.title || '').trim().toLowerCase();
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        queueSource.push(t);
      }
    } else {
      queueSource = state.liveQueueTracks;
    }
  } else if (usingLocalSdk && Array.isArray(state.sdkNextTracks) && state.sdkNextTracks.length > 0) {
    queueSource = state.sdkNextTracks;
  } else if (!spotifyAuth.shuffleState && Array.isArray(state.contextUpcomingTracks) && state.contextUpcomingTracks.length > 0) {
    queueSource = state.contextUpcomingTracks.map(normalizeApiTrack).filter(Boolean);
  }

  let pickedNextTrack = null;
  let pickedRemaining = [];
  let hadSdkPreloadedNext = false;
  if (queueSource.length > 0) {
    pickedNextTrack = queueSource[0];
    const pickedCid = cleanTrackId(pickedNextTrack.id || pickedNextTrack.uri);
    const pickedTitleKey = (pickedNextTrack.title || '').trim().toLowerCase();
    // Deduplicate upcoming queue against the track we just switched to (prevents repeats from stale/restored queues)
    const seenUpcoming = new Set();
    if (pickedCid) seenUpcoming.add(pickedCid);
    pickedRemaining = queueSource.slice(1).filter(t => {
      if (!t) return false;
      const tid = cleanTrackId(t.id || t.uri);
      const tTitleKey = (t.title || '').trim().toLowerCase();
      if (tid && seenUpcoming.has(tid)) return false;
      if (pickedTitleKey && tTitleKey && tTitleKey === pickedTitleKey && (t.artist || '') === (pickedNextTrack.artist || '')) {
        return false;
      }
      if (tid) seenUpcoming.add(tid);
      return true;
    });
    const sdkFirstCid = (Array.isArray(state.sdkNextTracks) && state.sdkNextTracks[0])
      ? cleanTrackId(state.sdkNextTracks[0].id || state.sdkNextTracks[0].uri)
      : '';
    hadSdkPreloadedNext = Boolean(Array.isArray(state.sdkNextTracks) && state.sdkNextTracks.length > 0 && sdkFirstCid && sdkFirstCid === pickedCid);
    const canUseSdkDirectLocalSkip = Boolean(
      !wasCustomReordered &&
      usingLocalSdk &&
      pickedCid &&
      sdkFirstCid &&
      sdkFirstCid === pickedCid &&
      pickedRemaining.length >= 1 &&
      typeof webPlayer !== 'undefined' &&
      webPlayer &&
      typeof webPlayer.nextTrack === 'function'
    );
    if ((wasCustomReordered || wasLocalContext) && !canUseSdkDirectLocalSkip) {
      state.sdkNextTracks = [];
    } else if (Array.isArray(state.sdkNextTracks) && state.sdkNextTracks.length > 0) {
      state.sdkNextTracks = state.sdkNextTracks.slice(1);
    }
    state.liveQueueTracks = pickedRemaining;
    if (!spotifyAuth.shuffleState) {
      state.contextUpcomingTracks = pickedRemaining;
    }
    state.hasCustomReorderedQueue = false;
    if (typeof recordAutoplayHistory === 'function') {
      recordAutoplayHistory(pickedNextTrack.id || pickedNextTrack.uri);
    }
    pushCurrentTrackToHistory();
    applyTrackToUI({
      id: pickedNextTrack.id || pickedNextTrack.uri || pickedNextTrack.title,
      uri: pickedNextTrack.uri,
      name: pickedNextTrack.title,
      artist: pickedNextTrack.artist,
      artists: pickedNextTrack.artists,
      album: pickedNextTrack.album,
      thumb: pickedNextTrack.thumb || pickedNextTrack.cover,
      cover: pickedNextTrack.cover,
      coverLarge: pickedNextTrack.cover,
      duration: pickedNextTrack.duration || 210
    }, 0, true);
    if (state.nowPlayingMode === 'queue' && typeof renderQueuePanelUI === 'function') {
      renderQueuePanelUI();
    }
    if (state.isAutoplayQueue && pickedRemaining.length < 8 && typeof replenishAutoplayQueue === 'function') {
      replenishAutoplayQueue();
    }
    // Bypass doomed webPlayer.nextTrack() when SDK has no matching next track preloaded (saves ~950ms!)
    const shouldDirectPutPlay = Boolean(
      pickedNextTrack.uri &&
      ((wasCustomReordered || wasLocalContext) ? !canUseSdkDirectLocalSkip : (usingLocalSdk && !hadSdkPreloadedNext))
    );
    if (shouldDirectPutPlay) {
      if (typeof isLocalNativeEngineDirectReady === 'function' && isLocalNativeEngineDirectReady()) {
        const needsExplicitReload = Boolean(wasCustomReordered || wasPollutedCloudQueue || didReRankRadioTail);
        if (!needsExplicitReload && sendNativeEngineCommand('NEXT')) {
          return;
        }
        const ipcUris = [pickedNextTrack.uri, ...pickedRemaining.slice(0, 49).map(t => t && t.uri).filter(Boolean)];
        const dedupUris = Array.from(new Set(ipcUris.filter(u => typeof u === 'string' && u.startsWith('spotify:track:'))));
        if (dedupUris.length > 0 && sendNativeEngineCommand(`LOAD_TRACKS|${dedupUris.join(',')}|0`)) {
          return;
        }
      }
      const nextUris = [pickedNextTrack.uri, ...pickedRemaining.slice(0, 19).map(t => t.uri)].filter(Boolean);
      if (nextUris.length > 0) {
        scheduleCoalescedPlayUris(nextUris, pickedRemaining, {
          keepAutoplaySession: Boolean(state.isAutoplayQueue),
          keepLocalContext: Boolean(state.isLocalContextQueue),
          keepPollutedGuard: wasPollutedCloudQueue
        });
        return;
      }
    }
  } else if (Array.isArray(state.discoveryTracks) && state.discoveryTracks.length > 0) {
    const nextDiscovery = state.discoveryTracks[0];
    state.discoveryTracks = state.discoveryTracks.slice(1);
    if (nextDiscovery && nextDiscovery.uri) {
      applyTrackToUI({
        id: cleanTrackId(nextDiscovery.id || nextDiscovery.uri) || nextDiscovery.title,
        uri: nextDiscovery.uri,
        name: nextDiscovery.title,
        artist: nextDiscovery.artist,
        artists: nextDiscovery.artists,
        album: nextDiscovery.album,
        thumb: nextDiscovery.thumb || nextDiscovery.cover,
        cover: nextDiscovery.cover,
        coverLarge: nextDiscovery.cover,
        duration: nextDiscovery.duration || 0
      }, 0, true);
      await playSingleTrackWithAutoplay(nextDiscovery);
      return;
    }
  } else {
    lockUserPlaybackIntent('track_switch', {
      durationMs: 2800,
      targetIsPlaying: true
    });
  }

  const cmdSeq = playbackActionSeq;
  if (isLocalWebPlayerActive() && typeof webPlayer.nextTrack === 'function') {
    try {
      if (typeof logAppEvent === 'function') {
        logAppEvent('SDK', `webPlayer.nextTrack() llamado`, { seq: cmdSeq, want: pickedNextTrack ? pickedNextTrack.title : '' });
      }
      await webPlayer.nextTrack();
      if (pickedNextTrack && pickedNextTrack.uri) {
        const fallbackUris = [pickedNextTrack.uri, ...pickedRemaining.slice(0, 19).map(t => t.uri)].filter(Boolean);
        scheduleSdkSkipVerification(pickedNextTrack, fallbackUris, pickedRemaining, cmdSeq, {
          keepAutoplaySession: Boolean(state.isAutoplayQueue),
          keepLocalContext: Boolean(state.isLocalContextQueue),
          keepPollutedGuard: Boolean(state.hasPollutedCloudQueue)
        });
      }
      return;
    } catch (e) { }
  }

  if (spotifyAuth.accessToken) {
    if (typeof isLocalNativeEngineDirectReady === 'function' && isLocalNativeEngineDirectReady()) {
      const needsExplicitReload = Boolean(wasCustomReordered || wasPollutedCloudQueue || didReRankRadioTail);
      if (!needsExplicitReload && sendNativeEngineCommand('NEXT')) {
        // Hits librespot's eagerly preloaded PlayerPreload::Ready track (~100-300ms!) without resetting context.
        // Queue refresh runs automatically from onNativeLibrespotEvent('track_changed') after audio flows.
        return;
      }
      if (pickedNextTrack && pickedNextTrack.uri) {
        const ipcUris = [pickedNextTrack.uri, ...pickedRemaining.slice(0, 49).map(t => t && t.uri).filter(Boolean)];
        const dedupUris = Array.from(new Set(ipcUris.filter(u => typeof u === 'string' && u.startsWith('spotify:track:'))));
        if (dedupUris.length > 0 && sendNativeEngineCommand(`LOAD_TRACKS|${dedupUris.join(',')}|0`)) {
          return;
        }
      }
      if (sendNativeEngineCommand('NEXT')) {
        return;
      }
    }
    const devQ = await getTargetDeviceQuery();
    if (cmdSeq !== playbackActionSeq) return;
    const nextRes = await spotifyFetch(`/me/player/next${devQ}`, { method: 'POST' });
    if (nextRes && nextRes.error && state.isAutoplayQueue && pickedNextTrack && pickedNextTrack.uri) {
      const fallbackUris = [pickedNextTrack.uri, ...pickedRemaining.map(t => t.uri)].filter(Boolean);
      if (fallbackUris.length > 0) {
        await playSpotifyUris(fallbackUris, pickedRemaining, { keepAutoplaySession: true });
      }
    }
    setTimeout(() => {
      if (cmdSeq === playbackActionSeq) pollSpotifyCurrentPlayback();
    }, 650);
  }
}

async function restartCurrentTrackToZero() {
  // Restarting a song after listening >= 40% is a strong positive replay signal
  if (state.playingTrackId && typeof EchoRadio !== 'undefined' && typeof EchoRadio.recordPlaybackOutcome === 'function') {
    const curRadioEntry = (state.isAutoplayQueue && Array.isArray(state.autoplaySessionTracks) && state.autoplaySessionIndex >= 0)
      ? state.autoplaySessionTracks[state.autoplaySessionIndex]
      : null;
    EchoRadio.recordPlaybackOutcome({
      id: state.playingTrackId,
      uri: state.playingTrackUri,
      title: state.playingTrackTitle,
      artist: state.playingArtist,
      artists: state.playingArtists,
      duration: state.durationSec || 210,
      radioChannel: curRadioEntry ? curRadioEntry.radioChannel : null
    }, state.currentTimeSec || 0, state.durationSec || 210, 'replay');
  }
  state.currentTimeSec = 0;
  state.lastSeekToZeroAt = Date.now();
  lockUserPlaybackIntent('seek', {
    durationMs: 2200,
    targetSeekSec: 0,
    targetIsPlaying: state.isPlaying
  });
  if (npScrubberFill) {
    clearTimeout(scrubberResetTimer);
    npScrubberFill.classList.add('scrubber-resetting');
    scrubberResetTimer = setTimeout(() => {
      npScrubberFill.classList.remove('scrubber-resetting');
    }, 360);
  }
  if (typeof notifyNativeTrackSeeked === 'function') {
    notifyNativeTrackSeeked(0);
  }
  if (typeof exitLyricsManualScroll === 'function') {
    exitLyricsManualScroll({ skipSnapBack: true });
  }
  updateScrubberAndLyricsUI(true);
  if (typeof sendNativeEngineCommand === 'function' && sendNativeEngineCommand('SEEK|0')) {
    return;
  }
  if (isLocalWebPlayerActive() && typeof webPlayer.seek === 'function') {
    try {
      await webPlayer.seek(0);
      return;
    } catch (err) { }
  }
  if (spotifyAuth.accessToken) {
    const devQ = await getTargetDeviceQuery();
    spotifyFetch(`/me/player/seek?position_ms=0${devQ ? '&' + devQ.slice(1) : ''}`, { method: 'PUT' });
  }
}

async function skipPrevTrack() {
  if (spotifyAuth.accessToken && state.currentTimeSec < 4) {
    if (state.isAutoplayQueue && Array.isArray(state.autoplaySessionTracks) && state.autoplaySessionIndex > 0) {
      if (bridge && bridge.notifyTrackLoading) {
        bridge.notifyTrackLoading('');
        state.pcmFlowing = false;
        state.currentTimeSec = 0;
      }
      const prevIdx = state.autoplaySessionIndex - 1;
      state.autoplaySessionIndex = prevIdx;
      const prevTrack = state.autoplaySessionTracks[prevIdx];
      const remaining = state.autoplaySessionTracks.slice(prevIdx + 1);
      state.sdkNextTracks = [];
      state.liveQueueTracks = remaining;
      state.contextUpcomingTracks = remaining;
      applyTrackToUI({
        id: prevTrack.id || prevTrack.uri || prevTrack.title,
        uri: prevTrack.uri,
        name: prevTrack.title,
        artist: prevTrack.artist,
        artists: prevTrack.artists,
        album: prevTrack.album,
        thumb: prevTrack.thumb || prevTrack.cover,
        cover: prevTrack.cover,
        coverLarge: prevTrack.cover,
        duration: prevTrack.duration || 210
      }, 0, true);
      if (state.nowPlayingMode === 'queue' && typeof renderQueuePanelUI === 'function') {
        renderQueuePanelUI();
      }
      const forwardUris = [prevTrack.uri, ...remaining.slice(0, 19).map(t => t.uri)].filter(Boolean);
      if (forwardUris.length > 0) {
        await playSpotifyUris(forwardUris, remaining, { keepAutoplaySession: true });
      }
      return;
    }

    if (state.isLocalContextQueue) {
      if (Array.isArray(state.playbackHistory) && state.playbackHistory.length > 0) {
        if (bridge && bridge.notifyTrackLoading) {
          bridge.notifyTrackLoading('');
          state.pcmFlowing = false;
          state.currentTimeSec = 0;
        }
        const prevHistoryBackup = [...state.playbackHistory];
        const prevQueueBackup = Array.isArray(state.liveQueueTracks) ? [...state.liveQueueTracks] : [];
        const prevTrack = state.playbackHistory.pop();
        const curSnap = getCurrentTrackSnapshot();
        const existingQueue = Array.isArray(state.liveQueueTracks) ? state.liveQueueTracks : [];
        if (curSnap) {
          const curCid = cleanTrackId(curSnap.id || curSnap.uri);
          const filteredTail = existingQueue.filter(t => {
            const tid = t ? cleanTrackId(t.id || t.uri) : '';
            return !curCid || tid !== curCid;
          });
          state.liveQueueTracks = [curSnap, ...filteredTail];
        } else {
          state.liveQueueTracks = existingQueue;
        }
        state.contextUpcomingTracks = [...state.liveQueueTracks];
        state.sdkNextTracks = [];
        state.hasCustomReorderedQueue = false;
        const prevCid = cleanTrackId(prevTrack.id || prevTrack.uri);
        lockUserPlaybackIntent('track_switch', {
          durationMs: 3800,
          prevId: state.playingTrackId || '',
          prevTitle: state.playingTrackTitle || '',
          targetId: prevCid,
          targetTitle: prevTrack.title || '',
          isSpecificTrack: Boolean(prevCid),
          targetIsPlaying: true
        });
        applyTrackToUI({
          id: prevTrack.id || prevTrack.uri || prevTrack.title,
          uri: prevTrack.uri,
          name: prevTrack.title,
          artist: prevTrack.artist,
          artists: prevTrack.artists,
          album: prevTrack.album,
          thumb: prevTrack.thumb || prevTrack.cover,
          cover: prevTrack.cover,
          coverLarge: prevTrack.cover,
          duration: prevTrack.duration || 210
        }, 0, true);
        if (state.nowPlayingMode === 'queue' && typeof renderQueuePanelUI === 'function') {
          renderQueuePanelUI();
        }
        const prevUris = [prevTrack.uri, ...state.liveQueueTracks.slice(0, 19).map(t => t.uri)].filter(Boolean);
        if (prevUris.length > 0) {
          const prevRes = await playSpotifyUris(prevUris, state.liveQueueTracks, { keepLocalContext: true });
          if (prevRes && prevRes.error) {
            // Si falló la API, restaurar historial y cola para que la canción anterior nunca desaparezca
            state.playbackHistory = prevHistoryBackup;
            state.liveQueueTracks = prevQueueBackup;
            state.contextUpcomingTracks = [...prevQueueBackup];
          }
        }
        return;
      }
      await restartCurrentTrackToZero();
      return;
    }

    if (bridge && bridge.notifyTrackLoading) {
      bridge.notifyTrackLoading('');
      state.pcmFlowing = false;
      state.currentTimeSec = 0;
    }
    const cmdSeq = lockUserPlaybackIntent('track_switch', {
      durationMs: 2800,
      targetIsPlaying: true
    });
    const isFastDoubleTapPrev = Boolean(state.lastSeekToZeroAt && (Date.now() - state.lastSeekToZeroAt) < 2500);
    if (isLocalWebPlayerActive() && typeof webPlayer.previousTrack === 'function' && !isFastDoubleTapPrev) {
      try {
        await webPlayer.previousTrack();
        return;
      } catch (e) { }
    }
    if (typeof sendNativeEngineCommand === 'function' && sendNativeEngineCommand('PREV')) {
      return;
    }
    const devQ = await getTargetDeviceQuery();
    if (cmdSeq !== playbackActionSeq) return;
    await spotifyFetch(`/me/player/previous${devQ}`, { method: 'POST' });
    setTimeout(() => {
      if (cmdSeq === playbackActionSeq) pollSpotifyCurrentPlayback();
    }, 650);
  } else {
    await restartCurrentTrackToZero();
  }
}

bindTouchButton(miniPlayPauseBtn, () => {
  togglePlayPause();
});

bindTouchButton(miniNextBtn, () => {
  skipNextTrack();
});

if (miniLikeBtn) {
  bindTouchButton(miniLikeBtn, () => {
    if (!state.playingTrackId) return;
    toggleLikeTrack(state.playingTrackId, {
      title: state.playingTrackTitle,
      artist: state.playingTrackArtist,
      cover: state.playingCover
    });
  });
}

if (npCloseBtn) bindTouchButton(npCloseBtn, closeNowPlaying);
if (npGrabberZone) {
  bindTouchButton(npGrabberZone, (e) => {
    if (!state.isSwipingNowPlaying) closeNowPlaying();
  });
}
bindTouchButton(npPlayPauseBtn, togglePlayPause);
bindTouchButton(npNextBtn, skipNextTrack);
bindTouchButton(npPrevBtn, skipPrevTrack);

function shuffleTracksFisherYates(list) {
  const out = Array.isArray(list) ? [...list] : [];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const npShuffleBtn = document.getElementById('npShuffleBtn');
if (npShuffleBtn) {
  bindTouchButton(npShuffleBtn, async () => {
    const nextShuffle = !spotifyAuth.shuffleState;
    spotifyAuth.shuffleState = nextShuffle;
    state.shuffleToggleLockUntil = Date.now() + 2500;
    if (typeof triggerControlPop === 'function') triggerControlPop(npShuffleBtn);
    if (typeof updateShuffleButtonUI === 'function') updateShuffleButtonUI();

    // En modo Autoplay/Radio o contexto local (Tus me gusta / Artista), mezclar la cola al instante sin salir del contexto
    if ((state.isAutoplayQueue || state.isLocalContextQueue) && nextShuffle && Array.isArray(state.liveQueueTracks) && state.liveQueueTracks.length > 1) {
      const shuffled = shuffleTracksFisherYates(state.liveQueueTracks);
      state.liveQueueTracks = shuffled;
      state.contextUpcomingTracks = [...shuffled];
      if (state.isAutoplayQueue && Array.isArray(state.autoplaySessionTracks) && state.autoplaySessionTracks.length > 0) {
        const curIdx = Math.max(0, state.autoplaySessionIndex || 0);
        state.autoplaySessionTracks = state.autoplaySessionTracks.slice(0, curIdx + 1).concat(shuffled);
      }
      state.hasCustomReorderedQueue = true;
      if (typeof savePlaybackContextSnapshot === 'function') {
        savePlaybackContextSnapshot(state.playingTrackId, state.playingTrackUri);
      }
      if (typeof renderQueuePanelUI === 'function') renderQueuePanelUI();
      return;
    }

    if (state.isLocalContextQueue) {
      return;
    }

    const prevQueue = Array.isArray(state.liveQueueTracks) ? [...state.liveQueueTracks] : [];
    state.hasCustomReorderedQueue = false;
    state.sdkNextTracks = [];

    if (spotifyAuth.accessToken) {
      if (state.nowPlayingMode === 'queue' && prevQueue.length > 0 && typeof renderQueuePanelUI === 'function') {
        state.liveQueueTracks = [];
        state.queueLoading = true;
        renderQueuePanelUI();
      }
      if (typeof sendNativeEngineCommand === 'function' && sendNativeEngineCommand(`SHUFFLE|${nextShuffle ? 'true' : 'false'}`)) {
        setTimeout(() => {
          if (typeof fetchAndRenderQueueForCurrentTrack === 'function') {
            fetchAndRenderQueueForCurrentTrack(null, { force: true });
          }
        }, 450);
        return;
      }
      const devQ = await getTargetDeviceQuery();
      const sep = devQ ? '&' : '?';
      const res = await spotifyFetch(`/me/player/shuffle${devQ}${sep}state=${nextShuffle ? 'true' : 'false'}`, { method: 'PUT' });
      if (res && res.error) {
        if (nextShuffle && prevQueue.length > 1) {
          const shuffled = shuffleTracksFisherYates(prevQueue);
          state.liveQueueTracks = shuffled;
          state.contextUpcomingTracks = [...shuffled];
          state.hasCustomReorderedQueue = true;
          state.queueLoading = false;
          if (typeof renderQueuePanelUI === 'function') renderQueuePanelUI();
          return;
        }
        spotifyAuth.shuffleState = !nextShuffle;
        state.shuffleToggleLockUntil = 0;
        state.liveQueueTracks = prevQueue;
        state.queueLoading = false;
        if (typeof updateShuffleButtonUI === 'function') updateShuffleButtonUI();
        if (typeof renderQueuePanelUI === 'function') renderQueuePanelUI();
        if (typeof showToast === 'function') showToast('Aleatorio no disponible en esta reproducción');
        return;
      }
      setTimeout(() => {
        if (typeof fetchAndRenderQueueForCurrentTrack === 'function') {
          fetchAndRenderQueueForCurrentTrack();
        }
      }, 450);
    }
  });
}

const npRepeatBtn = document.getElementById('npRepeatBtn');
if (npRepeatBtn) {
  bindTouchButton(npRepeatBtn, async () => {
    const current = spotifyAuth.repeatState || 'off';
    const nextState = current === 'off' ? 'context' : (current === 'context' ? 'track' : 'off');
    spotifyAuth.repeatState = nextState;
    state.repeatToggleLockUntil = Date.now() + 2500;
    if (typeof triggerControlPop === 'function') triggerControlPop(npRepeatBtn);
    if (typeof updateRepeatButtonUI === 'function') updateRepeatButtonUI();
    if (spotifyAuth.accessToken) {
      if (typeof sendNativeEngineCommand === 'function' && sendNativeEngineCommand(`REPEAT|${nextState}`)) {
        if (state.nowPlayingMode === 'queue') {
          setTimeout(() => {
            if (typeof fetchAndRenderQueueForCurrentTrack === 'function') {
              fetchAndRenderQueueForCurrentTrack(null, { force: true });
            }
          }, 450);
        }
        return;
      }
      const devQ = await getTargetDeviceQuery();
      const sep = devQ ? '&' : '?';
      const res = await spotifyFetch(`/me/player/repeat${devQ}${sep}state=${nextState}`, { method: 'PUT' });
      if (res && res.error) {
        spotifyAuth.repeatState = current;
        state.repeatToggleLockUntil = 0;
        if (typeof updateRepeatButtonUI === 'function') updateRepeatButtonUI();
        if (typeof showToast === 'function') showToast('Repetición no disponible en esta reproducción');
        return;
      }
      if (state.nowPlayingMode === 'queue') {
        setTimeout(() => {
          if (typeof fetchAndRenderQueueForCurrentTrack === 'function') {
            fetchAndRenderQueueForCurrentTrack();
          }
        }, 450);
      }
    }
  });
}

// Click on Artist in Now Playing -> Open specific artist screen (handles multiple artists)
function resolveClickedPlayingArtist(artistLink) {
  if (artistLink) {
    const idx = parseInt(artistLink.getAttribute('data-artist-index'), 10) || 0;
    const art = (state.playingArtists && state.playingArtists[idx]) ? state.playingArtists[idx] : null;
    const domId = artistLink.getAttribute('data-artist-id') || '';
    const stateId = (art && art.id) ? art.id : '';
    const targetId = (typeof isValidSpotifyArtistRef === 'function' && isValidSpotifyArtistRef(stateId))
      ? stateId
      : (domId || stateId || null);
    const targetName = artistLink.getAttribute('data-artist-name') || (art ? art.name : null);
    return { targetId, targetName };
  }
  const first = (state.playingArtists && state.playingArtists[0]) ? state.playingArtists[0] : null;
  const fallbackName = first
    ? first.name
    : String(state.playingArtist || '').split(/\s*,\s*|\s+feat\.?\s+|\s+ft\.?\s+/i)[0].trim();
  return {
    targetId: first ? first.id : state.playingArtistId,
    targetName: fallbackName
  };
}

if (npTrackArtist) {
  npTrackArtist.addEventListener('click', (e) => {
    e.stopPropagation();
    const { targetId, targetName } = resolveClickedPlayingArtist(e.target.closest('.np-artist-link'));
    navigateToArtist(targetId, targetName);
  });
}

if (npQueueCurrentArtist) {
  npQueueCurrentArtist.addEventListener('click', (e) => {
    e.stopPropagation();
    const { targetId, targetName } = resolveClickedPlayingArtist(e.target.closest('.np-artist-link'));
    navigateToArtist(targetId, targetName);
  });
}

// Favorite Heart Button (Save / Remove from Liked Songs)
if (npFavBtn) {
  npFavBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!state.playingTrackId) return;
    toggleLikeTrack(state.playingTrackId, {
      title: state.playingTrackTitle,
      artist: state.playingTrackArtist,
      cover: state.playingCover
    });
  });
}

// Apple Music Interactive Scrubber Seek (Touch & Mouse Drag + Release Commit)
if (npScrubberTrack) {
  const scrubberWrap = (typeof npScrubberTrack.closest === 'function')
    ? npScrubberTrack.closest('.np-scrubber-wrap')
    : null;
  const scrubberHitTarget = scrubberWrap || npScrubberTrack;
  let scrubPreviewSec = 0;
  let lastScrubEndAt = 0;
  let cachedScrubRect = null;
  let scrubRafId = null;
  let pendingScrubClientX = null;
  let activeScrubMode = null;

  const ratioFromClientX = (clientX) => {
    const rect = cachedScrubRect || npScrubberTrack.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };

  const commitScrubberSeek = (targetSec) => {
    const clampedSec = Math.min(Math.max(0, state.durationSec || 0), Math.max(0, targetSec));
    state.currentTimeSec = clampedSec;
    const seekMs = Math.round(clampedSec * 1000);
    lockUserPlaybackIntent('seek', {
      durationMs: 2200,
      targetSeekSec: clampedSec,
      targetIsPlaying: state.isPlaying
    });
    if (typeof notifyNativeTrackSeeked === 'function') {
      notifyNativeTrackSeeked(seekMs);
    }
    if (typeof exitLyricsManualScroll === 'function') {
      exitLyricsManualScroll({ skipSnapBack: true });
    }
    updateScrubberAndLyricsUI(true);
    if (typeof sendNativeEngineCommand === 'function' && sendNativeEngineCommand(`SEEK|${seekMs}`)) {
      // Handled locally in <15ms via librespot stdin IPC
    } else if (isLocalWebPlayerActive() && typeof webPlayer.seek === 'function') {
      try { webPlayer.seek(seekMs); } catch (err) { }
    } else if (spotifyAuth.accessToken) {
      const seekDevId = spotifyAuth.activeDeviceId || spotifyAuth.engineDeviceId || '';
      const seekDevParam = seekDevId ? `&device_id=${encodeURIComponent(seekDevId)}` : '';
      spotifyFetch(`/me/player/seek?position_ms=${seekMs}${seekDevParam}`, { method: 'PUT' });
    }
    if (typeof NativeMediaSession !== 'undefined' && typeof NativeMediaSession.syncPositionState === 'function') {
      NativeMediaSession.syncPositionState(true);
    }
  };

  const previewScrubAt = (clientX) => {
    const ratio = ratioFromClientX(clientX);
    const totalSec = Math.max(1, state.durationSec || 1);
    scrubPreviewSec = ratio * totalSec;
    if (npScrubberFill) {
      npScrubberFill.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }
    const previewIntSec = Math.floor(scrubPreviewSec);
    if (typeof formatTime === 'function') {
      if (npTimeElapsed) npTimeElapsed.textContent = formatTime(previewIntSec);
      const remaining = Math.max(0, Math.floor(totalSec) - previewIntSec);
      if (npTimeRemaining) npTimeRemaining.textContent = `-${formatTime(remaining)}`;
    }
  };

  const cancelPendingScrubFrame = () => {
    if (scrubRafId !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(scrubRafId);
      else clearTimeout(scrubRafId);
      scrubRafId = null;
    }
    pendingScrubClientX = null;
  };

  const schedulePreviewScrub = (clientX) => {
    pendingScrubClientX = clientX;
    if (scrubRafId === null) {
      const flush = () => {
        scrubRafId = null;
        if (pendingScrubClientX !== null && state.isScrubbing) {
          const x = pendingScrubClientX;
          pendingScrubClientX = null;
          previewScrubAt(x);
        }
      };
      if (typeof requestAnimationFrame === 'function') scrubRafId = requestAnimationFrame(flush);
      else flush();
    }
  };

  const onWindowScrubTouchMove = (e) => {
    if (!state.isScrubbing || !e.touches || e.touches.length !== 1) return;
    if (e.cancelable) e.preventDefault();
    schedulePreviewScrub(e.touches[0].clientX);
  };
  const onWindowScrubMouseMove = (e) => {
    if (!state.isScrubbing) return;
    schedulePreviewScrub(e.clientX);
  };
  const onWindowScrubEnd = () => endScrub(false);
  const onWindowScrubCancel = () => endScrub(true);

  const detachScrubListeners = () => {
    if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
    if (activeScrubMode === 'touch') {
      window.removeEventListener('touchmove', onWindowScrubTouchMove, { passive: false });
      window.removeEventListener('touchend', onWindowScrubEnd);
      window.removeEventListener('touchcancel', onWindowScrubCancel);
    } else if (activeScrubMode === 'mouse') {
      window.removeEventListener('mousemove', onWindowScrubMouseMove);
      window.removeEventListener('mouseup', onWindowScrubEnd);
    }
    activeScrubMode = null;
  };

  const startScrub = (mode, clientX, ev) => {
    if (state.isBuffering) return;
    if (ev && ev.cancelable) ev.preventDefault();
    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
    detachScrubListeners();
    cancelPendingScrubFrame();
    cachedScrubRect = npScrubberTrack.getBoundingClientRect();
    state.isScrubbing = true;
    activeScrubMode = mode;
    if (scrubberWrap) scrubberWrap.classList.add('is-scrubbing');
    previewScrubAt(clientX);

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      if (mode === 'touch') {
        window.addEventListener('touchmove', onWindowScrubTouchMove, { passive: false });
        window.addEventListener('touchend', onWindowScrubEnd, { passive: true });
        window.addEventListener('touchcancel', onWindowScrubCancel, { passive: true });
      } else {
        window.addEventListener('mousemove', onWindowScrubMouseMove);
        window.addEventListener('mouseup', onWindowScrubEnd);
      }
    }
  };

  const endScrub = (cancelled = false) => {
    if (!state.isScrubbing) return;
    if (pendingScrubClientX !== null) {
      previewScrubAt(pendingScrubClientX);
    }
    cancelPendingScrubFrame();
    detachScrubListeners();
    state.isScrubbing = false;
    cachedScrubRect = null;
    if (scrubberWrap) scrubberWrap.classList.remove('is-scrubbing');
    lastScrubEndAt = Date.now();
    if (cancelled) {
      updateScrubberAndLyricsUI(true);
      return;
    }
    commitScrubberSeek(scrubPreviewSec);
  };

  scrubberHitTarget.addEventListener('touchstart', (e) => {
    if (!e.touches || e.touches.length !== 1) return;
    startScrub('touch', e.touches[0].clientX, e);
  }, { passive: false });

  scrubberHitTarget.addEventListener('mousedown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    startScrub('mouse', e.clientX, e);
  });

  // Fallback for direct programmatic clicks (avoid double-seek right after drag release)
  npScrubberTrack.addEventListener('click', (e) => {
    if (state.isBuffering || (Date.now() - lastScrubEndAt) < 350) return;
    cachedScrubRect = null;
    const targetSec = ratioFromClientX(e.clientX) * (state.durationSec || 0);
    commitScrubberSeek(targetSec);
  });
}

// Volume Bar (Hardware Echo Show Volume + Spotify Connect Volume)
const npVolumeTrack = document.getElementById('npVolumeTrack');
npVolumeTrack.addEventListener('click', (e) => {
  const rect = npVolumeTrack.getBoundingClientRect();
  const pct = Math.round(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) * 100);
  document.getElementById('npVolumeFill').style.width = `${pct}%`;
  document.getElementById('npVolumeThumb').style.left = `${pct}%`;
  if (window.AndroidBridge && window.AndroidBridge.setDeviceVolume) {
    window.AndroidBridge.setDeviceVolume(pct);
  }
  if (spotifyAuth.accessToken) {
    spotifyFetch(`/me/player/volume?volume_percent=${pct}`, { method: 'PUT' });
  }
});

let homeStickyCtrl = { reset() { } };
let searchStickyCtrl = { reset() { } };
let libraryStickyCtrl = { reset() { } };

// Library Filter Tabs & Sort Pill
document.querySelectorAll('#librarySegmented .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#librarySegmented .seg-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    renderLibrary(btn.getAttribute('data-filter'));
    libraryStickyCtrl.reset();
  });
});

const libSortPill = document.querySelector('.lib-sort-pill');
if (libSortPill) {
  libSortPill.addEventListener('click', () => {
    liveCatalog.sortAlphabetical = !liveCatalog.sortAlphabetical;
    libSortPill.innerHTML = `${liveCatalog.sortAlphabetical ? 'Alphabetical A–Z' : 'Recently added'} <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"></polyline></svg>`;
    renderLibrary(liveCatalog.libraryFilter);
  });
}

// Search Category Cards (Playlists, Albums, Artists, Made for you)
document.querySelectorAll('.category-card').forEach(card => {
  card.addEventListener('click', () => {
    if (card.classList.contains('cat-playlists')) {
      switchScreen('library');
      document.querySelector('#librarySegmented [data-filter="all"]').click();
    } else if (card.classList.contains('cat-albums')) {
      switchScreen('library');
      document.querySelector('#librarySegmented [data-filter="albums"]').click();
    } else if (card.classList.contains('cat-artists')) {
      switchScreen('library');
      document.querySelector('#librarySegmented [data-filter="artists"]').click();
    } else if (card.classList.contains('cat-madeforyou')) {
      switchScreen('library');
      document.querySelector('#librarySegmented [data-filter="liked"]').click();
    }
  });
});

// Live Spotify Catalog Search Input & Two-State UI
let searchDebounce = null;
let searchReqSeq = 0;
let activeSearchFilter = 'all';
let lastSearchPayload = null;

function saveRecentSearchItem(entry) {
  if (!entry || !entry.label) return;
  try {
    const key = typeof RECENT_SEARCHES_STORAGE_KEY === 'string' ? RECENT_SEARCHES_STORAGE_KEY : 'sp_recent_searches_v1';
    const current = Array.isArray(liveCatalog.recentSearches) ? [...liveCatalog.recentSearches] : [];
    const entryId = entry.entityId || entry.playUri || entry.query || entry.label;
    const filtered = current.filter(item => {
      if (!item) return false;
      const itemId = item.entityId || item.playUri || item.query || item.label;
      return itemId !== entryId && (item.label || '').toLowerCase() !== entry.label.toLowerCase();
    });
    const nextList = [entry, ...filtered].slice(0, 8);
    liveCatalog.recentSearches = nextList;
    safeStorage.setItem(key, JSON.stringify(nextList));
  } catch (e) { }
}

function buildSearchLoadingSkeletonHTML() {
  const rowWidths = [
    ['56%', '34%'],
    ['68%', '42%'],
    ['48%', '30%'],
    ['62%', '38%']
  ];
  const rowsHtml = rowWidths.map(([tw, aw]) => `
    <div class="search-skeleton-track-row">
      <div class="search-skeleton-thumb skeleton-shimmer"></div>
      <div class="search-skeleton-meta">
        <div class="search-skeleton-line skeleton-shimmer" style="width: ${tw};"></div>
        <div class="search-skeleton-line-sm skeleton-shimmer" style="width: ${aw};"></div>
      </div>
      <div class="search-skeleton-dur skeleton-shimmer"></div>
    </div>
  `).join('');

  return `
    <div class="search-top-grid">
      <div>
        <div class="search-skeleton-heading skeleton-shimmer" style="width: 150px;"></div>
        <div class="search-top-result-card search-skeleton-card" aria-hidden="true">
          <div class="search-top-art skeleton-shimmer"></div>
          <div>
            <div class="search-skeleton-top-title skeleton-shimmer"></div>
            <div class="search-skeleton-top-sub skeleton-shimmer"></div>
          </div>
        </div>
      </div>
      <div>
        <div class="search-skeleton-heading skeleton-shimmer" style="width: 110px;"></div>
        <div class="search-tracks-list">${rowsHtml}</div>
      </div>
    </div>
    <div class="search-section">
      <div class="search-skeleton-heading skeleton-shimmer" style="width: 110px;"></div>
      <div class="grid-4-cols">${buildSkeletonCardsHTML(4, true)}</div>
    </div>
  `;
}

function formatTrackDurShort(ms) {
  if (!ms || ms <= 0) return '';
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function buildSearchTrackRowHTML(t, lyricSnippet = '') {
  const imgs = (t.album && Array.isArray(t.album.images)) ? t.album.images : [];
  const thumbImg = imgs.length > 0 ? getSpotifyImage(imgs, 'small') : DEFAULT_ALBUM_COVER;
  const coverImg = imgs.length > 0 ? getSpotifyImage(imgs, 'large') : thumbImg;
  const artistStr = Array.isArray(t.artists) ? t.artists.map(a => a.name).join(', ') : '';
  const durSec = t.duration_ms ? Math.round(t.duration_ms / 1000) : '';
  const isLiked = t.id ? liveCatalog.likedTrackIds.has(t.id) : false;
  const safeTitle = (t.name || '').replace(/"/g, '&quot;');
  const safeArtist = artistStr.replace(/"/g, '&quot;');
  const lyricLineHtml = lyricSnippet
    ? `<div class="search-track-lyric-sub"><span class="search-lyric-pill">Letra</span> «${escapeHtml(lyricSnippet)}»</div>`
    : '';
  return `
    <div class="search-track-row${lyricSnippet ? ' has-lyric-sub' : ''}"
         data-play-direct-uri="${t.uri}"
         data-search-save="1"
         data-search-type="track"
         data-search-label="${safeTitle}"
         data-search-sub="${safeArtist}"
         data-search-avatar="${thumbImg}"
         data-search-square="1"
         data-title="${safeTitle}"
         data-artist="${safeArtist}"
         data-cover="${coverImg}"
         data-thumb="${thumbImg}"
         data-duration="${durSec}">
      ${renderOptImg(thumbImg, safeTitle, 'search-track-thumb')}
      <div class="search-track-meta">
        <div class="search-track-title">${escapeHtml(t.name || '')}</div>
        <div class="search-track-artist">${escapeHtml(artistStr)}</div>
        ${lyricLineHtml}
      </div>
      <span class="search-track-dur">${formatTrackDurShort(t.duration_ms)}</span>
      <button type="button" class="track-row-like-btn ${isLiked ? 'liked' : ''}" data-track-id="${t.id || ''}" data-track-title="${safeTitle}" data-track-artist="${safeArtist}" data-track-cover="${coverImg}" title="${isLiked ? 'Eliminar de Tus me gusta' : 'Guardar en Tus me gusta'}">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="${isLiked ? '#1ed760' : 'none'}" stroke="${isLiked ? '#1ed760' : 'currentColor'}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path>
        </svg>
      </button>
    </div>
  `;
}

function buildSearchArtistCardHTML(ar, extraCls = '') {
  const entityId = `art_${ar.id}`;
  const avatar = (ar.images && ar.images.length > 0) ? (getSpotifyImage(ar.images, 'medium') || DEFAULT_SPOTIFY_COVER) : DEFAULT_SPOTIFY_COVER;
  const avatarLarge = (ar.images && ar.images.length > 0) ? (getSpotifyImage(ar.images, 'large') || avatar) : avatar;
  if (!liveCatalog.entities[entityId]) {
    liveCatalog.entities[entityId] = {
      id: entityId,
      spotifyId: ar.id,
      type: 'artist',
      uri: ar.uri,
      title: ar.name,
      name: ar.name,
      cover: avatar,
      coverLarge: avatarLarge,
      tracks: null
    };
  }
  const safeName = (ar.name || '').replace(/"/g, '&quot;');
  return `
    <div class="search-artist-card ${extraCls}"
         data-open-entity="${entityId}"
         data-search-save="1"
         data-search-type="artist"
         data-search-spotify-id="${ar.id}"
         data-search-uri="${ar.uri || ''}"
         data-search-label="${safeName}"
         data-search-sub="Artista"
         data-search-avatar="${avatar}"
         data-search-square="0">
      <div class="search-artist-avatar-wrap">
        ${renderOptImg(avatar, safeName, 'search-artist-avatar')}
      </div>
      <div class="media-card-title">${ar.name}</div>
      <div class="media-card-subtitle">Artista</div>
    </div>
  `;
}

function buildSearchAlbumCardHTML(al, extraCls = '') {
  const entityId = `alb_${al.id}`;
  const cover = (al.images && al.images.length > 0) ? getSpotifyImage(al.images, 'medium') : DEFAULT_ALBUM_COVER;
  const coverLarge = (al.images && al.images.length > 0) ? getSpotifyImage(al.images, 'large') : cover;
  const artistName = al.artists ? al.artists.map(x => x.name).join(', ') : '';
  const year = (al.release_date || '').slice(0, 4);
  if (!liveCatalog.entities[entityId]) {
    liveCatalog.entities[entityId] = {
      id: entityId,
      spotifyId: al.id,
      type: 'album',
      uri: al.uri,
      title: al.name,
      artist: artistName,
      meta: `Álbum • ${year}`,
      cover,
      coverLarge,
      tracks: null
    };
  }
  const safeTitle = (al.name || '').replace(/"/g, '&quot;');
  const safeSub = (year ? `${year} • ${artistName}` : artistName).replace(/"/g, '&quot;');
  return `
    <div class="media-card ${extraCls}"
         data-open-entity="${entityId}"
         data-search-save="1"
         data-search-type="album"
         data-search-spotify-id="${al.id}"
         data-search-uri="${al.uri || ''}"
         data-search-label="${safeTitle}"
         data-search-sub="${artistName.replace(/"/g, '&quot;')}"
         data-search-avatar="${cover}"
         data-search-square="1">
      <div class="media-card-cover-wrap">
        ${renderOptImg(cover, safeTitle, 'media-card-cover')}
      </div>
      <div class="media-card-title">${al.name}</div>
      <div class="media-card-subtitle">${safeSub}</div>
    </div>
  `;
}

function buildSearchPlaylistCardHTML(pl, extraCls = '') {
  const entityId = `pl_${pl.id}`;
  const cover = (pl.images && pl.images.length > 0) ? getSpotifyImage(pl.images, 'medium') : DEFAULT_PLAYLIST_COVER;
  const coverLarge = (pl.images && pl.images.length > 0) ? getSpotifyImage(pl.images, 'large') : cover;
  const ownerName = (pl.owner && pl.owner.display_name) ? pl.owner.display_name : 'Spotify';
  if (!liveCatalog.entities[entityId]) {
    liveCatalog.entities[entityId] = {
      id: entityId,
      spotifyId: pl.id,
      type: 'playlist',
      uri: pl.uri,
      title: pl.name,
      artist: `De ${ownerName}`,
      meta: `Playlist • ${ownerName}`,
      cover,
      coverLarge,
      tracks: null
    };
  }
  const safeTitle = (pl.name || '').replace(/"/g, '&quot;');
  const safeOwner = ownerName.replace(/"/g, '&quot;');
  return `
    <div class="media-card ${extraCls}"
         data-open-entity="${entityId}"
         data-search-save="1"
         data-search-type="playlist"
         data-search-spotify-id="${pl.id}"
         data-search-uri="${pl.uri || ''}"
         data-search-label="${safeTitle}"
         data-search-sub="De ${safeOwner}"
         data-search-avatar="${cover}"
         data-search-square="1">
      <div class="media-card-cover-wrap">
        ${renderOptImg(cover, safeTitle, 'media-card-cover')}
      </div>
      <div class="media-card-title">${pl.name}</div>
      <div class="media-card-subtitle">De ${ownerName}</div>
    </div>
  `;
}

function normalizeSearchRankText(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\bwanna\b/g, 'want to')
    .replace(/\bgonna\b/g, 'going to')
    .replace(/\bgotta\b/g, 'got to')
    .replace(/\s+/g, ' ')
    .trim();
}

const SEARCH_NOISE_RE = /\b(karaoke|tribute|instrumental|sped up|slowed|reverb|8d|ringtone|lullaby|piano version|cover)\b/i;
const MIN_TOP_RESULT_SCORE = 65;

function computeSearchDirectMatchStrength(query, tracks, artists, albums) {
  const qNorm = normalizeSearchRankText(query);
  if (!qNorm) return { bestKind: 'none', bestScore: -1, topTrack: null, topArtist: null, topAlbum: null, bestTrackScore: -1, bestArtistScore: -1, bestAlbumScore: -1 };
  const qTokens = qNorm.split(' ').filter((w) => w.length >= 2);
  const queryWantsNoise = SEARCH_NOISE_RE.test(query);
  const likedSet = (typeof liveCatalog !== 'undefined' && liveCatalog && liveCatalog.likedTrackIds instanceof Set) ? liveCatalog.likedTrackIds : null;

  const calcTextMatch = (primaryNorm, comboNorm, revComboNorm) => {
    if (!primaryNorm) return 0;
    if (primaryNorm === qNorm || comboNorm === qNorm || revComboNorm === qNorm) return 60;
    if (qNorm.length >= 3 && (primaryNorm.startsWith(qNorm) || comboNorm.startsWith(qNorm))) return 32;
    if (qTokens.length >= 2 && qTokens.every((tok) => comboNorm.includes(tok))) return 38;
    if (qNorm.length >= 3 && primaryNorm.includes(qNorm)) return 22;
    if (qTokens.length >= 2) {
      const matched = qTokens.filter((tok) => comboNorm.includes(tok)).length;
      if (matched >= Math.ceil(qTokens.length * 0.75)) return 16;
    }
    return 0;
  };

  let topTrack = null;
  let bestTrackScore = -1;
  for (let i = 0; i < Math.min(tracks.length, 10); i++) {
    const t = tracks[i];
    if (!t) continue;
    const tNorm = normalizeSearchRankText(t.name);
    const artistNames = Array.isArray(t.artists) ? t.artists.map((a) => a && a.name).filter(Boolean).join(' ') : '';
    const aNorm = normalizeSearchRankText(artistNames);
    const combo = `${tNorm} ${aNorm}`.trim();
    const revCombo = `${aNorm} ${tNorm}`.trim();
    const textMatch = calcTextMatch(tNorm, combo, revCombo);
    // HARD REQUIREMENT: popularity alone (e.g. NUEVAYoL on a lyric query) can NEVER win Mejor resultado!
    if (textMatch < 20) continue;
    const pop = Number(t.popularity) || 0;
    const posBonus = i === 0 ? 10 : (i === 1 ? 5 : 0);
    const likedBonus = (likedSet && t.id && likedSet.has(t.id)) ? 12 : 0;
    const noisePenalty = (!queryWantsNoise && SEARCH_NOISE_RE.test(`${t.name || ''} ${artistNames}`)) ? 45 : 0;
    const s = textMatch + pop * 0.65 + posBonus + likedBonus - noisePenalty;
    if (s > bestTrackScore) {
      bestTrackScore = s;
      topTrack = t;
    }
  }

  let topArtist = null;
  let bestArtistScore = -1;
  for (let i = 0; i < Math.min(artists.length, 4); i++) {
    const a = artists[i];
    if (!a) continue;
    const aNorm = normalizeSearchRankText(a.name);
    const textMatch = calcTextMatch(aNorm, aNorm, aNorm);
    if (textMatch < 22) continue;
    const pop = Number(a.popularity) || 0;
    const followers = (a.followers && Number(a.followers.total)) || 0;
    const s = textMatch + pop * 0.65 + (followers >= 1000000 ? 8 : 0);
    if (s > bestArtistScore) {
      bestArtistScore = s;
      topArtist = a;
    }
  }

  let topAlbum = null;
  let bestAlbumScore = -1;
  for (let i = 0; i < Math.min(albums.length, 4); i++) {
    const al = albums[i];
    if (!al) continue;
    const alNorm = normalizeSearchRankText(al.name);
    const alArtist = normalizeSearchRankText(Array.isArray(al.artists) ? al.artists.map((x) => x && x.name).filter(Boolean).join(' ') : '');
    const combo = `${alNorm} ${alArtist}`.trim();
    const revCombo = `${alArtist} ${alNorm}`.trim();
    const textMatch = calcTextMatch(alNorm, combo, revCombo);
    if (textMatch < 28) continue;
    const isFullAlbum = al.album_type === 'album';
    const noisePenalty = (!queryWantsNoise && SEARCH_NOISE_RE.test(al.name || '')) ? 40 : 0;
    const s = textMatch + (isFullAlbum ? 60 : 24) - noisePenalty;
    if (s > bestAlbumScore) {
      bestAlbumScore = s;
      topAlbum = al;
    }
  }

  let bestKind = 'none';
  let bestScore = -1;
  if (topArtist && bestArtistScore >= bestScore) { bestKind = 'artist'; bestScore = bestArtistScore; }
  if (topTrack && bestTrackScore > bestScore) { bestKind = 'track'; bestScore = bestTrackScore; }
  if (topAlbum && bestAlbumScore > bestScore + 2) { bestKind = 'album'; bestScore = bestAlbumScore; }
  if (bestScore < MIN_TOP_RESULT_SCORE) {
    return { bestKind: 'none', bestScore: -1, topTrack, topArtist, topAlbum, bestTrackScore, bestArtistScore, bestAlbumScore };
  }
  return { bestKind, bestScore, topTrack, topArtist, topAlbum, bestTrackScore, bestArtistScore, bestAlbumScore };
}

function buildTopResultCardHTML(query, tracks, artists, albums, playlists, lyricMatch = null) {
  const ranked = computeSearchDirectMatchStrength(query, tracks, artists, albums);
  const { topArtist, topTrack, topAlbum } = ranked;
  const topPlaylist = playlists[0] || null;
  const playSvg = `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" style="margin-left:2px;"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>`;

  const renderTrackTopCard = (trk, snippetText = '') => {
    const imgs = (trk.album && Array.isArray(trk.album.images)) ? trk.album.images : [];
    const thumbImg = imgs.length > 0 ? getSpotifyImage(imgs, 'medium') : DEFAULT_ALBUM_COVER;
    const coverImg = imgs.length > 0 ? getSpotifyImage(imgs, 'large') : thumbImg;
    const artistStr = Array.isArray(trk.artists) ? trk.artists.map(a => a.name).join(', ') : '';
    const durSec = trk.duration_ms ? Math.round(trk.duration_ms / 1000) : '';
    const safeTitle = (trk.name || '').replace(/"/g, '&quot;');
    const safeArtist = artistStr.replace(/"/g, '&quot;');
    const isLyric = Boolean(snippetText);
    const quoteHtml = isLyric
      ? `<div class="search-top-lyric-quote">«${escapeHtml(snippetText)}»</div>`
      : '';
    return `
      <div class="search-top-result-card${isLyric ? ' is-lyric-reveal' : ''}"
           data-play-direct-uri="${trk.uri}"
           data-search-save="1"
           data-search-type="track"
           data-search-label="${safeTitle}"
           data-search-sub="${safeArtist}"
           data-search-avatar="${thumbImg}"
           data-search-square="1"
           data-title="${safeTitle}"
           data-artist="${safeArtist}"
           data-cover="${coverImg}"
           data-thumb="${thumbImg}"
           data-duration="${durSec}">
        ${renderOptImg(thumbImg, safeTitle, 'search-top-art')}
        <div>
          <div class="search-top-title">${escapeHtml(trk.name || '')}</div>
          <div class="search-top-meta">
            <span class="search-type-badge${isLyric ? ' is-lyric-match' : ''}">${isLyric ? 'Coincidencia en letra' : 'Canción'}</span>
            <span class="search-top-sub">${escapeHtml(artistStr)}</span>
          </div>
          ${quoteHtml}
        </div>
        <button type="button" class="search-top-play-btn" aria-label="Reproducir">${playSvg}</button>
      </div>
    `;
  };

  // Only show "Mejor resultado" when there is a genuinely strong native match — never force a weak guess or hijack with lyrics!
  if (ranked.bestScore < MIN_TOP_RESULT_SCORE) {
    return '';
  }

  if (ranked.bestKind === 'artist' && topArtist) {
    const entityId = `art_${topArtist.id}`;
    const avatar = (topArtist.images && topArtist.images.length > 0) ? (getSpotifyImage(topArtist.images, 'medium') || DEFAULT_SPOTIFY_COVER) : DEFAULT_SPOTIFY_COVER;
    const avatarLarge = (topArtist.images && topArtist.images.length > 0) ? (getSpotifyImage(topArtist.images, 'large') || avatar) : avatar;
    if (!liveCatalog.entities[entityId]) {
      liveCatalog.entities[entityId] = {
        id: entityId,
        spotifyId: topArtist.id,
        type: 'artist',
        uri: topArtist.uri,
        title: topArtist.name,
        name: topArtist.name,
        cover: avatar,
        coverLarge: avatarLarge,
        tracks: null
      };
    }
    const safeName = (topArtist.name || '').replace(/"/g, '&quot;');
    const playBtnHtml = topArtist.id
      ? `<button type="button" class="search-top-play-btn" data-play-artist-id="${escapeHtml(topArtist.id)}" data-play-artist-name="${safeName}" data-cover="${avatarLarge}" data-thumb="${avatar}" aria-label="Reproducir ${safeName}">${playSvg}</button>`
      : '';
    return `
      <div class="search-top-result-card"
           data-open-entity="${entityId}"
           data-search-save="1"
           data-search-type="artist"
           data-search-spotify-id="${topArtist.id}"
           data-search-uri="${topArtist.uri || ''}"
           data-search-label="${safeName}"
           data-search-sub="Artista"
           data-search-avatar="${avatar}"
           data-search-square="0">
        ${renderOptImg(avatar, safeName, 'search-top-art is-artist')}
        <div>
          <div class="search-top-title">${escapeHtml(topArtist.name || '')}</div>
          <div class="search-top-meta"><span class="search-type-badge">Artista</span></div>
        </div>
        ${playBtnHtml}
      </div>
    `;
  }

  if (ranked.bestKind === 'track' && topTrack) {
    return renderTrackTopCard(topTrack);
  }

  const fallback = (ranked.bestKind === 'album' && topAlbum) ? topAlbum : (topAlbum || topPlaylist || topTrack);
  if (!fallback) return '';
  if (fallback === topTrack && topTrack) {
    return renderTrackTopCard(topTrack);
  }
  const isAlb = Boolean(fallback === topAlbum);
  const entityId = isAlb ? `alb_${fallback.id}` : `pl_${fallback.id}`;
  const cover = (fallback.images && fallback.images.length > 0) ? getSpotifyImage(fallback.images, 'medium') : DEFAULT_ALBUM_COVER;
  const coverLarge = (fallback.images && fallback.images.length > 0) ? getSpotifyImage(fallback.images, 'large') : cover;
  const sub = isAlb
    ? (fallback.artists ? fallback.artists.map(x => x.name).join(', ') : '')
    : ((fallback.owner && fallback.owner.display_name) || 'Spotify');
  if (!liveCatalog.entities[entityId]) {
    liveCatalog.entities[entityId] = {
      id: entityId,
      spotifyId: fallback.id,
      type: isAlb ? 'album' : 'playlist',
      uri: fallback.uri,
      title: fallback.name,
      artist: sub,
      meta: `${isAlb ? 'Álbum' : 'Playlist'} • ${sub}`,
      cover,
      coverLarge,
      tracks: null
    };
  }
  const safeTitle = (fallback.name || '').replace(/"/g, '&quot;');
  return `
    <div class="search-top-result-card"
         data-open-entity="${entityId}"
         data-search-save="1"
         data-search-type="${isAlb ? 'album' : 'playlist'}"
         data-search-spotify-id="${fallback.id}"
         data-search-uri="${fallback.uri || ''}"
         data-search-label="${safeTitle}"
         data-search-sub="${sub.replace(/"/g, '&quot;')}"
         data-search-avatar="${cover}"
         data-search-square="1">
      ${renderOptImg(cover, safeTitle, 'search-top-art')}
      <div>
        <div class="search-top-title">${escapeHtml(fallback.name || '')}</div>
        <div class="search-top-meta">
          <span class="search-type-badge">${isAlb ? 'Álbum' : 'Playlist'}</span>
          <span class="search-top-sub">${escapeHtml(sub)}</span>
        </div>
      </div>
      <button type="button" class="search-top-play-btn" data-play-direct-uri="${fallback.uri}" data-title="${safeTitle}" data-artist="${sub.replace(/"/g, '&quot;')}" data-cover="${coverLarge}" data-thumb="${cover}" aria-label="Reproducir">${playSvg}</button>
    </div>
  `;
}

function buildLyricsMatchesSectionHTML(lyricMatches) {
  if (!Array.isArray(lyricMatches) || lyricMatches.length === 0) return '';
  const rows = lyricMatches
    .filter((m) => m && m.track)
    .slice(0, 3)
    .map((m) => buildSearchTrackRowHTML(m.track, m.snippet || ''))
    .join('');
  if (!rows) return '';
  return `
    <div class="search-section search-lyrics-section is-lyric-reveal">
      <h3 class="search-sub-heading">Coincidencias en letras</h3>
      <div class="search-tracks-list">${rows}</div>
    </div>
  `;
}

function renderSearchResults(payload, filter = 'all') {
  const container = document.getElementById('searchResultsContainer');
  if (!container || !payload) return;

  const { query, tracks, artists, albums, playlists } = payload;
  const lyricMatches = Array.isArray(payload.lyricMatches) ? payload.lyricMatches : [];
  const hasAny = tracks.length > 0 || artists.length > 0 || albums.length > 0 || playlists.length > 0 || lyricMatches.length > 0;
  if (!hasAny) {
    container.innerHTML = `<div class="search-empty-state">No se encontraron resultados para «${escapeHtml(query)}»</div>`;
    return;
  }

  let html = '';

  if (filter === 'all') {
    const topCardHtml = buildTopResultCardHTML(query, tracks, artists, albums, playlists);
    const songsHtml = tracks.slice(0, 5).map((t) => buildSearchTrackRowHTML(t)).join('');
    if (topCardHtml || songsHtml) {
      html += `
        <div class="search-top-grid">
          ${topCardHtml ? `<div id="searchTopResultSlot"><h3 class="search-sub-heading">Mejor resultado</h3>${topCardHtml}</div>` : ''}
          ${songsHtml ? `<div><h3 class="search-sub-heading">Canciones</h3><div class="search-tracks-list">${songsHtml}</div></div>` : ''}
        </div>
      `;
    }
    html += `<div id="searchLyricsMatchesSlot">${buildLyricsMatchesSectionHTML(lyricMatches)}</div>`;
    if (artists.length > 0) {
      html += `
        <div class="search-section">
          <h3 class="search-sub-heading">Artistas</h3>
          <div class="search-cards-rail">${artists.slice(0, 8).map(a => buildSearchArtistCardHTML(a)).join('')}</div>
        </div>
      `;
    }
    if (albums.length > 0) {
      html += `
        <div class="search-section">
          <h3 class="search-sub-heading">Álbumes</h3>
          <div class="search-cards-rail">${albums.slice(0, 8).map(al => buildSearchAlbumCardHTML(al, 'search-rail-card')).join('')}</div>
        </div>
      `;
    }
    if (playlists.length > 0) {
      html += `
        <div class="search-section" style="margin-bottom:0;">
          <h3 class="search-sub-heading">Playlists</h3>
          <div class="search-cards-rail">${playlists.slice(0, 8).map(pl => buildSearchPlaylistCardHTML(pl, 'search-rail-card')).join('')}</div>
        </div>
      `;
    }
  } else if (filter === 'tracks') {
    html = tracks.length > 0
      ? `<div class="search-tracks-list">${tracks.slice(0, 10).map(buildSearchTrackRowHTML).join('')}</div>`
      : `<div class="search-empty-state">No se encontraron canciones</div>`;
  } else if (filter === 'artists') {
    html = artists.length > 0
      ? `<div class="search-cards-rail" style="flex-wrap:wrap;">${artists.slice(0, 10).map(a => buildSearchArtistCardHTML(a)).join('')}</div>`
      : `<div class="search-empty-state">No se encontraron artistas</div>`;
  } else if (filter === 'albums') {
    html = albums.length > 0
      ? `<div class="grid-4-cols">${albums.slice(0, 8).map(al => buildSearchAlbumCardHTML(al)).join('')}</div>`
      : `<div class="search-empty-state">No se encontraron álbumes</div>`;
  } else if (filter === 'playlists') {
    html = playlists.length > 0
      ? `<div class="grid-4-cols">${playlists.slice(0, 8).map(pl => buildSearchPlaylistCardHTML(pl)).join('')}</div>`
      : `<div class="search-empty-state">No se encontraron playlists</div>`;
  }

  container.innerHTML = html;
  hydrateImages(container);
  if (tracks.length > 0 && typeof checkAndCacheLikedTracks === 'function') {
    checkAndCacheLikedTracks(tracks);
  }
}

function setSearchViewMode(isResults) {
  const browseEl = document.getElementById('searchBrowseState');
  const resultsEl = document.getElementById('searchResultsState');
  const clearBtn = document.getElementById('searchClearBtn');
  const voiceBtn = document.getElementById('searchVoiceBtn');
  const pillsEl = document.getElementById('searchFilterPills');
  if (browseEl) browseEl.classList.toggle('hidden', isResults);
  if (resultsEl) resultsEl.classList.toggle('hidden', !isResults);
  if (clearBtn) clearBtn.classList.toggle('hidden', !isResults);
  if (voiceBtn) voiceBtn.classList.toggle('hidden', isResults);
  if (pillsEl) pillsEl.classList.toggle('hidden', !isResults);
}

/**
 * Attaches Twitter/X-style smart hide-on-scroll-down / reveal-on-scroll-up behavior
 * to a sticky header inside a .screen-view scroll container.
 */
function initSmartStickyHeader(scrollEl, stickyEl, opts = {}) {
  if (!scrollEl || !stickyEl || typeof scrollEl.addEventListener !== 'function') {
    return { reset() { } };
  }

  let measuredBaseOffset = (typeof stickyEl.offsetTop === 'number' && stickyEl.offsetTop > 0) ? stickyEl.offsetTop : 0;
  const getStuckY = () => {
    if (measuredBaseOffset <= 0 && !stickyEl.classList.contains('is-stuck') && typeof stickyEl.offsetTop === 'number' && stickyEl.offsetTop > 0) {
      measuredBaseOffset = stickyEl.offsetTop;
    }
    return measuredBaseOffset > 0 ? Math.max(44, measuredBaseOffset - 2) : 44;
  };
  const HIDE_DELTA = 18;
  const SHOW_DELTA = -12;

  let lastScrollTop = Math.max(0, scrollEl.scrollTop || 0);
  let accumDelta = 0;

  const syncFromScroll = () => {
    const currentTop = Math.max(0, scrollEl.scrollTop || 0);
    const STUCK_Y = getStuckY();
    const MIN_HIDE_Y = Math.max(64, STUCK_Y + 20);
    const wasStuck = stickyEl.classList.contains('is-stuck');
    const nextStuck = wasStuck ? (currentTop > Math.max(8, STUCK_Y - 8)) : (currentTop > STUCK_Y + 4);
    if (nextStuck !== wasStuck) {
      stickyEl.classList.toggle('is-stuck', nextStuck);
    }
    if (typeof opts.onScroll === 'function') opts.onScroll(currentTop);

    const keepVisible = Boolean(opts.keepVisibleFn && opts.keepVisibleFn());
    if (currentTop <= MIN_HIDE_Y || keepVisible) {
      stickyEl.classList.remove('is-hidden');
      accumDelta = 0;
      lastScrollTop = currentTop;
      return;
    }

    const delta = currentTop - lastScrollTop;
    if (delta === 0) return;

    const atBottom = Boolean(
      scrollEl.scrollHeight > 0 &&
      scrollEl.clientHeight > 0 &&
      currentTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 4
    );
    if (atBottom && delta > 0) {
      lastScrollTop = currentTop;
      return;
    }

    if ((delta > 0 && accumDelta < 0) || (delta < 0 && accumDelta > 0)) {
      accumDelta = 0;
    }
    accumDelta += delta;

    if (accumDelta >= HIDE_DELTA) {
      stickyEl.classList.add('is-hidden');
      accumDelta = 0;
    } else if (accumDelta <= SHOW_DELTA) {
      stickyEl.classList.remove('is-hidden');
      accumDelta = 0;
    }

    lastScrollTop = currentTop;
  };

  scrollEl.addEventListener('scroll', syncFromScroll, { passive: true });

  return {
    reset() {
      const currentTop = Math.max(0, scrollEl.scrollTop || 0);
      const STUCK_Y = getStuckY();
      stickyEl.classList.remove('is-hidden');
      stickyEl.classList.toggle('is-stuck', currentTop > STUCK_Y);
      if (typeof opts.onScroll === 'function') opts.onScroll(currentTop);
      lastScrollTop = currentTop;
      accumDelta = 0;
    }
  };
}

function syncSearchStickySectionHeaders(currentTop) {
  const viewSearch = document.getElementById('view-search');
  if (!viewSearch || typeof viewSearch.querySelectorAll !== 'function') return;
  const headings = viewSearch.querySelectorAll('.search-section > .search-sub-heading, #searchBrowseState .section-header');
  if (!headings || headings.length === 0) return;

  if (currentTop <= 16 || typeof viewSearch.getBoundingClientRect !== 'function') {
    headings.forEach(el => {
      if (el && el.classList) el.classList.remove('is-section-stuck');
    });
    return;
  }

  const containerRect = viewSearch.getBoundingClientRect();
  const containerTop = containerRect ? containerRect.top : 0;
  headings.forEach(el => {
    if (!el || !el.classList || typeof el.getBoundingClientRect !== 'function') return;
    const rect = el.getBoundingClientRect();
    const isStuck = Boolean(rect && rect.height > 0 && rect.top <= containerTop + 2);
    el.classList.toggle('is-section-stuck', isStuck);
  });
}

const homeStickyHeaderEl = document.getElementById('homeStickyHeader');
let lastHomeStuckP = -1;
homeStickyCtrl = initSmartStickyHeader(
  document.getElementById('view-home'),
  homeStickyHeaderEl,
  {
    keepVisibleFn: () => true,
    onScroll: (scrollTop) => {
      if (!homeStickyHeaderEl) return;
      // 1:1 finger-tracked scrubbing over 56px of scroll (0 layout reflows, 120Hz locked!)
      const rawP = Math.max(0, Math.min(1, (scrollTop - 10) / 56));
      const p = Math.round(rawP * 100) / 100;
      if (p !== lastHomeStuckP) {
        lastHomeStuckP = p;
        homeStickyHeaderEl.style.setProperty('--stuck-p', String(p));
      }
    }
  }
);
const searchInputEl = document.getElementById('searchInput');
searchStickyCtrl = initSmartStickyHeader(
  document.getElementById('view-search'),
  document.getElementById('searchStickyHeader'),
  {
    keepVisibleFn: () => true
  }
);
libraryStickyCtrl = initSmartStickyHeader(
  document.getElementById('view-library'),
  document.getElementById('libraryStickyHeader')
);

const searchFormEl = document.getElementById('searchForm');
let inFlightSearchQuery = '';
let lyricsSearchAbortCtrl = null;
const LYRICS_SEARCH_WORKER_URL = 'https://spotiecho-artwork.medinajhonatan02.workers.dev/lyrics-search';

function abortInFlightLyricsSearch() {
  if (lyricsSearchAbortCtrl) {
    try { lyricsSearchAbortCtrl.abort(); } catch (_) { }
    lyricsSearchAbortCtrl = null;
  }
}

async function resolveLyricCandidateOnSpotify(top, reqSeq) {
  if (!top || !top.title || !top.artist || reqSeq !== searchReqSeq) return null;
  const spQuery = `track:${top.title} artist:${top.artist}`;
  let spRes = await spotifyFetch(`/search?q=${encodeURIComponent(spQuery)}&type=track&limit=3`).catch(() => null);
  if (reqSeq !== searchReqSeq) return null;
  let items = (spRes && spRes.tracks && Array.isArray(spRes.tracks.items))
    ? spRes.tracks.items.filter((t) => t && t.uri && !t.uri.startsWith('spotify:local:'))
    : [];
  if (items.length === 0) {
    spRes = await spotifyFetch(`/search?q=${encodeURIComponent(`${top.title} ${top.artist}`)}&type=track&limit=3`).catch(() => null);
    if (reqSeq !== searchReqSeq) return null;
    items = (spRes && spRes.tracks && Array.isArray(spRes.tracks.items))
      ? spRes.tracks.items.filter((t) => t && t.uri && !t.uri.startsWith('spotify:local:'))
      : [];
  }
  if (items.length === 0 || reqSeq !== searchReqSeq) return null;
  const best = items
    .slice()
    .sort((a, b) => {
      const aNoise = SEARCH_NOISE_RE.test(a.name || '') ? -40 : 0;
      const bNoise = SEARCH_NOISE_RE.test(b.name || '') ? -40 : 0;
      return ((Number(b.popularity) || 0) + bNoise) - ((Number(a.popularity) || 0) + aNoise);
    })[0];
  return best ? { track: best, snippet: top.snippet || '' } : null;
}

function startLyricsMatchesLookup(q, reqSeq) {
  const words = q.split(/\s+/).filter(Boolean);
  if (q.length < 10 || words.length < 3) return null;

  const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  lyricsSearchAbortCtrl = ctrl;
  const timeoutId = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) { } }, 3200) : null;

  return (async () => {
    try {
      const res = await fetch(`${LYRICS_SEARCH_WORKER_URL}?q=${encodeURIComponent(q)}`, {
        method: 'GET',
        signal: ctrl ? ctrl.signal : undefined
      });
      if (timeoutId) clearTimeout(timeoutId);
      if (!res || !res.ok || reqSeq !== searchReqSeq) return [];
      const data = await res.json().catch(() => null);
      const matches = (data && Array.isArray(data.matches)) ? data.matches.slice(0, 3) : [];
      if (matches.length === 0 || reqSeq !== searchReqSeq) return [];
      const resolved = await Promise.all(matches.map((m) => resolveLyricCandidateOnSpotify(m, reqSeq)));
      if (reqSeq !== searchReqSeq) return [];
      const seenIds = new Set();
      const out = [];
      for (const item of resolved) {
        if (!item || !item.track || !item.track.id) continue;
        if (seenIds.has(item.track.id)) continue;
        seenIds.add(item.track.id);
        out.push(item);
      }
      return out;
    } catch (_) {
      if (timeoutId) clearTimeout(timeoutId);
      return [];
    } finally {
      if (lyricsSearchAbortCtrl === ctrl) lyricsSearchAbortCtrl = null;
    }
  })();
}

function applyLyricsMatchesToDom(q, reqSeq, lyricMatches) {
  if (!Array.isArray(lyricMatches) || lyricMatches.length === 0 || reqSeq !== searchReqSeq) return;
  if (!lastSearchPayload || lastSearchPayload.query !== q) return;
  lastSearchPayload.lyricMatches = lyricMatches;
  const slot = document.getElementById('searchLyricsMatchesSlot');
  if (activeSearchFilter === 'all' && slot) {
    slot.innerHTML = buildLyricsMatchesSectionHTML(lyricMatches);
    hydrateImages(slot);
    if (typeof checkAndCacheLikedTracks === 'function') {
      checkAndCacheLikedTracks(lyricMatches.map((m) => m.track).filter(Boolean));
    }
    return;
  }
  renderSearchResults(lastSearchPayload, activeSearchFilter);
}

function executeSpotifySearch(q, reqSeq) {
  inFlightSearchQuery = q;
  abortInFlightLyricsSearch();

  return spotifyFetch(`/search?q=${encodeURIComponent(q)}&type=track,album,artist,playlist&limit=10`)
    .then((res) => {
      if (reqSeq !== searchReqSeq) return;
      inFlightSearchQuery = '';
      if (!res) return;

      const rawTracks = (res.tracks && Array.isArray(res.tracks.items)) ? res.tracks.items.filter(t => t && t.uri && !t.uri.startsWith('spotify:local:')) : [];
      const dedupTracks = [];
      const seenTracks = new Set();
      for (const t of rawTracks) {
        const primaryArtist = (Array.isArray(t.artists) && t.artists[0] && t.artists[0].name) ? t.artists[0].name : '';
        const key = `${(t.name || '').trim().toLowerCase()}|${primaryArtist.trim().toLowerCase()}`;
        if (seenTracks.has(key)) continue;
        seenTracks.add(key);
        dedupTracks.push(t);
      }

      lastSearchPayload = {
        query: q,
        tracks: dedupTracks,
        artists: (res.artists && Array.isArray(res.artists.items)) ? res.artists.items.filter(Boolean) : [],
        albums: (res.albums && Array.isArray(res.albums.items)) ? res.albums.items.filter(Boolean) : [],
        playlists: (res.playlists && Array.isArray(res.playlists.items)) ? res.playlists.items.filter(Boolean) : [],
        lyricMatches: []
      };

      const resultsContainer = document.getElementById('searchResultsContainer');
      if (resultsContainer) delete resultsContainer.dataset.showingSkeleton;
      renderSearchResults(lastSearchPayload, activeSearchFilter);

      // Only ask the Worker for lyrics rows when Spotify did NOT find a strong direct match (0 wasted calls, 0 pop-in!)
      const strength = computeSearchDirectMatchStrength(q, lastSearchPayload.tracks, lastSearchPayload.artists, lastSearchPayload.albums);
      if (strength.bestScore < 92) {
        const lyricsPromise = startLyricsMatchesLookup(q, reqSeq);
        if (lyricsPromise) {
          lyricsPromise.then((items) => applyLyricsMatchesToDom(q, reqSeq, items));
        }
      }
    })
    .catch(() => {
      if (reqSeq === searchReqSeq) inFlightSearchQuery = '';
    });
}

function submitSearchAndDismissKeyboard() {
  if (!searchInputEl) return;
  const q = (searchInputEl.value || '').trim();
  clearTimeout(searchDebounce);

  if (typeof searchInputEl.blur === 'function') {
    searchInputEl.blur();
  }
  if (document.activeElement && document.activeElement !== document.body && typeof document.activeElement.blur === 'function') {
    document.activeElement.blur();
  }

  if (!q) {
    searchReqSeq++;
    inFlightSearchQuery = '';
    lastSearchPayload = null;
    setSearchViewMode(false);
    renderSearch();
    searchStickyCtrl.reset();
    return;
  }

  setSearchViewMode(true);
  searchStickyCtrl.reset();

  if ((lastSearchPayload && lastSearchPayload.query === q) || inFlightSearchQuery === q) {
    return;
  }

  const resultsContainer = document.getElementById('searchResultsContainer');
  if (resultsContainer && resultsContainer.dataset.showingSkeleton !== '1') {
    resultsContainer.innerHTML = buildSearchLoadingSkeletonHTML();
    resultsContainer.dataset.showingSkeleton = '1';
  }

  const reqSeq = ++searchReqSeq;
  executeSpotifySearch(q, reqSeq);
}

if (searchFormEl) {
  searchFormEl.addEventListener('submit', (e) => {
    e.preventDefault();
    submitSearchAndDismissKeyboard();
  });
}

if (searchInputEl) {
  searchInputEl.addEventListener('focus', () => {
    searchStickyCtrl.reset();
  });

  searchInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.keyCode === 13) {
      e.preventDefault();
      submitSearchAndDismissKeyboard();
    }
  });

  searchInputEl.addEventListener('search', () => {
    submitSearchAndDismissKeyboard();
  });

  searchInputEl.addEventListener('input', (e) => {
    const q = (e.target.value || '').trim();
    clearTimeout(searchDebounce);
    const resultsContainer = document.getElementById('searchResultsContainer');
    if (!q) {
      searchReqSeq++;
      inFlightSearchQuery = '';
      lastSearchPayload = null;
      if (resultsContainer) delete resultsContainer.dataset.showingSkeleton;
      setSearchViewMode(false);
      renderSearch();
      searchStickyCtrl.reset();
      return;
    }

    setSearchViewMode(true);
    searchStickyCtrl.reset();
    // Mantener el skeleton en bucle continuo sin reiniciarlo en cada tecla
    if (resultsContainer && resultsContainer.dataset.showingSkeleton !== '1') {
      resultsContainer.innerHTML = buildSearchLoadingSkeletonHTML();
      resultsContainer.dataset.showingSkeleton = '1';
    }

    const reqSeq = ++searchReqSeq;
    inFlightSearchQuery = '';
    // Esperar al menos 2 caracteres y una pausa de 360ms antes de disparar la petición real a Spotify
    if (q.length < 2) return;
    searchDebounce = setTimeout(() => {
      executeSpotifySearch(q, reqSeq);
    }, 360);
  });
}

const searchClearBtnEl = document.getElementById('searchClearBtn');
if (searchClearBtnEl) {
  searchClearBtnEl.addEventListener('click', (e) => {
    e.stopPropagation();
    searchReqSeq++;
    inFlightSearchQuery = '';
    clearTimeout(searchDebounce);
    lastSearchPayload = null;
    const resultsContainer = document.getElementById('searchResultsContainer');
    if (resultsContainer) delete resultsContainer.dataset.showingSkeleton;
    activeSearchFilter = 'all';
    document.querySelectorAll('#searchFilterPills .search-filter-pill').forEach(p => {
      p.classList.toggle('active', p.getAttribute('data-search-filter') === 'all');
    });
    if (searchInputEl) {
      searchInputEl.value = '';
      if (typeof searchInputEl.focus === 'function') searchInputEl.focus();
    }
    setSearchViewMode(false);
    renderSearch();
    searchStickyCtrl.reset();
  });
}

// --------------------------------------------------------------------------
// VOICE SEARCH CONTROLLER (Native Android SpeechRecognizer + Web Speech fallback)
// --------------------------------------------------------------------------
async function playArtistFromSearch(artistSpotifyId, artistName, avatar = '', avatarLarge = '') {
  const cleanArtId = String(artistSpotifyId || '').replace(/^art_/, '').trim();
  const displayName = String(artistName || 'Artista').trim();
  if (!cleanArtId && !displayName) return;

  if (typeof Haptics !== 'undefined' && Haptics.playToggle) Haptics.playToggle(true);

  const entityId = cleanArtId ? `art_${cleanArtId}` : '';
  const existingEntity = entityId && liveCatalog.entities ? liveCatalog.entities[entityId] : null;
  let tracks = (existingEntity && Array.isArray(existingEntity.tracks) && existingEntity.tracks.length > 0)
    ? existingEntity.tracks
    : [];

  const mapRawTracks = (rawList) => (rawList || []).filter(tr => tr && tr.uri).map((tr, i) => {
    const imgs = (tr.album && Array.isArray(tr.album.images)) ? tr.album.images : [];
    const fallbackCover = avatarLarge || avatar || DEFAULT_ALBUM_COVER;
    return {
      num: i + 1,
      id: tr.id,
      uri: tr.uri,
      title: tr.name,
      artist: tr.artists ? tr.artists.map(a => a.name).join(', ') : displayName,
      artists: tr.artists || [{ id: cleanArtId, name: displayName }],
      album: tr.album ? tr.album.name : 'Top Tracks',
      thumb: imgs.length > 0 ? getSpotifyImage(imgs, 'small') : (avatar || fallbackCover),
      cover: imgs.length > 0 ? getSpotifyImage(imgs, 'medium') : fallbackCover,
      coverLarge: imgs.length > 0 ? getSpotifyImage(imgs, 'large') : fallbackCover,
      duration: Math.round((tr.duration_ms || 200000) / 1000)
    };
  });

  if (tracks.length === 0 && spotifyAuth.accessToken) {
    if (cleanArtId && /^[0-9A-Za-z]{22}$/.test(cleanArtId)) {
      try {
        let topRes = await spotifyFetch(`/artists/${encodeURIComponent(cleanArtId)}/top-tracks?market=from_token`);
        if (!topRes || !Array.isArray(topRes.tracks) || topRes.tracks.length === 0) {
          topRes = await spotifyFetch(`/artists/${encodeURIComponent(cleanArtId)}/top-tracks?market=US`);
        }
        if (topRes && Array.isArray(topRes.tracks) && topRes.tracks.length > 0) {
          tracks = mapRawTracks(topRes.tracks);
        }
      } catch (_) { }
    }
    // Fallback if /top-tracks is unavailable: search tracks specifically by this artist
    if (tracks.length === 0 && displayName) {
      try {
        const q = encodeURIComponent(`artist:"${displayName}"`);
        const searchRes = await spotifyFetch(`/search?q=${q}&type=track&limit=20&market=from_token`);
        const rawItems = (searchRes && searchRes.tracks && Array.isArray(searchRes.tracks.items)) ? searchRes.tracks.items : [];
        const normTarget = normalizeSearchRankText(displayName);
        const byArtist = rawItems.filter(tr => {
          const arts = Array.isArray(tr.artists) ? tr.artists : [];
          return arts.some(a =>
            (cleanArtId && a.id === cleanArtId) ||
            (normTarget && normalizeSearchRankText(a.name || '') === normTarget)
          );
        });
        const picked = byArtist.length > 0 ? byArtist : rawItems;
        picked.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
        tracks = mapRawTracks(picked);
      } catch (_) { }
    }
  }

  if (tracks.length === 0) {
    if (entityId && typeof openEntityDetail === 'function') openEntityDetail(entityId);
    if (typeof showToast === 'function') showToast(`No se encontraron canciones de ${displayName}`, false);
    return;
  }

  if (existingEntity) {
    existingEntity.tracks = tracks;
  } else if (entityId && liveCatalog && liveCatalog.entities) {
    liveCatalog.entities[entityId] = {
      id: entityId,
      spotifyId: cleanArtId,
      type: 'artist',
      uri: `spotify:artist:${cleanArtId}`,
      title: displayName,
      name: displayName,
      cover: avatar || tracks[0].cover,
      coverLarge: avatarLarge || avatar || tracks[0].coverLarge,
      tracks
    };
  }

  const first = tracks[0];
  const upcoming = tracks.slice(1);
  if (typeof clearAutoplayRadioSession === 'function') clearAutoplayRadioSession();
  state.sdkNextTracks = [];
  state.hasCustomReorderedQueue = false;
  state.singleTrackPlayback = false;
  state.isLocalContextQueue = true;
  state.activeContextType = 'artist';
  state.activeContextId = entityId;
  state.activeContextUri = '';
  state.activeContextName = displayName;
  state.playbackHistory = [];
  state.contextUpcomingTracks = upcoming;
  state.liveQueueTracks = (typeof normalizeApiTrack === 'function')
    ? upcoming.map(normalizeApiTrack).filter(Boolean)
    : upcoming;

  applyTrackToUI({
    id: cleanTrackId(first.id || first.uri),
    uri: first.uri,
    name: first.title,
    artist: first.artist,
    artists: first.artists,
    album: first.album || 'Top Tracks',
    thumb: first.thumb,
    cover: first.cover,
    coverLarge: first.coverLarge || first.cover,
    duration: first.duration || 210
  }, 0, true);

  if (typeof openNowPlaying === 'function') openNowPlaying();

  const uris = tracks.slice(0, 50).map(t => t.uri).filter(Boolean);
  if (uris.length > 0 && typeof playSpotifyUris === 'function') {
    playSpotifyUris(uris, upcoming, { keepLocalContext: true });
  }
}

(function initVoiceSearchController() {
  const voiceBtn = document.getElementById('searchVoiceBtn');
  if (!voiceBtn) return;

  let isListening = false;
  let pausedPlaybackForVoice = false;
  let webRecognition = null;
  let handledFinal = false;
  let hadPartialHaptic = false;

  const hasNativeVoice = () => Boolean(
    typeof window !== 'undefined' &&
    window.SpotiEchoNative &&
    typeof window.SpotiEchoNative.startVoiceSearch === 'function'
  );
  const getWebSpeechCtor = () => (typeof window !== 'undefined')
    ? (window.SpeechRecognition || window.webkitSpeechRecognition || null)
    : null;

  function ensureVoiceSheet() {
    let sheet = document.getElementById('voiceSearchOverlay');
    if (sheet) return sheet;
    sheet = document.createElement('div');
    sheet.id = 'voiceSearchOverlay';
    sheet.className = 'voice-sheet-backdrop';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.innerHTML = `
      <div class="voice-sheet-card">
        <div class="voice-wave-wrap" id="voiceWaveBars" aria-hidden="true">
          <span class="voice-wave-bar"></span>
          <span class="voice-wave-bar"></span>
          <span class="voice-wave-bar"></span>
          <span class="voice-wave-bar"></span>
          <span class="voice-wave-bar"></span>
        </div>
        <div class="voice-sheet-status" id="voiceSheetStatus">Escuchando…</div>
        <p class="voice-sheet-transcript is-placeholder" id="voiceSheetTranscript">Di una canción, artista o letra…</p>
        <p class="voice-sheet-hint">También puedes decir «pon Bad Bunny» o «siguiente»</p>
        <button type="button" class="voice-sheet-cancel-btn" id="voiceSheetCancelBtn">Cancelar</button>
      </div>
    `;
    document.body.appendChild(sheet);
    sheet.addEventListener('click', (ev) => {
      if (ev.target === sheet) cancelVoiceSearch(true, true);
    });
    sheet.querySelector('#voiceSheetCancelBtn').addEventListener('click', () => cancelVoiceSearch(true, true));
    return sheet;
  }

  function updateWaveBars(level = 0.15) {
    const wrap = document.getElementById('voiceWaveBars');
    if (!wrap) return;
    const clamped = Math.max(0.08, Math.min(1, Number(level) || 0.12));
    const weights = [0.55, 0.85, 1.0, 0.82, 0.52];
    const bars = wrap.querySelectorAll('.voice-wave-bar');
    bars.forEach((bar, i) => {
      const jitter = 0.86 + Math.random() * 0.28;
      const h = Math.round(10 + clamped * 32 * weights[i] * jitter);
      bar.style.height = `${Math.max(10, Math.min(44, h))}px`;
    });
  }

  function setVoiceSheetUI(statusText, transcriptText, isPlaceholder = false) {
    const stEl = document.getElementById('voiceSheetStatus');
    const trEl = document.getElementById('voiceSheetTranscript');
    if (stEl && typeof statusText === 'string') stEl.textContent = statusText;
    if (trEl && typeof transcriptText === 'string') {
      trEl.textContent = transcriptText;
      trEl.classList.toggle('is-placeholder', Boolean(isPlaceholder));
    }
  }

  function closeVoiceSheet() {
    isListening = false;
    voiceBtn.classList.remove('is-listening');
    const sheet = document.getElementById('voiceSearchOverlay');
    if (sheet) sheet.classList.remove('is-open');
    updateWaveBars(0.08);
  }

  function resumeMusicIfPausedForVoice() {
    if (!pausedPlaybackForVoice) return;
    pausedPlaybackForVoice = false;
    if (typeof state !== 'undefined' && !state.isPlaying && typeof togglePlayPause === 'function') {
      togglePlayPause();
    }
  }

  function cancelVoiceSearch(shouldResume = true, withHaptic = true) {
    if (withHaptic && typeof Haptics !== 'undefined' && Haptics.sheetDismiss) {
      Haptics.sheetDismiss();
    }
    if (hasNativeVoice() && typeof window.SpotiEchoNative.stopVoiceSearch === 'function') {
      try { window.SpotiEchoNative.stopVoiceSearch(); } catch (_) { }
    }
    if (webRecognition) {
      try { webRecognition.abort(); } catch (_) { }
      webRecognition = null;
    }
    closeVoiceSheet();
    if (shouldResume) resumeMusicIfPausedForVoice();
  }

  async function executeVoiceTranscript(rawText) {
    const text = String(rawText || '').trim();
    if (!text) {
      resumeMusicIfPausedForVoice();
      return;
    }
    const norm = normalizeSearchRankText(text);

    // 1. Quick transport voice commands
    if (/^(siguiente|siguiente cancion|cambia|cambia de cancion|pasa|next)$/.test(norm)) {
      pausedPlaybackForVoice = false;
      if (typeof Haptics !== 'undefined' && Haptics.playToggle) Haptics.playToggle(true);
      if (typeof skipNextTrack === 'function') skipNextTrack();
      if (typeof showToast === 'function') showToast('Siguiente canción', true);
      return;
    }
    if (/^(anterior|cancion anterior|atras|regresa|previous)$/.test(norm)) {
      pausedPlaybackForVoice = false;
      if (typeof Haptics !== 'undefined' && Haptics.playToggle) Haptics.playToggle(true);
      if (typeof skipPrevTrack === 'function') skipPrevTrack();
      if (typeof showToast === 'function') showToast('Canción anterior', true);
      return;
    }
    if (/^(pausa|pausar|deten|detener|para|stop)$/.test(norm)) {
      pausedPlaybackForVoice = false;
      if (typeof Haptics !== 'undefined' && Haptics.playToggle) Haptics.playToggle(false);
      if (typeof state !== 'undefined' && state.isPlaying && typeof togglePlayPause === 'function') togglePlayPause();
      if (typeof showToast === 'function') showToast('Reproducción en pausa', true);
      return;
    }
    if (/^(reanuda|reanudar|sigue|continua|play|reproducir)$/.test(norm)) {
      pausedPlaybackForVoice = false;
      if (typeof Haptics !== 'undefined' && Haptics.playToggle) Haptics.playToggle(true);
      if (typeof state !== 'undefined' && !state.isPlaying && typeof togglePlayPause === 'function') togglePlayPause();
      return;
    }

    // 2. Direct play command: "pon / ponme / reproduce / toca / escucha / play <query>"
    const directPlayMatch = text.match(/^(?:ponme|pon|reproduce|toca|escucha|escuchar|play)\s+(.+)$/i);
    const shouldAutoPlay = Boolean(directPlayMatch && directPlayMatch[1] && directPlayMatch[1].trim().length >= 2);
    const query = shouldAutoPlay ? directPlayMatch[1].trim() : text;

    if (typeof navigateTo === 'function' && (typeof state === 'undefined' || state.activeScreen !== 'search')) {
      navigateTo('search');
    }
    if (searchInputEl) {
      searchInputEl.value = query;
      if (typeof searchInputEl.blur === 'function') searchInputEl.blur();
    }
    clearTimeout(searchDebounce);
    setSearchViewMode(true);
    searchStickyCtrl.reset();

    const resultsContainer = document.getElementById('searchResultsContainer');
    if (resultsContainer && resultsContainer.dataset.showingSkeleton !== '1') {
      resultsContainer.innerHTML = buildSearchLoadingSkeletonHTML();
      resultsContainer.dataset.showingSkeleton = '1';
    }
    const reqSeq = ++searchReqSeq;
    await executeSpotifySearch(query, reqSeq);

    if (shouldAutoPlay && reqSeq === searchReqSeq) {
      pausedPlaybackForVoice = false;
      const playEl = document.querySelector(
        '#searchResultsContainer .search-top-play-btn[data-play-artist-id], ' +
        '#searchResultsContainer .search-top-play-btn[data-play-direct-uri], ' +
        '#searchResultsContainer .search-top-result-card[data-play-direct-uri], ' +
        '#searchResultsContainer .search-track-row[data-play-direct-uri]'
      );
      if (playEl) {
        if (typeof Haptics !== 'undefined' && Haptics.playToggle) Haptics.playToggle(true);
        playEl.click();
      } else if (typeof showToast === 'function') {
        showToast(`Resultados para «${query}»`, true);
      }
    } else {
      resumeMusicIfPausedForVoice();
    }
  }

  window.onNativeVoiceEvent = function onNativeVoiceEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    const type = String(evt.event || '');
    if (type === 'ready') {
      hadPartialHaptic = false;
      if (typeof Haptics !== 'undefined' && Haptics.sheetOpen) Haptics.sheetOpen();
      setVoiceSheetUI('Escuchando…', 'Di una canción, artista o letra…', true);
      updateWaveBars(0.22);
    } else if (type === 'rms') {
      if (isListening) updateWaveBars(Number(evt.level) || 0.12);
    } else if (type === 'partial') {
      const txt = String(evt.text || '').trim();
      if (txt) {
        if (!hadPartialHaptic) {
          hadPartialHaptic = true;
          if (typeof Haptics !== 'undefined' && Haptics.tick) Haptics.tick();
        }
        setVoiceSheetUI('Escuchando…', txt, false);
      }
    } else if (type === 'result') {
      if (handledFinal) return;
      handledFinal = true;
      const txt = String(evt.text || '').trim();
      if (txt) {
        setVoiceSheetUI('Entendido', txt, false);
        if (typeof Haptics !== 'undefined' && Haptics.toggle) Haptics.toggle(true);
      }
      setTimeout(() => {
        closeVoiceSheet();
        executeVoiceTranscript(txt);
      }, 240);
    } else if (type === 'error') {
      if (handledFinal) return;
      handledFinal = true;
      if (typeof Haptics !== 'undefined' && Haptics.sliderBound) Haptics.sliderBound();
      const msg = String(evt.message || 'No se pudo reconocer la voz');
      closeVoiceSheet();
      resumeMusicIfPausedForVoice();
      if (typeof showToast === 'function') showToast(msg, false);
    } else if (type === 'end') {
      if (!handledFinal) {
        if (typeof Haptics !== 'undefined' && Haptics.sheetDismiss) Haptics.sheetDismiss();
        closeVoiceSheet();
        resumeMusicIfPausedForVoice();
      }
    }
  };

  function startVoiceSearch() {
    if (isListening) {
      cancelVoiceSearch(true, true);
      return;
    }
    if (typeof Haptics !== 'undefined' && Haptics.tap) Haptics.tap();

    const useNative = hasNativeVoice();
    const isAndroidNativeApp = Boolean(typeof window !== 'undefined' && window.SpotiEchoNative);
    if (isAndroidNativeApp && !useNative) {
      if (typeof Haptics !== 'undefined' && Haptics.sliderBound) Haptics.sliderBound();
      if (typeof showToast === 'function') {
        showToast('Actualiza al APK v1.3.11 en Ajustes para usar la búsqueda por voz', true);
      }
      return;
    }
    const WebCtor = !useNative ? getWebSpeechCtor() : null;
    if (!useNative && !WebCtor) {
      if (typeof Haptics !== 'undefined' && Haptics.sliderBound) Haptics.sliderBound();
      if (typeof showToast === 'function') {
        showToast('Tu navegador no soporta búsqueda por voz', true);
      }
      return;
    }

    // Pause active music temporarily so the microphone captures clean speech
    pausedPlaybackForVoice = false;
    if (typeof state !== 'undefined' && state.isPlaying && typeof togglePlayPause === 'function') {
      pausedPlaybackForVoice = true;
      togglePlayPause();
    }

    handledFinal = false;
    hadPartialHaptic = false;
    isListening = true;
    voiceBtn.classList.add('is-listening');
    const sheet = ensureVoiceSheet();
    setVoiceSheetUI('Iniciando micrófono…', 'Di una canción, artista o letra…', true);
    updateWaveBars(0.16);
    requestAnimationFrame(() => sheet.classList.add('is-open'));

    const lang = (navigator.language && navigator.language.startsWith('es')) ? navigator.language : 'es-419';

    if (useNative) {
      try {
        const started = window.SpotiEchoNative.startVoiceSearch(lang);
        if (!started) {
          if (typeof Haptics !== 'undefined' && Haptics.sliderBound) Haptics.sliderBound();
          closeVoiceSheet();
          resumeMusicIfPausedForVoice();
          if (typeof showToast === 'function') showToast('Reconocimiento de voz no disponible en este dispositivo', false);
        }
      } catch (_) {
        if (typeof Haptics !== 'undefined' && Haptics.sliderBound) Haptics.sliderBound();
        closeVoiceSheet();
        resumeMusicIfPausedForVoice();
      }
      return;
    }

    // Web Speech API fallback (desktop / PWA Chrome)
    try {
      const rec = new WebCtor();
      webRecognition = rec;
      rec.lang = lang;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      rec.onstart = () => window.onNativeVoiceEvent({ event: 'ready' });
      rec.onresult = (e) => {
        let interim = '';
        let finalTxt = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) finalTxt += r[0].transcript;
          else interim += r[0].transcript;
        }
        if (finalTxt.trim()) {
          window.onNativeVoiceEvent({ event: 'result', text: finalTxt.trim() });
        } else if (interim.trim()) {
          updateWaveBars(0.55);
          window.onNativeVoiceEvent({ event: 'partial', text: interim.trim() });
        }
      };
      rec.onerror = (e) => {
        const errCode = (e && e.error) || '';
        const msg = errCode === 'not-allowed' ? 'Permiso de micrófono denegado' : 'No escuché nada, intenta de nuevo';
        window.onNativeVoiceEvent({ event: 'error', message: msg });
      };
      rec.onend = () => {
        webRecognition = null;
        window.onNativeVoiceEvent({ event: 'end' });
      };
      rec.start();
    } catch (_) {
      closeVoiceSheet();
      resumeMusicIfPausedForVoice();
    }
  }

  voiceBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    startVoiceSearch();
  });

  window.startSpotiEchoVoiceSearch = startVoiceSearch;
})();

const searchFilterPillsEl = document.getElementById('searchFilterPills');
if (searchFilterPillsEl) {
  searchFilterPillsEl.querySelectorAll('.search-filter-pill').forEach(pill => {
    pill.addEventListener('click', (e) => {
      e.stopPropagation();
      const nextFilter = pill.getAttribute('data-search-filter') || 'all';
      activeSearchFilter = nextFilter;
      searchFilterPillsEl.querySelectorAll('.search-filter-pill').forEach(p => p.classList.toggle('active', p === pill));
      if (lastSearchPayload) {
        renderSearchResults(lastSearchPayload, activeSearchFilter);
      }
      searchStickyCtrl.reset();
    });
  });
}

const searchResultsContainerEl = document.getElementById('searchResultsContainer');
if (searchResultsContainerEl) {
  searchResultsContainerEl.addEventListener('click', (e) => {
    if (e.target.closest('.track-row-like-btn')) return;
    const item = e.target.closest('[data-search-save="1"]');
    if (!item) return;
    const type = item.getAttribute('data-search-type') || '';
    const label = item.getAttribute('data-search-label') || '';
    const sub = item.getAttribute('data-search-sub') || '';
    const avatar = item.getAttribute('data-search-avatar') || '';
    const square = item.getAttribute('data-search-square') === '1';
    const entityId = item.getAttribute('data-open-entity') || '';
    const playUri = item.getAttribute('data-play-direct-uri') || '';
    const spotifyId = item.getAttribute('data-search-spotify-id') || '';
    const uri = item.getAttribute('data-search-uri') || '';
    saveRecentSearchItem({
      label,
      subtitle: sub,
      avatar,
      square,
      type,
      entityId: entityId || undefined,
      playUri: playUri || undefined,
      spotifyId: spotifyId || undefined,
      uri: uri || undefined,
      query: label
    });
  });
}

// Clear Recent Searches
const clearRecentBtnEl = document.getElementById('clearRecentBtn');
if (clearRecentBtnEl) {
  clearRecentBtnEl.addEventListener('click', () => {
    liveCatalog.recentSearches = [];
    const key = typeof RECENT_SEARCHES_STORAGE_KEY === 'string' ? RECENT_SEARCHES_STORAGE_KEY : 'sp_recent_searches_v1';
    safeStorage.setItem(key, JSON.stringify([]));
    if (searchInputEl) searchInputEl.value = '';
    setSearchViewMode(false);
    renderSearch();
  });
}

// Dedicated Settings Screen Controls (#view-settings)
function openSettingsScreen() {
  if (typeof syncFullscreenSwitchUI === 'function') syncFullscreenSwitchUI();
  if (typeof syncLyricsModeUI === 'function') syncLyricsModeUI();
  if (typeof syncLyricFxUI === 'function') syncLyricFxUI();
  if (typeof syncLiquidGlassSettingsUI === 'function') syncLiquidGlassSettingsUI();
  if (typeof switchScreen === 'function') {
    switchScreen('settings');
  }
  requestAnimationFrame(() => {
    const settingsEl = document.getElementById('view-settings');
    if (typeof LiquidGlass !== 'undefined' && typeof LiquidGlass.syncSlidingPills === 'function') {
      LiquidGlass.syncSlidingPills(settingsEl, false);
    }
  });
  if (window.AppUpdater && typeof window.AppUpdater.checkNow === 'function') {
    window.AppUpdater.checkNow({ force: true, allowAutoReload: false });
  }
}

document.querySelectorAll('.profile-btn').forEach(btn => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    openSettingsScreen();
  });
});

const settingsBackBtn = document.getElementById('settingsBackBtn');
if (settingsBackBtn) {
  settingsBackBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (typeof goBack === 'function') goBack();
  });
}

(function bindSettingsStickyHeader() {
  const sec = document.getElementById('view-settings');
  const bar = document.getElementById('settingsStickyBar');
  if (!sec || !bar) return;
  let lastScrolled = false;
  sec.addEventListener('scroll', () => {
    const isScrolled = sec.scrollTop > 8;
    if (isScrolled !== lastScrolled) {
      lastScrolled = isScrolled;
      bar.classList.toggle('is-scrolled', isScrolled);
    }
  }, { passive: true });
})();

// Devices Modal Controls (Spotify Connect - Solo debajo del reproductor)
const npDevRow = document.getElementById('npDeviceIndicatorRow');
if (npDevRow) {
  npDevRow.addEventListener('click', (e) => {
    e.stopPropagation();
    openDevicesModal();
  });
}
const closeDevBtn = document.getElementById('closeDevicesModalBtn');
if (closeDevBtn) {
  closeDevBtn.addEventListener('click', () => {
    closeDevicesModal();
  });
}
const devModalEl = document.getElementById('devicesModal');
if (devModalEl) {
  devModalEl.addEventListener('click', (e) => {
    if (e.target === devModalEl) {
      closeDevicesModal();
    }
  });
}

// --------------------------------------------------------------------------
// THEME CONTROLLER (Auto Day/Night, Light, Dark)
// --------------------------------------------------------------------------
const THEME_STORAGE_KEY = 'echo_theme_mode';
let currentThemeMode = safeStorage.getItem(THEME_STORAGE_KEY) || 'auto';
let autoThemeTimer = null;

function isNightTime() {
  const hour = new Date().getHours();
  // Night is from 19:00 (7 PM) to 06:59 (7 AM)
  return hour >= 19 || hour < 7;
}

function applyTheme(mode, updateUI = true) {
  currentThemeMode = mode;
  safeStorage.setItem(THEME_STORAGE_KEY, mode);

  let isDark = false;
  if (mode === 'dark') {
    isDark = true;
  } else if (mode === 'light') {
    isDark = false;
  } else {
    // 'auto' mode: follow local time of day strictly (07:00–18:59 light, 19:00–06:59 dark)
    isDark = isNightTime();
  }

  if (isDark) {
    document.body.classList.add('theme-dark');
    document.documentElement.setAttribute('data-theme', 'dark');
  } else {
    document.body.classList.remove('theme-dark');
    document.documentElement.setAttribute('data-theme', 'light');
  }
  if (typeof syncSystemBarsColor === 'function') {
    syncSystemBarsColor();
  } else {
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme && metaTheme.setAttribute) {
      metaTheme.setAttribute('content', isDark ? '#0f1013' : '#efe6d8');
    }
  }

  if (state.activeScreen === 'album') {
    if (state.selectedEntityId === 'liked_songs' || (liveCatalog.entities[state.selectedEntityId] && liveCatalog.entities[state.selectedEntityId].type === 'liked')) {
      applyNeutralLikedTheme();
    } else {
      const currentEntity = liveCatalog.entities[state.selectedEntityId];
      if (currentEntity && currentEntity.cover) {
        extractDynamicPaletteFromCover(currentEntity.cover, true);
      }
    }
  }

  if (updateUI) {
    const seg = document.getElementById('themeSegmented');
    if (seg) {
      seg.querySelectorAll('.theme-seg-btn').forEach(btn => {
        const val = btn.getAttribute('data-theme-val');
        btn.classList.toggle('active', val === mode);
      });
      if (typeof LiquidGlass !== 'undefined' && typeof LiquidGlass.syncSlidingPills === 'function') {
        LiquidGlass.syncSlidingPills(seg, true);
      }
    }
  }

  if (autoThemeTimer) clearInterval(autoThemeTimer);
  if (mode === 'auto') {
    autoThemeTimer = setInterval(() => {
      if (currentThemeMode === 'auto') {
        const shouldBeDark = isNightTime();
        const currentlyDark = document.body.classList.contains('theme-dark');
        if (shouldBeDark !== currentlyDark) {
          applyTheme('auto', false);
        }
      }
    }, 60000);
  }
}

const themeSegmented = document.getElementById('themeSegmented');
if (themeSegmented) {
  themeSegmented.querySelectorAll('.theme-seg-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const mode = btn.getAttribute('data-theme-val');
      if (mode) {
        applyTheme(mode, true);
      }
    });
  });
}

// Initialize theme on load
applyTheme(currentThemeMode, true);

// --------------------------------------------------------------------------
// LIQUID GLASS CALIBRATION CONTROLLER (iOS 26 Style Presets + 60 FPS Slider)
// --------------------------------------------------------------------------
let lgCachedSliderTravel = 0;

function updateLiquidGlassSliderVisual(intensity, forceMeasure = false) {
  const clamped = Math.max(0, Math.min(100, parseInt(intensity, 10) || 0));
  const ratio = clamped / 100;
  const control = document.getElementById('lgSliderControl');
  if (control) {
    if (forceMeasure || lgCachedSliderTravel <= 0) {
      const thumb = document.getElementById('lgSliderThumb');
      const thumbW = (thumb && thumb.offsetWidth) || 38;
      lgCachedSliderTravel = Math.max(0, (control.clientWidth || 0) - thumbW);
    }
    const thumbX = ratio * lgCachedSliderTravel;
    control.style.setProperty('--lg-slider-ratio', ratio.toFixed(4));
    control.style.setProperty('--lg-thumb-x', `${thumbX.toFixed(2)}px`);
  }
  const valLabel = document.getElementById('lgIntensityValue');
  if (valLabel) valLabel.textContent = `${clamped}%`;
}

function syncLiquidGlassSettingsUI() {
  if (typeof LiquidGlass === 'undefined') return;
  const style = typeof LiquidGlass.getStyle === 'function' ? LiquidGlass.getStyle() : 'balanced';
  const intensity = typeof LiquidGlass.getIntensity === 'function' ? LiquidGlass.getIntensity() : 62;
  const mode = typeof LiquidGlass.getMode === 'function' ? LiquidGlass.getMode() : 'balanced';

  const seg = document.getElementById('lgStyleSegmented');
  if (seg) {
    seg.querySelectorAll('[data-lg-style]').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-lg-style') === style);
    });
  }

  const slider = document.getElementById('lgIntensitySlider');
  if (slider) slider.value = String(intensity);
  updateLiquidGlassSliderVisual(intensity, true);
  if (lgCachedSliderTravel <= 0) {
    requestAnimationFrame(() => updateLiquidGlassSliderVisual(intensity, true));
  }

  const hintEl = document.getElementById('lgCalibrationHint');
  if (hintEl) {
    if (mode === 'lite') {
      hintEl.textContent = 'El modo ligero reduce el desenfoque para mejorar el rendimiento.';
    } else {
      hintEl.textContent = 'Ajusta la transparencia y el contraste del efecto.';
    }
  }
}

(function bindLiquidGlassCalibrationControls() {
  const seg = document.getElementById('lgStyleSegmented');
  if (seg) {
    seg.querySelectorAll('[data-lg-style]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const nextStyle = btn.getAttribute('data-lg-style');
        if (nextStyle && typeof LiquidGlass !== 'undefined' && typeof LiquidGlass.setStyle === 'function') {
          LiquidGlass.setStyle(nextStyle);
          syncLiquidGlassSettingsUI();
          if (typeof LiquidGlass.syncSlidingPills === 'function') {
            LiquidGlass.syncSlidingPills(seg, true);
          }
        }
      });
    });
  }

  const slider = document.getElementById('lgIntensitySlider');
  const control = document.getElementById('lgSliderControl');
  if (slider) {
    let lastDetent = null;
    let pendingVal = null;
    let rafVisualId = null;
    let applyTimer = null;

    const flushVisual = () => {
      rafVisualId = null;
      if (pendingVal !== null) {
        updateLiquidGlassSliderVisual(pendingVal, false);
      }
    };

    const commitIntensity = (val, persist) => {
      clearTimeout(applyTimer);
      applyTimer = null;
      if (typeof LiquidGlass !== 'undefined' && typeof LiquidGlass.setIntensity === 'function') {
        LiquidGlass.setIntensity(val, { persist });
      }
    };

    const setDragging = (active) => {
      if (control) control.classList.toggle('is-dragging', active);
      if (active) {
        updateLiquidGlassSliderVisual(parseInt(slider.value, 10), true);
      } else if (pendingVal !== null) {
        commitIntensity(pendingVal, true);
        pendingVal = null;
      }
    };

    slider.addEventListener('pointerdown', () => setDragging(true), { passive: true });
    slider.addEventListener('pointerup', () => setDragging(false), { passive: true });
    slider.addEventListener('pointercancel', () => setDragging(false), { passive: true });
    slider.addEventListener('blur', () => setDragging(false));
    window.addEventListener('pointerup', () => {
      if (control && control.classList.contains('is-dragging')) setDragging(false);
    }, { passive: true });

    slider.addEventListener('input', () => {
      const val = parseInt(slider.value, 10);
      pendingVal = val;

      // 1. Zero-lag GPU visual update (transform only, batched per frame)
      if (rafVisualId === null) {
        rafVisualId = requestAnimationFrame(flushVisual);
      }

      // 2. Throttle heavy global optical recalc (~110ms) & defer localStorage write until release
      if (!applyTimer) {
        applyTimer = setTimeout(() => {
          applyTimer = null;
          if (pendingVal !== null) {
            commitIntensity(pendingVal, false);
          }
        }, 110);
      }

      const detent = (val === 0 || val === 50 || val === 100) ? val : null;
      if (detent !== null && detent !== lastDetent && window.Haptics && typeof window.Haptics.tick === 'function') {
        window.Haptics.tick();
      }
      lastDetent = detent;
    });

    slider.addEventListener('change', () => {
      const val = parseInt(slider.value, 10);
      pendingVal = null;
      updateLiquidGlassSliderVisual(val, false);
      commitIntensity(val, true);
    });
  }

  // Re-measure thumb travel & sliding pills when Settings is active and viewport resizes
  window.addEventListener('resize', () => {
    lgCachedSliderTravel = 0;
    if (typeof state !== 'undefined' && state.activeScreen === 'settings') {
      syncLiquidGlassSettingsUI();
      if (typeof LiquidGlass !== 'undefined' && typeof LiquidGlass.syncSlidingPills === 'function') {
        LiquidGlass.syncSlidingPills(document.getElementById('view-settings'));
      }
    }
  }, { passive: true });

  window.addEventListener('spotiecho:lite-mode-changed', () => {
    syncLiquidGlassSettingsUI();
  });

  requestAnimationFrame(syncLiquidGlassSettingsUI);
})();

const transferPlaybackBtn = document.getElementById('transferPlaybackHereBtn');
if (transferPlaybackBtn) {
  transferPlaybackBtn.addEventListener('click', async () => {
    const devRes = await spotifyFetch('/me/player/devices');
    const devices = (devRes && Array.isArray(devRes.devices)) ? devRes.devices : [];
    const echoId = await findEngineDeviceId();
    const safeFallbackDev = devices.find(d => typeof isAutoFallbackForbiddenDevice !== 'function' || !isAutoFallbackForbiddenDevice(d));
    const preferNative = typeof hasNativeAudioEngine === 'function' && hasNativeAudioEngine();
    const target = (preferNative ? (echoId || webPlayerDeviceId) : (webPlayerDeviceId || echoId)) || (safeFallbackDev && safeFallbackDev.id) || '';
    if (!target) {
      if (typeof showToast === 'function') {
        showToast('SpotiEcho Web Player aún no está listo en este dispositivo');
      }
      return;
    }
    state.userSelectedDeviceId = target;
    const ok = await transferPlaybackToDevice(target, true);
    if (ok && spotifyStatusText) {
      spotifyStatusText.textContent = `Reproduciendo en: ${target === webPlayerDeviceId ? 'SpotiEcho Web Player' : (echoId ? 'Echo Show 8 (Nativo)' : (safeFallbackDev ? safeFallbackDev.name : 'SpotiEcho'))}`;
    }
  });
}

// Apple Music iOS 26 Floating Liquid Glass Context Popover (••• in Now Playing)
(function initNowPlayingMoreSheet() {
  const moreBtn = document.getElementById('npSwitchDemoTrackBtn');
  const sheet = document.getElementById('npMoreSheet');
  const card = document.getElementById('npMorePopoverCard');
  if (!moreBtn || !sheet || !card) return;

  function closeMoreSheet() {
    sheet.classList.remove('open');
    moreBtn.classList.remove('is-popover-open');
  }

  function positionPopoverNearTrigger() {
    const isMobile = document.body.classList.contains('layout-mobile');
    const vpEl = document.getElementById('echoViewport');
    const vpRect = vpEl ? vpEl.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    const scale = isMobile ? 1 : (window._echoViewportScale || (vpEl && vpEl.offsetWidth ? vpRect.width / vpEl.offsetWidth : 1) || 1);
    const containerW = isMobile ? window.innerWidth : (vpEl ? vpEl.offsetWidth : 1024);
    const containerH = isMobile ? window.innerHeight : (vpEl ? vpEl.offsetHeight : 640);

    const btnRect = moreBtn.getBoundingClientRect();
    const btnRight = (btnRect.right - vpRect.left) / scale;
    const btnTop = (btnRect.top - vpRect.top) / scale;
    const btnBottom = (btnRect.bottom - vpRect.top) / scale;

    const popW = card.offsetWidth || 272;
    const popH = card.offsetHeight || 340;
    const margin = 12;

    // Align right edge of popover with trigger button, clamped neatly inside viewport
    let left = Math.max(margin, Math.min(containerW - popW - margin, btnRight - popW));

    // Prefer opening above the ••• button when it sits in the lower half (like Apple Music mobile/Now Playing)
    const spaceBelow = containerH - btnBottom - margin;
    const spaceAbove = btnTop - margin;
    let top;
    let originY;

    if (spaceBelow >= popH + 8 || spaceBelow >= spaceAbove) {
      top = Math.min(containerH - popH - margin, btnBottom + 10);
      originY = 'top';
    } else {
      top = Math.max(margin, btnTop - popH - 10);
      originY = 'bottom';
    }

    const originX = Math.max(24, Math.min(popW - 20, (btnRight - 18) - left));
    card.style.left = `${left.toFixed(1)}px`;
    card.style.top = `${top.toFixed(1)}px`;
    card.style.transformOrigin = `${originX.toFixed(1)}px ${originY}`;
  }

  const trackInfoCache = new Map();

  function formatSpanishReleaseDate(rawDate) {
    const s = String(rawDate || '').trim();
    if (!s) return { full: '', year: '' };
    const parts = s.split('-');
    const year = parts[0] || '';
    if (parts.length === 1) return { full: year, year };
    const months = [
      'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
      'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'
    ];
    const mIdx = Math.max(0, Math.min(11, (parseInt(parts[1], 10) || 1) - 1));
    if (parts.length === 2 || !parts[2]) {
      const mName = months[mIdx];
      return { full: `${mName.charAt(0).toUpperCase() + mName.slice(1)} de ${year}`, year };
    }
    const day = parseInt(parts[2], 10);
    return { full: day ? `${day} de ${months[mIdx]} de ${year}` : `${months[mIdx]} de ${year}`, year };
  }

  function buildTrackInfoMetaHtml(info) {
    const esc = (typeof escapeHtml === 'function')
      ? escapeHtml
      : (v) => String(v || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const dateFmt = formatSpanishReleaseDate(info.releaseDate);
    const yearTxt = dateFmt.year || info.year || '';
    const dateTxt = dateFmt.full || yearTxt || (info.loading ? 'Cargando fecha…' : 'No disponible');
    const typeLabel = info.albumType === 'single'
      ? 'Sencillo'
      : (info.albumType === 'compilation' ? 'Recopilación' : 'Álbum');
    const durStr = (typeof formatTime === 'function' && info.durationSec > 0) ? formatTime(info.durationSec) : '';
    const trackPosStr = (info.trackNumber > 0)
      ? (info.totalTracks > 0 ? `${info.trackNumber} de ${info.totalTracks}` : `${info.trackNumber}`)
      : '';

    const rows = [];
    if (info.albumName) rows.push(`<div class="track-info-row"><span class="track-info-k">${esc(typeLabel)}</span><span class="track-info-v">${esc(info.albumName)}</span></div>`);
    if (trackPosStr) rows.push(`<div class="track-info-row"><span class="track-info-k">Pista</span><span class="track-info-v">${esc(trackPosStr)}</span></div>`);
    if (durStr) rows.push(`<div class="track-info-row"><span class="track-info-k">Duración</span><span class="track-info-v">${esc(durStr)}</span></div>`);
    if (info.label) rows.push(`<div class="track-info-row"><span class="track-info-k">Sello</span><span class="track-info-v">${esc(info.label)}</span></div>`);

    const badges = [];
    if (info.explicit) badges.push('<span class="track-info-badge">Explícita (E)</span>');
    if (info.audioBadges) {
      if (info.audioBadges.dolbyAtmos) badges.push('<span class="track-info-badge">Dolby Atmos</span>');
      if (info.audioBadges.hiResLossless) badges.push('<span class="track-info-badge">Hi-Res Lossless</span>');
      else if (info.audioBadges.lossless) badges.push('<span class="track-info-badge">Lossless</span>');
      if (info.audioBadges.digitalMaster) badges.push('<span class="track-info-badge">Apple Digital Master</span>');
    }

    let html = `
      <div class="track-info-release-banner">
        <div>
          <div class="track-info-release-label">Fecha de lanzamiento</div>
          <div class="track-info-release-date">${esc(dateTxt)}</div>
        </div>
        ${yearTxt ? `<span class="track-info-year-pill">${esc(yearTxt)}</span>` : ''}
      </div>
    `;
    if (rows.length > 0) {
      html += `<div class="track-info-list">${rows.join('')}</div>`;
    }
    if (badges.length > 0) {
      html += `<div class="track-info-badges">${badges.join('')}</div>`;
    }
    if (info.copyright) {
      html += `<div class="track-info-copyright">${esc(info.copyright)}</div>`;
    }
    if (info.hasEditorial) {
      html += `<div class="track-info-section-title">Notas del editor</div>`;
    }
    return html;
  }

  async function openPlayingTrackInfoSheet() {
    if (typeof window.openReadingSheet !== 'function') return;
    const trackId = state.playingTrackId || '';
    const title = state.playingTrackTitle || 'Canción';
    const artist = state.playingArtist || 'Artista';
    const cover = state.playingCover || state.playingThumb || '';
    const npMotion = (typeof MotionArtwork !== 'undefined' && typeof MotionArtwork.getNowPlayingData === 'function')
      ? MotionArtwork.getNowPlayingData()
      : null;
    const editorialNote = (npMotion && npMotion.editorialNote) ? String(npMotion.editorialNote).trim() : '';
    const audioBadges = (npMotion && npMotion.audioBadges) ? npMotion.audioBadges : null;

    const cached = trackId ? trackInfoCache.get(trackId) : null;
    const initialInfo = cached ? { ...cached, audioBadges: cached.audioBadges || audioBadges, hasEditorial: Boolean(editorialNote) } : {
      albumName: state.playingAlbumTitle || '',
      albumType: 'album',
      releaseDate: '',
      year: '',
      trackNumber: 0,
      totalTracks: 0,
      durationSec: Math.round(state.durationSec || 0),
      explicit: false,
      label: '',
      copyright: '',
      audioBadges,
      hasEditorial: Boolean(editorialNote),
      loading: Boolean(trackId)
    };

    window.openReadingSheet({
      title,
      subtitle: initialInfo.year ? `${artist} • ${initialInfo.year}` : artist,
      cover,
      metaHtml: buildTrackInfoMetaHtml(initialInfo),
      text: editorialNote,
      isArtist: false
    });

    if (cached || !trackId || typeof spotifyFetch !== 'function') return;

    try {
      const tr = await spotifyFetch(`/tracks/${encodeURIComponent(trackId)}`);
      if (!tr || tr.error) return;
      const alb = tr.album || null;
      let label = '';
      let copyright = '';
      const albId = (alb && alb.id) || (state.playingAlbumId ? String(state.playingAlbumId).replace(/^alb_/, '') : '');
      if (albId) {
        const albFull = await spotifyFetch(`/albums/${encodeURIComponent(albId)}`).catch(() => null);
        if (albFull && !albFull.error) {
          label = albFull.label || '';
          if (Array.isArray(albFull.copyrights) && albFull.copyrights.length > 0) {
            const pCopy = albFull.copyrights.find(c => c && c.type === 'P') || albFull.copyrights[0];
            copyright = (pCopy && pCopy.text) ? String(pCopy.text).trim() : '';
          }
        }
      }

      const releaseDate = (alb && alb.release_date) ? String(alb.release_date) : '';
      const year = releaseDate ? releaseDate.split('-')[0] : '';
      const fullInfo = {
        albumName: (alb && alb.name) || state.playingAlbumTitle || '',
        albumType: (alb && alb.album_type) || 'album',
        releaseDate,
        year,
        trackNumber: Number(tr.track_number) || 0,
        totalTracks: (alb && Number(alb.total_tracks)) || 0,
        durationSec: tr.duration_ms ? Math.round(tr.duration_ms / 1000) : Math.round(state.durationSec || 0),
        explicit: Boolean(tr.explicit),
        label,
        copyright,
        audioBadges,
        hasEditorial: Boolean(editorialNote),
        loading: false
      };
      trackInfoCache.set(trackId, fullInfo);

      // Update live if sheet is still open for this track
      const edSheet = document.getElementById('albumEditorialSheet');
      if (edSheet && edSheet.classList.contains('open') && state.playingTrackId === trackId) {
        const metaEl = document.getElementById('trackInfoMetaCard');
        const subEl = document.getElementById('albumEditorialSheetArtist');
        if (metaEl) {
          metaEl.innerHTML = buildTrackInfoMetaHtml(fullInfo);
          metaEl.classList.remove('hidden');
        }
        if (subEl && year) subEl.textContent = `${artist} • ${year}`;
      }
    } catch (_) {}
  }

  function openMoreSheet() {
    const coverEl = document.getElementById('npMoreCover');
    const titleEl = document.getElementById('npMoreTitle');
    const artistEl = document.getElementById('npMoreArtist');
    const likeLabel = document.getElementById('npMoreLikeLabel');
    const likeIcon = document.getElementById('npMoreLikeIcon');

    const thumb = state.playingThumb || state.playingCover || '';
    if (coverEl && thumb) coverEl.src = thumb;
    if (titleEl) titleEl.textContent = state.playingTrackTitle || 'Reproduciendo';
    const cachedInfo = state.playingTrackId ? trackInfoCache.get(state.playingTrackId) : null;
    const knownAlb = state.playingAlbumId
      ? (liveCatalog.entities[state.playingAlbumId] || liveCatalog.entities[`alb_${String(state.playingAlbumId).replace(/^alb_/, '')}`])
      : null;
    const knownYear = (cachedInfo && cachedInfo.year) || (knownAlb && knownAlb.year) || '';
    if (artistEl) {
      const baseArtist = state.playingArtist || '';
      artistEl.textContent = (baseArtist && knownYear) ? `${baseArtist} • ${knownYear}` : baseArtist;
    }

    const isLiked = Boolean(state.playingTrackId && liveCatalog.likedTrackIds && liveCatalog.likedTrackIds.has(state.playingTrackId));
    if (likeLabel) likeLabel.textContent = isLiked ? 'Quitar de Tus me gusta' : 'Guardar en Tus me gusta';
    if (likeIcon) {
      likeIcon.setAttribute('fill', isLiked ? '#1ed760' : 'none');
      likeIcon.setAttribute('stroke', isLiked ? '#1ed760' : 'currentColor');
    }

    positionPopoverNearTrigger();
    moreBtn.classList.add('is-popover-open');
    sheet.classList.add('open');
  }

  async function navigateToPlayingAlbum() {
    closeMoreSheet();
    let albumId = state.playingAlbumId || null;
    let albumObj = null;

    if (!albumId && state.playingTrackId && typeof spotifyFetch === 'function') {
      try {
        const trackRes = await spotifyFetch(`/tracks/${encodeURIComponent(state.playingTrackId)}`);
        if (trackRes && trackRes.album && trackRes.album.id) {
          albumId = trackRes.album.id;
          albumObj = trackRes.album;
          state.playingAlbumId = albumId;
        }
      } catch (_) { }
    }

    if (!albumId && state.playingAlbumTitle && typeof spotifyFetch === 'function') {
      try {
        const q = `album:${state.playingAlbumTitle}${state.playingArtist ? ' artist:' + String(state.playingArtist).split(',')[0].trim() : ''}`;
        const sRes = await spotifyFetch(`/search?q=${encodeURIComponent(q)}&type=album&limit=3`);
        const firstAlb = sRes && sRes.albums && Array.isArray(sRes.albums.items) ? sRes.albums.items[0] : null;
        if (firstAlb && firstAlb.id) {
          albumId = firstAlb.id;
          albumObj = firstAlb;
          state.playingAlbumId = albumId;
        }
      } catch (_) { }
    }

    if (!albumId) {
      if (typeof showToast === 'function') showToast('No se encontró el álbum de esta canción');
      return;
    }

    const entityId = albumId.startsWith('alb_') ? albumId : `alb_${albumId}`;
    const rawSpotifyId = entityId.replace(/^alb_/, '');
    if (!liveCatalog.entities[entityId]) {
      const imgs = albumObj && Array.isArray(albumObj.images) ? albumObj.images : [];
      const coverMed = (imgs.length > 0 && typeof getSpotifyImage === 'function') ? getSpotifyImage(imgs, 'medium') : (state.playingCover || state.playingThumb || DEFAULT_ALBUM_COVER);
      const coverLg = (imgs.length > 0 && typeof getSpotifyImage === 'function') ? getSpotifyImage(imgs, 'large') : (state.playingCover || coverMed);
      const year = (albumObj && albumObj.release_date) ? String(albumObj.release_date).split('-')[0] : '';
      const albType = (albumObj && albumObj.album_type === 'single') ? 'Sencillo' : 'Álbum';
      liveCatalog.entities[entityId] = {
        id: entityId,
        spotifyId: rawSpotifyId,
        type: 'album',
        uri: `spotify:album:${rawSpotifyId}`,
        title: (albumObj && albumObj.name) || state.playingAlbumTitle || 'Álbum',
        artist: (albumObj && Array.isArray(albumObj.artists) && albumObj.artists.length > 0)
          ? albumObj.artists.map(a => a.name).join(', ')
          : (state.playingArtist || ''),
        meta: year ? `${albType} • ${year}` : albType,
        cover: coverMed,
        coverLarge: coverLg,
        tracks: null
      };
    }

    if (typeof closeNowPlaying === 'function') closeNowPlaying();
    if (typeof openEntityDetail === 'function') openEntityDetail(entityId);
  }

  moreBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openMoreSheet();
  });

  sheet.addEventListener('click', (e) => {
    if (e.target === sheet || (e.target && e.target.closest && e.target.closest('#npMoreSheetClose'))) {
      closeMoreSheet();
      return;
    }
    const row = e.target && e.target.closest ? e.target.closest('[data-np-more-action]') : null;
    if (!row) return;
    e.stopPropagation();
    const action = row.getAttribute('data-np-more-action');

    if (action === 'album') {
      navigateToPlayingAlbum();
    } else if (action === 'artist') {
      closeMoreSheet();
      const firstArtist = Array.isArray(state.playingArtists) && state.playingArtists[0] ? state.playingArtists[0] : null;
      const artId = (firstArtist && firstArtist.id) || state.playingArtistId || '';
      const artName = (firstArtist && firstArtist.name) || (state.playingArtist ? String(state.playingArtist).split(',')[0].trim() : '');
      if (typeof closeNowPlaying === 'function') closeNowPlaying();
      if (typeof openArtistDetail === 'function' && (artId || artName)) {
        openArtistDetail(artId || artName, artName);
      }
    } else if (action === 'credits') {
      closeMoreSheet();
      openPlayingTrackInfoSheet();
    } else if (action === 'like') {
      closeMoreSheet();
      const favBtn = document.getElementById('npFavBtn');
      if (favBtn) favBtn.click();
    } else if (action === 'lyrics') {
      closeMoreSheet();
      const lyricsBtn = document.getElementById('npToggleLyricsBtn') || document.getElementById('npLyricsBtn');
      if (lyricsBtn) lyricsBtn.click();
    } else if (action === 'queue') {
      closeMoreSheet();
      const queueBtn = document.getElementById('npToggleQueueBtn') || document.getElementById('npQueueBtn');
      if (queueBtn) queueBtn.click();
    } else if (action === 'devices') {
      closeMoreSheet();
      const devBtn = document.getElementById('npDeviceIndicatorRow');
      if (devBtn) devBtn.click();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && sheet.classList.contains('open')) {
      closeMoreSheet();
    }
  });
})();

// Viewport scaling & lifecycle are managed by src/js/core/viewport.js (Viewport)
// Horizontal mouse wheel scrolling for horizontal shelves & artist albums rail
document.addEventListener('wheel', (e) => {
  if (state.isNowPlayingOpen) return;
  const row = e.target.closest('.cards-scroll-row, .mixes-scroll-row, .artist-albums-rail');
  if (row && row.scrollWidth > row.clientWidth && e.deltaY !== 0 && !e.deltaX) {
    const atLeft = row.scrollLeft <= 0 && e.deltaY < 0;
    const atRight = row.scrollLeft + row.clientWidth >= row.scrollWidth - 1 && e.deltaY > 0;
    if (!atLeft && !atRight) {
      e.preventDefault();
      row.scrollLeft += e.deltaY;
    }
  }
}, { passive: false });

if (typeof Viewport !== 'undefined' && typeof Viewport.fit === 'function') {
  Viewport.fit();
}

