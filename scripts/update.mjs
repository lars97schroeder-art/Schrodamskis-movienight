// Holt einmal täglich die verfügbaren Filme (Schweiz) und schreibt data/filme.json.
// Läuft als GitHub Action. Braucht das Secret TMDB_KEY (API-Key v3 oder Lese-Token v4).
import { writeFile, readFile, access } from 'node:fs/promises';

const KEY = process.env.TMDB_KEY;
if (!KEY) { console.error('TMDB_KEY fehlt'); process.exit(1); }

const REGION = 'CH';
const LANG = 'de-DE';
const MAX_SEITEN = 30;        // 20 Filme pro Seite
const MIN_DAUER = 60;         // Minuten

// Dienste, die angezeigt werden (Abo, gratis oder mit Werbung)
const DIENSTE = [
  /^amazon prime video/i, /^pluto tv/i, /^play suisse/i, /^srf/i, /^arte/i,
  /^3sat/i, /^zdf/i, /^ard mediathek/i, /^plex/i, /^joyn/i, /^rtl ?(\+|plus)/i, /^rakuten tv/i,
];
const istGewuenscht = (name) => DIENSTE.some((r) => r.test(name));
// Kurze Namen für die Anzeige
const kurzName = (name) => name
  .replace(/^Amazon Prime Video.*$/i, 'Prime Video')
  .replace(/ Mediathek$/i, '');

// Mediatheken über MediathekView (in der Schweiz frei abrufbar)
const MEDIATHEK_SENDER = { SRF: 'SRF Play', 'ARTE.DE': 'Arte', '3Sat': '3sat' };

// Wingo TV: Sender mit Replay. Namen wie in der Swisscom-Senderliste, bei Bedarf anpassen.
const WINGO_SENDER = [
  'SRF 1', 'SRF zwei', 'SRF info', '3+', '4+', '5+', '6+', 'TV24', 'TV25', 'S1',
  'Das Erste', 'ZDF', 'ZDFneo', 'One', '3sat', 'Arte Deutsch', 'ORF 1', 'ORF 2',
  'ProSieben', 'ProSieben MAXX', 'SAT.1', 'SAT.1 GOLD', 'Kabel eins', 'kabel eins CLASSICS',
  'RTL', 'RTL ZWEI', 'RTLup', 'VOX', 'VOXup', 'Nitro', 'sixx', 'Tele 5', 'Comedy Central', 'Disney Channel D',
];
const REPLAY_TAGE = 7;
const SCTV = 'https://services.sg101.prd.sctv.ch';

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
// Sender-Logos liegen im Projekt (logos/), Quelle: github.com/tv-logo/tv-logos
const SENDER_LOGOS = JSON.parse(await readFile(new URL('../logos/sender.json', import.meta.url), 'utf8'));
const MEDIATHEK_LOGO = { 'SRF Play': 'SRF 1', Arte: 'Arte Deutsch', '3sat': '3sat' };
// Logos der Streaming-Dienste im Projekt (gehen vor TMDB). hg = Hintergrund für helle Logos
const DIENST_LOGOS = JSON.parse(await readFile(new URL('../logos/dienste.json', import.meta.url), 'utf8'));
const dienstLogo = (name) => DIENST_LOGOS.find((d) => new RegExp(d.muster, 'i').test(name));

function logoFuer(name) {
  const eigenes = SENDER_LOGOS[name] ?? SENDER_LOGOS[MEDIATHEK_LOGO[name]];
  if (eigenes) return eigenes;
  const n = name.toLowerCase().replace(/ play$/, '');
  const d = alleDienste.find((p) => p.provider_name.toLowerCase().startsWith(n));
  return d?.logo_path ? 'https://image.tmdb.org/t/p/w92' + d.logo_path : '';
}

function wo(film, name, link, logo = '', extra = {}) {
  const neu = { name, link, gruppe: gruppe(name), ...extra };
  neu.logo = neu.gruppe === 'wingo'
    ? SENDER_LOGOS[name] ?? ''
    : dienstLogo(name)?.datei || logo || logoFuer(name);
  const hg = DIENST_LOGOS.find((d) => d.datei === neu.logo)?.hg;
  if (hg) neu.hg = hg;
  if (film.wo.some((w) => w.name === neu.name && w.gruppe === neu.gruppe)) return;
  film.wo.push(neu);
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
    // Joyn und RTL+ haben auch Bezahl-Abos: dort zählt nur, was gratis oder mit Werbung läuft.
    const abo = (ch.flatrate ?? []).filter((p) => !/joyn|rtl/i.test(p.provider_name));
    for (const p of [...abo, ...(ch.free ?? []), ...(ch.ads ?? [])]) {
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

// 3) Wingo TV: Programm der letzten Tage (Replay) über den TV-Dienst von Swisscom
const tag = (d) => d.toISOString().slice(0, 10).replace(/-/g, '') + '0000';

async function wingo() {
  let sender;
  try {
    sender = await (await fetch(`${SCTV}/portfolio/tv/channels`)).json();
  } catch (e) { console.warn('Senderliste nicht erreichbar:', e.message); return; }
  const gewaehlt = WINGO_SENDER
    .map((n) => sender.find((s) => s.Title === n) ?? sender.find((s) => s.Title.toLowerCase() === n.toLowerCase()))
    .filter(Boolean);
  const fehlt = WINGO_SENDER.filter((n) => !gewaehlt.some((s) => s.Title.toLowerCase() === n.toLowerCase()));
  if (fehlt.length) console.warn('Wingo-Sender nicht gefunden:', fehlt.join(', '));

  const jetzt = Date.now();
  const sendungen = [];
  const aufgaben = [];
  for (const s of gewaehlt) {
    for (let t = REPLAY_TAGE; t >= 0; t--) aufgaben.push({ s, t });
  }
  await parallel(aufgaben, 6, async ({ s, t }) => {
    const start = new Date(jetzt - t * 864e5);
    start.setUTCHours(0, 0, 0, 0);
    const ende = new Date(start.getTime() + 864e5);
    const url = `${SCTV}/catalog/tv/channels/list/(ids=${s.Identifier};start=${tag(start)};end=${tag(ende)};level=normal)`;
    try {
      const d = await (await fetch(url)).json();
      const kanal = d.Nodes?.Items?.find((i) => i.Kind === 'Channel');
      for (const b of kanal?.Content?.Nodes?.Items ?? []) {
        if (b.Kind !== 'Broadcast') continue;
        const von = Date.parse(b.Availabilities?.[0]?.AvailabilityStart);
        const bis = Date.parse(b.Availabilities?.[0]?.AvailabilityEnd);
        // schon gelaufen, noch im Replay, und lang genug für einen Film
        if (!(bis < jetzt && von > jetzt - REPLAY_TAGE * 864e5)) continue;
        if ((bis - von) / 6e4 < MIN_DAUER + 10) continue;
        sendungen.push({
          titel: b.Content.Description.Title,
          sender: s.Title,
          replayBis: new Date(von + REPLAY_TAGE * 864e5).toISOString(),
        });
      }
    } catch (e) { console.warn('Programm fehlt:', s.Title, e.message); }
  });

  // Gleiche Filme nur einmal pro Sender, mit der längsten Replay-Zeit
  const einmal = new Map();
  for (const x of sendungen) {
    const k = norm(x.titel) + '|' + x.sender;
    if (!einmal.has(k) || einmal.get(k).replayBis < x.replayBis) einmal.set(k, x);
  }
  let gefunden = 0;
  await parallel([...einmal.values()], 6, async (x) => {
    const s = await tmdb('/search/movie', { query: x.titel, language: LANG });
    const m = s?.results?.find((r) => norm(r.title) === norm(x.titel) || norm(r.original_title) === norm(x.titel));
    if (!m) return;
    const f = await details(m.id);
    if (!f) return;
    wo(f, x.sender, '', '', { gruppe: 'wingo', bis: x.replayBis });
    filme.set(f.id, f);
    gefunden++;
  });
  console.log(`Wingo: ${einmal.size} lange Sendungen, ${gefunden} Filme erkannt`);
}

// Wingo-Logo einmalig von der Wingo-Website holen (Favicon in gross)
async function wingoLogo() {
  const ziel = new URL('../logos/wingo.png', import.meta.url);
  try { await access(ziel); return; } catch {}
  try {
    const res = await fetch('https://www.google.com/s2/favicons?domain=www.wingo.ch&sz=128');
    if (res.ok) await writeFile(ziel, Buffer.from(await res.arrayBuffer()));
    console.log('Wingo-Logo gespeichert');
  } catch (e) { console.warn('Wingo-Logo nicht geladen:', e.message); }
}

await wingoLogo();
await streaming();
await mediatheken();
await wingo();

const liste = [...filme.values()].sort((a, b) => b.beliebt - a.beliebt);
await writeFile(
  new URL('../data/filme.json', import.meta.url),
  JSON.stringify({ stand: new Date().toISOString(), filme: liste }),
);
console.log('Gespeichert:', liste.length, 'Filme');
