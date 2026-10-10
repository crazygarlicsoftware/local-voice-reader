"""Tests for TTSEngine.stream_synthesize() and the profile registry (Step 1a).

Uses a fake model — no MLX, no real voices needed. Builds an engine on a temp
voices dir with one voice folder, swaps in a FakeStreamingModel, and replaces
_release_mlx_memory with a counter so we don't touch mlx.core.

The sink is an object with a put(pcm)->bool method (see the docstring of
stream_synthesize), mirroring PacketBridge used on the event-loop side.
"""
from __future__ import annotations

import threading
from types import SimpleNamespace

import numpy as np
import pytest

from tts_engine import TTSEngine, NARRATION_PROFILES


class FakeDecoder:
    def __init__(self):
        self.resets = 0

    def reset_streaming_state(self):
        self.resets += 1


class FakeStreamingModel:
    sample_rate = 24000

    def __init__(self, packets=5, samples=15360, gate=None, fail_at=None):
        self.packets, self.samples, self.gate, self.fail_at = packets, samples, gate, fail_at
        self.calls, self.closed, self.threads = [], False, set()
        self.speech_tokenizer = SimpleNamespace(decoder=FakeDecoder())

    def generate(self, **kwargs):
        self.calls.append(kwargs)

        def run():
            try:
                for i in range(self.packets):
                    self.threads.add(threading.get_ident())
                    if self.gate:
                        self.gate.wait()  # lets a test hold the producer
                    if self.fail_at == i:
                        raise RuntimeError("boom")
                    yield SimpleNamespace(
                        audio=np.full(self.samples, 0.01 * (i + 1), np.float32),
                        sample_rate=24000,
                        is_final_chunk=False,
                    )
            finally:
                self.closed = True

        return run()


class ListSink:
    """Records the value of each packet; returns True to keep going."""

    def __init__(self):
        self.packets = []

    def put(self, pcm):
        self.packets.append(float(pcm[0]))
        return True


class TrippingSink:
    """Trips `stop` after n packets, then keeps returning True."""

    def __init__(self, n, stop):
        self.n, self.stop, self.count = n, stop, 0

    def put(self, pcm):
        self.count += 1
        if self.count == self.n:
            self.stop.set()
        return True


class RefusalSink:
    """Accepts the first n packets, then returns False to stop generation."""

    def __init__(self, n):
        self.n, self.count = n, 0

    def put(self, pcm):
        self.count += 1
        return self.count < self.n


class OrderSink:
    """Records the interleaving of on_started and packets."""

    def __init__(self):
        self.events = []

    def put(self, pcm):
        self.events.append(("packet", float(pcm[0])))
        return True


def _make_engine(tmp_path) -> TTSEngine:
    engine = TTSEngine(tmp_path)
    vdir = tmp_path / "test-voice"
    vdir.mkdir()
    (vdir / "meta.json").write_text(
        '{"id": "test-voice", "name": "Test", "ref_text": "hello world", "created": 1.0}'
    )
    (vdir / "ref.wav").write_bytes(b"")  # empty ref; fake model ignores it
    return engine


def _count_release(engine):
    box = {"n": 0}
    engine._release_mlx_memory = lambda: box.__setitem__("n", box["n"] + 1)
    return box


def _run(engine, sink, stop, voice="test-voice"):
    engine.stream_synthesize("hi", voice, "en", NARRATION_PROFILES["consistent-v1"],
                             sink, stop, lambda info: None)


# --------------------------------------------------------------------------- #

def test_packets_arrive_in_order(tmp_path):
    engine = _make_engine(tmp_path)
    engine._model = FakeStreamingModel(packets=5)
    released = _count_release(engine)

    sink = ListSink()
    _run(engine, sink, threading.Event())

    assert sink.packets == pytest.approx([0.01, 0.02, 0.03, 0.04, 0.05], abs=1e-6)
    assert released["n"] == 1


def test_on_started_called_once_before_first_packet(tmp_path):
    engine = _make_engine(tmp_path)
    engine._model = FakeStreamingModel(packets=3)
    _count_release(engine)

    order = []
    sink = OrderSink()

    def on_started(info):
        order.append(("started", info.sample_rate))

    engine.stream_synthesize("hi", "test-voice", "en", NARRATION_PROFILES["consistent-v1"],
                             sink, threading.Event(), on_started)

    starts = [e for e in order if e[0] == "started"]
    packets = sink.events
    assert len(starts) == 1                      # exactly once
    assert starts[0][1] == 24000
    assert order[0][0] == "started"              # before any packet
    assert packets[0][1] == pytest.approx(0.01, abs=1e-6)   # first packet value


def test_passes_profile_kwargs_and_stream_flag(tmp_path):
    engine = _make_engine(tmp_path)
    engine._model = FakeStreamingModel()
    _count_release(engine)

    _run(engine, ListSink(), threading.Event())

    kwargs = engine._model.calls[0]
    assert kwargs["stream"] is True
    assert kwargs["streaming_interval"] == 0.64
    assert kwargs["temperature"] == 0.6
    assert kwargs["top_k"] == 50
    assert kwargs["top_p"] == 1.0
    assert kwargs["repetition_penalty"] == 1.5


def test_stop_flag_closes_generator_and_resets_decoder(tmp_path):
    engine = _make_engine(tmp_path)
    engine._model = FakeStreamingModel(packets=5)
    released = _count_release(engine)

    stop = threading.Event()
    sink = TrippingSink(2, stop)
    _run(engine, sink, stop)

    assert engine._model.closed is True          # generator closed on early stop
    assert engine._model.speech_tokenizer.decoder.resets == 1
    assert released["n"] == 1


def test_sink_refusal_stops_generation(tmp_path):
    engine = _make_engine(tmp_path)
    engine._model = FakeStreamingModel(packets=5)
    released = _count_release(engine)

    sink = RefusalSink(3)
    _run(engine, sink, threading.Event())

    assert sink.count == 3                       # stopped after the refusing packet
    assert engine._model.closed is True
    assert engine._model.speech_tokenizer.decoder.resets == 1
    assert released["n"] == 1


def test_failure_midstream_still_cleans_up(tmp_path):
    engine = _make_engine(tmp_path)
    engine._model = FakeStreamingModel(packets=5, fail_at=2)
    released = _count_release(engine)

    with pytest.raises(RuntimeError, match="boom"):
        _run(engine, ListSink(), threading.Event())

    assert engine._model.closed is True
    assert engine._model.speech_tokenizer.decoder.resets == 1
    assert released["n"] == 1


def test_lock_released_after_every_exit(tmp_path):
    engine = _make_engine(tmp_path)
    _count_release(engine)

    # Each scenario must leave the lock free, regardless of how stream_synthesize exits.
    scenarios = [
        ("normal", FakeStreamingModel(packets=3), ListSink(), threading.Event()),
        ("stop-early", FakeStreamingModel(packets=5), TrippingSink(2, threading.Event()), None),
        ("sink-refusal", FakeStreamingModel(packets=5), RefusalSink(3), threading.Event()),
        ("failure", FakeStreamingModel(packets=5, fail_at=1), ListSink(), threading.Event()),
        ("unknown-voice", FakeStreamingModel(packets=3), ListSink(), threading.Event()),
    ]

    for name, model, sink_fn, stop in scenarios:
        engine._model = model
        try:
            if name == "unknown-voice":
                _run(engine, sink_fn, stop or threading.Event(), "no-such-voice")
            else:
                _run(engine, sink_fn, stop or threading.Event())
        except (RuntimeError, KeyError):
            pass
        assert engine._lock.acquire(blocking=False), f"lock leaked after {name}"
        engine._lock.release()


def test_unknown_voice_raises_keyerror_before_generate(tmp_path):
    engine = _make_engine(tmp_path)
    engine._model = FakeStreamingModel(packets=3)
    _count_release(engine)

    with pytest.raises(KeyError, match="unknown voice"):
        _run(engine, ListSink(), threading.Event(), "missing")

    assert engine._model.calls == []             # generate never called


def test_stopped_while_queued_never_generates(tmp_path):
    engine = _make_engine(tmp_path)
    engine._model = FakeStreamingModel(packets=3)
    _count_release(engine)

    started = {"n": 0}

    def on_started(info):
        started["n"] += 1

    stop = threading.Event()

    # Hold the lock from the main thread so the producer queues behind it.
    assert engine._lock.acquire(blocking=True)
    stop.set()

    box = {"err": None}

    def producer():
        try:
            engine.stream_synthesize("hi", "test-voice", "en",
                                     NARRATION_PROFILES["consistent-v1"],
                                     ListSink(), stop, on_started)
        except Exception as e:  # noqa: BLE001
            box["err"] = e

    t = threading.Thread(target=producer)
    t.start()
    t.join(timeout=2)

    # Release the lock; the queued producer should return without generating.
    engine._lock.release()
    t.join(timeout=2)

    assert box["err"] is None
    assert engine._model.calls == []             # generate never called
    assert started["n"] == 0                     # on_started never fired


def test_synthesize_copies_inside_lock(tmp_path):
    engine = _make_engine(tmp_path)

    class LockRecordingArray:
        def __init__(self, recorder):
            self._recorder = recorder

        def __array__(self, dtype=None, copy=None):
            self._recorder.append(engine._lock.locked())
            return np.array([0.01], dtype=np.float32)

    recorder = []

    class LockingModel(FakeStreamingModel):
        def generate(self, **kwargs):
            self.calls.append(kwargs)

            def run():
                try:
                    for i in range(self.packets):
                        yield SimpleNamespace(
                            audio=LockRecordingArray(recorder),
                            sample_rate=24000,
                            is_final_chunk=False,
                        )
                finally:
                    self.closed = True

            return run()

    engine._model = LockingModel(packets=3)
    _count_release(engine)

    _run(engine, ListSink(), threading.Event())

    assert recorder, "np.array never invoked the fake's __array__ (no CPU copy)"
    assert all(flag is True for flag in recorder), "copy did not happen while the lock was held"
