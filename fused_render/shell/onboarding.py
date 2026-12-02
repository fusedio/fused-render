"""First-run onboarding wizard state — the one flag behind "show the wizard?".

The wizard itself is the shell's (frontend/src/shell/onboarding/). This module
owns WHETHER it auto-shows, and it owns it server-side on purpose: the desktop
supervisor walks ports 1777..1787 and then an ephemeral one, and every port is
a different browser origin with a fresh localStorage — a flag kept there
would replay the wizard on the next port drift, a second browser, or a private
window. prefs.json (shell/storage) is the same file every other durable shell
preference lives in.

Two writes, kept distinct: `complete` (the user reached the end — created an
app) and `dismiss` ("Skip for now" / ✕). Both stop
the auto-show; only `complete` says onboarding happened. The distinction is
what lets a later "Setup" entry in the sidebar's Help menu reopen the wizard
without either write being touched, and what a future version bump could key
a re-show on (a dismissed user is a different audience from a completed one).

`opened_at` is the third: when the wizard was first on screen, stamped by the
first write of any kind (a stage report, ✕, the end, or the bare `opened`
POST the wizard makes on mount). It is the auto-show's third leg — the wizard
is shown to someone who has NEVER seen it, and however they leave (Back, a
refresh, the sidebar meter) it is not shown again unasked. (A `step` field, the
last open step for a resume, was stored by earlier builds; it is gone — the
wizard now opens on the first step still to do, read off `stages` — and a
stored one only counts as evidence of an open.)

`stages` is the fourth field, and the one behind the PROGRESS METER (the
sidebar's "Setup 60%" row and the wizard's top-bar pills): one record per
wizard step, `{status, meta, updated_at}`, `status` one of
`pending | partial | complete | n/a`. Each step of the wizard decides its own
status from the facts it already checks (shell/onboarding/progress.ts holds
the table) and POSTs it here whenever it changes; `meta` is whatever the step
wants to remember about how it got there (the version it found, the account,
the model ids it started) — free-form, for reference, never read back by a
rule. `n/a` is a step this machine does not have (Disk Access off macOS, Models
with nothing to offer, Chrome where no bot will run) — it leaves the
denominator.

The stored status is what the wizard last SAW. For the stages the server can
check cheaply it is overruled on every read by what is true now (`_observe`):
Full Disk Access from fda.py's TTL-cached probe, Chrome from the bots' own
candidate paths, git from git_tools' TTL-cached candidate walk (never the
/usr/bin/git shim), "first app" from the workspace's local/ folder, the
default coding agent from that agent's health disk cache (never a spawn), the
S3 index pick from the stored selection and the saved manifest. So a
grant made from the Home strip, an app built without the wizard, or an agent
signed in from Preferences moves the meter without the wizard being reopened.

`agent` replaced `claude` as a stage on 2026-12-01: the app runs six coding
agents, and what setup needs is the DEFAULT one installed and signed in, not
Claude Code in particular. `claude` stays a valid id (records written by older
builds still validate and are still served) but no track counts it; a stored
`claude` complete stands in for `agent` until an `agent` record exists, so an
upgrade's meter does not drop (`_observe`).

`track` is the fifth (2026-12-01): WHICH first run this is. The wizard's
third screen, after the Agent and Disk Access steps every user has, asks "Do you already use
Fused Workbench?" — No, I'm new here (`local`) / Yes (`workbench`) — and the
answer picks the steps that follow, the stages the meter counts and what
"done" means (`TRACK_STAGES`). Agent goes first (2026-12-02) so a newcomer
starts on something concrete, and the question is a yes/no about the user
because the one it replaced ("on this machine" or "Fused Workbench") used
product terms a first-time user could not answer. `local` ends on a first
app; `workbench` is Sign in → S3 indexes → First canvas and ends on a canvas
open in the editor. Nothing is detected: the track is only ever what the user picked
(`POST /api/onboarding/track`). A state written before the question existed reads as
`local`, which is the wizard those users saw (`_track`).

`seed_for_existing_users` is the upgrade edge: "first time they open the app"
means a NEW user, and an existing install upgrading into this build has no
flag either. A workspace that already holds apps under <fused_dir>/local —
or canvas clones under <fused_dir>/canvas, for someone who only ever used
Workbench — is the evidence someone has been here; stamp it completed once,
before the shell ever asks.
"""

from __future__ import annotations

import json
import logging
import os
import re
import sys
import threading
import time
import urllib.parse
import urllib.request

from fastapi import APIRouter, Header
from fastapi.responses import JSONResponse

from fused_render import _platform
from fused_render.shell import prefs, storage

log = logging.getLogger(__name__)

router = APIRouter()

#: Bumping this does NOT re-show the wizard today (a dismissed/completed user
#: stays quiet); it is recorded so a later build CAN key a one-time re-show on
#: it without guessing which wizard the stored flag was about.
#:
#: 2 = the two-track wizard. The number is also how a state from before the
#: tracks is told from a fresh one (`_track`): a stored 1 (or a state with no
#: version at all) was written by the single wizard, which was the local one.
VERSION = 2

_KEY = "onboarding"

#: The STAGE ids (frontend shell/onboarding/progress STAGE_IDS). Not quite
#: the wizard's steps: it shows git/chrome as ONE step (Tools) and keeps the
#: two stages apart underneath. A closed set: prefs.json is shared state, and
#: an unknown id is refused rather than stored. `agent` is the default coding
#: agent, installed and signed in; `chrome` is a Google Chrome for bots to
#: drive; `git` is a usable git (Community installs and the agents' own
#: worktrees need one).
#:
#: `signin`, `indexes` and `canvas` are the Workbench track's own stages: a
#: Fused sign-in on this machine, which of the account's S3 bucket indexes to
#: keep here (`remote_index_selected`, written by the wizard's picker), and a
#: first canvas cloned here.
#:
#: `claude` is LEGACY: the stage `agent` replaced (module docstring). Kept so
#: a record an older build stored still validates; no track counts it.
STEPS = ("about", "agent", "claude", "git", "chrome", "fda", "models", "app", "signin",
         "indexes", "canvas")

#: THE TRACKS, and the stages each one's meter counts (frontend progress.ts
#: TRACK_STAGES is the same table), in wizard order: `agent` first on both (a
#: coding agent is what each track's last step needs, and it is the one step
#: every user has), then `fda` (owner, 2026-12-02: Disk Access is asked of
#: every user, before the question), then `about`, the question, then the
#: track's own. Workbench leaves out git (canvas sync never calls it), Chrome
#: (bots only) and Models (UDFs do not run on them): none stands between
#: that user and a canvas. They are not lost to that user: each has its own page (AI Models,
#: Preferences, the Home strip that asks for Disk Access on a refused
#: folder), and answering the question the other way walks them.
TRACKS = ("local", "workbench")
TRACK_STAGES = {
    "local": ("agent", "fda", "about", "git", "chrome", "models", "app"),
    "workbench": ("agent", "fda", "about", "signin", "indexes", "canvas"),
}

#: Stage statuses. `n/a` = the machine has no such step; it is not counted.
STATUSES = ("pending", "partial", "complete", "n/a")

#: Largest `meta` a stage write may carry, in JSON bytes — prefs.json is
#: shared state and a stage note is a note, not a log.
META_MAX_BYTES = 4096

#: THE NEWSLETTER (the "Updates" step). Not a stage: it is optional, never
#: counts toward the meter, and lives under its own `newsletter` key. The
#: address is posted as a plain form (`<NEWSLETTER_FIELD>=<addr>`) to this URL
#: — today the "fused-render newsletter" Google Form's `formResponse`, whose
#: one question ("email") is `entry.970823172`; responses land in the form's
#: sheet. No key in the app. A different list (HubSpot, Loops, Buttondown)
#: swaps these two constants. None = record locally only, `forwarded` False.
#: `FUSED_RENDER_NEWSLETTER_URL` overrides the URL (a test form, a smoke).
NEWSLETTER_ENDPOINT: str | None = (
    "https://docs.google.com/forms/d/e/"
    "1FAIpQLSd8MnyPVXAhZF_bAHJA6yq0n6k6EBt4fUMCaBNF-c5jkFHIjw/formResponse"
)
NEWSLETTER_FIELD = "entry.970823172"
NEWSLETTER_ENV = "FUSED_RENDER_NEWSLETTER_URL"
NEWSLETTER_TIMEOUT_S = 10

#: Deliberately loose — one @, a dot in the domain, no spaces. The provider
#: does the real check (and double opt-in, where it has one).
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
EMAIL_MAX = 254

#: `FUSED_RENDER_ONBOARDING=1` forces the auto-show (state reads as fresh) so a
#: dev server can render the wizard without deleting prefs.json; `=0` forces
#: it off. Read per request: flipping it needs no restart.
FORCE_ENV = "FUSED_RENDER_ONBOARDING"


def _read() -> dict:
    data = prefs.read_prefs().get(_KEY)
    return data if isinstance(data, dict) else {}


#: Every write is a read-modify-write of the whole prefs file, and the routes
#: are sync `def`s FastAPI runs on a threadpool — so two stage reports landing
#: in the same tick (the wizard's `step` and `about`, the agent's `agent` and
#: `fda: n/a`) would each read the old `stages` and the loser's vanish from
#: disk. One lock; reentrant so a route can read-then-write under it.
_LOCK = threading.RLock()


def _track(state: dict) -> str | None:
    """The track this state is on: the stored pick; `local` for a state the
    single wizard wrote (anything stored under a version before 2 — those
    users saw the local wizard, and their meter must keep counting its
    stages); None for a first run that has not answered yet."""
    track = state.get("track")
    if track in TRACKS:
        return track
    version = state.get("version")
    if state and (not isinstance(version, int) or version < 2):
        return "local"
    return None


def _write(patch: dict, *, opened: bool = True) -> dict:
    """Merge `patch` into the stored state. Every write the WIZARD makes (a
    step, a stage, ✕, the end) is proof it was on screen, so `opened_at` is
    stamped on the first of them whichever it is — a user who opens the wizard
    and crosses it straight off has opened it. `opened=False` is for the
    startup seed, which is not the user doing anything."""
    # prefs' own lock too: this rewrites the WHOLE prefs file, so a
    # preference written in the same tick by another door (the S3 index
    # picker's `remote_index_selected`, posted right beside this step's stage
    # report) would otherwise be erased by the record read here before it.
    with _LOCK, prefs._PREFS_LOCK:
        all_prefs = prefs.read_prefs()
        current = all_prefs.get(_KEY)
        state = dict(current) if isinstance(current, dict) else {}
        # Read off the state AS STORED, before anything below touches it: a
        # state from the single wizard is pinned to the track `_track` reads
        # it as, because the version stamp at the end erases that evidence.
        # (A fresh install's first write must not pin anything — its empty
        # state reads as no track, and stays so until the question.)
        legacy = _track(state)
        if opened and state.get("opened_at") is None:
            state["opened_at"] = time.time()
        if state.get("track") not in TRACKS and legacy is not None:
            state["track"] = legacy
        state.update(patch)
        state["version"] = VERSION
        all_prefs[_KEY] = state
        storage.write_json(prefs._path(), all_prefs)
        return state


def _stages(state: dict) -> dict:
    """The stored stage records, validated (an unknown id or a malformed record
    is dropped, not served), then overruled by what the server can see now."""
    raw = state.get("stages")
    out: dict = {}
    if isinstance(raw, dict):
        for sid, rec in raw.items():
            if sid not in STEPS or not isinstance(rec, dict):
                continue
            if rec.get("status") not in STATUSES:
                continue
            meta = rec.get("meta")
            out[sid] = {
                "status": rec["status"],
                "meta": meta if isinstance(meta, dict) else {},
                "updated_at": rec.get("updated_at"),
            }
    _observe(out, _track(state))
    return out


def _observe(stages: dict, track: str | None = None) -> None:
    """Overrule the stored status with the truth where it is cheap to know.
    Mutates `stages` in place; a stage the server cannot see is left as the
    wizard wrote it. Never raises — a meter must not take /api/config down.
    `track` gates the Workbench stages: only that track reads them, so every
    other install pays nothing for them on /api/config."""

    def put(sid: str, status: str, **meta: object) -> None:
        if sid not in STEPS:
            return
        rec = stages.get(sid) or {"status": "pending", "meta": {}, "updated_at": None}
        if rec["status"] == status and all(rec["meta"].get(k) == v for k, v in meta.items()):
            stages.setdefault(sid, rec)
            return
        stages[sid] = {
            "status": status,
            "meta": {**rec["meta"], **meta, "observed": True},
            "updated_at": rec.get("updated_at"),
        }

    # Full Disk Access: fda.snapshot() is the strip's own verdict, TTL-cached.
    try:
        from fused_render.shell import fda as shell_fda

        fda = shell_fda.snapshot()
        if fda is not None:
            if fda.get("granted"):
                put("fda", "complete", granted=True)
            elif fda.get("pending_relaunch"):
                put("fda", "partial", pending_relaunch=True)
            elif stages.get("fda", {}).get("status") == "complete":
                # A grant this process no longer has (revoked) — back to pending.
                put("fda", "pending", granted=False)
        elif sys.platform != "darwin":
            put("fda", "n/a")
    except Exception:  # noqa: BLE001
        log.debug("onboarding: fda observe failed", exc_info=True)

    # Chrome: the bots' own candidate walk (bots/browser.found_chrome —
    # the list `find_chrome` runs when a bot starts, so this and the bot never
    # disagree), a handful of os.path.exists, conclusive. Found = complete,
    # with the path for the step's "Found at …" row. Not found = pending.
    # Windows never runs bots (server/app.py), so there the Chrome step has
    # nothing to be for: `n/a`, which the meter does not count.
    if _platform.IS_WINDOWS:
        put("chrome", "n/a")
    else:
        try:
            from fused_render.bots.browser import found_chrome

            found = found_chrome()
            if found:
                put("chrome", "complete", found=True, path=found)
            else:
                put("chrome", "pending", found=False, path=None)
        except Exception:  # noqa: BLE001
            log.debug("onboarding: chrome observe failed", exc_info=True)

    # Git: git_tools.probe() — a walk of the places a REAL git lives (the
    # active developer dir, the Command Line Tools, Xcode, Homebrew), memoized,
    # and never the /usr/bin/git shim, which would pop Apple's "install the
    # developer tools?" dialog on every read (module docstring there). Found =
    # complete, with path + version for the step's row. Not found = pending:
    # Community installs need one, so it counts. Off macOS the step is `n/a`
    # — the owner's call, macOS is the only platform the step is built for.
    if "git" in STEPS:
        try:
            from fused_render.shell import git_tools

            if not git_tools.offered():
                put("git", "n/a", platform=sys.platform)
            else:
                g = git_tools.probe()
                if g is not None:
                    put("git", "complete", found=True, path=g["path"], version=g["version"])
                else:
                    put("git", "pending", found=False, path=None, version=None)
        except Exception:  # noqa: BLE001
            log.debug("onboarding: git observe failed", exc_info=True)

    # First app: any folder under <fused_dir>/local IS an app the user has.
    try:
        from fused_render.shell.seed import fused_dir

        local = os.path.join(fused_dir(), "local")
        if os.path.isdir(local):
            with os.scandir(local) as it:
                count = sum(1 for e in it if e.is_dir() and not e.name.startswith("."))
            if count:
                put("app", "complete", app_count=count)
    except Exception:  # noqa: BLE001
        log.debug("onboarding: app observe failed", exc_info=True)

    # Agent: the DEFAULT coding agent (registry.default_id — the stored pick
    # when it is on, else the first agent that is on), read off that agent's
    # health DISK CACHE only (`Backend.health_cached` → `<agent>_health.
    # cached()`, all six have one) — a fresh measure spawns processes, and
    # /api/config is read on every page load. No cache, no say: the stored
    # record stands.
    try:
        from fused_render.agent_backends import registry

        bid = registry.default_id()

        # Carry-over from the `claude` stage this one replaced: an install
        # whose wizard stored Claude Code as complete, and has written no
        # `agent` record since, keeps that tick while Claude is still the
        # default — or an upgrade's meter would drop until the agent's health
        # cache is next warm. Only a starting point: the cache read below, when
        # there is one, overrules it. Keeps the claude record's stamp, so it
        # reads as the wizard write it came from (progress.ts meterVisible).
        old = stages.get("claude")
        if bid == "claude" and "agent" not in stages and old and old.get("status") == "complete":
            stages["agent"] = {
                "status": "complete",
                "meta": {**(old.get("meta") or {}), "backend": "claude", "carried_from": "claude"},
                "updated_at": old.get("updated_at"),
            }

        backend = registry.get(bid)
        h = backend.health_cached() if backend.health_cached is not None else None
        if h is not None:
            # `broken` = found but its version would not read (Copilot: and
            # its sign-in would not either), so `runnable` also means a version
            # is known wherever the agent needs one to run.
            runnable = bool(h.get("found")) and not h.get("broken")
            ok = runnable and not h.get("outdated") and h.get("signed_in") is True
            status = "complete" if ok else "partial" if runnable else "pending"
            acct = h.get("account") or {}
            put(
                "agent",
                status,
                backend=bid,
                version=h.get("version"),
                signed_in=h.get("signed_in"),
                account=acct.get("email") or acct.get("method"),
                on_shell_path=h.get("on_shell_path"),
            )
    except Exception:  # noqa: BLE001
        log.debug("onboarding: agent observe failed", exc_info=True)

    if track == "workbench":
        _observe_workbench(put)

    # Local models: the wizard's Models step reports only the picks it OFFERED,
    # and only while it is on screen. A model fetched later from the AI Models
    # page — or one deleted since — would leave the meter where the wizard left
    # it. `hub_cache.cached_models()` is memoised on the cache folders' mtimes
    # (its docstring: ~four stats per repo, a completed download visible on
    # the very next read), so it is cheap enough for /api/config; the job
    # registry is in-memory. One model here = complete; none here but a model
    # download running = partial. Otherwise only a stored complete or partial
    # is walked back to pending — `n/a` (no engine can serve anything on this
    # machine) and a never-written stage are left alone, or a Linux box would
    # find its `n/a` back in the denominator.
    #
    # "Here" is the same reading the wizard's tick uses (`hub_cache.
    # is_downloaded`: the repo is in `cached_models()`, full stop) — not
    # `loaders`, which is about whether the CURRENT runner opens it: an MLX
    # repo on a Mac switched to llama.cpp is downloaded, ticked in the step,
    # and would be walked back to pending here under the stricter test.
    #
    # Same gate as the app stage above: no step, no hub_cache import and no
    # cache-folder stats on every /api/config.
    if "models" not in STEPS:
        return
    try:
        from fused_render import jobs
        from fused_render.ai import hub_cache, supervisor

        here = [m.repo_id for m in hub_cache.cached_models() if m.capability is not None]
        if here:
            put("models", "complete", here=here[:8])
        else:
            downloading = [
                r.get("model") or r["id"]
                for r in jobs.list_jobs()
                if str(r.get("id", "")).startswith(supervisor.JOB_PREFIX)
                and r.get("kind") == "download"
                and r.get("state") == "running"
            ]
            if downloading:
                put("models", "partial", here=[], downloading=downloading[:8])
            elif stages.get("models", {}).get("status") in ("complete", "partial"):
                put("models", "pending", here=[], downloading=[])
    except Exception:  # noqa: BLE001
        log.debug("onboarding: models observe failed", exc_info=True)


def _user_envs() -> list[str]:
    """The environments a person can sign in to that are usable here: Fused
    hosted always, On-prem once the settings file names a deployment (before
    that its credentials path is hosted's own — canvases.py
    `fused_settings_configured`)."""
    from fused_render import canvases, fusedcli

    return [
        e for e in fusedcli.USER_WORKBENCH_ENVS
        if e != fusedcli.CUSTOM_WORKBENCH_ENV or canvases.fused_settings_configured()
    ]


def _has_canvas_clone() -> int:
    """How many canvas clones are on this machine, hosted and on-prem. A
    plain listing — NOT canvases._cloned_names, which first moves clones left
    at an older layout, and a meter read must change nothing on disk."""
    from fused_render import canvases, fusedcli

    count = 0
    for env in fusedcli.USER_WORKBENCH_ENVS:
        try:
            with os.scandir(canvases.clones_root(env)) as it:
                names = [e.name for e in it if e.is_dir() and not e.name.startswith(".")]
        except OSError:
            continue
        count += sum(1 for n in names if canvases._is_live_clone(env, n))
    return count


def _workspace_has_canvas(fused_ws: str) -> bool:
    """Whether `fused_ws` holds any canvas folder (`canvas/<env>/user/<name>/
    canvas.toml`, any environment). The startup seed's question, answered
    with paths alone: it runs in the launcher before the server, where
    importing canvases.py is not worth it, and it must read the workspace it
    was GIVEN, not wherever the canvases module would look. A reference copy
    counts too — it is as good a sign that someone has been here."""
    base = os.path.join(fused_ws, "canvas")
    try:
        envs = [e.path for e in os.scandir(base) if e.is_dir() and not e.name.startswith(".")]
    except OSError:
        return False
    for env_dir in envs:
        try:
            with os.scandir(os.path.join(env_dir, "user")) as it:
                if any(e.is_dir() and os.path.isfile(os.path.join(e.path, "canvas.toml")) for e in it):
                    return True
        except OSError:
            continue
    return False


def index_sync_held() -> bool:
    """Whether a first run that may reach the S3 index picker is still open:
    neither completed nor dismissed, and the track is `workbench` or not
    answered yet in a wizard that HAS been opened (`opened_at`; the wizard
    may switch Workbench on before its track write lands). A `local` track,
    a legacy record (read as local) and a finished one never hold.
    `FUSED_RENDER_ONBOARDING` is read as `snapshot` reads it. The bucket-index
    sync fetches no first copy while this is True AND the scope has no
    selection (remote_buckets `held`), so the wizard's picker decides what
    lands on disk. Reads the stored record only (never `snapshot`, whose
    `_observe` reads remote_buckets back)."""
    force = os.environ.get(FORCE_ENV)
    if force == "0":
        return False
    state = _read()
    track = _track(state)
    if track == "local":
        return False
    if force == "1":
        # The override fakes fresh flags (`snapshot`), `opened_at` included.
        return track == "workbench"
    if track is None and state.get("opened_at") is None:
        return False
    return state.get("completed_at") is None and state.get("dismissed_at") is None


def _observe_workbench(put) -> None:
    """The Workbench track's stages, from disk alone (no CLI, no network).
    Sign in: a `fused login` store exists for an environment a person can use
    — presence only, the same reading the Canvases page starts from. S3
    indexes: complete once a selection is stored (any list, empty too) or
    once the first run is completed/dismissed with none (= all); during a
    live run, `n/a` when there is nothing to pick, pending otherwise
    (`remote_buckets.pick_offer`). First canvas: a clone folder exists, however it got there
    (the wizard's last step, or the Canvases page)."""
    try:
        from fused_render import canvases

        signed = [e for e in _user_envs() if canvases._logged_in(e)]
        if signed:
            put("signin", "complete", envs=signed)
        else:
            put("signin", "pending", envs=[])
    except Exception:  # noqa: BLE001
        log.debug("onboarding: signin observe failed", exc_info=True)
    try:
        from fused_render import remote_buckets

        selected = remote_buckets.selection()  # this account's scope
        if selected is not None:
            put("indexes", "complete", selected=len(selected))
        elif not index_sync_held():
            # Nothing picked, but the first run is over (completed or
            # dismissed, many of them before this step existed): "all" is
            # their answer, and their meter must not drop below 100%. Only a
            # live, unfinished Workbench run has a pick still to make.
            put("indexes", "complete", selected="all")
        else:
            # `n/a` leaves the denominator, so a track with nothing to pick
            # (signed out, an account with no indexes, no `index` extra) still
            # reaches 100%. A manifest not fetched yet is NOT that: right after
            # sign-in it is seconds away, and reading it as `n/a` would let the
            # wizard (which opens on the first step still to do) skip the step.
            offer = remote_buckets.pick_offer()
            if offer is None:
                put("indexes", "pending", available=None)
            elif offer == 0:
                put("indexes", "n/a", available=0)
            else:
                put("indexes", "pending", available=offer)
    except Exception:  # noqa: BLE001
        log.debug("onboarding: indexes observe failed", exc_info=True)
    try:
        count = _has_canvas_clone()
        if count:
            put("canvas", "complete", canvas_count=count)
    except Exception:  # noqa: BLE001
        log.debug("onboarding: canvas observe failed", exc_info=True)


def snapshot() -> dict:
    """The `onboarding` field of /api/config: `{completed_at, dismissed_at,
    opened_at, track, stages, version}` — each timestamp epoch seconds or
    None, `track` the first-run track picked (None until the question is
    answered), `stages` the per-step progress records (module docstring). The
    shell auto-shows while all three timestamps are None."""
    force = os.environ.get(FORCE_ENV)
    state = _read()
    stages = _stages(state)
    if force == "1":
        # The override fakes the FLAGS, not the stages: a dev server forced into
        # the wizard still opens on its first open step, which is how this is smoked.
        return {
            "completed_at": None,
            "dismissed_at": None,
            "opened_at": None,
            "track": _track(state),
            "stages": stages,
            "newsletter": _newsletter(state),
            "version": VERSION,
        }
    if force == "0" and state.get("dismissed_at") is None:
        # Reads as dismissed without writing anything: the override is for
        # this process, not a decision the user made.
        state = {**state, "dismissed_at": time.time()}
    return {
        "completed_at": state.get("completed_at"),
        "dismissed_at": state.get("dismissed_at"),
        # First time the wizard was ever on screen (stamped by any wizard
        # write). The auto-show is for a wizard NEVER seen: once opened, every
        # way out — Back, a refresh, the sidebar meter — is a way out, and the
        # meter row is how one gets back in. Before this, only complete/dismiss
        # stopped the bounce, and a /home reload after Back re-entered forever.
        # A `step` left by a build that stored the last open step IS evidence
        # of an open; 0 = "opened, when unknown", so an upgrade does not bounce.
        "opened_at": state.get("opened_at") if state.get("opened_at") is not None else (0 if state.get("step") else None),
        "track": _track(state),
        "stages": stages,
        "newsletter": _newsletter(state),
        "version": VERSION,
    }


def _newsletter(state: dict) -> dict:
    """`{email, subscribed_at, forwarded}` — None/False until the Updates step
    subscribes someone. Not a stage: it never enters the meter."""
    raw = state.get("newsletter")
    raw = raw if isinstance(raw, dict) else {}
    return {
        "email": raw.get("email") if isinstance(raw.get("email"), str) else None,
        "subscribed_at": raw.get("subscribed_at"),
        "forwarded": bool(raw.get("forwarded")),
    }


def _forward_newsletter(email: str) -> bool:
    """Send `email` to the newsletter provider. False = no provider wired yet
    (recorded locally only); raises when the provider refuses or is down.

    THE PLUG: NEWSLETTER_ENDPOINT + NEWSLETTER_FIELD. A provider that wants
    JSON or extra fields (HubSpot's `fields` array, a source tag) changes the
    body below and nothing else."""
    url = os.environ.get(NEWSLETTER_ENV) or NEWSLETTER_ENDPOINT
    if not url:
        return False
    req = urllib.request.Request(
        url,
        data=urllib.parse.urlencode({NEWSLETTER_FIELD: email}).encode(),
        method="POST",
        headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
    )
    # urlopen raises HTTPError on a 4xx/5xx, which the route turns into a 502.
    with urllib.request.urlopen(req, timeout=NEWSLETTER_TIMEOUT_S):  # noqa: S310 — our own fixed URL
        pass
    return True


def _suggested_email() -> str | None:
    """A prefill for the Updates field: the global `user.email` from the
    user's git config, if it looks like an address. A guess they can
    overwrite; None on any failure.

    READ, never spawned: on a Mac without the Command Line Tools a bare `git`
    is the /usr/bin/git shim, and running it pops Apple's install dialog
    (git_tools avoids it for the same reason). The global config is a plain
    file — `~/.gitconfig`, else `$XDG_CONFIG_HOME/git/config` — and a
    `[user]` section's `email = …` line is all a prefill needs; includes and
    conditionals are ignored."""
    xdg = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    for path in (os.path.expanduser("~/.gitconfig"), os.path.join(xdg, "git", "config")):
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                lines = f.read().splitlines()
        except OSError:
            continue
        section = ""
        for raw in lines:
            line = raw.split("#", 1)[0].split(";", 1)[0].strip()
            if line.startswith("["):
                section = line.strip("[] ").split()[0].lower() if line.strip("[] ") else ""
            elif section == "user" and "=" in line:
                key, _, value = line.partition("=")
                if key.strip().lower() == "email":
                    value = value.strip().strip('"')
                    return value if _EMAIL_RE.match(value) else None
    return None


def seed_for_existing_users(fused_ws: str) -> None:
    """One-shot at startup: an install that already has apps under
    <fused_dir>/local predates this wizard — mark it completed so an upgrade
    never greets a returning user with a first-run screen. So does one with
    canvas clones and no apps: someone who only ever used Workbench is not a
    new user either, and theirs is the Workbench track. No-op once any flag
    is set; never raises (a startup chore, not a gate)."""
    try:
        state = _read()
        if state.get("completed_at") is not None or state.get("dismissed_at") is not None:
            return
        local = os.path.join(fused_ws, "local")
        has_app = False
        if os.path.isdir(local):
            with os.scandir(local) as it:
                has_app = any(e.is_dir() and not e.name.startswith(".") for e in it)
        if has_app:
            _write({"completed_at": time.time(), "seeded": True, "track": "local"}, opened=False)
            log.info("onboarding: existing workspace found, wizard marked completed")
        elif _workspace_has_canvas(fused_ws):
            _write({"completed_at": time.time(), "seeded": True, "track": "workbench"}, opened=False)
            log.info("onboarding: existing canvas clones found, wizard marked completed")
    except Exception:  # noqa: BLE001 — startup chore, never fatal
        log.exception("onboarding: seed check failed (continuing)")


def _require_fused(x_fused: str | None) -> JSONResponse | None:
    # Same D3 guard as server._require_fused, duplicated to keep shell↛server
    # acyclic (see shell/bookmarks.py).
    if x_fused != "1":
        return JSONResponse({"error": "missing X-Fused header"}, status_code=403)
    return None


@router.get("/api/onboarding")
def api_onboarding_get():
    return snapshot()


@router.post("/api/onboarding/complete")
def api_onboarding_complete(x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    _write({"completed_at": time.time()})
    return snapshot()


@router.post("/api/onboarding/dismiss")
def api_onboarding_dismiss(x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    _write({"dismissed_at": time.time()})
    return snapshot()


@router.post("/api/onboarding/opened")
def api_onboarding_opened(x_fused: str | None = Header(default=None)):
    """The wizard is on screen. Writes nothing but the `opened_at` stamp every
    write makes (`_write`) — the auto-show's "never opened" leg, from a visit
    that may otherwise leave no other mark (opened, looked, pressed Back)."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    _write({})
    return snapshot()


@router.post("/api/onboarding/track")
def api_onboarding_track(body: dict, x_fused: str | None = Header(default=None)):
    """The question's answer — `{track}`, one of TRACKS. Stores the pick
    and nothing else: turning Fused Workbench on for the Workbench track is
    the wizard's own second write (PUT /api/prefs, the switch Preferences
    has), so there stays one writer of that preference. Picking again later
    just replaces the track; stages already reported are kept."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    track = body.get("track") if isinstance(body, dict) else None
    if track not in TRACKS:
        return JSONResponse({"error": f"unknown track {track!r}"}, status_code=400)
    _write({"track": track})
    return snapshot()


@router.post("/api/onboarding/git/install")
def api_onboarding_git_install(x_fused: str | None = Header(default=None)):
    """The Git step's Install button: ask macOS for the Command Line Tools
    (git_tools.start_install — `xcode-select --install`, which opens Apple's
    dialog and returns). The reply carries the install verdict AND a fresh
    snapshot, so the step renders both from one round trip."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render.shell import git_tools

    result = git_tools.start_install()
    return {"install": result, **snapshot()}


@router.post("/api/onboarding/stage")
def api_onboarding_stage(body: dict, x_fused: str | None = Header(default=None)):
    """A step reports its status — `{stage, status, meta?}`. The status is
    replaced; `meta` is MERGED over what the stage stored before (a step notes
    one more fact without restating the rest). Refuses ids and statuses it
    does not know, and a note over `META_MAX_BYTES`."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    if not isinstance(body, dict):
        return JSONResponse({"error": "body must be an object"}, status_code=400)
    stage = body.get("stage")
    status = body.get("status")
    meta = body.get("meta") or {}
    if stage not in STEPS:
        return JSONResponse({"error": f"unknown stage {stage!r}"}, status_code=400)
    if status not in STATUSES:
        return JSONResponse({"error": f"unknown status {status!r}"}, status_code=400)
    if not isinstance(meta, dict):
        return JSONResponse({"error": "meta must be an object"}, status_code=400)
    try:
        if len(json.dumps(meta)) > META_MAX_BYTES:
            return JSONResponse({"error": f"meta over {META_MAX_BYTES} bytes"}, status_code=400)
    except (TypeError, ValueError):
        return JSONResponse({"error": "meta must be JSON"}, status_code=400)
    with _LOCK:
        state = _read()
        stages = dict(state["stages"]) if isinstance(state.get("stages"), dict) else {}
        prev = stages.get(stage) if isinstance(stages.get(stage), dict) else {}
        prev_meta = prev.get("meta") if isinstance(prev.get("meta"), dict) else {}
        stages[stage] = {"status": status, "meta": {**prev_meta, **meta}, "updated_at": time.time()}
        _write({"stages": stages})
    return snapshot()


@router.get("/api/onboarding/newsletter")
def api_onboarding_newsletter_get():
    """The Updates step's read: what is stored, plus a prefill guess."""
    return {**_newsletter(_read()), "suggested": _suggested_email()}


@router.post("/api/onboarding/newsletter")
def api_onboarding_newsletter(body: dict, x_fused: str | None = Header(default=None)):
    """Subscribe `{email}` (`_forward_newsletter`) and record it. A provider
    failure is a 502 and records nothing, so the step can say so and the user
    can retry; no provider configured records the address with `forwarded`
    False. Replies with the full snapshot."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    email = body.get("email") if isinstance(body, dict) else None
    email = email.strip() if isinstance(email, str) else ""
    if len(email) > EMAIL_MAX or not _EMAIL_RE.match(email):
        return JSONResponse({"error": "That doesn't look like an email address."}, status_code=400)
    try:
        forwarded = _forward_newsletter(email)
    except Exception as e:  # noqa: BLE001 — any provider failure is one answer
        log.warning("onboarding: newsletter subscribe failed: %s", e)
        return JSONResponse({"error": "Couldn't reach the newsletter. Try again in a moment."}, status_code=502)
    _write({"newsletter": {"email": email, "subscribed_at": time.time(), "forwarded": forwarded}})
    return snapshot()
