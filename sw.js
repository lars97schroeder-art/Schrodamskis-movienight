// Damit die App auch ohne Netz startet: Seite, Schrift und Logos im Handy-Speicher.
// Immer zuerst das Netz fragen, damit Änderungen sofort ankommen.
const SPEICHER = 'movienight';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.endsWith('/data/filme.json')) return;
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
