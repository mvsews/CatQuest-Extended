#!/usr/bin/env python3
"""Validate the public place-lore catalogue against the canonical place list."""

from __future__ import annotations

import csv
import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
CSV_PATH = ROOT / "docs" / "places" / "places.csv"
CATALOG_PATH = ROOT / "docs" / "places" / "lore-catalog.json"


def main() -> int:
    with CSV_PATH.open(encoding="utf-8-sig", newline="") as handle:
        source = list(csv.DictReader(handle))
    catalog = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
    places = catalog.get("places", [])
    errors: list[str] = []
    source_keys = {(int(row["zone_id"]), int(row["area_id"])) for row in source}
    catalog_keys = {(int(row["zone_id"]), int(row["area_id"])) for row in places}
    if source_keys != catalog_keys:
        errors.append(f"catalog keys differ from places.csv: source={len(source_keys)} catalog={len(catalog_keys)}")
    if len(places) != len(source):
        errors.append(f"catalog row count {len(places)} != places.csv row count {len(source)}")
    seen: set[tuple[int, int]] = set()
    for row in places:
        key = (int(row["zone_id"]), int(row["area_id"]))
        if key in seen:
            errors.append(f"duplicate place key {key}")
        seen.add(key)
        if row["text_status"] in {"published", "draft"} and not row["text"].strip():
            errors.append(f"{key} has {row['text_status']} status without text")
        if row["text_status"] not in {"published", "draft", "missing"}:
            errors.append(f"{key} has invalid text_status={row['text_status']}")
    if errors:
        for error in errors:
            print(f"ERROR: {error}")
        return 1
    summary = catalog["summary"]
    print(f"OK: {len(places)} places, {summary['zones']} zones")
    print(f"text={summary['text']} voice={summary['voice']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
