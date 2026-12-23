"""GET/PUT /api/prefs — user preferences at ~/.fused-render/prefs.json.

The Preferences page's backend (SPEC §20): a tiny persisted preference store
(shell/storage, beside bookmarks.json/deployments.json) plus the derived,
read-only facts the page shows next to it (engine availability/forcing).

The app's own log is deliberately NOT in this payload: it is disposable
temp-dir output (D68) whose only affordance was a reveal button, and the
desktop tray's "Open app logs" already covers that. Since the call store moved to
~/.fused-render/logs, a second "Logs" heading here read as the call log's
settings rather than as a separate thing.

**engines** is persisted too — the per-capability INFERENCE engine choice
(D302), which is a different thing from the execution engine below however
similar the word is: it says which local-model backend serves a capability when
more than one can, and `"auto"` (the default, and the absence of a key) means
the registry's own ordering decides. See ``inference_engines``; the resolution,
including what happens to a preference this machine cannot honour, belongs to
``ai/registry.py``. Since D1456 that preference is the TIE-BREAKER among the
runners that can read a given model, no longer the sole selector, and a model
can carry its own pin (**model_engines**, ``model_engines()``) that outranks it.

Five more preferences are persisted: **reader_enabled** (whether the Reader
listen-to-files accessibility mode is offered — opt-in, default off; see
``reader_enabled``), **canvases_enabled** (whether the Canvases feature is
offered at all — opt-in, default off; see ``canvases_enabled``),
**app_sharing_enabled** (whether the unified Share sheet replaces the plain
Export action — opt-in, default off; see ``app_sharing_enabled``),
**live_previews_enabled** (whether card thumbnails may render the live app
in a scaled iframe — opt-in, default off; see ``live_previews_enabled``),
**tasks_left_enabled** and **tasks_inbox_enabled** (legacy, no longer read:
the task rail on the left and its inbox were Experimental switches until
2026-12-14 and are always on now, D1686 — ``tasks_left_enabled()`` and
``tasks_inbox_enabled()`` answer ``True``; a stored key is left alone and
ignored),
**monitor_enabled** (whether the process Monitor — status-bar System chip
and /monitor page — is offered; opt-in, default off; see ``monitor_enabled``),
**spotlight_apps_enabled** (whether the macOS app keeps a launcher bundle per
``~/Fused/app`` app in ``~/Applications/Fused Apps`` for Spotlight —
experimental, opt-in, default off; see ``spotlight_apps_enabled``),
**marketplace_enabled** and **contrib_enabled** (legacy, no longer read: the
Community and the GitHub contribution loop were opt-in switches until
2026-10-29 and are always on now — ``marketplace_enabled()`` and
``contrib_enabled()`` answer ``True``; a stored key is left alone and
ignored),
**github_link_enabled** (legacy, never kept: the Share sheet's GitHub
install link used to have its own switch; ``read_prefs`` deletes a stored
key — see ``_fold_legacy``),
**contrib_remix_enabled** (remix, opt-in, default off; see
``CONTRIB_PREF_KEYS`` and ``fused_render.contrib.flags``),
**indexing_enabled** (whether
background file-index scanning may run — default ON only inside the native
desktop app, OFF for browser/CLI installs and dev runs; see
``indexing_enabled``),
**chromium_windows_enabled** (legacy, no row since D1801: whether the macOS
app's NEW windows are hosted by the Chromium engine the app ships instead of
WKWebView — default ON, ``false`` opts out; the Browser switch forces it on;
see ``chromium_windows_enabled`` and `fused_render.chromium`),
**browser_enabled** (the one Experimental "Browser" switch, D1801: browser
tabs and the engine; the old per-feature keys fold into it once — see
``_fold_legacy`` and ``BROWSER_LEGACY_KEYS``),
**browser_assist_enabled** ("Assisted calls and suggested actions" under Browser, D1815,
default off: learning, pills and every call feature),
**remote_index_selected** (which S3 bucket indexes are kept on this machine,
per Workbench environment and account; absent = all; written by the
remote-index routes, not by this router — see ``REMOTE_INDEX_SELECTED_KEY``),
and the **execution engine** for /api/run:

  * ``"fused"`` (default, D204) — the fused local compute backend (engine.py):
    a folder's ``pyproject.toml`` dependencies resolved into cached venvs,
    ``@fused.udf``/``result`` entrypoints. Effective only while the ``fused``
    package is importable (``fused_engine_available``); otherwise execution
    falls back to builtin and the page says so, which is what keeps a default
    that depends on the environment from being a default that breaks in one.
  * ``"builtin"`` — the built-in executor: fresh subprocess per call, the
    environment that launched the server. Storing it PINS it: D204 flipped the
    default, not the choice, and an importable ``fused`` must not override a
    user who picked builtin — that is precisely D70's surprise.

D204 knowingly re-accepts the install-order-dependent default D70 and D80 both
rejected: the same install can run pages under two contracts depending on what
else shares the environment. The owner's call (2026-08-03) is that the fused
engine's UX has improved enough, and both engines run locally, that the contract
difference is now a much smaller surprise than it was in July.

The preference is read per request (server.py's /api/run dispatch), so a
switch applies to the next run with no restart — the same no-restart
discipline as the template registries (CT-5). The ``FUSED_RENDER_ENGINE``
environment variable stays the *process-level* override: when set it wins
over the pref entirely (server.py validates it at startup), and the page
shows the pref as locked.

No import of server.py (server includes this router — keep it acyclic); the
X-Fused guard and the small env-var effective-engine mirror are duplicated
locally like shell/bookmarks.py's guard is.
"""
import logging
import os
import re
import sys
import threading
import time

from fastapi import APIRouter, Body, Header
from fastapi.responses import JSONResponse

from fused_render.shell import storage

logger = logging.getLogger(__name__)

router = APIRouter()

VALID_ENGINES = ("builtin", "fused")
#: What a capability's INFERENCE engine preference says when nobody has chosen:
#: let the registry's table order decide. Spelled here as well as in
#: `ai.registry.AUTO` rather than imported, because this module is imported by
#: `calls.py` on a hot path and must not drag the AI registry in behind it —
#: the registry reaches for prefs, not the other way round. The two are pinned
#: equal by `test_shell_prefs.py`, since a drift would read as a preference for
#: a runner named "auto" and be dropped as unknown.
AUTO_ENGINE = "auto"
VALID_CALLS_PARAMS = ("full", "keys", "off")
# The Claude model SHORT NAMES a session or task may be started with — not API
# model ids — with `""` a first-class member meaning "no flag, keep the
# session's own default". The claude template's own selector list (frontend/
# src/apps/claude composer MODELS) and the CLI's aliases. Once also the value
# set of a `default_model` preference, retired with its Preferences control:
# the global model is `model` in ~/.claude/settings.json (server/ai.py
# `default_model`). The relay wants a full API id, so the short→id mapping
# lives THERE, in one place, next to the caller that needs it.
VALID_DEFAULT_MODELS = ("", "haiku", "sonnet", "opus", "fable")
DEFAULT_CALLS_RETENTION_DAYS = 14
#: How long a resident local model may sit idle before the reaper unloads it
#: (SPEC AI-13). Minutes, not seconds — a sensible window is measured in
#: minutes and a seconds control invites off-by-1000 mistakes. `0` disables
#: the reaper entirely, same "0 = off" shape as `calls_retention_days`.
DEFAULT_AI_IDLE_UNLOAD_MINUTES = 5
#: The env var a *set, parsable* value of which overrides the stored pref —
#: same precedence as `FUSED_RENDER_CALLS_RETENTION_DAYS`, so a machine-level
#: policy (a shared workstation someone wants to keep more aggressive than
#: whatever a user dials in) can win without touching prefs.json. Clamped to
#: a non-negative integer, same as the calls one, and deliberately no UPPER
#: clamp either: `=100000` is honoured as-is rather than silently capped at
#: 1440, which would make the override lie about what it is forcing.
AI_IDLE_MINUTES_ENV = "FUSED_RENDER_AI_IDLE_MINUTES"


def _require_fused(x_fused: str | None) -> JSONResponse | None:
    # Same D3 guard as server._require_fused, duplicated to keep shell↛server
    # acyclic (see shell/bookmarks.py).
    if x_fused != "1":
        return JSONResponse({"error": "missing X-Fused header"}, status_code=403)
    return None


def _path() -> str:
    return os.path.join(storage.home_dir(), "prefs.json")


def path() -> str:
    """Public accessor for the prefs.json path (stat-based change detection)."""
    return _path()


#: Bumped on EVERY in-process write of prefs.json. A same-size rewrite inside one
#: mtime tick is invisible to a stat; this counter is not.
_WRITE_GENERATION = 0


def write_generation() -> int:
    return _WRITE_GENERATION


#: The payload's `revision`: wall-clock nanoseconds, bumped past the last one
#: on every write, so it only ever grows — across a restart too, which the
#: in-process generation above does not. A window that hears two prefs PUTs
#: answered out of order (api.ts `onPrefsWrittenElsewhere`) keeps the newer.
_REVISION = time.time_ns()


def revision() -> int:
    return _REVISION


def _store(prefs: dict) -> None:
    global _WRITE_GENERATION, _REVISION
    try:
        storage.write_json(_path(), prefs)
    finally:
        _WRITE_GENERATION += 1
        _REVISION = max(time.time_ns(), _REVISION + 1)


def read_prefs() -> dict:
    data = storage.read_json(_path())
    if not isinstance(data, dict):
        return {}
    if LEGACY_GITHUB_LINK_KEY in data or any(k in data for k in BROWSER_LEGACY_KEYS):
        data = _fold_legacy()
    return data


#: The old Share-sheet GitHub-link switch (module docstring), folded away.
LEGACY_GITHUB_LINK_KEY = "github_link_enabled"

#: The one Experimental "Browser" switch (D1801): browser tabs, profiles and
#: the Chromium engine for windows.
BROWSER_KEY = "browser_enabled"
#: "Assisted calls and suggested actions" under it, default off (D1815): learning from
#: browsing, suggestion pills AND every call feature (listening in a tab, the
#: live view, call pills, answers and breakouts, screen reads, the
#: "Claude, …" wake phrase, notes at the end). Listening itself still starts
#: per tab, by the person.
BROWSER_ASSIST_KEY = "browser_assist_enabled"
#: The per-feature switches it replaces, folded ONCE (`_fold_legacy`):
#: Browser = the old `browser_tabs_enabled`; every other value (Listen
#: included) is dropped — they follow Browser now. `chromium_windows_enabled`
#: is NOT here: it stays a silent legacy value (`chromium_windows_enabled()`).
BROWSER_LEGACY_KEYS = ("browser_tabs_enabled", "browser_learn_enabled", "browser_pills_enabled",
                       "browser_listen_enabled", "browser_live_pills_enabled",
                       "browser_call_answers_enabled", "browser_call_notes_enabled",
                       "browser_call_lookup_tools_enabled", "browser_call_wake_enabled",
                       "browser_call_screen_enabled")
#: The old PUT key still accepted as the switch it became (an older page or
#: client in flight); written as the new key, never as the old one.
BROWSER_PUT_ALIASES = {"browser_tabs_enabled": BROWSER_KEY}


def fold_browser_legacy(data: dict) -> bool:
    """The one-time fold of the per-feature browser switches into the one
    (D1801), in place; True when anything changed. Browser = the old Browser
    tabs value; every other value (an individual "off" of learning or pills,
    Listen on or off, each call feature) is not carried over; a new key
    already stored wins."""
    if not any(k in data for k in BROWSER_LEGACY_KEYS):
        return False
    if BROWSER_KEY not in data and "browser_tabs_enabled" in data:
        data[BROWSER_KEY] = data["browser_tabs_enabled"] is True
    for k in BROWSER_LEGACY_KEYS:
        data.pop(k, None)
    return True


def _fold_legacy() -> dict:
    """Drop `github_link_enabled` ONCE: the key is deleted — no Preferences
    row writes it any more, so a value left behind could never be switched
    off (it used to fold into `contrib_enabled`, which is always on now).
    And fold the per-feature browser switches into the one (D1801,
    `fold_browser_legacy`). Written back at once, so this runs one time per
    machine. Answers the prefs as written."""
    with _PREFS_LOCK:
        data = storage.read_json(_path())
        data = data if isinstance(data, dict) else {}
        changed = fold_browser_legacy(data)
        if LEGACY_GITHUB_LINK_KEY in data:
            data.pop(LEGACY_GITHUB_LINK_KEY)
            changed = True
        if not changed:
            return data
        try:
            storage.write_json(_path(), data)
        except OSError:
            logger.warning("prefs: could not fold legacy keys", exc_info=True)
        return data


# Serialises every read-modify-write of prefs.json in this process (`put_prefs`
# and `write_pref`). Re-entrant so a writer that reads through `read_prefs`
# under the lock does not deadlock on a future helper that takes it too.
_PREFS_LOCK = threading.RLock()


def write_pref(key: str, value) -> dict:
    """Store ONE preference and hand back the record as written — the same
    read-modify-write `put_prefs` does, for a door outside this router that
    owns one switch (`/api/tasks/queue` and `project_queue_enabled`). The
    caller has already checked the value; this only keeps the file whole, and
    `_PREFS_LOCK` keeps it whole against a `put_prefs` in flight."""
    key = BROWSER_PUT_ALIASES.get(key, key)   # an old browser key: its switch (D1801)
    with _PREFS_LOCK:
        prefs = read_prefs()
        prefs[key] = value
        _store(prefs)
        return prefs


def selected_engine() -> str:
    """The persisted engine preference; unset/unknown values read as **fused**.

    D204 flipped this from builtin. It is only the SELECTION —
    ``effective_engine()`` ANDs it with live availability, so "fused by default"
    can never mean "broken by default" on a machine without the package; and a
    stored ``"builtin"`` still pins builtin, because that is a choice the user
    made and not a default to override.
    """
    value = read_prefs().get("engine")
    return value if value in VALID_ENGINES else "fused"


def reader_enabled() -> bool:
    """Whether the Reader (listen-to-files) mode is offered (default off — opt-in).

    Reader is an accessibility affordance: a preview mode that reads text files
    and PDFs aloud. It's off until the user turns it on from the Preferences
    page, at which point the reader template's condition.py gate (SPEC CT-12)
    starts allowing the mode on the file types it's bound to. This is a global
    feature switch, not a per-file sniff — the gate ignores the target path and
    consults only this value. Any non-`true` stored value (missing/legacy)
    reads as off.
    """
    return read_prefs().get("reader_enabled") is True


def canvases_enabled() -> bool:
    """Whether Fused Workbench is turned on — and with it Canvases (default
    off — opt-in, D427). Preferences > Integrations > Fused Workbench > "Enable Fused
    Workbench" writes this key (owner, 2026-11-26: one switch, no separate
    Canvases setting); the key keeps its old name so an install that had
    Canvases on has Workbench on.

    Canvases is the legacy-workbench bridge: a Fused account, a listing of
    remote canvases, and a per-canvas workspace with an embedded live workbench.
    Most machines never open one, so it is off until the user turns it on from
    the Preferences page, at which point the shell starts OFFERING it — the
    sidebar row (once there is also an account behind it) and the Settings menu
    entry.

    A SWITCH OVER THE ENTRY POINTS, NOT A ROUTE GUARD: `/canvases` and
    `/canvases/<env>/<name>` keep answering while this is off, the same way the
    signed-out state has always left them reachable and let the page explain
    itself. A deep link, a bookmark, or a workspace someone still has open is
    not what a reader turning this off asked to lose; the nav entries for a
    feature they do not use is. Any non-`true` stored value (missing/legacy)
    reads as off, so an existing install — signed in or not — has to opt in.
    """
    return read_prefs().get("canvases_enabled") is True


def native_windows_enabled() -> bool:
    """Whether the macOS app shows the shell in its own native windows
    (mac_window.py) instead of browser tabs (default ON — opt-out).

    Same idiom as `indexing_enabled`: absence and any non-`false` stored
    value both read as ON, so a fresh install and one that never touched the
    checkbox get windows; only a stored `false` keeps the browser. The
    launcher (⌥Space) is NOT behind this switch — it stays on either way and
    simply opens its pick in a browser tab while this is off. Read by
    `app.py` at boot and applied live through
    `window_policy.native_hooks["apply"]` on a PUT.
    """
    return read_prefs().get("native_windows_enabled") is not False


def spotlight_apps_enabled() -> bool:
    """Whether the macOS app keeps one launcher bundle per app in
    ``~/Fused/app`` under ``~/Applications/Fused Apps``, so ⌘Space, Launchpad
    and the Dock open Fused apps (spotlight_apps.py). An Experimental flag,
    default OFF (opt-in): only a stored ``true`` turns it on, and off removes
    the bundles.
    """
    return read_prefs().get("spotlight_apps_enabled") is True


def chromium_windows_enabled() -> bool:
    """Whether a NEW macOS app window is hosted by the Chromium (CEF) engine
    instead of WKWebView. Default ON (D1415: the app ships the engine); an
    explicit ``false`` opts out — the `is not False` idiom of
    `native_windows_enabled`, not the `is True` of the opt-in features.

    Read by `mac_window.WindowManager` at EVERY window open, not once at
    boot: flipping it changes what the next window gets, and open windows
    keep the engine they were born with. It only takes effect when the
    engine is on disk (`fused_render.chromium.status()["state"] == "ready"`);
    a host without one (a dev checkout, an Intel build — the engine is Apple
    silicon only) keeps WebKit. The dock, launcher, pinned popover and
    recording pill are never behind this switch.

    No row since D1801: the Browser switch turns it on (browser tabs live in
    Chromium windows); with Browser off the legacy stored value is honoured
    silently, so the shipped default (on) and an old opt-out both hold.
    """
    p = read_prefs()
    return p.get(BROWSER_KEY) is True or p.get("chromium_windows_enabled") is not False


def app_sharing_enabled() -> bool:
    """Whether the unified Share sheet is offered (default off — opt-in).

    ON, every surface that lets a reader take an app out of this machine — the
    /apps card's hover chip and right-click menu, the app page header, the
    explorer kebab, the explorer folder row — shows ONE "Share" entry, and the
    sheet behind it holds both routes: a public link on the reader's Fused
    account (share_app.py) and the `.fused` file download (SPEC §43). OFF, the
    same five surfaces show the plain Export / Download action they carried
    before the sheet existed: the `.fused` file lands in Downloads and a toast
    says where. The link route is not reachable at all while this is off — the
    sheet is the only thing that opens it, and nothing opens the sheet.

    A SWITCH OVER THE ENTRY POINTS, like `canvases_enabled`: the /api/share/*
    routes keep answering, so a script or a page that already talks to them is
    not what a reader turning this off asked to lose. Any non-`true` stored
    value (missing/legacy) reads as off, so every install has to opt in.
    """
    return read_prefs().get("app_sharing_enabled") is True


def live_previews_enabled() -> bool:
    """Whether card thumbnails may render the LIVE app (default off — opt-in).

    The /apps hub's cards (AppPreviewCard) and the explorer's bookmark, recent
    and folder cards (BookmarkCards) can show a scaled-down iframe of the page
    itself when there is no authored `preview.png` — and a still-thumbed app
    card swaps that iframe in on hover. Each one is a whole sandboxed page plus
    its JS runtime, so by default every thumbnail is a still or a plain
    placeholder mark and nothing boots on scroll or hover; a reader who wants
    the live grid turns it on here.

    Same idiom as `canvases_enabled`: only a stored `true` turns it on, so a
    preference file that predates this setting, or one that never touched the
    checkbox, reads as off. Read by the client once per page load and
    republished by the Preferences page on toggle — not consulted by any
    server route; the /render and embed URLs the thumbnails point at keep
    answering regardless.
    """
    return read_prefs().get("live_previews_enabled") is True


def tasks_left_enabled() -> bool:
    """Whether the task rail stands on the LEFT of the window: ALWAYS, since
    2026-12-14 (D1686). It was an Experimental switch (`tasks_left_enabled` in
    prefs.json, D1614); the getter stays for readers of the payload's key, and a
    stored key is ignored. Not consulted by any server route.
    """
    return True


def tasks_inbox_enabled() -> bool:
    """Whether the left bar's list under its + is an INBOX: ALWAYS, since
    2026-12-14 (D1686). It was an Experimental switch (`tasks_inbox_enabled` in
    prefs.json, D1632); the getter stays for readers of the payload's key, and a
    stored key is ignored. Not consulted by any server route.
    """
    return True


def monitor_enabled() -> bool:
    """Whether the process Monitor is offered (default off — opt-in).

    ON, the status bar carries the System chip (shell/SystemDock.tsx: this
    app's CPU and memory, a sparkline, the top processes, "Open Monitor") and
    the shell answers `/monitor` with the process monitor page
    (shell/monitor/MonitorPage.tsx). OFF, the chip is not rendered and
    `/monitor` shows a one-line notice pointing at Preferences, so a bookmark
    to it says what to do rather than opening a page the reader has not
    turned on.

    A SWITCH OVER THE ENTRY POINTS, like `app_sharing_enabled`: the
    /api/system/activity routes keep answering regardless, and the sampler
    costs nothing until something polls it. Any non-`true` stored value
    (missing/legacy) reads as off, so every install has to opt in.
    """
    return read_prefs().get("monitor_enabled") is True


def marketplace_enabled() -> bool:
    """Whether the Community (the sidebar row and the `/marketplace` pages
    that install community apps from the fused-render-community-apps repo
    into `<workspace>/app/`) is offered: ALWAYS, since 2026-10-29. It was an
    opt-in switch (`marketplace_enabled` in prefs.json) while in preview; the
    getter stays so every caller keeps one question to ask, and a stored key
    is ignored.
    """
    return True


# The GitHub contribution loop (docs/CONTRIB_LOOP.md §1) is always on since
# 2026-10-29 (it was one opt-in switch, `contrib_enabled`, and before
# 2026-10-22 four phase switches with a prerequisite chain). Remix keeps its
# own switch, opt-in. This is the RAW stored value, which Preferences shows
# as set; every server branch asks `fused_render.contrib.flags`.
CONTRIB_PREF_KEYS = ("contrib_remix_enabled",)


def contrib_enabled() -> bool:
    """The contribution loop: install sources + share by link, your changes
    + Propose, the author's inbox, merged proposals returning a copy to
    following. Always on; the getter stays for its callers."""
    return True


def contrib_remix_enabled() -> bool:
    """Remix (default off): publish your changed copy as a remix."""
    return read_prefs().get("contrib_remix_enabled") is True


def notify_terminal_sessions_enabled() -> bool:
    """Whether a finished-task notification fires for a session started from
    an INTERACTIVE TERMINAL (`claude` typed by hand) rather than only one
    started through fused-render's own Claude template (default off).

    Every `~/.claude/projects` transcript's `type: "user"` records carry an
    `entrypoint` — "cli" for an interactive terminal, "sdk-cli" for a
    headless/programmatic spawn (what claude_agent/agent.py produces).
    That is the whole signal there is, and it is a PROXY, not proof: an
    unrelated SDK-driven session also reports "sdk-cli", so this preference
    cannot be "only notify about fused-render's own sessions" — it can only
    be "also notify about the ones we're fairly sure are someone's own
    terminal". Default OFF because the reported bug was exactly a plain
    terminal session raising a fused-render notification unasked; a user who
    wants those back opts in explicitly.

    Same idiom as `project_queue_enabled` below: only a stored `true` is on,
    everything else (missing, legacy, junk) stays off. No env override — there
    is nothing a process needs to pin about a Preferences toggle.
    """
    return read_prefs().get("task_notify_terminal_sessions") is True


def project_queue_enabled() -> bool:
    """Whether one folder runs one task at a time — everything else queues
    (default off — opt-in while the queue is in beta).

    Same idiom as `canvases_enabled`: only a stored `true` is on, any other
    value (missing/legacy/junk) reads as off. Off, every
    path behaves exactly as it did before the queue existed — chat sends spawn,
    run-now runs, the scheduler holds per SESSION and not per folder, and the
    `queued` status never appears on a row.

    NO ENV OVERRIDE, deliberately: this is a gate in front of work that already
    runs, and a second env var nobody remembers setting is how a machine ends
    up serialising its tasks for a reason its owner cannot find.
    """
    return read_prefs().get("project_queue_enabled") is True


def holiday_decorations_enabled() -> bool:
    """Whether the window wears its holiday decorations — a Santa hat on the
    left rail's Fused mark and light snow across the header band — from Dec 1
    to Jan 7 (D1683). Default ON: only a stored `false` is off. The season is
    the page's to decide (local date); this is only the reader's switch."""
    return read_prefs().get("holiday_decorations_enabled") is not False


def chat_recap_enabled() -> bool:
    """Whether the in-chat recap fold ("while you were away" and on open, in the
    chat and the Tasks peek) is shown (default ON — only a stored `false` is
    off). The recap is produced on demand, one haiku call per recap. It does
    not affect Tasks titles. The old `task_recap_titles_enabled` key is ignored.
    """
    return read_prefs().get("chat_recap_enabled") is not False


def auto_retry_blocked_enabled() -> bool:
    """Whether the server's background job retries blocked tasks when usage is
    back or the signed-in account changes (default ON — only a stored `false`
    is off, D1717). Read fresh on every pass of the job."""
    return read_prefs().get("auto_retry_blocked") is not False


def canvas_shot_slow_fallback_enabled() -> bool:
    """Whether a canvas screenshot that the native still could not take
    (Screen Recording denied, the window behind another) may fall back to
    the workbench's own in-canvas capture — html-to-image over the graph,
    5–30 s with the canvas locked. Default off on macOS, where the fix is the
    grant (the canvas page refuses with that sentence instead); Windows and
    Linux fall back regardless of this flag, having no grant to point at.
    Same idiom as `project_queue_enabled`: only a stored `true` is on.
    """
    return read_prefs().get("canvas_shot_slow_fallback_enabled") is True


def browser_enabled() -> bool:
    """The one Experimental "Browser" switch (D1801): browser tabs (SPEC
    §58), profiles and the Chromium engine for windows. Learning, pills and
    the call features wait for `browser_assist_enabled` too (D1815).
    Default off; only a stored ``true`` turns it on. Tabs only do anything in
    the macOS app's Chromium windows and the Linux app's native windows."""
    return read_prefs().get(BROWSER_KEY) is True


def browser_tabs_enabled() -> bool:
    """Whether web links open as BROWSER TABS of the window (SPEC §58, D1578)
    instead of the default browser: the Browser switch (D1801)."""
    return browser_enabled()


def browser_assist_enabled() -> bool:
    """The "Assisted calls and suggested actions" switch under Browser (D1815): learning from
    browsing, suggestion pills and every call feature, parked together.
    Default off; counts only while Browser is on, and only a stored ``true``
    turns it on."""
    return browser_enabled() and read_prefs().get(BROWSER_ASSIST_KEY) is True


def browser_learn_enabled() -> bool:
    """Whether the Browser expert learns from the person's own browsing in
    browser tabs (D1747): the "Assisted calls and suggested actions" switch (D1815)."""
    return browser_assist_enabled()


def browser_pills_enabled() -> bool:
    """Whether the panel chat shows suggestion pills (D1780): the "Assisted calls and suggested actions"
    switch (D1815)."""
    return browser_assist_enabled()


def browser_live_pills_enabled() -> bool:
    """Whether a call's transcript proposes pills while a tab listens
    (D1782, SPEC BT-27): the "Assisted calls and suggested actions" switch (D1815)."""
    return browser_assist_enabled()


def browser_call_answers_enabled() -> bool:
    """Whether a question on a call is answered in a breakout shown over the
    page (D1791, SPEC BT-34): the "Assisted calls and suggested actions" switch (D1815)."""
    return browser_assist_enabled()


def browser_call_lookup_model() -> str:
    """"Call lookups: Fast / Smarter" (D1800, an ordinary setting under
    Browser since D1801): "smarter" (the app's sonnet id, the
    default) or "fast" (its haiku id) for a call question's breakout."""
    v = read_prefs().get("browser_call_lookup_model")
    return v if v in ("fast", "smarter") else "smarter"


def browser_call_lookup_tools_enabled() -> bool:
    """Whether call lookups may use the person's connected tools, their read
    tools only (D1800): the "Assisted calls and suggested actions" switch (D1815)."""
    return browser_assist_enabled()


def browser_call_wake_enabled() -> bool:
    """Whether "Claude, …" said on a call becomes a breakout (D1800), while
    the microphone is live in the call: the "Assisted calls and suggested actions" switch (D1815)."""
    return browser_assist_enabled()


def browser_call_screen_enabled() -> bool:
    """Whether a settled change of the shared screen is read into a text
    line (D1800): the "Assisted calls and suggested actions" switch (D1815)."""
    return browser_assist_enabled()


def browser_call_notes_enabled() -> bool:
    """Whether a call's end makes meeting notes (D1792, SPEC BT-35): the "Calls and
    suggestions" switch (D1815)."""
    return browser_assist_enabled()


def browser_listen_enabled() -> bool:
    """Whether a browser tab's bar offers Listen (D1781, SPEC BT-26): the "Calls and
    suggestions" switch (D1815); listening itself starts per tab."""
    return browser_assist_enabled()


def browser_listen_voices_enabled() -> bool:
    """Whether Listen remembers voices across calls (D1798, SPEC BT-33): a
    voice signature of the people on a call, saved beside the profile's
    call transcripts on this Mac only, never audio. Other people's biometric
    data: default off; only a stored ``true`` turns it on, and it reads off
    while "Assisted calls and suggested actions" is (D1815; the stored value is kept). Off,
    the voices file is never read or written."""
    return browser_assist_enabled() and read_prefs().get("browser_listen_voices_enabled") is True


def _voices_left() -> dict:
    """``{"stored": True}`` while "Assisted calls and suggested actions" is off and voices are
    still saved: Settings then keeps the row to delete them (D1815)."""
    if not browser_enabled() or browser_assist_enabled():
        return {}
    from fused_render import browser_voices

    return {"stored": True} if browser_voices.stored() else {}


def task_summary_titles_enabled() -> bool:
    """Whether Tasks rows are titled ONLY by the server's stable `title` (a
    name the reader chose, else the app's own haiku AI title refreshed every
    few prompts and again a minute after each turn settles, else Claude Code's `ai-title`, else the first line of the
    first message) — never by the newest message or
    Claude's reply (default off; only a stored `true` is on). Shown as
    "Stable AI titles"; the key predates that name.
    Rows then carry `title_mode: "summary"`; the key is absent when off."""
    return read_prefs().get("task_summary_titles_enabled") is True

# ---- moved off localStorage (D1386) -----------------------------------------
#
# The four below were browser localStorage keys until D1386. localStorage is
# per ORIGIN, and the desktop app walks ports 1777..1787 then an ephemeral one
# (shell/onboarding.py) — so a relaunch on another port is a new origin with
# empty storage and every one of these silently fell back to its default. The
# client imports its old key once (push here, then remove it) and reads them
# off `/api/prefs` from then on.

#: Tasks-page view tab ids: short lower-case identifiers (the client's
#: `TasksView` names). Unknown-but-well-formed ids are kept — the client drops
#: what it does not know, so a newer client's tab survives an older server.
_TASKS_VIEW_TAB_RE = re.compile(r"^[a-z_]{1,24}$")
MAX_TASKS_VIEW_TABS = 8
# The old ``pinned_tasks`` pref is retired: starred tasks form the Favourites group (D1652).
#: The workspace's shared pinned tabs (SPEC §56 WS-58): one list for every
#: window, each a page's same-origin path+query.
MAX_PINNED_TABS = 50
MAX_PINNED_TAB_URL = 8 * 1024
_PINNED_TAB_BAD = re.compile(r"[\\\x00-\x1f\x7f]")


def bots_autostage() -> bool:
    """"Open the browser when a bot needs me": a bot-initiated hand-over on
    the selected bot opens the Bots page's Stage by itself (default ON — only
    a stored ``false`` turns it off). Was localStorage
    ``browser-bot.autostage``."""
    return read_prefs().get("bots_autostage") is not False


def bots_sounds() -> bool:
    """Whether a hand-over plays the Bots page's chime (default ON — only a
    stored ``false`` turns it off). Was localStorage ``browser-bot.sounds``."""
    return read_prefs().get("bots_sounds") is not False


def bots_clear_enabled() -> bool:
    """Whether the bot chat header shows its Clear context button (a feature
    flag, default OFF — only a stored ``true`` turns it on). Was localStorage
    ``browser-bot.clear``."""
    return read_prefs().get("bots_clear_enabled") is True


def tasks_view_tabs() -> list[str]:
    """The Tasks page's chosen view tabs, in order. ``[]`` — unset, empty or
    unreadable — means "the client's defaults"; never raises."""
    value = read_prefs().get("tasks_view_tabs")
    if not isinstance(value, list):
        return []
    tabs = [t for t in value if isinstance(t, str) and _TASKS_VIEW_TAB_RE.fullmatch(t)]
    return list(dict.fromkeys(tabs))[:MAX_TASKS_VIEW_TABS]


def is_pinned_tab_url(value) -> bool:
    """A pinned tab's page: a same-origin path+query — one leading ``/``
    (never ``//``), no backslash or control character (frontend workspace-lib
    `isPlainPath`), not Home (tab 0 is always pinned and never listed), and
    not a host's whole ``_tabs`` list read as one item (`isTabsListUrl`:
    ``/home,/explorer/view/…,.``, stored by an older build's legacy-url
    rewrite; dropped here, so a stored one leaves the list on load)."""
    if not isinstance(value, str) or not value.startswith("/") or value.startswith("//"):
        return False
    if len(value) > MAX_PINNED_TAB_URL or _PINNED_TAB_BAD.search(value):
        return False
    path = value.split("?", 1)[0].split("#", 1)[0]
    if path.split(",", 1)[0] in ("/", "/home") and "," in path:
        return False
    return path not in ("/", "/home")


def pinned_tabs() -> list[str]:
    """The workspace's pinned tabs, shared by every window, in strip order
    (Home is not listed: it is always tab 0). ``[]`` when unset or
    unreadable; never raises."""
    value = read_prefs().get("pinned_tabs")
    if not isinstance(value, list):
        return []
    return list(dict.fromkeys(t for t in value if is_pinned_tab_url(t)))[:MAX_PINNED_TABS]


# ---- S3 bucket indexes kept on this machine (remote_buckets) -----------------
#
# `remote_index_selected`: which of the account's bucket indexes the sync
# downloads and keeps current, PER SCOPE: `{"<env>/<account tag>": [ids]}`
# (`remote_buckets.scope_key`). Index ids belong to one Workbench environment
# and account, so a pick made signed in as one must not decide what another
# downloads. A scope with no entry = every index in its manifest, which is
# what every install did before the choice existed (or the onboarding hold,
# remote_buckets `held`); a list = only those ids; `[]` = none. Any other
# stored shape (a plain list from an early build of this) reads as unset.
# Written by its own routes (`POST /api/remote-index/select`, `/sync {id}`),
# not by PUT /api/prefs, and not served on `/api/prefs`: the s3:// page and
# the wizard read it per bucket off `GET /api/remote/buckets`.

REMOTE_INDEX_SELECTED_KEY = "remote_index_selected"
MAX_REMOTE_INDEX_SELECTED = 1000


def _clean_ids(value) -> list[str] | None:
    if not isinstance(value, list):
        return None
    return list(dict.fromkeys(v for v in value if isinstance(v, str) and v))[:MAX_REMOTE_INDEX_SELECTED]


def remote_index_selected(scope: str) -> list[str] | None:
    """The chosen index ids for `scope`, in order, or None for "all" (no
    entry, or not a list). Never raises."""
    value = read_prefs().get(REMOTE_INDEX_SELECTED_KEY)
    return _clean_ids(value.get(scope)) if isinstance(value, dict) else None


def edit_remote_index_selected(scope: str, fn) -> list[str] | None:
    """Read-modify-write `scope`'s selection under `_PREFS_LOCK`: `fn(current)`
    gets what `remote_index_selected` reads (None = all) and returns the new
    list, or None to leave the stored value alone. Other scopes' entries are
    kept as they are. Two picks landing in the same tick (the wizard's Save,
    a "sync this one" from the s3:// page) each see the other's write instead
    of erasing it. Answers the selection as it stands afterwards."""
    with _PREFS_LOCK:
        current = remote_index_selected(scope)
        new = fn(current)
        if new is None:
            return current
        new = _clean_ids(new) or []
        prefs = read_prefs()
        stored = prefs.get(REMOTE_INDEX_SELECTED_KEY)
        stored = dict(stored) if isinstance(stored, dict) else {}
        stored[scope] = new
        prefs[REMOTE_INDEX_SELECTED_KEY] = stored
        _store(prefs)
        return new


def claude_strict_mcp_enabled() -> bool:
    """Whether chat and Tasks-page Claude sessions start lean —
    `--strict-mcp-config`, so the user's own MCP servers and claude.ai
    connectors are not launched (about 220 MB less per session; enabled
    plugins' MCP servers are kept). Default OFF: only a stored `true` turns it
    on. `claude_agent/agent.py::_strict_mcp_pref` reads the same key."""
    return read_prefs().get("claude_strict_mcp_enabled") is True


VALID_CLAUDE_PERMISSIONS = ("plan", "prompt", "risky", "acceptEdits", "auto")


def claude_default_permission() -> str:
    """Approvals mode a new Claude chat starts in (`claude_default_permission`
    pref): plan | prompt | acceptEdits | auto, `"auto"` when unset or junk.
    `claude_agent/agent.py::_default_permission_pref` reads the same key."""
    from fused_render.agent_backends import roots
    value = roots.canonical_permission_mode(read_prefs().get("claude_default_permission"))
    return value if value in VALID_CLAUDE_PERMISSIONS else "auto"


def lan_enabled() -> bool:
    """Whether the user's apps (everything under ~/Fused plus linked folders)
    are shared with the local network (default off — opt-in). The switch
    fused_render/lan.py reads: on, an https listener on every interface serves
    those apps to the Fused Render app on a phone on the same Wi-Fi. A
    feature flag, not a route guard: the loopback server is untouched either
    way."""
    return read_prefs().get("lan_enabled") is True


def lan_remote_enabled() -> bool:
    """Away access (docs/REMOTE_ACCESS.md): paired phones may also reach the
    phone listener off the Wi-Fi, over the computer's tailnet (tunnel/).
    Default off; needs ``lan_enabled`` (the same listener)."""
    return read_prefs().get("lan_remote_enabled") is True


#: The six agent switches (D17, docs/COPILOT_BACKEND.md; the third from
#: docs/CODEX_BACKEND.md, the fourth from docs/GEMINI_BACKEND.md, the fifth
#: from docs/OPENCODE_BACKEND.md, the sixth from docs/CURSOR_BACKEND.md).
#: Claude Code is on unless a stored `false` turns it off; Copilot, Codex,
#: Gemini, OpenCode and Cursor are off unless a stored `true` turns them on.
#: Asymmetric defaults on purpose — "Claude by default" is the owner's rule —
#: and `put_prefs` refuses the write that would clear all six.
#: `VALID_DEFAULT_BACKENDS` is in `registry.ORDER`: the PUT's default re-point
#: walks it and takes the first agent that is on.
AGENT_BACKEND_KEYS = {"claude": "claude_enabled", "copilot": "copilot_enabled",
                      "codex": "codex_enabled", "gemini": "gemini_enabled",
                      "opencode": "opencode_enabled", "cursor": "cursor_enabled"}
VALID_DEFAULT_BACKENDS = ("claude", "copilot", "codex", "gemini", "opencode", "cursor")


def backend_enabled(backend: str) -> bool:
    """Whether `backend` ("claude" | "copilot" | "codex" | "gemini" |
    "opencode" | "cursor") may start
    chats and tasks. Unknown backend reads as off. See
    `agent_backends.registry.enabled_ids` for the never-empty guarantee this
    feeds."""
    key = AGENT_BACKEND_KEYS.get(backend)
    if key is None:
        return False
    value = read_prefs().get(key)
    if backend == "claude":
        return value is not False
    return value is True


def claude_enabled() -> bool:
    return backend_enabled("claude")


def copilot_enabled() -> bool:
    return backend_enabled("copilot")


def codex_enabled() -> bool:
    return backend_enabled("codex")


def gemini_enabled() -> bool:
    return backend_enabled("gemini")


def opencode_enabled() -> bool:
    return backend_enabled("opencode")


def cursor_enabled() -> bool:
    return backend_enabled("cursor")


def default_backend() -> str:
    """The agent new chats and tasks start from, as stored — `"claude"` when
    unset or junk. Whether it is ENABLED is the registry's question
    (`agent_backends.registry.default_id`), which re-points to an enabled one."""
    value = read_prefs().get("default_backend")
    return value if value in VALID_DEFAULT_BACKENDS else "claude"


def _agents_state() -> dict:
    """`{"claude": bool, "copilot": bool, "codex": bool, "gemini": bool,
    "opencode": bool, "cursor": bool, "default": id}` for `GET /api/prefs`. Imported lazily: the registry reads
    this module for the switches. The REGISTRY's answer, not the raw switches:
    a hand-edited prefs.json that turns every switch off reads as Claude on
    there, and this page must agree."""
    from fused_render.agent_backends import registry

    return {"claude": registry.is_enabled("claude"),
            "copilot": registry.is_enabled("copilot"),
            "codex": registry.is_enabled("codex"),
            "gemini": registry.is_enabled("gemini"),
            "opencode": registry.is_enabled("opencode"),
            "cursor": registry.is_enabled("cursor"),
            "default": registry.default_id()}


def inference_engines() -> dict:
    """The per-capability INFERENCE engine preferences, as stored (D302).

    A different thing entirely from ``selected_engine()`` above, which is about
    /api/run — this one says which local-model backend serves a capability when
    two can. `{capability: "auto" | runner code}`, and an absent capability
    means "auto", so the empty dict is the default and every machine starts
    there.

    **Returned raw, and validated at the point of USE rather than here.** A
    value naming a runner that cannot run on this machine is a legitimate thing
    to have stored — prefs.json travels between machines in a synced home
    directory — and `registry.resolve()` is what decides it cannot be honoured
    today. Correcting it here would silently rewrite a choice the user made on
    another machine and would make it un-restorable; the AI Models and
    Preferences pages instead show it as stored, with the reason it is not in
    force. Non-string values are dropped, because those cannot have come from
    this app and the one thing that must not happen is an arbitrary object
    reaching a resolution.
    """
    stored = read_prefs().get("engines")
    if not isinstance(stored, dict):
        return {}
    return {str(k): v for k, v in stored.items() if isinstance(v, str)}


def engine_for_capability(capability: str) -> str:
    """One capability's engine preference — `AUTO_ENGINE` when unset.

    `registry.preferred_code()` is the only caller, and calls it on every
    resolution: a preference is a file, and changing one must apply to the next
    load with no restart (the same no-restart discipline as the template
    registries, CT-5).
    """
    value = inference_engines().get(capability)
    return value if isinstance(value, str) and value else AUTO_ENGINE


def model_engines() -> dict:
    """The per-MODEL engine pins, as stored (D1456): `{repo_id: runner code}`.

    The sibling of `inference_engines()` and read under the same rule — returned
    raw, validated at the point of USE, non-strings dropped — because a pin
    travels in a synced prefs.json exactly as the per-capability choice does,
    and one naming a runner this machine lacks is to be IGNORED with a reason
    (`registry.resolve_for_model`), never rewritten here. An absent id means
    "no pin": the model follows the format classifier and the capability's
    own preference.
    """
    stored = read_prefs().get("model_engines")
    if not isinstance(stored, dict):
        return {}
    return {str(k): v for k, v in stored.items() if isinstance(v, str)}


def engine_for_model(model_id: str) -> str:
    """One model's pin — `AUTO_ENGINE` when there is none. Read on every
    resolution, for the reason `engine_for_capability` is."""
    value = model_engines().get(model_id)
    return value if isinstance(value, str) and value else AUTO_ENGINE


def _valid_model_engine_choice(model_id: str, code: str) -> str | None:
    """None if `code` may be stored as `model_id`'s pin, else why not.

    The capability is the one the LOCAL CACHE reads off the snapshot, so a pin
    can only be set on a model that is downloaded (nothing to pin otherwise) and
    only to a runner that serves what that model is. Availability stays out of
    it, as with `_valid_engine_choice`.
    """
    from fused_render.ai import hub_cache

    reading = hub_cache.cached_capability(model_id)
    if not reading.cached or not reading.capability:
        return f"{model_id!r} is not downloaded, so there is nothing to pin"
    return _valid_engine_choice(reading.capability, code)


def _valid_engine_choice(capability: str, code: str) -> str | None:
    """None if `code` is a legal choice for `capability`, else why not.

    Legal is a much weaker claim than USABLE, deliberately: a runner that this
    machine cannot run is still a legal choice to store (see
    `inference_engines`). What is refused is a value that could never mean
    anything — an unknown capability, or a runner that does not serve the
    capability it is being set on — because those cannot be honoured on any
    machine and there is nothing for a page to explain about them.
    """
    from fused_render.ai import registry

    if capability not in registry.capabilities():
        return f"{capability!r} is not a capability this build knows"
    if code == AUTO_ENGINE:
        return None
    runner = registry.by_code(code)
    if runner is None:
        return f"{code!r} is not a runner this build knows"
    if runner.capability != capability:
        return f"{code!r} does not serve {capability!r}"
    return None


#: Process-level switch for file indexing, same shape as `FUSED_RENDER_CALLS`
#: (calls.enabled_override): unset → the preference decides; an off-word
#: ("0", "false", "no", "off") forces indexing off; any other value forces it
#: on. The force-ON side exists for dev runs, which default OFF (below).
INDEXING_ENV = "FUSED_RENDER_INDEXING"


def indexing_override() -> bool | None:
    raw = os.environ.get(INDEXING_ENV)
    if raw is None:
        return None
    return raw.strip().lower() not in ("0", "false", "no", "off")


def is_dev_run() -> bool:
    """A `scripts/dev.sh` server (it exports FUSED_RENDER_DEV=1; nothing in a
    packaged app ever sets it — routers/config.py reports the same bit as
    `dev`). pytest does not set it, so test defaults are untouched."""
    return os.environ.get("FUSED_RENDER_DEV") == "1"


def is_desktop_app() -> bool:
    """The server runs inside the native desktop app: the macOS app
    (`app.py configure_desktop_instance`) or the Linux/Windows supervisor
    (`supervisor/paths.py child_environment`) sets the desktop instance
    id + token env pair; a pip/CLI/browser server and dev.sh never do. A
    half-set pair is not the app."""
    from fused_render import paths
    try:
        return paths.desktop_instance() is not None
    except RuntimeError:
        return False


def indexing_enabled() -> bool:
    """Whether background file-index scanning may run at all (default ON
    only inside the native desktop app; OFF for browser/CLI installs and
    dev runs).

    With NO stored preference the default is ON only when `is_desktop_app()`
    and not `is_dev_run()`. A whole-home scan is a heavy background cost the
    user did not ask for outside the app, and the desktop app has the Full
    Disk Access onboarding flow that makes it worthwhile. Opt in with
    Preferences -> Indexing (stores `indexing_enabled: true`) or
    `FUSED_RENDER_INDEXING=1` for the process. The stored preference wins
    over the default either way, so a user who turned it on (or off) stays
    that way across restarts; the env override wins over both.

    Dev runs stay OFF even if desktop were faked: every worktree server used
    to watch the whole home dir and compact the index alongside the installed
    app, which put a 10-core Mac at load ~500 and the desktop app past its
    boot cutoff (2026-10-16 diagnostics).

    An existing non-desktop install with no stored preference now stops
    starting new scans; its on-disk index is kept and still answers
    `/api/index/rank`. Turning this off never deletes the index or stops
    ranking — only new scans are refused. Every trigger that can start one
    (the startup scheduler, the on-demand scan routes, the freshness cadence,
    mutation-triggered rescans) reads this per call, same as `reader_enabled`,
    so a toggle applies to the very next one with no server restart.
    """
    override = indexing_override()
    if override is not None:
        return override
    stored = read_prefs().get("indexing_enabled")
    if stored is None and (is_dev_run() or not is_desktop_app()):
        return False
    return stored is not False


def git_auto_sync_enabled() -> bool:
    """Whether the app pulls and pushes its own git commits (default ON).

    Same idiom as `indexing_enabled`: absence and any non-`false` stored value
    read as enabled. Read per call by `git_upstream`'s auto-sync, so a toggle
    applies to the very next trigger with no restart. Off means today's
    behaviour exactly: the "Update" card for behind repos and manual flows.
    """
    return read_prefs().get("git_auto_sync_enabled") is not False


def auto_download_updates_enabled() -> bool:
    """Whether a found app update is downloaded without a click (default OFF).

    Only a stored `true` is on. Read per check by the update manager, so a
    toggle applies to the very next check with no restart. Restart stays
    user-initiated either way: this only moves "available" to "installed".
    """
    return read_prefs().get("auto_download_updates") is True


def index_low_impact_enabled() -> bool:
    """Whether the file index runs in *low-impact* mode (default OFF — opt-in
    like `project_queue_enabled`).

    On, the index trades freshness for a quiet machine: one watcher owner per
    Mac (a machine-wide lease the installed :1777 app wins), longer and
    load-aware rescan floors, one scan worker at a time at a lower priority,
    watcher events dropped for search-hidden dot-folders and the app's own
    support dir, the startup scan deferred until after the server is ready,
    and compaction rewriting only the touched partitions. Read per call —
    the gate acts on the next trigger, no restart needed, except the worker
    which receives it through its run spec (`index/runner.py`).
    """
    return read_prefs().get("index_low_impact_enabled") is True


def ranked_search_enabled() -> bool:
    """Whether index-backed search orders hits by relevance score (default ON
    — D720). Off means the SQL branch that drops scoring entirely: hits come
    back `depth ASC, rel ASC` (shallowest, then alphabetical) instead.

    A sibling of `indexing_enabled`, NOT a member of `IndexConfig`/
    config.json: `POST /api/index/config` reconciles ignore-rule fingerprints
    and can kick off a rescan, and this is a query-time DISPLAY preference
    that must never be able to trigger one. Same idiom as `indexing_enabled`
    and `calls_enabled`: absence and any non-`false` stored value both read
    as enabled, so a preference file that predates this setting — every
    existing install — keeps the scored ordering exactly as before.
    """
    return read_prefs().get("ranked_search_enabled") is not False


def _warm_run_env() -> bool | None:
    """`FUSED_RENDER_WARM_RUN` as a tri-state (None = unset/unrecognised)."""
    raw = os.environ.get("FUSED_RENDER_WARM_RUN")
    if raw is None:
        return None
    raw = raw.strip().lower()
    if raw in ("0", "false", "off", "no"):
        return False
    if raw in ("1", "true", "on", "yes"):
        return True
    return None


def warm_run_enabled() -> bool:
    """Whether `/api/run` may claim a pre-spawned idle interpreter (SPEC PY-20,
    default ON). `FUSED_RENDER_WARM_RUN` wins over the stored pref, the way
    `FUSED_RENDER_ENGINE` does; POSIX only, so Windows is always off. Same
    idiom as `ranked_search_enabled`: absence and any non-`false` stored value
    read as enabled."""
    if os.name != "posix":
        return False
    forced = _warm_run_env()
    if forced is not None:
        return forced
    return read_prefs().get("warm_run_enabled") is not False


def calls_enabled() -> bool:
    """Whether the app call log records anything (default ON — see calls.py).

    On by default because a diagnostic that has to be switched on before the
    thing you wanted to diagnose is worthless: the interesting call already
    happened. `FUSED_RENDER_CALLS=0` is the process-level off switch that beats
    this pref. Any non-`false` stored value (including missing) reads as on.
    """
    return read_prefs().get("calls_enabled") is not False


def calls_params_mode() -> str:
    """How much of a run's params the log keeps: full | keys | off.

    Default `full`: params are the inputs the author's own code already
    received and are usually the whole repro (the same named trade-off the
    serve plane's error records make), and locally they are already sitting in
    the URL bar. `keys` keeps only the key names for a page whose param is a
    secret; `off` keeps nothing.
    """
    value = read_prefs().get("calls_params")
    return value if value in VALID_CALLS_PARAMS else "full"


def calls_retention_days() -> int:
    """How long call-log files are kept (default 14, matching the serve plane's
    `errors/` lifecycle rule). 0 disables age-based pruning — the directory
    size cap in calls.sweep() still applies."""
    value = read_prefs().get("calls_retention_days")
    if isinstance(value, int) and 0 <= value <= 3_650:
        return value
    return DEFAULT_CALLS_RETENTION_DAYS


DEFAULT_CLAUDE_MAX_CONCURRENT_SESSIONS = 10


def claude_max_concurrent_sessions() -> int:
    """How many Claude sessions may run at once before the scheduler queues the
    rest (default 10). 0 = unlimited. Read by `session_cap.cap`."""
    value = read_prefs().get("claude_max_concurrent_sessions")
    if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 64:
        return value
    return DEFAULT_CLAUDE_MAX_CONCURRENT_SESSIONS


def ai_idle_unload_minutes() -> int:
    """How long a resident model may sit idle before the reaper unloads it
    (default 5). 0 disables the reaper — see `ai.supervisor.reap_idle`."""
    value = read_prefs().get("ai_idle_unload_minutes")
    if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 1_440:
        return value
    return DEFAULT_AI_IDLE_UNLOAD_MINUTES


def ai_idle_unload_minutes_override() -> int | None:
    """The window `FUSED_RENDER_AI_IDLE_MINUTES` actually imposes, or None when
    it imposes nothing — unset, empty, or not an integer.

    Same two-questions shape as `calls.retention_days_override()`: "is the
    variable set" and "is it in force" differ for an unparsable value, and a
    `forced_by` derived from presence alone would disable the page's control
    and blame a variable that decided nothing (D150).
    """
    raw = os.environ.get(AI_IDLE_MINUTES_ENV)
    if not raw:
        return None
    try:
        return max(0, int(raw))
    except ValueError:
        return None


def effective_ai_idle_unload_minutes() -> int:
    """What the reaper actually uses right now — the resolver `supervisor`
    itself calls, so the page can never report a window the reaper isn't
    honouring."""
    override = ai_idle_unload_minutes_override()
    return ai_idle_unload_minutes() if override is None else override


def _ai_idle_state() -> dict:
    """The `ai_idle` block of GET /api/prefs — same shape as `_calls_effective`:
    the stored choice, what is actually in force, and what's forcing it."""
    return {
        "minutes": ai_idle_unload_minutes(),
        "effective_minutes": effective_ai_idle_unload_minutes(),
        "forced_by": _forced_by(AI_IDLE_MINUTES_ENV, ai_idle_unload_minutes_override()),
    }


def fused_engine_available() -> bool:
    """Whether the fused backend is importable, resolved off the request path:
    engine.warm() caches it at startup, a mid-session install flips it via
    invalidate()."""
    from fused_render import engine as _engine

    return _engine.available_nonblocking()


def effective_engine() -> str:
    """The engine /api/run uses **right now** — the single resolver both the
    server's dispatch (`server.current_engine`) and the Preferences page
    (`engine_state`) go through, so the "currently running" label can never
    disagree with what actually executes a page.

    `FUSED_RENDER_ENGINE` overrides the pref (validated at startup by
    `server._forced_engine`, which fails loudly for `=fused` when the package
    is missing); otherwise the persisted pref decides. Availability is
    resolved **live** on every call — an `=auto` override, or a `fused` pref,
    both reflect a mid-session install/removal without a server restart
    (the earlier startup-frozen resolution let the page and dispatch drift
    after an install).
    """
    from fused_render import engine as _engine

    forced = _engine.forced_override()
    if forced is not None:
        if forced == "builtin":
            return "builtin"
        # auto / fused: fused iff importable now (=fused was startup-validated).
        return "fused" if fused_engine_available() else "builtin"
    return "fused" if (selected_engine() == "fused" and fused_engine_available()) else "builtin"


def engine_state() -> dict:
    """The engine block of GET /api/prefs.

    ``effective`` is `effective_engine()` — the SAME resolver the server's
    /api/run dispatch uses, so the page never reports a different running
    engine than the one executing pages. ``forced_by`` is the raw
    FUSED_RENDER_ENGINE value when set (the process override that beats the
    pref).
    """
    return {
        "selected": selected_engine(),
        "effective": effective_engine(),
        "forced_by": os.environ.get("FUSED_RENDER_ENGINE"),
        "fused_available": fused_engine_available(),
    }


def _lan_status() -> dict:
    try:
        from fused_render import lan

        return lan.status()
    except Exception as e:  # noqa: BLE001 — a status read must never fail prefs
        return {"running": False, "url": None, "error": str(e)}


def _workbench_state() -> dict:
    # Imported here, not at module top: fusedcli is the heavier module and
    # calls.py imports prefs on a hot path.
    from fused_render import fusedcli

    return {
        "env": fusedcli.workbench_env(),
        "locked": fusedcli.workbench_env_locked(),
        "choices": list(fusedcli.workbench_env_choices()),
        # The environments turned on (PUT `workbench_envs_enabled`): the
        # catalog's picker offers these and the default is one of them.
        "enabled": list(fusedcli.enabled_workbench_envs()),
        # A Fused employee's hosted sign-in (fusedcli.is_staff): the internal
        # environments' rows are drawn only then.
        "staff": fusedcli.is_staff(read_prefs()),
    }


def _unavailable_features() -> dict:
    """`{feature: reason}` for what this device cannot do; an absent key means
    available. The Preferences rows tagged `needs: <feature>` stay visible but
    disabled, and show the reason in place of their status line. Cheap and
    never raises: each probe is wrapped, and a probe that fails reports
    nothing (a row left enabled is better than one wrongly locked)."""
    from fused_render import _platform, extras

    out: dict = {}

    def probe(feature: str, missing, reason) -> None:
        try:
            if missing():
                out[feature] = reason() if callable(reason) else reason
        except Exception:  # noqa: BLE001 - a broken probe must not break /api/prefs
            pass

    for extra in ("index", "hf", "fused"):
        probe(extra, lambda extra=extra: not extras.available(extra),
              f"Needs {extras.install_hint(extra)}")

    def update_missing() -> bool:
        from fused_render import update
        from fused_render.update import pypi

        # The CLI's PyPI manager is check-only: it cannot install, so it
        # counts as "no updater" for the auto-download pref.
        m = update.manager()
        return (m is None or m is pypi.manager()) and not update.supported()

    probe("update", update_missing,
          lambda: "Not available on Windows" if _platform.IS_WINDOWS
          else "Only the packaged desktop app updates itself \u2014 "
               "update with pip install -U fused-render")
    probe("native_windows", lambda: not _native_windows_state()["available"],
          lambda: "Not available on Windows" if _platform.IS_WINDOWS
          else "Only in the desktop app")

    def terminal_missing() -> bool:
        from fused_render import pty_session

        return not pty_session.terminal_available()

    probe("terminal", terminal_missing, f"Needs {extras.install_hint('cli')}")
    return out


def _prefs_response() -> dict:
    return {
        # Read FIRST: everything below is read after it, so the payload is at
        # least as new as the revision it carries (see `_REVISION`).
        "revision": revision(),
        # Features this device lacks, with the reason (see `_unavailable_features`).
        "unavailable": _unavailable_features(),
        "engine": engine_state(),
        # Whether the Reader (listen-to-files) accessibility mode is offered (opt-in).
        "reader": {"enabled": reader_enabled()},
        # Whether the Canvases feature is offered at all — its sidebar row and
        # its Settings menu entry (opt-in, D427). Not a route guard; see
        # `canvases_enabled`.
        "canvases": {"enabled": canvases_enabled()},
        # Whether the unified Share sheet (public link + .fused file) is offered
        # in place of the plain Export / Download action (opt-in, default off).
        # Not a route guard; see `app_sharing_enabled`.
        "app_sharing": {"enabled": app_sharing_enabled()},
        # Whether card thumbnails may render the live app in a scaled iframe
        # (opt-in, default off). Off, every thumbnail is a still or a
        # placeholder mark; see `live_previews_enabled`.
        "live_previews": {"enabled": live_previews_enabled()},
        # The task rail on the left and its inbox are always on (D1686); the
        # keys stay in the payload for readers that still ask.
        "tasks_left_enabled": tasks_left_enabled(),
        "tasks_inbox_enabled": tasks_inbox_enabled(),
        # Whether the process Monitor (status-bar System chip + /monitor page)
        # is offered (opt-in, default off). Not an API guard; see
        # `monitor_enabled`.
        "monitor": {"enabled": monitor_enabled()},
        # The Community and the contribution loop are always on (2026-10-29);
        # the keys stay in the payload for readers that still ask. Remix is
        # RAW as stored (opt-in, default off).
        "marketplace": {"enabled": marketplace_enabled()},
        "contrib": {"enabled": contrib_enabled(), "remix": contrib_remix_enabled()},
        # The DEFAULT Fused environment (fusedcli.workbench_env): the canvas
        # catalog's initial pick, the `fused` wrapper outside a clone, share
        # uploads. Canvases carry their own env, so writing it (PUT below)
        # touches no sync manager. `locked` means FUSED_RENDER_WORKBENCH_ENV
        # pins it for the process.
        "workbench": _workbench_state(),
        # Whether the macOS app opens the shell in native windows rather than
        # browser tabs (default ON, opt-out). `available` says whether THIS
        # process can honour it — the packaged macOS app installs the hook; a
        # `fused-render serve` or another platform has no windows to offer, so
        # the Preferences section stays hidden there.
        "native_windows": _native_windows_state(),
        # Whether Fused apps get launcher bundles for macOS Spotlight
        # (experimental, opt-in, default off); `available` only in the
        # release Mac app.
        "spotlight_apps": _spotlight_apps_state(),
        # The experimental Chromium engine for the macOS windows (opt-in):
        # `available` is "this process has native windows on macOS", and
        # `engine` is the download state the page shows next to the toggle.
        "chromium_windows": _chromium_windows_state(),
        # Whether a finished-task notification fires for a session that
        # entered from an interactive terminal (default off, opt-in) — see
        # `notify_terminal_sessions_enabled`'s own doc comment for why this
        # can only ever be a best-effort signal, not a guarantee.
        "task_notify": {"terminal_sessions": notify_terminal_sessions_enabled()},
        # Whether one folder runs one task at a time (opt-in beta). Its own key
        # rather than a third field under `chat`: the gate governs the
        # scheduler and the Tasks board as much as it does a chat send, and
        # filing it under the chat would say it was the composer's setting.
        # No `forced_by` twin — there is no env override to report; see
        # `project_queue_enabled`.
        "queue": {"enabled": project_queue_enabled()},
        # Whether the in-chat recap fold is shown (default on,
        # `chat_recap_enabled`). Does not touch Tasks titles.
        "chat_recap": {"enabled": chat_recap_enabled()},
        # Blocked tasks retry themselves (default on, D1717).
        "auto_retry": {"enabled": auto_retry_blocked_enabled()},
        # The Santa hat and header snow, Dec 1 – Jan 7 (default on, D1683).
        "holiday_decorations": {"enabled": holiday_decorations_enabled()},
        # The slow in-canvas screenshot fallback on a Mac
        # (`canvas_shot_slow_fallback_enabled`; off by default).
        "canvas_shot": {"slow_fallback": canvas_shot_slow_fallback_enabled()},
        # The one Experimental "Browser" switch (`browser_enabled`, D1801; off
        # by default). `linux`: this Linux app shows native windows, which
        # draw the tabs' pages as web views of their own (no Chromium engine
        # to wait for).
        "browser": {"enabled": browser_enabled(), "linux": _browser_tabs_on_linux()},
        # Under Browser: learning, pills and calls (`browser_assist_enabled`;
        # off by default, D1815).
        "browser_assist": {"enabled": browser_assist_enabled()},
        # Under that: remember voices (`browser_listen_voices_enabled`;
        # off by default, D1798) and call lookups' model (D1800).
        "browser_listen_voices": {"enabled": browser_listen_voices_enabled(), **_voices_left()},
        "browser_call_lookup": {"model": browser_call_lookup_model()},
        # Stable AI Tasks titles (`task_summary_titles_enabled`).
        "task_summary_titles": {"enabled": task_summary_titles_enabled()},
        # Lean Claude sessions (`claude_strict_mcp_enabled`, default off).
        "claude_strict_mcp": {"enabled": claude_strict_mcp_enabled()},
        "claude_default_permission": claude_default_permission(),
        # The Bots page's three switches and the Tasks page's view tabs —
        # localStorage until D1386 (see the readers' section comment).
        "bots": {"autostage": bots_autostage(), "sounds": bots_sounds(),
                 "clear_enabled": bots_clear_enabled()},
        "tasks_view_tabs": tasks_view_tabs(),
        # The workspace's pinned tabs, one list for every window (WS-58).
        "pinned_tabs": pinned_tabs(),
        # Local-network sharing of ~/Fused/local (lan.py): the STORED switch plus
        # the live listener state (url once it is up, error when it is not), so
        # the Preferences section can show the address a phone types.
        "lan": {"enabled": lan_enabled(), "remote_enabled": lan_remote_enabled(), **_lan_status()},
        # The six agent switches and the agent new chats/tasks start from
        # (docs/COPILOT_BACKEND.md D17, docs/CODEX_BACKEND.md D17,
        # docs/GEMINI_BACKEND.md D17, docs/OPENCODE_BACKEND.md D17,
        # docs/CURSOR_BACKEND.md D17). `default`
        # is the EFFECTIVE one — the stored choice re-pointed to an enabled
        # agent by the registry — so the page never shows a default that is
        # switched off.
        "agents": _agents_state(),
        # Whether background file-index scanning may run (default ON), and
        # whether index-backed search orders hits by relevance score (default
        # ON — D720; off is `depth ASC, rel ASC` instead of scored).
        "indexing": {"enabled": indexing_enabled(), "ranked": ranked_search_enabled(),
                     "low_impact": index_low_impact_enabled()},
        # Whether /api/run may claim a pre-spawned idle interpreter (default
        # ON, PY-20); `forced` = FUSED_RENDER_WARM_RUN decides, not the pref.
        "warm_run": {"enabled": warm_run_enabled(), "forced": _warm_run_env() is not None},
        # Whether app-made git commits are auto-pushed and behind repos are
        # auto fast-forwarded on app open (default ON).
        "git": {"auto_sync": git_auto_sync_enabled()},
        # Whether a found app update is downloaded unattended (default OFF).
        "update": {"auto_download": auto_download_updates_enabled()},
        # Which local-model backend serves each capability (D302). The STORED
        # choice, what is actually resolving, and — when those differ — why, in
        # the registry's own words. Same discipline as `engine` above and
        # `calls` below: the control shows the choice, a line beside it reports
        # reality, and the two are allowed to differ because a preference set on
        # one machine can arrive on another that cannot honour it.
        "engines": _inference_engines_state(),
        # The app call log (calls.py): capture state, param redaction, retention.
        # `dir` lets the page reveal the store through the existing
        # /api/fs/reveal, exactly as `log.path` does.
        "calls": {
            # The STORED prefs — what a PUT round-trips, and what applies once
            # any process override is removed. What is actually in force is the
            # `effective_*` pair below; they differ whenever an env var wins.
            "enabled": calls_enabled(),
            "params": calls_params_mode(),
            "retention_days": calls_retention_days(),
            **_calls_store(),
            **_calls_effective(),
        },
        "claude_sessions": {"max_concurrent": claude_max_concurrent_sessions()},
        # How long an idle local AI model stays resident before the reaper
        # unloads it (SPEC AI-13). Same store/effective/forced_by shape as
        # `calls` above, minus a separate `_store()` helper — there is no
        # directory fact to report alongside this one.
        "ai_idle": _ai_idle_state(),
        # The macOS launcher's shortcut (fused_render/launcher.py): the panel
        # hotkey with its display form, plus whether the running app could
        # bind it (`bound`: None until something tried — a `fused-render
        # serve` never does). `available`
        # says whether the panel exists on this platform at all; the
        # Preferences section renders only then.
        "launcher": _launcher_state(),
        # The in-app search's shortcut (SPEC §57; launcher.get_search_hotkey):
        # every platform, an in-app key the pages match — nothing binds it.
        "search": {"hotkey": _search_hotkey()},
    }


def _chromium_windows_state() -> dict:
    from fused_render import chromium
    from fused_render import window_policy

    hooks = window_policy.native_hooks
    engine = chromium.status()
    # Only the macOS app has windows to put the engine in: the hook says this
    # process shows native windows, `status` says the platform can host CEF
    # (`missing` there = this build carries no engine, e.g. Intel).
    available = ("apply" in hooks and engine["state"] != chromium.UNSUPPORTED
                 and hooks.get("usable", lambda: True)())
    enabled = chromium_windows_enabled()
    # Open windows keep the engine they were born with: how many are not on
    # the one a NEW window gets now (the row offers "Reopen windows"). The
    # target is computed here, cheaply, never through `engine_for_new_window`:
    # that may load CEF, which only the main thread can do.
    target = "chromium" if enabled and engine["state"] == chromium.READY else "webkit"
    count = hooks.get("windows_not_on")
    stale = count(target) if count is not None else 0
    return {"enabled": enabled, "available": available, "engine": engine,
            "stale_windows": stale}


def _browser_tabs_on_linux() -> bool:
    """Whether Browser tabs can run here as the Linux window host's web
    views: a Linux app whose native windows are in use."""
    import sys

    if not sys.platform.startswith("linux"):
        return False
    state = _native_windows_state()
    return bool(state["available"] and state["enabled"])


def _native_windows_state() -> dict:
    from fused_render import window_policy

    hooks = window_policy.native_hooks
    # One hook contract, not a platform if/elif/else: `apply` installed at all
    # is necessary (macOS's app.py and Linux's linux_windows.install both set
    # it; anywhere else hooks stays {} and this is False). Linux
    # additionally installs `usable` — the window host is a separate process
    # that can be absent or have died, so it is asked rather than trusted —
    # while macOS's windows live in-process and installs no such hook; the
    # default `lambda: True` keeps that platform's behavior exactly as before.
    available = "apply" in hooks and hooks.get("usable", lambda: True)()
    return {"enabled": native_windows_enabled(), "available": available}


def _spotlight_apps_state() -> dict:
    """`available`: this process owns the bundles (the packaged release app
    on macOS, spotlight_apps.available) — the Settings row shows only then."""
    from fused_render import spotlight_apps

    return {"enabled": spotlight_apps_enabled(), "available": spotlight_apps.running()}


def _launcher_state() -> dict:
    from fused_render import launcher

    return launcher.settings()


def _search_hotkey() -> str:
    from fused_render import launcher

    return launcher.get_search_hotkey()


def _inference_engines_state() -> dict:
    """The engines block of GET /api/prefs — the registry's own answer, relayed.

    Nothing is re-derived here. `registry.describe_engines()` is the same
    resolution a LOAD goes through, so the Preferences page cannot show an
    engine as serving a capability while a different one actually does — the
    failure `engine_state()` exists to prevent, one feature over. The
    per-capability rows carry their own `choices`, each with the availability
    reason the disabled control shows.

    Imported lazily: the AI registry is not something a preferences read should
    pull in until a page asks about it, and `calls.py` imports this module.
    """
    from fused_render.ai import registry

    return {"capabilities": registry.describe_engines(),
            "models": registry.describe_model_engines(),
            "auto": AUTO_ENGINE}


def _calls_store() -> dict:
    """Where the call store is, and whether it is there yet.

    The writer creates the directory on its first append, so between "capture
    on" and "a page actually called something" the path in `dir` does not
    exist. `dir_exists` is reported rather than papered over by creating it
    here: this is a GET, and a read that provisions storage is a side effect in
    the wrong place — the lazy create belongs to the writer (`_append`), which
    is also what keeps an empty store from appearing for someone who never
    records a call. The UI uses the flag to say "nothing recorded yet" instead
    of sending the explorer to a path that will fail to stat.
    """
    # Imported lazily: calls.py imports this module (for the prefs above), so a
    # module-scope import here would be a cycle.
    from fused_render import calls

    path = calls.store_dir()
    return {"dir": path, "dir_exists": os.path.isdir(path)}


def _calls_effective() -> dict:
    """What capture and retention are *actually* doing, and what forced them.

    `FUSED_RENDER_CALLS` and `FUSED_RENDER_CALLS_RETENTION_DAYS` beat the stored
    prefs inside `calls.enabled()`/`calls.retention_days()`, so reporting only
    the stored values lets the page show capture as on while the process has it
    off — the exact failure `engine_state()` exists to prevent, in the same
    payload. Same treatment here: `effective_*` comes from **the resolvers the
    writer itself calls**, never a second copy of the precedence rule, so the
    page cannot report a state the log isn't in; `*_forced_by` carries the raw
    env value so the UI can name what is overriding — and is null unless that
    value is genuinely in force, which is not the same as being set (`_forced_by`).

    Only these two are overridable — the param-redaction mode has no env var, so
    it gets no pair rather than a misleading always-null one.
    """
    # Imported lazily: calls.py imports this module, so a module-scope import
    # here would be a cycle.
    from fused_render import calls

    return {
        "effective_enabled": calls.enabled(),
        "enabled_forced_by": _forced_by(calls.DISABLE_ENV, calls.enabled_override()),
        "effective_retention_days": calls.retention_days(),
        "retention_forced_by": _forced_by(
            calls.RETENTION_DAYS_ENV, calls.retention_days_override()
        ),
    }


def _forced_by(env_name: str, override) -> str | None:
    """The raw value of `env_name` when it is what's actually in force, else None.

    Gated on the writer's override resolver rather than on the variable merely
    being *set*, because for retention those differ: `calls.retention_days()`
    ignores an empty or non-numeric FUSED_RENDER_CALLS_RETENTION_DAYS and keeps
    using the pref. A `forced_by` derived from presence alone then disables the
    UI control and blames the variable for a window it is not setting — leaving
    the user unable to change retention from the page and unable to fix it by
    editing a variable that was never in force (D148). Same shape as the
    `effective_*` values above: ask the writer, don't re-derive.
    """
    return os.environ.get(env_name) if override is not None else None


def _canvases_on_for_experts() -> None:
    """Canvases just turned on: seed the shipped experts (they wait for Canvases) and make sure the daily update
    runs (idempotent; the server's startup already started it). Best-effort: never fails the preference write."""
    try:
        from fused_render.experts import scheduler, seed

        seed.seed()
        scheduler.start()
    except Exception:  # noqa: BLE001
        logger.exception("experts: seeding after Canvases turned on failed")


def _start_canvases_on_for_experts() -> threading.Thread:
    """`_canvases_on_for_experts` on a daemon thread. A first seed lays out each shipped expert's home with its own
    git history (an init and a commit each, five git runs per expert), seconds of process spawns on Windows: the
    Workbench switch waits on this PUT, so the seed never runs inside it."""
    t = threading.Thread(target=_canvases_on_for_experts, name="experts-seed-canvases-on", daemon=True)
    t.start()
    return t


@router.get("/api/prefs")
def get_prefs():
    return _prefs_response()


@router.put("/api/prefs")
def put_prefs(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    # The old Browser tabs / Listen keys mean the switch they became (D1801).
    if isinstance(body, dict) and any(k in body for k in BROWSER_PUT_ALIASES):
        body = dict(body)
        for old, new in BROWSER_PUT_ALIASES.items():
            if old in body:
                body.setdefault(new, body.pop(old))
    # Partial update: apply only the keys present, so the page can PUT one
    # setting without echoing the others (the engine radio and the reader
    # toggle are independent controls).
    # ONE WRITER AT A TIME (review, 2026-10-04): this is a read-modify-write
    # over the whole file, and `write_pref` above is another. Two requests in
    # flight — this toggling an engine, `/api/tasks/queue` toggling the queue
    # — would otherwise each write the record they read, and the slower one
    # erases the faster one's change. The lock covers the pair, not just the
    # write `storage.write_json` already makes atomic.
    with _PREFS_LOCK:
        prefs = read_prefs()
        changed = False
        if "engine" in body:
            engine = body.get("engine")
            if engine not in VALID_ENGINES:
                return JSONResponse(
                    {"error": f"'engine' must be one of: {', '.join(VALID_ENGINES)}"}, status_code=400
                )
            prefs["engine"] = engine
            changed = True
        if "reader_enabled" in body:
            value = body.get("reader_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'reader_enabled' must be a boolean"}, status_code=400)
            prefs["reader_enabled"] = value
            changed = True
        if "canvases_enabled" in body:
            value = body.get("canvases_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'canvases_enabled' must be a boolean"}, status_code=400)
            prefs["canvases_enabled"] = value
            changed = True
        if "app_sharing_enabled" in body:
            value = body.get("app_sharing_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'app_sharing_enabled' must be a boolean"}, status_code=400)
            prefs["app_sharing_enabled"] = value
            changed = True
        if "live_previews_enabled" in body:
            value = body.get("live_previews_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'live_previews_enabled' must be a boolean"}, status_code=400)
            prefs["live_previews_enabled"] = value
            changed = True
        if "monitor_enabled" in body:
            value = body.get("monitor_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'monitor_enabled' must be a boolean"}, status_code=400)
            prefs["monitor_enabled"] = value
            changed = True
        for contrib_key in CONTRIB_PREF_KEYS:
            if contrib_key in body:
                value = body.get(contrib_key)
                if not isinstance(value, bool):
                    return JSONResponse({"error": f"'{contrib_key}' must be a boolean"},
                                        status_code=400)
                prefs[contrib_key] = value
                changed = True
        if "native_windows_enabled" in body:
            value = body.get("native_windows_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'native_windows_enabled' must be a boolean"}, status_code=400)
            # Written to prefs.json BEFORE `apply`: the Linux window host reads
            # this preference from prefs.json once it is listening (see
            # window_host.py's on_listening callback), so a write that lands
            # first is always visible to a host `apply` could not yet reach —
            # the host never has to keep its spawn-time state once the write is
            # on disk. Only an explicit `False` is a refusal: macOS's `apply`
            # returns None (it only queues work on the main thread). A host that
            # IS reachable but refuses (`apply` -> False) must not be saved as a
            # clean switch — prefs.json and the live host would then disagree for
            # as long as that host keeps running — so the previous value is
            # written back and the PUT fails instead (the page's existing error
            # banner for this toggle covers it; an unreachable host is not this
            # case, see `apply`).
            had_previous = "native_windows_enabled" in prefs
            previous = prefs.get("native_windows_enabled")
            prefs["native_windows_enabled"] = value
            _store(prefs)

            from fused_render import window_policy

            apply_windows = window_policy.native_hooks.get("apply")
            if apply_windows is not None and apply_windows(value) is False:
                if had_previous:
                    prefs["native_windows_enabled"] = previous
                else:
                    del prefs["native_windows_enabled"]
                _store(prefs)
                return JSONResponse(
                    {"error": "the window host refused the native-windows preference; try again"},
                    status_code=409,
                )
            changed = True
        if "spotlight_apps_enabled" in body:
            value = body.get("spotlight_apps_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'spotlight_apps_enabled' must be a boolean"},
                                    status_code=400)
            prefs["spotlight_apps_enabled"] = value
            # Stored before the kick: the sync thread reads the preference.
            _store(prefs)
            from fused_render import spotlight_apps

            spotlight_apps.kick()
            changed = True
        if "chromium_windows_enabled" in body:
            value = body.get("chromium_windows_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'chromium_windows_enabled' must be a boolean"}, status_code=400)
            prefs["chromium_windows_enabled"] = value
            changed = True
        if "task_notify_terminal_sessions" in body:
            value = body.get("task_notify_terminal_sessions")
            if not isinstance(value, bool):
                return JSONResponse(
                    {"error": "'task_notify_terminal_sessions' must be a boolean"}, status_code=400)
            prefs["task_notify_terminal_sessions"] = value
            changed = True
        if "project_queue_enabled" in body:
            value = body.get("project_queue_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'project_queue_enabled' must be a boolean"},
                                    status_code=400)
            prefs["project_queue_enabled"] = value
            changed = True
        if "chat_recap_enabled" in body:
            value = body.get("chat_recap_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'chat_recap_enabled' must be a boolean"},
                                    status_code=400)
            prefs["chat_recap_enabled"] = value
            changed = True
        if "auto_retry_blocked" in body:
            value = body.get("auto_retry_blocked")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'auto_retry_blocked' must be a boolean"},
                                    status_code=400)
            prefs["auto_retry_blocked"] = value
            changed = True
        if "holiday_decorations_enabled" in body:
            value = body.get("holiday_decorations_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'holiday_decorations_enabled' must be a boolean"},
                                    status_code=400)
            prefs["holiday_decorations_enabled"] = value
            changed = True
        if "canvas_shot_slow_fallback_enabled" in body:
            value = body.get("canvas_shot_slow_fallback_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'canvas_shot_slow_fallback_enabled' must be a boolean"},
                                    status_code=400)
            prefs["canvas_shot_slow_fallback_enabled"] = value
            changed = True
        if BROWSER_KEY in body:
            # The one Browser switch (D1801).
            value = body.get(BROWSER_KEY)
            if not isinstance(value, bool):
                return JSONResponse({"error": "'%s' must be a boolean" % BROWSER_KEY}, status_code=400)
            prefs[BROWSER_KEY] = value
            changed = True
        if BROWSER_ASSIST_KEY in body:
            # "Assisted calls and suggested actions" under it (D1815).
            value = body.get(BROWSER_ASSIST_KEY)
            if not isinstance(value, bool):
                return JSONResponse({"error": "'%s' must be a boolean" % BROWSER_ASSIST_KEY}, status_code=400)
            prefs[BROWSER_ASSIST_KEY] = value
            changed = True
        if "browser_listen_voices_enabled" in body:
            value = body.get("browser_listen_voices_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'browser_listen_voices_enabled' must be a boolean"},
                                    status_code=400)
            prefs["browser_listen_voices_enabled"] = value
            changed = True
        if "browser_call_lookup_model" in body:
            value = body.get("browser_call_lookup_model")
            if value not in ("fast", "smarter"):
                return JSONResponse({"error": "'browser_call_lookup_model' must be 'fast' or 'smarter'"},
                                    status_code=400)
            prefs["browser_call_lookup_model"] = value
            changed = True
        if "task_summary_titles_enabled" in body:
            value = body.get("task_summary_titles_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'task_summary_titles_enabled' must be a boolean"},
                                    status_code=400)
            prefs["task_summary_titles_enabled"] = value
            changed = True
        for key in ("bots_autostage", "bots_sounds", "bots_clear_enabled"):
            if key in body:
                value = body.get(key)
                if not isinstance(value, bool):
                    return JSONResponse({"error": f"'{key}' must be a boolean"},
                                        status_code=400)
                prefs[key] = value
                changed = True
        if "tasks_view_tabs" in body:
            value = body.get("tasks_view_tabs")
            if (not isinstance(value, list) or len(value) > MAX_TASKS_VIEW_TABS
                    or not all(isinstance(t, str) and _TASKS_VIEW_TAB_RE.fullmatch(t)
                               for t in value)):
                return JSONResponse(
                    {"error": "'tasks_view_tabs' must be a list of at most "
                              f"{MAX_TASKS_VIEW_TABS} tab ids ([a-z_], 1-24 chars)"},
                    status_code=400)
            # Order kept, repeats dropped; [] stores "use the defaults".
            prefs["tasks_view_tabs"] = list(dict.fromkeys(value))
            changed = True
        if "pinned_tabs" in body:
            value = body.get("pinned_tabs")
            if (not isinstance(value, list) or len(value) > MAX_PINNED_TABS
                    or not all(is_pinned_tab_url(t) for t in value)):
                return JSONResponse(
                    {"error": "'pinned_tabs' must be a list of at most "
                              f"{MAX_PINNED_TABS} same-origin page paths ('/…', not Home)"},
                    status_code=400)
            # Order kept, repeats dropped (two windows pinning at once).
            prefs["pinned_tabs"] = list(dict.fromkeys(value))
            changed = True
        if "claude_strict_mcp_enabled" in body:
            value = body.get("claude_strict_mcp_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'claude_strict_mcp_enabled' must be a boolean"},
                                    status_code=400)
            prefs["claude_strict_mcp_enabled"] = value
            changed = True
        if "claude_default_permission" in body:
            from fused_render.agent_backends import roots
            value = roots.canonical_permission_mode(body.get("claude_default_permission"))
            if value not in VALID_CLAUDE_PERMISSIONS:
                return JSONResponse(
                    {"error": "'claude_default_permission' must be one of: "
                              + ", ".join(repr(v) for v in VALID_CLAUDE_PERMISSIONS)},
                    status_code=400)
            prefs["claude_default_permission"] = value
            changed = True
        if "lan_enabled" in body:
            value = body.get("lan_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'lan_enabled' must be a boolean"}, status_code=400)
            prefs["lan_enabled"] = value
            changed = True
        if "lan_remote_enabled" in body:
            value = body.get("lan_remote_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'lan_remote_enabled' must be a boolean"}, status_code=400)
            prefs["lan_remote_enabled"] = value
            changed = True
        if "engines" in body:
            # A MAP, applied key by key onto whatever is stored — the page changes
            # one capability's engine and must not have to echo the others, which is
            # the same partial-update rule this whole handler follows one level up.
            value = body.get("engines")
            if not isinstance(value, dict):
                return JSONResponse(
                    {"error": "'engines' must be an object of capability -> runner code"},
                    status_code=400,
                )
            engines = inference_engines()
            for capability, code in value.items():
                if not isinstance(code, str):
                    return JSONResponse(
                        {"error": f"'engines[{capability}]' must be a runner code or "
                                  f"{AUTO_ENGINE!r}"},
                        status_code=400,
                    )
                problem = _valid_engine_choice(str(capability), code)
                if problem:
                    return JSONResponse({"error": problem}, status_code=400)
                engines[str(capability)] = code
            prefs["engines"] = engines
            changed = True
        if "model_engines" in body:
            # Same partial-update MAP rule as `engines`, one key per downloaded
            # model. "auto" REMOVES the pin rather than storing it: an absent
            # key is the default, and a pin file must not grow a row per model
            # somebody once touched.
            value = body.get("model_engines")
            if not isinstance(value, dict):
                return JSONResponse(
                    {"error": "'model_engines' must be an object of repo id -> runner code"},
                    status_code=400,
                )
            pins = model_engines()
            for model_id, code in value.items():
                if not isinstance(code, str):
                    return JSONResponse(
                        {"error": f"'model_engines[{model_id}]' must be a runner code or "
                                  f"{AUTO_ENGINE!r}"},
                        status_code=400,
                    )
                if code == AUTO_ENGINE:
                    pins.pop(str(model_id), None)
                    continue
                problem = _valid_model_engine_choice(str(model_id), code)
                if problem:
                    return JSONResponse({"error": problem}, status_code=400)
                pins[str(model_id)] = code
            prefs["model_engines"] = pins
            changed = True
        if "indexing_enabled" in body:
            value = body.get("indexing_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'indexing_enabled' must be a boolean"},
                                    status_code=400)
            prefs["indexing_enabled"] = value
            changed = True
            if value is False:
                # A scan running at the moment of toggle-off is cancelled outright
                # rather than merely refused going forward — the behavior contract
                # says "no scan ever starts" as soon as the pref is off, and a run
                # already in flight is exactly the case where "starts" happened a
                # moment too early. Imported lazily: the index router pulls this
                # module in (via `indexing_enabled` below), so a module-scope
                # import here would be a cycle.
                from fused_render.server.routers.index import cancel_all_scans

                cancel_all_scans()
        if "ranked_search_enabled" in body:
            value = body.get("ranked_search_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'ranked_search_enabled' must be a boolean"},
                                    status_code=400)
            prefs["ranked_search_enabled"] = value
            changed = True
        if "warm_run_enabled" in body:
            value = body.get("warm_run_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'warm_run_enabled' must be a boolean"},
                                    status_code=400)
            prefs["warm_run_enabled"] = value
            changed = True
        if "index_low_impact_enabled" in body:
            value = body.get("index_low_impact_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'index_low_impact_enabled' must be a boolean"},
                                    status_code=400)
            prefs["index_low_impact_enabled"] = value
            changed = True
        if "git_auto_sync_enabled" in body:
            value = body.get("git_auto_sync_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'git_auto_sync_enabled' must be a boolean"},
                                    status_code=400)
            prefs["git_auto_sync_enabled"] = value
            changed = True
        if "auto_download_updates" in body:
            value = body.get("auto_download_updates")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'auto_download_updates' must be a boolean"},
                                    status_code=400)
            prefs["auto_download_updates"] = value
            changed = True
        if "calls_enabled" in body:
            value = body.get("calls_enabled")
            if not isinstance(value, bool):
                return JSONResponse({"error": "'calls_enabled' must be a boolean"}, status_code=400)
            prefs["calls_enabled"] = value
            changed = True
        if "calls_params" in body:
            value = body.get("calls_params")
            if value not in VALID_CALLS_PARAMS:
                return JSONResponse(
                    {"error": f"'calls_params' must be one of: {', '.join(VALID_CALLS_PARAMS)}"},
                    status_code=400,
                )
            prefs["calls_params"] = value
            changed = True
        if "calls_retention_days" in body:
            value = body.get("calls_retention_days")
            if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= 3_650:
                return JSONResponse(
                    {"error": "'calls_retention_days' must be an integer between 0 and 3650"},
                    status_code=400,
                )
            prefs["calls_retention_days"] = value
            changed = True
        if "claude_max_concurrent_sessions" in body:
            value = body.get("claude_max_concurrent_sessions")
            if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= 64:
                return JSONResponse(
                    {"error": "'claude_max_concurrent_sessions' must be an integer between 0 and 64"},
                    status_code=400,
                )
            prefs["claude_max_concurrent_sessions"] = value
            changed = True
        if "ai_idle_unload_minutes" in body:
            value = body.get("ai_idle_unload_minutes")
            if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= 1_440:
                return JSONResponse(
                    {"error": "'ai_idle_unload_minutes' must be an integer between 0 and 1440"},
                    status_code=400,
                )
            prefs["ai_idle_unload_minutes"] = value
            changed = True
        if "workbench_env" in body:
            # Only the DEFAULT environment (see `_workbench_state`): no canvas
            # follows it, so there is nothing to stop first. Refused while
            # the env var pins it, since the write would change nothing.
            from fused_render import fusedcli

            value = body.get("workbench_env")
            if not fusedcli.is_known_env(value):
                return JSONResponse(
                    {"error": "'workbench_env' must be one of: "
                              + ", ".join(fusedcli.workbench_env_choices())},
                    status_code=400)
            if fusedcli.workbench_env_locked():
                return JSONResponse(
                    {"error": f"the environment is pinned by {fusedcli.WORKBENCH_ENV_VAR}; "
                              "unset it to use the preference"},
                    status_code=423)
            # With no enabled list stored, the list is derived from this
            # very key (fusedcli._enabled_envs_from): pin it down first, plus
            # the new pick, or moving the default would turn the old one off.
            if not isinstance(prefs.get("workbench_envs_enabled"), list):
                keep = {*fusedcli._enabled_envs_from(prefs), value}
                prefs["workbench_envs_enabled"] = [
                    e for e in fusedcli.user_workbench_envs() if e in keep]
            prefs["workbench_env"] = value
            changed = True
        if "workbench_envs_enabled" in body:
            # Which environments the person turned on (Fused prod = prod,
            # On-prem = custom), and for a Fused employee the internal ones
            # too (unstable, staging) — one list on the wire, two stored keys,
            # since the internal ones have their own default. Anyone else
            # naming an internal one is refused (fusedcli.is_staff). Stored in
            # the choices' own order; at least one of the person's own stays
            # on — the page turns Fused Workbench off instead of sending a
            # list without one (settings/accounts.tsx).
            from fused_render import fusedcli

            value = body.get("workbench_envs_enabled")
            staff = fusedcli.is_staff(prefs)
            user_envs = fusedcli.user_workbench_envs()
            allowed = user_envs + (
                fusedcli.STAFF_WORKBENCH_ENVS if staff else ())
            if (not isinstance(value, list)
                    or any(v not in allowed for v in value)
                    or not any(v in user_envs for v in value)):
                return JSONResponse(
                    {"error": "'workbench_envs_enabled' must be a list of: "
                              + ", ".join(allowed) + ", with at least one of: "
                              + ", ".join(user_envs)},
                    status_code=400)
            if fusedcli.workbench_env_locked():
                return JSONResponse(
                    {"error": f"the environment is pinned by {fusedcli.WORKBENCH_ENV_VAR}; "
                              "unset it to use the preference"},
                    status_code=423)
            was_default = fusedcli.default_env_from(prefs)
            prefs["workbench_envs_enabled"] = [
                e for e in user_envs if e in value]
            if staff:
                prefs[fusedcli.STAFF_ENVS_PREF_KEY] = [
                    e for e in fusedcli.STAFF_WORKBENCH_ENVS if e in value]
            # Turning the default off hands it to the next one still on and
            # STORES that pick, so turning the old one back on later does not
            # quietly take the default back (owner, 2026-12-11).
            enabled_now = fusedcli._enabled_envs_from(prefs)
            if was_default not in enabled_now:
                prefs["workbench_env"] = fusedcli.next_env_after(
                    was_default, enabled_now)
            changed = True
        launcher_rebind: str | None = None
        if "launcher_hotkey" in body:
            # Canonicalised before storing (`alt+space`, modifiers in display
            # order) and refused whole when malformed — a spec with no modifier
            # would be a key taken from every app on the system.
            from fused_render import hotkey, launcher

            try:
                value = launcher.canonical_hotkey(body.get("launcher_hotkey"))
            except hotkey.SpecError as exc:
                return JSONResponse({"error": f"'launcher_hotkey': {exc}"}, status_code=400)
            prefs["launcher_hotkey"] = value
            launcher_rebind = value
            changed = True
        if "search_hotkey" in body:
            # The in-app search's key (SPEC §57): canonicalised like the
            # launcher's, refused whole when malformed or ⇧-only. Nothing to
            # rebind — the pages hear the write on the prefs channel.
            from fused_render import hotkey, launcher

            try:
                value = launcher.canonical_search_hotkey(body.get("search_hotkey"))
            except hotkey.SpecError as exc:
                return JSONResponse({"error": f"'search_hotkey': {exc}"}, status_code=400)
            prefs["search_hotkey"] = value
            changed = True
        agent_keys = tuple(AGENT_BACKEND_KEYS[b] for b in VALID_DEFAULT_BACKENDS)
        if any(k in body for k in (*agent_keys, "default_backend")):
            # THE SEVEN AGENT KEYS TOGETHER (D17, invariant 11): six switches
            # and the default. Each is applied onto the merged record first
            # and the RESULT is judged, so one PUT that turns Claude off and
            # Codex on in the same body is fine, and so is one that turns five
            # off while the sixth stays on, while one that would leave all
            # six off is refused whole — there is no "no agent" state.
            # `default_backend` naming an agent that ends up off is re-pointed
            # to the first one that is on (in `VALID_DEFAULT_BACKENDS` order,
            # which is `registry.ORDER`), in the same write, so a reader never
            # finds a default nothing can honour.
            for key in agent_keys:
                if key in body:
                    value = body.get(key)
                    if not isinstance(value, bool):
                        return JSONResponse({"error": f"'{key}' must be a boolean"},
                                            status_code=400)
                    prefs[key] = value
            if "default_backend" in body:
                value = body.get("default_backend")
                if value not in VALID_DEFAULT_BACKENDS:
                    return JSONResponse(
                        {"error": "'default_backend' must be one of: "
                                  + ", ".join(repr(v) for v in VALID_DEFAULT_BACKENDS)},
                        status_code=400)
                prefs["default_backend"] = value
            # The same defaults `backend_enabled` reads: Claude on unless
            # stored False, the other agents off unless stored True.
            on = {"claude": prefs.get("claude_enabled") is not False,
                  "copilot": prefs.get("copilot_enabled") is True,
                  "codex": prefs.get("codex_enabled") is True,
                  "gemini": prefs.get("gemini_enabled") is True,
                  "opencode": prefs.get("opencode_enabled") is True,
                  "cursor": prefs.get("cursor_enabled") is True}
            if not any(on.values()):
                return JSONResponse(
                    {"error": "turn on another agent first"}, status_code=400)
            wanted = prefs.get("default_backend")
            if wanted not in VALID_DEFAULT_BACKENDS:
                wanted = "claude"
            if not on[wanted]:
                prefs["default_backend"] = next(
                    b for b in VALID_DEFAULT_BACKENDS if on[b])
            changed = True
        if not changed:
            return JSONResponse(
                {"error": "no known preference in request (expected 'engine', "
                          "'engines', 'model_engines', 'reader_enabled', 'canvases_enabled', 'app_sharing_enabled', 'live_previews_enabled', 'monitor_enabled', 'marketplace_enabled', "
                          "'contrib_enabled', 'contrib_remix_enabled', "
                          "'native_windows_enabled', 'chromium_windows_enabled', "
                          "'task_notify_terminal_sessions', "
                          "'project_queue_enabled', "
                          "'chat_recap_enabled', 'auto_retry_blocked', "
                          "'holiday_decorations_enabled', "
                          "'canvas_shot_slow_fallback_enabled', "
                          "'browser_enabled', 'browser_assist_enabled', "
                          "'browser_listen_voices_enabled', 'browser_call_lookup_model', "
                          "'task_summary_titles_enabled', "
                          "'claude_strict_mcp_enabled', 'claude_default_permission', "
                          "'bots_autostage', 'bots_sounds', 'bots_clear_enabled', "
                          "'tasks_view_tabs', "
                          "'lan_enabled', 'lan_remote_enabled', "
                          "'claude_enabled', 'copilot_enabled', 'codex_enabled', "
                          "'gemini_enabled', 'opencode_enabled', 'cursor_enabled', "
                          "'default_backend', 'indexing_enabled', 'ranked_search_enabled', "
                          "'warm_run_enabled', "
                          "'index_low_impact_enabled', "
                          "'git_auto_sync_enabled', 'auto_download_updates', "
                          "'calls_enabled', "
                          "'calls_params', 'calls_retention_days', "
                          "'claude_max_concurrent_sessions', "
                          "'ai_idle_unload_minutes', 'workbench_env', 'workbench_envs_enabled', 'launcher_hotkey' "
                          "and/or 'search_hotkey')"},
                status_code=400,
            )
        _store(prefs)
    if "auto_retry_blocked" in body or any(
            k in body for k in ("claude_enabled", "copilot_enabled",
                                "codex_enabled", "gemini_enabled",
                                "opencode_enabled", "cursor_enabled")):
        # AFTER the write: every blocked row's "retries automatically" reads
        # the switch and the enabled agents (D1717) — the listing is rebuilt.
        from fused_render import tasks_watch

        tasks_watch.notify_all()
    browser_off = body.get(BROWSER_KEY) is False
    # The parked family goes off with its own switch or with Browser (D1815).
    assist_off = browser_off or body.get(BROWSER_ASSIST_KEY) is False
    if body.get("browser_listen_voices_enabled") is False or assist_off:
        # Remembering voices off: a voices write in flight finishes before
        # this returns, and none starts after it (D1798).
        from fused_render import browser_voices

        browser_voices.opted_out()
    if assist_off:
        # Browser off (D1801): the tabs close, and what they were recording is
        # dropped now (D1747, D1803). Only "Assisted calls and suggested actions" off (D1815):
        # the recording alone goes, the tabs stay.
        mod = sys.modules.get("fused_render.browser_views")
        if mod is not None:
            try:
                from PyObjCTools import AppHelper

                AppHelper.callAfter(mod.shut_down if browser_off else mod.stop_learning)
            except Exception:  # noqa: BLE001 — the next event drops it anyway
                pass
    if assist_off:
        # Browser off (D1801) or "Assisted calls and suggested actions" off (D1815): every call
        # feature stops and purges at once — call pills (D1782), screen reads
        # and their pictures (D1800), answers, waiting questions and the
        # cards on the page (D1791), and every tab's listening, capture and
        # recogniser with it (D1781, SPEC BT-26). Each module's watchdog
        # does the same within a second anyway.
        for name in ("browser_live_pills", "browser_call_screen", "browser_call_answers", "browser_pills"):
            mod = sys.modules.get("fused_render." + name)
            if mod is not None:
                try:
                    mod.stop_if_disabled()
                except Exception:  # noqa: BLE001
                    pass
        try:
            from fused_render import browser_call_answers

            browser_call_answers.stop_breakout_chats()
        except Exception:  # noqa: BLE001 — the preference is written all the same
            logger.debug("call breakouts not stopped", exc_info=True)
        mod = sys.modules.get("fused_render.browser_listen")
        if mod is not None:
            try:
                # Not `stop_if_disabled`: another window may have put the switch
                # back on already, and listening never outlives an off (D1815).
                mod.stop_all("preference off", hard=True)
                mod.unprime_all()
                if browser_assist_enabled():   # …whose tabs keep the call registry
                    mod.prime_all()
            except Exception:  # noqa: BLE001
                pass
    if body.get(BROWSER_KEY) is True or body.get(BROWSER_ASSIST_KEY) is True:
        # Listening offered: open tabs get the call registry at their next
        # load (D1786); dormant until a tab listens.
        mod = sys.modules.get("fused_render.browser_listen")
        if mod is not None:
            try:
                mod.prime_all()   # nothing while listening is not offered
            except Exception:  # noqa: BLE001 — a tab gets it when it listens anyway
                pass
    if body.get(BROWSER_KEY) is True and body.get("canvases_enabled") is not True:
        # The Browser expert waits for Browser (experts/seed.py, D1746): the same seed pass, off the request.
        _start_canvases_on_for_experts()
    if body.get("canvases_enabled") is True:
        # AFTER the write, like `lan_enabled`, and off the request: the shipped experts wait for Canvases
        # (experts/seed.py), and their first seed runs git in each new home.
        _start_canvases_on_for_experts()
        # AFTER the write, best-effort: turning the canvas integration on is
        # what makes the account's S3 buckets searchable, so their indexes
        # is fetched now (remote_index.py; a daemon thread, idempotent, one
        # ingest at a time). Never allowed to fail the preference write.
        try:
            from fused_render import remote_index

            remote_index.start_background("canvases-enabled")
        except Exception:
            logger.exception("remote index start failed")
    if "workbench_env" in body or "workbench_envs_enabled" in body:
        # AFTER the write, best-effort: S3 lists buckets from the default
        # environment (remote_buckets.gateway), which may just have moved.
        # One sync pass settles it either way.
        try:
            from fused_render import remote_buckets

            remote_buckets.kick()
        except Exception:
            logger.exception("bucket index kick failed")
    if "workbench_env" in body or "workbench_envs_enabled" in body:
        # AFTER the write: the wrapper bakes workbench_env() in as the
        # FUSED_ENV a session's `fused` defaults to outside a clone, and it
        # reads the stored preference.
        from fused_render import fusedcli

        fusedcli.export_fused_cli_env()
    if launcher_rebind is not None:
        # AFTER the write, like `lan_enabled`: the app rebinds from the
        # stored preference on its main thread a tick later, so the
        # `launcher.bound` in THIS response is the previous state; the page
        # re-reads shortly after.
        from fused_render import launcher

        launcher.notify_settings_changed(launcher_rebind)
    if "indexing_enabled" in body:
        # AFTER the write, for the same reason as `lan_enabled` below: the
        # watcher threads read the gate from the stored preference, so a
        # resume before the write would see "off" on its first poll and
        # sleep a full GATE_POLL_S before opening. Off pauses the live
        # watcher (server/index_watch.py) — `cancel_all_scans` above only
        # stops scan workers, and a watch already open does not re-check
        # the gate until it ends. Lazy import: index_watch imports the index
        # router, which imports this module.
        from fused_render.server import index_watch

        if prefs["indexing_enabled"]:
            index_watch.resume()
        else:
            index_watch.pause()
    if "index_low_impact_enabled" in body:
        # AFTER the write: the owner waiter, the watcher child spec and the
        # rescan queue all read the flag back from the stored preference.
        # On: compete for the machine-wide watcher lease (stopping this
        # process's free-running watcher until it wins); off: give the lease
        # back and run the watcher as before. A no-op on a server that never
        # started the watcher. Lazy import, same cycle as above.
        from fused_render.server import index_owner

        index_owner.on_flag_changed(bool(prefs.get("index_low_impact_enabled")))
    if "lan_enabled" in body:
        # AFTER the write, like `engines` below: the listener follows the stored
        # preference, and a failure to bind is reported in the response's
        # `lan.error` rather than failing the PUT.
        from fused_render import lan

        lan.apply(prefs["lan_enabled"])
    if any(k in body for k in ("lan_enabled", "lan_remote_enabled")):
        # AFTER the write, like `lan_enabled`: away access follows the stored
        # preferences (and is off whenever Phone access is).
        from fused_render import lan

        lan.apply_remote()
    unloaded: list[str] | None = None
    if "engines" in body or "model_engines" in body:
        # AFTER the write, because the reconciliation reads the new preference
        # rather than being told what changed — see `evict_stale_engines`. One
        # capability holds one resident model, and it belongs to the backend
        # that loaded it: leaving it there would spend gigabytes on a runner
        # nothing will route to again.
        from fused_render.ai import supervisor

        # KEPT, not discarded. The page tells the user "Loaded model unloaded."
        # and nothing in the prefs payload could say whether one was: residency
        # is not part of `describe_engines`, and the usual case — a fresh app
        # with nothing loaded yet — evicts nothing at all, so the page was
        # confidently reporting an eviction that never happened. Only the
        # server knows, so only the server can answer.
        unloaded = supervisor.evict_stale_engines()
    # The call log caches this snapshot for a second to keep prefs.json off its
    # hot path; drop it so a toggle here is visible on the very next call.
    from fused_render import calls as _calls

    _calls.invalidate_prefs_cache()
    # The new state, so the page re-renders from the response (the engine pref
    # is persisted even while FUSED_RENDER_ENGINE forces — it applies once the
    # override is removed; the response's forced_by says so).
    response = _prefs_response()
    if unloaded is not None:
        # Added here rather than inside `_prefs_response` because it is not
        # STATE: it is what this one request did, and a GET reporting `[]`
        # would invite the page to say "nothing was unloaded" about a read.
        response["engines"]["unloaded"] = unloaded
    return response


# ---- the Chromium engine (see fused_render.chromium) ---------------------------

@router.get("/api/prefs/chromium")
def get_chromium_engine():
    """The `chromium_windows` slice alone — the row re-reads it after a
    reopen, cheaper than the whole prefs document."""
    return _chromium_windows_state()


@router.post("/api/prefs/chromium/reopen-windows")
def post_chromium_reopen_windows(x_fused: str | None = Header(default=None)):
    """Close every app window and open one Home window on the engine new
    windows get now — the way the preference takes effect for what is open."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import window_policy

    reopen = window_policy.native_hooks.get("reopen_windows")
    if reopen is None or not reopen():
        return JSONResponse({"error": "no window host in this process"}, status_code=409)
    return _chromium_windows_state()


# ---- the workspace's shared pins, by atomic ops (SPEC §56 WS-58) --------------
#
# A window never writes the whole `pinned_tabs` list from its own copy: two
# windows changing it at once (a pin here, an unpin there; every restored
# window merging its own URL's pins at a launch) would each write the list
# they last saw and drop the other's change. Each change is an OP applied to
# the stored list under the prefs lock instead — exact strings; the client
# matches its tab to the list's own spelling first.

PIN_OPS = ("add", "remove", "order", "merge")


def apply_pin_op(cur: list[str], body) -> list[str] | None:
    """``cur`` after the op ``body`` (None when ``body`` is no valid op):

    - ``{"op": "add", "url": u, "index": i}`` — ``u`` at ``i`` (clamped), unless
      it is there already (then nothing moves);
    - ``{"op": "remove", "urls": [...]}`` — those go;
    - ``{"op": "order", "urls": [...]}`` — those that are in the list take the
      seats they hold now, in the given order; the rest stay where they are;
    - ``{"op": "merge", "urls": [...]}`` — the missing ones join at the end, in
      order (add-only: a launch's windows each bring their own pins).

    The answer holds pinnable urls only, deduped, at most MAX_PINNED_TABS (an
    add or a merge past it adds nothing)."""
    if not isinstance(body, dict) or body.get("op") not in PIN_OPS:
        return None
    op = body["op"]
    # Filtered before the dedupe: a hand-edited list may hold unhashables.
    out = list(dict.fromkeys(u for u in cur if is_pinned_tab_url(u)))
    if op == "add":
        url, index = body.get("url"), body.get("index", len(out))
        if not is_pinned_tab_url(url) or not isinstance(index, int) or isinstance(index, bool):
            return None
        if url not in out and len(out) < MAX_PINNED_TABS:
            i = max(0, min(index, len(out)))
            out.insert(i, url)
        return out
    urls = body.get("urls")
    if (not isinstance(urls, list) or len(urls) > MAX_PINNED_TABS
            or not all(is_pinned_tab_url(u) for u in urls)):
        return None
    if op == "remove":
        gone = set(urls)
        return [u for u in out if u not in gone]
    if op == "merge":
        for u in urls:
            if u not in out and len(out) < MAX_PINNED_TABS:
                out.append(u)
        return out
    # order
    wanted = [u for u in dict.fromkeys(urls) if u in out]
    seats = [i for i, u in enumerate(out) if u in set(wanted)]
    for seat, u in zip(seats, wanted):
        out[seat] = u
    return out


@router.post("/api/prefs/pinned-tabs")
def post_pinned_tabs(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    """One change of the shared pins (`apply_pin_op`), atomic against every
    other prefs write; answers the whole prefs payload, as a PUT does, so the
    page can tell its other windows (api.ts `postPinOp`)."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    with _PREFS_LOCK:
        prefs = read_prefs()
        cur = prefs.get("pinned_tabs")
        nxt = apply_pin_op(cur if isinstance(cur, list) else [], body)
        if nxt is None:
            return JSONResponse(
                {"error": "expected {op: 'add', url, index} or {op: 'remove'|'order'|'merge', "
                          f"urls: [...]}} with same-origin page paths (not Home), at most "
                          f"{MAX_PINNED_TABS}"},
                status_code=400)
        if nxt != cur:
            prefs["pinned_tabs"] = nxt
            _store(prefs)
    return _prefs_response()
