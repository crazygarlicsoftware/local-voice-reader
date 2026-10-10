"""Pure tests for streaming_audio building blocks (Step 1b, Parts 1-2). No ffmpeg.

Covers StreamingLoudness (online loudness + edge fades) and PacketBridge
(MLX-thread -> event-loop hand-off). The encoder/session live in
test_stream_session.py.
"""
from __future__ import annotations

import asyncio
import threading
import time
from pathlib import Path

import numpy as np
import pytest

from streaming_audio import StreamingLoudness, PacketBridge
from tts_engine import TARGET_DBFS, _normalize_loudness

SR = 24000
PKT = 15360          # ~0.64 s per packet
FADE_LEN = max(1, int(SR * 0.01))   # FADE_SECONDS == 0.01 -> 240 samples


def _run_async(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


# --------------------------------------------------------------------------- #
# StreamingLoudness                                                           #
# --------------------------------------------------------------------------- #

def test_fade_in_once():
    loud = StreamingLoudness(SR)
    out = np.concatenate([loud.process(np.full(PKT, 0.1, np.float32)) for _ in range(5)])

    assert abs(out[0]) < 1e-6                       # ramp starts at zero
    head = out[:FADE_LEN]
    assert np.all(np.diff(head) >= -1e-9)           # monotonic rise over the fade-in
    steady = out[FADE_LEN:FADE_LEN + 2000]
    assert steady.max() - steady.min() < 1e-4       # flat once faded in


def test_no_dip_at_internal_packet_boundaries():
    loud = StreamingLoudness(SR)
    parts = [loud.process(np.full(PKT, 0.1, np.float32)) for _ in range(5)]
    parts.append(loud.finish())
    out = np.concatenate(parts)

    interior = out[FADE_LEN:len(out) - FADE_LEN]    # drop fade-in and fade-out edges
    assert np.max(np.abs(interior - 0.1)) < 0.001   # within 1% of the steady value


def test_fade_out_on_finish_without_final_flag():
    loud = StreamingLoudness(SR)
    for _ in range(5):
        loud.process(np.full(PKT, 0.1, np.float32))

    tail = loud.finish()                            # full-size last packet held back
    assert len(tail) == FADE_LEN
    assert abs(tail[-1]) < 1e-6                     # ramps to zero
    assert np.all(np.diff(tail) <= 1e-9)            # monotonic fall
    assert tail[0] > 0.09                           # starts near the steady level


def test_sample_count_preserved():
    loud = StreamingLoudness(SR)
    total_in = 0
    out_len = 0
    for _ in range(5):
        p = np.full(PKT, 0.1, np.float32)
        total_in += len(p)
        out_len += len(loud.process(p))
    out_len += len(loud.finish())
    assert out_len == total_in


def test_silence_not_amplified():
    loud = StreamingLoudness(SR)
    loud.process(np.full(PKT, 1e-5, np.float32))    # rms 1e-5 < silence_rms 1e-4
    assert abs(loud._gain - 1.0) < 1e-9


def test_gain_bounded():
    loud = StreamingLoudness(SR, max_gain=10.0)
    quiet = np.full(PKT, 1e-3, np.float32)          # rms 1e-3: non-silent, wants ~100x
    loud.process(quiet)
    assert loud._gain <= 10.0 + 1e-9                # gain capped at max_gain
    out = loud.process(quiet)
    assert np.max(np.abs(out)) <= loud._ceiling + 1e-9
    assert np.all(out <= np.abs(quiet) * 10.0 + 1e-9)   # never multiplied by more than 10


def test_limiter_ceiling():
    loud = StreamingLoudness(SR)
    spike = np.zeros(PKT, np.float32)
    spike[PKT // 2] = 0.9                           # peak 0.9, low rms -> big target gain
    out = loud.process(spike)
    assert np.max(np.abs(out)) <= loud._ceiling + 1e-9   # never exceeds the 0.98 ceiling


def test_loudness_close_to_complete_normalization():
    wav = Path(__file__).resolve().parent.parent / "speak_test.wav"
    if not wav.exists():
        pytest.skip("speak_test.wav fixture absent")

    try:
        import wave
        with wave.open(str(wav), "rb") as w:
            assert w.getframerate() == SR
            frames = w.readframes(w.getnframes())
            audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    except Exception:
        pytest.skip("could not read speak_test.wav as PCM wav")

    loud = StreamingLoudness(SR)
    parts = [loud.process(audio[i:i + PKT]) for i in range(0, len(audio), PKT)]
    parts.append(loud.finish())
    out = np.concatenate(parts)

    ref = _normalize_loudness(audio, TARGET_DBFS)

    def db(x):
        return 20.0 * np.log10(x) if x > 0 else -np.inf

    delta_db = abs(db(float(np.sqrt(np.mean(np.square(out))))) - db(float(np.sqrt(np.mean(np.square(ref))))))
    assert delta_db <= 2.0, f"online loudness off by {delta_db:.3f} dB vs complete normalization"


# --------------------------------------------------------------------------- #
# PacketBridge                                                                #
# --------------------------------------------------------------------------- #

def test_bridge_order_and_backpressure():
    capacity = 8
    stop = threading.Event()
    producer_done = threading.Event()
    n = 20

    async def scenario():
        loop = asyncio.get_running_loop()
        bridge = PacketBridge(loop, stop, capacity=capacity)
        received = []

        def producer():
            for i in range(n):
                if not bridge.put(i):
                    break
            producer_done.set()

        t = threading.Thread(target=producer)
        t.start()
        await asyncio.sleep(0.2)                 # let the producer fill 8 slots and block
        blocked = not producer_done.is_set()     # backpressure held it before we consumed
        for _ in range(n):
            received.append(await bridge.get())
        t.join(timeout=5)
        assert producer_done.is_set()
        return received, blocked

    received, blocked = _run_async(scenario())
    assert blocked                               # producer was blocked by the bounded bridge
    assert received == list(range(n))            # delivered in arrival order


def test_bridge_put_returns_false_after_stop():
    stop = threading.Event()

    async def scenario():
        loop = asyncio.get_running_loop()
        bridge = PacketBridge(loop, stop, capacity=1)
        assert bridge.put(0) is True             # fill the single slot
        stop.set()
        t0 = time.perf_counter()
        result = bridge.put(1)
        return result, time.perf_counter() - t0

    result, dt = _run_async(scenario())
    assert result is False
    assert dt < 0.2                              # returns within ~one poll interval of stop.set()
