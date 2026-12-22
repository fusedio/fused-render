"""The call breakout's launch (SPEC BT-34, D1793, D1798): a normal chat's
knowledge, look-only reach, refused writes, a warm process per listening tab.

Synchronous and silent: no CLI, no model, no network. The compound-command
and redirect behaviour of the CLI was MEASURED once against a stand-in
model endpoint (see browser_call_breakout's docstring); these tests pin the
rules that measurement relies on.
"""
import json
import os

import pytest

from fused_render import browser_call_breakout as bk


def _argv(tmp_path, servers=(), folders=None):
    ws = tmp_path / "ws"
    (ws / "browser" / "Work" / "calls").mkdir(parents=True)
    (ws / "browser" / "Work" / "Downloads").mkdir()
    (ws / "browser" / ".calls-ended.json").write_text("{}")
    chats = tmp_path / "chats"
    chats.mkdir()
    repo = tmp_path / "repo"
    repo.mkdir()
    folders = [str(repo)] if folders is None else folders
    return bk.build_argv("/bin/claude", roots=[str(ws), str(chats)] + folders, folders=folders, workspace=str(ws),
                         model="claude-x", session="sid-1", resume=False, mcp_config="/x/mcp.json",
                         servers=servers, system="SYS"), ws, repo


def _between(argv, a, b):
    return argv[argv.index(a) + 1:argv.index(b)]


def test_the_argv_is_look_only_never_asks_and_loads_no_settings(tmp_path):
    argv, ws, repo = _argv(tmp_path)
    assert argv[argv.index("--session-id") + 1] == "sid-1" and "--resume" not in argv
    assert "--setting-sources=" in argv and "--strict-mcp-config" in argv
    assert argv[argv.index("--mcp-config") + 1] == "/x/mcp.json"
    assert argv[argv.index("--permission-mode") + 1] == "dontAsk"
    assert argv[argv.index("--tools") + 1] == "Read,Grep,Glob,Bash,WebSearch,WebFetch"
    assert json.loads(argv[argv.index("--settings") + 1]) == {"disableAllHooks": True}
    assert argv[argv.index("--append-system-prompt") + 1] == "SYS" and "--system-prompt" not in argv
    assert argv[argv.index("--effort") + 1] == "low" and argv[argv.index("--model") + 1] == "claude-x"
    adds = [argv[i + 1] for i, a in enumerate(argv) if a == "--add-dir"]
    assert str(repo) in adds and str(ws) in adds
    for bad in ("bypassPermissions", "acceptEdits", "--dangerously-skip-permissions"):
        assert bad not in argv


def test_the_allow_list_is_exactly_reads_gh_git_web_and_the_apps_read_tools(tmp_path):
    argv, ws, repo = _argv(tmp_path, servers=("linear",))
    allowed = _between(argv, "--allowedTools", "--disallowedTools")
    assert "WebSearch" in allowed and "WebFetch" in allowed
    assert "Bash(gh pr list:*)" in allowed and "Bash(gh api:*)" in allowed
    assert f"Bash(git -C {repo} log:*)" in allowed and "Bash(git branch -a)" in allowed
    assert "mcp__fused_render__browser_read" in allowed and "mcp__fused_render__calls_list" in allowed
    assert "mcp__linear__get*" in allowed and "mcp__linear__*_list_*" in allowed
    for rule in allowed:
        assert not rule.startswith(("Edit", "Write", "MultiEdit", "NotebookEdit", "Agent", "Task")), rule
        assert rule not in ("Bash", "Bash(*)", "Read", "mcp__fused_render"), rule
        if rule.startswith("Bash("):
            assert rule.startswith(("Bash(gh ", "Bash(git ")), rule
            assert " commit" not in rule.replace("search commits", "") and "push" not in rule and "grep" not in rule, rule
        if rule.startswith("mcp__fused_render__"):
            assert rule.split("__")[2] in bk.APP_READ_TOOLS
    # git branch / remote only EXACT (with arguments they create or delete)
    assert not any(r.startswith("Bash(git branch") and r.endswith(":*)") for r in allowed)
    assert not any("query" in r for r in allowed)


def test_writes_and_writing_flags_are_denied_by_name(tmp_path):
    argv, ws, _repo = _argv(tmp_path)
    denied = _between(argv, "--disallowedTools", "--permission-mode")
    for tool in ("Edit", "Write", "MultiEdit", "NotebookEdit", "Agent", "Task", "Skill", "TodoWrite"):
        assert tool in denied
    for rule in ("Bash(git * --output*)", "Bash(git * --no-index*)", "Bash(gh api *-X*)", "Bash(gh api *-f*)",
                 "Bash(gh api *--input*)", "Bash(gh api *--method*)", "Bash(gh * --web*)"):
        assert rule in denied


def test_the_browser_profiles_data_is_refused_but_their_calls_folders_are_not(tmp_path):
    _argv_, ws, _repo = _argv(tmp_path)
    rules = bk.browser_denies(str(ws))
    work = os.path.realpath(ws / "browser" / "Work")
    assert f"Read(/{work}/Downloads/**)" in rules and f"Grep(/{work}/Downloads)" in rules
    assert not any("/calls" in r for r in rules)
    assert any(r.endswith(".calls-ended.json)") for r in rules)
    # No browser folder yet: the whole of it is refused.
    empty = tmp_path / "empty"
    empty.mkdir()
    assert bk.browser_denies(str(empty))[0].endswith("/browser)")


@pytest.mark.parametrize("name,ok", [
    ("mcp__fused_render__browser_read", True), ("mcp__fused_render__browser_find", True),
    ("mcp__fused_render__browser_transcript", True), ("mcp__fused_render__calls_list", True),
    ("mcp__fused_render__browser_click", False), ("mcp__fused_render__browser_type", False),
    ("mcp__fused_render__browser_open", False), ("mcp__fused_render__browser_listen", False),
    ("mcp__fused_render__terminal_send", False), ("mcp__fused_render__request_secret", False),
    ("mcp__linear__get_issue", True), ("mcp__linear__list_projects", True), ("mcp__slack__slack_search_messages", True),
    ("mcp__slack__slack_get_channel", True), ("mcp__linear__create_issue", False), ("mcp__linear__update_issue", False),
    ("mcp__db__query", False), ("mcp__notion__delete_page", False), ("mcp__gh__search_code", True),
    ("Bash", False), ("Write", False),
])
def test_the_mcp_read_verb_rule(name, ok):
    assert bk.is_read_tool(name) is ok


def test_connected_rules_pin_each_server_and_skip_odd_names():
    rules = bk.connected_rules(["linear", "fused_render", "bad name", "a/b"])
    assert rules and all(r.startswith("mcp__linear__") for r in rules)


def test_recent_folders_skip_home_breakouts_and_private_corners(tmp_path):
    home = tmp_path / "home"
    chats = tmp_path / "projects"
    repo, other, brk = tmp_path / "repo", tmp_path / "other", tmp_path / "brk" / "v1"
    for d in (home / ".ssh", repo, other, brk):
        d.mkdir(parents=True)

    def chat(name, cwd, t):
        d = chats / name
        d.mkdir(parents=True, exist_ok=True)
        f = d / "s.jsonl"
        f.write_text(json.dumps({"type": "user", "cwd": str(cwd)}) + "\n")
        os.utime(d, (t, t))
        os.utime(f, (t, t))

    chat("a", repo, 100)
    chat("b", home, 200)
    chat("c", home / ".ssh", 300)
    chat("d", brk, 400)
    chat("e", other, 50)
    got = bk.recent_folders(str(chats), skip=[str(tmp_path / "brk")], home=str(home), first=str(other))
    assert got == [str(other), str(repo)]


def test_instructions_and_memory_are_handed_in_capped(tmp_path):
    claude = tmp_path / ".claude"
    claude.mkdir()
    (claude / "CLAUDE.md").write_text("Short points only.")
    ws = tmp_path / "Fused"
    ws.mkdir()
    (ws / "AGENTS.md").write_text("Workspace rules.")
    chats = tmp_path / "projects"
    mem = chats / bk.project_key(str(ws)) / "memory"
    mem.mkdir(parents=True)
    (mem / "MEMORY.md").write_text("FD = feature design doc\n" + "x" * 9000)
    text = bk.instructions(str(claude), str(chats), [str(ws)])
    assert "Short points only." in text and "Workspace rules." in text and "FD = feature design doc" in text
    assert "(cut)" in text and len(text) < 13000


def test_the_system_text_carries_the_breakout_note_and_app_paragraphs():
    class Agent:
        def _calls_note(self, sid=""):
            return " CALLS: transcripts in /x."

        def _browser_note(self):
            return " BROWSER: use the tab."

    text = bk.system_text(Agent(), "", "", [], trailer="TRAILER")
    assert text.startswith(" THIS IS A CALL BREAKOUT") and "CALLS:" in text and "BROWSER:" in text
    assert "only browser_read" in text and "TRAILER" in text and "NO ANSWER\"" in text


def test_user_mcp_servers_come_from_the_claude_config(tmp_path):
    cfg = tmp_path / ".claude.json"
    cfg.write_text(json.dumps({"mcpServers": {"linear": {"command": "x"}, "fused_render": {"command": "y"}},
                               "projects": {"/ws": {"mcpServers": {"pg": {"command": "z"}}}}}))
    assert set(bk.user_mcp_servers("", "/ws", str(cfg))) == {"linear", "pg"}
    assert bk.user_mcp_servers("", "", str(tmp_path / "none.json")) == {}


@pytest.mark.parametrize("name,inp,words", [
    ("Bash", {"command": "gh search prs --author me"}, "Searching GitHub…"),
    ("Bash", {"command": "git -C /r log -5"}, "Reading the repo's history…"),
    ("Grep", {"path": "/Users/a/.claude/projects"}, "Searching past chats…"),
    ("Read", {"file_path": "/Users/a/.claude/projects/-x/memory/MEMORY.md"}, "Reading your notes…"),
    ("Read", {"file_path": "/ws/notes.md"}, "Reading your files…"),
    ("Grep", {"path": "/code/repo"}, "Reading the repo…"),
    ("WebSearch", {}, "Searching the web…"),
    ("mcp__fused_render__browser_transcript", {}, "Checking this call's transcript…"),
    ("mcp__fused_render__browser_read", {}, "Reading the open page…"),
    ("mcp__linear__get_issue", {}, "Asking linear…"),
])
def test_the_status_names_the_real_source(name, inp, words):
    assert bk.tool_words(name, inp, "/ws") == words


def test_not_found_says_where_it_looked():
    assert bk.tried_line(["Reading the repo…", "Searching GitHub…", "Searching GitHub…"]) == \
        "Looked in the repo and GitHub: nothing"
    assert bk.tried_line([]) == "Found nothing"


# ---- prewarm -----------------------------------------------------------------------------------


class _Proc:
    def __init__(self):
        self.dead = False

    def poll(self):
        return 0 if self.dead else None


def _pool(clock=None):
    made, stopped, spawned = [], [], []
    state = {"on": True}

    def start(vid):
        w = bk.Warm(_Proc(), f"s{len(made)}", object(), (clock or (lambda: 0.0))())
        made.append((vid, w))
        return w

    pool = bk.Prewarm(start=start, stop=stopped.append, clock=clock or (lambda: 0.0), spawn=spawned.append,
                      on=lambda: state["on"])

    def run():
        while spawned:
            spawned.pop(0)()
    return pool, made, stopped, run, state


def test_prewarm_spawns_once_per_tab_is_used_and_replaced():
    pool, made, stopped, run, _ = _pool()
    pool.ensure("v1")
    pool.ensure("v1")
    run()
    assert len(made) == 1 and pool.count() == 1
    w = pool.take("v1")
    assert w is made[0][1]
    run()
    assert len(made) == 2 and pool.count() == 1     # replaced behind it
    assert stopped == []


def test_prewarm_cleans_up_on_listening_end_and_prefs_off():
    pool, made, stopped, run, state = _pool()
    pool.ensure("v1")
    pool.ensure("v2")
    run()
    pool.drop("v1")
    assert [w.session for w in stopped] == ["s0"] and pool.take("v1") is None
    pool.drop_all()
    assert pool.count() == 0 and len(stopped) == 2
    state["on"] = False
    pool.ensure("v3")
    run()
    assert len(made) == 2


def test_a_dead_or_old_warm_process_is_never_used():
    t = {"now": 0.0}
    pool, made, stopped, run, _ = _pool(clock=lambda: t["now"])
    pool.ensure("v1")
    run()
    made[0][1].proc.dead = True
    assert pool.take("v1") is None and stopped == [made[0][1]]
    run()
    t["now"] += bk.WARM_MAX_AGE_S + 1
    assert pool.take("v1") is None


def test_a_warm_process_started_after_its_tab_ended_is_stopped():
    pool, made, stopped, run, _ = _pool()
    pool.ensure("v1")
    pool.drop("v1")
    run()
    assert len(made) == 1 and stopped == [made[0][1]] and pool.count() == 0


def test_voice_signatures_are_never_readable(tmp_path):
    """`<profile>/calls/voices.json` (biometric) is denied to every reading
    tool, by pattern and by path, and the shell's content readers are
    refused outright: the CLI path-checks them only by their literal
    arguments, so `rg x <dir>` and `cat dir/*.json` reached it (measured)."""
    argv, ws, _repo = _argv(tmp_path)
    denied = _between(argv, "--disallowedTools", "--permission-mode")
    voices = os.path.realpath(ws / "browser" / "Work" / "calls" / "voices.json")
    for t in ("Read", "Grep", "Glob"):
        assert f"{t}(**/calls/voices.json)" in denied and f"{t}(/{voices})" in denied
    for c in ("cat", "head", "tail", "rg", "grep", "find", "jq", "awk", "sed", "xargs"):
        assert f"Bash({c}:*)" in denied
    allowed = _between(argv, "--allowedTools", "--disallowedTools")
    assert not any(r.startswith(tuple(f"Bash({c} " for c in bk.SHELL_READERS)) for r in allowed)
    assert not any(f"{c}:" in r for r in allowed for c in ("Bash(cat", "Bash(rg", "Bash(grep"))
    assert bk.is_voices_file(str(ws / "browser" / "Work" / "calls" / "voices.json"))
    assert not bk.is_voices_file(str(ws / "browser" / "Work" / "calls" / "t.md"))
    assert "never cat/grep/rg in the shell" in bk.BREAKOUT_NOTE
