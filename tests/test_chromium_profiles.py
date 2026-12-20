"""Browser profiles in the engine (D1741 / SPEC BT-15): which store a
profile's tab uses (`chromium.profile_store`), and the macOS seam that makes
its view (`chromium.mac.make_view`, `profiles_supported`) — the latter
against stub `objc` / `AppKit`, so both run on every OS."""
import importlib
import os
import sys
import types

import pytest

from fused_render import chromium

PID = "bp_0123456789ab"


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    return tmp_path


def _profiles_module(monkeypatch, module):
    """Make `fused_render.shell.browser_profiles` ``module`` (None: absent)."""
    import fused_render.shell as shell

    monkeypatch.setitem(sys.modules, "fused_render.shell.browser_profiles", module)
    if module is None:
        monkeypatch.delattr(shell, "browser_profiles", raising=False)
    else:
        monkeypatch.setattr(shell, "browser_profiles", module, raising=False)


# ---- ids and stores ---------------------------------------------------------------

@pytest.mark.parametrize("value", [
    None, "", 5, "bp_0123456789a", "bp_0123456789abc", "bp_0123456789AB", "xp_0123456789ab",
    "bp_../../etc/x", "bp_0123456789ab/", " bp_0123456789ab", "bp_0123456789ab\n"])
def test_only_a_well_formed_id_is_a_profile_id(value):
    assert not chromium.valid_profile_id(value)


def test_a_profiles_store_is_a_direct_child_of_the_engine_root(home):
    store = chromium.profile_engine_dir(PID)
    assert store == os.path.join(chromium.profile_dir(), "tab-" + PID)
    assert os.path.dirname(store) == chromium.profile_dir()
    with pytest.raises(ValueError):
        chromium.profile_engine_dir("bp_../x")


def test_without_the_profiles_module_an_id_has_its_own_store_and_none_the_global(home, monkeypatch):
    _profiles_module(monkeypatch, None)
    assert chromium.profile_store(PID) == chromium.profile_engine_dir(PID)
    assert chromium.profile_store(None) is None


def test_the_profiles_module_decides_when_it_is_there(home, monkeypatch, tmp_path):
    asked = []
    store = str(tmp_path / "home" / "chromium" / "profile" / "tab-bp_aaaaaaaaaaaa")

    def engine_store(pid):
        asked.append(pid)
        return store if pid is None else None

    _profiles_module(monkeypatch, types.SimpleNamespace(engine_store=engine_store))
    # None in = the default profile, whose store the module knows.
    assert chromium.profile_store(None) == store
    # None out = the global store (the feature off, say).
    assert chromium.profile_store(PID) is None
    assert asked == [None, PID]


def test_an_invalid_id_never_reaches_a_path(home, monkeypatch):
    asked = []
    _profiles_module(monkeypatch, types.SimpleNamespace(engine_store=asked.append))
    with pytest.raises(ValueError):
        chromium.profile_store("../Default")
    _profiles_module(monkeypatch, None)
    with pytest.raises(ValueError):
        chromium.profile_store("bp_nothex000000")
    assert asked == []


# ---- the macOS seam ---------------------------------------------------------------

class _Engine:
    def __init__(self, root, profiles_api=True):
        self.root = root
        self.in_use = set()
        if not profiles_api:
            self.isProfileInUse_ = None

    def respondsToSelector_(self, sel):
        return sel == b"isProfileInUse:" and getattr(self, "isProfileInUse_", None) is not None

    def validProfilePath_(self, path):
        path = os.path.normpath(path)
        name = os.path.basename(path)
        if os.path.dirname(path) != self.root or name.startswith(".") or name.lower() == "default":
            return None
        return path

    def isProfileInUse_(self, path):
        return path in self.in_use


class _ViewClass:
    """FRChromiumView's class: which initialisers it answers, and what they
    were called with."""

    def __init__(self, profiles=True, refuse=False):
        self.profiles, self.refuse, self.made = profiles, refuse, []

    def instancesRespondToSelector_(self, sel):
        return self.profiles and sel == b"initWithFrame:engine:profilePath:"

    def alloc(self):
        cls = self

        class _Alloc:
            def initWithFrame_engine_(self, frame, engine):
                cls.made.append(("global", frame))
                return "view"

            def initWithFrame_engine_profilePath_(self, frame, engine, path):
                if cls.refuse:
                    return None
                cls.made.append(("profile", path))
                return "profile view"

        return _Alloc()


@pytest.fixture
def mac(monkeypatch):
    objc = types.ModuleType("objc")
    objc.selector = lambda fn, selector=None, signature=None: fn
    objc.super = super
    objc.nosuchclass_error = LookupError
    classes = {}

    def look_up(name):
        if name not in classes:
            raise LookupError(name)
        return classes[name]

    objc.lookUpClass = look_up

    class NSObject:
        @classmethod
        def alloc(cls):
            return cls()

    appkit = types.ModuleType("AppKit")
    appkit.NSObject = NSObject
    for name in ("NSAlert", "NSAlertFirstButtonReturn", "NSMakeRect", "NSModalResponseOK",
                 "NSOpenPanel", "NSTextField"):
        setattr(appkit, name, object())
    for name, mod in (("objc", objc), ("AppKit", appkit)):
        monkeypatch.setitem(sys.modules, name, mod)
    import fused_render.chromium as pkg

    monkeypatch.delitem(sys.modules, "fused_render.chromium.mac", raising=False)
    monkeypatch.delattr(pkg, "mac", raising=False)
    import fused_render.chromium.mac as m

    importlib.reload(m)
    monkeypatch.setitem(sys.modules, "fused_render.chromium.mac", m)
    monkeypatch.setattr(pkg, "mac", m, raising=False)
    m._loaded.clear()
    m._classes = classes
    return m


def test_no_engine_or_an_old_one_has_no_profiles(mac, tmp_path):
    assert mac.profiles_supported() is False                 # no engine yet
    mac._loaded["engine"] = _Engine(str(tmp_path))
    mac._classes["FRChromiumView"] = _ViewClass(profiles=False)
    assert mac.profiles_supported() is False                 # an engine without the selector
    mac._classes["FRChromiumView"] = _ViewClass()
    assert mac.profiles_supported() is True


def test_make_view_puts_a_profile_in_its_own_store_and_never_the_global_one(mac, tmp_path):
    root = str(tmp_path / "root")
    mac._loaded["engine"] = _Engine(root)
    views = mac._classes["FRChromiumView"] = _ViewClass()
    assert mac.make_view("frame") == "view"                   # no profile: the global store
    store = os.path.join(root, "tab-" + PID)
    assert mac.make_view("frame", store) == "profile view"
    assert views.made == [("global", "frame"), ("profile", store)]
    assert os.path.isdir(store) and (os.stat(store).st_mode & 0o777) == 0o700
    # A store outside the root is refused before anything is made on disk…
    with pytest.raises(RuntimeError):
        mac.make_view("frame", str(tmp_path / "elsewhere"))
    assert not (tmp_path / "elsewhere").exists()
    # …the engine refusing the store is an error, not the global store…
    views.refuse = True
    with pytest.raises(RuntimeError):
        mac.make_view("frame", store)
    # …and so is an engine without profiles.
    mac._classes["FRChromiumView"] = _ViewClass(profiles=False)
    with pytest.raises(RuntimeError):
        mac.make_view("frame", store)
    assert views.made == [("global", "frame"), ("profile", store)]


def test_a_store_is_in_use_unless_the_engine_says_no(mac, tmp_path):
    assert mac.profile_in_use("/x") is True                  # no engine: unknown
    eng = mac._loaded["engine"] = _Engine(str(tmp_path))
    eng.in_use.add("/busy")
    assert mac.profile_in_use("/busy") is True
    assert mac.profile_in_use("/free") is False
    mac._loaded["engine"] = _Engine(str(tmp_path), profiles_api=False)
    assert mac.profile_in_use("/free") is True               # an old engine: unknown


def test_the_profiles_start_up_chores_never_stop_the_engine(mac, monkeypatch):
    seen = []
    _profiles_module(monkeypatch, types.SimpleNamespace(before_engine_start=seen.append))
    mac._before_engine_start("/root")
    assert seen == ["/root"]

    def boom(_root):
        raise OSError("disk full")

    _profiles_module(monkeypatch, types.SimpleNamespace(before_engine_start=boom))
    mac._before_engine_start("/root")                        # logged, not raised
    _profiles_module(monkeypatch, types.SimpleNamespace())
    mac._before_engine_start("/root")                        # no hook: nothing
    _profiles_module(monkeypatch, None)
    mac._before_engine_start("/root")                        # no module: nothing


# ---- the store release seam (one process: server thread -> main thread) -----------


@pytest.fixture
def main_thread(monkeypatch):
    """Stub `Foundation.NSThread` / `PyObjCTools.AppHelper`: the caller is
    not the main thread; `callAfter` runs its function on another thread,
    as AppKit's run loop would."""
    import threading

    foundation = types.ModuleType("Foundation")
    state = {"main": False, "calls": 0}
    foundation.NSThread = types.SimpleNamespace(isMainThread=lambda: state["main"])
    tools = types.ModuleType("PyObjCTools")
    helper = types.ModuleType("PyObjCTools.AppHelper")

    def call_after(fn):
        state["calls"] += 1
        threading.Thread(target=fn).start()

    helper.callAfter = call_after
    tools.AppHelper = helper
    for name, mod in (("Foundation", foundation), ("PyObjCTools", tools),
                      ("PyObjCTools.AppHelper", helper)):
        monkeypatch.setitem(sys.modules, name, mod)
    return state


def test_the_engine_registers_its_store_release_with_the_profiles_module(mac, monkeypatch):
    seen = []
    _profiles_module(monkeypatch, types.SimpleNamespace(set_store_release=seen.append))
    mac._register_store_release()
    assert seen == [mac.release_store]
    mac.shutdown()
    assert seen == [mac.release_store, None]


def test_release_store_asks_the_engine_on_the_main_thread(mac, main_thread, monkeypatch, tmp_path):
    monkeypatch.setattr(mac, "RELEASE_GRACE_S", 0.01)
    monkeypatch.setattr(mac, "RELEASE_WAIT_S", 0.05)
    eng = mac._loaded["engine"] = _Engine(str(tmp_path))
    assert mac.release_store("/free") is True
    assert main_thread["calls"] == 2                         # asked, then asked again after the grace
    eng.in_use.add("/busy")
    assert mac.release_store("/busy") is False               # still held: the next start removes it
    main_thread["main"] = True
    assert mac.release_store("/free") is False               # never waits on the main thread


def test_a_deleted_profiles_store_goes_through_the_registered_release(
        mac, main_thread, monkeypatch, tmp_path):
    """The two halves together: `browser_profiles.delete` -> `purge_store`
    -> the engine's `release_store` -> `isProfileInUse:`."""
    from fused_render.shell import browser_profiles as bp
    from fused_render.shell import prefs

    _profiles_module(monkeypatch, bp)
    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "Fused"))
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    (tmp_path / "Fused").mkdir()
    monkeypatch.setattr(bp, "_STORE_RELEASE", None)
    bp._RECONCILED.update(at=None, root=None)
    bp._LIST_MEMO.update(key=None, rows=[])
    monkeypatch.setattr(mac, "RELEASE_GRACE_S", 0.01)
    monkeypatch.setattr(mac, "RELEASE_WAIT_S", 0.05)
    from fused_render.server import fs_mutate

    def trash(body, x_fused):
        import shutil

        shutil.rmtree(body["path"])
        return {"ok": True}

    monkeypatch.setattr(fs_mutate, "api_fs_delete", trash)
    prefs.write_pref("browser_tabs_enabled", True)
    bp.ensure_default()
    busy, _ = bp.create("Busy")
    free, _ = bp.create("Free")
    eng = mac._loaded["engine"] = _Engine(chromium.profile_dir())
    mac._register_store_release()
    for row in (busy, free):
        os.makedirs(bp.store_dir(row["id"]))
    eng.in_use.add(bp.store_dir(busy["id"]))
    assert bp.delete(free["id"])[0]["store"] == "removed"
    assert not os.path.exists(bp.store_dir(free["id"]))
    assert bp.delete(busy["id"])[0]["store"] == "pending"
    assert os.path.isdir(bp.store_dir(busy["id"]))
    bp.before_engine_start(chromium.profile_dir())           # the next start
    assert not os.path.exists(bp.store_dir(busy["id"]))
