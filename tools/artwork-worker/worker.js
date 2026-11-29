/**
 * SpotiEcho — Apple Music Animated Artwork Resolver (Cloudflare Worker)
 * Resolves direct H.264 .mp4 URLs (3:4 tall for mobile & 1:1 square for Echo Show)
 * from Apple's public CDN with 7-day Cloudflare Edge caching & open CORS.
 *
 * Endpoint: GET /?artist=<artist>&album=<album>
 */

const ALLOWED_ORIGINS = [
  'https://cybermedina.github.io',
  'http://localhost',
  'http://127.0.0.1'
];

function getAllowedOrigin(request) {
  const origin = request.headers.get('Origin') || '';
  if (!origin) return '*'; // Direct browser navigation / health check
  const ok = ALLOWED_ORIGINS.some((prefix) => origin === prefix || origin.startsWith(`${prefix}:`));
  return ok ? origin : null;
}

function buildCorsHeaders(allowedOrigin) {
  return {
    'Access-Control-Allow-Origin': allowedOrigin || 'https://cybermedina.github.io',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
    'Content-Type': 'application/json; charset=utf-8'
  };
}

function normalizeText(str) {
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

async function extractDirectH264Mp4(masterM3u8Url) {
  const mRes = await fetch(masterM3u8Url);
  if (!mRes.ok) return null;
  const text = await mRes.text();
  const lines = text.split(/\r?\n/);

  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:') && line.includes('avc1')) {
      const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/);
      const nextUrl = (lines[i + 1] || '').trim();
      if (resMatch && nextUrl.startsWith('http')) {
        variants.push({
          w: parseInt(resMatch[1], 10),
          h: parseInt(resMatch[2], 10),
          url: nextUrl
        });
      }
    }
  }
  if (variants.length === 0) return null;

  // Sweet-spot HD quality (<= 1080px wide, H.264 universal playback)
  variants.sort((a, b) => b.w - a.w);
  const chosen = variants.find((v) => v.w <= 1080) || variants[variants.length - 1];

  const subRes = await fetch(chosen.url);
  if (!subRes.ok) return null;
  const subText = await subRes.text();
  const mapMatch = subText.match(/#EXT-X-MAP:URI="([^"]+\.mp4)"/);
  if (!mapMatch) return null;

  return {
    mp4Url: new URL(mapMatch[1], chosen.url).toString(),
    width: chosen.w,
    height: chosen.h
  };
}

async function searchItunesAlbums(term) {
  const q = String(term || '').trim();
  if (!q) return [];
  const searchUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=album&limit=8`;
  const sRes = await fetch(searchUrl);
  if (!sRes.ok) return [];
  const sJson = await sRes.json();
  return Array.isArray(sJson.results) ? sJson.results : [];
}

async function fetchPageM3u8Links(pageUrl) {
  if (!pageUrl) return [];
  const pageRes = await fetch(pageUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  });
  if (!pageRes.ok) return [];
  const html = await pageRes.text();
  return [...new Set(html.match(/https:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/g) || [])];
}

async function resolveArtwork(artist, album) {
  const cleanAlbum = normalizeText(album);
  const cleanArtist = normalizeText(artist);

  // Smart fallback search: iTunes drops results when queries have too many words
  let results = await searchItunesAlbums(`${artist} ${album}`);
  if (results.length === 0 && cleanAlbum) {
    const shortAlbum = cleanAlbum.split(' ').slice(0, 4).join(' ');
    results = await searchItunesAlbums(`${artist} ${shortAlbum}`);
  }
  if (results.length === 0 && album) {
    results = await searchItunesAlbums(album);
  }
  if (results.length === 0) return { found: false, hasMotion: false };

  let best = results[0];
  let bestScore = -1;
  for (const r of results) {
    let score = 0;
    const rAlb = normalizeText(r.collectionName);
    const rArt = normalizeText(r.artistName);
    if (cleanAlbum && rAlb === cleanAlbum) score += 8;
    else if (cleanAlbum && (rAlb.includes(cleanAlbum) || cleanAlbum.includes(rAlb))) score += 4;
    if (cleanArtist && rArt === cleanArtist) score += 6;
    else if (cleanArtist && (rArt.includes(cleanArtist) || cleanArtist.includes(rArt))) score += 3;
    if (r.collectionExplicitness === 'explicit') score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }

  const pageUrl = best.collectionViewUrl;
  const staticHd = best.artworkUrl100
    ? best.artworkUrl100.replace('100x100bb.jpg', '1200x1200bb.jpg')
    : null;

  if (!pageUrl) {
    return { found: true, hasMotion: false, staticHd, artist: best.artistName, album: best.collectionName };
  }

  let m3u8Matches = await fetchPageM3u8Links(pageUrl);

  // If the matched edition (often 'cleaned' or bonus) has no motion artwork,
  // look up sibling editions by artistId (Apple typically attaches motion artwork to the main 'explicit' edition)
  if (m3u8Matches.length === 0 && best.artistId) {
    try {
      const lookRes = await fetch(`https://itunes.apple.com/lookup?id=${best.artistId}&entity=album&limit=50`);
      if (lookRes.ok) {
        const lookJson = await lookRes.json();
        const bestNorm = normalizeText(best.collectionName);
        const siblings = (lookJson.results || [])
          .filter((x) => x.wrapperType === 'collection' && x.collectionId !== best.collectionId && x.collectionViewUrl)
          .filter((x) => {
            const n = normalizeText(x.collectionName);
            return n === bestNorm || (bestNorm && (n.includes(bestNorm) || bestNorm.includes(n)));
          })
          .sort((a, b) => (b.collectionExplicitness === 'explicit' ? 1 : 0) - (a.collectionExplicitness === 'explicit' ? 1 : 0));

        for (const sib of siblings.slice(0, 2)) {
          const sibLinks = await fetchPageM3u8Links(sib.collectionViewUrl);
          if (sibLinks.length > 0) {
            m3u8Matches = sibLinks;
            break;
          }
        }
      }
    } catch (_) {}
  }

  let square = null;
  let tall = null;

  for (const masterUrl of m3u8Matches.slice(0, 4)) {
    try {
      const info = await extractDirectH264Mp4(masterUrl);
      if (!info) continue;
      if (info.height > info.width && !tall) tall = info;
      else if (info.width === info.height && !square) square = info;
      if (tall && square) break;
    } catch (_) {
      // Ignore individual variant errors
    }
  }

  return {
    found: true,
    hasMotion: Boolean(tall || square),
    artist: best.artistName,
    album: best.collectionName,
    staticHd,
    tallUrl: tall ? tall.mp4Url : null,
    tallRes: tall ? `${tall.width}x${tall.height}` : null,
    squareUrl: square ? square.mp4Url : null,
    squareRes: square ? `${square.width}x${square.height}` : null
  };
}

export default {
  async fetch(request, env, ctx) {
    const allowedOrigin = getAllowedOrigin(request);
    if (!allowedOrigin) {
      return new Response(JSON.stringify({ error: 'Forbidden origin' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      });
    }

    const corsHeaders = buildCorsHeaders(allowedOrigin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const artist = (url.searchParams.get('artist') || '').trim();
    const album = (url.searchParams.get('album') || '').trim();

    if (!artist && !album) {
      return new Response(
        JSON.stringify({ ok: true, usage: '/?artist=SZA&album=SOS' }),
        { status: 200, headers: corsHeaders }
      );
    }

    // Normalized cache key in Cloudflare Edge Cache
    const cacheKeyUrl = new URL(url.origin);
    cacheKeyUrl.searchParams.set('a', normalizeText(artist));
    cacheKeyUrl.searchParams.set('b', normalizeText(album));
    const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });
    const cache = caches.default;

    const cached = await cache.match(cacheKey);
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set('Access-Control-Allow-Origin', allowedOrigin);
      headers.set('Vary', 'Origin');
      return new Response(cached.body, { status: cached.status, headers });
    }

    try {
      const data = await resolveArtwork(artist, album);
      const maxAge = data.hasMotion ? 604800 : 21600; // 7 days if motion found, 6 hours otherwise
      const response = new Response(JSON.stringify(data), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Cache-Control': `public, max-age=${maxAge}`
        }
      });
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    } catch (err) {
      return new Response(
        JSON.stringify({ found: false, hasMotion: false, error: String(err && err.message || err) }),
        { status: 200, headers: corsHeaders }
      );
    }
  }
};
