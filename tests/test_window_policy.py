"""The native windows' navigation/download policy (fused_render/window_policy.py).

`mac_window.py` is AppKit and never imports in CI; every decision it acts on
lives in `window_policy.py` so it can be pinned here on any platform.
"""

import pytest

from fused_render import window_policy as wp

PORT = 1777
APP = f"http://127.0.0.1:{PORT}"


@pytest.mark.parametrize(
    "url, kind",
    [
        (f"{APP}/", "app"),
        (f"{APP}/apps/Users/me/Fused/local/foo?_tab=files", "app"),
        (f"http://localhost:{PORT}/render", "app"),
        (f"http://127.0.0.1:{PORT + 1}/", "external"),  # some other local server
        ("http://127.0.0.1/", "external"),  # port 80 is not our server
        ("https://huggingface.co/models", "external"),
        ("about:blank", "other"),
        (f"blob:{APP}/abc", "other"),
        ("data:text/plain,hi", "other"),
        ("javascript:void(0)", "other"),
        ("", "other"),
        (None, "other"),
    ],
)
def test_classify(url, kind):
    assert wp.classify(url, PORT) == kind


@pytest.mark.parametrize(
    "host, port, own",
    [
        ("127.0.0.1", PORT, True),
        ("localhost", PORT, True),
        ("LOCALHOST", PORT, True),
        ("[::1]", PORT, True),
        ("127.0.0.1", PORT + 1, False),  # some other local server
        ("127.0.0.1", 0, False),          # WKSecurityOrigin of an opaque origin
        ("127.0.0.1", None, False),
        ("huggingface.co", PORT, False),  # a foreign host on "our" port number
        ("", PORT, False),
        (None, PORT, False),
    ],
)
def test_is_own_origin(host, port, own):
    assert wp.is_own_origin(host, port, PORT) is own


def _nav(url, **kw):
    base = dict(is_main_frame=True, has_target_frame=True,
                wants_download=False, new_window_modifier=False)
    base.update(kw)
    return wp.navigation_action(url, PORT, **base)


def test_plain_in_app_navigation_is_allowed():
    assert _nav(f"{APP}/apps/Users/me/Fused/local/x") == "allow"


def test_target_blank_to_the_app_opens_a_new_window():
    # window.open / target=_blank arrive with no target frame.
    assert _nav(f"{APP}/explorer/embed/Users/me/y.fused", has_target_frame=False) == "new_window"


def test_cmd_click_on_an_app_link_opens_a_new_window():
    assert _nav(f"{APP}/", new_window_modifier=True) == "new_window"


def test_cmd_click_inside_a_subframe_stays_put():
    # An app's own iframe navigating itself.
    assert _nav(f"{APP}/render?x=1", is_main_frame=False,
                new_window_modifier=True) == "allow"


def test_external_main_frame_and_popups_go_to_the_default_browser():
    assert _nav("https://huggingface.co/x") == "open_external"
    assert _nav("https://github.com/", has_target_frame=False) == "open_external"


def test_external_subframe_loads_stay_inside_the_page():
    assert _nav("https://tiles.example.com/1/2/3.png", is_main_frame=False) == "allow"


def test_download_attribute_wins_over_everything():
    assert _nav(f"{APP}/api/fs/raw?path=a.parquet", wants_download=True) == "download"
    assert _nav(f"blob:{APP}/abc", has_target_frame=False, wants_download=True) == "download"


def test_other_schemes_are_left_to_webkit():
    assert _nav("about:blank", has_target_frame=False) == "allow"
    assert _nav(f"blob:{APP}/x") == "allow"
    assert _nav("data:text/plain,hi") == "allow"
    assert _nav("javascript:void(0)") == "allow"


@pytest.mark.parametrize("url", [
    "fused-render://relaunch",            # the update dialog's Restart
    "fused-render://relaunch?reason=fda",  # FdaStrip / FdaStep / IndexFdaCta
    "fused-render://launch",              # the down card
    "mailto:someone@example.com",
])
def test_deep_links_go_out_through_launch_services(url):
    # WKWebView fails these in-view ("unsupported URL") instead of asking
    # LaunchServices, so a native window must bounce them out itself —
    # otherwise the Restart button does nothing and the page waits out its cap.
    assert wp.needs_launch_services(url) is True
    assert _nav(url) == "open_external"
    # A sub-frame has no business launching apps.
    assert _nav(url, is_main_frame=False) == "allow"


def _resp(**kw):
    base = dict(is_main_frame=True, can_show_mime=True, content_disposition=None)
    base.update(kw)
    return wp.response_action(**base)


def test_attachment_disposition_downloads():
    assert _resp(content_disposition='attachment; filename="a.fused"') == "download"
    assert _resp(content_disposition="ATTACHMENT") == "download"
    assert _resp(content_disposition='inline; filename="a.png"') == "allow"


def test_unshowable_mime_downloads():
    assert _resp(can_show_mime=False) == "download"


def test_subframe_responses_are_never_downloads():
    assert _resp(is_main_frame=False, can_show_mime=False,
                 content_disposition="attachment") == "allow"


@pytest.fixture
def fresh_reservations(monkeypatch):
    monkeypatch.setattr(wp, "_reserved_destinations", set())


def _never(_path):
    return False


def test_download_destination_numbers_like_chrome(fresh_reservations):
    taken = {"/dl/a.parquet", "/dl/a (1).parquet"}
    assert wp.download_destination("/dl", "a.parquet", exists=taken.__contains__) == "/dl/a (2).parquet"
    assert wp.download_destination("/dl", "b.zip", exists=taken.__contains__) == "/dl/b.zip"


def test_download_destination_never_hands_out_a_name_twice(fresh_reservations):
    # The same canvas downloaded twice before the first file exists: each
    # download gets its own name, so neither is skipped or written over.
    assert wp.download_destination("/dl", "canvas.zip", exists=_never) == "/dl/canvas.zip"
    assert wp.download_destination("/dl", "canvas.zip", exists=_never) == "/dl/canvas (1).zip"
    assert wp.download_destination("/dl", "canvas.zip", exists=_never) == "/dl/canvas (2).zip"


def test_download_destination_released_name_is_reused_once_free(fresh_reservations):
    first = wp.download_destination("/dl", "canvas.zip", exists=_never)
    wp.release_download_destination(first)
    wp.release_download_destination(first)  # finished after failed: no-op
    wp.release_download_destination(None)
    assert wp.download_destination("/dl", "canvas.zip", exists=_never) == "/dl/canvas.zip"
    # Once finished the file exists on disk, which keeps the name taken.
    on_disk = {"/dl/canvas.zip"}
    wp.release_download_destination("/dl/canvas.zip")
    assert wp.download_destination("/dl", "canvas.zip", exists=on_disk.__contains__) == "/dl/canvas (1).zip"


def test_download_destination_treats_case_and_normalization_variants_as_one(fresh_reservations):
    # APFS: Report.csv is report.csv, and NFC/NFD spellings are one name.
    first = wp.download_destination("/dl", "Report.csv", exists=_never)
    assert first == "/dl/Report.csv"
    assert wp.download_destination("/dl", "report.csv", exists=_never) == "/dl/report (1).csv"
    nfc = "caf\u00e9.zip"
    nfd = "cafe\u0301.zip"
    assert wp.download_destination("/dl", nfc, exists=_never) == f"/dl/{nfc}"
    assert wp.download_destination("/dl", nfd, exists=_never) == "/dl/cafe\u0301 (1).zip"
    # Released under either spelling.
    wp.release_download_destination("/dl/REPORT.csv")
    assert wp.download_destination("/dl", "Report.csv", exists=_never) == "/dl/Report.csv"


def test_download_destination_sanitises_the_name(fresh_reservations):
    never = lambda _p: False  # noqa: E731
    assert wp.download_destination("/dl", "../../etc/passwd", exists=never) == "/dl/.._.._etc_passwd"
    assert wp.download_destination("/dl", "", exists=never) == "/dl/download"
    assert wp.download_destination("/dl", "..", exists=never) == "/dl/download (1)"
    assert wp.download_destination("/dl", ".bashrc", exists=lambda p: p == "/dl/.bashrc") == "/dl/.bashrc (1)"


def test_frame_autosave_name():
    assert wp.frame_autosave_name(None) == "FusedRenderWindow"
    assert wp.frame_autosave_name("") == "FusedRenderWindow"
    p1 = wp.frame_autosave_name("/Users/me/Fused/local/a")
    assert p1 == wp.frame_autosave_name("/Users/me/Fused/local/./a")
    assert p1 != wp.frame_autosave_name("/Users/me/Fused/local/b")
    assert p1.startswith("FusedRenderWindow:")


@pytest.mark.parametrize(
    "url, key",
    [
        (f"{APP}/apps/Users/me/Fused/local/foo", "/Users/me/Fused/local/foo"),
        (f"{APP}/apps/Users/me/Fused/local/foo?_tab=files", "/Users/me/Fused/local/foo"),
        (f"{APP}/apps/Users/me/my%20app/", "/Users/me/my app"),
        (f"{APP}/explorer/view/Users/me/a.parquet", "/Users/me/a.parquet"),
        (f"{APP}/explorer/embed/Users/me/a.fused", "/Users/me/a.fused"),
        (f"{APP}/", None),
        (f"{APP}/apps", None),
        (f"{APP}/apps/", None),
        (f"{APP}/apps/..%2Fetc", None),
        (f"{APP}/tasks", None),
        (f"{APP}/explorer", None),
        ("about:blank", None),
        (None, None),
    ],
)
def test_window_key_of(url, key):
    assert wp.window_key_of(url) == key


def test_shell_path_for_opens_an_app_on_its_entry_page(tmp_path):
    # D1595: the launcher's browser tab (and a folder opened from File → Open)
    # lands on THE APP — its entry page in the explorer — not its app page.
    app = tmp_path / "my app"
    app.mkdir()
    (app / "page.html").write_text('<!doctype html><html><head><meta name="fused-app"></head></html>')
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "index.html").write_text("<p>no marker</p>")
    assert wp.shell_path_for(str(app)) == wp.view_url_path(str(app / "page.html"))
    assert wp.shell_path_for(str(app)).endswith("/my%20app/page.html")
    assert wp.shell_path_for(str(plain)) == wp.view_url_path(str(plain))
    assert wp.shell_path_for(str(plain / "index.html")) == wp.view_url_path(str(plain / "index.html"))


def test_app_folder_of_entry(tmp_path):
    app = tmp_path / "app"
    app.mkdir()
    (app / "index.html").write_text('<!doctype html><html><head><meta name="fused-app"></head></html>')
    (app / "notes.html").write_text("<p>plain</p>")
    assert wp.app_folder_of_entry(str(app / "index.html")) == str(app)
    assert wp.app_folder_of_entry(str(app / "notes.html")) is None
    assert wp.app_folder_of_entry(str(app / "gone.html")) is None
    assert wp.app_folder_of_entry(str(app)) is None


def test_entry_view_url_path_skips_unc_entries():
    from fused_render._view_url_codec import entry_view_url_path

    assert entry_view_url_path(None) is None
    assert entry_view_url_path("") is None
    assert entry_view_url_path("//server/share/app/index.html") is None
    assert entry_view_url_path("\\\\server\\share\\app\\index.html") is None
    assert entry_view_url_path("/Users/me/app/index.html") == "/explorer/view/Users/me/app/index.html"
