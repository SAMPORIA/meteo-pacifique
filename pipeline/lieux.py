#!/usr/bin/env python3
"""Récupère les localités de Nouvelle-Calédonie (OpenStreetMap, via Overpass) et écrit public/geo/lieux.json.
Format : [[nom, lon, lat, rang], ...] ; rang 1 = ville, 2 = village, 3 = hameau/quartier, 4 = lieu-dit.
Données © contributeurs OpenStreetMap (ODbL)."""
import json, sys, time
import requests

BBOX = "-23.2,163.4,-19.3,168.3"   # sud, ouest, nord, est : Grande Terre, Belep, Loyauté, Pins
QUERY = f"""[out:json][timeout:120];
(
  node["place"~"^(city|town|village|hamlet|suburb|neighbourhood|locality|isolated_dwelling|quarter)$"]["name"]({BBOX});
);
out body;"""
RANG = {"city": 1, "town": 1, "village": 2, "suburb": 3, "quarter": 3, "hamlet": 3,
        "neighbourhood": 4, "locality": 4, "isolated_dwelling": 4}
out = sys.argv[1] if len(sys.argv) > 1 else "public/geo/lieux.json"
last = None
for url in ("https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"):
    try:
        r = requests.post(url, data={"data": QUERY}, timeout=180, headers={"User-Agent": "meteo-perso/0.1"})
        r.raise_for_status(); data = r.json(); break
    except Exception as e:  # noqa: BLE001
        last = e; time.sleep(3)
else:
    raise SystemExit(f"Overpass indisponible : {last}")
seen, rows = set(), []
for el in data["elements"]:
    t = el["tags"]; name = t["name"].strip()
    key = (name.lower(), round(el["lon"], 3), round(el["lat"], 3))
    if key in seen: continue
    seen.add(key)
    rows.append([name, round(el["lon"], 4), round(el["lat"], 4), RANG[t["place"]]])
rows.sort(key=lambda r: (r[3], r[0]))
json.dump(rows, open(out, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
from collections import Counter
print(len(rows), "lieux", dict(Counter(r[3] for r in rows)))
print([r for r in rows if "Couvel" in r[0] or r[0] in ("Dumbéa", "Nouméa", "Koné", "Lifou")])
