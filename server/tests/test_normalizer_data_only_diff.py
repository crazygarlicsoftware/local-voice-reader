"""Data-only-diff regression: a data-file entry (no normalizer.py edit) must
affect normalize() output, proving the data/logic separation from
TASK-REQ2-RDQ-001.

Traceability: TASK-NFRMAINT-RDQ-002 (NFR-MAINT-002).
"""
import pytest

import normalizer
import normalizer_data


def test_data_only_entry_affects_output(monkeypatch):
    # Insert a dummy unit into the data file ONLY — no normalizer.py change.
    monkeypatch.setitem(normalizer_data.UNITS, "ZB", "zettabytes")
    assert "zettabytes" in normalizer.normalize("1ZB").lower()
