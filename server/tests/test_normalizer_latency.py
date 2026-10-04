"""normalize() latency benchmark.

Traceability: TASK-NFRPERF-RDQ-001 (NFR-PERF-001).

WARNING — UNRATIFIED PLACEHOLDER THRESHOLD. The nfr_spec states no latency
threshold exists in the source requirements; the value below is a placeholder
pending validation against real document sizes and hardware. Do NOT treat as a
merge gate until ratified at grooming.
"""
import random
import time

import pytest

import normalizer

# UNRATIFIED PLACEHOLDER — see module docstring.
P95_LATENCY_BUDGET_MS = 150.0
DOC_SIZES_WORDS = (500, 2_500, 5_000)
SAMPLES_PER_SIZE = 21  # odd count so p95 lands on a concrete sample

_WORD_POOL = (
    "the", "report", "shows", "128MB", "of", "RAM", "at", "10°C", "vs.",
    "e.g.", "version", "2.10.4", "camelCaseWord", "snake_case_word", "NASA",
    "https://example.com/path", "45%", "and", "a", "range", "1-5",
)


def _make_document(words: int, seed: int) -> str:
    rng = random.Random(seed)
    return " ".join(rng.choice(_WORD_POOL) for _ in range(words))


@pytest.mark.parametrize("words", DOC_SIZES_WORDS)
def test_normalize_p95_latency(words):
    doc = _make_document(words, seed=words)
    normalizer.normalize(doc)  # warm up (regex compilation, etc.)

    samples_ms = []
    for i in range(SAMPLES_PER_SIZE):
        start = time.perf_counter()
        normalizer.normalize(doc)
        samples_ms.append((time.perf_counter() - start) * 1000.0)

    samples_ms.sort()
    p95_index = int(round(0.95 * (len(samples_ms) - 1)))
    p95_ms = samples_ms[p95_index]

    assert p95_ms <= P95_LATENCY_BUDGET_MS, (
        f"normalize() p95 latency {p95_ms:.2f}ms exceeds unratified budget "
        f"{P95_LATENCY_BUDGET_MS:.0f}ms for a {words}-word document"
    )
