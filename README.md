# Schrödamskis Movienight 🍿

Zeigt Filme, die in der Schweiz gerade ohne Zusatzkosten verfügbar sind: Prime Video, Gratis-Dienste (Pluto TV, Plex …) und Mediatheken (Play Suisse, SRF, Arte, 3sat).

## Einrichten (einmalig)

1. **TMDB-Schlüssel:** Auf themoviedb.org ein Konto anlegen → Einstellungen → API → Schlüssel beantragen (privat/nicht kommerziell).
2. **Schlüssel hinterlegen:** Im Repo unter *Settings → Secrets and variables → Actions → New repository secret*, Name `TMDB_KEY`, Wert = API-Schlüssel.
3. **Seite einschalten:** *Settings → Pages → Branch `main`, Ordner `/ (root)`*.
4. **Erste Liste holen:** *Actions → Filme aktualisieren → Run workflow*. Danach läuft es jeden Morgen automatisch.

Dienste anpassen: Liste `DIENSTE` in `scripts/update.mjs`.
