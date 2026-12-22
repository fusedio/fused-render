"""The Chromium engine's locator (`fused_render.chromium`): where the engine
the app ships is, whether it is usable, and the one rule for which engine a
new window gets. OS-neutral; the engine dir is a fake tree under tmp."""
import importlib.util
import json
import os

import pytest

from fused_render import chromium as eng

CEF = "139.0.37+gabc+chromium-139.0.1.2"


@pytest.fixture
def manifest(monkeypatch):
    monkeypatch.setattr(eng, "_read_manifest", lambda: {
        "cef_version": CEF, "cef_sha1": {"arm64": "abc", "x86_64": None}})
    # this may be a Linux CI box: the engine is a macOS thing, so pretend
    monkeypatch.setattr(eng, "platform_supported", lambda system=None: system != "linux")
    monkeypatch.delenv("FUSED_RENDER_CHROMIUM_ENGINE_DIR", raising=False)


def _engine(root, info=None, info_in_resources=False):
    """A tree shaped like native/build.sh's output — or like the app bundle,
    where engine.json has moved to Contents/Resources."""
    app = root / "App.app"
    d = app / eng.BUNDLED_SUBDIR
    os.makedirs(d / eng.FRAMEWORK_NAME)
    where = app / eng.BUNDLED_INFO if info_in_resources else d / eng.ENGINE_INFO
    os.makedirs(where.parent, exist_ok=True)
    where.write_text(json.dumps(info or {"cef_version": CEF, "arch": "arm64"}))
    return d


def _cef_source():
    """native/cef_source.py: stdlib-only, run by build.sh / build_dmg.sh
    with the system python3, so it is loaded from its path here."""
    path = os.path.join(os.path.dirname(eng.MANIFEST_PATH), "native", "cef_source.py")
    spec = importlib.util.spec_from_file_location("cef_source", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_shipped_manifest_pins_cef_for_arm64_only():
    src = _cef_source()
    m = eng._read_manifest()
    dist, url, algo, digest = src.source(m, "arm64")
    assert dist == f"cef_binary_{m['cef_version']}_macosarm64_minimal"
    assert url.startswith("https://") and algo in ("sha1", "sha256") and digest
    with pytest.raises(src.Unpinned):
        src.source(m, "x86_64")


def test_cef_source_named_download_wins_and_is_checked_by_sha256():
    # D1761: a named tarball (url + sha256) beats the CDN pin; a malformed
    # one is an error, never a silent fall back to the CDN.
    src = _cef_source()
    good = {"url": "https://example.org/x.tar.bz2", "sha256": "a" * 64}
    m = {"cef_version": "150.0.25+gabc+chromium-150.0.1.2", "cef_download": {"arm64": good},
         "cef_sha1": {"arm64": "b" * 40}}
    assert src.source(m, "arm64")[1:] == (good["url"], "sha256", "a" * 64)
    for bad in ({"url": "http://example.org/x", "sha256": "a" * 64},
                {"url": "https://example.org/x", "sha256": "A" * 64},
                {"url": "https://example.org/x", "sha256": "a" * 40}):
        with pytest.raises(ValueError):
            src.source(dict(m, cef_download={"arm64": bad}), "arm64")


def test_cef_source_falls_back_to_the_cdn_with_sha1():
    src = _cef_source()
    m = {"cef_version": "139.0.37+gb457b0b+chromium-139.0.7258.139",
         "cef_download": {"arm64": None}, "cef_sha1": {"arm64": "c" * 40}}
    dist, url, algo, digest = src.source(m, "arm64")
    assert url == ("https://cef-builds.spotifycdn.com/cef_binary_139.0.37%2Bgb457b0b%2B"
                   "chromium-139.0.7258.139_macosarm64_minimal.tar.bz2")
    assert (algo, digest) == ("sha1", "c" * 40)
    with pytest.raises(ValueError):
        src.source(dict(m, cef_sha1={"arm64": "xyz"}), "arm64")
    with pytest.raises(src.Unpinned):
        src.source(dict(m, cef_sha1={"arm64": None}), "arm64")


def test_host_arch_normalises_machine_names():
    assert eng.host_arch("arm64") == "arm64"
    assert eng.host_arch("aarch64") == "arm64"
    assert eng.host_arch("x86_64") == "x86_64"
    assert eng.host_arch("AMD64") == "x86_64"


def test_only_macos_is_supported():
    assert eng.platform_supported("darwin")
    assert not eng.platform_supported("linux")
    assert not eng.platform_supported("win32")


def test_status_unsupported_off_macos(manifest):
    assert eng.status("arm64", system="linux")["state"] == eng.UNSUPPORTED


def test_a_mac_older_than_the_engine_is_unsupported_not_the_app(manifest, tmp_path, monkeypatch):
    # D1761: the engine loads on its min_macos and up; an older Mac gets WebKit windows
    # (no browser tabs), the app itself keeps its own floor.
    monkeypatch.setattr(eng, "_read_manifest", lambda: {
        "cef_version": CEF, "cef_sha1": {"arm64": "abc"}, "min_macos": "13.0"})
    monkeypatch.setenv("FUSED_RENDER_CHROMIUM_ENGINE_DIR", str(_engine(tmp_path)))
    old = eng.status("arm64", system="darwin", mac_version="12.7.6")
    assert old["state"] == eng.UNSUPPORTED and old["reason"] == "needs macOS 13.0"
    assert eng.status("arm64", system="darwin", mac_version="13.0")["state"] == eng.READY
    assert eng.status("arm64", system="darwin", mac_version="26.3")["state"] == eng.READY


def test_macos_supported_compares_versions_as_numbers(manifest, monkeypatch):
    monkeypatch.setattr(eng, "_read_manifest", lambda: {"cef_version": CEF, "min_macos": "13.0"})
    assert not eng.macos_supported("12.7")
    assert not eng.macos_supported("11.0")
    assert eng.macos_supported("13.0")
    assert eng.macos_supported("13.0.1")
    assert eng.macos_supported("14")
    assert eng.macos_supported("")  # unknown: dlopen still decides


def test_the_engine_plists_carry_the_manifests_min_macos():
    native = os.path.join(os.path.dirname(eng.MANIFEST_PATH), "native")
    want = f"<key>LSMinimumSystemVersion</key>\n  <string>{eng.min_macos()}</string>"
    for name in ("Framework-Info.plist.in", "Helper-Info.plist.in"):
        with open(os.path.join(native, name), encoding="utf-8") as f:
            assert want in f.read(), name


def test_no_engine_dir_outside_a_bundle_is_missing(manifest, monkeypatch):
    monkeypatch.setattr(eng.sys, "frozen", None, raising=False)
    assert eng.engine_dir() is None
    assert eng.framework_path() is None
    st = eng.status("arm64", system="darwin")
    assert st == {"state": eng.MISSING, "cef_version": None, "path": None}


def test_engine_dir_from_the_env_override_is_ready(manifest, tmp_path, monkeypatch):
    d = _engine(tmp_path)
    monkeypatch.setenv("FUSED_RENDER_CHROMIUM_ENGINE_DIR", str(d))
    assert eng.engine_dir() == str(d)
    assert eng.framework_path() == os.path.join(str(d), eng.FRAMEWORK_NAME)
    assert eng.is_ready("arm64")
    st = eng.status("arm64", system="darwin")
    assert st == {"state": eng.READY, "cef_version": CEF, "path": str(d)}


def test_engine_dir_from_the_frozen_bundle(manifest, tmp_path, monkeypatch):
    """py2app: sys.executable is <App>.app/Contents/MacOS/python; the engine
    is at Contents/Frameworks/FusedChromium and its engine.json under
    Contents/Resources (strict sealing allows no plain file beside bundles)."""
    d = _engine(tmp_path, info_in_resources=True)
    app = tmp_path / "App.app"
    monkeypatch.setattr(eng.sys, "frozen", "macosx_app", raising=False)
    monkeypatch.setattr(eng.sys, "executable", str(app / "Contents" / "MacOS" / "python"))
    assert eng.engine_dir() == str(d)
    assert eng.info_path(str(d)) == str(app / eng.BUNDLED_INFO)
    assert eng.status("arm64", system="darwin")["state"] == eng.READY


def test_engine_json_must_name_this_arch_and_cef(manifest, tmp_path, monkeypatch):
    d = _engine(tmp_path, info={"cef_version": CEF, "arch": "x86_64"})
    monkeypatch.setenv("FUSED_RENDER_CHROMIUM_ENGINE_DIR", str(d))
    assert not eng.is_ready("arm64")
    assert eng.status("arm64", system="darwin")["state"] == eng.MISSING
    (d / eng.ENGINE_INFO).write_text(json.dumps({"cef_version": "1.0", "arch": "arm64"}))
    assert not eng.is_ready("arm64")
    with pytest.raises(ValueError, match="cef_version"):
        eng.check_engine_info(str(d / eng.ENGINE_INFO), arch="arm64")
    (d / eng.ENGINE_INFO).write_text("not json")
    with pytest.raises(ValueError, match="readable"):
        eng.check_engine_info(str(d / eng.ENGINE_INFO), arch="arm64")


def test_a_dir_without_the_framework_is_not_ready(manifest, tmp_path, monkeypatch):
    d = tmp_path / "empty"
    os.makedirs(d)
    monkeypatch.setenv("FUSED_RENDER_CHROMIUM_ENGINE_DIR", str(d))
    assert eng.status("arm64", system="darwin") == {"state": eng.MISSING, "cef_version": None, "path": str(d)}


def test_profile_dir_is_under_the_base_home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    assert eng.profile_dir() == str(tmp_path / "home" / "chromium" / "profile")


# ---- engine selection ----------------------------------------------------------

def test_engine_for_new_window_needs_pref_ready_and_loadable():
    assert eng.engine_for_new_window(True, eng.READY, True) == "chromium"
    assert eng.engine_for_new_window(False, eng.READY, True) == "webkit"
    assert eng.engine_for_new_window(True, eng.MISSING, True) == "webkit"
    assert eng.engine_for_new_window(True, eng.READY, False) == "webkit"
    assert eng.engine_for_new_window(True, eng.UNSUPPORTED, False) == "webkit"
