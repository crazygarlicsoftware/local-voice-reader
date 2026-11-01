"""Fail-open: /speak returns HTTP 200 from the original text when normalize() raises.

Traceability: TASK-NFRREL-RDQ-001 (NFR-REL-001 / DEC-OQ-001).

The normalize() call in /speak is wrapped so that on ANY exception it falls
back to the original, un-normalized text and synthesis always proceeds. This
test monkeypatches the normalizer's normalize() to raise and asserts /speak
still returns HTTP 200 with audio synthesized from the original text.
"""
from __future__ import annotations

import numpy as np
import pytest
from fastapi.testclient import TestClient

import main


class _RaisingNormalizer:
    """Stand-in for the normalizer module whose normalize() always raises."""

    @staticmethod
    def normalize(_text: str) -> str:
        raise RuntimeError("forced failure for TASK-NFRREL-RDQ-001 fail-open test")


def _capture_synthesize(captured: dict):
    def fake_synthesize_request(text, voice_id, language, params, expected=None):
        captured["text"] = text
        captured["language"] = language
        return (np.zeros(64, dtype=np.float32), 22050, None)
    return fake_synthesize_request


@pytest.fixture()
def client(monkeypatch):
    monkeypatch.setattr(main.engine, "load", lambda: None)
    monkeypatch.setattr(main.engine, "_model", object())  # engine.loaded -> True
    monkeypatch.setattr(main.engine, "voice_exists_unlocked", lambda voice_id: True)
    with TestClient(main.app, base_url="http://127.0.0.1:8865", client=("127.0.0.1", 50000)) as c:
        yield c


def test_task_nfrrel_rdq_001_ac_01(client, monkeypatch):
    """NFR-REL-001: when normalize() raises, /speak falls open — synthesizes from
    the original text and still returns HTTP 200 with audio."""
    monkeypatch.setattr(main, "_normalizer", _RaisingNormalizer())

    captured: dict = {}
    monkeypatch.setattr(main.engine, "synthesize_request", _capture_synthesize(captured))

    source = "It has 128MB of RAM."
    resp = client.post(
        "/speak",
        json={"text": source, "voice_id": "x", "language": "en"},
    )
    assert resp.status_code == 200, resp.text
    # Fail-open: synthesizer received the original, un-normalized text.
    assert captured["text"] == source
    assert resp.headers["content-type"] == "audio/wav"


def test_task_nfrrel_rdq_001_ac_02(client, monkeypatch):
    """Fail-open must not mask the language gate: a non-English language already
    bypasses normalize(), so a raising normalize() must not be called at all —
    synthesis proceeds from the original text regardless."""
    call_count = {"n": 0}

    class _CountingRaisingNormalizer(_RaisingNormalizer):
        @staticmethod
        def normalize(_text: str) -> str:
            call_count["n"] += 1
            raise RuntimeError("should not be reached for non-en language")

    monkeypatch.setattr(main, "_normalizer", _CountingRaisingNormalizer())
    captured: dict = {}
    monkeypatch.setattr(main.engine, "synthesize_request", _capture_synthesize(captured))

    source = "It has 128MB of RAM."
    resp = client.post(
        "/speak",
        json={"text": source, "voice_id": "x", "language": "fr"},
    )
    assert resp.status_code == 200, resp.text
    assert call_count["n"] == 0  # language gate skipped normalize() entirely
    assert captured["text"] == source