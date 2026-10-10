from __future__ import annotations

import sys

import pytest


@pytest.fixture(autouse=True)
def _isolate_real_voice_library(tmp_path, monkeypatch):
    """Keep tests off the user's real voices folder.

    main.engine points at ~/Library/Application Support/Local Voice Reader/voices,
    and any `with TestClient(main.app)` runs the lifespan, which migrates every
    meta.json there. Tests must never write user data.
    """
    main = sys.modules.get("main")
    if main is None:
        return
    voices = tmp_path / "isolated-voices"
    voices.mkdir()
    monkeypatch.setattr(main.engine, "voices_dir", voices)
