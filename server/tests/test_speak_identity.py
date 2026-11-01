"""Step 5b: shared request preparation and executor-side identity (Design §6.2, §9.2)."""
from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import threading
import time
from types import SimpleNamespace

import httpx
import numpy as np
import pytest
from fastapi import HTTPException

import main
from speak_scheduler import SpeakScheduler
from streaming_audio import OpusWebmEncoder
from synthesis_identity import IDENTITY_HEADER, SynthesisIdentity, decode_identity
from tts_engine import TTSEngine


class RecordingModel:
    sample_rate = 24000

    def __init__(self):
        self.calls: list[dict] = []

    def generate(self, **kwargs):
        self.calls.append(kwargs)
        return iter([SimpleNamespace(audio=np.full(2400, 0.1, np.float32), sample_rate=24000)])


class CountingNormalizer:
    def __init__(self):
        self.calls: list[str] = []

    def normalize(self, text):
        self.calls.append(text)
        return text.upper()


RENDERER_ORIGIN = "http://localhost:5173"
RENDERER_SECRET = "r" * 43  # stands in for the per-launch local client secret


@pytest.fixture()
def rig(tmp_path, monkeypatch):
    engine = TTSEngine(tmp_path / "voices", model_repo="repo/A")
    engine._model = RecordingModel()
    engine._release_mlx_memory = lambda: None
    voice = _new_voice(engine, tmp_path, "one")
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
    app = main.create_app(
        engine=engine,
        scheduler=SpeakScheduler(),
        encoder_factory=OpusWebmEncoder,
        speak_executor=executor,
        auth=main.NetworkAuthConfig(
            local_client_secret=RENDERER_SECRET, trusted_origins=(RENDERER_ORIGIN,)
        ),
    )
    normalizer = CountingNormalizer()
    monkeypatch.setattr(main, "_normalizer", normalizer)
    yield SimpleNamespace(engine=engine, app=app, executor=executor, voice=voice,
                          normalizer=normalizer)
    executor.shutdown(wait=True)


def _new_voice(engine, tmp_path, label):
    staged = tmp_path / f"staged-{label}"
    staged.mkdir()
    (staged / "ref.wav").write_bytes(b"RIFF")
    return engine.commit_voice("Narrator", "hello", staged)


@contextlib.contextmanager
def _lock_held_elsewhere(engine, limit=1.0):
    """Hold engine._lock from another thread, as a long stream would, for at most
    `limit` seconds, so code that wrongly waits on it fails late instead of hanging."""
    taken, done = threading.Event(), threading.Event()

    def hold():
        with engine._lock:
            taken.set()
            done.wait(timeout=limit)

    holder = threading.Thread(target=hold)
    holder.start()
    taken.wait()
    try:
        yield
    finally:
        done.set()
        holder.join()


def _client(app):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8865")


def _pinned(rig, **overrides):
    body = {
        "text": "Hello there.",
        "voice_id": rig.voice.id,
        "language": "en",
        "profile": "consistent-v1",
        "expected_model": rig.engine.model_repo,
        "expected_voice_revision": rig.voice.revision,
    }
    body.update(overrides)
    return {k: v for k, v in body.items() if v is not None}


def _post(rig, body, **kwargs):
    async def scenario():
        async with _client(rig.app) as client:
            return await client.post("/speak", json=body, **kwargs)

    return asyncio.run(scenario())


def test_model_switch_queued_ahead_is_409_before_any_synthesis(rig):
    release_switch = threading.Event()

    def fake_switch_model():
        release_switch.wait(timeout=2)
        with rig.engine._lock:
            rig.engine.model_repo = "repo/B"

    async def scenario():
        loop = asyncio.get_running_loop()
        async with _client(rig.app) as client:
            switch = loop.run_in_executor(rig.executor, fake_switch_model)
            speak = asyncio.create_task(client.post("/speak", json=_pinned(rig)))
            await asyncio.sleep(0.05)  # /speak passed preparation and is queued behind the switch
            assert rig.engine.model_repo == "repo/A"
            release_switch.set()
            await switch
            return await speak

    resp = asyncio.run(scenario())
    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["code"] == "identity_changed"
    assert "model changed" in detail["message"]
    assert rig.engine._model.calls == []


def test_voice_recreated_under_the_same_id_is_409_for_the_old_revision(rig, tmp_path):
    old = rig.voice
    assert rig.engine.delete_voice(old.id)
    new = _new_voice(rig.engine, tmp_path, "two")
    assert new.id == old.id and new.revision != old.revision

    stale = _post(rig, _pinned(rig, expected_voice_revision=old.revision))
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "identity_changed"
    assert rig.engine._model.calls == []

    fresh = _post(rig, _pinned(rig, expected_voice_revision=new.revision))
    assert fresh.status_code == 200


def test_delete_waits_for_the_lock_without_blocking_the_event_loop(rig):
    meta = rig.engine.voices_dir / rig.voice.id / "meta.json"

    async def scenario():
        async with _client(rig.app) as client:
            with _lock_held_elsewhere(rig.engine, limit=2.0):
                delete = asyncio.create_task(client.delete(f"/voices/{rig.voice.id}"))
                await asyncio.sleep(0.1)
                assert not delete.done()
                started = time.monotonic()
                health = await client.get("/health")  # the loop is still serving
                assert health.status_code == 200
                assert time.monotonic() - started < 0.5
                assert not delete.done()
                assert meta.exists()
            return await asyncio.wait_for(delete, timeout=2)

    resp = asyncio.run(scenario())
    assert resp.json() == {"deleted": rig.voice.id}
    assert not meta.exists()


def test_unknown_voice_is_a_quick_404_even_while_the_lock_is_held(rig):
    with _lock_held_elsewhere(rig.engine):
        started = time.monotonic()
        resp = _post(rig, _pinned(rig, voice_id="nope"))
        elapsed = time.monotonic() - started
    assert resp.status_code == 404
    assert elapsed < 0.5  # never waited on the engine lock (golden rule 2)


def test_header_decodes_to_exactly_the_executor_resolved_identity(rig):
    # A renderer request: browser Origin plus the secret main injects for it.
    resp = _post(
        rig, _pinned(rig),
        headers={"Origin": RENDERER_ORIGIN, "X-Reader-Local-Client": RENDERER_SECRET},
    )
    assert resp.status_code == 200, resp.text
    assert decode_identity(resp.headers[IDENTITY_HEADER]) == SynthesisIdentity(
        language="en",
        model_repository="repo/A",
        profile_id="consistent-v1",
        voice_id=rig.voice.id,
        voice_revision=rig.voice.revision,
    )
    exposed = resp.headers["access-control-expose-headers"].lower()
    assert IDENTITY_HEADER.lower() in exposed


def test_legacy_request_gets_200_and_no_identity_header(rig):
    resp = _post(rig, {"text": "Hi.", "voice_id": rig.voice.id})
    assert resp.status_code == 200
    assert IDENTITY_HEADER not in resp.headers
    (call,) = rig.engine._model.calls
    assert "top_k" not in call


def test_legacy_expected_model_only_is_still_checked(rig):
    ok = _post(rig, {"text": "a", "voice_id": rig.voice.id, "priority": "background",
                     "expected_model": "repo/A"})
    changed = _post(rig, {"text": "b", "voice_id": rig.voice.id, "priority": "background",
                          "expected_model": "repo/old"})
    assert ok.status_code == 200
    assert IDENTITY_HEADER not in ok.headers
    assert changed.status_code == 409
    assert "The voice model changed during export" in changed.text
    assert [c["text"] for c in rig.engine._model.calls] == ["A"]


@pytest.mark.parametrize(
    ("language", "normalized"),
    [("en", True), ("auto", True), ("ja", False)],
)
def test_normalization_runs_exactly_once_and_only_for_en_and_auto(rig, language, normalized):
    resp = _post(rig, _pinned(rig, language=language, text="Hello."))
    assert resp.status_code == 200, resp.text
    assert rig.normalizer.calls == (["Hello."] if normalized else [])
    (call,) = rig.engine._model.calls
    assert call["text"] == ("HELLO." if normalized else "Hello.")
    assert call["lang_code"] == language


def test_unsupported_language_is_422_with_a_profile_and_auto_without(rig):
    pinned = _post(rig, _pinned(rig, language="xx"))
    assert pinned.status_code == 422
    assert pinned.json()["detail"]["code"] == "unsupported_language"
    assert rig.engine._model.calls == []

    legacy = _post(rig, {"text": "Hi.", "voice_id": rig.voice.id, "language": "xx"})
    assert legacy.status_code == 200
    (call,) = rig.engine._model.calls
    assert call["lang_code"] == "auto"
    assert rig.normalizer.calls == []  # today's gate reads the requested language


@pytest.mark.parametrize(
    "missing",
    [
        {"expected_model": None, "expected_voice_revision": None},
        {"expected_voice_revision": None},
        {"expected_model": None},
    ],
)
def test_profile_without_full_expected_identity_is_422(rig, missing):
    resp = _post(rig, _pinned(rig, **missing))
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "missing_expected_identity"
    assert rig.engine._model.calls == []


def test_legacy_revision_without_model_is_422(rig):
    resp = _post(rig, {"text": "Hi.", "voice_id": rig.voice.id,
                       "expected_voice_revision": rig.voice.revision})
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "missing_expected_identity"


def test_streaming_preparation_requires_a_profile(rig):
    req = main.SpeakRequest(text="Hi.", voice_id=rig.voice.id, expected_model="repo/A",
                            expected_voice_revision=rig.voice.revision)
    with pytest.raises(HTTPException) as err:
        main.prepare_speak_request(req, rig.app.state.deps, streaming=True)
    assert err.value.status_code == 422
    assert err.value.detail["code"] == "missing_profile"


def test_preparation_returns_the_exact_model_inputs(rig):
    req = main.SpeakRequest(**_pinned(rig, text="Hi."))
    prepared = main.prepare_speak_request(req, rig.app.state.deps, streaming=True)
    assert prepared.synth_text == "HI."
    assert prepared.language == "en"
    assert prepared.params.profile_id == "consistent-v1"
    assert prepared.expected.model_repository == "repo/A"
    assert prepared.expected.voice_revision == rig.voice.revision
    assert prepared.priority == "interactive"
