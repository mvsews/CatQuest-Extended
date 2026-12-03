"""Merge the complete licensed CatQuest Books index into BookData.lua.

The original addon pack contains the authoritative Russian page recordings.
This utility keeps local CatQuest additions while importing any pages and
title mappings that are newer than the copy currently bundled with the addon.
The large audio archive itself is intentionally not committed to this repo.
"""
from __future__ import annotations

import argparse
import re
import zipfile
from pathlib import Path


BOOK_KEY = re.compile(r'^\s*\["([0-9a-f]{8})"\]\s*=')
TITLE_KEY = re.compile(r'^\s*\["(.*)"\]\s*=')


def section(text: str, start_marker: str, end_marker: str) -> str:
    start = text.index(start_marker) + len(start_marker)
    end = text.index(end_marker, start)
    return text[start:end]


def lines_by_key(text: str, pattern: re.Pattern[str]) -> tuple[list[str], dict[str, str]]:
    order: list[str] = []
    rows: dict[str, str] = {}
    for line in text.splitlines():
        match = pattern.match(line)
        if not match:
            continue
        key = match.group(1)
        if key not in rows:
            order.append(key)
        rows[key] = line.rstrip()
    return order, rows


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pack", type=Path, required=True)
    parser.add_argument("--data", type=Path, default=Path("CatQuest/BookData.lua"))
    args = parser.parse_args()

    current = args.data.read_text(encoding="utf-8")
    current_books = section(current, "CatQuest335Books.books = {", "\nCatQuest335Books.titles = {")
    current_titles = section(current, "CatQuest335Books.titles = {", "\n}")
    current_book_order, current_books_by_key = lines_by_key(current_books, BOOK_KEY)
    current_title_order, current_titles_by_key = lines_by_key(current_titles, TITLE_KEY)

    with zipfile.ZipFile(args.pack) as archive:
        original_index = archive.read("CatQuest_Books/Index.lua").decode("utf-8")
        original_titles = archive.read("CatQuest_Books/Titles.lua").decode("utf-8")

    original_books = section(original_index, "CatQuestVoicePack.books = {", "\n}")
    original_titles_body = section(original_titles, "CatQuestVoicePack.bookTitles = {", "\n}")
    original_book_order, original_books_by_key = lines_by_key(original_books, BOOK_KEY)
    original_title_order, original_titles_by_key = lines_by_key(original_titles_body, TITLE_KEY)

    # The released pack is authoritative for shared keys. Local-only entries
    # are retained because they may be newly generated place lore.
    merged_books = dict(original_books_by_key)
    for key in current_book_order:
        merged_books.setdefault(key, current_books_by_key[key])
    book_order = original_book_order + [key for key in current_book_order if key not in original_books_by_key]

    merged_titles = dict(original_titles_by_key)
    for key in current_title_order:
        merged_titles.setdefault(key, current_titles_by_key[key])
    title_order = original_title_order + [key for key in current_title_order if key not in original_titles_by_key]

    prefix = current[: current.index("CatQuest335Books.books = {")]
    output = [prefix, "CatQuest335Books.books = {"]
    output.extend("    " + merged_books[key].lstrip() for key in book_order)
    output += ["};", "", "CatQuest335Books.titles = {"]
    output.extend("    " + merged_titles[key].lstrip() for key in title_order)
    output += ["};", ""]
    args.data.write_text("\n".join(output), encoding="utf-8")
    print(f"merged {len(book_order)} book pages and {len(title_order)} titles into {args.data}")
    print(f"original pages={len(original_book_order)} local-only pages={len(book_order) - len(original_book_order)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
