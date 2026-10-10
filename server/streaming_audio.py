"""Streaming audio building blocks for one streamed TTS section (Design §6.4–§6.7).

Four parts, built and tested in this order:

1. StreamingLoudness — online RMS normalization + edge fades (replaces the
   complete-section _normalize_loudness, which needs the whole section).
2. PacketBridge — bounded hand-off of PCM packets from the MLX thread to the
   event loop.
3. OpusWebmEncoder / ffmpeg helpers / capability probe — encode PCM to opus-in-webm.
4. StreamSession — owns one streamed section end to end:

     MLX producer -> bridge -> loudness -> ffmpeg -> response bytes

Golden rules (see tts_engine): the MLX producer runs on a single executor thread,
and the event loop is never blocked on the engine lock.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import shutil
import threading
from dataclasses import dataclass

import numpy as np

from tts_engine import FADE_SECONDS, TARGET_DBFS, StreamStart


# --------------------------------------------------------------------------- #
# Part 1: StreamingLoudness                                                   #
# --------------------------------------------------------------------------- #

class StreamingLoudness:
    """Online loudness + edge fades for one streamed section (Design §6.5).

    process(pcm) returns samples ready to encode. It always holds back the last
    fade-length samples, so finish() can fade them out when the stream ends.
    """

    def __init__(self, sample_rate, *, target_dbfs=TARGET_DBFS, max_gain=10.0,
                 attack_s=0.05, release_s=0.8, rms_window_s=0.4,
                 fade_s=FADE_SECONDS, ceiling=0.98, silence_rms=1e-4):
        self._sr = sample_rate
        self._target = 10 ** (target_dbfs / 20)
        self._max_gain, self._attack_s, self._release_s = max_gain, attack_s, release_s
        self._rms_window_s, self._ceiling, self._silence_rms = rms_window_s, ceiling, silence_rms
        self._gain = None              # None until the first packet
        self._ms = None                # rolling mean square
        self._fade_len = max(1, int(sample_rate * fade_s))
        self._faded_in = 0
        self._tail = np.zeros(0, dtype=np.float32)

    def process(self, pcm):
        out = self._gain_stage(np.asarray(pcm, dtype=np.float32))
        buf = np.concatenate([self._tail, out])
        keep = min(self._fade_len, len(buf))
        ready, self._tail = buf[: len(buf) - keep], buf[len(buf) - keep:]
        return self._fade_in(ready)

    def finish(self):
        tail = self._fade_in(self._tail)
        self._tail = np.zeros(0, dtype=np.float32)
        if len(tail):
            tail = tail * np.linspace(1.0, 0.0, len(tail), dtype=np.float32)
        return tail

    def _fade_in(self, x):
        if self._faded_in >= self._fade_len or not len(x):
            return x
        n = min(len(x), self._fade_len - self._faded_in)
        x = x.copy()
        x[:n] *= np.arange(self._faded_in, self._faded_in + n, dtype=np.float32) / self._fade_len
        self._faded_in += n
        return x

    def _gain_stage(self, x):
        if not len(x):
            return x
        dur = len(x) / self._sr
        ms = float(np.mean(np.square(x)))
        a = 1.0 - np.exp(-dur / self._rms_window_s)
        self._ms = ms if self._ms is None else self._ms + a * (ms - self._ms)
        rms = float(np.sqrt(self._ms))
        if rms < self._silence_rms:          # don't pump up silence or noise
            target = self._gain if self._gain is not None else 1.0
        else:
            target = min(self._max_gain, self._target / rms)
        start = target if self._gain is None else self._gain
        tc = self._attack_s if target < start else self._release_s
        end = start + (1.0 - np.exp(-dur / tc)) * (target - start)
        y = x * np.linspace(start, end, len(x), dtype=np.float32)   # smooth ramp, no steps
        peak = float(np.max(np.abs(y)))
        if peak > self._ceiling:               # limiter: bring this packet and the carried gain down
            end *= self._ceiling / peak
            y = x * np.linspace(start, end, len(x), dtype=np.float32)
        self._gain = end
        return np.clip(y, -self._ceiling, self._ceiling)


# --------------------------------------------------------------------------- #
# Part 2: PacketBridge                                                        #
# --------------------------------------------------------------------------- #

_END = object()


class PacketBridge:
    """put()/finish() run on the MLX thread; get() runs on the event loop."""

    def __init__(self, loop, stop: threading.Event, capacity: int = 8, poll_s: float = 0.05):
        self._loop, self._stop, self._poll_s = loop, stop, poll_s
        self._slots = threading.Semaphore(capacity)
        self._queue: asyncio.Queue = asyncio.Queue()

    def put(self, pcm) -> bool:
        while not self._slots.acquire(timeout=self._poll_s):   # golden rule: keep checking stop
            if self._stop.is_set():
                return False
        if self._stop.is_set():
            self._slots.release()
            return False
        return self._post(pcm)

    def finish(self) -> None:
        self._post(_END)

    def _post(self, item) -> bool:
        try:
            self._loop.call_soon_threadsafe(self._queue.put_nowait, item)
            return True
        except RuntimeError:          # event loop already closed
            return False

    async def get(self):
        item = await self._queue.get()
        if item is not _END:
            self._slots.release()
        return item


# --------------------------------------------------------------------------- #
# Part 3: OpusWebmEncoder + ffmpeg helpers + capability probe                 #
# --------------------------------------------------------------------------- #

STREAM_MIME = "audio/webm; codecs=opus"


def ffmpeg_stream_args(sample_rate: int, ffmpeg: str = "ffmpeg") -> list[str]:
    return [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin",
            "-f", "f32le", "-ar", str(sample_rate), "-ac", "1", "-i", "pipe:0",
            "-c:a", "libopus", "-b:a", "32k", "-application", "audio", "-frame_duration", "20",
            "-f", "webm", "-cluster_time_limit", "200", "-flush_packets", "1", "pipe:1"]


class OpusWebmEncoder:
    def __init__(self, sample_rate: int, ffmpeg: str = "ffmpeg"):
        self._args = ffmpeg_stream_args(sample_rate, ffmpeg)
        self._proc = None
        self._stderr = bytearray()
        self._stderr_task = None

    async def start(self):
        PIPE = asyncio.subprocess.PIPE
        self._proc = await asyncio.create_subprocess_exec(*self._args, stdin=PIPE, stdout=PIPE, stderr=PIPE)
        self._stderr_task = asyncio.create_task(self._drain_stderr())

    async def _drain_stderr(self):
        while chunk := await self._proc.stderr.read(4096):
            self._stderr = (self._stderr + chunk)[-4000:]

    async def write(self, pcm):
        if len(pcm):
            self._proc.stdin.write(np.asarray(pcm, dtype="<f4").tobytes())
            await self._proc.stdin.drain()

    async def close_input(self):
        if not self._proc.stdin.is_closing():
            self._proc.stdin.close()
        with contextlib.suppress(BrokenPipeError, ConnectionResetError):
            await self._proc.stdin.wait_closed()

    async def read(self, size: int = 16384) -> bytes:
        return await self._proc.stdout.read(size)        # b"" means end of output

    async def wait(self) -> int:
        rc = await self._proc.wait()
        if self._stderr_task:
            await self._stderr_task
        return rc

    async def terminate(self, grace_s: float = 2.0):
        if self._proc and self._proc.returncode is None:
            self._proc.terminate()
            try:
                await asyncio.wait_for(self._proc.wait(), grace_s)
            except asyncio.TimeoutError:
                self._proc.kill()
                await self._proc.wait()

    @property
    def stderr_tail(self) -> str:
        return self._stderr.decode(errors="replace")


@dataclass(frozen=True)
class StreamingCapability:
    supported: bool
    reason: str | None
    mime: str = STREAM_MIME

    def to_public(self) -> dict:
        return {"supported": self.supported, "reason": self.reason, "mime": self.mime}


async def probe_streaming_capability(ffmpeg="ffmpeg", sample_rate=24000) -> StreamingCapability:
    if shutil.which(ffmpeg) is None:
        return StreamingCapability(False, "ffmpeg not found")
    enc, out = OpusWebmEncoder(sample_rate, ffmpeg), bytearray()
    try:
        await enc.start()
        async def collect():
            while chunk := await enc.read():
                out.extend(chunk)
        reader = asyncio.create_task(collect())
        await enc.write(np.zeros(sample_rate // 5, dtype=np.float32))
        await enc.close_input()
        await asyncio.wait_for(reader, 10)
        rc = await enc.wait()
    except Exception as e:
        await enc.terminate()
        return StreamingCapability(False, f"encoder probe failed: {e}")
    if rc != 0:
        return StreamingCapability(False, f"ffmpeg exited {rc}: {enc.stderr_tail[:200]}")
    if not out.startswith(b"\x1a\x45\xdf\xa3"):
        return StreamingCapability(False, "encoder output is not WebM")
    return StreamingCapability(True, None)


# --------------------------------------------------------------------------- #
# Part 4: StreamSession                                                       #
# --------------------------------------------------------------------------- #

_KEEP_ALIVE: set[asyncio.Task] = set()


class StreamFailed(Exception): ...
class StreamStopped(Exception): ...


class StreamSession:
    """MLX producer -> bridge -> loudness -> ffmpeg -> response bytes, for one section.

    Ownership: whoever calls start() must make sure close() runs. close() is idempotent and
    ALWAYS waits for the MLX thread and ffmpeg to finish before running on_closed callbacks,
    even if the request task is cancelled while it waits (Codex note).
    """
    LIVE: set["StreamSession"] = set()           # for tests and diagnostics

    def __init__(self, *, executor, produce, encoder_factory=OpusWebmEncoder,
                 on_closed=(), bridge_capacity=8):
        # produce(sink, stop, on_started) runs on `executor` and returns when the stream ends.
        self._executor, self._produce = executor, produce
        self._encoder_factory, self._on_closed = encoder_factory, list(on_closed)
        self._capacity = bridge_capacity
        self.stop = threading.Event()
        self._producer = self._pump_task = self._encoder = self._closing = None
        self.clean = False

    async def start(self) -> StreamStart:
        loop = asyncio.get_running_loop()
        StreamSession.LIVE.add(self)
        self._bridge = PacketBridge(loop, self.stop, self._capacity)
        started = loop.create_future()

        def on_started(info):                    # runs on the MLX thread
            loop.call_soon_threadsafe(lambda: started.done() or started.set_result(info))

        def run():                               # runs on the MLX thread
            try:
                self._produce(self._bridge, self.stop, on_started)
            finally:
                self._bridge.finish()           # always wake the consumer

        self._producer = loop.run_in_executor(self._executor, run)
        done, _ = await asyncio.wait({started, self._producer}, return_when=asyncio.FIRST_COMPLETED)
        if started not in done:
            started.cancel()
            self._producer.result()             # re-raises KeyError, IdentityMismatch, ...
            raise StreamFailed("producer ended before starting")
        info = started.result()
        self._encoder = self._encoder_factory(info.sample_rate)
        await self._encoder.start()
        self._loudness = StreamingLoudness(info.sample_rate)
        self._pump_task = asyncio.create_task(self._pump())
        return info

    async def _pump(self):
        try:
            while (item := await self._bridge.get()) is not _END:
                await self._encoder.write(self._loudness.process(item))
            await asyncio.wait({self._producer})
            self._producer.result()              # a failed producer must not look like a clean end
            if self.stop.is_set():
                raise StreamStopped()
            await self._encoder.write(self._loudness.finish())   # fade-out exactly once
        finally:
            await self._encoder.close_input()

    async def body(self):
        try:
            while chunk := await self._encoder.read():
                yield chunk
            await asyncio.wait({self._pump_task})
            self._pump_task.result()             # raise -> the client sees a truncated response
            rc = await self._encoder.wait()
            if rc != 0:
                raise StreamFailed(f"ffmpeg exited {rc}: {self._encoder.stderr_tail[:200]}")
            self.clean = True
        finally:
            await self.close()

    async def close(self):
        if self._closing is None:
            self._closing = asyncio.ensure_future(self._close_impl())
            _KEEP_ALIVE.add(self._closing)
            self._closing.add_done_callback(_KEEP_ALIVE.discard)
        await asyncio.shield(self._closing)      # if we're cancelled, cleanup keeps running

    async def _close_impl(self):
        self.stop.set()
        try:
            if self._producer is not None:
                await asyncio.wait({self._producer})       # never "cancel" a thread; wait for it
                if not self._producer.cancelled():
                    self._producer.exception()             # mark the error as seen
            if self._pump_task is not None:
                self._pump_task.cancel()
                await asyncio.wait({self._pump_task})
            if self._encoder is not None:
                await self._encoder.terminate()            # no-op if it already exited
                await self._encoder.wait()
        finally:
            StreamSession.LIVE.discard(self)
            for callback in self._on_closed:               # Step 6: releases the scheduler gate
                result = callback()
                if inspect.isawaitable(result):
                    await result
