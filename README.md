# Schrödamskis Movienight 🍿

Zeigt Filme, die in der Schweiz gerade ohne Zusatzkosten laufen: Prime Video, Wingo TV (Replay der letzten 7 Tage) und alles Kostenlose (Play Suisse, SRF, ZDF, Arte, 3sat, Pluto TV, Plex, Netzkino …).

**App:** https://lars97schroeder-art.github.io/Schrodamskis-movienight/

## Einrichten (einmalig)

1. **Seite einschalten:** Im Repo unter *Settings → Pages → Branch `main`, Ordner `/ (root)`*.
2. **Erste Liste holen:** *Actions → Filme aktualisieren → Run workflow*. Danach läuft es jeden Morgen automatisch.
3. **Aufs Handy:** Seite in Safari öffnen → Teilen → „Zum Home-Bildschirm“.

Ein Schlüssel ist nicht nötig. Die Filme werden zweimal am Tag automatisch geholt.

## Gruppe einrichten (geteiltes „Gesehen“)

Wie bei der Schlemmerliste: Jede Gruppe hat einen eigenen Speicher und einen Code.

1. **Speicher anlegen:** neues **privates** Repo `movienight-daten-<name>` (z. B. `movienight-daten-lars-lea`), mit README.
2. **Token anlegen:** GitHub → Settings → Developer settings → *Fine-grained tokens* → Generate.
   - Repository access: *Only select repositories* → den neuen Speicher **und** `Schrodamskis-movienight`
   - Permissions: **Contents: Read and write** (für „Gesehen“ und Watchlist), **Actions: Read and write** (für „Filme jetzt holen“)
3. **In der App:** Einstellungen → Eure Gruppe → Code eingeben → den Key einfügen → Speicher-Name eingeben → Gruppe benennen.
4. **Zweites Handy:** „Einladen“ tippen und den Link schicken. Wer ihn öffnet, ist direkt in der Gruppe (und darf mitmarkieren), also nur an Leute schicken, die das sollen. Zum blossen Anschauen gibt es „Link teilen“ ohne Schreibrechte.

Der Token wird nur auf dem Handy gespeichert, nie im Repo.

## Anpassen

Wann die Filme geholt werden: `cron` in `.github/workflows/update.yml`.


In `scripts/update.mjs`: Dienste (`DIENSTE`), Wingo-Sender (`WINGO_SENDER`), Replay-Tage (`REPLAY_TAGE`).

## Quellen

- Filme, Poster, Beschreibungen, Trailer, Filmreihen, Anbieter: TMDB (offizielle Schnittstelle).
  Braucht den Schlüssel als GitHub-Secret `TMDB_TOKEN` (Settings → Secrets and variables → Actions).
  Ohne Schlüssel läuft das Ersatz-Update `scripts/update-justwatch.mjs`.
  Diese App nutzt die TMDB-API, ist aber weder von TMDB unterstützt noch zertifiziert.
- IMDb-Bewertungen: täglicher IMDb-Datensatz (datasets.imdbws.com)
- Direktlinks zum Film und „verfügbar bis“: JustWatch (inoffiziell, nur Zusatz)
- Mediatheken SRF, ARD, Arte, 3sat: MediathekView
- Wingo-Replay: TV-Programm von Swisscom
- Sender-Logos: github.com/tv-logo/tv-logos, simple-icons, Wikimedia Commons
