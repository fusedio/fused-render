"""Canvases sub-app backend (fused_render/canvases.py).

Same harness idea as test_account.py: the fused CLI is a stub script wired in
through FUSED_RENDER_FUSED_BIN, its behavior driven by a scenario file, its
invocations logged — so the tests exercise the real subprocess seam without a
network or a fused install. The `fused login` credential store is pointed at a
tmp file via FUSED_RENDER_FUSED_CREDENTIALS.
"""
import contextlib
import json
import os
import subprocess
import sys
import threading
import time

import pytest
from fastapi.testclient import TestClient

import fused_render.canvas_sync_state as canvas_sync_state_mod
from fused_render import canvas_snapshot
import fused_render.canvases as canvases_mod
import fused_render.fusedcli as fusedcli_mod
from fused_render.server import create_app

GUARD = {"X-Fused": "1"}
# The environment every harness call names. Canvas-scoped endpoints require
# `env` (a canvas is (env, name)); the query-string calls spell it literally
# as `env=unstable`, so keep the two in step.
ENV = "unstable"
OTHER_ENV = "prod"

# The stub speaks just enough of the fused CLI for canvases.py: whoami, canvas
# list/pull/push. Scenario file keys: fail (nonzero exit + stderr), whoami,
# canvases. Every call is appended to FUSED_STUB_LOG as one JSON line.
STUB = r"""
import json, os, sys

def main():
    args = sys.argv[1:]
    with open(os.environ["FUSED_STUB_LOG"], "a") as f:
        f.write(json.dumps(args) + "\n")
    if os.environ.get("FUSED_STUB_ENV_LOG"):
        # Which Fused each run targeted — the two-environment tests' witness.
        with open(os.environ["FUSED_STUB_ENV_LOG"], "a") as f:
            f.write(json.dumps([os.environ.get("FUSED_ENV"), args]) + "\n")
    scenario = {}
    path = os.environ.get("FUSED_STUB_SCENARIO")
    if path and os.path.exists(path):
        with open(path) as f:
            scenario = json.load(f)
    # The legacy SDK CLI is nested under `fused workbench` (fused >= 2.x
    # agent-toolkit layout); the stub strips the nesting like option tokens.
    plain = [a for a in args if a not in ("workbench", "--format", "json")]
    if scenario.get("fail"):
        sys.stderr.write("Error: " + scenario["fail"] + "\n")
        sys.exit(1)
    if plain[:1] == ["whoami"]:
        json.dump(scenario.get("whoami", {"handle": "tester"}), sys.stdout)
        return
    if plain[:2] == ["canvas", "list"]:
        json.dump(scenario.get("canvases", ["alpha", "beta"]), sys.stdout)
        return
    if plain[:2] == ["canvas", "pull"]:
        if scenario.get("pull_fail"):
            # pull_fail_after: a pull that fails AFTER it wrote these files.
            for rel, content in scenario.get("pull_fail_after", {}).items():
                out_dir = plain[plain.index("-o") + 1]
                with open(os.path.join(out_dir, rel), "w") as f:
                    f.write(content)
            sys.stderr.write("Error: pull failed\n")
            sys.exit(1)
        delay = scenario.get("pull_delay")
        if delay:
            import time as _t
            _t.sleep(delay)
        out = plain[plain.index("-o") + 1]
        files = scenario.get("pull_files", {"canvas.toml": 'type = "canvas"\n'})
        # pull_keep_marker: a CLI at mirror contract v1.1+, whose pull neither
        # deletes `.fused-canvas.json` nor counts it as a diff.
        keep = (".fused-canvas.json",) if scenario.get("pull_keep_marker") else ()
        if "--dry-run" in plain:
            # canvas_pull.py prints this sentinel when local == remote;
            # anything else means the pull would change files. An explicit
            # override (used by tests of the genuine-diff case) always wins;
            # otherwise this mirrors the real CLI's _pull_plan_and_conflicts:
            # any on-disk file not in the bundle (besides its one exempt
            # basename, _shared.fused) is a diff too, same as a content
            # mismatch — so a clone carrying our own seeded CLAUDE.md /
            # .fusedignore reports a diff exactly like the real CLI would.
            if "pull_dry" in scenario:
                sys.stdout.write(scenario["pull_dry"])
                return
            diff = False
            for rel, content in files.items():
                p = os.path.join(out, rel)
                try:
                    with open(p) as f:
                        diff = f.read() != content
                except OSError:
                    diff = True
                if diff:
                    break
            if not diff:
                for root, _dirs, names in os.walk(out):
                    for name in names:
                        if name == "_shared.fused" or name in keep:
                            continue
                        rel = os.path.relpath(os.path.join(root, name), out)
                        if rel.replace(os.sep, "/") not in files:
                            diff = True
                            break
                    if diff:
                        break
            sys.stdout.write(
                "Would write files (local differs from the canvas)."
                if diff else
                "Nothing to do: already up to date (local files match the canvas)."
            )
            return
        os.makedirs(out, exist_ok=True)
        # --force replaces the bundle wholesale: any on-disk file not in the
        # bundle is deleted too (besides _shared.fused), matching the real
        # CLI's plan.deletes.
        if "--force" in plain:
            for root, _dirs, names in os.walk(out):
                for name in names:
                    if name == "_shared.fused" or name in keep:
                        continue
                    p = os.path.join(root, name)
                    rel = os.path.relpath(p, out).replace(os.sep, "/")
                    if rel not in files:
                        os.remove(p)
        for rel, content in files.items():
            full = os.path.join(out, rel)
            os.makedirs(os.path.dirname(full) or out, exist_ok=True)
            # newline="": the manager hashes this file's bytes exactly
            # (_take_file_hashes opens "rb") against a base hash seed_base()
            # computes straight from this same `content` string, so the
            # file must hold `content` byte for byte.
            with open(full, "w", newline="") as f:
                f.write(content)
        return
    if plain[:2] == ["canvas", "push"]:
        capture = scenario.get("push_capture")
        if capture:
            # What the push would have shipped, for tests that check it.
            import shutil
            shutil.copytree(plain[2], capture)
        codes = scenario.get("push_exit_codes")
        if codes:
            # One exit code per push, in order (a counter file beside the
            # scenario): 3 = the revision spine's 412, 4 = leased elsewhere.
            counter = path + ".pushcount"
            n = int(open(counter).read()) if os.path.exists(counter) else 0
            with open(counter, "w") as f:
                f.write(str(n + 1))
            code = codes[n] if n < len(codes) else 0
            if code == 3:
                sys.stderr.write("Error: the canvas changed on the server\n")
                sys.stderr.write(json.dumps({"code": "revision_mismatch",
                                             "revision": scenario.get("server_revision", 99),
                                             "last_updated": "t", "udfs": {}}) + "\n")
                sys.exit(3)
            if code == 4:
                sys.stderr.write(json.dumps({"code": "leased", "owner": "fused-render:bob@other",
                                             "lease_until": "2999-01-01T00:00:00Z"}) + "\n")
                sys.exit(4)
            if code:
                sys.exit(code)
        if scenario.get("push_no_if_match") and "--if-match" in plain:
            sys.stderr.write("Error: No such option: --if-match\n")
            sys.exit(2)
        lines = scenario.get("push_fail_lines")
        if lines:
            for ln in lines:
                sys.stderr.write(ln + "\n")
            sys.exit(1)
        if scenario.get("push_revision") is not None:
            sys.stdout.write("Pushed.\nRevision: %d\n" % scenario["push_revision"])
        return
    if plain[:2] == ["canvas", "validate"]:
        if scenario.get("validate_fail"):
            sys.stderr.write("error: node 'x' has no source file\n")
            sys.exit(1)
        return
    if plain[:2] in (["canvas", "create"], ["canvas", "delete"], ["canvas", "rename"]):
        return
    if plain[:2] == ["canvas", "mirror"]:
        # `fused workbench --format json canvas mirror --output ROOT`, as far
        # as canvas_mirror.py reads it: progress lines on stderr, one JSON
        # document on stdout, the exit code. Scenario keys (all optional):
        # mirror_unsupported (a CLI from before the command), mirror_busy
        # (another run holds the root), mirror_lock (hold ROOT/.mirror.lock
        # like the real one: left behind if killed), mirror_started_file
        # (touched once running), mirror_delay, mirror_progress (stderr
        # lines), mirror_gate_file (after the delay, wait until the test
        # creates this file: a handshake instead of racing a fixed sleep),
        # mirror_swap (folders rewritten AFTER the delay and the gate, each
        # only if its marker still says mirror: the real command's re-check),
        # mirror_stdout (raw text instead of the document), mirror_result,
        # mirror_exit.
        import time as _t
        root = plain[plain.index("--output") + 1]
        if scenario.get("mirror_unsupported"):
            sys.stderr.write("Usage: fused workbench canvas [OPTIONS] COMMAND [ARGS]...\n"
                             "Try 'fused workbench canvas --help' for help.\n\n"
                             "Error: No such command 'mirror'.\n")
            sys.exit(2)
        if scenario.get("mirror_busy"):
            sys.stderr.write("Error: Another canvas mirror run is using %s. Wait for it "
                             "to finish; if none is running, delete %s and retry.\n"
                             % (root, os.path.join(root, ".mirror.lock")))
            sys.exit(1)
        lock = os.path.join(root, ".mirror.lock")
        # mirror_ignore_signals (["INT"], ["INT", "TERM"]): the real command
        # with downloads in flight does not stop on an interrupt within the
        # grace it is given. mirror_interrupted_file: touched (and the lock
        # released) when an interrupt IS taken, as the real one unwinds.
        import signal as _sig
        for _name in scenario.get("mirror_ignore_signals", []):
            _sig.signal(getattr(_sig, "SIG" + _name), _sig.SIG_IGN)
        if scenario.get("mirror_interrupted_file"):
            def _interrupted(*_a):
                try:
                    os.remove(lock)
                except OSError:
                    pass
                with open(scenario["mirror_interrupted_file"], "w") as f:
                    f.write("interrupted")
                os._exit(130)
            _sig.signal(_sig.SIGINT, _interrupted)
        if scenario.get("mirror_lock"):
            os.makedirs(root, exist_ok=True)
            with open(lock, "w") as f:
                json.dump({"pid": os.getpid(), "started_at": "2026-11-13T10:00:00Z",
                           "refreshed_at": "2026-11-13T10:00:00Z"}, f)
        if scenario.get("mirror_started_file"):
            with open(scenario["mirror_started_file"], "w") as f:
                f.write(str(os.getpid()))
        for line in scenario.get("mirror_progress", []):
            sys.stderr.write(line + "\n")
            sys.stderr.flush()
        if scenario.get("mirror_delay"):
            _t.sleep(scenario["mirror_delay"])
        if scenario.get("mirror_gate_file"):
            # Bounded so a test that never opens the gate fails instead of
            # hanging the worker — and on expiry the run EXITS without
            # swapping: going ahead would throw away the very ordering the
            # gate exists to enforce.
            _gate_by = _t.time() + 60
            while not os.path.exists(scenario["mirror_gate_file"]):
                if _t.time() >= _gate_by:
                    sys.stderr.write("mirror gate never opened\n")
                    sys.exit(3)
                _t.sleep(0.02)
        for swap in scenario.get("mirror_swap", []):
            folder = os.path.join(root, swap["path"])
            marker = os.path.join(folder, ".fused-canvas.json")
            try:
                with open(marker) as f:
                    still_mirror = json.load(f).get("sync") == "mirror"
            except (OSError, ValueError):
                still_mirror = False
            if not still_mirror:
                continue
            # Swapped the way the real command does it: the old copy renamed
            # aside, the new one staged beside it and renamed in. For
            # mirror_swap_gap seconds the folder is simply not there.
            import shutil as _sh
            parent, base = os.path.split(folder)
            old = os.path.join(parent, ".mirror-old-" + "0" * 31 + str(len(base) % 10))
            new = os.path.join(parent, ".mirror-tmp-" + "0" * 31 + str(len(base) % 10))
            os.rename(folder, old)
            _t.sleep(scenario.get("mirror_swap_gap", 0))
            _sh.copytree(old, new)
            for rel, content in swap["files"].items():
                with open(os.path.join(new, rel), "w") as f:
                    f.write(content)
            os.rename(new, folder)
            _sh.rmtree(old)
        if scenario.get("mirror_lock"):
            os.remove(lock)
        if "mirror_stdout" in scenario:
            sys.stdout.write(scenario["mirror_stdout"])
        else:
            json.dump(scenario.get("mirror_result", {
                "root": root, "dry_run": False,
                "scopes": {s: {"ok": True, "unavailable": False, "listed": 0, "error": None}
                           for s in ("user", "team", "public")},
                "counts": {"pulled": 0, "updated": 0, "unchanged": 0, "removed": 0,
                           "live": 0, "unmanaged": 0, "failed": 0},
                "canvases": []}), sys.stdout)
        sys.exit(scenario.get("mirror_exit", 0))
    if plain[:1] == ["logout"]:
        os.remove(os.environ.get("FUSED_STUB_LOGOUT_FILE")
                  or os.environ["FUSED_RENDER_FUSED_CREDENTIALS"])
        return
    sys.stderr.write("Error: unknown stub command\n")
    sys.exit(2)

main()
"""


@pytest.fixture(autouse=True)
def _reset_module_state():
    canvases_mod._cli_cache_clear()
    # Before as well as after: a test elsewhere in this worker may have left
    # the mirror runner latched (the quit rung's tests arm it).
    from fused_render import canvas_mirror as _canvas_mirror

    _canvas_mirror.reset()
    yield
    canvases_mod._cli_cache_clear()
    login = canvases_mod._active_login
    if login is not None and login.proc.poll() is None:
        login.proc.kill()
        login.proc.wait()
    canvases_mod._active_login = None
    # The reference canvases' runner: any child a test started is stopped,
    # and nothing it learned (an unsupported CLI, a last result) leaks on.
    from fused_render import canvas_mirror

    canvas_mirror.reset()
    with canvases_mod._SYNC_LOCK:
        managers = list(canvases_mod._syncs.values())
        canvases_mod._syncs.clear()
    for manager in managers:
        manager.stop()


class Harness:
    def __init__(self, tmp_path, monkeypatch):
        # A sign-in asks whether localhost:3000 is held before it starts
        # (loopback_port.py); whatever this machine runs there is not the test's.
        from fused_render import loopback_port

        monkeypatch.setattr(loopback_port, "port_held", lambda port: False)
        stub = tmp_path / "fused_stub.py"
        stub.write_text(STUB, encoding="utf-8")
        # Quoted, because both halves are real paths that can contain spaces:
        # sys.executable under a macOS "Application Support" tree, and
        # tmp_path under a home directory with
        # a space in the user name. Unquoted, fusedcli's split would cut either
        # one in half and the stub CLI would simply not be found — a failure
        # that would look like the app, not like the harness.
        monkeypatch.setenv("FUSED_RENDER_FUSED_BIN", f'"{sys.executable}" "{stub}"')

        self.creds = tmp_path / "fused-credentials.json"
        monkeypatch.setenv("FUSED_RENDER_FUSED_CREDENTIALS", str(self.creds))
        # The var is the BASE above every environment's clone folder;
        # `self.root` is ENV's (`canvases_root(ENV)`).
        monkeypatch.setenv("FUSED_RENDER_CANVASES_DIR", str(tmp_path / "canvases"))
        # Hermetic against the dev recipe's shell: its env pin would 423 every
        # call naming the other env, and its URL override would move one
        # env's base_url.
        monkeypatch.delenv("FUSED_RENDER_WORKBENCH_ENV", raising=False)
        monkeypatch.delenv("FUSED_RENDER_WORKBENCH_URL", raising=False)
        self.base = tmp_path / "canvases"
        self.root = self.base / ENV
        # Where ENV's clones live (`clones_root(ENV)`, D1476); `.sync/` stays
        # on `self.root`.
        self.clones = self.root / "user"

        self.log = tmp_path / "stub-log.jsonl"
        monkeypatch.setenv("FUSED_STUB_LOG", str(self.log))
        self.env_log = tmp_path / "stub-env-log.jsonl"
        monkeypatch.setenv("FUSED_STUB_ENV_LOG", str(self.env_log))
        self.scenario_file = tmp_path / "scenario.json"
        self.set_scenario({})
        monkeypatch.setenv("FUSED_STUB_SCENARIO", str(self.scenario_file))

        self.client = TestClient(create_app(start_dir=str(tmp_path)))

    def set_scenario(self, scenario: dict, keep_cache: bool = False) -> None:
        self.scenario_file.write_text(json.dumps(scenario), encoding="utf-8")
        if not keep_cache:
            canvases_mod._cli_cache_clear()

    def log_in(self) -> None:
        canvases_mod._cli_cache_clear()
        self.creds.write_text(json.dumps({"access_token": "tok123"}), encoding="utf-8")

    def calls(self) -> list[list[str]]:
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]

    def env_calls(self) -> list[tuple[str | None, list[str]]]:
        """(FUSED_ENV, argv) per stub run."""
        if not self.env_log.exists():
            return []
        return [tuple(json.loads(line))
                for line in self.env_log.read_text(encoding="utf-8").splitlines()]


@pytest.fixture
def harness(tmp_path, monkeypatch):
    return Harness(tmp_path, monkeypatch)


def test_status_reports_signed_out(harness):
    res = harness.client.get("/api/canvases/status")
    assert res.status_code == 200
    body = res.json()
    assert body["cli_found"] is True
    assert body["logged_in"] is False
    assert body["login_in_flight"] is False
    assert set(body["envs"]) == {"unstable", "staging", "prod"}
    assert all(e["base_url"] for e in body["envs"].values())


def test_guarded_endpoints_403_without_header(harness):
    harness.log_in()
    assert harness.client.get("/api/canvases/list?env=unstable").status_code == 403
    assert harness.client.get("/api/canvases/whoami?env=unstable").status_code == 403
    assert harness.client.get("/api/canvases/token").status_code == 403
    assert harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}).status_code == 403


def test_list_requires_login(harness):
    res = harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    assert res.status_code == 409


def test_list_normalizes_names_and_marks_cloned(harness):
    harness.log_in()
    (harness.clones / "beta").mkdir(parents=True)
    (harness.clones / "beta" / "canvas.toml").write_text("", encoding="utf-8")
    res = harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    assert res.status_code == 200
    canvases = {c["name"]: c for c in res.json()["canvases"]}
    assert canvases["alpha"]["cloned"] is False
    assert canvases["beta"]["cloned"] is True


def test_list_reports_clone_metadata(harness):
    # Cloned canvases carry n_udfs (*.py files) and mtime from the local
    # folder; un-cloned entries stay null so the client renders no stat line.
    harness.log_in()
    beta = harness.clones / "beta"
    beta.mkdir(parents=True)
    (beta / "canvas.toml").write_text("", encoding="utf-8")
    (beta / "one.py").write_text("", encoding="utf-8")
    (beta / "two.py").write_text("", encoding="utf-8")
    (beta / "widget.json").write_text("{}", encoding="utf-8")
    (beta / ".hidden.py").write_text("", encoding="utf-8")
    res = harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    canvases = {c["name"]: c for c in res.json()["canvases"]}
    assert canvases["beta"]["n_udfs"] == 2
    assert isinstance(canvases["beta"]["mtime"], float)
    assert canvases["alpha"]["n_udfs"] is None
    assert canvases["alpha"]["mtime"] is None


# In-interpreter list shim (the preferred path when the CLI isn't an external
# binary): stub scripts standing in for _fused_canvases_list.py.
def _load_list_shim():
    """Import _fused_canvases_list.py with its `fused` imports stubbed.

    The shim runs as a script inside the CLI's own interpreter, where `fused` is
    always importable; the count filter it carries is pure, so a test of that
    filter should not need the compute-engine wheel installed.
    """
    import importlib.util
    import types

    path = os.path.join(
        os.path.dirname(canvases_mod.__file__), "_fused_canvases_list.py"
    )
    fake = types.ModuleType("fused")
    fake._env = lambda name: None
    global_api = types.ModuleType("fused._global_api")
    global_api.get_api = lambda: None
    saved = {k: sys.modules.get(k) for k in ("fused", "fused._global_api")}
    sys.modules["fused"] = fake
    sys.modules["fused._global_api"] = global_api
    try:
        spec = importlib.util.spec_from_file_location("_list_shim_under_test", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    finally:
        for key, prev in saved.items():
            if prev is None:
                sys.modules.pop(key, None)
            else:
                sys.modules[key] = prev
    return module


def _wire_list_shim(tmp_path, monkeypatch, body: str) -> None:
    shim = tmp_path / "list_shim.py"
    shim.write_text(body, encoding="utf-8")
    monkeypatch.setattr(
        canvases_mod, "_shim_list_command", lambda cli: [sys.executable, str(shim)]
    )


def test_list_shim_reports_previews_and_updated_at(harness, tmp_path, monkeypatch):
    harness.log_in()
    beta = harness.clones / "beta"
    beta.mkdir(parents=True)
    (beta / "canvas.toml").write_text("", encoding="utf-8")
    _wire_list_shim(
        tmp_path,
        monkeypatch,
        "import json, sys\n"
        "json.dump([\n"
        "  {'name': 'alpha', 'id': 'id-a', 'preview_url': 'https://s3/signed.png',\n"
        "   'last_updated': '2026-08-18T06:10:17.419215Z'},\n"
        "  {'name': 'beta', 'id': 'id-b', 'preview_url': None, 'last_updated': None},\n"
        "], sys.stdout)\n",
    )
    res = harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    assert res.status_code == 200
    canvases = {c["name"]: c for c in res.json()["canvases"]}
    assert canvases["alpha"]["preview_url"] == "https://s3/signed.png"
    assert canvases["alpha"]["id"] == "id-a"
    assert isinstance(canvases["alpha"]["updated_at"], float)
    assert canvases["alpha"]["cloned"] is False
    assert canvases["beta"]["preview_url"] is None
    assert canvases["beta"]["cloned"] is True


def test_list_shim_code_udf_count_passes_through(harness, tmp_path, monkeypatch):
    # The count exists for every canvas the listing names, cloned or not — it is
    # computed from the node list the lite payload already carried, so a card can
    # show "N UDFs" (and tile N map thumbnails) before anything is cloned.
    harness.log_in()
    _wire_list_shim(
        tmp_path,
        monkeypatch,
        "import json, sys\n"
        "json.dump([\n"
        "  {'name': 'alpha', 'id': 'id-a', 'n_code_udfs': 6, 'last_updated': None},\n"
        "  {'name': 'beta', 'id': 'id-b', 'n_code_udfs': 0, 'last_updated': None},\n"
        # A shim from an older install, or one whose payload had no node list.
        "  {'name': 'gamma', 'id': 'id-c', 'last_updated': None},\n"
        "  {'name': 'delta', 'id': 'id-d', 'n_code_udfs': 'six', 'last_updated': None},\n"
        "], sys.stdout)\n",
    )
    res = harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    assert res.status_code == 200
    canvases = {c["name"]: c for c in res.json()["canvases"]}
    assert canvases["alpha"]["n_code_udfs"] == 6
    # Zero is a real answer (an empty canvas), NOT a missing one — the card
    # shows "No UDFs present in the canvas" for it rather than a map tile.
    assert canvases["beta"]["n_code_udfs"] == 0
    assert canvases["gamma"]["n_code_udfs"] is None
    assert canvases["delta"]["n_code_udfs"] is None


def test_list_external_cli_entries_carry_a_null_code_udf_count(harness):
    # The bare-name `canvas list` fallback has no node list to count, but the key
    # is still present so the client does not have to special-case its absence.
    harness.log_in()
    res = harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    canvases = {c["name"]: c for c in res.json()["canvases"]}
    assert canvases["alpha"]["n_code_udfs"] is None


def test_shim_code_udf_count_excludes_notes_widgets_and_apps():
    # Mirrors the workbench client's getCodeUdfCount: sticky notes and widgets
    # are nodes but not code, and an `app` node is a published app.
    shim = _load_list_shim()
    assert (
        shim._code_udf_count(
            {
                "udf_ids": [
                    {"slug": "airbnb_data", "udf_type": "auto"},
                    {"slug": "note_3", "udf_type": "auto"},
                    {"slug": "widget_1", "udf_type": "auto"},
                    {"slug": "my_app", "udf_type": "app"},
                    {"slug": "square_numbers", "udf_type": "auto"},
                    "not-a-dict",
                ]
            }
        )
        == 2
    )
    assert shim._code_udf_count({"udf_ids": []}) == 0
    assert shim._code_udf_count({}) is None


def test_list_shim_expired_credentials_map_to_401(harness, tmp_path, monkeypatch):
    harness.log_in()
    _wire_list_shim(
        tmp_path,
        monkeypatch,
        "import sys\n"
        "sys.stderr.write('Error: please re-authenticate with fused login\\n')\n"
        "sys.exit(1)\n",
    )
    res = harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    assert res.status_code == 401


def test_list_external_cli_entries_have_null_preview_fields(harness):
    # The stub CLI is an external FUSED_RENDER_FUSED_BIN, so the fallback
    # `canvas list` path runs: bare names, no previews or updated_at.
    harness.log_in()
    res = harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    canvases = {c["name"]: c for c in res.json()["canvases"]}
    assert canvases["alpha"]["preview_url"] is None
    assert canvases["alpha"]["updated_at"] is None
    assert canvases["alpha"]["preview_pending"] is False


# Preview signing off the listing's critical path (D364): the list shim reports
# an uploaded preview as pending, and POST /api/canvases/previews signs the
# whole batch afterwards.
def _wire_previews_shim(tmp_path, monkeypatch, body: str) -> None:
    shim = tmp_path / "previews_shim.py"
    shim.write_text(body, encoding="utf-8")
    monkeypatch.setattr(
        canvases_mod, "_shim_previews_command", lambda cli: [sys.executable, str(shim)]
    )


def test_list_reports_a_pending_preview_without_signing_it(harness, tmp_path, monkeypatch):
    harness.log_in()
    _wire_list_shim(
        tmp_path,
        monkeypatch,
        "import json, sys\n"
        "json.dump([\n"
        "  {'name': 'alpha', 'id': 'id-a', 'preview_url': None,\n"
        "   'preview_pending': True, 'last_updated': None},\n"
        "  {'name': 'beta', 'id': None, 'preview_url': None,\n"
        "   'preview_pending': True, 'last_updated': None},\n"
        "], sys.stdout)\n",
    )
    res = harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    assert res.status_code == 200
    canvases = {c["name"]: c for c in res.json()["canvases"]}
    assert canvases["alpha"]["preview_pending"] is True
    assert canvases["alpha"]["preview_url"] is None
    # No id means nothing to sign, so it is not advertised as pending.
    assert canvases["beta"]["preview_pending"] is False


def test_previews_endpoint_signs_the_batch_it_is_given(harness, tmp_path, monkeypatch):
    harness.log_in()
    # The shim reads the ids as JSON on stdin — assert that, not just the output.
    _wire_previews_shim(
        tmp_path,
        monkeypatch,
        "import json, sys\n"
        "ids = json.load(sys.stdin)\n"
        "json.dump({i: None if i == 'id-none' else 'https://s3/%s.png' % i for i in ids},\n"
        "          sys.stdout)\n",
    )
    res = harness.client.post(
        "/api/canvases/previews", json={"env": ENV, "ids": ["id-a", "id-none"]}, headers=GUARD
    )
    assert res.status_code == 200
    assert res.json()["previews"] == {
        "id-a": "https://s3/id-a.png",
        "id-none": None,
    }


def test_previews_endpoint_is_guarded_and_validates_its_input(harness):
    harness.log_in()
    assert harness.client.post("/api/canvases/previews", json={"env": ENV, "ids": []}).status_code == 403
    bad = harness.client.post("/api/canvases/previews", json={"env": ENV, "ids": "id-a"}, headers=GUARD)
    assert bad.status_code == 400
    # An empty batch is answered without running anything at all.
    empty = harness.client.post("/api/canvases/previews", json={"env": ENV, "ids": []}, headers=GUARD)
    assert empty.status_code == 200
    assert empty.json() == {"previews": {}}


def test_previews_endpoint_caps_the_batch_size(harness, tmp_path, monkeypatch):
    harness.log_in()
    _wire_previews_shim(
        tmp_path,
        monkeypatch,
        "import json, sys\n"
        "json.dump({'n': str(len(json.load(sys.stdin)))}, sys.stdout)\n",
    )
    over = canvases_mod.PREVIEWS_MAX_IDS + 10
    res = harness.client.post(
        "/api/canvases/previews",
        json={"env": ENV, "ids": [f"id-{i}" for i in range(over)]},
        headers=GUARD,
    )
    assert res.status_code == 200
    assert res.json()["previews"]["n"] == str(canvases_mod.PREVIEWS_MAX_IDS)


def test_previews_endpoint_on_an_external_cli_answers_empty(harness):
    # The stub CLI is an external FUSED_RENDER_FUSED_BIN: that path never
    # reports a pending preview, so there is nothing to sign — and no error.
    harness.log_in()
    res = harness.client.post(
        "/api/canvases/previews", json={"env": ENV, "ids": ["id-a"]}, headers=GUARD
    )
    assert res.status_code == 200
    assert res.json() == {"previews": {}}


def test_previews_endpoint_maps_expired_credentials_to_401(harness, tmp_path, monkeypatch):
    harness.log_in()
    _wire_previews_shim(
        tmp_path,
        monkeypatch,
        "import sys\n"
        "sys.stderr.write('Error: please re-authenticate with fused login\\n')\n"
        "sys.exit(1)\n",
    )
    res = harness.client.post(
        "/api/canvases/previews", json={"env": ENV, "ids": ["id-a"]}, headers=GUARD
    )
    assert res.status_code == 401


def test_previews_endpoint_requires_a_login(harness, tmp_path, monkeypatch):
    _wire_previews_shim(tmp_path, monkeypatch, "import sys\nsys.exit(1)\n")
    res = harness.client.post(
        "/api/canvases/previews", json={"env": ENV, "ids": ["id-a"]}, headers=GUARD
    )
    assert res.status_code == 409


def test_create_canvas_runs_cli(harness):
    harness.log_in()
    res = harness.client.post("/api/canvases/create", json={"env": ENV, "name": "gamma"}, headers=GUARD)
    assert res.status_code == 200
    assert res.json() == {"ok": True, "name": "gamma"}
    assert ["workbench", "canvas", "create", "gamma"] in harness.calls()


def test_create_canvas_seeds_the_starter_udf_on_the_server(harness, tmp_path):
    # The CLI creates an empty canvas; the starter UDF must reach the server
    # before the clone, or the embed's full disk state wipes the workbench's
    # client-only default.
    harness.log_in()
    shipped = tmp_path / "shipped"
    harness.set_scenario({"push_capture": str(shipped), "pull_files": {"canvas.toml": ""}})
    res = harness.client.post("/api/canvases/create", json={"env": ENV, "name": "gamma"}, headers=GUARD)
    assert res.status_code == 200
    pushes = [c for c in harness.calls() if c[1:3] == ["canvas", "push"]]
    assert len(pushes) == 1 and pushes[0][-2:] == ["--canvas", "gamma"]
    assert "@fused.udf" in (shipped / "udf.py").read_text(encoding="utf-8")
    doc = canvas_snapshot._load_toml(str(shipped / "canvas.toml"))
    assert doc["type"] == "canvas"
    assert doc["canvas"]["nodes"] == [
        {"udfName": "udf", "x": 100, "y": 100, "zIndex": 1, "width": 700, "height": 500,
         "title": "udf", "visible": True, "nodeDescriptionScaleFactor": 1.5}]


def test_create_canvas_does_not_seed_a_canvas_that_has_nodes(harness):
    harness.log_in()
    for files in (
        {"canvas.toml": 'type = "canvas"\n[[canvas.nodes]]\nudfName = "a"\n', "a.py": "x = 1\n"},
        # A source file with no row is the user's too: never overwritten.
        {"canvas.toml": 'type = "canvas"\n', "udf.py": "mine = 1\n"},
    ):
        harness.log.unlink(missing_ok=True)
        harness.set_scenario({"pull_files": files})
        res = harness.client.post("/api/canvases/create", json={"env": ENV, "name": "gamma"}, headers=GUARD)
        assert res.status_code == 200
        assert not [c for c in harness.calls() if c[1:3] == ["canvas", "push"]], files


def test_create_canvas_succeeds_when_seeding_fails(harness):
    harness.log_in()
    for scenario, pushed in (({"pull_fail": True}, False),
                             ({"push_fail_lines": ["Error: boom"]}, True)):
        harness.log.unlink(missing_ok=True)
        harness.set_scenario(scenario)
        res = harness.client.post("/api/canvases/create", json={"env": ENV, "name": "gamma"}, headers=GUARD)
        assert res.status_code == 200
        assert res.json() == {"ok": True, "name": "gamma"}
        assert bool([c for c in harness.calls() if c[1:3] == ["canvas", "push"]]) is pushed


def test_create_canvas_rejects_bad_names(harness):
    harness.log_in()
    for bad in ("a-b", "a b", ""):
        res = harness.client.post("/api/canvases/create", json={"env": ENV, "name": bad}, headers=GUARD)
        assert res.status_code == 400, bad


def test_logout_clears_credentials_and_stops_watchers(harness):
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    manager = canvases_mod._syncs.get((ENV, "alpha"))
    assert manager is not None
    res = harness.client.post("/api/canvases/logout", headers=GUARD)
    assert res.status_code == 200
    assert not harness.creds.exists()
    assert manager.stop_event.is_set()
    assert canvases_mod._syncs == {}


def test_delete_canvas_stops_sync_runs_cli_and_removes_clone(harness):
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    manager = canvases_mod._syncs.get((ENV, "alpha"))
    assert manager is not None
    sync = harness.root / ".sync"
    (sync / "push" / "alpha").mkdir(parents=True)
    (sync / "trash" / "alpha").mkdir(parents=True)
    (sync / "alpha.json").write_text("{}", encoding="utf-8")
    res = harness.client.post("/api/canvases/delete", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200, res.text
    assert res.json() == {"ok": True, "name": "alpha", "env": ENV, "removed_local": True}
    assert ["workbench", "canvas", "delete", "alpha"] in harness.calls()
    assert manager.stop_event.is_set()
    assert (ENV, "alpha") not in canvases_mod._syncs
    assert not (harness.clones / "alpha").exists()
    for leftover in ("push/alpha", "trash/alpha", "alpha.json", "alpha.lock"):
        assert not (sync / leftover).exists(), leftover
    # The root itself, and the other clones' state, are untouched.
    assert harness.root.is_dir()


def test_delete_canvas_holds_sync_start_off_mid_delete(harness, monkeypatch):
    # Stopping the manager wakes the page, which reads "no watcher" and asks
    # sync/start to heal — while canvas.toml still exists. Mid-delete that
    # must be refused, or a fresh watcher (and lock) runs under the rmtree.
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert (ENV, "alpha") in canvases_mod._syncs
    seen: list[int] = []
    real_cli = canvases_mod._run_cli

    def cli_with_heal(args, timeout, env):
        if args[:3] == ["workbench", "canvas", "delete"]:
            res = harness.client.post("/api/canvases/sync/start",
                                      json={"env": ENV, "name": "alpha"}, headers=GUARD)
            seen.append(res.status_code)
            assert res.json().get("code") == "deleting"
            # And the clone's writer lock is this request's for the whole
            # delete: the stopped manager released nothing, another process
            # would be refused.
            held = canvas_sync_state_mod.read_lock(str(harness.root / ".sync" / "alpha.lock"))
            assert held is not None and held["pid"] == os.getpid()
        return real_cli(args, timeout, env)

    monkeypatch.setattr(canvases_mod, "_run_cli", cli_with_heal)
    res = harness.client.post("/api/canvases/delete", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200, res.text
    assert seen == [409]
    assert (ENV, "alpha") not in canvases_mod._syncs
    assert not (harness.clones / "alpha").exists()
    assert not (harness.root / ".sync" / "alpha.lock").exists()
    # The hold lifts with the delete: a clone of the same name syncs again.
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    res = harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200, res.text


def test_delete_canvas_cli_failure_keeps_clone(harness, monkeypatch):
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    def failing_cli(args, timeout, env):
        if args[:3] == ["workbench", "canvas", "delete"]:
            return None, canvases_mod._error("server said no", 502)
        return real_cli(args, timeout, env)

    real_cli = canvases_mod._run_cli
    monkeypatch.setattr(canvases_mod, "_run_cli", failing_cli)
    res = harness.client.post("/api/canvases/delete", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 502
    assert (harness.clones / "alpha" / "canvas.toml").is_file()


def test_forget_file_sessions_erases_the_files_chats_and_skips_running_ones(
        tmp_path, monkeypatch):
    """A node deleted in the canvas takes the chats filed on its file: every
    non-running session `_cli_sessions` lists for the file is erased the way
    the erase route does it (`erase_task`), its transcript backed up first;
    a running one is left alone and reported."""
    from fused_render.server.routers import tasks as tasks_router

    transcript = tmp_path / "s1.jsonl"
    transcript.write_text("{}\n")
    rows = [
        {"id": "s1", "running": False, "backend": "claude", "path": str(transcript)},
        {"id": "s2", "running": True, "backend": "claude", "path": str(tmp_path / "s2.jsonl")},
    ]

    class Agent:
        calls = []

        def _cli_sessions(self, file, limit=30):
            self.calls.append((file, limit))
            return rows

    agent = Agent()
    monkeypatch.setattr(canvases_mod, "_agent_module", lambda: agent)
    monkeypatch.setattr(tasks_router, "_collect", lambda: {"s1": {"key": "s1", "session_id": "s1"}})
    erased = []
    monkeypatch.setattr(tasks_router, "erase_task", lambda key, task: erased.append((key, task["key"])))
    backups = []
    out = canvases_mod.forget_file_sessions(
        ["/clone/udf_2.py"], backup=lambda rel, data: backups.append((rel, data)))
    assert agent.calls == [("/clone/udf_2.py", None)]
    assert erased == [("s1", "s1")]
    assert out["erased"] == ["s1"] and out["skipped"] == ["s2"]
    assert backups == [(os.path.join("_sessions", "claude", "s1.jsonl"), b"{}\n")]


def test_forget_file_sessions_fallback_refusal_is_a_skip(tmp_path, monkeypatch):
    """A transcript the Tasks page does not list goes through
    `_erase_session_files` directly; a file that would not go leaves the
    session's state alone and reports it skipped, not erased."""
    from fused_render.server.routers import tasks as tasks_router

    class Agent:
        def _cli_sessions(self, file, limit=30):
            return [{"id": "s9", "running": False, "backend": "claude",
                     "path": str(tmp_path / "s9.jsonl")}]

    monkeypatch.setattr(canvases_mod, "_agent_module", lambda: Agent())
    monkeypatch.setattr(tasks_router, "_collect", lambda: {})
    monkeypatch.setattr(tasks_router, "_erase_session_files",
                        lambda sid, path: (0, False, 0, 1))
    forgotten = []
    monkeypatch.setattr(tasks_router.sessions, "forget_triage", lambda sid: forgotten.append(sid))
    out = canvases_mod.forget_file_sessions(["/clone/udf_9.py"])
    assert out["erased"] == [] and out["skipped"] == ["s9"]
    assert forgotten == []


def test_forget_file_sessions_fallback_takes_the_words_out_of_the_search(tmp_path, monkeypatch):
    """A transcript that is not a task, erased: the conversation search's
    index loses its words too, as `erase_task` does."""
    from fused_render.server.routers import tasks as tasks_router

    path = str(tmp_path / "s9.jsonl")

    class Agent:
        def _cli_sessions(self, file, limit=30):
            return [{"id": "s9", "running": False, "backend": "claude", "path": path}]

    monkeypatch.setattr(canvases_mod, "_agent_module", lambda: Agent())
    monkeypatch.setattr(tasks_router, "_collect", lambda: {})
    monkeypatch.setattr(tasks_router, "_erase_session_files",
                        lambda sid, p: (1, True, 0, 0))
    monkeypatch.setattr(tasks_router.sessions, "forget_triage", lambda sid: None)
    monkeypatch.setattr(tasks_router.tasks_store, "forget_session", lambda sid: {})
    forgotten = []
    monkeypatch.setattr(tasks_router.tasks_search, "forget",
                        lambda sid, transcript=None: forgotten.append((sid, transcript)))
    out = canvases_mod.forget_file_sessions(["/clone/udf_9.py"])
    assert out["erased"] == ["s9"]
    assert forgotten == [("s9", path)]


def test_forget_file_sessions_without_an_agent_module_is_a_no_op(monkeypatch):
    monkeypatch.setattr(canvases_mod, "_agent_module", lambda: None)
    assert canvases_mod.forget_file_sessions(["/clone/udf_2.py"]) == {
        "erased": [], "skipped": [], "files": 1}


def test_delete_canvas_rejects_bad_names(harness):
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    for bad in ("a-b", "../x", "", ".", "alpha/.."):
        res = harness.client.post("/api/canvases/delete", json={"env": ENV, "name": bad}, headers=GUARD)
        assert res.status_code == 400, bad
    assert not any(c[:3] == ["workbench", "canvas", "delete"] for c in harness.calls())
    assert (harness.clones / "alpha" / "canvas.toml").is_file()


def test_logout_failure_keeps_sync_alive_and_preserves_pending_edit(harness, monkeypatch):
    # A failed `workbench logout` must not have already torn down sync (the
    # user is still signed in) — and a local edit that was pending when the
    # attempt started must not get silently adopted as clean by the
    # pause/resume around the CLI call; it should still push once sync
    # resumes.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.5)
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    manager = canvases_mod._syncs.get((ENV, "alpha"))
    assert manager is not None

    (harness.clones / "alpha" / "udf.py").write_text("print('hi')\n", encoding="utf-8")
    deadline = time.time() + 5
    while time.time() < deadline and manager._dirty_since is None:
        time.sleep(0.02)
    assert manager._dirty_since is not None

    harness.set_scenario({"fail": "workbench unreachable"})
    res = harness.client.post("/api/canvases/logout", headers=GUARD)
    assert res.status_code != 200
    assert harness.creds.exists()
    assert not manager.stop_event.is_set()
    assert canvases_mod._syncs.get((ENV, "alpha")) is manager

    harness.set_scenario({})
    deadline = time.time() + 5
    status = None
    while time.time() < deadline:
        status = _sync_view("alpha")
        if status["push_seq"] >= 1:
            break
        time.sleep(0.05)
    assert status["push_seq"] >= 1, status

    _stop_sync("alpha")


def test_stale_credentials_map_to_401(harness):
    # A present-but-unrefreshable store: the CLI dies with its own
    # re-authenticate message, and the client needs a 401 to fall back to the
    # sign-in flow instead of a dead 502.
    harness.log_in()
    harness.set_scenario(
        {"fail": "Auth0 refused to refresh your Fused credentials. Re-authenticate by running `fused login`."}
    )
    res = harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    assert res.status_code == 401
    assert "Re-authenticate" in res.json()["error"]


def test_staff_email_is_an_exact_domain_match():
    for email in ("a@fused.io", "A@Fused.IO"):
        assert fusedcli_mod.is_staff_email(email)
    for email in ("a@notfused.io", "a@fused.io.evil.com", "a@sub.fused.io", "@fused.io", "a@b@fused.io", None):
        assert not fusedcli_mod.is_staff_email(email)


def test_unstable_is_never_a_user_pick_and_joins_for_staff(monkeypatch, tmp_path):
    creds = tmp_path / "credentials"
    monkeypatch.setenv("FUSED_RENDER_FUSED_CREDENTIALS", str(creds))
    assert fusedcli_mod._enabled_envs_from({"workbench_envs_enabled": ["unstable"]}) == ("prod",)
    assert fusedcli_mod._enabled_envs_from({"workbench_env": "unstable"}) == ("prod",)
    staff = {"workbench_envs_enabled": ["prod"], fusedcli_mod.STAFF_PREF_KEY: True}
    # Signed out: the verdict alone turns nothing on.
    assert fusedcli_mod._enabled_envs_from(staff) == ("prod",)
    creds.write_text("{}")
    assert fusedcli_mod._enabled_envs_from(staff) == ("unstable", "prod")
    # Staging is off until switched on; unstable can be switched off.
    key = fusedcli_mod.STAFF_ENVS_PREF_KEY
    assert fusedcli_mod._enabled_envs_from({**staff, key: ["unstable", "staging"]}) == (
        "unstable", "staging", "prod")
    assert fusedcli_mod._enabled_envs_from({**staff, key: []}) == ("prod",)
    # The stored picks mean nothing without the verdict.
    assert fusedcli_mod._enabled_envs_from(
        {"workbench_envs_enabled": ["prod"], key: ["staging"]}) == ("prod",)


def test_a_moved_custom_is_enabled_once(monkeypatch):
    """`[envs.custom]` makes `custom` both a built-in env and a deployment key."""
    monkeypatch.setattr(fusedcli_mod, "deployment_keys", lambda: ("custom", "acme"))
    assert fusedcli_mod._enabled_envs_from(
        {"workbench_envs_enabled": ["prod", "custom", "acme"]}) == ("prod", "custom", "acme")


def test_only_staff_may_switch_the_internal_environments(harness):
    from fused_render.shell import prefs

    put = lambda envs: harness.client.put(  # noqa: E731
        "/api/prefs", json={"workbench_envs_enabled": envs}, headers=GUARD)
    assert put(["prod", "staging"]).status_code == 400
    harness.log_in()
    harness.set_scenario({"whoami": {"handle": "v", "email": "v@fused.io"}})
    harness.client.get("/api/canvases/whoami?env=prod", headers=GUARD)
    res = put(["prod", "staging"])
    assert res.status_code == 200, res.text
    assert res.json()["workbench"]["staff"] is True
    assert res.json()["workbench"]["enabled"] == ["staging", "prod"]
    assert prefs.read_prefs()[fusedcli_mod.STAFF_ENVS_PREF_KEY] == ["staging"]
    status = harness.client.get("/api/canvases/status").json()
    assert status["staff"] is True and status["enabled_envs"] == ["staging", "prod"]
    # An internal one alone is not a list: one of the person's own stays on.
    assert put(["staging"]).status_code == 400


def test_whoami_signed_out_runs_no_cli(harness):
    """Signed out, the CLI would start its own browser sign-in and hold
    localhost:3000 — the port the Sign in button needs."""
    res = harness.client.get("/api/canvases/whoami?env=unstable", headers=GUARD)
    assert res.status_code == 409
    assert _spawns(harness, "whoami") == []


def test_whoami_extracts_handle(harness):
    harness.log_in()
    harness.set_scenario({"whoami": {"username": "vasu"}})
    res = harness.client.get("/api/canvases/whoami?env=unstable", headers=GUARD)
    assert res.status_code == 200
    assert res.json()["handle"] == "vasu"


def test_hosted_whoami_records_the_staff_verdict_and_logout_drops_it(harness):
    from fused_render.shell import prefs

    harness.log_in()
    harness.set_scenario({"whoami": {"handle": "v", "email": "v@fused.io"}})
    res = harness.client.get("/api/canvases/whoami?env=prod", headers=GUARD)
    assert res.json()["email"] == "v@fused.io"
    assert prefs.read_prefs().get(fusedcli_mod.STAFF_PREF_KEY) is True
    assert harness.client.post("/api/canvases/logout", headers=GUARD).status_code == 200
    # Fail closed: a new login is not staff until its own whoami says so.
    assert prefs.read_prefs().get(fusedcli_mod.STAFF_PREF_KEY) is False


def _spawns(harness, word):
    return [c for c in harness.calls() if word in c]


def test_whoami_second_call_within_ttl_spawns_once(harness):
    harness.log_in()
    a = harness.client.get("/api/canvases/whoami?env=unstable", headers=GUARD)
    b = harness.client.get("/api/canvases/whoami?env=unstable", headers=GUARD)
    assert a.status_code == b.status_code == 200
    assert a.json() == b.json()
    assert len(_spawns(harness, "whoami")) == 1


def test_whoami_cache_is_keyed_by_env(harness):
    harness.log_in()
    harness.client.get(f"/api/canvases/whoami?env={ENV}", headers=GUARD)
    harness.client.get(f"/api/canvases/whoami?env={OTHER_ENV}", headers=GUARD)
    assert len(_spawns(harness, "whoami")) == 2


def test_cli_error_is_not_cached(harness):
    harness.log_in()
    harness.set_scenario({"fail": "boom"})
    res = harness.client.get("/api/canvases/whoami?env=unstable", headers=GUARD)
    assert res.status_code == 502
    harness.set_scenario({}, keep_cache=True)
    res = harness.client.get("/api/canvases/whoami?env=unstable", headers=GUARD)
    assert res.status_code == 200


def test_list_has_no_memory_cache(harness):
    # The listing is never kept in memory: a hit there answered `stale: false`
    # and the catalog never revalidated. Without a disk baseline (the harness
    # token is no JWT, so `_listing_account` misses) every call asks the CLI.
    harness.log_in()
    first = harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    second = harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    assert first.status_code == second.status_code == 200
    assert first.json()["stale"] is False and second.json()["stale"] is False
    assert len(_spawns(harness, "list")) == 2
    # The endpoint mutates its entries (`cloned`); a hit must carry it afresh.
    assert all("cloned" in c for c in first.json()["canvases"])
    assert all("cloned" in c for c in second.json()["canvases"])


def test_create_invalidates_list_cache(harness):
    harness.log_in()
    harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    res = harness.client.post("/api/canvases/create", json={"name": "gamma", "env": ENV},
                              headers=GUARD)
    assert res.status_code == 200
    harness.client.get("/api/canvases/list?env=unstable", headers=GUARD)
    assert len(_spawns(harness, "list")) == 2


def test_logout_invalidates_whoami_cache(harness):
    harness.log_in()
    harness.client.get("/api/canvases/whoami?env=unstable", headers=GUARD)
    assert harness.client.post("/api/canvases/logout", headers=GUARD).status_code == 200
    harness.log_in()
    harness.client.get("/api/canvases/whoami?env=unstable", headers=GUARD)
    assert len(_spawns(harness, "whoami")) == 2


def test_concurrent_whoami_is_single_flight(harness, monkeypatch):
    import types

    harness.log_in()
    count = []

    def slow_cli(args, timeout, env):
        count.append(1)
        time.sleep(0.3)
        return types.SimpleNamespace(stdout='{"handle":"h"}', returncode=0), None

    monkeypatch.setattr(canvases_mod, "_run_cli", slow_cli)
    codes = []
    threads = [threading.Thread(target=lambda: codes.append(harness.client.get(
        "/api/canvases/whoami?env=unstable", headers=GUARD).status_code))
        for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(20)
    assert len(count) == 1
    assert codes == [200] * 4


@pytest.mark.parametrize("ttl,computes", [(0, 2), (60, 1)])
def test_token_cache_only_until_expiry(harness, ttl, computes):
    harness.log_in()
    runs = []

    def compute():
        runs.append(1)
        return ("ok", {"access_token": "t"})

    for _ in range(2):
        out = canvases_mod._cached_cli("token", ENV, compute, lambda payload: ttl)
        assert out == ("ok", {"access_token": "t"})
    assert len(runs) == computes


def test_clone_rejects_bad_names(harness):
    harness.log_in()
    for bad in ("../x", "a b", "a-b", ""):
        res = harness.client.post("/api/canvases/clone", json={"env": ENV, "name": bad}, headers=GUARD)
        assert res.status_code == 400, bad


def test_clone_pulls_into_canvases_dir(harness):
    harness.log_in()
    res = harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200
    assert os.path.isfile(harness.clones / "alpha" / "canvas.toml")
    pulls = [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "pull"]]
    assert pulls and "--force" in pulls[0]


def test_clone_cli_failure_surfaces_message(harness):
    harness.log_in()
    harness.set_scenario({"fail": "no such canvas"})
    res = harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 502
    assert "no such canvas" in res.json()["error"]


def test_sync_start_requires_a_clone(harness):
    harness.log_in()
    res = harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 409


def test_sync_start_on_stale_clone_pushes_pending_edit(harness, monkeypatch):
    # Reopening an already-cloned canvas (or a server restart re-arming the
    # watcher) must not trust whatever's on disk as clean baseline — files
    # that predate the "just came out of a clone" window start dirty, so a
    # genuinely unpushed edit from before the watcher existed still pushes.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    monkeypatch.setattr(canvases_mod, "_FRESH_WINDOW_S", 1.0)
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    old = time.time() - 120
    for f in (harness.clones / "alpha").iterdir():
        os.utime(f, (old, old))

    res = harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200

    deadline = time.time() + 5
    status = None
    while time.time() < deadline:
        status = _sync_view("alpha")
        if status["push_seq"] >= 1:
            break
        time.sleep(0.05)
    assert status["push_seq"] >= 1, status
    _stop_sync("alpha")


def test_sync_start_on_fresh_clone_does_not_push(harness, monkeypatch):
    # The mirror case: files just written by `clone --force` are all within
    # the fresh window, so sync/start must NOT fire a spurious push.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    time.sleep(0.4)
    status = _sync_view("alpha")
    assert status["push_seq"] == 0
    _stop_sync("alpha")


def test_sync_watches_debounces_and_pushes(harness, monkeypatch):
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    res = harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200
    assert _sync_view("alpha")["watching"] is True

    # The clone's own files are the baseline — no push without a change.
    time.sleep(0.4)
    assert not [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]

    (harness.clones / "alpha" / "udf.py").write_text("print('hi')\n", encoding="utf-8")
    deadline = time.time() + 5
    while time.time() < deadline:
        status = _sync_view("alpha")
        if status["push_seq"] >= 1:
            break
        time.sleep(0.05)
    assert status["push_seq"] >= 1, status
    pushes = [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]
    assert pushes and pushes[0][-2:] == ["--canvas", "alpha"]

    stop = _stop_sync("alpha")
    assert stop is True


_REMOTE_PULL_FILES = {
    "canvas.toml": 'type = "canvas"\n',
    "remote_udf.py": "print('from workbench')\n",
}


def test_sync_pulls_remote_changes_when_clean(harness, monkeypatch):
    """External CLI (no shims): the poll's dry-run only DETECTS the move
    (server_stale) — nothing is force-pulled by itself — and the explicit Pull
    brings it down. The pull's own writes are baseline, not an edit to push."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    harness.set_scenario({"pull_dry": "would update: remote_udf.py",
                          "pull_files": _REMOTE_PULL_FILES})
    status = _wait_sync(lambda s: s["server_stale"] is not None)
    assert status["server_stale"] is not None, status
    forces = [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "pull"]
              and "--force" in c]
    assert len(forces) == 1, forces  # the clone's only
    assert not (harness.clones / "alpha" / "remote_udf.py").exists()

    # The real CLI's dry-run reports up to date once the files match.
    harness.set_scenario({"pull_files": _REMOTE_PULL_FILES})
    res = harness.client.post("/api/canvases/sync/pull", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200 and res.json()["ok"] is True, res.text
    assert _sync_view("alpha")["pull_seq"] == 1
    assert _sync_view("alpha")["server_stale"] is None
    assert (harness.clones / "alpha" / "remote_udf.py").exists()
    time.sleep(0.4)
    assert not [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]
    _stop_sync("alpha")


def test_sync_poll_ignores_a_cache_only_dry_run_diff(harness, monkeypatch):
    """External CLI (no shims): a clean clone holding only a local
    `__pycache__` — invisible to the fingerprint that gates the poll — is
    listed by the real CLI's dry-run as files to remove. That is not a remote
    move: the canvas must not go server-stale and hold its pushes."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.set_scenario({"pull_dry": "would prompt: remove __pycache__/a.cpython-312.pyc\n"
                                      "would prompt: remove sub/__pycache__/b.pyc\n"})

    def dry_runs():
        return [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "pull"]
                and "--dry-run" in c]

    seen = len(dry_runs())
    deadline = time.time() + 10
    while time.time() < deadline and len(dry_runs()) < seen + 3:
        time.sleep(0.05)
    assert len(dry_runs()) >= seen + 3
    assert _sync_view("alpha")["server_stale"] is None
    _stop_sync("alpha")


def test_sync_pull_reprobe_diff_triggers_push(harness, monkeypatch):
    # A dry-run right after the force pull that STILL reports a diff (e.g. a
    # local edit landed while `--force` itself was running) means local
    # moved away from what was just pulled — local wins: the pull must mark
    # dirty instead of baselining as clean, so the normal debounced push
    # resolves the discrepancy.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    harness.set_scenario({"pull_dry": "would update: remote_udf.py",
                          "pull_files": _REMOTE_PULL_FILES})
    assert _wait_sync(lambda s: s["server_stale"] is not None)["server_stale"] is not None
    res = harness.client.post("/api/canvases/sync/pull", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200 and res.json()["ok"] is True, res.text
    assert _sync_view("alpha")["pull_seq"] == 1

    status = _wait_sync(lambda s: s["push_seq"] >= 1)
    assert status["push_seq"] >= 1, status
    _stop_sync("alpha")


def test_sync_pull_poll_skips_when_up_to_date(harness, monkeypatch):
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    # Each poll is a CLI subprocess spawn; a fixed sleep can end before the
    # first probe lands, so wait for it.
    def _pulls():
        return [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "pull"]]

    deadline = time.time() + 10
    while time.time() < deadline and not any("--dry-run" in c for c in _pulls()):
        time.sleep(0.05)
    pulls = _pulls()
    # Dry-run probes happened, but nothing was applied (no --force beyond the
    # initial clone) and pull_seq stayed 0.
    assert any("--dry-run" in c for c in pulls)
    assert len([c for c in pulls if "--force" in c]) == 1  # the clone only
    status = _sync_view("alpha")
    assert status["pull_seq"] == 0
    _stop_sync("alpha")


def test_sync_push_failure_reports_error(harness, monkeypatch):
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.set_scenario({"fail": "push exploded"})
    (harness.clones / "alpha" / "udf.py").write_text("x = 1\n", encoding="utf-8")
    deadline = time.time() + 5
    status = None
    while time.time() < deadline:
        status = _sync_view("alpha")
        if status["push_state"] == "error":
            break
        time.sleep(0.05)
    assert status and status["push_state"] == "error"
    assert "push exploded" in status["error"]


_VALIDATION_LINES = [
    "error: node 'buffer' has no source file (buffer.py missing)",
    "error: edge references unknown node 'join'",
    "error: widget_map.json: {{udf.buffer}} does not resolve",
    "error: widget_map.json: param 'radius' not in UDF signature",
    "Error: Canvas validation failed with 4 error(s). "
    "Fix the errors or use --no-validate to push anyway.",
]


def _fail_push_with_validation(harness, monkeypatch) -> dict:
    """Drive the watcher into a failed push whose stderr is a full
    validation report; return the error status."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    harness.log_in()
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.set_scenario({"push_fail_lines": _VALIDATION_LINES})
    (harness.clones / "alpha" / "udf.py").write_text("x = 1\n", encoding="utf-8")
    deadline = time.time() + 5
    status = None
    while time.time() < deadline:
        status = _sync_view("alpha")
        if status["push_state"] == "error":
            break
        time.sleep(0.05)
    assert status and status["push_state"] == "error", status
    return status


def test_push_validation_failure_keeps_the_full_transcript(harness, monkeypatch):
    # cli_error keeps ONE line — right for the pill, wrong for validation,
    # where the lines that name the broken files are all above the summary.
    # error_detail carries the verbatim transcript; a later good push clears it.
    status = _fail_push_with_validation(harness, monkeypatch)
    assert status["error_detail"] == _VALIDATION_LINES
    assert "Canvas validation failed with 4 error(s)" in status["error"]

    harness.set_scenario({})
    (harness.clones / "alpha" / "udf.py").write_text("x = 2\n", encoding="utf-8")
    deadline = time.time() + 5
    while time.time() < deadline:
        status = _sync_view("alpha")
        if status["push_state"] == "idle" and status["push_seq"] >= 1:
            break
        time.sleep(0.05)
    assert status["push_state"] == "idle", status
    assert status["error_detail"] == []
    assert status["error"] is None
    _stop_sync("alpha")


def test_fix_endpoint_requires_a_failing_push(harness, monkeypatch):
    harness.log_in()
    # No watcher at all → nothing to fix.
    res = harness.client.post("/api/canvases/fix", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 409
    # A healthy watcher → still nothing to fix.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    res = harness.client.post("/api/canvases/fix", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 409
    # And the endpoint is write-guarded like every other canvases POST.
    assert harness.client.post("/api/canvases/fix", json={"env": ENV, "name": "alpha"}).status_code == 403
    _stop_sync("alpha")


def test_fix_endpoint_spawns_a_primed_claude_session(harness, monkeypatch):
    from fused_render import claude_spawn

    _fail_push_with_validation(harness, monkeypatch)
    seen = {}
    monkeypatch.setattr(
        claude_spawn, "spawn_helper",
        lambda target, prompt, mode, session_id="", **kw: (
            seen.update(target=target, prompt=prompt, mode=mode, **kw),
            {"run_id": "run-77"})[1])
    monkeypatch.setattr(claude_spawn, "record_session_when_ready",
                        lambda agent, run_id, on_tick=None: None)
    monkeypatch.setattr(claude_spawn, "load_agent", lambda: object())

    res = harness.client.post("/api/canvases/fix", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200
    assert res.json() == {"ok": True, "run_id": "run-77"}
    # Session lands on the clone dir, unattended-capable, primed with the
    # verbatim transcript plus what to do: fix and validate; the folder
    # publishes itself at the session's turn end (no sync verbs, Q7).
    assert seen["target"] == str(harness.clones / "alpha")
    assert seen["mode"] == "auto"
    # A canvas fix is a Claude feature: named, never the default agent.
    assert seen["backend"] == "claude"
    for line in _VALIDATION_LINES:
        assert line in seen["prompt"]
    assert "fused workbench canvas validate" in seen["prompt"]
    assert "publishes itself when your turn ends" in seen["prompt"]
    _stop_sync("alpha")


def test_a_fix_with_claude_switched_off_is_the_disabled_400(harness, monkeypatch):
    """`_start` refuses a disabled agent with `registry.disabled_error`'s body;
    the fix endpoint hands that over whole as a 400, not a "failed to start"
    500, and no fixer is marked active."""
    from fused_render import claude_spawn
    from fused_render.agent_backends import registry

    _fail_push_with_validation(harness, monkeypatch)
    refusal = registry.disabled_error("claude")
    monkeypatch.setattr(claude_spawn, "spawn_helper",
                        lambda *a, **kw: dict(refusal))
    res = harness.client.post("/api/canvases/fix", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 400
    assert res.json() == refusal
    status = _sync_view("alpha")
    assert status["fix_active"] is False
    _stop_sync("alpha")


def test_fix_active_blocks_a_concurrent_fixer_until_the_recorder_exits(harness, monkeypatch):
    # fix_active is set the instant a fix spawns and is what a second click
    # gets 409'd against — never a guess from transcript activity, because
    # that has a grace window a slow tool call could hide inside (the bug
    # this replaced). It clears when the recorder thread exits, whatever the
    # reason — here simulated by blocking record_session_when_ready on an
    # Event so the test controls exactly when that is.
    from fused_render import claude_spawn

    _fail_push_with_validation(harness, monkeypatch)
    release = threading.Event()
    monkeypatch.setattr(
        claude_spawn, "spawn_helper",
        lambda target, prompt, mode, session_id="", **kw: {"run_id": "run-1"})
    monkeypatch.setattr(claude_spawn, "load_agent", lambda: object())
    monkeypatch.setattr(
        claude_spawn, "record_session_when_ready",
        lambda agent, run_id: release.wait(5))

    res = harness.client.post("/api/canvases/fix", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200
    status = _sync_view("alpha")
    assert status["fix_active"] is True

    # A second click while the first fixer is still working is refused, not
    # raced onto the same clone.
    res = harness.client.post("/api/canvases/fix", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 409

    # The recorder thread exiting (for ANY reason — here, the fake unblocks)
    # is what clears the lock, not a "done" observed mid-run.
    release.set()
    deadline = time.time() + 5
    while time.time() < deadline:
        status = _sync_view("alpha")
        if status["fix_active"] is False:
            break
        time.sleep(0.05)
    assert status["fix_active"] is False

    # A push still in error and no active fixer → a new fix is allowed again.
    monkeypatch.setattr(
        claude_spawn, "spawn_helper",
        lambda target, prompt, mode, session_id="", **kw: {"run_id": "run-2"})
    res = harness.client.post("/api/canvases/fix", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200
    assert res.json()["run_id"] == "run-2"
    _stop_sync("alpha")


def test_fix_active_clears_even_when_the_recorder_never_sees_done(harness, monkeypatch):
    # record_session_when_ready can return without ever observing "done" (its
    # own poll cap, an exception, or — here — load_agent() itself blowing up
    # inside the recorder thread). The lock must still clear: the fallback is
    # the recorder thread exiting at all, not a specific outcome inside it.
    from fused_render import claude_spawn

    _fail_push_with_validation(harness, monkeypatch)
    monkeypatch.setattr(
        claude_spawn, "spawn_helper",
        lambda target, prompt, mode, session_id="", **kw: {"run_id": "run-1"})

    def _boom():
        raise RuntimeError("agent.py failed to load")

    monkeypatch.setattr(claude_spawn, "load_agent", _boom)

    res = harness.client.post("/api/canvases/fix", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200

    deadline = time.time() + 5
    status = None
    while time.time() < deadline:
        status = _sync_view("alpha")
        if status["fix_active"] is False:
            break
        time.sleep(0.05)
    assert status["fix_active"] is False, status
    _stop_sync("alpha")


def test_fix_lock_serializes_concurrent_spawn_attempts(harness, monkeypatch):
    # The check-then-spawn-then-set sequence used to run outside any lock, so
    # two nearly-simultaneous clicks (two workspace tabs) could both read "no
    # active fix" before either had set it, and both spawn a session onto the
    # same clone. fix_lock makes that sequence atomic; this drives two REAL
    # concurrent calls at the underlying endpoint function (bypassing the
    # HTTP layer, same pattern as test_claude_permission_bridge's concurrent
    # first-run test) to prove the second one blocks on the lock rather than
    # racing through.
    from fused_render import claude_spawn

    _fail_push_with_validation(harness, monkeypatch)
    entered = threading.Event()
    release = threading.Event()
    # Held open until after both calls have returned: record_session_when_ready
    # clears active_fix_run_id with no lock of its own (it doesn't need one —
    # clearing isn't a compound check-then-act), so a stub that returns
    # instantly can race the second thread's read of active_fix_run_id and
    # make THIS TEST flaky, independent of whether fix_lock itself is correct.
    # A real recorder never returns this fast (it polls every 2s), so holding
    # it open here just removes a timing accident the stub introduced.
    recorder_release = threading.Event()
    calls = []

    def _slow_spawn(target, prompt, mode, session_id="", **kw):
        calls.append(1)
        entered.set()
        release.wait(5)
        return {"run_id": f"run-{len(calls)}"}

    monkeypatch.setattr(claude_spawn, "spawn_helper", _slow_spawn)
    monkeypatch.setattr(claude_spawn, "load_agent", lambda: object())
    monkeypatch.setattr(
        claude_spawn, "record_session_when_ready",
        lambda agent, run_id: recorder_release.wait(5))

    results = {}

    def _call(key):
        results[key] = canvases_mod.api_canvases_fix(body={"env": ENV, "name": "alpha"}, x_fused="1")

    t1 = threading.Thread(target=_call, args=("a",))
    t1.start()
    assert entered.wait(5), "first call never reached spawn_helper"
    t2 = threading.Thread(target=_call, args=("b",))
    t2.start()
    t2.join(2)
    # Still blocked on fix_lock — spawn_helper only ran once so far.
    assert "b" not in results
    assert len(calls) == 1
    release.set()
    t1.join(5)
    t2.join(5)
    assert len(calls) == 1, "a second spawn ran before the first released the lock"
    assert isinstance(results["a"], dict) and results["a"]["ok"] is True
    assert results["b"].status_code == 409
    recorder_release.set()
    _stop_sync("alpha")


def test_token_external_cli_reads_store(harness):
    # FUSED_RENDER_FUSED_BIN is an external override in this harness, so the
    # token endpoint falls back to the raw on-disk store.
    harness.log_in()
    res = harness.client.get("/api/canvases/token", headers=GUARD)
    assert res.status_code == 200
    assert res.json()["access_token"] == "tok123"


def test_token_requires_login(harness):
    res = harness.client.get("/api/canvases/token", headers=GUARD)
    assert res.status_code == 409


# -- per-env credentials: custom's own `[auth]` store (D1412) -------------------


def _custom_auth_home(monkeypatch, tmp_path, auth: bool = True):
    """HOME with a `~/.fused/settings.toml` whose `[envs.custom]` names its
    own `[auth]` store, and the harness's store override dropped so the
    per-env rule decides. Returns (prod/unstable store, custom store)."""
    home = tmp_path / "home"
    (home / ".fused").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.delenv("FUSED_RENDER_FUSED_CREDENTIALS", raising=False)
    toml = '[envs.custom]\nbase_url = "https://abc.fused.io/server/v1"\n'
    if auth:
        toml += '[envs.custom.auth]\ncredentials_path = "~/.fused/credentials-abc"\n'
    (home / ".fused" / "settings.toml").write_text(toml, encoding="utf-8")
    # Back to fused's own `~` paths, now under this HOME (conftest hides the
    # machine's settings file from every test).
    monkeypatch.setattr(canvases_mod, "_FUSED_SETTINGS_FILES",
                        ("~/.fused/settings.toml", "~/.fused/settings.json"))
    monkeypatch.setattr(canvases_mod, "named_envs_supported", lambda wait=False: True)
    return home / ".fused" / "credentials", home / ".fused" / "credentials-abc"


def _write_token(path, token: str) -> None:
    path.write_text(json.dumps({"access_token": token}), encoding="utf-8")


def test_custom_reads_the_settings_files_auth_store(tmp_path, monkeypatch):
    """custom reads its table's `[auth] credentials_path`; prod/unstable
    reset to the hosted default. No `[auth]` path means the per-key default
    store; the test override wins all."""
    hosted, custom = _custom_auth_home(monkeypatch, tmp_path)
    assert canvases_mod.credentials_file("custom") == str(custom)
    assert canvases_mod.credentials_file("prod") == str(hosted)
    assert canvases_mod.credentials_file("unstable") == str(hosted)
    _custom_auth_home(monkeypatch, tmp_path / "plain", auth=False)
    assert canvases_mod.credentials_file("custom").endswith("/.fused/credentials-custom")
    monkeypatch.setenv("FUSED_RENDER_FUSED_CREDENTIALS", "/x/creds")
    assert canvases_mod.credentials_file("custom") == "/x/creds"


def test_status_and_token_follow_the_named_envs_login(harness, tmp_path, monkeypatch):
    """A custom canvas's iframe must get the custom deployment's own token,
    never the hosted one — its tenant rejects it, and it must not be handed
    to another origin. Signed in to fused.io only, custom reads signed out."""
    hosted, custom = _custom_auth_home(monkeypatch, tmp_path)
    _write_token(hosted, "hosted-tok")
    body = harness.client.get("/api/canvases/status?env=custom").json()
    assert (body["auth_env"], body["logged_in"], body["creds_stamp"]) == ("custom", False, None)
    body = harness.client.get("/api/canvases/status").json()
    assert (body["auth_env"], body["logged_in"]) == (fusedcli_mod.DEFAULT_WORKBENCH_ENV, True)
    assert harness.client.get("/api/canvases/token?env=custom", headers=GUARD).status_code == 409
    assert harness.client.get("/api/canvases/token?env=prod",
                              headers=GUARD).json()["access_token"] == "hosted-tok"
    _write_token(custom, "abc-tok")
    body = harness.client.get("/api/canvases/status?env=custom").json()
    assert body["logged_in"] is True and body["creds_stamp"] is not None
    assert harness.client.get("/api/canvases/token?env=custom",
                              headers=GUARD).json()["access_token"] == "abc-tok"
    # Listing a custom catalog checks custom's own login too.
    os.remove(custom)
    assert harness.client.get("/api/canvases/list?env=custom", headers=GUARD).status_code == 409


def test_status_with_an_unusable_env_describes_the_default_login(harness, monkeypatch):
    """Cheap and unguarded: a stale or pinned-away pick is not a 400, it falls
    back to the auth env and says so in `auth_env`."""
    # Unpinned, a stale pick falls back to the built-in default; pinned to
    # ENV, a pick of the other env falls back to the pin.
    for env, expected in (("qa", fusedcli_mod.DEFAULT_WORKBENCH_ENV), (OTHER_ENV, ENV)):
        if env == OTHER_ENV:
            monkeypatch.setenv("FUSED_RENDER_WORKBENCH_ENV", ENV)
        res = harness.client.get(f"/api/canvases/status?env={env}")
        assert res.status_code == 200
        assert res.json()["auth_env"] == expected


def test_login_for_custom_runs_with_fused_env_custom(harness, tmp_path, monkeypatch):
    """The custom sign-in must reach its table's `[auth]` tenant; a bad env is
    refused."""
    _custom_auth_home(monkeypatch, tmp_path)
    assert harness.client.post("/api/canvases/login?env=qa", headers=GUARD).status_code == 400
    res = harness.client.post("/api/canvases/login?env=custom", headers=GUARD)
    assert res.status_code == 200
    canvases_mod._active_login.proc.wait(10)
    assert [e for e, argv in harness.env_calls() if "login" in argv] == ["custom"]


def test_a_login_for_another_store_is_neither_reused_nor_cancelled(harness, tmp_path, monkeypatch):
    """One browser sign-in at a time, matched on the store it writes: with a
    hosted sign-in waiting, a custom one is refused (not silently reused),
    custom's status does not report it in flight, and a custom sign-out
    leaves it running."""
    hosted, custom = _custom_auth_home(monkeypatch, tmp_path)
    _write_token(custom, "abc-tok")
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    canvases_mod._active_login = canvases_mod._ActiveLogin(
        proc=proc, started_at=time.time(), store=str(hosted))
    res = harness.client.post("/api/canvases/login?env=custom", headers=GUARD)
    assert res.status_code == 409 and res.json()["code"] == "login_busy"
    assert harness.client.get("/api/canvases/status?env=custom").json()["login_in_flight"] is False
    assert harness.client.get("/api/canvases/status?env=prod").json()["login_in_flight"] is True
    monkeypatch.setenv("FUSED_STUB_LOGOUT_FILE", str(custom))
    assert harness.client.post("/api/canvases/logout?env=custom", headers=GUARD).status_code == 200
    assert proc.poll() is None, "a custom sign-out cancelled the hosted sign-in"
    # Same store: reused, not refused.
    res = harness.client.post("/api/canvases/login?env=prod", headers=GUARD)
    assert res.status_code == 200 and canvases_mod._active_login.proc is proc


def test_a_takeover_login_stops_another_stores_waiting_sign_in(harness, tmp_path, monkeypatch):
    """A Sign in pressed for one env while another env's sign-in still waits
    in the browser (one the person walked away from) stops that one and
    starts its own, instead of the 409 that held the button for five
    minutes. Without `takeover` the old refusal stands."""
    hosted, _custom = _custom_auth_home(monkeypatch, tmp_path)
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    canvases_mod._active_login = canvases_mod._ActiveLogin(
        proc=proc, started_at=time.time(), store=str(hosted), env="prod")
    res = harness.client.post("/api/canvases/login?env=custom&takeover=1", headers=GUARD)
    assert res.status_code == 200, res.text
    assert proc.poll() is not None, "the abandoned sign-in was left running"
    assert canvases_mod._active_login.proc is not proc
    assert canvases_mod._active_login.env == "custom"
    canvases_mod._active_login.proc.wait(10)


def test_status_says_why_the_last_sign_in_ended(harness):
    """The driver's `FUSED_LOGIN_ERROR` line is what the page says once the
    child is gone (it was "Sign-in was not completed" whatever happened); the
    next sign-in for that store drops it."""
    script = "print('FUSED_LOGIN_ERROR Port 3000 is in use by another program.', flush=True)"
    proc = subprocess.Popen([sys.executable, "-c", script], stdout=subprocess.PIPE)
    login = canvases_mod._ActiveLogin(
        proc=proc, started_at=time.time(), store=canvases_mod.credentials_file(ENV), env=ENV)
    canvases_mod._active_login = login
    threading.Thread(target=canvases_mod._drain_login, args=(login,), daemon=True).start()
    proc.wait(10)
    body = harness.client.get(f"/api/canvases/status?env={ENV}").json()
    assert body["login_in_flight"] is False
    assert body["login_error"] == "Port 3000 is in use by another program."
    canvases_mod._last_login_error.clear()


def test_a_sign_in_error_is_dropped_once_the_store_is_signed_in(harness, tmp_path, monkeypatch):
    """A failure kept for the page goes once the store signs in by any route,
    so signing out later does not show it again."""
    store = canvases_mod.credentials_file(ENV)
    canvases_mod._last_login_error[store] = "Port 3000 is in use by another program."
    assert harness.client.get(f"/api/canvases/status?env={ENV}").json()["login_error"]
    monkeypatch.setattr(canvases_mod, "_logged_in", lambda env=None: True)
    assert harness.client.get(f"/api/canvases/status?env={ENV}").json()["login_error"] is None
    assert store not in canvases_mod._last_login_error


def test_cancel_answers_once_the_sign_in_is_gone(harness):
    """Cancel waits for the child to exit, so the very next status read says
    no sign-in is out (a page reading it in between re-adopted the one just
    cancelled)."""
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    canvases_mod._active_login = canvases_mod._ActiveLogin(
        proc=proc, started_at=time.time(), store=canvases_mod.credentials_file(ENV), env=ENV)
    res = harness.client.post("/api/canvases/login/cancel", headers=GUARD)
    assert res.status_code == 200 and res.json()["canceled"] is True
    assert proc.poll() is not None
    assert harness.client.get(f"/api/canvases/status?env={ENV}").json()["login_in_flight"] is False


def test_logout_for_custom_stops_only_its_stores_watchers(harness, tmp_path, monkeypatch):
    """custom's login is its own store: signing out of it leaves the hosted
    envs' watchers (and their store) alone."""
    hosted, custom = _custom_auth_home(monkeypatch, tmp_path)
    _write_token(hosted, "hosted-tok")
    _write_token(custom, "abc-tok")
    for env in (ENV, "custom"):
        assert harness.client.post("/api/canvases/clone", json={"env": env, "name": "alpha"},
                                   headers=GUARD).status_code == 200
        harness.client.post("/api/canvases/sync/start", json={"env": env, "name": "alpha"},
                            headers=GUARD)
    hosted_mgr = canvases_mod._syncs.get((ENV, "alpha"))
    custom_mgr = canvases_mod._syncs.get(("custom", "alpha"))
    assert hosted_mgr is not None and custom_mgr is not None
    monkeypatch.setenv("FUSED_STUB_LOGOUT_FILE", str(custom))
    assert harness.client.post("/api/canvases/logout?env=custom", headers=GUARD).status_code == 200
    assert not custom.exists() and hosted.exists()
    assert custom_mgr.stop_event.is_set()
    assert not hosted_mgr.stop_event.is_set()
    assert list(canvases_mod._syncs) == [(ENV, "alpha")]


# -- shim-backed sync: manifest probe + per-file three-way merge ---------------
#
# The manifest/zip shims are stub scripts wired in through monkeypatch (same
# pattern as _wire_list_shim). The manifest stub prints the FAKE_MANIFEST file;
# the zip stub bundles FAKE_REMOTE_DIR — mutating those two simulates the
# remote moving.

_MANIFEST_SHIM = """
import os, sys
with open(os.environ["FAKE_MANIFEST"]) as f:
    sys.stdout.write(f.read())
"""

_ZIP_SHIM = """
import io, os, sys, time, zipfile
delay = os.environ.get("FAKE_ZIP_DELAY")
if delay:
    time.sleep(float(delay))
src = os.environ["FAKE_REMOTE_DIR"]
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w") as zf:
    for root, dirs, files in os.walk(src):
        for name in files:
            path = os.path.join(root, name)
            zf.write(path, os.path.relpath(path, src))
sys.stdout.buffer.write(buf.getvalue())
"""


def _md5(text: str) -> str:
    import hashlib

    return hashlib.md5(text.encode("utf-8")).hexdigest()


class SyncShims:
    """Wires the manifest/zip shims and owns the fake remote state."""

    def __init__(self, harness, tmp_path, monkeypatch):
        manifest_shim = tmp_path / "manifest_shim.py"
        manifest_shim.write_text(_MANIFEST_SHIM, encoding="utf-8")
        zip_shim = tmp_path / "zip_shim.py"
        zip_shim.write_text(_ZIP_SHIM, encoding="utf-8")
        monkeypatch.setattr(
            canvases_mod,
            "_shim_manifest_command",
            lambda cli: [sys.executable, str(manifest_shim)],
        )
        monkeypatch.setattr(
            canvases_mod,
            "_shim_zip_command",
            lambda cli: [sys.executable, str(zip_shim)],
        )
        self.manifest_file = tmp_path / "fake_manifest.json"
        self.remote_dir = tmp_path / "fake_remote"
        self.remote_dir.mkdir()
        monkeypatch.setenv("FAKE_MANIFEST", str(self.manifest_file))
        monkeypatch.setenv("FAKE_REMOTE_DIR", str(self.remote_dir))
        self.harness = harness

    def set_manifest(self, last_updated: str, udfs: dict | None = None,
                     revision: int | None = None, **extra) -> None:
        """`revision` (and lease fields in `extra`) only when given: without
        one this is an OLD server, exactly what the shim emits for it."""
        manifest = {"id": "c1", "last_updated": last_updated, "udfs": udfs or {}, **extra}
        if revision is not None:
            manifest["revision"] = revision
        self.manifest_file.write_text(json.dumps(manifest), encoding="utf-8")

    def set_remote_files(self, files: dict) -> None:
        for old in self.remote_dir.rglob("*"):
            if old.is_file():
                old.unlink()
        for rel, content in files.items():
            path = self.remote_dir / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            # newline="": _ZIP_SHIM zips these files' raw bytes, and
            # _merge_remote hashes them exactly against seed_base()'s
            # string-derived hash and the clone's own on-disk (also
            # newline=""-written, see the STUB's canvas-pull loop) bytes.
            with open(path, "w", encoding="utf-8", newline="") as f:
                f.write(content)

    def seed_base(
        self,
        name: str,
        files: dict,
        last_updated: str,
        udfs: dict | None = None,
        env: str = ENV,
        revision: int | None = None,
    ) -> None:
        """The persisted sync-point state a manager loads at construction."""
        sync_dir = self.harness.base / env / ".sync"
        sync_dir.mkdir(parents=True, exist_ok=True)
        remote = {"id": "c1", "last_updated": last_updated, "udfs": udfs or {}}
        if revision is not None:
            remote["revision"] = revision
        (sync_dir / f"{name}.json").write_text(
            json.dumps(
                {
                    "files": {rel: _md5(content) for rel, content in files.items()},
                    "remote": remote,
                    "base_revision": revision,
                }
            ),
            encoding="utf-8",
        )


_BASE_FILES = {
    "canvas.toml": 'type = "canvas"\n',
    "a.py": "a1\n",
    "b.py": "b1\n",
}


def _cloned_shim_harness(harness, tmp_path, monkeypatch) -> SyncShims:
    harness.log_in()
    harness.set_scenario({"pull_files": _BASE_FILES})
    # Shims wired BEFORE the clone: CLAUDE.md seeding is gated on shim
    # availability (external-CLI installs never seed).
    shims = SyncShims(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    shims.seed_base("alpha", _BASE_FILES, "t1")
    shims.set_manifest("t1")
    shims.set_remote_files(_BASE_FILES)
    return shims


def _manager(name="alpha", env=ENV):
    """The live watcher for a canvas — for waiting on internal sync state that
    no endpoint exposes."""
    return canvases_mod._syncs[(env, name)]


def _sync_view(name="alpha", env=ENV) -> dict:
    """The sync counters and flags these tests wait on, read straight off the
    live manager (the old sync/status payload is gone; the page reads
    sync/state). A canvas with no live manager reads as idle."""
    with canvases_mod._SYNC_LOCK:
        m = canvases_mod._syncs.get((env, name))
    if m is None or m.stop_event.is_set():
        return {"name": name, "watching": False, "push_state": "idle", "push_seq": 0,
                "last_push_at": None, "disk_rev": 0, "watcher_epoch": None,
                "server_stale": None, "pull_seq": 0, "last_pull_at": None,
                "merge_seq": 0, "merge_rollback_seq": 0, "error": None,
                "error_detail": [], "fix_active": False}
    return {**m.status(), "watching": True, "last_push_at": m.last_push_at,
            "disk_rev": m.disk_rev, "watcher_epoch": m.watcher_epoch,
            "server_stale": m.server_stale, "pull_seq": m.pull_seq,
            "last_pull_at": m.last_pull_at, "merge_seq": m.merge_seq,
            "merge_rollback_seq": m.merge_rollback_seq,
            "fix_active": m.active_fix_run_id is not None}


def _stop_sync(name="alpha", env=ENV) -> bool:
    """Stop a canvas's watcher (what the removed sync/stop route did)."""
    with canvases_mod._SYNC_LOCK:
        m = canvases_mod._syncs.pop((env, name), None)
    if m is not None:
        m.stop()
    return m is not None


@contextlib.contextmanager
def _staged(name="alpha"):
    """Stage a local edit AND a remote move without the watcher observing a
    half-staged world.

    The remote side alone takes several writes (the bundle files, then the
    manifest that is the change signal, sometimes a scenario file too), and a
    tick in between sees states the test does not mean: a dirty clone whose
    remote has not moved yet (the debounce may push it clean before the move
    lands), or a manifest move whose bundle is not written yet. Pausing makes
    the staging atomic to the watcher at any load; `pause()` also waits out any
    op already in flight, and rebaseline=False keeps the staged local edit
    dirty — the default would adopt it as the clean sync point.
    """
    manager = _manager(name)
    manager.pause()
    try:
        yield manager
    finally:
        manager.resume(rebaseline=False)


def _pull_when_stale(harness, name="alpha") -> dict:
    """Wait for the poll to flag the remote move (`server_stale`), then Pull —
    the only way a server change reaches the clone. Returns the pull answer."""
    status = _wait_sync(lambda s: s["server_stale"] is not None, name=name)
    assert status["server_stale"] is not None, f"{status} | {_watcher_diag(name)}"
    res = harness.client.post("/api/canvases/sync/pull", json={"env": ENV, "name": name}, headers=GUARD)
    assert res.status_code == 200, res.text
    return res.json()


def _watcher_diag(name="alpha"):
    """Why the watcher is not making progress, for a wait that timed out.

    `status["watching"]` answers "have we been told to stop", not "is the
    thread running" (`not stop_event.is_set()`), and `_run()` wraps no
    try/except around its loop body — so an exception on any tick kills the
    daemon thread while the payload still reports watching: True, push_state
    idle, every seq stuck at 0. A leaked `pause_count` and a starved worker
    look identical from outside. This tells those three apart in the failure
    message, so an intermittent one arrives already diagnosed instead of as a
    truncated dict.
    """
    try:
        m = _manager(name)
    except KeyError:
        return "no manager registered"
    return (f"thread_alive={m.thread.is_alive()} pause_count={m.pause_count} "
            f"stop_set={m.stop_event.is_set()} "
            f"since_pull_poll={time.time() - m._last_pull_poll:.1f}s "
            f"dirty_since={m._dirty_since} last_error={m.last_error!r}")


# Every SCAN_INTERVAL_S/DEBOUNCE_S/PULL_POLL_S tick of canvases.py's manager
# loop spawns a fresh subprocess for the stub CLI (manifest probes, zip
# downloads, pulls, pushes, and validation calls are all
# `subprocess.run([sys.executable, ...])` — see SyncShims/Harness above), and
# a merge-then-push cycle chains several of them. This is slack for "did the
# async op finish at all" in the common wait helpers below, not a precision
# measurement of how FAST it had to be. (A couple of tests below pin their own
# tighter timeout on purpose, to prove something resolved quickly rather than
# merely at all; those are left alone.)
_WAIT_TIMEOUT_S = 8


def _wait_for(predicate, timeout=_WAIT_TIMEOUT_S):
    """Spin until `predicate()` or the deadline. Returns whether it held."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if predicate():
                return True
        except (KeyError, AttributeError):
            pass
        time.sleep(0.02)
    return False


def _wait_sync(predicate, timeout=_WAIT_TIMEOUT_S, name="alpha", env=ENV):
    deadline = time.time() + timeout
    status = None
    while time.time() < deadline:
        status = _sync_view(name, env)
        if predicate(status):
            return status
        time.sleep(0.05)
    return status


def test_sync_merges_remote_changes_while_dirty(harness, tmp_path, monkeypatch, fake_agent):
    # Remote changed b.py while the local clone had an unpushed edit to a.py
    # and no Claude run is live: the poll MERGES it on its own (owner Q8,
    # 2026-11-11) — b.py applied (local untouched), a.py kept (local wins) —
    # and the push then publishes the merged state.
    #
    # fake_agent (live="" by default — no session) stands in for the real
    # `_agent_module()`, which every watcher tick calls unconditionally to
    # warm the live-run cache. On a real, unmocked module the FIRST such call
    # in a process pays `ensure_core_templates()`'s one-time cost: a sha256
    # over every file under fused_render/templates/ (agent.py's own staged
    # source tree) plus a full copytree if unstaged — a lot of small-file I/O
    # on a call this test has no reason to exercise for real.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)  # the push waits for the merge
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    with _staged():
        (harness.clones / "alpha" / "a.py").write_text("a-local\n", encoding="utf-8")
        shims.set_remote_files({**_BASE_FILES, "b.py": "b2-remote\n"})
        shims.set_manifest("t2")

    status = _wait_sync(lambda s: s["merge_seq"] >= 1)
    assert status["merge_seq"] >= 1 and status["server_stale"] is None, \
        f"{status} | {_watcher_diag()}"
    assert status["pull_seq"] == 0, status  # nobody pressed Pull
    assert (harness.clones / "alpha" / "a.py").read_text() == "a-local\n"
    assert (harness.clones / "alpha" / "b.py").read_text() == "b2-remote\n"
    # The sync-point state lives OUTSIDE the clone dir (a CLI `pull --force`
    # removes any in-dir file that isn't in the bundle).
    assert (harness.root / ".sync" / "alpha.json").exists()
    # merge_seq is bumped under _op_lock; the "server merged" log line is
    # written after the lock is released, so it can land a moment after the
    # wait above returns. Wait for the line itself.
    deadline = time.time() + _WAIT_TIMEOUT_S
    while True:
        events = harness.client.get("/api/canvases/sync/log?env=unstable&name=alpha").json()["events"]
        merged = [e for e in events if e["action"] == "server merged"]
        if merged or time.time() >= deadline:
            break
        time.sleep(0.05)
    assert merged and "b.py" in merged[-1]["detail"], events
    s2d = harness.client.get("/api/canvases/sync/state?env=unstable&name=alpha").json()[
        "legs"]["server_to_disk"]
    assert s2d["state"] == "merged" and s2d["files"] == ["b.py"], s2d
    # The merged folder (still carrying a.py) ships.
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    pushed = _wait_sync(lambda s: s["push_seq"] >= 1)
    assert pushed["push_seq"] >= 1, f"{pushed} | {_watcher_diag()}"
    _stop_sync("alpha")


def test_stamp_only_move_with_unchanged_files_is_adopted_not_stale(
    harness, tmp_path, monkeypatch, fake_agent
):
    # The workbench's share settings (access scope / passcode) bump the
    # collection stamp and change no file. The server re-serializes
    # canvas.toml, so its bytes differ while it parses the same: that is
    # still "nothing to pull" — the probe becomes the baseline, no chip.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert _wait_for(lambda: _manager()._remote is not None)

    with _staged():
        shims.set_remote_files({**_BASE_FILES, "canvas.toml": "type = 'canvas'\n"})
        shims.set_manifest("t2")

    assert _wait_for(lambda: _manager()._remote["last_updated"] == "t2"), _watcher_diag()
    assert _sync_view("alpha")["server_stale"] is None
    # _save_base runs just after _rotate_remote: wait for the file, too.
    assert _wait_for(lambda: json.loads(
        (harness.root / ".sync" / "alpha.json").read_text())["remote"]["last_updated"] == "t2")
    _stop_sync("alpha")


def test_stamp_only_move_is_adopted_over_an_unpushed_layout_edit(
    harness, tmp_path, monkeypatch, fake_agent
):
    # The local canvas.toml was edited (not pushed yet) when the share
    # settings bumped the stamp: the server's toml is checked against the
    # sync point's rows instead of the edited local file — still adopted.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert _wait_for(lambda: _manager()._remote is not None)
    m = _manager()
    with m._op_lock:
        m._base_toml = canvases_mod.canvas_snapshot.rows_of_doc({"type": "canvas"})
        m._save_base()

    with _staged():
        (harness.clones / "alpha" / "canvas.toml").write_text(
            'type = "canvas"\n\n[canvas]\nx = 1\n', encoding="utf-8")
        shims.set_remote_files({**_BASE_FILES, "canvas.toml": "type = 'canvas'\n"})
        shims.set_manifest("t2")

    assert _wait_for(lambda: _manager()._remote["last_updated"] == "t2"), _watcher_diag()
    assert _sync_view("alpha")["server_stale"] is None
    _stop_sync("alpha")


def test_stamp_only_move_with_a_layout_change_still_reads_stale(
    harness, tmp_path, monkeypatch, fake_agent
):
    # Same stamp-only manifest move, but canvas.toml really changed (a layout
    # save) while a Claude run is live: the move is HELD (the chip goes up,
    # nothing is written), and the bundle is downloaded once for that stamp,
    # not on every poll.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert _wait_for(lambda: _manager()._remote is not None)
    fetches = []
    real_fetch = canvases_mod._SyncManager._fetch_bundle
    monkeypatch.setattr(
        canvases_mod._SyncManager, "_fetch_bundle",
        lambda self, probe: fetches.append(probe.get("last_updated")) or real_fetch(self, probe),
    )

    with _staged():
        fake_agent.live = "run-abc"
        shims.set_remote_files({**_BASE_FILES, "canvas.toml": 'type = "canvas"\nx = 1\n'})
        shims.set_manifest("t2")

    status = _wait_sync(lambda s: s["server_stale"] is not None)
    assert status["server_stale"] is not None, f"{status} | {_watcher_diag()}"
    time.sleep(0.5)  # several more polls
    assert fetches == ["t2"], fetches
    assert _manager()._remote["last_updated"] == "t1"
    assert status["server_stale"]["files"] == [
        {"path": "canvas.toml", "kind": "changed", "identical": False}], status
    _stop_sync("alpha")


def test_sync_merge_keeps_local_delete(harness, tmp_path, monkeypatch, fake_agent):
    # Local deleted b.py; the bundle still carries it. The merge must NOT
    # recreate it — the push propagates the delete. (A live run holds the
    # move so the explicit Pull is what merges it.)
    #
    # fake_agent: skip the real (expensive, first-call)
    # `_agent_module()` cold start — see test_sync_merges_remote_changes_
    # while_dirty's comment.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    with _staged():
        fake_agent.live = "run-abc"
        (harness.clones / "alpha" / "b.py").unlink()
        shims.set_remote_files({**_BASE_FILES, "a.py": "a2-remote\n"})
        shims.set_manifest("t2")

    body = _pull_when_stale(harness)
    assert body["ok"] is True, body
    assert _sync_view("alpha")["merge_seq"] >= 1
    assert (harness.clones / "alpha" / "a.py").read_text() == "a2-remote\n"
    assert not (harness.clones / "alpha" / "b.py").exists()
    # The overwritten a.py's pre-merge bytes landed in the trash safety net.
    trashed = list((harness.root / ".sync" / "trash" / "alpha").glob("*/a.py"))
    assert trashed and trashed[0].read_text() == "a1\n"
    fake_agent.live = ""
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    assert _wait_sync(lambda s: s["push_seq"] >= 1)["push_seq"] >= 1
    _stop_sync("alpha")


def test_sync_merge_applies_remote_delete_when_untouched(harness, tmp_path, monkeypatch, fake_agent):
    # Remote deleted b.py; local never touched it since the sync point → the
    # merge removes it locally. The locally-edited canvas.toml stays.
    #
    # fake_agent: see test_sync_merges_remote_changes_while_dirty.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    with _staged():
        (harness.clones / "alpha" / "canvas.toml").write_text(
            'type = "canvas"\nlocal = true\n', encoding="utf-8"
        )
        remote = dict(_BASE_FILES)
        del remote["b.py"]
        shims.set_remote_files(remote)
        shims.set_manifest("t2")

    assert _wait_sync(lambda s: s["merge_seq"] >= 1)["merge_seq"] >= 1, _watcher_diag()
    assert not (harness.clones / "alpha" / "b.py").exists()
    assert (
        harness.clones / "alpha" / "canvas.toml"
    ).read_text() == 'type = "canvas"\nlocal = true\n'
    # The remote-deleted file's bytes landed in the trash safety net.
    trashed = list((harness.root / ".sync" / "trash" / "alpha").glob("*/b.py"))
    assert trashed and trashed[0].read_text() == "b1\n"
    _stop_sync("alpha")


def test_sync_push_probes_and_merges_first(harness, tmp_path, monkeypatch, fake_agent):
    # Poll effectively disabled: the ONLY probe that can see the remote move
    # is the one _push runs before replacing the remote set.
    #
    # fake_agent: see test_sync_merges_remote_changes_while_dirty — skips the
    # real `_agent_module()` cold start the watcher's per-tick liveness check
    # would otherwise pay for real.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 1000.0)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    shims.set_remote_files({**_BASE_FILES, "b.py": "b2-remote\n"})
    shims.set_manifest("t2")
    (harness.clones / "alpha" / "a.py").write_text("a-local\n", encoding="utf-8")

    status = _wait_sync(lambda s: s["push_seq"] >= 1)
    assert status and status["push_seq"] >= 1, status
    assert status["merge_seq"] >= 1, status
    assert (harness.clones / "alpha" / "a.py").read_text() == "a-local\n"
    assert (harness.clones / "alpha" / "b.py").read_text() == "b2-remote\n"
    _stop_sync("alpha")


def test_sync_shim_poll_pulls_clean_via_cli_force(harness, tmp_path, monkeypatch, fake_agent):
    # No seeded base: the first poll adopts the manifest as baseline; the next
    # manifest change on a CLEAN clone is merged by the watcher itself, per
    # file — never through the CLI `pull --force` (Hard pull's alone) — and
    # the merge's writes are the new sync point, not a local change: no echo
    # push.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    harness.log_in()
    harness.set_scenario({"pull_files": _BASE_FILES})
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    shims = SyncShims(harness, tmp_path, monkeypatch)
    shims.set_manifest("t1")
    shims.set_remote_files(_BASE_FILES)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    assert _wait_for(lambda: getattr(_manager(), "_remote", None) is not None)
    remote = {**_BASE_FILES, "remote_udf.py": "print('from workbench')\n"}
    shims.set_remote_files(remote)
    shims.set_manifest("t2")

    status = _wait_sync(lambda s: s["merge_seq"] >= 1)
    assert status["merge_seq"] == 1 and status["pull_seq"] == 0, f"{status} | {_watcher_diag()}"
    assert (harness.clones / "alpha" / "remote_udf.py").exists()
    time.sleep(0.4)
    status = _sync_view("alpha")
    assert status["push_state"] == "idle" and status["server_stale"] is None, status
    assert not [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]
    forces = [c for c in harness.calls()
              if c[:3] == ["workbench", "canvas", "pull"] and "--force" in c]
    assert len(forces) == 1, forces  # the clone's only
    _stop_sync("alpha")


def test_sync_shim_force_pull_rechecks_before_adopting_clean(harness, tmp_path, monkeypatch,
                                                            fake_agent):
    """An edit landing DURING a HARD pull's CLI force must not be adopted as
    clean.

    The CLI's `--force` writes the clone itself, so the pull's own writes and a
    concurrent local edit both just look like "the file changed" — a window
    fingerprints cannot close. `_force_pull` therefore re-runs a `--dry-run`
    after applying; `pull_dry` makes that recheck report a diff, which is the
    CLI saying "local is not what I just pulled". Local wins: go dirty and
    push, rather than clean and silent. (A live run holds the move, so only
    the hard pull brings it.)
    """
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    harness.log_in()
    harness.set_scenario({"pull_files": _BASE_FILES})
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    shims = SyncShims(harness, tmp_path, monkeypatch)
    shims.set_manifest("t1")
    shims.set_remote_files(_BASE_FILES)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    # The first poll must adopt t1 as the baseline before the remote moves, or
    # t2 itself becomes the baseline and nothing is ever flagged.
    assert _wait_for(lambda: getattr(_manager(), "_remote", None) is not None)
    fake_agent.live = "run-abc"
    harness.set_scenario({
        "pull_files": {**_BASE_FILES, "remote_udf.py": "print('from workbench')\n"},
        "pull_dry": "Would write 1 file (local differs from the canvas).",
    })
    shims.set_remote_files({**_BASE_FILES, "remote_udf.py": "print('from workbench')\n"})
    shims.set_manifest("t2")

    assert _wait_sync(lambda s: s["server_stale"] is not None)["server_stale"] is not None
    res = harness.client.post("/api/canvases/sync/pull",
                              json={"env": ENV, "name": "alpha", "hard": True}, headers=GUARD)
    assert res.json()["ok"] is True, res.text
    assert _sync_view("alpha")["pull_seq"] == 1
    # The recheck ran at all — without it there is nothing to notice the edit.
    assert [c for c in harness.calls()
            if c[:3] == ["workbench", "canvas", "pull"] and "--dry-run" in c], \
        "no post-pull --dry-run recheck was issued"
    # Local wins: the clone is dirty and pushes, instead of being adopted clean.
    fake_agent.live = ""
    pushed = _wait_sync(lambda s: s["push_seq"] >= 1)
    assert pushed and pushed["push_seq"] >= 1, pushed
    _stop_sync("alpha")


def test_sync_merge_rolls_back_when_it_breaks_validation(harness, tmp_path, monkeypatch, fake_agent):
    # Per-file merge can mix canvas.toml from one side with source files
    # from the other and produce an unpushable clone. When post-merge
    # validation fails, the Pull is rolled back: local files restored, the
    # canvas stays server-changed and the push stays held — nothing ships
    # local over a remote change the merge could not take.
    #
    # fake_agent: see test_sync_merges_remote_changes_while_dirty.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    with _staged():
        (harness.clones / "alpha" / "a.py").write_text("a-local\n", encoding="utf-8")
        shims.set_remote_files({**_BASE_FILES, "b.py": "b2-remote\n"})
        shims.set_manifest("t2")
        harness.set_scenario({"pull_files": _BASE_FILES, "validate_fail": True})
        # Hold the auto-push until the poll has flagged the move.
        fake_agent.live = "run-abc"

    body = _pull_when_stale(harness)
    assert body["ok"] is False, body
    assert "fused canvas validate failed" in body["pull_error"], body
    fake_agent.live = ""
    status = _sync_view("alpha")
    assert status["merge_rollback_seq"] == 1 and status["merge_seq"] == 0, status
    # The merge's write to b.py was undone; local edits untouched.
    assert (harness.clones / "alpha" / "b.py").read_text() == "b1\n"
    assert (harness.clones / "alpha" / "a.py").read_text() == "a-local\n"
    # Still server-changed, so the push stays held.
    time.sleep(0.5)
    status = _sync_view("alpha")
    assert status["server_stale"] is not None and status["push_state"] == "held", status
    assert not [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]
    _stop_sync("alpha")


def test_push_aborts_when_remote_moved_and_zip_unavailable(harness, tmp_path, monkeypatch, fake_agent):
    # The pre-push probe sees the remote moved, but the zip download fails —
    # pushing anyway would wholesale-replace edits we haven't seen. The push
    # must abort and retry; once the zip works, merge + push proceed.
    #
    # fake_agent: see test_sync_merges_remote_changes_while_dirty — skips the
    # real `_agent_module()` cold start the watcher's per-tick liveness check
    # would otherwise pay for real.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 1000.0)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    broken_zip = tmp_path / "broken_zip.py"
    broken_zip.write_text("import sys\nsys.exit(1)\n", encoding="utf-8")
    working_zip_cmd = canvases_mod._shim_zip_command(None)  # monkeypatched: ignores cli
    monkeypatch.setattr(
        canvases_mod, "_shim_zip_command", lambda cli: [sys.executable, str(broken_zip)]
    )
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    shims.set_remote_files({**_BASE_FILES, "b.py": "b2-remote\n"})
    shims.set_manifest("t2")
    (harness.clones / "alpha" / "a.py").write_text("a-local\n", encoding="utf-8")

    time.sleep(1.0)
    status = _sync_view("alpha")
    assert status["push_seq"] == 0, status
    assert not [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]

    # Zip recovers → merge folds b.py in, push publishes.
    monkeypatch.setattr(canvases_mod, "_shim_zip_command", lambda cli: working_zip_cmd)
    status = _wait_sync(lambda s: s["push_seq"] >= 1)
    assert status and status["push_seq"] >= 1 and status["merge_seq"] >= 1, status
    assert (harness.clones / "alpha" / "b.py").read_text() == "b2-remote\n"
    _stop_sync("alpha")


def test_merge_abort_clears_a_stale_error_from_an_earlier_failed_push(
        harness, tmp_path, monkeypatch):
    """A merge-abort (remote moved, zip download failed) is a benign,
    retryable deferral — push_state goes "pending", not "error". But if an
    EARLIER push failed with a real validation error, last_error/error_detail
    stayed set (they only clear on a successful push), so a later merge-abort
    would report last time's validation errors verbatim even though this
    attempt never got far enough to see them. `_fix_prompt` and the CLI
    interception's error_detail passthrough would then send a Claude session
    to fix a problem it may have already fixed."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 1000.0)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    # First, a real validation failure: last_error/error_detail get set.
    harness.set_scenario({"push_fail_lines": _VALIDATION_LINES})
    (harness.clones / "alpha" / "a.py").write_text("a-broken\n", encoding="utf-8")
    status = _wait_sync(lambda s: s["push_state"] == "error")
    assert status and status["push_state"] == "error", status
    assert status["error_detail"], status

    # Now: remote moved, zip download fails → the NEXT push attempt aborts
    # via merge, not via a real push failure.
    harness.set_scenario({"push_fail_lines": None})
    broken_zip = tmp_path / "broken_zip2.py"
    broken_zip.write_text("import sys\nsys.exit(1)\n", encoding="utf-8")
    monkeypatch.setattr(
        canvases_mod, "_shim_zip_command", lambda cli: [sys.executable, str(broken_zip)]
    )
    shims.set_remote_files({**_BASE_FILES, "b.py": "b2-remote\n"})
    shims.set_manifest("t2")
    (harness.clones / "alpha" / "a.py").write_text("a-fixed\n", encoding="utf-8")

    status = _wait_sync(lambda s: s["push_state"] == "pending")
    assert status and status["push_state"] == "pending", status
    assert status["error"] is None, status
    assert status["error_detail"] == [], status
    _stop_sync("alpha")


def test_clone_seeds_claude_md_and_fusedignore(harness, tmp_path, monkeypatch):
    # A clone gets a CLAUDE.md pointing the session at the workbench:* skills
    # and a .fusedignore keeping both files out of every push. Seeding never
    # dirties the sync.
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    claude_md = harness.clones / "alpha" / "CLAUDE.md"
    assert claude_md.exists()
    text = claude_md.read_text()
    assert "workbench:canvas-toml" in text
    ignore = (harness.clones / "alpha" / ".fusedignore").read_text()
    assert "CLAUDE.md" in ignore and ".fusedignore" in ignore
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    time.sleep(0.4)
    # The seeded files are invisible to the watcher — no push fired.
    assert not [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]
    _stop_sync("alpha")


def test_opening_a_canvas_retires_the_legacy_fused_plugin(harness, tmp_path,
                                                          monkeypatch):
    """The other half of the stale-skills fix, wired to the same hook as the
    fetch. Supplying the current `workbench:*` skills achieves nothing while the
    pre-rename `fused` plugin is still enabled globally and shadowing them under
    the very prefix an old seeded CLAUDE.md names — so the canvas paths do both.

    Asserted through the real function rather than a spy on the name, because a
    spy would keep passing if the call were moved somewhere it never runs.
    """
    from fused_render import skill_plugin
    from fused_render.claude_config import lib

    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    with open(lib.SETTINGS_PATH, "w", encoding="utf-8") as f:
        json.dump({"enabledPlugins": {skill_plugin.LEGACY_PLUGIN_ID: True,
                                      "keep-me@mkt": True}}, f)

    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"},
                        headers=GUARD)
    # The kick runs off-thread — wait for it rather than sleeping a guess.
    deadline = time.time() + 5
    enabled = {}
    while time.time() < deadline:
        with open(lib.SETTINGS_PATH, encoding="utf-8") as f:
            enabled = (json.load(f).get("enabledPlugins") or {})
        if enabled.get(skill_plugin.LEGACY_PLUGIN_ID) is False:
            break
        time.sleep(0.05)
    assert enabled.get(skill_plugin.LEGACY_PLUGIN_ID) is False, enabled
    # And nothing else was touched on the way past.
    assert enabled.get("keep-me@mkt") is True, enabled
    _stop_sync("alpha")


def test_sync_start_reseeds_a_stale_claude_md(harness, tmp_path, monkeypatch):
    """Opening a canvas rewrites CLAUDE.md, so a clone made before a text change
    stops carrying the old one. This is the field bug: clones from before D360
    name the pre-rename `fused:*` skills, and a user who once installed that
    plugin globally has a stale copy the session happily loads instead of the
    `workbench:*` root the app hands it — silently, because stale skills load
    fine. /clone and the force-pull legs cannot reach an existing clone; open
    can, and does it on every open (and every watcher re-arm)."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    claude_md = harness.clones / "alpha" / "CLAUDE.md"
    claude_md.write_text("stale: load fused:canvas-toml\n", encoding="utf-8")

    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    text = claude_md.read_text()
    assert "workbench:canvas-toml" in text
    assert "fused:canvas-toml" not in text
    time.sleep(0.4)
    # Rewriting it is still invisible to the sync — no push fired.
    assert not [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]
    _stop_sync("alpha")


# -- the workbench skills reach an EXISTING canvas, not just a fresh clone -----
#
# Field bug: the fetch hung off POST /api/canvases/clone alone, so a canvas that
# already existed (i.e. nearly every real canvas) never got one. The plugin root
# stayed absent, `_plugin_argv` passed no second --plugin-dir, and the session
# looked up the `workbench:canvas-toml` skills its own seeded CLAUDE.md names,
# found nothing, and went hunting for the format elsewhere — `find /` included,
# which wedged every rclone mount on the machine. So the fetch has to fire on the
# path that OPENS a canvas too, which is the watcher start the page does on boot.


def _stub_skills_git(monkeypatch, calls):
    """The git seam, materialising a loadable clone the way a real one would."""
    from fused_render import skill_plugin

    def run(args, timeout):
        calls.append(list(args))
        if args[0] == "clone":
            root = os.path.join(args[-1], skill_plugin.WORKBENCH_PLUGIN_SUBDIR)
            os.makedirs(os.path.join(root, skill_plugin.MANIFEST_DIR), exist_ok=True)
            with open(os.path.join(root, skill_plugin.MANIFEST_DIR,
                                   skill_plugin.MANIFEST_NAME), "w",
                      encoding="utf-8") as fh:
                fh.write('{"name": "workbench"}')
            for skill in skill_plugin.WORKBENCH_SKILLS:
                d = os.path.join(root, skill_plugin.SKILLS_SUBDIR, skill)
                os.makedirs(d, exist_ok=True)
                with open(os.path.join(d, "SKILL.md"), "w", encoding="utf-8") as fh:
                    fh.write("# %s\n" % skill)
        return subprocess.CompletedProcess(list(args), 0, "", "")

    monkeypatch.setattr(skill_plugin, "_git", run)


def test_opening_an_existing_canvas_fetches_the_workbench_skills(
        harness, tmp_path, monkeypatch):
    """The page's own open path: POST /api/canvases/sync/start on a canvas dir
    that is already there. No /clone is involved and none can be — the canvas
    predates this feature — so this is the only hook that can put the skills on
    disk for it."""
    from fused_render import skill_plugin

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "skillhome"))
    monkeypatch.delenv(skill_plugin.WORKBENCH_PLUGIN_SRC_ENV, raising=False)
    calls = []
    _stub_skills_git(monkeypatch, calls)

    # An EXISTING canvas: made by hand, exactly as a pre-branch clone looks.
    (harness.clones / "canvas_1").mkdir(parents=True)
    (harness.clones / "canvas_1" / "canvas.toml").write_text(
        'type = "canvas"\n', encoding="utf-8")
    assert skill_plugin.workbench_plugin_root() is None, "precondition: no clone"

    res = harness.client.post("/api/canvases/sync/start",
                              json={"env": ENV, "name": "canvas_1"}, headers=GUARD)
    assert res.status_code == 200, res.text

    assert _wait_for(lambda: skill_plugin.workbench_plugin_root() is not None), (
        "opening an existing canvas never fetched the workbench skills", calls)
    root = skill_plugin.workbench_plugin_root()
    # Published for the sessions this canvas spawns, which is the whole point —
    # as its spliced, staged copy (skill_plugin.stage_workbench_plugin).
    assert _wait_for(
        lambda: os.path.dirname(os.environ.get(skill_plugin.WORKBENCH_PLUGIN_DIR_ENV) or "")
        == skill_plugin.workbench_staged_dir())
    assert os.path.isfile(os.path.join(root, skill_plugin.SKILLS_SUBDIR,
                                       "canvas-toml", "SKILL.md"))
    assert [c[0] for c in calls] == ["clone"], calls
    _stop_sync("canvas_1")


# -- the sanctioned manual push (B1) -------------------------------------------
#
# A Claude session working in the clone needs a way to publish a coherent change
# set on purpose. The ONLY safe way is the watcher's own _push(), under its
# _op_lock: that is where the probe+merge+abort guard lives, and it is also what
# keeps the remote from moving behind the watcher's back. The endpoint exists so
# the agent never has a reason to run the raw CLI, whose hazard the last test
# here pins.


def test_manual_push_endpoint_pushes_and_the_next_poll_stays_quiet(
        harness, tmp_path, monkeypatch):
    """The whole point of routing through _push: the sync point moves WITH the
    push, so the remote never looks like it moved on its own. A raw CLI push
    leaves the watcher to discover a changed remote and flag the canvas
    server-changed, holding every push until the agent's own work is pulled
    back down."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    # Long debounce: the push under test must be the ENDPOINT's, not the
    # watcher's debounced one firing on the same edit.
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    (harness.clones / "alpha" / "a.py").write_text("a-edited-by-claude\n")
    _wait_sync(lambda s: s["push_state"] == "pending")

    res = harness.client.post("/api/canvases/sync/push",
                              json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["ok"] is True, body
    assert body["push_state"] == "idle", body
    assert body["push_seq"] == 1, body
    assert body["error"] is None and body["error_detail"] == [], body
    assert [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]

    # The remote did not move on its own, and the push re-baselined — so the
    # polls that follow must do nothing at all.
    time.sleep(0.5)
    after = _sync_view("alpha")
    assert after["pull_seq"] == 0, after
    assert after["server_stale"] is None, after
    assert after["merge_seq"] == 0, after
    assert after["push_seq"] == 1, ("the watcher pushed again — the endpoint's "
                                    "push did not become the sync point")
    _stop_sync("alpha")
    _ = shims


def test_manual_push_endpoint_returns_the_validation_transcript_verbatim(
        harness, tmp_path, monkeypatch):
    """The reason the agent calls this instead of being told "it failed": the
    CLI prints one line per broken node, and those lines have to land in the
    agent's own transcript so it can iterate without a human relaying them."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    harness.set_scenario({"pull_files": _BASE_FILES,
                          "push_fail_lines": _VALIDATION_LINES})
    (harness.clones / "alpha" / "a.py").write_text("broken\n")

    res = harness.client.post("/api/canvases/sync/push",
                              json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["ok"] is False, body
    assert body["push_state"] == "error", body
    for line in _VALIDATION_LINES:
        assert line in body["error_detail"], body
    _stop_sync("alpha")


def test_manual_push_endpoint_is_refused_while_a_sync_op_holds_the_lock(
        harness, tmp_path, monkeypatch):
    """Push serialization is the module's stated invariant. The endpoint must
    not become a second pusher: with _op_lock held it says so and returns,
    rather than running a concurrent CLI push over the same folder."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    monkeypatch.setattr(canvases_mod, "MANUAL_PUSH_LOCK_WAIT_S", 0.2)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    manager = _manager()
    with manager._op_lock:
        res = harness.client.post("/api/canvases/sync/push",
                                  json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 409, res.text
    assert "in flight" in res.json()["error"], res.json()
    assert not [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]
    _stop_sync("alpha")


def test_manual_push_endpoint_is_refused_while_the_watcher_is_paused(
        harness, tmp_path, monkeypatch):
    """A pause means someone else owns this folder right now (a re-pull, a
    logout). Pushing into that is exactly the race pause() exists to stop."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    manager = _manager()
    manager.pause()
    try:
        res = harness.client.post("/api/canvases/sync/push",
                                  json={"env": ENV, "name": "alpha"}, headers=GUARD)
        assert res.status_code == 409, res.text
        assert "paused" in res.json()["error"], res.json()
        assert not [c for c in harness.calls()
                    if c[:3] == ["workbench", "canvas", "push"]]
    finally:
        manager.resume(rebaseline=False)
    _stop_sync("alpha")


def test_manual_push_endpoint_validates_its_inputs(harness, tmp_path, monkeypatch):
    """Same guard and same name rule as every sibling route, and a clear 409
    when there is no watcher to push through (rather than quietly starting one:
    a canvas nobody is syncing has no merge base, so a push would be the
    wholesale replace this endpoint exists to avoid)."""
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    assert harness.client.post("/api/canvases/sync/push",
                               json={"env": ENV, "name": "alpha"}).status_code == 403
    assert harness.client.post("/api/canvases/sync/push",
                               json={"env": ENV, "name": "../etc"}, headers=GUARD).status_code == 400
    res = harness.client.post("/api/canvases/sync/push",
                              json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 409, res.text
    assert "not being synced" in res.json()["error"], res.json()
    assert not [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]


def test_an_out_of_band_cli_push_is_flagged_as_a_server_change(
        harness, tmp_path, monkeypatch, fake_agent):
    """A raw `fused workbench canvas push` from inside the clone (the
    interception now refuses it; a stray one still happens) moves the remote
    and touches no local file. The watcher reads it as a server move like any
    other and, no run being live, merges it in: the clone ends up holding
    what the server holds, nothing is held, and nothing is pushed back."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    # Wait for the first poll to adopt t1 as the baseline, with the clone clean.
    assert _wait_for(lambda: (_manager()._remote or {}).get("last_updated") == "t1")

    pushed = {**_BASE_FILES, "a.py": "a-pushed-out-of-band\n"}
    shims.set_remote_files(pushed)
    shims.set_manifest("t9")

    status = _wait_sync(lambda s: s["merge_seq"] >= 1)
    assert status["merge_seq"] >= 1 and status["server_stale"] is None, status
    assert (harness.clones / "alpha" / "a.py").read_text() == "a-pushed-out-of-band\n"
    time.sleep(0.3)
    status = _sync_view("alpha")
    assert status["push_state"] == "idle" and status["push_seq"] == 0, status
    forces = [c for c in harness.calls()
              if c[:3] == ["workbench", "canvas", "pull"] and "--force" in c]
    assert len(forces) == 1, forces  # the clone's only
    _stop_sync("alpha")


_REAL_SHIM = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "fused_render", "_fused_cli.py")


def _stub_fused_package(tmp_path, log):
    """A `fused` package whose `_cli.main` records the argv and succeeds — so a
    push that reaches the REAL CLI is observable, and one that never gets there
    is too."""
    pkg = tmp_path / "fusedstub"
    (pkg / "fused").mkdir(parents=True)
    (pkg / "fused" / "__init__.py").write_text("")
    (pkg / "fused" / "_cli.py").write_text(
        "import json, os, sys\n"
        "def main():\n"
        "    with open(os.environ['REAL_CLI_LOG'], 'a') as f:\n"
        "        f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
        "    sys.exit(0)\n")
    _ = log
    return pkg


def test_the_managers_own_push_does_not_route_back_through_the_endpoint(
        harness, tmp_path, monkeypatch):
    """Regression for a live outage on this branch.

    `_push` runs `[*cli.command, "workbench", "canvas", "push", …]`, and on the
    shim path `fused_cli()` resolves cli.command to
    `[sys.executable, _fused_cli.py]` — the file that performs the interception.
    So the manager's own push POSTed back to /api/canvases/sync/push, was
    refused because a push was already running (itself), and recorded that
    refusal as a CLI failure: push_state "error", push_seq stuck at 0, canvas
    sync dead with a Fix-with-Claude button offering to fix nothing.

    The rest of this file cannot catch it: the harness substitutes its stub
    through FUSED_RENDER_FUSED_BIN, so cli.command is never the shim. Here it
    IS, with a stub `fused` package behind it — and FUSED_RENDER_ORIGIN points
    at a server that answers, so without the guard the interception really does
    fire and really does refuse.
    """
    import http.server
    import threading as _threading

    seen_posts = []

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            seen_posts.append(self.path)
            out = json.dumps({"error": "a push is already running for this canvas",
                              "code": "busy"}).encode()
            self.send_response(409)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

        def log_message(self, *a):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    thread = _threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        real_cli_log = tmp_path / "real-cli.jsonl"
        pkg = _stub_fused_package(tmp_path, real_cli_log)
        repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        monkeypatch.setenv("PYTHONPATH", os.pathsep.join([str(pkg), repo]))
        monkeypatch.setenv("REAL_CLI_LOG", str(real_cli_log))
        monkeypatch.setenv("FUSED_RENDER_ORIGIN",
                           "http://127.0.0.1:%d" % server.server_port)
        # The shim path, not the external stub: this is the whole point.
        monkeypatch.delenv("FUSED_RENDER_FUSED_BIN", raising=False)
        monkeypatch.setattr(
            canvases_mod, "fused_cli",
            lambda: fusedcli_mod.FusedCli(command=[sys.executable, _REAL_SHIM],
                                          external=False))
        monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
        monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
        monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 30.0)

        harness.log_in()
        (harness.clones / "alpha").mkdir(parents=True)
        (harness.clones / "alpha" / "canvas.toml").write_text('type = "canvas"\n')
        (harness.clones / "alpha" / "a.py").write_text("a1\n")
        # Shims present, so this is the manifest-backed path; the manifest probe
        # is irrelevant here (PULL_POLL_S is long) but availability is what
        # gates seeding and the shim path generally.
        SyncShims(harness, tmp_path, monkeypatch)
        harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"},
                            headers=GUARD)
        (harness.clones / "alpha" / "a.py").write_text("a2-edited\n")

        # Settled, not just counted: `push_seq` is bumped a beat before
        # `push_state` leaves "pushing", and an edit that landed mid-push
        # re-arms a second one ("pending" -> "pushing") — a loaded runner
        # sampled either window and read "pushing" (CI, fused-engine job).
        status = _wait_sync(lambda s: s["push_seq"] >= 1
                            and s["push_state"] not in ("pending", "pushing"))
        assert status and status["push_seq"] >= 1, (
            "the manager's own push never succeeded", status)
        assert status["push_state"] == "idle", status
        assert status["error"] is None, status
        assert status["error_detail"] == [], status
        assert status["fix_active"] is False, status
        # It reached the real CLI...
        assert real_cli_log.exists(), "the push never reached the fused CLI"
        pushes = [json.loads(ln) for ln in
                  real_cli_log.read_text().splitlines()]
        assert any(a[:3] == ["workbench", "canvas", "push"] for a in pushes), pushes
        # ...and never asked the server to push on its behalf.
        assert seen_posts == [], (
            "the manager's own push re-entered the interception", seen_posts)
        _stop_sync("alpha")
    finally:
        server.shutdown()
        server.server_close()


def test_a_busy_refusal_is_not_recorded_as_a_push_failure(
        harness, tmp_path, monkeypatch):
    """A genuine double-push (two sessions, or a session racing the watcher) is
    a timing conflict, not a broken canvas. If it landed in push_state "error"
    it would wedge the canvas — `_run` only re-arms `pending` on a fresh change
    and the remote-poll leg is gated on idle — and it would light up the
    Fix-with-Claude button with nothing for Claude to fix."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    monkeypatch.setattr(canvases_mod, "MANUAL_PUSH_LOCK_WAIT_S", 0.2)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    manager = _manager()
    (harness.clones / "alpha" / "a.py").write_text("a-edited\n")
    _wait_sync(lambda s: s["push_state"] == "pending")

    with manager._op_lock:  # someone else owns the folder this instant
        res = harness.client.post("/api/canvases/sync/push",
                                  json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 409, res.text
    assert res.json()["code"] == "busy", res.json()

    after = _sync_view("alpha")
    assert after["push_state"] != "error", after
    assert after["error"] is None, after
    assert after["error_detail"] == [], after
    assert after["fix_active"] is False, after
    # And the Fix endpoint stays unavailable — there is nothing to fix.
    fix = harness.client.post("/api/canvases/fix", json={"env": ENV, "name": "alpha"},
                              headers=GUARD)
    assert fix.status_code == 409, fix.text

    # The change is still publishable: a retry works.
    ok = harness.client.post("/api/canvases/sync/push",
                             json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert ok.status_code == 200, ok.text
    assert ok.json()["ok"] is True, ok.json()
    _stop_sync("alpha")


# -- what the clone tells the session ------------------------------------------


def test_the_claude_md_names_exactly_the_skills_the_app_hands_over():
    """skill_plugin.WORKBENCH_SKILLS is what validates a candidate plugin root;
    this file is what asks the session to load them. If the two drift, the app
    either rejects a good plugin or seeds a CLAUDE.md naming a skill it never
    handed over."""
    from fused_render import skill_plugin

    text = canvases_mod._CLONE_CLAUDE_MD
    for skill in skill_plugin.WORKBENCH_SKILLS:
        assert "workbench:%s" % skill in text, skill


def test_the_seeded_claude_md_formats_with_no_placeholder_left():
    """The text is a `str.format` template: no placeholder or brace survives."""
    rendered = canvases_mod._CLONE_CLAUDE_MD.format(name="alpha")
    assert "{" not in rendered and "}" not in rendered


def test_the_fix_prompt_carries_the_errors_verbatim():
    prompt = canvases_mod._fix_prompt("alpha", ["error: node 'x' has no source"],
                                      "validation failed")
    assert "error: node 'x' has no source" in prompt, "verbatim, per D328"


# -- a live Claude session holds the auto-push, and shows up in status ----------


class _FakeAgent:
    """Stands in for the claude template's agent module. `live` is the run id
    `_live_run` reports for the folder — "" for "nobody is editing"."""

    def __init__(self, live=""):
        self.live = live
        self.calls = []

    def _live_run(self, file, session_id="", limit=None):
        self.calls.append((file, limit))
        return {"run_id": self.live}


@pytest.fixture()
def fake_agent(monkeypatch):
    agent = _FakeAgent()
    monkeypatch.setattr(canvases_mod, "_agent_module", lambda: agent)
    # No cross-test cache: the module-level loader memoizes, and the per-manager
    # answer is cached for AGENT_LIVE_CACHE_S.
    monkeypatch.setattr(canvases_mod, "AGENT_LIVE_CACHE_S", 0.0)
    return agent


def test_the_auto_push_waits_for_a_live_session_and_then_fires(
        harness, tmp_path, monkeypatch, fake_agent):
    """B4. The debounce measures file quiet, and a session goes quiet for much
    longer than DEBOUNCE_S mid-change-set — thinking, reading, waiting on a
    tool. Pushing then ships a half-done rename. But the watcher must stay the
    BACKSTOP: once the run ends, a still-dirty clone pushes on the next tick, so
    a session that never pushes degrades to today's behaviour, not to a lost
    change set."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    fake_agent.live = "run-abc"
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    (harness.clones / "alpha" / "a.py").write_text("half of a rename\n")

    # Dirty and past the debounce, yet no push — held for the live session.
    status = _wait_sync(lambda s: s["push_state"] == "pending")
    assert status["push_state"] == "pending", status
    time.sleep(0.5)
    assert not [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]], \
        "the watcher pushed a change set a live session was still writing"
    assert _manager().agent_run_id() == "run-abc"

    # The session ends. The clone is still dirty, so the backstop takes over.
    fake_agent.live = ""
    pushed = _wait_sync(lambda s: s["push_seq"] >= 1)
    assert pushed and pushed["push_seq"] >= 1, (
        "the watcher did not resume pushing after the session ended", pushed)
    assert _manager().agent_run_id() == "", pushed
    _stop_sync("alpha")


def test_the_remote_poll_runs_through_a_session_but_writes_nothing(
        harness, tmp_path, monkeypatch, fake_agent):
    """While a Claude run is live in the clone a server move is HELD (owner
    Q8): noted (`server_stale`, with its files), nothing written, the push
    held. The first tick after the run ends merges it — the workbench edit
    comes in, the session's own edit stays — and the merged folder ships."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    shims = _cloned_shim_harness(harness, tmp_path, monkeypatch)
    fake_agent.live = "run-abc"
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    (harness.clones / "alpha" / "a.py").write_text("a-local-edit\n")
    _wait_sync(lambda s: s["push_state"] == "pending")
    assert _wait_for(lambda: (_manager()._remote or {}).get("last_updated") == "t1")

    # A workbench edit lands: the poll sees it while the session is live...
    shims.set_remote_files({**_BASE_FILES, "b.py": "b-from-workbench\n"})
    shims.set_manifest("t2", {"b": {"hash": "h2", "last_updated": "t2"}})
    status = _wait_sync(lambda s: s["server_stale"] is not None)
    assert status["server_stale"] is not None, status
    assert status["server_stale"]["files"] == [
        {"path": "b.py", "kind": "changed", "identical": False}], status
    # ...and writes nothing.
    assert status["merge_seq"] == 0, status
    assert (harness.clones / "alpha" / "b.py").read_text() == "b1\n"
    assert (_manager()._remote or {}).get("last_updated") == "t1"
    time.sleep(0.3)
    assert _sync_view("alpha")["push_seq"] == 0

    # The session ends: the held move merges on the next tick, then ships.
    fake_agent.live = ""
    status = _wait_sync(lambda s: s["merge_seq"] >= 1 and s["push_seq"] >= 1)
    assert status["merge_seq"] >= 1 and status["push_seq"] >= 1, f"{status} | {_watcher_diag()}"
    assert status["server_stale"] is None and status["pull_seq"] == 0, status
    assert (harness.clones / "alpha" / "b.py").read_text() == "b-from-workbench\n"
    assert (harness.clones / "alpha" / "a.py").read_text() == "a-local-edit\n"


def test_the_first_look_baseline_is_adopted_even_while_a_session_is_live(
        harness, tmp_path, monkeypatch, fake_agent):
    """The first look writes NOTHING to the clone — it adopts `_remote` and
    hashes the disk as the merge base. Gate it on the session and
    `_base_files` stays None for the whole session, which silently degrades
    every later merge to local-wins wholesale: a workbench edit to a file
    Claude never touched would be discarded instead of folded in."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    fake_agent.live = "run-abc"  # live BEFORE the watcher's first tick
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)

    assert _wait_for(
        lambda: (_manager()._remote or {}).get("last_updated") == "t1", timeout=3
    ), "the first-look baseline was gated by the live session"
    assert _manager()._base_files is not None, \
        "no merge base adopted — every later merge degrades to local-wins"
    _stop_sync("alpha")


def test_sync_state_reports_pulling_during_a_clean_pull(harness, tmp_path, monkeypatch,
                                                        fake_agent):
    """server_to_disk reads "pulling" for the length of an explicit Pull (a
    slow zip download here), then "idle" once it lands."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 0.1)
    harness.log_in()
    harness.set_scenario({"pull_files": _BASE_FILES})
    harness.client.post("/api/canvases/clone", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    shims = SyncShims(harness, tmp_path, monkeypatch)
    shims.set_manifest("t1")
    shims.set_remote_files(_BASE_FILES)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    _wait_for(lambda: getattr(_manager(), "_remote", None) is not None)

    fake_agent.live = "run-abc"  # holds the move for the explicit Pull
    shims.set_remote_files({**_BASE_FILES, "remote_udf.py": "print('x')\n"})
    shims.set_manifest("t2")
    assert _wait_sync(lambda s: s["server_stale"] is not None)["server_stale"] is not None
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 30.0)
    monkeypatch.setenv("FAKE_ZIP_DELAY", "0.6")

    def s2d() -> str:
        state = harness.client.get("/api/canvases/sync/state?env=unstable&name=alpha").json()
        return state["legs"]["server_to_disk"]["state"]

    results = []
    puller = threading.Thread(target=lambda: results.append(harness.client.post(
        "/api/canvases/sync/pull", json={"env": ENV, "name": "alpha"}, headers=GUARD)))
    puller.start()
    assert _wait_for(lambda: s2d() == "pulling", timeout=3), \
        "sync/state never reported pulling during the pull"
    puller.join(10)
    assert results and results[0].json()["ok"] is True, results
    assert s2d() in ("idle", "merged")
    assert _sync_view("alpha")["pull_seq"] == 1
    assert (harness.clones / "alpha" / "remote_udf.py").exists()
    _stop_sync("alpha")


def test_a_liveness_lookup_failure_reads_as_not_live(harness, tmp_path, monkeypatch):
    """"Cannot tell" has to mean "not live". The alternative is an auto-push
    held forever behind a session nobody can see; a push that fires during a
    session is the lesser failure (the backstop it already is)."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    monkeypatch.setattr(canvases_mod, "AGENT_LIVE_CACHE_S", 0.0)

    class _Broken:
        def _live_run(self, file, session_id="", limit=None):
            raise RuntimeError("RUNS is gone")

    monkeypatch.setattr(canvases_mod, "_agent_module", lambda: _Broken())
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    (harness.clones / "alpha" / "a.py").write_text("edited\n")
    # Not live → the watcher still pushes, i.e. the sync did not seize up.
    status = _wait_sync(lambda s: s["push_seq"] >= 1)
    assert status and status["push_seq"] >= 1, status
    assert _manager().agent_run_id() == ""
    _stop_sync("alpha")


def test_no_agent_module_at_all_does_not_stop_the_sync(harness, tmp_path, monkeypatch):
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 0.1)
    monkeypatch.setattr(canvases_mod, "_agent_module", lambda: None)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    (harness.clones / "alpha" / "a.py").write_text("edited\n")
    status = _wait_sync(lambda s: s["push_seq"] >= 1)
    assert status and status["push_seq"] >= 1, status
    assert _manager().agent_run_id() == ""
    _stop_sync("alpha")


def test_the_real_agent_module_answers_for_a_folder(harness, tmp_path, monkeypatch):
    """The fakes above pin canvases.py's logic; this pins the WIRING — that
    `claude_spawn.load_agent()` really resolves and its `_live_run` really takes
    the unbounded `limit`. A signature drift in the template would otherwise
    only show up as a lock that never engages, in production."""
    canvases_mod._AGENT_MOD = None
    canvases_mod._AGENT_MOD_TRIED = False
    try:
        agent = canvases_mod._agent_module()
        assert agent is not None, "the claude agent module did not load"
        assert agent._live_run(str(tmp_path), limit=None) == {"run_id": ""}
    finally:
        canvases_mod._AGENT_MOD = None
        canvases_mod._AGENT_MOD_TRIED = False


# -- environments: a canvas is (env, name) -------------------------------------
#
# Owner, 2026-10-20: a prod canvas and an unstable canvas syncing at the same
# time. The `workbench_env` preference is only the DEFAULT; every canvas call
# names its env, and FUSED_RENDER_WORKBENCH_ENV pins the process to one.


def test_status_lists_every_environment_and_the_default(harness):
    harness.log_in()
    (harness.base / OTHER_ENV / "user" / "beta").mkdir(parents=True)
    (harness.base / OTHER_ENV / "user" / "beta" / "canvas.toml").write_text("", encoding="utf-8")
    body = harness.client.get("/api/canvases/status").json()
    assert body["workbench_env"] == fusedcli_mod.DEFAULT_WORKBENCH_ENV == OTHER_ENV
    assert body["locked"] is False
    assert set(body["envs"]) == {"unstable", "staging", "prod"}
    assert body["envs"][OTHER_ENV]["canvases_dir"] == str(harness.base / OTHER_ENV / "user")
    assert body["envs"][OTHER_ENV]["cloned_count"] == 1
    assert body["envs"][ENV]["cloned_count"] == 0
    assert body["envs"]["prod"]["base_url"] == "https://www.fused.io"
    for gone in ("workbench_base_url", "canvases_dir", "cloned_count"):
        assert gone not in body


def test_every_canvas_call_requires_a_known_env(harness):
    """400 before anything else runs: no CLI, no watcher, no folder lookup."""
    harness.log_in()
    for bad in (None, "", "qa", "dev"):
        extra = {} if bad is None else {"env": bad}
        q = "" if bad is None else f"&env={bad}"
        responses = [
            harness.client.get(f"/api/canvases/list?x=1{q}", headers=GUARD),
            harness.client.get(f"/api/canvases/delta?name=alpha{q}"),
            harness.client.get(f"/api/canvases/sync/state?name=alpha{q}"),
            harness.client.get(f"/api/canvases/sync/log?name=alpha{q}"),
            harness.client.post("/api/canvases/previews", json={"ids": ["i"], **extra},
                                headers=GUARD),
        ]
        for path in ("create", "clone", "sync/start", "sync/push", "sync/pull",
                     "sync/check", "fix", "delta/ack", "snapshot"):
            responses.append(harness.client.post(
                f"/api/canvases/{path}",
                json={"name": "alpha", "rev": 1, "gen": 1, "seq": 1, "body": {}, **extra},
                headers=GUARD))
        if bad:
            # whoami alone treats an absent env as "the login's own" (the
            # liveness probe); a given one is checked like everywhere else.
            responses.append(harness.client.get(f"/api/canvases/whoami?x=1{q}", headers=GUARD))
        for res in responses:
            assert res.status_code == 400, (bad, res.request.url, res.text)
            assert "'env' must be one of: unstable, staging, prod" in res.json()["error"]
    assert harness.calls() == []


def test_a_pinned_environment_refuses_the_other_one(harness, monkeypatch):
    """FUSED_RENDER_WORKBENCH_ENV: the dev recipe points the pinned env at a
    local workbench, so the other env is refused (423) — and stays usable."""
    harness.log_in()
    # Status starts the `fused workbench env list` probe on a thread; stubbed,
    # or the call list below depends on whether that thread has run yet.
    monkeypatch.setattr(canvases_mod, "named_envs_supported", lambda wait=False: True)
    monkeypatch.setenv("FUSED_RENDER_WORKBENCH_ENV", ENV)
    assert harness.client.get("/api/canvases/status").json()["locked"] is True
    res = harness.client.get(f"/api/canvases/list?env={OTHER_ENV}", headers=GUARD)
    assert res.status_code == 423, res.text
    assert res.json() == {
        "error": f"the environment is pinned to {ENV} by FUSED_RENDER_WORKBENCH_ENV",
        "code": "env_locked", "env": ENV}
    res = harness.client.post("/api/canvases/sync/push",
                              json={"env": OTHER_ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 423 and res.json()["code"] == "env_locked"
    assert harness.calls() == []
    assert harness.client.get(f"/api/canvases/list?env={ENV}", headers=GUARD).status_code == 200
    # The pin is checked before the choices: an unknown env under a pin is
    # refused as locked (the real reason), not as a bad request.
    res = harness.client.get("/api/canvases/list?env=qa", headers=GUARD)
    assert res.status_code == 423 and res.json()["code"] == "env_locked"


def test_a_pin_outside_the_choices_refuses_every_canvas_call_as_locked(harness, monkeypatch):
    """FUSED_RENDER_WORKBENCH_ENV accepts the CLI's whole table (stg, dev, a
    PR number) but canvases serve unstable and prod only: every canvas call
    is 423 naming the pin, never a 400 that blames a valid env."""
    harness.log_in()
    monkeypatch.setenv("FUSED_RENDER_WORKBENCH_ENV", "stg")
    for env in ("unstable", "prod"):
        res = harness.client.get(f"/api/canvases/list?env={env}", headers=GUARD)
        assert res.status_code == 423, res.text
        assert res.json() == {
            "error": "the environment is pinned to stg by FUSED_RENDER_WORKBENCH_ENV",
            "code": "env_locked", "env": "stg"}
    res = harness.client.post("/api/canvases/clone", json={"env": "unstable", "name": "alpha"},
                              headers=GUARD)
    assert res.status_code == 423
    assert harness.calls() == []


def test_list_is_per_environment(harness):
    """`env` picks the account listed (FUSED_ENV on the run) AND the folder a
    card's `cloned` is judged against."""
    harness.log_in()
    (harness.base / OTHER_ENV / "user" / "beta").mkdir(parents=True)
    (harness.base / OTHER_ENV / "user" / "beta" / "canvas.toml").write_text("", encoding="utf-8")
    mine = {c["name"]: c for c in harness.client.get(
        f"/api/canvases/list?env={ENV}", headers=GUARD).json()["canvases"]}
    other = {c["name"]: c for c in harness.client.get(
        f"/api/canvases/list?env={OTHER_ENV}", headers=GUARD).json()["canvases"]}
    assert mine["beta"]["cloned"] is False
    assert other["beta"]["cloned"] is True
    assert [env for env, args in harness.env_calls() if "list" in args] == [ENV, OTHER_ENV]


def test_whoami_runs_against_the_named_environment(harness):
    harness.log_in()
    res = harness.client.get(f"/api/canvases/whoami?env={OTHER_ENV}", headers=GUARD)
    assert res.status_code == 200 and res.json()["handle"] == "tester"
    assert harness.env_calls()[-1][0] == OTHER_ENV


def test_whoami_without_an_env_is_the_login_liveness_probe(harness):
    """The Settings account row and the Share sheet ask only "is the login
    alive, whose is it": one credentials file answers for both envs, so they
    omit `env` and the run uses the default. A given env is still checked."""
    harness.log_in()
    res = harness.client.get("/api/canvases/whoami", headers=GUARD)
    assert res.status_code == 200 and res.json()["handle"] == "tester"
    assert harness.env_calls()[-1][0] == fusedcli_mod.DEFAULT_WORKBENCH_ENV
    assert harness.client.get("/api/canvases/whoami?env=qa",
                              headers=GUARD).status_code == 400


def test_both_environments_sync_the_same_name_at_once(harness, tmp_path, monkeypatch):
    """The owner's case: prod's `alpha` and unstable's `alpha` cloned, watched
    and pushed side by side — two folders, two managers, each pushing with
    its own FUSED_ENV, neither touching the other's clone or bookkeeping."""
    monkeypatch.setattr(canvases_mod, "SCAN_INTERVAL_S", 0.05)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 30.0)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    harness.log_in()
    harness.set_scenario({"pull_files": _BASE_FILES})
    shims = SyncShims(harness, tmp_path, monkeypatch)
    for env in (ENV, OTHER_ENV):
        res = harness.client.post("/api/canvases/clone", json={"env": env, "name": "alpha"},
                                  headers=GUARD)
        assert res.status_code == 200, res.text
        assert res.json()["dir"] == str(harness.base / env / "user" / "alpha")
        shims.seed_base("alpha", _BASE_FILES, "t1", env=env)
    shims.set_manifest("t1")
    shims.set_remote_files(_BASE_FILES)
    for env in (ENV, OTHER_ENV):
        res = harness.client.post("/api/canvases/sync/start",
                                  json={"env": env, "name": "alpha"}, headers=GUARD)
        assert res.status_code == 200, res.text
        assert res.json()["env"] == env
    assert set(canvases_mod._syncs) == {(ENV, "alpha"), (OTHER_ENV, "alpha")}
    assert _manager(env=ENV) is not _manager(env=OTHER_ENV)

    (harness.base / OTHER_ENV / "user" / "alpha" / "a.py").write_text("a-prod\n")
    (harness.base / ENV / "user" / "alpha" / "b.py").write_text("b-unstable\n")
    for env in (ENV, OTHER_ENV):
        _wait_sync(lambda s: s["push_state"] == "pending", env=env)
        res = harness.client.post("/api/canvases/sync/push",
                                  json={"env": env, "name": "alpha"}, headers=GUARD)
        assert res.status_code == 200, res.text
        assert res.json()["ok"] is True and res.json()["env"] == env, res.json()

    pushes = [(env, args[3]) for env, args in harness.env_calls()
              if args[:3] == ["workbench", "canvas", "push"]]
    assert pushes == [
        (ENV, str(harness.base / ENV / ".sync" / "push" / "alpha")),
        (OTHER_ENV, str(harness.base / OTHER_ENV / ".sync" / "push" / "alpha")),
    ]
    # Each clone kept its own edit; each env has its own writer lock.
    assert (harness.base / OTHER_ENV / "user" / "alpha" / "b.py").read_text() == "b1\n"
    assert (harness.base / ENV / "user" / "alpha" / "a.py").read_text() == "a1\n"
    for env in (ENV, OTHER_ENV):
        assert (harness.base / env / ".sync" / "alpha.lock").exists()
        state = harness.client.get(f"/api/canvases/sync/state?name=alpha&env={env}").json()
        assert state["env"] == env and state["watching"] is True

    # The local loop is per env too: a snapshot, a delta and its ack on
    # prod's `alpha` touch neither unstable's clone nor its manager.
    mine, other = _manager(env=ENV), _manager(env=OTHER_ENV)
    unstable_files = {p.name: p.read_bytes()
                      for p in (harness.base / ENV / "user" / "alpha").iterdir() if p.is_file()}
    mine_rev, mine_view = mine.disk_rev, mine._view_rev
    snap = {"dashboard_body": {"studioState": {"nodes": []}}, "udfs": []}
    res = harness.client.post("/api/canvases/snapshot",
                              json={"env": OTHER_ENV, "name": "alpha", "gen": 1, "seq": 1,
                                    "body": snap}, headers=GUARD)
    assert res.status_code == 200 and res.json()["ok"] is True, res.text
    cut = harness.client.get(f"/api/canvases/delta?name=alpha&env={OTHER_ENV}&full=1").json()
    res = harness.client.post("/api/canvases/delta/ack",
                              json={"env": OTHER_ENV, "name": "alpha", "rev": cut["rev"]},
                              headers=GUARD)
    assert res.status_code == 200 and res.json()["ok"], res.text
    assert other._frame_seen is True
    assert mine._frame_seen is False
    assert (mine.disk_rev, mine._view_rev) == (mine_rev, mine_view)
    assert {p.name: p.read_bytes() for p in (harness.base / ENV / "user" / "alpha").iterdir()
            if p.is_file()} == unstable_files

    # And the socket notifier: a socket on prod's `alpha` is woken by prod's
    # manager only, never by unstable's same-named one.
    import asyncio

    from fused_render import canvas_sync_state

    async def wakes() -> tuple[bool, bool]:
        key = canvases_mod._sync_key(OTHER_ENV, "alpha")
        token = canvas_sync_state.subscribe(key)
        try:
            mine._bump()
            await asyncio.sleep(0.05)
            by_mine = token[1].is_set()
            other._bump()
            await asyncio.sleep(0.05)
            return by_mine, token[1].is_set()
        finally:
            canvas_sync_state.unsubscribe(key, token)

    assert asyncio.run(wakes()) == (False, True)


def test_a_push_for_an_unwatched_environment_is_not_routed_to_the_other(harness, tmp_path,
                                                                        monkeypatch):
    """The push names its env: with only unstable's `alpha` watched, a push
    for prod's `alpha` finds no manager (no_watcher) — never unstable's,
    which would publish one Fused's files into the other's canvas."""
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 30.0)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"},
                        headers=GUARD)
    res = harness.client.post("/api/canvases/sync/push",
                              json={"env": OTHER_ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 409 and res.json()["code"] == "no_watcher", res.text
    assert not [c for c in harness.calls() if c[:3] == ["workbench", "canvas", "push"]]


def test_the_default_environment_is_an_ordinary_preference(harness, tmp_path, monkeypatch):
    """PUT /api/prefs {workbench_env} only moves the DEFAULT: it touches no
    sync manager (a canvas keeps its own env) and rewrites the `fused`
    wrapper so a session outside a clone follows it."""
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("PATH", os.environ.get("PATH", ""))
    monkeypatch.delenv(fusedcli_mod.CLI_DIR_ENV, raising=False)
    monkeypatch.setattr(canvases_mod, "PULL_POLL_S", 30.0)
    monkeypatch.setattr(canvases_mod, "DEBOUNCE_S", 30.0)
    _cloned_shim_harness(harness, tmp_path, monkeypatch)
    harness.client.post("/api/canvases/sync/start", json={"env": ENV, "name": "alpha"},
                        headers=GUARD)
    manager = _manager()
    exported = []
    monkeypatch.setattr(fusedcli_mod, "export_fused_cli_env", lambda: exported.append(1))

    # "custom" differs from the built-in default (OTHER_ENV): the PUT must move
    # it. Not ENV: unstable is no default a person can pick (it is on only
    # for staff — fusedcli.is_staff). It exists only while the settings file
    # names it.
    toml = tmp_path / "settings.toml"
    toml.write_text('[envs.custom]\nbase_url = "https://fused.acme.example.com/server/v1"\n',
                    encoding="utf-8")
    monkeypatch.setattr(canvases_mod, "_FUSED_SETTINGS_FILES", (str(toml),))
    res = harness.client.put("/api/prefs", json={"workbench_env": "custom"}, headers=GUARD)
    assert res.status_code == 200, res.text
    assert res.json()["workbench"]["env"] == "custom"
    assert harness.client.get("/api/canvases/status").json()["workbench_env"] == "custom"
    assert exported == [1]
    assert _manager() is manager and not manager.stop_event.is_set()

    res = harness.client.put("/api/prefs", json={"workbench_env": "qa"}, headers=GUARD)
    assert res.status_code == 400
    monkeypatch.setenv("FUSED_RENDER_WORKBENCH_ENV", ENV)
    res = harness.client.put("/api/prefs", json={"workbench_env": ENV}, headers=GUARD)
    assert res.status_code == 423
    assert exported == [1]


def test_a_fix_session_is_always_lean(harness, monkeypatch):
    from fused_render import claude_spawn

    _fail_push_with_validation(harness, monkeypatch)
    seen = {}
    monkeypatch.setattr(
        claude_spawn, "spawn_helper",
        lambda target, prompt, mode, session_id="", **kw: (
            seen.update(kw), {"run_id": "run-78"})[1])
    monkeypatch.setattr(claude_spawn, "record_session_when_ready",
                        lambda agent, run_id, on_tick=None: None)
    monkeypatch.setattr(claude_spawn, "load_agent", lambda: object())
    res = harness.client.post("/api/canvases/fix", json={"env": ENV, "name": "alpha"}, headers=GUARD)
    assert res.status_code == 200
    assert seen["isolate_mcp"] is True
    _stop_sync("alpha")


def test_login_is_refused_while_its_callback_port_is_held(harness, monkeypatch):
    """The hosted tenant returns to localhost:3000 only: a program holding it
    is said so at once, and no child is started to wait on a redirect that
    cannot land. A custom deployment walks on to the next port."""
    from fused_render import loopback_port

    monkeypatch.setattr(loopback_port, "port_held", lambda port: port == 3000)
    res = harness.client.post("/api/canvases/login?env=prod", headers=GUARD)
    assert res.status_code == 409 and "Port 3000 is in use" in res.json()["error"]
    assert canvases_mod._active_login is None
    assert loopback_port.fused_login_port("custom") == (3001, None)


# ── `custom` named in place (owner, 2026-12-07) ─────────────────────────────
# The legacy top level is copied into `[envs.custom]` once; from then on
# `custom` is an ordinary deployment under its old key.

def _named_custom_settings(monkeypatch, tmp_path, *, table: bool):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "fr-home"))
    toml = tmp_path / "settings.toml"
    text = ('base_url = "https://fused.acme.example.com/server/v1"\n'
            '[auth]\ncredentials_path = "~/.fused/credentials-top"\n')
    if table:
        text += ('[envs.custom]\nlabel = "Acme"\n'
                 'base_url = "https://fused.globex.example.com/server/v1"\n'
                 '[envs.custom.auth]\ncredentials_path = "/x/credentials-table"\n'
                 '[envs.custom.render]\ncanvases_embed_proxy_enabled = false\n')
    toml.write_text(text, encoding="utf-8")
    monkeypatch.setattr(canvases_mod, "_FUSED_SETTINGS_FILES", (str(toml),))
    monkeypatch.delenv("FUSED_RENDER_FUSED_CREDENTIALS", raising=False)
    return toml


def test_named_custom_is_an_ordinary_deployment(tmp_path, monkeypatch):
    from fused_render import fusedcli

    _named_custom_settings(monkeypatch, tmp_path, table=False)
    assert fusedcli.is_deployment_env("custom") is False
    assert "custom" not in fusedcli.workbench_env_choices()  # not moved yet: no env

    _named_custom_settings(monkeypatch, tmp_path, table=True)
    assert fusedcli.is_deployment_env("custom") is True
    child = {}
    fusedcli.set_fused_env(child, "custom")
    assert child["FUSED_ENV"] == "custom"
    # The table, not the top level, is what custom means now.
    assert canvases_mod.credentials_file("custom") == "/x/credentials-table"
    assert canvases_mod.workbench_base_url("custom") == "https://fused.globex.example.com"
    assert canvases_mod._embed_proxy_wanted("custom") is False
    ident = canvases_mod._env_identity("custom")
    assert (ident["kind"], ident["label"]) == ("deployment", "Acme")
    # One env id, listed once.
    assert fusedcli.workbench_env_choices().count("custom") == 1


def test_env_summaries_list_the_enabled_envs_without_urls(harness, tmp_path, monkeypatch):
    """`fused.workbench.envs()` and the agents' `workbench_envs` tool: the
    envs turned on, each with key/label/kind/host/available/signed_in/default
    and nothing that points at a file or carries a URL."""
    from fused_render.shell import prefs

    _named_custom_settings(monkeypatch, tmp_path, table=True)
    monkeypatch.setattr(canvases_mod, "named_envs_supported", lambda wait=False: True)
    monkeypatch.setattr(canvases_mod, "enabled_workbench_envs", lambda: ("prod", "custom"))
    monkeypatch.setattr(canvases_mod, "workbench_env", lambda: "prod")
    envs = canvases_mod.env_summaries()
    assert [(e["key"], e["kind"], e["label"], e["default"]) for e in envs] == [
        ("prod", "hosted", "Fused prod", True), ("custom", "deployment", "Acme", False)]
    for e in envs:
        assert set(e) == {"key", "label", "kind", "host", "available", "signed_in", "default"}
    assert envs[1]["available"] is True and envs[1]["host"] == "fused.globex.example.com"

    monkeypatch.setattr(prefs, "canvases_enabled", lambda: False)
    assert harness.client.get("/api/udf/envs").json() == {"envs": []}
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    assert [e["key"] for e in harness.client.get("/api/udf/envs").json()["envs"]] == [
        "prod", "custom"]


def test_a_clone_pulled_before_the_move_still_matches_its_deployment(harness, monkeypatch):
    """A clone pulled while `custom` was the top level recorded its base_url as
    written (a bare host, a trailing slash); the moved table reports it
    normalized. Same deployment: the clone keeps syncing."""
    from fused_render import canvas_marker

    clone = canvases_mod._canvas_dir("custom", "kept")
    os.makedirs(clone, exist_ok=True)
    for recorded in ("https://fused.acme.com", "https://fused.acme.com/server/v1/"):
        with open(canvas_marker.marker_path(clone), "w", encoding="utf-8") as fh:
            json.dump({"version": canvas_marker.VERSION, "sync": canvas_marker.SYNC_LIVE,
                       "scope": "user", "id": "c1", "name": "kept", "base_url": recorded}, fh)
        monkeypatch.setattr(canvases_mod, "_env_api_url",
                            lambda env: "https://fused.acme.com/server/v1")
        assert canvases_mod._repointed("custom", "kept") is None, recorded
    monkeypatch.setattr(canvases_mod, "_env_api_url",
                        lambda env: "https://fused.globex.com/server/v1")
    assert "was pulled from" in canvases_mod._repointed("custom", "kept")


def test_name_custom_once_moves_the_top_level(tmp_path, monkeypatch):
    _named_custom_settings(monkeypatch, tmp_path, table=False)
    monkeypatch.setattr(canvases_mod, "named_envs_supported", lambda wait=False: True)
    monkeypatch.setattr(canvases_mod, "_after_deployments_changed", lambda: None)
    monkeypatch.setattr(canvases_mod, "_embed_proxy_wanted", lambda env="custom": False)
    calls = []

    def fake_cli(args):
        calls.append(args)
        return {"ok": True, "key": "custom"}, None

    monkeypatch.setattr(canvases_mod, "_run_env_cli", fake_cli)
    assert canvases_mod.name_custom_once() == "named"
    assert calls == [["add", "custom", "--from-top-level", "--label", "Acme", "--no-embed-proxy"]]


def test_the_server_serves_only_after_the_move(tmp_path, monkeypatch):
    """start_name_custom returns only once the move, and the wrapper rewrite
    after it, are done: `custom` is there from the first request."""
    import time

    from fused_render import fusedcli
    from fused_render.shell import prefs

    toml = _named_custom_settings(monkeypatch, tmp_path, table=False)
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    monkeypatch.setattr(canvases_mod, "_NAME_CUSTOM_STARTED", False)
    monkeypatch.setattr(canvases_mod, "named_envs_supported", lambda wait=False: True)
    monkeypatch.setattr(canvases_mod, "_embed_proxy_wanted", lambda env="custom": False)
    rewritten = []
    monkeypatch.setattr(canvases_mod, "_after_deployments_changed",
                        lambda: rewritten.append(fusedcli.is_deployment_env("custom")))

    def slow_move(args):
        time.sleep(0.3)
        toml.write_text('[envs.custom]\nbase_url = "https://fused.acme.example.com/server/v1"\n',
                        encoding="utf-8")
        return {"ok": True, "key": "custom"}, None

    monkeypatch.setattr(canvases_mod, "_run_env_cli", slow_move)
    assert not fusedcli.is_deployment_env("custom")
    canvases_mod.start_name_custom()
    assert rewritten == [True]
    assert any("FUSED_ENV=custom" in line for line in fusedcli._clone_env_lines())


def test_the_settings_file_is_archived_once_before_the_move(tmp_path, monkeypatch):
    """A rollback to a build that reads only the top level is warned about
    (state_epochs `envs-custom`), and the file as it was is kept, once."""
    from fused_render import state_epochs

    toml = _named_custom_settings(monkeypatch, tmp_path, table=False)
    original = toml.read_text(encoding="utf-8")
    assert "envs-custom" in [epoch_id for epoch_id, _title in state_epochs.EPOCHS]
    canvases_mod._backup_fused_settings()
    canvases_mod._backup_fused_settings()  # a failed move retried on the next start
    assert (tmp_path / "settings.toml.before-envs-custom").read_text(encoding="utf-8") == original
    archives = os.listdir(tmp_path / "fr-home" / "backups" / "migrations")
    assert len(archives) == 1 and archives[0].startswith("envs-custom-")


def test_the_move_is_not_started_for_a_hosted_top_level(tmp_path, monkeypatch):
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "fr-home"))
    toml = tmp_path / "settings.toml"
    toml.write_text('base_url = "https://www.fused.io/server/v1"\n', encoding="utf-8")
    monkeypatch.setattr(canvases_mod, "_FUSED_SETTINGS_FILES", (str(toml),))
    monkeypatch.setattr(prefs, "canvases_enabled", lambda: True)
    monkeypatch.setattr(canvases_mod, "_NAME_CUSTOM_STARTED", False)
    monkeypatch.setattr(canvases_mod, "_run_env_cli", lambda args: pytest.fail("must not write"))
    canvases_mod.start_name_custom()
    assert canvases_mod._NAME_CUSTOM_STARTED is False


def test_name_custom_once_skips_hosted_and_old_clis(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "fr-home"))
    toml = tmp_path / "settings.toml"
    monkeypatch.setattr(canvases_mod, "_FUSED_SETTINGS_FILES", (str(toml),))
    monkeypatch.setattr(canvases_mod, "_run_env_cli",
                        lambda args: pytest.fail("must not write"))
    toml.write_text('base_url = "https://www.fused.io/server/v1"\n', encoding="utf-8")
    assert canvases_mod.name_custom_once() == "skipped:hosted"
    toml.write_text("", encoding="utf-8")
    assert canvases_mod.name_custom_once() == "skipped:not_configured"
    toml.write_text('base_url = "https://fused.acme.example.com"\n', encoding="utf-8")
    monkeypatch.setattr(canvases_mod, "named_envs_supported", lambda wait=False: False)
    assert canvases_mod.name_custom_once() == "skipped:cli_outdated"


def test_name_custom_once_retries_a_failed_copy(tmp_path, monkeypatch):
    """The CLI refused the copy (here, a bad top-level URL): tried again on
    the next start."""
    _named_custom_settings(monkeypatch, tmp_path, table=False)
    monkeypatch.setattr(canvases_mod, "named_envs_supported", lambda wait=False: True)
    monkeypatch.setattr(canvases_mod, "_embed_proxy_wanted", lambda env="custom": True)
    monkeypatch.setattr(canvases_mod, "_run_env_cli", lambda args: (
        None, canvases_mod._code_error("the base_url at the top is invalid", "invalid_url")))
    assert canvases_mod.name_custom_once() == "failed:invalid_url"


def test_named_envs_supported_wait_waits_for_a_probe_already_running(monkeypatch):
    """A status call starts the probe in the background; the migration's
    `wait=True` right after must get its answer, not None (which read as
    an outdated CLI and skipped the copy on every fresh start)."""
    import types

    cli = types.SimpleNamespace(command=["fused-probe-wait-test"])
    key = tuple(cli.command)
    monkeypatch.setattr(canvases_mod, "fused_cli", lambda: cli)
    monkeypatch.setattr(canvases_mod, "_NAMED_ENVS_PROBE", {})
    monkeypatch.setattr(canvases_mod, "_NAMED_ENVS_PROBING", {key})

    def finish():
        with canvases_mod._NAMED_ENVS_LOCK:
            canvases_mod._NAMED_ENVS_PROBE[key] = True
            canvases_mod._NAMED_ENVS_PROBING.discard(key)

    timer = threading.Timer(0.2, finish)
    timer.start()
    try:
        assert canvases_mod.named_envs_supported(wait=True) is True
    finally:
        timer.cancel()


def test_parse_reads_a_workbench_setup_link_and_its_json(harness):
    import base64

    setup = {"v": 1, "label": "Acme", "base_url": "https://fused.acme.example.com/server/v1",
             "auth": {"client_id": "abc", "audience": "fused-python-api",
                      "authorize_url": "https://acme.example.com/authorize",
                      "client_secret": "never"}}
    b64 = base64.urlsafe_b64encode(json.dumps(setup).encode()).decode().rstrip("=")
    for text in (f"fused-render://open?deployment={b64}", json.dumps(setup)):
        res = harness.client.post("/api/canvases/deployments/parse", json={"text": text}, headers=GUARD)
        assert res.status_code == 200, res.text
        (d,) = res.json()["deployments"]
        assert (d["label"], d["url"], d["key"]) == ("Acme", setup["base_url"], "")
        assert d["auth"] == {"client_id": "abc", "audience": "fused-python-api",
                             "authorize_url": "https://acme.example.com/authorize"}
    bad = harness.client.post("/api/canvases/deployments/parse",
                              json={"text": "fused-render://open?deployment=%%%"}, headers=GUARD)
    assert bad.status_code == 400 and bad.json()["code"] == "invalid_setup"


def test_parse_reads_a_setup_link_a_gateway_rewrote_or_wrapped(harness):
    """The setup link as a company's mail or web gateway hands it on: inside
    the gateway's own address, percent-encoded (twice), with a rewriter's
    trailing `__;!!…`, or broken across lines by a chat client."""
    import base64
    from urllib.parse import quote

    setup = {"label": "Acme", "base_url": "https://fused.acme.example.com/server/v1",
             "auth": {"client_id": "abc"}}
    b64 = base64.urlsafe_b64encode(json.dumps(setup).encode()).decode()
    link = f"fused-render://open?deployment={b64}"
    texts = [
        f"https://safe.gateway.example.com/{link}",
        f"https://urldefense.example.com/v3/__{link}__;!!Ab12-x$",
        "https://gw.example.com/?u=" + quote(link, safe=""),
        quote(quote(link, safe=""), safe=""),
        "\n".join(link[i:i + 30] for i in range(0, len(link), 30)),
    ]
    for text in texts:
        res = harness.client.post("/api/canvases/deployments/parse", json={"text": text}, headers=GUARD)
        assert res.status_code == 200, (text, res.text)
        (d,) = res.json()["deployments"]
        assert (d["label"], d["url"]) == ("Acme", setup["base_url"]), text


def test_parse_reads_settings_that_mention_deployment_eq(harness):
    """Settings whose address holds `deployment=` are settings, not a broken
    setup link."""
    text = ('[envs.acme]\nlabel = "Acme"\n'
            'base_url = "https://fused.acme.example.com/server/v1?deployment=main"\n')
    res = harness.client.post("/api/canvases/deployments/parse", json={"text": text}, headers=GUARD)
    assert res.status_code == 200, res.text
    (d,) = res.json()["deployments"]
    assert (d["key"], d["label"]) == ("acme", "Acme")


def test_check_reports_a_gated_workbench(harness, monkeypatch):
    monkeypatch.setattr(canvases_mod, "_probe_workbench", lambda web: (True, True))
    res = harness.client.post("/api/canvases/deployments/check",
                              json={"url": "fused.acme.example.com"}, headers=GUARD)
    assert res.status_code == 400  # no scheme
    res = harness.client.post("/api/canvases/deployments/check",
                              json={"url": "https://fused.acme.example.com"}, headers=GUARD)
    assert res.json() == {"api_url": "https://fused.acme.example.com/server/v1",
                          "web_url": "https://fused.acme.example.com",
                          "host": "fused.acme.example.com", "reachable": True, "gated": True}

