"""One-way changes to user state, in the order they shipped.

A release's EPOCH is `len(EPOCHS)` at the commit it was built from. Release CI
reads `CURRENT` and stamps it into that release's `releases.json` entry
(scripts/merge_releases_index.py). The in-app rollback compares a target
release's epoch against the highest epoch this machine has ever run, and warns
about every change in between: an older build may not read state those changes
rewrote. Nothing migrates backwards.

ADD A LINE here, in the PR that adds the migration, when a change rewrites
user state an older build cannot read: a moved folder, a new layout or schema,
a renamed key with no fallback. A purely additive change (a new file or key
older code ignores) needs none. Lines are only ever appended, never reordered
or removed: an entry's position is its epoch. The title is shown to the user
in the rollback warning, so it says what changed for them.

A new migration should also call `backup(id, paths)` before it rewrites
anything. Nothing restores those archives yet; they are there so a bad
migration's input is not lost.

Stdlib only at module level: release CI loads this file with runpy, without
installing the package.
"""
from __future__ import annotations

import logging
import os
import tarfile
import time

from fused_render import _platform

logger = logging.getLogger(__name__)

# (id, what changed, in the user's words). The first thirteen were backfilled
# on 2026-12-08 from the migrations that already existed (first shipped in
# 0.4.25 … 0.8.0); every release offered for rollback is newer than all of
# them, so they never appear in a warning, but the list starts complete.
EPOCHS: list[tuple[str, str]] = [
    ("workspace-home", "Your workspace moved from ~/Documents/Fused to ~/Fused"),
    ("local-monorepo", "App history moved into one shared repository"),
    ("queue-held-answers", "Parked answers moved into the task queue"),
    ("bots-layout-v2", "Bot data was reorganised"),
    ("legacy-mounts-cleanup", "Old cloud drive mounts were removed"),
    ("home-layout-v5", "The Home layout format changed"),
    ("apps-root", "Apps moved from local/ to app/"),
    ("browser-state-to-server", "Read and dismissed markers moved from the browser into the app"),
    ("bot-trusted-apps", "Bot app approvals became trusted apps"),
    ("contrib-v3", "Sharing and sync state use a new format"),
    ("bots-store-v3", "Bots use a new storage format"),
    ("canvas-user-layout", "Canvas clones moved under a user/ folder"),
    ("experts-rename", "Specialists were renamed to experts"),
    ("envs-custom", "An on-prem Fused set at the top of ~/.fused/settings.toml "
                    "moved into its [envs.custom] table"),
]

CURRENT = len(EPOCHS)

_STATE_NAME = "state-epoch.json"


def _state_path() -> str:
    from fused_render.shell import storage

    return os.path.join(storage.home_dir(), _STATE_NAME)


def _read_state() -> dict:
    from fused_render.shell import storage

    data = storage.read_json(_state_path())
    if not isinstance(data, dict):
        return {}
    high = data.get("high")
    titles = data.get("titles")
    if not isinstance(high, int) or not isinstance(titles, list):
        return {}
    return {"high": high, "titles": [str(t) for t in titles]}


def record_run() -> None:
    """Remember the highest epoch this machine has run, with the titles of
    every change up to it. The titles are kept because an older build rolled
    back to does not know the changes that came after it, and still has to
    name them when asked to roll back further. Best-effort; never raises."""
    try:
        state = _read_state()
        if state.get("high", -1) >= CURRENT:
            return
        from fused_render.shell import storage

        storage.write_json(_state_path(), {
            "high": CURRENT,
            "titles": [title for _id, title in EPOCHS],
        })
    except Exception:  # noqa: BLE001 - bookkeeping must never fail a boot
        logger.warning("state epochs: could not record the high-water mark", exc_info=True)


def high_water() -> tuple[int, list[str]]:
    """The highest epoch ever run here and the titles up to it (this build's
    own list when nothing was recorded, or when it knows more)."""
    state = _read_state()
    if state.get("high", -1) >= CURRENT and len(state["titles"]) >= state["high"]:
        return state["high"], state["titles"]
    return CURRENT, [title for _id, title in EPOCHS]


def crossed(target_epoch: int) -> list[str]:
    """Titles of the changes a build at `target_epoch` predates."""
    high, titles = high_water()
    if target_epoch >= high:
        return []
    return titles[max(target_epoch, 0):high]


def backup(epoch_id: str, paths: list[str]) -> str | None:
    """Archive `paths` (files or folders that exist) into
    `<home>/backups/migrations/<id>-<timestamp>.tar.gz` before a migration
    rewrites them. Returns the archive path, or None when there was nothing
    to keep or it failed. Never raises: a failed backup is logged and the
    migration goes on, exactly as it did before backups existed."""
    present = [p for p in paths if os.path.lexists(p)]
    if not present:
        return None
    try:
        from fused_render.shell import storage

        folder = os.path.join(storage.home_dir(), "backups", "migrations")
        os.makedirs(folder, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        target = os.path.join(folder, f"{epoch_id}-{stamp}.tar.gz")
        partial = target + ".partial"
        with tarfile.open(partial, "w:gz") as archive:
            for path in present:
                archive.add(path, arcname=os.path.abspath(path).lstrip(os.sep),
                            recursive=True)
        _platform.replace(partial, target)
        logger.info("state epochs: backed up %s for %s to %s",
                    ", ".join(present), epoch_id, target)
        return target
    except Exception:  # noqa: BLE001 - a backup never blocks its migration
        logger.warning("state epochs: backup for %s failed", epoch_id, exc_info=True)
        try:
            os.unlink(partial)  # type: ignore[possibly-undefined]
        except Exception:  # noqa: BLE001
            pass
        return None
