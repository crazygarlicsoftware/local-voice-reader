"""Normalization lookup tables (data only — no logic).

Traceability: TASK-REQ2-RDQ-001 (US-REQ2-02 / AC-01)
Backs: TASK-REQ2-RDQ-002/003/005/006, TASK-NFRMAINT-RDQ-002 (data/logic split).

This module contains ONLY data. It imports nothing from normalizer.py and holds
no normalization branching logic, so dictionary entries can be added or changed
here without touching normalizer.py (see NFR-MAINT-002).

Seed entries below satisfy the US-REQ2-01 acceptance examples (MB, RAM, %, °C).
"""
from __future__ import annotations

# Acronyms -> spoken pronunciation. Entries here are pronounced as configured.
# Unknown all-caps tokens fall back to letter-spelling in
# normalizer._normalize_acronyms (AC-05), so only overrides need listing.
ACRONYMS: dict[str, str] = {
    "RAM": "ram",
    "API": "A-P-I",  # dictionary example (fallback would also yield this)
}

# Unit abbreviations -> spoken long form (AC-01).
UNITS: dict[str, str] = {
    "MB": "megabytes",
    "GB": "gigabytes",
    "KB": "kilobytes",
    "°C": "degrees c",
}

# Standalone symbols -> spoken words (AC-04).
SYMBOLS: dict[str, str] = {
    "%": "percent",
    "&": "and",
    "~": "about",
    "°": "degrees",
}

# Latin / common abbreviations -> spoken phrases (AC-02).
LATIN_ABBREVIATIONS: dict[str, str] = {
    "e.g.": "for example",
    "i.e.": "that is",
    "etc.": "and so on",
}
