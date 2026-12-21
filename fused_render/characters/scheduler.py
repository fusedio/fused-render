"""The nightly cycle's timer: one daemon thread, a tick every ten minutes while the app is open, starting each
character's cycle once it is due (`learn.due`)."""
from __future__ import annotations

import logging
import threading
import time

logger = logging.getLogger(__name__)

TICK_S = 600.0
_LOCK = threading.Lock()
_stop: threading.Event | None = None


def tick() -> None:
    from fused_render.characters import learn, seed, store

    if not seed.on():
        return
    now = time.time()
    for c in store.all():
        try:
            learn.settle(c)
            if learn.due(c, now):
                learn.start(c)
        except Exception:  # noqa: BLE001 — one character's failure must not stop the others'
            logger.warning("characters: the nightly cycle of %s failed to start", c.name, exc_info=True)


def _loop(stop: threading.Event) -> None:
    while not stop.wait(TICK_S):
        tick()


def start() -> None:
    """Idempotent."""
    global _stop
    with _LOCK:
        if _stop is None:
            _stop = threading.Event()
            threading.Thread(target=_loop, args=(_stop,), daemon=True, name="characters-scheduler").start()


def stop() -> None:
    global _stop
    with _LOCK:
        if _stop is not None:
            _stop.set()
            _stop = None
