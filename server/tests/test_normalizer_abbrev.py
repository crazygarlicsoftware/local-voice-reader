"""Latin-abbreviation normalization tests.

Traceability: TASK-REQ5-RDQ-003 (US-REQ5-01 / AC-02) — >=3 raw->spoken pairs.
"""
import pytest

import normalizer

# Golden pairs for TASK-REQ2-RDQ-003 / AC-02.
ABBREV_CASES = [
    ("e.g. this one", "for example this one"),
    ("i.e. exactly that", "that is exactly that"),
    ("apples, oranges, etc.", "apples, oranges, and so on"),
]


@pytest.mark.parametrize("raw,spoken", ABBREV_CASES)
def test_latin_abbreviation_rule(raw, spoken):
    assert normalizer._normalize_latin_abbreviations(raw) == spoken
