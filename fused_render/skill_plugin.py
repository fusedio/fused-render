"""Assemble the canonical fused-render skills into a Claude Code **plugin root**
that fused-render owns outright, under ``home_dir()/skill-plugin/`` (D216).

Why a plugin root and not just skills written into the user's own Claude
config (D185, since replaced by ``user_plugin.py`` — D492): that sync is a *guess* about the machine, and every way it can miss is
silent. The dir it writes to may not be the one the CLI reads
(``CLAUDE_CONFIG_DIR`` set after we resolved it), a same-named user-authored
skill correctly makes us skip (marker ownership), the user may delete a skill
mid-session, and on a fresh install nothing guarantees the sync ran before the
first session did. In each case the session starts *without* the skill and
nothing says so — the model simply doesn't know the bridge contract and writes
an app against APIs that don't exist.

A directory plugin removes the guess. The sessions fused-render launches are
spawned by us, so we can hand the CLI the skills explicitly:
``claude --plugin-dir <root>`` loads them for that session only, from a path we
just wrote, regardless of the state of the user's ``~/.claude``. The plugin
loader wants a fixed shape::

    <root>/.claude-plugin/plugin.json     the manifest (plugin name, metadata)
    <root>/skills/<name>/SKILL.md         one dir per skill

and that shape is what this module builds. The repo root already *is* such a
root (committed ``.claude-plugin/plugin.json`` beside the committed ``skills/``,
which is what makes `claude plugin marketplace add fusedio/fused-render` work)
— but the end user almost never has the repo, so the same tree has to be
reassembled from whatever the install actually shipped.

Which skills go in, and where each comes from, is ``skill_sources.py``'s
answer (D490) — a scan of ``skills/`` rather than a list this module has to keep
in step with the other deliveries. It keeps D106's single-source rule, and the
manifest below follows the same order: the repo-level ``skills/`` +
``.claude-plugin/plugin.json`` win when resolvable (editable/dev installs —
always the current truth), else the packaged copies under
``fused_render/skills/`` that ``scripts/hatch_build.py`` writes at build time.
The packaged manifest deliberately sits at
``fused_render/skills/plugin.json`` — NOT in a packaged ``.claude-plugin/``
dir — so nothing in the wheel lives under a dot-prefixed path; the dotted dir
exists only in the assembled output, where we mkdir it ourselves. (A dotted
directory in a wheel is a packaging tripwire: it depends on how the build
backend's include globs treat hidden paths, and getting it wrong drops the file
from the wheel with no error at all — a field-only failure.)

The whole module is best-effort and never raises: callers are server startup and
scaffolding, and a chat that loads without the skill is still a working chat.
"""
import json
import logging
import os
import shutil
import subprocess
import tempfile
import time

from fused_render import _platform
from fused_render.shell.storage import home_dir
from fused_render.skill_sources import PACKAGED_SKILLS_DIR, skill_sources

logger = logging.getLogger(__name__)

# The assembled root's name under home_dir(), and the shape the CLI's plugin
# loader requires inside it. Named constants because both the templates that
# pass `--plugin-dir` (claude_agent/agent.py, which cannot import this
# module — SPEC PY-15) and the tests hard-code the same strings.
PLUGIN_SUBDIR = "skill-plugin"
MANIFEST_DIR = ".claude-plugin"
MANIFEST_NAME = "plugin.json"
SKILLS_SUBDIR = "skills"

# The env var that carries the answer to the templates (SPEC PY-15): the root to
# pass to `--plugin-dir`, or absent for "don't pass the flag". Set once before
# the server serves (`export_skill_plugin_env`, from `server.export_app_env`),
# read only by `templates/shared/appenv.py:skill_plugin_dir`.
PLUGIN_DIR_ENV = "FUSED_RENDER_SKILL_PLUGIN_DIR"

# Fingerprint of the sources the current output was built from, kept BESIDE the
# plugin root rather than inside it: the root is handed to a plugin loader, and
# bookkeeping of ours has no business being in a tree something else parses.
_STAMP_SUFFIX = ".stamp.json"

# The MANIFEST paths only — the skill source roots live in `skill_sources`,
# which is where both this module and the user-level sync read them from.
_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_REPO_MANIFEST = os.path.join(_REPO_ROOT, MANIFEST_DIR, MANIFEST_NAME)
_PACKAGED_MANIFEST = os.path.join(PACKAGED_SKILLS_DIR, MANIFEST_NAME)

# Used only when neither source ships a manifest — see `_manifest_text`. Keeping
# a plugin loadable matters more than keeping its metadata complete: without a
# manifest the whole root is ignored and the skills go with it.
_FALLBACK_MANIFEST = {
    "name": "fused-render",
    "description": "Skills for using and authoring fused-render.",
}


def plugin_dir() -> str:
    """The assembled plugin root: ``home_dir()/skill-plugin``.

    Under the app's own home dir (branch-nested like everything else there), so
    a branch build's skills can never be loaded into a baseline build's session.
    """
    return os.path.join(home_dir(), PLUGIN_SUBDIR)


def _stamp_path() -> str:
    return plugin_dir() + _STAMP_SUFFIX


def _manifest_source() -> str | None:
    """The manifest to copy, repo before packaged, or None if neither is
    there."""
    for path in (_REPO_MANIFEST, _PACKAGED_MANIFEST):
        if os.path.isfile(path):
            return path
    return None


def _manifest_text() -> str:
    """The manifest bytes to write. A real one is copied verbatim (so the
    published plugin's name and metadata are the single source); a synthesized
    minimum is the fallback, loudly, because reaching it means the build did not
    ship the file it was supposed to."""
    path = _manifest_source()
    if path is not None:
        try:
            with open(path, encoding="utf-8") as fh:
                return fh.read()
        except OSError as exc:
            logger.warning("could not read plugin manifest %s: %s", path, exc)
    else:
        logger.warning(
            "no %s/%s found in the repo or the installed package — the skill "
            "plugin gets a synthesized minimal manifest",
            MANIFEST_DIR, MANIFEST_NAME,
        )
    return json.dumps(_FALLBACK_MANIFEST, indent=2) + "\n"


def _fingerprint(sources: dict) -> str:
    """What the output was built from, as a comparable string: every source
    file's relative path, size and mtime, plus the manifest's.

    Cheap enough to run on every server start (a handful of markdown files) and
    it is what keeps the sync from rewriting the tree each time — the swap below
    deletes and recreates the root, and doing that under a session that is
    reading it is worth avoiding when nothing changed.
    """
    entries = []
    manifest = _manifest_source()
    for label, root in [("manifest", manifest)] + sorted(sources.items()):
        if root is None:
            entries.append([label, None])
            continue
        if os.path.isfile(root):
            st = os.stat(root)
            entries.append([label, "", st.st_size, int(st.st_mtime)])
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames.sort()
            for name in sorted(filenames):
                full = os.path.join(dirpath, name)
                rel = os.path.relpath(full, root).replace(os.sep, "/")
                try:
                    st = os.stat(full)
                except OSError:
                    continue
                entries.append([label, rel, st.st_size, int(st.st_mtime)])
    return json.dumps(entries, sort_keys=True)


def _is_loadable(root: str, expected=()) -> bool:
    """Whether `root` is a plugin the CLI would actually load. The caller returns
    None instead of a path that would make `claude --plugin-dir` fail on a tree
    we half-wrote.

    `expected` names the skills that must ALSO be present, and exists because the
    manifest alone is not evidence of a complete tree: a build interrupted between
    writing the manifest and copying the skills leaves a root that loads fine and
    teaches the model nothing. Pass it wherever a "yes" would be trusted — above
    all before the stamp short-circuit, which would otherwise keep handing out a
    gutted plugin until the sources happened to change again. Left empty on the
    failure paths on purpose: there, a partial tree is being compared against
    nothing at all, and some skills beat none.
    """
    if not os.path.isfile(os.path.join(root, MANIFEST_DIR, MANIFEST_NAME)):
        return False
    for name in expected:
        if not os.path.isfile(
                os.path.join(root, SKILLS_SUBDIR, name, "SKILL.md")):
            return False
    return True


# -- the WORKBENCH skills (canvas/UDF skills, a plugin we fetch but do not own) --
#
# A canvas clone's CLAUDE.md points the session at the canvas.toml format
# reference and friends. Those skills are the `workbench` plugin — published in
# the PUBLIC `fusedio/skills` repo, not shipped in this wheel — and the app hands
# them to a canvas session itself, per-run, over the same repeatable
# `--plugin-dir` mechanism it already uses for its own skills. Session-scoped,
# additive, and no mutation of the user's global Claude config.
#
# The root comes from a clone THIS APP OWNS, under `home_dir()`. It used to come
# from a scan of Claude Code's own plugin storage
# (`~/.claude/plugins/{marketplaces,cache}/<market>/workbench`), and that is gone
# for two reasons. First, the layout is Claude Code's private business and the
# only signal a scan has is the directory shape — so it cannot tell an installed
# plugin from an UNINSTALLED one: the uninstall leaves the cache dir behind,
# tombstoned with an `.orphaned_at` marker the scan knew nothing about, and the
# plugin the user removed came back. Second, discovery made the root a fact about
# the MACHINE, which invited handing it to every session; these skills belong to
# canvas clones alone — this server's own under `_canvases_root()`, or Fused
# Web's local ones under `~/Fused/canvas` (the gate lives in
# `claude_agent/agent.py:_in_workbench_root`, which is where both target paths
# are known). A clone we fetch is the opposite on both counts: its presence
# means we put it there, and its lifetime is ours.
#
# Rejected: `claude plugin install` (or a marketplace add). It would work, and it
# would load the workbench skills into EVERY `claude` on the machine — including
# the user's own unrelated sessions — which is precisely the leak the gate exists
# to prevent, and a mutation of their config we have no consent for.
#
# `--plugin-dir` is repeatable, which is what makes composing the two roots
# possible at all rather than having to merge trees.

# Publishes the root to the templates, exactly like PLUGIN_DIR_ENV. Absent means
# "nothing to hand" and the template passes no second flag.
WORKBENCH_PLUGIN_DIR_ENV = "FUSED_RENDER_WORKBENCH_PLUGIN_DIR"

# Explicit dev override, checked first and bypassing ALL fetching: point it
# straight at an existing plugin root (a local checkout of the skills repo, say)
# and that root is used as it is — never fetched into, never reset, never
# refreshed. Distinct from the export var above so the export never reads its own
# output.
WORKBENCH_PLUGIN_SRC_ENV = "FUSED_RENDER_WORKBENCH_PLUGIN"

# The skills a clone session is actually told to load — the evidence that a
# candidate root is the plugin we mean and not a same-named stub, and the reason
# `_is_loadable` takes an `expected` list at all.
WORKBENCH_SKILLS = ("canvas-toml", "fused-udfs", "json-ui-schemas",
                    "html-template-nodes", "fused-workbench-cli",
                    "canvas-comments", "fused-runtime", "fused-h3",
                    "fused-integrations")

# HTTPS, never SSH: a shipping user has no SSH key and no reason to have one, and
# an `ssh://` remote would fail on exactly the machines this feature exists for.
# The repo is public, so an anonymous shallow clone needs no credentials at all.
WORKBENCH_REPO_URL = "https://github.com/fusedio/skills.git"

# The clone's dir under home_dir(), and the plugin root INSIDE it. The repo holds
# several plugins; `workbench/` is the one whose `.claude-plugin/plugin.json` is
# named `workbench`, and that name is load-bearing: it is the skill prefix the
# seeded CLAUDE.md already writes (`workbench:canvas-toml`). Renaming the dir or
# rewriting the manifest would silently rename every skill the CLAUDE.md names.
WORKBENCH_CLONE_SUBDIR = "workbench-skills"
WORKBENCH_PLUGIN_SUBDIR = "workbench"

# How often an EXISTING, loadable clone may be refreshed. Hours, not minutes:
# these are format references that change on the scale of workbench releases, and
# the refresh runs on a user-visible request (POST /api/canvases/clone), where a
# needless network round trip is a stall the user sees. A skipped refresh costs
# nothing — a stale-but-complete plugin is a working plugin.
WORKBENCH_REFRESH_S = 6 * 3600

# How often to retry when NOTHING is published yet. A skipped retry is not free:
# there is no root at all, so the canvas session gets no `--plugin-dir` while the
# CLAUDE.md seeded beside it names `workbench:canvas-toml` and friends — skills
# that do not exist. Sharing the refresh interval put the new-user path (first
# canvas ever, one transient network failure) six hours from working, which is
# the exact scenario this whole mechanism exists for. Still bounded, because the
# stamp is written per ATTEMPT: a machine with no network retries once a minute
# at worst, not once per canvas clone.
WORKBENCH_RETRY_S = 60

# Beside the clone, not inside it: the clone is a git worktree and a plugin root,
# and bookkeeping of ours has no business being in a tree something else parses
# (and would show up as an untracked file the refresh has to reason about).
_WORKBENCH_STAMP_SUFFIX = ".fetched"


def fused_web_canvas_root() -> str:
    """`~/Fused/canvas` — Fused Web's (the sandbox/showcase app, a separate
    codebase) own local canvas-clones folder, `~/Fused/canvas/<name>`. Since
    2026-10-20 this server's own clones live UNDER it too, one folder per
    environment (`~/Fused/canvas/<env>/user/<name>`, `canvases.canvases_base()`),
    so the two gate roots coincide by default; a Fused Web canvas literally
    named `prod` or `unstable` would collide with those folders — accepted.
    Fused Web's tasks start via `fused.tasks.create` (routers/tasks.py
    `api_task_create`) rather than a canvas push, so a target under here never
    passes through `canvases.py` at all — but a session spawned against it
    still has a canvas.toml CLAUDE.md naming the same `workbench:*` skills, and
    `claude_agent/agent.py:_in_workbench_root` already gates `--plugin-dir` on
    this path as a second root alongside `canvases_root()`.

    Resolved at CALL time (`os.path.expanduser`, not module-import time), like
    every other HOME-relative path in this app, so a test can monkeypatch HOME
    and a real HOME change mid-process is honored.

    DELIBERATELY DUPLICATED by `claude_agent.agent._fused_web_canvas_root`: that
    module is a template (SPEC PY-15) and must not import `fused_render`, so it
    keeps its own copy of this path and the containment rule below — the same
    deliberate duplication `appenv.canvases_root` documents against
    `canvases.canvases_root`."""
    return os.path.expanduser(os.path.join("~", "Fused", "canvas"))


def in_fused_web_canvas_root(target: str) -> bool:
    """Whether `target` is inside `fused_web_canvas_root()`.

    The ONE containment rule server-side code shares for "is this a Fused Web
    canvas target" — `api_task_create` and the server-startup kick both call
    this rather than re-deriving it. Same four-step rule as
    `claude_agent.agent._path_is_inside` (abspath + realpath + normcase +
    commonpath), so both sides of the gate fail the same way under the same
    four conditions: a relative path, a symlinked component, a case-only
    difference, and a sibling that merely starts with the same characters
    (`~/Fused/canvas-evil` is NOT inside `~/Fused/canvas`). A path that cannot
    be resolved at all is treated as OUTSIDE."""
    if not target:
        return False
    try:
        root = os.path.normcase(os.path.realpath(
            os.path.abspath(fused_web_canvas_root())))
        path = os.path.normcase(os.path.realpath(os.path.abspath(target)))
        return os.path.commonpath([root, path]) == root
    except (OSError, ValueError):
        return False


# Bounded, because both run on a request path. A shallow clone of a handful of
# markdown files is a second or two on any working network; these are the "the
# network is a black hole" ceilings, not budgets.
_CLONE_TIMEOUT_S = 60
_FETCH_TIMEOUT_S = 30

_GIT_BIN = None


def _git_bin() -> str:
    """An ABSOLUTE git path, resolved once. Absolute is required, not tidy:
    CPython's subprocess forks unless `os.path.dirname(executable)` is truthy,
    and a fork in this process dies with SIGSEGV before exec — libproj is
    resident (the engine's import tree reaches pyproj) and PROJ's pthread_atfork
    child handler crashes. Same discipline, and the same reasoning, as
    `app_git.py`; see `tests/test_git_posix_spawn.py`."""
    # One resolver for the whole process — see app_git._git_bin.
    from fused_render.shell import git_tools
    return git_tools.git_bin()


def _git(args: list, timeout: int) -> subprocess.CompletedProcess:
    """One git invocation. `close_fds=False` (posix_spawn instead of fork, see
    `_git_bin`), no `cwd=` (a `cwd=` puts CPython back on the fork path — pass
    `-C <dir>` instead), and the module-wide text conventions.

    Raises OSError (git absent) or subprocess.TimeoutExpired; every caller
    treats both as "no root", which is a normal outcome."""
    return subprocess.run(
        [_git_bin(), *args],
        capture_output=True, text=True, timeout=timeout,
        encoding="utf-8", errors="replace",
        close_fds=False,
    )


def workbench_clone_dir() -> str:
    """Where the skills repo is cloned: ``home_dir()/workbench-skills``.

    Under the app's own home dir (branch-nested like everything else there), so
    a branch build's skills can never be loaded into a baseline build's
    session — the same rule as `plugin_dir()`."""
    return os.path.join(home_dir(), WORKBENCH_CLONE_SUBDIR)


def _stamp_file() -> str:
    return workbench_clone_dir() + _WORKBENCH_STAMP_SUFFIX


def workbench_plugin_root() -> str | None:
    """The workbench plugin root to hand a canvas session, or None — a pure
    filesystem question, no network, no subprocess.

    The dev override wins and is used verbatim. Otherwise it is
    ``<clone>/workbench``, and only if `_is_loadable` says the tree is really
    there: a root missing the very skills the CLAUDE.md names would load
    cleanly and teach the model nothing, which is the silent failure this whole
    mechanism exists to remove. An interrupted or half-fetched clone therefore
    reads as "nothing to hand" rather than as a plugin.
    """
    override = os.environ.get(WORKBENCH_PLUGIN_SRC_ENV)
    root = override or os.path.join(workbench_clone_dir(),
                                    WORKBENCH_PLUGIN_SUBDIR)
    try:
        return root if _is_loadable(root, WORKBENCH_SKILLS) else None
    except OSError:
        return None


def _attempt_due(published: bool) -> bool:
    """Whether git may be run again. No stamp (or an unreadable one) counts as
    due: no record of an attempt is exactly the case worth attempting.

    `published` — whether a loadable root exists right now — picks the interval,
    and that distinction is the whole point: skipping a refresh keeps a working
    plugin, while skipping a retry leaves the session with none."""
    interval = WORKBENCH_REFRESH_S if published else WORKBENCH_RETRY_S
    try:
        with open(_stamp_file(), encoding="utf-8") as fh:
            last = float(fh.read().strip())
    except (OSError, ValueError):
        return True
    return time.time() - last >= interval


def _stamp_attempt() -> None:
    try:
        os.makedirs(os.path.dirname(_stamp_file()), exist_ok=True)
        with open(_stamp_file(), "w", encoding="utf-8") as fh:
            fh.write("%d" % int(time.time()))
    except OSError as exc:
        logger.debug("could not write the workbench fetch stamp: %s", exc)


def _clone_workbench_skills(clone: str) -> None:
    """First fetch: shallow-clone into a private staging dir and swap it in only
    once it validates.

    Cloning straight into place would publish a half-written tree to whatever
    session starts mid-clone, and would leave a broken directory behind on
    failure that the next call would then have to distinguish from a good one.
    Staging makes both impossible: nothing is ever visible at `clone` except a
    tree that already passed `_is_loadable`.
    """
    parent = os.path.dirname(clone)
    os.makedirs(parent, exist_ok=True)
    staging = tempfile.mkdtemp(prefix=os.path.basename(clone) + ".new-",
                               dir=parent)
    try:
        dest = os.path.join(staging, "repo")
        proc = _git(["clone", "--depth", "1", WORKBENCH_REPO_URL, dest],
                    _CLONE_TIMEOUT_S)
        if proc.returncode != 0:
            logger.warning("could not clone the workbench skills (%s): %s",
                           proc.returncode, (proc.stderr or "").strip()[:400])
            return
        if not _is_loadable(os.path.join(dest, WORKBENCH_PLUGIN_SUBDIR),
                            WORKBENCH_SKILLS):
            logger.warning(
                "%s cloned but has no loadable %s/ plugin root — not publishing "
                "it", WORKBENCH_REPO_URL, WORKBENCH_PLUGIN_SUBDIR)
            return
        # Delete-then-rename for the same reason as the skill plugin's own swap:
        # os.replace refuses a non-empty destination directory on POSIX and
        # there is no atomic directory swap to have instead. Whatever sits at
        # `clone` is NOT loadable — the caller only takes this path when
        # `workbench_plugin_root()` is None, deliberately NOT on the shape of a
        # `.git` entry: a `.git` FILE is a perfectly normal repo (worktrees,
        # submodules), and testing for a `.git` DIRECTORY would have deleted a
        # loadable tree that merely had one. So nothing usable is thrown away.
        shutil.rmtree(clone, ignore_errors=True)
        _platform.replace(dest, clone)
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def _refresh_workbench_skills(clone: str) -> None:
    """Bring an existing clone up to origin's default branch.

    `fetch origin HEAD` + `reset --hard FETCH_HEAD` rather than a pull of a
    named branch: the branch name is the repo's business (and can be renamed
    without telling us), and a hard reset is what makes a clone that somehow
    went dirty or diverged self-heal instead of staying stuck forever. Failure
    is not repaired here — the tree that is already on disk keeps working, and
    a stale-but-complete plugin beats no plugin.
    """
    proc = _git(["-C", clone, "fetch", "--depth", "1", "origin", "HEAD"],
                _FETCH_TIMEOUT_S)
    if proc.returncode != 0:
        logger.debug("workbench skills fetch failed (%s): %s", proc.returncode,
                     (proc.stderr or "").strip()[:400])
        return
    proc = _git(["-C", clone, "reset", "--hard", "FETCH_HEAD"], _FETCH_TIMEOUT_S)
    if proc.returncode != 0:
        logger.debug("workbench skills reset failed (%s): %s", proc.returncode,
                     (proc.stderr or "").strip()[:400])


def fetch_workbench_skills() -> str | None:
    """Make sure the workbench skills are on disk, then return the root (or None).

    Best-effort and bounded in every direction, because the caller is a user
    request (POST /api/canvases/clone) that must succeed with or without this:
    explicit subprocess timeouts, never raises, git being absent is a normal
    "no root" outcome, and a failed fetch leaves whatever already validated
    exactly where it was.

    The dev override short-circuits everything — that root is the developer's,
    not ours to fetch into or reset.

    Which of the two git paths runs is decided by whether a loadable root is
    already published, not by the presence of a `.git` directory: "loadable" is
    the property that actually matters to a session, and it is the only premise
    under which the clone path's `rmtree` is safe.
    """
    if os.environ.get(WORKBENCH_PLUGIN_SRC_ENV):
        return workbench_plugin_root()
    published = workbench_plugin_root()
    clone = workbench_clone_dir()
    try:
        if not _attempt_due(published is not None):
            return published
        _stamp_attempt()
        if published is not None:
            # Refresh in place. If this tree turns out not to be a repo at all,
            # the fetch simply fails and the working tree stays — never deleted.
            _refresh_workbench_skills(clone)
        else:
            _clone_workbench_skills(clone)
    except Exception:  # noqa: BLE001 — including OSError (no git) and timeouts
        logger.warning("could not fetch the workbench skills", exc_info=True)
    return workbench_plugin_root()


# -- the fused-render splice of the workbench skills ----------------------------
#
# ONE skill source serves two readers (owner Q9, 2026-11-11): a standalone
# `claude` in a folder the user pulled by hand, and a fused-render session in a
# live clone that must never pull or push. The skills repo marks the difference
# in each `skills/*/SKILL.md`, never nested:
#
#   <!-- fused-render:strip -->      standalone-only guidance ("pull it first",
#   ...                              the push/pull table rows, --no-validate):
#   <!-- /fused-render:strip -->     deleted here, markers included. Both are
#                                    lines that are EXACTLY the marker.
#
#   <!-- fused-render:only (prose)   clone guidance, an HTML comment (invisible)
#   ...                              to every other reader: unwrapped here —
#   -->                              the opener (a line STARTING with the
#                                    marker, prose after it allowed, never
#                                    `-->`) and the closer (a line exactly
#                                    `-->`) deleted, body kept. The marker
#                                    quoted inside a prose line is not one.
#
# The clone is never edited (the fetch resets it): a spliced COPY is staged as
# an immutable GENERATION, `home_dir()/workbench-plugin/g-<content stamp>`, and
# that is what WORKBENCH_PLUGIN_DIR_ENV publishes. A changed source (a refresh
# moving the clone's HEAD, a dev override's edit) builds a NEW generation
# beside the live one and the export switches to it only once it is complete;
# the live one is never rewritten under a session reading it, and the one
# before is kept until the next switch. Only `skills/*/SKILL.md` is spliced —
# the plugin README describes the markers in prose and is copied verbatim like
# every other file.
WORKBENCH_STAGED_SUBDIR = "workbench-plugin"
_STRIP_OPEN = "<!-- fused-render:strip -->"
_STRIP_CLOSE = "<!-- /fused-render:strip -->"
_ONLY_OPEN = "<!-- fused-render:only"
_ONLY_CLOSE = "-->"
# Bumped when the splice rule itself changes, so the old rule's generation is
# not reused.
_SPLICE_VERSION = "2"
# The skills whose SKILL.md must carry the markers once the skills repo has
# the clone profile; without them the splice is a copy (logged once).
_MARKED_SKILLS = ("canvas-toml", "fused-workbench-cli")
_predate_logged = False


def _is_only_opener(line: str) -> bool:
    bare = line.lstrip()
    return bare.startswith(_ONLY_OPEN) and _ONLY_CLOSE not in bare


def splice_fused_render_markers(text: str) -> str:
    """`text` as a fused-render session reads it: strip blocks deleted, only
    blocks unwrapped (marker grammar above). An unterminated block runs to
    the end of the file (strip: dropped; only: kept)."""
    out: list[str] = []
    mode = "text"
    for line in text.splitlines(keepends=True):
        bare = line.rstrip("\r\n")
        if mode == "text":
            if bare == _STRIP_OPEN:
                mode = "strip"
            elif _is_only_opener(bare):
                mode = "only"
            else:
                out.append(line)
        elif mode == "strip":
            if bare == _STRIP_CLOSE:
                mode = "text"
        elif bare == _ONLY_CLOSE:
            mode = "text"
        else:
            out.append(line)
    return "".join(out)


def _has_markers(text: str) -> bool:
    return any(line.rstrip("\r\n") == _STRIP_OPEN or _is_only_opener(line.rstrip("\r\n"))
               for line in text.splitlines())


def workbench_staged_dir() -> str:
    """The folder holding the staged generations (`g-<stamp>`)."""
    return os.path.join(home_dir(), WORKBENCH_STAGED_SUBDIR)


def _tree_stamp(root: str) -> str:
    """The content of `root` (relpaths + sha256 of bytes, `.git` skipped) and
    the splice version — a few dozen markdown files, cheap on every export."""
    import hashlib

    digest = hashlib.sha256(_SPLICE_VERSION.encode())
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d != ".git")
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            try:
                with open(full, "rb") as fh:
                    data = fh.read()
            except OSError:
                continue
            digest.update(rel.encode() + b"\0" + hashlib.sha256(data).digest())
    return digest.hexdigest()


def _prune_generations(parent: str, keep: set[str]) -> None:
    try:
        names = os.listdir(parent)
    except OSError:
        return
    for name in names:
        path = os.path.join(parent, name)
        if name.startswith("g-") and path not in keep:
            shutil.rmtree(path, ignore_errors=True)


def stage_workbench_plugin(source: str) -> str | None:
    """The spliced generation of the workbench plugin at `source` (built
    when missing), or None when it could not be staged. Never raises."""
    global _predate_logged
    parent = workbench_staged_dir()
    staging = None
    try:
        os.makedirs(parent, exist_ok=True)
        staging = tempfile.mkdtemp(prefix=".new-", dir=parent)
        dest = os.path.join(staging, "root")
        shutil.copytree(source, dest, ignore=shutil.ignore_patterns(".git"))
        # Stamped from the COPY, so the name describes the bytes published
        # even when the source is edited mid-copy (a local skills folder).
        gen = os.path.join(parent, "g-" + _tree_stamp(dest)[:24])
        # Kept through this switch: the generation sessions were handed last.
        live = os.environ.get(WORKBENCH_PLUGIN_DIR_ENV) or ""
        keep = {gen} | ({live} if os.path.dirname(live) == parent else set())
        if _is_loadable(gen, WORKBENCH_SKILLS):
            _prune_generations(parent, keep)
            return gen
        skills = os.path.join(dest, SKILLS_SUBDIR)
        marked = False
        for name in sorted(os.listdir(skills)) if os.path.isdir(skills) else ():
            path = os.path.join(skills, name, "SKILL.md")
            if not os.path.isfile(path):
                continue
            with open(path, encoding="utf-8", newline="") as fh:
                text = fh.read()
            if name in _MARKED_SKILLS and _has_markers(text):
                marked = True
            spliced = splice_fused_render_markers(text)
            if spliced != text:
                with open(path, "w", encoding="utf-8", newline="") as fh:
                    fh.write(spliced)
        if not marked and not _predate_logged:
            _predate_logged = True
            logger.warning("workbench skills predate the clone profile: no fused-render "
                           "markers in %s; publishing them as they are",
                           ", ".join(f"{n}/SKILL.md" for n in _MARKED_SKILLS))
        if not _is_loadable(dest, WORKBENCH_SKILLS):
            logger.warning("the staged workbench plugin is not loadable; not publishing it")
            return live if live in keep and _is_loadable(live, WORKBENCH_SKILLS) else None
        try:
            _platform.replace(dest, gen)  # a fresh name: an atomic rename, never over a live tree
        except OSError:
            if not _is_loadable(gen, WORKBENCH_SKILLS):  # a concurrent stage won: fine
                raise
        _prune_generations(parent, keep)
        return gen
    except (OSError, UnicodeDecodeError, shutil.Error) as exc:
        logger.warning("could not stage the workbench plugin under %s: %s", parent, exc)
        live = os.environ.get(WORKBENCH_PLUGIN_DIR_ENV) or ""
        return (live if os.path.dirname(live) == parent and _is_loadable(live, WORKBENCH_SKILLS)
                else None)
    finally:
        if staging is not None:
            shutil.rmtree(staging, ignore_errors=True)


def export_workbench_plugin_env() -> str | None:
    """Publish the workbench plugin root for the sessions we spawn, or clear the
    var when there is none. Filesystem-only and never raises — same rules as
    `export_skill_plugin_env`, and for the same reason: this runs on the
    pre-bind startup path, where blocking is a server that failed to start.

    So it exports only a clone that ALREADY validated. Fetching one belongs on
    the canvases path (`sync_workbench_plugin`), where the feature is actually
    about to be used and where a slow network delays one request instead of the
    whole server's bind.

    What it exports is the SPLICED copy (`stage_workbench_plugin`), never the
    clone itself; the raw clone only when staging fails (some skills beat
    none — its standalone guidance is the cost).
    """
    try:
        root = workbench_plugin_root()
    except Exception:  # noqa: BLE001 — a lookup is never worth a failed start
        logger.warning("could not look for the workbench plugin", exc_info=True)
        root = None
    if root is None:
        os.environ.pop(WORKBENCH_PLUGIN_DIR_ENV, None)
        return None
    try:
        staged = stage_workbench_plugin(root)
    except Exception:  # noqa: BLE001 — never a failed start
        logger.warning("could not stage the workbench plugin", exc_info=True)
        staged = None
    root = staged or root
    os.environ[WORKBENCH_PLUGIN_DIR_ENV] = root
    return root


# -- retiring the LEGACY `fused` plugin ---------------------------------------
#
# Before the rename (D360) the canvas skills shipped as a `fused` plugin the user
# was told to install themselves, via a `fused claude plugin add` printed in the
# seeded CLAUDE.md of the day. That instruction is long gone and the app now hands
# the skills to a canvas session itself — but an install the user performed then
# is still installed NOW, globally, and its skills are stale copies of the ones
# under a live `workbench:` prefix.
#
# Stale skills are the worst failure shape available here, because they do not
# look like one: they load cleanly and teach a canvas.toml format that no longer
# exists. Worse, the old CLAUDE.md named the `fused:` prefix, so a clone seeded
# back then points its session straight at them. Disabling is therefore not
# tidying — it is the removal of a wrong answer that outranks the right one.
#
# This DOES mutate the user's global Claude config, which D360 refused to do for
# the install side and the refusal still stands there: adding skills to every
# session on the machine is a leak, and `--plugin-dir` exists so we never have
# to. Retiring a plugin the app itself told the user to install is the opposite
# transaction — we are taking back our own footprint, not planting a new one —
# and it is done in the narrowest, most reversible form there is:
#
#   * ONLY `fused@fused-marketplace`, matched exactly. Never a prefix or
#     marketplace-wide sweep: `agent-core@fused-marketplace` and friends are
#     live plugins from the same marketplace and none of our business.
#   * Only when the key is ALREADY present and truthy. A machine that never had
#     it keeps a settings.json we never touched — writing `false` for an absent
#     plugin would state on disk that something is installed-and-off when
#     nothing is installed at all.
#   * Flipped to `false`, never deleted. `false` is exactly what the
#     Preferences page's own toggle writes, so the plugin stays listed there and
#     one click puts it back; a delete would make it vanish with no trace of
#     what happened or how to undo it.
#
# Serialized through `claude_config.lib.config_lock()` — the same thread lock +
# flock pair the Preferences page takes — because that page can be rewriting
# settings.json from another request (or another process) at this exact moment,
# and a read-modify-write without it drops whichever change lost the race.
LEGACY_PLUGIN_ID = "fused@fused-marketplace"


def retire_legacy_fused_plugin() -> bool:
    """Disable the legacy `fused@fused-marketplace` plugin if it is enabled.

    True when this call flipped it, False for every other outcome — already off,
    never installed, or a config we could not read or write. Never raises: this
    runs beside the skills fetch on a canvas open, where nothing may fail the
    open, and a user whose Claude config we cannot parse still deserves a working
    canvas.

    Idempotent by construction (the second call finds it already `false` and
    writes nothing), so callers need no bookkeeping of their own.
    """
    try:
        from fused_render.claude_config import lib
    except Exception:  # noqa: BLE001 — never worth failing a caller over
        logger.debug("could not import the claude config helpers", exc_info=True)
        return False
    try:
        with lib.config_lock():
            settings = lib.read_settings()
            enabled = settings.get("enabledPlugins")
            if not isinstance(enabled, dict) or not enabled.get(LEGACY_PLUGIN_ID):
                return False
            settings["enabledPlugins"] = {**enabled, LEGACY_PLUGIN_ID: False}
            lib.write_json(lib.SETTINGS_PATH, settings)
    except Exception:  # noqa: BLE001 — a read-only Claude dir, malformed JSON…
        logger.warning("could not disable the legacy %s plugin",
                       LEGACY_PLUGIN_ID, exc_info=True)
        return False
    logger.info("disabled the legacy %s plugin: its canvas skills are stale "
                "copies of the workbench ones this app supplies itself",
                LEGACY_PLUGIN_ID)
    return True


def sync_workbench_plugin() -> str | None:
    """Fetch/refresh the skills clone and publish the resulting root.

    The canvases-scoped entry point: a fetch here picks up a skills release made
    since startup without a server restart, and costs nothing to the users who
    never open a canvas. Never raises — a canvas clone must still succeed when
    the fetch does not.
    """
    try:
        fetch_workbench_skills()
    except Exception:  # noqa: BLE001 — belt and braces; the fetch swallows too
        logger.warning("workbench skills fetch failed", exc_info=True)
    return export_workbench_plugin_env()


def _build(staging: str, sources: dict) -> None:
    shutil.rmtree(staging, ignore_errors=True)
    os.makedirs(os.path.join(staging, MANIFEST_DIR), exist_ok=True)
    with open(os.path.join(staging, MANIFEST_DIR, MANIFEST_NAME),
              "w", encoding="utf-8") as fh:
        fh.write(_manifest_text())
    for name, src in sources.items():
        shutil.copytree(src, os.path.join(staging, SKILLS_SUBDIR, name))


def sync_skill_plugin() -> str | None:
    """Build/refresh the plugin root and return its path, or None when there is
    nothing loadable there.

    Idempotent and quiet: unchanged sources short-circuit on the stamp, so the
    common case (every server start) touches no files. Never raises — a failure
    logs a warning and returns whatever is already on disk if that is loadable,
    because a stale-but-complete plugin beats no plugin.
    """
    root = plugin_dir()
    sources = skill_sources()
    if not sources:
        # Neither the repo nor the package has any skill to ship. Not a
        # scenario we can repair here; leave any previous build alone.
        logger.debug("no skill sources found; leaving %s as is", root)
        return root if _is_loadable(root) else None

    staging = None
    try:
        stamp = _fingerprint(sources)
        stamp_path = _stamp_path()
        if _is_loadable(root, sources):
            try:
                with open(stamp_path, encoding="utf-8") as fh:
                    if fh.read() == stamp:
                        return root
            except OSError:
                pass  # no stamp (or unreadable): rebuild

        # A staging directory NOBODY else can be building into. A fixed
        # `<root>.new` was a real race: `export_skill_plugin_env` is called from
        # the create-app and create-template routes, which FastAPI runs on a
        # threadpool, so two scaffolds at once could each rmtree the other's
        # half-copied staging and publish whichever fragment won. mkdtemp is the
        # cheap way to be unique across both processes and threads.
        os.makedirs(os.path.dirname(root), exist_ok=True)
        staging = tempfile.mkdtemp(prefix=os.path.basename(root) + ".new-",
                                   dir=os.path.dirname(root))
        _build(staging, sources)
        # Delete-then-rename, not a rename over the top: os.replace refuses a
        # non-empty destination directory on POSIX, and there is no atomic
        # directory swap to have instead. The window is a few milliseconds and
        # the only reader is a `claude` process starting up, which either sees
        # the old complete tree or the new one.
        shutil.rmtree(root, ignore_errors=True)
        _platform.replace(staging, root)
        staging = None
        with open(stamp_path, "w", encoding="utf-8") as fh:
            fh.write(stamp)
        return root
    except OSError as exc:
        logger.warning("could not assemble the skill plugin at %s: %s", root, exc)
        return root if _is_loadable(root) else None
    finally:
        # Ours alone, so this cannot take a concurrent build's tree with it.
        if staging is not None:
            shutil.rmtree(staging, ignore_errors=True)


# ------------------------------------------- handing the root to the sessions

def export_skill_plugin_env() -> str | None:
    """Sync the plugin root and publish it for the sessions we spawn; returns the
    exported path, or None when there was nothing to publish.

    Called from `server.export_app_env`, i.e. once before the server serves, so
    every child inherits it. `templates/shared/appenv.py:skill_plugin_dir` is the
    only reader; a template that finds it unset simply passes no flag.

    Filesystem work only — no CLI capability probe. `--plugin-dir` has shipped
    since the plugin system itself (CLI 2.0.12, Oct 2025) on a binary that
    auto-updates, so an install old enough to reject the flag is not a case worth
    paying for. It was paid for: this function used to run `claude --help` here,
    on the pre-bind path, and a cold 279MB binary could take longer to answer
    than the desktop supervisor's whole readiness budget — killing a server that
    was seconds from healthy, then showing the user a startup-failure dialog.
    """
    root = sync_skill_plugin()
    if root is None:
        os.environ.pop(PLUGIN_DIR_ENV, None)
        return None
    os.environ[PLUGIN_DIR_ENV] = root
    return root
