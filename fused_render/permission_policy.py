"""The "Ask when risky" decision: should this call get a card, or go through? (D1804)

One function, `decide(tool, tool_input, cwd=...)`, shared by the Claude
approval server and every other backend's host, so the mode means the same
thing everywhere. Stdlib only, no `fused_render` imports (it is loaded by path
from processes that cannot see the package); `permission_risk` is loaded the
same way, from the sibling file.

Order, first match wins:

1. HARD ASK rules (`hard_ask`): deterministic, override any score. Small and
   readable on purpose; add to `_HARD_COMMAND_RULES` / `_SECRET_RE`.
2. SAFE list (`is_safe`): deterministic, no model. Read tools, edits inside the
   working directory, and a handful of read-only shell commands written in a
   shape that cannot chain a second command.
3. The severity-only model read (`permission_risk.severity`) against the
   threshold. Anything it cannot answer is "ask": this never fails open.

Tools are named the way Claude names them (`Bash` with `command`, `Edit`/`Write`
with `file_path`, `Read`/`Grep`/`Glob`). A backend with other names maps onto
these before calling (see `shell_call`, `edit_call`).
"""

from __future__ import annotations

import json
import os
import re
import shlex
import time

#: Highest severity let through without a card. "medium" means low + medium.
THRESHOLDS = ("low", "medium")
DEFAULT_THRESHOLD = "medium"
_RANK = {"low": 0, "medium": 1, "high": 2}

#: Tools that only read, whatever their input.
READ_TOOLS = frozenset({"Read", "Grep", "Glob", "LS", "NotebookRead"})
#: Tools that write one file, and the input key naming it.
EDIT_TOOLS = {"Edit": "file_path", "Write": "file_path", "MultiEdit": "file_path",
              "NotebookEdit": "notebook_path"}
_PATH_KEYS = ("file_path", "notebook_path", "path")

# --- 1. hard always-ask rules ------------------------------------------------
# Matched against the WHOLE command text, so a risky word anywhere (in a chain,
# a subshell, a pipe) asks. Over-matching only costs a card.
_HARD_COMMAND_RULES = (
    ("sudo", re.compile(r"(?:^|[\s;&|(`])(?:sudo|doas)(?:\s|$)")),
    ("recursive delete", re.compile(
        r"(?:^|[\s;&|(`])rm\s+(?:[^;&|]*\s)?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?:\s|$)")),
    ("force push", re.compile(
        r"\bgit\s+(?:[^;&|]*\s)?push\b[^;&|]*\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force\S*|\+\S+)(?:\s|$)")),
    ("hard reset", re.compile(r"\bgit\s+(?:[^;&|]*\s)?reset\b[^;&|]*--hard\b")),
    ("pipe to shell", re.compile(
        r"\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:env\s+)?(?:ba|z|da|k)?sh\b")),
    ("recursive chmod/chown", re.compile(
        r"(?:^|[\s;&|(`])(?:chmod|chown|chgrp)\s+(?:[^;&|]*\s)?(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)(?:\s|$)")),
    ("disk tool", re.compile(r"(?:^|[\s;&|(`])(?:dd|mkfs(?:\.\w+)?|fdisk|parted|wipefs|shred)(?:\s|$)")),
)
# Paths and names that hold credentials. Matched against shell text and file paths.
_SECRET_RE = re.compile(
    # a name can follow whitespace, a slash, `@` (curl -d @.env), `=`, `:`, a quote or a bracket
    r"(?<![\w.-])\.env(?:\.[\w.-]*)?(?![\w-])|(?<![\w.-])\.envrc\b"
    r"|\.ssh\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|\.pem\b|\.p12\b|\.pfx\b|\.keystore\b"
    r"|\.aws\b|\.kube/config|\.config/gcloud|\.gnupg\b|\.netrc\b|\.npmrc\b|\.pypirc\b|\.pgpass\b"
    r"|\.git-credentials\b|\.docker/config\.json|\.config/gh/hosts\.yml"
    r"|credentials?(?:\.\w+)?(?=$|[/\s'\"])|\bsecrets?\.(?:json|ya?ml|toml|env)\b"
    r"|\.[\w-]*_history\b"
    # browser profiles: cookies, saved logins
    r"|\.mozilla\b|\.config/(?:google-chrome|chromium|BraveSoftware|microsoft-edge|vivaldi)"
    r"|\.var/app/[\w.]*(?:firefox|chrome|chromium)|Application Support/(?:Google/Chrome|Firefox|BraveSoftware|Microsoft Edge)"
    r"|Library/(?:Safari|Cookies)",
    re.IGNORECASE)

# Files inside the project that run code the next time something else happens
# (a commit, opening the folder, CI, a new agent session): editing one is
# editing what runs later, so it always asks. Matched on the path and on its
# resolved form, so a symlink into one is caught.
_EXEC_PATH_RE = re.compile("|".join((
    r"(?:^|/)\.git/",                                  # hooks, config, anything in the repo's own dir
    r"(?:^|/)\.gitmodules$",
    r"(?:^|/)\.claude/(?:settings[^/]*\.json|hooks/|commands/|agents/)",
    r"(?:^|/)\.mcp\.json$",
    r"(?:^|/)\.vscode/(?:tasks|settings|launch)\.json$",
    r"(?:^|/)\.husky/",
    r"(?:^|/)\.envrc$",
    r"(?:^|/)\.github/workflows/",
)), re.IGNORECASE)


def _runs_code(path: str, cwd: str) -> bool:
    candidates = [os.path.normpath(path).replace(os.sep, "/")]
    try:
        root = os.path.realpath(cwd) if cwd else ""
        full = path if os.path.isabs(path) else os.path.join(root, path)
        candidates.append(os.path.realpath(full).replace(os.sep, "/"))
    except (OSError, ValueError):
        pass
    return any(_EXEC_PATH_RE.search(c) for c in candidates)


def _within(path: str, cwd: str) -> bool:
    """Whether `path` (relative to `cwd`, `~` not expanded) resolves inside `cwd`."""
    if not cwd or not path or path.startswith("~"):
        return False
    try:
        root = os.path.realpath(cwd)
        real = os.path.realpath(path if os.path.isabs(path) else os.path.join(root, path))
        return os.path.commonpath([root, real]) == root
    except ValueError:
        return False


def hard_ask(tool: str, tool_input: dict, cwd: str) -> str | None:
    """The reason this call must always get a card, or None. (D1804)"""
    if tool == "Bash":
        command = tool_input.get("command")
        if not isinstance(command, str):
            return "unreadable command"
        for why, rx in _HARD_COMMAND_RULES:
            if rx.search(command):
                return why
        if _SECRET_RE.search(command):
            return "touches credentials"
        return None
    paths = [tool_input[k] for k in _PATH_KEYS if isinstance(tool_input.get(k), str)]
    for path in paths:
        if _SECRET_RE.search(path):
            return "touches credentials"
        if tool in EDIT_TOOLS and not _within(path, cwd):
            return "writes outside the working directory"
        if tool in EDIT_TOOLS and _runs_code(path, cwd):
            return "edits a file that runs code"
    if tool in EDIT_TOOLS and not paths:
        return "unreadable path"
    return None


# --- 2. deterministic safe list ----------------------------------------------
_SHELL_BAD_CHARS = re.compile(r"[`\\$<>\n\r\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
#: Per command: flags that make an otherwise read-only command write or run something.
_SAFE_COMMANDS = {
    "ls": (), "pwd": (), "whoami": (), "date": (), "which": (), "echo": (), "true": (),
    "cat": (), "head": (), "tail": (), "wc": (), "file": (), "stat": (), "du": (), "df": (),
    "tree": ("-o", "--output"),
    "grep": ("-f", "--file"),
    "rg": ("--pre", "--hostname-bin", "-z", "--search-zip"),
    "find": ("-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"),
}
_GIT_READ = frozenset({"status", "diff", "log", "show", "branch", "rev-parse", "ls-files", "blame"})
_GIT_BAD_FLAGS = ("--output", "--ext-diff", "--textconv", "--exec-path", "-c", "--git-dir", "--work-tree")
#: `git branch` flags that only list.
_GIT_BRANCH_FLAGS = frozenset({"-a", "-r", "-v", "-vv", "--list", "--show-current", "--all", "--remotes", "-l"})
#: Later pipe stages: read their stdin only (no file operand, no flag that opens files).
_FILTERS = {"head": (re.compile(r"-(?:[0-9]+|[ncqv]+[0-9]*)\Z"), ("-n", "-c")),
            "tail": (re.compile(r"-(?:[0-9]+|[ncqv]+[0-9]*)\Z"), ("-n", "-c")),
            "wc": (re.compile(r"-[lwcm]+\Z"), ()),
            "sort": (re.compile(r"-[nrufb]+\Z"), ()),
            "uniq": (re.compile(r"-[cdu]+\Z"), ()),
            "grep": (re.compile(r"-[ivEFwxcoqnhHsABCme]+\Z"), ("-A", "-B", "-C", "-m"))}


def _filter_stage_ok(argv: list) -> bool:
    name, args = argv[0], argv[1:]
    if name not in _FILTERS:
        return False
    flags, counted = _FILTERS[name]
    patterns, prev = 0, ""
    for arg in args:
        if prev == "-e":
            patterns += 1
        elif flags.match(arg):
            prev = arg
            continue
        elif not (arg.isdigit() and prev in counted):
            if name != "grep" or arg.startswith("-"):
                return False
            patterns += 1
        prev = ""
    return patterns <= 1


def _operands_in_project(args: list, cwd: str) -> bool:
    """Every non-flag word that looks like a path stays inside `cwd`."""
    for arg in args:
        if arg.startswith("-"):
            continue
        if arg.startswith(("/", "~")) or ".." in arg.split("/"):
            if not _within(arg, cwd):
                return False
    return True


def _safe_stage(argv: list, cwd: str) -> bool:
    name, args = argv[0], argv[1:]
    if name == "git":
        if not args or args[0] not in _GIT_READ:
            return False
        rest = args[1:]
        if any(a == f or a.startswith(f + "=") for a in rest for f in _GIT_BAD_FLAGS):
            return False
        if args[0] == "branch" and any(a not in _GIT_BRANCH_FLAGS for a in rest):
            return False
        return _operands_in_project(rest, cwd)
    bad = _SAFE_COMMANDS.get(name)
    if bad is None:
        return False
    if any(a == f or a.startswith(f + "=") for a in args for f in bad):
        return False
    # `-ao`, `-rnf`, `-uz`: a bundle of short flags hides a blocked one.
    short = {f[1] for f in bad if len(f) == 2 and f[0] == "-" and f[1] != "-"}
    if any(a.startswith("-") and not a.startswith("--") and short.intersection(a[1:]) for a in args):
        return False
    return _operands_in_project(args, cwd)


def _safe_command(command, cwd: str) -> bool:
    if not isinstance(command, str) or not 0 < len(command) <= 2000:
        return False
    if _SHELL_BAD_CHARS.search(command):
        return False
    try:
        lexer = shlex.shlex(command.strip(), posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        lexer.commenters = ""
        tokens = list(lexer)
    except ValueError:
        return False
    stages, words = [], []
    for token in tokens:
        if token == "|":
            if not words:
                return False
            stages.append(words)
            words = []
        elif token and all(ch in "();<>|&" for ch in token):
            return False        # `;`, `&&`, `||`, `&`, subshells: a second command
        else:
            words.append(token)
    if not words:
        return False
    stages.append(words)
    return _safe_stage(stages[0], cwd) and all(_filter_stage_ok(s) for s in stages[1:])


def _read_in_project(tool: str, tool_input: dict, cwd: str) -> bool:
    """A read is safe only when what it names is inside the working directory
    (no path at all means the working directory itself)."""
    for key in _PATH_KEYS:
        if key in tool_input and not (isinstance(tool_input[key], str) and _within(tool_input[key], cwd)):
            return False
    pattern = tool_input.get("pattern")
    if tool == "Glob" and isinstance(pattern, str) and (
            pattern.startswith(("/", "~")) or ".." in pattern.split("/")):
        return False
    return True


def is_safe(tool: str, tool_input: dict, cwd: str) -> bool:
    """Whether the call is on the deterministic safe list (checked AFTER `hard_ask`)."""
    if tool in READ_TOOLS:
        return _read_in_project(tool, tool_input, cwd)
    if tool in EDIT_TOOLS:
        return any(_within(tool_input[k], cwd) for k in _PATH_KEYS if isinstance(tool_input.get(k), str))
    if tool == "Bash":
        return _safe_command(tool_input.get("command"), cwd)
    return False


# --- backends with other tool names --------------------------------------------
def _unwrap_shell(command: str) -> str:
    """`/bin/bash -lc 'ls -la'` -> `ls -la`: agents that run a command through a
    login shell report the wrapper, and the policy judges what it runs."""
    try:
        argv = shlex.split(command)
    except ValueError:
        return command
    if (len(argv) == 3 and os.path.basename(argv[0]) in ("bash", "sh", "zsh", "dash")
            and argv[1] in ("-c", "-lc", "-ic", "-cl")):
        return argv[2]
    return command


def shell_call(command) -> tuple:
    """A host's shell/exec call, as `decide` takes it. `command` may be a string or an argv list."""
    if isinstance(command, (list, tuple)):
        command = " ".join(shlex.quote(str(c)) for c in command)
    command = command if isinstance(command, str) else ""
    return "Bash", {"command": _unwrap_shell(command)}


def edit_call(path, kind: str = "Edit") -> tuple:
    """A host's file edit, as `decide` takes it."""
    return kind if kind in EDIT_TOOLS else "Edit", {"file_path": path if isinstance(path, str) else ""}


# --- 3. the decision -------------------------------------------------------------
_risk_mod = None


def _risk():
    global _risk_mod
    if _risk_mod is None:
        import importlib.util
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "permission_risk.py")
        spec = importlib.util.spec_from_file_location("fused_render_permission_risk", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _risk_mod = mod
    return _risk_mod


def decide(tool: str, tool_input, cwd: str = "", threshold: str = DEFAULT_THRESHOLD,
           severity_fn=None) -> dict:
    """`{"action": "allow"|"ask", "why": ..., "severity": ...}`.

    `why` is "rule" (hard ask), "safe" (safe list), "model" (the severity read)
    or "unassessed" (no answer: asks). `severity` is "" unless the model was
    asked. `note` is the short text a tool chip shows for an allow.
    """
    tool_input = tool_input if isinstance(tool_input, dict) else {}
    threshold = threshold if threshold in THRESHOLDS else DEFAULT_THRESHOLD
    rule = hard_ask(tool, tool_input, cwd)
    if rule:
        return {"action": "ask", "why": "rule", "severity": "", "rule": rule}
    if is_safe(tool, tool_input, cwd):
        return {"action": "allow", "why": "safe", "severity": "", "note": "Auto-approved · safe command"
                if tool == "Bash" else "Auto-approved · safe"}
    try:
        if severity_fn:
            sev = severity_fn(tool, tool_input)
        else:
            sev = _risk().severity(tool, tool_input, context="working directory: %s" % cwd if cwd else "")
    except Exception:  # noqa: BLE001 — never fail open
        sev = None
    if sev in _RANK and _RANK[sev] <= _RANK[threshold]:
        return {"action": "allow", "why": "model", "severity": sev,
                "note": "Auto-approved · %s risk" % sev}
    return {"action": "ask", "why": "model" if sev in _RANK else "unassessed",
            "severity": sev if sev in _RANK else ""}


# --- the host side ---------------------------------------------------------------
GATE_FILE = "risky.json"
#: The tool names a host's calls are mapped onto; any other name asks.
_HOST_TOOLS = READ_TOOLS | frozenset(EDIT_TOOLS) | {"Bash", "WebFetch", "WebSearch"}


def read_gate(run_dir: str) -> dict:
    """`{"threshold", "cwd"}` while the chat in `run_dir` is in Ask-when-risky, else {}."""
    try:
        with open(os.path.join(run_dir, GATE_FILE), encoding="utf-8") as fh:
            gate = json.load(fh)
    except (OSError, ValueError):
        return {}
    return gate if isinstance(gate, dict) and isinstance(gate.get("cwd"), str) else {}


def host_verdict(run_dir: str, tool: str, tool_input) -> dict:
    """What a non-Claude host asks at the point it would raise a card: {} when
    the chat is not in Ask-when-risky, else `decide`'s answer. Never raises; any
    failure is an ask."""
    gate = read_gate(run_dir)
    if not gate:
        return {}
    if tool not in _HOST_TOOLS:
        # A host's own tool kinds (a delete, a move, a tool with no twin) have
        # no mapping this policy understands: they always ask.
        return {"action": "ask", "why": "unassessed", "severity": ""}
    try:
        if tool == "Bash" and isinstance(tool_input, dict):
            tool, tool_input = shell_call(tool_input.get("command"))
        return decide(tool, tool_input, cwd=gate["cwd"], threshold=str(gate.get("threshold") or ""))
    except Exception:  # noqa: BLE001 — never fail open
        return {"action": "ask", "why": "unassessed", "severity": ""}


def _write_json(path: str, data: dict) -> None:
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh)
    os.replace(tmp, path)


def record_auto(perm_dir: str, perm_id: str, tool: str, tool_input: dict, tool_use_id: str,
                verdict: dict) -> None:
    """File an allowed call the way the approve server does: the decision first,
    so no poll ever sees the request open, then the request, both carrying the
    chip's note in `auto`."""
    note = str(verdict.get("note") or "")
    _write_json(os.path.join(perm_dir, perm_id + ".res.json"),
                {"decision": "allow", "scope": "once", "auto": note})
    _write_json(os.path.join(perm_dir, perm_id + ".req.json"), {
        "id": perm_id, "tool": tool, "input": tool_input, "tool_use_id": tool_use_id,
        "created_at": time.time(), "auto": note})


def note_severity(perm_dir: str, perm_id: str, verdict: dict) -> None:
    """Put the severity the gate paid for on the card about to be raised."""
    if verdict.get("severity"):
        try:
            _write_json(os.path.join(perm_dir, perm_id + ".risk.json"), {"severity": verdict["severity"]})
        except OSError:
            pass


def host_verdict_many(run_dir: str, calls) -> dict:
    """`host_verdict` for a request that stands for several calls (a patch of
    several files): allowed only when every call is; otherwise the first ask."""
    first = {}
    for tool, tool_input in calls:
        verdict = host_verdict(run_dir, tool, tool_input)
        if not verdict:
            return {}
        if verdict.get("action") != "allow":
            return verdict
        first = first or verdict
    return first or {"action": "ask", "why": "unassessed", "severity": ""}
