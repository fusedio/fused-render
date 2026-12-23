"""Voice signatures for Listen (fused_render/browser_voices.py, SPEC BT-33,
D1798): on this Mac, numpy only, never audio; saved only while
`browser_listen_voices_enabled` is on; forgotten on request, with the
profile, with Clear browsing data and after 180 days unheard; never
exported or shared.

Synthetic voices stand in for people: harmonics of a wandering pitch shaped
by a voice's own formants, syllable-paced. (Measured on macOS voices
offline, see the module docstring; no recordings are committed.)"""
import builtins
import json
import os
import stat
import time

import numpy as np
import pytest

from fused_render import browser_voices as bv

A = [(700, 90), (1200, 110), (2600, 160)]
B = [(320, 60), (2300, 120), (3100, 170)]
C = [(500, 80), (1700, 120), (2500, 150)]


def voice(f0, formants, secs, seed, gain=1.0):
    n = int(16000 * secs)
    t = np.arange(n) / 16000
    f = f0 * (1 + 0.06 * np.sin(2 * np.pi * 0.7 * t + seed))
    ph = np.cumsum(2 * np.pi * f / 16000)
    sig = np.zeros(n)
    for k in range(1, 40):
        fk = k * f
        amp = sum(1 / (1 + ((fk - fc) / bw) ** 2) for fc, bw in formants) / k ** 0.5
        sig += amp * np.sin(k * ph)
    env = 0.35 + 0.65 * (0.5 * (1 + np.sin(2 * np.pi * 3.5 * t + seed)))
    sig = sig * env + 0.002 * np.random.default_rng(seed).standard_normal(n)
    return (gain * 0.3 * sig / np.abs(sig).max() * 32767).astype("<i2").tobytes()


@pytest.fixture
def on(monkeypatch):
    state = {"on": True}
    monkeypatch.setattr(bv, "enabled", lambda: state["on"])
    yield state
    bv._HOOKS.clear()


# ---- the signature ------------------------------------------------------------------------


def test_the_signature_is_deterministic_loudness_free_and_tells_voices_apart():
    pcm = voice(110, A, 5, 1)
    a1, secs = bv.embed(pcm)
    assert len(a1) == bv.DIMS and secs >= 4
    assert np.array_equal(a1, bv.embed(pcm)[0])                       # same audio, same numbers
    quiet, _ = bv.embed(voice(110, A, 5, 1, gain=0.2))
    assert bv.similarity(a1, quiet) > 0.995                          # loudness is not the voice
    a2, _ = bv.embed(voice(118, A, 4, 2))
    b1, _ = bv.embed(voice(210, B, 4, 3))
    assert bv.similarity(a1, a2) >= bv.MATCH > bv.CLUSTER - 0.1 > bv.similarity(a1, b1)
    assert bv.embed(b"\x00" * 64000) == (None, 0.0)                  # silence is no voice
    assert bv.embed(voice(110, A, 0.5, 4))[0] is None                # too short to tell
    assert bv.similarity(a1, [1.0, 2.0]) == 0.0


def test_pooled_statistics_merge_and_come_back_from_the_saved_row():
    x, y = bv.Stats.of(voice(110, A, 6, 1)), bv.Stats.of(voice(112, A, 6, 2))
    both = x.add(y)
    assert both.n == x.n + y.n
    back = bv.Stats.from_row(list(both.vector()), both.seconds)
    assert back.n == both.n and np.allclose(back.vector(), both.vector(), atol=1e-6)


# ---- enrolment, refresh, matching ----------------------------------------------------------


def test_enrolment_needs_20_voiced_seconds_then_refreshes_and_saves_no_audio(tmp_path, on):
    path = str(tmp_path / "calls" / bv.FILE)
    v = bv.Voices(path, "meet.google.com")
    assert v.hear("Ada", voice(110, A, 8, 1)) == "heard" and not os.path.exists(path)
    assert v.known() == 0
    assert v.hear("Ada", voice(112, A, 14, 2)) == "learnt"
    data = json.load(open(path))
    row = data["voices"]["Ada"]
    assert set(data) == {"v", "voices"} and set(row) == {"vector", "seconds", "first", "last", "site"}
    assert len(row["vector"]) == bv.DIMS and row["site"] == "meet.google.com" and row["seconds"] >= bv.ENROL_S
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    assert os.path.getsize(path) < 2500                               # numbers, never audio
    first = row["first"]
    # More speech refreshes it: seconds grow, first heard stays.
    assert v.hear("Ada", voice(108, A, 10, 3)) == "heard"
    assert v.hear("Ada", voice(111, A, 12, 4)) == "learnt"
    row2 = json.load(open(path))["voices"]["Ada"]
    assert row2["seconds"] > row["seconds"] + 19 and row2["first"] == first and row2["last"] >= row["last"]


def test_a_saved_voice_names_a_line_in_a_later_call_else_speaker_n(tmp_path, on):
    path = str(tmp_path / "calls" / bv.FILE)
    first = bv.Voices(path, "meet.google.com")
    assert first.hear("Ada", voice(110, A, 24, 1)) == "learnt"
    first.close()
    later = bv.Voices(path, "zoom.us")
    assert later.known() == 1
    assert later.name_for(voice(116, A, 3, 9)) == ("Ada", "voice")
    assert later.name_for(voice(210, B, 3, 5)) == ("Speaker 1", "cluster")
    assert later.name_for(voice(214, B, 3, 6)) == ("Speaker 1", "cluster")   # the same stranger again
    assert later.name_for(voice(150, C, 3, 7)) == ("Speaker 2", "cluster")
    assert later.name_for(voice(150, C, 0.4, 7)) == (None, None)             # too short to tell
    later.close()
    assert later.known() == 0 and later._clusters == []                      # the call ended


def test_the_person_themself_and_non_names_are_never_learnt(tmp_path, on):
    path = str(tmp_path / "calls" / bv.FILE)
    v = bv.Voices(path, "meet.google.com", me=lambda: "Akshil")
    for name in ("You", "akshil", "Someone", "Speaker 2", "Ada (by voice)", ""):
        assert v.hear(name, voice(110, A, 24, 1)) == "skipped"
    assert v.known() == 0 and not os.path.exists(path)


def test_when_the_voice_is_surely_someone_else_the_page_wins_and_nothing_is_learnt(tmp_path, on):
    path = str(tmp_path / "calls" / bv.FILE)
    v = bv.Voices(path, "meet.google.com")
    assert v.hear("Ada", voice(110, A, 24, 1)) == "learnt"
    assert v.hear("Bo", voice(210, B, 24, 3)) == "learnt"
    # The page says Bo, the audio is surely Ada: nothing learnt for Bo.
    assert v.hear("Bo", voice(114, A, 24, 5)) == "conflict"
    assert bv.similarity(v._learnt["Bo"].vector(), bv.embed(voice(212, B, 4, 6))[0]) >= bv.MATCH
    saved = json.load(open(path))["voices"]
    assert saved["Bo"]["seconds"] < 30 and "Ada" in saved
    # A name the page gives for the first time, with a known voice's sound: not learnt either.
    assert v.hear("Cy", voice(112, A, 24, 7)) == "conflict" and "Cy" not in v._learnt


# ---- the preference --------------------------------------------------------------------------


def test_with_the_preference_off_the_file_is_never_read_or_written(tmp_path, on, monkeypatch):
    path = str(tmp_path / "calls" / bv.FILE)
    bv.Voices(path, "x").hear("Ada", voice(110, A, 24, 1))
    assert os.path.exists(path)
    on["on"] = False
    touched = []
    real_open, real_os_open = builtins.open, os.open
    monkeypatch.setattr(builtins, "open", lambda p, *a, **k: touched.append(p) or real_open(p, *a, **k))
    monkeypatch.setattr(os, "open", lambda p, *a, **k: touched.append(p) or real_os_open(p, *a, **k))
    monkeypatch.setattr(bv, "load", lambda *a, **k: pytest.fail("read while off"))
    monkeypatch.setattr(bv, "save", lambda *a, **k: pytest.fail("written while off"))
    off = bv.Voices(path, "x")
    assert off.known() == 0                                        # the saved Ada is not even read
    assert off.name_for(voice(116, A, 3, 9)) == ("Speaker 1", "cluster")
    other = str(tmp_path / "other" / bv.FILE)
    mem = bv.Voices(other, "x")
    assert mem.hear("Bo", voice(210, B, 24, 3)) == "learnt"
    assert mem.name_for(voice(212, B, 3, 4)) == ("Bo", "voice")    # this call still knows Bo, in memory
    assert bv.listing() == []
    assert not os.path.exists(os.path.dirname(other))
    assert not [p for p in touched if "voices" in str(p)]
    mem.close()
    assert mem.known() == 0                                        # and forgets at the call's end


# ---- forgetting, retention -----------------------------------------------------------------


def _two_profile_files(tmp_path, monkeypatch):
    rows = []
    for pid, name in (("bp_a", "Personal"), ("bp_b", "Work")):
        folder = tmp_path / name
        v = bv.Voices(bv.voices_path(str(folder)), "meet.google.com")
        v.hear("Ada", voice(110, A, 24, 1))
        v.hear("Bo", voice(210, B, 24, 3))
        v.close()
        rows.append((pid, name, str(folder)))
    monkeypatch.setattr(bv, "_profiles", lambda: rows)
    return rows


def test_forget_one_person_then_everyone_and_open_calls_forget_too(tmp_path, on, monkeypatch):
    rows = _two_profile_files(tmp_path, monkeypatch)
    listed = bv.listing()
    assert {(r["profile"], r["name"]) for r in listed} == {("bp_a", "Ada"), ("bp_a", "Bo"), ("bp_b", "Ada"), ("bp_b", "Bo")}
    assert all(set(r) == {"profile", "profile_name", "name", "last", "site"} for r in listed)   # no vector
    live = bv.Voices(bv.voices_path(rows[0][2]), "meet.google.com")
    assert live.known() == 2
    assert bv.forget("bp_a", "Bo") is True
    assert set(json.load(open(bv.voices_path(rows[0][2])))["voices"]) == {"Ada"}
    assert set(json.load(open(bv.voices_path(rows[1][2])))["voices"]) == {"Ada", "Bo"}
    assert live.known() == 1 and live.name_for(voice(212, B, 3, 4))[1] == "cluster"
    assert bv.forget("bp_a", "Nobody") is False
    assert bv.forget_all() == 2
    assert not any(os.path.exists(bv.voices_path(f)) for _, _, f in rows)
    assert live.known() == 0 and bv.listing() == []
    # Forget all works with the preference off too (deleting is not reading).
    _two_profile_files(tmp_path, monkeypatch)
    on["on"] = False
    assert bv.forget_all() == 2


def test_a_voice_not_heard_for_180_days_is_dropped_when_read(tmp_path):
    path = str(tmp_path / "calls" / bv.FILE)
    now = time.time()
    row = {"vector": [0.1] * bv.DIMS, "seconds": 30.0, "first": now - 400 * 86400, "site": "meet.google.com"}
    bv.save(path, {"v": 2, "voices": {"Old": dict(row, last=now - 181 * 86400),
                                      "Recent": dict(row, last=now - 179 * 86400)}})
    assert list(bv.load(path)["voices"]) == ["Recent"]
    assert list(json.load(open(path))["voices"]) == ["Recent"]            # gone from disk too
    bv.save(path, {"v": 2, "voices": {"Old": dict(row, last=now - 200 * 86400)}})
    assert bv.load(path)["voices"] == {} and not os.path.exists(path)


def test_a_broken_file_reads_as_empty_and_junk_rows_are_dropped(tmp_path):
    p = tmp_path / bv.FILE
    p.write_text("{nope")
    assert bv.load(str(p))["voices"] == {}
    ok = {"vector": [0.1] * bv.DIMS, "seconds": 20, "last": time.time()}
    p.write_text(json.dumps({"v": 2, "voices": {"\u202eAda": ok, "Bad": {"vector": [1, 2]}, "": ok,
                                                "Str": dict(ok, vector=["x"] * bv.DIMS)}}))
    assert list(bv.load(str(p))["voices"]) == ["Ada"]


# ---- with the profile, Clear browsing data, never shared ------------------------------------


@pytest.fixture
def profiles_env(tmp_path, monkeypatch):
    from fused_render import claude_session_move, tasks_store
    from fused_render.server.routers import browser_profiles as routes
    from fused_render.shell import browser_profile_history as bph
    from fused_render.shell import browser_profiles as bp
    from fused_render.shell import browser_sites as sites

    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "Fused"))
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    (tmp_path / "Fused").mkdir()
    (tmp_path / "state").mkdir()
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(tmp_path / "state"))
    monkeypatch.setattr(bp, "_STORE_RELEASE", None)
    monkeypatch.setitem(bp._ENGINE, "started", False)
    monkeypatch.setitem(bp._ENGINE, "live", False)
    monkeypatch.setattr(routes, "_engine_supports_profiles", lambda: True)
    monkeypatch.setattr(claude_session_move, "relocate", lambda a, b, **k: {})
    bp._RECONCILED.update(at=None, root=None)
    bp._LIST_MEMO.update(key=None, rows=[])
    sites._WEB_MEMO.update(key=None, data={})
    sites._INNER_SITES.clear()
    bph.forget_index()
    from fastapi.testclient import TestClient

    from fused_render.server import create_app
    from fused_render.shell import prefs

    prefs.write_pref("browser_enabled", True)
    prefs.write_pref("browser_assist_enabled", True)
    personal = bp.ensure_default()
    work, _ = bp.create("Work", "teal")
    return TestClient(create_app(start_dir=str(tmp_path))), bp, personal, work


def _plant(folder):
    path = bv.voices_path(folder)
    bv.save(path, {"v": 2, "voices": {"Ada": {"vector": [0.1] * bv.DIMS, "seconds": 20, "first": 1,
                                              "last": time.time(), "site": "x"}}})
    return path


def test_clear_browsing_data_and_deleting_the_profile_remove_its_voices(profiles_env, tmp_path, monkeypatch):
    from fused_render.server import fs_mutate

    client, bp, personal, work = profiles_env
    H = {"X-Fused": "1"}
    path = _plant(work["path"])
    assert client.post(f"/api/browser/profiles/{work['id']}/reset-store", headers=H).status_code == 200
    assert not os.path.exists(path)
    path = _plant(work["path"])
    client.post("/api/browser/history/clear", headers=H, json={"profile": work["id"], "since": time.time() - 3600})
    assert os.path.exists(path)                                      # a time range keeps them
    client.post("/api/browser/history/clear", headers=H, json={"profile": work["id"]})
    assert not os.path.exists(path)                                  # all time takes them
    path = _plant(work["path"])
    trash = tmp_path / "Trash"
    trash.mkdir()
    monkeypatch.setattr(fs_mutate, "_trash_supported", lambda: True)
    monkeypatch.setattr(fs_mutate, "_move_to_trash", lambda p: os.rename(p, str(trash / os.path.basename(p)))
                        or str(trash / os.path.basename(p)))
    assert client.delete(f"/api/browser/profiles/{work['id']}", headers=H).status_code == 200
    assert not os.path.exists(path)
    assert not [f for _, _, fs in os.walk(trash) for f in fs if f == bv.FILE]   # not even in the Trash


def test_saved_voices_are_listed_and_deleted_while_calls_and_suggestions_is_off(profiles_env):
    """D1815: parking the calls never puts other people's signatures out of
    reach; only Browser off closes the doors (D1803)."""
    from fused_render.shell import prefs

    client, _bp, personal, work = profiles_env
    H = {"X-Fused": "1"}
    paths = [_plant(personal["path"]), _plant(work["path"])]
    voices = lambda: client.get("/api/prefs").json()["browser_listen_voices"]  # noqa: E731
    listed = lambda: [(r["profile"], r["name"]) for r in client.get("/api/browser/listen/voices").json()["voices"]]  # noqa: E731
    forget = lambda body: client.post("/api/browser/listen/voices/forget", json=body, headers=H)  # noqa: E731
    prefs.write_pref("browser_listen_voices_enabled", True)
    assert voices() == {"enabled": True}
    prefs.write_pref("browser_assist_enabled", False)
    assert voices() == {"enabled": False, "stored": True} and not bv.enabled()
    assert sorted(listed()) == sorted([(personal["id"], "Ada"), (work["id"], "Ada")])
    assert forget({"profile": work["id"], "name": "Ada"}).json() == {"forgotten": 1}
    assert not os.path.exists(paths[1]) and voices() == {"enabled": False, "stored": True}
    assert forget({}).json() == {"forgotten": 1}
    assert not os.path.exists(paths[0]) and voices() == {"enabled": False} and listed() == []
    # Remembering itself off: nothing is read, everything can still go.
    prefs.write_pref("browser_listen_voices_enabled", False)
    _plant(work["path"])
    assert listed() == [] and voices() == {"enabled": False, "stored": True}
    assert forget({}).json() == {"forgotten": 1} and voices() == {"enabled": False}
    _plant(work["path"])
    prefs.write_pref("browser_enabled", False)
    assert voices() == {"enabled": False}
    assert client.get("/api/browser/listen/voices").status_code == 409 and forget({}).status_code == 409


def test_the_voices_file_is_never_exported_zipped_or_shared(tmp_path, monkeypatch):
    from fused_render import appfile, export, lan, share_file
    from fused_render.server import fs_mutate

    folder = tmp_path / "Personal"
    (folder / "calls").mkdir(parents=True)
    path = _plant(str(folder))
    (folder / "calls" / "2026-12-23-meet.md").write_text("# Call\n")
    (folder / "index.html").write_text('<script>fused.readFile("calls/voices.json"); '
                                       'fused.readFile("calls/2026-12-23-meet.md")</script>')
    assert bv.is_voices_file(path) and bv.is_voices_file(path.upper().replace("CALLS", "Calls"))
    assert not bv.is_voices_file(str(folder / "voices.json")) and not bv.is_voices_file(None)
    # The app export (.fused) walk.
    monkeypatch.setattr(appfile, "_IgnoreRoots", lambda d: type("R", (), {
        "enter": lambda s, *a: None, "ignored": lambda s, *a: set(), "close": lambda s: None})())
    rels = [rel for _, rel in appfile._iter_app_files(str(folder))]
    assert "calls/2026-12-23-meet.md" in rels and "calls/voices.json" not in rels
    # A page's hosted bundle.
    plan = export.plan_export((folder / "index.html").read_text(), str(folder))
    assert [a.path for a in plan.assets] == ["calls/2026-12-23-meet.md"]
    assert any("voices" in w for w in plan.warnings)
    # Compress a folder.
    import zipfile

    out = str(tmp_path / "p.zip")
    fs_mutate._zip_tree(str(folder), out + ".tmp", out)
    names = zipfile.ZipFile(out + ".tmp").namelist()
    assert "Personal/calls/2026-12-23-meet.md" in names and not [n for n in names if n.endswith(bv.FILE)]
    # Share, and the LAN door.
    assert share_file._resolve_path(path)[0] is None
    assert lan._inside_root(path, [str(tmp_path)]) is False


# ---- review hardening: races, deletion failures, aliases -----------------------------------


def test_a_forget_while_an_enrolment_is_in_flight_never_puts_it_back(tmp_path, on, monkeypatch):
    path = str(tmp_path / "calls" / bv.FILE)
    v = bv.Voices(path, "meet.google.com")
    assert v.hear("Ada", voice(110, A, 24, 1)) == "learnt"
    assert v.hear("Bo", voice(210, B, 8, 3)) == "heard"
    monkeypatch.setattr(bv, "_profiles", lambda: [("bp_a", "Personal", str(tmp_path))])
    # The forget lands before this call's own "drop it" callback runs.
    bv._HOOKS.remove(v.forget)
    assert bv.forget_all() == 1
    assert v.hear("Bo", voice(212, B, 14, 4)) == "learnt"
    assert not os.path.exists(path)                                   # its stale copy is not written back
    # It re-reads next time and writes only what it learns from then on.
    assert v.hear("Bo", voice(211, B, 22, 5)) == "learnt"
    assert set(json.load(open(path))["voices"]) == {"Bo"}


def test_two_calls_on_one_profile_keep_each_others_voices(tmp_path, on):
    path = str(tmp_path / "calls" / bv.FILE)
    one, two = bv.Voices(path, "a"), bv.Voices(path, "b")
    assert one.known() == two.known() == 0                            # both read the empty file
    assert one.hear("Ada", voice(110, A, 24, 1)) == "learnt"
    assert two.hear("Bo", voice(210, B, 24, 3)) == "learnt"
    assert set(json.load(open(path))["voices"]) == {"Ada", "Bo"}


def test_turning_remembering_off_stops_a_write_in_flight(tmp_path, on):
    path = str(tmp_path / "calls" / bv.FILE)
    v = bv.Voices(path, "a")
    assert v.known() == 0                                             # read while on
    on["on"] = False
    bv.opted_out()
    assert v.hear("Ada", voice(110, A, 24, 1)) == "learnt" and not os.path.exists(path)
    on["on"] = True                       # back on: it re-reads, and what it learnt while off stays unsaved
    assert v.hear("Bo", voice(210, B, 24, 3)) == "learnt"
    assert set(json.load(open(path))["voices"]) == {"Bo"}


def test_a_closed_call_learns_and_names_nothing(tmp_path, on):
    v = bv.Voices(str(tmp_path / "calls" / bv.FILE), "a")
    v.close()
    assert v.hear("Ada", voice(110, A, 24, 1)) == "skipped"
    assert v.name_for(voice(110, A, 3, 2)) == (None, None)
    assert v.known() == 0 and v._clusters == [] and v.forget not in bv._HOOKS


def test_a_voices_file_that_cannot_be_removed_is_never_reported_forgotten(profiles_env, tmp_path, monkeypatch):
    client, bp, personal, work = profiles_env
    H = {"X-Fused": "1"}
    path = _plant(work["path"])
    real_remove = os.remove

    def stuck(p, *a, **k):
        if bv.is_voices_file(p) and os.path.exists(p):
            raise PermissionError(13, "denied")
        return real_remove(p, *a, **k)

    monkeypatch.setattr(os, "remove", stuck)
    with pytest.raises(OSError):
        bv.forget_file(path)
    assert client.post(f"/api/browser/profiles/{work['id']}/reset-store", headers=H).status_code == 500
    assert client.post("/api/browser/history/clear", headers=H, json={"profile": work["id"]}).status_code == 500
    assert client.delete(f"/api/browser/profiles/{work['id']}", headers=H).status_code == 500
    assert os.path.exists(path) and os.path.isdir(work["path"])       # nothing moved, nothing claimed
    assert client.post("/api/browser/listen/voices/forget", headers=H, json={}).status_code == 500


def test_the_voices_file_never_leaves_by_another_role_or_name(tmp_path):
    import zipfile

    from fused_render import export
    from fused_render.server import fs_mutate

    folder = tmp_path / "Personal"
    (folder / "calls").mkdir(parents=True)
    path = _plant(str(folder))
    (folder / "calls" / "voices.json.tmp").write_text("{}")
    (folder / "public.json").symlink_to(path)
    (folder / "index.html").write_text('<script>fused.runPython("calls/voices.json"); '
                                       'fused.readFile("public.json")</script>')
    assert bv.is_voices_file(path + ".tmp") and bv.is_voices_file(str(folder / "public.json"))
    plan = export.plan_export((folder / "index.html").read_text(), str(folder))
    assert plan.entrypoints == [] and plan.assets == []
    assert any("voices" in w for w in plan.warnings)
    # A zip of a link to the calls folder, and a folder copy.
    (tmp_path / "alias").symlink_to(folder / "calls")
    out = str(tmp_path / "a.zip")
    fs_mutate._zip_tree(str(tmp_path / "alias"), out + ".tmp", out)
    assert not [n for n in zipfile.ZipFile(out + ".tmp").namelist() if "voices" in n]
    got = fs_mutate._fs_copy({"src": str(folder), "dst": str(tmp_path / "Copy")}, "1")
    assert not isinstance(got, fs_mutate.JSONResponse)
    assert os.path.isfile(tmp_path / "Copy" / "index.html")
    assert not os.path.exists(tmp_path / "Copy" / "calls" / bv.FILE)
    assert not os.path.exists(tmp_path / "Copy" / "calls" / "voices.json.tmp")
