"""Windows paths through the HTTP API.

Two halves:

* **On any host**: the API boundary guard (server/path_guard.py) with Windows
  forced, `/api/fs/roots`, the canonical paths in `/api/config`, and the
  Windows folder-chooser backend with pywin32 stood in for.
* **On real Windows** (`skipif`; the `test-python-windows` CI job runs them):
  list, stat, write, raw and rename against real `tmp_path` paths spelled the
  ways a Windows user spells them: backslashes, a lower-case drive letter, the
  `\\\\?\\` prefix.

The app here is the fs routers alone, not `create_app`: these routes need no
shell bundle and no startup work.
"""
import os
import sys
import threading
import types

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from fused_render import paths
from fused_render.server import dirpicker, path_guard

HEADERS = {"X-Fused": "1"}
on_windows = pytest.mark.skipif(sys.platform != "win32", reason="needs a real Windows filesystem")


def _app(*, guard: bool | None):
    from fused_render.server import fs_mutate
    from fused_render.server.routers import fs_read

    app = FastAPI()
    app.include_router(fs_read.router)
    app.include_router(fs_mutate.router)
    path_guard.install(app, windows=guard)
    return app


@pytest.fixture
def guarded():
    """The fs API with the Windows guard installed, whatever the host is."""
    with TestClient(_app(guard=True)) as client:
        yield client


@pytest.fixture
def native():
    """The fs API as this host really serves it."""
    with TestClient(_app(guard=None)) as client:
        yield client


# ------------------------------------------------------------ the boundary


@pytest.mark.parametrize("bad", [
    "C:/Users/me/NUL", "C:\\x\\con.txt", "C:/x/a.txt:stream", "\\\\.\\PhysicalDrive0",
    "C:/x/COM1",
])
@pytest.mark.parametrize("route", ["/api/fs/stat", "/api/fs/list", "/api/fs/raw", "/api/fs/walk"])
def test_a_device_or_stream_path_is_refused_before_any_route_runs(guarded, route, bad):
    r = guarded.get(route, params={"path": bad})
    assert r.status_code == 400
    assert "path" in r.json()["error"]


def test_the_guard_reads_every_path_valued_parameter():
    assert path_guard.query_refusal(b"path=C%3A%2Fx%2FNUL")
    assert path_guard.query_refusal("base=C:/x/a:b&path=C:/ok")
    assert path_guard.query_refusal("q=NUL&name=con.txt") is None, "not path parameters"
    assert path_guard.query_refusal("path=C:/Users/me/a.py&hidden=1") is None
    assert path_guard.query_refusal("path=s3://bucket/a:b") is None, "a remote location"
    # Any URL is a location, not a Windows path: its ':' is no data stream.
    assert path_guard.query_refusal("src=https://example.com:8443/a.fused") is None
    assert path_guard.query_refusal(
        "src=fused-render%3A%2F%2Fopen%3Fgit%3Dhttps%3A%2F%2Fgithub.com%2Foctocat%2Fsandbox") is None
    assert path_guard.query_refusal("path=C://x/NUL"), "one letter before :// is a drive"
    assert path_guard.query_refusal("path=C://x/a.txt:stream")
    assert path_guard.query_refusal(b"") is None


def test_an_ordinary_path_reaches_the_route(guarded, tmp_path):
    (tmp_path / "a.txt").write_text("hi", encoding="utf-8")
    r = guarded.get("/api/fs/list", params={"path": str(tmp_path)})
    assert r.status_code == 200
    assert [e["name"] for e in r.json()["entries"]] == ["a.txt"]


def test_the_guard_is_not_installed_off_windows():
    app = FastAPI()
    assert path_guard.install(app, windows=False) is False
    assert path_guard.install(app, windows=True) is True


def test_mutations_refuse_device_paths_on_windows(monkeypatch, tmp_path):
    # The write side is asked in fs_mutate (bodies are not parsed by the guard).
    from fused_render.server import fs_mutate

    monkeypatch.setattr(fs_mutate, "_path_refusal",
                        lambda p: paths.refusal(p, windows=True))
    nul = str(tmp_path / "NUL")
    r = fs_mutate._fs_write({"path": nul, "content": "x"}, x_fused="1")
    assert r.status_code == 400 and b"reserved device name" in r.body
    # Nothing was written. Asked of the folder, not of the path: on a real
    # Windows `os.path.exists(r"...\NUL")` is True, the device answers.
    assert os.listdir(tmp_path) == []
    stream = str(tmp_path / "a.txt") + ":hidden"
    r = fs_mutate._fs_mkdir({"path": stream}, x_fused="1")
    assert r.status_code == 400
    r = fs_mutate._fs_rename({"src": str(tmp_path / "a"), "dst": str(tmp_path / "con.txt")},
                             x_fused="1")
    assert r.status_code == 400


@pytest.mark.skipif(sys.platform == "win32",
                    reason="writes a file named NUL: a real Windows filesystem has no such file")
def test_mutations_are_untouched_off_windows(monkeypatch, tmp_path):
    from fused_render.server import fs_mutate

    monkeypatch.setattr(fs_mutate, "_path_refusal",
                        lambda p: paths.refusal(p, windows=False))
    target = tmp_path / "NUL"
    out = fs_mutate._fs_write({"path": str(target), "content": "x"}, x_fused="1")
    assert isinstance(out, dict) and target.read_text(encoding="utf-8") == "x"


# -------------------------------------------------------------------- roots


def test_roots_lists_this_hosts_roots(native):
    roots = native.get("/api/fs/roots").json()["roots"]
    assert roots and all(set(r) == {"path", "name", "kind"} for r in roots)
    assert [r["path"] for r in roots] == paths.list_roots()
    for r in roots:
        assert paths.canon(r["path"]) == r["path"]
        assert native.get("/api/fs/stat", params={"path": r["path"]}).status_code in (200, 403, 404)


def test_roots_lists_drives_on_windows(monkeypatch, native):
    from fused_render import _platform, _win32_paths
    from fused_render.server.routers import fs_read  # noqa: F401 - the route under test

    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setattr(_win32_paths, "logical_drives", lambda: 0b1100)
    monkeypatch.setattr(_win32_paths, "drive_kind",
                        lambda root: {"C:/": "fixed", "D:/": "removable"}[root])
    assert native.get("/api/fs/roots").json() == {"roots": [
        {"path": "C:/", "name": "C:", "kind": "fixed"},
        {"path": "D:/", "name": "D:", "kind": "removable"},
    ]}


def test_config_hands_the_shell_canonical_paths(monkeypatch, tmp_path):
    from fused_render.server.routers import config as config_router

    seen = {}
    monkeypatch.setattr(config_router.os.path, "expanduser",
                        lambda p: "c:\\Users\\Ada" if p == "~" else p)
    monkeypatch.setattr(config_router.os.path, "abspath", lambda p: p)
    monkeypatch.setattr(config_router, "fused_dir", lambda: "c:\\Users\\Ada\\Fused")
    monkeypatch.setattr(config_router._paths, "list_roots", lambda: ["C:/", "D:/"])
    monkeypatch.setattr(config_router.shell_calls, "store_dir", lambda: "c:\\Users\\Ada\\.fr\\calls")
    monkeypatch.setattr(config_router, "shell_home_dir", lambda: "c:\\Users\\Ada\\.fr")
    from fused_render import engine

    monkeypatch.setattr(engine, "ensure_warm", lambda: seen.setdefault("warm", True))
    cfg = config_router.api_config(start_dir="c:\\Users\\Ada\\proj", token=None)
    assert cfg["start_dir"] == "C:/Users/Ada/proj"
    assert cfg["home"] == "C:/Users/Ada"
    assert cfg["fused_dir"] == "C:/Users/Ada/Fused"
    assert cfg["calls_dir"] == "C:/Users/Ada/.fr/calls"
    assert cfg["cache_dir"].startswith("C:/Users/Ada/.fr")
    assert "\\" not in cfg["cache_dir"]
    assert cfg["fs_roots"] == ["C:/", "D:/"]


# ------------------------------------------------- the Windows folder chooser
# pywin32 is stood in for. What is asserted is what a real run could not tell
# us anyway: the dialog is put in FOLDER mode (the old common dialog has none,
# so getting this wrong silently gives a FILE chooser), the cancel HRESULT is
# the one failure that is an answer, and the apartment is always handed back.


class _FakeShellItem:
    def __init__(self, path):
        self._path = path

    def GetDisplayName(self, _kind):
        return self._path


class _FakeDialog:
    def __init__(self, log, on_show):
        self._log = log
        self._on_show = on_show

    def GetOptions(self):
        return 0x1  # a pre-existing flag, which must survive the OR

    def SetOptions(self, options):
        self._log["options"] = options

    def SetTitle(self, title):
        self._log["title"] = title

    def SetFolder(self, item):
        self._log["folder"] = item

    def Show(self, _owner):
        self._on_show()

    def GetResult(self):
        return _FakeShellItem("C:\\Users\\ada\\code")


class _FakePywintypesError(Exception):
    pass


def _fake_win32(monkeypatch, on_show):
    """Put a fake pywin32 in sys.modules and return the dialog's call log."""
    log = {}
    consts = types.SimpleNamespace(
        FOS_PICKFOLDERS=0x20, FOS_FORCEFILESYSTEM=0x40,
        FOS_PATHMUSTEXIST=0x800, SIGDN_FILESYSPATH=0x80058000)
    shell = types.SimpleNamespace(
        CLSID_FileOpenDialog="clsid", IID_IFileOpenDialog="iid",
        IID_IShellItem="iid-item",
        SHCreateItemFromParsingName=lambda path, _b, _i: _FakeShellItem(path))
    pythoncom = types.SimpleNamespace(
        CLSCTX_INPROC_SERVER=1,
        CoInitialize=lambda: log.setdefault("co", []).append("init"),
        CoUninitialize=lambda: log.setdefault("co", []).append("uninit"),
        CoCreateInstance=lambda *a: _FakeDialog(log, on_show))
    shell_pkg = types.ModuleType("win32com.shell")
    shell_pkg.shell = shell
    shell_pkg.shellcon = consts
    win32com = types.ModuleType("win32com")
    win32com.shell = shell_pkg
    pywintypes = types.ModuleType("pywintypes")
    pywintypes.error = _FakePywintypesError
    for name, module in (("pythoncom", pythoncom), ("pywintypes", pywintypes),
                         ("win32com", win32com), ("win32com.shell", shell_pkg)):
        monkeypatch.setitem(sys.modules, name, module)
    return log, consts


def test_windows_gets_the_shell_dialog_only_with_pywin32():
    assert dirpicker._choose_backend("win32", {}, has_pywin32=True) == "win32"
    assert dirpicker._choose_backend("win32", {}, has_pywin32=False) == ""
    # It answers about the platform it is ASKED about, never the ambient one.
    assert dirpicker._choose_backend("linux", {"DISPLAY": ":0"}, has_pywin32=True) == "linux"
    assert dirpicker._choose_backend("darwin", {}, has_osascript=True, has_pywin32=True) == "osascript"


def test_pywin32_is_detected_without_importing_it():
    from fused_render.server import _win32_dirpicker as wp

    seen = []
    assert wp.available(lambda name: seen.append(name) or object()) is True
    assert seen == ["pythoncom", "pywintypes", "win32com"]
    assert wp.available(lambda name: None) is False

    def raising(name):
        raise ImportError(name)

    assert wp.available(raising) is False


def test_the_windows_dialog_is_put_in_folder_mode(monkeypatch):
    from fused_render.server import _win32_dirpicker as wp

    log, consts = _fake_win32(monkeypatch, on_show=lambda: None)
    assert wp.pick_directory(title="Clone into…", start="C:/Users/ada") == "C:\\Users\\ada\\code"
    assert log["options"] & consts.FOS_PICKFOLDERS
    # FORCEFILESYSTEM too, or the dialog can answer a virtual shell folder
    # ("This PC", a library) that has no path to give back.
    assert log["options"] & consts.FOS_FORCEFILESYSTEM
    assert log["options"] & 0x1, "the dialog's existing options were overwritten"
    assert log["title"] == "Clone into…"
    # The shell parses backslashes; the app's start folder is forward-slashed.
    assert log["folder"]._path == "C:\\Users\\ada"
    assert log["co"] == ["init", "uninit"]


def test_a_windows_cancel_is_a_cancel_and_anything_else_is_an_error(monkeypatch):
    from fused_render.server import _win32_dirpicker as wp

    def cancelled():
        raise _FakePywintypesError(wp._ERROR_CANCELLED, "Show", "Operation cancelled")

    log, _ = _fake_win32(monkeypatch, on_show=cancelled)
    assert wp.pick_directory() is None
    assert log["co"] == ["init", "uninit"], "the apartment leaked on a cancel"

    def broken():
        raise _FakePywintypesError(-2147467259, "Show", "Unspecified error")

    log, _ = _fake_win32(monkeypatch, on_show=broken)
    with pytest.raises(OSError):
        wp.pick_directory()
    assert log["co"] == ["init", "uninit"], "the apartment leaked on a failure"


def test_the_windows_backend_runs_the_dialog_off_the_request_thread(monkeypatch):
    seen = {}
    _fake_win32(monkeypatch, on_show=lambda: seen.update(
        thread=threading.current_thread().name))
    assert dirpicker._pick_win32("C:\\Users\\ada", "Pick") == "C:\\Users\\ada\\code"
    assert seen["thread"] == "fused-dir-dialog"


def test_the_supervisors_dialogs_are_used_when_that_backend_is_present(monkeypatch):
    # One implementation for the tray and the server once supervisor/_win32
    # exists; the server's own copy when it does not.
    from fused_render.server import _win32_dirpicker as wp

    for name in ("fused_render.supervisor._win32", "fused_render.supervisor._win32.ui"):
        monkeypatch.setitem(sys.modules, name, None)   # import raises ImportError
    assert dirpicker._win32_dialogs() == (wp.pick_directory, wp.pick_file)

    seen = {}
    ui = types.ModuleType("fused_render.supervisor._win32.ui")
    ui.pick_directory = lambda title="", start=None: seen.update(start=start) or "C:\\picked"
    ui.pick_file = lambda types=None: "C:\\picked.txt"
    pkg = types.ModuleType("fused_render.supervisor._win32")
    pkg.ui = ui
    monkeypatch.setitem(sys.modules, "fused_render.supervisor._win32", pkg)
    monkeypatch.setitem(sys.modules, "fused_render.supervisor._win32.ui", ui)
    assert dirpicker._win32_dialogs() == (ui.pick_directory, ui.pick_file)
    assert dirpicker._pick_win32("C:/Users/ada", "Pick") == "C:\\picked"
    assert seen["start"] == "C:\\Users\\ada", "the shell parses backslashes only"
    assert dirpicker._pick_win32(None, "Pick", files=True, types=["txt"]) == "C:\\picked.txt"


def test_a_windows_pick_comes_back_canonical(monkeypatch):
    dirpicker._forget_outstanding_dialog()
    _fake_win32(monkeypatch, on_show=lambda: None)
    monkeypatch.setattr(dirpicker, "_backend", lambda: "win32")
    assert dirpicker.pick_directory(start="c:/Users/ada") == "C:/Users/ada/code"


def test_a_windows_dialog_failure_reaches_the_calling_thread(monkeypatch):
    def broken():
        raise _FakePywintypesError(-2147467259, "Show", "Unspecified error")

    _fake_win32(monkeypatch, on_show=broken)
    with pytest.raises(OSError):
        dirpicker._pick_win32(None, "Pick")


def test_the_win32_timeout_reports_the_dialog_as_still_up(monkeypatch):
    # The STA thread is a real thread, still alive with the (faked) modal, and
    # `_pick_win32` must say so rather than raise a plain failure that would
    # let the one-dialog claim go.
    monkeypatch.setattr(dirpicker, "_DIALOG_TIMEOUT_S", 0.3)
    let_go = threading.Event()
    _fake_win32(monkeypatch, on_show=lambda: let_go.wait(20))
    try:
        with pytest.raises(dirpicker.DialogAbandoned) as caught:
            dirpicker._pick_win32(None, "Pick")
        finished = caught.value.finished
        assert not finished.is_set(), "the dialog thread is still running"
    finally:
        let_go.set()
    assert finished.wait(5), "the dialog thread never marked itself finished"


# ------------------------------------------------------------- real Windows


def _spellings(path) -> dict:
    """One real path, spelled the ways a Windows user and Windows itself do."""
    native = os.path.abspath(str(path))
    canonical = paths.canon(native)
    return {
        "native": native,
        "canonical": canonical,
        "lower_drive": canonical[0].lower() + canonical[1:],
        "long": "\\\\?\\" + native,
    }


@on_windows
def test_tmp_path_canonicalises_to_a_forward_slashed_upper_drive(tmp_path):
    canonical = paths.canon(os.path.abspath(str(tmp_path)))
    assert "\\" not in canonical
    assert canonical[0].isupper() and canonical[1:3] == ":/"
    assert os.path.samefile(canonical, tmp_path)


@on_windows
def test_list_and_stat_answer_every_spelling(native, tmp_path):
    (tmp_path / "a.txt").write_text("hi", encoding="utf-8")
    (tmp_path / "sub").mkdir()
    for name, spelled in _spellings(tmp_path).items():
        r = native.get("/api/fs/list", params={"path": spelled})
        assert r.status_code == 200, (name, r.text)
        assert [e["name"] for e in r.json()["entries"]] == ["sub", "a.txt"], name
        st = native.get("/api/fs/stat", params={"path": spelled})
        assert st.status_code == 200 and st.json()["is_dir"] is True, name
    for name, spelled in _spellings(tmp_path / "a.txt").items():
        st = native.get("/api/fs/stat", params={"path": spelled})
        assert st.status_code == 200, (name, st.text)
        assert st.json()["size"] == 2 and st.json()["name"] == "a.txt", name


@on_windows
def test_write_then_raw_round_trips_through_the_canonical_path(native, tmp_path):
    target = _spellings(tmp_path / "out" / "note.txt")
    made = native.post("/api/fs/mkdir", json={"path": paths.parent(target["canonical"])},
                       headers=HEADERS)
    assert made.status_code == 200, made.text
    w = native.post("/api/fs/write", headers=HEADERS,
                    json={"path": target["canonical"], "content": "héllo\n", "create": True})
    assert w.status_code == 200, w.text
    for name in ("canonical", "native", "lower_drive"):
        raw = native.get("/api/fs/raw", params={"path": target[name]})
        assert raw.status_code == 200, (name, raw.text)
        assert raw.content == "héllo\n".encode("utf-8"), name
    with open(target["native"], encoding="utf-8", newline="") as fh:
        assert fh.read() == "héllo\n", "no CRLF translation on the way to disk"


@on_windows
def test_rename_and_delete_take_forward_slashed_paths(native, tmp_path):
    src = tmp_path / "a.txt"
    src.write_text("x", encoding="utf-8")
    s, d = _spellings(src)["canonical"], _spellings(tmp_path / "b.txt")["canonical"]
    r = native.post("/api/fs/rename", json={"src": s, "dst": d}, headers=HEADERS)
    assert r.status_code == 200, r.text
    assert not src.exists() and (tmp_path / "b.txt").read_text(encoding="utf-8") == "x"


@on_windows
def test_a_device_name_is_refused_and_never_opened(native, tmp_path):
    for bad in (str(tmp_path / "NUL"), str(tmp_path / "con.txt"), str(tmp_path / "a.txt") + ":s"):
        for route in ("/api/fs/stat", "/api/fs/raw", "/api/fs/list"):
            r = native.get(route, params={"path": bad})
            assert r.status_code == 400, (route, bad, r.text)
    w = native.post("/api/fs/write", headers=HEADERS,
                    json={"path": str(tmp_path / "NUL"), "content": "x"})
    assert w.status_code == 400, w.text


@on_windows
def test_roots_include_the_drive_tmp_path_is_on(native, tmp_path):
    drive = paths.canon(os.path.abspath(str(tmp_path)))[:3]
    roots = native.get("/api/fs/roots").json()["roots"]
    assert drive in [r["path"] for r in roots]
    assert all(r["kind"] in ("fixed", "removable", "network", "cdrom", "ramdisk", "") for r in roots)
    assert native.get("/api/fs/list", params={"path": drive}).status_code == 200


@on_windows
def test_a_path_longer_than_max_path_does_not_crash_the_server(native, tmp_path):
    # Whether it WORKS depends on the machine's LongPathsEnabled policy; either
    # way the answer is a JSON response, not a 500.
    deep = str(tmp_path) + "\\" + "\\".join(["d" * 50] * 6)
    for spelled in (deep, "\\\\?\\" + deep):
        r = native.get("/api/fs/stat", params={"path": spelled})
        assert r.status_code in (200, 404), r.text
        r = native.get("/api/fs/list", params={"path": spelled})
        assert r.status_code in (200, 400), r.text


@on_windows
def test_the_recycle_bin_probe_answers_for_a_real_drive(tmp_path):
    from fused_render import _win32_paths
    from fused_render.server import fs_mutate

    root = paths.canon(os.path.abspath(str(tmp_path)))[:3]
    assert _win32_paths.logical_drives() & (1 << (ord(root[0]) - ord("A")))
    assert _win32_paths.drive_kind(root) in ("fixed", "removable", "network", "ramdisk")
    assert isinstance(fs_mutate._recycle_bin_supported(str(tmp_path)), bool)


# ------------------------------------------- protected operating system files


class _Entry:
    def __init__(self, name, attrs=None, broken=False):
        self.name, self._attrs, self._broken = name, attrs, broken

    def stat(self, follow_symlinks=True):
        assert follow_symlinks is False, "a junction is judged by its own attributes"
        if self._broken:
            raise PermissionError(5, "Access is denied")
        return types.SimpleNamespace(st_file_attributes=self._attrs)


def test_hidden_plus_system_entries_are_left_out_on_windows_only():
    import stat

    from fused_render.server.walk import _win_protected

    hidden, system = stat.FILE_ATTRIBUTE_HIDDEN, stat.FILE_ATTRIBUTE_SYSTEM
    assert _win_protected(_Entry("$Recycle.Bin", hidden | system), windows=True)
    assert not _win_protected(_Entry(".git", hidden), windows=True), "hidden alone is the user's"
    assert not _win_protected(_Entry("normal", 0x20), windows=True)
    assert not _win_protected(_Entry("unreadable", broken=True), windows=True)
    assert not _win_protected(_Entry("$Recycle.Bin", hidden | system), windows=False)


@on_windows
def test_the_drive_root_listing_leaves_out_protected_system_entries(native, tmp_path):
    drive = paths.canon(os.path.abspath(str(tmp_path)))[:3]
    names = {e["name"].lower() for e in
             native.get("/api/fs/list", params={"path": drive}).json()["entries"]}
    assert "system volume information" not in names
    assert "$recycle.bin" not in names


# ------------------------------------------------- "/" on Windows: the drives


def test_slash_lists_the_drives_on_windows_and_is_an_ordinary_folder_elsewhere():
    from fused_render.server.routers import fs_read

    listing = fs_read._drives_listing("/", windows=True, roots=["C:/", "D:/"])
    assert listing["path"] == "/" and listing["truncated"] is False
    assert [(e["name"], e["is_dir"]) for e in listing["entries"]] == [("C:", True), ("D:", True)]
    assert fs_read._drives_listing("C:/", windows=True, roots=["C:/"]) is None
    assert fs_read._drives_listing("/", windows=False) is None


@pytest.mark.parametrize("raw, want", [
    ("/C:", "C:/"), ("/c:/Users/me", "c:/Users/me"), ("\\D:\\x", "D:/x"), ("/C:/", "C:/"),
    ("/Users/me", "/Users/me"), ("C:/x", "C:/x"), ("/C:foo", "/C:foo"), ("/", "/"), ("", ""),
])
def test_a_slash_before_a_drive_letter_is_dropped(raw, want):
    assert path_guard.unslash_drive(raw) == want


def test_the_query_is_rewritten_only_when_a_path_parameter_needs_it():
    same = b"path=C%3A%2FUsers&q=%2FC%3A"
    assert path_guard.rewrite_query(same) is same, "q is not a path parameter"
    plain = b"path=%2Fhome%2Fu"
    assert path_guard.rewrite_query(plain) is plain
    assert path_guard.rewrite_query(b"path=%2FC%3A&hidden=1") == b"path=C%3A%2F&hidden=1"
    assert path_guard.rewrite_query(b"path=/C:/Users/a%20b") == b"path=C%3A%2FUsers%2Fa+b"


def test_a_drives_row_reaches_the_route_as_the_drive_root(guarded, monkeypatch):
    from fused_render.server.routers import fs_read

    seen = []
    monkeypatch.setattr(fs_read, "_fs_stat", lambda path: seen.append(path) or {"path": path})
    assert guarded.get("/api/fs/stat", params={"path": "/C:"}).json() == {"path": "C:/"}
    assert seen == ["C:/"]


@on_windows
def test_slash_lists_real_drives_and_each_row_opens(native, tmp_path):
    rows = native.get("/api/fs/list", params={"path": "/"}).json()["entries"]
    drive = paths.canon(os.path.abspath(str(tmp_path)))[:2]
    assert drive in [r["name"] for r in rows]
    opened = native.get("/api/fs/list", params={"path": "/" + drive})
    assert opened.status_code == 200, opened.text
    assert native.get("/api/fs/stat", params={"path": "/" + drive}).json()["is_dir"] is True
