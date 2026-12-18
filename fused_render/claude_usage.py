"""How much of the Claude plan is left — the status bar's Usage chip.

THE SAME NUMBERS CLAUDE CODE'S `/usage` SHOWS, read from the endpoint it reads
(`/api/oauth/usage`) with the account's own Claude Code sign-in. The chat
already hears a `rate_limit_event` after every reply (agent.py `_quota_info`),
but only while a chat is running and only for the window that reply touched;
this answers when nothing is running, for every window at once (the session,
the week, each model's weekly allowance) and the paid extra usage.

ONE READ PER FIVE MINUTES AT MOST, per account: the endpoint rate-limits hard
(about twenty reads in five minutes earned a 429 that lasted over fifteen,
2026-12-11), and every open page's chip asks. Akshil: "don't check multiple
times, it will throttle you". A refused or failed
read hands back the last good answer marked `stale`, so the popup keeps its
numbers and says how old they are instead of going blank.

THE TOKEN IS NEVER RETURNED, LOGGED OR WRITTEN: it is read from where Claude
Code keeps it (the env token, the macOS Keychain item, or `.credentials.json`
in the config dir) for the one request, and only a hash of it keys the cache.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime
from typing import Any, Optional

from fused_render.claude_health import config_dir

logger = logging.getLogger(__name__)

URL = "https://api.anthropic.com/api/oauth/usage"
#: How long one answer serves every asker.
CACHE_TTL_S = 300.0
#: The shortest gap a forced refresh (the popup's Refresh) may still ask again.
FORCE_FLOOR_S = 60.0
_TIMEOUT_S = 15.0

#: Guards the dicts below; never held across a network read or a spawn.
_lock = threading.Lock()
#: One read of the endpoint at a time; a second asker waits for its answer.
_fetch_lock = threading.Lock()
#: How long a failed read keeps us from asking again (a 429 says its own).
FAIL_BACKOFF_S = 60.0
#: How long "no sign-in" is believed before the Keychain is asked again.
SIGNED_OUT_TTL_S = 15.0
#: How long a token that read fine is kept through later failed reads.
KEEP_LAST_TOKEN_S = 600.0
#: token hash -> {"at": read started, "done": read answered, "payload": dict}
_cache: dict[str, dict] = {}
#: token hash -> (epoch s before which we do not ask again, the reason why), so
#: a read inside the backoff says the failure that caused it, not a guess.
_backoff: dict[str, tuple] = {}
#: token hashes the endpoint refused with 403: a valid sign-in with no plan
#: to read (e.g. a `claude setup-token` credential, which lacks the profile
#: scope). Treated as no plan until the token changes.
_no_plan: set = set()
#: The last credential read as (epoch s, (token, expiry), epoch s of the last
#: read that found a token), reused for `CACHE_TTL_S`: every chip read would
#: otherwise spawn `security` before even looking at the cache. Replaced whole,
#: so no reader sees half of it.
_cred: tuple = (0.0, (None, None), 0.0)
#: Who `_cred`'s token belongs to, read in the same breath as it (and kept
#: with it on a missed re-read), so the popup never names a new login above
#: the previous login's limits.
_acct: Optional[dict] = None


# --- the sign-in ---------------------------------------------------------------

def _keychain_services() -> list[str]:
    """The Keychain item Claude Code uses. With CLAUDE_CONFIG_DIR set it
    suffixes the name with a hash of that dir, so a second config dir keeps its
    own login — and ONLY that one is read then: falling back to the plain item
    would show the default account's limits beside the custom dir's name."""
    custom = os.environ.get("CLAUDE_CONFIG_DIR")
    if custom:
        suffix = hashlib.sha256(custom.encode()).hexdigest()[:8]
        return [f"Claude Code-credentials-{suffix}"]
    return ["Claude Code-credentials"]


def _oauth_from(raw: str) -> Optional[dict]:
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    oauth = data.get("claudeAiOauth") if isinstance(data, dict) else None
    if isinstance(oauth, dict) and isinstance(oauth.get("accessToken"), str):
        return oauth
    return None


def _credential() -> tuple[Optional[str], Optional[float]]:
    """(access token, expiry epoch s or None), or (None, None) when there is no
    claude.ai sign-in to read — an API-key setup has no plan to measure."""
    env = (os.environ.get("CLAUDE_CODE_OAUTH_TOKEN") or "").strip()
    if env:
        return env, None
    if sys.platform == "darwin":
        for service in _keychain_services():
            try:
                # close_fds=False: posix_spawn, not fork()+exec. A fork of
                # this server once native libs are loaded can die before exec
                # (rc -11, seen here 2026-12-11) — the discipline every other
                # spawn in the codebase follows (_env_install_worker.py).
                res = subprocess.run(
                    ["/usr/bin/security", "find-generic-password", "-s", service, "-w"],
                    capture_output=True, text=True, encoding="utf-8", errors="replace",
                    timeout=10, close_fds=False,
                )
            except (OSError, subprocess.SubprocessError) as e:
                logger.warning("keychain read failed: %s", type(e).__name__)
                continue
            raw = res.stdout.strip()
            if res.returncode != 0:
                logger.warning("keychain read rc=%s: %s", res.returncode, res.stderr.strip()[:200])
            oauth = _oauth_from(raw) if raw else None
            if oauth:
                return oauth["accessToken"], _expiry(oauth)
    try:
        with open(os.path.join(config_dir(), ".credentials.json")) as f:
            oauth = _oauth_from(f.read())
    except OSError:
        oauth = None
    if oauth:
        return oauth["accessToken"], _expiry(oauth)
    return None, None


def _expiry(oauth: dict) -> Optional[float]:
    v = oauth.get("expiresAt")
    if isinstance(v, (int, float)) and v > 0:
        return v / 1000.0 if v > 1e12 else float(v)
    return None


def account_path() -> str:
    """Claude Code's `.claude.json` — `~/.claude.json`, or inside
    CLAUDE_CONFIG_DIR. Several MB on a busy machine: `auto_retry` stats it
    and parses it again only when it moved (D1717)."""
    custom = os.environ.get("CLAUDE_CONFIG_DIR")
    return (os.path.join(custom, ".claude.json") if custom
            else os.path.expanduser("~/.claude.json"))


def no_plan_token() -> bool:
    """Is the held sign-in one the usage endpoint refused with 403 — signed
    in, with no plan to read (`_no_plan`)? Off what is held: no read."""
    token = _cred[1][0]
    return bool(token) and hashlib.sha256(
        token.encode()).hexdigest()[:16] in _no_plan


def _account() -> Optional[dict]:
    """Who is signed in — name and email — off Claude Code's own
    `oauthAccount` record (`account_path`). A file read, never a request: the
    profile endpoint throttles like the usage one."""
    try:
        with open(account_path()) as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    return account_from(data)


def account_from(data: Any) -> Optional[dict]:
    """`_account` off an already-parsed `.claude.json`."""
    acct = (data.get("oauthAccount") if isinstance(data, dict) else None) or {}
    if not isinstance(acct, dict):
        return None

    def _s(key: str) -> Optional[str]:
        v = acct.get(key)
        return v.strip() if isinstance(v, str) and v.strip() else None

    name = _s("fullName") or _s("displayName")
    email = _s("emailAddress")
    if not (name or email):
        return None
    return {"name": name, "email": email, "org": _s("organizationName")}


# --- the answer, in the chip's words ----------------------------------------------

def _epoch(iso: Any) -> Optional[float]:
    if not isinstance(iso, str) or not iso:
        return None
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _label(kind: str, model: Optional[str]) -> str:
    """Claude Code's own `/usage` headings, so the popup reads like the CLI."""
    if kind == "session":
        return "Current session"
    if kind == "weekly_all":
        return "Current week (all models)"
    if kind == "weekly_scoped" and model:
        return f"Current week ({model})"
    words = kind.replace("_", " ").strip().capitalize() or "Limit"
    return f"{words} ({model})" if model else words


def normalize(data: dict) -> dict:
    """The endpoint's answer as the chip reads it:

        {"limits": [{"key", "label", "percent", "resets_at", "severity"}],
         "spend": {"used", "limit", "currency"} | None}

    `limits` is the endpoint's own list when it sends one (it names every
    window, per-model allowances included); an older answer with only the
    `five_hour` / `seven_day` objects is read from those instead.
    """
    limits: list[dict] = []
    for lim in data.get("limits") or []:
        if not isinstance(lim, dict):
            continue
        kind = str(lim.get("kind") or "")
        scope = lim.get("scope") or {}
        model = ((scope.get("model") or {}) if isinstance(scope, dict) else {}).get("display_name")
        pct = lim.get("percent")
        if not isinstance(pct, (int, float)):
            continue
        limits.append({
            "key": f"{kind}:{model}" if model else kind,
            "label": _label(kind, model),
            "window": "short" if kind == "session" else "long",
            "percent": max(0.0, float(pct)),
            "resets_at": _epoch(lim.get("resets_at")),
            "severity": lim.get("severity") or "normal",
        })
    if not limits:
        for key, kind, model in (("five_hour", "session", None),
                                 ("seven_day", "weekly_all", None),
                                 ("seven_day_sonnet", "weekly_scoped", "Sonnet"),
                                 ("seven_day_opus", "weekly_scoped", "Opus")):
            win = data.get(key)
            if isinstance(win, dict) and isinstance(win.get("utilization"), (int, float)):
                limits.append({
                    "key": f"{kind}:{model}" if model else kind,
                    "label": _label(kind, model),
                    "window": "short" if kind == "session" else "long",
                    "percent": max(0.0, float(win["utilization"])),
                    "resets_at": _epoch(win.get("resets_at")),
                    "severity": "normal",
                })
    spend = None
    s = data.get("spend")
    if isinstance(s, dict) and s.get("enabled"):
        used = s.get("used") or {}
        cap = s.get("limit") or {}

        def _money(m: dict) -> Optional[float]:
            minor = m.get("amount_minor")
            if not isinstance(minor, (int, float)):
                return None
            exp = m.get("exponent")
            return minor / (10 ** (exp if isinstance(exp, int) and exp >= 0 else 2))

        u, c = _money(used), _money(cap)
        if (u or 0) > 0 or (c or 0) > 0:
            spend = {"used": u or 0.0, "limit": c or None,
                     "currency": used.get("currency") or cap.get("currency") or "USD"}
    return {"limits": limits, "spend": spend}


# --- the read -----------------------------------------------------------------------

def _fetch(token: str) -> dict:
    req = urllib.request.Request(URL, headers={
        "Authorization": f"Bearer {token}",
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "fused-render",
    })
    with urllib.request.urlopen(req, timeout=_TIMEOUT_S) as r:
        return json.loads(r.read().decode("utf-8"))


def _stale(key: str, error: str, now: float) -> dict:
    held = _cache.get(key)
    if held:
        return {**held["payload"], "stale": True, "error": error, "now": now}
    return {"state": "error", "error": error, "limits": [], "spend": None,
            "fetched_at": None, "now": now}


def _held(key: str, now: float, force: bool) -> Optional[dict]:
    """The held answer when it may still serve, else None. Under `_lock`."""
    held = _cache.get(key)
    if not held:
        return None
    age = now - held["at"]
    if age < FORCE_FLOOR_S or (not force and age < CACHE_TTL_S):
        return {**held["payload"], "now": now}
    return None


def _token(now: float, force: bool) -> tuple:
    global _cred, _acct
    at, value, good_at = _cred
    ttl = CACHE_TTL_S if value[0] else SIGNED_OUT_TTL_S
    # A held token already past its expiry is re-read every time: Claude Code
    # renews it in place, and the renewed one should be used at once.
    expired = bool(value[1] and value[1] < now)
    if not expired and now - at < ttl and not (force and now - at >= FORCE_FLOOR_S):
        return value
    fresh = _credential()
    fresh_acct = _account() if fresh[0] else None
    if not fresh[0] and value[0] and now - good_at < KEEP_LAST_TOKEN_S:
        # A miss right after a hit is a failed spawn or Claude Code rewriting
        # its Keychain item on a token renewal, not a sign-out: keep the last
        # token and look again soon rather than hiding the chip.
        _cred = (now - CACHE_TTL_S + SIGNED_OUT_TTL_S, value, good_at)
        return value
    _cred = (now, fresh, now if fresh[0] else good_at)
    _acct = fresh_acct
    return fresh


def usage(force: bool = False) -> dict:
    """The chip's payload. `state` is one of:

    - "ok": `limits` (and maybe `spend`) as of `fetched_at`; `stale` true when
      the newest read failed and these are the last good numbers (`error` says
      why);
    - "signed_out": no claude.ai sign-in to read (an API key has no plan);
    - "error": the read failed and nothing is held yet.
    """
    now = time.time()
    token, expires = _token(now, force)
    if token and hashlib.sha256(token.encode()).hexdigest()[:16] in _no_plan:
        token = None
    if not token:
        return {"state": "signed_out", "limits": [], "spend": None,
                "fetched_at": None, "now": now}
    return {**_usage(token, expires, now, force), "account": _acct}


def _usage(token: str, expires: Optional[float], now: float, force: bool) -> dict:
    key = hashlib.sha256(token.encode()).hexdigest()[:16]
    with _lock:
        hit = _held(key, now, force)
        if hit:
            return hit
        until, why = _backoff.get(key, (0.0, ""))
        if until > now:
            return _stale(key, why, now)
    if expires and expires < now:
        # Claude Code renews it on its next request; asking with it now is a
        # guaranteed 401.
        return _stale(key, "Sign-in renewing", now)
    with _fetch_lock:
        # Whoever held the fetch lock may have just answered for us.
        with _lock:
            later = time.time()
            hit = _held(key, later, force=False)
            if hit and _cache[key]["done"] >= now:
                return hit
            # …or failed for us: a backoff set while we waited holds us too.
            until, why = _backoff.get(key, (0.0, ""))
            if until > later:
                return _stale(key, why, later)
            if key in _no_plan:
                return {"state": "signed_out", "limits": [], "spend": None,
                        "fetched_at": None, "now": later}
        error, wait = None, FAIL_BACKOFF_S
        try:
            data = _fetch(token)
            payload = {"state": "ok", **normalize(data if isinstance(data, dict) else {}),
                       "fetched_at": now, "stale": False, "error": None}
        except urllib.error.HTTPError as e:
            if e.code == 429:
                retry = e.headers.get("Retry-After") if e.headers else None
                # "Retry-After: 0" is what it sends while still refusing
                # (seen 2026-12-11), so no real number means five minutes.
                secs = float(retry) if retry and retry.isdigit() else 0.0
                wait = min(max(secs, 60.0), 3600.0) if secs > 0 else 300.0
                error = "Usage service busy"
            elif e.code == 403:
                with _lock:
                    _no_plan.add(key)
                return {"state": "signed_out", "limits": [], "spend": None,
                        "fetched_at": None, "now": now}
            elif e.code == 401:
                error = "Sign-in renewing"
            else:
                logger.info("usage read failed: HTTP %s", e.code)
                error = f"Couldn't reach Claude (HTTP {e.code})"
        except (OSError, ValueError, TypeError, AttributeError) as e:
            logger.info("usage read failed: %s", type(e).__name__)
            error = "Couldn't reach Claude"
        with _lock:
            if error:
                _backoff[key] = (now + wait, error)
                return _stale(key, error, now)
            _backoff.pop(key, None)
            # `done` is when the answer landed: a waiter that started during
            # the read takes it instead of asking again.
            _cache[key] = {"at": now, "done": time.time(), "payload": payload}
            return {**payload, "now": now}
