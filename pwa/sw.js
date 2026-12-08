/* PDF-Xploder service worker: the whole app is cached at install, so it works offline.
   Generated into the build by the pwa plugin in vite.config.ts (FILES, VERSION and CHANNEL are filled in). */
const FILES = self.__FILES__;
const VERSION = self.__VERSION__;
// "" for the released app, "dev" for the dev build that GitHub Pages serves under dev/ (CONTRIBUTING.md).
// Both share one origin, so each keeps its own app cache and the released app leaves dev/ to the dev build.
const CHANNEL = self.__CHANNEL__;
const PREFIX = CHANNEL ? `pdf-xploder-${CHANNEL}-` : 'pdf-xploder-';
const PRECACHE = `${PREFIX}${VERSION}`;
/** An app cache of this channel (any version): "pdf-xploder-<hash>", or "pdf-xploder-dev-<hash>" for dev. */
const isOwnPrecache = (key) => key.startsWith(PREFIX) && /^[0-9a-f]{12}$/.test(key.slice(PREFIX.length));
/** The dev build's files, which its own service worker handles. */
const DEV_SCOPE = CHANNEL ? null : new URL('dev/', self.registration.scope).href;
// Fonts and OCR data loaded on demand from versioned CDN URLs: they never change, so this cache is kept across versions.
const CDN_CACHE = 'pdf-xploder-cdn';
const CDN = 'https://cdn.jsdelivr.net/';
// Spelling dictionaries: not cached at install (they are large and many people never check spelling),
// but kept once fetched, across versions too (their names carry a hash of their content).
const DICT_CACHE = 'pdf-xploder-dictionaries';
const isDictionary = (url) => /\/assets\/dict-[\w-]+\.js$/.test(new URL(url).pathname);
/** The app shell; everything else (character maps, fonts) is cached best-effort so one failure does not stop the install. */
const isCore = (f) => f === './' || f === 'index.html' || /^assets\//.test(f) || f === 'manifest.webmanifest';

self.addEventListener('install', (e) => {
  e.waitUntil(
    (async () => {
      const cache = await caches.open(PRECACHE);
      await cache.addAll(FILES.filter(isCore));
      await Promise.allSettled(FILES.filter((f) => !isCore(f)).map((f) => cache.add(f)));
    })(),
  );
});

// A newer version waits until the user agrees to reload (the page asks it to take over then),
// so open tabs never mix files of two versions.
self.addEventListener('message', (e) => {
  if (e.data === 'skip-waiting') self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (isOwnPrecache(key) && key !== PRECACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

/** Cached copy if there is one, else the network (successful answers are kept in `cacheName`). */
async function cacheFirst(req, cacheName) {
  const hit = await caches.match(req, { cacheName, ignoreSearch: cacheName === PRECACHE });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    const copy = res.clone();
    caches.open(cacheName).then((c) => c.put(req, copy));
  }
  return res;
}

/** The network with a time limit; on failure, timeout or an error page, the cached app. */
async function navigate(req) {
  const cached = () => caches.match(new URL('index.html', self.registration.scope).href, { cacheName: PRECACHE });
  try {
    const res = await Promise.race([fetch(req), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))]);
    if (res.ok) return res;
    return (await cached()) ?? res;
  } catch {
    return (await cached()) ?? Response.error();
  }
}

// Files shared to the installed app (Android's share sheet, see share_target in the manifest):
// kept in a cache of their own until the page picks them up (lib/pwa.ts), then the app opens.
const SHARE_CACHE = `${PREFIX}shared`;

async function receiveShare(req) {
  const data = await req.formData();
  const cache = await caches.open(SHARE_CACHE);
  for (const key of await cache.keys()) await cache.delete(key);
  const files = data.getAll('files').filter((f) => typeof f !== 'string');
  for (const [i, f] of files.entries()) {
    const headers = { 'content-type': f.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(f.name) };
    await cache.put(new URL(`shared/${i}`, self.registration.scope).href, new Response(f, { headers }));
  }
  return Response.redirect(new URL(`./?shared=${files.length}`, self.registration.scope).href, 303);
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method === 'POST' && new URL(req.url).searchParams.has('share-target') && req.url.startsWith(self.registration.scope) && !(DEV_SCOPE && req.url.startsWith(DEV_SCOPE))) {
    e.respondWith(receiveShare(req));
    return;
  }
  if (req.method !== 'GET') return;
  const url = req.url;
  if (DEV_SCOPE && url.startsWith(DEV_SCOPE)) return;
  if (req.mode === 'navigate') e.respondWith(navigate(req));
  // Same-origin files belong to this version (precached, or added to its cache when fetched).
  else if (url.startsWith(self.registration.scope) && isDictionary(url)) e.respondWith(cacheFirst(req, DICT_CACHE));
  else if (url.startsWith(self.registration.scope)) e.respondWith(cacheFirst(req, PRECACHE));
  else if (url.startsWith(CDN)) e.respondWith(cacheFirst(req, CDN_CACHE));
});
