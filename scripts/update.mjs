// Holt einmal täglich die verfügbaren Filme (Schweiz) und schreibt data/filme.json.
// Läuft als GitHub Action. Braucht keinen Schlüssel.
// Quellen: JustWatch (Streaming, Poster, Infos), MediathekView (SRF, Arte, 3sat),
// Swisscom TV-Programm (Wingo-Replay).
import { writeFile, readFile, access } from 'node:fs/promises';

const LAND = 'CH';
const SPRACHE = 'de';
// Wie viele Seiten (je 100 beliebte Filme) pro Dienst geholt werden
const SEITEN = { prv: 4 };    // Prime: 400, alle anderen: SEITEN_STANDARD
const SEITEN_STANDARD = 2;
const MIN_DAUER = 60;         // Minuten

// Dienste bei JustWatch (Kürzel aus der Schweizer Anbieterliste)
// prv Prime Video, pys Play Suisse, zdf ZDF, art Arte, ptv Pluto TV, plx Plex,
// wki Rakuten TV (nur gratis mit Werbung), ntz Netzkino
const DIENSTE = ['prv', 'pys', 'zdf', 'art', 'ptv', 'plx', 'wki', 'ntz'];
const ARTEN = ['FLATRATE', 'FREE', 'ADS'];   // Abo, gratis, gratis mit Werbung
const kurzName = (name) => name.replace(/^Amazon Prime Video.*$/i, 'Prime Video');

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

// Genres von JustWatch auf Deutsch
const GENRES = {
  act: 'Action', ani: 'Animation', cmy: 'Komödie', crm: 'Krimi', doc: 'Dokumentarfilm',
  drm: 'Drama', fml: 'Familie', fnt: 'Fantasy', hst: 'Historie', hrr: 'Horror',
  msc: 'Musik', rma: 'Liebesfilm', scf: 'Science-Fiction', spt: 'Sport', trl: 'Thriller',
  war: 'Kriegsfilm', wsn: 'Western', rly: 'Reality-TV',
};

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- JustWatch ---------- */
const ABFRAGE = `
query Filme($country: Country!, $language: Language!, $first: Int!, $offset: Int, $filter: TitleFilter) {
  popularTitles(country: $country, filter: $filter, first: $first, offset: $offset, sortBy: POPULAR, sortRandomSeed: 0) {
    edges { node {
      id
      objectType
      content(country: $country, language: $language) {
        title
        originalReleaseYear
        runtime
        shortDescription
        genres { shortName }
        posterUrl(profile: S332, format: JPG)
      }
      offers(country: $country, platform: WEB, filter: { bestOnly: false }) {
        monetizationType
        standardWebURL
        package { shortName clearName icon(profile: S100, format: PNG) }
      }
    } }
  }
}`;

async function justwatch(filter, first, offset = 0) {
  for (let versuch = 0; versuch < 5; versuch++) {
    const res = await fetch('https://apis.justwatch.com/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: ABFRAGE,
        variables: { country: LAND, language: SPRACHE, first, offset: offset || null, filter },
      }),
    });
    if (res.status === 429 || res.status >= 500) { await pause(2000 * (versuch + 1)); continue; }
    const d = await res.json();
    if (d.errors) throw new Error('JustWatch: ' + JSON.stringify(d.errors).slice(0, 300));
    return d.data.popularTitles.edges.map((e) => e.node);
  }
  throw new Error('JustWatch antwortet nicht');
}

async function parallel(liste, anzahl, fn) {
  const ergebnis = [];
  let i = 0;
  await Promise.all(Array.from({ length: anzahl }, async () => {
    while (i < liste.length) { const j = i++; ergebnis[j] = await fn(liste[j]); }
  }));
  return ergebnis;
}

/* ---------- Logos ---------- */
// Sender-Logos liegen im Projekt (logos/), Quelle: github.com/tv-logo/tv-logos
const SENDER_LOGOS = JSON.parse(await readFile(new URL('../logos/sender.json', import.meta.url), 'utf8'));
const MEDIATHEK_LOGO = { 'SRF Play': 'SRF 1', Arte: 'Arte Deutsch', '3sat': '3sat' };
// Logos der Streaming-Dienste im Projekt (gehen vor). hg = Hintergrund für helle Logos
const DIENST_LOGOS = JSON.parse(await readFile(new URL('../logos/dienste.json', import.meta.url), 'utf8'));
const dienstLogo = (name) => DIENST_LOGOS.find((d) => new RegExp(d.muster, 'i').test(name));

/* ---------- Filme sammeln ---------- */
const filme = new Map(); // JustWatch-ID -> Film
const gruppe = (name) => (/prime video/i.test(name) ? 'prime' : 'gratis');

function wo(film, name, link, logo = '', extra = {}) {
  const neu = { name, link, gruppe: gruppe(name), ...extra };
  neu.logo = neu.gruppe === 'wingo'
    ? SENDER_LOGOS[name] ?? ''
    : dienstLogo(name)?.datei || SENDER_LOGOS[MEDIATHEK_LOGO[name]] || logo;
  const hg = DIENST_LOGOS.find((d) => d.datei === neu.logo)?.hg;
  if (hg) neu.hg = hg;
  if (film.wo.some((w) => w.name === neu.name && w.gruppe === neu.gruppe)) return;
  film.wo.push(neu);
}

// Macht aus einem JustWatch-Eintrag einen Film (oder null, wenn er nicht passt)
function film(node, rang) {
  const c = node.content;
  if (node.objectType !== 'MOVIE' || !c?.runtime || c.runtime < MIN_DAUER) return null;
  const f = filme.get(node.id) ?? {
    id: node.id,
    titel: c.title,
    jahr: c.originalReleaseYear ? String(c.originalReleaseYear) : '',
    dauer: c.runtime,
    genres: (c.genres ?? []).map((g) => GENRES[g.shortName]).filter(Boolean),
    text: c.shortDescription || '',
    poster: c.posterUrl ? 'https://images.justwatch.com' + c.posterUrl : '',
    rang,
    wo: [],
  };
  f.rang = Math.min(f.rang, rang);
  // Angebote bei unseren Diensten, die im Abo oder gratis laufen (keine Leih- oder Kauf-Angebote)
  for (const o of node.offers ?? []) {
    if (!DIENSTE.includes(o.package.shortName) || !ARTEN.includes(o.monetizationType)) continue;
    const icon = o.package.icon ? 'https://images.justwatch.com' + o.package.icon : '';
    wo(f, kurzName(o.package.clearName), o.standardWebURL, icon);
  }
  return f;
}

// Sucht einen Film nach Titel (für Mediatheken und Wingo)
const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');
async function suche(titel) {
  try {
    const treffer = await justwatch({ searchQuery: titel, objectTypes: ['MOVIE'] }, 5);
    return treffer.find((n) => n.content && norm(n.content.title) === norm(titel)) ?? null;
  } catch (e) {
    console.warn('Suche fehlgeschlagen:', titel, e.message);
    return null;
  }
}

// 1) Streaming-Dienste: die beliebtesten Filme, für jeden Dienst einzeln.
// So kommen auch die Gratis-Dienste zum Zug und gehen nicht unter Prime unter.
// Der Rang innerhalb des Dienstes mischt die Dienste später gleichmässig.
async function streaming() {
  for (const dienst of DIENSTE) {
    let rang = 0, vorher = filme.size;
    for (let seite = 0; seite < (SEITEN[dienst] ?? SEITEN_STANDARD); seite++) {
      let nodes;
      try {
        nodes = await justwatch({ objectTypes: ['MOVIE'], packages: [dienst] }, 100, seite * 100);
      } catch (e) { console.warn('Dienst fehlt:', dienst, e.message); break; }
      for (const n of nodes) {
        const f = film(n, rang++);
        if (f && f.wo.length) filme.set(f.id, f);
      }
      if (nodes.length < 100) break;
      await pause(300);
    }
    console.log(`${dienst}: ${filme.size - vorher} neue Filme`);
  }
  console.log('Streaming-Filme:', filme.size);
}

// 2) Mediatheken über MediathekView, Abgleich mit JustWatch für Poster und Kategorien
const sauber = (t) => t.replace(/\(.*?\)|-\s*(audiodeskription|originalversion|ov|mit untertitel).*$/gi, '').trim();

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
    // Nur Einträge, die nach Film aussehen, jeden Titel nur einmal
    const gesehen = new Set();
    treffer = treffer
      .filter((t) => /film|kino|movie|cinema|fernsehfilm/i.test(t.topic + ' ' + t.title))
      .filter((t) => { const k = norm(sauber(t.title)); return !gesehen.has(k) && gesehen.add(k); });

    let neu = 0;
    await parallel(treffer, 4, async (t) => {
      const n = await suche(sauber(t.title));
      const f = n && film(n, 5000);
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
  await parallel([...einmal.values()], 4, async (x) => {
    const n = await suche(x.titel);
    const f = n && film(n, 5000);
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
    if (res.ok) { await writeFile(ziel, Buffer.from(await res.arrayBuffer())); console.log('Wingo-Logo gespeichert'); }
  } catch (e) { console.warn('Wingo-Logo nicht geladen:', e.message); }
}

const NUR = process.env.NUR; // zum Testen: NUR=streaming holt nur die Streaming-Filme
await wingoLogo();
await streaming();
if (NUR !== 'streaming') {
  await mediatheken();
  await wingo();
}

const liste = [...filme.values()].sort((a, b) => a.rang - b.rang).map(({ rang, ...f }) => f);
await writeFile(
  new URL('../data/filme.json', import.meta.url),
  JSON.stringify({ stand: new Date().toISOString(), filme: liste }),
);
console.log('Gespeichert:', liste.length, 'Filme');
