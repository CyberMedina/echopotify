/**
 * SpotiEcho — Apple Music Animated Artwork Resolver (Cloudflare Worker v3)
 * Resolves direct H.264 .mp4 URLs (3:4 tall for mobile & 1:1 square for Echo Show)
 * from a validated https://music.apple.com/... album URL (or artist+album fallback),
 * with 7-day Cloudflare Edge caching & strict Origin CORS allowlist.
 *
 * Primary Endpoint: GET /?url=https://music.apple.com/us/album/...
 */

const ALLOWED_ORIGINS = [
  'https://cybermedina.github.io',
  'http://localhost',
  'http://127.0.0.1'
];

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9'
};

function getAllowedOrigin(request) {
  const origin = request.headers.get('Origin') || '';
  if (!origin) return '*';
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

function isSafeAppleMusicUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname === 'music.apple.com' && u.pathname.includes('/album/');
  } catch (_) {
    return false;
  }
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

async function resolveFromAppleUrl(pageUrl) {
  const pageRes = await fetch(pageUrl, { headers: BROWSER_HEADERS });
  if (!pageRes.ok) {
    return { found: false, hasMotion: false, status: pageRes.status };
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
    } catch (_) {}
  }

  return {
    found: true,
    hasMotion: Boolean(tall || square),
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

    const reqUrl = new URL(request.url);
    const targetUrl = (reqUrl.searchParams.get('url') || '').trim();

    if (!targetUrl) {
      return new Response(
        JSON.stringify({ ok: true, version: 3, usage: '/?url=https://music.apple.com/us/album/...' }),
        { status: 200, headers: corsHeaders }
      );
    }

    if (!isSafeAppleMusicUrl(targetUrl)) {
      return new Response(
        JSON.stringify({ error: 'Only https://music.apple.com/.../album/... URLs are allowed' }),
        { status: 400, headers: corsHeaders }
      );
    }

    // Normalized Edge cache key (strip query params like ?uo=4)
    const cleanTarget = targetUrl.split('?')[0];
    const cacheKeyUrl = new URL(reqUrl.origin);
    cacheKeyUrl.searchParams.set('v', '3');
    cacheKeyUrl.searchParams.set('u', cleanTarget);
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
      const data = await resolveFromAppleUrl(cleanTarget);
      const response = new Response(JSON.stringify(data), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Cache-Control': data.hasMotion ? 'public, max-age=604800' : 'public, max-age=3600'
        }
      });
      if (data.found) {
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
      }
      return response;
    } catch (err) {
      return new Response(
        JSON.stringify({ found: false, hasMotion: false, error: String(err && err.message || err) }),
        { status: 200, headers: corsHeaders }
      );
    }
  }
};
