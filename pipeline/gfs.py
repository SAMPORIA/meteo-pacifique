#!/usr/bin/env python3
"""Télécharge le dernier run GFS complet, le découpe sur le Pacifique Sud
et l'écrit sous forme de fichiers statiques compacts pour l'application.

Sorties (dans --out) :
  gfs/manifest.json                 description du run (à lire en premier)
  gfs/<AAAAMMJJHH>/fNNN.bin.gz      une échéance = plusieurs grilles int16 (gzip)

Source principale : NOMADS (filtre serveur, ne renvoie que la zone et les
variables voulues). Repli : bucket AWS noaa-gfs-bdp-pds (messages complets,
récupérés par plages d'octets puis découpés ici).
"""
from __future__ import annotations

import argparse
import gzip
import json
import re
import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import eccodes
import numpy as np
import requests

# --- Zone : Pacifique Sud, longitudes en 0-360 (pas de saut à la ligne de date)
TOP, BOTTOM, LEFT, RIGHT = 5.0, -50.0, 130.0, 210.0

AWS = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"
NOMADS = "https://nomads.ncep.noaa.gov/cgi-bin/filter_gfs_0p25.pl"

# Échéances : toutes les 3 h jusqu'à 120 h, puis toutes les 6 h jusqu'à 240 h.
def default_hours(max_hours: int) -> list[int]:
    hours = list(range(0, min(120, max_hours) + 1, 3))
    hours += list(range(126, max_hours + 1, 6))
    return hours

# id, (shortName, typeOfLevel, level), échelle, décalage, unité
# valeur stockée = round((valeur_physique + offset) * scale)
# Échelle 10 (0,1 unité) : assez fin pour le vent, la pression et la température, et ~38 % plus léger après gzip
# qu'à l'échelle 100. Le front lit l'échelle dans le manifeste : l'ordre et l'échelle peuvent changer sans casser l'appli.
VARS = [
    ("prmsl", ("prmsl", "meanSea", 0), 10, -900.0, "hPa"),        # stocké (hPa - 900) x 10 : 0,1 hPa de précision
    ("u10", ("10u", "heightAboveGround", 10), 10, 0.0, "m/s"),
    ("v10", ("10v", "heightAboveGround", 10), 10, 0.0, "m/s"),
    ("gust", ("gust", "surface", 0), 10, 0.0, "m/s"),
    ("precip", ("tp", "surface", 0), 100, 0.0, "mm"),            # mm sur l'intervalle (0,01 mm : la pluie faible compte)
    ("t2m", ("2t", "heightAboveGround", 2), 10, 0.0, "°C"),
    ("u850", ("u", "isobaricInhPa", 850), 10, 0.0, "m/s"),
    ("v850", ("v", "isobaricInhPa", 850), 10, 0.0, "m/s"),
    ("tcc", ("tcc", "atmosphere", 0), 1, 0.0, "%"),               # nébulosité totale 0-100 % (pictogrammes du tableau)
]
MISSING = -32768


# ------------------------------------------------------------------ run ----
def latest_complete_run(last_hour: int, session: requests.Session) -> datetime:
    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    run = now.replace(hour=(now.hour // 6) * 6)
    for k in range(8):
        cand = run - timedelta(hours=6 * k)
        url = f"{AWS}/gfs.{cand:%Y%m%d}/{cand:%H}/atmos/gfs.t{cand:%H}z.pgrb2.0p25.f{last_hour:03d}.idx"
        try:
            if session.head(url, timeout=30).status_code == 200:
                return cand
        except requests.RequestException:
            pass
    raise RuntimeError("Aucun run GFS complet trouvé dans les dernières 48 h")


# ------------------------------------------------------------ téléchargement ----
def fetch_nomads(run: datetime, hour: int, session: requests.Session) -> bytes:
    params = {
        "dir": f"/gfs.{run:%Y%m%d}/{run:%H}/atmos",
        "file": f"gfs.t{run:%H}z.pgrb2.0p25.f{hour:03d}",
        "var_PRMSL": "on", "var_UGRD": "on", "var_VGRD": "on", "var_GUST": "on",
        "var_APCP": "on", "var_TMP": "on", "var_TCDC": "on",
        "lev_mean_sea_level": "on", "lev_10_m_above_ground": "on",
        "lev_2_m_above_ground": "on", "lev_surface": "on", "lev_850_mb": "on", "lev_entire_atmosphere": "on",
        "subregion": "", "toplat": TOP, "bottomlat": BOTTOM, "leftlon": LEFT, "rightlon": RIGHT,
    }
    r = session.get(NOMADS, params=params, timeout=120)
    r.raise_for_status()
    if not r.content.startswith(b"GRIB"):
        raise RuntimeError(f"NOMADS n'a pas renvoyé de GRIB pour f{hour:03d}")
    return r.content


WANTED_IDX = re.compile(
    r":(PRMSL:mean sea level|UGRD:10 m above ground|VGRD:10 m above ground|GUST:surface"
    r"|APCP:surface|TMP:2 m above ground|UGRD:850 mb|VGRD:850 mb"
    r"|TCDC:entire atmosphere:(?:anl|\d+ hour fcst)):"       # nébulosité instantanée (pas la moyenne)
)


def fetch_aws(run: datetime, hour: int, session: requests.Session) -> bytes:
    base = f"{AWS}/gfs.{run:%Y%m%d}/{run:%H}/atmos/gfs.t{run:%H}z.pgrb2.0p25.f{hour:03d}"
    idx = session.get(base + ".idx", timeout=60)
    idx.raise_for_status()
    lines = [l for l in idx.text.splitlines() if l.strip()]
    offsets = [int(l.split(":")[1]) for l in lines]
    out = b""
    for i, line in enumerate(lines):
        if not WANTED_IDX.search(line):
            continue
        start = offsets[i]
        end = offsets[i + 1] - 1 if i + 1 < len(lines) else ""
        r = session.get(base, headers={"Range": f"bytes={start}-{end}"}, timeout=120)
        r.raise_for_status()
        out += r.content
    if not out:
        raise RuntimeError(f"Aucun message utile dans l'index de f{hour:03d}")
    return out


def fetch_step(run: datetime, hour: int, source: str) -> bytes:
    session = requests.Session()
    session.headers["User-Agent"] = "meteo-perso/0.1"
    last: Exception | None = None
    order = ["nomads", "aws"] if source == "auto" else [source]
    for src in order:
        for attempt in range(3):
            try:
                return (fetch_nomads if src == "nomads" else fetch_aws)(run, hour, session)
            except Exception as exc:  # noqa: BLE001 - on réessaie puis on bascule
                last = exc
                time.sleep(2 + 3 * attempt)
    raise RuntimeError(f"f{hour:03d} : échec ({last})")


# ------------------------------------------------------------------ décodage ----
def decode(grib: bytes) -> tuple[dict, dict]:
    """Retourne ({clé: grille N->S float32}, {'precip': [(début, fin, grille)]}, grille)."""
    fields: dict[tuple, np.ndarray] = {}
    precip: dict[tuple[int, int], np.ndarray] = {}
    grid: dict = {}
    pos = 0
    while pos < len(grib):
        if grib[pos:pos + 4] != b"GRIB":
            pos += 1
            continue
        length = int.from_bytes(grib[pos + 8:pos + 16], "big")   # longueur totale (GRIB2)
        gid = eccodes.codes_new_from_message(grib[pos:pos + length])
        pos += length
        try:
            get = lambda k: eccodes.codes_get(gid, k)  # noqa: E731
            ni, nj = get("Ni"), get("Nj")
            lat1 = get("latitudeOfFirstGridPointInDegrees")
            lat2 = get("latitudeOfLastGridPointInDegrees")
            lon1 = get("longitudeOfFirstGridPointInDegrees")
            dlon = get("iDirectionIncrementInDegrees")
            dlat = get("jDirectionIncrementInDegrees")
            values = eccodes.codes_get_values(gid).reshape(nj, ni).astype(np.float32)
            lats = np.linspace(lat1, lat2, nj)
            lons = (lon1 + dlon * np.arange(ni)) % 360.0
            if lats[0] < lats[-1]:            # sud -> nord : on remet nord -> sud
                values = values[::-1]
                lats = lats[::-1]
            # découpe (utile seulement en repli AWS : le filtre NOMADS l'a déjà faite)
            jm = (lats <= TOP + 1e-6) & (lats >= BOTTOM - 1e-6)
            im = (lons >= LEFT - 1e-6) & (lons <= RIGHT + 1e-6)
            order = np.argsort(lons[im])
            values = values[jm][:, im][:, order]
            lats, lons = lats[jm], lons[im][order]
            grid = {"lon0": float(lons[0]), "lat0": float(lats[0]),
                    "dlon": float(dlon), "dlat": float(dlat),
                    "ni": int(len(lons)), "nj": int(len(lats))}
            key = (get("shortName"), get("typeOfLevel"), int(get("level")))
            if key[0] == "tp":
                precip[(int(get("startStep")), int(get("endStep")))] = values
            elif key[0] == "tcc":
                fields.setdefault(key, values)      # NOMADS renvoie l'instantané puis la moyenne : on garde le premier
            else:
                fields[key] = values
        finally:
            eccodes.codes_release(gid)
    return {"fields": fields, "precip": precip}, grid


def quantize(arr: np.ndarray, scale: float) -> np.ndarray:
    q = np.rint(arr * scale)
    q = np.clip(q, -32767, 32767)
    q[~np.isfinite(arr)] = MISSING
    return q.astype("<i2")


GFS_KEYS = {v[0]: v[1] for v in VARS}


def publish(decoded, hours, run, root, *, model, label, attribution, keys, precip_scale=1.0, unavailable=()):
    """Quantifie et écrit un run décodé (même format pour tous les modèles)."""
    run_id = f"{run:%Y%m%d%H}"
    run_dir = root / run_id
    manifest_path = root / "manifest.json"
    run_dir.mkdir(parents=True, exist_ok=True)
    grid = next(g for _, g in decoded if g)

    # Pluie : cumul depuis le début du run, reconstitué puis différencié entre échéances.
    cumul: dict[int, np.ndarray] = {0: np.zeros((grid["nj"], grid["ni"]), np.float32)}
    for (d, _), h in zip(decoded, hours):
        if h == 0:
            continue
        windows = sorted(d["precip"].items(), key=lambda kv: kv[0][0])  # privilégie début=0
        for (start, end), arr in windows:
            if end == h and start in cumul:
                cumul[h] = cumul[start] + arr * precip_scale
                break
        else:
            cumul[h] = cumul[max(k for k in cumul if k < h)]  # pas de donnée : cumul inchangé
    precip_int: dict[int, np.ndarray] = {0: None}  # type: ignore[assignment]
    for prev, h in zip(hours, hours[1:]):
        precip_int[h] = np.maximum(cumul[h] - cumul[prev], 0)

    for (d, _), h in zip(decoded, hours):
        planes = []
        for vid, _key, scale, offset, _unit in VARS:
            if vid == "precip":
                arr = precip_int.get(h)
                arr = np.full((grid["nj"], grid["ni"]), np.nan, np.float32) if arr is None else arr
            else:
                arr = d["fields"].get(keys.get(vid))
                if arr is None:
                    arr = np.full((grid["nj"], grid["ni"]), np.nan, np.float32)
                elif vid == "prmsl":
                    arr = arr / 100.0           # Pa -> hPa
                elif vid == "t2m":
                    arr = arr - 273.15          # K -> °C
            planes.append(quantize(arr + offset, scale))
        blob = b"".join(p.tobytes() for p in planes)
        (run_dir / f"f{h:03d}.bin.gz").write_bytes(gzip.compress(blob, 9))

    manifest = {
        "model": model,
        "label": label,
        "run_id": run_id,
        "run": run.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "grid": grid,
        "hours": hours,
        "vars": [{"id": v[0], "scale": v[2], "offset": v[3], "unit": v[4]} for v in VARS],
        "missing": MISSING,
        "path": f"{run_id}/f{{hhh}}.bin.gz",
        "attribution": attribution,
        "unavailable": list(unavailable),
    }
    manifest_path.write_text(json.dumps(manifest, indent=1), "utf-8")

    # Ménage : on garde le run courant et le précédent.
    old = sorted(p for p in root.iterdir() if p.is_dir() and p.name != run_id)
    for p in old[:-1]:
        shutil.rmtree(p, ignore_errors=True)


    total = sum(f.stat().st_size for f in run_dir.iterdir())
    print(f"OK : {len(hours)} fichiers, {total / 1e6:.1f} Mo -> {run_dir}")


# ------------------------------------------------------------------- main ----
def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", default="public/data", help="dossier de sortie")
    ap.add_argument("--run", help="run forcé, ex. 2027010100 (sinon le dernier complet)")
    ap.add_argument("--max-hours", type=int, default=240)
    ap.add_argument("--source", choices=["auto", "nomads", "aws"], default="auto")
    ap.add_argument("--workers", type=int, default=3)
    args = ap.parse_args()

    hours = default_hours(args.max_hours)
    session = requests.Session()
    if args.run:
        run = datetime.strptime(args.run, "%Y%m%d%H").replace(tzinfo=timezone.utc)
    else:
        run = latest_complete_run(hours[-1], session)
    run_id = f"{run:%Y%m%d%H}"
    root = Path(args.out) / "gfs"
    run_dir = root / run_id
    manifest_path = root / "manifest.json"

    if manifest_path.exists():
        try:
            if json.loads(manifest_path.read_text("utf-8")).get("run_id") == run_id and not args.run:
                print(f"Run {run_id} déjà publié, rien à faire.")
                return 0
        except json.JSONDecodeError:
            pass

    print(f"Run GFS {run:%Y-%m-%d %H}z — {len(hours)} échéances, source={args.source}")
    run_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.time()
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        raw = list(pool.map(lambda h: fetch_step(run, h, args.source), hours))
    print(f"Téléchargé {sum(len(b) for b in raw) / 1e6:.0f} Mo en {time.time() - t0:.0f} s")

    decoded = [decode(b) for b in raw]
    publish(decoded, hours, run, root, model="gfs", label="GFS 0,25° (NOAA)",
            attribution="NOAA/NCEP GFS (domaine public)", keys=GFS_KEYS)
    return 0


if __name__ == "__main__":
    sys.exit(main())
