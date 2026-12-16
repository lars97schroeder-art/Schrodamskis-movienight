// Holt einmal täglich die verfügbaren Filme (Schweiz) und schreibt data/filme.json.
// Läuft als GitHub Action. Braucht das Secret TMDB_KEY (API-Key v3 oder Lese-Token v4).
import { writeFile } from 'node:fs/promises';

const KEY = process.env.TMDB_KEY;
if (!KEY) { console.error('TMDB_KEY fehlt'); process.exit(1); }

const REGION = 'CH';
const LANG = 'de-DE';
const MAX_SEITEN = 30;        // 20 Filme pro Seite
const MIN_DAUER = 60;         // Minuten

// Dienste, die angezeigt werden (Abo, gratis oder mit Werbung)
const DIENSTE = [
  /^amazon prime video/i, /^pluto tv/i, /^play suisse/i, /^srf/i, /^arte/i,
  /^3sat/i, /^zdf/i, /^ard mediathek/i, /^plex/i, /^joyn/i, /^rakuten tv/i,
];
const istGewuenscht = (name) => DIENSTE.some((r) => r.test(name));
// Kurze Namen für die Anzeige
const kurzName = (name) => name
  .replace(/^Amazon Prime Video.*$/i, 'Prime Video')
  .replace(/ Mediathek$/i, '');

// Mediatheken über MediathekView (in der Schweiz frei abrufbar)
const MEDIATHEK_SENDER = { SRF: 'SRF Play', 'ARTE.DE': 'Arte', '3Sat': '3sat' };

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function tmdb(pfad, params = {}) {
  const url = new URL('https://api.themoviedb.org/3' + pfad);
  const headers = { accept: 'application/json' };
  if (KEY.startsWith('eyJ')) headers.authorization = 'Bearer ' + KEY;
  else url.searchParams.set('api_key', KEY);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  for (let versuch = 0; versuch < 5; versuch++) {
    const res = await fetch(url, { headers });
    if (res.status === 429) { await pause(1500 * (versuch + 1)); continue; }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`TMDB ${res.status} bei ${pfad}`);
    return res.json();
  }
  throw new Error('TMDB: zu viele Anfragen');
}

async function parallel(liste, anzahl, fn) {
  const ergebnis = [];
  let i = 0;
  await Promise.all(Array.from({ length: anzahl }, async () => {
    while (i < liste.length) { const j = i++; ergebnis[j] = await fn(liste[j]); }
  }));
  return ergebnis;
}

const filme = new Map(); // tmdb-id -> Film

// Gruppe für die Einstellungen: 'prime' oder 'gratis' (alles Kostenlose gebündelt)
const gruppe = (name) => (/prime video/i.test(name) ? 'prime' : 'gratis');

// Logos aller Dienste in der Schweiz (von TMDB / JustWatch)
let alleDienste = [];
function logoFuer(name) {
  const n = name.toLowerCase().replace(/ play$/, '');
  const d = alleDienste.find((p) => p.provider_name.toLowerCase().startsWith(n));
  return d?.logo_path ? 'https://image.tmdb.org/t/p/w92' + d.logo_path : '';
}

function wo(film, name, link, logo = '') {
  if (film.wo.some((w) => w.name === name)) return;
  film.wo.push({ name, link, logo: logo || logoFuer(name), gruppe: gruppe(name) });
}

async function details(id) {
  const d = await tmdb(`/movie/${id}`, { language: LANG, append_to_response: 'watch/providers' });
  if (!d || !d.runtime || d.runtime < MIN_DAUER) return null;
  const film = filme.get(id) ?? {
    id,
    titel: d.title,
    jahr: (d.release_date || '').slice(0, 4),
    dauer: d.runtime,
    genres: d.genres.map((g) => g.name),
    text: d.overview || '',
    poster: d.poster_path ? 'https://image.tmdb.org/t/p/w342' + d.poster_path : '',
    beliebt: Math.round(d.popularity ?? 0),
    wo: [],
  };
  const ch = d['watch/providers']?.results?.[REGION];
  if (ch) {
    for (const p of [...(ch.flatrate ?? []), ...(ch.free ?? []), ...(ch.ads ?? [])]) {
      if (istGewuenscht(p.provider_name)) wo(film, kurzName(p.provider_name), ch.link,
        p.logo_path ? 'https://image.tmdb.org/t/p/w92' + p.logo_path : '');
    }
  }
  return film;
}

// 1) Streaming-Dienste über TMDB / JustWatch
async function streaming() {
  alleDienste = (await tmdb('/watch/providers/movie', { watch_region: REGION, language: LANG })).results;
  const gewaehlt = alleDienste.filter((p) => istGewuenscht(p.provider_name));
  console.log('Dienste:', gewaehlt.map((p) => `${p.provider_name} (${p.provider_id})`).join(', '));
  if (!gewaehlt.length) return;

  const ids = new Set();
  for (let seite = 1; seite <= MAX_SEITEN; seite++) {
    const r = await tmdb('/discover/movie', {
      watch_region: REGION,
      with_watch_providers: gewaehlt.map((p) => p.provider_id).join('|'),
      with_watch_monetization_types: 'flatrate|free|ads',
      'with_runtime.gte': MIN_DAUER,
      'vote_count.gte': 10,
      sort_by: 'popularity.desc',
      language: LANG,
      page: seite,
    });
    r.results.forEach((f) => ids.add(f.id));
    if (seite >= r.total_pages) break;
  }
  console.log('Streaming-Filme gefunden:', ids.size);

  await parallel([...ids], 8, async (id) => {
    const f = await details(id);
    if (f && f.wo.length) filme.set(id, f);
  });
}

// 2) Mediatheken über MediathekView, Abgleich mit TMDB für Kategorien und Poster
const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');

async function mediatheken() {
  for (const [sender, anzeige] of Object.entries(MEDIATHEK_SENDER)) {
    let treffer = [];
    try {
      const res = await fetch('https://mediathekviewweb.de/api/query', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({
          queries: [{ fields: ['channel'], query: sender }],
          sortBy: 'timestamp', sortOrder: 'desc', future: false,
          duration_min: MIN_DAUER * 60 + 900, offset: 0, size: 400,
        }),
      });
      treffer = (await res.json()).result?.results ?? [];
    } catch (e) {
      console.warn('MediathekView nicht erreichbar:', sender, e.message);
      continue;
    }
    // Nur Einträge, die nach Film aussehen
    treffer = treffer.filter((t) => /film|kino|movie|cinema|fernsehfilm/i.test(t.topic + ' ' + t.title));
    // Doppelte Titel entfernen (z. B. Audiodeskription, Originalversion)
    const gesehen = new Set();
    treffer = treffer.filter((t) => {
      const k = norm(t.title.replace(/\(.*?\)|-\s*(audiodeskription|originalversion|ov|mit untertitel).*$/gi, ''));
      if (gesehen.has(k)) return false;
      gesehen.add(k); return true;
    });

    let neu = 0;
    await parallel(treffer, 6, async (t) => {
      const titel = t.title.replace(/\(.*?\)|-\s*(audiodeskription|originalversion|ov|mit untertitel).*$/gi, '').trim();
      const s = await tmdb('/search/movie', { query: titel, language: LANG });
      const m = s?.results?.find((r) => norm(r.title) === norm(titel) || norm(r.original_title) === norm(titel));
      if (!m) return;
      const f = await details(m.id);
      if (!f) return;
      wo(f, anzeige, t.url_website);
      if (!filme.has(f.id)) neu++;
      filme.set(f.id, f);
    });
    console.log(`${anzeige}: ${treffer.length} Einträge, ${neu} neue Filme`);
  }
}

await streaming();
await mediatheken();

const liste = [...filme.values()].sort((a, b) => b.beliebt - a.beliebt);
await writeFile(
  new URL('../data/filme.json', import.meta.url),
  JSON.stringify({ stand: new Date().toISOString(), filme: liste }),
);
console.log('Gespeichert:', liste.length, 'Filme');
