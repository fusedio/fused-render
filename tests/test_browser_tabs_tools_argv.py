"""agent.py's browser-tab seams in `_claude_argv`: the switch on our server, the pre-allowance, and the run id an
expert's `expert_browser` server is told. The `claude` CLI is never run."""
import importlib.util
import json
import os

import pytest

AGENT = os.path.join("fused_render", "claude_agent", "agent.py")
ORIGIN = "http://127.0.0.1:4321"


@pytest.fixture
def agent(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("browser_argv_agent", AGENT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.RUNS = str(tmp_path / "runs")
    monkeypatch.setattr(mod, "_claude_bin", lambda: "/bin/claude")
    monkeypatch.setattr(mod, "_origin", lambda: ORIGIN)
    monkeypatch.setattr(mod, "_browser_tabs_pref", lambda: True)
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


def _allowed(argv):
    return argv[argv.index("--allowed-tools") + 1].split(",")


def _mcp(rd):
    return json.loads((rd / "mcp.json").read_text())["mcpServers"]


def test_a_task_gets_the_switch_the_secret_and_the_pre_allowance(agent, rd):
    argv = _argv(agent, rd)
    env = _mcp(rd)["fused_render"]["env"]
    assert env["FUSED_RENDER_BROWSER_ORIGIN"] == ORIGIN
    assert env["FUSED_RENDER_BROWSER_TOKEN"] == json.loads((rd / "browser.json").read_text())["token"]
    assert [t for t in _allowed(argv) if "browser_" in t] == [f"mcp__fused_render__{t}" for t in agent.BROWSER_TOOLS]


@pytest.mark.parametrize("kw", [{"breakout": True}, {}])
def test_off_or_a_breakout_gets_none_of_it(agent, rd, monkeypatch, kw):
    if not kw:
        monkeypatch.setattr(agent, "_browser_tabs_pref", lambda: False)
    argv = _argv(agent, rd, **kw)
    assert "browser_" not in json.dumps(argv) and "BROWSER" not in (rd / "mcp.json").read_text()
    assert not (rd / "browser.json").exists()


def test_an_expert_s_browser_server_is_told_its_run_on_claude(agent, rd):
    spec = {"kind": "main", "key": "e1:main", "append": "x", "policy_env": {},
            "mcp_servers": {"expert_services": {"command": "py", "args": ["botmcp.py"], "env": {"PYTHONUTF8": "1"}},
                            "expert_browser": {"command": "py", "args": ["botmcp.py"], "env": {"PYTHONUTF8": "1"}}}}
    (rd / "expert.json").write_text(json.dumps(spec))
    argv = _argv(agent, rd, file="/w/experts/canvas")
    servers = _mcp(rd)
    assert servers["expert_browser"]["env"] == {"PYTHONUTF8": "1", "FUSED_RENDER_RUN_ID": os.path.basename(rd)}
    assert servers["expert_services"]["env"] == {"PYTHONUTF8": "1"}  # the others as they were
    # The expert's own session drives tabs through expert_browser, never through our server.
    assert "BROWSER" not in json.dumps(servers["fused_render"]["env"])
    assert not [t for t in _allowed(argv) if "browser_" in t]
