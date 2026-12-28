/* ==========================================================================
   SERVICE: LRCLIB Synced Lyrics Client & Word-by-Word Karaoke Parser
   ========================================================================== */
'use strict';

// --------------------------------------------------------------------------
// 5. LRCLIB SYNCED LYRICS ENGINE (APPLE MUSIC WORD-BY-WORD KARAOKE)
// --------------------------------------------------------------------------
const ADLIB_REGEX = /^(ey|eh|yeah|yea|uh|oh|yah|hey|mmm|mm|ok|okay|wuh|wow|ha|no|yes|baby|yo|ya|ah|ajá|aja|dile|tra|brr|prr|pa|shh|uy|ay|olé|ole|uh-huh|uh-oh)$/i;

function estimateWordSyllables(cleanWord) {
  if (!cleanWord) return 1;
  const lower = cleanWord.toLowerCase();
  const vowelGroups = lower.match(/[aeiouáéíóúü]+/g);
  if (!vowelGroups) return Math.max(1, cleanWord.length * 0.45);
  let count = vowelGroups.length;
  // Silent trailing 'e' in common English words (e.g. "love", "time", "make")
  if (count > 1 && /[b-df-hj-np-tv-z]e$/.test(lower) && !/(le|re)$/.test(lower)) {
    count -= 0.35;
  }
  return Math.max(1, count);
}

const METADATA_CREDIT_LINE_REGEX = /^(?:作词|作曲|编曲|制作人|词|曲|演唱|歌手|混音|母带|录音|监制|出品|统筹|和声|吉他|贝斯|鼓|键盘|弦乐|Lyrics?\s*by|Composed\s*by|Produced\s*by|Written\s*by|Arranged\s*by)\s*[:：]/i;

function isFakeLyricMetadataLine(rawText, startSec, idx, trackTitle = '', artistName = '') {
  const s = (rawText || '').trim();
  if (!s) return true;
  if (METADATA_CREDIT_LINE_REGEX.test(s)) return true;

  // Catch QQ Music / NetEase fake "[00:00.00] Title (Explicit) - Artist (中文名)" header lines
  if (idx <= 2 && startSec <= 5.0 && /\s[-–—]\s/.test(s)) {
    const low = s.toLowerCase();
    const hasExplicitTag = /\((?:explicit|clean)\)/i.test(s);
    const hasCjkParen = /\([\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]{1,20}\)/.test(s);
    const tClean = (trackTitle || '').toLowerCase().replace(/\s*\(.*?\)\s*/g, '').trim();
    const aClean = (artistName || '').toLowerCase().split(',')[0].trim();
    const matchesTitleAndArtist = Boolean(tClean && aClean && low.includes(tClean) && low.includes(aClean));
    if (hasExplicitTag || hasCjkParen || matchesTitleAndArtist) {
      return true;
    }
  }
  return false;
}

function splitTrailingParenAdlibWords(words) {
  if (!Array.isArray(words) || words.length < 2) return null;
  const lastText = (words[words.length - 1].text || '').trim();
  if (!/\)[.,!?;:]*$/.test(lastText)) return null;

  let openIdx = -1;
  for (let i = words.length - 1; i >= 0; i--) {
    const t = (words[i].text || '').trim();
    if (i < words.length - 1 && t.includes(')')) return null;
    if (t.startsWith('(')) {
      openIdx = i;
      break;
    }
  }
  // Require at least 1 main word before the parenthesized ad-lib so full-line "(Ooh, yeah)" stays main
  if (openIdx <= 0) return null;

  const mainWords = words.slice(0, openIdx);
  const bgWords = words.slice(openIdx);
  if (mainWords.length === 0 || bgWords.length === 0) return null;
  return { mainWords, bgWords };
}

function splitTrailingParenText(rawText) {
  const s = (rawText || '').trim();
  if (!s || s.startsWith('(')) return null;
  const m = s.match(/^(.+?)\s+(\([^()]{1,70}\)[.,!?;:]*)$/);
  if (!m) return null;
  const mainText = m[1].trim();
  const bgText = m[2].trim();
  if (!mainText || !bgText) return null;
  return { mainText, bgText };
}

function groupSyllablesIntoWords(syllabusList) {
  const out = [];
  if (!Array.isArray(syllabusList) || syllabusList.length === 0) return out;
  let currentWordText = '';
  let currentWordStart = null;
  let currentWordEnd = null;
  let currentSyls = [];

  for (let s = 0; s < syllabusList.length; s++) {
    const syl = syllabusList[s];
    const sylStart = (syl.time || 0) / 1000;
    const sylDur = (syl.duration || 0) / 1000;
    const sylEnd = Math.max(sylStart + 0.04, sylStart + sylDur);
    const sylText = syl.text || '';

    if (currentWordStart === null) {
      currentWordStart = sylStart;
    }
    currentWordText += sylText;
    currentWordEnd = Math.max(currentWordEnd || 0, sylEnd);

    const trimmedSyl = sylText.replace(/^\s+|\s+$/g, '');
    if (trimmedSyl) {
      currentSyls.push({
        text: trimmedSyl,
        start: sylStart,
        end: sylEnd
      });
    }

    const endsWithSpace = /\s+$/.test(sylText);
    const isLastSyl = s === syllabusList.length - 1;

    if (endsWithSpace || isLastSyl) {
      const trimmed = currentWordText.trim();
      if (trimmed) {
        const entry = {
          text: trimmed,
          start: currentWordStart,
          end: Math.max(currentWordStart + 0.08, currentWordEnd)
        };
        if (currentSyls.length >= 2) {
          entry.syllables = currentSyls;
        }
        out.push(entry);
      }
      currentWordText = '';
      currentWordStart = null;
      currentWordEnd = null;
      currentSyls = [];
    }
  }
  return out;
}

function parseLrcToWordSync(lrcString, totalDuration, trackTitle = '', artistName = '') {
  const lines = lrcString.split('\n');
  const parsed = [];
  const timeRegex = /^\s*\[(\d+):(\d+(?:\.\d+)?)\](.*)/;
  const inlineWordRegex = /[<\[](?:\d+):(?:\d+(?:\.\d+)?)[>\]]/g;

  lines.forEach(raw => {
    const m = raw.match(timeRegex);
    if (m) {
      const mins = parseInt(m[1], 10);
      const secs = parseFloat(m[2]);
      const timestamp = mins * 60 + secs;
      let text = m[3].trim();
      // Strip dual-language translation tags (e.g. "Original line ^ English translation")
      if (text.includes('^')) {
        text = text.split('^')[0].trim();
      }
      // Clean inline enhanced-LRC tags if present
      if (inlineWordRegex.test(text)) {
        text = text.replace(inlineWordRegex, ' ').replace(/\s+/g, ' ').trim();
      }
      if (text) {
        if (isFakeLyricMetadataLine(text, timestamp, parsed.length, trackTitle, artistName)) {
          return;
        }
        const split = splitTrailingParenText(text);
        if (split) {
          parsed.push({ start: timestamp, text: split.mainText, bgText: split.bgText, explicitEnd: null });
        } else {
          parsed.push({ start: timestamp, text, bgText: '', explicitEnd: null });
        }
      } else if (parsed.length > 0 && parsed[parsed.length - 1].explicitEnd === null) {
        // Blank timestamped line in LRC marks the exact end of the previous vocal line
        parsed[parsed.length - 1].explicitEnd = timestamp;
      }
    }
  });

  if (parsed.length === 0) return null;

  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    const nextStart = i < parsed.length - 1 ? parsed[i + 1].start : (totalDuration || item.start + 5);
    const gap = Math.max(0.2, nextStart - item.start);

    // Clean text to analyze whether this line is an ad-lib or an ongoing verse
    const cleanOnlyLetters = item.text.replace(/[\(\)\[\]¡!¿?.,;:]/g, '').trim();
    const words = cleanOnlyLetters.split(/\s+/).filter(Boolean);
    const isParenthesized = /^\(.*\)$/.test(item.text.trim());
    const isSingleShortWord = words.length === 1 && (words[0].length <= 4 || ADLIB_REGEX.test(words[0]));
    const isAdlibLine = isSingleShortWord || (words.length <= 2 && ADLIB_REGEX.test(words[0])) || (isParenthesized && words.length <= 3);

    let naturalDur;
    if (isAdlibLine) {
      // Short ad-libs and interjections (e.g. "Ey", "Yeah", "Uh", "(Dile)"):
      // Keep snappy (0.30s - 0.52s) so they never crawl in slow motion across 3s of silence
      naturalDur = Math.min(gap - 0.08, words.length === 1 ? 0.36 : 0.54);
      naturalDur = Math.max(0.26, naturalDur);
    } else {
      // Normal singing lines:
      // In vocal tracks, lines with gap <= 4.2s flow directly into each other.
      // Fill the vocal bridge leaving only a gentle 0.12s breath before nextStart,
      // preventing lines from ending prematurely while the singer is still holding notes!
      if (gap <= 4.2) {
        naturalDur = Math.max(0.6, gap - 0.12);
      } else {
        // True instrumental interlude / solo gap (> 4.2s):
        // Calculate singing phrase from syllables and phrase-ending hold, then cut cleanly
        // so the remaining time triggers the Apple Music 3-dot interlude (• • •)
        const totalSyllables = words.reduce((acc, w) => acc + estimateWordSyllables(w), 0);
        const estimatedSingingTime = totalSyllables * 0.30 + words.length * 0.16 + 0.70;
        naturalDur = Math.min(gap - 0.30, Math.min(5.8, Math.max(1.5, estimatedSingingTime)));
      }
    }

    const rawEnd = item.explicitEnd !== null
      ? Math.min(nextStart, item.explicitEnd)
      : (item.start + naturalDur);

    item.end = Math.max(item.start + 0.25, Math.min(nextStart - 0.06, rawEnd));
    item.lineEnd = nextStart;
    item.isAdlib = isAdlibLine;
  }
  return parsed;
}

function parseMetaDurationSec(str) {
  if (!str) return 0;
  const m = String(str).match(/(?:(\d+):)?(\d+(?:\.\d+)?)/);
  if (!m) return 0;
  if (m[1]) return parseInt(m[1], 10) * 60 + parseFloat(m[2]);
  return parseFloat(m[2]) || 0;
}

function parseLyricsPlusWordSync(lyricsData, expectedDurationSec, cleanTrackTitle, cleanArtistName = '') {
  if (!lyricsData || !Array.isArray(lyricsData.lyrics) || lyricsData.lyrics.length === 0) {
    return null;
  }

  // 1. Strict Version, Mix & Untrusted Source Validation:
  // If the playing track is NOT a mix/demo/edit, reject mismatched mixes or untrusted QQ Music/NetEase fuzzy fallbacks
  const meta = lyricsData.metadata || {};
  const metaTitle = (meta.title || '').toLowerCase();
  const metaArtist = (meta.artist || '').toLowerCase();
  const metaSource = (meta.source || '').toLowerCase();
  const playingTitle = (cleanTrackTitle || '').toLowerCase();
  const firstLineText = (lyricsData.lyrics[0] && lyricsData.lyrics[0].text ? String(lyricsData.lyrics[0].text) : '').toLowerCase();

  const isPlayingMix = playingTitle.includes('mix') || playingTitle.includes('remix') || playingTitle.includes('edit');
  const isResultMix = metaTitle.includes('mixed') || metaTitle.includes('dj mix') || metaTitle.includes('radio edit');
  if (!isPlayingMix && isResultMix) {
    lyrLog(`lyricsplus dropped: track is mixed/edit ("${meta.title}") but playing studio track`);
    return null;
  }

  const isPlayingDemo = /\bdemo\b/i.test(playingTitle);
  const isResultDemo = /(?:\b|[\(（])demo(?:[\)）]|\b)/i.test(metaTitle) || /(?:\b|[\(（])demo(?:[\)）]|\b)/i.test(firstLineText);
  if (!isPlayingDemo && isResultDemo) {
    lyrLog(`lyricsplus dropped: result is a Demo ("${meta.title || firstLineText}") for non-demo track`);
    return null;
  }

  // Reject anonymous third-party fuzzy fallbacks (e.g. QQ Music returning an unrelated song with no title/artist/duration metadata)
  const isAnonymousFallback = !metaTitle && !metaArtist && !meta.totalDuration;
  const isTrustedSource = metaSource.includes('apple') || metaSource.includes('musixmatch') || metaSource.includes('spotify');
  if (isAnonymousFallback && !isTrustedSource) {
    lyrLog(`lyricsplus dropped: unverified anonymous fallback from source="${meta.source || 'unknown'}"`);
    return null;
  }

  // If LyricsPlus returned an explicit artist, ensure at least one meaningful token overlaps with the playing artist
  if (metaArtist && cleanArtistName) {
    const normStr = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim();
    const wantTokens = normStr(cleanArtistName).split(/\s+/).filter(t => t.length >= 2);
    const gotNorm = normStr(metaArtist);
    if (wantTokens.length > 0 && gotNorm && !wantTokens.some(t => gotNorm.includes(t))) {
      lyrLog(`lyricsplus dropped: artist mismatch (lp="${meta.artist}" vs playing="${cleanArtistName}")`);
      return null;
    }
  }

  // 2. Strict Duration Validation:
  // Compare expectedDurationSec (from Spotify) with totalDuration reported by LyricsPlus
  const metaDur = parseMetaDurationSec(meta.totalDuration);
  if (expectedDurationSec && expectedDurationSec > 0 && metaDur > 0) {
    const diff = Math.abs(metaDur - expectedDurationSec);
    if (diff > 4.5) {
      lyrLog(`lyricsplus dropped: duration mismatch (lp=${metaDur.toFixed(1)}s vs spotify=${expectedDurationSec}s, diff=${diff.toFixed(1)}s)`);
      return null;
    }
  }

  const lines = lyricsData.lyrics;
  const hasWordSync = lines.some(l => Array.isArray(l.syllabus) && l.syllabus.length > 0);
  if (!hasWordSync) {
    return null;
  }

  // 3. Last line end validation:
  const lastLine = lines[lines.length - 1];
  const lastLineEnd = ((lastLine.time || 0) + (lastLine.duration || 0)) / 1000;
  if (expectedDurationSec && expectedDurationSec > 30 && lastLineEnd < expectedDurationSec * 0.70) {
    lyrLog(`lyricsplus dropped: lyrics end too early (${lastLineEnd.toFixed(1)}s vs track ${expectedDurationSec}s)`);
    return null;
  }

  // Detect true duets: collect distinct solo singers (v1, v2, v3... ignoring v1000 "together")
  const soloSingers = [];
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i] && lines[i].element && lines[i].element.singer;
    if (s && /^v[1-9]\d?$/.test(s) && !soloSingers.includes(s)) {
      soloSingers.push(s);
    }
  }
  const hasDuetVoices = soloSingers.length >= 2;
  const primarySinger = hasDuetVoices ? soloSingers[0] : '';

  const parsed = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const lineStartSec = (rawLine.time || 0) / 1000;
    if (isFakeLyricMetadataLine(rawLine.text, lineStartSec, parsed.length, cleanTrackTitle, cleanArtistName)) {
      continue;
    }
    const lineDurSec = (rawLine.duration || 0) / 1000;
    const lineEndSec = lineStartSec + lineDurSec;
    const nextStartSec = i < lines.length - 1 ? (lines[i + 1].time || 0) / 1000 : (expectedDurationSec || lineEndSec + 4);

    let words = [];
    let bgWords = [];

    if (Array.isArray(rawLine.syllabus) && rawLine.syllabus.length > 0) {
      const mainSyls = [];
      const bgSyls = [];
      for (let s = 0; s < rawLine.syllabus.length; s++) {
        const syl = rawLine.syllabus[s];
        if (syl && syl.isBackground === true) bgSyls.push(syl);
        else mainSyls.push(syl);
      }

      words = groupSyllablesIntoWords(mainSyls);
      bgWords = groupSyllablesIntoWords(bgSyls);

      // If entire line was marked isBackground (no main words), render as main so it stays visible
      if (words.length === 0 && bgWords.length > 0) {
        words = bgWords;
        bgWords = [];
      }

      // Secondary Apple Music style detection: trailing parenthesized ad-lib after main lyrics (e.g. "Porque quieres más de mí (¡Bad!)")
      if (bgWords.length === 0 && words.length >= 2) {
        const parenSplit = splitTrailingParenAdlibWords(words);
        if (parenSplit) {
          words = parenSplit.mainWords;
          bgWords = parenSplit.bgWords;
        }
      }
    }

    if (words.length > 0) {
      const singerTag = (rawLine.element && rawLine.element.singer) || '';
      const isOppositeVoice = Boolean(
        hasDuetVoices &&
        singerTag &&
        /^v[1-9]\d?$/.test(singerTag) &&
        singerTag !== primarySinger
      );
      const mainEnd = words[words.length - 1].end;
      const effectiveEnd = Math.max(mainEnd, lineEndSec > lineStartSec ? lineEndSec : mainEnd);
      const bgStart = bgWords.length > 0 ? bgWords[0].start : 0;
      const bgEnd = bgWords.length > 0 ? bgWords[bgWords.length - 1].end : 0;

      parsed.push({
        text: words.map(w => w.text).join(' '),
        start: lineStartSec,
        end: effectiveEnd,
        lineEnd: nextStartSec,
        words,
        bgWords,
        bgStart,
        bgEnd,
        isOppositeVoice,
        isRealWordSync: true
      });
    }
  }

  return parsed.length > 0 ? parsed : null;
}

function parsePlainLyricsToFallbackSync(plainString, totalDuration) {
  const lines = plainString.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  const step = Math.max(3.5, (totalDuration || 180) / (lines.length + 1));
  return lines.map((text, idx) => ({
    start: idx * step,
    end: (idx + 0.85) * step,
    lineEnd: (idx + 1) * step,
    text
  }));
}

let lyricFetchSeq = 0;
let activeLyricTrackKey = '';
const lyricsMemoryCache = new Map();
const MAX_LYRICS_CACHE_ENTRIES = 60;
const lyricsPrefetchInFlight = new Map();
const lyricsPrefetchAttempted = new Map();
const LYRICS_PREFETCH_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
let lyricsPrefetchSeq = 0;

const LRCLIB_MAX_DURATION_DIFF_SEC = 7;

function normalizeLyricsTrackMeta(trackName, artistName) {
  const rawTrack = String(trackName || '').trim();
  const rawArtist = String(artistName || '').trim();
  const cleanTrack = rawTrack.replace(/\s*\(.*?\)\s*/g, '').replace(/\s*-\s*.*$/, '').trim() || rawTrack;
  const cleanArtist = rawArtist.replace(/\s*,\s*.*$/, '').trim() || rawArtist;
  const hasVariantTitle = Boolean(rawTrack && cleanTrack && rawTrack.toLowerCase() !== cleanTrack.toLowerCase());
  const keyTrack = hasVariantTitle ? rawTrack : cleanTrack;
  const cacheKey = keyTrack ? `${cleanArtist.toLowerCase()}::${keyTrack.toLowerCase()}` : '';
  return { rawTrack, cleanTrack, cleanArtist, hasVariantTitle, cacheKey };
}

function getLyricsTitleCandidates(meta) {
  if (!meta) return [];
  if (meta.hasVariantTitle && meta.rawTrack) {
    return meta.cleanTrack ? [meta.rawTrack, meta.cleanTrack] : [meta.rawTrack];
  }
  return meta.cleanTrack ? [meta.cleanTrack] : [];
}

function isLrclibDurationValid(candidateDuration, expectedDurationSec) {
  const cand = Number(candidateDuration);
  const exp = Number(expectedDurationSec);
  if (!Number.isFinite(cand) || cand <= 0 || !Number.isFinite(exp) || exp <= 0) {
    return true;
  }
  return Math.abs(cand - exp) <= LRCLIB_MAX_DURATION_DIFF_SEC;
}

function buildLyricsPlusUrl(trackTitle, artistName, durationSec) {
  const durParam = durationSec && durationSec > 0 ? `&duration=${Math.round(durationSec)}` : '';
  return `https://lyricsplus.binimum.org/v2/lyrics/get?title=${encodeURIComponent(trackTitle)}&artist=${encodeURIComponent(artistName)}${durParam}`;
}

function buildLrclibGetUrl(trackTitle, artistName, durationSec) {
  const durParam = durationSec && durationSec > 0 ? `&duration=${Math.round(durationSec)}` : '';
  return `https://lrclib.net/api/get?track_name=${encodeURIComponent(trackTitle)}&artist_name=${encodeURIComponent(artistName)}${durParam}`;
}

async function fetchLyricsPlusCandidates(meta, durationSec, fetchId, tag, timeoutMs, shouldAbortFn) {
  const titles = getLyricsTitleCandidates(meta);
  for (const titleCandidate of titles) {
    if (shouldAbortFn && shouldAbortFn()) return null;
    try {
      const lpUrl = buildLyricsPlusUrl(titleCandidate, meta.cleanArtist, durationSec);
      const lpRes = await timedLyricsFetch(tag, fetchId, lpUrl, timeoutMs);
      if (shouldAbortFn && shouldAbortFn()) return null;
      if (lpRes && lpRes.ok) {
        const lpData = await lpRes.json();
        const wordParsed = parseLyricsPlusWordSync(lpData, durationSec, meta.rawTrack || titleCandidate, meta.cleanArtist);
        if (wordParsed && wordParsed.length > 0) {
          return wordParsed;
        }
      }
    } catch (e) { }
  }
  return null;
}

async function fetchLrclibGetCandidates(meta, durationSec, fetchId, tag, timeoutMs, allowRetry, shouldAbortFn) {
  const titles = getLyricsTitleCandidates(meta);
  for (const titleCandidate of titles) {
    if (shouldAbortFn && shouldAbortFn()) return null;
    try {
      const getUrl = buildLrclibGetUrl(titleCandidate, meta.cleanArtist, durationSec);
      let res = await timedLyricsFetch(tag, fetchId, getUrl, timeoutMs);
      if (shouldAbortFn && shouldAbortFn()) return null;

      if (allowRetry && (!res || res.status >= 500)) {
        await new Promise(r => setTimeout(r, 700));
        if (shouldAbortFn && shouldAbortFn()) return null;
        res = await timedLyricsFetch(`${tag}-retry`, fetchId, getUrl, timeoutMs + 1500);
        if (shouldAbortFn && shouldAbortFn()) return null;
      }

      if (res && res.ok) {
        try {
          const data = await res.json();
          if (data && !data.instrumental && data.syncedLyrics) {
            if (isLrclibDurationValid(data.duration, durationSec)) {
              return data.syncedLyrics;
            }
            lyrLog(`#${fetchId} ${tag} dropped duration mismatch (lrc=${data.duration}s vs spotify=${durationSec}s) for "${titleCandidate}"`);
          } else {
            lyrLog(`#${fetchId} ${tag}: no syncedLyrics (instrumental=${data && data.instrumental})`);
          }
        } catch (jsonErr) {
          lyrLog(`#${fetchId} ${tag}: body is not JSON (${jsonErr && jsonErr.message})`);
        }
      }
    } catch (e) { }
  }
  return null;
}

// --------------------------------------------------------------------------
// PERSISTENT INDEXEDDB LYRICS CACHE (200 songs LRU -> 0ms offline/relaunch!)
// --------------------------------------------------------------------------
const LYRICS_IDB_NAME = 'spotiecho_lyrics_db';
const LYRICS_IDB_STORE = 'lyrics';
const LYRICS_IDB_MAX_ENTRIES = 200;
let lyricsIdbPromise = null;

function openLyricsIdb() {
  if (lyricsIdbPromise) return lyricsIdbPromise;
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  lyricsIdbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(LYRICS_IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(LYRICS_IDB_STORE)) {
          const store = db.createObjectStore(LYRICS_IDB_STORE, { keyPath: 'key' });
          store.createIndex('ts', 'ts', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
  return lyricsIdbPromise;
}

async function getLyricsFromDiskCache(cacheKey) {
  if (!cacheKey) return null;
  try {
    const db = await openLyricsIdb();
    if (!db) return null;
    return await new Promise((resolve) => {
      const tx = db.transaction(LYRICS_IDB_STORE, 'readonly');
      const req = tx.objectStore(LYRICS_IDB_STORE).get(cacheKey);
      req.onsuccess = () => {
        const rec = req.result;
        if (!rec || !Array.isArray(rec.lines) || rec.lines.length === 0) {
          resolve(null);
          return;
        }
        // Self-heal previously cached bad QQ Music Demo hits (e.g. "APT（Demo）" for non-demo tracks)
        const firstTxt = String((rec.lines[0] && rec.lines[0].text) || '');
        if (!/\bdemo\b/i.test(cacheKey) && /(?:\b|[\(（])demo(?:[\)）]|\b)/i.test(firstTxt)) {
          resolve(null);
          return;
        }
        // Upgrade older word-sync cache entries once (when online) so real syllable timings are hydrated
        const isOnlineNow = !(typeof NetworkPolicy !== 'undefined' && NetworkPolicy.isOffline());
        if (isOnlineNow && rec.sylV !== 2 && rec.lines[0] && rec.lines[0].isRealWordSync) {
          resolve(null);
          return;
        }
        resolve(rec.lines);
      };
      req.onerror = () => resolve(null);
    });
  } catch (_) {
    return null;
  }
}

function saveLyricsToDiskCache(cacheKey, parsedLines) {
  if (!cacheKey || !Array.isArray(parsedLines) || parsedLines.length === 0) return;
  openLyricsIdb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(LYRICS_IDB_STORE, 'readwrite');
      const store = tx.objectStore(LYRICS_IDB_STORE);
      store.put({ key: cacheKey, lines: parsedLines, ts: Date.now(), sylV: 2 });
      const countReq = store.count();
      countReq.onsuccess = () => {
        const excess = (countReq.result || 0) - LYRICS_IDB_MAX_ENTRIES;
        if (excess > 0) {
          let toRemove = excess;
          const cursorReq = store.index('ts').openCursor();
          cursorReq.onsuccess = () => {
            const cur = cursorReq.result;
            if (cur && toRemove > 0) {
              cur.delete();
              toRemove--;
              cur.continue();
            }
          };
        }
      };
    } catch (_) { }
  }).catch(() => {});
}

function setLyricsMemoryCache(cacheKey, parsedLines, persistToDisk = true) {
  if (!cacheKey || !Array.isArray(parsedLines) || parsedLines.length === 0) return;
  if (lyricsMemoryCache.has(cacheKey)) {
    lyricsMemoryCache.delete(cacheKey);
  }
  lyricsMemoryCache.set(cacheKey, parsedLines);
  while (lyricsMemoryCache.size > MAX_LYRICS_CACHE_ENTRIES) {
    const oldestKey = lyricsMemoryCache.keys().next().value;
    if (!oldestKey) break;
    lyricsMemoryCache.delete(oldestKey);
  }
  if (persistToDisk) {
    saveLyricsToDiskCache(cacheKey, parsedLines);
  }
}

async function prefetchSingleTrackLyrics(track) {
  if (!track || typeof track !== 'object') return null;
  const trackName = track.title || track.name || '';
  const artistName = (Array.isArray(track.artists) && track.artists[0] && track.artists[0].name)
    ? track.artists[0].name
    : (track.artist || '');
  const meta = normalizeLyricsTrackMeta(trackName, artistName);
  const { cacheKey } = meta;
  if (!cacheKey) return null;
  if (cacheKey === activeLyricTrackKey || cacheKey === state.loadedLyricsKey) return null;

  if (lyricsMemoryCache.has(cacheKey)) {
    return { lines: lyricsMemoryCache.get(cacheKey), triedLyricsPlus: true, triedLrclibGet: false };
  }
  const diskCached = await getLyricsFromDiskCache(cacheKey);
  if (diskCached && diskCached.length > 0) {
    setLyricsMemoryCache(cacheKey, diskCached, false);
    return { lines: diskCached, triedLyricsPlus: true, triedLrclibGet: false };
  }
  if (typeof NetworkPolicy !== 'undefined' && NetworkPolicy.isOffline()) return null;
  if (lyricsPrefetchInFlight.has(cacheKey)) {
    return lyricsPrefetchInFlight.get(cacheKey);
  }
  const lastMissAt = lyricsPrefetchAttempted.get(cacheKey) || 0;
  if (lastMissAt && (Date.now() - lastMissAt) < LYRICS_PREFETCH_RETRY_COOLDOWN_MS) {
    return null;
  }

  const durationSec = track.duration_ms
    ? Math.round(track.duration_ms / 1000)
    : (track.duration || 0);

  const task = (async () => {
    const wordParsed = await fetchLyricsPlusCandidates(meta, durationSec, 0, 'prefetch-lp', 3600, null);
    if (wordParsed && wordParsed.length > 0) {
      setLyricsMemoryCache(cacheKey, wordParsed);
      lyrLog(`prefetch CACHE HIT (lyricsplus) "${cacheKey}" (${wordParsed.length} lines)`);
      return { lines: wordParsed, triedLyricsPlus: true, triedLrclibGet: false };
    }

    const rawSyncedLrc = await fetchLrclibGetCandidates(meta, durationSec, 0, 'prefetch-get', 4500, false, null);
    if (rawSyncedLrc) {
      const parsed = parseLrcToWordSync(rawSyncedLrc, durationSec, meta.rawTrack || meta.cleanTrack, meta.cleanArtist);
      if (parsed && parsed.length > 0) {
        setLyricsMemoryCache(cacheKey, parsed);
        lyrLog(`prefetch CACHE HIT (lrclib) "${cacheKey}" (${parsed.length} lines)`);
        return { lines: parsed, triedLyricsPlus: true, triedLrclibGet: true };
      }
    }

    lyricsPrefetchAttempted.set(cacheKey, Date.now());
    if (lyricsPrefetchAttempted.size > 120) {
      const oldestMiss = lyricsPrefetchAttempted.keys().next().value;
      if (oldestMiss) lyricsPrefetchAttempted.delete(oldestMiss);
    }
    return { lines: null, triedLyricsPlus: true, triedLrclibGet: true };
  })().finally(() => {
    lyricsPrefetchInFlight.delete(cacheKey);
  });

  lyricsPrefetchInFlight.set(cacheKey, task);
  return task;
}

async function prefetchUpcomingLyrics(tracksList, maxCount = 2) {
  if (!Array.isArray(tracksList) || tracksList.length === 0) return;
  const slice = tracksList.slice(0, Math.max(1, maxCount));
  const seq = ++lyricsPrefetchSeq;

  if (state.lyricsLoading) {
    await new Promise(r => setTimeout(r, 350));
    if (seq !== lyricsPrefetchSeq) return;
  }

  for (let i = 0; i < slice.length; i++) {
    if (seq !== lyricsPrefetchSeq) return;
    await prefetchSingleTrackLyrics(slice[i]);
  }
}

// Diagnostics: forwarded to logcat (tag EchoJS) via WebChromeClient.onConsoleMessage
function lyrLog(msg) {
  try { console.log(`[LYR ${Date.now() % 100000}] ${msg}`); } catch (e) { }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 6500) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, credentials: 'omit', signal: controller.signal });
    clearTimeout(timeout);
    return res;
  } catch (err) {
    clearTimeout(timeout);
    return null;
  }
}

// Same as fetchWithTimeout but logs status, elapsed ms and failure reason
async function timedLyricsFetch(tag, fetchId, url, timeoutMs) {
  const t0 = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const res = await fetch(url, { credentials: 'omit', signal: controller.signal });
    clearTimeout(timeout);
    lyrLog(`#${fetchId} ${tag} HTTP ${res.status} in ${Date.now() - t0}ms`);
    return res;
  } catch (err) {
    clearTimeout(timeout);
    lyrLog(`#${fetchId} ${tag} FAIL ${timedOut ? 'TIMEOUT(' + timeoutMs + 'ms)' : (err && err.name) + ': ' + (err && err.message)} after ${Date.now() - t0}ms`);
    return null;
  }
}

async function fetchSyncedLyricsForTrack(trackName, artistName, albumName, durationSec) {
  if (!trackName) return;
  const meta = normalizeLyricsTrackMeta(trackName, artistName);
  const { rawTrack, cleanTrack, cleanArtist, cacheKey } = meta;
  if (!cleanTrack) return;

  // If lyrics are already loaded and displayed for this exact song, never wipe or re-fetch!
  // (Compare against the key the loaded lyrics belong to; playingTrackTitle is already updated by the caller.)
  if (state.hasValidLyrics && state.activeLyrics && state.activeLyrics.length > 0 && state.loadedLyricsKey === cacheKey) {
    lyrLog(`skip "${cacheKey}": already loaded`);
    state.lyricsLoading = false;
    if (lyricsScrollTrack) lyricsScrollTrack.classList.remove('lyrics-fade-out');
    updateNowPlayingRightPanelMode();
    if (!state.lyricsManualScrolling) {
      updateScrubberAndLyricsUI(true);
    }
    return;
  }

  // If an async fetch is already in flight for this exact track, let it finish instead of duplicate fetches!
  if (state.lyricsLoading && activeLyricTrackKey === cacheKey) {
    lyrLog(`skip "${cacheKey}": fetch already in flight`);
    return;
  }

  const fetchId = ++lyricFetchSeq;
  const tStart = Date.now();
  lyrLog(`#${fetchId} START "${cacheKey}" dur=${durationSec}s`);
  activeLyricTrackKey = cacheKey;
  state.lyricsLoading = true;
  if (typeof exitLyricsManualScroll === 'function') {
    exitLyricsManualScroll({ skipSnapBack: true });
  }

  // Check instant in-memory cache (0ms)
  if (lyricsMemoryCache.has(cacheKey)) {
    const cached = lyricsMemoryCache.get(cacheKey);
    if (cached && cached.length > 0) {
      lyrLog(`#${fetchId} memory cache hit (${cached.length} lines)`);
      setLyricsMemoryCache(cacheKey, cached, false);
      state.lyricsLoading = false;
      state.hasValidLyrics = true;
      state.loadedLyricsKey = cacheKey;
      state.activeLyrics = cached;
      state.activeLineIndex = -1;
      buildLyricsDOM(cached);
      if (typeof onLyricsLoadedForTranslation === 'function') onLyricsLoadedForTranslation(cacheKey, cached);
      updateNowPlayingRightPanelMode();
      updateScrubberAndLyricsUI(true);
      return;
    }
  }

  // Check persistent IndexedDB disk cache (~3ms, works 100% offline & across app restarts!)
  const diskLines = await getLyricsFromDiskCache(cacheKey);
  if (fetchId !== lyricFetchSeq) return;
  if (diskLines && diskLines.length > 0) {
    lyrLog(`#${fetchId} IndexedDB cache hit (${diskLines.length} lines in ${Date.now() - tStart}ms)`);
    setLyricsMemoryCache(cacheKey, diskLines, false);
    state.lyricsLoading = false;
    state.hasValidLyrics = true;
    state.loadedLyricsKey = cacheKey;
    state.activeLyrics = diskLines;
    state.activeLineIndex = -1;
    buildLyricsDOM(diskLines);
    if (typeof onLyricsLoadedForTranslation === 'function') onLyricsLoadedForTranslation(cacheKey, diskLines);
    updateNowPlayingRightPanelMode();
    updateScrubberAndLyricsUI(true);
    return;
  }

  state.hasValidLyrics = false;
  state.loadedLyricsKey = '';
  state.lyricsTranslationAvailable = false;
  state.lyricsTranslationLoading = false;
  state.lyricsTranslationKey = '';
  state.activeLyrics = [];
  state.lyricDOMCache = [];
  state.interludeDOMCache = [];
  state.activeLineIndex = -1;
  updateNowPlayingRightPanelMode();

  // If a background queue prefetch is already in flight for this exact track, join it seamlessly
  let skipLyricsPlus = false;
  let skipLrclibGet = false;
  if (lyricsPrefetchInFlight.has(cacheKey)) {
    try {
      const prefResult = await lyricsPrefetchInFlight.get(cacheKey);
      if (fetchId !== lyricFetchSeq) { lyrLog(`#${fetchId} stale after prefetch join, dropped`); return; }
      if (prefResult && Array.isArray(prefResult.lines) && prefResult.lines.length > 0) {
        lyrLog(`#${fetchId} joined in-flight prefetch (${prefResult.lines.length} lines in ${Date.now() - tStart}ms)`);
        setLyricsMemoryCache(cacheKey, prefResult.lines);
        state.lyricsLoading = false;
        state.hasValidLyrics = true;
        state.loadedLyricsKey = cacheKey;
        state.activeLyrics = prefResult.lines;
        state.activeLineIndex = -1;
        buildLyricsDOM(prefResult.lines);
        if (typeof onLyricsLoadedForTranslation === 'function') onLyricsLoadedForTranslation(cacheKey, prefResult.lines);
        updateNowPlayingRightPanelMode();
        updateScrubberAndLyricsUI(true);
        return;
      }
      if (prefResult) {
        skipLyricsPlus = Boolean(prefResult.triedLyricsPlus);
        skipLrclibGet = Boolean(prefResult.triedLrclibGet);
      }
    } catch (e) { }
  }

  const isStaleFetch = () => fetchId !== lyricFetchSeq;

  // STEP 0: High-fidelity Apple Music TTML Word-Sync via LyricsPlus (Truth Source)
  if (!skipLyricsPlus) {
    const wordParsed = await fetchLyricsPlusCandidates(meta, durationSec, fetchId, 'lyricsplus-wordsync', 3800, isStaleFetch);
    if (isStaleFetch()) { lyrLog(`#${fetchId} stale after lyricsplus, dropped`); return; }
    if (wordParsed && wordParsed.length > 0) {
      lyrLog(`#${fetchId} OK REAL APPLE MUSIC WORD-SYNC ${wordParsed.length} lines in ${Date.now() - tStart}ms`);
      setLyricsMemoryCache(cacheKey, wordParsed);
      state.lyricsLoading = false;
      state.hasValidLyrics = true;
      state.loadedLyricsKey = cacheKey;
      state.activeLyrics = wordParsed;
      state.activeLineIndex = -1;
      buildLyricsDOM(wordParsed);
      if (typeof onLyricsLoadedForTranslation === 'function') onLyricsLoadedForTranslation(cacheKey, wordParsed);
      updateNowPlayingRightPanelMode();
      updateScrubberAndLyricsUI(true);
      return;
    }
  }

  let rawSyncedLrc = null;

  // STEP 1: Direct lookup via /api/get (tries exact track title first, then clean fallback, with duration check)
  if (!skipLrclibGet && !isStaleFetch()) {
    rawSyncedLrc = await fetchLrclibGetCandidates(meta, durationSec, fetchId, 'get', 5000, true, isStaleFetch);
    if (isStaleFetch()) { lyrLog(`#${fetchId} stale after get, dropped`); return; }
  }

  // STEP 2: Fallback search (tries variation title first, then clean title, strictly bounded by duration diff)
  if (!rawSyncedLrc && !isStaleFetch()) {
    const searchTitles = getLyricsTitleCandidates(meta);
    for (const searchTitle of searchTitles) {
      if (isStaleFetch() || rawSyncedLrc) break;
      try {
        const searchUrl = `https://lrclib.net/api/search?track_name=${encodeURIComponent(searchTitle)}&artist_name=${encodeURIComponent(cleanArtist)}`;
        const res = await timedLyricsFetch('search', fetchId, searchUrl, 7500);
        if (isStaleFetch()) { lyrLog(`#${fetchId} stale after search, dropped`); return; }
        if (res && res.ok) {
          try {
            const list = await res.json();
            if (Array.isArray(list) && list.length > 0) {
              const syncedCandidates = list.filter(item =>
                item && !item.instrumental && item.syncedLyrics && isLrclibDurationValid(item.duration, durationSec)
              );
              lyrLog(`#${fetchId} search ("${searchTitle}"): ${list.length} results, ${syncedCandidates.length} valid synced`);
              if (syncedCandidates.length > 0) {
                syncedCandidates.sort((a, b) => Math.abs((a.duration || durationSec) - durationSec) - Math.abs((b.duration || durationSec) - durationSec));
                rawSyncedLrc = syncedCandidates[0].syncedLyrics;
              }
            } else {
              lyrLog(`#${fetchId} search ("${searchTitle}"): 0 results`);
            }
          } catch (jsonErr) {
            lyrLog(`#${fetchId} search: body is not JSON (${jsonErr && jsonErr.message})`);
          }
        }
      } catch (e) { }
    }
  }

  // Ensure this is still the active fetch and track/version hasn't changed
  if (fetchId !== lyricFetchSeq) {
    lyrLog(`#${fetchId} stale seq at end (now playing "${state.playingTrackTitle}"), dropped`);
    return;
  }
  const currentMeta = normalizeLyricsTrackMeta(state.playingTrackTitle || '', artistName);
  const sameExactVersion = currentMeta.rawTrack.toLowerCase() === rawTrack.toLowerCase();
  const samePlainTrack = !currentMeta.hasVariantTitle && !meta.hasVariantTitle &&
    currentMeta.cleanTrack.toLowerCase() === cleanTrack.toLowerCase();
  if (!sameExactVersion && !samePlainTrack && state.playingTrackTitle !== trackName) {
    lyrLog(`#${fetchId} stale track at end (now playing "${state.playingTrackTitle}"), dropped`);
    state.lyricsLoading = false;
    return;
  }

  state.lyricsLoading = false;

  // ONLY parse and illuminate genuine timestamped lyrics [mm:ss.xx]
  // Never use fake linear synchronization for plain text lyrics!
  if (rawSyncedLrc) {
    const parsed = parseLrcToWordSync(rawSyncedLrc, durationSec, rawTrack || cleanTrack, cleanArtist);
    if (parsed && parsed.length > 0) {
      lyrLog(`#${fetchId} OK ${parsed.length} lines, total ${Date.now() - tStart}ms`);
      setLyricsMemoryCache(cacheKey, parsed);
      state.hasValidLyrics = true;
      state.loadedLyricsKey = cacheKey;
      state.activeLyrics = parsed;
      state.activeLineIndex = -1;
      buildLyricsDOM(parsed);
      if (typeof onLyricsLoadedForTranslation === 'function') onLyricsLoadedForTranslation(cacheKey, parsed);
      updateNowPlayingRightPanelMode();
      updateScrubberAndLyricsUI(true);
      return;
    }
  }

  // Truly no synced lyrics found
  lyrLog(`#${fetchId} NO LYRICS shown, total ${Date.now() - tStart}ms`);
  state.hasValidLyrics = false;
  state.activeLyrics = [];
  state.lyricDOMCache = [];
  state.activeLineIndex = -1;
  if (lyricsScrollTrack) {
    lyricsScrollTrack.innerHTML = '';
    lyricsScrollTrack.classList.remove('lyrics-fade-out');
  }
  updateNowPlayingRightPanelMode();
}

const lyricsAutoRetryMap = new Set();

function ensureLyricsLoadedForCurrentTrack(reason = 'auto') {
  if (!state.playingTrackTitle || state.lyricsLoading) return;
  const trackName = state.playingTrackTitle;
  const artistName = (Array.isArray(state.playingArtists) && state.playingArtists[0] && state.playingArtists[0].name)
    ? state.playingArtists[0].name
    : (state.playingArtist ? state.playingArtist.split(',')[0].trim() : '');
  const { cacheKey } = normalizeLyricsTrackMeta(trackName, artistName);

  if (state.hasValidLyrics && state.loadedLyricsKey === cacheKey && Array.isArray(state.activeLyrics) && state.activeLyrics.length > 0) {
    if (lyricsScrollTrack) lyricsScrollTrack.classList.remove('lyrics-fade-out');
    if (typeof updateNowPlayingRightPanelMode === 'function') updateNowPlayingRightPanelMode();
    if (typeof updateScrubberAndLyricsUI === 'function') updateScrubberAndLyricsUI(true);
    return;
  }

  if (reason !== 'manual') {
    const bucket = reason === 'duration_update' ? 'dur' : 'auto';
    const retryKey = `${cacheKey}::${bucket}`;
    if (lyricsAutoRetryMap.has(retryKey)) return;
    lyricsAutoRetryMap.add(retryKey);
    if (lyricsAutoRetryMap.size > 80) {
      const oldestKey = lyricsAutoRetryMap.values().next().value;
      if (oldestKey) lyricsAutoRetryMap.delete(oldestKey);
    }
  }

  const dur = state.playingTrackHasRealDuration ? (state.durationSec || 0) : 0;
  fetchSyncedLyricsForTrack(trackName, artistName, state.playingAlbumTitle || '', dur);
}

// --------------------------------------------------------------------------
// 6. APPLE MUSIC STYLE LYRICS TRANSLATION ENGINE (Gemini Flash-Lite Worker)
// --------------------------------------------------------------------------
const TRANSLATE_WORKER_URL = 'https://spotiecho-artwork.medinajhonatan02.workers.dev/translate';
const TRANSLATE_STORAGE_KEY = 'sp_lyrics_translations_v1';
const TRANSLATE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const TRANSLATE_MAX_CACHE_ENTRIES = 120;

const SPANISH_STOPWORDS = new Set([
  'que', 'de', 'la', 'el', 'en', 'por', 'para', 'con', 'una', 'unos', 'unas', 'pero',
  'como', 'mas', 'más', 'sin', 'estoy', 'eres', 'tengo', 'cuando', 'donde', 'dónde',
  'todo', 'toda', 'nada', 'nunca', 'siempre', 'corazon', 'corazón', 'noche', 'quiero',
  'sabes', 'tu', 'tú', 'yo', 'te', 'me', 'se', 'lo', 'las', 'los', 'mis', 'tus', 'nos',
  'del', 'al', 'mi', 'mí', 'si', 'sí', 'ya', 'porque', 'aunque', 'solo', 'sólo', 'muy',
  'vida', 'amor', 'tiempo', 'aqui', 'aquí', 'ahora', 'hoy', 'bien', 'mal', 'voy', 'vas',
  'soy', 'son', 'fue', 'era', 'hay', 'ser', 'ver', 'dar', 'vez', 'tan', 'asi', 'así',
  'ese', 'esa', 'eso', 'este', 'esta', 'esto', 'quien', 'quién', 'cual', 'cuál'
]);

const ENGLISH_STOPWORDS = new Set([
  'the', 'and', 'you', 'that', 'with', 'for', 'this', 'from', 'have', 'your', 'they',
  'what', 'when', 'where', 'just', 'know', 'like', 'love', 'dont', 'cant', 'wont',
  'im', 'its', 'youre', 'aint', 'gonna', 'wanna', 'been', 'were', 'was', 'are', 'but',
  'not', 'all', 'out', 'about', 'into', 'over', 'back', 'down', 'make', 'take', 'come',
  'could', 'would', 'should', 'never', 'always', 'heart', 'night', 'time', 'feel',
  'baby', 'yeah', 'she', 'hes', 'her', 'his', 'him', 'our', 'their', 'them', 'there',
  'here', 'now', 'still', 'got', 'get', 'let', 'say', 'said', 'see', 'way', 'why'
]);

const translationInFlight = new Map();
let translationCacheMap = loadLyricsTranslationCache();

function loadLyricsTranslationCache() {
  try {
    const raw = (typeof safeStorage !== 'undefined') ? safeStorage.getItem(TRANSLATE_STORAGE_KEY) : null;
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveLyricsTranslationCache() {
  try {
    const keys = Object.keys(translationCacheMap);
    if (keys.length > TRANSLATE_MAX_CACHE_ENTRIES) {
      keys.sort((a, b) => (translationCacheMap[a].ts || 0) - (translationCacheMap[b].ts || 0));
      const toDelete = keys.length - TRANSLATE_MAX_CACHE_ENTRIES;
      for (let i = 0; i < toDelete; i++) {
        delete translationCacheMap[keys[i]];
      }
    }
    if (typeof safeStorage !== 'undefined') {
      safeStorage.setItem(TRANSLATE_STORAGE_KEY, JSON.stringify(translationCacheMap));
    }
  } catch (_) { }
}

function getCachedLyricsTranslation(cacheKey, expectedLineCount, targetLang = 'es') {
  if (!cacheKey) return null;
  const fullKey = `${targetLang}::${cacheKey}`;
  const entry = translationCacheMap[fullKey];
  if (!entry) return null;
  if (Date.now() - (entry.ts || 0) > TRANSLATE_CACHE_TTL_MS) {
    delete translationCacheMap[fullKey];
    return null;
  }
  if (entry.sameLanguage) return entry;
  if (!Array.isArray(entry.translations) || entry.translations.length !== expectedLineCount) {
    return null;
  }
  return entry;
}

function setCachedLyricsTranslation(cacheKey, entry, targetLang = 'es') {
  if (!cacheKey || !entry) return;
  const fullKey = `${targetLang}::${cacheKey}`;
  translationCacheMap[fullKey] = { ...entry, ts: Date.now() };
  saveLyricsTranslationCache();
}

function detectLyricsAlreadySpanish(lyricsArray) {
  if (!Array.isArray(lyricsArray) || lyricsArray.length === 0) return true;
  const sampleText = lyricsArray.slice(0, 45).map((l) => (l && l.text) || '').join(' ').trim();
  if (sampleText.length < 16) return true;

  // Non-Latin scripts (Japanese, Korean, Chinese, Cyrillic, Arabic, etc.) are definitely not Spanish
  if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff]/.test(sampleText)) {
    return false;
  }

  const spanishDiacritics = (sampleText.match(/[áéíóúñü¿¡]/gi) || []).length;
  const tokens = sampleText
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-záéíóúñü\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);

  if (tokens.length < 6) return true;

  let esHits = 0;
  let enHits = 0;
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i];
    if (SPANISH_STOPWORDS.has(w)) esHits++;
    if (ENGLISH_STOPWORDS.has(w)) enHits++;
  }

  const esRatio = esHits / tokens.length;
  if (spanishDiacritics >= 4 && esHits >= enHits) return true;
  if (esRatio >= 0.16 && esHits >= enHits * 1.35) return true;
  if (esHits >= 8 && enHits <= 2) return true;
  return false;
}

function attachTranslationsToLines(lyricsArray, translations) {
  if (!Array.isArray(lyricsArray) || !Array.isArray(translations)) return;
  for (let i = 0; i < lyricsArray.length; i++) {
    lyricsArray[i].translation = String(translations[i] || '').trim();
  }
}

function onLyricsLoadedForTranslation(cacheKey, parsedLines) {
  if (!cacheKey || !Array.isArray(parsedLines) || parsedLines.length === 0) {
    state.lyricsTranslationAvailable = false;
    state.lyricsTranslationLoading = false;
    state.lyricsTranslationKey = '';
    if (typeof updateLyricsTranslateButtonUI === 'function') updateLyricsTranslateButtonUI();
    return;
  }

  const targetLang = state.lyricsTranslationTargetLang || 'es';
  const cached = getCachedLyricsTranslation(cacheKey, parsedLines.length, targetLang);
  if (cached) {
    if (cached.sameLanguage) {
      state.lyricsTranslationAvailable = false;
      state.lyricsTranslationLoading = false;
      state.lyricsTranslationKey = cacheKey;
      if (typeof applyLyricsTranslationsToDOM === 'function') applyLyricsTranslationsToDOM(false);
      if (typeof updateLyricsTranslateButtonUI === 'function') updateLyricsTranslateButtonUI();
      return;
    }
    attachTranslationsToLines(parsedLines, cached.translations);
    state.lyricsTranslationAvailable = true;
    state.lyricsTranslationLoading = false;
    state.lyricsTranslationKey = cacheKey;
    if (typeof applyLyricsTranslationsToDOM === 'function') {
      applyLyricsTranslationsToDOM(Boolean(state.lyricsTranslationEnabled));
    }
    if (typeof updateLyricsTranslateButtonUI === 'function') updateLyricsTranslateButtonUI();
    return;
  }

  const alreadySpanish = detectLyricsAlreadySpanish(parsedLines);
  state.lyricsTranslationAvailable = !alreadySpanish;
  state.lyricsTranslationLoading = false;
  state.lyricsTranslationKey = '';

  if (typeof applyLyricsTranslationsToDOM === 'function') {
    applyLyricsTranslationsToDOM(false);
  }
  if (typeof updateLyricsTranslateButtonUI === 'function') updateLyricsTranslateButtonUI();

  if (state.lyricsTranslationEnabled && state.lyricsTranslationAvailable) {
    requestTranslationForCurrentLyrics();
  }
}

async function requestTranslationForCurrentLyrics() {
  if (!state.hasValidLyrics || !Array.isArray(state.activeLyrics) || state.activeLyrics.length === 0) return;
  const cacheKey = state.loadedLyricsKey;
  if (!cacheKey || !state.lyricsTranslationAvailable) return;

  const targetLang = state.lyricsTranslationTargetLang || 'es';
  const lineCount = state.activeLyrics.length;

  // Instant localStorage cache check (0ms, $0)
  const cached = getCachedLyricsTranslation(cacheKey, lineCount, targetLang);
  if (cached) {
    if (cached.sameLanguage) {
      state.lyricsTranslationAvailable = false;
      state.lyricsTranslationLoading = false;
      if (typeof applyLyricsTranslationsToDOM === 'function') applyLyricsTranslationsToDOM(false);
      if (typeof updateLyricsTranslateButtonUI === 'function') updateLyricsTranslateButtonUI();
      return;
    }
    attachTranslationsToLines(state.activeLyrics, cached.translations);
    state.lyricsTranslationKey = cacheKey;
    state.lyricsTranslationLoading = false;
    if (typeof applyLyricsTranslationsToDOM === 'function') applyLyricsTranslationsToDOM(Boolean(state.lyricsTranslationEnabled));
    if (typeof updateLyricsTranslateButtonUI === 'function') updateLyricsTranslateButtonUI();
    return;
  }

  const flightKey = `${targetLang}::${cacheKey}`;
  if (translationInFlight.has(flightKey)) {
    state.lyricsTranslationLoading = true;
    if (typeof updateLyricsTranslateButtonUI === 'function') updateLyricsTranslateButtonUI();
    const existingTask = translationInFlight.get(flightKey);
    existingTask.then((resData) => {
      if (state.loadedLyricsKey !== cacheKey) return;
      state.lyricsTranslationLoading = false;
      if (resData && Array.isArray(resData.translations) && Array.isArray(state.activeLyrics) && state.activeLyrics.length === resData.translations.length) {
        attachTranslationsToLines(state.activeLyrics, resData.translations);
        state.lyricsTranslationKey = cacheKey;
        if (typeof applyLyricsTranslationsToDOM === 'function') {
          applyLyricsTranslationsToDOM(Boolean(state.lyricsTranslationEnabled));
        }
      }
      if (typeof updateLyricsTranslateButtonUI === 'function') updateLyricsTranslateButtonUI();
    }).catch(() => { });
    return existingTask;
  }

  state.lyricsTranslationLoading = true;
  if (typeof updateLyricsTranslateButtonUI === 'function') updateLyricsTranslateButtonUI();

  const linesPayload = state.activeLyrics.map((l) => String((l && l.text) || '').trim());
  const titlePayload = state.playingTrackTitle || '';
  const artistPayload = state.playingArtist || '';

  const task = (async () => {
    const MAX_ATTEMPTS = 2;
    let lastErrReason = '';
    try {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        if (attempt > 1) {
          await new Promise(r => setTimeout(r, 900));
          if (state.loadedLyricsKey !== cacheKey || !state.lyricsTranslationEnabled) return null;
        }
        try {
          const res = await fetchWithTimeout(TRANSLATE_WORKER_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: titlePayload,
              artist: artistPayload,
              targetLang,
              lines: linesPayload
            })
          }, 16000);

          if (!res || !res.ok) {
            const status = res ? res.status : 'NET_ERR';
            lastErrReason = `HTTP ${status}`;
            lyrLog(`translate FAIL ${lastErrReason} (attempt ${attempt}/${MAX_ATTEMPTS}) for "${cacheKey}"`);
            if (attempt < MAX_ATTEMPTS && (status === 'NET_ERR' || status === 429 || status >= 500)) continue;
            break;
          }

          const data = await res.json();
          if (!data || !data.ok) {
            lastErrReason = 'invalid_payload';
            lyrLog(`translate FAIL payload (attempt ${attempt}/${MAX_ATTEMPTS}) for "${cacheKey}"`);
            if (attempt < MAX_ATTEMPTS) continue;
            break;
          }

          if (data.sameLanguage) {
            setCachedLyricsTranslation(cacheKey, { sameLanguage: true, sourceLang: data.sourceLang || targetLang, translations: [] }, targetLang);
            if (state.loadedLyricsKey === cacheKey) {
              state.lyricsTranslationAvailable = false;
              state.lyricsTranslationKey = cacheKey;
              if (typeof applyLyricsTranslationsToDOM === 'function') applyLyricsTranslationsToDOM(false);
            }
            return data;
          }

          if (!Array.isArray(data.translations) || data.translations.length !== lineCount) {
            lastErrReason = `mismatch ${data.translations && data.translations.length}!=${lineCount}`;
            lyrLog(`translate MISMATCH (${lastErrReason}, attempt ${attempt}/${MAX_ATTEMPTS})`);
            if (attempt < MAX_ATTEMPTS) continue;
            break;
          }

          setCachedLyricsTranslation(cacheKey, {
            sameLanguage: false,
            sourceLang: data.sourceLang || 'unknown',
            translations: data.translations
          }, targetLang);

          if (state.loadedLyricsKey === cacheKey && Array.isArray(state.activeLyrics) && state.activeLyrics.length === lineCount) {
            attachTranslationsToLines(state.activeLyrics, data.translations);
            state.lyricsTranslationKey = cacheKey;
            if (typeof applyLyricsTranslationsToDOM === 'function') {
              applyLyricsTranslationsToDOM(Boolean(state.lyricsTranslationEnabled));
            }
          }
          lyrLog(`translate OK "${cacheKey}" (${data.dedupedLines || lineCount}/${lineCount} unique lines, model=${data.model || 'gemini'})`);
          return data;
        } catch (err) {
          lastErrReason = (err && err.message) || String(err);
          lyrLog(`translate ERROR (attempt ${attempt}/${MAX_ATTEMPTS}): ${lastErrReason}`);
          if (attempt < MAX_ATTEMPTS) continue;
        }
      }

      if (lastErrReason && typeof logAppEvent === 'function') {
        logAppEvent('LYRICS_ERR', `Traducción falló tras ${MAX_ATTEMPTS} intentos (${lastErrReason})`, {
          track: titlePayload,
          artist: artistPayload
        });
      }
      return null;
    } finally {
      translationInFlight.delete(flightKey);
      if (state.loadedLyricsKey === cacheKey) {
        state.lyricsTranslationLoading = false;
        if (typeof updateLyricsTranslateButtonUI === 'function') updateLyricsTranslateButtonUI();
      }
    }
  })();

  translationInFlight.set(flightKey, task);
  return task;
}

function toggleLyricsTranslationMode() {
  if (!state.hasValidLyrics || !state.lyricsTranslationAvailable) return;
  const nextEnabled = !state.lyricsTranslationEnabled;
  state.lyricsTranslationEnabled = nextEnabled;
  if (typeof safeStorage !== 'undefined') {
    safeStorage.setItem('sp_lyrics_translate_enabled', nextEnabled ? '1' : '0');
  }

  if (!nextEnabled) {
    if (typeof applyLyricsTranslationsToDOM === 'function') applyLyricsTranslationsToDOM(false);
    if (typeof updateLyricsTranslateButtonUI === 'function') updateLyricsTranslateButtonUI();
    return;
  }

  // Turning ON: check if already attached for this track
  if (state.lyricsTranslationKey === state.loadedLyricsKey) {
    if (typeof applyLyricsTranslationsToDOM === 'function') applyLyricsTranslationsToDOM(true);
    if (typeof updateLyricsTranslateButtonUI === 'function') updateLyricsTranslateButtonUI();
    return;
  }

  requestTranslationForCurrentLyrics();
}

