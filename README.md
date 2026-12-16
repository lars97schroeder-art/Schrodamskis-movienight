# Schrödamskis Movienight 🍿

Zeigt Filme, die in der Schweiz gerade ohne Zusatzkosten laufen: Prime Video, Wingo TV (Replay der letzten 7 Tage) und alles Kostenlose (Play Suisse, SRF, ZDF, Arte, 3sat, Pluto TV, Plex, Netzkino …).

**App:** https://lars97schroeder-art.github.io/Schrodamskis-movienight/

## Einrichten (einmalig)

1. **Seite einschalten:** Im Repo unter *Settings → Pages → Branch `main`, Ordner `/ (root)`*.
2. **Erste Liste holen:** *Actions → Filme aktualisieren → Run workflow*. Danach läuft es jeden Morgen automatisch.
3. **Aufs Handy:** Seite in Safari öffnen → Teilen → „Zum Home-Bildschirm“.

Ein Schlüssel ist nicht nötig.

## Anpassen

In `scripts/update.mjs`: Dienste (`DIENSTE`), Wingo-Sender (`WINGO_SENDER`), Replay-Tage (`REPLAY_TAGE`).

## Quellen

- Filme, Poster, Beschreibungen, Anbieter: JustWatch (inoffizielle Schnittstelle, kann sich ändern)
- Mediatheken SRF, Arte, 3sat: MediathekView
- Wingo-Replay: TV-Programm von Swisscom
- Sender-Logos: github.com/tv-logo/tv-logos, simple-icons, Wikimedia Commons
