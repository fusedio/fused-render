"""Browser-tab profiles (fused_render/browser_tabs/profiles.py): the registry,
id validation, grants, the seal state machine and the "signed in to" list.

The state machine runs against a fake sealer, a fake "files released" probe and
a fake clock whose sleep advances it: no real sleeps, no keychain. One test
round-trips the real tar + openssl pipeline with a fixed key in place of the
Keychain one (the Keychain is macOS-only; the scheme itself is not).
"""
import os
import shutil
import sqlite3
import stat
import sys
import threading

import pytest

from fused_render import chromium
from fused_render.bots import browser as bbrowser
from fused_render.browser_tabs import profiles as P


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    P.reset_for_tests()
    yield tmp_path / "home"
    P.reset_for_tests()


class FakeSealer:
    """seal: archive marker + plaintext gone; unseal: folder back with what was sealed."""

    def __init__(self, monkeypatch, fail_seal=False):
        self.sealed, self.unsealed = [], []
        self.fail_seal = fail_seal
        monkeypatch.setattr(P, "seal_folder", self.seal)
        monkeypatch.setattr(P, "unseal_folder", self.unseal)

    def seal(self, folder, enc):
        if self.fail_seal:
            raise RuntimeError("no keychain")
        self.sealed.append(folder)
        names = sorted(os.listdir(folder))
        with open(enc, "w", encoding="utf-8") as f:
            f.write("\n".join(names))
        shutil.rmtree(folder)

    def unseal(self, enc, folder):
        self.unsealed.append(folder)
        os.makedirs(folder)
        with open(enc, encoding="utf-8") as f:
            for n in filter(None, f.read().split("\n")):
                open(os.path.join(folder, n), "w").close()


class FakeClock:
    def __init__(self, monkeypatch):
        self.now = 0.0
        self.sleeps = 0
        monkeypatch.setattr(P, "_clock", lambda: self.now)
        monkeypatch.setattr(P, "_sleep", self.sleep)

    def sleep(self, s):
        self.sleeps += 1
        self.now += s


def _touch(path, name="Cookies"):
    os.makedirs(path, exist_ok=True)
    open(os.path.join(path, name), "w").close()


def _mode(path):
    return stat.S_IMODE(os.stat(path).st_mode)


# -- registry -------------------------------------------------------------------


def test_create_list_get_rename_and_paths(home):
    p = P.create("  Work   stuff ")
    assert p["name"] == "Work stuff"
    assert p["encrypt"] is False and p["grants"] == [] and p["open"] is False and p["sealed"] is False
    assert P.PROFILE_ID_RE.fullmatch(p["id"])
    assert [x["id"] for x in P.list_profiles()] == [p["id"]]
    assert P.get(p["id"])["name"] == "Work stuff"
    assert P.rename(p["id"], "x" * 80)["name"] == "x" * 60
    # Engine folder: a direct child of the engine root; metadata outside it.
    assert os.path.dirname(P.cache_path(p["id"])) == chromium.profile_dir()
    assert os.path.basename(P.cache_path(p["id"])) == "tab-" + p["id"]
    assert os.path.isfile(os.path.join(str(home), "browser_tabs", "profiles", p["id"], "profile.json"))
    assert not P.meta_path(p["id"]).startswith(chromium.profile_dir())
    assert P.downloads_dir(p["id"]) == os.path.join(str(home), "browser_tabs", "downloads", p["id"])
    assert _mode(P.profile_dir(p["id"])) == 0o700


def test_names_must_not_be_empty():
    with pytest.raises(P.ProfileError):
        P.create("   ")
    p = P.create("ok")
    with pytest.raises(P.ProfileError):
        P.rename(p["id"], "\n\t")
    with pytest.raises(P.ProfileError):
        P.create("ok", encrypt="yes")


@pytest.mark.parametrize("bad", ["../etc", "bp_../../x", "bp_0123456789AB", "bp_0123456789a", "bp_0123456789abc",
                                 "bp_0123456789ab/..", "", None, 5, "/bp_0123456789ab"])
def test_bad_ids_never_reach_the_filesystem(bad):
    assert P.get(bad) is None
    for fn in (lambda: P.cache_path(bad), lambda: P.downloads_dir(bad), lambda: P.rename(bad, "x"),
               lambda: P.delete(bad), lambda: P.acquire(bad), lambda: P.set_grants(bad, []),
               lambda: P.set_encrypt(bad, True)):
        with pytest.raises(P.UnknownProfile):
            fn()
    assert P.allowed(bad, {"kind": "task", "id": "t1"}) is False


def test_a_well_formed_but_unknown_id_is_unknown():
    with pytest.raises(P.UnknownProfile):
        P.rename("bp_0123456789ab", "x")
    assert P.get("bp_0123456789ab") is None


def test_delete_removes_metadata_archive_engine_folder_and_downloads(monkeypatch):
    FakeSealer(monkeypatch)
    p = P.create("a", encrypt=True)
    pid = p["id"]
    cache = P.acquire(pid)
    _touch(cache)
    _touch(P.downloads_dir(pid), "file.pdf")
    with pytest.raises(P.ProfileBusy):
        P.delete(pid)
    P.release(pid, files_released=lambda: True)
    assert os.path.exists(P.sealed_path(pid))
    P.delete(pid)
    assert P.get(pid) is None and P.list_profiles() == []
    for path in (cache, P.downloads_dir(pid), P.profile_dir(pid)):
        assert not os.path.exists(path)


# -- grants ---------------------------------------------------------------------


def test_grants_default_deny_exact_and_wildcard():
    pid = P.create("g")["id"]
    expert = {"kind": "expert", "id": "researcher"}
    task = {"kind": "task", "id": "sess-1"}
    assert P.grants(pid) == [] and not P.allowed(pid, expert) and not P.allowed(pid, task)
    P.set_grants(pid, [expert, expert])
    assert P.grants(pid) == [expert]  # deduped
    assert P.allowed(pid, expert) and not P.allowed(pid, task)
    assert not P.allowed(pid, {"kind": "expert", "id": "other"})
    P.set_grants(pid, [{"kind": "task", "id": "*"}])
    assert P.allowed(pid, task) and P.allowed(pid, {"kind": "task", "id": "sess-2"})
    assert not P.allowed(pid, expert)  # a wildcard covers its own kind only
    # An agent is never "*", and a malformed agent is refused.
    for agent in ({"kind": "task", "id": "*"}, {"kind": "bot", "id": "x"}, {"kind": "task"}, None, "task"):
        assert P.allowed(pid, agent) is False
    P.set_grants(pid, [])
    assert not P.allowed(pid, task)


@pytest.mark.parametrize("bad", [
    [{"kind": "bot", "id": "x"}], [{"kind": "expert"}], [{"kind": "expert", "id": ""}],
    [{"kind": "expert", "id": "../x"}], [{"kind": "task", "id": 3}], ["expert:x"], {"kind": "task", "id": "x"},
    [{"kind": "task", "id": "a b"}],
])
def test_bad_grants_are_refused_and_nothing_changes(bad):
    pid = P.create("g")["id"]
    P.set_grants(pid, [{"kind": "expert", "id": "e"}])
    with pytest.raises(P.ProfileError):
        P.set_grants(pid, bad)
    assert P.grants(pid) == [{"kind": "expert", "id": "e"}]


def test_hand_edited_junk_grants_fail_closed():
    pid = P.create("g")["id"]
    m = P._read(pid)
    m["grants"] = [{"kind": "root", "id": "*"}, "x", {"kind": "task", "id": "ok"}]
    P._write(pid, m)
    assert P.grants(pid) == [{"kind": "task", "id": "ok"}]
    assert not P.allowed(pid, {"kind": "expert", "id": "x"})
    assert P.allowed(pid, {"kind": "task", "id": "ok"})


# -- seal state machine ---------------------------------------------------------


def test_last_release_seals_once_files_are_released(monkeypatch):
    s = FakeSealer(monkeypatch)
    pid = P.create("s", encrypt=True)["id"]
    cache = P.acquire(pid)
    assert cache == P.cache_path(pid) and os.path.isdir(cache) and _mode(cache) == 0o700
    assert os.path.isdir(P.downloads_dir(pid))
    _touch(cache)
    assert P.open_count(pid) == 1 and P.get(pid)["open"] is True
    P.release(pid, files_released=lambda: True)
    assert s.sealed == [cache]
    assert not os.path.exists(cache) and os.path.exists(P.sealed_path(pid))
    got = P.get(pid)
    assert got["sealed"] is True and got["open"] is False and got["seal_pending"] is False


def test_no_seal_while_a_second_tab_is_open(monkeypatch):
    s = FakeSealer(monkeypatch)
    pid = P.create("s", encrypt=True)["id"]
    P.acquire(pid)
    P.acquire(pid)
    probed = []
    P.release(pid, files_released=lambda: probed.append(1) or True)
    assert P.open_count(pid) == 1 and s.sealed == [] and probed == []
    P.release(pid, files_released=lambda: True)
    assert len(s.sealed) == 1


def test_wait_polls_until_released_without_real_sleeps(monkeypatch):
    s = FakeSealer(monkeypatch)
    clock = FakeClock(monkeypatch)
    pid = P.create("s", encrypt=True)["id"]
    P.acquire(pid)
    answers = iter([False, False, True])
    P.release(pid, files_released=lambda: next(answers), timeout_s=10, poll_s=0.5)
    assert clock.sleeps == 2 and len(s.sealed) == 1


def test_timeout_leaves_the_folder_plaintext_and_pending_then_a_retry_seals(monkeypatch):
    s = FakeSealer(monkeypatch)
    clock = FakeClock(monkeypatch)
    pid = P.create("s", encrypt=True)["id"]
    cache = P.acquire(pid)
    _touch(cache)
    P.release(pid, files_released=lambda: False, timeout_s=1.0, poll_s=0.25)
    assert clock.sleeps == 4
    assert s.sealed == [] and os.path.isdir(cache)
    got = P.get(pid)
    assert got["seal_pending"] is True and got["sealed"] is False
    # Still held: an explicit retry leaves it alone.
    monkeypatch.setattr(P, "folder_released", lambda path: False)
    assert P.seal_pending() == 0 and os.path.isdir(cache)
    monkeypatch.setattr(P, "folder_released", lambda path: path == cache)
    assert P.seal_pending() == 1
    assert s.sealed == [cache] and P.get(pid)["sealed"] is True and P.get(pid)["seal_pending"] is False


def test_another_profiles_release_retries_a_pending_seal(monkeypatch):
    s = FakeSealer(monkeypatch)
    FakeClock(monkeypatch)
    a = P.create("a", encrypt=True)["id"]
    b = P.create("b")["id"]
    _touch(P.acquire(a))
    P.release(a, files_released=lambda: False, timeout_s=0.2, poll_s=0.1)
    assert P.get(a)["seal_pending"] is True
    monkeypatch.setattr(P, "folder_released", lambda path: True)
    P.acquire(b)
    assert P.wait_background(10)
    assert s.sealed == [P.cache_path(a)] and P.get(a)["sealed"] is True


def test_opening_a_tab_never_waits_on_another_profiles_seal(monkeypatch):
    s = FakeSealer(monkeypatch)
    FakeClock(monkeypatch)
    a = P.create("a", encrypt=True)["id"]
    b = P.create("b")["id"]
    _touch(P.acquire(a))
    P.release(a, files_released=lambda: False, timeout_s=0.2, poll_s=0.1)  # left pending
    monkeypatch.setattr(P, "folder_released", lambda path: True)
    sealing, gate = threading.Event(), threading.Event()
    real_seal = s.seal

    def slow_seal(folder, enc):
        sealing.set()
        assert gate.wait(10)
        real_seal(folder, enc)

    monkeypatch.setattr(P, "seal_folder", slow_seal)
    got = []
    opener = threading.Thread(target=lambda: got.append(P.acquire(b)))
    opener.start()
    assert sealing.wait(10)   # the retry of a's seal is running ...
    opener.join(10)
    returned_while_sealing = list(got)  # ... and b's acquire is back already
    gate.set()
    assert P.wait_background(10)
    assert returned_while_sealing == [P.cache_path(b)]
    assert P.get(a)["sealed"] is True


def test_reopen_during_the_wait_cancels_the_seal(monkeypatch):
    s = FakeSealer(monkeypatch)
    FakeClock(monkeypatch)
    pid = P.create("s", encrypt=True)["id"]
    _touch(P.acquire(pid))

    def probe():
        P.acquire(pid)  # a new tab opens while the last one's files are still held
        return False

    P.release(pid, files_released=probe, timeout_s=5, poll_s=0.1)
    assert s.sealed == [] and P.open_count(pid) == 1 and P.get(pid)["seal_pending"] is False


def test_acquire_unseals_a_sealed_profile(monkeypatch):
    s = FakeSealer(monkeypatch)
    pid = P.create("s", encrypt=True)["id"]
    cache = P.acquire(pid)
    _touch(cache)
    P.release(pid, files_released=lambda: True)
    assert P.get(pid)["sealed"] is True
    assert P.acquire(pid) == cache
    assert s.unsealed == [cache]
    assert os.path.isfile(os.path.join(cache, "Cookies")) and not os.path.exists(P.sealed_path(pid))
    assert P.get(pid)["sealed"] is False and P.open_count(pid) == 1


def test_a_plaintext_folder_wins_over_a_stale_archive(monkeypatch):
    s = FakeSealer(monkeypatch)
    pid = P.create("s", encrypt=True)["id"]
    _touch(P.cache_path(pid))
    open(P.sealed_path(pid), "w").close()
    P.acquire(pid)
    assert s.unsealed == [] and not os.path.exists(P.sealed_path(pid))


def test_encrypt_off_never_seals(monkeypatch):
    s = FakeSealer(monkeypatch)
    pid = P.create("s")["id"]
    _touch(P.acquire(pid))
    P.release(pid, files_released=lambda: True)
    assert s.sealed == [] and os.path.isdir(P.cache_path(pid))


def test_a_failed_seal_keeps_plaintext_and_is_pending(monkeypatch):
    FakeSealer(monkeypatch, fail_seal=True)
    pid = P.create("s", encrypt=True)["id"]
    _touch(P.acquire(pid))
    P.release(pid, files_released=lambda: True)
    assert os.path.isdir(P.cache_path(pid)) and P.get(pid)["seal_pending"] is True


def test_an_unbalanced_release_is_ignored(monkeypatch):
    s = FakeSealer(monkeypatch)
    pid = P.create("s", encrypt=True)["id"]
    P.release(pid, files_released=lambda: True)
    assert P.open_count(pid) == 0 and s.sealed == []


def test_turning_encrypt_on_seals_a_closed_profile_and_off_unseals(monkeypatch):
    s = FakeSealer(monkeypatch)
    monkeypatch.setattr(P, "folder_released", lambda path: True)
    pid = P.create("s")["id"]
    _touch(P.acquire(pid))
    P.release(pid)
    assert P.set_encrypt(pid, True)["sealed"] is True and len(s.sealed) == 1
    got = P.set_encrypt(pid, False)
    assert got["sealed"] is False and got["encrypt"] is False and len(s.unsealed) == 1
    assert os.path.isfile(os.path.join(P.cache_path(pid), "Cookies"))


def test_turning_encrypt_on_while_open_waits_for_the_last_close(monkeypatch):
    s = FakeSealer(monkeypatch)
    pid = P.create("s")["id"]
    _touch(P.acquire(pid))
    assert P.set_encrypt(pid, True)["sealed"] is False and s.sealed == []
    P.release(pid, files_released=lambda: True)
    assert len(s.sealed) == 1


def test_turning_encrypt_on_while_the_folder_is_held_marks_it_pending(monkeypatch):
    s = FakeSealer(monkeypatch)
    monkeypatch.setattr(P, "folder_released", lambda path: False)
    pid = P.create("s")["id"]
    _touch(P.cache_path(pid))
    got = P.set_encrypt(pid, True)
    assert got["encrypt"] is True and got["seal_pending"] is True and s.sealed == []


def test_a_seal_that_fails_when_turning_encrypt_on_keeps_the_flag_off(monkeypatch):
    FakeSealer(monkeypatch, fail_seal=True)
    monkeypatch.setattr(P, "folder_released", lambda path: True)
    pid = P.create("s")["id"]
    _touch(P.cache_path(pid))
    with pytest.raises(P.ProfileError):
        P.set_encrypt(pid, True)
    assert P.get(pid)["encrypt"] is False and os.path.isdir(P.cache_path(pid))


def test_turning_encrypt_on_without_a_keychain_says_so_plainly_and_keeps_the_flag_off(monkeypatch):
    # Linux and Windows have no `security` tool: the refusal names the missing Keychain, not "[Errno 2] … 'security'".
    def no_security():
        raise FileNotFoundError(2, "No such file or directory", "security")

    monkeypatch.setattr(bbrowser, "profile_key", no_security)
    monkeypatch.setattr(P, "folder_released", lambda path: True)
    pid = P.create("s")["id"]
    _touch(P.cache_path(pid))
    with pytest.raises(P.ProfileError) as err:
        P.set_encrypt(pid, True)
    assert "macOS Keychain" in str(err.value) and "Errno" not in str(err.value)
    assert P.get(pid)["encrypt"] is False and os.path.isfile(os.path.join(P.cache_path(pid), "Cookies"))
    assert not os.path.exists(P.sealed_path(pid))


def test_concurrent_acquires_all_count():
    pid = P.create("c")["id"]
    n = 8
    gate = threading.Barrier(n)

    def go():
        gate.wait(timeout=10)
        P.acquire(pid)

    ts = [threading.Thread(target=go) for _ in range(n)]
    for t in ts:
        t.start()
    for t in ts:
        t.join(10)
    assert P.open_count(pid) == n


# -- sites ----------------------------------------------------------------------


def _jar(path, rows):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    con = sqlite3.connect(path)
    con.execute("create table cookies (host_key text, name text)")
    con.executemany("insert into cookies values (?, ?)", rows)
    con.commit()
    con.close()


@pytest.mark.parametrize("where", ["Cookies", os.path.join("Network", "Cookies")])
def test_sites_reads_the_cef_cookie_db(where):
    pid = P.create("s")["id"]
    assert P.sites(pid) == []
    _jar(os.path.join(P.cache_path(pid), where),
         [(".github.com", "user_session"), (".google.com", "NID"), ("www.linkedin.com", "li_at")])
    assert P.sites(pid) == ["LinkedIn", "GitHub"]  # Google's NID alone is an anonymous visit


def test_a_sealed_profile_shows_the_sites_recorded_at_seal(monkeypatch):
    FakeSealer(monkeypatch)
    pid = P.create("s", encrypt=True)["id"]
    _jar(os.path.join(P.acquire(pid), "Cookies"), [(".github.com", "logged_in")])
    P.release(pid, files_released=lambda: True)
    assert P.get(pid)["sealed"] is True
    assert P.sites(pid) == ["GitHub"]


# -- the real seal pipeline and the default probe -------------------------------


@pytest.mark.skipif(not (shutil.which("openssl") and shutil.which("tar")), reason="needs openssl and tar")
def test_real_seal_round_trip_with_a_fixed_key(tmp_path, monkeypatch):
    monkeypatch.setattr(bbrowser, "profile_key", lambda: "ab" * 32)
    folder = tmp_path / "root" / "tab-bp_0123456789ab"
    (folder / "Local Storage").mkdir(parents=True)
    (folder / "Cookies").write_bytes(b"cookie-jar-plaintext-marker")
    (folder / "Local Storage" / "x").write_text("ls")
    (folder / "Cache").mkdir()
    (folder / "Cache" / "big").write_bytes(b"0" * 100)
    enc = tmp_path / "meta" / "profile.enc"
    enc.parent.mkdir()
    P.seal_folder(str(folder), str(enc))
    assert not folder.exists() and enc.is_file() and b"cookie-jar-plaintext-marker" not in enc.read_bytes()
    P.unseal_folder(str(enc), str(folder))
    assert (folder / "Cookies").read_bytes() == b"cookie-jar-plaintext-marker"
    assert (folder / "Local Storage" / "x").read_text() == "ls"
    assert not (folder / "Cache").exists()  # SEAL_SKIP: CEF rebuilds caches
    assert not (enc.parent / "unseal.tmp").exists()
    # A wrong key fails loudly and leaves nothing behind.
    P.seal_folder(str(folder), str(enc))
    monkeypatch.setattr(bbrowser, "profile_key", lambda: "cd" * 32)
    with pytest.raises(RuntimeError):
        P.unseal_folder(str(enc), str(folder))
    assert not folder.exists() and enc.is_file()


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="the /proc probe is Linux's")
def test_folder_released_sees_this_process_holding_a_file(tmp_path):
    folder = tmp_path / "tab-x"
    folder.mkdir()
    f = open(folder / "Cookies", "w")
    try:
        assert P.open_fds_under(str(folder))
        assert P.folder_released(str(folder)) is False
    finally:
        f.close()
    assert P.open_fds_under(str(folder)) == []
    assert P.folder_released(str(folder)) is True
    assert P.folder_released(str(tmp_path / "missing")) is True
    assert os.getpid() in P._process_tree(os.getpid())


# -- sealing never loses a login; delete, sweep and quit (review fixes) ------------------------

needs_tools = pytest.mark.skipif(not (shutil.which("openssl") and shutil.which("tar") and os.name == "posix"),
                                 reason="needs openssl, tar and a POSIX shell")


def _fake_tar(tmp_path, monkeypatch, version: str, body: str):
    """A `tar` first on PATH that reports `version` and runs `body` (sh; $REAL is the real tar)."""
    real = shutil.which("tar")
    bindir = tmp_path / "bin"
    bindir.mkdir(exist_ok=True)
    script = bindir / "tar"
    script.write_text(f"""#!/bin/sh
REAL={real}
if [ "$1" = "--version" ]; then echo "{version}"; exit 0; fi
{body}
""")
    script.chmod(0o755)
    monkeypatch.setenv("PATH", f"{bindir}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setattr(P, "_gnu_tar", {}, raising=False)
    monkeypatch.setattr(bbrowser, "profile_key", lambda: "ab" * 32)


def _plain(tmp_path):
    folder = tmp_path / "root" / "tab-bp_0123456789ab"
    folder.mkdir(parents=True)
    (folder / "Cookies").write_bytes(b"login")
    enc = tmp_path / "meta" / "profile.enc"
    enc.parent.mkdir()
    return folder, enc


# Exit 1 after a real run when creating an archive; otherwise the real tar's answer.
_CREATE_EXITS_1 = '"$REAL" "$@"; rc=$?; case " $* " in *" -cf "*) exit 1;; esac; exit $rc'


@needs_tools
def test_bsdtar_exit_1_is_a_failure_and_the_plaintext_stays(tmp_path, monkeypatch):
    _fake_tar(tmp_path, monkeypatch, "bsdtar 3.5.3 - libarchive 3.5.3", _CREATE_EXITS_1)
    folder, enc = _plain(tmp_path)
    with pytest.raises(RuntimeError, match="tar 1"):
        P.seal_folder(str(folder), str(enc))
    assert (folder / "Cookies").read_bytes() == b"login"
    assert not enc.exists() and not os.path.exists(str(enc) + ".tmp")


@needs_tools
def test_gnu_tar_exit_1_means_a_file_changed_and_is_accepted(tmp_path, monkeypatch):
    _fake_tar(tmp_path, monkeypatch, "tar (GNU tar) 1.34", _CREATE_EXITS_1)
    folder, enc = _plain(tmp_path)
    P.seal_folder(str(folder), str(enc))
    assert not folder.exists() and enc.is_file()


@needs_tools
def test_an_archive_that_does_not_read_back_keeps_the_plaintext(tmp_path, monkeypatch):
    _fake_tar(tmp_path, monkeypatch, "tar (GNU tar) 1.34",
              'case " $* " in *" -tf "*) cat >/dev/null; exit 2;; esac; exec "$REAL" "$@"')
    folder, enc = _plain(tmp_path)
    with pytest.raises(RuntimeError, match="did not read back"):
        P.seal_folder(str(folder), str(enc))
    assert (folder / "Cookies").read_bytes() == b"login" and not enc.exists()


@needs_tools
def test_a_chatty_tar_does_not_stall_the_seal(tmp_path, monkeypatch):
    # 300 KB on stderr before any output: a stderr pipe nobody drains while openssl is awaited fills up and
    # tar never reaches its archive (a deadlock until the seal's timeout).
    _fake_tar(tmp_path, monkeypatch, "tar (GNU tar) 1.34",
              'head -c 300000 /dev/zero | tr "\\0" x >&2; exec "$REAL" "$@"')
    folder, enc = _plain(tmp_path)
    done = []
    th = threading.Thread(target=lambda: (P.seal_folder(str(folder), str(enc)), done.append(True)), daemon=True)
    th.start()
    th.join(30)  # a liveness bound for the failing case
    assert done and enc.is_file() and not folder.exists()


@needs_tools
def test_a_delete_that_stops_halfway_never_shadows_the_archive(tmp_path, monkeypatch):
    monkeypatch.setattr(bbrowser, "profile_key", lambda: "ab" * 32)
    monkeypatch.setattr(P, "folder_released", lambda path: True)
    pid = P.create("enc", encrypt=True)["id"]
    cache = P.acquire(pid)
    _touch(cache, "Cookies")
    with open(os.path.join(cache, "Cookies"), "wb") as f:
        f.write(b"the-login")
    _touch(cache, "Preferences")
    real_rmtree = shutil.rmtree
    partial = [True]

    def half_rmtree(path, ignore_errors=False, **kw):
        if partial[0] and "tab-bp_" in os.path.basename(str(path)):
            os.remove(os.path.join(path, "Cookies"))  # stops after one file (a busy file, a crash)
            return
        real_rmtree(path, ignore_errors=ignore_errors, **kw)

    monkeypatch.setattr(shutil, "rmtree", half_rmtree)
    P.release(pid, files_released=lambda: True)
    partial[0] = False
    assert not os.path.exists(cache)          # nothing half-deleted under the live name
    assert P.get(pid)["sealed"] is True
    leftovers = [n for n in os.listdir(chromium.profile_dir()) if n.startswith("trash-")]
    assert len(leftovers) == 1
    P.acquire(pid)                            # next use: unsealed from the archive, trash cleaned
    with open(os.path.join(cache, "Cookies"), "rb") as f:
        assert f.read() == b"the-login"
    assert [n for n in os.listdir(chromium.profile_dir()) if n.startswith("trash-")] == []


class _ProbingHost:
    def __init__(self, answers):
        self.answers = list(answers)
        self.seen = []

    def release_probe(self, cache_path):
        def probe():
            self.seen.append(os.path.isdir(cache_path))
            return self.answers.pop(0) if self.answers else True
        return probe


def test_delete_waits_for_the_engine_to_let_go_then_removes(monkeypatch):
    from fused_render.browser_tabs import host

    clock = FakeClock(monkeypatch)
    h = _ProbingHost([False, False, True])
    monkeypatch.setattr(host, "get_host", lambda: h)
    pid = P.create("p")["id"]
    _touch(P.acquire(pid))
    P.release(pid)
    P.delete(pid)
    assert h.seen == [True, True, True]  # asked while the folder was still there, until it said free
    assert clock.sleeps == 2 and not os.path.exists(P.cache_path(pid))
    # Bounded: an engine that never lets go does not hold the delete forever.
    h2 = _ProbingHost([False] * 1000)
    monkeypatch.setattr(host, "get_host", lambda: h2)
    pid = P.create("q")["id"]
    _touch(P.acquire(pid))
    P.release(pid)
    P.delete(pid, timeout_s=1.0)
    assert not os.path.exists(P.cache_path(pid)) and P.get(pid) is None
    assert len(h2.seen) <= 1.0 / P.POLL_S + 2


def test_delete_forgets_the_profiles_tab_records(monkeypatch):
    from fused_render.browser_tabs import tabs

    gone = []
    monkeypatch.setattr(tabs, "forget_profile", gone.append)
    pid = P.create("p")["id"]
    P.delete(pid)
    assert gone == [pid]


def test_the_sweep_removes_only_orphaned_engine_folders_and_trash(monkeypatch):
    live = P.create("live")["id"]
    _touch(P.cache_path(live))
    root = chromium.profile_dir()
    for n in ("tab-bp_aaaaaaaaaaaa", "trash-tab-bp_bbbbbbbbbbbb-0123abcd", "Default", "tab-bp_short",
              "tab-bp_AAAAAAAAAAAA", "trash-something"):
        _touch(os.path.join(root, n))
    assert P.seal_pending() == 0
    left = sorted(os.listdir(root))
    assert left == sorted([f"tab-{live}", "Default", "tab-bp_short", "tab-bp_AAAAAAAAAAAA", "trash-something"])


def test_quit_seals_every_encrypted_profile_whatever_the_counts_say(monkeypatch):
    s = FakeSealer(monkeypatch)
    FakeClock(monkeypatch)
    monkeypatch.setattr(P, "folder_released", lambda path: True)
    a = P.create("a", encrypt=True)["id"]
    b = P.create("b")["id"]
    c = P.create("c", encrypt=True)["id"]
    _touch(P.acquire(a))   # still "open": the host's shutdown never released it
    _touch(P.acquire(b))
    assert P.seal_at_quit(5.0) == 1
    assert s.sealed == [P.cache_path(a)] and P.get(a)["sealed"] is True
    assert os.path.isdir(P.cache_path(b)) and not os.path.exists(P.cache_path(c))


def test_quit_never_seals_a_held_folder_and_is_bounded(monkeypatch):
    s = FakeSealer(monkeypatch)
    clock = FakeClock(monkeypatch)
    monkeypatch.setattr(P, "folder_released", lambda path: False)
    a = P.create("a", encrypt=True)["id"]
    _touch(P.acquire(a))
    assert P.seal_at_quit(2.0) == 0
    assert s.sealed == [] and os.path.isdir(P.cache_path(a)) and clock.now >= 2.0


def test_quit_seals_the_released_profiles_past_one_that_is_still_held(monkeypatch):
    s = FakeSealer(monkeypatch)
    FakeClock(monkeypatch)
    ids = [P.create(n, encrypt=True)["id"] for n in ("a", "b", "c")]
    for pid in ids:
        _touch(P.acquire(pid))
    held = P.cache_path(P.list_profiles()[0]["id"])  # whichever the pass meets first
    monkeypatch.setattr(P, "folder_released", lambda path: path != held)
    assert P.seal_at_quit(2.0) == 2
    assert held not in s.sealed and len(s.sealed) == 2 and os.path.isdir(held)
