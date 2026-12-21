"""The daily update's timer: one daemon thread, a tick every ten minutes while the app is open, starting each
expert's update once it is due (`update.due`). An expert that lives in folders has its places' learning runs
first (`place_learn.due`): what they send up to its inbox is there when its own update is asked about."""
from __future__ import annotations

import logging
import threading
import time

logger = logging.getLogger(__name__)

TICK_S = 600.0
_LOCK = threading.Lock()
_stop: threading.Event | None = None


def tick() -> None:
    from fused_render.experts import place_learn, store, update

    now = time.time()
    for spec in store.all():
        try:
            update.settle(spec)
            place_learn.settle(spec)
            if place_learn.learning(spec):
                continue  # its folders' runs are going; the update follows them
            # The folders' runs go one after the other in their own thread, and the update is asked about when
            # they end.
            if place_learn.start(spec, place_learn.due(spec, now), then=lambda spec=spec: place_learn._update(spec)):
                continue
            if update.due(spec, now):
                update.start(spec)
        except Exception:  # noqa: BLE001 — one expert's failure must not stop the others'
            logger.warning("experts: the update of %s failed to start", spec.name, exc_info=True)


def _loop(stop: threading.Event) -> None:
    while not stop.wait(TICK_S):
        tick()


def start() -> None:
    """Idempotent."""
    global _stop
    with _LOCK:
        if _stop is None:
            _stop = threading.Event()
            threading.Thread(target=_loop, args=(_stop,), daemon=True, name="experts-scheduler").start()


def stop() -> None:
    global _stop
    with _LOCK:
        if _stop is not None:
            _stop.set()
            _stop = None
