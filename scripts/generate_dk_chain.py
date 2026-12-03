#!/usr/bin/env python3
"""Generate the available Russian Death Knight story tracks with NPC voices."""
from __future__ import annotations

import json
import os
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
GENERATOR = ROOT / "backend" / "generator"
if str(GENERATOR) not in sys.path:
    sys.path.insert(0, str(GENERATOR))
AIQUEST = Path(r"C:\Games\World of Warcraft\_retail_\Interface\AddOns\AiQuestVoice")
if AIQUEST.is_dir() and str(AIQUEST) not in sys.path:
    sys.path.insert(0, str(AIQUEST))

# The batch uses the unified SQLite resolver and never calls the interactive
# Wowhead fallback, but the shared bridge keeps that optional import at module
# level.  Keep this batch independent from the local AiQuestVoice checkout.
if "wowhead" not in sys.modules:
    wowhead_stub = types.ModuleType("wowhead")
    wowhead_stub.fetch_localized_quest = lambda *args, **kwargs: None
    wowhead_stub.pick_text_for_type = lambda *args, **kwargs: ""
    wowhead_stub.wowhead_url = lambda *args, **kwargs: ""
    sys.modules["wowhead"] = wowhead_stub

from backend.quest_voice_cli import (
    apply_quest_npc,
    clean_quest_fields,
    clear_audio_for_rebuild,
    fetch_from_acore,
)
from backend.generator import bridge


CACHE = Path(os.environ.get("CATQUEST_DK_CACHE", ROOT / "backend" / "generator" / "voice_cache"))


def generate_only(
    text: str,
    filename_base: Path,
    role: str,
    speech_hash: str,
    data: dict,
    hash_field: str,
    tts_model_field: str,
    tts_voice_field: str,
) -> None:
    if not text or len(text.strip()) < 3:
        return
    cached = bridge.find_cached_audio(filename_base, speech_hash, data, hash_field)
    if cached:
        print(f"[CACHE] {cached}", flush=True)
        return
    # DK voice runs are ElevenLabs-only. Never silently fall back to
    # OpenRouter here: that would mix voices and can exhaust the shared key.
    priority = bridge.synthesize_priority_speech(data, text, role, filename_base)
    if not priority:
        raise RuntimeError("ElevenLabs не выбрал дорожку для DK-квеста")
    model, voice, output = priority
    data[hash_field] = speech_hash
    data[tts_model_field] = model
    data[tts_voice_field] = voice
    data["generated_at"] = __import__("datetime").datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[READY] {data['id']} {data['type']} {voice} {output}", flush=True)


def main() -> int:
    revoice = "--revoice" in sys.argv[1:]
    requested_ids = set()
    for argument in sys.argv[1:]:
        if argument.startswith("--ids="):
            for raw_id in argument.split("=", 1)[1].split(","):
                raw_id = raw_id.strip()
                if raw_id:
                    requested_ids.add(int(raw_id))
    policy = json.loads((ROOT / "backend" / "voice_priority.json").read_text(encoding="utf-8"))
    ids = next(chain["quests"] for chain in policy["chains"] if chain["id"] == "death-knight-origin")
    if requested_ids:
        ids = [quest_id for quest_id in ids if quest_id in requested_ids]
    bridge.BASE_CACHE_DIR = CACHE
    bridge.play_and_wait = generate_only
    bridge.get_api_key()  # loads the local provider environment before the first request
    missing: list[tuple[int, str]] = []
    generated = 0
    for quest_id in ids:
        for quest_type in ("DETAIL", "COMPLETE"):
            data = fetch_from_acore("ruRU", quest_id, quest_type)
            if not data or not data.get("text"):
                missing.append((quest_id, quest_type))
                print(f"[MISSING_TEXT] {quest_id} {quest_type}", flush=True)
                continue
            apply_quest_npc(data, "ruRU", quest_id, quest_type)
            if revoice:
                clear_audio_for_rebuild(ROOT / "backend" / "generator", "ruRU", quest_id, quest_type)
            before = bridge.find_cached_audio(
                CACHE / "ruRU" / str(quest_id) / quest_type,
                bridge.text_hash(data.get("text", "")),
                data,
                f"{quest_type}_speech_hash",
            )
            bridge.process_quest(clean_quest_fields(data))
            if before is None:
                generated += 1
    print(json.dumps({"generated": generated, "missing_text": missing, "cache": str(CACHE)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
