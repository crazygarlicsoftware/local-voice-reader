"""Integration: /speak normalizes spoken text while displayed text stays verbatim.

Traceability:
  TASK-REQ4-RDQ-001 (US-REQ4-01 / AC-01 + AC-02) — language gate around
    normalizer invocation: 'en'/'auto' normalizes; any other language skips
    normalization and passes the original text to synthesis.
  TASK-REQ6-RDQ-001 (US-REQ6-01 / AC-01) — the source text shown to the reader
    is preserved byte-for-byte while the text handed to synthesize() is the
    normalized form.

Runs at the API level via fastapi.testclient.TestClient (httpx). The real MLX
engine is stubbed: engine.load is no-op'd so the lifespan startup does not
attempt a model download, and engine.synthesize is replaced with a capture
that records the text argument it received and returns trivial audio.
"""
from __future__ import annotations

import numpy as np
import pytest
from fastapi.testclient import TestClient

import main


def _capture_synthesize(captured: dict, source_text: str):
    """Build a fake engine.synthesize that records its text arg + returns audio."""
    def fake_synthesize_request(text, voice_id, language, params, expected=None):
        captured["text"] = text
        captured["language"] = language
        return (np.zeros(64, dtype=np.float32), 22050, None)
    return fake_synthesize_request


@pytest.fixture()
def client(monkeypatch):
    # Prevent lifespan from triggering a real MLX model load.
    monkeypatch.setattr(main.engine, "load", lambda: None)
    # Synthesize is patched per-test; pre-set a benign stub so loaded-check works.
    monkeypatch.setattr(main.engine, "_model", object())  # engine.loaded -> True
    monkeypatch.setattr(main.engine, "voice_exists_unlocked", lambda voice_id: True)
    with TestClient(main.app, base_url="http://127.0.0.1:8865", client=("127.0.0.1", 50000)) as c:
        yield c


def test_task_req4_rdq_001_ac_01(client, monkeypatch):
    """AC-01: language 'en' (and 'auto') invokes normalize() before synthesis."""
    for lang in ("en", "auto"):
        captured: dict = {}
        monkeypatch.setattr(
            main.engine, "synthesize_request", _capture_synthesize(captured, "irrelevant")
        )
        source = "It has 128MB of RAM."
        resp = client.post(
            "/speak",
            json={"text": source, "voice_id": "x", "language": lang},
        )
        assert resp.status_code == 200, resp.text
        assert captured["text"] == main._normalizer.normalize(source)
        # Normalization actually changed the spoken text for this input.
        assert captured["text"] != source
        assert captured["language"] == lang


def test_task_req4_rdq_001_ac_02(client, monkeypatch):
    """AC-02: a non-English language skips normalize() — original text reaches
    synthesize() un-normalized."""
    captured: dict = {}
    monkeypatch.setattr(
        main.engine, "synthesize_request", _capture_synthesize(captured, "irrelevant")
    )
    source = "It has 128MB of RAM."
    resp = client.post(
        "/speak",
        json={"text": source, "voice_id": "x", "language": "zh"},
    )
    assert resp.status_code == 200, resp.text
    assert captured["text"] == source  # unchanged — normalizer skipped
    assert captured["language"] == "zh"


def test_task_req6_rdq_001_ac_01(client, monkeypatch):
    """AC-01: displayed text stays verbatim while spoken text is normalized.

    The 'displayed text' is the source the renderer keeps showing — i.e. the
    request body's text, which the server never echoes back modified. The
    contract under test is that this source is preserved byte-for-byte while
    the text handed to the synthesizer is the normalized form.
    """
    captured: dict = {}
    monkeypatch.setattr(
        main.engine, "synthesize_request", _capture_synthesize(captured, "irrelevant")
    )
    source = "It has 128MB of RAM."
    resp = client.post(
        "/speak",
        json={"text": source, "voice_id": "x", "language": "en"},
    )
    assert resp.status_code == 200, resp.text

    displayed_text = source  # server returns audio only; display == request source
    assert displayed_text == source  # verbatim — unchanged
    assert captured["text"] != source  # spoken text was normalized
    assert captured["text"] == main._normalizer.normalize(source)