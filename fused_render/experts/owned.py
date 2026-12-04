"""Experts an app owns (docs/experts.md): an app's entry page names an expert by id in a
`<meta name="fused-app-expert">` line; publishing the app writes that expert as one packed `.fusedexpert` file into
the app folder, and installing, updating or opening the app elsewhere applies it.

The expert is an ordinary one in the experts root; only `Expert.app` (the owning app's `fused-app-id`) ties it to
the app. Identity:

- The **declared id** is the expert's id on the author's Mac: the meta line's content and the packed file's
  `origin.expert_id`. Declared ids and packed files are app content, so untrusted: lineage alone never picks an
  expert for an app. The expert an app has for a declared id is `local(app id, declared id)`: one whose `.app` is
  that app AND whose id or recorded lineage (`.expert/origin.json` `expert_id`) is the declared id. Another expert
  of the same lineage here is the user's or another app's, and is never touched or claimed.
- The **source Mac** for a declared id is the one where `local()` IS the declared id. There the live expert always
  wins: a packed file is never applied onto it.
- **The home folder.** Every owned expert records the one app folder it belongs to (`.expert/origin.json`
  `app_dir`, a realpath; `applied_from` is an earlier build's name for it, read as a fallback): `link` records it on
  the author's Mac, `apply` on a Mac that installed it. `home_of` and `is_home` are the only way anything asks which
  folder that is, and every operation keys on them: `pack` writes only from the home, `apply` updates only from it,
  a deleted source leaves its home (`unship_deleted`), an uninstall forgets only the experts whose home it is
  (`forget_app`), the install page probes against it, and a task reaches only the expert of its own folder
  (`belongs`). A recorded folder that is gone, or that no longer names the app id and the expert, is no home; the
  next folder that names them and calls `link`, `apply` or `pack` adopts it (a moved app). An expert with no record
  adopts the first such caller; a source falls back once to its `folder` when that folder is its app. A Try copy
  never adopts.
- `apply` records the sha of the packed file it last applied (`origin.json` `applied_sha`), so opening an app whose
  file has not changed costs one hash.
- At most `MAX_APPLIED` declared experts that have a packed file are applied per app, in page order; the install
  page discloses the same set (`appfile.packed_experts`).
- **Tombstones** (`<experts root>/.state/owned.json`, `{"deleted": {<id>: [{"app", "at", "dir", "source"}]}}`):
  deleting an expert an app owns (`store.delete`) records its ids against that app and its home (one entry per app:
  a forked copy of an app carries the same declared id under another app id, and deleting its expert must not lift
  the original's tombstone), so the app's packed file does not install it again on the next open. Both its own id
  and its lineage are recorded, since either may be what the app declares. A tombstone counts only for that app and
  only while it has no expert for the id; `restore` lifts it, and `forget_app` (the uninstall of its home), a fresh
  `link` and `unlink` clear it. Deleting the SOURCE also takes it out of its home (`unship_deleted`), so a deleted
  expert stops travelling with the app, and its row keeps `source: true` after a restore lifts it: a packed file
  left in that app never installs a copy over the author's own lineage on this Mac.

Every write of an app's expert for one declared id (`link`, `apply`, `pack`) holds that id's lock, so two apps
opened at once, or an install racing an open, never install twice.
"""
from __future__ import annotations

import hashlib
import logging
import os
import re
import shutil
import stat
import tempfile
import threading
import time

from fused_render.experts import expertfile, paths, store
from fused_render.experts import home as hm

log = logging.getLogger(__name__)

META = "fused-app-expert"
#: The head budget every reader of the entry page's meta lines scans (`app_id._META_SCAN_BYTES`).
_HEAD_BYTES = 4096
#: A packed file is hashed on every open of its app: bounded like an uploaded `.fusedexpert` (file_routes).
PACKED_MAX_BYTES = 8 * 1024 * 1024
#: How many declared experts with a packed file one app gets applied (in page order), and how many the install
#: page discloses for a `.fused` (`appfile.packed_experts`): one number, so the page names exactly what installs.
MAX_APPLIED = 8
TOMBSTONES = "owned.json"
#: The key in an expert's `origin.json` naming its home app folder, and the name an earlier build wrote.
HOME_KEY = "app_dir"
_OLD_HOME_KEY = "applied_from"
#: How long deleting a source waits for its id's lock (and the page lock) before it leaves the meta line: the
#: packed file goes either way, and a delete never stalls on a pack or a link.
UNSHIP_WAIT_S = 0.5

# The tag that names us, then `content` out of THAT tag (app_id's two steps). The name must END there:
# `fused-app-experts` is not this tag.
_TAG_B = re.compile(rb"<meta\s[^>]*name\s*=\s*(?:\"fused-app-expert\"|'fused-app-expert'|fused-app-expert(?=[\s/>]))"
                    rb"[^>]*>", re.IGNORECASE)
_TAG_T = re.compile(_TAG_B.pattern.decode(), re.IGNORECASE)
_CONTENT_B = re.compile(rb"content\s*=\s*[\"']([^\"']*)[\"']", re.IGNORECASE)
# What removing a tag also takes: the line break and indent before it, so an insert then a remove is a no-op.
_LEAD = re.compile(r"(?:\r?\n)[ \t]*\Z")


class Refused(ValueError):
    """Why the link cannot be made; the message is the sentence the route or tool answers."""


_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()
_PAGE_LOCK = threading.Lock()  # one entry page edit at a time (link/unlink of two ids into one page)
_TOMB_LOCK = threading.Lock()


def _lock(declared_id: str) -> threading.Lock:
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(declared_id, threading.Lock())


def _on() -> bool:
    from fused_render.shell.prefs import experts_enabled

    return bool(experts_enabled())


def _norm(app_dir: str) -> str:
    return os.path.normpath(os.path.abspath(os.path.expanduser(str(app_dir or ""))))


def _entry(app_dir: str) -> str | None:
    from fused_render import app_listing

    try:
        return app_listing.app_entry(app_dir) if app_dir and os.path.isdir(app_dir) else None
    except OSError:
        return None


def packed_name(declared_id: str) -> str:
    return f"expert-{declared_id}.fusedexpert"


def _valid(declared_id: object) -> str:
    """`declared_id` when it is a well-formed id (one path segment, no dot-name), else Refused: it is joined into
    a file name in the app folder."""
    if not isinstance(declared_id, str) or not expertfile._ID_RE.fullmatch(declared_id):
        raise Refused("That is not an expert id")
    return declared_id


def _packed_path(app_dir: str, declared_id: str) -> str:
    return os.path.join(app_dir, packed_name(_valid(declared_id)))


def _has_packed(app_dir: str, declared_id: str) -> bool:
    return os.path.lexists(_packed_path(app_dir, declared_id))


def applied_ids(ids: list[str], has_packed) -> list[str]:
    """The declared ids an app gets applied: those with a packed file (`has_packed(id)`), in page order, at most
    `MAX_APPLIED`. Filtered first, then capped, so a declared id with no file never takes a place."""
    return [d for d in ids if has_packed(d)][:MAX_APPLIED]


# The last apply error per (realpath app folder, declared id): what `resolve` says instead of `pending` when the
# packed file is there but did not install (`error`, a sentence). An install that made a new expert and had to
# take it back also records the packed file's sha (`sha`) and its own words (`raw`): that file is not tried again
# until it changes or the user restores, so a failure that repeats never makes and trashes a new home on every
# open. Process memory only: the next apply (an open) records it again.
_ERRORS: dict[tuple[str, str], dict] = {}
_ERRORS_LOCK = threading.Lock()


def _err_key(app_dir: str, declared_id: str) -> tuple[str, str]:
    return os.path.realpath(app_dir), declared_id


def _error_of(app_dir: str, declared_id: str) -> str | None:
    with _ERRORS_LOCK:
        rec = _ERRORS.get(_err_key(app_dir, declared_id))
    return rec["error"] if rec else None


def _failed(app_dir: str, declared_id: str) -> dict | None:
    """`{sha, raw}` of the packed file whose install was taken back in `app_dir`, else None."""
    with _ERRORS_LOCK:
        rec = _ERRORS.get(_err_key(app_dir, declared_id))
    return {"sha": rec["sha"], "raw": rec["raw"]} if rec and rec.get("sha") else None


def _error_set(app_dir: str, declared_id: str, error: str | None, *, sha: str | None = None,
               raw: str | None = None) -> None:
    with _ERRORS_LOCK:
        if error:
            _ERRORS[_err_key(app_dir, declared_id)] = {"error": error, "sha": sha, "raw": raw}
        else:
            _ERRORS.pop(_err_key(app_dir, declared_id), None)


#: Why a packed file is not installed on the Mac where its source was made and then deleted (a restored row).
SOURCE_DELETED = ("This expert was made on this Mac and deleted here, so the app's packed file does not bring it "
                  "back as a copy.")


def _sentence(text: str) -> str:
    """`text` (an apply row's error, a lower-case fragment) as the sentence a page shows."""
    t = " ".join(str(text or "").split()).rstrip(".")
    return f"The app's expert could not be installed: {t}." if t else "The app's expert could not be installed."


# ------------------------------------------------------------- the meta line ---
def _ids_in(head: bytes) -> list[str]:
    out: list[str] = []
    for tag in _TAG_B.finditer(head[:_HEAD_BYTES]):
        m = _CONTENT_B.search(tag.group(0))
        value = m.group(1).decode("utf-8", "ignore").strip() if m else ""
        if expertfile._ID_RE.fullmatch(value) and value not in out:
            out.append(value)
    return out


def declared(app_dir: str) -> list[str]:
    """The ids the app's entry page names in `<meta name="fused-app-expert">` lines within its 4 KiB head, in
    order, deduped, each a well-formed id; [] when the folder has no entry page. Never raises."""
    entry = _entry(_norm(app_dir))
    if not entry:
        return []
    try:
        with open(entry, "rb") as fh:
            return _ids_in(fh.read(_HEAD_BYTES))
    except OSError:
        return []


def app_id_of(app_dir: str) -> str | None:
    """The app's `fused-app-id`, None when it has no entry page or the page declares none."""
    from fused_render import app_id

    entry = _entry(_norm(app_dir))
    return app_id.app_id(entry) if entry else None


def _same_markers(old: str, new: str) -> bool:
    """`new` still reads, within the head budget, as the app `old` did: the `fused-app` marker and the app id.
    A meta line pushed in must never push those out of the bytes their readers scan."""
    from fused_render import app_id, app_listing

    return (app_listing.text_has_fused_meta(new) == app_listing.text_has_fused_meta(old)
            and app_id.id_from_text(new) == app_id.id_from_text(old))


def _rewrite(entry: str, text: str, updated: str) -> None:
    """Write `updated` over the entry page in place (as `app_id.stamp_entry` does), and put `text` back when the
    page does not read back as written. Raises Refused."""
    try:
        with open(entry, "w", encoding="utf-8", newline="") as fh:
            fh.write(updated)
        with open(entry, "r", encoding="utf-8", newline="") as fh:
            if fh.read() == updated:
                return
        with open(entry, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
    except (OSError, UnicodeError) as e:
        raise Refused(f"Could not write the app's entry page: {e}") from None
    raise Refused("The app's entry page did not keep the change")


def _insert(entry: str, declared_id: str) -> bool:
    """Add the meta line for `declared_id` after the page's last expert line, else after its `fused-app-id` tag
    (else the anchors `app_id` stamps after). False when the page already names it (nothing is written).
    Raises Refused."""
    from fused_render import app_id

    try:
        with open(entry, "r", encoding="utf-8", newline="") as fh:
            text = fh.read()
    except (OSError, UnicodeError) as e:
        raise Refused(f"Could not read the app's entry page: {e}") from None
    if declared_id in _ids_in(text.encode("utf-8", "ignore")):
        return False
    head = text[:_HEAD_BYTES]
    at = None
    tags = list(_TAG_T.finditer(head))
    if tags:
        at = tags[-1].end()
    else:
        for anchor in (app_id._TAG_TEXT_RE, *app_id._ANCHORS):
            m = anchor.search(head)
            if m:
                at = m.end()
                break
    if at is None:
        raise Refused("The app's entry page has no <head> to name its expert in")
    nl = "\r\n" if "\r\n" in head else "\n"
    updated = text[:at] + f'{nl}<meta name="{META}" content="{declared_id}" />' + text[at:]
    if declared_id not in _ids_in(updated.encode("utf-8", "ignore")) or not _same_markers(text, updated):
        raise Refused("The app's entry page head is too long to name another expert; move its other tags lower")
    _rewrite(entry, text, updated)
    return True


def _remove(entry: str, declared_id: str) -> bool:
    """Take every meta line naming `declared_id` out of the page (each with the line break before it). False when
    the page names none (nothing is written). Raises Refused."""
    try:
        with open(entry, "r", encoding="utf-8", newline="") as fh:
            text = fh.read()
    except (OSError, UnicodeError) as e:
        raise Refused(f"Could not read the app's entry page: {e}") from None
    cut: list[tuple[int, int]] = []
    for tag in _TAG_T.finditer(text[:_HEAD_BYTES]):
        m = _CONTENT_B.search(tag.group(0).encode("utf-8", "ignore"))
        if not m or m.group(1).decode("utf-8", "ignore").strip() != declared_id:
            continue
        lead = _LEAD.search(text, 0, tag.start())
        cut.append((lead.start() if lead else tag.start(), tag.end()))
    if not cut:
        return False
    updated = text
    for start, end in reversed(cut):
        updated = updated[:start] + updated[end:]
    if not _same_markers(text, updated):
        raise Refused("Could not take the expert out of the app's entry page")
    _rewrite(entry, text, updated)
    return True


# ------------------------------------------------------------ who is whose ---
def _lineage(s: store.Expert) -> str | None:
    v = expertfile._origin(s.home).get("expert_id")
    return v if isinstance(v, str) and v else None


def local(app_id: str, declared_id: str) -> store.Expert | None:
    """The expert app `app_id` has for `declared_id`: owned by that app (`.app`) and either that id itself (the
    source) or installed from that lineage. None for no app id."""
    if not app_id or not declared_id:
        return None
    mine = [s for s in store.all() if s.app == app_id]
    return (next((s for s in mine if s.id == declared_id), None)
            or next((s for s in mine if _lineage(s) == declared_id), None))


def owned_by(app_id: str) -> list[store.Expert]:
    return [s for s in store.all() if app_id and s.app == app_id]


# ---------------------------------------------------------- the home folder ---
def _same_folder(a: str | None, b: str | None) -> bool:
    """Whether `a` and `b` name one folder: `os.path.samefile` when both exist (macOS spells one folder with other
    cases, and `/var` is `/private/var`), else their normcased realpaths. Never raw string equality."""
    if not a or not b:
        return False
    try:
        if os.path.exists(a) and os.path.exists(b):
            return os.path.samefile(a, b)
    except OSError:
        pass
    return os.path.normcase(os.path.realpath(a)) == os.path.normcase(os.path.realpath(b))


def _recorded(origin: dict) -> str | None:
    """The home folder an `origin.json` names (`app_dir`, else the older `applied_from`), unchecked."""
    for key in (HOME_KEY, _OLD_HOME_KEY):
        v = origin.get(key)
        if isinstance(v, str) and v:
            return v
    return None


def _copy(origin: dict) -> bool:
    """An installed copy, not a source: apply records the sha of the packed file a copy came from, and never
    applies onto a source (`link` drops the sha when an expert becomes one)."""
    return bool(origin.get("applied_sha"))


def _declares(folder: str | None, s: store.Expert) -> bool:
    """`folder` is an app with `s`'s app id whose page names `s` (its own id, or the lineage it was installed
    from). Never raises: an unreadable folder declares nothing."""
    try:
        if not folder or not s.app or not os.path.isdir(folder) or app_id_of(folder) != s.app:
            return False
        names = declared(folder)
        lineage = _lineage(s)
        return s.id in names or (lineage is not None and lineage in names)
    except Exception:  # noqa: BLE001
        return False


def _home(s: store.Expert) -> tuple[str | None, dict]:
    """`(home, origin)`: the folder `s` belongs to, None when it has none, and its origin read once."""
    origin = expertfile._origin(s.home) if s.app else {}
    if not s.app:
        return None, origin
    rec = _recorded(origin)
    if rec is not None:
        return (rec if _declares(rec, s) else None), origin
    # No record (an expert from before the record): a source's folder, when that folder is its app.
    if s.folder and not _copy(origin) and _declares(s.folder, s):
        return s.folder, origin
    return None, origin


def home_of(s: store.Expert) -> str | None:
    """The app folder `s` belongs to: the one it recorded while that folder still names its app id and the expert,
    else (no record) a source's `folder` when that is its app; None when it has no home (not an app's, or its home
    is gone or no longer names it)."""
    return _home(s)[0]


def is_home(s: store.Expert, app_dir: str) -> bool:
    """Whether `app_dir` is `s`'s home folder (`home_of`, compared by `_same_folder`)."""
    h = home_of(s)
    return h is not None and _same_folder(h, app_dir)


def belongs(s: store.Expert, app_dir: str) -> bool:
    """Whether `s` is the app at `app_dir`'s to act on: `app_dir` is its home, or it has none and `app_dir` would
    adopt it (the folder names it and is not a Try copy). Read-only: what `_claim` would answer, without the write."""
    h = home_of(s)
    if h is not None:
        return _same_folder(h, app_dir)
    return _declares(app_dir, s) and not _in_try_copy(app_dir)


def _record_home(s: store.Expert, app_dir: str, *, source: bool = False) -> None:
    """Record `app_dir` as `s`'s home (`app_dir`, the older key dropped). `source`: `s` is its app's original now,
    so a sha recorded while it was an installed copy goes. Raises OSError."""
    origin = expertfile._origin(s.home)
    origin.pop(_OLD_HOME_KEY, None)
    if source:
        origin.pop("applied_sha", None)
    origin[HOME_KEY] = os.path.realpath(app_dir)
    hm.write_json(expertfile._origin_path(s.home), origin)


def _claim(s: store.Expert, app_dir: str) -> bool:
    """`is_home(s, app_dir)`, adopting `app_dir` when `s` has no home and the folder may adopt it (`belongs`). The
    caller holds the declared id's lock. Writes only when the record changes. Raises OSError."""
    h, origin = _home(s)
    if h is not None:
        if not _same_folder(h, app_dir):
            return False
        if not origin.get(HOME_KEY):
            _record_home(s, h)  # the older key, or a source's folder: recorded under the one key from now on
        return True
    if not _declares(app_dir, s) or _in_try_copy(app_dir):
        return False
    _record_home(s, app_dir)
    log.info("owned experts: %s adopted by %s", s.id, app_dir)
    return True


def _declared_of(s: store.Expert) -> str:
    """The id `s`'s app declares it under: its lineage for an installed copy, else its own id."""
    lineage = _lineage(s)
    return lineage if lineage and _copy(expertfile._origin(s.home)) else s.id


def homed_in(app_dir: str, app_id: str | None = None) -> list[store.Expert]:
    """The experts whose home is the app folder `app_dir` (of app `app_id` when given): what uninstalling it acts
    on. While the folder is an app: those it is home to or would adopt (`belongs`). Once it is gone, or only a
    husk is left: those whose recorded folder (or, with no record, a source's `folder`) is `app_dir`."""
    live = _entry(_norm(app_dir)) is not None
    out = []
    for s in store.all():
        if not s.app or (app_id and s.app != app_id):
            continue
        if live:
            if belongs(s, app_dir):
                out.append(s)
            continue
        origin = expertfile._origin(s.home)
        rec = _recorded(origin) or (s.folder if not _copy(origin) else None)
        if _same_folder(rec, app_dir):
            out.append(s)
    return out


def adopt_homes(app_dir: str) -> None:
    """Record `app_dir` as the home of every expert it would adopt (`homed_in` while it is an app), before an
    uninstall removes it, so `forget_app` finds them by their record once it is gone. Never raises."""
    try:
        for s in homed_in(app_dir):
            try:
                with _lock(_declared_of(s)):
                    _claim(s, app_dir)
            except Exception:  # noqa: BLE001
                log.warning("owned experts: %s not adopted by %s", s.id, app_dir, exc_info=True)
    except Exception:  # noqa: BLE001
        log.warning("owned experts: homes in %s not recorded", app_dir, exc_info=True)


# -------------------------------------------------------------- tombstones ---
def _tomb_path() -> str:
    return os.path.join(paths.state_root(), TOMBSTONES)


def _tombs() -> dict[str, list[dict]]:
    """`{id: [{app, at, dir?, source?, lifted?}]}`; an entry of the one-app shape (`{app, at}`) reads as a list of
    one. A `lifted` row is a restored source's: no tombstone any more, only the record that the source lived here."""
    d = hm.read_json(_tomb_path(), None)
    deleted = d.get("deleted") if isinstance(d, dict) else None
    out: dict[str, list[dict]] = {}
    for k, v in (deleted.items() if isinstance(deleted, dict) else ()):
        rows = [v] if isinstance(v, dict) else v if isinstance(v, list) else []
        rows = [r for r in rows if isinstance(r, dict) and isinstance(r.get("app"), str)]
        if rows:
            out[k] = rows
    return out


def _tombs_write(deleted: dict) -> None:
    hm.write_json(_tomb_path(), {"deleted": deleted})


def remember_deleted(s: store.Expert) -> str | None:
    """Record that the user deleted `s`, an expert an app owns (`store.delete` calls this before the home moves),
    under its own id and its lineage: whichever the app declares, its packed file must not bring it back. Each row
    names the expert's home (`dir`), and the row of a source's own id says so (`source`). Answers the home a
    deleted SOURCE leaves (`unship_deleted` takes it out there after the move), else None. Never raises: the delete
    goes on, and at worst the expert comes back on the app's next open."""
    if not s.app:
        return None
    home = None
    try:
        home, origin = _home(s)
        source = (s.id in declared(home)) if home else not _copy(origin)
        keys = {s.id, _lineage(s)} - {None}
        with _TOMB_LOCK:
            deleted = _tombs()
            for k in keys:
                row = {"app": s.app, "at": int(time.time()), "dir": os.path.realpath(home) if home else None}
                if source and k == s.id:
                    row["source"] = True
                deleted[k] = [r for r in deleted.get(k, []) if r["app"] != s.app] + [row]
            _tombs_write(deleted)
        return home if source else None
    except Exception:  # noqa: BLE001
        log.warning("owned experts: tombstone for %s not recorded", s.id, exc_info=True)
        return None


def _tomb_clear(ids, app: str | None = None, *, lift: bool = False) -> None:
    """Drop the tombstones of `ids` (only `app`'s when given). `lift` (a restore): a source's row stays, lifted,
    as the record that the source lived here. Never raises."""
    try:
        with _TOMB_LOCK:
            deleted = _tombs()
            changed = False
            for k in ids:
                rows = deleted.get(k)
                if not rows:
                    continue
                kept = []
                for r in rows:
                    if app is not None and r["app"] != app:
                        kept.append(r)
                    elif lift and r.get("source"):
                        kept.append({**r, "lifted": True})
                if kept != rows:
                    changed = True
                    if kept:
                        deleted[k] = kept
                    else:
                        deleted.pop(k)
            if changed:
                _tombs_write(deleted)
    except Exception:  # noqa: BLE001
        log.warning("owned experts: tombstones %s not cleared", ids, exc_info=True)


def _tombstoned_for(declared_id: str, app: str | None) -> bool:
    return bool(app) and any(r["app"] == app and not r.get("lifted") for r in _tombs().get(declared_id, []))


def _source_was_here(declared_id: str, app: str | None) -> bool:
    """The user deleted the SOURCE of `app`'s expert `declared_id` on this Mac (a row with `source`, lifted or
    not): a packed file of it never installs a copy here."""
    return bool(app) and any(r["app"] == app and r.get("source") for r in _tombs().get(declared_id, []))


def tombstoned(declared_id: str) -> bool:
    """Some app's tombstone names `declared_id` (apply and resolve ask per app: `_tombstoned_for`)."""
    return any(not r.get("lifted") for r in _tombs().get(declared_id, []))


# -------------------------------------------------------------- the author ---
def link(app_dir: str, expert_id: str) -> dict:
    """Make `expert_id` the app's own: the app gets an id if it has none (`app_id.ensure`), its entry page a meta
    line naming the expert (none added when the page already names it), the expert `.app`, its home = this folder
    (`_record_home`) and, when it has no folder, `folder` = the app (a folder it has stays). Idempotent. Raises
    Refused: no such expert, not an app, the page cannot take the line, the expert already belongs to another app,
    or another folder of this app is still its home. Answers `{ok, declared, app, app_dir, expert: {id, name}}`."""
    from fused_render import app_id as app_identity

    app_dir = _norm(app_dir)
    entry = _entry(app_dir)
    if not entry:
        raise Refused(f"{app_dir} is not an app: no page in it carries <meta name=\"fused-app\">")
    s = store.get(str(expert_id or ""))
    if s is None:
        raise Refused("There is no such expert")
    with _PAGE_LOCK:
        app = app_identity.ensure(entry, os.path.basename(app_dir))
        if not app:
            raise Refused("Could not give the app an id (its entry page could not be written)")
        if s.app and s.app != app:
            raise Refused(f"{s.name} already belongs to another app")
        # The page may already name it: by its own id, or by the lineage it was installed from (an app opened
        # on this Mac whose packed file made it). Otherwise the declared id is its own.
        names = declared(app_dir)
        d = next((x for x in names if s.app == app and (x == s.id or x == _lineage(s))), s.id)
        other = local(app, d)
        if other is not None and other.id != s.id:
            raise Refused(f"This app already has an expert for that id: {other.name}")
        if d not in names and len(names) >= MAX_APPLIED:
            # One more would never reach anyone: apply takes the first MAX_APPLIED.
            raise Refused(f"An app can own at most {MAX_APPLIED} experts")
        home = home_of(s) if s.app == app else None
        if home is not None and not _same_folder(home, app_dir):
            raise Refused(f"{s.name} already belongs to another copy of this app, in {home}. "
                          "Change it from there")
        inserted = _insert(entry, d)
        try:
            with _lock(d):
                fields = {}
                if s.app != app:
                    fields["app"] = app
                if not s.folder:
                    fields["folder"] = app_dir
                if fields:
                    s = store.update(s.id, **fields)
                _record_home(s, app_dir, source=d == s.id)
        except Exception:
            if inserted:
                try:
                    _remove(entry, d)
                except Refused:
                    log.warning("owned experts: meta line for %s left in %s", d, entry, exc_info=True)
            raise
    _tomb_clear({d, s.id}, app)
    return {"ok": True, "declared": d, "app": app, "app_dir": app_dir, "expert": {"id": s.id, "name": s.name}}


def unlink(app_dir: str, declared_id: str) -> None:
    """The app no longer owns the expert: its meta line and its packed file go, and the expert, when this Mac has
    it, keeps everything but `.app` and its home (it becomes the user's own). Raises Refused when the page cannot
    be written."""
    _valid(declared_id)
    app_dir = _norm(app_dir)
    entry = _entry(app_dir)
    app = app_id_of(app_dir)
    # Only from its home (or a folder that would adopt it), asked while the page still names it: unlinking a copy
    # of the app takes the line and the file out of that copy, and the expert stays its home's.
    was = local(app, declared_id) if app else None
    mine = was.id if was is not None and belongs(was, app_dir) else None
    if entry:
        with _PAGE_LOCK:
            _remove(entry, declared_id)
    with _lock(declared_id):
        s = local(app, declared_id) if app else None
        if s is not None and s.id == mine:
            store.update(s.id, app="")
            origin = expertfile._origin(s.home)
            if _recorded(origin) is not None:
                for key in (HOME_KEY, _OLD_HOME_KEY):
                    origin.pop(key, None)
                hm.write_json(expertfile._origin_path(s.home), origin)
        packed = _packed_path(app_dir, declared_id)
        if os.path.lexists(packed) and not os.path.isdir(packed):
            os.unlink(packed)
    _error_set(app_dir, declared_id, None)
    if app:
        _tomb_clear({declared_id}, app)


def _unlink_packed(app_dir: str, declared_id: str) -> None:
    """Remove the packed file of `declared_id` from `app_dir`. Never raises."""
    try:
        packed = _packed_path(app_dir, declared_id)
        if os.path.lexists(packed) and not os.path.isdir(packed):
            os.unlink(packed)
    except Exception:  # noqa: BLE001
        log.warning("owned experts: packed file of %s left in %s", declared_id, app_dir, exc_info=True)


def unship_deleted(s: store.Expert, home: str | None) -> None:
    """The user deleted `s`, the SOURCE of an app's expert (`store.delete`, after its home moved): its app stops
    carrying it. `home` is the expert's home folder, read before the move (`remember_deleted`; None: nothing to
    do). The packed file goes first, whatever happens to the meta line. The meta line goes only when the id's lock
    and the page lock are free within `UNSHIP_WAIT_S`: a delete never stalls on a pack or a link. A line left
    behind names an id with no packed file and a tombstone, which `resolve` reads as `removed` with `packed`
    false (the app no longer carries it). Never raises: the delete is done whatever this does."""
    if not home or not s.app:
        return
    try:
        folder = _norm(home)
        _unlink_packed(folder, s.id)
        lock = _lock(s.id)
        if not lock.acquire(timeout=UNSHIP_WAIT_S):
            log.warning("owned experts: meta line of deleted %s left in %s (busy)", s.id, folder)
        else:
            try:
                # A pack that held the lock may have written the file again meanwhile; none can from now on, since
                # the expert is gone.
                _unlink_packed(folder, s.id)
                entry = _entry(folder)
                if entry and _PAGE_LOCK.acquire(timeout=UNSHIP_WAIT_S):
                    try:
                        _remove(entry, s.id)
                    except Refused:
                        log.warning("owned experts: meta line of deleted %s left in %s", s.id, folder, exc_info=True)
                    finally:
                        _PAGE_LOCK.release()
                elif entry:
                    log.warning("owned experts: meta line of deleted %s left in %s (busy)", s.id, folder)
            finally:
                lock.release()
        _error_set(folder, s.id, None)
        log.info("owned experts: deleted source %s taken out of %s", s.id, folder)
    except Exception:  # noqa: BLE001
        log.warning("owned experts: could not take deleted %s out of its app", s.id, exc_info=True)


# ----------------------------------------------------------------- reading ---
def _packed_index(path: str) -> dict | None:
    try:
        st = os.lstat(path)
        if not stat.S_ISREG(st.st_mode) or st.st_size > PACKED_MAX_BYTES:
            return None
        return expertfile._index(path)
    except (OSError, ValueError):
        return None


def _summary(idx: dict) -> dict:
    """`{name, skills}` from a packed file's index (no member read)."""
    name = " ".join(str(idx.get("name") or "").split())[:store.NAME_MAX]
    skills = {str(f.get("path") or "").split("/")[1] for f in idx.get("files") or []
              if isinstance(f, dict) and str(f.get("path") or "").startswith("skills/")
              and len(str(f.get("path")).split("/")) >= 3}
    return {"name": name, "skills": len(skills)}


def _packed_summary(path: str) -> dict | None:
    """`{name, skills}` of a packed file, None when there is no readable one."""
    idx = _packed_index(path)
    return _summary(idx) if idx is not None else None


def _in_try_copy(app_dir: str) -> bool:
    """A Try copy (contrib/trycopy.py) never applies (`routers/apps._apply_owned_experts`): a file in it waits for
    nothing, so `resolve` must not call it pending."""
    try:
        from fused_render.contrib import trycopy

        p = os.path.normcase(os.path.realpath(app_dir))
        r = os.path.normcase(os.path.realpath(trycopy.try_root()))
        return p == r or p.startswith(r.rstrip(os.sep) + os.sep)
    except Exception:  # noqa: BLE001
        return False


def resolve(app_dir: str) -> list[dict]:
    """One row per declared id: `{declared, state, expert, name, source, packed, error}`.

    `state`: `off` (experts switched off), `ready` (this Mac has the app's expert; `expert` is its `fused.bots`
    roster row), `removed` (the user deleted it), `pending` (not here yet, and the app carries a readable packed
    file of that expert that apply has not failed on: the next apply installs it), `missing` (anything else).
    `source`: this Mac's expert IS the declared id (the author's) AND this folder is its home or would adopt it
    (`belongs`): the only place `pack` writes it. `packed`: the app folder holds a readable packed file whose
    lineage is the declared id. `error`: why a `missing` row with a file is not `pending`, a plain sentence (the
    source was deleted on this Mac, the last apply's failure, a file of another expert, an unreadable file, a place
    past `MAX_APPLIED`, a Try copy), else None. `name` is the expert's, else the packed file's, else None."""
    from fused_render.experts import appdoor

    app_dir = _norm(app_dir)
    ids = declared(app_dir)
    if not ids:
        return []
    on = _on()
    app = app_id_of(app_dir)
    active = set(applied_ids(ids, lambda d: _has_packed(app_dir, d)))
    trial = None
    rows = []
    for d in ids:
        s = local(app, d) if app else None
        path = _packed_path(app_dir, d)
        idx = _packed_index(path)
        packed = idx is not None and expertfile._package_id(idx) == d
        row = {"declared": d, "state": "missing", "expert": None,
               "name": _summary(idx)["name"] if packed else None,
               "source": s is not None and s.id == d and belongs(s, app_dir), "packed": packed, "error": None}
        if not on:
            rows.append({**row, "state": "off", "name": s.name if s else row["name"]})
            continue
        if s is not None:
            rows.append({**row, "state": "ready", "expert": appdoor.row(s), "name": s.name})
            continue
        if app and _tombstoned_for(d, app):
            rows.append({**row, "state": "removed"})
            continue
        error = None
        if idx is not None and not packed:
            error = "The app's packed expert file is a different expert than the one its page names."
        elif idx is None and os.path.lexists(path):
            error = "The app's packed expert file cannot be read."
        elif packed and not app:
            error = "The app has no fused-app-id, so its expert cannot be installed."
        elif packed and _source_was_here(d, app):
            error = SOURCE_DELETED
        elif packed and d not in active:
            error = f"The app names more than {MAX_APPLIED} experts; only the first {MAX_APPLIED} are installed."
        elif packed:
            trial = _in_try_copy(app_dir) if trial is None else trial
            if trial:
                error = "This is a Try copy of the app; its expert comes with the app once it is installed."
            else:
                error = _error_of(app_dir, d)
        rows.append({**row, "state": "pending" if packed and error is None else "missing", "error": error})
    return rows


# --------------------------------------------------------------------- pack ---
def _why_not(spec_id: str) -> str | None:
    """Why the expert must not travel in the app: the standalone export's checks (`package.plan`) minus memory,
    which a packed file never carries. A scan that could not finish refuses too."""
    from fused_render.experts import package

    p = package.plan(spec_id, memory=False)
    if p.get("text_problem"):
        return p["text_problem"]
    hits = [h for h in p.get("secrets") or [] if h.get("where") != "memory"]
    if hits:
        where = sorted({str(h.get("where") or "") for h in hits})
        if "scan" in where:
            return "the check for secrets could not finish"
        return "it may hold a secret (in " + ", ".join(where) + ")"
    return None


def _refusal(app_dir: str, d: str, name: str, why: str) -> dict:
    """A `refused` row. `stale`: an earlier packed file of it is still in the app folder and still travels (a
    refusal never deletes it), which `why` then says too."""
    stale = os.path.isfile(_packed_path(app_dir, d))
    if stale:
        why = why.rstrip(". ") + ". An earlier version of it still travels with the app"
    return {"id": d, "name": name, "why": why, "stale": stale}


def pack(app_dir: str) -> dict:
    """Write each declared expert whose SOURCE is this Mac into the app as its packed file, before the app leaves
    (export, publish, share). Source: `local()` is the declared id itself. Only from the expert's home folder
    (`_claim`, which adopts a folder that names it when its home is gone): a Try copy, a Community copy or a hand
    copy of the author's own app never gets a file written while the home stands. An installed copy never packs (a
    recipient's Export must not rewrite the author's file from their copy), and a declared id with no source here
    leaves its file alone. The file is rewritten only when its content differs (`package.write_to`), never carries
    memory, and names the declared id as its lineage. An expert that fails the export's checks (`_why_not`) is
    not packed: a file packed earlier stays as it was, and its `refused` row says so (`stale`).

    `{written: [paths], included: [{id, name, skills}], refused: [{id, name, why, stale}]}`: `included` is every
    packed file that travels with the app after this (written now or left as it was), minus the refused. Never
    raises."""
    from fused_render.experts import package

    out: dict = {"written": [], "included": [], "refused": []}
    try:
        app_dir = _norm(app_dir)
        ids = declared(app_dir)
        app = app_id_of(app_dir) if ids else None
        if not ids or not app or not _on():
            return out
        for d in ids:
            s = None
            try:
                with _lock(d):
                    s = local(app, d)
                    if s is None or s.id != d or not _claim(s, app_dir):
                        continue
                    why = _why_not(s.id)
                    if why:
                        out["refused"].append(_refusal(app_dir, d, s.name, why))
                        continue
                    written = package.write_to(s.id, _packed_path(app_dir, d), memory=False, origin_id=d)
                    if written:
                        out["written"].append(written)
            except Exception as e:  # noqa: BLE001 - one expert's failure never blocks the app's export
                log.warning("owned experts: could not pack %s into %s", d, app_dir, exc_info=True)
                out["refused"].append(_refusal(app_dir, d, s.name if s else d, str(e) or type(e).__name__))
        refused = {r["id"] for r in out["refused"]}
        for d in ids:
            summary = None if d in refused else _packed_summary(_packed_path(app_dir, d))
            if summary:
                out["included"].append({"id": d, **summary})
    except Exception:  # noqa: BLE001
        log.warning("owned experts: pack failed for %s", app_dir, exc_info=True)
    return out


# -------------------------------------------------------------------- apply ---
def _row(d: str, state: str, **more) -> dict:
    return {"declared": d, "state": state, **more}


def _apply_one(app_dir: str, app: str, d: str) -> dict:
    path = _packed_path(app_dir, d)
    here = os.path.realpath(app_dir)
    with _lock(d):
        # Every check is made under the lock: a second caller for the same id finds what the first one did.
        s = local(app, d)
        if s is not None and s.id == d:
            # The source Mac: the live expert wins. A source with no home is adopted here (a moved app).
            try:
                _claim(s, app_dir)
            except OSError:
                log.warning("owned experts: home of %s not recorded", s.id, exc_info=True)
            return _row(d, "ready", id=s.id)
        if s is not None and not _claim(s, app_dir):
            # Another folder is its home: a copy of the app (or any folder claiming its id and the declared id)
            # never updates it from here.
            return _row(d, "ready", id=s.id)
        try:
            st = os.lstat(path)
        except OSError:
            return _row(d, "ready", id=s.id) if s else _row(d, "missing")
        if s is None and _tombstoned_for(d, app):
            return _row(d, "removed")
        if s is None and _source_was_here(d, app):
            return _row(d, "missing", error="it was made on this Mac and deleted here")
        if not stat.S_ISREG(st.st_mode) or st.st_size > PACKED_MAX_BYTES:
            return _row(d, "missing" if s is None else "ready",
                        error="the packed expert file is not a regular file of a sane size")
        scratch = tempfile.mkdtemp(prefix="fused-owned-expert-")
        try:
            # One read: the bytes hashed are the bytes installed, whatever replaces the file meanwhile.
            with open(path, "rb") as f:
                raw = f.read(PACKED_MAX_BYTES + 1)
            sha = hashlib.sha256(raw).hexdigest()
            if s is not None and expertfile._origin(s.home).get("applied_sha") == sha:
                return _row(d, "ready", id=s.id)
            failed = _failed(app_dir, d) if s is None else None
            if failed and failed["sha"] == sha:
                # This very file's install was taken back before: not again until it changes or the user restores.
                return _row(d, "missing", error=failed["raw"], _sha=sha)
            copy = os.path.join(scratch, os.path.basename(path))
            with open(copy, "wb") as f:
                f.write(raw)
            try:
                pkg = expertfile._package_id(expertfile._index(copy))
            except expertfile.ExpertFileError as e:
                return _row(d, "missing" if s is None else "ready", error=str(e))
            if pkg != d:
                return _row(d, "missing" if s is None else "ready",
                            error="the packed expert file is not the expert the app names")
            if s is None:
                return _install_new(copy, app, d, sha, here)
            try:
                expertfile.install(copy, memory=False, mode="update", target=s.id, force=False)
            except expertfile.Busy:
                return _row(d, "pending", id=s.id)  # the next open tries again; a turn is never stopped for it
            expertfile._origin_set(s.home, applied_sha=sha)
            return _row(d, "ready", id=s.id, updated=True)
        finally:
            shutil.rmtree(scratch, ignore_errors=True)


def _install_new(copy: str, app: str, d: str, sha: str, here: str) -> dict:
    """A new expert from the app's packed file, owned by the app from its first manifest, on the user's default
    agent, at home in the folder `here`. If what makes it findable again (`.app`, its lineage, `applied_sha`) did
    not land, it is removed: an expert `local()` cannot find would be installed again on every open. That rollback
    remembers the file's sha (`_sha`, kept by `apply` in the error record), so the same file is not installed and
    taken back again on the next open."""
    res = expertfile.install(copy, memory=True, mode="new", default_agent=True, app=app)
    new = store.get(res["id"])
    try:
        if new is None:
            raise OSError("the new expert is not there")
        expertfile._origin_set(new.home, applied_sha=sha, **{HOME_KEY: here})
        found = local(app, d)
        if found is None or found.id != new.id:
            raise OSError("the new expert's lineage was not recorded")
    except OSError as e:
        log.warning("owned experts: install of %s rolled back", d, exc_info=True)
        if new is not None:
            store.delete(new.id, tombstone=False)
        return _row(d, "missing", error=str(e), _sha=sha)  # `_sentence` says what failed
    log.info("owned experts: %s installed as %s for app %s", d, new.id, app)
    return _row(d, "ready", id=new.id, installed=True)


def apply(app_dir: str) -> list[dict]:
    """Bring this Mac's experts for the app in line with the packed files it carries: install the ones it has
    none for, update the ones whose file changed since it was applied. Per declared id with a packed file (the
    first `MAX_APPLIED` of them): switched off, or tombstoned: nothing. The source Mac: nothing but the adoption of
    a source with no home. No `local()`: a new expert (`expertfile.install`, the package's memory if any, the
    user's default agent), owned by the app and at home in this folder (`app_dir`); not on a Mac where the user
    deleted that expert's source, and not again for a file whose install was taken back. `local()` found: only when
    this folder is its home, or adopts it (`_claim`), is it touched: the file's sha is the one last applied,
    nothing; else an update of THAT expert (`force=False`: a busy expert is `pending` and the next open tries
    again). A packed file whose lineage is not the declared id is refused (`error`).

    Rows `{declared, state, id?, installed?, updated?, error?}`; each row's error (or none) is remembered for
    `resolve`. Never raises."""
    rows: list[dict] = []
    try:
        app_dir = _norm(app_dir)
        ids = declared(app_dir)
        if not ids or _in_try_copy(app_dir):
            # A Try copy never applies, whoever asks (an open, an install, a restore).
            return rows
        if not _on():
            return [_row(d, "off") for d in ids]
        app = app_id_of(app_dir)
        active = set(applied_ids(ids, lambda d: _has_packed(app_dir, d)))
        for d in ids:
            if not app:
                row = _row(d, "missing", error="the app has no id")
            elif d not in active and _has_packed(app_dir, d):
                s = local(app, d)
                row = _row(d, "ready", id=s.id) if s else _row(
                    d, "missing", error=f"the app names more than {MAX_APPLIED} experts")
            else:
                try:
                    row = _apply_one(app_dir, app, d)
                except Exception as e:  # noqa: BLE001 - one expert's failure never fails the app's open or install
                    log.warning("owned experts: could not apply %s in %s", d, app_dir, exc_info=True)
                    row = _row(d, "missing", error=str(e) or type(e).__name__)
            sha = row.pop("_sha", None)
            _error_set(app_dir, d, _sentence(row["error"]) if row.get("error") else None,
                       sha=sha, raw=row.get("error") if sha else None)
            rows.append(row)
    except Exception:  # noqa: BLE001
        log.warning("owned experts: apply failed for %s", app_dir, exc_info=True)
    return rows


_LATER: dict[str, bool] = {}  # app dir -> asked again while running
_LATER_LOCK = threading.Lock()


def apply_later(app_dir: str) -> None:
    """`apply` on a daemon thread. Per app folder at most one runs and one more is queued: a burst of opens is
    one apply, then one more that sees the last of them. Nothing touches the disk on the caller's thread."""
    if not app_dir:
        return
    key = _norm(app_dir)
    with _LATER_LOCK:
        if key in _LATER:
            _LATER[key] = True
            return
        _LATER[key] = False
    threading.Thread(target=_later, args=(key,), daemon=True, name="owned-experts-apply").start()


def _later(key: str) -> None:
    while True:
        try:
            apply(key)
        except Exception:  # noqa: BLE001 - apply never raises; a thread must not die loud regardless
            log.warning("owned experts: background apply failed for %s", key, exc_info=True)
        with _LATER_LOCK:
            if _LATER.get(key):
                _LATER[key] = False
                continue
            _LATER.pop(key, None)
            return


def restore(app_dir: str, declared_id: str) -> dict:
    """Bring back an expert the user deleted: lift the app's tombstone for it, then `apply`. Only an id the app
    declares (Refused otherwise). Answers its `resolve` row. When the deleted expert was the SOURCE (its tombstone
    row says `source`), nothing is applied: a copy is never installed over the author's own lineage on this Mac,
    and the row says so (`SOURCE_DELETED`)."""
    app_dir = _norm(app_dir)
    if declared_id not in declared(app_dir):
        raise Refused("This app does not name that expert")
    app = app_id_of(app_dir)
    source = bool(app) and _source_was_here(declared_id, app)
    if app:
        _tomb_clear({declared_id}, app, lift=True)
    _error_set(app_dir, declared_id, None)
    if not source:
        apply(app_dir)
    return next((r for r in resolve(app_dir) if r["declared"] == declared_id),
                {"declared": declared_id, "state": "missing", "expert": None, "name": None, "source": False,
                 "packed": False, "error": None})


def forget_app(app_id: str | None, *, remove: bool, app_dir: str | None = None) -> list[dict]:
    """The app is uninstalled: each expert whose home is its folder `app_dir` (`homed_in`: by the record once the
    folder is gone, so an uninstall that finds it already gone, or a retry, still finds them) is deleted
    (`remove`, with no tombstone: nothing is left to bring it back) or kept as the user's own (`.app` cleared). An
    expert of the same app id at home in another folder (a linked folder, a hand copy) is left alone. `app_id` may
    be None when the folder is gone and its id cannot be read. With no `app_dir`, every expert the app owns. The
    tombstones of that folder (and an older row that names no folder, of that app) go either way, so installing
    the app again later brings its experts again. `[{id, name, removed, error?}]`."""
    rows = []
    experts = owned_by(app_id) if app_dir is None else homed_in(app_dir, app_id)
    for s in experts:
        try:
            if remove:
                store.delete(s.id, tombstone=False)
            else:
                store.update(s.id, app="")
            rows.append({"id": s.id, "name": s.name, "removed": bool(remove)})
        except Exception as e:  # noqa: BLE001 - one expert must not stop the uninstall
            log.warning("owned experts: could not forget %s", s.id, exc_info=True)
            rows.append({"id": s.id, "name": s.name, "removed": False, "error": str(e) or type(e).__name__})

    def gone(r: dict) -> bool:
        if app_dir is None:
            return r["app"] == app_id
        folder = r.get("dir")
        if isinstance(folder, str) and folder:
            return _same_folder(folder, app_dir) and (not app_id or r["app"] == app_id)
        return bool(app_id) and r["app"] == app_id

    if app_id or app_dir:
        try:
            with _TOMB_LOCK:
                deleted = _tombs()
                kept = {k: [r for r in tombs if not gone(r)] for k, tombs in deleted.items()}
                kept = {k: tombs for k, tombs in kept.items() if tombs}
                if kept != deleted:
                    _tombs_write(kept)
        except Exception:  # noqa: BLE001
            log.warning("owned experts: tombstones of %s not cleared", app_id or app_dir, exc_info=True)
    return rows
