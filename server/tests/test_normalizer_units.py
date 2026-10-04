"""Units normalization tests.

Traceability: TASK-REQ5-RDQ-002 (US-REQ5-01 / AC-02) — >=3 raw->spoken pairs.
"""
import pytest

import normalizer

# Golden pairs for TASK-REQ2-RDQ-002 / AC-01 (>=3 required by AC-02).
# "RAM" stays uppercase here by design — _normalize_units leaves dictionary
# acronyms to the acronym rule (see normalizer.py docstring); the composed
# "...of ram" (lowercase) form is covered end-to-end in
# test_normalizer_normalize.py, where the acronym rule also runs.
UNIT_CASES = [
    ("128MB of RAM", "128 megabytes of RAM"),
    ("512GB drive", "512 gigabytes drive"),
    ("64KB cache", "64 kilobytes cache"),
]


@pytest.mark.parametrize("raw,spoken", UNIT_CASES)
def test_units_rule(raw, spoken):
    assert normalizer._normalize_units(raw) == spoken
