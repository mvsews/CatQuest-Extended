#!/usr/bin/env python3
"""Report frequently requested place lore that is still unavailable."""
from __future__ import annotations

import argparse
import json
import sqlite3
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=Path("backend/voice.sqlite3"))
    parser.add_argument("--days", type=float, default=30)
    parser.add_argument("--top", type=int, default=50)
    parser.add_argument("--locale", default="ruRU")
    parser.add_argument("--client-version", default="3.3.5a")
    parser.add_argument("--zone", action="append", default=[], help="case-insensitive zone filter; may be repeated")
    parser.add_argument("--min-requests", type=int, default=1)
    parser.add_argument("--json", action="store_true", dest="as_json")
    return parser.parse_args()


def utc(value: float | None) -> str:
    if not value:
        return "-"
    return datetime.fromtimestamp(value, timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def ready_place(db: sqlite3.Connection, zone: str, subzone: str, area_id: int, place_hash: str, locale: str) -> bool:
    """Check the current catalogue, including hash and name fallbacks."""
    row = db.execute(
        """SELECT 1 FROM place_tracks
           WHERE locale=? AND status='ready' AND (
             (text_hash=? AND ? <> '') OR (zone=? AND subzone=? AND area_id=?)
           ) LIMIT 1""",
        (locale, place_hash, place_hash, zone, subzone, area_id),
    ).fetchone()
    return row is not None


def collect(args: argparse.Namespace) -> dict:
    if args.top < 1:
        raise SystemExit("--top must be positive")
    if args.days <= 0:
        raise SystemExit("--days must be positive")
    if not args.db.is_file():
        raise SystemExit(f"database not found: {args.db}")

    since = time.time() - args.days * 86400
    filters = [value.casefold() for value in args.zone]
    with sqlite3.connect(args.db) as db:
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "place_requests" not in tables:
            raise SystemExit("place_requests table not found")
        if "place_tracks" not in tables:
            raise SystemExit("place_tracks table not found")
        rows = db.execute(
            """SELECT zone, subzone, area_id, COALESCE(place_hash,''),
                      COUNT(*) AS requests, COUNT(DISTINCT install_id) AS users,
                      MAX(at) AS last_seen
               FROM place_requests
              WHERE at >= ? AND locale=? AND client_version=?
              GROUP BY zone, subzone, area_id, place_hash
              ORDER BY requests DESC, users DESC, last_seen DESC""",
            (since, args.locale, args.client_version),
        ).fetchall()
        places = []
        for zone, subzone, area_id, place_hash, requests, users, last_seen in rows:
            if filters and not any(value in (zone or "").casefold() for value in filters):
                continue
            if requests < args.min_requests:
                continue
            if ready_place(db, zone or "", subzone or "", int(area_id or 0), place_hash or "", args.locale):
                continue
            places.append({
                "zone": zone or "",
                "subzone": subzone or "",
                "area_id": int(area_id or 0),
                "place_hash": place_hash or "",
                "requests": int(requests),
                "users": int(users),
                "last_seen": float(last_seen or 0),
                "last_seen_utc": utc(last_seen),
            })

    places.sort(key=lambda item: (-item["requests"], -item["users"], -item["last_seen"]))
    zone_rollup: dict[str, dict] = defaultdict(lambda: {"zone": "", "requests": 0, "subzones": set()})
    for item in places:
        group = zone_rollup[item["zone"]]
        group["zone"] = item["zone"]
        group["requests"] += item["requests"]
        group["subzones"].add(item["subzone"])
    zones = [
        {"zone": value["zone"], "requests": value["requests"],
         "subzones": len(value["subzones"])}
        for value in zone_rollup.values()
    ]
    zones.sort(key=lambda item: (-item["requests"], -item["subzones"], item["zone"]))
    return {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "since_utc": utc(since),
        "days": args.days,
        "locale": args.locale,
        "client_version": args.client_version,
        "missing_place_count": len(places),
        "zones": zones,
        "places": places[: args.top],
    }


def print_table(report: dict) -> None:
    print(f"missing place lore · last {report['days']:g} days · current catalogue")
    print(f"locale={report['locale']} client={report['client_version']} places={report['missing_place_count']}")
    print("\nZONE TOTALS")
    print("requests\tsubzones\tzone")
    for row in report["zones"][:20]:
        print(f"{row['requests']}\t{row['subzones']}\t{row['zone']}")
    print("\nTOP MISSING PLACES")
    print("requests\tusers\tzone / subzone\tarea_id\thash\tlast seen UTC")
    for row in report["places"]:
        print(f"{row['requests']}\t{row['users']}\t{row['zone']} / {row['subzone']}\t"
              f"{row['area_id']}\t{row['place_hash'] or '-'}\t{row['last_seen_utc']}")


def main() -> int:
    args = parse_args()
    report = collect(args)
    if args.as_json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print_table(report)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
