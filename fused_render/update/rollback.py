"""Rolling back to one of the last few releases: the release index, the
choice of versions, and the hold that keeps the updater from moving forward
again straight away.

Release CI keeps `releases.json` beside each platform's `latest.json`
(scripts/merge_releases_index.py): the newest few releases, each one the
same signed `version + sha256` manifest `latest.json` carries, plus the
`epoch` from fused_render/state_epochs.py and a date. Every entry is checked
against its own signature here, so the index file needs no signature of its
own. An entry with no epoch was never written by CI: it is skipped, which also
keeps out any release older than the rollback feature itself, a release
that does not honour the hold and would update itself again on the next quit.

The HOLD: after a rollback the updater treats every release up to the one
the user left as "not newer". The first release newer than that ends the hold,
and "Resume updates" ends it early. It lives in its own small file rather
than in prefs: it is updater state, not a setting anyone chooses.
"""
from __future__ import annotations

import json
import logging
import os

from fused_render import state_epochs
from fused_render.update import common

logger = logging.getLogger(__name__)

# How many releases below the running one are offered (owner, 2026-12-08:
# "the last 2-3 versions").
OPTIONS = 3
MAX_INDEX_BYTES = 256 * 1024
_HOLD_NAME = "update-hold.json"


def releases_url(manifest_url: str) -> str:
    """`releases.json` in the same folder as the platform's `latest.json`."""
    return manifest_url.rsplit("/", 1)[0] + "/releases.json"


def _valid_entry(entry) -> bool:
    return (isinstance(entry, dict)
            and all(isinstance(entry.get(k), str)
                    for k in ("version", "url", "sha256", "signature"))
            and isinstance(entry.get("epoch"), int)
            and not isinstance(entry.get("epoch"), bool))


def fetch_index(url: str, *, urlopen_fn=None) -> list[dict]:
    """Every well-formed, signature-checked entry of the release index."""
    opener = urlopen_fn or common.urlopen
    with opener(url, common.FETCH_TIMEOUT_S) as resp:
        raw = resp.read(MAX_INDEX_BYTES + 1)
    if len(raw) > MAX_INDEX_BYTES:
        raise ValueError("release index is too large")
    data = json.loads(raw)
    if not isinstance(data, dict) or data.get("schema") != 1 or not isinstance(
            data.get("releases"), list):
        raise ValueError("malformed release index")
    entries = []
    for entry in data["releases"]:
        if not _valid_entry(entry):
            continue
        try:
            common.verify_signature(entry["version"], entry["sha256"], entry["signature"])
            common.is_newer(entry["version"], "0")  # parses, or ValueError
        except ValueError:
            logger.warning("update: release index entry %r does not verify; skipped",
                           entry.get("version"))
            continue
        entries.append(entry)
    return entries


def _parts(version: str) -> tuple[int, ...]:
    return tuple(int(p) for p in version.split("."))


def options(entries: list[dict], running: str) -> list[dict]:
    """The OPTIONS releases directly below `running`, newest first, each
    with the changes it predates (`crossed`)."""
    try:
        below = [e for e in entries if common.is_newer(running, e["version"])]
    except ValueError:
        return []
    seen: set[str] = set()
    out = []
    for entry in sorted(below, key=lambda e: _parts(e["version"]), reverse=True):
        if entry["version"] in seen:
            continue
        seen.add(entry["version"])
        out.append({**entry, "crossed": state_epochs.crossed(entry["epoch"])})
        if len(out) == OPTIONS:
            break
    return out


# -- the hold -------------------------------------------------------------------

def _hold_path() -> str:
    from fused_render.shell import storage

    return os.path.join(storage.home_dir(), _HOLD_NAME)


def read_hold() -> str | None:
    """The version updates are held through, or None."""
    from fused_render.shell import storage

    data = storage.read_json(_hold_path())
    through = data.get("through") if isinstance(data, dict) else None
    return through if isinstance(through, str) else None


def set_hold(through: str) -> None:
    """Hold updates through `through`, or through the current hold if that
    is higher: a second rollback (77 -> 76 -> 75) must keep 77 held, not
    offer it again. Raises OSError when it cannot be written."""
    from fused_render.shell import storage

    current = read_hold()
    try:
        if current is not None and common.is_newer(current, through):
            through = current
    except ValueError:
        pass
    storage.write_json(_hold_path(), {"through": through})


def restore_hold(previous: str | None) -> None:
    """Put the hold back as it was before a rollback that did not finish."""
    from fused_render.shell import storage

    try:
        if previous is None:
            clear_hold()
        else:
            storage.write_json(_hold_path(), {"through": previous})
    except OSError:
        logger.warning("update: could not restore the update hold", exc_info=True)


def clear_hold() -> None:
    try:
        os.unlink(_hold_path())
    except FileNotFoundError:
        pass
    except OSError:
        logger.warning("update: could not remove the update hold", exc_info=True)


def held(version: str) -> bool:
    """Whether the hold keeps `version` from being offered. A version newer
    than the hold ends it (the file is removed) and is not held."""
    through = read_hold()
    if through is None:
        return False
    try:
        if common.is_newer(version, through):
            clear_hold()
            logger.info("update: v%s is newer than the held v%s; the hold is over",
                        version, through)
            return False
    except ValueError:
        return False
    return True
