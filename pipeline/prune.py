#!/usr/bin/env python3
"""Ne garde, pour chaque modèle, que le dossier du run décrit par son manifest.json.

Le workflow reprend le dossier de données du passage précédent (cache) : sans ce ménage,
les anciens runs s'accumuleraient dans le site publié et dans le cache.
Affiche aussi l'empreinte des données (utilisée comme clé du cache).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
from pathlib import Path


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="public/data")
    ap.add_argument("--signature", action="store_true", help="affiche l'empreinte des manifestes et des trajectoires")
    a = ap.parse_args()
    root = Path(a.out)

    h = hashlib.sha256()
    for mf in sorted(root.glob("*/manifest.json")):
        text = mf.read_text("utf-8")
        h.update(text.encode())
        try:
            run_id = json.loads(text)["run_id"]
        except (json.JSONDecodeError, KeyError):
            continue
        for d in mf.parent.iterdir():
            if d.is_dir() and d.name != run_id:
                shutil.rmtree(d, ignore_errors=True)
                print(f"supprimé : {d}")
    tracks = root / "tracks.json"
    if tracks.exists():
        h.update(tracks.read_bytes())
    if a.signature:
        print(h.hexdigest()[:16])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
