/**
 * Versioned Service Worker for Road Companion PWA.
 * Precaches the app shell + bundled Mozambique EN1 baseline corridor pack, cleans its own old caches on
 * activate, and exposes cache verification over postMessage. The road atlas is not cached here: the app
 * stores it, verified, in IndexedDB (src/atlas-loader.js).
 */

const CACHE_PREFIX = 'road-companion-';
const CACHE_VERSION = `${CACHE_PREFIX}v3.0.0`;
const ATLAS_PATH = '/data/atlas-v4/';
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './src/app.js',
  './src/geo.js',
  './src/speed-policy.js',
  './src/atlas-index.js',
  './src/atlas-loader.js',
  './src/locale-pt.js',
  './src/road-engine.js',
  './src/storage.js',
  './src/speech.js',
  './src/downloader.js',
  './src/traffic.js',
  './src/simulator.js',
  './data/mozambique-en1-maxixe.json',
  './data/mozambique-speed-blueprint-v3.json',
  './data/evidence/road-evidence.json',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then(cache => cache.addAll(APP_SHELL_ASSETS.map(a => new Request(a, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches
      .keys()
      .then(keys =>
        Promise.all(
          keys
            .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_VERSION)
            .map(key => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Only cache same-origin app shell & bundled datasets; leave external API calls (OSRM, Overpass, Traffic) to app logic
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes(ATLAS_PATH)) return;

  event.respondWith(
    caches.open(CACHE_VERSION).then(c => c.match(request, { ignoreSearch: true })).then(cached => {
      if (cached) return cached;

      return fetch(request)
        .then(networkRes => {
          if (networkRes && networkRes.status === 200 && networkRes.type === 'basic') {
            const copy = networkRes.clone();
            caches.open(CACHE_VERSION).then(cache => cache.put(request, copy));
          }
          return networkRes;
        })
        .catch(() => {
          if (request.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return new Response('Offline resource unavailable', {
            status: 503,
            statusText: 'Service Unavailable',
          });
        });
    }),
  );
});

self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (event.data?.type === 'CHECK_OFFLINE_CACHE') {
    event.waitUntil(
      caches.open(CACHE_VERSION).then(async cache => {
        const keys = await cache.keys();
        const cachedPaths = new Set(keys.map(r => new URL(r.url).pathname));
        const expected = APP_SHELL_ASSETS.map(a => new URL(a, self.registration.scope).pathname);
        const missing = expected.filter(p => !cachedPaths.has(p));
        const reply = {
          type: 'OFFLINE_CACHE_STATUS',
          cacheVersion: CACHE_VERSION,
          totalExpected: expected.length,
          cachedCount: expected.length - missing.length,
          missing,
          ready: missing.length === 0,
        };
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage(reply);
        } else if (event.source) {
          event.source.postMessage(reply);
        }
      }),
    );
  }
});