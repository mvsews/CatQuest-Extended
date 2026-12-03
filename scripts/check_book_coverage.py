"""Check that addon book pages and English aliases have matching audio."""
from __future__ import annotations

import argparse
import re
import sys
import zipfile
from pathlib import Path


BOOK_KEY = re.compile(r'^\s*\["([0-9a-f]{8})"\]\s*=\s*\{', re.M)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pack", type=Path, required=True)
    parser.add_argument("--data", type=Path, default=Path("CatQuest/BookData.lua"))
    parser.add_argument("--english", type=Path, default=Path("CatQuest/BooksEN.lua"))
    parser.add_argument("--overrides", type=Path, default=None)
    args = parser.parse_args()

    book_data = args.data.read_text(encoding="utf-8")
    pages = set(BOOK_KEY.findall(book_data))
    english = args.english.read_text(encoding="utf-8")
    aliases = english.split("ns.BookTitleEN =", 1)[0]
    targets: set[str] = set()
    for line in aliases.splitlines():
        if "=" in line:
            targets.update(re.findall(r'"([0-9a-f]{8})"', line.split("=", 1)[1]))

    with zipfile.ZipFile(args.pack) as archive:
        audio = {
            Path(name).stem
            for name in archive.namelist()
            if name.startswith("CatQuest_Books/Sounds/b/") and name.endswith(".ogg")
        }
    if args.overrides and args.overrides.is_dir():
        audio.update(path.stem for path in args.overrides.glob("[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*.ogg"))
    missing_pages = sorted(page for page in pages if page not in audio and page + "_m" not in audio and page + "_f" not in audio)
    missing_aliases = sorted(target for target in targets if target not in pages)
    print({
        "addon_pages": len(pages),
        "pack_audio_files": len(audio),
        "pages_with_audio": len(pages) - len(missing_pages),
        "english_alias_targets": len(targets),
        "missing_pages": missing_pages,
        "missing_english_targets": missing_aliases,
    })
    return 1 if missing_pages or missing_aliases else 0


if __name__ == "__main__":
    raise SystemExit(main())
