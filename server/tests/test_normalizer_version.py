"""Version/range normalization tests.

Traceability: TASK-REQ5-RDQ-004 (US-REQ5-01 / AC-02) — >=3 raw->spoken pairs.
"""
import pytest

import normalizer

# Golden pairs for TASK-REQ2-RDQ-004 / AC-03.
VERSION_CASES = [
    ("v2.1 supports 3-5 users", "version 2 point 1 supports 3 to 5 users"),
    ("v1.0 release", "version 1 point 0 release"),
    ("range 10-20 items", "range 10 to 20 items"),
]


@pytest.mark.parametrize("raw,spoken", VERSION_CASES)
def test_version_and_range_rule(raw, spoken):
    assert normalizer._normalize_versions_and_ranges(raw) == spoken
