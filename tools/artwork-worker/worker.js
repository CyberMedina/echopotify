/**
 * SpotiEcho — Apple Music Motion Artwork, Editorial Metadata, Artist Logo & Lyrics Translation Worker
 * Cloudflare Worker v6
 *
 * Endpoints:
 *   1. GET /?resolve=album&artist=...&album=...[&upc=...][&lang=es-MX]
 *      Unified single-request album enrichment: UPC fast-path -> iTunes search/discography ->
 *      structured Apple Music `serialized-server-data` parser + parallel SDR H.264 .mp4 extraction
 *      + automatic `other-versions` fallback for motion artwork (7-day Edge cache).
 *   2. GET /?resolve=artist&name=...[&lang=es-MX]
 *      Unified single-request artist enrichment: runs Apple Music artist hero video/bio/colors
 *      AND TheAudioDB transparent PNG logo in parallel (7-day Edge cache).
 *   3. GET /?url=https://music.apple.com/us/album/...[&lang=es-MX]
 *      Direct Apple Music album/artist URL resolver (backwards-compatible, 7-day Edge cache).
 *   4. GET /?artistLogo=<Artist Name>
 *      Direct transparent PNG artist logo & fanart from TheAudioDB (30-day Edge cache).
 *   5. POST /translate
 *      Translates synced lyrics to target language (default: es) using Gemini Flash-Lite
 *      with strict origin guard, per-IP rate limiting, daily cap, line deduplication & 30-day cache.
 *
 * Required Cloudflare Secret for /translate:
 *   - GEMINI_API_KEY: Google AI Studio API key
 * Optional Cloudflare Environment Variables:
 *   - GEMINI_MODEL: defaults to "gemini-3.1-flash-lite"
 *   - DAILY_TRANSLATE_LIMIT: defaults to "150" fresh Gemini calls/day per edge isolate
 *   - TRANSLATE_APP_TOKEN: optional shared secret header X-SpotiEcho-Token
 * Optional KV / D1 Bindings:
 *   - LYRICS_DB (or DB): Cloudflare D1 SQLite database for permanent enriched TTML/word-sync lyrics & per-track offsets
 *   - LYRICS_CACHE: persistent global KV namespace for cached translations & fallback lyrics cache
 */

const WORKER_VERSION = 10;
const CACHE_SCHEMA_VER = '13';

const ALLOWED_ORIGINS = [
  'https://cybermedina.github.io',
  'http://localhost',
  'http://127.0.0.1'
];

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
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
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-SpotiEcho-Token, X-Diag-Key',
    'Vary': 'Origin',
    'Content-Type': 'application/json; charset=utf-8'
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 5500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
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

async function callGeminiTranslateBatch({ batchLines, title, artist, targetLang, apiKey, model }) {
  const langLabel = targetLang === 'es' ? 'natural Latin American Spanish' : targetLang;
  const indexedInput = batchLines.map((text, idx) => `${idx}|${text}`);

  const systemInstruction = [
    `You are a professional music lyric translator for an Apple Music-style player.`,
    `Translate each numbered lyric line ("index|text") into ${langLabel}, preserving poetic meaning, emotion, slang and natural phrasing rather than stiff word-for-word translation.`,
    `Rules:`,
    `1. Return ONLY valid JSON matching the schema: {"sourceLang":"xx","sameLanguage":false,"translations":[...]}.`,
    `2. "translations" MUST have the EXACT same length (${batchLines.length}) and order as the input array, with NO index prefixes ("0|") in the output strings.`,
    `3. If a line is pure vocalization/ad-lib (e.g. "Ooh", "Yeah", "La la la") or already in ${langLabel}, return an empty string "" for that index so it is not awkwardly duplicated.`,
    `4. Keep each translated line concise so it fits cleanly under the original lyric line.`,
    `5. If the song is already predominantly in ${langLabel}, set "sameLanguage": true and return an empty array [].`
  ].join('\n');

  const userPayload = JSON.stringify({
    song: String(title || '').slice(0, 120),
    artist: String(artist || '').slice(0, 120),
    targetLang,
    expectedCount: batchLines.length,
    lines: indexedInput
  });

  const body = {
    system_instruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: 'user', parts: [{ text: userPayload }] }],
    safetySettings: [
      { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' }
    ],
    generationConfig: {
      temperature: 0.25,
      maxOutputTokens: 8192,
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

  if (model.includes('3.')) {
    body.generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
  } else if (model.includes('2.5')) {
    body.generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let lastErr = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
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
      lastErr = new Error(`GEMINI_HTTP_${res.status}:${errText.slice(0, 180)}`);
      if (attempt < 2 && (res.status === 429 || res.status >= 500)) continue;
      throw lastErr;
    }

    const json = await res.json();
    const candidate = json && json.candidates && json.candidates[0];
    const finishReason = candidate && candidate.finishReason ? String(candidate.finishReason) : '';
    const rawText = candidate &&
      candidate.content &&
      candidate.content.parts &&
      candidate.content.parts[0] &&
      candidate.content.parts[0].text;

    if (!rawText) {
      lastErr = new Error(`GEMINI_EMPTY_RESPONSE:${finishReason || 'none'}`);
      if (attempt < 2) continue;
      throw lastErr;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (_) {
      const match = rawText.match(/\{[\s\S]*\}/);
      if (!match) {
        lastErr = new Error(`GEMINI_INVALID_JSON:${finishReason || 'parse'}`);
        if (attempt < 2) continue;
        throw lastErr;
      }
      parsed = JSON.parse(match[0]);
    }

    const sourceLang = String(parsed.sourceLang || 'unknown').toLowerCase().slice(0, 12);
    const sameLanguage = Boolean(parsed.sameLanguage);
    if (sameLanguage) {
      return { sourceLang, sameLanguage: true, translations: [] };
    }

    if (!Array.isArray(parsed.translations)) {
      lastErr = new Error(`GEMINI_LINE_COUNT_MISMATCH:null!=${batchLines.length}`);
      if (attempt < 2) continue;
      throw lastErr;
    }

    let arr = parsed.translations.map((t) =>
      String(t || '').replace(/^\s*\d+\s*\|\s*/, '').trim().slice(0, TRANSLATE_MAX_LINE_CHARS)
    );

    if (arr.length !== batchLines.length) {
      const diff = Math.abs(arr.length - batchLines.length);
      if (attempt < 2) {
        lastErr = new Error(`GEMINI_LINE_COUNT_MISMATCH:${arr.length}!=${batchLines.length}`);
        continue;
      }
      if (diff <= 2) {
        if (arr.length > batchLines.length) arr = arr.slice(0, batchLines.length);
        while (arr.length < batchLines.length) arr.push('');
      } else {
        throw new Error(`GEMINI_LINE_COUNT_MISMATCH:${arr.length}!=${batchLines.length}`);
      }
    }

    return { sourceLang, sameLanguage: false, translations: arr };
  }

  throw lastErr || new Error('GEMINI_TRANSLATE_FAILED');
}

async function translateLinesWithGemini({ uniqueLines, title, artist, targetLang, env }) {
  const apiKey = (env && env.GEMINI_API_KEY) ? String(env.GEMINI_API_KEY).trim() : '';
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY_NOT_CONFIGURED');
  }

  const model = (env && env.GEMINI_MODEL) ? String(env.GEMINI_MODEL).trim() : DEFAULT_GEMINI_MODEL;
  const BATCH_SIZE = 45;

  if (uniqueLines.length <= BATCH_SIZE) {
    const single = await callGeminiTranslateBatch({
      batchLines: uniqueLines,
      title,
      artist,
      targetLang,
      apiKey,
      model
    });
    return {
      sourceLang: single.sourceLang,
      sameLanguage: single.sameLanguage,
      uniqueTranslations: single.translations,
      model
    };
  }

  const chunks = [];
  for (let i = 0; i < uniqueLines.length; i += BATCH_SIZE) {
    chunks.push(uniqueLines.slice(i, i + BATCH_SIZE));
  }

  const results = await Promise.all(
    chunks.map((batchLines) =>
      callGeminiTranslateBatch({ batchLines, title, artist, targetLang, apiKey, model })
    )
  );

  const allSameLang = results.every((r) => r.sameLanguage);
  const sourceLang = (results.find((r) => r.sourceLang && r.sourceLang !== 'unknown') || results[0]).sourceLang || 'unknown';
  if (allSameLang) {
    return { sourceLang, sameLanguage: true, uniqueTranslations: [], model };
  }

  const uniqueTranslations = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.sameLanguage) {
      for (let k = 0; k < chunks[i].length; k++) uniqueTranslations.push('');
    } else {
      uniqueTranslations.push(...r.translations);
    }
  }

  return { sourceLang, sameLanguage: false, uniqueTranslations, model };
}

async function handleTranslateRequest(request, env, ctx, corsHeaders, allowedOrigin) {
  const rawOrigin = request.headers.get('Origin') || '';
  if (!rawOrigin || !ALLOWED_ORIGINS.some((prefix) => rawOrigin === prefix || rawOrigin.startsWith(`${prefix}:`))) {
    return new Response(JSON.stringify({ ok: false, error: 'Forbidden origin for /translate' }), {
      status: 403,
      headers: corsHeaders
    });
  }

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

  const linesHash = await sha256Hex(`${targetLang}::${sanitizedLines.join('\n')}`);
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = '/__cache/translate';
  cacheUrl.search = `?v=1&lang=${encodeURIComponent(targetLang)}&h=${linesHash}`;
  const edgeCacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  const kvKey = `tr:v1:${targetLang}:${linesHash}`;

  const cache = caches.default;
  const edgeHit = await cache.match(edgeCacheKey);
  if (edgeHit) {
    const headers = new Headers(edgeHit.headers);
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
    headers.set('Vary', 'Origin');
    headers.set('X-Translate-Cache', 'EDGE-HIT');
    return new Response(edgeHit.body, { status: edgeHit.status, headers });
  }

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

  const clientIp = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
  const rateCheck = checkAndIncrementRateLimits(clientIp, env || {});
  if (!rateCheck.allowed) {
    return new Response(JSON.stringify({ ok: false, error: rateCheck.reason }), {
      status: rateCheck.status,
      headers: { ...corsHeaders, 'Retry-After': '60' }
    });
  }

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

// ---------------------------------------------------------------------------
// EPHEMERAL PRIVATE DIAGNOSTIC LOGS (/logs) — Capability URL + 24h Auto-Expiry
// ---------------------------------------------------------------------------
const DIAG_MAX_BYTES = 120 * 1024;           // 120 KB cap per report
const DIAG_DEFAULT_TTL_SEC = 86400;          // 24 hours auto-destruction
const DIAG_MAX_TTL_SEC = 7 * 86400;          // Max 7 days
const DIAG_UPLOAD_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const DIAG_UPLOAD_MAX_PER_WINDOW = 10;       // Max 10 uploads per IP / 10 min
const diagUploadRateMap = new Map();

function randomBase64Url(byteLen) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingSafeEqualStr(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length || sa.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function sanitizeDiagnosticText(raw) {
  return String(raw || '')
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/((?:access_token|refresh_token|client_secret|authorization|x-spotiecho-token)\s*[:=]\s*)([^\s&"'`]+)/gi, '$1[REDACTED]')
    .replace(/([?&](?:code|token|k)=)([^&\s"'`]+)/gi, '$1[REDACTED]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[EMAIL_REDACTED]');
}

function getDiagKvStore(env) {
  if (env && env.DIAG_LOGS && typeof env.DIAG_LOGS.put === 'function') return env.DIAG_LOGS;
  if (env && env.LYRICS_CACHE && typeof env.LYRICS_CACHE.put === 'function') return env.LYRICS_CACHE;
  return null;
}

function checkDiagUploadRateLimit(clientIp) {
  const now = Date.now();
  const ipKey = String(clientIp || 'unknown');
  let entry = diagUploadRateMap.get(ipKey);
  if (!entry || now - entry.windowStart >= DIAG_UPLOAD_WINDOW_MS) {
    entry = { windowStart: now, count: 0 };
  }
  if (entry.count >= DIAG_UPLOAD_MAX_PER_WINDOW) {
    return false;
  }
  entry.count += 1;
  diagUploadRateMap.set(ipKey, entry);
  if (diagUploadRateMap.size > 300) {
    for (const [k, v] of diagUploadRateMap.entries()) {
      if (now - v.windowStart >= DIAG_UPLOAD_WINDOW_MS) diagUploadRateMap.delete(k);
    }
  }
  return true;
}

async function handleDiagLogUpload(request, env, reqUrl, corsHeaders) {
  const rawOrigin = request.headers.get('Origin') || '';
  if (!rawOrigin || !ALLOWED_ORIGINS.some((prefix) => rawOrigin === prefix || rawOrigin.startsWith(`${prefix}:`))) {
    return new Response(JSON.stringify({ ok: false, error: 'Forbidden origin for /logs' }), {
      status: 403,
      headers: { ...corsHeaders, 'Cache-Control': 'no-store' }
    });
  }

  const requiredToken = (env && env.DIAG_UPLOAD_TOKEN) ? String(env.DIAG_UPLOAD_TOKEN).trim() : '';
  if (requiredToken) {
    const provided = (request.headers.get('X-SpotiEcho-Token') || '').trim();
    if (!timingSafeEqualStr(provided, requiredToken)) {
      return new Response(JSON.stringify({ ok: false, error: 'Unauthorized upload token' }), {
        status: 401,
        headers: { ...corsHeaders, 'Cache-Control': 'no-store' }
      });
    }
  }

  const kv = getDiagKvStore(env);
  if (!kv) {
    return new Response(JSON.stringify({ ok: false, error: 'KV binding (DIAG_LOGS or LYRICS_CACHE) not configured' }), {
      status: 503,
      headers: { ...corsHeaders, 'Cache-Control': 'no-store' }
    });
  }

  const clientIp = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
  if (!checkDiagUploadRateLimit(clientIp)) {
    return new Response(JSON.stringify({ ok: false, error: 'Too many log uploads, please wait a few minutes' }), {
      status: 429,
      headers: { ...corsHeaders, 'Cache-Control': 'no-store', 'Retry-After': '300' }
    });
  }

  let rawText = '';
  const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
  try {
    if (contentType.includes('application/json')) {
      const json = await request.json();
      rawText = String((json && (json.text || json.log)) || '');
    } else {
      rawText = await request.text();
    }
  } catch (_) {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid request body' }), {
      status: 400,
      headers: { ...corsHeaders, 'Cache-Control': 'no-store' }
    });
  }

  if (!rawText || !rawText.trim()) {
    return new Response(JSON.stringify({ ok: false, error: 'Empty diagnostic report' }), {
      status: 400,
      headers: { ...corsHeaders, 'Cache-Control': 'no-store' }
    });
  }

  const sanitized = sanitizeDiagnosticText(rawText.slice(0, DIAG_MAX_BYTES));
  const id = randomBase64Url(12);   // 96-bit random ID
  const key = randomBase64Url(24);  // 192-bit secret capability key
  const keyHash = await sha256Hex(key);

  const ttlSec = Math.max(
    300,
    Math.min(DIAG_MAX_TTL_SEC, parseInt((env && env.DIAG_LOG_TTL_SEC) || String(DIAG_DEFAULT_TTL_SEC), 10) || DIAG_DEFAULT_TTL_SEC)
  );
  const expiresAt = new Date(Date.now() + ttlSec * 1000).toISOString();
  const record = JSON.stringify({
    keyHash,
    createdAt: new Date().toISOString(),
    expiresAt,
    text: sanitized
  });

  await kv.put(`diag:v1:${id}`, record, { expirationTtl: ttlSec });

  const shareUrl = `${reqUrl.origin}/logs/${id}?k=${key}`;
  return new Response(JSON.stringify({
    ok: true,
    id,
    url: shareUrl,
    expiresAt,
    ttlSec,
    bytes: sanitized.length
  }), {
    status: 201,
    headers: {
      ...corsHeaders,
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow'
    }
  });
}

async function handleDiagLogReadOrDelete(request, env, reqUrl, logId, corsHeaders) {
  const noIndexHeaders = {
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer'
  };

  if (!/^[A-Za-z0-9_-]{12,32}$/.test(logId)) {
    return new Response('Not Found', { status: 404, headers: noIndexHeaders });
  }

  const providedKey = (reqUrl.searchParams.get('k') || request.headers.get('X-Diag-Key') || '').trim();
  if (!providedKey) {
    return new Response('Forbidden: missing key', { status: 403, headers: noIndexHeaders });
  }

  const kv = getDiagKvStore(env);
  if (!kv) {
    return new Response('Service Unavailable', { status: 503, headers: noIndexHeaders });
  }

  const kvKey = `diag:v1:${logId}`;
  const rawRecord = await kv.get(kvKey);
  if (!rawRecord) {
    return new Response('Not Found or Expired', { status: 404, headers: noIndexHeaders });
  }

  let parsed;
  try {
    parsed = JSON.parse(rawRecord);
  } catch (_) {
    return new Response('Not Found', { status: 404, headers: noIndexHeaders });
  }

  const providedHash = await sha256Hex(providedKey);
  if (!timingSafeEqualStr(providedHash, parsed.keyHash)) {
    return new Response('Forbidden', { status: 403, headers: noIndexHeaders });
  }

  if (request.method === 'DELETE') {
    await kv.delete(kvKey);
    return new Response(JSON.stringify({ ok: true, deleted: true }), {
      status: 200,
      headers: { ...corsHeaders, ...noIndexHeaders }
    });
  }

  return new Response(String(parsed.text || ''), {
    status: 200,
    headers: {
      ...noIndexHeaders,
      'Content-Type': 'text/plain; charset=utf-8',
      'Access-Control-Allow-Origin': corsHeaders['Access-Control-Allow-Origin']
    }
  });
}

// ---------------------------------------------------------------------------
// NORMALIZATION & MATCHING HELPERS (Unicode-safe for Latin, CJK, Cyrillic, etc.)
// ---------------------------------------------------------------------------
function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\([^)]*(deluxe|edition|remaster|expanded|anniversary|version|bonus|explicit|super|special|complete|standard|tour|clean|edited)[^)]*\)/gi, '')
    .replace(/\[[^\]]*(deluxe|edition|remaster|expanded|anniversary|version|bonus|explicit|super|special|complete|standard|tour|clean|edited)[^\]]*\]/gi, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCacheToken(str) {
  return normalizeText(str).slice(0, 120);
}

function sanitizeAppleLang(raw) {
  const val = String(raw || '').trim();
  if (!val) return 'es-MX';
  return /^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(val) ? val : 'es-MX';
}

function langToStorefront(lang) {
  const parts = String(lang || '').split('-');
  if (parts.length >= 2 && /^[a-zA-Z]{2}$/.test(parts[1])) {
    return parts[1].toLowerCase();
  }
  return 'us';
}

function isSafeAppleMusicUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname === 'music.apple.com' && (u.pathname.includes('/album/') || u.pathname.includes('/artist/'));
  } catch (_) {
    return false;
  }
}

function hasWordBoundaryMatch(haystack, needle) {
  if (!haystack || !needle) return false;
  if (haystack === needle) return true;
  if (needle.length < 3 || haystack.length < 3) return false;
  // Require token boundary alignment so "x" never matches "remixed" and "red" never matches "hundred"
  const hWords = haystack.split(' ');
  const nWords = needle.split(' ');
  if (nWords.length === 1 && nWords[0].length <= 3) {
    return hWords.includes(nWords[0]);
  }
  const paddedH = ` ${haystack} `;
  const paddedN = ` ${needle} `;
  return paddedH.includes(paddedN);
}

function tokenOverlapRatio(a, b) {
  const setA = new Set(a.split(' ').filter(Boolean));
  const setB = new Set(b.split(' ').filter(Boolean));
  if (setA.size === 0 || setB.size === 0) return 0;
  let common = 0;
  for (const t of setA) {
    if (setB.has(t)) common += 1;
  }
  return common / Math.max(setA.size, setB.size);
}

function titlesMatch(candidateNorm, targetNorm) {
  if (!targetNorm) return true;
  if (!candidateNorm) return false;
  if (candidateNorm === targetNorm) return true;
  if (hasWordBoundaryMatch(candidateNorm, targetNorm) || hasWordBoundaryMatch(targetNorm, candidateNorm)) return true;
  if (targetNorm.length >= 4 && candidateNorm.length >= 4 && tokenOverlapRatio(candidateNorm, targetNorm) >= 0.65) return true;
  return false;
}

function artistsMatch(candidateNorm, targetNorm) {
  if (!targetNorm) return true;
  if (!candidateNorm) return false;
  if (candidateNorm === targetNorm) return true;
  if (hasWordBoundaryMatch(candidateNorm, targetNorm) || hasWordBoundaryMatch(targetNorm, candidateNorm)) return true;
  return false;
}

function isUnwantedMixEdition(item, reqLower = '') {
  const req = String(reqLower || '').toLowerCase();
  if (/\b(mix|mixed|mashup|megamix)\b/i.test(req)) return false;
  const rawAlb = String((item && item.collectionName) || '').toLowerCase();
  const rawUrl = String((item && item.collectionViewUrl) || '').toLowerCase();
  return (
    /\b(mixed|dj mix|continuous mix|megamix|mashup)\b/i.test(rawAlb) ||
    /(?:^|[\/\-])(mixed|dj-mix|continuous-mix|megamix)(?:[\/\-]|$)/i.test(rawUrl)
  );
}

function scoreAlbumCandidate(item, normArt, normAlb, rawAlbRequested = '') {
  let score = 0;
  const rawAlb = String(item.collectionName || '').toLowerCase();
  const rAlb = normalizeText(item.collectionName);
  const rArt = normalizeText(item.artistName);
  const reqLower = String(rawAlbRequested || '').toLowerCase();

  if (isUnwantedMixEdition(item, reqLower)) {
    return -100;
  }

  if (normAlb && rAlb === normAlb) score += 14;
  else if (normAlb && (hasWordBoundaryMatch(rAlb, normAlb) || hasWordBoundaryMatch(normAlb, rAlb))) score += 8;
  else if (normAlb) {
    const overlap = tokenOverlapRatio(rAlb, normAlb);
    if (overlap >= 0.65) score += Math.round(overlap * 8);
    else score -= 10;
  }

  if (normArt && rArt === normArt) score += 10;
  else if (normArt && (hasWordBoundaryMatch(rArt, normArt) || hasWordBoundaryMatch(normArt, rArt))) score += 5;
  else if (normArt && rArt === 'various artists') score -= 1;
  else if (normArt) score -= 8;

  // Apple attaches animated motion artwork primarily to the main explicit edition
  if (item.collectionExplicitness === 'explicit') score += 4;
  else if (item.collectionExplicitness === 'cleaned') score -= 2;

  // Penalize derivative editions unless explicitly requested
  if (/\b(remix|rework|instrumental|karaoke|lofi|piano|violin|tribute|commentary|sped up|slowed)\b/i.test(rawAlb) &&
      !/\b(remix|rework|instrumental|karaoke|lofi|piano|violin|tribute|commentary|sped up|slowed)\b/i.test(reqLower)) {
    score -= 10;
  }

  // Slight bonus if exact deluxe/spilled/expanded keyword matches user request
  if (/\b(deluxe|expanded|complete|spilled)\b/i.test(reqLower) && /\b(deluxe|expanded|complete|spilled)\b/i.test(rawAlb)) {
    score += 2;
  }

  return score;
}

function scoreArtistCandidate(item, normArt) {
  let score = 0;
  const rArt = normalizeText(item.artistName);
  if (!rArt) return -100;
  if (rArt === normArt) score += 20;
  else if (hasWordBoundaryMatch(rArt, normArt) || hasWordBoundaryMatch(normArt, rArt)) score += 8;
  else score -= 10;

  if (item.primaryGenreName && item.primaryGenreName !== 'Spoken Word') score += 2;
  if (item.artistLinkUrl && item.artistLinkUrl.includes('music.apple.com')) score += 2;
  return score;
}

// ---------------------------------------------------------------------------
// APPLE MUSIC SSR PARSER (`serialized-server-data`) + PARALLEL H.264 EXTRACTOR
// ---------------------------------------------------------------------------
function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch (_) { return ''; }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try { return String.fromCodePoint(parseInt(dec, 10)); } catch (_) { return ''; }
    });
}

function cleanEditorialText(raw) {
  if (!raw) return null;
  const withBreaks = String(raw)
    .replace(/\\u003[cC]/g, '<')
    .replace(/\\u003[eE]/g, '>')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '');

  const decoded = decodeHtmlEntities(withBreaks);
  const cleaned = decoded
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return cleaned.length >= 20 ? cleaned : null;
}

function extractColorDict(artworkObj) {
  const dict = (artworkObj && artworkObj.dictionary && typeof artworkObj.dictionary === 'object')
    ? artworkObj.dictionary
    : artworkObj;
  if (!dict || typeof dict !== 'object') return null;
  const normHex = (v) => (typeof v === 'string' && /^[0-9a-fA-F]{6}$/.test(v.trim())) ? `#${v.trim().toLowerCase()}` : null;
  const bgColor = normHex(dict.bgColor);
  if (!bgColor) return null;
  return {
    bgColor,
    textColor1: normHex(dict.textColor1),
    textColor2: normHex(dict.textColor2),
    textColor3: normHex(dict.textColor3),
    textColor4: normHex(dict.textColor4)
  };
}

function extractAudioBadges(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const badges = {
    dolbyAtmos: Boolean(raw.dolbyAtmos),
    lossless: Boolean(raw.lossless),
    hiResLossless: Boolean(raw.hiResLossless),
    digitalMaster: Boolean(raw.digitalMaster)
  };
  return (badges.dolbyAtmos || badges.lossless || badges.hiResLossless || badges.digitalMaster) ? badges : null;
}

function collectHeaderVideoM3u8s(header) {
  // Strictly inspect ONLY this album/artist header's video artwork slots -> zero leakage from related shelves!
  const slots = { tall: null, square: null, wide: null };

  const assignSlot = (preferredSlot, url) => {
    if (typeof url !== 'string' || !url.startsWith('https://') || !url.includes('.m3u8')) return;
    if (!slots[preferredSlot]) slots[preferredSlot] = url;
  };

  const inspectVideoContainer = (container, defaultSlot) => {
    if (!container || typeof container !== 'object') return;
    const dict = (container.dictionary && typeof container.dictionary === 'object') ? container.dictionary : container;
    if (typeof dict.video === 'string') {
      assignSlot(defaultSlot, dict.video);
      return;
    }

    // Prioritize primary key names first (e.g. motionArtistWide16x9 before motionArtistFullscreen16x9)
    const entries = Object.entries(dict);
    entries.sort(([ka], [kb]) => {
      const rank = (k) => {
        const l = k.toLowerCase();
        if (l.includes('detail') || l.includes('wide16x9') || l.includes('square1x1')) return 0;
        return 1;
      };
      return rank(ka) - rank(kb);
    });

    for (const [key, val] of entries) {
      if (!val || typeof val !== 'object' || typeof val.video !== 'string') continue;
      const kl = key.toLowerCase();
      let slot = defaultSlot;
      if (kl.includes('tall') || kl.includes('3x4') || kl.includes('portrait')) slot = 'tall';
      else if (kl.includes('wide') || kl.includes('16x9') || kl.includes('fullscreen')) slot = 'wide';
      else if (kl.includes('square') || kl.includes('1x1')) slot = 'square';
      assignSlot(slot, val.video);
    }
  };

  inspectVideoContainer(header.tallVideoArtwork, 'tall');
  inspectVideoContainer(header.videoArtwork, 'square');
  inspectVideoContainer(header.wideVideoArtwork, 'wide');
  inspectVideoContainer(header.editorialVideo, 'square');

  // Return unique list of { slot, url } (at most 3!)
  const seen = new Set();
  const list = [];
  for (const slot of ['tall', 'square', 'wide']) {
    const u = slots[slot];
    if (u && !seen.has(u)) {
      seen.add(u);
      list.push({ slot, url: u });
    }
  }
  return list;
}

function extractOtherVersionUrls(sections, currentCleanUrl) {
  if (!Array.isArray(sections)) return [];
  const otherSec = sections.find((s) => s && String(s.id || '').includes('other-versions'));
  if (!otherSec || !Array.isArray(otherSec.items)) return [];

  const urls = [];
  for (const item of otherSec.items) {
    const rawUrl = (item && item.contentDescriptor && item.contentDescriptor.url)
      || (item && item.segue && item.segue.destination && item.segue.destination.contentDescriptor && item.segue.destination.contentDescriptor.url);
    if (!rawUrl || !isSafeAppleMusicUrl(rawUrl)) continue;
    const clean = rawUrl.split('?')[0];
    if (clean === currentCleanUrl) continue;

    const title = (item && Array.isArray(item.titleLinks) && item.titleLinks[0] && item.titleLinks[0].title)
      ? String(item.titleLinks[0].title).toLowerCase()
      : '';
    // Skip instrumental/karaoke/commentary alternates
    if (/\b(instrumental|karaoke|commentary)\b/i.test(title)) continue;

    const isExplicit = Boolean(item && (item.showExplicitBadge || item.explicitBadge));
    urls.push({ url: clean, isExplicit });
  }

  urls.sort((a, b) => Number(b.isExplicit) - Number(a.isExplicit));
  return urls.map((x) => x.url).slice(0, 2);
}

function parseAppleMusicSSR(html, pageType, cleanPageUrl) {
  const scriptMatch = html.match(/<script[^>]+id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/i);
  if (scriptMatch) {
    try {
      const parsed = JSON.parse(scriptMatch[1]);
      const pages = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed && parsed.data) ? parsed.data : [parsed]);

      let sections = null;
      for (const page of pages) {
        if (page && page.data && Array.isArray(page.data.sections) && page.data.sections.length > 0) {
          sections = page.data.sections;
          break;
        }
      }

      if (sections) {
        const headerSection = sections.find((s) => {
          if (!s || !Array.isArray(s.items) || !s.items[0]) return false;
          const kind = String(s.itemKind || '').toLowerCase();
          const id = String(s.id || '').toLowerCase();
          if (pageType === 'artist') {
            return kind.includes('artistdetailheader') || id.includes('artistdetailheader');
          }
          return kind.includes('containerdetailheader') || id.includes('album-detail-header');
        }) || sections[0];

        const header = headerSection && Array.isArray(headerSection.items) ? headerSection.items[0] : null;
        if (header && typeof header === 'object') {
          const videoSlots = collectHeaderVideoM3u8s(header);
          const audioBadges = extractAudioBadges(header.audioBadges);
          const rawNote = (header.modalPresentationDescriptor && header.modalPresentationDescriptor.paragraphText)
            || (header.editorialNotes && (header.editorialNotes.standard || header.editorialNotes.short))
            || null;
          const editorialNote = cleanEditorialText(rawNote);
          const artistBio = cleanEditorialText(header.bio || null);
          const colors = extractColorDict(header.artwork) || extractColorDict(header.tallArtwork);
          const otherVersionUrls = pageType === 'album' ? extractOtherVersionUrls(sections, cleanPageUrl) : [];

          return {
            parsedStructured: true,
            videoSlots,
            audioBadges,
            editorialNote,
            artistBio,
            colors,
            otherVersionUrls
          };
        }
      }
    } catch (_) {
      // Fall through to safe regex fallback below if Apple changes SSR wrapper
    }
  }

  // Safe regex fallback (only used if serialized-server-data is absent or malformed)
  let audioBadges = null;
  let editorialNote = null;
  let artistBio = null;
  let colors = null;

  const badgeMatch = html.match(/"audioBadges"\s*:\s*(\{[^}]+\})/);
  if (badgeMatch) {
    try { audioBadges = extractAudioBadges(JSON.parse(badgeMatch[1])); } catch (_) { }
  }

  const noteMatch = html.match(/"paragraphText"\s*:\s*"((?:[^"\\]|\\.)+)"/);
  if (noteMatch) {
    try { editorialNote = cleanEditorialText(JSON.parse(`"${noteMatch[1]}"`)); }
    catch (_) { editorialNote = cleanEditorialText(noteMatch[1]); }
  }

  const bioMatch = html.match(/"bio"\s*:\s*"((?:[^"\\]|\\.)+)"/);
  if (bioMatch) {
    try { artistBio = cleanEditorialText(JSON.parse(`"${bioMatch[1]}"`)); }
    catch (_) { artistBio = cleanEditorialText(bioMatch[1]); }
  }

  const colorObjMatch = html.match(/\{[^{}]*"bgColor"\s*:\s*"[0-9a-fA-F]{6}"[^{}]*\}/);
  if (colorObjMatch) {
    try { colors = extractColorDict(JSON.parse(colorObjMatch[0])); } catch (_) { }
  }

  // Cap regex fallback to motion-specific m3u8 URLs (max 3)
  const rawM3u8 = [...new Set(html.match(/https:\/\/mvod\.itunes\.apple\.com\/[^"'\s\\]+\.m3u8[^"'\s\\]*/g) || [])].slice(0, 3);
  const videoSlots = rawM3u8.map((url) => ({ slot: 'auto', url }));

  return {
    parsedStructured: false,
    videoSlots,
    audioBadges,
    editorialNote,
    artistBio,
    colors,
    otherVersionUrls: []
  };
}

function chooseOptimalVariant(variants) {
  if (!variants || variants.length === 0) return null;

  // Prefer SDR so colors never wash out on non-HDR screens/WebViews
  const sdr = variants.filter((v) => v.isSdr);
  const pool = sdr.length > 0 ? sdr : variants;

  // Keep resolutions within Echo Show / Mobile / Desktop sweet spot (<= 1280x1440)
  const capped = pool.filter((v) => v.w <= 1280 && v.h <= 1440);
  const candidates = capped.length > 0 ? capped : pool;

  // Group top-tier resolutions within 90% of maxPixels (so 1078x1438 @ 3.9 Mbps isn't beaten by 1080x1440 @ 10 Mbps!)
  const maxPixels = Math.max(...candidates.map((v) => v.w * v.h));
  const topRes = candidates.filter((v) => v.w * v.h >= maxPixels * 0.90);

  if (topRes.length === 1) return topRes[0];

  // Among near-identical top resolutions, pick the crispest low-latency sweet spot (~3.8 Mbps)
  const TARGET_BPS = 3800000;
  topRes.sort((a, b) => {
    const diffA = Math.abs((a.bw || TARGET_BPS) - TARGET_BPS);
    const diffB = Math.abs((b.bw || TARGET_BPS) - TARGET_BPS);
    return diffA - diffB;
  });
  return topRes[0];
}

function chooseEcoVariant(variants) {
  if (!variants || variants.length === 0) return null;
  const sdr = variants.filter((v) => v.isSdr);
  const pool = sdr.length > 0 ? sdr : variants;

  // Mobile-data Balanced Eco tier: crisp 480p-720p targeting ~850 kbps (zero pixelation on phone screens, ~78% smaller than HD)
  const midCrisp = pool.filter((v) => {
    const minSide = Math.min(v.w, v.h);
    return minSide >= 480 && minSide <= 720 && (v.w * v.h) <= (720 * 960 + 40000);
  });
  const fallbackCapped = pool.filter((v) => Math.min(v.w, v.h) <= 720 && (v.w * v.h) <= (720 * 960 + 40000));
  const candidates = midCrisp.length > 0 ? midCrisp : (fallbackCapped.length > 0 ? fallbackCapped : pool);

  const ECO_TARGET_BPS = 850000;
  const sorted = [...candidates].sort((a, b) => {
    const bwA = a.bw || (a.w * a.h * 2);
    const bwB = b.bw || (b.w * b.h * 2);
    return Math.abs(bwA - ECO_TARGET_BPS) - Math.abs(bwB - ECO_TARGET_BPS);
  });
  return sorted[0];
}

async function resolveSubPlaylistMp4(subUrl) {
  const subRes = await fetchWithTimeout(subUrl, {}, 4000);
  if (!subRes.ok) return null;
  const subText = await subRes.text();
  const mapMatch = subText.match(/#EXT-X-MAP:URI="([^"]+\.mp4)"/);
  if (!mapMatch) return null;
  return new URL(mapMatch[1], subUrl).toString();
}

async function extractDirectH264Mp4(masterM3u8Url) {
  const mRes = await fetchWithTimeout(masterM3u8Url, {}, 4000);
  if (!mRes.ok) return null;
  const text = await mRes.text();
  const lines = text.split(/\r?\n/);

  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:') || !line.includes('avc1')) continue;
    const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/);
    const nextUrl = (lines[i + 1] || '').trim();
    if (!resMatch || !nextUrl.startsWith('http')) continue;

    const avgBwMatch = line.match(/AVERAGE-BANDWIDTH=(\d+)/);
    const bwMatch = line.match(/(?:^|,)BANDWIDTH=(\d+)/);
    const isSdr = !line.includes('VIDEO-RANGE=') || line.includes('VIDEO-RANGE=SDR');

    variants.push({
      w: parseInt(resMatch[1], 10),
      h: parseInt(resMatch[2], 10),
      bw: parseInt((avgBwMatch && avgBwMatch[1]) || (bwMatch && bwMatch[1]) || '0', 10),
      isSdr,
      url: nextUrl
    });
  }

  const chosen = chooseOptimalVariant(variants);
  if (!chosen) return null;
  const ecoChosen = chooseEcoVariant(variants);
  const needSeparateEco = Boolean(ecoChosen && ecoChosen.url && ecoChosen.url !== chosen.url);

  const [hdMp4Url, ecoMp4Url] = await Promise.all([
    resolveSubPlaylistMp4(chosen.url),
    needSeparateEco ? resolveSubPlaylistMp4(ecoChosen.url).catch(() => null) : Promise.resolve(null)
  ]);
  if (!hdMp4Url) return null;

  return {
    mp4Url: hdMp4Url,
    width: chosen.w,
    height: chosen.h,
    ecoMp4Url: ecoMp4Url || hdMp4Url,
    ecoWidth: ecoMp4Url && ecoChosen ? ecoChosen.w : chosen.w,
    ecoHeight: ecoMp4Url && ecoChosen ? ecoChosen.h : chosen.h
  };
}

async function resolveFromAppleUrl(pageUrl, lang = 'es-MX', options = {}) {
  const cleanUrl = String(pageUrl || '').split('?')[0];
  const target = new URL(cleanUrl);
  const pageType = target.pathname.includes('/artist/') ? 'artist' : 'album';
  if (lang) {
    target.searchParams.set('l', lang);
  }

  const baseLang = lang.split('-')[0].toLowerCase();
  const headers = {
    ...BROWSER_HEADERS,
    'Accept-Language': `${lang},${baseLang};q=0.9,en-US;q=0.7,en;q=0.6`
  };

  const pageRes = await fetchWithTimeout(target.toString(), { headers }, 6500);
  if (!pageRes.ok) {
    return { found: false, hasMotion: false, status: pageRes.status, appleUrl: cleanUrl };
  }

  const html = await pageRes.text();
  const parsed = parseAppleMusicSSR(html, pageType, cleanUrl);

  let square = null;
  let tall = null;
  let wide = null;

  // Resolve all header motion streams in PARALLEL (typically 1-2 streams -> ~180ms total!)
  if (parsed.videoSlots.length > 0) {
    const results = await Promise.allSettled(
      parsed.videoSlots.map(async (item) => {
        const info = await extractDirectH264Mp4(item.url);
        return info ? { slot: item.slot, info } : null;
      })
    );

    for (const r of results) {
      if (r.status !== 'fulfilled' || !r.value) continue;
      const { info } = r.value;
      if (info.height > info.width && !tall) tall = info;
      else if (info.width === info.height && !square) square = info;
      else if (info.width > info.height && !wide) wide = info;
    }
  }

  const result = {
    found: true,
    hasMotion: Boolean(tall || square || wide),
    tallUrl: tall ? tall.mp4Url : null,
    tallUrlEco: tall ? (tall.ecoMp4Url || tall.mp4Url) : null,
    tallRes: tall ? `${tall.width}x${tall.height}` : null,
    squareUrl: square ? square.mp4Url : null,
    squareUrlEco: square ? (square.ecoMp4Url || square.mp4Url) : null,
    squareRes: square ? `${square.width}x${square.height}` : null,
    wideUrl: wide ? wide.mp4Url : null,
    wideUrlEco: wide ? (wide.ecoMp4Url || wide.mp4Url) : null,
    wideRes: wide ? `${wide.width}x${wide.height}` : null,
    audioBadges: parsed.audioBadges,
    editorialNote: parsed.editorialNote,
    artistBio: parsed.artistBio,
    colors: parsed.colors,
    appleUrl: cleanUrl
  };

  if (options.includeOtherVersions) {
    result._otherVersionUrls = parsed.otherVersionUrls;
  }

  return result;
}

// ---------------------------------------------------------------------------
// APPLE MUSIC NATIVE WEB SEARCH + ITUNES FALLBACK (Zero Cloudflare 429 blocks!)
// ---------------------------------------------------------------------------
async function searchAppleMusicWeb(term, kindWanted = 'album') {
  const q = String(term || '').trim();
  if (!q) return { ok: true, items: [], songFallbackItems: [] };

  try {
    const url = `https://music.apple.com/us/search?term=${encodeURIComponent(q)}`;
    const res = await fetchWithTimeout(url, { headers: BROWSER_HEADERS }, 6000);
    if (!res.ok) return { ok: false, items: [], songFallbackItems: [] };

    const html = await res.text();
    const scriptMatch = html.match(/<script[^>]+id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/i);
    if (!scriptMatch) return { ok: false, items: [], songFallbackItems: [] };

    const parsed = JSON.parse(scriptMatch[1]);
    const pages = Array.isArray(parsed) ? parsed : (Array.isArray(parsed && parsed.data) ? parsed.data : [parsed]);
    let sections = null;
    for (const page of pages) {
      if (page && page.data && Array.isArray(page.data.sections) && page.data.sections.length > 0) {
        sections = page.data.sections;
        break;
      }
    }
    if (!sections) return { ok: true, items: [], songFallbackItems: [] };

    const seenUrls = new Set();
    const items = [];
    const seenSongAlbumUrls = new Set();
    const songFallbackItems = [];

    const cleanSubtitleArtist = (rawSub) => {
      const s = String(rawSub || '').trim();
      // Top search subtitles look like "Album · Chappell Roan" or "Song · Chappell Roan"
      const parts = s.split(/\s*[·•]\s*/);
      return parts.length > 1 ? parts[parts.length - 1].trim() : s;
    };

    for (const sec of sections) {
      if (!sec || !Array.isArray(sec.items)) continue;
      for (const it of sec.items) {
        if (!it || typeof it !== 'object') continue;
        const cd = it.contentDescriptor || (it.segue && it.segue.destination && it.segue.destination.contentDescriptor);
        if (!cd || !cd.url) continue;

        const kind = String(cd.kind || '').toLowerCase();
        const rawUrl = String(cd.url);
        const cleanUrl = rawUrl.split('?')[0];
        const title = String(it.title || (it.titleLinks && it.titleLinks[0] && it.titleLinks[0].title) || '').trim();
        const rawSub = String(it.subtitle || (it.subtitleLinks && it.subtitleLinks[0] && it.subtitleLinks[0].title) || '').trim();
        const artistName = cleanSubtitleArtist(rawSub);
        const isExplicit = Boolean(it.showExplicitBadge || it.explicitBadge);

        if (kindWanted === 'album' && kind === 'album' && cleanUrl.includes('/album/')) {
          if (!seenUrls.has(cleanUrl)) {
            seenUrls.add(cleanUrl);
            items.push({
              collectionName: title,
              artistName,
              collectionExplicitness: isExplicit ? 'explicit' : 'notExplicit',
              collectionViewUrl: cleanUrl
            });
          }
        } else if (kindWanted === 'album' && kind === 'song' && cleanUrl.includes('/album/')) {
          // Single released as a track inside a full album (e.g. "HOT TO GO!" -> "The Rise and Fall of a Midwest Princess")
          if (!seenSongAlbumUrls.has(cleanUrl)) {
            seenSongAlbumUrls.add(cleanUrl);
            songFallbackItems.push({
              collectionName: title,
              artistName,
              collectionExplicitness: isExplicit ? 'explicit' : 'notExplicit',
              collectionViewUrl: cleanUrl
            });
          }
        } else if (kindWanted === 'artist' && kind === 'artist' && cleanUrl.includes('/artist/')) {
          if (!seenUrls.has(cleanUrl)) {
            seenUrls.add(cleanUrl);
            items.push({
              artistName: title,
              artistLinkUrl: cleanUrl,
              primaryGenreName: ''
            });
          }
        }
      }
    }

    return { ok: true, items, songFallbackItems };
  } catch (_) {
    return { ok: false, items: [], songFallbackItems: [] };
  }
}

async function fetchItunesJson(url) {
  try {
    const res = await fetchWithTimeout(url, {
      headers: { 'User-Agent': BROWSER_HEADERS['User-Agent'], 'Accept': 'application/json' }
    }, 3200);
    if (!res.ok) return { ok: false, results: [] };
    const json = await res.json();
    return { ok: true, results: Array.isArray(json && json.results) ? json.results : [] };
  } catch (_) {
    return { ok: false, results: [] };
  }
}

async function lookupItunesByUpc(upc, storefront = 'us') {
  const cleanUpc = String(upc || '').replace(/[^0-9]/g, '').trim();
  if (!cleanUpc) return [];

  const toCollections = (arr) => arr.filter((x) => x && x.wrapperType === 'collection' && x.collectionViewUrl);

  const usRes = await fetchItunesJson(`https://itunes.apple.com/lookup?upc=${encodeURIComponent(cleanUpc)}&country=us`);
  let hits = toCollections(usRes.results);
  if (hits.length === 0 && usRes.ok && storefront && storefront !== 'us') {
    const localRes = await fetchItunesJson(`https://itunes.apple.com/lookup?upc=${encodeURIComponent(cleanUpc)}&country=${encodeURIComponent(storefront)}`);
    hits = toCollections(localRes.results);
  }
  return hits;
}

async function searchItunesAlbums(term, storefront = 'us', limit = 12) {
  const q = String(term || '').trim();
  if (!q) return { ok: true, results: [] };
  const res = await fetchItunesJson(
    `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=album&country=${encodeURIComponent(storefront)}&limit=${limit}`
  );
  return {
    ok: res.ok,
    results: res.results.filter((x) => x && x.wrapperType === 'collection' && x.collectionViewUrl)
  };
}

async function searchArtistBest(artistName, storefront = 'us') {
  const q = String(artistName || '').trim();
  const normArt = normalizeText(q);
  if (!normArt) return { ok: true, match: null };

  // Primary: Apple Music native web search (immune to iTunes shared-IP 429s on Cloudflare Workers!)
  const amSearch = await searchAppleMusicWeb(q, 'artist');
  if (amSearch.items.length > 0) {
    amSearch.items.sort((a, b) => scoreArtistCandidate(b, normArt) - scoreArtistCandidate(a, normArt));
    const best = amSearch.items[0];
    if (best && scoreArtistCandidate(best, normArt) > 0) {
      return { ok: true, match: best };
    }
  }

  // Secondary fallback: iTunes API
  const itRes = await fetchItunesJson(
    `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=musicArtist&country=${encodeURIComponent(storefront || 'us')}&limit=6`
  );
  if (itRes.results.length > 0) {
    itRes.results.sort((a, b) => scoreArtistCandidate(b, normArt) - scoreArtistCandidate(a, normArt));
    const best = itRes.results[0];
    if (best && scoreArtistCandidate(best, normArt) > 0) {
      return { ok: true, match: best };
    }
  }

  return { ok: amSearch.ok || itRes.ok, match: null };
}

function mergeAlbumPayload(base, extra) {
  if (!extra || !extra.found) return base;
  if (!base) return { ...extra };
  return {
    found: true,
    hasMotion: Boolean(base.hasMotion || extra.hasMotion),
    tallUrl: base.tallUrl || extra.tallUrl || null,
    tallUrlEco: base.tallUrlEco || extra.tallUrlEco || null,
    tallRes: base.tallRes || extra.tallRes || null,
    squareUrl: base.squareUrl || extra.squareUrl || null,
    squareUrlEco: base.squareUrlEco || extra.squareUrlEco || null,
    squareRes: base.squareRes || extra.squareRes || null,
    wideUrl: base.wideUrl || extra.wideUrl || null,
    wideUrlEco: base.wideUrlEco || extra.wideUrlEco || null,
    wideRes: base.wideRes || extra.wideRes || null,
    audioBadges: base.audioBadges || extra.audioBadges || null,
    editorialNote: base.editorialNote || extra.editorialNote || null,
    artistBio: null,
    colors: base.colors || extra.colors || null,
    appleUrl: extra.hasMotion ? (extra.appleUrl || base.appleUrl) : (base.appleUrl || extra.appleUrl)
  };
}

async function resolveAlbumUnified({ artist, album, upc, lang }) {
  const cleanArtist = String(artist || '').trim();
  const cleanAlbum = String(album || '').trim();
  const normArt = normalizeText(cleanArtist);
  const normAlb = normalizeText(cleanAlbum);
  const storefront = langToStorefront(lang);

  const emptyResult = {
    ok: true,
    version: WORKER_VERSION,
    found: false,
    hasMotion: false,
    tallUrl: null,
    tallUrlEco: null,
    tallRes: null,
    squareUrl: null,
    squareUrlEco: null,
    squareRes: null,
    wideUrl: null,
    wideUrlEco: null,
    wideRes: null,
    audioBadges: null,
    editorialNote: null,
    colors: null,
    appleUrl: null,
    matchedBy: 'none',
    _cacheable: true
  };

  if (!normAlb && !upc) return emptyResult;

  const triedUrls = new Set();
  let merged = null;
  let matchedBy = 'none';
  let anySearchSucceeded = false;

  const tryAppleUrl = async (url, sourceTag, checkOtherVersions = false) => {
    const clean = String(url || '').split('?')[0];
    if (!clean || triedUrls.has(clean) || !isSafeAppleMusicUrl(clean)) return false;
    triedUrls.add(clean);

    const data = await resolveFromAppleUrl(clean, lang, { includeOtherVersions: checkOtherVersions });
    const otherVersions = data._otherVersionUrls || [];
    delete data._otherVersionUrls;

    if (data.found) {
      if (!merged) matchedBy = sourceTag;
      merged = mergeAlbumPayload(merged, data);
      if (merged.hasMotion) return true;

      // Free bonus: if this edition has no motion (e.g. Clean), check Apple's own "other-versions" (Explicit/Deluxe)
      if (checkOtherVersions && otherVersions.length > 0) {
        const altUrl = otherVersions.find((u) => !triedUrls.has(u));
        if (altUrl) {
          triedUrls.add(altUrl);
          const altData = await resolveFromAppleUrl(altUrl, lang);
          if (altData.found) {
            merged = mergeAlbumPayload(merged, altData);
            if (merged.hasMotion) {
              matchedBy = `${sourceTag}+other-version`;
              return true;
            }
          }
        }
      }
    }
    return false;
  };

  // TIER 1: Exact deterministic UPC barcode fast-path (short-circuits immediately on motion hit!)
  if (upc) {
    const upcHits = await lookupItunesByUpc(upc, storefront);
    if (upcHits.length > 0) {
      anySearchSucceeded = true;
      upcHits.sort((a, b) => scoreAlbumCandidate(b, normArt, normAlb, cleanAlbum) - scoreAlbumCandidate(a, normArt, normAlb, cleanAlbum));
      const gotMotion = await tryAppleUrl(upcHits[0].collectionViewUrl, 'upc', true);
      if (gotMotion || (merged && merged.found && merged.editorialNote)) {
        return { ok: true, version: WORKER_VERSION, ...merged, matchedBy, _cacheable: true };
      }
    }
  }

  const filterAndRank = (list, allowSongFallback = false) => list
    .filter((item) => {
      const rArt = normalizeText(item.artistName);
      const rAlb = normalizeText(item.collectionName);
      const artOk = artistsMatch(rArt, normArt);
      const albOk = titlesMatch(rAlb, normAlb);
      // For cross-script searches (e.g. 宇多田ヒカル -> Hikaru Utada), allow strong exact album title match
      if (!artOk && normAlb.length >= 4 && rAlb === normAlb) return true;
      return artOk && (albOk || allowSongFallback);
    })
    .map((item) => ({ item, score: scoreAlbumCandidate(item, normArt, normAlb, cleanAlbum) }))
    .filter((x) => x.score >= (allowSongFallback ? 4 : 6))
    .sort((a, b) => b.score - a.score);

  // TIER 2 (Primary): Apple Music Native Web Search (immune to iTunes 429s, returns explicit edition #1!)
  const searchQuery = cleanArtist ? `${cleanArtist} ${cleanAlbum}` : cleanAlbum;
  const amSearch = await searchAppleMusicWeb(searchQuery, 'album');
  if (amSearch.ok) anySearchSucceeded = true;
  let ranked = filterAndRank(amSearch.items);

  // TIER 2B: If no album matched directly (e.g. single "HOT TO GO!" whose parent is a full album),
  // match the song inside Apple Music search results and resolve its parent album!
  if (ranked.length === 0 && amSearch.songFallbackItems.length > 0) {
    const songMatches = amSearch.songFallbackItems
      .filter((item) => !isUnwantedMixEdition(item, cleanAlbum) && artistsMatch(normalizeText(item.artistName), normArt) && titlesMatch(normalizeText(item.collectionName), normAlb))
      .map((item) => ({ item, score: scoreAlbumCandidate(item, normArt, normAlb, cleanAlbum) }))
      .filter((x) => x.score >= 4)
      .sort((a, b) => b.score - a.score);
    if (songMatches.length > 0) {
      ranked = songMatches;
    }
  }

  // TIER 3 (Secondary): iTunes Search API fallback (only if Apple Music web search didn't find a match)
  if (ranked.length === 0) {
    const itSearch = await searchItunesAlbums(searchQuery, 'us', 12);
    if (itSearch.ok) anySearchSucceeded = true;
    ranked = filterAndRank(itSearch.results);
  }

  // TIER 4: Soundtrack / Compilation album-only fallback on Apple Music Web Search
  if (ranked.length === 0 && cleanAlbum && cleanArtist) {
    const albOnly = await searchAppleMusicWeb(cleanAlbum, 'album');
    if (albOnly.ok) anySearchSucceeded = true;
    ranked = albOnly.items
      .filter((item) => titlesMatch(normalizeText(item.collectionName), normAlb))
      .map((item) => ({ item, score: scoreAlbumCandidate(item, normArt, normAlb, cleanAlbum) }))
      .filter((x) => x.score >= 6)
      .sort((a, b) => b.score - a.score);
  }

  // Try top 2 distinct candidate URLs (1st also inspects its free `other-versions` shelf)
  for (let i = 0; i < Math.min(2, ranked.length); i++) {
    const gotMotion = await tryAppleUrl(ranked[i].item.collectionViewUrl, i === 0 ? 'apple-search' : 'apple-search-alt', i === 0);
    if (gotMotion) break;
  }

  if (!merged) {
    return { ...emptyResult, _cacheable: anySearchSucceeded };
  }
  return {
    ok: true,
    version: WORKER_VERSION,
    ...merged,
    matchedBy,
    _cacheable: true
  };
}

async function resolveArtistLogo(artistName) {
  const q = String(artistName || '').trim();
  if (!q) return { ok: true, found: false, logoUrl: null, fanartUrl: null };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetchWithTimeout(
        `https://www.theaudiodb.com/api/v1/json/123/search.php?s=${encodeURIComponent(q)}`,
        {},
        5000
      );
      if (!res.ok) {
        if (attempt === 1 && (res.status === 429 || res.status >= 500)) continue;
        return { ok: false, found: false, logoUrl: null, fanartUrl: null };
      }
      const json = await res.json();
      const hit = Array.isArray(json && json.artists) && json.artists[0] ? json.artists[0] : null;
      if (!hit) return { ok: true, found: false, logoUrl: null, fanartUrl: null };
      return {
        ok: true,
        found: Boolean(hit.strArtistLogo),
        artist: hit.strArtist || q,
        logoUrl: hit.strArtistLogo || null,
        fanartUrl: hit.strArtistFanart || null
      };
    } catch (_) {
      if (attempt === 1) continue;
    }
  }
  return { ok: false, found: false, logoUrl: null, fanartUrl: null };
}

async function resolveArtistUnified({ name, lang }) {
  const cleanName = String(name || '').trim();
  const storefront = langToStorefront(lang);

  if (!cleanName) {
    return {
      ok: true,
      version: WORKER_VERSION,
      found: false,
      hasMotion: false,
      tallUrl: null,
      squareUrl: null,
      wideUrl: null,
      artistBio: null,
      colors: null,
      logoUrl: null,
      fanartUrl: null,
      appleUrl: null
    };
  }

  // Run Apple Music Artist page enrichment AND TheAudioDB logo lookup IN PARALLEL!
  const [appleOutcome, logoOutcome] = await Promise.allSettled([
    (async () => {
      const searchRes = await searchArtistBest(cleanName, storefront);
      if (!searchRes.match || !searchRes.match.artistLinkUrl) return { ok: searchRes.ok, data: null };
      const data = await resolveFromAppleUrl(searchRes.match.artistLinkUrl, lang);
      return { ok: true, data };
    })(),
    resolveArtistLogo(cleanName)
  ]);

  const appleWrap = (appleOutcome.status === 'fulfilled' && appleOutcome.value) ? appleOutcome.value : { ok: false, data: null };
  const apple = (appleWrap.data && appleWrap.data.found) ? appleWrap.data : null;
  const logo = (logoOutcome.status === 'fulfilled' && logoOutcome.value)
    ? logoOutcome.value
    : { ok: false, logoUrl: null, fanartUrl: null };

  return {
    ok: true,
    version: WORKER_VERSION,
    found: Boolean(apple || logo.logoUrl),
    hasMotion: Boolean(apple && apple.hasMotion),
    tallUrl: apple ? apple.tallUrl : null,
    tallUrlEco: apple ? (apple.tallUrlEco || apple.tallUrl) : null,
    tallRes: apple ? apple.tallRes : null,
    squareUrl: apple ? apple.squareUrl : null,
    squareUrlEco: apple ? (apple.squareUrlEco || apple.squareUrl) : null,
    squareRes: apple ? apple.squareRes : null,
    wideUrl: apple ? apple.wideUrl : null,
    wideUrlEco: apple ? (apple.wideUrlEco || apple.wideUrl) : null,
    wideRes: apple ? apple.wideRes : null,
    artistBio: apple ? apple.artistBio : null,
    colors: apple ? apple.colors : null,
    logoUrl: logo.logoUrl || null,
    fanartUrl: logo.fanartUrl || null,
    appleUrl: apple ? apple.appleUrl : null,
    _logoOk: Boolean(logo.ok),
    _cacheable: Boolean(apple || logo.logoUrl || appleWrap.ok)
  };
}

// ---------------------------------------------------------------------------
// DEEZER PUBLIC GRAPH RESOLVER (related + radio + top, 7-day Edge cache)
// ---------------------------------------------------------------------------
const DEEZER_CACHE_TTL_SEC = 604800; // 7 days on hit
const DEEZER_MISS_TTL_SEC = 3600;    // 1 hour on confirmed miss

function mapDeezerTrack(t) {
  if (!t || !t.id || !t.title) return null;
  const artistName = (t.artist && t.artist.name) ? String(t.artist.name).trim() : '';
  if (!artistName) return null;
  const albumObj = (t.album && typeof t.album === 'object') ? t.album : null;
  return {
    id: Number(t.id),
    title: String(t.title).trim(),
    artist: artistName,
    artistId: (t.artist && t.artist.id) ? Number(t.artist.id) : null,
    album: albumObj && albumObj.title ? String(albumObj.title).trim() : '',
    duration: Number(t.duration) || 210,
    rank: Number(t.rank) || 0,
    isrc: t.isrc ? String(t.isrc).trim() : '',
    cover: (albumObj && (albumObj.cover_medium || albumObj.cover_big || albumObj.cover)) || ''
  };
}

function pickBestDeezerArtist(items, rawQuery) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const target = normalizeText(rawQuery);
  let best = null;
  let bestScore = -Infinity;
  for (const ar of items) {
    if (!ar || !ar.id || !ar.name) continue;
    const norm = normalizeText(ar.name);
    let score = 0;
    if (target && norm === target) score += 100;
    else if (target && (hasWordBoundaryMatch(norm, target) || hasWordBoundaryMatch(target, norm))) score += 40;
    else score -= 20;
    // Tie-break by log popularity (nb_fan)
    const fans = Number(ar.nb_fan) || 0;
    if (fans > 0) score += Math.min(25, Math.log10(fans + 1) * 4);
    if (score > bestScore) {
      bestScore = score;
      best = ar;
    }
  }
  return best || items[0];
}

async function resolveDeezerGraph(artistName) {
  const cleanName = String(artistName || '').trim().slice(0, 120);
  if (!cleanName) {
    return { ok: false, version: WORKER_VERSION, found: false, related: [], radio: [], top: [], _cacheable: false };
  }

  const searchUrl = `https://api.deezer.com/search/artist?q=${encodeURIComponent(cleanName)}&limit=5`;
  const searchRes = await fetchWithTimeout(searchUrl, { headers: { Accept: 'application/json' } }, 4500).catch(() => null);
  if (!searchRes || !searchRes.ok) {
    return { ok: false, version: WORKER_VERSION, found: false, related: [], radio: [], top: [], _cacheable: false };
  }
  const searchJson = await searchRes.json().catch(() => null);
  const best = pickBestDeezerArtist(searchJson && searchJson.data, cleanName);
  if (!best || !best.id) {
    return { ok: true, version: WORKER_VERSION, found: false, artist: null, related: [], radio: [], top: [], _cacheable: true };
  }

  const aid = best.id;
  const [relRes, radRes, topRes] = await Promise.all([
    fetchWithTimeout(`https://api.deezer.com/artist/${aid}/related?limit=14`, { headers: { Accept: 'application/json' } }, 4500).catch(() => null),
    fetchWithTimeout(`https://api.deezer.com/artist/${aid}/radio?limit=25`, { headers: { Accept: 'application/json' } }, 4500).catch(() => null),
    fetchWithTimeout(`https://api.deezer.com/artist/${aid}/top?limit=15`, { headers: { Accept: 'application/json' } }, 4500).catch(() => null)
  ]);

  const relJson = relRes && relRes.ok ? await relRes.json().catch(() => null) : null;
  const radJson = radRes && radRes.ok ? await radRes.json().catch(() => null) : null;
  const topJson = topRes && topRes.ok ? await topRes.json().catch(() => null) : null;

  const related = Array.isArray(relJson && relJson.data)
    ? relJson.data
        .filter((a) => a && a.id && a.name)
        .map((a) => ({
          id: Number(a.id),
          name: String(a.name).trim(),
          nbFan: Number(a.nb_fan) || 0,
          picture: a.picture_medium || a.picture || ''
        }))
    : [];

  const radio = Array.isArray(radJson && radJson.data)
    ? radJson.data.map(mapDeezerTrack).filter(Boolean)
    : [];

  const top = Array.isArray(topJson && topJson.data)
    ? topJson.data.map(mapDeezerTrack).filter(Boolean)
    : [];

  const anyOk = Boolean(relRes && relRes.ok) || Boolean(radRes && radRes.ok) || Boolean(topRes && topRes.ok);

  return {
    ok: true,
    version: WORKER_VERSION,
    found: true,
    artist: {
      id: Number(best.id),
      name: String(best.name).trim(),
      nbFan: Number(best.nb_fan) || 0,
      picture: best.picture_medium || best.picture || ''
    },
    related,
    radio,
    top,
    _cacheable: anyOk
  };
}

// ---------------------------------------------------------------------------
// LYRICS-TO-SONG SEARCH (Gemini Flash-Lite + 7-day Cloudflare Edge Cache)
// ---------------------------------------------------------------------------
let dailyLyricsSearchDay = '';
let dailyLyricsSearchCount = 0;

async function identifySongsByLyricsWithGemini(query, env) {
  const apiKey = (env && env.GEMINI_API_KEY) ? String(env.GEMINI_API_KEY).trim() : '';
  if (!apiKey) return [];

  const today = new Date().toISOString().slice(0, 10);
  if (dailyLyricsSearchDay !== today) {
    dailyLyricsSearchDay = today;
    dailyLyricsSearchCount = 0;
  }
  const limit = Number((env && env.DAILY_LYRICS_SEARCH_LIMIT) || 200);
  if (dailyLyricsSearchCount >= limit) return [];
  dailyLyricsSearchCount++;

  const model = (env && env.GEMINI_MODEL) ? String(env.GEMINI_MODEL).trim() : DEFAULT_GEMINI_MODEL;
  const systemInstruction = [
    'You are a music lyrics search engine like Spotify Lyrics Match.',
    'Given a short phrase or verse from a song (Spanish, English, reggaeton, Latin, pop, hip-hop, rock, etc.), identify up to 3 real, well-known songs whose lyrics contain or closely match that phrase.',
    'Rules:',
    '1. Return ONLY valid JSON matching {"matches":[{"title":"...","artist":"...","snippet":"..."}]}.',
    '2. Use the exact official Spotify track title and primary artist name.',
    '3. Keep "snippet" to the short matching lyric line (max 72 chars).',
    '4. If the query is not recognizable song lyrics or you are not confident, return {"matches":[]}.'
  ].join('\n');

  const body = {
    system_instruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: 'user', parts: [{ text: `Lyric phrase: "${query}"` }] }],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 256,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          matches: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                title: { type: 'STRING' },
                artist: { type: 'STRING' },
                snippet: { type: 'STRING' }
              },
              required: ['title', 'artist', 'snippet']
            }
          }
        },
        required: ['matches']
      }
    }
  };
  if (model.includes('3.')) {
    body.generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
  } else if (model.includes('2.5')) {
    body.generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(body)
    }, 3500);
    if (!res || !res.ok) return [];
    const json = await res.json().catch(() => null);
    const rawText = json &&
      json.candidates &&
      json.candidates[0] &&
      json.candidates[0].content &&
      json.candidates[0].content.parts &&
      json.candidates[0].content.parts[0] &&
      json.candidates[0].content.parts[0].text;
    if (!rawText) return [];
    const parsed = JSON.parse(rawText);
    const arr = (parsed && Array.isArray(parsed.matches)) ? parsed.matches : [];
    return arr
      .filter((m) => m && m.title && m.artist)
      .slice(0, 3)
      .map((m) => ({
        title: String(m.title).trim().slice(0, 120),
        artist: String(m.artist).trim().slice(0, 120),
        snippet: String(m.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 84),
        source: 'gemini'
      }));
  } catch (_) {
    return [];
  }
}

async function handleLyricsSearchRequest(request, env, ctx, reqUrl, corsHeaders, allowedOrigin) {
  const rawQ = (reqUrl.searchParams.get('q') || '').trim().slice(0, 140);
  const words = rawQ.split(/\s+/).filter(Boolean);
  if (rawQ.length < 8 || words.length < 3) {
    return new Response(JSON.stringify({ ok: true, matches: [] }), { status: 200, headers: corsHeaders });
  }

  const normQ = normalizeCacheToken(rawQ);
  const cache = caches.default;
  const cacheKeyUrl = new URL(reqUrl.origin);
  cacheKeyUrl.pathname = '/__cache/lyrics-search';
  cacheKeyUrl.searchParams.set('v', '1');
  cacheKeyUrl.searchParams.set('q', normQ);
  const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

  const cached = await cache.match(cacheKey);
  if (cached) return respondWithCached(cached, allowedOrigin, 'EDGE-HIT');

  const matches = await identifySongsByLyricsWithGemini(rawQ, env);

  const maxAge = matches.length > 0 ? 604800 : 21600; // 7d hit, 6h miss
  const response = new Response(JSON.stringify({ ok: true, version: WORKER_VERSION, matches }), {
    status: 200,
    headers: {
      ...corsHeaders,
      'Cache-Control': `public, max-age=${maxAge}`,
      'X-Worker-Cache': 'MISS'
    }
  });
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

// ---------------------------------------------------------------------------
// ENRICHED SYNCED LYRICS AGGREGATOR + CLOUDFLARE D1 + EDGE CACHE (/lyrics)
// Providers: lrc.red (ISRC exact TTML) + BetterLyrics (Apple TTML) + Paxsenix
//            (Apple Syllable) + LyricsPlus (multi-source fallback)
// ---------------------------------------------------------------------------
const LYRICS_EDGE_SCHEMA_VER = '2';
const LYRICS_D1_RICH_TTL_MS = 90 * 24 * 60 * 60 * 1000;  // 90 days for word/syllable hits
const LYRICS_D1_LINE_TTL_MS = 7 * 24 * 60 * 60 * 1000;   // 7 days for line-only hits (auto-upgrades)
const LYRICS_KV_FALLBACK_TTL_SEC = 2592000;              // 30 days KV fallback if D1 not bound
const LYRICS_UA = 'Echopotify/2.5 (https://github.com/CyberMedina/echopotify)';

let lyricsD1SchemaPromise = null;

function getLyricsD1(env) {
  if (env && env.LYRICS_DB && typeof env.LYRICS_DB.prepare === 'function') return env.LYRICS_DB;
  if (env && env.DB && typeof env.DB.prepare === 'function') return env.DB;
  return null;
}

async function ensureLyricsD1Schema(db) {
  if (!db) return false;
  if (!lyricsD1SchemaPromise) {
    lyricsD1SchemaPromise = (async () => {
      await db.prepare(
        `CREATE TABLE IF NOT EXISTS lyrics_cache (
          track_key TEXT PRIMARY KEY,
          spotify_id TEXT,
          isrc TEXT,
          title TEXT,
          artist TEXT,
          album TEXT,
          duration_sec INTEGER DEFAULT 0,
          provider TEXT,
          format TEXT,
          richness_score INTEGER DEFAULT 0,
          has_word_sync INTEGER DEFAULT 0,
          has_bg_vocals INTEGER DEFAULT 0,
          has_duet INTEGER DEFAULT 0,
          offset_ms INTEGER DEFAULT 0,
          is_custom INTEGER DEFAULT 0,
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )`
      ).run();
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_lyrics_spotify ON lyrics_cache(spotify_id)`).run();
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_lyrics_isrc ON lyrics_cache(isrc)`).run();
      return true;
    })().catch((err) => {
      lyricsD1SchemaPromise = null;
      console.warn('[D1 schema init]', err && err.message ? err.message : err);
      return false;
    });
  }
  return lyricsD1SchemaPromise;
}

function normalizeLyricsKeyPart(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function buildLyricsTrackKey(artist, title) {
  const a = normalizeLyricsKeyPart(artist);
  const t = normalizeLyricsKeyPart(title);
  if (!t) return '';
  return a ? `${a}::${t}` : t;
}

function parseWorkerMetaDurationSec(str) {
  if (!str) return 0;
  const m = String(str).match(/(?:(\d+):)?(\d+(?:\.\d+)?)/);
  if (!m) return 0;
  if (m[1]) return parseInt(m[1], 10) * 60 + parseFloat(m[2]);
  return parseFloat(m[2]) || 0;
}

function parseWorkerTtmlTimeSec(ts) {
  if (!ts) return 0;
  const s = String(ts).trim();
  const parts = s.split(':');
  if (parts.length === 3) return (parseFloat(parts[0]) || 0) * 3600 + (parseFloat(parts[1]) || 0) * 60 + (parseFloat(parts[2]) || 0);
  if (parts.length === 2) return (parseFloat(parts[0]) || 0) * 60 + (parseFloat(parts[1]) || 0);
  return parseFloat(s.replace(/s$/i, '')) || 0;
}

function inspectTtmlCandidate(ttml, provider, expectedDurationSec, isExactIsrc = false) {
  if (!ttml || typeof ttml !== 'string' || !ttml.includes('<tt')) return null;
  const pMatches = ttml.match(/<p\b[^>]*>/gi) || [];
  const lineCount = pMatches.length;
  // Reject 1-2 line Apple Music "Track by Track Commentary" spoken tracks
  if (lineCount < 3) return null;

  const spanMatches = ttml.match(/<span\b[^>]*\bbegin=/gi) || [];
  const spanCount = spanMatches.length;
  const hasWordSync = spanCount >= Math.max(8, lineCount * 2);
  const subwordMatches = ttml.match(/<\/span><span\b[^>]*\bbegin=/gi) || [];
  const hasSubword = subwordMatches.length >= 6;
  const hasBg = /ttm:role=["']x-bg["']/i.test(ttml);
  const agentSet = new Set();
  const agentRe = /ttm:agent=["'](v[1-9]\d?)["']/gi;
  let am;
  while ((am = agentRe.exec(ttml)) !== null) agentSet.add(am[1].toLowerCase());
  const hasDuet = agentSet.size >= 2;
  const hasTranslations = /<translations\b/i.test(ttml);

  // Duration sanity check using <body dur="..."> or last <p end="...">
  if (expectedDurationSec > 25) {
    const durAttr = ttml.match(/<body\b[^>]*\bdur=["']([^"']+)["']/i);
    const bodyDur = durAttr ? parseWorkerTtmlTimeSec(durAttr[1]) : 0;
    if (bodyDur > 15 && Math.abs(bodyDur - expectedDurationSec) > (isExactIsrc ? 10 : 6.5)) {
      return null;
    }
    const endMatches = ttml.match(/<p\b[^>]*\bend=["']([^"']+)["']/gi);
    if (endMatches && endMatches.length > 0) {
      const lastEndAttr = endMatches[endMatches.length - 1].match(/\bend=["']([^"']+)["']/i);
      const lastEnd = lastEndAttr ? parseWorkerTtmlTimeSec(lastEndAttr[1]) : 0;
      if (lastEnd > 0 && lastEnd < expectedDurationSec * 0.45) {
        return null;
      }
    }
  }

  let score = hasWordSync ? 72 : 24;
  if (isExactIsrc) score += 26;
  if (hasSubword) score += 20;
  if (hasBg) score += 14;
  if (hasDuet) score += 10;
  if (hasTranslations) score += 4;
  if (provider === 'lrc.red' || provider === 'betterlyrics' || provider === 'paxsenix') score += 10;

  return {
    provider,
    format: 'ttml',
    payload: ttml,
    richnessScore: score,
    hasWordSync,
    hasBgVocals: hasBg,
    hasDuet,
    lineCount
  };
}

function inspectLyricsPlusCandidate(lpData, expectedDurationSec, playingTitle, playingArtist) {
  if (!lpData || !Array.isArray(lpData.lyrics) || lpData.lyrics.length < 3) return null;
  const meta = lpData.metadata || {};
  const metaTitle = String(meta.title || '').toLowerCase();
  const metaArtist = String(meta.artist || '').toLowerCase();
  const metaAlbum = String(meta.album || '').toLowerCase();
  const metaSource = String(meta.source || '').toLowerCase();
  const playTitleLow = String(playingTitle || '').toLowerCase();
  const firstText = String((lpData.lyrics[0] && lpData.lyrics[0].text) || '').toLowerCase();

  // Reject Apple Music spoken "Track by Track Commentary"
  if (metaAlbum.includes('commentary') || (metaTitle.includes(' on ') && !playTitleLow.includes(' on '))) {
    return null;
  }
  const isPlayingMix = /mix|remix|edit/i.test(playTitleLow);
  if (!isPlayingMix && /mixed|dj mix|radio edit/i.test(metaTitle)) return null;
  const isPlayingDemo = /\bdemo\b/i.test(playTitleLow);
  if (!isPlayingDemo && (/(?:\b|[\(（])demo(?:[\)）]|\b)/i.test(metaTitle) || /(?:\b|[\(（])demo(?:[\)）]|\b)/i.test(firstText))) {
    return null;
  }

  if (metaArtist && playingArtist) {
    const wantTokens = normalizeLyricsKeyPart(playingArtist).split(/\s+/).filter((t) => t.length >= 2);
    const gotNorm = normalizeLyricsKeyPart(metaArtist);
    if (wantTokens.length > 0 && gotNorm && !wantTokens.some((t) => gotNorm.includes(t))) {
      return null;
    }
  }

  const metaDur = parseWorkerMetaDurationSec(meta.totalDuration);
  if (expectedDurationSec > 20 && metaDur > 15 && Math.abs(metaDur - expectedDurationSec) > 5.5) {
    return null;
  }

  const lines = lpData.lyrics;
  const hasWordSync = lines.some((l) => Array.isArray(l && l.syllabus) && l.syllabus.length > 0);
  if (!hasWordSync) return null;

  // Reject suspicious QQ Music anonymous returns with tiny line count or too-early end
  const isTrustedMeta = metaSource.includes('apple') || metaSource.includes('lrc.red') || metaSource.includes('musixmatch') || metaSource.includes('spotify');
  if (!isTrustedMeta && !metaTitle && lines.length < 6) return null;

  const lastLine = lines[lines.length - 1];
  const lastEndSec = ((lastLine.time || 0) + (lastLine.duration || 0)) / 1000;
  if (expectedDurationSec > 30 && lastEndSec > 0 && lastEndSec < expectedDurationSec * 0.55) {
    return null;
  }

  let bgCount = 0;
  let subwordCount = 0;
  const singers = new Set();
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l && l.element && l.element.singer && /^v[1-9]\d?$/i.test(l.element.singer)) {
      singers.add(l.element.singer.toLowerCase());
    }
    const syls = Array.isArray(l && l.syllabus) ? l.syllabus : [];
    for (let s = 0; s < syls.length; s++) {
      if (syls[s] && syls[s].isBackground) bgCount++;
      const tx = String((syls[s] && syls[s].text) || '');
      if (tx && !/\s$/.test(tx) && s < syls.length - 1) subwordCount++;
    }
  }
  const hasBg = bgCount > 0;
  const hasDuet = singers.size >= 2;
  const hasSubword = subwordCount >= 10;

  let score = 62;
  if (isTrustedMeta) score += 16;
  if (hasSubword) score += 16;
  if (hasBg) score += 14;
  if (hasDuet) score += 10;

  return {
    provider: `lyricsplus:${meta.source || 'auto'}`,
    format: 'lp-json',
    payload: JSON.stringify(lpData),
    richnessScore: score,
    hasWordSync: true,
    hasBgVocals: hasBg,
    hasDuet,
    lineCount: lines.length
  };
}

function inspectPaxsenixCandidate(pxData, expectedDurationSec) {
  if (!pxData || typeof pxData !== 'object') return null;
  // Prefer official raw TTML when Paxsenix includes it (unified Apple TTML parser!)
  if (typeof pxData.ttmlContent === 'string' && pxData.ttmlContent.includes('<tt')) {
    const ttmlCand = inspectTtmlCandidate(pxData.ttmlContent, 'paxsenix', expectedDurationSec, false);
    if (ttmlCand) return ttmlCand;
  }
  const cont = Array.isArray(pxData.content) ? pxData.content : [];
  if (cont.length < 3) return null;
  const hasWordSync = cont.some((c) => Array.isArray(c && c.text) && c.text.length > 0);
  if (!hasWordSync) return null;

  let hasBg = false;
  let subword = 0;
  const agents = new Set();
  for (let i = 0; i < cont.length; i++) {
    const c = cont[i];
    if (!c) continue;
    if (c.background || (Array.isArray(c.backgroundText) && c.backgroundText.length > 0)) hasBg = true;
    if (c.agent && /^v[1-9]\d?$/i.test(c.agent)) agents.add(c.agent.toLowerCase());
    if (Array.isArray(c.text)) {
      for (let j = 0; j < c.text.length; j++) {
        if (c.text[j] && c.text[j].part) subword++;
        if (c.text[j] && c.text[j].background) hasBg = true;
      }
    }
  }
  const hasDuet = agents.size >= 2;
  const compact = {
    type: pxData.type || 'Syllable',
    content: cont
  };
  let score = 74;
  if (subword >= 6) score += 18;
  if (hasBg) score += 14;
  if (hasDuet) score += 10;

  return {
    provider: 'paxsenix',
    format: 'paxsenix-json',
    payload: JSON.stringify(compact),
    richnessScore: score,
    hasWordSync: true,
    hasBgVocals: hasBg,
    hasDuet,
    lineCount: cont.length
  };
}

async function fetchLrcRedByIsrc(isrc, expectedDurationSec) {
  const cleanIsrc = String(isrc || '').trim().toUpperCase();
  if (!/^[A-Z]{2}[A-Z0-9]{10}$/.test(cleanIsrc)) return null;
  try {
    const res = await fetchWithTimeout(`https://lrc.red/s/${encodeURIComponent(cleanIsrc)}.ttml`, {
      headers: { 'User-Agent': LYRICS_UA, 'Accept': 'application/xml,text/xml,*/*' }
    }, 2200);
    if (!res.ok) return null;
    const ttml = await res.text();
    return inspectTtmlCandidate(ttml, 'lrc.red', expectedDurationSec, true);
  } catch (_) {
    return null;
  }
}

async function fetchBetterLyricsTtml({ title, artist, album, durationSec }) {
  try {
    const qs = new URLSearchParams({ s: title, a: artist });
    if (album) qs.set('al', album);
    if (durationSec > 0) qs.set('d', String(Math.round(durationSec)));
    const res = await fetchWithTimeout(`https://api.betterlyrics.org/getLyrics?${qs.toString()}`, {
      headers: { 'User-Agent': LYRICS_UA, 'Accept': 'application/json' }
    }, 2500);
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data.ttml !== 'string') return null;
    return inspectTtmlCandidate(data.ttml, 'betterlyrics', durationSec, false);
  } catch (_) {
    return null;
  }
}

async function fetchPaxsenixAppleLyrics({ title, artist, durationSec }) {
  try {
    const searchUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(`${title} ${artist}`)}&entity=song&limit=6`;
    const itRes = await fetchWithTimeout(searchUrl, { headers: { 'User-Agent': LYRICS_UA } }, 1800);
    if (!itRes.ok) return null;
    const itData = await itRes.json();
    const results = Array.isArray(itData && itData.results) ? itData.results : [];
    if (results.length === 0) return null;

    const wantArtistTokens = normalizeLyricsKeyPart(artist).split(/\s+/).filter((t) => t.length >= 2);
    const wantTitleNorm = normalizeLyricsKeyPart(title);
    let best = null;
    let bestScore = -999;
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (!r || !r.trackId) continue;
      const rDur = (r.trackTimeMillis || 0) / 1000;
      const durDiff = durationSec > 0 && rDur > 0 ? Math.abs(rDur - durationSec) : 0;
      if (durationSec > 0 && durDiff > 5.0) continue;
      const rArt = normalizeLyricsKeyPart(r.artistName || '');
      const rTit = normalizeLyricsKeyPart(r.trackName || '');
      if (wantArtistTokens.length > 0 && !wantArtistTokens.some((t) => rArt.includes(t))) continue;
      if (wantTitleNorm && !rTit.includes(wantTitleNorm) && !wantTitleNorm.includes(rTit)) continue;
      const sc = 10 - durDiff;
      if (sc > bestScore) {
        bestScore = sc;
        best = r;
      }
    }
    if (!best) return null;

    const pxRes = await fetchWithTimeout(`https://lyrics.paxsenix.org/apple-music/lyrics?id=${encodeURIComponent(String(best.trackId))}`, {
      headers: { 'User-Agent': LYRICS_UA, 'Accept': 'application/json' }
    }, 2600);
    if (!pxRes.ok) return null;
    const pxData = await pxRes.json();
    return inspectPaxsenixCandidate(pxData, durationSec);
  } catch (_) {
    return null;
  }
}

async function fetchLyricsPlusUpstream({ title, artist, album, durationSec }) {
  try {
    const qs = new URLSearchParams({ title, artist });
    if (album) qs.set('album', album);
    if (durationSec > 0) qs.set('duration', String(Math.round(durationSec)));
    const res = await fetchWithTimeout(`https://lyricsplus.binimum.org/v2/lyrics/get?${qs.toString()}`, {
      headers: { 'User-Agent': LYRICS_UA, 'Accept': 'application/json' }
    }, 2600);
    if (!res.ok) return null;
    const data = await res.json();
    return inspectLyricsPlusCandidate(data, durationSec, title, artist);
  } catch (_) {
    return null;
  }
}

async function resolveEnrichedLyricsUpstream({ isrc, title, artist, album, durationSec }) {
  // Stage A (fast, ~200ms): exact ISRC lrc.red TTML + BetterLyrics TTML in parallel
  const stageATasks = [fetchBetterLyricsTtml({ title, artist, album, durationSec })];
  if (isrc) stageATasks.unshift(fetchLrcRedByIsrc(isrc, durationSec));
  const stageAResults = (await Promise.all(stageATasks)).filter(Boolean);
  stageAResults.sort((a, b) => b.richnessScore - a.richnessScore);

  // Fast exit: if Stage A already got a rich Apple Music word/syllable TTML, return immediately (~200ms!)
  if (stageAResults.length > 0 && stageAResults[0].hasWordSync && stageAResults[0].richnessScore >= 82) {
    return stageAResults[0];
  }

  // Stage B (fallback / enrichment): Paxsenix Apple Music + LyricsPlus in parallel
  const stageBResults = (await Promise.all([
    fetchPaxsenixAppleLyrics({ title, artist, durationSec }),
    fetchLyricsPlusUpstream({ title, artist, album, durationSec })
  ])).filter(Boolean);

  const all = [...stageAResults, ...stageBResults];
  if (all.length === 0) return null;
  all.sort((a, b) => b.richnessScore - a.richnessScore);
  return all[0];
}

async function handleLyricsGetRequest(request, env, ctx, reqUrl, corsHeaders, allowedOrigin) {
  const spotifyId = (reqUrl.searchParams.get('spotifyId') || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 32);
  const isrc = (reqUrl.searchParams.get('isrc') || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 16);
  const title = (reqUrl.searchParams.get('title') || '').trim().slice(0, 180);
  const artist = (reqUrl.searchParams.get('artist') || '').trim().slice(0, 140);
  const album = (reqUrl.searchParams.get('album') || '').trim().slice(0, 160);
  const durationSec = Math.max(0, Math.min(7200, Math.round(Number(reqUrl.searchParams.get('duration')) || 0)));
  const forceRefresh = reqUrl.searchParams.get('force') === '1';

  const trackKey = buildLyricsTrackKey(artist, title) || (spotifyId ? `sp:${spotifyId}` : (isrc ? `isrc:${isrc}` : ''));
  if (!trackKey) {
    return new Response(JSON.stringify({ ok: false, found: false, error: 'Missing title/artist or spotifyId' }), {
      status: 400,
      headers: corsHeaders
    });
  }

  const cache = caches.default;
  const edgeCacheUrl = new URL(reqUrl.origin);
  edgeCacheUrl.pathname = '/__cache/lyrics';
  edgeCacheUrl.searchParams.set('v', LYRICS_EDGE_SCHEMA_VER);
  edgeCacheUrl.searchParams.set('k', spotifyId || isrc || trackKey);
  const edgeCacheKey = new Request(edgeCacheUrl.toString(), { method: 'GET' });

  // Layer 1: Cloudflare Edge Cache (~20ms)
  if (!forceRefresh) {
    const edgeHit = await cache.match(edgeCacheKey);
    if (edgeHit) return respondWithCached(edgeHit, allowedOrigin, 'EDGE-HIT');
  }

  // Layer 2: Cloudflare D1 persistent SQLite database (env.LYRICS_DB or env.DB)
  const db = getLyricsD1(env);
  if (db && !forceRefresh) {
    try {
      const schemaOk = await ensureLyricsD1Schema(db);
      if (schemaOk) {
        const row = await db.prepare(
          `SELECT * FROM lyrics_cache
           WHERE (spotify_id = ?1 AND ?1 != '')
              OR (isrc = ?2 AND ?2 != '')
              OR track_key = ?3
           ORDER BY is_custom DESC, richness_score DESC
           LIMIT 1`
        ).bind(spotifyId, isrc, trackKey).first();

        if (row && row.payload) {
          const ageMs = Date.now() - (Number(row.updated_at) || 0);
          const isFresh = Boolean(row.is_custom)
            || (row.has_word_sync ? ageMs < LYRICS_D1_RICH_TTL_MS : ageMs < LYRICS_D1_LINE_TTL_MS);

          if (isFresh) {
            // Backfill spotify_id / isrc if newly learned
            if ((spotifyId && !row.spotify_id) || (isrc && !row.isrc)) {
              ctx.waitUntil(
                db.prepare(
                  `UPDATE lyrics_cache
                   SET spotify_id = CASE WHEN spotify_id = '' OR spotify_id IS NULL THEN ?1 ELSE spotify_id END,
                       isrc = CASE WHEN isrc = '' OR isrc IS NULL THEN ?2 ELSE isrc END
                   WHERE track_key = ?3`
                ).bind(spotifyId, isrc, row.track_key).run().catch(() => { })
              );
            }
            const body = JSON.stringify({
              ok: true,
              found: true,
              version: WORKER_VERSION,
              source: 'd1',
              provider: row.provider || 'd1',
              format: row.format || 'ttml',
              richnessScore: Number(row.richness_score) || 0,
              hasWordSync: Boolean(row.has_word_sync),
              hasBgVocals: Boolean(row.has_bg_vocals),
              hasDuet: Boolean(row.has_duet),
              offsetMs: Number(row.offset_ms) || 0,
              isCustom: Boolean(row.is_custom),
              payload: row.payload
            });
            const edgeTtl = row.has_word_sync ? 604800 : 86400;
            const resp = new Response(body, {
              status: 200,
              headers: {
                ...corsHeaders,
                'Cache-Control': `public, max-age=${edgeTtl}`,
                'X-Worker-Cache': 'D1-HIT'
              }
            });
            ctx.waitUntil(cache.put(edgeCacheKey, resp.clone()));
            return resp;
          }
        }
      }
    } catch (err) {
      console.warn('[D1 lyrics read]', err && err.message ? err.message : err);
    }
  } else if (!db && !forceRefresh && env && env.LYRICS_CACHE && typeof env.LYRICS_CACHE.get === 'function') {
    // Fallback persistent layer: KV if D1 is not bound yet
    try {
      const kvRaw = await env.LYRICS_CACHE.get(`lyr:v${LYRICS_EDGE_SCHEMA_VER}:${spotifyId || trackKey}`);
      if (kvRaw) {
        const resp = new Response(kvRaw, {
          status: 200,
          headers: {
            ...corsHeaders,
            'Cache-Control': 'public, max-age=604800',
            'X-Worker-Cache': 'KV-HIT'
          }
        });
        ctx.waitUntil(cache.put(edgeCacheKey, resp.clone()));
        return resp;
      }
    } catch (_) { }
  }

  // Layer 3: Enriched multi-provider upstream race
  const best = await resolveEnrichedLyricsUpstream({ isrc, title, artist, album, durationSec });
  if (!best) {
    const missResp = new Response(JSON.stringify({ ok: true, found: false, version: WORKER_VERSION }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Cache-Control': 'public, max-age=1800',
        'X-Worker-Cache': 'MISS'
      }
    });
    ctx.waitUntil(cache.put(edgeCacheKey, missResp.clone()));
    return missResp;
  }

  const nowMs = Date.now();
  const responseBody = JSON.stringify({
    ok: true,
    found: true,
    version: WORKER_VERSION,
    source: 'upstream',
    provider: best.provider,
    format: best.format,
    richnessScore: best.richnessScore,
    hasWordSync: best.hasWordSync,
    hasBgVocals: best.hasBgVocals,
    hasDuet: best.hasDuet,
    offsetMs: 0,
    isCustom: false,
    payload: best.payload
  });

  // Persist to D1 (never overwrites custom user entries or higher-richness rows)
  if (db) {
    ctx.waitUntil((async () => {
      try {
        const schemaOk = await ensureLyricsD1Schema(db);
        if (!schemaOk) return;
        await db.prepare(
          `INSERT INTO lyrics_cache (
            track_key, spotify_id, isrc, title, artist, album, duration_sec,
            provider, format, richness_score, has_word_sync, has_bg_vocals, has_duet,
            offset_ms, is_custom, payload, updated_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 0, 0, ?14, ?15)
          ON CONFLICT(track_key) DO UPDATE SET
            spotify_id = CASE WHEN excluded.spotify_id != '' THEN excluded.spotify_id ELSE lyrics_cache.spotify_id END,
            isrc = CASE WHEN excluded.isrc != '' THEN excluded.isrc ELSE lyrics_cache.isrc END,
            album = CASE WHEN excluded.album != '' THEN excluded.album ELSE lyrics_cache.album END,
            duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE lyrics_cache.duration_sec END,
            provider = excluded.provider,
            format = excluded.format,
            richness_score = excluded.richness_score,
            has_word_sync = excluded.has_word_sync,
            has_bg_vocals = excluded.has_bg_vocals,
            has_duet = excluded.has_duet,
            payload = excluded.payload,
            updated_at = excluded.updated_at
          WHERE lyrics_cache.is_custom = 0
            AND (?16 = 1 OR excluded.richness_score >= lyrics_cache.richness_score)`
        ).bind(
          trackKey, spotifyId, isrc, title, artist, album, durationSec,
          best.provider, best.format, best.richnessScore,
          best.hasWordSync ? 1 : 0, best.hasBgVocals ? 1 : 0, best.hasDuet ? 1 : 0,
          best.payload, nowMs, forceRefresh ? 1 : 0
        ).run();
      } catch (err) {
        console.warn('[D1 lyrics write]', err && err.message ? err.message : err);
      }
    })());
  } else if (env && env.LYRICS_CACHE && typeof env.LYRICS_CACHE.put === 'function') {
    ctx.waitUntil(
      env.LYRICS_CACHE.put(`lyr:v${LYRICS_EDGE_SCHEMA_VER}:${spotifyId || trackKey}`, responseBody, {
        expirationTtl: LYRICS_KV_FALLBACK_TTL_SEC
      }).catch(() => { })
    );
  }

  const edgeTtl = best.hasWordSync ? 604800 : 86400;
  const resp = new Response(responseBody, {
    status: 200,
    headers: {
      ...corsHeaders,
      'Cache-Control': `public, max-age=${edgeTtl}`,
      'X-Worker-Cache': db ? 'D1-STORED' : 'EDGE-STORED'
    }
  });
  ctx.waitUntil(cache.put(edgeCacheKey, resp.clone()));
  return resp;
}

async function handleLyricsOffsetUpdate(request, env, ctx, reqUrl, corsHeaders) {
  const db = getLyricsD1(env);
  if (!db) {
    return new Response(JSON.stringify({ ok: false, error: 'LYRICS_DB (D1) binding not configured' }), {
      status: 503,
      headers: corsHeaders
    });
  }
  let body;
  try {
    body = await request.json();
  } catch (_) {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), { status: 400, headers: corsHeaders });
  }
  const spotifyId = String((body && body.spotifyId) || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 32);
  const isrc = String((body && body.isrc) || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 16);
  const title = String((body && body.title) || '').trim().slice(0, 180);
  const artist = String((body && body.artist) || '').trim().slice(0, 140);
  const offsetMs = Math.max(-10000, Math.min(10000, Math.round(Number(body && body.offsetMs) || 0)));
  const trackKey = buildLyricsTrackKey(artist, title) || (spotifyId ? `sp:${spotifyId}` : '');
  if (!trackKey && !spotifyId) {
    return new Response(JSON.stringify({ ok: false, error: 'Missing track identifier' }), { status: 400, headers: corsHeaders });
  }

  try {
    await ensureLyricsD1Schema(db);
    await db.prepare(
      `UPDATE lyrics_cache
       SET offset_ms = ?1, updated_at = ?2
       WHERE (spotify_id = ?3 AND ?3 != '')
          OR (isrc = ?4 AND ?4 != '')
          OR track_key = ?5`
    ).bind(offsetMs, Date.now(), spotifyId, isrc, trackKey).run();

    // Invalidate Edge cache so next GET sees the new offset immediately
    const edgeCacheUrl = new URL(reqUrl.origin);
    edgeCacheUrl.pathname = '/__cache/lyrics';
    edgeCacheUrl.searchParams.set('v', LYRICS_EDGE_SCHEMA_VER);
    edgeCacheUrl.searchParams.set('k', spotifyId || isrc || trackKey);
    ctx.waitUntil(caches.default.delete(new Request(edgeCacheUrl.toString(), { method: 'GET' })).catch(() => { }));

    return new Response(JSON.stringify({ ok: true, offsetMs }), { status: 200, headers: corsHeaders });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: String((err && err.message) || err) }), {
      status: 500,
      headers: corsHeaders
    });
  }
}

// ---------------------------------------------------------------------------
// CLOUDFLARE WORKER ENTRYPOINT
// ---------------------------------------------------------------------------
function respondWithCached(cached, allowedOrigin, cacheHeaderVal) {
  const headers = new Headers(cached.headers);
  headers.set('Access-Control-Allow-Origin', allowedOrigin);
  headers.set('Vary', 'Origin');
  if (cacheHeaderVal) headers.set('X-Worker-Cache', cacheHeaderVal);
  return new Response(cached.body, { status: cached.status, headers });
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
    const cleanPath = reqUrl.pathname.replace(/\/+$/, '');

    // Route 0: Protected Gemini Flash-Lite Lyrics Translation (POST /translate)
    if (request.method === 'POST' && cleanPath === '/translate') {
      return handleTranslateRequest(request, env, ctx, corsHeaders, allowedOrigin);
    }

    // Route 0A: Enriched Synced Lyrics with D1 + Edge Cache (GET /lyrics, POST /lyrics/offset)
    if (request.method === 'GET' && cleanPath === '/lyrics') {
      return handleLyricsGetRequest(request, env, ctx, reqUrl, corsHeaders, allowedOrigin);
    }
    if (request.method === 'POST' && cleanPath === '/lyrics/offset') {
      return handleLyricsOffsetUpdate(request, env, ctx, reqUrl, corsHeaders);
    }

    // Route 0B: Private Ephemeral Diagnostic Logs (POST /logs, GET/DELETE /logs/:id?k=...)
    if (request.method === 'POST' && cleanPath === '/logs') {
      return handleDiagLogUpload(request, env, reqUrl, corsHeaders);
    }
    if ((request.method === 'GET' || request.method === 'DELETE') && cleanPath.startsWith('/logs/')) {
      const logId = cleanPath.slice('/logs/'.length);
      return handleDiagLogReadOrDelete(request, env, reqUrl, logId, corsHeaders);
    }
    if (cleanPath === '/logs') {
      return new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' } });
    }

    // Route 0C: Lyrics-to-Song Search (GET /lyrics-search?q=... — Genius + Gemini Flash-Lite fallback, 7d Edge cache)
    if (request.method === 'GET' && cleanPath === '/lyrics-search') {
      return handleLyricsSearchRequest(request, env, ctx, reqUrl, corsHeaders, allowedOrigin);
    }

    const cache = caches.default;
    const resolveMode = (reqUrl.searchParams.get('resolve') || '').trim().toLowerCase();
    const lang = sanitizeAppleLang(reqUrl.searchParams.get('lang'));

    // Route 1A: Unified Single-Request Album Resolver (GET /?resolve=album&artist=...&album=...&upc=...&lang=...)
    if (resolveMode === 'album') {
      const artist = (reqUrl.searchParams.get('artist') || '').trim().slice(0, 140);
      const album = (reqUrl.searchParams.get('album') || '').trim().slice(0, 160);
      const upc = (reqUrl.searchParams.get('upc') || '').replace(/[^0-9]/g, '').slice(0, 20);

      if (!album && !upc) {
        return new Response(JSON.stringify({ ok: false, error: 'Missing album or upc parameter' }), {
          status: 400,
          headers: corsHeaders
        });
      }

      const cacheKeyUrl = new URL(reqUrl.origin);
      cacheKeyUrl.pathname = '/__cache/resolve-album';
      cacheKeyUrl.searchParams.set('v', CACHE_SCHEMA_VER);
      cacheKeyUrl.searchParams.set('l', lang.toLowerCase());
      if (upc) {
        cacheKeyUrl.searchParams.set('upc', upc);
      } else {
        cacheKeyUrl.searchParams.set('a', normalizeCacheToken(artist));
        cacheKeyUrl.searchParams.set('b', normalizeCacheToken(album));
      }
      const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

      const cached = await cache.match(cacheKey);
      if (cached) return respondWithCached(cached, allowedOrigin, 'EDGE-HIT');

      try {
        const data = await resolveAlbumUnified({ artist, album, upc, lang });
        const cacheable = data._cacheable !== false;
        delete data._cacheable;
        const isRichHit = Boolean(data.hasMotion || data.editorialNote || data.colors || data.audioBadges);
        const maxAge = isRichHit ? 604800 : 3600; // 7 days rich hit, 1h confirmed miss
        const response = new Response(JSON.stringify(data), {
          status: 200,
          headers: {
            ...corsHeaders,
            'Cache-Control': cacheable ? `public, max-age=${maxAge}` : 'no-store',
            'X-Worker-Cache': cacheable ? 'MISS' : 'BYPASS'
          }
        });
        if (cacheable) {
          ctx.waitUntil(cache.put(cacheKey, response.clone()));
        }
        return response;
      } catch (err) {
        return new Response(
          JSON.stringify({ ok: false, version: WORKER_VERSION, found: false, hasMotion: false, error: String((err && err.message) || err) }),
          { status: 200, headers: corsHeaders }
        );
      }
    }

    // Route 1B: Unified Single-Request Artist Resolver (GET /?resolve=artist&name=...&lang=...)
    if (resolveMode === 'artist') {
      const name = (reqUrl.searchParams.get('name') || reqUrl.searchParams.get('artist') || '').trim().slice(0, 140);
      const normName = normalizeCacheToken(name);
      if (!normName) {
        return new Response(JSON.stringify({ ok: false, error: 'Missing name parameter' }), {
          status: 400,
          headers: corsHeaders
        });
      }

      const cacheKeyUrl = new URL(reqUrl.origin);
      cacheKeyUrl.pathname = '/__cache/resolve-artist';
      cacheKeyUrl.searchParams.set('v', CACHE_SCHEMA_VER);
      cacheKeyUrl.searchParams.set('l', lang.toLowerCase());
      cacheKeyUrl.searchParams.set('n', normName);
      const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

      const cached = await cache.match(cacheKey);
      if (cached) return respondWithCached(cached, allowedOrigin, 'EDGE-HIT');

      try {
        const data = await resolveArtistUnified({ name, lang });
        const cacheable = data._cacheable !== false;
        const logoOk = data._logoOk !== false;
        delete data._cacheable;
        delete data._logoOk;
        const isRichHit = Boolean(data.hasMotion || data.artistBio || data.logoUrl);
        // Si TheAudioDB falló transitoriamente (timeout/429), cachear solo 5 min en lugar de 7 días
        const maxAge = !logoOk ? 300 : (isRichHit ? 604800 : 3600);
        const response = new Response(JSON.stringify(data), {
          status: 200,
          headers: {
            ...corsHeaders,
            'Cache-Control': cacheable ? `public, max-age=${maxAge}` : 'no-store',
            'X-Worker-Cache': cacheable ? 'MISS' : 'BYPASS'
          }
        });
        if (cacheable) {
          ctx.waitUntil(cache.put(cacheKey, response.clone()));
        }
        return response;
      } catch (err) {
        return new Response(
          JSON.stringify({ ok: false, version: WORKER_VERSION, found: false, hasMotion: false, logoUrl: null, error: String((err && err.message) || err) }),
          { status: 200, headers: corsHeaders }
        );
      }
    }

    // Route 1C: Deezer Artist Graph (GET /?resolve=deezer-graph&artist=...)
    if (resolveMode === 'deezer-graph') {
      const artist = (reqUrl.searchParams.get('artist') || reqUrl.searchParams.get('name') || '').trim().slice(0, 140);
      const normArtist = normalizeCacheToken(artist);
      if (!normArtist) {
        return new Response(JSON.stringify({ ok: false, error: 'Missing artist parameter' }), {
          status: 400,
          headers: corsHeaders
        });
      }

      const cacheKeyUrl = new URL(reqUrl.origin);
      cacheKeyUrl.pathname = '/__cache/deezer-graph';
      cacheKeyUrl.searchParams.set('v', '1');
      cacheKeyUrl.searchParams.set('a', normArtist);
      const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

      const cached = await cache.match(cacheKey);
      if (cached) return respondWithCached(cached, allowedOrigin, 'EDGE-HIT');

      try {
        const data = await resolveDeezerGraph(artist);
        const cacheable = data._cacheable !== false;
        delete data._cacheable;
        const isHit = Boolean(data.found && (data.related.length > 0 || data.radio.length > 0));
        const maxAge = isHit ? DEEZER_CACHE_TTL_SEC : DEEZER_MISS_TTL_SEC;
        const response = new Response(JSON.stringify(data), {
          status: 200,
          headers: {
            ...corsHeaders,
            'Cache-Control': cacheable ? `public, max-age=${maxAge}` : 'no-store',
            'X-Worker-Cache': cacheable ? 'MISS' : 'BYPASS'
          }
        });
        if (cacheable) {
          ctx.waitUntil(cache.put(cacheKey, response.clone()));
        }
        return response;
      } catch (err) {
        return new Response(
          JSON.stringify({ ok: false, version: WORKER_VERSION, found: false, related: [], radio: [], top: [], error: String((err && err.message) || err) }),
          { status: 200, headers: corsHeaders }
        );
      }
    }

    // Route 2: Direct Transparent Artist Logo (TheAudioDB, 30-day Edge cache — backwards-compatible)
    const artistLogoParam = (reqUrl.searchParams.get('artistLogo') || '').trim();
    if (artistLogoParam) {
      const normArtist = normalizeCacheToken(artistLogoParam);
      const cacheKeyUrl = new URL(reqUrl.origin);
      cacheKeyUrl.searchParams.set('v', '5');
      cacheKeyUrl.searchParams.set('artistLogo', normArtist);
      const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

      const cached = await cache.match(cacheKey);
      if (cached) return respondWithCached(cached, allowedOrigin, 'EDGE-HIT');

      const data = await resolveArtistLogo(artistLogoParam);
      const maxAge = data.logoUrl ? 2592000 : 86400; // 30 days hit, 1 day miss
      const response = new Response(JSON.stringify(data), {
        status: 200,
        headers: { ...corsHeaders, 'Cache-Control': `public, max-age=${maxAge}`, 'X-Worker-Cache': 'MISS' }
      });
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    // Route 3: Direct Apple Music Album/Artist URL (backwards-compatible, upgraded with v6 parser)
    const targetUrl = (reqUrl.searchParams.get('url') || '').trim();
    if (!targetUrl) {
      return new Response(
        JSON.stringify({
          ok: true,
          version: WORKER_VERSION,
          endpoints: [
            '/?resolve=album&artist=Olivia+Rodrigo&album=GUTS&lang=es-MX',
            '/?resolve=artist&name=Olivia+Rodrigo&lang=es-MX',
            '/?resolve=deezer-graph&artist=Soda+Stereo',
            '/?url=https://music.apple.com/...&lang=es-MX',
            '/?artistLogo=Olivia+Rodrigo',
            'POST /translate'
          ]
        }),
        { status: 200, headers: corsHeaders }
      );
    }

    if (!isSafeAppleMusicUrl(targetUrl)) {
      return new Response(
        JSON.stringify({ error: 'Only https://music.apple.com/.../album/... or /artist/... URLs are allowed' }),
        { status: 400, headers: corsHeaders }
      );
    }

    const cleanTarget = targetUrl.split('?')[0];
    const cacheKeyUrl = new URL(reqUrl.origin);
    cacheKeyUrl.searchParams.set('v', CACHE_SCHEMA_VER);
    cacheKeyUrl.searchParams.set('l', lang.toLowerCase());
    cacheKeyUrl.searchParams.set('u', cleanTarget);
    const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

    const cached = await cache.match(cacheKey);
    if (cached) return respondWithCached(cached, allowedOrigin, 'EDGE-HIT');

    try {
      const data = await resolveFromAppleUrl(cleanTarget, lang);
      const response = new Response(JSON.stringify({ version: WORKER_VERSION, ...data }), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Cache-Control': (data.hasMotion || data.editorialNote || data.artistBio) ? 'public, max-age=604800' : 'public, max-age=3600',
          'X-Worker-Cache': 'MISS'
        }
      });
      if (data.found) {
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
      }
      return response;
    } catch (err) {
      return new Response(
        JSON.stringify({ version: WORKER_VERSION, found: false, hasMotion: false, error: String((err && err.message) || err) }),
        { status: 200, headers: corsHeaders }
      );
    }
  }
};
