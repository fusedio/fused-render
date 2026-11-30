"""Path identity (fused_render/paths.py): one canonical spelling, one compare key.

Everything here is a pure function of a path's SHAPE, so Windows behaviour is
asserted on Linux and macOS with Windows inputs, and POSIX behaviour is the
identity on every host. Nothing touches the filesystem.
"""
import ntpath
from urllib.parse import unquote

import pytest

from fused_render import paths
from fused_render._view_url_codec import (
    app_page_path,
    canonical_fs_path,
    embed_url_path,
    fs_path_segments,
    rooted_fs_path,
    view_url_path,
)

W = "C:\\Users\\Me"


# ------------------------------------------------------------------- canon


@pytest.mark.parametrize("raw, want", [
    ("c:\\Users\\Me", "C:/Users/Me"),
    ("C:\\Users\\Me", "C:/Users/Me"),
    ("c:/Users/Me", "C:/Users/Me"),
    ("C:/Users\\Me/a b.py", "C:/Users/Me/a b.py"),
    ("d:\\", "D:/"),
    ("\\\\server\\share\\dir\\x.py", "//server/share/dir/x.py"),
    ("\\\\server\\share/dir/x.py", "//server/share/dir/x.py"),
    ("\\\\server\\share", "//server/share"),
    # The long-path prefix is a spelling, not a different file.
    ("\\\\?\\c:\\very\\long", "C:/very/long"),
    ("\\\\?\\C:\\", "C:/"),
    ("\\\\?\\UNC\\server\\share\\x", "//server/share/x"),
    ("\\\\?\\unc\\server\\share\\x", "//server/share/x"),
])
def test_canon_brings_every_windows_spelling_to_one_form(raw, want):
    assert paths.canon(raw) == want
    assert paths.canon(want) == want, "canon is idempotent"
    assert canonical_fs_path(raw) == want, "the codec's name for the same function"


@pytest.mark.parametrize("posix", [
    "/home/u/a.py",
    "/",
    "/home/u/we\\ird.py",       # a backslash is a legal POSIX filename character
    "/home/u/C:\\not-a-drive",
    "//double/slash",           # POSIX allows it; it is not a UNC path there
    "relative\\path",
    "C:relative",               # drive-relative: no root, so not canonicalised
    "",
])
def test_canon_is_the_identity_for_everything_that_is_not_a_windows_absolute_path(posix):
    assert paths.canon(posix) == posix


def test_canon_leaves_a_volume_guid_path_alone():
    guid = "\\\\?\\Volume{4c1b02c1-d990-11dc-99ae-806e6f6e6963}\\x"
    assert paths.canon(guid) == guid


def test_canon_tolerates_a_non_string():
    assert paths.canon(None) is None


# ---------------------------------------------------------------- path_key


def test_two_spellings_of_one_windows_file_have_one_key():
    spellings = ["c:\\Users\\Me\\App\\main.py", "C:/users/me/app/MAIN.PY",
                 "C:\\USERS\\ME\\APP\\main.py", "\\\\?\\C:\\Users\\Me\\App\\main.py"]
    assert len({paths.path_key(s) for s in spellings}) == 1
    assert paths.same_path(spellings[0], spellings[1])


def test_a_trailing_slash_is_not_a_different_folder_but_a_root_keeps_its_own():
    assert paths.path_key("C:/Users/Me/") == paths.path_key("C:/Users/Me")
    assert paths.path_key("C:/") == "c:/"
    assert paths.path_key("C:") == "c:/"
    assert paths.path_key("/") == "/"
    assert paths.path_key("/home/u/") == "/home/u"


def test_posix_keys_keep_their_case():
    assert paths.path_key("/Home/U/A.py") == "/Home/U/A.py"
    assert not paths.same_path("/home/u/a.py", "/home/u/A.py")


def test_unc_keys_fold_case_only_where_double_slash_means_unc():
    assert paths.path_key("\\\\Server\\Share\\X", windows=True) == "//server/share/x"
    assert paths.same_path("\\\\SERVER\\share\\x", "//server/Share/X", windows=True)
    # On POSIX `//Mixed/Case` is an ordinary path and case is significant.
    assert paths.path_key("//Mixed/Case", windows=False) == "//Mixed/Case"


# ------------------------------------------------------------------ is_abs


@pytest.mark.parametrize("p", ["/x", "C:\\x", "c:/x", "\\\\srv\\share", "//srv/share"])
def test_is_abs_accepts_every_platforms_absolute_path(p):
    assert paths.is_abs(p)


@pytest.mark.parametrize("p", ["x", "C:x", "C:", "", ".\\x", None, 3])
def test_is_abs_refuses_relative_and_non_paths(p):
    assert not paths.is_abs(p)


# ------------------------------------------------------- parent and within


@pytest.mark.parametrize("p, want", [
    ("C:/Users/Me/a.py", "C:/Users/Me"),
    ("c:\\Users", "C:/"),
    ("C:/", "C:/"),
    ("C:", "C:/"),
    ("/home/u/a.py", "/home/u"),
    ("/home", "/"),
    ("/", "/"),
])
def test_parent_never_climbs_out_of_a_root(p, want):
    assert paths.parent(p) == want


def test_a_unc_share_is_its_own_parent_on_windows():
    assert paths.parent("//srv/share/a/b", windows=True) == "//srv/share/a"
    assert paths.parent("\\\\srv\\share\\a", windows=True) == "//srv/share"
    assert paths.parent("//srv/share", windows=True) == "//srv/share"
    assert paths.is_root("//srv/share/", windows=True)
    assert paths.is_root("C:\\")
    assert not paths.is_root("C:/Users")


def test_within_is_case_blind_and_segment_aware_for_a_drive_path():
    assert paths.within("c:\\Users\\ME\\proj\\a.py", "C:/Users/me")
    assert paths.within("C:/Users/me", "C:/Users/me/")
    assert not paths.within("C:/Users/me-old/a.py", "C:/Users/me")
    assert paths.within("C:/anything", "C:/"), "a drive root contains its drive"
    assert not paths.within("D:/Users/me/a.py", "C:/Users/me"), "another drive"
    assert not paths.within("D:/x", "C:/")
    assert not paths.within("", "C:/") and not paths.within("C:/x", "")


def test_within_on_posix_is_exact():
    assert paths.within("/a/b/c", "/a/b")
    assert not paths.within("/a/bc", "/a/b")
    assert not paths.within("/A/b/c", "/a/b")
    assert paths.within("/x", "/")


def test_platutil_is_within_agrees_for_windows_inputs(monkeypatch):
    # The seam's `is_within` uses the HOST's normcase. Swap in ntpath to ask it
    # the Windows question and check both definitions give one answer.
    from fused_render import _platform

    monkeypatch.setattr(_platform._mod.os, "path", ntpath)
    monkeypatch.setattr(_platform._mod.os, "sep", "\\")
    for path, root in [("C:\\Users\\ME\\a.py", "c:\\users\\me"), ("D:\\x", "C:\\"),
                       ("C:\\a\\bc", "C:\\a\\b"), ("C:\\x", "C:\\"),
                       ("\\\\srv\\share\\a", "\\\\SRV\\share")]:
        assert _platform.is_within(path, root) == paths.within(path, root, windows=True), (path, root)


@pytest.mark.parametrize("root, prefix", [
    ("C:/", "C:/"), ("c:\\", "C:/"), ("C:/Users/me", "C:/Users/me/"),
    ("/", "/"), ("/home/u", "/home/u/"), ("\\\\srv\\share", "//srv/share/"),
])
def test_sql_prefix_never_doubles_a_roots_slash(root, prefix):
    assert paths.sql_prefix(root) == prefix


# ----------------------------------------------------- view-URL round trips


@pytest.mark.parametrize("fs_path", [
    "C:/Users/Me/my résumé v2.xlsx",
    "C:/",
    "D:/data/a#b?c.csv",
    "/home/u/a b.py",
    "/home/u/we\\ird.py",
    "/",
])
def test_a_canonical_path_survives_the_view_url(fs_path):
    url = view_url_path(fs_path)
    assert url.startswith("/explorer/view")
    joined = "/".join(unquote(s) for s in url[len("/explorer/view/"):].split("/") if s)
    assert rooted_fs_path(joined) == fs_path


@pytest.mark.parametrize("raw, canonical", [
    ("c:\\Users\\Me\\a.py", "C:/Users/Me/a.py"),
    ("\\\\srv\\share\\dir\\a.py", "//srv/share/dir/a.py"),
    ("\\\\?\\c:\\a.py", "C:/a.py"),
    ("\\\\?\\UNC\\srv\\share\\a.py", "//srv/share/a.py"),
])
def test_any_windows_spelling_decodes_to_the_canonical_path(raw, canonical):
    for encode in (view_url_path, embed_url_path, app_page_path):
        url = encode(raw)
        tail = url.split("/", 3)[3] if encode is not app_page_path else url[len("/apps/"):]
        joined = "/".join(unquote(s) for s in tail.split("/") if s)
        assert rooted_fs_path(joined) == canonical, (encode.__name__, url)


def test_a_lower_case_drive_in_an_old_url_decodes_upper_case():
    assert rooted_fs_path("c:/Users/me") == "C:/Users/me"
    assert rooted_fs_path("c:") == "C:/"


def test_a_double_slash_posix_path_is_not_marked_unc_off_windows(monkeypatch):
    from fused_render import _platform

    monkeypatch.setattr(_platform, "IS_WINDOWS", False)
    assert fs_path_segments("//x/y") == "x/y"
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    assert fs_path_segments("//x/y") == "%5C%5Cx/y"


# ------------------------------------------- what the API refuses on Windows


@pytest.mark.parametrize("bad", [
    "C:/Users/me/NUL",
    "C:\\Users\\me\\nul",
    "C:/Users/me/con.txt",
    "C:/x/COM1",
    "C:/x/LPT9.log",
    "C:/x/aux /y.txt",
    "C:/x/PRN/y.txt",
    "nul",
    "C:/Users/me/notes.txt:secret",
    "C:/Users/me/notes.txt::$DATA",
    "C:/dir:stream/x",
    "\\\\.\\PhysicalDrive0",
    "//./pipe/x",
    "\\\\?\\Volume{4c1b02c1-d990-11dc-99ae-806e6f6e6963}\\x",
    "C:/x/trailing. ",
    "C:/x/dot./y",
    "C:/x\x00/y",
])
def test_windows_refuses_what_is_not_an_ordinary_file(bad):
    assert paths.windows_path_problem(bad)
    assert paths.refusal(bad, windows=True)
    assert paths.refusal(bad, windows=False) is None, "POSIX refuses nothing"


@pytest.mark.parametrize("ok", [
    "C:/Users/me/a.py",
    "c:\\Users\\me\\a.py",
    "C:/",
    "D:",
    "C:/x/console.txt",       # CON only as the whole stem
    "C:/x/com10.txt",
    "C:/x/null",
    "C:/x/.git/config",
    "C:/x/../y/./z",
    "//server/share/x",
    "\\\\con\\nul\\x.txt",    # a server and a share may be named anything
    "\\\\?\\C:\\long\\path",
    "/home/u/a.py",
    "relative/a.py",
    "",
])
def test_windows_accepts_ordinary_paths(ok):
    assert paths.windows_path_problem(ok) is None


def test_reserved_names_by_segment():
    for name in ("CON", "con", "NUL.txt", "nul.tar.gz", "COM1 ", "lpt3", "CONIN$"):
        assert paths.is_reserved_name(name), name
    for name in ("CONSOLE", "COM0", "COM10", "nulls", "a.nul", ""):
        assert not paths.is_reserved_name(name), name


# ------------------------------------------------------------------- roots


def test_roots_on_posix_is_the_one_root():
    assert paths.list_roots(windows=False) == ["/"]


def test_roots_on_windows_are_the_mounted_drive_letters():
    mask = (1 << 2) | (1 << 3) | (1 << 25)   # C, D, Z
    assert paths.list_roots(windows=True, logical_drives=lambda: mask) == ["C:/", "D:/", "Z:/"]
    assert paths.drive_roots_from_mask(1) == ["A:/"]
    assert paths.drive_roots_from_mask(0) == []


def test_a_failed_drive_probe_still_offers_the_home_drive():
    def boom():
        raise OSError("no kernel32 here")

    assert paths.list_roots(windows=True, logical_drives=boom, home="d:\\Users\\me") == ["D:/"]
    assert paths.list_roots(windows=True, logical_drives=lambda: 0, home="/weird") == ["C:/"]


def test_canon_native_is_canon_of_abspath(tmp_path):
    import os

    assert paths.canon_native(str(tmp_path)) == paths.canon(os.path.abspath(str(tmp_path)))
