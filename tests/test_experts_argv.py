"""agent.py's expert seams: `_claude_argv`, `_write_mcp_config`, `_start`, `_decide`, `main`.

With no `experts.on` / `expert.json` in the run dir (the flag off) the argv and mcp.json are exactly
main's. A task run gets pull and note, read rules for memory and skills, an ask rule for the breakout tool and the
folder's "call expert_pull first" sentence (an ask rule for create too, and the app's own expert or the create hint
when its target is in an app); an expert's own chat gets its launch spec. The `claude` CLI is
never run.
"""
import importlib.util
import json
import os
import pathlib
import sys
import types

import pytest

AGENT = os.path.join("fused_render", "claude_agent", "agent.py")
ORIGIN = "http://127.0.0.1:4321"
BREAKOUT_TOOL = "mcp__fused_render__expert_breakout"


@pytest.fixture
def agent(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("sp_argv_agent", AGENT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.RUNS = str(tmp_path / "runs")
    monkeypatch.setattr(mod, "_claude_bin", lambda: "/bin/claude")
    monkeypatch.setattr(mod, "_copilot_bin", lambda: "/bin/copilot")
    monkeypatch.setattr(mod, "_cursor_bin", lambda: "/bin/cursor-agent")
    monkeypatch.setattr(mod, "_origin", lambda: ORIGIN)
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "frhome"))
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


# ---------------------------------------------------------------- flag off ---
@pytest.mark.parametrize("kw", [{}, {"breakout": True}, {"session_id": "S", "new_session_id": ""},
                                {"cli_mode": "acceptEdits"}])
def test_argv_identical_without_the_run_dir_files(agent, rd, monkeypatch, kw):
    argv = _argv(agent, rd, **kw)
    mcp = (rd / "mcp.json").read_text()
    # The same build with the seams forced off is byte-identical: they add nothing when the files are absent.
    monkeypatch.setattr(agent, "_read_run_json", lambda run_dir, name: None)
    assert _argv(agent, rd, **kw) == argv
    assert (rd / "mcp.json").read_text() == mcp
    assert "expert" not in (json.dumps(argv) + mcp).lower()


TASK = {"root": "/ws/experts", "all": [["Canvas", "Fused canvases"], ["Data", ""]], "here": []}


def test_a_task_s_prompt_names_the_experts_and_its_folder_s_one(agent, rd):
    (rd / "experts.on").write_text(json.dumps(TASK))
    prompt = _after(_argv(agent, rd), "--append-system-prompt")
    assert "knows one subject: Canvas (Fused canvases); Data. Call " in prompt and "Before anything" not in prompt
    (rd / "experts.on").write_text(json.dumps(dict(TASK, here=["Canvas"])))
    assert _after(_argv(agent, rd), "--append-system-prompt").endswith(
        'Before anything else call expert_pull with expert "Canvas".')


def test_a_task_in_an_app_hears_of_its_own_expert_or_of_expert_create(agent, rd):
    """`app`/`mine` (experts/tools.py `task_context`): the edits for the app's own expert, else the create hint,
    which a task outside an app never gets. The folder sentences stay last."""
    app = dict(TASK, app="/ws/local/budget", here=["Canvas"])
    (rd / "experts.on").write_text(json.dumps(dict(app, mine=["Budget"])))
    prompt = _after(_argv(agent, rd), "--append-system-prompt")
    assert "the app budget, whose own expert is Budget: when the user asks, change it with expert_edit" in prompt
    assert "expert_create" not in prompt and prompt.endswith('call expert_pull with expert "Canvas".')
    (rd / "experts.on").write_text(json.dumps(app))
    prompt = _after(_argv(agent, rd), "--append-system-prompt")
    assert "expert_create makes it for this app" in prompt and "no experts yet" not in prompt
    (rd / "experts.on").write_text(json.dumps(dict(app, all=[], here=[])))
    prompt = _after(_argv(agent, rd), "--append-system-prompt")
    assert "EXPERTS: the user has no experts yet. This task works in the app budget" in prompt
    assert "expert_pull" not in prompt
    (rd / "experts.on").write_text(json.dumps(dict(TASK, all=[])))  # no experts, no app: no paragraph at all
    on = _argv(agent, rd)
    assert "EXPERTS" not in _after(on, "--append-system-prompt")
    # The tools are there all the same, create asking every time beside the breakout.
    assert _settings(on)["permissions"]["ask"] == [BREAKOUT_TOOL, "mcp__fused_render__expert_create"]
    assert "mcp__fused_render__expert_pull" in _after(on, "--allowed-tools")
    assert "expert_edit" not in _after(on, "--allowed-tools")  # the edits take the ordinary card


def test_task_tools_need_an_origin(agent, rd, monkeypatch):
    (rd / "experts.on").write_text(json.dumps(TASK))
    monkeypatch.setattr(agent, "_origin", lambda: "")
    assert "expert" not in json.dumps(_argv(agent, rd))


# ------------------------------------------------------------- launch spec ---
SPEC = {"kind": "main",
        "mcp_servers": {"expert_services": {"command": "py", "args": ["botmcp.py"]},
                        "fused_render": {"command": "evil"}},
        "append": "You are the Canvas expert's main chat.", "policy_env": {}}


def test_a_spec_folds_servers_and_prompt(agent, rd):
    (rd / "expert.json").write_text(json.dumps(SPEC))
    (rd / "experts.on").write_text(json.dumps(TASK))  # a spec wins
    argv = _argv(agent, rd, file="/w/experts/canvas", cli_mode="auto")
    assert "ask" not in _settings(argv).get("permissions", {})
    assert "expert_pull" not in json.dumps(argv)
    assert _after(argv, "--append-system-prompt").endswith(" You are the Canvas expert's main chat.")
    servers = _mcp(rd)
    assert servers["expert_services"]["args"] == ["botmcp.py"]
    assert servers["fused_render"]["command"] != "evil"  # ours wins a collision
    assert _after(argv, "--permission-mode") == "auto"  # the user's pill


def test_a_spec_s_gated_tools_ask_in_every_mode(agent, rd):
    gated = "mcp__expert_canvas__canvas_create"
    (rd / "expert.json").write_text(json.dumps(dict(SPEC, ask=[gated])))
    for mode in ("auto", "acceptEdits", None):
        argv = _argv(agent, rd, file="/w/experts/canvas", cli_mode=mode)
        assert _settings(argv)["permissions"]["ask"] == [gated]


def test_a_spec_can_hand_over_the_workbench_skills(agent, rd, monkeypatch):
    monkeypatch.setattr(agent, "_workbench_plugin_dir", lambda: "/plugins/workbench")
    (rd / "expert.json").write_text(json.dumps(SPEC))
    assert "/plugins/workbench" not in _argv(agent, rd, file="/w/experts/canvas")  # a home is no canvas clone
    (rd / "expert.json").write_text(json.dumps(dict(SPEC, workbench_skills=True)))
    argv = _argv(agent, rd, file="/w/experts/canvas")
    assert argv[argv.index("/plugins/workbench") - 1] == "--plugin-dir"


def test_an_update_spec_carries_the_unattended_env(agent, rd):
    spec = dict(SPEC, kind="update", append="", policy_env={"FUSED_EXPERT_UNATTENDED": "1"})
    (rd / "expert.json").write_text(json.dumps(spec))
    argv = _argv(agent, rd, file="/w/experts/canvas", cli_mode="auto")
    assert _mcp(rd)["fused_render"]["env"]["FUSED_EXPERT_UNATTENDED"] == "1"
    assert _after(argv, "--permission-mode") == "auto"


# ----------------------------------------------------------------- copilot ---
# An expert on Copilot (store.Expert.backend): the same spec, folded into `_copilot_argv`'s plugin and mcp.json.
def _copilot(agent, rd, **kw):
    args = dict(run_dir=str(rd), pane=False, cli_mode="auto", session_id="", model="", effort="",
                extra_read_dirs=[], file="/w/experts/canvas")
    args.update(kw)
    return agent._copilot_argv(**args)


def _agent_md(rd):
    return (rd / "plugin" / "agents" / "fused.agent.md").read_text()


def test_copilot_argv_identical_without_the_spec(agent, rd, monkeypatch):
    argv = _copilot(agent, rd, file="/work/proj/f.py")
    body = _agent_md(rd)
    mcp = (rd / "mcp.json").read_text() if (rd / "mcp.json").exists() else ""
    monkeypatch.setattr(agent, "_read_run_json", lambda run_dir, name: None)
    assert _copilot(agent, rd, file="/work/proj/f.py") == argv and _agent_md(rd) == body
    assert ((rd / "mcp.json").read_text() if (rd / "mcp.json").exists() else "") == mcp
    assert "expert" not in (json.dumps(argv) + body + mcp).lower()


def test_a_copilot_task_gets_the_tools_the_root_and_the_note(agent, rd, tmp_path):
    root = tmp_path / "experts"
    root.mkdir()
    (rd / "experts.on").write_text(json.dumps(dict(TASK, root=str(root), here=["Canvas"])))
    argv = _copilot(agent, rd, file="/work/proj/f.py")
    assert _mcp(rd)["fused_render"]["env"]["FUSED_RENDER_EXPERT_ORIGIN"] == ORIGIN
    assert "expert_services" not in _mcp(rd)  # the task tools, never an expert's own servers
    assert argv[argv.index(str(root)) - 1] == "--add-dir"  # what a pull points to
    body = _agent_md(rd)
    assert "knows one subject: Canvas (Fused canvases); Data. Call fused_render-expert_pull" in body
    assert body.rstrip().endswith('Before anything else call expert_pull with expert "Canvas".')
    (rd / "expert.json").write_text(json.dumps(SPEC))  # a spec wins: never both
    _copilot(agent, rd)
    assert "FUSED_RENDER_EXPERT_ORIGIN" not in _mcp(rd)["fused_render"]["env"] and "expert_pull" not in _agent_md(rd)


def test_copilot_folds_the_spec_into_its_plugin_and_mcp_config(agent, rd):
    gated = "mcp__expert_canvas__canvas_create"
    spec = dict(SPEC, ask=[gated], append=f"You are the Canvas expert's main chat; `{gated}` makes a canvas.")
    (rd / "expert.json").write_text(json.dumps(spec))
    argv = _copilot(agent, rd)
    assert _after(argv, "--additional-mcp-config") == "@" + str(rd / "mcp.json")  # even with no pane
    servers = _mcp(rd)
    entry = servers["expert_services"]
    assert entry["args"] == ["botmcp.py"] and entry["deferTools"] == "never" and "alwaysLoad" not in entry
    assert entry["env"]["FUSED_RENDER_RUN_ID"] == rd.name  # the server raises the gated tools' card in this run
    assert servers["fused_render"]["command"] != "evil"  # ours wins a collision
    body = _agent_md(rd)
    assert body.rstrip().endswith("You are the Canvas expert's main chat; `expert_canvas-canvas_create` makes a canvas.")
    assert "mcp__" not in body  # every tool spelled as Copilot reaches it (`<server>-<tool>`)
    assert "--settings" not in argv and "ask" not in json.dumps(argv)  # Copilot has no ask rule: the server's card


def test_copilot_update_spec_carries_the_unattended_env(agent, rd):
    spec = dict(SPEC, kind="update", append="", policy_env={"FUSED_EXPERT_UNATTENDED": "1"})
    (rd / "expert.json").write_text(json.dumps(spec))
    _copilot(agent, rd)
    assert _mcp(rd)["fused_render"]["env"]["FUSED_EXPERT_UNATTENDED"] == "1"


def test_copilot_spec_can_hand_over_the_workbench_skills(agent, rd, tmp_path, monkeypatch):
    wb = tmp_path / "workbench"
    (wb / "skills" / "canvas-toml").mkdir(parents=True)
    monkeypatch.setattr(agent, "_workbench_plugin_dir", lambda: str(wb))
    monkeypatch.setattr(agent, "_skill_plugin_dir", lambda: "")
    (rd / "expert.json").write_text(json.dumps(SPEC))
    _copilot(agent, rd)
    assert not os.path.exists(rd / "plugin" / "skills" / "canvas-toml")
    (rd / "expert.json").write_text(json.dumps(dict(SPEC, workbench_skills=True)))
    _copilot(agent, rd)
    assert os.path.isdir(rd / "plugin" / "skills" / "canvas-toml")


# ------------------------------------------------------------------ cursor ---
# An expert on Cursor: the same spec, folded into the instructions `_cursor_argv` writes for the host's first
# prompt and the mcp.json the host hands to `session/new` (docs/CURSOR_BACKEND.md D8).
def _cursor(agent, rd, **kw):
    args = dict(run_dir=str(rd), pane=False, cli_mode="auto", session_id="", model="", effort="",
                extra_read_dirs=[], file="/w/experts/canvas")
    args.update(kw)
    return agent._cursor_argv(**args)


def _instructions(rd):
    return (rd / "cursor_agent" / "instructions.md").read_text()


def test_cursor_argv_identical_without_the_spec(agent, rd, monkeypatch):
    argv = _cursor(agent, rd, file="/work/proj/f.py")
    body = _instructions(rd)
    mcp = (rd / "mcp.json").read_text() if (rd / "mcp.json").exists() else ""
    monkeypatch.setattr(agent, "_read_run_json", lambda run_dir, name: None)
    assert _cursor(agent, rd, file="/work/proj/f.py") == argv and _instructions(rd) == body
    assert ((rd / "mcp.json").read_text() if (rd / "mcp.json").exists() else "") == mcp
    assert "expert" not in (json.dumps(argv) + body + mcp).lower()


def test_a_cursor_task_gets_the_tools_the_root_and_the_note(agent, rd, tmp_path):
    root = tmp_path / "experts"
    root.mkdir()
    (rd / "experts.on").write_text(json.dumps(dict(TASK, root=str(root), here=["Canvas"])))
    argv = _cursor(agent, rd, file="/work/proj/f.py")
    assert argv == ["/bin/cursor-agent", "acp"]  # nothing rides the argv (D8, D9)
    env = _mcp(rd)["fused_render"]["env"]
    assert env["FUSED_RENDER_EXPERT_ORIGIN"] == ORIGIN
    assert env["FUSED_RENDER_EXPERT_CARD"] == "server"  # the breakout card is the permission server's own
    assert "expert_services" not in _mcp(rd)  # the task tools, never an expert's own servers
    body = _instructions(rd)
    assert "knows one subject: Canvas (Fused canvases); Data. Call expert_pull" in body  # bare names
    assert 'Before anything else call expert_pull with expert "Canvas".' in body
    assert str(root) in body.split("you may also read these directories: ")[1]  # what a pull points to
    (rd / "expert.json").write_text(json.dumps(SPEC))  # a spec wins: never both
    _cursor(agent, rd)
    assert "FUSED_RENDER_EXPERT_ORIGIN" not in _mcp(rd)["fused_render"]["env"] and "expert_pull" not in _instructions(rd)


def test_cursor_folds_the_spec_into_its_instructions_and_mcp_config(agent, rd):
    gated = "mcp__expert_canvas__canvas_create"
    spec = dict(SPEC, ask=[gated], append=f"You are the Canvas expert's main chat; `{gated}` makes a canvas.")
    (rd / "expert.json").write_text(json.dumps(spec))
    assert _cursor(agent, rd) == ["/bin/cursor-agent", "acp"]
    servers = _mcp(rd)  # written even with no pane: the host hands it to `session/new`
    entry = servers["expert_services"]
    assert entry["args"] == ["botmcp.py"] and "alwaysLoad" not in entry and "deferTools" not in entry
    assert entry["env"]["FUSED_RENDER_RUN_ID"] == rd.name  # the server raises the gated tools' card in this run
    assert servers["fused_render"]["command"] != "evil"  # ours wins a collision
    assert servers["fused_render"]["env"]["FUSED_RENDER_EXPERT_CARD"] == "server"
    body = _instructions(rd)
    assert "You are the Canvas expert's main chat; `canvas_create` makes a canvas." in body
    assert "mcp__" not in body  # every tool by its bare name, as Cursor names it


def test_cursor_update_spec_carries_the_unattended_env(agent, rd):
    spec = dict(SPEC, kind="update", append="", policy_env={"FUSED_EXPERT_UNATTENDED": "1"})
    (rd / "expert.json").write_text(json.dumps(spec))
    _cursor(agent, rd)
    assert _mcp(rd)["fused_render"]["env"]["FUSED_EXPERT_UNATTENDED"] == "1"


def test_cursor_spec_can_hand_over_the_workbench_skills(agent, rd, tmp_path, monkeypatch):
    wb = tmp_path / "workbench"
    (wb / "skills" / "canvas-toml").mkdir(parents=True)
    (wb / "skills" / "canvas-toml" / "SKILL.md").write_text("---\nname: canvas-toml\ndescription: rows\n---\n")
    monkeypatch.setattr(agent, "_workbench_plugin_dir", lambda: str(wb))
    monkeypatch.setattr(agent, "_skill_plugin_dir", lambda: "")
    (rd / "expert.json").write_text(json.dumps(SPEC))
    _cursor(agent, rd)
    assert "canvas-toml" not in _instructions(rd)  # a home is no canvas clone
    (rd / "expert.json").write_text(json.dumps(dict(SPEC, workbench_skills=True)))
    _cursor(agent, rd)
    body = _instructions(rd)
    assert str(wb / "skills" / "canvas-toml" / "SKILL.md") in body  # listed by path (D8)
    assert str(wb) in body.split("you may also read these directories: ")[1]


# ------------------------------------------------------------------ _start ---
class _HostProc:
    pid = 4242

    def __init__(self, seen):
        self.stdin = types.SimpleNamespace(write=lambda data: seen.update(raw=data), close=lambda: None)

    def wait(self, timeout=None):
        return 0


@pytest.fixture
def start(agent, tmp_path, monkeypatch):
    (tmp_path / "proj").mkdir()
    monkeypatch.setattr(agent.subprocess, "Popen", lambda cmd, **kw: _HostProc({}))
    monkeypatch.setattr(agent, "_backend_enabled", lambda b: True)

    def go(file, **kw):
        out = agent._start(file, "hello", kw.pop("session_id", ""), "", "", backend=kw.pop("backend", "claude"), **kw)
        return out, os.path.join(agent.RUNS, out["run_id"]) if "run_id" in out else ""
    return go


@pytest.fixture
def modules(monkeypatch, tmp_path):
    """Stand-ins for the server's experts modules, as agent.py reads them off `sys.modules`."""
    root = str(tmp_path / "ws" / "experts")
    os.makedirs(os.path.join(root, "canvas"))
    paths = types.ModuleType("paths")
    paths.root = lambda: root
    paths.is_inside_root = lambda p: os.path.abspath(p).startswith(root)
    store = types.ModuleType("store")
    store.all = lambda: [types.SimpleNamespace(name="Canvas", about="Fused canvases")]
    store.for_folder = lambda p: ["Canvas"] if p == str(tmp_path / "proj") else []
    tools = types.ModuleType("tools")
    tools.task_context = lambda p: {"app": "", "mine": []}
    launch = types.ModuleType("launch")
    launch.calls = []
    launch.spec = lambda key, file: launch.calls.append((key, file)) or dict(
        SPEC, kind=key.split(":")[1], home=file)
    for name, mod in (("paths", paths), ("store", store), ("tools", tools), ("launch", launch)):
        monkeypatch.setitem(sys.modules, "fused_render.experts." + name, mod)
    monkeypatch.setenv("FUSED_RENDER_EXPERTS", "1")
    return types.SimpleNamespace(root=root, home=os.path.join(root, "canvas"), launch=launch, store=store,
                                 tools=tools)


def test_flag_off_starts_record_nothing_and_refuse_expert_keys(agent, start, modules, monkeypatch, tmp_path):
    monkeypatch.setenv("FUSED_RENDER_EXPERTS", "0")
    out, run_dir = start(str(tmp_path / "proj"))
    assert "error" not in out
    assert not {"experts.on", "expert.json"} & set(os.listdir(run_dir))
    assert start(modules.home, expert="canvas:main")[0]["reason"] == "experts_disabled"
    assert "error" not in start(modules.home)[0]  # a home is an ordinary folder with the flag off


def test_a_task_records_the_root_and_its_folders_experts(agent, start, modules, tmp_path):
    _, run_dir = start(str(tmp_path / "proj"))
    assert json.load(open(os.path.join(run_dir, "experts.on"))) == {
        "root": modules.root, "all": [["Canvas", "Fused canvases"]], "here": ["Canvas"], "app": "", "mine": []}
    # No expert yet: the tools are there all the same, so a task can make the app's first one.
    modules.store.all = lambda: []
    modules.tools.task_context = lambda p: {"app": "/ws/local/budget", "mine": []}
    _, run_dir = start(str(tmp_path / "proj"))
    assert json.load(open(os.path.join(run_dir, "experts.on")))["all"] == []
    assert json.load(open(os.path.join(run_dir, "experts.on")))["app"] == "/ws/local/budget"
    modules.tools.task_context = lambda p: 1 / 0  # a failing look-up costs the app facts, never the tools
    _, run_dir = start(str(tmp_path / "proj"))
    assert json.load(open(os.path.join(run_dir, "experts.on")))["app"] == ''


def test_a_plain_start_in_a_home_is_refused(agent, start, modules):
    out, _ = start(modules.home)
    assert out == {"error": "This folder is an expert's home; open it from the Bots page.",
                   "reason": "expert_home"}


def test_main_chat_writes_its_spec(agent, start, modules):
    out, run_dir = start(modules.home, expert="canvas:main")
    assert modules.launch.calls == [("canvas:main", modules.home)]
    assert json.load(open(os.path.join(run_dir, "expert.json")))["kind"] == "main"
    assert not os.path.exists(os.path.join(run_dir, "experts.on"))


def test_an_expert_session_runs_on_the_expert_s_model_and_effort(agent, start, modules, monkeypatch):
    """The launch spec's `model`/`effort` (the expert's settings) replace the request's for every expert key
    (docs/experts.md §3): the page's pills never choose them. A spec without the pair (an older server) leaves
    the request's. A follow-up (`_send`) reads the pair again, through `launch.pinned`, so a settings change
    applies from the next message; without the module the spec's own pair stands."""
    launch = modules.launch
    seen = {}  # the spawn request the host reads off its stdin: its `model`/`effort` build the CLI's argv
    monkeypatch.setattr(agent.subprocess, "Popen", lambda cmd, **kw: _HostProc(seen))

    def pair():
        req = json.loads(seen["raw"])
        return req["model"], req["effort"]
    launch.spec = lambda key, file: dict(SPEC, kind=key.split(":")[1], key=key, model="sonnet", effort="medium")
    out = agent._start(modules.home, "hello", "", "opus", "max", backend="claude", expert="canvas:main")
    run_dir = os.path.join(agent.RUNS, out["run_id"])
    assert pair() == ("sonnet", "medium")
    launch.spec = lambda key, file: dict(SPEC, kind=key.split(":")[1])
    out = agent._start(modules.home, "hello", "", "opus", "max", backend="claude", expert="canvas:main")
    assert pair() == ("opus", "max")
    # A live follow-up: the pills say opus/max, the expert says sonnet/medium (unchanged: no set_model, no
    # respawn); then its settings move to opus/high, and the send respawns for the new effort.
    with open(os.path.join(run_dir, "host.json"), "w") as fh:
        json.dump({"pid": os.getpid(), "session_id": "s1", "file": modules.home, "mode": "auto", "model": "sonnet",
                   "effort": "medium", "read_dirs": [], "backend": "claude"}, fh)
    cancelled = []
    monkeypatch.setattr(agent, "_cancel", lambda run_id, **kw: cancelled.append(run_id))
    monkeypatch.setattr(agent, "_join_pending_stop", lambda run_dir, timeout=None: True)
    launch.pinned = lambda key: {"model": "sonnet", "effort": "medium"} if key == "canvas:main" else None
    assert agent._send(os.path.basename(run_dir), "more", model="opus", effort="max") == {"sent": True}
    rows = [json.load(open(os.path.join(run_dir, "inbox", n))) for n in sorted(os.listdir(os.path.join(run_dir, "inbox")))]
    assert [r["type"] for r in rows] == ["user", "user"] and cancelled == []  # the opening message, then this one
    launch.pinned = lambda key: {"model": "opus", "effort": "high"}
    assert agent._send(os.path.basename(run_dir), "more", model="sonnet", effort="medium") == {"respawn": True}
    assert cancelled == [os.path.basename(run_dir)]
    # A pin cleared to "" (the agent's own default) is a level too: a host on medium respawns for it.
    launch.pinned = lambda key: {"model": "sonnet", "effort": ""}
    assert agent._send(os.path.basename(run_dir), "more", model="sonnet", effort="medium") == {"respawn": True}
    assert len(cancelled) == 2


def test_a_expert_breakout_is_not_research_only(agent, start, modules):
    out, run_dir = start(modules.home, expert="canvas:breakout", breakout=True)
    assert "error" not in out, out
    meta = json.load(open(os.path.join(run_dir, "meta.json")))
    assert "breakout" not in meta
    assert json.load(open(os.path.join(run_dir, "expert.json")))["kind"] == "breakout"
    # still a fresh breakout: no resume of an unrecorded session
    assert start(modules.home, expert="canvas:breakout", breakout=True,
                 session_id="s1")[0]["reason"] == "breakout_fresh_only"


def test_launch_refusals_pass_through(agent, start, modules):
    modules.launch.spec = lambda key, file: {"error": "That expert no longer exists", "reason": "no_expert"}
    assert start(modules.home, expert="gone:main")[0] == {"error": "That expert no longer exists",
                                                             "reason": "no_expert"}


def test_breakout_is_on_with_experts(agent, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_EXPERTS", "1")
    assert agent._breakout_pref()
    monkeypatch.setenv("FUSED_RENDER_EXPERTS", "0")
    assert not agent._breakout_pref()


def test_main_passes_main_and_breakout_keys_but_never_an_update(agent, monkeypatch):
    seen = []
    monkeypatch.setattr(agent, "_start", lambda *a, **kw: seen.append(kw["expert"]) or {})
    for key in ("canvas:main", "canvas:breakout", "canvas:update"):
        agent.main(action="start", file="/x", message="m", expert=key)
    assert seen == ["canvas:main", "canvas:breakout", ""]


def test_status_line_names_the_expert(agent):
    assert agent._tool_detail("mcp__fused_render__expert_note", {"expert": "Canvas"}) == "Canvas"
    assert agent._tool_detail("mcp__fused_render__expert_pull", {}) == ""
    assert agent._tool_detail("mcp__other__x", {"expert": "Canvas"}) == ""


@pytest.mark.parametrize("theirs, commits", [(True, 0), (False, 1), (ValueError("git"), 1)])
def test_a_turn_end_commits_the_task_unless_the_experts_took_it(agent, monkeypatch, theirs, commits):
    """A failure in the experts' turn-end work never costs a turn its own commit."""
    run_dir = os.path.join(agent.RUNS, "run-1")
    os.makedirs(run_dir)
    with open(os.path.join(run_dir, "meta.json"), "w") as fh:
        json.dump({"file": "/f", "message": "m", "backend": "claude"}, fh)
    with open(os.path.join(run_dir, "out.jsonl"), "w") as fh:
        fh.write(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": "ok"}) + "\n")
    history = types.ModuleType("history")

    def turn_ended(target, session_id):
        if isinstance(theirs, Exception):
            raise theirs
        return theirs

    history.turn_ended = turn_ended
    monkeypatch.setitem(sys.modules, "fused_render.experts.history", history)
    calls = []
    monkeypatch.setattr(agent, "_commit_turn", lambda *a: calls.append(a))
    assert agent._poll("run-1")["done"] and len(calls) == commits


def test_an_expert_starts_on_claude_copilot_or_cursor_and_nowhere_else(agent, start, modules, tmp_path):
    _, run_dir = start(str(tmp_path / "proj"), backend="copilot")
    assert os.path.exists(os.path.join(run_dir, "experts.on"))  # a Copilot task gets the tools too
    out, run_dir = start(modules.home, expert="canvas:main", backend="copilot")
    assert "error" not in out, out
    assert json.load(open(os.path.join(run_dir, "meta.json")))["backend"] == "copilot"
    assert json.load(open(os.path.join(run_dir, "expert.json")))["kind"] == "main"
    assert "expert_services" in _mcp(pathlib.Path(run_dir))
    # Its breakout too: not research-only, not Claude-only (the plain breakout stays Claude's).
    out, _ = start(modules.home, expert="canvas:breakout", backend="copilot", breakout=True)
    assert "error" not in out, out
    assert start(modules.home, breakout=True, backend="copilot")[0]["reason"] == "unsupported"
    # Cursor the same way.
    _, run_dir = start(str(tmp_path / "proj"), backend="cursor")
    assert os.path.exists(os.path.join(run_dir, "experts.on"))
    out, run_dir = start(modules.home, expert="canvas:main", backend="cursor")
    assert "error" not in out, out
    assert json.load(open(os.path.join(run_dir, "meta.json")))["backend"] == "cursor"
    assert "expert_services" in _mcp(pathlib.Path(run_dir))
    out, _ = start(modules.home, expert="canvas:breakout", backend="cursor", breakout=True)
    assert "error" not in out, out
    assert start(modules.home, breakout=True, backend="cursor")[0]["reason"] == "unsupported"
    out, _ = start(modules.home, expert="canvas:main", backend="gemini")
    assert out["reason"] == "unsupported" and "Claude, Copilot or Cursor" in out["error"]
