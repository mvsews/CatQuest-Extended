#!/usr/bin/env python3
"""Build a self-contained, public lore catalogue for every known place.

The catalogue deliberately keeps entries without a description.  A missing
text is useful review information; inventing lore just to make the catalogue
complete would make independent fact-checking harder.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
from collections import OrderedDict, defaultdict
from datetime import date
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
PLACES_CSV = ROOT / "docs" / "places" / "places.csv"
ZONE_DIR = ROOT / "docs" / "places" / "zones"
INSTANCES_JSON = ROOT / "docs" / "places" / "instances.json"
OUT_JSON = ROOT / "docs" / "places" / "lore-catalog.json"
OUT_MD = ROOT / "docs" / "places" / "lore-catalog.ru.md"
VOICED_MANIFEST = ROOT / "docs" / "places" / "voiced.json"
VOICE_DIR = ROOT / "packs" / "places"


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def load_voice_manifest() -> dict:
    """Return only tracks whose manifest entry points to a local audio file."""
    if not VOICED_MANIFEST.is_file():
        return {}
    raw = read_json(VOICED_MANIFEST)
    ready = {}
    for digest, entry in raw.items():
        if not isinstance(entry, dict):
            continue
        audio = str(entry.get("audio") or "")
        if audio and (VOICE_DIR / audio).is_file():
            ready[str(digest)] = entry
    return ready


def voice_ready(text: str, manifest: dict) -> bool:
    digest = hashlib.md5(" ".join(text.split()).encode("utf-8")).hexdigest()[:8]
    return digest in manifest


def load_curated_places() -> list[dict]:
    curated: list[dict] = []
    for path in sorted(ZONE_DIR.glob("*.json")):
        data = read_json(path)
        for place in data.get("places", []):
            area_id = int(place.get("area_id") or 0)
            curated.append({
                "zone_id": int(data.get("zone_id") or 0),
                "zone": str(data.get("zone") or ""),
                "zone_en": str(data.get("zone_en") or ""),
                "area_id": area_id,
                "subzone": str(place.get("subzone") or ""),
                "subzone_en": str(place.get("subzone_en") or ""),
                "text": str(place.get("text") or "").strip(),
                "sources": list(place.get("sources") or []),
                "notes": str(place.get("notes") or "").strip(),
                "content_version": data.get("content_version", "shared"),
                "content_scope": data.get("content_scope", ""),
                "content_events": list(data.get("content_events") or []),
                "source_file": str(path.relative_to(ROOT)).replace("\\", "/"),
            })
    return curated


def load_rows() -> list[dict]:
    curated = load_curated_places()
    manifest = load_voice_manifest()
    rows: list[dict] = []
    source_keys: set[tuple[int, str, int, str]] = set()
    with PLACES_CSV.open(encoding="utf-8-sig", newline="") as handle:
        for raw in csv.DictReader(handle):
            zone_id = int(raw.get("zone_id") or 0)
            area_id = int(raw.get("area_id") or 0)
            subzone = raw.get("subzone", "")
            key = (zone_id, raw.get("zone", ""), area_id, subzone)
            source_keys.add(key)
            extra = next((item for item in curated if (
                item["zone_id"], item["zone"], item["area_id"], item["subzone"]
            ) == key), {})
            text = str(raw.get("text") or "").strip() or extra.get("text", "")
            status = str(raw.get("status") or "todo").strip() or "todo"
            ready = voice_ready(text, manifest) if text else False
            if ready:
                status = "voiced"
            if status == "voiced" and not text:
                status = "todo"
            rows.append(
                {
                    "continent": raw.get("continent", ""),
                    "zone_id": zone_id,
                    "zone": raw.get("zone", ""),
                    "zone_en": raw.get("zone_en", ""),
                    "area_id": area_id,
                    "subzone": subzone,
                    "subzone_en": raw.get("subzone_en", ""),
                    "scope": "zone" if raw.get("subzone") == "_zone" else "subzone",
                    "text_status": {
                        "voiced": "published",
                        "written": "draft",
                        "todo": "missing",
                    }.get(status, "missing"),
                    "voice_status": "ready" if ready or status == "voiced" else "not_ready",
                    "text": text,
                    "sources": extra.get("sources", []),
                    "notes": extra.get("notes", ""),
                    "content_version": extra.get("content_version", "shared"),
                    "content_scope": extra.get("content_scope", ""),
                    "content_events": extra.get("content_events", []),
                    "source_file": extra.get("source_file", "docs/places/places.csv"),
                }
            )
    # Curated JSON is also allowed to contain newly researched places before
    # the broad AreaTable CSV is regenerated. Keep those records public rather
    # than dropping their reviewed text from the catalogue.
    for extra in curated:
        key = (extra["zone_id"], extra["zone"], extra["area_id"], extra["subzone"])
        if key in source_keys or not extra["subzone"]:
            continue
        if not extra["text"]:
            continue
        ready = voice_ready(extra["text"], manifest)
        rows.append({
            "continent": "",
            "zone_id": extra["zone_id"],
            "zone": extra["zone"],
            "zone_en": extra["zone_en"],
            "area_id": extra["area_id"],
            "subzone": extra["subzone"],
            "subzone_en": extra["subzone_en"],
            "scope": "zone" if extra["subzone"] == "_zone" else "subzone",
            "text_status": "published" if ready else "draft",
            "voice_status": "ready" if ready else "not_ready",
            "text": extra["text"],
            "sources": extra["sources"],
            "notes": extra["notes"],
            "content_version": extra["content_version"],
            "content_scope": extra["content_scope"],
            "content_events": extra["content_events"],
            "source_file": extra["source_file"],
            "catalog_only": True,
        })
    return sorted(rows, key=lambda row: (row["continent"], row["zone"], row["subzone"] != "_zone", row["subzone"], row["area_id"]))


def build_catalog(rows: list[dict], generated_at: str) -> OrderedDict:
    text_counts = defaultdict(int)
    voice_counts = defaultdict(int)
    for row in rows:
        text_counts[row["text_status"]] += 1
        voice_counts[row["voice_status"]] += 1
    return OrderedDict(
        [
            ("title", "CatQuest — публичный каталог лора зон и подзон"),
            ("generated_at", generated_at),
            ("locale", "ruRU"),
            ("content_version", "3.3.5a"),
            ("purpose", "Самостоятельная проверка текстов лора, названий и источников до озвучки."),
            ("sources", [
                "docs/places/places.csv — полный список зон и подзон из AreaTable",
                "docs/places/zones/*.json — тексты с источниками и заметками редактора",
                "docs/places/source/AreaTable-*.csv — русские и английские названия клиента",
            ]),
            ("status_definition", OrderedDict([
                ("text_status.published", "Текст есть и запись отмечена озвученной в каталоге."),
                ("text_status.draft", "Текст написан, но ещё не отмечен озвученным."),
                ("text_status.missing", "Текста нет; запись оставлена для будущей проверки и написания."),
                ("voice_status.ready", "В локальном каталоге запись отмечена как озвученная."),
                ("voice_status.not_ready", "Готового трека в локальном каталоге нет."),
            ])),
            ("summary", OrderedDict([
                ("places", len(rows)),
                ("zones", len({(row["zone_id"], row["zone"]) for row in rows})),
                ("text", dict(sorted(text_counts.items()))),
                ("voice", dict(sorted(voice_counts.items()))),
            ])),
            ("places", rows),
            ("instances", read_json(INSTANCES_JSON).get("instances", [])),
        ]
    )


def md_cell(value: str) -> str:
    return str(value or "").replace("|", "\\|").replace("\n", " ").strip()


def build_markdown(catalog: dict) -> str:
    summary = catalog["summary"]
    lines = [
        "# Публичный каталог лора зон и подзон",
        "",
        f"> Срез клиента **{catalog['content_version']}**, локаль **{catalog['locale']}**; создан {catalog['generated_at']}.",
        "> Этот файл предназначен для независимой проверки фактов и русских названий до озвучки.",
        "",
        f"Всего записей: **{summary['places']}**, зон: **{summary['zones']}**. "
        f"Текст есть у **{summary['text'].get('published', 0) + summary['text'].get('draft', 0)}**, "
        f"текста пока нет у **{summary['text'].get('missing', 0)}**.",
        "",
        "## Статусы",
        "",
        "- `published` — текст опубликован и отмечен озвученным в каталоге.",
        "- `draft` — текст написан, но ещё не озвучен.",
        "- `missing` — текста пока нет; запись намеренно не заполняется домыслами.",
        "",
        "## Тексты",
        "",
    ]
    current_zone = None
    for row in catalog["places"]:
        zone_key = (row["zone_id"], row["zone"])
        if zone_key != current_zone:
            current_zone = zone_key
            lines += [f"### {row['zone']} (`{row['zone_en']}`, zone_id `{row['zone_id']}`)", ""]
        label = "Зона целиком" if row["subzone"] == "_zone" else row["subzone"]
        lines.append(
            f"#### {label} (`{row['subzone_en']}`, area_id `{row['area_id']}`) "
            f"— текст: `{row['text_status']}`, озвучка: `{row['voice_status']}`"
        )
        lines.append("")
        if row["text"]:
            lines += [row["text"], ""]
        else:
            lines += ["*Текст описания пока не написан.*", ""]
        lines.append(f"Источник каталога: `{row['source_file']}`.")
        if row["sources"]:
            lines.append("Источники: " + ", ".join(f"[{source}]({source})" if source.startswith("http") else f"`{source}`" for source in row["sources"]) + ".")
        else:
            lines.append("Источники фактов: *не указаны в текущей записи; нужна редакторская проверка.*")
        if row["notes"]:
            lines.append(f"Заметка: {row['notes']}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--date", default=date.today().isoformat(), help="generation date (YYYY-MM-DD)")
    args = parser.parse_args()
    rows = load_rows()
    catalog = build_catalog(rows, args.date)
    OUT_JSON.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    OUT_MD.write_text(build_markdown(catalog), encoding="utf-8")
    print(f"wrote {OUT_JSON} ({len(rows)} places)")
    print(f"wrote {OUT_MD}")
    print(json.dumps(catalog["summary"], ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
