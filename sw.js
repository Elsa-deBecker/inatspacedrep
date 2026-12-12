// Service worker: lets the app be installed to a phone's home screen and keeps it working
// offline. Only active when the app is served over https (GitHub Pages) or from localhost;
// opening index.html straight from disk works as before, without it.
//
//   App files (and Leaflet from the CDN): network first, so updates show up on the next load,
//     with the saved copy as the fallback when offline.
//   Photos and map tiles: saved the first time they're shown and served from the cache after
//     that, up to a limit (oldest dropped first). Offline, Study only picks photos saved here.
'use strict';

const SHELL = 'inatsr-shell-v1';
const PHOTOS = 'inatsr-photos-v1';
const TILES = 'inatsr-tiles-v1';
const MAX = { [PHOTOS]: 600, [TILES]: 1500 };

const SHELL_FILES = ['./', 'index.html', 'css/style.css', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
  ...['storage', 'sync', 'fsrs', 'optimize', 'inat', 'filters', 'similar', 'photos', 'maps',
    'scheduler', 'match', 'modes', 'practice', 'app'].map(n => `js/${n}.js`)];
const CDN = ['https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css'];
const PHOTO_HOSTS = ['inaturalist-open-data.s3.amazonaws.com', 'static.inaturalist.org'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    await cache.addAll(SHELL_FILES);
    // CORS requests, to match the page's (Leaflet is loaded with an integrity check).
    await Promise.all(CDN.map(async u => {
      try { const res = await fetch(u, { mode: 'cors' }); if (res.ok) await cache.put(u, res); } catch { /* fetched later */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keep = [SHELL, PHOTOS, TILES];
    for (const k of await caches.keys()) if (k.startsWith('inatsr-') && !keep.includes(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

const scopePath = () => new URL(self.registration.scope).pathname;

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if ((url.origin === location.origin && url.pathname.startsWith(scopePath())) || CDN.includes(req.url)) {
    e.respondWith(networkFirst(req));
  } else if (PHOTO_HOSTS.includes(url.hostname)) {
    e.respondWith(cacheFirst(req, PHOTOS));
  } else if (url.hostname === 'server.arcgisonline.com' ||
      (url.hostname === 'api.inaturalist.org' && /^\/v1\/(grid|taxon_ranges)\//.test(url.pathname))) {
    e.respondWith(cacheFirst(req, TILES));
  }
  // Everything else (iNat API, GitHub sync) goes straight to the network.
});

async function networkFirst(req) {
  const cache = await caches.open(SHELL);
  try {
    const res = await fetch(req);
    if (res.ok && res.type !== 'opaque') cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreSearch: true }) ||
      (req.mode === 'navigate' ? await cache.match('index.html') : null);
    if (hit) return hit;
    throw err;
  }
}

/**
 * Serve from the cache, else fetch and save. Fetches as CORS so the saved copy isn't an opaque
 * response (those can't be checked and take up a lot of quota); hosts that refuse CORS are
 * passed through without saving.
 */
async function cacheFirst(req, name) {
  const cache = await caches.open(name);
  const hit = await cache.match(req.url);
  if (hit) return hit;
  let res;
  try { res = await fetch(req.url, { mode: 'cors', credentials: 'omit' }); }
  catch { return fetch(req); }
  if (res.ok) {
    await cache.put(req.url, res.clone());
    trimSoon(name);
  }
  return res;
}

// Trim a cache to its limit every so often (not on every write), dropping the oldest entries.
const puts = {};
async function trimSoon(name) {
  puts[name] = (puts[name] || 0) + 1;
  if (puts[name] % 25) return;
  const cache = await caches.open(name);
  const keys = await cache.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX[name]))) await cache.delete(k);
}
