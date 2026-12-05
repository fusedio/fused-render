import io
import os
import stat
import tempfile
import zipfile
from pathlib import PurePath

from hypothesis import assume, given, strategies as st

from fused_render import zip_import

METHODS = st.sampled_from([zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED, zipfile.ZIP_BZIP2, zipfile.ZIP_LZMA])
KINDS = st.sampled_from(["file", "dir", "link"])
NAME = st.text("ab./\\", max_size=6)
ENTRIES = st.lists(st.tuples(NAME, st.binary(max_size=24), KINDS), max_size=5) | st.lists(
    st.tuples(NAME.map("a".__add__), st.binary(max_size=24), st.sampled_from(["file", "dir"])), max_size=5)


def _zip(entries, method):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", method) as zf:
        for name, data, kind in entries:
            info = zipfile.ZipInfo(name + "/" * (kind == "dir"))
            info.compress_type = method
            if kind == "link":
                info.external_attr = (stat.S_IFLNK | 0o777) << 16
            zf.writestr(info, b"" if kind == "dir" else data)
    return buf.getvalue()


def _path(name):
    return os.path.normpath(name.replace("\\", "/"))


def _extract(data, max_entries=99, max_entry_bytes=10**6, max_total_bytes=10**6):
    with tempfile.TemporaryDirectory() as box:
        stage = os.path.join(box, "in", "stage")
        try:
            out = zip_import.extract_to_staging(
                zipfile.ZipFile(io.BytesIO(data)), stage, max_entries=max_entries,
                max_entry_bytes=max_entry_bytes, max_total_bytes=max_total_bytes,
            )
        except (zip_import.ZipRejected, zip_import.ZipTooLarge, zipfile.BadZipFile) as exc:
            out = exc
        except OSError as exc:
            if not str(exc.filename).startswith(box):
                raise
            out = exc
        found = {}
        for d, _, names in os.walk(box):
            for n in names:
                with open(os.path.join(d, n), "rb") as f:
                    found[os.path.relpath(os.path.join(d, n), stage)] = f.read()
        return out, found, os.path.exists(stage)


@given(ENTRIES, METHODS, st.tuples(*[st.integers(-1, 1)] * 3))
def test_extraction_stays_in_the_stage_honours_the_caps_and_leaves_nothing_on_failure(entries, method, slack):
    named = [(zipfile.ZipInfo(n + "/" * (k == "dir")).filename, d, k) for n, d, k in entries]
    files = [(n, d) for n, d, k in named if k == "file" and not n.endswith("/")]
    sizes = [len(d) for _, d in files]
    need = (len(entries), max(sizes, default=0), sum(sizes))
    caps = [max(0, n + s) for n, s in zip(need, slack)]
    out, found, staged = _extract(_zip(entries, method), *caps)
    unsafe = any(k == "link" or (p := n.replace("\\", "/")).startswith("/") or ".." in p.split("/")
                 for n, _, k in named)
    dirs = {".", *(str(q) for n, _, _ in named for q in PurePath(_path(n) + "/x" * n.endswith("/")).parents)}
    fits = all(n <= c for n, c in zip(need, caps))
    assert isinstance(out, zip_import.ZipRejected) == (len(entries) > caps[0] or unsafe)
    assert isinstance(out, int) == (fits and not unsafe and all(_path(n) not in dirs for n, _ in files))
    assert all(k.split(os.sep)[0] != ".." for k in found)
    if isinstance(out, int):
        assert out == sum(sizes) and found == {_path(n): d for n, d in files}
    else:
        assert not staged and not found
    if isinstance(out, zip_import.ZipTooLarge):
        assert not fits


@given(st.lists(st.binary(max_size=300), min_size=1, max_size=3), METHODS,
       st.lists(st.tuples(st.integers(0, 2**12), st.integers(0, 255)), min_size=1, max_size=3))
def test_a_damaged_zip_fails_with_an_error_callers_handle_and_leaves_no_stage(blobs, method, damage):
    data = bytearray(_zip([(f"d/f{i}", b, "file") for i, b in enumerate(blobs)], method))
    for at, byte in damage:
        data[at % len(data)] = byte
    try:
        zipfile.ZipFile(io.BytesIO(bytes(data)))
    except Exception:
        assume(False)
    out, found, staged = _extract(bytes(data))
    assert isinstance(out, int) or not (staged or found)
