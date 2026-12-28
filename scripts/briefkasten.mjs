// Briefkasten: holt Anfragen aus den Speichern aller Gruppen ab (movienight-daten-*).
// Gruppen, deren Schlüssel nicht ins App-Repo schreiben darf, legen Filmwünsche, Bestenlisten-Einträge
// und "Filme jetzt holen" in anfragen.json in ihrem eigenen Speicher ab. Eingeschaltete Dienste und die
// Quatsch-Liste stehen ohnehin in movienight.json. Dieses Skript trägt alles in die Dateien unter data/ ein,
// die das Update und die App lesen. Braucht das Secret GRUPPEN_TOKEN (alle Speicher; Schreiben braucht nur der KI-Lauf).
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const TOKEN = process.env.GRUPPEN_TOKEN;
const BESITZER = 'lars97schroeder-art';
const datei = (n) => new URL(`../data/${n}`, import.meta.url);
const lesen = async (n, leer) => JSON.parse(await readFile(datei(n), 'utf8').catch(() => JSON.stringify(leer)));
const schreiben = (n, d) => writeFile(datei(n), JSON.stringify(d, null, 1) + '\n');
const gleich = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const kennung = (repo) => createHash('sha256').update(repo).digest('hex').slice(0, 12);

if (!TOKEN) { console.log('Kein GRUPPEN_TOKEN hinterlegt: nichts zu tun.'); process.exit(0); }

async function api(pfad) {
  const r = await fetch((process.env.GITHUB_API || 'https://api.github.com') + pfad, { headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/vnd.github+json' } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${pfad}: ${r.status}`);
  return r.json();
}
async function schreibeDatei(repo, name, daten, nachricht) {
  const alt = await api(`/repos/${repo}/contents/${name}`);
  const r = await fetch((process.env.GITHUB_API || 'https://api.github.com') + `/repos/${repo}/contents/${name}`, {
    method: 'PUT', headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: nachricht, content: Buffer.from(JSON.stringify(daten, null, 1)).toString('base64'), ...(alt?.sha ? { sha: alt.sha } : {}) }),
  });
  if (!r.ok) throw new Error(`${repo}/${name}: ${r.status}`);
}
async function inhalt(repo, name) {
  const f = await api(`/repos/${repo}/contents/${name}`);
  if (!f?.content) return null;
  try { return JSON.parse(Buffer.from(f.content, 'base64').toString('utf8')); } catch (e) { return null; }
}

// Alle Gruppen-Speicher
const speicher = [];
for (let seite = 1; seite < 20; seite++) {
  const liste = await api(`/user/repos?per_page=100&page=${seite}&affiliation=owner`);
  if (!liste?.length) break;
  speicher.push(...liste.map((r) => r.full_name).filter((n) => n.startsWith(`${BESITZER}/movienight-daten-`)));
  if (liste.length < 100) break;
}
console.log('Gruppen-Speicher:', speicher.length);

// Welche Dienste das Update nur auf Wunsch holt (steht in update.mjs)
const SCHALTER = new Set([...(await readFile(new URL('update.mjs', import.meta.url), 'utf8')).matchAll(/schalter: '([\w-]+)'/g)].map((m) => m[1]));
const titel = new Map((await lesen('stamm.json', { filme: [] })).filme.map((f) => [f.id, f]));

const heute = new Date().toISOString().slice(0, 10);
const dienste = await lesen('dienste-aktiv.json', {}), dienstAlt = structuredClone(dienste);
const wuensche = await lesen('wuensche.json', {}), wunschAlt = structuredClone(wuensche);
const blacklist = await lesen('blacklist.json', {}), schwarzAlt = structuredClone(blacklist);
const stand = await lesen('briefkasten.json', {}), standAlt = structuredClone(stand);
const SPIEL_DATEIEN = ['bestenliste.json', 'bestenliste-fangen.json', 'bestenliste-quiz.json'];
const listen = Object.fromEntries(await Promise.all(SPIEL_DATEIEN.map(async (n) => [n, await lesen(n, [])])));
const listenAlt = structuredClone(listen);
const aktivSeit = (id) => dienste[id] && Date.now() - Date.parse(dienste[id]) < 60 * 864e5;

const schnell = new Set();
let holen = false;
const quatschJeGruppe = new Map();
// "Wünsch dir was": Wünsche an die App aus allen Gruppen; landen im privaten Speicher der Admin-Gruppe (die mit admin: true)
const appWuensche = [];
let adminSpeicher = null, adminPush = {};
for (const repo of speicher) {
  const ich = kennung(repo);
  const [g, a] = await Promise.all([inhalt(repo, 'movienight.json'), inhalt(repo, 'anfragen.json')]);
  if (!g && !a) continue;
  // Eingeschaltete Dienste, wie die App sie meldet
  if (g) {
    const an = [...(Array.isArray(g.quellen) ? g.quellen : []).filter((x) => SCHALTER.has(x)), ...(g.primeKosten ? ['prime-kosten'] : []), ...(g.land === 'DE' ? ['land-DE'] : [])];
    for (const x of an) { if (!aktivSeit(x)) schnell.add(x); dienste[x] = heute; }
    quatschJeGruppe.set(ich, new Set((Array.isArray(g.quatsch) ? g.quatsch : []).map(String)));
    if (g.admin === true) { adminSpeicher = repo; adminPush = g.push || {}; }
  }
  if (!a) continue;
  for (const [id, w] of Object.entries(a.wuensche || {})) {
    if (!/^\d{1,9}$/.test(id) || wuensche[id]) continue;
    wuensche[id] = { t: String(w.t || '').slice(0, 200), p: /^\/\w+\.(jpg|png)$/.test(w.p || '') ? w.p : '', j: String(w.j || '').replace(/\D/g, '').slice(0, 4), zeit: String(w.zeit || new Date().toISOString()).slice(0, 30) };
    holen = true;
  }
  for (const n of SPIEL_DATEIEN) for (const e of a.punkte?.[n] || []) {
    const eintrag = { name: String(e.name || 'Anonym').slice(0, 20), punkte: Math.max(0, Math.min(100000, Math.round(Number(e.punkte) || 0))), zeit: String(e.zeit || '').slice(0, 30), ...(e.gruppe ? { gruppe: String(e.gruppe).slice(0, 40) } : {}) };
    if (eintrag.punkte > 0 && !listen[n].some((x) => x.zeit === eintrag.zeit && x.name === eintrag.name)) listen[n].push(eintrag);
  }
  const seitW = stand['w:' + ich] || '';
  for (const w of Array.isArray(a.appWuensche) ? a.appWuensche : []) {
    const z = String(w.zeit || '').slice(0, 30), text = String(w.text || '').trim().slice(0, 500);
    if (!text || !z || z <= seitW) continue;
    appWuensche.push({ text, name: String(w.name || '').slice(0, 30), gruppe: String(g?.name || '').slice(0, 40), zeit: z });
    if (z > (stand['w:' + ich] || '')) stand['w:' + ich] = z;
  }
  const zeit = String(a.holen?.zeit || '');
  if (zeit && zeit > (stand[ich] || '')) {
    stand[ich] = zeit; holen = true;
    for (const x of String(a.holen.schnell || '').split(',')) if (/^[\w-]+$/.test(x)) schnell.add(x);
  }
}
for (const n of SPIEL_DATEIEN) listen[n] = listen[n].sort((a, b) => b.punkte - a.punkte).slice(0, 20);

// Quatsch: Einträge der Gruppen tragen ihre Kennung (g) und gelten nur für sie; ohne g gelten sie für alle
for (const [id, b] of Object.entries(blacklist)) if (b.g) {
  b.g = b.g.filter((k) => quatschJeGruppe.has(k) ? quatschJeGruppe.get(k).has(id) : true);
  if (!b.g.length) delete blacklist[id];
}
for (const [k, ids] of quatschJeGruppe) for (const id of ids) {
  if (blacklist[id] && !blacklist[id].g) continue; // gilt schon für alle
  const f = titel.get(id);
  if (!blacklist[id]) { if (!f) continue; blacklist[id] = { t: f.titel, ...(f.tmdb ? { tmdb: f.tmdb } : {}), g: [] }; }
  if (!blacklist[id].g.includes(k)) blacklist[id].g.push(k);
}

// Neue App-Wünsche zur Admin-Gruppe bringen und dort Bescheid geben
if (appWuensche.length && adminSpeicher) {
  const alt = (await inhalt(adminSpeicher, 'app-wuensche.json')) || [];
  await schreibeDatei(adminSpeicher, 'app-wuensche.json', [...alt, ...appWuensche].slice(-200), 'Wünsch dir was');
  console.log('App-Wünsche:', appWuensche.length, 'neu');
  const abos = Object.values(adminPush).filter((x) => x?.endpoint).map(({ endpoint, keys }) => ({ endpoint, keys }));
  if (abos.length) await fetch('https://movienight-klingel.schlemmer-lars.workers.dev/push', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ abos, titel: '💡 Wünsch dir was', text: appWuensche.length > 1 ? `${appWuensche.length} neue Wünsche für die App` : `${appWuensche[0].name || 'Jemand'}${appWuensche[0].gruppe ? ' (' + appWuensche[0].gruppe + ')' : ''}: ${appWuensche[0].text.slice(0, 120)}`, tag: 'wunsch', url: './?wuensche=1' }) }).catch(() => {});
} else if (appWuensche.length) {
  // noch keine Admin-Gruppe bekannt: später nochmal versuchen
  for (const k of Object.keys(stand)) if (k.startsWith('w:') && !(k in standAlt)) delete stand[k]; else if (k.startsWith('w:')) stand[k] = standAlt[k];
  console.log('App-Wünsche warten: keine Admin-Gruppe gefunden');
}
const geaendert = [];
if (!gleich(dienste, dienstAlt)) { await schreiben('dienste-aktiv.json', dienste); geaendert.push('dienste-aktiv.json'); }
if (!gleich(wuensche, wunschAlt)) { await schreiben('wuensche.json', wuensche); geaendert.push('wuensche.json'); }
if (!gleich(blacklist, schwarzAlt)) { await schreiben('blacklist.json', blacklist); geaendert.push('blacklist.json'); }
if (!gleich(stand, standAlt)) { await schreiben('briefkasten.json', stand); geaendert.push('briefkasten.json'); }
for (const n of SPIEL_DATEIEN) if (!gleich(listen[n], listenAlt[n])) { await schreiben(n, listen[n]); geaendert.push(n); }
console.log('Geändert:', geaendert.join(', ') || 'nichts');

// Für den Workflow: Update starten? (schnell = nur diese Dienste zuerst)
const brauchtLauf = holen || schnell.size;
await writeFile(process.env.AUSGABE || '/dev/null', brauchtLauf ? `holen=1\nschnell=${[...schnell].join(',')}\n` : 'holen=\n');
console.log(brauchtLauf ? `Update starten${schnell.size ? ` (zuerst schnell: ${[...schnell].join(',')})` : ''}` : 'Kein Update nötig');
