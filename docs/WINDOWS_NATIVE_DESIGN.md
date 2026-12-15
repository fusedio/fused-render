# Native Windows support — architecture and build design

Status: **approved; phase 0 landed (D1700).** D1700 supersedes D1359 ("Windows
support removed", 2026-10-14). Phase 0 is the guardrails only: Windows is not a
supported platform until phase 3.

Owner direction so far (2026-11-28, native windows revised 2026-12-15): the
desktop app opens in **native WebView2 windows**, browser tabs when that is
not possible; signing stays as basic as it was before removal; Windows 10
and 11 only; existing installs are not a design constraint; CI time is not a
constraint.

Scope: every feature on native Windows (not WSL) except local AI
(`fused_render/ai`). Things that are bound to Apple software (iMessage, Apple
Notes/Calendar, the `mac` bot presets) are out by nature.

Sources: six parallel research passes over this tree (core runtime, desktop
shell, agent harnesses + terminal, bots and remaining subsystems, build and
release, tests and CI) plus web checks dated 2026-11-28. Section 9 lists what is
still unverified because it needs a real Windows machine.

## 1. Where we actually are

Windows is not a greenfield port. Three facts shape the design.

**It shipped, and was removed six weeks ago.** D1359 deleted the Inno Setup
installer, `supervisor/_win32/` (Job Object, named mutex + named pipe, Run-key
autostart, pystray tray, update handoff), the capture and clipboard backends,
the inline `win32` branches and the Windows CI and release lanes. The last tree
with the backend is commit `5c319d20`. Windows never had native app windows,
only browser tabs. D1359 rejected "keep the branches, drop packaging" because
*dead branches rot and keep the Windows CI question alive*.

**The old CI lane died of test-side problems, not product bugs.** It stayed red
on tests asserting POSIX path literals (`"/home/me/proj"`) after the one real
bug was fixed (DECISIONS.md:3672, :4196). Runners check out onto `D:`.

**A degrade-gracefully layer has grown back since.** Today's tree has:

| Piece | State |
| --- | --- |
| `templates/shared/platutil.py` (via `_platform.py`) | `IS_WINDOWS`, msvcrt `flock`, `kill_tree` (taskkill), `detach_kwargs`, `probe_pid`, `venv_python`, `is_within`; imported by 57 modules |
| Terminal | `WinPtySession` on pywinpty/ConPTY, PowerShell shell-integration shim (OSC 133/633/7) |
| Agent chat | re-enabled on Windows (#1914); every `*_health.py` has `WINDOWS_CANDIDATES` |
| Paths | `_view_url_codec.py` and `frontend/.../path-url.ts` handle drive letters and UNC |
| CI | `minimal-install` runs on `windows-latest`: boots `serve`, runs one `/api/run` |
| Hard-disabled | bots (`server/app.py:1393`, `routers/config.py:95`), warm-run pool, Remote Control, sysmon, updater, capture, the whole desktop shell |

So the server already boots on Windows from `pip install`. What is missing is
the process model underneath it, the desktop shell around it, the packaging,
and a way to keep it from rotting again.

## 2. Design principles

These exist to answer D1359's objection, and to meet the constraint that a third
OS must not slow development down.

1. **A third backend, not a third set of branches.** OS-specific code lives in
   `platutil.py` or in a per-OS sibling module behind a dispatcher (the existing
   house convention: `supervisor/_linux/`, `capture/_darwin.py`,
   `update/linux.py`). Feature code calls a seam and contains no `win32` check.
   Branches rot when they are inline and unexecuted; seams with one
   implementation per OS do not accumulate them.
2. **Enforced on Linux, for free.** The rule above is an AST guard test in the
   existing `test-python` job, in the house style (`ALLOWED = {path: reason}`,
   ratchet that may only shrink). No contributor needs a Windows machine to
   find out they broke the rule.
3. **Unsupported is a declared state.** A capability table says where each
   feature runs. A new feature may ship as "not on win32" at zero cost, and the
   UI hides it. Windows parity becomes a backlog, never a merge blocker.
4. **Real Windows runs on every PR.** CI time is not a constraint, so the full
   suite runs on `windows-latest` per PR and blocks. What must not block a PR is
   a failure the PR did not cause, so legacy test debt sits in a shrink-only
   known-failures list.
5. **Windows users are first-class; Windows developers use WSL2.** `dev.sh`
   (1,030 lines of bash) is not ported.

## 3. Runtime architecture

```
┌─ installer / updater (Inno Setup, per-user, no admin) ──────────────────┐
│ ┌─ supervisor (core.py, unchanged) ──────────────────────────────────┐ │
│ │   backend: supervisor/_win32/  ← restored from 5c319d20            │ │
│ │   Job Object · named mutex + pipe · Run key · tray · dialogs       │ │
│ │ ┌─ server (FastAPI) ─────────────┐                                 │ │
│ │ │ feature code (no OS checks)    │     UI: default-browser tabs    │ │
│ │ │        │                       │     (no window host)            │ │
│ │ │ platform seam (platutil)       │                                 │ │
│ │ │ proc tree · atomic fs · locks  │                                 │ │
│ │ │ paths · spawn_cli · secrets    │                                 │ │
│ │ └────────────────────────────────┘                                 │ │
│ └────────────────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────────────────┘
```

### 3.1 Platform seam: six additions to `platutil.py`

These are the real work. Almost every feature gap in section 4 reduces to one of
them.

| Seam | Problem today | Windows mechanism |
| --- | --- | --- |
| **Process tree** (`ProcessTree`: spawn-into, terminate, kill-on-close) | The design assumes POSIX sessions: ~36 `start_new_session`, ~30 `killpg`/`setsid`, 35 `SIGKILL` sites. On Windows they are ignored or swallowed, so Chrome, `botmcp`, node and install workers are orphaned. `taskkill /T` misses grandchildren whose parent has exited. | Job Object with `KILL_ON_JOB_CLOSE` (ctypes; the removed `_win32/job.py` is the starting point). Detached successors (relaunch, installer) use `CREATE_BREAKAWAY_FROM_JOB`. Also `CREATE_NO_WINDOW` so a console-less server does not flash a console per spawn. |
| **Atomic replace** (`replace_atomic`, `swap_dir`) | ~124 `os.replace` and 23 directory `os.rename` sites assume unlink-while-open. On Windows they fail intermittently (WinError 5/32) when a reader, the indexer or antivirus holds the target. | Bounded retry with backoff in one helper; directory swaps go through a rename-aside pattern. Sites migrate mechanically. |
| **Locks** | `msvcrt.locking` is mandatory and exclusive. `bots/registry.py` writes the owner record *inside* the locked file, so other processes cannot read it and forwarding 503s. Five modules bypass the seam and silently get no lock at all (`canvas_sync_state`, `marketplace`, `notifications`, `lan_tls`, `contrib/gh`). | Lock a sidecar `.lock` file (or a byte far past EOF), never the data file. Route the five bypassers through `flock`. |
| **Path identity** (`canon_path`) | The canonical form is "forward slashes" with no drive-letter or case folding, so `c:/x` and `C:/x` become two keys in the call log, recents, index and bookmarks. The index anchors on `/`. No long-path, reserved-name or `:stream` handling on `path=`. | One canonicaliser (upper-case drive, `normcase` for comparison keys only, `\\?\` for long paths), used by every store key. Reject reserved names and ADS at the API boundary. |
| **CLI spawn** (`spawn_cli`) | npm installs give `codex.cmd`, `gemini.cmd`, `opencode.cmd`, `copilot.cmd`. `CreateProcess` routes those through `cmd /c`, which interprets `<`, `>`, `&`, `|` in argv. D684 recorded a real failure of this class and its fix is no longer in the tree. cmd.exe also caps the line at 8,191 characters. | Resolve the shim to its real target (`node.exe` + JS entry, or the native `.exe`) and spawn that directly. Prefer installers that produce a real `.exe` (winget, standalone). Never pass a CLI through `cmd.exe`. |
| **Secrets** (`secret_store`) | macOS uses Keychain; Linux uses a 0600 file. Mode bits mean nothing on Windows. | DPAPI (`CryptProtectData`, ctypes) wrapping the existing file format. Not Credential Manager: it caps a blob near 2.5 KB and OAuth records exceed that. |

Two process-wide settings complete the seam: set `PYTHONUTF8=1` for the packaged
server and every child it spawns (covers ~106 unencoded text opens without a
sweep), and re-read `PATH` from the registry after an install instead of the
POSIX login-shell probe.

### 3.2 Supervisor

`supervisor/core.py` and `protocol.py` need no change. The wire protocol already
uses UTF-16-LE paths with a 32,767-unit cap because it was designed against the
original Windows supervisor. Restore `supervisor/_win32/` from `5c319d20` and
add one dispatch branch in `_backend.py`. This recovers single instance,
forwarded opens, tree-kill, autostart, tray and dialogs.

### 3.3 Windows: native windows on WebView2

Revised 2026-12-15 (first decided as browser tabs only). The app opens in its
own windows through a WebView2 window host, the Windows twin of the Linux
WebKitGTK host:

- **Process.** `supervisor/_win32/windows.py` subclasses the Linux
  `WindowHost` supervisor class: same start/restart/backoff, spawned in the
  server's kill-on-close Job Object as `python -I -X utf8 -m
  fused_render.supervisor._win32.window_host`. The host reuses the Linux
  `Host` (window list, frame store, `map_new_window`, preference) against a
  `WebView2Backend`.
- **Toolkit.** pythonnet (`windows-desktop` extra) loads .NET Framework 4.8
  (in every Windows 10/11) and the WebView2 SDK's WinForms control. The SDK
  DLLs (NuGet `Microsoft.Web.WebView2`, BSD, pinned by SHA-256 in
  `supervisor/_win32/webview2.json`) are copied into the bundle by
  `build_windows_installer.ps1`. One STA UI thread runs the WinForms message
  loop; IPC threads marshal onto it with `Control.BeginInvoke`.
- **Runtime.** The Edge WebView2 Runtime ships with Windows 11 and current
  Windows 10. When it, pythonnet or the SDK files are missing the supervisor
  logs why (`native windows unavailable, using browser tabs: ...`) and opens
  in the default browser, as before.
- **IPC.** CPython has no AF_UNIX on Windows, so `window_host_ipc` uses a
  named pipe (`multiprocessing.connection`, AF_PIPE) whose name is derived
  from the same runtime socket path. Same JSON schema.
- **Policy.** Navigation, popups, downloads and permissions go through
  `window_policy` exactly as on macOS and Linux; the user agent gains
  `FusedRender/<ver>` so the frontend's `IS_NATIVE_WINDOW` holds.
- **Not yet.** Custom title bar, tabs strip, launcher, recording pill and
  menu-bar Dock stay off (capability rows). Browser profile data lives in
  `~/.fused-render/window-host`.

Consequences of tabs-only: the launcher and global hotkey, the recording pill
and the menu-bar Dock flyout have nowhere to live and are declared unsupported.
Screen recording uses the browser's own `getDisplayMedia` picker.

## 4. Feature plan

Effort: S = days, M = 1–2 weeks, L = more.

| Feature | Windows answer | Depends on | Effort |
| --- | --- | --- | --- |
| File explorer, render, `/api/run`, project venvs | Works today; needs path identity and atomic replace to be reliable | paths, atomic | M |
| Terminal | Exists. Fix: use the bytes-level `winpty.PTY` (the current class decodes and re-encodes), Job Object for tree-kill, optional Git Bash profile | proc tree | S |
| Claude Code | Native, GA. Fix hook command strings (Claude runs hooks via Git Bash or PowerShell; `"path" args` and `\|\|` break in PowerShell 5.1), binary discovery (`agent.py:770` only checks POSIX candidates), POSIX resume line | spawn_cli | M |
| Codex | Native with its own Windows sandbox. `-c key=<TOML>` argv is the cmd.exe hazard | spawn_cli | M |
| Cursor | Native. Binary is now `agent`, not the hardcoded `cursor-agent`; installer has no Windows branch | spawn_cli | M |
| Gemini, Copilot | Native. Copilot's `gh` token fallback needs a Windows `gh` asset in `github_setup.py` | spawn_cli | S |
| opencode | Runs natively (upstream recommends WSL). Login TUI must use `WinPtySession`, not the pipe fallback | — | M |
| Terminal commands typed for the user | `PATH=x:$PATH …` and `cd … && …` break in Windows shells; generate per-shell (`agent.py:2238`, six `_terminal_resume`, `terminalSession.ts:144`) | — | S |
| Bots: engine, browser, routines | Lift five gates (`server/app.py:1393,1403`, `bots/routes.py:70`, `file_routes.py:96`, `config.py:95`). Chrome discovery already lists Chrome, Edge and Brave under `%PROGRAMFILES%`; Edge is always present | proc tree, locks | M |
| Bot terminal tools | Needs a PowerShell completion-marker profile (`bot.py:2908` accepts only zsh/bash) | — | M |
| Bot profile encryption | Rework onto `cryptography` + `tarfile` + the secret seam. It shells out to `openssl`/`tar`/`security` today and is broken on Linux too | secrets | M |
| Schedule wake (run a routine while the app is closed) | Task Scheduler one-time triggers, as a sibling of the macOS LaunchAgent. Linux has none today | — | M |
| Connect (Slack, GitHub, Notion OAuth) | Works; store tokens through the secret seam | secrets | S |
| LAN phone listener, iOS companion | Works by IP. First non-loopback bind raises the Defender Firewall prompt. `lan_doctor` needs a Windows backend | — | M |
| Tunnel | Add `%ProgramFiles%\Tailscale\tailscale.exe` to discovery | — | S |
| System monitor | New `sysmon/windows.py` (toolhelp32 via ctypes, or psutil). Also unblocks `task_teardown` | — | M |
| Capture | Still: `PIL.ImageGrab`. Recording: reuse `_sink.py` with the browser's `getDisplayMedia`. System audio (WASAPI loopback) later | — | M |
| Clipboard file refs, deep links, file associations | `CF_HDROP`; `HKCU\Software\Classes` (the tables already live in `file_associations.py`) | supervisor | S |
| Share upload, `fused` CLI wrapper, packaged-interpreter wrapper | Three shell scripts (`share_file.py:421`, `fusedcli.py:437`, `engine.py:330`) become Python launchers | — | S |
| Auto-update | New `update/windows.py` subclass of `_manager.py` (section 5.3) | installer | M |
| Launcher + global hotkey, recording pill, menu-bar Dock flyout | Unsupported: AppKit panels with no WebView2 counterpart yet. Linux ships without them too | capabilities | — |
| iMessage, Apple Notes/Calendar, `mac` presets | Never. Hide via the capability table (the Phone tab is not hidden on Linux today either) | capabilities | S |

## 5. Build, signing and release

### 5.1 Restore the pipeline that shipped

The pre-removal tree (PR #1647's base, `decc0bc`) had a working Windows lane:
`scripts/build_windows_installer.ps1`, `scripts/windows/installer.iss` (Inno
Setup, per-user), `generate_installer_registry.py` (file associations and the
deep-link protocol from the shared tables), `supervisor/_win32/update.py`, and
a `build-windows-release` job on `windows-latest`. Restore it and bring it up
to date, on python-build-standalone as D29 decided. A frozen exe (PyInstaller,
Nuitka) stays ruled out: the app needs a re-invokable interpreter and `uv` to
build per-project venvs at run time.

Since CI time is not a constraint, the package is built on a real Windows
runner. Cross-building on Linux and a shared `stage_runtime.py` are dropped
from the plan; they bought speed, not correctness.

One cheap piece of sharing is still worth doing so the three lanes cannot
drift: move the extras list, prune list and DuckDB-extension list into one data
table that the DMG, AppImage and Windows scripts all read.

| Installer option | Verdict |
| --- | --- |
| **Inno Setup, restored** | **Chosen.** Proven here, per-user, no admin. |
| Velopack | Runner-up. Adds binary deltas and a quit-time directory swap. Worth it only if download size becomes a complaint. |
| MSIX | Rejected. Its filesystem and registry virtualisation is hostile to user-visible venvs, caches and the external CLIs our children spawn. |

### 5.2 Signing: what it was before

The old lane did **not** Authenticode-sign anything. Neither `installer.iss`
nor the build script nor the workflow invoked a signing tool. The only signing
was the ed25519 update manifest (`FUSED_RENDER_UPDATE_SIGNING_KEY`), which is
still used by the macOS and Linux lanes today.

Keep exactly that:

- **Updates** are authenticated by the existing manifest: the app verifies the
  ed25519 signature and the SHA-256 of the download against the key pinned in
  `update/common.py`. No new secret, no new vendor.
- **The installer is unsigned.** A first-time download shows the SmartScreen
  "Windows protected your PC" prompt (More info → Run anyway), and some
  antivirus products are warier of unsigned bundles containing `python.exe`.
  This is the same experience the previous release had.

If that prompt becomes a problem, the upgrade is Azure Artifact Signing (from
$9.99/month, needs a legal entity in a supported country) added as one step in
the release job. Nothing else in the design changes.

### 5.3 Updater

A new `update/windows.py` subclass of the shared `update/_manager.py`, next to
`mac.py` and `linux.py`. Windows cannot replace a running exe or `.pyd`, so it
downloads the installer, verifies it against the manifest, asks the supervisor
to shut down (`--shutdown-for-upgrade`, already in `protocol.py`) and runs the
installer silently. The installer must break away from the supervisor's Job
Object or it dies with it.

### 5.4 Targets

Windows 10 and 11, x64. ARM devices run the x64 build under emulation. Native
ARM64 is blocked: `pyarrow` has never shipped a `win_arm64` wheel, and it sits
under `[index]`, `[data]` and `fused[aws]`.

### 5.5 Existing installs

Not a design constraint. Publish under the same `fused-render-windows/` prefix
the old installs already poll; if their updater accepts the new manifest they
migrate for free, and if not they stay where they are.

### 5.6 Release lane

`build-windows-release` on `windows-latest`: build, then install silently,
launch, poll `/api/health`, run one `/api/run`, uninstall and assert nothing is
left behind. It runs in parallel with the mac jobs.

## 6. Keeping development fast

| Lane | When | Where | What |
| --- | --- | --- | --- |
| Guards | every PR, blocking | Linux, inside `test-python` | Seam guard, text-encoding guard, the existing no-POSIX import canary (`test_windows_import_path.py`), injected-platform unit tests of Windows branches, capability-table guard |
| `test-python-windows` | every PR, blocking | `windows-latest` | Full suite with `PYTHONUTF8=1` and a shrink-only `tests/windows_known_failures.txt`. `minimal-install` keeps its Windows leg (base install, no extras) |
| Installer smoke | every PR touching packaging, and every release | `windows-latest` | Section 5.6 |

The Linux guards are still worth having even with a full Windows lane: they
fail in seconds with a message that names the rule, where the Windows lane
fails minutes later with a stack trace.

**Guards** (new test files, house style):

- `test_platform_seams.py` bans, outside an allowlist of seam and per-OS
  modules: imports of `fcntl`/`pty`/`termios`/`pwd`/`grp`/`resource`;
  `os.killpg`, `os.setsid`, `start_new_session=`, `SIGKILL`/`SIGHUP`,
  `AF_UNIX`; `shell=True`, `sh -c`, `/bin/sh`; and bare `sys.platform ==
  "win32"` in feature code. Seeded with today's hits and ratcheted down.
- `test_text_encoding.py` extends the existing subprocess-encoding guard to
  text-mode `open`/`read_text`/`write_text`.
- `capabilities.py`: `feature → {darwin, linux, win32}`, served on
  `/api/config` (which already carries `bots_available`,
  `terminal_available`, …).

**The known-failures list is what makes a blocking lane safe.** 1,315 tests in
169 files touch a POSIX pattern with no gate (425 `/bin` literals, 303
symlinks, 189 `#!/bin/sh` shims), plus 550 `/Users|/home` path literals. An
estimated 6–12% would be red on first run for reasons unrelated to any PR,
which is how the previous lane went permanently red (DECISIONS.md:3672, :4196).
So the lane starts with those tests listed as expected failures. A PR fails
only if it breaks a test that was passing, or if a listed test starts passing
and is not removed from the list. The list may shrink and never grow without a
linked issue.

**For contributors and coding agents**, one new skill,
`writing-code-that-works-on-windows` (about 30 lines): use the seam, pass
`encoding=`, no shell, no path literals in assertions, give OS-specific
functions injectable `platform=`/`which=` arguments (the `_wsl.is_wsl`
pattern), and the `_platform._mod.IS_WINDOWS` patching trap. Plus a
`tests/_cli_shim.py` helper that writes a fake CLI portably, so the 19 files
that drop `#!/bin/sh` shims on PATH migrate as they are touched.

## 7. Phasing

Each phase ends in something shippable or measurable.

| Phase | Content | Exit |
| --- | --- | --- |
| **0. Decision and guardrails** | Supersede D1359. Land the Linux guards, the capability table, the skill, and `test-python-windows` with its initial known-failures list. No feature work. | The Windows lane is green and blocking; a PR that adds `import fcntl` to feature code fails on Linux |
| **1. Seam** | The six seam additions in 3.1, plus UTF-8 and registry PATH | Seam allowlists shrink; no silent no-op locks remain |
| **2. Headless parity** | All six harnesses, terminal fixes, bots, connect, tunnel, sysmon, capture, schedule wake, LAN doctor, the three shell-script replacements | `pip install fused-render[all]` on Windows runs every supported feature in a browser |
| **3. Desktop release** | Restore the `_win32` supervisor and the Inno Setup lane, updater, deep links and file associations | An installer that auto-updates and opens the app in browser tabs |
| **4. Native windows** | WebView2 window host (3.3) | The installer smoke opens a WebView2 window through the app's own host |
| **Later, if wanted** | Authenticode signing, native ARM64 | — |

Phases 0–2 need no installer, so the product can be exercised from a pip
install long before the desktop release exists.

## 8. Decisions

Settled by the owner on 2026-11-28:

| Question | Answer |
| --- | --- |
| Native windows? | Yes, WebView2 (revised 2026-12-15; browser tabs when the runtime is missing). |
| Signing | As before: ed25519 update manifest, unsigned installer. |
| OS floor | Windows 10 and 11. |
| Existing installs | Not a constraint. |
| CI time | Not a constraint. |

D1359 happened because of maintenance drag (owner, 2026-11-28): inline
branches nobody exercised and a CI lane red on test-side assumptions. That is
the problem sections 2 and 6 are built around.

## 9. Not yet verified

These need a real Windows machine or a spike, and several could change effort
estimates:

- How Claude Code executes hook command strings under PowerShell 5.1 vs Git
  Bash, and whether its session-directory encoding matches
  `claude_session_move.py:86` for `C:\` paths.
- Cursor's ACP behaviour and install path on Windows; Codex's sandbox under our
  `workspace-write` modes.
- uvicorn's event loop on Windows with `asyncio.create_subprocess_exec`.
- "Start from my Chrome profile": Chrome 127+ app-bound cookie encryption
  probably means sign-ins do not carry over.
- Whether the restored installer can break away from the supervisor's Job
  Object during an update (the old code relied on "spawned by but not inside").
- Whether old installs accept a manifest published by the new lane.
- All effort sizes, the 6–12% first-run failure estimate and the CI runtimes
  are estimates, not measurements.

## Decision record (D1700, long form)

The full entry as first written, before DECISIONS.md moved to short entries.

Supersedes D1359. Design: [`docs/WINDOWS_NATIVE_DESIGN.md`](docs/WINDOWS_NATIVE_DESIGN.md). This entry is phase 0 only: the rules and the CI, no feature work. Windows is still not a supported platform after it.

- **Why D1359 happened, and what changes.** Windows was dropped for maintenance drag: inline `win32` branches nobody exercised, and a Windows CI lane that stayed red on tests asserting POSIX path literals. Bringing the code back the same way would repeat it. So the code comes back as a third backend behind the platform seam, and the two failure modes each get a mechanism before any feature is ported.
- **Owner decisions.** The Windows app opens in native WebView2 windows (revised 2026-12-15 from browser tabs), browser tabs as fallback. Signing is what it was: the ed25519 update manifest, an unsigned installer. Windows 10 and 11, x64. Existing installs are not a constraint. CI time is not a constraint.
- **The seam is enforced on Linux.** `tests/test_platform_seams.py` counts, per shipped file, POSIX-only imports (`fcntl`, `pty`, `termios`, `tty`, `pwd`, `grp`, `resource`), POSIX process calls (`os.killpg`/`setsid`/`getpgid`/`fork`, `start_new_session=`, `preexec_fn=`, `SIGKILL`/`SIGHUP`), `os.kill`, `AF_UNIX`, shells (`shell=True`, `["sh", "-c"]`) and inline `win32`/`nt` checks, and compares them with `tests/platform_seams_baseline.json`: 125 sites in 69 files on the day it landed. `tests/test_text_encoding.py` does the same for text-mode `open`/`read_text`/`write_text` with no `encoding=` (108 sites in 41 files). Per-OS modules (`_linux*`, `_darwin*`, `_win32*`, `linux.py`, `mac.py`, ...) and the seam itself are exempt.
- **A ratchet, not an allowlist.** A count above the baseline fails. A count below it fails too, naming the one command that lowers it (`python tests/test_platform_seams.py --update`, which refuses to raise a count). Without the second half, slack left by one fix lets the next change add a new site in the same file unseen.
- **`fused_render/capabilities.py` is the one table of where OS-bound features run.** `/api/config` serves it as `capabilities: {feature: bool}`; `bots_available` and the server's bot-owner election now read it. A feature that is not built for every OS adds a row. "Not on Windows yet" is a declared state that costs one line, never a merge blocker.
- **`test-python-windows`: the full suite on `windows-latest`, every PR, blocking.** `tests/windows_known_failures.txt` lists the tests that do not pass there yet (`fail`: runs and is expected to fail, strictly, so a fixed test must leave the list; `flaky`; `skip` for a test that hangs or kills its worker, or a file that cannot be imported). Everything unlisted must pass. The job prints the exact lines to add and remove (`FUSED_RENDER_KNOWN_FAILURES_OUT`), so the list is kept from CI output with no Windows machine. A Linux test checks every entry still names a real test.
- **Rejected.** Gating PRs on the Windows suite with no list (an estimated 6-12% of tests assume POSIX in the test itself; every PR would be red for reasons it did not cause, which is the D1359 lane again). A nightly-only Windows run (CI time is not a constraint, and a regression found at PR time is fixed by the person who made it). Ruff `PLW1514` for the encoding rule (preview-only, and the repo has no ruff config; guards here are AST tests in pytest). mypy/pyright with a Windows platform flag (neither understands `_platform.IS_WINDOWS`, and the repo type-checks with neither). A router-to-feature table that every new router must join (the Windows lane already catches a router that breaks there).
- **Not done here.** The known-failures list is empty until the first `test-python-windows` run seeds it. `minimal-install` keeps its Windows leg: it covers the base install with no extras, which the full-suite job does not.

- **D1700 addendum (phases 1-3: the port itself).** Landed on the same branch, in six lanes.
  - **Verified on `windows-latest`, not on a desktop.** No one on this work had a Windows machine. What is known to work is what CI ran there: the full suite (first run: 17,772 passed, 880 failed, 347 errors, seeded into `tests/windows_known_failures.txt`), and the `windows-desktop` job, which builds the installer, installs it silently, launches the app, reads `/api/health`, runs a script through `/api/run`, shuts down, uninstalls and checks nothing is left. Tray, dialogs, the file pickers, the clipboard, toast-free notifications, a real agent CLI signed in, and a bot driving a visible browser have never been seen by a person.
  - **Measured, where earlier text guessed** (a temporary probe workflow, since removed): through an npm `.cmd` shim `< > & | ^ %VAR%` and newlines are rewritten and a 9,000-character argument fails, while the shim's real target takes them exactly; no single hook command string runs in Windows PowerShell 5.1, PowerShell 7, cmd and Git Bash with its exit code kept; `os.kill(pid, 0)` sends Ctrl-C and reports nothing for a dead pid; `os.replace` onto a file another process holds open fails even with `FILE_SHARE_DELETE`; `taskkill /T` misses a grandchild whose parent died first and only a kill-on-close Job Object reaps all three; a byte-0 `msvcrt` lock blocks readers and a lock far past EOF does not; uvicorn picks the Proactor loop, under which `create_subprocess_exec` works; text I/O is cp1252 without UTF-8 mode.
  - **Seam** (`templates/shared/platutil.py`): `flock` is `LockFileEx` on one byte at offset 2^40; `replace`/`rename` retry a sharing violation for up to 2 s on Windows and are plain calls elsewhere (155 call sites moved; a `bare-replace` ratchet rule covers the rest); `kill_tree` walks one Toolhelp snapshot; `detach_kwargs` is `CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW`; `cli_argv` resolves an npm/pnpm/Cursor launcher to the real executable so no harness or bot engine starts through `cmd.exe`, and refuses a command line over 32,767 characters by name.
  - **Paths** (`fused_render/paths.py`, mirrored in `frontend/.../path-url.ts`): one canonical form, forward slashes with an upper-case drive letter, UNC as `//server/share/x`, `\\?\` stripped; store keys fold case for Windows paths. `/` lists drives. Device names, alternate data streams and `\\.\` paths are refused at the API boundary.
  - **Desktop**: `supervisor/_win32` is back as stdlib ctypes (no pywin32 for the core): named mutex and pipe, a kill-on-close Job Object around the server, HKCU Run autostart, pystray tray. Opens go to a WebView2 window host (3.3), the default browser when it cannot run. The installer keeps the pre-D1359 identity (`FusedRenderPy.exe`, same AppId, `fused-render-windows/latest.json`) so an old install upgrades in place. An update is downloaded, verified against the ed25519 manifest, staged, and applied by Setup on the next relaunch.
  - **Harnesses**: all six spawn through `cli_argv`; hooks use Claude Code's exec form (`command` + `args`, no shell), so the Windows floor for Claude Code is 2.1.295; PATH is re-read from the registry after an install; `powershell.exe` children drop `PSModulePath` (PowerShell 7's leaks in and breaks 5.1's own modules); terminal command lines are spelled per shell.
  - **Bots** run on Windows (`bots` is `_ALL`): engine and browser stop with `kill_tree`, the owner record has an unlocked sidecar, Edge is the fallback browser. Connect tokens are sealed with DPAPI. A scheduled routine wakes the closed app through one Task Scheduler task.
  - **Still off on Windows, by capability row**: local AI (out of scope), `remote_control`, `warm_run`, `claude_command_log`, `bot_profile_encryption`, the launcher, the recording pill, the menu-bar Dock, iMessage and the Apple app presets.
  - **Rejected.** Running an unresolvable `.cmd` through `cmd.exe` whatever its arguments (it is allowed only when every argument is inert there and the line is under 2,000 characters, which `npm.cmd install -g` needs). Credential Manager for Connect tokens (a blob is capped near 2.5 KB). Velopack and MSIX for the installer (the Inno Setup lane had already shipped). Authenticode signing (owner: keep what there was).
  - **Open: an error response is occasionally lost on Windows.** Twice across about ten full runs a client reading a 4xx from a real uvicorn server got `WinError 10053` (connection aborted) instead of the response: a 404 to a POST whose body the server had not read (`test_experts_flag`), and a 400 from a route that had read it (`test_s3_sign`). The first fits Windows resetting a socket closed with unread data; the second does not. Rate is roughly one in tens of thousands of requests and both tests are listed `flaky`. Not yet reproduced on demand, so not yet fixed; whether a browser sees it as a failed fetch is unknown.
  - **Tests must not see the machine's real PATH.** `registry_path()` returns nothing when `FUSED_RENDER_NO_LOGIN_PATH` is set (the suite sets it). Before that, a listed test of the opencode installer found the runner's real `npm` through the registry and installed a real CLI globally; `fail` entries still run, so a listed test can have side effects.
