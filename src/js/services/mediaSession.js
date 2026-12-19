/* ==========================================================================
   SERVICE: Native Lockscreen & System Media Session Controller
   Standard navigator.mediaSession integration (Metadata, PlaybackState,
   PositionState, Play/Pause/Prev/Next/Seek) + silent PCM WAV anchor while
   local Web Playback SDK is playing so Android Live Updates / Dynamic Island
   stays open continuously across track switches without collapsing.
   ========================================================================== */
'use strict';

window.NativeMediaSession = (function initNativeMediaSession() {
  const supported = (typeof navigator !== 'undefined' && 'mediaSession' in navigator);
  let lastMetaKey = '';
  let lastPosSyncMs = 0;
  let handlersBound = false;
  let reassertTimer = null;
  let anchorAudio = null;
  let anchorBlobUrl = '';

  function createSilentWavUrl() {
    if (anchorBlobUrl) return anchorBlobUrl;
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return '';
    }
    const sampleRate = 8000;
    const numSamples = sampleRate; // 1s of 16-bit mono digital silence (~16KB)
    const dataSize = numSamples * 2;
    const buf = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buf);
    const writeStr = (off, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);
    anchorBlobUrl = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    return anchorBlobUrl;
  }

  function getAnchorAudio() {
    if (anchorAudio) return anchorAudio;
    if (typeof Audio === 'undefined') return null;
    const url = createSilentWavUrl();
    if (!url) return null;
    const el = new Audio(url);
    el.loop = true;
    el.preload = 'auto';
    el.volume = 0.01; // Unmuted & >0 so Chromium Android holds MediaSession across SDK track switches
    try { el.setAttribute('playsinline', ''); } catch (_) { }
    anchorAudio = el;
    return anchorAudio;
  }

  function shouldKeepSessionAlive() {
    if (!supported || typeof state === 'undefined') return false;
    // Native Android APK owns MediaSessionCompat via PlaybackNotificationService —
    // running a redundant looping silent WAV <audio> wastes an extra AudioTrack + Media mixer!
    if (
      typeof window !== 'undefined' &&
      window.SpotiEchoNative &&
      (typeof window.SpotiEchoNative.updateMediaNotificationV2 === 'function' ||
       typeof window.SpotiEchoNative.updateMediaNotification === 'function')
    ) {
      return false;
    }
    if (!state.isPlaying || !state.playingTrackTitle) return false;
    return typeof isLocalWebPlayerActive === 'function' && isLocalWebPlayerActive();
  }

  function syncAudioAnchor() {
    if (shouldKeepSessionAlive()) {
      const el = getAnchorAudio();
      if (el && el.paused) {
        try {
          const p = el.play();
          if (p && typeof p.catch === 'function') p.catch(() => { });
        } catch (_) { }
      }
    } else if (anchorAudio && !anchorAudio.paused) {
      try { anchorAudio.pause(); } catch (_) { }
    }
  }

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
    syncNativeAndroidNotification();
  }

  function bindActionHandlers() {
    if (!supported || handlersBound) return;
    handlersBound = true;

    safeSetActionHandler('play', () => {
      if (typeof logAppEvent === 'function') {
        logAppEvent('MEDIA', 'mediaSession action: play', {
          hidden: typeof document !== 'undefined' ? document.hidden : false,
          isPlaying: typeof state !== 'undefined' ? Boolean(state.isPlaying) : false,
          track: typeof state !== 'undefined' ? (state.playingTrackTitle || '') : ''
        });
      }
      if (typeof state !== 'undefined' && !state.isPlaying && typeof togglePlayPause === 'function') {
        togglePlayPause();
      }
    });

    safeSetActionHandler('pause', () => {
      if (typeof logAppEvent === 'function') {
        logAppEvent('MEDIA', 'mediaSession action: pause', {
          hidden: typeof document !== 'undefined' ? document.hidden : false,
          isPlaying: typeof state !== 'undefined' ? Boolean(state.isPlaying) : false,
          track: typeof state !== 'undefined' ? (state.playingTrackTitle || '') : ''
        });
      }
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
    syncNativeAndroidNotification();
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
    clearTimeout(reassertTimer);
    // Single gentle re-assert after Spotify Web Playback SDK iframe starts/switches audio
    reassertTimer = setTimeout(() => {
      syncAudioAnchor();
      syncMetadata(true);
      syncPlaybackState();
    }, 650);
  }

  function syncPlaybackState() {
    if (typeof state === 'undefined') return;
    syncNativeAndroidNotification();
    if (!supported) return;
    bindActionHandlers();
    syncAudioAnchor();
    try {
      if (!state.playingTrackTitle) {
        navigator.mediaSession.playbackState = 'none';
      } else {
        navigator.mediaSession.playbackState = state.isPlaying ? 'playing' : 'paused';
      }
    } catch (_) { }
    syncPositionState(true);
    syncNativeAndroidNotification();
  }

  let lastNativeNotifyKey = '';
  let lastNativeNotifyAt = 0;
  let lastNativeNotifyPosMs = 0;
  let lastKeepScreenOn = null;

  function syncKeepScreenOn() {
    if (typeof window === 'undefined' || !window.SpotiEchoNative || typeof window.SpotiEchoNative.setKeepScreenOn !== 'function') {
      return;
    }
    const visible = (typeof document === 'undefined' || !document.hidden);
    const shouldKeep = Boolean(
      visible &&
      typeof state !== 'undefined' &&
      state.isNowPlayingOpen &&
      state.isPlaying &&
      state.hasValidLyrics &&
      state.nowPlayingMode === 'lyrics'
    );
    if (shouldKeep === lastKeepScreenOn) return;
    lastKeepScreenOn = shouldKeep;
    try {
      window.SpotiEchoNative.setKeepScreenOn(shouldKeep);
    } catch (_) { }
  }

  function syncNativeAndroidNotification(force = false) {
    syncKeepScreenOn();
    if (typeof window === 'undefined' || !window.SpotiEchoNative) return;
    const hasV2 = typeof window.SpotiEchoNative.updateMediaNotificationV2 === 'function';
    const hasV1 = typeof window.SpotiEchoNative.updateMediaNotification === 'function';
    if (!hasV2 && !hasV1) return;
    if (typeof state === 'undefined') return;
    const title = (state.playingTrackTitle || '').trim();
    const artist = (state.playingArtist || 'Spotify').trim();
    const album = (state.playingAlbumTitle || '').trim();
    const cover = (state.playingCover && !String(state.playingCover).startsWith('data:'))
      ? String(state.playingCover)
      : ((state.playingThumb && !String(state.playingThumb).startsWith('data:')) ? String(state.playingThumb) : '');
    const isPlaying = Boolean(state.isPlaying);
    const isLiked = Boolean(typeof spotifyAuth !== 'undefined' && spotifyAuth && spotifyAuth.isLiked);
    const durMs = Math.max(0, Math.round((Number(state.durationSec) || 0) * 1000));
    const posMs = Math.max(0, Math.round((Number(state.currentTimeSec) || 0) * 1000));

    const key = `${title}|${artist}|${album}|${cover}|${isPlaying ? 1 : 0}|${isLiked ? 1 : 0}`;
    const now = Date.now();
    const expectedPos = isPlaying ? (lastNativeNotifyPosMs + (now - lastNativeNotifyAt)) : lastNativeNotifyPosMs;
    const posDriftMs = Math.abs(posMs - expectedPos);
    if (!force && key === lastNativeNotifyKey && posDriftMs < 4500 && (now - lastNativeNotifyAt) < 25000) {
      return;
    }
    lastNativeNotifyKey = key;
    lastNativeNotifyAt = now;
    lastNativeNotifyPosMs = posMs;

    try {
      if (hasV2) {
        window.SpotiEchoNative.updateMediaNotificationV2(
          title,
          artist,
          album,
          cover,
          isPlaying,
          durMs,
          posMs,
          isLiked
        );
      } else {
        window.SpotiEchoNative.updateMediaNotification(
          title,
          artist,
          album,
          cover,
          isPlaying,
          durMs,
          posMs
        );
      }
    } catch (_) { }
  }

  window.handleNativeMediaAction = (action, seekSec) => {
    if (typeof logAppEvent === 'function') {
      logAppEvent('MEDIA', `nativeMediaAction: ${action}`, {
        hidden: typeof document !== 'undefined' ? document.hidden : false,
        isPlaying: typeof state !== 'undefined' ? Boolean(state.isPlaying) : false,
        track: typeof state !== 'undefined' ? (state.playingTrackTitle || '') : '',
        seekSec: typeof seekSec === 'number' ? Math.round(seekSec) : undefined
      });
    }
    if (action === 'play') {
      if (typeof state !== 'undefined' && !state.isPlaying && typeof togglePlayPause === 'function') togglePlayPause();
    } else if (action === 'pause') {
      if (typeof state !== 'undefined' && state.isPlaying && typeof togglePlayPause === 'function') togglePlayPause();
    } else if (action === 'next') {
      if (typeof skipNextTrack === 'function') skipNextTrack();
    } else if (action === 'prev') {
      if (typeof skipPrevTrack === 'function') skipPrevTrack();
    } else if (action === 'toggle_like') {
      if (typeof state !== 'undefined' && state.playingTrackId && typeof toggleLikeTrack === 'function') {
        toggleLikeTrack(state.playingTrackId, {
          title: state.playingTrackTitle,
          artist: state.playingArtist,
          album: state.playingAlbumTitle,
          cover: state.playingCover,
          duration: state.durationSec
        });
      }
    } else if (action === 'seek' && typeof seekSec === 'number' && seekSec >= 0) {
      seekToSeconds(seekSec);
    }
  };

  function sync(forceReassert = false) {
    syncAudioAnchor();
    syncMetadata(Boolean(forceReassert));
    syncPlaybackState();
    syncNativeAndroidNotification();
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
      // Ensure anchor unlocks on first user gesture if playback was already active
      const unlockAnchor = () => {
        if (shouldKeepSessionAlive() && (!anchorAudio || anchorAudio.paused)) {
          syncAudioAnchor();
        }
      };
      document.addEventListener('pointerdown', unlockAnchor, { passive: true });
      document.addEventListener('keydown', unlockAnchor, { passive: true });
    }
  }

  return {
    sync,
    syncMetadata,
    syncPlaybackState,
    syncPositionState,
    syncKeepScreenOn
  };
})();
