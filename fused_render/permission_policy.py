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
3. The severity-only model read (`permission_risk.severity`) against
   `AUTO_RUN_MAX`. Anything it cannot answer is "ask": this never fails open. A shell
   command that runs a script, a package script, a make target or a test run is
   rated together with the code it starts (`code_the_command_runs`, D1807); when
   that code cannot be shown whole the call asks.

Tools are named the way Claude names them (`Bash` with `command`, `Edit`/`Write`
with `file_path`, `Read`/`Grep`/`Glob`). A backend with other names maps onto
these before calling (see `shell_call`, `edit_call`).
"""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import time

#: Highest severity let through without a card: low and medium run on their own.
AUTO_RUN_MAX = "medium"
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
    # home-folder files that run code at login, at startup, on a schedule or on the next git/python run (D1807)
    r"(?:^|/)\.(?:bashrc|bash_profile|bash_login|bash_logout|profile|zshrc|zprofile|zshenv|zlogin|zlogout)$",
    r"(?:^|/)\.config/(?:fish|autostart|systemd/user|hypr|git/config)(?:/|$)",
    r"(?:^|/)\.local/(?:bin|share/applications)/",
    r"(?:^|/)Library/LaunchAgents/",
    r"(?:^|/)\.gitconfig$",
    r"(?:^|/)[^/]+\.pth$",
    r"(?:^|/)(?:sitecustomize|usercustomize)\.py$",
    r"(?:^|/)(?:crontab|cron\.d/[^/]+|\.crontab)$",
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


_RM_FLAGS = re.compile(r"-[fv]+\Z")
_RM_GLOB_CHARS = re.compile(r"[*?\[\]{}~!]")


def _clean_tracked_files(files: list, cwd: str) -> bool:
    """Whether git tracks every file in `files` and none has a staged or unstaged
    change. Any git failure or timeout is "no"."""
    env = dict(os.environ, GIT_OPTIONAL_LOCKS="0")
    base = ["git", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-C", cwd]
    try:
        tracked = subprocess.run(base + ["ls-files", "--error-unmatch", "--"] + files,
                                 capture_output=True, timeout=_GIT_TIMEOUT, env=env)
        if tracked.returncode != 0:
            return False
        status = subprocess.run(base + ["status", "--porcelain", "--"] + files,
                                capture_output=True, timeout=_GIT_TIMEOUT, env=env)
    except (OSError, subprocess.SubprocessError):
        return False
    return status.returncode == 0 and not status.stdout.strip()


def _safe_rm(args: list, cwd: str) -> bool:
    """`rm` of literal paths that are regular files inside `cwd`, tracked by git
    and unchanged, so a removal is one `git checkout` from undone (D1808). Only `-f`/`-v`
    and `--` are understood; a recursive flag is a hard rule before this runs."""
    files, flags_done = [], False
    for arg in args:
        if not flags_done and arg == "--":
            flags_done = True
        elif not flags_done and arg.startswith("-"):
            if not _RM_FLAGS.match(arg):
                return False
        elif not arg or _RM_GLOB_CHARS.search(arg):
            return False
        else:
            files.append(arg)
    if not files:
        return False
    for arg in files:
        full = arg if os.path.isabs(arg) else os.path.join(cwd, arg)
        if not _within(arg, cwd) or os.path.islink(full) or not os.path.isfile(full):
            return False
    return _clean_tracked_files(files, cwd)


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
    if stages[0][0] == "rm":
        return len(stages) == 1 and _safe_rm(stages[0][1:], cwd)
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


# --- 2b. the code a shell command runs (D1807) -------------------------------------
# The severity read judges what code runs, not which command name starts it, so a
# command that starts a script, a package script, a make target or a test run is
# rated together with that code. Only files inside the working folder are read,
# never a credential path. When the code cannot be shown whole (missing, outside
# the folder, binary, unreadable, over the cap, nested too deep) the call asks.
_CODE_CAP = 6000          # the same size `permission_risk` takes
_MAX_DEPTH = 3
_GIT_TIMEOUT = 3.0


class _Unseen(Exception):
    """The code this command runs cannot be shown whole; the message says why."""


_PY_RE = re.compile(r"(?:python|pypy)[\d.]*\Z")
_SHELLS = frozenset({"bash", "sh", "zsh", "dash", "ksh"})
#: Interpreter -> (flags that take the next word, flags whose next word is inline code).
_INTERPRETERS = {
    "node": (("-r", "--require", "--import", "--loader", "--experimental-loader"), ("-e", "-p", "--eval", "--print")),
    "nodejs": ((), ("-e", "-p", "--eval", "--print")),
    "tsx": ((), ("-e", "--eval")),
    "ruby": (("-r", "-I"), ("-e",)),
    "perl": (("-I", "-M"), ("-e", "-E")),
    "python": (("-W", "-X"), ("-c",)),
    "shell": ((), ("-c", "-lc", "-ic", "-cl")),
}
_WRAPPERS = frozenset({"env", "time", "nohup", "exec", "command", "nice", "timeout", "stdbuf"})
_PKG_MANAGERS = frozenset({"npm", "pnpm", "yarn", "bun"})
_PKG_SHORTHANDS = frozenset({"test", "t", "start", "stop", "restart", "build"})
_PKG_ELSEWHERE = frozenset({"--prefix", "-C", "--cwd", "--filter", "-F", "--workspace", "-w", "--dir", "--cd"})
_JS_EXT = (".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx")
_SYSTEM_DIRS = ("/bin/", "/sbin/", "/usr/", "/opt/homebrew/", "/System/", "/lib/")
_SEPARATORS = frozenset({";", ";;", "&&", "||", "|", "&", "|&", "(", ")"})
_TEST_FILE_RE = re.compile(
    r"(?:^|/)(?:test_[^/]*\.py|[^/]*_test\.(?:py|go)|conftest\.py|[^/]*\.(?:test|spec)\.[cm]?[jt]sx?"
    r"|(?:tests?|__tests__)/[^/]+\.(?:py|[cm]?[jt]sx?|rs|go))\Z")
_TEST_RUNNERS = frozenset({"pytest", "py.test", "vitest", "jest"})
_SETUP_RE = re.compile(r"(?:setupFiles(?:AfterEnv)?|preload)\s*[:=]\s*(\[[^\]]*\]|\"[^\"]*\"|'[^']*')")
_QUOTED_RE = re.compile(r"[\"']([^\"']+)[\"']")


def _positionals(args: list, with_value=()) -> list:
    """The words of `args` that are not flags (a flag in `with_value` also takes the next word)."""
    out, skip = [], False
    for arg in args:
        if skip:
            skip = False
        elif arg in with_value:
            skip = True
        elif not arg.startswith("-") or arg == "-":
            out.append(arg)
    return out


class _Seen:
    """What one command's resolution has shown so far."""

    def __init__(self, cwd: str):
        self.cwd = cwd
        self.blocks: list = []
        self.size = 0
        self.files: set = set()
        self._git = None            # (repo toplevel, {real path: state}) once asked

    def add(self, label: str, body: str) -> None:
        self.size += len(label) + len(body)
        if self.size > _CODE_CAP:
            raise _Unseen("the code it runs is too long to read whole")
        self.blocks.append("--- %s ---\n%s" % (label, body.rstrip("\n")))

    # -- files
    def read(self, path: str) -> tuple:
        """`(real path, path relative to the folder, text)` of a text file inside the folder."""
        if not path or re.search(r"[$`*?\[\]{}]|://", path):
            raise _Unseen("it runs a file whose path is not literal: %s" % path[:60])
        if _SECRET_RE.search(path):
            raise _Unseen("it runs a credentials file")
        if not _within(path, self.cwd):
            raise _Unseen("it runs a file outside the working folder: %s" % path[:80])
        root = os.path.realpath(self.cwd)
        real = os.path.realpath(path if os.path.isabs(path) else os.path.join(root, path))
        if os.path.isdir(real):
            real = os.path.join(real, "__main__.py")
        rel = os.path.relpath(real, root)
        if _SECRET_RE.search(rel):
            raise _Unseen("it runs a credentials file")
        try:
            with open(real, "rb") as fh:
                data = fh.read(_CODE_CAP + 1)
        except OSError:
            raise _Unseen("it runs a file that cannot be found or read: %s" % path[:80]) from None
        if b"\0" in data[:8192]:
            raise _Unseen("it runs a binary file: %s" % rel[:80])
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            raise _Unseen("it runs a binary file: %s" % rel[:80]) from None
        return real, rel, text

    def file(self, path: str, role: str = "file") -> str:
        real, rel, text = self.read(path)
        if real not in self.files:
            self.files.add(real)
            self.add("%s %s (%s)" % (role, rel, self.state(real)), text)
        return text

    # -- git
    def _status(self) -> tuple:
        """`(toplevel, {real path: "untracked"|"uncommitted"})`; toplevel "" outside a repo;
        None when git could not answer in time."""
        if self._git is None:
            env = dict(os.environ, GIT_OPTIONAL_LOCKS="0")
            base = ["git", "-c", "core.fsmonitor=false", "-C", self.cwd]
            try:
                top = subprocess.run(base + ["rev-parse", "--show-toplevel"], capture_output=True,
                                     timeout=_GIT_TIMEOUT, env=env)
                if top.returncode != 0:
                    self._git = ("", {})
                else:
                    root = os.path.realpath(top.stdout.decode("utf-8", "replace").strip())
                    out = subprocess.run(base + ["status", "--porcelain=v1", "-z", "-uall"],
                                         capture_output=True, timeout=_GIT_TIMEOUT, env=env)
                    if out.returncode != 0:
                        raise OSError("git status failed")
                    dirty, parts = {}, out.stdout.decode("utf-8", "replace").split("\0")
                    i = 0
                    while i < len(parts):
                        entry = parts[i]
                        i += 1
                        if len(entry) > 3:
                            dirty[os.path.join(root, entry[3:])] = "untracked" if entry[:2] == "??" else "uncommitted"
                            if entry[0] in "RC":
                                i += 1          # the rename's old name follows
                    self._git = (root, dirty)
            except FileNotFoundError:
                self._git = ("", {})            # no git: no repo to be dirty in
            except (OSError, subprocess.SubprocessError):
                self._git = False
        return self._git or None

    def state(self, real: str) -> str:
        got = self._status()
        if got is None:
            return "git state unknown"
        top, dirty = got
        if not top:
            return "not in a git repository"
        return dirty.get(real) or "committed, unchanged"

    def dirty_tests(self) -> list:
        """Test files in the folder that are untracked or have uncommitted changes."""
        got = self._status()
        if got is None:
            raise _Unseen("git could not say which test files are new")
        root = os.path.realpath(self.cwd)
        out = []
        for real in sorted(got[1]):
            rel = os.path.relpath(real, root)
            if (not rel.startswith("..") and _TEST_FILE_RE.search(rel.replace(os.sep, "/"))
                    and not _SECRET_RE.search(rel) and os.path.isfile(real)):
                out.append(rel)
        return out


def _package_scripts(seen: _Seen) -> dict:
    try:
        _, _, text = seen.read("package.json")
        scripts = json.loads(text).get("scripts")
    except (ValueError, AttributeError):
        raise _Unseen("package.json cannot be read") from None
    return {k: v for k, v in scripts.items() if isinstance(v, str)} if isinstance(scripts, dict) else {}


def _package_script(seen: _Seen, name: str, depth: int) -> None:
    scripts = _package_scripts(seen)
    if name not in scripts:
        raise _Unseen("package.json has no script %r" % name)
    for key in ("pre" + name, name, "post" + name):
        if key in scripts:
            seen.add("package.json script %s (%s)" % (key, seen.state(os.path.realpath(
                os.path.join(seen.cwd, "package.json")))), scripts[key])
            _command(seen, scripts[key], depth + 1)


def _make_rules(text: str) -> tuple:
    """`({target: (prerequisites, recipe lines)}, default target)` of a Makefile."""
    rules, default, current = {}, "", None
    lines = re.sub(r"\\\n", " ", text).split("\n")
    for line in lines:
        if line.startswith("\t"):
            if current is not None:
                for target in current:
                    rules[target][1].append(line.strip())
            continue
        match = re.match(r"([^\s#:=][^:=#]*?)\s*:(?![:=])\s*([^#=]*)\Z", line)
        current = None
        if not match:
            continue
        targets = match.group(1).split()
        if all(t.startswith(".") for t in targets):
            continue
        for target in targets:
            rules.setdefault(target, ([], []))
            rules[target][0].extend(match.group(2).split())
        default = default or next((t for t in targets if not t.startswith(".")), "")
        current = targets
    return rules, default


def _make(seen: _Seen, args: list, depth: int) -> None:
    makefile, targets, skip = "", [], False
    for i, arg in enumerate(args):
        if skip:
            skip = False
        elif arg in ("-C", "--directory", "--include-dir", "-I") or arg.startswith(("--directory=", "-C")):
            raise _Unseen("make runs in another folder")
        elif arg in ("-f", "--file", "--makefile"):
            makefile, skip = args[i + 1] if i + 1 < len(args) else "", True
        elif arg.startswith(("--file=", "--makefile=")):
            makefile = arg.split("=", 1)[1]
        elif arg == "-j" and i + 1 < len(args) and args[i + 1].isdigit():
            skip = True
        elif not arg.startswith("-") and "=" not in arg:
            targets.append(arg)
    if not makefile:
        makefile = next((n for n in ("GNUmakefile", "makefile", "Makefile")
                         if os.path.isfile(os.path.join(seen.cwd, n))), "")
    if not makefile:
        raise _Unseen("make has no Makefile to read")
    text = seen.read(makefile)[2]
    rules, default = _make_rules(text)
    done: set = set()

    def visit(target: str, level: int) -> None:
        if target in done or target not in rules:
            if target not in rules and level == 0:
                raise _Unseen("the Makefile has no target %r" % target)
            return
        done.add(target)
        if level > _MAX_DEPTH:
            raise _Unseen("make targets nest too deeply")
        prereqs, recipe = rules[target]
        for pre in prereqs:
            visit(pre, level + 1)
        seen.add("Makefile target %s (%s)" % (target, seen.state(os.path.realpath(
            os.path.join(seen.cwd, makefile)))), "\n".join(recipe) or "(no recipe)")
        for line in recipe:
            _command(seen, line.lstrip("@-+ "), depth + 1)

    for target in targets or [default]:
        if not target:
            raise _Unseen("the Makefile has no default target")
        visit(target, 0)


def _setup_files(seen: _Seen, config: str) -> None:
    """Show the setup files a runner's config names (`setupFiles`, `preload`)."""
    if not os.path.isfile(os.path.join(seen.cwd, config)):
        return
    text = seen.read(config)[2]
    state = seen.state(os.path.realpath(os.path.join(seen.cwd, config)))
    if state not in ("committed, unchanged", "not in a git repository"):
        seen.file(config, "test config")
    for match in _SETUP_RE.finditer(text):
        for name in _QUOTED_RE.findall(match.group(1)):
            seen.file(name.replace("<rootDir>/", "").replace("<rootDir>", "."), "test setup file")


def _tests(seen: _Seen, runner: str) -> None:
    """A test run executes the project's test setup and whatever test files the
    agent has just written (untracked or uncommitted)."""
    if runner == "pytest":
        for conftest in ("conftest.py", "tests/conftest.py", "test/conftest.py"):
            if os.path.isfile(os.path.join(seen.cwd, conftest)):
                seen.file(conftest, "test setup file")
    elif runner == "bun":
        _setup_files(seen, "bunfig.toml")
    elif runner == "vitest":
        for config in ("vitest.config.ts", "vitest.config.js", "vitest.config.mts", "vitest.config.mjs",
                       "vite.config.ts", "vite.config.js"):
            _setup_files(seen, config)
    elif runner == "jest":
        for config in ("jest.config.js", "jest.config.ts", "jest.config.mjs", "jest.config.cjs", "package.json"):
            _setup_files(seen, config)
    elif runner == "cargo" and os.path.isfile(os.path.join(seen.cwd, "build.rs")):
        seen.file("build.rs", "build script")
    for rel in seen.dirty_tests():
        seen.file(rel, "test file")


def _interpreter(seen: _Seen, kind: str, args: list, depth: int) -> None:
    takes_value, inline = _INTERPRETERS[kind]
    i = 0
    while i < len(args):
        arg = args[i]
        if arg in inline:
            if kind == "shell" and i + 1 < len(args):
                _command(seen, args[i + 1], depth + 1)
            return                                  # inline code is in the command text
        if kind == "python" and arg == "-m" and i + 1 < len(args):
            module = args[i + 1]
            if module == "pytest":
                return _tests(seen, "pytest")
            local = module.replace(".", "/") + ".py"
            if os.path.isfile(os.path.join(seen.cwd, local)) or os.path.isdir(os.path.join(seen.cwd, module)):
                seen.file(local if os.path.isfile(os.path.join(seen.cwd, local)) else module, "script")
            return
        if arg in takes_value:
            i += 2
            continue
        if arg == "-":
            return                                  # stdin: a heredoc, in the command text
        if not arg.startswith("-"):
            seen.file(arg, "script")
            return
        i += 1


def _package_runner(seen: _Seen, tool: str, args: list, depth: int) -> None:
    if any(a in _PKG_ELSEWHERE or a.startswith(("--prefix=", "--cwd=", "--filter=")) for a in args):
        raise _Unseen("%s runs in another folder" % tool)
    words = _positionals(args)
    if not words:
        return
    first, rest = words[0], words[1:]
    if first in ("run", "run-script"):
        if not rest:
            return
        name = rest[0]
        if os.path.isfile(os.path.join(seen.cwd, name)) or (tool == "bun" and name.endswith(_JS_EXT)):
            seen.file(name, "script")
        else:
            _package_script(seen, name, depth)
    elif first == "test" and tool == "bun":
        _tests(seen, "bun")
    elif first in _PKG_SHORTHANDS:
        if tool == "bun" and first == "build":
            return                                  # bun's own bundler, not a package script
        _package_script(seen, {"t": "test"}.get(first, first), depth)
    elif tool == "bun" and (first.endswith(_JS_EXT) or "/" in first
                            or os.path.isfile(os.path.join(seen.cwd, first))):
        seen.file(first, "script")
    elif (tool != "npm" and os.path.isfile(os.path.join(seen.cwd, "package.json"))
          and first in _package_scripts(seen)):
        _package_script(seen, first, depth)


def _segment(seen: _Seen, argv: list, depth: int) -> None:
    while argv and ("=" in argv[0] and re.match(r"[A-Za-z_]\w*=", argv[0])):
        argv = argv[1:]                              # VAR=value prefixes
    while argv and os.path.basename(argv[0]) in _WRAPPERS:
        wrapper, argv = os.path.basename(argv[0]), argv[1:]
        while argv and (argv[0].startswith("-") or re.match(r"[A-Za-z_]\w*=", argv[0])):
            argv = argv[1:]
        if wrapper == "timeout" and argv:
            argv = argv[1:]                          # the duration
    if not argv:
        return
    name, args = os.path.basename(argv[0]), argv[1:]
    if _PY_RE.match(name):
        _interpreter(seen, "python", args, depth)
    elif name in _SHELLS:
        _interpreter(seen, "shell", args, depth)
    elif name in _INTERPRETERS and name not in ("python", "shell"):
        _interpreter(seen, name, args, depth)
    elif name in ("source", "."):
        if args:
            seen.file(args[0], "script")
    elif name == "deno":
        words = _positionals(args)
        if words[:1] == ["run"] and len(words) > 1:
            seen.file(words[1], "script")
        elif words[:1] == ["task"]:
            raise _Unseen("deno tasks are not read")
    elif name in _PKG_MANAGERS:
        _package_runner(seen, name, args, depth)
    elif name in ("npx", "bunx"):
        rest = [a for a in args if not a.startswith("-")]
        if rest:
            _segment(seen, rest, depth)
    elif name == "uv":
        words = _positionals(args, ("--with", "--with-requirements", "-p", "--python", "--extra",
                                    "--group", "--package", "--env-file", "--index", "--directory", "--project"))
        if words[:1] == ["run"]:
            if any(a in ("--directory", "--project") for a in args):
                raise _Unseen("uv runs in another folder")
            rest = words[1:]
            if rest and (rest[0].endswith(".py") or os.path.isfile(os.path.join(seen.cwd, rest[0]))):
                seen.file(rest[0], "script")
            elif rest:
                _segment(seen, rest, depth)
    elif name in ("make", "gmake"):
        _make(seen, args, depth)
    elif name in _TEST_RUNNERS:
        _tests(seen, "pytest" if name == "py.test" else name)
    elif name in ("cargo", "go") and args[:1] == ["test"]:
        _tests(seen, name)
    elif "/" in argv[0] and not argv[0].startswith(_SYSTEM_DIRS):
        seen.file(argv[0], "script")


def _words(text: str) -> list:
    """The command split into one argv per simple command."""
    text = text.replace("$(MAKE)", "make").replace("${MAKE}", "make")
    text = text.replace("$(", " ; ").replace("`", " ; ").replace("\n", " ; ")
    try:
        lexer = shlex.shlex(text, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        lexer.commenters = ""
        tokens = list(lexer)
    except ValueError:
        return [part.split() for part in re.split(r"&&|\|\||[;|&()]", text) if part.strip()]
    stages, words = [], []
    for token in tokens:
        if token in _SEPARATORS:
            if words:
                stages.append(words)
            words = []
        elif not all(ch in "<>&|;()" for ch in token):
            words.append(token)
    if words:
        stages.append(words)
    return stages


def _command(seen: _Seen, text: str, depth: int) -> None:
    if depth > _MAX_DEPTH:
        raise _Unseen("the commands nest too deeply to read")
    if depth > 0:
        # A package script or recipe line is a command like any other: the same hard rules apply.
        why = hard_ask("Bash", {"command": text}, seen.cwd)
        if why:
            raise _Unseen("a script it runs is %s" % why)
    for argv in _words(text):
        _segment(seen, argv, depth)


def code_the_command_runs(command: str, cwd: str) -> tuple:
    """`(code, "")` for a shell command: the text of the script, package script,
    make recipe or test setup it starts ("" when it starts none). `("", reason)`
    when it starts code that cannot be shown whole, which the caller treats as an ask."""
    seen = _Seen(cwd)
    try:
        _command(seen, command, 0)
    except _Unseen as exc:
        return "", str(exc)
    except Exception:  # noqa: BLE001 — never fail open
        return "", "the code it runs could not be read"
    return "\n\n".join(seen.blocks), ""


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


def decide(tool: str, tool_input, cwd: str = "", severity_fn=None) -> dict:
    """`{"action": "allow"|"ask", "why": ..., "severity": ...}`.

    `why` is "rule" (hard ask), "safe" (safe list), "model" (the severity read)
    or "unassessed" (no answer: asks). `severity` is "" unless the model was
    asked. `unseen` says why a command that runs code asked without a read. `note` is the short text a tool chip shows for an allow.
    """
    tool_input = tool_input if isinstance(tool_input, dict) else {}
    rule = hard_ask(tool, tool_input, cwd)
    if rule:
        return {"action": "ask", "why": "rule", "severity": "", "rule": rule}
    if is_safe(tool, tool_input, cwd):
        return {"action": "allow", "why": "safe", "severity": "", "note": "Auto-approved · safe command"
                if tool == "Bash" else "Auto-approved · safe"}
    code = ""
    if tool == "Bash":
        code, unseen = code_the_command_runs(str(tool_input.get("command") or ""), cwd)
        if unseen:
            return {"action": "ask", "why": "unassessed", "severity": "", "unseen": unseen}
    try:
        if severity_fn:
            sev = severity_fn(tool, tool_input, code)
        else:
            sev = _risk().severity(tool, tool_input, code=code,
                                   context="working directory: %s" % cwd if cwd else "")
    except Exception:  # noqa: BLE001 — never fail open
        sev = None
    if sev in _RANK and _RANK[sev] <= _RANK[AUTO_RUN_MAX]:
        return {"action": "allow", "why": "model", "severity": sev,
                "note": "Auto-approved · %s risk" % sev}
    return {"action": "ask", "why": "model" if sev in _RANK else "unassessed",
            "severity": sev if sev in _RANK else ""}


# --- the host side ---------------------------------------------------------------
GATE_FILE = "risky.json"
#: The tool names a host's calls are mapped onto; any other name asks.
_HOST_TOOLS = READ_TOOLS | frozenset(EDIT_TOOLS) | {"Bash", "WebFetch", "WebSearch"}


def read_gate(run_dir: str) -> dict:
    """`{"cwd"}` while the chat in `run_dir` is in Ask-when-risky, else {}."""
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
        return decide(tool, tool_input, cwd=gate["cwd"])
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
