/**
 * SpotiEcho — Apple Music Motion Artwork, Editorial Metadata, Artist Logo & Lyrics Translation Worker
 * Cloudflare Worker v5
 *
 * Endpoints:
 *   1. GET /?url=https://music.apple.com/us/album/...
 *      Returns direct H.264 .mp4 URLs (3:4 tall & 1:1 square), audioBadges (Dolby Atmos / Lossless)
 *      and Apple Music editorialNote (7-day Edge cache).
 *   2. GET /?artistLogo=<Artist Name>
 *      Returns transparent PNG artist logo & fanart from TheAudioDB (30-day Edge cache).
 *   3. POST /translate
 *      Translates synced lyrics to target language (default: es) using Gemini Flash-Lite
 *      with strict origin guard, per-IP rate limiting, daily cap, line deduplication & 30-day cache.
 *
 * Required Cloudflare Secret for /translate:
 *   - GEMINI_API_KEY: Google AI Studio API key
 * Optional Cloudflare Environment Variables:
 *   - GEMINI_MODEL: defaults to "gemini-3.1-flash-lite" (best cost/quality; can also set "gemini-3.5-flash-lite")
 *   - DAILY_TRANSLATE_LIMIT: defaults to "150" fresh Gemini calls/day per edge isolate
 *   - TRANSLATE_APP_TOKEN: optional shared secret header X-SpotiEcho-Token
 * Optional KV Binding:
 *   - LYRICS_CACHE: persistent global KV namespace for 90-day cached translations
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
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-SpotiEcho-Token',
    'Vary': 'Origin',
    'Content-Type': 'application/json; charset=utf-8'
  };
}

// ---------------------------------------------------------------------------
// LYRICS TRANSLATION ENGINE (Gemini Flash-Lite + Multi-Layer Abuse Protection)
// ---------------------------------------------------------------------------
const DEFAULT_GEMINI_MODEL = 'gemini-3.1-flash-lite';
const TRANSLATE_MAX_LINES = 160;
const TRANSLATE_MAX_LINE_CHARS = 220;
const TRANSLATE_MAX_TOTAL_CHARS = 9000;
const TRANSLATE_CACHE_TTL_SEC = 2592000; // 30 days Edge cache
const TRANSLATE_KV_TTL_SEC = 7776000;    // 90 days KV cache (if bound)
const IP_WINDOW_MS = 60 * 1000;          // 1 minute window
const IP_MAX_FRESH_PER_MIN = 12;         // Max 12 uncached Gemini calls/min per IP

const ipRateMap = new Map();
let dailyCounterDay = '';
let dailyFreshCount = 0;

function checkAndIncrementRateLimits(clientIp, env) {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  if (dailyCounterDay !== today) {
    dailyCounterDay = today;
    dailyFreshCount = 0;
  }

  const dailyLimit = Math.max(10, Math.min(2000, parseInt(env.DAILY_TRANSLATE_LIMIT || '150', 10) || 150));
  if (dailyFreshCount >= dailyLimit) {
    return { allowed: false, status: 429, reason: 'Daily translation safety limit reached' };
  }

  const ipKey = String(clientIp || 'unknown');
  let entry = ipRateMap.get(ipKey);
  if (!entry || now - entry.windowStart >= IP_WINDOW_MS) {
    entry = { windowStart: now, count: 0 };
  }
  if (entry.count >= IP_MAX_FRESH_PER_MIN) {
    return { allowed: false, status: 429, reason: 'Too many translation requests, please wait a moment' };
  }

  entry.count += 1;
  ipRateMap.set(ipKey, entry);
  if (ipRateMap.size > 500) {
    for (const [k, v] of ipRateMap.entries()) {
      if (now - v.windowStart >= IP_WINDOW_MS) ipRateMap.delete(k);
    }
  }
  dailyFreshCount += 1;
  return { allowed: true };
}

async function sha256Hex(input) {
  const data = new TextEncoder().encode(String(input || ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function deduplicateLyricLines(lines) {
  const uniqueLines = [];
  const normToIdx = new Map();
  const lineMapping = new Array(lines.length);

  for (let i = 0; i < lines.length; i++) {
    const text = String(lines[i] || '').trim();
    if (!text) {
      lineMapping[i] = -1;
      continue;
    }
    const norm = text.toLowerCase().replace(/\s+/g, ' ');
    if (normToIdx.has(norm)) {
      lineMapping[i] = normToIdx.get(norm);
    } else {
      const idx = uniqueLines.length;
      normToIdx.set(norm, idx);
      uniqueLines.push(text);
      lineMapping[i] = idx;
    }
  }
  return { uniqueLines, lineMapping };
}

async function translateLinesWithGemini({ uniqueLines, title, artist, targetLang, env }) {
  const apiKey = (env && env.GEMINI_API_KEY) ? String(env.GEMINI_API_KEY).trim() : '';
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY_NOT_CONFIGURED');
  }

  const model = (env && env.GEMINI_MODEL) ? String(env.GEMINI_MODEL).trim() : DEFAULT_GEMINI_MODEL;
  const langLabel = targetLang === 'es' ? 'natural Latin American Spanish' : targetLang;

  const systemInstruction = [
    `You are a professional music lyric translator for an Apple Music-style player.`,
    `Translate each lyric line into ${langLabel}, preserving poetic meaning, emotion, slang and natural phrasing rather than stiff word-for-word translation.`,
    `Rules:`,
    `1. Return ONLY valid JSON matching the schema: {"sourceLang":"xx","sameLanguage":false,"translations":[...]}.`,
    `2. "translations" MUST have the EXACT same length (${uniqueLines.length}) and order as the input array.`,
    `3. If a line is pure vocalization/ad-lib (e.g. "Ooh", "Yeah", "La la la") or already in ${langLabel}, return an empty string "" for that index so it is not awkwardly duplicated.`,
    `4. Keep each translated line concise so it fits cleanly under the original lyric line.`,
    `5. If the song is already predominantly in ${langLabel}, set "sameLanguage": true and return an empty array [].`
  ].join('\n');

  const userPayload = JSON.stringify({
    song: String(title || '').slice(0, 120),
    artist: String(artist || '').slice(0, 120),
    targetLang,
    lines: uniqueLines
  });

  const body = {
    system_instruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: 'user', parts: [{ text: userPayload }] }],
    generationConfig: {
      temperature: 0.25,
      maxOutputTokens: 2048,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          sourceLang: { type: 'STRING' },
          sameLanguage: { type: 'BOOLEAN' },
          translations: {
            type: 'ARRAY',
            items: { type: 'STRING' }
          }
        },
        required: ['sourceLang', 'sameLanguage', 'translations']
      }
    }
  };

  // Minimize thinking tokens to keep latency & output token cost ultra-low
  if (model.includes('3.')) {
    body.generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
  } else if (model.includes('2.5')) {
    body.generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`GEMINI_HTTP_${res.status}:${errText.slice(0, 180)}`);
  }

  const json = await res.json();
  const rawText = json &&
    json.candidates &&
    json.candidates[0] &&
    json.candidates[0].content &&
    json.candidates[0].content.parts &&
    json.candidates[0].content.parts[0] &&
    json.candidates[0].content.parts[0].text;

  if (!rawText) {
    throw new Error('GEMINI_EMPTY_RESPONSE');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (_) {
    const match = rawText.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('GEMINI_INVALID_JSON');
    parsed = JSON.parse(match[0]);
  }

  const sourceLang = String(parsed.sourceLang || 'unknown').toLowerCase().slice(0, 12);
  const sameLanguage = Boolean(parsed.sameLanguage);
  if (sameLanguage) {
    return { sourceLang, sameLanguage: true, uniqueTranslations: [], model };
  }

  if (!Array.isArray(parsed.translations) || parsed.translations.length !== uniqueLines.length) {
    throw new Error(`GEMINI_LINE_COUNT_MISMATCH:${Array.isArray(parsed.translations) ? parsed.translations.length : 'null'}!=${uniqueLines.length}`);
  }

  const uniqueTranslations = parsed.translations.map((t) => String(t || '').trim().slice(0, TRANSLATE_MAX_LINE_CHARS));
  return { sourceLang, sameLanguage: false, uniqueTranslations, model };
}

async function handleTranslateRequest(request, env, ctx, corsHeaders, allowedOrigin) {
  // Strict Origin guard on POST /translate (block empty-Origin bots / raw curl)
  const rawOrigin = request.headers.get('Origin') || '';
  if (!rawOrigin || !ALLOWED_ORIGINS.some((prefix) => rawOrigin === prefix || rawOrigin.startsWith(`${prefix}:`))) {
    return new Response(JSON.stringify({ ok: false, error: 'Forbidden origin for /translate' }), {
      status: 403,
      headers: corsHeaders
    });
  }

  // Optional shared token check if configured in Cloudflare environment
  const requiredToken = (env && env.TRANSLATE_APP_TOKEN) ? String(env.TRANSLATE_APP_TOKEN).trim() : '';
  if (requiredToken) {
    const providedToken = (request.headers.get('X-SpotiEcho-Token') || '').trim();
    if (providedToken !== requiredToken) {
      return new Response(JSON.stringify({ ok: false, error: 'Unauthorized token' }), {
        status: 401,
        headers: corsHeaders
      });
    }
  }

  let payload;
  try {
    payload = await request.json();
  } catch (_) {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), {
      status: 400,
      headers: corsHeaders
    });
  }

  const rawLines = Array.isArray(payload && payload.lines) ? payload.lines : null;
  if (!rawLines || rawLines.length === 0) {
    return new Response(JSON.stringify({ ok: false, error: 'Missing lines array' }), {
      status: 400,
      headers: corsHeaders
    });
  }

  if (rawLines.length > TRANSLATE_MAX_LINES) {
    return new Response(JSON.stringify({ ok: false, error: `Too many lines (max ${TRANSLATE_MAX_LINES})` }), {
      status: 400,
      headers: corsHeaders
    });
  }

  const targetLang = String((payload && payload.targetLang) || 'es').toLowerCase().replace(/[^a-z-]/g, '').slice(0, 8) || 'es';
  const title = String((payload && payload.title) || '').trim().slice(0, 120);
  const artist = String((payload && payload.artist) || '').trim().slice(0, 120);
  const sanitizedLines = rawLines.map((l) => String(l || '').trim().slice(0, TRANSLATE_MAX_LINE_CHARS));

  const totalChars = sanitizedLines.reduce((acc, s) => acc + s.length, 0);
  if (totalChars === 0 || totalChars > TRANSLATE_MAX_TOTAL_CHARS) {
    return new Response(JSON.stringify({ ok: false, error: `Lyrics character length out of bounds (max ${TRANSLATE_MAX_TOTAL_CHARS})` }), {
      status: 400,
      headers: corsHeaders
    });
  }

  // Build deterministic cache key from normalized track + targetLang + exact lines hash
  const linesHash = await sha256Hex(`${targetLang}::${sanitizedLines.join('\n')}`);
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = '/__cache/translate';
  cacheUrl.search = `?v=1&lang=${encodeURIComponent(targetLang)}&h=${linesHash}`;
  const edgeCacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  const kvKey = `tr:v1:${targetLang}:${linesHash}`;

  // 1. Check Cloudflare Edge Cache (0ms, $0)
  const cache = caches.default;
  const edgeHit = await cache.match(edgeCacheKey);
  if (edgeHit) {
    const headers = new Headers(edgeHit.headers);
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
    headers.set('Vary', 'Origin');
    headers.set('X-Translate-Cache', 'EDGE-HIT');
    return new Response(edgeHit.body, { status: edgeHit.status, headers });
  }

  // 2. Check optional persistent KV cache if bound ($0 Gemini call)
  if (env && env.LYRICS_CACHE && typeof env.LYRICS_CACHE.get === 'function') {
    try {
      const kvRaw = await env.LYRICS_CACHE.get(kvKey);
      if (kvRaw) {
        const kvResponse = new Response(kvRaw, {
          status: 200,
          headers: {
            ...corsHeaders,
            'Cache-Control': `public, max-age=${TRANSLATE_CACHE_TTL_SEC}`,
            'X-Translate-Cache': 'KV-HIT'
          }
        });
        ctx.waitUntil(cache.put(edgeCacheKey, kvResponse.clone()));
        return kvResponse;
      }
    } catch (_) { }
  }

  // 3. Apply anti-abuse rate limits ONLY for uncached fresh Gemini calls
  const clientIp = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
  const rateCheck = checkAndIncrementRateLimits(clientIp, env || {});
  if (!rateCheck.allowed) {
    return new Response(JSON.stringify({ ok: false, error: rateCheck.reason }), {
      status: rateCheck.status,
      headers: { ...corsHeaders, 'Retry-After': '60' }
    });
  }

  // 4. Deduplicate repeated chorus/verse lines to save ~45% tokens!
  const { uniqueLines, lineMapping } = deduplicateLyricLines(sanitizedLines);
  if (uniqueLines.length === 0) {
    return new Response(JSON.stringify({ ok: true, sameLanguage: true, sourceLang: targetLang, translations: [] }), {
      status: 200,
      headers: corsHeaders
    });
  }

  try {
    const result = await translateLinesWithGemini({ uniqueLines, title, artist, targetLang, env });

    let fullTranslations = [];
    if (!result.sameLanguage) {
      fullTranslations = lineMapping.map((uIdx) => (uIdx >= 0 ? (result.uniqueTranslations[uIdx] || '') : ''));
    }

    const responseBody = JSON.stringify({
      ok: true,
      sourceLang: result.sourceLang,
      targetLang,
      sameLanguage: result.sameLanguage,
      model: result.model,
      dedupedLines: uniqueLines.length,
      totalLines: sanitizedLines.length,
      translations: fullTranslations
    });

    const response = new Response(responseBody, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Cache-Control': `public, max-age=${TRANSLATE_CACHE_TTL_SEC}`,
        'X-Translate-Cache': 'MISS'
      }
    });

    ctx.waitUntil(cache.put(edgeCacheKey, response.clone()));
    if (env && env.LYRICS_CACHE && typeof env.LYRICS_CACHE.put === 'function') {
      ctx.waitUntil(env.LYRICS_CACHE.put(kvKey, responseBody, { expirationTtl: TRANSLATE_KV_TTL_SEC }).catch(() => { }));
    }
    return response;
  } catch (err) {
    const msg = String((err && err.message) || err);
    const isUnconfigured = msg.includes('GEMINI_API_KEY_NOT_CONFIGURED');
    return new Response(
      JSON.stringify({ ok: false, error: isUnconfigured ? 'Translation service not configured' : 'Translation failed', detail: isUnconfigured ? undefined : msg.slice(0, 120) }),
      { status: isUnconfigured ? 503 : 502, headers: corsHeaders }
    );
  }
}

function isSafeAppleMusicUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname === 'music.apple.com' && (u.pathname.includes('/album/') || u.pathname.includes('/artist/'));
  } catch (_) {
    return false;
  }
}

function sanitizeAppleLang(raw) {
  const val = String(raw || '').trim();
  if (!val) return 'es-MX';
  return /^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(val) ? val : 'es-MX';
}

function cleanEditorialText(raw) {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/\\u003[cC]/g, '<')
    .replace(/\\u003[eE]/g, '>')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return cleaned.length >= 20 ? cleaned : null;
}

function extractEditorialMetadata(html) {
  let audioBadges = null;
  let editorialNote = null;
  let artistBio = null;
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

  const bioMatch = html.match(/"bio"\s*:\s*"((?:[^"\\]|\\.)+)"/);
  if (bioMatch) {
    try {
      const decoded = JSON.parse(`"${bioMatch[1]}"`);
      artistBio = cleanEditorialText(decoded);
    } catch (_) {
      artistBio = cleanEditorialText(bioMatch[1]);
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

  return { audioBadges, editorialNote, artistBio, colors };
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

async function resolveFromAppleUrl(pageUrl, lang = 'es-MX') {
  const target = new URL(pageUrl);
  if ((target.pathname.includes('/album/') || target.pathname.includes('/artist/')) && lang) {
    target.searchParams.set('l', lang);
  }
  const baseLang = lang.split('-')[0].toLowerCase();
  const headers = {
    ...BROWSER_HEADERS,
    'Accept-Language': `${lang},${baseLang};q=0.9,en-US;q=0.7,en;q=0.6`
  };
  const pageRes = await fetch(target.toString(), { headers });
  if (!pageRes.ok) {
    return { found: false, hasMotion: false, status: pageRes.status };
  }

  const html = await pageRes.text();
  const { audioBadges, editorialNote, artistBio, colors } = extractEditorialMetadata(html);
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
    artistBio,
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

    // Route 0: Protected Gemini Flash-Lite Lyrics Translation (POST /translate)
    if (request.method === 'POST' && reqUrl.pathname.replace(/\/+$/, '') === '/translate') {
      return handleTranslateRequest(request, env, ctx, corsHeaders, allowedOrigin);
    }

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
        JSON.stringify({ ok: true, version: 5, endpoints: ['/?url=https://music.apple.com/...', '/?artistLogo=Olivia+Rodrigo', 'POST /translate'] }),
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
    const lang = sanitizeAppleLang(reqUrl.searchParams.get('lang'));
    const cacheKeyUrl = new URL(reqUrl.origin);
    cacheKeyUrl.searchParams.set('v', '10');
    cacheKeyUrl.searchParams.set('l', lang.toLowerCase());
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
      const data = await resolveFromAppleUrl(cleanTarget, lang);
      const response = new Response(JSON.stringify(data), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Cache-Control': (data.hasMotion || data.editorialNote || data.artistBio) ? 'public, max-age=604800' : 'public, max-age=3600'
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
