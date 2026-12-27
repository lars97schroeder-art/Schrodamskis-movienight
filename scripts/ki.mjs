// KI-Tipps: einmal am Tag sucht die Gratis-KI von Cloudflare (Workers AI) für jede Gruppe Filme aus,
// die zu ihren Vorlieben passen, mit einem kurzen Grund. Das Ergebnis landet als ki.json im privaten
// Speicher der Gruppe; die App zeigt davon bis zu 6 in "Heute für euch".
// Braucht die Secrets GRUPPEN_TOKEN (Lesen und Schreiben, alle Speicher), CLOUDFLARE_ACCOUNT_ID und CLOUDFLARE_API_TOKEN.
import { readFile } from 'node:fs/promises';

const TOKEN = process.env.GRUPPEN_TOKEN, KONTO = process.env.CLOUDFLARE_ACCOUNT_ID, CF = process.env.CLOUDFLARE_API_TOKEN;
const MODELL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const BESITZER = 'lars97schroeder-art';
const GH = process.env.GITHUB_API || 'https://api.github.com';
const CF_API = process.env.CLOUDFLARE_API || 'https://api.cloudflare.com/client/v4';
const MIN_SIGNALE = 5;   // so viele Filme, die die Gruppe mag, braucht es mindestens
const POOL = 120;        // so viele Kandidaten bekommt die KI zur Auswahl
const TIPPS = 8;         // so viele sucht sie aus (die App zeigt bis zu 6, falls einzelne nicht mehr laufen)

if (!TOKEN || !KONTO || !CF) { console.log('Secrets fehlen (GRUPPEN_TOKEN, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN): nichts zu tun.'); process.exit(0); }
const lesen = async (n) => JSON.parse(await readFile(new URL(`../data/${n}`, import.meta.url), 'utf8'));

async function gh(pfad, opts = {}) {
  const r = await fetch(GH + pfad, { ...opts, headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${pfad}: ${r.status} ${await r.text()}`);
  return r.json();
}
const ausB64 = (c) => JSON.parse(Buffer.from(c, 'base64').toString('utf8'));

// Filmdaten: Stamm + Neu für Titel/Genres/Besetzung, Angebote für Verfügbarkeit und Bewertung
const stamm = await lesen('stamm.json'), neu = await lesen('neu.json'), angebote = await lesen('angebote.json');
const film = new Map([...stamm.filme, ...neu.filme].map((f) => [f.id, f]));
const nachTmdb = new Map([...film.values()].map((f) => [f.tmdb, f]));
const anbieter = angebote.anbieter;
const verfuegbar = angebote.filme.map((a) => ({ ...a, f: film.get(a.id), wo: a.wo.map((i) => anbieter[i]).filter(Boolean) })).filter((a) => a.f);

// Alle Gruppen-Speicher
const speicher = [];
for (let seite = 1; seite < 20; seite++) {
  const liste = await gh(`/user/repos?per_page=100&page=${seite}&affiliation=owner`);
  if (!liste?.length) break;
  speicher.push(...liste.map((r) => r.full_name).filter((n) => n.startsWith(`${BESITZER}/movienight-daten-`)));
  if (liste.length < 100) break;
}
console.log('Gruppen-Speicher:', speicher.length);

const zeile = (f) => `${f.titel}${f.jahr ? ` (${f.jahr})` : ''} – ${(f.genres || []).slice(0, 2).join(', ')}${f.regie?.length ? `; Regie ${f.regie[0]}` : ''}${f.mit?.length ? `; mit ${f.mit.slice(0, 2).join(', ')}` : ''}`;

async function kiFragen(mag, magNicht, kandidaten) {
  const system = 'Du bist ein Filmkenner und hilfst einer kleinen Gruppe (Paar oder Freunde), heute Abend einen Film auszusuchen. Antworte nur mit JSON.';
  const nutzer = `Diese Filme mag die Gruppe:\n${mag.map((f) => '- ' + zeile(f)).join('\n')}\n\n`
    + (magNicht.length ? `Diese Filme mag sie nicht:\n${magNicht.map((f) => '- ' + zeile(f)).join('\n')}\n\n` : '')
    + `Wähle aus den folgenden Kandidaten genau ${TIPPS} Filme aus, die am besten zu ihrem Geschmack passen. Lieber abwechslungsreich als ${TIPPS}-mal dasselbe Genre. Nimm nur Nummern aus dieser Liste:\n`
    + kandidaten.map((f, i) => `${i + 1}. ${zeile(f)}`).join('\n')
    + `\n\nSchreibe zu jedem Film einen kurzen, lockeren Grund auf Deutsch (Schweizer Schreibweise mit ss statt ß, höchstens 110 Zeichen), der sich wenn möglich auf einen der Filme bezieht, die sie mögen, z. B. "Ruhig erzählt und überraschend wie Drive". Sprich die Gruppe mit "ihr" an.\n`
    + `Antworte genau so: {"tipps":[{"nr":1,"grund":"..."}]}`;
  const r = await fetch(`${CF_API}/accounts/${KONTO}/ai/run/${MODELL}`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + CF, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'system', content: system }, { role: 'user', content: nutzer }], max_tokens: 1200, temperature: 0.6 }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.success) throw new Error(`Cloudflare: ${r.status} ${JSON.stringify(d.errors || d).slice(0, 300)}`);
  const text = typeof d.result?.response === 'string' ? d.result.response : JSON.stringify(d.result?.response ?? '');
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  const tipps = JSON.parse(json).tipps;
  if (!Array.isArray(tipps)) throw new Error('KI-Antwort ohne Tipps: ' + text.slice(0, 200));
  const gesehen = new Set();
  return tipps.map((t) => ({ f: kandidaten[Number(t.nr) - 1], grund: String(t.grund || '').replace(/ß/g, 'ss').trim().slice(0, 140) }))
    .filter((t) => t.f && t.grund && !gesehen.has(t.f.id) && gesehen.add(t.f.id)).slice(0, TIPPS);
}

let fehler = 0;
for (const repo of speicher) {
  try {
    const datei = await gh(`/repos/${repo}/contents/movienight.json`);
    if (!datei?.content) { console.log(repo.split('/')[1], ': noch leer'); continue; }
    const g = ausB64(datei.content);
    const land = g.land === 'DE' ? 'DE' : 'CH', quellen = new Set(Array.isArray(g.quellen) ? g.quellen : ['prime', 'wingo', 'mediathek']);
    const tage = Math.min(7, Math.max(1, Number(g.wingoTage) || 7)), mindest = Number(g.mindest) || 0;
    const gesehen = new Set((g.gesehen || []).map(String)), merk = new Set((g.merkliste || []).map(String)), quatsch = new Set((g.quatsch || []).map(String));
    const summe = (id) => Object.values(g.urteile?.[id] || {}).reduce((s, w) => s + Number(w || 0), 0);
    // Was sie mögen: gut bewertet, auf der Watchlist; dazu Filme, die beim Wischen oft "ähnlich zu Gemochtem" waren
    const magIds = new Set([...Object.keys(g.urteile || {}).filter((id) => summe(id) > 0), ...merk]);
    const nichtIds = new Set([...Object.keys(g.urteile || {}).filter((id) => summe(id) < 0), ...[...quatsch].slice(-15)]);
    const geschmack = Object.entries(g.aehnlichkeit || {}).map(([t, [j, n]]) => [Number(t), (j || 0) - (n || 0)]);
    const magGeschmack = geschmack.filter(([, w]) => w >= 2).sort((a, b) => b[1] - a[1]).map(([t]) => nachTmdb.get(t)).filter(Boolean);
    const mag = [...[...magIds].map((id) => film.get(id)).filter(Boolean), ...magGeschmack].filter((f, i, a) => a.indexOf(f) === i).slice(0, 25);
    const magNicht = [...nichtIds].map((id) => film.get(id)).filter(Boolean).slice(0, 12);
    if (mag.length < MIN_SIGNALE) { console.log(repo.split('/')[1], `: erst ${mag.length} gemochte Filme, braucht ${MIN_SIGNALE}`); continue; }

    // Kandidaten: läuft bei ihnen (ohne Kaufen/Leihen, ohne kurzlebiges TV-Programm), gut genug, noch nicht gesehen oder gemerkt
    const laeuft = (a) => a.wo.some((w) => !w.kosten && quellen.has(w.gruppe) && w.gruppe !== 'tv' && (!w.land || w.land === land));
    const magTmdb = new Set(mag.map((f) => f.tmdb)), nahe = new Map();
    for (const f of mag) for (const t of f.aehnlich || []) nahe.set(t, (nahe.get(t) || 0) + 1);
    const pool = verfuegbar.filter((a) => laeuft(a) && !gesehen.has(a.id) && !merk.has(a.id) && !quatsch.has(a.id) && !magTmdb.has(a.f.tmdb) && (a.bewertung || 0) >= Math.max(mindest, 5.5))
      .map((a) => ({ a, wert: (nahe.get(a.f.tmdb) || 0) * 3 + (a.f.aehnlich || []).filter((t) => magTmdb.has(t)).length * 3 + (a.bewertung || 0) + Math.log10((a.stimmen || 0) + 10) }))
      .sort((x, y) => y.wert - x.wert).slice(0, POOL).map((x) => x.a.f);
    if (pool.length < TIPPS * 2) { console.log(repo.split('/')[1], ': zu wenige Kandidaten'); continue; }
    // gemischt, damit die KI nicht nur die ersten der Liste nimmt
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }

    const tipps = await kiFragen(mag, magNicht, pool);
    if (tipps.length < 3) throw new Error('KI hat zu wenige brauchbare Tipps geliefert');
    const inhaltNeu = { datum: new Date().toISOString().slice(0, 10), modell: MODELL, tipps: tipps.map((t) => ({ id: t.f.id, grund: t.grund })) };
    const alt = await gh(`/repos/${repo}/contents/ki.json`);
    await gh(`/repos/${repo}/contents/ki.json`, { method: 'PUT', body: JSON.stringify({ message: 'KI-Tipps', content: Buffer.from(JSON.stringify(inhaltNeu, null, 1)).toString('base64'), ...(alt?.sha ? { sha: alt.sha } : {}) }) });
    console.log(repo.split('/')[1], `: ${tipps.length} Tipps aus ${pool.length} Kandidaten (${mag.length} gemochte Filme)`);
    for (const t of tipps) console.log('   ', t.f.titel, '–', t.grund);
  } catch (e) { fehler++; console.log(repo.split('/')[1], ': Fehler –', e.message); }
}
if (fehler && fehler === speicher.length) process.exit(1);
