const STATIC_CACHE = 'spotiecho-static-v30';
const MOTION_ECO_CACHE = 'spotiecho-motion-eco-v2';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE)
      .then((cache) => cache.addAll(['./', './index.html', './manifest.webmanifest']).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== STATIC_CACHE && k !== MOTION_ECO_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

function isCacheableStaticAsset(url) {
  if (!url || url.origin !== self.location.origin) return false;
  const p = url.pathname;
  const isSrcAsset = p.includes('/src/css/') || p.includes('/src/js/') || p.includes('/src/assets/');
  if (!isSrcAsset) return false;
  // Cache versioned CSS/JS/assets (?v=...) and local PNG icons; never cache API/OAuth or HTML
  return url.searchParams.has('v') || p.endsWith('.png');
}

async function pruneOlderVersions(cache, currentUrl) {
  try {
    const keys = await cache.keys();
    const deletions = [];
    for (const req of keys) {
      const u = new URL(req.url);
      if (u.pathname === currentUrl.pathname && u.href !== currentUrl.href) {
        deletions.push(cache.delete(req));
      }
    }
    if (deletions.length > 0) await Promise.all(deletions);
  } catch (_) { }
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  const isHtmlNav =
    event.request.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('/index.html');

  if (isHtmlNav) {
    // OAuth callbacks or explicit cache-bust params must always go network-first
    if (url.searchParams.has('code') || url.searchParams.has('error') || url.searchParams.has('_') || url.searchParams.has('r')) {
      event.respondWith(
        fetch(event.request, { cache: 'no-store' }).catch(() => fetch(event.request))
      );
      return;
    }
    // Network-First for index.html (with fast 1.2s offline/slow-network fallback to cache)
    // Ensures every OTA/push activates on the VERY FIRST reload — never stuck on stale ?v=... tags!
    const cacheKey = new Request(url.origin + url.pathname);
    event.respondWith(
      caches.open(STATIC_CACHE).then(async (cache) => {
        const cached = await cache.match(cacheKey);
        const networkPromise = fetch(event.request, { cache: 'no-cache' })
          .then((fresh) => {
            if (fresh && fresh.ok && fresh.type === 'basic') {
              cache.put(cacheKey, fresh.clone());
            }
            return fresh;
          })
          .catch(() => null);
        if (!cached) {
          return (await networkPromise) || fetch(event.request);
        }
        const timed = await Promise.race([
          networkPromise,
          new Promise((resolve) => setTimeout(() => resolve(null), 1200))
        ]);
        if (timed) return timed;
        event.waitUntil(networkPromise);
        return cached;
      })
    );
    return;
  }

  if (isCacheableStaticAsset(url)) {
    // Cache-First for versioned CSS/JS/Icons -> 0 KB re-download on repeat boots!
    event.respondWith(
      caches.open(STATIC_CACHE).then(async (cache) => {
        const cached = await cache.match(event.request);
        if (cached) return cached;
        const fresh = await fetch(event.request);
        if (fresh && fresh.ok && fresh.type === 'basic') {
          cache.put(event.request, fresh.clone()).then(() => pruneOlderVersions(cache, url));
        }
        return fresh;
      })
    );
    return;
  }

  event.respondWith(fetch(event.request));
});
