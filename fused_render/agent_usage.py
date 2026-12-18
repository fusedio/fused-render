"""Every switched-on harness's plan limits, for the status bar's Tokens chip.

One entry per harness that is switched on (agent_backends.registry) AND has
limits to show — Claude (claude_usage.py), Copilot and Codex below. A harness
that cannot say anything (Gemini, Cursor, OpenCode: none of them expose plan
windows; an API key has no plan) gets no entry rather than a dead tab, and a
switched-off harness is never read at all.

Each limit carries `window`: "short" (a few hours — the chip's top line) or
"long" (a week or a month — the chip's dot). The chip and popup read nothing
harness-specific beyond that.

EVERY READ IS HELD (`_Held`): five minutes for all askers, a forced read at
most once a minute, a failure backs off before asking again and hands back the
last good numbers marked stale. Claude's endpoint throttles hard; the others
are held the same way so no harness is asked more than the chip needs.

TOKENS ARE NEVER RETURNED, LOGGED OR WRITTEN: each is read for the one request
and only a hash of it keys the hold.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime
from typing import Any, Callable, Optional

from fused_render import claude_usage

logger = logging.getLogger(__name__)

HOLD_S = claude_usage.CACHE_TTL_S
FORCE_FLOOR_S = claude_usage.FORCE_FLOOR_S
FAIL_BACKOFF_S = claude_usage.FAIL_BACKOFF_S
_TIMEOUT_S = 15.0


def _epoch(v: Any) -> Optional[float]:
    if isinstance(v, (int, float)) and v > 0:
        return v / 1000.0 if v > 1e12 else float(v)
    if isinstance(v, str) and v:
        try:
            return datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def _get_json(url: str, headers: dict) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": "fused-render", **headers})
    with urllib.request.urlopen(req, timeout=_TIMEOUT_S) as r:
        data = json.loads(r.read().decode("utf-8"))
    return data if isinstance(data, dict) else {}


class _Held:
    """One harness's read, held per credential. `credential()` returns an
    opaque credential (a token, or a tuple read from ONE snapshot of its
    file) or None (no sign-in to read); `fetch(credential)` returns the
    `{limits, account?}` part, or raises."""

    def __init__(self, credential: Callable[[], Any],
                 fetch: Callable[[Any], dict]):
        self.credential = credential
        self.fetch = fetch
        self.lock = threading.Lock()
        self.cache: dict[str, dict] = {}
        self.backoff: dict[str, tuple] = {}
        self.cred: tuple = (0.0, None)
        #: credential hashes the endpoint refused (401/403): never asked again
        #: until the credential changes.
        self.refused: set = set()

    def _token(self, now: float, force: bool) -> Any:
        at, token = self.cred
        if now - at < HOLD_S and not (force and now - at >= FORCE_FLOOR_S):
            return token
        token = self.credential()
        self.cred = (now, token)
        return token

    def read(self, force: bool = False) -> Optional[dict]:
        now = time.time()
        token = self._token(now, force)
        if not token:
            return None
        key = hashlib.sha256(repr(token).encode()).hexdigest()[:16]
        with self.lock:
            if key in self.refused:
                return None
            held = self.cache.get(key)
            if held:
                age = now - held["at"]
                if age < FORCE_FLOOR_S or (not force and age < HOLD_S):
                    return {**held["payload"], "now": now}
            until, why = self.backoff.get(key, (0.0, ""))
            if until > now:
                return self._stale(key, why, now)
            error = None
            try:
                part = self.fetch(token)
            except urllib.error.HTTPError as e:
                if e.code in (401, 403):
                    # A credential this endpoint will not read: remember it, so
                    # each popup open does not ask again with it.
                    self.refused.add(key)
                    return None
                error = ("Usage service busy" if e.code == 429
                         else f"Couldn't reach the service (HTTP {e.code})")
            except (OSError, ValueError, TypeError, AttributeError, KeyError) as e:
                logger.info("usage read failed: %s", type(e).__name__)
                error = "Couldn't reach the service"
            if error:
                self.backoff[key] = (now + FAIL_BACKOFF_S, error)
                return self._stale(key, error, now)
            self.backoff.pop(key, None)
            payload = {"state": "ok", "limits": part.get("limits") or [],
                       "spend": None, "account": part.get("account"),
                       "fetched_at": now, "stale": False, "error": None}
            self.cache[key] = {"at": now, "payload": payload}
            return {**payload, "now": now}

    def _stale(self, key: str, error: str, now: float) -> dict:
        held = self.cache.get(key)
        if held:
            return {**held["payload"], "stale": True, "error": error, "now": now}
        return {"state": "error", "error": error, "limits": [], "spend": None,
                "account": None, "fetched_at": None, "now": now}


# --- Copilot ---------------------------------------------------------------------
#
# GitHub's own Copilot entitlement endpoint (what the editors read for "x of y
# premium requests left"), with the token Copilot itself would use: the env
# names it honours, else `gh auth token` (copilot_health.gh_token).

COPILOT_URL = "https://api.github.com/copilot_internal/user"

#: snapshot key -> the popup's heading. Monthly allowances, so all "long".
_COPILOT_QUOTAS = (
    ("premium_interactions", "Premium requests"),
    ("chat", "Chat messages"),
    ("completions", "Code completions"),
)


def _copilot_credential() -> Optional[str]:
    from fused_render import copilot_health
    for name in copilot_health.TOKEN_ENV:
        v = (os.environ.get(name) or "").strip()
        if v:
            return v
    return copilot_health.gh_token()


def copilot_limits(data: dict) -> dict:
    snaps = data.get("quota_snapshots") or {}
    reset_all = _epoch(data.get("quota_reset_date_utc") or data.get("quota_reset_date"))
    limits = []
    for key, label in _COPILOT_QUOTAS:
        q = snaps.get(key) if isinstance(snaps, dict) else None
        if not isinstance(q, dict) or q.get("unlimited"):
            continue
        ent = q.get("entitlement")
        rem = q.get("percent_remaining")
        if not isinstance(ent, (int, float)) or ent <= 0 or not isinstance(rem, (int, float)):
            continue
        limits.append({
            "key": key, "label": label, "window": "long",
            "percent": max(0.0, 100.0 - float(rem)),
            "resets_at": _epoch(q.get("quota_reset_at")) or reset_all,
            "severity": "normal",
        })
    login = data.get("login")
    account = {"name": login, "email": None, "org": None} if isinstance(login, str) and login else None
    return {"limits": limits, "account": account}


def _copilot_fetch(token: str) -> dict:
    return copilot_limits(_get_json(COPILOT_URL, {
        "Authorization": f"token {token}", "Accept": "application/json"}))


# --- Codex -----------------------------------------------------------------------
#
# A ChatGPT sign-in's rate-limit windows, as the Codex CLI's own status reads
# them: `auth.json` in CODEX_HOME for the token, ChatGPT's usage endpoint for
# the windows (`primary_window` a few hours, `secondary_window` a week). An
# API-key login has no plan and reads as nothing. Parsed defensively: any
# shape it does not recognise yields no limits, so no tab.

CODEX_URL = "https://chatgpt.com/backend-api/wham/usage"


def _codex_auth() -> Optional[dict]:
    from fused_render import codex_health
    try:
        with open(os.path.join(codex_health.config_dir(), "auth.json"), encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    tokens = data.get("tokens") if isinstance(data, dict) else None
    if not isinstance(tokens, dict) or not isinstance(tokens.get("access_token"), str):
        return None
    return tokens


def _codex_credential() -> Optional[tuple]:
    """(access token, account id) from ONE read of auth.json, so a request
    never pairs one login's token with another's account."""
    tokens = _codex_auth()
    if not tokens:
        return None
    account = tokens.get("account_id")
    return tokens["access_token"], account if isinstance(account, str) else None


def codex_limits(data: dict, now: Optional[float] = None) -> dict:
    now = time.time() if now is None else now
    rl = data.get("rate_limit") or data.get("rate_limits") or {}
    limits = []
    for name in ("primary_window", "secondary_window", "primary", "secondary"):
        w = rl.get(name) if isinstance(rl, dict) else None
        if not isinstance(w, dict) or not isinstance(w.get("used_percent"), (int, float)):
            continue
        secs = w.get("limit_window_seconds")
        if not isinstance(secs, (int, float)) and isinstance(w.get("window_minutes"), (int, float)):
            secs = w["window_minutes"] * 60
        short = isinstance(secs, (int, float)) and secs <= 24 * 3600
        reset = _epoch(w.get("reset_at") or w.get("resets_at"))
        if reset is None and isinstance(w.get("reset_after_seconds"), (int, float)):
            reset = now + w["reset_after_seconds"]
        limits.append({
            "key": "session" if short else "weekly_all",
            "label": "Current session" if short else "Current week",
            "window": "short" if short else "long",
            "percent": max(0.0, float(w["used_percent"])),
            "resets_at": reset, "severity": "normal",
        })
    return {"limits": limits, "account": None}


def _codex_fetch(cred: tuple) -> dict:
    token, account = cred
    headers = {"Authorization": f"Bearer {token}"}
    if account:
        headers["ChatGPT-Account-Id"] = account
    return codex_limits(_get_json(CODEX_URL, headers))


_READERS: dict[str, _Held] = {
    "copilot": _Held(_copilot_credential, _copilot_fetch),
    "codex": _Held(_codex_credential, _codex_fetch),
}


def _claude(force: bool) -> Optional[dict]:
    r = claude_usage.usage(force)
    return None if r.get("state") == "signed_out" else r


def usage(force: bool = False, harness: Optional[str] = None) -> dict:
    """`{"harnesses": [{id, label, state, limits, …}], "default": id}`.

    `force` re-reads past the hold (never past a backoff) — only the harness
    named by `harness` when one is, so the popup's Refresh on one tab does not
    spend the others' reads."""
    from fused_render.agent_backends import registry
    out = []
    for bid in registry.enabled_ids():
        forced = force and (harness is None or harness == bid)
        try:
            if bid == "claude":
                r = _claude(forced)
            elif bid in _READERS:
                r = _READERS[bid].read(forced)
            else:
                continue
        except Exception:  # noqa: BLE001 — one harness never sinks the rest
            logger.exception("usage read for %s failed", bid)
            continue
        if r is None or (r.get("state") == "ok" and not r.get("limits")):
            continue
        out.append({"id": bid, "label": registry.BACKENDS[bid].label, **r})
    return {"harnesses": out, "default": registry.default_id(), "now": time.time()}
