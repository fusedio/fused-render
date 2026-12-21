"""Domain files and the chats on web tabs (D1742, SPEC BT-16).

A browser profile is a folder (`browser_profiles`, D1741 / BT-15); every web
SITE that profile has loaded is one JSON file in it, `<site key>.fusedsite`:
the site's last page, its visits, and the chats started on it with the pages
their tab went through (the chat's TRAIL). The file is an app record the
person can see and open, never a page — its strings come from web pages and
are data: cleaned and capped here before they are saved, never markup.

The chat side lives in one private store beside the other per-session stores
(`tasks_store.STATE_DIR/web.json`): which profile a chat's tab is in, its
ORIGIN domain file, and the last page it was on, so the Tasks row can name
the site and reopening the chat can open its tab on the last page.

WHAT IS STORED, never what is navigated:
- A site file's `title` is the SITE's name: the title of a visit to its front
  page (path `/`, no query), else the site key. A deeper page never sets it.
  `title_root` says which: true = `title` came from the front page; false =
  it is the site key. A file written before the marker existed is repaired
  on read (so on its next write): its title is kept only when a front-page
  visit in `visits` carries that same title, else it becomes the site key.
- SIGN-IN PAGES ARE PASS-THROUGH (`is_signin`: a short list of hosts that
  exist only to sign in, `SIGNIN_HOSTS`). Such a page never settles a chat's
  provisional origin, never joins a chat's trail and never becomes its last
  page; its own site file is still written, and the browser history keeps it
  (the true record) while the address-bar suggestions leave it out
  (`browser_history.get_history`).
- SEARCH RESULTS ARE STORED TRIMMED (`trim_search`): a results page keeps
  only the parameters that make the query, so one query met twice is one
  visit with a count. Applied by `clean_url`, so every stored address —
  visits, `last_url`, a chat's `origin_url` / `last_url` / `trail`, and the
  browser history (`browser_history.clean_url`) — goes through it.

Everything here is pure file work on paths it is handed; the profile registry
(which folder is which profile) is `browser_profiles`.
"""
from __future__ import annotations

import hashlib
import ipaddress
import json
import logging
import os
import re
import tempfile
import threading
import time
import unicodedata
from urllib.parse import unquote_plus, urlsplit, urlunsplit

from fused_render import tasks_store

logger = logging.getLogger(__name__)

EXT = ".fusedsite"
WEB_FILE = "web.json"
SEARCH_SITE = "google.com"

MAX_URL = 2048
MAX_TITLE = 300
MAX_VISITS = 200
MAX_TRAIL = 100
MAX_CHATS = 50
MAX_CHAT_SITES = 12
MAX_WEB_RECORDS = 5000
#: A domain file bigger than this is not read (a listing never fails on it).
MAX_FILE_BYTES = 4 * 1024 * 1024
RECENT_S = 30 * 24 * 3600

_KEY_RE = re.compile(r"^[a-z0-9._-]{1,200}$")
_GOOGLE_RE = re.compile(r"^google\.[a-z]{2,3}(\.[a-z]{2})?$")
#: Hosts that exist only to sign in (never a path on a real site): a page on
#: one is pass-through for a chat (module docstring).
SIGNIN_HOSTS = frozenset({
    "accounts.google.com",
    "accounts.youtube.com",
    "login.microsoftonline.com",
    "login.live.com",
    "appleid.apple.com",
    "idmsa.apple.com",
    "login.yahoo.com",
})
_BIDI = {0x061C, 0x200E, 0x200F, *range(0x202A, 0x202F), *range(0x2066, 0x206A)}

# Every domain-file write in this process: a visit is a read-modify-write of
# one or two small files, and two tabs settling at once must not lose one.
_LOCK = threading.RLock()
# Bumped on every domain-file write or removal here: the per-profile history
# index (`browser_profile_history`, D1743) is stamped with it, so it is never
# stale after a write that went through this module.
_WRITES = 0
#: A visit that is not typed counts once per this long (D1740's rule, kept
#: for the domain files, D1743): a reload or a back/forward hop only moves
#: `last`.
THROTTLE_S = 30 * 60


def write_count() -> int:
    return _WRITES


def _wrote() -> None:
    global _WRITES
    _WRITES += 1


# ---- strings from web pages -------------------------------------------------


def clean_text(value, cap: int) -> str:
    """A page's string as data: control characters and bidi overrides out
    (they reorder or hide what a label shows), runs of whitespace collapsed,
    cut at `cap`."""
    if not isinstance(value, str):
        return ""
    out = []
    for ch in value:
        code = ord(ch)
        if code in _BIDI:
            continue
        cat = unicodedata.category(ch)
        if cat in ("Cc", "Zl", "Zp"):
            if ch in "\t\n\r" or cat != "Cc":
                out.append(" ")
            continue
        out.append(ch)
    return re.sub(r" {2,}", " ", "".join(out)).strip()[:cap]


def clean_url(url) -> str:
    """An http(s) URL fit to save: cleaned, `user:pass@` dropped (never
    stored anywhere), cut at MAX_URL. "" for anything else."""
    text = clean_text(url, MAX_URL * 4).replace(" ", "%20")
    try:
        parts = urlsplit(text)
    except ValueError:
        return ""
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        return ""
    netloc = parts.netloc.rsplit("@", 1)[-1]
    out = urlunsplit((parts.scheme.lower(), netloc, parts.path, parts.query,
                      parts.fragment))
    return trim_search(out)[:MAX_URL]


# ---- the site key -------------------------------------------------------------


def _hashed(host: str) -> str:
    return "site-" + hashlib.sha1(host.encode("utf-8")).hexdigest()[:10]


def site_key(url) -> str | None:
    """THE one rule from a URL to its site (contract §1; the page never
    computes it): host lowercased, one leading `www.` off, a port that is not
    the scheme's own appended as `_<port>`, an IPv6 literal spelled
    `ipv6-<groups>`, punycode for a non-Latin name. Anything that still does
    not fit a plain file name is `site-<sha1>`. None = no site (not http(s))."""
    if not isinstance(url, str):
        return None
    try:
        parts = urlsplit(url.strip())
        scheme = parts.scheme.lower()
        host = parts.hostname
        port = parts.port
    except ValueError:
        return None
    if scheme not in ("http", "https") or not host:
        return None
    host = host.lower().rstrip(".")
    if not host:
        return None
    raw = host
    if ":" in host:
        try:
            addr = ipaddress.IPv6Address(host.split("%", 1)[0])
        except ValueError:
            return _hashed(raw)
        key = "ipv6-" + "-".join(addr.exploded.split(":"))
    else:
        try:
            host = ".".join(
                label.encode("idna").decode("ascii") if label and not label.isascii() else label
                for label in host.split("."))
        except UnicodeError:
            return _hashed(raw)
        if host.startswith("www."):
            host = host[4:]
        key = host
    if port is not None and port != (443 if scheme == "https" else 80):
        key = f"{key}_{port}"
    if not _KEY_RE.match(key) or key.startswith(".") or not key.strip("."):
        return _hashed(raw)
    return key


def _host_path(url) -> tuple[str, str]:
    """`(host, path)` of a URL: host lowercased, no trailing dot, one leading
    `www.` off; `("", "")` when it has none."""
    try:
        parts = urlsplit(url.strip()) if isinstance(url, str) else None
        host = (parts.hostname or "").lower().rstrip(".") if parts else ""
    except ValueError:
        return "", ""
    if not host:
        return "", ""
    if host.startswith("www."):
        host = host[4:]
    return host, parts.path or "/"


def is_search(url) -> bool:
    """The default search engine's pages (and the other big ones): a chat
    started there has not picked a site yet (contract §5)."""
    host, path = _host_path(url)
    if not host:
        return False
    if _GOOGLE_RE.match(host):
        return path in ("/", "/search", "/webhp", "/url")
    if host == "bing.com":
        return path == "/search"
    if host == "duckduckgo.com":
        return path == "/"
    if host == "search.yahoo.com":
        return path == "/search"
    return False


def is_signin(url) -> bool:
    """A page on a host that exists only to sign in (`SIGNIN_HOSTS`): a chat
    passes through it (module docstring)."""
    host, _ = _host_path(url)
    return host in SIGNIN_HOSTS


def _query_params(host: str, path: str) -> frozenset[str] | None:
    """The parameters that make a search results page's query, or None for
    a page that is no results page."""
    if _GOOGLE_RE.match(host) and path == "/search":
        return frozenset({"q", "tbm", "udm"})
    if host == "bing.com" and path == "/search":
        return frozenset({"q"})
    if host == "duckduckgo.com" and path == "/":
        return frozenset({"q", "ia"})
    if host == "search.yahoo.com" and path == "/search":
        return frozenset({"p"})
    return None


def trim_search(url: str) -> str:
    """A search results page's address with only the parameters that make
    its query (`_query_params`), in their order and spelling, and no
    fragment: the tracking ones (`sca_esv`, `ei`, `ved`, …) are never
    stored. Any other address comes back as given."""
    if not isinstance(url, str):
        return url
    host, path = _host_path(url)
    keep = _query_params(host, path) if host else None
    if keep is None:
        return url
    try:
        parts = urlsplit(url)
    except ValueError:
        return url
    kept = [pair for pair in parts.query.split("&")
            if pair and unquote_plus(pair.split("=", 1)[0]) in keep]
    return urlunsplit((parts.scheme, parts.netloc, parts.path, "&".join(kept), ""))


def is_root_page(url) -> bool:
    """A site's front page: path `/` (or none) and no query — the page whose
    title names the site (module docstring)."""
    try:
        parts = urlsplit(url) if isinstance(url, str) else None
    except ValueError:
        return False
    return bool(parts) and parts.path in ("", "/") and not parts.query


def is_blank(url) -> bool:
    return site_key(url) is None


# ---- one domain file ----------------------------------------------------------


def _int(value, default=0) -> int:
    try:
        return int(value) if value is not None and not isinstance(value, bool) else default
    except (TypeError, ValueError):
        return default


def _clean_trail(trail) -> list[dict]:
    out: list[dict] = []
    for step in trail if isinstance(trail, list) else []:
        if not isinstance(step, dict):
            continue
        url = clean_url(step.get("url"))
        if not url:
            continue
        item = {"url": url, "title": clean_text(step.get("title"), MAX_TITLE),
                "t": _int(step.get("t"))}
        if out and out[-1]["url"] == url:
            out[-1] = item
        else:
            out.append(item)
    return out[-MAX_TRAIL:]


def _cap_visits(visits: list[dict], now: int) -> list[dict]:
    if len(visits) > MAX_VISITS:
        def rank(v):
            return (v["last"] >= now - RECENT_S, v["count"], v["last"])
        visits = sorted(visits, key=rank, reverse=True)[:MAX_VISITS]
    return sorted(visits, key=lambda v: v["last"], reverse=True)


def _chat_at(chat: dict) -> int:
    trail = chat.get("trail") or []
    return max([chat.get("started") or 0] + [s.get("t") or 0 for s in trail])


def normalize(data, site: str, now: int | None = None) -> dict:
    """Any parsed JSON (or garbage) as a well-formed domain file for `site`,
    cleaned and capped. The `site` INSIDE a readable file wins over the name
    it was found under: a file renamed by hand still belongs to its site."""
    now = int(now if now is not None else time.time())
    data = data if isinstance(data, dict) else {}
    inner = data.get("site")
    if isinstance(inner, str) and _KEY_RE.match(inner):
        site = inner
    visits = []
    seen: dict[str, dict] = {}
    for v in data.get("visits") if isinstance(data.get("visits"), list) else []:
        if not isinstance(v, dict):
            continue
        url = clean_url(v.get("url"))
        if not url:
            continue
        item = {"url": url, "title": clean_text(v.get("title"), MAX_TITLE),
                "count": max(0, _int(v.get("count"), 1)),
                "typed": max(0, _int(v.get("typed"))),
                "last": _int(v.get("last"))}
        hit = seen.get(url)
        if hit is None:
            seen[url] = item
            visits.append(item)
            continue
        # Two stored addresses that are one now (a search page stored before
        # it was trimmed): one visit, the counts added, the newest title.
        newer = item["last"] > hit["last"]
        hit.update(count=hit["count"] + item["count"], typed=hit["typed"] + item["typed"],
                   last=max(hit["last"], item["last"]),
                   title=(item["title"] or hit["title"]) if newer else (hit["title"] or item["title"]))
    chats = {}
    raw_chats = data.get("chats") if isinstance(data.get("chats"), dict) else {}
    for sid, chat in raw_chats.items():
        if not isinstance(sid, str) or not sid or len(sid) > 200 or not isinstance(chat, dict):
            continue
        chats[sid] = {"started": _int(chat.get("started")),
                      "origin_url": clean_url(chat.get("origin_url")),
                      "last_url": clean_url(chat.get("last_url")),
                      "trail": _clean_trail(chat.get("trail"))}
    if len(chats) > MAX_CHATS:
        keep = sorted(chats, key=lambda s: _chat_at(chats[s]), reverse=True)[:MAX_CHATS]
        chats = {s: chats[s] for s in chats if s in keep}
    title = clean_text(data.get("title"), MAX_TITLE)
    root = data.get("title_root")
    if not isinstance(root, bool):
        # Written before the marker: the title stays only when a front-page
        # visit carries it (a deep page's title becomes the site key).
        root = bool(title) and any(v["title"] == title and is_root_page(v["url"])
                                   for v in visits)
    if not (root and title):
        title, root = site, False
    return {"v": 1, "site": site,
            "title": title,
            "title_root": root,
            "first": _int(data.get("first")),
            "last": _int(data.get("last")),
            "last_url": clean_url(data.get("last_url")),
            "visits": _cap_visits(visits, now),
            "chats": chats}


def front_title(data: dict) -> tuple[str, bool]:
    """`(title, title_root)` of a domain file from its visits alone: the
    newest front-page visit's title, else the site key (a file whose visits
    were forgotten or cleared, D1743)."""
    roots = [v for v in data.get("visits") or [] if v.get("title") and is_root_page(v.get("url"))]
    if roots:
        return max(roots, key=lambda v: v.get("last") or 0)["title"], True
    return data.get("site") or "", False


def _stem(path: str) -> str:
    name = os.path.basename(path)
    return name[:-len(EXT)] if name.endswith(EXT) else name


def read_file(path: str) -> dict:
    """The domain file at `path`, normalized. Missing, unreadable, too big or
    broken JSON reads as an empty record for the site its name says: a
    listing never fails on one, and the next visit rewrites it whole."""
    data = None
    try:
        if os.path.getsize(path) <= MAX_FILE_BYTES:
            with open(path, encoding="utf-8") as fh:
                data = json.load(fh)
    except (OSError, ValueError):
        data = None
    return normalize(data, _stem(path))


def write_file(path: str, data: dict) -> bool:
    """Atomic write of one domain file INTO AN EXISTING FOLDER — never makes
    the folder: a profile folder deleted in Finder must not come back as a
    plain folder because a tab was still open on it. False when not written."""
    folder = os.path.dirname(path)
    if not os.path.isdir(folder):
        return False
    try:
        fd, tmp = tempfile.mkstemp(dir=folder, prefix="." + os.path.basename(path) + ".",
                                   suffix=".tmp")
    except OSError:
        return False
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
        _wrote()
        return True
    except OSError:
        logger.warning("browser: could not write %s", path, exc_info=True)
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return False


def remove_file(path: str) -> bool:
    """Delete one domain file (its history cleared, no chats left in it,
    D1743). False when it could not be."""
    try:
        os.unlink(path)
    except FileNotFoundError:
        return True
    except OSError:
        logger.warning("browser: could not remove %s", path, exc_info=True)
        return False
    finally:
        _wrote()
    return True


def empty_file(site: str, now: int | None = None) -> dict:
    return normalize({}, site, now)


# Per folder: file name -> (mtime_ns, inner site), so finding a renamed file
# does not re-read every file in the profile on every visit.
_INNER_SITES: dict[str, dict[str, tuple[int, str, bool]]] = {}


def _site_files(folder: str) -> list[tuple[str, str]]:
    """`(path, site)` for every domain file in `folder`, canonical names
    first. A sync conflict copy ("google.com 2.fusedsite") of a site that has
    its canonical file comes after it and is ignored by callers that take the
    first file per site."""
    try:
        names = sorted(n for n in os.listdir(folder)
                       if n.endswith(EXT) and not n.startswith("."))
    except OSError:
        return []
    memo = _INNER_SITES.setdefault(folder, {})
    out = []
    for name in names:
        path = os.path.join(folder, name)
        try:
            mtime = os.stat(path).st_mtime_ns
        except OSError:
            continue
        hit = memo.get(name)
        if hit is None or hit[0] != mtime:
            data = read_file(path)
            hit = (mtime, data["site"], bool(data["visits"] or data["chats"]))
            memo[name] = hit
        out.append((path, hit[1]))
    for name in list(memo):
        if name not in names:
            memo.pop(name, None)
    out.sort(key=lambda ps: (_stem(ps[0]) != ps[1], ps[0]))
    return out


def site_path(folder: str, key: str) -> str:
    """The domain file of `key` in profile `folder`: its canonical name when
    that holds the site, else any file whose INSIDE says this site (renamed
    by hand), else the canonical name (to be made)."""
    canonical = os.path.join(folder, key + EXT)
    if os.path.isfile(canonical):
        return canonical
    for path, site in _site_files(folder):
        if site == key:
            return path
    return canonical


def list_sites(folder: str) -> list[dict]:
    """One row per site in profile `folder` (`key`, `path`), newest name
    first per site; duplicates of a site are left out."""
    seen = set()
    out = []
    for path, site in _site_files(folder):
        if site in seen:
            continue
        seen.add(site)
        out.append({"key": site, "path": path})
    return out


def site_count(folder: str) -> int:
    """The sites the profile has USED: a file holding at least one visit or
    one chat (the empty `google.com` a profile starts with is not one yet)."""
    _site_files(folder)
    memo = _INNER_SITES.get(folder, {})
    return len({hit[1] for hit in memo.values() if hit[2]})


def ensure_file(folder: str, key: str, now: int | None = None) -> str | None:
    """The domain file of `key` in `folder`, made empty when it is missing
    (a chat that needs its origin before the first visit lands). None when
    the folder is not there."""
    with _LOCK:
        path = site_path(folder, key)
        if os.path.isfile(path):
            return path
        return path if write_file(path, empty_file(key, now)) else None


# ---- a visit --------------------------------------------------------------


def _add_visit(data: dict, url: str, title: str, typed: bool, bump: bool, now: int) -> None:
    visits = data["visits"]
    hit = next((v for v in visits if v["url"] == url), None)
    if hit is None:
        visits.append({"url": url, "title": title, "count": 1,
                       "typed": 1 if typed else 0, "last": now})
    else:
        if bump and (typed or now - hit["last"] >= THROTTLE_S):
            hit["count"] += 1
        if typed:
            hit["typed"] += 1
        if title:
            hit["title"] = title
        hit["last"] = now
    data["visits"] = _cap_visits(visits, now)
    data["first"] = data["first"] or now
    data["last"] = now
    data["last_url"] = url
    # The site's name: only its front page's title names it.
    if title and is_root_page(url):
        data["title"] = title
        data["title_root"] = True


def _add_step(data: dict, sid: str, url: str, title: str, now: int,
              origin_url: str = "") -> None:
    chat = data["chats"].get(sid)
    if chat is None:
        chat = {"started": now, "origin_url": origin_url or url, "last_url": url,
                "trail": []}
        data["chats"][sid] = chat
    trail = chat["trail"]
    step = {"url": url, "title": title, "t": now}
    if trail and trail[-1]["url"] == url:
        trail[-1] = {**step, "title": title or trail[-1]["title"]}
    else:
        trail.append(step)
    chat["trail"] = trail[-MAX_TRAIL:]
    chat["last_url"] = url
    if len(data["chats"]) > MAX_CHATS:
        chats = data["chats"]
        keep = set(sorted(chats, key=lambda s: _chat_at(chats[s]), reverse=True)[:MAX_CHATS])
        data["chats"] = {s: c for s, c in chats.items() if s in keep}


def record_visit(profile: dict, url, title=None, typed: bool = False, bump: bool = True,
                 chat: str | None = None, now: float | None = None) -> dict | None:
    """One settled, non-failed main-frame page of a tab in `profile`
    (`{"id", "path"}`): its site's domain file gains the visit (made on the
    first one), and when the tab is attached to `chat` the page joins that
    chat's trail in its ORIGIN file and its last page in `web.json` — the
    origin first flipping from the search page to this site when the chat was
    started on a search page and this is the first real site (contract §5).
    A sign-in page (`is_signin`) gains its own site file's visit only.

    Answers `{"site": {"key", "path"}, "origin"?: {"path", "provisional"}}`,
    or None for a page with no site (blank, file:, data:, a failed parse) or
    a profile folder that is not there — nothing is saved for those."""
    key = site_key(url)
    clean = clean_url(url)
    folder = str(profile.get("path") or "")
    if not key or not clean or not os.path.isdir(folder):
        return None
    now = int(now if now is not None else time.time())
    page_title = clean_text(title, MAX_TITLE)
    with _LOCK:
        path = site_path(folder, key)
        data = read_file(path) if os.path.isfile(path) else empty_file(key, now)
        _add_visit(data, clean, page_title, bool(typed), bool(bump), now)
        if not write_file(path, data):
            return None
        out: dict = {"site": {"key": key, "path": path}}
        if chat:
            origin = _chat_visit(str(chat), profile, key, path, clean, page_title, now)
            if origin is not None:
                out["origin"] = origin
    return out


def _chat_visit(sid: str, profile: dict, key: str, site_file: str, url: str,
                title: str, now: int) -> dict | None:
    rec = web_record(sid)
    if rec is None or rec.get("profile") != profile.get("id"):
        return None
    origin = str(rec.get("origin") or "")
    provisional = bool(rec.get("provisional"))
    if is_signin(url):
        # Pass-through: no trail step, no last page, the origin as it is.
        return {"path": origin, "provisional": provisional, "changed": False}
    changed = False
    if provisional and not is_search(url) and origin != site_file:
        # The FIRST real site after a blank or search start: the origin moves
        # here, once, and takes the chat's trail so far with it.
        moved = None
        if origin and os.path.isfile(origin):
            old = read_file(origin)
            moved = old["chats"].pop(sid, None)
            write_file(origin, old)
        data = read_file(site_file)
        if moved is not None:
            data["chats"][sid] = moved
        _add_step(data, sid, url, title, now, origin_url=url)
        write_file(site_file, data)
        origin, provisional, changed = site_file, False, True
    elif origin:
        if os.path.isfile(origin) or os.path.isdir(os.path.dirname(origin)):
            data = read_file(origin) if os.path.isfile(origin) else empty_file(_stem(origin), now)
            _add_step(data, sid, url, title, now)
            write_file(origin, data)

    def mutate(store):
        cur = store.get(sid)
        if not isinstance(cur, dict):
            return None, False
        sites = [s for s in cur.get("sites") or [] if isinstance(s, str) and s != key]
        sites.append(key)
        cur.update({"origin": origin, "provisional": provisional, "last_url": url,
                    "title": title or (cur.get("title") if cur.get("last_url") == url else ""),
                    "sites": sites[-MAX_CHAT_SITES:], "updated": now})
        return cur, True

    try:
        tasks_store._update(WEB_FILE, mutate)
    except OSError:
        logger.warning("browser: could not save chat %s's page", sid, exc_info=True)
    # `changed`: the origin moved to this site just now (the page puts the
    # site in Recents then: a chat "started on" it, default D8).
    return {"path": origin, "provisional": provisional, "changed": changed}


# ---- chats on web tabs (web.json) -----------------------------------------------

_WEB_MEMO: dict = {"key": None, "data": {}}


def web_state() -> dict:
    """The whole `web.json`, read once per change of the file (a Tasks build
    asks it per row)."""
    path = os.path.join(tasks_store.STATE_DIR, WEB_FILE)
    try:
        st = os.stat(path)
        key = (path, st.st_mtime_ns, st.st_size)
    except OSError:
        return {}
    if _WEB_MEMO["key"] != key:
        _WEB_MEMO["data"] = tasks_store.load_state(WEB_FILE)
        _WEB_MEMO["key"] = key
    return _WEB_MEMO["data"]


def web_record(session_id) -> dict | None:
    rec = web_state().get(str(session_id or ""))
    return dict(rec) if isinstance(rec, dict) else None


def attach(session_id: str, profile: dict, url, now: float | None = None) -> dict | None:
    """Tie chat `session_id` to its web tab in `profile` and fix its ORIGIN:
    the site the tab is on, or — on a blank, search or sign-in page — the
    profile's `google.com` file, provisional until the first real site
    (contract §5).
    A chat already attached keeps the origin it has (it never changes after);
    only a provisional one can still move, and that is the visit's job.
    Answers `{"origin": {"path", "provisional"}}`, None when the profile
    folder is not there."""
    sid = str(session_id or "")
    folder = str(profile.get("path") or "")
    if not sid or not os.path.isdir(folder):
        return None
    now = int(now if now is not None else time.time())
    existing = web_record(sid)
    if existing and existing.get("origin"):
        return {"origin": {"path": existing["origin"],
                           "provisional": bool(existing.get("provisional"))}}
    key = site_key(url)
    clean = clean_url(url)
    provisional = not key or is_search(url) or is_signin(url)
    if is_signin(url):
        # Started on a sign-in page: provisional as on a search page, and the
        # page itself is no step of the chat (module docstring).
        key, clean = None, ""
    with _LOCK:
        origin = ensure_file(folder, SEARCH_SITE if provisional else key, now)
        if origin is None:
            return None
        data = read_file(origin)
        if sid not in data["chats"]:
            data["chats"][sid] = {"started": now, "origin_url": clean, "last_url": clean,
                                  "trail": []}
        if clean:
            _add_step(data, sid, clean, "", now)
        write_file(origin, data)

    record = {"profile": profile.get("id"), "origin": origin, "provisional": provisional,
              "last_url": clean, "title": "", "sites": [key] if key else [],
              "updated": now}

    def mutate(store):
        cur = store.get(sid)
        if isinstance(cur, dict) and cur.get("origin"):
            return cur, False
        store[sid] = record
        if len(store) > MAX_WEB_RECORDS:
            ranked = sorted(store, key=lambda s: _int((store[s] or {}).get("updated"))
                            if isinstance(store[s], dict) else 0, reverse=True)
            for gone in ranked[MAX_WEB_RECORDS:]:
                store.pop(gone, None)
        return record, True

    saved = tasks_store._update(WEB_FILE, mutate)
    return {"origin": {"path": saved.get("origin"),
                       "provisional": bool(saved.get("provisional"))}}


def rewrite_paths(old_root: str, new_root: str) -> None:
    """A folder moved (a profile renamed in the app or in Finder, or the
    whole workspace): every chat origin under it follows. Prefix remap with a
    directory boundary; idempotent."""
    old = os.path.abspath(old_root).rstrip(os.sep)
    new = os.path.abspath(new_root).rstrip(os.sep)

    def remap(path):
        if not isinstance(path, str):
            return path
        if path == old:
            return new
        if path.startswith(old + os.sep):
            return new + path[len(old):]
        return path

    def mutate(store):
        changed = False
        for rec in store.values():
            if isinstance(rec, dict):
                moved = remap(rec.get("origin"))
                if moved != rec.get("origin"):
                    rec["origin"] = moved
                    changed = True
        return None, changed

    if os.path.isfile(os.path.join(tasks_store.STATE_DIR, WEB_FILE)):
        tasks_store._update(WEB_FILE, mutate)


def reassign_profile(old_id: str, new_id: str) -> None:
    """Chats recorded on profile `old_id` now belong to `new_id` (a profile
    folder restored after an app delete comes back under a fresh id)."""
    def mutate(store):
        changed = False
        for rec in store.values():
            if isinstance(rec, dict) and rec.get("profile") == old_id:
                rec["profile"] = new_id
                changed = True
        return None, changed

    if os.path.isfile(os.path.join(tasks_store.STATE_DIR, WEB_FILE)):
        tasks_store._update(WEB_FILE, mutate)
