"""Step 3b: narration profile on /speak, backward compatible (Design §5.3)."""
from __future__ import annotations

import asyncio
import base64
import io
import json
from types import SimpleNamespace

import httpx
import numpy as np
import pytest
import soundfile as sf

import main
from tts_engine import (
    DEFAULT_TEMPERATURE,
    NARRATION_PROFILES,
    GenerationParams,
    ProfileConflict,
    TTSEngine,
    UnknownProfile,
    resolve_profile,
)

LEGACY_KWARGS = {"text", "lang_code", "ref_audio", "ref_text", "temperature"}


class RecordingModel:
    sample_rate = 24000

    def __init__(self):
        self.calls: list[dict] = []

    def generate(self, **kwargs):
        self.calls.append(kwargs)
        return iter([SimpleNamespace(audio=np.full(2400, 0.1, np.float32), sample_rate=24000)])


@pytest.fixture()
def engine(tmp_path, monkeypatch):
    engine = TTSEngine(tmp_path / "voices")
    vdir = engine.voices_dir / "v"
    vdir.mkdir()
    (vdir / "meta.json").write_text(json.dumps(
        {"id": "v", "name": "V", "ref_text": "hello", "created": 1.0, "revision": "r1"}
    ))
    (vdir / "ref.wav").write_bytes(b"")
    engine._model = RecordingModel()
    engine._release_mlx_memory = lambda: None
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main.app.state.deps, "engine", engine)
    monkeypatch.setattr(main, "_normalizer", type("N", (), {"normalize": staticmethod(lambda t: t)}))
    return engine


def _post(path, **kwargs):
    async def scenario():
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8865") as client:
            return await client.post(path, **kwargs)

    return asyncio.run(scenario())


def _speak(**body):
    return _post("/speak", json={"text": "Hello there.", "voice_id": "v", **body})


def test_resolve_profile_rules():
    assert resolve_profile(None, None) == GenerationParams(temperature=DEFAULT_TEMPERATURE)
    assert resolve_profile(None, 0.8) == GenerationParams(temperature=0.8)
    assert resolve_profile("consistent-v1", None) is NARRATION_PROFILES["consistent-v1"]
    with pytest.raises(UnknownProfile):
        resolve_profile("consistent-v9", None)
    with pytest.raises(ProfileConflict):
        resolve_profile("consistent-v1", 0.6)


def test_legacy_synthesize_calls_generate_exactly_as_before(engine):
    audio, sr = engine.synthesize("Hi.", "v", "en")
    assert sr == 24000 and audio.dtype == np.float32
    (call,) = engine._model.calls
    assert set(call) == LEGACY_KWARGS
    assert call["temperature"] == DEFAULT_TEMPERATURE
    assert call["lang_code"] == "en"
    assert call["ref_text"] == "hello"


def test_speak_without_profile_or_temperature_is_identical_to_today(engine):
    resp = _speak(language="en")
    assert resp.status_code == 200, resp.text
    (call,) = engine._model.calls
    assert set(call) == LEGACY_KWARGS
    assert call["temperature"] == DEFAULT_TEMPERATURE


def test_speak_without_profile_passes_explicit_temperature(engine):
    resp = _speak(temperature=0.8)
    assert resp.status_code == 200, resp.text
    (call,) = engine._model.calls
    assert set(call) == LEGACY_KWARGS
    assert call["temperature"] == 0.8


def test_speak_with_profile_passes_every_profile_value(engine, monkeypatch):
    seen = []
    real = engine.synthesize_request

    def spy(text, voice_id, language, params, expected=None):
        seen.append(params)
        return real(text, voice_id, language, params, expected)

    monkeypatch.setattr(engine, "synthesize_request", spy)
    resp = _speak(profile="consistent-v1", expected_model=engine.model_repo,
                  expected_voice_revision="r1")
    assert resp.status_code == 200, resp.text
    (call,) = engine._model.calls
    assert call["temperature"] == 0.6
    assert call["top_k"] == 50
    assert call["top_p"] == 1.0
    assert call["repetition_penalty"] == 1.5
    assert "stream" not in call  # complete-WAV path
    # The fifth value belongs to streaming; the same frozen object reaches the engine.
    assert seen == [NARRATION_PROFILES["consistent-v1"]]
    assert seen[0].streaming_interval == 0.64


@pytest.mark.parametrize(
    ("body", "code"),
    [
        ({"profile": "consistent-v9"}, "unknown_profile"),
        ({"profile": "consistent-v1", "temperature": 0.6}, "profile_conflict"),
    ],
)
def test_bad_profile_inputs_are_422_with_distinct_codes(engine, body, code):
    resp = _speak(**body)
    assert resp.status_code == 422
    detail = resp.json()["detail"]
    assert detail["code"] == code
    assert detail["message"]
    assert engine._model.calls == []


def test_unknown_voice_is_404_before_generate(engine):
    resp = _post("/speak", json={"text": "Hi.", "voice_id": "nope"})
    assert resp.status_code == 404
    assert engine._model.calls == []


def test_create_voice_preview_still_returns_audio(engine, tmp_path, monkeypatch):
    def fake_convert(_src):
        staged = tmp_path / "staged"
        staged.mkdir()
        (staged / "ref.wav").write_bytes(b"RIFF")
        return staged

    monkeypatch.setattr(engine, "convert_reference_audio", fake_convert)
    resp = _post(
        "/voices",
        data={"name": "Fresh", "ref_text": "hello"},
        files={"audio": ("clip.wav", b"ignored", "audio/wav")},
    )
    assert resp.status_code == 200, resp.text
    preview = resp.json()["preview_wav_base64"]
    assert preview is not None
    audio, sr = sf.read(io.BytesIO(base64.b64decode(preview)))
    assert sr == 24000 and len(audio) == 2400
    (call,) = engine._model.calls
    assert set(call) == LEGACY_KWARGS


def test_synthesize_request_copies_audio_inside_the_lock(engine):
    locked_during_copy = []

    class LockRecordingArray:
        def __array__(self, dtype=None, copy=None):
            locked_during_copy.append(engine._lock.locked())
            return np.full(2400, 0.1, np.float32)

    class Model(RecordingModel):
        def generate(self, **kwargs):
            self.calls.append(kwargs)
            return iter([SimpleNamespace(audio=LockRecordingArray(), sample_rate=24000)])

    engine._model = Model()
    audio, sr, _ = engine.synthesize_request("Hi.", "v", "en", resolve_profile(None, None))
    assert locked_during_copy and all(locked_during_copy)
    assert sr == 24000 and len(audio) == 2400
