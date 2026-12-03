"""Regression checks for stopping the external companion player."""

import importlib.util
import threading
from pathlib import Path
from types import SimpleNamespace


CLIENT = Path(__file__).resolve().parent / "catquest_client.py"
spec = importlib.util.spec_from_file_location("catquest_client", CLIENT)
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)


class Music:
    def __init__(self):
        self.calls = []
        self.playing = False
        self.started = threading.Event()
        self.release = threading.Event()

    def stop(self):
        self.calls.append("stop")
        self.playing = False

    def load(self, path):
        self.calls.append("load")

    def play(self):
        self.started.set()
        self.release.wait(timeout=2)
        self.calls.append("play")
        self.playing = True


def player_with(music, monkeypatch, fetch):
    monkeypatch.setattr(client, "fetch_companion_audio", fetch)
    mixer = SimpleNamespace(music=music, init=lambda: None, quit=lambda: None)
    player = client.CompanionPlayer(None, Path("."), 1, 1, SimpleNamespace(mixer=mixer))
    player.start()
    return player


def test_companion_source_is_available_from_pyinstaller_bundle(monkeypatch, tmp_path):
    bundled_addon = tmp_path / "companion_addon"
    bundled_addon.mkdir()
    monkeypatch.setattr(client.sys, "_MEIPASS", str(tmp_path), raising=False)
    monkeypatch.setattr(client.sys, "executable", str(tmp_path / "CatQuest-Hybrid.exe"))

    assert client._companion_source_dir() == bundled_addon


def test_detect_lasthavens_by_title_when_process_path_is_unavailable(monkeypatch, tmp_path):
    if client.os.name != "nt":
        return
    (tmp_path / "AddOns").mkdir()
    monkeypatch.setattr(client, "_visible_windows", lambda: [(123, 456, True)])
    monkeypatch.setattr(client, "_process_executable", lambda _pid: None)
    monkeypatch.setattr(client, "_window_title", lambda _hwnd: "Lasthavens")
    monkeypatch.setattr(client, "_client_rect", lambda _hwnd: (0, 0, 640, 480))

    target = client.detect_running_game(
        SimpleNamespace(lasthavens_dir=str(tmp_path), wow_dir=None)
    )

    assert target is not None
    assert target.kind == "lasthavens"
    assert target.executable.name == "Lasthavens.exe"


def test_managed_addons_install_and_update_pvpmeter(tmp_path):
    class FakeApi:
        origin = "https://quester.mvse.ws"

        def __init__(self, archives):
            self.archives = archives

        def json(self, _path, **_query):
            entries = []
            for folder, (version, archive) in self.archives.items():
                entries.append(
                    {
                        "folder": folder,
                        "version": version,
                        "url": f"/downloads/{folder}-{version}.zip",
                        "bytes": len(archive),
                        "sha256": client.sha256(archive),
                    }
                )
            return {"addons": entries}

        def get(self, path, **_query):
            folder = Path(path).name.split("-", 1)[0]
            return 200, "application/zip", self.archives[folder][1]

    def archive(folder, version):
        output = client.io.BytesIO()
        with client.zipfile.ZipFile(output, "w") as bundle:
            bundle.writestr(
                f"{folder}/{folder}.toc",
                f"## Interface: 30300\n## Version: {version}\n",
            )
        return output.getvalue()

    archives = {
        "CatQuest": ("2.1.15", archive("CatQuest", "2.1.15")),
        "PvPMeter": ("0.1.69", archive("PvPMeter", "0.1.69")),
    }
    addons_dir = tmp_path / "AddOns"
    addons_dir.mkdir()
    api = FakeApi(archives)

    assert client.update_managed_addons(api, addons_dir, "stable", False)
    assert client.addon_version(addons_dir, "CatQuest") == "2.1.15"
    assert client.addon_version(addons_dir, "PvPMeter") == "0.1.69"
    assert not client.update_managed_addons(api, addons_dir, "stable", False)


def test_stop_while_fetching_does_not_start_audio(monkeypatch):
    music = Music()
    fetched = threading.Event()
    release = threading.Event()

    def fetch(*args):
        fetched.set()
        release.wait(timeout=2)
        return Path("voice.ogg")

    player = player_with(music, monkeypatch, fetch)
    try:
        player.enqueue({"kind": "quest"})
        assert fetched.wait(timeout=2)
        player.stop()
        release.set()
        player.jobs.put(None)
        player.thread.join(timeout=2)
        assert not player.thread.is_alive()
        assert "play" not in music.calls
    finally:
        player.close()


def test_stop_during_play_leaves_audio_stopped(monkeypatch):
    music = Music()
    player = player_with(music, monkeypatch, lambda *args: Path("voice.ogg"))
    try:
        player.enqueue({"kind": "quest"})
        assert music.started.wait(timeout=2)
        stopped = threading.Thread(target=player.stop)
        stopped.start()
        music.release.set()
        stopped.join(timeout=2)
        assert not stopped.is_alive()
        assert music.calls[-1] == "stop"
        assert not music.playing
    finally:
        player.close()
