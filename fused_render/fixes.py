"""The `fix` an error can carry: which screen in the app fixes its cause.

An error the app can fix itself — git missing, an agent CLI not installed or
signed out, the Fused account signed out, a broken template registry — names
the fix on its payload as ``"fix": "<id>"``, set at the raise site, where the
cause is KNOWN. The frontend (``frontend/src/platform/lib/fixes.ts``) turns the
id into one button beside the error that opens the screen that already fixes
it (the onboarding Tools step, a Preferences row, System Settings). The page
runtime's runPython overlay reads the same field.

Set at the raise site, never guessed from the error's text afterwards: SPEC §42
TR-2a records how a text match misfires (an ENOENT about a disk path read as
"Claude is missing"). Codes that predate this field (`owned`,
`not_logged_in`, `signed_out`, …) are mapped onto these ids in fixes.ts, so
those sites need no change here.

KEEP IN SYNC BY HAND with ``FIX_TARGETS`` in fixes.ts.
"""

from __future__ import annotations

#: macOS has no real git until Apple's Command Line Tools are installed.
GIT = "git"
#: gh missing or signed out (a private repo, a push).
GITHUB = "github"
#: The Fused account is signed out or its token expired.
FUSED_LOGIN = "fused-login"
#: A Hugging Face repo is gated or private and no token is saved.
HF_LOGIN = "hf-login"
#: macOS refused a read for want of Full Disk Access.
FDA = "fda"
#: The user's template registry will not parse.
REGISTRY = "registry"
#: A canvas screenshot needs macOS Screen Recording.
SCREEN_RECORDING = "screen-recording"
#: This app is too old for what was asked of it.
UPDATE = "update"


def agent_install(backend: str) -> str:
    """An agent CLI (claude, codex, …) is not installed or not found."""
    return f"agent-install:{backend or 'claude'}"


def agent_login(backend: str) -> str:
    """An agent CLI is installed but signed out."""
    return f"agent-login:{backend or 'claude'}"


def connect(key: str) -> str:
    """A connector (Notion, Slack, …) is disconnected or its token expired."""
    return f"connect:{key}"


def engine(capability: str) -> str:
    """A local model belongs to an inference engine other than the selected one."""
    return f"engine:{capability}"


def run_error_fix(error: dict | None) -> str | None:
    """The fix a failed runPython names, read off its `{type, message}`.

    By TYPE first, then the one errno a type cannot tell apart: a
    `PermissionError` whose message is EPERM ("Operation not permitted") on
    macOS is TCC refusing the read — Full Disk Access fixes it. EACCES
    ("Permission denied") is ordinary file permissions, which it does not, so
    it gets no button."""
    import sys

    err = error or {}
    if err.get("fix"):
        return str(err["fix"])
    if err.get("type") == "PermissionError" and sys.platform == "darwin" \
            and "Operation not permitted" in str(err.get("message") or ""):
        return FDA
    return None


def annotate_run_error(result: dict) -> None:
    """Put `fix` on a failed run's `error` (the runPython overlay's button),
    and tell the Full Disk Access warning about a TCC refusal the script hit —
    `fda.note_denied` otherwise hears only about the shell's own fs routes, so
    a script that failed on a protected folder left the strip silent."""
    if not isinstance(result, dict) or result.get("ok"):
        return
    err = result.get("error")
    if not isinstance(err, dict):
        return
    fix = run_error_fix(err)
    if not fix:
        return
    err["fix"] = fix
    if fix == FDA:
        from fused_render.shell import fda

        fda.note_denied(PermissionError(str(err.get("message") or "")))
