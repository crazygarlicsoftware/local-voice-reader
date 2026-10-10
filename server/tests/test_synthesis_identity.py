"""Round-trip and strict-decode coverage for the synthesis identity header codec."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from synthesis_identity import SynthesisIdentity, decode_identity, encode_identity

# The shared fixture stores identities in the wire (camelCase) form so the same
# bytes satisfy both the TypeScript and Python suites. Map to snake_case here.
_WIRE_TO_PY = {
    "language": "language",
    "modelRepository": "model_repository",
    "profileId": "profile_id",
    "voiceId": "voice_id",
    "voiceRevision": "voice_revision",
}


FIXTURES = Path(__file__).parent / "fixtures" / "identity_vectors.json"


def _to_identity(wire):
    return SynthesisIdentity(**{_WIRE_TO_PY[k]: v for k, v in wire.items()})


def _load_vectors():
    return json.loads(FIXTURES.read_text(encoding="utf-8"))


VECTORS = _load_vectors()


@pytest.mark.parametrize("vector", VECTORS, ids=lambda v: v["name"])
def test_encode_matches_fixture(vector):
    if vector.get("identity") is None:
        return
    assert encode_identity(_to_identity(vector["identity"])) == vector["header"]


@pytest.mark.parametrize("vector", VECTORS, ids=lambda v: v["name"])
def test_decode_round_trips_positive(vector):
    if vector.get("identity") is None:
        return
    assert decode_identity(vector["header"]) == _to_identity(vector["identity"])


@pytest.mark.parametrize("vector", VECTORS, ids=lambda v: v["name"])
def test_negative_cases_decode_to_none(vector):
    if vector.get("identity") is not None:
        return
    assert decode_identity(vector["header"]) is None


def test_encode_uses_canonical_key_order():
    import base64 as _base64

    identity = SynthesisIdentity(
        language="en",
        model_repository="/tmp/z a",
        profile_id="p",
        voice_id="v",
        voice_revision="r",
    )
    header = encode_identity(identity)
    raw = _base64.urlsafe_b64decode(header + "=" * ((4 - len(header) % 4) % 4))
    text = raw.decode("utf-8")
    order = [text.index(f'"{k}"') for k in (
        "language", "modelRepository", "profileId",
        "schemaVersion", "voiceId", "voiceRevision")]
    assert order == sorted(order)


def test_decode_rejects_non_string_field():
    import base64
    import json as _json

    payload = {
        "language": "en",
        "modelRepository": "/x/y",
        "profileId": "p",
        "schemaVersion": 1,
        "voiceId": "v",
        "voiceRevision": 5,
    }
    raw = _json.dumps(payload).encode("utf-8")
    header = base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
    assert decode_identity(header) is None


def test_decode_none_input():
    assert decode_identity(None) is None
