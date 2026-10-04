"""Acronym normalization tests (dictionary path + unknown-token fallback).

Traceability: TASK-REQ5-RDQ-006 (US-REQ5-01 / AC-02) — >=3 pairs, both paths.
"""
import pytest

import normalizer

# Golden pairs for TASK-REQ2-RDQ-006 / AC-05. Includes at least one unknown
# all-caps token that must use the letter-spelling fallback ('XYZ' -> 'X-Y-Z').
ACRONYM_CASES = [
    ("RAM", "ram"),            # dictionary entry
    ("uses API here", "uses A-P-I here"),  # dictionary entry
    ("the XYZ token", "the X-Y-Z token"),  # unknown -> fallback spelling
]


@pytest.mark.parametrize("raw,spoken", ACRONYM_CASES)
def test_acronym_rule(raw, spoken):
    assert normalizer._normalize_acronyms(raw) == spoken
