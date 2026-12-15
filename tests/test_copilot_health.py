"""Tests for fused_render/copilot_health.py, copilot_login.py, copilot_install.py
and the /api/copilot/* router.

Same discipline as test_claude_health.py: no test runs a real `copilot`.
Resolution is driven through a fake tree plus a patched PATH; the one probe
that must actually be exercised end to end — the ACP sign-in handshake — runs
against a fake `copilot` written in Python that speaks the two JSON-RPC
messages and answers `session/new` the way 1.0.98 was observed to.
"""
import json
import ntpath
import os
import stat
import subprocess
import shutil
import sys
import textwrap
import time
import types

import pytest

from fused_render import claude_health, copilot_health

_REAL_CANDIDATES = copilot_health.candidates
from fused_render.shell import storage


@pytest.fixture(autouse=True)
def _isolated_home(tmp_path, monkeypatch):
    """Own shell home (own cache file), a PATH that inherits nothing, no
    override, no token in the environment — the suite runner's machine may
    well have a real, signed-in Copilot AND a real `gh` token."""
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("PATH", str(tmp_path / "empty-bin"))
    monkeypatch.delenv(copilot_health.BIN_ENV, raising=False)
    for name in copilot_health.TOKEN_ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("COPILOT_HOME", str(tmp_path / "copilot"))
    monkeypatch.setattr(copilot_health, "_shell_probe", lambda: None)
    # augmented_path() is built on claude_health's, whose candidate dirs
    # include ~/.local/bin — where this machine's real copilot lives.
    monkeypatch.setattr(claude_health, "candidates", lambda: ())
    monkeypatch.setattr(copilot_health, "candidates", lambda: ())
    # `gh auth token` would read the developer's real credential store.
    monkeypatch.setattr(copilot_health, "gh_token", lambda: None)
    monkeypatch.setattr(copilot_health, "_ADOPTED", None)


def _fake_cli(tmp_path, name="copilot", executable=True):
    """A findable stand-in; never spawned by the resolve tests."""
    d = tmp_path / "fake-bin"
    d.mkdir(exist_ok=True)
    p = d / name
    p.write_text("#!/bin/sh\necho 'GitHub Copilot CLI 1.0.98.'\n")
    p.chmod(0o755 if executable else 0o644)
    return str(p)


# -- version -------------------------------------------------------------------


@pytest.mark.parametrize("text,want", [
    ("GitHub Copilot CLI 1.0.98.", (1, 0, 98)),
    ("GitHub Copilot CLI 1.0.98.\nRun 'copilot update' to check for updates.",
     (1, 0, 98)),
    ("1.2.3", (1, 2, 3)),
    ("", None),
    ("no version here", None),
])
def test_parse_version(text, want):
    assert copilot_health.parse_version(text) == want


def test_probe_version_reads_the_banner(monkeypatch):
    class R:
        returncode, stdout, stderr = 0, "GitHub Copilot CLI 1.0.98.\nRun 'copilot update'\n", ""
    monkeypatch.setattr(copilot_health, "_run_probe", lambda *a, **k: R())
    assert copilot_health.probe_version("/x/copilot") == "1.0.98"


class _Proc:
    """A Popen stand-in that records how it was ended."""
    pid = 4242

    def __init__(self):
        self.ended = []

    def kill(self):
        self.ended.append("kill")

    def terminate(self):
        self.ended.append("terminate")


def _tree_kills(monkeypatch, answer=True):
    seen = []

    def kill_tree(pid, sig=None):
        seen.append(pid)
        return answer
    monkeypatch.setattr(copilot_health._platform, "kill_tree", kill_tree)
    return seen


def _on(monkeypatch, platform):
    """Pretend to be `platform` for the tree-kill paths: `kill_tree` reads
    `_platform.IS_WINDOWS`, the sign-in's terminate-vs-kill `sys.platform`."""
    monkeypatch.setattr(copilot_health.sys, "platform", platform)
    monkeypatch.setattr(copilot_health._platform, "IS_WINDOWS", platform == "win32")


def test_on_windows_the_tree_is_killed_instead_of_the_child(monkeypatch):
    """copilot.cmd -> node -> copilot.exe: a kill of cmd.exe alone leaves the
    CLI running, so Windows gets `taskkill /T` from the live root."""
    _on(monkeypatch, "win32")
    seen = _tree_kills(monkeypatch)
    proc = _Proc()
    copilot_health.kill_tree(proc)
    assert seen == [4242] and proc.ended == []


def test_a_tree_kill_that_fails_falls_back_to_the_child(monkeypatch):
    _on(monkeypatch, "win32")
    seen = _tree_kills(monkeypatch, answer=False)
    proc = _Proc()
    copilot_health.kill_tree(proc)
    assert seen == [4242] and proc.ended == ["kill"]


def test_posix_keeps_the_plain_kill(monkeypatch):
    _on(monkeypatch, "linux")
    seen = _tree_kills(monkeypatch)
    proc = _Proc()
    copilot_health.kill_tree(proc)
    assert seen == [] and proc.ended == ["kill"]


def test_run_probe_answers_like_subprocess_run(tmp_path):
    res = copilot_health._run_probe(_fake_cli(tmp_path), "--version", timeout=30)
    assert res.returncode == 0
    assert "1.0.98" in res.stdout


def test_a_probe_past_its_deadline_is_tree_killed_and_raises(tmp_path, monkeypatch):
    """Not `subprocess.run(timeout=)`, whose Windows timeout path kills the
    direct child only and then reads the pipes with no deadline."""
    hung = tmp_path / "copilot"
    # By absolute path: the isolated PATH holds no `sleep`.
    hung.write_text(f"#!/bin/sh\nexec '{sys.executable}' -c 'import time; time.sleep(30)'\n")
    hung.chmod(0o755)
    killed = []

    def kill_tree(proc):
        killed.append(proc.pid)
        proc.kill()
    monkeypatch.setattr(copilot_health, "kill_tree", kill_tree)
    with pytest.raises(subprocess.TimeoutExpired):
        copilot_health._run_probe(str(hung), "--version", timeout=0.2)
    assert len(killed) == 1


@pytest.mark.parametrize("platform,force,ended,tree", [
    ("win32", False, [], [4242]),   # terminate() IS kill() there: the tree
    ("win32", True, [], [4242]),
    ("linux", False, ["terminate"], []),
    ("linux", True, ["kill"], []),
])
def test_stopping_a_sign_in_ends_the_cli_not_just_its_wrapper(
        monkeypatch, platform, force, ended, tree):
    from fused_render import copilot_login
    _on(monkeypatch, platform)
    seen = _tree_kills(monkeypatch)
    login = types.SimpleNamespace(proc=_Proc())
    copilot_login._stop(login, force=force)
    assert login.proc.ended == ended and seen == tree

def _probe_with(monkeypatch, result):
    def run(*a, **k):
        if isinstance(result, BaseException):
            raise result
        return result
    monkeypatch.setattr(copilot_health, "_run_probe", run)
    return copilot_health.probe_version("/x/copilot"), copilot_health.version_failure()


def test_probe_version_says_why_it_failed(monkeypatch):
    class Exit:
        returncode, stdout, stderr = 1, "", "boot\nError: Node.js 22 or newer is required\n"

    class Silent:
        returncode, stdout, stderr = 0, "welcome\n", ""

    class Ok:
        returncode, stdout, stderr = 0, "GitHub Copilot CLI 1.0.98.\n", ""

    got, why = _probe_with(monkeypatch, subprocess.TimeoutExpired(["copilot"], 10))
    assert got is None and why == "it was still running after 10 seconds"
    got, why = _probe_with(monkeypatch, OSError("[WinError 5] Access is denied"))
    assert got is None and why == "it could not be started ([WinError 5] Access is denied)"
    got, why = _probe_with(monkeypatch, Exit())
    assert got is None
    assert why == "it exited with code 1 and said: Error: Node.js 22 or newer is required"
    got, why = _probe_with(monkeypatch, Silent())
    assert got is None and why == "it printed no version number, only: welcome"
    got, why = _probe_with(monkeypatch, Ok())
    assert got == "1.0.98" and why is None


def test_a_windows_status_exit_reads_in_hex(monkeypatch):
    monkeypatch.setattr(copilot_health._platform, "IS_WINDOWS", True)
    assert copilot_health._exit_code(0xC0000135) == "0xC0000135"
    assert copilot_health._exit_code(-1073741515) == "0xC0000135"
    assert copilot_health._exit_code(1) == "1"


def test_the_declared_floor_admits_the_verified_version():
    assert copilot_health.is_outdated("1.0.98", copilot_health.MIN_VERSION) is False
    assert copilot_health.is_outdated("1.0.1", copilot_health.MIN_VERSION) is True
    assert copilot_health.is_outdated(None, copilot_health.MIN_VERSION) is False


# -- resolve order -------------------------------------------------------------


def test_override_wins_and_is_reported_as_such(tmp_path, monkeypatch):
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv(copilot_health.BIN_ENV, "/nowhere/copilot")
    monkeypatch.setenv("PATH", os.path.dirname(cli))
    assert copilot_health.resolve() == ("/nowhere/copilot", "override")


def test_path_beats_the_candidate_list(tmp_path, monkeypatch):
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv("PATH", os.path.dirname(cli))
    assert copilot_health.resolve() == (cli, "path")


def test_candidate_dirs_are_probed_when_path_is_stripped(tmp_path, monkeypatch):
    cli = _fake_cli(tmp_path)
    monkeypatch.setattr(copilot_health, "candidates", lambda: (cli,))
    assert copilot_health.resolve() == (cli, "candidate")


def test_a_non_executable_file_does_not_shadow_a_real_install(tmp_path, monkeypatch):
    dud = _fake_cli(tmp_path, executable=False)
    monkeypatch.setattr(copilot_health, "candidates", lambda: (dud,))
    assert copilot_health.resolve(allow_shell=False) == (None, None)


def test_a_shell_only_install_is_adopted_as_the_override(tmp_path, monkeypatch):
    cli = _fake_cli(tmp_path)
    monkeypatch.setattr(copilot_health, "_shell_probe", lambda: cli)
    monkeypatch.setattr(copilot_health, "probe_version", lambda p: "1.0.98")
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: True)
    snap = copilot_health._measure()
    assert snap["source"] == "shell" and snap["found"] is True
    assert os.environ.get(copilot_health.BIN_ENV) == cli
    # a vanished adoption is dropped, not reported as the user's stale override
    os.remove(cli)
    assert copilot_health.resolve(allow_shell=False) == (None, None)
    assert copilot_health.BIN_ENV not in os.environ


def _shim_dir(tmp_path):
    d = tmp_path / "vscode" / "bin" / "Copilot-Shim"
    d.mkdir(parents=True)
    p = d / "copilot"
    p.write_text("#!/bin/sh\nexit 1\n")
    p.chmod(0o755)
    return str(d), str(p)


def test_vscode_shim_predicate_reads_the_parent_dir_name():
    for yes in (r"C:\VS Code\bin\copilot-shim\copilot.EXE", "/x/copilot-shim/copilot",
                "/x/COPILOT-SHIM", "/x/copilot-shim/"):
        assert copilot_health.is_vscode_shim(yes), yes
    for no in ("/x/copilot-shim-2/copilot", "/x/bin/copilot", "/copilot-shim/x/copilot"):
        assert not copilot_health.is_vscode_shim(no), no


def test_a_shim_dir_ahead_on_path_does_not_hide_a_real_copilot(tmp_path, monkeypatch):
    shim_dir, _ = _shim_dir(tmp_path)
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv("PATH", os.pathsep.join([shim_dir, os.path.dirname(cli)]))
    assert copilot_health.resolve(allow_shell=False) == (cli, "path")


def test_shim_only_falls_through_to_the_install_candidate(tmp_path, monkeypatch):
    shim_dir, _ = _shim_dir(tmp_path)
    cli = _fake_cli(tmp_path, name="npm-copilot")
    monkeypatch.setenv("PATH", shim_dir)
    monkeypatch.setattr(copilot_health, "candidates", lambda: (cli,))
    assert copilot_health.resolve(allow_shell=False) == (cli, "candidate")


def test_shim_only_is_missing_not_broken(tmp_path, monkeypatch):
    shim_dir, _ = _shim_dir(tmp_path)
    monkeypatch.setenv("PATH", shim_dir)
    assert copilot_health.resolve(allow_shell=False) == (None, None)


def test_an_adopted_shim_is_forgotten(tmp_path, monkeypatch):
    _, shim = _shim_dir(tmp_path)
    assert copilot_health.adopt(shim)
    assert copilot_health.resolve(allow_shell=False) == (None, None)
    assert copilot_health.BIN_ENV not in os.environ


def test_a_user_forced_shim_override_is_honoured(tmp_path, monkeypatch):
    _, shim = _shim_dir(tmp_path)
    monkeypatch.setenv(copilot_health.BIN_ENV, shim)
    assert copilot_health.resolve() == (shim, "override")


def test_candidate_list_names_only_copilot():
    assert all(c.endswith("/copilot") for c in copilot_health.candidates())


# -- the ACP sign-in probe -----------------------------------------------------


_FAKE_ACP = textwrap.dedent("""\
    #!{python}
    import json, os, sys, time, uuid
    mode = os.environ.get("FAKE_COPILOT_MODE", "ok")
    assert sys.argv[1:] == ["--acp", "--no-auto-update", "--disable-builtin-mcps"], sys.argv
    token = os.environ.get("COPILOT_GITHUB_TOKEN")
    # record what the probe handed us (the tests' tokens are dummies), and our
    # pid so a test can check the probe reaped us
    with open(os.environ["FAKE_COPILOT_LOG"], "w") as f:
        json.dump({{"token_set": bool(token), "token": token, "pid": os.getpid(),
                   "cwd": os.getcwd()}}, f)

    def session(sid):
        # 1.0.98 persists every ACP session here; the probe must delete it
        state = os.path.join(os.environ["COPILOT_HOME"], "session-state", sid)
        os.makedirs(state, exist_ok=True)
        open(os.path.join(state, "events.jsonl"), "w").close()
        return {{"sessionId": sid, "configOptions": []}}

    for line in sys.stdin:
        msg = json.loads(line)
        if msg["method"] == "initialize":
            print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"],
                              "result": {{"protocolVersion": 1}}}}), flush=True)
        elif msg["method"] == "session/new":
            if mode == "hang":
                time.sleep(60)
            print(json.dumps({{"jsonrpc": "2.0", "method": "session/update",
                              "params": {{"update": {{"sessionUpdate": "x"}}}}}}), flush=True)
            if mode == "gh-only":
                # no stored login: only an injected token signs this one in
                mode = "ok" if token else "auth"
            if mode in ("ok", "upper"):
                sid = str(uuid.uuid4())
                print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"],
                                  "result": session(sid.upper() if mode == "upper" else sid)}}),
                      flush=True)
            elif mode == "badid":
                print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"],
                                  "result": {{"sessionId": "../victim"}}}}), flush=True)
            elif mode == "entitled":
                print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"],
                                  "error": {{"code": -32603, "message":
                                            "You are not authorized to use this Copilot feature"}}}}), flush=True)
            elif mode == "auth":
                print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"],
                                  "error": {{"code": -32000, "message": "Authentication required"}}}}), flush=True)
            elif mode == "other":
                print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"],
                                  "error": {{"code": -32603, "message": "disk full"}}}}), flush=True)
            elif mode == "garbage":
                print("not json at all", flush=True)
                sys.exit(1)
    # stdin EOF: a real ACP server exits here, which is what the probe's
    # close-then-wait reap order relies on. "hang" above never gets this far.
""")


@pytest.fixture
def fake_acp(tmp_path, monkeypatch):
    """A `copilot` that speaks ACP. The shebang is this interpreter: the
    isolation fixture's PATH has no python on it."""
    p = tmp_path / "acp-bin" / "copilot"
    p.parent.mkdir()
    p.write_text(_FAKE_ACP.format(python=sys.executable))
    p.chmod(p.stat().st_mode | stat.S_IXUSR)
    log = tmp_path / "fake.log"
    monkeypatch.setenv("FAKE_COPILOT_LOG", str(log))

    def run(mode, token=None):
        monkeypatch.setenv("FAKE_COPILOT_MODE", mode)
        return copilot_health._acp_probe(str(p), token)

    run.log = lambda: json.loads(log.read_text())
    run.path = str(p)
    return run


def test_a_session_result_means_signed_in(fake_acp):
    assert fake_acp("ok") is True


def test_an_auth_required_error_means_signed_out(fake_acp):
    assert fake_acp("auth") is False


def test_any_other_error_is_unknown_never_false(fake_acp):
    assert fake_acp("other") is None


def test_unparseable_output_is_unknown(fake_acp):
    assert fake_acp("garbage") is None


def test_an_entitlement_error_is_unknown_not_signed_out(fake_acp):
    """"not authorized to use Copilot" is a seat problem; "sign in" would loop."""
    assert fake_acp("entitled") is None


@pytest.mark.parametrize("code,message,want", [
    (-32000, "Authentication required", False),
    (-32000, "", False),
    (-32603, "Authentication required", False),
    (-32603, "  Not logged in. Run copilot login.", False),
    (-32603, "You are not authorized to use this Copilot feature", None),
    (-32603, "authorized only for org members", None),
    (-32603, "author field missing", None),
    (-32603, "bad design", None),
    (-32603, "process got signal 15", None),
    (-32603, "login service unavailable", None),
])
def test_only_the_anchored_signed_out_error_classifies_false(code, message, want):
    reply = {"id": 2, "error": {"code": code, "message": message}}
    assert copilot_health._classify(reply) is want


def _assert_reaped(pid):
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


def test_the_probe_cleans_up_its_tempdir_and_child(fake_acp, tmp_path):
    import glob
    import tempfile
    before = set(glob.glob(os.path.join(tempfile.gettempdir(), "fused-copilot-probe-*")))
    assert fake_acp("ok") is True
    after = set(glob.glob(os.path.join(tempfile.gettempdir(), "fused-copilot-probe-*")))
    assert after <= before
    _assert_reaped(fake_acp.log()["pid"])


def test_the_probe_deletes_the_session_it_created(fake_acp):
    """Every `session/new` persists `session-state/<uuid>/`, which `copilot
    --resume` would list; the probe's must not outlive it. Only that one."""
    state = os.path.join(os.environ["COPILOT_HOME"], "session-state")
    mine = os.path.join(state, "0b9d5a1e-6f2c-4c1a-9f3e-2d7b8c4a5e61")
    os.makedirs(mine)
    assert fake_acp("ok") is True
    assert os.listdir(state) == [os.path.basename(mine)]


def test_an_upper_case_session_id_is_deleted_too(fake_acp):
    assert fake_acp("upper") is True
    state = os.path.join(os.environ["COPILOT_HOME"], "session-state")
    assert os.listdir(state) == []


def test_a_session_id_that_is_not_a_uuid_is_never_joined_onto_a_path(fake_acp):
    victim = os.path.join(os.environ["COPILOT_HOME"], "victim")
    os.makedirs(victim)
    assert fake_acp("badid") is True
    assert os.path.isdir(victim)


def test_a_user_set_copilot_token_is_never_overridden(fake_acp, monkeypatch):
    monkeypatch.setenv("COPILOT_GITHUB_TOKEN", "user_tok")
    assert fake_acp("ok", token="gho_gh") is True
    assert fake_acp.log()["token"] == "user_tok"


def test_the_gh_token_reaches_the_child_and_nothing_else(fake_acp):
    """D10: the probe runs the way the host will spawn — with the gh token in
    COPILOT_GITHUB_TOKEN — and the token value is never written anywhere."""
    assert fake_acp("ok", token="gho_secret") is True
    assert fake_acp.log()["token_set"] is True
    assert fake_acp("ok") is True
    assert fake_acp.log()["token_set"] is False


def test_the_probe_does_not_chdir_the_child(fake_acp):
    """No `cwd=`: that forces fork()+exec in the server (claude_spawn.py).
    The tempdir travels only in the RPC params."""
    fake_acp("ok")
    assert fake_acp.log()["cwd"] == os.getcwd()


def test_account_method_names_the_credential_the_host_will_use(monkeypatch):
    assert copilot_health.account(True, via_gh=True) == {
        "method": "gh", "email": None, "org": None, "plan": None,
        "login": None, "host": None}
    # The headless server's identity rides on the record when it answered.
    assert copilot_health.account(True, via_gh=False, identity=_OCTOCAT) == {
        "method": "copilot", "email": None, "org": None, "plan": "individual",
        "login": "octocat", "host": "https://github.com"}
    assert copilot_health.account(True, via_gh=False)["method"] == "copilot"
    monkeypatch.setenv("GH_TOKEN", "x")
    assert copilot_health.account(True, via_gh=False)["method"] == "token"
    assert copilot_health.account(False, via_gh=True) is None
    assert copilot_health.account(None, via_gh=True) is None


def test_gh_token_is_never_in_the_snapshot(fake_acp, monkeypatch):
    monkeypatch.setenv("PATH", os.path.dirname(fake_acp.path))
    monkeypatch.setattr(copilot_health, "gh_token", lambda: "gho_secret")
    monkeypatch.setattr(copilot_health, "probe_version", lambda p: "1.0.98")
    monkeypatch.setenv("FAKE_COPILOT_MODE", "gh-only")
    snap = copilot_health.summary_refreshed()
    assert snap["signed_in"] is True
    assert snap["account"]["method"] == "gh"
    assert "gho_secret" not in json.dumps(snap)
    with open(copilot_health._cache_path()) as f:
        assert "gho_secret" not in f.read()


# The two-step probe: stored creds (or the user's own token) first, the gh
# token only after a definite False. `_acp_probe` is recorded, not spawned.


def _two_step(monkeypatch, first, second=None, gh="gho_gh"):
    calls, gh_calls = [], []

    def probe(path, token):
        calls.append(token)
        return first if token is None else second

    monkeypatch.setattr(copilot_health, "_acp_probe", probe)
    monkeypatch.setattr(copilot_health, "gh_token",
                        lambda: gh_calls.append(1) or gh)
    signed, via_gh = copilot_health._sign_in("/x/copilot")
    return signed, copilot_health.account(signed, via_gh), calls, gh_calls


def test_a_working_stored_login_never_asks_gh(monkeypatch):
    signed, acct, calls, gh_calls = _two_step(monkeypatch, first=True)
    assert signed is True and acct["method"] == "copilot"
    assert calls == [None] and gh_calls == []


def test_a_working_user_token_is_method_token(monkeypatch):
    monkeypatch.setenv("GH_TOKEN", "user_tok")
    signed, acct, calls, gh_calls = _two_step(monkeypatch, first=True)
    assert signed is True and acct["method"] == "token"
    assert calls == [None] and gh_calls == []


def test_signed_out_falls_back_to_the_gh_token(monkeypatch):
    signed, acct, calls, _ = _two_step(monkeypatch, first=False, second=True)
    assert signed is True and acct["method"] == "gh"
    assert calls == [None, "gho_gh"]


def test_a_gh_account_without_copilot_leaves_signed_out_standing(monkeypatch):
    signed, acct, calls, _ = _two_step(monkeypatch, first=False, second=False)
    assert signed is False and acct is None
    assert calls == [None, "gho_gh"]


def test_a_second_probe_that_times_out_is_unknown_not_signed_out(monkeypatch):
    signed, _acct, calls, _ = _two_step(monkeypatch, first=False, second=None)
    assert signed is None
    assert calls == [None, "gho_gh"]


@pytest.mark.parametrize("first,second", [(False, None), (None, None)])
def test_an_unknown_probe_carries_the_last_account_forward(tmp_path, monkeypatch,
                                                            first, second):
    """One slow read must not flip a gh-only machine to "Sign in", nor drop
    `method == "gh"`, agent.py's gate for injecting the token."""
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv("PATH", os.path.dirname(cli))
    monkeypatch.setattr(copilot_health, "probe_version", lambda p: "1.0.98")
    monkeypatch.setattr(copilot_health, "gh_token", lambda: "gho_gh")
    monkeypatch.setattr(copilot_health, "_acp_probe",
                        lambda p, t: t is not None)
    assert copilot_health.summary()["account"]["method"] == "gh"
    monkeypatch.setattr(copilot_health, "_acp_probe",
                        lambda p, t: first if t is None else second)
    snap = copilot_health.summary_refreshed()
    assert snap["signed_in"] is None
    assert snap["account"]["method"] == "gh"
    # ...and from the same credential store only
    monkeypatch.setenv("COPILOT_HOME", str(tmp_path / "elsewhere"))
    assert copilot_health.summary_refreshed()["account"] is None


@pytest.mark.parametrize("first,gh,env", [
    (False, None, {}),                                # no gh token
    (None, "gho_gh", {}),                             # unknown is not False
    (False, "gho_gh", {"COPILOT_GITHUB_TOKEN": "u"}),  # theirs wins, gh never asked
    (False, "gho_gh", {"GH_TOKEN": "gho_gh"}),        # gh just echoes GH_TOKEN
])
def test_no_second_probe(monkeypatch, first, gh, env):
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    signed, acct, calls, gh_calls = _two_step(monkeypatch, first=first,
                                              second=True, gh=gh)
    assert calls == [None] and signed is first
    if "COPILOT_GITHUB_TOKEN" in env:
        assert gh_calls == []


def test_signed_in_runs_the_same_two_steps(monkeypatch):
    monkeypatch.setattr(copilot_health, "_acp_probe",
                        lambda p, t: t is not None)
    monkeypatch.setattr(copilot_health, "gh_token", lambda: "gho_gh")
    assert copilot_health.signed_in("/x/copilot") is True


def test_signed_in_from_an_env_token_when_the_cli_is_missing(monkeypatch):
    assert copilot_health.signed_in(None) is None
    monkeypatch.setenv("GITHUB_TOKEN", "x")
    assert copilot_health.signed_in(None) is True


def test_gh_token_resolves_gh_through_github_setup(monkeypatch):
    """Not `which`: the app's own `gh` lives under the shell home."""
    from fused_render import github_setup
    calls = []
    monkeypatch.setattr(github_setup, "resolve", lambda: ("/app/bin/gh", "candidate"))
    monkeypatch.setattr(copilot_health, "executable", lambda p: True)

    class R:
        returncode, stdout, stderr = 0, "gho_abc\n", ""

    def fake_run(argv, **kw):
        calls.append(argv)
        return R()
    monkeypatch.setattr(copilot_health.subprocess, "run", fake_run)
    real = _REAL_GH_TOKEN
    assert real() == "gho_abc"
    assert calls == [["/app/bin/gh", "auth", "token"]]


_REAL_GH_TOKEN = copilot_health.gh_token


# -- snapshot shape and cache --------------------------------------------------


def _quiet_claude(monkeypatch):
    for name in ("_shell_probe", "_auth_status", "_doctor"):
        monkeypatch.setattr(claude_health, name, lambda *a, **k: None)
    monkeypatch.setattr(claude_health, "probe_version", lambda p: None)


def test_snapshot_keys_are_a_superset_of_claude_s(monkeypatch):
    _quiet_claude(monkeypatch)
    theirs = set(claude_health._public(claude_health._measure(allow_shell=False)))
    ours = set(copilot_health._public(copilot_health._measure(allow_shell=False)))
    assert theirs <= ours, theirs - ours


def test_a_missing_cli_snapshot(monkeypatch):
    snap = copilot_health._measure(allow_shell=False)
    assert snap["found"] is False and snap["signed_in"] is None
    assert snap["doctor"] is None and snap["account"] is None
    assert snap["install_command"] == copilot_health.INSTALL_COMMAND_POSIX
    assert snap["config_dir"] == os.environ["COPILOT_HOME"]
    assert snap["platform"] == sys.platform


def test_snapshot_is_cached_then_served_from_disk(tmp_path, monkeypatch):
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv("PATH", os.path.dirname(cli))
    calls = []
    monkeypatch.setattr(copilot_health, "probe_version",
                        lambda p: calls.append(p) or "1.0.98")
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: True)
    first = copilot_health.summary()
    assert first["version"] == "1.0.98" and first["signed_in"] is True
    assert os.path.isfile(copilot_health._cache_path())
    second = copilot_health.summary()
    assert second == first and len(calls) == 1
    assert copilot_health.cached()["version"] == "1.0.98"
    assert "fingerprint" not in first


def test_the_snapshot_carries_why_the_version_probe_failed(tmp_path, monkeypatch):
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv("PATH", os.path.dirname(cli))

    def hang(*a, **k):
        raise subprocess.TimeoutExpired(["copilot"], 10)
    monkeypatch.setattr(copilot_health, "_run_probe", hang)
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: None)
    snap = copilot_health.summary_refreshed()
    assert snap["broken"] is True
    assert snap["version_error"] == "it was still running after 10 seconds"


def test_an_upgraded_binary_or_a_moved_home_invalidates_the_cache(tmp_path, monkeypatch):
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv("PATH", os.path.dirname(cli))
    calls = []
    monkeypatch.setattr(copilot_health, "probe_version",
                        lambda p: calls.append(p) or "1.0.98")
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: True)
    copilot_health.summary()
    os.utime(cli, (time.time() + 100, time.time() + 100))
    copilot_health.summary()
    assert len(calls) == 2
    monkeypatch.setenv("COPILOT_HOME", str(tmp_path / "elsewhere"))
    copilot_health.summary()
    assert len(calls) == 3


def test_a_token_variable_appearing_invalidates_the_cache(tmp_path, monkeypatch):
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv("PATH", os.path.dirname(cli))
    calls = []
    monkeypatch.setattr(copilot_health, "probe_version",
                        lambda p: calls.append(p) or "1.0.98")
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: True)
    assert copilot_health.summary()["account"]["method"] == "copilot"
    monkeypatch.setenv("GH_TOKEN", "gho_user_value")
    assert copilot_health.summary()["account"]["method"] == "token"
    assert len(calls) == 2
    with open(copilot_health._cache_path()) as f:
        disk = f.read()
    assert "GH_TOKEN" in disk and "gho_user_value" not in disk


def test_refresh_re_probes_and_a_corrupt_cache_is_tolerated(tmp_path, monkeypatch):
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: None)
    os.makedirs(os.path.dirname(copilot_health._cache_path()), exist_ok=True)
    with open(copilot_health._cache_path(), "w") as f:
        f.write("{not json")
    assert copilot_health.summary()["found"] is False
    assert copilot_health.summary_refreshed()["found"] is False
    assert copilot_health.cached() is not None


# -- install method and the update offer ---------------------------------------


@pytest.mark.parametrize("path,method,updatable", [
    (os.path.expanduser("~/.local/bin/copilot"), "native", True),
    ("/opt/homebrew/bin/copilot", "brew", False),
    ("/usr/local/Caskroom/copilot-cli/1.0.98/copilot", "brew", False),
    ("/Users/x/.npm-global/bin/copilot", "npm", False),
    ("/usr/bin/copilot", "system", False),
    ("/usr/local/bin/copilot", None, None),
    ("/opt/node22/bin/copilot", None, None),
    (r"C:\Users\x\AppData\Local\Microsoft\WinGet\Links\copilot.exe", "winget", False),
    (r"C:\Program Files\WinGet\Links\copilot.exe", "winget", False),
    (r"C:\Users\x\AppData\Local\Microsoft\WinGet\Packages\GitHub.Copilot_x\copilot.exe",
     "winget", False),
    (r"C:\Users\x\AppData\Roaming\npm\copilot.cmd", "npm", False),
    (r"C:\Users\x\.local\bin\copilot.exe", "native", True),
    (r"C:\tools\copilot.exe", None, None),
])
def test_install_method_and_update_plan(path, method, updatable):
    assert copilot_health.install_method(path) == method
    plan = copilot_health.update_plan(method)
    assert plan["updatable"] is updatable
    if updatable is False and method != "system":
        assert plan["command"] and "copilot" in plan["command"].lower()


def _windows_tools(monkeypatch, tmp_path, *, npm=False, node=None, winget=False,
                   alias=False):
    """A Windows machine with these tools: `npm`/`winget` on the PATH, a
    `node` of major version `node`, WinGet's App Execution Alias present."""
    monkeypatch.setattr(copilot_health.sys, "platform", "win32")
    found = {"npm": npm, "winget": winget}
    monkeypatch.setattr(copilot_health, "_find_tool",
                        lambda name: f"C:/bin/{name}" if found.get(name) else None)
    monkeypatch.setattr(copilot_health, "_node_major", lambda: node)
    alias_path = tmp_path / "winget.exe"
    if alias:
        alias_path.write_text("")
    monkeypatch.setattr(copilot_health, "_WINGET_ALIAS", str(alias_path))


def test_the_install_command_on_windows_is_npm_with_node_22(monkeypatch, tmp_path):
    _windows_tools(monkeypatch, tmp_path, npm=True, node=22, winget=True)
    assert copilot_health.install_command() == copilot_health.INSTALL_COMMAND_WINDOWS


@pytest.mark.parametrize("tools", [
    {"winget": True},                          # no Node at all
    {"npm": True, "node": 20, "winget": True},  # a Node npm's CLI can't start on
    {"npm": True, "alias": True},              # npm without Node; WinGet off PATH
])
def test_the_install_command_on_windows_falls_back_to_winget(monkeypatch, tmp_path, tools):
    _windows_tools(monkeypatch, tmp_path, **tools)
    assert copilot_health.install_command() == copilot_health.INSTALL_COMMAND_WINDOWS_WINGET


def test_the_install_command_on_windows_is_npm_when_nothing_else_is_there(monkeypatch, tmp_path):
    _windows_tools(monkeypatch, tmp_path)
    assert copilot_health.install_command() == copilot_health.INSTALL_COMMAND_WINDOWS


def test_the_winget_lines_answer_every_prompt_up_front():
    for line in (copilot_health.INSTALL_COMMAND_WINDOWS_WINGET,
                 copilot_health.MANAGED_UPDATE_COMMANDS["winget"]):
        assert "--id GitHub.Copilot --exact" in line
        for flag in ("--accept-source-agreements", "--accept-package-agreements",
                     "--disable-interactivity"):
            assert flag in line


def test_the_install_command_is_the_script(monkeypatch):
    monkeypatch.setattr(copilot_health.sys, "platform", "darwin")
    assert copilot_health.install_command().startswith("curl -fsSL https://gh.io/copilot-install")


# -- login ---------------------------------------------------------------------


def test_login_strips_token_vars_from_the_child_env(monkeypatch):
    from fused_render import copilot_login
    monkeypatch.setenv("GH_TOKEN", "x")
    monkeypatch.setenv("COPILOT_GITHUB_TOKEN", "y")
    env = copilot_login._child_env()
    assert not any(n in env for n in copilot_health.TOKEN_ENV)


def test_login_refuses_without_a_cli():
    from fused_render import copilot_login
    with pytest.raises(copilot_login.LoginError):
        copilot_login.start()


def test_login_notes_a_device_code_and_hides_the_authorize_url(tmp_path, monkeypatch):
    """The browser-flow URL carries OAuth state and is never surfaced; a
    device code is — the user has to type it."""
    import collections
    from fused_render import copilot_login
    login = copilot_login._Login(proc=None, started_at=0,
                                 tail=collections.deque(maxlen=10))
    copilot_login._note_device_code(
        login, "If it doesn't open automatically, visit: "
               "https://github.com/login/oauth/authorize?state=S&code_challenge=C")
    assert login.detail is None
    copilot_login._note_device_code(
        login, "Enter the code ABCD-1234 at https://github.com/login/device")
    assert login.detail == {"code": "ABCD-1234", "url": "https://github.com/login/device"}
    login.tail.extend(["Opening your browser to authenticate...",
                       "https://github.com/login/oauth/authorize?state=S",
                       "Waiting for authorization...",
                       "Error: access denied by the user"])
    assert copilot_login._failure(login, 1) == "Error: access denied by the user"


def test_login_runs_the_cli_and_re_probes_on_a_clean_exit(tmp_path, monkeypatch):
    from fused_render import copilot_login
    cli = tmp_path / "login-bin" / "copilot"
    cli.parent.mkdir()
    cli.write_text(f"#!{sys.executable}\nimport sys\nassert sys.argv[1:] == ['login']\n"
                   "print('Waiting for authorization...')\n")
    cli.chmod(0o755)
    monkeypatch.setenv("PATH", str(cli.parent))
    probes = []
    monkeypatch.setattr(copilot_health, "summary_refreshed",
                        lambda: probes.append(1) or {})
    copilot_login.reset()
    rec = copilot_login.start()
    assert rec["in_flight"] is True and rec["detail"] is None
    login = copilot_login._active
    assert login.settled.wait(10)
    assert login.proc.stdin.closed
    assert copilot_login.status()["in_flight"] is False
    assert copilot_login.status()["error"] is None
    assert probes == [1]
    assert copilot_login.cancel()["canceled"] is False
    copilot_login.reset()


def _fake_login_cli(tmp_path, monkeypatch, body):
    cli = tmp_path / "login-bin" / "copilot"
    cli.parent.mkdir()
    cli.write_text(f"#!{sys.executable}\nimport sys\n" + body)
    cli.chmod(0o755)
    monkeypatch.setenv("PATH", str(cli.parent))
    monkeypatch.setenv("COPILOT_HOME", str(tmp_path / "copilot-home"))
    probes = []
    monkeypatch.setattr(copilot_health, "summary_refreshed",
                        lambda: probes.append(1) or {})
    return probes


# What the CLI does on a machine with no keychain (WSL): it asks, with no
# newline, and takes anything but `y` as no.
_NO_KEYCHAIN_CLI = (
    "sys.stdout.write('System keychain unavailable. Store token in plaintext config file? (y/N) ')\n"
    "sys.stdout.flush()\n"
    "if sys.stdin.readline().strip().lower() == 'y':\n"
    "    print('Signed in'); sys.exit(0)\n"
    "print('Login succeeded, but the token was not saved. Install a system keychain or rerun login and accept plaintext storage.')\n"
    "sys.exit(1)\n")


def test_login_without_a_keychain_asks_the_person_instead_of_failing(tmp_path, monkeypatch):
    from fused_render import copilot_login
    probes = _fake_login_cli(tmp_path, monkeypatch, _NO_KEYCHAIN_CLI)
    copilot_login.reset()
    copilot_login.start()
    login = copilot_login._active
    # The unanswered question is answered `n`: the child ends, it is not left to the timeout.
    assert login.settled.wait(10)
    rec = copilot_login.status()
    assert rec["needs"] == "plaintext"
    assert rec["error"] == copilot_login.NO_KEYCHAIN_ERROR
    assert probes == []
    assert not (tmp_path / "copilot-home" / "settings.json").exists()
    copilot_login.reset()


def test_login_with_the_persons_yes_keeps_the_token_in_a_file(tmp_path, monkeypatch):
    from fused_render import copilot_login
    probes = _fake_login_cli(tmp_path, monkeypatch, _NO_KEYCHAIN_CLI)
    home = tmp_path / "copilot-home"
    home.mkdir()
    (home / "settings.json").write_text('{"theme": "dark"}')
    copilot_login.reset()
    copilot_login.start(plaintext=True)
    login = copilot_login._active
    assert login.settled.wait(10)
    rec = copilot_login.status()
    assert rec["error"] is None and rec["needs"] is None
    assert probes == [1]
    # The CLI's own setting is on, and the person's other settings are kept.
    assert json.loads((home / "settings.json").read_text()) == {
        "theme": "dark", copilot_login.PLAINTEXT_SETTING: True}
    copilot_login.reset()


def test_the_token_not_saved_line_counts_whatever_the_exit_code(tmp_path, monkeypatch):
    from fused_render import copilot_login
    _fake_login_cli(tmp_path, monkeypatch,
                    "print('Login succeeded, but the token was not saved.')\n")
    copilot_login.reset()
    copilot_login.start()
    assert copilot_login._active.settled.wait(10)
    assert copilot_login.status()["needs"] == "plaintext"
    copilot_login.reset()


def test_a_settings_file_that_is_not_json_is_left_alone(tmp_path, monkeypatch):
    from fused_render import copilot_login
    _fake_login_cli(tmp_path, monkeypatch, _NO_KEYCHAIN_CLI)
    home = tmp_path / "copilot-home"
    home.mkdir()
    (home / "settings.json").write_text("// mine\n{")
    copilot_login.reset()
    with pytest.raises(copilot_login.LoginError):
        copilot_login.start(plaintext=True)
    assert (home / "settings.json").read_text() == "// mine\n{"
    assert copilot_login._active is None


# -- install -------------------------------------------------------------------


def test_install_has_its_own_slot_and_argv(monkeypatch):
    from fused_render import claude_install, copilot_install
    monkeypatch.setattr(copilot_health.sys, "platform", "darwin")
    assert copilot_install.JOB_ID != claude_install.JOB_ID
    assert copilot_install.JOB_ID.startswith("sys:")
    argv, display = copilot_install.install_argv()
    assert argv == ["bash", "-c", copilot_health.INSTALL_COMMAND_POSIX]
    assert display == copilot_health.INSTALL_COMMAND_POSIX
    assert copilot_install.update_argv("/x/copilot") == (["/x/copilot", "update"], "copilot update")


@pytest.mark.parametrize("installer,line", [
    ("npm", copilot_health.INSTALL_COMMAND_WINDOWS),
    ("winget", copilot_health.INSTALL_COMMAND_WINDOWS_WINGET),
])
def test_install_argv_on_windows_is_powershell(monkeypatch, installer, line):
    from fused_render import copilot_install
    monkeypatch.setattr(copilot_health.sys, "platform", "win32")
    monkeypatch.setattr(copilot_health, "windows_installer", lambda: installer)
    argv, display = copilot_install.install_argv()
    assert display == line
    assert argv == ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                    "-Command", line]


def test_update_refuses_a_managed_install(tmp_path, monkeypatch):
    from fused_render import copilot_install
    copilot_install.reset()
    with pytest.raises(copilot_install.InstallError, match="install it first"):
        copilot_install.start("update")
    monkeypatch.setattr(copilot_health, "resolve",
                        lambda allow_shell=True: ("/opt/homebrew/bin/copilot", "path"))
    monkeypatch.setattr(copilot_health, "executable", lambda p: True)
    with pytest.raises(copilot_install.InstallError, match="brew upgrade --cask copilot-cli"):
        copilot_install.start("update")
    with pytest.raises(copilot_install.InstallError):
        copilot_install.start("reboot")


def test_install_runs_to_done_and_re_probes(tmp_path, monkeypatch):
    from fused_render import copilot_install
    copilot_install.reset()
    monkeypatch.setattr(copilot_install, "install_argv",
                        lambda: (["/bin/sh", "-c", "echo installing; echo done"], "fake"))
    monkeypatch.setattr(copilot_health, "summary_refreshed",
                        lambda: {"found": True, "version": "1.0.98"})
    monkeypatch.setattr(copilot_install, "_report", lambda s: None)
    rec = copilot_install.start("install")
    assert rec["state"] == "running"
    for _ in range(100):
        if copilot_install.status()["state"] != "running":
            break
        time.sleep(0.05)
    st = copilot_install.status()
    assert st["state"] == "done", st
    assert st["detail"] == "Copilot CLI 1.0.98"
    assert "installing" in st["output"]
    copilot_install.reset()


# -- the router ----------------------------------------------------------------


def _copilot_switch(monkeypatch, on):
    """The D17 Preferences switch. Off is ALSO the real default, which
    `test_the_default_switch_is_off_and_gates_every_spawn` reads unpatched."""
    from fused_render.agent_backends import registry
    real = registry.is_enabled
    monkeypatch.setattr(registry, "is_enabled",
                        lambda b: on if b == "copilot" else real(b))


def _client():
    from fastapi import FastAPI
    from starlette.testclient import TestClient

    from fused_render.server.routers.copilot_health import router

    app = FastAPI()
    app.include_router(router)
    return TestClient(app)


def test_endpoint_answers_the_snapshot(monkeypatch):
    _copilot_switch(monkeypatch, True)
    monkeypatch.setattr(copilot_health, "summary",
                        lambda: {"found": True, "version": "1.0.98"})
    assert _client().get("/api/copilot/health").json() == {"found": True, "version": "1.0.98"}


_MUTATING = ["/api/copilot/health/refresh", "/api/copilot/install",
             "/api/copilot/login", "/api/copilot/login/cancel",
             "/api/copilot/link-path"]


@pytest.mark.parametrize("route", _MUTATING)
def test_mutating_posts_require_the_fused_header(monkeypatch, route):
    _copilot_switch(monkeypatch, True)
    monkeypatch.setattr(copilot_health, "summary_refreshed", lambda: {"found": False})
    assert _client().post(route).status_code == 403


def _no_spawn(monkeypatch):
    """Every entry that could spawn or write, made to fail the test."""
    from fused_render import copilot_install, copilot_login

    def boom(*a, **k):
        raise AssertionError("a disabled Copilot was probed or spawned")
    for mod, name in ((copilot_health, "summary"), (copilot_health, "summary_refreshed"),
                      (copilot_health, "_measure"), (copilot_health, "add_to_shell_path"),
                      (copilot_install, "start"), (copilot_login, "start"),
                      (copilot_login, "cancel")):
        monkeypatch.setattr(mod, name, boom)


def test_the_default_switch_is_off_and_gates_every_spawn(monkeypatch):
    """D17: Copilot is off until the user turns it on; no route may spawn it.
    Unpatched — this reads the isolated home's (absent) prefs.json."""
    from fused_render.agent_backends import registry
    assert registry.is_enabled("copilot") is False
    _no_spawn(monkeypatch)
    c = _client()
    assert c.get("/api/copilot/health").json() is None  # cold cache: null
    for route in _MUTATING:
        if route == "/api/copilot/login/cancel":
            continue
        r = c.post(route, headers={"X-Fused": "1"})
        assert r.status_code == 400, route
        assert r.json() == registry.disabled_error("copilot")
        assert r.json()["reason"] == "backend_disabled"


def test_cancel_still_stops_a_sign_in_after_copilot_is_turned_off(tmp_path, monkeypatch):
    """Cancel signals only our own child, so the switch never blocks it: a
    sign-in started with Copilot on must stay stoppable once it is off."""
    from fused_render import copilot_login
    cli = tmp_path / "login-bin" / "copilot"
    cli.parent.mkdir()
    cli.write_text(f"#!{sys.executable}\nimport time\nprint('Waiting for authorization...', flush=True)\n"
                   "time.sleep(60)\n")
    cli.chmod(0o755)
    monkeypatch.setenv("PATH", str(cli.parent))
    copilot_login.reset()
    _copilot_switch(monkeypatch, True)
    assert _client().post("/api/copilot/login", headers={"X-Fused": "1"}).json()["in_flight"] is True
    _copilot_switch(monkeypatch, False)
    c = _client()
    assert c.post("/api/copilot/login/cancel").status_code == 403  # X-Fused still applies
    r = c.post("/api/copilot/login/cancel", headers={"X-Fused": "1"})
    assert r.status_code == 200 and r.json()["canceled"] is True
    assert r.json()["in_flight"] is False
    assert copilot_login._active.proc.poll() is not None
    copilot_login.reset()


def test_disabled_health_serves_the_cache_never_a_measure(tmp_path, monkeypatch):
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv("PATH", os.path.dirname(cli))
    monkeypatch.setattr(copilot_health, "probe_version", lambda p: "1.0.98")
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: True)
    copilot_health.summary()  # measured while the switch was on
    _copilot_switch(monkeypatch, False)
    _no_spawn(monkeypatch)
    snap = _client().get("/api/copilot/health").json()
    assert snap["version"] == "1.0.98" and snap["signed_in"] is True
    assert "fingerprint" not in snap


def test_refresh_install_and_login_round_trip(monkeypatch):
    from fused_render import copilot_install, copilot_login
    _copilot_switch(monkeypatch, True)
    monkeypatch.setattr(copilot_health, "summary_refreshed", lambda: {"found": False})
    monkeypatch.setattr(copilot_install, "start",
                        lambda action: (_ for _ in ()).throw(copilot_install.InstallError("nope " + action)))
    copilot_login.reset()
    copilot_install.reset()
    c = _client()
    h = {"X-Fused": "1"}
    assert c.post("/api/copilot/health/refresh", headers=h).json() == {"found": False}
    r = c.post("/api/copilot/install", headers=h, json={"action": "update"})
    assert r.status_code == 409 and r.json()["error"] == "nope update"
    assert c.get("/api/copilot/install").json()["state"] == "idle"
    assert c.post("/api/copilot/login", headers=h).status_code == 409  # no CLI
    assert c.get("/api/copilot/login").json()["in_flight"] is False
    assert c.post("/api/copilot/login/cancel", headers=h).json()["canceled"] is False
    assert c.post("/api/copilot/link-path", headers=h).status_code == 409
    assert not any("doctor" in getattr(r, "path", "") for r in c.app.routes)


# -- the model listing (`models.list` over the headless SDK server) -----------
#
# What the pickers show for Copilot is per account (the plan), so the health
# measure asks the CLI's own SDK server. The protocol is Content-Length
# framed JSON-RPC (not ACP's newline-delimited), and the shapes below are the
# ones 1.0.103 answered with on 2026-10-23.


_FAKE_HEADLESS = textwrap.dedent("""\
    #!@PYTHON@
    import json, os, sys, time
    mode = os.environ.get("FAKE_COPILOT_MODE", "ok")
    assert sys.argv[1:] == ["--headless", "--stdio", "--no-auto-update"], sys.argv
    with open(os.environ["FAKE_COPILOT_LOG"], "w") as f:
        json.dump({"token": os.environ.get("COPILOT_GITHUB_TOKEN"), "pid": os.getpid()}, f)
    models = json.loads(os.environ["FAKE_COPILOT_MODELS"])

    def send(msg):
        body = json.dumps(msg).encode("utf-8")
        sys.stdout.buffer.write(b"Content-Length: %d\\r\\n\\r\\n" % len(body) + body)
        sys.stdout.buffer.flush()

    buf = b""
    while True:
        chunk = sys.stdin.buffer.read1(65536)
        if not chunk:
            break
        buf += chunk
        while True:
            cut = buf.find(b"\\r\\n\\r\\n")
            if cut < 0:
                break
            n = int(buf[:cut].decode().split(":")[1])
            if len(buf) < cut + 4 + n:
                break
            msg = json.loads(buf[cut + 4:cut + 4 + n])
            buf = buf[cut + 4 + n:]
            if msg["method"] == "connect":
                # 1.0.103 refuses ACP's {name, version} clientInfo shape.
                assert "editorName" in msg["params"]["clientInfo"], msg
                send({"jsonrpc": "2.0", "id": msg["id"],
                      "result": {"ok": True, "protocolVersion": 3, "version": "1.0.103"}})
            elif msg["method"] == "account.getCurrentAuth":
                if mode == "swapped":
                    # Answer the LATER request first: the listing is out
                    # before the account question (the server may order
                    # replies by readiness, not by arrival).
                    send({"jsonrpc": "2.0", "id": msg["id"] + 1,
                          "result": {"models": models}})
                if mode in ("auth", "anon"):
                    # Signed out (1.0.103): errors, no authInfo.
                    send({"jsonrpc": "2.0", "id": msg["id"], "result": {
                        "authErrors": ["Failed to fetch GitHub CLI user login (403)"]}})
                else:
                    send({"jsonrpc": "2.0", "id": msg["id"], "result": {"authInfo": {
                        "type": "gh-cli", "host": "https://github.com", "login": "octocat",
                        "token": "gho_never_stored",
                        "copilotUser": {"login": "octocat", "copilot_plan": "individual",
                                        "access_type_sku": "copilot_for_individuals",
                                        "chat_enabled": True}}}})
            elif msg["method"] == "models.list":
                if mode == "swapped":
                    continue  # already answered, ahead of the account reply
                if mode == "hang":
                    time.sleep(60)
                elif mode == "auth":
                    send({"jsonrpc": "2.0", "id": msg["id"], "error": {
                        "code": -32603, "message": "Request models.list failed with "
                        "message: Not authenticated. Please authenticate first."}})
                elif mode == "banner":
                    sys.stdout.write("GitHub Copilot CLI 1.0.103.\\n")
                    sys.stdout.flush()
                else:
                    # A notification first, as the real server interleaves them.
                    send({"jsonrpc": "2.0", "method": "session.event", "params": {}})
                    send({"jsonrpc": "2.0", "id": msg["id"], "result": {"models": models}})
""")

#: `models.list` rows as 1.0.103 shapes them, with the edges the normalizer
#: has to handle: levels outside this app's vocabulary, a model with the flag
#: but no list, one disabled by policy, a duplicate id, a row without an id,
#: and a non-dict.
_MODELS_REPLY = [
    {"id": "gpt-5.4", "name": "GPT-5.4",
     "capabilities": {"supports": {"reasoningEffort": True, "vision": True},
                      "limits": {"max_context_window_tokens": 400000}},
     "policy": {"state": "enabled", "terms": ""}, "billing": {"multiplier": 1},
     "supportedReasoningEfforts": ["low", "medium", "high", "xhigh"],
     "defaultReasoningEffort": "medium",
     "modelPickerCategory": "versatile", "vendor": "Azure OpenAI"},
    {"id": "gpt-5.4-mini", "name": "GPT-5.4 mini",
     "capabilities": {"supports": {"reasoningEffort": True}},
     "billing": {"multiplier": 0},
     "supportedReasoningEfforts": ["none", "minimal", "low", "medium", "high"],
     "defaultReasoningEffort": "none"},
    {"id": "claude-sonnet-4.5", "name": "Claude Sonnet 4.5",
     "capabilities": {"supports": {"reasoningEffort": False}},
     "policy": {"state": "unconfigured"}, "billing": {"multiplier": 1},
     "modelPickerCategory": "versatile", "vendor": "Anthropic"},
    {"id": "gemini-3-pro", "name": "Gemini 3 Pro",
     "capabilities": {"supports": {"reasoningEffort": True}}},
    {"id": "grok-4.7", "name": "Grok 4.7", "policy": {"state": "disabled"}},
    {"id": "gpt-5.4", "name": "a duplicate"},
    {"name": "no id at all"},
    "not even a dict",
]


def test_normalize_models_keeps_what_the_pickers_need():
    rows = copilot_health.normalize_models(_MODELS_REPLY)
    assert [r["id"] for r in rows] == ["gpt-5.4", "gpt-5.4-mini", "claude-sonnet-4.5",
                                       "gemini-3-pro"]
    gpt, mini, sonnet, gemini = rows
    assert gpt == {"id": "gpt-5.4", "label": "GPT-5.4", "reasoning": True,
                   "efforts": ["low", "medium", "high", "xhigh"],
                   "default_effort": "medium", "category": "versatile",
                   "vendor": "Azure OpenAI", "multiplier": 1}
    # Levels this app has no word for are cut, in the vocabulary's order; a
    # default outside the cut list is no default.
    assert mini["efforts"] == ["low", "medium", "high"]
    assert mini["default_effort"] == "" and mini["multiplier"] == 0
    # No reasoning effort: no levels, and the pill is hidden on that.
    assert sonnet["reasoning"] is False and sonnet["efforts"] == []
    assert sonnet["category"] == "versatile" and sonnet["vendor"] == "Anthropic"
    # The flag without a list: the whole vocabulary (what the CLI accepted
    # for every GPT and Gemini id before it published lists).
    assert gemini["efforts"] == list(copilot_health._effort_vocabulary())
    assert gemini["category"] is None and gemini["multiplier"] is None


@pytest.fixture
def fake_headless(tmp_path, monkeypatch):
    """A `copilot` whose headless server speaks the framed protocol."""
    p = tmp_path / "headless-bin" / "copilot"
    p.parent.mkdir()
    p.write_text(_FAKE_HEADLESS.replace("@PYTHON@", sys.executable))
    p.chmod(p.stat().st_mode | stat.S_IXUSR)
    log = tmp_path / "headless.log"
    monkeypatch.setenv("FAKE_COPILOT_LOG", str(log))
    monkeypatch.setenv("FAKE_COPILOT_MODELS", json.dumps(_MODELS_REPLY))

    def run(mode, token=None):
        monkeypatch.setenv("FAKE_COPILOT_MODE", mode)
        return copilot_health.list_models(str(p), token)

    run.log = lambda: json.loads(log.read_text())
    run.path = str(p)
    run.account = lambda mode, token=None: (
        monkeypatch.setenv("FAKE_COPILOT_MODE", mode)
        or copilot_health.discover_account(str(p), token))
    return run


def test_list_models_speaks_the_headless_protocol(fake_headless):
    rows = fake_headless("ok", token="gho_dummy")
    assert [r["id"] for r in rows] == ["gpt-5.4", "gpt-5.4-mini", "claude-sonnet-4.5",
                                       "gemini-3-pro"]
    assert rows[0]["efforts"] == ["low", "medium", "high", "xhigh"]
    # The credential the sign-in probe proved reaches the child, and only it.
    assert fake_headless.log()["token"] == "gho_dummy"


def test_discover_account_names_the_user_and_never_the_token(fake_headless):
    """`account.getCurrentAuth` answers with the credential-free identity
    the carry rule binds to — and, for a gh or env credential, with the
    TOKEN itself in the same object; only the five named fields are kept."""
    found = fake_headless.account("ok")
    assert found["identity"] == {"login": "octocat", "host": "https://github.com",
                                 "kind": "gh-cli", "plan": "individual",
                                 "sku": "copilot_for_individuals"}
    assert "token" not in json.dumps(found)
    assert [m["id"] for m in found["models"]][0] == "gpt-5.4"
    # Replies out of order (the listing before the account question): both
    # still land — the reader waits for each id, not for the last one sent.
    swapped = fake_headless.account("swapped")
    assert swapped["identity"]["login"] == "octocat" and len(swapped["models"]) == 4
    # Signed out: no identity, no models — and the shape still holds.
    assert fake_headless.account("auth") == {"identity": None, "models": None}
    # A session that stops speaking the protocol halfway keeps the replies
    # it got (the identity) and reads the rest as "could not tell".
    half = fake_headless.account("banner")
    assert half["identity"]["login"] == "octocat" and half["models"] is None


def test_list_models_without_a_token_uses_the_clis_own_credential(fake_headless):
    assert fake_headless("ok") is not None
    assert fake_headless.log()["token"] is None


def test_list_models_signed_out_is_none(fake_headless):
    assert fake_headless("auth") is None


def test_list_models_output_that_is_not_the_protocol_is_none(fake_headless):
    assert fake_headless("banner") is None


def test_a_missing_cli_lists_nothing(tmp_path):
    assert copilot_health.list_models(str(tmp_path / "nope"), None) is None


def _rows():
    return copilot_health.normalize_models(_MODELS_REPLY)


_OCTOCAT = {"login": "octocat", "host": "https://github.com", "kind": "user",
            "plan": "individual", "sku": "copilot_for_individuals"}


def _found(identity=_OCTOCAT, models=True):
    """What `discover_account` answers: the identity and the rows."""
    return {"identity": dict(identity) if identity else None,
            "models": _rows() if models else None}


def test_measure_lists_models_with_the_credential_the_probe_proved(tmp_path, monkeypatch):
    """The gh flow: step one signed out, step two signed in with gh's token
    — the listing then spawns with THAT token, and the snapshot carries it
    under `models` while `account.method` says gh."""
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv("PATH", os.path.dirname(cli))
    monkeypatch.setattr(copilot_health, "probe_version", lambda p: "1.0.103")
    monkeypatch.setattr(copilot_health, "_acp_probe",
                        lambda p, t: True if t else False)
    monkeypatch.setattr(copilot_health, "gh_token", lambda: "gho_gh")
    asked = []
    monkeypatch.setattr(copilot_health, "discover_account",
                        lambda p, t: asked.append((p, t)) or _found())
    snap = copilot_health._measure()
    assert asked == [(cli, "gho_gh")]
    assert snap["account"]["method"] == "gh"
    # The identity rides on the account record, credential-free.
    assert snap["account"]["login"] == "octocat"
    assert snap["account"]["host"] == "https://github.com"
    assert snap["account"]["plan"] == "individual"
    assert [m["id"] for m in snap["models"]] == ["gpt-5.4", "gpt-5.4-mini",
                                                 "claude-sonnet-4.5", "gemini-3-pro"]
    # The endpoint's shape carries it, the cache bookkeeping does not leak.
    assert "models" in copilot_health._public(snap)


def test_measure_does_not_list_when_signed_out(tmp_path, monkeypatch):
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv("PATH", os.path.dirname(cli))
    monkeypatch.setattr(copilot_health, "probe_version", lambda p: "1.0.103")
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: False)
    monkeypatch.setattr(copilot_health, "discover_account",
                        lambda p, t: pytest.fail("a signed-out CLI cannot list"))
    snap = copilot_health._measure()
    assert snap["signed_in"] is False and snap["models"] is None


def test_a_listing_that_could_not_tell_carries_the_last_list_forward(tmp_path, monkeypatch):
    """A slow `models.list` must not shrink the picker to the static
    shortlist — for the SAME user; a definite sign-out, another user, or a
    measure that cannot name its user drops the list."""
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv("PATH", os.path.dirname(cli))
    monkeypatch.setattr(copilot_health, "probe_version", lambda p: "1.0.103")
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: True)
    monkeypatch.setattr(copilot_health, "discover_account", lambda p, t: _found())
    first = copilot_health.summary()
    assert len(first["models"]) == 4 and first["account"]["login"] == "octocat"
    # The listing failed but the user is named and the same: carried.
    monkeypatch.setattr(copilot_health, "discover_account",
                        lambda p, t: _found(models=False))
    assert len(copilot_health.summary_refreshed()["models"]) == 4
    # Could not tell whether signed in either: the account (user included)
    # is carried, and so is its list.
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: None)
    snap = copilot_health.summary_refreshed()
    assert snap["account"]["login"] == "octocat" and len(snap["models"]) == 4
    # Signed in, but the session named no user: nothing to bind to, no carry.
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: True)
    monkeypatch.setattr(copilot_health, "discover_account",
                        lambda p, t: _found(identity=None, models=False))
    assert copilot_health.summary_refreshed()["models"] is None
    # Back to a named listing, then ANOTHER user in the same store whose
    # listing failed: the first user's plan is not offered to the second.
    monkeypatch.setattr(copilot_health, "discover_account", lambda p, t: _found())
    copilot_health.summary_refreshed()
    other = dict(_OCTOCAT, login="hubot")
    monkeypatch.setattr(copilot_health, "discover_account",
                        lambda p, t: _found(identity=other, models=False))
    snap = copilot_health.summary_refreshed()
    assert snap["account"]["login"] == "hubot" and snap["models"] is None
    # A definite sign-out drops it.
    monkeypatch.setattr(copilot_health, "discover_account", lambda p, t: _found())
    copilot_health.summary_refreshed()
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: False)
    assert copilot_health.summary_refreshed()["models"] is None
    # And a fresh cache (a new config dir = another credential store) starts over.
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: True)
    monkeypatch.setattr(copilot_health, "discover_account", lambda p, t: _found())
    copilot_health.summary_refreshed()
    monkeypatch.setenv("COPILOT_HOME", str(tmp_path / "other-copilot"))
    monkeypatch.setattr(copilot_health, "discover_account",
                        lambda p, t: _found(models=False))
    assert copilot_health.summary_refreshed()["models"] is None


def test_carried_models_need_the_same_signed_in_user(tmp_path, monkeypatch):
    rows = _rows()
    me = {"method": "copilot", "login": "octocat", "host": "https://github.com"}
    storage.write_json(copilot_health._cache_path(), {
        "config_dir": copilot_health.config_dir(), "account": me, "models": rows})
    assert copilot_health._carried_models(dict(me)) == rows
    # The credential KIND may change while the user does not (a gh token
    # for the same login): still the same plan.
    assert copilot_health._carried_models(dict(me, method="gh")) == rows
    assert copilot_health._carried_models(dict(me, login="hubot")) is None
    assert copilot_health._carried_models(dict(me, host="https://ghe.example")) is None
    # No identity on either side is never "the same".
    assert copilot_health._carried_models(dict(me, login=None)) is None
    assert copilot_health._carried_models({"method": "copilot"}) is None
    assert copilot_health._carried_models(None) is None
    storage.write_json(copilot_health._cache_path(), {
        "config_dir": copilot_health.config_dir(),
        "account": {"method": "copilot"}, "models": rows})
    assert copilot_health._carried_models(dict(me)) is None


def test_identity_of_keeps_five_fields_and_no_secret():
    reply = {"result": {"authInfo": {
        "type": "env", "host": "https://github.com", "token": "ghp_secret",
        "envVar": "GH_TOKEN", "copilotUser": {"login": "octocat",
                                              "copilot_plan": "business"}}}}
    assert copilot_health._identity_of(reply) == {
        "login": "octocat", "host": "https://github.com", "kind": "env",
        "plan": "business", "sku": None}
    assert copilot_health._identity_of({"result": {"authErrors": ["x"]}}) is None
    assert copilot_health._identity_of({"error": {"code": -32603}}) is None
    assert copilot_health._identity_of(None) is None
    assert copilot_health._identity_of({"result": {"authInfo": {"type": "user"}}}) is None


def test_cached_models_reads_the_raw_cache_past_the_freshness_gates(tmp_path, monkeypatch):
    """The catalog's pickers are better served by yesterday's list than by
    the static shortlist, so `cached_models` ignores the fingerprint that
    makes `cached()` say None after a PATH change."""
    cli = _fake_cli(tmp_path)
    monkeypatch.setenv("PATH", os.path.dirname(cli))
    monkeypatch.setattr(copilot_health, "probe_version", lambda p: "1.0.103")
    monkeypatch.setattr(copilot_health, "_acp_probe", lambda p, t: True)
    monkeypatch.setattr(copilot_health, "discover_account", lambda p, t: _found())
    assert copilot_health.cached_models() is None
    copilot_health.summary()
    assert [m["id"] for m in copilot_health.cached_models()][0] == "gpt-5.4"
    monkeypatch.setenv("PATH", str(tmp_path / "elsewhere"))
    assert copilot_health.cached() is None
    assert copilot_health.cached_models() is not None


def test_the_effort_vocabulary_is_the_backends_one_list():
    from fused_render.agent_backends import copilot
    assert copilot_health._effort_vocabulary() == tuple(copilot.EFFORTS)


# -- Windows discovery -----------------------------------------------------------


def test_copilot_windows_candidate_found_with_stale_path(tmp_path, monkeypatch):
    npm = tmp_path / "appdata" / "npm"
    npm.mkdir(parents=True)
    shim = npm / "copilot.cmd"
    shim.write_text("@echo off\n")
    shim.chmod(0o755)  # os.access(X_OK) on macOS
    (tmp_path / "unrelated").mkdir()
    monkeypatch.setenv("APPDATA", str(tmp_path / "appdata"))
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "local"))
    monkeypatch.setattr(sys, "platform", "win32")
    # shutil.which on win32 reaches for _winapi, which a POSIX host lacks.
    monkeypatch.setattr(shutil, "which", lambda *a, **k: None)
    # POSIX host: expand %VAR% like ntpath, and spell the separators as "/".
    monkeypatch.setattr(os.path, "expandvars", ntpath.expandvars)
    monkeypatch.setattr(copilot_health, "WINDOWS_CANDIDATES", tuple(
        c.replace("\\", "/") for c in copilot_health.WINDOWS_CANDIDATES))
    monkeypatch.setattr(copilot_health, "candidates", _REAL_CANDIDATES)
    monkeypatch.setenv("PATH", str(tmp_path / "unrelated"))
    assert copilot_health.resolve(allow_shell=False) == (str(shim), "candidate")
    monkeypatch.setattr(sys, "platform", "darwin")
    assert _REAL_CANDIDATES() is copilot_health.POSIX_CANDIDATES
