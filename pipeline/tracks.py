#!/usr/bin/env python3
"""Trajectoires de cyclones / dépressions tropicales : ECMWF open data (CC-BY-4.0).

Fichiers BUFR « tf » (tropical cyclone tracks) : prévision déterministe (oper)
et ensemble (enfo, 50 membres). Un message = un système suivi ; pour l'ensemble,
les données sont compressées : chaque valeur est un tableau sur les membres.

Sortie : <out>/tracks.json
  { run, run_id, generated, attribution,
    storms: [ {id, name, hres: [[h, lon, lat, hPa, m/s], ...],
               members: [ [[h, lon, lat, hPa, m/s], ...], ... ]} ] }
Longitudes en 0..360 (comme la grille du reste de l'appli) ; on ne garde que les
systèmes qui passent dans la zone 130-210°E / 5°N-50°S.
"""
from __future__ import annotations

import argparse
import io
import json
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import eccodes
import requests

BASE = "https://data.ecmwf.int/forecasts"
_TMP = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)  # eccodes garde les fichiers ouverts (Windows)
_N = 0
ZONE = (130.0, 210.0, -50.0, 5.0)  # lon0, lon1, lat0, lat1


def file_url(run: datetime, kind: str) -> str:
    # 00/12 UTC : 360 h ; 06/18 UTC : 144 h
    h = 360 if run.hour in (0, 12) else 144
    return f"{BASE}/{run:%Y%m%d}/{run:%H}z/ifs/0p25/{kind}/{run:%Y%m%d%H}0000-{h}h-{kind}-tf.bufr"


def latest_run(session: requests.Session) -> datetime:
    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    run = now.replace(hour=(now.hour // 6) * 6)
    for k in range(8):
        cand = run - timedelta(hours=6 * k)
        ok = True
        for kind in ("oper", "enfo"):
            try:
                ok = ok and session.head(file_url(cand, kind), timeout=30).status_code == 200
            except requests.RequestException:
                ok = False
        if ok:
            return cand
    raise RuntimeError("Aucun run ECMWF avec trajectoires trouvé")


def flatten(node, out: list) -> None:
    if isinstance(node, dict):
        out.append(node)
    elif isinstance(node, list):
        for x in node:
            flatten(x, out)


def val(v, i: int):
    """Valeur pour le sous-ensemble i (scalaire ou tableau), None si manquante."""
    if isinstance(v, list):
        return v[i] if i < len(v) else None
    return v


def decode_message(g) -> dict | None:
    eccodes.codes_set(g, "unpack", 1)
    global _N
    _N += 1
    dump = Path(_TMP.name) / f"d{_N}.json"
    with open(dump, "w", encoding="utf-8") as fo:
        eccodes.codes_dump(g, fo, "json")
    doc = json.loads(dump.read_text(encoding="utf-8"))
    flat: list = []
    flatten(doc[-1], flat)
    ns = int(eccodes.codes_get(g, "numberOfSubsets"))
    name = str(eccodes.codes_get(g, "stormIdentifier")).strip()
    long_name = str(eccodes.codes_get(g, "longStormName")).strip()

    members = [None] * ns
    mem_entry = next((e for e in flat if e["key"] == "ensembleMemberNumber"), None)
    for i in range(ns):
        m = val(mem_entry["value"], i) if mem_entry else None
        members[i] = int(m) if m is not None else i

    tracks: list[dict[int, list]] = [dict() for _ in range(ns)]  # h -> [lon, lat, p, w]
    hour = 0
    sig = None
    cur: dict | None = None
    pending_pos: list | None = None

    def put(i, h, lon, lat, p=None, w=None):
        if lon is None or lat is None or abs(lat) > 90:
            return
        row = tracks[i].setdefault(h, [None, None, None, None])
        if p is not None and row[2] is None:
            row[2] = p
        if w is not None:
            row[3] = w
        if row[0] is None:
            row[0], row[1] = lon, lat

    t_seen = False
    k = 0
    n = len(flat)
    while k < n:
        e = flat[k]
        key = e["key"]
        if key == "timePeriod":
            hour = int(val(e["value"], 0))
            t_seen = True
        elif key == "meteorologicalAttributeSignificance":
            sig = val(e["value"], 0)
            # lat, lon, puis pression ou vent juste après
            lat = lon = p = w = None
            j = k + 1
            while j < n and flat[j]["key"] in ("latitude", "longitude", "pressureReducedToMeanSeaLevel", "windSpeedAt10M"):
                f = flat[j]
                if f["key"] == "latitude":
                    lat = f["value"]
                elif f["key"] == "longitude":
                    lon = f["value"]
                elif f["key"] == "pressureReducedToMeanSeaLevel":
                    p = f["value"]
                else:
                    w = f["value"]
                j += 1
            h = hour if t_seen else 0
            for i in range(ns):
                la, lo = val(lat, i), val(lon, i)
                if la is None or lo is None:
                    continue
                if sig == 3:  # position du vent max : on ne garde que la vitesse
                    ww = val(w, i)
                    if ww is not None and h in tracks[i]:
                        tracks[i][h][3] = ww
                    elif ww is not None:
                        tracks[i][h] = [None, None, None, ww]
                elif sig in (1, 4):
                    pp = val(p, i)
                    put(i, h, float(lo), float(la), pp / 100.0 if pp is not None else None)
            k = j - 1
        k += 1

    out = []
    for i in range(ns):
        pts = []
        for h in sorted(tracks[i]):
            lon, lat, p, w = tracks[i][h]
            if lon is None:
                continue
            lon = lon % 360.0
            pts.append([h, round(lon, 1), round(lat, 1), None if p is None else round(p), None if w is None else round(w, 1)])
        if pts:
            out.append((members[i], pts))
    if not out:
        return None
    return {"id": name, "name": long_name if long_name and long_name != name else None, "tracks": out}


def in_zone(pts: list) -> bool:
    return any(ZONE[0] <= p[1] <= ZONE[1] and ZONE[2] <= p[2] <= ZONE[3] for p in pts)


def read_file(raw: bytes) -> list[dict]:
    res = []
    with tempfile.NamedTemporaryFile(suffix=".bufr", delete=False) as f:
        f.write(raw)
        path = f.name
    try:
        with open(path, "rb") as fh:
            while True:
                g = eccodes.codes_bufr_new_from_file(fh)
                if g is None:
                    break
                try:
                    d = decode_message(g)
                    if d:
                        res.append(d)
                finally:
                    eccodes.codes_release(g)
    finally:
        try:
            Path(path).unlink(missing_ok=True)
        except OSError:  # Windows garde parfois le fichier ouvert un instant
            pass
    return res


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="public/data")
    ap.add_argument("--run", help="AAAAMMJJHH (par défaut : le plus récent)")
    a = ap.parse_args()

    s = requests.Session()
    s.headers["User-Agent"] = "meteo-perso/0.1"
    run = datetime.strptime(a.run, "%Y%m%d%H").replace(tzinfo=timezone.utc) if a.run else latest_run(s)
    print("run", run, file=sys.stderr)

    # Fichier repris du run précédent (cache du workflow) : rien à refaire si c'est le même run.
    prev = Path(a.out) / "tracks.json"
    if prev.exists() and not a.run:
        try:
            if json.loads(prev.read_text("utf-8")).get("run_id") == run.strftime("%Y%m%d%H"):
                print(f"Run {run:%Y%m%d%H} déjà publié.", file=sys.stderr)
                return 0
        except json.JSONDecodeError:
            pass

    oper = read_file(s.get(file_url(run, "oper"), timeout=120).content)
    enfo = read_file(s.get(file_url(run, "enfo"), timeout=180).content)

    storms: dict[str, dict] = {}
    for d in oper:
        hres = d["tracks"][0][1]
        if in_zone(hres):
            storms[d["id"]] = {"id": d["id"], "name": d["name"], "hres": hres, "members": []}
    for d in enfo:
        trs = [t for _, t in d["tracks"] if in_zone(t)]
        if not trs:
            continue
        st = storms.setdefault(d["id"], {"id": d["id"], "name": d["name"], "hres": [], "members": []})
        st["members"] = [t for t in trs if len(t) >= 3]

    # Les systèmes sans aucune trace utile sont ignorés
    lst = [st for st in storms.values() if st["hres"] or st["members"]]
    lst.sort(key=lambda st: (-len(st["members"]), st["id"]))

    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    doc = {
        "run": run.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "run_id": run.strftime("%Y%m%d%H"),
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "attribution": "ECMWF open data (CC-BY-4.0)",
        "storms": lst,
    }
    (out / "tracks.json").write_text(json.dumps(doc, separators=(",", ":")), encoding="utf-8")
    print(f"{len(lst)} systèmes, {(out / 'tracks.json').stat().st_size // 1024} Ko", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
