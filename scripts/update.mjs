// Holt mehrmals täglich die verfügbaren Filme (Schweiz) und schreibt data/filme.json.
// Läuft als GitHub Action mit dem Schlüssel TMDB_TOKEN (GitHub-Secret).
//
// Quellen:
// - TMDB (offizielle Schnittstelle): welche Filme auf Prime, Play Suisse usw. laufen, Titel,
//   Beschreibung, Poster, Genres, Trailer, Filmreihen, IMDb-Nummer
// - IMDb-Datensatz (einmal täglich von IMDb): Bewertungen
// - MediathekView (SRF, ARD, Arte, 3sat), Swisscom TV-Programm (Wingo TV plus, 7 Tage Replay)
//
// data/filme.json ist gleichzeitig die Datenbank: Jeder Film, der einmal auftaucht,
// bleibt drin. Was gerade nirgends läuft, hat eine leere Liste "wo" und wird in der App
// nur über die Suche und bei den Filmreihen gezeigt (ausgegraut).
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

const TOKEN = (process.env.TMDB_TOKEN || '').trim();
if (!TOKEN) { console.error('TMDB_TOKEN fehlt'); process.exit(1); }
const TMDB = process.env.TMDB_BASIS || 'https://api.themoviedb.org/3';
const IMDB_BEWERTUNGEN = process.env.IMDB_BEWERTUNGEN || 'https://datasets.imdbws.com/title.ratings.tsv.gz';
const BILD = 'https://image.tmdb.org/t/p/w342';

const LAND = 'CH';            // Grundland. Deutschland kommt dazu, wenn eine Gruppe es gewählt hat (land-DE)
const MIN_DAUER = 60;         // Minuten

// Unsere Dienste: Name in der App, Erkennung im TMDB-Anbieterverzeichnis, welche Angebote zählen
// (Abo/gratis/gratis mit Werbung, keine Leih- und Kaufangebote) und wie viele Seiten à 20 beliebte Filme.
const DIENSTE = [
  { name: 'Prime Video', muster: /^amazon prime video$/i, arten: 'flatrate', seiten: 20 },
  // Nur wenn jemand sie in der App eingeschaltet hat (data/dienste-aktiv.json), siehe unten
  // Leihen/Kaufen: nur wenn jemand "Nur in meinen Abos" ausgeschaltet hat (Schalter heisst aus alten Zeiten prime-kosten)
  { name: 'Prime Video', muster: /^amazon video$/i, arten: 'rent|buy', seiten: 10, gruppe: 'kaufen', kosten: true, schalter: 'prime-kosten' },
  { name: 'Apple TV', muster: /^apple tv( ?(\+|plus)| store)?$/i, arten: 'rent|buy', seiten: 10, gruppe: 'kaufen', kosten: true, schalter: 'prime-kosten' },
  { name: 'Google Play', muster: /^google play movies/i, arten: 'rent|buy', seiten: 6, gruppe: 'kaufen', kosten: true, schalter: 'prime-kosten' },
  { name: 'Rakuten TV', muster: /^rakuten/i, arten: 'rent|buy', seiten: 6, gruppe: 'kaufen', kosten: true, schalter: 'prime-kosten' },
  { name: 'Netflix', muster: /^netflix$/i, arten: 'flatrate', seiten: 15, gruppe: 'netflix', schalter: 'netflix' },
  { name: 'HBO Max', muster: /^(hbo max|max)$/i, arten: 'flatrate', seiten: 15, gruppe: 'hbo', schalter: 'hbo' },
  { name: 'Apple TV+', muster: /^apple tv( ?(\+|plus)| store)?$/i, arten: 'flatrate', seiten: 8, gruppe: 'appletv', schalter: 'appletv' },
  { name: 'Disney+', muster: /^disney ?(\+|plus)$/i, arten: 'flatrate', seiten: 12, gruppe: 'disney', schalter: 'disney' },
  { name: 'Sky', muster: /^(sky|sky show|sky go|sky x|wow)$/i, arten: 'flatrate', seiten: 10, gruppe: 'sky', schalter: 'sky' },
  { name: 'Paramount+', muster: /^paramount ?(\+|plus)$/i, arten: 'flatrate', seiten: 8, gruppe: 'paramount', schalter: 'paramount' },
  { name: 'blue Video', muster: /^blue ?(tv|video)/i, arten: 'flatrate', seiten: 8, gruppe: 'blue', schalter: 'blue' },
  { name: 'RTL+', muster: /^rtl ?(\+|plus)$/i, arten: 'flatrate', seiten: 8, gruppe: 'rtlplus', schalter: 'rtlplus' },
  { name: 'MagentaTV', muster: /^magenta ?tv/i, arten: 'flatrate', seiten: 8, gruppe: 'magenta', schalter: 'magenta' },
  { name: 'Play Suisse', muster: /play ?suisse/i, arten: 'flatrate|free|ads', seiten: 10 },
  { name: 'ZDF', muster: /^zdf/i, arten: 'flatrate|free|ads', seiten: 10 },
  { name: 'Arte', muster: /^arte/i, arten: 'flatrate|free|ads', seiten: 10 },
  { name: 'Plex', muster: /^plex/i, arten: 'flatrate|free|ads', seiten: 10 },
  { name: 'Rakuten TV', muster: /^rakuten/i, arten: 'free|ads', seiten: 10 },
  { name: 'Netzkino', muster: /^netzkino/i, arten: 'flatrate|free|ads', seiten: 10 },
  { name: 'Joyn', muster: /^joyn$/i, arten: 'free|ads', seiten: 8, gruppe: 'joyn', schalter: 'joyn' }, // gibt es nur in Deutschland (in der Schweiz mit VPN)
];

// Netflix, HBO Max und Prime-Leihfilme werden nur geholt, wenn eine Gruppe sie in den letzten 60 Tagen eingeschaltet hat.
// Die App trägt das in data/dienste-aktiv.json ein ({ "netflix": "2026-12-17", ... }).
const DIENSTE_AKTIV = JSON.parse(await readFile(new URL('../data/dienste-aktiv.json', import.meta.url), 'utf8').catch(() => '{}'));
const schalterAn = (id) => DIENSTE_AKTIV[id] && Date.now() - Date.parse(DIENSTE_AKTIV[id]) < 60 * 864e5;

// Mediatheken über MediathekView (in der Schweiz frei abrufbar)
const MEDIATHEK_SENDER = { SRF: 'SRF Play', ARD: 'ARD Mediathek', 'ARTE.DE': 'Arte', '3Sat': '3sat' };
// Die dritten Programme der ARD: ihre Filme liegen auch in der ARD Mediathek (z. B. NDR-Filme wie „Prange“)
const ARD_DRITTE = ['NDR', 'WDR', 'BR', 'SWR', 'MDR', 'HR', 'RBB', 'SR'];
for (const s of ARD_DRITTE) MEDIATHEK_SENDER[s] = 'ARD Mediathek';
// Bei den Dritten gibt es kein Thema „Film“: ein Einzelfilm hat als Thema seinen eigenen Titel.
// Sendereihen, Talk, Musik und Sport fallen über diese Wörter raus.
const KEIN_FILM = /\||\bvom\b|\d{1,2}\.\d{1,2}\.|folge|talk|show|live|konzert|spezial|magazin|sport|landesschau|hier und heute|riverboat|musikanten|bigband|gala|nachrichten|reportage|im osten|hart aber fair|dialog|diskussion|anne will|maischberger|markus lanz|maybrit illner|presseclub|tagesthemen|brennpunkt|extra\b/i;

// Wingo TV plus: Sender mit Spielfilmen (Liste von wingo.ch), 7 Tage zurückspulen
const WINGO_SENDER = JSON.parse(await readFile(new URL('./wingo-sender.json', import.meta.url), 'utf8'));
const REPLAY_TAGE = 7;
const TV_STUNDEN = 24; // TV-Programm: nur die nächsten 24 Stunden
const SCTV = 'https://services.sg101.prd.sctv.ch';

// TMDB-Genres heissen auf Deutsch fast wie bisher; zwei Namen angleichen
const GENRE_NAME = { 'Science Fiction': 'Science-Fiction', 'TV-Film': 'Fernsehfilm' };
// TMDB-Schlagwörter (englisch), die für die Stimmungen in der App zählen. Nur diese werden gespeichert.
const SCHLAGWORT = /christmas|santa claus|xmas|feel.?good|heartwarming|uplifting|wholesome|inspirational|friendship|based on (a )?true story|based on real|biography|biographical|supernatural|ghost|haunted|paranormal|demon|romance|romantic|love story|falling in love|mind.?bend|philosoph|dystopia|existential|psychological|time travel|artificial intelligence|moral dilemma|twist ending|suspense|heist|whodunit|serial killer|parody|spoof|slapstick|satire|coming of age|family relationships/i;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s).toLowerCase().replace(/ß/g, 'ss').normalize('NFD').replace(/[^a-z0-9]/g, '');
const heute = new Date().toISOString();
const kurzHash = (t) => { let h = 5381; for (const c of t) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0; return h.toString(36); };
// Details, Trailer, Filmreihen und die eigene TV-/Mediathek-Suche werden einmal im Monat komplett geprüft (Monatslauf).
// In allen anderen Läufen nur, was noch nie geholt wurde. Die Verfügbarkeit wird bei jedem Lauf geprüft.
const MONAT = heute.slice(0, 7);
const faellig = (datum) => !datum || (VOLL && String(datum).slice(0, 7) !== MONAT);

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
// Schneller Lauf aus der App (SCHNELL=netflix,land-DE): nur das frisch Eingeschaltete, die beliebtesten Filme zuerst.
// Alles andere bleibt, wie es ist; der volle Lauf danach holt den Rest.
const SCHNELL = String(process.env.SCHNELL || '').split(',').map((x) => x.trim()).filter(Boolean);
const SCHNELL_SEITEN = 3;
if (SCHNELL.length) console.log('Schneller Lauf für:', SCHNELL.join(', '));
// Monatslauf: der erste Lauf eines neuen Monats (oder VOLL=1). Er schreibt auch data/stamm.json neu.
const STAMM = new URL('../data/stamm.json', import.meta.url);
const stammAlt = JSON.parse(await readFile(STAMM, 'utf8').catch(() => 'null'));
const VOLL = !SCHNELL.length && (process.env.VOLL === '1' || (!!stammAlt && stammAlt.monat !== MONAT));
if (VOLL) console.log('Monatslauf: alle Filme werden komplett geprüft');
const DATEI = new URL('../data/filme.json', import.meta.url);
const alt = JSON.parse(await readFile(DATEI, 'utf8').catch(() => '{}'));
const filme = new Map();        // ID -> Film (alte Filme behalten ihre JustWatch-ID, neue heissen td<TMDB-ID>)
const nachTmdb = new Map(), nachImdb = new Map();
const ohneRang = { wingo: new Set(), mediathek: new Set(), tv: new Set() };
const warDa = new Set();        // beim letzten Lauf schon verfügbar
for (const f of alt.filme ?? []) {
  if (f.wo?.length) warDa.add(f.id);
  // Was gestern verfügbar war, merken; heute wird neu ermittelt
  if (f.wo?.length && !SCHNELL.length) { f.zuletzt = alt.stand; f.zuletztBei = [...new Set(f.wo.map((w) => w.name))]; }
  if (!SCHNELL.length) f.wo = []; else f.wo ??= []; // schneller Lauf: bisherige Angebote behalten
  f.rang = 1e6;
  filme.set(f.id, f);
  if (f.tmdb) nachTmdb.set(f.tmdb, f);
  if (f.imdb) nachImdb.set(f.imdb, f);
}
// Wird die TMDB-Suche besser, alle eigenen Einträge einmal neu suchen
const SUCH_VERSION = 2;
const nachTitel = () => {
  const m = new Map();
  for (const f of filme.values()) {
    // Eigene Mediathek-/TV-Einträge: nach 7–13 Tagen wieder bei TMDB probieren (vielleicht kennt es den Film inzwischen)
    if (/^(mv|tv)/.test(f.id) && (faellig(f.gesucht, f.id) || f.suchVersion !== SUCH_VERSION)) continue;
    m.set(norm(f.titel), f);
  }
  return m;
};
let titelIndex = nachTitel();
console.log('Datenbank:', filme.size, 'Filme');

/* ---------- TMDB ---------- */
// Der Schlüssel kann der lange "API Read Access Token" sein oder der kurze "API-Schlüssel"
const KURZER_SCHLUESSEL = /^[0-9a-f]{32}$/i.test(TOKEN);
let tmdbGebremst = false; // TMDB antwortet nicht mehr: keine weiteren Einzelsuchen in diesem Lauf
let anfragen = 0;
async function tmdb(pfad, params = {}) {
  const url = new URL(TMDB + pfad);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
  if (KURZER_SCHLUESSEL) url.searchParams.set('api_key', TOKEN);
  const headers = { accept: 'application/json', ...(KURZER_SCHLUESSEL ? {} : { authorization: 'Bearer ' + TOKEN }) };
  for (let versuch = 0; versuch < 5; versuch++) {
    anfragen++;
    let res;
    try { res = await fetch(url, { headers }); } catch (e) { await pause(1000 * (versuch + 1)); continue; }
    if (res.status === 429 || res.status >= 500) { await pause((Number(res.headers.get('retry-after')) || versuch + 1) * 1000); continue; }
    if (res.status === 404) return null;
    if (res.status === 401) throw new Error('TMDB lehnt den Schlüssel ab (401) – TMDB_TOKEN prüfen');
    if (!res.ok) throw new Error(`TMDB ${res.status} ${pfad}`);
    return res.json();
  }
  tmdbGebremst = true;
  throw new Error('TMDB antwortet nicht: ' + pfad);
}

// Bester Trailer: YouTube, deutsch vor englisch, Trailer vor Teaser, offiziell zuerst
function waehleTrailer(videos) {
  const yt = videos.filter((v) => v.site === 'YouTube' && /trailer|teaser/i.test(v.type));
  const punkte = (v) => (v.iso_639_1 === 'de' ? 4 : v.iso_639_1 === 'en' ? 2 : 0) + (v.type === 'Trailer' ? 2 : 0) + (v.official ? 1 : 0);
  return yt.sort((a, b) => punkte(b) - punkte(a))[0]?.key || '';
}

// Übernimmt TMDB-Details in die Datenbank (oder null, wenn es kein Spielfilm ist)
function uebernehmen(d) {
  if (!d || (d.runtime && d.runtime < MIN_DAUER)) return null;
  const imdb = d.external_ids?.imdb_id || d.imdb_id || '';
  let f = nachTmdb.get(d.id) || (imdb && nachImdb.get(imdb));
  if (!f) { f = { id: 'td' + d.id, wo: [], rang: 1e6 }; filme.set(f.id, f); }
  const trailer = waehleTrailer(d.videos?.results ?? []);
  if (trailer !== f.trailer) delete f.trailerGeprueft;
  Object.assign(f, {
    tmdb: d.id,
    titel: d.title || d.original_title || f.titel,
    jahr: (d.release_date || '').slice(0, 4) || f.jahr || '',
    dauer: d.runtime || f.dauer || 0,
    genres: (d.genres ?? []).map((g) => GENRE_NAME[g.name] || g.name),
    text: d.overview || f.text || '',
    poster: d.poster_path ? BILD + d.poster_path : f.poster || '',
    imdb: imdb || f.imdb || '',
    pop: d.popularity || 0,
    trailer,
    reiheTmdb: d.belongs_to_collection?.id || null,
    sprache: d.original_language || '',
    original: d.original_title && norm(d.original_title) !== norm(d.title || '') ? d.original_title : '',
    regie: (d.credits?.crew ?? []).filter((c) => c.job === 'Director').map((c) => c.name).slice(0, 2),
    mit: (d.credits?.cast ?? []).slice(0, 5).map((c) => c.name),
    // Empfehlungen von TMDB ("Ähnliche Filme"); die App zeigt nur die, die ihr gerade schauen könnt
    aehnlich: (d.recommendations?.results ?? []).slice(0, 15).map((x) => x.id),
    sw: (d.keywords?.keywords ?? []).map((k) => k.name).filter((n) => SCHLAGWORT.test(n)),
    englisch: englischerTitel(d),
    tmdbGeholt: heute,
  });
  nachTmdb.set(d.id, f);
  if (f.imdb) nachImdb.set(f.imdb, f);
  return f;
}

// Englischer Titel für die Suche, wenn er weder der deutsche noch der Originaltitel ist (Spirited Away, Parasite, Amélie …)
function englischerTitel(d) {
  const t = d.translations?.translations ?? [];
  const en = (t.find((x) => x.iso_639_1 === 'en' && x.iso_3166_1 === 'US') || t.find((x) => x.iso_639_1 === 'en'))?.data?.title || '';
  return en && norm(en) !== norm(d.title || '') && norm(en) !== norm(d.original_title || '') ? en : '';
}
async function details(id) {
  const d = await tmdb(`/movie/${id}`, { language: 'de-DE', append_to_response: 'videos,external_ids,credits,recommendations,keywords,translations', include_video_language: 'de,en,null' });
  if (d && !d.overview) d.overview = (await tmdb(`/movie/${id}`, { language: 'en-US' }))?.overview || '';
  return d;
}

// Film nach TMDB-ID: aus der Datenbank, oder (neu bzw. fällig) frisch von TMDB
let neuGeholt = 0;
const popFrisch = new Map(); // TMDB-ID -> aktuelle Beliebtheit (aus den Listen dieses Laufs)
async function holen(id) {
  const f = nachTmdb.get(id);
  if (f && (f.tmdbGeholt === heute || (!faellig(f.tmdbGeholt, f.id) && f.mit !== undefined && f.englisch !== undefined) || !zeitUebrig() || tmdbGebremst)) return f;
  try {
    const g = uebernehmen(await details(id));
    if (g) neuGeholt++; else if (f) f.tmdbGeholt = heute; // abgelehnt (z. B. unter 60 Minuten): in einer Woche wieder
    return g || f || null;
  }
  catch (e) { console.warn('Details fehlen:', id, e.message); return f || null; }
}

/* ---------- Logos ---------- */
const DIENST_LOGOS = JSON.parse(await readFile(new URL('../logos/dienste.json', import.meta.url), 'utf8'));
const SENDER_LOGOS = JSON.parse(await readFile(new URL('../logos/sender.json', import.meta.url), 'utf8'));
const MEDIATHEK_LOGO = { 'SRF Play': 'SRF 1', 'ARD Mediathek': 'Das Erste', Arte: 'Arte Deutsch', '3sat': '3sat' };
const dienstLogo = (name) => DIENST_LOGOS.find((d) => new RegExp(d.muster, 'i').test(name));

/* ---------- Filme sammeln ---------- */
const gruppe = (name) => (/prime video/i.test(name) ? 'prime' : /^(play suisse|srf play|ard mediathek|zdf|arte|3sat)$/i.test(name) ? 'mediathek' : 'gratis');

function wo(film, eintrag) {
  const neu = { gruppe: gruppe(eintrag.name), ...eintrag };
  if (neu.gruppe !== 'wingo' && neu.gruppe !== 'tv') {
    neu.logo = dienstLogo(neu.name)?.datei || SENDER_LOGOS[MEDIATHEK_LOGO[neu.name]] || neu.logo || '';
    const hg = DIENST_LOGOS.find((d) => d.datei === neu.logo)?.hg;
    if (hg) neu.hg = hg;
  }
  const da = film.wo.find((w) => w.name === neu.name && w.gruppe === neu.gruppe && (w.land || '') === (neu.land || ''));
  if (da) return;
  film.wo.push(neu);
}

// Sucht einen Film nach Titel: zuerst in der Datenbank, sonst bei TMDB
const erstesWort = (t) => norm(String(t || '').split(/[\s:–-]+/).find((x) => norm(x).length >= 5) || '');
// jahr (wenn bekannt) hilft, wenn der Titel im TV etwas anders heisst als bei TMDB
// Ähnlichkeit zweier Titel über Buchstabenpaare (0 bis 1), für kleine Abweichungen in der Schreibweise
function titelAehnlich(a, b) {
  const p = (s) => { const x = ' ' + norm(s) + ' ', m = new Map(); for (let i = 0; i < x.length - 1; i++) m.set(x.slice(i, i + 2), (m.get(x.slice(i, i + 2)) || 0) + 1); return m; };
  const pa = p(a), pb = p(b); let g = 0, n = 0;
  for (const [k, v] of pa) { n += v; g += Math.min(v, pb.get(k) || 0); }
  for (const v of pb.values()) n += v;
  return n ? 2 * g / n : 0;
}
// TV-Titel aufräumen: "(OmU)", "(OV)", "- Director's Cut" usw. stören die Suche
const suchTitel = (t) => String(t).replace(/\((omu|ov|om?u|original mit untertitel|ut|hd|uhd|zweikanal)\)/gi, '').replace(/\s+/g, ' ').trim();
async function suche(titel, jahr) {
  titel = suchTitel(titel);
  const bekannt = titelIndex.get(norm(titel));
  if (bekannt) return bekannt;
  if (!zeitUebrig() || tmdbGebremst) return null; // Zeit knapp: Film kommt ohne TMDB-Angaben rein, nächstes Mal neu
  try {
    // Schweizer Schreibweise: TMDB kennt "weiße", nicht "weisse". Bei Bedarf beide Varianten fragen.
    let r = await tmdb('/search/movie', { query: titel, language: 'de-DE', include_adult: 'false' });
    if (!(r?.results ?? []).length && /ss/i.test(titel)) r = await tmdb('/search/movie', { query: titel.replace(/ss/g, 'ß'), language: 'de-DE', include_adult: 'false' });
    const treffer = (r?.results ?? []).slice(0, 8).map((t) => ({ ...t, j: Number((t.release_date || '').slice(0, 4)) || 0 }));
    const k = norm(titel);
    const aehnlich = (a) => { a = norm(a || ''); return a.length > 3 && k.length > 3 && (a.includes(k) || k.includes(a)); };
    const t = treffer.find((x) => norm(x.title) === k || norm(x.original_title || '') === k)
      || (jahr && treffer.find((x) => Math.abs(x.j - jahr) <= 1 && (aehnlich(x.title) || aehnlich(x.original_title))))
      // gleiches Jahr und gleiches erstes Wort, z. B. "Transformers 5: The Last Knight" = "Transformers: The Last Knight"
      || (jahr && treffer.find((x) => x.j === jahr && [x.title, x.original_title].some((y) => erstesWort(y) && erstesWort(y) === erstesWort(titel))))
      // kleine Abweichungen in der Schreibweise ("8" statt "acht", Bindestriche): sehr ähnlich und passendes Jahr
      || (jahr && treffer.find((x) => Math.abs(x.j - jahr) <= 1 && Math.max(titelAehnlich(x.title, titel), titelAehnlich(x.original_title || '', titel)) >= 0.75))
      || treffer.find((x) => Math.max(titelAehnlich(x.title, titel), titelAehnlich(x.original_title || '', titel)) >= 0.92);
    const f = t && await holen(t.id);
    if (f) titelIndex.set(norm(titel), f);
    return f;
  } catch (e) {
    console.warn('Suche fehlgeschlagen:', titel, e.message);
    return null;
  }
}

// 1) Streaming-Dienste: die beliebtesten Filme in der Schweiz, für jeden Dienst einzeln.
// So kommen auch die Gratis-Dienste zum Zug und gehen nicht unter Prime unter.
// Für die App: In welchem Land gibt es welchen Dienst? (data/anbieter.json, für die Flaggen in den Einstellungen)
async function anbieterLaender() {
  const quelle = (d) => d.kosten ? 'kaufen' : d.gruppe || gruppe(d.name);
  const aus = {}, logos = {};
  for (const land of ['CH', 'DE']) {
    const verzeichnis = (await tmdb('/watch/providers/movie', { watch_region: land, language: 'de-DE' }).catch(() => null))?.results;
    if (!verzeichnis) return null;
    for (const d of DIENSTE) {
      const p = verzeichnis.find((x) => d.muster.test(x.provider_name));
      if (!p) continue;
      (aus[quelle(d)] ||= new Set()).add(land);
      // Logo je Dienst, für die Abo-Auswahl in der Begrüssung (nur Abos, nicht Kaufen/Leihen)
      if (!d.kosten && d.gruppe && p.logo_path && !logos[d.gruppe]) logos[d.gruppe] = 'https://image.tmdb.org/t/p/w92' + p.logo_path;
    }
    // Namen, die sich gern ändern: zum Nachschauen im Log
    console.log(`TMDB-Namen ${land}:`, verzeichnis.map((p) => p.provider_name).filter((n) => /apple|sky|wow|blue|paramount|disney|magenta|rtl|joyn|mubi|zattoo/i.test(n)).join(', '));
  }
  const datei = Object.fromEntries(Object.entries(aus).map(([k, v]) => [k, [...v].sort()]));
  await writeFile(new URL('../data/anbieter.json', import.meta.url), JSON.stringify(datei, null, 1));
  await writeFile(new URL('../data/anbieter-logos.json', import.meta.url), JSON.stringify(logos, null, 1));
  console.log('Anbieter je Land:', JSON.stringify(datei));
  return datei;
}
async function streaming() {
  const imLand = await anbieterLaender() || JSON.parse(await readFile(new URL('../data/anbieter.json', import.meta.url), 'utf8').catch(() => '{}'));
  const deAuch = schalterAn('land-DE') || SCHNELL.includes('land-DE');
  // Dienste, die es nur in Deutschland gibt (Joyn, RTL+ …), aber jemand in der Schweiz per VPN eingeschaltet hat
  const quelle = (d) => d.kosten ? 'kaufen' : d.gruppe || gruppe(d.name);
  const perVpn = new Set(DIENSTE.filter((d) => d.schalter && (schalterAn(d.schalter) || SCHNELL.includes(d.schalter)) && imLand[quelle(d)] && !imLand[quelle(d)].includes(LAND)));
  const laender = [LAND, ...(deAuch || perVpn.size ? ['DE'] : [])];
  if (!laender.includes('DE')) console.log('Deutschland: von niemandem gewählt, übersprungen');
  else if (!deAuch) console.log('Deutschland nur für (per VPN):', [...perVpn].map((d) => d.name).join(', '));
  for (const land of laender) await streamingLand(land, land === 'DE' && !deAuch ? perVpn : null);
}
// TMDBs Suche verknüpft Anbieter und Angebotsart nicht: Ein Film, den es bei Rakuten nur zum Leihen und
// anderswo gratis gibt, käme sonst als "Rakuten gratis" rein. Darum pro Film nachschauen, was der Dienst wirklich anbietet.
// Das Ergebnis merkt sich jeder Film (f.ang, nur Anbieter-Nummern je Angebotsart) und wird alle 2–3 Tage
// neu geprüft, verteilt über die Läufe; neue Filme sofort. Das spart den grössten Teil der Anfragen.
const angebote = new Map(); // "land:id" -> { flatrate: [ids], rent: [...], ... }
const ARTEN = ['flatrate', 'free', 'ads', 'rent', 'buy'];
const angebotFrisch = (gemerkt, id, land) => gemerkt?.t && new Date(heute) - new Date(gemerkt.t) < (2 + parseInt(kurzHash(id + land), 36) % 2) * 864e5;
let angebotGemerkt = 0, angebotGefragt = 0;
async function angebotBei(id, land, ids, arten) {
  const k = land + ':' + id;
  if (!angebote.has(k)) {
    const gemerkt = nachTmdb.get(id)?.ang?.[land];
    if (angebotFrisch(gemerkt, id, land)) { angebote.set(k, Promise.resolve(gemerkt)); angebotGemerkt++; }
    else {
      angebotGefragt++;
      angebote.set(k, tmdb(`/movie/${id}/watch/providers`).then((r) => {
        const a = r?.results?.[land] || {};
        const kurz = { t: heute };
        for (const art of ARTEN) if (a[art]?.length) kurz[art] = a[art].map((p) => p.provider_id);
        return kurz;
      }).catch(() => null));
    }
  }
  const a = await angebote.get(k);
  if (!a) return true; // Abfrage fehlgeschlagen: lieber behalten als alles verlieren
  const f = nachTmdb.get(id);
  if (f && a.t === heute) (f.ang ??= {})[land] = a; // frisch geprüft: am Film merken
  return arten.split('|').some((art) => (a[art] || []).some((p) => ids.includes(p)));
}
async function streamingLand(land, nur) {
  const verzeichnis = (await tmdb('/watch/providers/movie', { watch_region: land, language: 'de-DE' }))?.results ?? [];
  for (const dienst of DIENSTE) {
    if (nur && !nur.has(dienst)) continue;
    // schneller Lauf: nur das neu Eingeschaltete (bzw. bei neuem Land alle eingeschalteten Dienste dort)
    if (SCHNELL.length && !SCHNELL.includes(dienst.schalter) && !(land === 'DE' && SCHNELL.includes('land-DE') && (!dienst.schalter || schalterAn(dienst.schalter)))) continue;
    if (dienst.schalter && !schalterAn(dienst.schalter) && !SCHNELL.includes(dienst.schalter)) { console.log(`${dienst.name}${dienst.kosten ? ' (kostet extra)' : ''}: von niemandem eingeschaltet, übersprungen`); continue; }
    const passend = verzeichnis.filter((p) => dienst.muster.test(p.provider_name));
    const ids = passend.map((p) => p.provider_id);
    const tmdbLogo = passend[0]?.logo_path ? 'https://image.tmdb.org/t/p/w92' + passend[0].logo_path : '';
    if (!ids.length) { console.warn('Dienst nicht bei TMDB gefunden:', land, dienst.name); continue; }
    const liste = [];
    for (let seite = 1; seite <= (SCHNELL.length ? Math.min(SCHNELL_SEITEN, dienst.seiten) : dienst.seiten); seite++) {
      let r;
      try {
        r = await tmdb('/discover/movie', {
          watch_region: land, with_watch_providers: ids.join('|'), with_watch_monetization_types: dienst.arten,
          sort_by: 'popularity.desc', 'with_runtime.gte': MIN_DAUER, language: 'de-DE', include_adult: 'false', page: seite,
        });
      } catch (e) { console.warn('Dienst fehlt:', dienst.name, e.message); break; }
      for (const x of r?.results ?? []) { liste.push(x.id); popFrisch.set(x.id, x.popularity); }
      if (!r || seite >= r.total_pages) break;
    }
    let anzahl = 0, falsch = 0;
    await parallel(liste.map((id, rang) => ({ id, rang })), 6, async ({ id, rang }) => {
      if (!(await angebotBei(id, land, ids, dienst.arten))) { falsch++; return; }
      const f = await holen(id);
      if (!f) return;
      const frisch = await angebote.get(land + ':' + id);
      if (frisch?.t === heute) (f.ang ??= {})[land] = frisch;
      wo(f, { name: dienst.name, land, ...(dienst.gruppe ? { gruppe: dienst.gruppe } : {}), ...(dienst.kosten ? { kosten: true } : {}), ...(tmdbLogo ? { logo: tmdbLogo } : {}) });
      f.rang = Math.min(f.rang ?? 1e6, rang);
      anzahl++;
    });
    console.log(`${land} ${dienst.name}${dienst.kosten ? ' (kostet extra)' : ''}: ${anzahl} Filme${falsch ? `, ${falsch} aussortiert (dort nur anders, z. B. zum Leihen)` : ''}`);
  }
  console.log(`${land} Angebote: ${angebotGemerkt} aus dem Speicher, ${angebotGefragt} neu gefragt`); angebotGemerkt = angebotGefragt = 0;
  // Damit man die Namen bei Bedarf anpassen kann: was TMDB in der Schweiz alles kennt
  console.log(`TMDB-Anbieter ${land}:`, verzeichnis.length, '| erkannt:', DIENSTE.filter((d) => verzeichnis.some((p) => d.muster.test(p.provider_name))).map((d) => d.name).join(', '));
  titelIndex = nachTitel();
}

// Konzerte, Opern, Ballett und andere Bühnenaufzeichnungen sind keine Filme.
// Erkannt am Genre (nur "Musik") oder an Titel/Text, aber nie bei Spielfilmen oder Dokus mit Musik (Whiplash, ABBA-Doku …).
const BUEHNE_TITEL = /\b(live (at|in|aus|from|im)|in concert|konzert\w*|unplugged|recital|sinfoniekonzert|philharmoni\w*|nuits de fourvi\w*|jazz ?festival|festival 20\d\d|open ?air|ballett|oper(nabend|ngala)?)\b/i;
const BUEHNE_TEXT = /tragédie lyrique|konzertaufzeichnung|live-mitschnitt|aufzeichnung (aus|vom) (dem|der) (oper|theater|konzert|festival|staatsoper|philharmonie)\w*|oper in (\w+ )?akten|opera in (\w+ )?acts/i;
const ERZAEHLT = ['Drama', 'Komödie', 'Liebesfilm', 'Thriller', 'Krimi', 'Action', 'Abenteuer', 'Horror', 'Animation', 'Familie',
  'Fantasy', 'Science-Fiction', 'Mystery', 'Historie', 'Western', 'Kriegsfilm', 'Dokumentarfilm'];
function istBuehne(f) {
  const g = f.genres || [];
  if (g.length === 1 && g[0] === 'Musik') return true;
  return (BUEHNE_TITEL.test(f.titel || '') || BUEHNE_TEXT.test(f.text || '')) && !g.some((x) => ERZAEHLT.includes(x));
}

// Deutsche romantische Fernsehfilm-Reihen (Herzkino-Art: Rosamunde Pilcher, Inga Lindström, Frühling …): raus.
// Bekannte Reihen am Titel; sonst: deutscher Fernsehfilm, romantisch, Teil einer Reihe, kein Krimi.
const HERZKINO = /^(rosamunde pilcher|inga lindstr(ö|o)m|katie fforde|frühling\b|das traumschiff|kreuzfahrt ins glück|ein sommer (in|auf|an|im)\b|liebe versetzt berge|alpenglühen|lena lorenz|hotel heidelberg|emilie richards|utta danella|barbara wood|ein tisch in der provence|ein prinz im paradies|einfach rosa|liebe am fjord|der zürich-krimi-frei|lindenberg)/i;
const ROMANTISCH = /\b(liebe|verlieb\w*|herz\w*|romant\w*|hochzeit|traummann|traumfrau|ex-freund\w*|flirt\w*)\b/i;
let reihenPraefix = null; // "Reihe – Untertitel": wie viele Filme teilen sich den Vorderteil?
const praefix = (t) => (String(t).match(/^(.{3,40}?)\s[-–:]\s/) || [])[1]?.toLowerCase() || '';
function istHerzkino(f) {
  const g = f.genres || [];
  if (HERZKINO.test(f.titel || '')) return true;
  if (!g.includes('Fernsehfilm') || g.some((x) => ['Krimi', 'Thriller', 'Mystery', 'Horror', 'Dokumentarfilm'].includes(x))) return false;
  const eigen = /^(mv|tv)/.test(f.id); // aus Mediathek/TV ohne TMDB: immer deutschsprachig
  if (!eigen && f.sprache !== 'de') return false;
  const romantisch = g.includes('Liebesfilm') || (eigen && ROMANTISCH.test((f.titel || '') + ' ' + (f.text || '')));
  if (!romantisch) return false;
  if (!reihenPraefix) { reihenPraefix = new Map(); for (const x of filme.values()) { const p = praefix(x.titel); if (p) reihenPraefix.set(p, (reihenPraefix.get(p) || 0) + 1); } }
  return !!f.reihe || (reihenPraefix.get(praefix(f.titel)) || 0) >= 2;
}

// Folgen von Krimi- und Fernsehreihen (Tatort, Polizeiruf, "Reihe: Folgentitel") sind keine eigenständigen Filme: raus.
const KRIMIREIHE = /^(tatort|polizeiruf\b)/i;
const istSerie = (t, name) => KRIMIREIHE.test(t.topic || '') || KRIMIREIHE.test(name)
  || /\bstaffel \d|\bfolge \d/i.test(name)
  || (name.includes(': ') && norm(name.split(': ')[0]) === norm(t.topic || ''));
// Nur-Mediathek-Einträge (TMDB kennt sie nicht) im Muster "Reihe: Folge" sind fast immer Serienfolgen
const reihenFolge = (name) => /^[^:]{3,}: \S/.test(name);

// 2) Mediatheken über MediathekView
// Film aus der Mediathek, den TMDB nicht kennt (oft deutsche Fernsehfilme, Krimis, Dokus):
// trotzdem aufnehmen, mit den Angaben der Mediathek (ohne Poster und IMDb)
function mediathekFilm(t, titel) {
  const id = 'mv' + kurzHash(norm(titel));
  let f = filme.get(id);
  if (!f) { f = { id, wo: [], rang: 1e6 }; filme.set(id, f); }
  titelIndex.set(norm(titel), f);
  if (zeitUebrig() && !tmdbGebremst) { f.gesucht = heute; f.suchVersion = SUCH_VERSION; } // nur wenn wirklich bei TMDB gesucht wurde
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
      .filter((t) => /film|kino|movie|cinema|fernsehfilm|krimi/i.test(t.topic + ' ' + t.title)
        || (ARD_DRITTE.includes(sender) && eigenerTitel(t) && !KEIN_FILM.test(t.topic + ' ' + t.title)))
      .filter((t) => !/trailer|premiere|making.of|hörfassung|parlament|arena|debatte|abstimmung|filmpreis|preisverleihung|preis des|info extra|regierungserkl/i.test(t.title))
      .map((t) => ({ ...t, name: sauber(t.title) }))
      .filter((t) => !istSerie(t, t.name))
      .filter((t) => !istBuehne({ titel: t.name, text: t.description, genres: [] }))
      .filter((t) => { const k = norm(t.name); return !gesehen.has(k) && gesehen.add(k); });

    let gefunden = 0, eigene = 0, weg = 0;
    await parallel(treffer, 4, async (t) => {
      let f = await suche(t.name);
      // Dritte Programme (NDR, WDR, BR, …): nur Filme, die TMDB kennt. Sonst sind es meist Sendungen, keine Spielfilme.
      // (Eigene Mediathek-Einträge aus früheren Läufen, IDs mv…, zählen nicht als bekannt.)
      if ((!f || /^mv/.test(f.id)) && ARD_DRITTE.includes(sender)) { weg++; return; }
      if ((!f || /^mv/.test(f.id)) && reihenFolge(t.name)) { weg++; return; }
      if (!f) { f = mediathekFilm(t, t.name); eigene++; }
      wo(f, { name: anzeige, link: t.url_website });
      ohneRang.mediathek.add(f);
      gefunden++;
    });
    console.log(`${anzeige} (${sender}): ${treffer.length} Einträge, ${gefunden} Filme (davon ${eigene} nur aus der Mediathek${weg ? `, ${weg} Sendungen/Serienfolgen weggelassen` : ''})`);
  }
}

// 3) Wingo TV plus: Spielfilme der letzten 7 Tage aus dem TV-Programm
const tag = (d) => d.toISOString().slice(0, 10).replace(/-/g, '') + '0000';
const istSpielfilm = (b) => b.Relations?.some((r) => r.Role === 'Genre' && String(r.TargetIdentifier).startsWith('100.'));

async function wingo() {
  const jetzt = Date.now();
  const sendungen = [], programm = [];
  const aufgaben = [];
  // t = -1: morgen, für das TV-Programm der nächsten 24 Stunden
  for (const s of WINGO_SENDER) for (let t = REPLAY_TAGE; t >= -1; t--) aufgaben.push({ s, t });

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
        if ((bis - von) / 6e4 < MIN_DAUER) continue;
        const info = b.Content.Description;
        // TV-Programm: läuft gerade oder beginnt in den nächsten 24 Stunden
        if (bis > jetzt && von < jetzt + TV_STUNDEN * 36e5) {
          programm.push({ titel: info.Title, sender: s, von, bis, dauer: Math.round((bis - von) / 6e4), jahr: Number(String(info.ReleaseDate || '').slice(0, 4)) || 0, text: info.Summary || info.ShortSummary || '' });
          continue;
        }
        // schon gelaufen und noch im Replay
        if (!(bis < jetzt && von > jetzt - REPLAY_TAGE * 864e5)) continue;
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
    if (zeitUebrig() && !tmdbGebremst) { f.gesucht = heute; f.suchVersion = SUCH_VERSION; }
    filme.set(id, f); titelIndex.set(norm(x.titel), f);
    return f;
  };
  await parallel([...einmal.values()], 4, async (x) => {
    // Unbekannt bei TMDB: trotzdem zeigen, mit den Angaben aus dem TV-Programm
    let f = await suche(x.titel, x.jahr);
    // Serienfolgen ("Reihe: Folge", Tatort, Polizeiruf), die TMDB nicht als Film kennt: raus
    if ((!f || /^(mv|tv)/.test(f.id)) && (reihenFolge(x.titel) || istSerie({}, x.titel))) return;
    f = f || tvFilm(x);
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

  // TV-Programm der nächsten 24 Stunden: gleicher Film auf gleichem Sender nur mit dem nächsten Termin
  const naechste = new Map();
  for (const x of programm.sort((a, b) => a.von - b.von)) {
    const k = norm(x.titel) + '|' + x.sender.id;
    if (!naechste.has(k)) naechste.set(k, x);
  }
  let imTv = 0;
  await parallel([...naechste.values()], 4, async (x) => {
    let f = await suche(x.titel, x.jahr);
    if ((!f || /^(mv|tv)/.test(f.id)) && (reihenFolge(x.titel) || istSerie({}, x.titel))) return;
    f = f || tvFilm(x);
    wo(f, { name: x.sender.name, gruppe: 'tv', logo: x.sender.logo, lief: new Date(x.von).toISOString(), ende: new Date(x.bis).toISOString() });
    ohneRang.tv.add(f);
    imTv++;
  });
  console.log(`TV-Programm (${TV_STUNDEN} h): ${naechste.size} Spielfilme, ${imTv} übernommen`);
}

// 4) Filmreihen über TMDB-Sammlungen ("Stirb Langsam Filmreihe" usw.)
async function reihen() {
  // Wikidata-Reihen aus früheren Läufen (ID Q…) werden durch TMDB-Sammlungen (ID c…) ersetzt
  const reihenNeu = Object.fromEntries(Object.entries(alt.reihen ?? {}).filter(([id]) => id.startsWith('c')));
  const gesucht = new Set([...filme.values()].filter((f) => f.reiheTmdb && f.wo.length).map((f) => f.reiheTmdb));
  await parallel([...gesucht], 4, async (cid) => {
    const id = 'c' + cid;
    if (reihenNeu[id] && !faellig(reihenNeu[id].geholt, id)) return;
    if (!zeitUebrig() || tmdbGebremst) return;
    try {
      const c = await tmdb(`/collection/${cid}`, { language: 'de-DE' });
      if (!c) return;
      const teile = (c.parts ?? [])
        .filter((p) => p.release_date && p.release_date <= heute.slice(0, 10))
        .sort((a, b) => a.release_date.localeCompare(b.release_date))
        .map((p, i) => ({ tmdb: p.id, titel: p.title, jahr: p.release_date.slice(0, 4), nr: String(i + 1) }));
      reihenNeu[id] = { name: c.name.replace(/[\s–-]*(filmreihe|reihe|collection|sammlung)$/i, '').trim(), teile, geholt: heute };
    } catch (e) { console.warn('Filmreihe fehlt:', cid, e.message); }
  });
  // Reihen mit nur einem Teil sind keine
  for (const [id, r] of Object.entries(reihenNeu)) if (r.teile.length < 2) delete reihenNeu[id];
  // Teile, die noch nicht in der Datenbank sind, dazuholen (für Poster und Infos, ausgegraut)
  const fehlend = Object.values(reihenNeu).flatMap((r) => r.teile).filter((t) => !nachTmdb.has(t.tmdb));
  await parallel(fehlend.slice(0, 300), 4, (t) => holen(t.tmdb));
  // Verknüpfen
  for (const f of filme.values()) f.reihe = f.reiheTmdb && reihenNeu['c' + f.reiheTmdb] ? 'c' + f.reiheTmdb : null;
  for (const r of Object.values(reihenNeu)) for (const t of r.teile) { const f = nachTmdb.get(t.tmdb); if (f) t.id = f.id; else delete t.id; }
  console.log('Filmreihen:', Object.keys(reihenNeu).length);
  return reihenNeu;
}

// 5) IMDb-Bewertungen aus dem täglichen IMDb-Datensatz
async function imdbBewertungen() {
  try {
    const res = await fetch(IMDB_BEWERTUNGEN, { signal: AbortSignal.timeout(180e3) });
    if (!res.ok) throw new Error('IMDb ' + res.status);
    const text = gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8');
    let n = 0;
    for (const zeile of text.split('\n')) {
      const [tt, wert, stimmen] = zeile.split('\t');
      const f = nachImdb.get(tt);
      if (!f || !stimmen) continue;
      f.bewertung = Math.round(Number(wert) * 10) / 10;
      f.stimmen = Number(stimmen);
      n++;
    }
    console.log('IMDb-Bewertungen:', n);
  } catch (e) { console.warn('IMDb-Bewertungen nicht geladen (alte bleiben):', e.message); }
}

const NUR = process.env.NUR; // zum Testen, z. B. NUR=streaming
await streaming();
if ((!NUR || NUR.includes('mediathek')) && !SCHNELL.length) await mediatheken();
if ((!NUR || NUR.includes('wingo')) && !SCHNELL.length) await wingo();

// Filmwünsche aus der App (erweiterte Suche): data/wuensche.json mit TMDB-Nummern, jeder Lauf holt die fehlenden
{
  const wuensche = JSON.parse(await readFile(new URL('../data/wuensche.json', import.meta.url), 'utf8').catch(() => '{}'));
  const offen = SCHNELL.length ? [] : Object.keys(wuensche).map(Number).filter((id) => id && !nachTmdb.has(id));
  let n = 0;
  await parallel(offen, 4, async (id) => { if (await holen(id)) n++; });
  console.log('Filmwünsche:', Object.keys(wuensche).length, 'insgesamt,', offen.length, 'neu,', n, 'geholt');
  if (offen.length) titelIndex = nachTitel();
}

// Die besten und bekanntesten Filme überhaupt, auch wenn sie gerade nirgends laufen:
// für Suche, Watchlist und Quiz, und damit sie sofort "neu verfügbar" sind, sobald ein Dienst sie bringt.
// TMDB "Top Rated" (1200) plus die meistbewerteten (1000). Die Listen einmal pro Tag, neue Filme höchstens 600 pro Lauf.
let kanonStand = alt.kanonStand || '';
if ((!NUR || NUR.includes('kanon')) && !SCHNELL.length && kanonStand !== heute) {
  const ids = new Set();
  try {
    for (let seite = 1; seite <= 60 && !tmdbGebremst; seite++) {
      const r = await tmdb('/movie/top_rated', { language: 'de-DE', page: seite });
      for (const x of r?.results ?? []) ids.add(x.id);
      if (!r || seite >= r.total_pages) break;
    }
    for (let seite = 1; seite <= 50 && !tmdbGebremst; seite++) {
      const r = await tmdb('/discover/movie', { sort_by: 'vote_count.desc', 'with_runtime.gte': MIN_DAUER, include_adult: 'false', language: 'de-DE', page: seite });
      for (const x of r?.results ?? []) ids.add(x.id);
      if (!r || seite >= r.total_pages) break;
    }
  } catch (e) { console.warn('Bestenlisten nicht geladen:', e.message); }
  const neu = [...ids].filter((id) => !nachTmdb.has(id));
  const vorher = neuGeholt;
  await parallel(neu.slice(0, 600), 6, async (id) => { if (zeitUebrig() && !tmdbGebremst) await holen(id); });
  const geholt = neuGeholt - vorher;
  console.log('Beste Filme:', ids.size, 'in den Listen,', neu.length, 'noch nicht in der Datenbank,', geholt, 'jetzt geholt');
  // Fertig, wenn nur noch Kurzfilme (unter 60 Minuten, werden nie aufgenommen) übrig sind: morgen wieder schauen
  if (ids.size > 1000 && neu.length - geholt < 80) kanonStand = heute;
  titelIndex = nachTitel();
}

let vollFertig = true;
// Alle übrigen Filme der Datenbank auffrischen (Wingo, Mediathek, Filmreihen, nicht mehr verfügbare):
// Beschreibung, Poster, Trailer, Genres, Filmreihe. Fällig alle 7–13 Tage (verteilt), was gerade läuft zuerst.
// Alte Einträge aus der JustWatch-Zeit bekommen dabei ihre TMDB-Nummer (über die IMDb-Nummer).
{
  const offen = [...filme.values()]
    .filter((f) => !/^(mv|tv)/.test(f.id) && (f.tmdb || f.imdb) && f.tmdbGeholt !== heute && (faellig(f.tmdbGeholt, f.id) || f.mit === undefined || f.englisch === undefined))
    .sort((a, b) => (b.wo.length > 0) - (a.wo.length > 0) || String(a.tmdbGeholt || '').localeCompare(String(b.tmdbGeholt || '')));
  const vorher = neuGeholt;
  vollFertig = offen.length <= 6000;
  await parallel(offen.slice(0, 6000), 6, async (f) => {
    if (!zeitUebrig() || tmdbGebremst) { vollFertig = false; return; }
    if (!zeitUebrig() || tmdbGebremst) return;
    try {
      let id = f.tmdb;
      if (!id) id = (await tmdb(`/find/${f.imdb}`, { external_source: 'imdb_id' }))?.movie_results?.[0]?.id;
      if (id) await holen(id); else f.tmdbGeholt = heute; // TMDB kennt ihn nicht: in einer Woche wieder
    } catch (e) { /* nächstes Mal */ }
  });
  console.log('Aufgefrischt:', neuGeholt - vorher, 'von', offen.length, 'fälligen');
}

const alleReihen = (!NUR || NUR.includes('reihen')) && !SCHNELL.length ? await reihen() : (alt.reihen ?? {});
await imdbBewertungen();

// "Gerade angesagt": die aktuelle TMDB-Beliebtheit für alle Filme. Die Top 2000 kommen frisch aus der
// Liste "Popular", dazu die Werte aus den Dienst-Listen; alle übrigen behalten den Wert der letzten Auffrischung.
try {
  for (let seite = 1; seite <= (SCHNELL.length ? 0 : 100) && zeitUebrig(25) && !tmdbGebremst; seite++) {
    const r = await tmdb('/movie/popular', { language: 'de-DE', page: seite });
    for (const x of r?.results ?? []) popFrisch.set(x.id, x.popularity);
    if (!r || seite >= r.total_pages) break;
  }
} catch (e) { console.warn('Popular-Liste nur teilweise:', e.message); }
let popNeu = 0;
for (const [id, pop] of popFrisch) { const f = nachTmdb.get(id); if (f) { f.pop = pop; popNeu++; } }
console.log('Beliebtheit aktualisiert:', popNeu);

// Wingo und Mediatheken haben keine eigene Beliebtheit: jede Quelle bekommt ihre eigene Top-Liste,
// sortiert nach der TMDB-Beliebtheit, dann nach der Zahl der IMDb-Stimmen (= wie bekannt er ist).
// So mischen sie sich gleichberechtigt mit den Streaming-Listen.
for (const menge of Object.values(ohneRang)) {
  [...menge].sort((a, b) => (b.pop || 0) - (a.pop || 0) || (b.stimmen || 0) - (a.stimmen || 0))
    .forEach((f, i) => { f.rang = Math.min(f.rang, i); });
}

// Trailer-Links prüfen: gibt es das YouTube-Video noch? (wöchentlich verteilt)
{
  const pruefen = SCHNELL.length ? [] : [...filme.values()].filter((f) => f.trailer && faellig(f.trailerGeprueft)).slice(0, 8000);
  let weg = 0, geprueft = 0;
  await parallel(pruefen, 6, async (f) => {
    if (!zeitUebrig(28)) return;
    try {
      const res = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + f.trailer));
      if (res.status === 404 || res.status === 400) { f.trailer = ''; weg++; } // Video gelöscht: Knopf "Trailer suchen"
      if (res.ok || [400, 401, 403, 404].includes(res.status)) { f.trailerGeprueft = heute; geprueft++; }
    } catch { /* YouTube nicht erreichbar: nächstes Mal */ }
  });
  console.log('Trailer geprüft:', geprueft, 'davon nicht mehr da:', weg);
}

for (const f of filme.values()) {
  if (!f.wo.length) continue;
  f.zuletzt = heute; delete f.zuletztBei;
  // Seit wann verfügbar: neu dazugekommen = heute; beim ersten Mal das Startdatum des Angebots, falls bekannt
  if (!warDa.has(f.id)) f.seit = heute;
}

// Blacklist: In der App aussortierte Filme fliegen raus und kommen nie wieder (nur ID, TMDB-Nummer und Titel bleiben dort)
const blacklist = JSON.parse(await readFile(new URL('../data/blacklist.json', import.meta.url), 'utf8').catch(() => '{}'));
// Einträge mit Gruppen-Kennung (g, vom Briefkasten) blendet nur die App dieser Gruppen aus; gelöscht wird nur, was für alle gilt
const fuerAlle = Object.fromEntries(Object.entries(blacklist).filter(([, b]) => !b.g));
const schwarzTmdb = new Set(Object.values(fuerAlle).map((b) => b.tmdb).filter(Boolean));
const gesperrt = (f) => f.id in fuerAlle || (f.tmdb && schwarzTmdb.has(f.tmdb));
console.log('Blacklist:', Object.keys(blacklist).length, 'Filme,', [...filme.values()].filter(gesperrt).length, 'davon gelöscht');

const liste = [...filme.values()]
  .filter((f) => !gesperrt(f))
  .filter((f) => !istBuehne(f))
  .filter((f) => !istHerzkino(f))
  // Eigene Mediathek-/TV-Einträge, die nirgends mehr laufen, weglassen (kommen wieder, wenn sie wieder laufen)
  .filter((f) => f.wo.length || !/^(mv|tv)/.test(f.id))
  .sort((a, b) => (b.wo.length > 0) - (a.wo.length > 0) || a.rang - b.rang)
  .map(({ rang, bewertungVersucht, aktualisiert, ...f }) => f);
console.log('TMDB-Anfragen:', anfragen, '| Laufzeit:', Math.round((Date.now() - START) / 60e3), 'min');
await writeFile(DATEI, JSON.stringify({ stand: heute, kanonStand, filme: liste, reihen: alleReihen }));
// Für die App: Beschreibungen in 32 kleinen Dateien, dazu stamm.json, neu.json und angebote.json (siehe unten).
// Die Beschreibungen (gut die Hälfte der Grösse) kommen in 32 kleine Dateien data/texte/NN.json, die App lädt sie erst beim Anschauen.
const NUR_INTERN = ['tmdbGeholt', 'trailerGeprueft', 'gesucht', 'suchVersion', 'reiheTmdb', 'sprache', 'text', 'ang'];
const WEIHNACHTSFILM = /weihnacht|christmas|xmas|x-mas|santa|nikolaus|grinch|advent|heiligabend|rentier|schneemann|christkind|elfen|elf\b|nussknacker|tannenbaum|bescherung|polarexpress|polar express/i;
const schlank = (f) => {
  const o = { ...f }; for (const k of NUR_INTERN) delete o[k];
  if (WEIHNACHTSFILM.test(f.titel + ' ' + (f.text || '') + ' ' + (f.sw || []).join(' '))) o.xmas = 1;
  return o;
};
const TEXT_TEILE = 32;
const textTeil = (id) => { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % TEXT_TEILE; };
const teile = Array.from({ length: TEXT_TEILE }, () => ({}));
for (const f of liste) if (f.text) teile[textTeil(f.id)][f.id] = f.text;
const TEXTE = new URL('../data/texte/', import.meta.url);
await mkdir(TEXTE, { recursive: true });
for (let i = 0; i < TEXT_TEILE; i++) await writeFile(new URL(String(i).padStart(2, '0') + '.json', TEXTE), JSON.stringify(teile[i]));

// Für die App drei Dateien:
// stamm.json     alle Filme mit allem, was sich selten ändert (Titel, Poster, Besetzung …). Nur im Monatslauf neu geschrieben,
//                das Handy lädt sie also etwa einmal im Monat.
// neu.json       was seit dem Monatslauf dazugekommen ist oder sich geändert hat. Klein, bei jedem Lauf neu.
// angebote.json  bei jedem Lauf: wo die verfügbaren Filme gerade laufen, dazu Beliebtheit, IMDb-Bewertung und "seit".
//                Anbieter (Name, Logo, Land …) stehen einmal in einem Verzeichnis, die Filme verweisen nur darauf.
const TAEGLICH = ['wo', 'pop', 'bewertung', 'stimmen', 'seit', 'zuletzt', 'zuletztBei'];
const WEICH = ['pop', 'bewertung', 'stimmen']; // bei nicht verfügbaren Filmen reicht der Wert vom Monatslauf
// Wann ein nicht mehr verfügbarer Film zuletzt lief: ändert sich, wenn er aus dem Angebot fällt. Steht dann in angebote.json
// ("vorbei"), damit nicht der ganze Film in neu.json muss.
const VORBEI = ['zuletzt', 'zuletztBei', 'seit'];
const stabil = (x) => JSON.stringify(x, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));
const ohne = (o, felder) => { const x = { ...o }; for (const k of felder) delete x[k]; return x; };
const stammSatz = (f) => {
  const o = schlank(f);
  if (o.poster?.startsWith(BILD + '/')) o.poster = o.poster.slice(BILD.length); // "/abc.jpg": die App setzt den Anfang wieder davor
  if (f.wo.length) for (const k of TAEGLICH) delete o[k]; else delete o.wo;
  return o;
};
const saetze = liste.map(stammSatz);
let stamm = stammAlt;
if (!stammAlt || VOLL) {
  stamm = { stand: heute, monat: !stammAlt || vollFertig ? MONAT : stammAlt.monat, filme: saetze, reihen: alleReihen };
  await writeFile(STAMM, JSON.stringify(stamm));
  console.log('Stammdaten neu geschrieben', stamm.monat === MONAT ? '' : '(Monatslauf nicht fertig, der nächste Lauf macht weiter)');
}
const imStamm = new Map(stamm.filme.map((x) => [x.id, x]));
const jetztIds = new Set(saetze.map((x) => x.id));
const reihenNeu = Object.fromEntries(Object.entries(alleReihen).filter(([id, r]) => stabil(r) !== stabil(stamm.reihen?.[id])));
const neu = {
  stand: heute, stamm: stamm.stand,
  filme: saetze.filter((x) => { const a = imStamm.get(x.id); return !a || stabil(ohne(a, [...WEICH, ...VORBEI])) !== stabil(ohne(x, [...WEICH, ...VORBEI])); }),
  weg: [...imStamm.keys()].filter((id) => !jetztIds.has(id)),
  reihen: reihenNeu,
  reihenWeg: Object.keys(stamm.reihen || {}).filter((id) => !(id in alleReihen)),
};
await writeFile(new URL('../data/neu.json', import.meta.url), JSON.stringify(neu));
const STATISCH = ['gruppe', 'name', 'land', 'kosten', 'logo', 'hg'];
const anbieter = [], anbieterNr = new Map();
const angebotListe = liste.filter((f) => f.wo.length).map((f) => {
  const o = {
    id: f.id,
    wo: f.wo.map((w) => {
      const a = {}, rest = {};
      for (const [k, v] of Object.entries(w)) (STATISCH.includes(k) ? a : rest)[k] = v;
      const key = stabil(a);
      if (!anbieterNr.has(key)) { anbieterNr.set(key, anbieter.length); anbieter.push(a); }
      return Object.keys(rest).length ? [anbieterNr.get(key), rest] : anbieterNr.get(key);
    }),
  };
  for (const k of TAEGLICH) if (k !== 'wo' && f[k] !== undefined) o[k] = f[k];
  return o;
});
const vorbei = {}, verfIds = new Set(angebotListe.map((x) => x.id));
for (const x of saetze) {
  if (verfIds.has(x.id)) continue; // verfügbare Filme haben ihre Werte in "filme"
  const a = imStamm.get(x.id) || {};
  if (VORBEI.some((k) => stabil(a[k]) !== stabil(x[k]))) vorbei[x.id] = Object.fromEntries(VORBEI.map((k) => [k, x[k] ?? null]));
}
await writeFile(new URL('../data/angebote.json', import.meta.url), JSON.stringify({ stand: heute, anbieter, filme: angebotListe, vorbei }));
console.log('App-Dateien: stamm', stamm.filme.length, '| neu/geändert', neu.filme.length, '| weg', neu.weg.length, '| verfügbar', angebotListe.length, '| Anbieter', anbieter.length);
console.log('Gespeichert:', liste.length, 'Filme,', liste.filter((f) => f.wo.length).length, 'gerade verfügbar');
