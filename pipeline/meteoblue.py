#!/usr/bin/env python3
"""meteoblue (Learning MultiModel, « IA ») : prévisions par point pour quelques lieux de Nouvelle-Calédonie.

API meteoblue (clé gratuite non commerciale, https://www.meteoblue.com/fr/api) :
  https://my.meteoblue.com/packages/basic-1h_wind-1h?lat=..&lon=..&tz=Pacific/Noumea&apikey=<clé>
La clé est lue dans la variable d'environnement METEOBLUE_KEY (secret GitHub), jamais écrite dans le site.

Sortie : <out>/meteoblue/places.json
  { generated, source, attribution, places: [ {name, lat, lon, t0 (ms UTC), temp[°C], wind[nd], gust[nd],
    dir[°], rain[mm/h], pres[hPa]} ] }  — une valeur par heure à partir de t0.

Économie de crédits : on relit d'abord le fichier déjà publié ; s'il a moins de --min-age heures, on le garde.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

API = "https://my.meteoblue.com/packages/basic-1h_wind-1h"
PUBLISHED = "https://samporia.github.io/meteo-pacifique/data/meteoblue/places.json"
MS_TO_KT = 1.0 / 0.514444
NOUMEA = timezone(timedelta(hours=11))

# nom, lat, lon (mêmes lieux que dans l'appli)
PLACES = [
    ("Dumbéa", -22.1677, 166.458),
    ("Nouméa", -22.2745, 166.4424),
    ("La Haute Couvelée", -22.1233, 166.4659),
    ("Païta", -22.1311, 166.3679),
    ("Mont-Dore", -22.2265, 166.5255),
    ("Bourail", -21.5677, 165.4971),
    ("Koné", -21.0608, 164.8619),
    ("Poindimié", -20.9369, 165.3343),
    ("Wé (Lifou)", -20.9100, 167.2600),
    ("Vao (Île des Pins)", -22.6652, 167.4958),
    ("Tadine (Maré)", -21.5483, 167.8823),
]


def parse_time(v) -> float:
    """Heure locale 'AAAA-MM-JJ HH:MM' (fuseau demandé = Nouméa) ou 'AAAA-MM-JJTHH:MM…' avec décalage, ou timestamp."""
    if isinstance(v, (int, float)):
        return float(v) * 1000.0
    s = str(v).strip().replace("T", " ")
    dt = None
    for fmt in ("%Y-%m-%d %H:%M:%S%z", "%Y-%m-%d %H:%M%z", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            dt = datetime.strptime(s, fmt)
            break
        except ValueError:
            continue
    if dt is None:
        raise ValueError(f"heure illisible : {v!r}")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=NOUMEA)
    return dt.timestamp() * 1000.0


def clean(a, nd: int = 1):
    return [None if x is None else round(float(x), nd) for x in a]


def parse(resp: dict) -> dict:
    d = resp.get("data_1h") or {}
    if not d.get("time"):
        raise ValueError("réponse sans data_1h.time")
    times = [parse_time(t) for t in d["time"]]
    n = len(times)

    def col(key):
        a = d.get(key)
        return list(a) if a is not None and len(a) == n else [None] * n

    wind = col("windspeed")
    gust = col("gust")
    kt = lambda a: [None if x is None else x * MS_TO_KT for x in a]  # noqa: E731
    pres = col("sealevelpressure")
    out = {
        "t0": int(times[0]),
        "temp": clean(col("temperature")),
        "wind": clean(kt(wind)),
        "gust": clean(kt(gust)),
        "dir": clean(col("winddirection"), 0),
        "rain": clean(col("precipitation")),
        "pres": clean(pres, 0),
    }
    # l'heure doit être régulière (1 h) : sinon on refuse plutôt que de décaler les colonnes
    steps = {round((b - a) / 3.6e6, 3) for a, b in zip(times, times[1:])}
    if steps and steps != {1.0}:
        raise ValueError(f"pas de temps inattendu : {sorted(steps)}")
    return out


def fetch_place(key: str, name: str, lat: float, lon: float) -> dict:
    params = {"apikey": key, "lat": lat, "lon": lon, "tz": "Pacific/Noumea", "format": "json"}
    last: Exception | None = None
    for attempt in range(3):
        try:
            r = requests.get(API, params=params, timeout=60, headers={"User-Agent": "meteo-perso/0.1"})
            if r.status_code in (401, 403):
                raise SystemExit(f"meteoblue refuse la clé (HTTP {r.status_code}) : {r.text[:200]}")
            r.raise_for_status()
            return {"name": name, "lat": lat, "lon": lon, **parse(r.json())}
        except SystemExit:
            raise
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(3 + 5 * attempt)
    raise RuntimeError(f"{name} : échec ({last})")


def previous() -> dict | None:
    try:
        r = requests.get(PUBLISHED, timeout=30)
        return r.json() if r.ok else None
    except Exception:  # noqa: BLE001
        return None


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", default="public/data")
    ap.add_argument("--min-age", type=float, default=11.0, help="heures avant de redemander l'API")
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args()

    out = Path(a.out) / "meteoblue"
    out.mkdir(parents=True, exist_ok=True)
    prev = previous()
    age = None
    if prev and prev.get("generated"):
        age = (datetime.now(timezone.utc) - datetime.strptime(prev["generated"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)).total_seconds() / 3600
    same = prev and {p["name"] for p in prev.get("places", [])} == {p[0] for p in PLACES}
    if prev and same and age is not None and age < a.min_age and not a.force:
        (out / "places.json").write_text(json.dumps(prev, separators=(",", ":"), ensure_ascii=False), "utf-8")
        print(f"Données meteoblue récentes ({age:.1f} h) : conservées, aucun appel API.")
        return 0

    key = os.environ.get("METEOBLUE_KEY", "").strip()
    if not key:
        if prev:
            (out / "places.json").write_text(json.dumps(prev, separators=(",", ":"), ensure_ascii=False), "utf-8")
        print("METEOBLUE_KEY absente : pas d'appel (anciennes données conservées s'il y en avait).")
        return 0

    places = [fetch_place(key, *p) for p in PLACES]
    doc = {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "meteoblue",
        "attribution": "meteoblue AG — prévisions Learning MultiModel (usage non commercial)",
        "places": places,
    }
    (out / "places.json").write_text(json.dumps(doc, separators=(",", ":"), ensure_ascii=False), "utf-8")
    print(f"{len(places)} lieux, {(out / 'places.json').stat().st_size // 1024} Ko")
    return 0


if __name__ == "__main__":
    sys.exit(main())
