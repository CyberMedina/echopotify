/**
 * SpotiEcho — Apple Music Animated Artwork Resolver (Cloudflare Worker)
 * Resolves direct H.264 .mp4 URLs (3:4 tall for mobile & 1:1 square for Echo Show)
 * from Apple's public CDN with 7-day Cloudflare Edge caching & open CORS.
 *
 * Endpoint: GET /?artist=<artist>&album=<album>
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8'
};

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

async function resolveArtwork(artist, album) {
  const cleanAlbum = normalizeText(album);
  const cleanArtist = normalizeText(artist);
  const query = `${artist} ${album}`.trim();

  const searchUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=album&limit=8`;
  const sRes = await fetch(searchUrl);
  if (!sRes.ok) return { found: false, hasMotion: false };

  const sJson = await sRes.json();
  const results = Array.isArray(sJson.results) ? sJson.results : [];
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

  const pageRes = await fetch(pageUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  });

  if (!pageRes.ok) {
    return { found: true, hasMotion: false, staticHd, artist: best.artistName, album: best.collectionName };
  }

  const html = await pageRes.text();
  const m3u8Matches = [...new Set(html.match(/https:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/g) || [])];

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
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const artist = (url.searchParams.get('artist') || '').trim();
    const album = (url.searchParams.get('album') || '').trim();

    if (!artist && !album) {
      return new Response(
        JSON.stringify({ ok: true, usage: '/?artist=SZA&album=SOS' }),
        { status: 200, headers: CORS_HEADERS }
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
      return cached;
    }

    try {
      const data = await resolveArtwork(artist, album);
      const maxAge = data.hasMotion ? 604800 : 21600; // 7 days if motion found, 6 hours otherwise
      const response = new Response(JSON.stringify(data), {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Cache-Control': `public, max-age=${maxAge}`
        }
      });
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    } catch (err) {
      return new Response(
        JSON.stringify({ found: false, hasMotion: false, error: String(err && err.message || err) }),
        { status: 200, headers: CORS_HEADERS }
      );
    }
  }
};
