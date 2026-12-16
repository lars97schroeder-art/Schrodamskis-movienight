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
   - Permissions: **Contents: Read and write** (für „Gesehen“), **Actions: Read and write** (für „Filme jetzt holen“)
3. **Code bauen:** In der Browser-Konsole der App `codeAus('lars97schroeder-art/movienight-daten-<name>', '<token>')` ausführen. Das Ergebnis beginnt mit `MN1.`.
4. **In der App:** Einstellungen → Eure Gruppe → Code eingeben → Namen vergeben. Danach „Code teilen“ fürs zweite Handy.

Der Token wird nur auf dem Handy gespeichert, nie im Repo.

## Anpassen

Wann die Filme geholt werden: `cron` in `.github/workflows/update.yml`.


In `scripts/update.mjs`: Dienste (`DIENSTE`), Wingo-Sender (`WINGO_SENDER`), Replay-Tage (`REPLAY_TAGE`).

## Quellen

- Filme, Poster, Beschreibungen, Anbieter: JustWatch (inoffizielle Schnittstelle, kann sich ändern)
- Mediatheken SRF, Arte, 3sat: MediathekView
- Wingo-Replay: TV-Programm von Swisscom
- Sender-Logos: github.com/tv-logo/tv-logos, simple-icons, Wikimedia Commons
