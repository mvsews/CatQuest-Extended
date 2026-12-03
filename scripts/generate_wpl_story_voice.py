"""Generate the reviewed Western Plaguelands Uther story in ElevenLabs v4.

This is intentionally a small, explicit batch: only the four reviewed main-story
quests are included, and an existing track is never overwritten.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
DB = ROOT / "backend" / "quest_db" / "quests.sqlite3"
PACK = ROOT / "CatQuestExtended_Voices"
SOUNDS = PACK / "Sounds" / "q"
INDEX = PACK / "index.json"
QUESTS = (9443, 9444, 9446, 9474)
STAGES = (("DETAIL", "d"), ("COMPLETE", "t"))


def load_dotenv(path: Path) -> None:
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip().strip('"').strip("'")
        if key and value and key not in os.environ:
            os.environ[key] = value


def clean_for_tts(text: str) -> str:
    # WoW paragraph and player/class markers. Player names and class/gender
    # variants must never be sent to a universal cached recording.
    text = re.sub(r"\$[bB]", "\n\n", text)
    text = re.sub(r"\$[nNcC]", "", text)
    text = re.sub(r"\|3-6\([^)]*\)", "", text)
    text = re.sub(r"\$[gG][^:;]+:[^;]+;", "", text)
    text = re.sub(r"\$[A-Za-z]", "", text)
    text = re.sub(r"\s*\n\s*\n\s*", "\n\n", text)
    text = re.sub(r"[ \t]+", " ", text)
    return text.strip()


def ru_rows() -> dict[int, dict[str, str]]:
    con = sqlite3.connect(DB)
    try:
        result: dict[int, dict[str, str]] = {}
        for quest_id in QUESTS:
            rows = con.execute(
                """select title, description, completion_text
                   from quest_locales where quest_id=? and locale='ruRU'
                   order by case when title <> '' then 0 else 1 end""",
                (quest_id,),
            ).fetchall()
            row = next((r for r in rows if r[0]), rows[0] if rows else None)
            if not row:
                raise RuntimeError(f"Нет ruRU-текста для квеста {quest_id}")
            result[quest_id] = {
                "title": row[0],
                "DETAIL": clean_for_tts(row[1] or ""),
                "COMPLETE": clean_for_tts(row[2] or ""),
            }
        return result
    finally:
        con.close()


def seconds(path: Path) -> float:
    probe = shutil.which("ffprobe")
    if not probe:
        raise RuntimeError("ffprobe не найден")
    out = subprocess.check_output(
        [probe, "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
        text=True,
    )
    return round(float(out.strip()), 1)


def convert(source: Path, target: Path) -> float:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg не найден")
    target.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [ffmpeg, "-y", "-i", str(source), "-vn", "-ac", "1", "-ar", "24000",
         "-c:a", "libvorbis", "-q:a", "5", str(target)],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
    return seconds(target)


def main() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    load_dotenv(ROOT / "backend" / ".env")
    if not os.environ.get("ELEVENLABS_API_KEY"):
        raise RuntimeError("ELEVENLABS_API_KEY не найден в backend/.env")

    from backend.elevenlabs_tts import read_json, synthesize

    policy = read_json(ROOT / "backend" / "voice_priority.json")
    registry = read_json(ROOT / "backend" / "elevenlabs_voices.json")
    rows = ru_rows()
    index = json.loads(INDEX.read_text(encoding="utf-8"))
    created: list[dict] = []

    with tempfile.TemporaryDirectory(prefix="catquest-wpl-") as tmp:
        tmp_path = Path(tmp)
        for quest_id in QUESTS:
            entry = rows[quest_id]
            npc_gender = "female" if quest_id == 9446 else "male"
            voice_kind = "human-female" if npc_gender == "female" else "human-male"
            meta = index.setdefault(str(quest_id), {})
            for stage, key in STAGES:
                text = entry[stage]
                if not text:
                    raise RuntimeError(f"Пустой {stage} у квеста {quest_id}")
                target = SOUNDS / (f"{quest_id}.ogg" if stage == "DETAIL" else f"{quest_id}_t.ogg")
                if target.exists() and target.stat().st_size > 0:
                    raise RuntimeError(f"Отказ: файл уже существует и не перезаписывается: {target}")
                data = {
                    "id": quest_id, "type": stage, "locale": "ruRU",
                    "wow_version": "3.3.5a", "gender": npc_gender,
                    "npc_id": "17099" if quest_id in (9443, 9444) else ("11053" if stage == "COMPLETE" and quest_id == 9446 else "17238"),
                    "title": entry["title"],
                }
                mp3_base = tmp_path / f"{quest_id}-{stage}"
                model_id, voice_id, mp3 = synthesize(
                    data, text, "quest", mp3_base, root=ROOT,
                    policy=policy, registry=registry,
                    api_key=os.environ["ELEVENLABS_API_KEY"],
                ) or (None, None, None)
                if not mp3:
                    raise RuntimeError(f"ElevenLabs не вернул дорожку для {quest_id} {stage}")
                duration = convert(mp3, target)
                meta[key] = {"d": duration, "v": voice_kind, "m": "eleven_v4"}
                created.append({"quest": quest_id, "stage": stage, "title": entry["title"],
                                "chars": len(text), "duration": duration, "voice": voice_id,
                                "model": model_id, "file": str(target.relative_to(ROOT))})

    with INDEX.open("w", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps(index, ensure_ascii=False, indent=0) + "\n")
    print(json.dumps({"created": created, "total_tracks": len(created)}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
