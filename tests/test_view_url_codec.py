"""Tests for the shared fs-path -> /view URL codec (_view_url_codec.py)."""
import pytest

from fused_render._view_url_codec import (
    canonical_fs_path,
    rooted_fs_path,
    is_launch_url,
    normpath_for_shape,
    open_target_path,
    open_target_url,
    view_url,
    view_url_path,
)


def test_normpath_for_shape_picks_posix_semantics_otherwise():
    assert normpath_for_shape("/home/ada/../code/") == "/home/code"
    assert normpath_for_shape("relative\\path") == "relative\\path"


def test_posix_backslash_filename_untouched():
    # deeplink runs this codec on POSIX servers too: a backslash there is a
    # legal filename character and must not be treated as a separator.
    assert view_url_path("/home/user/back\\slash.txt") == "/explorer/view/home/user/back%5Cslash.txt"


def test_none_path_is_home():
    assert view_url(8000, None) == "http://127.0.0.1:8000/"


# ---- open_target_* : raw launch argument -> shell URL (deep link / file:// / path)


def test_open_target_deep_link_goes_to_clone():
    raw = "fused-render://open?git=https://github.com/o/r"
    assert open_target_path(raw) == (
        "/clone?src=fused-render%3A%2F%2Fopen%3Fgit%3Dhttps%3A%2F%2Fgithub.com%2Fo%2Fr"
    )


def test_open_target_deep_link_scheme_is_case_insensitive():
    assert open_target_path("FUSED-RENDER://open?git=x").startswith("/clone?src=")


def test_open_target_deep_link_round_trips_the_quoting():
    from urllib.parse import unquote

    raw = "fused-render://open?git=https://github.com/o/r/tree/main/a+b&x=1"
    path = open_target_path(raw)
    assert unquote(path[len("/clone?src="):]) == raw


def test_open_target_file_uri_matches_bare_path():
    assert open_target_path("file:///home/u/a.parquet") == open_target_path(
        "/home/u/a.parquet"
    )
    assert open_target_path("file:///home/u/a.parquet") == "/explorer/view/home/u/a.parquet"


def test_open_target_file_uri_decodes_percent_escapes():
    assert open_target_path("file:///home/u/my%20report.html") == (
        "/explorer/view/home/u/my%20report.html"
    )


def test_open_target_plain_absolute_path():
    assert open_target_path("/data/report.parquet") == "/explorer/view/data/report.parquet"


def test_open_target_folder_path():
    assert open_target_path("/home/u/project") == "/explorer/view/home/u/project"


def test_open_target_url_prefixes_host_and_port():
    assert open_target_url(8000, "/data/x.parquet") == (
        "http://127.0.0.1:8000/explorer/view/data/x.parquet"
    )
    assert open_target_url(8000, "fused-render://open?git=x") == (
        "http://127.0.0.1:8000/clone?src=fused-render%3A%2F%2Fopen%3Fgit%3Dx"
    )


def test_open_target_file_uri_localhost_is_local():
    # RFC 8089: an empty authority and "localhost" both mean this machine.
    assert open_target_path("file://localhost/home/u/a.parquet") == (
        "/explorer/view/home/u/a.parquet"
    )


def test_open_target_file_uri_with_remote_host_fails_loudly():
    # file://server/share/x names a REMOTE host; decoding it to /share/x would
    # open a garbage /view page for a local path that doesn't exist. Must raise
    # (an OSError, so _safe_open answers status 1 and the rejection dialog
    # shows) instead of mangling.
    with pytest.raises(OSError):
        open_target_path("file://server/share/x.parquet")


def test_open_target_http_url_fails_loudly():
    # Any non-fused-render, non-file scheme has no filesystem path to view;
    # falling through to view_url_path produced /explorer/view/https:/example.com/x.
    with pytest.raises(OSError):
        open_target_path("https://example.com/x")
    with pytest.raises(OSError):
        open_target_url(8000, "http://example.com/x")


def test_open_target_unknown_scheme_fails_loudly():
    with pytest.raises(OSError):
        open_target_path("ftp://example.com/pub/data.csv")


def test_canonical_fs_path_leaves_posix_paths_untouched():
    """The rule the call log stores and compares by (D147): a POSIX path is
    returned untouched even when it contains a backslash, because there a
    backslash is a legal filename character.
    """
    # A literal backslash in a filename MUST survive.
    assert canonical_fs_path("/app/we\\ird.html") == "/app/we\\ird.html"
    assert canonical_fs_path("/app/mine.html") == "/app/mine.html"
    # A bare fragment (what `calls --entrypoint sine.py` passes) is not a path
    # to normalize and must pass through for the substring filter to work.
    assert canonical_fs_path("sine.py") == "sine.py"


def test_canonical_fs_path_is_idempotent():
    once = canonical_fs_path("/Users/foo/a.py")
    assert canonical_fs_path(once) == once


def test_is_launch_url_classification():
    assert is_launch_url("fused-render://open?git=x")
    assert is_launch_url("FUSED-RENDER:open")
    assert is_launch_url("file:///home/u/a.parquet")
    assert is_launch_url("https://example.com/x")
    assert not is_launch_url("/home/u/a.parquet")
    assert not is_launch_url("relative/path")


def test_normpath_for_shape_picks_windows_semantics_for_a_drive_path():
    assert normpath_for_shape("C:\\Users\\ada\\..\\code\\") == "C:\\Users\\code"


def test_drive_letter_path():
    assert view_url(8000, "C:\\Users\\x") == "http://127.0.0.1:8000/explorer/view/C%3A/Users/x"


def test_drive_root_path():
    assert view_url_path("C:\\") == "/explorer/view/C%3A"


def test_drive_letter_path_unicode_and_spaces():
    assert view_url_path("C:\\data\\résumé.xlsx") == "/explorer/view/C%3A/data/r%C3%A9sum%C3%A9.xlsx"
    assert (
        view_url_path("C:\\data\\my résumé v2.xlsx")
        == "/explorer/view/C%3A/data/my%20r%C3%A9sum%C3%A9%20v2.xlsx"
    )


def test_forward_slash_drive_path_matches_backslash_form():
    assert view_url_path("C:/Users/x") == view_url_path("C:\\Users\\x")


def test_unc_path_keeps_its_identity_through_its_first_segment():
    # `//server/share/file` cannot be a URL path (empty segments are dropped),
    # so the server name carries the two backslashes and the rest are ordinary
    # segments the breadcrumb can split.
    assert view_url(8000, "\\\\server\\share\\file") == (
        "http://127.0.0.1:8000/explorer/view/%5C%5Cserver/share/file"
    )
    assert rooted_fs_path("\\\\server/share/file") == "//server/share/file"
    # A URL minted before UNC paths were segmented still opens.
    assert rooted_fs_path("\\\\server\\share\\file") == "//server/share/file"


def test_canonical_fs_path_normalizes_drive_paths_only():
    assert canonical_fs_path("C:\\Users\\foo\\app\\mine.html") == "C:/Users/foo/app/mine.html"
    # The drive letter is upper-cased: `c:/x` and `C:/x` are one path, and a
    # store keyed on both spellings holds every record twice.
    assert canonical_fs_path("c:\\data\\x.py") == "C:/data/x.py"
    assert canonical_fs_path("C:/Users/foo\\app\\mine.html") == "C:/Users/foo/app/mine.html"
    assert canonical_fs_path("/home/u/we\\ird.py") == "/home/u/we\\ird.py"
    assert canonical_fs_path("\\\\server\\share\\x.py") == "//server/share/x.py"
    assert canonical_fs_path("//server/share/x.py") == "//server/share/x.py"
    once = canonical_fs_path("C:\\Users\\foo\\a.py")
    assert canonical_fs_path(once) == once


def test_drive_path_is_not_a_launch_url():
    assert not is_launch_url("C:\\Users\\x")


def test_rooted_fs_path_roots_posix_and_keeps_drive_paths():
    assert rooted_fs_path("Users/me/a.py") == "/Users/me/a.py"
    assert rooted_fs_path("C:/Users/me") == "C:/Users/me"
    # A bare drive (a URL segment split drops the slash) re-roots to "C:/".
    assert rooted_fs_path("C:") == "C:/"
    assert rooted_fs_path("a:notes/x") == "/a:notes/x"
