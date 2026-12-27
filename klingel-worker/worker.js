// Klingel für den Briefkasten: Die App einer Gruppe ruft das hier auf, nachdem sie eine Anfrage
// (Filmwunsch, "Filme holen", Bestenliste, Dienst) in ihren eigenen Speicher geschrieben hat.
// Der Dienst startet dann den Briefkasten-Lauf im App-Repo. Der Lauf wartet selbst 2 Minuten,
// damit mehrere Anfragen in einem Lauf landen; GitHub hält ohnehin nur einen wartenden Lauf.
// Der GitHub-Schlüssel liegt als Secret GH_TOKEN (nur "Actions: Read and write" fürs App-Repo).
const REPO = 'lars97schroeder-art/Schrodamskis-movienight';
const ERLAUBT = ['https://lars97schroeder-art.github.io', 'http://localhost:8765'];
let zuletzt = 0; // pro Instanz: höchstens einmal pro Minute klingeln

export default {
  async fetch(req, env) {
    const herkunft = req.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': ERLAUBT.includes(herkunft) ? herkunft : ERLAUBT[0], 'Access-Control-Allow-Methods': 'POST, OPTIONS', Vary: 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return new Response('Movienight-Klingel', { headers: cors });
    if (herkunft && !ERLAUBT.includes(herkunft)) return new Response('nicht erlaubt', { status: 403, headers: cors });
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
