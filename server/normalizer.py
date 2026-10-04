"""English text normalizer for TTS synthesis (spoken-form expansion).

Traceability:
  TASK-REQ2-RDQ-002  units rule                (US-REQ2-01 / AC-01)
  TASK-REQ2-RDQ-003  Latin abbreviation rule   (US-REQ2-01 / AC-02)
  TASK-REQ2-RDQ-004  version/range rule        (US-REQ2-01 / AC-03)
  TASK-REQ2-RDQ-005  symbol rule               (US-REQ2-01 / AC-04)
  TASK-REQ2-RDQ-006  acronym rule + fallback   (US-REQ2-01 / AC-05)
  TASK-REQ2-RDQ-007  normalize() orchestration (US-REQ2-01 / AC-01..05)
  TASK-REQ3-RDQ-001  identifier splitting      (US-REQ3-01 / AC-01)
  TASK-REQ3-RDQ-002  URL/path shortening       (US-REQ3-01 / AC-02)

Constitutional notes:
  ART-1  local-first: this module performs zero network I/O (NFR-SEC-001).
  ART-4  pure-logic module: ships with a pytest suite under server/tests/.

Pure text-in / text-out: no I/O, no network, no shared mutable state.
"""
from __future__ import annotations

import re

import normalizer_data as data

# Rule-application order (TASK-REQ2-RDQ-007), ratified by DEC-OQ-002:
# units-with-numbers -> versions/ranges -> Latin abbreviations -> symbols ->
# acronym dictionary -> code-ish tokens (urls, identifiers).
#
# The order is load-bearing for the AC-01..AC-05 composed strings:
#   * units runs before acronyms   -> "128MB of RAM" -> "128 megabytes" then RAM -> ram
#   * units runs before symbols    -> "10°C" is consumed as a unit ("degrees c")
#                                      before the bare-`°` symbol rule can fire.
# See server/tests/test_normalizer_normalize.py for the end-to-end coverage.
DEFAULT_RULE_ORDER: tuple[str, ...] = (
    "units",
    "versions_and_ranges",
    "latin_abbreviations",
    "symbols",
    "acronyms",
    "urls",
    "identifiers",
)

# Bound for the unknown-acronym letter-spelling fallback (AC-05): all-caps
# tokens of this many letters, absent from ACRONYMS, are spelled out.
ACRONYM_FALLBACK_MIN_LEN = 2
ACRONYM_FALLBACK_MAX_LEN = 5

# --- precompiled patterns (data-independent rules) -----------------------------
# Latin abbreviations are matched by escaped literal (their keys contain dots);
# rebuilt lazily so a data edit is still picked up without a normalizer.py change.
_LATIN_RE = re.compile(
    "(?<!\\w)("
    + "|".join(re.escape(k) for k in sorted(data.LATIN_ABBREVIATIONS, key=len, reverse=True))
    + ")"
)
_URL_RE = re.compile(r"\bhttps?://\S+", re.IGNORECASE)
_CAMEL_RE = re.compile(r"\b[a-z]+(?:[A-Z][a-z0-9]*)+\b")
_SNAKE_RE = re.compile(r"\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b")
_CAMEL_BOUNDARY_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])")
_VERSION_RE = re.compile(r"(?<![A-Za-z0-9])[vV](\d+(?:\.\d+)+)")
_RANGE_RE = re.compile(r"(\d+)\s*-\s*(\d+)")
# A number immediately followed by a unit token (letters, or a degree glyph +
# letter, e.g. "°C"). The token is looked up in normalizer_data.UNITS at call
# time so a data-only edit (NFR-MAINT-002) takes effect without touching logic.
_UNIT_RE = re.compile(r"(\d+)\s*(°?[A-Za-zµ]+)")
# All-caps run of 2-5 letters: a dictionary acronym or an unknown token to spell.
_ACRONYM_RE = re.compile(
    rf"\b[A-Z]{{{ACRONYM_FALLBACK_MIN_LEN},{ACRONYM_FALLBACK_MAX_LEN}}}\b"
)


def normalize(text: str) -> str:
    """Expand ``text`` into TTS-friendly spoken form and return it.

    Public entry point. Applies each rule category in ``DEFAULT_RULE_ORDER``.
    Must be called only from the synthesis path — never from the render/display
    path (NFR-REL-002 / TASK-REQ6-RDQ-002: single call site).

    Traceability: TASK-REQ2-RDQ-007 (AC-01..AC-05 end-to-end).
    """
    # URLs are shortened before any other category runs, ahead of their
    # DEFAULT_RULE_ORDER position. DEC-OQ-002's flat-pipeline design accepts
    # that a later stage can re-match text an earlier stage already touched
    # (see architecture failure_modes) — but for URLs this isn't a cosmetic
    # edge case: versions_and_ranges/units/symbols matching a substring
    # *inside* a URL (e.g. "v2.10.4" in "https://x.io/v2.10.4/api") breaks
    # the \S+-contiguity the URL rule needs, corrupting REQ-3's URL
    # shortening instead of just double-processing already-correct text.
    # Shortening first avoids that without changing the order for anything
    # else; the "urls" entry stays in DEFAULT_RULE_ORDER for traceability
    # and is skipped here since it has already run.
    text = _shorten_urls(text)
    for name in DEFAULT_RULE_ORDER:
        if name == "urls":
            continue
        text = _RULES[name](text)
    return text


def _normalize_units(text: str) -> str:
    """Expand numeric-unit tokens, e.g. ``'128MB' -> '128 megabytes'``.

    Uses ``normalizer_data.UNITS``; leaves dictionary acronyms (RAM) to the
    acronym rule. Traceability: TASK-REQ2-RDQ-002 (AC-01).
    """

    def repl(m: re.Match[str]) -> str:
        expanded = data.UNITS.get(m.group(2))
        if expanded is None:
            return m.group(0)
        return f"{m.group(1)} {expanded}"

    return _UNIT_RE.sub(repl, text)


def _normalize_latin_abbreviations(text: str) -> str:
    """Expand Latin abbreviations, e.g. ``'e.g. this one' -> 'for example this one'``.

    Uses ``normalizer_data.LATIN_ABBREVIATIONS``.
    Traceability: TASK-REQ2-RDQ-003 (AC-02).
    """
    return _LATIN_RE.sub(lambda m: data.LATIN_ABBREVIATIONS[m.group(1)], text)


def _normalize_versions_and_ranges(text: str) -> str:
    """Expand versions and numeric ranges.

    ``'v2.1 supports 3-5 users' -> 'version 2 point 1 supports 3 to 5 users'``.
    Regex/parsing based; needs no data file. Traceability: TASK-REQ2-RDQ-004 (AC-03).
    """
    text = _VERSION_RE.sub(
        lambda m: "version " + " point ".join(m.group(1).split(".")), text
    )
    text = _RANGE_RE.sub(lambda m: f"{m.group(1)} to {m.group(2)}", text)
    return text


def _normalize_symbols(text: str) -> str:
    """Expand standalone symbols, e.g. ``'A & B' -> 'A and B'``.

    Each symbol becomes a space-padded word; runs of whitespace are then
    collapsed so no double spaces leak through. Uses ``normalizer_data.SYMBOLS``.
    Traceability: TASK-REQ2-RDQ-005 (AC-04).
    """
    for sym, word in data.SYMBOLS.items():
        if sym in text:
            text = text.replace(sym, f" {word} ")
    return re.sub(r"\s+", " ", text).strip()


def _normalize_acronyms(text: str) -> str:
    """Read dictionary acronyms per their configured pronunciation; spell unknown
    all-caps tokens of 2-5 letters letter-by-letter, e.g. ``'API' -> 'A-P-I'``.

    Uses ``normalizer_data.ACRONYMS`` and the ACRONYM_FALLBACK_* bounds.
    Traceability: TASK-REQ2-RDQ-006 (AC-05).
    """

    def repl(m: re.Match[str]) -> str:
        tok = m.group(0)
        if tok in data.ACRONYMS:
            return data.ACRONYMS[tok]
        return "-".join(tok)

    return _ACRONYM_RE.sub(repl, text)


def _split_identifiers(text: str) -> str:
    """Split camelCase / snake_case identifiers, e.g. ``'getUserById' -> 'get user by id'``.

    Traceability: TASK-REQ3-RDQ-001 (US-REQ3-01 / AC-01).
    """
    text = _CAMEL_RE.sub(lambda m: _CAMEL_BOUNDARY_RE.sub(" ", m.group(0)).lower(), text)
    text = _SNAKE_RE.sub(lambda m: m.group(0).replace("_", " ").lower(), text)
    return text


def _shorten_urls(text: str) -> str:
    """Reduce a long URL to its domain when spoken (strip scheme + path/query).

    Traceability: TASK-REQ3-RDQ-002 (US-REQ3-01 / AC-02).
    """

    def repl(m: re.Match[str]) -> str:
        rest = re.sub(r"(?i)^https?://", "", m.group(0))
        return re.split(r"[/?#]", rest, maxsplit=1)[0]

    return _URL_RE.sub(repl, text)


# Dispatch map consumed by normalize() per DEFAULT_RULE_ORDER.
_RULES = {
    "latin_abbreviations": _normalize_latin_abbreviations,
    "urls": _shorten_urls,
    "identifiers": _split_identifiers,
    "versions_and_ranges": _normalize_versions_and_ranges,
    "units": _normalize_units,
    "symbols": _normalize_symbols,
    "acronyms": _normalize_acronyms,
}
