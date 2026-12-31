// Klingel für den Briefkasten: Die App einer Gruppe ruft das hier auf, nachdem sie eine Anfrage
// (Filmwunsch, "Filme holen", Bestenliste, Dienst) in ihren eigenen Speicher geschrieben hat.
// Der Dienst startet dann den Briefkasten-Lauf im App-Repo. Der Lauf wartet selbst 2 Minuten,
// damit mehrere Anfragen in einem Lauf landen; GitHub hält ohnehin nur einen wartenden Lauf.
// Der GitHub-Schlüssel liegt als Secret GH_TOKEN (nur "Actions: Read and write" fürs App-Repo).
const REPO = 'lars97schroeder-art/Schrodamskis-movienight';
const ERLAUBT = ['https://lars97schroeder-art.github.io', 'http://localhost:8765'];
let zuletzt = 0; // pro Instanz: höchstens einmal pro Minute klingeln

// ---------- Web-Push (Benachrichtigungen fürs Moviematch) ----------
// Die App schickt die Push-Adressen der anderen Gruppenmitglieder (aus ihrem privaten Gruppenspeicher) mit.
// Hier wird nur verschlüsselt (RFC 8291) und mit VAPID (RFC 8292) signiert verschickt; gespeichert wird nichts.
// Der private Schlüssel liegt als Secret VAPID_JWK (erzeugt von .github/workflows/vapid.yml).
const b64u = {
  aus: (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
  zu: (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
};
const text = new TextEncoder();
const verbinde = (...teile) => { const n = new Uint8Array(teile.reduce((a, t) => a + t.length, 0)); let i = 0; for (const t of teile) { n.set(t, i); i += t.length; } return n; };
async function hmac(schluessel, daten) {
  const k = await crypto.subtle.importKey('raw', schluessel, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, daten));
}
async function vapidKopf(endpunkt, jwk) {
  const kopf = b64u.zu(text.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const inhalt = b64u.zu(text.encode(JSON.stringify({ aud: new URL(endpunkt).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://lars97schroeder-art.github.io/Schrodamskis-movienight/' })));
  const k = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k, text.encode(kopf + '.' + inhalt));
  const oeffentlich = verbinde(new Uint8Array([4]), b64u.aus(jwk.x), b64u.aus(jwk.y));
  return `vapid t=${kopf}.${inhalt}.${b64u.zu(sig)}, k=${b64u.zu(oeffentlich)}`;
}
async function verschluesseln(abo, nachricht) {
  const uaOeff = b64u.aus(abo.keys.p256dh), auth = b64u.aus(abo.keys.auth);
  const eigen = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asOeff = new Uint8Array(await crypto.subtle.exportKey('raw', eigen.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaOeff, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const geteilt = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eigen.privateKey, 256));
  const ikm = await hmac(await hmac(auth, geteilt), verbinde(text.encode('WebPush: info\0'), uaOeff, asOeff, new Uint8Array([1])));
  const salz = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salz, ikm);
  const cek = (await hmac(prk, verbinde(text.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, verbinde(text.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const geheim = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, verbinde(text.encode(nachricht), new Uint8Array([2]))));
  return verbinde(salz, new Uint8Array([0, 0, 16, 0]), new Uint8Array([65]), asOeff, geheim);
}
// Nur echte Push-Dienste der Browser anschreiben, damit die Klingel kein offenes Weiterleitungs-Werkzeug ist
const PUSH_DIENST = /^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)\//;
async function pushen(req, env, cors) {
  if (!env.VAPID_JWK) return new Response('kein VAPID-Schlüssel', { status: 500, headers: cors });
  let d;
  try { d = await req.json(); } catch (e) { return new Response('kaputt', { status: 400, headers: cors }); }
  const abos = (Array.isArray(d.abos) ? d.abos : []).filter((a) => a && PUSH_DIENST.test(String(a.endpoint)) && a.keys?.p256dh && a.keys?.auth).slice(0, 12);
  const nachricht = JSON.stringify({ titel: String(d.titel || 'Movienight').slice(0, 80), text: String(d.text || '').slice(0, 200), tag: String(d.tag || 'movienight').slice(0, 40), url: String(d.url || './').slice(0, 80) });
  const jwk = JSON.parse(env.VAPID_JWK);
  const thema = String(d.tag || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'movienight';
  const weg = [];
  await Promise.all(abos.map(async (abo) => {
    try {
      const r = await fetch(abo.endpoint, {
        method: 'POST',
        headers: { Authorization: await vapidKopf(abo.endpoint, jwk), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '7200', Urgency: 'high', Topic: thema },
        body: await verschluesseln(abo, nachricht),
      });
      if (r.status === 404 || r.status === 410) weg.push(abo.endpoint); // Abo gibt es nicht mehr
    } catch (e) { /* ein Handy nicht erreichbar: die anderen trotzdem */ }
  }));
  return new Response(JSON.stringify({ gesendet: abos.length, weg }), { status: 200, headers: { ...cors, 'Content-Type': 'application/json' } });
}

export default {
  async fetch(req, env) {
    const herkunft = req.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': ERLAUBT.includes(herkunft) ? herkunft : ERLAUBT[0], 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return new Response('Movienight-Klingel', { headers: cors });
    if (herkunft && !ERLAUBT.includes(herkunft)) return new Response('nicht erlaubt', { status: 403, headers: cors });
    if (new URL(req.url).pathname === '/push') return pushen(req, env, cors);
    if (!env.GH_TOKEN) return new Response('kein Schlüssel', { status: 500, headers: cors });
    if (Date.now() - zuletzt < 60000) return new Response('schon geklingelt', { status: 202, headers: cors });
    zuletzt = Date.now();
    const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/briefkasten.yml/dispatches`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.GH_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'movienight-klingel', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: 'main' }),
    });
    return new Response(r.ok ? 'geklingelt' : 'GitHub: ' + r.status, { status: r.ok ? 202 : 502, headers: cors });
  },
};
