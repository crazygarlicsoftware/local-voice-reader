"""normalize() scaling benchmark.

Traceability: TASK-NFRSCALE-RDQ-001 (NFR-SCALE-001).

WARNING — UNRATIFIED / COULD-PRIORITY. The nfr_spec labels this NFR as proposed
by analogy, not sourced from any artifact, and flags it for re-confirmation at
grooming before work starts. The scaling-ratio bound below is a placeholder.
"""
import random
import time

import normalizer

# UNRATIFIED PLACEHOLDER — 50k-word time / 5k-word time upper bound.
MAX_SCALING_RATIO = 12.0
DOC_SIZES_WORDS = (5_000, 25_000, 50_000)

_WORD_POOL = (
    "the", "report", "shows", "128MB", "of", "RAM", "at", "10°C", "vs.",
    "e.g.", "version", "2.10.4", "camelCaseWord", "snake_case_word", "NASA",
    "https://example.com/path", "45%", "and", "a", "range", "1-5",
)


def _make_document(words: int, seed: int) -> str:
    rng = random.Random(seed)
    return " ".join(rng.choice(_WORD_POOL) for _ in range(words))


def _time_normalize(words: int) -> float:
    doc = _make_document(words, seed=words)
    normalizer.normalize(doc)  # warm up
    start = time.perf_counter()
    normalizer.normalize(doc)
    return time.perf_counter() - start


def test_normalize_scaling_ratio():
    small_words, _, large_words = DOC_SIZES_WORDS
    small_time = _time_normalize(small_words)
    large_time = _time_normalize(large_words)

    ratio = large_time / small_time if small_time > 0 else float("inf")

    assert ratio <= MAX_SCALING_RATIO, (
        f"normalize() time scaled {ratio:.2f}x from {small_words} to "
        f"{large_words} words, exceeding the unratified bound "
        f"{MAX_SCALING_RATIO:.1f}x"
    )
