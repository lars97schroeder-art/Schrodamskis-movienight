// Damit die App auch ohne Netz startet: Seite, Schrift und Logos im Handy-Speicher.
// Immer zuerst das Netz fragen, damit Änderungen sofort ankommen.
const SPEICHER = 'movienight';
// Poster in einem eigenen Speicher: so kann die App die Bilder nicht verfügbarer Filme wieder löschen
const POSTER = 'movienight-poster';
async function posterHolen(req) {
  const speicher = await caches.open(POSTER);
  const da = await speicher.match(req.url);
  if (da) return da;
  try {
    const res = await fetch(req.url, { mode: 'cors', cache: 'no-store' }); // nicht zusätzlich im Browser-Cache
    if (res.ok) speicher.put(req.url, res.clone());
    return res;
  } catch (err) {
    return fetch(req);
  }
}
// Beim ersten Besuch steuert der Service Worker die Seite noch nicht: das Nötigste gleich mitspeichern
self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(SPEICHER).then((s) => s.addAll(['./', 'index.html', 'manifest.webmanifest', 'fonts/bricolage-latin.woff2', 'logos/wingo.svg']).catch(() => {})));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'GET' && url.hostname === 'image.tmdb.org') { e.respondWith(posterHolen(e.request)); return; }
  if (e.request.method !== 'GET' || url.origin !== location.origin || /\/data\/(filme|app|katalog|stamm|neu|angebote)\.json$/.test(url.pathname)) return;
  e.respondWith((async () => {
    const speicher = await caches.open(SPEICHER);
    try {
      const res = await fetch(e.request);
      if (res.ok) speicher.put(e.request, res.clone());
      return res;
    } catch (err) {
      return (await speicher.match(e.request, { ignoreSearch: true })) || Response.error();
    }
  })());
});
