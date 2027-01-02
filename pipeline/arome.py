#!/usr/bin/env python3
"""AROME Outre-mer Nouvelle-Calédonie 0,025° (Météo-France, licence ouverte v2) -> mêmes fichiers que gfs.py.

Source : https://meteofrance-pnt.s3.rbx.io.cloud.ovh.net/pnt/<run>/arome-om/NCALED/0025/SP1/
Paquet SP1 = vent 10 m, rafales, pression mer, T 2 m, pluie cumulée ; SP2 = nuages bas/moyens/hauts (-> nébulosité totale). Runs de 00/06/12/18 UTC
jusqu'à +48 h (les runs de 03/09/15/21 UTC sont courts : ignorés). Domaine 158,5-171,5°E / 13,75-26°S.
Pas de vent à 850 hPa ici : la couche « Vent 1500 m » est masquée quand AROME est choisi.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import requests

import gfs

BASE = "https://meteofrance-pnt.s3.rbx.io.cloud.ovh.net/pnt"
KEYS = {
    "prmsl": ("prmsl", "meanSea", 0),
    "u10": ("10u", "heightAboveGround", 10),
    "v10": ("10v", "heightAboveGround", 10),
    "gust": ("max_i10fg", "heightAboveGround", 10),
    "t2m": ("2t", "heightAboveGround", 2),
    "tcc": ("tcc", "atmosphere", 0),            # calculée à partir de SP2 (nuages bas, moyens, hauts)
}
CLOUD = [("lcc", "surface", 0), ("mcc", "surface", 0), ("hcc", "surface", 0)]


def hours_list(step: int, max_hours: int = 48) -> list[int]:
    """Horaire jusqu'à +24 h, puis toutes les 3 h (garde le run sous ~45 Mo)."""
    if step == 1:
        return list(range(0, min(24, max_hours) + 1)) + list(range(27, max_hours + 1, 3))
    return list(range(0, max_hours + 1, step))


def url(run: datetime, hour: int, pack: str = "SP1") -> str:
    r = f"{run:%Y-%m-%dT%H}:00:00Z"
    return f"{BASE}/{r}/arome-om/NCALED/0025/{pack}/arome-om-NCALED__0025__{pack}__{hour:03d}H__{r}.grib2"


def latest_complete_run(last_hour: int, session: requests.Session) -> datetime:
    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    run = now.replace(hour=(now.hour // 6) * 6)
    for k in range(8):
        cand = run - timedelta(hours=6 * k)
        try:
            if session.head(url(cand, last_hour), timeout=30).status_code == 200:
                return cand
        except requests.RequestException:
            pass
    raise RuntimeError("Aucun run AROME complet trouvé")


def fetch_step(run: datetime, hour: int) -> bytes:
    s = requests.Session()
    s.headers["User-Agent"] = "meteo-perso/0.1"
    last: Exception | None = None
    for attempt in range(4):
        try:
            r = s.get(url(run, hour), timeout=180)
            r.raise_for_status()
            if not r.content.startswith(b"GRIB"):
                raise RuntimeError("réponse non GRIB")
            out = r.content
            try:                                   # SP2 (nuages) : facultatif, sans lui le reste est publié
                c = s.get(url(run, hour, "SP2"), timeout=120)
                if c.ok and c.content.startswith(b"GRIB"):
                    out += c.content
            except requests.RequestException:
                pass
            return out
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(3 + 4 * attempt)
    raise RuntimeError(f"f{hour:03d} : échec ({last})")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", default="public/data")
    ap.add_argument("--run")
    ap.add_argument("--step", type=int, default=1, help="1 = horaire puis 3 h après +24 h ; sinon pas fixe en heures")
    ap.add_argument("--max-hours", type=int, default=48)
    ap.add_argument("--workers", type=int, default=4)
    args = ap.parse_args()

    hours = hours_list(args.step, args.max_hours)
    session = requests.Session()
    session.headers["User-Agent"] = "meteo-perso/0.1"
    run = (datetime.strptime(args.run, "%Y%m%d%H").replace(tzinfo=timezone.utc)
           if args.run else latest_complete_run(hours[-1], session))
    run_id = f"{run:%Y%m%d%H}"
    root = Path(args.out) / "arome"
    mf = root / "manifest.json"
    if mf.exists() and not args.run:
        try:
            if json.loads(mf.read_text("utf-8")).get("run_id") == run_id:
                print(f"Run {run_id} déjà publié.")
                return 0
        except json.JSONDecodeError:
            pass
    print(f"Run AROME NC {run:%Y-%m-%d %H}z — {len(hours)} échéances")

    t0 = time.time()
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        raw = list(pool.map(lambda h: fetch_step(run, h), hours))
    print(f"Téléchargé en {time.time() - t0:.0f} s")
    decoded = [gfs.decode(b) for b in raw]
    for d, _ in decoded:                           # nébulosité totale = recouvrement aléatoire des 3 étages (0-100 %)
        f = d["fields"]
        if all(k in f for k in CLOUD):
            clear = np.ones_like(f[CLOUD[0]])
            for k in CLOUD:
                clear = clear * (1.0 - np.clip(f[k], 0, 100) / 100.0)
            f[KEYS["tcc"]] = (1.0 - clear) * 100.0
    if KEYS["tcc"] not in decoded[0][0]["fields"] and KEYS["tcc"] in decoded[1][0]["fields"]:
        decoded[0][0]["fields"][KEYS["tcc"]] = decoded[1][0]["fields"][KEYS["tcc"]]   # pas de nuages à +0 h : on reprend +1 h
    # rafales absentes à l'échéance 0 : on reprend celles de +1 échéance
    g0, g1 = decoded[0][0]["fields"], decoded[1][0]["fields"]
    if KEYS["gust"] not in g0 and KEYS["gust"] in g1:
        g0[KEYS["gust"]] = g1[KEYS["gust"]]
    gfs.publish(decoded, hours, run, root, model="arome", label="AROME NC 2,5 km (Météo-France)",
                attribution="Météo-France, modèle AROME Outre-mer — licence ouverte v2.0 (Etalab)",
                keys=KEYS, unavailable=("u850", "v850"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
