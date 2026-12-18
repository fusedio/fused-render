"""Signing GitHub Copilot CLI in, by letting `copilot login` do the work.

The Copilot twin of `claude_login.py`, and structurally that module: a live
child under a lock, a watchdog, a cancel, and a client that polls until the
health snapshot says signed in. Read that docstring for why this is not a third
install action (it waits on a PERSON, so it needs a cancel and must not hold the
install slot).

What `copilot login` does under pipes (observed 2026-10-16, 1.0.98): on a
desktop it runs the browser flow — opens the browser itself, prints the
authorize URL as a fallback, and blocks on its own loopback callback. On a
machine it judges headless (SSH, containers, CI) it falls back to the device
flow and prints a one-time code with a URL to paste it at. The app handles
neither URL: the browser URL carries `state` and `code_challenge` and is never
shown; the device code IS shown, because the user has to type it somewhere.

**The gh token is stripped from the child's env.** `copilot login` honours
COPILOT_GITHUB_TOKEN/GH_TOKEN/GITHUB_TOKEN and uses one instead of opening a
browser — the opposite of what pressing "Sign in" means. The health probe
falls back to the gh token (D10) and this module deliberately does not.

**No keychain is a question for the person, not a dead end.** Where there is no
system keychain (WSL, a headless Linux box: no libsecret, no keyring running)
the CLI asks "System keychain unavailable. Store token in plaintext config
file? (y/N)". Under our pipes nobody can answer, and the sign-in ends with
"Login succeeded, but the token was not saved." The record then carries
`needs: "plaintext"`, the page offers that choice as a button, and
`start(plaintext=True)` is the yes: it sets `storeTokenPlaintext` in the CLI's
settings.json (its own documented setting for exactly this) and answers `y`
should the question still be asked. Never without the person's say: a token in
a plain file is their call.

**Success is never inferred from the exit code.** A clean exit re-measures the
health snapshot; whether the sign-in took is the ACP probe's answer.
"""
from __future__ import annotations

import codecs
import collections
import dataclasses
import json
import logging
import os
import re
import subprocess
import threading
import time
from typing import Optional

from fused_render import _platform
from fused_render import copilot_health
from fused_render.claude_health import SUBPROCESS_KWARGS

logger = logging.getLogger(__name__)

#: Same ceiling as claude_login.LOGIN_TIMEOUT_S, same reason.
LOGIN_TIMEOUT_S = 600.0
CANCEL_GRACE_S = 5.0
REAP_TIMEOUT_S = 30.0
_OUTPUT_TAIL_LINES = 40
#: os.read on the raw fd — see claude_login._READ_CHUNK for why the buffered
#: forms deadlock against a child that prints a prompt with no newline.
_READ_CHUNK = 2048

#: A device-flow one-time code, as GitHub spells them (`ABCD-1234`).
_DEVICE_CODE_RE = re.compile(r"\b([A-Z0-9]{4}-[A-Z0-9]{4})\b")
#: The device-flow URL is the one WITHOUT a query string; the browser-flow
#: authorize URL carries `state`/`code_challenge` and is never surfaced.
_DEVICE_URL_RE = re.compile(r"(https://github\.com/login/device\S*)")

#: The CLI's words when it signed in but had nowhere to keep the token, and its
#: question about a plain file. Matched loosely: both have been reworded before.
_NOT_SAVED_RE = re.compile(r"token was not saved|keychain (?:is )?unavailable", re.I)
_PLAINTEXT_PROMPT_RE = re.compile(r"store token in plaintext", re.I)
#: The CLI's setting that allows the token in config.json (cli-config-dir-reference).
PLAINTEXT_SETTING = "storeTokenPlaintext"
NO_KEYCHAIN_ERROR = (
    "GitHub accepted the sign-in, but this machine has no keychain to keep it in, "
    "so Copilot did not save it.")


class LoginError(RuntimeError):
    """A refusal with a sentence the strip can show as-is."""


@dataclasses.dataclass
class _Login:
    proc: subprocess.Popen
    started_at: float
    #: The child's own words, capped, IN MEMORY ONLY — the authorize line
    #: carries OAuth state (claude_login._Login.tail has the argument).
    tail: collections.deque
    error: Optional[str] = None
    #: `{code, url}` once the child printed a device-flow code; None on the
    #: browser flow. The one thing from the tail that reaches the UI.
    detail: Optional[dict] = None
    #: "plaintext" when the sign-in worked and the CLI had no keychain to save
    #: it in: the one failure the page can offer to fix (start(plaintext=True)).
    needs: Optional[str] = None
    #: The person said yes to a token in a plain file: answer the CLI's question.
    plaintext: bool = False
    timed_out: bool = False
    canceled: bool = False
    settled: threading.Event = dataclasses.field(default_factory=threading.Event)

    def alive(self) -> bool:
        return not self.settled.is_set()


_LOCK = threading.Lock()
_active: Optional[_Login] = None


def _live() -> Optional[_Login]:
    with _LOCK:
        return _active if _active is not None and _active.alive() else None


def _note_device_code(login: _Login, line: str) -> None:
    """Pick a device code / URL out of one line, if it carries one. The
    authorize line is skipped outright: its `state` is random base64url and
    could spell something the code pattern accepts."""
    if "oauth/authorize" in line:
        return
    code = _DEVICE_CODE_RE.search(line)
    url = _DEVICE_URL_RE.search(line)
    if not code and not url:
        return
    detail = dict(login.detail or {"code": None, "url": None})
    if code:
        detail["code"] = code.group(1)
    if url and "?" not in url.group(1):
        detail["url"] = url.group(1)
    login.detail = detail


def _failure(login: _Login, code: int) -> str:
    """One sentence for a child that exited without signing in — the child's
    last non-URL line, so the authorize URL never reaches the UI."""
    for line in reversed(login.tail):
        cleaned = line.strip()
        if not cleaned or "://" in cleaned:
            continue
        if cleaned.startswith(("Opening your browser", "If it doesn't open",
                               "Waiting for authorization")):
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
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    try:
        while True:
            raw = os.read(fd, _READ_CHUNK)
            if not raw:
                break
            buffer += decoder.decode(raw)
            *lines, buffer = buffer.split("\n")
            # The question ends without a newline, so it sits in `buffer`.
            if _PLAINTEXT_PROMPT_RE.search(buffer):
                login.tail.append(buffer.rstrip("\r"))
                buffer = ""
                _answer_plaintext(login)
            for line in lines:
                if line.strip():
                    login.tail.append(line.rstrip("\r"))
                    _note_device_code(login, line)
    except (OSError, ValueError):
        pass
    if buffer.strip():
        login.tail.append(buffer.rstrip("\r"))
        _note_device_code(login, buffer)
    try:
        stream.close()
    except OSError:
        pass


def _answer_plaintext(login: _Login) -> None:
    """Answer the CLI's plain-file question: `y` when the person already said
    so, `n` otherwise, so the child ends instead of waiting out the timeout."""
    stdin = login.proc.stdin
    if stdin is None:
        return
    answer = "y\n" if login.plaintext else "n\n"
    try:
        try:
            stdin.write(answer)
        except TypeError:  # a bytes pipe
            stdin.write(answer.encode())
        stdin.flush()
    except (OSError, ValueError, TypeError):
        pass


def _no_keychain(login: _Login) -> bool:
    return any(_NOT_SAVED_RE.search(line) or _PLAINTEXT_PROMPT_RE.search(line)
               for line in login.tail)


def _settings_path() -> str:
    return os.path.join(copilot_health.config_dir(), "settings.json")


def allow_plaintext() -> None:
    """Set the CLI's own `storeTokenPlaintext` setting, keeping every other one.
    Raises LoginError when the file is there but is not ours to rewrite."""
    path = _settings_path()
    settings: dict = {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
        if text.strip():
            loaded = json.loads(text)
            if not isinstance(loaded, dict):
                raise ValueError("not an object")
            settings = loaded
    except FileNotFoundError:
        pass
    except (OSError, ValueError) as exc:
        raise LoginError(
            f"could not read {path} to allow a sign-in kept in a file: {exc}") from exc
    if settings.get(PLAINTEXT_SETTING) is True:
        return
    settings[PLAINTEXT_SETTING] = True
    tmp = path + ".tmp"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(settings, f, indent=2)
            f.write("\n")
        _platform.replace(tmp, path)
    except OSError as exc:
        raise LoginError(f"could not write {path}: {exc}") from exc


def _stop(login: _Login, force: bool) -> None:
    """On Windows both spellings are the tree kill: there `terminate()` IS
    `kill()` (TerminateProcess) and reaches cmd.exe alone, leaving the CLI
    holding its loopback port and the pipe `_drain` waits on for EOF — a
    cancel that never settles (copilot_health.kill_tree)."""
    try:
        if _platform.IS_WINDOWS or force:
            copilot_health.kill_tree(login.proc)
        else:
            login.proc.terminate()
    except OSError:
        pass


def _expire(login: _Login) -> None:
    login.timed_out = True
    _stop(login, force=True)


def _run(login: _Login) -> None:
    """Drain, reap, settle. A timer, not a deadline in the read loop — the
    child is silent for as long as the human is in the browser."""
    try:
        watchdog = threading.Timer(LOGIN_TIMEOUT_S, _expire, args=(login,))
        watchdog.daemon = True
        watchdog.start()
        try:
            _drain(login)
            code = login.proc.wait(REAP_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            _stop(login, force=True)
            code = -1
        except OSError:
            code = -1
        finally:
            watchdog.cancel()
            # The PIPE start() opened for the device flow; nothing writes it.
            try:
                if login.proc.stdin is not None:
                    login.proc.stdin.close()
            except (OSError, ValueError):
                pass

        if login.timed_out:
            login.error = (f"the sign-in was not finished within "
                           f"{int(LOGIN_TIMEOUT_S) // 60} minutes and was stopped")
        elif login.canceled:
            login.error = None
        elif _no_keychain(login) and (code != 0 or not login.plaintext):
            # Whatever the exit code: the CLI has said the token went nowhere.
            login.needs = "plaintext"
            login.error = NO_KEYCHAIN_ERROR
        elif code != 0:
            login.error = _failure(login, code)
        else:
            # THE RE-PROBE, server-side and before `settled` — the same
            # argument claude_login._run makes. A clean exit is not success;
            # the ACP probe the refresh runs is.
            try:
                copilot_health.summary_refreshed()
            except Exception:  # noqa: BLE001 - a failed probe is not a failed login
                logger.warning("the Copilot sign-in finished but the re-probe failed")
    finally:
        login.settled.set()


def _record(login: Optional[_Login]) -> dict:
    """The record as the endpoint answers it. `signed_in` is absent on
    purpose — that fact belongs to the health snapshot alone."""
    if login is None:
        return {"in_flight": False, "started_at": None, "error": None,
                "detail": None, "needs": None}
    return {"in_flight": login.alive(), "started_at": login.started_at,
            "error": login.error, "detail": login.detail, "needs": login.needs}


def status() -> dict:
    with _LOCK:
        return _record(_active)


def _child_env() -> dict:
    """copilot_health's child env MINUS every token variable — see the module
    docstring: a token in the env makes `copilot login` skip the browser."""
    env = copilot_health._child_env()
    for name in copilot_health.TOKEN_ENV:
        env.pop(name, None)
    return env


def start(plaintext: bool = False) -> dict:
    """Open a browser sign-in, and return the opening record. Refuses rather
    than queues: two sign-ins means two loopback listeners racing.

    `plaintext` is the person's yes to keeping the token in a plain file on a
    machine with no keychain (module docstring)."""
    path, _source = copilot_health.resolve()
    if not path or not copilot_health.executable(path):
        raise LoginError("there is no Copilot CLI on this machine to sign in to")
    if plaintext and _live() is None:
        allow_plaintext()

    cmd = [path, "login"]

    global _active
    with _LOCK:
        if _active is not None and _active.alive():
            raise LoginError(
                "a Copilot sign-in is already waiting in your browser")
        try:
            proc = subprocess.Popen(
                _platform.cli_argv(cmd),
                # A PIPE, NOT DEVNULL: the device-flow fallback may wait on
                # stdin, and closing it buys nothing on the browser path.
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                env=_child_env(),
                **SUBPROCESS_KWARGS,
            )
        except (OSError, ValueError) as exc:
            raise LoginError(f"could not start the sign-in: {exc}") from exc
        login = _Login(proc=proc, started_at=time.time(), plaintext=plaintext,
                       tail=collections.deque(maxlen=_OUTPUT_TAIL_LINES))
        _active = login
        opening = _record(login)

    threading.Thread(target=_run, args=(login,), daemon=True).start()
    return opening


def cancel() -> dict:
    """End a sign-in the user gave up on. Idempotent; `terminate` so the
    child closes its loopback socket itself."""
    login = _live()
    if login is None:
        return {**status(), "canceled": False}
    login.canceled = True
    _stop(login, force=False)
    if not login.settled.wait(CANCEL_GRACE_S):
        logger.warning("the Copilot sign-in child did not stop when asked")
    return {**_record(login), "canceled": True}


def reset() -> None:
    """Drop the record. For tests — production has `cancel`."""
    global _active
    with _LOCK:
        _active = None
