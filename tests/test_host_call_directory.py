"""A shell call that carries its own folder reaches the permission policy with it."""
import importlib.util
import os

import pytest

HOSTS = os.path.join("fused_render", "claude_agent")


def _host(name):
    spec = importlib.util.spec_from_file_location("hcd_" + name, os.path.join(HOSTS, name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.mark.parametrize("host", ["opencode_host", "cursor_host", "copilot_host", "gemini_host"])
@pytest.mark.parametrize("key", ["cwd", "workdir", "workingDirectory", "working_directory", "dir_path"])
def test_acp_shell_call_forwards_its_folder(host, key):
    name, inp = _host(host)._map_tool("execute", "ls", {"command": "ls", key: "/work/sub"})[:2]
    assert name == "Bash" and inp["_cwd"] == "/work/sub"


@pytest.mark.parametrize("host", ["opencode_host", "cursor_host", "copilot_host", "gemini_host"])
def test_acp_shell_call_without_a_folder_has_none(host):
    inp = _host(host)._map_tool("execute", "ls", {"command": "ls"})[1]
    assert "_cwd" not in inp


def test_codex_command_carries_its_folder():
    codex = _host("codex_host")
    item = {"type": "commandExecution", "id": "1", "command": "ls", "cwd": "/work/sub"}
    assert codex._map_item(item, "/work")[1]["_cwd"] == "/work/sub"
    item.pop("cwd")
    assert "_cwd" not in codex._map_item(item, "/work")[1]
