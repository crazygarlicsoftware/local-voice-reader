"""End-to-end normalize() tests: cross-rule composition per DEFAULT_RULE_ORDER.

Traceability: TASK-REQ2-RDQ-007 (US-REQ2-01 / AC-01..05 end-to-end).

Referenced from normalizer.py:34's DEFAULT_RULE_ORDER comment (AP-09 fix —
that comment cited this file before it existed). Each case exercises rule
interaction that a single-rule test can't: e.g. "RAM" is left uppercase by
_normalize_units alone (see test_normalizer_units.py) but reads "ram" once
the acronym rule also runs, because units runs before acronyms in
DEFAULT_RULE_ORDER.
"""
import pytest

import normalizer

# Golden pairs spanning >=2 rule categories each.
COMPOSED_CASES = [
    # units -> acronyms: "128MB" expands, then "RAM" is lowercased.
    ("128MB of RAM", "128 megabytes of ram"),
    # units -> symbols: "10°C" is consumed whole by the units rule (yields
    # lowercase "degrees c") before the bare "°" symbol rule can fire on it;
    # the standalone "%" and "~" symbols still expand normally.
    ("50% & ~10°C", "50 percent and about 10 degrees c"),
    # latin_abbreviations -> units -> acronyms, all three in one string.
    # Runtime-verified during the Stage-4 gate review (2026-07-18).
    ("128MB of RAM and 2 e.g. cases", "128 megabytes of ram and 2 for example cases"),
    # urls -> versions_and_ranges: a version-shaped substring inside a URL's
    # path must NOT be expanded by the versions_and_ranges rule — the URL is
    # shortened to its domain (REQ-3 AC-02) before any other rule can touch
    # the path. Regression case: DEC-OQ-002's category order alone would run
    # versions_and_ranges before urls and corrupt this (see normalize()'s
    # docstring / normalizer.py's URL pre-pass).
    ("see https://example.com/v2.10.4/api for details", "see example.com for details"),
]


@pytest.mark.parametrize("raw,spoken", COMPOSED_CASES)
def test_normalize_composed_rules(raw, spoken):
    assert normalizer.normalize(raw) == spoken
