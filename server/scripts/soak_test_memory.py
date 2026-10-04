#!/usr/bin/env python3
"""Manual memory soak test — 50 sequential /speak calls, RSS growth < 10%.

Traceability: TASK-NFRREL-RDQ-003 (NFR-REL-004 / DEC-OQ-001).

Manual run only (no CI, per ART-7 / DEC-OQ-001), against a running server:

    python server/scripts/soak_test_memory.py --voice-id <voice> --calls 50

Issues N sequential /speak requests against varied documents, samples the
server process's RSS after each call, and reports whether peak growth
stayed under 10% of the post-first-call baseline (NFR-REL-004).

NOTE: psutil.net_connections() requires elevated privileges on macOS and
will typically raise AccessDenied for a non-root user, so PID auto-discovery
from --base-url's port will usually fail there — pass --pid explicitly
(e.g. `pgrep -f "uvicorn.*main:app"`) instead of relying on the default.
"""
from __future__ import annotations

import argparse
import sys

import httpx
import psutil

CALLS_DEFAULT = 50
MAX_RSS_GROWTH_PCT = 10.0  # ratified bound per NFR-REL-004

# Varied documents: different lengths and normalizer-relevant content so the
# soak run exercises more than one code path per call.
DOCUMENTS = [
    "The report is due by 5pm; see Dr. Smith's notes, e.g. the 128MB export, "
    "for details, i.e. the full RAM breakdown at 10°C ambient.",
    "Version 2.10.4 fixes the NASA telemetry parser and the HTTP/2 handshake "
    "bug reported at https://example.com/issues/482 (range 1-5 affected).",
    "A short sentence.",
    "camelCaseIdentifier and snake_case_identifier both appear in this log "
    "line, alongside a 3.5GB file size and a 45% CPU spike at 12:30pm.",
    "Approx. 10km separates the two sites; cf. the earlier survey vs. the "
    "revised one, which used a 90% confidence interval.",
]


def _find_server_pid(port: int) -> int:
    for conn in psutil.net_connections(kind="tcp"):
        if conn.status == psutil.CONN_LISTEN and conn.laddr and conn.laddr.port == port:
            return conn.pid
    raise RuntimeError(f"no listening process found on port {port}; is the server running?")


def run_soak(base_url: str, voice_id: str, calls: int, pid: int | None) -> bool:
    """Run the soak loop; return True if peak RSS growth stayed under bound."""
    server_pid = pid if pid is not None else _find_server_pid(httpx.URL(base_url).port)
    process = psutil.Process(server_pid)

    client = httpx.Client(base_url=base_url, timeout=60.0)
    baseline_rss: int | None = None
    peak_growth_pct = 0.0

    for i in range(calls):
        text = DOCUMENTS[i % len(DOCUMENTS)]
        response = client.post(
            "/speak",
            json={"text": text, "voice_id": voice_id, "language": "en", "format": "wav"},
        )
        response.raise_for_status()

        rss = process.memory_info().rss
        if i == 0:
            baseline_rss = rss
            print(f"call {i + 1}/{calls}: rss={rss} bytes (baseline)")
            continue

        growth_pct = (rss - baseline_rss) / baseline_rss * 100.0
        peak_growth_pct = max(peak_growth_pct, growth_pct)
        print(f"call {i + 1}/{calls}: rss={rss} bytes (growth {growth_pct:.2f}%)")

    client.close()
    print(f"peak growth vs baseline: {peak_growth_pct:.2f}% (bound {MAX_RSS_GROWTH_PCT:.0f}%)")
    return peak_growth_pct <= MAX_RSS_GROWTH_PCT


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--calls", type=int, default=CALLS_DEFAULT,
                        help="number of sequential /speak calls (default 50)")
    parser.add_argument("--base-url", default="http://127.0.0.1:8000",
                        help="server base URL (default http://127.0.0.1:8000)")
    parser.add_argument("--voice-id", required=True,
                        help="voice_id to synthesize with (see GET /voices)")
    parser.add_argument("--pid", type=int, default=None,
                        help="server process PID (default: resolved from --base-url's port)")
    args = parser.parse_args()

    try:
        passed = run_soak(args.base_url, args.voice_id, args.calls, args.pid)
    except (httpx.HTTPError, RuntimeError, psutil.Error) as e:
        print(f"soak test: ERROR ({e})", file=sys.stderr)
        return 2

    print(f"soak test: {'PASS' if passed else 'FAIL'} "
          f"(bound {MAX_RSS_GROWTH_PCT:.0f}% RSS growth)")
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
