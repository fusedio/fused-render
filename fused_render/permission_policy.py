"""The "Ask when risky" decision: should this call get a card, or go through? (D1805)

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
   rated together with the code it starts (`code_the_command_runs`, D1808); when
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
    # home-folder files that run code at login, at startup, on a schedule or on the next git/python run (D1808)
    r"(?:^|/)\.(?:bashrc|bash_profile|bash_login|bash_logout|bash_aliases|profile|zshrc|zprofile|zshenv|zlogin|zlogout|xinitrc|xprofile|pam_environment)$",
    r"(?:^|/)\.config/(?:fish|autostart|systemd/user|hypr|git/config|environment\.d)(?:/|$)",
    r"(?:^|/)\.pre-commit-config\.yaml$",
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


#: Why a delete that git cannot restore asks (D1810).
DELETE_RULE = "deletes files git can't restore"
_DELETERS = frozenset({"rm", "unlink", "shred", "truncate"})
_EXEC_FLAGS = frozenset({"-exec", "-execdir", "-ok", "-okdir"})
_VAR_WORD = re.compile(r"[A-Za-z_]\w*=")
#: Words that open or close a compound command; the command they lead is the real one.
_KEYWORDS = frozenset({"{", "}", "!", "then", "do", "else", "elif", "while", "until", "if", "builtin",
                       "fi", "done", "esac"})
#: Wrapper programs and their options, as (short flags, short flags that take a value,
#: long flags, long flags that take a value). An option not listed makes the command unseen.
_WRAPPERS = {
    "env": ("i0v", "uC", ("ignore-environment", "null", "debug"), ("unset", "chdir")),
    "time": ("pva", "fo", ("portability", "verbose", "append"), ("format", "output")),
    "nohup": ("", "", (), ()),
    "exec": ("cl", "a", (), ()),
    "command": ("pvV", "", (), ()),
    "nice": ("0123456789", "n", (), ("adjustment",)),
    "timeout": ("v", "sk", ("foreground", "preserve-status", "verbose"), ("signal", "kill-after")),
    "stdbuf": ("", "ioe", (), ("input", "output", "error")),
    "setsid": ("cfw", "", ("ctty", "fork", "wait"), ()),
    "flock": ("sxenuo", "wE", ("shared", "exclusive", "unlock", "nonblock", "nb", "no-fork"),
              ("timeout", "wait", "conflict-exit-code")),
    "ionice": ("t", "cn", ("ignore",), ("class", "classdata")),
}
#: Launchers that start the words after their options as a command.
_XARGS = ("0rtpxo", "IiLlnPsdEa", ("null", "no-run-if-empty", "verbose", "interactive", "open-tty", "exit"),
          ("max-args", "max-procs", "max-lines", "max-chars", "delimiter", "arg-file", "replace", "eof"))
_WATCH = ("bcdegpqtvx", "n", ("beep", "color", "exec", "errexit", "no-title"), ("interval",))
#: Programs that run another command in a way that is not followed here.
_OPAQUE = frozenset({"parallel", "ssh", "strace", "ltrace", "systemd-run", "unshare", "nsenter", "chroot",
                     "taskset", "chrt", "busybox", "script", "su", "runuser", "xvfb-run", "dbus-run-session",
                     "gdb", "valgrind", "perf", "entr", "at", "batch", "pkexec", "uvx", "pipx", "just", "task",
                     "rake", "tox", "nox", "poetry", "pdm", "hatch", "pipenv", "gradle", "mvn", "ninja"})
_SHELL_C = re.compile(r"-[a-zA-Z]*c[a-zA-Z]*\Z")


def _opts(args: list, spec: tuple, tool: str) -> tuple:
    """`(words after the options, {option: value})` for `tool`'s options as `spec` lists them.
    An option `spec` does not list, or a value that is missing, raises `_Unseen`."""
    short0, short1, long0, long1 = spec
    given, i = {}, 0
    while i < len(args):
        arg = args[i]
        if arg == "--":
            i += 1
            break
        if not arg.startswith("-") or arg == "-":
            break
        if arg.startswith("--"):
            name, eq, value = arg[2:].partition("=")
            if name in long1:
                if not eq:
                    i += 1
                    if i >= len(args):
                        raise _Unseen("%s is missing an option's value" % tool)
                    value = args[i]
                given[name] = value
            elif not (name in long0 and not eq):
                raise _Unseen("%s is given an option that is not understood: %s" % (tool, arg[:40]))
        else:
            for j, ch in enumerate(arg[1:], 1):
                if ch in short1:
                    value = arg[j + 1:]
                    if not value:
                        i += 1
                        if i >= len(args):
                            raise _Unseen("%s is missing an option's value" % tool)
                        value = args[i]
                    given[ch] = value
                    break
                if ch not in short0:
                    raise _Unseen("%s is given an option that is not understood: %s" % (tool, arg[:40]))
        i += 1
    return args[i:], given


def _is_system_program(path: str, cwd: str = "") -> bool:
    """Whether `path`, with `..` and symlinks resolved (a relative one against `cwd`),
    is under a trusted system folder."""
    if not os.path.isabs(path):
        if not cwd:
            return False
        path = os.path.join(cwd, path)
    return os.path.realpath(path).startswith(_SYSTEM_DIRS)


def _peel(argv: list, cwd: str = "") -> tuple:
    """`(argv, assignments, folders)`: `argv` without leading `VAR=value` words, shell
    keywords and wrapper programs (`env`, `nice -n 10`, `timeout 5` ...); the
    assignments seen on the way; the folders an `env -C` names."""
    argv, assigns, folders = list(argv), [], []
    while argv:
        if _VAR_WORD.match(argv[0]):
            assigns.append(argv.pop(0))
        elif argv[0] in _KEYWORDS:
            argv.pop(0)
        elif os.path.basename(argv[0]) in _WRAPPERS:
            if "/" in argv[0] and not _is_system_program(argv[0], cwd):
                raise _Unseen("%s is a program at a path, not the system wrapper of that name" % argv[0][:40])
            name = os.path.basename(argv.pop(0))
            argv, given = _opts(argv, _WRAPPERS[name], name)
            folders += [given[k] for k in ("C", "chdir") if k in given]
            if name in ("timeout", "flock") and argv:
                argv.pop(0)                          # the duration, the lock file
        else:
            break
    return argv, assigns, folders


def _exec_commands(rest: list) -> list:
    """The commands a `find` runs with `-exec` and its kin (each up to `;` or `+`)."""
    out = []
    for i, arg in enumerate(rest):
        if arg in _EXEC_FLAGS:
            cmd = []
            for word in rest[i + 1:]:
                if word in (";", "+"):
                    break
                cmd.append(word)
            out.append(cmd)
    return out


def _shell_code(args: list) -> list:
    """The inline commands a shell is given with `-c` (also bundled: `-xc`, `-ec`)."""
    return [args[i + 1] for i, arg in enumerate(args[:-1]) if _SHELL_C.match(arg)]


def _git_sub(args: list) -> tuple:
    """`(sub-command, its arguments)` of a `git` call."""
    i = 0
    while i < len(args):
        if args[i] in ("-C", "-c", "--git-dir", "--work-tree", "--namespace"):
            i += 2
        elif args[i].startswith("-"):
            i += 1
        else:
            return args[i], args[i + 1:]
    return "", []


def _truncates(command: str) -> bool:
    """A command that is only a redirection (`> f`, `: > f`, `true > f`, `cat /dev/null > f`) empties the file."""
    try:
        lexer = shlex.shlex(command.replace("\n", " ; "), posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        lexer.commenters = ""
        tokens = list(lexer)
    except ValueError:
        return False
    words, clobbers = [], False
    for token in tokens + [";"]:
        if token in _SEPARATORS:
            if clobbers and words in ([], [":"], ["true"], ["false"], ["cat", "/dev/null"]):
                return True
            words, clobbers = [], False
        elif token in (">", ">|"):
            clobbers = True
            words.append(None)
        elif words and words[-1] is None:
            words.pop()                              # the redirect's target
        elif not all(ch in "<>&|" for ch in token):
            words.append(token)
    return False


def _argv_deletes(argv: list, depth: int) -> bool:
    try:
        argv, _, _ = _peel(argv)
    except _Unseen:
        return False                                 # `_segment` reports an option it cannot parse
    if not argv:
        return False
    name, rest = os.path.basename(argv[0]), argv[1:]
    if name in _DELETERS:
        return True
    if name == "rsync":
        return any(re.match(r"--(?:del\b|delete|remove-source-files)", a) for a in rest)
    if name == "git":
        sub, args = _git_sub(rest)
        force = any(a == "--force" or (a.startswith("-") and not a.startswith("--") and "f" in a) for a in args)
        return force and sub in ("clean", "rm")
    if name == "find":
        return "-delete" in rest or any(_argv_deletes(cmd, depth + 1) for cmd in _exec_commands(rest))
    if name == "xargs":
        try:
            return _argv_deletes(_opts(rest, _XARGS, name)[0], depth + 1)
        except _Unseen:
            return False
    if name in ("eval", "watch"):
        if name == "watch":
            try:
                rest = _opts(rest, _WATCH, name)[0]
            except _Unseen:
                return False
        return _deletes(" ".join(rest), depth + 1)
    if name in _SHELLS:
        return any(_deletes(code, depth + 1) for code in _shell_code(rest))
    return False


def _deletes(command: str, depth: int = 0) -> bool:
    """Whether any simple command in `command` removes or empties files: `rm`,
    `unlink`, `shred`, `truncate`, `find -delete` / `-exec rm`, `xargs rm`,
    `git clean -f`, `git rm -f`, `rsync --delete`, a bare `> file`, also behind
    wrappers, shell keywords and inside `bash -c '...'` and `eval`. Text it
    cannot take apart counts as yes."""
    if depth > _MAX_DEPTH:
        return True
    return _truncates(command) or any(_argv_deletes(argv, depth) for argv in _words(command))


def hard_ask(tool: str, tool_input: dict, cwd: str) -> str | None:
    """The reason this call must always get a card, or None. (D1805)"""
    if tool == "Bash":
        command = tool_input.get("command")
        if not isinstance(command, str):
            return "unreadable command"
        for why, rx in _HARD_COMMAND_RULES:
            if rx.search(command):
                return why
        if _SECRET_RE.search(command):
            return "touches credentials"
        if _deletes(command) and not _safe_command(command, cwd):
            return DELETE_RULE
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
        # `-v` tags each file; only `H` (cached, nothing hidden) counts, so a file marked
        # assume-unchanged (`h`) or skip-worktree (`S`) never passes as clean.
        tracked = subprocess.run(base + ["ls-files", "-v", "--error-unmatch", "--"] + files,
                                 capture_output=True, timeout=_GIT_TIMEOUT, env=env)
        lines = tracked.stdout.decode("utf-8", "replace").splitlines()
        if tracked.returncode != 0 or not lines or any(not line.startswith("H ") for line in lines):
            return False
        status = subprocess.run(base + ["status", "--porcelain", "--"] + files,
                                capture_output=True, timeout=_GIT_TIMEOUT, env=env)
    except (OSError, subprocess.SubprocessError):
        return False
    return status.returncode == 0 and not status.stdout.strip()


def _safe_rm(args: list, cwd: str) -> bool:
    """`rm` of literal paths that are regular files inside `cwd`, tracked by git
    and unchanged, so a removal is one `git checkout` from undone (D1809). Only `-f`/`-v`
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


# --- 2b. the code a shell command runs (D1808) -------------------------------------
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


class _Rule(_Unseen):
    """Code that is shown but trips a hard rule; `rule` is the rule's reason."""

    def __init__(self, rule: str, message: str):
        super().__init__(message)
        self.rule = rule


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
    "shell": (("-o", "+o", "-O", "+O", "--rcfile", "--init-file"), ("-c", "-lc", "-ic", "-cl")),
}
_PKG_MANAGERS = frozenset({"npm", "pnpm", "yarn", "bun"})
_PKG_SHORTHANDS = frozenset({"test", "t", "start", "stop", "restart", "build"})
#: Options that run a package manager in a workspace, or in several at once: the
#: script that runs is not the root one, so it is never read (also `--x=y`, `-xy`).
_PKG_ELSEWHERE = ("--filter", "-F", "--filter-prod", "--workspace", "-w", "--workspace-root", "-W")
_PKG_MANY = frozenset({"-r", "--recursive", "--workspaces", "-ws"})
#: Options that name the folder a command runs in; fine only when it is the working folder itself.
_MOVE_FLAGS = ("--prefix", "-C", "--cwd", "--dir", "--directory", "--cd", "--project")
#: Sub-commands that run a package nobody has read, or a workspace's script.
_PKG_UNSEEN = frozenset({"exec", "dlx", "x", "create", "workspace", "workspaces"})
_INSTALLS = frozenset({"install", "i", "ci", "add", "install-test", "it", "install-ci-test", "cit", "update", "up",
                       "upgrade", "remove", "rm", "uninstall", "un", "unlink", "dedupe", "prune", "link", "ln"})
_LIFECYCLE = ("preinstall", "install", "postinstall", "prepare")
#: Variables that change what code a program loads.
_LOAD_ENV = re.compile(
    r"(?:PYTHON(?:STARTUP|PATH|HOME|USERBASE|INSPECT)|NODE_(?:OPTIONS|PATH)|LD_(?:PRELOAD|LIBRARY_PATH|AUDIT)"
    r"|DYLD_\w+|RUBY(?:OPT|LIB)|PERL5(?:OPT|LIB)|BASH_ENV|ENV|PATH|IFS"
    # programs a tool starts for itself
    r"|MAKEFILES|MAKEFLAGS|MFLAGS|GNUMAKEFLAGS|GIT_(?:EXTERNAL_DIFF|SSH|SSH_COMMAND|ASKPASS|PAGER|EDITOR"
    r"|SEQUENCE_EDITOR|PROXY_COMMAND|CONFIG_\w+|EXEC_PATH|TEMPLATE_DIR)|SSH_ASKPASS|PAGER|EDITOR|VISUAL"
    r"|BUN_\w+|(?i:npm_config_\w+|yarn_\w+))\Z")
#: Interpreter -> flags whose value is a local file the program loads before its own code.
_PRELOAD = {"node": ("-r", "--require", "--import", "--loader", "--experimental-loader"),
            "nodejs": ("-r", "--require", "--import", "--loader", "--experimental-loader"),
            "tsx": ("-r", "--require", "--import"), "ruby": ("-r",)}
#: Interpreter -> flags that add a folder to the load path.
_LOADPATH = {"ruby": ("-I",), "perl": ("-I",)}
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
        self.moved = ""             # why relative paths stop meaning the folder (set by a `cd`)
        self.where = cwd            # the folder the command is in now ("" once a `cd` goes somewhere unknown)

    def add(self, label: str, body: str) -> None:
        self.size += len(label) + len(body)
        if self.size > _CODE_CAP:
            raise _Unseen("the code it runs is too long to read whole")
        self.blocks.append("--- %s ---\n%s" % (label, body.rstrip("\n")))

    # -- files
    def guard(self) -> None:
        """Refuse to resolve code once the command has moved to another folder."""
        if self.moved:
            raise _Unseen(self.moved)

    def read(self, path: str) -> tuple:
        """`(real path, path relative to the folder, text)` of a text file inside the folder."""
        self.guard()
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

    def file(self, path: str, role: str = "file", shell=None, depth: int = 0) -> str:
        """Show a file. `shell` says it is run by a shell (None: by its shebang or name);
        a shell body is a command like any other: the hard rules judge it and what it
        starts is resolved in turn."""
        real, rel, text = self.read(path)
        if real not in self.files:
            self.files.add(real)
            self.add("%s %s (%s)" % (role, rel, self.state(real)), text)
            if shell if shell is not None else _looks_shell(rel, text):
                _command(self, text, depth + 1)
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


_SHELL_SHEBANG = re.compile(r"#!\s*(?:\S*/)?(?:env\s+(?:-\S+\s+)*)?(?:ba|z|da|k)?sh\b")


def _looks_shell(rel: str, text: str) -> bool:
    return bool(_SHELL_SHEBANG.match(text) or rel.endswith((".sh", ".bash", ".zsh", ".ksh")))


def _body_rules(seen: _Seen, text: str) -> None:
    """A shell body the command runs is a command like any other: the same hard
    rules (credentials, sudo, deletes git cannot restore ...) judge it, in the
    folder it runs in."""
    why = hard_ask("Bash", {"command": text}, seen.cwd)
    if why:
        raise _Rule(why, "a script it runs trips a rule: %s" % why)


def _is_cwd(seen: _Seen, target: str, base: str = "") -> bool:
    """Whether the literal path `target` (relative to `base`, default the working folder) is the working folder itself."""
    if not target or re.search(r"[$`*?\[\]{}~]", target):
        return False
    try:
        return os.path.realpath(os.path.join(base or seen.cwd, target)) == os.path.realpath(seen.cwd)
    except (OSError, ValueError):
        return False


def _moves(seen: _Seen, tool: str, args: list) -> None:
    """Raise when an option makes `tool` run somewhere other than the working folder."""
    for i, arg in enumerate(args):
        if arg == "--":
            return
        for flag in _MOVE_FLAGS:
            if arg == flag:
                value = args[i + 1] if i + 1 < len(args) else ""
            elif arg.startswith(flag + "="):
                value = arg.split("=", 1)[1]
            elif len(flag) == 2 and arg.startswith(flag):
                value = arg[2:]                      # `-Csub`
            else:
                continue
            if not _is_cwd(seen, value):
                raise _Unseen("%s runs in another folder" % tool)


def _package_scripts(seen: _Seen) -> dict:
    try:
        _, _, text = seen.read("package.json")
        scripts = json.loads(text).get("scripts")
    except (ValueError, AttributeError):
        raise _Unseen("package.json cannot be read") from None
    return {k: v for k, v in scripts.items() if isinstance(v, str)} if isinstance(scripts, dict) else {}


def _show_scripts(seen: _Seen, scripts: dict, keys, depth: int) -> None:
    for key in keys:
        if key in scripts:
            seen.add("package.json script %s (%s)" % (key, seen.state(os.path.realpath(
                os.path.join(seen.cwd, "package.json")))), scripts[key])
            _command(seen, scripts[key], depth + 1)


def _package_script(seen: _Seen, name: str, depth: int) -> None:
    scripts = _package_scripts(seen)
    if name not in scripts:
        raise _Unseen("package.json has no script %r" % name)
    _show_scripts(seen, scripts, ("pre" + name, name, "post" + name), depth)


def _lifecycle(seen: _Seen, tool: str, depth: int) -> None:
    """An install runs the project's own lifecycle scripts; show them (a dependency's own are not)."""
    if not os.path.isfile(os.path.join(seen.cwd, "package.json")):
        return
    keys = list(_LIFECYCLE)
    if tool == "npm":
        keys += ["prepublish", "preprepare", "postprepare"]
    _show_scripts(seen, _package_scripts(seen), keys, depth)


#: Targets that configure make instead of naming something to build.
_MAKE_SPECIAL = frozenset({".PHONY", ".SUFFIXES", ".DEFAULT", ".PRECIOUS", ".INTERMEDIATE", ".SECONDARY",
                           ".SECONDEXPANSION", ".DELETE_ON_ERROR", ".IGNORE", ".LOW_RESOLUTION_TIME", ".SILENT",
                           ".EXPORT_ALL_VARIABLES", ".NOTPARALLEL", ".ONESHELL", ".POSIX", ".WAIT"})
_MAKE_IMPLICIT = re.compile(r"%|\.\w+(?:\.\w+)?\Z")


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
        if all(t in _MAKE_SPECIAL for t in targets):
            continue
        for target in targets:
            rules.setdefault(target, ([], []))
            rules[target][0].extend(match.group(2).split())
        default = default or next((t for t in targets if not t.startswith(".") and "%" not in t), "")
        current = targets
    return rules, default


def _make(seen: _Seen, args: list, depth: int) -> None:
    seen.guard()
    _moves(seen, "make", args)
    makefile, targets, skip = "", [], False
    for i, arg in enumerate(args):
        if skip:
            skip = False
        elif arg in ("--include-dir", "-I") or arg.startswith(("--include-dir=", "-I")):
            raise _Unseen("make reads makefiles from another folder")
        elif _VAR_WORD.match(arg):
            raise _Unseen("make sets a variable on its command line")
        elif arg in ("-f", "--file", "--makefile"):
            makefile, skip = args[i + 1] if i + 1 < len(args) else "", True
        elif arg.startswith(("--file=", "--makefile=")):
            makefile = arg.split("=", 1)[1]
        elif arg == "-j" and i + 1 < len(args) and args[i + 1].isdigit():
            skip = True
        elif not arg.startswith("-"):
            targets.append(arg)
    if not makefile:
        makefile = next((n for n in ("GNUmakefile", "makefile", "Makefile")
                         if os.path.isfile(os.path.join(seen.cwd, n))), "")
    if not makefile:
        raise _Unseen("make has no Makefile to read")
    text = seen.read(makefile)[2]
    if re.search(r"^[ \t]*-?(?:s?include)\b", text, re.M):
        raise _Unseen("the Makefile includes other makefiles")
    if re.search(r"^[ \t]*(?:export\s+)?SHELL\s*[:?+]?=", text, re.M):
        raise _Unseen("the Makefile sets its own SHELL")
    rules, default = _make_rules(text)
    done: set = set()

    implicit = any(_MAKE_IMPLICIT.match(t) for t in rules)      # pattern and suffix rules

    def visit(target: str, level: int) -> None:
        if level and re.search(r"[$%*?\[\]|]", target):
            raise _Unseen("a Makefile prerequisite is not a literal name: %s" % target[:60])
        if target not in rules and level == 0:
            raise _Unseen("the Makefile has no target %r" % target)
        if target not in rules:
            if implicit or not os.path.isfile(os.path.join(seen.cwd, target)):
                raise _Unseen("a Makefile prerequisite has no rule that can be read: %s" % target[:60])
            return
        if target in done:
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
            line = line.lstrip("@-+ ")
            if re.match(r"\$(?!\(MAKE\)|\{MAKE\})", line):
                raise _Unseen("a recipe line starts with a variable")
            _command(seen, line, depth + 1)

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
    seen.guard()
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
        if arg in inline or (kind == "shell" and _SHELL_C.match(arg)):
            if kind == "shell" and i + 1 < len(args):
                _command(seen, args[i + 1], depth + 1)
            return                                  # inline code is in the command text
        if kind == "python" and arg == "-m" and i + 1 < len(args):
            module = args[i + 1]
            if module == "pytest":
                return _tests(seen, "pytest")
            seen.guard()
            base = module.replace(".", "/")
            for local in (base + ".py", base + "/__main__.py"):
                if os.path.isfile(os.path.join(seen.cwd, local)):
                    seen.file(local, "script", shell=False, depth=depth)
                    break
            return
        flag, _, attached = arg.partition("=")
        if kind == "perl" and arg.startswith(("-M", "-m")) and len(arg) > 2:
            _perl_module(seen, arg[2:])
            i += 1
            continue
        if kind == "perl" and arg in ("-M", "-m") and i + 1 < len(args):
            _perl_module(seen, args[i + 1])
            i += 2
            continue
        if arg in _LOADPATH.get(kind, ()) or (arg[:2] in _LOADPATH.get(kind, ()) and not arg.startswith("--")
                                              and len(arg) > 2):
            raise _Unseen("%s is given another folder to load code from" % kind)
        short = next((f for f in _PRELOAD.get(kind, ()) if len(f) == 2 and len(arg) > 2
                      and arg.startswith(f) and not arg.startswith("--")), "")
        if short:
            _preload(seen, kind, arg[2:])
            i += 1
            continue
        if flag in _PRELOAD.get(kind, ()) and (attached or i + 1 < len(args)):
            _preload(seen, kind, attached or args[i + 1])
            i += 1 if attached else 2
            continue
        if arg in takes_value:
            i += 2
            continue
        if arg == "-" or (kind == "shell" and arg == "-s"):
            if kind == "shell":
                raise _Unseen("a shell is given its commands on stdin")
            return                                  # stdin: a heredoc, in the command text
        if not arg.startswith("-"):
            seen.file(arg, "script", shell=(kind == "shell"), depth=depth)
            return
        i += 1
    if kind == "shell":
        raise _Unseen("a shell is given its commands on stdin")


def _preload(seen: _Seen, kind: str, name: str) -> None:
    """A file an interpreter loads before the program's own code. A bare package
    name resolves from a dependency, not from the folder, so it adds nothing."""
    candidates = [name] + ([name + ".rb"] if kind == "ruby" else [])
    pathlike = name.startswith(("./", "../", "/", "~")) or "://" in name or name.startswith("data:")
    for candidate in candidates:
        if os.path.isfile(os.path.join(seen.cwd, candidate)):
            seen.file(candidate, "preloaded file", shell=False)
            return
    if pathlike:
        seen.file(name, "preloaded file", shell=False)      # not there: cannot be shown, so it asks


def _perl_module(seen: _Seen, spec: str) -> None:
    """`-MFoo::Bar` loads `Foo/Bar.pm` when the folder has one."""
    module = re.match(r"-?([A-Za-z_][\w:]*)", spec)
    if module:
        rel = module.group(1).replace("::", "/") + ".pm"
        for base in ("", "lib/"):
            if os.path.isfile(os.path.join(seen.cwd, base + rel)):
                seen.file(base + rel, "preloaded file", shell=False)
                return


#: Options of a package manager that take no value. Any other option before the
#: sub-command could hide the sub-command behind its value, so it is unseen.
_PKG_FLAGS = frozenset({
    "-s", "--silent", "-q", "--quiet", "-d", "-dd", "-ddd", "--verbose", "-v", "--if-present", "--ignore-scripts",
    "--no-color", "--color", "-f", "--force", "-D", "--save-dev", "-S", "--save", "-E", "--save-exact", "-O",
    "--save-optional", "-P", "--save-prod", "--no-save", "--production", "--prod", "--frozen-lockfile",
    "--immutable", "--offline", "--prefer-offline", "--no-audit", "--no-fund", "--legacy-peer-deps", "-y", "--yes",
    "--no-progress", "--dry-run", "--json", "--watch", "--hot", "--bun", "--bail", "--pure-lockfile", "--exact",
    "--dev", "--optional"})
#: After these a package manager's own options sit between its words, so they are checked too.
_PKG_RUN = frozenset({"run", "run-script"})
#: Sub-commands that only read.
_PKG_READONLY = frozenset({"ls", "list", "ll", "la", "view", "v", "info", "show", "outdated", "why", "explain",
                           "help", "whoami", "ping", "bin", "root", "prefix", "search", "s", "find", "fund", "get",
                           "repo", "docs", "home", "bugs", "doctor", "pm"})


def _package_runner(seen: _Seen, tool: str, args: list, depth: int) -> None:
    own = args[:args.index("--")] if "--" in args else args      # after `--` the words are the script's
    for arg in own:
        if arg in _PKG_MANY or any(arg == f or arg.startswith(f + "=") or (
                len(f) == 2 and arg.startswith(f) and not arg.startswith("--"))
                for f in _PKG_ELSEWHERE):
            raise _Unseen("%s runs in another folder or several workspaces" % tool)
    words = []
    for arg in own:
        if arg.startswith("-") and arg != "-":
            if arg not in _PKG_FLAGS and (not words or words[0] in _PKG_RUN):
                raise _Unseen("%s is given an option that is not understood: %s" % (tool, arg[:40]))
        else:
            words.append(arg)
    if not words:
        if tool == "yarn":
            _lifecycle(seen, tool, depth)               # a bare `yarn` installs
        return
    first, rest = words[0], words[1:]
    if first in _PKG_UNSEEN:
        raise _Unseen("%s %s runs a package or workspace script that is not read" % (tool, first))
    if first in _INSTALLS:
        _lifecycle(seen, tool, depth)
    elif first in _PKG_RUN:
        if not rest:
            return
        name = rest[0]
        if os.path.isfile(os.path.join(seen.cwd, name)) or (tool == "bun" and name.endswith(_JS_EXT)):
            seen.file(name, "script", depth=depth)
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
        seen.file(first, "script", depth=depth)
    elif (tool != "npm" and os.path.isfile(os.path.join(seen.cwd, "package.json"))
          and first in _package_scripts(seen)):
        _package_script(seen, first, depth)
    elif first not in _PKG_READONLY:
        raise _Unseen("%s %s may run code that is not read" % (tool, first))


#: `uv` options that take no value, and those that take one.
_UV_FLAGS = frozenset({"--frozen", "--locked", "--no-sync", "--isolated", "--offline", "--no-project", "-q",
                       "--quiet", "-v", "--verbose", "--no-dev", "--all-extras", "--active", "--no-cache",
                       "--exact", "--inexact", "--no-editable", "--reinstall", "--refresh", "--all-groups",
                       "--no-progress", "--no-env-file"})
_UV_VALUED = frozenset({"--with", "--with-requirements", "-p", "--python", "--extra", "--group", "--package",
                        "--env-file", "--index", "--directory", "--project"})
_MOVING_PROGRAMS = frozenset({"make", "gmake", "uv", "cargo", "go", "deno"})


def _load_env(words: list) -> None:
    """Raise when a `VAR=value` word sets a variable that changes what code a program loads or starts."""
    for word in words:
        match = _VAR_WORD.match(word)
        if match and _LOAD_ENV.match(word[:match.end() - 1]):
            raise _Unseen("it sets %s, which changes what code is loaded" % word[:match.end() - 1])


def _cd(seen: _Seen, args: list, plain: bool = False) -> None:
    """(D1832: `seen.where` tracks the folder that bin lookup starts from.) A `cd`/`pushd` to somewhere other than the working folder: from here on a
    relative path does not mean the working folder, so no code is resolved.
    D1832: only a `cd` that runs in the top-level shell (`plain`) moves `seen.where`; one in a subshell,
    a pipeline, the background, `sh -c` or a script file leaves that shell's folder unchanged, so it forgets it."""
    if not plain:
        seen.where = ""
        seen.moved = "it changes folder first (cd), so the code it runs cannot be located"
        return
    words = [a for a in args if not a.startswith("-") or a == "-"]
    if len(words) == 1 and (seen.where or os.path.isabs(words[0])) and _is_cwd(seen, words[0], seen.where):
        seen.where = os.path.realpath(seen.cwd)     # D1832: a relative target is judged from where the shell is now
        return
    target = words[0] if len(words) == 1 else ""
    resolved = ""
    if target and not re.search(r"[$`*?\[\]{}~]", target) and target != "-":
        if os.path.isabs(target):
            resolved = os.path.realpath(target)
        elif seen.where:
            resolved = os.path.realpath(os.path.join(seen.where, target))
    if resolved and _within(resolved, seen.cwd) and os.path.isdir(resolved):
        seen.where = resolved
    else:
        seen.where = ""
    seen.moved = "it changes folder first (cd), so the code it runs cannot be located"


_BIN_NAME = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]*$")


def _local_bin(seen: _Seen, args: list) -> bool:
    """Whether `bunx`/`npx` runs a bin the project already installed: the
    first word is a plain name (no option before it, no version, no path) and
    `node_modules/.bin/<name>` exists in the current folder or an ancestor of it
    that is still inside the working folder. Nothing is downloaded then, so the
    call is rated like any other command rather than left unread (D1832). `pnpx`
    is `pnpm dlx`, which always downloads, so it never comes here."""
    if not args or not _BIN_NAME.match(args[0]) or not seen.where:
        return False
    name = args[0]
    folder = os.path.realpath(seen.where)
    while _within(folder, seen.cwd):
        bin_path = os.path.join(folder, "node_modules", ".bin", name)
        if os.path.isfile(bin_path) and os.access(bin_path, os.X_OK):
            return True
        parent = os.path.dirname(folder)
        if parent == folder:
            break
        folder = parent
    return False


def _segment(seen: _Seen, argv: list, depth: int, plain: bool = False) -> None:
    argv, assigns, folders = _peel(argv, seen.cwd)
    _load_env(assigns)
    if any(not _is_cwd(seen, folder) for folder in folders):
        seen.moved = "it changes folder first (env -C), so the code it runs cannot be located"
    if folders:
        seen.where = ""    # D1832: env -C/--chdir runs the program elsewhere, so bin lookup has no known folder
    if not argv:
        return
    if "$" in argv[0]:
        raise _Unseen("the command it runs is named by a variable")
    name, args = os.path.basename(argv[0]), argv[1:]
    if name in _OPAQUE:
        raise _Unseen("%s starts another command that is not read" % name)
    if ("/" in argv[0] and not _is_system_program(argv[0], seen.cwd) and not _PY_RE.match(name)
            and name not in _SHELLS and name not in _INTERPRETERS):
        # A program at a path shares only its name with the builtin or tool of that name.
        return seen.file(argv[0], "script", depth=depth)
    if name == "eval":
        return _command(seen, " ".join(args), depth + 1)
    if name == "watch":
        return _command(seen, " ".join(_opts(args, _WATCH, name)[0]), depth + 1)
    if name == "xargs":
        rest = _opts(args, _XARGS, name)[0]
        return _segment(seen, rest, depth) if rest else None
    if name == "find":
        if any(flag in args for flag in ("-execdir", "-okdir")):
            raise _Unseen("find runs the command from each matched file's folder, so the code it starts cannot be located")
        for cmd in _exec_commands(args):
            _segment(seen, cmd, depth)
        return
    if name in _PKG_MANAGERS or name in _MOVING_PROGRAMS or name in _TEST_RUNNERS:
        _moves(seen, name, args)
    if name in ("cd", "pushd", "popd", "chdir"):
        _cd(seen, args, plain and depth == 0)
    elif name in ("export", "declare", "typeset", "readonly"):
        _load_env(args)
    elif _PY_RE.match(name):
        _interpreter(seen, "python", args, depth)
    elif name in _SHELLS:
        _interpreter(seen, "shell", args, depth)
    elif name in _INTERPRETERS and name not in ("python", "shell"):
        _interpreter(seen, name, args, depth)
    elif name in ("source", "."):
        if args:
            seen.file(args[0], "script", shell=True, depth=depth)
    elif name == "deno":
        words = _positionals(args)
        if words[:1] == ["run"] and len(words) > 1:
            seen.file(words[1], "script", shell=False, depth=depth)
        elif words[:1] == ["task"]:
            raise _Unseen("deno tasks are not read")
    elif name in _PKG_MANAGERS:
        _package_runner(seen, name, args, depth)
    elif name in ("npx", "bunx", "pnpx"):
        if name == "pnpx" or not _local_bin(seen, args):    # D1832: pnpx is `pnpm dlx`, it always downloads
            raise _Unseen("%s runs a package that is not read" % name)
        _segment(seen, args, depth)    # D1832: the bin runs like a typed command (tsx reads its script, vitest its setup)
    elif name == "uv":
        words, i = [], 0
        while i < len(args) and len(words) < 2:      # the rest belongs to the program `uv run` starts
            arg = args[i]
            if arg.startswith("-") and arg != "-":
                flag = arg.split("=", 1)[0]
                if flag not in _UV_FLAGS and flag not in _UV_VALUED:
                    raise _Unseen("uv is given an option that is not understood: %s" % arg[:40])
                i += 2 if flag in _UV_VALUED and "=" not in arg else 1
            else:
                words.append(arg)
                i += 1
        if words[:1] == ["run"]:
            rest = words[1:]
            if rest and (rest[0].endswith(".py") or os.path.isfile(os.path.join(seen.cwd, rest[0]))):
                seen.file(rest[0], "script", depth=depth)
            elif rest:
                _segment(seen, args[args.index(rest[0]):], depth)
        elif words[:1] in (["tool"], ["x"]):
            raise _Unseen("uv tool runs a package that is not read")
    elif name in ("make", "gmake"):
        _make(seen, args, depth)
    elif name in _TEST_RUNNERS:
        _tests(seen, "pytest" if name == "py.test" else name)
    elif name in ("cargo", "go") and args[:1] == ["test"]:
        _tests(seen, name)


def _strip_comments(text: str) -> str:
    """`text` without its shell comments (a `#` that starts a word, outside quotes)."""
    out, quote, i = [], "", 0
    while i < len(text):
        ch = text[i]
        if quote:
            if ch == "\\" and quote == '"' and i + 1 < len(text):
                out.append(ch)
                i += 1
                ch = text[i]
            elif ch == quote:
                quote = ""
        elif ch == "\\" and i + 1 < len(text):
            out.append(ch)
            i += 1
            ch = text[i]
        elif ch in "'\"":
            quote = ch
        elif ch == "#" and (not out or out[-1] in " \t\n;&|("):
            while i < len(text) and text[i] != "\n":
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _words(text: str) -> list:
    """The command split into one argv per simple command."""
    return [words for words, _ in _stages(text)]


# D1832: a command next to one of these may not run (`||`), or runs outside the top-level shell's sequence.
_NOT_PLAIN = ("|", "|&", "&", "||")


def _stages(text: str) -> list:
    """`[(argv, plain)]`: each simple command, and whether it runs in the top-level shell
    (D1832: not in parentheses, a pipeline, the background or a command substitution),
    which is the only place a `cd` changes the folder later commands run in."""
    text = _strip_comments(text)
    nested = "$(" in text or "`" in text
    text = text.replace("$(MAKE)", "make").replace("${MAKE}", "make")
    text = text.replace("$(", " ; ").replace("`", " ; ").replace("\n", " ; ")
    try:
        lexer = shlex.shlex(text, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        lexer.commenters = ""
        tokens = list(lexer)
    except ValueError:
        return [(part.split(), False) for part in re.split(r"&&|\|\||[;|&()]", text) if part.strip()]
    stages, words, parens, before = [], [], 0, ""
    pieces = []
    for token in tokens:
        if token not in _SEPARATORS and all(ch in ";|&()" for ch in token):
            pieces += re.findall(r"&&|\|\||\|&|;;|[;|&()]", token)    # `);` arrives as one token
        else:
            pieces.append(token)
    for token in pieces:
        if token in _SEPARATORS:
            if words:
                stages.append([words, parens == 0 and not nested and before not in _NOT_PLAIN, token])
            words = []
            if token == "(":
                parens += 1
            elif token == ")":
                parens = max(0, parens - 1)
            before = token
        elif not all(ch in "<>&|;()" for ch in token):
            words.append(token)
    if words:
        stages.append([words, parens == 0 and not nested and before not in _NOT_PLAIN, ""])
    return [(words, plain and after not in _NOT_PLAIN) for words, plain, after in stages]


def _command(seen: _Seen, text: str, depth: int) -> None:
    if depth > _MAX_DEPTH:
        raise _Unseen("the commands nest too deeply to read")
    if depth > 0:
        # A package script or recipe line is a command like any other: the same hard rules apply.
        _body_rules(seen, text)
    for argv, plain in _stages(text):
        _segment(seen, argv, depth, plain)


def _resolve(command: str, cwd: str) -> tuple:
    """`(code, reason, rule)`: see `code_the_command_runs`; `rule` is the hard rule a shown body tripped."""
    seen = _Seen(cwd)
    try:
        _command(seen, command, 0)
    except _Rule as exc:
        return "\n\n".join(seen.blocks), str(exc), exc.rule
    except _Unseen as exc:
        return "", str(exc), ""
    except Exception:  # noqa: BLE001 — never fail open
        return "", "the code it runs could not be read", ""
    return "\n\n".join(seen.blocks), "", ""


def code_the_command_runs(command: str, cwd: str) -> tuple:
    """`(code, "")` for a shell command: the text of the script, package script,
    make recipe or test setup it starts ("" when it starts none). `(code, reason)`
    when the code shown trips a hard rule (`reason` says which); `("", reason)`
    when it starts code that cannot be shown whole. Either reason is an ask."""
    code, reason, _ = _resolve(command, cwd)
    return code, reason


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
        code, unseen, rule = _resolve(str(tool_input.get("command") or ""), cwd)
        if rule:
            return {"action": "ask", "why": "rule", "severity": "", "rule": rule, "unseen": unseen}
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
        where = gate["cwd"]
        if tool == "Bash" and isinstance(tool_input, dict):
            call_dir = tool_input.get("_cwd")
            if isinstance(call_dir, str) and call_dir:
                # The call names the folder it runs in: judge it there, and only inside the gate folder.
                if not _within(call_dir, where):
                    return {"action": "ask", "why": "unassessed", "severity": "",
                            "unseen": "it runs outside the working folder"}
                where = os.path.realpath(call_dir if os.path.isabs(call_dir) else os.path.join(where, call_dir))
            tool, tool_input = shell_call(tool_input.get("command"))
        return decide(tool, tool_input, cwd=where)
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
    """Put the severity the gate paid for on the card about to be raised, or, when
    the gate asked because it could not read the code, that reason (no severity)."""
    if verdict.get("severity"):
        data = {"severity": verdict["severity"]}
    elif verdict.get("unseen") and verdict.get("why") == "unassessed":
        data = {"asked_because": str(verdict["unseen"])}
    else:
        return
    try:
        _write_json(os.path.join(perm_dir, perm_id + ".risk.json"), data)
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
