# fused-render — decisions

Why the code is the way it is: one entry per deliberate choice, each with the **Decision** and the **Why**. Code comments
cite entries as `D<n>`. An entry overturned or refined later says so in a `Superseded by` / `Amended by` line under its
heading; follow it to the current rule.

A decision is the reason behind current behaviour, not a veto. When a request conflicts with a live entry, tell the user
which one and why, then do what they decide; when they overturn it, add an entry that supersedes it.

Adding one: append at the end with the next free number.

```
## D<n>: <what was decided> (<YYYY-MM-DD>)
Supersedes D<a>.            (only if it overturns or refines one: Supersedes / Amends / Narrows / Extends / Reverts)
- **Decision.** <the rule, at the level of behaviour>
- **Why.** <the reason: constraint, incident, owner's words, rejected alternatives>
```

Keep it under 110 words and record the reason, not the implementation. Cite it in a comment beside the code it protects
(`# ... (D<n>)`): agents find a decision by grepping the code they are about to change. `tests/test_decisions.py` checks
the format, the links, that citation, and every `D<n>` the code cites.

Condensed on 2026-12-08 from a 3.9 MB log. The original, with its implementation notes and review rounds, is
`git show ebada24088f1e2286fe47454d496b51a7bfc49f8:DECISIONS.md`, or in a shallow clone
https://github.com/fusedio/fused-render/blob/ebada24088f1e2286fe47454d496b51a7bfc49f8/DECISIONS.md.
The same day, 105 entries whose subject no longer exists in the code (removed features, fully reversed
rules) were dropped; a `D<n>` mentioned below but missing here is one of them, and is in that original.
Keep it that way: when you delete the code an entry governs, delete the entry too.

**What we are building.** A fully local file explorer: a Python server on `127.0.0.1` plus a browser UI to browse the
whole computer's filesystem and preview files. Any `.html` file previews live with an injected runtime:
`fused.runPython(pyPath, params)` runs a local Python file's `main()`, and `fused.params` syncs state into the URL.
Preview templates are renderable HTML shipped with the app that receive the target file as `_file`. Local only; remote
storage was only ever presented as a local mount (D102), and that feature was later removed (D1323).

---

## D1: Python entry point is a plain function named `main()` (undated)
- **Decision.** A Python file's entry point is a function named `main()` by convention; no decorator, no import.
- **Why.** Rejected a `@render` decorator: the convention is simpler and the file still works standalone.

## D2: Filesystem scope is the whole computer, no root-scoping (undated)
- **Decision.** The app can browse the whole computer; there is no root-scoping concept. `--start-dir` only sets the initial UI location.
- **Why.** Rejected the serve-root model entirely.

## D3: No security in v1 beyond binding 127.0.0.1 (undated)
Supersedes D4.
- **Decision.** v1 has no security layer; the only freebie kept is binding to 127.0.0.1. Token auth, Origin/Host checks and sandboxed iframes are documented follow-ups (SPEC §9 keeps the threat note).
- **Why.** Owner: "forget about security, make it as simple as possible; all things are follow-ups".

## D4: HTML runs in a plain same-origin iframe that calls the server API directly (undated)
Superseded by D3.
- **Decision.** Originally a sandboxed iframe with a postMessage bridge; now a plain same-origin iframe whose runtime fetches the server API directly.
- **Why.** D3 dropped security for v1, so the bridge protocol was deleted from scope.

## D5: Python runs in a fresh subprocess per call with a 30 s timeout (undated)
- **Decision.** Each Python call runs in a fresh subprocess with a 30 s timeout.
- **Why.** Rejected a warm pool (possible later, API-compatible upgrade) and in-process execution (crash risk).

## D6: Python return values must be JSON-native (undated)
- **Decision.** Only JSON-native return types are accepted; a DataFrame or bytes return produces a clear error telling the user to convert.
- **Why.** Arrow/DataFrame encoding is a follow-up for data-heavy templates.

## D7: Param values are strings only (undated)
- **Decision.** URL param values are strings; `set()` rejects non-strings and users JSON-encode values themselves.
- **Why.** Rejected auto-typing (footguns) and a JSON escape hatch (not needed yet).

## D8: Param-URL sync: URL wins on load; first user-caused write pushes one history entry (undated)
Amended by D268.
Amended by D271.
- **Decision.** URL wins on load. The first param write on a pristine history entry pushes one entry (flagged `fusedParamEntry` on `history.state`); later writes replace. Per D268, "first write" means the first one from a user gesture; writes before any interaction (seeding defaults at load) replace and keep the entry pristine. Per D271, callers can force replace with `set(k, v, {history: "replace"})`, since a boot path resuming after an `await` is already post-gesture.
- **Why.** Was `replaceState` always. Back should restore as-loaded params, with churn costing at most one entry per visit. First-change-push chosen over settle-debounce (timers/heuristics) and per-param opt-in (config burden). The flag travels with the entry, so after Back the next user write pushes again; without D268 a re-seed after Back would wrongly re-push.

## D9: Relative Python paths resolve against the HTML file's directory (undated)
- **Decision.** A relative Python path resolves against the HTML file's directory; an absolute path may point anywhere on disk.
- **Why.** Consistent with D2's whole-computer scope.

## D10: Re-running Python on param change is manual (undated)
- **Decision.** Authors re-run by calling `runPython` inside `params.onChange` themselves.
- **Why.** Declarative binding is a possible later layer.

## D11: Template registry lives on the server (undated)
- **Decision.** The template registry is server-side and the single source of truth; the `stat` response carries a `template` field the shell obeys.
- **Why.** Rejected a shell-side JS registry because of migration pain once user overrides exist.

## D12: Shell dispatch is exactly template > html > fallback (undated)
- **Decision.** The shell dispatches three ways only: template, then html, then fallback. It has zero file-type special cases; image and text are ordinary templates.
- **Why.** The owner explicitly moved image/text out of the shell into templates.

## D13: M1 template set is parquet, image and text (undated)
- **Decision.** M1 ships parquet (paged table via pyarrow), image and text templates; all other formats are follow-ups.
- **Why.** Not stated beyond scoping M1.

## D14: User Python runs in the env the server was launched from (undated)
Superseded by D30.
- **Decision.** Python calls use the environment the server was launched from.
- **Why.** Good enough for v1; per-project venv detection maybe later.

## D15: No streaming results; plain request/response (undated)
- **Decision.** Python results use plain request/response; streaming is not required.
- **Why.** Not needed for v1.

## D16: Frontend uses no framework and no build step (undated)
Superseded by D52.
- **Decision.** The frontend is plain JS/CSS with no framework and no build step.
- **Why.** Vite/React was descoped from the original spec.

## D17: Uncaught runPython errors show a red traceback overlay; print() echoes to console (undated)
- **Decision.** A runPython failure the page doesn't catch auto-shows a red traceback overlay in the iframe; Python `print()` output is echoed to the browser console.
- **Why.** Architect default, not objected to.

## D18: pyarrow is a normal dependency (undated)
- **Decision.** pyarrow is a regular dependency, not an extra.
- **Why.** Simplest install UX; revisit if the weight becomes a problem.

## D19: M2 adds a left sidebar with Home and bookmarks (2026-07-04)
- **Decision.** The next feature is a left sidebar with a Home entry plus bookmarks of the current right-side view.
- **Why.** Owner-defined scope.

## D20: A bookmark saves the exact URL verbatim; click is a plain redirect (2026-07-04)
- **Decision.** A bookmark stores the exact URL at capture time, including all params; clicking it is a plain redirect. Bookmarks are renamable and deletable.
- **Why.** No structured bookmark model: the URL is the whole state by design (PR-1/PR-7).

## D22: Default bookmark name is the viewed path's basename (2026-07-04)
- **Decision.** A new bookmark is named after the viewed path's basename; rename covers the rest.
- **Why.** Rejected params-in-name (noise) and prompting at create (friction).

## D25: Listing sort state lives in URL params; directories group first (2026-07-04)
- **Decision.** Listing columns are sortable, sort state is kept in URL params, and directories group first.
- **Why.** URL-is-state philosophy.

## D26: `_file` rides on the template iframe's own URL (2026-07-04)
- **Decision.** `_file` is carried on the template iframe's URL, not the shell URL; the runtime falls back to the shell URL for manual/legacy links.
- **Why.** Avoids duplicating the path in the shell URL.

## D27: Every response sends `Cache-Control: no-cache` (2026-07-04)
- **Decision.** All server responses carry `Cache-Control: no-cache`.
- **Why.** Stale JS caused half-old-UI bugs.

## D28: shell.js split into ES modules, still no build step (2026-07-04)
- **Decision.** shell.js is split into ES modules with one-way dependencies and pure store/format modules; no build step.
- **Why.** Architect's structure, asked for by the owner; keeps D16's no-build rule.

## D29: Each desktop build ships its own CPython 3.12, sourced per platform (2026-07-04)
- **Decision.** Every desktop build bundles CPython 3.12 and runs `python3 -m fused_render.app`. macOS copies Homebrew's framework Python into the .app; Linux and Windows unpack python-build-standalone (uv-managed).
- **Why.** Rejected PyInstaller freeze: it breaks the subprocess executor (`sys.executable`) and seals the env. py2app needs a `Python.framework` tree, so `build_dmg.sh` hard-fails on a non-framework interpreter. The row once wrongly said the .app used python-build-standalone (flagged in D177); that error helped make D175's `PYTHONHOME` problem a surprise. The framework copy is what lets the bundled interpreter self-locate `sys.prefix`, which `app_interpreter()` now verifies (D172).

## D30: Packaged app uses only its bundled interpreter, with pyarrow and pandas (2026-07-04)
Supersedes D14.
- **Decision.** The packaged app runs user Python only with the bundled interpreter, no override; pyarrow and pandas are preinstalled. Dev installs keep D14.
- **Why.** Owner chose hermetic simplicity over an override setting.

## D32: macOS builds ad-hoc signed; signing hook left in the build script (2026-07-04)
Amended by D73.
- **Decision.** Builds are ad-hoc and unsigned for now, with a signing/notarization hook in the build script. D73 later implemented Developer ID signing and notarization in `build_dmg.sh`, credential-gated with an ad-hoc fallback.
- **Why.** Developer ID ($99/yr) deferred until public distribution.

## D33: py2app builds the .app instead of a hand-rolled shim (2026-07-04)
- **Decision.** py2app replaces the hand-rolled shim plus tarball assembly.
- **Why.** It is the canonical rumps packager; it ships a real in-bundle interpreter so the `sys.executable` subprocess executor works, and its stub executable gives proper LaunchServices/AppKit identity. Bash-shim launches were the likely cause of flaky NSStatusItem/event behaviour under Finder.

## D34: Regular Dock app plus menu bar item (2026-07-04)
- **Decision.** The app is a regular app (no LSUIElement) with both a Dock icon and the menu bar item.
- **Why.** The owner expects Dock presence; Dock right-click Quit solves lifecycle confusion. Replaces D31's LSUIElement detail only.

## D35: DMG built with dmgbuild (2026-07-04)
Superseded by D73.
- **Decision.** `dmgbuild` (config-driven) replaces raw hdiutil. Briefcase external-app mode was designated for sign+notarize; D73 replaced that with in-place `codesign`/`notarytool` in `build_dmg.sh`. dmgbuild for the DMG stands.
- **Why.** Full Briefcase rejected: its app template breaks `sys.executable`.

## D36: Mutating endpoints require an `X-Fused: 1` header (2026-07-05)
- **Decision.** `POST /api/run` and `POST /api/fs/write` require a custom `X-Fused: 1` header; missing or wrong gets 403.
- **Why.** Reads are already safe cross-origin, but any website in the same browser can fire a blind no-cors POST. A custom header forces a CORS preflight that fails because we send no CORS headers, so only our same-origin pages pass. It is NOT authentication (D3 stands); it only blocks blind cross-origin POSTs. Cheap and removable if the security layer lands.

## D37: File editing via atomic write with optimistic mtime locking (2026-07-05)
- **Decision.** `POST /api/fs/write` writes atomically (temp file + `os.replace`, preserving mode) with optimistic locking on `st_mtime` (409 on stale or deleted). `code_template.html` is an always-editable CodeMirror buffer with Save/Cmd+S and a Reload/Overwrite conflict banner; HTML Source view reuses it.
- **Why.** Supersedes the SPEC §1 "no editing in v1" non-goal. Optimistic lock chosen over no lock (silent clobber) and server-side locking (needs server state, against SV-1).

## D38: Sidebar-opened bookmarks are armed for "Update bookmark" (2026-07-05)
- **Decision.** Opening a bookmark by sidebar click arms it (sessionStorage `fused.armedBookmark`). When params diverge on the same page, an "Update bookmark" button overwrites the bookmark URL with the current one. Changing pathname disarms permanently; only a new sidebar click re-arms. The shell detects param changes by wrapping `history.replaceState`.
- **Why.** Keeps D20's verbatim-URL model (update = overwrite, no diffing). Owner chose permanent disarm over re-arm-on-return. sessionStorage survives refresh but not new tabs. No native event exists for replaceState.

## D39: `/embed/<path>` serves the shell chrome-free (2026-07-06)
- **Decision.** `/embed/<path>?params` serves the same shell with sidebar, breadcrumb and header hidden via `body.embed` CSS. The router prefix (`/embed/` vs `/view/`) is fixed at page load so navigation and param sync stay in embed. View modules stay embed-unaware.
- **Why.** One route plus a prefix switch reuses the whole shell. Rejected a separate embed page (duplication) and `?embed=1` (collides with the user param namespace, D7/D8).

## D40: HTML Rendered/Source toggle is the reserved `_mode` param (2026-07-06)
- **Decision.** `_mode=render|source` drives the toggle; absent means render, and switching to render deletes the key. Clicks write via replaceState; `?_mode=source` opens straight into source.
- **Why.** URL-is-state (D8/D20/D25): mode was the last view state living only in JS. The `_` prefix is hidden from `fused.params`, so no user-param collision.

## D41: Editor autosaves always-on with the same optimistic lock (2026-07-06)
- **Decision.** code_template autosaves after a short debounce, always on, no toggle. A 409 shows the conflict banner and suspends autosave until resolved; it never auto-overwrites. Manual Save stays and cancels the pending timer.
- **Why.** The live-preview loop is the point; half-typed states on disk are normal (D17 overlay explains them). Auto-overwrite would reduce the lock to decoration.

## D42: SSE file-change feed; rendered pages reload themselves on change (2026-07-06)
Amended by D74.
- **Decision.** `GET /api/fs/events?path=...` is an SSE endpoint driven by an async stat loop (no watchdog dep, no X-Fused since read-only). The injected runtime watches its own file, `_file` and every `runPython` file (via `resolved_py` on `/api/run`, also on failures) and reloads the iframe on change. `fused.autoReload(false)` opts out (the editor uses it). Listings watch their dir.
- **Why.** Full reload over fine-grained re-run: the runtime can't replay what a page did with a result, and URL-is-state makes reload lossless. Runtime-side dep tracking over a server dep map (staleness) or static HTML analysis (misses dynamic paths). SSE over polling (chatty) and WebSocket (two-way machinery for one-way events).

## D44: One-level bookmark folders created by dropping onto a bookmark (2026-07-06)
Superseded by D121.
- **Decision.** Dropping a bookmark on the middle of another creates a folder around both. Folders are `{type:"folder", name, collapsed, children}` in the same array, so old flat data loads unchanged. Folders reorder at top level and never nest (D121 later allowed arbitrary nesting; the UI language stands). Empty folders auto-prune; collapse persists.
- **Why.** Schema was already recursive, but nested drop semantics (cycle guards, indent-sensitive zones) cost ~2.5x for a rarely-needed depth. `children` over flat `parentId` (simpler rendering/reorder). Chevron dropped: icon alignment reads better in a narrow sidebar, and the count pill signals collapsed.

## D45: Layout mode: split panes encoded in the `_layout` param on sentinel path `_panel` (2026-07-06)
Amended by D47.
Superseded by D72.
- **Decision.** `/view/_panel?_layout=<tree>` (also under `/embed/`) is intercepted by the shell router before stat, with no server changes. `,` = row, `;` = column, `()` nesting; each pane is an `/embed/<path>` iframe. The layout view re-encodes `_layout` via replaceState as panes navigate, so bookmarks capture layouts verbatim. Closing to one pane exits to that pane's path.
- **Why.** Embed panes give each pane full navigation for free; rejected bare `/render` iframes (lose listing/templates). Sentinel path stays inside existing prefixes, unlike a new `/layout` route. `_` prefix avoids user-param collision.

## D46: `fused.params` targets the topmost same-origin ancestor's URL (2026-07-06)
Superseded by D72.
- **Decision.** The runtime reads and writes params on the topmost same-origin ancestor (was the direct parent), so layout panes share one URL and same-key params sync across panes. The shell wraps pushState and replaceState to dispatch `fused:urlchange`; `onChange` fires only when the non-reserved param snapshot actually changes.
- **Why.** Chosen over a manual sync layer in the layout module (more code, more failure modes). Accepted trade-off: params are global session state; pages wanting pane-private state namespace their keys.

## D49: "Layout" names the family; the shared codec owns `_layout` and the urlchange hook (2026-07-06)
- **Decision.** "Layout" means the family (the `_layout` param, `views/layout-codec.js`); each mode names itself (panel, tabs). The codec owns everything both modes share: the `_layout` codec, embed URL helpers and the `fused:urlchange` hook, importing only `router.js`.
- **Why.** Audit found a duplicated hook and a re-export. Rejected a pane-registry Map over DOM `data-id` lookups (indirection for nothing) and centralizing the `_fusedParamBoundary` flag outside tabs.js (leaks tab knowledge into main.js).

## D47: Tab mode on sentinel `_tab`; tabs are lazy keep-alive iframes with tab-local params (2026-07-06)
Amends D45.
- **Decision.** `/view/_tab` (and `/embed/_tab`) reuses the `_layout` codec as a flat row of tabs; tabs are `/embed/<path>` iframes, lazy-mounted and kept alive hidden. Params are tab-independent: the tab shell sets `window._fusedParamBoundary` so the runtime climb (D46) stops there, and each tab's full query stays segment-local. Nested `_panel` inside a tab keeps merged params among its own panes. The active tab is NOT in the URL.
- **Why.** Keep-alive preserves scroll/editor state. Tab-local params (owner call, reversing the merged design): a bookmark folder must reproduce each bookmark exactly, and pooling lets one child clobber same-key siblings; the boundary flag keeps isolation structural. Active tab in the URL would flash "Update bookmark" on every switch. Reusing `_layout` over a new `_tabs` param: one codec, one escaping story, hand-convertible URLs.

## D48: Clicking a bookmark folder opens its children as tabs (2026-07-06)
- **Decision.** Clicking a folder's name/row opens `/view/_tab?_layout=<children>`, each child's saved query kept segment-local, and expands the folder; the folder glyph alone toggles collapse. Folder click arms nothing; the composed URL can be saved as a normal bookmark.
- **Why.** Folder-as-dashboard was the original ask behind tab mode, and a tab must reproduce its bookmark verbatim. Rejected a breadcrumb "Tabs" button (owner call) and encoding folder identity in the URL: a tab layout is a value, not a live link, so later folder edits don't retro-sync by design.

## D50: User template folders bound to extensions by `~/.fused-render/registry.json` (2026-07-06)
Amended by D76.
- **Decision.** Templates are self-contained folders `~/.fused-render/<name>/template.html` bound by `registry.json` (dotted extension keys to folder name, or `null` to disable a built-in). Matching is longest-suffix, case-insensitive; registry beats built-in; `.html`/`.htm` are exempt. Registry is read per resolution; invalid entries fall back to built-in with `template_error` on stat. Unregistered folders are inert.
- **Why.** Hybrid chosen over a pure convention dir (dead-ends on many-ext-to-one) and a manifest of absolute paths (loses the self-contained folder). Folder-names-as-binding rejected (renames to remap); convention fallback rejected (two sources of truth; deleting a registry line wouldn't unregister). Name validation is correctness, not auth (D3).

## D51: `_layout` value is parenthesized and emitted last; strict read (2026-07-06)
- **Decision.** `_layout=(...)` is wrapped in parens and placed last; `&` is literal inside, so segment queries read as written and params after `)` stay global. All shell reads use `splitShellSearch` (`layout-codec.js`); the runtime duplicates it as `splitSearch`. Unwrapped `_layout` reads as absent (old bookmarks fall back to a single start-dir pane). Unbalanced spans are invalid.
- **Why.** Rejected "`_layout` last by convention" (no guarantee, `&` still escaped) and "raw tail after `_layout=`" (a trailing hand-added param gets swallowed). Owner chose strict read: one grammar, no two-format parsing; auto-closing parens rejected as masking truncation. Paste breakage from auto-linkers eating `)` accepted (owner call).

## D52: Shell moves to React 18 + Vite; templates and runtime stay plain HTML/JS (2026-07-07)
Supersedes D16.
Amended by D53.
Amended by D54.
Superseded by D53.
Superseded by D54.
- **Decision.** The host shell (routing, listing, chrome, sidebar, layout modes) is a React + Vite app in `frontend/`. Templates, `/render` and `runtime.js` stay plain HTML/JS. The history-wrapping bootstrap stays (pane runtimes need it, D46). Layout iframes: src frozen at mount, tabs a flat keyed list that never re-parents.
- **Why.** Owner: "templates and main rendering stay HTML, the logic shifts to React". Vite+JSX over no-build React (htm is a worse authoring surface; a node build precedent existed). Originally committed dist to keep pip UX with no node; D54 changed that.

## D53: Shell is strict TypeScript (2026-07-07)
Supersedes D52.
- **Decision.** `frontend/` is strict TypeScript (`tsc --noEmit` gated in the build); API/store/codec shapes are typed at the source; shared window expandos declared in `global.d.ts`. Templates and `runtime.js` stay plain JS. Replaces only D52's "plain JS" detail.
- **Why.** Owner asked. Strict because the URL/codec layer is where typos hide, and the codebase is small enough to keep strict cheap.

## D54: Shell build output is not committed; built at package time (2026-07-07)
Supersedes D52.
- **Decision.** `shell-dist/` is gitignored. Devs build with npm; the server fails at startup with that instruction if dist is missing. A hatchling build hook (`scripts/hatch_build.py`) builds the shell into wheels (and so the DMG); editable installs skip it. Replaces D52's committed-output detail.
- **Why.** Owner: "don't commit build files; node on dev machines is fine; shipping puts everything in the dmg or the wheel". Committed dist meant noisy diffs and source/bundle drift.

## D55: Execution engine switched to openfused's local backend (2026-07-07)
Superseded by D67.
- **Decision.** openfused `LocalPythonComputeBackend` replaced `executor.py`/`_child.py`, keeping a fresh subprocess per call and the 30 s timeout, with caching disabled; Python floor 3.11; dependency on the public nightly wheel by direct URL.
- **Why.** One engine shared with the fused platform, with a path to remote execution; rejected keeping the hand-rolled executor alongside (two contracts).

## D59: Built-in templates become self-contained folders in one namespace with user templates (2026-07-07)
Amended by D76.
- **Decision.** Built-ins live as `fused_render/templates/<name>/template.html` with sibling helpers and optional `icon.svg`, same shape as user templates (D50), under public names (`table`, `csv`, `xlsx`, `tree`, `markdown`, `image`, `media`, `pdf`, `code`, `text`). Name = folder = registry ref = `_mode` value = label, a stable public API. Resolution: user folder `~/.fused-render/<name>/` first (deliberate override channel), else built-in.
- **Why.** One grammar lets mode lists (D60) use plain names. Rejected a separate mode name (needless indirection) and keeping flat built-in filenames (leaks `.html` into URLs, blocks per-template icons/assets).

## D60: Extensions map to ordered mode lists; first is default (2026-07-07)
Amended by D94.
Amended by D95.
- **Decision.** `TEMPLATES` maps ext to an ordered list of names, first = default; `code` is a secondary mode only where raw text is meaningful. Registry values may be a list (replace), a string or `null`. A `"..."` splice token expanded to the built-in list (removed by D94; now a dangling name). Unresolvable entries drop with `template_error`. Stat returns a `templates` array `[{mode, path, icon}]` with no compat alias.
- **Why.** Code mode on binary formats renders garbage. A flat list with replace semantics is predictable; rejected merge/patch objects (`order`/`hide`/`default`) as needing a merge algebra.

## D61: Non-default mode chosen by `_mode=<name>`; icon-only switcher (2026-07-07)
- **Decision.** `_mode` on the shell URL selects a mode; absent = default, selecting the default deletes it, unknown values fall to default silently. A switcher of icon-only buttons with tooltips appears only with >1 mode; icons are monochrome SVG masks tinted via `currentColor`. Template params persist across switches (same-name collisions documented, not prevented).
- **Why.** Mode is view state, so it rides the URL (D8/D20/D40). Owner rejected icon+label buttons for header space. Mask tinting gives active/inactive colouring with no per-state assets or new endpoints.

## D62: HTML gets a server-side mode list `["_render", "code"]`; `_`-names are shell sentinels (2026-07-07)
Amended by D73.
- **Decision.** `.html`/`.htm` map to `["_render", "code"]`. A `_`-prefixed mode is a shell sentinel with no template folder; `_`-names in a user registry are invalid. Shell dispatch collapses to two-way (templates non-empty, else fallback), with no extension checks. Old `_mode=source` bookmarks fall to default (accepted break). D73 later dropped the registry exemption so users may rebind `.html`; sentinel mechanics stand.
- **Why.** HTML flows through the same framework as any extension. Rejected keeping a shell-hardcoded Rendered/Source pair (permanent dispatch special case); making HTML registry-editable was originally rejected to protect the core render guarantee.

## D63: `api` template gives `.py` files a swagger-style run form via static AST inspection (2026-07-07)
- **Decision.** `TEMPLATES[".py"] = ["code", "api"]`, code default. `inspector.py` parses the file with `ast` and never imports or executes it, showing the entry function's params with annotation-driven widgets; empty optional inputs are omitted so Python defaults apply. Execute posts directly to `/api/run` for stdout/stderr/duration. Inputs persist to URL params. (D67 retargeted it to a bare `main()`.)
- **Why.** Owner calls: name `api`, code-first default, only the entry function shown (one file = one entry point), JSON-only results in v1. A doc view must be side-effect-free; importing runs top-level code and needs deps. Direct fetch avoids new runtime surface for a template-local need.

## D64: GeoTIFF/NetCDF templates decode in-browser with vendored ESM bundles (2026-07-07)
- **Decision.** `geotiff/` and `netcdf/` templates, adapted from Fused's standalone viewers, decode fully in-browser using single-file decoder bundles vendored under `templates/vendor/` (no CDN at runtime). Binary formats get no `code` mode. Large GeoTIFFs use range requests. The shared sciViz core lives at `templates/shared/sciviz.mjs`, served from a dedicated `/template-shared/*` mount.
- **Why.** The viewers had 7 rounds of browser QA, so adapt rather than rewrite; only byte-identical helpers were extracted. A separate mount keeps `vendor/` strictly third-party. `shared/` has no `template.html`, so it never resolves as a template.

## D65: Directory templates (Zarr) via `DIR_TEMPLATES`; dispatch on `templates`, not `is_dir` (2026-07-07)
Amended by D73.
Amended by D81.
- **Decision.** `DIR_TEMPLATES = {".zarr": ["zarr"]}` resolves a directory's basename extension through the same resolver as files. The shell previews any target with non-empty `templates`, even a directory, unless shell-owned `?listing=1` forces the listing; directory previews offer "Browse contents". D73 later replaced `DIR_TEMPLATES` with trailing-`/` registry keys (`".zarr/"`) and let the user registry bind directories.
- **Why.** Keeps the file case a plain lookup and one stat shape. Dispatching on `templates` keeps per-format logic out of the shell (D12). The user registry was originally excluded because a file-suffix rule had no clean directory meaning.

## D67: Roll back the openfused engine (2026-07-07)
Reverts D55.
Superseded by D69.
- **Decision.** `executor.py`/`_child.py` return: bare `main()` with annotation-driven string coercion (D1), server-env imports (D14/D30), the old `{ok, result, error}` wire shape, Python >=3.10. D66's run-error logging (for openfused 500s) goes too. Features built on top were retargeted, not reverted: template folders and mode lists keep their paths; readers lose `@fused.udf`/PEP 723; the `api` template inspects bare `main()`.
- **Why.** Owner call: roll back all engine changes, keep everything else.

## D68: Application log file for 500s and right-click-open failures (2026-07-07)
Superseded by D1307.
- **Decision.** `setup_logging()` (`fused_render/logs.py`) attaches a rotating handler to the root logger, writing a per-process `fused-render-<pid>.log` to the system temp dir (`FUSED_RENDER_LOG_DIR` overrides). A catch-all exception handler puts the full traceback in both the JSON 500 body and the log. Middleware logs one access line per request (static mounts skipped). The app logs Finder open-files, server bootstrap and readiness failures, with an "Open logs" menu item.
- **Why.** Owner-directed: a Finder-launched .app has no visible stderr. Temp dir because nothing prunes the folder, so a permanent home would accumulate stale logs. Per-pid because concurrent writers interleave and size rotation isn't multi-process safe. Root logger captures what stderr would have said. Traceback in the body turns every silent 500 into a screenshot (fine under D3). `uvicorn.access` can't be used: it doesn't propagate and is suppressed at the app's log level.

## D69: Fused engine reintroduced as optional, with built-in fallback (2026-07-07)
Supersedes D67.
Amended by D70.
- **Decision.** When `fused` is importable and selected, `/api/run` runs through `LocalPythonComputeBackend` (`engine.py`); otherwise `executor.py` runs unchanged. `FUSED_RENDER_ENGINE` = `auto|fused|builtin`. Under fused: `@fused.udf` or `result =` scripts plus a bare-`main()` compat bridge. Both engines return one wire shape. No hard dependency; floor stays 3.10 (optional `[fused]` extra).
- **Why.** Owner: use fused if available. Avoids exactly what D67 undid: no hard wheel dependency, no floor bump, no contract break, no consumer migration. Rejected D57's fused-only contract because built-in templates and existing pages must run under both engines.

## D70: `FUSED_RENDER_ENGINE` defaults to `builtin` (2026-07-08)
Amends D69.
Superseded by D204.
- **Decision.** With the env var unset, the engine is `builtin` (never touch `fused`, even if importable). `auto` and `fused` remain explicit opt-ins.
- **Why.** Owner call: an install-order-dependent default was surprising; the same install could run pages under two contracts depending on what else is on `sys.path`. Engine choice should be a decision.

## D71: Export moves from a CLI subcommand to `POST /api/export` (2026-07-08)
- **Decision.** The `fused-render export` subcommand is removed (CLI is `serve`-only). `export_page()` is called from `POST /api/export {"page", "out"}`, X-Fused guarded; `ExportError` returns `400 {"error"}`.
- **Why.** Owner call: export is used from tooling that already talks to the running server (e.g. a future Deploy UI). A second invocation surface duplicated what HTTP gives free and diverged from other endpoints in error shape and auth.

## D72: Allowlisted first-party helpers run in the server process (2026-07-07)
- **Decision.** Only `.py` files on the explicit `executor.INPROCESS_HELPERS` allowlist (`table`/`csv`/`xlsx` readers and the `api` inspector) run in-process; everything else, including user scripts, user template readers and other shipped helpers, keeps a fresh subprocess (D5). Membership is exact realpath, not "under `templates/`". In-process runs catch `BaseException`, mutate no global state (no `sys.modules`/`sys.path`), don't capture stdout, and have no timeout.
- **Why.** macOS TCC: the subprocess python is a different ad-hoc-signed binary, so previews under Downloads/Desktop/Documents re-prompted on every click; in-process reuses the app's grant. Also keeps pandas/pyarrow warm. A path-prefix check silently swept in slow long-running helpers that would skip the timeout and pin threadpool workers. Warm pool rejected (still a separate identity; breaks no-stale-state for user code). Accepted: a native crash in a reader can take the server thread.

## D72: Layout params are pane-local; globals only by hand (2nd D72) (2026-07-08)
Supersedes D45.
Supersedes D46.
- **Decision.** Panel mode adopts tab mode's boundary: each pane's runtime targets its own `/embed` URL and its full query stays segment-local in `_layout`. Split no longer partitions params. Hand-typed shell-URL params are readable from every pane (nearest wins, pane-local wins) but `set()` never writes above the boundary.
- **Why.** Owner call: D45/D46's promote-some/keep-some split depended on a hardcoded key list and was surprising. One rule: everything rides the segment, global is opt-in by typing it. Rejected keeping auto-promotion and dropping globals entirely (read-only fallback is cheap and allows deliberate linking). Automatic cross-pane sync is intentionally gone.

## D73: Developer ID signing and notarization in `build_dmg.sh` (2026-07-07)
Supersedes D35.
Amends D32.
- **Decision.** In-place `codesign`/`notarytool` replace the Briefcase plan. Identity comes from `FUSED_RENDER_CODESIGN_IDENTITY` or auto-detects one keychain cert; none means ad-hoc fallback. Signing is inside-out with hardened runtime, timestamps and entitlements (library validation off, JIT, dyld env vars for `PYTHONHOME`); `--deep` dropped. Notarization is opt-in via `FUSED_RENDER_NOTARY_PROFILE`. Info.plist gains folder-usage strings.
- **Why.** General form of D72's fix: one Team ID signing the app and nested python makes TCC prompt once, covering user scripts. Notarization avoids Gatekeeper friction. Keychain-based secrets stay out of the repo. Apple advises against `--deep` (notarization rejects). Reasonless prompts read as malware. Briefcase breaks `sys.executable`.

## D73: One registry format for all bindings, with directory and wildcard keys (2nd D73) (2026-07-08)
Amends D65.
Amends D62.
Amended by D76.
Amended by D81.
- **Decision.** Built-in bindings ship as `fused_render/templates/registry.json`, same format and loader as the user registry, read per resolution. Keys are dot-anchored suffix patterns: compound, whole-segment `*` wildcards, trailing `/` for directories (replaces `DIR_TEMPLATES`). More segments win; ties break rightmost-first, literal over `*`. Any user match beats built-in. `.html` becomes ordinary and user-rebindable; `_render` is a known sentinel usable in any list.
- **Why.** Owner call: bindings were split across two dicts and a JSON file with two match rules. Trailing `/` gives directories the coherent suffix meaning D65 lacked. Owner on `.html`: "user can shoot themselves". Partial wildcards rejected (no obvious precedence). The built-in registry stays in-package; overrides go through `~/.fused-render`.

## D74: File-change feed moves from SSE to WebSocket (2026-07-08)
Amends D42.
- **Decision.** `/api/fs/events` becomes a WebSocket (same path and params) sending `{"path", "mtime"}` and periodic keepalives; clients reconnect themselves. `websockets` becomes a hard dependency.
- **Why.** Chrome caps HTTP/1.1 at 6 connections per origin; a 6-pane panel's SSE feeds held all of them, so every later fetch queued forever. WebSockets use a separate, larger pool. Rejected multiplexing one SSE stream via postMessage (complex, still breaks across tabs) and HTTP/2 (uvicorn lacks it).

## D75: Bookmarks persist server-side in `~/.fused-render/bookmarks.json` (2026-07-08)
Amended by D77.
Amended by D104.
- **Decision.** `GET`/`PUT /api/bookmarks` (whole tree, atomic, last-write-wins, X-Fused guarded) in a new `fused_render/shell/` package that never imports `server`. Frontend reads stay synchronous from a cache hydrated at boot; mutations await the PUT before advancing the cache (no optimistic update). One-time import of legacy localStorage only while the file doesn't `exist`.
- **Why.** Owner call; D21 had flagged this move. Rejected TanStack Query (refetch defaults fight last-write-wins) and optimistic updates (await-then-reflect surfaces failures). The `exists` flag is load-bearing: an emptiness check would re-import after deleting everything. Importing `_require_fused` from server would create a cycle.

## D76: User templates and registry move under `~/.fused-render/templates/` (2026-07-08)
Amends D50.
Amends D59.
Amends D73.
- **Decision.** The user override channel is `~/.fused-render/templates/{<name>/, registry.json}`; resolution rules are unchanged. No auto-migration of existing folders.
- **Why.** Owner call: with shell-state files arriving in the home dir, a subdir keeps the template channel and shell state as separate namespaces. Silently moving a user's real files is surprising and risky.

## D77: Bookmarks poll the server every 30 s for cross-tab convergence (2026-07-08)
Amends D75.
- **Decision.** A 30 s interval calls `refreshBookmarks()` (a GET through the same serial queue as mutations, so it never overwrites an in-flight write) and re-renders only when the tree actually differs. Convergence is eventual; simultaneous writes stay last-write-wins.
- **Why.** Owner call. D75's per-tab cache made other tabs' edits invisible until reload and let a stale tab clobber a fresher file. Polling is the cheap fix. Rejected instant WS/broadcast sync (overkill for a tiny rarely-edited resource) and per-mutation read-modify-write (fixes only the write path, not the displayed list).

## D78: Annotation logic lives entirely in the annotate template; views expose only stable ids (2026-07-08)
- **Decision.** `templates/annotate/template.html` owns all annotation code, including an `ID_RESOLVERS` table for paged views' stable element ids (`__fr_r<row>_c<col>`, xlsx sheet/row/col, `__fr_page_<n>`); it labels off-page anchors and navigates by writing the ordinary `offset`/`sheet` params. View templates carry no annotation code or hooks. Supersedes the interim `window.__fusedAnnotateAnchorResolver` per-view hook.
- **Why.** Owner: "all the code for different view types lives in the annotation template itself — we are not injecting any code into other views." The hook scattered annotation code across templates. Accepted: annotate hardcodes stock id shapes and page size, and a comment past the data's end keeps its "row N" chip instead of "detached".

## D78: Deploy modal orchestrates the `fused share` CLI; fused-render hosts nothing (2nd D78) (2026-07-08)
Amended by D79.
- **Decision.** A Deploy action (pages with `_render`) re-exports the page to a temp bundle and runs `fused share create <bundle> --public` with the chosen hosted env (read from `~/.openfused/envs.json`). A thin per-page pointer in `~/.fused-render/deployments.json` keeps env/token/url so redeploys reuse the same token; `share list` is the truth. A one-click install pins the wheel via `deploy.PINNED_FUSED_REQUIREMENT`. Public links only in v1. Code: `fused_render/deploy.py`.
- **Why.** Mirrors the flow app's proven pattern: the CLI is the one mutation boundary, no credential transits fused-render, zero fused-repo changes. Rejected importing fused in-process (heavy, version-coupled). Dist-info metadata pinning dropped (absent or stale on some installs). Auth-gated deploys can't work: hosted assets can't carry a bearer. Per-row listing badges rejected as niche.

## D79: fused CLI is explicit override or in-interpreter only; the .app bundles the CLI (2026-07-08)
Amends D78.
- **Decision.** `deploy.fused_cli` has two sources: `FUSED_RENDER_FUSED_BIN` (spawned with `PYTHONHOME`/`PYTHONPATH` scrubbed) or `fused` importable in the server's interpreter via the `_fused_cli.py` shim. Venv-bin and PATH lookup are removed. The DMG ships the CLI and its data-bearing deps, smoke-tests it before signing, and exposes a `Contents/Resources/bin/fused` wrapper for terminal setup.
- **Why.** Owner: "only a single one autodetects, otherwise the user should have explicitly overridden it"; PATH probing could pick an unrelated `fused`. The notarized bundle has no pip and can't be installed into, and Finder launches lack the shell PATH. The wrapper lives in `Resources` because everything in `MacOS/` must be signed code and a script can't be. Rejected vendoring `uv` (heavier) and in-app OAuth (deferred).

## D80: Preferences page at `/view/_prefs`; engine becomes a per-request preference (2026-07-08)
Superseded by D204.
- **Decision.** A muted gear row at the sidebar bottom opens the `_prefs` sentinel page with: log location; execution engine persisted in `~/.fused-render/prefs.json`, read per `/api/run` request (no restart), with `FUSED_RENDER_ENGINE` as a locking process override; deployments with revoke by env+token; read-only merged template registry.
- **Why.** Owner ask, unobtrusive entry. The engine seam already dispatches per call, so a pref is free; the env var stays because scripts/CI rely on forcing. Revoke-by-token covers mounts with no local pointer. Registry view read-only to avoid duplicating the grammar's validation. Rejected a modal (page is bookmarkable) and a top-level nav item.

## D82: Claude sidecar on-disk key renamed `sessions` to `claudeSessions`; no migration (2026-07-09)
- **Decision.** The claude template's `<file>.json` sidecar stores transcripts under `"claudeSessions"`. The `runPython` contract (`main(action="sessions")`, `{"sessions": [...]}` response) is unchanged. Old sidecars' entries read as empty.
- **Why.** Owner call: only the on-disk key was in scope; action name and response shape are the external contract with `template.html`. Dropping old sessions is accepted because the sidecar is a convenience cache.

## D83: Bookmark create/update mirrored into the target's sidecar as `bookmarkHistory` (2026-07-09)
Superseded by D205.
Superseded by D359.
- **Decision.** `POST /api/bookmarks/history` upserts by id into `bookmarkHistory` in `<file>.json`, fired by the frontend after add/update commits. Sentinel or missing targets are not recorded. Delete never removes history: the sidecar is a permanent record by design. Sidecar writers preserve unknown keys so keys never clobber each other.
- **Why.** Owner call. The whole-tree PUT carries no diff, so the server can't tell create from update. Rename/icon changes out of scope (stored name can go stale). Simultaneous-write loss accepted (D3).

## D84: Per-file `lastSession` sidecar replayed params on bare opens (removed) (2026-07-09)
Superseded by D329.
- **Decision.** REMOVED by D329; history only. Each viewed file stored `lastSession: {search}` in its sidecar via `GET`/`PUT /api/session`. Opening with an empty query restored it via replaceState; a non-empty query won and was saved; dropping to empty left the stored value.
- **Why.** Owner call. An empty-vs-non-empty query check alone separates Finder/redirect opens from bookmark/typed opens. Param changes are client-side only, so it couldn't be server-side.

## D96: `history` template renders `<ext>.json` sidecars (2026-07-09)
Amended by D100.
- **Decision.** `templates/history/` (no `.py`) is bound via `".*.json": ["history", "tree", "code"]` and appended to `.html` and `.parquet`. It validates each top-level key separately so one corrupt key warns only its section; unknown keys render raw. Bookmark/session entries replay via `window.top.location`; comments are display-only. It never writes the sidecar.
- **Why.** Owner call; all logic in the template, like annotate (D78). Read-only comments because owner rejected synthesizing URLs into annotate. Inline subset validator over a vendored JSON-Schema lib (four known keys). Key generalized to the wildcard after Bugbot flagged the narrower scope.

## D97: Pinned view: menu-bar NSPopover with a WKWebView of one pinned file's `/embed` view (2026-07-10)
Amended by D98.
- **Decision.** With a pin set, the status item toggles an `NSPopover` whose `WKWebView` loads `/embed/<path>`, so any renderable path is pinnable with the full runtime. The webview is lazy and kept alive across open/close. Dragging detaches it into a floating always-on-top window. Single pin in v1, persisted in `pin.json`; AppKit code in `fused_render/menubar_pin.py`.
- **Why.** Owner chose the popover over a standalone floating NSPanel (loses the menu-bar glance) and a webview inside an NSMenu item (menu tracking fights webview events). `/embed` over `/render` because `/render` is HTML-only and pane chrome is already solved.

## D98: Status-item menu removed; the popover with a native header row is the app's single surface (2026-07-10)
Amends D97.
- **Decision.** Any click toggles the popover. A native NSButton header holds Open in Browser, Copy URL, Pin/Change, Unpin, Logs, Quit. The popover opens before the server is ready so Quit is always reachable. The rumps menu is attached only if the popover controller fails to construct (never-unquittable guarantee).
- **Why.** Owner: "not intuitive for the user to right click on an item in the menu bar". A native header keeps Quit working when the server is dead. Rejected a trimmed right-click menu (two surfaces for six actions).

## D99: Runtime coalesces history writes; params apply instantly via a pending overlay (2026-07-10)
Amended by D270.
Amended by D268.
- **Decision.** `fused.params` reads go through `targetSearch()` (pending overlay, else `location.search`), and `replaceState` lands at most every 400 ms with a trailing flush and flush on pagehide. The first-change push stays immediate. All history writes are try/caught. Per D270, the queued item is a key-to-value delta plus its pathname, not a formed URL; the flush merges, and traversal or pathname change discards.
- **Why.** WebKit throws SecurityError past 100 history writes per 30 s; scrubbing a slider in the popover killed the handler. An overlay avoids stale reads freezing charts during debounce; throttling in templates would make every template know. 400 ms keeps ~75 writes/30 s.

## D100: History comment rows deep-link into annotate via an id-only `comment` param (2026-07-10)
Amends D96.
Superseded by D359 (comments log).
- **Decision.** A history comment row opens `_mode=annotate&comment=<id>`; the id is the whole contract and is never cleared. Annotate's boot-time resolver focuses the id if in the live URL store, else does a one-shot sidecar lookup and imports it. Logic stays inside the two templates. Replaces D96's read-only comments.
- **Why.** Owner reversed the read-only call. The earlier rejection was of synthesizing comment URLs; an id-only param seeds nothing but an id (like claude's `session_id`), and the live URL param stays the sole live store. Rejected clearing after use (symmetry with `session_id`) and copying full fields into the URL.

## D81: Listing becomes the `_listing` sentinel mode; universal `/` dir key; `?listing=1` removed (2026-07-09)
Amends D65.
Amends D73.
Amended by D331.
- **Decision.** `KNOWN_SENTINELS` adds `_listing`. A bare `/` key matches any directory at lowest specificity. Built-in registry ships `"/": ["_listing"]` and `".zarr/": ["zarr", "_listing"]`, so every directory has modes and dispatch is uniform. `?listing=1` and "Browse contents" are removed; listing is reached via `_mode=_listing`. Users may drop `_listing`. Per-directory-name binding deferred.
- **Why.** Owner call. Custom directory views were impossible while the listing was a shell fallback outside the mode list. Registry-driven default keeps modes orderable and composable. One mechanism instead of two. Keeps D73's "user can shoot themselves". Accepted break: old `?listing=1` bookmarks (a `.zarr` opens the map).

## D86: Template provenance modeled as an ordered list of Sources (2026-07-09)
- **Decision.** Core/user are generalized into an ordered `Source {id, label, editable, precedence}` list; today `core` (0) and `user` (100). Resolution is unchanged (highest-precedence match wins); sources are a provenance/presentation layer. A third source can be appended later with no UI rework.
- **Why.** So the Templates UI never hardcodes "two sources". Rejected a core-vs-user boolean (retrofitting a list later would touch every surface) and building a third source now (no concrete need).

## D87: Registry PUT and reset operate per key, not whole file (2026-07-09)
- **Decision.** `PUT /api/templates/registry` takes `{key, value}` and read-modify-writes only that key atomically; reset deletes one key the same way. Neither accepts the whole registry.
- **Why.** Unlike bookmarks/prefs (one surface, one shape), the registry is edited row by row; a whole-file PUT from a stale client copy would silently drop a concurrent edit to another key. Per-key RMW closes that window with no server state or locking (SV-1).

## D88: Template internals are edited in the file explorer, not a second editor (2026-07-09)
- **Decision.** The Templates view never edits template file contents and says so; users use the explorer, `code` template and `/api/fs/write`.
- **Why.** The existing editor already handles autosave and save conflicts (D37/D41); an embedded "quick edit" buffer would duplicate it with no added capability.

## D89: Template export zips carry folders only, never registry bindings (2026-07-09)
Amended by D107.
- **Decision.** `GET /api/templates/export` zips selected template folders (core templates too, user shadow wins; names as repeated `names=` params). Import never writes or merges registry entries; imported templates land inert until bound.
- **Why.** A folder is portable; a binding is a local, potentially conflicting choice, and import shouldn't rewrite someone's registry as a side effect. Auto-merging keys would add a second conflict system on top of folder conflicts.

## D90: Two-step staged import with per-item conflict resolution and zip guards (2026-07-09)
- **Decision.** Import unpacks to a staging dir and returns a manifest; commit applies per-item `overwrite|skip|keep-both`. Size/entry-count limits (zip bomb) and absolute/`..`/symlink entries (zip slip) reject the whole upload. `importId` is a random token; staging expires.
- **Why.** Conflicts are only known after inspecting the zip, and the ask was per-conflict resolution, which needs a durable step between upload and commit. A global flag punishes one collision among many. Guards are non-negotiable since the upload is untrusted input reaching the filesystem.

## D91: Row editor exposes the full registry key grammar, including disable (2026-07-09)
- **Decision.** The key builder covers simple, compound, wildcard and directory keys with live preview (server re-validates); "Disable for this type" (writes `null`) is first-class.
- **Why.** These key shapes are already valid and used by the shipped registry; a simple-keys-only UI would make existing states unreachable or un-undoable except by hand-editing JSON.

## D92: Template management is its own route `/view/_templates`, not part of Preferences (2026-07-09)
- **Decision.** A sentinel route with a sidebar button beside the Preferences gear. Once it shipped, the read-only registry glance was removed from Preferences (owner); the registry GET endpoint stays.
- **Why.** The surface (bindings table, editor modal, inventory, import wizard) is far larger than any Preferences section. One home for bindings. A modal would lose URL-addressability, inconsistent with other shell surfaces (D8/D20/D40).

## D94: Templates view tab lives in the URL (`?tab=`), switched via navigateUrl (2026-07-09)
Amends D60.
- **Decision.** The active tab derives from `location.search`; switching calls `navigateUrl` so back/forward moves between tabs.
- **Why.** Owner ask. A raw pushState fires `fused:urlchange`, not the `popstate`/`fused:navigate` the nav epoch listens to, so the view never re-rendered. URL-derived state keeps URL-is-state (D40).

## D95: `"..."` splice token removed; empty list `[]` disables like `null` (2026-07-09)
Amends D60.
- **Decision.** `"..."` is now an ordinary dangling name, dropped with `template_error` and shown as a broken ref. PUT saves dangling names (with an editor warning), rejecting only non-string/empty entries. `[]` disables previews like `null`, with no built-in fallback.
- **Why.** Owner call: the splice hid a binding's real mode list and let typos look intentional; literal names keep the registry WYSIWYG. `[]` used to silently fall through to built-ins. Nothing shipped used the splice.

## D85: Explorer search walks breadth-first, streams NDJSON, scores client-side (2026-07-09)
Amended by D100.
- **Decision.** `/api/fs/walk` uses a BFS generator so every shallower entry emits first; `?stream=1` streams NDJSON batches and stops on disconnect. `.git`/`.venv` are pruned; macOS packages are single leaves. The cap (200k) is a memory valve the UI reports. The shell fetches one hidden-inclusive dataset and gates dot-entries by query intent. Scoring is incremental and throttled client-side.
- **Why.** Depth-first plus a 20k cap let `~/Desktop` starve Movies/Music/Pictures and one `.app` burn 7.5k entries. Full re-scoring per chunk saturated the main thread. Client-side over server-side search: ranking must scan the full corpus anyway, the server is the same machine, and local-tool precedent is in-memory matching. Rejected walk-more-on-scroll and a second hidden-only walk.

## D97: Bookmark names globally unique case-insensitively; duplicates auto-suffix (2nd D97) (2026-07-10)
- **Decision.** All bookmarks share one namespace keyed by the sanitized, lowercased filename stem. `addBookmark`/`renameBookmark` silently suffix collisions (`-1`, `-2`), never reject. Existing duplicates migrate once on `GET /api/bookmarks` (oldest keeps its name), written back only if changed.
- **Why.** Groundwork for `<name>.bookmark` files; filesystems are one-name-one-file and case-insensitive on macOS. One-click capture has no UI moment for a conflict; Finder's "copy 2" is precedent. Migration on GET because every boot hits it; PUT-side validation would reject or silently rewrite last-write-wins PUTs.

## D98: "Save to disk" writes portable `<name>.bookmark` in targets' common ancestor (2nd D98) (2026-07-10)
- **Decision.** Format v1: `{version: 1, name, icon?, kind, path?, search}` with target and `_layout` leaf paths relative to the file's dir, never `..`. The frontend (`bookmarkSaveTarget`) computes the file; `POST /api/bookmarks/export` only validates and writes, overwriting. Not savable without absolute leaf paths or a common root.
- **Why.** Relative paths keep the file portable when moved or synced. The `_layout` parser lives only in the shell codec; a Python copy would drift. Overwrite because unique names make an existing file a stale snapshot of the same bookmark.

## D99: Double-clicking a `.bookmark` opens it via the `_bookmark` sentinel, macOS (2nd D99) (2026-07-10)
- **Decision.** The app registers `.bookmark` as an owned document type (`io.fused.render.bookmark`, not branch-suffixed). Finder opens route to `/view/_bookmark?file=`, which calls read-only `GET /api/bookmark-file` (validates `version == 1`), absolutizes paths client-side and `location.replace()`s. Errors render in place, never redirect.
- **Why.** Same split as D98: only the shell codec parses `_layout`, so no server 302. Doc-type plumbing is py2app/LaunchServices, so macOS only. `replace` so Back never re-enters the redirect.

## D100: Search walk prunes gitignored paths via a `check-ignore` co-process (2nd D100) (2026-07-10)
Amends D85.
- **Decision.** Inside a git repo (or under a standalone `.gitignore`), `_walk_bfs` drops ignored entries without descending, using one long-lived `git check-ignore --stdin` process per repo (LRU-capped, negations honored, chunked writes to avoid deadlock). Any git failure disables pruning for that repo. `WALK_IGNORE_DIRS` shrinks to a universal floor. Walk entries no longer carry dimming; `/api/fs/list` still dims.
- **Why.** Owner: honoring `.gitignore` "makes much more sense than hardcoding"; a hardcoded set can't enumerate every ecosystem's junk. Mirrors VS Code (explorer shows, Quick Open hides). Rejected parsing gitignore in Python (git is the authority), a subprocess per directory, one upfront batch, and client-side filtering (the win is not descending).

## D104: Legacy localStorage bookmark import deleted outright (2026-07-14)
Amends D75.
- **Decision.** The one-time `localStorage["fused.bookmarks"]` import and its helpers are removed; `hydrateBookmarks()` is a plain GET. The server's `exists` flag stays, distinguishing absent/corrupt from valid.
- **Why.** Owner call: every pre-D75 install has long since migrated and no interim version is supported, so the dormant code is dead weight.

## D105: "New template" scaffolds from a starter kit outside `templates/`; Open in Claude (2026-07-14)
Amended by D106.
- **Decision.** `fused_render/template_starter/` ships in the wheel but outside `templates/`, so it never appears in inventory or resolves as a template. `POST /api/templates/new` copies it and appends the name to each chosen extension's current list via D87's per-key RMW, never replacing. `condition.py` is not scaffolded. `open-in-claude` runs `claude` via osascript/Terminal (macOS only).
- **Why.** Owner ask: real authoring flow. Per-key append never clobbers concurrent edits or existing modes. An empty `condition.py` would be a footgun (fails closed). Other platforms return a clear error rather than a broken launch.

## D106: Starter-kit skills are build-time copies of the canonical repo skills (2026-07-14)
Amends D105.
- **Decision.** Scaffolded templates carry `fused-render-authoring` and `fused-render-custom-templates` copied from repo `skills/`, the sole source. The hatchling hook copies them into the gitignored starter at wheel build; editable installs copy from `../skills` at create time; if neither exists, creation proceeds without skills. Starter `CLAUDE.md` just points to them.
- **Why.** Owner ask: single source; the bespoke per-template skill drifted. Build-time copy keeps exported templates self-contained with zero committed duplicates, as D54 does for the shell.

## D107: Export zips carry a `recommendation.json` template-to-keys map (2026-07-15)
Amends D89.
- **Decision.** Export always writes `{"version": 1, "recommendations": {"<template>": [keys]}}`, by reverse lookup over the effective merged registry. Import parses it non-fatally and tags each recommended key `new`, `already-bound` or `disabled`.
- **Why.** Owner ask: an exported template should carry what it was for. Template-to-keys over key-to-list slices because a slice encodes the author's mode ordering and would clobber the importer's. Merged registry reflects what the author actually saw. Still no `registry.json` and nothing auto-merged.

## D108: Import applies accepted recommendations append-only, against final names (2026-07-15)
- **Decision.** Commit takes optional `bindings`, validated before any move (400 leaves the stage). After moves, bindings follow landed names (skips ignored, keep-both renames bind the new name). Appends go at the end; a core-only key gets the full core list plus the name; a user-disabled key re-enables only when explicitly requested (default-off chip with warning).
- **Why.** The importer's mode order is deliberate (D87). Binding unlanded or renamed names creates dangling refs. A shorter shadow would silently remove modes (D105's rule). `null`/`[]` is an explicit user choice (D95). Validate first so imports never half-apply.

## D109: Delete modal: two default-on checkboxes (export first, clean bindings) plus Delete/Cancel (2026-07-15)
- **Decision.** Checkboxes "Export zip before deleting" and "Remove registry bindings for this template", both checked. `cleanRegistry` sweeps only the user registry with exact name matches; a key emptied by the sweep is removed (revert to core), never left as `[]`. A corrupt user registry is refused before deletion.
- **Why.** Owner ask. D93 objected to hidden coupling, not cleanup; a visible default-on checkbox lets the user author both mutations. Leaving `[]` would mean "disable previews" (D95), a stronger action than chosen.

## D110: Archive previews land read-only (0444); mounts carry a persisted `read_only` flag (2026-07-15)
- **Decision.** Zip/tar preview copies are written 0444 via tmp+`os.replace`; deliberate extracts stay writable. Mounts store `read_only`, re-detected non-mutatingly each attach (write-less backends, credential-less S3; inconclusive probes persist nothing), overridable in the create body. `server._writable` folds it in, flipping `stat.writable` and the write 403.
- **Why.** Edits to archive previews silently never reached the archive; under a mount `W_OK` always says writable and failures surface only at async upload. The permission bit reuses the existing read-only contract. Write probes would drop junk into buckets and the VFS cache lies. Re-detect so credential changes converge. VFS `ReadOnly` deferred: per-mount options split the VFS instance.

## D110: `fused-render://open?git=<github URL>` deep links sparse-clone a repo after a confirm page (2026-07-15)
- **Decision.** The link carries the GitHub tree URL verbatim in `git`. macOS URL types and a Windows HKCU protocol class only ferry the raw URL to `GET /clone?src=`; parsing and cloning live in `deeplink.py`. Nothing touches disk until the confirm page's X-Fused-guarded `POST /api/clone`, which runs the user's own git (`--filter=blob:none --sparse`) into `~/Documents/Fused/<subpath basename>`. Re-click = `pull --ff-only`; foreign dirs refused. Single-segment refs only. The page states that confirming is the trust grant (cloned content runs same-origin and can run Python).
- **Why.** Owner asks; action-in-host, payloads-as-params so new kinds add params, not grammar. Trust-on-confirm over sandboxing (owner call). Protocol-only accepted though GitHub READMEs strip custom schemes. Sparse clone over tarballs: re-click needs `.git` and private repos use existing credentials. Nesting over hidden `.repos` + symlinks (Windows). Localhost links rejected: port varies and a cross-origin GET must never mutate disk.

## D111: In-app Fused account at `/view/_account` for login/setup/logout, managed backend only (2026-07-15)
- **Decision.** `/api/account/*` runs `fused cloud login --no-browser` (captures the authorize URL; a loopback-validated return URL brings the browser back), `cloud setup` as one tracked background job, env default/delete and logout (which first kills any in-flight login). AWS provisioning stays in the terminal. The deploy modal's warnings become working buttons.
- **Why.** Owner: "login and setup directly in fused-render, no copying CLI commands out of the app". Mechanics ported from the flow app's proven surface. AWS provisioning is long, credential-heavy and terminal-native. The "no accounts" non-goal is clarified, not reversed: this manages the fused CLI's credentials; fused-render itself has none (D3 stands).

## D112: Account surface shells the fused CLI; fused-render never touches credentials (2026-07-15)
- **Decision.** All account calls go through the CLI subprocess seam (`fusedcli.py`, shared by deploy and account, neither importing `server.py`). Auth/env state lives where the CLI puts it; the app reads presence/status only.
- **Why.** In-process `fused.agent_core` would bind to fused internals and version, can't drive an external `FUSED_RENDER_FUSED_BIN`, couples to keyring behaviour and puts tokens in this process's memory. Cost accepted: no `--json` for login/setup, so the URL is regex-captured and completion polled.

## D113: `runPython` latest-wins cancellation via opt-in `opts.key` (2026-07-16)
Superseded by D114.
- **Decision.** A third `opts` arg: `opts.key` names a channel where a newer call aborts the prior in-flight one; `opts.signal` composes. Superseded calls reject with `AbortError`, which the runtime treats as benign. Local and hosted runtimes match.
- **Why.** Owner ask: slider scrubs fired a request per value, computed stale values and could land out of order. Opt-in because shipped templates fire concurrent same-file calls that must all complete (agent polls, tar/sqlite readers, tile browsers). Never-resolving superseded promises were rejected here (reversed by D114).

## D114: `runPython` cancellation is default, keyed by `.py` path; superseded calls never settle (2026-07-16)
Supersedes D113.
- **Decision.** The channel key defaults to the `.py` path; `opts.key` regroups and `opts.key: null` opts out. A superseded call never settles; an abort from the caller's own `signal` still rejects with `AbortError`. Shipped templates' must-complete calls (writes, polls, worker kickoffs) were given `opts.key: null`. Local and hosted runtimes stay in lockstep.
- **Why.** Owner ask. "Recompute from current params" dominates, so every slider page gets smooth behaviour free. Never-settle because a default rejection would flash stale errors through pages' existing `try/catch`; stranded frames are GC-collectible. Signal aborts reject because that caller asked and expects to observe it.

## D114: `canvas` mode for `canvas.toml`, gated by content sniff and listed first (2nd D114) (2026-07-13)
- **Decision.** `templates/canvas/condition.py` returns True only for basename `canvas.toml` with top-level `type == "canvas"` (basename check first, size guard, fails closed). `".toml": ["canvas", "code", "annotate"]`; the default stays the first unconditional mode (`code`) and canvas joins the switcher when its verdict allows. The reader is a bare `main()` plus `fused.udf(main)` shim.
- **Why.** First conditional template, so it sets precedent. `.toml` is a shared config extension; a compound key doesn't exist (Fused writes literally `canvas.toml`) and a bare binding would hijack every config file. Canvas-first because for a real canvas the viewer is the point. A decorated `main` sandboxes filesystem access, so the shim (las/usd/pdf pattern) is used.

## D115: Sidebar Recents: last 3 opened files with live-updating URLs, stable slots (2026-07-16)
- **Decision.** `shell/recents.py` stores `recents.json` (verbatim URLs, MRU, deduped by path, capped at 20). GET hides missing files without deleting; `POST /api/recents/open` accepts only existing files' `/view/` URLs. A StatView hook records on open and re-records on every param write. Sidebar shows 3 basename rows; the visible order uses session-scoped stable slots, not raw MRU, so rows don't move when updated. Rows are keyed by fs path.
- **Why.** Owner decisions: a recent should reopen where you left it; files only; missing files hidden, never pruned (mount reconnect or undelete restores them); open file included. Stable slots were an owner revision after testing. Server-side dedupe/cap keeps the client dumb. StatView already owns the file gate and urlchange wiring.

## D116: Recent errors for a deployed page via `fused share errors` (2026-07-17)
- **Decision.** Read-only `GET /api/deploy/errors` and `GET /api/deploy/error` shell `fused share errors` through the same seam (D112). A shared `DeploymentErrors` list shows in the Deploy modal and lazily per row in the account Deployments list. Old CLIs get an upgrade hint.
- **Why.** Owner ask. Deployed pages return an opaque `500 {"error","id"}` and only the owner's CLI credentials can read the record, so this closes the debugging loop for hosted pages. Read-only so no X-Fused. Lazy rows avoid one subprocess per mount. Prospective: the pinned wheel predates the verb.

## D116: Bundle prune pass in build_dmg.sh before smoke tests and signing (2nd D116) (2026-07-17)
- **Decision.** After py2app, delete package test dirs, all `__pycache__`, pip/setuptools/wheel/pkg_resources/PyObjCTest, and the framework's developer-only corners (stdlib `test`, idlelib, ensurepip, lib2to3, tkinter, headers). `FUSED_RENDER_SKIP_CODESIGN` skips signing for size-measurement/dev builds.
- **Why.** py2app whole-copies forced packages (deliberate, D33), dragging in ~100 MB of tests and ~160 MB of stale bytecode, none reachable (no tests imported, tkinter unused, no pip by design). Pruning before smoke tests validates the pruned bundle; before codesign keeps the seal valid. Rejected py2app `excludes` (doesn't reach whole-copied packages) and zip-freezing (breaks D33's executor model).

## D117: DMG compression switched from UDZO to ULFO (LZFSE) (2026-07-17)
- **Decision.** dmgbuild uses ULFO.
- **Why.** LZFSE compresses this bundle tighter than zlib and mounts faster; needs macOS 10.11+, below the app's 11.0 minimum. ULMO (lzma) rejected: marginally smaller but much slower to build and mount.

## D118: Strip debug and local symbols from bundled native libs before codesign (2026-07-17)
- **Decision.** `strip -S -x` every bundled .so/.dylib in the prune pass, tolerating non-Mach-O files; smoke tests run after to gate regressions.
- **Why.** Wheels ship unstripped libs (one USD dylib is 67 MB). Global symbols are kept so dlopen and linking are untouched. Must precede signing because stripping rewrites the file.

## D120: Pages declare bundle contents in an embedded `application/fused-bundle` script (2026-07-17)
- **Decision.** One embedded JSON `<script type="application/fused-bundle">` lists `include` globs, expanded within the page dir by `export.plan_export` under the existing safety checks; it is stripped before the `fused.*` scan, unversioned and forward-lenient. Computed `fused.rawUrl("data/" + name)` paths are recognized and resolved by the hosted runtime against bundled keys; locally `/api/fs/raw` resolves relative paths against the page via `base`.
- **Why.** Owner ask: replace hand-kept `RAW_URLS` tables and fake `_bundle*()` functions with a reviewable in-repo declaration. Embedded over a sidecar file because pages are single self-contained HTML (owner call). No version so older exporters tolerate newer pages. `exclude` is warned, not applied: it would publish withheld file names in public source. Server-side `base` reuses `/api/run`'s contract.

## D119: usd-core fetched on demand at first USD conversion, not bundled (2026-07-17)
- **Decision.** usd-core leaves the `[bundled]` extra; `convert_worker.py:_ensure_pxr` downloads the pinned wheel from PyPI, unzips it (no pip) into `~/.fused-render/usd-site/<version>-<cpXY>/`, and prepends it to `sys.path`, reporting progress via the existing progress file.
- **Why.** The packaged app never contained pxr (modulegraph can't trace the runtime import), so USD mesh preview was silently broken; this fixes it and drops 224 MB from dev envs. Same first-use posture as pandoc/typst. `importlib.invalidate_caches()` after unpacking is load-bearing. Accepted: first USD preview needs network. A separate install worker was more moving parts.

## D120: Hosted bundles mirror the page folder; imported modules auto-bundle (2nd D120) (2026-07-17)
- **Decision.** The hosting layer keys bundled files by real page-relative path (no `assets/` prefix), so `open("data.csv")` and `import helpers` work from the project root. `export.py` statically finds first-party `<name>.py` modules imported by entrypoints (transitively) and ships them as `resources`, never web-served. Keys colliding with handler-internal root files are rejected. Relative imports and subpackages are not bundled.
- **Why.** Local/hosted parity: pages run from their real folder locally (PT-3); flattening broke `open()` and `import`. Resources stay off the asset allow-list so auto-discovery can't expose helper source over HTTP. Full `runpy` fidelity deferred as riskier for a rarer case.

## D121: Bookmark folders nest to arbitrary depth (2026-07-20)
Amends D44.
- **Decision.** `BookmarkFolder.children` holds any items, recursively, with no depth cap. All helpers, search, highlight and prune recurse; a folder can never move into itself or its descendants. Drop-into and bookmark-on-bookmark combine work at any depth. Folder-as-tabs uses direct bookmark children only. The server's recursive `_sanitize_tree` keeps valid bookmarks and folders; name uniqueness stays global (D97).
- **Why.** Owner call: a hand-edited nested folder blanked the whole shell. The schema was recursive by design and depth is now wanted. Rejected stripping nested data as corruption and a fixed depth cap. Nested combine was reinstated the same day after owner testing: it is the natural gesture.

## D122: Tile daemons use open CORS gated by a per-daemon access token (2026-07-20)
- **Decision.** The four localhost tile daemons (geotiff, netcdf, map vector, zarr_aoi) send `Access-Control-Allow-Origin: *`. Each mints a random token at startup, stored in its state file and returned by `ensure`; every endpoint except `/ping` requires `?t=<token>` or returns 403. The token rides the query string. Daemons exist to avoid `runPython`'s per-call subprocess cost during pan/zoom.
- **Why.** Opposite of D36: their only client is a cross-port iframe that must read responses, so open CORS is deliberate. Loopback isn't a boundary against a malicious page in the same browser; a random port is obscurity. Token is as private as the filesystem, consistent with D3. Headers rejected because `<img>`/MapLibre can't set them; reflecting the main origin is unnecessary once tokens gate access.

## D125: Fused account becomes a conditional Preferences tab; sidebar footer back to three tiles (2026-07-21)
- **Decision.** The footer drops the account tile (Templates, Mounts, Preferences). The signed-in dot rides the Preferences tile, shown only when Deploy is enabled and logged in. Preferences gains `?tab=account`, rendered only when deploy is enabled (falls back otherwise). `/view/_account` redirects to `/view/_prefs?tab=account`.
- **Why.** Owner ask: the tile read as a separate account concept, but fused-render has none; the only reason for it is opt-in Deploy, so the UI should reflect that dependency. A dot for a feature not enabled would be a mystery. Rejected a popover (every sentinel surface is a bookmarkable route, D80) and deleting `/view/_account` (linked and bookmarked; redirect is free).

## D126: Persistent server-down banner polls the backend and tells the user to reopen the app (2026-07-22)
- **Decision.** `ServerStatusBanner.tsx`, mounted once at the app root, polls `GET /api/config` every 5 s with a timeout and an in-flight guard. It shows after 2 consecutive failures, flips to an auto-dismissing "Reconnected" on success, pauses when hidden and probes immediately on visible/online/focus. Bottom-right. Copy is owner-approved and exact: "fused-render isn't running" / "Reopen the fused-render app, and this page will reconnect on its own."
- **Why.** The backend is a native app, so the only remedy is reopening it. Polling continues while down so the page reconnects on its own as promised. Piggybacking on failing API calls rejected: idle pages make none. Existing Toast/ErrorBanner are view-owned and transient.

## D127: Bookmarks flag missing targets via a `missing` side-channel; Recents keeps hiding them (2026-07-22)
- **Decision.** `GET /api/bookmarks` returns `{exists, bookmarks, missing}`, with ids whose file or directory is confirmed gone, checked concurrently under a 1.5 s budget using new mount-safe `pathops.exists` helpers (fail open). `missing` is never persisted or round-tripped through PUT. The sidebar shows a warning badge and "File not found"; nothing is auto-removed. Refresh also on window focus, in-flight guarded. Recents (D115) unchanged.
- **Why.** Bookmarks had no existence check. Flag, not hide: a bookmark is a curated permanent entry and hiding looks like data loss (Templates' broken-ref precedent, D95). A persisted `exists` field would round-trip and go stale. Raw `os.path.exists` on every poll risks the NFS-mount GETATTR wedge. Recents' hide call was an explicit owner decision and stands.

## D128: Action-only deep link `fused-render://launch` starts the app without opening a tab (2026-07-23)
- **Decision.** `deeplink.is_launch_url` accepts `fused-render://launch` (trailing slash or slashless variants, case-insensitive); any query or extra path makes it not a launch link. macOS drops it after suppressing the home tab; Windows ensures the server and opens no browser. The D126 banner adds a "Start fused-render" link; its copy is unchanged.
- **Why.** Saves the user hunting for the app. No tab because the banner page reconnects itself, so a tab would be a duplicate. Payloads are rejected rather than ignored because grammar strictness can't be added back later (D110 grammar). Only OS protocol registration can start a dead native app.

## D129: Linux "Open with" uses standard MIME types where they exist; custom types only for orphans (2026-07-22)
- **Decision.** `scripts/file_associations.json` gains a nullable `standard_mime` from `winopen._STANDARD_MIME_FOR_TOKEN` (single source for packagers and runtime). Extensions with a reliable shared-mime-info type register under it; only orphans (parquet, pmtiles, 3D models, ambiguous `.ts`…) get `application/x-fused-render-<token>`. No file-type `xdg-mime default` is ever set. Runtime and packaging XML must be byte-identical (tested).
- **Why.** One custom type per extension redefined global identities (a system-wide `.py` hijack) and with a default would steal the user's app. Mirrors macOS "Alternate rank". Uncertain types stay null because a wrong standard type drops the association entirely.

## D130: Linux AppImage self-integrates `.desktop`, MIME and icon at first supervisor start (2026-07-22)
- **Decision.** `supervisor/_linux/integration.py` runs on a daemon thread when `$APPIMAGE` exists, idempotently writing the `.desktop` (`Exec=<$APPIMAGE> %u`), MIME XML (generated at runtime from `fused_render._mime_package`) and icon, then best-effort update tools and `xdg-mime default` for the `fused-render` scheme only. A stamp skips unchanged runs. Dev runs are a no-op; every step is log-and-continue.
- **Why.** Was gate (d): open-with worked only after a third-party AppImage integrator; AppImages have no install step, so that wasn't parity with macOS/Windows. `%u` lets the DE deliver deep links (D110). Off the startup path so shell-outs never delay the server. File types get no default per D129's never-steal rule.

## D131: Linux/Windows desktop state is the flat `~/.fused-render` dotdir, shared with dev/CLI (2026-07-23)
- **Decision.** `supervisor/paths.py` sets state = `~/.fused-render` (with `logs/`, `temp/`) on Linux and Windows, exporting `FUSED_RENDER_HOME` so `home_dir()` matches macOS and the CLI. No `desktop/` namespace anywhere. Cache stays OS-native (XDG cache, `%LOCALAPPDATA%`); Linux runtime stays on `$XDG_RUNTIME_DIR` (tmpfs, 0700). Nothing may purge or reset `paths.state`. No migration.
- **Why.** "All user config in one known place" is the product, and macOS already ships it; the user rejected the earlier `desktop/` subtree version of this decision, since sharing is the intent and only one server runs against the dir. Cache holds disposable GBs that must stay out of backups. Sockets/locks belong on tmpfs. Pre-release, so no migration. Rejected full XDG layout (scatters state, buries mounts).

## D133: Download page adds Windows/Linux; `latest.json` written once by a merge job (2nd D133) (2026-07-24)
- **Decision.** The download page gains Windows and Linux sections. OS jobs only export version/URL outputs after their own upload succeeds; a `publish-download-page` job (runs unless cancelled) merges them into the live `latest.json` and uploads. A non-404 fetch failure aborts rather than treating the manifest as empty. IAM adds scoped GetObject plus prefix-scoped ListBucket so a missing object returns 404, not 403.
- **Why.** The page already promised all three platforms. Three parallel writers would race and drop a platform. Merging protects single-platform reruns from blanking the others. Without ListBucket, first publish would never be allowed.

## D134: Appearance follows the OS with a System/Light/Dark pin; light palettes for shell, tier-1 (2026-07-27)
- **Decision.** `lib/theme.ts` keeps `fused-render:theme` in localStorage (per browser profile, no server store) and writes `data-theme` on `<html>`, applied first by an inline head script. Preferences has an Appearance section. `shell.css` is fully tokenized with a light twin. `runtime.js` themes a view only when its `<html>` has `data-fused-theme`; tier-1 templates opt in, others are classified and left dark. Spec: SPEC §30.
- **Why.** Light-desktop users had no way out. Views read the key themselves so the shell never touches an iframe (D45); no reloads or lost edits. Attribute opt-in because a `<meta>` isn't parsed yet, and user HTML must own its CSS. Inline script avoids a dark flash. One darkened `--accent` serves all roles. Tests enforce tokenization and classification. Rejected server-side settings and overriding templates' own toggles.

## D135: Linux tray glyph tinted from the XDG portal colour scheme, live; white is the fallback (2026-07-27)
- **Decision.** `_linux/tray.py` reads `org.freedesktop.appearance` `color-scheme` before exporting; only an explicit prefer-light (2) gets a near-black glyph, everything else (no preference, errors, no portal) stays white. `SettingChanged` swaps the pixmap and emits SNI `NewIcon` only on change. Not tied to the in-app theme override.
- **Why.** A white glyph was invisible on light panels. Tinting is cosmetic, so it must never block tray registration. The portal is the cross-desktop standard on a D-Bus connection already open. `NewIcon` avoids the icon blinking out. The tray follows the desktop, the app its own setting; conflating them makes the tray unreadable when they disagree. macOS/Windows already correct.

## D136: App call log: one bounded structured record per page API call, written at the middleware (2026-07-25)
Amended by D137.
Amended by D138.
Amended by D139.
Amended by D151.
- **Decision.** `fused_render/calls.py` writes one record per app call using the serve plane's error-record shape widened to successes. The middleware creates it, handlers enrich it, the middleware writes it (one write point, fail-open). Only requests carrying `runtime.js`'s `X-Fused-Page`/`-Target`/`-Call` headers count. Store: append-only JSONL under `~/.fused-render/calls/` via a bounded background writer, with per-record caps, per-page token bucket, and age+size retention. Superseded calls (D114) are counted but excluded from latency percentiles; `page-error` records cover pages that made no call. Read by a `calls` conditional template and a `fused-render calls` CLI. Capture and params on by default.
- **Why.** Owner-directed. Serve shape makes local and deployed numbers comparable. JSONL over sidecars (whole-file RMW is O(n²) and racy at call volume), the app log (disposable prose, D68) and SQLite (adds a concurrency story to an atomic-whole-file repo). Capture on because a diagnostic you must enable first is worthless. Including superseded calls would make a slider scrub report 40 slow calls for one request.

## D137: Call-log fixes: client-reported supersession, entrypoint match, bounded reads, safe trim (2026-07-25)
Amends D136.
Amended by D156.
- **Decision.** Supersession is client-reported: `runtime.js` POSTs abandoned call ids to `/api/calls/event` (batched, `keepalive` fetch, not `sendBeacon`, which can't send `X-Fused`). The `page` filter also matches `entrypoint`. Reads go backwards from the tail, skip files older than the window and stop at the first out-of-window record. Today-dated files are never trimmed; a per-file size roll bounds within-day growth; retention also sweeps on day roll.
- **Why.** `CancelledError` never fires on a fetch abort, so every scrub tick recorded as `ok`; tests only checked the consumer, never the producer. Reads were O(store) (~790x slower). The trim deleted the file the writer had open. Known gaps left: closed tabs record as `ok`, and abandoned subprocesses still run to completion (the runtime's comment claiming otherwise was always false).

## D138: Call-log follow-ups: omit nulls, cache prefs, real `err_id`; no disconnect detection (2026-07-25)
Amends D136.
- **Decision.** Null-valued keys are dropped at write. Prefs are snapshot-cached for 1 s and invalidated on pref writes. Preferences navigates the explorer to the store (reveal kept as a second button). The middleware mints `err_id` and the 500 body echoes it. The per-page bucket map is bounded. Client-disconnect detection is not implemented.
- **Why.** `"error": null` made healthy records render as ERROR in `log_studio`. Per-call prefs reads cost 7% overhead. The explorer is how you reach the `calls` view (owner call). Disconnect detection is infeasible as-is: from a route `BaseHTTPMiddleware` hides `http.disconnect`; from the middleware polling consumes the request body and hangs every POST. It needs a pure-ASGI rewrite of the hottest path, in its own change; a regression test guards the trap.

## D139: Call-log: same-day store files merged by time; oversized-record shrink also prunes nulls (2026-07-25)
Amends D136.
- **Decision.** Each day's files are `heapq.merge`d on `recorded_at` descending (per day, lazily, closed deterministically). Inclusion semantics and the per-file `since` stop are unchanged. The oversized-record `_shrink` result is passed through `_prune` too.
- **Why.** Names order by date only; the pid segment compares lexically, so with two live servers queries returned a stale process's tail and `--follow` stalled. Shrink left explicit nulls, resurrecting the ERROR misread on the records most likely to matter. A comment explaining a bound's shape is a cue to re-audit every place that fact applies.

## D140: Call-log read cursor is scoped to the caller's filters, not the whole store (2026-07-25)
- **Decision.** `query` takes its returned cursor from the first matching record. If nothing newer matched, the caller's cursor comes back unchanged; with no matches at all it is `None` and the CLI omits the cursor line. The walk still stops at the cursor by identity, checked before filters.
- **Why.** The cursor was the store's newest id, so `--follow --page X` woke on other pages' traffic and printed nothing. Returning `None` would read as "start over" and get an unbounded page. Third distinct cause of the "follower reports no activity" symptom: fixing two causes is no evidence the third is absent.

## D141: `--follow` answers at once if newer records exist; unreached cursor not called purged (2026-07-25)
Amended by D143.
- **Decision.** Follow waits only when the caller's cursor is at the tip; otherwise the answer is available now. The seeking walk's `scan_truncated` flag is surfaced, so a deep cursor is reported as "store deeper than this read" rather than "purged, or wrong".
- **Why.** The common agent race (calls land, then follow runs) timed out holding the very records it wanted. Fourth cause of the same symptom; the sweep covered store and read paths but not the wait predicate. Never report absence that wasn't verified.

## D142: Calls gate and size trim order store files by mtime, not name (2026-07-25)
- **Decision.** `condition.py`'s bounded probe reads the MAX_FILES newest files by mtime (for an append-only file, its newest record); the trim's ordering and comment also use mtime.
- **Why.** Names rank only by date, so a few stale same-day pids could fill the probe window and the Calls mode silently never appeared. Third home of the name-order-is-time-order belief D139 fixed. After fixing a wrong belief, grep for the belief, not the bug.

## D143: `--follow`'s early answer is a bounded read for newer matches, not an id comparison (2026-07-25)
Amends D141.
- **Decision.** Follow skips the wait only if a bounded read (~1 ms) finds matching records newer than the cursor. An unfindable cursor is not counted as "already new" and falls through to the wait.
- **Why.** D141's `cursor != baseline` misfired for cursors from a broader read (global cursor then `--follow --page X`), returning "no calls" after 1 s. Absence proves nothing. Test the input space ("where did this cursor come from?"), not just the negative cases you thought of.

## D144: Lost cursor resumes from the baseline; prefs snapshot respects mid-read invalidation (2026-07-25)
- **Decision.** After waiting, an unfindable cursor is replaced by the pre-wait baseline, so the digest covers only what arrived; `cursor_missing` is still reported. `_prefs_snapshot` uses a generation counter so a read overlapping `invalidate_prefs_cache()` returns its value but doesn't cache it.
- **Why.** The ghost id made `query` return the newest page, summarised as new arrivals. The prefs read is outside the lock to avoid serializing every call behind disk I/O, but caching a pre-write snapshot made a capture toggle look ignored for 1 s, breaking invalidate-on-write. When a change makes a path reachable, test that path.

## D145: Lost cursor also reported on timeout; Calls view coalesces a reload that arrives mid-read (2026-07-25)
- **Decision.** `--follow`'s timeout branch reports `cursor_missing`, with `scan_truncated` taken from the probe. The Calls view's `load()` keeps a pending flag and re-runs once in `finally` instead of dropping the request; single-flight holds.
- **Why.** The flag was withheld exactly when it explains an empty result; a flag reported only when it doesn't matter reads as "fine". Dropped reloads rendered old filters under new controls. The fix is tested by extracting the real `load()` from `template.html` and running it under node; a copy would keep passing after a regression.

## D146: Calls gate resolves the store path by the writer's rules, pinned by an equality test (2026-07-25)
Amended by D407.
- **Decision.** `condition.py` (which must work as a standalone copy) mirrors `_branch.sanitize`, `branch_dir` and ref priority (env var wins even when empty, then baked ref) instead of joining raw `FUSED_RENDER_BRANCH`. A table test asserts `condition._store_dir() == calls.store_dir()` across refs.
- **Why.** The raw join was wrong three ways (default-branch opt-out, sanitising, 12-char truncation), so the gate probed an empty dir and Calls mode silently never appeared. `zarr_aoi/tile_server.py` already had the correct duplicate. A duplicate justified by a comment will drift; a test that the two agree is the real fix.

## D147: Call log stores one canonical forward-slashed path form, enforced at the write point (2026-07-25)
- **Decision.** `record()` canonicalizes every path field, and the CLI's path filters do too, through `_view_url_codec.canonical_fs_path` (now also used by `view_url_path`). Only drive-letter paths are converted; on POSIX a backslash is a legal filename character.
- **Why.** On Windows the store held both slash forms, so `calls --page`, the `.py` Calls view and the gate matched nothing. Fixing the writer fixed every reader; patching readers would leave two forms stored. Tests simulate Windows with `ntpath` rather than a platform guard, so coverage runs where developers are.

## D148: Prefs payload reports whether the call store exists; reading never creates it (2026-07-25)
- **Decision.** The prefs payload gains `calls.dir_exists`; "Browse call logs" waits on it and the UI says "no calls recorded yet".
- **Why.** The store is created lazily by its writer, so the button hit a stat error on fresh installs. Creating it on `GET /api/prefs` would make a read provision storage and show an empty store to users who never recorded a call. The log dir is different: logging creates it at startup.

## D149: Call-log prefs report effective state and what forced it, from the writer's own resolvers (2026-07-25)
Amended by D150.
- **Decision.** The payload adds `effective_enabled`/`effective_retention_days` from `calls.enabled()`/`calls.retention_days()`, plus `*_forced_by` with the env value. Controls stay bound to stored prefs (PUT round-trips) but are disabled while forced, with a note naming the variable; dependent selects gate on the effective value. Param mode has no override and deliberately no `forced_by` keys.
- **Why.** Env vars overrode the prefs, so the page showed capture on/90 days while the process ran off/1 day. Calling the writer's resolver instead of re-deriving precedence avoids drift (same principle as the engine block).

## D150: `forced_by` means the env variable is actually in force, not merely set (2026-07-25)
Amends D149.
- **Decision.** `calls.py` owns `retention_days_override()`/`enabled_override()` (value imposed, or None), and the resolvers are built on them. Prefs report `forced_by` only when the override is real. Tests pin `0`, `-5`, `""`, `abc`, `3.5`.
- **Why.** Retention honours only integers, so `=abc` left the writer on the stored pref while the UI locked the control and blamed the variable; the user could fix neither. A presence check was a second copy of the precedence rule. `0` is a real override (pruning off) that a truthiness check would drop.

## D151: Call-log store partitioned per app by the page's containing directory (2026-07-25)
Amends D136.
- **Decision.** Records go to `logs/<slug>-<hash>/`, where `partition_name()` hashes the canonical, case-folded realpath of the page's folder. `query()` still walks merged across partitions (cursor semantics unchanged); only the gate narrows to a partition first, with global fallback. The size cap trims the largest partition first. Renames start a new partition (owner-accepted). No migration.
- **Why.** A flat store let a chatty app slow a quiet app's reads, evict its history and crowd it out of the gate probe. An app is a folder (`.html` + sibling `.py`s), and a template's record about your file lives in the template's partition, so `query()` can't narrow. A composite cursor was rejected: keeping the merged walk preserves five rounds of reviewed cursor semantics. Per-partition quotas waste the cap.

## D152: Worker bootstraps the package onto `sys.path`; allowlist covers both helper copies (2026-07-25)
Amended by D155.
- **Decision.** `_child.py` appends the package's parent dir to `sys.path` (installed packages and the user's dir keep precedence). `INPROCESS_HELPERS` lists both the staged and the bundled copy of each helper; user forks stay on the subprocess path.
- **Why.** The child runs as a script, so `import fused_render` worked only when pip-installed; the calls reader failed outright because, unlike pandas-based helpers, its correctness depended on in-process execution. Fixing only one half would leave forks broken or a silent spawn per poll. The child test strips the parent path to prove the bootstrap.

## D153: log_studio renders structured lines as fields; level facets list only levels present (2026-07-25)
- **Decision.** An expanded row with leading text plus a trailing JSON object renders as fields (nested indented, long/multi-line values as blocks, scalars as filter chips); the text before the JSON is shown as a `(line prefix)` row, never dropped. A per-row Raw JSON toggle shows exact on-disk text. Facets come from one `facetLevels(data, selected)` resolver used by both the list and the click handler; a selected level stays visible even at zero.
- **Why.** Owner reports: JSON logs (including call records) were unreadable as one escaped string, and seven zero-count levels cluttered INFO-only logs. Hiding a selected zero-count chip leaves an invisible, uncleared filter. Filtering only the display made the handler disagree with the list. Nothing may be dropped to make a line pretty. Log content is untrusted, so values are escaped.

## D154: log_studio drops its theme button and becomes a tier-1 themed view (2026-07-25)
- **Decision.** The private resolver and toggle are removed; log_studio uses the standard `data-fused-theme` opt-in so `runtime.js` applies the theme. All its colours (including six level accents) gain light values and literals are tokenized; charts redraw on `data-theme` changes. Rule (AP-11): a view either opts in or owns its appearance, never both. `excel`/`tableau` keep their own buttons since they never opted in.
- **Why.** It opened white in a dark app; the private resolver then silently broke the toggle, because `fused.params` writes to the shell URL (D46). An in-view switch on top of a pushed theme is overwritten by the next storage/OS event. The app already has an Appearance setting. Making a path the default turns latent defects (missing light tokens) live; the tier-1 palette test catches them.

## D155: Fix at the rule: global `[hidden]`, named raw node, distinct 403s, PYTHONPATH appends (2026-07-25)
Amends D152.
- **Decision.** log_studio's raw text is addressed by `.detail-raw`, not position, and one global `[hidden] { display: none !important }` replaces one-off fixes. `enrich_write` flags an X-Fused refusal as `unauthorized`, separate from `readonly`, by re-asking `_require_fused`. `calls_dir` is canonicalized. `_child_env` appends the package parent to PYTHONPATH instead of prepending.
- **Why.** Any class rule setting `display` beats the UA's `[hidden]`, a trap already patched once locally and still live elsewhere. Prepending put site-packages ahead of the caller's PYTHONPATH, reversing the override it exists for; the entry only needs to be reachable, not first. A bug report names an instance; the fix belongs at the rule.

## D156: Supersession mark rides the next request (`X-Fused-Supersedes`); exact bootstrap check (2026-07-25)
Amends D137.
- **Decision.** Abandoned call ids are taken (not copied) into an `X-Fused-Supersedes` header on the next request on that channel, which leaves in the same task as the abort; the `/api/calls/event` POST remains only as the `pagehide` backstop. The worker's ImportError diagnostic fires only when `e.name == "fused_render"`.
- **Why.** The deferred POST landed ~19 ms after the abort, so fast (in-process) superseded calls were written `ok` and polluted percentiles. The comment claiming the report "reliably lands first" was never measured; across a network boundary, measure. Not a hard guarantee, but server-side buffering would delay every record. A missing submodule reports its full dotted name, so exact match is precisely right.

## D157: `claude`, `history`, `annotate`, `zip` become tier-1 themed; zip's bar moves to bottom (2026-07-25)
- **Decision.** Each opts in with `data-fused-theme="shell"`, a dark palette equal value-for-value to its previous look, and a light twin. `claude` moves off the light-by-design list; its brand orange gets a darker light-mode value for text contrast. `annotate`'s Highlight API tints are read via `getComputedStyle` and refreshed by one page-lifetime `MutationObserver`. `zip`'s breadcrumb/Extract bar becomes a footer so Extract stays fixed.
- **Why.** `claude` was misclassified as light-by-design while rendering dark; the exhaustiveness test proves every template is classified, not that the classification is true. A token-less view is the most expensive retheme because every literal needs a name and role, and non-CSS colours escape palette tests. These are plain DOM chrome; canvas/map views stay deferred.

## D158: `csv` template deleted; `.csv`/`.tsv` default to `duckdb`, `excel`/`code` alternates (2026-07-25)
- **Decision.** The pandas-backed `csv/` folder, its in-process allowlist entry and registry modes are removed. A user registry still naming `csv` resolves as a dangling ref, not an error. Historical D59/D72 mentions are left alone.
- **Why.** `duckdb` was already first on both keys, so `csv` was reached only by deliberate switching; a mode never first in any list has stopped earning its maintenance. Accepted loss: without duckdb, `.csv` falls to `excel`, then `code`; duckdb ships in the bundled extra.

## D159: `fused.ai` runs the `claude` CLI directly instead of a local OpenAI-compatible proxy (2026-07-25)
Amended by D168.
- **Decision.** `/api/ai` runs `claude -p --output-format json` one-shot with tools, settings and session persistence disabled; prompt via stdin, system prompt via a temp `--system-prompt-file`; no user-controlled string enters argv; model ids charset-validated. Binary from PATH or `FUSED_RENDER_CLAUDE_BIN`; `ai_base_url` and `FUSED_RENDER_AI_BASE_URL` removed. Wire contract unchanged; new `"timeout"` error. Model echo reports the full id that ran.
- **Why.** The proxy required running a separate service; users already have Claude Code installed and logged in, so the CLI is both credential and runtime. argv has a size cap, and cmd.exe re-parses argv behind Windows `.cmd` shims and can't be escaped reliably (and drops separate empty args). Still local-only (RH-11). Rejected keeping both backends and calling the Anthropic API directly (key management).

## D153: Markdown v2: one Obsidian-style template for notes, wikilinks, backlinks, graph (2nd D153) (2026-07-28)
- **Decision.** `templates/markdown/graph.py` is the single data module (parse, resolve, index, assemble) read by the note view, its local graph panel and a new folder-level `graph` mode (a CT-12 conditional peer on the universal `/` key). The editor is the vendored CM6 bundle with `@codemirror/lang-markdown`. Read/write behaviour is copied from Obsidian. Spec: SPEC §32.
- **Why.** Obsidian parity is reachable because its editor is CM6 with Live Preview as decorations, a mechanism already vendored. One module so surfaces can't disagree about what a link is. Wikilinks tokenized inside the parser rather than a pre-pass, which would duplicate code-masking rules in JS. Rejected teaching `code` markdown (it stays the plain-text escape hatch) and a separate `notes` template.

## D154: Link index stores raw targets, resolves at assembly; ambiguous = ghost (2nd D154) (2026-07-28)
- **Decision.** `parse_note` stores targets as authored; `resolve_link` resolves against current files shortest-first (sibling, vault root, path suffix, basename; case-insensitive, extension optional). Two same-basename notes with no disambiguating path resolve to nothing (ghost node, dashed link). Backlinks are recomputed, never a stored reverse index. The `[[` popup picks the shortest form that `resolve_link` itself maps back to the note.
- **Why.** Cached resolved edges go wrong on rename. Ghosts over Obsidian's nearest-file tie-break: picking one asserts an edge the author never wrote. Deriving the popup's form from the resolver means one rule, not two that drift (D146/D147 lesson).

## D155: Obsidian's save model adopted, deviating only on conflicts; no stat polling (2nd D155) (2026-07-28)
- **Decision.** No save button, dirty indicator or prompt: 2 s idle autosave plus flushes on blur, tab switch, pagehide and view-initiated navigation (`__fusedFlushEdits`); saves are single-flight. A clean buffer silently reloads on external change; a dirty one with a moved `mtime` gets a reload-or-keep banner and autosave suspends. External changes are detected on focus/visibility and via the `expectedMtime` lock, not polling. Read-only comes from `stat.writable`.
- **Why.** No save ceremony is the behaviour being copied. Obsidian assumes a single writer; fused-render sits on shared and mount paths, so last-write-wins would eat edits. Polling `stat` caused the mount stat-storm incident, and templates must stay mount-agnostic. `os.access` lies on rclone cache mounts.

## D157: Graph canvas extracted to `templates/shared/`; unbuilt features listed (2nd D157) (2026-07-28)
Superseded by D158.
- **Decision.** `templates/shared/graph-canvas.js` (a hand-rolled spring layout on Canvas 2D, colours read from CSS properties at draw time) is shared by the note panel and folder `graph` mode. Unbuilt items are named in MD-18a (frontmatter table, embeds, image paste, tuning file, gitignore-aware walk, watch subscription). Live Preview was deferred with `view=live` aliased to Source; D158 superseded that clause.
- **Why.** Extracting at the second use prevents yet another inline copy (the duplicated shell-navigation helper is flagged as a follow-up, not extended). Degrading `view=live` keeps saved URLs working without a button that lies. An omission written down is a decision; an unwritten one reads as an oversight.

## D158: Markdown is one Live Preview surface; `code` untouched; tested by running (2nd D158) (2026-07-28)
Supersedes D157.
- **Decision.** `marked`, reading/source modes, the `view` param and the toolbar are removed; one CM6 decoration set reveals raw source on lines the selection touches. A small toggle opens a sidebar with backlinks and graph. `code` stays registered for `.md` with its own save model. `live-preview-probe.mjs` runs the real decoration builder against the real grammar in tests (skipped when vendor modules are absent).
- **Why.** Obsidian's two modes share one editor instance; here a mode is a template swap, so splitting costs more and buys less, and read-only files get a reading view free as decorations over a locked buffer. Owner asked for `code` untouched; two save models accepted and documented. Running the builder caught grammar surprises (frontmatter as rule+heading, wikilink brackets as `Link`) that source assertions couldn't.

## D159: Markdown follow-ups: StateField, vault-marker scan root, unknown vs missing (2nd D159) (2026-07-28)
- **Decision.** Decorations are a `StateField` walking the whole document, rebuilt when the syntax tree advances. The scan root climbs up to 8 levels to the nearest `.obsidian/`, `.fused-graph.json` or `.git`, probe-only, never entering a mount. `resolved === null` means unknown: wikilinks inert, sidebar explains. A read-only mode via the `edit` param uses CM facets. Graph layout fits the canvas. Palettes use Obsidian's neutrals with fused's accent; `oneDark` kept only for fenced code.
- **Why.** CM forbids line-break-spanning replacements from plugins, so tables threw and blanked the page. Using only the note's folder made links ghosts (owner complaint); probes are constant-time, listings aren't. A ghost or empty backlinks would falsely assert absence when nobody looked. D158's mode split stays removed. `oneDark` caused the ugly dark theme; owner rejected Obsidian's violet accent.

## D161: Chat window is the permission prompt via --permission-prompt-tool MCP server; acceptEdits dropped (2026-07-28)
Superseded by D247 (in part: the disallowed-tools list).
Superseded by D248 (in part).
- **Decision.** Claude spawns with `--permission-prompt-tool` pointing at a shipped stdlib MCP server (`permission_server.py`) that parks each request as a file until the page's card answers. Ids are ours; verdicts are an `O_EXCL` one-way latch; anything but `allow` fails closed. Cards show the full input untruncated, plus every unrendered key. Whole-tool "allow in this reply" only for file tools, enforced in `agent.py` too. A `permission` URL picker maps to ask / `acceptEdits` / `auto`, never `bypassPermissions`; unknown → strictest. Run tree is 0700/0600 under a per-uid root refusing foreign-owned dirs.
- **Why.** Headless claude silently refused un-allowed tools; `acceptEdits` never fixed that, it only widened the silent yes to file edits anywhere on disk. MCP over SDK `canUseTool`, which needs a live stdin pipe for detached fresh-process runs. In a security prompt, truncation is the attack: an injected payload hides behind the cut. A bare-tool Bash grant means "stop asking", too coarse for a button. A view is the wrong sole home for a security rule. Transcripts were world-readable in temp.

## D162: Markdown graph drops its per-note size cap; a note is named by its file, not title/H1 (2026-07-28)
- **Decision.** `MAX_NOTE_BYTES` and `skipped_large` are removed; the walk is bounded by count (`MAX_ENTRIES`), not size. Every node title is the filename without directory or extension, never a frontmatter `title:` or leading `# H1`.
- **Why.** A skipped large note was in neither index, so links to it drew ghosts claiming an existing note did not exist (e.g. `DECISIONS.md`). Big notes are exactly what people backlink into, and the read cost is cached. Any higher ceiling just moves the ghost. Naming by file is the owner's call and Obsidian's rule: the label must be the string you search, rename or type in `[[…]]`; H1-derived labels were useless fragments.

## D163: Link graph is laid out in bands by folder, wrapped to the surface (2026-07-28)
Superseded by D164 (spring simulation).
- **Decision.** Graph nodes carry their folder (`dir`); the canvas draws one band per folder (ordered by depth, then name, with trailing unresolved/tags bands) that wraps into lanes to fit the surface, with band names in a left gutter. Only the horizontal axis was simulated.
- **Why.** Owner: the graph "is not helpful"; what's wanted is which layer/folder linking files are in. A free layout spends two axes on nothing nameable. Rejected: fixed band pitch (too tall for 14 folders), colouring by folder (needs a legend; owner asked for position), edge bundling (a near-complete graph's honest content is a faint texture).

## D164: Graph positions are assigned, not simulated; backlinks group by linking note (2026-07-28)
Supersedes D163 (spring simulation).
- **Decision.** A deterministic `layout()` orders nodes within each band by neighbour barycenter and spaces them in measured label slots, so labels cannot overlap by construction; edges are curves; a per-frame declutter drops colliding labels (hover restores). Backlinks list one row per linking note with `×N`.
- **Why.** After D163, labels overprinted and edges fused into a rope: in a hub-shaped graph the cross-band column pulls beat the in-lane springs, and no tuning fixes opposing forces. Declutter was the owner's suggestion. Rejected: one node per row (reads as a file tree, "it looks bad"); keeping the sim and hiding labels (rope remains); edge bundling.

## D165: Tag concept removed from the markdown template, for now (2026-07-28)
- **Decision.** Tags are removed from every layer at once (parser, payloads, graph nodes, sidebar, decorations, autocomplete, canvas band), along with the frontmatter YAML subset. `.fused-graph.json` is dropped from `VAULT_MARKERS`. Band lane count is capped at the band's node count.
- **Why.** Owner: "remove the tag concept for now." In code-adjacent vaults the hashtag rule fired on prose and code fragments, producing noise nodes; folder bands already give the grouping. Filtering heuristics guess at intent, which MD-3 avoids. "For now" is literal: one revertable commit; tags may return behind explicit frontmatter parsing. `.fused-graph.json` was a marker nobody could place.

## D166: Templates learn their environment from exported env vars, never by importing fused_render (2026-07-29)
- **Decision.** The server exports `FUSED_RENDER_HOME_DIR` (branch-resolved), `FUSED_RENDER_MOUNTS_DIR`, `FUSED_RENDER_ORIGIN` and `FUSED_RENDER_RO_MOUNTS`; `templates/shared/appenv.py` is the single stdlib reader, resolving per call. The worker's `PYTHONPATH` injection is removed. Missing origin raises instead of falling back to `branch_port()`. Fail-closed fallbacks stay and are tested.
- **Why.** Guarded `try: from fused_render` imports only worked because of the injection; the fused backend strips `PYTHONPATH`, so under it every fallback fired silently (read-only mounts looked writable, wrong port). Env vars cross that boundary intact. Env over per-request params: consumers are deep and the state is global. `appenv` gets derived answers, so mount policy stays in `shell/mounts.py`; a template may ask a fact, never branch on how mounts work. Rejected: keeping the injection (preserves engine divergence), a `fused_render`-lite shim.

## D168: fused.ai prewarms the claude CLI and streams NDJSON to the page (2026-07-29)
Amends D159.
Amended by D169.
- **Decision.** The CLI runs in stream-json mode so one process can be spawned before the prompt exists; a one-slot warm pool keyed by spawn config holds it, each process serves exactly one prompt then is reaped. `{"stream": true}` on `/api/ai` returns `text/x-ndjson` chunks closed by a `done` frame; `fused.ai` gains `opts.onChunk`. Non-streaming responses are unchanged.
- **Why.** CLI startup costs ~1.5–2.5 s per call, dominating small calls. Multi-turn reuse was rejected because context accumulates across messages in one process, leaking one page's prompt into another's. Streaming cuts time-to-first-token. Rejected: multi-process pool, per-message reset (no flag), keeping the old json path alongside.

## D169: The fused.ai warm pool becomes one persistent claude process, reset per request (2026-07-29)
Amends D168.
- **Decision.** All `/api/ai` calls serialize through one long-lived `_AiSession`. Per request: `/clear` (carries D159's isolation), `set_model` with model and `system_prompt` sent unconditionally, then thinking: low/absent effort sends `set_max_thinking_tokens 0`; higher sends null then `apply_flag_settings effortLevel`. `max_tokens`/`opts.maxTokens` and the env token overrides are removed. A control error discards the instance and retries once on a fresh spawn.
- **Why.** The one-slot pool still paid ~2 s spawn on every config change; reset makes every call warm (~0.7 s) with flat memory. Haiku ignores `effortLevel` and thinks by default, so `low` must be the clamp (and matches the old behaviour). The clamp persists across `/clear`, so it's reset each time. Accepted: serialized concurrency, reliance on the undocumented `system_prompt` field (bounded by one retry). Rejected: config tracking to skip `set_model`, `--resume` juggling, unawaited control writes.

## D167: Param binding has one implementation: build_code embeds _binding.py's own source (2026-07-29)
- **Decision.** `engine.build_code` reads `_binding.py` via `importlib.resources` and execs it into a private namespace named `"__main__"` inside the generated wrapper; `bind_params` resolves string annotations (`eval_str`). Parity tests run one coercion table through both engines.
- **Why.** The fused child cannot import `fused_render`, and the hand-written copy had drifted (string annotations bound differently; `TypeError` vs `ParamError` gave two `error.type` values). Private namespace because template globals could collide; `"__main__"` so tracebacks end `ParamError: …`. Rejected: hand-syncing a copy, installing the package into user-code venvs.

## D170: DEFAULT_REQUIREMENTS is not a mirror of [bundled]; a test states the relationship (2026-07-29)
Superseded by D172.
- **Decision.** The false "mirrors `[bundled]`" comment was replaced by a test pinning the deltas and deriving entrypoints from source; the usd header's TOML was fixed (notes go below the block). D172 deleted the baseline but kept both derivations.
- **Why.** The comment was wrong for ten distributions and could not fail. A header on a non-entrypoint file is never read, and only a derivation from source can say which files are entrypoints.

## D171: CI gets one fused-engine job on 3.11 that proves engine tests ran, not skipped (2026-07-29)
- **Decision.** A dedicated job installs `[fused]` on 3.11; `FUSED_RENDER_REQUIRE_FUSED_ENGINE=1` makes availability an assertion and the job fails on any skip in the engine tests. Real-backend venv creation is serialized across xdist workers with an O_EXCL lock (`warm_fused_backend_venv`).
- **Why.** The future default engine had zero coverage: every engine test skipped while CI went green. Separate job because the 3.10–3.13 matrix must keep exercising the built-in engine and the extra installs nothing on 3.10. "Installs and skips everything" is worse than no job.

## D172: Header-less scripts run on the app's own interpreter; a header is the complete dependency list (2026-07-29)
Supersedes D170.
Superseded by D230 (in part).
- **Decision.** No PEP 723 header means the app's verified interpreter and no venv; a header means a venv with exactly what it declares. `DEFAULT_REQUIREMENTS` is deleted. The interpreter is proven by a 5 s probe matching `sys.prefix`; non-python-shaped executables are rejected without spawning. Tests require headers to be necessary and complete. (D230 moved the declaration to the folder's `pyproject.toml`; no-baseline stands.)
- **Why.** The baseline made the packaged app download from PyPI what it already ships, and hid incomplete headers. `_execute_sync` spawns the interpreter verbatim with no fallback, so it must be verified, never assumed. Spawning a py2app stub could launch a second app. Rejected: keeping the baseline for header scripts, `--system-site-packages`.

## D173: Header scripts needing a download get a visible, cancellable install with verbatim errors (2026-07-29)
Superseded by D230 (in part).
- **Decision.** `/api/run` pre-flights `needs_install`; `/api/env/install|progress|cancel` drive a detached worker (the docs `install_worker` pattern) and runtime.js shows a loader and retries once. Venv key comes from `fused`'s own functions; requirements are re-derived from disk; cancel signals the process group only if the pid leads its own group. uv's errors reach the page verbatim; progress is four coarse stages. Scope was per-file (D230 re-keys to the project folder).
- **Why.** The ~30 s run budget either timed out or buried uv's complaint in a traceback. A locally re-derived key would silently diverge upstream (permanent double download); a stale pid in the server's group killed a pytest session. Rejected: streaming pip output (needs `fused` change), generic "install failed", longer request-path timeout.

## D174: A header only on a file run_python is handed; never on a daemon launcher with its own venv (2026-07-29)
Superseded by D230 (in part).
Amended by D182.
- **Decision.** geotiff and zarr_aoi tile servers lose their headers; their `DAEMON_DEPS`/`DAEMON_VENV` is the real declaration. A header is allowed only on a file a non-.py file in its folder names (sibling imports don't count). After D230 no file carries a header; the daemon-venv half is unchanged.
- **Why.** The run_python entry (`main("ensure")`) is stdlib-only, so the header built a useless venv the loader made visibly wait for; the built-in executor ignores PEP 723, which is why daemons own venvs. Inert headers on non-entrypoints recurred. The accepted DMG regression (no uv) was later fixed by D182 putting bundled uv on PATH.

## D175: Header-less scripts get a PYTHONHOME wrapper when needed, else a loud error — never an empty venv (2026-07-29)
- **Decision.** If no interpreter verifies, `/api/run` returns `InterpreterUnavailable` naming `FUSED_RENDER_APP_PYTHON` and runs nothing. On POSIX with a usable PYTHONHOME, a generated 0700 bash wrapper exports it, unsets PYTHONPATH and `exec -a`s the real python; it is probed like any candidate. The venv rung is deleted.
- **Why.** D172's fallback built a bare venv, yielding a misleading `ModuleNotFoundError: numpy`. On the macOS DMG `python_compute` strips PYTHONHOME so the probe sees the build machine's prefix; the bundle has no `venv` module, so a venv rescue is impossible. `exec -a` makes daemon re-spawns re-enter the wrapper. `PYTHONEXECUTABLE` rejected: inherited by every descendant, it hijacked an unrelated venv's `sys.executable`.

## D176: The macOS bundle ships all of [bundled], and its package list is derived (2026-07-29)
- **Decision.** `setup_py2app.py` derives its force-list from installed distribution metadata; the DMG ships every `[bundled]` distribution (owner chose completeness over ~85 MB). `BUNDLED_EXCLUDED` is empty (the `drain3` holdout was reverted) but kept, requiring any exclusion to state a measured cost. uv is bundled and a build-host requirement; `google/` is staged after py2app.
- **Why.** py2app copies only what is named, so eight `[bundled]` packages were missing on macOS alone (slides told DMG users to `pip install`). The bundle has no `venv`/`pip`, so uv builds venvs. `google` is a namespace package py2app cannot resolve. The drain3 holdout to exercise the loader was pointless: four other templates already force installs. Size-based splitting is superseded and must not return.

## D177: A hand-maintained mirror list will diverge: derive it or make divergence a test failure (2026-07-29)
- **Decision.** Standing rule, in preference order: derive the second list; else generate, commit and diff it in a test; else reduce it to deltas a test requires to be justified. A decision row describing a mechanism should name the check that enforces it.
- **Why.** It happened silently repeatedly: `DEFAULT_REQUIREMENTS` (D170), never-read headers (D174), py2app's package list (D176), a `tomllib` comment promising 3.10 support it didn't deliver, and D29 describing python-build-standalone when the build requires a framework python. Comments cannot fail. A deliberate omission not written down is indistinguishable from a bug.

## D178: server.py is split into the fused_render/server/ package with routers/ and real APIRouters (2026-07-29)
- **Decision.** The 4900-line `server.py` becomes `fused_render/server/`, one module per concern plus `routers/` for route-wiring-only modules; `server/app.py` holds only `create_app()`. `server/__init__.py` re-exports `create_app`/`set_server_origin_env`/`export_app_env`. Mutable module globals are read module-qualified (`mount._STAT_CACHE_GEN`), never imported by name.
- **Why.** One file mixed every concern. A flat `_server_*.py` naming scheme was rejected as a prefix standing in for a package. An imported int global freezes at its import value (`global` rebinding only updates the defining module), which silently broke the stat-cache race guard. Rejected: re-export shims for old `server.X` call sites, which would reintroduce that bug for every moved global; tests were retargeted instead.

## D179: The @fused.udf shim is inert locally but load-bearing once deployed; 31 main() files lack it (2026-07-29)
- **Decision.** Recorded, not fixed. Locally the engine always uses its bare-`main()` bridge, so shims do nothing; the hosted runner resolves only `_registered_udfs` or `result` with no bare-main fallback, so a deployed template without the shim returns null. Shims must not be deleted as dead code. Owed follow-up: derive "is a `runPython` target" (as `export.py` does), then either shim every target or add a bare-main fallback to the hosted runner (the real fix).
- **Why.** It was previously documented backwards as deletable. Nothing enforces either side: a hand-applied convention across 53 files can't distinguish deliberate omissions from broken deploys (a D177 instance). An entrypoint change does not belong in a packaging diff.

## D180: One function answers "is this install in flight": progress() treats a claim with no record as starting (2026-07-30)
- **Decision.** `envinstall.progress()` reports a claim without a record as a starting install within `_claim_within_grace()`, and as done-with-error ("the installer never started") past it. `start()`'s join branch returns `progress(key)`; the synthetic record is deleted. Stale-claim takeover and `cancel()` read the record-only view (`_recorded_progress`).
- **Why.** `_claim` precedes `_spawn`, so "claim, no record" is normal during spawn; `progress()` returned null and runtime.js treats null as fatal ("installer left no progress record"). Concurrent warmup+import made the race routine. A fallback in one response body doesn't protect the next request. Takeover must not see the claim-derived record, or a claim becomes its own alibi and a crash wedges the key forever. Templates' concurrency is legitimate; the server must tolerate it.

## D181: Install loader orderings are enforced by the OS, and a reaped pid must be one we spawned (2026-07-30)
- **Decision.** The pre-flight `is_installed` check sits inside `run_python`'s error guard. The parent's spawn record is an `O_CREAT|O_EXCL` create so the worker's write always wins; a new claim unlinks the previous attempt's record. `_pid_alive` reaps only pids in the in-process `_SPAWNED` set. runtime.js surfaces a cancel the server couldn't honour and never runs the script after Cancel.
- **Why.** Each was true only by luck: an unguarded `RuntimeError` reached the user as `undefined`; the parent could overwrite the worker's `done`; a recycled pid could reap another server child, whose later `wait()` then reports exit 0. In-process set because "our child" is exact and ends with the process; a persisted owner pid would need boot identity. A successful run is the one outcome Cancel must never produce. Rejected: a cross-process cancel marker.

## D182: The bundled uv goes on the server's PATH; templates never branch on how the app was installed (2026-07-30)
Amends D174.
- **Decision.** `export_app_env()` prepends the bundled uv's directory (resolved by `envinstall.uv_bin()`) to the server's PATH, so every template's `shutil.which("uv")` finds it with no template edit. No uv anywhere stays a non-error.
- **Why.** On the DMG, uv at `Contents/Resources/bin` was on no PATH, so five templates' daemons silently degraded (geotiff lost LZW/JPEG, every remote zarr store failed) once D174 dropped the headers that incidentally supplied deps. Templates may not branch on their host (D166), so the fix belongs in the server. It matches the Linux/Windows supervisors' existing PATH prepend rather than adding a pattern.

## D183: A failure-reporting step must survive the failure; nothing re-resolves the payload after it is resolved (2026-07-30)
- **Decision.** In `build_dmg.sh`, diagnostic captures use `VAR="$(cmd 2>&1 || true)"` so the captured output is printed; pytest installs into the shipped build venv with `--no-deps` (plus `iniconfig`) so it can't repin payload packages. The fused-engine CI job installs node, derived from the policed test files.
- **Why.** Under `set -euo pipefail` an assignment aborts on failure, discarding the very traceback the step exists to show. The build venv is the shipped payload, so test tooling's constraints could silently repin `pluggy`/`packaging`. The zero-skip gate's premise held only while `ubuntu-latest` happened to ship node.

## D184: Apps live at <fused_dir>/<tag>/<name>/; a tag is just a folder, with no registry (2026-07-30)
- **Decision.** `api_apps()` scans two levels: each non-hidden top-level folder is a tag, each folder inside it an app. New apps go to `local/<name>/`, seeded examples to `examples/<name>/` (staged as one hidden `.examples.partial`, published with one rename). No migration of pre-existing flat workspaces.
- **Why.** The flat layout couldn't distinguish new apps, seeded examples, git clones and other folders. Owner: "any subfolder is a tag", so a new category is a `makedirs`, never a code change. Single staging dir keeps a crash from leaving a non-hidden `examples/` that would wedge the empty-dir seeding gate. Not migrating was the owner's explicit call; old flat folders stay browsable.

## D185: Scaffolded apps/templates carry no .claude/; canonical skills sync to the user-level skills dir (2026-07-30)
Superseded by D216 (in part).
Superseded by D492.
- **Decision.** `sync_user_skills()` copies the three canonical skills into `<CLAUDE_CONFIG_DIR or ~/.claude>/skills/` at server startup event and at app/template scaffold, overwriting only dirs marked `.managed-by-fused-render`; best-effort, never breaks startup. Source: repo `skills/` else packaged `fused_render/skills/`. Skills are copied there and nowhere else. (D216: spawned sessions now get them via `--plugin-dir`.)
- **Why.** Owner: a scaffolded app should be pure content. Rejected: a `CLAUDE.md` fetching skills from GitHub (breaks offline, version skew with the installed runtime, normalises following remote instructions). Marker ownership protects user skills and fixes stale per-app copies. Accepted trade: exported folders no longer carry their own guidance.

## D184: Quit is an ordered off-main-thread teardown under a derived deadline, entered through one function (2026-07-30)
- **Decision.** Every quit surface (tray, popover, Dock/⌘Q/logout via `applicationShouldTerminate_` → `NSTerminateLater`, readiness-failure abort) funnels through locked, idempotent `begin_quit`. `quit_teardown` runs off the main thread in order: drain server → close the duckdb HTTP stash (latched, never restashed) → unmount via `detach_mount(force=True)` plus a kernel-checked rung → reap rcd. A watchdog terminates at a deadline derived from the steps' budgets. The process that mounts must unmount; an attach racing quit declines or detaches what it created.
- **Why.** Tray quit beachballed ~13 s, killed rcd under live kernel NFS mounts ("disks not ejected"), and SIGABRTed: `terminate:` runs C `exit()` without the GIL, so the stashed `DuckDBPyConnection` destructor hit `Py_FatalError`. Dock Quit/⌘Q bypassed teardown entirely. A hand-picked 15 s deadline skipped SIGKILL escalation. `applicationWillTerminate:` rejected: synchronous, reinstates the beachball.

## D185: Annotate uses line-number anchors only when a lineNumbers gutter is actually laid out (2026-07-30)
- **Decision.** The CodeMirror line-anchor strategy is chosen only when `.cm-lineNumbers` has a non-zero height; gutterless editors (the markdown notes view) use element-path/quote anchors, with quote containers hoisted to `.cm-content`.
- **Why.** The notes view is CodeMirror with a CSS-hidden gutter, so annotate took the line path, found no lines, and swallowed every gesture after `preventDefault()`. `.cm-line` divs remount on scroll, so paths drift. Rejected: a hidden gutter in the markdown view (annotation-aware code in a view, which D78 removed; `display:none` fails the height filter anyway); `posAtCoords` (annotate deliberately can't reach the `EditorView`), kept as follow-up.

## D187: Graph band names and their gutter appear only when there is more than one band (2026-07-30)
- **Decision.** Band names, fills and the reserved gutter share one `> 1` condition; a single band gets the full width.
- **Why.** Reverses the earlier choice to always label. With one band the vertical axis distinguishes nothing, the breadcrumb already names the folder, and the gutter cost up to 92 px of a 320 px sidebar.

## D188: `](…)` path completion uses the existing candidates payload; targets are percent-encoded (2026-07-30)
Amended by D191.
- **Decision.** Markdown-link path completion is client-side over the `assets` list `_candidates_payload` already returned, with no new Python action. Targets are relative to the open note's folder (`../` only when genuinely above), percent-encoded per segment (including parentheses). `![[…]]` assets are offered root-relative unshortened. A failed scan shows a row saying why, cached per TTL.
- **Why.** Free once the index exists, and can never offer a file the graph doesn't know. Note-relative is `resolve_link`'s first tier. An unencoded space ends a GFM link target, so the popup's own output would be broken. Rejected `<>` wrapping and JS shortening (parallel-rule divergence). Silent "no matches" on mounts is the unknown-vs-missing lie MD-11a forbids.

## D189: Markdown toggles only where the grammar has a rule; ⌘K re-checks a Link against source (2026-07-30)
- **Decision.** `~~` (⌘⇧X) and backtick (⌘⇧E) toggles were added; `==` highlight was refused. ⌘K treats an enclosing `Link` node as a link only if it also matches the plain-inline-link regex. ⌘B with no selection wraps the word under the caret; Tab accepts an open completion. ⌘E stays unbound. Every hand-built command checks `state.readOnly`.
- **Why.** `==` has no grammar node, so markers would show bare or need a regex pass that disagrees with the grammar. The grammar wraps wikilink brackets in `Link` nodes, so trusting the tree would mangle wikilinks. ⌘E unbound keeps visible the owner call that the read-only toggle has no key. Read-only facets don't filter hand-built dispatches.

## D191: Assets ship a resolver-validated wikilink form from the open note, or null if none resolves back (2026-07-30)
Amends D188.
- **Decision.** The `candidates` action receives the open note and validates every form from it; payload carries `link` (note index) and `embed` (notes+assets index). A `../` escape is the last form tried; with no resolving form `_link_form` returns None and the popup drops the row. `_suffix_index` memoises the suffix tier, pinned by an equivalence test.
- **Why.** Resolution tries the note's own folder first, so root-validated forms can bind elsewhere; a note/asset stem collision has no form, and the old fallback inserted a ghost. Two fields because the two popups resolve through different indexes. Memo cut ~1.9 s to ~40 ms. Rejected: unmemoised work, JS shortening (parallel rule).

## D192: Completion popup themed through the editor's theme extension, with no icon column (2026-07-30)
- **Decision.** The popup is styled by a CM `theme` extension using `var()` tokens, in the sidebar's visual language (non-colour selection signals); `icons: false`. Matched-text emphasis is mapped onto `displayLabel` via `getMatch`.
- **Why.** The appearance flip reconfigures rather than rebuilds the editor, so a theme extension is reinstalled while page CSS must fight oneDark; one token theme covers both palettes. The old full-accent selected row was the loudest thing in the view. The `abc` glyph named nothing; meaningful icons would need source changes for a visual gain. CM gives `displayLabel` rows an empty match, so emphasis needed code.

## D185: The preview template is deleted; its split pane becomes part of the built-in _listing view (2026-07-30)
- **Decision.** `templates/preview/` is deleted and `"/"` binds `["_listing", "graph", "zarr_aoi"]`. The pane lives in `Listing.tsx`: shown when the container exceeds 700 px; width is a document-level dragged fraction (module variable, cleared on refresh), stepping 30/50/70 % when undragged; old `pane`/`panew` keys purged; sort stays per folder. A `_side` URL param records the pane's mode (Preview/Claude/Git) or `off`, with close and reopen controls. Stale `"preview"` registry names show as dangling; `?_mode=preview` falls back silently.
- **Why.** A hand-ported copy of a shell view is a fork, and forks drift: it lacked watch, file ops, multi-select, streaming search, theming. Rejected: keeping it as a peer mode (two answers to "show me this folder"); porting features into it. Per-folder width made the divider jump on navigation; `sessionStorage` would defeat refresh-as-reset.

## D193: git view is folder-only, scoped to the open path, with git rev-parse as repo authority (2026-07-31)
- **Decision.** `git` is a read-only, `condition.py`-gated mode on the `/` key only (the original file-key binding is overturned; see D235, D243): per-file history is answered inside the view, via a Commits log scoped to the open target and `GET /api/git/show`. Repo detection is one bounded `git rev-parse` (no `.git` stat probe, never enumerate). Mount-backed paths are refused before forking and again in `log.py`. One unscoped `git status` filtered in Python. User git config is left alone except parse-affecting `-c` overrides. Refusals are payloads, not tracebacks. Owner: a template has no header; the shell owns chrome.
- **Why.** `.git` exists only at the root (dir or file), so a probe guesses where git knows. Git over rclone mounts walks the tree. `git status -- pkg` was verified to omit renames out of scope. Disabling global config would break `safe.directory`. URL data is hostile: shas validated before argv, paths `:(literal)` after `--`, diffs streamed under caps.

## D194: Agent-edit undo reads Claude Code's file-history store, not git; undo is positional (2026-07-31)
- **Decision.** Revert reads `<claude-config-dir>/file-history/<session>/<sha256(abspath)[:16]>@vN` by glob, merged across sessions by mtime. "Revert last change" locates the newest checkpoint equal to disk, then steps to the first older differing one; no older one is `at_earliest` (button disabled), claimable only by an enriched scan. A null `backupFileName` means creation, so reverting past it is a delete. Transcript boundary rows attach only if `join(realParentDir, basename) == target`; otherwise refused.
- **Why.** Git answers a different question and nothing outside repos. Transcripts reach 5 MB+, so they're read only opt-in and capped. "Restore highest N" was wrong half the time; "newest differing from disk" oscillated between two versions. Suffix-matching paths deleted an untouched file from another project. Rejected: a Redo button (timeline rows suffice), narrower suffix heuristics.

## D195: The file-history store is read-only forever; the one write is confirmed, atomic, and stashed (2026-07-31)
- **Decision.** Tests snapshot the whole store across every action. The plan computes `unique_current` and stash viability up front; the sheet escalates "Overwrite permanently" when disk is unique and unstashable. Pre-restore bytes go into the target's sidecar `revertStash` (binary read). Writes are mkstemp + `os.replace` after the read-only-mount check (failing closed). The bridge requires the plan's `id` back plus `confirm_unique`. Symlinks are refused. One authority, `offer_reason`, decides whether revert is offered. The module is `templates/shared/file_history.py`, stdlib-only.
- **Why.** The overwritten bytes are often the only copy. `os.access` lies under CacheMode=full. A confirm gate only in the page leaves the bridge unguarded; `enrich` once made one button restore or delete depending on a panel. `os.replace` swaps a symlink rather than writing through it. A template child has no PYTHONPATH. Owner removed the tick-to-confirm as friction. User annotate saves are not revertible.

## D199: Pasted/dropped media use a multipart upload endpoint into a shared assets/, named by timestamp (2026-07-30)
- **Decision.** New `POST /api/fs/upload` (multipart) with the same guard sequence as `_fs_write`; runtime gains `fused.uploadFile` and `fused.mkdir`. The template creates `assets/` itself. Files are timestamp-named; paste and drop share `insertMediaFiles(view, files, pos)`.
- **Why.** Base64 inflates video by a third. `_fs_write`'s contract is text with mtime locking and create-exclusive semantics; overloading it forks the function. The upload route never creates directories, like `_fs_write`. Timestamps never collide, so no scan or prompt; orphaned media after note deletion matches Obsidian and belongs to a future sweep. Two copies of the flow would drift.

## D200: Bare URLs are decorated in place with a mark that becomes an anchor, never rewritten (2026-07-30)
- **Decision.** Bare URLs and `<…>` autolinks render as `<a class="lp-link">` via `Decoration.mark`, driven by the grammar's `URL`/`Autolink` nodes; the file is never rewritten to `[url](url)`.
- **Why.** Rewriting changes what the file says to change how it looks, and only helps future pastes; decoration fixes existing notes and keeps ⌘K the only rewrite. A widget would replace identical text and block caret editing. The grammar already knows URLs and excludes code; a bespoke regex/code list once broke every wikilink.

## D201: Ordered-list renumbering is a text transaction filter scoped to the edited list (2026-07-30)
- **Decision.** An `EditorState.transactionFilter` renumbers only the list the edit landed in, anchored on its first item's number, tracking fences explicitly, for `input`/`delete`/`move` user events only, appended to the same transaction.
- **Why.** The grammar's `renumberList` isn't exported and only Enter used it; a filter sees every gesture. Text avoids building a state per keystroke. Renumbering the whole doc would sweep unrelated lists into an undo step. A resumed list (`3.`) is textually indistinguishable from a decapitated one, and anchoring matches Enter. One undo reverts edit and numbering together.

## D202: Vertical spacing uses unconditional line decorations at a block's two edges (2026-07-30)
- **Decision.** Heading/block spacing is a `Decoration.line` class, applied regardless of caret position, only on a block's first and last lines (nested lists skipped); bottom margins stay small.
- **Why.** Inline marks can't hold margins. Spacing that changed when the caret un-renders a line would make the document jump on every arrow key. Padding every line would split fences into panels and space list rows apart. Markdown's blank line already supplies a full line-height.

## D203: OS clipboard bridged through the local backend; absolute paths, cut excluded, Linux serves one family (2026-07-30)
- **Decision.** The server reads/writes native file-clipboard flavors and feeds the existing module clipboard store; `_fs_copy` does the copy. Change detection is a fingerprint of the path list (last seen), reconciled on focus. Cut is never honoured. On Linux, writes target the desktop from `XDG_CURRENT_DESKTOP`; reads try both. Every failure is `supported: false` with a 200.
- **Why.** Webviews can't access native file flavors; `clipboardData.files` uploads bytes and drops folders. A second store would make every consumer branch. Linux has no change counter. No platform reliably flags cut on read, so honouring it would delete files on a guess. X11/Wayland have no OS clipboard and GNOME/KDE disagree. No new dependencies.

## D204: The engine pref's default flips to fused-when-available (2026-08-03)
Reverts D70, D80.
- **Decision.** An unset/unknown `engine` pref reads as `fused`; `effective_engine()` still ANDs it with availability, so it falls back to builtin when the package is absent. A stored `builtin` still pins builtin; `FUSED_RENDER_ENGINE` is unchanged. The radio stays two-way; the test suite pins `builtin`.
- **Why.** Owner call: the fused engine's UX has improved, and with both engines local the install-order-dependent contract difference D70/D80 rejected is now a smaller surprise; the cost is re-accepted knowingly. Rejected an `auto` pref value: the availability AND already provides it, and two values would mean the same thing.

## D205: Per-file sidecars move to home_dir()/sidecar/<mapped path>.json (2026-07-31)
Reverts D83.
Superseded by D359 (the sidecar).
- **Decision.** `storage.sidecar_path(file)` (mirrored in `appenv`) maps absolute paths under `home_dir()/sidecar/`, case preserved, with drive letters and UNC shares as folders; every Python sidecar writer delegates to it. Sidecar-only read-only-mount gates are removed. No migration, no GC. JS helpers are `window._fusedSidecarPath`, deliberately off `window.fused`.
- **Why.** Owner call: stop sidecars living in users' directories; old ones are abandoned. It structurally ends the CacheMode=full 403 sidecar-write incident and network stats. Accepted: orphan growth, sidecars for read-only files, lost portability. Exact case avoids collisions. `window.fused` is the portable, hosted-mirrored contract, and a public `sidecarPath` would invite third-party templates to clobber shared JSON.

## D206: claude_split chat gets pushed and pulled live app state; outline reuses annotation identifiers (2026-07-31)
Amended by D207.
- **Decision.** Each message carries a `<live-app-state>` block (entry, title, params, a capped text-only DOM outline, a console/error ring buffer), stripped from everything user-facing; an `app_state` MCP tool answers mid-turn. One `composeOutgoing`/`stripBlocks` pair handles all blocks. Outline paths come from `annPathOf`. `app_state` is pre-approved with a log note instead of a card.
- **Why.** The agent was editing a page it couldn't see. Sharing the annotation path builder makes a pin and an outline node the same name (D146 forbids duplicates). Strip order mattered: separate strippers leaked blocks. A permission card with no real decision trains click-through. Rejected: clearing the buffer on reload, wrapping `console.log`, quoting script/style bodies.

## D207: claude_split annotations gain a PNG crop per note, attached by file path (2026-07-31)
Amends D206.
- **Decision.** On send, the pane is rasterised once and each note's crop cut from it, uploaded to a 0700 `SHOTS` dir with `Read(//<shots>/**)` pre-approved; annotations gain `shot`/`shotNote`. Structured anchors stay primary. Blank WebGL canvases yield `shot: null` with an explanatory note. Any capture failure sends without shots.
- **Why.** Some claims ("misaligned", "drew nothing") need pixels. A path costs zero tokens until the agent reads it; inline images are paid every turn. One pane capture keeps ancestor layout context. A blank image misleads the agent into debugging a nonexistent bug. Rejected: forcing `preserveDrawingBuffer` (no document-start hook), crops in the user's project, per-run dirs, MCP image blocks.

## D209: Shots try WebP then PNG; filename comes from blob.type, never the requested format (2026-07-31)
- **Decision.** `shotEncode` tries WebP at quality 0.8/0.6 then PNG at each size before halving resolution; first that fits wins. `shotExt(blob)` names files from `blob.type`. WebP support is probed once per page.
- **Why.** WKWebView silently returns PNG when asked for WebP, so request-based naming would produce `.webp` files holding PNG. A quality dial preserves legibility before resolution cuts. Rejected JPEG: measured larger than PNG on flat UI. Desktop (WKWebView) users see no benefit.

## D210: Escape in claude_split does the least destructive undo, bound on both page and framed document (2026-07-31)
- **Decision.** `escapeAction` returns close-composer → exit-annotate → stop-run; one `onEscape` is registered on the page and on the app's document each frame load. Leaving annotate goes through `annSetMode(false)`.
- **Why.** The control promised "Esc to stop" and nothing implemented it in annotate mode. Order by cost of being wrong: ending a turn loses it. Keydown doesn't cross frame boundaries, and annotating happens over the iframe. One mode function keeps label and state from disagreeing.

## D211: The annotate control is a 26px unlabelled floating icon pushed outside the pane (2026-07-31)
- **Decision.** `#annbtn` is a 26 px circular comment-bubble SVG button positioned just past the divider, overlapping the app by zero pixels; accent-tinted idle, accent-filled armed, identical size and position in both states; instructions live in `title`.
- **Why.** The growing pill occluded the app when armed; the strip and banner cost app height for every project, even those never annotating. Outside the pane there is nothing to occlude. Idle accent because a small unlabelled glyph is easily missed. In the parent document it never appears in captures. A bubble, not a pencil: the user comments; Claude edits.

## D216: Spawned chats load the canonical skills as a --plugin-dir plugin; D185's user sync is a convenience (2026-07-31)
Supersedes D185 (in part).
Superseded by D228 (in part).
- **Decision.** `skill_plugin.py` assembles a plugin root under `home_dir()/skill-plugin/` (stamped, staged in `mkdtemp`, swapped in whole) and the server exports `FUSED_RENDER_SKILL_PLUGIN_DIR`; both claude templates append `--plugin-dir` from `appenv`. The packaged manifest is a flat `fused_render/skills/plugin.json`, never a dotted path in the wheel.
- **Why.** D185's user-dir sync is a guess that fails silently (wrong config dir, name collision, deletion, ordering), leaving sessions writing apps against a guessed bridge. We spawn these sessions, so the guess is removable. Rejected: fetching from GitHub/`--plugin-url` (network, version skew), asking users to install the plugin. Shared staging names let concurrent scaffolds clobber each other. A probe inside `_start` added a subprocess per turn.

## D217: The pushed app-state DOM outline travels as a file path (dom_path), not inline bytes (2026-07-31)
- **Decision.** The send path writes the outline into the SHOTS dir and the block carries `dom_path`; it falls back to inline on any write failure. The pull `app_state` tool still answers inline.
- **Why.** Messages are kept in the session transcript, so N turns carried N stale DOM trees forever. Same solution as screenshots. Rejected: an inline digest beside the path (was recommended; pure path chosen, accepting a `Read` first), parent-relative paths (breaks anchorPath contract), a new directory (would duplicate ~80 lines of security hardening). `composeOutgoing` stays pure as the inverse of `stripBlocks`.

## D218: Split view shows Skill invocations as log rows and live API retries on the status line (2026-07-31)
- **Decision.** Skill calls are read from finalized `assistant` rows, keyed on `tool_use` id. `system`/`api_retry` rows drive a transient retry state on the status line (529 vs 429 distinguished, `max_retries` from the row) plus a kept tally. Terminal-error rewrites key off the retry in flight when the run ended, never the tally.
- **Why.** Without a row, D216's skill loading is unverifiable. An overloaded API looked like a hang. A banner outliving the retry lies. Keying off the tally blamed overload for later unrelated failures. Streamed starts carry empty input, so reading only finalized rows avoids double counts.

## D212: The .app gains Contents/lib -> Resources/lib so the interpreter self-locates; ready markers are verified (2026-08-04)
- **Decision.** A relative symlink lets the bundled python find its stdlib with no env vars; a build smoke runs it with env stripped and FATALs unless `sys.prefix` is inside the app and imports succeed. `is_installed()` verifies `.openfused-ready` once per venv per process (`-c ""` probe off the event loop, outside the lock, generation- and marker-identity-checked); a definite failure deletes the marker so upstream rebuilds, at most once per venv per process. Timeouts/fork errors are inconclusive and destroy nothing.
- **Why.** Without `PYTHONHOME` (stripped by `python_compute`) the interpreter resolved the build machine's Homebrew prefix, so header venvs were permanently broken on DMG, and the marker made that permanent. Existing smokes all set `PYTHONHOME`. Unbounded repair would re-download every reload. Rejected: persisted revalidation records, import-based probes, removing the wrapper machinery.

## D213: Install record gets a heartbeat while pct stays 25; the client shows an indeterminate bar (2026-08-04)
- **Decision.** The worker rewrites the `install` record every ~2 s with elapsed time and fresh `ts`; `pct` and stage never move. `runtime.js` renders `install` as an indeterminate bar and never paints a joined install as 0%. A lock plus latch (closed after the terminal write succeeds) stops a late beat from restoring `done: false`.
- **Why.** uv runs behind captured output, so nothing showed liveness and the splash looked stuck or looping. Never animate the percentage: a fake creeping bar is a worse lie than admitting ignorance. A late beat would make the client poll a finished install forever. Out of scope: real per-package progress (needs `fused` change), a cross-key concurrency cap.

## D214: Script venvs are pinned to Python 3.12, the server's own if 3.12 else a uv-managed one (2026-08-04)
- **Decision.** Script venvs use the server's interpreter when it is 3.12, else a uv-managed 3.12 downloaded as a visible `python` stage under a fixed `PYTHON_BOOTSTRAP_KEY`. `scripts/dev.sh` pins `.venv` to 3.12. No uv means the old unpinned behaviour.
- **Why.** The base interpreter was an accident of launch, so `tensorflow` failed on `cp314` with no possible rebuild fix. All installers already ship 3.12. Preferring our own avoids a second CPython download and re-keying every packaged user's venvs. Rejected `--prerelease=allow` (ships release candidates for every package). Accepted: one re-key on source checkouts, orphans uncollected.

## D215: The generated wrapper defines __file__ and __name__ ("__fused_module__") in exec globals (2026-08-04)
- **Decision.** `engine.build_code` sets `__file__` to the script's real absolute path and `__name__` to `"__fused_module__"`, matching the built-in executor; parity tests pin both. Existing template `__file__` guards are left (now dead). `__spec__`/`__loader__`/`__package__` stay undefined.
- **Why.** Module-level `__file__` raised `NameError` under the fused engine; `compile()`'s filename only labels tracebacks. Twenty templates had hand-patched it while user pages rediscovered it. Not `"__main__"`, so dormant `if __name__ == "__main__"` blocks stay dormant. Faking a spec/loader would lie about loading.

## D228: --plugin-dir is passed unconditionally; D216's claude --help probe is deleted (2026-08-04)
Supersedes D216 (in part).
- **Decision.** No capability probe: `export_skill_plugin_env` is filesystem-only, and a test shells out to the real CLI to confirm it still takes the flag. If old CLIs appear, the fallback is a spawn-time retry without the flag.
- **Why.** The probe ran pre-bind with a 30 s timeout while the supervisor kills a child not ready in 20 s; a Defender first-touch scan of a freshly updated `claude.exe` (measured 53 s) triggered startup-failure dialogs. A timeout was also cached as "unsupported", silently stripping skills. The flag has shipped since CLI 2.0.12. Rejected: background probe (silent early miss), persisted cache, bigger timeouts. Accepted: an ancient CLI loses chats.

## D229: The `git` template becomes a VSCode-style Source Control GUI, rebuilt in place (2026-08-04)
- **Decision.** The `git` view stages, stashes, commits, manages branches and pulls/pushes in one mode, overturning GT-11 "read-only, always"; mutations live in `ops.py` beside the read-only `log.py`. Writes are scoped to the opened path (stricter than reads; branch checkout is repo-wide), commit is index-based (`git commit -m`, never `-- <paths>`) with a warning listing staged changes outside the scope, and history is never rewritten (no amend, reset --hard, rebase, force push, `-D`, `clean -x`; pull is `--ff-only`). `discard`, `discard_all`, `stash_drop` get an inline confirmation held in a URL param. Mount-backed repos stay refused.
- **Why.** Owner's decision: read-only made every answer a dead end. A second `git_scm` template was rejected. `commit -- <paths>` records the working tree, a silent data surprise; merge/rebase buttons make undo-less choices; `clean -x` deletes invisible `.env`/venvs; iframes suppress native dialogs. Review: names git echoes from `.git` are untrusted (leading-dash refs/remotes refuse the repo), stashes are addressed by commit id since indexes renumber, and network commands name remote and refspec.

## D230: A `.py` runs in its folder's `pyproject.toml` env, built by `uv sync`, stored centrally (2026-08-04)
Supersedes D172, D173, D174.
Superseded by D233 (only the refusal of leftover headers).
- **Decision.** Per-file PEP 723 headers are no longer read. One venv per project root (app folder, template folder, else the topmost ancestor with a manifest), stored at `~/.fused-render/venvs/<sha256(abs path)>`, path hashed as given (not realpath'd); `projectenv.gc()` reclaims venvs whose folder is gone. Staleness is a sha256 of `pyproject.toml` only, never mtimes or `uv.lock`; sync is bare, not `--frozen`. The app-satisfies fast path applies only to unlocked, non-empty projects. No migration tool; daemon venvs (D174) unchanged.
- **Why.** Per-file venvs duplicated builds and weren't reproducible. In-folder `.venv` would be wiped by template upgrades and breaks hardlink dedupe. Move/rename giving a fresh env is wanted. Mtimes misfire after `copy2`; hashing the lock missed added deps. A lock demands exact resolution. A union-of-headers migration tool was built and removed: it guesses a dependency set the user never wrote. Breaking change; release PR must say `BREAKING`.

## D231: Without `uv`, a folder declaring dependencies gets a clear refusal, no venv+pip fallback (2026-08-04)
- **Decision.** When uv is absent, a folder with a `pyproject.toml` is refused in the worker with an error naming the fix; the old `python -m venv` + pip fallback is not restored. Folders without a manifest still run on the app interpreter (PY-17), and readiness (`_resolve_script_python`) still answers READY without uv.
- **Why.** pip can't honour `uv.lock`, so it would silently build a different environment than committed; a wrong env that looks right is worse than an error. A second builder would be untested upkeep. All packaged builds ship uv. Rejected: failing at startup (punishes PY-17-only users) and a pip fallback only when no lock exists (leaves the folder permanently unreproducible).

## D232: The `fused` pin moves from the S3 wheel URL to the `fused==2.9.3b3` PyPI pre-release (2026-08-04)
- **Decision.** Pin `fused==2.9.3b3` (exact `==`), still duplicated in three places held equal by tests (D78); `allow-direct-references` stays enabled. Move to `2.9.3` when final ships.
- **Why.** The URL pin existed only because no release carried the `--allow-clone` deploy flags; 2.9.3b3 does. A version pin resolves from any index, is cacheable and legible in `uv.lock`, and survives bucket reorganization. A range would exclude the pre-release.

## D233: A leftover `# /// script` header is an ordinary comment — not read, refused or reported (2026-08-04)
Supersedes D230.
- **Decision.** `engine.run_python` no longer detects PEP 723 headers; the folder's `pyproject.toml` is the only declaration (PY-16), else the app interpreter (PY-17).
- **Why.** The refusal only fired when no manifest existed, so it missed the likelier half-migrated case, and it refused fine files (platform-dependent via markers). With no installed base, the guidance protected nobody, while costing a permanent transitional branch and a regex scan. Accepted cost: a stale header now fails at import with no hint.

## D235: Preview modes by target kind; `annotate` deregistered (2026-08-04)
Superseded by D237 (chat half).
Amended by D400.
- **Decision.** Surviving parts: `annotate` is deregistered from every core key (folder kept so users can re-bind; a test asserts no core key references it), and the 47-key authored-file set is now `claude`'s binding. `git` is folder-only, because a working tree is the folder's. The history half was overturned on 2026-08-13: the `history` template is deleted and the per-file timeline is a section of the folder-scoped `git` view (`GET /api/git/show`, nothing written to disk). Original: directory offered `claude`+`git`, file offered `claude_split`+`history`; `history` was read-only outside apps with `revert` refused in the module.
- **Why.** Owner's goal was annotation/app_state tools while editing a standalone file, and one template set per kind. Including `.jsonl`/`.ndjson` overturned GT-2 since a chat or timeline doesn't need a useful diff. A stale binding is how a superseded mode keeps reappearing.

## D236: A width-needy template collapses itself via media query; the shell never filters by width (2026-08-04)
- **Decision.** Split-layout templates carry their own `@media` block that turns the split into one view at a time with a toggle (breakpoint raised 2026-08-08 from 560 to 880 px, the sum of the columns' minimum useful widths). The hidden half is parked, never `display: none`; controls acting on the hidden half are absent, not disabled, and flipping away resets armed annotate/shot states. The shell never offers or withholds a mode based on host width. The chat's `/embed` pane passes `modechip=false`.
- **Why.** Rejected shell filtering: pane width is dynamic, modes would vanish mid-drag (even the active one), it needs per-template width data in three hosts, and user templates would never get it. A `display: none` iframe has a 0×0 viewport, breaking screenshots and annotation pins. 560 was the overflow floor, so the split engaged where it fit but wasn't useful ("needs to be triggered only when we have more screen space"). The embed's mode chip offered a nested chat.

## D237: The two chat templates become one: plain `claude` deleted, `claude_split` renamed `claude` (2026-08-04)
Supersedes D235.
Amended by D239.
Superseded by D239.
- **Decision.** One chat template, named `claude`, serves files and folders. Its gate accepts any existing file or directory but still refuses mount-backed paths. The system prompt is chosen per run from `entry_html` (app folder / ordinary folder / file), the same rule as the pane. Old `?_mode=claude_split` links fall through to the default view, with no alias. The on-disk `.claude-split.json` sidecar name is not renamed. (The ordinary-folder left pane this added was removed by D239.)
- **Why.** Owner's decision: plain `claude` was the stale side of a fork, missing six improvements (overload reporting, queueing, etc.). An agent on an rclone/NFS mount rewrites the tree through FUSE, so that capability was deliberately removed. A rename that leaves a compatibility shim has not finished. The sidecar exists on users' disks.

## D239: An ordinary folder's chat gets no left pane; `app_state` is withheld without a pane (2026-08-04)
Supersedes D237.
Amended by D298.
- **Decision.** A folder with no app entry (`entry_html` resolves nothing) gets a full-width chat: no frame, divider, annotate or pane screenshot; files and app folders are unchanged. `enterNoPane()` removes the column after initialisation, never CSS-hides it. The app-state MCP tool is only served when there is a pane, and the prompt drops the pane paragraph. `?modechip=false` plumbing is removed; `preview=false` stays. Stale pane params on folder URLs are ignored, never stripped. The narrow toggle reads "Annotate preview"/"Back to chat", separate from the annotate switch.
- **Why.** The embedded file browser reported nothing back to the chat or agent, so half the width answered a question file tools already answer. Shipping markup without the column throws at top level and blanks the page. CSS-hidden panes stay live and focusable. Advertising an absent tool or pane is a false claim and burns the 20 s timeout. Stripping params would break bookmarks if the folder later gains an `index.html`.

## D240: A freshly opened folder auto-selects its first entry, file or directory (2026-08-04)
Superseded by D263.
Superseded by D278.
- **Decision.** `firstEntryPath` returns the first rendered row, directory or not, overturning FS-16's skip-directories rule; only an empty folder keeps the self target. The auto-select shot yields to a selection that already exists (`selectionClaimed`), e.g. a row clicked during a slow mount.
- **Why.** Selecting a directory shows a peek, not a navigation, so it's as harmless as a file. Skipping directories highlighted a row below the top under dirs-first sort, and a folder of only directories selected nothing, landing on the hint the auto-select exists to avoid. A user's click was being overwritten by row one when the listing settled.

## D241: The `git` view's commit box gets an AI "write this message" button via `fused.ai` (2026-08-04)
- **Decision.** The button fills the commit textarea and stops — never commits. It reads the diff through a new bounded read op (`op="pending"`) in `log.py`, not `ops.py`. The prompt diff is capped (80 KB / 1,500 lines) and truncation is reported. It reads the staged diff unscoped (falling back to working-tree changes under the scope when nothing is staged), streams at low effort into the `msg` param, and an unavailable AI reads as a plain message.
- **Why.** An AI that writes and commits removes the only review step. The diff read touches no ref/index, so it belongs with safe reads. Diffs are billed per token and summarize worse when long; a cut diff must be disclosed. `git commit` records the whole index, so a scoped diff would describe less than the commit.

## D242: Commit timelines are paged with a +1 probe and a "load more" row (2026-08-04)
- **Decision.** The `history` template was removed (2026-08-13); the mechanism survives in the `git` view's Commits section: `git/log.py` uses `--skip`/`--max-count=limit + 1`, the extra record is the `has_more` probe, the view appends via a "load more" row (no page numbers, no back), plus a `capped` signal so a clamped request can't offer an endless "load more". Appends dedupe by sha and keep scroll position.
- **Why.** An unbounded `git log` was intolerable once targets included users' own repos with long histories. The +1 probe costs one git process instead of two and never offers an empty page. Skip/limit suffices over a date cursor because the log is newest-first and only appended. A timeline is append-only.

## D243: `versions` renamed `history`, D96 sidecar inspector deleted; later `history` removed too (2026-08-04)
Amended by D701.
Superseded by D742.
- **Decision.** Originally `versions` (commit spine) took the name `history` and the D96 sidecar-timeline template was deleted. On 2026-08-13 `history` was removed too; the per-file timeline is a section of the folder-only `git` view. `?_mode=versions` and `?_mode=history` fall back to the default view (no alias). The `~/.fused-render/app-versions/` spelling and `mount.py`'s read-only guard over it stay; the `mode-labels.test.ts` collision guard stays; SPEC §24 remains a tombstone. (D701 later deleted `GET /api/git/show` and brought back extraction into `app-versions/`.)
- **Why.** Two modes read "History" on the same keys; users call the commit spine "history", and the sidecar viewer duplicated surfaces that already show that data. Renaming the cache dir would strand extracted snapshots. A permanent alias keeps the dead token alive in every forked registry.

## D244: Long-running work reports to a server-side job registry; one shell download manager (2026-08-04)
Amended by D562.
Amended by D258.
- **Decision.** Jobs live in an in-memory server registry (`fused_render/jobs.py`, `/api/jobs`) that pages and detached workers report to; the shell shows one manager. `fused.trackJob()` is fire-and-forget and can never break the work (one console warning on server rejection). Cancel only sets `cancel_requested`; the reporter honours it, and the row says "Cancelling…" until it really stops; non-cancellable jobs show no ✕. A job silent for 30 s shows as stalled (dismissible, dropped after 10 min); only a fresh `running` report clears a dismissal. `fused.trackJob` is a no-op when hosted. (D562 moved the manager into a status bar.)
- **Why.** Navigating away tore down page-drawn progress bars, leaving multi-GB downloads invisible and unstoppable. The record must outlive the reporting page; the server can't know how to stop work. Saying "cancelled" while work continues is a lie. Rejected: a server-side status-file poller (needs a scheduler, invites runaway subprocesses). The call log skips `/api/jobs` to spare the rate budget.

## D245: A manual edit commits nothing; app history is the scaffold plus one commit per Claude turn (2026-08-04)
Amended by D626.
- **Decision.** The debounced auto-committer for `/api/fs/*` mutations is deleted (`app_commit_queue.py` and its hooks), not disabled. `app_git.py` stays: `init_repo` makes the scaffold commit, `app_dir_for` remains the scoping rule, and Claude turns still commit.
- **Why.** Auto-commits recorded typing, not changes, burying meaningful commits, and committed the working tree out from under the Source Control view. Rejected: a preference (two shapes for every downstream surface), a coarser debounce (an arbitrary window is no more a unit of work), and committing only "significant" mutations (unpredictable; half a safety net is worse than none). Accepted cost: editor mistakes aren't recoverable from an auto-commit; the editor's undo and the `git` view cover that.

## D246: The claude chat transcript renders a turn's segments: tool chips, thinking, markdown prose (2026-08-04)
- **Relation.** Supersedes POC §6.
- **Decision.** `_segments_from_rows` returns an ordered text/thinking/tool record and one `renderSegments` renders it for live, restored and re-attached turns. Where `segments` is non-empty it is authoritative and the flat `text` is never rendered beside it. Tool input/output is inserted via `textContent`, never `innerHTML`. A thinking block renders only when it has a body. Edit diffs share `formatEditDiff` with the approval card. (Which chips open by default is now D267's rule.)
- **Why.** A flat string hid allowed tool calls, lost approval cards on reload, and concatenated non-prose into the reply. Rendering both would print the reply twice. Tool output is filesystem/stdout bytes, so markdown-rendering it could inject a `<script>`. Some models (e.g. sonnet) send redacted, empty thinking, which produced an empty "Thought for a moment" disclosure. Known gap: an errored run still drops its whole reply bubble, including real tool calls.

## D247: `AskUserQuestion` is un-disallowed and renders as an answerable question card (2026-08-04)
Supersedes D161.
- **Decision.** The answer returns on the same `allow` as `updatedInput` = the parked input plus a top-level `answers` record keyed by the exact `question` text, valued by the chosen option `label` (multi-select joined with `", "`). Only for `AskUserQuestion` does `_permission_result` merge `answers`; all other tools pass input through unchanged. Answers are validated fail-closed against the parked request's own questions and labels, in both `agent.py` and `permission_server.py` (one shared test). An answerless allow is recorded as a deny. Never whole-tool grantable; a `setMode` on it is dropped.
- **Why.** Spiked against CLI 2.1.226: a plain allow tells the model "the user did not answer"; a deny reaches it as an error; nested or list shapes are silently dropped. Rebuilding input fails schema validation. This is the first place the page authors model-visible tool input, so it is opened for one tool only. The permission server runs standalone, hence the duplicate validator. "Allow all" would answer the next question unasked.

## D248: `ExitPlanMode` is un-disallowed and renders as a plan card; new `plan` permission mode (2026-08-04)
Supersedes D161.
- **Decision.** `--disallowed-tools` is dropped entirely (an empty value means a tool named `""`). Picker gains "Plan first" (`--permission-mode plan`), listed first. "Approve plan" sends a plain `allow` with an optional `setMode` from `SWITCHABLE_MODES`, and always resets the picker's `permission` param off "plan", based on what actually landed. "Keep planning" sends a `deny` whose message `agent.py` composes from a fixed sentence plus the user's bounded, filtered note (truncation marked). The plan renders through markdown — the only tool input that does. While in plan mode, ordinary cards don't offer the mode-switch escalation. Not whole-tool grantable.
- **Why.** Spiked: a plain allow makes the CLI leave plan mode itself. Each turn respawns with the picker's mode, so leaving it on "plan" would replan forever. A deny with a message keeps the model planning instead of giving up. Ordinary cards must not be a side door out of plan mode. `bypassPermissions` stays unreachable by construction.

## D249: The Hugging Face cache gets its own read-only page, sized by what is on disk (2026-08-04)
Amended by D250.
- **Decision.** A sidebar page (§37) lists each cached repo, biggest first, linking to its folder. The cache location follows huggingface_hub's precedence (`HF_HUB_CACHE` > `HUGGINGFACE_HUB_CACHE` > `$HF_HOME/hub` > XDG > `~/.cache`). Size uses `lstat`, skipping snapshot symlinks and deduping hardlinks by inode. The row is gated on the cache dir existing (yes cached for the session, no for a minute). Scanned on mount and explicit Refresh only. Initially read-only (D250 added deletion).
- **Why.** The app fills a multi-GB cache nothing named. Hardcoding `~/.cache` misses shared model disks. Following symlinks multiplies a repo by its revisions, wrong by hundreds of GB. Rejected: a Preferences section (an inventory isn't a setting), rescan on focus (a disk storm), reporting apparent size (not a disk fact). Accepted: it can't say what a repo is for.

## D250: AI Models page gets repo, revision and prune deletions; revision delete is refcounted (2026-08-04)
Amends D249.
Amended by D256.
- **Decision.** Deleting a revision removes only blobs no other revision references, plus refs to that commit, plus the repo folder when its last revision goes; rows show exclusive bytes with shared bytes beside them. Prune filters on screen by last-read time and sends the confirmed names, not a threshold. Targets are validated cache folder names joined onto the server's own cache dir; symlinked repo folders are refused; the POST requires `X-Fused` (D3). A malformed revision is an error, never a repo delete. Reads restore atime.
- **Why.** An inventory saying "this costs 40 GB" with no way to act is a smoke alarm with no off switch. Revisions share blobs, so a naive rmtree corrupts siblings. Rejected: explorer folder delete (blind to sharing), server-side `prune?days=` (deletes things the user never saw), undo/trash (bytes are re-downloadable). Reading refs bumps atime, which prune relies on. Accepted: a delete racing a live download can break it.

## D251: A model card shows purpose and parameter count from the cache, absent rather than guessed (2026-08-04)
- **Decision.** Purpose comes from an evidence chain (card `pipeline_tag`, diffusers `model_index.json`, sentence-transformers marker, `config.json` architectures, `.gguf`), with the source shown on hover. Parameters are summed from safetensors header shapes, absent for `.bin`/`.gguf`. Release date is refused; the card shows `added` (oldest file). All reads preserve atime; metadata is cached per snapshot keyed by mtime.
- **Why.** File size ÷ assumed dtype is a guess dressed as a measurement. Release date needs a network call, and the app reads the local disk; a cache inventory that phones home about your models is a different product. Rejected: a YAML library (only two scalar keys needed) and a curated model-type name table (goes stale; suffix convention degrades to silence, not wrong answers).

## D253: Model templates resolve the cache repo themselves; tokenizer built for a stateless runtime (2026-08-04)
- **Decision.** Gates and readers resolve both a snapshot folder and the cache repo folder via `refs/main` (one bounded read, no listing; fail closed without a ref), with separate copies of the rule pinned equal by a test. The fake module-level cache in `tokenize_text.py` is deleted: facts are parsed once on load on their own request channel, keystrokes ask for encoding only. Gates restore atime; the mount shim drops `os.utime` on mount paths.
- **Why.** The tokenizer view was never offered from the AI Models page. Templates can't import siblings (PY-15). Gates may not enumerate over a mount. Every `runPython` is a fresh subprocess, so the cache never existed. A keystroke on the default channel would supersede the facts call. A resident tokenizer is a different design; per-keystroke Rust load is acceptable.

## D254: One model view, not two: the tokenizer becomes a section of the model card (2026-08-04)
- **Decision.** `model_tokenizer` and its gate are deleted; `model_card` gets a Tokenizer section when the resolved revision has a `tokenizer.json`. `inspect_model.py` resolves the revision and passes `root` to `tokenize_text.py`, which resolves nothing (the duplicate rule and agreement test go). The section is inert until the first keystroke, which fetches facts and encoding together. `tokenizer.json` alone now qualifies a folder; the gate checks `isfile` before `os.stat`. `model_card` now declares `tokenizers`; `inspect_model.py` stays stdlib-only.
- **Why.** Two modes answering "what is this?" for one model; passing the answer removes drift instead of testing for it. `tokenizer.json` can be tens of MB, so parsing on open is unasked-for work. Over a mount `isfile` can be answered from the listing; `stat` costs a round trip. No folder would remain for a separate tokenizer mode.

## D255: The AI Models page gets a Discover tab: Hub search joined to your disk, no download button (2026-08-04)
Amended by D295.
- **Decision.** Hub search results carry a local verdict (downloaded / partly downloaded / not) and an estimated size computed with the same arithmetic as the local card; no size when the Hub has no safetensors metadata. Read-only: GET routes only, no download. The server fetches (fixed host, validated `HF_ENDPOINT`, urlencoded query, fixed sort names, TTL cache; local half and errors not cached). Nothing hits the network until the tab is opened; the caption names the host.
- **Why.** The join with local state is the feature a browser tab can't offer. Downloading is a separate decision (disk, progress, resume, cleanup). One server place for token, timeout and auditing what goes to a third party. A local app querying a third party on mount would be a surprise. Rejected: deriving task filters from the glossary (not real Hub tags), fetching from the page, caching errors.

## D256: AI Models cards: name links to the Hub, "Explore" opens locally; Prune and Refresh removed (2026-08-04)
Amends D250.
- **Decision.** A repo name links to its Hub page; a separate always-visible "Explore" opens the local copy (same on Discover). Prune is removed (multi-target delete API stays for revisions). Refresh is removed: scan once per mount, and deletes return a fresh listing. The Cached/Discover tab strip is the only head control so it never moves. The model card view gets a `Hugging Face ↗` link (built in `inspect_model.py`, id `quote()`d), absent for non-cache folders.
- **Why.** One control with two destinations is a coin flip; hover-only affordances go unfound. Prune selects on atime, which `noatime` volumes never write, so a caveat can't make it safe; "used 4 months ago" on one card is still useful. Nobody can judge when a full re-walk is worth it. A link from a local directory name would point at a stranger's repo.

## D257: The AI API grows a local tier: runner registry, resident workers, one door for all models (2026-08-04)
- **Decision.** `/api/ai`'s `model` containing `/` is a Hugging Face repo id and runs locally; without it is a Claude alias, and omitting `model` still means Claude. A runner is a folder with `pyproject.toml` + `worker.py`, its env built by `envinstall` (PY-18). Workers expose `/health`, `/generate`, `/cancel`, `/quit` on a port the child publishes, with a per-worker token. One resident model per capability, auto-evicting. Loading is a job (`sys:ai-model:<repo>`); generating with a non-resident model starts the load and fails with that id.
- **Why.** `local_chat` and the image app duplicated model-running apparatus. A Hub id always has a slash, no Claude alias does. The app's venv must not carry Metal-only deps. A parent-reserved port can be stolen. Two 8 GB models on 16 GB swap-storm. Rejected: in-process models (a wedge kills the explorer), a plugin system (no out-of-tree consumer), resolving runner from model id (choice belongs to the machine). Accepted: text generation is Apple-Silicon-only for now.

## D258: Jobs get an owner (`page`/`server`), and server job ids are reserved (2026-08-04)
Amends D244.
- **Decision.** A job record carries `owner`, derived from the id at creation, never settable from a body; for server-owned jobs ✕ really kills the process. `POST /api/jobs` refuses the `sys:` prefix. `fused.watchJob(id)` is added as the read half beside `trackJob`.
- **Why.** Server ids are deterministic so the AI Models page can join a job to a repo card, which would let a page post "done" for a running download. A page starting server-owned work had no way to observe it. Naming: `trackJob` takes a spec and creates a row, `watchJob` takes an id and looks at one; a bare `fused.job` would read as the job itself.

## D259: "Loaded" is shown loudly, and "downloaded" isn't claimed until a snapshot is materialised (2026-08-04)
- **Decision.** A loaded model gets a filled badge and whole-card colour change in the app's "running" green. "You have this" requires a materialised snapshot, not just the `models--org--name/` folder. `GET /api/ai/runtime` reports `downloading` beside `loaded`. Download progress is measured from disk on a one-second poll that doubles as the heartbeat. Discover reuses the page's single cache walk. Port-handshake files are per bring-up.
- **Why.** Loaded costs RAM continuously and a grid is swept before it is read; a tiny dot didn't survive the sweep. huggingface_hub creates the repo folder on the first byte, so the card claimed "downloaded" seconds into a pull. `snapshot_download` exposes only a file counter, giving "10 / 11 B". Two cache walks meant two definitions of "on this machine". Per-capability handshake files let overlapping bring-ups delete each other's port.

## D261: Images join the AI API; the worker contract moves into `runners/worker_base.py` (2026-08-04)
- **Decision.** `fused.ai.image({prompt})` → `POST /api/ai/image` returns a `jobId` plus server-chosen path and seed and the clamped request. Unlike text, an image call waits inside its job for the model load; the load reports to `sys:ai-model:<repo>`, each render to its own `sys:ai-image:<uid>`. The worker contract is in stdlib-only `worker_base.py`, tested with stub callables. Quantized component substitutions are an explicit table.
- **Why.** One reply answers "what did I get" with no result field, and a surfaced seed makes renders repeatable; echoing the submitted numbers would mislabel the picture. A chat must not hang through a cold load, but an image caller already watches a row. Duplicating the contract per runner is the shape of this feature's past bugs; stdlib-only keeps it dependency-free and CI-testable. Which quantized file replaces what is an editorial choice. Rejected: streaming image `/generate`, inferring the quantized file from listings.

## D262: `/apps/<tag>/<name>` route deleted; cards open the folder; root `preview.png` is thumbnail (2026-08-04)
Amended by D264.
Superseded by D269 (app-card destination only).
Superseded by D264.
- **Decision.** The app-view route and its chrome (`APP_MODES` pin, builder sidebar, recents UI, `linked-path` endpoint) are deleted; old `/apps/...` links 404, no redirect. Cards opened the folder's plain listing, no `_mode` (reversed by D269: cards open the entry page). `/api/apps/recents` stays. A root `preview.png` (exact name) is the folder's thumbnail via `preview_image` in `app_listing.app_dict`, ranked above the live `index.html` iframe.
- **Why.** An app is a folder; the route gave one folder two URLs and two chromes depending on arrival, and the pin only hid sensible modes. Owner's call: drop old links (a permanent alias keeps a dead shape alive) and don't let a surface pick the view for the user. Removing a store is a separate decision from removing its display. An authored still says what the app is; the live iframe shows arbitrary load state and costs a page load per card. One exact name avoids tie-breaks.

## D263: A freshly opened folder auto-selects its first page in rendered order, else first entry (2026-08-04)
Supersedes D240.
Superseded by D278.
- **Decision.** `autoSelectPath` walks rendered rows for the first `.html`/`.htm` file (row kind checked, so a directory named `build.html` doesn't count) and falls back to `firstEntryPath`; empty folders select nothing. D240's timing, yield to a claimed selection, and `searchAutoSelectPath` are unchanged.
- **Why.** A page is the one row that renders as itself, and folders with an `index.html` are usually opened to see it, while dirs-first sort puts a subdirectory first. Owner's call: rendered order, not a favoured `index.html`, so the winner is nearest the top of what the user sees and re-sorting re-answers. `.htm` counts here since it previews identically, unlike the app gate, which must match the server exactly.

## D264: The app concept is removed from the UI: `app` mode, its buttons, linked-app registration (2026-08-04)
Supersedes D262.
Superseded by D269 (app destination only).
Amended by D297.
- **Decision.** `templates/app/`, `?_mode=app`, the "Open as app"/"Add as app" buttons, the pane-only `_app` sentinel, `lib/folder-app.ts` and the link/unlink/link-status routes are deleted; a folder opens as its listing. Linked-apps registry was initially kept read-only; on 2026-08-14, per owner, `linked_apps.py`, its env export and helpers were deleted entirely, with no migration — an existing `linked_apps.json` is inert. The `/apps` hub and `entry_html`/`preview_image` thumbnails stay.
- **Why.** Owner's call, taken to its aggressive reading: a removed button whose destination survives is a URL-only feature, so the destination goes first; leaving `_app` would have kept the concept alive under another label. A destination with no caller is deleted, not parked. "App" as a word for a hub folder stays; a second way to look at the folder goes.

## D265: The AI Models sidebar entry is ungated; the empty Local tab offers a Hub search button (2026-08-04)
- **Decision.** The row always shows. `GET /api/ai-models/status`, `getAiModelsStatus` and `aiModelsAvailable.ts` are deleted, not left unused. The empty state adds a button that switches to Discover.
- **Why.** The gate (HF-8) hid the page on machines without a HF cache — exactly the machines that need Discover to download a first model, since Discover made the page more than a read-only inventory. A destination with no caller is deleted (D264's precedent). A sentence naming the tab points at a strip already scrolled past; the button is the move. Rejected: an inverted gate (Discover is never unavailable) and keeping the probe for a future caller (a lying docstring).

## D266: uv children don't inherit the app's Python env; no git pins; image waits read the record (2026-08-04)
Amended by D1336.
- **Decision.** Every uv invocation goes through `_uv_env`, stripping `PYTHONHOME`/`PYTHONPATH`/`PYTHONEXECUTABLE`/`PYTHONSTARTUP`/`VIRTUAL_ENV` (restated, paired to the backend's list by a test, since the worker must not import `fused_render`, D152). `diffusers>=0.39` replaces the `git+` pin; a test refuses any ` @ ` dependency in runner declarations. `_start_resident` returns the worker record and the wait reads state/error under the same lock as the failure path. `build_dmg.sh` also prunes `_distutils_hack`.
- **Why.** In the packaged macOS app py2app's `PYTHONHOME` leaked into uv's build interpreter, breaking source builds (`jaraco.text`); only the git pin needed a build. Stripping is safe since D212's symlink lets the bundled interpreter self-locate. An unpinned `HEAD` can break the runner between installs. The waiter could never see "error", so it reported "unloaded" and users retried five times. "Unloaded" stays for real evictions. Not done: no negative cache for failed syncs.

## D268: The once-per-visit history push is spent only on a param write following a user gesture (2026-08-04)
Amends D8, D99.
- **Decision.** A `fused.params.set` before any interaction in the document (e.g. seeding a computed default at load) takes D99's coalesced `replaceState` path and leaves the entry pristine (no `fusedParamEntry`), so the user's first real change still gets its push. Gestures are detected by the runtime's own sticky, capture-phase `pointerdown`/`keydown` listeners on its document and an ancestor shell target.
- **Why.** An init-time seed pushed an entry, so Back landed on the pristine entry, the view re-seeded and pushed again — Back was permanently trapped. A param the page computed for itself is the as-loaded state; nobody navigated. Not `navigator.userActivation`: cross-frame semantics differ across engines and WKWebView is a supported host. Rejected: forbidding seeding (it makes URLs bookmarkable), a per-template opt-out (nobody would think to opt out of a Back trap), a post-load timer (a slow boot runs past it).

## D269: A folder with a top-level `.html` is that page: surfaces that show or open it use the page (2026-08-04)
Supersedes D262, D264.
Superseded by D280 (pane retarget only).
Amended by D301.
- **Decision.** Reversed on the owner's instruction: the listing pane retargets a selected folder to its entry page, and an app card opens the entry file. One rule — `index.html`, else the first non-hidden top-level `.html` by name (`entry_html`) — in three copies pinned by parity tests; `app_entry` still raises `OSError` for unreadable folders. No `app` template, `?_mode=app`, `_app` sentinel or app buttons return. Navigating into a folder still opens its listing (D263); `.htm` still isn't an entry; community cards still open the folder.
- **Why.** Owner: "every surface that shows or opens that folder should show/open THAT PAGE". The entry page is an ordinary file, so a destination returns, not a concept. Rejected: a gated `app` directory mode (new machinery and a second answer to "which page"). The narrower server rule ("several pages = ambiguous") made two-page apps open listings.

## D270: Coalesced history writes queue a key→value delta plus target pathname, merged at flush (2026-08-04)
Amends D99.
- **Decision.** The flush recomputes the URL from the live `location.search`, preserving the raw `_layout` span last (D51). A `popstate` or a pathname change discards the pending write; `pagehide` still flushes. `popstate` (on this window and the target/ancestor chain) also notifies listeners like `fused:urlchange`, through the D46 diff guard, after cancelling the pending write. Layout shells re-encode `_layout` on per-frame `popstate`. `Panel`'s push no longer copies `history.state`.
- **Why.** A formed URL snapshot replayed up to 400 ms later overwrote shell navigations, concurrent writes and traversals (five reproduced bugs, including inverted Back/Forward). A traversal is a newer, stronger user action; folding a param into a page the user navigated to invents state. Off the browser shell (standalone `/render`, WKWebView popover) nothing remounts, so templates stayed stale after Back. Copying `history.state` pre-flagged new entries (D8). Rejected: re-validating a formed URL — it can't say which keys it meant.

## D271: URL policy: chosen defaults stamped with replace; derived values kept out; `set()` options (2026-08-04)
Amends D8.
- **Decision.** Owner's policy: a default the reader could have chosen (`mode`, `sheet`, `sort`…) is stamped into the URL with replace, only on the restating branch; a value derived from state the URL doesn't record (viewport, fitted camera, auto-stretch range) stays out, and the mode (`autostretch=1`) is the bookmark. `fused.params.set()` takes `{history: "replace"}` and `{default: d}`; bad options throw. Carve-out: `geotiff`'s stretch stays in the URL via replace since it records no viewport. Extended: in-flight bookkeeping (`claude`'s `run`) and drafts (`git`'s `msg`, enforced via `DRAFT_KEYS`) always replace.
- **Why.** `netcdf`/`h3` wrote viewport-derived `stretch` on every pan, spending the push and creating a permanent Back trap. An unconditional replace would kill Back for real mode switches. A value the page erases before the visit ends can't be a destination; a key excluded from the view's repaint comparison must never push, since Back to it can't be honoured. A silently ignored typo returns the push it was meant to avoid.

## D272: A template records where the reader went, not the data: a load-time fit writes no camera (2026-08-04)
- **Decision.** A viewer that frames itself on load (`zarr_aoi`'s `fitBounds`) must not write the resulting camera to the URL; the programmatic move is tagged at the source via MapLibre `eventData`. Controls that would change nothing (Reset with nothing to reset, Load of the already-loaded path, "back to the list" on the list) are disabled rather than spending the push (SPEC PT-17).
- **Why.** The fit lands after an `await`, so D268's gate is often already open and it pushed; worse, the written camera made every later open skip the fit and show the whole world. Rejected: a timestamp window (swallows real drags) and gating on `originalEvent` (the +/− buttons have none, so they'd never produce a shareable URL). No-op writes leave a Back press that visibly does nothing.

## D273: The shell flags a stale version, distinguishing "refresh the page" from "restart the app" (2026-08-04)
- **Decision.** The existing `/api/config` probe compares the baked `__BUILD_VERSION__` with the served `version` (tab stale → "Refresh page"; a version that moves while open auto-reloads) and the running version with Info.plist's `installed_version` (server stale → restart only; macOS only). Restart outranks refresh and suppresses auto-reload. Restart uses a payload-free `fused-render://relaunch` deep link: a detached relauncher waits for the app's pid to exit after a normal quit, then reopens it with `fused-render://launch`. Relaunch no-ops when unpackaged, quitting, or already running the disk version; elsewhere it degrades to launch.
- **Why.** Nothing signalled an update had left a tab or server behind. Conflating the cases prescribes a fix that won't work. A version only changes under a process swap and views are URL-synced, so reload is lossless. A page must not kill the app over HTTP (shutdown is token-guarded). Accepted exposure: any page can link `relaunch`, gated only by the OS prompt — a nuisance, never a loss.

## D274: Measure before deferring a read; the `claude` snapshots panel lists on arrival (2026-08-04)
- **Decision.** `file_history.timeline` takes `deltas=` (default exact); the panel requests `deltas: "0"` and lists immediately, the exact diff computed only on row click (`snapshot_plan`). Cheap deltas render as one signed term (`~−43`) or "changed". Rows are grouped into contiguous per-session runs headed by the sidecar's `preview`, falling back to "chat" + short id; order is never regrouped. The file index is explicitly not the enumerator. `snapInvalidate` is gated on the panel being mounted.
- **Why.** Profiling showed `difflib` was 290 of 292 ms; deferring the whole feature hid the wrong cost (~49× faster). `differs` is a byte comparison, so revert semantics are unaffected; the knob only narrows, never bypasses `DIFF_BYTE_CAP`. The owner's file-index suggestion measured slower (8.6 ms vs 0.2 ms `listdir`) and stale for checkpoints written seconds ago. Per-session `vN` repeated in a flat list confused users; `_locate` depends on row order. Known: worktrees have separate empty chains.

## D275: Model weights fetched by us in parallel resumable `Range` segments, library as fallback (2026-08-04)
- **Decision.** Up to 4 segments per file, segments across all files in one pool capped at 8 connections, stdlib `urllib` in `worker_base`. Ordering: snapshot cursors, fsync data, then write the `.fusedpart` sidecar. Completeness is judged by per-segment cursors; progress counts allocated blocks. Anything that could misplace bytes (200 at non-zero offset, mismatched `Content-Range`, metadata change mid-download), no `pwrite`, or no sparse-file support aborts to the library. Hub token is not sent to presigned CDN URLs. One listing yields files and commit; `_segmented_fetch` has no revision default.
- **Why.** A big model is one shard on one connection, and quit kills downloads (AI-5e), so resumability matters. Rejected: hf `max_workers` (parallelises files, not the big shard), sharing hf's `.incomplete` (out-of-order writes yield silently wrong blobs), post-download hashing (hf relies on TLS too), an hf-style lock (identical bytes). Every defect found was one fact represented twice; silent fallbacks need tests asserting the fast path was taken.

## D276: `[bundled]` is a size budget: 542 MB leaves the extra for the folders that use it (2026-08-04)
- **Decision.** polars, scipy, matplotlib, pymupdf/pikepdf and the geo stack leave `[bundled]`; `geometry_editor`, `map`, `pdf_studio`, `vector` gain `pyproject.toml` + `uv.lock`; daemon-managed templates gain nothing (D174). `fpdf2` stays bundled. `BUNDLED_EXCLUDED` stays empty. `map` also declares `duckdb` + `requests` for user-supplied targets (owner's call). A `ModuleNotFoundError` for a module the folder declares but the interpreter lacks is explained at failure time (`executor.explain_missing_module`), never refused up front. Tests enforce that templates declare what the bundle lacks and advertised lists equal `check_libs.SUPPORTED`.
- **Why.** Each removal had its own reason (polars imported by nothing; scipy/zarr/rasterio already installed by daemons). The unit is the folder: declaring fpdf2 would gate all of Excel/Slides behind ~150 MB for a 14 MB export, so judge by whole-folder first-render cost. `BUNDLED_EXCLUDED` is macOS-only (D176's defect). Pre-run refusal broke five templates with stdlib-only entry points; an AST scan would refuse lazy imports. Accepted: first render of those formats pays an install; Python map targets lose the app's stack.

## D277: `engine.py` interpreter probes use `close_fds=False`; inconclusive probes aren't cached (2026-08-04)
- **Decision.** `engine._probe` and `_probe_app_packages` pass `close_fds=False` (posix_spawn, not fork). Probes are three-valued: a candidate that ran and answered is cached; a signal death, timeout or transient `OSError` (anything but `FileNotFoundError`/`PermissionError`/`NotADirectoryError`) leaves the cache untouched, and makes the whole resolution provisional. `app_packages()` no longer caches `None` either. The rule applies to spawns from the server process, not every subprocess.
- **Why.** Forking from a server with libproj resident runs PROJ's atfork handler, which segfaults (third site of this crash, cf. GT-3). The `-11` was read as "unusable interpreter" and cached until restart, so header-less scripts failed intermittently and permanently. D212 had already made its sibling probe three-valued, citing `engine._probe` as its model. Flagged, not fixed here: `envinstall._venv_runs` and `server/ai.py`'s spawn.

## D278: Opening a folder selects nothing; folder auto-select is deleted outright (2026-08-04)
Supersedes D263, D240.
- **Decision.** Owner's call: a freshly opened folder has an empty selection and the pane shows the "Select a file to preview." hint. `autoSelectPath`, `isPageRow` and `selectionClaimed` are deleted (tests pin their absence); `firstEntryPath` stays for search. `?sel=` still seeds the selection, a click in the provisional scaffold still carries over (`recallSelection`), and search still lands on its top hit.
- **Why.** Auto-selecting acts for the user: it highlights an unchosen row, mounts a `/render` iframe and its Python, and aims keyboard and row actions at whatever sorted first. An empty pane costs one click; a wrong selection must be noticed before it can be undone. A helper kept "in case" invites re-adding the caller. A URL naming a row isn't a guess, and typing a query is a request to look at something.

## D279: A `?sel=` that misses selects nothing, not row one (2026-08-04)
- **Decision.** `selectionAfterVanish` (in `listing/selection.ts`) re-anchors to the same slot only when a row vanished while the folder was open (clamped to the last row); a seeded lead never seen in the rows (index `-1`) selects nothing. The abandoned-pending-target path (after a user rename/duplicate) keeps falling back to row one.
- **Why.** The old clamp turned `-1` into 0, so a stale bookmark or recents link selected and rendered an unnamed row — the wrong-selection D278 argues against; owner wants no default selection. When the user was on a row that disappeared, going empty would punish an edit they asked for. A link that misses is not a request for row one; a user-requested operation justifies the fallback.

## D280: A selected folder is previewed as a folder, never its page; `claude` leads the `/` key (2026-08-04)
Supersedes D269 (pane retarget only).
- **Decision.** The listing pane's retarget of a selected folder to its entry page is deleted, with `lib/app-entry.ts`; cards still open entry pages and the server and claude template keep the entry rule. The universal `/` key becomes `["claude", "_listing", …]`, keeping `_listing` as the one unconditional entry so a full-screen folder still defaults to its listing. The chat's own pane is suppressed via `chat_only=1`, centralised in `paneChatOnly`.
- **Why.** Owner: "we don't want rendering" — highlighting a row must not run an app. The owner wants folders to default to chat in the pane. Dropping `_listing` made folders unbrowsable (`defaultMode` fell to a gated chat with no way back). Without `chat_only`, the chat's own pane would nest the app render again.

## D282: One 30 % width for both companion columns and no conditional layout logic in that path (2026-08-04)
Amended by D283.
- **Decision.** Owner's request: the listing preview pane and the file sidebar both read `COMPANION_FRAC = 0.3` from one module. The 700 px pane gate, the 30/50/70 tiers, the sidebar's small-screen 50 % and the `ResizeObserver` are deleted. Whether a pane exists is decided only by surface flags (not an embedded Listing, not a snapshot, not a panel pane). Pixel floors (`clampPaneWidth`, CSS `min-width`s) stay as clamps.
- **Why.** Since D280 folders and files get the same companion; two literals are how they drifted apart. The width test was wrong for snapshot and panel listings anyway. Accepted costs, flagged to the owner: narrow windows show a cramped pane; the embed's `.preview-browse-chip` never appears while the listing shows (a dead end for embedded `.zarr`); below ~285 px the split overflows. Re-gating on width is exactly what this removes.

## D283: Small-container step returns: companion column is 50 % at ≤1000 px, 30 % above (2026-08-04)
Amends D282.
- **Decision.** `companionFrac(containerW)` replaces the constant and both surfaces call it; threshold 1000 px inclusive (briefly 720, raised at the owner's request). An unmeasured container counts as not small. Measurement (`useSplitWidth`) returns, on the container, never the viewport. The tiers and the 700 px visibility gate stay deleted.
- **Why.** Owner found 30 % too narrow on a small window. D282's argument that the 280 px floor "already says so" was arithmetically wrong (280 of 720 is 39 %). One shared function keeps the surfaces from drifting. 1000 reuses an already-reasoned boundary. Guessing small and snapping to a third is the one visible failure. Measuring the container means a small embed behaves like a small window.

## D285: The whole-pane screenshot returns as a click-to-capture button with a visible chip (2026-08-04)
Amended by D286.
Amended by D287.
- **Decision.** A camera pill in both composers runs `shotCapturePane` (1600 px / 900 KB caps) on click, uploads into the crops' shots directory (same pre-approved `Read` and pruning), and shows a removable chip; it is sent with D208's unchanged `<pane-shot>` wire block. A failed capture becomes a "screenshot failed" chip and still sends `{view: null, viewNote}`. One shot at a time; a second click replaces the first. Hidden in chat-only narrow view, but the chip stays. Not persisted to any param. Still unavailable to `app_state`.
- **Why.** D208 deleted the control, not the need: its per-message toggle sent unseen pictures of an unchosen moment, needed re-arming, and failed silently inside the send. Capture-on-click shows what's attached, lets the user pick the moment, reports failures, and costs nothing unused. Reusing the wire format avoids a second reader for sessions on disk. A picture of the user's screen is theirs to offer, never the agent's to take.

## D286: A screenshot the user can't see isn't a feature: flash, full-size viewer, kept receipts (2026-08-04)
Amends D285.
- **Decision.** `shotFlash` flashes a white sheet over the photographed pane (opacity-only, held) on click. Every thumbnail, pending or sent, is a `shotThumbBtn` opening the `#shotview` modal (fit ⇄ natural size, path, caveat, Discard, Escape). `loadHistory` restores sent pictures from the `<pane-shot>` path via `fused.rawUrl`; an expired file says so in words. The camera sits beside Send. `sessionTitle` strips (even truncated) wire blocks from chat titles.
- **Why.** Users couldn't tell a screenshot was taken or see it; a 22 px thumbnail proves existence, not content. The flash must be on the pane to say "I photographed that"; opacity survives reduced-motion. A 1600 px capture in a ~440 px sidebar is unreadable without natural size. Chat titles quoted the wire block at the user. Rejected: a text label (no room) and a viewer outside the template (needs postMessage, which this template deliberately lacks).

## D287: Screenshots restore inner scroll and inline images; composer accepts pasted/dropped images (2026-08-04)
Amends D285.
- **Decision.** The capture re-applies each inner scroller's offset as a transform on its children and inlines every `<img>`/`url(…)` as a `data:` URL (capped count/size/time; failures become a dashed placeholder plus a bounded caveat). Paste and drop on the chat upload images into the same shots directory (max 4, 4 MB), each a chip. `shotAttached` is a list; the `<pane-shot>` payload is always a JSON array with `kind` (`pane`/`image`); readers still accept the old object. The pane keeps one seat; refusals are chips. `preventDefault` only when an image is found.
- **Why.** Clones lose `scrollTop` and SVG-loaded images can't fetch external resources, so captures showed a blank top and broken glyphs; only markup survives serialization. Users expect ⌘V/drag for images the camera can't capture. `kind` stops the agent mistaking a pasted photo for the pane. Rejected: a second wire block, server-side screenshots (no headless browser; OS capture would leak other windows), font inlining (no `@font-face` in use).

## D288: Speech to text joins local inference on CTranslate2 (faster-whisper); result is a file (2026-08-04)
Amended by D302.
- **Decision.** A `faster_whisper` runner folder serves `POST /api/ai/transcribe` / `fused.ai.transcribe`; audio decodes via PyAV; output is `.json` (segments) + `.txt` under `<home>/ai/transcripts/`. Only CTranslate2 conversions load (clear error otherwise); CPU uses int8. Relative paths resolve with `base`; no path allowlist. Transcriptions queue on the supervisor side behind `_TRANSCRIBE_LOCK`, taken before worker resolution/eviction, with their own timeout, one cancel check, a bounded orphan wait. Every reporter restates `transcribe_row_fields`. `jobs._sweep` never cap-evicts running server-owned rows, and the cap counts only evictable rows.
- **Why.** mlx-whisper would be a third Apple-only feature; an `mlx_whisper` folder can later rank above it. The app doesn't bundle ffmpeg. Rejected: folding into `fused.ai` (loses timestamps), one "audio" capability (ASR/TTS would evict each other), streaming results, refusing a second request. `X-Fused` and same-origin already guard paths. Nine rounds of fixes came from treating a live-work row as evictable: "a durable-looking store that is actually a cache will be treated as durable". Unverified: no real audio has been transcribed yet.

## D289: Scheduled Claude messages are sent by the app; the OS only keeps the app running (2026-08-04)
Amended by D290.
Amended by D291.
Amended by D296.
- **Decision.** The server's scheduler loop fires due messages via `claude_spawn` (shared posix_spawn discipline), comparing wall-clock each tick (catch-up for free; first pass at startup). Past `FUSED_RENDER_SCHEDULE_MAX_LATE` (default 24h) an entry becomes `missed`, never sent. The claim (`sending`) is written before the spawn, so a crash never resends. Permission mode is per-entry (default `auto`); mount-backed paths are refused. `schedule_wake` only launches the app: a macOS LaunchAgent (local-time intervals, `open -g -a`); Windows/Linux rely on existing start-at-login.
- **Why.** A cron line would lose the ~20 injected env vars and skills, macOS TCC grants and the GUI Keychain, and can't answer prompts headless. Accepted: nothing fires while the app is closed. A stale message sent days late is worse than none; a message resent on every crash-restart is worse than unsent. launchd runs in the Aqua session and catches up missed times, unlike cron. A second timer on Windows/Linux could disagree with the startup toggle.

## D290: A scheduled message reports what it is doing, unprompted (2026-08-04)
Amends D289.
Amended by D291.
Amended by D296.
- **Decision.** Each send opens a server-owned `sys:schedule:<entry>` job row held for the whole turn, showing phase, tokens and "waiting for permission"; its ✕ really cancels. An append-only `GET /api/schedule/events` log is polled app-wide (`useScheduleEvents`) into toasts: `done` auto-dismisses; `failed` and `missed` (worded differently) persist with an action. Entries carry separate `state` (sent?) and `turn` (how the session went) fields. The watcher wraps `record_session_when_ready` via an optional `on_tick` that can't abort it; all reporting is best-effort.
- **Why.** Scheduled work happens while nobody is looking, so requiring a visit to `/scheduled` was the wrong requirement. An unapproved turn looks like a slow one from outside and is the likeliest unattended stall. The events endpoint is separate so the forever-poll stays light. Folding turn failure into send state sends users to the wrong place. The sidecar write and commit must happen regardless of observers.

## D291: Scheduling lives in the composer; event delivery acked server-side; per-entry claims (2026-08-04)
Amends D289, D290.
Amended by D296.
Amended by D304.
- **Decision.** A `Send now` pill in the composer offers presets resolved at send time and resets after every send; the settings page keeps only the cross-folder list and cancel. Annotation-only scheduled sends are refused. The server serves only undelivered events and the shell POSTs an ack after showing them. `tick` claims one entry at a time, re-reading under the lock so a cancel wins. `schedule.py`'s `PERMISSION_MODES` copy is test-pinned to agent.py's.
- **Why.** The composer already knows the folder and message; retyping an absolute path was the worst affordance. A deferral that outlived its send would silently defer the next message. Annotations describe the pane now, not when it runs. The client baseline swallowed the `missed` events emitted at startup. A drain-on-read GET would let any page consume notifications (D3). Batch claims stranded unattempted siblings as `sending` after a crash.

## D292: Model spawns must not fork(); a signal-killed venv probe is inconclusive (2026-08-04)
Amended by D305.
- **Decision.** The venv readiness probe (`envinstall._venv_runs`) passes `close_fds=False`, and a negative returncode (killed by a signal) is inconclusive (`None`), not "venv broken". The install worker detaches itself with `os.setsid()` instead of being spawned `start_new_session=True`. Crash diagnosis names the actual signal, and the MLX runner reports an unimportable environment as such. Windows keeps `DETACHED_PROCESS` + `CREATE_NEW_PROCESS_GROUP`.
- **Why.** Both flags force CPython's fork path; the forked child ran PROJ's `pthread_atfork` handler against the server's live `proj.db` and segfaulted, so a healthy venv was deleted and rebuilt, and the rebuild installer died the same way in an endless retry loop (the D277 crash at the two sites D277 left alone). Per D212, state may only be destroyed on definite evidence; treating signals as inconclusive also stops an OOM kill or shutdown SIGTERM from forcing a multi-GB re-download. `ai/supervisor.py`'s worker spawns are deliberately untouched: no evidence yet, and posix_spawn would require dropping their `cwd`.

## D293: Torch text runner below MLX for Windows/Linux; catalog keyed by runner; device reported (2026-08-04)
Superseded by D416 (in part).
- **Decision.** A `transformers_text` runner registers below MLX (first match wins). `SUGGESTIONS` is keyed by RUNNER, and `describe()` resolves the runner the way a load does. Each runner reports the device the model landed on, shown as "on CPU" on the loaded card and as a backend fact in Discover. `registry.unavailable_reason()` separates "no runner on this machine" from "no suggestion". Curated models: unquantized safetensors, ungated, CPU-sized.
- **Why.** Local chat was unusable off Apple Silicon. llama.cpp was rejected then because it shipped no PyPI wheels (needs a C++ toolchain). onnxruntime-genai was deferred because it loads only ONNX repos. Windows CUDA was deferred (a ~3GB runtime for every user). The PyPI torch wheel is CPU-only on Windows, so a healthy but slow model needs explaining. D416 removed the torch backend after llama.cpp won a measurement on every axis; runner-keyed catalog, device reporting and two-runner capabilities survive (`mlx-text` then `llamacpp-text`).

## D295: Curated model sizes may be download estimates summed from Hub file metadata (2026-08-04)
Amends D255.
- **Decision.** `size_gb` may be the sum of a Hub snapshot's listed file sizes, in decimal GB rounded to one place, covering every file fetched. `None` remains the answer when file metadata is absent.
- **Why.** Reading D255's no-guess rule as "only completed local downloads" left every Transformers and CTranslate2 card showing "—", even though the Hub lists the exact bytes the downloader fetches. The figure is approximate (repos change, disk allocation differs), and the UI already labels it with `~`.

## D296: Recurring jobs: templates materialize one-shots; missed runs skip; calendar view (2026-08-14)
Extends D289, D290, D291.
Amended by D297.
Amended by D303.
Amended by D304.
Superseded by D322 (missed recurring runs skipped).
- **Decision.** A `repeats` cron line makes a never-sent template. `_materialize` keeps exactly one pending one-shot occurrence ahead of it, timed from the latest occurrence ever materialized. Cancelling an occurrence skips that run; cancelling the template cascades. A missed recurring run is skipped, never caught up (`max_late: 120`). Cron parsing is in-house (`fused_render/cron.py`, naive local time). An unparseable line goes to `error` and is announced. The default view is a week calendar, with future runs drawn as ghosts from a server-computed `upcoming`. Creation lives in both the composer pill and a New job modal with a cron builder.
- **Why.** Re-arming one entry in place would erase per-run history. Replaying "daily at 9am" at 2pm is not what the user meant, and they chose skip-entirely explicitly. A silent never-fire is unacceptable. Server-side projection avoids a second cron parser that could disagree. The page's first question is "when", and calendar-first creation has no chat to borrow from.

## D297: "Open app" on an outside folder registers it on /apps (2026-08-15)
Amends D264.
Superseded by D301 (its Open-app button flow).
- **Decision.** "Open app" on a folder outside the workspace records it in `registered_apps.json` (opening is registering; no link/unlink), shown on /apps tagged `linked`. `MountGuard().blocks()` runs before any syscall; workspace and ancestor entries are refused. This number is shared with the Schedule-list entry below.
- **Why.** The owner asked for it. A deliberate, scoped revival of what D264 removed, not a reversal: the old consumers (`app` mode, link routes) stay dead. A stat on a wedged rclone mount blocks the serving thread.

## D297: The Schedule list view uses Inbox rows; the path field is a recent-folders combobox (2026-08-15)
Amends D296.
- **Decision.** The Schedule page's List view uses the Inbox's row anatomy (Board keeps cards). The New task path field is a combobox of recent folders, padded with task folders, with Browse one level below; Escape closes only the dropdown. Every text surface on the page states an overflow policy. This number is shared with the Open-app entry above.
- **Why.** Review: "this is not a list view, this is a card view". A fresh profile showed only Browse and read as broken. Per-bug overflow fixes were whack-a-mole.

## D298: Annotate is labelled "Comment" for users; ids, params and wire names keep `ann` (2026-08-04)
Amends D239.
Amended by D306.
- **Decision.** Every string a person reads or hears says "Comment" (e.g. "Comment on the <noun>"). The label stays static in both states, and each string is written as a phrase, not substituted. `#annbtn`, the `annotations`/`annmode` URL params, `data-fused-annotate-target`, `formatAnnotations` and the model-facing preamble/markers keep their names. The audit was done by sink (title/aria-label/placeholder/alt/textContent).
- **Why.** "Annotate" names the mechanism; users are commenting. A label that flips to "Commenting" changes width and reads as two features. A mechanical swap would ship "Comment the preview". The ids and params are a wire format on bookmarked and shared URLs and a cross-repo seam, so renaming them silently breaks links. The model's prompt contract is not a place to spend a rename.

## D299: Every collapsible transcript card ships folded; only the user's click opens one (2026-08-04)
- **Decision.** All tool/thinking cards default closed, including the newest and the still-streaming one. The user override is still recorded from the summary's `click` (not `toggle`), keyed by `tool_use` id or segment index, and cleared by `resetCardPolicy()`. The `newestCard` bookkeeping is deleted.
- **Why.** "Newest card open" made a live transcript reflow on every tool call. Cards expanded, shoved the page up, then folded under the reader's cursor. A column of one-line summaries keeps the reply where the eye left it. A wrong guess costs the reader a moving page; a right guess saves only one click. `toggle` also fires for programmatic opens, so it cannot tell a user's fold from a repaint. A variable nothing reads is a false lead for the next reader.

## D300: Claude CLI account failures become actionable instructions with a troubleshooting link (2026-08-04)
- **Decision.** `_account_error` (claude template agent.py, after `_overload_error`) and `spawn_helper` rewrite logged-out, plan-limit and missing-binary failures into instructions linking `render.fused.io/#troubleshooting-<login|notfound|limit>`, with the raw CLI text in parentheses. It matches only the CLI's result row or stderr, never model output. Other failures pass through unchanged.
- **Why.** "Please run /login" names a command that exists only inside an interactive claude session. A missing binary showed only a traceback tail. Onboarding hits these first, and they read as app bugs with no way out. The raw text is what bug reports match on.

## D301: `<meta name="fused-app">` is the sole app marker; rendering a tagged page records the open (2026-08-04)
Supersedes D297 (its Open-app button flow).
Amends D269.
- **Decision.** An app's entry is its first tagged top-level page at depths 1–3, matched in the first 4 KiB. There is no `index.html` fallback, not even as a tiebreaker. Both rule copies (`app_listing.app_entry`, shared `entry_html`) change in lockstep. GET /render records opens and registers external folders; previews opt out with `_preview=1`. A one-time `meta_migration.py` stamps existing workspace apps, commits only in clean repos, and skips any repo with a git remote. Community installs/updates stamp their own copies.
- **Why.** Name-based detection guessed intent, turning every checkout into cards and hiding apps not named index.html. The owner chose meta-only, accepting that untagged apps are invisible until their authors add the tag. Defaulting to record is chosen because a wrongly flagged real open would never register an external app. Stamping remote-tracked trees would leave them dirty and break `--ff-only` pulls. An unstamped update would strip the tag.

## D302: mlx_whisper runner above CTranslate2; engine choice is a refusable preference (2026-08-04)
Extends D288.
Amended by D320.
Amended by D1456.
- **Decision.** `mlx_whisper` registers above faster-whisper. It decodes audio in-process with `av` (no ffmpeg), reports progress by borrowing the library's own tqdm frame counter (falling back to indeterminate ticks), cancels between windows, and reports MLX allocator memory. `prefs.json` gains `engines` (capability → `"auto"` or a runner code), honoured by `registry.resolve()`. An override for a runner that cannot run here is ignored and shown, never rewritten. Changing an engine evicts that capability's resident model.
- **Why.** The app does not ship ffmpeg. Hand-chunking audio for progress was rejected because whisper's window seeking is what keeps it accurate across boundaries. prefs.json travels between machines, so obeying a Mac-only choice on Windows would silently remove speech-to-text. Macs with cached CT2 models will re-download after the switch. Migration, pinning and a format-aware fallback were rejected: the preference makes the old engine one click away, and resolution must not encode install history. Verified by hand only (mlx-whisper 0.4.3).

## D303: Recurrence uses a Google-Calendar-style structured rule beside cron; date and time chips (2026-08-15)
Amends D296.
- **Decision.** A structured `rule` (freq/interval/byday/nth-weekday/until/count) is evaluated by the in-house `fused_render/recur.py` (naive local, anchored on the picked first run). Repeat labels copy Google's sentences, pinned in `describeRule`. Existing cron templates keep firing and are submitted verbatim; the form just stops writing cron. Months and years skip rather than clamp. `until` is inclusive. `count` counts materialized occurrences, so a skipped run consumes one. An exhausted template stays `recurring`. The when-row is a date chip over a month grid plus a time chip over a 15-minute list. The folder browser uses breadcrumbs and a filter that clears on navigation.
- **Why.** Owner: cron wording was unreadable, "copy the Gmail style of repeat as is". Cron cannot express nth-weekday, intervals or counts. Silently rewriting a user's rule turns an edit into corruption. A run on the "wrong" day is worse than none (the RFC 5545 posture). A surviving filter reads as "this folder is empty".

## D304: Schedule from chat via one confirmed button; fixed dropdowns; slide-in Browse (2026-08-16)
Amends D291.
Amends D296.
Superseded by D322 (repeating tasks always open fresh chats).
- **Decision.** The send-later pill and kebab item are replaced by a calendar button beside Send. It asks for confirmation, then deep-links the draft (`message`), `target`, `session_id` and `back`. A one-off continues the chat; a repeating task always opens fresh chats. Modal dropdowns are custom chips with `position: fixed` menus. Browse is a slide-in panel beside the card (files pickable). Errors paint the offending field. "Open in Inbox" becomes "Open in Explorer" with `_side=claude&session_id=`.
- **Why.** The click navigates away from a draft, and losing a draft to a mis-click is the one cost this button must never have. Resuming one session on every run compounds its context forever. Absolutely positioned panels were clipped by the scrolling modal body, and a transformed ancestor would re-anchor fixed menus (hence the card slides by left offset). Browse inside the card was "too small to see anything"; an error message under the form was "very easy to miss".

## D305: Bundle ships the whole stdlib; runner failures report the exception chain's root (2026-08-04)
Amends D292.
- **Decision.** `setup_py2app.py` forces the full importable stdlib, except a named `STDLIB_EXCLUDED` list with reasons (tkinter, turtle, idlelib, ensurepip, lib2to3...). build_dmg.sh verifies it against the app's python and against a venv built on it. `worker_base` reports `describe_failure(e)` (top message plus root cause). A root naming a stdlib module says that rebuilding cannot help. `mlx_text` no longer guesses "interrupted install".
- **Why.** py2app shipped only the traced stdlib subset, so `filecmp` was missing. transformers turned that into a misleading "Could not import AutoTokenizer". The bundled python is the base of every runner and project venv, so rebuilds inherit the hole forever. Verifying the venv catches the path that actually broke. The confident wrong cause sent users to delete a good environment, and telling a missing stdlib module from a missing dependency is the difference between one retry and an infinite loop.

## D306: Comment mode starts off; "Open in Claude Code" copies a cd-and-claude command (2026-08-17)
Amends D298.
- **Decision.** `annmode` arms only on `=== "1"`; absent means off. "Open in Claude Code" copies `cd '<dir>' && claude` (POSIX-quoted, new session, no prompt) instead of firing the `claude-cli://` deep link. `templates_api.api_open_in_claude` is untouched.
- **Why.** Review: the chat was taking over things nobody asked for. An armed pane turned the first click into a comment pin, though reading is the common case. The deep link opened a session in a terminal the user did not choose. A prompt on the command line would be sent, unlike the deep link's prefilled `q`.

## D307: Chat liveness from held state: shimmer, reader-owned tail follow, server live_run (2026-08-17)
- **Decision.** (1) The status line redraws on `visibilitychange`; the typer paints at about 25fps. (2) The verb shimmers for as long as a turn runs, but not while `awaiting` approval. (3) `followTail` is a reader-set flag: wheel-up drops it, returning to the bottom restores it, a content shrink is ignored. Output scrolls via `followBottom()`; only permission cards scroll unasked. (4) `_live_run(file, session_id)` finds a live run for the chat (matching `resumed_from` or the CLI-minted id stored in a `session` file), and `adoptLiveRun` reattaches it.
- **Why.** The page was inferring state instead of holding it. Hidden windows clamp both timers. A per-second counter reads as static on a healthy run. A 60px threshold re-checked every frame snapped the reader back and killed scroll inertia, and viewport shrinks stopped follow for good. The `run` param lived on one history entry, so Back-then-reopen showed a dead chat while the run kept streaming.

## D322: A task is a Claude session; missed work queues; repeats append to one thread (2026-08-17)
Reverts D296 (missed recurring runs skipped).
Reverts D304 (repeating tasks always open fresh chats).
- **Decision.** Task = session with one thread; messages are every prompt into it. A project is the folder. Titles: the user's, else Claude's `ai-title`, else the first line. Missed work queues unbounded behind a visible, cancellable queue; repeating backlogs coalesce to the latest run. A repeat appends into one thread (opt-out: "New task each run"). The template learns its thread on first run (write only if empty, never when forking, fix pending occurrences), recorded as `session_learned`, never inferred. Repeat is a checkbox. Unread uses a per-task read floor. A calendar chip is one per task per day.
- **Why.** Two parallel stores needed constant reconciliation. A time bound only discards work silently; a cancel affordance answers "don't fire unattended" better. Inferring the id's kind broke on repeat→one-off→repeat. Day one would otherwise show 174 of 192 unread.

## D323: Downloaded models are appended to catalog() lists and never become the default (2026-08-04)
- **Decision.** `/api/ai/catalog` (in `ai_runtime.py`, not `catalog.py`) appends cached repos whose inferred capability matches. They are injected only when the row's resolved runner is in the repo's `loaders`; others are dropped, not flagged. Defaults still resolve over curated entries only, and consumers read `default`, never `models[0]`. New fields: `source`, `downloaded`, `loaded`. `loaded` comes live from `resident_models()` (ready and alive). The cache memo is keyed on per-repo mtimes, not a timer. Discover filters to curated.
- **Why.** Downloaded models appeared in no picker. Doing the union in the payload fixes all three shipped apps at once. A disk walk inside `catalog.py` would sit under `default_for()`'s hot path. Smallest-first ordering would hand the default to a near-empty cached folder. One capability's runners read mutually unloadable formats. A flag would leave apps offering unloadable repos. A TTL-only cache cost tens of thousands of syscalls and reintroduced "the model you just downloaded is missing". Rejected: union in catalog.py, a separate `default:` ordering field, and a separate `cached()` call.

## D308: Image downloads use an allow-list; size_gb counts every byte; components name owner (2026-08-04)
Amends D321.
- **Decision.** The FLUX.2 recipe's `keep` is an allow-list of what `from_pretrained` reads (including `transformer/config.json`, not its weights). `download_snapshot` takes `allow_patterns`, filtered through one `worker_base.selects` with huggingface_hub semantics. `size_gb` means the whole download across every repo, so 10.8 rather than 2.6. Repos fetched as parts (the GGUF, silero-vad) carry `component` and say "part of …", registered in `runners/formats.py` `COMPONENT_REPOS`. They stay visible and deletable.
- **Why.** The deny-list missed a root-level duplicate bundle and fetched 18.59GB where 10.83 was needed. A deny-list must predict every bundle a repo may add; what `from_pretrained` reads is finite. Mixed meanings of `size_gb` silently misorder lists and `default_for()`. "No engine" did not help someone reclaiming disk, and hiding a 2.4GB row would be worse. Already-orphaned blobs are not auto-deleted, because deleting from a user's cache on upgrade is a much bigger promise.

## D309: Diarized transcription from one shared sherpa-onnx implementation; speaker count required (2026-08-04)
Amended by D318.
- **Decision.** `transcribe({diarize: true, speakers: N})` labels segments using one `runners/diarize.py` imported by both whisper engines, with no copies. `speakers` must be a real int, validated in `runtime.js`, the API and the worker. Diarization runs on the full waveform independent of VAD. Each segment takes the speaker with most summed overlap (ties: earliest start, then lower index), or `null` if no overlap. Progress stays in seconds of transcript, with diarization as a separate indeterminate stage. faster-whisper decodes once via `decode_audio`. Models are `COMPONENT_REPOS`, not pre-fetched. Runners declare `sherpa-onnx-core` explicitly.
- **Why.** A clustering threshold gives confidently wrong counts. pyannote needs PyTorch and is gated. The Wespeaker original lacks metadata and aborts the process from C++. A universal `uv lock` dropped sherpa's companion library, breaking every shipped venv. A cheaper diarization on CT2 would create two behaviours for one argument. Inventing "Speaker 1" is a confident wrong answer. Pre-fetching would charge 33MB for a default-off flag.

## D310: mflux image runner above diffusers as the Mac default; memory risk accepted (2026-08-04)
- **Decision.** `mflux` registers above diffusers on Apple Silicon, so MLX comes first for all three multi-runner capabilities. Progress goes through a per-model callback registered once at load. Saves pass `overwrite=True`. `memory()` reports MLX active memory, not cache memory.
- **Why.** Measured on one machine: faster load and first image, and a single 4.6GB download instead of about 10.1GB across two repos. The accepted risk is that the evidence is one machine. The MLX cache peaked at about 23.6GB, quality was not compared, and nothing ran on a 16GB Mac, so small Macs may swap or OOM on a render that used to work. The D302 engine preference and the row's `note` are the way back; moving the row is one line. `register` appends, so per-call registration multiplies reports. `overwrite=False` silently writes elsewhere. The cache pool is a reservation, and comparing it with torch's allocated bytes would overstate the cost. Verified against stubs only.

## D311: Transcripts stream live via an appended `<out_base>.partial.jsonl` tailed by runtime.js (2026-08-04)
- **Decision.** Workers append one complete JSON line per segment (shared `runners/partial.py`, `ensure_ascii=False`, speaker labels immediate). The file is removed on success and on cancel, and left on error as salvage. `runtime.js` tails it with HTTP `Range` on the existing poll and calls `onSegment` (no request unless passed). The final `.json` stays the source of truth and drains the rest by count. Failures carry `err.output`/`err.outputPartial`.
- **Why.** A 90-minute recording showed no words for twenty minutes. The job row was rejected because every poll would ship the whole transcript to every watcher. A held-open NDJSON stream was rejected because transcription must outlive the page. A file keeps both properties. Buffered or partial writes break a tailing reader. Byte offsets require matching encoding. Deleting 80 minutes of salvage for tidiness is the worst trade. Range support was verified against the real route. Pages should not reimplement tailing. Verified against stubs only.

## D313: Hub search kept: top of Discover, replaces curated grid, only loadable tags (2026-08-04)
Amended by D316.
Amended by D317.
- **Decision.** The search box sits at the top of Discover, and a query replaces the curated sections. `supported_tags()` filters candidate pipeline tags through `registry.capability_for_task`, the same function that gates Load. `_model_row` drops rows with an unrunnable tag, no tag, gated or private. Unfiltered queries over-fetch 4x (cap 200) and truncate after filtering. Filtering is by capability existence, not by what this host can run.
- **Why.** The complaint was about what search returned, not that it existed, and the shortlist cannot answer "what else is out there". Below three screens of cards the box was unreachable, and showing two grids makes the reader ask which one is talking. Asking the registry means "searchable" and "loadable" cannot drift. Gated repos would 403; "every card here works" is worth more. Rejected: client-side filtering (wastes the rate limit), one request per tag (3x the rate limit), and read-only results with a better caption.

## D315: Runner notes move from Discover headings to the Engines tab's serving engine (2026-08-04)
- **Decision.** A runner's `note` renders on the Engines tab under the effective runner's row (`engineNote`), for all runners, never on Discover. `Runner.note` and `runnerNote` in `catalog.describe()` stay.
- **Why.** The user called the uneven notes random noise. Notes describe backends, and Discover is about models. The mflux memory caution (D310's accepted risk) is the instruction to switch engines, so it belongs by the picker. Rejected: deleting the notes (the literal request, but it would hide a documented risk) and `<option>` labels.

## D316: Gated repos return to Hub search results carrying their gate; private repos stay out (2026-08-04)
Narrows D313.
- **Decision.** Rows carry `gated` ("auto" | "manual" | null); an unrecognised truthy gate reads as manual. With a Hub token present the card offers Download. Without one, the button is replaced by a link to the repo's Hub page, worded for the gate (`discoverView.gateChrome`). No sign-in UI or token field; the hover names `huggingface-cli login`.
- **Why.** Owner: gated is fine as long as only logging in stands between the user and the download. Dropping gated made the search silently answer "no such model" for Llama. Private repos have no step a user can take. Manual gates need an owner's grant, so "accept the terms" would mislead. Rejected: hiding gated rows, a live Download that 401s mid multi-GB pull, and a token field (a credentials surface nobody asked for and a secret the app would own).

## D317: Leaving Discover results is an explicit control resetting query and task (2026-08-04)
Amends D313.
- **Decision.** A ✕ in the field, "← Back to suggested models" in the results heading, and Escape (not swallowed) all reset text and task together. The native search ✕ is hidden in CSS. Visibility is `showsReset` on `DiscoverChrome`, derived from the same state as the view. The ✕ follows the live controls. Sort is not reset.
- **Why.** Picking a task is a search, which left users stuck with an empty box and no visible way back. Clearing only the text leaves the suggestions missing, which reads as broken. Two ✕s doing different things is worse than one. Naming the destination answers the reader's question. Rejected: a ✕ alone, a "Clear filters" control that appears only once a task is set, and making task selection not count as a search.

## D318: Diarization `speakers` becomes optional; omitted means estimated at a fixed threshold (2026-08-04)
Amends D309.
- **Decision.** If `speakers` is omitted (`undefined`/`null`/`""` in both JS and Python), sherpa clusters at the fixed `CLUSTER_THRESHOLD = 0.5` and the transcript gains `estimatedSpeakers`. A given count runs the unchanged code path, byte-identical. An unusable present count (0, -1, true, "2", 2.5, 101) is still a 400 in all four places. Labels stay `Speaker <index+1>` on both paths.
- **Why.** D309's premise held (page authors cannot set a threshold), but the app can set one for the model it ships. Every serious product estimates by default, and refusing hit the commonest case: not knowing the count. 0.5 is sherpa's default for these embeddings, unmeasured by us, pinned so wheels and engines cannot drift. Bad counts are typos to surface, not hide. Rejected: a caller-facing threshold, re-clustering to the estimate, and writing `estimatedSpeakers` on every run.

## D319: Parakeet-TDT runner below mlx-whisper; audio via swapped load_audio; options refused (2026-08-04)
Superseded by D406.
- **Decision.** `parakeet_mlx` (Apple Silicon) registers below `mlx-whisper`, opt-in via the Engines tab. Audio decoded by `av` is handed over by swapping the library's `load_audio` binding (a missing binding raises), keeping its chunking, overlap merge and progress. `task: "translate"`, `language` and `initialPrompt` are refused by name. `vad.py` moves to the runners root. Detection uses `config.json`'s NeMo ASR `target` (`formats.is_parakeet_checkpoint`) and returns that runner alone.
- **Why.** Parakeet is faster and more accurate in English, but covers only 25 languages, so as default it would give confident wrong-language transcripts. `load_audio` spawns ffmpeg, which the app refuses to ship; reimplementing decode would lose the seam merge. Silently ignoring options is the worst failure. Two VAD copies could drift. `model.safetensors` alone would let the text runner claim it. D406 removed the engine (maintenance cost vs use); the format check and root `vad.py` survive.

## D320: `vad: true` runs a real Silero ONNX filter on the MLX whisper runner, region at a time (2026-08-04)
Extends D302.
- **Decision.** The MLX runner runs Silero VAD via `onnxruntime` (`onnx-community/silero-vad`, pre-fetched at Download). It transcribes each speech region separately, cut only in silences of at least `MIN_SILENCE_S`, without carrying the prior region's text as `initial_prompt`. Progress is remapped to seconds of the original recording, clamped per region. If the detector is unavailable, it falls back loudly to transcribing everything. `MIN_SILENCE_S > 2 * PAD_S` is asserted. Renumbered from D306.
- **Why.** Mapping `vad` onto `no_speech_threshold` gave one argument two behaviours across engines (AI-10c). faster-whisper's Silero copy would pull ctranslate2 into a Metal venv, and PyTorch costs gigabytes for a 2MB detector. Concatenating regions would condition sentences on unrelated text. A prompt carry-over invites repetition loops. Speech-only seconds would give a bar that never finishes. VAD is an optimisation, so offline machines should get a slower transcript rather than no feature. Real recordings remain unverified.

## D321: A load without capability infers it from cache then catalog; refuses unreadable repos (2026-08-04)
Amended by D308.
- **Decision.** An omitted capability is inferred via `ai_models.cached_capability` (the AI Models page's join), plus a rule that a format whose readers all share a capability answers it. Next, `catalog.capability_of` covers recommended ids. An uncached, uncurated id still defaults to text generation. A cached repo nothing reads is refused with a sentence giving an example. An explicit capability is unchanged, and `/download` uses the same helper. Renumbered from D307.
- **Why.** Defaulting to text generation sent FLUX and whisper repos into `mlx_lm`, which failed with misleading "corrupt model" errors. Sharing the page's reading keeps Load buttons and loads in agreement. Inferring after the fetch would pull multi-GB into the wrong runner. A Hub metadata call adds a network round trip and fails offline. Refusing unknown ids would break pages preloading chat models, and runners now check format by name first.

## D343: `#annrec` records a spoken walkthrough; segments go to the nearest click in time (2026-08-04)
Amended by D344.
- **Decision.** In the `claude` template, `#annrec` beside `#annbtn` records audio. Clicks use the same capture handler but skip the composer and stamp an empty note with time `t`. When recording ends, the audio goes through the shared SHOTS scratch dir to `fused.ai.transcribe`, and each segment goes to the click nearest its start time. It is gated and removed in lockstep with `#annbtn`. The mic is released on every disarm path. Empty recordings upload nothing. Notes are not auto-sent.
- **Why.** Typing per element is a chore for a real walkthrough, and a composer per click steals focus. OpenPointer's LEAD-window rule double-counted speech when clicks were under 2s apart; nearest-by-start has no shared stretch and no tuned constant. A template may not add a dependency (PY-15), and the host already runs whisper. The audio is never given to Claude, so no Read rule is needed. Spoken notes deserve the same review before sending as typed ones.

## D344: Recording clicks on empty space make point notes with a click-time crosshair shot (2026-08-04)
Extends D343.
Amended by D345.
- **Decision.** While recording, a click hitting no element becomes a point note: page x/y (converted via current scroll with `annPointXY`) plus a 480×360 crop with a crosshair burned in (`shotEncodeMarked`), taken immediately. Element and point clicks interleave with no mode switch. Send-time capture skips points. `shot` starts as `null`. The preamble keeps its opening "The user annotated " for `stripAnnBlock`. Point shots use the existing SHOTS Read grant.
- **Why.** Dropping background clicks lost page-level remarks ("big gap here"). The owner explicitly asked for no capture-mode toggle (OpenPointer's design). A point has nothing to re-measure later, so its moment must be captured at once. An in-DOM marker is invisible to Claude reading the file. A forked encoder beats a `mark` argument every other caller passes null.

## D345: Manual composer gets point notes: background or Alt-click, with a flipping anchor chip (2026-08-04)
Extends D344.
Amended by D346.
Superseded by D347 (in part).
- **Decision.** Background click opens the composer pinned to the spot. Alt-click forces the spot even over an element (crosshair cursor while Alt is held), in both the composer and the recorder. Every click builds both readings, and the composer's anchor chip names the target and flips to the alternate (`annDraftAlt`) when both exist. Point crops are taken at save time, awaited in `annCommit`.
- **Why.** The composer swallowed background clicks and could not say "this spot on the button". The gesture picks the target, never a mode toggle. Composers hold the pane still, a cancelled composer should cost no capture, and auto-send would race a fire-and-forget capture and ship `shot: null`. Rejected: a mode toggle, background-only points (leaves the owner's actual case unreachable), and a non-flipping label.

## D346: Voice is a composer input committing via annCommit; walkthrough auto-sends (2026-08-04)
Extends D345.
- **Decision.** A 🎙 in the composer records one note and commits through the same `annCommit` as Enter, including auto-send. Typing while recording cancels the recording. Closing the composer discards it. Transcribed text appends to the draft. Results apply only if the draft (or its flipped alternate) is still open. The walkthrough (`annrec`) auto-sends once `annRecAssign` lands words, never over a live run or typed draft. Mic styles are duplicated inside the shadow root (`ANN_LAYER_CSS`), keyframes included.
- **Why.** Three owner modes would have meant three toggles; instead the gesture picks the target and the composer picks the input. One commit path means typed and spoken notes cannot differ. Typed wins because the user changed their mind. The walkthrough's missing auto-send was an oversight. Rejected: a global voice mode, fill-then-press-Enter (the owner asked for auto-send), and a voice-activity auto-stop (a tuned constant where a second tap is unambiguous).

## D347: Visible `#anntool` Element/Point picker; Alt inverts; transcriber warmed at start (2026-08-04)
Supersedes D345 (in part).
- **Decision.** A two-seat radiogroup `#anntool` shows only while comment mode or a recording is armed. The selected tool decides what clicks pin, and Alt inverts it (`(annTool === "point") !== e.altKey`, shared with the cursor). Background is always a point. The tool is session-local and sticky, never a URL param. The picker is gated and removed with `#annbtn`/`#annrec`. `annWarmTranscriber` loads the default ASR model (explicit capability) at record or mic start, opportunistically and never awaited.
- **Why.** Owner: the UX for switching element and point "is not there". A modifier key is undiscoverable, and during a recording there was no route to a point note at all. A param would re-arm stale state, as in D46's bug. Alt stays as the fast path. A cold model's cost landed at Stop, when the reader waits. Naming the capability avoids the D321 text-runner fallback. A floating toolbar was rejected because it needs dual shadow rendering.

## D326: Files open with the companion sidebar open by default; nothing about it persists (2026-08-04)
- **Decision.** Absent `_side` means open on files as well as folders, and shut is `_side=off` (`PANE_SIDE_OFF`). The default is the leading companion or nothing: it waits for a pending leader, including a condition-gated own companion like `claude`. Named deep links resolve immediately; an unhonourable request falls back to the default. Width lives in a module store (`lib/side-store.ts`), with no storage. `_side` is stripped from the session sidecar on write and ignored on read, and stripped from recents (bookmarks keep it). The folder pane gets the same leader rule.
- **Why.** Owner: "we don't want any persisted preference… always open at a fixed 30% size on page refresh." This overturns the file/folder `_side` asymmetry and LSN-3's persistence of `_side`: one file wore a sidebar for months and a refresh could not undo it. Opening a settled follower (cached Git) then swapping to Claude changed content under the reader. Strip plus ignore self-heals old sidecars with no migration.

## D324: /apps live preview iframes mount only near the viewport and unmount when past (2026-08-04)
Amended by D325.
Amended by D365.
- **Decision.** Each live-preview thumb has its own `IntersectionObserver` (`useNearViewport`) rooted at the `.apps-page` scroller with an 800px `rootMargin`. It mounts the iframe just before view and unmounts it well past. The callback reads the last batched record.
- **Why.** `loading="lazy"` defers only the first load, so every scrolled-past card kept a live page and JS runtime forever. The grid scrolls inside `.apps-page`, so a document root cancelled the margin. Rejected: `content-visibility: auto` (keeps the document alive) and virtualization (heavier, unmounts cheap png cards).

## D325: Cards with a preview.png swap to the live app on hover and back on hover-end (2026-08-04)
Extends D324.
- **Decision.** In `AppPreviewCard` (Home strip and /apps), hover mounts the iframe beneath the png. The png fades after the iframe's `onLoad`. Mouseleave unmounts the iframe. Hover mounts are also gated by `useNearViewport`.
- **Why.** The authored still is the chosen and cheapest resting frame, and hover is the natural "show it running" gesture. Layering means no blank frame. Hover is a lease. Rejected: swapping `src` (loses the layering), keeping the iframe after hover (defeats D324), and a hover-intent delay (unneeded so far).

## D327: /api/ai keeps in-memory usage counters; /ai-models gains a Usage tab (2026-08-04)
- **Decision.** One hour of 10-second buckets, in memory, per process, labelled "counting for …", never "today". `record()` takes the model's own `usage` at the terminal frame on all four exits. Local workers report `input_tokens` from their tokenizer. Failures are counted by kind only, never folded into completions; bad requests and 409-still-loading are not failures. The Claude/local split uses the `/` id seam. The tab shows bars, and failures are not error-styled. Cost is an estimate from a page-state $/M output tokens box (default 1).
- **Why.** Nothing showed whether the AI was running, how fast, or working. Failure kinds point to different fixes, and one total is not actionable. Tokens/second explains CPU-landed models. Rejected: reusing the durable call log (the most expensive way to answer "last fifteen minutes"), estimating tokens ourselves (would disagree with reported usage), a built-in price table (goes stale silently), and persisting the rate (a guess would look like a setting).

## How to continue this project: do not re-litigate D1–D18 unasked (undated)
- **Decision.** Read `SPEC.md`, `ARCHITECTURE.md` and this log first. Decisions D1–D18 are not to be re-litigated unless the owner asks.
- **Why.** The source states this as a standing instruction and gives no further reason.

## D328: Environment failures get plain words, a help link and a copyable report (undated)
- **Decision.** Failures are classified, in a tested order, into the download page's own four cases (`notfound`/`login`/`limit`/`raw`), deep-linked there. A copyable block leads with what the app was doing, then install path, version, platform and the verbatim error (never reworded). The card is warning-toned. It is full-size on the empty boot page and under the builder composer, compact in toasts. The preview keeps `RegistryFixNotice` instead. `template_error` is finally read, and a partial registry failure is toasted once per distinct error.
- **Why.** Errors named endpoints ("HTTP 500") or said nothing, though each is fixable in a minute. Two vocabularies for one problem mislead. A signed-out Claude also matches "not found", and "install Claude Code" is the worst advice there. The copied block is what users paste into an AI or an issue. Rewording makes errors unsearchable. The app is running; something beside it is not. A one-click fix beats a report when someone present can act.

## D331: Foreign-hosted embeds get `IS_FOREIGN_EMBED`; Browse contents navigates the top window (undated)
Amends D81.
- **Decision.** The flag is set by climbing ancestors at module init, like `IS_PANEL_PANE`: true when no ancestor pathname is under /explorer. A cross-origin ancestor answers false. Under it, the chip assigns the top window to `viewUrlForFsPath` instead of switching the embed's `_mode`. Explorer surfaces keep D81's in-place switch.
- **Why.** Owner: navigating only the right panel was wrong. In a foreign host, the switch turns a chat column into a chrome-free listing and hits D282's no-way-back dead end; a top navigation keeps Back working. An external site must never have its top window steered. `urlForFsPath` would stamp the embed prefix. Rejected: postMessage to the host (two ends for a one-end decision, and every future host would need the listener), and top-navigating in all embeds (kills D81's case).

## D332: Canvas workspace drops its header strip; only the push-failure banner remains (undated)
- **Decision.** No back button, name, sync pill, "Open local files" or local-wins note: two full-height panes. The status poll keeps feeding the error banner and watcher self-heal.
- **Why.** Owner: "let's remove the top bar". Back is the browser's (PT-13b), the name is in the URL, and local files are reachable elsewhere (D331). A permanent caveat about a rare event belongs at the moment it bites. Three of the pill's four states were reassurance, and failure still shows. Rejected: overlay or hover chrome.

## D329: Per-file session restore is removed outright, both writing and reading `lastSession` (2026-08-18)
Supersedes D84.
- **Decision.** `/api/session`, `server/session.py` and the session hooks are deleted. `_is_file_mount_safe` moves to `server/common.py` for `/render`. `stripSessionParams` and the `_side`-never-persisted rule survive in `session-params.ts` for Recents. A bare URL opens a file at its defaults; bookmarks and Recents are the chosen ways back to a view. `StatView`'s `ready` gate is gone. There is no migration: stale `lastSession` keys sit inert. SPEC §21 is kept as a tombstone.
- **Why.** Owner instruction to remove restore altogether. Keeping only the tracking `PUT` would be a write-only log no code reads ("a key the app no longer reads is not harmless"). Recents would otherwise persist every sidebar close. Dropping the gate makes the cold-mount stall unreachable. Stripping stale keys would touch nine writers, and a purge pass would eagerly rewrite every user's sidecar, both for no functional gain. §21 ids are cited elsewhere and must resolve.

## D333: Canvas previews via an in-interpreter list shim; spaces in new names become underscores (2026-08-18)
Amended by D364.
- **Decision.** With our own interpreter, `_fused_canvases_list.py` (spawned like `_fused_token.py`) lists lite collections. In the same call it resolves previews: public https as-is, the `fused_uploaded_preview` sentinel signed via the control plane, otherwise null. Entries gain `preview_url` and `updated_at`. It honours `FUSED_ENV` and keeps the 401 re-auth sniff. An external CLI keeps bare names. Whitespace in new names becomes `_`.
- **Why.** `fused canvas list` prints bare names, so cards were monograms. Per-card endpoints would repay the fused import, and an `<img>` cannot send X-Fused. Ignoring `FUSED_ENV` lists a different environment than pull/push. Spaces made Create gray out.

## D334: Spawned Claude sessions get a `fused` CLI wrapper on PATH, pre-allowed `Bash(fused:*)` (undated)
- **Decision.** `fusedcli.export_fused_cli_env` writes a `fused` wrapper under `home_dir()/fused-bin` around the resolved CLI. It prepends that dir to the server PATH and publishes `FUSED_RENDER_FUSED_CLI_DIR`. The wrapper defaults (never overrides) `FUSED_ENV` to `workbench_env()`, and unsets PYTHONHOME/PYTHONPATH for external CLIs. Only when the wrapper exists, the claude template adds `Bash(fused:*)` and a prompt note: run bare `fused …`, never `fused workbench login`/`fused cloud login`, and never hand-push inside a canvas clone.
- **Why.** Sessions should push work themselves rather than describe commands. The packaged app has no `fused` on PATH and carries bundle-scoped Python vars. Without the env default, a bare push would target a different environment than the iframe shows. The full CLI is allowed because the sync loop already pushes unprompted. A read-only allowlist was rejected for re-creating the friction. Login hangs a headless session. A second pusher races `_SyncManager`. An undisclosed tool is never called (D235), and promising a missing command is worse than silence.

## D330: Cmd+Z undoes a Trash delete, since the server names the Trash destination (undated)
Superseded by D335 (platform half).
- **Decision.** `_move_to_trash` returns `trashed_to`, and a trash delete joins the `lib/fs-undo` stack as an ordinary symmetric rename pair. The `"delete"` kind exists only for toast wording, never in the undo mechanics. Hard delete, copy-paste, duplicate, new file/folder and compress stay excluded. Only macOS same-device local paths are undoable. The Finder fallback (cross-device) is recoverable but never recorded, because we did not name the destination. Mounts get 501 (trash unsupported). Undo is in-memory and session-scoped. Recents are not restored.
- **Why.** The old premise ("a restore we do not own") was wrong: we compute the `~/.Trash` destination ourselves. A destination we cannot name must not be recorded as a pair. Asymmetric ops have no good redo meaning. Trashing on a mount would pull the whole file through the kernel. Finder's "Put Back" does not apply to our plain renames.

## D335: Every desktop platform gets a recoverable delete (macOS Trash, XDG trash, Recycle Bin) (undated)
Supersedes D330 (platform half).
- **Decision.** Six cases (SPEC FS-17). macOS local: undoable. macOS cross-device: recoverable via Finder. Linux same-device XDG trash: undoable. Linux `EXDEV`: 501, hard-delete fallback. Windows Recycle Bin (`SHFileOperationW`): recoverable, not undoable. Mounts: 501. Only `_TrashUnsupported` may invite a hard delete; a failed trash is 500. `POST /api/fs/trash-move` renames and manages `.trashinfo`, with all `_fs_rename` guards and a realpath check. `applyFsOp`'s only kind branch picks it. The XDG spec's ordering is followed (claim `.trashinfo` with O_EXCL first).
- **Why.** Windows and Linux do have OS bins, so falling back to hard delete erased files the OS would have kept. Undoability turns on whether we named the destination, so Windows needs no new rule. A cross-device copy would make delete the most expensive operation in the app. A plain rename would leave the XDG sidecar behind. Windows erases permanently on network/FAT/quota and this is documented. `ctypes` was chosen over pywin32 as the smaller change.

## D336: Failing canvas pushes keep the full CLI transcript and offer "Fix with Claude" (undated)
- **Decision.** `error_detail` keeps every non-empty output line of the failing push (cap 50), cleared on success. The strip renders it. `POST /api/canvases/fix` spawns a detached `auto`-mode session on the clone via `spawn_helper`, primed with the transcript plus rules: validate with `fused workbench canvas validate .`, never `canvas push`. It returns 409 when the push is not failing. `active_fix_run_id` + `fix_lock` guard double-clicks server-side. The chat iframe attaches via `?run=`.
- **Why.** `cli_error()` kept only the last line ("4 error(s)"). Rewording errors makes them unsearchable (D328), and a one-click fix beats a report. A hand-push races the watcher and `--no-validate` defeats the session. The watcher's normal push closes the loop. Rejected: `--no-validate` sync (ships broken canvases; the owner chose fixing), prompt-only (needs a chat already open), and client-side liveness polling (racy; a 45s grace window misreads a slow validate).

## D337: The Fused workspace default moves from ~/Documents/Fused to ~/Fused, migrated on start (undated)
Superseded by D359 (sidecar-subtree move).
- **Decision.** The default is `~/Fused`. `FUSED_RENDER_DIR` still wins and opts out of migration. `workspace_migration.py` runs at both process entry points before `seed.ensure_fused_dir`, never from `create_app`; in the menu-bar app it runs in `main()` before the run loop, because the pin caches its path early. It `os.rename`s the folder and rewrites absolute paths in app state (community installs, bookmark/recents URLs, scheduled targets, `pin.json`). It acts only when the source exists and the destination does not, deletes nothing, swallows failures, and re-runs bookkeeping until healed. Template `appenv.py` keeps its own copy of the default (stdlib-only).
- **Why.** iCloud Desktop & Documents sync churns `.git` in eight working trees and can evict objects to `.icloud` stubs. macOS has no supported per-folder exclusion, and `.nosync` or symlinks are unacceptable defaults. `~/Desktop` is synced too. A side benefit: `~/Fused` is outside TCC-protected folders. Moving a user-chosen location is worse than leaving it. Rename avoids half-copied repos.

## D338: Canvas sync becomes two-way: per-file three-way merge against a persisted base (undated)
Amended by D339.
Amended by D342 (as the source cites it; the phase-1 ranking work is D341).
- **Decision.** One `GET /collection/by-name` gives a manifest (per-UDF `udf_body_hash` + stamps), probed whether the clone is clean or dirty and before every push. Server hashes are compared only server-vs-server; local changes use our own md5 base, stored in `<canvases_root>/.sync/<name>.json` outside the clone. When dirty and remote moved: an untouched local file takes remote, a changed local wins, a local delete stays, and no base means local wins wholesale. Merges extract via the `_fused_canvas_zip.py` shim with a reimplemented path sanitizer. An external CLI keeps old behaviour.
- **Why.** Pushing after suspended polling silently destroyed workbench edits. `collection.last_updated` does not bump on UDF edits, and `pull --dry-run` downloaded the whole bundle every 10s. `pull --force` deletes unknown in-clone files. A post-push blind window is accepted. Rejected: focus-baton half-duplex (finicky, misses other tabs) and If-Match on push (a backend project). Follow-up: the workbench must lift its embed-mode autosave block.

## D339: Three guards on D338's merge: echo guard, pre-overwrite trash, validation rollback (undated)
Amends D338.
- **Decision.** Echo guard: a probe matching a recently superseded manifest (within `ECHO_WINDOW_S`) is a stale writer and is re-pushed, never pulled. After the window it is honoured as a deliberate revert. Trash: every merge overwrite/delete, and a whole-clone snapshot before `pull --force`, is copied to `.sync/trash/<name>/<ts>/`, pruned to `_TRASH_MAX`. Validation: after an applied merge, run `fused canvas validate`. Failure rolls back file by file and leaves the clone dirty so the push re-asserts local. "Can't run" counts as valid.
- **Why.** A stale tab's last-writer-wins autosave resurrected old state and deleted a local file. Trash makes the next logic hole "restore", not "gone". A per-file merge mid-rename produced an unpushable clone; a merge may never manufacture a state nobody wrote. A broken CLI must not wedge every merge. Server-side optimistic concurrency is the right long-term fix, but it is an app-repo change; these guards ship now and stay correct under it.

## D340: Canvas clones are seeded with a CLAUDE.md (skills, sync rules) and a .fusedignore (undated)
- **Decision.** Each clone gets a CLAUDE.md naming the `fused:*` skills: stop and have the user run `fused claude plugin add` if missing, never hand-push or pull, and validate after structural edits. A self-listing `.fusedignore` keeps both files out of pushes, and both are excluded from hashing and merge reads. They are re-seeded after clone and pulls, so user edits do not survive. Seeding requires the shim.
- **Why.** Sessions otherwise start blind to the watcher and the skills, and hand-pushes race it. The seed must be sync-invisible or it churns. `pull --force` deletes local-only files. Under an external CLI, `pull --dry-run` would diff the seed every poll; a CLI fix is filed.

## D341: Index search filters and ranks on the server; home stops fetching a corpus (2026-08-18)
- **Decision.** `fused_render/index/rank.py` ports the JS ranker, which stays the authority (it alone can rank a live stream). Parity is pinned by a shared fixture asserted in both languages. `search_ranked()` narrows in SQL (a lossless ladder: substring, then subsequence only if needed, capped at 2,000 rows) and then fuzzy-scores in Python. Gitignore filtering happens before the cut. The client fires on the leading edge, aborts rather than queues, never blanks rows, shows a pending note only after 200 ms, and keeps a 20-query memo. `positions` stay client-computed. `/api/index/search` stays as a bridge contract. A biting cap logs at debug and sets `truncated: true`.
- **Why.** The first search took about 2s, shipping 19.8MB, and silently truncated so about 71% of files were unfindable. The owner's criterion is what the user feels. Rejected: a depth cap (hides deep exact matches) and changing the bridge contract. A WARNING on every broad keystroke trains everyone to ignore the log.

## D342: In-folder search uses the index per query; live walk only where the server says (2026-08-18)
Extends D338 (as the source cites it; the phase-1 ranking work is D341).
- **Decision.** `/api/index/rank` returns a `reason` (mount/package/ignored/uncovered/scanning). The client walks only when the server can neither answer nor be made to. `POST /api/index/scan-folder` scans on demand and never errors. Mutations report touched folders for coalesced rescans: name-set changes only, a 20s deferral floor, a 120s deadline, deferred while a covering scan runs, and never on mounts, ignored paths or other filesystems. Both boxes share `instant-search.ts` and never blank the list. The race code and `INDEX_RACE_MS` are deleted; the rank-parity fixture stays.
- **Why.** Racing a second source guessed at facts only the server holds. Without `ignored`, keystrokes would spawn useless scans. Refusals must be durable or the box retries at keystroke rate. Each scan compacts the whole index, so autosave rewrote 571k rows every 2s. Row patching would duplicate the scanner. Kernel walks have wedged mounts here. Ranking and highlighting now run in two languages on the same rows.

## D348: `_nofocus=1` covers every display-only thumbnail; contract moves to platform lib (undated)
- **Decision.** /apps thumbs (`thumbSrc`), `LivePreview` and nested renders in a peeked embed shell stamp `_nofocus=1` with `_preview=1`, inheriting via `ancestorIsPreview`. No shell reclaim guard for cards. The module moves to `@platform/lib/frame-focus.ts`, since two apps use it and app→app imports are forbidden.
- **Why.** Focus inside a same-origin frame scrolls it into view through the embedder, so an autofocusing thumbnail yanked the grid to its row. The pane's mechanism already solved this. A thumbnail is display-only: it records no open and takes no keyboard. The runtime half was verified sufficient.

## D349: MLX Whisper accepts `model.safetensors` with whisper config; tiny.en-8bit Mac default (undated)
- **Decision.** `is_mlx_whisper_snapshot` accepts `model.safetensors` only with at least 2 of `n_mels`/`n_audio_ctx`/`n_vocab`. The match is decisive and early-returns from `loaders()`. The worker symlinks `weights.safetensors → model.safetensors` until the pinned release reads it. `whisper-tiny.en-8bit` leads suggestions, becoming the Mac default.
- **Why.** Newer re-uploads use `model.safetensors` and were refused. That name is also Parakeet's and every transformers repo's. Quantized speech repos leaked into `mlx-text`. Released mlx-whisper 0.4.x reads only the old names. The English-only default is the smallest-first trade, chosen on 2026-08-16.

## D350: Canvas-clone sessions push with the standard CLI, intercepted into the watcher's _push (undated)
Amended by D351.
Superseded by D360 (its plugin-discovery correction).
Amended by D361.
- **Decision.** `fused_render/_fused_cli.py` intercepts matching push argv and runs `_push` server-side (probe, merge, guard). Unknown shapes fall through; `--no-validate`/`--no-ignore` are refused. An env marker set in `_cli_env` prevents reentrancy. Concurrency refusals are `code: "busy"` and never set `push_state "error"`. The watcher holds auto-push while a session is live. The workbench lock uses `agent_active` from a live PID via unbounded `_live_run`. Release requires no run, nothing pending, and a grace window longer than the workbench's ~10s poll; a failed push releases. Without a capability ack, a scrim and banner say the workbench cannot be locked. The workbench plugin is passed via `--plugin-dir`.
- **Why.** A raw push skips the merge guard and wholesale-replaces remote, unrecoverably, then force-pulls its own push back. Every shipping push goes through this file. Transcript-activity grace windows unlock mid-edit. An early unlock lets the workbench flush stale state (the D339 incident). The UI must never imply protection it lacks. Rejected: pausing the watcher, curl affordances, and installing fused globally.

## D351: For a canvas clone, the push shim refuses on no_watcher and timeout, no fall-through (undated)
Amends D350.
- **Decision.** `_post_push` catches `TimeoutError` before `OSError` and returns `_TIMED_OUT`. `_canvas_push.py` refuses on that and on a `no_watcher` 409, telling the session to open the canvas. Fall-through remains only for no `FUSED_RENDER_ORIGIN` or a target outside the canvases root.
- **Why.** Review: a timeout after connect means the guarded push may still be running, so falling through ran an unguarded push concurrently; localhost connect failures are immediate. A `.sync/<name>.json` base can exist without a watcher. D350 made this the standard push path, so `no_watcher` is common.

## D355: /canvases chat annotates the cross-origin workbench as point notes via an overlay (undated)
- **Decision.** The chat is framed directly via `/render` (`chat_only=1`), with `data-fused-annotate-target` on the workbench iframe (the sidebar's contract). `run` moves to the page URL. When the marked frame is cross-origin, `annXO` lays a click-catching overlay (`display: none` when disarmed) over the iframe's box. Every armed click becomes an overlay-relative `kind: "point"` note through the existing layer shape and `annCommit`. The Element/Point picker and hover ring hide. Screenshots come from a cached `getDisplayMedia` tab share (`shotXOPane`), prompted once at arm time. Declining yields notes without pictures.
- **Why.** Cross-origin walls off layer injection, anchors and `shotPane`. Marking the frame without this branch armed a mode whose clicks went nowhere. Embed-shell nesting hides the mark from the parent-scoped lookup. Pins mark screen spots, not canvas content; node anchoring needs a two-repo postMessage seam. Rejected: a local canvas pane (owner: notes would point at our render, not the workbench) and refusing screen capture (the owner wanted pictures).

## D356: duckdb/sqlite grids reload only when their query-building params change (undated)
- **Decision.** Each grid's `fused.params.onChange` listener compares the watched values and reloads only when they change. In `sqlite` the listener is registered after boot-time default stamps.
- **Why.** `onChange` fires for every visible param on the shared host URL. The `claude` sidebar's `annSave` writes `annotations` on every note, so annotating a CSV wiped and rebuilt the table. The fix belongs in the grids: firing for every param is the documented contract, a shared URL is what lets params survive pane reloads, and `annotations` cannot become a reserved `_` param because `params.set` refuses reserved keys.

## D357: macOS quit never returns to C exit(); every quit path ends in `os._exit` (2026-08-19)
- **Decision.** After `quit_ready` (or its hard deadline), the process dies by `os._exit`, skipping atexit, Python finalization and `__cxa_finalize`. `_terminate` drops `rumps.quit_application()`. The AppKit delegate hard-exits instead of `NSTerminateNow` or `replyToApplicationShouldTerminate:`, and `reply` is kept only as a last resort. The `QUIT_APPKIT_REPLY_WAIT_S` backstop hard-exits. duckdb's default connection is closed as hygiene, not as the fix. `begin_quit` takes an `on_claim` hook so the relaunch spawn precedes death. The log flush runs on a daemon thread bounded by `QUIT_LOG_FLUSH_S`.
- **Why.** The 2026-07-29 crash recurred. pyobjc releases the GIL, and duckdb's import-time global connection destructor aborts in `exit()`. Measurements showed the surviving Python reference, not the close, decides the outcome, so closing handles is unwinnable whack-a-mole (about 20 sites, plus GDAL, pyarrow, torch). `_exit` is safe only because teardown already completes explicitly and in order. An app AppKit never hears back from cannot be quit. `logging.shutdown()` can hang on a held handler lock.

## D358: Workbench canvases becomes primary nav when signed in; login state is a shared store (2026-08-19)
Amended by D372.
- **Decision.** A "Workbench canvases" row under Tasks shows when `logged_in` alone (not `cli_found`). The renamed settings-menu entry stays, and `prefsActive` excludes `/canvases`. `active` is an exact `/canvases` match. `apps/canvases/logged-in.ts` is a shared store: 60s self-poll, the page publishes every status, a failed poll is not a sign-out, and a 401 records a `creds_stamp` discounted until credentials change. It is imported directly, not via the barrel.
- **Why.** Signed in, canvases is a main destination, not setup. A missing CLI is explained by the page. The menu is where people look by name. A cached one-shot probe misses mid-session logins. `logged_in` only checks that a credentials file exists. The barrel would bundle the sub-app.

## D359: The per-file sidecar and every feature it backed are deleted, with no migration (2026-08-18)
Supersedes D83, D205 (the sidecar), D100 (comments log), D337 (sidecar-subtree half).
- **Decision.** The path mapping (`sidecar_path`, the `appenv.py` mirror, `runtime.js` helpers, `sidecar_root`) and the `fs_mutate` mkdir carve-out are removed. Claude's session list is the `~/.claude/projects` disk scan alone. Revert loses its pre-revert stash and says it destroys the only copy. Annotate comments live only in the URL. Bookmark history is gone (SB-7 retired). Slides/docs/excel/latex/usd use in-page defaults. Writability probes go. Existing sidecar trees are never read, written or purged. D337's migration now moves only the folder and app state.
- **Why.** Owner, after a full audit: abandon all of it; the file must not exist. Rejected: migrating any feature to a new store (declined per feature), keeping mapping helpers (a dead contract), purging users' trees (an eager rewrite to no functional end, D329's reasoning), and keeping the sidecar rename (work for nothing, and its mapper is gone).

## D360: Workbench skills come from an app-owned clone, given only to canvas-clone sessions (2026-08-19)
Supersedes D350 (its plugin-discovery correction).
Amended by D363.
- **Decision.** Plugin discovery under `~/.claude/plugins` is deleted. `fusedio/skills` is shallow-cloned over HTTPS into `home_dir()/workbench-skills`; the plugin `workbench` keeps its name (the skill prefix). The fetch runs on `POST /api/canvases/clone`, never pre-bind. It is staged and validated (`_is_loadable`), refreshed every 6h when loadable and retried every 60s when not, via `fetch` + `reset --hard` with no fork. `agent.py:_plugin_argv` adds it only for targets inside the canvases root (realpath/normcase/commonpath, exported `FUSED_RENDER_CANVASES_DIR`). `FUSED_RENDER_WORKBENCH_PLUGIN` is a dev override.
- **Why.** Directory shape cannot tell uninstalled from installed; the app resurrected a removed plugin. The skills mean nothing outside a clone. A pre-bind clone can get the server killed at 20s. One interval left first-time failures six hours from working. Rejected: `claude plugin install` (leaks into every session, mutates config without consent).

## D361: Remote-poll leg is held while a Claude run is live; `_pulling` marks only writes (2026-08-19)
Amends D350.
- **Decision.** The poll leg skips while `agent_run_id()` is live, without stamping `_last_pull_poll` or rotating `_remote`, so it fires right after the run ends. The first-look baseline is exempt (`_baseline_pending()`, which also checks the shim). `_pulling` wraps only the writing halves (`_pull_writes()`, `_force_pull`/`_apply_legacy_pull`) and clears in `finally`. The seeded CLAUDE.md is updated.
- **Why.** This supersedes D350/D354's reasoning that the leg must keep running. Files moving under a session is the hazard the lock exists to prevent, and every pull flickered the workbench read-only. Gating the first look would leave no merge base, so merges degrade to local-wins wholesale. Wrapping probe-and-decide flickered even for unchanged remotes. Accepted: workbench edits arrive at the next pull or push, merged by D338.

## D363: Skills fetch also fires on canvas open; seeded CLAUDE.md forbids walking outside (2026-08-19)
Amends D360.
- **Decision.** `_kick_workbench_skills()` runs from both `/api/canvases/clone` and `/api/canvases/sync/start`, off-thread, one in flight, swallowing errors, with rate limits in `skill_plugin._attempt_due`. The missing-skills fallback is a hard boundary: no recursive walk over `/`, home, `~/.fused-render` or the source tree; never touch `~/.fused-render/mounts`; if the folder cannot answer, say so and stop. Tests stub `skill_plugin._git`.
- **Why.** With fetch only on clone, canvases cloned earlier (nearly all) never got the skills. Opens are awaited before render, so the fetch must not block. Startup fetching was rejected again (D360). Without skills, a session ran `find /` and walked `~/.fused-render`, wedging every rclone NFS mount, so the text must prevent the walk, not discourage it. Tests were doing real network clones.

## D364: The canvases list stops signing preview images; the client batch-signs them afterwards (2026-08-19)
Amends D333.
- **Decision.** `GET /api/canvases/list` uses a public https `preview_image_url` as-is and reports `fused_uploaded_preview` as `preview_pending: true`. The client then calls `POST /api/canvases/previews` (`_fused_canvas_previews.py`), unawaited, tracking asked ids in a ref. It signs on an 8-thread pool with headers generated once, under the `X-Fused` guard, capped at `PREVIEWS_MAX_IDS = 500`. A failed signature yields null (monogram). A failed batch is retried on the next refresh. The external-CLI path answers `{"previews": {}}`.
- **Why.** Sequential signing (~0.93s each) made listing latency scale linearly with canvas count, for decoration: 2.21s warm, and a 20-preview account would wait about 18.6s. Nothing on the page needs a thumbnail to be usable. Concurrent token refreshes waste work and trip rate limits. POST is used because a long id list overflows query strings. Rejected: parallel signing inside the list (still blocks paint), dropping previews, and caching signed URLs (they expire). A listing TTL cache is orthogonal and still worth doing.

## D365: App cards without a preview show an empty thumb; AppCard.tsx and dead CSS deleted (2026-08-19)
Amends D324.
- **Decision.** The fallback chain is authored `preview.png`, then live iframe, then an empty `.app-pcard-thumb` box that keeps its shape. Offloaded and queued cards show the empty box too. `AppCard.tsx` (with `hueFor`) and the home.css rules orphaned by #359 are deleted. Scope stops at home.css; canvases cards keep their own monogram.
- **Why.** User request to remove the letter placeholder. The monogram added nothing the title, tag and folder did not already say, and at grid scale it read as a placeholder pattern. D324's real requirement (an offloaded card is indistinguishable from a no-entry card) still holds, and a blank panel inside a complete card does not read as broken. A repo-wide dead-CSS sweep is a different task.

## D366: MLX Whisper VAD packs speech into ≤29s clips and maps timestamps back per join (2026-08-19)
- **Decision.** Packing lives in `runners/vad.py`. Regions are concatenated up to a 29.0s budget; a longer region passes alone and is never split. Segment endpoints map back independently via `vad.original_start` and `vad.original_end` (a join is the next region for a start, the previous region for an end). Progress uses the end mapping. `speaker_for`/`assign_speakers` take `spans=` to mask scoring to speech intervals; `None` (default, and for empty regions) scores the whole span. `parakeet_mlx` keeps per-region decoding.
- **Why.** mlx-whisper pads every call to 30s, so per-region calls made `vad: true` cost 15s more on a 3.6-minute file: a parity defect with faster-whisper's `collect_chunks`. Rejected: span-merging (puts silence back, where Whisper hallucinates) and `clip_timestamps` (still pads per range). 29 avoids a near-empty second pass. A shared mapping stretched segments across dropped pauses and misattributed speakers. Parakeet has no fixed window, so packing would gain nothing.

## D367: A model complete in the Hub cache loads with local_files_only and no network call (2026-08-19)
- **Decision.** Downloads try the cache first. `_record_fetch` writes `.fused-fetch-<commit>.json` with the scope and the listing's file names, verified on disk; a shortfall writes none. `_cached_path` serves only on matching commit and scope with every name present and settled. The fallback is pinned to the returned sha. The filesystem is checked before calling hf. `Cancelled` is never "not cached" (`_NOT_CACHED = (OSError, ImportError)`). Staging names use pid plus a random token. Unrecorded caches take the old path once.
- **Why.** Cached bring-ups spent ~480ms on Hub traffic against ~14ms of loading. Accepted trade: a cached model will not pick up newer revisions, since weights changing under a chosen name is worse; offline works. `HF_HUB_OFFLINE` is process-wide. hf's completeness check is a no-op for our fetches. Scope varies by engine. Recorded names keep "Download again" as a repair. Stop must never start a download.

## D369: /canvases cards drop border and monogram; the preview image is the card (2026-08-19)
Amended by D370.
- **Decision.** Canvas cards have no border or surface; the preview thumbnail is the card, with a three-line body (name, UDF count or clone hint, `Last modified`). The modified date falls back `mtime ?? updated_at`, the same field the sort uses. The thumb keeps one hairline border, and hover moves to the thumb border and name colour.
- **Why.** At grid scale the monograms were a wall of letters competing with real thumbnails. Same rule as D365 for app cards: a missing image shows as missing, never as decoration. Light mode needs the hairline or pale previews have no edge. A date the card would not show made the sort order look arbitrary. Rejected: the `cloned` pill (restates the stat line), `object-fit: contain` (letterboxing brings the plate back), and the narrower grid (titles truncated).

## D370: A canvas with no preview shows one map tile per UDF in the workbench's grid layout (2026-08-19)
Amends D369.
- **Decision.** With no uploaded preview, a canvas shows the hosted gallery's map tile once per UDF (capped at 16), using the workbench's own layout table. The count (`n_code_udfs`) comes from the `udf_ids` that `lite=True` listing already returns, with the same exclusions as the workbench (notes, widgets, app nodes). A local clone's count wins when they differ. Zero UDFs shows "No UDFs present in the canvas". The tile PNG is vendored, not hot-linked.
- **Why.** "No preview" made most real cards read as empty boxes. A count different from the workbench's is worse than none. The count costs no extra round trip, which D364 forbids for decoration. The local clone includes unpushed edits. The app runs offline, so the tile must not depend on S3. Rejected: generating thumbnails locally (a real feature that competes with uploaded previews) and varying tile crops (the user chose the workbench's plain repeat).

## D371: A chat task opens the file its pane was on, read from `<live-app-state>` (2026-08-19)
- **Decision.** The task target is taken from the transcript's leading `<live-app-state>` block, parsed as JSON: its `entry`, else the url's `_file` param, else its `path` param. It is used only while that file still exists; otherwise the folder is used. Scheduled entries keep their own target.
- **Why.** The transcript `cwd` is always a folder, so tasks opened the folder even when the chat was about one file. The per-file sidecar is being retired (D335). `_file` must outrank `path` because `path` names our template. Only a leading block counts because later tags may be human-typed. Rejected (Akshil): a new machinery tag (new wire surface for a fact the block already states) and a session-to-file index (D335's sidecar under another name). The block also works for transcripts already on disk.

## D372: The nav says "Canvases"; the page heading and tab title say "Workbench Canvases" (2026-08-19)
Amends D358.
- **Decision.** All sidebar sites use the label "Canvases". The `/canvases` `<h1>` says "Workbench Canvases", and the document title follows the page, not the nav.
- **Why.** Next to the one-word siblings Home and Tasks, the qualifier was noise, since there is no other kind of canvas on this machine. It still belongs where "whose canvases are these" is a real question: on the page. A tab title that disagreed with the page heading would be the one visible naming conflict. D358's rule that the label is the same everywhere still holds.

## D373: The seeded canvas CLAUDE.md is re-seeded every time a canvas is opened (2026-08-19)
- **Decision.** The canvas `CLAUDE.md` is rewritten on `POST /api/canvases/sync/start` (open), not only at clone and after a force pull. The file is a maintained artifact, so local edits to it are not kept.
- **Why.** Seeding only at creation meant existing clones kept the old text forever. Clones from before D360 still named the stale `fused:*` skills, which load cleanly and teach outdated formats, a silent failure. Open is the only hook that reaches an existing clone. Rewriting causes no sync churn because the file is excluded from fingerprints and pushes (`_SYNC_IGNORED_BASENAMES`, `.fusedignore`).

## D374: Opening a canvas disables the stale `fused@fused-marketplace` plugin, only that exact id (2026-08-19)
- **Decision.** On canvas paths, after the workbench-skills fetch, `enabledPlugins["fused@fused-marketplace"]` is set to `false`. This happens only when the key exists and is truthy, matches that exact id, and never deletes the entry. The write takes `config_lock()`. It is git-committed only if `~/.claude` is already a repo.
- **Why.** Users installed that plugin because the app told them to, and its stale skills outranked the current ones. Global config mutation is still refused for installs (D360). Retiring our own footprint is the opposite case, done in the narrowest reversible way. `false` is what the Preferences toggle writes, so one click undoes it. Other plugins from the same marketplace are not ours. Writing `false` for an absent key would claim an install that never happened. Without the lock, a concurrent write loses data. An unattended open must not `git init` the user's home. Tests must never write to the real config.

## D375: Seeded CLAUDE.md puts skills first, names the Skill tool, and trusts `workbench:` only (2026-08-19)
- **Decision.** The skills section opens the file. It tells the model to call the `Skill` tool and maps each skill to its trigger (`canvas-toml` always before the first edit). It explains why the files can't be edited from appearance alone, and forbids skipping a skill because a change "looks small". `workbench:` is authoritative, `fused:` matches are stale, and the folder fallback applies only when no `workbench:` skill exists.
- **Why.** D373/D374 put the right skills in place but did not make the session load them. The section sat near the bottom, named nothing to call, and its fallback ("or listed under a different prefix") gave the stale plugin permission to win. The text and D374 are independent on purpose, because a plugin can be re-enabled by hand. The D363 boundary paragraph stays with the fallback it guards.

## D376: Read-only project folders sync in a manifest mirror; bundled folders key on package path (2026-08-19)
Amended by D630.
- **Decision.** If a project folder is not writable (tested by creating a file, not `os.access`), `uv sync` runs in a persistent mirror at `<venvs_root>/<key>.src` (`_sync_root`). Source manifests overwrite the mirror, and its lock is dropped when `pyproject.toml` differs. `gc()` reclaims mirrors with their venvs. Folders inside the app are keyed relative to the `fused_render` package (`_venv_identity`).
- **Why.** On an AppImage every model download failed because uv writes `uv.lock` into a read-only squashfs. `os.access` misreports ACL-protected Windows `Program Files`. Keeping the mirror avoids re-resolving torch each build. A widened version ceiling invalidates nothing, so a stale lock would never refresh. The AppImage mount path changes every launch, so absolute-path keys re-downloaded gigabytes. Accepted: installed copies share one venv per runner. Rejected: staging runners into home, `--frozen` (manifest edits become hard errors), and normalising mount paths (a guess). D630 moved venvs to `<project>/.venv`; bundled folders keep this.

## D377: One overview screenshot per send, with a lettered badge at each pending comment (2026-08-19)
- **Decision.** A send captures one pane overview with a letter badge burned in at each pending note's spot, typed or spoken. This replaces per-note element crops and point crosshair crops. Each note's `label` is stamped once at send. A note whose spot can't be found goes out with an `offscreen` reason instead of a badge. The overview rides the pictures block as `kind: "overview"`. Blank-WebGL notices annotate it and never suppress it.
- **Why.** N fragment crops could not show how comments relate. There were two capture paths, and the six-crop cap silently starved later notes. Deriving the letter twice lets the picture and the JSON drift apart. A model told to find a letter that isn't there will hunt for it. Suppressing the only picture leaves the message with none.

## D378: Words spoken before a walkthrough's first click become the message prompt (2026-08-19)
Amended by D380.
- **Decision.** Transcript segments before the first click are returned as intro and seeded into the composer (`annPrefillComposer`). Seeding is not gated on `!sending`, so words wait for the next send. A walkthrough with no clicks seeds the whole transcript. The preamble explains `t` as walkthrough order.
- **Why.** The matcher was attaching the user's overall framing to click 1. A recording with no clicks used to throw its transcript away. `t` was already sent but unexplained, which made it noise.

## D379: A receipt's comment rows open a "what was sent" popup, rebuilt from the wire on reload (2026-08-19)
- **Decision.** Clicking a comment row (no separate button) opens `#sentpop`: the overview, other pictures, each comment with its details, and the exact text sent. On reload it is rebuilt from the stored wire text (`annotationsIn`), using the same builders as the live send. When comments ride the message, screenshot thumbs open this popup. The full-size viewer stacks above it, and Escape closes the viewer first.
- **Why.** The receipt proved something was sent but not what. A separate button looked like chrome. Separate live and restored renderers would drift. The picture belongs with the comments.

## D380: An annotation-only send goes out with an empty message; the canned prefill is deleted (2026-08-19)
Amends D378.
- **Decision.** There is no canned "apply the comments" text. The spoken intro is appended to whatever is already typed (never replacing it), and auto-send fires even when nothing is seeded. A typed draft present when a note is saved no longer blocks the send; it goes along.
- **Why.** The canned words told the model nothing the notes didn't, and they took the place of the user's own words. A draft at save time means the user wants that context sent with the comments.

## D381: Torch runners split into CPU/CUDA/ROCm variants; `auto` installs CPU on non-Apple machines (2026-08-19)
Amended by D416.
Amended by D382.
- **Decision.** Each torch runner has CPU, CUDA and ROCm folders whose manifests differ only in where torch resolves from (uv index pins, plus a Windows-only `cu130` override for CUDA). `auto` picks CPU on every non-Apple machine. Accelerated rows are explicit opt-in, hard-gated by stdlib device probes (no `nvidia-smi`, no caching). Original rows keep their `code`. Variant labels carry the accelerator, and suggestions are aliased (`_SHARED_SUGGESTIONS`).
- **Why.** Linux users silently paid about 2.19 GB of CUDA wheels with or without a GPU, while Windows got CPU with no choice. CPU is about 13x smaller. Venvs are keyed per folder, hence folders. PyPI has no CUDA build of Windows torch. `nvidia-smi` breaks the no-system-binaries rule and is slow per render. Rejected: ROCm faster-whisper (zip-nested wheels, needs system ROCm) and auto-selecting accelerators (owner: silent multi-GB downloads fail worst where users can least diagnose them). D416 removes the torch text rows; Diffusers and CPU-by-default stay.

## D382: GPU probes stop refusing working hardware, and one `available()` call describes each row (2026-08-19)
Amends D381.
Amended by D416.
- **Decision.** CUDA no longer requires `/dev/nvidia-uvm` to exist (only access, if present). WSL2 is detected first via `/dev/dxg` plus the WSL libcuda path. The ROCm render node must be an AMD (`0x1002`) card. A missing device and a permission-denied device get different messages. Each row's `available` and `reason` come from a single probe call. CPU-row notes stop claiming CPU speed where Mac runs MPS.
- **Why.** Each case was a hard gate telling users with working GPUs they had none. uvm is created lazily, WSL2 exposes none of the Linux nodes, and an Intel iGPU node passed the AMD gate, costing a 6 GB install that then failed. Two probe calls could straddle a device change and produce "unavailable" with no reason. Rejected: dlopening libcuda (loads a driver on a per-render path) and a warning instead (the row was disabled, not warned). Unverified on real NVIDIA/WSL2 hardware.

## D383: The ROCm image row warns a long render can stall the desktop; documented, not mitigated (2026-08-20)
- **Decision.** The ROCm Diffusers row's note says a long render can stall the desktop. The account lives in `registry.py`. Text rows are not warned.
- **Why.** A sustained load on an RX 9060 XT caused a ring timeout that wedged the compositor, because compute and display share one ring. The note says "can" because a 90 s render finished cleanly. Rejected: mitigation (fixes live outside the app and are unverified), silent step/resolution caps (undiscoverable to authors), and a note in `pyproject.toml` (it is hashed whole, so existing envs would rebuild).

## D384: Both sidebars close and reopen by dragging the seam (2026-08-20)
- **Decision.** Dragging a seam past its floor makes the panel stick for half the floor's width, then shut (`panel-drag`). The global sidebar and the preview companion column each pass their own floor. Closing never records a width, so reopening restores the previous width. The edge left behind reopens on a flat 32 px pull. Which rule a drag uses is fixed at pointerdown. Buttons are unchanged.
- **Why.** The clamp dead-ended the "less of this" gesture just short of closed, a state reachable only from a button. The half-floor overdrag copies the workbench's SplitView so both apps resist by one law, and scaling keeps the overshoot proportional. Opening only puts something back, so it must not feel stuck. Re-reading the rule mid-drag would flap between the two thresholds. Rejected: a floating chevron for reopen (a gesture that works one way only teaches distrust).

## D385: A fused app exports to one double-clickable `.fused` zip of the whole app folder (2026-08-20)
Amended by D388.
Superseded by D388.
- **Decision.** `export_app_file` zips `manifest.json` plus `files/` mirroring the whole app folder (bundle-v2 shape). The entry page is resolved by the shared `app_entry` rule. Excluded: dotfiles (which may hold secrets), `node_modules`/`__pycache__`, symlinks, `CLAUDE.md`, and (from 2026-08-27) gitignored paths, with loud failure if the oracle fails. `pyproject.toml`/`uv.lock` ship. Limits are 4000 files / 512 MB, with errors on overrun. Export refuses an existing output path. The original RH-11 block on `fused.ai(` was reversed by D388.
- **Why.** An app's identity is its folder (D301), and the opener is a full runtime, so export carries everything rather than doing `export.py`'s minimal per-page scan. Rejected: `.zip` extension (a double-click must land in FusedRender, as with `.bookmark` D99) and per-page export (the user asked for the entire app; the deploy bundle covers one page).

## D387: `.fused` is an owned file type on every platform, with its own UTI not conforming to zip (2026-08-20)
Amended by D390, D396.
- **Decision.** On macOS it has Owner rank and exported UTI `io.fused.render.app`, conforming to `public.data`, not `public.zip-archive`. Windows/Linux associations are included too. An opened app reaches the hub through the normal open recording, not a separate registration.
- **Why.** As with `.bookmark` (D99), without an exported UTI LaunchServices binds unreliably. Declaring zip conformance invites Archive Utility to explode the file, the one interaction the format exists to prevent. Rejected: hiding opened app files from recents (the hub would lie about what ran) and Alternate rank (there is no user default for our own extension). D390 makes `.fused` a registry key. D396 records the `.fused` file, not the extract dir, as the hub identity.

## D388: `fused.ai()` ships inside `.fused` app files (2026-08-20)
Reverts D385.
- **Decision.** The export-time block on `fused.ai(` is removed. The recipient's runtime answers. Without a CLI or local model, the API's own `ai_unavailable` state appears.
- **Why.** The owner clarified that "no edit or claude" meant no editing surface, not no AI. RH-11 exists because hosted pages have no machine behind them, while a `.fused` runs in a full local runtime, and the no-AI case already fails softly. Rejected: an opt-out flag (UI debt for a policy nobody holds) and stripping `fused.ai` calls (silently changing an author's pages is worse).

## D390: A `.fused` renders at its own explorer URL through a `fusedapp` preview template (2026-08-20)
Amends D387.
- **Decision.** `.fused` is a `registry.json` key bound to core template `templates/fusedapp`. The template POSTs internal `/api/appfile/open` and iframes the entry's embed URL. An OS double-click maps to `/explorer/embed/<path>.fused`, and an in-explorer open uses the normal view URL. Amended 2026-09-07 (owner): a top-level embed (`IS_TOP_EMBED`) gets one dismissable strip (name, Open in explorer, Reveal), while framed embeds stay chrome-free. AF-14 (2026-10-13) makes the template an install page.
- **Why.** The URL is the file, with one grammar, and view vs embed come from existing prefixes. The special cases in the codec and winopen go away. Extraction stays server-side because templates may not import `fused_render` (PY-15). Rejected: extracting in the frontend router (it must stay a pure URL codec) and a reader `.py` extractor (a second extractor). The strip exists because a top-level embed otherwise stranded users with no way back.

## D391: Export App File appears on four surfaces (2026-08-20)
- **Decision.** Export appears in four places: the /apps card menu, a hover/focus chip on the card thumbnail, the explorer folder-row menu on every folder, and a preview-header "Export App" button shown only when the page is its folder's app entry. All four call `downloadAppFile`.
- **Why.** Owner ask: right-click-only export was an easter egg. The folder-row item can't be async, and the export route already explains "not a fused app", so it doesn't probe. The header button does probe, because on every html page it would be noise. Rejected: a kebab menu (extra chrome) and probing in the folder menu (a hover round-trip on every folder).

## D392: `transcribe({words: true})` gives per-word timings on MLX Whisper, best-effort elsewhere (2026-08-20)
- **Decision.** `words: true` adds `segment.words` (`{start, end, word}`, keeping the leading space) using mlx-whisper's DTW aligner with its curated heads. Engines without it leave the key off rather than refusing, so pages read `segment.words || []`. Translations never get words. With VAD, a word maps back as a span (`vad.original_word_span`): placed by its packed midpoint and clamped into that region. Inverted words are clamped, never dropped. No per-word confidence. Opt-in. `partial.py` must name the field.
- **Why.** Segments are too coarse for karaoke or seek. Accuracy suits highlighting, not phonetics. Refusing would force the hardware branching AI-10c forbids, and a missing key is detectable. Mapping endpoints separately stretched one word over 25 s of removed silence. A dropped word breaks "words are the segment's complete text". Confidence differs by engine. It costs +40% and changes hallucination pruning. Without the `partial.py` entry, live segments silently lost words. Rejected: a capability table (tautological) and wiring faster-whisper/Parakeet now.

## D393: The spoken walkthrough matches transcript to clicks per word, falling back per segment (2026-08-20)
- **Decision.** `annRecEnd` asks for `words: true`. `annRecAssign` flattens each segment to its words when all are timed, otherwise uses the whole segment, deciding one segment at a time. The nearest-click and intro rules (D346, D378) are unchanged, just applied to finer units.
- **Why.** One segment held three comments, so they all landed on click 1. Word grain splits at the click that interrupted the sentence. No capability probe is needed because D392 makes words best-effort. Rejected: requesting words only when there are clicks (the cost doesn't justify a conditional, and segment count is never read here) and a one-caller helper for flattening.

## D394: Spawned sessions set `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING` so `-p` runs keep history (2026-08-20)
- **Decision.** `spawn_env` sets `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING` with `setdefault`, so the CLI writes the file-history layout `file_history._scan` already reads. There is no backfill, and Bash `sed -i` edits remain unrecorded.
- **Why.** Checkpointing is off in non-interactive sessions, and every run here is `-p`. Snapshots showed "no recorded versions" for files Claude had just rewritten (confirmed experimentally). Settings are not read on that branch, so the env var is the only switch, and putting it in `--settings` would look configured and do nothing. `setdefault` respects a user's explicit `=0` opt-out. Rejected: a `PreToolUse` hook writing our own checkpoints (python spawn per edit, reimplementing cross-session `@vN` numbering, missing the did-not-exist boundary, risk of blocking edits, and it would make `file_history.py` no longer read-only). The variable is SDK-named and undocumented, so it may move, and the call site comment names the gate (`fileHistoryEnabled`).

## D395: Chat previews fall back to annotation note text when the stripped message is empty (2026-08-20)
- **Decision.** `_cli_preview` (and all four preview readers, including `tasks_store`) uses the annotations' `content` joined in `t` order with " · " when `_strip_machinery` leaves nothing. This is a second source, not a wider stripper. Typed text still wins, and pins without notes still yield `""`.
- **Why.** Annotation-only sends have empty messages (D380), so the preview was `""` and `_cli_sessions` dropped those chats from Recent chats entirely. `_strip_machinery` answers "what did the human type". It is duplicated and pinned identical in `tasks_store`, so widening it would change every reader. `ann_notes` is a third copy because templates can't import `fused_render` (D166), and it is pinned by a shared corpus. Rejected: fixing server readers later (the surfaces would silently disagree on a chat's name).

## D396: Exported `.fused` files appear on the /apps hub under a `Fused-App` tag (2026-08-20)
Amends D387.
- **Decision.** /api/apps merges every indexed `.fused` (`exported_apps.py`, one cached index query, silently empty on index failure) with `appfile_recents.json` fed by the open POST. Rows are `kind: "appfile"` with `entry` set to the `.fused` path. Thumbnails come from the payload's `preview.png` on demand, and export captures one via getDisplayMedia if the folder has none. `Fused-App` prints on the card but is not a Repo facet chip. `registered_apps` refuses extract-cache paths. Retired 2026-10-13 by AF-14 (an app file is an installer), except the preview member and `GET /api/appfile/preview`.
- **Why.** The index already holds the files, and /api/apps must serve whatever the index's state. The Repo facet groups by source, and a `.fused` has none. The tag names the thing, not the export act. Live capture avoids baking blank WebGL into the artifact. Extract-cache refusal kills duplicate `linked` cards. Rejected: reusing `registered_apps.json` (it validates folders) and reading manifest names (a zip open per card).

## D397: A `.fused` clones into `local/<slug>`; folder presence alone means "already cloned" (2026-08-20)
- **Decision.** Clone copies through `open_app_file` (no second unzip) into `local/<slug>`, lifting mode bits to 0644 in staging inside `local/` before a same-filesystem rename. If the folder exists, the button reads "Go to local version" and a repeat Clone copies nothing. The slug comes from `_slug` (manifest name, else file stem). No `git init`. From 2026-09-07 the top-level embed strip carries the button too, with a non-persisted dismiss. From 2026-09-17 a confirmed "Clone & overwrite" merges the payload without wiping. AF-14 (2026-10-13) replaces Clone with Install at `app/<slug>`, keeping the slug, staging and no-suffix rules.
- **Why.** Opened apps were a read-only dead end, and this mirrors the showcase clone. Owner: presence, not a record, because records go stale. Accepted: an unrelated folder at that path reads as the clone. Rejected: `-2` suffixes, git init (no upstream), and wipe-then-copy (deletes `.venv` and data). A read-only copy would silently defeat the feature. The manifest name is attacker-controlled.

## D398: A folder's right-click menu shrinks to Reveal and Open in New Tab; copy item relabelled (2026-08-20)
Superseded by D404.
- **Decision.** The single-folder row menu has two items. The file menu gains "Open in New Tab", which opens `urlForFsPath(path)` via `window.open(..., "noopener")`. "Open in Claude Code" is renamed "Copy Claude session command" on all three surfaces. The Compress action code is kept but unreachable.
- **Why.** A folder's common intents sat below eleven rows, including tree-destructive ones a mis-click could hit. The old label promised an action that stopped happening at D306 (it only copies `cd ... && claude`), and a menu item that says "Open" but opens nothing reads as broken.

## D399: Right-clicking an ancestor crumb opens that folder's menu; background menu gains new-tab (2026-08-20)
- **Decision.** Right-clicking an ancestor crumb (`a.path-crumb:not(.last)`) passes its path (`data-fs-drop-path`) to the menu owner, which shows `crumbMenu`, the same as the folder-row menu. The current folder's crumb keeps the bar menu. The listing background menu adds "Open in New Tab" for the current directory.
- **Why.** The bar menu acts on the listed folder, so a crumb right-click offered to create files two levels away from the crumb under the pointer. The bar has only a path, so it names the crumb and lets the owner build the menu. A crumb and a folder row are the same thing.

## D400: The `claude` chat binds to every registry key; `claude/condition.py` decides eligibility (2026-08-20)
Amends D235.
- **Decision.** `claude` is appended to every built-in registry key, after the content views and ahead of `reader`. It leads only on the `/` directory key (D280). `.zarr/` is edited by hand because the most specific key wins without merging. The runtime gate is the only filter: an existing regular file or directory, never under the mounts dir.
- **Why.** Owner call. An extension can't say whether there is something to ask about a file; mp4, duckdb, archives and pdf were all wrongly excluded. The curated list was a second, staler opinion, not a defence. The mount exclusion stops an agent walking and rewriting a remote FUSE tree. Rejected: extending the list as complaints arrive (the same guess with a longer tail).

## D401: An app declares Claude-callable tools in `mcp.toml`, served by `fused app serve <folder>` (2026-08-20)
- **Decision.** App folders list tools in `mcp.toml` `[[tool]]` tables. This app authors (SPEC §43), the `fused` package serves, and the TOML is the seam. Registration goes through `claude mcp add-json --scope user` via the existing config module and pins the CLI the server exported (`appenv.fused_cli_dir()`), never a PATH lookup. The gate is the tagged app page (D301). Pins keep their type and override caller arguments. Drift is reported, not enforced. AI only proposes a manifest. No gating beyond the host's per-call approval.
- **Why.** Local apps with user credentials were unreachable from Claude. Not `openfused.toml`, because `fused` would then treat the app as a project. A PATH lookup could register a stray shim that fails unattended. A pinned `False` turned into a string reads as true. A pin a fabricated argument can override isn't enforced. Rejected: a `metadata.json` section and a generated server per app.

## D402: Hugging Face login drives hf's own device-code flow; the app stores no credential (2026-08-20)
- **Decision.** A Preferences button runs `huggingface_hub`'s device-code login: the POST returns the code at once, a daemon thread polls, and a second POST joins. hf stores the token, `hf_auth.token()` is the one reader, and no `HF_TOKEN` is injected into workers. Logout removes only the active named token (`_logout_from_token`). If `HF_TOKEN`/`HUGGING_FACE_HUB_TOKEN` is set, login and logout return 409 naming the variable. hf becomes a core dependency, force-listed in the macOS bundle.
- **Why.** Anonymous requests get rate limits and no gated repos, and users were sent to a CLI. There is still nowhere to type a secret. hf's `logout()` wipes every token and the git credential. OAuth refresh beats pasted tokens that expire. Not an AI-2 breach: that rule bars ML frameworks, and hf is 16 MB. Rejected: storing a pasted token in prefs (makes the app a credential store), an hf management venv, hand-writing hf's token file, and a paste box (owner call; use `HF_TOKEN`).

## D403: Default model and Hugging Face move to a new Preferences "AI" tab (2026-08-20)
- **Decision.** Both controls leave the Render tab for `?tab=ai`. Render stays the clean-URL default with no legacy rewrite. Gated-repo copy now points to "Preferences → AI". The post-sign-in line "Model downloads and Hub search use this account" and the custody sentence are dropped (owner's call).
- **Why.** Neither control is about rendering, and no single page owns them, since the chat, `fused.ai()` and every download consult them. They are one question ("which model, with whose credentials"), so one tab. It is named for the subject so a third control fits, and "Models" would collide with /ai-models. "Signed in as" plus Log out already states the state. Custody belongs to SECURITY.md and D402.

## D404: A folder row's right-click menu is the full list again; two-item menu only on crumbs (2026-08-20)
Supersedes D398 (in part).
- **Decision.** A single folder row falls through to the shared full menu. `row.isDir` only gates Compress and Export App File. D398's "Open in New Tab" on folder rows and the "Copy Claude session command" label stay. D399's `crumbMenu` stands.
- **Why.** Owner clarification: only the crumb was meant to be trimmed. A row is a selected thing, so editing verbs have a subject. A crumb is a navigation handle, where Rename/Delete/Paste answer nobody's question.

## D405: Within a status rank, the tasks list sorts by the time each row prints (`taskWhen`) (2026-08-21)
- **Decision.** Rows sort by `taskWhen(task, now).at`: ascending in Upcoming, descending in every other rank including Archive. Rows with no time go last in either direction. Ties keep the server's order by explicit incoming index. `now` is read once per call and is not a memo dependency.
- **Why.** Server order by `last_active` disagreed with the printed time, so adjacent rows looked random. The key must be what the reader sees. Direction follows `LANE_SORTS`, so an overdue run tops Upcoming. A 0 timestamp would lead an ascending sort by accident. Explicit tie-breaks make stability a stated rule, not an engine accident. Polls bring new data anyway, so a ticking clock would only re-sort the same list. Rejected: sorting by `last_active` (the key the row doesn't show) and per-rank headers (the sort itself is now legible).

## D406: The Parakeet-MLX speech-to-text runner is removed; the NeMo-checkpoint guard stays (2026-08-21)
Amends D319.
- **Decision.** The `parakeet-mlx` registry row, folder, shortlist and UNSUPPORTED entries are removed, leaving MLX Whisper and Faster Whisper for ASR. `formats.is_parakeet_checkpoint`, `NEMO_ASR_TARGET`, `PARAKEET_WEIGHTS` and the early return in `loaders()` are kept, and it now returns no runner. `engine_options.UNSUPPORTED` stays as an empty table, and `vad.py` stays at the runners root. Accepted gap: MLX Parakeet conversions remain downloadable from Hub search.
- **Why.** Owner call: too little use for a Metal-only runner with its own decode path and refusal table, covering a capability the other engines already serve. A NeMo snapshot looks like a transformers text checkpoint, so deleting the early return would offer speech models as chat models, the bug D319 fixed. Filtering Hub search by library can't separate these without hiding real MLX repos, and reading config per result is a cost the filter refuses. Rejected: moving `vad.py` back (a needless refactor).

## D408: The /apps hub paints a partial grid from recents while the full catalog loads (2026-08-21)
- **Decision.** From cold, `/api/apps/home` is fetched in parallel and drawn as real cards keyed by path. The catalog appends to it, and a failure there is silent. Chips, count and the empty state wait for the catalog. A failed catalog keeps the partial grid with a banner. The last catalog is remembered in module scope. Preview queue admission prefers on-screen cards via a getter read at admission. The visibility observer feeds a ref, and hover still jumps the queue.
- **Why.** Previews are the slow part, so starting the likely twelve first matters most. Awaiting recents first would pay the walk twice for some users. Chips from twelve rows would drop options later. Promoting through effect deps tears down running iframes, and state would re-render on every scroll. Rejected: streaming /api/apps (fixes the small wait) and more preview slots (the issue is order). A thumbnail cache is open, blocked on native capture.

## D409: `fused.capture`: native screen, mic and still capture on macOS, refusals elsewhere (2026-08-20)
Amended by D410, D417.
Superseded by D410 (its "no getDisplayMedia" stance, for Windows/Linux).
- **Decision.** The app process captures via ScreenCaptureKit (`SCRecordingOutput`) and `AVAudioRecorder`, which write files directly, so the path is known before stop. `capture.audio({device})` is refused. `sources()` never prompts for TCC. Other platforms get a 409 with the reason, and there's no `via` field. ✕ discards and `maxSeconds` stops. Quit finalises recordings via `app.quit_teardown` and ASGI shutdown, because `atexit` never runs under `os._exit`. The filename picks the still's format.
- **Why.** Browsers can't capture system audio, need a picker each time, and return blobs. It's named `capture` because a still isn't a recording and all verbs share one TCC grant. Rejected: `/usr/bin/screencapture` (no system audio or clean stop), `AVCaptureAudioFileOutput` (stop hangs without a main run loop), and a `getDisplayMedia` fallback (owner). A wrong mic forces a re-record. Since ✕ discards, the cap must keep the file, and `list()`/`attach()` let a reload reach a live recording. A `.mov` without `moov` won't play.

## D410: `fused.capture` on Windows/Linux: native stills, browser recording into a server file (2026-08-20)
Supersedes D409 (its "no getDisplayMedia" stance, for Windows/Linux).
- **Decision.** Stills are native (GDI `BitBlt`, the XDG Screenshot portal). Recording is the page's `MediaRecorder` streaming over a WebSocket into `capture/_sink.py`, with the path decided at start. The picker opens before allocation, chunks go through one promise chain, the socket opens before `start`, and an `eos` round-trip precedes stop. A closed socket ends the recording and keeps the file. Unhonourable options are refused. The socket uses a token, an Origin check and single attach. Transport fields never reach the page. `pillow`/`dbus-fast` are core.
- **Why.** No API reachable from non-packaged Python records system audio on Windows, and ffmpeg lacks WASAPI. Chromium shares system audio on Windows but not macOS, so macOS stays native. A server-owned file keeps path-before-stop. Out-of-order chunks corrupt the container. Rejected: bundled ffmpeg, WGC via Python, a native helper exe, PyAV x11grab, and Wayland display enumeration (it prompts). Unverified on real hardware.

## D417: `fused.capture` records on macOS 13–14 using an app-supplied `AVAssetWriter` muxer (2026-08-20)
Amends D409.
- **Decision.** Below macOS 15, `capture/_darwin_mux.py` feeds `SCStream` buffers into `AVAssetWriter`. It skips frames that weren't redrawn, starts the session at the first video frame, stops sources before finishing, and counts dropped frames. The mic comes from `AVCaptureAudioDataOutput` with an explicit format. `"both"` mixes via vDSP against a drift-corrected ring and clips. The floor is per verb: recording from 13.0, with 12.3–12.x not claimed. The 13 still uses `CGDisplayCreateImage` and refuses `cursor: true`. `FUSED_CAPTURE_FORCE_MUX=1` forces this path.
- **Why.** Owner asked for system audio on 13–14, and below 13 the browser is as good. Buffers now cross Python (appended, not read), a GIL latency risk mitigated by a queue depth of 8. A data output avoids D409's stop hang. numpy isn't core. Rejected: two audio tracks or a second mic file (output would differ by OS), a resampler (weeks of work), and libdispatch pyobjc. Unverified on 13/14 hardware, as the owner accepted.

## D407: Every AskUserQuestion question gets a window-added "Other" row with a free-text answer (2026-08-21)
Amends D146.
- **Decision.** The card adds a final "Other" row to every question, styled as a sibling option with a receding label. It opens an auto-growing textarea (Enter answers, Shift+Enter adds a line, Esc collapses). In multi-select the typed text is appended last. Typed text rides a separate `custom` param. Both copies of `_answers_from` fold it in as one extra option before the unchanged label check. `permission_server` appends it to that question's `options` in `updatedInput`, described as user-written. While the box is open, the list drops its height cap so the box is the only scroller.
- **Why.** Without "Other", users had to pick the nearest wrong answer and the model acted on a choice nobody made, the failure D146 prevents. Rejected: accepting any string (deletes the validator, loses authorship). The CLI downgrades answers missing from `options`. Answers are often sentences. Rejected: fitting the box into leftover room (on short windows there is none, giving nested scrollers).

## D411: `llamacpp-text` loads GGUF via `llama-cpp-python`, pinned by a wheel-integrity audit (2026-08-21)
Amended by D412.
Amended by D416.
Amended by D418.
- **Decision.** A text runner using the maintainer's wheel index (`explicit = true`) is pinned to `==0.3.29`, the newest release whose four shipped platform wheels all pass `testzip()`. It is registered below the transformers rows, opt-in. Models are curated `(repo, filename)` pairs, chat templates come from GGUF metadata, and output streams through `create_completion`. Non-PyPI runner indexes must be `explicit`. Addenda: `_llamacpp_platform` checks architecture. `llamacpp-text-vulkan` adds NVIDIA/AMD GPUs, hard-gated by `_vulkan` on loader and ICD. GPU offload is used only if `llama_supports_gpu_offload()`, trying shrinking layer counts down to CPU, with `device` reporting the result.
- **Why.** Upstream publishes corrupt wheels about at random (issue #1650), so one machine's `uv sync` proves nothing, and a risky install must never be what `auto` reaches for. Rejected: newest pin, sdist builds (AI-2a bars compilers), and dropping macOS. Without `n_gpu_layers`, everything silently ran on CPU. VRAM can't be queried, and a failed allocation fails cleanly.

## D412: Any Hub GGUF repo resolves to one file via `pick_gguf_file()`, in loading and in search (2026-08-21)
Extends D411.
- **Decision.** `formats.pick_gguf_file()` picks one root GGUF deterministically and hardware-blind. It excludes shards, subdirectories and aux files (`mmproj`, `mtp`, `draft`, `projector`). Ranking starts at Q4_K_M, prefers plain quants over `UD-`, and puts Q6/Q8 last. A lone unranked file is accepted, but several are refused by name. `_resolve_model_id` falls back to it for uncurated repos. Hub search runs it over `siblings` and drops unresolvable rows, filtered by the active engine's `hub_filter_tags`. The id stays a bare repo id.
- **Why.** D411 refused all but five files while search offered every GGUF repo, breaking D313's "searchable and loadable must not come apart". `size_gb` and the downloaded join need determinism, offload backoff already handles oversized picks, and VRAM can't be queried. Backoff can't undo a needlessly degraded download. Aux files aren't chat models. Host-dependent search is a named exception, visible as a Preferences choice. Rejected: hardware-budgeted picks, generated recipe tables, and a `repo:quant` grammar.

## D413: The AI request envelope is closed; unknown keys on image/transcribe calls are a 400 (2026-08-21)
Amended by D432.
- **Decision.** Unknown keys on `/api/ai/image` and `/api/ai/transcribe` are rejected, naming every unknown key, before any other validation. This happens both in `runtime.js` (`rejectUnknownOptions`) and the server (`_reject_unknown`). Transcribe's server set includes `base` (bridge-injected) and the caller set doesn't. Callbacks are exempt. A test keeps the two key lists equal. `POST /api/ai/runtime/unload` now rejects an unknown `capability`, as `cancel` already did.
- **Why.** `fused.ai.image({prompt, image, strength})` silently rendered text-to-image, an invisible failure. As with `engine_options`, an undetectable ignored option must be a 400. Both layers check because pages can bypass the bridge with fetch or curl. A typo'd `unload` returning `stopped: false` looked like an idle machine. Out of scope: `fused.ai()` text options and adding image-to-image.

## D414: An idle resident local model auto-unloads after `ai_idle_unload_minutes` (monotonic time) (2026-08-21)
- **Decision.** A reaper thread unloads any ready worker idle longer than `ai_idle_unload_minutes` (default 10, `0` = never), measured with `time.monotonic()`. Explicitly loaded models get no exemption. A busy worker (`in_flight > 0`) is spared up to a leak ceiling derived from its request timeout (4 h for transcription, 900 s otherwise) plus a margin.
- **Why.** Gigabytes of model memory were held forever by forgotten pages. Wall clock jumps on NTP/DST and keeps running through sleep, so a laptop opened after a day would unload instantly. Default on: one reload costs less than permanent memory. A second code path for explicit loads doubles the ways to be wrong; a per-model keep-warm pin is a possible v2. Image and transcribe calls stamp activity only once, so an idle check alone would kill a 90-minute transcription mid-decode. Rejected: reaping in `refresh_memory()` (only runs while someone views the page) and a stored per-worker deadline.

## D415: A run's `done` is per turn, and the chat watches for any live turn on its session (2026-08-21)
- **Decision.** `done` means the last row is a `result` or the process is dead, and a wake makes it not-done again. The page runs `adoptLiveRun` on a `storage` poke from the starting tab, on visibility/focus, and every 5 s while visible. For terminal-driven sessions, `GET /api/claude-sessions/liveness` stats the one transcript `_history` read, and a moved `(mtime, size)` re-runs `loadHistory` in refresh mode. The external running line reads the last message (`transcript_turn_open`), with no stop button. `quiet` only dedupes. `<task-notification>` is a plain-text chip.
- **Why.** A harness wake produced minutes of invisible work: `done` latched on the first `result`, and running state depended on who sent the message. Rejected: `done = not alive` (the process outlives the turn, keeping the composer busy) and the page tailing `~/.claude/projects` (turn boundaries are `_history`'s job). The 45 s window lied under finished replies. A timer alone missed short turns. A silent drop would leave replies unexplained.

## D416: transformers-text runners removed; `llamacpp-text` is the default text engine off Apple (2026-08-21)
Amends D293, D381, D411.
Amends D382.
- **Decision.** The three `transformers-text*` rows, folders, `torch_text.py` and shortlist are removed. Text generation is `mlx-text` on Apple Silicon, `llamacpp-text` elsewhere (`auto`), and opt-in `llamacpp-text-vulkan` last. Plain safetensors map only to `mlx-text`. A stored removed code degrades to the ordering but is reported as stored and shown as a disabled option. SPEC items get amendment notes, not rewrites.
- **Why.** Measured like for like: llama.cpp beat transformers on every axis (53.4 vs 12.6 tok/s GPU, 6.4 vs 2.7 CPU, about 1/3 the download and memory) with equal quality and an honest ROCm gate. Owner rule: an engine that doesn't earn its place goes, with no duplicate options. Hub breadth doesn't count, since models are curated. Accepted: the default carries the wheel-corruption risk (loud at install; macOS uses mlx), and Vulkan backoff doesn't engage on radv, so Vulkan isn't the default. Rejected: a CPU fallback row (worst at everything) and dangling pyproject comments (resync is cheap).

## D418: MoE GGUFs get an offload rung with all layers on the GPU and expert tensors in system RAM (2026-08-21)
Extends D411.
- **Decision.** For models whose GGUF header has `expert_count` (`formats.gguf_expert_count`), `_offload_schedule` adds a rung just above pure CPU: all layers offloaded, expert tensors pinned to CPU via `tensor_buft_overrides`. It is set by patching `llama_cpp.llama_cpp`'s params factory (the submodule, not the package) in `_experts_on_cpu`. It reports `device` as `"gpu (experts on cpu)"`. If the override can't be built, it warns, loads without it, and reports `"gpu"`.
- **Why.** Dropping whole layers is the wrong strategy for MoE. Measured: the rung beats pure CPU on both VRAM and speed (+22%), but loses to any fitting fraction, hence its position. `llama-cpp-python` ignores `tensor_buft_overrides` through 0.3.35, so a pin bump will not retire the patch. Rejected: bumping the pin, applying it to every MoE model (161.6 drops to 50.5 tok/s when the model fits), and partial `--n-cpu-moe` (a second sizing dimension).

## D419: Learn content leaves the app for the community catalog; the builtin-mount mechanism stays (2026-08-22)
- **Decision.** `core_apps/learn/` and all its plumbing (mount row, wrappers, `/learn` route, sidebar entry, packaging steps, frontend readiness poll) are removed. It ships as community app `learn-fused-render`. `sessions` still exercises the builtin zip mount mechanism, and its tests are kept. At startup, `_prune_retired_builtin_mounts` drops any `mounts.json` record whose `builtin` name has left `BUILTIN_MOUNTS`, whether or not the old zip is still on disk. D177's library promise is now pinned directly to the authoring SKILL.md and the bundle.
- **Why.** It is a tutorial about the app, not a feature, and can be revised without a DMG. Without the prune, upgraded machines kept a broken learn mount the user couldn't delete (`delete_mount` refuses builtins). Rejected: keeping a repo copy of the content for the test's sake (copies drift).

## D420: AI Models becomes a sub-app with one path per tab; cache walk moves to `ai/hub_cache.py` (2026-08-22)
- **Decision.** The files move to `frontend/src/apps/ai_models/` with routes `/ai-models/<tab>`. It stays one un-keyed `AiModelsPage` mount, with the cache scan held above the tabs (`useCacheScan`). Server cache scanning moves to `fused_render/ai/hub_cache.py`, and no `/api/*` URL changes. There is no legacy rewrite for `?tab=` or `/preferences?tab=engines` (owner's call); unknown sub-paths fall back to the default tab. `shell.py` serves `/ai-models/{tab}`, and the route test parses `AI_MODELS_TABS`.
- **Why.** The tabs are unrelated pages, and a query string with one tab as "no param" left the address ambiguous. Three tabs read one filesystem crawl, so separate routes would mean three walks and a remount would lose search state. A module three surfaces depend on shouldn't live in one page's router. Carrying a dead URL shape forever was the alternative to dropping rewrites.

## D422: A single file can be served from the mirror via a separate per-file manifest (2026-08-21)
Extends D421.
- **Decision.** `models/<org>/<name>/files/<filename>/manifest.json` names exactly one file with no `complete` flag. Blobs live at the existing per-repo key. A separate reader keeps the same validation, permission and degradation. `catalog.mirror_id` maps catalog ids (GGUF filenames) to the recipe repo, so `FUSED_MODEL_MIRROR_OK` matches what the worker names. The build script gains `--model --file`, and its default run expands curated GGUF ids.
- **Why.** `llama_text.download` fetches one file, bypassing `download_snapshot`, so after D416 every suggested text model on Windows/Linux silently skipped the mirror. Serving via the repo manifest would require mirroring 147 GB or weakening `complete` (AI-5k). Omitting `complete` is safe because `download_file` writes no fetch record to self-certify, and sha256 still guards bytes. Without the id mapping, the feature passed every test and was off for every real model.

## D421: Suggested models may download from our own CloudFront mirror, falling back to the Hub (2026-08-21)
Amended by D422.
- **Decision.** `download_snapshot` alone tries a mutable `manifest.json` plus immutable `<commit>/<etag>` blobs, writing hf's exact cache layout plus the AI-5k record. Every failure, including `http.client.HTTPException`, falls back to the Hub, and only `Cancelled` escapes. Mirror blobs are sha256-checked with the digest fixed at plan time, never re-resolved against the Hub. The manifest is validated field by field and must say `complete: true`. Permission is per model (`FUSED_MODEL_MIRROR_OK`, suggested ids only). Manifests are generated from a real cache. Windows uses one append stream with `O_BINARY`. Amended 2026-08-22: on by default (`mirror.DEFAULT_BASE`), and `FUSED_MODEL_MIRROR=""` opts out.
- **Why.** The access log shows downloads with no telemetry in the app. Rejected: `HF_ENDPOINT` (a protocol switch static objects can't satisfy). hf's layout keeps every reader working. We are the origin, so a bad byte would be permanent. Probing arbitrary ids would reveal what users download. The default is safe because the per-model gate is unchanged.

## D423: The Local tab shows one carousel per capability; Discover leaves the tab strip (2026-08-22)
Amended by D426.
- **Decision.** Each capability gets a horizontal row: the loaded model, then the most recent downloads, then curated recommendations with Download buttons. Discover is unrouted, not deleted, and `/ai-models/discover` falls back to the default tab; D426 later moved its search onto this page. Scroll arrows appear only on measured overflow (`scrollWidth` vs `clientWidth`, re-checked on scroll, resize and render).
- **Why.** A fresh machine saw "Nothing cached" with a link elsewhere, splitting "what to get" from "what I have". Merged, the page fills in place, and a tab that is a second, emptier copy of the row teaches nothing. Rejected: a wrapping grid per capability (pushes later headings below the fold) and width breakpoints for the arrows (width and overflow are different facts).

## D424: "Downloaded" requires a finished fetch; partial repos carry `partial` and offer Resume (2026-08-22)
- **Decision.** The listing marks `partial` from positive evidence only: a `.fusedpart`/`.incomplete` file in `blobs/`, or no snapshot at all. A partial card replaces the engine tag and Load with a "partly downloaded" tag, a resuming Download and the trash. `cached_models()` and hub search hold the same line. The frontend separates "this disk has the model" from "this model already has a card here".
- **Why.** Cancelling a first download left a "no engine" card with a disabled Load, because the first linked file counted as downloaded and the recommendation vanished. Rejected: deleting cancelled fetches (contradicts D275/AI-5i resume, and quit leaves the same state), using a missing fetch record or `refs/` (both are absent from complete repos), and "no engine reads it" (true of complete unsupported repos).

## D425: `catalog.py` adds a `recommended` flag, one per runner list, for the Playground sidebar (2026-08-22)
- **Decision.** `recommended` is an opt-in editorial flag, exactly one per list (per capability and engine), owner's call. It is independent of `default_for()` (position 0, smallest first). The Playground sidebar shows `recommended or downloaded or loaded`, and other pickers show the whole shortlist. Cached entries are always `false`. It is normalised to a bool on the wire and never written `False` in source. Tests pin the count per runner, never which model. The logic lives in `playground/pick.ts`.
- **Why.** Shoppers want the whole range, but someone who wants a text box needs one answer, not a multi-GB comparison. A computed rule like a size threshold would be a curator's opinion disguised as arithmetic. Downloaded and loaded models must never vanish mid-conversation. Naming a model in tests turns curation edits into test edits. Rejected: special-casing `?model=` links and the name `playground`.

## D426: Hub search moves onto the Local page, and results use the page's own cards and disk state (2026-08-22)
Amends D423.
- **Decision.** A query box, task filter and sort sit atop Local. An active query replaces all sections with one "Search results" grid plus "← Back to models". Results use the shared `ModelCard` and page download plumbing, with disk state from the page listing (`resultDisk`), never the reply's frozen `local`. `discover/` is deleted. Filter and sort use `@platform/ui/ContextMenu` with icons. A page-only "Size, smallest first" sort ranks by the size the card shows, never reaches the wire (`wireSort`), and reorders once. The login prompt appears only when a gated row returns without a token.
- **Why.** Uncurated downloads had no reachable surface. Search replaces rather than stacks. Knowing a model is already cached is why this lives in the app (D255). The Hub can't sort by size. Rejected: a separate tab, results under sections, a second card component, per-card login prompts, importing `ModeMenu` (boundary rule), and progressive reordering (cards jump under the cursor).

## D427: Canvases sits behind `canvases_enabled` (default off), gating entry points, not routes (2026-08-22)
- **Decision.** The pref lives in `prefs.json` with its switch on the Render preferences tab. The sidebar row and rail icon need `canvasesEnabled && canvasesLoggedIn`. The Settings menu entry needs only the pref. `/canvases` routes always answer. Non-`true` values read as off, and an unanswered read renders off. The shell reads it through `@apps/canvases/feature-flag` with one fetch plus `publishCanvasesEnabled`, not a poll and not the app barrel.
- **Why.** Signed-in users who never use Canvases had a permanent row (D358's gate asks a different question). The menu entry is the affordance for setting Canvases up, so it isn't gated on sign-in. A route guard would strand bookmarks, pasted links and open workspaces. Default off is the owner's call. The barrel would pull the whole sub-app into the shell bundle. The pref only changes in this window, so no poll is needed. Rejected: folding it into `logged-in.ts` and a dedicated Preferences tab.

## D428: Playground sidebar rows become four-field cards inside collapsible per-capability sections (2026-08-22)
Amended by D441.
- **Decision.** Each model card shows nickname, full name (only when it differs, else the repo id), size, and a Download CTA, or a quiet "Downloaded". The card is a div acting as a button, so the CTA isn't nested in a `<button>`. Download also selects the model and reuses the stage's download path. Sections are native `<details open>`, with the capability icon on the left (`capabilityIcons.tsx`) and the unavailable reason inside the body. Icons stay out of `groups.ts` and `MenuIcons`.
- **Why.** This reverses the dense LM Studio-style row by design request, trading density for legibility. Notes and fit verdicts still appear at the stage header. A button inside a button is invalid HTML. Collapse must not hide why a capability is ruled out. `groups.ts` is imported eagerly by Home. Rejected: hover-only CTA (it is the card's one action) and React-state collapse (no one asked for persistence).

## D429: Each Playground stage is one column: input, Run, one result; chat and rail removed (2026-08-22)
Amended by D430, D431.
- **Decision.** Every stage shares the hero card's gutter. The text stage (ChatStage becomes TextStage) sends one prompt with empty history, and the prompt rides the URL. The image stage shows only the current run's image (seed reuse stays). Common params sit inline with the rest behind Advanced, and the right rail and its toggle are deleted. Wire behaviour (stats, Stop, 409 load, cancel-on-unmount) is unchanged.
- **Why.** The reader is testing what one `fused.ai` call returns, so a transcript and thumbnail strip answer a question nobody asked. Four layouts become one. A one-off prompt is setup, not transcript. Rejected: chat behind a toggle (two surfaces to keep honest; "Build an app" covers stateful use), a `StageShell` wrapper (abstracts less code than it adds), and a wide-screen-only rail (two shapes under one name).

## D430: Text stage is prompt-and-Run; all sampling knobs move into a "Config" fold (2026-08-22)
Amends D429.
Amended by D431.
- **Decision.** A "Try {model}" heading and load line sit above the composer and survive the first run. Temperature and max tokens join the fold, renamed "Config" globally. Run shows an `⏎` hint. Copy is a top-right icon button driven by a `copied` state. Later superseded on placement: Config sits behind a settings cog on each stage's title row (`StageHeader`, `ConfigPanel`), freeing the space under the input for examples.
- **Why.** Inline sliders outweighed the composer, so the page read as a settings form with a prompt attached. An invitation that lives in the empty state dies once it works. Text-swapping Copy breaks with an SVG child. Chips are choices and sliders are tuning, so only tuning moved here. Rejected: a gear on the summary (the caret already carried the affordance).

## D431: The image stage takes the text stage's shape, with aspect and speed chips moved to Config (2026-08-22)
Amends D430.
Amends D429.
- **Decision.** The image stage has a "Describe a picture" heading, a growing prompt box, `⏎` on Generate, and a Clear button after a render. Aspect and speed chips lead the Config fold. The result sits in the shared "Result" block with a Save `<a download>` on a dark scrim. The empty state shows starters only. Transcribe and embed follow the same shape, and `.pg-params` is deleted.
- **Why.** This reverses D430's "chips stay inline": two rows of 10 chips read as required setup before a prompt that needs none. The hero already names the model. Clipboard images accept PNG only, and the format is unknown. Themed colours vanish on photo pixels. Rejected: copy-to-clipboard, both buttons (one corner, one action), and keeping aspect inline (512² is a fine first look).

## D432: `fused.ai.image` accepts one `image` base picture to edit, on mflux only (2026-08-21)
Amends D413.
- **Decision.** The image envelope gains `image`, a single path string (arrays are a 400). Only mflux accepts it, via `Flux2KleinEdit`, with residency keyed by `(model_id, mode)` and lazily rebuilt in-process. The diffusers runners refuse it in `engine_options.UNSUPPORTED`, at the endpoint and in the worker. No `strength`, and `image_path`/`image_strength` are never passed. Edit defaults come from the base image (longest side to 1024, multiple of 16), with steps 4 and guidance 1.0. No seed-reproducibility is claimed, and no test may compare rendered bytes or hashes.
- **Why.** Measured on hardware: plain `Flux2Klein`'s `image_path` silently ignores the base or is plain img2img. The edit class crashes without a reference, so one model can't serve both modes. mflux isn't byte-reproducible, and hashing misread a no-op as success. The edit path ignores strength. Multi-reference is unverified. Diffusers editing is untested, and a wrong guess would pass every test. Generate defaults would regress quality.

## D434: A task runs now unless someone chose a time; `immediate` one-offs stay off the calendar (2026-08-23)
- **Decision.** The New task when-row folds into More options and opens only when planning (calendar, slot click, edit). A one-off created with the row untouched is stored as `immediate` per message (`schedule.create`, `_scheduled_message`). It is false for older entries and never true alongside a rule. `taskChips` draws nothing for immediate messages. The button says Schedule for a future time or any repeat, and Run for now or past.
- **Why.** The row defaulted to now, so accepted-unread times cluttered the calendar as fake plans. Once the minute passes, "chosen" can't be derived from `due`, so it is stored. Rejected: comparing `due` to `created` (swallows real near-term plans), sending without a schedule entry (loses title, mode, target and number), and letting the originating view decide storage (opening and closing More options would change data).

## D435: Task list rows end with folder · "N messages" · time; the folder chip filters by project (2026-08-23)
- **Decision.** The row shows `message_count` as words ("4 messages") between folder and time, only when above zero. On the List only, the folder chip sets the shared `projects` filter, replacing the selection, with no chrome at rest and no layout cost.
- **Why.** One-prompt and forty-prompt tasks looked identical. The time changes most, so it stays at the edge. A bare number or a glyph had no unit and was ambiguous. The folder answers "where", and the next question is "what else happened there". One filter with two entry points keeps one place to clear it, and adding to the selection would contradict what the press looks like. On board cards a button would compete with dragging.

## D436: Model cards show disk state on their background, and engine tags get one hue per family (2026-08-23)
Amended by D461.
Amended by D485.
- **Decision.** A complete repo gets the same green wash as a loaded card plus the "✓ downloaded" chip. Only a loaded card adds the tinted border and rail. A partial repo gets a warning wash as a hard-stop gradient at the fetched fraction (`partialFraction`, clamped 2–95%), or a flat wash when no denominator is known. Washes are background-only. Engine tags use one hue per family from `--task-c0…c7` (`engineHue`). Unavailable tags keep their dashed warning style.
- **Why.** Readers scan the grid for "what do I already have", but only the loaded state was drawn. Box changes would shift carousel cards mid-scroll. Rejected: two green strengths (a 3% difference reads as shades, not states), a separate Downloaded pill (two vocabularies), an invented 100% denominator, clamping to 0 (invisible), hashed hues (clash with the accent), and a new palette (a second answer to "same thing, same colour").

## D437: An unresumable partial repo offers Delete as its primary control; empty shells are swept (2026-08-23)
- **Decision.** When a partial card can't resume, its primary button is a labelled Delete (same target and confirm as the trash). After a weights-only fetch, `hub_cache.discard_empty_shell` removes the cache folder if it holds no snapshot and no blob of any kind.
- **Why.** A cancelled download left a 40-byte `refs/main` folder whose card had only a disabled Download, so the user deleted it in Finder. Rejected: deleting on cancel (breaks D275/AI-5i resume; the sweep never touches part files or blobs), keying on job outcome (it reads the folder, so it is a no-op after success), and hiding empty shells (the page must show what is on disk).

## D438: The "Local" tab is renamed "Models"; the path stays `/ai-models/local` (2026-08-23)
- **Decision.** The tab label reads "Models", and the URL slug is unchanged.
- **Why.** After D423/D426 most of the tab's content isn't local, and "Local" implied a distinction the reader doesn't have. The path is in bookmarks and `tabHref` links, and renaming it buys nothing visible.

## D440: The listing carries `fetchedBytes` for every progress fraction; partial cards get a ✕ (2026-08-23)
- **Decision.** `fetchedBytes` is the scan total corrected per part file: minus its preallocated length, plus the durable bytes from its sidecar (fsynced cursors), or zero without a sidecar. Sidecar bytes are excluded, and hf `.incomplete` files are not corrected. `size` remains the printed number. A partial card shows the shared download-manager ✕ while its pull runs.
- **Why.** Part files are preallocated to full length, so a 15% fetch drew as nearly full and contradicted the job row. `size` still answers "what's using the disk". Positive evidence only: an unaccompanied part file may be pure preallocation. A mistaken 40 GB download couldn't be stopped from its own card.

## D439: In-flight downloads fill the card green at job progress; partial fraction is a max (2026-08-23)
- **Decision.** Every card that can be downloading (repo, recommended, search) draws a green boundary at the job's progress. The fraction is the max of the disk reading and the job reading, using the job's `total` as denominator when present. It applies only when `unit === "bytes"`.
- **Why.** Undownloaded models had no wash while fetching. Green means moving and amber means stopped. Pressing Download collapsed a 94% bar because disk and job count different things. Both are lower bounds, so the max is monotonic by construction. `size_gb` spans multiple repos and reads low. A step-counted total isn't bytes, and dividing by it drew a full card.

## D443: A benchmark is an on-demand run of a fixed, versioned workload per capability (2026-08-22)
Amended by D447.
- **Decision.** One frozen `WORKLOADS` entry per capability, with an integer `revision` carried on every run record. The UI draws no delta across a revision bump. The caller cannot configure prompt, length or size. Image runs use each model's catalog step count, with seconds per step as the metric. Speech uses a stdlib-synthesised tone, not a WAV fixture.
- **Why.** `ai_metrics.py` averages over different real traffic, so its rows look comparable but aren't. Only controlled work compares models on one machine or across versions. Configurable runs measure different things. Without `revision`, a workload change would show up as a model regression. FLUX.2 klein is step-distilled, so a shared step count is unfair or OOMs. Accepted: unbenchmarked models have no row, and a tone may flatter early-exit models.

## D444: Benchmark runs persist to `ai_benchmarks.json`, capped at 500 records, failures included (2026-08-22)
- **Decision.** Runs are persisted with `appVersion`, keeping 500 whole records and dropping the oldest on append. A corrupt store reads as no runs. A failed run is stored as `ok: false` with its message on a 200, with empty `metrics`.
- **Why.** Unlike `ai_metrics`' in-memory counter, a benchmark is compute spent on purpose for historical comparison, so it must survive restart. Runs can't merge into buckets. Dropping the newest would lose the run just requested. A hand-edited file must not break the page. "This model OOMs here" is a result. Rejected: one run per model, overwritten (deltas need pairs).

## D445: One primary metric per capability; unmeasured is `null`, never zero or derived (2026-08-22)
- **Decision.** Each capability declares its primary metric in one place per side, with a `higherIsBetter` flag (image `secondsPerStep` is lower-is-better). Text reports `tokensPerSecond` with prefill excluded, plus `ttftMs`. Unreported metrics are `null`, and renderers check `=== null`. Memory is `resident_bytes()` sampled once after the run.
- **Why.** "First non-null metric" would silently change a chart's meaning. One blended rate hides fast-decode/slow-prefill differences. A sign-based colour rule would be backwards for images. Rejected: deriving token counts from text (a different tokenizer under this model's label), zero for unmeasured (a believable fake), and continuous peak sampling (new cross-platform machinery for a second-order number; the missed spike is documented in AI-14e).

## D446: A benchmark unloads a model it cold-loaded, never one that was already resident (2026-08-22)
- **Decision.** If `_load_to_ready` started the worker (`loadSeconds` not None), a `try`/`finally` around measurement unloads it after memory and device are read, whatever the outcome. Load failures never reach the `finally`. Unload errors are logged and swallowed. `supervisor.py` is untouched.
- **Why.** A benchmark isn't a claim on residency, and parking a 20 GB model waits on the AI-13 reaper. A warm model belongs to whoever had it, such as a live chat. Reading memory needs the worker alive. A teardown error must not mask the real failure. Rejected: unloading unconditionally and a separate `wasCold` flag (duplicates `loadSeconds`).

## D447: Speech benchmark uses a real speech clip with WER scoring (reverted pending the asset) (2026-08-23)
Amends D443.
- **Decision.** This was reverted with `git revert`, and the tone and revision 1 are restored. Re-land by reverting the revert once the clip is published. The design: a 30 s FLAC from the mirror (`mirror.base_url()`), cached under home and re-verified against a pinned sha256 on every use. No mirror or cache is a recorded `ok: false` failure, never a silent tone fallback. The reference text (opening of *Alice*, digit-free) ships in the workload. WER uses a stdlib edit distance after normalisation, `null` when there's no text, and `revision` is 2.
- **Why.** The tone measured how fast models give up on silence (tiny 1400x vs turbo 46x). The revert: the asset was never uploaded, so every speech run failed, which is worse than wrong numbers. A silent fallback would poison comparisons. Number normalisation needs a real normaliser, so the passage avoids digits.

## D433: Task classification uses one closed `pipeline_tag` table with three states (2026-08-23)
- **Decision.** `ai/tasks.py` vendors `@huggingface/tasks` (57 rows), keyed by tag. Classification returns `supported`, `no-runner` with a per-row reason sentence (`supportReason`), or `unknown`. Every `hub_cache.py` evidence path emits a tag. The hyphen-to-space passthrough and the scattered tables are absorbed. Format fallbacks fire only for `unknown`, never to rescue a ruled-out task. `formats.loaders` requires `config.json` for safetensors.
- **Why.** The open vocabulary let a reinforcement-learning repo fall onto `mlx-text` with a broken Load. The binary result let a video pipeline be rescued as text-to-image. One tag spelling replaces two vocabularies. It is vendored because classification must work offline, and `unknown` covers snapshot staleness. Rejected: build-time generation (a hand table is reviewable), a `capability_for_task` shim (keeps the ambiguity), and mapping feature-extraction to embeddings (text-only encoders lack image features).

## D441: Playground sidebar lists every downloaded model; unrunnable ones in a "Not supported" section (2026-08-23)
Amends D428.
- **Decision.** A closed-by-default "Not supported" `<details>` at the rail's foot shows a non-interactive dashed card per downloaded repo nothing can run (size, task, server's reason), fed by a new `unsupported[]` key on `/api/ai/catalog`, never a row in `capabilities[].models`. The reason line wraps; an unidentified repo gets no task and no sentence. The "Your downloads" caption is deleted (reverses that clause of D428).
- **Why.** A deliberately fetched TTS/depth model appeared nowhere and read as a failed download. A separate key because every app treats a `capabilities[].models` row as loadable; older clients ignore it. Closed and unclickable because it is reference, not a menu; a pressable-looking card teaches the wrong thing. Rejected: a badge in the flow, a Preferences toggle (the complaint was invisibility), the sparkle or warning icon (wrong claims).

## D460: Listing opens on single click; pane shows only the open folder's companions; shared pane width (2026-08-23)
- **Decision.** A row opens on single-click release (no drag); double-click handlers are deleted. The preview pane no longer follows the selection: it shows only the open folder's `claude`/`git`/`mcp` companions. File-sidebar and folder-pane dragged widths become one shared session pixel value, bounded by `clampSharedPaneWidth` (70% share cap, pixel floor applied last). A ~400ms post-open suppression swallows a habitual double-click's second press; `Mod+click` is now the mouse way to anchor a range.
- **Why.** Double-click only existed to keep the selection-driven preview reachable (D280/D281/D269); with the pane decoupled, nothing remains to protect. Rejected: gating single-click on window width/pane state, the "same click means different things" rule D282/D285 removed. Pixels are the shared unit because the sidebar's floors are legibility limits in pixels. Live drag and imported width share one clamp so stored, rendered and committed widths never disagree.

## D442: Showcase apps declare AI capabilities/models; Playground lists matching apps with model handoff (2026-08-23)
- **Decision.** metadata.json may declare `ai_capabilities`, `ai_models`, and `ai_model_param` (required for listing; literally `model` is rejected). The Playground shows matching showcase apps (`appMatch.ts`): `ai_models` hits first with Recommended, `ai_models`-only apps missing the selected model are omitted; clicking opens the clone's copy with the model id in the app's param. Catalog read only; the section hides on no cache/error/no match.
- **Why.** Nothing connected a working model to finished apps built on it. Matching is metadata because category/tags are curator vocabulary, not a contract, and an app without a model param cannot take a handoff. The shell owns the `model` query key. Vocabulary is the catalog's own, so nothing drifts. A model-trying tab must never clone a git repo. Rejected: opening via the /apps hub (extra click, hub cards carry no query string).

## D464: Stage settings become a side card beside a fixed-width input column (2026-08-23)
- **Decision.** At `@container (min-width: 1000px)` on `.pg-stage`, settings render as a sticky card in a 240px grid track beside the 680px input column; opening the cog slides the column left without changing its width. The model banner widens to the pair's full width and never moves. Below 1000cqw the card renders in flow under the input.
- **Why.** A full-width settings band shoved the input and result down the page; beside it, a slider and its result are in one glance. Container query because the shell sidebar and model rail make the viewport a poor proxy. Width fixed rather than left edge because a resizing column rewraps everything. Grid track plus abspos so the card neither pushes the composer down nor covers Run (`grid-row: 1 / -1` collapses here). Accepted cost: 820–1000cqw loses the side card. Rejected: modal/popover (must watch the result change), full-stage-width banner (reads as page chrome).

## D465: Example prompts become a rotating row of outlined pills, count measured not truncated (2026-08-23)
- **Decision.** Each stage authors eight `{ name, icon, prompt }` samples, drawn as outlined hug-content pills (icon + short name, prompt in hover `title`), four shown, a rotate button stepping modularly. The visible count is measured by overflow (floor two), never truncated or breakpointed. Icons come from one shared vocabulary. Embed samples are whole scenarios. Shown on text, image, embeddings and video stages.
- **Why.** A one-line chip row only fit topics, not prompts that teach length/format/exclusion. Pills rather than filled cards because two words in a heavy block outweigh the input. Measured because pill widths vary; a truncated name is fatal when the name is all that's drawn. Modular rotation, no shuffle (an example row that reorders is a slot machine). Rejected: a "TRY ONE" heading, read-aloud scripts for transcribe (built and removed by request).

## D467: Image stage edits a base image; picked files are pointed at via an OS dialog, not copied (2026-08-23)
- **Decision.** `/api/ai/catalog` gains computed `acceptsImage` (resolved engine, then `mflux_edit_recipe`). The composer adds Add image + Webcam; `POST /api/fs/pick-file` raises the OS file dialog (filtered to `ATTACH_EXTENSIONS`, all-files still reachable, extension rechecked after). Webcam frames go to `~/.fused-render/cache/image-playground` (`cache_dir`). With an image, size is the picture's shape fitted to 640 longest side, multiple of 16, never upscaled; size controls collapse. Three edit starters bring bundled photos.
- **Why.** Editing shipped but nothing reached it. Computed, never curated, since a hardcoded list breaks when the engine changes; false by default so text runners don't claim photos. Browsers strip paths, and copying bytes already on disk was rejected. App-invented bytes belong with app state, not beside user renders. Server's 1024 default is minutes per edit; a control must never show a size that won't run. Rejected: an in-page file browser. No camera entitlement: the browser owns that grant.

## D468: Drop the h3-video runner; macOS builds return to macos-14; ltx-video is the only video engine (2026-08-24)
Amended by D700.
- **Decision.** The `h3-video` runner is removed, release jobs pin `macos-14` (a test pins it and forbids `macos-15`), and `ltx-video` is the sole video engine; `video_traits_for`'s fallback becomes the ltx-video row. Kept deliberately: `formats.loaders` still claims no runner for a root `FL2VA/` tree (so the cached H3 repo isn't mislabelled diffusers-loadable), and the route's cross-engine refusal stays as generic code.
- **Why.** h3.c could never run on macOS 14 (implicit `minos 15.0`, macOS-15-only MPSGraph APIs), and moving the build to macos-15 bundled a Homebrew per-OS python bottle whose `pyexpat.so` needs a symbol macOS 14 lacks: v0.4.49–v0.4.51 could not launch on macOS 14. A deployment target governs code we compile, never bottles we bundle. Rejected: bundling libexpat and gating h3 on 15+ (leaves the whole class alive); splitting jobs across runners (two images for one optional engine). The fallback is the shipping engine's row so unnamed callers get a shape a real engine accepts.

## D448: Models/Tasks polish: drop downloaded chip, "Continue downloading", bubble count, accent filter, attached ✕ (2026-08-23)
- **Decision.** Models tab: the "✓ downloaded" chip goes; a partial download's button reads "Continue downloading". Tasks list: thread count wears a speech bubble (noun kept as `aria-label`); an active folder filter uses the accent; each filter menu gets an attached ✕ only while it narrows; the folder menu sorts by the printed basename (full path as tie-break).
- **Why.** By request, four reversing earlier calls. A chip on nearly every card marks nothing; "Download" on a partial reads as starting over. A bare number between folder and time was ambiguous; welded to a bubble it isn't. The quiet fill was indistinguishable from hover; running is drawn as a dot, so the accent pill doesn't collide. A single bar-level "Clear" was tried and failed: it cleared all three filters at once and misaligned the row. Sorting by full path was a real bug: the list appeared unordered.

## D449: A file target lists only chats opened on that file; a folder keeps all (2026-08-23)
- **Decision.** The pane a chat was opened on is read from the leading `<live-app-state>` block (raw, before stripping, compared as abspath; `agent._pane_file`/`tasks_store.pane_file`) and carried as `pane` on the session row. A file target shows only its own chats; a folder shows all. `_workdir`'s file→parent collapse stays.
- **Why.** Files in one folder shared one chat list, so a file showed chats about its siblings. The collapse is required (Claude Code keys sessions by cwd), only the list was wrong. The block is the one durable record of the file and is what the task row already uses. Rejected: pane-less chats as a second group under every file (the pile again), a per-file sidecar (D335 is retiring sidecars), deriving the file from prompt text.

## D450: A chat row opened on another file names that file and opens it in the host (2026-08-23)
Amended by D452.
- **Decision.** On a folder list, a row for a chat about another file shows that file's basename (full path in `title`) in the time's grid cell, cross-faded on hover/focus; only when the pane differs from the target. Pressing it navigates the host to `/explorer/view/<path>?_side=claude&session_id=<id>` rather than resuming here.
- **Why.** A mixed list where a row can't say which file it's about must be opened to identify. Shared cell prevents reflow jitter. Resuming a chat about another file beside this file's preview is misleading. Rejected: a permanent filename column (redundant/empty), `display: none`/`:empty` swapping (reflows).

## D451: Scheduled runs prepend a minimal live-app-state block naming a file target (2026-08-23)
- **Decision.** A scheduled run prepends its own minimal `<live-app-state>` naming `entry["target"]`, only when the target is a file on disk, stating it is a scheduled run. No pane snapshot, screenshot or annotations; stored `entry["message"]` is not rewritten.
- **Why.** The block is normally built in browser JS, so scheduled runs had no pane and D449 would misfile them as folder chats. Describing a screen nobody looked at is a lie the model reads. Folder targets need nothing (the cwd already says so). Rejected: full parity (no renderer; faking is a lie), writing it into the stored entry (the store holds what the user typed).

## D452: Recent-chats row shows file icon, revealed name, and time that never leaves (2026-08-23)
Amends D450.
Amended by D455.
- **Decision.** The row's right end is `[file icon] [file name] [time]`: at rest the icon marks a file chat; on hover the name opens via `max-width`, ellipsising the title. The time always stays. In the Tasks list a file-target task wears the glyph only (path in `title`), lifted above the row link (`z-index`, as D435).
- **Why.** D450's cross-fade hid "when" exactly while pointing; the two facts aren't alternatives. `max-width` animates because `display: none` jolts the time and out-of-flow overlaps the title. The icon makes rest state readable. Tasks takes the glyph not the name because a filename is prose crowding a trimmed row (unlike a count that needs a unit). Rejected: replacing the folder chip (it's the project filter).

## D453: Top strip shows shimmering "running" on live turns; ⋮ menu archives this chat's task (2026-08-23)
Amended by D455.
Amended by D456.
- **Decision.** A live turn shows a shimmering "running" after the chat name, driven by the existing `body.running` class. The ⋮ menu gains archive/unarchive for this session's task (keyed by session id), hidden when no task exists, read fresh on every open, failing closed if `/api/tasks` can't be read.
- **Why.** Liveness was only signalled by the composer's stop button, off screen and reading as "you can stop". One class avoids two sources of truth. Shimmer, not spinner, since the strip is crowded and clipped text adds no box; reduced motion keeps the word. Hidden, not disabled, because the reader can't act on "never a task". Fresh read prevents offering the wrong verb; fail-closed because it's an action.

## D454: Tasks list file mark uses the row cursor and sits against the title (2026-08-23)
- **Decision.** No `cursor: help` on the file mark; the gap on the title side shrinks to 4px, the folder side keeps the full gap.
- **Why.** The mark is something the title wears, not its own object. A help cursor inside a link row looks broken and a tooltip needs no cursor; the mark floated between title and the unrelated folder chip.

## D455: Recent-chats shows live "running"; eased filename reveal; hidden kebab item hidden (2026-08-23)
Extends D452, D453.
Amended by D456.
- **Decision.** A row whose turn is still going shows the shared shimmering "running" in place of its timestamp, using `_live_sessions` (one workdir scan for all rows, pid check last). The filename reveal is eased, fade trailing width on entry. `.kebab-opt[hidden]` gets `display: none`.
- **Why.** "now" was equally true of just-finished chats, so the one row worth opening looked like every other. Same mark as the strip: one fact, one drawing. Per-row `_live_run` would re-read every run dir per row. `.kebab-opt`'s `display: block` beat the UA `[hidden]`, leaving a blank menu row.

## D456: Chat page "running" mark ports sidebar's .sidebar-running exactly, one rule (2026-08-23)
Amends D453, D455.
- **Decision.** The shimmer reuses sidebar.css's `.sidebar-running`: same `--status-progress` hue, 2.2s pace, 300% gradient travelling 100%→0%, same clip box; strip and row share one rule with two visibility switches.
- **Why.** Hand-rolled shimmers made one word two different marks. The port carries two already-paid-for fixes: travel outside 100%→0% exposes bare box, which under `background-clip: text` erases letters; `line-height: 1` chips the "g" descender. Separate rules are how they drifted.

## D461: AI Models disk states go neutral grey; only loaded keeps green; "Try" is accent-filled (2026-08-23)
Amends D436.
Amended by D475.
- **Decision.** Downloaded cards wear a wash mixed toward `--fg-muted`, not-on-disk toward `--bg` (background, never opacity), loaded keeps green surface, border and rail. "Try" becomes the card's single accent-filled control (`--on-accent` ink, `--fg` focus ring). D436's rule that downloaded and loaded differ only in border/gutter is dropped.
- **Why.** Nearly every card was downloaded, so green marked the ordinary case and hid the one model using memory. A first pass removed green from loaded too and made the loudest state hardest to spot. A have/not-have axis mixed toward tokens survives both themes. Opacity would dim the Download button. Rejected: a second green (the shade judgement D436 refused), filling every control (two filled controls are a choice with no answer).

## D462: Finished job rows retained 3s; client holds 1s poll for a grace window (2026-08-23)
Amended by D469.
- **Decision.** `FINISHED_TTL_S` drops from 30s to 3.0 (`fused_render/jobs.py`); `pollInterval` gains `GRACE_MS` (6000ms) holding the 1s active cadence after the last running job ends. The constants cross-reference each other; `pollInterval` stays pure.
- **Why.** The dock answers "is my work done", not a log; 30s of finished rows read as not done. Cutting TTL alone lets the 5s idle poll miss or raggedly sweep rows, and a prior regression showed vanishing unattended work goes unread.

## D463: Supervisor eviction releases the lock before the slow terminate (2026-08-23)
- **Decision.** `_start_resident`'s eviction marks `stopping` and removes the old worker under `_lock`, then releases it before calling `_terminate`. The new worker is published only after removal, so two residents never coexist for one capability.
- **Why.** Holding the lock for up to ~9s queued every other supervisor call, freezing benchmark "Run all" on its first model. Two residents on 16GB unified memory means a swap storm, the reason eviction exists.

## D469: Finished-job TTL clock starts at first read, with a 10-minute unread backstop (2026-08-23)
Amends D462.
- **Decision.** `FINISHED_TTL_S` counts from `Job.first_read_at` (set by `list_jobs`); unread terminal rows drop after `FINISHED_UNREAD_DROP_S` (10 min); `error` stays exempt. In `list_jobs`, sweep runs before marking newly-read rows, so a row is never swept in the call that reveals it.
- **Why.** With 3s TTL, server-only jobs (scheduled runs, Python reporters) could be born and swept between 5s idle polls, never seen, breaking BG-6's "noticed by someone not watching" promise. Accepted: first read by any client starts the clock. Rejected: a shorter fixed TTL (doesn't close the gap), a ~2s idle poll (permanent request load).

## D470: Stdlib-only Python client for fused.ai mirrors runtime.js; job calls block by default (2026-08-23)
- **Decision.** `fused_render/templates/shared/fused_ai.py` mirrors `runtime.js`'s `fused.ai` surface 1:1, stdlib-only, no `fused_render` import (imports sibling `appenv.py`). Job-backed calls block by default (`wait=True`, polling `/api/jobs`); `wait=False`/`on_progress=`/`timeout=` available. `ServerNotRunning` is distinct from `AiError`. A `stalled` job raises immediately. Options are not re-validated client-side (D413); wire-key constants exist only for a drift test against the server. Relative paths resolve via `os.path.abspath()`.
- **Why.** Every Python process reinvented model ids, resident managers, progress and cancellation the server already serves. Stdlib-only is SPEC PY-15: `.py` files run with `PYTHONPATH` stripped. Python has a thread to spend; a page has a promise. Blocking up to ten minutes on a dead reporter is a detectable hang. Rejected: a pip-installable package (~150MB of deps for a 300-line shim), a `base` parameter (no page; `_child.py` already chdirs).

## D471: Both engines append templates/shared to a user module's sys.path (2026-08-23)
- **Decision.** `_child.py` and `engine.py`'s generated wrapper both append `fused_render/templates/shared` right after the module dir (never at `[0]`, so a user's same-named module wins), changed together, each deriving the path from its own file location, never an env var.
- **Why.** `import fused_ai` must work from any user `.py`. A one-engine fix repeats PY-6a's bug (PYTHONPATH injection silently failed under the fused engine, which strips env vars). Env vars aren't guaranteed in either subprocess. Proven via a real `executor.run_python` subprocess.

## D472: Server publishes server.json at bind time; staleness is the client's problem (2026-08-23)
- **Decision.** At bind (before serving) the server writes `<shell home dir>/server.json` (`{origin, pid, shared, version, started}`), best-effort swallowing `OSError`, and removes it on ordinary shutdown. A stale file is detected by the client's connect probe; no heartbeat.
- **Why.** `FUSED_RENDER_ORIGIN` only reaches server-spawned processes, and the desktop launcher picks a free port. `home_dir()` is branch-resolved so parallel servers don't collide. A failure must never stop the server starting. Rejected: heartbeat rewrites (one more thing to shut down; `os._exit` skips shutdown, so recency checks would refuse a live server while a connect probe degrades gracefully).

## D473: Playground stages draw an empty dashed result slot before any result (2026-08-24)
- **Decision.** Every stage renders a `ResultSlot` in the same JSX position and under the same heading as the filled result (`{run ? block : slot}`): dashed, no background, 200px tall on all stages, showing the capability's sidebar glyph. The embed stage's slot also covers `busy`.
- **Why.** `.pg-apps`'s deliberate `margin-top: auto` pin left ~400px of nothing that read as a page failing to load. Same slot so the first Generate doesn't reshuffle. One height, not aspect-locked (a 9:16 idle frame is a taller void). Dashed because a solid card reads as a surface that failed. Rejected: skeleton/shimmer (nothing is loading), dropping the `.pg-apps` pin (a documented decision).

## D474: Tasks page captions are one instant pointer-positioned tooltip on the ink they explain (2026-08-24)
- **Decision.** Captions use `platform/lib/hints.ts` (`data-hint`): one fixed-position panel on `<body>` at the cursor, no delay, flipping at viewport edges, resolved via `elementsFromPoint`; empty `data-hint` opts out. Title and message body carry their full text; each mark carries its own fact. Hit boxes stretch to row height; the folder chip keeps its size inside an inert `.schedule-tv-id-shield`. The folder glyph moves to the title's trailing slot (only without a file glyph), and onto the Project filter trigger.
- **Why.** Native `title` took 4–5s on first hover; CSS `::before` was misplaced and clipped. `event.target` would hit the row's stretched `<a>`. Owner: caption only "if I am on title text". Missed targets fell through to a row click that opened the task; growing the chip's padding grew its hover wash into a slab ("keep the tag/button size same"), so the band goes to a separate shield. A ring by Project falsely implied a status filter.

## D475: Models tab: engine tags always pills, outlined Try, visible load refusal, load progress, one capability order (2026-08-24)
Amends D461.
- **Decision.** Engine tags are pills in every state (dash marks unavailable). "Try" is outlined accent, not filled. A refused Load prints a one-line reason (`loadRefusalShort`) with an Engines-tab link decided on `engine.available`. A load shows `Loading…`, an indeterminate bar (no fabricated percentage) and a cancel ✕ trailing the bar. `CAPABILITY_ORDER` is one list read by all tabs, no private copies; video is listed. Final order (2026-08-25): image, text, transcription, embeddings, video. Home's `PLAYGROUND_GROUPS` head is kept in step by hand; its tail deliberately differs.
- **Why.** Unavailable tags were invisible though they say the most. Filled Try out-shouted Load, the control that costs memory. The refusal reason hid in a disabled button's `title`. A conditional ✕ moved under the pointer and `Unload` was the wrong verb mid-load. Two orders split the page; the tab where models are used wins. Text led 08-24, image restored 08-25 by the owner: a first-impression call, never a reason for per-tab copies.

## D476: Benchmark metric unit/direction moves into option text; share glyph becomes three nodes (2026-08-24)
- **Decision.** The Metric select drops its visible caption (kept as `aria-label`); unit and direction go inside option text via `metricOptionLabel` ("Speed (× realtime)", "Peak memory (lower is better)"), and the separate badge is deleted. The direction cue is one-sided and said once. Share uses the three-node share mark.
- **Why.** Option text already names the control. The badge failed twice: trailing it restated the select; leading, "× realtime" alone read as a filter chip's dismiss ✕ (D448), a false affordance, and Peak memory's badge held only "lower is better". Rejected: unbordered text (the × still misreads). The tray-arrow share mark was indistinguishable from download at 26px; three nodes match the OS share sheet.

## D477: Home strips show real-card-shaped skeletons; previews shimmer then crossfade; 300px lookahead (2026-08-24)
- **Decision.** Fused Apps and Claude Sessions render `SkeletonCard` rows using their real card classes (`.app-pcard`, `.fhb-card`), counted by measured `shown`, with no icon placeholder. A resolved-empty section gets light padding, not a card-height well. `LivePreview`, `FolderStack` and `AppPreviewCard` thumbs shimmer then crossfade; errors reveal the frame; paint flags reset on remount; a card with no entry file doesn't shimmer (D365). `loading="lazy"` comes off preview iframes. `NEAR_VIEWPORT_MARGIN` drops from 800px to 300px.
- **Why.** "Loading…" lines made sections jump twice per load. Real classes track the true box model; a shared shape still shifted Fused Apps. Shimmering a static glyph claims loading that isn't happening. A card-height empty well read as a broken box. An errored iframe is still a painted result; leaving it shimmering broke export-from-card. Lazy loading could defer `load` forever. 800px made nearly all Home rows "near", booting iframes for unseen rows.

## D479: Benchmark "Run all" becomes an fg-outlined button with the row's play glyph (2026-08-24)
- **Decision.** "Run all N models" uses `.am-bench-runall-btn`: 1px `--fg` border, transparent plate, full `--fg` text, leading `MenuIcons.play`. The margin below it collapses to the rows' 6px rhythm; the head-gap above stays.
- **Why.** The quiet grey pill sat in the gap the eye skips, tied to nothing. Rejected: accent outline (accent is data ink on this tab, would read as a selection), fill (per D475, the priciest action shouldn't be the loudest). The play glyph reuses the rows' own vocabulary. It sat in two margins owned by neither instrument.

## D480: Share receipt moves to the global toast and names the destination (2026-08-24)
- **Decision.** `ShareChartButton` pushes `pushToast` `{msg, tone}` instead of an inline note; `shareOutcomeNote` names the destination ("Chart copied to the clipboard", "Chart saved to your Downloads folder"); `cancelled` still pushes nothing. The button renders directly into `.am-bench-headtools`.
- **Why.** The inline note shifted the header controls ~220px, moving the just-pressed button from under the pointer, and read as a second heading. Rejected: pointer-following hint (D474 explains on-screen ink, not a finished action); a checkmark glyph (can't say where the card went, the receipt's whole purpose). Strings follow the house toast convention.

## D481: Benchmark leaderboard row is the whole accordion header; chevron is a fixed leading indicator (2026-08-24)
- **Decision.** Clicking anywhere on a row toggles it, except Run (which opens but never closes, with `stopPropagation`). The chevron is an `aria-hidden` indicator in a fixed-width leading column reserved on every row. The focusable disclosure (`aria-expanded`) is the model-name `<button>`, inert `<div>` on never-benchmarked rows. `?benchModel=""` means explicitly closed and survives reload; `null` opens the default. Open row plus expansion draw as one continuous card.
- **Why.** Five passes: separate `<details>` gave two expanders; a chevron button couldn't close; a 16px chevron as sole target beside a 36px row was pointless; owner asked to "make the entire row have a dropdown"; a mid-row chevron drifted ("looks odd"). Button-in-button rules out the row being the button. Rejected: trend above rows, `scrollIntoView`, native `<details>`, `auto`-width leading column (collapses on empty rows).

## D482: Benchmark panel widens to 1320px at ≥1440px; comparison chart keeps a 900px cap (2026-08-24)
- **Decision.** `.am-bench` caps at 1320px when `min-width: 1440px`; `.am-bench-compare` as a whole (body and tick foot together) keeps its own 900px cap, surplus becoming trailing margin.
- **Why.** The old 1000px rationale applies only to the comparison chart, whose fixed name column and stretching bars pull values away from names. Leaderboard rows keep name and value adjacent; trend chart and archive read better wider. Capping only the body would misalign the percentage-positioned ticks. 1440px is roughly where desktop displays take over. Rejected: widening everything (reopens the original concern), capping everything (discards harmless room).

## D483: Benchmark workload description is server fact shown behind a focusable info glyph (2026-08-24)
- **Decision.** `/api/ai/benchmark` returns `workloads` (capability → `{name, revision, params}`, via `Workload.as_dict()`); `workloadNote` builds one sentence per capability, shown as the `data-hint` (D474) on a real `<button>` info glyph beside the section `<h3>`, grouped with it so the head keeps two ends. `aria-label="What this benchmark measures"`. No glyph when there is no workload.
- **Why.** First shipped as a visible line because "this data has no ink to hover"; the owner's info glyph is ink, a real control. No native `title` (4–5s first-hover delay). A `<button>`, not a `<span>`, so the hint's focus path gives keyboard access. On the heading side because it explains the whole section, not the Metric/Share controls. Rejected: an unfocusable icon (mouse-only).

## D484: Git "Explain" replaced by "Fix with AI", handing off to the Claude sidebar via a pull (2026-08-24)
- **Decision.** The failed-operation "Explain" (`adviseOnError`) is deleted; "Fix with AI" hands the error to the Claude sidebar. Conflict resolution (`resolveWithAI`) is untouched. The prompt is never a URL param: the host stores it in memory (`_fusedClaudeAsk`) only after confirming claude is about to show (`claudeEntryReady`/`resolveClaudeAskRoute`, sidebar `_side` or `setMode` content switch), and the claude template takes-and-clears it at boot (`pullClaudeAsk`). The hop returns false when claude can't be shown. The window export is a stable wrapper reading a ref at call time.
- **Why.** A URL src is an address and cannot be "follow once": remounts replayed a stale git error into a new agent run with repo write access; a per-key cache fixed navigation but not remount. The old return value claimed delivery on any framed template, and `?_mode=git` folders lost all AI help. Rejected: reinstalling the effect on every stale dependency (they change asynchronously).

## D485: AI Models card face shows sweepable state only; identity behind an (i); engine tag and revisions removed (2026-08-24)
Amends D436.
- **Decision.** All card kinds share one skeleton (name, seal, `(i)` / size + repo id / actions). Identity facts (engine, params, quantization, format, owner) move into a fixed-position panel; the task label, engine tag, `engineHue` table and revision UI are deleted (APIs kept). A refused Load shows an amber `Switch engines` link to the Engines tab with the registry sentence as an instant hint and in the button's accessible name, capability lead-in stripped structurally. The seal marks the model, not the download. A busy modal's ✕ is not rendered (`decideClose` still refuses Esc/backdrop).
- **Why.** The grid is swept for state (here/loaded/arriving) and cost; identity is read once. A fixed panel can't shove the carousel. Hue only helped tell cards apart in a row. "Set to MLX FLUX" taught nothing. Revisions fail "does the user need to know this?". Rejected: size beside the name, a disabled ✕ (looks broken, its title never shows).

## D486: Full Disk Access nudge appears at first protected-folder read, once ever (2026-08-25)
- **Decision.** The packaged mac app silently probes FDA-gated paths (`shell/fda.py`): denied → not granted, success → granted, all missing → field omitted (no nag). A neutral notification card ("Give Full Disk Access", Open System Settings deep-link, Not now persisted forever in `fda.json`) shows only after the session's first list/stat under a protected root (in-memory flag). The grant lands as an info toast. Offered only when `sys.frozen == "macosx_app"`; `FUSED_RENDER_FDA_BANNER` overrides for dev.
- **Why.** macOS prompts per protected category; one FDA grant silences all permanently and survives upgrades (stable Developer ID bundle, D73). There is no API to request FDA, only detect and point. Showing at first touch answers the question the user has right then; persisting the flag would re-nag at launch (owner: "this should not show up like this"). A dev server's TCC identity is its terminal. Rejected: triggering on detected denials (too late to save the other prompts). Owner: "tell user to do this once and it will work forever".

## D487: "Current apps" sidebar section is its own store of apps with open work (2026-08-25)
Amended by D489.
- **Decision.** A "Current apps" section above Bookmarks lists apps with work. Redesigned 2026-08-26: a separate store, `~/.fused-render/current_apps.json` (`current_apps.py`, `GET/DELETE /api/current-apps`). A new task adds its app (`observe` in `tasks._task_rows`); nothing removes one automatically; the row's ✕ removes the app and archives its tasks (D306). Scope is every app kind (nearest folder with a declared page, plus linked apps). Uncapped (owner lifted the 5 cap), draggable order keyed by folder path, vanished folders struck through. A row opens the app page (D488). Root is `Config.fused_dir`.
- **Why.** The user works on apps, not tasks, and "which apps have something going" had no answer. No second poll: it refetches when the pulse shows a new task key. A capped shortlist answers wrong exactly when it matters. A self-pruning or pulse-derived table was the coupling the owner ended. `fused_dir` honours `FUSED_RENDER_DIR`.

## D488: App page at /apps/<folder path> with Overview and scoped Tasks tabs (2026-08-25)
- **Decision.** A new page (not an explorer mode; D264 stands) for one app: Overview runs the app in an iframe on `/render?path=<entry>` (no `_preview`, so the open is recorded, D301; entry via `GET /api/apps/entry`, D269); Tasks mounts the same `Scheduled` component with a `scope` filter and New task prefilled. Final address (2026-08-26): `/apps/<folder path>?_tab=<tab>`, whole folder in the explorer's codec, absent tab = overview; `appPathFromPath` rejects `.`/`..`/empty segments. The Overview frame stays mounted behind Tasks.
- **Why.** The explorer answers "what's in this folder", not "how is it going". A tab switch must not reload the running app. A path-per-tab amendment was reversed because a trailing segment is ambiguous with a folder named `tasks`; `_tab` is underscored to avoid colliding with tab params. Folder-path addressing lets showcase and linked apps anywhere have a page. Known: Tasks tab shares `VIEW_KEY` with `/tasks`.

## D489: A + on "Current apps" opens the /apps composer in a modal (2026-08-25)
Amends D487.
- **Decision.** A hover-revealed + on the heading opens `HeroComposer` (the same component the hero pages render) in the platform `Modal` with a new `plainBody` opt-out (`.modal-body-plain`); the create flow runs unchanged and its navigation closes the modal. The section now always renders, even empty.
- **Why.** Making an app meant leaving for /apps or /home. One component so naming, retries, pickers and navigation can't drift across three doors. The modal body's `deploy-body` skins re-styled the composer, and the owner's rule was "not redesigning anything". An empty desk is exactly where the door to make one belongs.

## D490: A skill is any skills/ directory containing SKILL.md, discovered by one module (2026-08-25)
Amended by D494.
- **Decision.** Three hardcoded skill lists are replaced by `fused_render/skill_sources.py` (`skill_sources()`, `skill_names()`), read by the plugin root (D216) and user sync (D185); `scripts/hatch_build.py` repeats the scan for the packaged copy (D106), guarded by a test that the two agree on the real repo. Membership requires `SKILL.md`; the packaged tree is cleared wholesale on copy. No allowlist: dev-only skills live in `.claude/skills/`.
- **Why.** The repo root is already a marketplace plugin shipping all of `skills/`, so lists could only diverge: `fused-render-ai` missed the build hook's list and every wheel/DMG shipped four of five skills silently, the failure D216 exists to prevent. The build hook can't import the package, so a cross-check test is the guard. `SKILL.md` because the packaged tree has a flat `skills/plugin.json` and possible leftovers.

## D492: The user-level skill copy is replaced by installing the published plugin (2026-08-25)
Supersedes D185.
Amended by D493.
- **Decision.** `user_plugin.py` installs and updates `fusedio/fused-render` into the user's Claude config on a daemon thread at startup, rate-limited per attempt (1h pending, 24h installed), and stands down entirely if `enabledPlugins` has explicit `false`. An absent key means install. `user_skills.py` is deleted; scaffold routes no longer sync into `~/.claude`.
- **Why.** Marker-guarded skill dirs were invisible to the Claude Config page and `claude plugin list`, and users couldn't update or remove them; a marketplace plugin is visible and user-controlled. Never enable or re-enable against the user's no. Not load-bearing: spawned sessions get skills from the local root (D216). A thread because spawning `claude` pre-bind killed the server before (D228). Accepted: offline machines get no skills in their own terminal. Rejected: a local-path marketplace (leaves dangling app state in user config).

## D493: user_plugin resolves config dir like spawned claude, sparse marketplace, no reinstall after uninstall (2026-08-25)
Amends D492.
- **Decision.** The config dir resolves `CLAUDE_CONFIG_DIR`, then `CLAUDE_DIR`, then `~/.claude`, as the spawned `claude` does. The marketplace is added with `--sparse .claude-plugin skills`. A sticky `ever_installed` stamp means a user-uninstalled plugin is never reinstalled.
- **Why.** Reading a different dir than the child caused hourly reinstalls and re-enabled a plugin the user disabled. A full clone was 152MB for 180KB of skills (sparse: 7MB). `plugin uninstall` leaves no `false`, so removal looked like a fresh machine and was undone within the hour.

## D494: A repo skills/ with skills is authoritative about which skills exist (2026-08-25)
Amends D490.
- **Decision.** `skill_sources()` uses the repo root wholesale when it yields any skills, consulting the packaged copy only when it yields none.
- **Why.** A per-skill union kept deleted or renamed skills shipping from a stale packaged build. Precedence requires actual skills, not an existing dir, because on a wheel `REPO_SKILLS_DIR` is `<site-packages>/skills`, which any distribution may create; treating it as authoritative-empty would ship nothing.

## D514: Background app version digest includes the interpreter (2026-08-26)
Amended by D504.
- **Decision.** `background_apps.version_for`, which decides whether a background child is reused or retired, folds in the interpreter, not just the manifest bytes and daemon file mtime/size.
- **Why.** The upgrade-rot class (OpenWhisper): a bundled-CPython swap across an upgrade must retire the child rather than reuse a venv built for a missing or incompatible interpreter. The manifest is the author's half of "did anything change"; the interpreter is the server's half.

## D500: Background-apps API takes only the page's html path, and 409s on unbuilt venvs (2026-08-26)
Amended by D634.
- **Decision.** Every `server/routers/background_apps.py` endpoint takes only `html`, resolving the folder server-side like `/api/run`/`/api/engine` resolve `py`; `enable` returns 409 on an unbuilt venv rather than building it.
- **Why.** Accepting raw folder paths is unnecessary attack surface when the `resolve_py` pattern already answers safely. A venv build can block for minutes (the `app_engine.py` reasoning). A third resolution rule is a third thing to keep in sync.

## D501: Background apps' enabled store is its own JSON file (2026-08-26)
- **Decision.** Enabled state lives in `<home_dir()>/background_apps.json`, not in `prefs.json` or `registered_apps.json`. `enabled_paths()` drops unreadable folders without rewriting the file.
- **Why.** Its read/write discipline is feature-specific and would drift if bolted onto another store's. A dedicated file means inspecting or disabling never touches stores other features own; registered apps are an unrelated concept.

## D503: A background app's interpreter resolves from its own folder only, never an ancestor (2026-08-26)
- **Decision.** `background_apps.interpreter_for` uses `projectenv.has_project_env(folder)` / `interpreter_for(folder)` on the app folder alone. A manifest-only app runs on `sys.executable`; an app declaring `[project]` deps gets a venv at its own folder.
- **Why.** The app folder is already the project boundary (`[tool.fused-render.app]`); walking up like a plain script's resolution was a bug: the reference fixture inside the repo resolved to the repo's venv and could never be enabled, and any app inside another repo would inherit that repo's venv.

## D504: Version digest hashes the interpreter path as given plus its stat, not realpath (2026-08-26)
Amends D514.
- **Decision.** `version_for` hashes the raw interpreter path plus its `os.stat` mtime/size (as the daemon file gets) and raises `OSError` if the interpreter is missing.
- **Why.** realpath collapses every venv on the same base CPython into one identity (caught failing on Linux CI where python3 aliases python3.12). And the packaged interpreter is rewritten in place on upgrade (same path, same version, new bytes), which only a stat catches.

## D505: Background children get FUSED_RENDER_APP_DIR and a stdlib self-control client (2026-08-26)
- **Decision.** `engine_host._spawn_env` exports `FUSED_RENDER_APP_DIR` from a new `Child.folder` (passed by `ensure_background` callers, not derived from `daemon`'s dirname); `templates/shared/background_app.py` is a stdlib client (`status`/`stop`/`disable`/`restart`) letting a daemon address itself. `restart()` must carry `folder` over.
- **Why.** The API resolves by page `html` (D500), so daemons had nothing to call; OpenWhisper's Quit used raw `terminate:`. A raw kill is the weakest quit: `stop()` deregisters the child, but an external kill leaves it registered and `engine_forward.py` heals it back on the next request. Mirrors `fused_ai`'s origin ladder instead of importing it to stay small. A `restart()` dropping `folder` silently lost self-addressing.

## D496: Card thumbnails are sealed by the embedder via sandbox, not policed by the shell (2026-08-26)
- **Decision.** Every display-only thumbnail iframe spreads `thumbFrame(src)` (`platform/lib/thumb-frame.ts`): `sandbox="allow-scripts allow-same-origin"`, `allow=""`. Under `_nofocus=1` (inherited from a same-origin ancestor) `runtime.js` blocks `focus()` and `select()`, re-implements `scrollIntoView` to stop at its own viewport, and `findTarget` refuses to climb out of a thumbnail so `fused.params.set` can't rewrite the shell URL (D46). The shell's scroll-restoring repair, the autofocus-strip observer, `window.__fusedNoAutofocus` and the iframe pointer-shield span are deleted.
- **Why.** Focus-on-mount scrolled /apps; owner: "NOTHING must leak out from those iframes", and shell-side repair was endless. Sandbox's presence disables autofocus/autoplay with no re-enable token and denies navigation, popups, downloads, dialogs; `allow=""` blocks inherited camera/mic grants. Same-origin kept ("sealed but functional") since `/api` and theme are origin-bound; this is feature containment, not a security boundary. Rejected: `inert` (doesn't propagate into frames), static images (apps without `preview.png` go blank). One helper so parts can't ship partially (as D348 did).

## D497: AI Models fit badge judges resident footprint on a precedence ladder with headroom thresholds (2026-08-26)
- **Decision.** Fit is computed over resident footprint: measured on this machine (`ai/footprints.py`), else curated `resident_gb`, else download size. Thresholds are headroom (`ram - 8GB` usable, easy at 60% of it) not fractions of total; Apple Silicon `iogpu.wired_limit_mb` is a hard ceiling; runners may report true peak (`serve(peak_memory=…)`). `fit` becomes `{verdict, basis, footprintBytes}` so measured verdicts read as fact.
- **Why.** Download size answers a memory question only for single-checkpoint text models: LTX-2.3 frees stages between runs, so it read "Likely too big" on a 48GB Mac that runs it; cached uncurated sizes counted every revision on disk. Thresholds alone don't fix it; measuring does, and the app already measured and discarded it. Ladder degrades to the old answer. Fractions scale wrong on big machines. A sampled resident figure isn't a peak bound. User: "the model download size in gb is not related to how much memory it will take".

## D498: Download progress is priced at the whole multi-repo download (2026-08-26)
- **Decision.** Multi-repo runners declare all phases up front via `worker_base.download_plan(phases)`, summing a grand total; job rows carry `totalScope` (`"download"`/`"phase"`), and `shared/modelSize.ts` lets a whole live total win over its never-understate rule. If any phase's size is unknown, the whole total is unknown (indeterminate bar).
- **Why.** LTX's two sequential pulls reported 19.1GB beside a 28.5GB card: two honest, unexplainable figures. Never-understate pinned displays to stale-high constants. `totalScope` avoids a flag day. Summing known with unknown recreates AI-5b's "wrong total is worse than none" defect.

## D506: Browser namespace fused.app renamed to fused.daemon; HTTP and Python names stay (2026-08-26)
- **Decision.** `static/runtime.js`'s `fused.app` becomes `fused.daemon`. Endpoints stay `/api/apps/background/*`, modules stay `background_apps.py`/`templates/shared/background_app.py`, and `kind = "background"` is unchanged. No back-compat alias.
- **Why.** "App" already named three things (fused-app folders, `ensure_app` workers, the `/apps` hub); `enable()` read as "enable this app" when it installs a resident daemon. `daemon` is the manifest's own word. The author-facing vs internal naming split is intentional and permanent; don't "fix" it (`background_app.py` can't become `daemon.py`, which is the app's own file). Old name never merged.

## D507: Daemon-starting calls reject inside preview thumbnails, client-side (2026-08-26)
Amended by D508.
- **Decision.** `fused.daemon.enable()`, `restart()` and `call()` throw a named `Error` before any request when the frame or a same-origin ancestor has `_preview=1` (reusing `IS_THUMBNAIL`'s climb). `call()` is included because `engine_forward.py` heals dead-but-enabled children on proxy. Enforced in the client.
- **Why.** OpenWhisper called `enable()` on load, reinstalling itself on every card hover. `thumbFrame` stamps `_preview=1` directly onto the served URL, so the flag is reliable. This guards careless apps, not determined ones (direct `fetch` bypasses it); a Referer-based server guard was rejected as equally suppressible. Loud error, never a silent no-op, so authors learn their page is wrong everywhere.

## D508: fused.daemon stop() and disable() are also refused in preview thumbnails (2026-08-26)
Amends D507.
- **Decision.** `stop()` and `disable()` are gated on the preview flag like `enable`/`restart`/`call`; only read-only `status()` stays open.
- **Why.** D507's reasoning was inverted: gating prevents a scrolled-past card from killing a user's daemon. `disable()` on init could un-persist a running daemon on hover, worse than accidental `enable()` because it survives restarts.

## D509: Background-apps router realpaths the app folder, matching engine_id_for (2026-08-26)
Amended by D512.
- **Decision.** `_folder_for` in `server/routers/background_apps.py`, the single place endpoints derive folder identity, uses realpath. The store layer was left on abspath.
- **Why.** `enabled` (abspath) and `running` (realpath) disagreed through symlink aliases, giving `{"enabled": false, "running": true}` and duplicate store entries. Rejected at the time: normalizing in the store, to avoid symlink retargets rewriting stored paths.

## D510: Background restart recomputes the version digest on every call (2026-08-26)
- **Decision.** `POST /api/apps/background/restart` recomputes the digest even for a live child and passes it to `engine_host.restart`'s new optional `version`; with no override `restart()` keeps the existing child's version.
- **Why.** Restarting after editing `daemon.py` tagged new code with the old version, so the next `enable` or startup tore it down and respawned it again. Heal-on-proxy wants the opposite default (keep the cached version). Rejected: routing through `ensure_background` (no `_reinit` replay).

## D511: enable/disable removed; run state and autostart are independent, autostart opt-in (2026-08-26)
Amended by D513.
- **Decision.** Endpoints `start`, `stop`, `restart` change run state only; `POST .../autostart` (`{"html", "autostart": bool}`) alone persists launch-time autostart, default off. `status()` reports `autostart` beside `running`. `engine_host._validate_background` checks the daemon against its folder's own manifest, not the store. No aliases.
- **Why.** OpenWhisper's Quit and Turn Off looked identical, differing only at next start, because `enable`/`disable` conflated run with persistence. If `start()` set autostart, every try-once call would install a permanent daemon. Validation required store membership, which breaks once autostart is opt-in; the manifest check keeps the anti-tamper property. Feature unmerged, sole caller updated.

## D512: Autostart store normalizes paths with realpath (2026-08-26)
Amends D509.
- **Decision.** `autostart_paths()`/`set_autostart()` in `background_apps.py` use `os.path.realpath`, overriding D509's choice to keep the store on abspath.
- **Why.** Leaving abspath recreated D509's divergence at the store: an alias opted in could read `autostart: false`. The symlink-retarget risk is narrow and self-healing; one folder must mean one autostart fact, and every identity computation must agree with `engine_id_for`.

## D513: _validate_background takes the declaring folder explicitly, defaulting to dirname(daemon) (2026-08-26)
Amends D511.
- **Decision.** `ensure_background` passes its `folder` into `_validate_background`; `folder` stays optional (`""` falls back to `os.path.dirname(daemon)`).
- **Why.** A manifest may legally name a nested `daemon = "src/daemon.py"`; dirname then lands in a folder with no manifest and every bring-up raised `EngineError`. Every production caller passes the folder; keeping it optional preserves flat-layout tests at no cost.

## D499: Tasks can carry images, stored once and passed to runs as pre-allowed paths (2026-08-26)
- **Decision.** The New task form attaches images by drop, paste (title or description, file pastes only) or picker; bytes are stored once under `~/.fused-render/task-shots` by the upload endpoint (sole writer), and the wire and scheduled prompt carry paths. `agent._start` gets `extra_read_dirs`, passed only for runs with images. `schedule._images` rejects any path not a realpath resident of that dir. UI: bare 36px thumbnail with an inner ✕, click opens a viewer (`#shotview` port).
- **Why.** Owner asked to match the claude template's image support. Base64 would bloat the JSON store, every run and every list response; paths cost the same on run 400, and mirror the annotation-crop pattern. Read permission only when needed avoids standing permission (and passing it unconditionally broke spawn doubles). Not the template's tempdir `shots` (12h TTL): Friday's task needs its picture on Friday. Realpath stops symlink escapes. The ported pill "looks off place"; owner wanted "just the image and the x".

## D515: fused.daemon.watch() is visibility-gated status() polling, not a push channel (2026-08-26)
- **Decision.** `fused.daemon.watch(callback)` calls back initially and whenever `{running, autostart, pid, version}` changes, polling 5s only while visible, refreshing on visibility/focus, returning an unsubscribe. In a preview thumbnail it reads `status()` once with no timer or listeners (D507/D508). No WebSocket/SSE.
- **Why.** A tray Quit left the page's state stale until reload; pages only refreshed after their own calls. A push channel can't report crashes or external kills either (nothing to push from), so it covers only what polling catches anyway; focus/visibility refresh makes the gap near-instant. Hidden tabs cost nothing. `pid`/`version` catch a same-`running` restart; `engine_id` is a folder hash and never changes.

## D516: Installed plugin rows expand to show their skills, commands, agents, hooks and MCP servers (2026-08-26)
- **Decision.** A `plugins.contents` action, keyed by plugin id, reads one plugin's contents from its `installPath` on expand, honouring `.claude-plugin/plugin.json` path relocations (a named dir replaces the conventional one); entries are anchors opening the declaring file in a new tab. `parse_frontmatter` moves to `claude_config/lib.py`.
- **Why.** The list couldn't say what a plugin does; settings files don't know contents, disk does. Lazy because walking a dozen third-party trees per visit is waste. Manifest paths are third-party: must stay inside the plugin root, walks are bounded, node_modules/dot-dirs skipped. Degraded reads are stated (torn hooks.json still opens; missing files say "reinstall"). Keyed by id so it can't be pointed at arbitrary dirs. User asked for a dropdown.

## D517: Claude Code setup strip applies install, doctor and update instead of printing them (2026-08-26)
- **Decision.** `POST /api/claude/install` runs the platform's native installer as a threaded job (`claude_install.py`) and re-probes; exit 0 with nothing runnable is a failure. `POST /api/claude/doctor` surfaces `claude doctor`'s problem/fix pairs verbatim, run only when broken or outdated. Update is offered only where `claude update` works: package-manager installs and `DISABLE_UPDATES` get `updatable: False` and the manager's own command (409 server-side); `updatable: None` still offers it. Server states `platform`/`install_command`. `_CACHE_VERSION` 3.
- **Why.** A Dock-launched app knowing the fix and asking for a terminal is wrong. Thread, not detached worker, because the re-probe and cache live in the server. Homebrew/apt etc. answer "up to date" while changing nothing. Only an authoritative negative withholds an offer. Path sniffing anchors needles (`/bin/` substring misclassified npm) and treats `/usr/local/bin` as unknown. Windows was shown a bash command. Not automated: a dead `FUSED_RENDER_CLAUDE_BIN` (we can't durably edit it).

## D518: Hub config.json is harvested and cached 13 days, not machine-scoped (2026-08-26)
- **Decision.** `fused_render/ai/hub_metadata.py` fetches `config.json` architecture facts for repos not yet downloaded and caches them in `~/.fused-render/ai_hub_metadata.json` (13-day TTL), not machine-scoped; a stale entry is served when refetch fails.
- **Why.** Fit's KV term and vision detection need architecture before any download (search results). `config.json` is a few KB. Architecture doesn't change with the machine, unlike footprints. Regressing an already-answered repo to blank on a transient failure is worse than doing nothing; silent degradation is for never-seen repos.

## D519: GPU VRAM/bandwidth detection is a cached subprocess probe, never on the verdict path (2026-08-26)
Amended by D546.
- **Decision.** `fused_render/ai/hw_detect.py` probes per-device VRAM, names, multi-GPU and bandwidth (`nvidia-smi`/`rocm-smi`/WMI+registry/`sysctl`) in `detect_hardware()`/`refresh_hardware()`, persisting `~/.fused-render/ai_hardware.json`; `fit.py`/`benchmark.py` may only call `cached_hardware()` (source-grep test). Windows' 32-bit `AdapterRAM` cap is corrected from the driver's `qwMemorySize` registry value; unified-memory APUs (Strix Halo, Grace/DGX Spark) use full system RAM.
- **Why.** Judging against system RAM is wrong on discrete GPUs. Probes take 50–500ms and can't sit on a per-row polled route. `Win32_PhysicalMemory` reads system RAM, a different quantity. APUs report a tiny carveout as VRAM, like Apple Silicon's case.

## D520: Fit's download rung adds overhead, quant-aware weights, KV cache, pool selection, Gaussian score (2026-08-26)
Amended by D541.
- **Decision.** Only the `download` rung gains a 0.5GB overhead, `params x bytes_per_param` weights by quantization, a KV term at a fixed 8192-token context (hybrid/Mamba-aware), and VRAM-vs-RAM pool with `gpu`/`cpu-offload`/`cpu-only` mode from `cached_hardware()`. A continuous Gaussian score (`COMFORT = 0.70`, `SIGMA = 0.20`), exposed in the response, replaces `EASY_FRACTION`; score is 0 when footprint exceeds pool. Apple Silicon's pool stays system RAM with the wired-limit ceiling checked first.
- **Why.** Measured/declared rungs already include real usage; adding terms would double count. Hand-curated sizes were wildly wrong (2.6 vs 18.6GB). Advertised max context overestimates real sessions. `head_dim` is derived at use, not harvest, so the store holds only what the Hub said. The step function had discontinuities a bar can't render honestly. Copy table unchanged.

## D521: Catalog's free-text params are parsed and wired into fit; MoE uses total, "effective" yields None (2026-08-26)
Amended by D522.
- **Decision.** `fit.parse_params` parses `catalog.py`'s `params` strings and `describe_catalog` passes `params`/`quantization` to `fit.verdict`. MoE `"<total>B (~<active>B active)"` uses total; a `"<N> effective"` row returns `None`.
- **Why.** Without parsing, the `params x bpp` estimate never fired for any real row, a dead path like the old `resident_gb`. Resident bytes scale with total parameters (inactive experts are still loaded). "Effective" is a compute-parity figure; the literal number was under half the real size. Divergent rows (ternary, int8 torchao) are reported and regression-locked, not hidden by wider tolerance.

## D522: A params-derived weight estimate overrides curated size_gb only when the quant is recognized (2026-08-26)
Amends D521.
- **Decision.** `fit._weight_bytes`: recognized quant → derived estimate; unrecognized quant with `size_gb` → `size_gb` exactly; defaulted bpp only when there's no `size_gb`. Tests check the rule across every curated row plus named locks on the two divergent rows. No ternary/int8 bpp rows invented.
- **Why.** Unconditional precedence shipped wrong numbers (Ternary-Bonsai 15.66 vs 6.1GB; FLUX.2-klein 2.32 vs 8.2GB, under-reporting is the dangerous direction). A defaulted bpp has no evidence; a curated `size_gb` is measured. Same "measured beats guessed" rule as the footprint ladder.

## D523: Benchmark peak memory is sampled during the timed pass, keeping the running max (2026-08-27)
- **Decision.** `_PeakSampler` replaces the single post-pass reading: a background thread samples every 0.25s during the pass, plus one sample at `start()` and one at `stop()` (idempotent, torn down in `finally`), keeping the max. `_total_memory_bytes()` gains a `GlobalMemoryStatusEx` Windows fallback, ported rather than shared with `fit.machine_ram_gb`.
- **Why.** A post-pass reading misses a decode's KV-cache high-water mark and diffusion cross-attention scratch freed per step. Bracketing samples beat the old design even for sub-tick passes. Not shared because the units (bytes vs GB) and caching (fresh vs `lru_cache`) differ.

## D524: Text tok/s estimate is bandwidth / weight_gb × 0.55 with a stated basis (2026-08-27)
Amended by D547.
- **Decision.** `fused_render/ai/speed.py` estimates tok/s as `bandwidth_GB_s / weight_gb x 0.55`, else a per-backend constant; `weight_gb` comes from public `fit.weight_bytes`. Every estimate records `method`/`backend`/`bandwidthGbS`/`contextTokens`. Backend inference is machine-level, not runner-aware. Exposed as `speedEstimate` on text-generation entries only.
- **Why.** Nothing answered "how fast" with a basis. Decode reads about one weight pass per token, so KV and overhead are excluded (they'd understate the rate). Runner-aware selection deferred: no caller threads a runner code; an honestly labelled guess is better than unasked wiring. Other capabilities use different units; a tok/s under them would mislead.

## D525: Local speed calibration factor, idempotent by never reading the old factor (2026-08-27)
Amended by D547.
- **Decision.** A factor `median(measured / uncalibrated estimate)` over benchmark text-generation runs anchored on `params_b >= 1.0` and non-MoE, clamped `[0.05, 3.0]`, stored in `~/.fused-render/ai_speed_calibration.json`, applies to every `estimate_tok_s`. `recalibrate` always divides by `_uncalibrated`. No anchors leaves the stored value untouched.
- **Why.** Repeated application must not compound; never letting the old factor into the computation makes that structural. Small models are dominated by per-call overhead the formula ignores (llmfit's anchor rule). An empty batch must not erase a real calibration.

## D526: resident_gb is set only for the two LTX-2.3 rows (2026-08-27)
- **Decision.** `resident_gb` is populated for `dgrauet/ltx-2.3-mlx-q4` (20.5) and `-q8` (29.8) as the larger single stage's measured bytes, and deliberately absent elsewhere, pinned by a test.
- **Why.** LTX's low-memory pipeline frees stages, so resident peak is the larger stage, not the download sum. Elsewhere components stay resident together and `size_gb` is already the footprint; a copy would only drift. Rejected: writing computed estimates in as `resident_gb` (stale, and falsely claims curator confirmation). New rows must argue the case in words.

## D527: GGUF sources found by probing quantizer namespaces, verified by base_model tag (2026-08-27)
Amended by D539.
- **Decision.** `fused_render/ai/gguf_sources.py` probes `QUANTIZER_NAMESPACES` for `{provider}/{basename}-GGUF`, confirming via `cardData.base_model`; ±30% param similarity is a fallback only when no tag exists; a tag naming another repo disqualifies. Cached 7 days, not machine-scoped. `catalog.COUNTERPART_IDS` untouched.
- **Why.** `COUNTERPART_IDS` maps the same checkpoint to another export format and its docstring rejects generalizing; repurposing it would misstate what it asserts. The one failure to avoid is pairing same-named unrelated checkpoints; a wrong tag is stronger negative evidence than a size match is positive.

## D528: select_gguf_recipe picks the best-quality GGUF whose summed shards fit a budget (2026-08-27)
Amended by D538, D542.
- **Decision.** `formats.select_gguf_recipe(files, budget_bytes, params=None)` collapses shard sets, ranks by `GGUF_QUALITY_ORDER`, and returns the best that fits (or the best overall with no budget); unknown sizes are estimated via `fit.quant_bytes_per_param`, imported lazily. `pick_gguf_file` (D412) stays hardware-blind.
- **Why.** `formats.py` runs stdlib-only in workers, so a top-level `fit` import would break them. A model id must mean the same bytes everywhere (D412's still-valid reason), so this is additive. Collapsing before ranking avoids judging one shard against a budget the whole set exceeds.

## D529: models.json overlay merges into curated runner lists, read per call (2026-08-27)
Amended by D536, D537.
- **Decision.** `fused_render/ai/catalog_overlay.py` reads `~/.fused-render/models.json` fresh on every `catalog.for_runner` call; matching ids replace in place, new ids append; missing file is a no-op, malformed degrades silently (the `server/templates.py` idiom). Wired only at `for_runner`.
- **Why.** Reusing a production-proven idiom inherits its tested rules: user-extensible without restart, a typo never takes the page down. Every other reader routes through `for_runner`; a second wiring point would drift.

## D530: Downloads precheck free disk space before connecting (2026-08-27)
Amended by D535.
- **Decision.** `worker_base._ensure_disk_space` raises `InsufficientDiskSpace` in `download_snapshot`/`download_file` when free space is below the listing total, before any connection. Unknown total or a failed `disk_usage` skips the check.
- **Why.** Failures surfaced as mid-transfer `ENOSPC` after gigabytes written, naming a syscall. The check uses a total already computed, adding no network call. An unverifiable figure isn't evidence of a shortfall.

## D531: Hub vision-tower fallback only when no snapshot is cached (2026-08-27)
- **Decision.** `hub_cache.has_cached_snapshot(repo_id)` gates `ai_runtime._accepts_image`'s fallback from on-disk `has_vision_tower` to `hub_metadata`'s `hasVisionTower`: used only when nothing is cached.
- **Why.** `has_vision_tower`'s False conflates "no tower" with "nothing to read"; only the latter may be overridden, since measured beats guessed. Wired in `_accepts_image` so `hub_cache.py` keeps its no-network contract.

## D532: Tool-use support comes from a curated family allowlist, not repo-id regex (2026-08-27)
- **Decision.** `registry.TOOL_USE_FAMILIES` (qwen3, qwen2.5, command-r, hermes, llama-3/mistral instruct, gemma-3/4 `-it`) backs `supports_tool_use`/`capability_tags`, which take repo id and optional `model_type`/`architecture` as arguments, no I/O.
- **Why.** Tool calling depends on the chat template; regex over ids is dishonest, so a trusted allowlist is the honest alternative at the cost of missing new families. Base checkpoints lack tool training and would fail in the chat loop. `registry.py` must stay I/O-free and testable.

## D533: Hub-reported filenames and etags are validated; .part opens use O_NOFOLLOW (2026-08-27)
- **Decision.** `_safe_repo_relative_name`/`_safe_blob_name` gate every Hub/mirror filename and etag in `worker_base._segmented_fetch` before fetch; `.part`/sidecar opens use `O_NOFOLLOW`, not `O_EXCL`.
- **Why.** A malicious repo owner controls `rfilename` as freely as a compromised mirror controls a manifest, yet only `mirror.py` validated (proven by a failing test). `O_EXCL` would break resume, which deliberately reopens `.part` files; `O_NOFOLLOW` blocks planted symlinks since we never create symlinks there.

## D534: hub_metadata network fetches move to a background sweep; routes read cache only (2026-08-27)
- **Decision.** `ai_runtime._accepts_image`/`_capability_tags` may only call `hub_metadata.cached()` (disk read). `supervisor.start_hub_metadata_refresh()` sweeps `catalog.all_suggested_ids()` through `get()` every 20 minutes, the only caller of `get()`.
- **Why.** `get()` is a synchronous 8s-timeout fetch; on the polled catalog route, GGUF repos without `config.json` could stall page loads for tens of seconds offline. Same split as `hw_detect` and the module's own docstring. TTLs bound network cost; the tick only governs retry promptness.

## D535: Disk precheck subtracts bytes already on disk so resumes are judged on remaining bytes (2026-08-27)
Amends D530.
- **Decision.** `_ensure_disk_space` subtracts `bytes_on_disk(folder)` (the figure the progress bar trusts) from the total before comparing.
- **Why.** A 30GB download interrupted at 28GB was refused with 5GB free, defeating resume. It may slightly overestimate presence across revisions; erring toward letting a resume through is safe since a real shortfall still fails loudly.

## D536: models.json overlay is keyed by the resolved shared runner key (2026-08-27)
Amends D529.
- **Decision.** `catalog.for_runner` looks up the overlay under `_SHARED_SUGGESTIONS.get(code, code)`, the same key built-ins use.
- **Why.** Overlay entries under `llamacpp-text` silently did nothing on Vulkan (and other hardware variants). Variants share one built-in list by design; the overlay must share its namespace.

## D537: Overlay rows shallow-merge over built-ins; no field deletion (2026-08-27)
Amends D529.
- **Decision.** `catalog_overlay.apply` merges `{**builtin_row, **entry}`. No `null`-means-delete convention.
- **Why.** Wholesale replace dropped `params`/`quantization` when a user only overrode `size_gb`, worsening fit/speed estimates. `null` is a legitimate value, so it can't be a delete sentinel; nothing needs field erasure.

## D538: GGUF quality order interleaves IQ quants at their bit-width tier (2026-08-27)
Amends D528.
- **Decision.** `GGUF_QUALITY_ORDER` places `IQ4_XS`, `IQ3_M`, `IQ2_M` in their bit tiers (`IQ1_M` last); within a tier the plain quant outranks its IQ sibling.
- **Why.** Listing IQ rows last ranked 4-bit `IQ4_XS` below 2-bit `Q2_K`, picking lower quality. Plain-over-IQ restates `_gguf_rank`'s existing precedence.

## D539: GGUF source cache negatives without params don't shadow later calls with params (2026-08-27)
Amends D527.
- **Decision.** Cache entries carry `paramsKnown`; a negative cached without `params` isn't reused by a call supplying `params`. Positives and with-params negatives are always trusted.
- **Why.** Without params only tag verification runs, so a weaker `()` shadowed a better-informed probe for 7 days. A confirmed tag can't be invalidated by more information.

## D540: AiCatalogModel declares optional tags (2026-08-27)
- **Decision.** `AiCatalogModel` in `frontend/src/platform/lib/api.ts` gains `tags?: string[]`, matching the wire field.
- **Why.** Consumers had to cast to reach it. Optional per the interface's convention so stale clients and fixtures don't break.

## D541: fit.verdict takes an optional hardware reading, read once per catalog request (2026-08-27)
Amends D520.
- **Decision.** `fit.verdict` gains a `hardware` keyword (`_NOT_GIVEN` sentinel) passed to `_select_pool`; `describe_catalog` reads `hw_detect.cached_hardware()` once per request and threads it to every entry. Pinned by a test counting exactly one read per request.
- **Why.** `_select_pool` re-read and parsed `ai_hardware.json` per row on a polled route. Rejected: a process-wide `lru_cache`, since the 6-hour hardware refresh exists to catch mid-session changes like an eGPU, which a forever-memo would never see.

## D542: Partially-sized GGUF shard sets estimate missing shards from known siblings' average (2026-08-27)
Amends D528.
- **Decision.** `select_gguf_recipe` estimates unknown shards from the known shards' average; the `params x bpp` table is used only when no shard size is known.
- **Why.** Dropping unknown shards always undercounts, the wrong direction for a function meant never to recommend what won't fit. llama.cpp splits by byte offset, so shards are near-equal: measured evidence beats the table.

## D543: fit.available_budget_bytes gives a pre-footprint memory budget using verdict's own logic (2026-08-27)
- **Decision.** `fit.available_budget_bytes(hardware=...)` reuses `RESERVE_BYTES`, the Apple wired-limit ceiling and `_select_pool`; on a discrete GPU it returns the combined VRAM+RAM offload ceiling.
- **Why.** A GGUF picker needs a budget before a footprint exists; two differently-computed memory answers for one machine would be worse than the old table. Combined, because `_offload_schedule` loads oversized files via CPU offload, so the question is whether bytes fit anywhere.

## D544: Worker spawns receive FUSED_AI_MEMORY_BUDGET_BYTES, computed fresh per spawn (2026-08-27)
- **Decision.** `supervisor._child_env` injects `FUSED_AI_MEMORY_BUDGET_BYTES` from `fit.available_budget_bytes()` on every spawn, popped when `None`, the `FUSED_MODEL_MIRROR_OK` pattern.
- **Why.** Bare-module workers can't import `fit`/`hw_detect`. Fresh per spawn because hardware refresh means the answer can change; an eGPU should reach the next download.

## D545: Curated GGUF recipe is the default, replaced only when it exceeds the memory budget (2026-08-27)
- **Decision.** `llama_text._resolve_curated_recipe` keeps the curated `GGUF_RECIPES` file unless its real size exceeds `FUSED_AI_MEMORY_BUDGET_BYTES`, then `select_gguf_recipe` picks the best fitting file from the same repo. `gguf_sources` stays unwired.
- **Why.** Item 14 had been built but called from nothing. Not always picking the best: a curated `size_gb` is a promise users plan around; `is_downloaded`, the checkmark and `mirror_id` key on the recipe filename, so substitution would look perpetually undownloaded; offload already makes oversized picks work. `gguf_sources` answers a different question and has no honest caller; wiring it just to be non-inert was explicitly refused.

## D546: Linux CPU name comes from /proc/cpuinfo; unified devices fall back to CPU-name bandwidth (2026-08-27)
Amends D519.
- **Decision.** `hw_detect._linux_cpu_name()` reads `/proc/cpuinfo`'s `model name` instead of `platform.processor()`; `detect_hardware` falls back to `_bandwidth_for(cpu_name)` when a unified device's own name matches nothing.
- **Why.** `platform.processor()` is often empty on Linux, so Strix Halo detection (keyed on CPU name) and its bandwidth rows never fired, leaving a tiny carveout as VRAM. `/proc/cpuinfo` is what `lscpu` reads. Reasoned from the documented format, not verified on real Strix Halo hardware.

## D547: Speed calibration's catalog lookup goes through the models.json overlay (2026-08-27)
Amends D524, D525.
- **Decision.** `speed._catalog_entry` scans `catalog.for_runner(code)` per runner code instead of raw `catalog.SUGGESTIONS`.
- **Why.** User corrections in `models.json` affected the estimate but not the calibration factor meant to correct it, so the factor was silently computed against a different weight size.

## D548: Every app folder gets a server-created, gitignored .fused/ with data/, cache/ and meta.json (2026-08-27)
- **Decision.** The server creates `.fused/` (`data/` unrebuildable state, `cache/` reconstructible bytes, `meta.json` witness of setup path) on app open (`app_fused_dir.ensure`, gated on `app_entry`) and before `init_repo` on new apps. It is gitignored, git-excluded (incl. Claude turns' `add -A`), index-ignored, refused on mounts, and has no `window.fused`/helper API. A copy is never rewritten in `meta.json`; a move triggers `claude_session_move.relocate` (per-transcript cwd membership, live sessions left) plus re-rooting server stores, appending to `migrations` only on a complete relocate.
- **Why.** Apps put state in git history, invisible scratch dirs or colliding `~/.myapp`. Dotted names are already skipped by listings and export. The cache promise makes deletion safe. On open, not just create, so existing apps get it. The recorded-vs-live mismatch is how an app learns it moved; rewriting erases the evidence. Moves strand Claude sessions keyed by cwd, which is ours to fix. Mount writes have killed mounts. No API: paths are three joins; helpers would drift. Unbounded caches could exhaust the 200k-row index.

## D549: Windows MCP registration runs bare fused.cmd, not a self-added cmd.exe /c hop (2026-08-27)
- **Decision.** The MCP entry's `command` stays the bare resolved `fused` path on every platform, including `fused.cmd` on Windows; this codebase never adds `cmd.exe /c`.
- **Why.** The MCP SDK spawns via cross-spawn, which adds its own safe `cmd.exe` hop unless the extension is `.com`/`.exe`; naming `cmd.exe` ourselves disables that and reintroduces quoting bugs (nodejs/node#7367) a JSON args array can't fix. A hand-rolled hop also breaks when both paths need quoting. Inferred from source, unverified on real Windows: if `claude mcp list` shows "added but unreachable", reopen this decision rather than silently adding the hop.

## D552: Upstream check is a server module mirroring git plumbing, triggered by GET /render (2026-08-26)
Amended by D555.
Amended by D554.
- **Decision.** `fused_render/git_upstream.py` mirrors `templates/git/ops.py`'s plumbing and `deeplink.py`'s `origin/HEAD` resolution instead of importing them; the two change in lockstep on read/detection plumbing. It's triggered from `GET /render`'s D301 open block (inside the `_preview` guard), never `/api/fs/list`. (Amended 2026-08-27: no `rebase` op remains to keep in step.)
- **Why.** `ops.py` runs standalone and can't import `fused_render` (PY-15); mirroring is the established answer (`git_show.py`). `/render` already defines "app opened"; `/api/fs/list` fires per listing behind the unrelated indexing preference. Rejected: timer or startup checks (walking every repo is the wedge-prone pattern §33 forbids).

## D554: Git companion toolbar got a Rebase button for diverged branches, since removed (2026-08-27)
Amends D552.
Amended by D555.
- **Decision.** A confirmable Rebase next to "Get latest" on genuinely diverged branches was wired, with its confirm bar actually rendered. Later the same day the button, `ops.py`'s `_rebase` and `log.py`'s `rebase_target`/`rebase_ahead` were removed as too dangerous; `_pull`'s divergence refusal points at a terminal again.
- **Why.** `_pull`'s message advertised a Rebase button that was unreachable, breaking D552's lockstep claim. Removal was the user's call: too dangerous to offer, not a bug to keep fixing.

## D555: Repo updates get their own card; off-default primary action is Switch; Rebase removed (2026-08-27)
Amended by D563.
Amends D552.
Amends D554.
- **Decision.** Repo updates render in their own card (`shell/RepoUpdatesDock.tsx`), not rows inside the jobs card. Each row offers exactly one action: Update (`--ff-only`) on the default branch, Switch (`git_upstream.switch_repo`, plain `git checkout <default>`) off it. Amended same day: Rebase removed everywhere (`rebase_repo`, the router's `"rebase"` action, `secondaryAction`). Placement later moved into `StatusBar` (D563).
- **Why.** Repo rows wedged into a jobs-only card caused "0 finished", an inert fold, a missing Clear and no dismissal; a separate card removes the wedge instead of three special cases. Switch never rewrites or conflicts with the user's commits; the row reappearing with Update afterwards is intended. User: "the rebase button is scary, let's just remove it".

## D556: Dismissing a repo row hides it until the server's next real check (2026-08-27)
- **Decision.** A per-row ✕ hides a row while `dismissed[root] >= repo.checked_at`, i.e. until the 300s throttled recheck (`CHECK_TTL_S`) produces a newer `checked_at`. The map is module-level; a full page reload may resurrect it.
- **Why.** `checked_at` already exists, so no server change is needed. Module-level survives remounts on pane switches. Persisting "ignore for now" across restarts isn't a promise this feature makes. Rejected: a server-side dismiss endpoint (a second kind of state beside a deliberately stateless in-memory check).

## D557: The repo-updates card's collapse folds every row (2026-08-27)
- **Decision.** Collapsing renders no rows at all, not a CSS height cap (which hid nothing for 1–4 rows, a shipped bug), unlike the jobs card's then-partial fold (BG-10).
- **Why.** Repo rows have no in-flight cancel a fold could strand; the header states the count; each row is dismissible. Folding everything is simpler and honest.

## D558: Bulk Clear removes terminal jobs only, never stalled ones (2026-08-27)
- **Decision.** `jobs.py::clear_finished` takes only `state != RUNNING`, dropping `is_stalled`; the per-row ✕ still dismisses stalled rows. `clearableCount`/`jobsAfterClear` match on the client.
- **Why.** "Stalled" only means no report for 30s; slow loads qualify while still running. Clearing them didn't stop the work but removed its only reporting channel, and `fused.watchJob` then told the page the work stopped, so Clear read as cancel while the process kept running. A single ✕ is a user looking at that row (BG-7); a bulk sweep can't know.

## D559: Jobs card toggle rendered as a static span when nothing is foldable (2026-08-27)
Superseded by D562.
- **Decision.** When fold exemptions (queue rows, live-run stand-in) left nothing to hide, the toggle became a non-interactive span, and `effectiveCollapsed = collapsed && foldable` avoided stranding a persisted collapse. Deleted by D562.
- **Why.** A toggle that changes nothing reads as broken. The user later rejected the whole concept of a non-foldable card.

## D560: Repo rows track which action is busy; tests stub globals instead of mock.module (2026-08-27)
- **Decision.** Rows hold `busyAction: RepoAction | null`; only the running button reads "Working…", all disabled while busy (kept after Rebase's removal). `RepoUpdatesDock.test.tsx` stubs `location`/`window`/`history` and `globalThis.fetch` instead of `mock.module`-ing router/api.
- **Why.** A shared boolean mislabelled the untouched button. `mock.module` replaces a specifier for the whole `bun test` process (first registration wins) and broke unrelated files even with a complete stub, because they depend on `navigate`'s real behaviour.

## D561: Worktree refusal message uses native path separators and ASCII (2026-08-27)
- **Decision.** `_worktree_holding_branch` runs git's reported path through `os.path.normpath`, and the message's em-dash becomes a hyphen.
- **Why.** Git reports forward slashes on every platform, so Windows users saw a path form their tools never use. The em-dash caused a real `UnicodeEncodeError` under ASCII encoding. Other em-dash messages in the module are latent and deliberately left.

## D562: Everything is foldable, including job cards; fold exemptions removed (2026-08-27)
Reverts D559.
Amended by D563.
Amends D244.
- **Decision.** Owner: "everything is foldable, even for the job cards". `rowsShown`/`foldedJobRows` are deleted; the toggle is always a real button; collapsing renders no rows. Reachability moved to the header (`cancelAll` as a function of `collapsed`, threshold 1+), later retired by D563.
- **Why.** Exemptions kept the only cancel of queued messages/live turns visible; that need moved to the header, and `jobsSummary` plus the progress bar still show something is happening. Rejected: a flag keeping exemptions (the user rejected the concept), lifting `collapsed` state (a callback is the smaller change).

## D563: Activity and repo cards move into a StatusBar inside #main; collapsed = chip only (2026-08-27)
Amends D562.
Amended by D565.
Amends D555.
Superseded by D565.
Amended by D568.
- **Decision.** The two long-lived cards move from the floating `NotificationHost` column into `StatusBar` (`platform/ui/StatusBar.tsx`), the last child of `#main`, not spanning the sidebar. Collapsed shows only the `.dl-toggle` chip (chevron, summary, jobs percentage); expanded opens a `.dl-panel` above its own chip. Cancel/Clear/rows live only in the panel; `showCancelAll` returns to a flat 2+ threshold. Toasts, `FdaCard` and the server banner stay floating. (The empty-bar-hides rule was superseded by D565.)
- **Why.** User: collapsed floating cards made the Claude template "impossible to use"; a fixed overlay never gives space back. `#main`'s flex column reserves height for free. The chip has no room for controls, so collapsed reachability is retired on purpose. Panels anchor to their own chip so two open panels don't stack. Toasts are too short-lived for a reserved strip.

## D564: Queue "Cancel all" relabelled "Cancel queued" (2026-08-27)
- **Decision.** `QueueDock.tsx`'s header button reads "Cancel queued"; behaviour, threshold and tooltip unchanged. "Clear" untouched.
- **Why.** In a card mostly of job rows, "Cancel all" read as cancelling everything, but it only withdraws queued scheduled messages.

## D565: Status bar's Models, Activity and Updates sections are always present (2026-08-27)
Supersedes D563.
Superseded by D573.
- **Decision.** `.status-bar:empty { display: none }` is removed; `#main` is permanently ~34px shorter. Each section draws an idle state in muted text with no chevron. Ordered by lifetime: Models first, then Activity, Updates. `.dl-summary` weight 600→500; tabular numerals bar-wide. Colour marks state only.
- **Why.** User: "very ugly. different categories of status bar should be always present". A vanishing bar reads as a notification tray, not a readout of machine state. 600 weight "read like a heading". Rejected: keeping `:empty` with a wider notion of non-empty (the concept itself was rejected).

## D566: Models status-bar section is a quick-info list of loaded models with Unload (2026-08-27)
- **Decision.** `shell/ModelsDock.tsx` reads the existing `useAiRuntime` poll; idle "No models loaded", active "2 models · 18 GB" with no label prefix. The panel lists each loaded model (trimmed name, resident bytes, Unload) with no gauge. Unload has no confirmation, shows "Unloading…", reports failure inline, and publishes the returned snapshot to the shared store.
- **Why.** User cut the gauge draft: "just a quick info upon clicking which we have a list of loaded models we can unload." No new backend or second request. No confirm because reloading is the undo. In `shell/` because platform may not import apps (`check-boundaries.mjs`).

## D567: New arrivals show a dot on a collapsed section instead of force-expanding it (2026-08-27)
Superseded by D574.
- **Decision.** `useAutoExpandOnNew` no longer persists or forces expansion; it returns whether an unacknowledged arrival happened while collapsed, drawn as `.dl-new-dot`, cleared when the section is opened, never written to `localStorage`. Applies to all three sections.
- **Why.** Auto-expanding popped an uninvited panel over pages like the Claude template, the exact complaint the status bar fixes, and persisted the expansion across reloads. Noticing new ids is kept; acting by force is dropped.

## D568: Status-bar chip/panel geometry fixes (2026-08-27)
Amends D563.
Amended by D569.
- **Decision.** `.dl-panel` loses `max-width: 100%` (clamped to chip width); the panel anchors to its own chip's edge (`right: 0` after D569's right-alignment); the panel head renders only with something to offer; `.dl-host` can shrink (`min-width: 0`); `.dl-panel` z-index 2001, above `.notif-host`; the chevron points up and rotates 90deg collapsed since panels open upward.
- **Why.** The panel crushed to the chip's ~130px and, once widened, grew off the viewport edge. Equal z-index let later toasts paint over open panels. Layout bugs are invisible to the test suite; verified in a running dev server.

## D569: Status bar round 3: named idle labels, right-aligned chips, SVG chevron, shrinkable model suffix (2026-08-27)
Amends D568.
Amended by D571.
- **Decision.** Idle labels: "No activity", "No updates". `.status-bar` uses `justify-content: flex-end`, panels anchor `right: 0`. The chevron is one shared inline-SVG component (`platform/ui/DlChevron.tsx`). `.dl-model` becomes shrinkable with ellipsis; `.dl-rows` sets `overflow-x: hidden`. CSS is pinned by stylesheet-level source tests.
- **Why.** User: "what is idle? what is up to date?", "the items must be right aligned", "the collapsing arrow is very ugly". A long model name pushed Cancel past the panel edge and made rows scroll sideways ("should not be scrollable"). Rejected: a `min-width` floor on `.dl-title` (fixes the wrong element).

## D571: Model suffix collapses before the job title via flex-shrink 999 (2026-08-27)
Amends D569.
Superseded by D596.
- **Decision.** `.dl-model` gets `flex-shrink: 999`; `.dl-title` stays `flex: 1 1 auto`.
- **Why.** Equal shrink cut title and model to useless stubs together. The model suffix is secondary and often redundant with the title. A 999:1 ratio makes flexbox drain the model to zero first, then the title, with no JS or breakpoints.

## D572: Job row Cancel/Dismiss show a rejected request inline instead of failing silently (2026-08-27)
- **Decision.** When `cancelJob`/`dismissJob` rejects, `JobRow` (`DownloadManager.tsx`) sets a `failure` state shown in the row's `.dl-status` line, taking priority over the job's own status until the next attempt or a success clears it. Optional `cancelFn`/`dismissFn` props are a test seam (no process-wide `mock.module`).
- **Why.** User: "the cancel button also doesn't seem to be doing anything?" An empty `catch` left the button inert on a 404/500/offline server with no feedback; "the server is authoritative" holds for success and races, not for a request that never landed. Follows D566's "must not fail silently" rule, shown inline (the row is what the user is looking at) rather than as a toast. The gap was test coverage, now closed.

## D573: Status bar follows VS Code: no chevrons, clickable name+count chips, idle text in panel (2026-08-27)
Reverts D565.
Superseded by D578 (in part).
- **Decision.** No chevron anywhere (`DlChevron.tsx` deleted). Each section chip is always a real `<button>` showing a category name plus count; the idle sentence moves into the panel (`.dl-panel-empty`); an idle chip is muted but still clickable, so an idle section now opens a panel. No inter-section rule; an open chip keeps the wash. `.q-title` no longer grows, so controls follow the text.
- **Why.** User: "the shevron doesn't belong to the status bar, lets follow vscode/cursor" — rejecting the D565-D572 design outright. A VS Code item is a label you click; a disclosure triangle is the wrong idiom. A growing title left the ✕ after a wide gap of dead space. Density and hover geometry are verified in a browser, not by tests.

## D574: An arrival auto-opens its panel transiently; outside click or Escape dismisses it (2026-08-27)
Reverts D567.
- **Decision.** `useAutoExpandOnNew` returns `{hasNew, autoOpen, acknowledge}`; `autoOpen` is transient state ORed over the persisted `collapsed` flag and never written to localStorage. A `ready` flag seeds the seen-set only from the first render that has data. `useDismissOnOutside` closes an open panel on outside pointer-down or Escape, with "inside" being the whole `.dl-host`. An open chip uses `--row-bg-active`.
- **Why.** User: "when we have something new, always show the notification. don't keep no activity displayed." D567's real defect was persisting a forced expansion, so the open stays transient. Auto-open is tolerable only paired with click-outside dismissal; scoping to the host stops double-firing with the chip and dismissal under Unload/Cancel. Without `ready`, the empty initial list made every existing item an "arrival" on page load (`ids.length > 0` won't do: an idle machine must announce its first arrival). Open and hovered chips were pixel-identical.

## D575: Models chip shows label and memory total, no count (2026-08-27)
- **Decision.** `Models · 628 MB`, not `Models 1 · 628 MB`; idle stays the bare muted `Models`. Other sections keep their counts.
- **Why.** User: "lets just have [model · memory size] and remove the count". The size is the number being watched and is already the total across models; the request named Models only.

## D576: Status bar copies VS Code's exact metrics: 22px, full-height square items, alpha overlays (2026-08-27)
- **Decision.** A fixed 22px bar; items are full-height square rectangles (no radius, no inset), 12px text at weight 400; new `--status-item-hover`/`--status-item-active` tokens are alpha overlays (white on dark, black on light). Click-to-open popovers are kept.
- **Why.** User: "lets follow exactly what vscode is doing for the status bar" — earlier rounds guessed. A radiused inset pill reads as a badge floating in the bar. Overlays read correctly whatever the bar colour (as VS Code specifies them), and the hover/active gap finally distinguishes an open item from a hovered one. Not copied: VS Code's hover tooltips, since these sections host interactive content (Unload, Cancel, ✕) a tooltip cannot carry.

## D577: Job row's amount shrinks first; no dot while the panel shows the arrival; chip % only for one job (2026-08-27)
Amended by D581.
- **Decision.** (a) `.dl-amount` is the first thing to shrink (ellipsis); the title gets a 15ch floor; %, Cancel and ✕ stay protected. (b) `useAutoExpandOnNew` returns `hasNew && !autoOpen`. (c) The Jobs chip shows a percentage only when exactly one job runs, gated at the call site. `jobFraction` uses `== null`.
- **Why.** (a) User: "the UI is not readable" — the title surrendered everything (`Downloa…`); the amount is redundant with the bar and %. Ellipsis, not a width threshold, since panel width is effectively fixed and content length varies. (b) The dot announces news the user can't see; an open panel listing it is seeing it. (c) An unweighted mean across jobs averages incommensurable work; byte-weighting rejected (can't compare with byte-less tasks, still null-poisoned). `== null` avoids `NaN%`.

## D578: Hairline separator between status-bar sections, a deliberate deviation from VS Code (2026-08-27)
Reverts D573 (in part).
- **Decision.** A short 1px muted hairline `::after` on each non-last `.dl-host`, never inside the chip button.
- **Why.** User asked twice ("can we keep the | between them?"), so the request outranks the reference. On the host because the full-height button's wash would absorb a separator inside it. A drawn hairline, not a `|` glyph, since glyphs render off-centre and inherit font weight. Short so it reads as light separation, not a structural division; it adds space so it cannot reintroduce hover-wash overlap.

## D579: Sections renamed Updates→Notifications and Activity→Jobs, user-facing copy only (2026-08-27)
- **Decision.** Labels, empty states and titles are renamed; titles follow `Show <thing>`/`Hide <thing>`. No file, class or variable renames.
- **Why.** User: Activity and Updates "sound too alike"; "git updates does not make sense out of an app. it belongs to 'notifications'". A repo update is one kind of notification; Notifications is extensible without a fourth section. `Jobs` is the codebase's own term (`jobs.py`, `/api/jobs`) and covers downloads, tasks and the queue, avoiding the subset trap of `Downloads`/`Tasks`. `Hide details` didn't tell screen-reader users which section.

## D580: A panel auto-closes when its list drains; one toggle acts on the visible state (2026-08-27)
- **Decision.** `useAutoExpandOnNew` holds one transient `Override = null | "open" | "closed"`; a non-empty→empty transition sets `"closed"` only if the panel is on screen. Docks toggle the visible state and persist only when the saved preference disagrees with the outcome. Overrides never write localStorage. Applies to all sections.
- **Why.** User: "after a job finishes, ensure we close the jobs popover if no jobs left" — the mirror of D574. Closes panels opened by any route per the unconditional wording (scoping to auto-opened is a one-line change). An arrival wins over a same-tick drain; the close fires exactly once, so a user who deliberately opened an idle section isn't fought. The unified toggle keeps D574's no-persist rule without a special case.

## D581: Reserved count slot on Jobs/Notifications chips; aggregate % removed from Jobs chip (2026-08-27)
Amends D577.
Amended by D583.
Superseded by D588.
- **Decision.** Jobs and Notifications render an always-present 2ch `.dl-count` slot inside `.dl-summary`, empty at zero. The Jobs chip's aggregate percentage is removed (`overallFraction` deleted). Models is deliberately left fluid.
- **Why.** User asked for no layout shift when jobs or notifications appear. 2ch is exact under the bar's tabular-nums. Nested in the summary so the chip's flex gap doesn't compound into dead space. Only two sections: the bar is `flex-end`, so a width change shifts only chips to its left, and Models is leftmost. The percentage shifted the bar by itself and was a third telling of per-row progress.

## D582: Only one status-bar panel open at a time, arbitrated by a platform module store (2026-08-27)
- **Decision.** `useExclusiveSection` (`platform/lib/exclusiveSection.ts`) closes losers whenever several sections want to be open; same-tick ties fall to `SECTION_ORDER` (Models wins), and a later open outranks. It only ever closes, via transient `forceClose`, never the persisting path.
- **Why.** User: "only one of the three tabs are active at one time". Must live in platform because `check-boundaries.mjs` forbids platform importing shell and participants straddle both. Not lifted into `StatusBar.tsx` (cards are opaque ReactNodes) or a context provider (needs that same edit). The tick makes simultaneous auto-opens and reloads with two persisted-open sections deterministic without migration. Closing B because A opened is the app arbitrating, not the user choosing (D567 guard).

## D583: Jobs/Notifications always render their count, zero included (2026-08-27)
Amends D581.
Amended by D584.
Superseded by D588.
- **Decision.** `Jobs 0`, `Notifications 0`; D581's reserved empty slot is removed. Models still has no count (D575 stands).
- **Why.** User on D581: "this is ugly" — the empty slot made separator spacing look uneven. An always-present number gives the same stability with no reserved dead space, and VS Code's own errors item shows `0`. The idle muting keeps `Jobs 0` reading as quiet.

## D584: Zero count renders as an outlined dot exactly one digit wide (2026-08-27)
Amends D583.
Superseded by D588.
- **Decision.** At zero the Jobs/Notifications slot holds a `.dl-zero` outlined muted circle 1ch wide instead of `0`; D583's always-render rule stands.
- **Why.** User: "job 0 and notification 0 is ugly. we can have an outlined dot". With tabular-nums, 1ch equals a digit, so swapping moves nothing. Outlined because filled already means "something new arrived" (`.dl-new-dot`); hollow muted reads as absence. A styled element, not `○`, since glyph metrics vary with the font stack.

## D585: Status-bar review fixes: visibility-based arrival, non-persisting dismiss, safe repo update (2026-08-27)
- **Decision.** (1) Arrival tests effective panel visibility, not persisted `collapsed`. (2) Outside-click/Escape close is `forceClose`, writing nothing. (3) Repo-row dismissal keys on `repoDismissSignature` (`branch@behind`), not `checked_at`. (4) `update_repo` refuses unless HEAD is on the default branch. (5) Mutations hold the check slot via `_mutation_slot`: bounded wait, then a `busy` refusal. (6) Clearing state also clears the check stamp. (7) The repo poll uses a generation counter so only the newest invocation schedules.
- **Why.** (1) A drained section otherwise went permanently deaf. (2) A sibling chip is "outside", so opening Models persisted collapse for the others (D567 guard breached). (3) `checked_at` changes every re-check, so dismissed rows returned and popped the panel. (4) On a stale row, `git pull --ff-only` silently fast-forwarded the user's feature branch to main. (5) A concurrent fetch caused opaque `FETCH_HEAD.lock` failures; never an unbounded block, never a non-blocking refusal. (6) Repos were refused `unknown-repo`. (7) Leaked duplicate timer chains.

## D586: Failed jobs move from Jobs to Notifications and signal without auto-opening (2026-08-27)
Amended by D587.
Amended by D662.
- **Decision.** Jobs draws only in-flight jobs; `error` rows are forwarded via `App` to Notifications as reused `JobRow`s under repo rows, tinting that chip. Failures set the dot only, never open or drain-close a panel. Successes and cancels don't move. Clear takes repo rows only; a failure is dismissed by its own ✕ (server-side). No new store, endpoint or persistence.
- **Why.** User suggested finished work go to Notifications; scoped to failures. `Jobs` claims work in progress, yet error rows sat there wanting attention. `jobs.py`'s `_sweep` already keeps error rows until dismissed, so this is a client re-route. The filter sits upstream of every count. A background failure deserves a mark, not a panel thrown over the user's work (the one place D574 is wrong). The two dismissal models (client-side expiring vs server-side permanent) cannot share one button.

## D587: Models never auto-opens; the hook gets neverOpen/neverClose opt-outs (2026-08-27)
Amends D586.
Superseded by D605 (`neverClose`).
- **Decision.** `useAutoExpandOnNew` takes `AutoExpandOptions {neverOpen, neverClose}`, replacing `announceOnly`. Models passes `neverOpen` (the dot still fires, drain-close and its preference are kept); Notifications' failures pass both. With `neverOpen` there is no code path to auto-open.
- **Why.** User: "the models popover should never auto open. that is user only". A model becoming resident is a consequence of something already done, a state readout, not news. Two flags because callers want different halves suppressed. `SECTION_ORDER` is unchanged, but a same-tick auto-open tie is now only Jobs vs Notifications.

## D588: One indicator per chip: an outlined/filled circle replaces counts and the new-dot (2026-08-27)
Supersedes D581, D583, D584.
Superseded by D590 (in part).
Superseded by D673.
- **Decision.** A 7px `.dl-dot`, outlined when the section is empty and filled when it holds something, is a direct flex child of `.dl-toggle`, coloured by `currentColor` (muted/fg/error). Counts, `.dl-zero`, `.dl-new-dot` and `hasNew` are deleted. Models gets no indicator this round; its size counts ready models only.
- **Why.** User: "jobs and notifications can have a empty/filled circle - no need for count"; Models' many states were "confusing". One fixed-size element removes width shift by construction, so the reservation machinery is retired. As a direct flex child it centres properly (`vertical-align` sat low). A filled "new" mark beside a filled "has something" circle is ambiguous. Loading workers carry null bytes; bring-up progress belongs in Jobs.

## D589: Models chip drops the aggregate memory figure; the per-row figure stays (2026-08-27)
- **Decision.** The chip is plain `Models`, idle keyed off `models.length`. Each row's `.dl-amount` keeps its figure.
- **Why.** User: "the memory gb next to the models isn't even accurate." `residentBytes` is worker RSS, "Not the model's size": a sum under-reports MLX's allocator pool and over-reports shared pages, so it is deleted rather than corrected. This also dissolves D588's ready-vs-loading issue. Per worker it's a comparable number and the panel's only cost signal for deciding what to unload.

## D590: One shared StatusDot circle on every chip, Models included; worded label, no counts (2026-08-27)
Reverts D588 (in part).
Superseded by D673.
- **Decision.** `platform/ui/StatusDot.tsx` renders the circle for every chip, as a direct flex child of `.dl-toggle`, with `role="img"` and a worded `aria-label` ("no jobs" / "jobs running"). No chip renders a digit in its summary.
- **Why.** User: "lets just stick to a circle for all items ... no count. just a circle outlined or filled". Uniformity is the user's remedy, and after D589 Models has the same two states. A component because copies drift (D588's centring bug). In platform because of the shell/platform boundary. Worded, not hidden, since the circle is the only state signal; not numbered, so counts aren't smuggled back.

## D591: Engines status-bar section with a Stop per running engine (2026-08-27)
- **Decision.** `engine_host.running_engines()` backs `GET /api/engines/running` and `X-Fused`-guarded `POST /api/engines/{id}/stop`; `EnginesDock` sits between Models and Jobs with `neverOpen` (drain-close kept). Rows show folder basename/module/id plus kind. Stop is non-destructive and gets no confirm.
- **Why.** User wants to stop background engines from the bar. The helper lives in `engine_host` so the router never touches its lock or private dict. Not via `/api/apps/background/stop`: it takes a page path (a folder resolves to its parent) and covers background kind only. Engines respawn or are reaped anyway. Beside Models since both report what runs now. Test file is `test_engines_api.py` because the `test_engines_router.py` basename collides in pytest.

## D592: Panel empty-state text is centred (2026-08-27)
- **Decision.** `.dl-panel-empty` is `text-align: center`, covering all four sections.
- **Why.** User asked. A single short sentence left-aligned in the panel reads as a stranded fragment; centred, it reads as the panel's own state.

## D593: Row actions (Unload/Stop/Cancel) are prominent but not styled as destructive (2026-08-27)
- **Decision.** `.dl-row-cancel` gets a filled resting background, full-colour text, more padding and a border; hover changes the background to `--row-bg-active`. No red. One class covers Unload, Stop and Cancel.
- **Why.** User: Unload "is easy to miss" — it read as more metadata. No danger styling: unloading reloads on next use and engines respawn, so red would overstate. Hover changes background because opacity doesn't read as engagement. All three get the lift so no false hierarchy is implied.

## D594: Model row memory shows real cost colour-coded vs the machine ceiling, live RSS in parens (2026-08-27)
Superseded by D600.
- **Decision.** Row reads `9.2 GB (8.4 GB)`: primary is `fit.footprint_bytes` cost (with basis), banded easy/tight/no against `memoryCeilingBytes` (wired limit, else machine RAM); the parenthetical is live RSS. Unknown cost falls back to uncoloured RSS. The chip stays aggregate-free.
- **Why.** User asked for colour against total memory plus real resident memory in parentheses. Reuses the existing footprint ladder, ceiling and basis vocabulary rather than a parallel one. Cost is primary because RSS is "not the model's size" (D589). The wired limit is Apple Silicon's real ceiling; total RAM would call a swapping model comfortable. Only `no` is red. Null is not zero. Not re-summed onto the chip (D589).

## D595: All status-bar sections default to collapsed (2026-08-27)
Superseded by D603.
- **Decision.** `loadCollapsed` reads `!== "0"`: an absent key or a storage error means collapsed; stored `"1"`/`"0"` keep their meanings, no migration. `initialCollapsed` is a test seam.
- **Why.** On a fresh profile all four panels opened at once, Engines empty over the page, the D582 arbiter picking by registration order, and users had to click each shut. Since D588-D590 the circle already says whether anything is inside, so an empty open panel says nothing. The sentinel isn't flipped so deliberate choices aren't reinterpreted. Private mode always hits the catch branch. An injectable seam, not a global localStorage stub, which has contaminated other suites.

## D596: Job row is relaid out: model on its own line, title wraps to two lines, shrink ladder deleted (2026-08-27)
Supersedes D571.
Superseded by D1316.
- **Decision.** `.dl-model` moves out of the head onto its own line between head and progress bar; `.dl-title` wraps to a two-line clamp (keeping the 15ch floor); `.dl-amount` is protected again. D571's shrink ladder is deleted, not adjusted.
- **Why.** User: "we have a ton of free space in the jobs card. why are we truncating stuff instead of placing things elsewhere?" — a row rendered a lone `F…`. The card was never short of space; the row was short of lines. The model is often a redundant restatement of the title, so it is relegated, not minced. The title wraps rather than getting its own line so short titles add no height. Tests assert in markup that `.dl-model` really sits outside `.dl-row-head`.

## D597: Live model memory uses the true macOS OS footprint, additively (2026-08-27)
Superseded by D600 (ordering).
- **Decision.** `worker_base.os_footprint_bytes()` reads `TASK_VM_INFO.phys_footprint` via stdlib `ctypes` (RSS off darwin, else None), exposed as `osFootprintBytes` and shown as the row's labelled "now" figure. `resident_bytes()`, `peak_resident_bytes()` and `footprints.py` are untouched; `resident_bytes()`'s docstring is corrected.
- **Why.** User saw `12gb (1.8gb)` while System Monitor said 23 GB. RSS does not see Metal buffers at all (the docstring claimed it did), and MLX active memory drops after a render while the process holds the pool. Strictly additive because changing the measured footprint would silently re-verdict every model's fit badge; whether it should include the pool is a separate question. `ctypes` because psutil doesn't expose this counter on darwin. Two figures are labelled since bare byte counts are indistinguishable.

## D598: Job step count joins the status line (`Denoising · 0 / 4`); percentage stays in the head (2026-08-27)
- **Decision.** `.dl-amount` moves into `.dl-status`, dot-joined with the status; the line renders if any part exists (`filter(Boolean)` join). A local failure takes the whole line with no amount appended. `.dl-pct` stays in the head.
- **Why.** User: "why isn't the step count next to denoising?" Progress facts belong together. The % stays because users scan it down a column. Amount and status are independently present (download vs task rows), so the old guard would have dropped a download's byte counts. A failure sentence is about the button just pressed; an amount after it would read as progress on the failure.

## D599: The live OS footprint is re-read on every health poll, and cleared when the worker reports none (2026-08-27)
- **Decision.** `refresh_memory` reads `os_footprint_bytes` from `/health` on every poll, assigning it whenever the worker answered — including `None`; a failed poll keeps the previous value. It is not fed to `footprints.record`.
- **Why.** It was read only during load, freezing at a pre-allocation value (436 MB shown for a 24 GB worker). `refresh_memory` is the only poll of a ready worker. Unlike the durable resident fields (where holding the last value through a failed poll is right for `fit.py`), this one is display-only and claims "right now", so prefer showing nothing over something stale. The `phys_footprint` offset was verified by measurement.

## D600: Model row reads `1.8 GB now (24 GB held)`; colour band painted on the held figure (2026-08-27)
Reverts D594, D597 (ordering).
Amended by D606.
- **Decision.** `residentBytes` leads, `osFootprintBytes` is the parenthetical, and the measured cost moves to the hover `title` with its basis and the machine ceiling. The band is computed from and painted on the held figure; no held figure means no colour, with no fallback to the primary. `footprintBytes` stays in the payload.
- **Why.** User's own pick from three options. A durable cost beside a live reading put two time axes side by side, disagreeing by ~11 GB on MLX (D601). Both figures are now "right now". Banding RSS would glow green while the machine is full — false at the moment it matters; a fallback would silently change what the colour means. Explicit render shapes avoid a lone `0` or stranded parenthetical.

## D601: Recorded debt: measured model cost under-reports ~11 GB on MLX, deliberately not fixed (2026-08-27)
- **Decision.** `peak_resident_bytes`, which feeds `footprints.py` and `fit.py`'s "measured" rung, misses the Metal pool (13.16 GiB vs 24 GiB real on FLUX). Left unfixed; the cost figure lives only in a tooltip (D600).
- **Why.** Correcting it re-verdicts every fit badge (AI Models page, Discover, download-time fit) toward "worse". Doing it properly needs its own work: migrating or clearing the footprint store (old entries are incomparable), deciding whether a measured footprint should include allocator reservations (`mflux_image/worker.py` argues not, to keep runners comparable; D310), and a pass over every verdict surface.

## D602: Panel bulk-action band becomes a footer below the rows (2026-08-27)
- **Decision.** `.dl-head` renders after `.dl-rows` in Jobs and Notifications, with tighter padding than a row and the divider hairline moved onto it as `border-top`. Class name and omission guards unchanged; not forked.
- **Why.** User: "notification UI is messed up" — a padded band holding only `Clear` at the top read as a row that failed to render; after D588/D590 the header had nothing to head. Below the list the button reads as acting on what is above it. The hairline was on `.dl-rows` and would otherwise double the panel border. Padding below the rows' keeps it from reading as another row.

## D603: The panel open/closed fold is not persisted at all (2026-08-27)
Supersedes D595.
- **Decision.** All four collapsed localStorage keys and their load/save code are deleted; every section mounts collapsed. `initialCollapsed` stays as the only way to mount pre-opened (tests). Old keys are inert; no migration. A pytest guard asserts no fold code touches `localStorage`.
- **Why.** User: "on page reload the models popover auto opens" — a stored `"0"` faithfully restored. These panels are overlays dismissed by outside click, and a popover that restores itself covers the page on every navigation; "open" is about this moment, not a preference. Makes "never auto open" hold on every path and D582's arbiter trivial. Deleted, not left unread, since a written-never-read key misleads. Accepted cost: reopening Jobs after reload.

## D604: Bulk-action footer needs two or more applicable rows; content-sized panel abandoned (2026-08-27)
- **Decision.** Notifications' footer requires `visible.length > 1`; Jobs' Clear requires `clearable > 1`; `cancelAll` already required ≥2. Only repo rows count toward Notifications' Clear. Content-sizing `.dl-panel` with `fit-content` was abandoned.
- **Why.** User: "the notification card size is still not done" — the footer was 36% of a one-row card. With one row, Clear duplicates that row's ✕, the rule `showCancelAll` already set (D562). `fit-content` on an absolutely positioned panel resolves against `.dl-host`, sized to the chip, reintroducing the crushed-panel bug; a fixed `min-width` would truncate harder and undo D596's wrapping.

## D605: Auto-close on drain counts everything the panel draws, while only `ids` announce (2026-08-28)
Supersedes D587 (`neverClose`).
- **Decision.** `useAutoExpandOnNew` gains `alsoDrawn`, ids that count for occupancy but never announce; the seen set tracks the union while arrivals test `ids` alone. Jobs passes queue rows, Notifications passes failed-job ids; ids are prefixed per source (`job:`/`queue:`/`repo:`). `neverClose` is deleted.
- **Why.** Code review: a download finishing force-closed Jobs over live queue rows (and their only ✕); updating the last repo row closed Notifications over failures. Reviving `neverClose` would trade too-eager closing for never closing. Two lists, because a plain union would make a failure an arrival and auto-open Notifications (D586). Tracking only `ids` would miss the both-empty transition. Prefixes because `sys:schedule:<entry id>` embeds queue ids.

## D606: The "held" figure is max(RSS, phys_footprint), a lower bound; equal figures drop the parenthetical (2026-08-28)
Amends D600.
- **Decision.** The row's held figure and its band use `max(residentBytes, osFootprintBytes)`; `os_footprint_bytes()` also takes that max from one `task_vm_info` read and is documented as a lower bound. The parenthetical is omitted when the two are equal (compared as bytes). `fit.py`, `footprints.py` and the fit badge are untouched.
- **Why.** Code review: RSS is not a subset of `phys_footprint`, which excludes clean file-backed pages, so mmapped GGUF/torch weights showed `8.2 GB now (1.1 GB held)` and a falsely comfortable band. Neither counter is the total (RSS misses Metal); their max is a better lower bound and keeps "held ≥ now". Applied on both sides since `resident_bytes()` can exceed kernel RSS. D601 stays separately scoped.

## D607: memoryBand's inputs intentionally differ from the AI Models fit badge (2026-08-28)
- **Decision.** `memoryBand`'s doc no longer claims the status bar and fit badge cannot disagree; its parameter is renamed `bytes`. Thresholds still match; the badge is unchanged.
- **Why.** Since D600 the bar bands the live held figure while the badge uses `fit.py`'s footprint, ~11 GB apart on MLX (D601). Intended: the badge answers "can I run this here", a durable claim stable for catalogue comparisons; the bar answers "what is this costing me now", which must move. Forcing one input would make one of them lie.

## D608: Status-bar popover width fits content between a 240px floor and 340px cap, using max-content (2026-08-28)
Amended by D610.
Amended by D625.
- **Decision.** `.dl-panel` uses `width: max-content` with `min-width: min(240px, 100vw - 32px)` and `max-width: min(340px, 100vw - 32px)`.
- **Why.** User asked a second time, showing a one-row card with a void on its right. The earlier "width jumps as rows change" argument is overruled; the bounds limit movement to ~100px. `max-content`, never `fit-content`: for an absolutely positioned box `fit-content` resolves against `.dl-host` (chip-sized), reintroducing the crushed ~130px panel. The floor is needed because `.dl-bar` has no intrinsic width; it carries the viewport guard because `min-width` beats `max-width`.

## D609: Every row's trailing ✕ is pinned to the row's right edge (2026-08-28)
- **Decision.** `margin-left: auto` on `.dl-x`, `.q-x` and `.q-spin` (one per head); `.q-open` is excluded.
- **Why.** User: "the x icon should always be at the very right of the card". The margin goes on the last item so only it absorbs slack (moving the group right was rejected in D573). All three trailing controls, so queue and job rows in one list agree on the ✕ column and `.q-spin` holds the ✕'s slot. An auto margin doesn't affect max-content width, so D608's sizing is unchanged. Stating it on the ✕ makes flushness an invariant, not a side effect of the title's flex.

## D610: Panel min-width moves to empty states and `.dl-row`; queue rows hug their content (2026-08-28)
Amends D608.
Amended by D625.
- **Decision.** The 240px floor comes off `.dl-panel` and goes on `.dl-panel-empty` and `.dl-row` (238px, preserving the same 240px card); `.q-row` gets no floor. D609's pin stays.
- **Why.** User: "the update button position looks odd" — D609's pin reopened D573's dead-space void on the other side of the row. Both sides have been tried and rejected (do not restore `.q-title` grow), so the void's source, the panel floor, is removed. The floor really protected empty states (e.g. "No jobs" collapsing narrower than its chip) and the stretching `.dl-bar`, floored via its row.

## D611: Chat screenshot button sits in the `#anncta` strip; pane capture tries the native screenshot first (2026-08-27)
- **Decision.** The camera button leaves both composers for one seat in the `#anncta` strip between Comment and Record, hidden while a mode is armed. Every pane capture tries `POST /api/capture/shot-region` first (overlay hidden), falling back to tab share, then DOM clone. The frame's content box is drawn at CSS size.
- **Why.** Owner call: the button acts on the preview like Comment and Record, not the draft (beside Send it read as attach), and the strip is shared by the home card and chat, so one copy serves both. Native capture, as in `appShot.ts` (AF-11): no share prompt, any browser, live WebGL pixels. CSS size keeps pins and crops in `annStageRect` space. Rejected: dropping the fallbacks (hidden pane, multi-display windows, no TCC grant still need a picture); device-pixel canvases (moves every coordinate for a gain `SHOT_VIEW_EDGE` caps anyway).

## D612: Chat attachments accept any file type; internal drags attach the real path with a per-turn Read grant (2026-08-27)
Amended by D615.
- **Decision.** `shotIsImage` stops gating and only picks the byte cap (4 MB picture / 25 MB other), thumbnail and wording; non-pictures are `kind: "file"`. A drop carrying `application/x-fused-path` attaches the real path with no upload; the page sends `read_dirs` per turn, which `agent.py` validates (absolute, existing, non-root, deduped) into `extra_read_dirs` Read rules. Unparseable means empty, never an error. No explorer drag source exists yet.
- **Why.** The chat could take a screenshot of a CSV but not the CSV, and the pipeline was already type-agnostic. Split caps: a picture's limit is about reading pixels; a log's bytes are content. Real path, not a copy, because an agent edit to a pruned temp copy silently loses work. Per turn because each send is a fresh spawn. Root refused (`Read(///**)` is the whole disk, D146). Listing rows use pointer-event drag (HTML5 `draggable` broke marquee selection), so reaching the chat needs a separate cross-frame channel.

## D613: Oversize readable pictures are downscaled, refusals state their cause, picture XOR glyph (2026-08-27)
Amended by D615.
- **Decision.** `shotAttachFile` probes every image's decodability (`shotPixels`). A readable image over 4 MB is re-encoded through `shotEncode`'s own ladder at `SHOT_VIEW_EDGE`, with a `viewNote`. An undecodable image falls to the file cap as `kind: "image"` with a `size` and no thumbnail. Every refusal carries a `why` on the wire, shown inline by `shotFailLabel`. Chip and receipt draw a picture or a glyph, never both; thumbnail and `size` are alternatives.
- **Why.** A dropped PNG became "no image" with no reason, and receipts wore glyph and thumbnail. The 4 MB cap is about the agent reading pixels, which argues for resizing, not refusing. One encoder ladder keeps its guards in one place. Probe every image: a .tiff object URL renders an empty box with no error. `why` rides the wire because restored turns rebuild from JSON alone. Rejected keeping the glyph: the picture is more informative.

## D614: Pictures nothing can decode are transcoded to PNG server-side; the ladder is duplicated on purpose (2026-08-27)
- **Decision.** `agent.py` action `image_to_png` (path must be inside SHOTS) decodes with Pillow, falling back to macOS `sips`, caps the longest edge at 1600 and writes a sibling `.png` (JPEG ladder if over 4 MB); never raises, deletes nothing. Called after upload for undecodable images; `view`/`thumb` become the converted file, no `size`. Failure costs only the note, never the attachment. The same ladder lives in `server/image_convert.py`, pinned by a parity test.
- **Why.** TIFF/HEIC attachments were useless: `Read` opens neither. The decoders are server-side; `sips` is the only HEIC path (no `pillow-heif`), and HEIC is the iPhone default. Original kept, sibling in the same pruned directory. PNG first (scans, screenshots), JPEG only on a measured miss. Duplicated because templates must not import `fused_render` (PY-15/D166) and `templates/shared/` is stdlib-only. Not done: HEIC on Windows/Linux.

## D615: No size cap on non-image chat attachments; 4 MB is only the picture downscale trigger (2026-08-27)
Amends D612, D613.
Amended by D617.
- **Decision.** `SHOT_ATTACH_MAX_FILE_BYTES` and `shotCapFor` are deleted; no attachment is refused for size. `SHOT_ATTACH_MAX_BYTES` (4 MB) only triggers a readable picture's downscale. The only refusal left is a failed upload.
- **Why.** Owner call: the cap protected nothing. The shots directory prunes itself, the agent's `Read` truncates long files, and `/api/fs/upload` enforces no limit. It refused exactly what D612 exists for: dropping a 30 MB log. Deleted rather than raised, since any number is the same bug one drop bigger.

## D616: A file attachment is an icon when small and opens in its own fused-render template (2026-08-27)
- **Decision.** Chip and receipt always show the 📄 glyph, as a button. `shotViewOpen` picks the template the left pane would (`/api/fs/stat`, `paneOfferable`, `paneSrcFor`) and frames `/render?path=<template>&_file=<attachment>` with `_preview`/`_nofocus` and the `THUMB_SEAL` sandbox. Every close sets the frame to `about:blank`. No iframe in chips or receipts; images keep the picture viewer; no preview falls back to the name/path/size dialog.
- **Why.** Owner call: glyph by default, preview on click, to answer "is this the right file". `/render`, not `/embed`, which nests the React shell an extra level. Reusing the pane's own logic avoids drifting from the registry and user overrides. The unmount is load-bearing: a template is a running document with a worker and polls. Iframes per chip would boot four workers for unreadable icons.

## D617: All attachment count limits removed (2026-08-27)
Amends D615.
- **Decision.** `SHOT_ATTACH_MAX` (4 per message) and `_ATTACH_DIRS_MAX` (4 Read grants per spawn) are deleted; every dropped or pasted file attaches with its own chip and each real-path directory gets its own `Read` rule. `_attach_dirs` still validates. Unchanged: the pane shot's single seat (D285) and the 4 MB downscale trigger.
- **Why.** Owner: "this is all local, remove all restrictions". Dropping a folder is a deliberate act, and nothing was protected (pruning, `Read` truncation, no upload limit). Directories dedupe, and many folders only yield a long argv, not an unsafe one. Any number is the same bug bigger.

## D618: New task card takes any file at any size via paste/drop, with server-side transcoding (2026-08-28)
- **Decision.** The 4-image cap, 4 MB cap, image-only gate and ＋ picker are deleted. `POST /api/schedule/shot` is multipart (`UploadFile` optional so a JSON body reaches the `X-Fused` guard instead of a 422) and returns `{path, kind}`. `server/image_convert.py` transcodes undrawable formats and images over 4 MB to `-view.png` (1600px edge, original kept). Files preview in their template via a sealed `/render` iframe. The server's `kind` overrides the client's guess. The `images` key stays.
- **Why.** Owner call, parity with D612–D617; the same arguments hold. Multipart because base64's justification expired. Server-side because a canvas can't resize undecodable bytes, keeping one 1600px edge app-wide. `-view.png` avoids a PNG overwriting itself. Paste and drop are the real gestures. Renaming `images` would need a migration. Not done: `agent.py` should import `image_convert`, keeping only `_in_shots`.

## D619: Scheduled task attachments reach the run as the chat's `<pane-shot>` block, with name and kind (2026-08-28)
- **Decision.** `_attachments_block` writes the chat's `<pane-shot>` block (sentence plus JSON `[{kind, view, name, viewNote}]`) between `<live-app-state>` and the user's words. A new `attachments` field (`[{path, name, kind}]`) is stored and copied to occurrences; `images` and `attachments` each derive from the other. Stored entries are never re-validated at fire time.
- **Why.** Fired task chats showed raw temp paths as if the user typed them. Reuse the chat's existing wire, already restored and stripped everywhere. A minted path can't carry the name or a transcoded file's kind. `images` kept since it is on disk and drives the Read grant. Re-validating at a tick would let one deleted file crash `_materialize` for every task. Rejected: rendering the old tail, a block after the message (read as the user's words). Not done: follow-up turns lack the task-shots Read grant.

## D620: Markdown template drops read/write mode; outline becomes a left rail; editor features added (2026-08-28)
- **Decision.** `writable` (MD-15) is the only editability gate. The outline is a permanent left rail (`outline` param, open by default, resizable); the graph section draws only when links or backlinks exist. Adds an image lightbox, code highlighting, a format bubble and a `/` menu; colours use the shell's tokens. Panels carry their own collapse buttons; narrower defaults plus a 35rem document comfort target. Links activate via the delegated JS handler (MD-31). Grips persist stored intent, never the clamped rendered width (MD-19d). Fence copy reads the live document at click time.
- **Why.** Owner's deliberate trade, risk named: autosave can now rewrite a note on open. A note's structure always exists, so the outline needs no toggle (reverses MD-19a/b placement). Chrome appears only when its subject exists. In `contenteditable` a click on an anchor places the caret. The lightbox must take focus, or typing edits the document underneath. CodeMirror reuses widget DOM, so a captured body goes stale.

## D621: `fused.ai.video` takes one reference image; default canvas follows its aspect on a 64 grid (2026-08-28)
- **Decision.** A single string `image`, conditioning frame 0 at strength 1.0; no list, frame index or strength. The default canvas derives from the image's aspect, snapped to multiples of 64; `/api/ai/video` accepts `base`. Path resolution is shared (`_resolve_reference_image`). `VideoTraits.supports_image` hides the Playground control for engines that would refuse it.
- **Why.** The engine already supported I2V and the app wasn't passing it. Multi-anchor conditioning is unverified on this hardware, and exposing it risks D413's failure: an option accepted but silently ignored or wrong. Mirrors AI-9f's single edit image. 64 because LTX's two-stage pipeline re-snaps more coarsely than 32, so the reply would echo a canvas never rendered. A control can't show a value the render won't use (AI-15).

## D622: The explorer companion pane sends `_noopen=1` instead of the overloaded `_preview=1` (2026-08-28)
- **Decision.** `ListingPreviewPane.tsx` sends `_noopen=1`; `render.py` skips recording an open for `_preview` or `_noopen`, and for pages referred by either (`_referred_by_suppressed_open`). `runtime.js` and `IS_THUMBNAIL` ignore `_noopen`. No params boundary is added on Listing.
- **Why.** `_preview` did two jobs: suppress open-recording (D301) and mark a document display-only (`IS_THUMBNAIL`, D496/D507), inherited from any ancestor. The interactive companion wanted only the first, so nested apps' `fused.daemon.*` calls were silently rejected. Two positive single-job flags (like `_nofocus`) keep runtime.js's contract simple; rejected special-casing frame identity or a countermanding `_interactive` flag. The params climb now matches the main preview's (accepted D46/D72 trade-off; `isReserved` protects `_` keys); a boundary on Listing would break the main preview's climb.

## D623: Models, Engines and Jobs chips merge into one Activity chip (2026-08-30)
Amended by D624.
- **Decision.** `ActivityDock` renders one `DownloadManager` with sections Running, Background tasks and Models, each only when non-empty, headed only when two or more show; the dot reflects running work only. Row components move to platform (allowed by `check-boundaries.mjs`). `SECTION_ORDER` becomes activity, notifications. `neverOpen` is deleted; those ids go in `alsoDrawn`.
- **Why.** Three chips for one "what is the app doing right now" question added clutter without information a sectioned panel can't show. `neverOpen` deleted, not left unused, per the "no stranded code" rule.

## D624: Models split back into its own chip; Engines stays folded into Activity (2026-08-30)
Amends D623.
- **Decision.** Chip order is Models, Activity, Notifications. `ModelsDock.tsx` is restored verbatim from before the merge, calling `useAutoExpandOnNew([], …, {alsoDrawn: modelIds})` so it can never auto-open. Model code is removed from `DownloadManager`.
- **Why.** User review asked for Models to stand apart, not Engines. An always-empty `ids` list gives `neverOpen`'s structural guarantee without a flag. A verbatim restore keeps its tests describing real behaviour.

## D625: Non-empty status-bar panels share one fixed width; empty panels hug their sentence (2026-08-30)
Amends D608, D610.
- **Decision.** `.dl-panel:has(.dl-rows)` gets `width: min(340px, calc(100vw - 32px))`; a panel holding only `.dl-panel-empty` keeps `max-content`. The `.dl-row` floor stays as a harmless minimum.
- **Why.** Models, Activity and Notifications opening at different widths side by side read as unpolished. `:has()` is a zero-JS, self-maintaining signal instead of a class every row-rendering call site must remember. The floor costs nothing and isn't stranded code.

## D626: `<workspace>/local` is one git repository for all apps, with every write pathspec-scoped (2026-08-31)
Amends D245.
- **Decision.** `app_git.ensure_local_repo` inits it lazily; a new app lands as one scoped commit; every git write is scoped to its app folder (`add -A -- <name>`, `commit … -- <name>`). An app heading its own `.git` keeps legacy behaviour (`_repo_scope`). `local_monorepo.py` migrates once: per-app history discarded (owner's call), apps with a remote skipped, redundant per-app `.gitignore` deleted, retried on failure. Deleting or renaming a whole app dir commits scoped; edits inside still commit nothing (D245).
- **Why.** 25 unpushed repos of scaffold-and-undo noise made every cross-app question 25 questions; the read side was already multi-app-safe. Bare `add -A` would sweep a sibling session's work into this commit. Rejected: a repo at `~/Fused` (a container of repos; sandbox/showcase stay external clones); grafting histories with filter-repo; a migrated-apps records file (the `.git` is the state, D397); leaving deletions uncommitted (root dirty forever).

## D628: A render waiting on a shared model load shows one merged row, not two (2026-08-31)
- **Decision.** `_wait_ready` mirrors the load row's progress onto the caller's row each tick and sets `Job.waiting_for` to the load's id; `jobs.ts` `mergedRows` hides that row client-side. The load row is never altered or deleted server-side. The merge is undone on every exit (`try/finally`). `waiting_for` is accepted only from the server. A merged row's ✕ cancels only this wait.
- **Why.** One wait appeared as two rows. The AI Models page joins on `sys:ai-model:<repo>`, so hiding it server-side breaks that page. A page able to set `waiting_for` could blank a live download's only row. D266: a load that fails after a waiter gives up must not stay invisible. A render must not cancel a load others depend on.

## D629: Local text generation gets its own Activity row, including during prefill (2026-09-01)
- **Decision.** A resident local text completion opens `sys:ai-text:<uid>`, titled with the prompt's first line and counting tokens, minted in `server/ai.py`'s `_local_relay`, not `generate_text`. A cold model opens no text row (409 with the load's id). The worker emits a `prefill` frame and a 10s watchdog restates the row and polls cancel until the first token; `try/finally` guarantees a terminal state. Local models only.
- **Why.** Text was the only capability reporting nowhere. The relay already owns done/error/cancel verdicts and mints ids for other kinds. A cold-load row would be D628's doubling. Silent prefill would cross `STALE_AFTER_S` and read as stalled; restating is honest about live work. No prefill percentage: it is one forward pass.

## D630: A writable project's venv lives at `<project>/.venv` (2026-09-01)
Superseded by D1606 (in part).
Amends D376.
- **Decision.** `projectenv.venv_dir_for` returns `<project>/.venv` unless `FUSED_RENDER_VENV_IN_TREE=0`, the folder is inside the `fused_render` package (D376), or a create-exclusive writability probe fails (memoised). `gc()` reclaims home-store venvs now relocated by policy. A hand-made `.venv` is adopted if its interpreter runs, else rebuilt. AI runner folders keep the home store. Release staging ignores `.venv`. `venv_key_for` is unchanged.
- **Why.** `.venv` is what uv, VS Code and the notebook kernel picker look for. The runner tree is read-only (AppImage, Program Files). A rename no longer orphans the venv. Deleting unmarked in-tree venvs would destroy users' hand-installed packages. Rejected moving existing venvs: a rebuild from the uv cache beats a move's failure modes. Accepted: losing cache hardlinks across mounts.

## D631: `fused.ai` becomes a namespace of verbs with one options object, `provider`, and shared result fields (2026-09-01)
Amended by D700.
- **Decision.** `fused.ai.text({prompt, ...})`; the callable `fused.ai()` is removed with no alias. All five verbs take one options object, `provider` (`local`|`claude`) and `abortSignal`, and return `provider`, `finishReason` (`stop|length|cancelled`) and `warnings[]`. Tier order is fixed in code. Mismatches are refused; an unsupported tunable yields an `unsupported-setting` warning, but semantic flags (`history`, `raw`, `images`) still 400 on Claude; a non-text verb on `claude` is a 409 `unavailable`.
- **Why.** Text is one capability of five. The slash-shape routing rule breaks once a tier has repo-like ids, so `provider` is a separate field, not a model-string prefix. Fixed order because the local/claude boundary is where the prompt leaves the machine. "400 on any missing tunable" doesn't scale across tiers. Hard break (owner, 2026-09-02): an alias keeps the old reading alive and there are no external consumers. Gateway tier deferred.

## D632: Every `fused.ai` verb resolves with one AI-SDK-shaped result frame (2026-09-01)
- **Decision.** `{provider, finishReason, warnings, usage, response: {id, modelId, timestamp}, providerMetadata}` plus one verb payload (`text`; `images: [{path, url, mediaType}]`; `videos`; transcript fields; `embeddings`/`values`). No top-level `model`, no echoed inputs, camelCase. Server-side facts (snapped sizes, invented seed) go under `providerMetadata`. Files stay on disk; no base64. Job-backed routes keep their transport reply; the frame is assembled at resolve time.
- **Why.** Five verbs returned five different bags. Owner: "do what the Vercel AI SDK does, it's the standard". camelCase reverses RH-11's snake `usage`, avoiding two vocabularies in one object. Rejected: an echo block, a top-level `model` beside `response.modelId`, bytes in the payload.

## D633: `fused.ai` inputs are learn-once: closed envelopes, `onChunk`, page-relative files, camelCase wire (2026-09-01)
- **Decision.** Text joins D413's closed envelope; `onChunk` is the one partial-result callback (`onSegment` gone); text's `images` are page-relative; `/api/ai` speaks camelCase (`systemPrompt`, `maxTokens`, `topP`), with `_local_relay` the one place it meets the worker's snake_case.
- **Why.** An option, callback or path rule must mean the same on every verb; text silently dropped typos. Rejected: accepting both spellings (not closed); `onChunk` for image/video steps (progress, via `onProgress`). Kept different on purpose: singular `image` vs text's plural `images` (cardinality) and per-modality primary nouns.

## D634: Engine child kinds collapse to template and background; a manifest declares `daemon =` or `main =` (2026-09-01)
Amends D500.
Amended by D641.
- **Decision.** The warm `/api/engine` worker (`routers/app_engine.py`) is deleted. A folder's `[tool.fused-render.app]` declares exactly one of `daemon = "x.py"` (its own HTTP surface) or `main = "x.py"` (the shipped `engine_worker.py` calls `main(**params)` on `POST /call`); the manifest has no `kind`. `idle_timeout_s` is a per-folder float: `daemon` defaults to 0 (never reaped), `main` to 900s. Background start/restart fall back to `sys.executable` instead of the unbuilt-venv 409; `resurrect_autostart` still skips.
- **Why.** Three near-duplicate mechanisms for one concept (a folder's supervised Python) differed only in lifetime preference; two knobs replace three code paths. A `kind` whose only job was choosing a reap rule is better replaced by the float that rule reads. The fallback removes a manual "open it once" step for a live request, as `/api/run` already does.

## D635: Each app build gets a fresh `_AiSession`, so its asyncio.Lock never crosses event loops (2026-09-01)
Amended by D642.
- **Decision.** `prewarm_ai()` builds and installs a new `_AiSession` on every call instead of reusing one built at import time.
- **Why.** An `asyncio.Lock` binds to the first loop that contends it and raises when later contended from another; two app builds in one process (exposed by xdist distribution on Windows CI) shared it. Rejected: skip/xfail (the shared-state bug is real and would resurface); a loop-agnostic lock (a per-build session is simpler and matches how `app.state.pooled_client` is scoped). Reproducing it requires genuine contention.

## D636: `main =` apps come up on the first call and re-warm after idle reaping (2026-09-01)
Amended by D651.
- **Decision.** `reap_idle_children` keeps the dead Child record so `engine_forward._forward`'s heal-on-proxy can revive it (autostart folders need this). `fused.daemon.run()` calls `daemonStart()` itself when not known running. `call()` still requires an explicit `start()`, and `stop()` still fully clears the record.
- **Why.** `run()`'s docs promised transparent bring-up; the code disagreed. `stop()` means "quit, stay down until `start()`", while idle retirement is an invisible, resumable pause and must not share it. `call()` hits arbitrary side-effecting author routes, unlike `run()`'s one safe `/call`. Steady-state `run()` adds no request.

## D637: The proxy's 60s per-call budget applies only to `main =` apps (2026-09-01)
- **Decision.** `CALL_TIMEOUT_S` is keyed on `child.module`, not `idle_timeout_s > 0`, which still gates busy accounting.
- **Why.** The 60s budget was meant for the shipped worker's short request shape. A `daemon =` author who opts into idle reaping must not have every route of their own HTTP surface silently truncated.

## D638: `_validate_background` checks a `main =` module against the folder's own manifest (2026-09-01)
- **Decision.** The `DEFAULT_DAEMON` exemption takes `module` and requires it to resolve to the exact file the manifest declares as `main =`.
- **Why.** The docstring claimed this; the code only checked the daemon path, so any module passed for a folder declaring some `main =`. Real callers derive `module` from the manifest, so this is defence-in-depth matching the documented contract.

## D639: `version_for`'s digest covers the shipped worker for `main =` apps (2026-09-01)
- **Decision.** For a `main =` manifest the digest also stats `engine_host.DEFAULT_DAEMON` (mtime/size), besides the user's module.
- **Why.** Otherwise a changed `engine_worker.py` left the digest unchanged, and a child built against an older worker was reused across an app upgrade instead of respawned, losing the guard the deleted `APP_WORKER_VERSION` gave.

## D640: `ensure_background` re-stamps `last_used` after a fresh spawn (2026-09-01)
- **Decision.** `child.last_used = time.monotonic()` right after `_spawn(child)` succeeds.
- **Why.** `last_used` is set at construction, before `_spawn`, which can block up to `BOOTSTRAP_TIMEOUT_S` (120s); a short idle timeout could reap the app before it served a call. Mirrors the deleted `ensure_app`.

## D641: Background start/restart keep the interpreter fallback but name an unbuilt venv when it fails (2026-09-01)
Amends D634.
- **Decision.** Manual start/restart still try `sys.executable`; a resulting spawn failure returns `background_apps.unbuilt_deps_reason`'s actionable message. `resurrect_autostart` uses the same helper and logs it, skipping without attempting.
- **Why.** The generic "exited before it started" 502 told callers nothing. `/api/run` pre-flights and returns `needs_install`, but copying that means a pre-emptive block, the blanket 409 D634 removed; background apps have no install-and-retry client flow. Only the error message improves.

## D642: Each app owns its AI session via `app.state.ai_session`; a request resolves it once (2026-09-01)
Amends D635.
- **Decision.** `prewarm_ai(app)` stores the session on `app.state.ai_session`, `shutdown_ai_session(app)` closes that one, and `api_ai`/`api_index_ask` read it once per request and thread it through. `_AI_SESSION` remains only a default for callers with no app.
- **Why.** With overlapping builds, app A's shutdown closed app B's session and orphaned A's `claude` subprocess. The same reassignable global let one in-flight request see two sessions; fixing only shutdown would leave that rarer variant.

## D643: `Child.kind` is deleted; at-most-once proxying is keyed on a declared `retry_post` (2026-09-01)
Amended by D648.
- **Decision.** `routers/engines.py`'s `at_most_once` is `not child.retry_post`, sourced from `Manifest.retry_post` (default false); templates read it via `_retry_post_for(daemon)` after validation, never as part of it. The map template declares `retry_post = true`.
- **Why.** An identical truth table today. The rule now rests on the daemon's declared HTTP-safety property rather than on its bring-up path, so background apps can opt in and a future non-idempotent template defaults to safe instead of a blanket "templates are exempt" carve-out.

## D645: `ensure_background`'s reuse check drops its kind guard without a folder replacement (2026-09-01)
- **Decision.** Reuse needs only `_matches(...)` plus liveness, as `ensure()` already does.
- **Why.** A folder-truthy guard breaks reuse for an empty folder (a tested case). Safe because `_matches` compares the daemon path and engine ids are disjoint (`bg_<sha1-prefix>` vs bare template names like `"map"`).

## D648: Real background-app call sites pass the manifest's `retry_post` to `ensure_background` (2026-09-01)
Amends D643.
- **Decision.** `resurrect_autostart`, `api_background_start` and `api_background_restart` pass `retry_post=manifest.retry_post`, each covered by an end-to-end test with a real manifest and spawned child. Other manifest fields were already threaded.
- **Why.** Code review found every real background child got the default `False` regardless of its manifest; the existing test built a `Child` directly, so the gap shipped unnoticed.

## D649: Background status reports the folder's declared `protocol` from its manifest (2026-09-01)
Amended by D654.
- **Decision.** `GET /api/apps/background/status` loads the manifest and returns `"protocol"`: `"main"`, `"daemon"`, or `null` with no valid manifest (still a 200).
- **Why.** Lets `run()`/`call()` learn which method a folder wants on the round trip they already make. Read from the manifest, not `Child.module`, because a not-yet-running folder has no `Child`; protocol is a property of the declaration, not the run state.

## D650: Public `run()`/`call()` enforce the protocol; a shared `_daemonProxyPost` does the mechanics unchecked (2026-09-01)
- **Decision.** `run()` rejects a `daemon =` folder, naming `call(path, body)`; `call()` rejects a `main =` folder, naming `run(params)`; a `null` protocol gets neither check. `_daemonProxyPost` learns state, brings the daemon up and POSTs, with no protocol check.
- **Why.** `run()` used to be built on `call("/call")`; a check inside the shared path would make `run()` on a valid `main =` folder reject itself. Factoring the mechanics out keeps one POST path and puts protocol knowledge only in the public methods. Rejected: a skip-check flag or a duplicate entry point.

## D651: `fused.daemon.call()` brings the daemon up transparently; the start-first gate is deleted (2026-09-01)
Extends D636.
- **Decision.** Like `run()`, `call()` runs `daemonStart()` before the proxy POST when the daemon is not known running.
- **Why.** The real guard against an uninvited spawn is the preview check (`IS_THUMBNAIL`/`_daemonRejectPreview`, D507/D508), applied first by both methods, and heal-on-proxy would revive a reaped child anyway. The gate only made `daemon =` authors call `start()` for no safety gain. Rejected relaxing it for `main =` only: behaviour secretly depending on protocol is what D650 fixes.

## D652: The idle reaper only considers live children (2026-09-01)
- **Decision.** `reap_idle_children`'s candidate filter also requires `_alive(c)`, checked under `_lock` (a local `Popen.poll()`, not I/O).
- **Why.** Reaped records are deliberately kept so `restart()` can revive a `main =` app, but their stale `last_used` made every later sweep re-terminate the same dead child, signalling a pid the OS may have recycled.

## D653: `restart()` re-stamps `last_used` after spawn and replay (2026-09-01)
- **Decision.** `child.last_used = time.monotonic()` after `_spawn`/`_replay` succeed, before publishing the child.
- **Why.** As in D640: the construction-time stamp predates `_spawn` and `_replay`, which can take real time, so a short-timeout `main =` app could be idle-eligible the moment it restarts, including via heal-on-proxy.

## D654: Background start/restart responses include `protocol` (2026-09-01)
Amends D649.
- **Decision.** Both return `"protocol"` via a shared `_protocol_for(manifest)`; no new I/O.
- **Why.** `run()`/`call()` only fetch `status()` while the engine id is unknown, and `start()` sets it, so "start, then call the wrong method" left the protocol `null` and skipped the mismatch guard. `stop`/`autostart` set no engine id, so they have no such hole.

## D655: Search drops gitignore filtering entirely (2026-09-01)
- **Decision.** `index_gitignore.py` and all search/index/walk `.gitignore` filtering are deleted. `server/gitignore.py` keeps `_IgnoreOracle`/`_empty_git_dir` (used by `.fused` app export in `appfile.py`) and `_git_ignored` (`/api/fs/list` dimming).
- **Why.** Sweeping `git check-ignore` over a live background corpus needed a subprocess verdict pool and an on-disk cache only to catch up with what the scanner's ignore list should exclude up front; static index-time names (D656) replace it. The oracle is not dead code: app export depends on it.

## D656: Default index ignore names add dist, build, out, target, coverage, vendor; no migration (2026-09-01)
- **Decision.** `DEFAULT_IGNORE_NAMES` grows; only new configs get it, saved configs keep their list, so no silent rescan or dropped files. `SHARED_IGNORE_DIRS` is untouched.
- **Why.** With D655, these are the only mitigation against indexing huge generated build trees. Accepted trade-off: an ordinary word may name a real folder, so the list stays user-editable; the live walk floor stays unchanged, where a false positive would be a visibly missing file rather than a background gap.

## D657: Unused `/api/index/lookup` and `/api/index/runs` routes deleted; stats breakdown is opt-in (2026-09-01)
- **Decision.** Both routes and `query.lookup`/`pattern_for` are deleted (`runner.list_runs` stays internal). `/api/index/stats` returns totals with `types: []` unless `breakdown=true`, and prunes partitions to the requested root.
- **Why.** No caller remained; an unused general read route is a maintenance cost (escaped SQL, sort allowlist, tests) already subsumed by guarded `POST /api/index/query`. The per-extension `GROUP BY` was a tax on callers wanting only totals.

## D658: Tests for the deleted search gitignore filtering are deleted (2026-09-01)
- **Decision.** Three gitignore tests in `tests/test_search_index.py` are removed.
- **Why.** They exercised behaviour D655 deleted. Standing rule: a test for deleted behaviour is deleted, not skipped.

## D659: Index read routes share `cancellable(request)`; an abandoned request gets a quiet 499 (2026-09-01)
- **Decision.** `index/cancel.py`'s context manager covers stats, search, query, ask and rank; `query.stats`, `search_under` and `run_guarded` take a token. The token and `TIMEOUT_S` both interrupt the connection, but only the token's becomes `Cancelled`; `_guarded` re-raises it rather than a 400. Scans are excluded; `ask` wraps only its SQL, after the AI relay.
- **Why.** A cancelled request is normal for a per-keystroke search box, so it's logged at debug only. Scans are detached jobs with their own cancel flag. The AI relay owns its own cancellation, and a token bound before it would sit idle.

## D660: Indexing's "Restore defaults" unions missing defaults into the user's list (2026-09-01)
- **Decision.** `unionWithDefaults` keeps every user line verbatim and appends missing defaults; a note names them when `missingDefaults(config.ignore, defaults)` is non-empty; the button is disabled when the union is a no-op. Comparison uses the saved config, ignoring comments and blanks, order-insensitive.
- **Why.** D656 did not migrate saved configs, so existing users silently lacked the new mitigation. Replace semantics meant users with their own entries would never press it. Comparing saved config, not live text, stops typing from flipping the note.

## D661: Task and scheduled-message runs, and the queue, leave the Activity chip (2026-09-01)
- **Decision.** The queue slot, `useQueue()` and `queue-dock-lib.ts` are deleted; `jobRows` excludes every `sys:schedule:*` job in any state. `DownloadManager` gains `onJobsReported`. The toast remains the surface for a scheduled run's outcome.
- **Why.** User: "a task is not something I even want in the activity. that was added unintentionally". Flagged loss: no Activity control to cancel a running scheduled turn. Flagged trade-off: `pokeTasks()`'s fast-poll loses its trigger.

## D662: Every terminal job, not only failures, routes from Activity to Notifications (2026-09-01)
Extends D586.
- **Decision.** `jobs.ts` adds `isTerminal`/`terminalJobs`; Activity shows only running/waiting jobs. `.is-failure` tint still fires only for real errors. A terminal job (done, cancelled or error) can never auto-open a panel.
- **Why.** Activity is for what is happening now, not a log (BG-10). Once cards leave Activity on going terminal, Notifications is the only record of any completion, which is what makes it worth keeping as a log (D663).

## D663: Finished jobs are kept until dismissed; `MAX_JOBS` bounds them (2026-09-01)
Amended by D669.
- **Decision.** `jobs.py`'s `_sweep()` exempts all `TERMINAL_STATES` plus `WAITING` from age-out, replacing the per-row read-gated TTL; `MAX_JOBS` is the bound. `FINISHED_TTL_S`, `first_read_at` and `mark_read` stay (they have independent callers).
- **Why.** Notifications is now a log; a `done` row expiring 3s after its first read was deleting the entry Notifications exists to keep before the user had looked.

## D664: A toast announces when a background engine retires on its own (2026-09-01)
- **Decision.** `ActivityDock.tsx` diffs successive `useRunningEngines()` snapshots, skipping the first snapshot and engines the user just asked to stop.
- **Why.** Nothing server-side reports idle retirement as an event, so a missing engine is the only signal. The first snapshot has nothing to diff against, and a deliberate Stop already has its own feedback.

## D665: No job card may render a title alone; `jobDetail` is the last-resort detail line (2026-09-01)
Amended by D666.
- **Decision.** `jobDetail(job)` builds a line from facts every job carries (`kind`, `started_at`, `stalled`), e.g. "Download · started 2m ago · not reporting". It applies at the call site only when status and amount are both empty. `engineDuration` moves to `jobs.ts` as the shared formatter.
- **Why.** Applied at the call site, not inside `jobStatusLine`, because a running job can carry an amount with no phase text, which `jobStatusLine` never sees; real detail, progress and failure text must win.

## D666: `jobDetail` measures durations on the server's clock (2026-09-01)
Amends D665.
- **Decision.** `jobDetail(job, nowS)` takes `JobsSnapshot.now`, threaded down to `JobRow`; it defaults to the browser clock where no server time exists.
- **Why.** Code review: comparing a server timestamp with the browser clock drifts after tab throttling or sleep, giving wrong durations, the failure `JobsSnapshot.now` exists to prevent.

## D667: After keep-until-dismissed, busy maps use active jobs only and finished jobs get their own Clear (2026-09-01)
- **Decision.** `activeJobByModel` (non-terminal only) builds the AI Models busy maps, and `RepoCard`'s gates check `!isTerminal`. Notifications gains a separate Clear for finished jobs at 2+ (D604), using `POST /api/jobs/clear`. `MAX_JOBS` (64) is the sole registry bound (finished evicted first; server-owned running never, D288). `failedJobs` deleted; `GRACE_MS` kept, as it holds the active poll briefly after the last running job.
- **Why.** Presence-keyed maps left a model card "busy" for the session once finished rows persisted (D663). The two Clears stay separate: repo dismissal is local and expires, job dismissal is server-side and permanent.

## D668: Engine stop-markers are consumed only by the snapshot that drops the engine; schedule jobs skip Notifications (2026-09-01)
- **Decision.** `retiredEngines` deletes an id's stopping marker only on a snapshot where the id is actually missing within `STOPPING_GRACE_MS`. `onJobsReported` filters through `jobRows` before `terminalJobs`, so `sys:schedule:*` jobs never reach Notifications.
- **Why.** A rejected Stop or a revived engine consumed the marker for nothing, silencing a later genuine retirement toast. Schedule runs were piling up silent Notifications entries on top of their own toast.

## D669: Keep-until-dismissed narrowed: schedule rows age out, WAITING is never evicted, Clear takes terminal only (2026-09-01)
Narrows D663.
- **Decision.** (1) `sys:schedule:*` rows return to the read-gated TTL clock. (2) `WAITING` rows are excluded from `MAX_JOBS` eviction, like live server-owned running rows. (3) `clear_finished` clears only `TERMINAL_STATES`.
- **Why.** (1) No surface shows or dismisses schedule rows, so they accumulated and saturated `MAX_JOBS` within hours. (2) A `WAITING` row's `updated_at` never advances, so the cap evicted it first, e.g. uv's "Install anyway" prompt. (3) `state != RUNNING` silently cleared `WAITING` prompts the button never showed.

## D670: Notifications routing hides waited-on loads first; the two Clear buttons get distinct labels (2026-09-01)
- **Decision.** `terminalNotifications(jobs)` composes `mergedRows` → `jobRows` → `terminalJobs`. The buttons read "Clear updates" and "Clear finished". `clearableCount` and the dead `.q-*` queue CSS are deleted (`.q-all` stays).
- **Why.** A poll between a load finishing and its waiter clearing `waiting_for` put a duplicate entry in Notifications. Adjacent buttons with different semantics (client-side reappearing vs server-side permanent) were told apart only by a hidden `title`.

## D671: A successful task or scheduled message produces no toast (2026-09-01)
- **Decision.** `toastForEvent` returns `null` for `done`; failure and `missed` remain persistent toasts with an "Open" action to `/tasks`. `schedule.py`'s `done` event is still emitted for the Tasks-page pulse and acks.
- **Why.** User: "why does task completion still show toast messages?" / "remove that too". The Tasks page holds results. Failures and misses have no other surface after D661, so silence there would be worse than the noise.

## D672: Bun test suites share one complete DOM shim (2026-09-01)
- **Decision.** `platform/lib/testDomShim.ts`'s `installDomShim()` (idempotent, `??=`) carries the union of `window`/`location`/`history` members any module reads at module scope; suites call it instead of hand-rolling stubs.
- **Why.** Bun shares one `globalThis` across files, so whichever partial stub ran first decided the shape, making suite order load-bearing (`window.addEventListener is not a function` after an unrelated change shifted order).

## D673: Status-bar chips show counts, names and progress; panels open on hover and pin on click, never auto-open (2026-09-01)
Reverts D588, D590.
- **Decision.** `platform/ui/StatusChip.tsx` draws every chip: a label, a numeral when there is more than one thing (Notifications from one), and a 2px progress line on top. Models shows the one model's short name or `Models 2`; Activity shows the one job's verb (from `detail`, then title, then kind) or `Activity N` over the mean fraction; a failure turns Notifications' count badge red. `useStatusChip`: hover opens, leaving closes, click pins; one panel open. `autoExpand.ts` and `StatusDot.tsx` are deleted.
- **Why.** User: panels clashed with the Claude composer; wanted minimal progress, job type, counts, the model name, "hover should show the windows, and click would keep it open". The clash came from auto-open. Rejected a bottom drawer: hover would jump the layout. Reading the verb from `detail` keeps the chip consistent with the page ("Denoising"). Mean, not Σdone/Σtotal, since units differ.

## D674: A session host owns the `claude` CLI's stdin for the whole chat session (2026-09-01)
- **Decision.** `_start` writes `meta.json`/`err.log` and the opening message to `run_dir/inbox/*.json`, then detaches `session_host.py` (stdlib-only, loaded by path), passing a JSON request over stdin, never argv. The host spawns the CLI with `--input-format stream-json --replay-user-messages`, drains the inbox every 0.2s and reaps after 30s idle (env-configurable). `run_dir/pid` holds the host's pid, then the CLI's. `_claude_argv` is the single argv builder; message text never rides argv.
- **Why.** argv is visible to every local user via `ps`. `_cancel`'s `killpg` needs the CLI's process-group root. `--replay-user-messages` is the only way to confirm a mid-turn follow-up reached the CLI's queue. Fork-safety is unchanged (spawned from the isolated bare-python helper). Inbox dirs take repeated writes, so `_private_dir`'s exclusive create is guarded.

## D675: `_turn_state` reads only `out.jsonl`; a live run needs both a live pid and an open turn (2026-09-01)
- **Decision.** `_turn_state(run_dir) -> (turn_open, tasks_pending)`; `_live_run`/`_live_sessions` gate on `_alive(run_dir) and turn_open`. `_registry_running` skips headless rows whose pid is one of RUNS' own.
- **Why.** A run with no `out.jsonl` reads as open, so `turn_open` alone would offer a dead run as live, while the pid alone misses a host outliving its turn. Only a foreign, terminal-started session still uses the coarser registry-file heuristic.

## D676: `action="send"` writes a follow-up into a live host's inbox; unappliable changes force a respawn (2026-09-01)
- **Decision.** `_host_alive` reads `host.json` (presence plus a live pid), not `run_dir/pid`; `_live_host` needs only a live host, idle or not. `_send` uses `_write_inbox_entry`. A `read_dirs` superset or changed `effort` makes `_send` call `_cancel(run_id, interrupt_first=False)` and return `{"respawn": True}`, so the caller resends via `_start`.
- **Why.** `run_dir/pid` can briefly name a just-dead pid. A host idle between turns is exactly what send is for. `read_dirs` and `effort` are baked in at spawn. One `_cancel` with a flag, because respawn needs the same full teardown minus the interrupt, which leaves the host alive.

## D677: Claude CLI control protocol (stop, model, permission mode) verified live before coding (2026-09-01)
Amended by D691.
- **Decision.** Controls ride the inbox as `control_request` rows (`_write_control_request`, sharing `_write_inbox_row`). Only `_cancel`'s `interrupt` waits for its reply (for `still_queued`); `set_model`/`set_permission_mode` are fire-and-forget. A missing inner response is `{}`. The `cancelled` marker stays. `_await_control_response` rereads from byte 0.
- **Why.** The wire shape is undocumented, so it was verified against CLI 2.1.251. An interrupt still writes an error `result` row, so without the marker `_poll` would report a crash for a requested stop. The next init row confirms model/mode changes. Replies land within seconds, so a cursor isn't worth it.

## D678: `_poll` resumes reading from a persisted byte cursor at the current turn (2026-09-01)
Amended by D687.
- **Decision.** `run_dir/cursor` holds the offset; a bad cursor falls back to 0. The cursor only advances past a `result` row that has more bytes after it. Each call still returns every row from cursor to EOF.
- **Why.** A trailing `result` may reopen (D415). Returned rows aren't trimmed because a result followed by a task-notification wake is one stream to the page, not two turns. Also stops a multi-turn session's text concatenating forever. A bad cursor only costs speed, never skips a row.

## D679: The claude template stops mirroring a queue the CLI now holds (2026-09-01)
- **Decision.** `stopRun` returns `still_queued` to the composer. `sendFollowUp` briefly waits for `activeRun`, composes via `composeOutgoing` and falls back to a spawn on `{respawn: true}`. `sendMessage` probes `action="live_host"`, with every failure falling through to `start`. `__fusedFlushEdits` is a no-op.
- **Why.** The probe is pure upside, never a hard dependency. A follow-up leaves the page on send, so a remount cannot lose it, and it carries only what was attached at send time, a more predictable surface than deferred composition.

## D680: Session-host review fixes: atomic inbox writes, per-seat stop, marker cleanup (2026-09-01)
- **Decision.** `_cancel` clears the `cancelled` marker after a successful interrupt; `stopAllowed` keys the stop button per seat; `_write_inbox_row` writes `.tmp` then `os.replace`; the `_turn_state` cache is size-gated; `_start`'s pid write is `O_EXCL`; `_send` updates `host.json` model/mode once changes land.
- **Why.** A stale marker poisons every later poll; tabs sharing a run must not leak stop state; the host must never read a half-written entry; avoid reparsing per tick; never clobber the host's pid; keep the on-disk record matching what the CLI was told.

## D681: Agent tests retarget to the session host and rebuild CLI argv in-process (2026-09-01)
- **Decision.** A `_HostProc` double stands in for the host `_start` spawns; argv checks call `agent._claude_argv(...)` with the captured request; message text is read from the inbox. Real process trees are reserved for cross-process behaviour. The Windows test scopes `os.name="nt"` narrowly.
- **Why.** The CLI's argv no longer exists in the test process. In-process reconstruction is cheaper than real processes. Holding `os.name="nt"` through an assertion failure crashed the xdist worker. A stub CLI waiting for stdin EOF deadlocked, since the host keeps stdin open.

## D682: A new turn is a user row of text blocks only; test patches go through monkeypatch (2026-09-01)
- **Decision.** `_starts_new_turn` requires every content item to be a `{"type": "text"}` block. Patching `agent.subprocess.Popen` uses `monkeypatch.setattr`.
- **Why.** Every tool call writes a `tool_result` user row with list content, so tool output was being dropped. `agent.subprocess` is the shared stdlib module, and raw assignment clobbered `Popen` for later tests. Both confirmed by serial repros, since the full suite is noisy.

## D685: Mid-turn transcript writes land before the "✻ working…" line (2026-09-01)
- **Decision.** `addUser` and `sendFollowUp`'s annotation-only branch insert before `log.querySelector(".turn.working")`, as other mid-turn writers already did.
- **Why.** Once follow-ups could be sent mid-turn (D679), the user's bubble landed below the status line and later replies rendered above it. A lookup can't go stale like a cached handle. The test runs the real code under node with a fake DOM, since a grep can stay green on a regression (D683).

## D686: `_poll` waits for a live follow-up's own echo before reporting it done (2026-09-01)
- **Decision.** `_send` records its byte offset in `run_dir/pending_echo`; `_poll` holds `idle` false until a `_starts_new_turn` row appears at or after it, seeking to that offset rather than using the cursor. A dead process still ends the poll.
- **Why.** Until the CLI echoes the follow-up, `out.jsonl` ends with the previous turn's `result`, so the page received the previous reply as the answer. The cursor may not yet be past an older turn's echo (D687), which would look like the new one.

## D687: The poll cursor treats a new-turn row as a boundary only after a `result` in the same scan (2026-09-01)
Amends D678.
- **Decision.** `_read_current_turn` tracks `seen_result` and advances past a `_starts_new_turn` row only once a `result` row has preceded it in this scan.
- **Why.** The CLI echoes a mid-turn follow-up in the same shape as a fresh turn's opener, with no `result` between. Advancing on it skipped text the turn had already streamed, so the next poll's segments shrank, breaking `renderSegments`' growth-only assumption in `template.html`.

## D688: A follow-up sent mid-turn starts a fresh reply bubble below it (2026-09-01)
- **Decision.** `sendFollowUp` bumps `followupSeq` after inserting its bubble; `pollLoop` drops `reply` and its derived state when the counter moves, so a new bubble is created in the right place.
- **Why.** Growing the same `reply` put the turn's continued answer above the message the reader had just sent. The test proves the suite fails without the reset, guarding against D683's false-positive class.

## D689: A superseded `pollLoop`'s done handling does nothing (2026-09-01)
- **Decision.** `data.done`'s `fused.params.set("run", "")` and `addNote(end.note)` are guarded by `loopSeq === seat`, like its `finally` block.
- **Why.** On a respawn the old loop returns one more done payload, which cleared the new run's URL param (breaking re-attach on reload) and printed a stray "Stopped." while the new turn streamed.

## D690: The session host drains its inbox once more before closing CLI stdin, then removes `host.json` (2026-09-01)
- **Decision.** `_reap_loop` (extracted from `main()`) runs a final `_drain_inbox` in its `finally`, after every exit path, then removes `host.json` as early as it safely can.
- **Why.** A `_send` landing between the last regular drain and teardown was silently orphaned after reporting `{"sent": True}`. Removing `host.json` promptly makes later sends fail cleanly instead of queuing into a dead inbox. Extracted so the race can be tested deterministically with a fake CLI.

## D691: `_await_control_response` seeks from an offset captured before the request (2026-09-01)
Amends D677.
- **Decision.** `_cancel` records `out.jsonl`'s size before queuing the `interrupt` and passes it as `start_offset`; the file is read from there in binary mode.
- **Why.** The Stop button's synchronous path re-parsed the whole transcript up to 100 times, ruinous for a tens-of-megabytes session. Skipped bytes are never read, and a stale response with the same `request_id` before the offset can't match.

## D692: `_poll` persists the background-task map across calls (2026-09-01)
- **Decision.** `bg_tasks` seeds from `run_dir/bg_tasks.json`, written at the end of every `_poll`; an empty `background_tasks_changed` row still clears it.
- **Why.** `background_tasks_changed` is the CLI's full list, sent only on change. Rebuilding from the cursor window meant that once a new turn moved the cursor past the announcing row, a still-running task vanished from `activity.tasks`/`tasks_pending`.

## D693: `_turn_state` ignores subagent rows (`parent_tool_use_id`) (2026-09-01)
- **Decision.** Rows carrying `parent_tool_use_id` are skipped before deciding `idle`, as `_poll` already does.
- **Why.** A subagent's own `result` could read as the main turn ending to the host's reap loop. Never observed live, but cheap to close.

## D694: The cursor's `seen_result` rule ignores subagent rows (2026-09-01)
- **Decision.** `_read_current_turn` skips rows with `parent_tool_use_id` before acting on `type`.
- **Why.** A subagent finishing mid-turn writes its own `result`; a follow-up echo right after it then looked like a genuine new turn, the cursor jumped past streamed text and the next poll's segments shrank. Matches `_poll`/`_turn_state`.

## D696: Pending-echo polls carry no text; the cancelled marker retires only after a proven later turn (2026-09-01)
- **Decision.** While `pending_echo` holds, `_poll` blanks `text`/`segments` too. `_cancel` writes `interrupted_offset` rather than removing the `cancelled` marker; `_cancelled_marker_state(run_dir, cursor)`, shared with `_stopped_last`, retires it once a proven later turn boundary passes.
- **Why.** A page paints any non-done poll's segments, so the previous reply rendered as the new answer. The interrupt response arrives before the CLI's error `result`, so removing the marker immediately showed other tabs a crash. History must not keep reading "Stopped" under a later real turn.

## D697: The fallback commit sweep's marker is keyed by `out.jsonl`'s size (2026-09-01)
- **Decision.** The marker is `run_dir/committed.<size>`, still claimed with `O_CREAT | O_EXCL`.
- **Why.** A run is now a multi-turn session, so a whole-run marker let only the first clean turn ever sweep. `out.jsonl` only grows and a repeat poll of a finished turn sees the same size, giving each turn its own marker without tracking turn identity.

## D698: The stop-marker test asserts retirement after a proven later turn, not immediate removal (2026-09-01)
- **Decision.** The test drives a hand-built transcript through `_cancel`/`_poll` past a later-turn boundary and asserts the marker retires there.
- **Why.** D696 stopped synchronous removal, but the invariant remains: no permanent `cancelled: true`, and a real later error must not be swallowed as "Stopped." Retirement takes two polls because `_read_current_turn` returns the scan's starting cursor.

## D700: Apple's on-device models are a third fused.ai tier, `provider: "apple"`, hosted by a per-request Swift helper (2026-09-01)
Amends D631, D468.
- **Decision.** Pinned ids `afm-text`, `afm-speech`, `afm-embedding` (the OS picks the model); `{provider: "apple"}` or a pinned id (`common.APPLE_MODELS`, checked before the shape rule) selects it. Text and speech ship; embed answers `unavailable`; no image, no Private Cloud Compute. A Swift helper runs one process per request via `ai/apple/host.py`; cancel is terminate. A guardrail refusal is `finishReason: "content-filter"`. Speech writes the same transcript files Whisper does. The mac build moves to `macos-26` with a python.org-style framework interpreter, and a sweep fails on any bundled Mach-O with minos above 14.0.
- **Why.** Owner: a tier is an engine family, not "does the prompt leave the machine". FoundationModels and SpeechAnalyzer are Swift-only. The OS holds the weights, so a spawn is cheap and one-shot removes multiplexing machinery. Rejected a `supervisor` Runner: it would evict the MLX model on every apple call. pip picks wheel tags from the host OS, so the minos sweep is the real defence.

## D742: A git-sidebar commit previews the whole app folder extracted at that commit, carried as `_snapshot` (2026-09-01)
Reverts D243.
- **Decision.** `GET /api/git/show` and `preview-rev.ts` are deleted. `GET /api/git/snapshot` `git archive`s the enclosing app folder into a cached `~/.fused-render/app-versions/<key>/<sha>/`; `runtime.js` rewrites paths under the app for `readFile`, `rawUrl`, `stat` and `runPython` params. `router.ts::navigate` carries `_snapshot` only while staying inside that app folder. Preview is app-only. Amended 2026-09-07: frames carry the resolved dir so resolution is synchronous; `_render` addresses the extracted entry; writes are refused whenever a sha is set but unresolved, including on failure; only a confirmed 404 drops `_snapshot`; consumers rewrite against their own resolution (`rewritePathAgainst`).
- **Why.** Component state couldn't reach the explorer listing and every template; the carry rule bounds the URL leak, and a bookmark of an app at a commit is coherent. Real files make Python readers truthful. Rejected `git cat-file` behind a `/rev/<sha>/` prefix (needs a `main()` contract change). The shared singleton stays because navigate needs a shell-wide fact.

## D743: The app page is read-only about git: Git tab deleted, a page-wide version picker added (2026-09-01)
- **Decision.** `AppVersionPicker.tsx` puts Overview, Files and API on a past commit via `_snapshot` (D742); staging, committing, branching and push/pull stay in the explorer's `git` template. New `GET /api/git/commits` is a bounded app-scoped log. The picker renders nothing where no app folder exists. Resolution is local state (`useAppPageSnapshot.ts`), never the shared singleton. Execute stays enabled. Amended 2026-09-07: all frames use the shared `snapshotFrameSrc`, Overview uses the commit's own `entry`, and nothing renders during the resolve window.
- **Why.** Owner's calls: git operations aren't this page's job, and a version is a page-wide fact. A dropdown needs less than a git client. One consumer needs no singleton, avoiding cross-view leaks. Refusing Execute would contradict Overview. The amendment fixes a re-implemented frame src that booted the live app before resolving, left the write gate open, and broke on renamed entries.

## D744: Git sidebar preview pill shown at rest; adds Checkout (`app_restore`) and `revert` ops (2026-09-01)
- **Decision.** The preview eye is a labelled `◉ Preview` pill on every row `canPreview` allows (D742's gate), not hover-revealed; the latest-commit dot is deleted. New `ops.py` ops: Checkout restores the enclosing app folder via `git checkout <sha> -- <folder>` plus a commit (HEAD never moves, empty restore refuses), offered only in the previewing banner; `revert` runs `git revert --no-edit` repo-wide, aborts and refuses on conflict, shown only on the expanded commit and hidden (not disabled) where `canPreview` is false. Both refuse on any uncommitted change repo-wide (`_require_clean`) and are `DESTRUCTIVE_OPS`. `AppVersionPicker`'s closed face shows only the v-number over a transparent real `<select>`.
- **Why.** Nothing on a resting row said a commit could be previewed. One repo-wide clean guard is predictable (revert needs repo-wide anyway). Checkout only through a preview so nobody commits a rollback to an unseen version. Neither op rewrites history, but both write history in one click, so they need confirmation. Templates must not import `fused_render` (PY-15/D166).

## D745: Commit pane drops "scoped to" subtitle; adds whole-repo Revert and Reset-history buttons (2026-09-01)
- **Decision.** The expanded commit pane's "scoped to `<path>`" subtitle is replaced by `Revert commit` and `Reset history to commit` (new `reset` op: `git reset --hard <sha>`, gated by `_require_clean`). Reset's confirmation says plainly that later commits become unreachable and a pushed branch needs force-push. Revert keeps `canPreview`'s gate; Reset does not. Confirmation state keys are `"revert:"+rev` / `"reset:"+rev`, never bare.
- **Why.** The subtitle implied a folder scope while revert is repo-wide. Reset is the first op that can lose committed history and the only non-push-safe one. Gating reset on an app-folder preview would refuse it in repos with no app folder. Per-commit keys stop one commit's armed confirmation appearing armed on another.

## D701: Interactive DuckDB read connections cap threads via `store.search_threads()` (2026-09-01)
Amends D243.
- **Decision.** Every bare `duckdb.connect()` on the interactive read path (`query.py` stats/search_under/search_ranked, `guarded_query._connect`, `/api/search/files`, `/api/git-repos`) runs `SET threads` to half the machine, capped at `MAX_SEARCH_THREADS = 8`. In `guarded_query` it must run before the lockdown or it is refused. `index/freshness.py`'s point lookup is deliberately excluded.
- **Why.** Default is one thread per core, so a keystroke query got the whole machine while the background scan was capped to a quarter. Half, not a quarter, because a user is waiting. The cap was raised from 4 because 4 equalled the compaction cap on ≥16-core machines, making "half not a quarter" inert.

## D702: `search_ranked` files branch reuses parquet `name` column instead of regex (2026-09-01)
- **Decision.** The files branch of the candidate subquery uses `lower(name)`; the dirs branch (no `name` column) still derives it by regex. An index predating the column falls back to the regex (`_name_col`).
- **Why.** The regex ran over ~571k rows per keystroke to recompute a value already stored (byte-identical, pinned by a parity test). The fallback keeps old stores answering rather than failing (same additive-schema pattern as `depth`).

## D703: Rank scoring checked cancellation mid-loop (obsolete after D708) (2026-09-01)
Amended by D708.
- **Decision.** `rank_entries` took a token and checked it every 256 candidates. After D708, `rank.py`/`rank_entries` are deleted; `search_ranked` still binds its token to the connection and checks right before and after its single SQL statement.
- **Why.** Pure-Python scoring held the GIL with no DuckDB call for `con.interrupt()` to reach, so abandoned keystrokes paid in full and starved the disconnect watcher. With scoring inside SQL, `con.interrupt()` reaches it, so the mid-loop check is no longer needed.

## D704: Index read routes bounded by a concurrency semaphore (2026-09-01)
Amended by D706.
- **Decision.** Index read routes (rank/search/stats/query) acquire a semaphore inside `cancellable(request)` and check `token.cancelled` after acquiring, before dispatch; `api_index_status` is unbounded. D706 replaced the single semaphore with two per-event-loop lanes.
- **Why.** `asyncio.to_thread` has no ceiling, so up to 32 thread-capped DuckDB pools could run at once. Acquiring inside the cancellable block means a request abandoned while queued never hits the database. One shared semaphore let authored SQL block keystrokes, and an import-time semaphore raised 500s on a second contending event loop.

## D705: Instant search uses a plain trailing debounce of 200ms (2026-09-01)
- **Decision.** `instant-search.ts` drops the leading-edge throttle `searchDelay`; every call site does a trailing `setTimeout(run, INSTANT_DEBOUNCE_MS)` cleared by effect cleanup. `INSTANT_DEBOUNCE_MS` is 200 (owner-set; briefly 300). `PENDING_INDICATOR_MS`/`STALE_CLEAR_MS` unchanged.
- **Why.** The throttle fired the first keystroke instantly, but that is always the broadest, most expensive query, the one most worth delaying. 200 is tuned for a sustained typist, well above a selective query's round trip. Debounce and indicator are sequential, not nested, so debounce exceeding the indicator threshold is not a contradiction.

## D706: Index reads use interactive and authored-SQL lanes; stale-clear deadline starts at issue (2026-09-01)
Amends D704.
Amended by D709.
Amended by D713.
Amended by D718.
- **Decision.** Interactive lane (`stats`/`search`/`rank`, width 2) and authored-SQL lane (`query`/`ask`, width 1), each a lazy per-event-loop semaphore. FilesHome's address-stat stale-clear deadline starts when the stat is issued, not at the keystroke.
- **Why.** User-authored SQL (up to 10s timeout) could hold both shared slots and queue every keystroke. Authored SQL is rare and its caller is watching, so width 1 suffices; `ask` runs the same guarded call over model SQL and was unbounded. `asyncio.Semaphore` binds to the first contending loop, so an import-time instance 500'd on a second loop. Starting the deadline at the keystroke shrank the stat's budget by the debounce.

## D707: `_src_cols` does one DESCRIBE per source (2026-09-01)
Amended by D708.
- **Decision.** `_name_col`/`_depth_col` share one `_src_cols(con, src)` DESCRIBE per source. The per-call cache parameter is deleted.
- **Why.** Each helper ran its own DESCRIBE round trip on the same source. The cache never hit (different sources per call, and D708 removed the dirs-branch lookup), so it was dead code and removed rather than left claiming a saving.

## D708: Index-backed search scoring moves entirely into SQL; search becomes substring-only (2026-09-01)
Amends D703.
Amends D707.
- **Decision.** `fused_render/index/rank.py` is deleted; `query.py`'s `_rank_sql` filters, scores, orders and LIMITs in one DuckDB statement, with no candidate cap or Python scoring. Index-backed search is substring-only (owner-accepted); `fuzzy.ts` still ranks the live walk for unindexed folders. Score depth is root-relative (from `rel`), not the stored absolute `depth` column. `escalated` removed from the return.
- **Why.** Both rankers set `longest_run = len(q)` on substring hits and ordered on it first, so substring hits always outranked subsequence-only ones; dropping fuzzy removes a tail, not a reordering. Using the stored absolute depth double-counted the root's nesting. Scoring inside SQL lets `con.interrupt()` cancel it. Client highlighting still works since every returned row is a substring match.

## D709: Stale-clear deadline also arms once the address stat resolves to an existing path (2026-09-01)
Amends D706.
Amended by D718.
- **Decision.** FilesHome's stale-clear gate also arms while ranking is suppressed and the address stat resolved to `exists`.
- **Why.** Once the stat resolved, ranking stayed suppressed and nothing re-armed the deadline, so held answers stayed dimmed indefinitely (e.g. pasting an existing path over a held search).

## D710: `narrowAnswer` narrows by substring, not fuzzy subsequence (2026-09-01)
- **Decision.** Client-side narrowing of a held answer uses a substring test matching the server's `LIKE '%q%'` filter, not `fuzzyMatch`. The live-walk listing stays subsequence-based on purpose.
- **Why.** After D708 the server is substring-only; fuzzy narrowing kept subsequence-only rows (e.g. "rdme") that the server then never returned, so the list visibly emptied, breaking the "narrowing is always a subset of the true answer" invariant.

## D711: `_rank_sql` ORDER BY ends with a byte-wise `rel ASC` tie-break (2026-09-01)
- **Decision.** Ranked ORDER BY is `tier, score DESC, depth, lower(rel), rel`, a total order.
- **Why.** Case-only ties were left unresolved and DuckDB's multi-threaded top-N could swap them between runs, moving keyboard selection with no new input. It is free. It does not align with `fuzzy.ts`'s locale-aware collator tie-break; that gap is pre-existing and tolerated in tests.

## D712: Rank query lowercased in SQL, not in Python (2026-09-01)
- **Decision.** `search_ranked` passes the original-case query and `_rank_sql` wraps every use in DuckDB `lower()`, so both sides fold through the same function.
- **Why.** Python and DuckDB fold some characters differently (U+0130 'İ' becomes two chars in Python, one in DuckDB), so queries returned zero hits. The separate known issue of `lower()` not preserving character offsets is still open.

## D713: Stats breakdown requests use the authored-SQL lane (2026-09-01)
Amends D706.
- **Decision.** `GET /api/index/stats?breakdown=true` acquires the width-1 authored-SQL lane; plain stats stay in the interactive lane.
- **Why.** A breakdown is an unbounded `GROUP BY ext` that can take seconds; two could fill the interactive lane and block keystrokes, which the lane split exists to prevent. The interactive lane is for bounded, cheap, known-shaped queries only.

## D714: Single-statement rank SQL is a correctness trade, not a speed win; uppercase via BETWEEN (2026-09-01)
- **Decision.** `search_ranked`'s docstring no longer claims the single statement is cheaper; the owner-requested LIMIT-in-SQL shape stays. `segment_starts` uses `c BETWEEN 'A' AND 'Z'` instead of `regexp_matches(c, '^[A-Z]$')`.
- **Why.** Scoring runs on every matched row before the top-N cut, roughly doubling cost on broad queries (measured). The value is no cap tuning, no Python loop, no cap dropping a better row. The BETWEEN swap is byte-equivalent and ~15-20% faster.

## D715: Docs and comments corrected to the post-D708 rank design (2026-09-01)
- **Decision.** `IndexRankResult.truncated` means only "more than `limit` survived ranking". The startup warm deliberately uses a no-match query.
- **Why.** There is no candidate cap any more. A no-match query exercises parse/plan/filter/order with zero scoring cost, while a real-hit query would waste the warm scoring rows.

## D716: Rank-query literal escaping pinned by tests; backslash filename test POSIX-only (2026-09-01)
- **Decision.** Tests pin that LIKE metacharacters (`%`, `_`) in queries match only literally and that quotes/backslashes don't break the SQL. LIKE sites use `like_literal`; `strpos`/`=` sites use quote-doubling only and must not see LIKE escapes. Tests needing a filename with `\` skip on Windows.
- **Why.** No test covered escaping. A `\` is a path separator on Windows, so such a filename can't exist there.

## D717: `/api/index/rank` drops dead fields from its response (2026-09-01)
- **Decision.** `search_ranked` no longer returns `fresh`/`age_s`/`updated`/`root`. `score`/`tier`/`depth`/`longest_run` are still computed in Python but stripped per hit in `api_index_rank`. `hitsFromRank` fills them with placeholders because the shared `SearchHit` type still needs them.
- **Why.** These fields were copied from `search_under` or never read; nothing re-sorts the index-answered path (verified). The scoring fields stay in the Python return because tests pin scoring correctness off them. A test pins that the route preserves `search_ranked`'s order exactly.

## D718: FilesHome address-stat state merged into one union (`idle`/`checking`/`exists`/`missing`) (2026-09-01)
Amends D706.
Amends D709.
- **Decision.** `addr` and `statPending` become one discriminated union; `checking` is set only when the debounced `run()` fires. Pure refactor; D706/D709 behaviour preserved.
- **Why.** Two independent flags could drift, and both earlier bugs (D706, D709) sat on that seam. One variable cannot drift.

## D719: Shared `substringMatch` export used wherever rows were already server-substring-filtered (2026-09-01)
- **Decision.** `fuzzy.ts` exports `substringMatch`, the substring fast path `fuzzyMatch` already ran first (moved verbatim; `fuzzyMatch` behaviour unchanged). `answerFrom`, `narrowAnswer` and `hitsFromRank` use it; `substringPositions` is deleted. `ai-search.ts` and the live-walk keep `fuzzyMatch`.
- **Why.** Two matchers for one test is duplication; these rows already passed the server's substring filter, so substring matching makes the invariant explicit. Rank-parity fixtures unchanged prove no rewrite. AI search's free-text scoring needs subsequence matching.

## D720: Preference to turn off ranking for index-backed search (`ranked=false`) (2026-09-01)
- **Decision.** `search_ranked`/`GET /api/index/rank` take `ranked` (default true). Unranked mode keeps the same substring filter and hidden handling, computes no scoring at all, and orders `depth ASC, rel ASC` with root-relative depth. Unranked hits carry placeholder score/tier/longest_run.
- **Why.** A real user found the scored order unworkable and confirmed the unranked order is usable. It reuses `search_under`'s field-tested `depth, path` ordering. `depth, rel` is already a total order because paths are unique, so no `lower(rel)`. Placeholders avoid KeyErrors and are stripped at the wire anyway.

## D721: Unranked-search preference lives in `prefs.json`, never in index config (2026-09-01)
- **Decision.** Stored as `ranked_search_enabled` in `prefs.json` (`shell/prefs.py`), surfaced as `Prefs.indexing.ranked`; absence or any non-`false` value reads as ranked. `PUT /api/prefs` validates it as boolean. It is explicitly not in `IndexConfig`/`config.json`.
- **Why.** `POST /api/index/config` can trigger a rescan, and this is a display-order preference that never changes what is scanned; toggling it must never cost a rescan. Missing key means ranked, so existing installs keep current behaviour.

## D722: Ranked-search toggle in Preferences > Indexing, read through a cached module (2026-09-01)
- **Decision.** `RankedSearchToggle` (checked = ranked) PUTs the pref. The two user-query `indexRank()` call sites read it via `ranked-search-pref.ts` (cached value, subscribers, `publish` from the PUT response) and pass `ranked`; `limit: 1` probes omit it. Both clear their memo and key dedupe on `ranked`. Copy avoids "rerank"/"SQL"/"tier"/"score".
- **Why.** Threading a prop through the explorer tree for one boolean was a much larger change; this copies `feature-flag.ts`'s pattern, and publishing the PUT response avoids racing a GET. A memoized answer from before a toggle is in the wrong order, not just stale. `hitsFromRank` keeps server order, so unranked order survives.

## D723: Ranked-pref validation test asserts the exact error message (2026-09-01)
- **Decision.** The bad-value test asserts `"'ranked_search_enabled' must be a boolean"`, not just status 400.
- **Why.** `put_prefs` also returns 400 with a generic "no known preference" message when validation is missing, so a bare 400 check could not catch deleting the validation block (verified).

## D724: Each index scan run is mirrored as a server-owned Activity job `sys:index:<run_id>` (2026-09-01)
Amended by D727.
- **Decision.** `mirror_index_jobs_once` upserts one server job per run from `runner.list_runs()`: title "Indexing files", `detail` the root in `~/` form, `done` the file count, `total: None`, `unit: "files"`, `message` the raw phase (compaction has no separate concept). Keyed by `run_id`, not root; finished runs are tracked in `_mirrored_terminal` so they are not re-upserted.
- **Why.** It draws in Activity like any download with no new frontend reader or polling loop. Per-run keys let concurrent per-root scans each get their own row; `/api/index/status` can only report the latest run. A scan has no knowable total and D577 warns against inventing one.

## D725: Index Activity row is cancellable; bridge polls at the Indexing panel's cadence (2026-09-01)
Amended by D727.
- **Decision.** The job is `cancellable: True`; the bridge sees `cancel_requested` in `jobs.upsert`'s return value and calls `runner.cancel` directly. Tick matches the panel's 1.5s poll. `_index_job_loop` is a daemon thread started idempotently from `create_app` startup.
- **Why.** `runner.cancel` just touches a file, so it is idempotent and safe from any thread. Reading cancel off upsert's return avoids a second registry read. A thread rather than `asyncio.to_thread` because it must outlive the startup hook.

## D726: `sys:index:` jobs reach Activity with no frontend change (2026-09-01)
- **Decision.** `jobRows` stays a denylist of `sys:schedule:` only; a test pins that index jobs pass it.
- **Why.** Any other prefix already draws a row; the test guards against a future allowlist regression.

## D727: Index-job bridge backs off when idle and is woken by every scan start (2026-09-01)
Amends D724.
Amends D725.
- **Decision.** Tick is `INDEX_JOB_ACTIVE_S = 1.5` while a run is live, else `INDEX_JOB_IDLE_S = 10.0` (matching `index-status.ts`). The loop waits on a `threading.Event` (`_index_job_wake`) that every scan-start path sets. A failing tick counts as idle.
- **Why.** The loop polled every 1.5s forever on every server, wasting CPU on background work. A wake event gives sub-millisecond start latency where a shorter idle interval would only trade one bad number for another. Failures back off instead of pinning the fast cadence.

## D728: Counted job units render locale-formatted with their unit word (2026-09-01)
- **Decision.** `jobAmount` renders any unit other than `"s"`/`"bytes"` as `done.toLocaleString()` plus the unit word, e.g. "10,856 / 672,424 files".
- **Why.** The Indexing panel already uses the browser locale (e.g. Indian grouping), so this must agree rather than add a Western-only rule. `"tokens"` rows were bare too and also benefit.

## D729: A running job's status line shows `message` (phase) ahead of `detail` (2026-09-01)
- **Decision.** `jobStatusLine`'s running fallback joins `[message, detail]` with " · ".
- **Why.** `message` was only rendered for error/waiting, so the index bridge's phase never showed. Other running reporters send empty `message`, so this is additive. Reordering `DownloadManager`'s status/amount join was rejected: a test (D598) pins status-first and the locale-correct amount exists only client-side.

## D730: Rescan Activity row uses the last scan's row count as an estimated total (2026-09-01)
Amended by D731.
Amended by D733.
- **Decision.** `total` is the previous manifest's row count when > 0; first-ever scans stay indeterminate. `detail` gets a plain " (estimated)" suffix with no number. `total_scope` is not reused. A failing `read_manifest` just means no estimate. Overshoot is clamped only in `jobFraction`.
- **Why.** No number in the suffix avoids the locale trap D728 fixed. `total_scope` means something specific to model downloads. `done` past `total` is honest data; clamping at the source would misreport and double-clamp.

## D731: Index progress counts reused files plus newly walked files (2026-09-01)
Amends D730.
- **Decision.** The bridge's `done` and the Indexing panel's "Scanning now" count are `files + reused`; `IndexStatus.reused` is now typed.
- **Why.** `files` counts only re-scanned directories while the estimate counts every row, so a mostly-reused rescan crawled to a few percent then jumped to 100% (owner report). A bar that lies is worse than the indeterminate sweep. The panel had the same bug.

## D732: Mutation-triggered rescans (`index_touch._real_start`) wake the index-job bridge (2026-09-01)
- **Decision.** `_real_start` calls `_wake_index_job_bridge()` via a function-local import.
- **Why.** It was the only scan-start path not waking the bridge, so a save/delete/rename rescan could take up to 10s to appear. Module-scope import would be circular, since `routers/index.py` imports `index_touch`. A registered callback was rejected as more machinery than needed, and function-local imports match the file's existing pattern.

## D733: Index Activity row: canonical `~` shortening, clamped numerator, `total_estimated` flag (2026-09-01)
Amends D730.
- **Decision.** `_display_root` compares both sides through `runner.canonical_root`. `jobAmount` clamps the printed `done` to `total` when `done > total > 0`. The "(estimated)" qualifier moves off `detail` to a new `Job.total_estimated` wire field (default false); `DownloadManager`'s row appends " (estimated)" to the amount at the call site only.
- **Why.** On Windows, raw `expanduser` gave backslashes against canonical forward slashes, so `~` never matched; reusing the same normalizer avoids drift. "700,000 / 672,424" beside a full bar looked wrong; a clamped number reads as "caught up" while keeping the honest estimate. In `detail` the qualifier modified the path, not the count. Kept out of `jobAmount`/`jobStatusLine` so no other job kind gains the suffix.

## D734: A running index run stays "live" even when reporting it fails (2026-09-01)
- **Decision.** `_mirror_one_run_job`'s `except jobs.JobError` branch returns `running`, not `None`.
- **Why.** A reporting failure was read as "not live," backing the bridge off to 10s during an active scan. Liveness is a fact about the run, independent of whether reporting succeeded.

## D735: Index bridge reads the manifest once per tick, shared by all runs (2026-09-01)
- **Decision.** `read_manifest` is hoisted into `mirror_index_jobs_once` and its `prev_total` passed to each run (`None` for non-running runs).
- **Why.** It ran once per running run per tick. One shared read also stops sibling rows showing different denominators if `partitions.json` changes between reads.

## D736: Indexing scanning-line text is a pure `scanningLine()` tested without mounting the panel (2026-09-01)
- **Decision.** The "Scanning now — N files so far" text is built by `scanningLine()` in `indexing-lib.ts`; `Indexing.tsx` calls it and tests assert on it directly.
- **Why.** CI crashed because another test file leaked an un-flushed `fda.ts` subscriber effect that called `window` during the panel mount. Rejected: a `typeof window` guard in production code; a global test `window` (leaks across files, broke CI before); hunting the leaking file (unbounded, out of scope); deleting the D731 regression tests.

## D737: Incremental scan reports a "checking for changes" phase during setup (2026-09-01)
- **Decision.** `run_scan` emits phase "checking for changes" before the fsevents-hint / dir-cache race, on the non-`rescan_all` branch only.
- **Why.** Nothing countable moves in that 0.1-20s window, so "starting · 0 / 673,655 files (estimated)" looked hung (user report). `rescan_all` already gets its own phase and skips the race.

## D738: Estimated total withheld during uncountable index phases (2026-09-01)
- **Decision.** `_mirror_one_run_job` forces `total` to `None` while the phase is in `_UNCOUNTABLE_PHASES = {"starting", "checking for changes"}`, restoring it once a real phase lands. Backend only.
- **Why.** `jobFraction` already shows null totals as an indeterminate sweep, so no frontend phase matching is needed. "scanning (fsevents journal)" is excluded because D739 gives it incremental credit. Compaction phases are excluded because `done` is the walk's final accurate count beside an estimated total, which is honest.

## D739: fsevents bulk-reuse tail loop emits progress mid-loop (2026-09-01)
- **Decision.** The loop that keeps untouched cached dirs in `_run_fsevents` beat-emits on the existing 0.5s `last_beat` gate, calling `time.time()` only every 4096 iterations.
- **Why.** `files + reused` sat near zero through the walk, then jumped to ~total when this loop finished. Checking the clock only every 4096 iterations keeps the per-iteration cost to an int add and an `&`; short runs still emit only once.

## D740: `POST /api/tasks/erase` deletes the Claude session itself; `/delete` stays a soft delete (2026-09-01)
- **Decision.** Erase reuses delete's checks, then removes `<session_id>.jsonl` from every project dir plus the `<session_id>/` sidecar, skipping anything whose realpath is outside `PROJECTS_DIR`. It forgets the whole triage record and read marks, keeps the task number as an `erased` reservation, and still writes the tombstone.
- **Why.** Owner asked for deletion "through and through: deleting the claude session itself". D306's revivable soft delete stays right for the Calendar, and a gesture that destroys a transcript needs its own endpoint and confirmation. Copy-on-resume can leave copies under other cwds. It is the only tree-removing endpoint, so symlinks must never aim it at `~`. Numbers are max+1, so dropping the mapping would reuse TASK ids. The tombstone stops a straggler from reviving the row.

## D741: macOS in-app update reports into Activity as a cancellable `sys:update:<version>` job (2026-09-01)
Superseded by D885.
- **Decision.** `update/mac.py` mirrors the update as a server job (bytes while "Downloading", cancellable; "Installing" indeterminate and not cancellable; then a terminal line). Cancel arrives via `cancel_requested`, raises `common.UpdateCancelled`, discards the partial and returns the manager to "available". `UpdateBadge` just says "progress is in Activity". Job reporting is best-effort and never called under `self._lock`. (D885 later dropped the terminal row on clean install.)
- **Why.** Rejected: a second progress readout (double polling, only one could cancel); a dedicated dock component (the generic row already renders everything); cancelling during the swap (nothing better than finishing). A cancel isn't a failure, so "error" would hide the install button. An install must never fail because its row couldn't be drawn.

## D746: Notifications never auto-open on job failure (spec Task 6 declined) (undated)
- **Decision.** Task 6 (auto-open Notifications on job failure) was not implemented.
- **Why.** It would reverse a deliberate, shipped redesign: `statusChip.ts` says nothing opens on its own; the chip alone announces arrival and the pointer decides when detail shows. The old auto-expand mechanism was deliberately removed.

## D750: Terminal jobs show a tick/cross; toasts persist, capped at 5; terminal rows fold past 5 (undated)
- **Decision.** Terminal jobs drop the progress bar for a tick/cross glyph. Toasts no longer auto-dismiss and cap at 5. Notifications shows at most 5 terminal-job rows, folding the rest behind an "N older notifications" row that expands in place. The Claude installer names its download/update-check step instead of "Starting…".
- **Why.** Spec tasks 2, 3, 5, 7, shipped as specified with mockup values copied verbatim.

## D751: `NotificationCard`: one optional prop per row part; `rowClick` is a `div role="button"` (undated)
- **Decision.** Each part of the row is an optional prop reusing `.dl-*` classes. `liveAction` (`.dl-row-cancel`) and `navAction`/`extraAction` (`.q-all`) stay distinct and are never merged. `rowClick` renders a `<div role="button">` with a keydown handler.
- **Why.** That row also nests a real ✕ button, and a button cannot nest inside a button.

## D752: Model, engine and job rows draw through `NotificationCard` (undated)
- **Decision.** `ModelRow`, `EngineRow`, `JobRow` converted. Action buttons call `e?.stopPropagation?.()`; the status is wrapped in a span only when `terminal`. `jobProgress(job)` replaces `JobRow`'s own bar logic.
- **Why.** Fixes belong in the shared component, not worked around at call sites: callers invoke `onClick()` with no event, and the span exists only to hold the glyph.

## D753: Pairing and repo rows draw through `NotificationCard` (undated)
- **Decision.** `RepoRowView` keeps Update/Switch (`navAction`) and Fix with Claude (`extraAction`) as distinct props.
- **Why.** Same rule as `liveAction` vs `navAction`/`extraAction`: different action families are never merged.

## D754: Waiting-task rows get a dismiss ✕, stored separately from repo dismissals (undated)
- **Decision.** `AttentionRowView` has a ✕ persisted in `localStorage` under `fused-render:attention-dismissed`, separate from repo dismissals. Expiry keys on the question's title, so a new question re-shows the row.
- **Why.** Owner call: dismissing a Notifications row is not answering the task; the sidebar Tasks dot remains the waiting signal. The two maps use different id spaces and expiry signatures.

## D755: Dock doc comments corrected: no arrival-driven auto-open exists (undated)
- **Decision.** Comments claiming pairings auto-open the panel were rewritten: the panel opens only on hover or click, and the chip's numeral is the announcement.
- **Why.** `useStatusChip` computes `open = pinned || hovered` with no arrival path for any row kind.

## D756: Inert `ready`/`settled` props removed from download and repo docks (undated)
- **Decision.** Deleted from `DownloadManagerView`/`useJobs` and `RepoUpdatesDockView`/`useRepoUpdates` with their call sites.
- **Why.** Nothing read them after the chip stopped auto-opening; dead plumbing.

## D757: Auto-open Notifications on failure stays cancelled (undated)
- **Decision.** Reconfirms D746; no auto-open mechanism added anywhere.
- **Why.** It would reverse the deliberate hover/click-only `useStatusChip` design.

## D758: All six notification row kinds draw through `NotificationCard` (undated)
- **Decision.** No row builds its own `.dl-row` JSX any more; `liveAction` and `navAction`/`extraAction` remain distinct.
- **Why.** Completes the deferred Task 1 (D748).

## D759: Dismissal storage lives in `shell/dismiss-store.ts`, not `RepoUpdatesDock.tsx` (undated)
- **Decision.** `loadDismissed`/`saveDismissed` (try/catch: blocked storage reads as nothing dismissed) moved to `dismiss-store.ts`; `RepoUpdatesDock.tsx` contains no `localStorage`. The test guard is unchanged.
- **Why.** `test_the_fold_is_never_persisted_at_all` bans `localStorage` in that file to stop the panel fold being persisted; a dismissal is not a fold.

## D760: No spec task numbers or "used to" narration in committed comments (undated)
- **Decision.** Comments citing "Task N" or narrating prior behaviour were rewritten to state what the code does now and why; `D<n>` references stay as house style.
- **Why.** The spec file is untracked and never ships, so task numbers are dangling references.

## D761: Terminal-job fold shows the newest five, expander above them (undated)
Amended by D762.
- **Decision.** Visible terminal rows are the last `TERMINAL_VISIBLE_CAP` of the oldest-first list; the "N older" expander sits above them. Fold state stays local and unpersisted; only terminal jobs fold.
- **Why.** Slicing the head showed the oldest five and hid what just finished, the opposite of the user's "only keep the last 5 notifications". The panel should read top-to-bottom in time order.

## D762: Fold expander renders outside `.dl-rows`, pinned above the scroll list (undated)
Amends D761.
- **Decision.** `.dl-panel-more` is a sibling immediately before `.dl-rows`, with a bottom border.
- **Why.** As a sixth child it overflowed the five-row scroll cap, added a scrollbar that narrowed the card (breaking uniform width across the three popovers), scrolled away, and doubled a border.

## D763: `rowClick` keyboard activation only fires for keys on the row itself (undated)
- **Decision.** The row's keydown handler ignores events where `e.target !== e.currentTarget`.
- **Why.** Space on the nested ✕ bubbled up, was `preventDefault`ed and opened the row instead of dismissing.

## D764: `NotificationCard`'s dismiss ✕ can be disabled while a dismiss is in flight (undated)
- **Decision.** `NotificationCardDismiss` gains `disabled`; `JobRow` passes `disabled={busy}`.
- **Why.** The conversion dropped the old wiring, so a second click could fire another dismiss during the request.

## D765: Terminal status text keeps its three-line clamp beside the glyph (undated)
- **Decision.** The glyph row stays flex; the clamp moves onto an inner `.dl-status-text` span.
- **Why.** `display: flex` replaced the `-webkit-box` that `-webkit-line-clamp` needs, so long failures grew unbounded. The glyph must share the text's first line.

## D766: Repeated "Still undoing/redoing…" toasts replace one another (undated)
- **Decision.** `pushToast` takes an optional `replaceId`; if it names a live toast, that toast is updated in place. `useListingShortcuts.ts` reuses its "Still …" toast id.
- **Why.** Toasts are persistent with no TTL, so repeated presses stacked notices that each needed dismissing and ate the five-toast cap.

## D767: One update path (signed DMG + bundle swap); no Homebrew anywhere in the UI (2026-09-08)
- **Decision.** Every install type updates via signed-DMG download and verified bundle swap; the app never runs brew on itself and shows no brew command. The sidebar badge is an accordion with one button per state. First check runs ~1s after boot on mac (`MAC_STARTUP_DELAY_S`); Windows stays 10s. `detect_method()`/`method` are informational only; `manual_command` stays on the wire as `null`.
- **Why.** Owner: "one path for every install type, nothing brew in the UI." The cask's `uninstall quit:` means a brew upgrade launched from the app would kill the app mid-upgrade; showing the command is the same trap. Accepted cost: brew's receipt lags and a later `brew upgrade` redundantly reinstalls, never breaks. Early check puts the badge on screen immediately and stays off the critical path.

## D768: App Doctor checks get sections, severities, and a fact-vs-candidate split (undated)
Amended by D769.
- **Decision.** Rows have sections, severity, and `kind`: `secrets`/`device-paths` are `candidate` (pattern matches that locate, not decide); others are `fact`. `ci/app_check.py` fails CI only on a critical/warning fact. Device-path and placeholder matching were tightened (skip markdown, weak vs strong roots). Fix tasks are per-check (`doctor_prompt` embeds the check id) plus "Fix all"; the one-live-task-per-app 409 stays whole-app. A live Fix-all task attaches to every row. New `pushed` row; `SKILL.md` becomes one playbook section per check id.
- **Why.** All 40 findings on 8 real apps were false positives. Gating on `kind` alone once failed builds on a missing `preview.png` while a critical candidate passed. Two sessions editing one folder is an unwanted merge. Fix-all was invisible to the modal's per-row task lookup. `SKILL.md` sections must match ids because prompts cite them by name.

## D769: App Doctor checklist drops "suggested"; CI keeps it (undated)
Amends D768.
- **Decision.** `app_doctor.SEVERITIES` is `("critical", "warning")`; `readme`/`icon`/`preview` become warnings and `ok` means "no failing row". `ci/app_check.py`'s three-tier ladder is unchanged. Labels are rewritten to stand alone because passing rows show no detail.
- **Why.** "Suggested" rows showed no urgency and nobody acted on them; a row worth listing is worth a warning. Promoting them in CI would fail pushes over a missing README, which nobody asked for.

## D770: Drag from name handle or selected row, else marquee; Escape no longer cancels copy/cut (undated)
- **Decision.** `data-fs-drag-handle` on icon+name starts a move-drag; a press elsewhere on a selected row drags too; anything else starts a marquee with an imperatively drawn `.marquee-band`. `pressStartsDrag` decides at pointerdown. Escape always clears selection; the clipboard-cancel handler is deleted.
- **Why.** D612's handle removal was forced by native `draggable`, which arms before pointerdown; this handle uses pointer events with no `draggable`, so it is safe. Finder has no clipboard cancel, and Escape meant different things depending on invisible clipboard state. Accepted cost: a "Cut" pill lingers until paste. If that grates, add clear-on-navigation, not Escape.

## D771: Updater checks every 5 min, on app return, and via a manual "Check for updates" row (2026-09-10)
- **Decision.** `CHECK_INTERVAL_S` is 5 min (shared with Windows). Focus/visibility triggers a POST behind a 30-min client gap and a 60s server floor (`MIN_CHECK_GAP_S`). An idle badge shows "Check for updates" through the same throttle. The auto loop uses `check(force=True)`. `FUSED_RENDER_UPDATE_DEV_MANAGER=1` runs a check-only manager unpackaged.
- **Why.** Owner: "check for updates every 5 mins"; a check is one tiny GET, cheap next to an unnoticed release. Return check covers a tick still minutes away. Two gaps: the client gap stops cmd-tab bursts but resets on reload, while the server floor cannot be bypassed. The loop's tick is the cadence and must never be throttled. The dev manager allows testing against localhost.

## D772: Hub search `sort=fit` is computed server-side, before the `limit` cut (2026-09-02)
- **Decision.** `api_hub_search` asks the Hub for the same `sort=downloads` candidates and re-sorts by `fit.verdict`'s score (null last) after the local join and before `limit` truncation.
- **Why.** The server already computes fit for every row's badge, so reordering costs nothing, and sorting before the cut means `limit` still means "rows you will be shown". Client-side sorting (as `sort=size` must do because the Hub refuses to expand `usedStorage`) was rejected: fit has no such Hub limitation.

## D775: Hub row `quant` is a measured fact, never inferred from the repo name (2026-09-02)
Amended by D777.
- **Decision.** `_quant` uses the safetensors dtype map's dominant dtype by bytes, or a resolved GGUF file's quant token; otherwise a dash.
- **Why.** Name-matching (llmfit's approach, which the user complained about) is marketing, not evidence; a "-4bit" repo shipping BF16 would be mislabeled. By-bytes, not by-parameters, so a small embedding table at a different width can't decide the label.

## D776: Hub narrowing filters run server-side; their controls appear only in the search face (2026-09-02)
- **Decision.** `fitLevel`, `quant`, `paramsBand`, `publisher` run after the join and before truncation (`publisher` goes to the Hub as `author`); any active filter forces the full overfetch. `HubFilterBar` mounts only with an active query or task. Facet URL params without `hubQ`/`hubTask` are ignored.
- **Why.** Client-side filtering of a truncated page under-fills (a bug already hit once). Filters above the idle "your models" face would do nothing there, eroding trust and making scope ambiguous. A facet with no result set would otherwise silently apply to the next search.

## D777: Hub quant may come from config's declared quantization; packed ints are never a quant (2026-09-02)
Amends D775.
Superseded by D1297.
- **Decision.** `config` added to the list request's `_EXPAND` (free on the list endpoint); `_quant` uses its `quantization`/`quantization_config`. A packed integer dtype (`_PACKED_DTYPES`) alone is never reported as the quant. `_params` unpacks packed counts by `storage_bits / declared_bits` when a bit width is declared; otherwise it stays the raw sum.
- **Why.** A 4-bit MLX/GPTQ checkpoint packs weights into `U32`; that describes storage, not precision (live: reported "U32" and ~4.7B params for a 27B model, misbanding it). Rejected: guessing a packing ratio without a declared width; honest undercount beats invention.

## D778: GGUF-resolved Hub rows ignore the repo's safetensors upload entirely (2026-09-02)
- **Decision.** When the active engine resolved a GGUF `file`, `_model_row` treats safetensors as absent for quant, size, params, fit and speed; the lazy per-file `hub/size` lookup fills them in.
- **Why.** Otherwise the row described a full-precision upload the Download button never fetches, and a non-null size suppressed the lazy correction. Rejected: mixing sources (row fields must describe one upload) and fetching GGUF size during the row join (per-row Hub requests forbidden by D313).

## D779: Hub GGUF pick falls back to another available gguf-capable runner (2026-09-02)
- **Decision.** When the preferred runner declares no format tag, `_model_row` also tries the first other available runner for the capability that declares `gguf` (`registry.available_runners`, registration order, excluding the active runner). D412's drop rule is unchanged: only the active runner's failure drops a row.
- **Why.** On Apple Silicon `mlx-text` is preferred and names no format, so GGUF-only repos got null file/quant/params/fit and repo-wide sizes even though llama.cpp is available. Rejected: dropping such repos (hides a loadable model); routing the download through the secondary runner (load architecture change, out of scope); a "will install a different engine" note (the download path doesn't do that, so it would be false).

## D780: Default Hub ranking is a composite 0-100 `matchScore` (2026-09-02)
Amended by D790.
- **Decision.** Default sort `best` uses `_composite_score`: fit 0.35, capability 0.25 (params, saturating curve anchored to BF16 params fitting at `fit.COMFORT`), speed 0.15 (saturating at 12 tok/s), recency 0.15 (one-year half-life), popularity 0.10 (log downloads), +6 on-disk, clamped. Missing data defaults to a middle value except popularity (worst). `matchScore` is on every row. `sort=fit` stays memory-only; other sorts unchanged.
- **Why.** On a 32GB Mac every row tied at fit 100, so downloads order surfaced CI stubs and gpt2; downloads reward age and CI traffic. Saturation stops absurd speed estimates winning and big models trumping fit. No quality axis (no per-repo benchmark exists on the open Hub; inventing one violates D775). Context length isn't free (new per-repo request, D313). Rejected: linear params, a second RAM gate, aliasing `fit`.

## D781: Fit and Score merged into one Match column; constant columns hoisted into a summary line (2026-09-02)
Amended by D783.
- **Decision.** One cell: bar length and number are `matchScore`, bar colour plus a shape glyph (`●▲■?`) and aria/hover words give the fit verdict. It never drops at any width. Ink reduced to three levels. Task, Mode and Quant (only) hoist above the table when unanimous across family primaries, or at ≥80% (`HOIST_MAJORITY`) the modal value hoists while the minority keep their cells. Row banding every 5th family row, ignoring expanded variants.
- **Why.** Before D780 both columns showed the same number; after, they are different facts. A ranked list needs one primary column. Colour alone excludes colour-blind readers. Repeating identical values on every row reads as a spreadsheet. Task/Mode/Quant are structurally uniform; Size/Params must stay for row comparison. 80% is right 19 times in 20. Rejected: a Size-header "≈", which can't say which of three measurements a row shows.

## D782: Task+Capability become one Capability column; Mode column folded into the Match cell (2026-09-02)
- **Decision.** One column shows `capability` (hoistable per D781); when `task` disagrees, the cell shows it in `data-hint` (`capabilityHint`). Mode is deleted: `matchTitle` names the run mode, and a non-"gpu" `runMode` prints a muted text suffix (`offload` / `CPU only`), never a colour change. The composite score gets flat penalties `_CPU_OFFLOAD_PENALTY = 10`, `_CPU_ONLY_PENALTY = 20`. Table is 11 columns.
- **Why.** Task and capability stated one fact twice; capability is what download and runner resolution key on. Disagreements are surfaced, not smoothed (like D775/D777). Mode is constant (`gpu`) on Apple unified memory and elsewhere restates the fit arithmetic. Colour already carries the fit verdict: one channel, one fact. The speed axis is a machine-wide backend guess and can't see per-repo offload, so a flat penalty is the smallest fix.

## D783: Hoisted or all-empty columns are removed entirely; shown columns always print real values (2026-09-02)
Amends D781.
- **Decision.** `columnVisible` is computed once in `HubResultsTable` and passed as `showTask`/`showQuant` to header, primary and variant rows. A column is hidden when unanimous or when no row has a known value. Otherwise every row prints its own value, with majority values muted (`am-hubtable-majority`), never blanked. Header renamed "Capability".
- **Why.** Blanking left a labelled column of nothing beside a summary saying the same thing. Blank majority cells looked identical to "unknown". Computing visibility in several places caused two earlier column-misalignment bugs. The header named a different field than its cells. No `colSpan` compensation is needed.

## D784: GGUF-resolved Hub rows score fit/capability/speed from the Hub's `gguf` metadata (2026-09-02)
- **Decision.** `"gguf"` is added to `_EXPAND`. For a `file`-resolved row with no safetensors metadata, `gguf.total` (quantization-invariant param count from the GGUF header) becomes `params`, and is paired with the file's quant token as `quantization` for `fit.verdict`/`speed.estimate_tok_s`. `totalFileSize` is never used. The estimated footprint is not written into `estimatedSize`.
- **Why.** After D778, GGUF-only rows (mainline on Apple Silicon) fell to all three axis defaults at once. `expand[]=gguf` rides the same list request (no per-row request, D313). `totalFileSize` is repo-wide like `usedStorage` (D779). A non-null `estimatedSize` would suppress the lazy real-size lookup. Rejected: reading mixed-format safetensors (D778), guessing params from the name (D775).

## D789: Speed axis ignores estimates below 1B params; missing-speed default lowered to 63 (2026-09-02)
- **Decision.** `_speed_score` returns `_SPEED_DEFAULT` below `_SPEED_ANCHOR_PARAMS` (1B, mirroring the frontend constant). `_SPEED_DEFAULT` drops from 70 to 63 (`_saturating(12, 12)`). Other defaults were checked and unchanged; popularity's 0 stays deliberate.
- **Why.** The cell already refuses to show tok/s below the anchor, yet the stub's absurd estimate scored the axis ceiling; one source of truth for "not a real estimate". At 70, no evidence outscored a real usable 8 tok/s model, and every non-text row (always null speed) outranked modest text models. A backend constant can't import the frontend one, so it is duplicated with a citing comment.

## D790: `sort=best` ranks on the unclamped composite; only the displayed `matchScore` is clamped (2026-09-02)
Amends D780.
- **Decision.** `_composite_raw_score` is the sort key (held in a side dict keyed by `id(row)`, never in the reply); `_composite_score` clamps to [0, 100] for the wire only.
- **Why.** Flat penalties/bonuses pushed rows past the clamp, so distinct rows tied at 0 or 100 and fell back to download order (e.g. every row cpu-only on a GPU-less machine). Rejected: turning bonus/penalties into axis weights, since they are deliberately flat binary facts and the bug is only clamp timing.

## D793: Measured (lazy) fit/speed always outranks a derived one (2026-09-02)
Amended by D797.
- **Decision.** Precedence is `fitOverride !== undefined ? fitOverride : model.fit` (a lookup answering `null` still wins). `isMatchScoreStale` blanks only when the override is non-null. `matchFitBasis` says "measured" or "estimated" in the hover. These live as pure functions in `hubTableView.ts` (`resolveFit`/`resolveSpeed`).
- **Why.** `??` permanently discarded the real measurement once a derived guess existed. A null lookup corrects nothing. Readers shouldn't mistake a guess for fact. Pure functions follow the no-DOM-harness convention. Treating guess-to-measurement corrections as stale is a separate open question.

## D795: Server-derived fit/speed for GGUF rows is deleted outright (2026-09-02)
- **Decision.** For a `file`-resolved (GGUF) row, `_model_row` sets `fit` and `speedEstimate` to `None` unconditionally. `params` (`gguf.total`) still feeds the row and `_capability_score`. The client's lazy per-file `hub/size` lookup is the only source of a GGUF memory verdict or tok/s. Accepted side effect: over-budget GGUF rows aren't hidden by D773 until the lookup resolves.
- **Why.** Three review rounds caught the same under-report in new shapes: `gguf_quant_token` recognizes tokens (`Q8_K_XL`, `FP8`, `IQ4_NL`…) that `QUANT_BYTES_PER_PARAM` lacks, so a 30B Q8_K_XL showed "easy" on 32GB. Only real file bytes are safe. Rejected: extending the token whitelist (can't keep up; the user said stop patching it); narrower heuristic gating (same failure, less often).

## D796: Existing axis defaults keep fit-less GGUF rows neutral; no GGUF-specific default (2026-09-02)
- **Decision.** `_FIT_DEFAULT = 40` and the other shared defaults are unchanged after D795; `_capability_score` still ranks GGUF rows by real params.
- **Why.** Verified numerically: a fit-less 7B GGUF row scores ~62 vs ~89 for an "easy" safetensors peer, a moderate gap, not near-zero. Defaults are shared by every row shape under D780's "absence is not evidence of badness". Rejected: a more generous GGUF default (absence would beat real "tight" evidence); a params-only proxy fit (the derivation D795 deleted; user said no replacement estimate).

## D797: A lazy size lookup overrides fit/speed only if it was asked with a resolved `file` (2026-09-02)
Amends D793.
- **Decision.** `resolveFit`/`resolveSpeed` take the row's `file` and honour the lookup override only when `file !== null`.
- **Why.** `api_hub_size` never judges fit without a `file`, so its `null` meant "never judged" yet wiped a real measured verdict from `footprint_store` for on-disk models. Rejected: changing the server to omit `fit` (the `null` contract is load-bearing in `knownFit`'s pinned test); the client conflation is where to fix it.

## D799: `_estimated_bytes` returns no size when packed dtypes dominate the byte sum (2026-09-02)
- **Decision.** If a strict majority of the naive dtype-map byte sum is in `_PACKED_DTYPES`, `estimatedSize` is `None`. A packed minority still computes a size. No packing-factor division, no name inference.
- **Why.** User-caught: the 4-bit and 8-bit variants of a 3.8B MLX model showed identical ~15 GiB sizes, larger than the BF16 original, because `U32` is a storage container (as `_quant`/`_params` already knew, D775/D777). Measured in bytes because byte share bounds output error. Rejected: unpacking by config bit width (another incremental guess, D795); refusing on any packed dtype (over-corrects mostly-float repos with small buffers).

## D801: Hub repos classified by `pipeline_tag` first, then the repo's own tags (2026-09-03)
- **Decision.** `tasks.classify_repo(pipeline_tag, tags)` falls back to the repo's `tags` when `pipeline_tag` maps to no capability. The fallback can only land on a tag in `supported_tags()`, never a format guess, new capability, or `UNKNOWN`.
- **Why.** `pipeline_tag` is one slot; all thirteen FLUX.2-klein repos set `image-to-image` and were dropped, including ones the app has recipes for and recommends, while their community quants survived. Rejected: mapping `image-to-image` to diffusers (promises conditioning no runner accepts, `_DIFFUSERS_NO_EDIT`); special-casing FLUX ids (the next base model needs the same patch).

## D802: A family's primary is its base repo whenever the base is in the results (2026-09-03)
- **Decision.** `groupIntoFamilies` uses `base ?? sorted[0]` as primary regardless of score and exposes `base`. Variants are still ordered by the active comparator. `familyDisplay` returns `baseModel: null` when the row is the base, so "from `<base>`" appears only when the base is absent.
- **Why.** A family's first row is its identity; a 4-bit republish that fits better is still a republish, and drawing it as the family name says the opposite. Rejected: keeping the comparator pick with a label (read as the base's own name); hoisting the base without ranking the rest (arbitrary disclosure order).

## D804: Hub search `limit` counts models; truncation pulls in family members of kept rows (2026-09-03)
Amended by D860.
- **Decision.** `_pull_in_family_members` reinserts cut candidates that name a kept row as base, share a kept row's untagged mirror triple (trailing name + params + quant), or are the base a kept row names. Capped at 12 per family, 60 overall; pulled rows come from the same `_model_row`. Grouping stays only in `hubFamilies.ts`; inclusion just needs to be a superset of its keys.
- **Why.** Families straddling the cut let a republish stand in for its parent (D802). Over-inclusion just renders as a standalone family, so errors lean inclusive. Caps stop a republish spree ballooning a page. Rejected: grouping in Python too (two copies that can disagree; the frontend must group anyway after client-side sorts).

## D806: `fitLevel` filter keeps rows with no fit verdict (2026-09-03)
- **Decision.** `api_hub_search`'s `fitLevel` filter also passes `verdict is None`. The unfit-hide-by-default block (`verdict == "no"` only) is unchanged.
- **Why.** Unknown verdicts were silently hidden alongside "won't fit", uncounted and unrecoverable, while the two-pane design shows unknown-fit rows deliberately (`?` glyph) to keep "unmeasured" distinct from "won't fit". This was the one server change the two-pane port called for; ranking and fit estimation untouched.

## D807: `CAPABILITY_ORDER` leads with text generation again (2026-09-03)
- **Decision.** Order is text-generation, text-to-image, ASR, embeddings, text-to-video; `PLAYGROUND_GROUPS` is swapped to match. Reverses the 2026-08-25 "image generation leads" call.
- **Why.** The approved two-pane mockup fixes this order, and `CAPABILITY_ORDER` is the one list all tabs read (D475); a divergent Local tab would reopen the per-tab-order problem. Rejected: re-deriving the mockup order; a private Local-tab order.

## D808: Mockup's generic class names are styled scoped under `.tp`, not renamed (2026-09-11)
- **Decision.** Generic ported class names (`.row`, `.chip`, `.drawer`, …) are styled as `.tp .row` etc. in `ai-models.css`; distinctive names stay unscoped. Verdict colouring uses `.tp .match[data-verdict=…]` to match the real DOM rather than the mockup's `.fit-*` classes.
- **Why.** `LocalTab` wraps the surface in one `.tp` div, so scoping is free and stops generic names leaking or colliding (`.row`/`.unknown` already collide elsewhere). Renaming would break the mandate to port mockup markup verbatim, which screenshots are compared against.

## D809: No-fit reason line uses the `--error` token via a class, not an inline `--danger` style (2026-09-11)
- **Decision.** `HitRow` uses `className="row-reason danger"` styled `color: var(--error)`.
- **Why.** `--danger` isn't a token, so the inline style always fell back to a hardcoded hex in both themes. Rejected: adding a `--danger` alias, since `--error` already serves every error use.

## D810: Local tab polish: hairline frame, reset link buttons, nav icon size, `.tp`-scoped buttons (2026-09-11)
- **Decision.** `.tp` drops its bordered card frame for a top hairline, with the nav's right rule meeting it in a T and no nav fill. Hubdoor/back link buttons get explicit reset rules. The nav icon selector is bumped (`.tp-nav button .capicon`) to beat the shared 18px rule. `.tp .btn`/`.tp .btn-primary` overrides (quiet Download, accent Try) are scoped to `.tp` only.
- **Why.** Inside the app the frame read as a card wrapping cards. Bare buttons rendered native chrome. Equal specificity let source order pick the wrong size. `buttons-modal.css`'s neutral `.btn` is deliberately app-wide, so it isn't edited. Rejected: a nav background (second chrome beside the app sidebar).

## D811: Mirror pull-in test pins hardware to 32GB RAM (2026-09-11)
- **Decision.** `test_the_untagged_mirror_signal_pulls_in_a_republish_too` uses `_pin_hardware(ram_gb=32.0)`.
- **Why.** On small CI runners the fixtures got a `no` verdict and were dropped before the mirror logic ran, so it failed everywhere but the dev Mac. Rejected: `includeUnfit: true`, which would mask a real fit interaction rather than fix the test's premise.

## D814: Every capability-pane row shows a fit chip (2026-09-11)
- **Decision.** `ModelRowModel.fit` drives `● Fits` / `▲ Tight fit` / `■ Needs N GB` chips in success/warning/error colours; no chip when `fit` is null (no "?" on the pane, which is reserved for search hits). A partial download's row has `fit` forced null. `warnChip` no longer duplicates fit text.
- **Why.** The user asked for a fit tag on every row; previously only "no" rows had one. An unfinished download has nothing to say about memory.

## D815: Local tab fills the window height (2026-09-11)
Superseded by D849.
- **Decision.** `.tp-page-fill` makes `.cc-main` a flex column only when `tab === "local"`, and `.tp` flexes to fill it. No `overflow-y: hidden`. Widths untouched.
- **Why.** User: "lets make it feel full screen", meaning height only ("Do not touch widths"). Same pattern as Playground's `.pg-fill`. Local has no scroller of its own, so tall content keeps scrolling the page. Rejected: making `.cc-main` always flex, which changes the other tabs.

## D816: Drawer actions styled via `.tp .btn-link` (2026-09-11)
- **Decision.** The `.btn-link` reset selector widens from `.tp .hubdoor .btn-link` to `.tp .btn-link`.
- **Why.** The drawer's links and buttons rendered browser defaults because the reset was scoped to the hubdoor only; no other `.btn-link` exists in the file.

## D817: No hardcoded suggestion prose in the model drawer (2026-09-11)
- **Decision.** `suggestionSentence()` builds "Why we suggest it" from row data: our-pick lead with the pane label, fit clause, and engine clause. `note` is dropped from `ModelRowModel`; `catalog.py`'s `note` stays for the Playground.
- **Why.** Catalog notes held machine-specific claims (RAM figures) that are wrong on other Macs. User: "I don't want any hardcoded suggestion texts." Rejected: deleting catalog notes (breaks the Playground).

## D813: Pre-port curated badge restored as `CuratedMark` (2026-09-11)
- **Decision.** The filled accent badge-check seal from the old `RepoCard` returns as `CuratedMark`, styled `.tp .am-card-pick`; the green `✔` tick is removed. It uses `title="Curated by Fused"`, not `data-hint`.
- **Why.** The user asked for "the older green tick thing we were using before this PR". `ModelRow` has no `data-hint` hover mechanism and its other marks use `title`.

## D818: Hit rows use the mockup's dense `.row.hit.rich` layout; gated login moves into the drawer (2026-09-11)
- **Decision.** `HitRow`/`HitDrawer` match the mockup (name, chips, glyph column via `verdictGlyph`, facts). Gated login/accept lives in the drawer, not a page-level banner. The gated chip reads `Gated`.
- **Why.** Ports the approved mockup layout.

## D819: Search opened from a capability seeds the Task filter with it (2026-09-11)
- **Decision.** `onOpenSearch` passes the capability key and `LocalTab` sets `settled.task` before opening search.
- **Why.** Opening search from "Chat" should start filtered to chat, not "Any task". The capability key already is the Hub pipeline tag, so no mapping table is needed.

## D820: Search controls use a local `ControlMenu` with one hover sentence per option (2026-09-11)
- **Decision.** `SearchControls.tsx` owns `ControlMenu` (mockup `.menubtn`/`.dd` markup, its own outside-click/Escape dismissal). Hints reuse each option's existing `.title`/`.help`. The dropdown shadow uses `--shadow-lg`. The match count is bold.
- **Why.** The shared `ContextMenu` has no hint slot, and growing the shared surface for one screen was rejected. `--shadow-lg` already equals the mockup shadow, so no literal colour is needed.

## D821: Local "Try" is a real link to the Playground with `?model=` (2026-09-11)
- **Decision.** Try renders an `<a href>` built by `tabHref("playground", ?model=…)`. Plain left-clicks are intercepted (`navigateUrl`); modified or non-primary clicks are not. `onTry` fires first.
- **Why.** Real links allow middle-click, copy-link and new-tab. This reuses the tab strip's established pattern instead of inventing one.

## D822: Search hit rows have a uniform 73px minimum height (2026-09-11)
- **Decision.** `.tp .row.hit.rich` gets `min-height: 73px`.
- **Why.** Rows with a "from `<base>`" line were taller than those without, making a ragged list the mockup doesn't have.

## D823: Hit-row meta line drops dash ("—") segments (2026-09-11)
- **Decision.** `HitRow`'s `metaParts` filter also excludes the literal `"—"`.
- **Why.** Unknown params/quant left a dangling "· —". Rejected: making `paramsLabel`/`quantLabel` return null, since their dash is rendered directly in table columns.

## D825: Standard capability names from `capabilityLabel()` are the one source across the Local tab (2026-09-11)
Amended by D835.
Amended by D834.
- **Decision.** `capabilityMeta.ts`'s `plain` reads `capabilityLabel(<tag>)` (Text generation, Image generation, Speech to text, Embeddings, Video generation), so nav, pane heading, back link and drawer sentence all agree. Engine-files pane untouched.
- **Why.** User asked for standard names instead of "Chat & writing", "Make images", etc. Rejected: two hand-synced label tables; the point was one source of truth.

## D826: "Searching huggingface.co…" note removed from search (2026-09-11)
- **Decision.** `chromeNote()` and its unused CSS are deleted; the shared `.am-cache-dir` rules stay.
- **Why.** The line isn't in the approved mockup.

## D828: Search controls carry the mockup's own class names for parity (2026-09-11)
- **Decision.** The result line also carries `.resultline`; `.sorthint` is scoped to `.tp`, and `.tp .sorthint .k` is added even though unused.
- **Why.** Matches the mockup's selectors. The `.k` rule is a deliberate parity addition, not dead code to remove.

## D830: "Fit not measured yet" line removed from hit rows (2026-09-11)
- **Decision.** Unknown-verdict hit rows no longer render the italic `.row-meta.unknown` line; the "Will not fit" reason stays.
- **Why.** The mockup has no such sentence.

## D831: "Accept terms" and "Download" share one footprint in the action column (2026-09-11)
Amended by D838.
- **Decision.** `.tp .btn` gets `text-decoration: none`; `.tp .row-act .btn` gets a fixed min-width and centred label.
- **Why.** The link-based "Accept terms" inherited an underline and differed in width from Download.

## D832: `.tp .btn` matches `.menubtn`'s metrics exactly (2026-09-11)
- **Decision.** `.tp .btn` uses `.menubtn`'s height, radius, quiet-control tokens, type and hover, overriding every property the global `.btn` sets; `.tp .btn-primary` keeps its accent fill.
- **Why.** Plain buttons and menu triggers are meant to read as the same instrument.

## D833: Match number carries a "match" caption; sort legend names the score (2026-09-11)
- **Decision.** The cell renders `<span class="score"><b>N</b><small>match</small></span>`; the sorthint opens "Match score (0–100) is ranked for this Mac: memory fit first, …". `matchTitle` is unchanged.
- **Why.** Bare numbers had no caption. A new `.score` class because the two-line shape differs from `.mnum`.

## D834: Playground and Home use the same standard capability names (2026-09-11)
Amends D825.
Amended by D835.
- **Decision.** `groups.ts` derives each label from `capabilityLabel()`; `PlaygroundTab`'s `groupLabel()` calls it directly. Benchmark and Engines already did.
- **Why.** User asked for one shared vocabulary across every page; "Transcription"/"Video" diverged. Rejected: keeping them as "naming the work"; the matching entries show the intent was never different.

## D835: Embeddings is labelled "Search & similarity" everywhere (2026-09-11)
Amends D825.
Amends D834.
- **Decision.** Only `CAPABILITY_LABELS["embeddings"]` changes to "Search & similarity"; the other four keep their standard names.
- **Why.** User amendment. The single-source table means one edit reaches every tab.

## D836: Local nav uses the Playground's capability icon components (2026-09-11)
- **Decision.** `capabilityIcons.tsx` moves to `lib/` next to `engines.ts`; `capabilityMeta` (now `.tsx`) uses `capabilityIcon(<tag>)` as a `ReactNode` instead of private SVG strings via `dangerouslySetInnerHTML`. `PARTS_ICON` stays local. `groups.ts` still does not import the icons.
- **Why.** User asked for the Playground icons; a second drawing was duplication. Rejected: putting icons inside `engines.ts`, which is on Home's eager `groups.ts` import graph, so JSX there would regress the front-door bundle.

## D837: Model ids link to Hugging Face again in hits and pane rows (2026-09-11)
- **Decision.** Both render `<a href={hubModelUrl(id)} target="_blank" rel="noreferrer">` with `stopPropagation`, underlined only on hover/focus, keeping each row's existing colour and size.
- **Why.** User: "as before, the model names should be clickable links to hf". `stopPropagation` because the rows also open a drawer.

## D838: Fixed-width Try/Download applies only to search-hit rows (2026-09-11)
Amends D831.
- **Decision.** The min-width rule is scoped to `.tp .row.hit.rich .row-act .btn`; capability-pane buttons keep natural width.
- **Why.** D831's unscoped rule widened the pane's Try button too (user screenshot), since both use `.row-act`.

## D839: Size sort measures a GGUF row's own resolved file, never the repo-wide total (2026-09-11)
- **Decision.** `measureSizes` takes models and calls `lookupTotalSize(id, model.file)` only for rows with a `file`; file-less rows get `null` with no request. The "already known" check keys on `(id, file)` too.
- **Why.** Lookups used `file: null` (repo-wide `usedStorage`) but `hubSizeBytes` treats `total` as the row's own size, so multi-quant GGUF repos were ranked by the sum of every quant. File-less rows' lookups were wasted. Passing models avoids a parallel-array footgun.

## D840: Search debounce skips the no-op mount fire and merges into the latest settled state (2026-09-11)
- **Decision.** A `settledRef` (reassigned every render) gives the timer the current `settled`; the timer returns early when `liveQuery === settledRef.current.q`. Effect deps stay `[liveQuery]`.
- **Why.** Mount created a new `settled` identity, firing a duplicate search every open. The timer's stale closure overwrote filter/sort clicks made within the 350ms window. Rejected: adding `settled` to deps (re-debounces on every settle).

## D841: Empty-result copy doesn't quote an empty query; dead hidden summary removed (2026-09-11)
- **Decision.** With no typed query the message reads "No {searchNoun} the Hub knows about will run here."; the hidden `resultsSummary` paragraph is deleted (the function stays).
- **Why.** Opening search from a pane door showed `matches ""` for a search nobody typed. The hidden paragraph was dead output from the old port.

## D842: Text-generation `searchNoun` is "text generation models" (2026-09-11)
- **Decision.** Replaces "chat models"; embeddings keeps "embedding models".
- **Why.** It was the last friendly-name holdover after D825; "embedding models" is just the plain noun form.

## D843: Search endpoint takes `capability` (multi-tag, merged server-side); Task menu removed (2026-09-11)
- **Decision.** New `capability` field resolved by `tasks.tags_for_capability`; `hub_models.py` fetches each tag and merges/de-dupes. `task` stays accepted for compatibility. The Task menu is removed because the left pane already scopes search to one capability.
- **Why.** Embeddings spans several pipeline tags and the Hub's `filter=` is AND-only, so embeddings searches 400'd. Rejected: client-side repeated requests; a server merge is one round trip and matches the other filters.

## D844: Match cell explanation is a styled CSS popover, not native `title=` (2026-09-11)
- **Decision.** `data-tip` with a scoped `.tp .match[data-tip]::after` popover that opens upward, using existing tokens; `tabIndex={0}` for keyboard focus. The global `[data-tip]` rule is not extended.
- **Why.** Native tooltips are small, unstyled and slow. The global rule assumes short nowrap labels. No ancestor clips it.

## D845: Hit-row stats are one right-aligned column (2026-09-11)
- **Decision.** Downloads and likes share one line (`.counts`), with the date underneath, right-aligned; the grid and its `nth-child(3)` rule are removed.
- **Why.** The 2-column grid was fragile and didn't match the mockup.

## D846: Drawer's "View on Hugging Face" link removed; Close stays (2026-09-11)
- **Decision.** The outbound link is deleted from `HitDrawer`; the `.tp .btn-link` CSS stays because others use it.
- **Why.** User: redundant, since the row's name already links there (D837).

## D847: Search button stretches to the query input's height (2026-09-11)
- **Decision.** `.tp .bigsearch .btn` (Search button marked `btn-lg`) gets `height: auto; align-self: stretch` and larger type and radius.
- **Why.** D832's fixed 28px made it shorter than the input (user screenshot). Scoped to the search bar rather than loosening `.tp .btn`.

## D848: Unfit models always shown; the "Show models that will not fit" toggle is removed (2026-09-11)
- **Decision.** Frontend drops the checkbox, `includeUnfit`, `hiddenUnfit` and `?hubUnfit=1` (old URLs are ignored). The server hardcodes `include_unfit = True` and ignores old clients' `includeUnfit: false`. This replaces D773's hide-by-default.
- **Why.** User: the per-row red "Will not fit" line already warns, so hiding rows behind a checkbox was a redundant second gate.

## D849: Only the right pane scrolls on the Local tab; nav stays put (2026-09-11)
Reverts D815.
Amended by D854.
- **Decision.** `.tp-page-fill` and `.tp` get `overflow: hidden`; `.tp-pane` (the shared root of all three right panes) becomes the scroller with contained overscroll; `.tp-nav` uses `align-self: start`.
- **Why.** User: the whole page scrolled and dragged the capability nav out of view. This deliberately reverses D815's "no inner scroller". `.tp-pane` is one shared class, so the fix lands once. D844's popover isn't clipped.

## D850: Hit rows add format and variant count, relation-aware "from X"; server counts variants (2026-09-11)
- **Decision.** The meta line adds a format token after size, plus "N variants" only when >1. "From X" reads `relation` as "quantized from" / "fine-tuned from" / "adapter for" / "merge of", else plain "from". `_count_variants` uses `siblings`: GGUF files minus mmproj helpers, or distinct bit-width subfolders, else 1 (never 0).
- **Why.** User: rows carried too little information; order facts by how often they exist so common facts anchor the left. "1 variant" would be noise. `siblings` is already fetched, so no extra request.

## D851: Capability-scoped search drops rows whose classified capability disagrees (2026-09-11)
- **Decision.** After the join and before truncation, rows whose `_model_row` capability differs from the filter are dropped; a bare capability filter turns on `extra_filters_active` (full overfetch). The legacy `task` path is untouched.
- **Why.** The Hub's `filter=` matches any tag, so a text-generation repo that merely carries `feature-extraction` came back for embeddings. The classified capability is what Load uses. Dropping before truncation keeps pages full.

## D852: `formatToken` names any Hub library (2026-09-11)
- **Decision.** Pure helper `lib/formatToken.ts`: `format === "gguf"` wins, then known libraries (transformers, sentence-transformers, diffusers, gguf/llama.cpp synonyms, mlx, safetensors), else the capitalized library name.
- **Why.** Plain `transformers` repos showed no format at all.

## D853: Search response includes publisher/quant facets computed before narrowing (2026-09-11)
- **Decision.** `facets: {publishers, quants}` (`{id, count}`, count desc, cap 40) is computed before `quant_filter`. When `publisher` is set, a second cached fetch without `author` feeds the publisher facet. `_fetch_query_tags` is shared. Free-text inputs become `SearchMenu` dropdowns with substring filtering; Enter applies typed text even with no match.
- **Why.** Users couldn't discover values. `publisher` narrows the Hub request itself, so its own facet would collapse to one. The cache keeps the extra fetch to once per query shape. The Hub has more values than any page enumerates.

## D854: Sort menu anchors to its trigger's right edge; dropdowns have a max width (2026-09-11)
Amends D849.
- **Decision.** `ControlMenu` takes `align`; menus after the `.push` spacer (Sort) use `.dd.right`. Every `.dd` gets `max-width: min(360px, calc(100vw - 48px))`.
- **Why.** After D849 made the pane `overflow-x: hidden`, the wide Sort menu was clipped off the right edge (user screenshot).

## D855: Search controls row owns a single `openMenu` with one shared dismiss listener (2026-09-11)
- **Decision.** `SearchControls` holds `openMenu: MenuId | null` and passes `open`/`onOpenChange`/`rootRef` to each menu. One document `mousedown` + `keydown` listener, attached only while a menu is open, closes it on outside click or Escape.
- **Why.** Each menu had its own state and listener, so four dropdowns could be open at once and dismissal didn't work live. `mousedown` matches the reproduction.

## D856: Drawer close × has a 24×24px hit target (2026-09-11)
- **Decision.** `.tp .btn-link.drawer-close` is 24px square, centred, with a quiet hover background; position adjusted so the glyph stays put.
- **Why.** The hit target measured 8×12px, just the glyph.

## D857: Hit-row meta line drops the task label (2026-09-11)
- **Decision.** `model.task` is removed from `HitRow`'s `metaParts`; the line starts with params. Pane rows and the drawer's Task field are unchanged.
- **Why.** User screenshot: search is already scoped by the left pane's capability (D843), so the label repeated the pane heading.

## D859: Sort menu hover titles cut to one short line (2026-09-11)
- **Decision.** `SORTS[].title` for best/fit/size/trending is one line of ≤60 chars, with no em-dashes or cross-references.
- **Why.** User: "the best match has a ton of description text. lets reduce it."

## D860: Family pull-in decides membership only; the union is re-sorted afterwards (2026-09-11)
Amends D804.
- **Decision.** `_pull_in_family_members` returns members in any order; `api_hub_search` re-sorts the whole union right after, by `matchScore` desc for best/fit or by the Hub sort field (nulls last). Caps and membership tests are unchanged.
- **Why.** User asked why a much lower match score showed first. Placement next to the naming variant was written for the deleted family-grouped table; the flat list showed pulled-in bases out of sort order. Rejected: sorting only the pulled-in rows (could still misplace); one re-sort of the union is provably correct for every sort.

## D858: No downloaded-vs-not row tint; only partial downloads get an amber tint (2026-09-11)
- **Decision.** `.tp .row.have`'s background is deleted (token kept). `ModelRowModel.partial` (from `resumable(repo)`) adds `.tp .row.partial`, mixing `--warning` into background and border at the same ratios as existing warn chips.
- **Why.** User: the "On this Mac" / "Also worth having" headings already carry that distinction. A partial download isn't visible otherwise.

## D861: Unmatched typed publisher/quant text is offered as a search option (2026-09-11)
- **Decision.** `SearchMenu` shows a top row `Search publisher "<typed>"` (or quant) when the typed text has no exact case-insensitive option match; clicking it applies like Enter.
- **Why.** User typed "mlx-community" and saw an empty list with no hint that Enter works. Facets cover only the fetched window and the top 40 by count, so real publishers can be missing.

## D862: Go-to runner publishers are pinned to the front of the publisher facet (2026-09-11)
- **Decision.** `_pin_publisher_facets` prepends `mlx-community`, `lmstudio-community` on a `metal-mlx` backend (`speed.backend_bucket`), else `bartowski`, `unsloth`, `lmstudio-community`. Existing entries move at their real count; absent ones get 0. Applies only to unscoped or text-generation searches; cap 40. Counts come from `facet_models`.
- **Why.** The top-40 cutoff hid publishers users most likely want first (same root cause as D861). They are text-gen recommendations, not for other capabilities. Counting over `models` would reintroduce D853's collapse.

## D865: Try and Download use an accent-bordered `.tp .btn-accent` style (2026-09-11)
Amends D864.
- **Decision.** New `.tp .btn-accent` (quiet bg, `--accent-soft` text, accent/border mixed border, weight 600, same mix as the active filter chip). Try and Download are always `btn btn-accent`. `.tp .btn`/`.tp .btn-primary` are untouched; `btn-primary` still backs Search and the disabled no-engine Try.
- **Why.** User asked for "accent bordered buttons". A plain button reads as chrome; a filled pill looked odd beside a plain Download. Tokens only, so both themes work.

## D863: "Best match" sort title shortened to fit one line (2026-09-11)
- **Decision.** `SORTS[0].title` is "Ranked for what runs well on this Mac".
- **Why.** The previous sentence wrapped to two lines in a menu that holds about 40 characters per line.

## D864: Try matches Download's button family (2026-09-11)
Amended by D865.
- **Decision.** `btn-primary` is dropped from Try's link in `ModelRow.tsx` so it renders like Download.
- **Why.** User screenshot: a lime Try pill next to a grey Download read as two button families.

## D866: Pane row model name links to the Hub; drawer's "View on Hugging Face" removed (2026-09-11)
- **Decision.** The bold name in `ModelRow` is an `<a>` to `hubModelUrl` (new tab, `stopPropagation`), inheriting colour and underlined only on hover. The drawer link is dropped.
- **Why.** User: "similar to search page, make the model name a hf link and remove the view on hf link."

## D867: Drawer's "Show in Finder" replaced by in-app "Open model card" (2026-09-11)
- **Decision.** For downloaded rows with a path, the drawer shows an `<a href={urlForFsPath(path, "?_mode=model_card")}>` that navigates in the same tab via `navigate(..., { mode: "model_card" })`. `onShowInFinder` and `revealPath` wiring are removed.
- **Why.** User asked to replace Show in Finder with the model-card view; this reuses `ModelInfo.tsx`'s existing pattern.

## D869: Downloaded list ordered by size, smallest first (2026-09-11)
- **Decision.** `orderDisk`'s size comparator is ascending; resident-first and the `id` tiebreak are unchanged.
- **Why.** User: "the smallest model should be first, not last." Smallest loads quickest and is what a basic user reaches for; the section header's total already shows where the disk is spent.

## D1235: `image-to-image` maps to IMAGE_GENERATION in `tasks.py` (2026-09-11)
- **Decision.** `image-to-image` is a direct IMAGE_GENERATION tag (making it a two-tag capability with `text-to-image`). `hub_cache.py`'s format-override gate also fires for `meta.task == "image-to-image"`. The edit path needed no change.
- **Why.** FLUX.2-klein and the mflux edit path take a base image, gated by format/variant detection (`_accepts_image`), not `pipeline_tag`, so the tag no longer needs D801's tags fallback. FLUX.2-klein family cards ship under that tag whatever the conversion, so decisive format evidence still wins.

## D1236: Hub catalog pools stored per capability as parquet + manifest, raw Hub row kept as JSON (2026-09-11)
- **Decision.** `hub_catalog.py` follows `index/store.py`'s patterns (file lock, generation-numbered files, manifest written last) without importing its schema. Rows hold a few DuckDB-filterable columns plus the full raw Hub row as a `raw` JSON column; `query_pool(where=...)` filters only indexed columns. A 429 `blockedUntil` lives in the same manifest entry and can exist before any pool; `pool_exists` treats a file-less entry as no pool.
- **Why.** `_model_row` already turns raw dicts into response rows, so storing raw JSON avoids a second schema in lockstep with `_EXPAND`. A block set before any build must not make the search route think a pool exists.

## D1237: Hub catalog bulk builder pages via `Link` headers and backs off on 429 `RateLimit` (2026-09-11)
- **Decision.** `hub_catalog_builder.py` pages each capability's tags × runner formats at 1000 rows/page (cap 200 pages), using its own `httpx.get`. A 429 parses `RateLimit` `reset` (falling back to a default), keeps accumulated rows as a partial pool, and calls `set_blocked_until` after `write_pool`. `ensure_build_started` is non-blocking and skips if built, blocked or already building.
- **Why.** `hub_models._get`/`_fetch` swallow the needed headers, and widening them was riskier than a small parallel implementation. `write_pool` resets `blockedUntil`, so the order matters (a test caught the clobber). The `RateLimit` grammar was not verified live.

## D1238: `api_hub_search` serves capability searches from the on-device pool when built (2026-09-11)
- **Decision.** With `capability_filter` set and a pool present, `_catalog_search` runs the whole pool through the same `_model_row`/scoring/facets/pull-in code, with SQL narrowing only by `id ILIKE` (query, publisher prefix). Otherwise the live path runs and `ensure_build_started` fires (deduped). `task`-only requests always go live. An autouse conftest fixture no-ops the builder for search tests.
- **Why.** Fit, quant and params filters depend on `_model_row`'s join, so they can't go into SQL. The first build should be the only Hub traffic. The builder's real thread raced into tests' `httpx.get` fakes.

## D1239: Daily hub-catalog refresh widens existing pools by a `lastModified` delta (2026-09-11)
- **Decision.** `supervisor.start_hub_catalog_refresh` (idempotent thread, sweeps at startup then every 24h) refreshes only built, unblocked pools older than a day. The delta pages `sort=lastModified` desc and stops at the first page reaching the pool's max `lastModified`; rows merge by id. Merged rows get an empty `format` column (harmless: reads use `raw`). An autouse fixture no-ops the thread in tests.
- **Why.** About one request a day covers the biggest pool, so a tighter tick is pure cost. Sort order guarantees no later page is newer. One capability's failure must not stop the sweep. This thread never builds from scratch. A real sweep would hit the network from tests.

## D1240: Hub metadata store moves from JSON to repo-keyed parquet + append log; MAX_REPOS dropped (2026-09-11)
- **Decision.** `hub_metadata.py` stores harvested repo metadata in `repos.parquet` plus an append-only `repos_log.parquet` folded back past a threshold, using the same DuckDB/`store_lock` patterns as pools; `get()` appends one log row instead of rewriting the store, while `_load`/`_write` keep their old dict-shape contract. `MAX_REPOS` is dropped. New `invalidate(repo_id)` (resets `fetchedAt` to 0, not a delete) is called by the pool delta refresh for repos it saw change; the TTL remains the fallback for repos no pool indexes. The old JSON is imported once and renamed `.imported`.
- **Why.** The JSON was rewritten whole on every harvest; parquet has no unbounded-file problem the cap defended, and the set is bounded by what pools surface. Delta invalidation makes metadata stale the day the Hub says it moved, not up to 13 days later. The old dict contract kept existing tests unchanged. Answering `cached()` from pool rows is a documented gap: `cached(repo_id)` has no capability and no repo-to-capability index exists.

## D1241: Pool `gated` column normalised to str; `write_pool` declares an explicit pyarrow schema (2026-09-11)
- **Decision.** `gated` is normalised to one string type (False/missing -> `""`, True -> `"manual"`, strings passed through), and `write_pool` passes an explicit `pa.schema` instead of relying on inference.
- **Why.** The Hub's `gated` mixes bool and str across repos, so inference raised for any pool with both gated and ungated repos (every real capability). An explicit schema makes a future mixed-type column fail loudly where it is added, not with an opaque pyarrow error on a real pool.

## D1243: `query_pool` on a manifest entry with no file returns [] like `pool_exists` (2026-09-11)
- **Decision.** `hub_catalog.query_pool` treats a manifest entry without a `"file"` key as "no pool" and returns `[]`, mirroring `pool_exists`.
- **Why.** `set_blocked_until` can write an entry before any build; `query_pool` raised `KeyError` for exactly the state `pool_exists` answers False for.

## D1242: A fetch error on any (tag, format) pair aborts the pool build/delta without writing (2026-09-11)
- **Decision.** `build_capability_pool` returns `{"rows": 0, "error": True}` without calling `write_pool`; `refresh_capability_pool_delta` returns `{"skipped": "error"}` and leaves the existing pool untouched.
- **Why.** Continuing committed a truncated pool that `pool_exists` treats as built forever, and the delta refresh only widens by `lastModified` watermark, so the gap could never be backfilled. Rejected recording failed pairs in the manifest to resume later: more state surface than needed, since a full build is cheap (~24 pages for the biggest slice) and retrying it whole is just as correct.

## D1244: Catalog ILIKE escaping neutralises `%`/`_` wildcards with `ESCAPE '\'` (2026-09-11)
- **Decision.** `_catalog_ilike_escape` doubles backslashes first, then backslash-escapes `%`/`_`, then doubles quotes; every ILIKE clause using it carries `ESCAPE '\'`.
- **Why.** Wildcards in caller text silently widened matches (`llama_3` matched `llama-3`, a bare `%` matched the whole pool), inconsistent with the live path's plain-text search.

## D1245: Backend emits per-axis `matchBreakdown` for `matchScore` (2026-09-11)
- **Decision.** One shared `_axis_scores` feeds both `_composite_raw_score` and `_score_breakdown`, so the blend and its explanation cannot disagree. Each axis (fit/capability/speed/recency/popularity) reports `gained`/`lost` in blended points plus the raw fact behind it; `onDisk`/`runMode` entries appear only when they apply. The pool budget is computed once per request. `HubModel.matchBreakdown` is optional.
- **Why.** The weights and anchors are Python-only, so the frontend could not reconstruct why a row scored what it did. Omitting non-applicable entries avoids zero entries the frontend must know to ignore; optional typing keeps older cached responses rendering.

## D1246: MATCH tooltip names only the axes that cost this row points and explains colour separately (2026-09-11)
Amended by D1267.
- **Decision.** `hubTableView.matchRowTip` leads with the score, lists only axes with real loss (biggest first, max three), mentions the on-disk bonus, and always ends with "Colour shows memory fit, not this score" plus the row's footprint vs this machine's pool.
- **Why.** User complaints: the old tooltip listed every ingredient whether or not it cost anything, and never explained why two rows with the same score had different bar colours.

## D1247: Pool builds record `startedAt`/`pages`/`buildSeconds` and log each Hub page (2026-09-11)
- **Decision.** `write_pool` takes optional `started_at`/`pages`/`build_seconds`, written into the manifest entry only when passed (schema stays version 1). Builds and deltas log one INFO line per page and one on completion; `pages` sums across all (tag, format) pairs.
- **Why.** A stuck or slow build looked identical to a healthy one from outside the process. Optional keys keep older manifest entries and readers working.

## D1248: Hub search reports `poolState` (ready/building/blocked/none) and shows a non-error banner while building (2026-09-11)
- **Decision.** `/api/ai-models/hub/search` returns `poolState`; `poolPagesDone` is present only while `"building"` (omitted, not null, otherwise). `hub_catalog_builder.build_status` reads a `_progress` cell registered by the build itself, not the `_building` thread registry, so a directly invoked build also reports. The frontend shows a non-red banner (`poolBuildBanner`) and re-polls every 15s only while building.
- **Why.** A search during a build or backoff otherwise looked like the finished catalog. Omitting keys lets older frontends ignore them and avoids "zero pages vs field absent" ambiguity. Not error-styled because it is not an error; polling picks up the pool as soon as it is ready.

## D1249: GGUF rows use a real cached per-file byte count when one exists; no bulk `blobs=true` (2026-09-11)
Amended by D1256.
- **Decision.** `_model_row` reads `_cached_gguf_file_size`, the same cache entry `api_hub_size` writes; a hit makes the row judgeable with real bytes, a miss leaves it unjudgeable. On the real-bytes branch, `fit.verdict`/speed estimate are called with `params=None`. The pool builder is untouched.
- **Why.** Verified live: `blobs=true` works only on the per-repo detail endpoint, not the list endpoint, so bulk sizes would need one request per repo, the per-row Hub traffic repeatedly refused. Passing `params` would let `fit._weight_bytes` prefer params x bpp for a recognised quant, reconstructing the guess the gate refuses (same reason `api_hub_size` passes `params=None`).

## D1250: Quant bytes-per-param table gains real llama.cpp GGUF suffixes (2026-09-11)
- **Decision.** `fit.QUANT_BYTES_PER_PARAM` adds real bytes/param (from llama.cpp's published size tables, including block-scale overhead) for Q4_K_S, Q5_K_S, Q6_K_L, Q8_K_XL, the IQ family, legacy Q4_1/Q5_0/Q5_1 and FP8; patterns are ordered most-specific-first. Display labels like "OptiQ 4-bit"/"Ternary 2-bit"/"int8 (torchao)" (D522) still resolve to None. This does not reopen D1249's GGUF-fit gate.
- **Why.** These tokens fell to the 0.58 "4-bit-ish" default, wrong for 8- or 6-bit quants; ordering stops a longer suffix being shadowed by a shorter substring. Display labels have no evidence-backed figure. A wider table still cannot turn a guessed params x bpp into a safe per-file verdict.

## D1251: `formats.gguf_candidate_files` drives GGUF variant counting (2026-09-11)
- **Decision.** Variant counts use `gguf_candidate_files`: root-level, non-auxiliary GGUF files with each shard set collapsed to its first part, reusing `GGUF_SPLIT_RE`/`GGUF_AUXILIARY_RE`. Unlike `pick_gguf_file`, a shard set counts once instead of vanishing.
- **Why.** The old ad-hoc mmproj/vision exclusion was narrower than `pick_gguf_file`'s auxiliary regex (draft/projector files inflated counts), and a 5-part quant counted as five variants. Reusing the regexes keeps the two filters from diverging; a shard set is a real distinct variant for counting even though it is not a servable single file.

## D1252: Rows expose a GGUF `variants` list (`variantCount` renamed); drawer variant list is read-only (2026-09-11)
- **Decision.** The int `variants` field becomes `variantCount`; a new `variants` array (`[{file, quant}]`, GGUF rows only) lists the candidate files, and `_local_state` gains `file` naming the single on-disk GGUF (null when ambiguous). `HitDrawer` marks the "(default)" and "(on disk)" entries. Per-variant download is out of scope.
- **Why.** Nothing in the load path could override which GGUF file gets fetched (`pick_gguf_file` always re-derives it); adding that touches supervisor/llama_text/worker_base, beyond this round. Refused to fake a picker that would silently download the wrong file.

## D1255: `fit.verdict` reports the exact pool judged; breakdown prefers the row's own pool (2026-09-11)
- **Decision.** `fit.verdict()` returns `poolBytes`/`poolName` (VRAM, VRAM+RAM offload, or RAM); `_score_breakdown`'s `poolGb` prefers the row's own `fit["poolBytes"]` and falls back to the request-wide budget only when a row has no verdict.
- **Why.** `available_budget_bytes()` always reports the combined VRAM+RAM figure, so the tooltip disagreed with the verdict whenever a discrete GPU was present and the row fit in VRAM alone.

## D1256: Uncached GGUF rows are sized from params x recognised quant bytes/param (2026-09-11)
Amends D1249.
- **Decision.** With no cached real size, a GGUF row whose quant token `fit._quant_key` recognises and whose params are known is sized as params x `fit.quant_bytes_per_param` (verdict still called with `params=None`). New row field `sizeSource`: `"cached"` | `"estimated"` | null. Unrecognised tokens stay unjudgeable.
- **Why.** D1249's refusal predated D1250's real bytes/param figures; a recognised token times a real param count is not the default guess the gate existed to refuse.

## D1254: Catalog publisher facet ignores the publisher filter, matching D853 (2026-09-11)
- **Decision.** `_catalog_search` computes the publisher facet over the pool slice without the publisher condition (query and capability still applied), via a second `query_pool` call.
- **Why.** Picking a publisher collapsed the dropdown to that one entry with no way back. A second local DuckDB scan costs no Hub round trip, so D853's cache-key trick is unnecessary here.

## D1257: Any rate limit during a fresh pool build means no pool is written (2026-09-11)
- **Decision.** A 429 anywhere in `_build_capability_pool_inner` only persists the backoff via `set_blocked_until` and returns; the next unblocked trigger restarts from page 1. The delta refresh still writes on a mid-delta 429.
- **Why.** A partial pool written after earlier pairs succeeded reads as existing forever, so `ensure_build_started` never retried and the catalog stayed truncated. Re-spending requests is accepted over serving a silently truncated catalog. The delta has the full existing pool in hand, so writing only widens it; a rebuild's 429 leaves any prior good pool untouched.

## D1258: Pool builds page the formats of every available runner; a narrower stored set triggers rebuild (2026-09-11)
- **Decision.** `_formats_for_capability` unions `hub_filter_tags` across all `available_runners(capability)`, not just the preferred one. The manifest records `formats`; `ensure_build_started` rebuilds when the stored set is a strict subset of the current one. Equal, superset, or absent `formats` is not stale.
- **Why.** Only the active runner's formats were paged, so repos servable by a second installed runner (e.g. GGUF beside an active mlx-text, D412) never entered the pool though live search showed them. Absent `formats` is never stale to avoid mass-rebuilding pre-existing pools.

## D1259: Per-variant GGUF download via an optional validated `file` (2026-09-11)
- **Decision.** `POST /api/ai/runtime/download` accepts an optional `file`, rejected with 400 unless it is `.gguf`, has no path separator or `..`, and is in `gguf_candidate_files` for the repo. It threads through `supervisor.load` -> `--file` subprocess flag (added only when given) -> `worker_base.serve` (passed only if the runner's `download` accepts it) -> `llama_text.download`, overriding the default pick. The drawer gets per-variant Download buttons. Siblings come from one `list_repo_files` call, not a cache.
- **Why.** Wire requests and argv stay byte-identical when `file` is absent. No siblings cache: the path runs only on an explicit override, `hub_metadata` harvests config not file listings, and the live search cache has no repo-id key, so a parallel cache would add plumbing for no accuracy gain.

## D1260: Hub siblings lookup honours token and endpoint; CSS uses real tokens only (2026-09-11)
- **Decision.** `_repo_gguf_siblings` passes the user's token and `hub_endpoint()` like every other Hub call and logs failures at WARNING with the repo id. `.pool-build-banner` uses the existing `--bg-alt`/`--border` tokens.
- **Why.** The bare call was anonymous and ignored `HF_ENDPOINT` mirrors, and failures were swallowed silently. The CSS referenced undefined variables, so their literal colour fallbacks always won, breaking the no-colour-literals theme rule.

## D1261: Catalog path also calls `ensure_build_started` so stale-format rebuilds can fire (2026-09-11)
- **Decision.** `api_ai_hub_search` calls `ensure_build_started(capability)` before `_catalog_search` when a pool exists; the stale pool keeps answering this request while the wider rebuild runs in the background.
- **Why.** The only caller of `_formats_are_stale` sat on the live path after the catalog early return, so D1258's rebuild was unreachable for an existing pool. The call is a no-op unless the pool is missing, blocked or stale.

## D1262: Shard parts are never offered or accepted for per-variant download (2026-09-11)
- **Decision.** New `formats.gguf_file_is_downloadable(name)` (not a split-shard name) is the one test used by the row's `variants[].downloadable`, by `_validate_download_file` (400 after the candidate check), and by the drawer, which shows "multi-part, not supported" instead of a button.
- **Why.** `gguf_candidate_files` collapses a shard set to part 1 for counting, but fetching part 1 alone yields an unusable file; `pick_gguf_file` already refuses shards.

## D1263: An explicit `file` in `llama_text.download` skips default file resolution entirely (2026-09-11)
- **Decision.** When `file` is given, `download` skips `_resolve_model_id`/`pick_gguf_file` and builds the recipe from (repo, file); the no-`file` path is unchanged.
- **Why.** Resolution raises for repos with no single unambiguous default (e.g. all-sharded), exactly the case an override exists to rescue; applying the override after resolution meant it never could.

## D1265: Missing `variants[].downloadable` means downloadable (2026-09-11)
- **Decision.** `downloadable` is optional in `HubModel`; the drawer uses `variantIsDownloadable(v)` = `v.downloadable !== false`.
- **Why.** Cached search responses predating D1262 lack the field, and bare truthiness hid every variant's Download button, not just sharded ones.

## D1264: One shared `formats.gguf_repo_for` maps curated GGUF keys to repos (2026-09-11)
- **Decision.** `gguf_repo_for(model_id)` (curated key -> its repo, else pass-through) is used by both download validation (`_repo_gguf_siblings`) and `llama_text.download`.
- **Why.** Curated keys are bare `.gguf` filenames, not repo ids, so validation always 400'd before download ran; one helper keeps the two sites from drifting.

## D1266: First-run pool build shows an animated indeterminate card with a one-time success beat (2026-09-11)
- **Decision.** While `poolState === "building"` the Hub pane shows a card naming the capability, explaining live results are shown meanwhile, with an indeterminate sweep and page count. A pure `nextPoolPhase` machine (hidden -> building -> done) reaches "done" only from building -> ready; the "Catalog ready" card holds ~2.5s then collapses. Blocked state is a static amber card. All motion sits behind `prefers-reduced-motion: no-preference`.
- **Why.** The total page count is unknown up front (~24 for text generation, 1-3 for small capabilities), so a percentage bar would lie. A pane that opens on an already-ready pool watched nothing finish, so it gets no celebration; blocked shows no shimmer because nothing is progressing.

## D1267: MATCH tooltip cut to two short lines; one helper rounds the score everywhere (2026-09-11)
Amends D1246.
- **Decision.** `matchRowTip` becomes "Match N · lost most on X[, then Y]" (top two loss axes, fit/onDisk excluded, "full marks" if none) plus a fit-verdict line ("Fits easily · a of b GB", etc.). Row cell and tooltip both use `matchScoreInt`. Per-axis raw details are dropped.
- **Why.** Cell and tooltip could round the same score differently (84.5 as 85 vs 84). Raw details were dropped rather than relocated because the drawer has no slot for them and the task said not to invent one.

## D1268: `best` sort ranks by fit tier before composite score (2026-09-11)
- **Decision.** Under `sort=best`, both catalog and live paths sort by `(_fit_tier, -score)` with tiers easy < tight < unknown < no; the composite only breaks ties within a tier. The `fit` sort is unchanged. The `.match` span gains an `aria-label` with the tooltip text.
- **Why.** The legend says "memory fit first", but D780's composite weights fit at only 0.35, so tight-fit rows interleaved with easy-fit ones. The reported duplicate tooltip could not be reproduced; the aria-label is an accessibility completion.

## D1269: Sort-key closures get distinct names (pyright, no behaviour change) (2026-09-11)
- **Decision.** The three `_rank_key` branch closures are renamed `_rank_key_best`/`_rank_key_fit`/`_rank_key_default` and assigned to one `_rank_key` variable at both sites.
- **Why.** Redefining one name per branch was legal at runtime but flagged by pyright as obscured declarations.

## D1270: MATCH popover uses `data-match-tip`, not the global `data-tip` (2026-09-11)
- **Decision.** The MATCH cell's attribute and its CSS selectors use `data-match-tip`; `schedule.css`'s unscoped `[data-tip]` rule is left alone.
- **Why.** That global rule, built for the schedule ring, also fired on the MATCH span, producing the duplicate row-wide tooltip D1268 could not reproduce. Renaming keeps the fix inside ai_models and cannot regress the schedule ring's tooltips.

## D1271: Hub row stats use inline SVG icons with caller-supplied aria-labels (2026-09-11)
- **Decision.** The download/likes/age glyphs become matched lucide-style SVG icons (`HitStatIcons.tsx`) using `currentColor`; call sites pass their own `aria-label` ("downloads"/"likes"/"updated").
- **Why.** The glyph characters carried no semantics; the surrounding `title` and aria-label do, so the icon must not hardcode one.

## D1272: First Hub search shows the approved staged wait block with honest stages and Cancel (2026-09-11)
Amended by D1273.
- **Decision.** A first search shows the user-approved "v2 staged status" block (stage line, indeterminate sweep, Hub · Size · Rank steps). Stage 0 holds until the response really arrives (no fake timer); Size and Rank then play ~250ms each; if the response lands within 400ms the block is skipped (`shouldSkipHubWait`). After 12s a slow line with a live counter and Cancel appears; Cancel aborts the fetch and returns to idle with no error. Re-searches keep dimmed stale rows with "Re-ranking…". Reduced motion disables the animations.
- **Why.** Progress must not be faked, and a fast Hub must never flash UI. Copy and thresholds are pure `hubTableView` functions; only timers live in the component, following D1266's pattern.

## D1273: Wait block says "local catalog" when the pool is ready; remembered per capability (2026-09-11)
Amends D1272.
Amended by D1300.
- **Decision.** The animated ellipsis is removed. When the pool is ready, stage 0 reads "Searching the local catalog", the step is "Catalog", and the slow line "Still ranking"; building/blocked keep Hub copy. The last seen `poolState` per capability is persisted in localStorage (`hubPoolState:<capability>`, try/catch) and used only until this mount's own response. `.tp-nav` drops `align-self: start` so its divider runs full height.
- **Why.** A ready pool makes zero Hub requests, so "Asking {host}" and "The Hub is slow" lied; this mount's `poolState` is unknown in exactly the window the block covers. Storage failure degrades to the Hub copy. The user called out the ellipsis. The short divider made the wait block look detached; `.tp` is bounded, so stretching is safe.

## D1274: Hub search flags rows no available runner can open, never drops them (2026-09-11)
- **Decision.** New `hub_loadable.py` (kept out of stdlib-only `formats.py`) gives each runner an admission kind: `allowlist` (mflux-image: FLUX.2 Klein variants only), `model_types` (mlx-text: introspected from the installed `mlx_vlm` `models/` package), or `any` (never flagged). Rows get `loadable`/`loadableReason`; filtering, ranking and hidden counts are untouched. An unknown runner type set or unknown row `model_type` resolves to loadable.
- **Why.** Scope correction: rows are annotated, not removed. An unknown set must never read as "supports nothing".

## D1275: Unloadable rows show a "Won't run here" chip; Download is de-emphasised, not disabled (2026-09-11)
- **Decision.** Rows with `loadable === false` show "Won't run here · {reason}" (`loadableChipText`), including rows already on disk; the Download button is muted but still clickable. The pane subtitle no longer claims to list only models this Mac can run.
- **Why.** A user may still want the download, e.g. to open it with a different runner later. The old subtitle became false once unloadable rows were shown instead of hidden.

## D1276: Pool rows carry `modelType`; manifest `schemaVersion` forces a one-time rebuild (2026-09-11)
- **Decision.** Pool rows add `modelType` from `config.model_type` (already in `_EXPAND`, zero new Hub requests). `write_pool` always stamps `schemaVersion` (`ROW_SCHEMA_VERSION`), and `_schema_is_stale` treats absent or lower as stale, so every existing pool rebuilds once.
- **Why.** Opposite polarity to D1258's `formats` (absent = never stale, to avoid mass rebuilds) because this is the first time `schemaVersion` is written: absent unambiguously means built before the column existed.

## D1277: Rows carry a file-derived `fileFormat`; format token combines library and file tokens (2026-09-11)
- **Decision.** `_file_format` picks the first sibling extension in fixed priority (safetensors, gguf, npz, onnx, bin). `formatToken()` shows "MLX · Safetensors" when library and file tokens differ, one token when they match case-insensitively or only one exists.
- **Why.** A coincidental `.bin` sibling must not mask safetensors, and "GGUF · GGUF" must never appear.

## D1278: mflux non-Klein chip reason distinguishes Diffusers-runnable repos (2026-09-11)
Superseded by D1288.
- **Decision.** For mflux's allowlist misses, `admission()` returns "switch to Diffusers to run this" when the repo ships `model_index.json`, else "no engine here loads this" (read from siblings, no extra request). Pool rows gain `hasDiffusersIndex`; `ROW_SCHEMA_VERSION` 2 -> 3 forces a rebuild.
- **Why.** "mflux only loads FLUX.2 Klein" on every non-Klein image repo was misleading for repos this machine could run under another engine.

## D1279: Scored catalog pool cached in memory; query/publisher narrowing done in Python (2026-09-11)
Amended by D1284.
- **Decision.** `_SCORED_POOL_CACHE` holds the fully scored pool per capability, keyed on catalog dir, capability, pool generation, schemaVersion, active runner, hardware fingerprint and on-disk dirs; a hit returns a fresh list. Query and publisher narrowing are plain substring/prefix filters over the cached list. Persisting scores across restarts was not done.
- **Why.** The key covers every fact `_model_row` depends on; the dir stops two catalogs colliding; copying stops concurrent requests reordering each other. Pushing more filters into SQL would duplicate `_model_row`'s classification and risk ranking semantics; Python filters have no LIKE wildcards to escape. Measured (100k rows): 1.40-1.50s cold, 0.82-0.90s warm, and the warm cost is sort/facet work, so a score sidecar is the wrong fix. The next step (known gap) is caching the sorted and faceted result.

## D870: `.fused` app file is an opaque binary container, not a zip; write v2 only, read v1 (2026-09-11)
- **Decision.** `appfile_container.py` defines magic `FUSEDAPP`, u16 version, deflated JSON index, per-file deflate streams with offsets relative to the data section. `export_app_file` writes only v2; v1 zips stay readable (callers branch on magic, same manifest shape). `read_index` validates the whole index (size bounds, safe unique paths, caps, offsets) before any byte lands, and extract checks each body's length and sha256. Extension, UTI, routes and MIME are unchanged.
- **Why.** Gmail flagged exported files: scanners sniff bytes, saw `PK`, and judged an archive with `.html`/`.py` script-shaped, so D385's renamed zip was never a disguise. Owner chose this ("option B long term") over hiding names inside a zip; an unknown binary is not an archive to scanners. Accepted cost: a second hardened extractor, which D386 avoided. Rejected: encrypted zip (blocked as a category), a prefix before `PK` (tolerated), base64-in-JSON (+33%, HTML in clear). v1 stays readable because D396 lists existing files. Gmail passing v2 is unverified.

## D1280: DECISIONS.md merge conflicts resolved by keeping both sides' rows, no renumbering (2026-09-11)
- **Decision.** When merging main, conflicting `DECISIONS.md` rows from both sides were concatenated, keeping every row; renumbering was unnecessary because the D-number ranges did not overlap.
- **Why.** Discarding either side would lose recorded decisions; duplicate-ID checks stayed at the existing baseline.

## D1281: Pool `has_diffusers_index` uses the shared `formats.DIFFUSERS_INDEX` constant (2026-09-11)
- **Decision.** `hub_catalog.py` imports `formats` and uses `DIFFUSERS_INDEX` instead of the literal `"model_index.json"`.
- **Why.** Its query-time twin already used the constant; a duplicated literal risked silent drift.

## D1282: Keep `_catalog_ilike_escape` though currently uncalled; correct its comment (2026-09-11)
- **Decision.** The function and its test stay; the comment claiming a live-path caller is corrected.
- **Why.** No caller remains after D1279, but the escaping is correct and is the primitive any future SQL ILIKE clause in the module would need.

## D1283: `admission()` drops unused `runner_short`; docs cite current chip reasons (2026-09-11)
- **Decision.** The unused `runner_short` parameter is removed from `hub_loadable.admission` and its callers; docstrings and frontend comments cite the two post-D1278 reasons.
- **Why.** Pyright flagged the unused parameter, and comments still cited the retired "mflux only loads FLUX.2 Klein" text.

## D1284: Scored-pool cache returns fresh local state and copies, and widens its key (2026-09-11)
Amends D1279.
- **Decision.** Every returned row recomputes `local` via `_refresh_row_local_state` and is a shallow copy, never the cached dict. The cache key also folds in a footprint-store fingerprint, `available_runners` codes, and the manifest's `updated`/`rows`. No eviction policy is added.
- **Why.** The dirs set misses partial -> downloaded transitions; later `matchScore` writes outside the lock would otherwise mutate rows shared across concurrent requests; measured peaks change scores; a second installed runner changes D779's GGUF fallback without changing the active runner; `delete_catalog` restarts generation at 1, so generation alone could collide. The cache is already bounded to one entry per registry capability.

## D1285: Footprint fingerprint is a sorted tuple; row id type-guarded (pyright, no behaviour change) (2026-09-11)
- **Decision.** `_footprint_fingerprint` returns `tuple(sorted(...))` instead of a frozenset, and `_refresh_row_local_state` checks `isinstance(row_id, str)` before the dirs lookup.
- **Why.** Fixes two pyright errors; sorting preserves the order-insensitivity the frozenset provided, and keys are unique so sorting never needs to compare `observedAt`.

## D1286: Keep refreshing local state and copying every scored-pool row; measured cost accepted (2026-09-11)
- **Decision.** No code change. The per-row refresh and copy stay on every return, including cache hits; "only refresh rows in `dirs`" was rejected.
- **Why.** Measured at 241k rows: the refresh plus copy costs ~10-25% of a warm request (warm ~2.5-2.7s, cold ~4.2-4.4s), mostly from allocating the copies, which D1284's cross-request-mutation fix requires. Rows not in `dirs` already take a free early return, and `dirs` is in the cache key, so the suggested filter saves nothing. Scoring and `_pull_in_family_members` dominate; caching the sorted and faceted result (D1279's gap) is the real next fix.

## D1287: Pure `hub_architecture.resolve` names a repo's architecture, engine and shipped status (2026-09-13)
Amended by D1290.
- **Decision.** `resolve(raw)` reads only the stored row (no I/O, no `hub_models` import). Name signals in order: `diffusers:<Pipeline>` tag, `config.diffusers._class_name`, `config.architectures[0]`, `config.model_type`, bare `library_name`. Engine: LTX split layout, then `.gguf`, then Diffusers manifests (including `modular_model_index.json`), then ONNX, MLX, sentence-transformers. `shipped` comes from one `_ENGINE_RUNNER_CODES` table, memoized per engine. The LTX layout predicates move into `formats.py`.
- **Why.** A Diffusers modular pipeline (MiniMax H3) fell through to "any", was offered to ltx-video, and crashed mid-download with a traceback instead of a chip. A mapping table, never per-architecture hardcoding; shared predicates keep the worker's download check and search-time admission from drifting.

## D1288: Admission checks every available runner; reasons name the architecture (2026-09-13)
Supersedes D1278.
Amended by D1293.
- **Decision.** A row is flagged only when every runner in `available_runners(capability)` refuses. ltx-video gets a `file_layout` kind (LTX split layout plus distilled transformer). Reasons come from `resolve`: "needs {engine} ({name})", "needs {engine} — not supported yet", "no engine loads {name} yet", or "no engine here loads this". mlx-vlm's own sentence is kept only when mlx-text is the sole available runner. Every row carries `architecture`/`engine`; no schema bump since both derive from `raw` at request time.
- **Why.** Owner: "let's also not show warning on model loadable by other engine"; the preferred runner answers the wrong question. Using one runner's wording when several refuse would mislead. The coordinator asked to always show the architecture in the info card.

## D1289: Failed downloads show the runner's sentence, not a traceback (2026-09-13)
- **Decision.** `worker_base.serve`'s download-only except branch writes a NUL-wrapped `JOB_ERROR_MARKER` before the clean final line; `supervisor._fetch_only` uses `_download_failure_text`, taking text after the last marker and falling back to the whole tail if absent. `_tail`, `_failure_text`'s pass-through, and `_spawn`'s resident path are untouched; the full traceback still reaches the log.
- **Why.** `_failure_text` passes `SupervisorError` text through as already user-facing, so the whole log tail, traceback included, reached the job row. No real traceback contains the marker. The fallback covers workers killed by signals or crashing on import, and the resident path legitimately wants the raw tail.

## D1290: Diffusers signals beat a stray `.gguf` sibling in engine resolution (2026-09-13)
Amends D1287.
- **Decision.** `_resolve_engine` checks `.gguf` siblings only when there is no Diffusers manifest and `library_name` is not "diffusers".
- **Why.** A Diffusers repo shipping a convenience GGUF misclassified as llama.cpp, against D1287's intent.

## D1291: `shipped` is judged per capability, not just per engine (2026-09-13)
- **Decision.** `_is_shipped` and its memo key take `capability` as well as engine; `_model_row` calls `resolve(raw, capability=capability)`.
- **Why.** A text-to-video Diffusers repo got the image runners' verdict, giving misleading "needs Diffusers" advice.

## D1292: No "Diffusers (diffusers)" stutter when the name is only the library (2026-09-13)
- **Decision.** `Architecture.name_is_bare_library` marks names taken only from `library_name`; the reason then omits the `(name)` parenthetical and the drawer omits the `· {engine}` suffix (`architectureNameIsLibrary` row field). Rows with a real name signal are unaffected.
- **Why.** Repeating the same word twice added no information.

## D1293: Rows the active runner refuses but another runner admits get a "Runs on {engine}" chip (2026-09-13)
Amends D1288.
- **Decision.** D1288's widened rule stays. `admission()` returns `(loadable, reason, runs_on)` with optional `active_runner_code`; when the active runner refuses but another available one admits, the row gets `runsOnEngine` (that runner's `family_label`), shown as a quiet info chip only when there is no warning chip, with a tooltip that downloading switches the active engine. Ranking, sorting and facets are untouched; no schema bump.
- **Why.** `supervisor.load(weights_only=True)` always uses the active runner, so such rows looked fully loadable until load time. Per explicit direction, add a third state rather than narrow admission.

## D1294: `JOB_ERROR_MARKER` lives in side-effect-free `job_marker.py`; supervisor never imports `worker_base` (2026-09-13)
- **Decision.** New `fused_render/ai/runners/job_marker.py` holds only the constant, with no imports; `worker_base` and `supervisor` both import it. It is the one narrow, documented exception to `worker_base`'s stdlib-only rule.
- **Why.** Importing `worker_base` starts a permanent daemon thread at module scope; a thread alive in the supervisor, which forks children, is the fork-after-thread SIGSEGV risk this repo has hit before.

## D1295: Download-failure marker line drops the class name for RuntimeError (2026-09-13)
- **Decision.** The marker line is bare `str(e)` for `RuntimeError` and subclasses, and keeps the `ClassName: message` prefix for every other exception.
- **Why.** A runner's own `RuntimeError` is a deliberately written sentence and the prefix is noise; for others, e.g. `KeyError`, the bare `str()` is unreadable alone.

## D1296: `available_runners` codes memoized per request across `_model_row` calls (2026-09-13)
- **Decision.** `_model_row` takes an optional caller-owned `runner_codes_cache` keyed by capability; all production call sites create one per request or pool build. Omitting it keeps per-row behaviour. The cross-request cache key is untouched.
- **Why.** `available_runners` does a file check and uncached platform probes per runner per call, and ran once per row across hundreds of rows; the comment claiming no per-row cost was false.

## D1297: `_params` trusts the Hub's `safetensors.parameters` counts as published (2026-09-13)
Reverts D777.
- **Decision.** `_params(safetensors)` sums the per-dtype counts with no packing-ratio expansion for packed dtypes, even when config declares a bit width; the `config` parameter is dropped. `hub_cache._safetensors_params`, which reads local file headers, keeps its expansion.
- **Why.** Voxtral-Mini-3B 5-bit showed as 24.9B (~5.3x its real 4.665B). Seven live repos across MLX/GPTQ/AWQ showed raw counts already equal real parameter counts; D777 would turn Qwen3-30B-A3B-4bit into ~187B. Rejected a conditional/hybrid expansion: no evidence any repo needs it, and it would be the guessing rejected in D775/D777/D799. Local headers genuinely store packed words.

## D1299: Recover architecture name from `base_model:` tag; reason leads with it; chips wrap (2026-09-13)
- **Decision.** `_resolve_name` adds a signal between `config.model_type` and the bare-library fallback: the `base_model:` tag's repo id, last segment, via `parse_base_model_tag` (moved from `hub_models`, where `_base_model` is now an alias). When the engine is not shipped and a real name exists, the reason reads "{name} not supported yet"; the bare-library case keeps "needs {engine} — not supported yet"; the shipped branch is unchanged. Warn/info chips wrap instead of ellipsis-truncating.
- **Why.** Video rows nearly all read "needs Diffusers — not supported yet", implying Diffusers does video (it is image-only); the user asked for the architecture name. Bulk `expand[]=config` returns `{}` for most republishes, so names fell to the engine. The `base_model:` tag is purpose-built and already shown as "from X"; the alias prevents drift. Truncation hid "not supported yet".

## D1300: Hide match legend and "Searching…" during a first search; centre the wait block (2026-09-13)
Amends D1273.
- **Decision.** During a first Hub search the `.sorthint` match-score legend is hidden, the wait block is centred in the free space below the filter row (a flex `.hub-wait-region`, reversing D1273's fixed 40px top anchor), and `SearchControls`' "Searching…" label is suppressed at the `HubSearchScreen` call site (`loading && models === null && waitPhase === "hidden"`), not inside `SearchControls`.
- **Why.** User: "can we remove the searching... and the para after it while building stuff? the loading animation should be in the centter of the whitespace." The legend explained a score column with no rows yet, and "Searching…" duplicated the wait block. D1273 anchored the block only because centring looked detached from the legend, which is now gone. Suppressing at the call site leaves `SearchControls`' source-pinned ternary untouched.

## D1298: Packed-dtype weights sized at the config-declared bit width when known (2026-09-13)
- **Decision.** `_estimated_bytes` takes an optional `config`; when `_config_quantization_bits` gives a bit width, packed-dtype counts (trusted as published, D1297) are sized at that width and returned as an estimate (`sizeSource: "estimated"`). With no declared width, D799's dominance-refusal guard still runs unchanged.
- **Why.** Sizing at the container width (U32 = 32 bits) made D799 refuse nearly every MLX/GPTQ/AWQ repo, so quantized rows got no size. Live checks put the estimate within ~6-11% of real `usedStorage` (Voxtral 3.80 vs 4.07 GB). Rejected: a new `sizeSource` value (same meaning and rendering as `"estimated"`); always refusing (the bug); fetching `usedStorage` (no new Hub requests, and the bulk list endpoint 400s on it).

## D871: LAN mDNS advertise/unadvertise never strand a Zeroconf instance (2026-09-13)
- **Decision.** `lan.py`'s `_advertise` closes a half-built `Zeroconf()` on any failure; `_unadvertise` unregisters each service in its own try and always closes in a `finally`, logging instead of swallowing. A failed advertise still records `_ips` (reverted by D872), and its warning logs once per failure streak.
- **Why.** After sleep/wake, a raising `register_service` leaked a Zeroconf (thread, asyncio loop, ~3 UDP sockets), and because `_ips` only updated on success, every `status()` poll re-advertised and re-leaked: 1300+ threads and a GIL convoy over 20 hours. `_unadvertise`'s bare try skipped `close()` when unregister raised.

## D873: Re-announce branch itself is gated on the backoff; warning dedupe ignores digits (2026-09-13)
- **Decision.** `_watch()` and `status()` add `and self._advertise_due()` to the address-changed branch, gating its log line and `_reannounce` call. `_warn_once` compares messages with digit runs stripped but logs the original. The dead-http-thread self-heal branch stays ungated.
- **Why.** During a failure streak `_ips == []`, so the branch fired every 5s tick, spamming logs and retaking the lock. The incident's message embeds a fresh fd number each retry, so exact-text dedupe never matched. A type-only key was rejected because different messages of the same type must still log. Gating self-heal risks never restarting a dead listener, and that bypass is already self-limiting.

## D874: Typed-path walk consults `MountGuard` before stat-ing each segment (2026-09-13)
Amended by D878.
- **Decision.** `_walk_from`/`resolve_query` take an optional `guard: MountGuard` (imported directly) and treat a blocked candidate as "not a directory" before calling `os.path.isdir`; `guard=None` keeps old behaviour.
- **Why.** `/api/index/rank` holds one of two lane permits across a thread that can park forever on an uninterruptible syscall (most plausibly `isdir` on the user's raw typed path under a wedged mount), losing the permit until restart. Direct import has no cycle and keeps the type in signatures; a threaded callable was unnecessary.

## D875: Tighten elapsed bounds only for fake-driven tests, never for real-scan tests (2026-09-13)
- **Decision.** Lane tests driving fake workers with no real I/O tighten `elapsed < 2.0` to `< 0.5`; the real concurrent-scan test stays at 2.0s.
- **Why.** Real disk/process timing is machine-dependent and unrelated to the wedge bug; the spec warns "do not tighten a bound you then have to fight."

## D876: Parquet schema lookups cached per (cfg.dir, generation, files|dirs) (2026-09-13)
- **Decision.** `_cached_src_cols` wraps the DESCRIBE in `_src_cols`, keyed on `(cfg.dir, generation, "files"|"dirs")`, bounded to 16 entries with oldest-first eviction, used at all three call sites. A schema change must come with a new generation; tests that rewrite parquet in place must clear the cache.
- **Why.** Each keystroke paid a fresh ~8ms DESCRIBE though a generation's schema is uniform. Keying on the src SQL string would almost never hit, since the pruned partition set changes per root/prefix. A real LRU is unneeded complexity.

## D877: Index reads run on a dedicated pool with bounded-wait abandonment (2026-09-13)
Amended by D879.
Amended by D880.
- **Decision.** Index stats/search/rank use `_INDEX_READ_POOL` (6 workers, deliberately more than the lane width of 2), never `set_default_executor`; exhaustion is a fast 503 checked before submission. Rank awaits `wait_for(shield(fut), ABANDON_S)`; on timeout it cancels the token cooperatively, keeps the future in `_abandoned_reads` with a self-removing callback, and answers 503. `_rank_reason`'s mount check runs inside one `_rank_worker` unit off the event loop. Logs split `lane_wait_ms`/`worker_ms`/`total_ms`, WARNING over 750ms.
- **Why.** A thread parked forever must not cost unrelated `to_thread` callers a slot, and spare workers keep the lane usable. `shield` is load-bearing: cancelling the wrapper cannot kill the thread and would re-block on it. The mount check can block under a wedged mount and ran on the loop. Split timing tells a wedged lane from a slow query. Rejected adding guard parameters to `_rank_body`/`_rank_reason` (breaks test fakes).

## D878: Walk uses `MountGuard.blocks()` (no syscall); mount reason via `blocked_out` side channel (2026-09-13)
Amends D874.
- **Decision.** `_walk_from` uses `guard.blocks()`, a pure string compare, never `blocks_root()`. The blocked candidate reaches `_rank_reason` through `resolve_query(..., blocked_out=[])`, checked first (free) to answer `reason: "mount"` before the existing `blocks_root(root)` fallback; it is popped before the wire.
- **Why.** `blocks_root` pays `os.path.realpath` on every miss, the very blocking syscall this path must avoid, per segment per keystroke, and it can itself wedge. Arbitrary system mounts cannot be detected without a syscall; the bounded wait is the backstop. Stopping one segment short lost the `"mount"` reason the frontend's live-walk fallback depends on. Changing `resolve_query`'s return shape was rejected (23 strict-equality tests, one caller needs it).

## D879: Stats and search share rank's bounded-read path; abandoned exceptions retrieved (2026-09-13)
Amends D877.
- **Decision.** Stats, search and rank all go through one `_bounded_index_read` (exhaustion check, bounded wait, abandon). `_reap_abandoned` calls `fut.exception()` before discarding. `lane_wait_ms` starts right before acquiring the lane semaphore. Wedge tests release and drain their parked thread inside their own event loop.
- **Why.** Stats/search used the same pool and lane with no bound, so the same wedged-mount scenario could starve rank. Holding a reference does not retrieve the exception; only `.exception()` stops "exception was never retrieved" logs. Config load and watcher setup inflated the wait figure. Done-callbacks are scheduled on that loop and never fire after it closes, and a parked thread poisons later tests in the worker.

## D880: `ABANDON_S` raised from 5s to 15s (2026-09-13)
Amends D877.
- **Decision.** The index-read abandon timeout is 15.0s.
- **Why.** 5s gave only ~2.3x headroom over the measured ~2.2s cold first read (164k-entry home), so a slow-but-correct read on a bigger corpus or slower disk could get a spurious 503. The lane and pool release when the wait fires either way, so only the slow caller waits longer. Rejected: client-side graceful degradation (frontend off-limits, doesn't fix the cause) and an adaptive timeout (more machinery; revisit if a corpus threatens 15s).

## D881: `delete_store` evicts that store's schema-cache entries (2026-09-13)
- **Decision.** `store.delete_store` calls `query.forget_src_cols_for(cfg_dir)` (deferred import to avoid a cycle), even when nothing was on disk. The in-place overwrite of `dirs.parquet` is documented as benign rather than fixed.
- **Why.** Deleting a store resets generation to 1, so a stale entry could silently shadow a rebuilt store's schema; the fix is cheap. The cache holds a column set, and compaction never changes `dirs.parquet`'s schema. Rejected per-generation dirs snapshots: extra I/O every compaction for an inert hazard; revisit if schemas start varying by generation.

## D882: Exhaustion tests assert the short-circuit directly; test HOME shim handles all `~` forms (2026-09-13)
- **Decision.** Pool-exhaustion tests make `_submit_index_read` fail if called, keeping only a loose `< 3.0s` wall-clock sanity bound. `_point_home_at` expands every `~`-prefixed path itself and also sets `USERPROFILE`. No production code changed.
- **Why.** The 0.3s bound measured CI runner load, not the property; a looser bound alone is still a guess that can hide regressions (D875's lesson). The Windows-only failure was the test shim: `ntpath.expanduser` ignores `HOME`, so the guard never included the test's directory. `MountGuard` itself compares `abspath` on both sides and is correct. Weakening the assertion was rejected because it would hide a real regression.

## D883: Path-crumb clicks carry `?sel=` so going up selects the folder you came from (2026-09-13)
- **Decision.** Both `PathCrumbs` (`listing/path-crumbs.tsx`) click handlers pass `sel: cameFromSelParam(target, fsPath)`, like `Breadcrumb.tsx` and Mod+Up. `useListingSelection` is unchanged; no folder auto-select (FS-16/D278), and a `?sel=` naming a missing row selects nothing (D279).
- **Why.** `Listing` hard-remounts per folder (keyed on epoch and path), so the hook's lazy initializer already reseeds; a prior reseed-during-render fix could never run and was removed. In the default claimed-bar view `PathCrumbs` renders instead of `Breadcrumb.tsx`, and it never wrote `?sel=`. Tests must mount separate hook instances, the real remount shape.

## Rank-query walk and mount fallback check a cancel token (2026-09-15)
- **Decision.** `resolve_query`/`_walk_from` take an optional `CancelToken`, checked between path segments before each `os.path.isdir`; `_rank_worker` also checks it right before `_rank_reason`'s `blocks_root` realpath fallback. `run_startup_warm`'s own check is untouched (no request token there).
- **Why.** The walk had no cancellation check, so an abandoned request under a slow mount held a lane permit until `isdir` returned or `ABANDON_S` elapsed. This bounds the damage to one in-flight segment; it cannot speed up a syscall already running (no threads-within-threads, no signals, no `ABANDON_S` change).

## Rank burst test simulates real disconnects and keys behaviour on the query (2026-09-15)
- **Decision.** Client cancellation is simulated by patching `starlette.requests.Request.is_disconnected`, not `task.cancel()`. Wedge assignment is keyed on each request's `q`, not a shared call counter. Proof that cancellation reaches a worker uses a dedicated event-synchronised `cancel-proof` request, not `499 in statuses`.
- **Why.** Cancelling an httpx task over `ASGITransport` never reaches `request.is_disconnected()`, so it skips the real `cancellable()` path. Counter order depends on machine load and flaked under CPU pressure. Most 499s come from the pre-submission cancelled check, so they prove nothing about worker threads.

## Whitespace in a search query is a wildcard via one shared `expand_whitespace_query` (2026-09-15)
- **Decision.** `resolve_query` and `search_under` (the public `fused.fileIndex.search` bridge) both run the typed string through `expand_whitespace_query` (Python, mirrored in `home-search.ts`), not a naive space-to-`*` swap: whitespace runs become a wildcard, and the implied wrap applies only to the final `/` segment. A whitespace run bordering a user-typed `*` is dropped, never stacked into `**`.
- **Why.** A naive swap anchors both ends (`hello*world` misses `hello world.txt`), and wrapping every segment over-widens folder paths. One shared function makes both search boxes and the public bridge agree by construction; changing the bridge's grammar was deliberate. Stacking into `**` would silently cross folders the user never typed (`report *.pdf`), which the spec forbids; the "accepted edge case" framing was reversed in review.

## `/api/index/rank` always returns `pattern`, in both modes (2026-09-15)
- **Decision.** `_rank_body` fills `pattern` for substring and glob responses alike.
- **Why.** It costs nothing (`resolve_query` computes it) and lets `IndexRankResult.pattern` stay a required field.

## Glob highlighting leaves the separator before `**/` unmarked (2026-09-15)
- **Decision.** `globToHighlightRegex` stops a literal run's capture before the `/` of a following `**/` token, so `src/**/util.ts` marks `[src]`, not `[src/]`.
- **Why.** That slash is a path separator introducing the next token, and the spec's own example leaves it unmarked.

## Glob zero-match widening is offered only for queries with a literal `*` (2026-09-15)
- **Decision.** `broadenGlobOffer`'s `looksLikeGlob` gate is `query.includes("*")`; a brief widening to whitespace-only queries was reversed, and those get no offer.
- **Why.** Appending `*` to raw text gives the final segment a user-typed `*`, which suppresses the implied leading wildcard, so the "widened" pattern was a strict subset that also returned zero hits: actively misleading. Pure-whitespace queries are already at their broadest form.

## Slow-search browser warning echoes server timing (2026-09-16)
- **Decision.** `FilesHome.tsx` emits one `console.warn` single-string line when a rank request is slow, echoing the server's 1-decimal `timing` (total/lane-wait/worker) plus an "unaccounted/outside-handler" gap, all printed through `r1()`. Aborted, superseded and memo-hit requests never warn. A rejected request past the threshold warns with a `FAILED` line carrying the error text (`warnSlowSearchFailed`). Elapsed time uses `Date.now()` (known limitation).
- **Why.** One string makes a screenshot self-contained; the gap is labelled "unaccounted" because network or queueing are not measured. Client subtraction produces float noise. The 503 a wedged read returns is the scenario the feature exists for, so it must warn, visibly distinct from success. `performance.now()` was out of scope.

## D884: App identity is a `fused-app-id` meta tag in the entry page (2026-09-17)
- **Decision.** Identity is `<meta name="fused-app-id" content="<kebab-name>-<8 hex>">` in the entry page, validated by `ID_RE` on every read and never used in a path. `export_app_file` copies it into the index as `app_id`; `clone_target` prefers it over the slug. `app_id` is in a manifest only if the shipped entry has the tag. The unguarded GET export may write the tag. Amended 2026-09-25: minted at app creation before the first commit, fresh per copy, with export-time minting as fallback for older apps.
- **Why.** Owner wanted to tell updates from different apps; D397's slug collides and loses lineage on rename. Rejected: `.fused/appfile.json` (gitignored, rebuilt), a new manifest file, git root sha (clones have no repo; `local` monorepo shares one, D626). The entry page is committed, always shipped, and already carries markers. Export-time stamps sat uncommitted until unrelated commits swept them (one a 95 MB `add -A`). Known cost: copying a folder copies the id.

## D885: A cleanly installed self-update removes its Activity row; restart dialog probes immediately (2026-09-19)
Supersedes D741.
- **Decision.** On success the update job calls new `jobs.forget` (producer-only, may remove a RUNNING row, no HTTP route; the id is remembered so late ticks cannot recreate it, while a fresh running report reopens it). No success row exists. Running, error and cancelled rows are unchanged and keep `page="/preferences"`. `ServerStatusBanner` probes `/api/config` once on each transition into `installed`.
- **Why.** Clicking the success row loaded a lazy chunk after the installer had swapped the app on disk, so it 404'd to a blank page; the blocking restart dialog (D2) already says the same with the button. Without `page`, a cancelled-update notification would become transient. The probe supplies `installed_version` for the dialog title instead of waiting for the 5s poll.

## D886: Per-request `thinking` flag; both local text runners default thinking ON (2026-09-21)
- **Decision.** A tri-state `thinking` (unset/true/false) flows client -> wire -> worker as `enable_thinking`, translated only in `_local_relay`; unset passes no kwarg, so prompts stay byte-identical. Both MLX and llama.cpp runners default ON, reversing AI-11d. It is a D631 tunable (Apple/Claude warn, not 400). Bridges stay 1:1 (D470) with a drift guard on text keys.
- **Why.** S1-mini's MLX build needed `enable_thinking=False` with no way to ask, and the runners silently disagreed (MLX on by omission, GGUF hardcoded off). Owner chose ON for both, accepting that S1-mini GGUF needs explicit `false` and CPU machines get think tokens unless callers opt out. Rejected: the status quo (one setting meaning opposite things), unify OFF (no way to turn it on), and per-model catalog defaults (possible follow-up).

## D887: New `fused.ai.decide` verb backed by Laya as a local-tier runner (2026-09-22)
- **Decision.** `fused.ai.decide({state, questions})` runs Laya via the local runner `laya-mlx` under `DECISIONS = "text-classification"` (constant equals the Hub tag). `laya-mlx` claims only snapshots with `rl_agent_config.json` plus `encoder/`. `POST /api/ai/decide` is embed-shaped: closed envelope, a cold model returns 409 `model_loading` with a job id, no job or stream. The worker passes `laya_mlx.load()` the snapshot directory, never the repo id. Onboarding excludes it.
- **Why.** Laya returns calibrated probabilities with zero output tokens; no verb fit (owner: "we can add a new verb"). A tier is an engine family (D700), so local inherits slots, downloads and mirror. Equal constant and tag lets cached repos classify off their card. A repo id would make the library download behind the app's back. Rejected: a `laya` provider, verbs `classify`/`judge`, an invented tag, the bundle repo, a job/stream shape for a ~13ms call.

## D888: App Doctor requires `pyproject.toml`; CI floor engine only suggests it (2026-09-17)
- **Decision.** The `pyproject` row fails when the file is absent (severity stays `warning`); `ci/app_check.py` adds `structure:missing-pyproject` at `suggested`, which never fails `main`.
- **Why.** D230 says dependencies belong in `pyproject.toml`, but nothing checked. A higher CI tier would start failing every existing app with no fix in hand. Accepted gaps: a monorepo app still fails this folder-local check though its environment resolves to the topmost ancestor (owner's "always required, folder-local"), and more folders now reach `pip install -e`, whose failures only warn.

## D889: `/api/apps` tests isolate `FUSED_RENDER_HOME` per test (2026-09-17)
- **Decision.** `test_apps_api.py`'s `workspace` fixture sets a per-test `FUSED_RENDER_HOME` and clears the exported-apps cache, like its sibling files. Amended 2026-10-13 (AF-14): the exported-apps store is gone, so this leak cannot recur.
- **Why.** `conftest.py` sets the home once per worker, and `/api/apps` unions in recorded exports, so an export recorded by an earlier test leaked into later listings (seen on Windows CI). Renaming the leaking app was rejected because it hides the isolation gap.

## D890: Public `fused.tasks` namespace for page-side task management (2026-09-29)
- **Decision.** `window.fused.tasks` wraps `/api/tasks` plus new create/send/cancel routes. Scope defaults to the page's app, filtered server-side (`scope:"all"` is opt-in); `permissionMode` defaults to `"default"`; erase and queue/scheduler controls are withheld. Hosted pages throw rather than stub. All `/api/tasks` writes now need X-Fused. No api-version bump (additive). Follow-up: `fused.tasks.ui()` returns an embeddable Tasks URL, and `?embed=1` on any route means embed mode (`IS_QUERY_EMBED`), read once at load.
- **Why.** Owner decisions. Public because there is no clobber footgun (unlike D205). Client-side filtering would ship every task title to every page. Unwatched page-started work must park asks for a human. Erase is irreversible. An empty stub board would lie. One query flag beats a second sentinel route. Cost: a board can lag ~15s after a send.

## Whitespace and `*` both trigger final-segment wrapping; no trimming (2026-09-17)
- **Decision.** `expand_whitespace_query` no longer trims and is a no-op only when the query has neither whitespace nor `*`. Each end of the final segment is wrapped independently (prepend unless it starts with `*`, append unless it ends with `*`). Every glob query therefore ends in a wildcard (`*.pdf` matches `report.pdf.bak`), and one trailing space flips a query into glob mode; both are accepted. `search_under` globs whenever the expanded string contains `*`.
- **Why.** Trimming ate a meaningful trailing space, and all-or-nothing wrapping anchored `icon*copy`, so `icon copy` and `icon*copy` disagreed; one rule fixes both. `search_under`'s old "did the transform change anything" test no longer held once whitespace-free globs wrap.

## Glob widening ladder compares resolved patterns, not raw text (2026-09-17)
- **Decision.** `broadenGlobOffer` only offers a candidate if `expandWhitespaceQuery(candidate) !== expandWhitespaceQuery(current)`; a bare `*.js` now gets no offer. `looksLikeGlob` stays as is.
- **Why.** Every glob already resolves to a pattern ending in a wildcard, so appending `*` to the raw text would offer a rerun of the same search.

## Inserted wildcards are `**`; whitespace-only input resolves to empty (2026-09-17)
- **Decision.** `expand_whitespace_query` collapses whitespace runs and wraps the final segment with `**`, not `*`; a user-typed `*` stays single-segment. All-whitespace input resolves to `""`.
- **Why.** A single `*` cannot cross `/`, so inserting it would narrow what a typed space matches (losing `hello/sub/world.txt`); `**` is the existing multi-segment token. All-spaces input would otherwise dump every file under the root unranked.

## Glob-mode results are scored when ranked (2026-09-17)
- **Decision.** With `ranked=True` (default), glob hits are scored, reversing "glob is never scored": each literal run reuses `_rank_sql`'s run-length, segment-start and name-bonus terms, summed, minus a wildcard-swallow penalty, with no bonus for total matched length. Literal runs come from `_glob_literal_runs`, using `_glob_to_regex`'s tokenizer, not `re.split`.
- **Why.** Any query with whitespace now resolves to glob mode, so unscored globs became the everyday path and needed relevance (`icon copy.png` must beat a long swallow). Reusing terms gives one scoring vocabulary. For a glob, a longer swallow means a less specific match. A naive split invents a bogus `/` run for `**/*`.

## Unranked and literal-free globs take a separate unscored SQL branch (2026-09-17)
- **Decision.** `ranked=False` and patterns with no literal runs (e.g. `**/*`) use `_glob_sql`'s branch that builds no scoring expression at all.
- **Why.** D703: every scored statement must be one thing `con.interrupt()` reaches, so computing an unused score is wasted work and a second path to keep correct. It also avoids a third branch and an empty-runs edge case.

## Hit dicts have the same key set in every search branch (2026-09-17)
- **Decision.** Substring, ranked-glob and unranked-glob hits all carry the same keys.
- **Why.** `_WIRE_DROP` strips scoring keys before the wire, so branch-specific keys would be invisible to clients but break in-process readers and tests.

## Glob swallow penalty is charged on interior gaps only (2026-09-17)
- **Decision.** The penalty is (last literal run's end - first run's start - sum of literal lengths), never the leading or trailing `**`; with one literal run it is 0, so the score equals `_rank_sql`'s substring score.
- **Why.** Charging the whole path penalised depth: a deep exact match (`deeply/nested/path/report`) scored below a shallow partial (`xreport.txt`) for `**report**`. Leading and trailing `**` reaching far is what they are for. Rejected: a bigger name bonus to compensate, since a depth-linear penalty cannot be balanced by a fixed bonus.

## `tier` restored as the primary sort key in glob mode too (2026-09-17)
- **Decision.** Glob tier re-runs the pattern's regex on the basename (match = 1, else 3); both modes order by `tier, score DESC, depth, lower(rel), rel`. Unranked globs still emit no scoring SQL, tier included.
- **Why.** Glob ranking had left tier a placeholder, so a basename match could rank below an ancestor-only one on score alone. A structural sort-key guarantee is cheaper to keep correct than any score formula. Substring's tier 2 has no glob equivalent because globs treat `/` as a hard boundary.

## Home search reload re-runs the AI query untrimmed (2026-09-17)
- **Decision.** `FilesHome.tsx`'s reload effect calls `runAi(initialQuery)` untrimmed; only the guard trims, to skip all-whitespace queries.
- **Why.** `showingAi` requires `ai.query === q` exactly, and `q` keeps a meaningful trailing space, so a trimmed call billed a model request on every reload whose result never rendered. Trimming `q` on mount was rejected: it would bring back the trailing-space bug.

## `narrowAnswer` uses glob matching when the query will resolve to glob (2026-09-17)
- **Decision.** `narrowAnswer` takes the glob branch when `willResolveToGlobMode(q)` is true, even if the held answer is still substring mode. The reverse is not symmetrised.
- **Why.** A trailing space now flips the mode, and the substring branch matched nothing, blanking the list for a round trip. This is provably safe: held substring hits already satisfy the wrapped glob. Glob hits are not provably a subset of a fresh substring answer.

## TS whitespace expansion treats whitespace exactly as Python does (BOM is not whitespace) (2026-09-17)
- **Decision.** `home-search.ts`'s `expandWhitespaceQuery` uses a `NON_BOM_WS` class instead of JS `\s`/`trim()`, and both docstrings cross-reference each other.
- **Why.** JS treats U+FEFF as whitespace and Python does not, so `willResolveToGlobMode` mispredicted the server's mode. A one-line fix beats a documented exception.

## Basename-tail bonus (+25) in both substring and glob scoring (2026-09-17)
- **Decision.** `_TAIL_BONUS = 25` is added when a match ends at the end of `rel`, in `_rank_sql` and `_glob_score_sql` (glob: last literal run only), keeping single-run glob scores identical to substring scores.
- **Why.** `*.js` ranked `.json` files above `script.js`: same run, tier and score, so depth decided. +25 was measured to cover the depth gap up to depth 8 while equalling the prefix bonus; +100 let a tail match threaten an exact basename match. Rejected scoring by basename length reached: longer is not better. `fuzzy.ts` has no scoring to mirror (the JS ranker was deleted), so the rank-parity fixture is untouched.

## Search ranking: position-free predicate columns in a lexicographic ORDER BY replace the weighted score (2026-09-17)
- **Decision.** Ranked search orders by boolean predicates read off the basename `nm` only (`nm_exact`, `prefix`, `suffix`, `contains`), then `depth`, `length(nm)`, `lower(rel)`, `rel`, via SQL `ORDER BY`. `score` survives only as a display/debug weighted sum that never decides order; DuckDB has no implicit BOOLEAN-to-INTEGER cast, so each predicate is `CAST(... AS INTEGER)` inside it.
- **Why.** The old scalar terms read `strpos` (first occurrence) while the filter matched any occurrence, and every fix bolted on a hand-sized term (`_TAIL_BONUS` for `.js` vs `.json`). A lexicographic vector needs no weights and cannot fail by weight collision. Rejected: keep patching the sum; keep the scalar and use ORDER BY only as a tie-break (what `_TAIL_BONUS` tried; it still lost to depth).

## Glob `nm_exact` requires the basename length to equal the summed literal lengths (2026-09-17)
- **Decision.** For a single literal run, glob `nm_exact` is `regexp_matches(nm, regex) AND length(nm) = sum of literal lengths`, not the bare regex match.
- **Why.** A wildcard-flanked regex (`.*icon.*`) is true whenever the literal appears anywhere, i.e. the same as `contains`, so it double-credited rows. Zero wildcard slop is what "exact" means, and it keeps a single-literal glob scoring identically to the substring query (the `query.md` §3 invariant).

## `tier` collapses to two wire values: 1 (basename match) and 3 (ancestor-only) (2026-09-17)
- **Decision.** The old three-way tier (2 = match straddles the basename boundary) is dropped; values stay 1 and 3, not renumbered.
- **Why.** `tier` is no longer a sort key; the predicate vector separates match quality better. Its only remaining job is "did the basename match at all". Keeping 3 means an ancestor-only hit's wire value is unchanged, and no frontend caller branches on `tier === 2`.

## The camelCase "hump" bonus is deliberately dropped from ranking (2026-09-17)
- **Decision.** No ranking credit for a match starting at a case change. This is a reported, deliberate feature loss.
- **Why.** `nm` is stored lowercased; detecting a hump would need a new case-preserving column that no other index consumer needs. A later round restored only the separator half of the old bonus (the `boundary` predicate), not the case half.

## A hand-reasoned golden corpus, not a JS parity fixture, is the ranking test authority (2026-09-17)
- **Decision.** `rank-parity.json`, its generator and the JS-parity test are deleted; `tests/test_index_rank.py` pins expected order from a hand-derived golden corpus filtered to an allowlist of placed paths.
- **Why.** The generator imports a deleted file and cannot run, and `fuzzy.ts` does not model the ranking changes, so parity with it would test the wrong thing. Rejected: fixing the generator. The allowlist stops implied ancestor-directory rows leaking into order assertions.

## Glob scoring reads literals from the final path segment only, with an explicit `score` flag (2026-09-17)
- **Decision.** `_final_segment_pattern` takes the text after the last `/` or `**/` (a bare `**` is not a segment break) before extracting literal runs for scoring. `_glob_sql` takes an explicit `score` flag computed from the whole pattern's literals, and asserts `literals` never arrive without `nm_regex`.
- **Why.** Whole-pattern literals like `src/` can never be in a basename, so every path-shaped glob was stuck at tier 3. But an ancestor-only pattern (`**/alpha/*`) has no final-segment literals yet still deserves scoring (tier 3, not 0). "Has final-segment literals" and "deserves scoring" are different questions. The assert turns a silent never-matching `regexp_matches(nm, 'None')` into a loud failure.

## A `boundary` predicate ranks word-boundary matches between `contains` and `depth` (2026-09-17)
- **Decision.** `boundary` = `regexp_matches(nm, '(^|[^a-z0-9])' || re.escape(literal))`, ordered after `contains` and before `depth`. The literal's own leading non-alphanumeric run is stripped first (falling back to the whole literal if nothing remains).
- **Why.** Restores the separator half of the old word-boundary bonus (`zz_config.py` over `aaaconfig.py` for `config`), which otherwise fell through to depth/length/alpha. Exact/prefix/suffix still win outright. Regex is needed (so `re.escape`, not `like_literal`). Without stripping, an extension literal like `.pdf` demanded a separator before its own dot, so `boundary` was dead for every extension glob.

## Display `score` caps its depth penalty at 99, below the smallest weight gap of 100 (2026-09-17)
- **Decision.** `score` subtracts `LEAST(depth, _SCORE_DEPTH_CAP)` with `_SCORE_DEPTH_CAP = 99`. The smallest gap between levels is 100 (0 to 100, counting the implicit "nothing matched" level), not 150.
- **Why.** Uncapped depth could make a deep tier-1 match score below a shallow ancestor-only one, contradicting the real order, and callers read `score` as a display proxy for rank. Rejected: just fixing the docs. The cap costs nothing because the ORDER BY columns already decide order.

## Whitespace-query trailing wrap never stacks a second `*` (2026-09-17)
- **Decision.** When `expand_whitespace_query` / `expandWhitespaceQuery` append the trailing wrap `*` to a pattern that already ends in `*`, the result keeps exactly one `*`, never `**`.
- **Why.** A doubled `**` was redundant and can behave differently from `*` outside a path-separator position. One `*` matches what a user typing `foo*` would produce.

## `search_under`: a whitespace-only `q` matches nothing; an absent `q` means no filter (2026-09-17)
- **Decision.** `search_under` returns zero hits when `q` is present but expands to `""`. Omitting `q` (or `None`) still returns the whole corpus.
- **Why.** A whitespace-only query fell through every filter guard and silently returned the entire unfiltered corpus. This mirrors `search_ranked`'s existing `if not qs: return {hits: []}` guard.

## The TS whitespace class must match Python's `\s` byte for byte (2026-09-17)
- **Decision.** `NON_BOM_WS` in `home-search.ts` also treats U+001C to U+001F and U+0085 (NEL) as whitespace, on top of excluding the BOM.
- **Why.** Python's `\s` matches those five codepoints and JS's `\s` does not, so a pasted query containing one would widen on the server but not in the TS mirror. The mirror's docstring promises no such inequivalence exists.

## Cap results at 3 rows per basename, applied in SQL before LIMIT (2026-09-17)
- **Decision.** `_qualify_basename_cap` adds `QUALIFY row_number() OVER (PARTITION BY nm ORDER BY <order_by>) <= 3` (`_MAX_PER_BASENAME`) to all four ranked/unranked/scored/unscored branches. The window uses the branch's own ORDER BY vector, and `total`/`truncated` reflect the post-cap count.
- **Why.** Once identical basenames tied on every predicate (e.g. 15 `.jshintrc` files, or a cache tree with one repeated filename), they could fill the whole page. Rejected: capping in Python after fetching, which returns fewer rows than `limit`. The window must use the identical ordering so the survivors are the best 3. A capped total is the true count by design (`result-cap.ts`: "the count stays TRUE").

## A user-typed `*` anywhere in the final segment suppresses the trailing wrap (2026-09-18)
- **Decision.** The trailing `*` is appended only when the final `/` segment has no user-typed `*` anywhere, checked before the whitespace collapse, in Python and TS alike. So `icon*copy` is anchored and no longer matches `icon copy.png`, while `icon*copy*` keeps the loose match. An earlier segment's `*` (`src/*/index`) never suppresses the final segment's wrap. This reverses the earlier `icon*copy` == `icon copy` equivalence.
- **Why.** Results are capped at about 20 of 200+, so a loose filter uses up visible slots that ranking cannot win back. Before this, there was no way to say "ends with .parquet". The equivalence was a convenience nothing relied on. Whitespace itself stays loose because a typed space is meant to widen.

## Multi-literal glob `nm_exact` tolerates separators between the words (2026-09-18)
- **Decision.** With two or more final-segment literal runs, `nm_exact` is `^lit0[^a-z0-9]*lit1...$` (each literal `re.escape`d and lowered in SQL). A single run keeps the length-equality form byte for byte.
- **Why.** `fused render` ranked `FusedRender` cache dirs above `~/Work/fused-render`, because length equality only accepted the zero-separator spelling. Two typed words should match every natural spelling (`fused-render`, `fused_render`, `fused render`). It reuses `boundary`'s `[^a-z0-9]` class rather than a second separator notion, and lowers in SQL for DuckDB/Python Unicode-folding agreement.

## Glob queries put a cheap LIKE-chain prefilter in front of the regex (2026-09-18)
- **Decision.** `_glob_like_guard` puts `lower(lrel) LIKE '%lit0%lit1%...%'` ahead of `regexp_matches` in both glob WHERE clauses. It is built from the whole pattern's literal runs and skipped when they total fewer than 2 characters (`_GLOB_LIKE_GUARD_MIN_LEN`). The unscored glob branch's order (`depth, lower(rel), rel`) deliberately stays different from `_rank_sql`'s.
- **Why.** Filtering was 55-60% of query time on a 745k-file index. The LIKE chain is a strict superset of the regex, proven by test against metacharacter, case, unicode and overlap cases, and it cut glob queries by about 30-40% with identical hits. A one-character guard measured slower than none. A gate of 3-4 was rejected for lack of evidence. The unscored order is a pinned legacy contract.

## `search_ranked` derives relative depth from the stored `depth` column (2026-09-18)
- **Decision.** `_rel_depth_sql` uses `depth - prefix_slashes + 1` when the source has a stored `depth` column, falling back to per-row slash counting for older indexes. Both the `files` and `dirs` branches now probe their schema (one DESCRIBE each per generation).
- **Why.** Per-row slash counting was part of a ~10% projection cost. Since stored depth = slashes in prefix + slashes in rel, the result is identical with a constant offset (broad queries 15-20% faster, identical hits). The extra cached DESCRIBE is a deliberate, measured trade.

## `edge` predicate replaces the query-shape prefix/suffix swap (2026-09-18)
- **Decision.** `_name_predicate_sql` adds an SQL boolean `edge` (the match consumes a whole segment on either side: followed by end or separator, or preceded by start or separator, or the literal itself starts with a separator). It is ordered ahead of `prefix`/`suffix` and excluded from `score`. `prefix` now always precedes `suffix`.
- **Why.** The earlier `suffix_before_prefix` swap, keyed on a `.`-leading query literal, fixed `.js` (`script.js` over `.jshintrc`) but broke `.env` (`database.env` over `.env.local`). Whether a match is whole-segment is a property of the candidate, not the query. Known, documented gap: `.envrc` still loses to `database.env`, because it is structurally identical to `.jshintrc` and only a query-string classifier (forbidden) could separate them. That was already the pre-fix behaviour.

## Equal-depth multi-literal exact ties prefer the separated spelling (2026-09-18)
- **Decision.** `_glob_sql` also computes `nm_exact_natural` (`[^a-z0-9]+` at every literal gap), ordered right after `nm_exact`. Other callers pass a no-op default.
- **Why.** At equal depth, the tie fell to `length(nm) ASC`, which picked the zero-separator `FusedRender` over `fused-render` and reintroduced the original bug. `length(nm)` was never a deliberate "prefer fewer characters" rule. "Every word boundary has an explicit separator" is a real property of the candidate and uses the existing separator class.

## The subfolder-widen offer is provably a strict superset; no patch needed (2026-09-18)
- **Decision.** `genuinelyWidens`/`widenSubfolders` in `glob-broaden.ts` stay unchanged: inserting `**/` before the query's final segment can never drop a match, including direct children. A reviewer claim to the contrary was disproven twice.
- **Why.** `_glob_to_regex` compiles `**/` to `(?:[^/]*/)*`, whose zero-repetition case is the original pattern. No other segment's resolution changes, and the server-side `base` never shifts. A 3001-pair fuzz found zero violations. Recorded so the proof need not be redone.

## Basename cap runs over a bounded, same-ordered candidate pool, with an unbounded fallback (2026-09-18)
- **Decision.** All four branches first take `ORDER BY <order_by> LIMIT max(limit, min(limit*20, 20000))` (`_basename_candidate_pool`), then QUALIFY, then the final LIMIT. If that bounded run returns fewer than `limit + 1` rows, `search_ranked` reruns with `bounded=False` and uses that result wholesale, with `truncated`/`total` taken from whichever query produced the rows.
- **Why.** An unbounded QUALIFY ran a window over the whole match set on broad queries (broad queries got 2-2.5x faster). Any finite pool can be starved by one dominant top-ranked basename. Only a short result can reveal starvation, so a full page proves none happened. The trigger is `< limit + 1` because the query over-fetches by one. Rejected: QUALIFY after LIMIT (trims an already-truncated page), a bigger pool (only rarer), and a single-query form (cannot both bound the window and see every row). Few distinct basenames correctly yield names × 3 rows.

## Escape and path-shape checks normalize the query like the server, never with a bare trim (2026-09-18)
- **Decision.** `escapesFsPath` and `isPathShapedQuery` share `normalizeQueryForResolution`. It mirrors `resolve_query`: strip leading whitespace only when the rest looks like an escape form, then run `expandWhitespaceQuery`. `isPathShapedQuery` also rejects any normalized text containing `*`. `listingAddress` stays whitespace-naive.
- **Why.** A trailing space is a wildcard on the final segment, so `"/Users/x "` really searches the parent `/Users`, and `"~ "` is a glob, not home. An earlier `.trim()` fix misread both: it showed the Path chip and suppressed the search, or wrongly gated on Enter. Sharing one normalization keeps the predicates in step with each other and the server. `listingAddress`'s callers (what Enter opens, what completes) want naive text.

## Linux update manager: shared code reads patchable constants via `_const()` on the concrete module (undated)
- **Decision.** The platform-neutral manager lives in `update/_manager.py`. Constants a test patches through `mac.<name>`/`linux.<name>`, including `__version__` via `_running_version()`, are read with `self._const("NAME")`. It looks on `sys.modules[type(self).__module__]` first, then falls back to `_manager`'s own global. `mac.py`/`linux.py` each name their subclass `UpdateManager`, and mac's `_STARTUP_DELAY_S` is a property.
- **Why.** Once the code moved to `_manager.py`, a bare global read there ignored patches on `mac`, so re-exporting aliases (the `_win32/update.py` idiom) was not enough. Reading `fused_render.__version__` directly left the documented `__version__` test seam dead. A plain class attribute would freeze the startup delay at import time.

## Linux update stamp lives in `shell.storage.home_dir()`; downloads go next to the AppImage (undated)
- **Decision.** The stamp is `home_dir()/linux-update-stamp.json`, written with `shell/storage`'s `write_json`/`read_json`. Linux `_updates_dir()` returns the AppImage's own parent directory (`home_dir()/updates` only for the check-only dev manager).
- **Why.** `home_dir()` is the same directory the supervisor's `DesktopPaths` resolves to, without coupling `update` to `supervisor`. `os.replace()` is atomic only within one filesystem. Downloads, the disk-space check and the stale sweep must therefore agree on "next to the current AppImage" instead of a macOS path on Linux.

## Update package: submodule is `_manager.py`; `manager()` has no platform gate, `start()` does (undated)
- **Decision.** The shared base module is named `_manager.py` so `update.manager()`/`start()` keep their spec names. `manager()` returns whichever of `mac.manager()`/`linux.manager()` is non-None. `start()` is strictly `sys.platform`-gated. `server/app.py`'s `_startup_update_dev_manager` calls `update.start()` unconditionally (it is the real Linux bootstrap) and keeps its name because a test pins it.
- **Why.** Importing a submodule named `manager` overwrites the package's `manager` function for the whole process (`'module' object is not callable`), whatever the import style. `manager()` is a side-effect-free accessor, and `start()`'s gating means at most one singleton exists. Platform-gating `manager()` broke mac router tests on Linux hosts. `start()` touches the OS, so the wrong platform's version would be a real bug.

## Supervisor relaunch is gated by a capability probe, not `sys.platform` (undated)
- **Decision.** `core.py` handles `fused-render://relaunch` only when `hasattr(startup, "appimage_path")`. The signal is a `queue.Queue` created inside `_event_loop` and passed down as an optional trailing parameter defaulting to `None`.
- **Why.** `core.py` is platform-neutral and shared by the win32 and Linux backends, and it avoids `sys.platform` branches. One attribute lookup decides both "signal a relaunch" and "is there something to Popen", and it fails safe on any backend without the hook. Keeping `_event_loop`'s signature unchanged keeps the existing tests passing. The `?reason=fda` form needs no guard because its URL set is disjoint.

## The Linux update manifest is published with the shared signing script (undated)
- **Decision.** `build-linux-release` signs the AppImage manifest with `scripts/windows/generate_update_manifest.py` (nothing in it is Windows-specific) and carries `$APPIMAGE` across steps via `$GITHUB_ENV`. `release.yml` is validated by YAML parse, not `bash -n`.
- **Why.** Step outputs are invisible to later steps in the same job. `bash -n` fails on `main` too, because `release.yml` is YAML with `${{ }}` syntax, not bash.

## The update sweep deletes only the manager's own download names, never the running bundle (undated)
- **Decision.** `_sweep_stale_downloads()` in the shared base deletes only entries matching `_DOWNLOAD_PREFIX`/`_DOWNLOAD_SUFFIX`, and also excludes any entry whose realpath equals the running bundle.
- **Why.** On Linux `_updates_dir()` is the user's own directory (`~/Applications`, `~/Downloads`), and the unscoped sweep deleted every sibling on each boot, including the running AppImage. The scoping is a no-op on mac's app-owned dir. Name matching alone also matches the release artifact name, so the realpath exclusion is needed for symlinked or relative references.

## Relaunch releases the election lock before respawning, even if teardown fails (undated)
- **Decision.** `run()` calls `inst.release()` immediately before `_respawn_after_relaunch()`, in a `finally` around `_teardown`. It respawns even when `_teardown` raises `SupervisorStoppedError`, then lets the error propagate.
- **Why.** If the new AppImage reaches `instance.acquire()` while the old process still holds the flock, it becomes a secondary and forwards to a primary that is no longer listening, so no app appears. A slow-exiting child tree is no reason to refuse the replacement: `_available_port()` already tolerates a lingering old server.

## Linux install and stamp use the AppImage's resolved path on both write and read (undated)
- **Decision.** `_install_appimage` and `_updates_dir()` resolve `$APPIMAGE` with `os.path.realpath()` before deriving the parent and swapping, mirroring mac's `_install_dmg`. Readers resolve once inside `installed._linux_installed_version()`, enforcing "the stamp is keyed by the AppImage's resolved path".
- **Why.** Swapping onto a symlink replaces the link with a plain file and orphans the real artifact. The AppImage runtime resolves symlinks today, but the code must not depend on that. Unresolved readers never matched the resolved stamp, so the "restart to finish updating" banner silently never appeared. Resolving in the one shared reader fixes every caller by construction.

## The install-done report's `tier=jobs.SILENT` lives in the shared `_manager.py` (undated)
- **Decision.** The terminal install report, with its SILENT tier, is in `_manager.py._install()`, shared by mac and Linux. `mac.py` only overrides `_install_artifact`. (A later decision deleted the success row entirely.)
- **Why.** The blocking restart dialog is platform-neutral chrome and is the whole announcement, so a toast beside it would duplicate it. The tier belongs in shared code, not per platform.

## Download names must never match a released artifact's name when the updates dir isn't app-owned (undated)
- **Decision.** Linux `_DOWNLOAD_PREFIX` is `.fused-render-update-` (suffix `.AppImage`). The rule: whenever `_updates_dir()` is not owned outright by the app, a platform's download naming must be a shape its released artifact can never take. Mac keeps `FusedRender-`/`.dmg`.
- **Why.** With `FusedRender-` the boot sweep silently deleted a user's other release AppImages (rollback copies, newer builds) in that directory. A release name never starts with a dot, and a leading dot also hides in-progress partials. The realpath exclusion stays as a second line of defence. Mac's updates directory is app-owned.

## Linux release: upload the manifest before CloudFront invalidation; parse VERSION once (undated)
- **Decision.** The Linux job uploads the AppImage and `linux-latest.json`, then invalidates CloudFront in a final step, matching the macOS job. `VERSION` is computed once in the upload step and exported via `$GITHUB_ENV`.
- **Why.** Invalidating before the manifest upload let a request in between re-cache the previous manifest, and CloudFront then served the stale copy. `--cache-control no-cache` only made that window survivable. A second `sed` parse passes its input through on mismatch, which `set -euo pipefail` misses, so a filename change would publish the whole filename as `version`.

## App Doctor's single `git` row reuses `git_upstream`'s cache and SKIPs when the remote is unconfirmed (undated)
- **Decision.** The `git` and `pushed` rows merge into check id `git` (`pushed` retired). It reports uncommitted/unpushed/behind-origin. `note_app_opened` fires fire-and-forget, and the new unfiltered `git_upstream.repo_state_for(root)` is read back. FAIL if dirty, unpushed or behind; PASS only when clean and `behind` is confirmed; SKIP (with reason) when the remote is unknown, so a repo without a remote never PASSes.
- **Why.** It reuses the status-bar card's throttled fetch (left unchanged) so `report()` never blocks on the network. "Unconfirmed" and "confirmed clean" are different facts, and the spec says a failed fetch is SKIPPED, not FAILED. Test fixtures must not defensively release `_check_slot`: a still-running real thread releases it, and a double release raises `RuntimeError`.

## App Doctor git row: Pull reuses the status-bar mutation; one bounded retry for the async fetch (undated)
- **Decision.** Pull calls the existing `POST /api/git-upstream {action: "update"}` and then reloads the whole report. "Open in git" navigates to the in-app git mode (never an external client) on any row with a repo root, passing or failing. The icon is `GitPullRequest`, since lucide-react ships no GitHub brand icon. First paint shows SKIP, followed by exactly one silent re-ask after 2s that patches only the `git` row.
- **Why.** Reusing the endpoint keeps the two surfaces from drifting, and its `is_known_repo` allowlist always holds a root with confirmed `behind`. A pull can change other rows. Not a poll loop: a repo with no remote looks identical to "pending" forever. Adding an icon dependency for one button needed the owner's say.

## "Explain with AI" on error banners: explain only, never fix; folderless surfaces use the default folder (undated)
- **Decision.** `ErrorBanner` takes an optional `onExplain` prop. Each call site decides: pass it for system/runtime errors, never for plain input-validation messages. `explainErrorPrompt` asks the model to explain and explicitly not change anything yet. `explainWithAi` stages the ask with `stageClaudeAsk` + `navigate` into the given folder's chat. Without a folder it uses `Config.fused_dir` via a shared cached `resolveDefaultFolder()`, and it is a silent no-op if that resolves to nothing.
- **Why.** Per spec, a single click must never start edits. Failing loudly over an "explain this" click would stack a second, more confusing error on the first. A failed or empty config fetch must never poison the cache (`inFlight` clears on every settlement), so a later call can retry. Only two call sites were wired; each remaining one needs its own system-vs-validation judgement.

## `pending-claude-ask` lives in `platform/lib` (undated)
- **Decision.** `pending-claude-ask.ts` moved from `apps/explorer/lib` to `platform/lib`.
- **Why.** `explain-with-ai.ts` (platform) and `ai_models` now need it, but the boundary check allows `platform/**` to import only `platform`, and apps may not reach into `apps/explorer`. The module has no dependencies and was already shared by `shell/` and the explorer, so this is its proper home, not a workaround.

## App Doctor git row: Pull only when it can succeed, and the row names the blocker (undated)
- **Decision.** The server exposes `onDefault`/`clean` (the same `_is_clean` check `update_repo`'s preflight uses). Pull shows only when `behind && onDefault && clean`. Otherwise `detail` says what blocks it ("switch to <default>", "commit or stash your changes"); Pull is never silently hidden. A branch with no upstream short-circuits so it can never PASS on a stale cached `behind: 0`. "Open in git" closes the dialog and is a secondary text button placed before Fix (owner decision).
- **Why.** `behind` compares against `origin/<default>`, a different base from the path-scoped unpushed count. Gating on `behind > 0` alone guaranteed a refused pull off the default branch or on a dirty tree, the two commonest cases. Hiding Pull was rejected by an earlier owner decision.

## Doctor skill: an `all` task works every handed-over block in order, with one commit (undated)
- **Decision.** For a task naming check `all` with one `##` block per failing row (`doctor_prompt_all`), `SKILL.md` works every block in order and makes one end-of-run commit.
- **Why.** Scope stays exactly the blocks handed over: never re-derive the checklist and never invent a check.

## Live filesystem watcher feeds the index rescan queue (2026-09-21)
- **Decision.** `index_watch.WatchLoop` (watchfiles) filters events on arrival, reduces them to parent folders and forwards them to `note_index_folders` at most every 30s (`WATCH_FLUSH_FLOOR_S`). It collapses a burst over `MAX_FOLDERS` to the whole root, runs an hourly per-root safety-net rescan on idle ticks, and backs off 5/30/120s on a failing source. The idle check keys off an empty batch (a real timeout tick), not "nothing survived the filter". `outermost_folders` is shared with `RescanQueue`.
- **Why.** A live 5-minute measurement over `$HOME` saw ~28k post-filter events, much of it Claude Code's own `~/.claude.json`. The flush floor is the only thing preventing a rescan storm. A whole-root rescan when the root itself changed is correct. Default-ignoring `~/.claude*` was proposed, not applied.

## The watcher filter must match what the index actually covers, and never break server boot (2026-09-21)
- **Decision.** The filter drops writes under leaf dirs like `.git` (same `is_inside_leaf_dir` check as the FSEvents gate) and under the configured `cfg.dir` index store. `_canon_folder` refuses a bare `/` or drive root. Folders are clamped to the root, compared in canonical form. `start()` never raises into the lifespan. Sleeps use `stop_event.wait`. Backoff resets only on a real change. The safety net remembers its last ask. `MAX_FOLDERS` overflow is deferred, never dropped.
- **Why.** `.git/objects` churn is the hottest source of events. A watched index dir outside the home would set off a scan, then a self-trigger loop. The watcher is optional, and `_lifespan` awaits hooks with no `try`. Raw-root comparison broke on Windows drive letters. Known limitation: ignore-list edits reach a live watch only on reconnect or restart; fixing it needs a disk read per event or a new cross-cutting signal.

## Covered-but-empty search asks for a background scan of its root (2026-09-21)
- **Decision.** When a settled answer says its root is covered but has zero file hits, it calls `requestFolderScan` once per distinct query, silently (refusals and thrown fetches are swallowed, never retried). The "No matches" copy says the index is still building while that scan runs. The existing lifecycle subscription re-queries when it lands. The trigger lives in the two search boxes, not in `nextStep()`, and adds no client debounce: the server's `SCAN_DEBOUNCE_S` is the floor.
- **Why.** `gap` was only computed for uncovered answers, so a covered-but-empty answer could not trigger or explain a scan. The uncovered case already fires through the on-demand affordance and must not fire twice.

## Git template destructive confirmations are centered modals, with Cancel focused (undated)
- **Decision.** All seven `DESTRUCTIVE` ops confirm in one page-root modal (`confirmModal`, `role="alertdialog"`) built by `pendingConfirm`; a pending confirmation takes precedence over the stash/publish modals. Each op's guard (e.g. `sha !== selectedRev()`) moved into `pendingConfirm` unchanged. Focus lands on Cancel, never Confirm. `.modal` scrolls as a whole so the button row stays reachable. The `ask=` URL grammar is unchanged.
- **Why.** Inline `.confirm` bars often rendered below the fold, so clicking "Discard" looked like it did nothing. The guards stop a stale `ask=` from arming a confirmation for a commit or preview the user never selected. Cancel focus means a stray Enter cannot run the destructive action.

## Tests decoding Node probe output must pin `encoding="utf-8"` (undated)
- **Decision.** `subprocess.run(..., text=True)` calls that read the git-view Node probe pass `encoding="utf-8"`. Assertions were not weakened back to ASCII.
- **Why.** Without it, Windows runners decode with the ANSI codepage (cp1252) and turn em dashes into mojibake. Other `node -e` tests with bare `text=True` carry the same latent risk; they were reported, not fixed.

## Scan hints: callers that observed the change pass it in, and supplied hints are handled conservatively (undated)
- **Decision.** `runner.start(cfg, root, hint)` joins a live run only on an identical hint. A superseding run inherits the union of both hints. A supplied hint skips the FSEvents journal replay, falls back to a full scan with no dir cache, and never calls `fsevents.save_state()`.
- **Why.** A subset check would be faster but a wrong one is exactly the bug class `ignore_sig`'s conservatism avoids. A cancelled run never compacts, so dropping its hint would lose coverage. A hint only says what to visit, so with nothing cached nothing carries the rest. Advancing the journal cursor on a supplied hint would wrongly tell a later scan that everything up to then was accounted for.

## Watcher and mutation queue hint every observed folder; any unhinted member makes the group a full scan (undated)
- **Decision.** `WatchLoop._flush` forwards the raw observed-folder set. `RescanQueue._fire` collapses to outermost roots but hints every absorbed member folder as forced. Any `note()` (app mutation) in a group turns the whole group into an unhinted scan. `hinted=False` is passed for the burst-overflow, watch-error-recovery and periodic-backstop forwards.
- **Why.** Hinting only the collapsed root (e.g. `proj` for `{proj, proj/sub}`) silently misses cached subfolders. A forced visit cascades only to new subdirectories. Hinting `~` lets `~/a.txt` skip a 5-17s journal replay. A rename needs a real recursive read. The three root forwards carry no observed-dirs information, so hinting them would under-cover what they exist to catch.

## Frontend tests use the shared `installDomShim()`, never hand-rolled DOM stubs (undated)
- **Decision.** A test needing `window`/`location` before a dynamic import calls the idempotent `installDomShim()` from `@platform/lib/testDomShim.ts`. It never tears the shim down and never installs a partial stub.
- **Why.** `bun test` shares one `globalThis` across files but not the module cache. A partial `window` leaked into later suites (`window.setInterval is not a function`, base-ui element checks). Deleting the globals broke the file's own test-time `navigate()` calls and stranded later suites that rely on an earlier shim.

## Empty-search scan: "still building" means our own confirmed scan; dedup by trimmed query, reset per root (2026-09-21)
- **Decision.** The "still building" copy keys on dedicated state set only when our own `requestFolderScan` reply has `started` (not on `/api/index/status`'s machine-wide `scanning`). That state is reset on every new request and root change and dropped when stale (epoch or root check). Dedup keys on the trimmed query and resets only when the root changes, never on a lifecycle bump. A failed request never inherits a held answer's verdict. `FileSearchField` passes `fireEmptyScan=false`.
- **Why.** Any unrelated scan made an empty result falsely claim a build, and refusals (`debounced`/`joined`) are expected, not evidence. Whitespace-only differences resolve to the same folder. Resetting on the lifecycle bump that a finished scan causes would immediately re-fire it. `FileSearchField` never renders results, and its parent Listing fires the trigger itself.

## "Open in git" opens the current surface's sidebar Git tab when it has one (undated)
- **Decision.** An `onOpenGit` callback from the surface that owns `_side` (Listing, Preview) is threaded down to `CheckRow`, which calls it instead of navigating. Cross-page `navigate()` remains only where no sidebar exists.
- **Why.** "Open in git" should not leave the page when a sidebar Git tab is available.

## Doctor's git row states which ref it compared against; Doctor open forces a bounded fetch (undated)
- **Decision.** The row's path-scoped unpushed verdict (D626) stays as is: the owner ruled that unpushed work elsewhere in a shared repo is "fine". Wording names the real target ("N commits behind main" off the default branch, "origin" on it). `GET /api/apps/doctor` calls `git_upstream.force_check`, which bypasses the throttle, takes the check slot non-blocking (falling back to the cache), and waits at most `DOCTOR_TIMEOUT_S = 3.0` while the fetch continues.
- **Why.** The Git panel's "Send 1" and Doctor's PASS seemed to contradict each other. The real defect was one sentence mixing `@{upstream}` and `origin/<default>` bases; Pull targets the default branch deliberately. "Doctor should never lie." The bounded wait gets a fresh answer without piling a second fetch onto a repo; the one 2s UI retry covers slow remotes.

## TerminalView builds the session before any xterm callback can fire, and unwinds on throw (undated)
- **Decision.** `TerminalView`'s mount effect constructs `TerminalSession` right after `term.open()`, before wiring `onData`/`onResize` or calling `fit.fit()`. Every resource is pushed onto a teardown stack so a throw unwinds what was built, and the effect always returns a cleanup. No test was added.
- **Why.** `fit()` fires `onResize` synchronously, which hit `session` in its temporal dead zone. The result was a dead pane, leaked xterm resources and a leaked server pty on every open. A regression test would need process-wide `mock.module` (forbidden) or test-only injection into a deliberately untested wrapper.

## TerminalView repaint watchdog is a bounded partial mitigation; no orphan-session reaper yet (undated)
- **Decision.** After each `write()`, if xterm's `onRender` hasn't fired, `term.refresh` is retried on `setTimeout`, capped at 6 attempts (~2.1s). It is explicitly not claimed to fix the reported black pane. Alive-but-unattached pty sessions are not reaped.
- **Why.** xterm latches all repaints behind one rAF. `setTimeout` survives a throttled tab, but on a page where rAF never fires (seen in a detached WKWebView), only a native input event paints, so no JS scheduling can close that gap. A reaper needs a design decision first: the drawer's point is that the shell survives a closed drawer.

## Terminal drawer toggle shortcut; a process exit hides the drawer (undated)
- **Decision.** Cmd+Shift+` (macOS) / Ctrl+Shift+` elsewhere, via `isMod()`, plus Ctrl+` on every platform as a permanent alias. Matching uses `e.code === "Backquote"` and is registered in `TerminalDrawer.tsx`, which stays mounted while closed. The tooltip advertises the alias; the cheat sheet shows the requested chord. On exit, `clearExitedSession` clears the persisted `sessionId` and closes the dock, so the next open mints a fresh shell. The exit banner and Enter-to-restart are removed.
- **Why.** The Cmd chord collides with macOS window cycling. `e.key` turns into `~` with Shift and depends on keyboard layout.

## Rank starvation fallback reruns only when the candidate pool actually filled (undated)
- **Decision.** `search_ranked` reruns unbounded only if the bounded page is short and the pool truncated. Zero rows, or a pool that didn't fill, skips it. `pool_filled` is computed in SQL (`count(*) OVER () >= pool`) placed strictly between the pool's LIMIT and the cap's QUALIFY. `_bounded_or_full_candidates` is the single source of `pool`.
- **Why.** "Page came back short" is not evidence of starvation: sparse and zero-match queries paid two full scans (2.2-2.6x slower). Zero rows proves WHERE matched nothing, and an unfilled pool means the rerun is identical by construction. A count anywhere else forces full materialization and defeats Top-N. Separate Python and SQL pool values could silently disable the fallback.

## Index SQL avoids `LIKE ... ESCAPE` where it is provably safe (undated)
- **Decision.** Unanchored substring filters use `contains(col, lower(lit))`; the multi-literal chain keeps escaped LIKE. Prefix scans go through `_prefix_predicate_sql`, which drops `ESCAPE` only when the prefix has no LIKE metacharacter. `starts_with()` was rejected (no measured gain).
- **Why.** DuckDB's LIKE optimizer skips any statement with `ESCAPE`, losing `contains()` (~1.95x) and range pruning (~1.6x). End to end the gain is 1.06-1.4x. An unescaped `_` would match `proj-a` siblings for `proj_a`. Benchmarks must assert `covered` and `scanned_partitions >= 1`; an uncovered root is a no-op and invalidated the first measurement.

## Every react-test-renderer mount must be unmounted in `afterEach` (2026-09-21)
- **Decision.** Test files that mount trees push them to a `mounted` array drained by `afterEach(() => act(() => tree.unmount()))`. `sched-block.test.tsx` also asserts `listenerCountsForTests()` returns to its baseline, a permanent, side-effect-free accessor in `feature-flag.ts`.
- **Why.** `bun test src` is one process. 13 never-unmounted `Harness` trees stayed subscribed to `feature-flag.ts`'s global listener sets and re-rendered for the rest of the run, growing to 9GB+ and OOMing the machine (peak is ~323MB after the fix). The local guard fails loudly in the offending file instead of hundreds of files later.

## App page git column probes the folder and auto-closes only on a genuine "no git" verdict (undated)
- **Decision.** `useAppPageGitColumn` opens only from App Doctor's "Open in git" (no header button, no URL param). It auto-closes only after the probe has been seen `pending` (a `probed` ref) and settled as not offering git. `DirMode` has a `failed` discriminant (`FAILED` vs `ABSENT`): a rejected probe leaves the panel open with an error state, and close then reopen retries.
- **Why.** `useDirMode` updates one commit after `dir` flips, so the stale `{entry: null, pending: false}` closed the column the instant it opened. A transient fetch failure looked identical to "no git", so the panel vanished with nothing to act on. When pinned-source tests shift indentation, fix the test's whitespace, not the code.

## App page git peek: the template alone, framed like the Tasks side peek (undated)
- **Decision.** The git column is `AppPageGitPeek`: the full git template in a slim slide-in aside like `TaskPeek` (header, close, resize seam), not `PreviewSidebar`. `.app-page-split` holds `.app-page-frame-slot` (which contains the Tasks peek) plus the git peek on the split's edge. Width uses `side-width.ts` arithmetic but not `side-store.ts`, with no persistence and no drag-to-close. Iframes go inert mid-drag. The split has `overflow: hidden`, and both sides keep a 320px CSS floor.
- **Why.** Owner: "I just want the git template. not the full right sidebar… more like the tasks tab sidebar." Nesting means the two peeks never compete for one right edge. Sharing `side-store` would resize the explorer's next preview. `clampSideWidth` leaves narrow containers to CSS, which could squeeze content to 0px.

## Lean wheel: x86_64-macOS dependency ceilings; template manifests left undeclared (2026-09-23)
- **Decision.** `zeroconf<=0.148.0` and `cryptography<=48.0.1` are capped only on x86_64 macOS; arm64 stays unconstrained. The 9 templates that import `[bundled]`-only dists get no `pyproject.toml` manifests for now, and `explain_missing_module` stays gated on the folder declaring the module.
- **Why.** Those are the real last versions with x86_64 macOS wheels (cryptography 48.0.2/48.0.3 shipped no macOS wheel, 49+ is arm64-only). A manifest naming only dists the macOS bundle already ships fails D176 (it forces a venv build and download under the fused engine). Exempting them from D176, or accepting bare tracebacks on lean installs, needs a product call. Loosening the explain gate would blame the environment for real user typos.

## A bare install boots without `cryptography`; CI boots a lean install on Linux and macOS (2026-09-23)
- **Decision.** A missing `cryptography` disables self-update (warn once, `start()` returns None) and makes the LAN TLS routes return 503. It never makes signature checking optional: `verify_signature()` raises `ValueError` instead of skipping. CI's `minimal-install` job (a matrix over ubuntu and a pinned `macos-14`) installs bare `.` (not `.[dev]`), asserts `cryptography` is absent, and really boots the server. A `wheel` job builds and boots the wheel. `test_import_weight.py` blocks the `[bundled]`-only dists (but not pillow) in a subprocess.
- **Why.** A bare `pip install fused-render` crashed at startup on every Mac because `update/common.py` imported `cryptography` unguarded. `ValueError` is what the update callers already catch, so it gives the usual "could not check" dialog. `[dev]` ships `cryptography`, so a dev install hid the bug. Only the macOS leg exercises `update/mac.py`; do not delete it as redundant. Pillow is core on Linux, so blocking it there tests nothing.

## fused pin bumped to 2.9.3b9 after verifying a real install resolves (2026-09-23)
- **Decision.** Pin `fused==2.9.3b9` in both `[bundled]` and `[fused]`, which stay byte-identical. Before bumping, confirm with a real install (or the simple index), not a metadata fetch.
- **Why.** b9's JSON metadata was live while PyPI's simple index, which pip/uv resolve against, still lacked it. Bumping then would have made both extras unsatisfiable. The bump also had to keep the x86_64 `cryptography<=48.0.1` ceiling resolvable.

## D888: Notifications never pop on start or success, only on failure (2026-09-23)
- **Decision.** Reverses the earlier quiet-notifications pop rule (D-C). A job reaching a successful `done` never pops a floating card, whatever its kind or tier. A multi-member group no longer pops when it starts. Only failure (`error`/`cancelled`) pops. Successful jobs still get their rows in the panel. The update progress card, schedule toasts, the engine-retired toast and app `notify()` toasts are unchanged.
- **Why.** Users reported these popups as chatter. The Activity chip already counts up and shows progress the moment anything starts, and its row stays until dismissed, so a toast that announces the same fact adds nothing.

## D889: `fused-render://open?file=` opens a local `.fused` for editing; overwrite only via a modal (undated)
- **Decision.** The link is `fused-render://open?file=<absolute .fused path>` (encoded once, decoded once). `GET /clone` writes nothing: it 303s into the shell with `?_edit_appfile=`. The shell strips the param before any async work. With no copy, it clones without asking. If a copy exists, a dialog offers to overwrite it with merge semantics (D397). `/api/clone` stays git-only.
- **Why.** Owner: "we do not want a separate gated page". Every write stays an X-Fused POST (D3). There is no first-clone confirm because the file is already on disk and Finder double-click already runs it without a prompt; the git link confirms only because it pulls remote content. The overwrite question appears only when edits could be lost.

## D890: The ExitPlanMode plan opens in a wide modal portaled to the top document (undated)
- **Decision.** `Modal.tsx` takes an optional `getContainer`. `PlanModal` portals to the top same-origin document and falls back to its own iframe. The modal is purely presentational: it receives PlanCard's decision state and calls the same approve/keep-planning closures, so the card and modal can never double-send. The open control is a `role="button"` div offered in every state. Clicks from interactive descendants (a code block's copy button) and text-selection mouseups do not open it. `planFilePath` shows as a "Saved to" line.
- **Why.** Plans were cramped in narrow panes and same-origin iframes that have no width to give. One shared state keeps the two surfaces in agreement by construction. A resolved row must expose no real `<button>`s (pinned tests).

## fused pin 2.9.3b10: `fused[aws,mcp]` plus a direct `anthropic` (2026-09-25)
- **Decision.** Both extras pin `fused[aws,mcp]==2.9.3b10` (byte-identical) plus `anthropic>=0.40.0` directly. The direct `mcp<2` pin is dropped, and the x86_64 `cryptography<=48.0.1` ceiling stays. `setup_py2app.py`'s closure walk follows `name[extra]` requests.
- **Why.** fused b10 moved mcp, pandas, boto3 and cryptography behind extras and has no `ai` extra (pip only warns about an unknown extra, so anthropic would silently drop). `fused[verify]` is not used because it pulls `ty`, which must not ship. Without an extras-aware walk the py2app force-list would lose mcp's closure.

## `fused.terminal.open`/`.run` reach the nearest drawer; the server is the real guard (2026-09-30)
- **Decision.** `noteOpenTerminal` calls the first ancestor `_fusedOpenTerminal` and stops; it does not broadcast. The Windows UI hiding uses an anchored `/^win/i` and is best-effort: the server's 501 is the real guard. Nothing is installed under `IS_EMBED`, so embedded pages get the "no shell host" rejection. "Open in Terminal" shows on any folder or file (a directory opens itself, not its parent). `fused.terminal.*` is ❌ in the export subset, and the hosted stub always rejects.
- **Why.** Opening or running in a terminal is a non-idempotent shell action, not state every ancestor should see. An unanchored `/win/i` matched "Darwin". A promise that resolves into a drawer that never appears is worse than a clear rejection.

## Terminal input refuses unless the shell owns the pty foreground (2026-09-30)
- **Decision.** `POST /api/terminal/{id}/input` returns 409 unless the shell itself is the pty's foreground process group, with a 1.5 s grace poll after creation. A new session is created in the request's cwd; reattaching sends `cd '<cwd>' && cmd`. `$SHELL` falls back to `/bin/bash` then `/bin/sh`. xterm has no `convertEol`, and the drawer's toggle chord is swallowed before xterm sees it.
- **Why.** Without the check, a command could be typed into whatever program was running (e.g. `sleep 30`). A brand-new shell is briefly not foreground (setsid race, rc-file jobs), so a single check spuriously refused the headline `run()` case. A stale `$SHELL` is not a request for no terminal. The pty already sends CRLF.

## D1301: Audit: `admission()`'s one call site always has siblings and `library_name` (2026-09-15)
- **Decision.** Audit only. The single production call site (`_model_row`) receives the same `raw` dict from both the catalog and live-Hub paths, so it can always pass sibling file names and `library_name`. The new Diffusers rule still never treats "both absent" as "not Diffusers".
- **Why.** The brief's worry (a caller with neither signal flagging every row) is unreachable today, but the defensive default matches the module's convention of never dropping a row.

## D1302: Diffusers runners admit only real Diffusers repos (2026-09-15)
- **Decision.** `diffusers-image*` runners get `loadable_kind` `"diffusers"`: a repo is refused unless `is_diffusers_repo(names, library_name)` holds (a `model_index.json`/modular index or `library_name == "diffusers"`). The exception is when neither signal is supplied, which admits. `_resolve_engine` shares that one predicate.
- **Why.** `mlx-community/Lance-3B-bf16` (an MLX repo) read "Runs on Diffusers" because the old `"any"` default rubber-stamped it. Keying on file names alone was rejected: a caller with only `library_name` would get a spurious refusal. One shared predicate keeps "what engine" and "would Diffusers load it" from drifting.

## D1303: mflux admission is derived from mflux's installed `AVAILABLE_MODELS` registry (2026-09-15)
- **Decision.** `mflux_loadable_repos()` AST-parses the installed mflux `model_config.py` without importing it and collects repo ids and aliases into a set. A row is admitted if its id or its `base_model:` tag is in the set. A missing venv admits everything. The load-time `MFLUX_VARIANTS` table stays hand-typed, and the unused `"allowlist"` kind stays for tests.
- **Why.** The two-entry hand list refused 13 of the 15 families mflux ships. Importing mflux would pull `mlx.core`/Metal into the server. A repo-to-variant dict was rejected because registry entries share repo ids (identity-disambiguated), and admission only needs set membership. The registry lacks the module/config/vae fields the load table needs. Base-model tags on mlx-community repos are unverified.

## D1304: The text-generation catalog pool also pages `filter=mlx`, via a pool-only runner field (2026-09-15)
- **Decision.** `mlx-text` gets `hub_pool_tags=("mlx",)`, which only the pool builder reads (it falls back to `hub_filter_tags`). The pool is fetched with `gguf` and `mlx`, and a gguf-only pool counts as stale and rebuilds once. Plain transformers repos stay reachable through live search.
- **Why.** A tagless runner dropped out of the tag union, so the pool held only GGUF (5 of 44,941 rows were mlx-community). Setting `hub_filter_tags=("mlx",)` was rejected: it would also narrow every live search under `mlx-text` to `filter=mlx`, hiding GGUF rows (D779). An unfiltered pool would be several times 45k mostly-irrelevant rows.

## D1305: Ranking gives the active engine's native format a flat +5 bonus (2026-09-15)
- **Decision.** A row whose native format (`library == "mlx"` → mlx, a gguf file → gguf) matches the active runner's `native_format` (the Preferences choice) earns `_ENGINE_MATCH_BONUS = 5.0`, shown as an `engineMatch` breakdown axis. It is computed per request and never cached, so switching engines re-ranks immediately.
- **Why.** No other axis depends on format, so MLX and GGUF builds of one model tied. 5 points (about 14 fit points) breaks ties without beating a materially better fit. It is below `_ON_DISK_BONUS` (6), so a downloaded model still wins.

## D1306: Text to speech is a seventh capability served by Qwen3-TTS through mlx-audio (2026-09-15)
- **Decision.** `text-to-speech` / `fused.ai.speech` is its own capability: format-gated, job-backed, defaulting to the smallest model. The route and worker share one `speech_traits`/`speech_options`, and the worker splits long text itself.
- **Why.** As a capability, its models share the supervisor slot, downloads and Playground. It is separate from speech-to-text because one capability holds one resident model (AI-4). Many TTS families wear the tag, hence the format gate. mlx-audio caps a pass at 4096 tokens and drops the rest. Output is a file and runs can be long, hence job-backed.

## D1307: Diagnostics: persistent logs, `/api/health` + `boot_id`, crash hooks, watchdog, zip (2026-10-05)
Supersedes D68.
- **Decision.** A dependency-free async `GET /api/health` returns a per-process `boot_id`; the banner probes it instead of `/api/config`, and recovered outages append to `outages.jsonl`. uvicorn logs propagate to root. Each process has its own faulthandler crash file (an empty leftover means an unclean exit), and parents log how children died. A watchdog quits if the server thread dies. Logs live in `~/Library/Logs/fused-render/` on macOS (pruned to 10 sessions / 150 MB), a 20 s resource trail always runs, and the user-initiated diagnostics zip never collects secrets.
- **Why.** Reporters saw the red "isn't running" card but could send nothing. Nothing restarts the server, so logs must tell a slow server, a queued probe and a dead child apart. `/api/config` takes a lock and may fork, so it is the wrong probe. Data stays local and leaves only in a zip the user chooses to send (D421). `$TMPDIR` is erased by the reboot every reporter does first.

## Sidebar memory: open/closed and width persist; the selected tab is memory-only (2026-10-05)
- **Decision.** The explorer companion sidebar's open/closed flag persists in `localStorage` (`fused-render:explorer-side-hidden`), though an explicit `_side` in the URL wins. Width stays persisted (R1). The selected tab (git/claude) lives in memory only, is written only by an explicit pick, and is never written into `_side` when it comes only from memory. A remembered tab that is still pending resolves to "not yet". Opening Home or `/explorer` clears it, so the next file lands on Claude.
- **Why.** Owner: remember open/close globally; size and tab only until refresh. A follow-up asked that width keep surviving a refresh. Writing a memory-derived tab into the URL made reloads keep Git, put an unchosen `_side=git` into copied links, and made Back restore stale tabs. Resolving a pending tab avoids a column swap when the verdict lands.

## D1308: Each runner downloads only the formats its engine opens; scopes live in `formats.py` (2026-10-05)
- **Decision.** Open-ended file sets use ignore lists (`MLX_IGNORE` for every MLX runner, `DIFFUSERS_IGNORE` for non-curated torch_image repos). Closed sets use allow lists (`MLX_WHISPER_FILES`, `CT2_FILES`). A bare `*.bin` is never a pattern. A cached record at a broader (superset) scope answers a narrower request offline; the reverse does not.
- **Why.** A bare snapshot fetched every format a repo publishes (pickles, Flax, TF, ONNX, GGUF, `original/`). MLX loaders glob safetensors only. CT2 weights are `model.bin`. The superset rule keeps repos cached in full recognised offline. Dropping `.bin` beside `.safetensors` needs the repo listing, which the offline check cannot reproduce, so it was deferred.

## D1309: New frontend vs old server: `/api/health` 404 falls back; an unacted restart is `stuck` (2026-10-05)
- **Decision.** Only a 404 from `/api/health` means "up but older than this page": the probe reads `/api/config` and reports healthy. A restart press after which the same-version server keeps answering with no failed probe for 20 s ends in a terminal `stuck` stage that tells the user to quit and reopen, with no second "Restart now".
- **Why.** After an update, the old v0.6.2 server served the 0.6.5 frontend from disk. Its health probes all 404'd, so the page claimed the server was down while it answered 200. The old window could not route `fused-render://relaunch`, so the press did nothing. The old process cannot be patched, so the fix belongs in the new frontend.

## D1310: The Claude chat backend runs in the server (`claude_agent/`); iframe page deleted (2026-10-05)
- **Decision.** One in-process agent module serves an allowlist of 17 actions on its own 8-thread pool, with a 2-thread control lane for cancel/decide and per-action timeouts. The session host is spawned via posix_spawn (`close_fds=False`, no cwd/start_new_session) and calls `setsid()` itself. `templates/claude/` keeps only a registry marker, `condition.py` and the icon. agent.py still never imports `fused_render`.
- **Why.** Every ~400 ms poll spawned a fresh interpreter through `/api/run`, the server's largest source of churn, and several drifting copies of agent.py ran at once. The marker keeps every gate keyed on mode `claude` working. Rejected: admission control on `/api/run` (still one interpreter per poll), and anyio's default pool, which would starve `/api/health` (D1307). Forking in the server makes PROJ's atfork handler crash the child.

## D1311: Lean `open` apps schedule tasks machine-wide, with locked writes and watcher stamps (2026-10-05)
- **Decision.** Owner: the `machine-duties` lease holder fires every app's tasks; catch-up is unchanged, with no lateness cap. Every schedule write takes a cross-process flock beside `scheduled_messages.json`. Entries carry `watcher_pid` and a 30 s `watcher_at` heartbeat, and a sweep skips entries with a live, fresh watcher. Orphans are re-adopted while the Claude run still answers. Every lean process parks a lease waiter from startup. `.core-templates` staging is locked.
- **Why.** Concurrent create and cancel lost entries. Pid alone is untrustworthy because pids are reused. The setsid-detached Claude child outlives a dead leader. Concurrent first launches `rmtree`d live `.core-templates`. Per-app leadership filtering was rejected because the owner chose machine-wide.

## D1312: Lean scheduling: an orphan close cannot abort dispatch; heartbeats do not reload pages (2026-10-05)
- **Decision.** Tests hide real credentials and stub the share shim. A failed hardware probe ends the hardware wait at once. Orphans resolve in a separate per-entry try step BEFORE the busy-session read. The store watcher compares a digest that excludes `watcher_at`.
- **Why.** Suite runs on signed-in machines left hanging `_fused_share_app.py` processes. An `OSError` while closing an orphan aborted dispatch. Resolving first frees a session for a follower in the same pass; resolving after dispatch would delay it a tick. The 30 s heartbeat had been triggering full reloads everywhere. Heartbeats stay in the store because H2's sweep reads them from the entry.

## D1313: Windows CI: POSIX-only scheduling checks skip by name; lease tests use a neutral rival (2026-10-05)
- **Decision.** The spawn-in-flight pid check and the dead-watcher sweep stay deliberately POSIX-only, and their tests skip on Windows with that reason. Lease tests take their rival lock via `tests/_lease_rival.py` (fcntl or `msvcrt`). Pid probes in tests use `tasks_watch._pid_alive`, not `os.kill(pid, 0)`.
- **Why.** Ten of eleven failures were test premises, not production bugs. `os.kill(pid, 0)` fails on Windows. The shared rival exercises the real Windows locking path.

## D1314: Linux native app windows come from a separate GTK3 + WebKit2 4.1 window-host process (2026-10-04)
- **Decision.** The supervisor spawns `supervisor/_linux/window_host.py` and drives it over a unix socket. Any failure falls back to browser tabs via `xdg-open`, logged once, and a crashed host is never respawned. The host starts whenever the platform can run one and reads `native_windows_enabled` from `prefs.json` itself. A refused `set_enabled` fails the pref PUT (409). GTK/WebKit are system libraries, never bundled. `PyGObject>=3.48,<3.51` lives only in `[linux-desktop]`, and the AppImage build fails if GTK/WebKit libs land in the bundle.
- **Why.** GTK needs a process's main thread (the supervisor's is its event loop), and a WebKit or GTK crash must not take down the server. Not respawning avoids restart loops. The host must not import fastapi. The `<3.51` ceiling keeps girepository-1.0 for Ubuntu 22.04. Wayland ignores window moves, so only size is restored there.

## D1315: App Doctor stops showing yellow for everything (2026-10-05)
- **Decision.** The `generated` check honors gitignore, and `__pycache__/` joins `_GITIGNORE`. With auto-sync on and the default branch, unpushed or behind commits PASS (a standing sync failure FAILs), and a passing behind row shows no manual Pull. `pyproject` is SKIP for apps with no `.py`. A new `info` severity (missing README or pyproject) never changes `ok` or the header dot.
- **Why.** All 44 apps on the dev machine showed yellow, so users ignored the dot. A manual Pull would race auto-sync. Skipping gitignored dirs during the Python scan was rejected because it needs a second oracle query per directory.

## Hub catalog builds run in a child process and stream pages to parquet (undated)
- **Decision.** Catalog pool builds and delta refreshes run in `python -m fused_render.ai.hub_catalog_worker`, spawned like the index runner. The parent computes the format union, and the token is resolved in the child, never on argv. `PoolWriter` streams each page into a temp parquet that is renamed into place under `store_lock`, so an abort, a 429 or a killed child leaves no pool and no manifest entry. Delta refreshes stream too.
- **Why.** About 2 GB of a 3.1 GB idle footprint was pymalloc arenas left by the in-server build (105k raw Hub rows), and fragmented arenas never return to the OS. Streaming cut peak RSS from 2185 MB to 164 MB.

## D1316: Notifications: one-line titles, fold by app, clickable rows, workers inherit the page (undated)
Reverts D596.
- **Decision.** `.dl-title` is one line with an ellipsis and a full-title tooltip, reversing D596's two-line wrap. Finished jobs fold by the server-derived `Job.app`, ignoring the reporter's `group` and the burst gap; the popup path keeps `groupJobs`. Every row opens its page or app folder, falling back to the Activity panel. Every `.py` run exports `FUSED_RENDER_PAGE`, so detached workers send `X-Fused-Page`.
- **Why.** A worker's jobs arrived with no page, so five rows from one app had no caption and could not be clicked. Rejected: a body-carried `page`/`app` (forgeable; the header path exists), and changing `groupJobs` (popup suppression depends on its burst rule).

## D1317: The explorer shows a `↑N` badge on entries touched by unpushed commits (2026-10-05)
- **Decision.** `git_status.listing_unpushed` runs one `git log @{upstream}..HEAD` in the listed folder and sets `git_ahead` (commits touching the entry or anything under it, each commit counted once). The badge renders only on clean rows. Only the containing repo is probed, nested repos never; there is no badge without an upstream; any git failure means the field is absent, never an error.
- **Why.** One call gives a fast bail when there is no upstream. A dirty mark takes precedence over the ahead count.

## Text models are grouped by use case: writing, coding, reasoning (2026-10-04)
- **Decision.** Curated text rows are hand-tagged with `useCases` and other models get a name heuristic. A model lists under its FIRST tag, so every curated list keeps a row leading with each use case. The Playground also offers the first curated row of each use case, downloaded or not. Scope is categorization only: starred picks, `thinks` tags, `?uc=` and Home chips were removed. Text lists may hold six rows.
- **Why.** Without a leading row per use case, Deep reasoning was empty on typical installs. The Playground's downloaded/recommended-only filter showed only Writing & chat.

## D1318: The terminal drawer holds several terminals; a busy one gets a new tab, not the clipboard (undated)
- **Decision.** VS Code-style tabs, one per pty. A request goes to the active terminal; on 409 a new terminal opens in the request's cwd and takes the command. Only a failed create copies to the clipboard, and it never chains a third terminal. Tabs are named after the command's program or the shell, with no numbering. Only the active tab's view is mounted (scrollback replay on switch). Tab ids persist, and a transient list failure never shrinks the persisted list.
- **Why.** After one "Continue in terminal", Claude's TUI owned the single pty, so every later continue was only copied. Numbered labels renumber on every close. Hidden mounted xterms measure 0x0 and need refits that cannot be tested headlessly.

## D1319: Terminal: opaque background, pty born at a guessed size, bundled Nerd Font (undated)
- **Decision.** The theme background is the resolved `--bg`, not transparent. `POST /api/terminal` takes optional `rows`/`cols` (from the last fit, else an estimate) and applies them before spawn. The terminal uses a bundled JetBrainsMono Nerd Font Mono with `font-display: block` and waits for the font before building xterm. `@xterm/addon-ligatures` is not used.
- **Why.** xterm paints transparent as black unless `allowTransparency` is on, which costs the fast path. Session creation happens before any xterm exists, and the drawer owns ids, so the view cannot create sessions. xterm measures the cell once at `open()`, so a late font causes a reflow. The ligatures addon cannot see web fonts in a browser and needs Node or a permission prompt.

## D1320: The terminal never fits, remembers or resizes from a 0x0 container (undated)
- **Decision.** Fit and remember the size only when the container has a real box (`terminalFit.ts`); drop resizes while it is not laid out; re-fit on socket open and on becoming visible. A multi-tab reattach `%` artifact is deferred as unproven.
- **Why.** With a 0x0 box, `fit()` is a no-op and xterm keeps 80x24, which was then remembered and used to create the next tab's pty.

## D1322: An in-app restart restores the native windows and tears down on tighter budgets (2026-10-06)
- **Decision.** Before closing windows, a relaunch snapshots their path+query to `relaunch-windows.json`. The successor consumes it once (age-bounded) and reopens them through `_open_target`. A relaunch-initiated quit runs the same ordered teardown on shorter budgets (`fast`); a normal Quit is unchanged. At startup, automount force-unmounts a wedged mount that no live rcd serves.
- **Why.** `fused-render://relaunch` closed every window, the successor opened none, and the restart took 8.7-13.2 s. Mounts left by an unfinished unmount answered ENOTCONN and could only be healed by a manual Reconnect.

## D1323: The rclone mount feature is removed entirely (2026-10-06)
- **Decision.** All mount code is gone: rcd lifecycle, NFS/cmount, serves, s3/gcs signing, prefetch, the Mounts page, OAuth, `is_mount_backed` (no stubs) and the related env vars. Remote storage is not a fused-render concern. A temporary once-per-home shim (`legacy_mounts_cleanup.py`, startup hook only) stops our rcd, force-unmounts by name and deletes only our own state and cache. `rclone.conf` is never touched.
- **Why.** Mounts were the largest source of wedged servers (kernel NFS stalls, handle cache, atfork spawns), and templates carried mount-vs-local branches despite the mount-agnostic rule. An always-False stub would keep that branching alive. `rclone.conf` holds the user's credentials and may be used by hand-run rclone. Delete the shim after a release or two.

## D1324: A restart keeps its windows up, and the successor reopens them before its server is ready (2026-10-06)
- **Decision.** On relaunch only, `make_windows_quit` snapshots URLs and saves frames but does NOT close windows; they show `RestartOverlay` until `os._exit`. Ordinary quits still close first. The successor reopens snapshot windows early with a static "Restarting…" page and navigates them once the server is up. uvicorn and the server imports are deferred until after the windows open. The relaunch poll interval is 0.05 s; the 1.0 s settle is unchanged.
- **Why.** Windows vanished at the press and returned only about 18 s later; the requirement is windows back within 4 s with no gap. Close-first exists so destructors run safely under AppKit `exit()`, and a relaunch ends in `os._exit`, so it is safe to skip. Closing "at the very end" would need a main-thread hop.

## D1325: The DMG bundles numpy's `macosx_11_0_arm64` (OpenBLAS) wheel; minos floor 13.0 (2026-10-05)
- **Decision.** `build_dmg.sh` force-reinstalls the resolved numpy version as an explicitly downloaded `macosx_13_0_arm64`-compatible wheel (FATAL if there is none). `MINOS_FLOOR` is 13.0, and `LSMinimumSystemVersion` stays 11.0 at the user's direction.
- **Why.** pip picks the wheel tag from the build host's OS, and `MACOSX_DEPLOYMENT_TARGET` does not steer it, so numpy's minos-14 Accelerate wheel was the only bundled file above 13. Losing Accelerate for OpenBLAS is not a visible cost here (numpy is used mainly through pandas).

## D1326: Terminals are shared with Claude through on-demand VT text and MCP tools (2026-10-06)
Superseded by D1327 (its "Partial" bullet only).
- **Decision.** `GET /api/terminal/{sid}/text` renders scrollback through pyte on demand. The permission MCP server adds `terminal_list` and `terminal_read` (pre-allowed) and `terminal_send` (not pre-allowed). Shell integration (OSC 133/7/633 via zsh/bash shims) is applied in the pty registry, not in `resolve_profile`. The tools appear only when agent.py stamps `FUSED_RENDER_TERMINAL_ORIGIN` (POSIX only).
- **Why.** Rendering on demand costs about 0.3 s per read and nothing per byte. Typing into a user's terminal needs a permission card.

## D1327: The Claude tab is a read-only log view fed by a CLAUDE_CODE_SHELL_PREFIX wrapper (2026-10-06)
Supersedes D1326 (its "Partial" bullet).
- **Decision.** `claude_shell_prefix.sh` passes anything that is not a Bash-tool command (MCP stdio, hooks) through via a transparent `exec`. Bash-tool commands are teed into per-command log files keyed by chat id. The server lists them as read-only `kind: "claude"` terminals: input dropped, DELETE refused, Stop TERMs the wrapper's process tree. The prefix is set only on POSIX, only for a safe id, and never over a prefix the user exported.
- **Why.** The prefix wraps everything the CLI spawns, so non-Bash traffic must stay byte-transparent. Every turn is a new run dir, so the log is keyed by chat. Stop walks the tree because the wrapper's pgid can be the CLI's own group.

## D1328: Ask Claude on a terminal selection, and Fix with AI on a failed command (2026-10-06)
- **Decision.** A selection shows an "Ask Claude" pill (Cmd+L on macOS, Ctrl+Shift+L elsewhere), and the selected text goes in the prompt. A nonzero exit other than 130 shows "Fix with AI" until the next command; it is not offered on the Claude tab. The logic lives in `terminalAi.ts`. `claude_cmd_log` spawns use the posix_spawn-safe shape.
- **Why.** Plain Ctrl+L must stay the shell's clear-screen, and Ctrl+C should never nag. TerminalView is untested, so testable logic lives outside it. A fork() with libproj resident crashes the server.

## D1329: Terminal asks render as a chip plus a selection block in the chat (2026-10-06)
- **Decision.** Terminal prompts keep their raw text on the wire and in transcripts. Only the user bubble parses them (`parseTerminalAsk`) to draw a terminal chip, the selection and the words.
- **Why.** The model needs the id line and fences, so this is presentation only: the server never sees a different string.

## D1330: Restored transcripts strip a leading terminal hint (2026-10-06)
- **Decision.** `_history` also calls `_strip_terminal_hint`, which removes only one `<terminal-hint>` block at the very start of the text, so a tag typed mid-message survives.
- **Why.** Contrary to D1326's claim, restore never stripped the hint, so reopened chats showed it raw and the D1329 chip never rendered.

## D1331: Restore strips a hint behind any leading block; Fix with AI needs a command that ran (2026-10-06)
- **Decision.** `_strip_terminal_hint` walks the leading machinery blocks in the same order `_with_terminal_hint` inserts them. `reduceShellOsc` honors `133;D` only after a `133;C`, matching the server parser.
- **Why.** A hint behind a pane-shot block still showed. The shims emit `133;D` on the first prompt, so a nonzero `$?` from rc files showed a Fix pill for a command nobody ran.

## D1332: Command-log wrapper and shell-shim hardening (2026-10-06)
- **Decision.** `.meta` is written before `.cmd` (tmp+mv). Logged commands launch under `set -m` with default SIGINT. Commands run only under bash/zsh/sh (`$SHELL` is otherwise ignored). `_shim_root` reuses a directory only if we own it, it has no group/other write, and its shims are byte-identical; otherwise it falls back to a private `mkdtemp`.
- **Why.** A listed command must always have its meta. Async jobs in non-interactive sh inherit SIG_IGN that children cannot undo. fish broke MCP servers and hooks. A foreign or writable shim dir is a hijack risk.

## D1333: `_spawn_env` reuses the per-chat command-log dir instead of re-creating it (2026-10-06)
- **Decision.** An existing `CMD_LOGS/<chat_id>` is adopted only after `_require_private` plus a no-`0o077`-bits check. Any other failure still returns the env without the prefix.
- **Why.** The dir outlives a host (reap, resume, respawn). The exclusive mkdir raised `FileExistsError`, which dropped the prefix, so the Claude tab silently stopped recording.

## D1335: Colour presets are orthogonal to light/dark Appearance (2026-10-07)
Superseded by D1342 (its "runtime never learns about presets" rule).
- **Decision.** A preset (`default`, `high-contrast`, `midnight`) is a separate `data-theme-name` attribute on the shell `<html>` (`fused-render:theme-preset`). `data-theme` keeps meaning the light/dark base, and each preset has both variants. Phase 1 restyles only shell tokens; views, templates and runtime.js see only light/dark. Claude chat surfaces alias shell tokens, keeping the orange accent. `--status-progress` follows the accent, giving one yellow per theme. The annotation layer stays literal.
- **Why.** Every existing `=== "dark"` consumer keeps working untouched. Nord and Solarized were dropped to avoid maintaining presets nobody asked for, and stale ids fall back to default. The annotation layer injects into the app's own document, so tokens would leak.

## D1336: Prune the frozen stdlib zip too: the zip half of D266(d) (2026-10-08)
Extends D266.
- **Decision.** `scripts/_prune_stdlib_zip.py` (build step 4a, before codesign) strips `_distutils_hack/`, `setuptools/`, `pkg_resources/`, `distutils-precedence.pth` and `jaraco/__init__.py[c]` from py2app's `python312.zip`, making `jaraco` a namespace package.
- **Why.** That zip sits on every venv's base `sys.path` ahead of site-packages. 0.6.22 broke every uv source build with "No module named 'jaraco.text'". Deleting `jaraco` outright was rejected because keyring needs `jaraco.classes`/`context`/`functools` at runtime.

## D1337: A Dock click focuses an existing window instead of opening a new Home (2026-10-08)
- **Decision.** Superseded 2026-10-11: a Dock click raises the **Home** window, or opens one if none exists; the launcher's Home row / ⌥0 does the same, and `reopen` delegates to `focus_or_open_home`. The original D1337 raised the most recently used window. File → New Window still opens a new one.
- **Why.** Opening a fresh Home on every Dock click is not how Mac apps behave, and it piled up windows (SPEC DM-5 already described focus). This reverses the earlier "Dock is a new-window door" choice.

## Home grid units are half cells (layout v4) (2026-10-08)
- **Decision.** The Home grid has 8 unit columns (`GRID_COLS` 8, `MAX_ROWS` 128) and `dims()` works in units; v3 layouts are doubled on read, so old layouts render identically. Drag snaps to the nearest half inside the hovered cell, Alt+Arrow steps one unit, and Tidy up repacks on whole cells.
- **Why.** Finer placement without changing how existing layouts look.

## Home widgets resize by edge drag; a custom footprint derives its size preset (2026-10-08)
- **Decision.** A widget keeps its `size` preset (which drives content) and may also carry an explicit `cols`/`rows` footprint in units. A custom footprint derives `size` as the largest preset that fits. A footprint equal to a preset stores only the preset, and a size chip clears the override. The minimum is the source's smallest preset; the maximum is 8 units tall. The server enforces the same bounds.
- **Why.** Content stays preset-driven while the tile size is free.

## Home card and icon strips do not scroll-snap (2026-10-08)
- **Decision.** `.hw-cards` and `.hw-icons.is-strip` have no scroll snap, not even proximity snap (a first step had replaced mandatory snap with proximity). Aligned paging happens only through the ‹ › buttons (`scrollBy`).
- **Why.** Mandatory snap on ~385px cards made trackpad scrolling janky. CSS snapping has no speed threshold, so even proximity snap pulled slow gestures back to the starting card.

## Edit-mode stand-ins reuse the real control (2026-10-08)
- **Decision.** Edit-mode stand-ins for the bare widgets (search, build) reuse the real control's markup and classes and do not stretch. Their hover highlight sits on the control's own border, not the widget frame. Build an app fills its frame in edit mode, so the composer box matches the footprint.
- **Why.** A flex-stretched 999px pill rendered as an oval, nothing like the control. Since layout v5 the frame is transparent and larger than the control.

## Fused Apps widget `sort` is a special-cased field, not an options bag (2026-10-08)
- **Decision.** The Fused Apps widget carries `sort` (opened by default, updated, name) as a third special-cased field beside `folderId`/`appPath`. `opened` uses the recents fast path; `updated` and `name` read the hub catalog snapshot and hydrate only the slice.
- **Why.** Two sources with one setting each is not yet a pattern. The recents stores cannot answer updated or name ordering.

## Search and Build widgets have a fixed, content-derived height (layout v5) (2026-10-08)
- **Decision.** Search is 1 unit and Build is fixed tall (later 4 units, growing stored v5 layouts in place via `growFixedRows`), regardless of preset or drag; size presets mean width only. The v4→v5 migration collapses only the rows the shrink vacated. Build renders the same block (headline, centred 760px composer, chips) in both modes.
- **Why.** Their content never grows with the footprint, so extra height was dead space in edit mode and collapsed inconsistently in view mode. Rows the user left empty on purpose stay.

## View mode renders no spacers for empty rows (2026-10-08)
- **Decision.** View mode renders no spacers for empty rows, and Build renders as a centred hero. The "Workbench" default layout adopted here (search, build, a bots/index/tasks row, apps, recents) was later removed as a preset (2026-10-09). Saved layouts are not migrated.
- **Why.** Spacers made 84px voids that split the page into bands.

## D1338: Claude drawer tabs close manually and vanish when the turn ends (2026-10-09)
- **Decision.** `DELETE /api/terminal/claude:<chat>` writes a `.dismissed` marker (409 while a command runs). `session_host` writes `.turn_ended` at turn end and on session exit. A non-running chat is hidden when a marker is at least as new as its last command, so a newer command brings it back. The 2 h window and the cap of 8 remain as the fallback, and × shows only while nothing runs.
- **Why.** The read-only tab had no close button and lingered for 2 hours after its last command.

## D1339: One shadcn dialog shell and size for bots; Skills and Routines become Settings sections (2026-10-09)
- **Decision.** `dialogs/shell.ts` defines one fixed size (880 × min(760px, 90vh)) for Settings, Browsers, New bot and Usage; confirms are content-height on the same skin. The legacy `.modal .box` CSS is deleted. Skills and Routines are Settings rail sections whose ops post at once and never dirty Save. The face picker is a popover.
- **Why.** There were two skins and five sizes, the Skills box overflowed the window, and playbooks "could not be found" because Skills sat only in a preview menu. Rejected: standalone Skills/Routines dialogs (the same menu the owner could not find); content-sized dialogs (the ask was one size); nesting the confirm in each opener (it is called with no dialog open).

## Home is one fixed grid; sizing lives on the tile card (2026-10-09)
- **Decision.** A unit row is a fixed 52px in both modes and grid children clip. Lists and board lanes re-measure (`useFitCount`) to fit their tile. Formats that cannot fit a size are not offered there (`FORMAT_MIN_ROWS`). The Change card shows each size and disables the ones with no room; the add sheet has no Size row.
- **Why.** Content-sized rows let a tall list stretch its neighbours, and edit and view disagreed. A grid mini-map was rejected because the card shows the space where the tile actually sits.

## The Add widget sheet is a gallery of (source, format) variants at real tile size (2026-10-09)
- **Decision.** One card per (source, format) at its default size, drawn with the real widget body and added on pick; only folder and page keep a target picker. The footprint is a caption ("Board · 2×2", "Full row"/"Half"/"Small"). Previews are inert, built at the live `.hw-grid` column width with 52px rows, and share one scale (the earlier fixed-unit, 0.5-scale wording is superseded). New widgets take default options, and the Change card edits them.
- **Why.** The user pointed at the macOS widget gallery and asked for variants as separate widgets. Sizing already lives on the Change card. One shared scale makes a 1x1 read like the tile it adds.

## Home cards fill the tile and drop their body when short (2026-10-09)
- **Decision.** Under `.hw-cards`, a card fills its tile (`container-type: size`). The body crops to the leftover height and is hidden below 120px, leaving a header-only card. The "+N more" line renders only when it fits. The Apps page and file browser cards are untouched.
- **Why.** Cards in a 120px tile were about 260px tall and spilled past it, showing a header and a sliver of preview.

## Home presets: Workbench removed, Legacy trimmed, Mission control's small tiles fixed (2026-10-10)
- **Decision.** Workbench is removed from `PRESETS`; matching saved layouts read as custom, with no migration. Legacy drops the AI Playground card. Mission control keeps its previous layout, but its small tiles become a 1x1 bots count and 2x2 sessions/recents. The open-tasks-only rework and the `show` passthrough were reverted.
- **Why.** The user preferred the previous Mission control. Its only fault was unusable small tiles (a list showing one bot, header-only cards), so those were fixed rather than the layout replaced.

## Focus posture is keyed on layout shape; added tiles dock on a bottom shelf (2026-10-11)
- **Decision.** `hasFocusPosture` holds when a search widget sits on row 0 (any width, by the user's later decision) and a full-width build is at (0,1). The grid keeps a grid; the build's rows absorb spare height, so the composer centres and later tiles dock at the bottom. With no spare height the page scrolls.
- **Why.** Keying it on `matchPreset === "focus"` meant adding any tile made the composer jump up. The user picked the bottom-shelf variant over centring the composer and tiles together.

## Fused Apps tiles: icons fit one cell and are the default; cards need two cells (2026-10-11)
- **Decision.** `FORMAT_MIN_ROWS` is per source then format: apps cards need two cells, and other sources' cards keep one-row (header-only) sizes. Bookmark folder icons keep a two-row minimum, and a one-cell folder-icons tile loads as a list. New apps tiles are icons. Saved tiles are not flipped, except a one-cell cards tile, which loads as icons without moving.
- **Why.** The user's decision. Saved layouts are preserved, and only footprints a format cannot draw change format.

## File search comes in three widths (2026-10-11)
- **Decision.** The Change card offers Size for search (4x1, 2x1, 1x1) but not for build. At 2x1 and 1x1 the All files button is hidden and the placeholder truncates with an ellipsis.
- **Why.** The spec already allowed these widths; only the UI hid them.

## D1340: MLX text resets the prompt cache when any entry cannot trim (2026-10-11)
- **Decision.** `generate()` uses a fresh `PromptCacheState` when any cache entry lacks a callable `trim` or reports `is_trimmable()` False (`_cache_trimmable`, duck-typed and recursive). Otherwise the state is kept for prefix reuse.
- **Why.** Qwen3.5's recurrent `ArraysCache` cannot be rewound, and mlx-vlm 0.6.16 called `trim` on it anyway, raising when a different prompt followed. Rejected: special-casing reuse for hybrid models, which is more code for no gain since the Playground sends an empty history.

## D1341: Bots: a bot owns Chrome windows, not tabs; sleep is per bot (2026-10-11)
- **Decision.** A tab belongs to a bot iff Chrome (`Browser.getWindowForTarget`) puts it in one of the bot's windows (`cache/bots/<id>/window.json`) or its opener chain leads there. There is one path for every bot and no claiming. Windows no built bot owns are closed as orphans after a 30 s grace. Sleep closes only the bot's own tabs, Chrome quits when no bot has a window, and wake restores the whole window.
- **Why.** Shared bots saw each other's pages because tab-id claims at attach time were guesses that broke across restarts. The owner wants one Chrome process (shared logins), independent bots that never see each other's tabs, and tabs remembered across restarts. Rejected: one Chrome per bot with CDP cookie sync (loses localStorage/IndexedDB); disk-aware tab lists (still a guess); freezing pages as sleep (keeps memory).

## Home: add widgets in any column from an open row of + cells (2026-10-11)
- **Decision.** In edit mode at full width, the row below the last widget shows one dashed "+" cell per column. Each opens the gallery aimed at that spot (`addWidgetAt`), and entries that cannot fit are disabled with "No room here". The narrow reflow keeps the single Add tile. Adds of a folder without `folderId` or a page without `appPath` are refused.
- **Why.** The user wants to place a widget left or right, not only at column 0. Rejected: drag-to-place (the grid does not move tiles in edit mode) and a column picker in the sheet (one more step).

## D1342: Views get the shell palette as a fixed `--fused-*` token set (2026-10-12)
Reverts D1335 (its "runtime never learns about presets" rule).
- **Decision.** A view that opts in (`<html data-fused-theme="shell">`) receives 13 `--fused-*` properties plus `data-fused-theme-name`. `runtime.js` copies them from the nearest same-origin ancestor and re-applies them through a MutationObserver, never by reload (D134). Empty values are removed so author fallbacks apply. The runtime knows only the token NAMES, never palette values. Skills now default simple apps to `var(--fused-x, fallback)`.
- **Why.** Presets reached only the shell, so generated apps could not follow Midnight or High contrast. This reverses D1335's "runtime never learns about presets", but holding no values means there is no second copy to drift. Standalone views get fallbacks only, which still gives correct light/dark.

## D1343: `capture.audio` records system audio: Core Audio tap on 14.2+, ScreenCaptureKit below (2026-10-12)
Amended by D1344.
- **Decision.** `fused.capture.audio({source: "mic"|"system"|"both"})`. On macOS 14.2+ it uses a private global `CATapDescription` behind an aggregate device; `"both"` adds the mic as a sub-device on the same clock. On 13.0-14.1 it falls back to an audio-only SCK writer (needs Screen Recording); below 13 it is unavailable. `device` is honoured only for `"both"`. Windows and Linux refuse system/both in audio mode and point to screen recording.
- **Why.** System audio used to require a screen recording and the Screen Recording permission just to transcribe a call. The tap needs only "System Audio Recording Only" and no display, and one clock means no ring buffer or drift handling of our own. A denied tap delivers silence, not an error, so a recording of at least 1 s that heard nothing returns a `warning`, not an error: the file is valid and the usual cause (a quiet Mac) is not a failure.

## D1344: Hardening the ScreenCaptureKit audio route for macOS 13.0-14.1 (2026-10-12)
Extends D1343.
- **Decision.** A failed tap start tears down without masking the real error. `probe()` decides the route with `_use_tap()`. The SCK route warns when nothing was heard after 1 s: zero buffers means "quit and reopen after granting Screen Recording", silence means nothing was playing. A missing grant raises one sound-specific message ("only sound is recorded, no picture"). The docs state that relaunch is needed and that ALL system sound is recorded.
- **Why.** A macOS 13 tester is a hard requirement, and this is the only route 13.0-14.1 gets. macOS offers no preflight to distinguish the cases, so they are warnings on a valid file.

## D1345: Audio recordings can pause, and a floating recording pill shows while one runs (2026-10-12)
- **Decision.** On macOS a Notion-style pill (meter, pause/resume, stop) polls `GET /api/capture/{id}/state` every 100 ms; nothing pushes. Pause/resume/level are optional per-route hooks, and routes without them answer 409. Paused time is excluded from `seconds` and `maxSeconds`, with a `MAX_MAX_SECONDS` backstop. The SCK mux route drops buffers while paused and shifts later PTS, leaving no silent hole. The pill shows only for audio sessions, and hook failures are swallowed. The panel is nonactivating, on all Spaces, and never Transient.
- **Why.** macOS 13 users are a hard requirement, so pause must work on every route. A pill must never break a recording, and a forgotten pause must not hold a file open forever.

## D1346: Pill pause holds until the server agrees; mic buffers are metered in their own format (2026-10-12)
- **Decision.** The pill keeps the clicked pause state, with the button disabled, until the server agrees or 2 s pass. Mic buffers are metered according to their ASBD sample format (int16/int24/int32/float32), not assumed to be float32.
- **Why.** The next poll flipped the button back, and a fast second click sent `pause` twice. Reading int PCM as float32 gave wrong levels.

## D1347: The tap "both" mix upmixes a mono mic per frame; pause/resume serialize per session (2026-10-12)
- **Decision.** `_darwin_tap` uses `upmix_mono_to_stereo_interleaved` (L=R per sample), while the SCK mux path keeps the planar upmix. `_set_paused` holds a per-session `pause_lock` around the check, the backend call and the clock update.
- **Why.** The tap buffer is interleaved, so the planar upmix played the voice at double speed. Without the lock, a concurrent pause and resume could leave the backend and `session.pauses` disagreeing.

## D1348: Pause/resume hardening: strict lock, no resume after stop, warning survives stop error (2026-10-12)
- **Decision.** `_set_paused` re-checks under the native lock that the session is still live, and it uses `_native(strict=True)`, which raises "recorder is busy" instead of running unserialised. If stop fails and a warning exists, the warning leads the error. The mux re-checks `paused` under the ring lock before pushing mic buffers.
- **Why.** A resume racing stop could overwrite a finished take. The "grant Screen Recording and reopen" advice must not be lost to a stop error. A stale buffer could land after the pause cleared the ring.

## D1349: Recording pill styled after Notion's; the meter responds to speech (2026-10-12)
- **Decision.** The pill shows no elapsed-time text (it moves to a tooltip). The meter is five horizontal bars. The frontend applies `sqrt(level)` with fast-attack/slow-release smoothing, while the backend `db_to_level` is unchanged.
- **Why.** Normal speech maps to 0.0-0.3 on the linear dB scale, so the meter barely moved and dropped to zero between polls.

## D1350: Recording pill resized to Notion proportions, with a soft shadow (2026-10-12)
- **Decision.** The pill is 44x152 with contents scaled about 0.75, and a soft layered shadow replaces the hard ring. The window carries a 14 px margin on every side.
- **Why.** The margin keeps the shadow from being clipped.

## D1351: `fused.bots`: an app page sees the bots and gives one a message, with images in the prompt (2026-10-12)
- **Decision.** A `fused.tasks`-shaped namespace over its own routes (light roster, `app_send`/`events`/`stop`), all 403 while `bots_enabled` is off. The via is kind `app` with addr `<app key>:<call id>`, minted server-side from `X-Fused-Page`. An app message is NEVER an approval verdict (`is_outside`; botsend loses that power too). Super Bot is reachable under the phone posture, so every write asks on a card. A busy or taken-over bot answers 409 before any event is written. Images go into the model turn, scaled to 1568 px.
- **Why.** Owner-approved. A page naming its own app is spoofable. An app's "yes" could otherwise approve its own risky action. Adding `app` to `is_local` would let any page run shell commands. Writing first leaves orphan lines on refusal. Rejected: `?lite` on the existing route, and server-side turn rows.

## D1352: `fused.capture.audio` records natively on Linux over PipeWire's pulse layer (2026-10-12)
- **Decision.** Linux audio uses `pasimple`/`libpulse-simple.so.0`: one stream per source, the default monitor as master clock for "both", `fragsize` pinned to the chunk, and live mono 48 kHz WAV output. Pause keeps streams draining. `available()` proves reachability by connecting to the pulse socket. A stream that fails to open is an error, never silent. The mic falls back to the browser only when native capture is unavailable. Screen recording stays in the browser.
- **Why.** PyAV supports only ALSA input (a dead end under pipewire-pulse) and its wheel is ~130 MB. sounddevice wheels lack libportaudio. pasimple needs no build or bundled library. The default fragsize blocked about 2 s per read. A stale socket file looks live, and reopening streams on pause could lose audio.

## D1353: EmbeddingGemma 2 embeds sound and video by path, not only pictures (2026-10-13)
- **Decision.** `fused.ai.embed({paths})` on the unified encoder accepts audio and video files alongside images, into the same 768-dim space. The extension alone decides the kind (`media_kind`), and unlisted extensions are read as images. One refusal (`unaccepted_media`) names the model and the file, and is used by the route and both workers. Catalog flags `acceptsAudio`/`acceptsVideo` fail closed. Decoding uses the processor's own loaders. No ffmpeg is shipped. Mac only.
- **Why.** The model has an audio tower that was nulled at load. The extension is the one fact an author can see and act on; sniffing bytes would let a mislabelled file embed with a confident wrong vector. Documents stay a caller-side conversion, not a silent zero. The ONNX runner has no EmbeddingGemma 2 export.

## D1354: `fused.ai.vision`: one verb for image understanding, with tasks per model (2026-10-13)
- **Decision.** One capability whose calls take a `task`. Each model's recipe lists the tasks it answers; with no `model`, the first suggestion answering the task is used. One reply shape (0-1 coordinates, `score` null when absent). Moondream 2 runs via transformers `trust_remote_code` pinned to a reviewed commit, and the loader refuses any other snapshot. No MLX, GGUF or Photon; `accelerate` is not used. Apple Silicon only.
- **Why.** A detector (Grounding DINO) and a VLM (Moondream) can share one capability. Unpinned `main` would run whatever the owner pushes next (CWE-494). mlx-vlm and llama.cpp drop Moondream's region head, and Photon corrupted output on M5. `accelerate` saves about 1 s of loading but costs about 1.7 s of import.

## D1355: Chat worktrees are git worktrees fused-render creates, opened as folder chats (2026-10-13)
- **Decision.** fused-render runs `git worktree add` at the CLI's own location (`<repo>/.claude/worktrees/<name>`, excluded via `.git/info/exclude`) instead of using `claude --worktree`. Only managed worktrees can be removed, and a dirty one only with a second, forcing click. Failed adds are undone. Symlinked `.claude` paths are refused. Requests get one deadline and their own 2-thread executor. A file chat maps to the same file in the other worktree, else to its root.
- **Why.** Chats are keyed on cwd everywhere (session munge, Tasks, queue, resume); the CLI flag would move cwd and make `--resume` ambiguous. A cloned repo could commit a symlink to redirect checkouts. Slow checkouts must not starve chat polls. User: file chats "should behave the same as the folder level does".

## D1356: Slash commands: the CLI's list, a disk scan before it exists, six local commands (2026-10-13)
- **Decision.** The CLI `init` row's `slash_commands` is the source of truth (terminal-only ones are dropped), and it is cached per folder. Before any session, a disk scan of `.claude/commands|skills|agents` plus a fixed table of headless-safe built-ins stands in. `/clear`, `/help`, `/model`, `/effort`, `/worktree` and `/tasks` are handled locally. Everything else, including unknown names, is sent verbatim. The menu opens only on `^/[^\s]*$`. The scan opens regular files only and never follows symlinked dirs.
- **Why.** The CLI already answers "no such command", and a second opinion would only be wrong differently. A path like `/Users/...` mid-sentence must stay prose. A FIFO once blocked a pool thread forever.

## D1357: Background tasks are a registry; subagent rows nest under their Agent call (2026-10-13)
- **Decision.** `bg_tasks.json` holds full TaskRecords (kind, status, usage, last summary) in one file with its apply-once byte offset, written atomically under a per-run lock. Monitors keep running through line notifications, and ended records ignore non-terminal patches. Rows with a `parent_tool_use_id` nest one level under their parent, with a synthesized orphan parent if needed. `task_output` is fetched on demand, capped at 64 KiB.
- **Why.** Two files raced: a stale registry overwrote another poll's, and the apply-once offset made the loss permanent. A late `paused` must not resurrect a task. Subagent prose had been mixed into the main reply.

## D1358: Bots on the phone: the iOS app gets a bots list and chat as its own channel (2026-10-13)
- **Decision.** The phone is a channel (`via kind "phone"`), outside like a text, and Super Bot runs its tasks under the phone posture. The phone MAY answer the approval card it shows (seq-stamped, wrong seq → 400), but `Forever` is never offered. It has its own router, `/api/phone/bots`, the only bots prefix the LAN forwards, which stamps `X-Fused-Device` from pairing; `/api/bots` stays 404 on the LAN. The phone UI is web inside the LAN page.
- **Why.** The paired device is the user's own, not a stranger's text. The Mac-screen operations (take-over, profiles, encryption, access) must not reach the phone.

## D1359: Windows support removed (2026-10-14)
- **Decision.** macOS and Linux only: the Windows installer, supervisor backend, capture and clipboard backends, every `win32`/`nt` branch, the extra and the CI jobs are gone. `cli.main()` explicitly refuses on `win32`. File associations and the manifest signer moved to shared modules. Existing installs stop receiving updates.
- **Why.** Owner-approved. Keeping dead branches lets them rot and keeps the Windows CI question alive. The wheel is platform-agnostic, so without the guard the first failure would be a random POSIX import.

## D1360: Index workers no longer pile up: run cap, cancellable lock wait, Arrow-first dir cache (2026-10-14)
- **Decision.** `MAX_CONCURRENT_RUNS = 2` across all roots, cancelled-but-exiting runs included; `DEFER_DEADLINE_S` never overrides the cap. `store_lock` polls, is cancellable and heartbeats. Memory is dropped before compacting. `load_dir_cache` filters in Arrow before `to_pylist()`. Scans use `ProcessPoolExecutor`, so a killed child fails the run. DuckDB gets a memory limit (RAM/8, clamped to 512 MB-2 GB) and spills to disk; `preserve_insertion_order` stays on.
- **Why.** A Mac froze with 44-93 workers at ~800 MB each: nothing capped the total, workers held the whole dir cache while blocked on the lock, and silent waiters looked dead. `Pool.map_async` never finished after a child was killed. Runs serialize on the lock anyway, so a third run adds memory but no throughput. Partitioning depends on insertion order.

## D1361: Bots chat: a bubble with a wide table or code block takes the thread width (2026-10-14)
- **Decision.** "Wide" means a top-level GFM table with 4+ columns or a code block with a line over 80 characters. `md.ts` wraps only those tokens in `.wide`, and replies without one render byte-identically. A bubble with a wide child takes the thread width, while its other children keep the 42rem measure. Short cells don't wrap. Tables over 12 rows are capped behind a "Show all" toggle, and "Copy as CSV" copies all rows. Headers are not sticky.
- **Why.** A 6-column table wrapped short cells inside the narrow bubble while half the pane sat empty. A sticky `th` would pin to the overflow wrapper, not to the thread.

## D1362: Claude chat: worktree visibility, one-line task rows, inline cards, relocated history (2026-10-14)
- **Decision.** Agent calls name themselves while their brief streams (a bounded scan of `input_json_delta`). `worktree_hint` is a poll field read from finalized tool inputs, with exit/remove clearing it. Task rows are one line showing subagent model/effort, and ended rows fade after 5 s (failed rows never hide); there are Stop and Dismiss actions. Answered cards park by their chip in any turn. History follows a session the CLI MOVED on EnterWorktree. `_compose_turn` sends slash commands bare, without the terminal hint or app-state blocks.
- **Why.** "Running a helper agent" said nothing. The CLI moves the transcript and leaves nothing behind, so reloads lost every later message. The CLI runs a slash command only when the turn STARTS with it, and the server is the one place both send paths pass. Task Stop reuses `task_output`'s side lane rather than adding a third pool.

## D1363: Claude chat: files open as an overlay, never a screen switch (2026-10-14)
- **Decision.** `FilePreviewProvider` at the chat root renders one `FilePreviewModal` (a top-document modal framing `/render?path=`) after a stat check. Only "Open in explorer" navigates. Ways in: tool-chip paths, inline `code` in settled replies that stats as a file (never in `pre` or a streaming tail), and artifact rows. Without a provider, callers keep their old behaviour.
- **Why.** Opening a file must not take the reader away from the chat. Navigating away is offered only as an explicit choice.

## D1364: Claude chat: an "Agents & shells" panel, with real context on orphan subagent headers (2026-10-14)
- **Decision.** The background-tasks strip is renamed "Agents & shells", with active rows first, then by kind. A subagent whose Agent call was in an earlier turn is titled from the linked record (description, else "Subagent: <type>") and shows the model label. Identifiers and CSS are unchanged.
- **Why.** "Background tasks" read as one thing although agents and shells differ, and "tasks" in fused-render means Claude sessions.

## D1365: Agents panel and file preview fixes (2026-10-14)
- **Decision.** Panel state resets on runId plus session id. On the landing page the preview provider stays mounted but disabled, so `window.open` is kept. Paused rows are not faded as ended. The task-index subscription lives in ChipHeader, not the memoized chip body.
- **Why.** History-only sessions all have a null runId. Remounting the tree is avoided. Registry updates should not rerender every chip.

## D1366: Side pane full-screen focus mode (2026-10-15)
- **Decision.** Full screen is a persisted store (`fused-render:explorer-side-maximized`, in `platform/lib`) plus a fixed-position class, never a remount. z-index 950 stays under every modal. Esc exits only if nothing else handled it and no modal is open, and closing the pane clears the flag. The folder pane works the same way. In full screen: no close button, the chat's toolbar is portaled into the header, the Screenshot/Comment/Annotate row is hidden by CSS, and the Files pill is removed. The task summary counts live/paused tasks per kind plus "· N failed", and is empty otherwise.
- **Why.** The chat keeps its state because the pane never leaves the DOM. The composer's own Esc must win. Annotations act on a preview that full screen hides. apps/claude may not import apps/explorer.

## D1367: Marketplace: the udf.ai API replaces the GitHub sources (2026-10-15)
Amended by D1368.
- **Decision.** Every GitHub path (API, mirror, `GITHUB_TOKEN`, repo env vars, featured/category tables) is deleted; one seam, `_udf_get`, calls `FUSED_RENDER_MARKETPLACE_API`. An install resolves the row's `release_id`, refuses revoked or moved-on releases, and verifies package size and sha256 and then every file's. A hand-rolled tar walk accepts regular files only and requires the extracted set to equal the release list. `update_available` compares `release_id`. Assets are fetched only from the row's commit-pinned raw.githubusercontent URL.
- **Why.** Real packages carry no directories and no slug prefix, so no stripping is done beyond a leading `./`. A strict extractor and the size cap protect against a lying server. Old `tree_sha` stamps read as updatable.

## D1368: Marketplace udf.ai review fixes: asset allow-list restored, drift rebuilds the catalog (2026-10-15)
Amends D1367.
- **Decision.** The asset proxy serves only the row's icon or preview or a path in the app's detail `files` (detail memoised per `(slug, release_id)`). A revoked or moved-on release force-rebuilds the catalog before the install error is raised. A search cursor belongs to one (term, category). Search and detail rows overlay the snapshot row, so a row without `release_id` does not flag a current app as updatable.
- **Why.** Once the snapshot stopped listing files, the proxy no longer checked paths against a list. A stale catalog would keep offering a dead release. A changed query must not append another query's pages.

## D1369: The chat file preview overlay frames the file's default template (2026-10-15)
- **Decision.** `FilePreviewModal` frames the first `paneOfferable` template (the same rule as the pane), falling back to bare `/render?path=`, and uses `_noopen=1`. "Open in new tab" uses the unflagged URL.
- **Why.** A .md file should show in the md viewer, not as raw text. The frame is interactive but not an app open (D622). `_preview=1` would disable `fused.daemon`. A new tab is the user really opening the file.

## D1370: Native pandoc on Apple Silicon; las declares its environment (2026-10-16)
- **Decision.** `pypandoc-binary` is skipped on darwin-arm64 via a marker. There, `shared/pandoc_bin.py` downloads pandoc's own macOS release into `~/.fused-render/bin` behind a consent prompt, like typst and tectonic. docs and latex return `missing_pandoc` and retry after the install. `las/pyproject.toml` declares laspy[lazrs], numpy and pyproj (PY-16), replacing its hand-built venv.
- **Why.** Every pypandoc-binary arm64 wheel ships an x86_64 pandoc that cannot start without Rosetta. Asking only when pandoc is missing keeps an open with pandoc present to one call.

## D1371: GitHub Copilot CLI is a second agent for Tasks and Sessions (2026-10-16)
- **Decision.** `claude_enabled` (on) and `copilot_enabled` (off) are switches, and the last enabled agent cannot be turned off. A disabled agent is refused at every spawn entry, but its sessions stay readable. `copilot_host.py` speaks ACP and writes Claude-shaped run-dir files, rows and transcripts under `~/.fused-render/copilot/`; the root a transcript sits under decides the owner. A task's agent is pinned at creation. Permissions use the existing card files. The agent is named on every surface. Sign-in prefers the user's own Copilot login and falls back to `gh`.
- **Why.** A found binary is not a choice, and with both off there is no agent to run a task. Matching the file protocol lets the poll, history, queue and watchers work unchanged. A row-schema rewrite or function adapter was rejected because the readers use run-dir files directly. `acceptEdits` must not let shell run unasked. A `preToolUse` hook would double-gate.

## D1372: The index files store compacts per partition, with 25k-row partitions (2026-10-16)
- **Decision.** `_plan_partial_merge` plans per partition: only maximal runs of affected partitions are rewritten, and the rest carry forward byte-identical. `PART_ROWS` is 25,000, and old partitions re-split when first touched; there is no merge-small-neighbours pass. `dirs.parquet` stays a single file.
- **Why.** One contiguous range rewrote the whole ~887k-row store (about 40 s) when two far-apart folders changed. Partition size is the floor of the cost. Merging neighbours would cascade rewrites. Six readers assume `dirs.parquet` is a single file.

## D1373: `~/Fused/canvas` joins the workbench-plugin gate (2026-10-16)
- **Decision.** `_in_workbench_root` admits targets inside the canvas-clones root OR `~/Fused/canvas` (expanded at call time), using one commonpath containment rule. Task creation inside that root, and startup when it exists, kick the best-effort skills-clone fetch. The containment helper is deliberately duplicated in agent.py.
- **Why.** Fused Web starts tasks against `~/Fused/canvas/<name>`, and they never got their workbench skills. The gate stays scoped (`canvas-evil` stays outside). `claude plugin install` was rejected because it would leak skills into every `claude` on the machine. Without the fetch, Fused Web-only users passed the gate but had no plugin. agent.py must not import `fused_render` (PY-15).

## D1375: The code view becomes a full CodeMirror 6 IDE buffer (2026-10-17)
- **Decision.** Use only what CodeMirror 6 and its official packages ship (SPEC §51). The buffer is LF-only, and saves join lines with the file's detected ending. Linting only for formats with a real validator. JSON Format walks tokens and copies literals verbatim. C++/Java/Rust/Go/PHP use legacy stream modes, not Lezer packages.
- **Why.** Saving `doc.toString()` silently turned CRLF files into LF. A `"\r\n"` `lineSeparator` broke pasted LF text. Lezer is error-tolerant and flagged errors in ~46% of valid `.tsx`. `JSON.stringify` rewrites values like `1.0` and big ints. The Lezer packages would add ~300 KB to a shared bundle.

## D1376: Terminal drawer: freeze fix, event-loop delivery, merged frames, flow control, WebGL (2026-10-17)
- **Decision.** Vite's `build.target` is `es2021` (pinned by a test). Private DSR `ESC[?…n` is stripped before the pyte replay. Output is delivered through an asyncio queue instead of a thread per terminal. Frames are merged (64 KiB reads, up to 256 KiB per send, a 4 ms wait only while frames stream). Client pause/resume flow control works at 1 MiB/256 KiB; a server-side pause expires after 5 s and the client re-sends it. The WebGL renderer falls back to DOM. The scrollback is a chunk deque.
- **Why.** The default es2020 target lowered xterm's `||=` into a strict-mode ReferenceError that froze the parser under Copilot, neovim and tmux. pyte has no `private` kwarg. A thread per terminal held executor workers. Measured throughput went from ~13 to ~32 MB/s. A wedged tab must not freeze the shell.

## D1377: A done turn with a live background job shows In Progress (blue ring); rows survive (2026-10-18)
- **Decision.** Akshil's rule: a `done` task with `background_jobs.count > 0` shows a blue "Background" ring in the In Progress lane, with the job badge and Stop job. This is placement only: API status and `taskColumn` stay `done`, so the project queue treats the folder as free, toasts fire once at turn end, and the sidebar pulse doesn't count it as running. While the host holds work, the chat panel polls the `tasks` action every 5 s, so ended jobs leave with their real status. Only a really dead host downgrades rows.
- **Why.** Tasks with live dev servers, agents or monitors read as plain Done, and their panels went stale because nothing polled after `done`. This supersedes unmerged designs (green ring plus yellow dot).

## D1378: Perf debug dashboard: one verdict, three Monitor tabs, a chip that says why (2026-10-17)
- **Decision.** `/api/system/dashboard` returns isolated sections (one failure becomes `{"error"}`, never a 500) plus a verdict from nine ordered rules (`sysmon/verdict.py`), built on a worker thread. Monitor has Overview, Network and Processes tabs, and the System chip shows a verdict dot. The URL is read once at mount and written only from click handlers. Only the open tab or popover polls. Tile thresholds in `monitor-net-lib.ts` must change together with `verdict.py`.
- **Why.** "fused-render is slow" had no single place to look. A slow section must not stall the event loop it is measuring. Hidden surfaces should cost nothing.

## D1379: The server merges the login-shell PATH into its own environ (2026-10-18)
- **Decision.** `login_path.py` runs the user's login shell once (`-ilc`, then `-lc`, then `-ic`), printing PATH between markers, in a background thread with an 8 s timeout (salvaging partial output). It merges into `os.environ["PATH"]`: app prepends first, then the login entries in order, then the rest. A disk cache (`login-path.json`) applies immediately. `_spawn_env` waits up to 2 s. Disabled by `FUSED_RENDER_NO_LOGIN_PATH` (set for tests). `start()` runs last in `export_app_env()`.
- **Why.** A Finder-launched app gets launchd's minimal PATH, so fnm/nvm/pyenv tools were invisible, and a hardcoded Homebrew list can never cover version managers. Appending put shims after `/usr/bin`, unlike Terminal. A slow profile must not delay boot. Running earlier could lose synchronous PATH prepends.

## D1380: Docs template rewrite: lossless round-trip and an Apple Notes look (2026-10-17)
- **Decision.** The schema covers exactly what pandoc's HTML↔docx/odt round-trip keeps; colour, font and alignment stay out. Title and Subtitle may only open the document. Import uses a tiny `--template`, not `-s`. Saves queue behind an in-flight save, debounce at 900 ms and flush on hide, and an external change shows a Reload / Keep banner. Theming follows the shell unless pinned. Library drafts open in Editing; other files open in Viewing.
- **Why.** Comments, title, footnotes and similar content were dropped on the next autosave, and edits made during a save or the debounce were lost. Pandoc drops the excluded formatting and reads the title back only from the document start. `-s` would fetch MathJax on every open. A save rewrites Word-only formatting.

## D1381: Preferences becomes nine searchable groups of one-row settings; four controls retired (2026-10-19)
- **Decision.** One page with nine intent-named groups and search, built from one registry table (`shell/settings/registry.ts`) and typed controls. Old `?tab=` ids still land; `?s=` and `?q=` are new. Retired: the menu-bar pin switch, Updates "Check now", the Super Bot phone mirror, and `default_model` (fused.ai does NOT fall back to the global Claude model). The GitHub link nests under the Share sheet. Thumbnails becomes a positive "Live previews" switch.
- **Why.** Twenty sections sat in ship order, sign-ins were in three places, and there was no search. `default_model` was mostly ignored, and four other surfaces edit the global model; relay calls are short utility completions that should not pay Opus latency. Rejected: reordering the tabs (the grouping was the problem) and a separate results page (controls must work where they are found).

## D1382: Canvas clones live under `~/Fused/canvas/<env>/<name>`; switching keeps every clone (2026-10-20)
Superseded by D1476 (clone layout and "no migration").
Superseded by D1387 (in part: the switch, quiesce and `other_env` refusal).
- **Decision.** `canvases_base()` is `~/Fused/canvas`, and the environment is a path segment, which is the whole safeguard. Switching no longer deletes clones; old-environment folders stay on disk, unlisted. There is no migration of `~/.fused-render/canvases`. The server exports the BASE, never the resolved root.
- **Why.** Owner: keep clones in the Fused workspace, no migration ("users can clone fresh"). One shared folder could not tell prod from unstable clones, so the previous design wiped them. A per-clone env stamp was rejected because a path is visible in Finder and every `cd`. Exporting the root would freeze the environment at startup.

## D1383: /monitor Overview polish: verdict line always shown, one card system, no truncation (2026-10-20)
- **Decision.** The verdict line always renders ("All good" plus headline figures when healthy). Tiles and list cards share one card style. Paths show basenames, with the full path in the tooltip. Timings are never clipped. The Connections chart uses a step line. Checks always render (no toggle). Overview and Network scroll at page level. A Recordings card lists saved recordings.
- **Why.** The UI felt "like an afterthought": a healthy page had no headline, and values ended in ellipses. Raising the shared `.monitor-btn` height was rejected because it would grow Processes rows. "Seen recording" is not persisted, since a link to a file nobody just made is noise.

## D1384: Bots get an opt-in terminal; `terminal_run` always cards unless an explicit rule covers it (2026-10-20)
- **Decision.** Bots get their own pty (`bot:<id>`), gated by the global "Bot terminals" pref and a per-bot, user-only `terminal` setting (both off, never set by presets). Super Bot, the steps engine, local models and Windows are excluded. `terminal_run` always shows a card; "Never ask" does not cover it, and only stored allow rules (executable plus up to two words) skip it. Commands outside a plain-character allowlist, and outside senders, always get a card with no "Approve forever". Control bytes are refused. Output is sliced by OSC 133 offsets.
- **Why.** `gh` beats driving github.com in a browser, but a shell is a bot's most dangerous tool and its input is attacker-influenced. Rules match typed text, so metacharacters could chain commands. The metacharacter denylist missed zsh forms. `gh api` can write. A shared terminal would leak cwd and env between bots.

## D1385: Opt-in "Summary-only task titles" (2026-10-20)
- **Decision.** `task_summary_titles_enabled` (default off) titles every Tasks view by the server's stable `title` (user title, else `ai-title`, else the first message), falling back to the old rules when empty.
- **Why.** Titles taken from the newest message changed every turn and said little. `ai-title` never changed in 53 real sessions. A per-view switch was rejected because one rule across List, Board, Cards and peek is the point.

## D1386: Browser storage holds signals, never facts; functional keys move to the server (2026-10-18)
- **Decision.** Shell storage may carry only cross-window signals, caches of server-owned state, per-tab hand-offs, or pre-paint display choices (theme, preset; D134); `test_browser_storage_allowlist.py` pins this. Anything the user would miss across a relaunch lives behind a typed per-store API, not a generic blob. Projects order is the server's `current_apps.json` array (top first, with an `order` stamp). Durable layout goes in one `ui_layout.json`, hydrated before first render. Old keys import once on the client.
- **Why.** The app walks ports 1777-1787, and each port is a new origin with empty storage, so state was lost between launches on the same Mac. The owner asked for "no dependence on browser local storage for any functionality". The import was kept (rather than D104's "delete the import") because a hand-arranged Projects list vanishing on upgrade would be user-visible.

## D1387: A canvas carries its own environment: `(env, name)` everywhere; the pref is only a default (2026-10-20)
Supersedes D1382 (in part).
- **Decision.** Canvas identity is `(env, name)` for managers, dirs, locks and routes (`/canvases/<env>/<name>`). Every canvas endpoint REQUIRES `env`. The catalog dropdown sets `?env=` and never writes the preference. The push intercept routes `{name, env}` to that env, and the wrapper derives `FUSED_ENV` from the cwd. The preference is only the "Default environment". `FUSED_RENDER_WORKBENCH_ENV` pins everything (423 otherwise).
- **Why.** Owner: prod and unstable canvases must work at the same time, chosen by a dropdown, with no Preferences round-trip. An optional `env` would silently route a same-named canvas to the wrong Fused. A dropdown that wrote the pref would retarget uploads and unrelated chats. The dev pin stops a localhost server from hitting real prod. Owner rule: one control for one job.

## D1388: "Fork from here" starts a new session from an earlier prompt; never truncates the original (2026-10-20)
- **Decision.** A message's back-arrow puts its text back in the composer, and the next send starts a NEW session via `--resume <old> --resume-session-at <parentUuid> --fork-session --session-id <new>`; a null parent means a fresh chat. The original is untouched. `resumed_from` stays "" and the link back is `meta["forked_from"]`. Claude only. Files are not restored.
- **Why.** Rewriting a transcript in place would destroy work and race a live host. `--resume-drops-turn` refuses multi-turn ranges. Readers treat `resumed_from` as "continues that session", so a page re-attaching to the old session must not find the fork.

## D1389: Runner pins raised: diffusers 0.41, mflux 0.23, mlx-vlm 0.7.9, mlx-audio 0.6, laya-mlx 0.5 (2026-10-20)
- **Decision.** Bump each ceiling to the next minor after probing the APIs each worker uses (diffusers pins stay in lockstep across the three runners). mlx_embed drops its GitHub-archive source in favour of the PyPI wheel. `pillow>=12.3,<13` goes on mflux_image, mlx_text and ltx_video. NOT bumped: `llama-cpp-python==0.3.29`, onnxruntime, tokenizers `<0.24`, torchao `<0.18`. FLUX 3 loading is a follow-up, even though Hub admission already lists flux-3-image-klein.
- **Why.** Ceilings exist so a bump is deliberate and probed. uv takes a url source as-is, so a new range would be ignored, and the app installs wheels only. Pillow 13 breaks imports on Python 3.12. llama-cpp ships corrupt wheels and `registry.py` parses that exact wheel. torchao 0.18 breaks Int8. mlx-vlm now guards untrimmable caches itself, but removing the worker's reset (D1340) needs a hybrid-model run.

## D1390: A `[cli]` install tier runs `serve` without `[desktop]` (2026-10-20)
- **Decision.** `[cli]` = `pillow` + `fused-render[index,data,hf,fused]`; `extras.SERVE_EXTRAS` is those four, so `serve` gates on `[cli]` and prints one stderr line naming the absent `[desktop]`. `[all]` is unchanged; canvases are not gated.
- **Why.** The only options were the base install (`open` only) or `[all]` (~325 MB), yet nothing on the serve path imports a `[desktop]` package at top level and LAN/capture/pasteboard already degrade. `[fused]` is included by user decision so cli users can deploy and share; pillow because the thumbnail route imports PIL unguarded and `[desktop]` installs pillow on Linux only. Canvas list/pull on plain `fused` is unverified, so no guard was added.

## Bot terminals and chat heads-up notes are always on; their global prefs are removed (2026-10-20)
- **Decision.** `bot_terminals_enabled` and `chat_headsup_enabled` are gone; both features are always on. The per-bot `terminal` setting (user-only, off by default per bot) is the only bot-terminal switch.
- **Why.** The source gives no reason; `useHeadsUp` still tolerates a `disabled` state from an older server for compatibility.

## D1391: Claude sessions start lean (`--strict-mcp-config`) by default; enabled plugins' MCP servers kept (2026-10-20)
Amended by D1444.
- **Decision.** Pref `claude_strict_mcp_enabled` ("Lean Claude sessions", default ON) appends `--strict-mcp-config`, dropping user MCP servers and claude.ai connectors. Scheduled occurrences, canvas fix agents and App Doctor tasks are always lean. Strict runs re-add enabled plugins' MCP servers as `plugin_<plugin>_<server>` (`agent._plugin_mcp_servers`); heads-up forks reuse the parent's recorded `strict_mcp`.
- **Why.** A session cost ~640 MB and nine or ten exhausted the Mac; lean measured 518 MB -> 299 MB. Unwatched runs never need a connector. Plugin servers are re-added because context-mode must be in every session, and only for strict runs (non-strict would start each twice). Forks must match the parent's MCP roster because it is part of the prompt-cache prefix; a mismatch re-bills the whole context. Lives in agent.py because it is exec'd by path and a sibling would add an import.

## D1392: Global cap on concurrent Claude sessions, default 10; tasks queue, chat never waits (2026-10-20)
- **Decision.** Pref `claude_max_concurrent_sessions` (default 10, 0 = unlimited). `session_cap.py` counts live hosts from disk; the scheduler refuses to spawn a NEW session at the cap (left pending, never dropped) and shows it as Queued. Chat and canvas spawns are counted but never held; a message into a live host is never held. A freed slot wakes the scheduler immediately.
- **Why.** Even lean, ~300 MB per session means a dozen tasks starting together can exhaust the Mac. Blocking what the user is looking at to protect background work is the wrong trade. Counted from disk because a host outlives the server that spawned it, so an in-process counter would restart at zero and over-admit; over-counting heads-up hosts only makes the cap more conservative.

## D1393: Preferences MCP tab lists from a cache and refreshes in the background (2026-10-20)
- **Decision.** `claude_config/mcp.py` keeps the last good `claude mcp list` result in `mcp_list_cache.json`; a list returns it at once (`stale: true`) and starts one background refresh. add/remove/logout delete the cache and a generation counter stops an older refresh writing back; a failed refresh never touches the cache, and the UI keeps the cached list on failure.
- **Why.** `claude mcp list` health-checks every server and connector before printing (11.3 s measured), and the tab showed nothing until it returned.

## D1394: Heads-up checks review finished steps, never report progress, and fork only at a step boundary (2026-10-21)
- **Decision.** `HEADSUP_PROMPT` frames the fork as checking the agent's work for the user: the agent keeps working, do not do its job or pre-announce its conclusion, skip topics the user is already discussing, progress is never a topic. An open turn adds "judge only finished steps", and `_poll` stays idle while any main-thread `tool_use` is unanswered, retrying the bucket later.
- **Why.** Mid-turn notes restated what the agent was still investigating and claimed "not built" while a tool was running, because the prompt never said the turn was open and the fork snapshotted mid tool call. Rules ported from Claude Code's `you-should-know` plugin, which forks at turn steps.

## D1395: Claude chat approvals default to auto, changeable globally and per chat (2026-10-21)
- **Decision.** Pref `claude_default_permission` (default `auto`) applies to new chats; Copilot, bots and scheduled jobs are unchanged. Ranking (`resolvePermission`): this chat's recorded pick, then the `permission` param, then the pref, then `auto`. An unknown value is `prompt` (strictest), never a looser fallback. The per-chat pick is recorded with model/effort and applied live to a running host via `set_mode`.
- **Why.** The source gives no further reason beyond keeping a remounted Task page's pick; unknown values fail strict for safety.

## D1396: Machine-wide pytest xdist worker budget; no leaked fake AI workers in tests (2026-10-21)
- **Decision.** `tests/conftest.py`'s `pytest_xdist_auto_num_workers` claims up to `FUSED_RENDER_PYTEST_MAX_WORKERS` (default 4) of `cpu_count` `flock` slot files, or 1 if none free (never blocks); bypassed under CI, Windows, an explicit xdist count or `FUSED_RENDER_PYTEST_BUDGET=0`. The controller runs at `nice 10`. An autouse fixture in `test_ai_runtime.py` kills every spawned fake worker at teardown.
- **Why.** Several agent sessions running `-n auto` on a 10-core Mac gave 50+ workers. flock fds are released by the kernel on any exit, so no heartbeat/cleanup is needed. Darwin background QoS was rejected because it also throttles disk I/O and would flake timing tests. 80 orphan fake workers leaked from tests that overwrote `supervisor._workers`.

## D1399: Runner venvs put their own site-packages first; Pillow capped below 13 (2026-10-21)
- **Decision.** `envinstall.prefer_venv_site_packages` sets `PYTHONPATH` to the runner venv's site-packages at both runner launch sites in `ai/supervisor.py`. `pillow<13` in every pyproject extra until a 3.12-safe 13.x ships; `build_dmg.sh` fails if `import PIL._typing` fails in a venv on the bundled interpreter. User project venvs are deliberately not changed (wider blast radius).
- **Why.** In the macOS app the bundled packages live in the interpreter's stdlib dir, which precedes venv site-packages, silently shadowing every runner's pins. Bundled Pillow 13.0.0 imports a Python-3.15-only name, so every mflux image render died with ImportError.

## D1400: `/remote-control` hands a chat's session to `claude --resume <sid> --remote-control` in a terminal (2026-10-20)
- **Decision.** A local `/remote-control` command (`claude_remote.start`) refuses Copilot, non-claude.ai logins and open turns, ends the idle host, and runs the interactive CLI in a drawer PTY, auto-answering the folder-trust prompt. One per-session lock (`claude_remote.admit`) covers the handover and every local start or send; chat input is pasted into that same CLI, so there is one writer.
- **Why.** Remote Control exists only in interactive sessions and `-p` never lists it. Two writers on one transcript corrupt it. Rejected: a phone door on the LAN listener (same Wi-Fi only, much larger); writing trust into `~/.claude.json` (races running CLIs that rewrite it).

## D1401: Task-page chat sidebar draws a slim chat header (2026-10-21)
- **Decision.** In peek, the chat draws a slim `Topbar` (session label, running word, worktree menu, hint chip, host extra seat), omitting what TaskPeek already shows. The PR chip is passed in as `headerExtra`.
- **Why.** The peek hid the worktree menu and session id. `apps/claude` may not import the shell, so the PR chip is injected; the compact cards wall is unchanged so tiles do not each call `/api/claude/worktrees`.

## D1402: Folder-sidebar chat draws one header row (2026-10-21)
- **Decision.** With `mergedHead` (only `ListingPreviewPane`), when the tools strip would hold nothing but back and menu, it is not drawn; `Topbar` takes `← Chats` as lead, the menu as tail, and omits the folder name. Otherwise the two-row layout stays.
- **Why.** The strip stacked over the Topbar, which also printed the folder name the reader is already in.

## D1403: Find tests/conftest.py through the plugin manager, never `import conftest` (2026-10-21)
- **Decision.** Tests find `tests/conftest.py` via `config.pluginmanager.get_plugins()` matched with `os.path.samefile`.
- **Why.** A full `pytest` run imports every template test dir's `conftest.py` under the module name `conftest`, so `import conftest` binds to whichever loaded last and caused setup errors.

## D1404: The Claude working clock is the write time of the turn's opening message (2026-10-21)
- **Decision.** Every inbox write records `{uuid: time}` in `inbox_times.json`; `_poll` returns `turn_started_at` = the time of the first new-turn echo after the last turn boundary. A mid-turn follow-up cannot move it; no echo or unknown uuid gives 0. The frontend uses it only when earlier than its own clock, >0 and under 24h.
- **Why.** The clock lived in sessionStorage and restarted at 0 on return. A first fix guessing idleness from out.jsonl's tail left stale stamps (hours too high) after killed turns and background-started turns.

## D1405: The sidebar counts a done row with live background jobs as running (2026-10-21)
- **Decision.** `/api/tasks/pulse` ships `background_jobs`; the sidebar counts `liveJobRow` as running. Status and `taskColumn` are unchanged, so no second "finished" toast fires.
- **Why.** A task whose turn ended but still had a background Agent/Monitor/Bash showed the green "finished, not read" dot over running work, while the Tasks page drew it In Progress.

## D1406: A queued slash command opens a turn; a re-attach never re-types a line already on screen (2026-10-21)
- **Decision.** `_starts_new_turn` also accepts a non-meta user row with string content holding `<command-name>` (never an inbox echo). On re-attach, `run-controller.ts` types the opening line only when it is not on screen; otherwise it refreshes from the transcript.
- **Why.** A queued bare slash command was not recognised as a turn, so the poll replayed the run from offset 0 and the shell re-typed and re-streamed turn 1.

## D1407: Task rename: user title stored in session_settings.json wins every title mode (2026-10-21)
- **Decision.** The peek header and chat topbar rename a task in place; `POST /api/tasks/rename` stores `custom_title` on the session's record in `session_settings.json`. It is checked first (`title_source: "renamed"`) and wins in every view and title mode; saving empty clears it, erase drops it. Unstarted rows (pending, drafts, new chats) cannot be renamed (400).
- **Why.** Titles were always derived and the reader had no way to name a task. Not written to the transcript: it is Claude Code's file, nothing reads a `custom-title` record there, so it would risk the file for nothing. Unstarted rows have no session to key the title on.

## D1408: Chromium (CEF) as a per-window engine for the macOS app windows (2026-10-20)
Superseded by D1415 (in part: the engine ships in the DMG and defaults on; on-demand download removed).
- **Decision.** CEF wrapped in one `NSView` (`FRChromiumView`) mirroring the WKWebView selectors `mac_window.py` uses, answering the delegate with the same `window_policy` calls. Only app windows, never the menu-bar dock, launcher, popover or recording pill. Engine chosen per window at open (`engine_for_new_window`): Chromium only if pref on, engine ready and framework loaded, else WebKit, never a blank window. CEF starts once per process and shuts down only at quit. A `window.webkit.messageHandlers` shim keeps the shell unchanged.
- **Why.** WKWebView performance on heavy apps (WebGL terminal, maps, three.js) is the owner's complaint, and the experience must stay in our NSWindow, Dock icon and menus. Rejected: Chrome `--app` over CDP (Chrome's window/Dock/menus; owner ruled out), Qt WebEngine (lags Chromium), Electron (moves the native layer out of Python), shutting CEF down when the pref flips off (cannot restart in-process). Apple silicon only (owner).

## D1409: Approval cards carry a model-written risk pill and summary; Always approve lasts the chat (2026-10-21)
- **Decision.** Every approval card shows a low/medium/high pill and one sentence from `permission_risk.assess` (haiku, 8 s timeout), with no rule-based fallback: a failed read shows no pill. Field is `risk_summary`, never `summary`. Bots computes it inline in `_gate`; the Claude sidebar gets it via a sidecar thread so polls never wait. New Bash-only scope `exact` approves one literal command; commands with `*()\`, newlines or over 1000 chars get no rule. Always-approve grants persist in a per-chat allow store keyed by the chat's session id (`perm-allow/<session_id>.json`), read by `permission_server.py`.
- **Why.** Tool input goes to the model fenced as untrusted data. `summary` is swapped by channels' `render()`. Patterns are never widened. The CLI `updatedPermissions` session rule died with each reply's new `claude -p --resume` process, so grants promised for "the rest of this chat" lapsed; the per-chat mode store could not hold per-call approvals.

## D1410: One GateCard draws every approval (2026-10-21)
- **Decision.** `platform/ui/GateCard.tsx` is the single presentational card for Claude PermCard, Bots, relayed approvals and the phone; callers pass actions and own all decision logic. Colours go through `--gate-*` variables each app re-points. The phone stays Approve / Deny only.
- **Why.** Four hand-built cards drifted (phone missing the clip, Bots no payload, Claude a stray dump). "Always approve" writes a standing rule, which is a desktop decision.

## Compaction divider in Claude chat (undated)
- **Decision.** A Claude Code compaction summary (`isCompactSummary` user row) replays as `role: "compact"`, not a user bubble, drawn as a divider with token counts and the summary folded behind "Show summary".
- **Why.** The source gives no reason beyond the summary not being a user message.

## D1411: A third canvas environment, `custom`, follows `~/.fused/settings.toml` by leaving FUSED_ENV unset (2026-10-21)
- **Decision.** `custom` joins prod/unstable; `fusedcli.set_fused_env` is the one place a run is pointed at an env and REMOVES FUSED_ENV for custom (not inherited, so an ambient value cannot retarget it). Custom clones live at `~/Fused/canvas/custom/<name>`; the iframe origin is read from settings.toml per call without importing fused. A clone refuses a push aimed at a different env; terminals drop inherited FUSED_ENV.
- **Why.** `fused._env()` overwrites the settings.toml `base_url` with hosted defaults, so canvases could not target a custom deployment. Push guards stop a raw push landing on the wrong endpoint.

## D1412: A custom deployment signs in with its own `[auth]`; a canvas's token comes from its own env (2026-10-22)
- **Decision.** `canvases.credentials_file(env)`: prod/unstable use `~/.fused/credentials`, custom uses settings.toml's `[auth] credentials_path`. Token, login, logout and status take `?env=`; the workspace requests its canvas's env token and the catalog signs in for its picked env. Changing settings.toml under existing custom clones still retargets them silently (owner: low priority).
- **Why.** Everything followed the DEFAULT env, so opening a custom canvas with Production as default posted the fused.io token to the custom origin: rejected there, and a hosted credential leaked to another origin.

## D1413: Perf quick wins part 1: startup off the bind path, per-stamp tasks index, listing caches (2026-10-22)
- **Decision.** Worktree listings cached 10 s (never storing errors; mutations clear it). Artifacts list serialized and prewarmed. One tasks-index sqlite per derivation stamp, pruned once per process. Startup scan/warm, project-venv GC and the `claude` prewarm move off the bind path to daemon threads.
- **Why.** Per-stamp files stop checkouts and the installed app wiping each other's cache. Dropped: moving `_startup_bots` (owner election must precede serving); caching `_tree_digest` (17 ms, content-only on purpose); caching venv probes (D277/D292 forbid caching venv readiness).

## D1414: Perf quick wins part 2: canvases CLI cache, versioned static URLs, one-encode /api/run, hidden polls, httptools (2026-10-22)
- **Decision.** Canvas `whoami`/`token`/list cached 45 s (token until 120 s before expiry). `/static/` refs carry `?v=<mtime>-<size>`; a response is immutable only when `?v` matches the current token. `/api/run` encodes the result once in the worker and splits output on `\n` only. Hidden windows pause polls. uvicorn uses `httptools` and pins `loop="asyncio"`.
- **Why.** A stale URL is never pinned. `splitlines` breaks on U+2028. Rejected uvloop: libuv spawn skips posix_spawn and `claude` is spawned with `close_fds=False` to avoid the fork + PROJ atfork SIGSEGV; pinning asyncio stops silent switches. `scheduleEvents.ts` keeps polling when hidden because it delivers events a person must hear while away.

## D1415: The app ships its Chromium engine, built in place; windows default to it (2026-10-22)
Reverts D1408 (the "not bundled, fetched on demand" half).
- **Decision.** `build_dmg.sh` builds CEF via `native/build.sh` and seats it at `Contents/Frameworks/FusedChromium/`, signed as bundles inside out; the whole download/manifest/publish machinery is deleted and `fused_render.chromium` is just a locator. `chromium_windows_enabled()` defaults on. Intel DMGs ship none and stay WebKit; a release build whose engine build fails is FATAL.
- **Why.** Owner: "remove all separate package scaffolding, dead simple, shipped along with the DMG": one build, one version, nothing to publish or pin (an earlier version of this entry fetched a pinned release artifact instead). Only bundles may sit in Frameworks (a plain `.ready` file broke the Developer ID seal), so `engine.json` lives in Resources. Fatal because default-on would silently mean WebKit. Cost: arm64 DMG grows ~120 MB.

## D1415: /api/run starts its child ahead of time (warm spares) (2026-10-22)
- **Decision.** `warm_run.py` parks spare interpreters (builtin and fused kinds); a claim takes a ready spare, waits ≤250 ms for a booting one, else runs cold. Pref `warm_run_enabled`, POSIX only, default on. Each spare is consumed by one run and replaced; it closes all inherited fds above stderr first. A fused runner whose `PYTHON*` env differs from the spare's boot env takes the cold path.
- **Why.** Builtin median drops from ~35 ms to ~8 ms. D5 holds: a spare is the cold child born early with identical argv/env, so no state carries between runs. Rejected: a long-lived multi-script worker (shares state, D5); `fork()` from a template (PROJ atfork SIGSEGV, D277/D292); preloading heavy libraries (would pin versions). Fds are closed because a pipe inherited mid-spawn hung another caller until timeout.

## D1416: `no_cache_and_log` is pure ASGI middleware (2026-10-22)
- **Decision.** `server/common.py`'s `NoCacheAndLog` is registered with `app.add_middleware` and wraps `send` instead of using `@app.middleware("http")`; `receive` is passed through untouched, and `net.finish` runs exactly once.
- **Why.** BaseHTTPMiddleware costs a task and memory-stream pair per request and wraps every body (899 -> 1038 req/s); unwrapped `receive` lets routes use `request.is_disconnected()`.

## D1417: `/api/fs/list` caches `git check-ignore` (2026-10-22)
- **Decision.** `gitignore._git_ignored_cached` memoizes the raw answer keyed on a fingerprint of every file that can affect ignoring (dir, names, each `.gitignore`, index, excludes, git configs), 256-entry LRU with 300 s TTL; any `GIT_*` override bypasses it. The raw function stays for other callers.
- **Why.** Saves about 6 ms per repo-directory listing; dimming ignored files is only a hint, so a rare stale answer is acceptable.

## D1418: The chat's agent and artifacts calls ride a WebSocket (2026-10-22)
- **Decision.** `/api/claude/agent/ws` carries agent/artifacts frames to the same `agent_dispatch`/`artifacts_dispatch` the POST routes use, so pool lanes and budgets are unchanged. Guarded by `ws_origin_ok`; a hang-up never cancels in-flight work and dropped requests are never replayed. A socket that never opens latches POST; LAN peers fall back to POST.
- **Why.** Cuts per-request overhead. A WebSocket has no CORS preflight, hence the origin check. A long-wait poll was dropped: out.jsonl is written by a separate process and nothing in-process wakes.

## D1419: Fake AI-runtime test workers exit when their parent dies (2026-10-22)
- **Decision.** The four fake worker scripts get a parent-death guard (exit when `os.getppid()` changes). Test-only: real workers are unchanged.
- **Why.** Workers start in a new session, so a SIGKILLed pytest skips teardown and fakes reparent to pid 1 forever. Real workers must outlive a server restart (adoption).

## D1420: Five async routes stop blocking the event loop (2026-10-22)
- **Decision.** Blocking filesystem/subprocess work in five `async def` handlers (app export, set preview, fs thumb, fs walk, schedule shot) moves to `asyncio.to_thread` with unchanged responses.
- **Why.** An AST scan found them blocking the server's event loop; startup-only or trivial calls were left alone.

## D1421: The Chromium engine download is an Activity row (2026-10-22)
- **Decision.** The engine installer mirrors every tick into `fused_render.jobs` (no cancel), opening the row before the worker starts; the terminal row sticks as error or done. Reporting is best-effort and never breaks the install; lock order is always `_state.lock` → `jobs._lock`.
- **Why.** Only the Preferences row showed the ~150 MB download, so navigating away hid it, the gap the job registry exists to close. Unlike the updater, the done row is kept because nothing else announces the finish.

## D1414: Vision runner gets a CUDA sibling, shipped unmeasured (2026-10-22)
- **Decision.** `vision-torch-cuda` (folder `vision_torch_cuda`) installs PyPI's default torch (CUDA on Linux), sits above `vision-torch` in the registry and aliases its suggestions; the body moved to `runners/torch_vision.py`. Its note says "Not yet measured on real hardware".
- **Why.** A folder, not a flag, per D381: `uv sync` runs bare in the runner folder, so one environment is one manifest. No NVIDIA machine was available.

## D1413: llama-cpp-python stays at 0.3.29; Ternary-Bonsai-2-27B GGUF gets no row (2026-10-22)
- **Decision.** No bump; both pins stay at 0.3.29 and the wheel sweep is recorded in the pyproject comments. No suggestion, recipe or mirror upload for Bonsai 2. A bump is allowed only where every shipped wheel passes `testzip()` (`scripts/llamacpp_wheel_sweep.py`).
- **Why.** The macOS arm64 wheel is corrupt (upstream's published bytes) in every version 0.3.30-0.3.36 (0.3.31 has no CPU wheels), and macOS is a shipped tag; a Linux-only bump would split the pin. Bonsai 2's PQ2_0 uses PrismML's ggml type 142, unknown to 0.3.29.

## D1423: Parakeet TDT 0.6B v3 returns as a sherpa-onnx int8 transducer inside the faster-whisper runner (2026-10-22)
- **Decision.** Parakeet is a second model format in the `faster_whisper` runner, dispatched by snapshot format (`formats.is_sherpa_transducer_snapshot`), CPU only, no translate, with a not-recommended catalog row. Shared VAD policy moved to `runners/stt_common.py`. The runner pins `av<19`.
- **Why.** D406 withdrew `parakeet-mlx` because a separate Apple-only runner with its own venv was not worth it; the runner, not the model, was the problem, and this venv already carries sherpa-onnx. Measured ~6.2x faster than large-v3-turbo at ~2x the memory. faster-whisper 1.2.1 is incompatible with PyAV 19.

## D1424: Preferences nav is sectioned by what a setting changes; pages are named for what is on them (2026-10-22)
- **Decision.** Four headings: App, Agents, Apps & files, Developer. A heading never repeats its single page, and a page is named for its content. Replaces the "nav mirrors the left rail" rule; group ids and `?tab=` values are unchanged so links keep working.
- **Why.** Mirroring the left rail gave headings repeating their one page ("Tasks > Tasks"), agent settings under "Bots", and an "Other" catch-all.

## D1425: Claude Config: skills are read from every CLI's dir; a new skill is one copy plus at most one link (2026-10-22)
- **Decision.** Skills list `~/.claude/skills`, `~/.agents/skills`, `~/.copilot/skills`, `~/.codex/skills` and enabled Claude plugins, deduped by realpath. Placement: one copy that every enabled CLI reads once: with Copilot or Codex on it goes to `~/.agents/skills/<slug>` and Claude gets a symlink; Claude only, `~/.claude/skills`. A slug taken in ANY user dir is refused. Delete removes the real dir and every link. Discover lists only registered marketplaces' local sources and keeps installed items, grouped by plugin.
- **Why.** Skills Copilot/Codex read were invisible. Claude does not read `.agents` and Copilot does not read `.claude`; a second copy would be read twice. Copies are staged and renamed in, never follow symlinks, and are size-capped. Copilot/Codex plugin skills are left out because no on-disk layout could be confirmed; guessing would list wrong things.

## D1426: A custom deployment's share links derive their host from `base_url` (2026-10-22)
- **Decision.** With FUSED_ENV unset and `shared_udf_base_url` still at fused's PROD default, the shim derives the share host from `base_url` by the workbench's enterprise rule (`<name>.fused.io` → `https://<name>.udf.ai`); an uncovered host refuses the share. An explicit `shared_udf_base_url` always wins. `publish` resolves the host before uploading.
- **Why.** Custom shares pointed at the hosted `udf.ai`, which does not know the token. A wrong link is worse than none; resolving first means a refusal leaves nothing shared.

## D1427: The custom env's embedded workbench can load through a loopback proxy that adds the user's bearer (2026-10-22)
Amended by D1429.
- **Decision.** `canvas_embed_proxy.py`, behind pref `canvases_embed_proxy` (default off), runs a separate `127.0.0.1` listener forwarding to the custom workbench origin with that env's `fused login` token as `Authorization: Bearer`; the workspace frames `embed_url`. It checks `Host`, refuses cross-site and non-loopback origins, forwards no WebSockets or `Cookie`, relays no `Set-Cookie`/HSTS/framing policy. `[render] canvases_embed_proxy_enabled` in the fused settings file wins over the switch both ways (owner).
- **Why.** A login gate in front of workbench pages never sees the cookie or bearer in a cross-site iframe, so the frame redirects to an IdP that refuses framing. A separate listener because the workbench's absolute paths would collide with app routes and to keep credential injection off app pages. Cookies are scoped per host, not port, so forwarding them would leak every loopback server's.

## D1428: Switching a tab or sub-page inside a shell page never remounts it (2026-10-22)
- **Decision.** A tab, segment or sub-view is either React state mirrored to the URL with `replaceSearch`, or a path of a page the shell does not key on the nav epoch (re-reading the URL via `useNavEpoch`). Never an epoch-keyed route plus a navigation. Opened Claude Config tabs stay mounted, hidden; Marketplace is no longer epoch-keyed; Templates tabs add no history entries.
- **Why.** Epoch-keyed routes rebuild the page on any navigation (skeleton, refetch, fade replay), which flickers in the Linux WebKitGTK window.

## D1429: The embed proxy admits only the app's own canvas frame and relays no CORS grant (2026-10-22)
Narrows D1427.
- **Decision.** `same-site` is served only for the frame's own load (`Sec-Fetch-Dest: iframe`, `Sec-Fetch-Mode: navigate`, `Referer` on the app's own origin); otherwise only `same-origin` or `none`; missing `Sec-Fetch-Site` is refused (plain `curl` no longer works). The iframe sets `referrerPolicy="origin"`. `Access-Control-*` response headers are dropped.
- **Why.** Browsers count every loopback port as same-site, so any other local server's page could send requests (including writes) with the user's token, and read answers if the deployment granted CORS broadly. Needs something already running locally, so it was a follow-up (owner).

## D1430: Stable AI titles: fused-render writes its own task title (2026-10-23)
- **Decision.** With `task_summary_titles_enabled`, the app asks haiku for a title and stores `ai_title` on the session record. Wanted only for ended, settled sessions not user-renamed, with none stored or 3+ new prompts since. Haiku gets the current title and must repeat it verbatim unless the focus clearly moved. Title and recap share one queued job and one haiku call. Flag off is unchanged; D1385 stands.
- **Why.** Claude Code writes `ai-title` only for interactive sessions, so tasks (`sdk-cli`) were titled by their raw first message. The owner likes titles that do not follow each newest message but wants a real AI title, fine with it changing every few turns. A user-chosen name never costs a call.

## D1431: Tasks Detailed view groups by who the task is waiting on (2026-10-23)
- **Decision.** First match wins (`workspaceGroup`): Archived, Needs you, Working (incl. queued, upcoming, background jobs), PR open, Safe to archive, Your turn. Safe to archive needs 24 h idle (`ARCHIVE_IDLE_SECONDS`) and no blocking hold; uncommitted, unpushed, unknown or still-checking keeps it in Your turn. Archived rows reach the view via the Status filter.
- **Why.** Sectioning by what stops archiving put a just-finished task in "Safe to archive" an hour after starting it; "Open" said nothing, "In review" was GitHub jargon, and queued tasks had no section. Unknown state never reads as clean.

## D1432: Google Gemini CLI is a fourth agent backend for Tasks and Sessions (2026-10-23)
- **Decision.** `docs/GEMINI_BACKEND.md` is the contract. `gemini_host.py` is a copy of `copilot_host.py` driving `gemini --acp`; pref `gemini_enabled` default off, with at least one of four backends on. Model and approval mode switch live (no respawn); the system prompt is a generated `GEMINI.md` in an `--include-directories` dir; the host runs with `NO_BROWSER=1` and treats the OAuth URL line as signed out. No reasoning effort. The mark is our own star, not Google's. Sign-in is ACP `authenticate`.
- **Why.** The owner asked for Gemini "similar as we have for other agents"; Gemini speaks ACP, the wire Copilot already uses, so a copy is the cheapest correct road. Gemini has no system-prompt flag or `login` subcommand. Probes use one fixed dir because Gemini registers every workspace it sees.

## D1433: fused-render is the embedded workbench's AI inference gateway; agent CLIs become `/api/ai` tiers (2026-10-24)
- **Decision.** The canvas host is the only path: it posts the ENABLED agents' models to the frame (`fused-embed-ai-models`), the frame shows only those, and runs requests via the host's `POST /api/ai`. `/api/ai` gains tool-less one-shot tiers `copilot`, `codex`, `gemini` (`agent_oneshot.py`, shared with recaps); a disabled agent is 409 `backend_disabled`. Inline edit only in v1.
- **Why.** Owner asked that fused-render tell the workbench which models it has and route every request through it "with all the context". The frame cannot call `/api/ai` (same-origin `X-Fused` guard, no CORS). D631 reserved `provider` for this. Rejected: CORS-open `/api/ai` (exposes the Claude login to any framed site), a separate models route (second cache), session hosts per inline edit, widening the workbench model type (it assumes a closed set).

## D1460: `/api/ai` runs native tools through a per-turn MCP bridge; the caller runs the tools (2026-11-03)
- **Decision.** `tools` on the four agent tiers opens a turn that spawns the CLI with one stdio MCP bridge (`ai_tools_server.py`); each `tools/call` parks until the caller posts results, and calls are serialized. Claude gets a fresh instance per tools turn with `--allowed-tools mcp__fused_tools__*`. Every Claude spawn carries `--strict-mcp-config` with an empty config, emptying connectors. Codex and Gemini flags are assumed (no binary to test).
- **Why.** The text `<tool_call>` protocol failed: `claude -p` makes the model think it is an agent, the user's claude.ai connectors attach after init so it called non-existent native tools, and nothing stopped the turn. Owner wants native calls on every agent. Rejected: reusing the persistent instance (roster fixed at spawn), an HTTP MCP server (second listener, CORS surface), feeding tool turns via stdin (user messages only), stop sequences (symptom patch), batching calls (no id to match results).

## D1434: File indexing defaults ON only inside the native desktop app (2026-10-25)
- **Decision.** With no stored preference, `prefs.indexing_enabled()` is ON only when `prefs.is_desktop_app()` (the desktop instance id + token env pair) and not a dev run; browser/CLI installs and `dev.sh` default OFF. Env override, then stored pref, then default, as before. Existing on-disk indexes are kept and still answer.
- **Why.** A whole-home scan and watcher is a heavy cost the user did not ask for by merely running a CLI server; the desktop app has the Full Disk Access onboarding that makes it worthwhile. Dev runs were already off after the 2026-10-16 load incident.

## D1435: Heads-up: a mid-turn note is withdrawn when its turn ends; the turn-end review replaces it (2026-10-21)
- **Decision.** A note records `note_open`; once its turn closes `_poll` withdraws it (not counted as ignored or dismissed) and lets the one-per-turn turn-end check run. A note from the turn-end check is never withdrawn this way (two-turn expiry still applies). The frontend clears a card when the server answers anything but the same note.
- **Why.** Stale mid-turn notes stayed for two more turns and blocked the final review because a check had already run in that turn. Claude Code's own plugin drops a pending note once a newer check begins.

## D1436: Tasks Detailed view starts unfiltered; tasks can be pinned (2026-10-25)
- **Decision.** `defaultViewFacets("detailed")` is unfiltered, with Archived folded. Pins are server pref `pinned_tasks` (≤500 keys); pinned non-archived tasks form a first "Pinned" group. Archiving drops a pin; a toggle before pins load re-reads first so a failed load never wipes them.
- **Why.** The view opened with a status preset unlike List and nothing kept a task on top. Rejected per-view pins (a pin is about the task) and localStorage (Tasks prefs moved to the server in D1386).

## D1437: Boot stops doing heavy warm-ups; each is gated or paid on first use (2026-10-25)
- **Decision.** In every run mode: Claude prewarm only if Claude is enabled; tasks warm only if a transcript root exists; artifacts scan on first request; engine warm once per process on first shell load or `run_python` (`engine.ensure_warm`, not reset by `invalidate()`); hub refresh on first AI catalog/search read; bots start at boot only if `registry.has_been_used()`, else on first bots API request.
- **Why.** Boot paid a `claude` spawn, transcript scan, ~1 min cold `fused` import, two network sweeps and the bots election whether or not the feature was used. "Any backend enabled" is never false, so transcript-root existence is the real signal. Rejected: desktop-only gate, deleting hooks without a lazy trigger, resetting the engine flag in `invalidate()` (re-pays the cold import on every install).

## D1438: A "background" button and Ctrl+B send the running Bash call or subagent to the background (2026-10-25)
- **Decision.** The `task_background` action sends a `background_tasks` control request with the call's `tool_use_id`; Bash and Agent/Task calls only, Claude backend only. The button appears only after the CLI's `task_started` for that call. Ctrl+B is claimed only while such a call runs in this chat and the key targets it or the page body; failures leave a visible note.
- **Why.** In auto mode the safety classifier runs before the shell starts and an earlier request is refused with `backgrounded: false`. Ctrl+B is otherwise left alone.

## D1439: Chat shows a muted "Worked for 2m 10s" under a finished reply (2026-10-25)
- **Decision.** The last assistant turn before the next user turn shows `Worked for <span>` (never while streaming, under 1s, or on a folded row), from the prompting user turn's `ts` to the latest segment end, minus time tool calls sat on unanswered permission cards (`· waited 40m on you`). Waits are stored as `[from, to]` intervals in `claude-sessions/perm-waits/<chat id>.json` and merged.
- **Why.** Waiting on the user is not work. A separate store because resolved permission rows are gone from history after a run, so live and reloaded numbers would disagree. Intervals, because summing double-counted concurrent cards.

## D1440: "Take over here": a canvas page can ask the fused-render that owns the clone to hand it over (2026-10-25)
- **Decision.** `POST /api/canvases/sync/release` (answered by the owner) waits up to 20 s for no push/pull, then drops its watcher and flock, else 409 `busy`. `sync/takeover` on the page's server asks the owner over loopback, then starts sync. Hand-over is always user-initiated. Addendum (2026-10-30, owner): an owner card naming our own port or answering nothing is `owner_unreachable`; a user-pressed `force_quit_owner` SIGTERMs it only if it is an unreachable Fused process holding the lock (a 404 is an answer, never signalled). Shutdown always releases canvas sync.
- **Why.** One writer per clone (D1387); the kernel-held flock can only be dropped by its owner, and the second page had no way to act. Releasing under a running push would recreate the two-writer race. Rejected: breaking the lock from the taker, auto-yielding hidden tabs (a background tab mid-edit would silently lose its writer), killing an in-flight push. After an update's restart the card pointed at the viewer itself, leaving pages stuck.

## D1441: Claude command log is pruned after 24 h and scanned without opening finished commands (2026-10-26)
- **Decision.** `list_chats()` does one `listdir` per chat and builds `Cmd` only for ids without `.exit`. `claude_cmd_log.prune()` deletes finished commands' files older than 24 h, at most once per 10 min, never unfinished commands, the chat dir, or `.dismissed`/`.turn_ended` markers.
- **Why.** `GET /api/terminal` took ~13 s (8,850 commands, ~26k file opens, polled every 2 s) and nothing trimmed the log. A live Claude host keeps writing into its dir, so dirs and markers stay.

## D1442: Python TLS trusts the OS store: truststore injected at package import (2026-10-26)
- **Decision.** `fused_render/__init__.py` calls `_system_trust.use_system_trust()` (`truststore.inject_into_ssl()`, never a startup crash; opt out `FUSED_RENDER_SYSTEM_TRUST=0`). It first pops `SSL_CERT_FILE`/`SSL_CERT_DIR` only when they point inside the app bundle's `RESOURCEPATH`; user overrides are kept. The LAN https listener builds its server context from the stdlib `ORIGINAL_SSL_CONTEXT`. Child processes we do not control are out of scope.
- **Why.** Behind TLS-intercepting proxies (Zscaler) the root CA is in the OS store but not certifi, so the fused OAuth exchange looped and httpx failed; py2app pins a stale bundled CA. truststore's context fails server handshakes on macOS. Rejected: exporting an OS-store PEM (stale, large), leaving py2app's variables (httpx keeps the bundled CAs).

## D1443: `fused-render serve` tells a pip/uv/pipx install about a newer PyPI release (2026-10-26)
- **Decision.** `update/pypi.py` `PyPIUpdateManager` is check-only, reading `pypi.org/pypi/fused-render/json`; it never installs, shows the right upgrade command (`uv tool upgrade`, `pipx upgrade`, else `pip install -U`) and prints one stderr line once. Used only when the platform manager is None and `enable_cli_check()` was called by `serve`.
- **Why.** CLI installs showed "Updates aren't managed from inside the app" and users never learned of updates. A CLI install upgrades from PyPI, and a lean install lacks `cryptography` to verify the signed manifest. The gate keeps packaged apps and `create_app()` in tests off the network.

## D1444: Lean Claude sessions default OFF; the Windows shell-prefix gate is restored (2026-10-26)
Amends D1391.
- **Decision.** `claude_strict_mcp_enabled` is True only for a stored `true`; the user's MCP servers and connectors load by default. Explicit `strict_mcp=True` callers (scheduled runs, canvas agents, App Doctor) stay lean; enabled plugins' servers are kept either way. `_spawn_env` skips `CLAUDE_CODE_SHELL_PREFIX` and the command log on Windows.
- **Why.** The POSIX shell prefix wraps every MCP stdio server, so on Windows `permission_server.py` never started and every chat failed; an earlier change had deleted the Windows gate. The source gives no separate reason for flipping the lean default.

## D1446: A new canvas gets its starter UDF on the server at create time (2026-10-27)
- **Decision.** `/api/canvases/create` follows the CLI create with `_seed_default_udf`: pull to a temp folder, write the workbench's default `udf.py` plus its row, push. Best effort: failure leaves the canvas created and empty; a non-empty canvas is untouched.
- **Why.** The workbench seeds the starter client-side only, and the host's disk state on hello removed it, so new canvases came up empty. Seeding in the clone was rejected: a fresh watcher adopts seconds-old files as its clean baseline and never pushes them.

## D1422: Kokoro text to speech on sherpa-onnx, the first non-Apple speech runner (undated)
- **Decision.** `sherpa-tts` serves Kokoro-82M v1.1-zh (103 voices, English and Chinese), CPU provider everywhere, registered below `mlx-audio-tts` so Macs keep Qwen3-TTS. `formats.is_kokoro_snapshot` claims the repo before the ONNX embedder branch. Kokoro is `instructable: False`; `instruct` is refused and the Delivery field hidden. Chunker/WAV writer shared in `runners/speech_common.py`.
- **Why.** sherpa-onnx is already trusted for diarization/VAD, ships CPU wheels everywhere without torch; CoreML measured slower. Registry order is the opt-in since the supervisor resolves one runner per capability. A root `model.onnx` would otherwise look like an embedding graph. Kokoro has no style prompt. v1.0's voice table is not this model's.

## D1447: Catalog refresh, October 2026 (2026-10-22)
- **Decision.** Refreshed `mlx-text`, `llamacpp-text` and `mflux-image` suggestions (e.g. Bonsai-2 27B, Qwen3.8 27B, LFM2.5 24B-A2B, gemma-4 26B-A4B, Z-Image Turbo, Qwen-Image 2.1 Turbo); every row was loaded by the runner's own library first. Z-Image and Qwen-Image get no `vae` key (no live preview). Qwen-Image 2.1 Turbo's variant pins `guidance: 1.0`. Text-list ceiling raised to 7. Bonsai keeps `quantization: "Ternary 2-bit"`.
- **Why.** `preview.PROJECTIONS["AutoencoderKL"]` is SD1.5's 4-channel fit and would turn a 16-channel latent into garbage, same reason FLUX.1 Fill has none. mflux rejects any guidance but 1 on the Turbo checkpoint. The Bonsai label keeps `fit._weight_bytes` using `size_gb`.

## D1448: A pinned-guidance mismatch is refused, not overridden (2026-10-22)
Amended by D1449.
- **Decision.** When an mflux recipe pins `guidance` and the request differs, the worker raises "runs without CFG; guidance must be 1.0" instead of substituting. Catalog `defaults` carry the pinned guidance (a test asserts they match). A legal `guidance` of 0.0 is honoured (`is None` semantics).
- **Why.** That is what mflux itself does, and reporting must reflect the guidance actually used. 24B-A2B rows are not small-machine rows: the whole file is resident.

## D1449: The image benchmark measures a guidance-pinned model at its pin (2026-10-28)
Amends D1448.
- **Decision.** `_measure_image` sends `MFLUX_VARIANTS[model]["guidance"]` when present, else the workload's 4.0, and records it as `metrics.guidance`; the workload revision is unchanged. The worker uses the pin when a request omits guidance; an explicit different value is still refused.
- **Why.** The fixed 4.0 made every Qwen-Image 2.1 Turbo benchmark raise. The pin comes from the recipe, not catalog `defaults`, because other rows' defaults (7.5, 30.0) would break the fixed-guidance comparability.

## D1452: `raise_request_timeout` is a no-op when fused has no `options` (2026-10-28)
- **Decision.** `raise_request_timeout` returns early when `fused` lacks `options` or `options.request_timeout`; `_fused_cli.py` calls it inside try/except so an unimportable `fused_render` still falls through to the real CLI.
- **Why.** Test fakes and older SDKs have no `options`, so every child script calling it at import died and main went red; falling through is the shim's own promise.

## D1453: skills.sh installs come from one GitHub tarball per source; the preview shows the repo README (2026-11-02)
- **Decision.** `_repo_archive(source)` fetches `codeload.github.com/{source}/tar.gz/HEAD` once, parsed in memory (regular files only, no symlinks/absolute/`..`, never `extractall`, 50 MiB cap), cached 600 s and shared by preview and add. Preview shows the repo's root README (fallback SKILL.md). The Skills page shows and sorts by install counts and folds rows sharing a `skillId`.
- **Why.** Per-file raw fetches took 358 requests and the tree API is 60/hour unauthenticated. A README says what the repo is for; a SKILL.md rarely does. Install count is the only signal separating the real repo from 1-install forks, reversing the old "never rank by installs" rule.

## D1454: Bots status line shows live activity from a transient `doing` field (2026-11-02)
- **Decision.** `Bot.set_doing(text)` keeps `doing`/`doing_since` in memory only (no save, no status change), cleared when the task ends. Values: `thinking`, `writing`, or a tool label. `summary()` also reports `inbox_n` so the composer says a mid-task message is queued.
- **Why.** "running · step 2" could not tell thinking from a tool in flight from an undelivered message.

## D1455: Every loadable diffusers repo is admitted (admission wider than loading, never narrower); mflux variants derived; ModularPipeline adapter not built (2026-10-20)
- **Decision.** Loading (`formats.is_diffusers_snapshot`, `loaders()`) needs a flat `model_index.json`; admission (`hub_architecture.is_diffusers_repo`) also accepts a modular index or `library_name == "diffusers"`. Modular-only repos are admitted but not loadable (recorded gap). mflux variants are parsed (ast, never imported) from mflux's `AVAILABLE_MODELS` plus a per-family table; hand tables are overrides. mflux admission requires a recipe (round 4). FLUX 3 recipes carry no `vae`. No FLUX 3 klein catalog rows until a diffusers adapter exists.
- **Why.** A Hub-admitted repo got no engine after download. Catalog rows carry only metadata, so a filename-based admission rule dropped them (round 2 narrowing reverted). `library_name` comes from README front matter and would make every LoRA loadable. ModularPipeline has no step callback (no cancel, progress or preview), no CPU offload, and diffusers 0.41 has no Flux3 blocks. A shared VAE class does not prove a shared latent space. Repos without a recipe failed after download.

## D1456: The runner serving a downloaded model is derived from the model; engine preference is the tie-breaker; models can be pinned (2026-10-20)
Amends D302.
- **Decision.** `registry.resolve_for_model(capability, model_id)`: (1) a per-model pin (`prefs.json` `model_engines`, scoped to the model's cached capability) wins if its runner is available; (2) else the capability preference/`auto` order, but only among available runners in the repo's loader set, falling to the first that reads it, with a reason; (3) uncached or unmatched models fall back to `resolve(capability)`. An unavailable pin is ignored with a reason, never an error; stored prefs are never rewritten. Every model-aware site, including the supervisor's conflict check, moved at once. A honoured pin is consulted before the empty-loaders early return.
- **Why.** On a Mac with MLX FLUX preferred, a Diffusers-only repo was routed to mflux, which refused it: the choice ignored which runner reads the repo. Mixed resolution would restart workers forever. Rejected: a hand-maintained repo→engine table (the pattern that broke), dropping the preference. Hub search rows stay capability-level because a search must not read repo metadata.

## D1458: Bots v3 layout: one `~/Fused/bots/<folder>/` per bot, public files at root, private ones under `.fused/` (2026-11-02)
- **Decision.** Public files (`bot.json`'s public half, `skills/`, README) at the folder root; private/transient state under gitignored `.fused/`. The split happens only in `store.write_meta`/`read_meta` by key whitelist (`PUBLIC_KEYS`), so `Bot.meta` stays one dict. The folder never follows a rename; the 8-hex `id` stays the API key. `bot.json` is rewritten only when its text changes. Cross-bot machine state stays under `~/.fused-render/bots/`. `migrate_v3` backs up both roots (never auto-pruned), verifies, then moves; a failed verify removes nothing.
- **Why.** Runtime saves must leave a git checkout clean. Rejected: id-named folders (unreadable as a repo), teaching every writer the split (dozens of save sites), shared browsers under `~/Fused/bots/.fused/` (owner: browsers stay home-side), rename-follows-name (a live `Bot` holds its paths), Inbox beside public files (task output is private).

## D1459: A bot exports as one `.fusedbot` file (2026-11-02)
- **Decision.** The FUSEDAPP container codec (D870) with index key `fused_bot_file: 1`, never `fused_app_file`: public folder byte for byte, optional `.fused/memory.md` (checkbox default off), one nested `.fused` per bundled app. Apps travel as starter, marketplace or `github` references, else bundled (including copies with local edits or unpushed changes). Import installs apps first, never with `force`; routines arrive disabled. Owner 2026-11-03: import is keyed by the bot id with an update/new choice (states new/same/update/diverged), reversing "always a new bot".
- **Why.** Memory is private; force could overwrite an edited app. Rejected: zip (mail scanners, D870), sharing `fused_app_file` (every app reader would unpack a bot), flattening app files (reimplements install), bundling a marketplace app as offline fallback (owner: never; show the error with Retry).

## D1461: A line typed mid-turn goes to the live CLI at once; it survives a reload; Ctrl+X sends now (2026-11-04)
Superseded by D1462 (in part: "Ctrl+Enter is unchanged").
- **Decision.** A line typed during this chat's own live run goes straight to the server inbox (`controller.sendFollowUp`), never held until turn end; delivery is independent of `project_queue_enabled` (which governs only opening turns). Each line carries a page-minted `client_uuid`; a sessionStorage journal keeps it until the server acks, and after reload an unacked line is re-sent once, matched by id, never by text. Ctrl+X (Ctrl only) is send-now while live, left to the browser with a selection, IME composition or empty text. Queued lines retire by uuid when the CLI takes them; `still_queued` uuids resolve to typed words via `inbox_typed/<uuid>`.
- **Why.** The user wants parity with the CLI; long turns kept lines unsent for minutes; nothing may be lost on a refresh. Ctrl+X still cuts on Windows/Linux. Rejected: hold-until-idle with a flag carve-out (two delivery semantics), journaling project-queue entries (flag-dependent), dedupe by text.

## D1462: Ctrl+Enter holds a line until the session is done; Ctrl+X is the only send-now chord (2026-11-04)
Supersedes D1461 (in part: "Ctrl+Enter is unchanged").
- **Decision.** While a run is live, Ctrl+Enter parks the line as HELD ("queued until this turn is done"): not written to the inbox, not stopping the turn. Held lines go one per turn, in order, only once the run is idle, no follow-ups are queued, and no restore is deciding whether a run is live. A reload restores them held, never as a follow-up. Stop turns them "not sent".
- **Why.** The user wants "after this turn, in its own message" without stopping the turn; Ctrl+X already covers send-now.

## D1463: Local-network sharing is one pinned https listener on the computer's own `.local` name; zeroconf, watcher, http listener and private CA removed (2026-11-04)
- **Decision.** `lan.py` opens one https listener (port 1889) and advertises nothing. The pairing code carries the OS-maintained `<LocalHostName>.local`, the SHA-256 of one never-reissued self-signed certificate, and a fallback IP. The iOS app pins the leaf by hash (ignoring hostname, chain, expiry) and keys the cookie on the fingerprint, so renames or address fallbacks never force re-pairing. `lan_doctor.py` and the phone's `Reachability.diagnose` report why a connection fails. D871–D873 are moot.
- **Why.** Owner's three requirements: iOS app on LAN, survive Wi-Fi reconnects without re-pairing, https (WebKit withholds camera/mic otherwise). The Python mDNS responder needed constant nursing and the CA existed only to reissue IP-named leaves. Phone-browser access is given up (owner's call; it never had camera/mic). Rejected: plain http (a sniffed cookie grants `POST /api/run`, i.e. code execution), raw IP only (DHCP change forces re-pair), zeroconf advertising only (subnet probe covers it), SSID comparison (extra entitlements and location permission).

## D1464: Tasks on the phone are a phone door and a lan page, not the desktop routes (2026-11-05)
- **Decision.** `/api/phone/tasks` serves a trimmed list, reduced transcripts and eleven verbs calling the desktop's handlers; lan pages at `/tasks` render it. `/api/tasks/*` stays 404 to the phone. Phone origin is passed as a function argument (`origin`), never a body field. Phone decisions are `once` and phone-started tasks always ask.
- **Why.** The desktop listing is 1.7 MB and its verbs act on the Mac's screen and disk. A body field would let any page claim to be the phone and skip asking. The narrow scope is not the security boundary (the cookie already grants code execution); it keeps an unlocked phone from erasing history or granting standing permissions. Rejected: native SwiftUI screen (web page changes with the server, not app releases), push notifications (no infrastructure, LAN-only).

## D1465: Task rows title by the base title; the recap switch is a default-on chat recap, produced on demand (2026-11-05)
- **Decision.** Every Tasks view titles a task by the server's base `title` (newest message only when empty). `task_recap_titles_enabled` becomes `chat_recap_enabled` (default ON), governing only the in-chat recap fold, produced on demand by `/api/claude/recap` and cached in memory; no recap worker, backfill or store write. Stable AI titles also refresh once per turn 60 s after settle when the stored title predates the turn's prompt.
- **Why.** Rows retitling with every reply read as churn, and background recaps spent Haiku calls nobody read; the fold is read when a chat opens, so that is when it is made. Rejected: recaps as titles behind the flag (churn); persisting on-demand recaps in the per-session store (keyed on session id alone, so a copied folder got the first folder's recap).

## D1466: Breakout Send back routes like the composer; the breakout starts in the worktree the main agent created (2026-11-05)
- **Decision.** Send back starts a fresh turn via `onSend` when idle, a follow-up only while a run is live. An `Agent`/`Task` worktree hint keeps the standing bash/enter hint as `prev`, and the chip and breakout cwd fall back to it once no isolated task is live. A name-only `EnterWorktree` maps to `<repo root>/.claude/worktrees/<name>` without a subprocess.
- **Why.** Send back is offered only after the breakout stopped, so a follow-up had no run and hung on "Writing handoff…". An isolated Task overwriting the hint, or a relative name, silently started the breakout in the main checkout. Rejected: making `onFollowUp` route on status (composer and outbox depend on it), asking git for the toplevel (a subprocess per tool call on the poll path).

## D1467: The app is "Fused Render" on every surface a person reads, the macOS bundle included (2026-11-06)
- **Decision.** One spelling "Fused Render" for titles, dialogs, prompts, DMG volume and the bundle (`Fused Render.app`, `_flavor.bundle_name()`). "FusedRender" stays where a space would break something: the executable `Contents/MacOS/FusedRender`, artifact file names and CDN keys, the `FusedRender/<version>` UA marker, bundle id, scheme, CLI, package, state dirs. The updater renames a legacy `FusedRender.app` at quit-time apply (DMG installs only, never over an existing bundle); stale siblings are retired at boot.
- **Why.** The brand was spelled three ways, and the bundle name is what Finder, Dock and System Settings show. Rejected: renaming the executable (every process probe and the relauncher would need a two-name transition; Activity Monitor shows the bundle name), spaces in artifact names (URL-encoding, updater parsing), in-place rename at boot (TCC re-validates on-disk code).

## D1468: The phone renders the desktop's own bots app and Tasks page through an allow-listed LAN door; the phone wire and copied phone UI are gone (2026-11-06)
- **Decision.** The LAN frontend mounts `@apps/bots` and the shell's Tasks page unchanged under `html[data-host="lan"]`, with only phone layout CSS. `lan.py`'s `_DOORS` is an allow-list of desktop routes (path, methods, body gates such as agent `action`), device-stamped; everything else 404s and `isLanHost()` (the `data-host` stamp, never hostname or UA) hides those controls. ~6k lines of copied phone UI deleted. Owner: always-approve, reactions, shared unread, full transcript and image attach allowed from the phone.
- **Why.** The phone copies lagged and every chat fix landed twice; owner: "I want the same UI to be used on phone". The door was always the security surface. Rejected: an adapter seam (two shapes alive), a Dialog/Sheet surface context, `/api/tasks?slim=1`, a denylist (new routes would leak by default), flagged phone builds.

## D1469: OpenCode is the fifth agent backend, driven over ACP by a copy of the Gemini host; a mode switch respawns (2026-11-07)
- **Decision.** `opencode_host.py` is a copy of `gemini_host.py`; pref `opencode_enabled` default off; contract `docs/OPENCODE_BACKEND.md`. Model, the `permission` map spelling the fused mode, system prompt (`instructions` path) and the local `fused` provider ride `OPENCODE_CONFIG_CONTENT`; nothing is written into the user's project. "Signed in" means having a usable provider.
- **Why.** `opencode acp` speaks the same wire as Gemini/Copilot; permissions are config, not a live mode, hence respawn. Rejected: a shared ACP host module (hosts stay separate files), `opencode serve` HTTP (new protocol, no gain), reading OpenCode's shared SQLite store, mapping modes onto `build`/`plan` agents (they select an agent, not an approval policy).

## D1470: Local models reach agent CLIs through an engine-agnostic `/v1` gateway; tool-call parsing lives in the layer, keyed by model family (2026-11-07)
- **Decision.** `server/routers/v1.py` serves OpenAI-shaped `/v1/models` and `/v1/chat/completions` in front of the unchanged supervisor, with bearer keys (`ai/gateway_keys.py`), exempt from `X-Fused`, and NOT on the LAN allow-list. A non-resident model is loaded and waited for (SSE keep-alives); requests per model are queued. `ai/toolcalls.py` parses tool calls per model family. Engines gain only `tools` in the template render, `n_ctx` at load, and `stop`/`finish_reason`.
- **Why.** The agent-facing contract must outlive any engine, and tool-call syntax belongs to the model family. Rejected: `llama-server` (nothing for MLX, another binary to vendor after D1413), OpenAI shapes in `/api/ai` (dual-shape surface), 409 `model_loading` (SDKs treat it as fatal), per-engine parsing (drift).

## D1471: The canvas PAGE answers `canvas_screenshot` for every chat on its canvas; no page open is a blocking Open / Not now ask (2026-11-11)
- **Decision.** The permission server writes a pointer per request to `canvas-pages/inbox/`; every open canvas page polls (doubling as heartbeat), claims with O_EXCL (focused page first) and captures. Chats no longer answer. No heartbeat within 3 s raises an `OpenCanvas` card that blocks the task like an approval; Not now or timeout continues without a screenshot ("the ask ended", never "the user chose not to"). Answers carry `framing`; an uncroppable node says "the WHOLE canvas frame". Only `<root>/<env>/<name>` clones get the tool.
- **Why.** Only certain surfaces could answer, so others waited 88 s and told the model the canvas was closed. The page is the only thing that can photograph the workbench. A blocked ask because the user can fix it with one click and the blocked state tells them (owner). Rejected: hiding our cards (owner: leave them), zooming to off-screen nodes, refusing when another canvas is open (owner: same ask).

## D1472: The canvas screenshot tries the page's WINDOW first, the screen region second, the workbench's own draw last (2026-11-11)
- **Decision.** Order: `shot-window` (ScreenCaptureKit still of the page's own window, macOS 14+, matched by box and title), then `shot-region`, then the embed road. Each road has its own gate; window road needs the document visible, not focused. An agent's capture may take the slow road regardless of the Settings switch, and native roads only once Screen Recording is granted; a hidden page sends a stale window still with a caveat. The agent is never told to "reload the canvas".
- **Why.** The region road photographs whatever is under a screen rect, so a page on a second display got silently wrong pixels; the window road names the window. The focus gate refused agents while the user read the chat, leaving no picture. A stale picture, said to be so, beats none. The first native still raises the macOS prompt over whatever app the user is in.

## D1473: Canvas sync runs on the server's revision; the engine is the only sync actor; a session in a clone has no sync verbs (2026-11-11)
- **Decision.** A server move is a `revision`/`id` change; byte-equal bundles rebaseline. Real moves are merged by the watcher when no Claude run is live, else held and merged at turn end (Stop hook). Pushes carry `--if-match <base_revision>` (conflict → merge, retry once). A 90 s lease shows who edits; another owner's lease holds pushes. In a clone, push says "publishes itself" and pull is refused. The watcher stops 60 s after the last page leaves (owner), never during a live run, after merging/pushing.
- **Why.** Timestamps and hashes read re-serialisation as server moves, held chips needed a human Pull, and session push/pull raced the watcher. Owner: warn-and-CAS, owner name, byte-equal rebaseline, no session verbs, merge when idle / hold while live, one skill source with markers, free resources after leaving. Rejected: exit-4 as lease signal (the server never refuses a save for a lease).

## D1474: A classifier-denied tool call is approved by a one-shot PreToolUse allow hook, not the approve tool (2026-11-13)
- **Decision.** Allow writes a per-CHAT grant (`claude-sessions/allow-once/<session>.json`: tool, input, tool_use_id, 30 min expiry), with tool and input read from the runs' own `out.jsonl`, never the client. A PreToolUse hook in every chat spawn consumes the match and answers `permissionDecision: allow`; the page then sends the retry message itself. `permission_server.py` owns the TTL, match rule and locking (stdlib, POSIX and Windows).
- **Why.** The auto-mode classifier refuses before `--permission-prompt-tool` is called, so there is no card to answer; a hook allow was verified to bypass the classifier. Per chat because every reply is a new run. A server-injected message would not reach the page's turn list. Unretried grants linger until expiry.

## D1475: The Linux window host keeps WebKitGTK's DMABUF renderer on; the fades it draws wrong are off under `data-gpu-rendering` (2026-11-13)
- **Decision.** The host no longer sets `WEBKIT_DISABLE_DMABUF_RENDERER`. When the GPU renderer is active, a document-start script sets `data-gpu-rendering` on `<html>`, and CSS turns off the `#content` route fade and the rail peek transitions under it. Further flickering fades join that list.
- **Why.** Disabling DMABUF forced CPU compositing and slow scrolling (~61 vs ~107 fps). The flicker came only from opacity fades vanishing for 2-3 frames as they land; numerous WebKit flags and env vars did not fix it.

## D1476: Canvas clones live at `~/Fused/canvas/<env>/user/<name>` beside `team/` and `public/`; a per-folder marker says who owns it; existing clones are moved (2026-11-13)
Supersedes D1382 (clone layout and "no migration").
Amended by D1479.
Superseded by D1479 (in part: "a session at work defers the move").
- **Decision.** `.fused-canvas.json` marker per folder: `mirror` is the `fused canvas mirror` CLI's, `live` is fused-render's clone, missing/unreadable counts as LIVE (the CLI never touches it). fused-render writes only `live`, only under `user/`. A mirror copy never gets a watcher or push; the marker is never pushed or merged. `.sync/` stays at `<env>/.sync/`. Pushes/pulls from `team/`, `public/` or mirror copies are refused. `canvas_layout.ensure_layout` moves legacy clones by structure (no version stamp), journaled and crash-safe, never overwriting a live or unmarked folder.
- **Why.** The mirror's `user/` copies and clones are the same canvases, so they share one folder; two tools with no shared process need a per-folder marker, not a manifest. The raw CLI resolves by NAME and would overwrite the user's own canvas. Rejected: re-cloning (loses unpublished edits, desk row, history), moving `.sync/` under `user/`.

## D1477: Reference canvases are fetched by a background `fused canvas mirror` run; opening one adopts it in place, marker first (2026-11-14)
Superseded by D1479 (in part: `moved_recently`).
- **Decision.** `canvas_mirror.py` runs the CLI's mirror per in-use environment (~30 s after start, after sign-in, every 30 min, or manually), one at a time, reading the outcome only from exit code and output (no probing, no version arithmetic); `unsupported` is remembered and never retried. Adoption (`_adopt_reference_copy`): flag, marker rewritten `live` first, `pull --force`, reseed. Until the pull lands the folder is not a clone. A non-clone, non-copy folder at the path refuses the clone. `hold(env)` stops the run around clone/rename/delete; children run in their own process group.
- **Why.** prod and unstable share credentials, so "every signed-in env" would double downloads. Marker-first stops another process's mirror run and a marker-preserving pull leaving `mirror`. Never adopt without pulling: a stale copy taken as clean baseline could later be pushed over newer server state. Rejected: auto-adopting when a chat starts in a copy (read-only until opened), taking the CLI's lock directly (its format is the CLI's).

## D1478: A session editing a canvas reads `user/`, `team/` and `public/` without asking, and cannot edit a reference copy (2026-11-14)
Amended by D1480.
- **Decision.** Only sessions targeting a live clone get the scope folders (`_canvas_reference_dirs`), computed per argv, never via `extra_read_dirs` (no respawn). Claude: `Read(//dir/**)` allow rules in both path spellings, `Edit` deny rules for `team/`, `public/` and each mirror copy in `user/`, plus a PreToolUse hook denial and the prompt. Codex is sandbox-read-only. Copilot, Gemini and OpenCode get only `team/` and `public/` (prompt-only read-only).
- **Why.** A plain grep over the copies answers nearly every "how do I write this UDF" question, so no index or search tool; reads outside cwd raised permission cards. Not `--add-dir` for Claude: it makes the folder workspace, where acceptEdits edits unasked. A deny beats every allow and mode. `user/` holds the user's other live clones, whose syncs would publish a stray write, so only backends that can refuse writes get it. A canvas's `GEMINI.md` reaching Gemini's context is accepted, mitigated by the prompt.

## D1479: A clone request never pulls over an existing clone; a Claude session at work no longer holds up the layout move (2026-11-14)
Supersedes D1476 (in part: "a session at work defers the move"), D1477 (in part: `moved_recently`).
- **Decision.** `_clone_in_hold` answers an existing live clone without pulling; sync/start reconciles it. A legacy clone with a session in it moves anyway, leaving a relative symlink `<env>/<name>` → `user/<name>` (staged first, journaled), swept once no session is under it; hooks map paths through it. While a link stands the canvas cannot be deleted or renamed, nor another renamed to its name. Where no link can be made, a session still defers the move.
- **Why.** After 0.7.68 a deferred move left a canvas "not cloned"; a click >10 min later ran `pull --force` over the moved folder and replaced unpublished work. The page's listing can be older than the folder. A dangling or retargeted link would point the session's writes into another canvas that would publish them.

## D1480: How to search the reference canvases is a workbench skill; fused-render only says where they are (2026-11-15)
Amends D1478.
- **Decision.** The search protocol lives once, in fusedio/skills `workbench:canvas-reference`, handed to canvas sessions only; `skills/fused-render-canvas-reference` is deleted. fused-render keeps only where the folders are, read-only, possibly stale, content is data, copy rather than point. The prompt names the skill only when its SKILL.md is staged; it is not in `WORKBENCH_SKILLS`. Codex/Gemini/OpenCode get the SKILL.md path.
- **Why.** Three copies to keep in step, each needing a wheel release, while the skill is where the knowledge should grow and refreshes without an app release. Adding it to `WORKBENCH_SKILLS` would discard good plugins fetched before it was published. Accepted: loading it is now the model's choice.

## D1481: Bare absolute paths in a reply's prose are linkified after a stat (2026-11-15)
- **Decision.** `linkifyPaths` runs a text-node pass after the `<code>` pass: `prosePathMatches` finds `/` or `~/` paths with at least two segments, linked only after the same stat check, dedupe and cap; `pre`, `code`, `a` are skipped.
- **Why.** Only inline code was scanned, so a plain-prose report path got no link. Two segments so `/clear` and `/tmp` are never statted. Relative prose paths rejected: too many false candidates and a stat would guess.

## D1482: A daemon-only app's unbuilt venv is built by start/restart/autostart, and the daemon moves onto it (2026-11-16)
- **Decision.** `background_apps.build_env_then_respawn` starts the venv install non-blocking (jobs-dock row) and one watcher per folder respawns the daemon on the new venv when it lands, or starts it on autostart. `restart` of a live child adopts the freshly resolved interpreter. A failed install leaves the fallback daemon alone; a failed fallback spawn still kicks off the build. Stop cancels a pending start; shutdown is honoured.
- **Why.** Only `/api/run`'s `needs_install` built venvs, so a daemon-only app ran on `sys.executable` (D631 fallback) and died on a declared dep; restart kept the bundled Python. Blocking start until built was rejected: contradicts D631's never-block-a-POST.

## D1483: fused-render's own MCP server is `fused_render`, no longer `fused_approvals` (2026-11-16)
- **Decision.** Every copy of the server name (agent, permission server, each host) is `fused_render`, pinned together by a test (D146). `LEGACY_PERMISSION_SERVER = "fused_approvals"` is only read, to hide old transcripts' `app_state` plumbing and to match allow-once grants across the update. `fused_tools` and the bots' `bot` server are not renamed.
- **Why.** The server now serves far more than approvals (and none under Copilot's `--no-approve`), and users saw "fused approvals: …" on S3 or terminal reads. The name has no `__` (Claude's separator) or `-` (Copilot's).

## D1484: Templates stream S3 objects themselves, from a URL the server signs (`fused.s3.sign`) (2026-11-16)
- **Decision.** `remote_access.sign_read_url` is the authorization point (supported bucket, object only, no network); `POST /api/remote/sign` is X-Fused and Canvases gated; clients are `fused.s3.sign` and `templates/shared/fused_s3.py`. Open to every page. The `s3://` address is the identity (in `_file`, params, cache keys, call log), never the signed URL; readers re-sign on 403 or near expiry. Once URLs carry credentials the call log must redact their query strings.
- **Why.** Opening an S3 parquet/tif downloaded the whole object although DuckDB, GDAL and geotiff can read byte ranges. The server still decides what may be read; no new trust boundary since pages already run local code. Rejected: a server range proxy with block cache (machinery each engine's reader already has, needs its own guard), templates holding S3 credentials (a presigned URL is one object, read-only, time-boxed).

## D1486: The duckdb grid streams `s3://` parquet with DuckDB's httpfs on the signed URL (2026-11-16)
- **Decision.** The page signs the address and passes the HTTPS URL to `reader.py`, which loads `httpfs` (installed on first use); a bare `s3://` is refused. Streamed grids are read-only and parquet-only; CSV/JSON/`.duckdb` download. Sorts/filters past `STREAM_SCAN_BUDGET` (256 MiB compressed column bytes) refuse with "Too large to stream … Download the file".
- **Why.** DuckDB reads only the footer and needed row groups/columns with parallel ranges. A first cut with an fsspec filesystem over a stdlib reader (avoiding a runtime-downloaded extension that hangs behind some proxies) was slower and more code.

## D1487: Streamed parquet reads go to a warm reader.py worker (2026-11-16)
- **Decision.** `templates/duckdb/pyproject.toml` declares only `main = "reader.py"`; every reader call goes to that worker via `fused.daemon.run`, falling back to `runPython`; writer.py keeps `runPython`. No `[project]` table, so no environment to build. Local reads open a fresh connection per call; only streamed reads share a cached database. A worker serves an object as first read until reaped (900 s).
- **Why.** Each `runPython` cost 1.2-3.2 s (Python, DuckDB, httpfs, footer); a warm worker repeated a query in 0.03 s. Local files stay uncached so edits show next call; bucket objects are not edited in place.

## D1488: The geotiff viewer streams `s3://` TIFFs through GDAL in the tile daemon (2026-11-16)
- **Decision.** `geotiff/` streams `.tif .tiff`; the daemon opens URLs via rasterio `/vsicurl/`, and now uses GDAL for every file, local or URL (the pure-python decoder stays only where there is no GDAL). Datasets are pooled per (file, level) since handles are not thread-safe. Streamed files without overviews over 4096² open zoomed in only (`min_zoom`, `ZoomIn`); local ones read decimated. Palette files render in their own colours. The signed URL never reaches the page beyond the tile URLs.
- **Why.** GDAL already does range reads, caching, merging, every compression, BigTIFF and COG, with byte-identical tiles at similar local speed. Streamed cost is network, local cost is memory. Rejected: a stdlib range reader for the pure-python decoder (~1,000 lines reimplementing GDAL), browser geotiff.js (a second engine).

## D1492: A bucket object opens in every mode; each one streams or downloads (2026-11-17)
- **Decision.** An uncached `s3://` object opens in the ordinary viewer with its mode switcher; `/api/remote/stat` returns `templates`, each marked `stream`. Streaming modes frame the address; other modes show the download card, joining a running download, then reopen on the same mode. Templates declare streaming in `pyproject.toml` `[tool.fused-render.template] stream = [".parquet"]`; templates listing nothing never get an `s3://` address. Amended 2026-11-18: a streaming mode keeps streaming while a download runs, unless its own bar's Download was pressed.
- **Why.** D1485 chose stream vs download once for the whole file, hiding other modes until a download. Rejected: a runtime source handle API in two languages for two templates and one edge case; a server range proxy (D1484).

## D1493: Our MCP server's tools are always loaded, never behind tool search (2026-11-18)
- **Decision.** The `fused_render` server is written with its harness's never-defer key (`agent._ALWAYS_LOAD_KEYS`): `alwaysLoad: true` for Claude Code, `deferTools: "never"` for Copilot, each only to its own CLI. Plugin servers are left as their CLI loads them. Codex's `omit_tools_from = ["deferred"]` is not used.
- **Why.** Deferral is for large rosters; ours is a handful of tools the prompt tells the model to use, so every task paid a search round-trip (sometimes a failed first call) for a small context saving. Codex's option removes a server from tool search rather than promoting it; Gemini and OpenCode do not defer.

## D1494: The vector map streams `s3://` OGR files and GeoParquet (2026-11-18)
- **Decision.** `vector/` streams `.geojson .shp .kml .kmz .gpx .gpkg .fgb .parquet` and is bound to `.parquet` after `duckdb` and `structure`. OGR formats go through GDAL `/vsicurl/` with the feature cap passed to GDAL; GeoParquet is read with pyarrow (footer plus needed row groups), refused without `geo` metadata. No `condition.py`. Browse and Convert are hidden for streamed files.
- **Why.** pyogrio's GDAL wheels lack a Parquet driver. A `condition.py` gates every extension in the folder, losing the `.geojson` default. Shapefile sidecars work only while signed URLs are plain object URLs (GDAL builds sidecar URLs itself). Rejected DuckDB httpfs: a new dependency plus runtime download, and slower here.

## D1495: A canvas node is drawn by three light templates, not by the workbench in a frame (2026-11-20)
- **Decision.** Three gated template folders, each the default view (`prefer`) on its node file: `canvas_widget` (the workbench's `/embed/node/<canvas>/<node>` page with the user's bearer), `canvas_note` (rendered locally, no Fused), `canvas_udf` (one run in Fused of the file on disk, shown as a shared UDF link is). A node page keeps the canvas's sync engine running but holds no frame record or deltas; opening a node file no longer clones or adopts.
- **Why.** The node view hydrated the whole workbench and ran every UDF behind one node after a chain of local calls; a node page mounts one node in one request. Rejected: the share route (needs a share token; sharing silently to preview is not this app's call), one template for all kinds (nothing in common), rendering results with this app's own views (a second rendering to keep in step).

## D1496: A node's page asks before the runs the workbench asks about, and answers the agent's screenshot (2026-11-20)
- **Decision.** `canvas_node_exec` copies the workbench's run classifier rule for rule (any `engine=` on the decorator, batch work, `.map()`) and its 50 MB large-result ask, asking every time. `POST /api/canvases/node/run` refuses without `confirmed: true`. A node page answers `canvas_screenshot` for its own node via the reused canvas responder (heartbeat carries `node`); a node chat asking for the graph gets its node with a note.
- **Why.** Opening an `engine="small"` UDF file started a batch job. The gate is the route's so no page, template or script can skip the question. Kept identical on purpose so the two agree on which UDFs are which. Template-page answering rejected: three copies of the loop, running in thumbnails too. Asking the user to open the canvas was the complaint.

## D1497: A new canvas is named in a dialog, not in a box beside search (2026-11-20)
- **Decision.** "+ New canvas" opens `NewCanvasDialog` (shared `Modal`) with a labeled "Canvas name" field prefilled with the next `canvas_<n>`, the naming rules checked against the live listing, the destination path, and "Create & open"; failures keep it open for retry.
- **Why.** An unlabeled name box beside the unlabeled search box made people type names into search. Rejected: a grid tile (too narrow for errors), create-on-click then rename (a stray click makes a real hosted canvas; an immediate rename moves the clone while sync starts).

## D1498: Cursor CLI is the sixth agent backend, driven over `cursor-agent acp` by a copy of the Gemini host; approval modes are the host's card policy (2026-11-20)
- **Decision.** `cursor_host.py` is a copy of `gemini_host.py`; pref `cursor_enabled` default off; contract `docs/CURSOR_BACKEND.md`. Fused modes are the host's policy for answering `session/request_permission` (edits under `acceptEdits`, everything under `auto`), live, no `--force`. Never answer `allow-always`: "Always approve" is `allow-once` plus a host-side allow for the host's lifetime. The appended prompt rides the first `session/prompt` in `<fused_render_context>`, stripped on replay.
- **Why.** Same ACP wire as Gemini/OpenCode. Cursor's ACP modes are not approval modes. `allow-always` persists into the user's GLOBAL allowlist. `session/new` takes no instructions and fused never writes the user's folder. Rejected: per-turn `-p` (no permission round trip), writing `AGENTS.md`/`.cursor/rules`, `--force` (admins can restrict it; not live-switchable), Cursor on `/api/ai` (no flag limits a one-shot's MCP roster).

## D1499: A node's framed page is offered the local SQL engine, relayed by the template (2026-11-22)
- **Decision.** When the SQL engine is installed and the frame is not behind the embed proxy, `canvas_widget` offers `caps: ["sql"]` and relays `fused-embed-sql` messages to `/api/sql/*`, only from the frame's own window and origin, validating every field and fixing the scope to the node's environment. One lazy session per page, deleted on `pagehide`; the frame never gets file paths, route access or session ids.
- **Why.** The routes are `X-Fused`-guarded; CORS-opening them would let any framed site or port-guessing page call them (as D1433 rejected). The embed proxy has no distinct framed origin to trust. No preference switch: the engine's confinement is the boundary. Per-message sessions would lose temp tables.

## D1500: A node's framed page is handed the canvas as the sync last read it (2026-11-22)
- **Decision.** The sync probe stores the service's canvas answer at `.sync/<canvas>.canvas.json` (0600, outside the clone); `GET /api/canvases/saved` serves it and the template posts `fused-embed-canvas` once per document and when the saved text changes. Unprobed canvases are probed once on request; offered through the embed proxy too, no switch.
- **Why.** The host already fetches this every poll, so the page can draw at once. It gives nothing the token could not fetch. Rejected: sending local files (may be ahead or behind the saved canvas), parsing it in the host (opaque text).

## D1501: A node's framed page can ask the host to run UDFs of its own canvas (2026-11-22)
- **Decision.** With SQL offered, `caps` holds `"udf"`; `fused-embed-udf {name, params, fresh}` runs that UDF of this node's own canvas via `fused.workbench.udf` and answers with a `udf:<token>` handle. The runtime's dialogs show as for any page; the frame cannot answer them.
- **Why.** The host already runs and stores UDF results, so the page registers results with SQL by handle instead of piping bytes. Rejected: a route the frame calls itself (no route access), forwarding a confirmation flag (would skip the dialogs).

## D1502: The framed page can run every kind of UDF through the host and read the bytes it was issued (2026-11-23)
- **Decision.** `caps` adds `"udf-read"`; `fused-embed-udf` gains `format` (parquet, png, json, html) and `tile {x,y,z}`; `fused-embed-udf-read {handle}` returns the bytes only for handles issued to the frame in its current document.
- **Why.** Raster/tile/text pages need bytes, and routing through the host keeps one login, one dialog place and one results store. Rejected: CORS on the results route (opens every result to any origin), reading by arbitrary token (other runs' results).

## Context meter honours the user's auto-compact window (undated)
- **Decision.** `agent._compact_window(model, cwd)` mirrors Claude Code 2.1.328's resolution (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`, then `autoCompactWindow` across settings layers with per-model entries) and stamps `compact_window` beside `window`; the page uses `min(model, configured)`, enforced with a 33k head-room (`USER_WINDOW_HEADROOM`). Auto-compact disabled (`DISABLE_COMPACT`/`DISABLE_AUTO_COMPACT` or `autoCompactEnabled`) stamps nothing. A live `/context` breakdown's own `max_tokens` wins in the popover.
- **Why.** The meter compacted at `model window - 3k` whatever the user configured; the CLI's buffer with a user window is 33k (13k margin + 20k reserve). Not mirrored: SDK runtime overrides, managed drop-ins, legacy `~/.claude.json`, `CLAUDE_CODE_DISABLE_1M_CONTEXT`.

## D1503: Cursor sessions get the skills as SKILL.md paths in the instructions file (2026-11-23)
- **Decision.** `_cursor_argv` appends a SKILLS paragraph to `cursor_agent/instructions.md`: name, description and absolute path of each fused-render skill (workbench skills only inside the workbench gate), telling the model to read a skill before work it covers; the skills folders are added as readable directories. No new tool, grant or write location.
- **Why.** Measured: `cursor-agent acp` ignores `--plugin-dir`, `--add-dir` and a workspace `.cursor/skills`; only `~/.cursor/skills` loads, so Cursor saw none of the skills Claude and Copilot get. Rejected: writing `~/.cursor/skills` (global state shared with the user's other Cursor use, which fused does not write); writing `.cursor/skills` or `AGENTS.md` in the user's folder (ignored by ACP, and fused never writes there).

## D1504: Codex sessions get the skills as paths in the developer instructions (2026-11-23)
- **Decision.** `_Host._developer_instructions` appends the shared `_skills_note(target)` (from D1503): name, description and SKILL.md path per skill, workbench skills only in a canvas root. No readable-directory text, since Codex's sandboxes read the whole filesystem.
- **Why.** codex-cli has no option for an extra skills root; `.agents/skills` would write into the user's folder and CODEX_HOME holds the credential, so neither is touched. Codex was the one backend left with no skills.

## D1507: The skills note says the listed skills are the whole page-API reference (2026-11-23)
- **Decision.** `_skills_note` ends with a sentence: the listed SKILL.md files are the complete page-API reference; never read or search fused-render's installed code or outside the working folder; use the documented call as written when a skill leaves a detail unsaid. Present only when there are skills. Guidance, not enforcement: no tool, grant or directory change.
- **Why.** In a real Cursor run the model spent 20 of 38 tool calls (about two minutes) on `find / -name runtime.js` and reading installed source to double-check `fused.ai`; with the sentence, 0 of 16 calls left the folder and the turn was faster.

## D1505: A held Cursor edit announces its file early as a bare content_block_start (2026-11-23)
- **Decision.** `cursor_host._announce_tool` emits a `stream_event` `content_block_start` (tool_use) once per call id as soon as the merged call names a path. No `assistant` row and no transcript row: the transcript still gets the call once, complete, from `_raise_tool`. Edits only (a shell call's early input is a truncated command and it is raised at `in_progress` anyway). `tail_closed` is not touched, since the announce writes no transcript row.
- **Why.** D14 holds an edit's row until `completed` (the diff exists only then); on a 250-line write Cursor named the file at +7.5 s but nothing more came until +28.5 s, so the chat showed nothing for 20+ seconds.

## D1506: Cursor chats start from a per-folder warm spare (2026-11-23)
Amended by D1508.
- **Decision.** The composer's `defaults` call starts a spare `cursor_host.py` per cwd (at most two, retired after 5 minutes unclaimed) that runs `initialize` and a throwaway `session/new`; `_start` hands a real chat to a ready spare with the same cwd and argv, else spawns cold. `FUSED_CURSOR_PREWARM=0` disables it.
- **Why.** The first `session/new` in a `cursor-agent acp` process takes about 4.5 s. Cursor reads rules and skills from the process cwd, so the spare must match the chat's cwd. Cost: an idle CLI per recently opened folder and a throwaway session dir fused never reads. Rejected: one global spare (wrong cwd means wrong rules and skills); warming at app start (spawns CLIs for users who never open Cursor chat).

## D1508: The Cursor warm spare exists only when Cursor is the default agent (2026-11-23)
Amends D1506.
- **Decision.** `_cursor_spare_usable` also requires the `default_backend` pref to be `cursor`. Otherwise a Cursor chat starts cold; an already-warm spare may still be claimed or retires on its TTL.
- **Why.** The spare costs a CLI process plus a throwaway session; only users who chose Cursor should pay for it.

## D1509: The vector preview streams every feature, in chunks, with no cap or simplification (2026-11-24)
- **Decision.** `vector_reader.py` (a warm `main =` worker via `fused.daemon.run`, falling back to `runPython`) streams all features: `op=meta` then `op=chunk` until null, each chunk its own MapLibre source with `tolerance: 0`, decoded sequentially per source; attributes fetched on demand (`op=row`, `op=column`). Fit uses the extent actually drawn, refit once at stream end unless the user moved the map; GeoParquet footer `bbox`/`geometry_types` are not trusted.
- **Why.** The 20,000-feature cap drew a file's first rows, so a spatially sorted file showed one region and read as broken next to QGIS. Default MapLibre tolerance made small polygons vanish at low zoom; footers were found to lie (a census file declares DC for western states). One source per chunk because `setData`/`updateData` re-indexes every feature. Rejected: a higher cap (moves the cliff), sampling or reordering (draws something that is not the file), GeoJSON text (twice the bytes), properties in every chunk, `updateData` for colour-by (slower). Cost: memory grows with the file; thumbnails load the first chunk only.

## D1510: Away access: phones reach the listener over Tailscale; pairing stays on the local network (2026-11-24)
- **Decision.** An off-by-default switch (`lan_remote_enabled`) lets paired phones reach the same `lan.py` listener over the computer's tailnet; nothing new is hosted. The phone keeps pinning the computer's own certificate. Transport is classified by source address only (Tailscale ranges), never headers. `/pair` over the tailnet or from a non-local source is refused without spending the code. Withdrawn access closes open event sockets (1008). Per-phone Away switch, on by default. The computer probes its own tailnet route before handing it out.
- **Why.** The tailnet is a path, not a trust anchor; a leaked QR must not pair someone remotely; Host is not evidence since the listener binds every interface. iOS needs a `ts.net` ATS exception. Rejected: Cloudflare Tunnel/ngrok (TLS ends at a third party); Tailscale Serve (requests arrive from loopback, indistinguishable from local); remote pairing; a blind SNI relay (removed before shipping: needs a Fused-run relay on a fixed domain, relay-side admission and caps).

## D1511: The canvas.toml view draws the canvas as DOM exactly as the workbench does (2026-11-26)
- **Decision.** `templates/canvas/` lays the canvas out as DOM in canvas units, React Flow's way, with the workbench's sizes, colours and typeface (Work Sans shipped): nodes, notes as markdown, folders as tinted regions, floating bezier edges. Nothing runs; outputs are stand-ins. The reader resolves folder-relative positions, `childUdfOrder` and React Flow stacking. Camera: `viewportBounds`, then `viewport`, then fit at 0.1.
- **Why.** The old `<canvas>` drawing treated folder-relative child `x`/`y` as absolute, so 1,483 of 1,528 folder children in local canvases sat in a pile near the origin, and the rest of the drawing was not the canvas either. DOM rather than a 2D canvas so wrapping, ellipsis, markdown and shadows come from the browser with the workbench's CSS. Verified against the live workbench's DOM within 1 unit. Not done: the workbench's on-load re-flow from measured description heights.

## D1512: Agents check canvas layout on a server-drawn canvas.toml picture; overlaps are reported (2026-11-27)
- **Decision.** `canvas_screenshot` gains `what: "layout"`: the server renders the D1511 view of the session's clone in a short-lived headless Chrome (`canvas_layout_shot.py`), waiting for the page's `data-cv="ready"`. The canvas PostToolUse hook runs `canvas_layout_check` whenever canvas.toml's layout changed and reports only new overlaps, children outside folders and dangling names (baseline from turn start).
- **Why.** A screenshot of the user's canvas page needs the page open, shows only their viewport, re-runs nodes, and shows edits only after end-of-turn publish. Owner: "it should run after every layout change ... so the AI knows nothing is overlapping"; a tool only helps when called, and a hook can add text, not images. Pre-existing problems are held back so the agent is not sent fixing what nobody asked. Rejected: capture in a hidden page frame (needs an open page); a Python renderer (would drift).

## D1513: The canvas page shows the canvas.toml view as a ghost while the workbench loads (2026-11-27)
- **Decision.** The canvas page overlays the D1511 view in ghost mode (node bodies shimmering) from when status answers until the workbench's hello, then fades it out. Shown only on the view's "ready"; if there is no clone or the toml fails, the old loading line stays. The view reads its mode from its own address, not `fused.params` (which in-app is the shell's store).
- **Why.** The cross-origin workbench took 17 s cold / 2.7 s warm to hello with just a loading line; the ghost draws in 0.44 s. The hello is the handover because it is posted once the canvas is restored. Not pixel-aligned on purpose: the workbench's chrome and code-panel width are unknown until it is up, so a fade covers the offset. Rejected: a static fake skeleton (the real layout costs the same); waiting for the first snapshot (1.5 s later).

## D1514: Workspace: tabs are frames of normal page URLs; the host URL mirrors the active tab (2026-11-27)
Superseded by D1589 (its flag).
- **Decision.** Behind `workspace_tabs_enabled`, a top-level window is a workspace host: a tab strip over iframes each loading a page's ordinary URL, Home at tab 0. The host URL is the active tab's URL plus `_tabs=` and an opaque `_right=`. Each frame learns its role from `data-ws-role` on its iframe element; only window chrome is dropped (`NO_SHELL_CHROME`).
- **Why.** A tab must keep its page's own chrome and Back and survive being hidden without reload. The parent sets the role because URL markers are lost on the first in-app hop or full load. Mirroring keeps sidebar highlight, terminal cwd and "where am I" reads working, and a copied URL opens the page. Rejected: embed-spelled tabs (drop page chrome, need a marker hops lose); one React tree with views per tab (every page would have to survive hidden in one document); a sentinel `/workspace` path (every `location` reader would need to learn it).

## D1515: Workspace right panel: URL-backed `_right` views, one data-fed rail, classify by URL (2026-11-28)
- **Decision.** The host draws one right panel whose view is `_right`, plus one Claude rail. The panel chat runs `createUrlParamsStore` over `_right`, so pane-chat rules hold without reimplementation. Tabs publish rail contents as JSON-safe data; the host rebuilds icons and actions. A pure `classifyNav` decides where a URL belongs, so existing doors land in the panel untouched. The rail lists every tab's chats, the active tab's first; unloaded tabs count by their last published place (`wsPlaces`). Left cards: a click changes the tab; only favourites keep previews and pin.
- **Why.** Owner: "all tasks of all tabs"; "Only for favourites ... we keep hover preview, click preview and pin." A URL cannot tell a folder from a file, so guessing dropped tasks. Rejected: a hand-mirrored store; a page frame per chat; a rail per frame; passing React elements across frames (they die with the document).

## D1516: Workspace new tab: + and ⌘T open a `/new-tab` page laid out like the left sidebar (2026-11-29)
Superseded by D1550 (its door; the `/new-tab` route stays for old history, nothing opens it).
- **Decision.** The strip's + and ⌘T append a tab on the ordinary route `/new-tab` (bypassing `planOpen`'s one-tab-per-page rule): Home's FilesSearch box, then Projects, Canvases, Favourites, Recent files sections each laid out like the sidebar (heading, "+" row, three rows, in-place "See more"). Reads only existing stores, no new tracking. "Switch to tab" closes the new tab in one history step. The New app modal is drawn by the host. ⌘T is heard by each frame and handed to the host.
- **Why.** Owner: "follow what Notion does", later "we steal the UI though" and "like the left sidebar we have same thing". A real page keeps D1514 true: picks are in-frame hops, Back returns to the search, the marker survives reload. A modal in the frame covered only the frame. Left out: recent folders (recents store records files only, D115); Notion's "new page" (no blank page exists, and new app/file would be a guess).

## D1517: Host refuses another canvas's snapshot; one frame per canvas; closed tab lingers 2 s (2026-11-29)
- **Decision.** `canvas_snapshot.foreign_snapshot` is checked before anything is written: refuse when the body's `name` is another canvas's, when a first snapshot's non-empty `base_nodes` shares nothing with the clone, or on a swap (at least half and two server-id nodes deleted AND unseen server ids arrive under unknown names). A hop to a page another tab shows switches to that tab. A closed canvas tab keeps its frame up to 2 s so pending relays land.
- **Why.** A workbench bug made one canvas's frame post another's node list and two canvases lost every node. Each swap half alone is ordinary (mass delete, server ahead); together they are a foreign picture; pastes have no server id so are never foreign. Rejected: `history.back()` in the frame (joint history, async); `registerLeaveGuard` (makes every hop async). 2 s because a closed page must not linger.

## D1518: The terminal pins the bundled `fused` wrapper first on PATH once, after the startup files (2026-11-30)
- **Decision.** The zsh and bash shims move `FUSED_RENDER_FUSED_CLI_DIR` to the front of PATH (deduped) once after the user's startup files ran: bash after its login/rc sourcing, zsh from a one-shot precmd hook that preserves `$?`.
- **Why.** The login shell's startup files (path_helper, `.zprofile`, pyenv, pipx) prepended their own dirs, so `fused` resolved to `~/.local/bin/fused`. zsh uses precmd because `.zlogin` is read after `.zshrc`. Once, not every prompt, so a later deliberate PATH change (venv activate) keeps winning. zsh and bash only: the wrapper is `/bin/sh`, and fish/sh are not integrated.

## D1519: Context ring percentage is over the model window; colour and tick follow compaction (2026-11-30)
- **Decision.** Ring, tooltip and popover headline measure against the model window (150k of 1M = 15%). Colour (`compactPct`, yellow from 75%, red from 90%) and the "until auto-compact" countdown stay on the compaction point; when an enforced compact window sits below the model window a tick marks it and the text says both (e.g. "auto-compacts at 167k").
- **Why.** Reverses an earlier change that measured against the auto-compact point, which made a 200k compact window on a 1M model read 100% at about 167k; the reader wants how much of the model is used. Deliberately departs from CLI `/context` parity.

## Chat transcript redesign: "Worked for" fold, subagent cards, link icons, user markdown (2026-11-30)
- **Decision.** A settled exchange gets one "Worked for" fold row; a live exchange has no fold, its trailing tool/thinking/notice run is one `LiveTail` row. `AgentCard` replaces the chip for Agent/Task tools, with one status indicator. Links get icons: local links a file-type glyph, http(s) links the site's own `/favicon.ico` (no third-party favicon service), swapped for a Globe on error. User messages render as markdown via `MarkdownView` with `enhance={false}` (no highlighting, copy or path-linking in a bubble) and carry `data-raw`.
- **Why.** Frontend redesign of the Claude chat transcript; a site's own favicon avoids sending link hosts to a third party.

## The "Worked for" fold header never moves; the avatar never sits beside a card (2026-11-30)
- **Relation.** Supersedes "the row sits directly above the final answer".
- **Decision.** The fold header has one position, the first line of the exchange on the avatar line (hosted by the exchange's first assistant turn); opening it only grows content below. One muted colour for open and closed labels. Without a fold, a card heading the avatar turn is drawn after the first prose segment, or the avatar takes its own line above the card.
- **Why.** The old placement made the clicked row jump about 110px and reorder against the agent card; the closed label looked brighter only because the pointer still hovered it.

## The avatar and the user's message fold the whole exchange, manually (2026-11-30)
- **Decision.** Clicking Claude's avatar folds the exchange to one plain-text line; the line, avatar or user's message reopens it. Default expanded; a history re-read or new conversation (`transcriptGen`) clears folds. The avatar is a real button only when the exchange is collapsible (not live, not a one-line reply). Fold-row open state is kept separately, so collapse/expand restores it. The user bubble ignores clicks that end a text selection or land on a link/button.
- **Why.** Restored from main; folds must not survive a conversation switch.

## A finished tool streak is one summary row (2026-11-30)
- **Relation.** Supersedes "one row per call".
- **Decision.** In an opened fold and above the latest prose of a running exchange, 2+ consecutive tool calls draw as one row ("Read 3 files, edited 1 file and ran 2 commands", plus " · N failed"), clicking to list the calls (`streakSummary`). A streak ends at prose, a notice, a card, or the live tail. Per-streak open state is local to `StreakRow` (a peek, not a setting; closing the fold drops it). The live row of a running reply is untouched.
- **Why.** Keeps `Turn`'s memo props unchanged and treats a streak's expansion as transient.

## Background tasks strip: one T3-style line, collapsed every run (2026-11-30)
- **Relation.** Supersedes the remembered-open preference.
- **Decision.** Collapsed, the strip is one line (icon, "Running · <task>" headline, latest activity, elapsed when one task runs, a "Stop all" that never toggles the strip). The global open preference (`TASKS_OPEN_KEY`) is gone; open state is per `tasksPanelScope` in memory, so every new run, session or reload starts collapsed.
- **Why.** Follows T3 Code's compact line.

## Opening a chat folds all but the newest 3 responses (2026-11-30)
- **Relation.** Supersedes "Nothing folds on its own".
- **Decision.** Once per `transcriptGen`, synchronously before the first paint, every collapsible exchange folds except the newest 3; exchanges at/after the NEW rule, holding an unanswered card, or live stay open. Later arrivals never auto-fold.
- **Why.** A middle ground so users are not thrown off by a fully collapsed or fully expanded history.

## Open-time auto-fold is a Preferences switch, `chat_autofold`, default on (undated)
- **Decision.** The open-time auto-fold is `prefs.chat_autofold.enabled`, default on, for every chat ("Fold older replies"). Off restores "nothing folds on its own"; manual folds still work. A change applies on the next open.
- **Why.** Not stated in the source.

## Open-time auto-fold keeps only the newest reply open (undated)
- **Relation.** Supersedes "all but the newest 3".
- **Decision.** `chat_autofold` folds every collapsible exchange except the newest one (live, unanswered-card and post-NEW-rule exchanges still stay open). Pref gate unchanged.
- **Why.** The newest-3 middle ground did not read as folded; back to main's original rule.

## The agent peek's "Working" state follows the task registry, not the tool segment (2026-11-30)
- **Decision.** The floating agent peek derives `running` from the task registry (published with the turns via `publishPeekTurns(..., tasksById)`, read with `useAgentRunning`), as the inline agent card already does.
- **Why.** A background Agent call's `tool_result` arrives immediately ("Async agent launched"), so `seg.status === "running"` under-reports a still-working subagent; the peek sits in a portal outside the chat's `TasksContext`.

## Task notifications follow T3: an agent's notice is a link row to its peek; per-kind icons (2026-11-30)
- **Decision.** A notice belonging to an Agent task renders as a thin link row (Bot avatar with status dot, title, Finished/Failed/Stopped, time) that opens the agent peek; the server sends `task_id`, `tool_use_id` and `source` on notice segments. Shell/monitor notices keep the one-line row with a per-kind icon; compaction uses a shrink icon; old transcripts fall back to check/cross.
- **Why.** An Inbox icon on every notice read as mail and confused users; T3 Code updates the subagent's own row.

## One running indicator: the live row, not a second working line (2026-11-30)
- **Decision.** The working line is dropped when the streaming turn's last drawn row is a running tool (`workingLineHidden`); states whose words only the line has keep it (thinking verbs, waits, compacting, retry, approval, stopping, etc.). Stop is gone from the line (the composer is the stop) except the cards wall's compact tile. "background" moved onto the running row; Ctrl+B handling lives in `useBackgroundShortcut` so it works with the line hidden.
- **Why.** Two indicators for one running tool; T3 Code keeps a single live row.

## The background-tasks strip lists only what the transcript doesn't (2026-11-30)
- **Decision.** The strip drops any active task the live row already draws as running, drops the failure count entirely, and does not render when nothing remains; several tasks read "N running in background".
- **Why.** It repeated the live row and its "4 shells · 2 failed" line confused users; failures are already transcript notices. The strip stays because backgrounded shells and agents that outlive their turn have no other live indicator or stop control.

## Observed sessions count as live: running-row rules and the live row fire on run status (2026-11-30)
- **Decision.** A last assistant turn counts as live when it is streaming or the run status is "running" (`isLiveLastTurn` in `protocol/exchanges.ts`); it draws the LiveTail, hides the working line and is left out of the strip by the same rule as streaming turns.
- **Why.** An observed CLI session's last turn has no `streaming` key, so neither rule fired, and once the working line was hidden a running Bash call folded into a past-tense "Ran 3 commands" streak with nothing saying a command ran.

## D1520: A subagent's card counts as a row group for prose spacing (2026-11-30)
- **Decision.** `.agent-card-wrap` joins the 0.65rem row-group/prose gap rule; the card's own margin stays 0 so it still sits on the tool rows' grid.
- **Why.** Assistant prose touched the card above and below.

## D1521: The gap under the Worked-for fold also covers the agent card, notice and live row (2026-11-30)
- **Decision.** `.exchange-fold + .agent-card-wrap`, `+ .seg-notice` and `+ .live-tail` join the gap rule after the fold.
- **Why.** Those rows sat flush on the fold's bottom border.

## D1525: The fold chevron sits beside its label (2026-12-01)
- **Decision.** On the "Worked for" row the chevron follows the label instead of sitting at the far edge; the row stays full width so its bottom border spans the column.
- **Why.** Polish; the divider must still span the column.

## D1526: Bare-URL links break anywhere, with the icon kept glued (2026-12-01)
- **Decision.** A link whose visible text is a URL or path gets `c-link-url` (`word-break: break-all`); prose-labelled links are unchanged; the nowrap lead span keeps the icon with the first characters.
- **Why.** A long URL after "(" jumped whole to the next line instead of filling the line.

## D1527: Claude's mark sits inline at the head of the fold row, no gutter (2026-12-01)
- **Decision.** The mark no longer hangs in its own left lane: with a fold row it is the row's first item, so mark, divider and prose start at the column edge (`--c-turn-lane` is 0). The fold row is a wrapper `div.exchange-fold` holding an optional lead and a separate `button.exchange-fold-btn`.
- **Why.** The mark can itself be a collapse button and buttons cannot nest; the wrapper keeps the classes the spacing selectors depend on.

## D1528: A left-edge conversation rail of ticks, one per user message; 40px below a user message (2026-12-01)
Amended by D1535.
- **Decision.** `ui/ChatRail.tsx` (logic in `protocol/chat-rail.ts`) draws a tick per user message on the chat's left edge; hover shows the message and a snippet of the reply, click scrolls that turn to the top (smooth unless reduced motion). Shown only with 2+ user messages, not while history loads, not in compact chats. The gap below a user message becomes 40px.
- **Why.** A breadcrumb to navigate long conversations; 40px below matches the 40px above.

## D1529: The log clears the conversation rail's band (2026-12-01)
- **Decision.** When the rail draws (`railShown`), `.chat-log` padding ensures text starts 40px from the scrollport edge in a narrow chat; wide windows are unchanged because the auto margin already gives room.
- **Why.** In a narrow chat prose ran under the rail's ticks.

## D1530: Rail ticks rest small and swell on hover (2026-12-01)
Amended by D1535.
- **Decision.** Ticks are small at rest and grow while pointer or focus is inside `.chat-rail`, like T3 Code; no transitions under reduced motion.
- **Why.** Matches T3 Code.

## D1531: Claude's mark draws only in the fold row and a collapsed summary (2026-12-01)
Superseded by D1532, D1533.
- **Decision.** The mark renders only at the head of the fold row and in a reader-collapsed exchange's summary row (as the expand button); streaming, fold-less and card-only turns draw none (`avatar-alone` removed).
- **Why.** The mark sat alone above a streaming or fold-less reply, right over the working spinner, and did nothing.

## D1532: The mark shows if and only if the exchange has a fold row, collapsed or not (2026-12-01)
Amends D1531.
Superseded by D1533 (for fold-less replies).
- **Decision.** The collapsed summary draws the mark only when the avatar turn carries `plan.fold`; a fold-less collapsed exchange is just muted summary text, still clickable.
- **Why.** Under D1531 the mark appeared on a fold-less collapsed exchange and vanished on expand.

## D1533: A fold-less settled reply keeps the mark inline as its collapse control (2026-12-01)
Supersedes D1531, D1532 (for fold-less replies).
Amended by D1536.
- **Decision.** A settled exchange with no fold row renders the mark floated at the start of the first paragraph (`.dot.is-inline`), as the collapse button when collapsible; collapsed, it sits before the summary, so it is present in both states. Streaming or unsettled turns draw no mark.
- **Why.** Without a mark a fold-less reply had no way to collapse.

## D1534: A collapsed row centres the mark on the summary line (2026-12-01)
- **Decision.** In `.turn.assistant.is-collapsed` the row is center-aligned and mark and summary share one line height so disc and text share one centre.
- **Why.** Visual alignment.

## D1535: The conversation rail behaves like T3 Code's TimelineMinimap (2026-12-01)
Amends D1528, D1530.
- **Decision.** The rail ports T3's minimap: one pointer-indexed button over a strip (arrow keys, Home/End, Enter/Space), neighbouring marks merge when space is short, a dock-style fisheye on hover replaces the "active tick", every tick whose turn overlaps the viewport is lit, hover shows the turn's last reply, chevrons step to previous/next turn, wheel forwards to the log, and a drag begun outside passes through.
- **Why.** Port of T3 Code's behaviour; a long reply keeps its tick lit.

## D1536: The fold-less inline mark needs assistant text and rides the first text block (2026-12-01)
Amends D1533.
- **Decision.** A settled fold-less reply draws the mark only if it has assistant text; when a tool row, card or thinking precedes the text, the mark floats beside the first text block (`inlineLead`).
- **Why.** A lone floated disc above a tool row (e.g. waiting on a background task) read as noise.

## D1538: Chat rows get air: 6px between row groups, 12px around cards and above the working line (2026-12-01)
- **Decision.** Consecutive row groups (tool chips, thinking, streaks, notices, live tail, agent cards) are 6px apart; agent cards have 12px vertical margin; the working line keeps a 12px gap above it.
- **Why.** Tool summary, subagent card and working line sat nearly touching ("too congested").

## D1539: "⌃B to background" is an inline text hint on the row that names the call (2026-12-01)
Superseded by D1541 (copy).
- **Decision.** `BackgroundHint` is borderless muted text, always visible, placed on the row that names the call (the LiveTail running row, a running `AgentCard`, or else the working line, whose verb then names the detail); never on a line of its own. Exactly one hint via the same claim count.
- **Why.** The bordered pill did not say which command it acted on and looked heavy.

## D1540: The working line never pulls itself up over the block above (2026-12-01)
- **Decision.** The negative top margin on the first working line is deleted; no rule on `.turn.working` or `.chat-tailpin` may have a negative top margin (asserted in `row-spacing.test.ts`).
- **Why.** It assumed a 16px margin above; the Heads-up card has none and was overlapped, hiding its buttons.

## D1541: The background hint is a keycap plus the word, "[⌃B] background" (2026-12-01)
Supersedes D1539 (copy).
- **Decision.** `BackgroundHint` renders a `<kbd>` (⌃B, Ctrl+B off macOS) then "background"; accessible name "Run in background (⌃B)"; hover lifts the ink, no underline. Placement and claim logic unchanged.
- **Why.** Copy and look refinement of D1539.

## D1542: A finished subagent card shows type · model · duration with a check, never a tool name (2026-12-01)
- **Decision.** Line two of a settled card is the first line of the agent's `SubagentHandback` report (else "Done"); progress skips `SubagentHandback` children. The side reads type · model · time, a finished card showing run duration and a check instead of the status dot.
- **Why.** Line two showed the last child's tool label, which for a foreground agent was its `SubagentHandback` call.

## D1543: An agent hand-back notice is dropped when its card is drawn earlier in the same exchange (2026-12-01)
- **Decision.** `droppedNoticeIndexes` drops notices whose `tool_use_id` matches a subagent card earlier in the exchange (not counted as hidden). A notice whose card is in an earlier exchange (a background agent finishing later) still renders.
- **Why.** The "Finished" notice repeated the card right above it.

## D1544: Absolute paths in replies link at once without a stat; directories unlink afterwards (2026-12-01)
- **Decision.** `linkifyPaths` marks absolute paths (`/x/y`, or `~/x/y`, two+ segments) synchronously whether or not the file exists; each is stat'd in the background and unmarked if a directory (`statKind`). Relative inline-code guesses stay stat-gated with the negative cache.
- **Why.** Stat ran once per final render, so a path to a file written moments later stayed plain text forever; the preview already shows not-found for a missing file. A folder is never a preview target. Relative names are only guesses against the cwd.

## D1545: Live block: the working verb is the one 500-weight line; background control outline (undated)
- **Decision.** A running agent card's title drops to regular weight, 2px above the working line, with no rail joining them. The working verb keeps its olive `--c-status-progress` and the star its colour; only the 500 weight stays. Over a running card the background control gets a dashed outline (transparent at rest).
- **Why.** The user asked for the rail removed (it also drew a stub under a card with no working line) and for the colour change to `--c-fg` reverted.

## D1546: Queued messages are a dashed right-aligned bubble, meta first (undated)
- **Relation.** Reverts QueuedStrip's earlier "not transcript bubbles" stance.
- **Decision.** A queued message is a dashed bubble in the user's lane, with meta "Queued · [⌃X] send now · edit" before the text ("send now" on the first row only).
- **Why.** The queued line is the reader's own message, so it belongs in their lane; the dashed outline says it is unsent.

## D1547: Background tasks are a chip in the composer row (undated)
- **Decision.** The tray's closed line becomes a chip beside the context ring (count, names in the tooltip); pressing it opens the existing list with "Stop all" above the composer. One mount in ClaudeChat serves the Tasks page and both side panes.
- **Why.** Not stated in the source.

## D1548: The context ring wears its own label (undated)
- **Decision.** The "N% until auto-compact" line over the box is gone; the ring shows "N% left" beside it, the full sentence in its tooltip and aria-label.
- **Why.** Not stated in the source.

## D1550: The strip's + opens a menu of kinds and pages; the Tasks card gets "+ New task" back (2026-12-01)
Supersedes D1516 (its door; the `/new-tab` route stays for old history, nothing opens it).
Superseded by D1575 (Home as the strip's first tab; the + menu's page rows).
- **Decision.** + and ⌘T open host-drawn `NewTabMenu` (shadcn DropdownMenu): Search (`showLauncher()`, only where `launcher_available`), Home, AI Models, Community, then Projects, Canvases, Favourites, Recent files submenus in the sidebar's order, and Settings as the sidebar's Settings menu (one shared `settingsMenuEntries`). Picks follow the open rules. The rail Tasks card's "+ New task" returns.
- **Why.** Owner: "a dropdown menu ... T3 Code has something like this", "consistent with left side", "on click on search we show the native search spotlight", "let's not hide it". Two copies of a list drift. No stand-in search without a launcher. Submenus, since one long menu would be the page again. ContextMenu lacks the keyboard walk ⌘T needs.

## D1551: A tab's mode switch never doubles a page; Git tabs wear Git; the tab URL is truthful (2026-12-01)
Superseded by D1569 (place git door).
Amended by D1579.
- **Decision.** A tab switching mode across its Git view onto a page another tab shows instead shows that tab (one history entry), switching it to the picked mode via its own `setMode` (flushing the editor first); the frame asks the host before moving (`planModeSwitch`). Git tabs use the Git icon. The head's Git button shows a read-only push/pull dot, no new polling. In a tab an unoffered `_mode` is dropped by replace; `view` is kept only while the mode is one of the templates that read it.
- **Why.** Owner: two tabs must not end on one page. Asking first avoids flashing the other mode; an editor flush means no unsaved edit is lost. A Git tab must read as Git. The tab URL must not lie. Rejected: dropping `view` only when leaving Reader (a pasted `?view=` would survive).

## D1552: The "Fold older replies" preference and the open-time auto-fold are removed (2026-12-01)
- **Relation.** Supersedes the `chat_autofold` preference and open-time auto-fold.
- **Decision.** `chat_autofold` is removed everywhere and the opening fold seed in `Transcript.tsx` is deleted: a chat always opens fully expanded. Manual folding still works; a stale `chat_autofold_enabled` key is ignored.
- **Why.** Not stated in the source.

## D1553: Mode segments hug their word; the + menu follows the sidebar's order (2026-12-01)
Superseded by D1575 (the + menu's page rows).
- **Relation.** Supersedes WS-48's "neither switching modes nor a promotion changes the control's width".
- **Decision.** Each mode segment is as wide as its own icon and word; only hidden ghost strips reserve the worst case, so the chosen view never changes on a switch but the strip may change width by a word. The + menu's kinds read Projects, Canvases, Favourites, Recent files.
- **Why.** Owner: "make it fit the word and icon"; "projects should be above canvas, maintain the order ... consistent with left side". Rejected: centring the word in its reserved slot (even gaps are still gaps).

## D1554: Tasks is a left tab; its chats open in the panel; its dialogs are the window's (2026-12-01)
Superseded by D1575 (the + menu's page rows; its `drawsTasksDoor` rule).
Reverses "Tasks and Bots are never tabs" for Tasks.
- **Decision.** In tabs mode `/tasks` is a page on the left with at most one tab, never taking over the tab on screen; the panel's Tasks view is gone. A press in the Tasks tab opens the chat in the panel through a registered door (`registerTabPeekDoor`); the host tells frames which chat the panel shows. `?peek=` is spent once; the seed is `/tasks?seed=<folder>`. New task, edit, erase and archive dialogs are mounted by the host over the window via bridge messages (`tasksDialog`).
- **Why.** Owner: "the chat that it opens will be on the right side"; the panel "will only open Claude chats". A dialog mounted in a frame covers only the frame. Rejected: Tasks behaving like Home (not asked); falling back to `navigateUrl` (a canvas task would open as a canvas tab); a second copy of form state in the host; passing callbacks across documents.

## D1555: Bots is a left tab; the rail's Bots door and the panel's Bots view are gone (2026-12-01)
Superseded by D1575 (the + menu's page rows).
Amended by D1620.
- **Decision.** In tabs mode `/bots…` is one left tab for all its subpages (`sameTab`); the panel's Bots view and the rail's Bots door are removed. A bare `/bots` only switches to the tab, keeping the reader's place. The page treats a hidden tab as hidden (`isPageHidden`) for mark-read, notifications and polling. The host handles `show_bot`'s `fused:bots-open` by opening the Bots tab. Where Bots are off, a `/bots` tab shows the unrecognized-address page.
- **Why.** Owner: "Bots page entirely will be on the left side ... remove the bots icon ... the right panel will only open Claude chats". `document.hidden` stays false in a hidden tab, so bots were marked read unseen. An unheard `show_bot` rewrote the host's address, losing `_tabs`. Redirecting Home looped with the host's put-back net. Rejected: navigating on bare `/bots`; dropping the title count in a tab; the host closing such tabs.

## D1556: An in-app copy of the launcher on ⌘K; the cheat sheet and the Tasks palette give ⌘K up (2026-12-02)
- **Decision.** A centred in-app search modal on ⌘K (Ctrl+K off a Mac), stored as `search_hotkey`, on every platform; the native ⌥Space panel stays. Both mount one shared view (`src/launcher/launcher-view`, `launcher-lib`). In a workspace the host draws it; nested same-origin frames listen in the bubble phase only when the page did not take the press. While up in the Mac app the launcher's global shortcuts are suspended. A ⇧-only spec is refused.
- **Why.** The native launcher is a macOS NSPanel, so Windows, Linux and browsers had no search. Owner: "we should reuse UI and API and everything as much as we could"; the cheat sheet "will lose its cmd + k". A modal in a tab frame is clipped (a past bug). Bubble phase keeps the markdown editor's and apps' own ⌘K. Suspension stops ⌥1…9 opening apps natively. Rejected: a palette library; a second React copy; a runtime.js hook in every page.

## D1557: Tabs mode: "new tab" and "new window" open a host tab, in browser and desktop app (2026-12-02)
Superseded by D1571 ("launcher picks open a tab of the front host window").
Superseded by D1580 ("File → New Window reads New Tab and opens the host's + menu").
- **Decision.** With a host, every in-app way to open a page in a new tab or window opens a host tab; external URLs are unchanged. The host classifies (`WorkspaceHostApi.openInNewTab`, `tabPageUrl`). One bubble-phase click/auxclick listener per shell document (and nested same-origin frames) takes Cmd/middle/`_blank` clicks; rows that navigate on every click ask `takeNewTabClick`. Natively, a page announces host-ness on a `fusedWorkspace` script channel, and native opens go to the front host via `fused:ws-native-open` carrying only the path. Sized popups and `/api/…` OAuth popups stay popups.
- **Why.** Owner ruling; must work in a plain browser, so the frontend does it and native is a second net. Capture phase would run before React handlers and open the wrong URL. Rejected: a classifier copy in `platform/` (cannot import shell; copies drift); native reading the preference (a window booted before a toggle differs); evaluated return values (Chromium cannot return one).

## D1558: Tabs fit their name; hidden tabs keep their layout; the panel's composer never folds (2026-12-02)
Amended by D1559.
- **Decision.** A tab is its icon and whole title, never shrunk, capped at 320px; the × floats over the label's end on hover/focus (not on the active tab at rest). A hidden tab frame is `visibility: hidden` + `content-visibility: hidden` + `inert`, not `display: none`. The panel chat's composer is `alwaysOpen`. A new chat mount's ⋮ and mic are seeded so they don't settle-jump.
- **Why.** Owner: "fit to name on tabs ... overlay X on top", "avoid ... rerendering", "the composer should be open ... so it doesn't shift". `display: none` gave hidden documents no boxes, so rows FLIP-glided, crumbs scrolled and lists re-seated on every switch back, and hidden tabs still ran rAF at 60fps. The composer's fold on every task switch and tab click resized the transcript. Rejected: keeping a seat for the × (a gap after every name); shrinking tabs when the panel opens (moved every tab).

## D1559: Pinned tabs, a tab context menu, ⌘W; tabs stay fit-to-name with a 320px cap (2026-12-02)
Amends D1558.
Superseded by D1575 ("the last tab never closes").
Superseded by D1586 ("never shrinks").
- **Decision.** Right-click a tab for Pin/Unpin and Close (the app's ContextMenu, rail pin icon outlined/filled). Pinned tabs are an icon-only prefix group, cannot be closed by ×, and keep pages they open in new tabs; Home is pinned by default but unpinnable (no more Home-at-0 special cases; `_pinned=<n>` only when not default). The last tab never closes (no ×; ⌘W falls through to window Close). ⌘W closes the shown tab; a pinned tab needs a second ⌘W within 2.5 s. Scroll arrows float over the strip's ends.
- **Why.** Owner: "pinned tabs can't be closed and we show only icon"; "by double pressing ⌘W"; "240px is too much ... just have fit name thing and a max width"; menu "consistent with ... the left sidebar"; "for unpin just fill that icon". Existing host URLs keep their meaning. A terminal keeps its own Ctrl+W. Not verified on the packaged app's native Close Window key.

## D1563: The panel's chat annotates the active tab's page; notes remember their page (2026-12-02)
Amended by D1564.
Amended by D1565.
Superseded by D1565 ("not named for the page").
Superseded by D1566 (composer page row, camera fallback to the tab frame, "nothing to mark ends the mode").
Amended by D1567.
- **Decision.** In tabs mode the panel chat's Screenshot/Comment/Annotate target the page the active tab shows, via a "foreign posture" prop `annotatePage`: the target feeds only the overlay and camera, never app-state, console watch or `has_pane`. The host gives getters for the marked content frame (`data-fused-annotate-target`), a page description, and a key (`annotatePageKey`). Notes carry `page`, `pageLabel`, `pagePath`; pins and badges show only the page on screen. On send, the shown page is photographed; other pages' notes go as words (`ANN_OFFSCREEN_OTHER_PAGE`). Pages are named in header/heading text, never inside a stanza, so unpaged blocks are byte-identical.
- **Why.** The panel chat lost these tools when tab pages stopped drawing a Claude pane; chat and page are now independent. Rejected: reusing the hosted sidebar's path (would put `app_state` on the session permanently and file the chat under an unrelated page). Runs, not groups, keep a cross-page walkthrough's spoken order.

## D1564: Annotation chips open their page; keys in the tab's document; tabs count notes (2026-12-02)
Extends D1563.
Superseded by D1565 (tab badge placement).
Superseded by D1566 (page-row folding).
- **Decision.** Notes keep `pageUrl`; a chip of an off-screen page asks the host (`onShowPage`) to switch to the tab showing it, else open a new tab (never replacing the tab being marked). `pageUrl` stays out of the wire text. Escape/done chords are also bound on the target frame's owner document. The bar shows "→ chat title" only when a destination getter answers. Tabs show unsent-note counts per page (`tabNoteCounts`).
- **Why.** The tab on screen holds the page being marked, so a door to a closed page must not replace it. Rejected: opening an editor with no anchors (only showed the words); changing `barFolds`' result shape for every caller.

## D1565: A picture kept per page for annotations; one camera seat per page (2026-12-02)
Extends D1563.
Supersedes D1564 (tab badge placement), D1563 ("not named for the page").
- **Decision.** While notes are made on a page, its raw bitmap plus each note's spot is kept in memory (`ann/page-shots`), retaken shortly after notes change, freed when no unsent notes remain; at send, other pages are lettered from their kept bitmap (max 4 pages per message). The camera keeps one screenshot per page, stamped and named for its page at capture. The tab note badge sits in flow after the name.
- **Why.** A hidden tab's frame has no pixels at send time. Rejected: flipping tabs at send (visible flash, photographs the page as it is now); keeping lettered pictures (letters move when an earlier note is removed); hiding pins for the capture (blinks the page); capturing as the tab hides (already undrawn). The corner badge covered the name's first letter.

## D1566: Page tools move to the tab strip; no tools on system pages; a page switch mid-round asks (2026-12-02)
Supersedes D1563 (composer page row, camera fallback to the tab frame, "nothing to mark ends the mode"), D1564 (page-row folding).
Superseded by D1567 (its folding, `toolsUnfoldCost`, and its "Not done here").
Superseded by D1569 (strip seam).
Superseded by D1570 ("no tools on the app's own pages", its system-pages rule and switch question).
- **Decision.** Owner rulings after live review: the composer page row is gone; camera and a joined Comment/Annotate control sit at the strip's right end, portaled from the chat into a strip slot (state stays in the chat), only while the panel shows a chat and the page has a content frame. None on system pages (Home, Settings, Tasks, Bots, folder listing, Git view, etc.). A round pauses rather than ends without a target. Switching page mid-round asks once per round. The wire records the file view, a canvas's local folder and selected node.
- **Why.** Owner's rulings. Rejected: lifting annotation state into the host (a second copy of a machine with one owner). A walkthrough's stop is kept visible on system pages because the bar's stop is not drawn there.

## D1567: Annotation tools never flicker; a view switch is not a page switch; leaving asks (2026-12-02)
Supersedes D1566 (its folding, `toolsUnfoldCost`, and its "Not done here").
Amends D1563.
Superseded by D1569 (strip folding, the old row-1 star and PR/branch tag rules,).
Superseded by D1570 ("System pages unchanged",).
- **Decision.** Tools fold on their own state (`toolsTight`) and unfold only when the measured gap fits their words. The switch question compares tab id and the page key without `_mode`, so changing a file's view in the same tab does not ask. Markable page kinds always draw the tools, disabled "still loading" while no frame is marked. The panel chat registers a leave guard (`LeaveChatModal`: Leave / Done — send notes / Stay) while holding unsent notes or a round; Done refuses the door until the send is away. Kept pictures are leased during send encoding. `annotatePageKey` keeps `%` and `?` encoded.
- **Why.** Owner called D1566 "glitchy": tools flipped about 20 times a second because folding and unfolding answered each other; a view change raised the question; tools blinked while pages loaded; leaving the chat silently dropped notes. Back/Forward cannot be guarded in-page.

## D1568: Page notes belong to their chat; only the shown chat counts on tabs (2026-12-02)
- **Decision.** Leaving the panel chat by its own doors stows its unsent notes per chat (`ann/chat-notes`), and the next chat gets no `annotations`/`annmode`; re-entering restores them. Tab counts are kept per panel mount and tabs show the shown mount's only (`shownSeatNotes`). A send syncs the target before reading the page; a capture where the page changed at all is not kept; a send from a chat left before or during capture goes without those notes.
- **Why.** The `annotations` param rode into the next chat (its chips, counts and send), and a hidden chat's dropped report meant a re-shown chat never re-reported.

## D1569: Task head: page tools in the chat head, the star over the time, one git menu (2026-12-02)
Supersedes D1566 (strip seam), D1567 (strip folding, the old row-1 star and PR/branch tag rules,), D1551 (place git door).
Superseded by D1570 (page-tools look).
Superseded by D1586 (its star rule).
- **Decision.** Page tools sit in the task head's row 1 before the ⋮, icon+word if room else icon only. In two-line heads the star moves onto row 2, sharing the time's slot, revealed on header hover, keyboard or open menu. One git icon after the last tag opens `shell/TaskGitMenu`, a popover with worktree hint, branch, worktree switcher, PRs and Open Git; nothing to show means no icon.
- **Why.** Owner: "top right of the chat ... next to the more button"; the star "on top of the time ... No layout shifting ... universal"; a git icon "next to the folder name tag". A popover, not a menu role, because typeahead would eat New worktree's text field. The hint is an alert dot: the model's edits may be in another checkout than the chat's folder.

## D1570: Panel chat page tools are the three old buttons, disabled not hidden; bar on every page (2026-12-02)
Supersedes D1566 ("no tools on the app's own pages", its system-pages rule and switch question), D1567 ("System pages unchanged",), D1569 (page-tools look).
- **Decision.** The head's tools seat draws the chat's own `ui/AnnStrip` (Screenshot · Comment · Annotate) in the accent look; where it cannot act, all three are drawn disabled with a title saying why, never hidden; words fold to icons on the ladder's first rung. Switching tabs mid-round just follows. On a page with nothing to mark the chat portals the annotation bar with a warning, discard and done into a `.ws-pagebar` row above the tab. The leave question stays.
- **Why.** Owner: "Use that OLD UI of three buttons ... remove that dropdown thing ... don't hide the icons"; "Remove the modal — it gets in the way"; "Show this bar on every page ... on system level show a warning".

## D1571: ⌥Space launcher picks open a window; the + menu's canvas row reads "Canvas" (2026-12-03)
Supersedes D1557 ("launcher picks open a tab of the front host window").
- **Decision.** Every pick in the native ⌥Space launcher opens a window (the pre-D1557 doors, `as_tab=False`), tabs mode or not; the in-app ⌘K search keeps opening tabs. Dock tiles, Finder, File → Open are unchanged. The + menu's "+ New canvas" row reads "Canvas" ("New app" left as is).
- **Why.** Owner: "The native search ... instead let's have it open in new window. Only cmd+k one we have it open in new tab"; "Remove the word New from + New canvas".

## D1572: Tabs mode does less work on a resize and paints once on a reload (2026-12-03)
- **Decision.** Seven measured fixes: the panel seam reads geometry once per drag and writes one width per frame; the composer's pill row fits from cached rung needs (`pickRowFitCached`); the Claude home's Recent chats fold off-screen rows (shared `platform/lib/row-fold.ts`); a hidden tab's frame holds its pixel size and syncs once still (`holdFrameSize`); strip, panel and rail are memoed behind stable callbacks; a reload paints sidebar and rail once (no boot fade, desk rows and flags drawn from their last answer, rings after the sprite loads). A remembered desk row acts only as a link until the server answers.
- **Why.** Owner: resizing or toggling the flag "flickers and responds slow". 281 chats made every home layout cost 25–50 ms. The remaining resize cost is the browser restyling every frame, which only `display: none` would skip, and D1558 forbids that.

## D1573: Tabs mode: + card holds on its grips; no rail mode doors; no "Open in Tasks" row (2026-12-03)
- **Relation.** Supersedes SPEC WS-20/WS-14's mode doors on the workspace rail and WS-49's "Open in Tasks" from the panel's chat and rail cards.
- **Decision.** A `Modal` popover's resize grips report enter/leave like the dialog, so a hover card no longer closes when the pointer reaches a grip (all layouts). In tabs mode only: the workspace rail gets no `fileModes` (a file's modes are its tab's own switcher), and `openInTasksItem` offers no row inside a workspace.
- **Why.** Owner: the + popover "when I hover over the boundary it closes"; "remove the code/speaker things ... from the right rail, we don't need it any more"; also remove "the Open in Tasks option". Tabs-only by his pick; flag off is as on main.

## D1574: A `main =` worker never runs on the fallback interpreter; `fused.daemon.run()` installs (2026-12-03)
- **Decision.** `/api/engines/{id}/proxy` holds a POST to a `main =` worker running on the fallback interpreter (`background_apps.hold_for_env`): with the venv not installed it answers the `/api/run` needs-install envelope without forwarding; once installed it restarts the worker onto the venv first. An unlocked project whose packages the app's Python already has is forwarded to the fallback. A venv counts as built only when `envinstall.is_installed` agrees. `runPython` and `fused.daemon.run()` share one envelope handler (`settleRun`). Scope: `main =` only; `daemon =` lazy imports remain a known gap; the builtin engine is unchanged.
- **Why.** The vector template on a fresh install showed `No module named 'geopandas'`: D1482 starts the worker on `sys.executable` while the venv builds, and the lazy import let the first call run without declared packages. A half-built venv from an interrupted `uv sync` must not count as built.

## D1575: Tabs mode: the left sidebar is a fixed rail; Home leaves the strip; a slimmer + menu (2026-12-03)
Supersedes D1559 ("the last tab never closes"), D1550 (Home as the strip's first tab; the + menu's page rows), D1553 (the + menu's page rows), D1554 (the + menu's page rows; its `drawsTasksDoor` rule), D1555 (the + menu's page rows).
Superseded by D1576 ("while the panel is closed" and its Recent/favourite click rule).
Superseded by D1586 ("Home is not drawn", the strip's scroll and arrows, pinned bookmarks).
Superseded by D1588 ("stored false = off" for these flags).
Superseded by D1589 ("with the flag off ... as on main").
- **Decision.** In a host the sidebar is always a rail: Fused mark (Home), page icons, one Recent list of apps and canvases by last open (`railRecents`), every favourite as an icon, Settings. Home is hidden pinned tab 0; every drawn tab can close, landing on Home. + menu: Search, "+ New app", "+ Canvas", then Apps, Canvases, Recent files, Favourites lists, each headed by a search field. While the panel is closed, the right rail's Tasks door becomes "Show the panel". Four feature flags default on unless stored false.
- **Why.** Owner: "it will always be left rail ... fused icon ... is now our pinned home"; "recency is determined by last open, not switching, not closing tabs"; "it is stable enough".

## D1576: Tabs mode: the left rail never takes over a tab; the right rail's panel button toggles (2026-12-03)
Supersedes D1575 ("while the panel is closed" and its Recent/favourite click rule).
- **Decision.** Every Recent and favourite icon on a host's rail opens its own tab (or switches to the tab already on that page). The right rail's panel button stays in its seat open or closed: "Show the panel" / "Hide the panel" with `aria-pressed`. The + menu's two "+" rows use the menu's normal colour.
- **Why.** Owner: "don't replace the tab, always a new tab from recents"; "the sidebar icon should be a toggle, it shouldn't go away"; "why are + new app and + canvas different color".

## D1580: ⌘N opens a new window in tabs mode too (2026-12-03)
Supersedes D1557 ("File → New Window reads New Tab and opens the host's + menu").
- **Decision.** File → New Window (⌘N) and the Dock's "New Window" always open a new Home window and always read "New Window"; ⌘T stays the host's + menu.
- **Why.** Owner: "I want cmd + N to give me new window", not the ⌘T action.

## D1579: Tabs mode keeps an app's own `view` param (2026-12-03)
Amends D1551.
- **Decision.** On an app's page (`.html`/`.htm`, `isAppPath`), `view` has two owners, the app and the templates that read one: the settle pass never drops it (`keepsView`), and a mode switch keeps it unless crossing between a mode that reads `view` and one that does not (`viewSurvivesSwitch`). A hop naming its own `view` onto a tab on that page is an ordinary open. Built-in templates' pages follow D1551.
- **Why.** D1551's settle pass dropped `view` unless the mode was one of four templates, but an HTML app keeps its `fused.params` on the same URL, so a Meeting Notebook app's Calendar tab snapped back to Notebook on every click. Reader's own `view` must not leak into the app.

## D1584: One header line for every column: left rail, tab strip, right pane or panel, right rail (2026-12-04)
Superseded by D1597 (centring of a tab's label on the header line).
- **Decision.** Every column head is one band in base.css (`--chrome-head-h`: 48px, 43px in a tabs host; `--chrome-ctl`; `--chrome-head-pad`), so first controls and head rules align across columns. In tabs mode: one rule colour `--chrome-rule` edge to edge, a recessed strip, the active tab's fill and a framed explorer breadcrumb sharing `--chrome-toolbar-bg`, and the active tab flaring into the strip like Chrome's. Rail toggles and the Fused mark have no hover wash or Home-active fill; left rail tooltips use the right rail's one-line hint form, opening right, wrapping only at spaces.
- **Why.** Owner: "the whole header is inconsistent ... different paddings"; "the tab is not prominent enough"; "make the active tab the same as what's under it ... easier ... to make it look like Chrome"; hover "no need"; tooltips "follow right rail" and "should not break words".

## D1583: The composer never goes away while a card is open; an open question owns the box (2026-12-04)
- **Relation.** Supersedes the waiting bar replacing the composer while a card is open (`ComposerGate`, removed).
- **Decision.** With a question, approval or plan card open, the composer (box, pills, Stop) stays on every chat surface. The oldest open question owns the box, which edits its "Other" answer (`ui/questionDrafts.ts`) while the chat's draft is kept apart; Enter is the card's primary button. A send declines every open approval then goes as a message; a first-in-line plan takes it as feedback. Stop settles open cards as "Stopped before you answered".
- **Why.** Owner: "the user can not stop a task — the lower bar should never go away"; "do what t3 does exactly, for question cards". Our inline card is kept over T3's docked panel because it already has tabs, progress and the primary button; no auto-advance because our arrow keys pick as they move.

## D1585: Tabs mode: cross-page opens are a new tab or the exact-address tab; in-page hops stay (2026-12-04)
Superseded by D1591 ("a file opened from a listing or a search is cross-page").
Amended by D1596 (an exception to its exact-address rule).
- **Relation.** Supersedes WS-5's "the active tab goes there", WS-4/WS-46's page-level match for opens, and D1576's page-level match.
- **Decision.** `planOpen` never takes over the tab on screen: a tab on the identical address (`sameUrl`: path and query exact, hash aside) is shown, else a new tab. One-tab pages whatever their query: Home, Tasks, Bots, a canvas editor (two frames would write one clone), and the settings pages, AI Models and Community (`singletonPage`). A frame's hop stays in its tab when `hopStaysInTab` says it is the same page, a section's sub-page, an explorer folder, or a replace; a file from a listing is cross-page.
- **Why.** Owner: "anything that will be opened in left side ... should be new tab, unless it is already open"; cross-page only, exact URL, in-page navigation stays like Chrome. Preferences writes `?s=` into its address, so exact match duplicated it, hence singletons.

## D1586: Tabs mode: Chrome-style strip with Home first; no pinned or Home bookmarks; window star (2026-12-04)
Supersedes D1575 ("Home is not drawn", the strip's scroll and arrows, pinned bookmarks), D1559 ("never shrinks"), D1569 (its star rule).
Superseded by D1591 (rail "…" menu).
Amended by D1625 (the cap is 235px).
- **Decision.** The strip never scrolls: tabs fit their name up to 320px and share the bar equally when full, inactive ones down to icon, × hidden under Chrome's minimum width. A chevron opens tab search. Home is an icon-only first tab, never closed or moved. Bookmarks lose `pinned`, Home cannot be bookmarked, new ones go on top. The rail's last favourite seat becomes "…" only on overflow. The star shows with pointer or focus anywhere in the window.
- **Why.** Owner: "check Chrome ... follow it as is ... no scroll"; tab width "icon + word"; "add home tab back"; "we are removing concept of pin ... you can't bookmark home"; "added on top"; star on "hover over the whole window".

## D1588: Default-on switches removed (Rail extras, section caps, Experts, Breakout) with dead code (2026-12-04)
Supersedes D1575 ("stored false = off" for these flags).
- **Relation.** Also supersedes the 2026-11-30 "turned off and hidden, the code stays" for the left sidebar preview, and SPEC WS-28/39/42's left-card rules.
- **Decision.** `rail_extras_enabled`, `rail_section_cap_enabled`, `experts_enabled` (and `FUSED_RENDER_EXPERTS`), `breakout_enabled`, the peek stubs and `left_rail_peek_enabled` with its whole feature are removed with the off-side code; their keys in a PUT are unknown, and stored values are ignored, so an install that turned one off is on.
- **Why.** Owner: "remove all flags that we turned on ... remove stuff we don't use anymore". It also fixes a bug: the agent read Experts/Breakout as on only when stored `true` while the server defaulted on, so untouched installs listed experts but tasks got no expert tools.

## D1589: Tabs mode is the only mode: `workspace_tabs_enabled` is removed with the plain window (2026-12-04)
Supersedes D1514 (its flag), D1575 ("with the flag off ... as on main").
- **Decision.** Every non-embed top window is a workspace host. Removed: the expandable left sidebar, the file view's own side pane (`PreviewSidebar`, `_side` split), the fallback rail, page-rail cards, the plain window's ⌘K mount, the tours' auto-start. Kept: host fallbacks while the setup wizard owns the window, tab/panel frame paths, embed pages, the phone page. A shell page in a frame that is neither embed nor host tab/panel now draws without window chrome.
- **Why.** Owner's rule: "check if user can ever reach that state; if yes keep it, if not remove it".

## D1590: No side panes anywhere: embeds are view-only, the rail is the host's, pane params go (2026-12-05)
- **Relation.** Supersedes SPEC's page side panes and their `_side`/`side` params (FS-9 to FS-16 pane parts, LSN-12) and a chat's "Full screen".
- **Decision.** Removed: Claude | Git side panes in embed windows, page-owned rails (only the host mounts `ClaudeRail`), chat "Full screen", `explorerSide` layout keys (server accepts and drops them), `_side=off`, writing `_side=git`, and `_noann`/`_canvasshot`/`_hidepane`/`_canvas` with what they fed. Kept because users reach them: `?_side=claude&session_id=…` chat door links (translated into the panel), `_mode=claude`, `gitSideAsMode` for old links, the `claude` content mode in an embed, the canvas page's screenshot responder.
- **Why.** Owner: "Remove" the embed panes; "strip stuff we don't need ... check if user can ever reach that state if yes keep it. if not then remove it".

## D1582: The Settings menu's settings pages open as a modal, not a page or a tab (2026-12-05)
- **Relation.** Supersedes SPEC §20's "it navigates to" for the menu's settings entries.
- **Decision.** Templates, Skills, Claude Code, Integrations and Preferences from the Settings menu open in one window modal (`shell/SettingsModalHost`) framing the page's ordinary address (not `?embed=1`), marked `data-settings-modal`. Escape, ✕ or the scrim close it (Escape first spent by fields, menus, inner dialogs; blocked while `data-settings-keep-open`). Hops to another settings page replace inside; others close it and go to the window. ⌘W closes it; ⌘K/⌘T close then act in the window. Only the rows column scrolls; `scrollbar-gutter: stable`. Shift+click and direct links still open the page. No Canvases entry.
- **Why.** Owner: "it should not be a new tab but rather a modal like older versions ... when the user press escape it should close"; "UI only change, no functionality diff"; "only the right side" scrolls; no "small shift" between sections. `?embed=1` flips `IS_EMBED` and would change page links and decisions.

## D1591: Tabs mode: no favourites on the left rail; a file opened in the explorer stays in its tab (2026-12-05)
Supersedes D1585 ("a file opened from a listing or a search is cross-page"), D1586 (rail "…" menu).
- **Decision.** The left rail draws no favourites (no icons, "…" menu, icon picker or arm); the height fit is Recent's alone. Bookmarks themselves are unchanged and stay in the + menu. In the explorer every hop, files included, stays in the asking tab; pinned tabs still keep only their page and a hop onto another tab's address switches to it. Other cross-page opens (D1585) are unchanged.
- **Why.** Owner: "Bookmarks need to be removed from bottom left sidebar rail"; "If we open file from file explorer it should open in same tab".

## D1592: A rail card's place tag keeps the card up across the tab it opens (2026-12-05)
- **Decision.** In tabs mode, pressing a rail card's place tag opens/switches that page's tab and the card stays up: within 1.5 s of the press that chat's card is spared one hop and one blur (`holdThroughTab`), each spent once; the spared blur hands the keyboard back. All other closes (outside press, ×, Open, Escape, a later Back) still apply.
- **Why.** Owner: "Click on top left project folder tag shouldn't close the click/hover preview we have on right rail."

## D1593: Tabs mode: session saved continuously, shared pins, draggable tabs, reopen closed (2026-12-05)
- **Relation.** Supersedes the one-shot quit-only `last-session-windows.json`, WS-53's per-window pins, and WS-52's "a document / deep-link launch leaves the session recorded".
- **Decision.** The session is saved atomically on every host address change (debounced) and window close, never empty, and not consumed on read; with no window at quit the last closed window returns; a document/link launch restores the session and opens the link. A global recently-closed list (`~/.fused-render/recently-closed.json`) with ⌥⇧T and Reopen Closed Tab/Window. One shared `pinned_tabs` pref changed only by atomic ops, never by a window writing its copy. Tabs drag-reorder Chrome-style; Back/Forward never undo a drag. Two failed restores in a row skip the restore and park the windows on the recently-closed list.
- **Why.** A crash, force-quit or SIGKILL must restore the session. ⌥⇧T because ⌘⇧T is Window → Tasks. Whole-list writes from windows would drop each other's pins. The restore counter avoids a crash loop.

## D1595: A quick link to an app opens the app's entry page, and an app opened that way joins Recent (2026-12-06)
- **Decision.** Every quick link to an app (rail Recent, + menu Apps, ⌘K, Dock rows, `shell_path_for`) opens its entry page `/explorer/view/<folder>/<entry>` (`appOpenUrl`), falling back to the app page with no entry, a missing folder, or a UNC path. Opening a rendered `.html` page by the open rules asks `POST /api/current-apps/open-entry`; the server adds/stamps the app on the desk only if the page is its folder's tagged entry. Explicit project-page links stay. Tabs on an entry page wear the app's name and icon until the page titles itself.
- **Why.** Owner: "must open the APP directly — its index.html ... not the project view", and an app opened via its index.html "must be added to the left sidebar". Only the server can know an entry page of an app not yet on the desk.

## D1596: A bare open of a rendered `.html` page shows the tab already on it, whatever its query (2026-12-07)
Amends D1585 (an exception to its exact-address rule).
- **Decision.** In `planOpen`, an open of an `.html` explorer view with no query and no hash shows a tab already rendering that page (no `_mode` or `_render`), whatever its query; the shown tab wins, else the newest. Opens with a query or hash keep the exact rule; code/Git/chat views never match. Uninstall goes to the hub when the page on screen is under the app's folder.
- **Why.** After D1595 quick links send a bare entry URL, but apps write state into their address (pin-remake's `?d=01-tokyo`), so every Recent click opened a new tab. A hash navigates the tab it lands on and would drop that tab's query.

## D1597: Tab content centres in its own box; path-field star inset (2026-12-07)
Supersedes D1584 (centring of a tab's label on the header line).
- **Decision.** A tab's icon and label centre in the tab's own box; the chevron and + move to stay level. The path-field star sits inset as far as the leading magnifier.
- **Why.** Centred on the header line, the label read about 2px high inside the active tab, the only visible box.

## D1598: A slash command keeps the user's attachments, riding after the command as its args (2026-12-07)
- **Decision.** `_compose_turn` keeps the command first and appends `pane-shot`/`annotations` blocks after it as arguments; app state, `user-screen` and the terminal hint are still dropped for a slash turn. `_slash_turn_text` moves them back in front for history so stored messages keep their usual shape.
- **Why.** Sending a slash command bare silently discarded pasted screenshots or annotations; the CLI only recognises a command at the very start of the turn.

## D1600: A resize drag ends even when its release is unseen; the head's star fades over the time (2026-12-07)
- **Relation.** Supersedes the 2026-12-02 rule "instead of '56m ago' we show the star".
- **Decision.** Every resize seam also ends on a move with no button held, lost pointer capture, window blur, or any new press (`platform/lib/dragEnd.ts` `onDragLost`), keeping the last shown size; a side panel dragged past its close point reverts instead of closing on an unseen release. In two-line heads the time stays and the star fades in over its right end (the title ✎'s mask), same triggers, nothing moves.
- **Why.** Owner: releasing outside the window left the drag stuck, with the panel row's frames inert, until clicking the slider again. Owner: "instead of replace we fade ... time is also still visible but faded".

## D1601: `fused.workbench.udf` runs a team canvas's UDF, always as saved on Fused (2026-12-06)
- **Decision.** A reference may name a team UDF (`{canvas, name, scope: "team"}` or `"team/<canvas>/<udf>"`), resolved to `fused.load("team/<name>", collection_name=<canvas>)`; a `{file}` that is a node of a team canvas's reference copy (`canvases.team_node_file`) resolves to the same, canvas name from the marker not the folder. `scope` defaults to `"user"`; `handle.ref` carries it only when team; team run keys start with `"team"`. Non-node `.py` under `team/` stays a loose file. Not done: `public/` canvases.
- **Why.** `team/` holds read-only copies the mirror refreshes on a timer (D1476/D1477), possibly behind what the team published and with no live siblings to load; the team canvas on Fused is what a teammate means. Existing refs stay byte-identical.

## D1602: Conversation rail previous/next always move one turn; ↑/↓ in the chat do the same (2026-12-07)
- **Decision.** Chevrons pick their target at press time: the nearest user turn whose landing is above/below the view by more than 4px (`navTargets`), so a press always moves; a press mid-jump steps on from that jump's landing; scrolling uses the 100ms `animateScroll`. Plain ↑/↓ step the same after a press in the chat log, not in the composer, a field, an open card, or an arrow-reading widget. Chevrons show while the rail is hovered or focused.
- **Why.** Owner: they "sometimes get stuck ... fix them properly". "Current" came from the last scroll event with a 25px threshold, so the just-jumped turn (at 24px) was skipped: Previous repeated and Next skipped one.

## D1603: A ring's place tab is as narrow as the row: the file in its folder, the canvas node (2026-12-07)
- **Decision.** A folder row whose target file is inside the folder opens that file (an app's `index.html` opens the app); a canvas row on a node opens the canvas with that node selected and zoomed (`focus=node`), a whole-canvas row fit in view (`focus=canvas`). A new canvas tab re-asks the selection (`selectFromTag`) after the first delta ack or a settle timeout.
- **Why.** Owner: "if after folder we have a file associated it should open the file; for a node it should focus on node". A fresh canvas selected the node before layout and did not zoom.

## D1604: Beside the open panel a rail click or window Open shows the chat's place in the left tab (2026-12-07)
Amended by D1633.
- **Decision.** Panel closed: a ring's click opens its window as before; the window's Open shows the chat's place tab (`showPlaceTab`) and opens the chat in the panel. Panel open: a list ring's click does both directly; +N picks too. While the Tasks tab is on screen the left tab never moves. A place already on screen is left as is.
- **Why.** Owner: "plain and cmd + click no different".

## D1605: A rail switch is the left tab first in one history step; the rail is one sorted list (2026-12-07)
- **Relation.** Supersedes the 2026-11-30 two-section rail (active tab's chats first, others faded) and its node/file sorting.
- **Decision.** Rail click, Open and +N show the place tab first and the panel's change rides on that tab's history step (`joinNextRight`), so one Back undoes both; ⌘-click on Open is plain Open. The workspace rail lists all tabs' chats as one list in the List's order (`flatRail`, recency breaking ties), none faded, no hairline, one "N more tasks" item.
- **Why.** Owner: "Left panel should change first, and the claude panel"; "Remove the faded out thing and line between sessions ... sorted by status and recency". Back previously took the panel alone, then the tab.

## D1606: A core-template re-stage keeps each template's `.venv` (2026-12-07)
Supersedes D630 ("a re-stage wipes the template `.venv`").
- **Decision.** `_stage` carries each ready venv over, dropping its sidecar when `pyproject.toml`/`uv.lock` changed so the next use re-syncs in place. `_env_install_worker._build` reads the manifest digest before `uv sync`, so a mid-sync change is not recorded as current.
- **Why.** On macOS a fresh venv costs a 7 to 28 s first-load scan of its native libraries; the wipe was not a cheap relink.

## D1607: A completed turn flagged `is_error` reports its `errors`, not its reply (2026-12-09)
- **Decision.** A result row with `is_error` but `terminal_reason == "completed"` (auto mode left tool calls unchecked) takes its error text from `errors`, each trailing `[tag]` stripped. The bot engine treats it as a finished turn: the reply is final, and the skipped actions show as a `note` line. `claude_agent/agent.py`, `bots/agent_engine.py` and `server/ai.py` each apply this; every other `is_error` row keeps the failure path.
- **Why.** In that shape `result` is the model's whole reply, so it was being shown as an error. Real failures (limit hits, "Not logged in") are `terminal_reason: "api_error"` with the text in `result`. Each site keeps its own copy because agent.py is loaded by path and cannot be imported from the others.

## D1608: The Tasks search matches what a view prints and every transcript word, and every result shows what matched (2026-12-10)
- **Decision.** Words are ANDed across fields (a `"quoted run"` is one phrase), case and accents folded; under 3 characters they match at a word start, longer ones as substrings. A row matches on text its view prints (T001, t1, TASK-001 agree) plus its transcript, via an incremental SQLite FTS5 trigram index (`tasks_search.py`). Matches are marked in place; one line under a List row quotes the newest message holding every token (speaker glyph + snippet) or labels an unprinted field ("Branch: x"); the chevron opens every matching message when there are two or more. Board and Detailed cards add a two-line snippet when the title does not match. Opening a result's chat lands on that message with the tokens marked (`msg=uuid~words\u0001tokens`, CSS highlights), cleared with the search. Ships behind `task_search_enabled` (Preferences › Search conversations), default off: off, the endpoints answer `disabled` without building, and the page filters as before (gate: `shell/task-search-pref.ts`, read in `Scheduled.tsx`).
- **Why.** Owner: "i searched for T001 and didn't show me … when they match it should show up highlighted in search results". A kept row with no visible reason reads as a broken search.
## D1610: The Tasks index is stamped by its derivation; a new stamp adopts the last one's facts (2026-12-10)
- **Decision.** `tasks_index` stamps its file with the derivation's source, and the package version only where no source is readable. A stamp with no index lists from the newest other one; `_reindex` re-reads every transcript in the background and only re-derived facts are stored. A listing pass asks the disk each question once (`_disk_memo`).
- **Why.** Every release re-read every transcript before Tasks could list (40 to 187 s; 131 releases in 30 days, the derivation changed on 9). A warm rebuild made 59,000 system calls.

## D1611: One-off reads of the Tasks listing take the document's held listing (2026-12-10)
- **Decision.** A surface that wants the `/api/tasks` rows once (Home widget, chat menu, usage-limit word, queue caption, New task title) calls `tasksPulse.readListingOnce`. With the listing feed live it takes the held rows when they are current and hold what it looks for, else waits for the feed's next read; it never discards a read in flight. With no feed it makes one plain read and starts nothing.
- **Why.** Each surface downloaded the whole listing (megabytes) beside the feed's copy: Home every 15 s, a queue-blocked chat every 5 s. Starting a feed for one answer left a long-poll open for good.

## D1612: A draft announcement re-reads the Tasks listing only when a draft moved (2026-12-10)
- **Decision.** On a draft delta from the change feed the rail asks for a whole-listing read only when `tasksPulse.draftDeltaMoved` says a draft moved: a version not heard before for that key, a `gone` for a key a version was heard for, or a `gone` for a row still showing a draft (once per draft stamp). This document's own delete always counts.
- **Why.** The draft channel rides every change answer and names every key that moved, draft or not. Re-reading on each announcement downloaded the whole listing about 14 times a minute in every window while any chat ran; it is 3 now, the feed's 20 s floor.

## D1613: Inside the macOS app the canvas layout picture is drawn by the app's own engine, never a headless Chrome (2026-12-09)
- **Decision.** In the desktop app `what: "layout"` (D1512) draws in a hidden view of the engine new windows get: Chromium over `callDevToolsMethod:` when `chromium_windows_enabled` is on and the engine answers it, else WebKit `takeSnapshot`. `fused-render serve`, Linux and Windows keep the headless Chrome.
- **Why.** A headless Chrome registers as a regular app for its first ~15-150 ms, which put a second Chrome in the Dock and among the recent apps after every picture (owner report). Same picture (Chromium 0.003% of pixels differ, WebKit 0.6-0.8%) at the same or better speed. Rejected: `chrome-headless-shell` (a ~90 MB download), an `LSUIElement` wrapper around Chrome (breaks its signature).

## D1614: "Tasks on the left" is the right rail's geometry in a mirror, behind a preference (2026-12-11)
Amended by D1615, D1616, D1619, D1645.
- **Decision.** A Preferences switch (`tasks_left_enabled`, off by default; under Experimental flags) moves the task rail into the left bar's column (`SidebarFrame` `railSeat`; `ClaudeRail` portals its column into it), drops Recent from that bar, and puts the panel left of the tabs with CSS `order`. The row's DOM order is untouched. Placement rules stay written for a rail on the right: each rule that knows the side (`peekPlacement`, `dragResize`, `snapWidth`, `pushedPos`, `defaultPinBox`, `popoverPlacement`, `popoverDrag`, the safe cone) turns its boxes about the viewport's middle, asks the right-hand rule and turns the answer back (`platform/lib/rail-side`). Grip names in the rules stay as on a right rail; `dockGrips` and `dockEdge` translate to and from what is on screen. SPEC §56 WS-62.
- **Why.** Akshil with Isaac: "see if we can move the task rail to the left side … under flag"; "one column, we remove recent apps and move right rail into left one"; "all interaction and UX and functionality should stay intact". A hand-written left-hand copy of each rule would drift from the right-hand one. A tab frame moved in the DOM reloads (TM-5), so the swap is CSS only.

## D1615: Beside a rail on the left the panel keeps the right edge, and a press opens its card first (2026-12-11)
Amends D1614.
Amended by D1617, D1624.
- **Decision.** With "Tasks on the left" on, only the rail changes sides. The panel stays on the window's right edge with no rule of its own (D1614's CSS `order` is gone). A rail on the left drives no panel (`rail-panel.ts` `railDrives`): open or closed, a ring's hover or press opens its card beside the rail, and a double-click or the card's Open takes the chat to the panel. The + is a popover door there: a hover previews the New task card, a press holds it, a double-click opens the panel's Claude home. No attach tab is drawn. With the rail on the right nothing changes. SPEC §56 WS-62.
- **Why.** Akshil, after using D1614: "move the chat only to the right side again, so rail changes remain to the left"; "every hover and click will first open popup window, and double click will open in expanded sidebar on the right side. even the new chat". With the panel across the window, a press on the left that changed the far right read as nothing happening.

## D1616: The left bar carries a copy of the strip's + over the New task door, and no hairline under that door (2026-12-11)
Amends D1614.
Amended by D1617, D1619, D1621.
- **Decision.** With "Tasks on the left" on, a second + stands in the left bar directly above the New task door (`NewTabMenu` `rail`, handed to the rail as `navTop`). It opens the same menu as the tab strip's + (Search, New app, the kinds), beside the bar, and has its own open state; the strip's + stays, and Cmd+T still opens the strip's. The hairline under the New task door is gone: the chat rings follow at the doors' own step. With the switch off nothing changes.
- **Why.** Akshil: "the + we have, bring it as is above the new chat icon, and remove separator below the new task icon. copy that plus here". With the tasks on the left the reader's hand is on that bar; the strip's + is a reach away. One component behind both doors keeps the two menus the same.

## D1617: Beside a rail on the left a "more tasks" row opens its card, and the bar's + is no door of the rail's windows (2026-12-11)
Amends D1615, D1616.
- **Decision.** With "Tasks on the left" on: a row of the count item's list opens that task's card in window A's place, held, as a ring's press does; the card's Open takes the chat to the panel. The task has no ring, so the count item is its door: the card's anchor, lit while that card stands, where Escape returns the keyboard, and its press brings the list back. The left bar's copy of the strip's + is a guest on the rail (`RAIL_GUEST_SELECTOR`): a press on it is a press outside the rail's windows, so a temp card closes and no window is raised. The held New task door wears one highlight, the bar's 28px box. With the rail on the right a row still opens the panel.
- **Why.** Found testing D1615 and D1616 in the browser. The row was the one click on a left rail that opened the panel directly, against Akshil's "every hover and click will first open popup window". The +'s menu opened on top of a held card, because any press on the rail counted as inside the rail's view. Akshil on the held door's two boxes: "small css bug".

## D1619: Carrying the task rail, the left bar reads +, Bots, Tasks, New task; Models and Community move into the menus (2026-12-11)
Amends D1614, D1616.
Amended by D1620, D1621, D1623, D1624, D1629, D1630.
- **Decision.** With "Tasks on the left" on, the left bar's top is the +, Bots, Tasks and the New task door: one run, no hairline. The + is drawn in a box of the bar's own above its icons (`SidebarFrame` `railTop`, `rail-seat` `setRailTopSeat`; the host portals `NewTabMenu` `rail` into it), not in the rail's column. AI Models leaves the bar and heads the Settings menu as "Models"; it still opens the page in a tab of its own, not the settings modal. Community leaves the bar and is a row of the + menu under the "+" rows, in both copies. Their dots follow: a resident model shows on Settings when no update does, a waiting Community update on the bar's + and its row. Switch off: nothing changes.
- **Why.** Akshil: "we move ai models page from left sidebar to settings dropdown 1st item … UI change no functionality change"; "move community button … inside the + dropdown right below + canvas"; "reorder left sidebar like img and have no separator in top part of the rail". Bots and Tasks are the bar's icons and the + is the host's, so the + needed its own seat.

## D1620: On the left bar the rail draws Bots and Tasks doors again, each with its window A card (2026-12-11)
Amends D1555, D1619.
Amended by D1624.
- **Decision.** With "Tasks on the left" on, Bots and Tasks are the rail's own doors under the + (`ClaudeRail` `navDoor`), not the bar's icons (`railPages` gives the bar none). Each has a window A card as the New task door has: a hover previews it, a press holds it, the door's press closes a temp card, and the two cards, the list's card and the New task card put each other down. The Tasks card is `TasksPeek`; the Bots card is `BotsPeek` with `BotPickList` and `bots-peek-store`, restored as they were. A double-click or modified press opens the page in its tab; the doors keep the icons' dots, words and right-click menu. The + has no card. A rail on the right draws neither door.
- **Why.** Akshil: "we had tasks page and bots page hover, we bring that back, the whole window A behaviour, copy as is … for new chat, for bots and for tasks, except for + button". The cards' rules live in the rail, so the doors moved back into it instead of teaching the bar's icons those rules.

## D1621: With the task rail on the left, the + menu is four nested lists and the bar's + previews on hover (2026-12-11)
Amends D1616, D1619.
Amended by D1622, D1624, D1629.
- **Decision.** With "Tasks on the left" on, both copies of the + menu read: Search, Tasks, Canvases (with the feature), Local apps, Files. Each is a row with a list behind it (`NestMenu`): its head ("+ New task"; "+ Canvas"; "+ New app", Community; "Home", S3) stays in view, and under a hairline the list scrolls: the recent tasks, rowed as the rail's count item's list rows them (`rail-menu-tasks`, `MoreRowCells`; a pick opens the chat as there), recent canvases, recent apps (`newTabNestMenu`), the favourites, or an empty line. The bar's + behaves as its neighbour doors: the pointer resting on it previews the menu (150 ms in, 250 ms of grace out), a click holds it until the door's next click, an outside press, Esc or a pick. Flag off, the menu is unchanged.
- **Why.** Akshil: "we are missing the + menu window A behaviour to make it consistent", then "second item tasks, nested dropdown, first item + new task, then a separator and the list of tasks, reuse the +9 dropdown menu … above the separator is not scrollable". The tasks list is the rail's own rows, not a lookalike.

## D1622: The bar's + is one window among the rail's: a preview leaves the keyboard alone, a held menu is not modal (2026-12-11)
Amends D1621.
Amended by D1623.
- **Decision.** With "Tasks on the left" on: the + menu's hover preview never takes the keyboard (focus the menu library puts in the popup goes straight back to the field that had it, inside its tab's frame; `keyboardHolder`); a click on a preview always holds it (decided as the press starts; focus leaving never closes the bar's copy); the bar's copy is not modal, so a press on another door closes it and opens that door; a held menu quiets the rail's hover previews and an open rail window stops the + previewing (`plus-menu-store`); Cmd/Ctrl+T over a preview holds it. The menu's Tasks list leaves archived tasks out; a task with no ring on this rail opens in the panel or on its page; "New task" keeps a New task card already up. A pin restore that comes late leaves the reader's own temp card. The Bots/Tasks doors' "current page" follows the address.
- **Why.** A QA pass after D1621 (two browser testers, Chromium and WebKit, and a code review) found each: words typed in a composer were lost while the pointer rested on the +, and WebKit closed the menu the click had just held.

## D1623: The Settings menu's models row reads "AI models"; the + menu's "New task" opens the Tasks page's form on the Fused workspace (2026-12-12)
Amends D1619, D1622.
Amended by D1624.
- **Decision.** With "Tasks on the left" on: the row that heads the Settings menu reads "AI models", not "Models". "New task", the head row of the + menu's Tasks list, opens the Tasks page's own New task form over the whole window (the host asks its own Tasks dialog desk, `WorkspaceHost` `newTaskDialog`, WS-49), blank, with the Fused workspace as its folder (`config.fused_dir`). It no longer opens the rail's New task card, which is locked on the place the reader is in. Closing the form hands the keyboard to the tab on screen. The bar's New task door is unchanged: its card, on this place.
- **Why.** Akshil, 2026-12-12: "this need to be AI models"; "this should open the same new task modal we have in task page, and dir should be Fused". The menu is the general door, reached from any page, so its task starts in the general folder; the door on the bar stays the one for a task about the page in view.

## D1624: The left bar is the + over the rings and Bots at its foot; a new task is the panel's, from the + menu and the tab bar (2026-12-12)
Amends D1615, D1619, D1620, D1621, D1623.
Amended by D1625 (the tab bar's button), D1626 (the chevron, Ask AI), D1629 (which + holds which list), D1630, D1632 (the list as an inbox), D1637 (the row brings the folder's tab).
- **Decision.** With "Tasks on the left" on: the bar has no Tasks door and no New task door; the Bots door stands at the rail's foot, over Settings. The + menu's Tasks list is headed by "+ New task in <folder>" (the shown tab's canvas or folder, else "Fused"), which opens the panel on that folder's new chat, and by "Open all tasks" (the Tasks page in a tab). Its Files list is headed by the user's directory ("~", name, path) and "S3 Buckets" (s3://). The tab bar keeps 80px between its + and its right edge; once the tabs reach that, the chevron moves between the last tab and the +. While the panel is closed, a button at the bar's far right opens it on the same new chat.
- **Why.** Akshil, 2026-12-12: "the bot icon … goes all the way down above settings"; "we remove the tasks button … 'open all tasks'"; "we remove the new chat/task pen square icon"; "+ new task in <folder tag> … expand sidebar and open the new page"; "a expand sidebar icon … only shown when sidebar is collapsed"; "80px gap. fixed always"; "icon name path".

## D1625: A tab is 235px wide at most; the tab bar's end says "Ask AI" (2026-12-12)
Amends D1586, D1624.
Amended by D1626 (Ask AI stays).
- **Decision.** A tab fits its icon and name up to 235px (320px before), for every reader. With "Tasks on the left" on and the panel closed, the 80px after the + holds "Ask AI" under the default agent's mark, in place of D1624's side-panel icon; it opens the panel on the shown tab's new chat, as that icon did, and is gone while the panel is open.
- **Why.** Akshil, 2026-12-12: "max tab width 235px"; "ask ai in the remaining 80px with the default harness icon. instead of the expand sidebar icon. in tabbar". The mark is the agent a new chat opens on, so the button says what it starts.

## D1626: The tab bar's chevron shows only at the 80px limit; Ask AI never goes (2026-12-12)
Amends D1624, D1625.
Amended by D1627 (Ask AI greyed on the new chat).
- **Decision.** With "Tasks on the left" on: the chevron (tab search) is not drawn at the bar's start. It shows only once the tabs reach the 80px gap, between the last tab and the +, and stays while its list is open. "Ask AI" stands in the 80px with the panel open or closed; a click opens the shown tab's new chat. With the switch off the chevron stays at the bar's start.
- **Why.** Akshil, 2026-12-12, on a screenshot with the chevron left of Home: "chevron should be on right end, show up when we hit the 80px gap between the next tab and + icon in between"; "the ask ai button should never go away when click on it, it opens new chat page for the active tab". While every tab fits there is nothing for the list to reach that the bar does not show.

## D1627: Ask AI is greyed while the panel shows the new chat it opens (2026-12-12)
Amends D1626.
- **Decision.** With "Tasks on the left" on, the tab bar's "Ask AI" is disabled and drawn at 40% while the side panel is open on the shown tab's new chat. It is live with the panel closed, on any chat, on a page mode, and on another folder's new chat.
- **Why.** Akshil, 2026-12-12: "ask ai button, if sidebar is visible and in new chat mode, we grey it out. if it is not in new chat mode or collapsed we show it as is". A click there would open what already stands. Another folder's new chat is kept live because the click does change the panel.

## D1628: The MLX Whisper runner's venv installs no torch (2026-12-13)
- **Decision.** `ai/runners/mlx_whisper/pyproject.toml` overrides `torch` away (`override-dependencies = ["torch; sys_platform == 'never'"]`). `mlx-whisper` declares it, but only its checkpoint converter (`torch_whisper.py`) imports it; the transcribe path never does. The venv drops from ~1.3GB to ~670MB and a rebuild no longer downloads the ~140MB torch wheel. `test_mlx_whisper_keeps_torch_out_of_its_venv` pins the override and that no runner body imports torch.
- **Why.** Akshil, 2026-12-13: "everytime i update i have to wait for whisper download". Every rebuild of this venv (the `FusedRender.app` → `Fused Render.app` rename made every runner venv's interpreter dangle; a bundled-uv cache-format bump misses the wheels already cached) paid the torch download, seen as "Preparing MLX Whisper — downloading torch" on the first dictation. Verified by hand: a venv built with the bundled uv from this manifest transcribes a real recording on `mlx-community/whisper-tiny.en-8bit` with torch absent, and `worker.py`, `vad.py` and `diarize.py` import in it.

## D1629: The left bar's + is the Tasks list; the tab bar's + has no Tasks (2026-12-13)
Amends D1619, D1621, D1624.
Amended by D1630, D1631, D1634, D1636.
- **Decision.** With "Tasks on the left" on, the two + menus no longer hold the same rows. The left bar's + shows Search, then the Tasks list itself at the menu's root: "+ New task in <folder>", "Open all tasks", a hairline, and the rail's tasks (they scroll; "No tasks yet" when there are none). It has no Canvases, Local apps or Files row. The tab bar's + shows Search, Canvases, Local apps and Files, and no Tasks row. Community is therefore reached from the tab bar's + (Local apps), and the left bar's + no longer wears the update dot. With the preference off, the tab bar's + is unchanged.
- **Why.** Akshil, 2026-12-13: "the left side plus let's remove canvas, local apps and files options. [hide] and since we only have tasks, we shift tasks to the root"; "from new tab topbar + options remove tasks". One list behind a row is a wasted step, so the row goes and its list stands in its place. The dot left the bar's + because the row it pointed at is no longer in that menu.

## D1630: Bots are rows of the left +'s list, among the tasks; the bar has no Bots door (2026-12-13)
Amends D1619, D1624, D1629.
Amended by D1631, D1632, D1638 (experts are listed), D1639 (the status dot).
- **Decision.** With "Tasks on the left" on: the Bots door leaves the bar's foot. The left +'s menu gains "Open bots" (the Bots page in a tab) under "Open all tasks". Under the hairline, tasks and bots are one list, ordered by status first and recency second (`rail-menu-rows`): the Tasks list's rank, newest first within a rank. A bot's status reads as a lane: running is In progress, waiting is Blocked, error is Needs attention, anything else Done. A bot's row is its face, its name, a "Bot" tag, its last message, its message count and how long ago; a press opens the bot in a tab. `/api/bots/pulse` carries `msgs`, `last_text` and `last_ts` for it (`Bot.last_message`: thoughts, actions and system notes are not messages). Hidden bots and experts are not listed.
- **Why.** Akshil, 2026-12-13: "remove bots icon from bottom … we add below open tasks open bots with icon"; "task items and bots items … intermixed … status as 1st priority and recency as 2nd priority"; "[bot icon] bot name bot tag last message msg count time ago". The pulse carries the fields so the menu fetches no bot's events.

## D1631: Nothing is marked read unless the reader is here; the left + has no Search (2026-12-13)
Amends D1629, D1630.
- **Decision.** One rule for every automatic read mark, `platform/lib/reader-here`: the window is visible, the app's window has the focus (any frame of it), and the document's workspace tab is the shown one. A task open in the panel, a pinned card or its own page is marked read only then (`task-open-read`); so is the chat's own NEW mark (`chatSeen`), and a bot's `seen_seq`. A hover preview of a chat moves neither mark; the press that opens it moves both, and the card's head shows the ring's unread. The reader coming back marks what landed meanwhile. Explicit marks (Mark as read, sending a message) are unchanged. Separately, the left bar's + menu drops its Search row; the tab bar's + keeps it.
- **Why.** Akshil, 2026-12-13: "the unread dot on right task, and inside chat is not same condition"; "you have to focus on the page to mark it as [read], even if we have it"; "remove search from the left rail +". A chat left open in a window behind another app was read as replies landed. Grok Bot clears unread on opening the chat with the app in front. Rejected: `visibilityState` alone (a covered window is still "visible").

## D1632: Behind its own flag, the left bar's list is an inbox of tasks and bots (2026-12-13)
Amends D1624, D1630.
Amended by D1640 (a week, five rings, the count list).
- **Decision.** A new Experimental preference, "Inbox on the left bar" (`tasks_inbox_enabled`, off by default, acted on only with "Tasks on the left"). On, the list under the + is no longer the open tabs' tasks: it holds every task that is blocked (or needs attention), in progress or unread, and every bot that is waiting, in error, running or unread, in one list ordered as the + menu's (`rail-inbox`, `rail-menu-rows`). An item that is only unread leaves once it is read (D1631's rule); a blocked or running one stays until that ends, then leaves once read. An item whose card is open, or pinned, keeps its seat until the card closes, so it never vanishes under the pointer. Starred tasks keep their own section; a bot pinned to the foot stays there and is not repeated. The + menu is unchanged.
- **Why.** Akshil, 2026-12-13: "the left side below tasks, we show blocked, in progress and unread. And once you read those they disappear. Like an inbox"; "same for bots … tasks and bots together"; "under flag". Asked which rule, he chose "stays while active". Rejected: dropping running items on read (work in flight would vanish).

## D1633: From the left bar, an open shows the chat's place in the left tab on the Tasks page too (2026-12-13)
Amends D1604.
- **Decision.** With the rail on the left, every open of a task from it (a ring's double-click, its card's Open, a + menu pick) shows the task's place as the active left tab and its chat in the right panel, whatever page is on screen: the Tasks page no longer holds its tab (`place-tab` `showPlaceTab`). With the rail on the right, D1604 stands: the Tasks tab never moves. A ring's single press and a count-list pick still open the card first (D1615); its Open is the open.
- **Why.** Akshil, 2026-12-13: "from left rail any time we open or double click it opens left tab as well as right tab, no matter if it is tasks page or not". On the left the rail is the window's task list, not the Tasks page's companion, so one press should always land on the same two panes.

## D1634: The left +'s Tasks-page row reads "Open tasks" (2026-12-13)
Amends D1629.
- **Decision.** The row of the left bar's + menu that opens the Tasks page in a tab is labelled "Open tasks", not "Open all tasks". Nothing else about it changes.
- **Why.** Akshil, 2026-12-13: "instead of open all tasks in left rail + option call it open tasks". It sits over "Open bots", and the two now read alike.

## D1635: A rail window has no pin icon; a pinned task's ring wears a border, and the window's border lights on its head row (2026-12-13)
Amended by D1641 (lit only where a press grabs; a caption).
- **Decision.** The pin glyph leaves the rail's windows and rings. A window is pinned by dragging its head's first row (`useCardMove` `dragPins`, as before); a pinned window keeps its × (it closes, it is not a pin). The Pin button stays in the head for the keyboard, which cannot drag: unseen until it holds a visible focus (`.rail-pin-btn.is-quiet`). On the rail, the ring, face or door of a pinned window wears a 1px border (`.has-pin`) where the small pin glyph sat. While the pointer rests on a movable window's first head row, and under the drag, a 1px border lights round the whole window (the resize grips' ring look, half as thick); it goes when the pointer leaves the row.
- **Why.** Akshil, 2026-12-13: "remove the pin icon, from the window and from task ring as well"; "a border around the task to let user know this window is pinned/dragged"; "the border … active [like we do when resize] but the whole window border, and make it thinner … an indicator of the window being able to move". Rejected: removing the button outright (a keyboard user could no longer pin).

## D1636: The + menu's Search row is its active field; text entered there opens the search on it (2026-12-13)
Amends D1629.
- **Decision.** Wherever the + menu has a Search row (the tab bar's; not the left bar's, D1631), that row is a text field that takes the keyboard as the menu opens, caret blinking. The first character typed, or a paste, closes the menu and opens the window's search (`openSearch(from, seed)`) on that text, the caret after it; an IME composition is handed over whole at its end. Enter on the empty field opens the search empty; ArrowDown, ArrowUp, Tab and Esc are the menu's as before. The shortcut hint stays at the row's end.
- **Why.** Akshil, 2026-12-13: "when we click on + the first thing active will be search so search will be active input and will have cursor blinking … when you type or paste the cmd k prompt will show up and show you your stuff". One field for the query (the search's own), so the menu never grows a second result list.

## D1637: The left +'s "New task in Fused" brings the Fused folder's tab too (2026-12-13)
Amends D1624.
- **Decision.** With "Tasks on the left" on, the left bar's "+ New task in <folder>" on a tab that names no folder of its own (Home, Tasks, Bots, Apps…) shows the default folder as the active left tab (the tab already on it, else a new one) and opens the panel on that folder's new chat, one history step: Back takes both. The keyboard goes to the chat's composer. On a canvas, folder or file tab the row's folder is already on screen, so the tab stays as it was. The tab bar's "Ask AI" is unchanged: it opens the panel only.
- **Why.** Akshil, 2026-12-13: "in left rail we have +, for + new task in ..., if not already open it should open the left tab as well. so in home tasks etc it will open fused". The same pairing as a ring's open from the left bar (D1633): the chat and the place it is about read as one.

## D1638: Experts are rows of the left +'s list too, tagged "Expert" (2026-12-13)
Amends D1630.
Amended by D1643 (the name in the pill; no tag).
- **Decision.** With "Tasks on the left" on, the left +'s list holds every expert the Bots page lists, among the tasks and bots: its face, its name, an "Expert" tag where a bot wears "Bot", its last line (what it is about until it has a chat) and how long ago; no message count. It is seated as a bot is: working reads as In progress, anything else Done, newest first within a rank. A press opens it on the Bots page in a tab. Hidden bots stay off the list. The inbox list (D1632) is unchanged: an expert has no unread, so it never calls for the reader there.
- **Why.** Akshil, 2026-12-13: "it should show expert bots". D1630 left experts out on the ground that an expert's session would row as a task, but the server lists no expert session as a task (`_expert_session`), so an expert was nowhere in the menu.
## D1639: One status dot on every bot icon; no dot on Settings (2026-12-13)
Amends D1630.
- **Decision.** A bot's icon wears one dot by one rule (`platform/ui/BotDot`): blinking yellow while it works (`running`), red when blocked (`waiting`, `error`, or its browser handed to the reader), green when done with something unread, none when done and read. In progress outranks blocked outranks unread. The same dot is on the left +'s bot rows, the left bar's bot seats, the Bots page's list and cards' heads, and Home's Bots card. It replaces the Bots list's own colours (green running, amber "needs you", yellow paused, accent unread); the list's unread badge turns green too. The Settings icon wears no dot: an update waiting stays the status bar's Updates chip.
- **Why.** Akshil, 2026-12-13: "in the bot icon, we have a dot green for unread. in progress blinking yellow dot. and if it is blocked then red. if it is done then no dot. fix this in list in + and in bots sidebar all places where we see bot icons"; "in settings icon there should be no dot, it doesn't make sense remove it". The Tasks hues, so a colour means one thing on a task and on a bot.

## D1640: The inbox holds a week, draws five rings, and its count list rows the rest (2026-12-13)
Amends D1632.
- **Decision.** With "Inbox on the left bar" on: an unread or blocked task or bot nothing has moved on for seven days leaves the bar (one in progress always stays). The bar draws five rings at most, tasks and bots together; the rest are behind one count item whose list rows them and opens on "Mark all as read", which reads that list's items only. A list bot's hover card stands where window A does, at the list's top, not at the bar's foot. A bot's right-click offers Pin or Unpin. A task's window ⋮ and right-click offer "Mark as unread" with its chat on screen too: the mark is kept until that chat closes.
- **Why.** Akshil, 2026-12-13: "left sidebar no more than a week"; "not more than 5 tasks shown +9 … mark all as read → only for the dropdown tasks"; "allow pin options … in right click"; "it should follow window A rule, not open in bottom"; "give option to make tasks unread in kebab menu". Asked, he chose "Unread and blocked" for the week and "Tasks and bots together" for the five.

## D1641: The left bar's items are 30px icons in 50 × 40 boxes; a window's border lights only where a press grabs it (2026-12-13)
Amends D1635.
Amended by D1644 (20px icons; the favourites too).
- **Decision.** With "Tasks on the left" on, every item of the bar (the +, a task's ring, a bot's face, the count item, Settings) is a 30px icon with 10px to each side and 5px over and under, so icons stand 10px apart; the bar is 50px and its edge line. The list no longer fades at its edges. A movable window's border lights only while the pointer is on a part of the head row a press would drag by, not on its buttons or links; it is a third of the text colour, not half. There the window says "Click and drag to pin the chat" ("…to move…" once pinned).
- **Why.** Akshil, 2026-12-13: "the padding in left rail task is too much … icon itself should be 30x30"; "top and bottom padding … 5px instead 10px, because otherwise padding between icons would be 20px"; "we have fade out logic remove that"; "on clickable buttons like nasa and canvas we should not show the border … reduce the opacity a little bit"; "a tooltip saying click and drag to pin the chat".

## D1642: Explorer search scope switch and an Up button (2026-12-13)
- **Decision.** The folder bar opens with an Up arrow ("Up one folder") that goes to the parent; it is disabled at a root and absent on remote locations. While a search shows results, the "Path in …" header row holds a two-way switch: "This Mac" ("This computer" off a Mac) first, then the open folder's name, selected at first; "Path in …" shows for the folder only. "This Mac" re-runs the same query from the home root through the same `/api/index/rank` the home page's box uses; no new endpoint. The scope returns to the folder on navigation or when the search is cleared. No switch on remote locations, or inside home itself, where both would search the same tree.
- **Why.** Owner, 2026-12-13: "the path we have in explorer doubles down as search as well, it should have a option of global search … like finder have option to switch to this mac … also left side of path have a up arrow button that goes up a directory". Home is the root the file index covers, so it is the machine-wide search we have.

## D1643: A bot's row is a task's row: its name in the pill, no "Bot" or "Expert" tag (2026-12-13)
Amends D1638.
- **Decision.** In the left +'s list and the inbox's count list, a bot's or expert's row uses a task row's own cells and styles: its name stands in the pill a task's folder wears (`.place-tag`) and the last thing said stands where a task's title does (`.claude-rail-more-title`, bold while unread). The "Bot" and "Expert" tags are gone. "Folder after title in task rows" moves a bot's pill as it moves a task's. The face, its status dot, the count and the time are unchanged.
- **Why.** Akshil, 2026-12-13: "have bot name same css and folder pill tag … remove this tag for now, we can add later … same CSS so we follow tasks css and look more uniform in for dropdown". The tag on the right on hover is left for later, as he said.

## D1644: The left bar's icons are 20px, 15px from each side and 20px apart; the favourites keep the same measure (2026-12-13)
Amends D1641.
- **Decision.** With "Tasks on the left" on, every icon of the bar (the +, a task's ring, a favourite's glyph, a bot's face, the count, Settings) is drawn at 20px in D1641's 30px seat; the Fused logo alone fills it at 30px: 15px to each side of it in the 50px bar, 10px over and under, so two icons stand 20px apart. The seat, its wash and its hit area are unchanged. The starred tasks' section, which D1641 missed and left 4px apart, has the list's gap and box. A divider stands 10px from the icon over it and the icon under it.
- **Why.** Akshil, 2026-12-13, of starred tasks standing tight under 30px rings: "what the heck is this"; then "have instead 15px padding left and right, and 10px on top and bottom, this is too much"; asked which he meant, "50x50 we increase padding so icon gets smaller"; of the logo, "don't mess up fused icon, fill it"; of the dividers, "reduce the padding … around divider".

## D1645: What the left bar opens stands 4px off it, beside its icon, in a stronger border and with no tab (2026-12-13)
Amends D1614.
- **Decision.** With "Tasks on the left" on, everything an item of the bar opens (a task's, a starred task's or a bot's window, the count list, the + menu, the Settings menu) stands 4px off the bar's edge, not 8px, and beside its icon: the Settings menu opens to the right of the gear, not over the bar above it. Each keeps its own four edges, drawn in the menus' strong border (`--nt-card-border-strong`). No icon wears a tab; the count list, which had one and an open side, is a window like the others. The open item keeps its wash, and the gear is held while its menu is up. The top item's box is no longer cut by the column's clip. The right rail is unchanged.
- **Why.** Akshil, 2026-12-13: "the gap between them is too much … make them close". A tab joining window and icon was tried first: "remove C section thing bad idea, let's have what we had previously way of highlighting"; "there is no contrast, the window blends in with the bg … add border better for contrast"; "first item gets clipped border top … every first item in left rail".
