// Ersatz-Update ohne TMDB-Schlüssel (nur JustWatch). Läuft, solange das GitHub-Secret TMDB_TOKEN fehlt.
// Das eigentliche Update ist scripts/update.mjs.
//
// Quellen: JustWatch (Streaming, Poster, Infos), MediathekView (SRF, Arte, 3sat),
// Swisscom TV-Programm (Wingo TV plus, 7 Tage Replay), Wikidata (Filmreihen).
//
// data/filme.json ist gleichzeitig die Datenbank: Jeder Film, der einmal auftaucht,
// bleibt drin. Was gerade nirgends läuft, hat eine leere Liste "wo" und wird in der App
// nur über die Suche und bei den Filmreihen gezeigt (ausgegraut).
import { writeFile, readFile } from 'node:fs/promises';

const LAND = 'CH';
const SPRACHE = 'de';
const MIN_DAUER = 60;         // Minuten

// Dienste bei JustWatch (Kürzel aus der Schweizer Anbieterliste)
// prv Prime Video, pys Play Suisse, zdf ZDF, art Arte, ptv Pluto TV, plx Plex,
// wki Rakuten TV (nur gratis mit Werbung), ntz Netzkino
const DIENSTE = ['prv', 'pys', 'zdf', 'art', 'ptv', 'plx', 'wki', 'ntz'];
const ARTEN = ['FLATRATE', 'FREE', 'ADS'];   // Abo, gratis, gratis mit Werbung
// Wie viele Seiten (je 100 beliebte Filme) pro Dienst geholt werden
const SEITEN = { prv: 4 };
const SEITEN_STANDARD = 2;
const kurzName = (name) => name.replace(/^Amazon Prime Video.*$/i, 'Prime Video');

// Mediatheken über MediathekView (in der Schweiz frei abrufbar)
const MEDIATHEK_SENDER = { SRF: 'SRF Play', ARD: 'ARD Mediathek', 'ARTE.DE': 'Arte', '3Sat': '3sat' };
// Die dritten Programme der ARD: ihre Filme liegen auch in der ARD Mediathek (z. B. NDR-Filme wie „Prange“)
const ARD_DRITTE = ['NDR', 'WDR', 'BR', 'SWR', 'MDR', 'HR', 'RBB', 'SR'];
for (const s of ARD_DRITTE) MEDIATHEK_SENDER[s] = 'ARD Mediathek';
// Bei den Dritten gibt es kein Thema „Film“: ein Einzelfilm hat als Thema seinen eigenen Titel.
// Sendereihen, Talk, Musik und Sport fallen über diese Wörter raus.
const KEIN_FILM = /\||\bvom\b|\d{1,2}\.\d{1,2}\.|folge|talk|show|live|konzert|spezial|magazin|sport|landesschau|hier und heute|riverboat|musikanten|bigband|gala|nachrichten|reportage|im osten/i;

// Wingo TV plus: Sender mit Spielfilmen (Liste von wingo.ch), 7 Tage zurückspulen
const WINGO_SENDER = JSON.parse(await readFile(new URL('./wingo-sender.json', import.meta.url), 'utf8'));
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
const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');
const heute = new Date().toISOString();

// Sicherheitsnetz: keine Anfrage darf hängen, und nach 20 Minuten werden nur noch
// die nötigsten Abfragen gemacht. So speichert jeder Lauf zuverlässig.
const START = Date.now();
const zeitUebrig = (minuten = 20) => Date.now() - START < minuten * 60e3;
const _fetch = globalThis.fetch;
globalThis.fetch = (url, opt = {}) => _fetch(url, { signal: AbortSignal.timeout(30e3), ...opt });

async function parallel(liste, anzahl, fn) {
  const ergebnis = [];
  let i = 0;
  await Promise.all(Array.from({ length: anzahl }, async () => {
    while (i < liste.length) { const j = i++; ergebnis[j] = await fn(liste[j]); }
  }));
  return ergebnis;
}

/* ---------- Datenbank laden ---------- */
const DATEI = new URL('../data/filme.json', import.meta.url);
const alt = JSON.parse(await readFile(DATEI, 'utf8').catch(() => '{}'));
const filme = new Map();        // JustWatch-ID -> Film
const ohneRang = { wingo: new Set(), mediathek: new Set() };
const warDa = new Set();        // gestern schon verfügbar
for (const f of alt.filme ?? []) {
  if (f.wo?.length) warDa.add(f.id);
  // Was gestern verfügbar war, merken; heute wird neu ermittelt
  if (f.wo?.length) { f.zuletzt = alt.stand; f.zuletztBei = [...new Set(f.wo.map((w) => w.name))]; }
  f.wo = [];
  f.rang = 1e6;
  filme.set(f.id, f);
}
const kurzHash = (t) => { let h = 5381; for (const c of t) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0; return h.toString(36); };
const nachTitel = () => {
  const m = new Map();
  for (const f of filme.values()) {
    // Eigene Mediathek-/TV-Einträge: nach einer Woche wieder bei JustWatch probieren (vielleicht kennt es den Film inzwischen)
    // (verteilt auf 7–13 Tage, damit nicht alle am selben Tag dran sind)
    const tage = 7 + parseInt(kurzHash(f.id), 36) % 7;
    if (/^(mv|tv)/.test(f.id) && !(f.gesucht && new Date(heute) - new Date(f.gesucht) < tage * 864e5)) continue;
    m.set(norm(f.titel), f);
  }
  return m;
};
let titelIndex = nachTitel();
console.log('Datenbank:', filme.size, 'Filme');

/* ---------- JustWatch ---------- */
const ABFRAGE = `
query Filme($country: Country!, $language: Language!, $first: Int!, $offset: Int, $filter: TitleFilter) {
  popularTitles(country: $country, filter: $filter, first: $first, offset: $offset, sortBy: POPULAR, sortRandomSeed: 0) {
    edges { node {
      id
      objectType
      content(country: $country, language: $language) {
        title
        originalTitle
        originalReleaseYear
        runtime
        shortDescription
        genres { shortName }
        posterUrl(profile: S332, format: JPG)
        externalIds { imdbId }
        scoring { imdbScore imdbVotes }
        clips { provider externalId }
      }
      offers(country: $country, platform: WEB, filter: { bestOnly: false }) {
        monetizationType
        standardWebURL
        availableFromTime
        availableToTime
        package { shortName clearName icon(profile: S100, format: PNG) }
      }
    } }
  }
}`;

let jwGebremst = false; // JustWatch hat in diesem Lauf gedrosselt: keine weiteren Einzelsuchen
async function justwatch(filter, first, offset = 0) {
  for (let versuch = 0; versuch < 4; versuch++) {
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
  jwGebremst = true;
  throw new Error('JustWatch antwortet nicht');
}

/* ---------- Logos ---------- */
const DIENST_LOGOS = JSON.parse(await readFile(new URL('../logos/dienste.json', import.meta.url), 'utf8'));
const SENDER_LOGOS = JSON.parse(await readFile(new URL('../logos/sender.json', import.meta.url), 'utf8'));
const MEDIATHEK_LOGO = { 'SRF Play': 'SRF 1', 'ARD Mediathek': 'Das Erste', Arte: 'Arte Deutsch', '3sat': '3sat' };
const dienstLogo = (name) => DIENST_LOGOS.find((d) => new RegExp(d.muster, 'i').test(name));

/* ---------- Filme sammeln ---------- */
const gruppe = (name) => (/prime video/i.test(name) ? 'prime' : 'gratis');

function wo(film, eintrag) {
  const neu = { gruppe: gruppe(eintrag.name), ...eintrag };
  if (neu.gruppe !== 'wingo') {
    neu.logo = dienstLogo(neu.name)?.datei || SENDER_LOGOS[MEDIATHEK_LOGO[neu.name]] || neu.logo || '';
    const hg = DIENST_LOGOS.find((d) => d.datei === neu.logo)?.hg;
    if (hg) neu.hg = hg;
  }
  if (film.wo.some((w) => w.name === neu.name && w.gruppe === neu.gruppe)) return;
  film.wo.push(neu);
}

// Übernimmt einen JustWatch-Eintrag in die Datenbank (oder null, wenn es kein Spielfilm ist)
function film(node, rang = 1e6) {
  const c = node.content;
  if (node.objectType !== 'MOVIE' || !c?.runtime || c.runtime < MIN_DAUER) return null;
  const f = filme.get(node.id) ?? { id: node.id, wo: [], rang };
  Object.assign(f, {
    titel: c.title,
    jahr: c.originalReleaseYear ? String(c.originalReleaseYear) : '',
    dauer: c.runtime,
    genres: (c.genres ?? []).map((g) => GENRES[g.shortName]).filter(Boolean),
    text: c.shortDescription || f.text || '',
    poster: c.posterUrl ? 'https://images.justwatch.com' + c.posterUrl : f.poster || '',
    imdb: c.externalIds?.imdbId || f.imdb || '',
    bewertung: c.scoring?.imdbScore ? Math.round(c.scoring.imdbScore * 10) / 10 : f.bewertung,
    stimmen: c.scoring?.imdbVotes || f.stimmen,
    // Trailer: erstes YouTube-Video, das JustWatch kennt ('' = gibt es keinen)
    trailer: c.clips ? (c.clips.find((k) => k.provider === 'YOUTUBE')?.externalId || '') : f.trailer ?? '',
    aktualisiert: heute,
  });
  f.rang = Math.min(f.rang ?? 1e6, rang);
  // Angebote bei unseren Diensten, die im Abo oder gratis laufen (keine Leih- oder Kauf-Angebote)
  for (const o of node.offers ?? []) {
    if (!DIENSTE.includes(o.package.shortName) || !ARTEN.includes(o.monetizationType)) continue;
    const icon = o.package.icon ? 'https://images.justwatch.com' + o.package.icon : '';
    const eintrag = { name: kurzName(o.package.clearName), link: o.standardWebURL, logo: icon };
    // Ablaufdatum nur, wenn es in absehbarer Zeit liegt (manche Dienste melden "bis 2099")
    if (o.availableToTime && new Date(o.availableToTime) - new Date(heute) < 400 * 864e5) eintrag.bis = o.availableToTime;
    if (o.availableFromTime) eintrag.ab = o.availableFromTime;
    wo(f, eintrag);
  }
  filme.set(f.id, f);
  return f;
}

// Sucht einen Film nach Titel: zuerst in der Datenbank, sonst bei JustWatch
const erstesWort = (t) => { const w = norm(String(t || '').split(/[\s:–-]+/).find((x) => norm(x).length >= 5) || ''); return w; };
// jahr (wenn bekannt) hilft, wenn der Titel im TV etwas anders heisst als bei JustWatch
async function suche(titel, jahr) {
  const bekannt = titelIndex.get(norm(titel));
  if (bekannt) return bekannt;
  if (!zeitUebrig() || jwGebremst) return null; // Zeit knapp oder gedrosselt: Film kommt ohne JustWatch-Angaben rein, nächstes Mal neu versuchen
  try {
    const treffer = (await justwatch({ searchQuery: titel, objectTypes: ['MOVIE'] }, 5)).filter((t) => t.content);
    const k = norm(titel);
    const aehnlich = (a) => { a = norm(a || ''); return a.length > 3 && k.length > 3 && (a.includes(k) || k.includes(a)); };
    const n = treffer.find((t) => norm(t.content.title) === k || norm(t.content.originalTitle || '') === k)
      || (jahr && treffer.find((t) => Math.abs((t.content.originalReleaseYear || 0) - jahr) <= 1
        && (aehnlich(t.content.title) || aehnlich(t.content.originalTitle))))
      // gleiches Jahr und gleiches erstes Wort, z. B. "Transformers 5: The Last Knight" = "Transformers: The Last Knight"
      || (jahr && treffer.find((t) => t.content.originalReleaseYear === jahr
        && [t.content.title, t.content.originalTitle].some((x) => erstesWort(x) && erstesWort(x) === erstesWort(titel))));
    const f = n && film(n);
    if (f) titelIndex.set(norm(titel), f);
    return f;
  } catch (e) {
    console.warn('Suche fehlgeschlagen:', titel, e.message);
    return null;
  }
}

// 1) Streaming-Dienste: die beliebtesten Filme, für jeden Dienst einzeln.
// So kommen auch die Gratis-Dienste zum Zug und gehen nicht unter Prime unter.
async function streaming() {
  for (const dienst of DIENSTE) {
    let rang = 0, anzahl = 0;
    for (let seite = 0; seite < (SEITEN[dienst] ?? SEITEN_STANDARD); seite++) {
      let nodes;
      try {
        nodes = await justwatch({ objectTypes: ['MOVIE'], packages: [dienst] }, 100, seite * 100);
      } catch (e) { console.warn('Dienst fehlt:', dienst, e.message); break; }
      for (const n of nodes) if (film(n, rang++)) anzahl++;
      if (nodes.length < 100) break;
      await pause(300);
    }
    console.log(`${dienst}: ${anzahl} Filme`);
  }
  titelIndex = nachTitel();
}

// 2) Mediatheken über MediathekView
// Film aus der Mediathek, den JustWatch nicht kennt (oft deutsche Fernsehfilme, Krimis, Dokus):
// trotzdem aufnehmen, mit den Angaben der Mediathek (ohne Poster und IMDb)
function mediathekFilm(t, titel) {
  const id = 'mv' + kurzHash(norm(titel));
  let f = filme.get(id);
  if (!f) { f = { id, wo: [], rang: 1e6 }; filme.set(id, f); }
  titelIndex.set(norm(titel), f);
  if (zeitUebrig() && !jwGebremst) f.gesucht = heute; // nur wenn wirklich bei JustWatch gesucht wurde
  const genres = ['Fernsehfilm'];
  if (/krimi|tatort|polizeiruf|mord|kommissar/i.test(t.topic + ' ' + t.title)) genres.unshift('Krimi');
  if (/kom(ö|oe)die|lustig/i.test(t.topic + ' ' + (t.description || ''))) genres.push('Komödie');
  if (/dokumentarfilm|\bdoku\b/i.test(t.title + ' ' + t.topic)) genres.splice(0, genres.length, 'Dokumentarfilm');
  const jahr = (t.title.match(/(?:spielfilm|fernsehfilm|dokumentarfilm)\b[^«»]*?\b((?:19|20)\d\d)\b/i) || [])[1];
  Object.assign(f, {
    titel, jahr: f.jahr || jahr || '', dauer: Math.round(t.duration / 60), genres,
    text: (t.description || f.text || '').replace(/\s+/g, ' ').trim(), poster: f.poster || '', imdb: f.imdb || '',
  });
  return f;
}
const sauber = (t) => t
  .replace(/^«([^»]+)».*$/, '$1')
  .replace(/\s*[-–]\s*(spielfilm|fernsehfilm|dokumentarfilm|tv-drama|tv-film|der neue fall)\b.*$/i, '')
  .replace(/\(.*?\)|-\s*(audiodeskription|originalversion|ov|mit untertitel).*$/gi, '')
  .replace(/[«»„“"]/g, '')
  .replace(/\s*[–-]\s*(schweizer klassiker|schweizer film|filmzyklus|sommerkino|kinofilm)\b.*$/i, '')
  .replace(/[\s–-]+$/, '').trim();

const eigenerTitel = (t) => { const a = norm(sauber(t.title)), b = norm(t.topic); return a && b && (a.startsWith(b) || b.startsWith(a)); };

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
          duration_min: MIN_DAUER * 60 + 900, duration_max: ARD_DRITTE.includes(sender) ? 140 * 60 : undefined,
          offset: 0, size: sender === 'ARD' ? 800 : 400,
        }),
      });
      treffer = (await res.json()).result?.results ?? [];
    } catch (e) {
      console.warn('MediathekView nicht erreichbar:', sender, e.message);
      continue;
    }
    const gesehen = new Set();
    treffer = treffer
      .filter((t) => /film|kino|movie|cinema|fernsehfilm|tatort|polizeiruf|krimi/i.test(t.topic + ' ' + t.title)
        || (ARD_DRITTE.includes(sender) && eigenerTitel(t) && !KEIN_FILM.test(t.topic + ' ' + t.title)))
      .filter((t) => !/trailer|premiere|making.of|hörfassung|parlament|arena|debatte|abstimmung|filmpreis|preisverleihung|preis des|info extra|regierungserkl/i.test(t.title))
      .map((t) => ({ ...t, name: /^(tatort|polizeiruf 110)$/i.test(t.topic) ? `${t.topic}: ${sauber(t.title)}` : sauber(t.title) }))
      .filter((t) => { const k = norm(t.name); return !gesehen.has(k) && gesehen.add(k); });

    let gefunden = 0, eigene = 0;
    await parallel(treffer, 4, async (t) => {
      let f = await suche(t.name);
      if (!f) { f = mediathekFilm(t, t.name); eigene++; }
      wo(f, { name: anzeige, link: t.url_website });
      ohneRang.mediathek.add(f);
      gefunden++;
    });
    console.log(`${anzeige} (${sender}): ${treffer.length} Einträge, ${gefunden} Filme (davon ${eigene} nur aus der Mediathek)`);
  }
}

// 3) Wingo TV plus: Spielfilme der letzten 7 Tage aus dem TV-Programm
const tag = (d) => d.toISOString().slice(0, 10).replace(/-/g, '') + '0000';
const istSpielfilm = (b) => b.Relations?.some((r) => r.Role === 'Genre' && String(r.TargetIdentifier).startsWith('100.'));

async function wingo() {
  const jetzt = Date.now();
  const sendungen = [];
  const aufgaben = [];
  for (const s of WINGO_SENDER) for (let t = REPLAY_TAGE; t >= 0; t--) aufgaben.push({ s, t });

  await parallel(aufgaben, 6, async ({ s, t }) => {
    const start = new Date(jetzt - t * 864e5);
    start.setUTCHours(0, 0, 0, 0);
    const ende = new Date(start.getTime() + 864e5);
    const url = `${SCTV}/catalog/tv/channels/list/(ids=${s.id};start=${tag(start)};end=${tag(ende)};level=normal)`;
    try {
      const d = await (await fetch(url)).json();
      const kanal = d.Nodes?.Items?.find((i) => i.Kind === 'Channel');
      for (const b of kanal?.Content?.Nodes?.Items ?? []) {
        if (b.Kind !== 'Broadcast' || !istSpielfilm(b)) continue;
        const von = Date.parse(b.Availabilities?.[0]?.AvailabilityStart);
        const bis = Date.parse(b.Availabilities?.[0]?.AvailabilityEnd);
        // schon gelaufen und noch im Replay
        if (!(bis < jetzt && von > jetzt - REPLAY_TAGE * 864e5)) continue;
        if ((bis - von) / 6e4 < MIN_DAUER) continue;
        const info = b.Content.Description;
        sendungen.push({
          titel: info.Title, sender: s, von, dauer: Math.round((bis - von) / 6e4),
          jahr: Number(String(info.ReleaseDate || '').slice(0, 4)) || 0, text: info.Summary || info.ShortSummary || '',
        });
      }
    } catch (e) { console.warn('Programm fehlt:', s.name, e.message); }
  });

  // Gleicher Film auf gleichem Sender: nur die letzte Ausstrahlung (am längsten im Replay)
  const einmal = new Map();
  for (const x of sendungen) {
    const k = norm(x.titel) + '|' + x.sender.id;
    if (!einmal.has(k) || einmal.get(k).von < x.von) einmal.set(k, x);
  }
  let gefunden = 0, nurTv = 0;
  const tvFilm = (x) => {
    nurTv++;
    const id = 'tv' + kurzHash(norm(x.titel));
    const f = filme.get(id) ?? { id, wo: [], rang: 1e6, poster: '', imdb: '' };
    Object.assign(f, { titel: x.titel, jahr: x.jahr ? String(x.jahr) : f.jahr || '', dauer: x.dauer, genres: f.genres?.length ? f.genres : ['Spielfilm'], text: x.text || f.text || '' });
    if (zeitUebrig() && !jwGebremst) f.gesucht = heute;
    filme.set(id, f); titelIndex.set(norm(x.titel), f);
    return f;
  };
  await parallel([...einmal.values()], 4, async (x) => {
    // Unbekannt bei JustWatch: trotzdem zeigen, mit den Angaben aus dem TV-Programm
    const f = (await suche(x.titel, x.jahr)) || tvFilm(x);
    wo(f, {
      name: x.sender.name,
      gruppe: 'wingo',
      logo: x.sender.logo,
      lief: new Date(x.von).toISOString(),
      bis: new Date(x.von + REPLAY_TAGE * 864e5).toISOString(),
    });
    ohneRang.wingo.add(f);
    gefunden++;
  });
  console.log(`Wingo: ${einmal.size} Spielfilme im Replay, ${gefunden} übernommen (davon ${nurTv} nur aus dem TV-Programm)`);
}

// 4) Filmreihen über Wikidata (anhand der IMDb-Nummer)
async function wikidata(sparql) {
  const res = await fetch('https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(sparql), {
    headers: { accept: 'application/sparql-results+json', 'user-agent': 'Movienight/1.0 (private Film-App)' },
  });
  if (!res.ok) throw new Error('Wikidata ' + res.status);
  return (await res.json()).results.bindings;
}

async function reihen() {
  // Nur für verfügbare Filme nachschlagen; bekannte Reihen bleiben aus früheren Läufen gespeichert
  const offen = [...filme.values()].filter((f) => f.imdb && f.wo.length && f.reihe === undefined);
  const reihenAlt = alt.reihen ?? {};
  const reihenNeu = { ...reihenAlt };
  for (let i = 0; i < offen.length; i += 150) {
    const teil = offen.slice(i, i + 150);
    const werte = teil.map((f) => `"${f.imdb}"`).join(' ');
    let zeilen = [];
    try {
      zeilen = await wikidata(`SELECT ?imdbIn ?reihe ?reiheLabel ?imdb ?filmLabel ?jahr ?nr WHERE {
        VALUES ?imdbIn { ${werte} }
        ?f wdt:P345 ?imdbIn; wdt:P179 ?reihe; wdt:P31/wdt:P279* wd:Q11424.
        ?film wdt:P179 ?reihe; wdt:P345 ?imdb; wdt:P31/wdt:P279* wd:Q11424.
        OPTIONAL { ?film wdt:P577 ?datum. BIND(YEAR(?datum) AS ?jahr) }
        OPTIONAL { ?film p:P179 [ps:P179 ?reihe; pq:P1545 ?nr] }
        SERVICE wikibase:label { bd:serviceParam wikibase:language "de,en". }
      }`);
    } catch (e) { console.warn('Wikidata:', e.message); continue; }
    for (const f of teil) f.reihe = null; // nachgeschlagen, keine Reihe gefunden
    for (const z of zeilen) {
      const id = z.reihe.value.split('/').pop();
      const r = reihenNeu[id] ??= { name: z.reiheLabel.value, teile: [] };
      if (!r.teile.some((t) => t.imdb === z.imdb.value)) {
        r.teile.push({ imdb: z.imdb.value, titel: z.filmLabel.value, jahr: z.jahr?.value ?? '', nr: z.nr?.value ?? '' });
      }
      const f = teil.find((x) => x.imdb === z.imdbIn.value);
      if (f) f.reihe = id;
    }
    await pause(500);
  }
  // Reihen mit nur einem Teil sind keine
  for (const [id, r] of Object.entries(reihenNeu)) if (r.teile.length < 2) delete reihenNeu[id];
  for (const f of filme.values()) if (f.reihe && !reihenNeu[f.reihe]) f.reihe = null;

  // Teile, die noch nicht in der Datenbank sind, bei JustWatch nachschlagen (für Poster und Infos)
  const fehlend = [];
  const imdbBekannt = new Set([...filme.values()].map((f) => f.imdb));
  for (const [id, r] of Object.entries(reihenNeu)) {
    for (const t of r.teile) if (!imdbBekannt.has(t.imdb) && !t.versucht) fehlend.push({ id, t });
  }
  await parallel(fehlend.slice(0, 300), 4, async ({ id, t }) => {
    t.versucht = true;
    const f = await suche(t.titel);
    if (f && (!f.imdb || f.imdb === t.imdb)) { f.imdb = t.imdb; f.reihe = id; }
  });
  console.log('Filmreihen:', Object.keys(reihenNeu).length);
  return reihenNeu;
}

const NUR = process.env.NUR; // zum Testen, z. B. NUR=streaming
await streaming();
if (!NUR || NUR.includes('mediathek')) await mediatheken();
if (!NUR || NUR.includes('wingo')) await wingo();
const alleReihen = (!NUR || NUR.includes('reihen')) ? await reihen() : (alt.reihen ?? {});


// Wingo und Mediatheken haben keine eigene Beliebtheit: jede Quelle bekommt ihre eigene Top-Liste.
// Zuerst zählt, wie beliebt der Film gerade insgesamt in der Schweiz ist (JustWatch über alle Dienste,
// auch Netflix usw.), danach die Zahl der IMDb-Stimmen (= wie bekannt er ist).
// So mischen sie sich gleichberechtigt mit den Streaming-Listen.
const gesamt = new Map();
try {
  for (let seite = 0; seite < 19 && zeitUebrig(30); seite++) {
    const nodes = await justwatch({ objectTypes: ['MOVIE'] }, 100, seite * 100);
    if (!nodes.length) break;
    nodes.forEach((n) => gesamt.set(n.id, gesamt.size));
    await pause(300);
  }
} catch (e) { console.warn('Gesamt-Beliebtheit nicht geladen:', e.message); }
console.log('Gesamt-Beliebtheit:', gesamt.size, 'Filme');
for (const menge of Object.values(ohneRang)) {
  [...menge].sort((a, b) => (gesamt.get(a.id) ?? 1e6) - (gesamt.get(b.id) ?? 1e6) || (b.stimmen || 0) - (a.stimmen || 0))
    .forEach((f, i) => { f.rang = Math.min(f.rang, i); });
}

// Alle JustWatch-Filme der Datenbank regelmässig auffrischen: IMDb-Bewertung, Trailer, Beschreibung, Angebote.
// Filme aus den Streaming-Listen sind oben schon frisch. Die übrigen (Wingo, Mediathek, Filmreihen, nicht mehr
// verfügbare) kommen dran, wenn ihnen etwas fehlt oder ihre letzte Auffrischung 7–13 Tage her ist (verteilt).
const faellig = (f, feld) => {
  const tage = 7 + parseInt(kurzHash(f.id), 36) % 7;
  return !f[feld] || new Date(heute) - new Date(f[feld]) > tage * 864e5;
};
{
  const offen = [...filme.values()]
    .filter((f) => !/^(mv|tv)/.test(f.id) && f.aktualisiert !== heute
      && (f.bewertung == null || f.trailer === undefined || faellig(f, 'aktualisiert')))
    // zuerst, was gerade läuft, dann was am längsten nicht aufgefrischt wurde
    .sort((a, b) => (b.wo.length > 0) - (a.wo.length > 0) || String(a.aktualisiert || '').localeCompare(String(b.aktualisiert || '')));
  // JustWatch drosselt viele Suchen von GitHub aus: pro Lauf nur eine Portion, langsam, und Abbruch bei Drosselung.
  // Bei vier Läufen am Tag ist trotzdem jeder Film etwa alle ein bis zwei Wochen dran.
  let frisch = 0, gebremst = false;
  await parallel(offen.slice(0, 120), 2, async (f) => {
    if (!zeitUebrig(25) || gebremst || jwGebremst) return;
    await pause(400);
    try {
      const nodes = await justwatch({ searchQuery: f.titel, objectTypes: ['MOVIE'] }, 5);
      const n = nodes.find((x) => x.id === f.id);
      if (n && film(n)) frisch++;
      else f.aktualisiert = heute; // JustWatch findet ihn unter dem Titel nicht: in einer Woche wieder
    } catch { gebremst = true; /* JustWatch bremst: Rest beim nächsten Lauf */ }
  });
  console.log('Aufgefrischt (IMDb, Trailer, Infos):', frisch, 'von', offen.length, 'fälligen');
}

// Trailer-Links prüfen: gibt es das YouTube-Video noch? (wöchentlich verteilt)
{
  const pruefen = [...filme.values()].filter((f) => f.trailer && faellig(f, 'trailerGeprueft')).slice(0, 800);
  let weg = 0, geprueft = 0;
  await parallel(pruefen, 6, async (f) => {
    if (!zeitUebrig(28)) return;
    try {
      const res = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + f.trailer));
      if (res.status === 404 || res.status === 400) { f.trailer = ''; weg++; } // Video gelöscht: Knopf "Trailer suchen"
      if (res.ok || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 400) { f.trailerGeprueft = heute; geprueft++; }
    } catch { /* YouTube nicht erreichbar: nächstes Mal */ }
  });
  console.log('Trailer geprüft:', geprueft, 'davon nicht mehr da:', weg);
}

// Reihen-Teile mit der Datenbank verknüpfen
const nachImdb = new Map([...filme.values()].filter((f) => f.imdb).map((f) => [f.imdb, f]));
for (const [id, r] of Object.entries(alleReihen)) {
  for (const t of r.teile) { const f = nachImdb.get(t.imdb); if (f) { t.id = f.id; f.reihe = id; } }
  r.teile.sort((a, b) => (Number(a.nr) || 99) - (Number(b.nr) || 99) || String(a.jahr).localeCompare(String(b.jahr)));
}
for (const f of filme.values()) {
  if (!f.wo.length) continue;
  f.zuletzt = heute; delete f.zuletztBei;
  // Seit wann verfügbar: neu dazugekommen = heute; beim ersten Mal das Startdatum des Angebots, falls bekannt
  if (!warDa.has(f.id)) f.seit = heute;
  else if (!f.seit) { const ab = f.wo.map((w) => w.ab).filter(Boolean).sort().pop(); if (ab) f.seit = ab; }
  for (const w of f.wo) delete w.ab; // nur für "seit" gebraucht
}

const liste = [...filme.values()]
  // Eigene Mediathek-/TV-Einträge, die nirgends mehr laufen, weglassen (kommen wieder, wenn sie wieder laufen)
  .filter((f) => f.wo.length || !/^(mv|tv)/.test(f.id))
  .sort((a, b) => (b.wo.length > 0) - (a.wo.length > 0) || a.rang - b.rang)
  .map(({ rang, bewertungVersucht, ...f }) => f);
console.log('Laufzeit:', Math.round((Date.now() - START) / 60e3), 'min');
await writeFile(DATEI, JSON.stringify({ stand: heute, filme: liste, reihen: alleReihen }));
console.log('Gespeichert:', liste.length, 'Filme,', liste.filter((f) => f.wo.length).length, 'gerade verfügbar');
