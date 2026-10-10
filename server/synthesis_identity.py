"""Canonical X-Reader-Synthesis-Identity header codec (Design §5.4).

The identity is serialized to a fixed key order, UTF-8 encoded, then base64url
encoded without padding so it is safe inside an HTTP header value. Decoding is
strict: the decoded object must have exactly the canonical keys, schemaVersion 1,
string fields, and re-encode byte-for-byte to the input (rejecting non-canonical
encodings). A null return means "not cacheable".
"""
from __future__ import annotations

import base64
import json
import re
from dataclasses import dataclass

IDENTITY_HEADER = "X-Reader-Synthesis-Identity"

_SCHEMA_VERSION = 1

_CANONICAL_KEYS = (
    "language",
    "modelRepository",
    "profileId",
    "schemaVersion",
    "voiceId",
    "voiceRevision",
)

_VALUE_RE = re.compile(r"[A-Za-z0-9_-]+")


@dataclass(frozen=True)
class SynthesisIdentity:
    language: str
    model_repository: str
    profile_id: str
    voice_id: str
    voice_revision: str


def encode_identity(i: SynthesisIdentity) -> str:
    obj = {
        "language": i.language,
        "modelRepository": i.model_repository,
        "profileId": i.profile_id,
        "schemaVersion": _SCHEMA_VERSION,
        "voiceId": i.voice_id,
        "voiceRevision": i.voice_revision,
    }
    raw = json.dumps(
        obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True
    ).encode("utf-8")
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def decode_identity(value: str | None) -> SynthesisIdentity | None:
    if not value or _VALUE_RE.fullmatch(value) is None:
        return None

    try:
        b64 = value.replace("-", "+").replace("_", "/")
        padding = "=" * ((4 - (len(b64) % 4)) % 4)
        raw = base64.urlsafe_b64decode(b64 + padding)
        obj = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, json.JSONDecodeError):
        return None

    if not isinstance(obj, dict):
        return None
    if sorted(obj.keys()) != sorted(_CANONICAL_KEYS):
        return None
    if obj["schemaVersion"] != _SCHEMA_VERSION:
        return None
    for key in _CANONICAL_KEYS:
        if key == "schemaVersion":
            continue
        if not isinstance(obj[key], str):
            return None

    identity = SynthesisIdentity(
        language=obj["language"],
        model_repository=obj["modelRepository"],
        profile_id=obj["profileId"],
        voice_id=obj["voiceId"],
        voice_revision=obj["voiceRevision"],
    )
    return identity if encode_identity(identity) == value else None
