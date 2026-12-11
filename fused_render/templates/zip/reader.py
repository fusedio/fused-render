"""Reader backing zip/template.html. Inspects and extracts from a zip archive
(also .jar/.whl/.egg, which are zip under the hood) via stdlib zipfile.

Actions (``action`` param):
  - list         : every member as {path, size, compressed, modified, is_dir}.
  - preview      : extract ONE member to a temp dir and return its real path, so
                   the page can hand it to the app's normal template pipeline
                   (an inner .csv opens the csv viewer, a .png the image viewer…).
  - extract      : write ONE member next to the archive under <stem>/…, return
                   the destination.
  - extract_all  : write EVERY member next to the archive under <stem>/….

Every extraction is guarded against zip-slip (a member whose path escapes the
destination via .. or an absolute path is rejected).
"""
import hashlib
import os
import shutil
import tempfile
import zipfile
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "shared"))
try:
    import remote_cache  # noqa: E402  (stdlib-only shared helper, see templates/shared/)
except ModuleNotFoundError as exc:
    # An exported app ships this file without templates/shared/ (export.py
    # never bundles it). It has no server, so no remote cache either: keep the
    # plain temp-dir behaviour below. Any other import failure is a real bug.
    if exc.name != "remote_cache":
        raise
    remote_cache = None
try:
    # 0444 on POSIX; nothing on Windows, where a read-only file can be neither
    # removed nor replaced and the next preview has to swap this copy out.
    from platutil import make_readonly as _make_readonly  # noqa: E402
except ModuleNotFoundError as exc:
    if exc.name != "platutil":
        raise

    def _make_readonly(path):
        os.chmod(path, 0o444)


def _fmt_dt(date_time):
    """ZipInfo.date_time is a (Y, M, D, h, m, s) tuple; render it ISO-ish.
    Returns '' for the zip sentinel epoch (1980-00-00) some tools emit."""
    try:
        y, mo, d, h, mi, s = date_time
    except (TypeError, ValueError):
        return ""
    if y < 1980 or mo < 1 or d < 1:
        return ""
    return f"{y:04d}-{mo:02d}-{d:02d} {h:02d}:{mi:02d}:{s:02d}"


def _list_entries(zf):
    entries = []
    for info in zf.infolist():
        entries.append(
            {
                "path": info.filename,
                "size": info.file_size,
                "compressed": info.compress_size,
                "modified": _fmt_dt(info.date_time),
                "is_dir": info.is_dir(),
            }
        )
    return {"entries": entries}


def _getinfo(zf, entry):
    try:
        return zf.getinfo(entry)
    except KeyError:
        raise FileNotFoundError(f"no such entry in archive: {entry}")


def _within(root, target):
    """True if `target` is `root` itself or lives inside it — the zip-slip guard."""
    root = os.path.realpath(root)
    target = os.path.realpath(target)
    return target == root or target.startswith(root + os.sep)


def _extract_one(zf, info, dest_root, readonly=False):
    """Write one member under dest_root, preserving its in-archive relative path.
    Returns the written file's absolute path, or None for a directory member.
    Refuses any member whose resolved path would escape dest_root.

    `readonly` is the preview mode: the copy lands 0444 (a preview copy is a
    throwaway — an edit "saved" to it never reaches the archive, so the
    permission bit routes it through the app's read-only contract). It is
    written to a unique temp file and os.replace'd into place, so a stale
    read-only copy from an earlier preview is swapped out without an unlink
    window and a concurrent preview of the same member never observes a
    half-written or permission-flapping file. Plain extraction keeps the
    original open("wb") semantics — including failing loudly (EACCES) on a
    write-protected existing file rather than silently replacing it."""
    # ZIP names should use "/", but some tools emit "\"; normalize and split so
    # such members nest into real subdirectories (and so a leading "/" or empty
    # segment can't smuggle a path). getinfo/open still use the original info.
    rel = info.filename.replace("\\", "/")
    target = os.path.join(dest_root, *[p for p in rel.split("/") if p])
    if not _within(dest_root, target):
        raise ValueError(f"unsafe path in archive (path traversal): {info.filename!r}")
    if info.is_dir() or rel.endswith("/"):
        os.makedirs(target, exist_ok=True)
        return None
    os.makedirs(os.path.dirname(target) or dest_root, exist_ok=True)
    if not readonly:
        with zf.open(info) as src, open(target, "wb") as dst:
            shutil.copyfileobj(src, dst)
        return os.path.realpath(target)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(target) or dest_root)
    try:
        with zf.open(info) as src, os.fdopen(fd, "wb") as dst:
            shutil.copyfileobj(src, dst)
        _make_readonly(tmp)
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return os.path.realpath(target)


def _preview_root(file):
    """`(dir, remote)`: a stable per-archive dir for previews — the system temp
    dir, or the remote cache's guarded `.previews/` when the archive is a
    bucket download (templates/shared/remote_cache.py)."""
    if remote_cache is None:  # an exported app: see the import above
        key = hashlib.sha1(os.path.realpath(file).encode("utf-8")).hexdigest()[:16]
        root = os.path.join(tempfile.gettempdir(), "fused-render-zip", key)
        os.makedirs(root, exist_ok=True)
        return root, False
    return remote_cache.preview_root(file, "zip")


def _dest_root(file):
    """Persistent extract destination: a folder named after the archive, beside
    it (sample.zip -> <dir>/sample/)."""
    real = os.path.realpath(file)
    stem = os.path.splitext(os.path.basename(real))[0]
    return os.path.join(os.path.dirname(real), stem)


def _preview(zf, file, entry):
    info = _getinfo(zf, entry)
    if info.is_dir():
        return {"is_dir": True}
    root, remote = _preview_root(file)
    target = _extract_one(zf, info, root, readonly=True)
    return {"path": target, "size": info.file_size, "remote": remote}


def _extract(zf, file, entry):
    info = _getinfo(zf, entry)
    dest = _dest_root(file)
    os.makedirs(dest, exist_ok=True)
    target = _extract_one(zf, info, dest)
    return {"dest": dest, "path": target, "count": 0 if target is None else 1}


def _extract_all(zf, file):
    dest = _dest_root(file)
    os.makedirs(dest, exist_ok=True)
    count = 0
    for info in zf.infolist():
        if _extract_one(zf, info, dest) is not None:
            count += 1
    return {"dest": dest, "count": count}


def main(file: str, action: str = "list", entry: str = "") -> dict:
    with zipfile.ZipFile(file) as zf:
        if action == "list":
            return _list_entries(zf)
        if action == "preview":
            return _preview(zf, file, entry)
        if action == "extract":
            return _extract(zf, file, entry)
        if action == "extract_all":
            return _extract_all(zf, file)
        raise ValueError(f"unknown action: {action!r}")
