# Météo Pacifique

Carte météo personnelle (vent, rafales, pluie, pression, température, vent 850 hPa) sur le Pacifique Sud,
à partir du modèle GFS (NOAA, domaine public). Site web + APK (Capacitor).

## Données
    python -m venv .venv && .venv\Scripts\pip install -r pipeline/requirements.txt
    .venv\Scripts\python pipeline\gfs.py --out public\data

Écrit `public/data/gfs/manifest.json` et une échéance par fichier (`.bin.gz`, grilles int16).
Zone : 5°N–50°S, 130°E–150°O (longitudes 0–360). Échéances : 3 h jusqu'à 120 h, puis 6 h jusqu'à 240 h.

## Application
    npm install
    npm run dev        # http://127.0.0.1:5174
    npm run build      # dist/ (site statique, même build que l'APK)

## Mise à jour automatique
`.github/workflows/update.yml` : toutes les 6 h, télécharge le dernier run, construit le site et le publie sur GitHub Pages.
(Le dépôt doit être public pour Pages gratuit.)

## Sources et licences
GFS : NOAA/NCEP, domaine public. Fonds de carte : Natural Earth, domaine public.
