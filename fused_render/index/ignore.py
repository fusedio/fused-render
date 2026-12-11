"""Prune rules for the scan: the user-editable ignore list, the hardcoded
device/synthetic-filesystem skips, and the structural home-tree guard.

Three layers, deliberately distinct:

  * `SKIP_DIRS` — never descended, on any platform. Devices and synthetic
    trees that hang, churn or duplicate the tree. Not a preference.
  * `IgnoreRules` — the user-editable list (defaults in `default_ignore()`).
    Dependency and build caches that are huge, machine-generated and useless
    to search. Pruning them is not a display filter: the walk never descends,
    so they cost no stat, no parquet row and no query time.
  * the LEAF rules (`LEAF_DIR_SUFFIXES`, `LEAF_DIR_NAMES`) — recorded as one
    opaque row and never listed. The middle ground between indexing a tree and
    pretending it isn't there: a macOS package or a `.git` directory is worth
    knowing about but never worth looking inside. Cheaper than an ignore rule,
    too, since ignore rules prune subdirectories but not the files sitting
    directly in the pruned directory.
  * `MountGuard` — the fused-render home trees (caches, sidecars, the index
    itself). The name is historical: it used to also guard the mounts
    dir, which no longer exists. The ignore list is user-editable, so the
    crawler ALSO refuses these paths structurally.

See specs/scan-ignore.md.
"""
import fnmatch
import hashlib
import os
import re

from fused_render import _platform
from fused_render.paths import canon as _canon


def norm(p: str, *, windows: bool | None = None) -> str:
    """Canonical path form for everything stored, matched, or compared:
    forward slashes, an upper-case drive letter (`fused_render.paths.canon`),
    no trailing slash (except a bare root). Windows accepts `/` in every
    filesystem call, so the canonical form stays usable as-is, which is why
    normalizing at the edges is enough and no code downstream needs to think
    about separators. See specs/platform.md.

    The identity off Windows. `windows` is injectable so the Windows form is
    tested on any host."""
    if _platform.IS_WINDOWS if windows is None else windows:
        # canon first: it knows `\\\\?\\C:\\x` and `\\\\server\\share`. The replace
        # after it covers a relative or drive-relative spelling.
        p = _canon(p).replace("\\", "/")
    return p


# Never descend into these — devices, synthetic filesystems and mount points
# that hang, churn, or duplicate the tree. The set is the union across
# platforms; an entry that doesn't exist on this OS simply never matches.
SKIP_DIRS = {
    # macOS: /System/Volumes duplicates the data volume already reachable via
    # firmlinks (/Users, /private, ...) and holds OS update snapshots.
    "/System/Volumes", "/Volumes", "/cores", "/Network", "/private/var/vm",
    # Linux: /proc and /sys are synthetic (recursive symlinks, blocking
    # pseudo-files); /run is volatile; /mnt and /media are user mounts, the
    # counterpart of macOS /Volumes.
    "/proc", "/sys", "/run", "/mnt", "/media",
    # both
    "/dev",
}

# The floor BOTH corpus sources share (server/walk.py imports this as
# WALK_IGNORE_DIRS). Search is answered by the live walk or by the index
# depending on whether a scan has reached the folder, so a name pruned by one
# and kept by the other makes results flip between two sources that are meant
# to be interchangeable.
#
# `.git` is deliberately NOT here — it is a LEAF dir (LEAF_DIR_NAMES below), so
# it gets one row and no contents rather than vanishing. Ignoring it would be
# strictly worse than the leaf rule even on cost grounds: ignore rules prune
# SUBdirectories but not files, so a pruned-tree `.git` would still contribute
# the ~15 loose files sitting directly in it (HEAD, config, index, …) and still
# pay to list the directory. A leaf dir is never listed at all.
SHARED_IGNORE_DIRS = (
    "node_modules", ".venv", "venv", "__pycache__", "site-packages",
)
# macOS package directories: ONE entry, never descended. Their internals are
# implementation details (Finder hides them too) and one Electron .app alone is
# thousands of files, which on a 200k-capped corpus is budget spent on rows
# nobody searches for — and, because search scores the whole relative path, on
# rows a matching package name would then rank ahead of real hits.
#
# Shared with server/walk.py (WALK_LEAF_DIR_SUFFIXES) for the same reason
# SHARED_IGNORE_DIRS is: search is answered by the live walk or by the index
# depending on whether a scan has reached the folder, so a rule applied by one
# and not the other flips results between two interchangeable sources. The
# dependency direction is server -> index; do not invert it.
LEAF_DIR_SUFFIXES = (".app", ".framework", ".bundle", ".photoslibrary")
# Leaf directories matched by EXACT NAME rather than by suffix.
#
# `.git` is one: the explorer's homepage lists this machine's git repositories,
# and making that a queryable index fact ("which dirs rows are named .git") beats
# the alternative of stat-ing every one of ~71k indexed directories for a `.git`
# child on every request. The leaf rule is what makes it nearly free — one row,
# no descent, so a repo's object database (routinely 10k+ files) stays out.
#
# Name equality, NOT an extra LEAF_DIR_SUFFIXES entry: that tuple is matched with
# `endswith`, and a bare repository is conventionally named `foo.git` — a suffix
# rule would record those as opaque leaves and hide their entire contents, which
# for a bare repo is the whole repository. `.git` as a NAME is unambiguous.
#
# Shared with server/walk.py (WALK_LEAF_DIR_NAMES) for the same reason
# LEAF_DIR_SUFFIXES is, and it matters more here: `.git` moved OUT of
# SHARED_IGNORE_DIRS to get this treatment, so a walk that kept pruning it would
# disagree with the index about whether `.git` exists at all.
LEAF_DIR_NAMES = (".git",)


def is_leaf_dir(path: str) -> bool:
    """Whether `path` is a leaf directory — recorded, but never descended.

    A macOS package (LEAF_DIR_SUFFIXES) or a directory whose name is one of
    LEAF_DIR_NAMES (`.git`). Both are opaque for the same reason: the contents
    are machine-managed implementation detail nobody searches for, while the
    directory's own existence is worth a row."""
    tail = path.rpartition("/")[2].lower()
    return tail in LEAF_DIR_NAMES or tail.endswith(LEAF_DIR_SUFFIXES)


def ignored_for_index(rules: "IgnoreRules", path: str, *, tree: bool) -> bool:
    """THE question every ignore gate asks: does the ignore list forbid a
    `dirs.parquet` ROW for `path`?

    This is the single definition, and it exists because there are THREE gates
    that filter by the ignore list (specs/scan-ignore.md §3) and the leaf
    exemption has to mean the same thing at all of them:

      * `scan.keep_subdirs`     — subdirs handed on by a walk        (tree=False)
      * `store.load_dir_cache`  — cached rows read back from parquet (tree=True)
      * `scan._run_fsevents`    — paths named by the OS journal      (tree=True)

    Applying it at only one of those is not a partial fix, it is a DATA LOSS bug:
    `keep_subdirs` alone let a full rescan write `.git` rows for a config that
    names `.git`, and then the next incremental pass — where the cache filter
    decides what is carried forward and the journal gate decides what is
    re-added — dropped every one of them. A user whose Repos tab worked lost it
    on the next scan. Same shape as the walk/index parity bug and the
    canonical_root drift: one rule, several implementations, silent disagreement.

    `tree` is about what the CALLER knows, not about the rule:
      * False — the path came from a walk that already vetted its ancestors, so
        only its own name is in question. Deliberately NOT the tree test: a scan
        root that itself sits inside a directory matching an ignore NAME (say
        `~/venv/myproject`) would otherwise have every path under it forbidden.
      * True — the path arrived without its ancestors being checked (a cached
        row, a journal entry), so an ignored ANCESTOR forbids it too.

    The leaf exemption is applied once, here: a leaf dir is never forbidden by a
    verdict on its OWN name (see `keep_subdirs` for why — the ignore list can
    only delete the row, never save any work), but ancestors keep their veto, so
    `<repo>/.git` survives an entry naming `.git` while
    `node_modules/pkg/.git` does not.
    """
    if is_leaf_dir(path):
        if not tree:
            # Its own name is the only thing in question, and a leaf is exempt
            # from that.
            return False
        parent = path.rpartition("/")[0]
        return bool(parent) and rules.is_ignored_tree(parent)
    return rules.is_ignored_tree(path) if tree else rules.is_ignored(path)


def is_inside_leaf_dir(path: str) -> bool:
    """Whether any ANCESTOR of `path` is a leaf directory — i.e. whether the
    leaf rule means this path should not exist as a row at all.

    `is_leaf_dir` is enough wherever descent is what's being decided: a walk
    that refuses to list `Foo.app` never reaches anything below it. Callers that
    are handed a path instead of descending to it — the FSEvents fast path
    (scan._run_fsevents), the coverage test in query.search_under — see package
    internals directly and need this test, because the final component of
    `Foo.app/Contents/Resources` says nothing about the package above it. `.git`
    makes this path hotter, not different: an active repo writes under
    `.git/objects` constantly, so the journal names those directories on almost
    every incremental run.

    Ancestors ONLY: a final component that is itself a leaf is is_leaf_dir's
    business, and that one gets RECORDED where these get dropped. Pure string
    work on purpose — it runs once per journal-reported directory, so it must
    not stat anything. Paths are `norm`ed, so "/" is the only separator."""
    head, _, _ = path.rpartition("/")
    return any(part.lower() in LEAF_DIR_NAMES
               or part.lower().endswith(LEAF_DIR_SUFFIXES)
               for part in head.split("/"))


# The index prunes MORE than the floor, and may: a scan is a background crawl
# of the whole home, where these caches are pure cost. The walk cannot use the
# same list — it only ever covers whatever folder is on screen, where a false
# positive is a visibly missing file, not a silent gap in a background corpus —
# so it stays conservative and this list is user-editable rather than baked
# into the walk's own floor.
#
# Generic build-output names (`dist`, `build`, `out`, `target`, `coverage`,
# `vendor`) are included even though a project can legitimately have a
# same-named folder full of real content: with nothing left to defer to a
# repo's own `.gitignore` for, these are the only mitigation against a build
# tree's tens of thousands of generated files flooding search, and the
# tradeoff favors a smaller index over a home-directory scan that indexes
# every `node_modules`-sized `dist/` on the machine. Editable per project via
# the ignore-list config for anyone who keeps real content under one of these
# names.
DEFAULT_IGNORE_NAMES = [
    *SHARED_IGNORE_DIRS,
    ".svn", ".hg", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".tox",
    ".gradle", ".terraform", ".next", ".nuxt", ".parcel-cache", ".turbo",
    ".cache", "Pods", ".Trash", "*.egg-info",
    "dist", "build", "out", "target", "coverage", "vendor",
    # Cache folders that live OUTSIDE `~/Library/Caches` / `.cache`, which is
    # where most of a home directory's churn actually sits. Bare names on
    # purpose: the same Chromium/Electron folder names appear under
    # `~/Library/Application Support` (macOS), `~/.config` (Linux) and
    # `~/AppData/Local` (Windows), so one entry covers all three, and the
    # watcher drops events under them before it ever plans a rescan — a
    # browser profile writing its disk cache every few seconds no longer
    # re-triggers "rescanning .../Chrome/Profile 3" (seen on a 16 GB machine
    # at ~8 rescans/min). Capitalized forms only: a lowercase `cache` is real
    # source in plenty of repos (`src/cache/`), and a name prunes at any depth.
    #   Chromium / Electron (Chrome, Brave, Slack, VS Code, WhatsApp, …)
    "Cache", "Code Cache", "GPUCache", "DawnCache", "DawnGraphiteCache",
    "DawnWebGPUCache", "ShaderCache", "GrShaderCache", "CacheStorage",
    "Cache_Data", "CachedData", "CachedExtensionVSIXs",
    #   macOS sandboxed apps (`~/Library/Containers/*/Data/Library/Caches`,
    #   `~/Library/Group Containers/*/Library/Caches`) and Xcode's build cache
    "Caches", "DerivedData",
    #   package-manager stores: npm's `~/.npm/_cacache`, pnpm's content store
    "_cacache", ".pnpm-store",
    # An app's own state folder (D548). It belongs here for the same reason
    # `.cache` does, only more so: `~/Fused` IS indexed, and `.fused/cache/` is
    # an app-managed dir with no size bound at all — one page caching tiles or
    # model responses could spend the whole 200k-row corpus on rows nobody
    # searches for. The app addresses its own files by path, never through the
    # index, so nothing is lost by making them invisible to search.
    ".fused",
]


# macOS `~/Library` subtrees that are pure machine churn: system daemons,
# widget timelines, browser/chat profiles and Spotlight's own store. None of
# them hold a file a user would search for by name, and all of them are
# written continuously. These are PATH patterns (they contain a slash), so
# each matches exactly that path — `~/Library` as a whole stays walkable, the
# way `default_ignore()`'s docstring insists — and `~`-relative so they are
# inert on Linux/Windows the same way `~/Library/Caches` is.
#
# Why they are here: a diagnostics bundle from a 16 GB machine running two
# app processes showed 1186 rescans in ~3 hours, 928 of them (78%) rooted
# under `~/Library`, each one a `fused_render.index.worker` process that
# loads the 1M-row index and compacts it. 44 of those workers were alive at
# once, swap sat at 4-17 GB and the server missed its own health pings for
# minutes at a time. The top roots, by rescan count, were:
#
#   212  Application Support/Google/Chrome   (profile writes)
#   225  WhatsApp containers: Data/Library (analytics, sqlite), Data/tmp,
#        Documents/cask (bloks stash), the group container's Preferences,
#        FieldStats2, fts — NOT Message/Media, which is the user's received
#        photos and files and stays indexed
#    79  Containers/com.apple.*Widget*/Data/SystemData (widget timelines)
#    43  Application Support/Slack
#    17  Metadata/CoreSpotlight
#    18  Biome/*
#    12  Daemon Containers
#    11  Application Support/AddressBook
#
# Bare `Cache`-style names in DEFAULT_IGNORE_NAMES already drop the cache
# subfolders of these apps; the profile roots themselves (History, Cookies,
# IndexedDB blobs, sqlite journals) are what still re-triggered a rescan every
# few seconds.
#
# Deliberately NARROW on the sandbox side. A container is where a sandboxed
# app keeps the user's own files — TextEdit saves to
# `Containers/com.apple.TextEdit/Data/Documents`, Notes attachments sit under
# `Group Containers/group.com.apple.notes` — so neither `Containers/com.apple.*`
# nor `Group Containers/group.com.apple.*` is acceptable as a pattern. What
# is listed is the per-container `Data/SystemData` (widget timelines,
# `com.apple.chrono`, written by every widget on a schedule) and `Data/tmp`
# (TemporaryItems) — the two subtrees of ANY container that are never user
# content — the specific Apple daemons the bundle showed re-triggering (none
# has a document folder), and for WhatsApp the exact churn subtrees rather
# than the container roots, so received media stays searchable. Same for
# Google: only Chrome's profile, not every Google app.
LIBRARY_CHURN_PATHS = [
    "~/Library/Preferences",
    "~/Library/Metadata",
    "~/Library/Biome",
    "~/Library/Daemon Containers",
    "~/Library/IdentityServices",
    "~/Library/HomeKit",
    "~/Library/KeyboardServices",
    "~/Library/Trial",
    "~/Library/Containers/*/Data/SystemData",
    "~/Library/Containers/com.apple.routined",
    "~/Library/Containers/com.apple.lighthouse.*",
    "~/Library/Group Containers/group.com.apple.icloud.searchpartyuseragent",
    "~/Library/Group Containers/group.com.apple.replicatord",
    "~/Library/Group Containers/group.com.apple.findmy.*",
    "~/Library/Group Containers/group.com.apple.siri.*",
    "~/Library/Group Containers/group.com.apple.PegasusConfiguration",
    "~/Library/Containers/*/Data/tmp",
    "~/Library/Containers/net.whatsapp.*/Data/Library",
    "~/Library/Containers/net.whatsapp.*/Data/Documents/cask",
    "~/Library/Group Containers/group.net.whatsapp.*/Library",
    "~/Library/Group Containers/group.net.whatsapp.*/FieldStats2",
    "~/Library/Group Containers/group.net.whatsapp.*/fts",
    "~/Library/Group Containers/group.net.whatsapp.*/fba_extentions_event_store",
    "~/Library/Application Support/Google/Chrome*",
    "~/Library/Application Support/Slack",
    "~/Library/Application Support/AddressBook",
]


def default_home_dirs() -> list[str]:
    """Every fused-render home this machine might have: the default one and,
    when it differs, whatever FUSED_RENDER_HOME points at.

    BOTH matter to the guard, not just the active one. A dev server, a test
    run, or a branch checkout redirects FUSED_RENDER_HOME — and then a scan of
    the user's home directory walks straight into the DEFAULT home, which the
    active config knows nothing about."""
    homes = [os.path.expanduser("~/.fused-render")]
    env = os.environ.get("FUSED_RENDER_HOME")
    if env:
        homes.append(env)
    return homes


def default_ignore() -> list[str]:
    """The starting ignore list, INCLUDING `~/Library/Caches` and the app's
    own log directory.

    `~/Library/Caches` is a PATH pattern (it contains a slash), so it matches
    that one path only — not the whole `~/Library` tree, which was tried on
    the parked focus-trigger branch and reverted for hiding legitimately
    indexed content (Library/Documents, Application Support files a user
    actually searches for). It is the macOS analogue of `.cache` in
    DEFAULT_IGNORE_NAMES: machine-generated churn, unbounded in size, that a
    background crawl gets nothing out of walking.

    The app's own log directory (`logs.log_dir()`, `~/Library/Logs/fused-render`
    on macOS) is the other path entry. Every request the server answers
    appends a line there, so a home-directory watch that keeps it sees the
    app's own output as "an in-app change" and plans a rescan of the log
    folder — a diagnostics bundle from a 16 GB machine showed 17 such rescans
    in a few hours, the single most-rescanned root after the home itself. On
    the other platforms the log dir sits under the fused-render home, which
    MountGuard already refuses; the entry is harmless there and the one line
    that makes macOS match. This entry keeps log ROWS out of the index; the
    thing that keeps the self-trigger loop shut is `watcher.make_dropped`,
    which refuses the log dir structurally — the way it does `cfg.dir` — so
    a saved config that never received this default, or a user clearing the
    list, cannot reopen it.

    A caveat worth stating rather than fixing here: `default_ignore()` is a
    `default_factory`, consulted only when the saved config has no `ignore`
    key. A user who ever pressed Save in the Indexing panel carries a frozen
    list from whenever they saved it and does not receive this pattern
    retroactively. Changing how saved configs merge in new defaults is a
    separate change."""
    from fused_render.logs import log_dir  # stdlib-only module; no cycle

    out = [norm(os.path.expanduser("~/Library/Caches")), norm(log_dir())]
    out += [norm(os.path.expanduser(p)) for p in LIBRARY_CHURN_PATHS]
    return DEFAULT_IGNORE_NAMES + out


def clean_patterns(pats) -> list[str]:
    """Trim, drop blanks/comments, dedupe — order preserved."""
    out, seen = [], set()
    for p in pats:
        p = str(p).strip().rstrip("/")
        if not p or p.startswith("#") or p in seen:
            continue
        seen.add(p)
        out.append(p)
    return out


def _path_regex(pat: str) -> str:
    """Glob source for a path pattern. `**/` spans any number of directory
    levels *including none* (so `~/.fr/**/cache` matches `~/.fr/cache` too),
    a lone `**` spans anything, and `*`/`?` stay inside one segment."""
    out, i, n = [], 0, len(pat)
    while i < n:
        c = pat[i]
        if c == "*":
            if pat[i:i + 3] == "**/":
                out.append("(?:[^/]+/)*")
                i += 3
                continue
            if pat[i:i + 2] == "**":
                out.append(".*")
                i += 2
                continue
            out.append("[^/]*")
        elif c == "?":
            out.append("[^/]")
        else:
            out.append(re.escape(c))
        i += 1
    return "".join(out)


def ignore_sig(pats) -> str:
    """Fingerprint of an ignore list, so a scan can tell whether the index it
    is updating was built under different rules (specs/scan-ignore.md §4)."""
    h = hashlib.sha1("\n".join(pats).encode("utf-8", "replace"))
    return h.hexdigest()


class IgnoreRules:
    """A compiled ignore list. Patterns are split by shape so the hot path is
    a set lookup for the common `node_modules`-style pattern."""

    def __init__(self, patterns):
        self.patterns = list(patterns)
        names, globs, paths = set(), [], []
        for p in self.patterns:
            # normalize first: a Windows-style pattern (C:\Users\me\x) must be
            # recognized as a path, not mistaken for a folder name
            p = norm(p)
            if "/" in p:
                paths.append(_path_regex(norm(os.path.expanduser(p))))
            elif any(c in p for c in "*?["):
                globs.append(p)
            else:
                names.add(p)
        self._names = names
        self._globs = globs
        if paths:
            alt = "|".join(paths)
            self._path = re.compile(f"(?:{alt})$").fullmatch
            self._path_tree = re.compile(f"(?:{alt})(?:/.*)?$").fullmatch
        else:
            self._path = None
            self._path_tree = None

    def _name_ignored(self, name: str) -> bool:
        if name in self._names:
            return True
        for g in self._globs:
            if fnmatch.fnmatch(name, g):
                return True
        return False

    def is_ignored(self, path: str) -> bool:
        """True when this directory path matches the ignore list. A bare name
        (`node_modules`) matches at any depth; a pattern with a slash
        (`~/Library/Caches`) matches that path only, glob syntax allowed."""
        if (self._names or self._globs) and self._name_ignored(path.rsplit("/", 1)[-1]):
            return True
        return bool(self._path and self._path(path))

    def is_ignored_tree(self, path: str) -> bool:
        """True when `path` is ignored *or* sits inside an ignored folder.
        Used where a path arrives out of nowhere (cached rows, the FSEvents
        journal) rather than from a walk that already pruned its parents."""
        if self._names or self._globs:
            for name in path.split("/"):
                if name and self._name_ignored(name):
                    return True
        return bool(self._path_tree and self._path_tree(path))

    def keep_subdirs(self, subdirs):
        return [s for s in subdirs
                if s not in SKIP_DIRS and not self.is_ignored(s)]

    def sig(self) -> str:
        """The fingerprint of everything that decides WHAT LANDS IN THE INDEX,
        which is what every caller actually means by this value: `scan.run_scan`
        drops its incremental cache when it changes, and the router's
        needs_rescan bit is the same comparison.

        So it covers the leaf-dir rules as well as the user's patterns. That is
        not decoration — `.git` moved from the ignore list to LEAF_DIR_NAMES,
        which turns "no `.git` rows" from a fact into a rule change, and an index
        built before it holds no `.git` rows at all. Without the leaf rules in
        here, that index's sig would still match and nothing would ever rescan
        it, so /api/git-repos would confidently report zero repositories forever.
        Including them makes the first scan after the upgrade a full rescan for
        everyone, and lets a reader detect a pre-rule index (routers/git_repos.py)
        instead of trusting it."""
        return ignore_sig([*self.patterns,
                           "\x00leaf-names=" + ",".join(LEAF_DIR_NAMES),
                           "\x00leaf-suffixes=" + ",".join(LEAF_DIR_SUFFIXES)])


class MountGuard:
    """Structural refusal of every path inside a fused-render home — the layer
    that survives a user emptying the ignore list.

    It blocks the WHOLE home tree. A home holds caches, sidecars and the index
    itself: none of it is user content anyone searches for.

    Hot-path cheap on purpose: the roots are resolved ONCE at construction and
    every per-directory decision is then a pure string comparison, no syscall.
    That matters at millions of directories, and it is sound because the walk
    never follows symlinks — so a guarded path is only ever reached by real
    descent, in the canonical form `blocks()` compares against.

    `blocks_root()` is the authoritative check for a path arriving from
    outside the walk (a scan root a user typed, which CAN be a symlink into
    a home); it pays a realpath to resolve exactly that case.

    This is one of two defences. The other — refusing to cross onto another
    filesystem at all (`scan.scan_dir_once`'s `root_dev`) — is what covers
    every mount nobody named: iCloud, SMB, an external disk."""

    def __init__(self, home_dirs=None):
        candidates = (list(home_dirs) if home_dirs is not None
                      else default_home_dirs())
        roots = set()
        for c in candidates:
            if not c:
                continue
            roots.add(os.path.abspath(c))
            try:
                roots.add(os.path.realpath(c))
            except OSError:  # unreadable: the abspath form still guards
                pass
        self.roots = tuple(sorted(roots))

    def blocks(self, path: str) -> bool:
        ap = os.path.abspath(path)
        return any(ap == r or ap.startswith(r + os.sep) for r in self.roots)

    def blocks_root(self, path: str) -> bool:
        """Whether a scan may start at `path` at all. Authoritative (follows
        symlinks) because a root is user-supplied, and paid once per run."""
        if self.blocks(path):
            return True
        try:
            return self.blocks(os.path.realpath(path))
        except OSError:
            return False
