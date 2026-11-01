"""On-screen reading goes before M4A export sections on the one synthesis thread."""
from __future__ import annotations

import asyncio
import json
import time
from types import SimpleNamespace

import httpx
import numpy as np
import pytest

import main
from speak_scheduler import SpeakScheduler


@pytest.fixture()
def synth_log(monkeypatch):
    log: list[str] = []

    # Faked at the model, not at synthesize_request, so the engine's own
    # under-the-lock expected-model check (Step 5b) still runs.
    class FakeModel:
        def generate(self, *, text, **kwargs):
            time.sleep(0.1)
            log.append(text)
            return [SimpleNamespace(audio=np.zeros(64, dtype=np.float32), sample_rate=22050)]

    vdir = main.engine.voices_dir / "v"
    vdir.mkdir()
    (vdir / "meta.json").write_text(json.dumps(
        {"id": "v", "name": "V", "ref_text": "hi", "created": 1.0, "revision": "r1"}
    ))
    monkeypatch.setattr(main.engine, "_model", FakeModel())  # engine.loaded -> True
    monkeypatch.setattr(main.engine, "_release_mlx_memory", lambda: None)
    monkeypatch.setattr(main, "_normalizer", type("N", (), {"normalize": staticmethod(lambda t: t)}))
    monkeypatch.setattr(main, "_speak_scheduler", SpeakScheduler(holdoff=0.3))
    monkeypatch.setattr(main.app.state.deps, "scheduler", main._speak_scheduler)
    return log


def _speak(client, text, **extra):
    return client.post("/speak", json={"text": text, "voice_id": "v", **extra})


def test_reading_overtakes_a_waiting_export_section(synth_log):
    async def scenario():
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8865") as client:
            first = asyncio.create_task(_speak(client, "read-1"))
            await asyncio.sleep(0.02)
            export = asyncio.create_task(_speak(client, "export-1", priority="background"))
            await asyncio.sleep(0.02)
            second = asyncio.create_task(_speak(client, "read-2"))
            responses = await asyncio.gather(first, export, second)
        assert [r.status_code for r in responses] == [200, 200, 200]

    asyncio.run(scenario())
    assert synth_log == ["read-1", "read-2", "export-1"]


def test_export_waits_through_back_to_back_reading(synth_log):
    # The player fetches its prefetch window one chunk at a time; the export
    # section must not slip into the short gaps between those requests.
    async def reader(client):
        for i in range(4):
            assert (await _speak(client, f"read-{i}")).status_code == 200

    async def scenario():
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8865") as client:
            reading = asyncio.create_task(reader(client))
            await asyncio.sleep(0.02)
            export = await _speak(client, "export-1", priority="background")
            await reading
        assert export.status_code == 200

    asyncio.run(scenario())
    assert synth_log == ["read-0", "read-1", "read-2", "read-3", "export-1"]


def test_export_rejects_a_section_after_the_model_changed(synth_log, monkeypatch):
    monkeypatch.setattr(main.engine, "model_repo", "repo/current")

    async def scenario():
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8865") as client:
            same = await _speak(client, "a", priority="background", expected_model="repo/current")
            changed = await _speak(client, "b", priority="background", expected_model="repo/old")
        return same, changed

    same, changed = asyncio.run(scenario())
    assert same.status_code == 200
    assert changed.status_code == 409
    assert "model changed" in changed.text
    assert synth_log == ["a"]


def test_background_runs_alone_once_reading_is_idle():
    async def scenario():
        scheduler = SpeakScheduler(holdoff=0.05)
        order: list[str] = []

        async def background(name):
            async with scheduler.background():
                order.append(f"{name}-start")
                await asyncio.sleep(0.03)
                order.append(f"{name}-end")

        started = time.monotonic()
        async with scheduler.interactive():
            pass
        await asyncio.gather(background("a"), background("b"))
        return order, time.monotonic() - started

    order, elapsed = asyncio.run(scenario())
    assert order == ["a-start", "a-end", "b-start", "b-end"]
    assert elapsed >= 0.05
