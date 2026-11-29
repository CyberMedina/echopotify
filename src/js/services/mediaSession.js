/* ==========================================================================
   SERVICE: Native Lockscreen & System Media Session Controller
   Standard navigator.mediaSession integration (Metadata, PlaybackState,
   PositionState, Play/Pause/Prev/Next/Seek) — Zero silent-audio hacks.
   ========================================================================== */
'use strict';

window.NativeMediaSession = (function initNativeMediaSession() {
  const supported = (typeof navigator !== 'undefined' && 'mediaSession' in navigator);
  let lastMetaKey = '';
  let lastPosSyncMs = 0;
  let handlersBound = false;
  let reassertTimerA = null;
  let reassertTimerB = null;

  function safeSetActionHandler(action, handler) {
    if (!supported) return;
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch (_) {
      // Action not supported on this browser/OS version
    }
  }

  function seekToSeconds(targetSec) {
    if (typeof state === 'undefined') return;
    const duration = Math.max(0, Number(state.durationSec) || 0);
    const clamped = duration > 0
      ? Math.max(0, Math.min(duration, Number(targetSec) || 0))
      : Math.max(0, Number(targetSec) || 0);
    const seekMs = Math.round(clamped * 1000);

    state.currentTimeSec = clamped;
    if (typeof lockUserPlaybackIntent === 'function') {
      lockUserPlaybackIntent('seek', {
        durationMs: 2200,
        targetSeekSec: clamped,
        targetIsPlaying: state.isPlaying
      });
    }
    if (typeof updateScrubberAndLyricsUI === 'function') {
      updateScrubberAndLyricsUI(true);
    }
    if (typeof isLocalWebPlayerActive === 'function' && isLocalWebPlayerActive() && typeof webPlayer !== 'undefined' && webPlayer && typeof webPlayer.seek === 'function') {
      try { webPlayer.seek(seekMs); } catch (_) { }
    } else if (typeof spotifyAuth !== 'undefined' && spotifyAuth && spotifyAuth.accessToken && typeof spotifyFetch === 'function') {
      spotifyFetch(`/me/player/seek?position_ms=${seekMs}`, { method: 'PUT' });
    }
    syncPositionState(true);
  }

  function bindActionHandlers() {
    if (!supported || handlersBound) return;
    handlersBound = true;

    safeSetActionHandler('play', () => {
      if (typeof state !== 'undefined' && !state.isPlaying && typeof togglePlayPause === 'function') {
        togglePlayPause();
      }
    });

    safeSetActionHandler('pause', () => {
      if (typeof state !== 'undefined' && state.isPlaying && typeof togglePlayPause === 'function') {
        togglePlayPause();
      }
    });

    safeSetActionHandler('previoustrack', () => {
      if (typeof skipPrevTrack === 'function') skipPrevTrack();
    });

    safeSetActionHandler('nexttrack', () => {
      if (typeof skipNextTrack === 'function') skipNextTrack();
    });

    safeSetActionHandler('seekto', (details) => {
      if (!details || typeof details.seekTime !== 'number') return;
      seekToSeconds(details.seekTime);
    });

    safeSetActionHandler('seekbackward', (details) => {
      if (typeof state === 'undefined') return;
      const offset = (details && details.seekOffset) ? details.seekOffset : 10;
      seekToSeconds((Number(state.currentTimeSec) || 0) - offset);
    });

    safeSetActionHandler('seekforward', (details) => {
      if (typeof state === 'undefined') return;
      const offset = (details && details.seekOffset) ? details.seekOffset : 10;
      seekToSeconds((Number(state.currentTimeSec) || 0) + offset);
    });
  }

  function buildArtworkList(coverUrl, thumbUrl) {
    const artwork = [];
    const primary = (coverUrl && typeof coverUrl === 'string' && !coverUrl.startsWith('data:image')) ? coverUrl : '';
    const secondary = (thumbUrl && typeof thumbUrl === 'string' && !thumbUrl.startsWith('data:image')) ? thumbUrl : primary;
    if (secondary) {
      artwork.push({ src: secondary, sizes: '128x128' });
      artwork.push({ src: secondary, sizes: '256x256' });
    }
    if (primary) {
      artwork.push({ src: primary, sizes: '512x512' });
    }
    return artwork;
  }

  function syncDocumentTitle(title, artist) {
    if (typeof document === 'undefined') return;
    if (title) {
      const nextDocTitle = artist ? `${title} • ${artist}` : title;
      if (document.title !== nextDocTitle) document.title = nextDocTitle;
    } else if (document.title !== 'SpotiEcho') {
      document.title = 'SpotiEcho';
    }
  }

  function syncMetadata(force = false) {
    if (typeof state === 'undefined') return;
    const title = (state.playingTrackTitle || '').trim();
    const artist = (state.playingArtist || 'Spotify').trim();
    const album = (state.playingAlbumTitle || '').trim();
    const cover = state.playingCover || '';
    const thumb = state.playingThumb || cover;

    syncDocumentTitle(title, artist);
    if (!supported || typeof MediaMetadata === 'undefined') return;
    bindActionHandlers();

    if (!title) return;
    const metaKey = `${title}|${artist}|${album}|${cover}`;
    if (!force && metaKey === lastMetaKey) return;
    lastMetaKey = metaKey;

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title,
        artist,
        album,
        artwork: buildArtworkList(cover, thumb)
      });
    } catch (_) { }
  }

  function syncPositionState(force = false) {
    if (!supported || typeof state === 'undefined') return;
    if (typeof navigator.mediaSession.setPositionState !== 'function') return;

    const now = Date.now();
    if (!force && (now - lastPosSyncMs) < 1500) return;
    lastPosSyncMs = now;

    const duration = Number(state.durationSec) || 0;
    if (duration <= 0) return;
    const position = Math.max(0, Math.min(duration, Number(state.currentTimeSec) || 0));

    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: state.isPlaying ? 1.0 : 0.0,
        position
      });
    } catch (_) {
      try {
        navigator.mediaSession.setPositionState({
          duration,
          playbackRate: 1.0,
          position
        });
      } catch (_) { }
    }
  }

  function scheduleReassert() {
    if (!supported) return;
    clearTimeout(reassertTimerA);
    clearTimeout(reassertTimerB);
    // Re-assert after Spotify Web Playback SDK iframe starts/switches audio
    reassertTimerA = setTimeout(() => {
      syncMetadata(true);
      syncPlaybackState();
    }, 450);
    reassertTimerB = setTimeout(() => {
      syncMetadata(true);
      syncPlaybackState();
    }, 1500);
  }

  function syncPlaybackState() {
    if (!supported || typeof state === 'undefined') return;
    bindActionHandlers();
    try {
      if (!state.playingTrackTitle) {
        navigator.mediaSession.playbackState = 'none';
      } else {
        navigator.mediaSession.playbackState = state.isPlaying ? 'playing' : 'paused';
      }
    } catch (_) { }
    syncPositionState(true);
  }

  function sync(forceReassert = false) {
    syncMetadata(Boolean(forceReassert));
    syncPlaybackState();
    if (forceReassert) scheduleReassert();
  }

  if (supported) {
    bindActionHandlers();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (typeof state !== 'undefined' && state.playingTrackTitle) {
          syncMetadata(true);
          syncPlaybackState();
        }
      });
    }
  }

  return {
    sync,
    syncMetadata,
    syncPlaybackState,
    syncPositionState
  };
})();
