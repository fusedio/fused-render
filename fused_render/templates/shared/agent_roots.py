"""Where each agent backend keeps its transcripts and its live-session registry,
and how a session id is traced back to the backend that owns it.

Six backends drive Tasks and Sessions: Claude Code (`claude`), GitHub
Copilot CLI (`copilot`), OpenAI Codex CLI (`codex`), Google Gemini CLI
(`gemini`), OpenCode (`opencode`) and Cursor CLI (`cursor`). Claude Code writes its own transcript to
`~/.claude/projects/<munge(cwd)>/<sid>.jsonl` and its own live registry to
`~/.claude/sessions/<pid>.json`. The other five write nothing fused can
read in place (Copilot's `events.jsonl` holds finals only; Codex's rollout
files under `CODEX_HOME` and Gemini's chat files under `~/.gemini/tmp` are
their own resume formats; OpenCode keeps one SQLite store; Cursor keeps its
chats as blob stores under `~/.cursor/chats`), so fused's hosts
(`claude_agent/copilot_host.py`, `claude_agent/codex_host.py`,
`claude_agent/gemini_host.py`, `claude_agent/opencode_host.py`,
`claude_agent/cursor_host.py`) write the
SAME two shapes under a root fused owns, one per backend:

    <home>/copilot/projects/<munge(cwd)>/<sid>.jsonl
    <home>/copilot/sessions/<pid>.json
    <home>/codex/projects/<munge(cwd)>/<sid>.jsonl
    <home>/codex/sessions/<pid>.json
    <home>/gemini/projects/<munge(cwd)>/<sid>.jsonl
    <home>/gemini/sessions/<pid>.json
    <home>/opencode/projects/<munge(cwd)>/<sid>.jsonl
    <home>/opencode/sessions/<pid>.json
    <home>/cursor/projects/<munge(cwd)>/<sid>.jsonl
    <home>/cursor/sessions/<pid>.json

Same bucket layout, same munge rule, same row fields the tasks readers parse
— so every reader that used to open ONE projects dir opens the list this
module returns and otherwise does not change. The root a transcript sits
under is the authority on which backend owns the session: every kind of id
is uuid-shaped (fused mints Claude's with --session-id; Copilot and Gemini
mint their own in ACP's session/new; Codex mints its own uuid7 thread id in
thread/start; OpenCode mints a `ses_<id>` in session/new; Cursor mints a
uuid4 in session/new), so nothing about
the id itself says which one it is.

Stdlib only, never imports `fused_render` (this file is loaded BY PATH from
`claude_agent/agent.py`, the two session hosts and the test suite, in
processes where the package is not importable — see the shared-utility
rules in `.claude/skills/adding-a-shared-template-utility`). The one fact it
needs from the app, the home dir, comes through the `appenv` sibling, loaded
by file location rather than by name so a user's own `appenv.py` cannot
shadow it.
"""
from __future__ import annotations

import glob
import importlib.util
import os
import re

BACKENDS = ("claude", "copilot", "codex", "gemini", "opencode", "cursor")
DEFAULT_BACKEND = "claude"


def _load_sibling_appenv():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "appenv.py")
    spec = importlib.util.spec_from_file_location("_agent_roots_appenv", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_appenv = _load_sibling_appenv()


def claude_dir() -> str:
    """Claude Code's own data dir — the SAME one the CLI uses, so
    CLAUDE_CONFIG_DIR wins where the user set it."""
    return os.path.expanduser(os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude")


def copilot_dir() -> str:
    """fused's own root for Copilot sessions. Under the UNNESTED home
    (`FUSED_RENDER_HOME` or `~/.fused-render`), not the branch-resolved one:
    a transcript is the user's conversation and must not vanish when the app
    is run from a different branch, exactly as `~/.claude` does not."""
    home = os.environ.get("FUSED_RENDER_HOME") or os.path.expanduser("~/.fused-render")
    return os.path.join(home, "copilot")


def codex_dir() -> str:
    """fused's own root for Codex sessions — `copilot_dir()`'s twin, under
    the same UNNESTED home for the same reason. NOT Codex's own `CODEX_HOME`
    (`~/.codex`): that holds Codex's credential, config and rollout files,
    which fused never writes and reads only to erase a session (D15)."""
    home = os.environ.get("FUSED_RENDER_HOME") or os.path.expanduser("~/.fused-render")
    return os.path.join(home, "codex")


_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def codex_thread(session_id: str) -> str:
    """Codex's own id for the thread of a session: the session's id, unless
    the host had to start the thread again before any turn ran on it
    (codex_host `_match_grant`), which mints another. Anything but a whole
    UUID on file reads as the session's own: the answer names files to erase
    and an argument of `codex resume`."""
    if not session_id or os.path.basename(session_id) != session_id or session_id in (".", ".."):
        return session_id
    try:
        with open(os.path.join(codex_dir(), "threads", session_id), encoding="utf-8") as fh:
            thread = fh.read(200).strip()
        return thread if _UUID.fullmatch(thread) else session_id
    except (OSError, ValueError):
        return session_id


def codex_cli_home() -> str:
    """Codex CLI's OWN home: `CODEX_HOME`, else `~/.codex` — the rule
    `codex_health.config_dir` applies, for a reader that cannot import the
    package (agent.py asks whether the cached health snapshot was measured
    under this credential store, invariant 16)."""
    return os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex")


def gemini_dir() -> str:
    """fused's own root for Gemini sessions — the third twin of
    `copilot_dir()`, under the same UNNESTED home. NOT Gemini CLI's own
    `~/.gemini` (`GEMINI_CLI_HOME` moves it): that holds its credential,
    settings and chat files, which fused never writes and reads only to erase
    a session (docs/GEMINI_BACKEND.md D15)."""
    home = os.environ.get("FUSED_RENDER_HOME") or os.path.expanduser("~/.fused-render")
    return os.path.join(home, "gemini")


def opencode_dir() -> str:
    """fused's own root for OpenCode sessions — the fourth twin of
    `copilot_dir()`, under the same UNNESTED home. NOT OpenCode's own config
    dir (`~/.config/opencode`, `OPENCODE_CONFIG_DIR` moves it) nor its SQLite
    store: fused never writes either and never reads them, even to erase a
    session (docs/OPENCODE_BACKEND.md D15)."""
    home = os.environ.get("FUSED_RENDER_HOME") or os.path.expanduser("~/.fused-render")
    return os.path.join(home, "opencode")


def cursor_dir() -> str:
    """fused's own root for Cursor CLI sessions — the fifth twin of
    `copilot_dir()`, under the same UNNESTED home. NOT Cursor's own
    `~/.cursor` (its credential, `cli-config.json` and chat stores live
    there): fused never writes it and never reads it, even to erase a
    session (docs/CURSOR_BACKEND.md D15)."""
    home = os.environ.get("FUSED_RENDER_HOME") or os.path.expanduser("~/.fused-render")
    return os.path.join(home, "cursor")


def base_dir(backend: str) -> str:
    if backend == "copilot":
        return copilot_dir()
    if backend == "codex":
        return codex_dir()
    if backend == "gemini":
        return gemini_dir()
    if backend == "opencode":
        return opencode_dir()
    if backend == "cursor":
        return cursor_dir()
    return claude_dir()


def projects_dir(backend: str) -> str:
    return os.path.join(base_dir(backend), "projects")


def sessions_dir(backend: str) -> str:
    return os.path.join(base_dir(backend), "sessions")


def transcript_roots() -> list[tuple[str, str]]:
    """`[(backend, projects_dir), ...]` in BACKENDS order. Always all six — a
    disabled backend's old transcripts still belong in the task list (read-
    only); the prefs gate is at the spawn sites, not here."""
    return [(b, projects_dir(b)) for b in BACKENDS]


def registry_roots() -> list[tuple[str, str]]:
    return [(b, sessions_dir(b)) for b in BACKENDS]


def munge(path: str) -> str:
    """A cwd's bucket name under a projects dir: every non-alphanumeric char
    becomes '-' (Claude Code's own rule, which the Copilot and Codex roots
    copy so the tasks index's `_decode_project_dir` keeps working)."""
    return re.sub(r"[^A-Za-z0-9]", "-", os.path.abspath(path))


def backend_for_transcript(path: str) -> str:
    """Which backend's root `path` sits under; `claude` when under neither
    (a monkeypatched test root, or a path handed in from elsewhere)."""
    real = os.path.realpath(path)
    for backend, root in transcript_roots():
        r = os.path.realpath(root)
        if real == r or real.startswith(r + os.sep):
            return backend
    return DEFAULT_BACKEND


def find_transcript(session_id: str, workdir: str | None = None) -> tuple[str, str] | None:
    """`(backend, path)` of the transcript for `session_id`, or None.

    With `workdir`, the exact bucket is tried first under every root (cheap,
    and the common case); then a glob across every root's buckets, which is
    what `session_liveness.transcript_path` did for one root. The caller is
    responsible for `session_id` being a safe id (no separators)."""
    if workdir:
        m = munge(workdir)
        for backend, root in transcript_roots():
            p = os.path.join(root, m, session_id + ".jsonl")
            if os.path.isfile(p):
                return backend, p
    for backend, root in transcript_roots():
        hits = glob.glob(os.path.join(root, "*", session_id + ".jsonl"))
        if hits:
            return backend, max(hits, key=os.path.getmtime)
    return None


def backend_for_session(session_id: str, workdir: str | None = None,
                        hint: str | None = None) -> str:
    """The backend that owns `session_id`. `hint` is a recorded value (the
    session-settings record, a scheduler entry, a run dir's meta.json) and
    wins when it names a known backend; the transcript root is the fallback
    for a session that has a transcript but no record; `claude` otherwise
    (every pre-existing session is a Claude session)."""
    if hint in BACKENDS:
        return hint
    found = find_transcript(session_id, workdir)
    if found:
        return found[0]
    return DEFAULT_BACKEND
