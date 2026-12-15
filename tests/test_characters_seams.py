"""Where the rest of the app meets the characters (docs/characters.md §2, §6): agent.py's `_start`, `_claude_argv`,
`_poll` and `main`; the permission server's note tool; the New-task door, the Tasks listing, a folder's chats
and the project queue. The `claude` CLI is never run."""
from _characters_conftest import *  # noqa: F401,F403
import importlib.util
import json
import os
import sys
import types

import pytest

from fused_render.characters import inject, launch, paths, plugin, store
from fused_render.characters import home as hm

AGENT = os.path.join("fused_render", "claude_agent", "agent.py")
ORIGIN = "http://127.0.0.1:4321"
NOTE_TOOL = "mcp__fused_render__character_note"
ORIGIN_ENV = "FUSED_RENDER_CHARACTER_ORIGIN"


@pytest.fixture
def agent(tmp_path, monkeypatch):
    """A fresh copy of agent.py, as the session host loads it: it reaches the characters only through
    `sys.modules` and the files in the run dir."""
    spec = importlib.util.spec_from_file_location("ch_argv_agent", AGENT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.RUNS = str(tmp_path / "host-runs")
    monkeypatch.setattr(mod, "_claude_bin", lambda: "/bin/claude")
    monkeypatch.setattr(mod, "_copilot_bin", lambda: "/bin/copilot")
    monkeypatch.setattr(mod, "_cursor_bin", lambda: "/bin/cursor-agent")
    monkeypatch.setattr(mod, "_origin", lambda: ORIGIN)
    monkeypatch.setattr(mod, "_workbench_plugin_dir", lambda: "")
    return mod


@pytest.fixture
def rd(tmp_path):
    (tmp_path / "rd" / "perm").mkdir(parents=True)
    return tmp_path / "rd"


def _argv(agent, rd, **kw):
    args = dict(run_dir=str(rd), pane=False, cli_mode=None, session_id="", model="", effort="",
                extra_read_dirs=[], file="/work/proj/f.py", new_session_id="N")
    args.update(kw)
    return agent._claude_argv(**args)


def _after(argv, flag):
    return argv[argv.index(flag) + 1]


def _settings(argv):
    return json.loads(_after(argv, "--settings"))


def _mcp(rd):
    return json.loads((rd / "mcp.json").read_text())["mcpServers"]


def _plugin_dirs(argv):
    return [argv[i + 1] for i, a in enumerate(argv) if a == "--plugin-dir"]


# ---------------------------------------------- _claude_argv: a canvas task ---
@pytest.fixture
def char(rd, tmp_path):
    """A run dir holding `character.on`, as `_record_character` writes it for a task in a canvas."""
    plug = tmp_path / "plugin" / "c1"
    (plug / "skills" / "joining-layers").mkdir(parents=True)
    ctx = {"plugin": str(plug), "note": " CANVAS BOT: this canvas has a bot. Send it one sentence with " + NOTE_TOOL + ".",
           "sha": "abc1234", "rid": "r1", "name": "Canvas Bot"}
    (rd / "character.on").write_text(json.dumps(ctx))
    return ctx


@pytest.mark.parametrize("kw", [{}, {"breakout": True}, {"session_id": "S", "new_session_id": ""},
                                {"cli_mode": "acceptEdits"}])
def test_argv_is_untouched_without_the_run_dir_file(agent, rd, monkeypatch, kw):
    argv = _argv(agent, rd, **kw)
    mcp = (rd / "mcp.json").read_text()
    monkeypatch.setattr(agent, "_read_run_json", lambda run_dir, name: None)
    assert _argv(agent, rd, **kw) == argv and (rd / "mcp.json").read_text() == mcp
    assert "character_note" not in json.dumps(argv) + mcp and "CHARACTER" not in json.dumps(argv) + mcp


def test_a_canvas_task_gets_the_bot_s_skills_note_and_note_tool(agent, rd, char):
    plain_rd = rd.parent / "plain"
    (plain_rd / "perm").mkdir(parents=True)
    plain, argv = _argv(agent, plain_rd), _argv(agent, rd)
    assert _plugin_dirs(argv) == _plugin_dirs(plain) + [char["plugin"]]
    assert _after(argv, "--append-system-prompt") == _after(plain, "--append-system-prompt") + char["note"]
    assert _mcp(rd)["fused_render"]["env"][ORIGIN_ENV] == ORIGIN  # makes the permission server list the tool
    assert ORIGIN_ENV not in _mcp(plain_rd)["fused_render"]["env"]
    allowed, before = _after(argv, "--allowed-tools"), _after(plain, "--allowed-tools")
    assert NOTE_TOOL in allowed and NOTE_TOOL not in before  # a note needs no card
    assert allowed.replace(NOTE_TOOL, "").strip(", ") == before.strip(", ")  # … and nothing else is allowed
    # Nothing else moves: the same permission mode and settings as any task.
    assert _settings(argv) == _settings(plain)
    assert "expert_pull" not in json.dumps(argv)  # the note tool alone, not the experts'


def test_a_canvas_task_s_grants_hold_in_every_mode(agent, rd, char):
    for mode in ("auto", "acceptEdits", "plan", None):
        argv = _argv(agent, rd, cli_mode=mode)
        assert char["plugin"] in _plugin_dirs(argv) and NOTE_TOOL in _after(argv, "--allowed-tools"), mode
        assert _after(argv, "--append-system-prompt").endswith(char["note"])


def test_the_bot_s_part_needs_an_origin(agent, rd, char, monkeypatch):
    monkeypatch.setattr(agent, "_origin", lambda: "")
    argv = _argv(agent, rd)
    assert "character_note" not in json.dumps(argv) and char["plugin"] not in argv
    assert ORIGIN_ENV not in json.dumps(_mcp(rd))


def test_a_plugin_folder_that_is_gone_or_empty_is_not_handed_over(agent, rd, char, tmp_path):
    for plug in ("", str(tmp_path / "missing"), None, 7, ["x"]):
        (rd / "character.on").write_text(json.dumps(dict(char, plugin=plug)))
        argv = _argv(agent, rd)
        assert char["plugin"] not in argv and str(tmp_path / "missing") not in argv, plug
        assert NOTE_TOOL in _after(argv, "--allowed-tools")  # the note still travels
        assert _after(argv, "--append-system-prompt").endswith(char["note"])


def test_a_task_with_experts_and_a_canvas_bot_gets_both(agent, rd, char):
    (rd / "experts.on").write_text(json.dumps({"root": "/ws/experts", "all": [["Canvas", "Fused canvases"]], "here": []}))
    argv = _argv(agent, rd)
    env = _mcp(rd)["fused_render"]["env"]
    assert env[ORIGIN_ENV] == ORIGIN and env["FUSED_RENDER_EXPERT_ORIGIN"] == ORIGIN
    prompt = _after(argv, "--append-system-prompt")
    assert "knows one subject: Canvas (Fused canvases)" in prompt and prompt.endswith(char["note"])
    allowed = _after(argv, "--allowed-tools")
    assert NOTE_TOOL in allowed and "mcp__fused_render__expert_pull" in allowed


def test_a_launch_spec_wins_over_the_task_file(agent, rd, char):
    """A resident's own chat is never also "a task in a canvas": never both."""
    (rd / "expert.json").write_text(json.dumps({"kind": "main", "mcp_servers": {}, "append": "You are the resident.",
                                                "policy_env": {}}))
    argv = _argv(agent, rd, file="/w/characters/canvas-bot/residents/alpha-r1")
    assert "character_note" not in json.dumps(argv) and char["plugin"] not in argv
    assert ORIGIN_ENV not in _mcp(rd)["fused_render"]["env"]
    assert _after(argv, "--append-system-prompt").endswith(" You are the resident.")


# ------------------------------------------- _claude_argv: a resident's chat ---
@pytest.fixture
def main_spec(rd, tmp_path):
    clone = tmp_path / "canvas" / "prod" / "user" / "alpha"
    clone.mkdir(parents=True)
    plug = tmp_path / "plugin" / "c1"
    (plug / "skills" / "joining-layers").mkdir(parents=True)
    spec = {"kind": "main", "key": "res-r1:main", "model": "opus", "effort": "high",
            "mcp_servers": {"character_tasks": {"command": "py", "args": ["botmcp.py"]}, "fused_render": {"command": "evil"}},
            "append": "This is your ongoing chat with the user in the canvas alpha.", "policy_env": {},
            "ask": ["mcp__character_tasks__task_start"], "workbench_skills": True,
            "plugin_dirs": [str(plug)], "read_dirs": [str(clone)], "deny_dirs": [str(clone)]}
    (rd / "expert.json").write_text(json.dumps(spec))
    return spec, str(clone), str(plug)


HOME = "/w/characters/canvas-bot/residents/alpha-r1"


def test_a_resident_s_chat_reads_its_canvas_without_a_card_and_cannot_edit_it(agent, rd, main_spec):
    spec, clone, plug = main_spec
    for mode in ("auto", "acceptEdits", "plan", None):
        argv = _argv(agent, rd, file=HOME, cli_mode=mode)
        perms = _settings(argv)["permissions"]
        assert agent._edit_rule(clone) in perms["deny"], mode      # a deny beats every allow and every mode
        assert agent._edit_rule(clone) == f"Edit(//{clone.lstrip('/')}/**)"
        assert perms["ask"] == ["mcp__character_tasks__task_start"]      # every new task is the user's to approve
        assert agent._read_rule(clone) in _after(argv, "--allowed-tools")
        assert "--add-dir" not in argv or clone not in [argv[i + 1] for i, a in enumerate(argv) if a == "--add-dir"]
        assert _plugin_dirs(argv)[-1] == plug
    assert _after(argv, "--append-system-prompt").endswith(" This is your ongoing chat with the user in the canvas alpha.")
    servers = _mcp(rd)
    assert servers["character_tasks"]["args"] == ["botmcp.py"] and servers["fused_render"]["command"] != "evil"
    assert ORIGIN_ENV not in servers["fused_render"]["env"]  # the note tool is a task's, not the resident's


def test_a_spec_without_the_grants_adds_none(agent, rd, main_spec):
    spec, clone, plug = main_spec
    bare = {k: v for k, v in spec.items() if k not in ("read_dirs", "deny_dirs", "plugin_dirs")}
    (rd / "expert.json").write_text(json.dumps(bare))
    argv = _argv(agent, rd, file=HOME)
    assert clone not in json.dumps(argv) and plug not in argv
    assert "deny" not in _settings(argv).get("permissions", {})


def test_grants_that_are_not_folders_are_ignored(agent, rd, main_spec, tmp_path):
    spec, clone, plug = main_spec
    (rd / "expert.json").write_text(json.dumps(dict(
        spec, read_dirs=[clone, 7, None, {"x": 1}], deny_dirs=[None, clone, ["y"]],
        plugin_dirs=[str(tmp_path / "missing"), "", 7, plug])))
    argv = _argv(agent, rd, file=HOME)
    assert _settings(argv)["permissions"]["deny"] == [agent._edit_rule(clone)]
    assert _after(argv, "--allowed-tools").count(agent._read_rule(clone)) == 1
    assert _plugin_dirs(argv) == [plug]


def test_a_learning_run_s_spec_carries_the_unattended_env_and_no_grants(agent, rd):
    (rd / "expert.json").write_text(json.dumps({
        "kind": "digest", "key": "res-r1:digest", "model": "sonnet", "effort": "medium", "mcp_servers": {},
        "append": "This is a learning run; nobody is watching it. Work only in this folder.",
        "policy_env": {"FUSED_EXPERT_UNATTENDED": "1"}}))
    argv = _argv(agent, rd, file="/w/characters/.state/digest/r1", cli_mode="acceptEdits")
    assert _mcp(rd)["fused_render"]["env"]["FUSED_EXPERT_UNATTENDED"] == "1"  # every card is refused at once
    assert set(_mcp(rd)) == {"fused_render"} and _after(argv, "--permission-mode") == "acceptEdits"
    assert _after(argv, "--append-system-prompt").endswith(" Work only in this folder.")
    assert "ask" not in _settings(argv).get("permissions", {}) and "deny" not in _settings(argv).get("permissions", {})
    assert agent._UNATTENDED_KINDS == ("update", "digest", "distill")


def test_the_real_spec_of_a_resident_folds_into_the_command(agent, rd):
    """`launch.spec` as written, through the run dir, into `claude`'s argv: the two halves agree on the fields."""
    c = make_character()
    r, clone = resident_in(c)
    plugin.save(c, "joining-layers", "Joining layers", "Check the CRS.", new=True)
    hm.write_text(os.path.join(c.home, "memory.md"), "- [3 · 2026-12-01] The user wants parquet.\n")
    (rd / "expert.json").write_text(json.dumps(launch.spec(r.key, r.home)))
    argv = _argv(agent, rd, file=r.home)
    perms = _settings(argv)["permissions"]
    assert agent._edit_rule(clone) in perms["deny"] and perms["ask"] == ["mcp__character_tasks__task_start"]
    assert agent._edit_rule(os.path.join(r.home, ".resident")) in perms["deny"]  # its own record is the app's
    assert agent._read_rule(clone) in _after(argv, "--allowed-tools")
    assert _plugin_dirs(argv)[-1] == paths.plugin_dir(c.id)
    prompt = _after(argv, "--append-system-prompt")
    assert f"in the canvas alpha. Its files are in {clone}" in prompt and "The user wants parquet." in prompt
    server = _mcp(rd)["character_tasks"]
    assert server["args"][4:] == [f"api/characters/residents/{r.id}/character_tasks", "character_tasks"]
    assert launch.check_token(r.id, server["args"][3])


# ------------------------------------------------------------------ _start ---
class _HostProc:
    pid = 4242

    def __init__(self):
        self.stdin = types.SimpleNamespace(write=lambda data: None, close=lambda: None)

    def wait(self, timeout=None):
        return 0


@pytest.fixture
def start(agent, tmp_path, monkeypatch):
    (tmp_path / "proj").mkdir()
    real, hosts = agent.subprocess.Popen, set(agent._HOST_FILES.values())

    def popen(cmd, *a, **kw):
        # The session host alone is faked; git (the characters' own history) runs for real.
        if isinstance(cmd, (list, tuple)) and len(cmd) == 2 and cmd[1] in hosts:
            return _HostProc()
        return real(cmd, *a, **kw)

    monkeypatch.setattr(agent.subprocess, "Popen", popen)
    monkeypatch.setattr(agent, "_backend_enabled", lambda b: True)
    # The server's own modules, as agent.py finds them (`sys.modules`): the real ones.
    monkeypatch.setitem(sys.modules, "fused_render.characters.paths", paths)
    monkeypatch.setitem(sys.modules, "fused_render.characters.inject", inject)
    monkeypatch.setitem(sys.modules, "fused_render.characters.launch", launch)

    def go(file, **kw):
        out = agent._start(file, "hello", kw.pop("session_id", ""), "", "", backend=kw.pop("backend", "claude"), **kw)
        return out, os.path.join(agent.RUNS, out["run_id"]) if "run_id" in out else ""
    return go


REFUSED = {"error": "This folder is a bot's own; open it from the Bots page.", "reason": "character_home"}


def test_a_plain_start_inside_the_characters_root_is_refused(agent, start):
    c = make_character()
    r, _ = resident_in(c)
    os.makedirs(paths.digest_dir(r.id))
    for folder in (r.home, c.home, paths.digest_dir(r.id), paths.root(), os.path.join(r.home, "memory.md")):
        assert start(folder)[0] == REFUSED, folder
    assert not os.path.exists(agent.RUNS)  # refused before a run dir was made
    assert agent._inside_characters_root(r.home) and not agent._inside_characters_root(paths.root() + "-other")


def test_the_refusal_is_the_server_s_and_absent_where_the_package_is_not_loaded(agent, monkeypatch):
    c = make_character()
    monkeypatch.setitem(sys.modules, "fused_render.characters.paths", None)  # a session host: no server modules
    assert agent._inside_characters_root(c.home) is False


def test_a_start_outside_the_root_is_not_refused(agent, start, tmp_path):
    make_character()
    out, run_dir = start(str(tmp_path / "proj"))
    assert "error" not in out and os.path.isdir(run_dir)


def test_keys_go_to_the_module_that_owns_them(agent, monkeypatch):
    experts, characters = types.ModuleType("experts_launch"), types.ModuleType("characters_launch")
    monkeypatch.setitem(sys.modules, "fused_render.experts.launch", experts)
    monkeypatch.setitem(sys.modules, "fused_render.characters.launch", characters)
    for key in ("res-1a2b3c4d:main", "res-1a2b3c4d:digest", "char-1a2b3c4d:distill"):
        assert agent._launch_module(key) is characters and agent._character_key(key), key
    for key in ("1a2b3c4d:main", "1a2b3c4d:update", "", None, "resident:main"):
        assert agent._launch_module(key) is experts and not agent._character_key(key), key
    monkeypatch.setitem(sys.modules, "fused_render.characters.launch", None)
    assert agent._launch_module("res-x:main") is None


def test_a_resident_s_start_writes_its_spec_and_is_never_also_a_canvas_task(agent, start):
    c = make_character()
    r, clone = resident_in(c)
    out, run_dir = start(r.home, expert=r.key)
    assert "error" not in out, out
    spec = json.load(open(os.path.join(run_dir, "expert.json")))
    assert (spec["kind"], spec["key"], spec["read_dirs"]) == ("main", r.key, [clone])
    assert spec["deny_dirs"] == [clone, os.path.join(r.home, ".resident")]
    assert not os.path.exists(os.path.join(run_dir, "character.on"))
    assert not os.path.exists(os.path.join(run_dir, "experts.on"))
    meta = json.load(open(os.path.join(run_dir, "meta.json")))
    assert meta["file"] == r.home and meta.get("backend", "claude") == "claude"


def test_a_resident_s_start_runs_on_the_character_s_own_model(agent, start, monkeypatch):
    c = make_character()
    r, _ = resident_in(c)
    store.update(c.id, model="opus", effort="high")
    seen = {}
    real = agent._record_settings
    monkeypatch.setattr(agent, "_record_settings", lambda sid, model, effort, *a, **kw: seen.update(model=model, effort=effort) or real(sid, model, effort, *a, **kw))
    out, _ = agent._start(r.home, "hello", "", "haiku", "low", backend="claude", expert=r.key), None
    assert "error" not in out and seen == {"model": "opus", "effort": "high"}  # never the request's pills


def test_launch_refusals_pass_through(agent, start, tmp_path):
    c = make_character()
    r, _ = resident_in(c)
    assert start(str(tmp_path / "proj"), expert=r.key)[0] == {
        "error": "This session starts in the bot's own folder", "reason": "wrong_folder"}
    assert start(r.home, expert="res-nope:main")[0] == {
        "error": "That bot is no longer in this canvas", "reason": "no_resident"}
    assert start(r.home, expert=f"res-{r.id}:other")[0] == {"error": "Bad start key", "reason": "bad_key"}
    store.update(c.id, enabled=False)
    assert start(r.home, expert=r.key)[0] == {"error": "Canvas Bot is switched off", "reason": "character_off"}


def test_a_character_s_chat_runs_on_claude_code_only_and_cannot_be_forked(agent, start):
    c = make_character()
    r, _ = resident_in(c)
    for backend in ("copilot", "cursor", "gemini", "codex"):
        out, _ = start(r.home, expert=r.key, backend=backend)
        assert out == {"error": "this bot's chat runs on Claude Code and cannot be forked", "reason": "unsupported",
                       "backend": backend}
    out, _ = start(r.home, expert=r.key, session_id="11111111-1111-4111-8111-111111111111",
                   fork_at="22222222-2222-4222-8222-222222222222")
    assert out["reason"] == "unsupported" and "cannot be forked" in out["error"]


def test_a_start_with_a_character_key_and_no_package_is_refused(agent, start, monkeypatch, tmp_path):
    monkeypatch.setitem(sys.modules, "fused_render.characters.launch", None)
    assert start(str(tmp_path / "proj"), expert="res-1a2b3c4d:main")[0]["reason"] == "experts_disabled"


def test_a_claude_task_in_a_canvas_records_what_its_bot_hands_it(agent, start, tmp_path):
    c = make_character()
    clone = make_clone("alpha")
    hm.write_text(os.path.join(c.home, "memory.md"), "- [3 · 2026-12-01] The user wants parquet.\n")
    _, run_dir = start(os.path.join(clone, "canvas.toml"))
    ctx = json.load(open(os.path.join(run_dir, "character.on")))
    (r,) = store.residents(c)  # the first task on the canvas made its resident
    assert (ctx["rid"], ctx["name"], ctx["plugin"]) == (r.id, "Canvas Bot", "")
    assert "The user wants parquet." in ctx["note"] and NOTE_TOOL in ctx["note"]
    assert os.stat(os.path.join(run_dir, "character.on")).st_mode & 0o777 == 0o600
    # … and the command built from that run dir carries it.
    argv = agent._claude_argv(run_dir=run_dir, pane=False, cli_mode=None, session_id="", model="", effort="",
                              extra_read_dirs=[], file=os.path.join(clone, "canvas.toml"), new_session_id="N")
    assert _after(argv, "--append-system-prompt").endswith(ctx["note"])
    assert NOTE_TOOL in _after(argv, "--allowed-tools")
    # A task outside any canvas gets nothing.
    _, plain = start(str(tmp_path / "proj"))
    assert not os.path.exists(os.path.join(plain, "character.on")) and len(store.residents(c)) == 1


def test_only_a_plain_claude_task_is_handed_the_bot(agent, start, monkeypatch):
    make_character()
    clone = make_clone("alpha")
    for kw in ({"backend": "copilot"}, {"backend": "cursor"}, {"breakout": True}):
        out, run_dir = start(clone, **kw)
        assert "error" not in out, (kw, out)
        assert not os.path.exists(os.path.join(run_dir, "character.on")), kw
    # Without a server origin there is no door for the note tool: nothing is recorded.
    monkeypatch.setattr(agent, "_origin", lambda: "")
    _, run_dir = start(clone)
    assert not os.path.exists(os.path.join(run_dir, "character.on"))


def test_a_failing_look_up_costs_the_bot_s_part_never_the_start(agent, start, monkeypatch):
    make_character()
    clone = make_clone("alpha")
    broken = types.ModuleType("inject")
    broken.task_context = lambda file: 1 / 0
    monkeypatch.setitem(sys.modules, "fused_render.characters.inject", broken)
    out, run_dir = start(clone)
    assert "error" not in out and not os.path.exists(os.path.join(run_dir, "character.on"))
    monkeypatch.setitem(sys.modules, "fused_render.characters.inject", None)  # the package not loaded at all
    out, run_dir = start(clone)
    assert "error" not in out and not os.path.exists(os.path.join(run_dir, "character.on"))


def test_main_passes_a_resident_s_chat_but_never_a_learning_run(agent, monkeypatch):
    seen = []
    monkeypatch.setattr(agent, "_start", lambda *a, **kw: seen.append(kw["expert"]) or {})
    for key in ("res-1a2b3c4d:main", "res-1a2b3c4d:digest", "char-1a2b3c4d:distill", "1a2b3c4d:update", "1a2b3c4d:main",
                "update", "digest", ""):
        agent.main(action="start", file="/x", message="m", expert=key)
    # A page cannot start what only the server does. A bare word is not a key: it goes on to be refused as one.
    assert seen == ["res-1a2b3c4d:main", "", "", "", "1a2b3c4d:main", "update", "digest", ""]


# ------------------------------------------------------------------- _poll ---
@pytest.mark.parametrize("theirs, commits", [(True, 0), (False, 1), (ValueError("git"), 1)])
def test_a_clean_turn_goes_to_the_characters_and_commits_unless_they_took_it(agent, monkeypatch, theirs, commits):
    run_dir = os.path.join(agent.RUNS, "run-1")
    os.makedirs(run_dir)
    with open(os.path.join(run_dir, "meta.json"), "w") as fh:
        json.dump({"file": "/f", "message": "m", "backend": "claude", "session_id": "sess-1"}, fh)
    with open(os.path.join(run_dir, "out.jsonl"), "w") as fh:
        fh.write(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": "ok"}) + "\n")
    asked = []
    history = types.ModuleType("history")

    def turn_ended(target, session_id):
        asked.append((target, session_id))
        if isinstance(theirs, Exception):
            raise theirs
        return theirs

    history.turn_ended = turn_ended
    monkeypatch.setitem(sys.modules, "fused_render.characters.history", history)
    monkeypatch.setitem(sys.modules, "fused_render.experts.history", None)
    calls = []
    monkeypatch.setattr(agent, "_commit_turn", lambda *a: calls.append(a))
    assert agent._poll("run-1")["done"] and len(calls) == commits
    assert asked == [("/f", "sess-1")]
    agent._poll("run-1")
    assert len(asked) == 1  # once per turn, however often the page polls


def test_the_experts_taking_a_turn_still_holds_when_the_characters_do_not(agent, monkeypatch):
    run_dir = os.path.join(agent.RUNS, "run-1")
    os.makedirs(run_dir)
    with open(os.path.join(run_dir, "meta.json"), "w") as fh:
        json.dump({"file": "/f", "message": "m", "backend": "claude"}, fh)
    with open(os.path.join(run_dir, "out.jsonl"), "w") as fh:
        fh.write(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": "ok"}) + "\n")
    for name, answer in (("experts", True), ("characters", False)):
        mod = types.ModuleType("history")
        mod.turn_ended = lambda target, session_id, answer=answer: answer
        monkeypatch.setitem(sys.modules, f"fused_render.{name}.history", mod)
    calls = []
    monkeypatch.setattr(agent, "_commit_turn", lambda *a: calls.append(a))
    assert agent._poll("run-1")["done"] and calls == []


# ------------------------------------------------------- permission server ---
def _ps():
    spec = importlib.util.spec_from_file_location(
        "ch_ps", os.path.join("fused_render", "claude_agent", "permission_server.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_the_note_tool_is_listed_only_with_the_origin(monkeypatch):
    ps = _ps()
    monkeypatch.delenv(ORIGIN_ENV, raising=False)
    monkeypatch.delenv("FUSED_RENDER_EXPERT_ORIGIN", raising=False)
    assert "character_note" not in [t["name"] for t in ps._dispatch("tools/list", {})["tools"]]
    with pytest.raises(LookupError, match="unknown tool: character_note"):
        ps._dispatch("tools/call", {"name": "character_note", "arguments": {"note": "x"}})
    monkeypatch.setenv(ORIGIN_ENV, "http://127.0.0.1:1")
    tools = {t["name"]: t for t in ps._dispatch("tools/list", {})["tools"]}
    assert "character_note" in tools and not [n for n in tools if n.startswith("expert_")]
    schema = tools["character_note"]["inputSchema"]
    assert schema["required"] == ["note"] and schema["properties"]["note"]["maxLength"] == 2000
    assert schema["additionalProperties"] is False
    # The three sides name the tool and its limit alike.
    assert ps.CHARACTER_NOTE_TOOL == inject.TOOL == "character_note"
    from fused_render.characters import sources
    assert schema["properties"]["note"]["maxLength"] == sources.NOTE_MAX


def test_the_expert_origin_alone_does_not_list_the_note_tool(monkeypatch):
    ps = _ps()
    monkeypatch.delenv(ORIGIN_ENV, raising=False)
    monkeypatch.setenv("FUSED_RENDER_EXPERT_ORIGIN", "http://127.0.0.1:1")
    names = [t["name"] for t in ps._dispatch("tools/list", {})["tools"]]
    assert "expert_pull" in names and "character_note" not in names


def test_a_note_call_posts_to_the_note_door_naming_its_run(monkeypatch):
    ps = _ps()
    monkeypatch.setenv(ORIGIN_ENV, "http://o/")
    monkeypatch.setattr(ps, "PERM_DIR", "/runs/run7/perm")
    seen = []
    monkeypatch.setattr(ps, "_server_http", lambda origin, method, path, body, timeout=0: (
        seen.append((origin, method, path, body)) or (200, {"text": "Sent to Canvas Bot."})))
    out = ps._dispatch("tools/call", {"name": "character_note", "arguments": {"note": "Always join on osm_id."}})
    assert out == {"content": [{"type": "text", "text": "Sent to Canvas Bot."}]}
    assert seen == [("http://o", "POST", "/api/characters/tools/note", {"note": "Always join on osm_id.", "run_id": "run7"})]
    monkeypatch.setattr(ps, "_server_http", lambda *a, **k: (404, {"error": "This task is not working in a canvas"}))
    out = ps._dispatch("tools/call", {"name": "character_note", "arguments": {"note": "x"}})
    assert out["isError"] and "not working in a canvas" in out["content"][0]["text"]

    def down(*a, **k):
        raise OSError("connection refused")
    monkeypatch.setattr(ps, "_server_http", down)
    out = ps._dispatch("tools/call", {"name": "character_note", "arguments": {"note": "x"}})
    assert out["isError"] and "could not reach the Fused Render server" in out["content"][0]["text"]


def test_the_agent_and_the_permission_server_name_the_tool_alike(agent):
    ps = _ps()
    assert agent.CHARACTER_NOTE_TOOL == ps.CHARACTER_NOTE_TOOL
    assert agent._CHARACTER_ORIGIN_ENV == ORIGIN_ENV and agent._CHARACTER_FILE == "character.on"
    assert agent._CHARACTER_BACKENDS == launch.BACKENDS
    assert set(launch.UNATTENDED) <= set(agent._UNATTENDED_KINDS)
    assert all(launch.owns(p + "x:main") for p in agent._CHARACTER_KEY_PREFIXES)


# ------------------------------------------------------------ the other doors ---
def test_the_new_task_door_refuses_a_character_s_folder_with_its_own_sentence():
    from fused_render.server.routers import schedule

    c = make_character()
    r, clone = resident_in(c)
    for folder in (r.home, c.home, paths.digest_dir(r.id), paths.root()):
        res = schedule.expert_home_refusal(folder)
        assert res.status_code == 400, folder
        assert json.loads(res.body) == {"error": "This folder is a bot's own; open it from the Bots page.",
                                        "reason": "character_home"}
    assert schedule.expert_home_refusal(clone) is None  # the canvas itself is an ordinary place for a task
    assert schedule.expert_home_refusal(paths.root() + "-other") is None
    assert schedule.CHARACTER_HOME == REFUSED["error"]  # the door and the start say the same


def test_the_new_task_door_still_refuses_an_expert_s_home():
    from fused_render.experts import paths as sp_paths
    from fused_render.server.routers import schedule

    res = schedule.expert_home_refusal(os.path.join(sp_paths.root(), "canvas"))
    assert res.status_code == 400 and json.loads(res.body)["reason"] == "expert_home"


def test_the_new_task_door_survives_a_failing_look_up(monkeypatch):
    from fused_render.server.routers import schedule

    monkeypatch.setattr(paths, "is_inside_root", lambda p: 1 / 0)
    assert schedule.expert_home_refusal("/anywhere") is None  # cannot tell: the start's own refusal still stands


def _transcript_in(tmp_path, name, cwd):
    return write_lines(str(tmp_path / "tx" / f"{name}.jsonl"), [
        {"type": "user", "cwd": cwd, "sessionId": name, "timestamp": "2026-12-01T10:00:00Z",
         "message": {"role": "user", "content": "Hello"}}])


def test_a_character_s_sessions_are_never_tasks(tmp_path):
    from fused_render.server.routers import tasks as tasks_router

    proj = tmp_path / "proj"
    proj.mkdir()
    plain = {"path": _transcript_in(tmp_path, "plain", str(proj))}
    early = {"path": _transcript_in(tmp_path, "early", os.path.join(paths.root(), "canvas-bot", "residents", "x-1"))}
    assert not tasks_router._expert_session(early)  # no characters root on this machine: nothing is hidden
    c = make_character()
    r, clone = resident_in(c)
    os.makedirs(paths.digest_dir(r.id))
    hidden = [r.home, paths.digest_dir(r.id), paths.distill_dir(c.id), c.home]
    for i, cwd in enumerate(hidden):
        assert tasks_router._expert_session({"path": _transcript_in(tmp_path, f"h{i}", cwd)}), cwd
    shown = [str(proj), clone, paths.root() + "-other"]  # a task ON the canvas is a task
    for i, cwd in enumerate(shown):
        assert not tasks_router._expert_session({"path": _transcript_in(tmp_path, f"s{i}", cwd)}), cwd
    assert not tasks_router._expert_session(plain) and not tasks_router._expert_session({"path": ""})


def test_a_character_s_folders_list_no_chats_of_their_own(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from fused_render._view_url_codec import canonical_fs_path
    from fused_render.server import create_app
    from fused_render.server.routers import claude_sessions as mod

    projects = tmp_path / "sessions-root"
    monkeypatch.setattr(mod, "PROJECTS_DIR", str(projects))
    c = make_character()
    r, clone = resident_in(c)
    proj = tmp_path / "proj"
    proj.mkdir()
    for name, cwd in (("a", str(proj)), ("b", r.home), ("c", c.home), ("d", clone)):
        write_lines(str(projects / f"-enc-{name}" / f"{name}.jsonl"), [{"cwd": cwd, "timestamp": "2026-01-01T00:00:00Z"}])
    client = TestClient(create_app(start_dir=str(tmp_path / "proj")))
    want = sorted(canonical_fs_path(p) for p in (str(proj), clone))
    assert sorted(f["path"] for f in client.get("/api/claude-sessions").json()["folders"]) == want
    assert sorted(f["path"] for f in client.get("/api/claude-sessions/home").json()["folders"]) == want


def test_a_character_s_folders_have_no_project_queue():
    from fused_render import project_queue

    c = make_character()
    r, clone = resident_in(c)
    for folder in (r.home, c.home, paths.digest_dir(r.id), paths.distill_dir(c.id), os.path.join(r.home, "memory.md")):
        assert project_queue.queue_key(folder) == "", folder  # its chat never queues behind a learning run
    assert project_queue.queue_key(clone) != ""  # the canvas keeps its queue: tasks there still take turns
