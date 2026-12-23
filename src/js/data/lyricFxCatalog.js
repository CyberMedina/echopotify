/* ==========================================================================
   DATA: Declarative Lyric FX Rules Catalog (OTA-Bundled & Offline-Ready)
   Separated from engine logic (lyricFx.js) so adding new tracks, artists,
   packs, or keywords is pure declarative data — automatically bundled by
   Android OtaBundleManager via index.html <script src="src/js/...">!
   ========================================================================== */
'use strict';

window.LYRIC_FX_RULES = {
  schemaVersion: 2,
  updatedAt: '2026-12-23',
  packs: {
    default: {
      motion: 'float',
      count: 3,
      items: [
        { shape: 'star4', color: '#FFFFFF', glow: 'rgba(255, 255, 255, 0.92)', size: 13 },
        { shape: 'star4', color: '#FFFFFF', glow: 'rgba(255, 255, 255, 0.88)', size: 9.5 },
        { shape: 'star4', color: '#FFFFFF', glow: 'rgba(255, 255, 255, 0.85)', size: 8.5 }
      ]
    },
    pr_fireworks: {
      motion: 'pr_plume',
      count: 9,
      items: [
        { shape: 'plume_smoke', color: '#0084FF', glow: 'rgba(0, 132, 255, 0.95)', size: 36 },
        { shape: 'plume_smoke', color: '#FF243D', glow: 'rgba(255, 36, 61, 0.92)', size: 44 },
        { shape: 'plume_streak', color: '#FF243D', glow: 'rgba(255, 36, 61, 0.98)', size: 26 },
        { shape: 'plume_streak', color: '#FFFFFF', glow: 'rgba(255, 255, 255, 0.98)', size: 24 },
        { shape: 'plume_streak', color: '#FF243D', glow: 'rgba(255, 36, 61, 0.98)', size: 27 },
        { shape: 'plume_streak', color: '#0088FF', glow: 'rgba(0, 136, 255, 0.98)', size: 22 },
        { shape: 'plume_streak', color: '#0095FF', glow: 'rgba(0, 149, 255, 0.98)', size: 21 },
        { shape: 'plume_streak', color: '#FFFFFF', glow: 'rgba(255, 220, 140, 0.95)', size: 23 },
        { shape: 'star5', color: '#FFFFFF', glow: 'rgba(0, 132, 255, 1)', size: 16.5 }
      ]
    },
    kiss: {
      motion: 'float',
      count: 3,
      items: [
        { shape: 'kiss', color: '#FF4D7D', glow: 'rgba(255, 77, 125, 0.95)', size: 17 },
        { shape: 'star4', color: '#FF9EB8', glow: 'rgba(255, 133, 166, 0.92)', size: 10.5 },
        { shape: 'star4', color: '#FFFFFF', glow: 'rgba(255, 200, 218, 0.92)', size: 9 }
      ]
    },
    love: {
      motion: 'float',
      count: 3,
      items: [
        { shape: 'heart', color: '#FF3B5C', glow: 'rgba(255, 59, 92, 0.95)', size: 15.5 },
        { shape: 'heart', color: '#FF8FA3', glow: 'rgba(255, 117, 151, 0.9)', size: 10.5 },
        { shape: 'star4', color: '#FFFFFF', glow: 'rgba(255, 190, 205, 0.92)', size: 9 }
      ]
    },
    moon_stars: {
      motion: 'float',
      count: 3,
      items: [
        { shape: 'moon', color: '#FFE68A', glow: 'rgba(255, 224, 115, 0.94)', size: 15 },
        { shape: 'star4', color: '#FFFFFF', glow: 'rgba(255, 244, 196, 0.95)', size: 10.5 },
        { shape: 'star4', color: '#B8E1FF', glow: 'rgba(184, 225, 255, 0.92)', size: 9 }
      ]
    },
    fire: {
      motion: 'float',
      count: 4,
      items: [
        { shape: 'flame', color: '#FF7A18', glow: 'rgba(255, 122, 24, 0.96)', size: 15.5 },
        { shape: 'star4', color: '#FFD000', glow: 'rgba(255, 208, 0, 0.94)', size: 11 },
        { shape: 'spark_ray', color: '#FF4D00', glow: 'rgba(255, 77, 0, 0.92)', size: 10 },
        { shape: 'star4', color: '#FFF2B2', glow: 'rgba(255, 230, 128, 0.92)', size: 8.5 }
      ]
    },
    rain: {
      motion: 'drift_down',
      count: 3,
      items: [
        { shape: 'drop', color: '#7DD3FC', glow: 'rgba(56, 189, 248, 0.94)', size: 14.5 },
        { shape: 'drop', color: '#BAE6FD', glow: 'rgba(125, 211, 252, 0.9)', size: 10 },
        { shape: 'star4', color: '#E0F2FE', glow: 'rgba(186, 230, 253, 0.92)', size: 8.5 }
      ]
    },
    party: {
      motion: 'firework',
      count: 5,
      items: [
        { shape: 'star4', color: '#1ED760', glow: 'rgba(30, 215, 96, 0.95)', size: 14 },
        { shape: 'star4', color: '#FF4D79', glow: 'rgba(255, 77, 121, 0.95)', size: 12.5 },
        { shape: 'star4', color: '#FFD700', glow: 'rgba(255, 215, 0, 0.95)', size: 11.5 },
        { shape: 'spark_ray', color: '#38BDF8', glow: 'rgba(56, 189, 248, 0.94)', size: 10.5 },
        { shape: 'star4', color: '#FFFFFF', glow: 'rgba(255, 255, 255, 0.95)', size: 9.5 }
      ]
    }
  },
  tracks: [
    {
      matchTitle: 'el apagon',
      matchArtist: 'bad bunny',
      pack: 'pr_fireworks',
      triggerWords: ['puerto rico', 'boricua', 'apagon', 'isla', 'aqui', 'san juan', 'bandera']
    },
    {
      matchTitle: 'dtmf',
      matchArtist: 'bad bunny',
      pack: 'pr_fireworks',
      triggerWords: ['foto', 'fotos', 'abrazos', 'besos', 'puerto rico', 'abuelo']
    },
    {
      matchTitle: 'nuevayol',
      matchArtist: 'bad bunny',
      pack: 'pr_fireworks',
      triggerWords: ['nuevayol', 'puerto rico', 'boricua', 'bandera', 'bronx']
    },
    {
      matchTitle: 'la mudanza',
      matchArtist: 'bad bunny',
      pack: 'pr_fireworks',
      triggerWords: ['puerto rico', 'bandera', 'aqui', 'boricua', 'naci']
    }
  ],
  artists: [
    {
      match: 'bad bunny',
      pack: 'pr_fireworks',
      triggerWords: ['puerto rico', 'pr', 'boricua', 'san juan', 'isla', 'bandera', 'perreo', 'verano', 'sol']
    }
  ],
  keywords: [
    {
      id: 'puerto_rico',
      pack: 'pr_fireworks',
      minSongHits: 1,
      words: ['puerto rico', 'boricua', 'san juan', 'isla del encanto', 'bayamon', 'carolina']
    },
    {
      id: 'kiss',
      pack: 'kiss',
      minSongHits: 2,
      words: ['beso', 'besos', 'besar', 'besarte', 'besame', 'besito', 'besitos', 'labios', 'boquita', 'kiss', 'kisses', 'kissing']
    },
    {
      id: 'love',
      pack: 'love',
      minSongHits: 3,
      words: ['amor', 'corazon', 'te amo', 'te quiero', 'enamorado', 'enamorada', 'mi vida', 'love', 'heart', 'darling']
    },
    {
      id: 'moon_stars',
      pack: 'moon_stars',
      minSongHits: 2,
      words: ['estrella', 'estrellas', 'luna', 'cielo', 'galaxia', 'universo', 'brillar', 'brilla', 'star', 'stars', 'moon', 'sky']
    },
    {
      id: 'fire',
      pack: 'fire',
      minSongHits: 2,
      words: ['fuego', 'llamas', 'quemar', 'quema', 'ardiendo', 'fogon', 'fire', 'flame', 'burn', 'burning']
    },
    {
      id: 'party',
      pack: 'party',
      minSongHits: 3,
      words: ['fiesta', 'baile', 'bailar', 'bailando', 'rumba', 'perreo', 'discoteca', 'celebrar', 'party', 'dance', 'dancing']
    },
    {
      id: 'rain',
      pack: 'rain',
      minSongHits: 2,
      words: ['lluvia', 'llorar', 'llorando', 'lagrima', 'lagrimas', 'triste', 'rain', 'tears', 'cry', 'crying']
    }
  ]
};
