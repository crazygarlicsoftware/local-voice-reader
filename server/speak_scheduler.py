"""Priority gate in front of the single synthesis thread.

On-screen reading ("interactive") always goes first. Export sections
("background") are admitted one at a time, and only after no interactive
request has been active for ``holdoff`` seconds. The player fetches its
prefetch window one chunk at a time, so without the hold-off a waiting export
section would slip into every few-millisecond gap between player requests.

A background section that has already started cannot be preempted, so an
interactive request waits at most one export section.
"""

from __future__ import annotations

import asyncio
import time
from contextlib import asynccontextmanager
from typing import AsyncIterator


class SpeakScheduler:
    def __init__(self, holdoff: float = 0.4):
        self.holdoff = holdoff
        self._active = 0
        self._last_interactive = float("-inf")
        self._loop: asyncio.AbstractEventLoop | None = None
        self._changed: asyncio.Event | None = None
        self._background_lock: asyncio.Lock | None = None

    def _primitives(self) -> tuple[asyncio.Event, asyncio.Lock]:
        # Created per event loop: each TestClient (and each uvicorn run) has its own.
        loop = asyncio.get_running_loop()
        if self._loop is not loop:
            self._loop = loop
            self._changed = asyncio.Event()
            self._background_lock = asyncio.Lock()
        return self._changed, self._background_lock

    @asynccontextmanager
    async def interactive(self) -> AsyncIterator[None]:
        changed, _ = self._primitives()
        self._active += 1
        try:
            yield
        finally:
            self._active -= 1
            self._last_interactive = time.monotonic()
            changed.set()

    @asynccontextmanager
    async def background(self) -> AsyncIterator[None]:
        changed, lock = self._primitives()
        async with lock:
            while True:
                idle_for = time.monotonic() - self._last_interactive
                if self._active == 0 and idle_for >= self.holdoff:
                    break
                changed.clear()
                timeout = None if self._active else self.holdoff - idle_for
                try:
                    await asyncio.wait_for(changed.wait(), timeout)
                except asyncio.TimeoutError:
                    pass
            yield
