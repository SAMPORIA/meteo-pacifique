#!/usr/bin/env python3
"""ECMWF IFS 0,25° (données ouvertes, licence CC-BY-4.0) -> mêmes fichiers que gfs.py.

Source : https://data.ecmwf.int/forecasts/ (run 00 et 12 UTC, jusqu'à 240 h).
On lit l'index de chaque échéance et on ne télécharge que les messages utiles
(plages d'octets), puis on découpe sur le Pacifique Sud.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

import gfs

BASE = "https://data.ecmwf.int/forecasts"
KEYS = {
    "prmsl": ("msl", "meanSea", 0),
    "u10": ("10u", "heightAboveGround", 10),
    "v10": ("10v", "heightAboveGround", 10),
    "gust": ("10fg", "heightAboveGround", 10),
    "t2m": ("2t", "heightAboveGround", 2),
    "u850": ("u", "isobaricInhPa", 850),
    "v850": ("v", "isobaricInhPa", 850),
    "tcc": ("tcc", "entireAtmosphere", 0),
}
SFC = {"msl", "10u", "10v", "10fg", "tp", "2t", "tcc"}


def hours_list(max_hours: int) -> list[int]:
    h = list(range(0, min(144, max_hours) + 1, 3))
    return h + list(range(150, max_hours + 1, 6))


def url(run: datetime, hour: int) -> str:
    return f"{BASE}/{run:%Y%m%d}/{run:%H}z/ifs/0p25/oper/{run:%Y%m%d%H}0000-{hour}h-oper-fc"


def latest_complete_run(last_hour: int, session: requests.Session) -> datetime:
    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    run = now.replace(hour=(now.hour // 12) * 12)
    for k in range(6):
        cand = run - timedelta(hours=12 * k)
        try:
            if session.head(url(cand, last_hour) + ".index", timeout=30).status_code == 200:
                return cand
        except requests.RequestException:
            pass
    raise RuntimeError("Aucun run ECMWF complet trouvé")


def fetch_step(run: datetime, hour: int) -> bytes:
    s = requests.Session()
    s.headers["User-Agent"] = "meteo-perso/0.1"
    last: Exception | None = None
    for attempt in range(4):
        try:
            u = url(run, hour)
            r = s.get(u + ".index", timeout=60)
            r.raise_for_status()
            rows = [json.loads(l) for l in r.text.splitlines() if l.strip()]
            out = b""
            for row in rows:
                ok = (row["levtype"] == "sfc" and row["param"] in SFC) or (
                    row["levtype"] == "pl" and row["param"] in ("u", "v") and row.get("levelist") == "850")
                if not ok:
                    continue
                a, n = row["_offset"], row["_length"]
                g = s.get(u + ".grib2", headers={"Range": f"bytes={a}-{a + n - 1}"}, timeout=120)
                g.raise_for_status()
                out += g.content
            if not out:
                raise RuntimeError("aucun message utile")
            return out
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(2 + 3 * attempt)
    raise RuntimeError(f"f{hour:03d} : échec ({last})")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", default="public/data")
    ap.add_argument("--run", help="run forcé, ex. 2027010100")
    ap.add_argument("--max-hours", type=int, default=240)
    ap.add_argument("--workers", type=int, default=4)
    args = ap.parse_args()

    hours = hours_list(args.max_hours)
    session = requests.Session()
    run = (datetime.strptime(args.run, "%Y%m%d%H").replace(tzinfo=timezone.utc)
           if args.run else latest_complete_run(hours[-1], session))
    run_id = f"{run:%Y%m%d%H}"
    root = Path(args.out) / "ecmwf"
    mf = root / "manifest.json"
    if mf.exists() and not args.run:
        try:
            if json.loads(mf.read_text("utf-8")).get("run_id") == run_id:
                print(f"Run {run_id} déjà publié.")
                return 0
        except json.JSONDecodeError:
            pass
    print(f"Run ECMWF {run:%Y-%m-%d %H}z — {len(hours)} échéances")
    t0 = time.time()
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        raw = list(pool.map(lambda h: fetch_step(run, h), hours))
    print(f"Téléchargé {sum(len(b) for b in raw) / 1e6:.0f} Mo en {time.time() - t0:.0f} s")
    decoded = [gfs.decode(b) for b in raw]
    for d, _ in decoded:                       # nébulosité : fraction 0-1 chez ECMWF -> %
        if KEYS["tcc"] in d["fields"]:
            d["fields"][KEYS["tcc"]] = d["fields"][KEYS["tcc"]] * 100.0
    # les rafales n'existent pas à l'échéance 0 : on reprend celles de +3 h
    g = KEYS["gust"]
    if g in decoded[1][0]["fields"]:
        decoded[0][0]["fields"][g] = decoded[1][0]["fields"][g]
    gfs.publish(decoded, hours, run, root, model="ecmwf", label="ECMWF IFS 0,25°",
                attribution="ECMWF open data (CC-BY-4.0)", keys=KEYS, precip_scale=1000.0)  # tp en mètres
    return 0


if __name__ == "__main__":
    sys.exit(main())
