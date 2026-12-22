"""Engines by macOS version and the engine store (D1762): the chooser over
the manifest's entries, where the store is, when its engine is used, and
what a successful load removes. OS-neutral; trees are fake, under tmp."""
import json
import os
import time

import pytest

from fused_render import chromium
from fused_render.chromium import engines

CEF150 = "150.0.1+gaaa+chromium-150.0.1.1"
CEF139 = "139.0.37+gb457b0b+chromium-139.0.7258.139"
SHA = "a" * 64


def _entries():
    return [
        {"id": "cef150-codecs", "cef_version": CEF150, "arch": "arm64", "min_macos": "13.0",
         "max_macos": None, "url": "https://example.test/e150.tar.xz", "sha256": SHA, "size": 10},
        {"id": "cef139", "cef_version": CEF139, "arch": "arm64", "min_macos": "12.0",
         "max_macos": "12", "url": "https://example.test/e139.tar.xz", "sha256": "b" * 64, "size": 10},
    ]


# ---- the chooser -------------------------------------------------------------------

@pytest.mark.parametrize("version,want", [
    ("11.7.10", None), ("12.0", "cef139"), ("12.7.6", "cef139"), ("13.0", "cef150-codecs"),
    ("14.6.1", "cef150-codecs"), ("15.3", "cef150-codecs"), ("26.3", "cef150-codecs"),
])
def test_choose_engine_by_macos(version, want):
    got = engines.choose_engine(_entries(), version, "arm64")
    assert (got["id"] if got else None) == want


@pytest.mark.parametrize("version,want", [
    ("11.7", None), ("12.6", "cef150-codecs"), ("13.1", "cef150-codecs"), ("14.0", "cef150-codecs"),
    ("15.0", "cef150-codecs"), ("26.0", "cef150-codecs"),
])
def test_the_shipped_manifest_table(version, want):
    """The manifest the app ships, read through the same rule: the codec
    build's own floor is macOS 12.0 (its deployment target), so it serves 12
    too; the CEF 139 entry (12.x only) is chosen only by a manifest whose
    newer build needs 13 (`test_choose_engine_by_macos`); 11 has none."""
    got = engines.choose_engine(chromium._read_manifest()["engines"], version, "arm64")
    assert (got["id"] if got else None) == want


def test_choose_engine_needs_the_arch_and_a_valid_entry():
    assert engines.choose_engine(_entries(), "14.0", "x86_64") is None
    bad = [{"id": "../x", "cef_version": CEF150, "min_macos": "13"}]
    assert engines.choose_engine(bad, "14.0", "arm64") is None
    assert engines.choose_engine(None, "14.0", "arm64") is None


def test_unknown_version_gets_the_newest():
    assert engines.choose_engine(_entries(), "", "arm64")["id"] == "cef150-codecs"


def test_max_macos_holds_every_version_it_prefixes():
    e = {"min_macos": "12.0", "max_macos": "12"}
    assert engines.suits_macos(e, "12.7.6")
    assert not engines.suits_macos(e, "13.0")
    assert not engines.suits_macos(e, "11.7")
    assert engines.suits_macos({"min_macos": None}, "10.15")


def test_downloadable_needs_https_sha_and_size():
    e = _entries()[0]
    assert engines.downloadable(e)
    assert not engines.downloadable({**e, "url": None})
    assert not engines.downloadable({**e, "url": "http://example.test/x"})
    assert engines.downloadable({**e, "url": "http://127.0.0.1:9/x"})
    assert not engines.downloadable({**e, "sha256": "zz"})
    assert not engines.downloadable({**e, "size": 0})
    assert not engines.downloadable({**e, "size": True})
    # the shipped manifest publishes nothing yet: nothing is ever fetched
    assert not any(engines.downloadable(x) for x in chromium._read_manifest()["engines"])


# ---- the store ----------------------------------------------------------------------

@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_CHROMIUM_ENGINE_DIR", raising=False)
    monkeypatch.setattr(chromium.sys, "frozen", None, raising=False)
    monkeypatch.setattr(chromium, "_read_manifest", lambda: {
        "cef_version": CEF139, "cef_sha1": {"arm64": "x"}, "min_macos": "12.0", "engines": _entries()})
    monkeypatch.setattr(engines, "mac_version", lambda: "14.6")
    monkeypatch.setattr(chromium, "host_arch", lambda machine=None: "arm64")
    monkeypatch.setattr(engines, "enabled", lambda: True)
    return tmp_path


def _install(entry, sha=None, used=None):
    d = engines.install_dir(entry)
    rel = "FusedChromium"
    eng = os.path.join(d, rel)
    os.makedirs(os.path.join(eng, chromium.FRAMEWORK_NAME))
    with open(os.path.join(eng, chromium.ENGINE_INFO), "w") as f:
        json.dump({"cef_version": entry["cef_version"], "arch": "arm64"}, f)
    rec = {"id": entry["id"], "cef_version": entry["cef_version"], "sha256": sha or entry["sha256"],
           "engine": rel, "installed": time.time()}
    if used is not None:
        rec["used"] = used
    engines.write_record(d, rec)
    return eng


def test_store_is_under_the_base_home(store):
    assert engines.store_dir() == str(store / "home" / "chromium" / "engines")
    assert engines.install_dir(_entries()[0]) == os.path.join(engines.store_dir(), f"cef150-codecs-{CEF150}")


def test_store_engine_is_used_when_its_record_matches(store):
    eng = _install(_entries()[0])
    assert engines.store_engine() == (eng, _entries()[0])
    assert chromium.engine_dir() == eng
    st = chromium.status("arm64", system="darwin")
    assert st == {"state": chromium.READY, "cef_version": CEF150, "path": eng, "source": "store"}


def test_a_record_of_another_archive_is_no_engine(store):
    _install(_entries()[0], sha="c" * 64)
    assert engines.store_engine() is None
    assert chromium.status("arm64", system="darwin")["state"] == chromium.MISSING


def test_the_preference_off_ignores_the_store(store, monkeypatch):
    _install(_entries()[0])
    monkeypatch.setattr(engines, "enabled", lambda: False)
    assert chromium.engine_dir() is None


def test_a_suitable_bundled_engine_wins(store, monkeypatch, tmp_path):
    _install(_entries()[0])
    app = tmp_path / "App.app"
    b = app / chromium.BUNDLED_SUBDIR
    os.makedirs(b / chromium.FRAMEWORK_NAME)
    os.makedirs(app / "Contents" / "Resources")
    (app / chromium.BUNDLED_INFO).write_text(json.dumps({"cef_version": CEF139, "arch": "arm64"}))
    monkeypatch.setattr(chromium.sys, "frozen", "macosx_app", raising=False)
    monkeypatch.setattr(chromium.sys, "executable", str(app / "Contents" / "MacOS" / "python"))
    assert chromium.current()["source"] == "bundled"
    assert chromium.engine_dir() == str(b)


def test_a_bundled_engine_too_new_for_this_mac(store, monkeypatch, tmp_path):
    """The bundled engine needs macOS 13; on 12 the store's 139 build is
    used, and without it the engine is unsupported (unless one can come)."""
    monkeypatch.setattr(chromium, "_read_manifest", lambda: {
        "cef_version": CEF150, "cef_sha1": {"arm64": "x"}, "min_macos": "13.0", "engines": _entries()})
    monkeypatch.setattr(engines, "mac_version", lambda: "12.7")
    app = tmp_path / "App.app"
    os.makedirs(app / chromium.BUNDLED_SUBDIR / chromium.FRAMEWORK_NAME)
    os.makedirs(app / "Contents" / "Resources")
    (app / chromium.BUNDLED_INFO).write_text(json.dumps({"cef_version": CEF150, "arch": "arm64"}))
    monkeypatch.setattr(chromium.sys, "frozen", "macosx_app", raising=False)
    monkeypatch.setattr(chromium.sys, "executable", str(app / "Contents" / "MacOS" / "python"))
    # an engine for 12 can be fetched: missing, not unsupported
    assert chromium.status("arm64", system="darwin")["state"] == chromium.MISSING
    monkeypatch.setattr(engines, "enabled", lambda: False)
    st = chromium.status("arm64", system="darwin")
    assert st["state"] == chromium.UNSUPPORTED and st["reason"] == "needs macOS 13.0"
    monkeypatch.setattr(engines, "enabled", lambda: True)
    eng = _install(_entries()[1])
    assert chromium.current() == {"path": eng, "cef_version": CEF139, "source": "store"}


def test_note_loaded_prunes_old_engines_only_when_unused(store):
    new = _install(_entries()[0])
    now = time.time()
    _install(_entries()[1], used=now - engines.PRUNE_AFTER_S - 10)
    removed = engines.note_loaded(new, now=now)
    assert removed == [engines.install_name(_entries()[1])]
    rec = engines.read_record(engines.install_dir(_entries()[0]))
    assert rec["loaded"] == now and rec["used"] == now


def test_note_loaded_keeps_an_engine_used_lately(store):
    new = _install(_entries()[0])
    now = time.time()
    _install(_entries()[1], used=now - 60)
    assert engines.note_loaded(new, now=now) == []
    assert os.path.isdir(engines.install_dir(_entries()[1]))


def test_note_loaded_ignores_an_engine_outside_the_store(store, tmp_path):
    _install(_entries()[1], used=0)
    assert engines.note_loaded(str(tmp_path / "elsewhere" / "FusedChromium")) == []
    assert os.path.isdir(engines.install_dir(_entries()[1]))
