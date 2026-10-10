"""Tests for StreamSession (Step 1b, Part 4) and the ffmpeg encoder.

Logic tests use a RecordingEncoder fake (no real ffmpeg). The two "real_ffmpeg"
tests exercise the actual OpusWebmEncoder and skip when ffmpeg is absent.

Every test drives its async flow on ONE event loop (start + close share it);
mixing loops hangs asyncio.wait on the producer future.
"""
from __future__ import annotations

import asyncio
import contextlib
import shutil
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import pytest

from streaming_audio import StreamSession, OpusWebmEncoder, STREAM_MIME, StreamFailed
from tts_engine import StreamStart

SR = 24000
PKT = 15360


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class RecordingEncoder:
    """Stands in for OpusWebmEncoder: echoes written PCM back as 'encoded' bytes."""

    def __init__(self, sample_rate):
        self.writes, self.closed, self.terminated = [], False, False
        self._out = asyncio.Queue()

    async def start(self):
        pass

    async def write(self, pcm):
        self.writes.append(np.array(pcm))
        await self._out.put(pcm.tobytes())

    async def close_input(self):
        self.closed = True
        await self._out.put(b"")

    async def read(self, size=16384):
        return await self._out.get()

    async def wait(self):
        return 0

    async def terminate(self):
        self.terminated = True

    stderr_tail = ""


def make_producer(packets=5, gate=None, gate_after=None, fail_at=None, sample_rate=SR):
    """Returns (produce_callable, state_dict). Blocks on `gate` after emitting
    `gate_after` packets; raises RuntimeError at packet index `fail_at`."""
    state = {"started": False, "put_count": 0, "blocked": False}

    def produce(sink, stop, on_started):
        state["started"] = True
        on_started(StreamStart(sample_rate=sample_rate))
        for i in range(packets):
            if stop.is_set():
                return
            if fail_at == i:
                raise RuntimeError("boom")
            pcm = np.full(1024, 0.01 * (i + 1), np.float32)
            if not sink.put(pcm):
                break
            state["put_count"] += 1
            if gate is not None and gate_after is not None and i == gate_after:
                state["blocked"] = True
                gate.wait()
                if stop.is_set():
                    return

    return produce, state


@pytest.fixture()
def executor():
    ex = ThreadPoolExecutor(max_workers=2)
    yield ex
    ex.shutdown(wait=True)


# --------------------------------------------------------------------------- #
# Logic tests (RecordingEncoder fake)                                         #
# --------------------------------------------------------------------------- #

def test_bytes_arrive_before_producer_finishes(executor):
    gate = threading.Event()
    produce, state = make_producer(packets=5, gate=gate, gate_after=0)
    sess = StreamSession(executor=executor, produce=produce, encoder_factory=RecordingEncoder)

    async def go():
        await sess.start()
        it = sess.body()
        first = await it.__anext__()          # first byte ...
        still_blocked = (not gate.is_set()) and (not sess._producer.done())
        put_while_blocked = state["put_count"]  # captured before release
        gate.set()                            # release the producer so the stream can finish
        [c async for c in it]                  # drain the remainder
        return first, still_blocked, put_while_blocked, sess.clean

    first, still_blocked, put_count, clean = _run(go())
    assert len(first) > 0                     # bytes flowed out
    assert still_blocked                        # producer was still gated when the byte arrived
    assert put_count == 1
    assert clean is True                        # clean end after release
    assert not StreamSession.LIVE


def test_clean_end_marks_clean_and_runs_on_closed_once(executor):
    closed = []
    produce, _ = make_producer(packets=4)
    sess = StreamSession(executor=executor, produce=produce,
                         encoder_factory=RecordingEncoder, on_closed=[lambda: closed.append(1)])

    async def go():
        await sess.start()
        chunks = [c async for c in sess.body()]
        return chunks

    chunks = _run(go())
    assert sess.clean is True
    assert len(closed) == 1                   # callback ran exactly once
    assert len(chunks) >= 1
    assert not StreamSession.LIVE


def test_cancel_midstream_waits_for_producer(executor):
    gate = threading.Event()
    closed = []
    produce, _ = make_producer(packets=5, gate=gate, gate_after=0)
    sess = StreamSession(executor=executor, produce=produce,
                         encoder_factory=RecordingEncoder, on_closed=[lambda: closed.append(1)])

    async def scenario():
        await sess.start()

        async def drive():
            async for _ in sess.body():
                pass

        task = asyncio.create_task(drive())
        await asyncio.sleep(0.05)               # first byte flows; producer gated
        assert not gate.is_set()
        task.cancel()
        await asyncio.sleep(0.05)               # close() starts cleanup, blocked on producer
        assert len(closed) == 0                 # on_closed NOT run while producer is gated
        gate.set()                            # let the producer exit
        with contextlib.suppress(asyncio.CancelledError):
            await asyncio.wait_for(task, 5)
        await asyncio.wait_for(sess._closing, 5)
        assert len(closed) == 1                 # cleanup completed once the producer exited

    _run(scenario())


def test_close_is_idempotent(executor):
    closed = []
    produce, _ = make_producer(packets=3)
    sess = StreamSession(executor=executor, produce=produce,
                         encoder_factory=RecordingEncoder, on_closed=[lambda: closed.append(1)])

    async def go():
        await sess.start()
        async for _ in sess.body():            # body's finally calls close() (cleanup #1)
            pass
        await sess.close()                      # explicit second close (idempotent no-op)

    _run(go())
    assert sess.clean is True
    assert len(closed) == 1                     # cleanup ran exactly once


def test_producer_failure_truncates(executor):
    produce, _ = make_producer(packets=5, fail_at=2)
    sess = StreamSession(executor=executor, produce=produce, encoder_factory=RecordingEncoder)

    async def go():
        await sess.start()
        with pytest.raises(Exception):            # producer error propagates through body()
            async for _ in sess.body():
                pass
        return sess.clean, len(sess._encoder.writes)

    clean, writes = _run(go())
    assert clean is False                         # never marked clean
    # two packets emitted before fail_at=2; no fade-out chunk was written
    assert writes == 2


def test_startup_failure_raises_before_encoder(executor):
    def produce(sink, stop, on_started):
        raise KeyError("unknown voice: x")

    sess = StreamSession(executor=executor, produce=produce, encoder_factory=RecordingEncoder)

    async def go():
        with pytest.raises(KeyError):
            await sess.start()
        return sess._encoder is None

    assert _run(go()) is True


# --------------------------------------------------------------------------- #
# Real ffmpeg tests                                                           #
# --------------------------------------------------------------------------- #

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")


def _tone(sec, sr=SR, freq=440):
    t = np.arange(int(sec * sr)) / sr
    return (0.1 * np.sin(2 * np.pi * freq * t)).astype(np.float32)


def test_real_ffmpeg_webm_output(executor):
    duration = 0.5
    audio = _tone(duration, SR)

    def produce(sink, stop, on_started):
        on_started(StreamStart(sample_rate=SR))
        for i in range(0, len(audio), PKT):
            if stop.is_set():
                return
            if not sink.put(audio[i:i + PKT]):
                return

    sess = StreamSession(executor=executor, produce=produce, encoder_factory=OpusWebmEncoder)

    async def go():
        await sess.start()
        out = bytearray()
        async for c in sess.body():
            out.extend(c)
        return bytes(out), sess.clean

    data, clean = _run(go())
    assert data.startswith(b"\x1a\x45\xdf\xa3")     # WebM EBML magic
    assert clean is True
    res = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", "pipe:0",
         "-f", "f32le", "-ar", str(SR), "-ac", "1", "pipe:1"],
        input=data, capture_output=True,
    )
    assert res.returncode == 0, res.stderr.decode(errors="replace")
    decoded = np.frombuffer(res.stdout, dtype="<f4")
    dec_dur = len(decoded) / SR
    assert abs(dec_dur - duration) < 0.025, f"duration {dec_dur:.3f}s != {duration}s"


class _BadEncoder(OpusWebmEncoder):
    """OpusWebmEncoder whose ffmpeg args name a nonexistent encoder, so ffmpeg
    starts but exits with a nonzero code."""

    def __init__(self, sample_rate):
        super().__init__(sample_rate)
        base = self._args[0]
        self._args = [base, "-hide_banner", "-loglevel", "error", "-nostdin",
                      "-f", "f32le", "-ar", str(sample_rate), "-ac", "1", "-i", "pipe:0",
                      "-c:a", "lib_unknown_codec_xyz", "-f", "webm", "pipe:1"]


def test_real_ffmpeg_nonzero_exit_raises(executor):
    def produce(sink, stop, on_started):
        on_started(StreamStart(sample_rate=SR))   # empty stream; ends immediately

    sess = StreamSession(executor=executor, produce=produce, encoder_factory=_BadEncoder)

    async def go():
        await sess.start()
        with pytest.raises(StreamFailed):
            async for _ in sess.body():
                pass

    _run(go())
