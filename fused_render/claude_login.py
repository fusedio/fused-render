"""Signing Claude Code in, by letting the CLI's own browser flow do the work.

`claude_health.py` establishes that the CLI is installed and NOT signed in;
`claude_install.py` repairs the two states that are a download away. This is the
third repair, and it was the one that looked impossible: `/login` is a TUI slash
command, so the advice the strip shipped with — open a terminal, run `claude`,
type `/login` — really is the only route through that door.

**There is a second door, and it does not need the code pasted anywhere.**
`claude auth login` is a plain subcommand that runs TWO flows at once:

* it opens the user's browser at ``http://localhost:<port>/callback``, a
  loopback listener it binds itself, and completes the sign-in when the redirect
  lands there; and
* it PRINTS a different URL — ``https://platform.claude.com/oauth/code/callback``
  — with a "Paste code here if prompted >" prompt, as the fallback for a machine
  whose browser cannot reach it (ssh, headless, a browser on another device).

Same authorization behind both: identical `state`, identical `code_challenge`,
two redirect targets, whichever completes first. On a desktop app with the user's
browser on the same machine the loopback path is the normal one, and on it the
app never handles an OAuth code. That is the whole reason this module is small.

**Do not read the printed URL and open it.** It is the paste URL; opening it
forces the user into the manual flow for no reason. The loopback URL is never
printed — the child hands it straight to the browser, which is the one thing
that works on both platforms (`BROWSER` is a POSIX convention; macOS shells out
to `open` and ignores it).

**But it IS offered, as the fallback it was printed to be.** Under WSL, over
ssh or in a container the child's browser open does nothing, and the row then
sat at "finish in the browser window that just opened" for ten minutes with no
window and no address. So the drain keeps the printed URL (`_Login.url`), the
record carries it while the sign-in is in flight, and the page shows it as a
"browser did not open?" link beside a box for the code that page hands out —
`submit_code` writes that code to the child's stdin, the prompt it has been
waiting at all along. In memory only, like the tail.

**Why this is not a third `claude_install` action.** Those two are machine time:
they run to completion on their own, so the record is progress and the endpoint
is fire-and-forget. This waits on a PERSON — it will sit at that prompt until the
watchdog kills it — so it needs a cancel, and it must never occupy the shared
install slot while it does. `canvases.py` already solved exactly this shape for
`fused login` (a CLI that opens a browser and blocks on its own loopback
callback) and the structure below is deliberately that one: a live child under a
lock, a watchdog, and a client that polls until the health snapshot says signed
in.

**Success is never inferred from the exit code.** The child exits on failure too
(`Login failed: …`). The authority on whether this worked is the one the rest of
the module already defers to — `claude auth status`, reached through the refresh
endpoint the strip calls anyway.
"""
from __future__ import annotations

import codecs
import collections
import dataclasses
import logging
import os
import re
import subprocess
import threading
import time
from typing import Optional

from fused_render import _platform
from fused_render import claude_health, claude_install

logger = logging.getLogger(__name__)

#: How long a sign-in may stay open before the watchdog ends it. Generous on
#: purpose: this is a person finding a browser window, reading a consent screen
#: and probably a password manager, not a machine doing work. The child itself
#: never gives up — with no browser it sits at the paste prompt indefinitely —
#: so this is the only thing that ends an abandoned attempt. (The Fused
#: sign-in, canvases.LOGIN_CHILD_TIMEOUT, is shorter: its child has no paste
#: prompt and a refused consent ends it on its own.)
LOGIN_TIMEOUT_S = 600.0

#: How long `cancel` waits for a terminated child before letting go of it.
CANCEL_GRACE_S = 5.0

#: How long to wait for a child to reap after its stdout has reached EOF. It has
#: already said everything it is going to; this is only the gap between the pipe
#: closing and the process record going away.
REAP_TIMEOUT_S = 30.0

#: How many of the child's lines to keep. Bounded, and IN MEMORY ONLY — see
#: `_Login.tail`.
_OUTPUT_TAIL_LINES = 40

#: Read granularity for the drain. Deliberately an `os.read` on the raw fd, and
#: that is not a micro-optimisation — it is the only form that works here.
#:
#: Both buffered forms deadlock against this child. `for line in stdout` blocks
#: holding the paste prompt, which never gets a newline; `stdout.read(n)` blocks
#: until it has n CHARACTERS, and the child prints its ~700 and then waits on a
#: human indefinitely. Either way the drain returns nothing until the child dies,
#: which is exactly when its output has stopped being useful — the
#: `Login failed: …` line would be captured only after the record had already
#: fallen back to a generic sentence. `os.read` returns what one syscall got.
_READ_CHUNK = 2048

#: The child's stdin prompt, stripped out when deriving an error.
#:
#: STRIPPED, NOT SKIPPED, and that distinction was a bug. The prompt carries no
#: newline, so whatever the child says next lands on the SAME line: a real
#: failure arrives as `Paste code here if prompted > Login failed: Request failed
#: with status code 400`. Dropping every line that mentions the prompt therefore
#: threw away the diagnosis along with it, and the record fell back to quoting
#: `Opening browser to sign in…` as the reason the sign-in failed.
_PROMPT_RE = re.compile(r"Paste code here[^\n>]*>\s*")

#: The printed sign-in address. The CLI wraps it in an OSC 8 terminal hyperlink
#: (`ESC ] 8 ;; URL BEL URL ESC ] 8 ;; BEL`), so the match stops at the first
#: control character as well as at whitespace.
_URL_RE = re.compile(r"https://[^\s\x00-\x1f\x7f]+")

#: The longest code `submit_code` will pass on. The real ones are well under
#: 200 characters; this only keeps a wrong paste (a whole page) off the pipe.
_CODE_MAX = 2048


class LoginError(RuntimeError):
    """A refusal with a sentence the strip can show as-is."""


@dataclasses.dataclass
class _Login:
    proc: subprocess.Popen
    started_at: float
    #: The child's own words, capped. NOT mirrored into `jobs.py` and never
    #: written to disk, which is the one place this module diverges from
    #: claude_install deliberately. That module publishes every line into the
    #: shared job registry because a verbatim installer error is the point. The
    #: same lines here carry the authorize URL's `state` and `code_challenge`.
    #: So the tail stays in memory, dies with the process, and leaves it only
    #: as the one derived sentence in `error` (and `url`, while in flight).
    tail: collections.deque
    #: The sign-in address the child printed for a browser that did not open,
    #: once it has. Served only while the sign-in is in flight (`_record`).
    url: Optional[str] = None
    error: Optional[str] = None
    timed_out: bool = False
    canceled: bool = False
    #: Set once the worker has drained, reaped and written `error`.
    #:
    #: IN FLIGHT IS THIS, NOT `proc.poll()`, and the difference is a race the
    #: user would see. The child dies the instant it fails, but its last line —
    #: the only diagnosis there is — is still moving through the drain. A record
    #: that went `in_flight: false` on the exit alone would be read by the strip
    #: in the window before `error` was written, so the row would come back with
    #: no explanation for why the sign-in did not take.
    settled: threading.Event = dataclasses.field(default_factory=threading.Event)

    def alive(self) -> bool:
        return not self.settled.is_set()


_LOCK = threading.Lock()
_active: Optional[_Login] = None


def _live() -> Optional[_Login]:
    """The record, only while its child is still running. Callers hold no lock."""
    with _LOCK:
        return _active if _active is not None and _active.alive() else None


def _failure(login: _Login, code: int) -> str:
    """One sentence for a child that exited without signing in.

    The child's own words where it gave any — `Login failed: Request failed with
    status code 400` is the loopback exchange rejecting the code, and rewording
    it would throw away the only diagnosis on offer.

    LINES CARRYING A URL ARE NEVER USED. The authorize line is the bulk of this
    child's output and it is not an error; excluding it by shape rather than by
    position also keeps the `state` nonce out of the UI by construction.
    """
    for line in reversed(login.tail):
        # The prompt is a PREFIX to strip, not a line to skip — see _PROMPT_RE.
        cleaned = _PROMPT_RE.sub("", line).strip()
        if not cleaned or "://" in cleaned:
            continue
        return cleaned
    return f"the sign-in ended without signing in (exit code {code})"


def _drain(login: _Login) -> None:
    """Keep a bounded tail of the child's output, until EOF."""
    stream = login.proc.stdout
    if stream is None:
        return
    try:
        fd = stream.fileno()
    except (OSError, ValueError):
        return
    buffer = ""
    # An INCREMENTAL decoder, because reads land on syscall boundaries rather
    # than character ones: the CLI's own "Opening browser to sign in…" ends in a
    # 3-byte ellipsis that a chunk edge can split in half. Decoding each chunk
    # independently would turn that into replacement characters. Same encoding
    # and errors as claude_health.SUBPROCESS_KWARGS, so a genuinely undecodable
    # byte is still replaced rather than raising on a GUI-launched server that
    # inherited no LANG.
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    try:
        while True:
            raw = os.read(fd, _READ_CHUNK)
            if not raw:
                break
            buffer += decoder.decode(raw)
            if login.url is None:
                # Looked for in the whole pending text, not per finished line:
                # nothing guarantees the line it sits on ends before the prompt.
                found = _URL_RE.search(buffer)
                # Only once the address is complete — a chunk edge can fall
                # inside it, and half a URL is a link that goes nowhere.
                if found is not None and found.end() < len(buffer):
                    login.url = found.group(0)
            # Split on newlines but KEEP the trailing fragment: that fragment is
            # usually the paste prompt, which never gets a newline of its own.
            *lines, buffer = buffer.split("\n")
            for line in lines:
                if line.strip():
                    login.tail.append(line.rstrip("\r"))
    except (OSError, ValueError):
        # A killed child closes the pipe under us. Not a failure of the sign-in.
        pass
    if buffer.strip():
        login.tail.append(buffer.rstrip("\r"))
    # Close the read end here rather than leaving it to the Popen's collection:
    # the record is held until the NEXT sign-in replaces it, so an unclosed pipe
    # is an fd kept for as long as the app runs, once per attempt.
    try:
        stream.close()
    except OSError:
        pass


def _stop(login: _Login, force: bool) -> None:
    """Stop the child. The child IS the CLI, so a signal reaches it."""
    proc = login.proc
    try:
        proc.kill() if force else proc.terminate()
    except OSError:
        pass


def _expire(login: _Login) -> None:
    """The watchdog body: end a sign-in nobody finished."""
    login.timed_out = True
    _stop(login, force=True)  # unblocks the drain, which then sees EOF


def _run(login: _Login) -> None:
    """Drain, reap, and settle the record. Never raises out of the thread.

    A TIMER, NOT A DEADLINE CHECKED IN THE READ LOOP — the same argument
    `claude_install._run` makes. This child is silent for the whole time a human
    spends in the browser, so a check that only ran when it spoke would never run
    at all.
    """
    try:
        watchdog = threading.Timer(LOGIN_TIMEOUT_S, _expire, args=(login,))
        watchdog.daemon = True
        watchdog.start()
        try:
            _drain(login)
            code = login.proc.wait(REAP_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            # stdout is at EOF but the child has not reaped. NOT `_expire`: that
            # would label this a ten-minute login timeout in the record, when
            # what actually happened is a child that said its piece and would not
            # exit. Kill it and let its own last words explain it.
            _stop(login, force=True)
            code = -1
        except OSError:
            code = -1
        finally:
            watchdog.cancel()

        if login.timed_out:
            login.error = (f"the sign-in was not finished within "
                           f"{int(LOGIN_TIMEOUT_S) // 60} minutes and was stopped")
        elif login.canceled:
            # Not a failure. The user said never mind, and inventing a sentence
            # about it would put an error under a row they just dismissed.
            login.error = None
        elif code != 0:
            login.error = _failure(login, code)
        else:
            # THE RE-PROBE, the same one claude_install makes the point of: the
            # child exited cleanly, so whatever it did to this machine's
            # credentials has already happened, and the cached snapshot is now
            # the stale claim that the user is signed out.
            #
            # SERVER-SIDE, AND BEFORE `settled`. Leaving it to the strip's own
            # refresh made it conditional on the strip still being mounted and
            # still polling — so a user who signed in and walked away came back
            # to a mounted-fresh strip reading a 60-second-old "signed out" and
            # offering to start a second browser flow. Doing it here also closes
            # the gap on the polling path: by the time anything can observe
            # `in_flight: false`, the snapshot behind it is already re-measured.
            #
            # A CLEAN EXIT IS STILL NOT REPORTED AS SUCCESS. This re-measures;
            # it does not conclude. Whether the sign-in took is `claude auth
            # status`'s answer, which is exactly what the re-probe goes and asks.
            try:
                claude_health.summary_refreshed()
            except Exception:  # noqa: BLE001 - a failed probe is not a failed login
                logger.warning("the sign-in finished but the re-probe failed")
    finally:
        # LAST, AND UNCONDITIONALLY. `error` must be readable the moment the
        # record stops saying "in flight", and a worker that died on the way out
        # must not wedge the button behind a sign-in nobody can finish.
        login.settled.set()


def _record(login: Optional[_Login]) -> dict:
    """The record as the endpoint answers it.

    `signed_in` is deliberately absent. This says whether a sign-in is in flight;
    whether one WORKED belongs to the health snapshot, and putting a second
    answer to that question here would be two sources of truth for the only fact
    the strip acts on.
    """
    if login is None:
        return {"in_flight": False, "started_at": None, "error": None, "url": None}
    alive = login.alive()
    return {"in_flight": alive, "started_at": login.started_at,
            "error": login.error,
            # Only while it can still be finished: the address dies with the
            # child that is listening for its answer.
            "url": login.url if alive else None}


def status() -> dict:
    """The current record. A cheap local read — no spawn, so no guard."""
    with _LOCK:
        return _record(_active)


def start() -> dict:
    """Open a browser sign-in, and return the opening record.

    Refuses rather than queues, like `claude_install.start`: two sign-ins at once
    means two loopback listeners and two authorizations racing, and the honest
    answer to "sign in again while a sign-in is open" is that one is.
    """
    path, _source = claude_health.resolve()
    if not path or not claude_health.executable(path):
        raise LoginError("there is no Claude Code on this machine to sign in to")

    cmd = [path, "auth", "login"]

    global _active
    with _LOCK:
        if _active is not None and _active.alive():
            raise LoginError(
                "a Claude Code sign-in is already waiting in your browser")
        try:
            proc = subprocess.Popen(
                _platform.cli_argv(cmd),
                # A PIPE, NOT DEVNULL. Nothing is written to it on the loopback
                # path — but closing stdin forecloses the paste fallback for a
                # machine whose browser never opened, and buys nothing for it.
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                env=claude_install._child_env(),
                **claude_health.SUBPROCESS_KWARGS,
            )
        except (OSError, ValueError) as exc:
            raise LoginError(f"could not start the sign-in: {exc}") from exc
        login = _Login(proc=proc, started_at=time.time(),
                       tail=collections.deque(maxlen=_OUTPUT_TAIL_LINES))
        _active = login
        opening = _record(login)

    thread = threading.Thread(target=_run, args=(login,), daemon=True)
    thread.start()
    return opening


def cancel() -> dict:
    """End a sign-in the user gave up on. Idempotent.

    `terminate`, not `kill`: the child owns a loopback socket and is a step away
    from a credential store, and asking it to stop is the difference between
    closing those and orphaning them.

    It waits briefly for the child to go, so the record the caller gets back is
    the settled one — a cancel that returned `in_flight: true` would leave the
    strip polling a sign-in the user just abandoned.
    """
    login = _live()
    if login is None:
        return {**status(), "canceled": False}
    login.canceled = True
    _stop(login, force=False)
    if not login.settled.wait(CANCEL_GRACE_S):
        logger.warning("the Claude Code sign-in child did not stop when asked")
    return {**_record(login), "canceled": True}


def submit_code(code: str) -> dict:
    """Hand the child the code its sign-in page showed (the paste fallback).

    The child has been sitting at `Paste code here if prompted >` since it
    started; this is the answer to that prompt. Nothing is concluded here: a
    wrong code makes the child exit with its own sentence, which the worker
    turns into `error`, and a right one makes it exit cleanly into the re-probe.
    The code is written to the pipe and kept nowhere.
    """
    code = (code or "").strip()
    if not code or len(code) > _CODE_MAX or any(c.isspace() for c in code):
        raise LoginError("paste the code from the sign-in page")
    login = _live()
    if login is None or login.proc.stdin is None:
        raise LoginError("no Claude Code sign-in is waiting for a code — start it again")
    try:
        login.proc.stdin.write(code + "\n")
        login.proc.stdin.flush()
    except (OSError, ValueError) as exc:
        raise LoginError("the sign-in ended before the code could be sent — "
                         "start it again") from exc
    return _record(login)


def reset() -> None:
    """Drop the record. For tests — production has `cancel`."""
    global _active
    with _LOCK:
        _active = None
