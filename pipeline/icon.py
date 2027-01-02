#!/usr/bin/env python3
"""DWD ICON global (13 km, grille icosaédrique) -> mêmes fichiers que gfs.py.

Les données ouvertes de l'ICON global sont sur une grille triangulaire : on lit les
coordonnées des cellules (CLAT/CLON), puis on rééchantillonne chaque champ sur la
grille régulière 0,25° de l'application (moyenne pondérée des 4 cellules voisines).
Le vent à 850 hPa n'est pas publié dans ce format : il reste vide pour ICON.
Source : https://opendata.dwd.de/weather/nwp/v1/m/icon/p/  (licence DWD, attribution requise)
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import eccodes
import numpy as np
import requests
from scipy.spatial import cKDTree

import gfs

BASE = "https://opendata.dwd.de/weather/nwp/v1/m/icon/p"
VAR_DIRS = {"prmsl": "PMSL", "u10": "U_10M", "v10": "V_10M", "gust": "VMAX_10M", "t2m": "T_2M", "precip": "TOT_PREC",
            "tcc": "CLCT"}                                   # nébulosité totale (%), pour les pictogrammes
KEYS = {k: (k,) for k in VAR_DIRS if k != "precip"}      # clés internes des champs


def hours_list(max_hours: int) -> list[int]:
    return list(range(0, min(180, max_hours) + 1, 3))


def url(var_dir: str, run: datetime, hour: int) -> str:
    return f"{BASE}/{var_dir}/r/{run:%Y-%m-%dT%H}%3A00/s/PT{hour:03d}H00M.grib2"


def get(session: requests.Session, u: str, tries: int = 4, timeout: int = 180) -> bytes:
    last: Exception | None = None
    for attempt in range(tries):
        try:
            r = session.get(u, timeout=timeout)
            r.raise_for_status()
            return r.content
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(2 + 3 * attempt)
    raise RuntimeError(f"{u} : {last}")


def values_of(grib: bytes) -> np.ndarray:
    gid = eccodes.codes_new_from_message(grib)
    try:
        return eccodes.codes_get_values(gid).astype(np.float32)
    finally:
        eccodes.codes_release(gid)


def latest_complete_run(last_hour: int, session: requests.Session) -> datetime:
    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    run = now.replace(hour=(now.hour // 12) * 12)
    for k in range(6):
        cand = run - timedelta(hours=12 * k)
        try:
            if session.head(url("TOT_PREC", cand, last_hour), timeout=30).status_code == 200:
                return cand
        except requests.RequestException:
            pass
    raise RuntimeError("Aucun run ICON complet trouvé")


def build_grid(session: requests.Session, run: datetime):
    """Indices et poids pour passer de la grille ICON à la grille 0,25° régulière."""
    lat = np.degrees(values_of(get(session, url("CLAT", run, 0))).astype(np.float64))
    lon = np.degrees(values_of(get(session, url("CLON", run, 0))).astype(np.float64)) % 360.0
    box = (lat > gfs.BOTTOM - 3) & (lat < gfs.TOP + 3) & (lon > gfs.LEFT - 3) & (lon < gfs.RIGHT + 3)
    sel = np.where(box)[0]
    la, lo = np.radians(lat[sel]), np.radians(lon[sel])
    xyz = np.c_[np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)]
    ni, nj = 321, 221
    tlon = gfs.LEFT + 0.25 * np.arange(ni)
    tlat = gfs.TOP - 0.25 * np.arange(nj)
    LON, LAT = np.meshgrid(np.radians(tlon), np.radians(tlat))
    q = np.c_[(np.cos(LAT) * np.cos(LON)).ravel(), (np.cos(LAT) * np.sin(LON)).ravel(), np.sin(LAT).ravel()]
    d, idx = cKDTree(xyz).query(q, k=4)
    w = 1.0 / np.maximum(d, 1e-9)
    w /= w.sum(axis=1, keepdims=True)
    grid = {"lon0": float(gfs.LEFT), "lat0": float(gfs.TOP), "dlon": 0.25, "dlat": 0.25, "ni": ni, "nj": nj}
    return grid, sel, idx, w


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", default="public/data")
    ap.add_argument("--run")
    ap.add_argument("--max-hours", type=int, default=180)
    ap.add_argument("--workers", type=int, default=6)
    args = ap.parse_args()

    hours = hours_list(args.max_hours)
    session = requests.Session()
    session.headers["User-Agent"] = "meteo-perso/0.1"
    run = (datetime.strptime(args.run, "%Y%m%d%H").replace(tzinfo=timezone.utc)
           if args.run else latest_complete_run(hours[-1], session))
    run_id = f"{run:%Y%m%d%H}"
    root = Path(args.out) / "icon"
    mf = root / "manifest.json"
    if mf.exists() and not args.run:
        try:
            if json.loads(mf.read_text("utf-8")).get("run_id") == run_id:
                print(f"Run {run_id} déjà publié.")
                return 0
        except json.JSONDecodeError:
            pass
    print(f"Run ICON {run:%Y-%m-%d %H}z — {len(hours)} échéances")
    grid, sel, idx, w = build_grid(session, run)
    shape = (grid["nj"], grid["ni"])

    def regrid(vals: np.ndarray) -> np.ndarray:
        v = vals[sel][idx]
        return (v * w).sum(axis=1).reshape(shape).astype(np.float32)

    def one(h: int):
        s = requests.Session()
        s.headers["User-Agent"] = "meteo-perso/0.1"
        fields = {}
        for vid, vdir in VAR_DIRS.items():
            if vid == "precip" or (vid == "gust" and h == 0):   # pas de rafales à l'échéance 0
                continue
            if vid == "tcc":                                    # facultatif : sans nébulosité, le reste reste publié
                try:
                    fields[KEYS[vid]] = regrid(values_of(get(s, url(vdir, run, h), tries=2, timeout=90)))
                except Exception:  # noqa: BLE001
                    pass
                continue
            fields[KEYS[vid]] = regrid(values_of(get(s, url(vdir, run, h))))
        precip = {(0, h): regrid(values_of(get(s, url("TOT_PREC", run, h))))} if h > 0 else {}
        return {"fields": fields, "precip": precip}, grid

    t0 = time.time()
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        decoded = list(pool.map(one, hours))
    decoded[0][0]["fields"][KEYS["gust"]] = decoded[1][0]["fields"][KEYS["gust"]]
    print(f"Téléchargé et rééchantillonné en {time.time() - t0:.0f} s")
    gfs.publish(decoded, hours, run, root, model="icon", label="ICON 13 km (DWD)",
                attribution="Deutscher Wetterdienst (DWD), ICON — données ouvertes", keys=KEYS,
                unavailable=("u850", "v850"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
