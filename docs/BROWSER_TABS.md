# Browser tabs: real web pages beside files and canvases

Status: built 2026-12-15, behind the `browser_tabs_enabled` flag (off by
default). The Python, HTTP and frontend halves are unit-tested on every OS.
**The native half has never been compiled or run on a Mac** (section 10).

Code: `fused_render/browser_tabs/` (`profiles.py`, `tabs.py`, `host.py`,
`host_logic.py`, `mac_host.py`, `transport.py`, `page.py`, `tools.py`,
`routes_profiles.py`, `routes_tabs.py`, `routes_tools.py`),
`fused_render/bots/browser.py` (`BrowserTargets`, `PageActions`, `CdpEvents`,
`NavSettle`), `fused_render/bots/tools.py` (`browser_risk`),
`fused_render/chromium/mac.py` (`make_tab_view`, `_TabDelegate`, the tab
rules), `fused_render/chromium/native/` (`FRChromiumView.*` web tab mode,
`FRChromiumEngine.mm` request contexts, `FRTabPolicy.*`, `FRCefApp.*`),
`fused_render/window_policy.py` (`browser_placement`), `fused_render/mac_window.py`,
`fused_render/claude_agent/permission_server.py` (`BROWSER_SCHEMAS`),
`fused_render/claude_agent/agent.py` (`_browser_switch`, `_browser_token`),
`fused_render/experts/launch.py` + `routes.py` (`expert_browser`),
`fused_render/shell/prefs.py` (`browser_tabs_enabled`),
`fused_render/server/loopback_guard.py` (the Host guard),
`frontend/src/apps/browser/` (`BrowserTabPage.tsx`, `browser-lib.ts`,
`tabs-feed.ts`), `frontend/src/platform/lib/browser-place.ts`,
`frontend/src/platform/lib/browser-tabs-flag.ts`,
`frontend/src/shell/workspace/browser-place-host.ts`,
`frontend/src/shell/workspace/browser-tabs-host.ts`,
`frontend/src/shell/settings/browser-profiles.tsx`.
Tests: `tests/test_browser_tabs_*.py` (fake engine host:
`tests/_browser_tabs_fake.py`), `frontend/src/apps/browser/browser-lib.test.ts`,
`frontend/src/apps/browser/tabs-feed.test.ts`,
`frontend/src/platform/lib/browser-place.test.ts`,
`frontend/src/shell/workspace/browser-tabs-host.test.ts`.
Decisions: D1687 to D1703. Spec: SPEC §58 and §56 WS-63 to WS-65. The engine
side in depth: docs/CHROMIUM_ENGINE.md "Web tab views".

## 1. What it is

A **browser tab** is a real Chromium view (the app's own CEF engine) inside
the app window, in the workspace's strip next to files and canvases. Each tab
belongs to a **profile**: a named set of sign-ins with its own cookie jar on
disk. The user browses in it as in any browser. **Experts and tasks** the user
has allowed on that profile can read the same page and act on it (observe,
click, type, screenshot) through MCP tools, while the user watches and can
take the tab over at any time.

Owner, 2026-12-15: "the goal is to add native browser support of some sort to
fused-render. Users can have broser tabs open along with files and canvases.
Experts and tasks can have control over those tabs." It is meant as the
evolution of the bots' headless browsers; the bots are unchanged and not
retired (D1691).

Turn it on: **Preferences → Experimental flags → Browser tabs** (drawn only
where a tab can be shown, or where it is already on), then **+ → New browser
tab**. Profiles and grants: **Preferences → Experimental flags → Browser
profiles**.

## 2. Architecture

```
  workspace window (shell view, global request context)
  ┌──────────────────────────────────────────────────────────────────────┐
  │ top document: WorkspaceHost + browser-place-host                     │
  │   ┌─ tab frame: /browser/bt_… (BrowserTabPage) ──────────────────┐   │
  │   │  chrome: back  forward  reload  address  driver  profile     │   │
  │   │  ┌─ empty box ─────────────────────────────────────────────┐ │   │
  │   │  │  the web tab view (FRChromiumView) is laid over it      │ │   │
  │   │  └─────────────────────────────────────────────────────────┘ │   │
  │   └───────────── reportBrowserPlace(id, box) ────────────────────┘   │
  │        host: + frame offset, clip, null when hidden or covered       │
  └───────────────────────┬──────────────────────────────────────────────┘
                          │ "browser:" + {id, rect | null}   (fusedWorkspace, main frame)
                          ▼
  mac_window.WindowManager.workspace_message ── window_policy.browser_placement (strict parse)
                          │
                          ▼
  mac_host.place_from_window ──▶ MacTabHost.place ──▶ TabCore (host_logic): move the view
                                        ▲              between the hidden window and this one
                                        │
  server threads                        │ every engine call hops to the main thread
  ──────────────────────────────────────┼──────────────────────────────────────────
  routes_tabs ── tabs (registry) ───────┤ create / close / navigate / state sink
  routes_tools ─┐                       │
  expert routes ┴ tools.handle ── TabBrowser (PageActions) ── CefTransport ── host.send
                                                                  ▲             │
                                        CDP events (event sink) ──┘             ▼
                                                    callDevToolsMethod: (in-process, no port)
```

**The page and the box.** `/browser/<tab id>` is an ordinary same-origin
workspace tab (§56 WS-63): the page draws the chrome and an empty box and
reports the box to the window's top document. The web page's URL is state of
the tab, read from the API; it is never the frame's `src`, so the strip's
"same-origin paths only" rule stands and pins, the closed-tabs list and
reloads work unchanged.

**Geometry: page → host → native.** Only the host knows which tab is shown,
where its frame sits and what shell UI floats over the frames, so it owns
the decision (`browser-place-host.ts`): it adds the frame's offset (window
CSS px), clips to the frame and posts
`"browser:" + JSON.stringify({id, rect: {x, y, w, h} | null})` on the
`fusedWorkspace` handler, only when the value changed, at most once per
animation frame. It sends `rect: null` for a tab that is not shown, a hidden
frame or window, a dragged seam, any overlay (`OVERLAYS`:
`[role=dialog|alertdialog|menu|listbox|tooltip|status|alert]`,
`.modal-overlay`, `.hint-panel`, `.toast-slot`, `.native-sync-host`, a Radix
popper; boxes under 3 px, a live region's, do not count) whose box meets the
view's, the page withdrawing (its own profile popover, a state with nothing to
show), and the frame or host going away. An overlay whose own animation is
running (an exit fade, an entrance) counts with the box it last had at rest
until the animation ends, so the view does not come back over a card still
fading. It re-measures on every report, render, resize, DOM change in the top
document and transition or animation end. A native view cannot sit under a
web menu, so it hides instead (D1687).

**The native side.** `window_policy.browser_placement` reads the message
strictly (exact keys, a `bt_` id, finite numbers, clamped, 512 characters at
most). `mac_host.place_from_window` honours a rect only for a window that is a
workspace host and a tab the registry knows; a hide is always honoured. Each
tab's view lives in **one hidden window** (borderless, at (-30000, -30000),
alpha 0, ignoring the mouse, ordered front so CEF treats it as live) while no
window shows it, and is moved into the shell window's content view, above the
shell's own browser view, when placed. A window that closes, or whose page
boots again, moves its tab views back first (`window_gone`). The view keeps
its distance from the top edge during a live resize until the page reports
the new rect.

**State: engine → registry → page.** The view's KVO properties (`URL`,
`title`, `isLoading`, `canGoBack`, `canGoForward`) are coalesced on a later
main-thread turn and reported as a diff (`StateTracker`, which hides the
`about:blank` every tab view starts on). The registry bumps the tab's `rev`
and its own revision (`registry_rev`, bumped by any change to any tab, a tab
appearing or going).

**One list poll per window** (D1703, `tabs-feed.ts`). Each window's top
document (`browser-tabs-host.ts`) runs ONE loop that long-polls
`GET /api/browser-tabs/tabs?since=<rev>&wait=25` on the registry's revision
and hands each list to the browser tab pages in its frames as JSON over the
bridge (`browserTabsWatch` / `browserTabsNow`, event `WS_BROWSER_TABS_EVENT`);
a tab page polls for itself only when no workspace host holds it. The held
request goes through `sharedLongPollFetch` (windows at the same revision share
one socket), is dropped while the document is hidden and re-sent when it is
shown; a 404 is the feature turned off. One poll per tab page held one of
WebKit's six sockets per host each, and a handful of tabs starved the app.
The per-tab long-poll (`GET …/tabs/<id>?since=<rev>&wait=25`) is still
served, but the UI no longer uses it. Waits hold no thread (an
`asyncio.Event` woken by the registry), waiting polls are bounded (256; more
answer at once), and `tabs.json` is written outside the registry lock, so
these checks never wait on the disk.

**Surfacing** (D1701). A tab the user opened from the UI is `surfaced`: a
window shows it. A popup's tab and an agent's `browser_open` tab start
`surfaced: false`; the host picks which of them this window claims with
`claimPlans` (`browser-lib.ts`) and `POST …/<id>/claim`s each (atomic, first
caller wins: `{claimed: true, tab}` once, `{claimed: false}` after), and only
the winner opens `/browser/<id>` in its strip. A popup whose source tab this
window's strip holds is claimed at once, next to the source and active.
Otherwise the focused window claims a popup after 1.5 s (shown active) and an
agent's tab at once (at the end of the strip, in the background, never taking
focus); 2.5 s later still, any window with the flag on does. A claimed tab is
surfaced for good: a reload never opens it again.

**Load errors.** A failed main-frame load (the engine reports no other, and
no cancelled one) sets the tab's `error` to a short sentence ("The site's
address could not be found."; never the URL); the next load that finishes
without failing, or a move to another URL, clears it.

## 3. Profiles and sealing

A profile is new and separate from the bots' browsers (D1691). On disk:

| What | Where |
|---|---|
| Engine folder (cookies, storage; what CEF writes) | `<base home>/chromium/profile/tab-<id>/` (a direct child of the engine's `root_cache_path`; CEF accepts nothing else) |
| Metadata | `<base home>/browser_tabs/profiles/<id>/profile.json` (`id`, `name`, `encrypt`, `created`, `grants`, `sites` once sealed) |
| Sealed archive | `<base home>/browser_tabs/profiles/<id>/profile.enc` |
| Downloads | `<base home>/browser_tabs/downloads/<id>/` |
| Tab records | `<base home>/browser_tabs/tabs.json` |

Ids are `bp_<12 hex>` (profiles) and `bt_<12 hex>` (tabs), checked with a
strict regex wherever they enter, because they become path parts. Folders are
made `0700`.

Under CEF a profile is one `CefRequestContext` (`CreateContext`, `cache_path`
= the folder, session cookies persisted), shared by every tab of the profile
and dropped when its last view has closed. Tabs never use the global context
(`<root>/Default`, the shell's): the engine refuses `Default` as a profile
folder and refuses to create a browser rather than fall back.

"Signed in to" is read from the profile's cookie DB with the bots' reader
(`bots.browsers.jar_sites`, the same `SITE_HOSTS` table), cached by mtime; a
sealed profile answers the list recorded when it was sealed.

**Sealing** (D1692), only when `encrypt` is on (off by default):

```
open a tab ──▶ profiles.acquire: unseal if sealed, count +1, folders made ──▶ host.create
close a tab ─▶ profiles.release (on a thread of its own): count -1
                 count > 0 or encrypt off ─▶ done
                 count == 0 ─▶ poll files_released() every 0.2 s, at most 10 s
                    released ─▶ seal (tar | openssl enc -aes-256-cbc -pbkdf2, the bots' Keychain key)
                    a tab reopened meanwhile ─▶ stand down (its own close seals)
                    timed out ─▶ stay plaintext, mark pending
```

A seal never loses a login (D1702): `tar | openssl` writes `profile.enc.tmp` (stderr
to files, not pipes, so neither process can stall on a full pipe), tar's exit
1 counts as success only for GNU tar (where it means "a file changed while
read"; macOS's bsdtar exits 1 on failure; detected once with `tar
--version`), the archive is then decrypted and listed, put in place, and only
then is the plaintext folder renamed aside (`trash-tab-<id>-<hex>` under the
engine root) and deleted. A delete that stops halfway leaves a trash folder,
never a half-empty folder under the live name that the next unseal would
trust over the archive; the trash goes on the profile's next use or at start.
`files_released` is the host's probe when it has one (the macOS host:
`-[FRChromiumEngine isProfileInUse:]` answering NO, then 0.5 s for CEF to
close the files; the spike measured 0.3 s), else a file probe (Linux: this
process tree's open fds under the folder; macOS: `lsof +D`, 5 s bound;
otherwise the folder quiet for 3 s). **A folder some process still holds is
never sealed.** A pending profile is retried on every later `acquire` or
`release` of any profile (`acquire` starts that retry on a thread of its own:
opening a tab never waits for another profile's seal), and once at start
(`mac_host.install` runs `profiles.seal_pending()` on a thread). **At quit**
(D1702),
after the engine has shut down, `chromium.mac.shutdown` calls
`profiles.seal_at_quit()`: every profile with `encrypt` on whose folder exists
is sealed (still only once the file probe says it is released), whatever the
in-memory counts say, bounded to 15 s; what is left seals at the next start. Turning `encrypt` on seals a closed
profile at once (or marks it pending); turning it off unseals; a seal or
unseal that fails is reported and the flag is put back. The open counts live
in memory: only this process hosts the engine, and a restart has no open tab.
The counts and `tabs.json` are per process: a second server on the same home
is not supported for tabs.

**Deleting a profile** (refused while its tabs are open) first waits, at most
5 s, for the engine's release probe, then removes the engine folder,
downloads and metadata, and the registry forgets the profile's tab records. If
the engine wrote the folder again after that, the next `seal_pending` (start
included) removes it: `sweep_orphans` deletes only `tab-bp_<12 hex>` folders
under the engine root whose profile has no metadata folder, and leftover trash.

What sealing does not cover: the engine root's shared, non-profile state
(`Local State`, component folders, Safe Browsing data), and caches and lock
files left out of the archive (`SEAL_SKIP`, the bots' list).

## 4. The tab lifecycle and the driver rule

A tab dict: `id, profile, url, title, loading, can_back, can_forward, driver
("user" | "agent" | "none"), agent ({kind, id} | null: the agent driving, or
the last one, kept while the user holds the tab), opener ({kind, id} | null
for the user), source (the tab id a popup came from | null), surfaced (a
window shows it: true for a tab the user opened from the UI, false for a
popup's or an agent's until a window claims it), error (a failed load's
sentence | null), created, rev, live`. Only `id, profile, url, title, opener,
created, source, surfaced` are stored.

- **Open** (`tabs.open_tab`): the URL is normalised (`page.normalize_url`:
  `http`, `https` and `about:blank` only; no scheme gets `https://`; this
  server's port is refused under any loopback spelling, and a name resolving
  to loopback, see §7), the profile must exist, the engine must be usable, at
  most 200 live tabs (stored records that are not live do not count; beyond
  500 of them the oldest are dropped); then `acquire` and `host.create`. A
  view the engine closes from inside `create` is an error ("the engine could
  not open this tab"), not a tab. An agent that opens a tab is its driver.
- **The first URL.** A view starts on `about:blank` and the engine holds its
  first URL until the user-agent override is in (up to 3 s); a CDP command in
  that window would act on `about:blank` and a `Page.navigate` would be
  overwritten. So `TabCore` holds a tab's CDP commands until its first URL has
  committed or 4 s have passed (no wait for a tab opened on `about:blank`).
- **Live or not.** Records outlive the process; views do not. After a restart
  every record reads `live: false`; `ensure_live` (called by `navigate` and by
  every agent action) makes the view again at the last URL. The tab's page
  does this when it shows such a record. A record whose profile was deleted
  is forgotten instead (404, "this browser tab was closed"; deleting a
  profile forgets its records at once). Turning the flag off closes every
  live view (records stay, `live: false`). Re-creation takes a per-tab lock
  (`_live_locks`), so one tab's view (or its profile's unseal) never waits
  on another's.
- **Close**: the user closing the strip tab, `DELETE`, or an agent's
  `browser_close` (own tabs only) closes the view, drops the record and
  releases the profile. The engine reports a close on its own (`closed`) when
  the page calls `window.close()`, when its renderer dies a second time (the
  first death reloads once), or when the view could not be made.
- **Reopen from "recently closed"**: the strip's closed list keeps only the
  `/browser/<id>` address, and that id is gone on the server. The tab page
  remembers, in local storage (`fused.browserTabs.seen`, the newest 50), the
  profile, URL and title of each tab it showed; a page opened on an id it
  never saw alive makes a new tab there at once and replaces its address
  with the new id (`reopenPlan` in `browser-lib.ts`). A tab closed while its
  page was showing it says "This browser tab is closed" with **Open again**
  (the same recreate, on a click); a deleted profile says so, with no Open
  again.
- **Popups** (D1701): `window.open`, `target=_blank`, ⌘-click and "Open
  Link in New Tab" reach the delegate as a URL; only with a user gesture
  does the registry open a new tab in the same profile (a script's own popup
  is dropped, as a popup blocker would). The gesture was the user's, so the
  new tab is the user's too (no opener, driver `none`) even when an agent
  drives the source; `source` names the tab it came from, and it waits,
  `surfaced: false`, for a window to claim it (section 2). The native popup
  is cancelled, so the page gets `null` from `window.open` and the new tab
  has no `window.opener`.
- **Quit**: every view closes before the engine shuts down; records stay;
  encrypted profiles are sealed once the engine is down (section 3).

**One driver per tab, the user wins** (D1694). `begin_agent_action` makes the
calling agent the driver (the last agent to act holds it; agents never lock
each other out; `TabBrowser`'s per-tab lock runs one action at a time). Take
over (`POST …/take-over`) makes the user the driver and keeps `agent` (the
last agent that drove); until Hand back every agent call on the tab answers
`USER_HOLDS` ("The user has taken over this browser tab…") as an ordinary
result, not an error. Hand back returns the tab to that agent
(`driver: "agent"`), or to nobody (`"none"`). The driver is checked again
while an action runs, not only before it: the tools set `TabBrowser.guard`
for one action, and `PageActions._checkpoint` calls it under the tab's lock
before the action touches the page and between its input steps (before a
click's mouse events, a type's text and its Enter, a press's keys), so a
take-over stops the action at the next step. The page shows "<agent> is
driving" with **Take over**, or "You're driving" with **Hand back to
<agent>**. Its controls stay enabled while an agent drives: using the page's
chrome (address bar, back, forward, reload, stop) takes the tab over first,
then acts. Limit: clicks and keys inside the native view itself never reach
the page, so typing into the web page does not take the tab over; the user
presses Take over.

## 5. HTTP API

All JSON. Everything under `/api/browser-tabs` answers 404 while
`browser_tabs_enabled` is off (bodies are typed loosely so no 422 leaks
ahead of that). Every POST, PATCH, PUT and DELETE needs `X-Fused: 1` (D36).
Errors are `{"error": "<sentence>"}`.

```
GET    /api/browser-tabs/profiles                    {profiles: [{…, sites}], engine: {usable, reason}}
POST   /api/browser-tabs/profiles {name, encrypt?}   the new profile
PATCH  /api/browser-tabs/profiles/{pid} {name?, encrypt?}
DELETE /api/browser-tabs/profiles/{pid}              {ok}; 409 while its tabs are open
PUT    /api/browser-tabs/profiles/{pid}/grants {grants: [{kind: expert|task, id}]}

GET    /api/browser-tabs/tabs[?since=<rev>&wait=<s, at most 25>]   {tabs, engine, rev}; long-poll on the registry's rev
POST   /api/browser-tabs/tabs {profile, url?}        the new tab (surfaced); 409 + the reason without an engine
GET    /api/browser-tabs/tabs/{tid}[?since=<rev>&wait=<s, at most 25>]   long-poll when both are given (still served; the UI uses the list poll)
DELETE /api/browser-tabs/tabs/{tid}
POST   /api/browser-tabs/tabs/{tid}/navigate {url}
POST   /api/browser-tabs/tabs/{tid}/back | forward | reload | stop
POST   /api/browser-tabs/tabs/{tid}/take-over | hand-back
POST   /api/browser-tabs/tabs/{tid}/claim            {claimed: true, tab} to the first caller, then {claimed: false}

POST   /api/browser-tabs/agent/tool {run_id, token, name, args, approval?}   task sessions (section 6)
```

Profile row: `id, name, encrypt, created, grants, sealed, open, open_count,
seal_pending, sites`. Status codes: an unknown or malformed id 404; open
tabs, no engine (`HostUnavailable`) or the user holding the tab 409; any
other refusal 400. `GET /api/prefs` carries `browser_tabs: {enabled,
available, reason}`; `available` is true only in the macOS app with a ready
engine AND Chromium windows on (the engine is only loaded for them); `reason`
says which is missing ("" when available). Turning `browser_tabs_enabled` off
through `PUT /api/prefs` closes every live view.

## 6. Agent tools and the approval flow

One table and one dispatch, `browser_tabs/tools.py` (D1695):

| Tool | What |
|---|---|
| `browser_tabs` | the profiles granted to the caller and the open tabs in them (id, profile, url, title, driver, opened by you) |
| `browser_open` | a new tab in a granted profile (by id or name) on a URL |
| `browser_close` | close a tab the caller opened |
| `browser_observe`, `browser_screenshot`, `browser_goto`, `browser_click`, `browser_type`, `browser_press`, `browser_select`, `browser_hover`, `browser_scroll`, `browser_wait`, `browser_read`, `browser_back` | the bots' tools of the same names (`bots/tools.py` `TOOL_SPECS`) with a `tab` argument, run through the bots' own `execute`, so results read like a bot's |

Left out: `upload` (it sends a local file into a page: an exfiltration path
no card makes safe), `login` (the user is at the same tab and takes it over),
`tab` (tabs are app tabs: `browser_open` / `browser_close` / the `tab`
argument). Page text in results is preceded by a line saying it is untrusted
web data. A ref (`sb12`) means an element of the caller's last view of that
tab; if the tab's URL moved since, or any agent observed or acted on it since,
nothing is done and the fresh view comes back. Screenshots are PNG from
`Page.captureScreenshot` (no files).

**Secrets are hidden from agents** (D1700). `TabBrowser.hide_secrets` is on,
so the page scripts are the `*_HIDING` variants (`SNAPSHOT_JS_HIDING`,
`STAMP_FN_HIDING`, `_READ_FN_HIDING` in `bots/browser.py`, keyed on
`SECRET_JS`): a password input, or any input, textarea or select whose
`autocomplete` says `current-password`, `new-password`, `one-time-code` or
`cc-*`, never gives its value or text to the observation (the agent sees its
label or placeholder and `empty` true or false), `browser_read` on it answers
"(a filled secret field; its value is hidden)" or "(an empty secret field)",
and the element facts the risk rule reads (`TabBrowser._FACTS_JS`) leave its
value out of its labels. Screenshots are unchanged (they show what the user
sees: masked dots). Not caught: a password revealed by a "show password"
toggle (the input is then `type=text`) and custom one-time-code fields that
do not say `one-time-code`. The bots' own Chrome keeps the plain scripts.

**Who calls.** Neither path takes an identity the calling process asserts:

```
task session (any backend) ── MCP ──▶ fused_render permission server (BROWSER_SCHEMAS)
     FUSED_RENDER_BROWSER_ORIGIN + FUSED_RENDER_BROWSER_TOKEN, stamped by agent._write_mcp_config
        ── POST /api/browser-tabs/agent/tool {run_id, token, …} ──▶ routes_tools.task_agent:
           token == <run dir>/browser.json (0600) ⇒ agent {kind: "task", id: <run's session id>}

expert main chat / breakout ── MCP ──▶ bots/botmcp.py "expert_browser"
        ── POST /api/experts/<id>/expert_browser/tool {token, run_id} ──▶ launch.check_token
           ⇒ agent {kind: "expert", id: <expert id>}
```

Both end in `tools.handle(agent, name, args, approve=…)`, which checks in
order: the flag; the engine (`host.usable()`); the tab exists and its
profile is granted to this agent (`profiles.allowed`; "no such tab" and "not
yours" are one sentence, so an ungranted agent learns nothing);
`begin_agent_action` (the user holding the tab is an ordinary result); then,
holding the tab's lock: the user still does not hold it, the ref is from
this agent's current view, the element re-read from the page now is the one
the view described (same tag and input type; for a click, a label the view
showed), the risk rule on it; then the action.

**Where they are offered.** Tasks: only when the server has an origin and
the flag is on at spawn, and not in a task's research-only breakout, not in a
run with an expert's servers, not in an unattended run
(`agent._browser_switch`); Claude pre-allows the tools (the server has its
own gate). Experts: `launch.session_servers(browser=True)` for a main chat
and a breakout while the flag is on, never for a learning run; the tool list
is empty if the flag is turned off later.

**Approval** (D1695, D1699). `tools.judge_risk` asks for the user's yes
when either rule says so:

- **The bots' rule** (`bots.tools.browser_risk`, on the agent's last view):
  a click, type, press or select the agent marked `risky`, or a click on an
  element whose text matches `RISKY_BTN` ("Buy", "Send", "Delete", …).
- **The tabs' rule, on the element as it is now.** Before acting, under the
  tab's lock, the target is re-read from the page (`TabBrowser.inspect`,
  resolved exactly as the action resolves it; for a press without a ref,
  the focused element through open shadow roots and same-origin frames).
  - a **click** needs approval when any of the element's labels
    (accessible name, text, value, alt, title, placeholder, `<label>`s,
    inner images' alt) matches `RISKY_BTN` or holds one of
    `TAB_RISKY_WORDS` (confirm, approve, allow, yes, ok/okay, accept, agree,
    authorise/authorize, grant, save, delete, remove, erase, discard, revoke,
    send, submit, pay, buy, purchase, publish, transfer), when it is a
    form's submit control, or when it has no label and is not a text field;
  - a **type** with `submit` (Enter after the text) needs approval unless
    the field is a search field (`type=search`, `role=searchbox`, or inside
    `role=search` / `<search>`);
  - a **press** of Enter, Return or Space (any modifiers) needs approval
    unless it goes to a search field or to no control at all (the page body,
    a plain element);
    a focused element that cannot be read, or a cross-origin frame, asks.

  `select`, `goto`, hover and scroll are never judged by the tabs' rule
  (`select` asks only when the agent flags it `risky`; a goto is a GET).

The card is `{site, action, why, tab, element}`, plus `text_sha256` for a
type (the action shows 80 characters of the text; the hash binds all of it).
After the answer the tab is re-checked under the lock: the user must not
hold it, no other action or observation may have moved its generation, its
URL must be the one judged, and the same re-read must give exactly the same
card; otherwise nothing is done and the agent is told why. A denial tells
the agent not to retry.

- Task path: the server answers `{ask: card}`. The permission server writes
  an ordinary card into the run's `perm/` (tool
  `mcp__fused_render__<name>`, input the card) and waits for the chat's
  answer; on allow it posts the call again with `approval: <request id>`.
  The server accepts that only if the request file in that run's `perm/`
  names this tool, its input is exactly the card computed now, its answer is
  `allow`, and it was not spent before: spending it creates
  `perm/<request id>.spent` (`O_EXCL`, so two concurrent calls cannot both
  use it; it survives a restart). Up to two cards per call; a page that
  changes under every answer is given up on. With no permission dir or an
  unattended run, the action is refused.
- Expert path: `launch.ask_card(..., always=True)` raises the card in that
  run's chat on every agent and mode; with no run id the action is refused.

**Still bypassable**, on purpose recorded rather than hidden:

- the few milliseconds between the re-read and the input events: a page
  that swaps the element in that window gets the click;
- the words are English only: "Continue", "Next", "Weiter", "Envoyer" and
  every other language pass unless the element is a submit control or
  unlabelled;
- forms that submit on change (a `select`, a checkbox, a radio that posts
  at once): nothing tells such a control apart beforehand;
- links and GET URLs with side effects (`goto`, a plain link click with a
  harmless label);
- a password revealed by a "show password" toggle, or custom one-time-code
  fields, are not hidden (see above).

## 7. Security model

Tabs load arbitrary web content into an engine built to show only the local
server. Handoff section 8, item by item:

| # | Requirement | Done, and where | Still open |
|---|---|---|---|
| 1 | No script-message shims in tabs | The browser is created with `fused.webTab` in `extra_info`; `FRCefApp::OnContextCreated` installs no handlers, pointer-lock or resize shim for it; the browser process drops script, pointer-lock and resize messages from it; `_TabDelegate.chromiumView_didReceiveScriptMessage_body_` ignores anything that arrives | Uncompiled |
| 2 | Never the global request context | `FRChromiumEngine.mm` keeps one context per profile path, refuses `Default` and paths that are not direct children of the root; a tab with no context refuses to create a browser | Uncompiled |
| 3 | Tab content cannot drive the local API | **The server's Host guard** (D1698, `server/loopback_guard.py`, outermost middleware): while the flag is on and the tab host is usable (the on/off answer cached, re-read when this process writes prefs, when the host is replaced, or after 1 s), an HTTP request whose `Host` is not `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` (`<port>` the socket's own) gets a bare 403 and a WebSocket handshake is closed with 1008, so a public name resolving to 127.0.0.1 (`localtest.me`, DNS rebinding) reaches nothing; off otherwise, so forwarded names (Codespaces, port forwards) keep working; requests through the LAN listener (`fused.via` on the scope) are left to its own Host allow-list. `FRTabPolicy.cc`: requests to a loopback host in its literal forms (127/8, 0/8, `localhost`, `*.localhost`, `[::1]`, `[::]`, IPv4-mapped) on the app's port are cancelled in `OnBeforeResourceLoad` (navigations, subresources, fetch, workers), redirects to one are rewritten to `about:blank`, `OnBeforeBrowse` cancels such navigations; the port is set by `chromium.mac.set_server_port` before the tab host is installed. `page.normalize_url` refuses, for the API and agents, the app's port under any loopback or unspecified spelling (`localhost.`, `x.localhost`, `[::ffff:127.0.0.1]`, `2130706433`, `0x7f.1`, octal, `0.0.0.0`, `[::]`) and a name that resolves to loopback or unspecified (lookup bounded to 1 s, never on the event loop; a failed or slow lookup lets the navigation go); on any other port, and for LAN ranges, it refuses nothing. Mutating routes need `X-Fused: 1` | The native block matches literal forms only (the Host guard is what stops a rebound name). The machine's LAN addresses stay reachable (private ranges are allowed on purpose, by literal and by resolution: a router or NAS page is legitimate, and the LAN listener has its own Host allow-list and pairing), and so do the app's other loopback listeners (the canvas embed proxy) and other local servers on other ports; whether WebSocket handshakes pass the resource handler is unverified |
| 4 | No remote debugging port | None is set; CDP goes through `callDevToolsMethod:` and the view's DevTools event stream only | — |
| 5 | Cookie protection | Per-profile `encrypt` with sealing at zero open tabs and at quit (section 3); logs carry a page's scheme and host only, never its path or query | Off by default; the engine still runs `--use-mock-keychain`, so an unsealed profile's cookies are protected by file mode `0700` only. CEF 156's `keychain_service_name` is not adopted |
| 6 | Sandbox | — | `no_sandbox = true` for the whole engine; enabling it means linking `cef_sandbox.a` |
| 7 | Per-profile permission and a risk step | Grants per profile, default deny, `*` per kind (`profiles.allowed`); the risk card, judged on the element as it is now and re-checked after the answer, each allow spent once (section 6, D1699); secret fields' values never reach an agent (D1700); untrusted-data markers on page text; `upload` left out; a popup is the user's tab, never an agent's, and opens only with a user gesture (D1701) | The rule's known holes (section 6, "Still bypassable"). Page text is still untrusted input to an agent with a shell and files (prompt injection); the settings page grants tasks only as "Any task" (`*`), though the API takes a task id. **Grants and cards bind experts and tasks whose shell needs approval; they do not bind a task session that already has an unrestricted shell**, which can read its run's browser secret (`browser.json`) or call the local API directly |
| 8 | Permission prompts | `_TabDelegate.chromiumView_allowPermission_forOrigin_` denies every kind (camera, microphone, geolocation, notifications, clipboard, MIDI, local network, …); JS dialogs answer at once (alert dismissed, confirm Cancel, prompt cancelled); a file picker opens only for a tab the user can see | No "ask" UI: a site that needs a permission does not work |
| 9 | Downloads | The view saves into `downloadsPath` (the profile's downloads folder) without a panel, Chrome's `name (1).ext` naming; `TabBrowser` sets `Page.setDownloadBehavior` per page to the same folder | No UI lists them |
| 10 | Navigation policy, app schemes | A tab navigates in place (no hand-off to the default browser); `file:` and the app's deep-link scheme are refused natively (`tabBlockedSchemes`), `OnProtocolExecution` never hands a scheme to the OS; the API and agents accept `http`, `https` and `about:blank` only | Uncompiled |

Also done: the tab's user agent drops the app's `FusedRender/<version>` marker
(`Emulation.setUserAgentOverride` with matching `userAgentMetadata`, before
the first navigation), since a marker invites "embedded browser" refusals;
`/api/browser-tabs` is not on the phone listener's allow-list.

Accepted gaps (D1697): `no_sandbox`; the mock keychain; **one browser
process** for the shell and every profile (a crash there ends the shell and
every tab; renderers are separate processes); no `window.opener`, so OAuth
flows that post back to their opener fail; no full screen; engine freshness
is a release commitment (CEF tracks Chromium's four-week cycle).

## 8. The engine seam

The server never talks to CEF. `browser_tabs/host.py` defines `TabHost`:

```
usable() -> (bool, reason)
create(tab_id, cache_path, url, downloads_dir) ; close(tab_id)
send(tab_id, method, params, on_result)        # CDP; never blocks; on_result(result, error) exactly once, any thread
set_event_sink(tab_id, sink) ; set_state_sink(sink)
navigate / back / forward / reload / stop (tab_id)
place(tab_id, window_key, rect | None)
```

Optional, used when present: `release_probe(cache_path)` (sealing) and
`window_gone(window_key)`. Every method may be called from any thread; the
host does its own main-thread hopping, and callbacks may arrive on any
thread, so receivers never block in them.

| Host | Where | What it does |
|---|---|---|
| `NullHost` | default, everywhere | `usable()` is `(False, "Browser tabs need the Fused Render desktop app on an Apple Silicon Mac")`; every other method raises `HostUnavailable` (409 at the API) |
| `MacTabHost` | `mac_host.py`, installed by `chromium.mac._apply_tab_rules` once the engine is loaded, its web tab views exist and the server port is known | Hops every call to the main thread (`AppHelper.callAfter`); `TabCore` (`host_logic.py`, AppKit-free, tested everywhere) owns the per-tab state machine (hidden / placed / closing), CDP replies (`OnceCallback`, retrying "no browser" while the browser is being created, up to 10 s), events, KVO state, crash reload, popups; `_AppKitOps` is the thin AppKit adapter. `uninstall()` at quit closes every view and puts `NullHost` back |
| `FakeHost` | `tests/_browser_tabs_fake.py` | Scriptable CDP replies and events, for the registry, transport, page and tool tests |
| Linux | — | None. A CEF window host for Linux (and moving its CDP over the window-host IPC) is later work |

`CefTransport` (`transport.py`) puts the bots' `WS` interface (`call`,
`notify`, `call_many`, `mark`, `wait_loaded`, `close`; `dialog`,
`dialog_seen`, `dom_enabled`, `events`, `main_frame`, `timeout`) over
`host.send` and the event sink: replies and events land under one
`Condition`, every wait is bounded, a late reply is dropped, `close()` fails
every pending call. When the page's DevTools agent detaches, the engine
fails every waiting call with "devtools agent detached" and `TabCore`
emits the protocol's own `Inspector.detached` event to the transport, which
stops its waits at once (a load event can no longer come on that connection)
and, before its next call, enables again, in order, every domain it had on
(`_reenable`). The event bookkeeping is the bots' own (`CdpEvents`,
`NavSettle`). `TabBrowser` (`page.py`) is the bots' `PageActions` on that
transport (D1693): each action connects (Page and Runtime enabled, the main
frame from `Page.getFrameTree`, downloads pointed at the profile's folder),
runs and closes; it never reads the pasteboard and writes no screenshot files.

## 9. Platform support

| Host | Browser tabs |
|---|---|
| macOS app, Apple Silicon | Yes (CEF 156, macOS 13.0 or later), behind the flag. Unverified (section 10) |
| macOS app, Intel | No: no engine ships (`x86_64: null`). The Settings row is not drawn; the API refuses to open a tab |
| Linux AppImage | No (WebKitGTK window host, no engine) |
| Windows | No (no native window host) |
| `fused-render` CLI in the user's browser, any OS | No: the API works, `NullHost` refuses tabs, the page says tabs need the desktop app |
| iPhone app | No: the phone door does not allow `/api/browser-tabs` |

## 10. Not yet verified on a Mac

Everything native was written and syntax-checked on Linux against the CEF 156
macOS headers; the tab rules and the user-agent step ran in a windowless Linux
CEF 156 spike. Nothing below has been compiled or run on a Mac:

- **All the Objective-C++ and C++ of the framework on CEF 156**: the bump
  itself (C++20, `FR_OBJCXX_CEF_FLAGS`, macOS 13.0), the web tab initializer
  and request-context map (`FRChromiumEngine.mm`), `isProfileInUse:`,
  `FRTabPolicy.cc`, `OnDevToolsEvent` delivery and the detach callback, the
  user-agent override and its metadata, the tab close path (`DoClose`), the
  download naming, popup hand-off, and `FRCefApp`'s `fused.webTab` handling.
  Shell windows on 156 too.
- **The PyObjC side against the real framework**: `chromium.mac.tabs_supported`,
  `_apply_tab_rules`, `make_tab_view`, `_TabDelegate`'s selector signatures,
  KVO on the view, the block metadata for `callDevToolsMethod:` (reused from
  `canvas_layout_shot_mac`), `mac_host._AppKitOps` and the hidden window.
- **Reparenting a live view between windows**: moving a windowed CEF view
  from the hidden window into a shell window and back without losing its
  browser, focus and first responder on the way, a window closing with a tab
  in it.
- **The overlay**: a second native view above the shell's own view in one
  window; alignment through live resize, scroll and tab switches; hiding under
  menus, popovers and modals; keyboard shortcuts while the web view has focus.
- **A full Google sign-in in the embedded engine**, with a real account. The
  spike only reached Google's identifier step (with CEF's default user agent).
  If Google refuses CEF at a later step, the contingency is to run that
  profile in real Chrome, outside the app window.
- **Real Keychain sealing**: `profile_key` creating or reading the Keychain
  item, `isProfileInUse:` going NO after the last tab closes, the folder
  actually released, `profile.enc` written, and a reopen unsealing it.
- Two profiles side by side with different cookies; the loopback-port and
  `file:` blocks in a windowed view; JS dialogs, popups, downloads, the file
  picker, permission denial, a renderer crash; quitting with tabs open (the
  spike's process did not exit at quit).
- **The Host guard against real tab requests**: that a tab's request to a
  name resolving to 127.0.0.1 (`localtest.me`) carries that name in `Host`
  and gets the 403, for navigations, `fetch`, workers and WebSocket
  handshakes alike, while the shell's own windows (always
  `127.0.0.1:<port>`) are never refused.
- **The quit-time seal**: that `chromium.mac.shutdown` reaches
  `profiles.seal_at_quit()` after `eng.shutdown()` with the engine really
  done with every profile folder, and that the 15 s bound holds while the
  app exits.
- **bsdtar in the verify step**: the seal's read-back lists the archive with
  `tar -tf -` and looks for `tab-bp_…` or `tab-bp_…/…`; that macOS's bsdtar
  prints names in that form (no `./` prefix) is assumed from GNU tar on
  Linux. A different form fails every seal (the plaintext then stays and is
  marked pending, so no login is lost).
- **The first-URL hold**: `TabCore` holds a tab's CDP commands until its
  first URL is in or 4 s have passed, reading "in" as the view's `URL`
  being something other than empty or `about:blank`. That assumes the view's
  `URL` changes only once the first URL commits, after the user-agent step
  (up to 3 s); if it reports a pending URL earlier, a command could still act
  on `about:blank`, and if the step runs long the hold gives up at 4 s.

**Order to try them**, each step needing the one before:

1. Build the engine (`fused_render/chromium/native/build.sh arm64`) and
   check shell windows work as before on CEF 156.
2. Turn the flag on, open one tab while it is not shown (an agent's
   `browser_open`, or the API): the hidden window, `TabCore`, the delegate,
   KVO state, CDP calls and events (`browser_observe`, `browser_click`).
3. The Google sign-in in that tab (with the clean user agent). It is the one
   result that could change the architecture.
4. Show the tab: reparenting into the shell window and back, focus, a window
   closing with the tab placed.
5. The overlay: resize, scroll, tab switch, menus, modals and popovers.
6. Two profiles, the tab rules, popups, downloads, dialogs, permissions.
7. Encrypt on: sealing at the last close (including the bsdtar read-back),
   unsealing at the next open, the start-up retry; quit with tabs open (the
   quit-time seal).
8. The Host guard: a tab on `http://localtest.me:<port>/` gets the 403.
