"""The Community tab's ladder and its one door (docs/CONTRIB_LOOP.md §19.2).

`status(app_dir)` is ONE composition read for an app's Community tab and
Share sheet: which rung the app stands on (1 On this Mac, 2 On GitHub, 3 In
the Marketplace), whose app it is (`role`/`reason`, §21), the GitHub facts
the rung-1 checklist and the rung-2 strip draw, the Marketplace listing
(§18.6, the ListingStrip's own answer), the App Doctor verdict the listing
gate applies, and the flags.

THE ROLE IS DERIVED HERE, ONCE (`role_of`, §21): owner | remixer |
collaborator | contributor | reader | trier | unknown (+ `reason` identity
| checking | no-record), from the record and the cached identity, no
network. `actions.facts` and `GET /api/contrib/app` read the same function
(`role_for`). READ SIDE ONLY: git decisions read `classify.kind_of` and
nothing else (§16.0 P1). `mine` (= role owner/remixer) stays one release
as an alias.

Nothing new is decided here: kind/role come from the record (`store`, the
ownership rule `classify` applies), the link from `share_app`, the listing
from `listing.view` + `actions_listing.decide`, the doctor from
`listing.doctor_blockers` — the same gate Publish refuses on.

A PAGE READ NEVER WAITS ON GITHUB. GitHub facts are cached reads
(`refresh.github_identity`, `gh.cached_identity`); the repository's
visibility is cached 10 min and, on a miss, looked up on the contrib
background lane (`refresh._submit`) while this read answers `null`. The rung
is read LIVE from the folder (origin on disk), not from the record: a
rebind running in the background must not make the ladder lag. With every
Community switch off it asks GitHub nothing (no visibility, no org role)
and the App Doctor verdict is computed only with the Marketplace switch on,
the one gate it feeds.

`publish_github(app_dir, name, visibility)` is rung 1 → 2 in one call:
`git init` when the folder is not a repository (an app inside the shared,
remote-less `<workspace>/local` repo gets one of its own: the folder leaves
the shared repo's index in one commit there, the nested state
`local_monorepo` already keeps for apps with a remote — `app_git._repo_scope`
commits into the nested repo from then on); refused when nested inside any
other repository; refused for a PUBLIC repository while App Doctor's
`secrets` row fails (or the doctor cannot run) — a SKIP (no check engine on
this machine) does not refuse; the commit identity from git config, else the gh
account's name and `<login>@users.noreply.github.com`; a first commit
"Initial commit" when there are none; then `github_setup.publish_start`,
whose record the client polls on `GET /api/github/publish`. Its done path
rebinds the record (`github_setup._after_publish` → `classify.rebind`).
"""
from __future__ import annotations

import logging
import os
import re
import subprocess
import tempfile
import threading
import time

from fused_render.contrib.jobs import PlainError

logger = logging.getLogger(__name__)

#: How long a repository's visibility is trusted (§19.2: 10 min).
VISIBILITY_TTL_S = 600.0
#: How long one App Doctor verdict is reused for an unchanged HEAD/tip.
DOCTOR_TTL_S = 30.0

NESTED = ("This app lives inside a bigger project on GitHub, so it can't have a "
          "repository of its own.")
NO_GH = "Install the GitHub CLI first."
SIGNED_OUT = "Sign in to GitHub first."
OFFLINE = "GitHub can't be reached right now. Try again in a moment."
HAS_REMOTE = "This app is already connected to a repository."
BUSY_PUBLISH = "A GitHub publish is already running. Wait for it to finish."
BUSY_SYNC = "Fused is busy saving this app. Try again in a moment."
BAD_VISIBILITY = "Choose public or private."
BAD_NAME = "Give the repository a name made of letters, numbers and dashes."
FIRST_COMMIT = "Initial commit"

#: The listing states that put an app on rung 3 besides `live`: a request
#: open on the index (`actions_listing.decide`).
RUNG3_STATES = ("live", "in-review", "needs-confirmation", "removing")

_vis_lock = threading.Lock()
_vis_cache: dict = {}  # repo.lower() -> (at, "public"|"private")
_doc_lock = threading.Lock()
_doc_cache: dict = {}  # key -> (at, stamp, {clear, failing})


# ------------------------------------------------------------------ helpers


def _git_bin() -> str:
    from fused_render.shell import git_tools

    return git_tools.git_bin()


def _git(root: str, *args: str, env: dict | None = None, identity: bool = False,
         timeout: float = 30.0):
    """One local git call, no hooks or fsmonitor; `(rc, out, err)` text, or
    None when git could not run. `identity`: Fused's own commit identity —
    the shared `local` repo's (app_git)."""
    from fused_render import git_upstream as gu

    ident = ("-c", "user.name=Fused", "-c", "user.email=apps@fused.io") if identity else ()
    try:
        p = subprocess.run(
            [_git_bin(), "-C", root, "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null",
             *ident, *args],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=timeout, close_fds=False, stdin=subprocess.DEVNULL,
            env={**os.environ, **gu._ENV, **(env or {})})
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    return p.returncode, (p.stdout or "").strip(), (p.stderr or "").strip()


def _ok(r) -> bool:
    return r is not None and r[0] == 0


def _must(r, what: str):
    if not _ok(r):
        logger.warning("ladder: git %s failed: %s", what, r[2] if r else "git did not run")
        raise PlainError(f"Couldn't {what}. Try again.", reason="failed")
    return r[1]


def slug(name: str) -> str:
    """A repository name from a folder name: lowercase, every run of other
    characters one `-`, no leading/trailing dash (§19.3's default)."""
    s = re.sub(r"[^a-z0-9]+", "-", (name or "").lower()).strip("-")
    return s[:100].strip("-")


def _flags() -> dict:
    """`{sources, marketplace}`. `marketplace` is the switch the listing
    routes gate on (`listing._enabled`, §18.8), so rung 3 is offered exactly
    when its buttons work. The install link follows `sources` (owner
    2026-10-27: one switch for Community/GitHub sharing; the old
    `github_link_enabled` pref is folded into it by `prefs.read_prefs`)."""
    from fused_render.contrib import flags, listing

    return {"sources": bool(flags.sources()), "marketplace": bool(listing._enabled())}


def _gh_installed() -> bool:
    """Whether a runnable `gh` is on this machine: the cached health
    snapshot when there is one, else path resolution (stat calls, no
    spawn)."""
    from fused_render import github_setup

    try:
        cached = github_setup.cached_summary()
    except Exception:  # noqa: BLE001
        cached = None
    if isinstance(cached, dict) and "found" in cached and not cached.get("stale"):
        return bool(cached.get("found"))
    try:
        path, _src = github_setup.resolve()
        return bool(path) and github_setup.executable(path)
    except Exception:  # noqa: BLE001
        return False


def _owner_of(repo: str | None) -> str:
    return (repo or "").split("/", 1)[0]


def _owns_cached(owner: str, login: str | None) -> bool | None:
    """Whether `login` owns repos under `owner`, from what is known without
    asking GitHub: the login itself, or `classify`'s org-role cache. None
    when unknown (the background lane then asks)."""
    from fused_render.contrib import classify

    if not owner or not login:
        return None
    if owner.lower() == login.lower():
        return True
    with classify._role_lock:
        hit = classify._role_cache.get((login.lower(), owner.lower()))
    if hit and time.time() - hit[0] < classify.ROLE_TTL_S:
        return bool(hit[1])
    return None


def _ask_owner(owner: str) -> None:
    """Fill `classify`'s org-role cache for `owner` on the background lane."""
    from fused_render.contrib import classify, refresh

    def run():
        try:
            classify._owns(owner, classify._identity())
        except classify._Unknown:
            pass
    refresh._submit(refresh._P_OPEN, "ladder-owner", owner.lower(), run)


# --------------------------------------------------------------- visibility


def visibility(repo: str | None, *, fresh: bool = False) -> str | None:
    """"public" | "private" for `repo` from the 10-minute cache; on a miss
    (or a stale entry) the lookup is queued on the background lane and this
    answers None — or the stale value while the new one comes."""
    if not repo:
        return None
    k = repo.lower()
    with _vis_lock:
        hit = _vis_cache.get(k)
    if hit and time.time() - hit[0] < VISIBILITY_TTL_S and not fresh:
        return hit[1]
    from fused_render.contrib import refresh

    refresh._submit(refresh._P_OPEN, "visibility", k, lambda: _fetch_visibility(repo))
    with _vis_lock:  # an inline lane (tests) has answered already
        hit = _vis_cache.get(k) or hit
    return hit[1] if hit else None


def _fetch_visibility(repo: str) -> str | None:
    """`gh.repo(repo)`'s `private` (the existing helper — `gh api
    repos/<repo>`, the same fact `gh repo view --json visibility` reads).
    Only a definite answer is cached."""
    from fused_render.contrib import gh

    try:
        info = gh.repo(repo)
    except Exception:  # noqa: BLE001 — unknown, asked again next read
        return None
    if not isinstance(info, dict) or not isinstance(info.get("private"), bool):
        return None
    value = "private" if info["private"] else "public"
    note_visibility(repo, value)
    return value


def note_visibility(repo: str, value: str) -> None:
    """Remember `repo`'s visibility (publish-github knows it: it chose it)."""
    if repo and value in ("public", "private"):
        with _vis_lock:
            _vis_cache[repo.lower()] = (time.time(), value)


def forget_caches() -> None:
    """Test seam."""
    with _vis_lock:
        _vis_cache.clear()
    with _doc_lock:
        _doc_cache.clear()


# ------------------------------------------------------------------- doctor


def _doctor(app_dir: str, root: str | None, unpushed: int = 0, *, fresh: bool = False) -> dict:
    """`{clear, failing}` — `listing.doctor_blockers`, the gate Publish to
    the Marketplace refuses on (sharing rows of severity critical/warning,
    plus secrets; fails closed). Reused for DOCTOR_TTL_S while HEAD and the
    pushed tip are unchanged."""
    from fused_render.contrib import listing, replay, store

    k = store.key(app_dir)
    stamp = (replay.rev(root, "HEAD") if root else None, unpushed)
    now = time.time()
    with _doc_lock:
        hit = _doc_cache.get(k)
    if hit and hit[1] == stamp and now - hit[0] < DOCTOR_TTL_S and not fresh:
        return dict(hit[2])
    try:
        blockers = listing.doctor_blockers(app_dir)
    except Exception:  # noqa: BLE001 — unknown, not a verdict
        logger.warning("ladder: doctor failed for %s", app_dir, exc_info=True)
        return {"clear": None, "failing": None}
    out = {"clear": not blockers, "failing": len(blockers)}
    with _doc_lock:
        _doc_cache[k] = (now, stamp, out)
    return dict(out)


# ------------------------------------------------------------------- status


#: The app roles (§21), one string each. `owner`/`remixer` are "mine".
ROLES = ("owner", "remixer", "collaborator", "contributor", "reader", "trier", "unknown")
#: Why a role is `unknown` (§21): no GitHub login known; the record is
#: missing or unchecked and classification is queued/running; classify
#: refuses to invent a record (a `fused.kind=marketplace` folder without one).
REASONS = ("identity", "checking", "no-record")
MINE_ROLES = ("owner", "remixer")


def _role(role: str, reason: str | None = None, *, kind, repo, remix_of=None,
          recorded=None, mine: bool | None = None) -> dict:
    """One `role_of` answer. `mine` defaults to the alias (`role in
    MINE_ROLES`); `pending` = unknown and something is settling it — a
    `no-record` folder has nothing that will (classify refuses it), so it
    is not pending."""
    return {"role": role, "reason": reason if role == "unknown" else None, "kind": kind,
            "mine": role in MINE_ROLES if mine is None else mine, "repo": repo,
            "remix_of": remix_of, "pending": role == "unknown" and reason != "no-record",
            "recorded": recorded}


def role_of(app_dir: str, root: str | None, origin: str | None, login: str | None,
            *, ask: bool = True) -> dict:
    """The app's role (§21) — `{role, reason, kind, mine, repo, remix_of,
    pending, recorded}` — derived ONCE here, read side only: git decisions
    read `classify.kind_of` and nothing else (§16.0 P1), so nothing that
    moves or pushes ever branches on `role`. From the record (`recorded`:
    its own repo) — or, for a folder with no record yet, the ownership rule
    applied to what is known without asking GitHub (`_owns_cached`). No
    network: `ask` only QUEUES the org-role lookup that settles an unknown
    owner (off with every Community switch off).

    `root`: the folder's own repo root (`follow.is_repo_root`) or None;
    `origin`: its GitHub `owner/name` (`classify._origin_repo`) or None — a
    non-GitHub origin is None, so such a folder is the user's own."""
    from fused_render.contrib import classify, flags, store

    rec = store.get(app_dir)
    if rec is None:
        if root is not None and classify._local_config(root, classify.KIND_CONFIG) \
                == "marketplace":
            # `classify.ensure` refuses to invent a record for a marketplace
            # copy's duplicate (M4): nothing will classify it, so not pending.
            return _role("unknown", "no-record", kind=None, repo=origin)
        # The background classification a folder with no record gets (A1 on,
        # workspace folders only — `_kick`'s rule; nothing new here).
        if flags.sources():
            classify.kind_of(app_dir, kick=True)
        if not origin:
            return _role("owner", kind="own", repo=None)
        owned = _owns_cached(_owner_of(origin), login)
        if owned is None and login and ask:
            _ask_owner(_owner_of(origin))
        if owned is None:
            return _role("unknown", "checking" if login else "identity", kind=None,
                         repo=origin)
        return _role("owner" if owned else "contributor", kind="own" if owned else "github",
                     repo=origin)
    kind = rec.get("kind")
    recorded = rec.get("repo")
    remix_of = rec.get("remix_of")
    if kind == "own":
        role = "remixer" if remix_of else "owner"
    elif kind == "scratch":
        role = "trier" if rec.get("try_of") else "owner"  # untried scratch = legacy own
    elif kind == "github":
        if not rec.get("owner_checked"):
            return _role("unknown", "checking" if login else "identity", kind=kind,
                         repo=recorded, remix_of=remix_of, recorded=recorded)
        # `can_push` is noted by `classify._with_push_rights` for a checked
        # copy, beside the login it was asked for: another account signed in
        # since is a contributor until its own answer lands (a record from
        # before the login was stored — no `can_push_login` — is trusted).
        asked_for = rec.get("can_push_login")
        same = not asked_for or (login or "").lower() == str(asked_for).lower()
        role = "collaborator" if rec.get("can_push") is True and same else "contributor"
    elif kind == "marketplace":
        role = "reader"
    else:
        return _role("unknown", "checking", kind=kind, repo=recorded, remix_of=remix_of,
                     recorded=recorded)
    if role in MINE_ROLES and classify._needs_rebind(app_dir, rec):
        # §19.2: the origin on disk names a repo the record does not yet —
        # the rebind may reclassify (someone else's origin → github). The
        # role stays the record's claim for that short window, `pending`
        # says it is being re-read: the ladder keeps drawing rung 2 right
        # after a Publish to GitHub instead of blanking ("must not lag",
        # module doc), and the page never flips to the unknown card for a
        # folder it was drawing as the user's a moment ago.
        classify.rebind_in_background(app_dir)
        return {**_role(role, kind=kind, repo=recorded or origin, remix_of=remix_of,
                        recorded=recorded), "pending": True}
    repo = (recorded or origin) if role in MINE_ROLES else recorded
    return _role(role, kind=kind, repo=repo, remix_of=remix_of, recorded=recorded)


def _login(ident: dict | None = None) -> str | None:
    """The GitHub login from cached reads only — never a network call.
    `refresh.github_identity`'s snapshot when this machine has one (a
    signed-out snapshot answers None: `gh.cached_identity` may still name
    the account that just signed out, and an unrecorded folder under that
    name must not read as the user's); `gh.cached_identity` only while the
    snapshot is still `checking`."""
    from fused_render.contrib import gh, refresh

    if ident is None:
        ident = refresh.github_identity()
    ident = ident or {}
    if ident.get("login"):
        return ident["login"]
    if ident.get("checking"):
        return (gh.cached_identity() or {}).get("login")
    return None


def role_for(app_dir: str, *, ask: bool = True) -> dict:
    """`role_of` for `app_dir` with the folder's facts read here (local git
    + cached identity, as `status` reads them) — for callers that do not
    already have them (`actions.facts`, `GET /api/contrib/app`). Never
    raises: a failure is `unknown`/`checking`."""
    from fused_render.contrib import classify, follow, store

    try:
        app_dir = store.key(app_dir)
        root = follow.is_repo_root(app_dir)
        return role_of(app_dir, root, classify._origin_repo(root), _login(), ask=ask)
    except Exception:  # noqa: BLE001 — a read helper never fails its caller
        logger.warning("ladder: role failed for %s", app_dir, exc_info=True)
        return _role("unknown", "checking", kind=None, repo=None)


def _blocked(app_dir: str, root: str | None, top: str | None) -> str | None:
    """The sentence publish-github would refuse with for this folder's
    shape (nested elsewhere, a remote already there) — None when the door
    is open as far as the folder goes. Local git only."""
    from fused_render.contrib import classify

    if root is not None:
        return HAS_REMOTE if classify._origin_url(root) or _has_any_remote(root) else None
    if top is not None and not _splittable(app_dir, top):
        return NESTED
    return None


def _has_any_remote(root: str) -> bool:
    r = _git(root, "remote")
    return bool(_ok(r) and r[1])


def _splittable(app_dir: str, top: str) -> bool:
    """Whether `app_dir`, nested in the repo at `top`, may leave it for a
    repository of its own: only an app directly under the shared, remote-less
    `<workspace>/local` repo (app_git's), never any other project."""
    from fused_render import app_git

    try:
        local = os.path.realpath(app_git.local_repo_root())
    except Exception:  # noqa: BLE001
        return False
    real = os.path.realpath(app_dir)
    return (os.path.realpath(top) == local and os.path.dirname(real) == local
            and not _has_any_remote(local))


def status(app_dir: str, *, fresh: bool = False) -> dict:
    """The ladder (§19.2) — see the module docstring. `app_dir` is a
    workspace app folder (the router checked)."""
    from fused_render import git_upstream as gu
    from fused_render.contrib import classify, follow, refresh, store

    app_dir = store.key(app_dir)
    fl = _flags()
    ident = refresh.github_identity()
    login = _login(ident)
    root = follow.is_repo_root(app_dir)
    top = root or gu.repo_root(app_dir)
    origin = classify._origin_repo(root)
    # With every Community switch off this read asks GitHub nothing and
    # runs no App Doctor (an existing user who never turned them on pays
    # nothing for a tab they did not ask for): the visibility and org-role
    # lookups need the loop or the Community on, the doctor verdict only
    # feeds the Marketplace listing gate, so it follows that switch as
    # `listing` does.
    community = bool(fl["marketplace"] or fl["sources"])
    who = role_of(app_dir, root, origin, login, ask=community)
    mine = who["mine"]
    github = {"installed": _gh_installed(), "signed_in": bool(ident.get("signed_in")),
              "checking": bool(ident.get("checking")), "login": login,
              "repo": who["repo"], "visibility": None, "unpushed": 0, "link": None,
              "blocked": None}
    out = {"ok": True, "rung": None, "role": who["role"], "reason": who["reason"],
           "kind": who["kind"], "mine": mine,
           "pending": who["pending"], "remix_of": who["remix_of"], "github": github,
           "listing": None, "doctor": {"clear": None, "failing": None}, "flags": fl}
    if not mine:
        return out
    on_github = bool(root and origin)
    if on_github:
        github["repo"] = who["repo"] or origin
        github["visibility"] = visibility(github["repo"], fresh=fresh) if community else None
        github["unpushed"] = classify._unpublished(root)
        if fl["sources"]:
            from fused_render import share_app

            try:
                state = share_app.github_link_state(app_dir)
            except Exception:  # noqa: BLE001
                logger.warning("ladder: link state failed for %s", app_dir, exc_info=True)
                state = {}
            github["link"] = state.get("url") if state.get("ok") else None
    else:
        github["blocked"] = _blocked(app_dir, root, None if root else top)
    rung = 2 if on_github else 1
    # The listing needs the record's repo (the listing routes refuse without
    # one): an unrecorded folder, or one whose rebind is still running, waits.
    if on_github and fl["marketplace"] and who["kind"] == "own" and who["recorded"]:
        out["listing"] = _listing(app_dir, signed_in=github["signed_in"], fresh=fresh)
        state = (out["listing"] or {}).get("state")
        if state in RUNG3_STATES:
            rung = 3
    if on_github and fl["marketplace"]:
        out["doctor"] = _doctor(app_dir, root, github["unpushed"], fresh=fresh)
    out["rung"] = rung
    return out


def _listing(app_dir: str, *, signed_in: bool, fresh: bool = False) -> dict | None:
    """The ListingStrip's own answer (`GET /api/contrib/listing`, §18.6):
    `{listing, state, sentence, actions, job}` — a refresh job started when
    the last read is stale and someone is signed in, never waited for."""
    from fused_render.contrib import actions_listing, jobs, listing, store

    try:
        job = None
        running = jobs.latest("listing-check", store.key(app_dir))
        if running and running.get("status") == "running":
            job = running.get("id")
        elif signed_in and (fresh or listing.stale(app_dir)):
            job = listing.start_refresh(app_dir)
        lst = listing.view(app_dir)
        decided = actions_listing.decide(lst, signed_in=signed_in, refreshing=bool(job))
    except Exception:  # noqa: BLE001 — one piece failing must not blank the tab
        logger.warning("ladder: listing failed for %s", app_dir, exc_info=True)
        return None
    version = _listed_version(app_dir)
    if isinstance(lst.get("approved"), dict):
        lst = {**lst, "approved": {**lst["approved"], "version": version}}
    return {"ok": True, "listing": lst, "state": decided["state"],
            "sentence": decided["sentence"], "actions": decided["actions"], "job": job,
            "version": version}


def _listed_version(app_dir: str) -> str | None:
    """The version of the listed release: the index row's `version` from
    the last listing read (`listing.view` does not carry it)."""
    from fused_render.contrib import listing

    try:
        row = (listing.cached(app_dir) or {}).get("row")
    except Exception:  # noqa: BLE001
        return None
    v = row.get("version") if isinstance(row, dict) else None
    return v if isinstance(v, str) and v else None


# ---------------------------------------------------------- publish-github


def _identity_ok(root: str) -> bool:
    """Whether git already has a commit identity for `root` (global, system
    or repo-local config)."""
    name, email = _git(root, "config", "--get", "user.name"), _git(root, "config", "--get",
                                                                     "user.email")
    return bool(_ok(name) and name[1] and _ok(email) and email[1])


def _set_identity(root: str, ident: dict) -> None:
    """The gh account's name and `<login>@users.noreply.github.com`, as this
    repository's own (`--local`) identity — never a dialog (§19.2); the Git
    panel can change it later."""
    login = ident["login"]
    name = ident.get("name") if isinstance(ident.get("name"), str) and ident["name"].strip() \
        else login
    _must(_git(root, "config", "--local", "user.name", str(name).strip()), "set your name")
    _must(_git(root, "config", "--local", "user.email", f"{login}@users.noreply.github.com"),
          "set your email")


def _ignore_files(root: str) -> None:
    """What `app_git.init_repo` gives an app's own repository: the ignore
    rules in `.git/info/exclude`, and a `.gitignore` when there is none —
    so the first commit never sweeps `.venv/` or `.fused/` in."""
    from fused_render import app_git

    app_git._ensure_excludes(root)
    gi = os.path.join(root, ".gitignore")
    if not os.path.exists(gi):
        with open(gi, "w", encoding="utf-8") as fh:
            fh.write(app_git._GITIGNORE)


def _leave_shared_repo(app_dir: str, local: str) -> None:
    """Take `app_dir` out of the shared repo's tracking in ONE commit there,
    built on a private index so nothing another app has staged rides along;
    then the same removal in the shared repo's real index. The files stay
    on disk (the app's own repo is next to be made)."""
    rel = os.path.basename(app_dir)
    head = _git(local, "rev-parse", "--verify", "-q", "HEAD")
    if _ok(head) and head[1]:
        listed = _git(local, "ls-tree", "--name-only", "HEAD", "--", rel)
        if _ok(listed) and listed[1]:
            fd, idx = tempfile.mkstemp(prefix="ladder-index-")
            os.close(fd)
            os.unlink(idx)
            env = {"GIT_INDEX_FILE": idx}
            try:
                _must(_git(local, "read-tree", head[1], env=env), "read the workspace repository")
                _must(_git(local, "rm", "-r", "--cached", "-q", "--", rel, env=env),
                      "move the app out of the workspace repository")
                tree = _must(_git(local, "write-tree", env=env), "write the workspace repository")
                commit = _must(_git(local, "commit-tree", tree, "-p", head[1], "-m",
                                    f"Move {rel} to its own repository", identity=True),
                               "commit to the workspace repository")
                _must(_git(local, "update-ref", "-m", f"fused: move {rel} out", "HEAD", commit,
                           head[1]), "update the workspace repository")
            finally:
                try:
                    os.unlink(idx)
                except OSError:
                    pass
    for _attempt in range(3):  # an app_git commit in `local` may hold index.lock
        r = _git(local, "rm", "-r", "--cached", "-q", "--ignore-unmatch", "--", rel)
        if _ok(r) or "index.lock" not in (r[2] if r else ""):
            break
        time.sleep(0.2)
    if not _ok(r):
        logger.warning("ladder: could not untrack %s in the workspace repository: %s",
                       rel, r[2] if r else "git did not run")


def _make_root(app_dir: str) -> str:
    """`app_dir` as the root of a repository of its own — made when it is
    not one — or a PlainError. Caller holds the slot."""
    from fused_render import git_upstream as gu
    from fused_render.contrib import follow

    real = os.path.realpath(app_dir)
    root = follow.is_repo_root(real)
    if root is not None:
        if _has_any_remote(root):
            raise PlainError(HAS_REMOTE, reason="has-remote")
        return root
    top = gu.repo_root(real)
    if top is not None:
        if not _splittable(real, top):
            raise PlainError(NESTED, reason="nested")
        _leave_shared_repo(real, os.path.realpath(top))
    _must(_git(real, "init", "-q"), "make a repository for this app")
    root = follow.is_repo_root(real)
    if root is None or os.path.realpath(root) != real:
        raise PlainError("Couldn't make a repository for this app. Try again.", reason="failed")
    _ignore_files(root)
    return root


def _first_commit(root: str) -> None:
    """`stage_all` + "Initial commit" (`.fused/` taken back out, as
    app_git's scoped add does)."""
    _must(_git(root, "add", "-A", "--", "."), "stage the app's files")
    _git(root, "reset", "-q", "--", ":(literal).fused")
    _must(_git(root, "commit", "-q", "--allow-empty", "-m", FIRST_COMMIT), "make the first commit")


def publish_github(app_dir: str, name: str | None = None,
                   visibility: str | None = None) -> dict:
    """Rung 1 → 2 (§19.2): see the module docstring. Answers
    `github_setup`'s publish record (`state: "running"`); every refusal is
    a `PlainError` with a plain sentence and a `reason` (`no-gh`,
    `signed-out`, `offline`, `busy`, `nested`, `has-remote`, `invalid`,
    `failed`)."""
    from fused_render import github_setup
    from fused_render.contrib import classify, follow, gh, replay, store

    vis = (visibility or "public").strip().lower()
    if vis not in ("public", "private"):
        raise PlainError(BAD_VISIBILITY, reason="invalid")
    repo_name = slug(name if isinstance(name, str) and name.strip()
                     else os.path.basename(os.path.realpath(app_dir)))
    if not repo_name:
        raise PlainError(BAD_NAME, reason="invalid")
    from fused_render import fixes
    from fused_render.shell import git_tools

    # No real git refuses FIRST: everything below (`_blocked`, `_make_root`,
    # `_first_commit`, publish_start's rev-parse) spawns git, and on a Mac
    # without the Command Line Tools that is the xcode-select shim — Apple's
    # dialog per click, and a refusal naming some other cause.
    if git_tools.missing():
        raise PlainError(git_tools.missing_message(), reason="no-git", fix=fixes.GIT)
    if not _gh_installed():
        raise PlainError(NO_GH, reason="no-gh", fix=fixes.GITHUB)
    try:
        ident = gh.identity(strict=True)
    except Exception:  # noqa: BLE001 — offline / rate-limited: not "signed out"
        raise PlainError(OFFLINE, reason="offline")
    if not ident or not ident.get("login"):
        raise PlainError(SIGNED_OUT, reason="signed-out", fix=fixes.GITHUB)
    if github_setup.publish_running():
        raise PlainError(BUSY_PUBLISH, reason="busy")
    real = os.path.realpath(app_dir)
    # Refuse what the folder's shape refuses BEFORE anything is written.
    root0 = follow.is_repo_root(real)
    from fused_render import git_upstream as gu

    blocked = _blocked(real, root0, None if root0 else gu.repo_root(real))
    if blocked == NESTED:
        raise PlainError(NESTED, reason="nested")
    if blocked == HAS_REMOTE:
        raise PlainError(HAS_REMOTE, reason="has-remote")
    if vis == "public":
        # `git add -A` then a push to a PUBLIC repository, one click: a
        # `.env` or a config holding a key would be out for good. App
        # Doctor's `secrets` row gates it, as it gates a listing (a doctor
        # that cannot run blocks too — `doctor_blockers` fails closed). A
        # private repo is the user's own place to keep things.
        leaks = _secret_blockers(real)
        if leaks:
            from fused_render.contrib import listing

            raise PlainError(listing._doctor_sentence(leaks) + " Open App Doctor to fix "
                             "them, or make the repository private.", reason="doctor")
    # The record rebind will find (an app made here is `own`, repo null).
    # Never under the slot: `ensure` may ask GitHub.
    classify.ensure(real, identity=ident)
    with replay.slot(block=True) as held:
        if not held:
            raise PlainError(BUSY_SYNC, reason="busy")
        root = _make_root(real)
        if not _identity_ok(root):
            _set_identity(root, ident)
        if not github_setup._has_commits(root):
            _first_commit(root)
        rec = store.get_raw(store.key(root))
        if isinstance(rec, dict) and rec.get("kind") in ("own", "scratch"):
            # The record's copy id in `.git/config` keeps it bound once
            # `origin` names a repo it does not yet (store "BOUND TO THE
            # REPO AT THE PATH") — so rebind finds it instead of a dropped row.
            classify._stamp_copy(root, rec)
    if follow.is_repo_root(root) != real:  # never hand gh a bigger repo
        raise PlainError(NESTED, reason="nested")
    try:
        record = github_setup.publish_start(root, repo_name, vis)
    except github_setup.PublishError as e:
        raise PlainError(_sentence(str(e)), reason="refused", fix=e.fix)
    note_visibility(f"{ident['login']}/{repo_name}", vis)
    return record


def _secret_blockers(app_dir: str) -> list[dict]:
    """The `doctor_blockers` rows that stop a PUBLIC first push: `secrets`
    (a leaked key), and `doctor` (App Doctor could not run — fail closed).
    Rows about polish (a README, an icon) gate a listing, not a repo."""
    from fused_render.contrib import listing

    return [b for b in listing.doctor_blockers(app_dir) if b.get("id") in ("secrets", "doctor")]


def _sentence(text: str) -> str:
    text = (text or "").strip()
    return (text[:1].upper() + text[1:] + ("" if text.endswith((".", "!", "?")) else ".")) \
        if text else "Couldn't put this app on GitHub. Try again."

