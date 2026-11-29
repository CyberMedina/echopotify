/**
 * SpotiEcho — Apple Music Motion Artwork, Editorial Metadata & Artist Logo Resolver
 * Cloudflare Worker v4
 *
 * Endpoints:
 *   1. GET /?url=https://music.apple.com/us/album/...
 *      Returns direct H.264 .mp4 URLs (3:4 tall & 1:1 square), audioBadges (Dolby Atmos / Lossless)
 *      and Apple Music editorialNote (7-day Edge cache).
 *   2. GET /?artistLogo=<Artist Name>
 *      Returns transparent PNG artist logo & fanart from TheAudioDB (30-day Edge cache).
 */

const ALLOWED_ORIGINS = [
  'https://cybermedina.github.io',
  'http://localhost',
  'http://127.0.0.1'
];

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  'Accept-Language': 'es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7'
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
    return u.protocol === 'https:' && u.hostname === 'music.apple.com' && (u.pathname.includes('/album/') || u.pathname.includes('/artist/'));
  } catch (_) {
    return false;
  }
}

function cleanEditorialText(raw) {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/\\u003[cC]/g, '<')
    .replace(/\\u003[eE]/g, '>')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length >= 20 ? cleaned : null;
}

function extractEditorialMetadata(html) {
  let audioBadges = null;
  let editorialNote = null;
  let colors = null;

  const badgeMatch = html.match(/"audioBadges"\s*:\s*(\{[^}]+\})/);
  if (badgeMatch) {
    try {
      const parsed = JSON.parse(badgeMatch[1]);
      audioBadges = {
        dolbyAtmos: Boolean(parsed.dolbyAtmos),
        lossless: Boolean(parsed.lossless),
        hiResLossless: Boolean(parsed.hiResLossless),
        digitalMaster: Boolean(parsed.digitalMaster)
      };
    } catch (_) {}
  }

  const noteMatch = html.match(/"paragraphText"\s*:\s*"((?:[^"\\]|\\.)+)"/);
  if (noteMatch) {
    try {
      const decoded = JSON.parse(`"${noteMatch[1]}"`);
      editorialNote = cleanEditorialText(decoded);
    } catch (_) {
      editorialNote = cleanEditorialText(noteMatch[1]);
    }
  }

  // Extract Apple Music's official hand-calibrated artwork color dictionary
  const colorBlockMatch = html.match(/"bgColor"\s*:\s*"([0-9a-fA-F]{6})"[^}]{0,260}/);
  if (colorBlockMatch) {
    const block = colorBlockMatch[0];
    const pickHex = (key) => {
      const m = block.match(new RegExp(`"${key}"\\s*:\\s*"([0-9a-fA-F]{6})"`));
      return m ? `#${m[1].toLowerCase()}` : null;
    };
    const bgColor = pickHex('bgColor');
    if (bgColor) {
      colors = {
        bgColor,
        textColor1: pickHex('textColor1'),
        textColor2: pickHex('textColor2'),
        textColor3: pickHex('textColor3'),
        textColor4: pickHex('textColor4')
      };
    }
  }

  return { audioBadges, editorialNote, colors };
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
  const chosen = variants.find((v) => v.w <= 1280 && v.h <= 1440) || variants[variants.length - 1];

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
  const { audioBadges, editorialNote, colors } = extractEditorialMetadata(html);
  const m3u8Matches = [...new Set(html.match(/https:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/g) || [])];

  let square = null;
  let tall = null;
  let wide = null;

  for (const masterUrl of m3u8Matches.slice(0, 10)) {
    try {
      const info = await extractDirectH264Mp4(masterUrl);
      if (!info) continue;
      if (info.height > info.width && !tall) tall = info;
      else if (info.width === info.height && !square) square = info;
      else if (info.width > info.height && !wide) wide = info;
      if (tall && square && wide) break;
    } catch (_) {}
  }

  return {
    found: true,
    hasMotion: Boolean(tall || square || wide),
    tallUrl: tall ? tall.mp4Url : null,
    tallRes: tall ? `${tall.width}x${tall.height}` : null,
    squareUrl: square ? square.mp4Url : null,
    squareRes: square ? `${square.width}x${square.height}` : null,
    wideUrl: wide ? wide.mp4Url : null,
    wideRes: wide ? `${wide.width}x${wide.height}` : null,
    audioBadges,
    editorialNote,
    colors
  };
}

async function resolveArtistLogo(artistName) {
  const q = String(artistName || '').trim();
  if (!q) return { found: false, logoUrl: null };
  const res = await fetch(`https://www.theaudiodb.com/api/v1/json/123/search.php?s=${encodeURIComponent(q)}`);
  if (!res.ok) return { found: false, logoUrl: null };
  const json = await res.json();
  const hit = Array.isArray(json.artists) && json.artists[0] ? json.artists[0] : null;
  if (!hit) return { found: false, logoUrl: null };
  return {
    found: Boolean(hit.strArtistLogo),
    artist: hit.strArtist || q,
    logoUrl: hit.strArtistLogo || null,
    fanartUrl: hit.strArtistFanart || null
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
    const artistLogoParam = (reqUrl.searchParams.get('artistLogo') || '').trim();
    const targetUrl = (reqUrl.searchParams.get('url') || '').trim();
    const cache = caches.default;

    // Route 1: Transparent Artist Logo (TheAudioDB, 30-day Edge cache)
    if (artistLogoParam) {
      const normArtist = artistLogoParam.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, '').trim();
      const cacheKeyUrl = new URL(reqUrl.origin);
      cacheKeyUrl.searchParams.set('v', '4');
      cacheKeyUrl.searchParams.set('artistLogo', normArtist);
      const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

      const cached = await cache.match(cacheKey);
      if (cached) {
        const headers = new Headers(cached.headers);
        headers.set('Access-Control-Allow-Origin', allowedOrigin);
        headers.set('Vary', 'Origin');
        return new Response(cached.body, { status: cached.status, headers });
      }

      try {
        const data = await resolveArtistLogo(artistLogoParam);
        const maxAge = data.logoUrl ? 2592000 : 86400; // 30 days hit, 1 day miss
        const response = new Response(JSON.stringify(data), {
          status: 200,
          headers: { ...corsHeaders, 'Cache-Control': `public, max-age=${maxAge}` }
        });
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      } catch (err) {
        return new Response(JSON.stringify({ found: false, logoUrl: null }), { status: 200, headers: corsHeaders });
      }
    }

    if (!targetUrl) {
      return new Response(
        JSON.stringify({ ok: true, version: 4, endpoints: ['/?url=https://music.apple.com/...', '/?artistLogo=Olivia+Rodrigo'] }),
        { status: 200, headers: corsHeaders }
      );
    }

    if (!isSafeAppleMusicUrl(targetUrl)) {
      return new Response(
        JSON.stringify({ error: 'Only https://music.apple.com/.../album/... or /artist/... URLs are allowed' }),
        { status: 400, headers: corsHeaders }
      );
    }

    // Route 2: Apple Music Album/Artist Motion Artwork + Metadata (7-day Edge cache)
    const cleanTarget = targetUrl.split('?')[0];
    const cacheKeyUrl = new URL(reqUrl.origin);
    cacheKeyUrl.searchParams.set('v', '7');
    cacheKeyUrl.searchParams.set('u', cleanTarget);
    const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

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
          'Cache-Control': (data.hasMotion || data.editorialNote) ? 'public, max-age=604800' : 'public, max-age=3600'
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
