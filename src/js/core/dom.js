/* ==========================================================================
   CORE: Centralized DOM References & Theme Helpers
   ========================================================================== */
'use strict';

// --------------------------------------------------------------------------
// 2. DOM REFERENCES
// --------------------------------------------------------------------------
const root = document.documentElement;

function applyNeutralLikedTheme() {
  const isDark = document.body.classList.contains('theme-dark');
  document.body.classList.toggle('album-dark-active', isDark);
  document.body.classList.toggle('album-light-active', !isDark);
  if (isDark) {
    root.style.setProperty('--album-bg-top', '#1c192b');
    root.style.setProperty('--album-bg-mid', '#13131b');
    root.style.setProperty('--album-bg-bottom', '#0d0e13');
    root.style.setProperty('--album-fg-primary', '#ffffff');
    root.style.setProperty('--album-fg-secondary', 'rgba(255, 255, 255, 0.72)');
    root.style.setProperty('--album-fg-muted', 'rgba(255, 255, 255, 0.48)');
    root.style.setProperty('--album-hairline', 'rgba(255, 255, 255, 0.10)');
    root.style.setProperty('--album-play-bg', '#1db954');
    root.style.setProperty('--album-play-fg', '#ffffff');
    root.style.setProperty('--album-circle-bg', 'rgba(255, 255, 255, 0.14)');
    root.style.setProperty('--album-circle-fg', '#ffffff');
    root.style.setProperty('--album-row-hover', 'rgba(255, 255, 255, 0.08)');
    root.style.setProperty('--album-row-active', 'rgba(255, 255, 255, 0.15)');
    root.style.setProperty('--album-cover-shadow', 'rgba(69, 10, 245, 0.35)');
  } else {
    root.style.setProperty('--album-bg-top', '#dcd8f2');
    root.style.setProperty('--album-bg-mid', '#eae7f3');
    root.style.setProperty('--album-bg-bottom', '#f3efe8');
    root.style.setProperty('--album-fg-primary', '#111214');
    root.style.setProperty('--album-fg-secondary', 'rgba(17, 18, 20, 0.70)');
    root.style.setProperty('--album-fg-muted', 'rgba(17, 18, 20, 0.50)');
    root.style.setProperty('--album-hairline', 'rgba(17, 18, 20, 0.10)');
    root.style.setProperty('--album-play-bg', '#1db954');
    root.style.setProperty('--album-play-fg', '#ffffff');
    root.style.setProperty('--album-circle-bg', 'rgba(17, 18, 20, 0.08)');
    root.style.setProperty('--album-circle-fg', '#111214');
    root.style.setProperty('--album-row-hover', 'rgba(17, 18, 20, 0.05)');
    root.style.setProperty('--album-row-active', 'rgba(17, 18, 20, 0.10)');
    root.style.setProperty('--album-cover-shadow', 'rgba(69, 10, 245, 0.22)');
  }
}
const echoViewport = document.getElementById('echoViewport');
const nowPlayingOverlay = document.getElementById('nowPlayingOverlay');
const miniPlayer = document.getElementById('miniPlayer');
const miniPlayerLeft = document.querySelector('#miniPlayer .mini-player-left');
const miniPlayerThumb = document.getElementById('miniPlayerThumb');
const miniPlayerTitle = document.getElementById('miniPlayerTitle');
const miniPlayerArtist = document.getElementById('miniPlayerArtist');
const miniPlayPauseBtn = document.getElementById('miniPlayPauseBtn');
const miniNextBtn = document.getElementById('miniNextBtn');
const miniLikeBtn = document.getElementById('miniLikeBtn');

const npCoverStage = document.getElementById('npCoverStage');
const npCoverGhost = document.getElementById('npCoverGhost');
const npCoverArt = document.getElementById('npCoverArt');
const npMetaTextCol = document.getElementById('npMetaTextCol');
const npTrackTitle = document.getElementById('npTrackTitle');
const npTrackArtist = document.getElementById('npTrackArtist');
const npScrubberTrack = document.getElementById('npScrubberTrack');
const npScrubberFill = document.getElementById('npScrubberFill');
const npScrubberThumb = document.getElementById('npScrubberThumb');
const npTimeElapsed = document.getElementById('npTimeElapsed');
const npTimeRemaining = document.getElementById('npTimeRemaining');
const npPlayPauseBtn = document.getElementById('npPlayPauseBtn');
const npPlayPauseSvg = document.getElementById('npPlayPauseSvg');
const npPrevBtn = document.getElementById('npPrevBtn');
const npNextBtn = document.getElementById('npNextBtn');
const npCloseBtn = document.getElementById('npCloseBtn') || null;
const npGrabberZone = document.getElementById('npGrabberZone');
const npGrabberPill = document.getElementById('npGrabberPill');
const npFavBtn = document.getElementById('npFavBtn');
const lyricsScrollTrack = document.getElementById('lyricsScrollTrack');
const npRightLyrics = document.getElementById('npRightLyrics');
const npRightQueue = document.getElementById('npRightQueue');
const npToggleLyricsBtn = document.getElementById('npToggleLyricsBtn');
const npToggleTranslateBtn = document.getElementById('npToggleTranslateBtn');
const npToggleQueueBtn = document.getElementById('npToggleQueueBtn');
const npLyricsBubbleBtn = document.getElementById('npLyricsBubbleBtn') || npToggleLyricsBtn;
const npQueueHeading = document.getElementById('npQueueHeading');
const npQueueSubheading = document.getElementById('npQueueSubheading');
const npQueueSeeAllBtn = document.getElementById('npQueueSeeAllBtn');
const npQueueSeeAllLabel = document.getElementById('npQueueSeeAllLabel');
const npQueueCurrentCard = document.getElementById('npQueueCurrentCard');
const npQueueCurrentThumb = document.getElementById('npQueueCurrentThumb');
const npQueueCurrentTitle = document.getElementById('npQueueCurrentTitle');
const npQueueCurrentArtist = document.getElementById('npQueueCurrentArtist');
const npQueueEq = document.getElementById('npQueueEq');
const npQueueListContainer = document.getElementById('npQueueListContainer');

const spotifyModal = document.getElementById('spotifyModal');
const devicesModal = document.getElementById('devicesModal');
const closeDevicesModalBtn = document.getElementById('closeDevicesModalBtn');
const devicesListContainer = document.getElementById('devicesListContainer');
const npDeviceIndicatorRow = document.getElementById('npDeviceIndicatorRow');
const npActiveDeviceName = document.getElementById('npActiveDeviceName');
const spotifyClientIdInput = document.getElementById('spotifyClientIdInput');
const spotifyTokenInput = document.getElementById('spotifyTokenInput');
const spotifyStatusDot = document.getElementById('spotifyStatusDot');
const spotifyStatusText = document.getElementById('spotifyStatusText');

function parseCssRgb(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^#[0-9a-fA-F]{6}$/.test(s)) {
    return [
      parseInt(s.slice(1, 3), 16),
      parseInt(s.slice(3, 5), 16),
      parseInt(s.slice(5, 7), 16)
    ];
  }
  const m = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return null;
  return [
    Math.max(0, Math.min(255, parseInt(m[1], 10) || 0)),
    Math.max(0, Math.min(255, parseInt(m[2], 10) || 0)),
    Math.max(0, Math.min(255, parseInt(m[3], 10) || 0))
  ];
}

function rgbToHex(rgb) {
  if (!Array.isArray(rgb) || rgb.length < 3) return null;
  const toHex = (n) => Math.max(0, Math.min(255, Math.round(n) || 0)).toString(16).padStart(2, '0');
  return `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`;
}

function cssColorToHex(raw) {
  return rgbToHex(parseCssRgb(raw));
}

// Syncs Android/iOS PWA status bar (<meta name="theme-color">), seamless top-edge fade (--status-bar-color)
// and edge-to-edge bottom navigation bar color
function syncSystemBarsColor(forceRepaint = false) {
  if (typeof getComputedStyle !== 'function') return;
  const isDark = document.body && document.body.classList.contains('theme-dark');
  const rootStyle = getComputedStyle(document.documentElement);
  let topColor = isDark ? '#111820' : '#b9cbd6';
  let bottomColor = isDark ? '#0f1013' : '#e4d8c5';

  if (typeof state !== 'undefined' && state.isNowPlayingOpen) {
    const meshEl = document.getElementById('npMeshBg');
    const meshStyle = meshEl ? getComputedStyle(meshEl) : rootStyle;
    const c1 = parseCssRgb(meshStyle.getPropertyValue('--np-c1'));
    const c2 = parseCssRgb(meshStyle.getPropertyValue('--np-c2'));
    const c4 = parseCssRgb(meshStyle.getPropertyValue('--np-c4'));
    if (c1 && c4) {
      // Blend darkest base (--np-c4) with primary accent (--np-c1) so status bar matches top edge of mesh
      topColor = rgbToHex([
        c4[0] * 0.58 + c1[0] * 0.42,
        c4[1] * 0.58 + c1[1] * 0.42,
        c4[2] * 0.58 + c1[2] * 0.42
      ]);
    } else {
      topColor = rgbToHex(c4 || c2 || c1) || '#14191f';
    }
    bottomColor = rgbToHex(c2 || c4 || c1) || topColor;
  } else if (typeof state !== 'undefined' && state.activeScreen === 'album') {
    topColor = cssColorToHex(rootStyle.getPropertyValue('--album-bg-top')) || topColor;
    bottomColor = cssColorToHex(rootStyle.getPropertyValue('--album-bg-bottom')) || topColor;
  } else if (typeof state !== 'undefined' && state.activeScreen === 'artist') {
    topColor = cssColorToHex(rootStyle.getPropertyValue('--album-bg-top')) || '#0d1210';
    bottomColor = cssColorToHex(rootStyle.getPropertyValue('--album-bg-bottom')) || topColor;
  }

  let metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    if (forceRepaint) {
      // En Android Chrome PWA tras volver de segundo plano, re-insertar el meta obliga al WebAPK a repintar la barra
      // de estado y elimina la franja blanca superior residual.
      const freshMeta = metaTheme.cloneNode(true);
      freshMeta.setAttribute('content', topColor);
      if (metaTheme.parentNode) {
        metaTheme.parentNode.replaceChild(freshMeta, metaTheme);
      }
      metaTheme = freshMeta;
    } else if (metaTheme.getAttribute('content') !== topColor) {
      metaTheme.setAttribute('content', topColor);
    }
  }
  if (document.documentElement) {
    document.documentElement.style.setProperty('--status-bar-color', topColor);
    document.documentElement.style.backgroundColor = topColor;
  }
  if (document.body) {
    document.body.style.backgroundColor = bottomColor;
  }

  // En APK nativo (Capacitor): modo inmersivo (sin hora ni barras) en Echo Show/horizontal y en Now Playing abierto
  if (typeof window !== 'undefined' && window.SpotiEchoNative && typeof window.SpotiEchoNative.setImmersive === 'function') {
    const isNowPlayingOpen = Boolean(typeof state !== 'undefined' && state.isNowPlayingOpen);
    const isEchoShowOrLandscape = Boolean(
      (document.body && !document.body.classList.contains('layout-mobile')) ||
      (window.innerWidth > window.innerHeight && window.innerWidth >= 600)
    );
    const shouldBeImmersive = isEchoShowOrLandscape || isNowPlayingOpen;

    let lightIcons = !isDark;
    if (isNowPlayingOpen) {
      lightIcons = false;
    } else if (typeof state !== 'undefined' && state.activeScreen === 'album') {
      lightIcons = Boolean(document.body && document.body.classList.contains('album-light-active'));
    } else if (typeof state !== 'undefined' && state.activeScreen === 'artist') {
      lightIcons = false;
    }
    if (document.body) {
      document.body.setAttribute('data-ios-bar-tone', lightIcons ? 'light' : 'dark');
      document.body.setAttribute('data-ios-bar-hidden', shouldBeImmersive ? 'true' : 'false');
      const scr = (typeof state !== 'undefined' && state.activeScreen) || 'home';
      if (scr === 'album' || scr === 'artist' || shouldBeImmersive) {
        document.body.removeAttribute('data-ios-bar-scrolled');
      } else {
        const activeSec = document.querySelector('.screen-view.active');
        if (activeSec && activeSec.scrollTop > 10) {
          document.body.setAttribute('data-ios-bar-scrolled', 'true');
        } else {
          document.body.removeAttribute('data-ios-bar-scrolled');
        }
      }
    }
    try {
      window.SpotiEchoNative.setImmersive(shouldBeImmersive, lightIcons);
    } catch (_) { }
  }
}

