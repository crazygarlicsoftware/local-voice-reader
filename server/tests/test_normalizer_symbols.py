"""Symbol normalization tests.

Traceability: TASK-REQ5-RDQ-005 (US-REQ5-01 / AC-02) — >=3 raw->spoken pairs.
"""
import pytest

import normalizer

# Golden pairs for TASK-REQ2-RDQ-005 / AC-04.
# "C" stays uppercase in the first pair — _normalize_symbols only expands the
# bare "°" glyph; "°C" as a combined unit token (-> "degrees c", lowercase) is
# the units rule's job and runs before symbols in DEFAULT_RULE_ORDER. The
# composed, lowercase form is covered end-to-end in test_normalizer_normalize.py.
SYMBOL_CASES = [
    ("50% & ~10°C", "50 percent and about 10 degrees C"),
    ("A & B", "A and B"),
    ("~5 items", "about 5 items"),
]


@pytest.mark.parametrize("raw,spoken", SYMBOL_CASES)
def test_symbol_rule(raw, spoken):
    assert normalizer._normalize_symbols(raw) == spoken
