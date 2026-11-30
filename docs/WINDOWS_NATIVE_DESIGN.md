# Native Windows support — architecture and build design

Status: **approved; phase 0 landed (D1516).** D1516 supersedes D1359 ("Windows
support removed", 2026-10-14). Phase 0 is the guardrails only: Windows is not a
supported platform until phase 3.

Owner direction so far (2026-11-28): the desktop app opens in **browser tabs**,
no native windows; signing stays as basic as it was before removal; Windows 10
and 11 only; existing installs are not a design constraint; CI time is not a
constraint.

Scope: every feature on native Windows (not WSL) except local AI
(`fused_render/ai`) and native app windows. Things that are bound to Apple software (iMessage, Apple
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

### 3.3 Windows: browser tabs

Decided: no native app windows. The supervisor opens the app in the default
browser, as Windows did before removal and as Linux does whenever its window
host is unavailable. No window-host process, no WebView2, no CEF.

If native windows are wanted later, the route is a WebView2 host implementing
the `Backend` surface the Linux window host already defines (`Host`,
`map_navigation`, `FrameStore` and the `window_host_ipc` schema are tested
against a fake backend). Nothing in this design blocks that.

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
| Launcher + global hotkey, recording pill, menu-bar Dock flyout | Unsupported: they need native windows. Linux ships without them too | capabilities | — |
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
| **Later, if wanted** | Native windows (WebView2), Authenticode signing, native ARM64 | — |

Phases 0–2 need no installer, so the product can be exercised from a pip
install long before the desktop release exists.

## 8. Decisions

Settled by the owner on 2026-11-28:

| Question | Answer |
| --- | --- |
| Native windows? | No. Browser tabs. |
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
