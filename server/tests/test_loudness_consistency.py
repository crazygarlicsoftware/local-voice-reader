"""Cross-chunk loudness-consistency (LUFS) benchmark.

Traceability: TASK-NFRREL-RDQ-002 (NFR-REL-003). Exercises tts_engine.synthesize()
output; depends on _normalize_loudness / _apply_fade (TASK-REQ1-RDQ-001).

WARNING — UNRATIFIED PLACEHOLDER THRESHOLD. The nfr_spec labels the 1.0 LU /
95th-percentile bound as "proposed... needs validation against this app's actual
chunking/voice model." Uses pyloudnorm (MIT — ART-2 compliant).

DEFERRED (explicit, not an oversight): unlike the latency/scaling benchmarks,
this one exercises tts_engine.synthesize(), which requires a downloaded MLX
audio model and a registered reference voice — infrastructure this test
environment does not have and CI (per DEC-OQ-001) does not run. Implementing
it as a real assertion requires a human to: (1) supply/record the
multi_paragraph_benchmark.txt fixture, (2) provide a voice_id to synthesize
with, and (3) ratify the 1.0 LU threshold. Tracked as a follow-up rather than
faked with a mock, since a mocked synthesize() would not measure the real
LUFS consistency this NFR cares about.
"""
import pytest

# UNRATIFIED PLACEHOLDER — 95th-percentile chunk-to-chunk integrated-LUFS delta.
MAX_P95_CHUNK_LUFS_DELTA = 1.0
BENCHMARK_DOC = "server/tests/fixtures/multi_paragraph_benchmark.txt"  # TODO: add fixture


@pytest.mark.skip(reason="deferred: needs a loaded model + registered voice + fixture; not runnable in CI (TASK-NFRREL-RDQ-002)")
def test_chunk_to_chunk_lufs_delta_within_bound():
    raise NotImplementedError("deferred: TASK-NFRREL-RDQ-002 — requires synthesize() infra, see module docstring")
