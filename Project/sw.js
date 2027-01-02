// Keeps the app on the phone: the page and its program files (their names change with every
// build) are served from the cache, so later visits start at once and work offline. Meanwhile
// the page is asked for again: if there is a new build, it is stored, the page on screen is
// told, and the next visit opens it. A new build is stored only once all of its program
// files are in the cache, and the old build's files are dropped on a visit after that, so an
// update cut off half way (a phone going offline) still leaves a whole, working app. The user's
// own data (pool, decks, settings: localStorage) and the card images (cache "clo-images")
// are never touched here.
const CACHE = "clo-app";

// Files on their way into the cache, by address: when each is done.
const storing = new Map();

// Files named by their content: never changed, and stale once no page names them.
const byContent = (path) => /\.(js|wasm|gz)$/.test(path) && !path.endsWith("sw.js");

// The files a page needs (trunk and pool.py write them as href/src attributes).
function filesOf(html) {
  return [...new Set([...html.matchAll(/(?:href|src)="([^"]+\.(?:js|wasm|gz|svg|webmanifest))"/g)]
    .map((m) => new URL(m[1], self.registration.scope).href))];
}

// Stores `page` (a Response for the app's page) with every file it names; returns false,
// storing nothing new, if a file can't be downloaded. The files of the build stored before
// stay (a page of that build may be open and still start workers with them) until `tidy`.
async function storeBuild(page) {
  const cache = await caches.open(CACHE);
  const html = await page.clone().text();
  const files = filesOf(html);
  for (const f of files) {
    // Program files are named by content, so a cached one is current; the manifest and
    // icon keep their names, so they are downloaded again.
    const p = new URL(f).pathname;
    await storing.get(f);
    if (byContent(p) && await cache.match(f)) continue;
    try {
      const res = await fetch(f, { cache: "no-cache" });
      if (!res.ok) return false;
      await cache.put(f, res);
    } catch (_) {
      return false;
    }
  }
  await cache.put(self.registration.scope, page);
  return true;
}

// Drops the files that the stored page doesn't name (an older build's). (It names card files that
// are kept only once asked for with `data-at`.)
async function tidy() {
  const cache = await caches.open(CACHE);
  const page = await cache.match(self.registration.scope);
  if (!page) return;
  const html = await page.text();
  const asked = [...html.matchAll(/data-at="([^"]+)"/g)].map((m) => new URL(m[1], self.registration.scope).href);
  const keepNames = new Set([...filesOf(html), ...asked]);
  for (const old of await cache.keys()) {
    const p = new URL(old.url).pathname;
    if (byContent(p) && !keepNames.has(old.url)) await cache.delete(old);
  }
}

// Asks for the page again while the stored one (`had`, its text) opens.
async function refresh(req, had, client) {
  let res;
  try { res = await fetch(req, { cache: "no-cache" }); } catch (_) { return; } // offline
  if (!res.ok) return;
  if (await res.clone().text() === had) return tidy();
  if (await storeBuild(res)) (await self.clients.get(client))?.postMessage({ newVersion: true });
}

// On install, download the page and its files, so even the first visit leaves the app
// ready offline.
self.addEventListener("install", (e) => e.waitUntil((async () => {
  try {
    const page = await fetch(self.registration.scope, { cache: "no-cache" });
    if (page.ok) await storeBuild(page);
  } catch (_) { /* offline: the fetch handler stores the build later */ }
  await self.skipWaiting();
})()));
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

// (Not everything opened in a tab: the icon opened by itself used to be stored as the page.)
function isPage(url) {
  return url.pathname.endsWith("/") || url.pathname.endsWith(".html");
}

async function store(req, res) {
  try { await (await caches.open(CACHE)).put(req, res); } catch (_) { /* storage full */ }
}

// The stored answer to `what`, or else what `get` brings. Once in some hundreds of visits
// Chrome's storage didn't answer at all, to anyone, and the page waited for ever: after two
// seconds the server is asked instead. (Offline, waiting is all there is.)
async function keptOr(what, get) {
  const kept = caches.open(CACHE).then((c) => c.match(what)).catch(() => undefined);
  const hit = await Promise.race([kept, new Promise((r) => setTimeout(r, 2000))]);
  if (hit) return hit;
  try { return await get(); } catch (err) {
    const late = await kept;
    if (late) return late;
    throw err;
  }
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin || url.pathname.endsWith("sw.js")) return;
  if (isPage(url)) {
    e.respondWith((async () => {
      let fresh = false;
      const res = await keptOr(self.registration.scope, async () => {
        const page = await fetch(req, { cache: "no-cache" });
        fresh = true;
        return page;
      });
      if (!fresh) {
        const had = res.clone().text();
        e.waitUntil(had.then((h) => refresh(req.url, h, e.resultingClientId || e.clientId)));
      } else if (res.ok) {
        e.waitUntil(storeBuild(res.clone()));
      }
      return res;
    })());
  } else if (url.pathname.endsWith(".webmanifest") || url.pathname.endsWith(".svg")) {
    // Small files whose names don't change between builds: fresh when online, cached copy offline.
    e.respondWith((async () => {
      try {
        const res = await fetch(req, { cache: "no-cache" });
        if (res.ok) e.waitUntil(store(req, res.clone()));
        return res;
      } catch (_) {
        return (await (await caches.open(CACHE)).match(req)) || Response.error();
      }
    })());
  } else {
    e.respondWith(keptOr(req, async () => {
      let done;
      storing.set(req.url, new Promise((r) => { done = r; }));
      const finish = () => { storing.delete(req.url); done(); };
      let res;
      try { res = await fetch(req); } catch (err) { finish(); throw err; }
      // Kept as it comes in (the page needn't wait for that), so storeBuild doesn't download
      // it again; a file no stored page names is dropped by `tidy`.
      if (res.ok) e.waitUntil(store(req, res.clone()).then(finish));
      else finish();
      return res;
    }));
  }
});
